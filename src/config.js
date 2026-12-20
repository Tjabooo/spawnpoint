// Config: $SPAWNPOINT_CONFIG or ~/.config/spawnpoint/config.json (see config.example.json).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const configPath = () => process.env.SPAWNPOINT_CONFIG || path.join(os.homedir(), '.config/spawnpoint/config.json');
const expandLocal = (p) => (p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

export function loadConfig(file = configPath()) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw new Error(`cannot read config ${file}: ${e.message} (copy config.example.json there)`); }
  const cfg = {
    listen: { host: '127.0.0.1', port: 8565, ...(raw.listen || {}) },
    password: raw.password || process.env.SPAWNPOINT_PASSWORD || null,
    dataDir: expandLocal(raw.dataDir || '~/.local/share/spawnpoint'),
    notify: raw.notify ?? {},
    servers: (raw.servers || []).map((s, i) => ({ id: s.id || `server${i + 1}`, host: { type: 'local' }, ...s })),
    file,
  };
  if (process.env.SPAWNPOINT_PORT) cfg.listen.port = Number(process.env.SPAWNPOINT_PORT);
  if (process.env.SPAWNPOINT_DATA) cfg.dataDir = expandLocal(process.env.SPAWNPOINT_DATA);
  if (!cfg.servers.length) throw new Error(`no servers in ${file}`);
  const ids = new Set();
  for (const s of cfg.servers) {
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(s.id)) throw new Error(`bad server id "${s.id}" (letters, digits, - and _)`);
    if (ids.has(s.id)) throw new Error(`duplicate server id ${s.id}`);
    if (!s.dir) throw new Error(`server ${s.id}: "dir" (the server folder) is required`);
    ids.add(s.id);
  }
  return cfg;
}
