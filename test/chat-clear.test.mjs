// Clear chat history: deletes only chat kinds, honours the range, and the same log lines are never read back in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import activity from '../src/modules/20-activity.js';
import { openDb } from '../src/db.js';

function fakeCtx() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-chat-'));
  const db = openDb(path.join(dir, 'test.db'));
  const routes = {};
  const reg = (m) => (p, h) => { routes[`${m} ${p}`] = h; };
  const app = { get: reg('GET'), post: reg('POST'), put: reg('PUT'), delete: reg('DELETE') };
  const s = Object.assign(new EventEmitter(), {
    id: 't', dir: null, status: { service: { state: 'active' }, players: [] },
    readJson: async (_, fb) => fb,
  });
  const ctx = { app, db, servers: new Map([['t', s]]), server: () => s, services: {}, dataDir: dir };
  return { ctx, db, routes, s, cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('clear chat history keeps other events and blocks re-import', () => {
  const { ctx, db, routes, s, cleanup } = fakeCtx();
  try {
    activity(ctx);
    const add = ctx.services.activity.add;
    const now = Date.now(); const day = 86400e3;
    add(s, { kind: 'chat', player: 'Steve', text: 'old hi', ts: now - 10 * day });
    add(s, { kind: 'say', text: 'old say', ts: now - 9 * day });
    add(s, { kind: 'chat', player: 'Alex', text: 'new hi', ts: now - 60e3 });
    add(s, { kind: 'join', player: 'Steve', ts: now - 10 * day });
    add(s, { kind: 'death', player: 'Steve', text: 'Steve fell', ts: now - 10 * day });
    const pushes = []; s.on('push', (p) => pushes.push(p));
    const p = { params: { sid: 't' } };

    const week = routes['GET /api/servers/:sid/chat/history']({ ...p, query: { olderThan: String(7 * day) } });
    assert.equal(week.count, 2); assert.equal(week.total, 3);
    assert.equal(routes['DELETE /api/servers/:sid/chat/history']({ ...p, query: { olderThan: String(7 * day) } }).deleted, 2);
    assert.equal(pushes.at(-1).type, 'chat-cleared');
    const kinds = () => db.prepare('SELECT kind FROM activity_events ORDER BY ts').all().map((r) => r.kind);
    assert.deepEqual(kinds().sort(), ['chat', 'death', 'join']);

    // a rescan of the logs would bring the old line back: it must stay gone, newer lines still come in
    assert.equal(add(s, { kind: 'chat', player: 'Steve', text: 'old hi', ts: now - 10 * day }), null);
    assert.ok(add(s, { kind: 'chat', player: 'Alex', text: 'later', ts: now - 30e3 }));

    assert.equal(routes['DELETE /api/servers/:sid/chat/history']({ ...p, query: {} }).deleted, 2);
    assert.deepEqual(kinds().sort(), ['death', 'join']);
    assert.equal(add(s, { kind: 'chat', player: 'Alex', text: 'new hi', ts: now - 60e3 }), null);
    assert.ok(add(s, { kind: 'chat', player: 'Alex', text: 'after clear', ts: Date.now() + 1000 }));
    assert.ok(add(s, { kind: 'join', player: 'Alex', ts: now - 20 * day }), 'non-chat events are never blocked');
    assert.throws(() => routes['GET /api/servers/:sid/chat/history']({ ...p, query: { olderThan: '-5' } }), /positive/);
  } finally { cleanup(); }
});
