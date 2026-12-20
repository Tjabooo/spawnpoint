// Activity: turns the server log (and management API notifications, service state changes and dashboard actions)
// into a timeline of events in sqlite: joins/leaves, chat, deaths, advancements, kicks/bans/ops/whitelist, server
// start/stop/crash, lag warnings. Backfills once from logs/*.log.gz so the timeline isn't empty on first run.
// Also: sessions + playtime from join/leave pairs, chat sending, optional desktop notifications.
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HttpError } from '../http.js';
import { q } from '../host.js';
import { parseMessage, parseLogText, at, isPlayerName } from '../mclog.js';

// What the Chat page calls chat history (Clear chat history deletes only these; joins, deaths and playtime stay).
export const CHAT_KINDS = ['chat', 'say', 'whisper'];
const KINDS = ['join', 'leave', 'chat', 'say', 'whisper', 'death', 'advancement', 'kick', 'ban', 'pardon', 'op', 'deop', 'whitelist', 'ipban', 'denied', 'start', 'stop', 'crash', 'lag', 'profile'];
const DAY = 86400e3;
const LAG_MERGE_MS = 10 * 60e3;

// Activity is kept per profile: the key is "<server id>#<profile id>" while profiles are on.
export const sk = (s) => (s.profileId ? `${s.id}#${s.profileId}` : s.id);

