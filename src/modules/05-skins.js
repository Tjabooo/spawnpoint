// Player skins (for heads in the UI) and name ↔ UUID lookups via Mojang's public API, cached on disk.
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from '../http.js';

const DAY = 86400e3;
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const dashed = (u) => u.replace(/-/g, '').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5').toLowerCase();

export default function skins({ app, dataDir }) {
  const dir = path.join(dataDir, 'skins'); fs.mkdirSync(dir, { recursive: true });
  const profiles = new Map(); // lowercase name/uuid → { id, name, at } | { missing, at }
  const inflight = new Map();

  // Resolve a name or UUID to { id, name } (null if the account doesn't exist).
  async function profile(who) {
    const key = String(who).toLowerCase();
    const hit = profiles.get(key);
    if (hit && Date.now() - hit.at < (hit.missing ? 3600e3 : DAY)) return hit.missing ? null : hit;
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
      let res;
      if (UUID.test(who)) res = await fetch(`https://sessionserver.mojang.com/session/minecraft/profile/${who.replace(/-/g, '')}`);
      else if (/^[A-Za-z0-9_]{1,16}$/.test(who)) res = await fetch(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(who)}`);
      else throw new HttpError(400, 'not a player name or UUID');
      if (res.status === 204 || res.status === 404) { profiles.set(key, { missing: true, at: Date.now() }); return null; }
      if (!res.ok) throw new HttpError(502, `Mojang API: ${res.status}`);
      const j = await res.json();
      const out = { id: dashed(j.id), name: j.name, at: Date.now(), textures: null };
      const tex = j.properties?.find((x) => x.name === 'textures');
      if (tex) try { out.textures = JSON.parse(Buffer.from(tex.value, 'base64').toString('utf8')).textures; } catch {}
      profiles.set(key, out); profiles.set(out.id, out); profiles.set(out.name.toLowerCase(), out);
      return out;
    })().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  app.get('/api/profiles/:who', async ({ params }) => {
    const p = await profile(params.who);
    if (!p) throw new HttpError(404, `no Minecraft account called ${params.who}`);
    return { id: p.id, name: p.name };
  });

  app.get('/api/skins/:who', async ({ params, res }) => {
    const who = params.who;
    const file = path.join(dir, `${who.toLowerCase().replace(/[^a-z0-9_-]/g, '')}.png`);
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (st && Date.now() - st.mtimeMs < DAY) return sendPng(res, fs.readFileSync(file));
    try {
      let p = await profile(who);
      if (p && !p.textures && !UUID.test(who)) p = await profile(p.id); // name lookup has no textures; fetch the full profile
      if (p && !p.textures) { profiles.delete(p.id); p = await profile(p.id); }
      const url = p?.textures?.SKIN?.url;
      if (!url || !/^https?:\/\/textures\.minecraft\.net\//.test(url)) throw new HttpError(404, 'no skin');
      const r = await fetch(url.replace(/^http:/, 'https:'));
      if (!r.ok) throw new HttpError(502, 'skin download failed');
      const buf = Buffer.from(await r.arrayBuffer());
      fs.writeFileSync(file, buf);
      return sendPng(res, buf);
    } catch (e) {
      if (st) return sendPng(res, fs.readFileSync(file)); // stale beats nothing
      throw e.status ? e : new HttpError(404, 'no skin');
    }
  });
  app.profile = profile; // shared with other modules
}

function sendPng(res, buf) {
  res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
  res.end(buf);
}
