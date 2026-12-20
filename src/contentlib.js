// Shared helpers for the content modules (mods, modpacks, versions): read mod metadata out of jars that live on the
// server's host, download files on the host with hash checks, list folders, hash files.
import path from 'node:path';
import { q } from './host.js';
import { readZip, zipDirectoryInfo, parseCentralDirectory, inflateEntry } from './ziputil.js';
import { USER_AGENT } from './modrinth.js';

const WHOLE_LIMIT = 12 * 1024 * 1024; // read smaller jars in one go; bigger ones by byte ranges

function readRange(host, abs, offset, length) {
  return host.run(`tail -c +${offset + 1} -- ${q(abs)} | head -c ${length}`, { timeout: 30000 }).then((r) => {
    if (r.code && !r.stdout.length) throw new Error(r.stderr.trim() || `cannot read ${abs}`);
    return r.stdout;
  });
}

// Open a zip on the host. Returns { names(), has(n), read(n) → Promise<Buffer|null> }.
export async function openHostZip(host, abs, size) {
  if (size == null) size = Number((await host.sh(`stat -c %s -- ${q(abs)}`)).trim());
  if (size <= WHOLE_LIMIT) {
    const z = readZip(await host.readFile(abs));
    return { names: z.names, has: z.has, read: async (n) => z.read(n), entries: z.entries };
  }
  const tailLen = Math.min(size, 65557 + 1024);
  const tail = await readRange(host, abs, size - tailLen, tailLen);
  const info = zipDirectoryInfo(tail, size - tailLen);
  const cdStartInTail = info.cdOffset - (size - tailLen);
  const cd = cdStartInTail >= 0 ? tail.subarray(cdStartInTail, cdStartInTail + info.cdSize) : await readRange(host, abs, info.cdOffset, info.cdSize);
  const entries = parseCentralDirectory(cd);
  const byName = new Map(entries.map((e) => [e.name, e]));
  return {
    entries, names: () => entries.map((e) => e.name), has: (n) => byName.has(n),
    async read(n) {
      const e = byName.get(n); if (!e) return null;
      const local = await readRange(host, abs, e.offset, 30 + 1024 + e.name.length + e.compSize);
      return inflateEntry(local, e);
    },
  };
}

// Lenient JSON: fabric.mod.json files sometimes carry comments, trailing commas or raw newlines in strings.
export function looseJson(text) {
  try { return JSON.parse(text); } catch { /* try harder */ }
  let s = '', inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === '\\') { s += c + (text[++i] ?? ''); continue; }
      if (c === '"') inStr = false;
      if (c === '\n') { s += '\\n'; continue; }
      if (c === '\r' || c === '\t') { s += c === '\t' ? '\\t' : ''; continue; }
      s += c; continue;
    }
    if (c === '"') { inStr = true; s += c; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i + 2); if (i < 0) break; i++; continue; }
    s += c;
  }
  return JSON.parse(s.replace(/,(\s*[}\]])/g, '$1'));
}

