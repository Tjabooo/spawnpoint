// What every server.properties key of a modern Java server means: group, type, limits, default, a plain-language
// description, and how a change takes effect: 'live' (management API serversettings/* applies it at once),
// 'restart' (read at startup only) or 'newWorld' (only used when a new world is generated).
// `rpc` names the management API setting; `legacy` keys moved to game rules in newer versions and only show when present.

export const GROUPS = [
  { id: 'gameplay', label: 'Gameplay', icon: 'gamepad', desc: 'Difficulty, game mode and how the game plays for everyone.' },
  { id: 'world', label: 'World', icon: 'globe', desc: 'How new worlds are generated and which world the server loads.' },
  { id: 'players', label: 'Players', icon: 'users', desc: 'Who can join, how many, and what operators may do.' },
  { id: 'network', label: 'Network', icon: 'wifi', desc: 'Ports, addresses and what the server tells the multiplayer list.' },
  { id: 'security', label: 'Security', icon: 'shield', desc: 'Account checks, chat signing and proxies.' },
  { id: 'performance', label: 'Performance', icon: 'gauge', desc: 'Render distances, tick watchdog and disk/network trade-offs.' },
  { id: 'resourcepack', label: 'Resource pack', icon: 'image', desc: 'A pack players download when they join.' },
  { id: 'connections', label: 'Connections', icon: 'link', desc: 'RCON and the management API: how this dashboard controls the server.' },
  { id: 'advanced', label: 'Advanced', icon: 'code', desc: 'Rarely needed settings. Change these only if you know why.' },
];

const onOff = (key, label, group, def, desc, extra = {}) => ({ key, label, group, type: 'bool', default: def, desc, effect: 'restart', ...extra });
const int = (key, label, group, def, min, max, desc, extra = {}) => ({ key, label, group, type: 'int', default: def, min, max, desc, effect: 'restart', ...extra });
const str = (key, label, group, def, desc, extra = {}) => ({ key, label, group, type: 'string', default: def, desc, effect: 'restart', ...extra });
const choice = (key, label, group, def, options, desc, extra = {}) => ({ key, label, group, type: 'enum', default: def, options, desc, effect: 'restart', ...extra });
const opts = (...pairs) => pairs.map(([value, label, hint]) => ({ value, label, hint }));

