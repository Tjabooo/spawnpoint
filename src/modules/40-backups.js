// Backups: consistent world archives (save-off → save-all flush → tar | zstd → save-on) on the server's host, optional
// mirror to the dashboard machine, retention, restore (safety backup first, old world kept), restore as a new world,
// uploads of world archives, downloads. Archives get a .json sidecar with their metadata.
import fs from 'node:fs';
import os from 'node:os';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { HttpError } from '../http.js';
import { q } from '../host.js';

const P = path.posix;
const ARCHIVE = /\.(tar\.zst|tar\.gz|tgz|tar\.xz|tar\.bz2|tar|zip)$/i;
const SAFE_NAME = /^[^/\\\0]+$/;
const SERVER_FILES = ['server.properties', 'whitelist.json', 'ops.json', 'banned-players.json', 'banned-ips.json', 'usercache.json',
  'eula.txt', 'server-icon.png', 'mods', 'config', 'defaultconfigs', 'kubejs', 'plugins'];
const DEFAULTS = { keepLast: 14, keepDays: 0, mirror: false, scope: 'world' };
const REASONS = new Set(['manual', 'scheduled', 'pre-update', 'pre-restore', 'pre-new-world', 'pre-reset', 'pre-delete', 'upload', 'external']);

// ---------- small helpers (exported for tests) ----------
export const pad = (n) => String(n).padStart(2, '0');
export function stamp(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
export const slug = (s) => String(s || '').normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').toLowerCase().slice(0, 40);
export function archiveName(level, { label, ext = 'tar.zst', date = new Date() } = {}) {
  const l = slug(label);
  return `${String(level).replace(/[^\w.-]+/g, '_')}-${stamp(date)}${l ? '-' + l : ''}.${ext}`;
}
// Best-effort creation time from a name like world-26.4-20261220-0226.tar.gz or world-20261220-031500.tar.zst.
export function dateFromName(name) {
  const m = String(name).match(/(20\d\d)(\d\d)(\d\d)[-_T]?(\d\d)(\d\d)(\d\d)?/);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  return isNaN(d) ? null : d.getTime();
}
export function compression(name) {
  const n = name.toLowerCase();
  if (n.endsWith('.tar.zst')) return 'zstd';
  if (n.endsWith('.tar.gz') || n.endsWith('.tgz')) return 'gzip';
  if (n.endsWith('.tar.xz')) return 'xz';
  if (n.endsWith('.tar.bz2')) return 'bzip2';
  if (n.endsWith('.zip')) return 'zip';
  return 'none';
}
// Which backups retention deletes: only spawnpoint-made, unpinned ones. Keeps the newest `keepLast` and everything
// newer than `keepDays` (a backup survives if either rule keeps it). Both 0 = keep everything.
export function retentionVictims(entries, { keepLast = 0, keepDays = 0 } = {}, now = Date.now()) {
  if (!(keepLast > 0) && !(keepDays > 0)) return [];
  const own = entries.filter((e) => e.managed && !e.pinned).sort((a, b) => b.created - a.created);
  return own.filter((e, i) => {
    const byCount = keepLast > 0 && i < keepLast;
    const byAge = keepDays > 0 && now - e.created < keepDays * 86400e3;
    return !byCount && !byAge;
  });
}

// Run a host command whose stderr carries progress lines; resolves { code, stdout, stderr }.
function streamCmd(host, cmd, onLine) {
  return new Promise((resolve, reject) => {
    const child = host.stream(cmd);
    let out = ''; let err = ''; let buf = '';
    child.stdout.on('data', (d) => { if (out.length < 1e6) out += d; });
    child.stderr.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.search(/[\r\n]/)) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line) { if (!onLine?.(line)) err += line + '\n'; } }
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout: out, stderr: (err + buf).trim() }));
    child.stdin.end();
  });
}

