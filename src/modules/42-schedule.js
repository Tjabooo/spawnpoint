// Schedule: tasks (backup, restart with warnings, stop, start, console commands, broadcast) on a timetable
// (daily, weekdays, every N hours/minutes) with conditions, run by a minute-resolution loop in the dashboard process.
// Missed backups (dashboard was off) run once at startup.
import { HttpError } from '../http.js';

export const TYPES = ['backup', 'restart', 'stop', 'start', 'command', 'broadcast'];
const pad = (n) => String(n).padStart(2, '0');
const DAY = 86400e3;

// ---------- schedule maths (exported for tests) ----------
export function parseHM(s) {
  const m = String(s || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m || +m[1] > 23 || +m[2] > 59) return null;
  return { h: +m[1], m: +m[2] };
}

export function validateSchedule(sc) {
  if (!sc || typeof sc !== 'object') throw new HttpError(400, 'missing schedule');
  if (sc.kind === 'daily') { if (!parseHM(sc.time)) throw new HttpError(400, 'Pick a time like 04:00.'); return { kind: 'daily', time: sc.time }; }
  if (sc.kind === 'weekly') {
    const days = [...new Set((sc.days || []).map(Number).filter((d) => d >= 0 && d <= 6))].sort();
    if (!days.length) throw new HttpError(400, 'Pick at least one day.');
    if (!parseHM(sc.time)) throw new HttpError(400, 'Pick a time like 04:00.');
    return { kind: 'weekly', days, time: sc.time };
  }
  if (sc.kind === 'interval') {
    const unit = sc.unit === 'minutes' ? 'minutes' : 'hours';
    const every = Math.floor(Number(sc.every));
    if (unit === 'minutes' && !(every >= 5 && every <= 720)) throw new HttpError(400, 'Every 5 to 720 minutes.');
    if (unit === 'hours' && !(every >= 1 && every <= 168)) throw new HttpError(400, 'Every 1 to 168 hours.');
    const offset = Math.max(0, Math.floor(Number(sc.offset) || 0)) % (unit === 'hours' ? 60 : every);
    return { kind: 'interval', every, unit, offset };
  }
  throw new HttpError(400, 'unknown schedule kind');
}

// Next run strictly after `after` (ms), at minute resolution, in local time.
export function nextRun(sc, after = Date.now()) {
  const from = new Date(after); from.setSeconds(0, 0);
  const start = from.getTime() + 60e3; // first candidate minute
  if (sc.kind === 'daily' || sc.kind === 'weekly') {
    const { h, m } = parseHM(sc.time);
    for (let i = 0; i < 8; i++) {
      const d = new Date(start); d.setDate(d.getDate() + i); d.setHours(h, m, 0, 0);
      if (d.getTime() < start) continue;
      if (sc.kind === 'weekly' && !sc.days.includes(d.getDay())) continue;
      return d.getTime();
    }
    return null;
  }
  if (sc.kind === 'interval') {
    // aligned to local midnight: every 6 h → 00:00, 06:00, 12:00, 18:00 (+ offset minutes)
    const stepMin = sc.unit === 'hours' ? sc.every * 60 : sc.every;
    for (let dayOff = 0; dayOff < 9; dayOff++) {
      const mid = new Date(start); mid.setDate(mid.getDate() + dayOff); mid.setHours(0, 0, 0, 0);
      for (let k = 0; k * stepMin + (sc.offset || 0) < 1440; k++) {
        const real = new Date(mid); real.setMinutes(k * stepMin + (sc.offset || 0)); // local wall-clock time
        if (real.getTime() >= start) return real.getTime();
      }
    }
    return null;
  }
  return null;
}

export function nextRuns(sc, n = 5, after = Date.now()) {
  const out = []; let t = after;
  for (let i = 0; i < n; i++) { t = nextRun(sc, t); if (!t) break; out.push(t); }
  return out;
}

