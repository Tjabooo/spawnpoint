import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { readNbt, uuidFromInts } from '../src/nbt.js';
import { parseSnbt, parseDataGetReply } from '../src/snbt.js';
import { Zip } from '../src/zip.js';
import { decodePng, encodePng } from '../src/png.js';

// --- tiny NBT writer for the tests ---
const str = (s) => { const b = Buffer.from(s, 'utf8'); const l = Buffer.alloc(2); l.writeUInt16BE(b.length); return Buffer.concat([l, b]); };
const tag = (type, name, payload) => Buffer.concat([Buffer.from([type]), str(name), payload]);
const i8 = (v) => Buffer.from([v & 255]);
const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32BE(v); return b; };
const f32 = (v) => { const b = Buffer.alloc(4); b.writeFloatBE(v); return b; };
const f64 = (v) => { const b = Buffer.alloc(8); b.writeDoubleBE(v); return b; };
const i64 = (v) => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); return b; };
const compound = (...tags) => Buffer.concat([...tags, Buffer.from([0])]);

test('readNbt: gzipped player file shape', () => {
  const inv = Buffer.concat([Buffer.from([10]), i32(2),
    compound(tag(1, 'Slot', i8(0)), tag(8, 'id', str('minecraft:diamond_sword')), tag(3, 'count', i32(1)),
      tag(10, 'components', compound(tag(8, 'minecraft:custom_name', str('Excalibur'))))),
    compound(tag(1, 'Slot', i8(1)), tag(8, 'id', str('minecraft:oak_log')), tag(3, 'count', i32(37)))]);
  const root = tag(10, '', compound(
    tag(5, 'Health', f32(20)), tag(6, 'x', f64(-1.5)), tag(4, 'big', i64('9007199254740993')), tag(4, 'small', i64(42)),
    tag(11, 'UUID', Buffer.concat([i32(4), i32(-257362758), i32(-1711980246), i32(-1853236349), i32(747850003)])),
    tag(9, 'Inventory', inv), tag(8, 'name', str('Ünïcode ✓')), tag(9, 'empty', Buffer.concat([Buffer.from([0]), i32(0)]))));
  const nbt = readNbt(zlib.gzipSync(root));
  assert.equal(nbt.Health, 20);
  assert.equal(nbt.x, -1.5);
  assert.equal(nbt.big, '9007199254740993');
  assert.equal(nbt.small, 42);
  assert.equal(uuidFromInts(nbt.UUID), 'f0a8f4ba-99f5-412a-9189-db832c934913');
  assert.equal(nbt.Inventory.length, 2);
  assert.equal(nbt.Inventory[0].components['minecraft:custom_name'], 'Excalibur');
  assert.equal(nbt.Inventory[1].count, 37);
  assert.equal(nbt.name, 'Ünïcode ✓');
  assert.deepEqual(nbt.empty, []);
  assert.throws(() => readNbt(zlib.gzipSync(root.subarray(0, 30))));
});

test('parseSnbt: real data get output', () => {
  const reply = 'Alice has the following entity data: {seenCredits: 0b, DeathTime: 0s, XpTotal: 1234, AbsorptionAmount: 0.0f, '
    + 'active_effects: [{amplifier: 1b, show_icon: 1b, id: "minecraft:speed", duration: 12000}], playerGameType: 1, Dimension: "minecraft:overworld", '
    + 'abilities: {walkSpeed: 0.1f, flying: 0b}, Rotation: [0.0f, -12.5f], attributes: [{base: 6.0E7d, id: "minecraft:waypoint_transmit_range"}], '
    + 'SelectedItem: {id: "minecraft:diamond_sword", count: 1, components: {"minecraft:custom_name": "Excalibur", "minecraft:enchantments": {"minecraft:sharpness": 5}, "minecraft:damage": 40}}, '
    + 'UUID: [I; -257362758, -1711980246, -1853236349, 747850003], Pos: [0.5d, -60.0d, -3.25d], XpP: 0.47058702f, Seed: 123456789012345678L, '
    + "EnderItems: [{Slot: 3b, id: \"minecraft:emerald\", count: 12}], lore: ['It\\'s \"quoted\"', \"line\\n2\"], bytes: [B; 1b, 2b], longs: [L; 1L, -2L], empty: [], e: {}, "
    + 'flag: true, weird: stone_brick, neg: -5, plus: +3.5d, sci: 1.5e-3f}';
  const d = parseDataGetReply(reply);
  assert.equal(d.seenCredits, 0);
  assert.equal(d.XpTotal, 1234);
  assert.equal(d.active_effects[0].id, 'minecraft:speed');
  assert.equal(d.active_effects[0].amplifier, 1);
  assert.equal(d.Rotation[1], -12.5);
  assert.equal(d.attributes[0].base, 6e7);
  assert.equal(d.SelectedItem.components['minecraft:enchantments']['minecraft:sharpness'], 5);
  assert.deepEqual(d.UUID, [-257362758, -1711980246, -1853236349, 747850003]);
  assert.deepEqual(d.Pos, [0.5, -60, -3.25]);
  assert.equal(d.Seed, '123456789012345678');
  assert.equal(d.EnderItems[0].Slot, 3);
  assert.deepEqual(d.lore, ['It\'s "quoted"', 'line\n2']);
  assert.deepEqual(d.bytes, [1, 2]);
  assert.deepEqual(d.longs, [1, -2]);
  assert.deepEqual(d.empty, []);
  assert.deepEqual(d.e, {});
  assert.equal(d.flag, 1);
  assert.equal(d.weird, 'stone_brick');
  assert.equal(d.neg, -5);
  assert.equal(d.plus, 3.5);
  assert.equal(d.sci, 0.0015);
  assert.equal(parseDataGetReply('No entity was found'), null);
  assert.throws(() => parseSnbt('{a: 1'));
  assert.throws(() => parseSnbt('{a: 1} x'));
});

test('Zip: reads stored and deflated entries', () => {
  const files = [['a.txt', Buffer.from('hello'), 0], ['dir/b.png', Buffer.from('x'.repeat(1000)), 8]];
  const locals = []; const cds = []; let off = 0;
  for (const [name, data, method] of files) {
    const comp = method ? zlib.deflateRawSync(data) : data; const n = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(method, 8); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(method, 10); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, n, comp); cds.push(ch, n); off += 30 + n.length + comp.length;
  }
  const cd = Buffer.concat(cds);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(2, 8); eocd.writeUInt16LE(2, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  const z = new Zip(Buffer.concat([...locals, cd, eocd]));
  assert.deepEqual(z.names(), ['a.txt', 'dir/b.png']);
  assert.equal(z.read('a.txt').toString(), 'hello');
  assert.equal(z.read('dir/b.png').length, 1000);
  assert.equal(z.read('missing'), null);
  assert.throws(() => new Zip(Buffer.from('not a zip at all, definitely not')));
});

test('png: encode → decode round trip', () => {
  const w = 3, h = 2; const data = new Uint8Array(w * h * 4).map((_, i) => (i * 37) & 255);
  const back = decodePng(encodePng({ width: w, height: h, data }));
  assert.equal(back.width, 3); assert.equal(back.height, 2);
  assert.deepEqual([...back.data], [...data]);
});
