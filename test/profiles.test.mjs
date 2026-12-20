import test from 'node:test';
import assert from 'node:assert/strict';
import { pinJavaPath } from '../src/modules/60-profiles.js';

const dir = '/srv/mc/server';

test('a relative java path is made absolute before the server folder becomes a symlink', () => {
  assert.equal(pinJavaPath('cd server\nexec ../jdk/bin/java -Xmx8G \\\n  -jar s.jar\n', dir), 'cd server\nexec /srv/mc/jdk/bin/java -Xmx8G \\\n  -jar s.jar\n');
  assert.equal(pinJavaPath('"../jdk/bin/java" -jar s.jar', dir), '"/srv/mc/jdk/bin/java" -jar s.jar');
  assert.equal(pinJavaPath('../jdk/bin/java -jar s.jar', '/srv/my mc/server'), "'/srv/my mc/jdk/bin/java' -jar s.jar");
});

test('other start scripts are left alone', () => {
  for (const t of ['exec java -jar s.jar\n', 'exec /opt/jdk/bin/java -jar s.jar\n', 'exec ./jdk/bin/java -jar s.jar\n', 'cd ../server\nexec java -jar ../x.jar\n']) {
    assert.equal(pinJavaPath(t, dir), t);
  }
});