export default function activity(ctx) {
  const { app, db, servers, services } = ctx;
  db.exec(`
    CREATE TABLE IF NOT EXISTS activity_events (id INTEGER PRIMARY KEY, server TEXT NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL,
      player TEXT, text TEXT, data TEXT, key TEXT);
    CREATE INDEX IF NOT EXISTS activity_events_ts ON activity_events (server, ts);
    CREATE INDEX IF NOT EXISTS activity_events_player ON activity_events (server, player COLLATE NOCASE, ts);
    CREATE INDEX IF NOT EXISTS activity_events_kind ON activity_events (server, kind, ts);
    CREATE INDEX IF NOT EXISTS activity_events_key ON activity_events (server, key);
  `);
  const st = new Map(); // per server runtime state
  const S = (server) => {
    if (!st.has(server.id)) st.set(server.id, { ready: false, queue: [], lost: new Map(), logins: new Map(), lastLag: null, version: null, backfilling: null });
    return st.get(server.id);
  };

  const row = (r) => r && ({ id: r.id, ts: r.ts, kind: r.kind, player: r.player, text: r.text, data: r.data ? JSON.parse(r.data) : null });
  const knownNames = new Map(); // server id → Set of lowercase names
  const known = (server) => {
    if (!knownNames.has(sk(server))) {
      const set = new Set(db.prepare("SELECT DISTINCT player FROM activity_events WHERE server = ? AND kind = 'join'").all(sk(server)).map((r) => r.player));
      knownNames.set(sk(server), set);
      server.readJson('usercache.json', []).then((uc) => { for (const u of uc) if (u?.name) set.add(u.name); }).catch(() => {});
    }
    const set = knownNames.get(sk(server));
    for (const p of server.status.players || []) set.add(p.name);
    return (name) => set.has(name);
  };

  const keyOf = (ev, hms) => `${ev.kind}|${ev.player || ''}|${ev.text || ''}|${hms || ''}`;
  const hmsOf = (ts) => new Date(ts).toTimeString().slice(0, 8);

  // Insert one event. opts.key: content key for log-derived events (dedupes backfill vs live).
  // opts.window: ms within which an identical kind+player (+text) event is a duplicate (notifications vs. log lines).
  function insert(server, ev, { key, window, live = true } = {}) {
    const s = S(server);
    const ts = ev.ts || Date.now();
    // cleared chat stays cleared: latest.log and Rescan would otherwise read it straight back in
    if (CHAT_KINDS.includes(ev.kind) && ts <= chatClearedBefore(server)) return null;
    if (key && db.prepare('SELECT 1 FROM activity_events WHERE server = ? AND key = ? AND ts BETWEEN ? AND ? LIMIT 1').get(sk(server), key, ts - 26 * 3600e3, ts + 26 * 3600e3)) return null;
    if (window) {
      const dup = db.prepare(`SELECT * FROM activity_events WHERE server = ? AND kind = ? AND COALESCE(player, '') = ? AND ts BETWEEN ? AND ? ORDER BY ts DESC LIMIT 1`)
        .get(sk(server), ev.kind, ev.player || '', ts - window, ts + window);
      if (dup && (ev.kind !== 'ipban' || JSON.parse(dup.data || '{}').ip === ev.data?.ip)) {
        const merged = { ...(dup.data ? JSON.parse(dup.data) : {}), ...(ev.data || {}) };
        db.prepare('UPDATE activity_events SET data = ?, text = COALESCE(text, ?) WHERE id = ?').run(JSON.stringify(merged), ev.text ?? null, dup.id);
        const out = row(db.prepare('SELECT * FROM activity_events WHERE id = ?').get(dup.id));
        if (live) server.emit('push', { type: 'activity', data: out });
        return out;
      }
    }
    if (ev.kind === 'lag' && s.lastLag && ts >= s.lastLag.ts && ts - s.lastLag.last < LAG_MERGE_MS) {
      const d = s.lastLag.data;
      d.count = (d.count || 1) + 1; d.ms = Math.max(d.ms || 0, ev.data?.ms || 0); d.ticks = (d.ticks || 0) + (ev.data?.ticks || 0); d.last = ts;
      s.lastLag.last = ts;
      db.prepare('UPDATE activity_events SET data = ?, key = ? WHERE id = ?').run(JSON.stringify(d), key || null, s.lastLag.id);
      const out = { id: s.lastLag.id, ts: s.lastLag.ts, kind: 'lag', player: null, text: null, data: { ...d } };
      if (live) server.emit('push', { type: 'activity', data: out });
      return out;
    }
    const data = ev.data && Object.keys(ev.data).length ? ev.data : null;
    const r = db.prepare('INSERT INTO activity_events (server, ts, kind, player, text, data, key) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sk(server), ts, ev.kind, ev.player || null, ev.text ?? null, data ? JSON.stringify(data) : null, key || null);
    const out = { id: Number(r.lastInsertRowid), ts, kind: ev.kind, player: ev.player || null, text: ev.text ?? null, data };
    if (ev.kind === 'lag') s.lastLag = { id: out.id, ts, last: ts, data: { count: 1, ...(data || {}) } };
    if (ev.kind === 'join' && ev.player) knownNames.get(sk(server))?.add(ev.player);
    if (live) { server.emit('push', { type: 'activity', data: out }); notify(server, out); }
    return out;
  }

  // Log-derived event (already parsed + timestamped): handles the internal hints and attaches context.
  function handle(server, ev, { live }) {
    const s = S(server);
    if (ev.kind === '_lost') { s.lost.set(ev.player, { reason: ev.reason, ts: ev.ts }); return; }
    if (ev.kind === '_login') { s.logins.set(ev.player, { ip: ev.ip, pos: ev.pos, ts: ev.ts }); return; }
    if (ev.kind === '_version') { s.version = ev.version; return; }
    const data = { ...(ev.data || {}) };
    if (ev.kind === 'join') {
      const l = s.logins.get(ev.player);
      if (l && Math.abs(ev.ts - l.ts) < 60e3) { if (l.ip && l.ip !== 'local') data.ip = l.ip; data.pos = l.pos; }
      s.logins.delete(ev.player);
    }
    if (ev.kind === 'leave') {
      const l = s.lost.get(ev.player);
      if (l && Math.abs(ev.ts - l.ts) < 60e3) { data.reason = l.reason; if (/^Kicked by an operator/.test(l.reason)) data.kicked = true; }
      s.lost.delete(ev.player);
    }
    if (ev.kind === 'start' && s.version) data.version = s.version;
    const hms = ev.time || hmsOf(ev.ts);
    return insert(server, { kind: ev.kind, player: ev.player, text: ev.text, data, ts: ev.ts }, {
      key: keyOf(ev, hms), live,
      // in-game op/ban/whitelist feedback can also arrive as a management notification
      window: ['op', 'deop', 'ban', 'pardon', 'whitelist', 'ipban', 'kick'].includes(ev.kind) ? 20e3 : 0,
    });
  }

  // ---------- live log ----------
  function onLog(server, l) {
    if (l.cont || !l.time) return;
    const s = S(server);
    if (!s.ready) { s.queue.push(l); if (s.queue.length > 5000) s.queue.shift(); return; }
    const ev = parseMessage(l.msg, { level: l.level, known: known(server) });
    if (!ev) return;
    let ts = at(new Date(), l.time);
    if (ts > Date.now() + 5 * 60e3) ts -= DAY; // line from just before midnight
    // replayed backlog (tail reconnect) older than a few minutes: still dedupes by key, but don't notify
    handle(server, { ...ev, ts, time: l.time }, { live: Math.abs(Date.now() - ts) < 120e3 });
  }

  // ---------- backfill from old logs ----------
  async function backfill(server, { force = false } = {}) {
    const s = S(server);
    if (s.backfilling) return s.backfilling;
    s.backfilling = (async () => {
      const logs = server.resolve('logs');
      const done = new Set(force ? [] : db.getKv(server.id, 'activity:backfilled', []));
      let names = [];
      try { names = (await server.host.sh(`ls -1 ${q(logs)} 2>/dev/null || true`)).split('\n').filter((f) => /^\d{4}-\d\d-\d\d-\d+\.log\.gz$/.test(f)); } catch { /* host down */ }
      const todo = names.filter((f) => !done.has(f)).sort((a, b) => fileOrder(a) - fileOrder(b));
      const isKnown = known(server);
      let added = 0;
      const filter = `grep -aE '\\[(Server thread|User Authenticator[^]/]*)/'`;
      for (let i = 0; i < todo.length; i += 40) {
        const batch = todo.slice(i, i + 40);
        const script = `cd ${q(logs)} || exit 0; for f in ${batch.map(q).join(' ')}; do printf '\\n@@SPFILE %s\\n' "$f"; gzip -dc "$f" 2>/dev/null | ${filter}; done; true`;
        let out = '';
        try { out = (await server.host.run(script, { timeout: 120000 })).stdout.toString('utf8'); } catch { break; }
        for (const part of out.split('\n@@SPFILE ').slice(1)) {
          const nl = part.indexOf('\n'); const file = part.slice(0, nl).trim(); const text = part.slice(nl + 1);
          const dm = file.match(/^(\d{4})-(\d\d)-(\d\d)/);
          const evs = parseLogText(text, { startDate: new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])), known: isKnown });
          for (const ev of evs) if (handle(server, ev, { live: false })) added++;
          done.add(file);
        }
        db.setKv(server.id, 'activity:backfilled', [...done].filter((f) => names.includes(f)));
      }
      // latest.log: dated backwards from its modification time
      try {
        const latest = path.posix.join(logs, 'latest.log');
        const out = (await server.host.run(`stat -c %Y ${q(latest)} 2>/dev/null && ${filter} ${q(latest)}; true`, { timeout: 60000 })).stdout.toString('utf8');
        const nl = out.indexOf('\n'); const mtime = Number(out.slice(0, nl));
        if (mtime) for (const ev of parseLogText(out.slice(nl + 1), { endDate: new Date(mtime * 1000), known: isKnown })) if (handle(server, ev, { live: false })) added++;
      } catch { /* no latest.log yet */ }
      return { files: todo.length, added };
    })().finally(() => {
      s.backfilling = null;
      s.ready = true;
      const queued = s.queue.splice(0);
      for (const l of queued) onLog(server, l);
    });
    return s.backfilling;
  }
  const fileOrder = (f) => { const m = f.match(/^(\d{4})-(\d\d)-(\d\d)-(\d+)/); return Number(m[1] + m[2] + m[3]) * 1000 + Number(m[4]); };

  // ---------- notifications from the management API ----------
  function onNotification(server, { method, params }) {
    const p = params || {};
    const name = p.player?.name || p.name || null;
    const map = {
      'operators/added': () => ({ kind: 'op', player: name, data: { level: p.permissionLevel } }),
      'operators/removed': () => ({ kind: 'deop', player: name }),
      'allowlist/added': () => ({ kind: 'whitelist', player: name, data: { action: 'add' } }),
      'allowlist/removed': () => ({ kind: 'whitelist', player: name, data: { action: 'remove' } }),
      'bans/added': () => ({ kind: 'ban', player: name, text: p.reason || null, data: { ...(p.expires ? { expires: p.expires } : {}), ...(p.source ? { source: p.source } : {}) } }),
      'bans/removed': () => ({ kind: 'pardon', player: name }),
      'ip_bans/added': () => ({ kind: 'ipban', player: null, text: p.reason || null, data: { ip: p.ip, ...(p.expires ? { expires: p.expires } : {}) } }),
      'ip_bans/removed': () => ({ kind: 'ipban', player: null, data: { ip: typeof params === 'string' ? params : p.ip, removed: true } }),
    };
    const fn = map[method];
    if (!fn) return;
    const ev = fn();
    if (ev.kind !== 'ipban' && !ev.player) return;
    insert(server, ev, { window: 20e3 });
  }

  // ---------- service state (crash / unclean stop) ----------
  function onService(server, { from, to }) {
    if (to === 'failed') {
      setTimeout(() => {
        const recent = db.prepare("SELECT 1 FROM activity_events WHERE server = ? AND kind = 'crash' AND ts > ?").get(sk(server), Date.now() - 120e3);
        if (!recent) insert(server, { kind: 'crash', data: { service: 'failed' } });
      }, 3000);
    } else if (from === 'active' && (to === 'inactive' || to === 'deactivating')) {
      setTimeout(() => {
        const recent = db.prepare("SELECT 1 FROM activity_events WHERE server = ? AND kind IN ('stop','crash') AND ts > ?").get(sk(server), Date.now() - 120e3);
        if (!recent && server.status.service.state !== 'active') insert(server, { kind: 'stop', data: { unclean: true } });
      }, 8000);
    } else if (to === 'active') {
      setTimeout(() => backfill(server).catch(() => {}), 15000); // latest.log was rotated into a new .gz
    }
  }

  // ---------- desktop notifications (on the dashboard machine) ----------
  let notifyOk = null;
  const settings = (server) => ({ notifyJoins: false, notifyLeaves: false, notifyDeaths: false, ...db.getKv(server.id, 'activity:settings', {}) });
  function notify(server, ev) {
    const cfg = settings(server);
    const want = (ev.kind === 'join' && cfg.notifyJoins) || (ev.kind === 'leave' && cfg.notifyLeaves) || (ev.kind === 'death' && cfg.notifyDeaths);
    if (!want || notifyOk === false) return;
    const title = ev.kind === 'join' ? `${ev.player} joined ${server.name}` : ev.kind === 'leave' ? `${ev.player} left ${server.name}` : `${server.name}: ${ev.text}`;
    try {
      const c = spawn('notify-send', ['-a', 'spawnpoint', '-i', 'applications-games', title], { stdio: 'ignore' });
      c.on('error', () => { notifyOk = false; });
      c.on('exit', (code) => { if (code === 0) notifyOk = true; });
      c.unref();
    } catch { notifyOk = false; }
  }
  const notifyAvailable = () => new Promise((resolve) => {
    if (notifyOk !== null) return resolve(notifyOk);
    const c = spawn('sh', ['-c', 'command -v notify-send'], { stdio: 'ignore' });
    c.on('exit', (code) => resolve(code === 0)); c.on('error', () => resolve(false));
  });

  // ---------- sessions & playtime ----------
  function sessions(server, player = null) {
    const rows = player
      ? db.prepare("SELECT ts, kind, player FROM activity_events WHERE server = ? AND ((kind IN ('join','leave') AND player = ? COLLATE NOCASE) OR kind IN ('start','stop','crash')) ORDER BY ts, id").all(sk(server), player)
      : db.prepare("SELECT ts, kind, player FROM activity_events WHERE server = ? AND kind IN ('join','leave','start','stop','crash') ORDER BY ts, id").all(sk(server));
    const open = new Map(); const out = [];
    const online = new Set((server.status.players || []).map((p) => p.name.toLowerCase()));
    for (const r of rows) {
      if (r.kind === 'join') {
        const k = r.player.toLowerCase();
        if (open.has(k)) out.push({ ...open.get(k), end: r.ts, unclosed: true });
        open.set(k, { player: r.player, start: r.ts });
      } else if (r.kind === 'leave') {
        const k = r.player.toLowerCase(); const o = open.get(k);
        if (o) { out.push({ ...o, end: r.ts }); open.delete(k); }
      } else { // server start/stop/crash ends every open session
        for (const o of open.values()) out.push({ ...o, end: r.ts, ended: r.kind });
        open.clear();
      }
    }
    for (const [k, o] of open) out.push(online.has(k) ? { ...o, end: null, online: true } : { ...o, end: null, unclosed: true });
    for (const x of out) x.ms = (x.end ?? Date.now()) - x.start;
    return out.sort((a, b) => b.start - a.start);
  }
  function playtime(server) {
    const by = new Map();
    for (const s of sessions(server)) {
      const k = s.player.toLowerCase();
      const p = by.get(k) || { name: s.player, ms: 0, sessions: 0, first: s.start, last: 0, online: false };
      const dangling = s.unclosed && s.end == null; // joined, never left, not online: length unknown
      if (!dangling) p.ms += s.ms;
      p.sessions++; p.first = Math.min(p.first, s.start); p.last = Math.max(p.last, s.online ? Date.now() : s.end ?? s.start); if (s.online) p.online = true;
      by.set(k, p);
    }
    return by;
  }
  function lastIp(server, player) {
    const r = db.prepare("SELECT data FROM activity_events WHERE server = ? AND kind = 'join' AND player = ? COLLATE NOCASE AND data LIKE '%\"ip\"%' ORDER BY ts DESC LIMIT 1").get(sk(server), player);
    return r ? JSON.parse(r.data).ip : null;
  }

  // ---------- wire up servers ----------
  for (const server of servers.values()) {
    S(server);
    server.on('log', (l) => { try { onLog(server, l); } catch (e) { console.error(`[${server.id}] activity:`, e.message); } });
    server.on('notification', (n) => { try { onNotification(server, n); } catch (e) { console.error(`[${server.id}] activity:`, e.message); } });
    server.on('service', (x) => onService(server, x));
    server.on('broadcast', (b) => { try { insert(server, { kind: 'say', player: null, text: String(b?.text || ''), data: { from: 'Server', via: 'dashboard' } }); } catch (e) { console.error(`[${server.id}] activity:`, e.message); } });
    if (server.dir) backfill(server).catch((e) => console.error(`[${server.id}] activity backfill:`, e.message));
    else S(server).ready = true;
  }

  services.activity = {
    // Record an event from another module (dashboard actions). ev: { kind, player, text, data, ts? }
    add(server, ev) { if (!ev?.kind) return null; return insert(server, ev, { window: ['op', 'deop', 'ban', 'pardon', 'whitelist', 'ipban', 'kick'].includes(ev.kind) ? 20e3 : 0 }); },
    sessions, playtime, lastIp,
    // newest events for a player (player drawer history)
    recent(server, player, limit = 50) { return db.prepare('SELECT * FROM activity_events WHERE server = ? AND player = ? COLLATE NOCASE ORDER BY ts DESC, id DESC LIMIT ?').all(sk(server), player, limit).map(row); },
    count(server, kind, player) { return db.prepare('SELECT COUNT(*) AS n FROM activity_events WHERE server = ? AND kind = ? AND player = ? COLLATE NOCASE').get(sk(server), kind, player).n; },
  };

  // ---------- HTTP ----------
  app.get('/api/servers/:sid/activity', ({ params, query }) => {
    const server = ctx.server(params);
    const where = ['server = ?']; const args = [sk(server)];
    const kinds = String(query.kind || '').split(',').map((k) => k.trim()).filter((k) => KINDS.includes(k));
    if (kinds.length) { where.push(`kind IN (${kinds.map(() => '?').join(',')})`); args.push(...kinds); }
    if (query.player) { where.push('player = ? COLLATE NOCASE'); args.push(String(query.player)); }
    if (query.q) { where.push("(text LIKE ? ESCAPE '\\' OR player LIKE ? ESCAPE '\\')"); const like = `%${String(query.q).replace(/[\\%_]/g, (c) => '\\' + c)}%`; args.push(like, like); }
    if (query.before) {
      const [bts, bid] = String(query.before).split(':').map(Number);
      if (bid) { where.push('(ts < ? OR (ts = ? AND id < ?))'); args.push(bts, bts, bid); } else { where.push('ts < ?'); args.push(bts); }
    }
    if (query.after) { where.push('ts >= ?'); args.push(Number(query.after)); }
    const limit = Math.max(1, Math.min(Number(query.limit) || 100, 500));
    const items = db.prepare(`SELECT * FROM activity_events WHERE ${where.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ?`).all(...args, limit + 1).map(row);
    const more = items.length > limit; if (more) items.pop();
    return { items, more, next: more && items.length ? `${items.at(-1).ts}:${items.at(-1).id}` : null, ready: S(server).ready };
  });

  app.get('/api/servers/:sid/activity/summary', ({ params }) => {
    const server = ctx.server(params);
    const counts = Object.fromEntries(db.prepare('SELECT kind, COUNT(*) AS n FROM activity_events WHERE server = ? GROUP BY kind').all(sk(server)).map((r) => [r.kind, r.n]));
    const players = db.prepare('SELECT player, COUNT(*) AS n, MAX(ts) AS last FROM activity_events WHERE server = ? AND player IS NOT NULL GROUP BY player COLLATE NOCASE ORDER BY last DESC').all(sk(server))
      .filter((r) => isPlayerName(r.player)).map((r) => ({ name: r.player, events: r.n, last: r.last }));
    const range = db.prepare('SELECT MIN(ts) AS first, MAX(ts) AS last, COUNT(*) AS n FROM activity_events WHERE server = ?').get(sk(server));
    return { counts, players, first: range.first, last: range.last, total: range.n, ready: S(server).ready };
  });

  app.get('/api/servers/:sid/activity/sessions', ({ params, query }) => {
    const server = ctx.server(params);
    const list = sessions(server, query.player || null);
    return list.slice(0, Math.min(Number(query.limit) || 200, 2000));
  });

  app.get('/api/servers/:sid/activity/settings', async ({ params }) => {
    const server = ctx.server(params);
    return { ...settings(server), notifyAvailable: await notifyAvailable() };
  });
  app.put('/api/servers/:sid/activity/settings', async ({ params, body }) => {
    const server = ctx.server(params);
    const cur = settings(server);
    for (const k of ['notifyJoins', 'notifyLeaves', 'notifyDeaths']) if (typeof body[k] === 'boolean') cur[k] = body[k];
    db.setKv(server.id, 'activity:settings', cur);
    db.audit(server.id, 'activity:settings', cur);
    return { ...cur, notifyAvailable: await notifyAvailable() };
  });
  app.post('/api/servers/:sid/activity/rescan', async ({ params }) => {
    const server = ctx.server(params);
    const r = await backfill(server, { force: true });
    db.audit(server.id, 'activity:rescan', r);
    return r;
  });

  // ---------- chat ----------
  // Clearing chat history deletes chat/say/whisper rows for the current profile and remembers the cutoff, so the
  // same lines in the server's logs (latest.log is re-read on every start) are never imported again.
  function chatClearedBefore(server) { return db.getKv(server.id, 'chat:clearedBefore', 0); }
  const chatCutoff = (olderThan) => {
    const ms = Number(olderThan) || 0;
    if (ms < 0 || !Number.isFinite(ms)) throw new HttpError(400, 'olderThan must be a positive number of milliseconds');
    return Date.now() - ms;
  };
  const chatWhere = `server = ? AND kind IN (${CHAT_KINDS.map(() => '?').join(',')}) AND ts <= ?`;
  function chatHistory(server, olderThan) {
    const before = chatCutoff(olderThan);
    const r = db.prepare(`SELECT COUNT(*) AS n, MIN(ts) AS first FROM activity_events WHERE ${chatWhere}`).get(sk(server), ...CHAT_KINDS, before);
    const total = db.prepare(`SELECT COUNT(*) AS n FROM activity_events WHERE server = ? AND kind IN (${CHAT_KINDS.map(() => '?').join(',')})`).get(sk(server), ...CHAT_KINDS).n;
    return { count: r.n, first: r.first, total, before, clearedBefore: chatClearedBefore(server) || null };
  }
  function clearChat(server, olderThan) {
    const before = chatCutoff(olderThan);
    const r = db.prepare(`DELETE FROM activity_events WHERE ${chatWhere}`).run(sk(server), ...CHAT_KINDS, before);
    db.setKv(server.id, 'chat:clearedBefore', Math.max(chatClearedBefore(server), before));
    const deleted = Number(r.changes);
    db.audit(server.id, 'chat:clear', { olderThan: Number(olderThan) || 0, deleted });
    server.emit('push', { type: 'chat-cleared', data: { before, deleted } });
    return { deleted, before };
  }
  app.get('/api/servers/:sid/chat/history', ({ params, query }) => chatHistory(ctx.server(params), query.olderThan));
  app.delete('/api/servers/:sid/chat/history', ({ params, query }) => clearChat(ctx.server(params), query.olderThan));

  // body: { text, mode: 'say'|'styled', to?, color?, bold?, italic?, prefix? }
  async function sendChat(server, body) {
    const text = String(body.text ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (!text) throw new HttpError(400, 'type a message first');
    if (text.length > 1000) throw new HttpError(400, 'that message is too long (1000 characters max)');
    const color = /^(#[0-9a-f]{6}|black|dark_blue|dark_green|dark_aqua|dark_red|dark_purple|gold|gray|dark_gray|blue|green|aqua|red|light_purple|yellow|white)$/i.test(body.color || '') ? body.color.toLowerCase() : 'white';
    const style = { color, ...(body.bold ? { bold: true } : {}), ...(body.italic ? { italic: true } : {}) };
    const prefix = String(body.prefix ?? 'Server').replace(/[\r\n[\]]/g, '').slice(0, 24).trim();
    const online = (server.status.players || []).map((p) => p.name);
    // @mentions: highlight the name and ping the mentioned players
    const mentioned = online.filter((n) => new RegExp(`@${n}\\b`, 'i').test(text));
    const parts = [];
    if (mentioned.length) {
      const split = new RegExp(`(@(?:${mentioned.join('|')}))\\b`, 'i');
      const whole = new RegExp(`^@(?:${mentioned.join('|')})$`, 'i');
      for (const seg of text.split(new RegExp(split.source, 'gi'))) if (seg) parts.push(whole.test(seg) ? { text: seg, color: 'yellow', bold: true } : { text: seg, ...style });
    } else parts.push({ text, ...style });
    if (body.to) {
      const to = String(body.to);
      if (!isPlayerName(to)) throw new HttpError(400, 'not a player name');
      if (!online.some((n) => n.toLowerCase() === to.toLowerCase())) throw new HttpError(409, `${to} is not online`);
      const msg = [{ text: '', color: 'gray', italic: true, extra: [{ text: `${prefix || 'Server'} whispers to you: ` }] }, ...parts.map((p) => ({ ...p, italic: p.italic ?? true }))];
      await server.command(`tellraw ${to} ${JSON.stringify(msg)}`, { echo: false });
      const ev = insert(server, { kind: 'whisper', player: to, text, data: { from: prefix || 'Server', via: 'dashboard', ...style } });
      db.audit(server.id, 'chat:whisper', { to, text });
      return { ok: true, event: ev };
    }
    if (body.mode === 'say') {
      await server.command(`say ${text}`, { echo: false });
      db.audit(server.id, 'chat:say', text);
      return { ok: true };
    }
    const msg = [{ text: '', extra: [...(prefix ? [{ text: `[${prefix}] `, color: 'gold' }] : []), ...parts] }];
    await server.command(`tellraw @a ${JSON.stringify(msg)}`, { echo: false });
    for (const n of mentioned) server.query(`execute as ${n} at @s run playsound minecraft:block.note_block.pling master @s ~ ~ ~ 1 1.6`).catch(() => {});
    const ev = insert(server, { kind: 'say', player: null, text, data: { from: prefix || 'Server', via: 'dashboard', ...style, ...(mentioned.length ? { mentions: mentioned } : {}) } });
    db.audit(server.id, 'chat:broadcast', text);
    return { ok: true, event: ev };
  }
  services.chat = { send: sendChat };
  app.post('/api/servers/:sid/chat', ({ params, body }) => sendChat(ctx.server(params), body || {}));
}
