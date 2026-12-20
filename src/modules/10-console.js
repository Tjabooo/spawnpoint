// Console module: data-generator reports (command tree + registries for autocomplete), command history,
// pinned commands and old log files.
//
// services.reports.get(server) → { version, commands (raw brigadier tree from commands.json),
//   registries: { 'minecraft:item': [ids…], … }, tags: { 'minecraft:item': ['#minecraft:logs', …] } }
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { HttpError, download } from '../http.js';
import { q } from '../host.js';
import { parseLogLine } from '../logtail.js';

const MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const UA = 'spawnpoint/0.1 (github.com/Tjabooo/spawnpoint)';
// Loader/mixin libraries that must not end up on the vanilla data generator's classpath.
const LOADER_LIBS = '/(net/fabricmc|org/quiltmc|net/minecraftforge|net/neoforged|org/spongepowered|cpw/mods|io/papermc)/';
const VERSION_RE = /^[\w.+-]{1,64}$/;
const LOG_FILE_RE = /^[\w.-]{1,120}\.log(\.gz)?$/;

export default function consoleModule(ctx) {
  const { app, db, server, servers } = ctx;
  db.exec(`
    CREATE TABLE IF NOT EXISTS console_history (id INTEGER PRIMARY KEY, server TEXT NOT NULL, ts INTEGER NOT NULL, command TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS console_history_srv ON console_history (server, id);
  `);

  // ---------- reports (data generator) ----------
  const cacheRoot = path.join(ctx.dataDir, 'cache', 'reports');
  const mem = new Map();      // version → reports
  const inflight = new Map(); // version → promise
  const failed = new Map();   // version → { at, message }

  async function detectVersion(s) {
    if (s.status.version && VERSION_RE.test(s.status.version)) return s.status.version;
    const line = s.tail?.lines.findLast?.((l) => /Starting minecraft server version /.test(l.msg));
    const m = line?.msg.match(/version (\S+)/);
    if (m && VERSION_RE.test(m[1])) return m[1];
    const out = await s.host.sh(`ls -1t ${q(s.resolve('versions'))} 2>/dev/null | head -n 1`).catch(() => '');
    const v = out.trim();
    if (v && VERSION_RE.test(v)) return v;
    throw new HttpError(409, 'cannot tell which Minecraft version this server runs yet: start it once');
  }

  function readCache(version) {
    const dir = path.join(cacheRoot, version);
    try {
      return {
        version,
        commands: JSON.parse(fs.readFileSync(path.join(dir, 'commands.json'), 'utf8')),
        registries: JSON.parse(fs.readFileSync(path.join(dir, 'registries.json'), 'utf8')),
        tags: JSON.parse(fs.readFileSync(path.join(dir, 'tags.json'), 'utf8')),
      };
    } catch { return null; }
  }

  async function get(s) {
    const version = await detectVersion(s);
    if (mem.has(version)) return mem.get(version);
    const cached = readCache(version);
    if (cached) { mem.set(version, cached); return cached; }
    const f = failed.get(version);
    if (f && Date.now() - f.at < 10 * 60e3) throw new HttpError(503, `command data unavailable: ${f.message}`);
    if (!inflight.has(version)) {
      inflight.set(version, generate(s, version).then((r) => { mem.set(version, r); return r; }, (e) => {
        failed.set(version, { at: Date.now(), message: e.message });
        throw new HttpError(503, `command data unavailable: ${e.message}`);
      }).finally(() => inflight.delete(version)));
    }
    return inflight.get(version);
  }

  // Run Minecraft's data generator on the host (niced, temp dir), copy the reports back and cache them.
  async function generate(s, version) {
    const t0 = Date.now();
    const java = await s.javaPath();
    const h = s.host;
    const tmp = (await h.sh('mktemp -d "${TMPDIR:-/tmp}/spawnpoint-reports.XXXXXX"')).trim();
    if (!tmp.startsWith('/')) throw new Error('mktemp failed');
    const gen = (cmd) => h.run(`cd ${q(tmp)} && rm -rf out && nice -n 15 ${cmd} --reports --output out > gen.log 2>&1 && [ -s out/reports/commands.json ]`, { timeout: 15 * 60e3 });
    try {
      const jar = s.resolve(`versions/${version}/server-${version}.jar`);
      let listJar = null;
      if (await h.exists(jar)) {
        // Vanilla bundler jar: the bundler picks the main class from a system property.
        if ((await gen(`${q(java)} -DbundlerMainClass=net.minecraft.data.Main -jar ${q(jar)}`)).code === 0) listJar = `${tmp}/versions/${version}/server-${version}.jar`;
        // Unbundled jar (what Fabric keeps): put the libraries next to it on the classpath.
        else if ((await gen(`${q(java)} -cp "${jar}:$(find ${q(s.resolve('libraries'))} -name '*.jar' 2>/dev/null | grep -Ev '${LOADER_LIBS}' | tr '\\n' ':')" net.minecraft.data.Main`)).code === 0) listJar = jar;
      }
      if (!listJar) {
        // Fresh vanilla server jar from Mojang, downloaded on the host.
        const dl = await mojangServerJar(version);
        const fetchCmd = `if command -v curl >/dev/null; then curl -fsSL -A ${q(UA)} -o server.jar ${q(dl.url)}; else wget -q -O server.jar ${q(dl.url)}; fi`;
        await h.sh(`cd ${q(tmp)} && ${fetchCmd}`, { timeout: 10 * 60e3 });
        const sum = (await h.sh(`cd ${q(tmp)} && sha1sum server.jar`)).split(/\s/)[0];
        if (dl.sha1 && sum !== dl.sha1) throw new Error('downloaded server jar has the wrong checksum');
        const r = await gen(`${q(java)} -DbundlerMainClass=net.minecraft.data.Main -jar server.jar`);
        if (r.code !== 0) {
          const logTail = await h.sh(`tail -n 5 ${q(tmp + '/gen.log')}`).catch(() => '');
          throw new Error(`data generator failed: ${logTail.trim().split('\n').pop() || `exit ${r.code}`}`);
        }
        listJar = `${tmp}/versions/${version}/server-${version}.jar`;
        if (!(await h.exists(listJar))) listJar = `${tmp}/server.jar`;
      }
      const [commandsBuf, registriesBuf] = await Promise.all([h.readFile(`${tmp}/out/reports/commands.json`), h.readFile(`${tmp}/out/reports/registries.json`)]);
      // File list of the jar's built-in datapack → ids of data-driven registries (enchantments, biomes…) and tags.
      const jdir = path.posix.dirname(java);
      const listing = await h.sh(`J=${q(listJar)}; { unzip -Z1 "$J" 2>/dev/null || ${q(jdir + '/jar')} tf "$J" 2>/dev/null || python3 -c 'import sys,zipfile;print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))' "$J"; } | grep -E '^data/[a-z0-9_.-]+/.+\\.json$'`, { timeout: 120000 }).catch(() => '');
      const regs = {};
      for (const [name, reg] of Object.entries(JSON.parse(registriesBuf.toString('utf8')))) regs[name] = Object.keys(reg.entries || {}).sort();
      const { registries: dataRegs, tags } = parseDataListing(listing);
      for (const [name, ids] of Object.entries(dataRegs)) if (!regs[name]) regs[name] = ids;
      const result = { version, commands: JSON.parse(commandsBuf.toString('utf8')), registries: regs, tags };
      const dir = path.join(cacheRoot, version);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'commands.json'), JSON.stringify(result.commands));
      fs.writeFileSync(path.join(dir, 'registries.json'), JSON.stringify(regs));
      fs.writeFileSync(path.join(dir, 'tags.json'), JSON.stringify(tags));
      console.log(`[${s.id}] reports for ${version} generated in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      return result;
    } finally {
      h.run(`rm -rf -- ${q(tmp)}`).catch(() => {});
    }
  }

  async function mojangServerJar(version) {
    const res = await fetch(MANIFEST, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`Mojang version list: HTTP ${res.status}`);
    const v = (await res.json()).versions.find((x) => x.id === version);
    if (!v) throw new Error(`Mojang has no version ${version}`);
    const meta = await (await fetch(v.url, { headers: { 'User-Agent': UA } })).json();
    if (!meta.downloads?.server?.url) throw new Error(`no server download for ${version}`);
    return { url: meta.downloads.server.url, sha1: meta.downloads.server.sha1 };
  }

  ctx.services.reports = { get, detectVersion };

  // Warm the cache in the background once a server's version is known, so autocomplete is ready on first use.
  const warm = (s) => setTimeout(() => { if (s.status.version) get(s).catch(() => {}); }, 20000).unref();
  for (const s of servers.values()) { warm(s); s.on('service', (e) => { if (e.to === 'active') setTimeout(() => warm(s), 30000).unref(); }); }

  // Root commands added by mods/plugins (not in the vanilla report) from the server's own `help` output.
  const helpCache = new Map(); // sid → { at, roots }
  async function extraRoots(s, vanilla) {
    const c = helpCache.get(s.id);
    if (c && Date.now() - c.at < 5 * 60e3 && c.since === s.status.service.since) return c.roots;
    const text = await s.query('help');
    if (text == null) return c?.roots || {};
    const roots = {};
    for (const usage of splitHelp(text)) {
      const name = usage.split(' ')[0];
      if (!name || vanilla[name] || roots[name]) continue;
      roots[name] = usageToNode(usage.slice(name.length).trim());
    }
    helpCache.set(s.id, { at: Date.now(), since: s.status.service.since, roots });
    return roots;
  }

  app.get('/api/servers/:sid/reports/commands', async ({ params, req, res }) => {
    const s = server(params);
    const r = await get(s);
    r.compact ??= compactTree(r.commands);
    const extra = await extraRoots(s, r.compact.c).catch(() => ({}));
    const tree = Object.keys(extra).length ? { ...r.compact, c: { ...r.compact.c, ...extra } } : r.compact;
    sendJson(req, res, { version: r.version, tree, extra: Object.keys(extra).sort() });
  });

  app.get('/api/servers/:sid/reports/registries', async ({ params }) => {
    const r = await get(server(params));
    return { version: r.version, registries: Object.keys(r.registries).map(short).sort(), tags: Object.keys(r.tags).map(short).sort() };
  });

  // Sorted id list of one registry: item, entity_type, mob_effect, enchantment, game_rule, worldgen/biome, dimension…
  // ?tags=1 appends the registry's tags (#minecraft:logs).
  app.get('/api/servers/:sid/reports/registry/:name', async ({ params, query, req, res }) => {
    const s = server(params);
    let name = String(params.name).replace(/\./g, '/');
    if (!name.includes(':')) name = `minecraft:${name}`;
    if (name === 'minecraft:dimension') return sendJson(req, res, await dimensions(s));
    const r = await get(s);
    const ids = r.registries[name];
    if (!ids) throw new HttpError(404, `no registry ${short(name)}`);
    sendJson(req, res, query.tags ? [...ids, ...(r.tags[name] || [])] : ids);
  });

  async function dimensions(s) {
    const level = s.props['level-name'] || 'world';
    const out = await s.host.sh(`cd ${q(s.resolve(level))} 2>/dev/null && for d in dimensions/*/*; do [ -d "$d" ] && echo "$d"; done`).catch(() => '');
    const dims = new Set(['minecraft:overworld', 'minecraft:the_nether', 'minecraft:the_end']);
    for (const l of out.split('\n')) { const m = l.match(/^dimensions\/([a-z0-9_.-]+)\/([a-z0-9_.\/-]+)$/); if (m) dims.add(`${m[1]}:${m[2]}`); }
    return [...dims];
  }
  ctx.services.reports.dimensions = dimensions;

  // ---------- recent console events (owner commands, RCON replies, system notes) ----------
  // The log has its own backlog (GET /log); this keeps the console lines so they survive a page reload.
  const recent = new Map(); // sid → [{ t, kind, text, source }]
  for (const s of servers.values()) {
    recent.set(s.id, []);
    s.on('console', (e) => { const r = recent.get(s.id); r.push({ ...e, text: String(e.text ?? '').slice(0, 20000) }); if (r.length > 300) r.splice(0, r.length - 300); });
  }
  app.get('/api/servers/:sid/console/recent', ({ params, query }) => {
    const since = Number(query.since) || 0;
    return recent.get(server(params).id).filter((e) => e.t > since);
  });

  // ---------- history + pins ----------
  for (const s of servers.values()) {
    s.on('console', (e) => {
      if (e.kind !== 'cmd' || e.source !== 'console') return;
      const last = db.prepare('SELECT command FROM console_history WHERE server = ? ORDER BY id DESC LIMIT 1').get(s.id);
      if (last?.command === e.text) return;
      db.prepare('INSERT INTO console_history (server, ts, command) VALUES (?, ?, ?)').run(s.id, e.t || Date.now(), e.text);
    });
  }
  // prune now and then: keep the newest 2000 per server
  const prune = () => { for (const s of servers.values()) db.prepare('DELETE FROM console_history WHERE server = ? AND id <= (SELECT id FROM console_history WHERE server = ? ORDER BY id DESC LIMIT 1 OFFSET 2000)').run(s.id, s.id); };
  prune(); setInterval(prune, 6 * 3600e3).unref();

  // Newest first, consecutive duplicates already folded. ?unique=1 keeps only the latest use of each command.
  app.get('/api/servers/:sid/console/history', ({ params, query }) => {
    const s = server(params);
    const limit = Math.min(Number(query.limit) || 300, 2000);
    if (query.unique) return db.prepare('SELECT command, MAX(ts) AS ts, COUNT(*) AS uses FROM console_history WHERE server = ? GROUP BY command ORDER BY MAX(id) DESC LIMIT ?').all(s.id, limit);
    return db.prepare('SELECT command, ts FROM console_history WHERE server = ? ORDER BY id DESC LIMIT ?').all(s.id, limit);
  });
  app.delete('/api/servers/:sid/console/history', ({ params }) => {
    const s = server(params);
    db.prepare('DELETE FROM console_history WHERE server = ?').run(s.id);
    db.audit(s.id, 'console:history-clear');
    return { ok: true };
  });

  const DEFAULT_PINS = [{ command: 'list' }, { command: 'save-all' }, { command: 'tick query' }, { command: 'weather clear' }, { command: 'time set day' }];
  app.get('/api/servers/:sid/console/pins', ({ params }) => db.getKv(server(params).id, 'console:pins', DEFAULT_PINS));
  app.put('/api/servers/:sid/console/pins', ({ params, body }) => {
    const s = server(params);
    if (!Array.isArray(body?.pins)) throw new HttpError(400, 'pins must be a list');
    const pins = body.pins.slice(0, 40).map((p) => ({ command: String(p.command || '').trim().replace(/^\//, '').slice(0, 500), label: p.label ? String(p.label).slice(0, 40) : undefined }))
      .filter((p) => p.command);
    db.setKv(s.id, 'console:pins', pins);
    return pins;
  });

  // ---------- old log files ----------
  app.get('/api/servers/:sid/logs', async ({ params }) => {
    const s = server(params);
    const out = await s.host.sh(`cd ${q(s.resolve('logs'))} 2>/dev/null && find . -maxdepth 1 -type f \\( -name '*.log' -o -name '*.log.gz' \\) -printf '%f\\t%s\\t%T@\\n'`).catch(() => '');
    return out.split('\n').filter(Boolean).map((l) => { const [name, size, mtime] = l.split('\t'); return { name, size: Number(size), mtime: Math.round(Number(mtime) * 1000), gz: name.endsWith('.gz') }; })
      .filter((f) => LOG_FILE_RE.test(f.name))
      .sort((a, b) => (a.name === 'latest.log' ? -1 : b.name === 'latest.log' ? 1 : b.mtime - a.mtime || b.name.localeCompare(a.name)));
  });

  // Read one log: ?q= (case-insensitive substring), ?level=WARN|ERROR (that level or worse), ?offset=&limit= (lines).
  app.get('/api/servers/:sid/logs/:file', async ({ params, query }) => {
    const s = server(params);
    const file = logPath(s, params.file);
    const limit = Math.max(1, Math.min(Number(query.limit) || 5000, 20000));
    const offset = Math.max(0, Number(query.offset) || 0);
    const needle = String(query.q || '').slice(0, 200);
    const level = { WARN: 'WARN|ERROR|FATAL', ERROR: 'ERROR|FATAL' }[String(query.level || '').toUpperCase()];
    let filter = '';
    if (needle) filter += ` | grep -n -i -F -e ${q(needle)}`;
    else filter += ` | grep -n ''`;
    if (level) filter += ` | grep -E ${q(`^[0-9]+:\\[[0-9:]+\\] \\[[^]]*/(${level})\\]`)}`;
    const cmd = `zcat -f -- ${q(file)}${filter} | awk -v o=${offset} -v l=${limit} 'NR>o && NR<=o+l { print } END { print NR > "/dev/stderr" }'`;
    const r = await s.host.run(cmd, { timeout: 60000 });
    if (r.code !== 0 && !r.stdout.length) throw new HttpError(500, r.stderr.trim().split('\n').pop() || 'cannot read the log');
    const total = Number(r.stderr.trim().split('\n').pop()) || 0;
    let prev = 'INFO';
    const lines = r.stdout.toString('utf8').split('\n').filter((l) => l !== '').map((l) => {
      const i = l.indexOf(':'); const n = Number(l.slice(0, i)); const raw = l.slice(i + 1);
      const p = parseLogLine(raw, prev); if (!p.cont) prev = p.level;
      return { n, raw, ...p };
    });
    return { file: params.file, total, offset, limit, lines, more: offset + lines.length < total };
  });

  // Download a log as stored (?plain=1 decompresses .gz).
  app.get('/api/servers/:sid/logs/:file/download', (c) => {
    const s = server(c.params);
    const file = logPath(s, c.params.file);
    const plain = c.query.plain && file.endsWith('.gz');
    const child = s.host.stream(plain ? `zcat -- ${q(file)}` : `cat -- ${q(file)}`);
    return download(c, child, plain ? c.params.file.replace(/\.gz$/, '') : c.params.file, file.endsWith('.gz') && !plain ? 'application/gzip' : 'text/plain; charset=utf-8');
  });

  function logPath(s, name) {
    if (!LOG_FILE_RE.test(name)) throw new HttpError(400, 'bad log file name');
    return s.resolve(`logs/${name}`);
  }
}

