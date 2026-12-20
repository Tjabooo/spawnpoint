// Access: whitelist (allowlist), operators, player bans and IP bans, plus the whitelist on/enforce switches.
// Uses Minecraft's management API when it's connected (supports op levels and ban expiry), console commands when
// the server runs without it, and edits the JSON files directly while the server is stopped.
import crypto from 'node:crypto';
import { HttpError } from '../http.js';

const NAME = /^[A-Za-z0-9_]{1,16}$/;
const IP = /^(?:\d{1,3}\.){3}\d{1,3}$|^[0-9a-f:]+:[0-9a-f:]*$/i;
const FILES = { allowlist: 'whitelist.json', ops: 'ops.json', bans: 'banned-players.json', ipBans: 'banned-ips.json' };
const SOURCE = 'spawnpoint';

// UUID the server gives a player in offline mode: v3 (MD5) of "OfflinePlayer:<name>".
export function offlineUuid(name) {
  const h = crypto.createHash('md5').update(`OfflinePlayer:${name}`, 'utf8').digest();
  h[6] = (h[6] & 0x0f) | 0x30; h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

// Minecraft's JSON-file date format: "2026-12-20 03:47:34 +0100"
function mcDate(d) {
  const p = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset(); const sign = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${sign}${p(Math.floor(Math.abs(off) / 60))}${p(Math.abs(off) % 60)}`;
}
// Any of "forever", "2026-12-20 03:47:34 +0100", ISO → epoch ms (null = never expires)
export function parseMcDate(s) {
  if (!s || s === 'forever') return null;
  const m = String(s).match(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ([+-]\d\d)(\d\d)$/);
  const t = m ? Date.parse(`${m[1]}T${m[2]}${m[3]}:${m[4]}`) : Date.parse(s);
  return Number.isNaN(t) ? null : t;
}
// "1h", "7d", "2w", "30m" or an ISO date/epoch → Date | null (permanent)
export function parseExpiry(v) {
  if (v == null || v === '' || v === 'forever' || v === 'never') return null;
  if (typeof v === 'number') return new Date(v);
  const m = String(v).trim().match(/^(\d+(?:\.\d+)?)\s*(m|min|h|d|w|mo)$/i);
  if (m) return new Date(Date.now() + Number(m[1]) * { m: 60e3, min: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3, mo: 30 * 86400e3 }[m[2].toLowerCase()]);
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new HttpError(400, `can't read the ban length "${v}" (try 1h, 7d or a date)`);
  if (t < Date.now()) throw new HttpError(400, 'that expiry date is in the past');
  return new Date(t);
}

export default function access(ctx) {
  const { app, db, services } = ctx;

  const viaMgmt = (s) => !!(s.mgmt?.connected && s.running);
  const push = (s) => s.emit('push', { type: 'access', data: { at: Date.now() } });
  const readList = (s, key) => s.readJson(FILES[key], []).then((v) => (Array.isArray(v) ? v : [])).catch(() => []);
  const writeList = (s, key, list) => s.writeText(FILES[key], JSON.stringify(list, null, 2) + '\n');
  const record = (s, ev) => { try { services.activity?.add(s, { ...ev, data: { ...(ev.data || {}), by: 'dashboard' } }); } catch { /* activity is optional */ } };

  // Name → { name, uuid } using the server's own files first, then Mojang (online mode) or the offline UUID.
  async function resolve(server, name) {
    name = String(name || '').trim();
    if (!NAME.test(name)) throw new HttpError(400, `"${name}" isn't a valid Minecraft name (3–16 letters, numbers or _)`);
    const offline = server.props['online-mode'] === 'false';
    const cache = await server.readJson('usercache.json', []).catch(() => []);
    const hit = (Array.isArray(cache) ? cache : []).find((u) => u.name?.toLowerCase() === name.toLowerCase());
    if (hit) return { name: hit.name, uuid: hit.uuid };
    if (offline) return { name, uuid: offlineUuid(name) };
    const p = await app.profile(name).catch(() => { throw new HttpError(502, "couldn't reach Mojang to look that name up; try again in a moment"); });
    if (!p) throw new HttpError(404, `there's no Minecraft account called ${name}`);
    return { name: p.name, uuid: p.id };
  }

  // Current lists, normalised. The JSON files are always read too (they have ban creation dates).
  async function lists(server) {
    const [fAllow, fOps, fBans, fIp] = await Promise.all(['allowlist', 'ops', 'bans', 'ipBans'].map((k) => readList(server, k)));
    const out = {
      via: viaMgmt(server) ? 'management' : server.running ? 'commands' : 'files',
      allowlist: fAllow.map((e) => ({ name: e.name, uuid: e.uuid })),
      ops: fOps.map((e) => ({ name: e.name, uuid: e.uuid, level: e.level ?? 4, bypassesPlayerLimit: !!e.bypassesPlayerLimit })),
      bans: fBans.map((e) => ({ name: e.name, uuid: e.uuid, reason: e.reason || null, source: e.source || null, created: parseMcDate(e.created), expires: parseMcDate(e.expires) })),
      ipBans: fIp.map((e) => ({ ip: e.ip, reason: e.reason || null, source: e.source || null, created: parseMcDate(e.created), expires: parseMcDate(e.expires) })),
      settings: {
        useAllowlist: server.props['white-list'] === 'true',
        enforceAllowlist: server.props['enforce-whitelist'] === 'true',
        onlineMode: server.props['online-mode'] !== 'false',
        opLevel: Number(server.props['op-permission-level'] || 4),
      },
    };
    if (viaMgmt(server)) {
      try {
        const [allow, ops, bans, ipBans, use, enforce] = await Promise.all([
          server.rpc('allowlist'), server.rpc('operators'), server.rpc('bans'), server.rpc('ip_bans'),
          server.rpc('serversettings/use_allowlist'), server.rpc('serversettings/enforce_allowlist')]);
        const created = new Map(out.bans.map((b) => [b.name?.toLowerCase(), b.created]));
        const ipCreated = new Map(out.ipBans.map((b) => [b.ip, b.created]));
        out.allowlist = allow.map((p) => ({ name: p.name, uuid: p.id }));
        out.ops = ops.map((o) => ({ name: o.player?.name, uuid: o.player?.id, level: o.permissionLevel ?? 4, bypassesPlayerLimit: !!o.bypassesPlayerLimit }));
        out.bans = bans.map((b) => ({ name: b.player?.name, uuid: b.player?.id, reason: b.reason || null, source: b.source || null, created: created.get(b.player?.name?.toLowerCase()) ?? null, expires: parseMcDate(b.expires) }));
        out.ipBans = ipBans.map((b) => ({ ip: b.ip, reason: b.reason || null, source: b.source || null, created: ipCreated.get(b.ip) ?? null, expires: parseMcDate(b.expires) }));
        out.settings.useAllowlist = !!use; out.settings.enforceAllowlist = !!enforce;
      } catch (e) { out.via = 'files'; out.warning = `management API: ${e.message}`; }
    }
    const byName = (a, b) => String(a.name || a.ip).localeCompare(String(b.name || b.ip), undefined, { sensitivity: 'base' });
    out.allowlist.sort(byName); out.ops.sort(byName); out.bans.sort(byName); out.ipBans.sort(byName);
    return out;
  }

  // Runs one change: management API → console command → file edit (server stopped).
  async function change(server, { mgmt, command, file, needsMgmt }) {
    if (viaMgmt(server) && mgmt) { await mgmt(); return 'management'; }
    if (server.running) {
      if (needsMgmt) throw new HttpError(409, needsMgmt);
      if (!command) throw new HttpError(409, 'turn on the management API (Settings → Connections) to change this while the server runs');
      const r = await server.command(command, { echo: false });
      const reply = r.reply || '';
      if (/^(Unknown|Incorrect|Invalid|That player does not exist|Could not|No player was found)/i.test(reply)) throw new HttpError(400, reply);
      return 'command';
    }
    await file();
    return 'file';
  }

  const api = {
    lists, resolve,
    async allowAdd(server, name) {
      const p = await resolve(server, name);
      const via = await change(server, {
        mgmt: () => server.rpc('allowlist/add', [[{ name: p.name, id: p.uuid }]]),
        command: `whitelist add ${p.name}`,
        file: async () => { const l = await readList(server, 'allowlist'); if (!l.some((e) => e.uuid === p.uuid)) l.push({ uuid: p.uuid, name: p.name }); await writeList(server, 'allowlist', l); },
      });
      db.audit(server.id, 'access:whitelist-add', p.name); record(server, { kind: 'whitelist', player: p.name, data: { action: 'add' } }); push(server);
      return { ...p, via };
    },
    async allowRemove(server, name) {
      const via = await change(server, {
        mgmt: () => server.rpc('allowlist/remove', [[{ name }]]),
        command: `whitelist remove ${name}`,
        file: async () => writeList(server, 'allowlist', (await readList(server, 'allowlist')).filter((e) => e.name?.toLowerCase() !== name.toLowerCase())),
      });
      db.audit(server.id, 'access:whitelist-remove', name); record(server, { kind: 'whitelist', player: name, data: { action: 'remove' } }); push(server);
      return { via };
    },
    async opAdd(server, name, { level, bypassesPlayerLimit = false } = {}) {
      const p = await resolve(server, name);
      const def = Number(server.props['op-permission-level'] || 4);
      level = Math.max(1, Math.min(4, Number(level) || def));
      const current = (await lists(server)).ops.find((o) => o.uuid === p.uuid || o.name?.toLowerCase() === p.name.toLowerCase());
      const via = await change(server, {
        mgmt: () => server.rpc('operators/add', [[{ player: { name: p.name, id: p.uuid }, permissionLevel: level, bypassesPlayerLimit: !!bypassesPlayerLimit }]]),
        command: current ? null : `op ${p.name}`,
        needsMgmt: (level !== def || bypassesPlayerLimit || current) ? `a custom op level or "bypass player limit" needs the management API while the server runs (or stop the server first). Plain /op gives level ${def}.` : null,
        file: async () => {
          const l = (await readList(server, 'ops')).filter((e) => e.uuid !== p.uuid);
          l.push({ uuid: p.uuid, name: p.name, level, bypassesPlayerLimit: !!bypassesPlayerLimit });
          await writeList(server, 'ops', l);
        },
      });
      db.audit(server.id, 'access:op', { player: p.name, level, bypassesPlayerLimit }); record(server, { kind: 'op', player: p.name, data: { level } }); push(server);
      return { ...p, level, via };
    },
    async opRemove(server, name) {
      const via = await change(server, {
        mgmt: () => server.rpc('operators/remove', [[{ name }]]),
        command: `deop ${name}`,
        file: async () => writeList(server, 'ops', (await readList(server, 'ops')).filter((e) => e.name?.toLowerCase() !== name.toLowerCase())),
      });
      db.audit(server.id, 'access:deop', name); record(server, { kind: 'deop', player: name }); push(server);
      return { via };
    },
    async ban(server, name, { reason, expires } = {}) {
      const p = await resolve(server, name);
      reason = String(reason || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 256) || 'Banned by an operator.';
      const exp = parseExpiry(expires);
      const via = await change(server, {
        mgmt: () => server.rpc('bans/add', [[{ player: { name: p.name, id: p.uuid }, reason, source: SOURCE, ...(exp ? { expires: exp.toISOString() } : {}) }]]),
        command: `ban ${p.name} ${reason}`,
        needsMgmt: exp ? 'temporary bans need the management API while the server runs (or stop the server first); /ban is always permanent' : null,
        file: async () => {
          const l = (await readList(server, 'bans')).filter((e) => e.uuid !== p.uuid);
          l.push({ uuid: p.uuid, name: p.name, created: mcDate(new Date()), source: SOURCE, expires: exp ? mcDate(exp) : 'forever', reason });
          await writeList(server, 'bans', l);
        },
      });
      db.audit(server.id, 'access:ban', { player: p.name, reason, expires: exp?.toISOString() || null });
      record(server, { kind: 'ban', player: p.name, text: reason, data: exp ? { expires: exp.toISOString() } : null }); push(server);
      return { ...p, via };
    },
    async pardon(server, name) {
      const via = await change(server, {
        mgmt: () => server.rpc('bans/remove', [[{ name }]]),
        command: `pardon ${name}`,
        file: async () => writeList(server, 'bans', (await readList(server, 'bans')).filter((e) => e.name?.toLowerCase() !== name.toLowerCase())),
      });
      db.audit(server.id, 'access:pardon', name); record(server, { kind: 'pardon', player: name }); push(server);
      return { via };
    },
    async ipBan(server, target, { reason, expires } = {}) {
      target = String(target || '').trim();
      let ip = target;
      if (!IP.test(target)) {
        if (!NAME.test(target)) throw new HttpError(400, 'enter an IP address or the name of a player');
        ip = services.activity?.lastIp(server, target) || null;
        if (!ip && !server.running) throw new HttpError(404, `no known IP address for ${target}; they need to have joined while spawnpoint was watching`);
      }
      reason = String(reason || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 256) || 'Banned by an operator.';
      const exp = parseExpiry(expires);
      const via = await change(server, {
        mgmt: () => server.rpc('ip_bans/add', [[{ ...(ip ? { ip } : { player: { name: target } }), reason, source: SOURCE, ...(exp ? { expires: exp.toISOString() } : {}) }]]),
        command: `ban-ip ${ip || target} ${reason}`,
        needsMgmt: exp ? 'temporary IP bans need the management API while the server runs (or stop the server first)' : null,
        file: async () => {
          const l = (await readList(server, 'ipBans')).filter((e) => e.ip !== ip);
          l.push({ ip, created: mcDate(new Date()), source: SOURCE, expires: exp ? mcDate(exp) : 'forever', reason });
          await writeList(server, 'ipBans', l);
        },
      });
      db.audit(server.id, 'access:ban-ip', { target, ip, reason }); record(server, { kind: 'ipban', text: reason, data: { ip: ip || target } }); push(server);
      return { ip: ip || target, via };
    },
    async ipPardon(server, ip) {
      if (!IP.test(ip)) throw new HttpError(400, 'not an IP address');
      const via = await change(server, {
        mgmt: () => server.rpc('ip_bans/remove', [[ip]]),
        command: `pardon-ip ${ip}`,
        file: async () => writeList(server, 'ipBans', (await readList(server, 'ipBans')).filter((e) => e.ip !== ip)),
      });
      db.audit(server.id, 'access:pardon-ip', ip); record(server, { kind: 'ipban', data: { ip, removed: true } }); push(server);
      return { via };
    },
    async kick(server, name, reason) {
      reason = String(reason || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 256);
      if (!(server.status.players || []).some((p) => p.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, `${name} isn't online`);
      if (viaMgmt(server)) await server.rpc('players/kick', [[{ player: { name }, ...(reason ? { message: { literal: reason } } : {}) }]]);
      else await server.command(`kick ${name}${reason ? ' ' + reason : ''}`, { echo: false });
      db.audit(server.id, 'player:kick', { player: name, reason }); record(server, { kind: 'kick', player: name, text: reason || null });
      return { ok: true };
    },
    async settings(server, { useAllowlist, enforceAllowlist }) {
      const done = {};
      if (typeof useAllowlist === 'boolean') {
        if (viaMgmt(server)) await server.rpc('serversettings/use_allowlist/set', [useAllowlist]);
        else if (server.running) { await server.command(`whitelist ${useAllowlist ? 'on' : 'off'}`, { echo: false }); }
        else await server.setProperties({ 'white-list': String(useAllowlist) });
        done.useAllowlist = useAllowlist;
      }
      if (typeof enforceAllowlist === 'boolean') {
        if (viaMgmt(server)) await server.rpc('serversettings/enforce_allowlist/set', [enforceAllowlist]);
        else {
          await server.setProperties({ 'enforce-whitelist': String(enforceAllowlist) });
          if (server.running) server.needsRestart('enforce-whitelist', 'whitelist enforcement');
        }
        done.enforceAllowlist = enforceAllowlist;
      }
      // the management API changes the running server; the property file is refreshed from disk so the UI is right
      await server.reloadProperties().catch(() => {});
      db.audit(server.id, 'access:settings', done); push(server);
      return done;
    },
  };
  services.access = api;

  // Keep open Access pages fresh when lists change in game or through the API
  for (const s of ctx.servers.values()) s.on('notification', ({ method }) => { if (/^(allowlist|operators|bans|ip_bans)\//.test(method)) push(s); });

  // ---------- HTTP ----------
  const srv = (params) => ctx.server(params);
  app.get('/api/servers/:sid/access', ({ params }) => lists(srv(params)));
  app.get('/api/servers/:sid/access/lookup', async ({ params, query }) => {
    const server = srv(params);
    const name = String(query.name || '').trim();
    if (!NAME.test(name)) throw new HttpError(400, 'not a valid Minecraft name');
    const offline = server.props['online-mode'] === 'false';
    let mojang = null; let mojangError = null;
    try { mojang = await app.profile(name); } catch (e) { mojangError = e.message; }
    const cache = await server.readJson('usercache.json', []).catch(() => []);
    const seen = (Array.isArray(cache) ? cache : []).find((u) => u.name?.toLowerCase() === name.toLowerCase());
    const l = await lists(server);
    const lc = name.toLowerCase();
    return {
      name: mojang?.name || seen?.name || name,
      uuid: offline ? (seen?.uuid || offlineUuid(seen?.name || name)) : mojang?.id || seen?.uuid || null,
      exists: !!mojang, mojangError, offlineMode: offline, seen: !!seen,
      whitelisted: l.allowlist.some((p) => p.name?.toLowerCase() === lc),
      op: l.ops.find((p) => p.name?.toLowerCase() === lc)?.level ?? null,
      banned: l.bans.some((p) => p.name?.toLowerCase() === lc),
    };
  });
  app.post('/api/servers/:sid/access/allowlist', ({ params, body }) => api.allowAdd(srv(params), body.name));
  app.delete('/api/servers/:sid/access/allowlist/:name', ({ params }) => api.allowRemove(srv(params), params.name));
  app.post('/api/servers/:sid/access/ops', ({ params, body }) => api.opAdd(srv(params), body.name, body));
  app.delete('/api/servers/:sid/access/ops/:name', ({ params }) => api.opRemove(srv(params), params.name));
  app.post('/api/servers/:sid/access/bans', ({ params, body }) => api.ban(srv(params), body.name, body));
  app.delete('/api/servers/:sid/access/bans/:name', ({ params }) => api.pardon(srv(params), params.name));
  app.post('/api/servers/:sid/access/ip-bans', ({ params, body }) => api.ipBan(srv(params), body.ip || body.name, body));
  app.delete('/api/servers/:sid/access/ip-bans/:ip', ({ params }) => api.ipPardon(srv(params), params.ip));
  app.put('/api/servers/:sid/access/settings', ({ params, body }) => api.settings(srv(params), body));
}
