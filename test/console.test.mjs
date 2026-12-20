// Console: report parsing helpers and the browser's autocomplete engine (pure, no DOM).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compactTree, parseDataListing, splitHelp, usageToNode } from '../src/modules/10-console.js';
import { complete, tokenize } from '../web/pages/console-complete.js';

// A tiny brigadier report in the data generator's format.
const lit = (children, extra = {}) => ({ type: 'literal', ...(children ? { children } : {}), ...extra });
const arg = (type, props, children, extra = {}) => ({ type: 'argument', argument: { type, ...props }, ...(children ? { children } : {}), ...extra });
const REPORT = {
  type: 'root',
  children: {
    give: lit({ targets: arg('minecraft:entity', { players_only: true, single_result: false }, { item: arg('minecraft:item_stack', {}, { count: arg('brigadier:integer', { min: 1 }, null, { executable: true }) }, { executable: true }) }) }),
    say: lit({ message: arg('minecraft:message', {}, null, { executable: true }) }),
    tp: lit(null, { redirect: ['teleport'] }),
    teleport: lit({ location: arg('minecraft:vec3', {}, null, { executable: true }), destination: arg('minecraft:entity', { single_result: true }, null, { executable: true }) }),
    execute: lit({ run: lit(), as: lit({ targets: arg('minecraft:entity', {}, null, { redirect: ['execute'] }) }) }),
    effect: lit({ give: lit({ targets: arg('minecraft:entity', {}, { effect: arg('minecraft:resource', { registry: 'minecraft:mob_effect' }, null, { executable: true }) }) }) }),
    gamerule: lit({ keep_inventory: lit({ value: arg('brigadier:bool', {}, null, { executable: true }) }, { executable: true }), 'minecraft:keep_inventory': lit(null, { executable: true }) }),
    list: lit({ uuids: lit(null, { executable: true }) }, { executable: true }),
    tick: lit({ rate: lit({ rate: arg('brigadier:float', { min: 1 }, null, { executable: true, custom_suggestion: { type: 'minecraft:literal', values: ['20'] } }) }) }),
  },
};
const tree = compactTree(REPORT);
const env = { players: ['Alice', 'Bob'], registry: (name) => ({ mob_effect: ['minecraft:speed', 'minecraft:slowness', 'minecraft:strength'], item: ['minecraft:diamond', 'minecraft:diamond_sword', 'minecraft:dirt'] })[name] ?? null };
const values = (r) => r.suggestions.map((s) => s.value);

test('compactTree keeps parsers, props, redirects and literal suggestions', () => {
  assert.equal(tree.c.give.c.targets.p, 'entity');
  assert.deepEqual(tree.c.give.c.targets.o, { players_only: true, single_result: false });
  assert.equal(tree.c.give.c.targets.c.item.c.count.p, 'integer');
  assert.deepEqual(tree.c.tp.r, ['teleport']);
  assert.deepEqual(tree.c.tick.c.rate.c.rate.s, ['20']);
  assert.equal(tree.c.list.x, 1);
});

test('tokenize respects brackets, braces and quotes', () => {
  assert.deepEqual(tokenize('give @p[distance=..5, limit=1] stone').map((t) => t.text), ['give', '@p[distance=..5, limit=1]', 'stone']);
  assert.deepEqual(tokenize('tellraw @a {"text":"hi there"}').map((t) => t.text), ['tellraw', '@a', '{"text":"hi there"}']);
  assert.equal(tokenize('say ').length, 1);
});

test('root commands and literals', () => {
  assert.deepEqual(values(complete(tree, 'gi', env)), ['give']);
  assert.ok(values(complete(tree, '', env)).includes('say'));
  const r = complete(tree, 'gamerule keep', env);
  assert.deepEqual(values(r), ['keep_inventory'], 'namespaced twin hidden');
  assert.deepEqual(values(complete(tree, 'gamerule minecraft:k', env)), ['minecraft:keep_inventory']);
  assert.equal(complete(tree, 'nope x', env).error, 'Unknown command “nope”');
});

