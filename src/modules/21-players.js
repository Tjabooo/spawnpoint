// Players: everyone who ever joined (usercache, whitelist, ops, bans, player data/stats files) with online state,
// first/last seen and playtime; per-player detail (live via `data get entity`, offline from the .dat file), stats,
// advancements; and owner actions (message, kick, ban, op, gamemode, teleport, heal, give, clear, xp…).
import path from 'node:path';
import { HttpError } from '../http.js';
import { q } from '../host.js';
import { readNbt, uuidFromInts } from '../nbt.js';
import { parseDataGetReply } from '../snbt.js';

const NAME = /^[A-Za-z0-9_]{1,16}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GAMEMODES = ['survival', 'creative', 'adventure', 'spectator'];
const DIMS = { 0: 'minecraft:overworld', '-1': 'minecraft:the_nether', 1: 'minecraft:the_end' };
const ITEM_ID = /^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/;

// ---------- NBT → player view ----------
const item = (it) => it && it.id && it.id !== 'minecraft:air' ? {
  id: it.id, count: it.count ?? it.Count ?? 1,
  ...(it.Slot != null ? { slot: it.Slot } : it.slot != null ? { slot: it.slot } : {}),
  ...(it.components ? { components: it.components } : {}),
  ...(it.tag ? { tag: it.tag } : {}),
} : null;

export function playerView(n) {
  if (!n || typeof n !== 'object') return null;
  const inv = []; const equipment = {};
  for (const raw of n.Inventory || []) {
    const it = item(raw); if (!it) continue;
    const s = it.slot;
    if (s >= 100 && s <= 103) equipment[{ 100: 'feet', 101: 'legs', 102: 'chest', 103: 'head' }[s]] = it; // pre-1.21.5 layout
    else if (s === -106) equipment.offhand = it;
    else inv.push(it);
  }
  for (const [k, v] of Object.entries(n.equipment || {})) { const it = item(v); if (it) equipment[k] = it; }
  const attr = (id) => (n.attributes || n.Attributes || []).find((a) => a.id === id || a.Name === id);
  const maxHealth = attr('minecraft:max_health');
  let spawn = null;
  if (n.respawn?.pos) spawn = { pos: n.respawn.pos, dim: n.respawn.dimension || 'minecraft:overworld', forced: !!n.respawn.forced };
  else if (n.SpawnX != null) spawn = { pos: [n.SpawnX, n.SpawnY, n.SpawnZ], dim: n.SpawnDimension || 'minecraft:overworld', forced: !!n.SpawnForced };
  const effects = (n.active_effects || n.ActiveEffects || []).map((e) => ({
    id: typeof e.id === 'string' ? e.id : e.Id != null ? `#${e.Id}` : e.id, amplifier: e.amplifier ?? e.Amplifier ?? 0,
    duration: e.duration ?? e.Duration ?? 0, ambient: !!(e.ambient ?? e.Ambient), showIcon: (e.show_icon ?? e.ShowIcon ?? 1) !== 0,
  }));
  const dim = typeof n.Dimension === 'number' ? DIMS[n.Dimension] : n.Dimension || null;
  return {
    uuid: uuidFromInts(n.UUID),
    health: n.Health ?? null, maxHealth: maxHealth ? maxHealth.base ?? maxHealth.Base : 20, absorption: n.AbsorptionAmount || 0,
    food: n.foodLevel ?? null, saturation: n.foodSaturationLevel ?? null,
    xp: { level: n.XpLevel ?? 0, progress: n.XpP ?? 0, total: n.XpTotal ?? 0, score: n.Score ?? 0 },
    gamemode: GAMEMODES[n.playerGameType] ?? null,
    pos: n.Pos || null, dim, rotation: n.Rotation || null,
    spawn, lastDeath: n.LastDeathLocation ? { pos: n.LastDeathLocation.pos, dim: n.LastDeathLocation.dimension } : null,
    air: n.Air ?? null, fire: n.Fire > 0 ? n.Fire : 0, onGround: !!n.OnGround, flying: !!n.abilities?.flying, sleeping: (n.SleepTimer || 0) > 0,
    abilities: n.abilities ? { mayfly: !!n.abilities.mayfly, invulnerable: !!n.abilities.invulnerable, instabuild: !!n.abilities.instabuild } : null,
    selectedSlot: n.SelectedItemSlot ?? 0,
    inventory: inv.sort((a, b) => a.slot - b.slot), equipment,
    enderChest: (n.EnderItems || []).map(item).filter(Boolean),
    effects,
    vehicle: n.RootVehicle?.Entity?.id || null,
    dataVersion: n.DataVersion ?? null,
  };
}

