// World: overview (seed, sizes, spawn, border, time, weather, version), game rules (management API, command fallback,
// saved file when offline), time/weather/difficulty/border/spawn setters, data packs, world folders (switch, delete),
// "new world" and "reset a dimension" flows (always back up first and keep the old folders), and the live map
// (BlueMap / squaremap / Dynmap) through a reverse proxy so the page can embed it.
import http from 'node:http';
import path from 'node:path';
import { HttpError } from '../http.js';
import { q } from '../host.js';
import { readNbt } from '../nbt.js';
import { stamp } from './40-backups.js';

const P = path.posix;

// Plain-language game rules (26.4 snake_case ids). type b = boolean, i = integer. Older servers use camelCase ids;
// LEGACY maps them so they still get descriptions.
export const RULES = {
  // Players
  keep_inventory: ['Players', 'b', false, 'Keep inventory', 'Players keep their items and experience when they die.'],
  natural_health_regeneration: ['Players', 'b', true, 'Natural regeneration', 'Players slowly heal when their hunger bar is full enough.'],
  immediate_respawn: ['Players', 'b', false, 'Immediate respawn', 'Skip the death screen: players respawn right away.'],
  pvp: ['Players', 'b', true, 'PvP', 'Players can hurt each other.'],
  fall_damage: ['Players', 'b', true, 'Fall damage', 'Players take damage from falling.'],
  fire_damage: ['Players', 'b', true, 'Fire damage', 'Players take damage from fire and lava.'],
  drowning_damage: ['Players', 'b', true, 'Drowning damage', 'Players take damage when they run out of air.'],
  freeze_damage: ['Players', 'b', true, 'Freeze damage', 'Players take damage in powder snow.'],
  players_sleeping_percentage: ['Players', 'i', 100, 'Sleeping players needed', 'Percentage of online players that must sleep to skip the night. 0 = one player is enough.', '%'],
  respawn_radius: ['Players', 'i', 10, 'Spawn radius', 'How far from the world spawn new players (and players without a bed) appear, in blocks.', 'blocks'],
  ender_pearls_vanish_on_death: ['Players', 'b', true, 'Ender pearls vanish on death', "Thrown ender pearls disappear when their thrower dies."],
  locator_bar: ['Players', 'b', true, 'Locator bar', 'Show the bar that points towards other players.'],
  limited_crafting: ['Players', 'b', false, 'Limited crafting', 'Players can only craft recipes they have unlocked.'],
  reduced_debug_info: ['Players', 'b', false, 'Reduced debug info', 'Hide coordinates and other details on the F3 debug screen.'],
  spectators_generate_chunks: ['Players', 'b', true, 'Spectators load new land', 'Players in spectator mode can generate new chunks.'],
  allow_entering_nether_using_portals: ['Players', 'b', true, 'Nether portals work', 'Players can travel to the Nether through portals.'],
  players_nether_portal_default_delay: ['Players', 'i', 80, 'Portal delay (survival)', 'How long survival players stand in a Nether portal before it takes them. 20 ticks = 1 second.', 'ticks'],
  players_nether_portal_creative_delay: ['Players', 'i', 0, 'Portal delay (creative)', 'Same, for players in creative mode.', 'ticks'],
  player_movement_check: ['Players', 'b', true, 'Movement check', 'The server checks that players do not move impossibly fast (anti-cheat).'],
  elytra_movement_check: ['Players', 'b', true, 'Elytra speed check', 'The server checks elytra flight speed (anti-cheat).'],
  // Mobs
  mob_griefing: ['Mobs', 'b', true, 'Mob griefing', 'Mobs can change blocks: creepers blow holes, endermen pick up blocks, villagers farm, zombies break doors.'],
  spawn_mobs: ['Mobs', 'b', true, 'Mob spawning', 'Mobs spawn naturally. Off = no animals or monsters appear on their own.'],
  spawn_monsters: ['Mobs', 'b', true, 'Monster spawning', 'Hostile mobs spawn naturally.'],
  spawn_phantoms: ['Mobs', 'b', true, 'Phantoms', "Phantoms come for players who haven't slept for three nights."],
  spawn_patrols: ['Mobs', 'b', true, 'Pillager patrols', 'Pillager patrols roam the world.'],
  spawn_wandering_traders: ['Mobs', 'b', true, 'Wandering traders', 'Wandering traders visit players.'],
  spawn_wardens: ['Mobs', 'b', true, 'Wardens', 'Wardens can emerge in the Deep Dark.'],
  raids: ['Mobs', 'b', true, 'Raids', 'Villages can be raided by pillagers (Bad Omen).'],
  spawner_blocks_work: ['Mobs', 'b', true, 'Spawners work', 'Monster spawner blocks spawn mobs.'],
  universal_anger: ['Mobs', 'b', false, 'Universal anger', 'Angered neutral mobs attack every nearby player, not only the one who angered them.'],
  forgive_dead_players: ['Mobs', 'b', true, 'Forgive dead players', 'Angry neutral mobs calm down when the player they were after dies.'],
  max_entity_cramming: ['Mobs', 'i', 24, 'Entity cramming limit', 'How many mobs can be squeezed into one block before they start taking damage. 0 = no limit.'],
  // Drops
  block_drops: ['Drops', 'b', true, 'Block drops', 'Broken blocks drop items.'],
  mob_drops: ['Drops', 'b', true, 'Mob loot', 'Killed mobs drop items and experience.'],
  entity_drops: ['Drops', 'b', true, 'Entity drops', 'Minecarts, boats, item frames and similar drop themselves when broken.'],
  block_explosion_drop_decay: ['Drops', 'b', true, 'Block explosion loss', 'Some blocks blown up by block explosions (beds, respawn anchors) are lost instead of dropping.'],
  mob_explosion_drop_decay: ['Drops', 'b', true, 'Mob explosion loss', 'Some blocks blown up by creepers and other mobs are lost instead of dropping.'],
  tnt_explosion_drop_decay: ['Drops', 'b', false, 'TNT explosion loss', 'Some blocks blown up by TNT are lost instead of dropping.'],
  // World
  advance_time: ['World', 'b', true, 'Daylight cycle', 'Time passes. Off = the sun stays where it is.'],
  advance_weather: ['World', 'b', true, 'Weather cycle', 'Weather changes on its own.'],
  random_tick_speed: ['World', 'i', 3, 'Random tick speed', 'How fast crops grow, leaves decay and fire spreads. 0 stops it, high values cause lag.'],
  fire_spread_radius_around_player: ['World', 'i', 128, 'Fire spread radius', 'Fire only spreads within this many blocks of a player. 0 = fire never spreads.', 'blocks'],
  tnt_explodes: ['World', 'b', true, 'TNT explodes', 'TNT can be lit and explodes.'],
  projectiles_can_break_blocks: ['World', 'b', true, 'Projectiles break blocks', 'Projectiles can break things like decorated pots and chorus flowers.'],
  water_source_conversion: ['World', 'b', true, 'Infinite water', 'Two water sources next to each other create a new source.'],
  lava_source_conversion: ['World', 'b', false, 'Infinite lava', 'Two lava sources next to each other create a new source.'],
  spread_vines: ['World', 'b', true, 'Vines spread', 'Vines grow and spread on their own.'],
  max_snow_accumulation_height: ['World', 'i', 1, 'Snow depth', 'How many layers of snow can pile up when it snows.', 'layers'],
  global_sound_events: ['World', 'b', true, 'Global sounds', 'Everyone hears some events from anywhere, like a wither spawning or the dragon dying.'],
  // Chat
  show_death_messages: ['Chat', 'b', true, 'Death messages', 'Announce in chat when a player dies.'],
  show_advancement_messages: ['Chat', 'b', true, 'Advancement messages', 'Announce in chat when a player gets an advancement.'],
  send_command_feedback: ['Chat', 'b', true, 'Command feedback', 'Show players the result of the commands they run.'],
  command_block_output: ['Chat', 'b', true, 'Command block output', 'Command blocks tell operators what they did in chat.'],
  log_admin_commands: ['Chat', 'b', true, 'Log admin commands', 'Operators see the commands other operators run, and they are written to the server log.'],
  // Commands
  command_blocks_work: ['Commands', 'b', true, 'Command blocks work', 'Command blocks run their commands.'],
  max_command_forks: ['Commands', 'i', 65536, 'Max command forks', 'Limit on how many contexts one command (like /execute as @e) can create.'],
  max_command_sequence_length: ['Commands', 'i', 65536, 'Max command chain length', 'Limit on commands one function or command block chain may run per tick.'],
  max_block_modifications: ['Commands', 'i', 32768, 'Max block changes', 'Limit on blocks one /fill, /clone or similar command may change.'],
};
const LEGACY = {
  keepInventory: 'keep_inventory', naturalRegeneration: 'natural_health_regeneration', doImmediateRespawn: 'immediate_respawn',
  fallDamage: 'fall_damage', fireDamage: 'fire_damage', drowningDamage: 'drowning_damage', freezeDamage: 'freeze_damage',
  playersSleepingPercentage: 'players_sleeping_percentage', spawnRadius: 'respawn_radius', enderPearlsVanishOnDeath: 'ender_pearls_vanish_on_death',
  doLimitedCrafting: 'limited_crafting', reducedDebugInfo: 'reduced_debug_info', spectatorsGenerateChunks: 'spectators_generate_chunks',
  playersNetherPortalDefaultDelay: 'players_nether_portal_default_delay', playersNetherPortalCreativeDelay: 'players_nether_portal_creative_delay',
  disablePlayerMovementCheck: null, disableElytraMovementCheck: null, mobGriefing: 'mob_griefing', doMobSpawning: 'spawn_mobs', doInsomnia: 'spawn_phantoms',
  doPatrolSpawning: 'spawn_patrols', doTraderSpawning: 'spawn_wandering_traders', doWardenSpawning: 'spawn_wardens', disableRaids: null,
  universalAnger: 'universal_anger', forgiveDeadPlayers: 'forgive_dead_players', maxEntityCramming: 'max_entity_cramming', doTileDrops: 'block_drops',
  doMobLoot: 'mob_drops', doEntityDrops: 'entity_drops', blockExplosionDropDecay: 'block_explosion_drop_decay', mobExplosionDropDecay: 'mob_explosion_drop_decay',
  tntExplosionDropDecay: 'tnt_explosion_drop_decay', doDaylightCycle: 'advance_time', doWeatherCycle: 'advance_weather', randomTickSpeed: 'random_tick_speed',
  waterSourceConversion: 'water_source_conversion', lavaSourceConversion: 'lava_source_conversion', doVinesSpread: 'spread_vines',
  snowAccumulationHeight: 'max_snow_accumulation_height', globalSoundEvents: 'global_sound_events', showDeathMessages: 'show_death_messages',
  announceAdvancements: 'show_advancement_messages', sendCommandFeedback: 'send_command_feedback', commandBlockOutput: 'command_block_output',
  logAdminCommands: 'log_admin_commands', maxCommandChainLength: 'max_command_sequence_length', maxCommandForkCount: 'max_command_forks', commandModificationBlockLimit: 'max_block_modifications',
};
const RULE_ORDER = Object.keys(RULES);
export function ruleMeta(key) {
  const bare = String(key).replace(/^minecraft:/, '');
  const m = RULES[bare] || RULES[LEGACY[bare]];
  if (!m) return { category: 'Other', order: 999, type: null, default: null, label: bare.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^\w/, (c) => c.toUpperCase()), description: null };
  return { category: m[0], order: RULE_ORDER.indexOf(RULES[bare] ? bare : LEGACY[bare]), type: m[1] === 'b' ? 'boolean' : 'integer', default: m[2], label: m[3], description: m[4], unit: m[5] || null };
}

