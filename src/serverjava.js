// The Java a server folder runs with. Every Minecraft version is built for one Java (1.21.1: 21, 26.x: 25) and some mods
// refuse any other, so each server folder can carry its own as ".java", a link to a JDK. Profiles then differ freely.
import path from 'node:path';
import { q } from './host.js';
import { hostDownload } from './contentlib.js';

export const JAVA_LINK = '.java';
const majorOf = (v) => { const m = String(v || '').match(/^(?:1\.)?(\d+)/); return m ? Number(m[1]) : null; };

// Make a start script prefer <server folder>/.java over the Java it names. Returns null when there's no java command.
export function preferLinkedJava(script, dir) {
  if (script.includes(`${JAVA_LINK}/bin`)) return script;
  const re = /^([ \t]*)((?:exec[ \t]+)?)(["']?)((?:\/[^\s"']+\/)?)java\3(?=\s)/m;
  const m = script.match(re);
  if (!m) return null;
  const bin = m[4] ? q(m[4].replace(/\/$/, '')) : '"$(dirname "$(command -v java)")"';
  const link = q(`${dir}/${JAVA_LINK}/bin`);
  return script.replace(re, () => `${m[1]}JDK_BIN=${bin}\n${m[1]}[ -d ${link} ] && JDK_BIN=${link}\n${m[1]}${m[2]}"$JDK_BIN/java"`);
}

// "path<TAB>version" lines → [{ home, major }]
export const parseJdks = (text) => text.split('\n').filter(Boolean).map((l) => { const [home, v] = l.split('\t'); return { home, major: majorOf(v) }; }).filter((j) => j.major);

async function findJdks(server, base) {
  const out = await server.host.sh(`for d in ${q(base)}/jdk* ${q(base)}/java* /usr/lib/jvm/*; do [ -x "$d/bin/java" ] && [ -f "$d/release" ] || continue; `
    + `printf '%s\\t%s\\n' "$(readlink -f -- "$d")" "$(sed -n 's/^JAVA_VERSION="\\(.*\\)"/\\1/p' "$d/release")"; done; true`);
  return parseJdks(out);
}

async function installJdk(server, base, major) {
  const [arch, musl] = (await server.host.sh('uname -m; [ -e /etc/alpine-release ] && echo musl || echo glibc')).trim().split('\n');
  const a = { x86_64: 'x64', amd64: 'x64', aarch64: 'aarch64', arm64: 'aarch64' }[arch];
  if (!a) throw new Error(`no Java ${major} download for ${arch}`);
  const res = await fetch(`https://api.adoptium.net/v3/assets/latest/${major}/hotspot?architecture=${a}&image_type=jdk&os=${musl === 'musl' ? 'alpine-linux' : 'linux'}&vendor=eclipse`, { signal: AbortSignal.timeout(20000) });
  const pkg = res.ok ? (await res.json())[0]?.binary?.package : null;
  if (!pkg?.link || !pkg.checksum) throw new Error(`Adoptium has no Java ${major} for ${arch}`);
  const home = `${base}/jdk-${major}`; const tmp = `${home}.spawnpoint-new`;
  await server.host.sh(`rm -rf -- ${q(tmp)} && mkdir -p -- ${q(tmp)}`);
  try {
    await hostDownload(server.host, pkg.link, `${tmp}/jdk.tar.gz`, { sha256: pkg.checksum });
    await server.host.sh(`cd -- ${q(tmp)} && mkdir x && tar -xzf jdk.tar.gz -C x --strip-components=1 --no-same-owner && x/bin/java -version 2>/dev/null && [ ! -e ${q(home)} ] && mv -T -- x ${q(home)}`, { timeout: 300000 });
  } finally { await server.host.run(`rm -rf -- ${q(tmp)}`); }
  return home;
}

// Make the (stopped) server start with Java `major`: reuse a JDK on the host or download Temurin next to the start script.
// Returns { changed, home }. Throws when it can't.
export async function ensureJava(server, major, log = () => {}) {
  if (!major) return { changed: false };
  if (!server.startScript) throw new Error(`this version needs Java ${major}; set startScript in the config so spawnpoint can switch Java, or switch it by hand`);
  const bin = await server.javaPath({ configured: true });
  const now = majorOf((await server.host.run(`${q(bin)} -version 2>&1`, { timeout: 15000 })).stdout.toString().match(/version "([^"]+)"/)?.[1]);
  if (now === major) return { changed: false };
  const old = (await server.host.readFile(server.startScript)).toString('utf8');
  const next = preferLinkedJava(old, server.dir);
  if (next == null) throw new Error(`this version needs Java ${major}, but there is no java command to change in ${server.startScript}`);
  const base = path.posix.dirname(server.startScript);
  let home = (await findJdks(server, base)).find((j) => j.major === major)?.home;
  if (!home) { log(`downloading Java ${major} (Eclipse Temurin)`); home = await installJdk(server, base, major); }
  await server.host.sh(`ln -sfn -- ${q(home)} ${q(`${server.dir}/${JAVA_LINK}`)}`);
  if (next !== old) { await server.host.writeFile(`${server.startScript}.bak`, old); await server.host.writeFile(server.startScript, next); }
  log(`the server now starts with Java ${major} (was ${now ?? 'unknown'}): ${home}`);
  return { changed: true, home };
}