export default function players(ctx) {
  const { app, db, services } = ctx;

  const worldDir = (s) => s.props['level-name'] || 'world';
  // 26.x keeps player files in world/players/{data,stats,advancements}; older versions in world/{playerdata,stats,advancements}
  const playerPaths = (s) => {
    const w = s.resolve(worldDir(s));
    return {
      data: [path.posix.join(w, 'players/data'), path.posix.join(w, 'playerdata')],
      stats: [path.posix.join(w, 'players/stats'), path.posix.join(w, 'stats')],
      adv: [path.posix.join(w, 'players/advancements'), path.posix.join(w, 'advancements')],
    };
  };

  // ---------- all known players ----------
  const listCache = new Map();
  async function allPlayers(server, { fresh = false } = {}) {
    const c = listCache.get(server.id);
    if (!fresh && c && Date.now() - c.at < 5000) return c.list;
    const pp = playerPaths(server);
    const sec = (n) => `printf '\\n@@SP %s\\n' ${q(n)}`;
    const script = [
      `cd ${q(server.dir)} || exit 0`,
      sec('usercache'), 'cat usercache.json 2>/dev/null',
      sec('whitelist'), 'cat whitelist.json 2>/dev/null',
      sec('ops'), 'cat ops.json 2>/dev/null',
      sec('bans'), 'cat banned-players.json 2>/dev/null',
      sec('dat'), ...pp.data.map((d) => `for f in ${q(d)}/*.dat; do [ -e "$f" ] && stat -c '%n|%Y|%W' "$f"; done`),
      sec('stats'), ...pp.stats.map((d) => `for f in ${q(d)}/*.json; do [ -e "$f" ] && grep -oHE '"minecraft:(play_time|play_one_minute|deaths|player_kills|mob_kills)": ?[0-9]+' "$f"; done`),
      'true',
    ].join('\n');
    const out = (await server.host.run(script, { timeout: 30000 })).stdout.toString('utf8');
    const sections = {};
    for (const part of out.split('\n@@SP ').slice(1)) { const nl = part.indexOf('\n'); sections[part.slice(0, nl).trim()] = part.slice(nl + 1); }
    const json = (t) => { try { const v = JSON.parse(t || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
    const byUuid = new Map(); const byName = new Map();
    const get = (uuid, name) => {
      uuid = uuid ? String(uuid).toLowerCase() : null;
      let p = (uuid && byUuid.get(uuid)) || (name && byName.get(name.toLowerCase()));
      if (!p) { p = { name: name || null, uuid, online: false, op: null, whitelisted: false, banned: null, lastSeen: null, firstSeen: null, playtimeMs: null, deaths: null, kills: null, hasData: false }; }
      if (uuid && !p.uuid) p.uuid = uuid;
      if (name && !p.name) p.name = name;
      if (p.uuid) byUuid.set(p.uuid, p);
      if (p.name) byName.set(p.name.toLowerCase(), p);
      return p;
    };
    for (const u of json(sections.usercache)) if (u.name && u.uuid) get(u.uuid, u.name);
    for (const u of json(sections.whitelist)) get(u.uuid, u.name).whitelisted = true;
    for (const u of json(sections.ops)) get(u.uuid, u.name).op = u.level ?? 4;
    for (const u of json(sections.bans)) get(u.uuid, u.name).banned = { reason: u.reason || null, expires: u.expires && u.expires !== 'forever' ? u.expires : null, source: u.source || null };
    for (const line of (sections.dat || '').split('\n')) {
      const m = line.match(/([0-9a-f-]{36})\.dat\|(\d+)\|(\d+)$/i); if (!m) continue;
      const p = get(m[1], null); p.hasData = true;
      p.lastSeen = Math.max(p.lastSeen || 0, Number(m[2]) * 1000);
      if (Number(m[3]) > 0) p.firstSeen = Math.min(p.firstSeen || Infinity, Number(m[3]) * 1000);
    }
    for (const line of (sections.stats || '').split('\n')) {
      const m = line.match(/([0-9a-f-]{36})\.json:"minecraft:(\w+)": ?(\d+)/i); if (!m) continue;
      const p = get(m[1], null); const v = Number(m[3]);
      if (m[2] === 'play_time' || m[2] === 'play_one_minute') p.playtimeMs = Math.max(p.playtimeMs || 0, v * 50);
      else if (m[2] === 'deaths') p.deaths = v;
      else if (m[2] === 'player_kills' || m[2] === 'mob_kills') p.kills = (p.kills || 0) + v;
    }
    // activity sessions: first/last seen and playtime when stats are missing
    const pt = services.activity?.playtime(server) || new Map();
    for (const [, a] of pt) {
      const p = byName.get(a.name.toLowerCase()) || get(null, a.name);
      p.firstSeen = Math.min(p.firstSeen || Infinity, a.first);
      p.lastSeen = Math.max(p.lastSeen || 0, a.last);
      if (p.playtimeMs == null) p.playtimeMs = a.ms;
      p.sessions = a.sessions;
    }
    for (const o of server.status.players || []) {
      const p = get(o.id, o.name); p.online = true; p.lastSeen = Date.now();
    }
    const list = [...new Set(byUuid.values()), ...[...byName.values()].filter((p) => !p.uuid)]
      .filter((p, i, a) => a.indexOf(p) === i)
      .map((p) => ({ ...p, firstSeen: Number.isFinite(p.firstSeen) ? p.firstSeen : null }));
    listCache.set(server.id, { at: Date.now(), list });
    return list;
  }

  async function findPlayer(server, who) {
    who = String(who || '').trim();
    if (!NAME.test(who) && !UUID.test(who)) throw new HttpError(400, 'not a player name or UUID');
    const list = await allPlayers(server);
    const lc = who.toLowerCase();
    return list.find((p) => p.uuid === lc || p.name?.toLowerCase() === lc) || null;
  }

  const isOnline = (server, name) => (server.status.players || []).some((p) => p.name.toLowerCase() === String(name).toLowerCase());
  const onlineName = (server, name) => (server.status.players || []).find((p) => p.name.toLowerCase() === String(name).toLowerCase())?.name || null;

  async function liveData(server, name) {
    const reply = await server.query(`data get entity ${name}`);
    if (!reply || !/has the following entity data/.test(reply)) return null;
    try { return playerView(parseDataGetReply(reply)); } catch (e) { console.warn(`[${server.id}] player data parse failed:`, e.message); return null; }
  }
  async function fileData(server, uuid) {
    if (!uuid) return null;
    for (const d of playerPaths(server).data) {
      try { return playerView(readNbt(await server.host.readFile(path.posix.join(d, `${uuid}.dat`)))); } catch { /* try the next layout */ }
    }
    return null;
  }

  // ---------- endpoints ----------
  app.get('/api/servers/:sid/players', async ({ params, query }) => {
    const server = ctx.server(params);
    return { players: await allPlayers(server, { fresh: query.fresh === '1' }), online: (server.status.players || []).length, max: server.status.maxPlayers };
  });

  // Live snapshot of every online player (cards on the Players page). Cached 2 s so several tabs don't multiply queries.
  const liveCache = new Map();
  for (const s of ctx.servers.values()) s.on('profile', () => { listCache.delete(s.id); liveCache.delete(s.id); }); // another player folder now
  app.get('/api/servers/:sid/players/online', async ({ params }) => {
    const server = ctx.server(params);
    const c = liveCache.get(server.id);
    if (c && Date.now() - c.at < 2000) return c.data;
    const sessions = services.activity?.sessions ? services.activity.sessions(server).filter((s) => s.online) : [];
    const data = await Promise.all((server.status.players || []).map(async (p) => {
      const d = await liveData(server, p.name);
      const sess = sessions.find((s) => s.player.toLowerCase() === p.name.toLowerCase());
      const held = d ? [...d.inventory].find((it) => it.slot === d.selectedSlot) || null : null;
      return {
        name: p.name, uuid: p.id || d?.uuid || null, since: sess?.start || null,
        ...(d ? { health: d.health, maxHealth: d.maxHealth, absorption: d.absorption, food: d.food, saturation: d.saturation, gamemode: d.gamemode, dim: d.dim, pos: d.pos, xpLevel: d.xp.level, xpProgress: d.xp.progress, effects: d.effects.length, held, flying: d.flying, sleeping: d.sleeping, vehicle: d.vehicle, armor: Object.values(d.equipment).length } : {}),
      };
    }));
    const out = { at: Date.now(), players: data, rcon: !!server.rcon };
    liveCache.set(server.id, { at: Date.now(), data: out });
    return out;
  });

  app.get('/api/servers/:sid/players/:who', async ({ params }) => {
    const server = ctx.server(params);
    let p = await findPlayer(server, params.who);
    if (!p) {
      // never joined here: still show a profile (useful before whitelisting someone)
      const prof = NAME.test(params.who) ? await app.profile(params.who).catch(() => null) : null;
      if (!prof && server.props['online-mode'] !== 'false') throw new HttpError(404, `${params.who} has never joined this server`);
      p = { name: prof?.name || params.who, uuid: prof?.id || null, online: false, op: null, whitelisted: false, banned: null, lastSeen: null, firstSeen: null, playtimeMs: null, deaths: null, hasData: false, unknown: true };
    }
    const online = p.name && isOnline(server, p.name);
    let data = null; let source = null;
    if (online) { data = await liveData(server, onlineName(server, p.name)); if (data) source = 'live'; }
    if (!data && p.uuid) { data = await fileData(server, p.uuid); if (data) source = 'file'; }
    if (data?.uuid && !p.uuid) p.uuid = data.uuid;
    // stats + advancements (one round trip)
    let stats = null; let advancements = null;
    if (p.uuid) {
      const pp = playerPaths(server);
      const firstOf = (dirs, file) => `for f in ${dirs.map((d) => q(`${d}/${file}`)).join(' ')}; do if [ -f "$f" ]; then cat "$f"; break; fi; done`;
      const script = `${firstOf(pp.stats, `${p.uuid}.json`)}; printf '\\n@@SPADV\\n'; ${firstOf(pp.adv, `${p.uuid}.json`)}; true`;
      const out = (await server.host.run(script, { timeout: 20000 }).catch(() => null))?.stdout?.toString('utf8') || '';
      const [st, adv] = out.split('\n@@SPADV\n');
      try { stats = statsView(JSON.parse(firstJson(st))); } catch { stats = null; }
      try { advancements = advView(JSON.parse(firstJson(adv))); } catch { advancements = null; }
    }
    const playtime = services.activity?.playtime(server)?.get(p.name?.toLowerCase()) || null;
    return {
      profile: { ...p, online: !!online, lastIp: p.name ? services.activity?.lastIp(server, p.name) || null : null, sessions: playtime?.sessions ?? null, trackedMs: playtime?.ms ?? null },
      data, source, stats, advancements,
    };
  });

  // ---------- actions ----------
  const coords = (v, name) => {
    if (v === '' || v == null) throw new HttpError(400, `${name} is missing`);
    if (!/^[~^]?-?\d*(?:\.\d+)?$/.test(String(v).trim())) throw new HttpError(400, `${name} must be a number`);
    return String(v).trim();
  };
  const dimId = (d) => { d = String(d || 'minecraft:overworld'); if (!/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(d)) throw new HttpError(400, 'unknown dimension'); return d; };
  const needOnline = (server, name) => { const n = onlineName(server, name); if (!n) throw new HttpError(409, `${name} isn't online right now`); return n; };
  const cmd = async (server, c) => {
    const r = await server.command(c, { echo: false });
    const reply = r.reply || '';
    if (/^(Unknown|Incorrect|Invalid|No player was found|No entity was found|Expected|Can't|Could not|That position)|<--\[HERE\]/i.test(reply)) throw new HttpError(400, reply.replace(/\.{3}.*$/s, '').replace(/\s*<--\[HERE\]/, '').trim());
    return reply;
  };

  app.post('/api/servers/:sid/players/:name/action', async ({ params, body }) => {
    const server = ctx.server(params);
    const name = String(params.name);
    if (!NAME.test(name)) throw new HttpError(400, 'not a player name');
    const a = String(body.action || '');
    const acc = services.access;
    let reply = null; let msg = 'Done';
    switch (a) {
      case 'message': {
        const n = needOnline(server, name);
        const text = String(body.text || '').replace(/[\r\n]+/g, ' ').trim();
        if (!text) throw new HttpError(400, 'type a message first');
        if (!services.chat) throw new HttpError(500, 'chat module missing');
        await services.chat.send(server, { text, to: n, prefix: body.prefix ?? 'Server', color: body.color });
        msg = `Message sent to ${n}`; break;
      }
      case 'kick': await acc.kick(server, needOnline(server, name), body.reason); msg = `Kicked ${name}`; break;
      case 'ban': await acc.ban(server, name, body); msg = `Banned ${name}`; break;
      case 'pardon': await acc.pardon(server, name); msg = `Unbanned ${name}`; break;
      case 'op': await acc.opAdd(server, name, body); msg = `${name} is now an operator`; break;
      case 'deop': await acc.opRemove(server, name); msg = `${name} is no longer an operator`; break;
      case 'whitelist': await acc.allowAdd(server, name); msg = `${name} added to the whitelist`; break;
      case 'unwhitelist': await acc.allowRemove(server, name); msg = `${name} removed from the whitelist`; break;
      case 'ipban': await acc.ipBan(server, name, body); msg = `Banned ${name}'s IP address`; break;
      case 'gamemode': {
        const mode = String(body.mode); if (!GAMEMODES.includes(mode)) throw new HttpError(400, 'unknown game mode');
        reply = await cmd(server, `gamemode ${mode} ${needOnline(server, name)}`); msg = `${name} is now in ${mode} mode`; break;
      }
      case 'tp': {
        const n = needOnline(server, name);
        if (body.to) { const t = needOnline(server, body.to); reply = await cmd(server, `tp ${n} ${t}`); msg = `Teleported ${n} to ${t}`; }
        else if (body.spawn) {
          const sp = await worldSpawn(server);
          reply = await cmd(server, `execute in ${sp.dim} run tp ${n} ${sp.pos[0] + 0.5} ${sp.pos[1]} ${sp.pos[2] + 0.5}`); msg = `Teleported ${n} to the world spawn`;
        } else if (body.ownSpawn) {
          const d = await liveData(server, n);
          if (!d?.spawn) throw new HttpError(409, `${n} has no bed or respawn anchor set; use world spawn`);
          reply = await cmd(server, `execute in ${dimId(d.spawn.dim)} run tp ${n} ${d.spawn.pos[0] + 0.5} ${d.spawn.pos[1]} ${d.spawn.pos[2] + 0.5}`); msg = `Teleported ${n} to their spawn point`;
        } else {
          const x = coords(body.x, 'X'); const y = coords(body.y, 'Y'); const z = coords(body.z, 'Z');
          reply = await cmd(server, `execute in ${dimId(body.dim)} run tp ${n} ${x} ${y} ${z}`); msg = `Teleported ${n}`;
        }
        break;
      }
      case 'bring': { const n = needOnline(server, name); const other = needOnline(server, body.who); reply = await cmd(server, `tp ${other} ${n}`); msg = `Brought ${other} to ${n}`; break; }
      case 'heal': { const n = needOnline(server, name); await cmd(server, `effect give ${n} minecraft:instant_health 1 20 true`); await cmd(server, `effect give ${n} minecraft:saturation 1 20 true`); await cmd(server, `extinguish ${n}`).catch(() => {}); msg = `Healed and fed ${n}`; break; }
      case 'feed': { const n = needOnline(server, name); await cmd(server, `effect give ${n} minecraft:saturation 1 20 true`); msg = `Fed ${n}`; break; }
      case 'clearEffects': reply = await cmd(server, `effect clear ${needOnline(server, name)}`); msg = `Cleared ${name}'s effects`; break;
      case 'effect': {
        const id = String(body.effect || ''); if (!ITEM_ID.test(id)) throw new HttpError(400, 'unknown effect');
        const secs = body.seconds === 'infinite' ? 'infinite' : Math.max(1, Math.min(1e6, Number(body.seconds) || 60));
        const amp = Math.max(0, Math.min(255, Number(body.amplifier) || 0));
        reply = await cmd(server, `effect give ${needOnline(server, name)} ${id} ${secs} ${amp}${body.hideParticles ? ' true' : ''}`); msg = `Gave ${name} ${id.replace(/^minecraft:/, '').replace(/_/g, ' ')}`; break;
      }
      case 'give': {
        const n = needOnline(server, name);
        let id = String(body.item || '').trim().toLowerCase(); if (!ITEM_ID.test(id)) throw new HttpError(400, 'pick an item');
        if (!id.includes(':')) id = `minecraft:${id}`;
        const count = Math.max(1, Math.min(6400, Math.floor(Number(body.count) || 1)));
        reply = await cmd(server, `give ${n} ${id} ${count}`); msg = reply || `Gave ${count} × ${id} to ${n}`; break;
      }
      case 'clear': reply = await cmd(server, `clear ${needOnline(server, name)}`); msg = reply || `Cleared ${name}'s inventory`; break;
      case 'clearSlot': {
        const slot = String(body.slot || ''); if (!/^(container\.\d{1,2}|armor\.(head|chest|legs|feet|body)|weapon\.offhand|enderchest\.\d{1,2}|saddle)$/.test(slot)) throw new HttpError(400, 'unknown slot');
        reply = await cmd(server, `item replace entity ${needOnline(server, name)} ${slot} with minecraft:air`); msg = 'Removed the item'; break;
      }
      case 'kill': reply = await cmd(server, `kill ${needOnline(server, name)}`); msg = `Killed ${name}`; break;
      case 'xp': {
        const n = needOnline(server, name); const mode = body.mode === 'set' ? 'set' : 'add'; const unit = body.unit === 'points' ? 'points' : 'levels';
        const amount = Math.floor(Number(body.amount)); if (!Number.isFinite(amount) || (mode === 'set' && amount < 0)) throw new HttpError(400, 'enter an amount');
        reply = await cmd(server, `xp ${mode} ${n} ${amount} ${unit}`); msg = reply || 'Experience changed'; break;
      }
      case 'spawnpoint': {
        const n = needOnline(server, name);
        if (body.here !== false && body.x == null) reply = await cmd(server, `execute at ${n} run spawnpoint ${n} ~ ~ ~`);
        else reply = await cmd(server, `execute in ${dimId(body.dim)} run spawnpoint ${n} ${coords(body.x, 'X')} ${coords(body.y, 'Y')} ${coords(body.z, 'Z')}`);
        msg = reply || 'Spawn point set'; break;
      }
      default: throw new HttpError(400, `unknown action ${a}`);
    }
    if (!['kick', 'ban', 'pardon', 'op', 'deop', 'whitelist', 'unwhitelist', 'ipban'].includes(a)) db.audit(server.id, `player:${a}`, { player: name, ...body, action: undefined });
    listCache.delete(server.id); liveCache.delete(server.id);
    return { ok: true, message: msg, reply };
  });

  // World spawn from level.dat (26.x: Data.spawn{pos,dimension}; older: Data.SpawnX/Y/Z)
  async function worldSpawn(server) {
    try {
      const n = readNbt(await server.host.readFile(server.resolve(`${worldDir(server)}/level.dat`)));
      const d = n.Data || n;
      if (d.spawn?.pos) return { pos: d.spawn.pos, dim: d.spawn.dimension || 'minecraft:overworld' };
      if (d.SpawnX != null) return { pos: [d.SpawnX, d.SpawnY, d.SpawnZ], dim: 'minecraft:overworld' };
    } catch { /* fall through */ }
    throw new HttpError(500, "couldn't read the world spawn from level.dat");
  }
  app.get('/api/servers/:sid/world-spawn', async ({ params }) => worldSpawn(ctx.server(params)));
}

const firstJson = (t) => { t = String(t || '').trim(); return t.startsWith('{') ? t : '{}'; };

function statsView(j) {
  const s = j?.stats; if (!s) return null;
  const top = (o, n = 60) => Object.entries(o || {}).sort((a, b) => b[1] - a[1]).slice(0, n);
  const custom = s['minecraft:custom'] || {};
  return {
    custom,
    mined: top(s['minecraft:mined']), crafted: top(s['minecraft:crafted']), used: top(s['minecraft:used']),
    broken: top(s['minecraft:broken']), pickedUp: top(s['minecraft:picked_up']), dropped: top(s['minecraft:dropped']),
    killed: top(s['minecraft:killed']), killedBy: top(s['minecraft:killed_by']),
    totals: Object.fromEntries(['mined', 'crafted', 'used', 'broken', 'picked_up', 'dropped', 'killed', 'killed_by'].map((k) => [k, Object.values(s[`minecraft:${k}`] || {}).reduce((a, b) => a + b, 0)])),
  };
}
function advView(j) {
  if (!j || typeof j !== 'object') return null;
  const done = [];
  for (const [id, v] of Object.entries(j)) {
    if (id === 'DataVersion' || !v?.done || id.includes(':recipes/')) continue;
    const dates = Object.values(v.criteria || {}).map((d) => Date.parse(String(d).replace(/^(\S+) (\S+) ([+-]\d\d)(\d\d)$/, '$1T$2$3:$4'))).filter((t) => !Number.isNaN(t));
    done.push({ id, at: dates.length ? Math.max(...dates) : null });
  }
  return { done: done.sort((a, b) => (b.at || 0) - (a.at || 0)), count: done.length };
}