// "There are 2 data pack(s) enabled: [vanilla (built-in)], [file/x.zip (world)]" → [{ id, source }]
export function parseDatapackList(text) {
  const out = [];
  const t = String(text || '');
  const start = t.indexOf(':');
  if (start < 0 || /There are no/.test(t.slice(0, start + 1))) return out;
  const re = /\[(.+?) \(([^()]*)\)\](?=,\s*\[|$|\s*There are)/g;
  let m;
  while ((m = re.exec(t.slice(start + 1).trim()))) out.push({ id: m[1], source: m[2] });
  return out;
}
const EXPERIMENTS = { minecart_improvements: 'Minecart improvements', redstone_experiments: 'Redstone experiments', trade_rebalance: 'Villager trade rebalance' };
const DIFFICULTIES = ['peaceful', 'easy', 'normal', 'hard'];
const LEVEL_TYPES = ['minecraft:normal', 'minecraft:flat', 'minecraft:large_biomes', 'minecraft:amplified', 'minecraft:single_biome_surface'];
const NAME_OK = /^[A-Za-z0-9][A-Za-z0-9 _.()-]{0,63}$/;

export default function world(ctx) {
  const { app, db } = ctx;
  const sizeCache = new Map(); // sid → { at, data }
  const weatherSeen = new Map(); // sid → { state, at } from commands/log since the last save
  const mapForwards = new Map(); // `${sid}:${port}` → forward
  for (const s of ctx.servers.values()) s.on('profile', () => { sizeCache.delete(s.id); weatherSeen.delete(s.id); }); // another world now

  for (const s of ctx.servers.values()) {
    s.on('log', (l) => {
      const m = l.msg.match(/Set the weather to (clear|rain and thunder|rain)/);
      if (m) weatherSeen.set(s.id, { state: m[1] === 'clear' ? 'clear' : m[1] === 'rain' ? 'rain' : 'thunder', at: Date.now() });
    });
  }

  const progress = (s, data) => s.emit('push', { type: 'world-progress', data: { ...data, t: Date.now() } });
  const busyLabel = (s, text) => { if (s.busy) { s.busy = text; s.emit('status', s.snapshot()); } };
  const level = (s) => s.props['level-name'] || 'world';

  // Read several small (NBT) files in one round trip; returns { rel: Buffer|null } (+ mtime ms).
  async function readFiles(s, rels) {
    const out = await s.host.sh(`cd ${q(s.dir)} && for f in ${rels.map(q).join(' ')}; do if [ -f "$f" ]; then printf '%s\\t%s\\t' "$f" "$(stat -c %Y -- "$f")"; base64 -w0 -- "$f"; echo; fi; done; true`, { timeout: 20000 });
    const res = {};
    for (const line of out.split('\n')) {
      const [f, mt, b] = line.split('\t');
      if (f && b !== undefined) res[f] = { data: Buffer.from(b, 'base64'), mtime: Number(mt) * 1000 };
    }
    return res;
  }
  const nbt = (f) => { if (!f) return null; try { return readNbt(f.data); } catch { return null; } };

  async function savedState(s, lvl = level(s)) {
    const files = await readFiles(s, [`${lvl}/level.dat`, `${lvl}/data/minecraft/weather.dat`, `${lvl}/data/minecraft/world_gen_settings.dat`,
      `${lvl}/dimensions/minecraft/overworld/data/minecraft/world_border.dat`, `${lvl}/data/minecraft/game_rules.dat`, `${lvl}/data/minecraft/world_clocks.dat`]);
    const g = (name) => files[`${lvl}/${name}`];
    return {
      level: nbt(g('level.dat'))?.Data || null, levelMtime: g('level.dat')?.mtime || null,
      weather: nbt(g('data/minecraft/weather.dat'))?.data || null, weatherMtime: g('data/minecraft/weather.dat')?.mtime || null,
      gen: nbt(g('data/minecraft/world_gen_settings.dat'))?.data || null,
      border: nbt(g('dimensions/minecraft/overworld/data/minecraft/world_border.dat'))?.data || null,
      rules: nbt(g('data/minecraft/game_rules.dat'))?.data || null,
      clocks: nbt(g('data/minecraft/world_clocks.dat'))?.data || null,
    };
  }

  async function sizes(s, fresh = false) {
    const hit = sizeCache.get(s.id);
    if (!fresh && hit && Date.now() - hit.at < 120000 && hit.level === level(s)) return hit.data;
    const L = level(s);
    const out = await s.host.sh(`cd ${q(s.dir)} && du -sk -- ${q(L)}/dimensions/*/* ${q(L)}/DIM-1 ${q(L)}/DIM1 ${q(L + '_nether')} ${q(L + '_the_end')} 2>/dev/null; du -sk -- ${q(L)} 2>/dev/null; true`, { timeout: 300000 });
    const kb = {};
    for (const line of out.split('\n')) { const m = line.match(/^(\d+)\s+(.+)$/); if (m) kb[m[2]] = Number(m[1]) * 1024; }
    const data = { total: kb[L] || 0, overworld: null, nether: null, end: null, other: [] };
    const dims = Object.keys(kb).filter((k) => k.startsWith(`${L}/dimensions/`));
    if (dims.length) {
      for (const k of dims) {
        const id = k.slice(`${L}/dimensions/`.length).replace('/', ':');
        if (id === 'minecraft:overworld') data.overworld = kb[k]; else if (id === 'minecraft:the_nether') data.nether = kb[k]; else if (id === 'minecraft:the_end') data.end = kb[k];
        else data.other.push({ id, size: kb[k] });
      }
    } else {
      data.nether = kb[`${L}/DIM-1`] ?? kb[`${L}_nether`] ?? null;
      data.end = kb[`${L}/DIM1`] ?? kb[`${L}_the_end`] ?? null;
      data.overworld = data.total - (kb[`${L}/DIM-1`] || 0) - (kb[`${L}/DIM1`] || 0);
    }
    data.total += (kb[`${L}_nether`] || 0) + (kb[`${L}_the_end`] || 0);
    sizeCache.set(s.id, { at: Date.now(), level: L, data });
    return data;
  }

  async function liveTime(s) {
    const r = await s.query('time query time');
    const m = r?.match(/Clock \S+ is at (\d+) tick/);
    if (m) { const ticks = Number(m[1]); return { ticks, daytime: ticks % 24000, day: Math.floor(ticks / 24000) }; }
    const dt = (await s.query('time query daytime'))?.match(/The time is (\d+)/);
    const d = (await s.query('time query day'))?.match(/The time is (\d+)/);
    if (!dt) return null;
    return { ticks: null, daytime: Number(dt[1]) % 24000, day: d ? Number(d[1]) : null };
  }

  function generatorOf(gen, ld, props) {
    const ow = gen?.dimensions?.['minecraft:overworld']?.generator || ld?.WorldGenSettings?.dimensions?.['minecraft:overworld']?.generator;
    if (!ow) return props['level-type'] || null;
    if (ow.type === 'minecraft:flat') return 'minecraft:flat';
    if (ow.type === 'minecraft:debug') return 'minecraft:debug_all_block_states';
    if (ow.biome_source?.type === 'minecraft:fixed') return 'minecraft:single_biome_surface';
    if (ow.settings === 'minecraft:amplified') return 'minecraft:amplified';
    if (ow.settings === 'minecraft:large_biomes') return 'minecraft:large_biomes';
    return 'minecraft:normal';
  }

  async function info(s, { fresh } = {}) {
    await s.reloadProperties().catch(() => {});
    const L = level(s);
    const [saved, size] = await Promise.all([savedState(s, L), sizes(s, fresh).catch(() => null)]);
    const ld = saved.level;
    const live = s.running && s.status.online;
    const out = {
      level: L, exists: !!ld, running: s.running, online: live,
      version: s.status.version || ld?.Version?.Name || null,
      seed: null, seedSource: null,
      generator: generatorOf(saved.gen, ld, s.props), levelTypeProperty: s.props['level-type'] || null,
      generateStructures: saved.gen ? !!saved.gen.generate_structures : ld?.WorldGenSettings ? !!ld.WorldGenSettings.generate_features : s.props['generate-structures'] !== 'false',
      hardcore: ld ? !!(ld.difficulty_settings?.hardcore ?? ld.hardcore) : s.props.hardcore === 'true',
      difficulty: ld?.difficulty_settings?.difficulty ?? (ld?.Difficulty != null ? DIFFICULTIES[ld.Difficulty] : s.props.difficulty) ?? null,
      difficultyLocked: !!(ld?.difficulty_settings?.locked ?? ld?.DifficultyLocked),
      spawn: null, border: null, time: null, weather: null, sizes: size,
      lastPlayed: ld?.LastPlayed ? Number(ld.LastPlayed) : null,
      savedAt: saved.levelMtime,
      datapacks: ld?.DataPacks ? { enabled: ld.DataPacks.Enabled || [], disabled: ld.DataPacks.Disabled || [] } : null,
      newStyle: !!saved.border || !!saved.gen,
    };
    out.seed = saved.gen?.seed ?? ld?.WorldGenSettings?.seed ?? ld?.RandomSeed ?? null; out.seedSource = out.seed != null ? 'saved' : null;
    if (ld?.spawn?.pos) out.spawn = { x: ld.spawn.pos[0], y: ld.spawn.pos[1], z: ld.spawn.pos[2], dimension: ld.spawn.dimension || 'minecraft:overworld' };
    else if (ld?.SpawnX != null) out.spawn = { x: ld.SpawnX, y: ld.SpawnY, z: ld.SpawnZ, dimension: 'minecraft:overworld' };
    const b = saved.border;
    if (b) out.border = { centerX: b.center_x, centerZ: b.center_z, size: b.size, target: b.lerp_target, warningBlocks: b.warning_blocks, warningTime: b.warning_time / 20, damagePerBlock: b.damage_per_block, safeZone: b.safe_zone };
    else if (ld?.BorderSize != null) out.border = { centerX: ld.BorderCenterX, centerZ: ld.BorderCenterZ, size: ld.BorderSize, target: ld.BorderSizeLerpTarget, warningBlocks: ld.BorderWarningBlocks, warningTime: ld.BorderWarningTime, damagePerBlock: ld.BorderDamagePerBlock, safeZone: ld.BorderSafeZone };
    const ticks = saved.clocks?.['minecraft:overworld']?.total_ticks ?? ld?.DayTime;
    if (ticks != null) out.time = { ticks: Number(ticks), daytime: Number(ticks) % 24000, day: Math.floor(Number(ticks) / 24000), source: 'saved' };
    const w = saved.weather || (ld ? { raining: ld.raining, thundering: ld.thundering, rain_time: ld.rainTime, thunder_time: ld.thunderTime, clear_weather_time: ld.clearWeatherTime } : null);
    if (w) out.weather = { state: w.thundering && w.raining ? 'thunder' : w.raining ? 'rain' : 'clear', clearTime: w.clear_weather_time ?? null, rainTime: w.rain_time ?? null, thunderTime: w.thunder_time ?? null, source: 'saved' };
    const seen = weatherSeen.get(s.id);
    if (seen && (!saved.weatherMtime || seen.at > saved.weatherMtime)) out.weather = { ...(out.weather || {}), state: seen.state, source: 'recent' };
    if (live) {
      const [seed, t, border, diff] = await Promise.all([
        s.query('seed'), liveTime(s), s.query('worldborder get'),
        s.mgmt?.connected ? s.rpc('serversettings/difficulty').catch(() => null) : s.query('difficulty'),
      ]);
      const sm = seed?.match(/Seed: \[(-?\d+)\]/); if (sm) { out.seed = sm[1]; out.seedSource = 'live'; }
      if (t) out.time = { ...t, source: 'live' };
      const bm = border?.match(/currently ([\d.]+) block/); if (bm && out.border) out.border.size = Number(bm[1]);
      if (typeof diff === 'string') { const dm = diff.match(/(peaceful|easy|normal|hard)/i); if (dm) out.difficulty = dm[1].toLowerCase(); }
    }
    if (out.seed != null) out.seed = String(out.seed);
    return out;
  }

  // ---------- game rules ----------
  async function gamerules(s) {
    const shape = (key, type, value, source) => {
      const meta = ruleMeta(key);
      type = type || meta.type || (typeof value === 'boolean' ? 'boolean' : 'integer');
      return { key, id: key.replace(/^minecraft:/, ''), type, value, ...meta, changed: meta.default != null && value !== meta.default, source };
    };
    if (s.running && s.mgmt?.connected) {
      try {
        const list = await s.rpc('gamerules');
        return { source: 'live', editable: true, rules: list.map((r) => shape(r.key, r.type, r.value, 'live')) };
      } catch { /* fall back */ }
    }
    if (s.running && s.rcon && s.status.online) {
      const rules = [];
      for (const [id, m] of Object.entries(RULES)) {
        let r = await s.query(`gamerule ${id}`);
        let key = `minecraft:${id}`;
        if (!r || !/currently set to/.test(r)) {
          const legacy = Object.entries(LEGACY).find(([, v]) => v === id)?.[0];
          if (legacy) { r = await s.query(`gamerule ${legacy}`); key = legacy; }
        }
        const mm = r?.match(/currently set to:? (\S+)/);
        if (!mm) continue;
        const v = m[1] === 'b' ? mm[1] === 'true' : Number(mm[1]);
        rules.push(shape(key, m[1] === 'b' ? 'boolean' : 'integer', v, 'command'));
      }
      if (rules.length) return { source: 'command', editable: true, rules };
    }
    const saved = await savedState(s);
    let raw = saved.rules || saved.level?.GameRules || null;
    if (!raw) return { source: 'none', editable: false, rules: [] };
    const rules = Object.entries(raw).filter(([k]) => k !== 'DataVersion').map(([k, v]) => {
      const meta = ruleMeta(k);
      const value = meta.type === 'boolean' ? (v === 1 || v === 'true' || v === true) : meta.type === 'integer' ? Number(v) : (v === 'true' || v === 'false' ? v === 'true' : /^-?\d+$/.test(String(v)) ? Number(v) : v);
      return shape(k.includes(':') || !RULES[k] ? k : `minecraft:${k}`, null, value, 'saved');
    });
    return { source: 'saved', editable: false, rules };
  }

  async function setGamerule(s, key, value) {
    if (!/^[a-z0-9_:.-]+$/i.test(key)) throw new HttpError(400, 'bad game rule name');
    if (!s.running) throw new HttpError(409, 'Start the server to change game rules.');
    if (typeof value !== 'boolean') { value = Number(value); if (!Number.isInteger(value)) throw new HttpError(400, 'Game rule values are true/false or whole numbers.'); }
    if (s.mgmt?.connected) {
      try { const r = await s.rpc('gamerules/update', [{ key, value }]); db.audit(s.id, 'world:gamerule', { key, value }); return r; }
      catch (e) { if (!s.rcon && !s.fifo) throw e; }
    }
    const r = await s.command(`gamerule ${key} ${value}`);
    if (r.reply && /Incorrect|Unknown|Invalid/i.test(r.reply)) throw new HttpError(400, r.reply);
    db.audit(s.id, 'world:gamerule', { key, value });
    return { key, value };
  }

  // ---------- data packs ----------
  async function datapacks(s) {
    const L = level(s);
    const filesOut = await s.host.sh(`d=${q(s.resolve(L + '/datapacks'))}; [ -d "$d" ] || exit 0; cd "$d" && for f in *; do [ -e "$f" ] || continue; if [ -d "$f" ]; then printf 'D\\t%s\\t%s\\n' "$(du -sk -- "$f" | cut -f1)" "$f"; else printf 'F\\t%s\\t%s\\n' "$(stat -c %s -- "$f")" "$f"; fi; done`).catch(() => '');
    const files = filesOut.split('\n').filter(Boolean).map((l) => { const [k, sz, name] = l.split('\t'); return { name, dir: k === 'D', size: k === 'D' ? Number(sz) * 1024 : Number(sz) }; });
    let enabled = []; let available = []; let source = 'saved';
    if (s.running && s.status.online && (s.rcon)) {
      const [e, a] = await Promise.all([s.query('datapack list enabled'), s.query('datapack list available')]);
      if (e != null) { enabled = parseDatapackList(e); available = parseDatapackList(a); source = 'live'; }
    }
    if (source === 'live') {
      const ld = (await savedState(s, L)).level;
      for (const id of ld?.DataPacks?.Disabled || []) if (EXPERIMENTS[id] && !available.find((p) => p.id === id) && !enabled.find((p) => p.id === id)) available.push({ id, source: 'feature' });
    }
    if (source === 'saved') {
      const ld = (await savedState(s, L)).level;
      enabled = (ld?.DataPacks?.Enabled || []).map((id) => ({ id, source: id.startsWith('file/') ? 'world' : id === 'vanilla' ? 'built-in' : '' }));
      available = (ld?.DataPacks?.Disabled || []).map((id) => ({ id, source: id.startsWith('file/') ? 'world' : 'built-in' }));
    }
    const fileIds = new Set(files.map((f) => `file/${f.name}`));
    const packs = [
      ...enabled.map((p, i) => ({ ...p, enabled: true, order: i })),
      ...available.map((p) => ({ ...p, enabled: false })),
    ].map((p) => ({ ...p, file: p.id.startsWith('file/') ? p.id.slice(5) : null, experimental: !!EXPERIMENTS[p.id], label: EXPERIMENTS[p.id] || null, removable: fileIds.has(p.id) }));
    // packs on disk the server hasn't picked up yet
    for (const f of files) if (!packs.find((p) => p.id === `file/${f.name}`)) packs.push({ id: `file/${f.name}`, source: 'world', file: f.name, enabled: false, pending: true, removable: true });
    for (const p of packs) { const f = files.find((x) => `file/${x.name}` === p.id); if (f) { p.size = f.size; p.dir = f.dir; } }
    return { source, packs, running: s.running, folder: `${L}/datapacks` };
  }

  // ---------- world folders ----------
  async function worlds(s) {
    const out = await s.host.sh(`cd ${q(s.dir)} && for d in * .[!.]*; do [ -d "$d" ] || continue; if [ -f "$d/level.dat" ]; then printf 'W\\t%s\\t%s\\t' "$(du -sk -- "$d" | cut -f1)" "$d"; base64 -w0 -- "$d/level.dat"; echo; else case "$d" in *.reset-*|spawnpoint-pre-restore-*|.spawnpoint-restore-*|*.pre-restore-*|*.old-*) printf 'X\\t%s\\t%s\\n' "$(du -sk -- "$d" | cut -f1)" "$d";; esac; fi; done; true`, { timeout: 300000 });
    const L = level(s);
    const list = []; const leftovers = [];
    for (const line of out.split('\n')) {
      const [k, kb, name, b64] = line.split('\t');
      if (k === 'W') {
        let ld = null; try { ld = readNbt(Buffer.from(b64 || '', 'base64'))?.Data; } catch { /* unreadable */ }
        const kind = name === L ? 'active' : /\.pre-restore-\d/.test(name) ? 'pre-restore' : /\.old-\d/.test(name) ? 'old' : /_nether$|_the_end$/.test(name) && list.find((w) => name.startsWith(w.name)) ? 'dimension' : 'world';
        list.push({ name, size: Number(kb) * 1024, kind, active: name === L, lastPlayed: ld?.LastPlayed ? Number(ld.LastPlayed) : null, version: ld?.Version?.Name || null, hardcore: !!(ld?.difficulty_settings?.hardcore ?? ld?.hardcore) });
      } else if (k === 'X') leftovers.push({ name, size: Number(kb) * 1024, kind: name.startsWith('.spawnpoint-restore-') ? 'staging' : /\.reset-/.test(name) ? 'reset' : 'pre-restore-files' });
    }
    list.sort((a, b) => (b.active - a.active) || (b.lastPlayed || 0) - (a.lastPlayed || 0));
    return { level: L, worlds: list, leftovers };
  }

  // ---------- map mods ----------
  async function mapInfo(s) {
    const out = await s.host.sh(`cd ${q(s.dir)} && ls mods plugins 2>/dev/null | grep -iE 'bluemap|squaremap|dynmap' ; echo ---; for f in config/bluemap/webserver.conf config/bluemap/core.conf squaremap/config.yml config/squaremap/config.yml dynmap/configuration.txt; do [ -f "$f" ] && { printf '@@%s\\n' "$f"; head -c 200000 -- "$f"; echo; }; done; true`);
    const [jars, conf = ''] = out.split('\n---\n');
    const files = {};
    for (const part of conf.split(/^@@/m).slice(1)) { const i = part.indexOf('\n'); files[part.slice(0, i)] = part.slice(i + 1); }
    const has = (re) => jars.split('\n').some((j) => re.test(j) && !/\.disabled$/.test(j));
    let found = null;
    if (has(/bluemap/i)) {
      const wc = files['config/bluemap/webserver.conf'] || '';
      const core = files['config/bluemap/core.conf'] || '';
      found = { mod: 'BlueMap', port: Number(wc.match(/^\s*port\s*[:=]\s*(\d+)/m)?.[1] || 8100), enabled: !/^\s*enabled\s*[:=]\s*false/m.test(wc),
        note: /accept-download\s*[:=]\s*false/.test(core) ? 'BlueMap is installed but not set up yet: set accept-download: true in config/bluemap/core.conf, then restart.' : null };
    } else if (has(/squaremap/i)) {
      const c = files['squaremap/config.yml'] || files['config/squaremap/config.yml'] || '';
      const block = c.match(/internal-webserver:[\s\S]*?(?=\n\S|$)/)?.[0] || '';
      found = { mod: 'squaremap', port: Number(block.match(/port:\s*(\d+)/)?.[1] || 8080), enabled: !/enabled:\s*false/.test(block) };
    } else if (has(/dynmap/i)) {
      const c = files['dynmap/configuration.txt'] || '';
      found = { mod: 'Dynmap', port: Number(c.match(/^webserver-port:\s*(\d+)/m)?.[1] || 8123), enabled: !/^disable-webserver:\s*true/m.test(c) };
    }
    if (!found) return { found: null };
    if (s.running && found.enabled) {
      const code = await s.host.sh(`curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:${found.port}/ || true`).catch(() => '');
      found.reachable = /^[23]\d\d$/.test(code.trim());
    } else found.reachable = false;
    return { found };
  }

  async function mapForward(s, port) {
    const key = `${s.id}:${port}`;
    if (!mapForwards.has(key)) mapForwards.set(key, s.host.forward(port, '127.0.0.1'));
    return mapForwards.get(key);
  }

  // ---------- routes ----------
  const base = '/api/servers/:sid/world';
  const audit = (s, action, detail) => db.audit(s.id, `world:${action}`, detail);
  const needLive = (s) => { if (!s.running || !s.status.online) throw new HttpError(409, 'Start the server first: this changes the running world.'); };

  app.get(base, async ({ params, query }) => info(ctx.server(params), { fresh: query.fresh === '1' }));
  app.get(`${base}/gamerules`, ({ params }) => gamerules(ctx.server(params)));
  app.put(`${base}/gamerules/:key`, async ({ params, body }) => setGamerule(ctx.server(params), params.key, body.value));
  app.post(`${base}/gamerules/reset`, async ({ params, body }) => {
    const s = ctx.server(params);
    const { rules } = await gamerules(s);
    const keys = Array.isArray(body.keys) ? new Set(body.keys) : null;
    const todo = rules.filter((r) => r.changed && (!keys || keys.has(r.key)));
    for (const r of todo) await setGamerule(s, r.key, r.default);
    return { reset: todo.map((r) => r.key) };
  });

  app.post(`${base}/time`, async ({ params, body }) => {
    const s = ctx.server(params); needLive(s);
    const presets = { sunrise: 23000, day: 'day', noon: 'noon', sunset: 12000, night: 'night', midnight: 'midnight' };
    let cmd;
    if (body.add != null) { const n = Math.round(Number(body.add)); if (!Number.isFinite(n)) throw new HttpError(400, 'bad time'); cmd = `time add ${n}`; }
    else if (presets[body.set] !== undefined) cmd = `time set ${presets[body.set]}`;
    else { const n = Math.round(Number(body.set)); if (!Number.isFinite(n) || n < 0) throw new HttpError(400, 'bad time'); cmd = `time set ${n}`; }
    const r = await s.command(cmd);
    audit(s, 'time', cmd);
    return { reply: r.reply, time: await liveTime(s) };
  });

  app.post(`${base}/weather`, async ({ params, body }) => {
    const s = ctx.server(params); needLive(s);
    if (!['clear', 'rain', 'thunder'].includes(body.weather)) throw new HttpError(400, 'weather is clear, rain or thunder');
    const secs = Math.round(Number(body.duration) || 0);
    const newStyle = (await savedState(s)).border != null;
    const r = await s.command(`weather ${body.weather}${secs > 0 ? ` ${newStyle ? `${secs}s` : secs}` : ''}`);
    weatherSeen.set(s.id, { state: body.weather, at: Date.now() });
    audit(s, 'weather', body);
    return { reply: r.reply };
  });

  app.post(`${base}/difficulty`, async ({ params, body }) => {
    const s = ctx.server(params);
    const d = String(body.difficulty || '').toLowerCase();
    if (!DIFFICULTIES.includes(d)) throw new HttpError(400, 'difficulty is peaceful, easy, normal or hard');
    if (s.running && s.status.online) {
      if (s.mgmt?.connected) await s.rpc('serversettings/difficulty/set', [d]);
      else await s.command(`difficulty ${d}`);
    }
    await s.setProperties({ difficulty: d }); // keeps it after a restart
    audit(s, 'difficulty', d);
    return { difficulty: d };
  });

  app.post(`${base}/border`, async ({ params, body }) => {
    const s = ctx.server(params); needLive(s);
    const newStyle = (await savedState(s)).border != null;
    const t = (sec) => (newStyle ? `${sec}s` : String(sec));
    const n = (v) => { const x = Number(v); if (!Number.isFinite(x)) throw new HttpError(400, 'numbers only'); return x; };
    const cmds = [];
    if (body.centerX != null && body.centerZ != null) cmds.push(`worldborder center ${n(body.centerX)} ${n(body.centerZ)}`);
    if (body.size != null) {
      const size = n(body.size); if (size < 1 || size > 59999968) throw new HttpError(400, 'The border size is between 1 and 59,999,968 blocks.');
      const over = Math.max(0, Math.round(n(body.over || 0)));
      cmds.push(`worldborder set ${size}${over ? ' ' + t(over) : ''}`);
    }
    if (body.warningDistance != null) cmds.push(`worldborder warning distance ${Math.max(0, Math.round(n(body.warningDistance)))}`);
    if (body.warningTime != null) cmds.push(`worldborder warning time ${t(Math.max(0, Math.round(n(body.warningTime))))}`);
    if (body.damage != null) cmds.push(`worldborder damage amount ${Math.max(0, n(body.damage))}`);
    if (body.buffer != null) cmds.push(`worldborder damage buffer ${Math.max(0, n(body.buffer))}`);
    const replies = [];
    for (const c of cmds) {
      const r = await s.command(c);
      if (r.reply && /Incorrect|Unknown|Invalid|cannot|can't/i.test(r.reply)) throw new HttpError(400, r.reply);
      replies.push(r.reply);
    }
    await s.query('save-all'); // writes the border file so the page shows the new values
    audit(s, 'border', body);
    return { replies };
  });

  app.post(`${base}/spawn`, async ({ params, body }) => {
    const s = ctx.server(params); needLive(s);
    const [x, y, z] = [body.x, body.y, body.z].map((v) => Math.round(Number(v)));
    if (![x, y, z].every(Number.isFinite)) throw new HttpError(400, 'x, y and z are whole numbers');
    const r = await s.command(`setworldspawn ${x} ${y} ${z}`);
    await s.query('save-all');
    audit(s, 'spawn', { x, y, z });
    return { reply: r.reply };
  });

  app.get(`${base}/datapacks`, ({ params }) => datapacks(ctx.server(params)));
  app.post(`${base}/datapacks/toggle`, async ({ params, body }) => {
    const s = ctx.server(params); needLive(s);
    const id = String(body.id || '');
    if (!id || /["\n\\]/.test(id)) throw new HttpError(400, 'bad pack id');
    const r = await s.command(`datapack ${body.enable ? 'enable' : 'disable'} "${id}"`);
    if (r.reply && !/^(Enabling|Disabling) data pack/i.test(r.reply)) throw new HttpError(400, r.reply.replace(/<--\[HERE\]$/, ''));
    audit(s, body.enable ? 'datapack-enable' : 'datapack-disable', id);
    return { reply: r.reply };
  });
  app.post(`${base}/datapacks/upload`, async ({ params, query, req }) => {
    const s = ctx.server(params);
    const name = P.basename(String(query.name || '')).replace(/[^\w.() +-]+/g, '_');
    if (!/\.zip$/i.test(name)) throw new HttpError(400, 'Data packs are uploaded as .zip files.');
    const abs = s.resolve(`${level(s)}/datapacks/${name}`);
    if (await s.host.exists(abs)) throw new HttpError(409, `A data pack called ${name} is already installed. Remove it first to replace it.`);
    await s.host.writeFile(abs, req);
    const check = await s.host.sh(`if command -v unzip >/dev/null; then unzip -Z1 ${q(abs)} | grep -c -E '^pack\\.mcmeta$'; elif command -v python3 >/dev/null; then python3 -c 'import zipfile,sys; print(int("pack.mcmeta" in zipfile.ZipFile(sys.argv[1]).namelist()))' ${q(abs)}; else echo 1; fi`).catch(() => '0');
    if (!Number(check.trim())) {
      await s.host.sh(`rm -f -- ${q(abs)}`);
      throw new HttpError(422, "That zip isn't a data pack: there's no pack.mcmeta at its top level. (Mods go on the Mods page; a zip with a folder inside needs repacking.)");
    }
    let enabled = false;
    if (s.running && s.status.online) {
      await s.query('datapack list available'); // makes the server notice the new file
      const r = await s.command(`datapack enable "file/${name}"`).catch(() => null);
      enabled = !!r?.reply && /Enabling|enabled/i.test(r.reply) && !/Unknown/i.test(r.reply);
    }
    audit(s, 'datapack-upload', name);
    return { name, enabled };
  }, { raw: true });
  app.delete(`${base}/datapacks/:name`, async ({ params }) => {
    const s = ctx.server(params);
    const name = params.name;
    if (!name || name.includes('/') || name.startsWith('.')) throw new HttpError(400, 'bad data pack');
    const abs = s.resolve(`${level(s)}/datapacks/${name}`);
    if (!(await s.host.exists(abs))) throw new HttpError(404, 'No such data pack file.');
    if (s.running && s.status.online) await s.command(`datapack disable "file/${name}"`).catch(() => {});
    const aside = s.resolve(`.spawnpoint/removed-datapacks/${stamp()}-${name}`);
    await s.host.sh(`mkdir -p ${q(P.dirname(aside))} && mv -- ${q(abs)} ${q(aside)}`);
    audit(s, 'datapack-remove', name);
    return { ok: true, keptAt: P.relative(s.dir, aside) };
  });

  app.get(`${base}/worlds`, ({ params }) => worlds(ctx.server(params)));

  app.post(`${base}/switch`, async ({ params, body }) => {
    const s = ctx.server(params);
    const name = String(body.name || '');
    if (!NAME_OK.test(name)) throw new HttpError(400, 'bad world name');
    if (!(await s.host.exists(s.resolve(`${name}/level.dat`)))) throw new HttpError(404, `"${name}" isn't a world folder (no level.dat).`);
    if (name === level(s)) return { ok: true, unchanged: true };
    return s.exclusive('Switching worlds', async () => {
      progress(s, { op: 'switch', stage: 'stopping', message: 'Stopping the server' });
      const was = await s.stopAndWait();
      const from = level(s);
      await s.setProperties({ 'level-name': name });
      if (was) { progress(s, { stage: 'starting', message: `Starting with ${name}` }); await s.startAndWait(); }
      sizeCache.delete(s.id);
      audit(s, 'switch', { from, to: name });
      progress(s, { done: true, message: `Now playing ${name}` });
      return { ok: true, from, to: name, restarted: was };
    });
  });

  app.delete(`${base}/folders/:name`, async ({ params, query }) => {
    const s = ctx.server(params);
    const name = params.name;
    if (!name || name.includes('/') || name === '.' || name === '..') throw new HttpError(400, 'bad folder');
    const L = level(s);
    if ([L, `${L}_nether`, `${L}_the_end`].includes(name)) throw new HttpError(409, "That's the world the server is using. Switch to another world first.");
    const abs = s.resolve(name);
    const ok = await s.host.sh(`[ -f ${q(abs + '/level.dat')} ] && echo world; case ${q(name)} in *.reset-*|spawnpoint-pre-restore-*|.spawnpoint-restore-*|*.pre-restore-*|*.old-*) echo leftover;; esac; true`);
    if (!/world|leftover/.test(ok)) throw new HttpError(400, 'Only world folders and spawnpoint leftovers can be deleted here (use Files for anything else).');
    return s.exclusive(`Deleting ${name}`, async () => {
      let archived = null;
      if (query.archive === '1') {
        progress(s, { op: 'delete', stage: 'archiving', message: `Archiving ${name} first` });
        archived = (await ctx.services.backups?.archiveFolders?.(s, [name], { label: `${name} before delete`, reason: 'pre-delete' }))?.file || null;
        if (!archived) throw new HttpError(500, 'Archiving failed, nothing was deleted.');
      }
      await s.host.sh(`rm -rf -- ${q(abs)}`, { timeout: 600000 });
      audit(s, 'delete-folder', { name, archived });
      progress(s, { done: true, message: `Deleted ${name}` });
      return { ok: true, archived };
    });
  });

  // New world: back up, stop, move the current world aside (<level>.old-<ts>), set generation options, start.
  app.post(`${base}/new`, async ({ params, body }) => {
    const s = ctx.server(params);
    const type = body.levelType || 'minecraft:normal';
    if (!LEVEL_TYPES.includes(type)) throw new HttpError(400, 'unknown world type');
    const diff = body.difficulty ? String(body.difficulty) : null;
    if (diff && !DIFFICULTIES.includes(diff)) throw new HttpError(400, 'bad difficulty');
    const seed = body.seed == null ? '' : String(body.seed).trim().slice(0, 100);
    const newName = body.name ? String(body.name).trim() : null;
    if (newName && !NAME_OK.test(newName)) throw new HttpError(400, 'World names use letters, digits, spaces, dots, dashes and underscores.');
    const experiments = (Array.isArray(body.experiments) ? body.experiments : []).filter((e) => EXPERIMENTS[e]);
    return s.exclusive('Creating a new world', async () => {
      const ts = stamp();
      const L = level(s);
      const target = newName || L;
      if (newName && newName !== L && await s.host.exists(s.resolve(newName))) throw new HttpError(409, `A folder called "${newName}" already exists.`);
      let backup = null;
      if (await s.host.exists(s.resolve(`${L}/level.dat`))) {
        progress(s, { op: 'new-world', stage: 'backup', message: 'Backing up the current world' });
        busyLabel(s, 'New world: backing up the current world');
        backup = (await ctx.services.backups?.create(s, { reason: 'pre-new-world', label: 'before new world' }))?.file || null;
      }
      progress(s, { op: 'new-world', stage: 'stopping', message: 'Stopping the server' });
      busyLabel(s, 'New world: stopping the server');
      const was = await s.stopAndWait();
      const keptAs = [];
      try {
        if (target === L) {
          for (const suffix of ['', '_nether', '_the_end']) {
            const cur = s.resolve(L + suffix);
            if (await s.host.exists(cur)) { await s.host.sh(`mv -- ${q(cur)} ${q(`${cur}.old-${ts}`)}`); keptAs.push(`${L + suffix}.old-${ts}`); }
          }
        }
        await s.setProperties({
          'level-name': target, 'level-seed': seed, 'level-type': type,
          'generate-structures': body.generateStructures === false ? 'false' : 'true',
          hardcore: body.hardcore ? 'true' : 'false',
          ...(diff ? { difficulty: diff } : {}),
          'initial-enabled-packs': ['vanilla', ...experiments].join(','),
        });
      } catch (e) {
        if (was) await s.startAndWait().catch(() => {});
        throw e;
      }
      sizeCache.delete(s.id);
      audit(s, 'new-world', { target, seed, type, keptAs, backup });
      if (body.start !== false) {
        progress(s, { stage: 'starting', message: 'Starting the server: the new world is generated now' });
        busyLabel(s, 'New world: starting the server');
        await s.startAndWait();
      }
      progress(s, { done: true, message: 'New world ready' });
      return { ok: true, level: target, keptAs, backup, started: body.start !== false };
    });
  });

  // Reset the Nether or the End: back up, stop, move that dimension's folder aside, start (it regenerates).
  app.post(`${base}/reset-dimension`, async ({ params, body }) => {
    const s = ctx.server(params);
    const dim = body.dimension === 'end' ? 'end' : body.dimension === 'nether' ? 'nether' : null;
    if (!dim) throw new HttpError(400, 'dimension is nether or end');
    return s.exclusive(`Resetting the ${dim === 'end' ? 'End' : 'Nether'}`, async () => {
      const L = level(s);
      const cands = dim === 'nether' ? [`${L}/dimensions/minecraft/the_nether`, `${L}/DIM-1`, `${L}_nether/DIM-1`] : [`${L}/dimensions/minecraft/the_end`, `${L}/DIM1`, `${L}_the_end/DIM1`];
      const found = [];
      for (const c of cands) if (await s.host.exists(s.resolve(c))) found.push(c);
      if (!found.length) throw new HttpError(404, `There's no ${dim === 'end' ? 'End' : 'Nether'} in this world yet, nothing to reset.`);
      progress(s, { op: 'reset', stage: 'backup', message: 'Backing up the world first' });
      busyLabel(s, `Reset: backing up the world`);
      const backup = (await ctx.services.backups?.create(s, { reason: 'pre-reset', label: `before ${dim} reset` }))?.file || null;
      progress(s, { stage: 'stopping', message: 'Stopping the server' });
      busyLabel(s, 'Reset: stopping the server');
      const was = await s.stopAndWait();
      const ts = stamp(); const keptAs = [];
      for (const c of found) {
        const aside = `${L}.reset-${dim}-${ts}${found.length > 1 ? '-' + keptAs.length : ''}`;
        await s.host.sh(`mv -- ${q(s.resolve(c))} ${q(s.resolve(aside))}`);
        keptAs.push(aside);
      }
      sizeCache.delete(s.id);
      if (was) { progress(s, { stage: 'starting', message: 'Starting the server' }); busyLabel(s, 'Reset: starting the server'); await s.startAndWait(); }
      audit(s, 'reset-dimension', { dim, keptAs, backup });
      progress(s, { done: true, message: `The ${dim === 'end' ? 'End' : 'Nether'} will generate fresh` });
      return { ok: true, keptAs, backup, restarted: was };
    });
  });

  app.get(`${base}/map`, async ({ params }) => mapInfo(ctx.server(params)));

  // Reverse proxy to the map mod's web server on the host (through an SSH forward when remote).
  app.get('/api/servers/:sid/map/*', async ({ params, req, res, url }) => {
    const s = ctx.server(params);
    const { found } = await mapInfo(s);
    if (!found) throw new HttpError(404, 'No map mod (BlueMap, squaremap or Dynmap) is installed.');
    const fw = await mapForward(s, found.port);
    const rest = params.rest || '';
    if (/(^|\/)\.\.(\/|$)/.test(rest)) throw new HttpError(400, 'bad path');
    const headers = {};
    for (const h of ['accept', 'accept-encoding', 'accept-language', 'if-none-match', 'if-modified-since', 'range', 'cache-control']) if (req.headers[h]) headers[h] = req.headers[h];
    await new Promise((resolve) => {
      const up = http.request({ host: fw.host, port: fw.port, path: '/' + rest.split('/').map(encodeURIComponent).join('/') + url.search, method: 'GET', headers, timeout: 20000 }, (r) => {
        const out = {};
        for (const [k, v] of Object.entries(r.headers)) if (!['connection', 'keep-alive', 'transfer-encoding', 'set-cookie', 'content-security-policy', 'x-frame-options', 'strict-transport-security'].includes(k)) out[k] = v;
        if (r.statusCode >= 300 && r.statusCode < 400 && out.location?.startsWith('/')) out.location = `/api/servers/${encodeURIComponent(s.id)}/map${out.location}`;
        res.writeHead(r.statusCode, out);
        r.pipe(res); r.on('end', resolve); r.on('error', resolve);
      });
      up.on('timeout', () => up.destroy(new Error('timeout')));
      up.on('error', (e) => { if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end(`The ${found.mod} web server isn't answering on port ${found.port}: ${e.message}`); resolve(); });
      req.on('close', () => up.destroy());
      up.end();
    });
  });

  ctx.services.world = { info: (s) => info(s), level };
}
