// Command autocomplete engine for the console (pure, no DOM; unit-tested in test/console.test.mjs).
// Walks the compact brigadier tree from GET /reports/commands:
//   node = { c: { name: node }, x: executable, r: [redirect path], p: parser, o: parser props, s: suggestion, h: from /help }
//
// complete(tree, text, env) → {
//   ok, error,                 // error: why the command can't be valid (unknown literal…)
//   start, end, partial,       // the span of text that a suggestion replaces
//   suggestions: [{ value, label, kind, detail }],
//   usage: [{ text, state: 'done'|'current'|'next'|'more', optional }],
//   arg: { name, parser, about } | null,   // the argument being typed, explained
//   executable,                // the text so far is a complete command
// }
// env: { players: ['Steve'], registry(name) → ids[] | null (null = not loaded yet; caller re-runs when it is) }

const SELECTORS = [['@a', 'all players'], ['@p', 'nearest player'], ['@r', 'random player'], ['@s', 'the executor'], ['@e', 'all entities'], ['@n', 'nearest entity']];
const COLORS = ['black', 'dark_blue', 'dark_green', 'dark_aqua', 'dark_red', 'dark_purple', 'gold', 'gray', 'dark_gray', 'blue', 'green', 'aqua', 'red', 'light_purple', 'yellow', 'white', 'reset'];
const STATIC = {
  bool: ['true', 'false'],
  gamemode: ['survival', 'creative', 'adventure', 'spectator'],
  entity_anchor: ['eyes', 'feet'],
  heightmap: ['world_surface', 'motion_blocking', 'motion_blocking_no_leaves', 'ocean_floor'],
  swizzle: ['x', 'y', 'z', 'xy', 'xz', 'yz', 'xyz'],
  template_mirror: ['none', 'front_back', 'left_right'],
  template_rotation: ['none', 'clockwise_90', '180', 'counterclockwise_90'],
  operation: ['=', '+=', '-=', '*=', '/=', '%=', '<', '>', '><'],
  team_color: COLORS, color: COLORS,
  scoreboard_slot: ['list', 'sidebar', 'below_name'],
};
// Registry behind an argument parser (the rest come from o.registry).
const PARSER_REGISTRY = {
  item_stack: 'item', item_predicate: 'item', block_state: 'block', block_predicate: 'block', particle: 'particle_type',
  dimension: 'dimension', loot_table: 'loot_table', loot_modifier: 'item_modifier', loot_predicate: 'predicate',
};
const SUGGESTION_REGISTRY = { summonable_entities: 'entity_type', available_sounds: 'sound_event' };
const TOKENS_PER_PARSER = { block_pos: 3, vec3: 3, vec2: 2, column_pos: 2, rotation: 2 };
const GREEDY = new Set(['message', 'greedy_string']);

