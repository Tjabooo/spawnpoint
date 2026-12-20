import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { neededSkipped } from '../src/contentlib.js';
import { preferLinkedJava, parseJdks, ensureJava } from '../src/serverjava.js';
import { parseJvm } from '../src/modules/50-settings.js';
import { LocalHost } from '../src/host.js';

test('client-only files that server mods depend on are found, with their own libraries', async () => {
  const jars = { 'mods/zoomy-1.jar': { id: 'zoomy' }, 'mods/athena-fabric-4.jar': { id: 'athena', depends: ['corelib', 'minecraft'] }, 'mods/c.jar': { id: 'corelib' }, 'mods/ui.jar': { id: 'ui', environment: 'client' } };
  const read = [];
  const load = async (f) => { read.push(f.path); return jars[f.path]; };
  const skipped = Object.keys(jars).map((p) => ({ path: p }));
  const ids = async (metas) => (await neededSkipped(metas, skipped, load)).map((f) => f.id);
  assert.deepEqual(await ids([{ id: 'furnies', depends: ['athena', 'java', 'fabricloader', 'fabric-api'] }]), ['athena', 'corelib']);
  read.length = 0;
  assert.deepEqual(await ids([{ id: 'a', depends: ['b'] }, { id: 'b', depends: ['fabric-api-base'] }, null]), []);
  assert.deepEqual(read, [], 'nothing missing: nothing is downloaded');
  assert.deepEqual(await ids([{ id: 'a', depends: ['ui', 'bundled'] }]), []);
});

test('a start script learns to prefer the linked Java and stays readable for the settings page', () => {
  const s = '#!/bin/sh\ncd "$(dirname "$0")/server" || exit 1\nexec /opt/jdk/bin/java -Xms2G -Xmx8G \\\n  -jar s.jar nogui\n';
  const out = preferLinkedJava(s, '/srv/server');
  assert.match(out, /^JDK_BIN='\/opt\/jdk\/bin'\n\[ -d '\/srv\/server\/\.java\/bin' \] && JDK_BIN='\/srv\/server\/\.java\/bin'\nexec "\$JDK_BIN\/java" -Xms2G/m);
  assert.equal(preferLinkedJava(out, '/srv/server'), out);
  assert.equal(parseJvm(out).memory.xmxMB, 8192);
  assert.equal(parseJvm(out).jar, 's.jar');
  assert.match(preferLinkedJava('java -jar s.jar\n', '/srv/server'), /command -v java/);
  assert.equal(preferLinkedJava('exec ./run.sh\n', '/srv/server'), null);
});

test('installed JDKs are read from their release files', () => {
  assert.deepEqual(parseJdks('/a/jdk21\t21.0.13.1\n/a/jdk8\t1.8.0_402\n/a/odd\t\n'), [{ home: '/a/jdk21', major: 21 }, { home: '/a/jdk8', major: 8 }]);
});

test('ensureJava links a JDK that is already there and the script then runs it', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-java-'));
  try {
    for (const v of [98, 97]) { // versions no real JDK has
      fs.mkdirSync(`${base}/jdk${v}/bin`, { recursive: true });
      fs.writeFileSync(`${base}/jdk${v}/release`, `JAVA_VERSION="${v}.0.1"\n`);
      fs.writeFileSync(`${base}/jdk${v}/bin/java`, `#!/bin/sh\necho 'openjdk version "${v}.0.1"'\n`, { mode: 0o755 });
    }
    fs.mkdirSync(`${base}/server`);
    const startScript = `${base}/start.sh`;
    fs.writeFileSync(startScript, `#!/bin/sh\nexec ${base}/jdk98/bin/java -jar s.jar\n`, { mode: 0o755 });
    const { GameServer } = await import('../src/server.js').then((m) => ({ GameServer: Object.values(m).find((x) => x?.prototype?.javaPath) }));
    const host = new LocalHost({});
    const server = { host, dir: `${base}/server`, startScript, cfg: {}, status: { service: {} }, javaPath: GameServer.prototype.javaPath };
    assert.equal((await ensureJava(server, 98)).changed, false);
    assert.equal((await ensureJava(server, 97)).changed, true);
    assert.equal(await server.javaPath(), `${base}/server/.java/bin/java`);
    assert.match(execFileSync(startScript).toString(), /"97\.0\.1"/);
    assert.equal((await ensureJava(server, 97)).changed, false);
    fs.rmSync(`${base}/server/.java`);
    assert.equal(await server.javaPath(), `${base}/jdk98/bin/java`);
    assert.match(execFileSync(startScript).toString(), /"98\.0\.1"/);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