export default function backups(ctx) {
  const { app, db, dataDir } = ctx;
  const active = new Map(); // server id → current operation (progress object)
  const locks = new Map(); // server id → promise chain so backups never overlap even inside someone else's exclusive()
  const tools = new Map(); // server id → detected host tools

  const settings = (s) => ({ ...DEFAULTS, ...(db.getKv(s.id, 'backups:settings') || {}) });
  // per profile when profiles are on (s.profileId is set by the profiles module)
  const localDir = (s) => path.join(dataDir, 'backups', s.id, ...(s.profileId ? [s.profileId] : []));

  function progress(s, data) {
    const cur = { ...(active.get(s.id) || {}), ...data, t: Date.now() };
    if (data.done || data.error) active.delete(s.id); else active.set(s.id, cur);
    s.emit('push', { type: 'backup-progress', data: cur });
  }
  function busyLabel(s, text) { if (s.busy) { s.busy = text; s.emit('status', s.snapshot()); } }

  async function hostTools(s) {
    if (tools.has(s.id)) return tools.get(s.id);
    const out = await s.host.sh(`for c in zstd gzip pigz xz bzip2 unzip bsdtar python3 nice ionice; do command -v "$c" >/dev/null 2>&1 && printf '%s ' "$c"; done; echo; tar --version 2>/dev/null | head -n1`).catch(() => '\n');
    const [have, tarv] = out.split('\n');
    const set = new Set(have.trim().split(/\s+/).filter(Boolean));
    const t = { has: (c) => set.has(c), gnuTar: /GNU tar/.test(tarv || '') };
    tools.set(s.id, t);
    return t;
  }
  const niceCmd = (t) => `${t.has('nice') ? 'nice -n 10 ' : ''}${t.has('ionice') ? 'ionice -c2 -n7 ' : ''}`;

  // World folders for the current level-name (modern worlds keep every dimension inside; Bukkit-style servers have
  // <level>_nether / <level>_the_end next to it).
  async function worldDirs(s, level) {
    level ??= (await s.reloadProperties().catch(() => s.props))['level-name'] || 'world';
    const cands = [level, `${level}_nether`, `${level}_the_end`];
    const out = await s.host.sh(`cd ${q(s.dir)} && for d in ${cands.map(q).join(' ')}; do [ -d "$d" ] && printf '%s\\n' "$d"; done; true`);
    return { level, dirs: out.split('\n').filter(Boolean) };
  }

  // Serialise backups per server.
  function withLock(s, fn) {
    const prev = locks.get(s.id) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    locks.set(s.id, next.catch(() => {}));
    return next;
  }

  // Make sure everything is on disk and autosave is paused while we read the world. Returns an undo function.
  async function quiesce(s) {
    if (!s.running) return { live: false, resume: async () => {} };
    if (!s.status.online) throw new HttpError(409, 'The server is still starting. Try again once it is online.');
    let off = false;
    const waitLog = (re, ms) => {
      let off2; const p = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { s.off('log', on); reject(new Error('the server did not confirm the save in time')); }, ms);
        const on = (l) => { if (re.test(l.msg)) { clearTimeout(timer); s.off('log', on); resolve(); } };
        s.on('log', on); off2 = () => { clearTimeout(timer); s.off('log', on); };
      });
      return { p, cancel: () => off2() };
    };
    try {
      await s.command('save-off', { echo: false });
      off = true;
      const w = waitLog(/^Saved the game/, 180000);
      const r = await s.command('save-all flush', { echo: false });
      if (r.reply != null && /Saved the game/i.test(r.reply)) w.cancel();
      else await w.p;
    } catch (e) {
      if (off) await s.command('save-on', { echo: false }).catch(() => {});
      throw new HttpError(502, `Couldn't save the world before backing up: ${e.message}`);
    }
    return { live: true, resume: async () => { await s.command('save-on', { echo: false }).catch((e) => s.log.warn?.(`save-on failed: ${e.message}`)); } };
  }

  // ---------- listing ----------
  async function hostEntries(s) {
    const cmd = `d=${q(s.backupDir)}; [ -d "$d" ] || exit 0; cd "$d" || exit 0
for f in * .[!.]*; do [ -f "$f" ] || continue
  case "$f" in
    *.json) printf 'J\\t%s\\t' "$f"; head -c 65536 -- "$f" | tr -d '\\n'; echo ;;
    *.partial|.*) ;;
    *) printf 'A\\t%s\\t%s\\n' "$(stat -c '%s %Y' -- "$f")" "$f" ;;
  esac
done`;
    const out = await s.host.sh(cmd, { timeout: 30000 });
    const archives = new Map(); const sidecars = new Map();
    for (const line of out.split('\n')) {
      const [kind, a, b] = line.split('\t');
      if (kind === 'A' && b && ARCHIVE.test(b)) { const [size, mtime] = a.split(' ').map(Number); archives.set(b, { size, mtime: mtime * 1000 }); }
      else if (kind === 'J' && a) { try { sidecars.set(a.slice(0, -5), JSON.parse(b)); } catch { /* broken sidecar */ } }
    }
    return { archives, sidecars };
  }

  function localEntries(s) {
    const dir = localDir(s);
    const archives = new Map(); const sidecars = new Map();
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return { archives, sidecars }; }
    for (const n of names) {
      if (n.startsWith('.')) continue;
      const full = path.join(dir, n);
      try {
        if (n.endsWith('.json')) sidecars.set(n.slice(0, -5), JSON.parse(fs.readFileSync(full, 'utf8')));
        else if (ARCHIVE.test(n)) { const st = fs.statSync(full); if (st.isFile()) archives.set(n, { size: st.size, mtime: st.mtimeMs }); }
      } catch { /* skip */ }
    }
    return { archives, sidecars };
  }

  async function list(s) {
    const [h, l] = await Promise.all([hostEntries(s).catch((e) => { throw new HttpError(502, `Can't read the backup folder on ${s.host.label}: ${e.message}`); }), Promise.resolve(localEntries(s))]);
    const names = new Set([...h.archives.keys(), ...l.archives.keys()]);
    const out = [];
    for (const file of names) {
      const ha = h.archives.get(file); const la = l.archives.get(file);
      const meta = h.sidecars.get(file) || l.sidecars.get(file) || null;
      const managed = !!meta?.spawnpoint && !meta.external;
      out.push({
        file,
        size: ha?.size ?? la?.size ?? null,
        created: meta?.created || dateFromName(file) || ha?.mtime || la?.mtime,
        label: meta?.label || null,
        reason: meta?.reason || 'external',
        scope: meta?.scope || null,
        level: meta?.level || null,
        mcVersion: meta?.mcVersion || null,
        worldSize: meta?.worldSize ?? null,
        duration: meta?.duration ?? null,
        pinned: !!meta?.pinned,
        live: meta?.live ?? null,
        warning: meta?.warning || null,
        compression: compression(file),
        managed,
        where: ha && la ? 'both' : ha ? 'host' : 'local',
        localSize: la?.size ?? null,
      });
    }
    out.sort((a, b) => b.created - a.created);
    return out;
  }

  async function findEntry(s, file) {
    if (!SAFE_NAME.test(file) || file.startsWith('.') || !ARCHIVE.test(file)) throw new HttpError(400, 'not a backup file name');
    const e = (await list(s)).find((x) => x.file === file);
    if (!e) throw new HttpError(404, `No backup called ${file}`);
    return e;
  }

  async function writeSidecars(s, file, meta, where = 'both') {
    const text = JSON.stringify(meta);
    if (where !== 'local' && await s.host.exists(P.join(s.backupDir, file))) await s.host.writeFile(P.join(s.backupDir, file + '.json'), text);
    const lf = path.join(localDir(s), file);
    if (where !== 'host' && fs.existsSync(lf)) fs.writeFileSync(lf + '.json', text);
  }
  async function readMeta(s, file) {
    const h = await s.host.readFile(P.join(s.backupDir, file + '.json')).then((b) => JSON.parse(b.toString())).catch(() => null);
    if (h) return h;
    try { return JSON.parse(fs.readFileSync(path.join(localDir(s), file + '.json'), 'utf8')); } catch { return null; }
  }

  async function diskFree(s, dir) {
    const out = await s.host.sh(`mkdir -p ${q(dir)} && df -Pk ${q(dir)} | tail -n1`).catch(() => '');
    const f = out.trim().split(/\s+/);
    return f.length >= 4 ? { total: Number(f[1]) * 1024, free: Number(f[3]) * 1024 } : null;
  }
  function localFree() {
    try { fs.mkdirSync(path.join(dataDir, 'backups'), { recursive: true }); const st = fs.statfsSync(path.join(dataDir, 'backups')); return { total: st.blocks * st.bsize, free: st.bavail * st.bsize }; } catch { return null; }
  }

  // ---------- create ----------
  async function createInner(s, { label = null, reason = 'manual', scope, paths: extraPaths, name, skipRetention = false } = {}) {
    reason = REASONS.has(reason) ? reason : 'manual';
    const set = settings(s);
    scope = scope === 'full' ? 'full' : scope === 'folder' ? 'folder' : (scope || set.scope) === 'full' ? 'full' : 'world';
    const t = await hostTools(s);
    const started = Date.now();
    progress(s, { op: 'backup', stage: 'preparing', pct: null, label, reason, message: 'Checking the world and free space' });
    const { level, dirs } = scope === 'folder' ? { level: name, dirs: extraPaths } : await worldDirs(s);
    if (!dirs.length) throw new HttpError(404, `There's no world folder "${level}" in ${s.dir} yet. Start the server once to create it.`);
    let paths = [...dirs];
    if (scope === 'full') {
      const out = await s.host.sh(`cd ${q(s.dir)} && for f in ${SERVER_FILES.map(q).join(' ')}; do [ -e "$f" ] && printf '%s\\n' "$f"; done; true`);
      paths.push(...out.split('\n').filter(Boolean));
    }
    const du = await s.host.sh(`cd ${q(s.dir)} && du -skc -- ${paths.map(q).join(' ')} 2>/dev/null | tail -n1`, { timeout: 300000 }).catch(() => '0');
    const worldSize = (parseInt(du, 10) || 0) * 1024;
    const disk = await diskFree(s, s.backupDir);
    // compressed worlds are usually 40-70 % of their size; demand the full size to stay safe on a filling disk
    if (disk && worldSize && disk.free < worldSize * 0.9 + 64 * 1024 * 1024) {
      throw new HttpError(507, `Not enough free space for a backup in ${s.backupDir}: about ${fmtBytes(worldSize * 0.9)} needed, ${fmtBytes(disk.free)} free. Delete old backups or point the backup folder at a bigger disk.`);
    }
    const ext = t.has('zstd') ? 'tar.zst' : 'tar.gz';
    const file = archiveName(level, { label: scope === 'folder' ? null : label, ext });
    const final = P.join(s.backupDir, file);
    const tmp = P.join(s.backupDir, `.${file}.partial`);
    // keep the backup folder (and our own temp folders) out of the archive when they live inside the server folder
    const excludes = ['session.lock', '.spawnpoint-*'];
    const rel = P.relative(s.dir, s.backupDir);
    if (rel && !rel.startsWith('..')) excludes.push(rel);
    const checkpoint = t.gnuTar ? Math.max(20, Math.round(worldSize / 10240 / 150)) : 0;
    const comp = ext === 'tar.zst' ? 'zstd -T0 -3 -q' : t.has('pigz') ? 'pigz -6' : 'gzip -6';
    const tarCmd = `tar ${excludes.map((x) => `--exclude=${q(x)}`).join(' ')}${checkpoint ? ` --checkpoint=${checkpoint} --checkpoint-action=${q('echo=@@%{}T')}` : ''} -cf - -- ${paths.map(q).join(' ')}`;
    const cmd = `mkdir -p ${q(s.backupDir)} && cd ${q(s.dir)} && { ${niceCmd(t)}${tarCmd}; echo $? > ${q(tmp + '.rc')}; } | ${niceCmd(t)}${comp} > ${q(tmp)}; zc=$?; rc=$(cat ${q(tmp + '.rc')} 2>/dev/null); rm -f ${q(tmp + '.rc')}; `
      + `if [ "$zc" = 0 ] && { [ "$rc" = 0 ] || [ "$rc" = 1 ]; }; then mv -f ${q(tmp)} ${q(final)} && echo "OK $rc"; else rm -f ${q(tmp)}; echo "FAIL tar=$rc compress=$zc"; exit 1; fi`;

    let q2 = { live: false, resume: async () => {} };
    if (scope !== 'folder') {
      progress(s, { stage: 'saving', message: 'Saving the world to disk' });
      busyLabel(s, 'Backing up: saving the world');
      q2 = await quiesce(s);
    }
    let r;
    try {
      progress(s, { stage: 'archiving', pct: 0, total: worldSize, bytes: 0, file, message: `Archiving ${paths.length > 3 ? `${paths.length} folders and files` : paths.join(', ')}` });
      busyLabel(s, 'Backing up: archiving the world');
      let last = 0;
      r = await streamCmd(s.host, cmd, (line) => {
        const m = line.match(/@@(\d+)/);
        if (!m) return false;
        const bytes = Number(m[1]);
        if (Date.now() - last > 400) { last = Date.now(); progress(s, { bytes, pct: worldSize ? Math.min(99, (bytes / worldSize) * 100) : null }); }
        return true;
      });
    } finally {
      await q2.resume();
    }
    if (r.code !== 0 || !/^OK/m.test(r.stdout)) throw new Error(`archiving failed (${r.stdout.trim() || 'exit ' + r.code}): ${r.stderr.split('\n').slice(-3).join(' ')}`);
    const warning = /^OK 1/m.test(r.stdout) ? 'Some files changed while they were being archived (the server kept writing).' : null;
    const size = Number((await s.host.sh(`stat -c %s ${q(final)}`)).trim());
    const meta = {
      spawnpoint: 1, label: label || null, reason, scope, level, paths,
      mcVersion: s.status.version || null, worldSize, size, duration: Date.now() - started, created: started,
      pinned: reason === 'pre-delete', live: q2.live, warning, host: s.host.label,
    };
    await s.host.writeFile(P.join(s.backupDir, file + '.json'), JSON.stringify(meta));
    db.audit(s.id, 'backups:create', { file, reason, label, scope });
    s.emit('console', { t: Date.now(), kind: 'system', text: `backup ${file} (${fmtBytes(size)}) done` });
    // after-work: mirror + retention (errors here don't fail the backup itself)
    let mirrored = false; let mirrorError = null;
    if (settings(s).mirror) {
      try { await mirrorToLocal(s, file); mirrored = true; } catch (e) { mirrorError = e.message; s.log.warn?.(`[${s.id}] mirror failed: ${e.message}`); }
    }
    let pruned = [];
    if (!skipRetention) try { pruned = await applyRetention(s); } catch (e) { s.log.warn?.(`[${s.id}] retention failed: ${e.message}`); }
    return { file, size, meta, mirrored, mirrorError, pruned };
  }

  // Public create: exclusive unless the caller already holds the server (e.g. a version change backing up first).
  async function create(s, opts = {}) {
    const run = () => withLock(s, async () => {
      try {
        const r = await createInner(s, opts);
        progress(s, { done: true, stage: 'done', pct: 100, file: r.file, size: r.size, message: 'Backup finished' });
        return r;
      } catch (e) {
        progress(s, { error: e.message, stage: 'failed' });
        throw e;
      }
    });
    if (s.busy) return run();
    return s.exclusive(opts.busyLabel || 'Backing up the world', run);
  }

  // ---------- mirror ----------
  async function mirrorToLocal(s, file) {
    const dir = localDir(s); fs.mkdirSync(dir, { recursive: true });
    const src = P.join(s.backupDir, file);
    const size = Number((await s.host.sh(`stat -c %s ${q(src)}`)).trim());
    const free = localFree();
    if (free && free.free < size + 64 * 1024 * 1024) throw new Error(`not enough space on this machine for a ${fmtBytes(size)} copy`);
    const tmp = path.join(dir, `.${file}.partial`);
    progress(s, { op: active.get(s.id)?.op || 'mirror', stage: 'mirroring', pct: 0, bytes: 0, total: size, file, message: 'Copying to this machine' });
    const child = s.host.stream(`cat -- ${q(src)}`);
    let bytes = 0; let last = 0;
    child.stdout.on('data', (d) => { bytes += d.length; if (Date.now() - last > 400) { last = Date.now(); progress(s, { bytes, pct: size ? (bytes / size) * 100 : null }); } });
    const exit = new Promise((resolve) => child.on('close', resolve));
    child.stdin.end();
    try {
      await pipeline(child.stdout, fs.createWriteStream(tmp));
      const code = await exit;
      if (code !== 0) throw new Error(`copy failed (exit ${code})`);
      if (fs.statSync(tmp).size !== size) throw new Error('copy is incomplete (size differs)');
      fs.renameSync(tmp, path.join(dir, file));
    } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
    const meta = await s.host.readFile(src + '.json').then((b) => b.toString()).catch(() => null);
    if (meta) fs.writeFileSync(path.join(dir, file + '.json'), meta);
    return { file, size };
  }

  async function uploadToHost(s, file) {
    const lf = path.join(localDir(s), file);
    const size = fs.statSync(lf).size;
    const disk = await diskFree(s, s.backupDir);
    if (disk && disk.free < size + 64 * 1024 * 1024) throw new HttpError(507, `Not enough free space on ${s.host.label} to copy the backup back (${fmtBytes(size)} needed).`);
    progress(s, { stage: 'uploading', pct: null, total: size, file, message: `Copying the backup back to ${s.host.label}` });
    await s.host.writeFile(P.join(s.backupDir, file), fs.createReadStream(lf));
    const got = Number((await s.host.sh(`stat -c %s ${q(P.join(s.backupDir, file))}`)).trim());
    if (got !== size) throw new Error('copy to the server host is incomplete');
    if (fs.existsSync(lf + '.json')) await s.host.writeFile(P.join(s.backupDir, file + '.json'), fs.readFileSync(lf + '.json'));
  }

  // ---------- retention ----------
  async function applyRetention(s) {
    const set = settings(s);
    const entries = await list(s);
    const victims = retentionVictims(entries, set);
    for (const v of victims) await removeBackup(s, v.file, 'all', v);
    if (victims.length) db.audit(s.id, 'backups:retention', victims.map((v) => v.file).join(', '));
    // local copies that are no longer on the host follow the same rule among themselves
    return victims.map((v) => v.file);
  }

  async function removeBackup(s, file, where = 'all', entry) {
    entry ??= await findEntry(s, file);
    if (where !== 'local' && entry.where !== 'local') await s.host.sh(`rm -f -- ${q(P.join(s.backupDir, file))} ${q(P.join(s.backupDir, file + '.json'))}`);
    if (where !== 'host' && entry.where !== 'host') { fs.rmSync(path.join(localDir(s), file), { force: true }); fs.rmSync(path.join(localDir(s), file + '.json'), { force: true }); }
  }

  // ---------- archive inspection / extraction ----------
  function decompressCmd(t, file) {
    const c = compression(file);
    if (c === 'zstd') return `zstd -dc -q -- ${q(file)}`;
    if (c === 'gzip') return `${t.has('pigz') ? 'pigz' : 'gzip'} -dc -- ${q(file)}`;
    if (c === 'xz') return `xz -dc -- ${q(file)}`;
    if (c === 'bzip2') return `bzip2 -dc -- ${q(file)}`;
    return `cat -- ${q(file)}`;
  }

  // Extract an archive into dest (created). Progress by bytes when GNU tar is there and we know the size.
  async function extract(s, file, dest, expected) {
    const t = await hostTools(s);
    const abs = P.join(s.backupDir, file);
    let cmd;
    if (compression(file) === 'zip') {
      const z = t.has('unzip') ? `unzip -q -o ${q(abs)} -d ${q(dest)}` : t.has('bsdtar') ? `bsdtar -xf ${q(abs)} -C ${q(dest)}` : t.has('python3') ? `python3 -m zipfile -e ${q(abs)} ${q(dest)}` : null;
      if (!z) throw new HttpError(501, `Can't open .zip files on ${s.host.label}: install unzip there, or upload a .tar.gz instead.`);
      cmd = `mkdir -p ${q(dest)} && ${niceCmd(t)}${z} && echo OK`;
    } else {
      const comp = compression(file);
      const need = { zstd: 'zstd', xz: 'xz', bzip2: 'bzip2' }[comp];
      if (need && !t.has(need)) throw new HttpError(501, `${s.host.label} has no ${need}, which this archive needs.`);
      const checkpoint = t.gnuTar && expected ? Math.max(20, Math.round(expected / 10240 / 150)) : 0;
      cmd = `mkdir -p ${q(dest)} && { ${niceCmd(t)}${decompressCmd(t, abs)}; echo $? > ${q(dest + '.rc')}; } | ${niceCmd(t)}tar${checkpoint ? ` --checkpoint=${checkpoint} --checkpoint-action=${q('echo=@@%{}T')}` : ''} -xf - -C ${q(dest)}; tc=$?; dc=$(cat ${q(dest + '.rc')}); rm -f ${q(dest + '.rc')}; [ "$tc" = 0 ] && [ "$dc" = 0 ] && echo OK || { echo "FAIL tar=$tc decompress=$dc"; exit 1; }`;
    }
    let last = 0;
    const r = await streamCmd(s.host, cmd, (line) => {
      const m = line.match(/@@(\d+)/); if (!m) return false;
      if (Date.now() - last > 400) { last = Date.now(); progress(s, { bytes: Number(m[1]), pct: Math.min(99, (Number(m[1]) / expected) * 100) }); }
      return true;
    });
    if (r.code !== 0 || !/OK/.test(r.stdout)) throw new Error(`extracting failed: ${(r.stderr || r.stdout).split('\n').slice(-3).join(' ')}`);
  }

  // Locate the world inside an extracted folder: the shallowest level.dat. Returns { world, siblings, root }.
  async function locateWorld(s, dest) {
    const out = await s.host.sh(`find ${q(dest)} -maxdepth 5 -name level.dat -type f 2>/dev/null | awk '{ print gsub("/", "/") "\\t" $0 }' | sort -n | head -n1 | cut -f2-`);
    const ld = out.trim();
    if (!ld) throw new HttpError(422, "This archive doesn't contain a Minecraft world (no level.dat inside).");
    const world = P.dirname(ld);
    const root = P.dirname(world);
    const sib = await s.host.sh(`for d in ${q(world + '_nether')} ${q(world + '_the_end')}; do [ -d "$d" ] && printf '%s\\n' "$d"; done; true`);
    return { world, root, siblings: sib.split('\n').filter(Boolean) };
  }

  async function listArchiveHasWorld(s, abs) {
    const t = await hostTools(s);
    const name = P.basename(abs);
    let cmd;
    if (compression(name) === 'zip') cmd = t.has('unzip') ? `unzip -Z1 ${q(abs)}` : t.has('bsdtar') ? `bsdtar -tf ${q(abs)}` : `python3 -m zipfile -l ${q(abs)}`;
    else cmd = `${decompressCmd(t, abs)} | tar -tf -`;
    const out = await s.host.sh(`${cmd} 2>/dev/null | grep -m1 -E '(^|/| )level\\.dat( |$)'; true`, { timeout: 600000 });
    return out.trim().length > 0;
  }

  // ---------- restore ----------
  async function restore(s, file, { mode = 'replace', name, switchTo = true, includeServerFiles = false } = {}) {
    const entry = await findEntry(s, file);
    if (mode === 'new') {
      if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/.test(name || '')) throw new HttpError(400, 'Pick a world name: letters, digits, space, dot, dash or underscore.');
      if (await s.host.exists(s.resolve(name))) throw new HttpError(409, `A folder called "${name}" already exists in the server folder.`);
    }
    return s.exclusive(mode === 'new' ? 'Importing a backup as a new world' : 'Restoring a backup', () => withLock(s, async () => {
      const ts = stamp();
      const staging = s.resolve(`.spawnpoint-restore-${ts}`);
      let wasRunning = false; let stopped = false;
      try {
        progress(s, { op: 'restore', stage: 'preparing', file, pct: null, message: 'Getting ready' });
        if (entry.where === 'local') await uploadToHost(s, file);
        let safety = null;
        if (mode === 'replace') {
          progress(s, { stage: 'safety', message: 'Backing up the current world first', pct: null });
          busyLabel(s, 'Restoring: backing up the current world first');
          safety = await createInner(s, { reason: 'pre-restore', label: 'before restore', scope: includeServerFiles ? 'full' : 'world', skipRetention: true }).catch((e) => {
            if (/no world folder/.test(e.message)) return null; // nothing to protect
            throw e;
          });
          progress(s, { op: 'restore', file });
        }
        progress(s, { stage: 'extracting', pct: entry.worldSize ? 0 : null, message: 'Unpacking the backup', bytes: 0, total: entry.worldSize });
        busyLabel(s, 'Restoring: unpacking the backup');
        await extract(s, file, staging, entry.worldSize);
        const found = await locateWorld(s, staging);
        const level = (await s.reloadProperties())['level-name'] || 'world';
        progress(s, { stage: 'stopping', pct: null, message: 'Stopping the server' });
        busyLabel(s, 'Restoring: stopping the server');
        if (mode === 'replace' || switchTo) { wasRunning = await s.stopAndWait(); stopped = true; }
        progress(s, { stage: 'swapping', message: 'Putting the restored world in place' });
        let target = level; let keptAs = [];
        if (mode === 'new') {
          target = name;
          await s.host.sh(`mv -- ${q(found.world)} ${q(s.resolve(target))}`);
          for (const sib of found.siblings) await s.host.sh(`mv -- ${q(sib)} ${q(s.resolve(target + sib.slice(found.world.length)))}`);
          if (switchTo) await s.setProperties({ 'level-name': target });
        } else {
          keptAs = await swapIn(s, level, found, ts, includeServerFiles && entry.scope === 'full');
        }
        await s.host.sh(`rm -rf -- ${q(staging)}`).catch(() => {});
        if (stopped && wasRunning) {
          progress(s, { stage: 'starting', message: 'Starting the server again' });
          busyLabel(s, 'Restoring: starting the server');
          await s.startAndWait();
        }
        db.audit(s.id, mode === 'new' ? 'backups:import' : 'backups:restore', { file, target, keptAs, safety: safety?.file || null });
        const result = { ok: true, mode, world: target, keptAs, safety: safety?.file || null, restarted: stopped && wasRunning };
        progress(s, { done: true, stage: 'done', pct: 100, message: mode === 'new' ? `Imported as "${target}"` : 'Restore finished', result });
        return result;
      } catch (e) {
        await s.host.sh(`rm -rf -- ${q(staging)}`).catch(() => {});
        if (stopped && wasRunning) await s.startAndWait().catch(() => {});
        progress(s, { error: e.message, stage: 'failed' });
        throw e;
      }
    }));
  }

  // Move the live world aside (kept as <dir>.pre-restore-<ts>) and the extracted one into place; roll back on failure.
  async function swapIn(s, level, found, ts, serverFiles) {
    const done = []; // [from, to] moves to undo
    const mv = async (from, to) => { await s.host.sh(`mv -- ${q(from)} ${q(to)}`); done.push([from, to]); };
    try {
      const kept = [];
      for (const suffix of ['', '_nether', '_the_end']) {
        const cur = s.resolve(level + suffix);
        if (await s.host.exists(cur)) { const aside = `${cur}.pre-restore-${ts}`; await mv(cur, aside); kept.push(P.basename(aside)); }
      }
      await mv(found.world, s.resolve(level));
      for (const sib of found.siblings) await mv(sib, s.resolve(level + sib.slice(found.world.length)));
      if (serverFiles) {
        const asideDir = s.resolve(`spawnpoint-pre-restore-${ts}`);
        await s.host.sh(`mkdir -p ${q(asideDir)}`);
        for (const f of SERVER_FILES) {
          const src = P.join(found.root, f);
          if (!(await s.host.exists(src))) continue;
          const cur = s.resolve(f);
          if (await s.host.exists(cur)) await mv(cur, P.join(asideDir, f));
          await mv(src, cur);
        }
        kept.push(P.basename(asideDir));
        await s.reloadProperties();
        if (s.props['level-name'] !== level) await s.setProperties({ 'level-name': level });
      }
      return kept;
    } catch (e) {
      for (const [from, to] of done.reverse()) await s.host.sh(`mv -- ${q(to)} ${q(from)}`).catch(() => {});
      throw new Error(`Couldn't swap the worlds (${e.message}); everything was put back as it was.`);
    }
  }

  // ---------- routes ----------
  const base = '/api/servers/:sid/backups';

  app.get(base, async ({ params }) => {
    const s = ctx.server(params);
    const [backups, disk] = await Promise.all([list(s), diskFree(s, s.backupDir)]);
    const set = settings(s);
    const local = localEntries(s);
    return {
      backups, settings: set, disk, dir: s.backupDir, host: s.host.label, dashboardHost: os.hostname(), sameMachine: s.host.constructor.name === 'LocalHost',
      level: s.props['level-name'] || 'world',
      local: { dir: localDir(s), disk: localFree(), count: local.archives.size, size: [...local.archives.values()].reduce((a, b) => a + b.size, 0) },
      active: active.get(s.id) || null,
      schedule: ctx.services.schedule?.summary?.(s, 'backup') || null,
    };
  });

  app.post(base, async ({ params, body }) => {
    const s = ctx.server(params);
    const label = body.label ? String(body.label).slice(0, 80) : null;
    const r = await create(s, { label, reason: 'manual', scope: body.scope === 'full' ? 'full' : 'world' });
    return { file: r.file, size: r.size, mirrored: r.mirrored, mirrorError: r.mirrorError, pruned: r.pruned };
  });

  app.get(`${base}/settings`, ({ params }) => settings(ctx.server(params)));
  app.put(`${base}/settings`, ({ params, body }) => {
    const s = ctx.server(params);
    const cur = settings(s);
    const int = (v, max) => Math.max(0, Math.min(max, Math.floor(Number(v) || 0)));
    const next = {
      keepLast: body.keepLast !== undefined ? int(body.keepLast, 10000) : cur.keepLast,
      keepDays: body.keepDays !== undefined ? int(body.keepDays, 3650) : cur.keepDays,
      mirror: body.mirror !== undefined ? !!body.mirror : cur.mirror,
      scope: body.scope === 'full' ? 'full' : body.scope === 'world' ? 'world' : cur.scope,
    };
    db.setKv(s.id, 'backups:settings', next);
    db.audit(s.id, 'backups:settings', next);
    return next;
  });
  // What retention would delete right now with the given (or saved) settings.
  app.post(`${base}/retention/preview`, async ({ params, body }) => {
    const s = ctx.server(params);
    const set = { ...settings(s), ...body };
    return { victims: retentionVictims(await list(s), { keepLast: Number(set.keepLast) || 0, keepDays: Number(set.keepDays) || 0 }).map((v) => v.file) };
  });
  app.post(`${base}/retention/apply`, async ({ params }) => {
    const s = ctx.server(params);
    return { deleted: await withLock(s, () => applyRetention(s)) };
  });

  app.put(`${base}/:file`, async ({ params, body }) => {
    const s = ctx.server(params);
    const e = await findEntry(s, params.file);
    const meta = (await readMeta(s, e.file)) || { spawnpoint: 1, external: true, reason: 'external', created: e.created, size: e.size };
    if (body.label !== undefined) meta.label = body.label ? String(body.label).slice(0, 80) : null;
    if (body.pinned !== undefined) meta.pinned = !!body.pinned;
    await writeSidecars(s, e.file, meta);
    db.audit(s.id, 'backups:update', { file: e.file, label: meta.label, pinned: meta.pinned });
    return { ok: true };
  });

  app.delete(`${base}/:file`, async ({ params, query }) => {
    const s = ctx.server(params);
    const e = await findEntry(s, params.file);
    const where = ['host', 'local'].includes(query.where) ? query.where : 'all';
    await withLock(s, () => removeBackup(s, e.file, where, e));
    db.audit(s.id, 'backups:delete', { file: e.file, where });
    return { ok: true };
  });

  app.get(`${base}/:file/download`, async (c) => {
    const s = ctx.server(c.params);
    const e = await findEntry(s, c.params.file);
    const lf = path.join(localDir(s), e.file);
    const type = e.compression === 'zip' ? 'application/zip' : 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Content-Disposition': `attachment; filename="${e.file.replace(/["\\\r\n]/g, '_')}"`, 'Content-Length': e.size };
    if (e.where !== 'host' && fs.existsSync(lf)) {
      c.res.writeHead(200, { ...headers, 'Content-Length': fs.statSync(lf).size });
      await pipeline(fs.createReadStream(lf), c.res).catch(() => {});
      return;
    }
    const child = s.host.stream(`cat -- ${q(P.join(s.backupDir, e.file))}`);
    child.stdin.end();
    c.res.writeHead(200, headers);
    child.stdout.pipe(c.res);
    c.req.on('close', () => child.kill());
    await new Promise((resolve) => child.on('close', resolve));
  });

  app.post(`${base}/:file/mirror`, async ({ params }) => {
    const s = ctx.server(params);
    const e = await findEntry(s, params.file);
    if (e.where !== 'host') return { ok: true, already: true };
    return withLock(s, async () => {
      try { const r = await mirrorToLocal(s, e.file); progress(s, { done: true, op: 'mirror', stage: 'done', message: 'Copied to this machine' }); return r; }
      catch (err) { progress(s, { error: err.message, op: 'mirror', stage: 'failed' }); throw err; }
    });
  });
  app.post(`${base}/:file/to-host`, async ({ params }) => {
    const s = ctx.server(params);
    const e = await findEntry(s, params.file);
    if (e.where !== 'local') return { ok: true, already: true };
    return withLock(s, async () => {
      try { progress(s, { op: 'mirror' }); await uploadToHost(s, e.file); progress(s, { done: true, stage: 'done', message: `Copied back to ${s.host.label}` }); return { ok: true }; }
      catch (err) { progress(s, { error: err.message, stage: 'failed' }); throw err; }
    });
  });
  app.post(`${base}/mirror-all`, async ({ params }) => {
    const s = ctx.server(params);
    const missing = (await list(s)).filter((e) => e.where === 'host');
    return withLock(s, async () => {
      const done = [];
      try {
        for (const e of missing) { progress(s, { op: 'mirror', message: `Copying ${done.length + 1} of ${missing.length}` }); await mirrorToLocal(s, e.file); done.push(e.file); }
        progress(s, { done: true, op: 'mirror', stage: 'done', message: `Copied ${done.length} backup${done.length === 1 ? '' : 's'}` });
      } catch (err) { progress(s, { error: err.message, op: 'mirror', stage: 'failed' }); throw err; }
      return { copied: done };
    });
  });

  app.post(`${base}/:file/restore`, async ({ params, body }) => {
    const s = ctx.server(params);
    return restore(s, params.file, { mode: body.mode === 'new' ? 'new' : 'replace', name: body.name, switchTo: body.switchTo !== false, includeServerFiles: !!body.includeServerFiles });
  });

  // Upload a world archive (.zip / .tar.*). Stored in the backup folder, checked for a world, then restorable.
  app.post(`${base}/upload`, async ({ params, query, req }) => {
    const s = ctx.server(params);
    const orig = P.basename(String(query.name || 'world.zip')).replace(/[^\w.() -]+/g, '_');
    if (!ARCHIVE.test(orig)) throw new HttpError(400, 'Upload a .zip, .tar.gz, .tgz, .tar.zst, .tar.xz or .tar file.');
    const ext = orig.match(ARCHIVE)[1].toLowerCase();
    const label = orig.replace(ARCHIVE, '');
    const file = `upload-${stamp()}-${slug(label) || 'world'}.${ext}`;
    const abs = P.join(s.backupDir, file);
    const len = Number(req.headers['content-length']) || 0;
    const disk = await diskFree(s, s.backupDir);
    if (disk && len && disk.free < len + 64 * 1024 * 1024) throw new HttpError(507, `Not enough free space on ${s.host.label} for this upload.`);
    try {
      await s.host.writeFile(abs, req);
      if (!(await listArchiveHasWorld(s, abs))) throw new HttpError(422, "That archive doesn't contain a Minecraft world (no level.dat inside).");
    } catch (e) { await s.host.sh(`rm -f -- ${q(abs)}`).catch(() => {}); throw e; }
    const size = Number((await s.host.sh(`stat -c %s ${q(abs)}`)).trim());
    await s.host.writeFile(abs + '.json', JSON.stringify({ spawnpoint: 1, external: true, label: label.slice(0, 80), reason: 'upload', created: Date.now(), size, pinned: true, original: orig }));
    db.audit(s.id, 'backups:upload', { file, original: orig, size });
    return { file, size };
  }, { raw: true });

  ctx.services.backups = {
    create: (s, opts) => create(s, opts),
    list: (s) => list(s),
    restore: (s, file, opts) => restore(s, file, opts),
    settings: (s) => settings(s),
    active: (s) => active.get(s.id) || null,
    // Archive arbitrary folders inside the server dir (used before deleting old worlds).
    archiveFolders: (s, folders, { label, reason = 'pre-delete' } = {}) => create(s, { scope: 'folder', paths: folders, name: folders[0], label, reason }),
  };
}

function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; n = Number(n) || 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}