// Split into tokens on spaces outside quotes/brackets/braces. Returns [{ text, start, end }]; a trailing space means
// the last token is complete.
export function tokenize(text) {
  const out = []; let depth = 0; let quote = null; let start = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (start < 0) { if (ch === ' ') continue; start = i; }
    if (quote) { if (ch === '\\') { i++; continue; } if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[' || ch === '{' || ch === '(') depth++;
    else if ((ch === ']' || ch === '}' || ch === ')') && depth > 0) depth--;
    else if (ch === ' ' && depth === 0) { out.push({ text: text.slice(start, i), start, end: i }); start = -1; }
  }
  if (start >= 0) out.push({ text: text.slice(start), start, end: text.length, open: true });
  return out;
}

const childrenOf = (tree, node) => {
  if (node.r) { let n = tree; for (const k of node.r) n = n?.c?.[k]; return n?.c || {}; }
  if (!node.c && !node.x && node !== tree) return tree.c || {}; // "execute run" forks back to the root
  return node.c || {};
};
const isArg = (n) => n.p != null;

// Cheap check whether a complete token could be this argument (to pick between sibling arguments).
function accepts(n, tok) {
  const p = n.p; const t = tok.text;
  if (p === 'integer') return /^-?\d+$/.test(t);
  if (p === 'float' || p === 'double') return /^-?(\d+\.?\d*|\.\d+)$/.test(t);
  if (p === 'bool') return t === 'true' || t === 'false';
  if (p === 'block_pos' || p === 'vec3' || p === 'vec2' || p === 'column_pos' || p === 'rotation') return /^[~^]?-?[\d.]*$/.test(t);
  if (p === 'time') return /^\d+(\.\d+)?[tsd]?$/.test(t);
  if (p === 'uuid') return /^[0-9a-f-]+$/i.test(t);
  if (p === 'entity' || p === 'game_profile' || p === 'score_holder') return /^(@[aprsen](\[.*)?|[\w.-]{1,40}|[0-9a-f-]{36}|\*)$/i.test(t);
  if (Array.isArray(n.s) && /^(word|string)$/.test(p)) return true;
  return true;
}

function argCount(n) { return TOKENS_PER_PARSER[n.p] || 1; }

export function complete(tree, text, env = {}) {
  const res = { ok: true, error: null, start: text.length, end: text.length, partial: '', suggestions: [], usage: [], arg: null, executable: false };
  if (!tree?.c) return res;
  const body = text.replace(/^\//, '');
  const offset = text.length - body.length;
  const toks = tokenize(body);
  const trailingSpace = body.endsWith(' ') || body === '';
  const complete = trailingSpace ? toks : toks.slice(0, -1);
  const cur = trailingSpace ? { text: '', start: body.length, end: body.length } : toks.at(-1);
  res.start = cur.start + offset; res.end = cur.end + offset; res.partial = cur.text;

  let node = tree; let i = 0;
  let pendingArg = null; // a multi-token argument that the current token continues
  const path = [];
  while (i < complete.length) {
    const kids = childrenOf(tree, node);
    const tok = complete[i];
    const lit = Object.hasOwn(kids, tok.text) && !isArg(kids[tok.text]) ? kids[tok.text] : null;
    if (lit) { node = lit; path.push({ name: tok.text, node: lit }); i++; continue; }
    const args = Object.entries(kids).filter(([, n]) => isArg(n));
    const pick = args.find(([, n]) => accepts(n, tok)) || null;
    if (!pick) {
      res.ok = false;
      const literals = Object.keys(kids).filter((k) => !isArg(kids[k]));
      res.error = node === tree ? `Unknown command “${tok.text}”` : Object.keys(kids).length
        ? `“${tok.text}” doesn't fit here${literals.length ? `: expected ${literals.slice(0, 5).join(', ')}${literals.length > 5 ? '…' : ''}` : ''}`
        : 'Too many arguments: the command already ends here';
      res.usage = usageOf(tree, path, node, 'done');
      return res;
    }
    const [name, n] = pick;
    if (GREEDY.has(n.p)) { // eats the rest of the line
      path.push({ name, node: n }); node = n; i = complete.length; pendingArg = { name, n, greedy: true }; break;
    }
    const need = argCount(n);
    if (i + need > complete.length) { pendingArg = { name, n, index: complete.length - i }; i = complete.length; break; }
    node = n; path.push({ name, node: n }); i += need;
  }

  if (pendingArg?.greedy) {
    res.arg = describe(pendingArg.name, pendingArg.n);
    res.executable = !!pendingArg.n.x && body.trim().length > 0;
    res.usage = usageOf(tree, path.slice(0, -1), pendingArg.n, 'current', pendingArg.name);
    return res;
  }

  const kids = pendingArg ? { [pendingArg.name]: pendingArg.n } : childrenOf(tree, node);
  // suggestions for the current token
  const partial = cur.text; const pl = partial.toLowerCase();
  const out = []; const seen = new Set();
  const add = (value, kind, detail, label) => { if (seen.has(value)) return; seen.add(value); out.push({ value, label: label || value, kind, detail }); };
  let argNode = null; let argName = null;
  for (const [name, n] of Object.entries(kids)) {
    if (!isArg(n)) { if (name.toLowerCase().startsWith(pl) || (pl && name.includes(pl))) add(name, 'literal', n.h ? 'mod command' : (node === tree ? null : 'option')); continue; }
    argNode ||= n; argName ||= name;
    for (const sug of argSuggestions({ ...n, name }, partial, env, pendingArg?.index || 0)) add(sug.value, sug.kind, sug.detail, sug.label);
  }
  // rank: prefix matches first (by length), then substring matches
  const rank = (s) => {
    const v = s.value.toLowerCase(); const short = v.replace(/^#?minecraft:/, '');
    if (!pl) return 0;
    if (v.startsWith(pl) || short.startsWith(pl)) return 0;
    return 1;
  };
  const filtered = out.filter((s) => {
    // "minecraft:keep_inventory" next to "keep_inventory": hide the long twin unless a namespace is being typed
    if (s.kind === 'literal' && !pl.includes(':') && s.value.startsWith('minecraft:') && seen.has(s.value.slice(10))) return false;
    if (!pl) return true;
    const v = s.value.toLowerCase();
    return v.startsWith(pl) || v.replace(/^#?minecraft:/, '').startsWith(pl.replace(/^#?minecraft:/, '')) || v.includes(pl);
  });
  filtered.sort((a, b) => rank(a) - rank(b) || (a.kind === 'literal' ? 0 : 1) - (b.kind === 'literal' ? 0 : 1));
  res.suggestions = filtered.slice(0, 80);
  if (res.suggestions.length === 1 && res.suggestions[0].value === partial && res.suggestions[0].kind === 'literal') res.suggestions = [];
  if (argNode) res.arg = describe(argName, argNode);
  if (partial && !res.suggestions.length && !argNode && !pendingArg) {
    res.ok = false;
    res.error = Object.keys(kids).length ? `“${partial}” doesn't fit here` : 'Too many arguments: the command already ends here';
  }
  if (trailingSpace) res.executable = !pendingArg && !!node.x && node !== tree;
  else if (!pendingArg) {
    const exact = kids[partial];
    res.executable = exact && !isArg(exact) ? !!exact.x : Object.values(kids).some((n) => isArg(n) && n.x && argCount(n) === 1 && accepts(n, cur));
  } else res.executable = !!pendingArg.n.x && pendingArg.index === argCount(pendingArg.n) - 1;
  res.usage = usageOf(tree, path, pendingArg ? pendingArg.n : node, pendingArg ? 'current' : 'next', pendingArg?.name);
  // a literal that's fully typed but not yet followed by a space: the usage should still show what comes after it
  if (!trailingSpace && !pendingArg) {
    const exact = kids[partial];
    if (exact && !isArg(exact)) res.usage = usageOf(tree, [...path, { name: partial, node: exact }], exact, 'next');
  }
  return res;
}

function argSuggestions(n, partial, env, index) {
  const out = [];
  const ids = (reg, kind, { tags = false } = {}) => {
    const list = env.registry?.(reg, { tags });
    if (!list) { out.push({ value: partial, label: 'Loading suggestions…', kind: 'loading' }); return; }
    const explicitNs = partial.includes(':');
    for (const id of list) {
      const short = id.startsWith('minecraft:') && !explicitNs ? id.slice(10) : id.startsWith('#minecraft:') && !explicitNs ? `#${id.slice(11)}` : id;
      out.push({ value: short, kind, detail: id.startsWith('#') ? 'tag' : null });
    }
  };
  const p = n.p;
  if (Array.isArray(n.s)) for (const v of n.s) out.push({ value: v, kind: 'value' });
  if (p === 'entity' || p === 'game_profile' || p === 'score_holder') {
    for (const name of env.players || []) out.push({ value: name, kind: 'player', detail: 'online' });
    if (p !== 'game_profile') for (const [sel, d] of SELECTORS) {
      if (n.o?.players_only && (sel === '@e' || sel === '@n')) continue;
      out.push({ value: sel, kind: 'selector', detail: d });
    }
    if (p === 'score_holder') out.push({ value: '*', kind: 'selector', detail: 'every score holder' });
  }
  if (STATIC[p]) for (const v of STATIC[p]) out.push({ value: v, kind: 'value' });
  // mod commands only known from /help: guess player arguments by name
  if (n.h && p === 'string' && /player|target|name|who/i.test(n.name || '')) for (const name of env.players || []) out.push({ value: name, kind: 'player', detail: 'online' });
  const reg = (typeof n.s === 'string' && SUGGESTION_REGISTRY[n.s]) || PARSER_REGISTRY[p] || n.o?.registry?.replace(/^minecraft:/, '');
  if (reg && /^(resource|resource_key|resource_or_tag|resource_or_tag_key|resource_selector|item_stack|item_predicate|block_state|block_predicate|particle|dimension|loot_table|entity_summon|string|word|resource_location|id)$/.test(p) || (reg && typeof n.s === 'string')) {
    ids(reg, p === 'dimension' ? 'dimension' : reg.replace(/_type$/, '').replace(/^worldgen\//, ''), { tags: /or_tag|predicate/.test(p) });
  }
  if (TOKENS_PER_PARSER[p]) {
    const rest = TOKENS_PER_PARSER[p] - index;
    out.push({ value: Array(rest).fill('~').join(' '), kind: 'value', detail: 'relative to the executor' });
    if (p === 'block_pos' || p === 'vec3') out.push({ value: Array(rest).fill('^').join(' '), kind: 'value', detail: 'local (facing direction)' });
  }
  if (p === 'time' && !n.s) for (const v of ['1d', '10s', '100t']) out.push({ value: v, kind: 'value' });
  if (n.name === 'timemarker' || (p === 'resource_location' && /timemarker/.test(n.name || ''))) for (const v of ['day', 'noon', 'night', 'midnight']) out.push({ value: v, kind: 'value', detail: 'time marker' });
  return out;
}

const ABOUT = {
  entity: (o) => (o?.players_only ? (o.single_result ? 'one player: a name or @p/@s/@r' : 'players: a name or @a/@p/@r/@s') : (o?.single_result ? 'one entity: a name or selector like @n[type=cow]' : 'entities: a name or selector like @e[type=cow]')),
  game_profile: () => 'player name (works for offline players too)',
  score_holder: () => 'a name, selector or * for everyone',
  item_stack: () => 'item id, optionally with components: diamond_sword[enchantments={sharpness:5}]',
  item_predicate: () => 'item id, #tag or *',
  block_state: () => 'block id with optional state: oak_stairs[facing=east]',
  block_predicate: () => 'block id, #tag, with optional state',
  block_pos: () => 'x y z: numbers, ~ for relative, ^ for local',
  vec3: () => 'x y z: numbers, ~ for relative, ^ for local',
  vec2: () => 'x z: numbers or ~', column_pos: () => 'x z column: numbers or ~', rotation: () => 'yaw pitch in degrees, ~ for current',
  integer: (o) => `whole number${range(o)}`, float: (o) => `number${range(o)}`, double: (o) => `number${range(o)}`,
  bool: () => 'true or false', time: () => 'duration: 20t (ticks), 5s (seconds) or 1d (days); bare numbers are ticks',
  message: () => 'free text to the end of the line (selectors like @p get expanded)', greedy_string: () => 'free text to the end of the line',
  component: () => 'JSON text, e.g. {"text":"Hello","color":"gold"}', style: () => 'JSON style, e.g. {"color":"gold","bold":true}',
  nbt_path: () => 'NBT path like Inventory[0].id', nbt_compound_tag: () => 'NBT compound like {Invulnerable:1b}', nbt_tag: () => 'any NBT value',
  gamemode: () => 'survival, creative, adventure or spectator', dimension: () => 'dimension id: overworld, the_nether, the_end',
  resource: (o) => `${prettyReg(o)} id`, resource_or_tag: (o) => `${prettyReg(o)} id or #tag`, resource_key: (o) => `${prettyReg(o)} id`,
  resource_location: () => 'namespaced id like minecraft:stone', function: () => 'function id or #tag from a datapack', uuid: () => 'entity UUID',
  objective: () => 'scoreboard objective name', team: () => 'team name', word: () => 'a single word', string: () => 'text (quote it if it has spaces)',
  particle: () => 'particle id', int_range: () => 'number or range: 5, 1..10, ..3', float_range: () => 'number or range: 0.5, 1..2.5',
  swizzle: () => 'axes: any of x, y, z', entity_anchor: () => 'eyes or feet', hex_color: () => 'hex colour like FF8C1A', uuid_: () => '',
};
const range = (o) => (o?.min != null && o?.max != null ? ` from ${o.min} to ${o.max}` : o?.min != null ? ` ≥ ${o.min}` : o?.max != null ? ` ≤ ${o.max}` : '');
const prettyReg = (o) => String(o?.registry || 'resource').replace(/^minecraft:/, '').replace(/^worldgen\//, '').replace(/_/g, ' ');

export function describe(name, n) {
  const f = ABOUT[n.p];
  return { name, parser: n.p, about: f ? f(n.o) : n.p ? n.p.replace(/_/g, ' ') : '' };
}

// Usage line: the path typed so far, then what can follow (single-child chains expanded, choices as (a|b|c)).
function usageOf(tree, path, node, state, currentName) {
  if (node === tree && !path.length) return [];
  const parts = path.map((p) => ({ text: isArg(p.node) ? `<${p.name}>` : p.name, state: 'done' }));
  if (state === 'current' && currentName) parts.push({ text: `<${currentName}>`, state: 'current' });
  let n = node; let optional = false;
  for (let guard = 0; guard < 8; guard++) {
    if (n.r) { parts.push({ text: n.r.length ? `→ ${n.r.join(' ')} …` : '→ any command', state: 'more' }); break; }
    if (!n.c) { if (!n.x && n !== tree) parts.push({ text: '<any command>', state: 'more' }); break; }
    if (n.x) optional = true;
    const names = Object.keys(n.c);
    const st = parts.some((p) => p.state === 'current' || p.state === 'next') ? 'more' : 'next';
    const fmt = (k) => (isArg(n.c[k]) ? `<${k}>` : k);
    if (names.length === 1) { parts.push({ text: fmt(names[0]), state: st, optional }); n = n.c[names[0]]; continue; }
    const shown = names.slice(0, 7).map(fmt);
    parts.push({ text: `(${shown.join('|')}${names.length > 7 ? `|… ${names.length - 7} more` : ''})`, state: st, optional });
    break;
  }
  return parts;
}