// Rough period, used to decide whether a backup was missed while the dashboard was off.
export function periodMs(sc) {
  if (sc.kind === 'daily') return DAY;
  if (sc.kind === 'weekly') return (7 / sc.days.length) * DAY;
  if (sc.kind === 'interval') return (sc.unit === 'hours' ? sc.every * 3600e3 : sc.every * 60e3);
  return DAY;
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export function describeSchedule(sc) {
  if (sc.kind === 'daily') return `Every day at ${sc.time}`;
  if (sc.kind === 'weekly') {
    const d = sc.days;
    if (d.length === 7) return `Every day at ${sc.time}`;
    if (d.join() === '1,2,3,4,5') return `Weekdays at ${sc.time}`;
    if (d.join() === '0,6') return `Weekends at ${sc.time}`;
    return `${d.map((x) => (d.length > 2 ? DAYS[x].slice(0, 3) : DAYS[x] + 's')).join(d.length > 2 ? ', ' : ' and ')} at ${sc.time}`;
  }
  if (sc.kind === 'interval') {
    const u = sc.unit === 'hours' ? (sc.every === 1 ? 'hour' : `${sc.every} hours`) : `${sc.every} minutes`;
    return `Every ${u}${sc.offset ? ` at :${pad(sc.offset)}` : ''}`;
  }
  return '?';
}

function validatePayload(type, p = {}) {
  switch (type) {
    case 'backup': return { label: p.label ? String(p.label).slice(0, 60) : '', scope: p.scope === 'full' ? 'full' : 'world' };
    case 'restart': return { warn: Math.max(0, Math.min(3600, Math.floor(Number(p.warn ?? 300)))), whenEmpty: !!p.whenEmpty };
    case 'stop': return { warn: Math.max(0, Math.min(3600, Math.floor(Number(p.warn ?? 60)))) };
    case 'start': return {};
    case 'command': {
      const cmds = (Array.isArray(p.commands) ? p.commands : String(p.commands || '').split('\n')).map((c) => String(c).trim().replace(/^\//, '')).filter(Boolean);
      if (!cmds.length) throw new HttpError(400, 'Add at least one command.');
      if (cmds.length > 50) throw new HttpError(400, 'At most 50 commands per task.');
      return { commands: cmds };
    }
    case 'broadcast': { const m = String(p.message || '').trim(); if (!m) throw new HttpError(400, 'Write the message to broadcast.'); return { message: m.slice(0, 500) }; }
    default: throw new HttpError(400, 'unknown task type');
  }
}
function validateConditions(c = {}) {
  const players = ['any', 'empty', 'online'].includes(c.players) ? c.players : 'any';
  return { players, onlyIfRunning: !!c.onlyIfRunning, onlyIfActivity: !!c.onlyIfActivity };
}

export default function schedule(ctx) {
  const { app, db } = ctx;
  db.exec(`
    CREATE TABLE IF NOT EXISTS schedule_tasks (
      id INTEGER PRIMARY KEY, server TEXT NOT NULL, name TEXT, type TEXT NOT NULL, schedule TEXT NOT NULL, payload TEXT NOT NULL,
      conditions TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, updated INTEGER,
      next_run INTEGER, last_run INTEGER, last_ok INTEGER, last_message TEXT, last_duration INTEGER, last_success INTEGER);
    CREATE TABLE IF NOT EXISTS schedule_runs (
      id INTEGER PRIMARY KEY, task INTEGER NOT NULL, server TEXT NOT NULL, started INTEGER NOT NULL, finished INTEGER,
      status TEXT NOT NULL, message TEXT, trigger TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS schedule_runs_task ON schedule_runs (task, started);
    CREATE INDEX IF NOT EXISTS schedule_runs_server ON schedule_runs (server, started);
  `);
  const running = new Map(); // task id → { started, trigger }
  const activity = new Map(); // server id → last time players were seen online

  for (const s of ctx.servers.values()) {
    const mark = (st) => { if (st?.players?.length) activity.set(s.id, Date.now()); };
    s.on('status', mark);
    activity.set(s.id, db.getKv(s.id, 'schedule:lastActivity') || 0);
    setInterval(() => { const a = activity.get(s.id); if (a) db.setKv(s.id, 'schedule:lastActivity', a); }, 60000).unref();
  }

  const row2task = (r) => {
    if (!r) return null;
    const t = { id: r.id, server: r.server, name: r.name, type: r.type, schedule: JSON.parse(r.schedule), payload: JSON.parse(r.payload),
      conditions: JSON.parse(r.conditions), enabled: !!r.enabled, created: r.created, updated: r.updated, nextRun: r.next_run,
      lastRun: r.last_run, lastOk: r.last_ok == null ? null : r.last_ok === 1 ? true : r.last_ok === 0 ? false : null,
      lastStatus: r.last_ok === 1 ? 'ok' : r.last_ok === 0 ? 'failed' : r.last_ok === 2 ? 'skipped' : null,
      lastMessage: r.last_message, lastDuration: r.last_duration, lastSuccess: r.last_success };
    t.describe = describeSchedule(t.schedule);
    t.running = running.has(t.id) ? running.get(t.id) : null;
    return t;
  };
  const getTask = (s, id) => {
    const t = row2task(db.prepare('SELECT * FROM schedule_tasks WHERE id = ? AND server = ?').get(Number(id), s.id));
    if (!t) throw new HttpError(404, 'No such task.');
    return t;
  };
  const tasksOf = (s) => db.prepare('SELECT * FROM schedule_tasks WHERE server = ? ORDER BY created').all(s.id).map(row2task);
  const push = (s) => s.emit('push', { type: 'schedule', data: { t: Date.now() } });
  const defaultName = (type, payload) => ({
    backup: 'Backup', restart: payload.whenEmpty ? 'Restart when empty' : 'Restart', stop: 'Stop the server', start: 'Start the server',
    command: payload.commands?.length === 1 ? `/${payload.commands[0]}`.slice(0, 60) : 'Commands', broadcast: 'Announcement',
  })[type];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function countdown(s, seconds, verb) {
    const marks = [3600, 1800, 900, 600, 300, 120, 60, 30, 10, 5, 4, 3, 2, 1];
    const end = Date.now() + seconds * 1000;
    let said = false;
    for (const m of marks) {
      if (m > seconds) continue;
      const at = end - m * 1000;
      if (at > Date.now()) await sleep(at - Date.now());
      if (!s.running) return false;
      if (!said || m <= 10 || m % 60 === 0) {
        const t = m >= 60 ? `${m / 60} minute${m === 60 ? '' : 's'}` : `${m} second${m === 1 ? '' : 's'}`;
        await s.say(`Server ${verb} in ${t}.`, { quiet: said }).catch(() => {});
        said = true;
      }
    }
    if (end > Date.now()) await sleep(end - Date.now());
    return true;
  }

  // Returns a skip reason or null.
  function checkConditions(s, task) {
    const c = task.conditions;
    const online = s.running && s.status.online;
    if (s.busy) return `the server was busy (${s.busy})`;
    if (c.onlyIfRunning && !s.running) return 'the server was not running';
    if (c.players === 'empty' && online && s.status.players.length) return `${s.status.players.length} player${s.status.players.length === 1 ? ' was' : 's were'} online`;
    if (c.players === 'online' && (!online || !s.status.players.length)) return 'nobody was online';
    if (c.onlyIfActivity && task.lastSuccess && (activity.get(s.id) || 0) < task.lastSuccess && !(online && s.status.players.length)) return 'nobody has played since the last run';
    return null;
  }

  async function execute(s, task) {
    const p = task.payload;
    switch (task.type) {
      case 'backup': {
        if (!ctx.services.backups) throw new Error('the backups module is not loaded');
        const r = await ctx.services.backups.create(s, { label: p.label || null, reason: 'scheduled', scope: p.scope });
        return `Saved ${r.file}${r.pruned?.length ? `; removed ${r.pruned.length} old backup${r.pruned.length === 1 ? '' : 's'}` : ''}${r.mirrorError ? ` (copy to this machine failed: ${r.mirrorError})` : r.mirrored ? ', copied to this machine' : ''}`;
      }
      case 'restart': {
        if (!s.running) return { skip: 'the server was not running' };
        if (p.whenEmpty) { s.scheduleRestart({ mode: 'empty' }); return s.status.players.length ? 'Restarts once everyone has left' : 'Restarted (nobody was online)'; }
        if (!s.status.players.length || !p.warn) { await s.power('restart'); return 'Restarted'; }
        const r = s.scheduleRestart({ mode: 'countdown', seconds: Math.max(5, p.warn) });
        // wait for the countdown to finish so the run's duration and result mean something
        while (s.pendingRestart?.at === r.at) await sleep(1000);
        return `Restarted after a ${Math.round(p.warn / 60) >= 1 ? `${Math.round(p.warn / 60)} min` : `${p.warn} s`} warning`;
      }
      case 'stop': {
        if (!s.running) return { skip: 'the server was already stopped' };
        if (p.warn && s.status.players.length) await countdown(s, p.warn, 'stopping');
        await s.power('stop');
        return 'Stopped';
      }
      case 'start': {
        if (s.running) return { skip: 'the server was already running' };
        await s.power('start');
        return 'Started';
      }
      case 'command': {
        if (!s.running) throw new Error('the server is not running');
        const out = [];
        for (const c of p.commands) { const r = await s.command(c, { source: 'schedule' }); out.push(r.reply ? `${c}: ${r.reply}` : c); }
        return out.join('\n').slice(0, 2000);
      }
      case 'broadcast': {
        if (!s.running || !s.status.online) return { skip: 'the server was not online' };
        await s.say(p.message);
        return 'Sent';
      }
      default: throw new Error('unknown task type');
    }
  }

  async function run(s, task, trigger) {
    if (running.has(task.id)) throw new HttpError(409, 'This task is already running.');
    const started = Date.now();
    running.set(task.id, { started, trigger });
    const runId = db.prepare('INSERT INTO schedule_runs (task, server, started, status, trigger) VALUES (?, ?, ?, ?, ?)').run(task.id, s.id, started, 'running', trigger).lastInsertRowid;
    push(s);
    let status = 'ok'; let message = '';
    try {
      if (trigger === 'manual' && s.busy) throw new Error(`The server is busy: ${s.busy}`);
      const skip = trigger === 'manual' ? null : checkConditions(s, task);
      if (skip) { status = 'skipped'; message = `Skipped: ${skip}`; }
      else {
        const r = await execute(s, task);
        if (r && typeof r === 'object' && r.skip) { status = 'skipped'; message = `Skipped: ${r.skip}`; } else message = r || 'Done';
      }
    } catch (e) { status = 'failed'; message = e.message || String(e); }
    const finished = Date.now();
    running.delete(task.id);
    // collapse repeated identical skips (e.g. an announcement every 5 minutes while nobody is online) into one row
    const prev = status === 'skipped' ? db.prepare("SELECT id, message FROM schedule_runs WHERE task = ? AND id != ? ORDER BY started DESC LIMIT 1").get(task.id, runId) : null;
    const base = (m) => String(m || '').replace(/ \(\d+ times in a row\)$/, '');
    if (prev && base(prev.message) === message) {
      const n = Number(String(prev.message).match(/\((\d+) times in a row\)$/)?.[1] || 1) + 1;
      db.prepare('DELETE FROM schedule_runs WHERE id = ?').run(runId);
      db.prepare('UPDATE schedule_runs SET started = ?, finished = ?, status = ?, message = ?, trigger = ? WHERE id = ?').run(started, finished, status, `${message} (${n} times in a row)`, trigger, prev.id);
    } else db.prepare('UPDATE schedule_runs SET finished = ?, status = ?, message = ? WHERE id = ?').run(finished, status, message, runId);
    db.prepare(`UPDATE schedule_tasks SET last_run = ?, last_ok = ?, last_message = ?, last_duration = ?${status === 'ok' ? ', last_success = ?' : ''} WHERE id = ?`)
      .run(...[started, status === 'ok' ? 1 : status === 'failed' ? 0 : 2, message, finished - started, ...(status === 'ok' ? [started] : []), task.id]);
    db.prepare('DELETE FROM schedule_runs WHERE task = ? AND id NOT IN (SELECT id FROM schedule_runs WHERE task = ? ORDER BY started DESC LIMIT 200)').run(task.id, task.id);
    if (status !== 'skipped') db.audit(s.id, `schedule:${status}`, { task: task.id, name: task.name, trigger, message: message.slice(0, 300) });
    if (status === 'failed') s.emit('console', { t: Date.now(), kind: 'system', text: `scheduled task "${task.name}" failed: ${message}` });
    push(s);
    return { status, message, duration: finished - started };
  }

  function reschedule(id, from = Date.now()) {
    const r = db.prepare('SELECT schedule, enabled FROM schedule_tasks WHERE id = ?').get(id);
    if (!r) return;
    db.prepare('UPDATE schedule_tasks SET next_run = ? WHERE id = ?').run(r.enabled ? nextRun(JSON.parse(r.schedule), from) : null, id);
  }

  // ---------- loop ----------
  function tick() {
    const now = Date.now();
    for (const r of db.prepare('SELECT * FROM schedule_tasks WHERE enabled = 1 AND next_run IS NOT NULL AND next_run <= ?').all(now)) {
      const s = ctx.servers.get(r.server);
      reschedule(r.id, Math.max(now, r.next_run));
      if (!s) continue;
      const task = row2task(r);
      if (running.has(task.id)) continue;
      run(s, task, 'schedule').catch(() => {});
    }
  }
  // startup: recompute next runs, then catch up on backups that were missed while the dashboard was off
  const startedAt = Date.now();
  for (const r of db.prepare('SELECT * FROM schedule_tasks').all()) {
    const task = row2task(r);
    const missed = task.enabled && r.next_run && r.next_run < startedAt;
    reschedule(r.id, startedAt);
    const s = ctx.servers.get(r.server);
    if (missed && s && task.type === 'backup') {
      const last = task.lastSuccess || task.lastRun || task.created;
      if (startedAt - last > periodMs(task.schedule)) setTimeout(() => run(s, row2task(db.prepare('SELECT * FROM schedule_tasks WHERE id = ?').get(r.id)), 'catch-up').catch(() => {}), 45000).unref();
    }
  }
  const loop = () => { try { tick(); } catch (e) { console.error('schedule:', e); } setTimeout(loop, 60000 - (Date.now() % 60000) + 200).unref(); };
  setTimeout(loop, 60000 - (Date.now() % 60000) + 200).unref();

  // ---------- routes ----------
  const base = '/api/servers/:sid/schedule';
  function readBody(body, cur) {
    const type = cur?.type || body.type;
    if (!TYPES.includes(type)) throw new HttpError(400, 'unknown task type');
    const sched = validateSchedule(body.schedule ?? cur?.schedule);
    const payload = validatePayload(type, body.payload ?? cur?.payload);
    const conditions = validateConditions(body.conditions ?? cur?.conditions);
    const name = String(body.name ?? cur?.name ?? '').trim().slice(0, 80) || defaultName(type, payload);
    const enabled = body.enabled ?? cur?.enabled ?? true;
    return { type, sched, payload, conditions, name, enabled: !!enabled };
  }

  app.get(base, ({ params }) => {
    const s = ctx.server(params);
    return { tasks: tasksOf(s).map((t) => ({ ...t, upcoming: t.enabled ? nextRuns(t.schedule, 3) : [] })), now: Date.now(), tz: Intl.DateTimeFormat().resolvedOptions().timeZone, tzOffset: -new Date().getTimezoneOffset() };
  });
  app.post(`${base}/preview`, ({ body }) => {
    const sc = validateSchedule(body.schedule);
    return { describe: describeSchedule(sc), next: nextRuns(sc, 5) };
  });
  app.get(`${base}/runs`, ({ params, query }) => {
    const s = ctx.server(params);
    return db.prepare('SELECT r.*, t.name, t.type FROM schedule_runs r LEFT JOIN schedule_tasks t ON t.id = r.task WHERE r.server = ? ORDER BY r.started DESC LIMIT ?').all(s.id, Math.min(Number(query.limit) || 50, 500));
  });
  app.post(base, ({ params, body }) => {
    const s = ctx.server(params);
    const b = readBody(body);
    const now = Date.now();
    const id = db.prepare('INSERT INTO schedule_tasks (server, name, type, schedule, payload, conditions, enabled, created, updated, next_run) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(s.id, b.name, b.type, JSON.stringify(b.sched), JSON.stringify(b.payload), JSON.stringify(b.conditions), b.enabled ? 1 : 0, now, now, b.enabled ? nextRun(b.sched, now) : null).lastInsertRowid;
    db.audit(s.id, 'schedule:create', { id: Number(id), name: b.name, type: b.type });
    push(s);
    return getTask(s, id);
  });
  app.put(`${base}/:id`, ({ params, body }) => {
    const s = ctx.server(params);
    const cur = getTask(s, params.id);
    const b = readBody(body, cur);
    db.prepare('UPDATE schedule_tasks SET name = ?, schedule = ?, payload = ?, conditions = ?, enabled = ?, updated = ? WHERE id = ?')
      .run(b.name, JSON.stringify(b.sched), JSON.stringify(b.payload), JSON.stringify(b.conditions), b.enabled ? 1 : 0, Date.now(), cur.id);
    reschedule(cur.id);
    db.audit(s.id, 'schedule:update', { id: cur.id, name: b.name, enabled: b.enabled });
    push(s);
    return getTask(s, cur.id);
  });
  app.delete(`${base}/:id`, ({ params }) => {
    const s = ctx.server(params);
    const cur = getTask(s, params.id);
    db.prepare('DELETE FROM schedule_tasks WHERE id = ?').run(cur.id);
    db.prepare('DELETE FROM schedule_runs WHERE task = ?').run(cur.id);
    db.audit(s.id, 'schedule:delete', { id: cur.id, name: cur.name });
    push(s);
    return { ok: true };
  });
  app.post(`${base}/:id/run`, async ({ params }) => {
    const s = ctx.server(params);
    const task = getTask(s, params.id);
    return run(s, task, 'manual');
  });
  app.get(`${base}/:id/runs`, ({ params, query }) => {
    const s = ctx.server(params);
    const task = getTask(s, params.id);
    return db.prepare('SELECT * FROM schedule_runs WHERE task = ? ORDER BY started DESC LIMIT ?').all(task.id, Math.min(Number(query.limit) || 50, 200));
  });

  ctx.services.schedule = {
    list: (s) => tasksOf(s),
    // { tasks, enabled, next, lastRun, lastStatus } for one task type (Backups page health card).
    summary(s, type) {
      const ts = tasksOf(s).filter((t) => t.type === type);
      const on = ts.filter((t) => t.enabled);
      const next = on.map((t) => t.nextRun).filter(Boolean).sort((a, b) => a - b)[0] || null;
      const last = ts.filter((t) => t.lastRun).sort((a, b) => b.lastRun - a.lastRun)[0] || null;
      return { tasks: ts.length, enabled: on.length, next, describe: on.map((t) => t.describe), lastRun: last?.lastRun || null, lastStatus: last?.lastStatus || null, lastMessage: last?.lastMessage || null };
    },
  };
}
