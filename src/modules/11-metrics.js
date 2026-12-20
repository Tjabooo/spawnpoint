// Metrics module: samples performance every 10 s into sqlite (raw 48 h, 5-minute averages 30 days), world size +
// disk every 5 min, lag-spike detection, and on-demand performance extras (entity census, JVM + host info, spark).
import { HttpError } from '../http.js';
import { q } from '../host.js';

const SAMPLE_MS = 10_000;
const DISK_MS = 5 * 60_000;
const BUCKET_MS = 5 * 60_000;
const RAW_KEEP = 48 * 3600e3;
const AGG_KEEP = 30 * 86400e3;
const RANGES = { '1h': 3600e3, '6h': 6 * 3600e3, '24h': 86400e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3 };
const COLS = ['tps', 'mspt', 'p95', 'players', 'cpu', 'rss', 'heap'];
export const LAG_RE = /Can't keep up! Is the server overloaded\? Running (\d+)ms or (\d+) ticks behind/;
// Entity types that usually make up most of a world's entities (checked first by the census).
const COMMON_ENTITIES = ['item', 'experience_orb', 'player', 'item_frame', 'armor_stand', 'villager', 'zombie', 'skeleton', 'creeper', 'spider',
  'enderman', 'cow', 'sheep', 'pig', 'chicken', 'bat', 'squid', 'glow_squid', 'cod', 'salmon', 'tropical_fish', 'dolphin', 'drowned', 'witch',
  'slime', 'horse', 'wolf', 'cat', 'rabbit', 'fox', 'bee', 'goat', 'frog', 'axolotl', 'turtle', 'iron_golem', 'hopper_minecart', 'minecart',
  'chest_minecart', 'arrow', 'falling_block', 'tnt', 'zombified_piglin', 'piglin', 'hoglin', 'ghast', 'magma_cube', 'blaze', 'wither_skeleton',
  'strider', 'enderman', 'shulker', 'end_crystal', 'phantom', 'zombie_villager', 'husk', 'stray', 'pillager', 'trader_llama', 'wandering_trader',
  'llama', 'parrot', 'panda', 'mooshroom', 'donkey', 'mule', 'camel', 'sniffer', 'armadillo', 'allay', 'painting', 'glow_item_frame', 'interaction',
  'block_display', 'item_display', 'text_display', 'marker'].map((t) => `minecraft:${t}`);
const VANILLA_DIMS = ['minecraft:overworld', 'minecraft:the_nether', 'minecraft:the_end'];

