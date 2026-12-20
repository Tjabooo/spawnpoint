// Network: how players reach the server. DNS (A/AAAA/CNAME/SRV, checked through public DNS-over-HTTPS and the local
// resolver), Server List Pings through the public address, the LAN address and the host itself, the tunnel unit,
// a ports summary, and a small history of public pings (every 5 minutes) for an uptime/latency sparkline.
import dns from 'node:dns';
import { q } from '../host.js';
import { HttpError } from '../http.js';
import { ping } from '../slp.js';
import { listening, firewall, lanAddress, isLoopback, isWildcard } from '../hostinfo.js';

const UA = 'spawnpoint/0.1 (github.com/Tjabooo/spawnpoint)';
const HISTORY_EVERY = 5 * 60 * 1000;
const KEEP_DAYS = 14;
const DNS_TYPES = { A: 1, CNAME: 5, AAAA: 28, SRV: 33 };

export default function network(ctx) {
  const { app, db, servers } = ctx;
  db.exec(`CREATE TABLE IF NOT EXISTS network_pings (server TEXT NOT NULL, ts INTEGER NOT NULL, ok INTEGER NOT NULL, ms INTEGER, players INTEGER, error TEXT);
    CREATE INDEX IF NOT EXISTS network_pings_ts ON network_pings (server, ts);`);

  // ---------- DNS ----------
  // Public view through DNS-over-HTTPS (works even when plain DNS to public resolvers is blocked or a local resolver
  // overrides the name), falling back between providers.
  async function doh(name, type) {
    const urls = [`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, `https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${type}`];
    let last;
    for (const url of urls) {
      try {
        const r = await fetch(url, { headers: { accept: 'application/dns-json', 'user-agent': UA }, signal: AbortSignal.timeout(4000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        return { provider: new URL(url).hostname, status: j.Status, answers: (j.Answer || []).filter((a) => a.type === DNS_TYPES[type]).map((a) => a.data) };
      } catch (e) { last = e; }
    }
    throw last;
  }
  async function local(name, type) {
    const r = new dns.promises.Resolver({ timeout: 3000, tries: 1 });
    try {
      const fn = { A: 'resolve4', AAAA: 'resolve6', CNAME: 'resolveCname', SRV: 'resolveSrv' }[type];
      const out = await r[fn](name);
      return type === 'SRV' ? out.map((x) => `${x.priority} ${x.weight} ${x.port} ${x.name}.`) : out.map((x) => (type === 'CNAME' ? `${x}.` : x));
    } catch (e) { if (e.code === 'ENODATA' || e.code === 'ENOTFOUND') return []; throw e; }
  }
  const parseSrv = (s) => { const [priority, weight, port, target] = s.split(/\s+/); return { priority: +priority, weight: +weight, port: +port, target: target.replace(/\.$/, '') }; };

  async function lookup(address) {
    const names = [['A', address], ['AAAA', address], ['CNAME', address], ['SRV', `_minecraft._tcp.${address}`]];
    const out = { address, records: {}, local: {}, publicError: null, localError: null, provider: null };
    await Promise.all(names.map(async ([type, name]) => {
      const [pub, loc] = await Promise.allSettled([doh(name, type), local(name, type)]);
      if (pub.status === 'fulfilled') { out.records[type] = pub.value.answers; out.provider = pub.value.provider; if (pub.value.status === 3) out.nxdomain = true; }
      else out.publicError = pub.reason?.message || 'public DNS unreachable';
      if (loc.status === 'fulfilled') out.local[type] = loc.value; else out.localError = loc.reason?.code || loc.reason?.message;
    }));
    const pick = (src) => (src.SRV?.length ? src.SRV.map(parseSrv).sort((a, b) => a.priority - b.priority || b.weight - a.weight)[0] : null);
    out.srv = pick(out.records) || (out.publicError ? pick(out.local) : null);
    out.localSrv = pick(out.local);
    const norm = (a) => JSON.stringify([...(a || [])].map((x) => x.toLowerCase().replace(/\.$/, '')).sort());
    out.mismatch = !out.publicError && !out.localError && (['A', 'SRV'].some((t) => norm(out.records[t]) !== norm(out.local[t])));
    return out;
  }

  // ---------- pings ----------
  const fw = new Map(); // sid → { port, host, fw } forward used for the "on the host" ping
  async function hostForward(s, port, bind) {
    const want = isWildcard(bind) ? 'localhost' : bind;
    const cur = fw.get(s.id);
    if (cur && cur.port === port && cur.bind === want) return cur.fw;
    cur?.fw.close();
    const f = await s.host.forward(port, want);
    fw.set(s.id, { port, bind: want, fw: f });
    return f;
  }
  const tryPing = async (opts) => { const t = Date.now(); try { return { ok: true, ...(await ping({ timeout: 5000, ...opts })) }; } catch (e) { return { ok: false, error: e.message, stage: e.stage, ms: Date.now() - t }; } };
  const slim = (r) => (r.ok ? { ok: true, latency: r.latency, version: r.version, players: r.players, motd: r.motd, favicon: r.favicon, enforcesSecureChat: r.enforcesSecureChat } : r);

  async function publicTarget(s, d) {
    if (!s.cfg.address) return null;
    if (d?.srv) return { host: d.srv.target, port: d.srv.port, via: 'srv' };
    const [h, p] = String(s.cfg.address).split(':');
    return { host: h, port: Number(p) || 25565, via: 'address' };
  }

  async function record(s) {
    if (!s.cfg.address) return;
    const d = await lookup(s.cfg.address).catch(() => null);
    const t = await publicTarget(s, d);
    // like the real client: after an SRV lookup the handshake carries the SRV target (tunnels such as playit route on it)
    const r = await tryPing({ host: t.host, port: t.port, hostname: t.via === 'srv' ? t.host : s.cfg.address.split(':')[0] });
    db.prepare('INSERT INTO network_pings (server, ts, ok, ms, players, error) VALUES (?, ?, ?, ?, ?, ?)')
      .run(s.id, Date.now(), r.ok ? 1 : 0, r.ok ? r.latency : null, r.ok ? r.players?.online ?? null : null, r.ok ? null : String(r.error).slice(0, 200));
    db.prepare('DELETE FROM network_pings WHERE server = ? AND ts < ?').run(s.id, Date.now() - KEEP_DAYS * 86400e3);
    return r;
  }
  for (const s of servers.values()) {
    if (!s.cfg.address) continue;
    const last = db.prepare('SELECT MAX(ts) AS ts FROM network_pings WHERE server = ?').get(s.id)?.ts || 0;
    const first = Math.max(15000, HISTORY_EVERY - (Date.now() - last));
    setTimeout(() => { record(s).catch(() => {}); setInterval(() => record(s).catch(() => {}), HISTORY_EVERY).unref(); }, first).unref();
  }

  // ---------- tunnel ----------
  async function tunnel(s) {
    const t = s.cfg.tunnel;
    if (!t?.unit) return null;
    const scope = t.scope === 'system' ? '' : '--user';
    const out = await s.host.sh(`systemctl ${scope} show -p ActiveState,SubState,ActiveEnterTimestamp,Description,NRestarts,LoadState ${q(t.unit)}; echo ---; journalctl ${scope} -u ${q(t.unit)} -n 30 --no-pager -o short-iso 2>&1 | tail -n 30`, { timeout: 10000 }).catch((e) => `ERR ${e.message}`);
    if (out.startsWith('ERR')) return { unit: t.unit, label: t.label || t.unit, error: out.slice(4) };
    const [head, journal = ''] = out.split('\n---\n');
    const kv = Object.fromEntries(head.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    const since = kv.ActiveEnterTimestamp ? Date.parse(kv.ActiveEnterTimestamp.replace(/^\w+ /, '').replace(/ ([A-Z]{2,5})$/, '')) : null;
    return {
      unit: t.unit, label: t.label || t.unit, loaded: kv.LoadState !== 'not-found', state: kv.ActiveState, sub: kv.SubState, description: kv.Description || null,
      since: Number.isFinite(since) ? since : null, restarts: Number(kv.NRestarts) || 0,
      log: journal.split('\n').filter((l) => l && !/^-- (No entries|Logs begin)/.test(l)).slice(-30).map((l) => {
        const m = l.match(/^(\S+)\s+\S+\s+([^:[]+)(?:\[\d+\])?:\s?(.*)$/);
        return m ? { at: Date.parse(m[1]) || null, text: stripAnsi(m[3]) } : { at: null, text: stripAnsi(l) };
      }),
    };
  }

  // ---------- the full picture ----------
  app.get('/api/servers/:sid/network', async ({ params }) => {
    const s = ctx.server(params);
    await s.reloadProperties().catch(() => {});
    const p = s.props;
    const gamePort = Number(p['server-port'] || 25565); const bind = p['server-ip'] || '';
    const address = s.cfg.address || null;
    const [d, lan, listen, fwl, tun] = await Promise.all([
      address ? lookup(address.split(':')[0]).catch((e) => ({ error: e.message })) : null,
      lanAddress(s.host),
      listening(s.host), firewall(s.host), tunnel(s),
    ]);
    const pub = address ? await publicTarget(s, d) : null;
    const lanTarget = lan && (isWildcard(bind) || bind === lan) ? { host: lan, port: gamePort } : null;
    const hostFw = await hostForward(s, gamePort, bind).catch(() => null);
    const [pubPing, lanPing, hostPing] = await Promise.all([
      pub ? tryPing({ host: pub.host, port: pub.port, hostname: pub.via === 'srv' ? pub.host : address.split(':')[0] }) : null,
      lanTarget ? tryPing({ host: lanTarget.host, port: lanTarget.port }) : null,
      hostFw ? tryPing({ host: hostFw.host, port: hostFw.port, hostname: isWildcard(bind) ? 'localhost' : bind }) : null,
    ]);
    const ports = portSummary(p, listen, { address, srv: d?.srv, tunnel: s.cfg.tunnel });
    const checks = diagnose({ s, address, dns: d, pub, pubPing, lan, bind, gamePort, lanTarget, lanPing, hostPing, tunnel: tun, listen });
    return {
      address, bind: bind || null, gamePort, hostType: s.cfg.host?.type || 'local', hostLabel: s.host.label,
      dns: d, publicTarget: pub, lan: lan ? { host: lan, port: gamePort, reachable: lanTarget ? undefined : false } : null,
      pings: { public: pubPing && slim(pubPing), lan: lanPing && slim(lanPing), host: hostPing && slim(hostPing) },
      tunnel: tun, ports, firewall: fwl, checks, running: s.running, service: s.status.service.state,
      onlineMode: p['online-mode'] !== 'false',
    };
  });

  app.get('/api/servers/:sid/network/history', ({ params, query }) => {
    const s = ctx.server(params);
    const hours = Math.min(Math.max(Number(query.hours) || 24, 1), KEEP_DAYS * 24);
    const rows = db.prepare('SELECT ts, ok, ms, players, error FROM network_pings WHERE server = ? AND ts > ? ORDER BY ts').all(s.id, Date.now() - hours * 3600e3);
    const ok = rows.filter((r) => r.ok).length;
    const lat = rows.filter((r) => r.ok && r.ms != null).map((r) => r.ms).sort((a, b) => a - b);
    return { hours, every: HISTORY_EVERY, rows, uptime: rows.length ? ok / rows.length : null, medianMs: lat.length ? lat[Math.floor(lat.length / 2)] : null, lastFail: rows.filter((r) => !r.ok).at(-1) || null };
  });

  app.post('/api/servers/:sid/network/ping', async ({ params }) => {
    const s = ctx.server(params);
    if (!s.cfg.address) throw new HttpError(409, 'no public address configured for this server');
    return slim(await record(s));
  });

  app.get('/api/servers/:sid/network/tunnel', async ({ params }) => tunnel(ctx.server(params)));
}

const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

function portSummary(p, listen, { address, srv, tunnel }) {
  const where = (port, configured) => {
    const addrs = listen[port] || [];
    if (!addrs.length) return { listening: false, addrs, exposure: 'closed' };
    const lanOpen = addrs.some(isWildcard) || addrs.some((a) => !isLoopback(a));
    return { listening: true, addrs, exposure: lanOpen ? 'lan' : 'local' };
  };
  const game = Number(p['server-port'] || 25565);
  const rows = [
    { id: 'game', label: 'Game', port: game, proto: 'TCP', enabled: true, what: 'Players connect here. The only port that needs to be reachable from the internet.',
      publicVia: address ? (tunnel?.unit ? `${tunnel.label || tunnel.unit}${srv ? ` → ${srv.target}:${srv.port}` : ''}` : srv ? `${srv.target}:${srv.port}` : address) : null, ...where(game) },
    { id: 'query', label: 'Query', port: Number(p['query.port'] || game), proto: 'UDP', enabled: p['enable-query'] === 'true', what: 'Old GameSpy protocol some server-list sites use to read player names.' },
    { id: 'rcon', label: 'RCON', port: Number(p['rcon.port'] || 25575), proto: 'TCP', enabled: p['enable-rcon'] === 'true', what: 'Remote console for this dashboard. Never forward it to the internet.' },
    { id: 'management', label: 'Management API', port: Number(p['management-server-port'] || 0), proto: 'TCP', enabled: p['management-server-enabled'] === 'true', what: 'Live control API for this dashboard. Keep it on localhost.' },
  ];
  for (const r of rows.slice(1)) Object.assign(r, r.proto === 'TCP' ? where(r.port) : { listening: null, addrs: [], exposure: r.enabled ? 'unknown' : 'closed' });
  return rows;
}

// Turn the raw results into an ordered check list with plain-language explanations.
function diagnose({ s, address, dns: d, pub, pubPing, lan, bind, gamePort, lanTarget, lanPing, hostPing, tunnel, listen }) {
  const checks = [];
  const add = (id, label, status, detail, help) => checks.push({ id, label, status, detail, help: help || null });
  const sv = s.status.service.state;
  // 1. the server process
  if (sv === 'active' && hostPing?.ok) add('server', 'Server is running', 'ok', `Answers on port ${gamePort} on ${s.host.label} (${hostPing.latency ?? '?'} ms).`);
  else if (sv === 'active' && !s.status.online) add('server', 'Server is starting', 'warn', 'The service is up but Minecraft is not answering yet.', 'Give it a minute; large modpacks take a while to start.');
  else if (sv === 'active') add('server', 'Server is not answering', 'fail', hostPing?.error || 'No answer on the game port.', `The service is running but nothing answers on port ${gamePort}. Check the console for errors, or whether server-port changed without a restart.`);
  else add('server', 'Server is offline', 'fail', `The service is ${sv || 'not running'}.`, 'Start it with the Start button in the top bar.');
  // 2. listening address
  const addrs = listen[gamePort] || [];
  if (addrs.length && addrs.every(isLoopback)) add('bind', 'Only reachable from its own machine', 'warn', `server-ip is ${bind}, so the server ignores connections from other devices.`, 'Clear "Listen address" (server-ip) in Settings → Network and restart, unless that is on purpose.');
  // 3. LAN
  if (lan && lanTarget) {
    if (lanPing?.ok) add('lan', 'Reachable on your home network', 'ok', `${lan}:${gamePort} (${lanPing.latency ?? '?'} ms). People at home can use this address.`);
    else if (sv === 'active') add('lan', 'Not reachable on your home network', 'warn', lanPing?.error || 'No answer.', `The server runs but ${lan}:${gamePort} does not answer from the dashboard machine. A firewall on the server machine may block port ${gamePort}.`);
  }
  if (!address) { add('address', 'No public address configured', 'skip', 'Add "address" to this server in the spawnpoint config to check internet reachability.'); return checks; }
  // 4. DNS
  if (d?.error) add('dns', 'DNS lookup failed', 'fail', d.error);
  else if (d) {
    if (d.srv) add('dns', 'Address points somewhere', 'ok', `${address} has an SRV record → ${d.srv.target}:${d.srv.port}${d.provider ? ` (checked via ${d.provider})` : ''}.`);
    else if (d.records.A?.length || d.records.CNAME?.length || d.records.AAAA?.length) add('dns', 'Address points somewhere', 'ok', `${address} → ${[...(d.records.CNAME || []), ...(d.records.A || []), ...(d.records.AAAA || [])].join(', ')} (no SRV record, so players connect on port 25565).`);
    else add('dns', `${address} does not resolve`, 'fail', d.nxdomain ? 'The name does not exist in public DNS.' : 'No A, AAAA, CNAME or SRV record.', `Add an SRV record _minecraft._tcp.${address} pointing at your tunnel or public IP and port.`);
    if (d.publicError) add('dns-public', 'Public DNS unavailable', 'warn', `Couldn't ask public DNS (${d.publicError}); used this machine's resolver instead.`);
    if (d.mismatch) add('dns-local', 'Your local DNS answers differently', 'warn', `This machine resolves ${address} differently from public DNS (a local override or a stale cache). Players outside see the public answer.`);
  }
  // 5. tunnel
  if (tunnel) {
    if (tunnel.error) add('tunnel', `Couldn't check ${tunnel.label}`, 'warn', tunnel.error);
    else if (!tunnel.loaded) add('tunnel', `${tunnel.label} is not installed`, 'fail', `The unit ${tunnel.unit} does not exist on ${s.host.label}.`);
    else if (tunnel.state === 'active') add('tunnel', `${tunnel.label} is running`, 'ok', tunnel.since ? `Up since ${new Date(tunnel.since).toLocaleString()}.` : 'Active.');
    else add('tunnel', `${tunnel.label} is down`, 'fail', `${tunnel.unit} is ${tunnel.state}.`, `Players can't reach the server from the internet until the tunnel runs again: systemctl --user restart ${tunnel.unit}`);
  }
  // 6. public ping
  if (pubPing?.ok) add('public', 'Reachable from the internet', 'ok', `${pub.host}:${pub.port} answered in ${pubPing.latency ?? '?'} ms${pubPing.players ? ` · ${pubPing.players.online}/${pubPing.players.max} online` : ''}.`);
  else if (pubPing) {
    const serverUp = sv === 'active' && hostPing?.ok; const tunnelDown = tunnel && tunnel.state !== 'active';
    const help = !serverUp ? 'The server itself is down, so the public address has nothing to forward to.'
      : tunnelDown ? `The tunnel is down; start ${tunnel.unit}.`
      : /dropped|closed the connection/.test(pubPing.error) ? `The tunnel answers but cannot reach the server. Check that it forwards to port ${gamePort} on the server machine${bind && isLoopback(bind) ? ' (and that server-ip allows it)' : ''}.`
      : /refused|timed out|unreachable/.test(pubPing.error) ? (tunnel ? 'The tunnel endpoint is not accepting connections. Check the tunnel log below.' : `Nothing answers at the public address: check your router's port forward for ${gamePort} or the record's target.`)
      : null;
    add('public', 'Not reachable from the internet', 'fail', pubPing.error, help);
  }
  return checks;
}
