// Modpacks: install Modrinth .mrpack packs (from Modrinth or uploaded) with a backup, version switch, restorable
// previous mods and live progress; update/uninstall the installed pack; export a client .mrpack for friends.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from '../http.js';
import { q } from '../host.js';
import { modrinth, USER_AGENT, cmpVersion } from '../modrinth.js';
import { readZip, writeZip, writeTar, safeRelPath } from '../ziputil.js';
import { hostDownload, hostList, pool, readModMeta, neededSkipped } from '../contentlib.js';
import { Job, safetyBackup, startAndVerify, withLock } from '../contentjob.js';
import { readBody } from './30-mods.js';

// Files in overrides/ that only make sense on a player's computer.
const CLIENT_ONLY = /^(resourcepacks|shaderpacks|screenshots|saves)\/|^(options|optionsof|optionsshaders)\.txt$|^servers\.dat$/i;
const relVersions = (list) => (list || []).filter((v) => /^\d+\.\d+(\.\d+)?$/.test(v)).sort(cmpVersion);
const LOADER_KEYS = { 'fabric-loader': 'fabric', 'quilt-loader': 'quilt', forge: 'forge', neoforge: 'neoforge' };

export default function modpacks(ctx) {
  const { app, db } = ctx;
  const cacheDir = path.join(ctx.dataDir, 'cache', 'mrpacks');
  fs.mkdirSync(cacheDir, { recursive: true });
  const jobs = new Map();

  // ---------- reading packs ----------
  const cacheFile = (sha1) => path.join(cacheDir, `${sha1}.mrpack`);
  function storePack(buf) {
    const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
    if (!fs.existsSync(cacheFile(sha1))) fs.writeFileSync(cacheFile(sha1), buf);
    pruneCache();
    return sha1;
  }
  function pruneCache() {
    const files = fs.readdirSync(cacheDir).map((f) => ({ f, t: fs.statSync(path.join(cacheDir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const x of files.slice(12)) fs.rmSync(path.join(cacheDir, x.f), { force: true });
  }

  async function fetchModrinthPack(versionId) {
    const v = await modrinth.version(versionId);
    const f = v.files.find((x) => x.primary && /\.mrpack$/i.test(x.filename)) || v.files.find((x) => /\.mrpack$/i.test(x.filename));
    if (!f) throw new HttpError(400, `${v.name} has no .mrpack file`);
    if (f.hashes?.sha1 && fs.existsSync(cacheFile(f.hashes.sha1))) return { sha1: f.hashes.sha1, version: v };
    const res = await fetch(f.url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(300000) });
    if (!res.ok) throw new HttpError(502, `couldn't download the pack (${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (f.hashes?.sha512 && crypto.createHash('sha512').update(buf).digest('hex') !== f.hashes.sha512) throw new HttpError(502, 'the downloaded pack is damaged (hash mismatch); try again');
    return { sha1: storePack(buf), version: v };
  }

  function readPack(sha1) {
    if (!/^[0-9a-f]{40}$/.test(sha1) || !fs.existsSync(cacheFile(sha1))) throw new HttpError(404, 'that pack file is gone; pick or upload it again');
    fs.utimesSync(cacheFile(sha1), new Date(), new Date());
    const zip = readZip(fs.readFileSync(cacheFile(sha1)));
    const text = zip.text('modrinth.index.json');
    if (!text) throw new HttpError(400, "that isn't a Modrinth modpack (no modrinth.index.json inside)");
    let index; try { index = JSON.parse(text); } catch { throw new HttpError(400, 'the pack index (modrinth.index.json) is not valid JSON'); }
    if (index.game && index.game !== 'minecraft') throw new HttpError(400, `that pack is for ${index.game}, not Minecraft`);
    return { zip, index };
  }

  function packInfo(index) {
    const deps = index.dependencies || {};
    const loaderKey = Object.keys(deps).find((k) => LOADER_KEYS[k]);
    return { name: index.name || 'Unnamed pack', versionNumber: index.versionId || '?', summary: index.summary || '', mc: deps.minecraft || null, loader: loaderKey ? LOADER_KEYS[loaderKey] : 'vanilla', loaderVersion: loaderKey ? deps[loaderKey] : null };
  }

  function overrideEntries(zip) {
    const out = new Map(); let skipped = 0;
    for (const prefix of ['overrides/', 'server-overrides/']) {
      for (const e of zip.entries) {
        if (e.dir || !e.name.startsWith(prefix)) continue;
        const rel = safeRelPath(e.name.slice(prefix.length));
        if (!rel) continue;
        if (CLIENT_ONLY.test(rel)) { skipped++; continue; }
        out.set(rel, e.name); // server-overrides win
      }
    }
    return { files: out, skipped };
  }

  // ---------- plan ----------
  async function plan(server, source) {
    let sha1, version = null, project = null;
    if (source.versionId) {
      ({ sha1, version } = await fetchModrinthPack(source.versionId));
      project = await modrinth.project(version.project_id).catch(() => null);
    } else if (source.upload) sha1 = source.upload;
    else throw new HttpError(400, 'pick a pack version or upload a .mrpack');
    const { zip, index } = readPack(sha1);
    const pack = packInfo(index);
    const cur = await ctx.services.versions.current(server, { fresh: true });
    const files = (index.files || []).map((f) => ({ path: safeRelPath(f.path), size: f.fileSize || 0, env: f.env || null, url: (f.downloads || [])[0], sha1: f.hashes?.sha1, sha512: f.hashes?.sha512 }));
    const bad = files.filter((f) => !f.path || !f.url);
    // Many packs are made for players and don't mark client-only mods (or mark everything "required").
    // Ask Modrinth which projects can't run on a server.
    const unsure = files.filter((f) => f.path?.startsWith('mods/') && f.sha1 && f.env?.server !== 'unsupported');
    const detected = new Set();
    try {
      const vf = await modrinth.versionFiles(unsure.map((f) => f.sha1));
      const projects = new Map((await modrinth.projects(Object.values(vf).map((v) => v.project_id))).map((p) => [p.id, p]));
      for (const f of unsure) { const p = projects.get(vf[f.sha1]?.project_id); if (p?.server_side === 'unsupported') detected.add(f.path); }
    } catch { /* offline: trust the pack */ }
    const serverFiles = files.filter((f) => f.path && f.url && f.env?.server !== 'unsupported' && !detected.has(f.path));
    const clientOnly = files.filter((f) => f.path && (f.env?.server === 'unsupported' || detected.has(f.path)));
    const ov = overrideEntries(zip);
    const installable = pack.loader === 'fabric' || pack.loader === 'vanilla';
    const reason = installable ? null : `${pack.name} is a ${titleLoader(pack.loader)} pack. spawnpoint can only install Fabric (or vanilla) packs on this server.`;
    const targetLoader = pack.loader === 'fabric' ? pickLoader(cur, pack) : cur.loaderVersion;
    const versionChange = installable && !!pack.mc && (pack.mc !== cur.mc || (pack.loader === 'fabric' && targetLoader !== cur.loaderVersion) || (pack.loader === 'fabric' && cur.loader !== 'fabric'));
    const downgrade = pack.mc && cur.mc ? await ctx.services.versions.isDowngrade(cur.mc, pack.mc) : false;
    const inv = await ctx.services.mods?.inventory(server, { identify: false, fresh: true }).catch(() => []) || [];
    const installed = db.getKv(server.id, 'modpacks:installed', null);
    return {
      source: { upload: sha1, versionId: version?.id || null, projectId: version?.project_id || null },
      project: project ? { id: project.id, slug: project.slug, title: project.title, icon: project.icon_url } : null,
      pack, installable, reason,
      current: { mc: cur.mc, loader: cur.loader, loaderVersion: cur.loaderVersion },
      target: { mc: pack.mc || cur.mc, loader: 'fabric', loaderVersion: targetLoader },
      versionChange, downgrade,
      counts: {
        serverFiles: serverFiles.length, serverMods: serverFiles.filter((f) => f.path.startsWith('mods/')).length, clientSkipped: clientOnly.length, broken: bad.length,
        downloadSize: serverFiles.reduce((a, f) => a + (f.size || 0), 0), overrides: ov.files.size, overridesSkipped: ov.skipped, currentMods: inv.length,
      },
      replaces: installed ? { title: installed.title, versionNumber: installed.versionNumber } : null,
      mods: serverFiles.filter((f) => f.path.startsWith('mods/')).map((f) => ({ name: path.posix.basename(f.path), size: f.size, optional: f.env?.server === 'optional' })),
      clientOnlyFiles: clientOnly.map((f) => path.posix.basename(f.path)),
      skip: [...detected],
    };
  }
  const pickLoader = (cur, pack) => {
    if (pack.mc !== cur.mc || cur.loader !== 'fabric' || !cur.loaderVersion) return pack.loaderVersion;
    // same Minecraft: keep a newer loader we already have, else move up to the pack's
    return cmpLoose(cur.loaderVersion, pack.loaderVersion) >= 0 ? cur.loaderVersion : pack.loaderVersion;
  };
  const cmpLoose = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 4; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); } return 0; };
  const withVer = (name, v) => (!v || String(name).includes(v) ? String(name) : `${name} ${v}`);
  const titleLoader = (l) => ({ fabric: 'Fabric', quilt: 'Quilt', forge: 'Forge', neoforge: 'NeoForge', vanilla: 'vanilla' })[l] || l;

  // ---------- install ----------
  async function install(server, body) {
    if (server.busy) throw new HttpError(409, `busy: ${server.busy}`);
    if (jobs.get(server.id)?.data.state === 'running') throw new HttpError(409, 'a modpack job is already running');
    const pl = await plan(server, body.source || {});
    if (!pl.installable) throw new HttpError(400, pl.reason);
    if (pl.downgrade && body.confirm !== pl.target.mc) throw new HttpError(400, `this pack uses an older Minecraft (${pl.target.mc}); type ${pl.target.mc} to confirm`);
    const title = withVer(pl.pack.name, pl.pack.versionNumber);
    const job = new Job(server, {
      type: 'content-progress', kind: 'modpack', title: `Install ${title}`, meta: { plan: { pack: pl.pack, counts: pl.counts, project: pl.project } },
      steps: [{ id: 'backup', label: 'Back up' }, { id: 'stop', label: 'Stop the server' }, { id: 'version', label: 'Switch version' }, { id: 'aside', label: 'Set current mods aside' },
        { id: 'download', label: `Download ${pl.counts.serverFiles} files` }, { id: 'overrides', label: 'Apply configs and overrides' }, { id: 'start', label: 'Start the server' }, { id: 'verify', label: 'Check it works' }],
    });
    jobs.set(server.id, job);
    db.audit(server.id, 'modpacks:install', { pack: pl.pack.name, version: pl.pack.versionNumber, project: pl.project?.slug });
    runInstall(server, job, pl, body).catch((e) => { job.log(`error: ${e.message}`); job.finish(false, { error: e.message }); });
    return job.toJSON();
  }

  async function runInstall(server, job, pl, body) {
    const { zip, index } = readPack(pl.source.upload);
    const prev = db.getKv(server.id, 'modpacks:installed', null);
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const stash = prev?.stash || `.spawnpoint/modpack/${ts}`;
    const rec = {
      projectId: pl.project?.id || null, slug: pl.project?.slug || null, title: pl.project?.title || pl.pack.name, icon: pl.project?.icon || null, versionId: pl.source.versionId,
      versionNumber: pl.pack.versionNumber, name: pl.pack.name, mc: pl.target.mc, loader: pl.pack.loader, loaderVersion: pl.target.loaderVersion, installedAt: Date.now(),
      source: pl.source.versionId ? 'modrinth' : 'upload', stash, files: [], overrides: prev?.overrides || [], previous: prev?.previous || pl.current, mods: pl.counts.serverMods,
      firstInstalledAt: prev?.firstInstalledAt || Date.now(), worldAside: prev?.worldAside || null,
    };
    const fail = (step, msg) => { job.fail(step, msg); throw new Error(msg); };
    const wasRunning = server.running;
    const H = server.host; const R = (p) => server.resolve(p);
    const usesService = !!ctx.services.backups?.create;
    if (body.backup !== false && usesService) {
      job.start('backup', 'Backing up the world, mods and config…');
      try { const b = await safetyBackup(ctx, server, { label: `Before ${job.data.title}`, reason: 'pre-modpack' }); job.done('backup', b.file ? `Saved ${path.posix.basename(b.file)}` : 'Backup made'); }
      catch (e) { fail('backup', `Backup failed, nothing was changed: ${e.message}`); }
    }
    await server.exclusive(`Installing ${pl.pack.name}`, async () => {
      job.start('stop', wasRunning ? 'Saving and stopping…' : 'Already stopped');
      if (wasRunning) await server.say(`Server is restarting to install ${pl.pack.name}.`).catch(() => {});
      await server.stopAndWait();
      job.done('stop', wasRunning ? 'Stopped' : 'Was not running');
      if (body.backup !== false && !usesService) {
        job.start('backup', 'Packing world, mods and config…');
        try { const b = await safetyBackup(ctx, server, { label: `Before ${job.data.title}`, reason: 'pre-modpack' }); job.done('backup', `Saved ${path.posix.basename(b.file)}`); }
        catch (e) { fail('backup', `Backup failed, nothing was changed: ${e.message}`); }
      } else if (body.backup === false) job.skip('backup', 'Skipped (you chose no backup)');

      if (pl.versionChange) {
        job.start('version', `Minecraft ${pl.current.mc} → ${pl.target.mc}, Fabric ${pl.target.loaderVersion}`);
        try { const r = await ctx.services.versions.installJar(server, { mc: pl.target.mc, loader: 'fabric', loaderVersion: pl.target.loaderVersion }, job); rec.jarOld = r.jarOld; rec.jar = r.jar; job.done('version', `Now Minecraft ${pl.target.mc} with Fabric ${r.loaderVersion}`); }
        catch (e) { fail('version', e.message); }
      } else job.skip('version', `Already on Minecraft ${pl.current.mc}${pl.current.loaderVersion ? ` with Fabric ${pl.current.loaderVersion}` : ''}`);

      // worlds don't open on an older Minecraft: keep this one aside and let the pack make its own
      if (pl.downgrade) { rec.worldAside = { mc: pl.current.mc, moved: await moveWorld(server) }; for (const m of rec.worldAside.moved) job.log(`set the world aside: ${m.from} → ${m.to}`); }

      job.start('aside');
      await H.sh(`mkdir -p -- ${q(R(stash + '/mods'))}`);
      if (prev) {
        // replacing/updating a pack: drop the old pack's files; the mods from before the first pack stay in the stash
        let n = 0;
        for (const f of prev.files || []) { const r = await H.run(`rm -f -- ${q(R(f))}`); if (!r.code) n++; }
        job.done('aside', `Removed ${n} files of ${withVer(prev.name || prev.title, prev.versionNumber)}; your earlier mods stay set aside`);
      } else {
        const mods = (await hostList(H, R('mods'))).filter((f) => /\.jar(\.disabled)?$/i.test(f.name));
        for (const m of mods) await H.sh(`mv -f -- ${q(R('mods/' + m.name))} ${q(R(stash + '/mods/' + m.name))}`);
        job.done('aside', mods.length ? `Moved ${mods.length} mod${mods.length === 1 ? '' : 's'} to ${stash}/mods (restored on uninstall)` : 'No mods to move');
      }
      ctx.services.mods?.invalidate(server);

      const skip = new Set(pl.skip || []);
      const files = (index.files || []).filter((f) => f.env?.server !== 'unsupported' && !skip.has(safeRelPath(f.path))).map((f) => ({ ...f, rel: safeRelPath(f.path), url: (f.downloads || []).find((u) => /^https:\/\//.test(u)) }));
      job.start('download', `0 of ${files.length}`);
      let n = 0; const errors = [];
      await pool(files, 4, async (f) => {
        try {
          if (!f.rel || !f.url) throw new Error('missing path or https download link');
          R(f.rel); // refuses paths outside the server folder
          await hostDownload(H, f.url, R(f.rel), { sha512: f.hashes?.sha512, sha1: f.hashes?.sha1 });
          rec.files.push(f.rel);
        } catch (e) { errors.push(`${f.path}: ${e.message}`); job.log(`couldn't download ${f.path}: ${e.message}`); }
        job.detail('download', `${++n} of ${files.length}${errors.length ? ` · ${errors.length} failed` : ''}`, n / Math.max(1, files.length));
      });
      if (errors.length) {
        db.setKv(server.id, 'modpacks:installed', { ...rec, partial: true });
        fail('download', `${errors.length} file${errors.length === 1 ? '' : 's'} couldn't be downloaded (first: ${errors[0]}). Your old mods are in ${stash}/mods; Uninstall restores them.`);
      }
      job.done('download', `${files.length} files downloaded and checked`);

      const ov = overrideEntries(zip);
      if (ov.files.size) {
        job.start('overrides', `${ov.files.size} files`);
        const rels = [...ov.files.keys()];
        // keep what the overrides replace, so uninstall can put it back
        if (!prev) {
          const listFile = R(`${stash}/overrides.list`);
          await H.writeFile(listFile, rels.join('\n') + '\n');
          await H.sh(`cd -- ${q(server.dir)} && while IFS= read -r p; do [ -f "$p" ] && printf '%s\\n' "$p"; done < ${q(listFile)} > ${q(listFile + '.existing')}; if [ -s ${q(listFile + '.existing')} ]; then tar -cf ${q(R(stash + '/overrides-before.tar'))} -T ${q(listFile + '.existing')}; fi`, { timeout: 120000 });
        }
        const tar = writeTar(rels.map((rel) => ({ name: rel, data: zip.read(ov.files.get(rel)) })));
        const r = await H.run(`cd -- ${q(server.dir)} && tar -xf - --no-same-owner`, { input: tar, timeout: 120000 });
        if (r.code) fail('overrides', `couldn't unpack the overrides: ${r.stderr.trim().split('\n').pop()}`);
        rec.overrides = [...new Set([...rec.overrides, ...rels])];
        job.done('overrides', `${ov.files.size} files${ov.skipped ? ` (${ov.skipped} client-only skipped)` : ''}`);
      } else job.skip('overrides', 'The pack has no overrides');

      ctx.services.mods?.invalidate(server);
      const extra = await addNeededLibraries(server, index, files, rec, job).catch((e) => { job.log(`couldn't check for missing libraries: ${e.message}`); return 0; });
      if (extra) job.detail('download', `${files.length + extra} files downloaded and checked (${extra} marked client-only, but server mods need ${extra === 1 ? 'it' : 'them'})`);

      db.setKv(server.id, 'modpacks:installed', rec);
      ctx.services.mods?.invalidate(server); ctx.services.versions?.forget(server);
      if (body.start === false) { job.skip('start', 'Left stopped'); job.skip('verify', 'Start the server to check it'); return; }
      job.start('start', 'Starting…');
      const verify = startAndVerify(server, { onLine: (l) => { if (/Loading Minecraft|Preparing|Starting minecraft|Loading \d+ mods/i.test(l.msg)) job.detail('verify', l.msg.slice(0, 140)); } });
      job.done('start', 'Service started');
      job.start('verify', 'Waiting for “Done”… (big packs take a few minutes on the first start)');
      const v = await verify;
      if (!v.ok) { job.data.result = { failure: { reason: v.reason, lines: v.lines.slice(-60), journal: v.journal }, uninstall: true }; fail('verify', v.reason); }
      job.done('verify', `Up and running in ${v.seconds}s`);
    });
    job.finish(true, { result: { installed: rec } });
  }

  async function addNeededLibraries(server, index, installed, rec, job) {
    const got = new Set(installed.map((f) => f.path));
    const skipped = (index.files || []).filter((f) => !got.has(f.path) && /^mods\/.+\.jar$/i.test(safeRelPath(f.path) || '') && (f.downloads || []).some((u) => /^https:\/\//.test(u)));
    const metas = (await ctx.services.mods.inventory(server, { identify: false, fresh: true })).filter((m) => m.enabled).map((m) => m.meta);
    const url = (f) => f.downloads.find((u) => /^https:\/\//.test(u));
    const need = await neededSkipped(metas, skipped, async (f) => {
      const res = await fetch(url(f), { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(120000) });
      if (!res.ok) return null;
      try { return await readModMeta(readZip(Buffer.from(await res.arrayBuffer()))); } catch { return null; }
    });
    for (const f of need) {
      const rel = safeRelPath(f.path);
      await hostDownload(server.host, url(f), server.resolve(rel), { sha512: f.hashes?.sha512, sha1: f.hashes?.sha1 });
      rec.files.push(rel); rec.mods++;
      job.log(`added ${path.posix.basename(rel)}: the pack marks it client-only, but a server mod needs ${f.id}`);
    }
    return need.length;
  }

  // Move the current world's folders to <name>.old-<time>. Returns [{ from, to }].
  async function moveWorld(server) {
    const level = server.props['level-name'] || 'world';
    const ts = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const moved = [];
    for (const from of [level, `${level}_nether`, `${level}_the_end`]) {
      if (!await server.host.exists(server.resolve(from))) continue;
      const to = `${from}.old-${ts}`;
      await server.host.sh(`mv -T -- ${q(server.resolve(from))} ${q(server.resolve(to))}`);
      moved.push({ from, to });
    }
    return moved;
  }

  async function uninstall(server, body) {
    const rec = db.getKv(server.id, 'modpacks:installed', null);
    if (!rec) throw new HttpError(404, 'no modpack is installed');
    if (server.busy) throw new HttpError(409, `busy: ${server.busy}`);
    const restoreVersion = body.restoreVersion !== false && rec.previous?.mc && (rec.previous.mc !== rec.mc || rec.previous.loaderVersion !== rec.loaderVersion) && rec.previous.loader === 'fabric';
    const job = new Job(server, {
      type: 'content-progress', kind: 'modpack-uninstall', title: `Uninstall ${withVer(rec.name || rec.title, rec.versionNumber)}`, meta: {},
      steps: [{ id: 'stop', label: 'Stop the server' }, { id: 'remove', label: "Remove the pack's files" }, { id: 'restore', label: 'Restore your previous mods and configs' },
        { id: 'version', label: 'Switch version back' }, { id: 'start', label: 'Start the server' }, { id: 'verify', label: 'Check it works' }],
    });
    jobs.set(server.id, job);
    db.audit(server.id, 'modpacks:uninstall', { pack: rec.name, version: rec.versionNumber });
    (async () => {
      const H = server.host; const R = (p) => server.resolve(p);
      const wasRunning = server.running;
      await server.exclusive(`Uninstalling ${rec.name || rec.title}`, async () => {
        job.start('stop'); await server.stopAndWait(); job.done('stop', wasRunning ? 'Stopped' : 'Was not running');
        job.start('remove');
        for (const f of rec.files || []) await H.run(`rm -f -- ${q(R(f))}`);
        for (const f of rec.overrides || []) await H.run(`rm -f -- ${q(R(f))}`);
        job.done('remove', `${(rec.files || []).length} downloaded files and ${(rec.overrides || []).length} override files removed`);
        job.start('restore');
        const before = R(`${rec.stash}/overrides-before.tar`);
        if (await H.exists(before)) await H.sh(`cd -- ${q(server.dir)} && tar -xf ${q(before)} --no-same-owner`);
        const mods = (await hostList(H, R(`${rec.stash}/mods`))).filter((f) => /\.jar(\.disabled)?$/i.test(f.name));
        await H.sh(`mkdir -p -- ${q(R('mods'))}`);
        for (const m of mods) await H.sh(`mv -f -- ${q(R(`${rec.stash}/mods/${m.name}`))} ${q(R('mods/' + m.name))}`);
        await H.run(`rm -rf -- ${q(R(rec.stash))}`);
        ctx.services.mods?.invalidate(server);
        job.done('restore', `${mods.length} mod${mods.length === 1 ? '' : 's'} back in mods/`);
        if (restoreVersion) {
          job.start('version', `Minecraft ${rec.previous.mc}, Fabric ${rec.previous.loaderVersion}`);
          const r = await ctx.services.versions.installJar(server, { mc: rec.previous.mc, loader: 'fabric', loaderVersion: rec.previous.loaderVersion }, job);
          if (rec.worldAside?.moved?.length && await H.exists(R(rec.worldAside.moved[0].to))) {
            for (const m of await moveWorld(server)) job.log(`kept the pack's world: ${m.to}`);
            for (const m of rec.worldAside.moved) if (await H.exists(R(m.to))) { await H.sh(`mv -T -- ${q(R(m.to))} ${q(R(m.from))}`); job.log(`put your world back: ${m.from}`); }
          }
          job.done('version', `Back on Minecraft ${rec.previous.mc} with Fabric ${r.loaderVersion}`);
        } else job.skip('version', 'Version stays as it is');
        db.setKv(server.id, 'modpacks:installed', null);
        if (body.start === false) { job.skip('start'); job.skip('verify'); return; }
        job.start('start');
        const verify = startAndVerify(server);
        job.done('start', 'Service started'); job.start('verify', 'Waiting for “Done”…');
        const v = await verify;
        if (!v.ok) { job.data.result = { failure: { reason: v.reason, lines: v.lines.slice(-60), journal: v.journal } }; job.fail('verify', v.reason); throw new Error(v.reason); }
        job.done('verify', `Up and running in ${v.seconds}s`);
      });
      ctx.services.versions?.forget(server);
      job.finish(true);
    })().catch((e) => { ctx.services.versions?.forget(server); job.finish(false, { error: e.message, result: job.data.result }); });
    return job.toJSON();
  }

  // ---------- export for friends ----------
  const defaultName = (server) => { const t = db.getKv(server.id, 'modpacks:installed', null)?.title; return t ? `${t} · ${server.name}` : `${server.name} pack`; };
  const exportSettings = (server) => ({ name: defaultName(server), version: '', summary: '', extras: [], share: null, ...db.getKv(server.id, 'modpacks:export', {}) });

  async function exportPreview(server) {
    const set = exportSettings(server);
    const cur = await ctx.services.versions.current(server);
    const inv = (await ctx.services.mods.inventory(server)).filter((m) => m.enabled);
    const versions = await modrinth.versionFiles(inv.filter((m) => m.modrinth).map((m) => m.sha1)).catch(() => ({}));
    const mods = inv.map((m) => {
      const base = { file: m.file, title: m.modrinth?.title || m.meta?.name || m.file, slug: m.modrinth?.slug || null, url: m.modrinth?.url || m.meta?.homepage || null, icon: m.iconUrl, clientSide: m.modrinth?.clientSide || null, serverSide: m.modrinth?.serverSide || null, version: m.modrinth?.versionNumber || m.meta?.version || null };
      if (m.meta?.environment === 'server' || m.modrinth?.clientSide === 'unsupported') return { ...base, include: false, reason: 'server-only: players don\'t need it' };
      if (!m.modrinth) return { ...base, include: false, manual: true, reason: m.meta?.environment === 'client' ? 'client mod not on Modrinth: share the file by hand' : 'not on Modrinth: players who need it install it by hand' };
      const v = versions[m.sha1];
      const f = v?.files?.find((x) => x.hashes?.sha1 === m.sha1);
      if (!f) return { ...base, include: false, manual: true, reason: "couldn't look up the download on Modrinth" };
      return { ...base, include: true, required: m.modrinth.clientSide === 'required', entry: { path: `mods/${f.filename}`, hashes: { sha1: f.hashes.sha1, sha512: f.hashes.sha512 }, env: { client: m.modrinth.clientSide === 'required' ? 'required' : 'optional', server: m.modrinth.serverSide === 'unsupported' ? 'unsupported' : m.modrinth.serverSide === 'required' ? 'required' : 'optional' }, downloads: [f.url], fileSize: f.size } };
    });
    const t = { mc: cur.mc, loader: cur.loader };
    const extras = await pool(set.extras, 4, async (x) => {
      const v = await ctx.services.mods.pickVersion(x.id, t, { loose: true }).catch(() => null);
      const f = v && (v.files.find((y) => y.primary) || v.files[0]);
      if (!f) return { ...x, include: false, reason: `no build for ${cur.mc} yet` };
      return { ...x, include: true, version: v.version_number, entry: { path: `mods/${f.filename}`, hashes: { sha1: f.hashes.sha1, sha512: f.hashes.sha512 }, env: { client: 'required', server: 'unsupported' }, downloads: [f.url], fileSize: f.size } };
    });
    // drop extras that duplicate a server mod
    const paths = new Set(mods.filter((m) => m.include).map((m) => m.entry.path));
    for (const x of extras) if (x.include && paths.has(x.entry.path)) { x.include = false; x.reason = 'already part of the server mods'; }
    const version = set.version || new Date().toISOString().slice(0, 10).replace(/-/g, '.');
    const files = [...mods, ...extras].filter((m) => m.include).map((m) => m.entry);
    const index = { formatVersion: 1, game: 'minecraft', versionId: version, name: set.name, summary: set.summary || undefined, files, dependencies: { minecraft: cur.mc, ...(cur.loader === 'fabric' ? { 'fabric-loader': cur.loaderVersion } : cur.loader === 'quilt' ? { 'quilt-loader': cur.loaderVersion } : {}) } };
    const strip = (m) => { const { entry, ...rest } = m; return { ...rest, size: entry?.fileSize ?? null }; };
    return { settings: { ...set, share: set.share ? { enabled: !!set.share.enabled, token: set.share.token } : null }, target: { mc: cur.mc, loader: cur.loader, loaderVersion: cur.loaderVersion }, version, mods: mods.map(strip), extras: extras.map(strip), index, fileName: `${slugify(set.name)}-${version}.mrpack` };
  }
  const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'pack';
  async function exportFile(server) {
    const p = await exportPreview(server);
    if (!p.index.files.length) throw new HttpError(409, 'nothing to export: none of the mods are needed on players\' computers');
    return { name: p.fileName, buf: writeZip([{ name: 'modrinth.index.json', data: JSON.stringify(p.index, null, 2) }]) };
  }

  // ---------- routes ----------
  const S = (params) => ctx.server(params);
  app.get('/api/servers/:sid/modpacks', async ({ params }) => {
    const s = S(params);
    const cur = await ctx.services.versions.current(s);
    return { installed: db.getKv(s.id, 'modpacks:installed', null), job: jobs.get(s.id)?.toJSON() || null, target: { mc: cur.mc, loader: cur.loader, loaderVersion: cur.loaderVersion } };
  });

  // Modrinth search for packs: Fabric + server-capable by default (?all=1 shows every loader)
  app.get('/api/servers/:sid/modpacks/search', async ({ query }) => {
    const facets = [['project_type:modpack']];
    if (query.all !== '1') facets.push(['categories:fabric']);
    if (query.side !== 'any') facets.push(['server_side!=unsupported']);
    if (query.mc) facets.push([`versions:${query.mc}`]);
    for (const c of String(query.category || '').split(',').filter(Boolean)) facets.push([`categories:${c}`]);
    const r = await modrinth.search({ query: query.q || '', facets, index: ['relevance', 'downloads', 'follows', 'newest', 'updated'].includes(query.sort) ? query.sort : 'relevance', offset: Number(query.offset) || 0, limit: 20 });
    return {
      total: r.total_hits, offset: r.offset, nextOffset: r.offset + r.hits.length,
      hits: r.hits.filter((h) => query.side === 'any' || h.server_side !== 'unsupported').map((h) => ({ id: h.project_id, slug: h.slug, title: h.title, description: h.description, icon: h.icon_url, author: h.author, downloads: h.downloads, follows: h.follows, categories: h.display_categories || [],
        loaders: (h.categories || []).filter((c) => ['fabric', 'quilt', 'forge', 'neoforge'].includes(c)), versions: relVersions(h.versions).slice(-3), latestMc: relVersions(h.versions).at(-1) || null, updated: h.date_modified, serverSide: h.server_side, clientSide: h.client_side, gallery: h.featured_gallery || h.gallery?.[0] || null, color: h.color })),
    };
  });

  app.get('/api/servers/:sid/modpacks/project/:id', async ({ params }) => {
    const p = await modrinth.project(params.id);
    const versions = await modrinth.projectVersions(p.id, { include_changelog: false }).catch(() => []);
    return {
      project: { id: p.id, slug: p.slug, title: p.title, description: p.description, body: p.body, icon: p.icon_url, downloads: p.downloads, followers: p.followers, categories: p.categories, loaders: p.loaders, clientSide: p.client_side, serverSide: p.server_side, updated: p.updated, license: p.license,
        gallery: (p.gallery || []).sort((a, b) => (b.featured - a.featured) || (a.ordering - b.ordering)).map((g) => ({ url: g.url, raw: g.raw_url, title: g.title })), url: `https://modrinth.com/modpack/${p.slug}` },
      versions: versions.slice(0, 60).map((v) => ({ id: v.id, number: v.version_number, name: v.name, type: v.version_type, date: v.date_published, gameVersions: v.game_versions, loaders: v.loaders, installable: v.loaders.includes('fabric') || !v.loaders.length, size: (v.files.find((f) => f.primary) || v.files[0])?.size })),
    };
  });

  app.post('/api/servers/:sid/modpacks/plan', async ({ params, body }) => plan(S(params), body.source || body));
  app.post('/api/servers/:sid/modpacks/upload', async ({ req }) => {
    const buf = await readBody(req, 1024 * 1024 * 1024);
    try { readZip(buf); } catch { throw new HttpError(400, "that file isn't a .mrpack (zip)"); }
    const sha1 = storePack(buf);
    readPack(sha1);
    return { upload: sha1 };
  }, { raw: true });
  app.post('/api/servers/:sid/modpacks/install', ({ params, body }) => withLock(S(params), () => install(S(params), body)));
  app.post('/api/servers/:sid/modpacks/uninstall', ({ params, body }) => withLock(S(params), () => uninstall(S(params), body)));
  app.get('/api/servers/:sid/modpacks/job', ({ params }) => jobs.get(S(params).id)?.toJSON() || null);

  app.get('/api/servers/:sid/modpacks/export', async ({ params }) => { const p = await exportPreview(S(params)); delete p.index; return p; });
  app.put('/api/servers/:sid/modpacks/export', ({ params, body }) => {
    const s = S(params); const cur = exportSettings(s);
    // Store only what was set by hand, so the default name keeps following the installed pack.
    const next = { extras: [], share: null, ...db.getKv(s.id, 'modpacks:export', {}) };
    if (typeof body.name === 'string') { const n = body.name.trim().slice(0, 80); if (n && n !== defaultName(s)) next.name = n; else delete next.name; }
    if (typeof body.version === 'string') next.version = body.version.trim().slice(0, 40);
    if (typeof body.summary === 'string') next.summary = body.summary.trim().slice(0, 300);
    if (Array.isArray(body.extras)) next.extras = body.extras.slice(0, 100).map((x) => ({ id: String(x.id), slug: String(x.slug || x.id), title: String(x.title || x.slug || x.id), icon: x.icon ? String(x.icon) : null }));
    if (typeof body.share === 'boolean') next.share = { enabled: body.share, token: cur.share?.token || crypto.randomBytes(18).toString('base64url') };
    if (body.rotateShare) next.share = { enabled: true, token: crypto.randomBytes(18).toString('base64url') };
    db.setKv(s.id, 'modpacks:export', next);
    db.audit(s.id, 'modpacks:export-settings', { name: next.name || defaultName(s), extras: next.extras.length, share: next.share?.enabled || false });
    return { ok: true };
  });
  app.get('/api/servers/:sid/modpacks/export.mrpack', async ({ params, res }) => {
    const f = await exportFile(S(params));
    res.writeHead(200, { 'Content-Type': 'application/x-modrinth-modpack+zip', 'Content-Disposition': `attachment; filename="${f.name}"`, 'Content-Length': f.buf.length });
    res.end(f.buf);
  });
  // Public share link for friends (only when the owner turned it on); the token is the secret.
  app.get('/api/share/:sid/:token/pack.mrpack', async ({ params, res }) => {
    const s = S(params);
    const set = exportSettings(s);
    const a = Buffer.from(String(set.share?.token || '')), b = Buffer.from(String(params.token));
    if (!set.share?.enabled || a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new HttpError(404, 'not found');
    const f = await exportFile(s);
    res.writeHead(200, { 'Content-Type': 'application/x-modrinth-modpack+zip', 'Content-Disposition': `attachment; filename="${f.name}"`, 'Content-Length': f.buf.length });
    res.end(f.buf);
  }, { public: true });
}