// ---------- helpers (exported for tests) ----------

const short = (id) => String(id).replace(/^minecraft:/, '');

// JSON with gzip + ETag (the command tree is a few hundred KB).
function sendJson(req, res, data) {
  const body = Buffer.from(JSON.stringify(data));
  const etag = `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 20)}"`;
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag }); return res.end(); }
  const headers = { 'Content-Type': 'application/json; charset=utf-8', ETag: etag, 'Cache-Control': 'private, no-cache' };
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '') && body.length > 2048) {
    res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    return res.end(zlib.gzipSync(body, { level: 6 }));
  }
  res.writeHead(200, headers); res.end(body);
}

// data/<ns>/<registry path>/<id path>.json → registry ids; data/<ns>/tags/<registry>/<tag>.json → tags.
// Registry folders are one segment, two under worldgen/ (worldgen/biome).
export function parseDataListing(text) {
  const registries = {}; const tags = {};
  const add = (map, reg, id) => (map[reg] ||= new Set()).add(id);
  for (const line of String(text).split('\n')) {
    const m = line.trim().match(/^data\/([a-z0-9_.-]+)\/(.+)\.json$/);
    if (!m) continue;
    const ns = m[1]; let parts = m[2].split('/');
    const isTag = parts[0] === 'tags'; if (isTag) parts = parts.slice(1);
    const n = parts[0] === 'worldgen' ? 2 : 1;
    if (parts.length <= n) continue;
    const reg = `minecraft:${parts.slice(0, n).join('/')}`;
    const id = `${ns}:${parts.slice(n).join('/')}`;
    if (isTag) add(tags, reg, `#${id}`); else add(registries, reg, id);
  }
  const done = (map) => Object.fromEntries(Object.entries(map).map(([k, v]) => [k, [...v].sort()]));
  return { registries: done(registries), tags: done(tags) };
}

