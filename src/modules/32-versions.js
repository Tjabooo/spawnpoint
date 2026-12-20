// Versions: detect the Minecraft + mod loader version the server runs, list what's available (Fabric meta + Mojang),
// check mod compatibility for a target, and change version safely (backup → stop → new launcher jar → swap mods →
// start → verify) with one-click rollback.
import path from 'node:path';
import { HttpError } from '../http.js';
import { q } from '../host.js';
import { fabricMeta, mojang, modrinth, bestInstaller, cmpVersion, seriesSiblings } from '../modrinth.js';
import { openHostZip, hostDownload, loadersFor, pool, satisfies } from '../contentlib.js';
import { ensureJava } from '../serverjava.js';
import { Job, safetyBackup, startAndVerify, withLock } from '../contentjob.js';

const KNOWN_JARS = ['fabric-server-launch.jar', 'quilt-server-launch.jar', 'server.jar', 'minecraft_server.jar'];

export default function versions(ctx) {
  const { app, db } = ctx;
  const curCache = new Map(); // server id → { at, value }
  const javaCache = new Map();
  const jobs = new Map(); // server id → Job (latest)
  for (const s of ctx.servers.values()) s.on('profile', () => curCache.delete(s.id)); // profiles can run other versions

  // ---------- detection ----------
  async function startJar(server) {
    if (server.cfg.serverJar) return server.resolve(server.cfg.serverJar);
    let text = '';
    if (server.startScript) text = (await server.host.readFile(server.startScript).catch(() => Buffer.from(''))).toString();
    if (!/-jar\s/.test(text) && server.status.service.pid) text = await server.host.sh(`tr '\\0' ' ' < /proc/${server.status.service.pid}/cmdline`).catch(() => '');
    const m = text.match(/-jar\s+(["']?)([^\s"']+)\1/);
    if (m) {
      const p = m[2].replace(/^\$\{?HOME\}?|^~/, server.host.home || '~');
      return p.startsWith('/') ? p : path.posix.resolve(server.dir, p);
    }
    for (const j of KNOWN_JARS) if (await server.host.exists(path.posix.join(server.dir, j))) return path.posix.join(server.dir, j);
    return null;
  }

  async function javaInfo(server) {
    const bin = await server.javaPath().catch(() => 'java');
    const hit = javaCache.get(`${server.id}|${bin}`);
    if (hit && Date.now() - hit.at < 10 * 60e3) return hit.value;
    const out = await server.host.run(`${q(bin)} -version 2>&1 | head -3`, { timeout: 15000 }).then((r) => r.stdout.toString()).catch(() => '');
    const m = out.match(/version "([^"]+)"/);
    const ver = m?.[1] || null;
    const major = ver ? Number(ver.startsWith('1.') ? ver.split('.')[1] : ver.split(/[.+-]/)[0]) : null;
    const vendor = out.split('\n')[1]?.replace(/\s*\(build.*$/, '').trim() || null;
    const value = { path: bin, version: ver, major, vendor };
    javaCache.set(`${server.id}|${bin}`, { at: Date.now(), value });
    return value;
  }

  // What the server runs now ("running", from its log) and what it will run on next start ("installed", from the jar).
  async function current(server, { fresh = false } = {}) {
    const hit = curCache.get(server.id);
    if (!fresh && hit && Date.now() - hit.at < 20000) return hit.value;
    const jar = await startJar(server);
    const info = { mc: null, loader: null, loaderVersion: null, jar: jar ? path.posix.relative(server.dir, jar) : null, jarKind: 'unknown', installer: null, running: null, java: null, notes: [] };
    if (jar && await server.host.exists(jar)) {
      try {
        const z = await openHostZip(server.host, jar);
        const props = (await z.read('install.properties'))?.toString('utf8');
        const manifest = (await z.read('META-INF/MANIFEST.MF'))?.toString('utf8') || '';
        if (props) {
          const kv = Object.fromEntries(props.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
          info.mc = kv['game-version'] || null;
          if (kv['fabric-loader-version']) { info.loader = 'fabric'; info.loaderVersion = kv['fabric-loader-version']; info.jarKind = 'fabric-launcher'; }
          else if (kv['quilt-loader-version']) { info.loader = 'quilt'; info.loaderVersion = kv['quilt-loader-version']; info.jarKind = 'quilt-launcher'; }
          info.installer = manifest.match(/Implementation-Version:\s*(\S+)/)?.[1] || null;
        } else if (z.has('version.json')) {
          const v = JSON.parse((await z.read('version.json')).toString('utf8'));
          info.mc = v.id || v.name; info.jarKind = 'vanilla';
        } else if (/fabric/i.test(manifest)) { info.loader = 'fabric'; info.jarKind = 'fabric-launcher'; }
      } catch (e) { info.notes.push(`couldn't read ${info.jar}: ${e.message}`); }
    } else if (jar) info.notes.push(`${info.jar} (from the start command) doesn't exist`);
    if (!info.loader) {
      // Forge / NeoForge servers start via run.sh + libraries; detect by their libraries folder
      const r = await server.host.run(`cd -- ${q(server.dir)} && ls -d libraries/net/neoforged/neoforge/* libraries/net/minecraftforge/forge/* 2>/dev/null | tail -1`).catch(() => null);
      const l = r?.stdout.toString().trim();
      if (l) { const neo = l.includes('neoforged'); info.loader = neo ? 'neoforge' : 'forge'; info.loaderVersion = path.posix.basename(l); info.jarKind = info.loader; }
    }
    // running versions from the log
    const lines = server.tail?.lines || [];
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i].msg.match(/^Loading Minecraft (\S+) with (Fabric|Quilt) Loader (\S+)/);
      if (m) { info.running = { mc: m[1], loader: m[2].toLowerCase(), loaderVersion: m[3] }; break; }
      const v = lines[i].msg.match(/^Starting minecraft server version (\S+)/);
      if (v && !info.running) info.running = { mc: v[1], loader: null, loaderVersion: null };
    }
    if (server.running && server.status.version) info.running = { ...(info.running || {}), mc: server.status.version };
    if (!server.running) info.running = null;
    if (!info.mc && info.running?.mc) info.mc = info.running.mc;
    if (!info.loader && info.running?.loader) { info.loader = info.running.loader; info.loaderVersion = info.running.loaderVersion; }
    info.pendingRestart = !!(info.running && (info.running.mc !== info.mc || (info.running.loaderVersion && info.running.loaderVersion !== info.loaderVersion)));
    info.java = await javaInfo(server).catch(() => null);
    curCache.set(server.id, { at: Date.now(), value: info });
    return info;
  }

  // ---------- available versions ----------
  async function available() {
    const [games, loaders, manifest] = await Promise.all([fabricMeta.games(), fabricMeta.loaders(), mojang.manifest().catch(() => null)]);
    const mj = new Map((manifest?.versions || []).map((v) => [v.id, v]));
    return {
      games: games.map((g, i) => ({ version: g.version, stable: g.stable, order: i, released: mj.get(g.version)?.releaseTime || null, type: mj.get(g.version)?.type || (g.stable ? 'release' : 'snapshot') })),
      loaders: loaders.map((l) => ({ version: l.version, stable: l.stable })),
      latest: { release: games.find((g) => g.stable)?.version || null, loader: loaders.find((l) => l.stable)?.version || loaders[0]?.version || null },
    };
  }

  async function javaNeeded(mc) {
    const manifest = await mojang.manifest().catch(() => null);
    const entry = manifest?.versions?.find((v) => v.id === mc);
    if (!entry) return null;
    const res = await fetch(entry.url, { signal: AbortSignal.timeout(15000) }).then((r) => r.json()).catch(() => null);
    return res?.javaVersion?.majorVersion ?? null;
  }

  async function useJavaFor(server, mc, job) {
    const major = await javaNeeded(mc);
    if (major) await ensureJava(server, major, (m) => job?.log(m));
    else job?.log(`couldn't look up which Java Minecraft ${mc} needs; keeping the current one`);
  }

  // Order of game versions, newest first, so snapshots compare correctly.
  async function isDowngrade(from, to) {
    if (!from || !to || from === to) return false;
    const { games } = await available().catch(() => ({ games: [] }));
    const a = games.findIndex((g) => g.version === from), b = games.findIndex((g) => g.version === to);
    if (a >= 0 && b >= 0) return b > a;
    return cmpVersion(to, from) < 0;
  }

  // ---------- compatibility ----------
  // For every installed mod: does Modrinth have a build for (mc, loader)?
  async function compatibility(server, { mc, loader, loaderVersion = null }) {
    const inv = await ctx.services.mods?.inventory(server, { identify: true }) || [];
    const loaders = loadersFor(loader);
    const enabled = inv.filter((m) => m.enabled);
    const known = enabled.filter((m) => m.modrinth);
    let upd = {};
    let offline = false;
    const siblings = (await seriesSiblings(mc)).filter((v) => v !== mc);
    try { upd = await modrinth.versionFilesUpdate(known.map((m) => m.sha1), { loaders, game_versions: [mc] }); } catch { offline = true; }
    // mods with no build tagged for mc: look for one tagged for another patch release of the same series
    let near = {};
    const noExact = known.filter((m) => !upd[m.sha1] && !(m.modrinth.gameVersions || []).includes(mc) && !(m.modrinth.gameVersions || []).some((g) => siblings.includes(g)));
    if (!offline && siblings.length && noExact.length) near = await modrinth.versionFilesUpdate(noExact.map((m) => m.sha1), { loaders, game_versions: siblings }).catch(() => ({}));
    const rows = enabled.map((m) => {
      const base = { file: m.file, name: m.modrinth?.title || m.meta?.name || m.file, id: m.meta?.id || null, version: m.meta?.version || m.modrinth?.versionNumber || null, projectId: m.modrinth?.projectId || null, icon: m.iconUrl, slug: m.modrinth?.slug || null };
      if (m.meta?.environment === 'client') return { ...base, status: 'ok', note: 'client-only mod: the server ignores it' };
      if (!m.modrinth) return { ...base, status: 'unknown', note: 'not on Modrinth: check it yourself' };
      if (offline) return { ...base, status: 'unknown', note: "couldn't reach Modrinth" };
      const curOk = (m.modrinth.gameVersions || []).includes(mc) && (m.modrinth.loaders || []).some((l) => loaders.includes(l));
      const u = upd[m.sha1];
      const newer = u && u.id !== m.modrinth.versionId ? { versionId: u.id, versionNumber: u.version_number, date: u.date_published, type: u.version_type, file: primaryFile(u) } : null;
      if (curOk) return { ...base, status: 'ok', update: newer, note: newer ? `works as is; ${newer.versionNumber} is newer` : 'works as is' };
      if (newer) return { ...base, status: 'update', update: newer, note: `will be updated to ${newer.versionNumber}` };
      const sib = (m.modrinth.gameVersions || []).find((g) => siblings.includes(g));
      if (sib && (m.modrinth.loaders || []).some((l) => loaders.includes(l))) return { ...base, status: 'likely', note: `made for ${sib}: patch releases usually work, so it stays on` };
      const n = near[m.sha1];
      if (n && n.id !== m.modrinth.versionId) {
        const tag = n.game_versions.filter((g) => siblings.includes(g)).at(-1);
        return { ...base, status: 'update', update: { versionId: n.id, versionNumber: n.version_number, date: n.date_published, type: n.version_type, file: primaryFile(n) }, note: `will be updated to ${n.version_number} (made for ${tag}; patch releases usually work)` };
      }
      return { ...base, status: 'missing', note: `no build for ${mc} yet: will be disabled` };
    });
    // mods that declare a Fabric loader (or Minecraft) range the target doesn't meet won't let the server start
    const needs = [];
    for (const m of enabled) {
      const r = m.meta?.ranges || {};
      const row = rows.find((x) => x.file === m.file);
      const willBe = row?.status === 'update' ? row.update : null;
      if (loaderVersion && r.fabricloader && !satisfies(loaderVersion, r.fabricloader)) needs.push({ file: m.file, name: row?.name || m.file, what: 'Fabric loader', range: [].concat(r.fabricloader).join(' or '), replaced: !!willBe });
      if (row?.status === 'ok' && r.minecraft && !satisfies(mc, r.minecraft) && /^\d+\.\d+(\.\d+)?$/.test(mc)) needs.push({ file: m.file, name: row.name, what: 'Minecraft', range: [].concat(r.minecraft).join(' or '), replaced: false });
    }
    const disabled = inv.filter((m) => !m.enabled).length;
    const counts = rows.reduce((a, r) => { a[r.status] = (a[r.status] || 0) + 1; return a; }, { ok: 0, likely: 0, update: 0, missing: 0, unknown: 0 });
    return { mc, loader, loaderVersion: loaderVersion || null, rows, counts, disabled, offline, needs: needs.filter((n) => !n.replaced) };
  }

  const primaryFile = (v) => { const f = v.files.find((x) => x.primary) || v.files[0]; return f ? { url: f.url, filename: f.filename, sha512: f.hashes?.sha512, sha1: f.hashes?.sha1, size: f.size } : null; };

  // ---------- install (the core swap, used by the change flow and by modpacks) ----------
  // Downloads the loader's server launcher to the start jar's path (old one kept as <jar>.old). Server must be stopped.
  async function installJar(server, { mc, loader = 'fabric', loaderVersion, installer }, job) {
    if (loader !== 'fabric') throw new HttpError(400, `spawnpoint can install Fabric (or keep vanilla); ${loader} servers need to be set up by hand`);
    const cur = await current(server, { fresh: true });
    let jarAbs = cur.jar ? server.resolve(cur.jar) : path.posix.join(server.dir, 'fabric-server-launch.jar');
    if (!loaderVersion) {
      const list = await fabricMeta.loadersFor(mc).catch(() => []);
      loaderVersion = (list.find((l) => l.loader?.stable) || list[0])?.loader?.version;
      if (!loaderVersion) throw new HttpError(400, `Fabric doesn't support Minecraft ${mc} yet`);
    }
    installer ||= await bestInstaller();
    const url = fabricMeta.serverJarUrl(mc, loaderVersion, installer);
    job?.log(`downloading the Fabric server launcher (Minecraft ${mc}, loader ${loaderVersion}, installer ${installer})`);
    const tmp = `${jarAbs}.spawnpoint-new`;
    await hostDownload(server.host, url, tmp);
    const z = await openHostZip(server.host, tmp);
    const props = (await z.read('install.properties'))?.toString('utf8') || '';
    if (!props.includes(`game-version=${mc}`) || !props.includes(`fabric-loader-version=${loaderVersion}`)) {
      await server.host.run(`rm -f -- ${q(tmp)}`);
      throw new Error(`the downloaded launcher doesn't look right (expected ${mc} / ${loaderVersion})`);
    }
    const had = await server.host.exists(jarAbs);
    await server.host.sh(`${had ? `cp -f -- ${q(jarAbs)} ${q(jarAbs + '.old')} && ` : ''}mv -f -- ${q(tmp)} ${q(jarAbs)}`);
    await useJavaFor(server, mc, job);
    curCache.delete(server.id);
    return { jar: path.posix.relative(server.dir, jarAbs), jarOld: had ? path.posix.relative(server.dir, jarAbs + '.old') : null, loaderVersion, installer };
  }

  // ---------- change flow ----------
  function history(server) { return db.getKv(server.id, 'versions:history', []); }
  function pushHistory(server, rec) {
    const h = history(server).filter((x) => x.id !== rec.id);
    h.unshift(rec); db.setKv(server.id, 'versions:history', h.slice(0, 25));
  }

  async function change(server, body) {
    const mc = String(body.mc || '').trim();
    const target = { mc, loader: body.loader === 'vanilla' ? 'vanilla' : 'fabric', loaderVersion: body.loaderVersion || null };
    if (!mc) throw new HttpError(400, 'pick a Minecraft version');
    if (target.loader === 'vanilla') throw new HttpError(400, 'switching to vanilla is not supported here: remove the mods and change the start command by hand');
    if (server.busy) throw new HttpError(409, `busy: ${server.busy}`);
    if (jobs.get(server.id)?.data.state === 'running') throw new HttpError(409, 'a version change is already running');
    const cur = await current(server, { fresh: true });
    if (cur.loader && cur.loader !== 'fabric') throw new HttpError(400, `this server runs ${cur.loader}; spawnpoint only changes versions of Fabric servers`);
    const games = (await available()).games;
    if (!games.find((g) => g.version === mc)) throw new HttpError(400, `Fabric doesn't know Minecraft ${mc}`);
    if (!target.loaderVersion) {
      const list = await fabricMeta.loadersFor(mc);
      target.loaderVersion = (list.find((l) => l.loader?.stable) || list[0])?.loader?.version;
    }
    if (!target.loaderVersion) throw new HttpError(400, `Fabric has no loader for Minecraft ${mc} yet`);
    if (cur.mc === mc && cur.loaderVersion === target.loaderVersion && cur.loader === 'fabric') throw new HttpError(400, `already on Minecraft ${mc} with Fabric ${target.loaderVersion}`);
    const downgrade = await isDowngrade(cur.mc, mc);
    if (downgrade && body.confirm !== mc) throw new HttpError(400, `going back to an older Minecraft version can break the world: type ${mc} to confirm`);
    const doBackup = downgrade ? true : body.backup !== false;
    const mcChange = cur.mc !== mc;
    const compat = mcChange ? await compatibility(server, { mc, loader: 'fabric' }) : null;

    const job = new Job(server, {
      type: 'versions-progress', kind: 'version', title: mcChange ? `Minecraft ${cur.mc || '?'} → ${mc}` : `Fabric loader ${cur.loaderVersion || '?'} → ${target.loaderVersion}`,
      meta: { from: { mc: cur.mc, loader: cur.loader, loaderVersion: cur.loaderVersion }, to: { mc, loader: 'fabric', loaderVersion: target.loaderVersion }, downgrade },
      steps: [{ id: 'backup', label: 'Back up' }, { id: 'stop', label: 'Stop the server' }, { id: 'install', label: 'Install the new version' }, { id: 'mods', label: 'Update mods' }, { id: 'start', label: 'Start the server' }, { id: 'verify', label: 'Check it works' }],
    });
    jobs.set(server.id, job);
    db.audit(server.id, 'versions:change', { from: job.data.meta.from, to: job.data.meta.to });
    run(server, job, { cur, target, compat, doBackup, body }).catch((e) => { job.log(`error: ${e.message}`); job.finish(false, { error: e.message }); });
    return job.toJSON();
  }

  async function run(server, job, { cur, target, compat, doBackup, body }) {
    const { mc, loaderVersion } = target;
    const rec = { id: job.id, ts: Date.now(), from: job.data.meta.from, to: job.data.meta.to, status: 'running', jar: null, jarOld: null, stash: null, moved: [], added: [], disabled: [], backup: null };
    const stash = `.spawnpoint/version-change/${new Date().toISOString().replace(/[:.]/g, '-')}`;
    const fail = (step, msg) => { job.fail(step, msg); throw Object.assign(new Error(msg), { handled: true }); };
    const wasRunning = server.running;
    try {
      const usesService = !!ctx.services.backups?.create;
      // 1. backup (backups module handles a running server; our own tar needs it stopped first)
      if (doBackup && usesService) {
        job.start('backup', 'Backing up the world, mods and config…');
        try { rec.backup = await safetyBackup(ctx, server, { label: `Before ${job.data.title}`, reason: 'pre-version-change' }); job.done('backup', rec.backup.file ? `Saved ${path.posix.basename(rec.backup.file)}` : 'Backup made'); }
        catch (e) { fail('backup', `Backup failed, nothing was changed: ${e.message}`); }
      }
      await server.exclusive(`Changing version: ${job.data.title}`, async () => {
        job.start('stop', wasRunning ? 'Saving and stopping…' : 'Already stopped');
        if (wasRunning) await server.say(`Server is restarting to update to ${mc}.`).catch(() => {});
        await server.stopAndWait();
        job.done('stop', wasRunning ? 'Stopped' : 'Was not running');
        if (doBackup && !usesService) {
          job.start('backup', 'Packing world, mods and config…');
          try { rec.backup = await safetyBackup(ctx, server, { label: `Before ${job.data.title}`, reason: 'pre-version-change', extra: [cur.jar] }); job.done('backup', `Saved ${path.posix.basename(rec.backup.file)}`); }
          catch (e) { fail('backup', `Backup failed, nothing was changed: ${e.message}`); }
        } else if (!doBackup) job.skip('backup', 'Skipped (you chose no backup)');

        job.start('install', `Downloading Fabric ${loaderVersion} for Minecraft ${mc}…`);
        try {
          const r = await installJar(server, { mc, loader: 'fabric', loaderVersion }, job);
          rec.jar = r.jar; rec.jarOld = r.jarOld;
          job.done('install', `Installed ${r.jar} (Fabric ${r.loaderVersion}, installer ${r.installer})`);
        } catch (e) { fail('install', e.message); }
        pushHistory(server, rec);

        // swap mods to builds for the new version
        if (!compat) job.skip('mods', 'Same Minecraft version: mods stay as they are');
        else {
          const ups = body.updateMods === false ? [] : compat.rows.filter((r) => r.status === 'update' && r.update?.file);
          const miss = body.disableMissing === false ? [] : compat.rows.filter((r) => r.status === 'missing');
          if (!ups.length && !miss.length) job.done('mods', 'All mods already work on this version');
          else {
            job.start('mods', `Updating ${ups.length} mod${ups.length === 1 ? '' : 's'}${miss.length ? `, disabling ${miss.length}` : ''}…`);
            rec.stash = stash;
            await server.host.sh(`mkdir -p -- ${q(server.resolve(stash + '/mods'))}`);
            let n = 0; const errors = [];
            await pool(ups, 3, async (r) => {
              const f = r.update.file;
              try {
                const from = server.resolve(`mods/${r.file}`), keep = server.resolve(`${stash}/mods/${r.file}`);
                await server.host.sh(`mv -f -- ${q(from)} ${q(keep)}`);
                rec.moved.push({ from: `mods/${r.file}`, to: `${stash}/mods/${r.file}` });
                await hostDownload(server.host, f.url, server.resolve(`mods/${f.filename}`), { sha512: f.sha512, sha1: f.sha1 });
                rec.added.push(`mods/${f.filename}`);
                job.log(`updated ${r.name}: ${r.version || '?'} → ${r.update.versionNumber}`);
              } catch (e) {
                errors.push(`${r.name}: ${e.message}`); job.log(`couldn't update ${r.name}: ${e.message}`);
                // put the old jar back but disabled, so the server can still start
                await server.host.run(`[ -e ${q(server.resolve(`${stash}/mods/${r.file}`))} ] && mv -f -- ${q(server.resolve(`${stash}/mods/${r.file}`))} ${q(server.resolve(`mods/${r.file}.disabled`))}`);
                rec.moved = rec.moved.filter((m) => m.from !== `mods/${r.file}`); rec.disabled.push(`mods/${r.file}`);
              }
              job.detail('mods', `Updated ${++n} of ${ups.length}`, n / Math.max(1, ups.length));
            });
            for (const r of miss) {
              await server.host.sh(`mv -f -- ${q(server.resolve(`mods/${r.file}`))} ${q(server.resolve(`mods/${r.file}.disabled`))}`).then(() => { rec.disabled.push(`mods/${r.file}`); job.log(`disabled ${r.name} (no build for ${mc})`); }).catch((e) => errors.push(`${r.name}: ${e.message}`));
            }
            ctx.services.mods?.invalidate(server);
            pushHistory(server, rec);
            job.done('mods', `${ups.length - errors.filter((e) => ups.some((u) => e.startsWith(u.name))).length} updated${rec.disabled.length ? `, ${rec.disabled.length} disabled` : ''}${errors.length ? ` · ${errors.length} problem${errors.length === 1 ? '' : 's'}` : ''}`);
          }
        }

        if (body.start === false && !wasRunning) { job.skip('start', 'Left stopped (you chose not to start it)'); job.skip('verify', 'Start the server to check it'); rec.status = 'done'; return; }
        job.start('start', 'Starting…');
        const verify = startAndVerify(server, { onLine: (l) => { if (/Downloading|Loading Minecraft|Preparing|Starting minecraft/i.test(l.msg)) job.detail('verify', l.msg.slice(0, 140)); } });
        job.done('start', 'Service started');
        job.start('verify', 'Waiting for “Done”… (the first start of a new version downloads it and can take a few minutes)');
        const v = await verify;
        if (!v.ok) {
          rec.status = 'failed'; rec.failure = { reason: v.reason, lines: v.lines.slice(-60), journal: v.journal };
          pushHistory(server, rec);
          job.data.result = { failure: rec.failure, rollback: true };
          fail('verify', v.reason);
        }
        job.done('verify', `Up and running in ${v.seconds}s`);
        rec.status = 'done';
      });
      curCache.delete(server.id);
      pushHistory(server, rec);
      ctx.services.mods?.invalidate(server);
      job.finish(true, { result: { ...job.data.result, backup: rec.backup } });
    } catch (e) {
      curCache.delete(server.id);
      if (rec.jar || rec.moved.length) { rec.status = 'failed'; rec.failure ||= { reason: e.message }; pushHistory(server, rec); }
      job.finish(false, { error: e.message, result: { ...(job.data.result || {}), failure: rec.failure || null, rollback: !!(rec.jarOld || rec.moved.length || rec.disabled.length), backup: rec.backup } });
    }
  }

  // Put back the previous launcher jar and mods of a change.
  async function rollback(server, id) {
    const rec = history(server).find((r) => r.id === id) || history(server)[0];
    if (!rec) throw new HttpError(404, 'nothing to roll back');
    if (rec.status === 'rolled-back') throw new HttpError(409, 'that change was already rolled back');
    if (!rec.jarOld && !rec.moved.length && !rec.disabled.length) throw new HttpError(409, 'that change left nothing to roll back to (no old jar kept)');
    const job = new Job(server, {
      type: 'versions-progress', kind: 'rollback', title: `Roll back to Minecraft ${rec.from.mc || '?'} (Fabric ${rec.from.loaderVersion || '?'})`, meta: { from: rec.to, to: rec.from },
      steps: [{ id: 'stop', label: 'Stop the server' }, { id: 'install', label: 'Restore the old version' }, { id: 'mods', label: 'Restore mods' }, { id: 'start', label: 'Start the server' }, { id: 'verify', label: 'Check it works' }],
    });
    jobs.set(server.id, job);
    db.audit(server.id, 'versions:rollback', { to: rec.from });
    (async () => {
      try {
        await server.exclusive(`Rolling back to ${rec.from.mc}`, async () => {
          job.start('stop'); await server.stopAndWait(); job.done('stop', 'Stopped');
          job.start('install');
          if (rec.jarOld && await server.host.exists(server.resolve(rec.jarOld))) {
            await server.host.sh(`mv -f -- ${q(server.resolve(rec.jarOld))} ${q(server.resolve(rec.jar))}`);
            await useJavaFor(server, rec.from.mc, job);
            job.done('install', `Restored ${rec.jar}`);
          } else job.skip('install', 'No old jar kept');
          job.start('mods');
          for (const a of rec.added) await server.host.run(`rm -f -- ${q(server.resolve(a))}`);
          for (const m of rec.moved) await server.host.run(`[ -e ${q(server.resolve(m.to))} ] && mv -f -- ${q(server.resolve(m.to))} ${q(server.resolve(m.from))}`);
          for (const d of rec.disabled) await server.host.run(`[ -e ${q(server.resolve(d + '.disabled'))} ] && mv -f -- ${q(server.resolve(d + '.disabled'))} ${q(server.resolve(d))}`);
          ctx.services.mods?.invalidate(server);
          job.done('mods', `${rec.moved.length} restored, ${rec.added.length} removed, ${rec.disabled.length} re-enabled`);
          rec.status = 'rolled-back'; rec.rolledBackAt = Date.now(); pushHistory(server, rec);
          job.start('start');
          const verify = startAndVerify(server);
          job.done('start', 'Service started'); job.start('verify', 'Waiting for “Done”…');
          const v = await verify;
          if (!v.ok) { job.data.result = { failure: { reason: v.reason, lines: v.lines.slice(-60), journal: v.journal } }; job.fail('verify', v.reason); throw new Error(v.reason); }
          job.done('verify', `Up and running in ${v.seconds}s`);
        });
        curCache.delete(server.id);
        job.finish(true);
      } catch (e) { curCache.delete(server.id); job.finish(false, { error: e.message, result: job.data.result }); }
    })();
    return job.toJSON();
  }

  ctx.services.versions = {
    current, available, compatibility, installJar, isDowngrade,
    install: (server, body) => change(server, body),
    forget: (server) => curCache.delete(server.id),
  };

  // ---------- routes ----------
  app.get('/api/servers/:sid/versions', async ({ params, query }) => {
    const s = ctx.server(params);
    const [cur, avail] = await Promise.all([current(s, { fresh: query.fresh === '1' }), available().catch((e) => ({ error: e.message, games: [], loaders: [], latest: {} }))]);
    const updates = {};
    if (cur.mc && avail.latest?.release && cur.loader !== 'forge' && cur.loader !== 'neoforge') {
      const a = avail.games.findIndex((g) => g.version === cur.mc), b = avail.games.findIndex((g) => g.version === avail.latest.release);
      if (a >= 0 && b >= 0 && b < a) updates.mc = avail.latest.release;
    }
    if (cur.loader === 'fabric' && cur.loaderVersion && avail.latest?.loader && cmpVersion(avail.latest.loader, cur.loaderVersion) > 0) updates.loader = avail.latest.loader;
    const job = jobs.get(s.id)?.toJSON() || null;
    return { current: cur, available: avail, updates, history: history(s), job };
  });

  app.get('/api/servers/:sid/versions/loaders', async ({ query }) => {
    const mc = String(query.mc || '');
    const list = await fabricMeta.loadersFor(mc).catch(() => []);
    return list.map((l) => ({ version: l.loader.version, stable: l.loader.stable }));
  });

  app.get('/api/servers/:sid/versions/compat', async ({ params, query }) => {
    const s = ctx.server(params);
    const mc = String(query.mc || '');
    if (!mc) throw new HttpError(400, 'mc is required');
    const cur = await current(s);
    const [compat, needJava, downgrade] = await Promise.all([
      compatibility(s, { mc, loader: 'fabric', loaderVersion: query.loader || null }), javaNeeded(mc), isDowngrade(cur.mc, mc),
    ]);
    return { ...compat, javaNeeded: needJava, java: cur.java, javaAuto: !!s.startScript, downgrade, from: cur.mc };
  });

  app.post('/api/servers/:sid/versions/change', ({ params, body }) => withLock(ctx.server(params), () => change(ctx.server(params), body)));
  app.post('/api/servers/:sid/versions/rollback', ({ params, body }) => {
    const s = ctx.server(params);
    if (s.busy) throw new HttpError(409, `busy: ${s.busy}`);
    return rollback(s, body.id);
  });
  app.get('/api/servers/:sid/versions/job', ({ params }) => jobs.get(ctx.server(params).id)?.toJSON() || null);
}
