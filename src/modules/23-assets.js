// Item/block icons, effect icons, HUD sprites and English names. Textures aren't in the server jar, so on first use
// this downloads the client jar for the server's Minecraft version from Mojang (on the dashboard machine, sha1
// checked), extracts textures/models/item definitions/lang into dataDir/cache/assets/<version>/ and drops the jar.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from '../http.js';
import { Zip } from '../zip.js';
import { makeIconRenderer, placeholderIcon } from '../itemicon.js';

const MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const ICONS = 3; // bump when the icon renderer changes (rendered icons are cached per version)
const UA = { 'User-Agent': 'spawnpoint/0.1 (github.com/Tjabooo/spawnpoint)' };
const KEEP = /^assets\/minecraft\/(textures\/(item|block|mob_effect|entity|gui\/sprites\/hud|gui\/sprites\/container)\/.+\.png|models\/(item|block)\/.+\.json|items\/.+\.json|lang\/en_us\.json)$/;
const LANG_KEEP = /^(item|block|enchantment|effect|entity|advancements|biome|gamerule|stat|stat_type|attribute\.name|potion|container|subtitles\.entity\.player)\.|^(gameMode|options\.difficulty)\./;

export default function assets(ctx) {
  const { app, db, servers } = ctx;
  const root = path.join(ctx.dataDir, 'cache', 'assets');
  fs.mkdirSync(root, { recursive: true });
  const jobs = new Map();       // version → { promise, progress, error }
  const renderers = new Map();  // version → renderer
  const placeholder = placeholderIcon();
  let manifest = null;

  const valid = (v) => /^[A-Za-z0-9._ -]{1,40}$/.test(v || '');
  const dirOf = (v) => path.join(root, v.replace(/[^A-Za-z0-9._-]/g, '_'));
  const FORMAT = 2; // bump when KEEP or the icon renderer changes: old caches are re-extracted
  const ready = (v) => { try { return JSON.parse(fs.readFileSync(path.join(dirOf(v), '.complete'), 'utf8')).format === FORMAT; } catch { return false; } };

  // Which version to use: ?v=, else what the servers run, else the last one we knew, else the newest release.
  async function pickVersion(v) {
    if (valid(v)) return v;
    const running = [...servers.values()].map((s) => s.status.version).filter(valid);
    if (running.length) { if (db.getKv('_', 'assets:version') !== running[0]) db.setKv('_', 'assets:version', running[0]); return running[0]; }
    const last = db.getKv('_', 'assets:version');
    if (last) return last;
    const done = fs.readdirSync(root).filter((d) => ready(d));
    if (done.length) return done.sort().at(-1);
    return (await getManifest()).latest.release;
  }
  async function getManifest() {
    if (manifest && Date.now() - manifest.at < 3600e3) return manifest.data;
    const r = await fetch(MANIFEST, { headers: UA });
    if (!r.ok) throw new Error(`Mojang version list: HTTP ${r.status}`);
    manifest = { at: Date.now(), data: await r.json() };
    return manifest.data;
  }

  function prepare(version) {
    if (ready(version)) return Promise.resolve();
    if (jobs.has(version) && !jobs.get(version).error) return jobs.get(version).promise;
    // one download at a time: chain onto whatever is running
    const prev = [...jobs.values()].find((j) => !j.done)?.promise || Promise.resolve();
    const job = { progress: 0, error: null, done: false, phase: 'queued' };
    job.promise = prev.catch(() => {}).then(async () => {
      const m = await getManifest();
      const entry = m.versions.find((x) => x.id === version);
      if (!entry) throw new Error(`Mojang has no Minecraft version called ${version}`);
      job.phase = 'metadata';
      const vj = await (await fetch(entry.url, { headers: UA })).json();
      const dl = vj.downloads?.client;
      if (!dl?.url) throw new Error(`no client download for ${version}`);
      job.phase = 'downloading';
      const res = await fetch(dl.url, { headers: UA });
      if (!res.ok) throw new Error(`client jar download failed: HTTP ${res.status}`);
      const total = Number(res.headers.get('content-length')) || dl.size || 0;
      const chunks = []; let got = 0;
      for await (const c of res.body) { chunks.push(c); got += c.length; job.progress = total ? got / total : 0; }
      const buf = Buffer.concat(chunks);
      const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
      if (dl.sha1 && sha1 !== dl.sha1) throw new Error('client jar checksum mismatch (download corrupted); try again');
      job.phase = 'extracting';
      const zip = new Zip(buf);
      const dir = dirOf(version); const tmp = `${dir}.tmp-${process.pid}`;
      fs.rmSync(tmp, { recursive: true, force: true });
      let n = 0;
      for (const name of zip.names()) {
        if (!KEEP.test(name)) continue;
        const rel = name.slice('assets/minecraft/'.length);
        let data = zip.read(name);
        if (rel === 'lang/en_us.json') {
          const all = JSON.parse(data.toString('utf8'));
          data = Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(all).filter(([k]) => LANG_KEEP.test(k)))));
        }
        fs.mkdirSync(path.join(tmp, path.dirname(rel)), { recursive: true });
        fs.writeFileSync(path.join(tmp, rel), data);
        n++;
      }
      fs.writeFileSync(path.join(tmp, '.complete'), JSON.stringify({ version, files: n, at: Date.now(), sha1, format: FORMAT }));
      fs.rmSync(dir, { recursive: true, force: true });
      fs.renameSync(tmp, dir);
      job.phase = 'ready';
    }).then(() => { job.done = true; jobs.delete(version); }, (e) => { job.done = true; job.error = e.message; job.phase = 'failed'; throw e; });
    jobs.set(version, job);
    return job.promise;
  }

  function renderer(version) {
    if (!renderers.has(version)) {
      const dir = dirOf(version);
      renderers.set(version, makeIconRenderer((rel) => {
        const f = path.join(dir, rel);
        if (!f.startsWith(dir + path.sep)) return null;
        try { return fs.readFileSync(f); } catch { return null; }
      }));
    }
    return renderers.get(version);
  }

  const png = (res, buf, { cache = true } = {}) => {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': cache ? 'public, max-age=604800, immutable' : 'no-store', 'Content-Length': buf.length });
    res.end(buf);
  };

  // Resolves the version and makes sure assets exist; while they download, image routes answer with a placeholder.
  async function ensure(query) {
    const v = await pickVersion(query.v);
    if (ready(v)) return { v, ok: true };
    prepare(v).catch((e) => console.warn(`assets ${v}: ${e.message}`));
    return { v, ok: false };
  }

  app.get('/api/assets/status', async ({ query }) => {
    let v; try { v = await pickVersion(query.v); } catch (e) { return { version: null, ready: false, error: e.message }; }
    const job = jobs.get(v);
    if (!ready(v) && !job && query.start === '1') prepare(v).catch(() => {});
    const j = jobs.get(v);
    return { version: v, ready: ready(v), phase: j?.phase || (ready(v) ? 'ready' : 'idle'), progress: j?.progress ?? (ready(v) ? 1 : 0), error: j?.error || null };
  });

  app.post('/api/assets/prepare', async ({ body }) => {
    const v = await pickVersion(body?.version);
    jobs.get(v)?.error && jobs.delete(v);
    prepare(v).catch(() => {});
    return { version: v, started: true };
  });

  app.get('/api/assets/item/:id', async ({ params, query, res }) => {
    const id = params.id.replace(/\.png$/i, '').toLowerCase();
    if (!/^([a-z0-9_.-]+:)?[a-z0-9_./-]+$/.test(id) || id.includes('..')) throw new HttpError(400, 'bad item id');
    const { v, ok } = await ensure(query).catch(() => ({ ok: false }));
    if (!ok) return png(res, placeholder, { cache: false });
    const file = path.join(dirOf(v), `icons-${ICONS}`, `${id.replace(/^minecraft:/, '').replace(/[/:]/g, '__')}.png`);
    try { return png(res, fs.readFileSync(file)); } catch { /* not rendered yet */ }
    let out = null;
    try { out = renderer(v).render(id); } catch (e) { console.warn(`icon ${id}: ${e.message}`); }
    if (!out) return png(res, placeholder, { cache: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, out);
    return png(res, out);
  });

  // Raw textures (effect icons, HUD hearts/food, GUI sprites): /api/assets/texture/mob_effect/speed.png
  app.get('/api/assets/texture/*', async ({ params, query, res }) => {
    const rel = String(params.rest || '').replace(/^\/+/, '');
    if (!/^[a-z0-9_./-]+\.png$/.test(rel) || rel.includes('..')) throw new HttpError(400, 'bad texture path');
    const { v, ok } = await ensure(query).catch(() => ({ ok: false }));
    if (!ok) return png(res, placeholder, { cache: false });
    try { return png(res, fs.readFileSync(path.join(dirOf(v), 'textures', rel))); } catch { throw new HttpError(404, 'no such texture'); }
  });

  // English names for items, blocks, enchantments, effects, entities, advancements...
  app.get('/api/assets/lang', async ({ query, res }) => {
    const { v, ok } = await ensure(query);
    if (!ok) throw new HttpError(503, 'game assets are still downloading');
    const buf = fs.readFileSync(path.join(dirOf(v), 'lang', 'en_us.json'));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
    res.end(buf);
  });

  // Every item id of that version (fallback for autocomplete when the data-generator reports aren't available)
  app.get('/api/assets/items', async ({ query }) => {
    const { v, ok } = await ensure(query);
    if (!ok) throw new HttpError(503, 'game assets are still downloading');
    const dir = path.join(dirOf(v), 'items');
    const ids = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => `minecraft:${f.slice(0, -5)}`)
      : fs.readdirSync(path.join(dirOf(v), 'models', 'item')).filter((f) => f.endsWith('.json')).map((f) => `minecraft:${f.slice(0, -5)}`);
    return { version: v, items: ids.sort() };
  });
}