export const SCHEMA = [
  { key: 'motd', label: 'MOTD', group: 'general', type: 'motd', default: 'A Minecraft Server', effect: 'live', rpc: 'motd',
    desc: 'The message under your server\'s name in the multiplayer list. Two lines, § colour codes allowed.' },
  // ---------- gameplay ----------
  choice('difficulty', 'Difficulty', 'gameplay', 'easy', opts(['peaceful', 'Peaceful', 'No hostile mobs, hunger never drains'], ['easy', 'Easy'], ['normal', 'Normal'], ['hard', 'Hard', 'Mobs hit harder, zombies break doors']),
    'How dangerous the world is. Peaceful removes hostile mobs entirely.', { effect: 'live', rpc: 'difficulty', essential: true }),
  choice('gamemode', 'Default game mode', 'gameplay', 'survival', opts(['survival', 'Survival'], ['creative', 'Creative'], ['adventure', 'Adventure', "Can't break or place blocks freely"], ['spectator', 'Spectator']),
    'The game mode new players start in.', { effect: 'live', rpc: 'game_mode', essential: true }),
  onOff('force-gamemode', 'Force game mode on join', 'gameplay', false, 'Put every player back into the default game mode each time they join, not only the first time.', { effect: 'live', rpc: 'force_game_mode' }),
  onOff('hardcore', 'Hardcore', 'gameplay', false, 'One life: players who die are switched to spectator. Also locks difficulty to hard.'),
  onOff('allow-flight', 'Allow flight', 'gameplay', false, 'Stops the server kicking players for "flying". Turn on if you use mods or plugins that let players fly or glide (jetpacks, hang gliders); otherwise lag can falsely kick people.', { effect: 'live', rpc: 'allow_flight' }),
  int('spawn-protection', 'Spawn protection radius', 'gameplay', 16, 0, 29999984, 'Blocks around the world spawn that only operators can build in or break. 0 turns it off. Has no effect while no one is an operator.', { effect: 'live', rpc: 'spawn_protection_radius', unit: 'blocks' }),
  onOff('pvp', 'Player vs player', 'gameplay', true, 'Whether players can hurt each other. (Newer versions moved this to the pvp game rule.)', { legacy: true }),
  onOff('allow-nether', 'Allow the Nether', 'gameplay', true, 'Whether Nether portals work. (Newer versions moved this to a game rule.)', { legacy: true }),
  onOff('spawn-monsters', 'Spawn monsters', 'gameplay', true, 'Whether hostile mobs spawn. (Newer versions moved this to a game rule.)', { legacy: true }),
  onOff('spawn-animals', 'Spawn animals', 'gameplay', true, 'Whether animals spawn. (Removed in newer versions.)', { legacy: true }),
  onOff('spawn-npcs', 'Spawn villagers', 'gameplay', true, 'Whether villagers spawn. (Removed in newer versions.)', { legacy: true }),
  onOff('enable-command-block', 'Command blocks', 'gameplay', false, 'Let command blocks run commands. (Newer versions moved this to a game rule.)', { legacy: true }),

  // ---------- world ----------
  str('level-name', 'World folder', 'world', 'world', 'The folder the server loads its world from. Point it at another folder to switch worlds; a missing folder means a brand new world is generated.', { essential: false }),
  str('level-seed', 'Seed', 'world', '', 'The seed for new worlds. Leave empty for a random one. Changing it does not affect a world that already exists.', { effect: 'newWorld', placeholder: 'random' }),
  choice('level-type', 'World type', 'world', 'minecraft:normal', opts(['minecraft:normal', 'Normal'], ['minecraft:flat', 'Superflat'], ['minecraft:large_biomes', 'Large biomes'], ['minecraft:amplified', 'Amplified', 'Very tall terrain, heavy on the CPU'], ['minecraft:single_biome_surface', 'Single biome']),
    'Terrain style for new worlds.', { effect: 'newWorld', allowCustom: true }),
  str('generator-settings', 'Generator settings', 'world', '{}', 'JSON settings for the world type (superflat layers, single biome choice). Only used for new worlds.', { effect: 'newWorld', mono: true }),
  onOff('generate-structures', 'Generate structures', 'world', true, 'Villages, temples, strongholds and other structures in new worlds.', { effect: 'newWorld' }),
  int('max-world-size', 'World border radius', 'world', 29999984, 1, 29999984, 'Largest radius (in blocks from 0,0) the world border can be set to. The actual border is set in-game or on the World page.', { unit: 'blocks' }),
  str('initial-enabled-packs', 'Data packs enabled on creation', 'world', 'vanilla', 'Comma-separated data packs turned on when a new world is created (for example update_1_21 to try experiments).', { effect: 'newWorld', mono: true }),
  str('initial-disabled-packs', 'Data packs disabled on creation', 'world', '', 'Comma-separated data packs that stay off when a new world is created.', { effect: 'newWorld', mono: true }),

  // ---------- players ----------
  int('max-players', 'Max players', 'players', 20, 0, 2147483647, 'How many players can be online at once. Operators can join even when it is full if they are allowed to bypass the limit.', { effect: 'live', rpc: 'max_players', essential: true, unit: 'players' }),
  onOff('white-list', 'Whitelist', 'players', false, 'Only players on the whitelist can join. Manage the list on the Access page.', { effect: 'live', rpc: 'use_allowlist', essential: true }),
  onOff('enforce-whitelist', 'Kick players not on the whitelist', 'players', false, 'When the whitelist is turned on or reloaded, kick everyone online who is not on it.', { effect: 'live', rpc: 'enforce_allowlist' }),
  int('player-idle-timeout', 'Kick idle players after', 'players', 0, 0, 2147483647, 'Minutes of no activity before a player is kicked. 0 means never.', { effect: 'live', rpc: 'player_idle_timeout', unit: 'min' }),
  onOff('hide-online-players', 'Hide who is online', 'players', false, 'The multiplayer list shows only the player count, not the names when someone hovers it.', { effect: 'live', rpc: 'hide_online_players' }),
  choice('op-permission-level', 'Operator permission level', 'players', '4', opts(['1', '1: bypass spawn protection'], ['2', '2: + cheat commands and command blocks'], ['3', '3: + kick, ban, op others'], ['4', '4: everything, including /stop']),
    'What operators added with /op are allowed to do.', { effect: 'live', rpc: 'operator_user_permission_level', intEnum: true }),
  choice('function-permission-level', 'Function permission level', 'players', '2', opts(['1', '1'], ['2', '2 (default)'], ['3', '3'], ['4', '4']),
    'Permission level that data pack functions run with.', { intEnum: true }),
  int('chat-spam-threshold-seconds', 'Chat spam window', 'players', 10, 0, 3600, 'Players are kicked for sending too many chat messages within this many seconds.', { unit: 's' }),
  int('command-spam-threshold-seconds', 'Command spam window', 'players', 10, 0, 3600, 'Players are kicked for sending too many commands within this many seconds.', { unit: 's' }),
  onOff('enable-code-of-conduct', 'Code of conduct', 'players', false, 'Show players the rules from the codeofconduct/ folder (one text file per language, like en_us.txt) and make them accept before playing.'),
  onOff('accepts-transfers', 'Accept transfers', 'players', false, 'Let other servers send players here with /transfer (for multi-server networks).', { effect: 'live', rpc: 'accept_transfers' }),

  // ---------- network ----------
  int('server-port', 'Game port', 'network', 25565, 1, 65535, 'The port players connect to. If you change it, also update your router or tunnel.', { essential: false }),
  str('server-ip', 'Listen address', 'network', '', 'Only listen on this network address. Leave empty to listen on all of them (the usual choice).', { mono: true, placeholder: 'all addresses' }),
  onOff('enable-status', 'Show in the server list', 'network', true, 'Answer server list pings with the MOTD, icon and player count. When off the server shows as offline in the list but people can still join.', { effect: 'live', rpc: 'status_replies' }),
  onOff('enable-legacy-status', 'Answer old clients', 'network', true, 'Reply to the server list pings of very old Minecraft versions (before 1.7).'),
  onOff('enable-query', 'GameSpy query', 'network', false, 'Answer the old UDP "query" protocol some server-list websites and tools use to read player names.'),
  int('query.port', 'Query port', 'network', 25565, 1, 65535, 'UDP port for the query protocol.'),
  int('rate-limit', 'Packet rate limit', 'network', 0, 0, 100000, 'Kick players who send more than this many packets per second. 0 turns it off.', { unit: '/s' }),
  str('bug-report-link', 'Bug report link', 'network', '', 'A link players see in the pause and disconnect screens to report problems with your server.', { placeholder: 'https://…' }),
  str('status-contact-details', 'Contact details', 'network', '', 'Contact info included in status replies for tools that read it.'),
  int('status-heartbeat-interval', 'Status heartbeat', 'network', 0, 0, 86400, 'Seconds between status updates the management API pushes to connected tools. 0 turns it off.', { effect: 'live', rpc: 'status_heartbeat_interval', unit: 's' }),

  // ---------- security ----------
  onOff('online-mode', 'Online mode (verify accounts)', 'security', true, 'Check every player with Mojang so nobody can join with someone else\'s name. Only turn this off behind a proxy like Velocity that checks accounts itself.', { essential: false, warnOff: 'Anyone can join with any name, including yours, and get your operator rights.' }),
  onOff('enforce-secure-profile', 'Require signed chat', 'security', true, 'Only let players join if their chat messages are signed by Mojang (chat reporting). Turn off to allow players with chat signing disabled.'),
  onOff('prevent-proxy-connections', 'Block VPN/proxy logins', 'security', false, 'Refuse players whose connection comes from a different IP than the one Mojang saw. Can block legitimate players on some networks.'),
  onOff('log-ips', 'Log player IPs', 'security', true, 'Write player IP addresses to the server log.'),
  str('text-filtering-config', 'Text filter config', 'security', '', 'Settings for an external chat filtering service. Leave empty.', { mono: true }),
  int('text-filtering-version', 'Text filter version', 'security', 0, 0, 1, 'Protocol version for the chat filtering service.'),
  int('key-rotation-period-seconds', 'Key rotation period', 'security', 60, 0, 86400, 'How often the server rotates its internal signing keys, in seconds. Leave at the default.', { unit: 's' }),

  // ---------- performance ----------
  int('view-distance', 'View distance', 'performance', 10, 3, 32, 'How many chunks around each player the server sends, so how far players can see. Every step costs memory and bandwidth; 8-12 suits most servers.', { effect: 'live', rpc: 'view_distance', unit: 'chunks', essential: true }),
  int('simulation-distance', 'Simulation distance', 'performance', 10, 3, 32, 'How many chunks around each player are "alive": mobs move, crops grow, redstone runs. Lower it first when the server lags; it costs much more CPU than view distance.', { effect: 'live', rpc: 'simulation_distance', unit: 'chunks' }),
  int('entity-broadcast-range-percentage', 'Entity visibility range', 'performance', 100, 10, 1000, 'How far away players see mobs and items, as a percentage of the normal range. Lower saves bandwidth.', { effect: 'live', rpc: 'entity_broadcast_range', unit: '%' }),
  int('pause-when-empty-seconds', 'Pause when empty after', 'performance', 60, 0, 2147483647, 'Seconds with nobody online before the server stops ticking to save CPU. 0 never pauses (needed for farms or command blocks that should keep running).', { effect: 'live', rpc: 'pause_when_empty_seconds', unit: 's' }),
  int('max-tick-time', 'Watchdog timeout', 'performance', 60000, -1, 2147483647, 'If one game tick takes longer than this many milliseconds the server assumes it froze and shuts itself down. -1 disables the watchdog (useful for slow world upgrades).', { unit: 'ms' }),
  int('network-compression-threshold', 'Compression threshold', 'performance', 256, -1, 65535, 'Packets larger than this many bytes are compressed. -1 turns compression off (for servers on the same LAN as players), 0 compresses everything.', { unit: 'bytes' }),
  onOff('sync-chunk-writes', 'Safe chunk writes', 'performance', true, 'Write chunks to disk synchronously. Safer against corruption on a crash, a bit slower on slow disks.'),
  choice('region-file-compression', 'Region file compression', 'performance', 'deflate', opts(['deflate', 'Deflate (default)'], ['lz4', 'LZ4', 'Faster, bigger files'], ['none', 'None', 'Fastest, biggest files']),
    'How world chunks are compressed on disk. Only applies to chunks written from now on.'),
  int('max-chained-neighbor-updates', 'Chained block update limit', 'performance', 1000000, -1, 2147483647, 'Limit on consecutive block updates before the rest are skipped; protects against lag machines. -1 is unlimited.'),
  onOff('use-native-transport', 'Native networking (Linux)', 'performance', true, 'Use Linux\'s faster networking (epoll). Leave on.'),

  // ---------- resource pack ----------
  str('resource-pack', 'Pack download URL', 'resourcepack', '', 'Direct download link to a .zip resource pack players get when they join.', { placeholder: 'https://…/pack.zip' }),
  str('resource-pack-sha1', 'Pack SHA-1', 'resourcepack', '', 'SHA-1 hash of the zip so players re-download it only when it changes. Recommended.', { mono: true }),
  str('resource-pack-id', 'Pack UUID', 'resourcepack', '', 'Optional UUID that identifies the pack in the client.', { mono: true }),
  onOff('require-resource-pack', 'Require the pack', 'resourcepack', false, 'Players who decline the pack are disconnected.'),
  str('resource-pack-prompt', 'Prompt message', 'resourcepack', '', 'Text shown in the download prompt (JSON text component or plain text).'),

  // ---------- connections ----------
  onOff('enable-rcon', 'RCON', 'connections', false, 'Remote console: lets this dashboard run commands and read their replies.', { connection: true }),
  int('rcon.port', 'RCON port', 'connections', 25575, 1, 65535, 'TCP port RCON listens on.', { connection: true }),
  { key: 'rcon.password', label: 'RCON password', group: 'connections', type: 'secret', default: '', desc: 'Anyone who can reach the RCON port with this password has full control. Use a long random one.', effect: 'restart', connection: true },
  onOff('broadcast-rcon-to-ops', 'Show RCON commands to ops', 'connections', true, 'Echo commands run over RCON (by this dashboard) into operators\' chat.', { connection: true }),
  onOff('broadcast-console-to-ops', 'Show console commands to ops', 'connections', true, 'Echo commands typed in the server console into operators\' chat.', { connection: true }),
  onOff('management-server-enabled', 'Management API', 'connections', false, 'Minecraft\'s built-in management API: live player list, settings and events for this dashboard.', { connection: true }),
  str('management-server-host', 'Management API address', 'connections', 'localhost', 'Network address the management API listens on. Keep it on localhost: the dashboard reaches it through its own connection.', { connection: true, mono: true }),
  int('management-server-port', 'Management API port', 'connections', 0, 0, 65535, 'TCP port of the management API. 0 picks a random one.', { connection: true }),
  { key: 'management-server-secret', label: 'Management API secret', group: 'connections', type: 'secret', default: '', desc: '40-character token the dashboard sends to authenticate. Generated automatically if empty.', effect: 'restart', connection: true },
  onOff('management-server-tls-enabled', 'Management API TLS', 'connections', true, 'Encrypt the management API connection. Needs a keystore; not needed on localhost.', { connection: true }),
  str('management-server-tls-keystore', 'TLS keystore', 'connections', '', 'Path to a PKCS12 keystore for TLS.', { connection: true, mono: true }),
  { key: 'management-server-tls-keystore-password', label: 'TLS keystore password', group: 'connections', type: 'secret', default: '', desc: 'Password of the TLS keystore.', effect: 'restart', connection: true },
  str('management-server-allowed-origins', 'Allowed browser origins', 'connections', '', 'Comma-separated web origins allowed to open the management API from a browser. Leave empty.', { connection: true, mono: true }),

  // ---------- advanced ----------
  onOff('enable-jmx-monitoring', 'JMX monitoring', 'advanced', false, 'Expose tick-time statistics over Java\'s JMX for external monitoring tools.'),
  str('allowed-connection-ids', 'Allowed connection IDs', 'advanced', '', 'Newer setting for restricting which connection types may join. Leave empty unless you know you need it.', { mono: true }),
  str('debug', 'Debug', 'advanced', 'false', 'Legacy debug flag.', { legacy: true }),
  str('snooper-enabled', 'Snooper', 'advanced', 'true', 'Removed in newer versions.', { legacy: true }),
  int('max-build-height', 'Max build height', 'advanced', 256, 64, 320, 'Removed in newer versions.', { legacy: true }),
];

