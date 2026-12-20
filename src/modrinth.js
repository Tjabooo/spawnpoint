// Modrinth API v2 client (https://docs.modrinth.com/api/) plus Fabric meta and Mojang's version manifest.
// In-memory cache with TTLs, in-flight request sharing, and a polite retry on 429.
export const USER_AGENT = 'spawnpoint/0.1 (github.com/Tjabooo/spawnpoint)';
const API = 'https://api.modrinth.com/v2';
const FABRIC = 'https://meta.fabricmc.net/v2';
const MOJANG = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';

const MIN = 60e3;
const cache = new Map(); // key → { at, ttl, value }
const inflight = new Map();

export class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function fetchJson(url, { method = 'GET', body, ttl = 10 * MIN, key = url, retries = 2 } = {}) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.value;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(url, {
          method, headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
        });
      } catch (e) {
        if (attempt < retries) { await sleep(600 * (attempt + 1)); continue; }
        // serve stale data rather than failing when offline
        if (hit) return hit.value;
        throw new ApiError(502, `can't reach ${new URL(url).host}: ${e.cause?.code || e.message}`);
      }
      if (res.status === 429 && attempt < retries) { await sleep(Math.min(10, Number(res.headers.get('retry-after')) || 2) * 1000); continue; }
      if (res.status >= 500 && attempt < retries) { await sleep(800 * (attempt + 1)); continue; }
      const text = await res.text();
      let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      if (res.status === 404) throw new ApiError(404, 'not found on ' + new URL(url).host);
      if (!res.ok) { if (hit) return hit.value; throw new ApiError(502, `${new URL(url).host} said ${res.status}: ${data?.description || data?.error || text.slice(0, 120)}`); }
      cache.set(key, { at: Date.now(), ttl, value: data });
      if (cache.size > 4000) for (const k of [...cache.keys()].slice(0, 1000)) cache.delete(k);
      return data;
    }
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const qs = (o) => Object.entries(o).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(typeof v === 'string' ? v : JSON.stringify(v))}`).join('&');

export const modrinth = {
  // search({ query, facets: [[...]], index, offset, limit })
  search({ query = '', facets = [], index = 'relevance', offset = 0, limit = 20 } = {}) {
    return fetchJson(`${API}/search?${qs({ query, facets: facets.length ? facets : null, index, offset: String(offset), limit: String(limit) })}`, { ttl: 5 * MIN });
  },
  project(idOrSlug) { return fetchJson(`${API}/project/${encodeURIComponent(idOrSlug)}`, { ttl: 15 * MIN }); },
  async projects(ids) {
    ids = [...new Set(ids.filter(Boolean))];
    const out = [];
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100).sort();
      out.push(...await fetchJson(`${API}/projects?ids=${encodeURIComponent(JSON.stringify(chunk))}`, { ttl: 15 * MIN }));
    }
    return out;
  },
  // versions of a project, optionally filtered: { loaders: ['fabric'], game_versions: ['26.4.1'] }
  projectVersions(idOrSlug, { loaders, game_versions, include_changelog } = {}) {
    return fetchJson(`${API}/project/${encodeURIComponent(idOrSlug)}/version?${qs({ loaders, game_versions, include_changelog: include_changelog === false ? 'false' : null })}`, { ttl: 10 * MIN });
  },
  version(id) { return fetchJson(`${API}/version/${encodeURIComponent(id)}`, { ttl: 60 * MIN }); },
  async versions(ids) {
    ids = [...new Set(ids.filter(Boolean))];
    const out = [];
    for (let i = 0; i < ids.length; i += 100) out.push(...await fetchJson(`${API}/versions?ids=${encodeURIComponent(JSON.stringify(ids.slice(i, i + 100).sort()))}`, { ttl: 60 * MIN }));
    return out;
  },
  // hash → version object, for files Modrinth knows
  async versionFiles(hashes, algorithm = 'sha1') {
    hashes = [...new Set(hashes)].sort();
    if (!hashes.length) return {};
    const out = {};
    for (let i = 0; i < hashes.length; i += 200) {
      const chunk = hashes.slice(i, i + 200);
      Object.assign(out, await fetchJson(`${API}/version_files`, { method: 'POST', body: { hashes: chunk, algorithm }, key: `vf:${algorithm}:${chunk.join(',')}`, ttl: 60 * MIN }));
    }
    return out;
  },
  // hash → newest version matching loaders + game versions
  async versionFilesUpdate(hashes, { loaders, game_versions, algorithm = 'sha1', ttl = 20 * MIN }) {
    hashes = [...new Set(hashes)].sort();
    if (!hashes.length) return {};
    const out = {};
    for (let i = 0; i < hashes.length; i += 200) {
      const chunk = hashes.slice(i, i + 200);
      Object.assign(out, await fetchJson(`${API}/version_files/update`, { method: 'POST', body: { hashes: chunk, algorithm, loaders, game_versions }, key: `vfu:${loaders}:${game_versions}:${chunk.join(',')}`, ttl }));
    }
    return out;
  },
  categories() { return fetchJson(`${API}/tag/category`, { ttl: 24 * 60 * MIN }); },
  team(id) { return fetchJson(`${API}/team/${encodeURIComponent(id)}/members`, { ttl: 60 * MIN }); },
  dependencies(idOrSlug) { return fetchJson(`${API}/project/${encodeURIComponent(idOrSlug)}/dependencies`, { ttl: 30 * MIN }); },
  forget(prefix) { for (const k of cache.keys()) if (k.startsWith(prefix)) cache.delete(k); },
};

export const fabricMeta = {
  games() { return fetchJson(`${FABRIC}/versions/game`, { ttl: 30 * MIN }); },
  loaders() { return fetchJson(`${FABRIC}/versions/loader`, { ttl: 30 * MIN }); },
  installers() { return fetchJson(`${FABRIC}/versions/installer`, { ttl: 60 * MIN }); },
  // loaders that support a given game version: [{ loader: { version, stable }, intermediary, ... }]
  loadersFor(mc) { return fetchJson(`${FABRIC}/versions/loader/${encodeURIComponent(mc)}`, { ttl: 30 * MIN }); },
  serverJarUrl(mc, loader, installer) { return `${FABRIC}/versions/loader/${encodeURIComponent(mc)}/${encodeURIComponent(loader)}/${encodeURIComponent(installer)}/server/jar`; },
};

export const mojang = {
  manifest() { return fetchJson(MOJANG, { ttl: 30 * MIN }); },
};

// Pick the best stable installer: newest stable, else newest.
export async function bestInstaller() {
  const list = await fabricMeta.installers();
  return (list.find((i) => i.stable) || list[0])?.version;
}

// Compare Minecraft-style versions ("26.4.1" vs "26.4", "1.21.10", snapshots sort by manifest order elsewhere).
export function cmpVersion(a, b) {
  const pa = String(a).split(/[.+-]/), pb = String(b).split(/[.+-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i], y = pb[i];
    if (x === undefined) return /^\d+$/.test(y) ? -1 : 1; // "26.4" < "26.4.1"; "26.4" > "26.4-rc-1"
    if (y === undefined) return /^\d+$/.test(x) ? 1 : -1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) { if (Number(x) !== Number(y)) return Number(x) - Number(y); continue; }
    if (nx !== ny) return nx ? 1 : -1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// Release versions in the same series as mc ("26.4" and "26.4.1" are one series). Mods tagged for one patch release
// usually run on the others, and many authors don't re-tag for every patch.
export function seriesOf(mc) {
  const m = String(mc || '').match(/^(\d+\.\d+)(?:\.\d+)?$/);
  return m ? m[1] : null;
}
export async function seriesSiblings(mc) {
  const s = seriesOf(mc);
  if (!s) return [];
  const games = await fabricMeta.games().catch(() => []);
  const list = games.filter((g) => g.stable && (g.version === s || g.version.startsWith(s + '.'))).map((g) => g.version);
  return list.length ? list : [s];
}