test('player and selector arguments', () => {
  const r = complete(tree, 'give ', env);
  assert.deepEqual(values(r).slice(0, 2), ['Alice', 'Bob']);
  assert.ok(values(r).includes('@a') && !values(r).includes('@e'), 'players_only hides @e');
  assert.equal(r.arg.name, 'targets');
  assert.deepEqual(values(complete(tree, 'give B', env)), ['Bob']);
});

test('registry arguments with and without namespace', () => {
  assert.deepEqual(values(complete(tree, 'give @p dia', env)), ['diamond', 'diamond_sword']);
  assert.deepEqual(values(complete(tree, 'effect give @a minecraft:sp', env)), ['minecraft:speed']);
  const r = complete(tree, 'effect give @a s', env);
  assert.equal(r.start, 'effect give @a '.length);
  assert.deepEqual(values(r), ['speed', 'slowness', 'strength']);
  const loading = complete(tree, 'give @p ', { ...env, registry: () => null });
  assert.equal(loading.suggestions[0].kind, 'loading');
});

test('usage line, executable flag and too many arguments', () => {
  const r = complete(tree, 'give @p diamond ', env);
  assert.deepEqual(r.usage.map((u) => [u.text, u.state]), [['give', 'done'], ['<targets>', 'done'], ['<item>', 'done'], ['<count>', 'next']]);
  assert.equal(r.usage.at(-1).optional, true);
  assert.equal(r.executable, true);
  assert.equal(complete(tree, 'list extra', env).ok, false);
  assert.match(complete(tree, 'give @p diamond 5 x', env).error, /Too many/);
});

test('redirects, fork to root and greedy messages', () => {
  assert.ok(values(complete(tree, 'execute as @a run ', env)).includes('give'));
  assert.ok(values(complete(tree, 'execute as @a ', env)).includes('as'), 'redirect back to execute');
  assert.equal(complete(tree, 'tp ~ ~ ', env).arg.name, 'location', 'tp alias of teleport, 3-token vec3');
  const say = complete(tree, 'say hello there @p', env);
  assert.equal(say.ok, true); assert.equal(say.executable, true); assert.equal(say.arg.name, 'message');
  assert.deepEqual(values(complete(tree, 'tick rate ', env)), ['20']);
  assert.deepEqual(values(complete(tree, 'gamerule keep_inventory ', env)), ['true', 'false']);
});

test('parseDataListing groups registries and tags', () => {
  const { registries, tags } = parseDataListing(['data/minecraft/enchantment/sharpness.json', 'data/minecraft/worldgen/biome/plains.json', 'data/minecraft/tags/item/logs.json',
    'data/minecraft/tags/worldgen/biome/is_ocean.json', 'data/minecraft/loot_table/blocks/stone.json', 'data/minecraft/structure/foo.nbt', 'junk'].join('\n'));
  assert.deepEqual(registries['minecraft:enchantment'], ['minecraft:sharpness']);
  assert.deepEqual(registries['minecraft:worldgen/biome'], ['minecraft:plains']);
  assert.deepEqual(registries['minecraft:loot_table'], ['minecraft:blocks/stone']);
  assert.deepEqual(tags['minecraft:item'], ['#minecraft:logs']);
  assert.deepEqual(tags['minecraft:worldgen/biome'], ['#minecraft:is_ocean']);
  assert.equal(registries['minecraft:structure'], undefined);
});

test('help output from RCON (no separators) becomes extra roots', () => {
  const parts = splitHelp('/advancement (grant|revoke)/xp -> experience/spark profiler [start|stop]/player <player> (spawn|kill)');
  assert.deepEqual(parts, ['advancement (grant|revoke)', 'xp -> experience', 'spark profiler [start|stop]', 'player <player> (spawn|kill)']);
  const n = usageToNode('<player> (spawn|kill)');
  assert.equal(n.c.player.p, 'string');
  assert.deepEqual(Object.keys(n.c.player.c), ['spawn', 'kill']);
  assert.equal(n.c.player.c.kill.x, 1);
  const sp = usageToNode('profiler [start|stop]');
  assert.equal(sp.c.profiler.x, 1);
  assert.deepEqual(Object.keys(sp.c.profiler.c), ['start', 'stop']);
});
