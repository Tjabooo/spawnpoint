// Long-running content operations (version change, modpack install): step list with live progress over SSE,
// safety backup, and "did the server come up?" verification.
import path from 'node:path';
import { q } from './host.js';

// A job with ordered steps. Every change is pushed to browsers as `server.emit('push', { type, data })`.
export class Job {
  constructor(server, { type, kind, title, steps, meta = {} }) {
    this.server = server; this.type = type;
    this.data = {
      id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, kind, title, meta,
      state: 'running', startedAt: Date.now(), endedAt: null, error: null, result: null,
      steps: steps.map((s) => ({ id: s.id, label: s.label, state: 'pending', detail: null, progress: null })), log: [],
    };
    this.timer = null; this.emit(true);
  }
  get id() { return this.data.id; }
  #step(id) { return this.data.steps.find((s) => s.id === id); }
  start(id, detail = null) { const s = this.#step(id); if (s) { s.state = 'running'; s.detail = detail; s.progress = null; s.startedAt = Date.now(); } this.emit(true); }
  detail(id, detail, progress) { const s = this.#step(id); if (s) { s.detail = detail; if (progress !== undefined) s.progress = progress; } this.emit(); }
  done(id, detail) { const s = this.#step(id); if (s) { s.state = 'done'; if (detail !== undefined) s.detail = detail; s.progress = null; } this.emit(true); }
  skip(id, detail) { const s = this.#step(id); if (s) { s.state = 'skipped'; s.detail = detail || s.detail; } this.emit(true); }
  fail(id, detail) { const s = this.#step(id); if (s) { s.state = 'failed'; s.detail = detail; } this.emit(true); }
  log(text) { this.data.log.push({ t: Date.now(), text: String(text) }); if (this.data.log.length > 400) this.data.log.shift(); this.emit(); }
  finish(ok, { error = null, result = null } = {}) {
    this.data.state = ok ? 'done' : 'failed'; this.data.error = error; this.data.result = result; this.data.endedAt = Date.now();
    for (const s of this.data.steps) if (s.state === 'running') s.state = ok ? 'done' : 'failed';
    this.emit(true);
  }
  emit(now = false) {
    if (now) { clearTimeout(this.timer); this.timer = null; this.server.emit('push', { type: this.type, data: this.toJSON() }); return; }
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.server.emit('push', { type: this.type, data: this.toJSON() }); }, 250);
  }
  toJSON() { return structuredClone(this.data); }
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

// Safety backup before a risky change. Uses the backups module when present; otherwise tars the world, mods, config
// and the server jar into the backup folder (the server should be stopped first for a consistent world copy).
export async function safetyBackup(ctx, server, { label, reason, extra = [] }) {
  if (ctx.services.backups?.create) {
    try {
      // scope "full": world plus mods, config and the server's own files
      const r = await ctx.services.backups.create(server, { label, reason: 'pre-update', scope: 'full' });
      return { via: 'backups', file: r?.file || r?.name || null, size: r?.size ?? null };
    } catch (e) {
      if (e.status !== 404) throw e; // 404 = no world yet: fall back to packing mods and config ourselves
    }
  }
  const world = server.props['level-name'] || 'world';
  const want = [world, `${world}_nether`, `${world}_the_end`, 'mods', 'config', 'server.properties', ...extra];
  const have = [];
  for (const w of want) if (w && await server.host.exists(server.resolve(w))) have.push(w);
  const file = path.posix.join(server.backupDir, `spawnpoint-${reason}-${stamp()}.tar.gz`);
  await server.host.sh(`mkdir -p -- ${q(server.backupDir)} && cd -- ${q(server.dir)} && tar -czf ${q(file)} --exclude='*.spawnpoint-dl' -- ${have.map(q).join(' ')}`, { timeout: 0 });
  const size = Number((await server.host.sh(`stat -c %s -- ${q(file)}`).catch(() => '0')).trim()) || null;
  return { via: 'tar', file, size };
}

// Start the server and wait for "Done (…)! For help" or a failure. Resolves { ok, reason, seconds, lines }.
export function startAndVerify(server, { timeoutMs = 10 * 60e3, onLine, start = true } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now(); const lines = []; let wasActive = false; let finished = false;
    const done = async (ok, reason) => {
      if (finished) return; finished = true;
      clearInterval(iv); clearTimeout(to); server.off('log', onLog); server.off('service', onService);
      let journal = '';
      if (!ok) journal = await journalTail(server).catch(() => '');
      resolve({ ok, reason, seconds: Math.round((Date.now() - t0) / 1000), lines: lines.slice(-80).map((l) => l.raw), journal });
    };
    const onLog = (l) => {
      if (l.at < t0) return;
      lines.push(l); if (lines.length > 400) lines.shift();
      onLine?.(l);
      if (/^Done \([\d.,]+s\)!/.test(l.msg)) done(true, null);
      else if (/Incompatible mods? found|Mod resolution failed/i.test(l.msg)) {
        // it fails the same way every time, so don't leave the service restarting forever
        setTimeout(() => { done(false, firstError(lines) || l.msg); if (server.unit) server.stopAndWait().catch(() => {}); }, 1500);
      } else if (/Failed to start the minecraft server|Encountered an unexpected exception|This crash report has been saved/i.test(l.msg)) {
        setTimeout(() => done(false, firstError(lines) || l.msg), 1500);
      }
    };
    const onService = ({ to: st }) => {
      if (st === 'active' || st === 'activating') wasActive = true;
      if ((st === 'failed' || st === 'inactive') && (wasActive || Date.now() - t0 > 5000)) setTimeout(() => done(false, firstError(lines) || `the server process exited (${st})`), 1200);
    };
    server.on('log', onLog); server.on('service', onService);
    const iv = setInterval(() => { if (server.status.service.state === 'failed') onService({ to: 'failed' }); else if (server.running) wasActive = true; else if (wasActive && server.status.service.state === 'inactive') onService({ to: 'inactive' }); }, 2000);
    const to = setTimeout(() => done(false, `the server didn't finish starting within ${Math.round(timeoutMs / 60000)} minutes`), timeoutMs);
    if (start) server.startAndWait().catch((e) => done(false, `couldn't start the service: ${e.message}`));
  });
}

function firstError(lines) {
  const i = lines.findIndex((l) => /ERROR|FATAL/.test(l.level) || /Incompatible mods? found|Exception|Mod resolution failed/.test(l.msg));
  if (i < 0) return null;
  const chunk = lines.slice(i, i + 6).map((l) => l.msg).join('\n').trim();
  return chunk.length > 900 ? chunk.slice(0, 900) + '…' : chunk;
}

export async function journalTail(server, n = 60) {
  if (!server.unit) return '';
  return server.host.sh(`journalctl ${server.scope} -u ${q(server.unit)} -n ${n} --no-pager -o cat 2>/dev/null | tail -c 12000`, { timeout: 10000 });
}

// Serialise content changes per server (two clicks must not race on the mods folder).
const locks = new WeakMap();
export function withLock(server, fn) {
  const prev = locks.get(server) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(server, next.catch(() => {}));
  return next;
}
