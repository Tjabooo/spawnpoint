// Content helpers: zip/tar writing and reading, mod metadata parsing, version ranges and ordering (pure, no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { readZip, writeZip, writeTar, safeRelPath } from '../src/ziputil.js';
import { looseJson, miniToml, readModMeta, satisfies, safeFileName, loadersFor } from '../src/contentlib.js';
import { cmpVersion, seriesOf } from '../src/modrinth.js';

test('writeZip output reads back with readZip', () => {
  const big = Buffer.from('x'.repeat(50000));
  const buf = writeZip([
    { name: 'modrinth.index.json', data: JSON.stringify({ formatVersion: 1, name: 'Pack' }) },
    { name: 'overrides/config/a.toml', data: 'a = 1\n' },
    { name: 'overrides/big.txt', data: big },
  ]);
  const z = readZip(buf);
  assert.deepEqual(z.names().sort(), ['modrinth.index.json', 'overrides/big.txt', 'overrides/config/a.toml']);
  assert.equal(JSON.parse(z.text('modrinth.index.json')).name, 'Pack');
  assert.equal(z.text('overrides/config/a.toml'), 'a = 1\n');
  assert.ok(z.read('overrides/big.txt').equals(big));
  assert.ok(buf.length < big.length, 'large repetitive files are deflated');
  assert.equal(z.has('nope'), false);
});

test('writeTar writes ustar headers and long names via PAX', () => {
  const long = `config/${'deep/'.repeat(30)}file.json`;
  const tar = writeTar([{ name: 'server.properties', data: 'motd=hi\n' }, { name: long, data: '{}' }]);
  assert.equal(tar.length % 512, 0);
  assert.equal(tar.subarray(257, 262).toString(), 'ustar');
  assert.equal(tar.subarray(0, 17).toString(), 'server.properties');
  assert.ok(tar.includes(Buffer.from(`path=${long}`)), 'long name stored in a PAX record');
  // gzip round trip keeps it intact (backups write .tar.gz)
  assert.ok(zlib.gunzipSync(zlib.gzipSync(tar)).equals(tar));
});

test('safeRelPath refuses escapes and absolute paths', () => {
  assert.equal(safeRelPath('mods/a.jar'), 'mods/a.jar');
  assert.equal(safeRelPath('./config//x.toml'), 'config/x.toml');
  assert.equal(safeRelPath('config\\x.toml'), 'config/x.toml');
  for (const bad of ['../etc/passwd', 'mods/../../x', '/etc/passwd', 'C:/Windows', '', '.']) assert.equal(safeRelPath(bad), null, bad);
  assert.equal(safeFileName('../evil/name.jar'), '_evil_name.jar');
});

test('looseJson accepts comments, trailing commas and raw newlines in strings', () => {
  const j = looseJson('{\n // comment\n "id": "x", /* block */ "description": "line one\nline two",\n "depends": { "a": "*", },\n}');
  assert.equal(j.id, 'x');
  assert.equal(j.description, 'line one\nline two');
  assert.deepEqual(j.depends, { a: '*' });
});

test('miniToml reads mods.toml tables and arrays of tables', () => {
  const t = miniToml(`modLoader="javafml"
license = "MIT" # trailing comment
[[mods]]
modId="examplemod"
version="1.2.3"
displayName="Example Mod"
description='''
Multi line
'''
[[dependencies.examplemod]]
modId="neoforge"
type="required"
[[dependencies.examplemod]]
modId="jei"
type="optional"
`);
  assert.equal(t.license, 'MIT');
  assert.equal(t.mods[0].modId, 'examplemod');
  assert.equal(t.mods[0].description.trim(), 'Multi line');
  assert.equal(t.dependencies.examplemod.length, 2);
  assert.equal(t.dependencies.examplemod[1].type, 'optional');
});

test('readModMeta parses fabric, quilt and neoforge jars', async () => {
  const fabric = readZip(writeZip([{ name: 'fabric.mod.json', data: JSON.stringify({
    schemaVersion: 1, id: 'lithium', version: '0.27.1', name: 'Lithium', environment: '*', authors: ['JellySquid', { name: 'Someone' }],
    icon: { 32: 'assets/l32.png', 128: '/assets/l128.png' }, depends: { fabricloader: '>=0.20.1', minecraft: '26.4.x' }, contact: { homepage: 'https://example.org' }, license: 'LGPL-3.0',
  }) }]));
  const f = await readModMeta(fabric);
  assert.equal(f.loader, 'fabric');
  assert.equal(f.id, 'lithium');
  assert.deepEqual(f.authors, ['JellySquid', 'Someone']);
  assert.equal(f.icon, 'assets/l128.png');
  assert.deepEqual(f.depends, ['fabricloader', 'minecraft']);
  assert.equal(f.ranges.fabricloader, '>=0.20.1');

  const quilt = readZip(writeZip([{ name: 'quilt.mod.json', data: JSON.stringify({ quilt_loader: { id: 'q', version: '1.0', metadata: { name: 'Q' }, depends: ['quilt_loader', { id: 'qsl' }] }, minecraft: { environment: 'client' } }) }]));
  const q = await readModMeta(quilt);
  assert.equal(q.loader, 'quilt');
  assert.equal(q.environment, 'client');
  assert.deepEqual(q.depends, ['quilt_loader', 'qsl']);

  const neo = readZip(writeZip([
    { name: 'META-INF/neoforge.mods.toml', data: '[[mods]]\nmodId="n"\nversion="${file.jarVersion}"\n[[dependencies.n]]\nmodId="neoforge"\ntype="required"\n' },
    { name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\nImplementation-Version: 4.5.6\n' },
  ]));
  const n = await readModMeta(neo);
  assert.equal(n.loader, 'neoforge');
  assert.equal(n.version, '4.5.6');
  assert.deepEqual(n.depends, ['neoforge']);

  assert.equal(await readModMeta(readZip(writeZip([{ name: 'readme.txt', data: 'hi' }]))), null);
});

test('satisfies handles Fabric dependency ranges', () => {
  const yes = [['0.20.1', '>=0.20.1'], ['26.4.1', '26.4.x'], ['26.4.1', '~26.4'], ['26.4.1', '>=26.4 <26.5'], ['1.2.3', '^1.0.0'], ['26.4.1', '*'], ['26.4.1', ['26.3', '26.4.1']], ['26.4', '26.4'], ['26.4.1', '=26.4.1']];
  const no = [['0.20.0', '>=0.20.1'], ['26.5', '26.4.x'], ['26.4.1', '26.4'], ['26.5', '>=26.4 <26.5'], ['2.0.0', '^1.0.0'], ['26.4', '>26.4']];
  for (const [v, r] of yes) assert.equal(satisfies(v, r), true, `${v} ${JSON.stringify(r)}`);
  for (const [v, r] of no) assert.equal(satisfies(v, r), false, `${v} ${JSON.stringify(r)}`);
});

test('cmpVersion orders Minecraft-style versions', () => {
  const sorted = ['26.4.1', '1.21.1', '26.4', '1.21.10', '26.4-rc-1', '1.9'].sort(cmpVersion);
  assert.deepEqual(sorted, ['1.9', '1.21.1', '1.21.10', '26.4-rc-1', '26.4', '26.4.1']);
  assert.equal(cmpVersion('0.20.1', '0.20.1'), 0);
  assert.equal(seriesOf('26.4.1'), '26.4');
  assert.equal(seriesOf('26.4'), '26.4');
  assert.equal(seriesOf('26w14a'), null);
  assert.deepEqual(loadersFor('quilt'), ['quilt', 'fabric']);
});
