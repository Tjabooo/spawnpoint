// Settings: server.properties with a schema (live apply through the management API where possible), MOTD,
// server icon, JVM memory from the start script, RCON/management "full control" setup, and the systemd service.
import crypto from 'node:crypto';
import { q } from '../host.js';
import { HttpError } from '../http.js';
import { GROUPS, BY_KEY, validate, rpcValue, publicSchema } from '../propschema.js';
import { listening as hostListening, firewall as hostFirewall } from '../hostinfo.js';

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const randomToken = (n) => { const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'; const b = crypto.randomBytes(n); return [...b].map((x) => abc[x % abc.length]).join(''); };

export default function settings(ctx) {
  const { app, db, servers } = ctx;

  // ---------- pending file-only changes ----------
  // A live serversettings/*/set makes Minecraft rewrite server.properties from its in-memory settings, which silently
  // reverts any edit waiting for a restart. Keep those edits here and put them back whenever the file loses them.
  const pending = new Map(); // sid → { key: value }
  const getPending = (s) => { if (!pending.has(s.id)) pending.set(s.id, db.getKv(s.id, 'settings:pending', {}) || {}); return pending.get(s.id); };
  const savePending = (s, p) => { pending.set(s.id, p); db.setKv(s.id, 'settings:pending', p); };
  const reapplying = new Set();
  async function reapply(s) {
    const p = getPending(s);
    if (!Object.keys(p).length || reapplying.has(s.id)) return;
    reapplying.add(s.id);
    try {
      await s.reloadProperties();
      const missing = Object.fromEntries(Object.entries(p).filter(([k, v]) => (s.props[k] ?? null) !== v));
      if (Object.keys(missing).length) await s.setProperties(missing);
    } catch (e) { console.warn(`[${s.id}] settings: re-applying pending changes failed: ${e.message}`); }
    finally { reapplying.delete(s.id); }
  }
  const timers = new Map();
  const soon = (s, ms = 1500) => { clearTimeout(timers.get(s.id)); timers.set(s.id, setTimeout(() => reapply(s), ms)); };
  for (const s of servers.values()) {
    s.on('log', (l) => { if (/RPC Connection #\d+: Update|Whitelist is now turned|Set the difficulty|default game mode is now/i.test(l.msg)) soon(s); });
    // what the running server loaded at its start: a change back to that value needs no restart
    s.on('service', ({ to }) => { if (to === 'active') { savePending(s, {}); db.setKv(s.id, 'settings:boot', s.props); } });
    if (!db.getKv(s.id, 'settings:boot')) db.setKv(s.id, 'settings:boot', s.props);
    // edits waiting for a restart belong to the old profile's server.properties, never re-apply them to the new one
    s.on('profile', () => { clearTimeout(timers.get(s.id)); savePending(s, {}); s.needsRestart('props', null); });
    setInterval(() => { if (s.running && Object.keys(getPending(s)).length) reapply(s); }, 30000).unref();
  }

  function restartNotice(s) {
    const keys = Object.keys(getPending(s)).filter((k) => BY_KEY.get(k)?.effect !== 'newWorld');
    if (!keys.length || !s.running) { s.needsRestart('props', null); return; }
    const names = keys.map((k) => BY_KEY.get(k)?.label || k);
    s.needsRestart('props', names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3} more` : names.join(', '));
  }

  // Apply changes: live through the management API where possible, then write the file (always last, because a live
  // set rewrites the file). Returns which keys went live, which wait for a restart and which only affect new worlds.
  async function applyChanges(s, raw, { source = 'settings' } = {}) {
    if (!raw || typeof raw !== 'object') throw new HttpError(400, 'no changes');
    await s.reloadProperties();
    const changes = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!KEY_RE.test(key)) throw new HttpError(400, `invalid setting name "${key}"`);
      if (value === null && BY_KEY.has(key)) throw new HttpError(400, `${BY_KEY.get(key).label} can't be removed; reset it to the default instead`);
      let v;
      try { v = validate(key, value); } catch (e) { throw new HttpError(400, e.message); }
      if ((s.props[key] ?? null) !== v) changes[key] = v;
    }
    const out = { live: [], restart: [], newWorld: [], failed: [] };
    if (!Object.keys(changes).length) return { ...out, values: s.props };
    const canLive = s.running && s.mgmt?.connected;
    for (const [key, v] of Object.entries(changes)) {
      const sc = BY_KEY.get(key);
      if (sc?.effect === 'live' && sc.rpc && canLive) {
        try { await s.rpc(`serversettings/${sc.rpc}/set`, [rpcValue(sc, v)]); out.live.push(key); continue; }
        catch (e) { out.failed.push({ key, error: e.message }); }
      }
      if (sc?.effect === 'newWorld') out.newWorld.push(key); else out.restart.push(key);
    }
    // a live set just rewrote the file from the server's memory: write our changes plus anything still waiting for a restart
    await s.setProperties(s.running ? { ...getPending(s), ...changes } : changes);
    if (s.running) {
      const p = { ...getPending(s) };
      const boot = db.getKv(s.id, 'settings:boot', {}) || {};
      for (const k of [...out.restart, ...out.newWorld]) { if (boot[k] === changes[k]) delete p[k]; else p[k] = changes[k]; }
      for (const k of out.live) delete p[k];
      savePending(s, p);
    }
    restartNotice(s);
    db.audit(s.id, `${source}:save`, Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, BY_KEY.get(k)?.type === 'secret' ? '(hidden)' : v])));
    if (!s.running) out.restart = []; // nothing to restart: the next start reads the file
    return { ...out, values: s.props, pending: getPending(s) };
  }
  ctx.services.settings = { apply: (s, changes) => applyChanges(s, changes, { source: 'settings' }) };

  // ---------- server.properties ----------
  const iconPath = (s) => s.resolve('server-icon.png');
  app.get('/api/servers/:sid/settings', async ({ params }) => {
    const s = ctx.server(params);
    await s.reloadProperties().catch((e) => { throw new HttpError(500, `can't read server.properties: ${e.message}`); });
    const hasIcon = await s.host.exists(iconPath(s)).catch(() => false);
    return { groups: GROUPS, schema: publicSchema(), values: s.props, hasIcon, pending: s.running ? getPending(s) : {}, running: s.running, live: !!(s.running && s.mgmt?.connected) };
  });

  app.put('/api/servers/:sid/settings', async ({ params, body }) => applyChanges(ctx.server(params), body.changes));

  app.get('/api/servers/:sid/settings/motd', async ({ params }) => { const s = ctx.server(params); await s.reloadProperties(); return { motd: s.props.motd ?? '' }; });
  app.put('/api/servers/:sid/settings/motd', async ({ params, body }) => applyChanges(ctx.server(params), { motd: String(body.motd ?? '') }));

  // ---------- server icon ----------
  app.get('/api/servers/:sid/settings/icon', async ({ params, res }) => {
    const s = ctx.server(params);
    const buf = await s.host.readFile(iconPath(s)).catch(() => null);
    if (!buf) throw new HttpError(404, 'no server icon');
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': buf.length });
    res.end(buf);
  });
  app.put('/api/servers/:sid/settings/icon', async ({ params, req }) => {
    const s = ctx.server(params);
    const buf = await readBody(req, 512 * 1024);
    const dim = pngSize(buf);
    if (!dim) throw new HttpError(400, 'that is not a PNG image');
    if (dim.width !== 64 || dim.height !== 64) throw new HttpError(400, `the icon must be 64×64 pixels (this one is ${dim.width}×${dim.height})`);
    const p = iconPath(s);
    await s.host.run(`[ -f ${q(p)} ] && cp -f -- ${q(p)} ${q(p + '.bak')}`);
    await s.host.writeFile(p, buf);
    if (s.running) s.needsRestart('icon', 'Server icon');
    db.audit(s.id, 'settings:icon', `${buf.length} bytes`);
    return { ok: true, size: buf.length };
  }, { raw: true });
  app.delete('/api/servers/:sid/settings/icon', async ({ params }) => {
    const s = ctx.server(params); const p = iconPath(s);
    await s.host.sh(`[ ! -e ${q(p)} ] || mv -f -- ${q(p)} ${q(p + '.bak')}`);
    if (s.running) s.needsRestart('icon', 'Server icon removed');
    db.audit(s.id, 'settings:icon-remove');
    return { ok: true };
  });

  // ---------- Java & memory ----------
  app.get('/api/servers/:sid/settings/java', async ({ params }) => {
    const s = ctx.server(params);
    const javaPath = await s.javaPath();
    const [script, mem, ver, cmdline] = await Promise.all([
      s.startScript ? s.host.readFile(s.startScript).then((b) => b.toString('utf8')).catch(() => null) : null,
      s.host.sh("free -b | awk '/^Mem:/ {print $2, $7}'; nproc 2>/dev/null").catch(() => ''),
      s.host.run(`${q(javaPath)} -version 2>&1`, { timeout: 15000 }).then((r) => r.stdout.toString('utf8')).catch(() => ''),
      s.status.service.pid ? s.host.sh(`tr '\\0' '\\n' < /proc/${s.status.service.pid}/cmdline`).catch(() => '') : '',
    ]);
    const [memLine, cpuLine] = mem.trim().split('\n');
    const [total, available] = (memLine || '').split(/\s+/).map(Number);
    const vm = ver.match(/version "([^"]+)"/);
    const parsed = script != null ? parseJvm(script) : null;
    const running = cmdline ? parseArgs(cmdline.split('\n').filter(Boolean)) : null;
    return {
      startScript: s.startScript, script, scriptError: s.startScript && script == null ? 'the start script could not be read' : null,
      memory: parsed?.memory || null, flags: parsed?.flags || [], jar: parsed?.jar || null,
      running: running && { memory: running.memory, flags: running.flags },
      host: { totalBytes: total || null, availableBytes: available || null, cpus: Number(cpuLine) || null },
      java: { path: javaPath, version: vm?.[1] || null, major: vm ? javaMajor(vm[1]) : null, raw: ver.split('\n').slice(0, 3).join('\n').trim() || null },
      heapMaxMB: s.status.heapMaxMB, rssMB: s.status.rssMB,
    };
  });

  app.put('/api/servers/:sid/settings/java/memory', async ({ params, body }) => {
    const s = ctx.server(params);
    if (!s.startScript) throw new HttpError(409, 'no start script is configured for this server (startScript in the config)');
    const xmx = Math.round(Number(body.xmxMB)); const xms = body.xmsMB == null ? null : Math.round(Number(body.xmsMB));
    if (!(xmx >= 512)) throw new HttpError(400, 'give the server at least 512 MB');
    if (xms != null && !(xms >= 128 && xms <= xmx)) throw new HttpError(400, 'the starting memory must be between 128 MB and the maximum');
    const total = Number((await s.host.sh("free -b | awk '/^Mem:/ {print $2}'").catch(() => '0')).trim());
    if (total && xmx * 1048576 > total) throw new HttpError(400, `the host only has ${Math.floor(total / 1073741824)} GB of RAM`);
    const text = (await s.host.readFile(s.startScript)).toString('utf8');
    const next = setMemory(text, { xmx, xms });
    if (next === text) return { ok: true, changed: false };
    await s.host.writeFile(s.startScript + '.bak', text);
    await s.host.writeFile(s.startScript, next);
    if (s.running) s.needsRestart('memory', `Memory ${fmtMB(xmx)}`);
    db.audit(s.id, 'settings:memory', { xmx, xms });
    return { ok: true, changed: true, memory: parseJvm(next).memory };
  });

  app.put('/api/servers/:sid/settings/java/script', async ({ params, body }) => {
    const s = ctx.server(params);
    if (!s.startScript) throw new HttpError(409, 'no start script is configured');
    const text = String(body.script ?? '');
    if (!text.trim()) throw new HttpError(400, 'the start script cannot be empty');
    const old = (await s.host.readFile(s.startScript)).toString('utf8');
    if (old === text) return { ok: true, changed: false };
    await s.host.writeFile(s.startScript + '.bak', old);
    await s.host.writeFile(s.startScript, text.endsWith('\n') ? text : text + '\n');
    if (s.running) s.needsRestart('script', 'Start script');
    db.audit(s.id, 'settings:start-script');
    return { ok: true, changed: true };
  });

  // ---------- connections (RCON + management API) ----------
  app.get('/api/servers/:sid/settings/connections', async ({ params }) => {
    const s = ctx.server(params);
    await s.reloadProperties();
    const p = s.props;
    const [listen, fw] = await Promise.all([hostListening(s.host), hostFirewall(s.host)]);
    const rconPort = Number(p['rcon.port'] || 25575); const mPort = Number(p['management-server-port'] || 0);
    const pw = p['rcon.password'] || '';
    return {
      host: { type: s.cfg.host?.type || 'local', label: s.host.label },
      running: s.running,
      rcon: { enabled: p['enable-rcon'] === 'true', port: rconPort, passwordSet: !!pw, strong: pw.length >= 16, bind: p['server-ip'] || null,
        broadcast: p['broadcast-rcon-to-ops'] !== 'false', connected: !!(s.rcon && s.status.channels.rcon), listening: listen[rconPort] || null },
      management: { enabled: p['management-server-enabled'] === 'true', host: p['management-server-host'] || 'localhost', port: mPort,
        tls: p['management-server-tls-enabled'] === 'true', secretSet: !!p['management-server-secret'], connected: !!s.mgmt?.connected, listening: listen[mPort] || null },
      fifo: { configured: !!s.fifo, path: s.fifo },
      firewall: fw,
      pending: Object.keys(getPending(s)).filter((k) => /^(enable-rcon|rcon\.|management-server)/.test(k)),
    };
  });

  app.post('/api/servers/:sid/settings/connections/enable', async ({ params }) => {
    const s = ctx.server(params);
    await s.reloadProperties();
    const p = s.props; const ch = {};
    const used = new Set(Object.keys(await hostListening(s.host)).map(Number));
    for (const k of ['server-port', 'query.port', 'rcon.port', 'management-server-port']) if (Number(p[k]) > 0) used.add(Number(p[k]));
    const pick = (avoid) => { const base = Number(p['server-port'] || 25565); for (let port = base + 1; port < base + 200; port++) if (!used.has(port) && !avoid.has(port)) { used.add(port); return port; } return null; };
    if (p['enable-rcon'] !== 'true') ch['enable-rcon'] = 'true';
    if (!p['rcon.password'] || p['rcon.password'].length < 16) ch['rcon.password'] = randomToken(32);
    if (!(Number(p['rcon.port']) > 0)) ch['rcon.port'] = String(pick(new Set()) || 25575);
    if (p['broadcast-rcon-to-ops'] !== 'false') ch['broadcast-rcon-to-ops'] = 'false';
    if (p['management-server-enabled'] !== 'true') ch['management-server-enabled'] = 'true';
    if (!['localhost', '127.0.0.1', '::1'].includes(p['management-server-host'] || '')) ch['management-server-host'] = 'localhost';
    if (!(Number(p['management-server-port']) > 0) || Number(p['management-server-port']) === Number(p['rcon.port'] || ch['rcon.port'])) ch['management-server-port'] = String(pick(new Set([Number(ch['rcon.port'] || p['rcon.port'])])));
    if (p['management-server-tls-enabled'] !== 'false' && !p['management-server-tls-keystore']) ch['management-server-tls-enabled'] = 'false';
    if (!/^[A-Za-z0-9]{40}$/.test(p['management-server-secret'] || '')) ch['management-server-secret'] = randomToken(40);
    if (!Object.keys(ch).length) return { ok: true, changed: [] };
    await applyChanges(s, ch, { source: 'connections' });
    return { ok: true, changed: Object.keys(ch), restart: s.running };
  });

  // ---------- systemd service ----------
  const sysctl = (s) => `systemctl ${s.scope}`;
  const dropIn = async (s) => {
    const base = s.scope ? (await s.host.sh('printf %s "${XDG_CONFIG_HOME:-$HOME/.config}"')).trim() + '/systemd/user' : '/etc/systemd/system';
    return `${base}/${s.unit}.d/spawnpoint-restart.conf`;
  };
  app.get('/api/servers/:sid/settings/service', async ({ params }) => {
    const s = ctx.server(params);
    if (!s.unit) return { unit: null };
    const out = await s.host.sh(`${sysctl(s)} show -p Restart,RestartUSec,UnitFileState,Description,FragmentPath,DropInPaths,ActiveState,SubState,NRestarts ${q(s.unit)}; echo "enabled=$(${sysctl(s)} is-enabled ${q(s.unit)} 2>/dev/null)"${s.scope ? '; echo "linger=$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)"' : ''}`, { timeout: 10000 });
    const kv = Object.fromEntries(out.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    const di = await dropIn(s).catch(() => null);
    return {
      unit: s.unit, scope: s.scope ? 'user' : 'system', description: kv.Description || null, fragmentPath: kv.FragmentPath || null,
      enabled: kv.enabled || kv.UnitFileState || 'unknown', restart: kv.Restart || 'no', restartSec: kv.RestartUSec || null,
      restarts: Number(kv.NRestarts) || 0, active: kv.ActiveState, sub: kv.SubState,
      linger: s.scope ? kv.linger === 'yes' : null, user: s.scope ? (await s.host.sh('id -un').catch(() => '')).trim() : null,
      ownDropIn: !!(di && kv.DropInPaths?.split(' ').includes(di)),
      canEditRestart: !!s.scope, hostType: s.cfg.host?.type || 'local',
    };
  });
  app.put('/api/servers/:sid/settings/service', async ({ params, body }) => {
    const s = ctx.server(params);
    if (!s.unit) throw new HttpError(409, 'no service unit configured');
    if (body.autostart !== undefined) {
      const r = await s.host.run(`${sysctl(s)} ${body.autostart ? 'enable' : 'disable'} ${q(s.unit)} 2>&1`, { timeout: 20000 });
      const msg = r.stdout.toString().trim();
      if (r.code !== 0) throw new HttpError(409, /no installation config|static/i.test(msg) ? `${s.unit} has no [Install] section, so it can't be set to start on boot (something else starts it)` : msg.split('\n').pop() || 'systemctl failed');
      if (/static|no installation config/i.test(msg)) throw new HttpError(409, `${s.unit} is a static unit: it has no [Install] section, so something else starts it`);
      db.audit(s.id, `service:${body.autostart ? 'enable' : 'disable'}`);
    }
    if (body.restartOnCrash !== undefined) {
      if (!s.scope) throw new HttpError(409, 'system services need root to change; edit the unit with sudo systemctl edit');
      const f = await dropIn(s);
      if (body.restartOnCrash) await s.host.writeFile(f, '# Added by spawnpoint: bring the server back if it crashes.\n[Service]\nRestart=on-failure\nRestartSec=10\n');
      else await s.host.sh(`rm -f -- ${q(f)}`);
      await s.host.sh(`${sysctl(s)} daemon-reload`, { timeout: 20000 });
      db.audit(s.id, `service:restart-on-crash-${body.restartOnCrash ? 'on' : 'off'}`);
    }
    return { ok: true };
  });
}

