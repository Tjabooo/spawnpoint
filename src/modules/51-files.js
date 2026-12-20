// Files: browse, edit, upload, download, trash and search inside the server folder. Every path goes through
// server.resolve() and a realpath check on the host, so nothing (not even a symlink) reaches outside the folder.
import path from 'node:path';
import crypto from 'node:crypto';
import { q } from '../host.js';
import { HttpError } from '../http.js';

const TRASH = '.spawnpoint-trash';
const EDIT_LIMIT = 2 * 1024 * 1024;
const PREVIEW_BYTES = 256 * 1024;
const P = path.posix;
const TYPES = { f: 'file', d: 'dir', l: 'link' };
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', txt: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8', json: 'application/json', zip: 'application/zip', jar: 'application/java-archive', gz: 'application/gzip' };

export default function files(ctx) {
  const { app, db } = ctx;
  const realDirs = new Map();
  const realDir = async (s) => {
    if (!realDirs.has(s.id) || realDirs.get(s.id).dir !== s.dir) realDirs.set(s.id, { dir: s.dir, real: (await s.host.sh(`realpath -- ${q(s.dir)}`)).trim() });
    return realDirs.get(s.id).real;
  };
  // a profile switch points the server folder (a symlink) somewhere else
  for (const s of ctx.servers.values()) s.on('profile', () => realDirs.delete(s.id));

  // Resolve relative paths to absolute ones, refusing anything whose real location (symlinks followed) is outside.
  // noFollow: the operation acts on the entry itself (delete, rename, move, copy), so a symlink is checked by where it
  // sits, not where it points.
  async function safe(s, rels, { allowRoot = false, noFollow = false } = {}) {
    const list = (Array.isArray(rels) ? rels : [rels]).map((r) => String(r ?? '').replace(/^\/+/, ''));
    if (!list.length) throw new HttpError(400, 'no path given');
    const abs = list.map((r) => { try { return s.resolve(r); } catch (e) { throw new HttpError(400, e.message); } });
    for (const a of abs) if (!allowRoot && a === s.dir) throw new HttpError(400, "that's the server folder itself");
    const root = await realDir(s);
    const probe = abs.map((a) => (noFollow && a !== s.dir ? P.dirname(a) : a));
    const out = await s.host.sh(`realpath -m -- ${probe.map(q).join(' ')}`);
    const reals = out.split('\n').slice(0, abs.length);
    reals.forEach((r) => { if (r !== root && !r.startsWith(root + '/')) throw new HttpError(403, 'that path leads outside the server folder'); });
    return Array.isArray(rels) ? abs : abs[0];
  }
  const rel = (s, abs) => P.relative(s.dir, abs) || '';
  const isTrash = (s, abs) => abs === P.join(s.dir, TRASH) || abs.startsWith(P.join(s.dir, TRASH) + '/');
  const statOne = async (s, abs) => {
    const r = await s.host.run(`find ${q(abs)} -maxdepth 0 -printf '%y\\0%Y\\0%s\\0%T@\\0%m\\0'`);
    if (r.code) return null;
    const [y, Y, size, mtime, mode] = r.stdout.toString('utf8').split('\0');
    return { type: TYPES[y] || 'other', target: TYPES[Y] || null, size: Number(size), mtime: Math.round(Number(mtime) * 1000), mode };
  };
  const nameOk = (n) => n && !n.includes('/') && n !== '.' && n !== '..' && !/[\0]/.test(n) && n.length <= 255;

  // ---------- list / stat ----------
  app.get('/api/servers/:sid/files/list', async ({ params, query }) => {
    const s = ctx.server(params);
    const dir = await safe(s, query.path || '', { allowRoot: true });
    const st = await statOne(s, dir);
    if (!st) throw new HttpError(404, `${query.path || '/'} does not exist`);
    if (st.type !== 'dir' && st.target !== 'dir') throw new HttpError(400, 'not a folder');
    const r = await s.host.run(`find ${q(dir)}/ -mindepth 1 -maxdepth 1 -printf '%y\\0%Y\\0%s\\0%T@\\0%m\\0%f\\0' 2>/dev/null | head -z -n 30000`);
    const parts = r.stdout.toString('utf8').split('\0'); const entries = [];
    for (let i = 0; i + 5 < parts.length; i += 6) {
      const [y, Y, size, mtime, mode, name] = parts.slice(i, i + 6);
      if (dir === s.dir && name === TRASH) continue;
      if (/\.spawnpoint-(tmp|upload)-/.test(name)) continue;
      entries.push({ name, type: TYPES[y] || 'other', target: TYPES[Y] || null, size: Number(size), mtime: Math.round(Number(mtime) * 1000), mode });
    }
    return { path: rel(s, dir), entries, truncated: entries.length >= 5000 };
  });

  app.get('/api/servers/:sid/files/stat', async ({ params, query }) => {
    const s = ctx.server(params);
    const abs = await safe(s, query.path || '', { allowRoot: true });
    const st = await statOne(s, abs);
    if (!st) throw new HttpError(404, 'not found');
    return { path: rel(s, abs), ...st };
  });

  app.get('/api/servers/:sid/files/size', async ({ params, query }) => {
    const s = ctx.server(params);
    const abs = await safe(s, query.path || '', { allowRoot: true });
    const r = await s.host.run(`du -sb -- ${q(abs)} 2>/dev/null; find ${q(abs)} -type f 2>/dev/null | wc -l`, { timeout: 60000 });
    const [du, count] = r.stdout.toString().trim().split('\n');
    return { bytes: Number(du?.split('\t')[0]) || 0, files: Number(count) || 0 };
  });

  // ---------- read / write ----------
  app.get('/api/servers/:sid/files/read', async ({ params, query }) => {
    const s = ctx.server(params);
    const abs = await safe(s, query.path);
    const st = await statOne(s, abs);
    if (!st) throw new HttpError(404, `${query.path} does not exist`);
    if (st.type === 'dir' || st.target === 'dir') throw new HttpError(400, 'that is a folder');
    const tooLarge = st.size > EDIT_LIMIT;
    const buf = tooLarge ? (await s.host.run(`head -c ${PREVIEW_BYTES} -- ${q(abs)}`)).stdout : await s.host.readFile(abs);
    const binary = isBinary(buf);
    const base = { path: rel(s, abs), size: st.size, mtime: st.mtime, mode: st.mode, binary, tooLarge, editable: !binary && !tooLarge };
    if (binary) return base;
    let text = buf.toString('utf8');
    if (tooLarge) text = text.slice(0, text.lastIndexOf('\n') + 1 || text.length);
    return { ...base, text, partial: tooLarge };
  });

  app.put('/api/servers/:sid/files/write', async ({ params, body }) => {
    const s = ctx.server(params);
    const abs = await safe(s, body.path);
    if (isTrash(s, abs)) throw new HttpError(400, 'files in the trash are read-only; restore them first');
    const text = String(body.content ?? '');
    if (Buffer.byteLength(text) > EDIT_LIMIT * 2) throw new HttpError(413, 'too large for the editor');
    if (/\.(json|mcmeta)$/i.test(abs) && text.trim()) {
      const err = jsonError(text);
      if (err) throw new HttpError(422, `Invalid JSON on line ${err.line}, column ${err.col}: ${err.message}`);
    }
    const st = await statOne(s, abs);
    if (st && (st.type === 'dir' || st.target === 'dir')) throw new HttpError(400, 'that is a folder');
    if (!st && !body.create) throw new HttpError(404, 'the file no longer exists; save again to create it');
    if (st && body.mtime && Math.abs(st.mtime - Number(body.mtime)) > 1 && !body.force) throw new HttpError(409, 'the file changed on disk since you opened it');
    if (st && body.backup) await s.host.sh(`cp -pf -- ${q(abs)} ${q(abs + '.bak')}`);
    await s.host.writeFile(abs, text);
    if (rel(s, abs) === 'server.properties') await s.reloadProperties().catch(() => {});
    db.audit(s.id, 'files:edit', rel(s, abs));
    const after = await statOne(s, abs);
    return { ok: true, mtime: after?.mtime, size: after?.size };
  });

  // ---------- create / rename / move / copy ----------
  app.post('/api/servers/:sid/files/create', async ({ params, body }) => {
    const s = ctx.server(params);
    const abs = await safe(s, body.path);
    if (isTrash(s, abs)) throw new HttpError(400, "can't create files in the trash");
    if (!nameOk(P.basename(abs))) throw new HttpError(400, 'invalid name');
    if (await s.host.exists(abs)) throw new HttpError(409, `${P.basename(abs)} already exists`);
    if (body.type === 'dir') await s.host.sh(`mkdir -p -- ${q(abs)}`);
    else await s.host.sh(`mkdir -p -- ${q(P.dirname(abs))} && : > ${q(abs)}`);
    db.audit(s.id, `files:create-${body.type === 'dir' ? 'folder' : 'file'}`, rel(s, abs));
    return { ok: true, path: rel(s, abs) };
  });

  app.post('/api/servers/:sid/files/rename', async ({ params, body }) => {
    const s = ctx.server(params);
    const name = String(body.name || '').trim();
    if (!nameOk(name)) throw new HttpError(400, 'names cannot be empty or contain /');
    const from = await safe(s, body.path, { noFollow: true });
    const to = await safe(s, P.join(P.dirname(rel(s, from)), name), { noFollow: true });
    if (from === to) return { ok: true, path: rel(s, to) };
    if (await s.host.exists(to)) throw new HttpError(409, `${name} already exists here`);
    await s.host.sh(`mv -n -- ${q(from)} ${q(to)}`);
    db.audit(s.id, 'files:rename', `${rel(s, from)} → ${name}`);
    return { ok: true, path: rel(s, to) };
  });

  const transfer = (op) => async ({ params, body }) => {
    const s = ctx.server(params);
    const paths = [].concat(body.paths || []);
    const from = await safe(s, paths, { noFollow: true });
    const dest = await safe(s, body.to || '', { allowRoot: true });
    const st = await statOne(s, dest);
    if (!st || (st.type !== 'dir' && st.target !== 'dir')) throw new HttpError(400, 'the destination is not a folder');
    if (isTrash(s, dest)) throw new HttpError(400, 'use Delete to move things to the trash');
    const done = [];
    for (const f of from) {
      if (dest === f || dest.startsWith(f + '/')) throw new HttpError(400, `can't ${op} ${P.basename(f)} into itself`);
      let target = P.join(dest, P.basename(f));
      if (op === 'move' && P.dirname(f) === dest) continue;
      if (await s.host.exists(target)) {
        if (op === 'move') throw new HttpError(409, `${P.basename(f)} already exists in the destination`);
        target = await freeName(s, target, ' (copy)');
      }
      await s.host.sh(op === 'copy' ? `cp -a -- ${q(f)} ${q(target)}` : `mv -n -- ${q(f)} ${q(target)}`, { timeout: 600000 });
      done.push(rel(s, target));
    }
    db.audit(s.id, `files:${op}`, `${paths.join(', ')} → ${rel(s, dest) || '/'}`);
    return { ok: true, paths: done };
  };
  app.post('/api/servers/:sid/files/copy', transfer('copy'));
  app.post('/api/servers/:sid/files/move', transfer('move'));

  app.post('/api/servers/:sid/files/chmod', async ({ params, body }) => {
    const s = ctx.server(params);
    if (!/^[0-7]{3,4}$/.test(String(body.mode))) throw new HttpError(400, 'mode must look like 644 or 755');
    const abs = await safe(s, body.path);
    await s.host.sh(`chmod ${body.mode} -- ${q(abs)}`);
    db.audit(s.id, 'files:chmod', `${rel(s, abs)} ${body.mode}`);
    return { ok: true };
  });

  // ---------- delete → trash ----------
  const trashDir = (s) => P.join(s.dir, TRASH);
  app.post('/api/servers/:sid/files/delete', async ({ params, body }) => {
    const s = ctx.server(params);
    const paths = [].concat(body.paths || []);
    const abs = await safe(s, paths, { noFollow: true });
    const items = [];
    for (const a of abs) {
      if (isTrash(s, a)) throw new HttpError(400, 'that is already in the trash');
      const st = await statOne(s, a);
      if (!st) continue;
      const id = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      const meta = JSON.stringify({ id, path: rel(s, a), name: P.basename(a), type: st.type, size: st.size, deletedAt: Date.now() });
      const d = P.join(trashDir(s), id);
      await s.host.sh(`mkdir -p -- ${q(d)} && mv -- ${q(a)} ${q(d + '/')} && printf '%s' ${q(meta)} > ${q(d + '.json')}`, { timeout: 120000 });
      items.push(id);
    }
    db.audit(s.id, 'files:delete', paths.join(', '));
    return { ok: true, trashed: items };
  });

  app.get('/api/servers/:sid/files/trash', async ({ params }) => {
    const s = ctx.server(params);
    const t = trashDir(s);
    const r = await s.host.run(`cd ${q(t)} 2>/dev/null || exit 0; for f in *.json; do [ -f "$f" ] || continue; d=\${f%.json}; printf '%s\\t%s\\t' "$(cat -- "$f")" "$(du -sb -- "$d" 2>/dev/null | cut -f1)"; printf '\\n'; done`, { timeout: 60000 });
    const items = r.stdout.toString('utf8').split('\n').filter(Boolean).map((l) => {
      const [json, size] = l.split('\t');
      try { return { ...JSON.parse(json), diskSize: Number(size) || null }; } catch { return null; }
    }).filter(Boolean).sort((a, b) => b.deletedAt - a.deletedAt);
    return { items, total: items.reduce((n, i) => n + (i.diskSize || 0), 0) };
  });

  app.post('/api/servers/:sid/files/trash/restore', async ({ params, body }) => {
    const s = ctx.server(params);
    const id = String(body.id || '');
    if (!/^\d+-[0-9a-f]{6}$/.test(id)) throw new HttpError(400, 'bad trash id');
    const t = trashDir(s);
    const meta = JSON.parse((await s.host.readFile(P.join(t, id + '.json')).catch(() => { throw new HttpError(404, 'not in the trash any more'); })).toString('utf8'));
    let dest = await safe(s, meta.path);
    if (await s.host.exists(dest)) dest = await freeName(s, dest, ' (restored)');
    await s.host.sh(`mkdir -p -- ${q(P.dirname(dest))} && mv -n -- ${q(P.join(t, id, meta.name))} ${q(dest)} && rm -rf -- ${q(P.join(t, id))} ${q(P.join(t, id + '.json'))}`, { timeout: 120000 });
    db.audit(s.id, 'files:restore', rel(s, dest));
    return { ok: true, path: rel(s, dest) };
  });

  app.delete('/api/servers/:sid/files/trash', async ({ params, body }) => {
    const s = ctx.server(params);
    const t = trashDir(s);
    if (body?.id) {
      if (!/^\d+-[0-9a-f]{6}$/.test(String(body.id))) throw new HttpError(400, 'bad trash id');
      await s.host.sh(`rm -rf -- ${q(P.join(t, body.id))} ${q(P.join(t, body.id + '.json'))}`, { timeout: 300000 });
    } else await s.host.sh(`rm -rf -- ${q(t)}`, { timeout: 300000 });
    db.audit(s.id, 'files:empty-trash', body?.id || 'all');
    return { ok: true };
  });

  // ---------- upload (raw body, one file per request) ----------
  app.post('/api/servers/:sid/files/upload', async ({ params, query, req }) => {
    const s = ctx.server(params);
    const name = String(query.name || '').replace(/\\/g, '/');
    const segs = name.split('/').filter(Boolean);
    if (!segs.length || !segs.every(nameOk)) { req.resume(); throw new HttpError(400, 'invalid file name'); }
    let dest;
    try { dest = await safe(s, P.join(String(query.path || ''), ...segs)); } catch (e) { req.resume(); throw e; }
    if (isTrash(s, dest)) { req.resume(); throw new HttpError(400, "can't upload into the trash"); }
    if (!query.overwrite && await s.host.exists(dest)) { req.resume(); throw new HttpError(409, `${segs.at(-1)} already exists`); }
    const expect = Number(req.headers['content-length']) || null;
    const tmp = `${dest}.spawnpoint-upload-${crypto.randomBytes(4).toString('hex')}`;
    const child = s.host.stream(`mkdir -p -- ${q(P.dirname(dest))} && cat > ${q(tmp)}`);
    let got = 0; let complete = false; let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.resume();
    req.on('data', (d) => { got += d.length; });
    req.on('end', () => { complete = true; });
    req.on('close', () => { if (!complete) child.kill(); });
    child.stdin.on('error', () => {});
    req.pipe(child.stdin);
    const code = await new Promise((resolve) => child.on('close', resolve));
    if (code !== 0 || !complete || (expect != null && got !== expect)) {
      await s.host.run(`rm -f -- ${q(tmp)}`);
      throw new HttpError(code !== 0 && complete ? 500 : 400, code !== 0 && complete ? `upload failed: ${err.trim() || 'write error'}` : 'upload was interrupted');
    }
    await s.host.sh(`mv -f -- ${q(tmp)} ${q(dest)}`);
    db.audit(s.id, 'files:upload', `${rel(s, dest)} (${got} bytes)`);
    return { ok: true, path: rel(s, dest), size: got };
  }, { raw: true });

  // ---------- download ----------
  app.get('/api/servers/:sid/files/download', async (c) => {
    const { params, query, res, req } = c;
    const s = ctx.server(params);
    let list;
    if (query.paths) { try { list = JSON.parse(query.paths); } catch { throw new HttpError(400, 'bad paths'); } } else list = [query.path];
    if (!Array.isArray(list) || !list.length) throw new HttpError(400, 'nothing to download');
    const abs = await safe(s, list.map(String), { allowRoot: list.length === 1 });
    let child; let filename; let type; let length = null;
    const single = abs.length === 1 ? await statOne(s, abs[0]) : null;
    if (abs.length === 1 && !single) throw new HttpError(404, 'not found');
    if (single && single.type !== 'dir' && single.target !== 'dir') {
      child = s.host.stream(`cat -- ${q(abs[0])}`);
      filename = P.basename(abs[0]); length = single.size;
      type = (query.inline && MIME[filename.split('.').pop().toLowerCase()]) || 'application/octet-stream';
    } else {
      const parent = P.dirname(abs[0]);
      if (abs.some((a) => P.dirname(a) !== parent)) throw new HttpError(400, 'pick files from one folder');
      const names = abs.map((a) => P.basename(a));
      filename = `${abs.length === 1 ? (abs[0] === s.dir ? s.id : names[0]) : `${P.basename(parent) || s.id}-${abs.length}-items`}.tar.gz`;
      child = s.host.stream(abs.length === 1 && abs[0] === s.dir
        ? `tar -czf - --exclude=./${TRASH} -C ${q(s.dir)} .`
        : `tar -czf - -C ${q(parent)} -- ${names.map(q).join(' ')}`);
      type = 'application/gzip';
    }
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-store',
      'Content-Disposition': `${query.inline ? 'inline' : 'attachment'}; filename="${filename.replace(/["\\\r\n]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(filename)}` };
    if (length != null) headers['Content-Length'] = length;
    if (query.inline && type === 'image/svg+xml') headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'";
    res.writeHead(200, headers);
    child.stdout.pipe(res);
    child.stderr.resume();
    req.on('close', () => child.kill());
    await new Promise((resolve) => child.on('close', resolve));
    db.audit(s.id, 'files:download', list.join(', '));
  });

  // ---------- archives ----------
  app.post('/api/servers/:sid/files/extract', async ({ params, body }) => {
    const s = ctx.server(params);
    const abs = await safe(s, body.path);
    const name = P.basename(abs);
    const kind = /\.zip$|\.jar$|\.mrpack$/i.test(name) ? 'zip' : /\.(tar\.gz|tgz|tar\.xz|txz|tar\.bz2|tar|tar\.zst)$/i.test(name) ? 'tar' : null;
    if (!kind) throw new HttpError(400, 'only .zip and .tar(.gz/.xz/.bz2) archives can be extracted');
    const ast = await statOne(s, abs);
    if (!ast || ast.type === 'dir') throw new HttpError(404, `${name} does not exist`);
    let dest = await safe(s, body.to ?? P.join(P.dirname(rel(s, abs)), name.replace(/\.(zip|jar|mrpack|tar\.gz|tgz|tar\.xz|txz|tar\.bz2|tar\.zst|tar)$/i, '')), { allowRoot: true });
    if (!body.to && await s.host.exists(dest)) dest = await freeName(s, dest, ' (extracted)');
    const cmd = kind === 'zip'
      ? `if command -v unzip >/dev/null; then unzip -q -o -- ${q(abs)} -d ${q(dest)}; elif command -v bsdtar >/dev/null; then bsdtar -xf ${q(abs)} -C ${q(dest)}; else python3 -c 'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' ${q(abs)} ${q(dest)}; fi`
      : `tar -xf ${q(abs)} -C ${q(dest)} --no-same-owner`;
    const existed = await s.host.exists(dest);
    await s.host.sh(`mkdir -p -- ${q(dest)} && ${cmd}`, { timeout: 600000 }).catch(async (e) => {
      if (!existed) await s.host.run(`rmdir -- ${q(dest)} 2>/dev/null`);
      throw new HttpError(500, `couldn't extract: ${e.message.split('\n')[0]}`);
    });
    db.audit(s.id, 'files:extract', `${rel(s, abs)} → ${rel(s, dest) || '/'}`);
    return { ok: true, path: rel(s, dest) };
  });

  app.post('/api/servers/:sid/files/compress', async ({ params, body }) => {
    const s = ctx.server(params);
    const abs = await safe(s, [].concat(body.paths || []));
    const parent = P.dirname(abs[0]);
    if (abs.some((a) => P.dirname(a) !== parent)) throw new HttpError(400, 'pick files from one folder');
    const hasZip = (await s.host.run('command -v zip')).code === 0;
    let out = P.join(parent, `${String(body.name || (abs.length === 1 ? P.basename(abs[0]) : 'archive')).replace(/[/\0]/g, '_')}.${hasZip ? 'zip' : 'tar.gz'}`);
    out = await safe(s, rel(s, out));
    if (await s.host.exists(out)) out = await freeName(s, out, ' (2)');
    const names = abs.map((a) => q(P.basename(a))).join(' ');
    await s.host.sh(hasZip ? `cd ${q(parent)} && zip -q -r -y ${q(out)} -- ${names}` : `tar -czf ${q(out)} -C ${q(parent)} -- ${names}`, { timeout: 600000 });
    db.audit(s.id, 'files:compress', rel(s, out));
    return { ok: true, path: rel(s, out) };
  });

  // ---------- search & quick links ----------
  app.get('/api/servers/:sid/files/search', async ({ params, query }) => {
    const s = ctx.server(params);
    const term = String(query.q || '').trim();
    if (term.length < 2) return { results: [] };
    const dir = await safe(s, query.path || '', { allowRoot: true });
    const glob = `*${term.replace(/[[\]*?\\]/g, (c) => '\\' + c)}*`;
    const r = await s.host.run(`find ${q(dir)}/ -mindepth 1 -path ${q(P.join(s.dir, TRASH))} -prune -o -iname ${q(glob)} -printf '%y\\0%s\\0%T@\\0%P\\0' 2>/dev/null | head -z -n 1200`, { timeout: 30000 });
    const parts = r.stdout.toString('utf8').split('\0'); const results = [];
    const prefix = rel(s, dir);
    for (let i = 0; i + 3 < parts.length; i += 4) {
      const [y, size, mtime, p] = parts.slice(i, i + 4);
      results.push({ path: prefix ? `${prefix}/${p}` : p, type: TYPES[y] || 'other', size: Number(size), mtime: Math.round(Number(mtime) * 1000) });
    }
    return { results, truncated: results.length >= 300 };
  });

  app.get('/api/servers/:sid/files/quick', async ({ params }) => {
    const s = ctx.server(params);
    const level = s.props['level-name'] || 'world';
    const links = [
      { path: 'server.properties', label: 'server.properties', icon: 'sliders', hint: 'Main settings' },
      { path: 'whitelist.json', label: 'Whitelist', icon: 'shieldCheck' },
      { path: 'ops.json', label: 'Operators', icon: 'crown' },
      { path: 'banned-players.json', label: 'Bans', icon: 'ban' },
      { path: 'config', label: 'config/', icon: 'settings', dir: true, hint: 'Mod configs' },
      { path: 'mods', label: 'mods/', icon: 'package', dir: true },
      { path: 'logs/latest.log', label: 'latest.log', icon: 'scroll', hint: 'Current log' },
      { path: `${level}/datapacks`, label: 'datapacks/', icon: 'box', dir: true },
      { path: 'crash-reports', label: 'crash-reports/', icon: 'alert', dir: true },
    ];
    const r = await s.host.run(`cd ${q(s.dir)} && for p in ${links.map((l) => q(l.path)).join(' ')}; do [ -e "$p" ] && printf '%s\\n' "$p"; done`);
    const have = new Set(r.stdout.toString('utf8').split('\n'));
    return links.filter((l) => have.has(l.path));
  });

  async function freeName(s, target, suffix) {
    const dir = P.dirname(target); const base = P.basename(target);
    const m = base.match(/^(.+?)((?:\.tar)?\.[^.]+)?$/); const stem = m[1]; const ext = m[2] || '';
    for (let i = 1; i < 100; i++) {
      const cand = P.join(dir, `${stem}${i === 1 ? suffix : `${suffix.replace(/\)$/, '')} ${i})`}${ext}`);
      if (!(await s.host.exists(cand))) return cand;
    }
    throw new HttpError(409, 'too many copies with that name');
  }
}