// Minimal TOML reader for (neo)forge mods.toml: top-level keys, [[mods]], [[dependencies.<id>]], strings/'''multi'''/arrays/bools.
export function miniToml(text) {
  const root = {}; let cur = root;
  const lines = text.replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    let m;
    if ((m = line.match(/^\[\[\s*([^\]]+?)\s*\]\]/))) {
      const keys = m[1].split('.').map((k) => k.replace(/^["']|["']$/g, ''));
      let o = root; for (const k of keys.slice(0, -1)) o = (o[k] ??= {});
      const last = keys.at(-1); (o[last] ??= []).push(cur = {}); continue;
    }
    if ((m = line.match(/^\[\s*([^\]]+?)\s*\]/))) {
      const keys = m[1].split('.').map((k) => k.replace(/^["']|["']$/g, ''));
      let o = root; for (const k of keys) o = (o[k] ??= {});
      cur = o; continue;
    }
    if (!(m = line.match(/^([A-Za-z0-9_.\-"']+)\s*=\s*(.*)$/))) continue;
    const key = m[1].replace(/^["']|["']$/g, ''); let raw = m[2];
    const multi = raw.match(/^('''|""")/);
    if (multi) {
      const delim = multi[1]; let body = raw.slice(3);
      while (!body.includes(delim) && i + 1 < lines.length) body += '\n' + lines[++i];
      cur[key] = body.slice(0, body.indexOf(delim)).replace(/^\n/, ''); continue;
    }
    cur[key] = tomlValue(raw);
  }
  return root;
}
function tomlValue(raw) {
  raw = raw.trim();
  if (raw.startsWith('"')) { const m = raw.match(/^"((?:[^"\\]|\\.)*)"/); return m ? JSON.parse(`"${m[1]}"`) : raw; }
  if (raw.startsWith("'")) { const m = raw.match(/^'([^']*)'/); return m ? m[1] : raw; }
  if (raw.startsWith('[')) { const inner = raw.slice(1, raw.lastIndexOf(']')); return inner.split(',').map((s) => s.trim()).filter(Boolean).map(tomlValue); }
  const v = raw.replace(/\s+#.*$/, '');
  if (v === 'true' || v === 'false') return v === 'true';
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}

const authorName = (a) => (typeof a === 'string' ? a : a?.name) || null;

// Read mod metadata from an opened zip. Returns null when it isn't a mod jar.
export async function readModMeta(zip) {
  let text;
  if ((text = await zip.read('fabric.mod.json'))) {
    const j = looseJson(text.toString('utf8').replace(/^﻿/, ''));
    const icon = typeof j.icon === 'string' ? j.icon : j.icon && typeof j.icon === 'object' ? Object.entries(j.icon).sort((a, b) => Number(b[0]) - Number(a[0]))[0]?.[1] : null;
    return {
      loader: 'fabric', id: j.id, name: j.name || j.id, version: String(j.version ?? ''), description: j.description || '',
      authors: (j.authors || []).map(authorName).filter(Boolean), icon: icon ? icon.replace(/^\//, '') : null,
      environment: j.environment || '*', depends: Object.keys(j.depends || {}), recommends: Object.keys(j.recommends || j.suggests || {}), ranges: j.depends || {}, v: 2,
      homepage: j.contact?.homepage || j.contact?.sources || null, license: Array.isArray(j.license) ? j.license.join(', ') : j.license || null,
    };
  }
  if ((text = await zip.read('quilt.mod.json'))) {
    const j = looseJson(text.toString('utf8'));
    const l = j.quilt_loader || {}; const md = l.metadata || {};
    const icon = typeof md.icon === 'string' ? md.icon : md.icon && Object.values(md.icon).at(-1);
    return {
      loader: 'quilt', id: l.id, name: md.name || l.id, version: String(l.version ?? ''), description: md.description || '',
      authors: Object.keys(md.contributors || {}), icon: icon ? icon.replace(/^\//, '') : null,
      environment: j.minecraft?.environment === 'dedicated_server' ? 'server' : j.minecraft?.environment === 'client' ? 'client' : '*',
      depends: (l.depends || []).map((d) => (typeof d === 'string' ? d : d.id)).filter(Boolean), recommends: [],
      homepage: md.contact?.homepage || null, license: typeof md.license === 'string' ? md.license : null,
    };
  }
  for (const [file, loader] of [['META-INF/neoforge.mods.toml', 'neoforge'], ['META-INF/mods.toml', 'forge']]) {
    if (!(text = await zip.read(file))) continue;
    const t = miniToml(text.toString('utf8'));
    const m = t.mods?.[0] || {};
    let version = String(m.version ?? '');
    if (version.includes('${file.jarVersion}')) {
      const mf = (await zip.read('META-INF/MANIFEST.MF'))?.toString('utf8') || '';
      version = mf.match(/Implementation-Version:\s*(\S+)/)?.[1] || version;
    }
    const deps = (t.dependencies?.[m.modId] || []).filter((d) => d.mandatory === true || d.type === 'required').map((d) => d.modId).filter(Boolean);
    return {
      loader, id: m.modId, name: m.displayName || m.modId, version, description: (m.description || '').trim(),
      authors: typeof m.authors === 'string' ? m.authors.split(/,\s*/) : [], icon: m.logoFile || null,
      environment: '*', depends: deps, recommends: [], homepage: m.displayURL || null, license: t.license || null,
    };
  }
  return null;
}

// Download a file on the host (curl, else wget) into dest, verify its hash, then move into place atomically.
export async function hostDownload(host, url, dest, { sha512, sha256, sha1, timeout = 600000 } = {}) {
  if (!/^https:\/\//.test(url)) throw new Error(`refusing non-https download: ${url}`);
  const tmp = `${dest}.spawnpoint-dl`;
  const algo = sha512 ? 'sha512' : sha256 ? 'sha256' : sha1 ? 'sha1' : null;
  const want = (sha512 || sha256 || sha1 || '').toLowerCase();
  const check = algo ? `h=$( (command -v ${algo}sum >/dev/null && ${algo}sum -- ${q(tmp)}) || openssl dgst -${algo} -r ${q(tmp)} ); h=\${h%% *}; [ "$h" = ${q(want)} ] || { rm -f -- ${q(tmp)}; echo "downloaded file does not match its ${algo} hash" >&2; exit 3; }; ` : '';
  const cmd = `set -e; mkdir -p -- ${q(path.posix.dirname(dest))}; `
    + `if command -v curl >/dev/null; then curl -fsSL --retry 2 --connect-timeout 20 -A ${q(USER_AGENT)} -o ${q(tmp)} ${q(url)}; `
    + `else wget -q -T 20 -U ${q(USER_AGENT)} -O ${q(tmp)} ${q(url)}; fi; ${check}mv -f -- ${q(tmp)} ${q(dest)}`;
  const r = await host.run(cmd, { timeout });
  if (r.code !== 0) {
    await host.run(`rm -f -- ${q(tmp)}`);
    const msg = r.stderr.trim().split('\n').pop() || `exit ${r.code}`;
    throw new Error(/curl: \(22\)/.test(msg) ? `download failed (${msg.replace(/^curl: \(22\)\s*/, '')})` : msg);
  }
}

// sha1 of files on the host: { [abs]: sha1 }
export async function hostSha1(host, files) {
  const out = {};
  for (let i = 0; i < files.length; i += 100) {
    const chunk = files.slice(i, i + 100);
    const r = await host.run(`sha1sum -- ${chunk.map(q).join(' ')}`, { timeout: 120000 });
    for (const line of r.stdout.toString('utf8').split('\n')) {
      const m = line.match(/^\\?([0-9a-f]{40})\s+\*?(.+)$/);
      if (m) out[m[2]] = m[1];
    }
  }
  return out;
}

// List regular files in a folder on the host: [{ name, size, mtime }] (mtime in ms). Missing folder → [].
export async function hostList(host, dir, { dirs = false } = {}) {
  const r = await host.run(`cd -- ${q(dir)} 2>/dev/null || exit 0; for f in * .[!.]*; do [ -${dirs ? 'e' : 'f'} "$f" ] || continue; stat -c '%F|%s|%Y|%n' -- "$f"; done`, { timeout: 30000 });
  return r.stdout.toString('utf8').split('\n').filter(Boolean).map((l) => {
    const [type, size, mtime, ...rest] = l.split('|');
    return { name: rest.join('|'), size: Number(size), mtime: Number(mtime) * 1000, dir: type === 'directory' };
  }).filter((f) => dirs || !f.dir);
}

// Mods compatible with a loader: Quilt runs Fabric mods too.
export const loadersFor = (loader) => (loader === 'quilt' ? ['quilt', 'fabric'] : loader ? [loader] : []);

// Run async tasks with limited concurrency; returns results in order.
export async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

// Make a filename safe for the mods folder.
export const safeFileName = (n) => String(n).replace(/[/\\\0]/g, '_').replace(/^\.+/, '').slice(0, 200);

// Packs sometimes mark a library "client only" although a server mod needs it. Given the installed mods' metadata and the
// skipped files, return the skipped ones something depends on (and what those need in turn). load(file) reads a skipped
// file's metadata; likely matches (by file name) are read first and reading stops once nothing is missing.
export async function neededSkipped(metas, skipped, load) {
  const flat = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  const have = new Set(metas.map((m) => m?.id).filter(Boolean));
  const missing = new Set();
  const want = (m) => { for (const d of m?.depends || []) if (!have.has(d) && !/^(minecraft|java|fabricloader|fabric|fabric-.*)$/.test(d)) missing.add(d); };
  metas.forEach(want);
  const seen = new Map(); const out = [];
  const read = async (f) => { if (!seen.has(f)) seen.set(f, await load(f)); return seen.get(f); };
  const find = async (id) => {
    const named = (f) => flat(path.posix.basename(f.path)).includes(flat(id));
    for (const f of [...skipped].sort((a, b) => named(b) - named(a))) { const m = await read(f); if (m?.id === id) return { f, m }; }
    return null;
  };
  for (const id of missing) { // the set grows while we add libraries
    if (have.has(id)) continue;
    const hit = await find(id);
    if (!hit || hit.m.environment === 'client') continue; // bundled inside another mod, or really client-only
    have.add(id); out.push({ ...hit.f, id }); want(hit.m);
  }
  return out;
}

// Does version satisfy a Fabric-style dependency range? Handles ">=1.2 <2", "~1.2", "^1.2", "1.2.x", "*", "=1.2" and
// arrays (any of). Unknown syntax counts as satisfied, so we only warn when we're sure.
export function satisfies(version, range) {
  if (range == null) return true;
  if (Array.isArray(range)) return !range.length || range.some((r) => satisfies(version, r));
  const parts = String(range).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return true;
  const num = (s) => String(s).split(/[-+]/)[0].split('.').map((x) => (x === 'x' || x === 'X' || x === '*' ? null : Number(x)));
  const cmp = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const x = a[i] ?? 0, y = b[i] ?? 0; if (x == null || y == null) return 0; if (x !== y) return x - y; } return 0; };
  const v = num(version);
  if (v.some((x) => Number.isNaN(x))) return true;
  return parts.every((p) => {
    const m = p.match(/^(>=|<=|>|<|=|~|\^)?(.+)$/);
    if (!m) return true;
    const op = m[1] || '='; const t = num(m[2]);
    if (m[2] === '*' ) return true;
    if (t.some((x) => Number.isNaN(x))) return true;
    const c = cmp(v, t);
    if (op === '>=') return c >= 0;
    if (op === '>') return c > 0;
    if (op === '<=') return c <= 0;
    if (op === '<') return c < 0;
    if (op === '~') return c >= 0 && v[0] === t[0] && (t.length < 2 || v[1] === t[1]);
    if (op === '^') return c >= 0 && v[0] === t[0];
    // "=" with wildcards: compare the given parts only
    return t.includes(null) ? t.every((x, i) => x == null || (v[i] ?? 0) === x) : c === 0;
  });
}
