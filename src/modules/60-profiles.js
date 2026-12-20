// Profiles: several complete server setups (world, mods, config, whitelist, even the Minecraft version) that take
// turns on the same address. Each profile is a full server folder in <profiles dir>/<id>/, and the configured server
// folder becomes a symlink to the active one. Switching = stop, swap the symlink atomically, start.
import path from 'node:path';
import { HttpError } from '../http.js';
import { q } from '../host.js';

const META = '.spawnpoint-profile.json';
const COLORS = ['orange', 'gold', 'red', 'green', 'blue', 'purple', 'pink', 'teal'];
// Module state in the db that describes the server folder, not the server: stashed per profile on every switch so
// e.g. the Modpacks page doesn't show (or undo) the other profile's pack.
const PER_PROFILE_KV = ['modpacks:installed', 'modpacks:export', 'versions:history', 'activity:backfilled', 'chat:clearedBefore'];
const slug = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 40) || 'profile';

// A start script that cds into the server folder and runs "../jdk/bin/java" breaks once that folder is a symlink:
// the kernel resolves ".." from the real folder, inside the profiles dir. Returns the script with the path made absolute.
export function pinJavaPath(text, dir) {
  return text.replace(/(^|\s)(["']?)(\.\.\/(?:[^\s"']*\/)?java)\2(?=\s|$)/gm, (_, pre, quote, rel) => {
    const abs = path.posix.resolve(dir, rel);
    return pre + (/^[\w@%+=:,./-]+$/.test(abs) ? quote + abs + quote : q(abs));
  });
}

export default function profiles(ctx) {
  const { app, server: getServer, db } = ctx;
  const cache = new Map(); // sid → { at, data }
  const pending = new Map(); // sid → { id, mode, at, timer }

  const progress = (s, data) => s.emit('push', { type: 'profiles-progress', data: { at: Date.now(), ...data } });

  async function layout(s) {
    const dir = s.dir;
    const parent = path.posix.dirname(dir);
    const pdir = s.cfg.profiles?.dir ? await s.host.expand(s.cfg.profiles.dir) : path.posix.join(parent, 'profiles');
    const link = (await s.host.sh(`if [ -L ${q(dir)} ]; then readlink ${q(dir)}; elif [ -d ${q(dir)} ]; then echo __DIR__; else echo __NONE__; fi`)).trim();
    let active = null;
    if (link !== '__DIR__' && link !== '__NONE__') {
      const target = path.posix.resolve(parent, link);
      if (path.posix.dirname(target) === pdir) active = path.posix.basename(target);
    }
    return { dir, parent, pdir, link, enabled: !!active, active, isDir: link === '__DIR__' };
  }

  // One host round trip: metadata, sizes, mod counts, level name, whitelist for every profile folder.
  async function scan(s, L, folders) {
    const script = folders.map((f) => {
      const d = q(f);
      return `echo "@@P ${f.replace(/[\n"]/g, '')}"; cat ${d}/${META} 2>/dev/null; echo; echo "@@SIZE $(du -sb ${d} 2>/dev/null | cut -f1)";`
        + ` echo "@@MODS $(ls ${d}/mods/*.jar 2>/dev/null | wc -l)"; echo "@@LEVEL $(grep -m1 '^level-name=' ${d}/server.properties 2>/dev/null | cut -d= -f2-)";`
        + ` lvl=$(grep -m1 '^level-name=' ${d}/server.properties 2>/dev/null | cut -d= -f2-); echo "@@WORLD $(du -sb ${d}/"\${lvl:-world}" 2>/dev/null | cut -f1)";`
        + ` echo "@@VERS $(ls ${d}/versions 2>/dev/null | tr '\\n' ' ')"; echo "@@WL"; cat ${d}/whitelist.json 2>/dev/null; echo; echo "@@MTIME $(stat -c %Y ${d} 2>/dev/null)";`;
    }).join('\n');
    const out = folders.length ? await s.host.sh(script, { timeout: 120000 }) : '';
    const res = [];
    for (const block of out.split('@@P ').slice(1)) {
      const lines = block.split('\n'); const folder = lines.shift().trim();
      const text = lines.join('\n');
      const metaText = text.slice(0, text.indexOf('@@SIZE'));
      let meta = {}; try { meta = JSON.parse(metaText.trim() || '{}'); } catch {}
      const get = (k) => (text.match(new RegExp(`@@${k} ?(.*)`)) || [])[1]?.trim() || '';
      let whitelist = [];
      try { whitelist = JSON.parse(text.slice(text.indexOf('@@WL') + 4, text.indexOf('@@MTIME')).trim() || '[]').map((p) => p.name); } catch {}
      const versions = get('VERS').split(' ').filter(Boolean).sort(cmpVer);
      res.push({
        id: path.posix.basename(folder), folder, name: meta.name || path.posix.basename(folder), description: meta.description || '',
        color: meta.color || 'orange', createdAt: meta.createdAt || null, lastActiveAt: meta.lastActiveAt || null,
        mcVersion: meta.mcVersion || versions.at(-1) || null, loader: meta.loader || null,
        size: Number(get('SIZE')) || 0, worldSize: Number(get('WORLD')) || 0, mods: Number(get('MODS')) || 0,
        levelName: get('LEVEL') || 'world', whitelist, active: path.posix.basename(folder) === L.active,
      });
    }
    return res;
  }

  async function list(s, { fresh = false } = {}) {
    const hit = cache.get(s.id);
    if (!fresh && hit && Date.now() - hit.at < 60000) return hit.data;
    const L = await layout(s);
    let profilesList = [];
    if (L.enabled) {
      const folders = (await s.host.sh(`find ${q(L.pdir)} -mindepth 1 -maxdepth 1 -type d ! -name '.*' 2>/dev/null | sort`)).split('\n').filter(Boolean);
      profilesList = await scan(s, L, folders);
      const act = profilesList.find((p) => p.active);
      if (act && s.status.version && act.mcVersion !== s.status.version) { act.mcVersion = s.status.version; writeMeta(s, act.folder, { mcVersion: s.status.version }).catch(() => {}); }
      profilesList.sort((a, b) => (b.active - a.active) || (b.lastActiveAt || 0) - (a.lastActiveAt || 0) || a.name.localeCompare(b.name));
    } else if (L.isDir) {
      [profilesList[0]] = await scan(s, L, [L.dir]);
      profilesList[0].active = true; profilesList[0].name = s.name;
    }
    const trash = L.enabled ? (await s.host.sh(`du -sb ${q(L.pdir)}/.trash 2>/dev/null | cut -f1`).catch(() => '')).trim() : '';
    // backups live per profile: <backupDir>/<profile id>/
    s.baseBackupDir ??= s.backupDir;
    s.profileId = L.enabled ? L.active : null;
    s.backupDir = L.enabled ? path.posix.join(s.baseBackupDir, L.active) : s.baseBackupDir;
    const data = { enabled: L.enabled, active: L.active, profilesDir: L.pdir, profiles: profilesList, trashSize: Number(trash) || 0,
      pending: pending.get(s.id) ? { id: pending.get(s.id).id, mode: pending.get(s.id).mode, at: pending.get(s.id).at } : null, colors: COLORS };
    cache.set(s.id, { at: Date.now(), data });
    publishStatus(s, data);
    return data;
  }

  function publishStatus(s, data) {
    const act = data.profiles.find((p) => p.active);
    s.status.profile = data.enabled && act ? { id: act.id, name: act.name, color: act.color, count: data.profiles.length } : null;
    s.status.pendingSwitch = data.pending;
    s.emit('status', s.snapshot());
  }

  async function readMeta(s, folder) {
    try { return JSON.parse((await s.host.readFile(path.posix.join(folder, META))).toString('utf8')); } catch { return {}; }
  }
  async function writeMeta(s, folder, patch) {
    const meta = { ...(await readMeta(s, folder)), ...patch };
    await s.host.writeFile(path.posix.join(folder, META), JSON.stringify(meta, null, 2) + '\n');
    return meta;
  }

  async function uniqueId(s, L, name) {
    const base = slug(name); let id = base; let n = 2;
    while (await s.host.exists(path.posix.join(L.pdir, id))) id = `${base}-${n++}`;
    return id;
  }

  // Flush the world to disk and keep autosave off while copying it (only when copying the running profile's world).
  async function withSavesPaused(s, fn) {
    if (!s.running || !s.rcon) return fn();
    await s.query('save-off');
    try { await s.query('save-all flush'); return await fn(); } finally { await s.query('save-on'); }
  }

  // ---------- routes ----------
  app.get('/api/servers/:sid/profiles', async ({ params, query }) => list(getServer(params), { fresh: query.fresh === '1' }));

  // Turn profiles on: the current server folder becomes the first profile. Works while the server runs (rename
  // on the same filesystem; the running process keeps its open folder) when the profiles dir is on the same disk.
  app.post('/api/servers/:sid/profiles/enable', async ({ params, body }) => {
    const s = getServer(params);
    const L = await layout(s);
    if (L.enabled) throw new HttpError(409, 'profiles are already on');
    if (!L.isDir) throw new HttpError(409, `${L.dir} is not a folder`);
    const name = String(body.name || 'Main').trim().slice(0, 48);
    return s.exclusive('Turning on profiles', async () => {
      await s.host.sh(`mkdir -p ${q(L.pdir)}`);
      const id = await uniqueId(s, L, name);
      const same = (await s.host.sh(`[ "$(stat -c %d ${q(L.parent)})" = "$(stat -c %d ${q(L.pdir)})" ] && echo same || echo diff`)).trim() === 'same';
      if (!same && s.running) throw new HttpError(409, 'the profiles folder is on another disk: stop the server first');
      const target = path.posix.join(L.pdir, id);
      const rel = path.posix.relative(L.parent, target);
      if (s.startScript) {
        const text = (await s.host.readFile(s.startScript)).toString('utf8');
        const next = pinJavaPath(text, L.dir);
        if (next !== text) { await s.host.writeFile(s.startScript + '.bak', text); await s.host.writeFile(s.startScript, next); }
      }
      await s.host.sh(`cd ${q(L.parent)} && [ -d ${q(L.dir)} ] && [ ! -L ${q(L.dir)} ] && [ ! -e ${q(target)} ] && mv -T ${q(L.dir)} ${q(target)} && ln -s ${q(rel)} ${q(L.dir)}`);
      await writeMeta(s, target, { name, description: String(body.description || ''), color: COLORS.includes(body.color) ? body.color : 'orange', createdAt: Date.now(), lastActiveAt: Date.now(), mcVersion: s.status.version || null });
      s.profileId = id; s.backupDir = path.posix.join(s.baseBackupDir ?? s.backupDir, id);
      // existing activity history belongs to this first profile (activity is keyed "<server>#<profile>")
      try { db.prepare('UPDATE activity_events SET server = ? WHERE server = ?').run(`${s.id}#${id}`, s.id); } catch { /* activity module absent */ }
      // existing backups belong to this first profile
      s.baseBackupDir ??= s.backupDir;
      const bdir = path.posix.join(s.baseBackupDir, id);
      await s.host.sh(`mkdir -p ${q(bdir)} && find ${q(s.baseBackupDir)} -maxdepth 1 -type f -exec mv -t ${q(bdir)} {} +`).catch(() => {});
      db.audit(s.id, 'profiles:enable', name);
      return list(s, { fresh: true });
    });
  });

  // Create a profile. from: 'active' | <profile id>. mode: 'copy' (everything), 'new-world' (same version, mods and
  // settings, fresh world), 'fresh' (same version, no mods/config, fresh world). players: 'copy' | 'empty'.
  app.post('/api/servers/:sid/profiles', async ({ params, body }) => {
    const s = getServer(params);
    const L = await layout(s);
    if (!L.enabled) throw new HttpError(409, 'turn on profiles first');
    const name = String(body.name || '').trim().slice(0, 48);
    if (!name) throw new HttpError(400, 'give the profile a name');
    const mode = ['copy', 'new-world', 'fresh'].includes(body.mode) ? body.mode : 'new-world';
    const srcId = body.from && body.from !== 'active' ? String(body.from) : L.active;
    const src = path.posix.join(L.pdir, srcId);
    if (srcId.includes('/') || !(await s.host.exists(src))) throw new HttpError(404, 'source profile not found');
    const srcProps = (await s.host.readFile(path.posix.join(src, 'server.properties')).catch(() => Buffer.from(''))).toString();
    const level = (srcProps.match(/^level-name=(.*)$/m) || [])[1]?.trim() || 'world';
    return s.exclusive(`Creating profile ${name}`, async () => {
      const id = await uniqueId(s, L, name);
      const dst = path.posix.join(L.pdir, id);
      const ex = ['./logs', './crash-reports', `./${META}`, './.spawnpoint-trash', './session.lock'];
      if (mode !== 'copy') ex.push(`./${level}`, `./${level}_nether`, `./${level}_the_end`, './usercache.json');
      if (mode === 'fresh') ex.push('./mods', './config');
      if (body.players === 'empty') ex.push('./whitelist.json', './ops.json', './banned-players.json', './banned-ips.json');
      const excludes = ex.map((e) => `--exclude=${q(e)}`).join(' ');
      progress(s, { step: 'copy', label: `Copying ${mode === 'copy' ? 'everything' : 'the server files'}…` });
      const doCopy = () => s.host.sh(`mkdir -p ${q(dst)} && tar -C ${q(src)} ${excludes} -cf - . | tar -C ${q(dst)} -xf -`, { timeout: 0 });
      if (mode === 'copy' && srcId === L.active) await withSavesPaused(s, doCopy); else await doCopy();
      if (mode === 'fresh') await s.host.sh(`mkdir -p ${q(dst)}/mods ${q(dst)}/config`);
      if (body.players === 'empty') await s.host.sh(`cd ${q(dst)} && for f in whitelist.json ops.json banned-players.json banned-ips.json; do echo '[]' > "$f"; done`);
      // fresh worlds: new seed unless given; keep everything else from the source settings
      if (mode !== 'copy') {
        const props = (await s.host.readFile(path.posix.join(dst, 'server.properties')).catch(() => Buffer.from(''))).toString();
        const seed = String(body.seed ?? '').trim();
        const { updateProperties } = await import('../properties.js');
        await s.host.writeFile(path.posix.join(dst, 'server.properties'), updateProperties(props, { 'level-seed': seed, ...(body.levelType ? { 'level-type': body.levelType } : {}) }));
      }
      const srcMeta = await readMeta(s, src);
      await writeMeta(s, dst, { name, description: String(body.description || ''), color: COLORS.includes(body.color) ? body.color : COLORS[Math.floor(Math.random() * COLORS.length)], createdAt: Date.now(), lastActiveAt: null, mcVersion: srcMeta.mcVersion || (srcId === L.active ? s.status.version : null), createdFrom: srcId, createdMode: mode });
      progress(s, { step: 'done', label: `Profile ${name} is ready`, done: true });
      db.audit(s.id, 'profiles:create', `${name} (${mode} of ${srcId})`);
      return { id, ...(await list(s, { fresh: true })) };
    });
  });

  app.put('/api/servers/:sid/profiles/:id', async ({ params, body }) => {
    const s = getServer(params);
    const L = await layout(s);
    const folder = path.posix.join(L.pdir, params.id);
    if (params.id.includes('/') || params.id.startsWith('.') || !(await s.host.exists(folder))) throw new HttpError(404, 'no such profile');
    const patch = {};
    if (body.name != null) { patch.name = String(body.name).trim().slice(0, 48); if (!patch.name) throw new HttpError(400, 'name is empty'); }
    if (body.description != null) patch.description = String(body.description).slice(0, 300);
    if (body.color != null && COLORS.includes(body.color)) patch.color = body.color;
    await writeMeta(s, folder, patch);
    db.audit(s.id, 'profiles:edit', `${params.id} ${JSON.stringify(patch)}`);
    return list(s, { fresh: true });
  });

  // Delete = move to <profiles>/.trash (restorable); ?permanent=1 empties that profile from the trash.
  app.delete('/api/servers/:sid/profiles/:id', async ({ params }) => {
    const s = getServer(params);
    const L = await layout(s);
    if (params.id === L.active) throw new HttpError(409, 'switch to another profile before deleting this one');
    const folder = path.posix.join(L.pdir, params.id);
    if (params.id.includes('/') || params.id.startsWith('.') || !(await s.host.exists(folder))) throw new HttpError(404, 'no such profile');
    await s.host.sh(`mkdir -p ${q(L.pdir)}/.trash && mv -T ${q(folder)} ${q(`${L.pdir}/.trash/${params.id}-${new Date().toISOString().replace(/[:.]/g, '-')}`)}`);
    db.audit(s.id, 'profiles:delete', params.id);
    return list(s, { fresh: true });
  });

  app.get('/api/servers/:sid/profiles/trash', async ({ params }) => {
    const s = getServer(params);
    const L = await layout(s);
    const out = await s.host.sh(`for d in ${q(L.pdir)}/.trash/*/; do [ -d "$d" ] || continue; n=$(basename "$d"); sz=$(du -sb "$d" | cut -f1); nm=$(sed -n 's/.*"name": *"\\([^"]*\\)".*/\\1/p' "$d/${META}" 2>/dev/null | head -1); echo "$n	$sz	$nm"; done`).catch(() => '');
    return out.split('\n').filter(Boolean).map((l) => { const [folder, size, name] = l.split('\t'); return { folder, size: Number(size), name: name || folder }; });
  });
  app.post('/api/servers/:sid/profiles/trash/:folder/restore', async ({ params }) => {
    const s = getServer(params); const L = await layout(s);
    if (params.folder.includes('/')) throw new HttpError(400, 'bad name');
    const id = await uniqueId(s, L, params.folder.replace(/-\d{4}-\d\d-\d\dT.*$/, ''));
    await s.host.sh(`mv -T ${q(`${L.pdir}/.trash/${params.folder}`)} ${q(`${L.pdir}/${id}`)}`);
    db.audit(s.id, 'profiles:restore', id);
    return list(s, { fresh: true });
  });
  app.delete('/api/servers/:sid/profiles/trash/:folder', async ({ params }) => {
    const s = getServer(params); const L = await layout(s);
    if (params.folder.includes('/') || params.folder.startsWith('.')) throw new HttpError(400, 'bad name');
    await s.host.sh(`rm -rf -- ${q(`${L.pdir}/.trash/${params.folder}`)}`, { timeout: 0 });
    db.audit(s.id, 'profiles:purge', params.folder);
    return { ok: true };
  });

  // Switch. mode: 'now' | 'countdown' (warns players for `seconds`) | 'empty' (when the last player leaves) | 'cancel'.
  app.post('/api/servers/:sid/profiles/switch', async ({ params, body }) => {
    const s = getServer(params);
    const mode = body.mode || 'now';
    const prev = pending.get(s.id);
    if (prev) { clearInterval(prev.timer); pending.delete(s.id); }
    if (mode === 'cancel') { if (prev && s.running) s.say('Profile switch cancelled.').catch(() => {}); await list(s, { fresh: true }); return { ok: true }; }
    const L = await layout(s);
    if (!L.enabled) throw new HttpError(409, 'turn on profiles first');
    const id = String(body.id || '');
    if (id === L.active) throw new HttpError(409, 'that profile is already active');
    if (id.includes('/') || id.startsWith('.') || !(await s.host.exists(path.posix.join(L.pdir, id)))) throw new HttpError(404, 'no such profile');
    const target = (await readMeta(s, path.posix.join(L.pdir, id))).name || id;
    const start = body.start !== false;
    if (s.running && s.status.players.length && mode === 'countdown') {
      const seconds = Math.max(5, Math.min(600, Number(body.seconds) || 30));
      const at = Date.now() + seconds * 1000; const said = new Set();
      const marks = new Set([300, 120, 60, 30, 10, 5, 4, 3, 2, 1]);
      const p = { id, mode, at, timer: null };
      p.timer = setInterval(() => {
        const left = Math.round((at - Date.now()) / 1000);
        if (left <= 0) { clearInterval(p.timer); pending.delete(s.id); doSwitch(s, id, { start }).catch(() => {}); return; }
        if ((marks.has(left) || !said.size) && !said.has(left)) { const first = !said.size; said.add(left); s.say(`Server switching to "${target}" in ${left} second${left === 1 ? '' : 's'}.`, { quiet: !first }).catch(() => {}); }
      }, 250);
      pending.set(s.id, p); await list(s, { fresh: true });
      return { ok: true, scheduled: 'countdown', at };
    }
    if (s.running && s.status.players.length && mode === 'empty') {
      const p = { id, mode, at: Date.now(), timer: null };
      p.timer = setInterval(() => {
        if (!s.status.players.length && s.status.online) { clearInterval(p.timer); pending.delete(s.id); doSwitch(s, id, { start }).catch(() => {}); }
      }, 3000);
      pending.set(s.id, p); await list(s, { fresh: true });
      return { ok: true, scheduled: 'empty' };
    }
    // now: run in the background, progress over SSE
    doSwitch(s, id, { start }).catch(() => {});
    return { ok: true, started: true };
  });

  async function doSwitch(s, id, { start = true } = {}) {
    let from = null;
    try {
      return await s.exclusive('Switching profile', async () => {
        const L = await layout(s);
        from = L.active;
        const toFolder = path.posix.join(L.pdir, id);
        const toName = (await readMeta(s, toFolder)).name || id;
        const wasRunning = s.running || s.status.service.state === 'activating';
        if (wasRunning) {
          progress(s, { step: 'stop', label: 'Saving and stopping the server…', to: id });
          if (s.status.players.length) await s.say(`Switching to "${toName}" now. See you in a moment!`).catch(() => {});
          await s.stopAndWait();
        }
        progress(s, { step: 'swap', label: `Switching to ${toName}…`, to: id });
        await writeMeta(s, path.posix.join(L.pdir, from), { lastActiveAt: Date.now(), ...(s.status.version ? { mcVersion: s.status.version } : {}) }).catch(() => {});
        const rel = path.posix.relative(L.parent, toFolder);
        const tmp = path.posix.join(L.parent, '.spawnpoint-swap');
        await s.host.sh(`[ -L ${q(L.dir)} ] && ln -sfn ${q(rel)} ${q(tmp)} && mv -Tf ${q(tmp)} ${q(L.dir)}`);
        await writeMeta(s, toFolder, { lastActiveAt: Date.now() });
        s.profileId = id; s.backupDir = path.posix.join(s.baseBackupDir, id);
        const move = (fromKey, toKey) => {
          const v = db.getKv(s.id, fromKey, undefined);
          if (v === undefined) db.prepare('DELETE FROM kv WHERE server = ? AND key = ?').run(s.id, toKey); else db.setKv(s.id, toKey, v);
        };
        for (const k of PER_PROFILE_KV) { if (from) move(k, `${k}@${from}`); move(`${k}@${id}`, k); }
        await s.reconnect();
        s.emit('profile', { from, to: id });
        ctx.services.activity?.add?.(s, { kind: 'profile', text: `Switched to profile ${toName}`, data: { from, to: id } });
        db.audit(s.id, 'profiles:switch', `${from} → ${id}`);
        if (start || wasRunning) {
          progress(s, { step: 'start', label: `Starting ${toName}…`, to: id });
          const t0 = Date.now();
          await s.startAndWait();
          const until = Date.now() + 240000;
          // RCON only listens once the server is fully up; without RCON fall back to the "Done" log line
          const ready = async () => (s.rcon ? (await s.query('list')) !== null : s.status.readyAt >= t0);
          let ok = false;
          while (Date.now() < until && !(ok = s.running && await ready())) {
            if (s.status.service.state === 'failed' || s.status.service.state === 'inactive') throw new Error(`${toName} didn't start: check the console`);
            await new Promise((r) => setTimeout(r, 1500));
          }
          if (!ok) throw new Error(`${toName} is taking unusually long to start: check the console`);
        }
        cache.delete(s.id);
        await list(s, { fresh: true });
        progress(s, { step: 'done', label: `${toName} is live`, to: id, done: true });
        return { ok: true };
      });
    } catch (e) {
      progress(s, { step: 'error', label: e.message, error: true, to: id, from });
      cache.delete(s.id); list(s, { fresh: true }).catch(() => {});
      throw e;
    }
  }

  // Keep the sidebar's profile label current from the start.
  for (const s of ctx.servers.values()) {
    if (s.dir) list(s).catch(() => {});
    s.on('service', () => cache.delete(s.id));
  }
}

function cmpVer(a, b) {
  const pa = a.split(/[.-]/).map((x) => (isNaN(x) ? x : Number(x))); const pb = b.split(/[.-]/).map((x) => (isNaN(x) ? x : Number(x)));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === pb[i]) continue;
    if (pa[i] === undefined) return -1; if (pb[i] === undefined) return 1;
    return typeof pa[i] === 'number' && typeof pb[i] === 'number' ? pa[i] - pb[i] : String(pa[i]).localeCompare(String(pb[i]));
  }
  return 0;
}
