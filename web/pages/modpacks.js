// Modpacks: the installed pack (update/uninstall), Modrinth pack browser, .mrpack upload with a plan preview and live
// install progress, and "Share with friends" (client .mrpack export + extras + mod list).
//   /:sid/modpacks?tab=browse|upload|share
import { h, clear, icon, btn, iconBtn, badge, callout, confirm, modal, drawer, empty, skeleton, toast, bytes, ago, dateTime, num, debounce, useCss, copy, switchEl } from '/js/ui.js';
import { contentCss, modIcon, markdown, jobView, sentinel, compact, loaderName, typeBadge } from './_content.js';

const withVer = (name, v) => (!v || String(name).includes(v) ? String(name) : `${name} ${v}`);

export default {
  async mount(el, ctx) {
    contentCss(); useCss('/css/pages/modpacks.css');
    el.classList.add('pg-content', 'pg-modpacks');
    let alive = true; let data = null;
    const installedEl = h('div');
    const jobCard = h('div.card.hidden', h('div.card-head', icon('activity'), h('h2', 'Progress')), h('div.body'));
    let dismissed = null;
    const jv = jobView({ onUninstall: () => uninstall(), onClose: () => { jobCard.classList.add('hidden'); dismissed = data?.job?.id; } });
    jobCard.querySelector('.body').append(jv);
    const tabsBar = h('div.tabs.cx-tabs');
    const body = h('div');
    el.append(h('div.col.cx-mp', installedEl, jobCard, h('div', tabsBar, body)));
    clear(installedEl, h('div.card.card-pad', skeleton(3, 18)));

    let tab = ['browse', 'upload', 'share'].includes(ctx.query.get('tab')) ? ctx.query.get('tab') : 'browse';
    let cleanupTab = null;
    const showTab = (t) => {
      tab = t; cleanupTab?.(); cleanupTab = null;
      history.replaceState(null, '', `/${ctx.sid}/modpacks${t === 'browse' ? '' : `?tab=${t}`}`);
      clear(tabsBar,
        [['browse', 'search', 'Find a pack'], ['upload', 'upload', 'Upload .mrpack'], ['share', 'users', 'Share with friends']].map(([id, ic, label]) => h(`button${id === tab ? '.on' : ''}`, { type: 'button', onclick: () => showTab(id) }, icon(ic), label)),
        h('span.grow'), data?.target ? h('div.cx-tabs-side.small.muted', icon('tag'), ` ${loaderName(data.target.loader)} ${data.target.loaderVersion || ''} · Minecraft ${data.target.mc || '?'}`) : null);
      cleanupTab = { browse: browseTab, upload: uploadTab, share: shareTab }[t]();
    };
    ctx.onRoute((sub, query) => { const t = query.get('tab'); if (t && t !== tab) showTab(t); });

    async function load() {
      data = await ctx.api.get('/modpacks');
      if (!alive) return;
      renderInstalled(); renderJob(data.job);
    }

    // ---------- installed pack ----------
    async function renderInstalled() {
      const p = data.installed;
      if (!p) {
        clear(installedEl, h('div.card.cx-mp-none',
          h('div.cx-mp-none-ic', icon('layers')),
          h('div.grow', h('h2', 'No modpack installed'), h('p.muted', 'A modpack is a ready-made set of mods and settings. Installing one sets your current mods aside (you can bring them back), switches Minecraft and Fabric to what the pack needs, and makes a backup first.')),
          btn('Upload .mrpack', { icon: 'upload', onclick: () => showTab('upload') })));
        return;
      }
      const upEl = h('span');
      clear(installedEl, h('div.card.cx-mp-cur',
        modIcon(p.icon, p.title || p.name, 'xl'),
        h('div.grow',
          h('div.cx-kicker', icon('layers'), 'Installed pack'),
          h('h2.cx-hero-title', p.title || p.name, ' ', h('span.cx-ver', p.versionNumber)),
          h('div.cx-hero-meta', h('span', icon('box'), `Minecraft ${p.mc}`), p.loaderVersion ? h('span', icon('layers'), `Fabric ${p.loaderVersion}`) : null, h('span', icon('package'), `${p.mods} server mods`),
            h('span', { 'data-tip': dateTime(p.installedAt) }, icon('clock'), `installed ${ago(p.installedAt)}`), p.source === 'upload' ? h('span', icon('upload'), 'from a file') : null),
          p.partial ? callout('warn', 'alert', 'Not fully installed', ' Some files failed to download last time. Install it again or uninstall it to get your old mods back.') : null,
          upEl),
        h('div.cx-hero-actions',
          p.slug ? h('a.btn', { href: `https://modrinth.com/modpack/${p.slug}`, target: '_blank', rel: 'noopener' }, icon('external'), 'Modrinth') : null,
          btn('Uninstall', { icon: 'trash', kind: 'danger', onclick: () => uninstall() }))));
      if (p.projectId) {
        try {
          const d = await ctx.api.get(`/modpacks/project/${p.projectId}`);
          const newest = d.versions.find((v) => v.installable);
          if (newest && newest.id !== p.versionId && alive) {
            const idx = d.versions.findIndex((v) => v.id === p.versionId);
            const newerIdx = d.versions.findIndex((v) => v.id === newest.id);
            if (idx < 0 || newerIdx < idx) clear(upEl, h('div.cx-v-up', icon('sparkles'), h('div.grow', h('div.strong', `${newest.number} is out`), h('div.small.muted', `For Minecraft ${newest.gameVersions.at(-1)} · released ${ago(newest.date)}`)), btn('Review update', { kind: 'primary', size: 'sm', onclick: () => planFlow({ versionId: newest.id }) })));
          }
        } catch { /* offline: no update hint */ }
      }
    }

    async function uninstall() {
      const p = data.installed;
      if (!p) return;
      const restoreCb = h('input', { type: 'checkbox', checked: true });
      const differs = p.previous?.mc && (p.previous.mc !== p.mc || p.previous.loaderVersion !== p.loaderVersion);
      const ok = await confirm({
        title: `Uninstall ${p.title || p.name}?`, confirm: 'Uninstall', danger: true,
        message: h('div', h('p', 'The server stops, the pack’s mods and override files are removed, and the mods and configs you had before go back in place. Worlds are not touched.'),
          differs ? h('label.cx-check', restoreCb, h('div', h('div', `Switch back to Minecraft ${p.previous.mc} with Fabric ${p.previous.loaderVersion}`), h('div.small.dim', p.previous.mc !== p.mc ? `The world has run on ${p.mc} since; going back to an older version can damage it. Untick to stay on ${p.mc}.` : 'What the server ran before the pack.'))) : null),
      });
      if (!ok) return;
      try { const job = await ctx.api.post('/modpacks/uninstall', { restoreVersion: differs ? restoreCb.checked : false }); dismissed = null; renderJob(job); jobCard.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
      catch (e) { toast.error(e.message); }
    }

    function renderJob(job) {
      if (!job || job.id === dismissed) { jobCard.classList.add('hidden'); return; }
      jobCard.classList.remove('hidden'); jv.update(job);
    }
    ctx.on('content-progress', (job) => {
      if (!job?.kind?.startsWith('modpack')) return;
      if (data) data.job = job;
      renderJob(job);
      if (job.state !== 'running') {
        load().catch(() => {});
        if (job.state === 'done') toast.ok(job.kind === 'modpack' ? 'Modpack installed' : 'Modpack removed', { sub: job.title });
        else toast.error(job.kind === 'modpack' ? 'Modpack install failed' : 'Uninstall failed', { sub: job.error || '' });
      }
    });

    // ---------- plan + install ----------
    async function planFlow(source) {
      const loading = modal({ title: 'Reading the pack…', icon: 'layers', body: h('div.row', h('span.spinner'), h('span.muted', 'Downloading the pack index and checking every file…')) });
      let pl;
      try { pl = await ctx.api.post('/modpacks/plan', { source }); } catch (e) { loading.close(); toast.error(e.message); return; }
      loading.close();
      const c = pl.counts;
      const backupCb = h('input', { type: 'checkbox', checked: true });
      const startCb = h('input', { type: 'checkbox', checked: true });
      const confirmInput = pl.downgrade ? h('input.input.mono', { placeholder: pl.target.mc, autocomplete: 'off' }) : null;
      const step = (ic, title, sub, cls = '') => h(`li${cls}`, h('span.cx-plan-ic', icon(ic)), h('div', h('div.strong', title), sub ? h('div.small.muted', sub) : null));
      const lead = h('div.cx-dep.lead', { tabindex: -1 }, modIcon(pl.project?.icon, pl.pack.name, 'lg'), h('div.grow', h('div.strong', pl.pack.name), h('div.small.muted', `Version ${pl.pack.versionNumber} · ${pl.pack.loader === 'vanilla' ? 'Vanilla' : `${loaderName(pl.pack.loader)} ${pl.pack.loaderVersion}`} · Minecraft ${pl.pack.mc}`)));
      lead.setAttribute('autofocus', ''); // the modal focuses this instead of the first checkbox, so it opens scrolled to the top
      const nothing = pl.installable && c.serverMods === 0;
      const body = h('div.col.cx-plan',
        lead,
        pl.pack.summary ? h('p.small.muted', { style: { margin: 0 } }, pl.pack.summary) : null,
        !pl.installable ? callout('danger', 'alert', 'Can’t install this pack here', ` ${pl.reason}`) : null,
        nothing ? callout('warn', 'alert', 'Nothing for the server', ' Every mod in this pack is client-only: it’s meant for players, not servers. Share it with your friends instead, or pick a server pack.') : null,
        pl.downgrade && !nothing ? callout('danger', 'alert', `This pack uses an older Minecraft (${pl.target.mc})`, ` Your world was last played on ${pl.current.mc}. Worlds don’t open on an older version, so yours is set aside and the pack starts a new one. Uninstalling the pack brings yours back.`) : null,
        pl.installable && !nothing ? h('div', h('div.cx-sec', 'What happens'), h('ol.cx-plan-steps',
          step('archive', 'Back up the world, mods and config', null),
          step('stop', ctx.status?.service?.state === 'active' ? `Stop the server${ctx.status.players?.length ? ` (${ctx.status.players.length} online get kicked)` : ''}` : 'The server is stopped', null),
          pl.versionChange ? step('tag', `Switch to Minecraft ${pl.target.mc} with Fabric ${pl.target.loaderVersion}`, `Now: Minecraft ${pl.current.mc}${pl.current.loaderVersion ? `, Fabric ${pl.current.loaderVersion}` : ''}`) : step('check', `Stay on Minecraft ${pl.current.mc}${pl.current.loaderVersion ? ` with Fabric ${pl.current.loaderVersion}` : ''}`, 'Already what the pack needs'),
          pl.replaces ? step('restart', `Replace ${withVer(pl.replaces.title, pl.replaces.versionNumber)}`, 'Its files are removed; the mods you had before it stay set aside') : step('folder', c.currentMods ? `Set your ${c.currentMods} current mod${c.currentMods === 1 ? '' : 's'} aside` : 'No current mods to set aside', c.currentMods ? 'Uninstalling the pack brings them back' : null),
          step('download', `Download ${c.serverFiles} files (${bytes(c.downloadSize)})`, `${c.serverMods} mods${c.clientSkipped ? ` · ${c.clientSkipped} client-only files skipped` : ''} · every file is hash-checked`),
          c.overrides ? step('fileText', `Apply ${c.overrides} config and override files`, c.overridesSkipped ? `${c.overridesSkipped} client-only files (resource packs, shaders, options) skipped` : null) : null,
          step('play', 'Start the server and check it comes up', null))) : null,
        pl.installable && pl.mods.length ? h('details.cx-log', h('summary', `Server mods (${pl.mods.length})`), h('pre', pl.mods.map((m) => `${m.name}${m.optional ? '  (optional)' : ''}`).join('\n'))) : null,
        pl.clientOnlyFiles.length ? h('details.cx-log', h('summary', `Skipped: client-only (${pl.clientOnlyFiles.length})`), h('pre', pl.clientOnlyFiles.join('\n'))) : null,
        pl.installable && !nothing ? h('div.cx-v-opts',
          h('label.cx-check', backupCb, h('div', h('div', 'Back up first'), h('div.small.dim', 'Strongly recommended.'))),
          h('label.cx-check', startCb, h('div', h('div', 'Start the server afterwards'), h('div.small.dim', 'And check it comes up.')))) : null,
        confirmInput && !nothing ? h('div.field', h('label', 'Type ', h('code', pl.target.mc), ' to confirm'), confirmInput) : null);
      const installBtn = btn('Install pack', { kind: pl.downgrade ? 'danger solid' : 'primary', icon: 'download', disabled: !pl.installable || nothing || !!confirmInput });
      confirmInput?.addEventListener('input', () => { installBtn.disabled = nothing || confirmInput.value !== pl.target.mc; });
      const m = modal({ title: pl.replaces ? `Update to ${withVer(pl.pack.name, pl.pack.versionNumber)}` : `Install ${pl.pack.name}`, icon: 'layers', wide: true, body, foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close() }), installBtn] });
      installBtn.onclick = async () => {
        installBtn.classList.add('loading');
        try {
          const job = await ctx.api.post('/modpacks/install', { source: pl.source, backup: backupCb.checked, start: startCb.checked, confirm: confirmInput?.value });
          m.close(); dismissed = null; renderJob(job);
          jobCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch (e) { installBtn.classList.remove('loading'); toast.error(e.message); }
      };
    }

    // ---------- browse ----------
    function browseTab() {
      let aliveTab = true; let loading = false; let seq = 0;
      const st = { q: '', sort: 'relevance', offset: 0, total: null, mcOnly: false };
      const input = h('input.input', { type: 'search', placeholder: 'Search modpacks on Modrinth', autocomplete: 'off', 'aria-label': 'Search modpacks' });
      const sort = h('select.input.sm.cx-sort', { 'aria-label': 'Sort', onchange: () => { st.sort = sort.value; reset(); } }, [['relevance', 'Relevance'], ['downloads', 'Most downloads'], ['follows', 'Most followed'], ['updated', 'Recently updated'], ['newest', 'Newest']].map(([v, l]) => h('option', { value: v }, l)));
      const mcCb = h('input', { type: 'checkbox', onchange: () => { st.mcOnly = mcCb.checked; reset(); } });
      const grid = h('div.cx-grid'); const status = h('div.cx-status'); const note = h('div.small.muted.cx-note');
      const sent = sentinel(() => more());
      clear(body, h('div.col', { style: { gap: '14px' } },
        h('div.cx-toolbar', h('div.input-wrap.cx-search.big', icon('search'), input), sort),
        h('div.row.wrap.cx-note-row', note, h('span.grow'), h('label.cx-check.small', mcCb, `Only packs for Minecraft ${data?.target?.mc || 'this version'}`)),
        grid, status, sent.el));
      const card = (x) => h('div.cx-card', { tabindex: 0, role: 'link', onclick: () => packDrawer(x), onkeydown: (e) => { if (e.key === 'Enter') packDrawer(x); } },
        h('div.cx-card-top', modIcon(x.icon, x.title, 'lg'), h('div.grow', h('div.cx-card-title', x.title), h('div.small.muted.ellipsis', `by ${x.author}`))),
        h('div.cx-card-desc', x.description),
        h('div.cx-card-foot',
          h('span.cx-stat', { 'data-tip': `${num(x.downloads)} downloads` }, icon('download'), compact(x.downloads)),
          x.latestMc ? h('span.cx-stat', { 'data-tip': 'Newest Minecraft version it supports' }, icon('box'), x.latestMc) : null,
          h('span.grow'),
          x.serverSide === 'unsupported' ? badge('Client only', 'red') : x.serverSide === 'required' ? badge('Server pack', 'green') : null));
      async function fetchPage() {
        const my = ++seq;
        const p = new URLSearchParams({ q: st.q, sort: st.sort, offset: String(st.offset) });
        if (st.mcOnly && data?.target?.mc) p.set('mc', data.target.mc);
        const r = await ctx.api.get(`/modpacks/search?${p}`);
        if (my !== seq || !aliveTab) return null;
        st.total = r.total; st.offset = r.nextOffset;
        return r.hits;
      }
      const renderStatus = (n) => {
        clear(note, `Fabric packs that can run on a server${st.total != null ? ` · ${num(st.total)} found` : ''}`);
        if (!n) clear(status, empty('layers', 'No packs found', 'Try other words, or untick the version filter.'));
        else if (st.offset >= st.total) clear(status, h('div.small.dim.cx-end', 'That’s all.'));
        else clear(status);
      };
      let count = 0;
      async function reset() {
        st.offset = 0; st.total = null; loading = true; count = 0; clear(status);
        clear(grid, Array.from({ length: 6 }, () => h('div.cx-card.skel', skeleton(4, 14))));
        try { const hits = await fetchPage(); if (!hits) return; count = hits.length; clear(grid, hits.map(card)); loading = false; renderStatus(count); sent.recheck(); }
        catch (e) { loading = false; clear(grid); clear(status, callout('danger', 'alert', "Couldn't search Modrinth", ` ${e.message}`)); }
      }
      async function more() {
        if (loading || st.total == null || st.offset >= st.total) return;
        loading = true; clear(status, h('div.row.cx-loading', h('span.spinner'), 'Loading…'));
        try { const hits = await fetchPage(); if (hits) { count += hits.length; grid.append(...hits.map(card)); renderStatus(count); sent.recheck(); } }
        catch (e) { clear(status, callout('danger', 'alert', "Couldn't load more", ` ${e.message}`)); }
        finally { loading = false; }
      }
      input.addEventListener('input', debounce(() => { st.q = input.value.trim(); reset(); }, 300));
      reset();
      return () => { aliveTab = false; sent.disconnect(); };
    }

    async function packDrawer(x) {
      const bodyEl = h('div.col', skeleton(6));
      const d = drawer({ head: h('div.row.grow', modIcon(x.icon, x.title, 'lg'), h('div.grow', h('h2.ellipsis', x.title), h('div.small.muted', `by ${x.author} · ${compact(x.downloads)} downloads`))), body: bodyEl, wide: true });
      try {
        const r = await ctx.api.get(`/modpacks/project/${x.id}`);
        const p = r.project;
        const mc = data?.target?.mc;
        const rows = r.versions.map((v) => h(`tr${v.installable ? '' : '.cx-incompat'}`,
          h('td', h('div.strong', v.number, ' ', typeBadge(v.type)), h('div.small.dim.ellipsis', { style: { maxWidth: '260px' } }, v.name)),
          h('td.small', v.gameVersions.slice(-2).join(', '), v.gameVersions.includes(mc) ? h('span.ok', ' ✓') : null),
          h('td.small', v.loaders.map(loaderName).join(', ')),
          h('td.small.dim', ago(v.date)),
          h('td.actions', v.installable ? btn(data?.installed?.versionId === v.id ? 'Reinstall' : 'Install', { size: 'sm', kind: v === r.versions.find((y) => y.installable) ? 'primary' : '', icon: 'download', onclick: () => { d.close(); planFlow({ versionId: v.id }); } }) : h('span.small.dim', { 'data-tip': 'spawnpoint installs Fabric packs only' }, 'Not Fabric'))));
        clear(bodyEl,
          h('p.cx-lead', p.description),
          h('div.row.wrap', p.serverSide === 'unsupported' ? badge('Made for players (client only)', 'red') : badge(`Server: ${p.serverSide}`, 'green'), (p.loaders || []).map((l) => badge(loaderName(l))), p.license?.id ? badge(p.license.id.replace(/^LicenseRef-/, '')) : null),
          p.serverSide === 'unsupported' ? callout('warn', 'alert', 'This pack is meant for players', ' Its mods are mostly client-side. spawnpoint skips client-only files, so the server may end up with few or none.') : null,
          h('div.cx-sec', 'Versions'),
          r.versions.length ? h('div.cx-table-wrap', h('table.table', h('thead', h('tr', h('th', 'Version'), h('th', 'Minecraft'), h('th', 'Loader'), h('th', 'Released'), h('th', ''))), h('tbody', rows))) : empty('list', 'No versions', null),
          p.gallery?.length ? [h('div.cx-sec', 'Gallery'), h('div.cx-gallery.sm', p.gallery.slice(0, 6).map((g) => h('a', { href: g.raw || g.url, target: '_blank', rel: 'noopener noreferrer' }, h('img', { src: g.url, alt: g.title || '', loading: 'lazy', referrerpolicy: 'no-referrer' }))))] : null,
          h('div.cx-sec', 'About'),
          markdown(p.body || ''),
          h('a.btn', { href: p.url, target: '_blank', rel: 'noopener', style: { alignSelf: 'flex-start' } }, icon('external'), 'Open on Modrinth'));
      } catch (e) { clear(bodyEl, empty('alert', "Couldn't load this pack", e.message)); }
    }

    // ---------- upload ----------
    function uploadTab() {
      const fileInput = h('input', { type: 'file', accept: '.mrpack,.zip', hidden: true, onchange: () => { if (fileInput.files[0]) send(fileInput.files[0]); fileInput.value = ''; } });
      const bar = h('div.meter.hidden', h('i', { style: { width: '0%' } }));
      const zone = h('div.cx-mp-drop', { tabindex: 0, role: 'button', onclick: () => fileInput.click(), onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } } },
        icon('upload'), h('div.strong', 'Drop a .mrpack here or click to choose one'),
        h('div.small.muted', 'Modrinth modpack files (.mrpack), for example exported from the Modrinth App or Prism Launcher. Fabric packs only.'), bar, fileInput);
      zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('on'); });
      zone.addEventListener('dragleave', () => zone.classList.remove('on'));
      zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('on'); const f = e.dataTransfer.files[0]; if (f) send(f); });
      async function send(f) {
        if (!/\.(mrpack|zip)$/i.test(f.name)) { toast.error(`${f.name} isn't a .mrpack`, { sub: /\.jar$/i.test(f.name) ? 'Mod jars go on the Mods page.' : 'CurseForge packs aren’t supported; look for the pack on Modrinth.' }); return; }
        bar.classList.remove('hidden'); zone.classList.add('busy');
        try {
          const r = await ctx.api.upload('/modpacks/upload', f, { onProgress: (x) => { bar.firstChild.style.width = `${Math.round(x * 100)}%`; } });
          await planFlow({ upload: r.upload });
        } catch (e) { toast.error(e.message); }
        finally { bar.classList.add('hidden'); bar.firstChild.style.width = '0%'; zone.classList.remove('busy'); }
      }
      clear(body, h('div.col', { style: { gap: '14px' } }, zone,
        callout('info', 'info', 'Before you install', ' You get a preview first: which Minecraft and Fabric version it needs, how many mods go on the server, and which client-only files are skipped. Nothing changes until you confirm.')));
      return null;
    }

    // ---------- share with friends ----------
    function shareTab() {
      let aliveTab = true; let exp = null;
      clear(body, h('div.card.card-pad', skeleton(6)));
      const save = async (patch) => { await ctx.api.put('/modpacks/export', patch); await refresh(); };
      async function refresh() {
        try { exp = await ctx.api.get('/modpacks/export'); } catch (e) { clear(body, empty('alert', "Couldn't build the pack", e.message)); return; }
        if (aliveTab) render();
      }
      function render() {
        const inc = exp.mods.filter((m) => m.include);
        const extras = exp.extras;
        const exc = exp.mods.filter((m) => !m.include);
        const total = inc.length + extras.filter((x) => x.include).length;
        const size = [...inc, ...extras.filter((x) => x.include)].reduce((a, m) => a + (m.size || 0), 0);
        const name = h('input.input', { value: exp.settings.name, maxlength: 80, onchange: () => save({ name: name.value }).then(() => toast.ok('Saved')) });
        const ver = h('input.input.mono', { value: exp.settings.version || '', placeholder: exp.version, maxlength: 40, onchange: () => save({ version: ver.value }).then(() => toast.ok('Saved')) });
        const summary = h('input.input', { value: exp.settings.summary || '', placeholder: 'What friends see in their launcher', maxlength: 300, onchange: () => save({ summary: summary.value }).then(() => toast.ok('Saved')) });
        const shareOn = !!exp.settings.share?.enabled;
        const shareUrl = shareOn ? `${location.origin}/api/share/${encodeURIComponent(ctx.sid)}/${exp.settings.share.token}/pack.mrpack` : null;
        const modRow = (m, right) => h('div.cx-dep', modIcon(m.icon, m.title, 'sm'), h('div.grow', h('div.strong.ellipsis', m.url ? h('a', { href: m.url, target: '_blank', rel: 'noopener noreferrer' }, m.title) : m.title, m.version ? h('span.cx-ver', ` ${m.version}`) : null), h('div.small.muted.ellipsis', m.reason || (m.required ? 'Players need it to join' : 'Optional for players: not needed to join'))), right);
        const listText = () => [`${exp.settings.name} (Minecraft ${exp.target.mc}, ${loaderName(exp.target.loader)} ${exp.target.loaderVersion})`, '', ...inc.map((m) => `- ${m.title}${m.required ? '' : ' (optional)'}: ${m.url || ''}`), ...extras.filter((x) => x.include).map((x) => `- ${x.title} (extra): https://modrinth.com/mod/${x.slug}`)].join('\n');
        clear(body, h('div.cx-share',
          h('div.col', { style: { gap: '16px' } },
            h('div.card',
              h('div.card-head', icon('gift'), h('div', h('h2', 'Client pack for friends'), h('div.sub', 'One file friends import to get every mod they need to join, ready to play.'))),
              h('div.body.col',
                h('div.cx-share-form', h('div.field', h('label', 'Pack name'), name), h('div.field', h('label', 'Version'), ver, h('div.hint', 'Leave empty to use today’s date.')), h('div.field.cx-span', h('label', 'Description'), summary)),
                h('div.cx-share-stats', h('div', h('b', String(total)), ' mods'), h('div', h('b', bytes(size)), ' download'), h('div', 'Minecraft ', h('b', exp.target.mc)), h('div', loaderName(exp.target.loader), ' ', h('b', exp.target.loaderVersion || ''))),
                h('div.row.wrap',
                  h('a.btn.primary', { href: `/api/servers/${encodeURIComponent(ctx.sid)}/modpacks/export.mrpack`, download: exp.fileName, onclick: (e) => { if (!total) { e.preventDefault(); toast.error('Nothing to export yet'); } } }, icon('download'), `Download ${exp.fileName}`),
                  btn('Copy mod list', { icon: 'copy', onclick: () => copy(listText(), 'Mod list copied') })),
                h('div.cx-share-link',
                  h('div.row', switchEl(shareOn, (on) => save({ share: on }).then(() => toast.ok(on ? 'Share link on' : 'Share link off'))), h('div.grow', h('div.strong', 'Share link'), h('div.small.muted', 'Anyone with the link can download the pack without logging in. Only works if friends can reach this dashboard.'))),
                  shareOn ? h('div.row', h('input.input.mono.sm', { value: shareUrl, readonly: true, onfocus: (e) => e.target.select() }), iconBtn('copy', 'Copy link', () => copy(shareUrl, 'Link copied')), iconBtn('refresh', 'New link (the old one stops working)', () => save({ rotateShare: true }).then(() => toast.ok('New link made')))) : null))),
            h('div.card',
              h('div.card-head', icon('package'), h('div', h('h2', `In the pack (${inc.length})`), h('div.sub', 'Server mods players need or can use. Server-only mods are left out.'))),
              h('div.body.col', inc.length ? h('div.cx-deps', inc.map((m) => modRow(m, m.required ? badge('Required', 'blue') : badge('Optional')))) : h('div.small.muted', 'None of the server’s mods are needed on players’ computers.'))),
            h('div.card',
              h('div.card-head', icon('sparkles'), h('div', h('h2', `Extras for players (${extras.length})`), h('div.sub', 'Client-side mods to bundle, like Sodium for more FPS or a minimap.'))),
              h('div.body.col',
                extras.length ? h('div.cx-deps', extras.map((x) => modRow({ ...x, url: `https://modrinth.com/mod/${x.slug}`, reason: x.include ? 'Added by you' : x.reason }, iconBtn('x', 'Remove from the pack', () => save({ extras: exp.settings.extras.filter((y) => y.id !== x.id) }))))) : null,
                extrasPicker(exp.settings.extras, (list) => save({ extras: list })))),
            exc.length ? h('div.card',
              h('div.card-head', icon('eyeOff'), h('div', h('h2', `Not in the pack (${exc.length})`), h('div.sub', 'Players don’t need these, or they can’t be bundled automatically.'))),
              h('div.body', h('div.cx-deps', exc.map((m) => modRow(m, m.manual ? badge('By hand', 'gold') : badge('Server only', 'green')))))) : null),
          h('div.card.cx-howto',
            h('div.card-head', icon('info'), h('h2', 'How friends install it')),
            h('div.body.col',
              h('div', h('div.strong', 'Modrinth App'), h('ol.cx-plain', h('li', 'Download the .mrpack'), h('li', 'Click + (Create instance), then “Import from file”'), h('li', 'Pick the file and press Play'))),
              h('div', h('div.strong', 'Prism Launcher'), h('ol.cx-plain', h('li', 'Add Instance → Import'), h('li', 'Choose the .mrpack'), h('li', 'OK, then Launch'))),
              h('div', h('div.strong', 'By hand'), h('p.small.muted', { style: { margin: '4px 0 0' } }, `Install Fabric ${exp.target.loaderVersion} for Minecraft ${exp.target.mc}, then put each mod from the list into the mods folder. “Copy mod list” gives you links to all of them.`)),
              callout('info', 'info', null, ' When you add or update server mods, download the pack again and send the new file: the version number tells friends it’s newer.')))));
      }
      function extrasPicker(current, onChange) {
        const results = h('div.cx-deps.hidden');
        const input = h('input.input', { type: 'search', placeholder: 'Search client mods to add (e.g. Sodium)', autocomplete: 'off' });
        let seqp = 0;
        input.addEventListener('input', debounce(async () => {
          const qv = input.value.trim(); const my = ++seqp;
          if (!qv) { results.classList.add('hidden'); return; }
          try {
            const r = await ctx.api.get(`/mods/search?side=client&limit=8&q=${encodeURIComponent(qv)}`);
            if (my !== seqp) return;
            results.classList.remove('hidden');
            clear(results, r.hits.length ? r.hits.map((x) => {
              const have = current.some((y) => y.id === x.id);
              return h('div.cx-dep', modIcon(x.icon, x.title, 'sm'), h('div.grow', h('div.strong.ellipsis', x.title), h('div.small.muted.ellipsis', x.description)),
                have ? badge('Added', 'green', 'check') : btn('Add', { size: 'sm', icon: 'plus', onclick: async () => { await onChange([...current, { id: x.id, slug: x.slug, title: x.title, icon: x.icon }]); toast.ok(`Added ${x.title}`); } }));
            }) : h('div.cx-dep.small.muted', `Nothing for “${qv}” on ${data?.target?.mc || 'this version'}`));
          } catch (e) { toast.error(e.message); }
        }, 300));
        return h('div.col', h('div.input-wrap', icon('search'), input), results);
      }
      refresh();
      return () => { aliveTab = false; };
    }

    try { await load(); } catch (e) { clear(installedEl, callout('danger', 'alert', "Couldn't read the modpack state", ` ${e.message}`)); }
    showTab(tab);
    return () => { alive = false; cleanupTab?.(); };
  },
};