// NUL bytes or invalid UTF-8 in the first 8 KB → treat as binary.
export function isBinary(buf) {
  const head = buf.subarray(0, 8192);
  if (head.includes(0)) return true;
  try { new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, lastCompleteUtf8(head))); return false; } catch { return true; }
}
function lastCompleteUtf8(b) {
  // don't fail on a multi-byte character cut at the 8 KB boundary
  let i = b.length; let back = 0;
  while (i > 0 && back < 4 && (b[i - 1] & 0xc0) === 0x80) { i--; back++; }
  if (i > 0 && b[i - 1] >= 0xc0) return i - 1;
  return b.length;
}

// JSON.parse error with line/column. V8 doesn't always give a position, so a small validator finds it.
export function jsonError(text) {
  try { JSON.parse(text); return null; } catch (e) {
    const loc = locateJsonError(text);
    const pos = loc?.pos ?? 0; const before = text.slice(0, pos);
    return { line: before.split('\n').length, col: pos - before.lastIndexOf('\n'), message: loc?.message || e.message };
  }
}
export function locateJsonError(t) {
  let i = 0;
  const err = (message) => { throw { pos: i, message }; };
  const ws = () => { while (i < t.length && ' \t\n\r'.includes(t[i])) i++; };
  const value = () => {
    ws();
    const c = t[i];
    if (c === '{') {
      i++; ws(); if (t[i] === '}') { i++; return; }
      for (;;) {
        ws(); if (t[i] !== '"') err(t[i] === '}' ? 'trailing comma before }' : 'expected a "quoted" key'); str(); ws();
        if (t[i] !== ':') err('expected : after the key'); i++; value(); ws();
        if (t[i] === ',') { i++; continue; } if (t[i] === '}') { i++; return; } err('expected , or }');
      }
    }
    if (c === '[') {
      i++; ws(); if (t[i] === ']') { i++; return; }
      for (;;) { ws(); if (t[i] === ']') err('trailing comma before ]'); value(); ws(); if (t[i] === ',') { i++; continue; } if (t[i] === ']') { i++; return; } err('expected , or ]'); }
    }
    if (c === '"') return str();
    const m = t.slice(i).match(/^(-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?|true|false|null)/);
    if (m) { i += m[0].length; return; }
    err(i >= t.length ? 'unexpected end of file' : `unexpected ${JSON.stringify(t[i])}`);
  };
  const str = () => {
    i++;
    while (i < t.length && t[i] !== '"') { if (t[i] === '\\') i++; else if (t[i] === '\n') err('line break inside a string (missing closing quote?)'); i++; }
    if (i >= t.length) err('missing closing quote'); i++;
  };
  try { value(); ws(); if (i < t.length) err('unexpected text after the end'); return null; } catch (e) { return e.pos != null ? e : null; }
}
