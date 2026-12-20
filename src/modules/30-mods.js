// Mods: list the jars in mods/ (metadata read from inside each jar, identified on Modrinth by hash), enable/disable,
// remove (restorable from mods/.removed), update, upload, and install from Modrinth with dependency resolution.
import path from 'node:path';
import { HttpError } from '../http.js';
import { q } from '../host.js';
import { modrinth, seriesSiblings } from '../modrinth.js';
import { readZip } from '../ziputil.js';
import { openHostZip, readModMeta, hostDownload, hostSha1, hostList, loadersFor, pool, safeFileName } from '../contentlib.js';
import { withLock } from '../contentjob.js';

const REMOVED = 'mods/.removed';
const DAY = 86400e3;
const isJar = (n) => /\.jar(\.disabled)?$/i.test(n);
const baseName = (n) => n.replace(/\.disabled$/i, '');

export default function mods(ctx) {
  const { app, db } = ctx;
  db.exec(`
    CREATE TABLE IF NOT EXISTS mods_meta (sha1 TEXT PRIMARY KEY, meta TEXT, icon BLOB, icon_type TEXT, at INTEGER);
    CREATE TABLE IF NOT EXISTS mods_modrinth (sha1 TEXT PRIMARY KEY, version TEXT, at INTEGER);
  `);
  const shaCache = new Map(); // `${abs}|${size}|${mtime}` → sha1
  const listCache = new Map(); // server id → { at, mods, removed }
  const updCache = new Map(); // server id → { at, key, updates }

  const getMeta = db.prepare('SELECT meta, icon IS NOT NULL AS hasIcon FROM mods_meta WHERE sha1 = ?');
  const putMeta = db.prepare('INSERT OR REPLACE INTO mods_meta (sha1, meta, icon, icon_type, at) VALUES (?, ?, ?, ?, ?)');
  const getIcon = db.prepare('SELECT icon, icon_type FROM mods_meta WHERE sha1 = ?');
  const getMr = db.prepare('SELECT version, at FROM mods_modrinth WHERE sha1 = ?');
  const putMr = db.prepare('INSERT OR REPLACE INTO mods_modrinth (sha1, version, at) VALUES (?, ?, ?)');

  const target = async (server) => {
    const c = await ctx.services.versions?.current(server).catch(() => null);
    return { mc: c?.mc || null, loader: c?.loader || null, loaderVersion: c?.loaderVersion || null };
  };

  // ---------- inventory ----------
  async function readFolder(server, rel) {
    const dir = server.resolve(rel);
    const files = (await hostList(server.host, dir)).filter((f) => isJar(f.name));
    const need = files.filter((f) => !shaCache.has(`${dir}/${f.name}|${f.size}|${f.mtime}`));
    if (need.length) {
      const sums = await hostSha1(server.host, need.map((f) => `${dir}/${f.name}`));
      for (const f of need) if (sums[`${dir}/${f.name}`]) shaCache.set(`${dir}/${f.name}|${f.size}|${f.mtime}`, sums[`${dir}/${f.name}`]);
    }
    const out = files.map((f) => ({ file: f.name, size: f.size, mtime: f.mtime, sha1: shaCache.get(`${dir}/${f.name}|${f.size}|${f.mtime}`) || null, abs: `${dir}/${f.name}` }));
    // metadata from inside the jars (cached by hash)
    const stale = (row) => !row || (row.meta && /"loader":"fabric"/.test(row.meta) && !/"v":2/.test(row.meta)); // re-read entries from before dependency ranges were kept
    await pool(out.filter((m) => m.sha1 && stale(getMeta.get(m.sha1))), 4, async (m) => {
      let meta = null, icon = null, type = null;
      try {
        const z = await openHostZip(server.host, m.abs, m.size);
        meta = await readModMeta(z);
        if (meta?.icon) {
          icon = await z.read(meta.icon).catch(() => null);
          type = /\.jpe?g$/i.test(meta.icon) ? 'image/jpeg' : /\.webp$/i.test(meta.icon) ? 'image/webp' : 'image/png';
          if (icon && icon.length > 512 * 1024) icon = null;
        }
      } catch (e) { meta = { error: `can't read this jar: ${e.message}` }; }
      putMeta.run(m.sha1, JSON.stringify(meta), icon, type, Date.now());
    });
    for (const m of out) {
      const row = m.sha1 ? getMeta.get(m.sha1) : null;
      m.meta = row ? JSON.parse(row.meta) : null;
      m.hasIcon = !!row?.hasIcon;
    }
    return out;
  }

  // Identify jars on Modrinth by sha1 (cached; unknown hashes are re-checked after 12 h).
  async function identify(list) {
    const now = Date.now();
    const ask = list.filter((m) => { const r = m.sha1 && getMr.get(m.sha1); return m.sha1 && (!r || (!r.version && now - r.at > DAY / 2) || now - r.at > 7 * DAY); }).map((m) => m.sha1);
    let offline = false;
    if (ask.length) {
      try {
        const found = await modrinth.versionFiles(ask);
        for (const h of ask) putMr.run(h, found[h] ? JSON.stringify(slimVersion(found[h])) : null, now);
      } catch { offline = true; }
    }
    const versions = new Map();
    for (const m of list) { const r = m.sha1 && getMr.get(m.sha1); if (r?.version) versions.set(m.sha1, JSON.parse(r.version)); }
    let projects = new Map();
    try { projects = new Map((await modrinth.projects([...versions.values()].map((v) => v.project_id))).map((p) => [p.id, p])); } catch { offline = true; }
    for (const m of list) {
      const v = versions.get(m.sha1);
      if (!v) { m.modrinth = null; continue; }
      const p = projects.get(v.project_id);
      m.modrinth = {
        projectId: v.project_id, versionId: v.id, versionNumber: v.version_number, versionType: v.version_type, date: v.date_published,
        gameVersions: v.game_versions, loaders: v.loaders, slug: p?.slug || null, title: p?.title || null, iconUrl: p?.icon_url || null,
        clientSide: p?.client_side || null, serverSide: p?.server_side || null, description: p?.description || null,
        url: p ? `https://modrinth.com/mod/${p.slug}` : `https://modrinth.com/project/${v.project_id}`, file: v.file,
      };
    }
    return { offline };
  }
  const slimVersion = (v) => {
    const f = v.files?.find((x) => x.primary) || v.files?.[0];
    return { id: v.id, project_id: v.project_id, version_number: v.version_number, version_type: v.version_type, date_published: v.date_published, game_versions: v.game_versions, loaders: v.loaders, dependencies: v.dependencies, file: f ? { url: f.url, filename: f.filename, sha1: f.hashes?.sha1, sha512: f.hashes?.sha512, size: f.size } : null, files: (v.files || []).map((x) => ({ filename: x.filename, sha1: x.hashes?.sha1, sha512: x.hashes?.sha512, url: x.url, size: x.size })) };
  };

  async function configFiles(server) {
    const r = await server.host.run(`cd -- ${q(server.resolve('config'))} 2>/dev/null && find . -maxdepth 2 -mindepth 1 \\( -type f -o -type d \\) 2>/dev/null | head -3000`, { timeout: 20000 });
    return r.stdout.toString().split('\n').filter(Boolean).map((p) => p.replace(/^\.\//, ''));
  }
  const configsFor = (all, id) => {
    if (!id) return [];
    const ids = [...new Set([id, id.replace(/-/g, '_'), id.replace(/_/g, '-'), id.replace(/[-_]/g, '')])].map((x) => x.toLowerCase());
    return all.filter((p) => { const top = p.split('/')[0].toLowerCase(); return !p.includes('/') && ids.some((x) => top === x || top.startsWith(x + '.') || top.startsWith(x + '-') || top.startsWith(x + '_')); })
      .map((p) => `config/${p}`).slice(0, 12);
  };

  // Full inventory for a server: [{ file, enabled, size, sha1, meta, modrinth, configs, iconUrl }]
  async function inventory(server, { identify: ident = true, fresh = false } = {}) {
    const hit = listCache.get(server.id);
    if (!fresh && hit && Date.now() - hit.at < 15000 && (!ident || hit.identified)) return hit.mods;
    const [list, cfg] = await Promise.all([readFolder(server, 'mods'), configFiles(server).catch(() => [])]);
    let offline = false;
    if (ident) offline = (await identify(list)).offline;
    for (const m of list) {
      m.enabled = !/\.disabled$/i.test(m.file);
      m.configs = configsFor(cfg, m.meta?.id);
      m.iconUrl = m.modrinth?.iconUrl || (m.hasIcon ? `/api/servers/${encodeURIComponent(server.id)}/mods/${encodeURIComponent(m.file)}/icon?h=${m.sha1?.slice(0, 8)}` : null);
      delete m.abs;
    }
    list.sort((a, b) => (a.modrinth?.title || a.meta?.name || a.file).localeCompare(b.modrinth?.title || b.meta?.name || b.file, undefined, { sensitivity: 'base' }));
    list.offline = offline;
    listCache.set(server.id, { at: Date.now(), mods: list, identified: ident });
    return list;
  }
  async function removedList(server) {
    const list = await readFolder(server, REMOVED);
    await identify(list).catch(() => {});
    for (const m of list) {
      const mm = m.file.match(/^(\d{13})-(.+)$/);
      m.removedAt = mm ? Number(mm[1]) : m.mtime; m.original = mm ? mm[2] : m.file;
      m.iconUrl = m.modrinth?.iconUrl || (m.hasIcon ? `/api/servers/${encodeURIComponent(server.id)}/mods/${encodeURIComponent(m.file)}/icon?removed=1&h=${m.sha1?.slice(0, 8)}` : null);
      delete m.abs;
    }
    return list.sort((a, b) => b.removedAt - a.removedAt);
  }
  const invalidate = (server) => { listCache.delete(server.id); updCache.delete(server.id); };
  for (const s of ctx.servers.values()) s.on('profile', () => invalidate(s)); // another mods folder now

  // ---------- updates ----------
  async function updates(server, { fresh = false } = {}) {
    const t = await target(server);
    if (!t.mc || !t.loader) return { target: t, updates: {}, checkedAt: null, error: t.loader ? null : 'no mod loader detected' };
    const inv = await inventory(server);
    const ids = inv.filter((m) => m.modrinth);
    const key = `${t.mc}|${t.loader}|${ids.map((m) => m.sha1).join(',')}`;
    const hit = updCache.get(server.id);
    if (!fresh && hit && hit.key === key && Date.now() - hit.at < 30 * 60e3) return hit.value;
    const res = await modrinth.versionFilesUpdate(ids.map((m) => m.sha1), { loaders: loadersFor(t.loader), game_versions: [t.mc], ttl: fresh ? 1 : 20 * 60e3 });
    const out = {};
    for (const m of ids) {
      const u = res[m.sha1];
      if (!u || u.id === m.modrinth.versionId) continue;
      if (m.modrinth.date && u.date_published && new Date(u.date_published) <= new Date(m.modrinth.date)) continue;
      const f = slimVersion(u).file;
      if (!f || f.sha1 === m.sha1) continue;
      out[m.file] = { versionId: u.id, versionNumber: u.version_number, type: u.version_type, date: u.date_published, changelog: (u.changelog || '').slice(0, 20000), file: f, from: m.modrinth.versionNumber };
    }
    const value = { target: t, updates: out, checkedAt: Date.now() };
    updCache.set(server.id, { at: Date.now(), key, value });
    return value;
  }

  // ---------- file operations ----------
  function findMod(list, file) {
    const m = list.find((x) => x.file === file);
    if (!m) throw new HttpError(404, `no mod file called ${file}`);
    return m;
  }
  const mv = (server, from, to) => server.host.sh(`mkdir -p -- ${q(path.posix.dirname(server.resolve(to)))} && mv -f -- ${q(server.resolve(from))} ${q(server.resolve(to))}`);
  const changed = (server, action, detail) => {
    invalidate(server);
    ctx.db.audit(server.id, `mods:${action}`, detail);
    server.needsRestart('mods', 'mod changes');
    server.emit('push', { type: 'mods-changed', data: { action, at: Date.now() } });
  };
  async function moveToRemoved(server, file) {
    const dest = `${REMOVED}/${Date.now()}-${baseName(file)}`;
    await mv(server, `mods/${file}`, dest);
    return dest;
  }
  const guard = (server) => { if (server.busy) throw new HttpError(409, `busy: ${server.busy}`); };

  // Download a Modrinth version's primary file into mods/. Keeps a replaced file in .removed. Returns the new file name.
  async function installVersion(server, v, { replace = null, disabled = false } = {}) {
    const f = v.file || slimVersion(v).file;
    if (!f) throw new Error(`${v.version_number || v.id} has no downloadable file`);
    const name = safeFileName(f.filename);
    if (!/\.jar$/i.test(name)) throw new Error(`${name} isn't a jar`);
    const final = disabled ? `${name}.disabled` : name;
    const tmp = `mods/.${name}.spawnpoint-new`;
    await hostDownload(server.host, f.url, server.resolve(tmp), { sha512: f.sha512, sha1: f.sha1 });
    if (replace) await moveToRemoved(server, replace);
    const existing = (await hostList(server.host, server.resolve('mods'))).find((x) => x.name === final || x.name === `${name}.disabled` || x.name === name);
    if (existing && existing.name !== replace) await moveToRemoved(server, existing.name);
    await mv(server, tmp, `mods/${final}`);
    return final;
  }

  // Newest version of a project that runs on (loader, mc): release > beta > alpha.
  // With { loose: true }, falls back to builds for another release of the same series (26.4 for 26.4.1).
  async function pickVersion(project, t, { loose = false } = {}) {
    const rank = { release: 0, beta: 1, alpha: 2 };
    const best = (list) => list.filter((v) => v.files?.length).sort((a, b) => (rank[a.version_type] - rank[b.version_type]) || (new Date(b.date_published) - new Date(a.date_published)))[0] || null;
    const exact = best(await modrinth.projectVersions(project, { loaders: loadersFor(t.loader), game_versions: [t.mc] }));
    if (exact || !loose) return exact;
    const sib = (await seriesSiblings(t.mc)).filter((v) => v !== t.mc);
    if (!sib.length) return null;
    const v = best(await modrinth.projectVersions(project, { loaders: loadersFor(t.loader), game_versions: sib }));
    if (v) v.looseMatch = v.game_versions.filter((g) => sib.includes(g)).at(-1);
    return v;
  }

  // Plan an install: the chosen version, required dependencies (recursively), optional ones, and warnings.
  async function plan(server, { project, version }) {
    const t = await target(server);
    if (!t.loader) throw new HttpError(409, "this server has no mod loader. Install Fabric on the Versions page first.");
    if (!['fabric', 'quilt'].includes(t.loader)) throw new HttpError(409, `installing from Modrinth is supported for Fabric servers; this one runs ${t.loader}`);
    const inv = await inventory(server);
    const byProject = new Map(inv.filter((m) => m.modrinth).map((m) => [m.modrinth.projectId, m]));
    const byModId = new Map(inv.filter((m) => m.meta?.id).map((m) => [m.meta.id, m]));
    const p = await modrinth.project(project);
    const v = version ? await modrinth.version(version) : await pickVersion(p.id, t, { loose: true });
    if (!v) throw new HttpError(404, `${p.title} has no version for ${titleLoader(t.loader)} on Minecraft ${t.mc}`);
    if (v.project_id !== p.id) throw new HttpError(400, 'that version belongs to another project');
    const compatible = v.game_versions.includes(t.mc) && v.loaders.some((l) => loadersFor(t.loader).includes(l));
    const warnings = [];
    if (!compatible && v.looseMatch) warnings.push(`There's no build tagged for ${t.mc} yet, so this is the ${v.looseMatch} build. Patch releases usually work with it.`);
    else if (!compatible) warnings.push(`${v.version_number} is made for ${v.loaders.join('/')} ${v.game_versions.slice(-3).join(', ')}, not ${titleLoader(t.loader)} ${t.mc}. It will probably not load.`);
    const clientOnly = p.server_side === 'unsupported';
    const existing = byProject.get(p.id) || byModId.get(p.slug) || null;
    const deps = []; const optional = []; const missing = []; const seen = new Set([p.id]);
    const queue = [{ v, from: p.title }];
    while (queue.length) {
      const { v: cur, from } = queue.shift();
      for (const d of cur.dependencies || []) {
        let pid = d.project_id;
        if (!pid && d.version_id) pid = (await modrinth.version(d.version_id).catch(() => null))?.project_id;
        if (!pid || seen.has(pid)) continue;
        if (d.dependency_type === 'incompatible') {
          const clash = byProject.get(pid);
          if (clash) warnings.push(`${from} doesn't work together with ${clash.modrinth.title || clash.file}, which is installed.`);
          continue;
        }
        if (d.dependency_type !== 'required' && d.dependency_type !== 'optional') continue;
        seen.add(pid);
        const dp = await modrinth.project(pid).catch(() => null);
        const installed = byProject.get(pid) || (dp && byModId.get(dp.slug));
        if (d.dependency_type === 'optional') { optional.push({ project: projSummary(dp, pid), reason: `optional for ${from}`, installed: !!installed }); continue; }
        if (installed) { deps.push({ project: projSummary(dp, pid), installed: true, file: installed.file, reason: `needed by ${from}` }); continue; }
        let dv = null;
        if (d.version_id) { dv = await modrinth.version(d.version_id).catch(() => null); if (dv && !(dv.game_versions.includes(t.mc) && dv.loaders.some((l) => loadersFor(t.loader).includes(l)))) dv = null; }
        dv ||= await pickVersion(pid, t, { loose: true }).catch(() => null);
        if (!dv) { missing.push({ project: projSummary(dp, pid), reason: `needed by ${from}, but it has no build for ${titleLoader(t.loader)} ${t.mc}` }); continue; }
        deps.push({ project: projSummary(dp, pid), version: verSummary(dv), reason: `needed by ${from}`, clientOnly: dp?.server_side === 'unsupported' });
        queue.push({ v: dv, from: dp?.title || pid });
      }
    }
    if (missing.length) warnings.push(`${missing.length} required ${missing.length === 1 ? 'dependency has' : 'dependencies have'} no compatible build, so ${p.title} may not load.`);
    return { target: t, project: projSummary(p), version: verSummary(v), compatible, clientOnly, existing: existing ? { file: existing.file, version: existing.modrinth?.versionNumber || existing.meta?.version } : null, deps, optional, missing, warnings };
  }
  const projSummary = (p, id) => p ? { id: p.id, slug: p.slug, title: p.title, icon: p.icon_url, description: p.description, clientSide: p.client_side, serverSide: p.server_side } : { id, slug: id, title: id };
  const verSummary = (v) => ({ id: v.id, number: v.version_number, name: v.name, type: v.version_type, date: v.date_published, gameVersions: v.game_versions, loaders: v.loaders, file: slimVersion(v).file });
  const titleLoader = (l) => ({ fabric: 'Fabric', quilt: 'Quilt', forge: 'Forge', neoforge: 'NeoForge' })[l] || l || 'vanilla';

  async function install(server, body) {
    const pl = await plan(server, body);
    if (pl.clientOnly && !body.force) throw new HttpError(400, `${pl.project.title} is a client-only mod: it does nothing on a server (players install it themselves).`);
    const extra = Array.isArray(body.optional) ? body.optional : [];
    const steps = [...pl.deps.filter((d) => !d.installed && d.version), { project: pl.project, version: pl.version, main: true }];
    for (const id of extra) {
      const o = pl.optional.find((x) => x.project.id === id && !x.installed);
      if (!o) continue;
      const ov = await pickVersion(id, pl.target).catch(() => null);
      if (ov) steps.unshift({ project: o.project, version: verSummary(ov) });
    }
    const installed = []; const failed = [];
    let i = 0;
    for (const st of steps) {
      server.emit('push', { type: 'content-progress', data: { op: 'mods-install', text: `Installing ${st.project.title}…`, done: i, total: steps.length } });
      try {
        const replace = st.main && pl.existing ? pl.existing.file : null;
        const file = await installVersion(server, { file: st.version.file, version_number: st.version.number }, { replace });
        installed.push({ title: st.project.title, file, version: st.version.number });
      } catch (e) { failed.push({ title: st.project.title, error: e.message }); if (st.main) break; }
      i++;
    }
    server.emit('push', { type: 'content-progress', data: { op: 'mods-install', text: 'Done', done: steps.length, total: steps.length, finished: true } });
    if (installed.length) changed(server, 'install', { project: pl.project.slug, version: pl.version.number, with: installed.map((x) => x.title) });
    if (!installed.some((x) => x.title === pl.project.title)) throw new HttpError(502, `couldn't install ${pl.project.title}: ${failed.at(-1)?.error || 'unknown error'}`);
    return { installed, failed };
  }

  ctx.services.mods = { inventory, invalidate, installVersion, pickVersion, updates, identify: (list) => identify(list) };

  // ---------- routes ----------
  const S = (params) => ctx.server(params);

  app.get('/api/servers/:sid/mods', async ({ params, query }) => {
    const s = S(params);
    const [list, removed, t] = await Promise.all([inventory(s, { fresh: query.fresh === '1' }), removedList(s).catch(() => []), target(s)]);
    return { mods: list, removed, target: t, offline: !!list.offline, restartRequired: s.snapshot().restartRequired.length > 0, running: s.running };
  });

  app.get('/api/servers/:sid/mods/updates', async ({ params, query }) => updates(S(params), { fresh: query.fresh === '1' }));

  app.post('/api/servers/:sid/mods/:file/toggle', ({ params, body }) => withLock(S(params), async () => {
    const s = S(params); guard(s);
    const m = findMod(await inventory(s, { identify: false, fresh: true }), params.file);
    const enable = body.enabled ?? !m.enabled;
    if (enable === m.enabled) return { file: m.file };
    const to = enable ? baseName(m.file) : `${m.file}.disabled`;
    await mv(s, `mods/${m.file}`, `mods/${to}`);
    changed(s, enable ? 'enable' : 'disable', m.file);
    return { file: to };
  }));

  app.post('/api/servers/:sid/mods/bulk', ({ params, body }) => withLock(S(params), async () => {
    const s = S(params); guard(s);
    const list = await inventory(s, { identify: false, fresh: true });
    const files = Array.isArray(body.files) ? body.files : [];
    let n = 0;
    for (const f of files) {
      const m = list.find((x) => x.file === f); if (!m) continue;
      if (body.action === 'enable' && !m.enabled) { await mv(s, `mods/${m.file}`, `mods/${baseName(m.file)}`); n++; }
      else if (body.action === 'disable' && m.enabled) { await mv(s, `mods/${m.file}`, `mods/${m.file}.disabled`); n++; }
      else if (body.action === 'remove') { await moveToRemoved(s, m.file); n++; }
    }
    if (n) changed(s, `bulk-${body.action}`, files);
    return { changed: n };
  }));

  app.delete('/api/servers/:sid/mods/removed', ({ params }) => withLock(S(params), async () => {
    const s = S(params); guard(s);
    const list = await readFolder(s, REMOVED);
    for (const m of list) await s.host.run(`rm -f -- ${q(s.resolve(`${REMOVED}/${m.file}`))}`);
    ctx.db.audit(s.id, 'mods:delete-all-removed', `${list.length} files`);
    return { deleted: list.length };
  }));

  app.delete('/api/servers/:sid/mods/:file', ({ params }) => withLock(S(params), async () => {
    const s = S(params); guard(s);
    const m = findMod(await inventory(s, { identify: false, fresh: true }), params.file);
    const dest = await moveToRemoved(s, m.file);
    changed(s, 'remove', m.file);
    return { removed: path.posix.basename(dest) };
  }));

  app.post('/api/servers/:sid/mods/removed/:file/restore', ({ params }) => withLock(S(params), async () => {
    const s = S(params); guard(s);
    const m = findMod(await readFolder(s, REMOVED), params.file);
    const original = m.file.replace(/^\d{13}-/, '');
    const current = await inventory(s, { identify: false, fresh: true });
    // restoring an old copy of a mod that's installed again: the installed one goes to .removed instead
    const clash = current.filter((x) => x.file === original || x.file === `${original}.disabled` || (m.meta?.id && x.meta?.id === m.meta.id));
    for (const c of clash) await moveToRemoved(s, c.file);
    await mv(s, `${REMOVED}/${m.file}`, `mods/${original}`);
    changed(s, 'restore', original);
    return { file: original, replaced: clash.map((c) => c.file) };
  }));

  app.delete('/api/servers/:sid/mods/removed/:file', ({ params }) => withLock(S(params), async () => {
    const s = S(params); guard(s);
    const m = findMod(await readFolder(s, REMOVED), params.file);
    await s.host.sh(`rm -f -- ${q(s.resolve(`${REMOVED}/${m.file}`))}`);
    ctx.db.audit(s.id, 'mods:delete', m.file);
    return { deleted: m.file };
  }));

  app.post('/api/servers/:sid/mods/:file/update', ({ params }) => withLock(S(params), async () => {
    const s = S(params); guard(s);
    const m = findMod(await inventory(s, { fresh: true }), params.file);
    const u = (await updates(s)).updates[m.file];
    if (!u) throw new HttpError(409, `${m.modrinth?.title || m.file} is already up to date`);
    const file = await installVersion(s, u, { replace: m.file, disabled: !m.enabled });
    changed(s, 'update', { file: m.file, to: u.versionNumber });
    return { file, version: u.versionNumber };
  }));

  app.post('/api/servers/:sid/mods/update-all', ({ params }) => withLock(S(params), async () => {
    const s = S(params); guard(s);
    const inv = await inventory(s, { fresh: true });
    const ups = (await updates(s)).updates;
    const todo = inv.filter((m) => ups[m.file]);
    const done = []; const failed = []; let i = 0;
    await pool(todo, 3, async (m) => {
      try { await installVersion(s, ups[m.file], { replace: m.file, disabled: !m.enabled }); done.push(m.modrinth?.title || m.file); }
      catch (e) { failed.push({ title: m.modrinth?.title || m.file, error: e.message }); }
      s.emit('push', { type: 'content-progress', data: { op: 'mods-update', text: `Updated ${++i} of ${todo.length}`, done: i, total: todo.length } });
    });
    s.emit('push', { type: 'content-progress', data: { op: 'mods-update', finished: true, done: todo.length, total: todo.length } });
    if (done.length) changed(s, 'update-all', done);
    return { updated: done, failed };
  }));

  // Raw upload: POST /mods/upload?name=foo.jar[&force=1] with the jar as the body.
  app.post('/api/servers/:sid/mods/upload', async ({ params, query, req }) => {
    const s = S(params); guard(s);
    const name = safeFileName(query.name || 'upload.jar');
    if (!/\.jar$/i.test(name)) throw new HttpError(400, 'only .jar files can be uploaded here (modpacks go on the Modpacks page)');
    const buf = await readBody(req, 256 * 1024 * 1024);
    let meta;
    try { const z = readZip(buf); meta = await readModMeta({ read: async (n) => z.read(n) }); } catch { throw new HttpError(400, `${name} isn't a valid jar (zip) file`); }
    if (!meta) throw new HttpError(400, `${name} isn't a mod: it has no fabric.mod.json, quilt.mod.json or mods.toml inside`);
    const t = await target(s);
    const ok = !t.loader || loadersFor(t.loader).includes(meta.loader);
    if (!ok && query.force !== '1') throw new HttpError(400, `${meta.name} is a ${titleLoader(meta.loader)} mod, but this server runs ${titleLoader(t.loader)}. It won't load.`);
    return withLock(s, async () => {
      const inv = await inventory(s, { identify: false, fresh: true });
      const replaced = inv.filter((x) => x.file === name || x.file === `${name}.disabled` || (meta.id && x.meta?.id === meta.id));
      const tmp = `mods/.${name}.spawnpoint-up`;
      await s.host.writeFile(s.resolve(tmp), buf);
      for (const r of replaced) await moveToRemoved(s, r.file);
      await mv(s, tmp, `mods/${name}`);
      changed(s, 'upload', { file: name, id: meta.id, version: meta.version });
      return { file: name, meta, replaced: replaced.map((r) => r.file) };
    });
  }, { raw: true });

  // ---------- Modrinth browse ----------
  app.get('/api/servers/:sid/mods/search', async ({ params, query }) => {
    const s = S(params);
    const t = await target(s);
    const side = query.side || 'server';
    const type = query.type === 'modpack' ? 'modpack' : 'mod';
    const facets = [[`project_type:${type}`]];
    const loaders = loadersFor(t.loader || 'fabric');
    if (query.loader !== 'any') facets.push(loaders.map((l) => `categories:${l}`));
    if (t.mc && query.version !== 'any') facets.push([`versions:${query.mc || t.mc}`]);
    if (side === 'server') facets.push(['server_side!=unsupported']);
    else if (side === 'client') facets.push(['client_side!=unsupported']);
    for (const c of String(query.category || '').split(',').filter(Boolean)) facets.push([`categories:${c}`]);
    const sortMap = { relevance: 'relevance', downloads: 'downloads', follows: 'follows', newest: 'newest', updated: 'updated' };
    const r = await modrinth.search({ query: query.q || '', facets, index: sortMap[query.sort] || 'relevance', offset: Number(query.offset) || 0, limit: Math.min(Number(query.limit) || 24, 50) });
    const inv = type === 'mod' ? await inventory(s).catch(() => []) : [];
    const installed = new Map(inv.filter((m) => m.modrinth).map((m) => [m.modrinth.projectId, m]));
    const byModId = new Map(inv.filter((m) => m.meta?.id).map((m) => [m.meta.id, m]));
    return {
      target: t, total: r.total_hits, offset: r.offset, nextOffset: r.offset + r.hits.length,
      hits: r.hits.filter((h) => side !== 'server' || h.server_side !== 'unsupported').map((h) => {
        const m = installed.get(h.project_id) || byModId.get(h.slug);
        return { id: h.project_id, slug: h.slug, title: h.title, description: h.description, icon: h.icon_url, author: h.author, downloads: h.downloads, follows: h.follows,
          categories: h.display_categories || h.categories, clientSide: h.client_side, serverSide: h.server_side, updated: h.date_modified, color: h.color, gallery: h.featured_gallery || h.gallery?.[0] || null,
          installed: m ? { file: m.file, enabled: m.enabled } : null };
      }),
    };
  });

  app.get('/api/servers/:sid/mods/categories', async () => {
    const all = await modrinth.categories();
    return all.filter((c) => c.project_type === 'mod' && c.header === 'categories').map((c) => ({ name: c.name, icon: c.icon }));
  });

  app.get('/api/servers/:sid/mods/project/:id', async ({ params }) => {
    const s = S(params);
    const t = await target(s);
    const p = await modrinth.project(params.id);
    const [versions, members, inv] = await Promise.all([
      modrinth.projectVersions(p.id, { include_changelog: false }).catch(() => []),
      modrinth.team(p.team).catch(() => []),
      p.project_type === 'mod' ? inventory(s).catch(() => []) : [],
    ]);
    const loaders = loadersFor(t.loader || 'fabric');
    const sib = (await seriesSiblings(t.mc)).filter((v) => v !== t.mc);
    const vs = versions.map((v) => {
      const loaderOk = v.loaders.some((l) => loaders.includes(l));
      const compatible = !!t.mc && v.game_versions.includes(t.mc) && loaderOk;
      return { id: v.id, number: v.version_number, name: v.name, type: v.version_type, date: v.date_published, downloads: v.downloads, gameVersions: v.game_versions, loaders: v.loaders,
        compatible, near: !compatible && loaderOk && v.game_versions.some((g) => sib.includes(g)), file: slimVersion(v).file };
    });
    const compat = vs.filter((v) => v.compatible);
    const others = vs.filter((v) => !v.compatible).sort((a, b) => b.near - a.near).slice(0, 25);
    const m = inv.find((x) => x.modrinth?.projectId === p.id);
    return {
      target: t,
      project: { id: p.id, slug: p.slug, type: p.project_type, title: p.title, description: p.description, body: p.body, icon: p.icon_url, color: p.color, downloads: p.downloads, followers: p.followers,
        categories: [...(p.categories || []), ...(p.additional_categories || [])], loaders: p.loaders, gameVersions: p.game_versions, clientSide: p.client_side, serverSide: p.server_side,
        license: p.license, published: p.published, updated: p.updated, gallery: (p.gallery || []).sort((a, b) => (b.featured - a.featured) || (a.ordering - b.ordering)).map((g) => ({ url: g.url, raw: g.raw_url, title: g.title, description: g.description })),
        links: { source: p.source_url, issues: p.issues_url, wiki: p.wiki_url, discord: p.discord_url, donate: (p.donation_urls || []).map((d) => ({ platform: d.platform, url: d.url })) },
        url: `https://modrinth.com/${p.project_type}/${p.slug}` },
      team: members.map((x) => ({ name: x.user?.username, role: x.role, avatar: x.user?.avatar_url })).filter((x) => x.name),
      versions: compat, otherVersions: others, totalVersions: versions.length,
      installed: m ? { file: m.file, enabled: m.enabled, versionId: m.modrinth.versionId, versionNumber: m.modrinth.versionNumber } : null,
    };
  });

  app.get('/api/servers/:sid/mods/:file/icon', async ({ params, query, res }) => {
    const s = S(params);
    const list = query.removed ? await readFolder(s, REMOVED) : await inventory(s, { identify: false });
    const m = list.find((x) => x.file === params.file);
    const row = m?.sha1 && getIcon.get(m.sha1);
    if (!row?.icon) {
      const url = m?.modrinth?.iconUrl;
      if (url) { res.writeHead(302, { Location: url, 'Cache-Control': 'max-age=3600' }); res.end(); return; }
      throw new HttpError(404, 'no icon');
    }
    res.writeHead(200, { 'Content-Type': row.icon_type || 'image/png', 'Cache-Control': 'private, max-age=86400', 'Content-Length': row.icon.length });
    res.end(Buffer.from(row.icon));
  });

  app.post('/api/servers/:sid/mods/plan', async ({ params, body }) => plan(S(params), body));
  app.post('/api/servers/:sid/mods/install', ({ params, body }) => { const s = S(params); guard(s); return withLock(s, () => install(s, body)); });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (d) => { size += d.length; if (size > limit) { reject(new HttpError(413, 'file too large')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
export { readBody };