// ---------- helpers ----------
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (d) => { size += d.length; if (size > limit) { reject(new HttpError(413, 'file too large')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function pngSize(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

const toMB = (n, u) => Math.round(Number(n) * ({ g: 1024, m: 1, k: 1 / 1024, '': 1 / 1048576 })[(u || '').toLowerCase()]);
const fmtMB = (mb) => (mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`);
const javaMajor = (v) => { const m = v.match(/^1\.(\d+)/) || v.match(/^(\d+)/); return m ? Number(m[1]) : null; };

// Split shell words (good enough for start scripts: quotes, escapes, no expansions).
function words(line) {
  const out = []; let cur = ''; let quote = null; let any = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) { if (c === quote) quote = null; else if (c === '\\' && quote === '"' && i + 1 < line.length) cur += line[++i]; else cur += c; continue; }
    if (c === '"' || c === "'") { quote = c; any = true; continue; }
    if (c === '\\' && i + 1 < line.length) { cur += line[++i]; any = true; continue; }
    if (/\s/.test(c)) { if (cur || any) out.push(cur); cur = ''; any = false; continue; }
    if (c === '#' && !cur && !any) break;
    cur += c;
  }
  if (cur || any) out.push(cur);
  return out;
}

function parseArgs(args) {
  const memory = { xmxMB: null, xmsMB: null }; const flags = []; let jar = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let m;
    if ((m = a.match(/^-Xmx(\d+)([kKmMgG]?)$/))) memory.xmxMB = toMB(m[1], m[2]);
    else if ((m = a.match(/^-Xms(\d+)([kKmMgG]?)$/))) memory.xmsMB = toMB(m[1], m[2]);
    else if (a === '-jar') { jar = args[i + 1] || null; break; }
    else if (/^-(XX|D|X|-add|-enable|agent|javaagent|server|verbose)/.test(a) || a.startsWith('-')) flags.push(a);
    else if (a.startsWith('@')) flags.push(a);
  }
  return { memory, flags, jar };
}

// Find the java command line in a start script and pull out memory + flags.
export function parseJvm(script) {
  const lines = script.replace(/\\\n/g, ' ').split('\n');
  for (const line of lines) {
    const w = words(line);
    const i = w.findIndex((x) => /(^|\/)java(\.exe)?$/.test(x) || x === '"$JAVA"' || /^\$\{?JAVA/.test(x));
    if (i >= 0) { const r = parseArgs(w.slice(i + 1)); return { ...r, line: line.trim() }; }
  }
  // no java line: maybe the flags are in variables (JVM_ARGS="-Xmx4G ...")
  const mx = script.match(/-Xmx(\d+)([kKmMgG]?)/); const ms = script.match(/-Xms(\d+)([kKmMgG]?)/);
  return { memory: { xmxMB: mx ? toMB(mx[1], mx[2]) : null, xmsMB: ms ? toMB(ms[1], ms[2]) : null }, flags: [], jar: null, line: null };
}

// Rewrite only the -Xmx/-Xms tokens (insert them after the java executable when missing).
export function setMemory(script, { xmx, xms }) {
  const tok = (mb) => (mb % 1024 === 0 ? `${mb / 1024}G` : `${mb}M`);
  let out = script;
  const hasMx = /-Xmx\d+[kKmMgG]?\b/.test(out); const hasMs = /-Xms\d+[kKmMgG]?\b/.test(out);
  if (hasMx) out = out.replace(/-Xmx\d+[kKmMgG]?\b/g, `-Xmx${tok(xmx)}`);
  if (xms != null && hasMs) out = out.replace(/-Xms\d+[kKmMgG]?\b/g, `-Xms${tok(xms)}`);
  const insert = [!hasMs && xms != null ? `-Xms${tok(xms)}` : null, !hasMx ? `-Xmx${tok(xmx)}` : null].filter(Boolean);
  if (insert.length) {
    const re = /((?:^|\s)(?:exec\s+)?(?:"[^"\n]*\/java"|'[^'\n]*\/java'|\S*\/java|java))(?=\s)/m;
    if (!re.test(out)) throw new HttpError(409, "couldn't find the java command in the start script; add -Xmx there by hand");
    out = out.replace(re, `$1 ${insert.join(' ')}`);
  }
  return out;
}

export { parseArgs, words };