export default function metrics(ctx) {
  const { app, db, server, servers } = ctx;
  db.exec(`
    CREATE TABLE IF NOT EXISTS metrics_raw (server TEXT NOT NULL, ts INTEGER NOT NULL, tps REAL, mspt REAL, p95 REAL, players INTEGER, cpu REAL, rss REAL, heap REAL);
    CREATE INDEX IF NOT EXISTS metrics_raw_ts ON metrics_raw (server, ts);
    CREATE TABLE IF NOT EXISTS metrics_5m (server TEXT NOT NULL, ts INTEGER NOT NULL, tps REAL, tps_min REAL, mspt REAL, mspt_max REAL, p95 REAL,
      players REAL, players_max INTEGER, cpu REAL, rss REAL, heap REAL, n INTEGER, PRIMARY KEY (server, ts));
    CREATE TABLE IF NOT EXISTS metrics_disk (server TEXT NOT NULL, ts INTEGER NOT NULL, world INTEGER, free INTEGER, total INTEGER);
    CREATE INDEX IF NOT EXISTS metrics_disk_ts ON metrics_disk (server, ts);
    CREATE TABLE IF NOT EXISTS metrics_spikes (id INTEGER PRIMARY KEY, server TEXT NOT NULL, ts INTEGER NOT NULL, until INTEGER, kind TEXT NOT NULL,
      ms REAL, ticks INTEGER, mspt REAL, players INTEGER);
    CREATE INDEX IF NOT EXISTS metrics_spikes_ts ON metrics_spikes (server, ts);
  `);
  const insRaw = db.prepare('INSERT INTO metrics_raw (server, ts, tps, mspt, p95, players, cpu, rss, heap) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insDisk = db.prepare('INSERT INTO metrics_disk (server, ts, world, free, total) VALUES (?, ?, ?, ?, ?)');
  const insSpike = db.prepare('INSERT INTO metrics_spikes (server, ts, until, kind, ms, ticks, mspt, players) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const last = new Map(); // sid → { sample, disk, spikeId, spikeUntil }
  const st = (s) => { if (!last.has(s.id)) last.set(s.id, {}); return last.get(s.id); };

  // ---------- sampling ----------
  function sample(s) {
    if (!s.running || s.status.service.state !== 'active') return;
    const x = s.status;
    const row = {
      t: Date.now(), tps: x.online ? x.tps : null, mspt: x.online ? x.mspt : null, p95: x.online ? x.msptPct?.p95 ?? null : null,
      players: x.online ? x.players.length : null, cpu: x.cpu, rss: x.rssMB, heap: x.heapMaxMB,
    };
    insRaw.run(s.id, row.t, row.tps, row.mspt, row.p95, row.players, row.cpu, row.rss, row.heap);
    st(s).sample = row;
    s.emit('push', { type: 'metrics', data: row });
    // sustained lag: the 5-second average tick time is over budget. One row per episode.
    if (row.mspt != null && row.mspt > 50) {
      const m = st(s);
      if (m.spikeId && row.t - m.spikeUntil < SAMPLE_MS * 2.5) {
        db.prepare('UPDATE metrics_spikes SET until = ?, mspt = MAX(mspt, ?), players = MAX(players, ?) WHERE id = ?').run(row.t, row.mspt, row.players ?? 0, m.spikeId);
      } else {
        m.spikeId = Number(insSpike.run(s.id, row.t, row.t, 'mspt', null, null, row.mspt, row.players ?? 0).lastInsertRowid);
      }
      m.spikeUntil = row.t;
    }
  }

  async function sampleDisk(s) {
    if (s.status.service.state === 'unreachable') return;
    const level = s.props['level-name'] || 'world';
    const out = await s.host.sh(`cd ${q(s.dir)} && { nice -n 15 du -sb -- ${q(level)} 2>/dev/null | cut -f1; echo; df -B1 -P . | tail -n 1; }`, { timeout: 120000 }).catch(() => null);
    if (!out) return;
    const [worldLine, , dfLine = ''] = out.split('\n');
    const world = Number(worldLine) || null;
    const df = dfLine.trim().split(/\s+/);
    const total = Number(df[1]) || null; const free = Number(df[3]) || null;
    const row = { t: Date.now(), world, free, total };
    insDisk.run(s.id, row.t, world, free, total);
    st(s).disk = row;
    s.emit('push', { type: 'metrics-disk', data: row });
  }

  // Fold finished 5-minute buckets from raw into metrics_5m.
  function aggregate(s) {
    const now = Date.now();
    const lastAgg = db.prepare('SELECT MAX(ts) AS ts FROM metrics_5m WHERE server = ?').get(s.id)?.ts;
    const from = lastAgg != null ? lastAgg + BUCKET_MS : 0;
    const to = Math.floor(now / BUCKET_MS) * BUCKET_MS;
    if (to <= from) return;
    db.prepare(`INSERT OR REPLACE INTO metrics_5m (server, ts, tps, tps_min, mspt, mspt_max, p95, players, players_max, cpu, rss, heap, n)
      SELECT server, (ts / ${BUCKET_MS}) * ${BUCKET_MS} AS b, AVG(tps), MIN(tps), AVG(mspt), MAX(mspt), AVG(p95), AVG(players), MAX(players), AVG(cpu), AVG(rss), MAX(heap), COUNT(*)
      FROM metrics_raw WHERE server = ? AND ts >= ? AND ts < ? GROUP BY b`).run(s.id, from, to);
  }
  function retain() {
    const now = Date.now();
    db.prepare('DELETE FROM metrics_raw WHERE ts < ?').run(now - RAW_KEEP);
    db.prepare('DELETE FROM metrics_5m WHERE ts < ?').run(now - AGG_KEEP);
    db.prepare('DELETE FROM metrics_disk WHERE ts < ?').run(now - AGG_KEEP);
    db.prepare('DELETE FROM metrics_spikes WHERE ts < ?').run(now - AGG_KEEP);
  }

  for (const s of servers.values()) {
    s.on('log', (l) => {
      const m = LAG_RE.exec(l.msg);
      if (!m) return;
      const row = { t: Date.now(), ms: Number(m[1]), ticks: Number(m[2]) };
      insSpike.run(s.id, row.t, row.t, 'log', row.ms, row.ticks, null, s.status.players.length);
      s.emit('push', { type: 'metrics-spike', data: { ts: row.t, kind: 'log', ms: row.ms, ticks: row.ticks, players: s.status.players.length } });
    });
    s.on('service', (e) => { if (e.to === 'active') setTimeout(() => sampleDisk(s), 15000).unref(); });
    s.on('profile', () => { census.delete(s.id); sampleDisk(s); }); // another world now
  }
  const sampleTimer = setInterval(() => { for (const s of servers.values()) try { sample(s); } catch (e) { console.error('metrics sample:', e.message); } }, SAMPLE_MS);
  const diskAll = () => { for (const s of servers.values()) sampleDisk(s); };
  const diskTimer = setInterval(diskAll, DISK_MS);
  setTimeout(diskAll, 5000).unref();
  const aggTimer = setInterval(() => { for (const s of servers.values()) try { aggregate(s); } catch (e) { console.error('metrics aggregate:', e.message); } retain(); }, 60_000);
  for (const t of [sampleTimer, diskTimer, aggTimer]) t.unref();
  for (const s of servers.values()) { try { aggregate(s); } catch { /* first run */ } }
  retain();

  // ---------- query ----------
  function series(s, range) {
    const span = RANGES[range];
    if (!span) throw new HttpError(400, `range must be one of ${Object.keys(RANGES).join(', ')}`);
    const to = Date.now(); const from = to - span;
    const step = { '1h': SAMPLE_MS, '6h': 60_000, '24h': 4 * 60_000, '7d': 30 * 60_000, '30d': 2 * 3600e3 }[range];
    let rows;
    if (range === '1h') {
      rows = db.prepare('SELECT ts AS t, tps, tps AS tps_min, mspt, mspt AS mspt_max, p95, players, players AS players_max, cpu, rss, heap FROM metrics_raw WHERE server = ? AND ts >= ? ORDER BY ts').all(s.id, from);
    } else if (span <= RAW_KEEP) {
      rows = db.prepare(`SELECT (ts / ${step}) * ${step} AS t, AVG(tps) AS tps, MIN(tps) AS tps_min, AVG(mspt) AS mspt, MAX(mspt) AS mspt_max, AVG(p95) AS p95,
        AVG(players) AS players, MAX(players) AS players_max, AVG(cpu) AS cpu, AVG(rss) AS rss, MAX(heap) AS heap
        FROM metrics_raw WHERE server = ? AND ts >= ? GROUP BY t ORDER BY t`).all(s.id, from);
    } else {
      rows = db.prepare(`SELECT (ts / ${step}) * ${step} AS t, SUM(tps * n) / SUM(CASE WHEN tps IS NULL THEN 0 ELSE n END) AS tps, MIN(tps_min) AS tps_min,
        SUM(mspt * n) / SUM(CASE WHEN mspt IS NULL THEN 0 ELSE n END) AS mspt, MAX(mspt_max) AS mspt_max, AVG(p95) AS p95,
        AVG(players) AS players, MAX(players_max) AS players_max, AVG(cpu) AS cpu, AVG(rss) AS rss, MAX(heap) AS heap
        FROM metrics_5m WHERE server = ? AND ts >= ? GROUP BY t ORDER BY t`).all(s.id, from);
      // the current, not yet folded 5-minute bucket
      const tail = db.prepare(`SELECT MAX(ts) AS t, AVG(tps) AS tps, MIN(tps) AS tps_min, AVG(mspt) AS mspt, MAX(mspt) AS mspt_max, AVG(p95) AS p95,
        AVG(players) AS players, MAX(players) AS players_max, AVG(cpu) AS cpu, AVG(rss) AS rss, MAX(heap) AS heap, COUNT(*) AS n
        FROM metrics_raw WHERE server = ? AND ts >= ?`).get(s.id, Math.max(from, (rows.at(-1)?.t ?? from) + step));
      if (tail?.n) { delete tail.n; tail.t = Math.floor(tail.t / step) * step; if (tail.t > (rows.at(-1)?.t ?? 0)) rows.push(tail); }
    }
    const out = { t: [], tps: [], tpsMin: [], mspt: [], msptMax: [], p95: [], players: [], playersMax: [], cpu: [], rss: [], heap: [] };
    const r1 = (v, d = 1) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);
    for (const r of rows) {
      out.t.push(r.t); out.tps.push(r1(r.tps, 2)); out.tpsMin.push(r1(r.tps_min, 2)); out.mspt.push(r1(r.mspt, 2)); out.msptMax.push(r1(r.mspt_max, 2));
      out.p95.push(r1(r.p95, 2)); out.players.push(r1(r.players)); out.playersMax.push(r.players_max ?? null); out.cpu.push(r1(r.cpu)); out.rss.push(r1(r.rss, 0)); out.heap.push(r.heap ?? null);
    }
    const disk = db.prepare('SELECT ts AS t, world, free, total FROM metrics_disk WHERE server = ? AND ts >= ? ORDER BY ts').all(s.id, from);
    return { range, from, to, step, series: out, disk: thin(disk, 400), spikes: spikes(s, from) };
  }
  function spikes(s, from) {
    return db.prepare('SELECT id, ts, until, kind, ms, ticks, mspt, players FROM metrics_spikes WHERE server = ? AND ts >= ? ORDER BY ts DESC LIMIT 300').all(s.id, from);
  }

  app.get('/api/servers/:sid/metrics', ({ params, query }) => series(server(params), String(query.range || '1h')));
  app.get('/api/servers/:sid/metrics/latest', ({ params }) => {
    const s = server(params); const m = st(s);
    return { sample: m.sample || null, disk: m.disk || db.prepare('SELECT ts AS t, world, free, total FROM metrics_disk WHERE server = ? ORDER BY ts DESC LIMIT 1').get(s.id) || null };
  });
  app.get('/api/servers/:sid/metrics/spikes', ({ params, query }) => spikes(server(params), Date.now() - (RANGES[query.range] || RANGES['7d'])));
  app.delete('/api/servers/:sid/metrics/spikes', ({ params }) => { const s = server(params); db.prepare('DELETE FROM metrics_spikes WHERE server = ?').run(s.id); return { ok: true }; });

  // ---------- performance extras ----------
  async function dims(s) {
    return (await ctx.services.reports?.dimensions?.(s).catch(() => null)) || VANILLA_DIMS;
  }

  // Entity census: count every entity type per dimension through quiet RCON queries (pipelined).
  const census = new Map(); // sid → { at, promise }
  app.get('/api/servers/:sid/perf/entities', async ({ params, query }) => {
    const s = server(params);
    if (!s.running || !s.rcon) throw new HttpError(409, s.running ? 'the entity census needs RCON: turn it on in Settings → Connections' : 'the server is not running');
    const c = census.get(s.id);
    if (c && (Date.now() - c.at < 4000 || (c.pending && !query.force))) return c.promise;
    const promise = runCensus(s);
    census.set(s.id, { at: Date.now(), promise, pending: true });
    try { return await promise; } finally { const e = census.get(s.id); if (e?.promise === promise) e.pending = false; }
  });

  async function runCensus(s) {
    const t0 = Date.now();
    const types = (await ctx.services.reports?.get(s).catch(() => null))?.registries?.['minecraft:entity_type'];
    if (!types?.length) throw new HttpError(503, 'entity list not available yet (the command data is still being prepared)');
    const count = async (cmd) => { const r = await s.query(cmd); const m = r?.match(/count: (\d+)/i); return m ? Number(m[1]) : 0; };
    const dimList = await dims(s);
    const result = { at: Date.now(), dimensions: [], total: 0 };
    await Promise.all(dimList.map(async (dim) => {
      const total = await count(`execute in ${dim} if entity @e[distance=0..]`);
      const d = { id: dim, total, types: [] };
      result.dimensions.push(d);
      if (!total) return;
      // likely types first, in batches; stop once every entity is accounted for
      const ordered = [...COMMON_ENTITIES.filter((t) => types.includes(t)), ...types.filter((t) => !COMMON_ENTITIES.includes(t))];
      let seen = 0;
      for (let i = 0; i < ordered.length && seen < total; i += 24) {
        const batch = ordered.slice(i, i + 24);
        const counts = await Promise.all(batch.map((t) => count(`execute in ${dim} if entity @e[type=${t},distance=0..]`)));
        batch.forEach((id, j) => { if (counts[j] > 0) { d.types.push({ id, count: counts[j] }); seen += counts[j]; } });
      }
      d.types.sort((a, b) => b.count - a.count);
    }));
    const forced = await Promise.all(dimList.map((dim) => s.query(`execute in ${dim} run forceload query`)));
    result.dimensions.forEach((d) => {
      const i = dimList.indexOf(d.id); const txt = forced[i] || '';
      d.forceloaded = forcedCount(txt);
    });
    result.dimensions.sort((a, b) => dimList.indexOf(a.id) - dimList.indexOf(b.id));
    result.total = result.dimensions.reduce((n, d) => n + d.total, 0);
    result.ms = Date.now() - t0;
    return result;
  }

  // Remove every entity of one type in one dimension (never players). spare (default) keeps named mobs and pets;
  // drops=false (default) empties their loot table first so the cleanup doesn't litter the ground with items.
  app.post('/api/servers/:sid/perf/entities/kill', async ({ params, body }) => {
    const s = server(params);
    const type = String(body.type || ''); const dim = String(body.dim || '');
    if (!/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(type) || !/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(dim)) throw new HttpError(400, 'bad entity type or dimension');
    if (type === 'minecraft:player') throw new HttpError(400, 'players are never removed from here');
    if (!s.running) throw new HttpError(409, 'the server is not running');
    const spare = body.spare !== false; const drops = body.drops === true;
    const sel = `@e[type=${type},distance=0..]`; // distance limits the selector to the dimension picked by "execute in"
    const counter = async () => Number((await s.query(`execute in ${dim} if entity ${sel}`))?.match(/count: (\d+)/i)?.[1] || 0);
    const before = await counter();
    const pre = `execute in ${dim} as ${sel}${spare ? ' unless data entity @s CustomName unless data entity @s Owner' : ''}`;
    if (!drops) await s.query(`${pre} run data merge entity @s {DeathLootTable:"minecraft:empty"}`);
    await s.command(`${pre} run kill @s`, { source: 'performance' });
    const after = await counter();
    db.audit(s.id, 'perf:kill-entities', { type, dim, spare, drops, removed: Math.max(0, before - after) });
    census.delete(s.id);
    return { removed: Math.max(0, before - after), left: after };
  });

  // JVM + host info in one shell round trip.
  const javaVersions = new Map();
  app.get('/api/servers/:sid/perf/system', async ({ params }) => {
    const s = server(params);
    const pid = s.status.service.pid;
    const sep = '@@SP@@';
    const script = [
      'nproc', 'cat /proc/loadavg', `grep -m1 'model name' /proc/cpuinfo | cut -d: -f2-`, "grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo",
      'cut -d" " -f1 /proc/uptime', 'uname -sr', 'cat /proc/sys/kernel/hostname', ". /etc/os-release 2>/dev/null && printf '%s' \"$PRETTY_NAME\"",
      `df -B1 -P ${q(s.dir)} | tail -n 1`,
      pid ? `tr '\\0' '\\n' < /proc/${pid}/cmdline` : 'true',
      pid ? `grep -E '^(Threads|VmRSS|VmHWM):' /proc/${pid}/status` : 'true',
      pid ? `ls /proc/${pid}/fd 2>/dev/null | wc -l` : 'true',
    ].map((c) => `{ ${c}; } 2>/dev/null; echo ${sep}`).join('\n');
    const parts = (await s.host.sh(script, { timeout: 15000 })).split(`${sep}\n`);
    const [nproc, loadavg, model, meminfo, uptime, kernel, hostname, os, df, cmdline, pstatus, fds] = parts.map((p) => (p || '').trim());
    const mem = Object.fromEntries(meminfo.split('\n').map((l) => { const m = l.match(/^(\w+):\s+(\d+)/); return m ? [m[1], Number(m[2]) * 1024] : null; }).filter(Boolean));
    const dfp = df.split(/\s+/);
    const host = {
      label: s.host.label, hostname, os: os || null, kernel, cpuModel: model || null, cores: Number(nproc) || null,
      load: loadavg.split(' ').slice(0, 3).map(Number), uptimeSec: Number(uptime) || null,
      memTotal: mem.MemTotal ?? null, memAvailable: mem.MemAvailable ?? null, swapTotal: mem.SwapTotal ?? null, swapFree: mem.SwapFree ?? null,
      disk: { total: Number(dfp[1]) || null, used: Number(dfp[2]) || null, free: Number(dfp[3]) || null, mount: dfp[5] || null },
    };
    let jvm = null;
    if (pid && cmdline) {
      const args = cmdline.split('\n').filter(Boolean);
      jvm = parseJvmArgs(args);
      const ps = Object.fromEntries(pstatus.split('\n').map((l) => { const m = l.match(/^(\w+):\s+(\d+)/); return m ? [m[1], Number(m[2])] : null; }).filter(Boolean));
      jvm.threads = ps.Threads ?? null; jvm.rssPeak = ps.VmHWM ? ps.VmHWM * 1024 : null; jvm.openFiles = Number(fds) || null; jvm.pid = pid;
      jvm.since = s.status.service.since;
      const exe = args[0];
      if (!javaVersions.has(exe)) javaVersions.set(exe, s.host.run(`${q(exe)} -version 2>&1 | head -n 3`, { timeout: 15000 }).then((r) => r.stdout.toString().trim()).catch(() => ''));
      const ver = await javaVersions.get(exe);
      jvm.javaVersionText = ver || null;
      jvm.javaVersion = ver.match(/version "([^"]+)"/)?.[1] || null;
      jvm.vendor = ver.split('\n')[1]?.replace(/\s*\(build.*$/, '').trim() || null;
    }
    return { host, jvm };
  });

  // ---------- overview: health checklist + why it stopped ----------
  app.get('/api/servers/:sid/overview', async ({ params }) => {
    const s = server(params);
    await s.reloadProperties().catch(() => {});
    const p = s.props; const st = s.status;
    const checks = [];
    const add = (id, level, title, text, action) => checks.push({ id, level, title, text, action });
    const local = (v) => !v || /^(localhost|127\.|::1$|0\.0\.0\.0$)/.test(v);
    const isPublic = !!s.cfg.address || !local(p['server-ip']);
    if (p['enable-rcon'] !== 'true') add('rcon', 'warn', 'RCON is off', 'The dashboard needs RCON for command replies, TPS and the entity census.', { label: 'Turn on', page: 'settings/connections' });
    else if (s.running && st.online && !st.channels.rcon && !s.rcon) add('rcon-down', 'warn', 'RCON is not connected', 'It is enabled but the dashboard cannot log in. A restart usually fixes it.', { label: 'Check', page: 'settings/connections' });
    if (p['management-server-enabled'] !== 'true') add('mgmt', 'warn', 'Management API is off', 'It gives live join/leave events and instant player lists.', { label: 'Turn on', page: 'settings/connections' });
    if (isPublic && p['white-list'] !== 'true') add('whitelist', 'warn', 'Whitelist is off', 'Anyone who knows the address can join this public server.', { label: 'Set up access', page: 'access' });
    if (isPublic && p['online-mode'] === 'false') add('offline-mode', 'bad', 'Online mode is off', 'Players aren’t verified with Mojang, so anyone can join under any name (including yours).', { label: 'Review', page: 'settings' });
    try {
      const list = ctx.services.backups ? await ctx.services.backups.list(s) : null;
      const n = list ? list.length : Number((await s.host.sh(`ls -1 ${q(s.backupDir)} 2>/dev/null | wc -l`)).trim());
      const newest = list?.reduce((m, b) => Math.max(m, b.created || 0), 0) || null;
      if (!n) add('backups', 'warn', 'No backups yet', 'One bad crash or grief and the world is gone. Make the first backup now.', { label: 'Back up', page: 'backups?new=1' });
      else if (newest && Date.now() - newest > 7 * 86400e3) add('backups-old', 'info', 'Last backup is over a week old', `The newest one is from ${new Date(newest).toLocaleDateString()}.`, { label: 'Backups', page: 'backups' });
    } catch { /* backup folder unreadable: the backups page explains */ }
    const disk = st && last.get(s.id)?.disk || db.prepare('SELECT world, free, total FROM metrics_disk WHERE server = ? ORDER BY ts DESC LIMIT 1').get(s.id);
    if (disk?.free != null && disk.total && disk.free / disk.total < 0.08) add('disk', 'bad', 'Disk almost full', `Only ${(disk.free / 1073741824).toFixed(1)} GB left on the server’s disk. Saves and backups can fail.`, { label: 'Files', page: 'files' });
    if (st.rssMB && st.heapMaxMB && st.rssMB > st.heapMaxMB * 1.6) add('memory', 'info', 'Memory use is high', 'The Java process uses much more than its heap limit; that is normal with many mods, but watch the host’s free RAM.', { label: 'Performance', page: 'performance' });
    let crash = null;
    if (!s.running && s.unit) crash = await lastExit(s).catch(() => null);
    return { checks, crash, public: isPublic };
  });

  // Why the server isn't running: systemd's result, the newest crash report and the last errors in the log.
  async function lastExit(s) {
    const sep = '@@SP@@';
    const out = await s.host.sh([
      `systemctl ${s.scope} show -p Result,ExecMainStatus,ExecMainExitTimestamp,ActiveState ${q(s.unit)}`,
      `cd ${q(s.dir)} && f=$(ls -1t crash-reports/*.txt 2>/dev/null | head -n 1) && [ -n "$f" ] && echo "$f" && stat -c %Y "$f" && head -n 40 "$f"`,
      `stat -c %Y ${q(s.resolve('logs/latest.log'))}`,
      `tail -n 400 ${q(s.resolve('logs/latest.log'))} 2>/dev/null | grep -E '/(ERROR|FATAL)\]|Exception|Stopping server|Stopping the server|Done \(' | tail -n 8`,
    ].map((c) => `{ ${c}; } 2>/dev/null; echo ${sep}`).join('\n'), { timeout: 15000 });
    const [sd, crashTxt, logMtime, logTail] = out.split(`${sep}\n`).map((x) => (x || '').trim());
    const kv = Object.fromEntries(sd.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    const result = { state: kv.ActiveState, result: kv.Result, status: Number(kv.ExecMainStatus) || 0, exitedAt: kv.ExecMainExitTimestamp ? Date.parse(kv.ExecMainExitTimestamp.replace(/^\w+ /, '').replace(/ (\w+)$/, '')) || null : null, report: null, lines: [] };
    if (!result.exitedAt && Number(logMtime)) result.exitedAt = Number(logMtime) * 1000; // unit already unloaded: the log's last write
    if (crashTxt) {
      const [file, mtime, ...rest] = crashTxt.split('\n');
      const at = Number(mtime) * 1000;
      if (!result.exitedAt || Math.abs(at - result.exitedAt) < 30 * 60e3 || result.result !== 'success') {
        const desc = rest.find((l) => l.startsWith('Description:'))?.slice(12).trim();
        const exc = rest.find((l, i) => i > 0 && /^[\w.$]+(Exception|Error)\b/.test(l.trim()));
        result.report = { file, at, description: desc || null, exception: exc?.trim() || null };
      }
    }
    const lines = logTail.split('\n').filter(Boolean);
    const lastStop = lines.findLastIndex((l) => /Stopping (the )?server/.test(l));
    result.cleanStop = result.result === 'success' && lastStop >= 0;
    result.lines = lines.filter((l) => /ERROR|FATAL|Exception/.test(l)).slice(-4).map((l) => l.replace(/^\[[^\]]*\] \[[^\]]*\]: /, ''));
    result.crashed = result.result && result.result !== 'success' || kv.ActiveState === 'failed';
    return result;
  }

  // ---------- spark ----------
  async function sparkJar(s) {
    const out = await s.host.sh(`ls -1 ${q(s.resolve('mods'))} ${q(s.resolve('plugins'))} 2>/dev/null`).catch(() => '');
    return out.split('\n').find((f) => /^spark.*\.jar$/i.test(f.trim()))?.trim() || null;
  }
  app.get('/api/servers/:sid/perf/spark', async ({ params }) => {
    const s = server(params);
    const jar = await sparkJar(s);
    const p = sparkRuns.get(s.id);
    return { installed: !!jar, file: jar, profiler: p && Date.now() < p.until + 60000 ? p : null };
  });

  const sparkRuns = new Map(); // sid → { started, until, url }
  // Runs a spark command and returns what it printed (RCON reply plus spark lines that show up in the log).
  app.post('/api/servers/:sid/perf/spark', async ({ params, body }) => {
    const s = server(params);
    if (!s.running) throw new HttpError(409, 'the server is not running');
    if (!(await sparkJar(s))) throw new HttpError(409, 'spark is not installed');
    const action = String(body.action || '');
    const cmds = { health: 'spark health', tps: 'spark tps', gc: 'spark gc', profiler: 'spark profiler start --timeout 30', 'profiler-stop': 'spark profiler stop', 'profiler-cancel': 'spark profiler cancel' };
    if (!cmds[action]) throw new HttpError(400, 'unknown spark action');
    const fromLog = [];
    const onLog = (l) => { if (/spark|https:\/\/spark\.lucko\.me/i.test(l.raw) || /\[⚡\]/.test(l.msg)) fromLog.push(l.msg); };
    s.on('log', onLog);
    try {
      const r = await s.command(cmds[action], { source: 'performance' });
      await new Promise((res) => setTimeout(res, r.reply ? 600 : 2500));
      db.audit(s.id, `perf:spark-${action}`);
      const text = [r.reply, ...fromLog].filter(Boolean).join('\n').trim();
      if (action === 'profiler') {
        const run = { started: Date.now(), until: Date.now() + 30000, url: null };
        sparkRuns.set(s.id, run);
        watchSparkUrl(s, run, 120000);
      }
      const url = text.match(/https:\/\/spark\.lucko\.me\/[A-Za-z0-9]+/)?.[0] || null;
      return { action, text, url };
    } finally { s.off('log', onLog); }
  });

  // The profiler uploads after its timeout; its link lands in the log (and in chat for ops). Push it to the page.
  function watchSparkUrl(s, run, ms) {
    const onLog = (l) => {
      const url = l.raw.match(/https:\/\/spark\.lucko\.me\/[A-Za-z0-9]+/)?.[0];
      if (!url) return;
      run.url = url; done();
      s.emit('push', { type: 'spark-profile', data: { url, at: Date.now() } });
    };
    const timer = setTimeout(() => done(), ms);
    const done = () => { clearTimeout(timer); s.off('log', onLog); };
    s.on('log', onLog);
  }
}

