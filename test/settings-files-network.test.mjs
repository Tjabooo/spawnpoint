// Unit tests for the Settings, Files and Network helpers (no server needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { varInt, readVarInt, componentToLegacy, tidyLegacy, nearestColor, ping, packet } from '../src/slp.js';
import { validate, rpcValue, BY_KEY, SCHEMA } from '../src/propschema.js';
import { parseJvm, setMemory, pngSize, words } from '../src/modules/50-settings.js';
import { isBinary, jsonError } from '../src/modules/51-files.js';
import { isLoopback, isWildcard } from '../src/hostinfo.js';

test('VarInt round trip', () => {
  for (const n of [0, 1, 127, 128, 255, 25565, 2097151, 2147483647, -1]) {
    const b = varInt(n); const [v, len] = readVarInt(b);
    assert.equal(v, n | 0); assert.equal(len, b.length);
  }
  assert.equal(varInt(-1).length, 5);
  assert.equal(readVarInt(Buffer.from([0x80])), null);
});

test('text components → § strings', () => {
  assert.equal(tidyLegacy(componentToLegacy('plain §6gold')), 'plain §6gold');
  assert.equal(tidyLegacy(componentToLegacy({ text: 'Hi', color: 'gold', bold: true, extra: [{ text: ' there', color: 'red' }, '!'] })), '§6§lHi§r§c§l there§r§6§l!');
  assert.equal(tidyLegacy(componentToLegacy({ text: '', extra: [{ text: 'A', color: '#ff5555' }] })), '§cA');
  assert.equal(nearestColor('#000001'), '0');
  assert.equal(tidyLegacy(componentToLegacy([{ text: 'x' }, { text: 'y', italic: true }])), 'x§r§oy');
});

test('server list ping against a fake server', async () => {
  const srv = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length) {
        const l = readVarInt(buf); if (!l || buf.length < l[0] + l[1]) return;
        const body = buf.subarray(l[1], l[1] + l[0]); buf = buf.subarray(l[1] + l[0]);
        const id = readVarInt(body)[0];
        if (id === 0 && body.length === 1) {
          const json = Buffer.from(JSON.stringify({ version: { name: '26.4.1', protocol: 779 }, players: { max: 20, online: 1, sample: [{ name: 'Steve', id: 'x' }] }, description: { text: 'Hello', color: 'aqua' } }));
          sock.write(packet(0, varInt(json.length), json));
        } else if (id === 1) sock.write(packet(1, body.subarray(1)));
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const r = await ping({ host: '127.0.0.1', port: srv.address().port, timeout: 2000 });
  srv.close();
  assert.equal(r.version.name, '26.4.1'); assert.equal(r.players.online, 1); assert.equal(r.players.sample[0].name, 'Steve');
  assert.equal(r.motd, '§bHello'); assert.ok(r.latency >= 0);
  await assert.rejects(ping({ host: '127.0.0.1', port: 1, timeout: 1000 }), /refused|timed out/);
});

test('settings validation', () => {
  assert.equal(validate('view-distance', '12'), '12');
  assert.equal(validate('view-distance', ' 08 '), '8');
  assert.throws(() => validate('view-distance', '2'), /at least 3/);
  assert.throws(() => validate('view-distance', '1.5'), /whole number/);
  assert.equal(validate('hardcore', true), 'true');
  assert.throws(() => validate('hardcore', 'yes'), /on or off/);
  assert.throws(() => validate('difficulty', 'extreme'), /one of/);
  assert.equal(validate('level-type', 'terralith:custom'), 'terralith:custom'); // custom world types are allowed
  assert.equal(validate('motd', 'a\nb'), 'a\nb');
  assert.throws(() => validate('motd', 'a\nb\nc'), /two lines/);
  assert.throws(() => validate('level-name', 'a\nb'), /line breaks/);
  assert.equal(validate('some-mod-key', 'anything'), 'anything');
  assert.equal(rpcValue(BY_KEY.get('op-permission-level'), '3'), 3);
  assert.equal(rpcValue(BY_KEY.get('allow-flight'), 'true'), true);
  assert.equal(rpcValue(BY_KEY.get('difficulty'), 'hard'), 'hard');
  // every live key names its management setting, and keys are unique
  for (const s of SCHEMA) if (s.effect === 'live') assert.ok(s.rpc, s.key);
  assert.equal(new Set(SCHEMA.map((s) => s.key)).size, SCHEMA.length);
});

test('start script memory parse + rewrite', () => {
  const sh = '#!/bin/sh\ncd "$(dirname "$0")/server" || exit 1\nexec nice -n 10 /opt/jdk/bin/java -Xms1G -Xmx2G -XX:+UseG1GC -jar fabric-server-launch.jar nogui\n';
  const p = parseJvm(sh);
  assert.deepEqual(p.memory, { xmxMB: 2048, xmsMB: 1024 }); assert.deepEqual(p.flags, ['-XX:+UseG1GC']); assert.equal(p.jar, 'fabric-server-launch.jar');
  const out = setMemory(sh, { xmx: 6144, xms: 1536 });
  assert.match(out, /-Xms1536M -Xmx6G -XX:\+UseG1GC/);
  assert.equal(out.replace(/-Xm[sx]\S+/g, ''), sh.replace(/-Xm[sx]\S+/g, ''));
  const bare = 'java -jar server.jar --nogui\n';
  assert.equal(setMemory(bare, { xmx: 4096, xms: null }), 'java -Xmx4G -jar server.jar --nogui\n');
  assert.equal(setMemory('"/usr/lib/jvm/java 21/bin/java" -jar s.jar\n', { xmx: 1024, xms: 512 }), '"/usr/lib/jvm/java 21/bin/java" -Xms512M -Xmx1G -jar s.jar\n');
  assert.deepEqual(words(`java "-Dfoo=a b" 'x y' -jar s.jar # comment`), ['java', '-Dfoo=a b', 'x y', '-jar', 's.jar']);
});

test('PNG header check', () => {
  const png = Buffer.alloc(33); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png); png.write('IHDR', 12, 'ascii'); png.writeUInt32BE(64, 16); png.writeUInt32BE(64, 20);
  assert.deepEqual(pngSize(png), { width: 64, height: 64 });
  assert.equal(pngSize(Buffer.from('GIF89a................................')), null);
});

test('binary detection and JSON errors', () => {
  assert.equal(isBinary(Buffer.from('hello\nwörld')), false);
  assert.equal(isBinary(Buffer.from([0x68, 0, 0x69])), true);
  assert.equal(isBinary(Buffer.from([0xff, 0xfe, 0x41])), true);
  const cut = Buffer.from('a'.repeat(8191) + 'ö'); assert.equal(isBinary(cut), false); // multi-byte char cut at 8 KB
  assert.equal(jsonError('{"a": 1}'), null);
  const e = jsonError('{\n  "a": 1,\n  "b": \n}');
  assert.equal(e.line, 4);
});

test('bind address helpers', () => {
  assert.ok(isLoopback('127.0.0.1')); assert.ok(isLoopback('::ffff:127.0.0.1')); assert.ok(isLoopback('::1'));
  assert.ok(!isLoopback('192.168.1.2')); assert.ok(isWildcard('*')); assert.ok(isWildcard('0.0.0.0'));
});
