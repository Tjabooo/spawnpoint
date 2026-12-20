// spawnpoint: web dashboard for Minecraft servers. Wires config, servers, database, HTTP and feature modules.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { App, HttpError } from './http.js';
import { McServer } from './server.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export async function start() {
  const config = loadConfig();
  const db = openDb(path.join(config.dataDir, 'spawnpoint.db'));
  const app = new App({ webRoot: path.join(root, 'web'), password: config.password, secret: db.getKv('_', 'secret') || (() => {
    const s = (globalThis.crypto.randomUUID() + globalThis.crypto.randomUUID()).replace(/-/g, ''); db.setKv('_', 'secret', s); return s; })() });

  const servers = new Map();
  for (const sc of config.servers) servers.set(sc.id, new McServer(sc, { db }));
  await Promise.all([...servers.values()].map((s) => s.init().catch((e) => { s.status.error = e.message; console.error(`[${s.id}] init failed:`, e.message); })));

  const ctx = {
    config, db, app, servers, root, dataDir: config.dataDir,
    // Cross-module services, e.g. services.backups.create(server, opts). Look them up at call time (load order).
    services: {},
    // Resolve :sid route param to a server or 404.
    server(params) { const s = servers.get(params.sid); if (!s) throw new HttpError(404, `unknown server ${params.sid}`); return s; },
  };

  const dir = path.join(root, 'src/modules');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort()) {
    const mod = await import(pathToFileURL(path.join(dir, f)));
    try { await mod.default?.(ctx); } catch (e) { console.error(`module ${f} failed to load:`, e); }
  }

  await app.listen(config.listen.port, config.listen.host);
  console.log(`spawnpoint on http://${config.listen.host}:${config.listen.port} (${servers.size} server${servers.size === 1 ? '' : 's'})`);
  const shutdown = () => { for (const s of servers.values()) s.close(); process.exit(0); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
  return ctx;
}