export const BY_KEY = new Map(SCHEMA.map((s) => [s.key, s]));

// Validate a value against the schema; returns the normalized string or throws an Error with a plain message.
export function validate(key, value) {
  if (value === null) return null; // delete (unknown keys only, checked by the caller)
  const s = BY_KEY.get(key);
  let v = typeof value === 'boolean' ? String(value) : String(value ?? '');
  if (key === 'motd') { v = v.replace(/\r/g, ''); if (v.split('\n').length > 2) throw new Error('MOTD: at most two lines'); }
  else if (/[\r\n]/.test(v)) throw new Error(`${s?.label || key}: line breaks are not allowed`);
  if (!s) return v;
  if (s.type === 'bool') {
    if (v !== 'true' && v !== 'false') throw new Error(`${s.label}: must be on or off`);
  } else if (s.type === 'int') {
    v = v.trim();
    if (!/^-?\d+$/.test(v)) throw new Error(`${s.label}: must be a whole number`);
    const n = Number(v);
    if (s.min != null && n < s.min) throw new Error(`${s.label}: must be at least ${s.min}`);
    if (s.max != null && n > s.max) throw new Error(`${s.label}: must be at most ${s.max}`);
    v = String(n);
  } else if (s.type === 'enum') {
    if (!s.allowCustom && !s.options.some((o) => o.value === v)) throw new Error(`${s.label}: must be one of ${s.options.map((o) => o.label).join(', ')}`);
  }
  if (key === 'motd' && v.length > 512) throw new Error('MOTD: too long');
  return v;
}

// Value as the management API wants it for serversettings/<rpc>/set.
export function rpcValue(s, v) {
  if (s.type === 'bool') return v === 'true';
  if (s.type === 'int' || s.intEnum) return Number(v);
  return v;
}

// JSON-safe schema for the browser.
export const publicSchema = () => SCHEMA.map((s) => ({ ...s, default: s.type === 'bool' ? String(s.default) : String(s.default ?? '') }));
