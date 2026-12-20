// Metrics: JVM arg parsing, reply parsers, and the sqlite pipeline (raw samples → 5-minute buckets → range queries).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import metrics, { parseJvmArgs, toMB, forcedCount, LAG_RE } from '../src/modules/11-metrics.js';
import { openDb } from '../src/db.js';

test('parseJvmArgs', () => {
  const j = parseJvmArgs(['/opt/jdk/bin/java', '-Xms1G', '-Xmx12G', '-XX:+UseG1GC', '-XX:MaxGCPauseMillis=200', '-Daikars.new.flags=true', '-jar', 'fabric-server-launch.jar', 'nogui']);
  assert.equal(j.java, '/opt/jdk/bin/java');
  assert.equal(j.xms, 1024); assert.equal(j.xmx, 12288);
  assert.equal(j.gc, 'G1'); assert.equal(j.aikar, true);
  assert.deepEqual(j.flags, ['-XX:+UseG1GC', '-XX:MaxGCPauseMillis=200']);
  assert.equal(j.main, 'fabric-server-launch.jar'); assert.deepEqual(j.appArgs, ['nogui']);
  assert.equal(parseJvmArgs(['java', '-Xmx2048m', '-XX:+UseZGC', '-cp', 'a.jar', 'Main']).gc, 'Z');
});

test('toMB, forcedCount, lag line', () => {
  assert.equal(toMB('2G'), 2048); assert.equal(toMB('512m'), 512); assert.equal(toMB('1048576k'), 1024); assert.equal(toMB('x'), null);
  assert.equal(forcedCount('No force loaded chunks were found in minecraft:the_nether'), 0);
  assert.equal(forcedCount('A force loaded chunk was found in minecraft:overworld at: [0, 0]'), 1);
  assert.equal(forcedCount('9 force loaded chunks were found in minecraft:overworld at: [0, 0], [1, 0]'), 9);
  assert.equal(forcedCount(null), null);
  const m = LAG_RE.exec("Can't keep up! Is the server overloaded? Running 2345ms or 46 ticks behind");
  assert.deepEqual([m[1], m[2]], ['2345', '46']);
});

function fakeCtx() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-metrics-'));
  const db = openDb(path.join(dir, 'test.db'));
  const routes = {};
  const app = { get: (p, h) => { routes[`GET ${p}`] = h; }, post: (p, h) => { routes[`POST ${p}`] = h; }, delete: (p, h) => { routes[`DELETE ${p}`] = h; } };
  const s = Object.assign(new EventEmitter(), {
    id: 't', props: {}, dir: '/srv/mc', cfg: {}, unit: null,
    status: { service: { state: 'inactive' }, players: [], channels: {} },
    get running() { return false; },
    host: { sh: async () => '', run: async () => ({ code: 0, stdout: Buffer.from(''), stderr: '' }), label: 'test' },
  });
  const ctx = { app, db, servers: new Map([['t', s]]), server: () => s, services: {}, dataDir: dir };
  return { ctx, db, routes, s, cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('samples fold into 5-minute buckets and every range answers', async () => {
  const { ctx, db, routes, s, cleanup } = fakeCtx();
  try {
    metrics(ctx); // creates the tables
    const now = Date.now(); const ins = db.prepare('INSERT INTO metrics_raw (server, ts, tps, mspt, p95, players, cpu, rss, heap) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (let t = now - 3 * 3600e3; t < now; t += 10000) ins.run('t', t, 20, 2, 4, 3, 30, 1500, 4096);
    s.removeAllListeners(); metrics(ctx); // load again: aggregates the finished buckets
    const buckets = db.prepare('SELECT COUNT(*) AS n, MIN(n) AS minN FROM metrics_5m WHERE server = ?').get('t');
    assert.ok(buckets.n >= 35 && buckets.n <= 37, `buckets: ${buckets.n}`);
    const q = (range) => routes['GET /api/servers/:sid/metrics']({ params: { sid: 't' }, query: { range } });
    const h1 = q('1h'); assert.ok(h1.series.t.length >= 355 && h1.series.t.length <= 361, `1h points ${h1.series.t.length}`);
    assert.equal(h1.series.tps[0], 20); assert.equal(h1.series.rss[0], 1500);
    const h24 = q('24h'); assert.equal(h24.step, 240000); assert.ok(h24.series.t.length >= 44 && h24.series.t.length <= 47);
    const d7 = q('7d'); assert.ok(d7.series.t.length >= 6 && d7.series.t.length <= 8, `7d points ${d7.series.t.length}`);
    assert.equal(d7.series.mspt[0], 2); assert.equal(d7.series.playersMax[0], 3);
    assert.throws(() => q('2y'), /range must be/);
    // lag spikes from the log
    s.emit('log', { msg: "Can't keep up! Is the server overloaded? Running 5000ms or 100 ticks behind" });
    const spikes = routes['GET /api/servers/:sid/metrics/spikes']({ params: { sid: 't' }, query: {} });
    assert.equal(spikes.length, 1); assert.equal(spikes[0].ms, 5000); assert.equal(spikes[0].ticks, 100);
  } finally { cleanup(); }
});