// Brigadier report → compact tree for the browser:
//   { c: { name: node }, x: 1 executable, r: [redirect path] ([] = root), p: 'entity' parser, o: { parser props }, s: suggestion }
export function compactTree(node) {
  const out = {};
  if (node.type === 'argument') {
    const { type, ...props } = node.argument || { type: node.parser };
    out.p = String(type || 'string').replace(/^minecraft:/, '').replace(/^brigadier:/, '');
    if (node.properties) Object.assign(props, node.properties);
    if (Object.keys(props).length) out.o = props;
    if (node.custom_suggestion) {
      const cs = node.custom_suggestion;
      out.s = cs.type === 'minecraft:literal' && Array.isArray(cs.values) ? cs.values : String(cs.type).replace(/^minecraft:/, '');
    }
  }
  if (node.executable) out.x = 1;
  if (node.redirect) out.r = node.redirect;
  if (node.children && Object.keys(node.children).length) {
    out.c = {};
    for (const [k, v] of Object.entries(node.children)) out.c[k] = compactTree(v);
  }
  return out;
}

// RCON concatenates help lines without separators: "/advancement (grant|revoke)/attribute <target> …".
export function splitHelp(text) {
  return String(text).split(/(?:^|\n)\/|\/(?=[a-z0-9_.:-]+(?: |$|\/))/i).map((x) => x.trim()).filter((x) => x && /^[a-z0-9_.:-]+/i.test(x));
}