// ---------- helpers (exported for tests) ----------

export function parseJvmArgs(args) {
  const jvmArgs = []; let i = 1;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === '-jar' || a === '-cp' || a === '-classpath' || a === '--class-path') { i++; break; }
    if (!a.startsWith('-')) break;
    jvmArgs.push(a);
  }
  const mem = (flag) => { const a = jvmArgs.findLast((x) => x.startsWith(flag)); return a ? toMB(a.slice(flag.length)) : null; };
  const gcFlag = jvmArgs.find((a) => /^-XX:\+Use\w*GC$/.test(a));
  return {
    java: args[0] || null,
    xmx: mem('-Xmx'), xms: mem('-Xms'),
    gc: gcFlag ? gcFlag.replace(/^-XX:\+Use|GC$/g, '') : null,
    flags: jvmArgs.filter((a) => /^-XX:/.test(a)),
    properties: jvmArgs.filter((a) => /^-D/.test(a)),
    other: jvmArgs.filter((a) => !/^-XX:|^-D|^-Xm[xs]/.test(a)),
    main: args[i] || null,
    appArgs: args.slice(i + 1),
    aikar: jvmArgs.includes('-Daikars.new.flags=true'),
  };
}
// "No force loaded chunks were found…" / "A force loaded chunk was found…" / "12 force loaded chunks were found…"
export function forcedCount(txt) {
  if (!txt) return null;
  if (/^No force loaded chunks/i.test(txt)) return 0;
  if (/^A force loaded chunk/i.test(txt)) return 1;
  const m = txt.match(/^(\d+) force loaded chunks/i);
  return m ? Number(m[1]) : null;
}
export function toMB(v) {
  const m = String(v).match(/^(\d+(?:\.\d+)?)([kKmMgGtT]?)$/);
  if (!m) return null;
  return Math.round(Number(m[1]) * ({ t: 1024 * 1024, g: 1024, m: 1, k: 1 / 1024, '': 1 / 1048576 })[m[2].toLowerCase()]);
}
function thin(rows, max) {
  if (rows.length <= max) return rows;
  const k = Math.ceil(rows.length / max);
  return rows.filter((_, i) => i % k === 0 || i === rows.length - 1);
}
