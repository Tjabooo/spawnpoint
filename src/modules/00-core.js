// Core API: login, server list/status, live events (SSE), log backlog, console commands, power, raw management RPC.
import { HttpError, sse } from '../http.js';

export default function core({ app, servers, server, db, config }) {
  app.get('/api/me', ({ req }) => ({ authRequired: !!config.password, authed: app.authed(req), version: '0.1.0' }), { public: true });
  app.post('/api/login', ({ body, res }) => app.login(body.password, res), { public: true });
  app.post('/api/logout', ({ res }) => { res.setHeader('Set-Cookie', 'spawnpoint=; Path=/; Max-Age=0'); return { ok: true }; }, { public: true });

  app.get('/api/servers', () => [...servers.values()].map((s) => s.snapshot()));
  app.get('/api/servers/:sid/status', ({ params }) => server(params).snapshot());

  // One SSE stream per browser tab and server. Events:
  //   status (snapshot, throttled), log (parsed line), console (cmd/reply/system), notification (management API),
  //   tick, plus anything a module emits as server.emit('push', { type, data }).
  app.get('/api/servers/:sid/events', (ctx) => {
    const s = server(ctx.params);
    const ch = sse(ctx);
    ch.send('status', s.snapshot());
    let pending = null;
    const status = () => { if (pending) return; pending = setTimeout(() => { pending = null; ch.send('status', s.snapshot()); }, 250); };
    const handlers = {
      status, log: (l) => ch.send('log', l), console: (c) => ch.send('console', c),
      notification: (n) => ch.send('notification', n), tick: (t) => ch.send('tick', t),
      push: ({ type, data }) => ch.send(type, data),
    };
    for (const [ev, fn] of Object.entries(handlers)) s.on(ev, fn);
    ch.onClose(() => { clearTimeout(pending); for (const [ev, fn] of Object.entries(handlers)) s.off(ev, fn); });
  });

  app.get('/api/servers/:sid/log', ({ params, query }) => {
    const s = server(params);
    return { lines: s.tail ? s.tail.since(Number(query.since) || 0, Math.min(Number(query.limit) || 1000, 3000)) : [], seq: s.tail?.seq || 0 };
  });

  app.post('/api/servers/:sid/command', async ({ params, body }) => {
    const s = server(params);
    const r = await s.command(body.command, { source: 'console' });
    db.audit(s.id, 'command', body.command);
    return r;
  });

  app.post('/api/servers/:sid/power', async ({ params, body }) => {
    const s = server(params);
    if (s.busy && body.action !== 'kill') throw new HttpError(409, `busy: ${s.busy}`);
    const r = await s.power(body.action);
    db.audit(s.id, `power:${body.action}`);
    return r;
  });

  app.post('/api/servers/:sid/power/schedule', ({ params, body }) => {
    const s = server(params);
    const r = s.scheduleRestart(body);
    db.audit(s.id, `restart:${body.mode}`, body.seconds ? String(body.seconds) : null);
    return r;
  });

  // Raw management API passthrough (minecraft:* only), for features that map 1:1 onto it.
  app.post('/api/servers/:sid/rpc', async ({ params, body }) => {
    const s = server(params);
    const method = String(body.method || '');
    if (!/^(minecraft:)?[a-z_]+(\/[a-z_]+)*$/.test(method) || method.includes('notification')) throw new HttpError(400, 'bad method');
    const result = await s.rpc(method, body.params);
    if (/\/(set|add|remove|clear|kick|save|stop|update|system_message)$/.test(method)) db.audit(s.id, `rpc:${method}`, body.params);
    return { result };
  });

  app.get('/api/servers/:sid/audit', ({ params, query }) => {
    const s = server(params);
    return db.prepare('SELECT ts, action, detail FROM audit WHERE server = ? ORDER BY ts DESC LIMIT ?').all(s.id, Math.min(Number(query.limit) || 200, 1000));
  });
}