// Smart-usage string ("(start|stop) [<seconds>]") → approximate compact subtree. Marked h: 1 (from help).
export function usageToNode(usage) {
  const tokens = tokenizeUsage(usage);
  const root = { h: 1 };
  let frontier = [root];
  if (!tokens.length) { root.x = 1; return root; }
  for (const tok of tokens) {
    let t = tok; let optional = false;
    if (/^\[.*\]$/.test(t)) { optional = true; t = t.slice(1, -1); }
    if (optional) frontier.forEach((n) => { n.x = 1; });
    const alts = /^\(.*\)$/.test(t) ? splitTop(t.slice(1, -1), '|') : optional ? splitTop(t, '|') : [t];
    const next = [];
    for (const n of frontier) {
      n.c ||= {};
      for (const a of alts) {
        const arg = a.match(/^<([^>]+)>$/);
        const key = arg ? arg[1] : a.split(' ')[0];
        if (!key || /[<>()[\]|]/.test(key)) continue;
        const child = n.c[key] || (n.c[key] = arg ? { p: 'string', h: 1 } : { h: 1 });
        next.push(child);
      }
    }
    if (!next.length) break;
    frontier = next;
  }
  frontier.forEach((n) => { n.x = 1; });
  return root;
}

function tokenizeUsage(s) {
  const out = []; let depth = 0; let cur = '';
  for (const ch of String(s)) {
    if ('([<'.includes(ch)) depth++;
    if (')]>'.includes(ch)) depth = Math.max(0, depth - 1);
    if (ch === ' ' && depth === 0) { if (cur) out.push(cur); cur = ''; } else cur += ch;
  }
  if (cur) out.push(cur);
  return out.filter((t) => t !== '->' && t !== '...');
}
function splitTop(s, sep) {
  const out = []; let depth = 0; let cur = '';
  for (const ch of s) {
    if ('([<'.includes(ch)) depth++;
    if (')]>'.includes(ch)) depth--;
    if (ch === sep && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}
