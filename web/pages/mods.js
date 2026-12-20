// Mods: installed mods (enable/disable, update, remove + restore, upload), Modrinth browser and project pages.
//   /:sid/mods                 installed
//   /:sid/mods/browse?q=       search Modrinth (Fabric + this Minecraft version + runs on servers)
//   /:sid/mods/project/<slug>  project page (description, gallery, versions)
import { h, clear, icon, btn, iconBtn, switchEl, seg, toast, confirm, drawer, menu, empty, skeleton, callout, badge, bytes, ago, dateTime, num, debounce, useCss, titleCase, copy } from '/js/ui.js';
import { contentCss, modIcon, sideBadges, markdown, installFlow, sentinel, compact, loaderName, typeBadge } from './_content.js';

export default {
  async mount(el, ctx) {
    contentCss(); useCss('/css/pages/mods.css');
    el.classList.add('pg-content', 'pg-mods');
    const state = { data: null, updates: null, filter: 'all', q: '', browse: { q: ctx.query.get('q') || '', sort: 'relevance', cats: new Set(), allVersions: false, hits: [], offset: 0, total: null, scroll: 0 } };
    const nav = h('div.tabs.cx-tabs');
    const view = h('div');
    const fileInput = h('input', { type: 'file', accept: '.jar', multiple: true, hidden: true, onchange: () => { uploadFiles([...fileInput.files]); fileInput.value = ''; } });
    el.append(nav, view, fileInput);
    let cleanupView = null;
    const offs = [];

    // ---------- routing ----------
    const route = (sub, query) => {
      cleanupView?.(); cleanupView = null;
      const [mode, arg] = sub;
      if (mode === 'browse' && query?.get('q') != null && query.get('q') !== state.browse.q) { state.browse.q = query.get('q'); state.browse.hits = []; state.browse.total = null; }
      renderNav(mode);
      if (mode === 'browse') cleanupView = browseView();
      else if (mode === 'project' && arg) cleanupView = projectView(arg);
      else cleanupView = installedView();
    };
    ctx.onRoute(route);
    const renderNav = (mode) => {
      const n = state.data?.mods?.length;
      clear(nav,
        h(`button${!mode || (mode !== 'browse' && mode !== 'project') ? '.on' : ''}`, { type: 'button', onclick: () => ctx.navigate('mods') }, icon('package'), 'Installed', n != null ? h('span.badge', String(n)) : null),
        h(`button${mode === 'browse' || mode === 'project' ? '.on' : ''}`, { type: 'button', onclick: () => ctx.navigate('mods/browse') }, icon('search'), 'Browse Modrinth'),
        h('span.grow'),
        h('div.cx-tabs-side', targetLabel()));
    };
    const targetLabel = () => {
      const t = state.data?.target;
      if (!t) return null;
      return t.loader ? h('span.small.muted', { 'data-tip': 'What mods must be made for' }, icon('tag'), ` ${loaderName(t.loader)} ${t.loaderVersion || ''} · Minecraft ${t.mc || '?'}`) : h('span.small.warn', 'No mod loader');
    };

    // ---------- data ----------
    async function load({ fresh = false } = {}) {
      state.data = await ctx.api.get(`/mods${fresh ? '?fresh=1' : ''}`);
      renderNav(ctx.sub[0]);
      return state.data;
    }
    async function loadUpdates(fresh = false) {
      try { state.updates = await ctx.api.get(`/mods/updates${fresh ? '?fresh=1' : ''}`); }
      catch (e) { state.updates = { updates: {}, error: e.message }; }
      return state.updates;
    }

    // ---------- uploads (button + drag and drop anywhere on the page) ----------
    async function uploadFiles(files) {
      for (const f of files) {
        if (!/\.jar$/i.test(f.name)) { toast.error(`${f.name} isn't a .jar`, { sub: /\.mrpack$/i.test(f.name) ? 'Modpacks go on the Modpacks page.' : 'Only mod jars can be uploaded here.' }); continue; }
        const close = toast(`Uploading ${f.name}…`, { timeout: 0 });
        try {
          let r;
          try { r = await ctx.api.upload(`/mods/upload?name=${encodeURIComponent(f.name)}`, f); }
          catch (e) {
            if (!/won't load/.test(e.message)) throw e;
            close();
            if (!await confirm({ title: 'Wrong mod loader', message: e.message + ' Upload it anyway?', confirm: 'Upload anyway', danger: true })) continue;
            r = await ctx.api.upload(`/mods/upload?name=${encodeURIComponent(f.name)}&force=1`, f);
          }
          close();
          toast.ok(`Added ${r.meta?.name || f.name}`, { sub: r.replaced?.length ? `Replaced ${r.replaced.join(', ')} (kept in Removed)` : 'Restart the server to load it.' });
        } catch (e) { close(); toast.error(`${f.name}: ${e.message}`); }
      }
      await refresh();
    }
    const dropZone = h('div.cx-drop', icon('upload'), h('div', h('b', 'Drop mod jars to install them'), h('div.small.muted', 'They go straight into the mods folder')));
    let dragDepth = 0;
    const onDragEnter = (e) => { if (![...(e.dataTransfer?.types || [])].includes('Files')) return; dragDepth++; dropZone.classList.add('on'); };
    const onDragLeave = () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dropZone.classList.remove('on'); };
    const onDragOver = (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); };
    const onDrop = (e) => { if (!e.dataTransfer?.files?.length) return; e.preventDefault(); dragDepth = 0; dropZone.classList.remove('on'); uploadFiles([...e.dataTransfer.files]); };
    el.append(dropZone);
    el.addEventListener('dragenter', onDragEnter); el.addEventListener('dragleave', onDragLeave); el.addEventListener('dragover', onDragOver); el.addEventListener('drop', onDrop);

    let refreshInstalled = null;
    async function refresh() { await load().catch(() => {}); refreshInstalled?.(); }
    offs.push(ctx.on('mods-changed', debounce(() => { if (!document.hidden) refresh(); }, 600)));

    // ---------- installed ----------
    function installedView() {
      const wrap = h('div.col.cx-installed');
      clear(view, wrap);
      wrap.append(skeleton(6, 44));
      let alive = true;
      const search = h('input.input', { type: 'search', placeholder: 'Filter installed mods', value: state.q, oninput: debounce(() => { state.q = search.value.trim().toLowerCase(); renderList(); }, 120), 'aria-label': 'Filter installed mods' });
      const listCard = h('div.card.flush');
      const head = h('div.cx-toolbar');
      const notices = h('div.col');
      const foot = h('div.small.dim.cx-foot');

      const filtered = () => {
        const ups = state.updates?.updates || {};
        return state.data.mods.filter((m) => {
          if (state.filter === 'enabled' && !m.enabled) return false;
          if (state.filter === 'disabled' && m.enabled) return false;
          if (state.filter === 'updates' && !ups[m.file]) return false;
          if (!state.q) return true;
          return [m.modrinth?.title, m.meta?.name, m.meta?.id, m.file, m.modrinth?.slug, m.meta?.description].some((x) => x && String(x).toLowerCase().includes(state.q));
        });
      };

      function renderHead() {
        const d = state.data; const ups = state.updates?.updates || {};
        const nUp = Object.keys(ups).length;
        const nOff = d.mods.filter((m) => !m.enabled).length;
        const filterSeg = seg([{ value: 'all', label: `All ${d.mods.length}` }, { value: 'enabled', label: 'Enabled' }, { value: 'disabled', label: `Disabled${nOff ? ' ' + nOff : ''}` }, { value: 'updates', label: nUp ? `Updates ${nUp}` : 'Updates' }], state.filter, (v) => { state.filter = v; renderList(); });
        clear(head,
          h('div.input-wrap.cx-search', icon('search'), search),
          filterSeg,
          h('span.grow'),
          iconBtn('refresh', state.updates?.checkedAt ? `Check for updates (last checked ${ago(state.updates.checkedAt)})` : 'Check for updates', async () => { await loadUpdates(true); renderAll(); toast.ok(Object.keys(state.updates.updates || {}).length ? `${plural(Object.keys(state.updates.updates).length, 'update')} available` : 'Everything is up to date'); }),
          btn(`Removed${d.removed.length ? ' ' + d.removed.length : ''}`, { icon: 'trash', kind: 'ghost', size: 'sm', title: 'Mods you removed: restore or delete them for good', onclick: removedDrawer }),
          btn('Upload jar', { icon: 'upload', size: 'sm', onclick: () => fileInput.click(), title: 'Add a mod jar from your computer (or drop it on the page)' }),
          nUp ? btn(`Update all (${nUp})`, { icon: 'download', kind: 'primary', size: 'sm', onclick: updateAll }) : btn('Add mods', { icon: 'plus', kind: 'primary', size: 'sm', onclick: () => ctx.navigate('mods/browse') }));
      }

      function renderNotices() {
        const d = state.data; const items = [];
        if (!d.target?.loader) items.push(callout('warn', 'alert', 'This server runs vanilla Minecraft', 'Mods need a mod loader. Install Fabric on the ', h('a', { href: `/${ctx.sid}/versions` }, 'Versions page'), ' first.'));
        else if (!['fabric', 'quilt'].includes(d.target.loader)) items.push(callout('info', 'info', `${loaderName(d.target.loader)} server`, ' You can enable, disable and remove mods here. Installing from Modrinth works for Fabric servers.'));
        if (d.offline) items.push(callout('warn', 'wifi', "Can't reach Modrinth right now", ' Showing what the jars themselves say. Updates and links come back once it’s reachable.'));
        if (state.updates?.error && d.target?.loader) items.push(callout('warn', 'alert', "Couldn't check for updates", ` ${state.updates.error}`));
        const clientOnly = d.mods.filter((m) => m.enabled && (m.meta?.environment === 'client' || m.modrinth?.serverSide === 'unsupported'));
        if (clientOnly.length) items.push(callout('info', 'info', `${plural(clientOnly.length, 'client-only mod')} in the mods folder`, ` ${clientOnly.map((m) => m.modrinth?.title || m.meta?.name).join(', ')} ${clientOnly.length === 1 ? 'does' : 'do'} nothing on the server. You can remove ${clientOnly.length === 1 ? 'it' : 'them'} to keep things tidy.`));
        clear(notices, items);
      }

      function row(m) {
        const ups = state.updates?.updates || {};
        const u = ups[m.file];
        const name = m.modrinth?.title || m.meta?.name || m.file.replace(/\.jar(\.disabled)?$/i, '');
        const ver = m.meta?.version || m.modrinth?.versionNumber;
        const sw = switchEl(m.enabled, async (on) => {
          await ctx.api.post(`/mods/${encodeURIComponent(m.file)}/toggle`, { enabled: on });
          toast.ok(`${on ? 'Enabled' : 'Disabled'} ${name}`, { sub: 'Takes effect after a restart.' });
          await refresh();
        });
        sw.addEventListener('click', (e) => e.stopPropagation());
        sw.dataset.tip = m.enabled ? 'Enabled: loads on the next start' : 'Disabled: kept, but not loaded';
        const r = h(`div.cx-mod-row${m.enabled ? '' : '.off'}`, { tabindex: 0, role: 'button', 'aria-label': `${name} details`, onclick: () => details(m), onkeydown: (e) => { if (e.key === 'Enter' && e.target === r) details(m); } },
          modIcon(m.iconUrl, name),
          h('div.cx-mod-main',
            h('div.cx-mod-title', h('span.strong.ellipsis', name), ver ? h('span.cx-ver', ver) : null, ...sideBadges(m, { quiet: true }), m.enabled ? null : badge('Disabled'), u ? h('span.badge.gold.cx-upd-badge', icon('arrowUp'), 'Update') : null, m.meta?.error ? badge('Unreadable', 'red') : null, !m.modrinth && !m.meta?.error ? h('span.badge', { 'data-tip': "Modrinth doesn't know this exact file, so there are no update checks for it." }, 'Not on Modrinth') : null),
            h('div.cx-mod-desc.ellipsis', m.modrinth?.description || m.meta?.description || m.meta?.error || ''),
            h('div.cx-mod-file.ellipsis', m.file, h('span.dim', ` · ${bytes(m.size)}`))),
          h('div.cx-mod-side',
            u ? btn(`Update ${u.versionNumber.length > 18 ? '' : '→ ' + u.versionNumber}`.trim(), { icon: 'arrowUp', size: 'sm', kind: 'cx-upd', title: `Update to ${u.versionNumber}`, onclick: (e) => { e.stopPropagation(); updateOne(m, u); } }) : null,
            sw,
            iconBtn('moreV', 'More', (e) => { e.stopPropagation(); rowMenu(e.currentTarget, m, u); })));
        return r;
      }

      function rowMenu(anchor, m, u) {
        const name = m.modrinth?.title || m.meta?.name || m.file;
        menu(anchor, [
          { label: 'Details', icon: 'info', onclick: () => details(m) },
          u ? { label: `Update to ${u.versionNumber}`, icon: 'arrowUp', onclick: () => updateOne(m, u) } : null,
          m.configs?.length ? { label: m.configs.length === 1 ? 'Edit config file' : `Config files (${m.configs.length})`, icon: 'fileText', onclick: () => openConfig(m) } : null,
          m.modrinth ? { label: 'Open on Modrinth', icon: 'external', onclick: () => window.open(m.modrinth.url, '_blank', 'noopener') } : null,
          m.modrinth ? { label: 'Other versions', icon: 'list', onclick: () => ctx.navigate(`mods/project/${m.modrinth.slug || m.modrinth.projectId}?tab=versions`) } : null,
          { label: m.enabled ? 'Disable' : 'Enable', icon: m.enabled ? 'pause' : 'play', onclick: async () => { await ctx.api.post(`/mods/${encodeURIComponent(m.file)}/toggle`, { enabled: !m.enabled }); toast.ok(`${m.enabled ? 'Disabled' : 'Enabled'} ${name}`); refresh(); } },
          '-',
          { label: 'Remove', icon: 'trash', danger: true, onclick: () => removeMod(m) },
        ]);
      }

      function renderList() {
        const list = filtered();
        const d = state.data;
        if (!d.mods.length) {
          clear(listCard, empty('package', 'No mods yet', d.target?.loader ? `Find mods for ${loaderName(d.target.loader)} ${d.target.mc} on Modrinth, or upload a jar you already have.` : 'Install a mod loader first.',
            d.target?.loader ? btn('Browse Modrinth', { icon: 'search', kind: 'primary', onclick: () => ctx.navigate('mods/browse') }) : btn('Open Versions', { icon: 'tag', kind: 'primary', onclick: () => ctx.navigate('versions') }),
            d.target?.loader ? btn('Upload jar', { icon: 'upload', onclick: () => fileInput.click() }) : null));
        } else if (!list.length) {
          clear(listCard, empty(state.filter === 'updates' ? 'checkCircle' : 'search', state.filter === 'updates' ? 'Everything is up to date' : 'No mods match', state.filter === 'updates' ? (state.updates?.checkedAt ? `Checked ${ago(state.updates.checkedAt)}.` : null) : 'Try another word or filter.'));
        } else clear(listCard, h('div.cx-mod-list', list.map(row)));
        const size = d.mods.reduce((a, m) => a + (m.size || 0), 0);
        const on = d.mods.filter((m) => m.enabled).length;
        clear(foot, d.mods.length ? `${plural(on, 'mod')} enabled${on !== d.mods.length ? `, ${d.mods.length - on} disabled` : ''} · ${bytes(size)} · Mods load when the server starts, so changes need a restart.` : '');
      }

      const renderAll = () => { if (!alive || !state.data) return; renderHead(); renderNotices(); renderList(); };
      refreshInstalled = renderAll;

      (async () => {
        try {
          if (!state.data) await load();
          if (!alive) return;
          clear(wrap, head, notices, listCard, foot);
          renderAll();
          if (!state.updates && state.data.target?.loader) { await loadUpdates(); renderAll(); }
        } catch (e) {
          if (alive) clear(wrap, empty('alert', "Couldn't read the mods folder", e.message, btn('Try again', { icon: 'refresh', onclick: () => { state.data = null; route(ctx.sub, ctx.query); } })));
        }
      })();
      return () => { alive = false; refreshInstalled = null; };
    }

    // ---------- actions ----------
    async function updateOne(m, u) {
      const name = m.modrinth?.title || m.meta?.name || m.file;
      const close = toast(`Updating ${name}…`, { timeout: 0 });
      try {
        const r = await ctx.api.post(`/mods/${encodeURIComponent(m.file)}/update`);
        close(); toast.ok(`${name} updated to ${r.version}`, { sub: 'The old file is kept in Removed. Restart to load it.' });
        delete state.updates?.updates?.[m.file];
        await refresh();
      } catch (e) { close(); toast.error(e.message); }
    }
    async function updateAll() {
      const ups = state.updates?.updates || {};
      const names = state.data.mods.filter((m) => ups[m.file]).map((m) => `${m.modrinth?.title || m.file} ${ups[m.file].from || ''} → ${ups[m.file].versionNumber}`);
      if (!await confirm({ title: `Update ${plural(names.length, 'mod')}?`, message: h('div', h('p', 'Downloads the newest build of each for this Minecraft version. Old files are kept in Removed so you can go back.'), h('ul.cx-plain', names.map((n) => h('li', n)))), confirm: 'Update all' })) return;
      const close = toast(`Updating ${plural(names.length, 'mod')}…`, { timeout: 0 });
      try {
        const r = await ctx.api.post('/mods/update-all');
        close();
        toast.ok(`Updated ${plural(r.updated.length, 'mod')}`, { sub: 'Restart the server to load them.' });
        if (r.failed.length) toast.error(`${r.failed.length} couldn't be updated`, { sub: r.failed.map((f) => `${f.title}: ${f.error}`).join('\n') });
        await loadUpdates(true); await refresh();
      } catch (e) { close(); toast.error(e.message); }
    }
    async function removeMod(m) {
      const name = m.modrinth?.title || m.meta?.name || m.file;
      const dependents = state.data.mods.filter((x) => x !== m && x.enabled && m.meta?.id && x.meta?.depends?.includes(m.meta.id));
      const ok = await confirm({
        title: `Remove ${name}?`, confirm: 'Remove', danger: true,
        message: h('div', h('p', 'The jar moves to Removed, so you can restore it later. Its config files stay where they are.'),
          dependents.length ? callout('warn', 'alert', `${dependents.map((x) => x.modrinth?.title || x.meta?.name).join(', ')} ${dependents.length === 1 ? 'needs' : 'need'} it`, ' The server will refuse to start until you put it back or remove those too.') : null),
      });
      if (!ok) return;
      await ctx.api.del(`/mods/${encodeURIComponent(m.file)}`);
      toast.ok(`Removed ${name}`, { sub: 'Restore it from Removed if you change your mind.' });
      await refresh();
    }
    function openConfig(m) {
      if (m.configs.length === 1) return ctx.navigate(`files?path=${encodeURIComponent(m.configs[0])}`);
      menu(document.activeElement || document.body, m.configs.map((c) => ({ label: c.replace(/^config\//, ''), icon: 'fileText', onclick: () => ctx.navigate(`files?path=${encodeURIComponent(c)}`) })));
    }

    function details(m) {
      const ups = state.updates?.updates || {};
      const u = ups[m.file];
      const name = m.modrinth?.title || m.meta?.name || m.file;
      const meta = m.meta || {};
      const env = meta.environment === 'client' ? 'Client only: the server skips it' : meta.environment === 'server' ? 'Server only' : 'Client and server';
      const deps = (meta.depends || []).filter((d) => !['minecraft', 'java', 'fabricloader', 'fabric', 'quilt_loader', 'neoforge', 'forge'].includes(d));
      const installedIds = new Set(state.data.mods.filter((x) => x.enabled).map((x) => x.meta?.id).filter(Boolean));
      const body = h('div.col.cx-details',
        meta.description || m.modrinth?.description ? h('p.cx-lead', m.modrinth?.description || meta.description) : null,
        h('div.row.wrap', ...sideBadges(m), m.enabled ? badge('Enabled', 'green') : badge('Disabled')),
        u ? h('div.card.cx-update-card',
          h('div.card-head', icon('arrowUp'), h('div', h('h2', `Update available: ${u.versionNumber}`), h('div.sub', `${u.from ? `You have ${u.from} · ` : ''}released ${ago(u.date)}`)), typeBadge(u.type), h('div.actions', btn('Update', { kind: 'primary', size: 'sm', icon: 'download', onclick: async () => { d.close(); await updateOne(m, u); } }))),
          u.changelog ? h('div.body.cx-changelog', markdown(u.changelog)) : null) : null,
        h('dl.kv',
          h('dt', 'Version'), h('dd.mono', meta.version || m.modrinth?.versionNumber || '–'),
          meta.id ? [h('dt', 'Mod ID'), h('dd.mono', meta.id)] : null,
          h('dt', 'File'), h('dd.mono', m.file),
          h('dt', 'Size'), h('dd', bytes(m.size)),
          h('dt', 'Loader'), h('dd', loaderName(meta.loader)),
          h('dt', 'Runs on'), h('dd', env),
          meta.authors?.length ? [h('dt', 'Authors'), h('dd', meta.authors.join(', '))] : null,
          meta.license ? [h('dt', 'License'), h('dd', meta.license)] : null,
          m.modrinth ? [h('dt', 'Modrinth'), h('dd', h('a', { href: m.modrinth.url, target: '_blank', rel: 'noopener' }, m.modrinth.slug || 'project page', ' ', icon('external')))] : [h('dt', 'Modrinth'), h('dd.dim', 'Not found (no update checks)')],
          meta.homepage ? [h('dt', 'Homepage'), h('dd.ellipsis', h('a', { href: meta.homepage, target: '_blank', rel: 'noopener noreferrer' }, meta.homepage.replace(/^https?:\/\//, '')))] : null,
          m.modrinth?.gameVersions ? [h('dt', 'Made for'), h('dd', `${m.modrinth.loaders.map(loaderName).join(', ')} · ${m.modrinth.gameVersions.slice(-4).join(', ')}`)] : null,
          h('dt', 'SHA-1'), h('dd.mono.small.dim', m.sha1 || '–')),
        deps.length ? h('div', h('div.cx-sec', 'Needs'), h('div.row.wrap', deps.map((dId) => h(`span.badge${installedIds.has(dId) ? '.green' : '.red'}`, { 'data-tip': installedIds.has(dId) ? 'Installed' : 'Not installed: the server will refuse to start' }, icon(installedIds.has(dId) ? 'check' : 'alert'), dId)))) : null,
        h('div', h('div.cx-sec', 'Config files'), m.configs?.length
          ? h('div.col', { style: { gap: '4px' } }, m.configs.map((c) => h('a.cx-cfg', { href: `/${ctx.sid}/files?path=${encodeURIComponent(c)}` }, icon('fileText'), c)))
          : h('div.small.dim', 'No config file found in config/ (some mods create one on first start).')));
      const d = drawer({
        head: h('div.row.grow', modIcon(m.iconUrl, name, 'lg'), h('div.grow', h('h2.ellipsis', name), h('div.small.muted', meta.version || ''))),
        body,
        foot: (close) => [
          btn('Remove', { icon: 'trash', kind: 'danger', onclick: async () => { close(); await removeMod(m); } }),
          h('span.grow'),
          btn(m.enabled ? 'Disable' : 'Enable', { icon: m.enabled ? 'pause' : 'play', onclick: async () => { await ctx.api.post(`/mods/${encodeURIComponent(m.file)}/toggle`, { enabled: !m.enabled }); close(); toast.ok(`${m.enabled ? 'Disabled' : 'Enabled'} ${name}`); refresh(); } }),
          m.modrinth ? btn('Versions', { icon: 'list', onclick: () => { close(); ctx.navigate(`mods/project/${m.modrinth.slug || m.modrinth.projectId}?tab=versions`); } }) : null,
        ],
      });
    }

    function removedDrawer() {
      const listEl = h('div.col');
      const render = () => {
        const rm = state.data?.removed || [];
        if (!rm.length) return clear(listEl, empty('trash', 'Nothing removed', 'Mods you remove or replace by updating end up here, so you can bring them back.'));
        clear(listEl, rm.map((m) => {
          const name = m.modrinth?.title || m.meta?.name || m.original;
          return h('div.cx-dep', modIcon(m.iconUrl, name, 'sm'),
            h('div.grow', h('div.strong.ellipsis', name, m.meta?.version ? h('span.cx-ver', m.meta.version) : null), h('div.small.muted.ellipsis', `${m.original} · removed ${ago(m.removedAt)}`)),
            btn('Restore', { size: 'sm', icon: 'restart', onclick: async () => {
              const r = await ctx.api.post(`/mods/removed/${encodeURIComponent(m.file)}/restore`);
              toast.ok(`Restored ${name}`, { sub: r.replaced?.length ? `The installed copy (${r.replaced.join(', ')}) moved to Removed.` : 'Restart the server to load it.' });
              await refresh(); render();
            } }),
            iconBtn('trash', 'Delete for good', async () => {
              if (!await confirm({ title: `Delete ${name} for good?`, message: 'The file is deleted from the server. This can’t be undone.', confirm: 'Delete', danger: true })) return;
              await ctx.api.del(`/mods/removed/${encodeURIComponent(m.file)}`);
              toast.ok('Deleted'); await refresh(); render();
            }));
        }));
      };
      render();
      drawer({
        title: 'Removed mods', sub: 'Kept in mods/.removed: the server doesn’t load them', body: listEl,
        foot: (close) => [btn('Delete all', { kind: 'danger', icon: 'trash', onclick: async () => {
          const n = state.data?.removed?.length || 0; if (!n) return;
          if (!await confirm({ title: `Delete ${plural(n, 'removed mod')} for good?`, message: 'They are deleted from the server. This can’t be undone.', confirm: 'Delete all', danger: true })) return;
          await ctx.api.del('/mods/removed'); toast.ok('Deleted'); await refresh(); render();
        } }), h('span.grow'), btn('Done', { onclick: close })],
      });
    }

    // ---------- browse ----------
    function browseView() {
      const b = state.browse;
      let alive = true; let seq = 0; let loading = false;
      const input = h('input.input', { type: 'search', placeholder: 'Search mods on Modrinth', value: b.q, autocomplete: 'off', 'aria-label': 'Search mods' });
      const sort = h('select.input.sm.cx-sort', { 'aria-label': 'Sort', onchange: () => { b.sort = sort.value; reset(); } },
        [['relevance', 'Relevance'], ['downloads', 'Most downloads'], ['follows', 'Most followed'], ['updated', 'Recently updated'], ['newest', 'Newest']].map(([v, l]) => h('option', { value: v, selected: b.sort === v }, l)));
      const chips = h('div.cx-chips');
      const grid = h('div.cx-grid');
      const status = h('div.cx-status');
      const note = h('div.small.muted.cx-note');
      const sent = sentinel(() => more());
      clear(view, h('div.col.cx-browse',
        h('div.cx-toolbar', h('div.input-wrap.cx-search.big', icon('search'), input), sort),
        chips, note, grid, status, sent.el));

      const loaderTxt = () => { const t = state.data?.target; return t?.loader ? `${loaderName(t.loader)} mods for Minecraft ${t.mc}` : 'Fabric mods'; };
      const renderNote = () => clear(note, `Showing ${b.allVersions ? loaderTxt().replace(/ for Minecraft .*/, '') + ' for any version' : loaderTxt()} that run on a server${b.total != null ? ` · ${num(b.total)} found` : ''}. `,
        h('a', { href: '#', onclick: (e) => { e.preventDefault(); b.allVersions = !b.allVersions; reset(); } }, b.allVersions ? `Only ${state.data?.target?.mc || 'this version'}` : 'Show other versions too'));

      ctx.api.get('/mods/categories').then((cats) => {
        if (!alive) return;
        const render = () => clear(chips,
          h(`button.chip${b.cats.size ? '' : '.on'}`, { type: 'button', onclick: () => { b.cats.clear(); render(); reset(); } }, 'All'),
          cats.filter((c) => c.name !== 'library' || b.cats.has('library')).concat(cats.filter((c) => c.name === 'library' && !b.cats.has('library'))).map((c) => h(`button.chip${b.cats.has(c.name) ? '.on' : ''}`, { type: 'button', onclick: () => { b.cats.has(c.name) ? b.cats.delete(c.name) : b.cats.add(c.name); render(); reset(); } }, titleCase(c.name))));
        render();
      }).catch(() => {});

      const card = (x) => {
        const c = h(`div.cx-card${x.installed ? '.installed' : ''}`, { tabindex: 0, role: 'link', onclick: () => open(x), onkeydown: (e) => { if (e.key === 'Enter' && e.target === c) open(x); } },
          h('div.cx-card-top', modIcon(x.icon, x.title, 'lg'), h('div.grow', h('div.cx-card-title', x.title), h('div.small.muted.ellipsis', `by ${x.author}`))),
          h('div.cx-card-desc', x.description),
          h('div.cx-card-foot',
            h('span.cx-stat', { 'data-tip': `${num(x.downloads)} downloads` }, icon('download'), compact(x.downloads)),
            h('span.cx-stat', { 'data-tip': `Updated ${dateTime(x.updated)}` }, icon('clock'), ago(x.updated)),
            x.clientSide === 'required' ? h('span.cx-stat.blue', { 'data-tip': 'Players must install it too' }, icon('users')) : null,
            h('span.grow'),
            x.installed ? badge(x.installed.enabled ? 'Installed' : 'Installed · off', 'green', 'check')
              : btn('Install', { size: 'sm', icon: 'download', kind: 'primary', onclick: async (e) => { e.stopPropagation(); if (await installFlow(ctx, { project: x.id, title: x.title })) { x.installed = { enabled: true }; c.replaceWith(card(x)); load().catch(() => {}); } } })));
        return c;
      };
      const open = (x) => { b.scroll = document.querySelector('.content')?.scrollTop || 0; ctx.navigate(`mods/project/${x.slug}`); };

      async function fetchPage() {
        const my = ++seq;
        const p = new URLSearchParams({ q: b.q, sort: b.sort, offset: String(b.offset), limit: '24' });
        if (b.cats.size) p.set('category', [...b.cats].join(','));
        if (b.allVersions) p.set('version', 'any');
        const r = await ctx.api.get(`/mods/search?${p}`);
        if (my !== seq || !alive) return null;
        b.total = r.total; b.offset = r.nextOffset ?? r.offset + r.hits.length;
        return r.hits;
      }
      async function more() {
        if (loading || b.total == null || b.offset >= b.total) return;
        loading = true;
        clear(status, h('div.row.cx-loading', h('span.spinner'), 'Loading…'));
        try {
          const hits = await fetchPage();
          if (!hits) return;
          b.hits.push(...hits); grid.append(...hits.map(card));
          renderStatus();
          sent.recheck();
        } catch (e) { clear(status, callout('danger', 'alert', "Couldn't search Modrinth", ` ${e.message}`, ' ', btn('Retry', { size: 'sm', onclick: more }))); }
        finally { loading = false; }
      }
      function renderStatus() {
        renderNote();
        if (!b.hits.length) clear(status, empty('search', b.q ? `Nothing for “${b.q}”` : 'No mods found', b.allVersions ? 'Try other words.' : `Maybe it isn't out for ${state.data?.target?.mc || 'this version'} yet: try “Show other versions too”.`));
        else if (b.offset >= b.total) clear(status, h('div.small.dim.cx-end', `That’s all ${num(b.total)}.`));
        else clear(status);
      }
      async function reset() {
        b.hits = []; b.offset = 0; b.total = null; loading = true;
        clear(status);
        clear(grid, Array.from({ length: 6 }, () => h('div.cx-card.skel', skeleton(4, 14))));
        try {
          const hits = await fetchPage();
          if (!hits) return;
          b.hits = hits; clear(grid, hits.map(card)); loading = false; renderStatus(); sent.recheck();
        } catch (e) { loading = false; clear(grid); clear(status, callout('danger', 'alert', "Couldn't search Modrinth", ` ${e.message}`, ' ', btn('Retry', { size: 'sm', onclick: reset }))); }
      }
      input.addEventListener('input', debounce(() => { b.q = input.value.trim(); history.replaceState(null, '', `/${ctx.sid}/mods/browse${b.q ? `?q=${encodeURIComponent(b.q)}` : ''}`); reset(); }, 300));
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { b.q = input.value.trim(); reset(); } });

      (async () => {
        if (!state.data) await load().catch(() => {});
        if (!alive) return;
        renderNote();
        if (b.hits.length) {
          grid.append(...b.hits.map(card)); renderStatus();
          requestAnimationFrame(() => { const sc = document.querySelector('.content'); if (sc) sc.scrollTop = b.scroll; });
        } else reset();
        if (!b.q && matchMedia('(min-width: 860px)').matches) input.focus();
      })();
      return () => { alive = false; sent.disconnect(); };
    }

    // ---------- project page ----------
    function projectView(slug) {
      let alive = true;
      clear(view, h('div.col', h('div.card.card-pad', skeleton(3, 18)), h('div.card.card-pad', skeleton(8))));
      (async () => {
        let d;
        try { [d] = await Promise.all([ctx.api.get(`/mods/project/${encodeURIComponent(slug)}`), state.data ? null : load().catch(() => null)]); }
        catch (e) { if (alive) clear(view, empty('alert', e.status === 404 ? 'Not on Modrinth' : "Couldn't load this mod", e.message, btn('Back to browsing', { icon: 'arrowLeft', onclick: () => ctx.navigate('mods/browse') }))); return; }
        if (!alive) return;
        const p = d.project; const t = d.target;
        ctx.setTitle(h('a.cx-crumb', { href: `/${ctx.sid}/mods/browse` }, 'Mods'), icon('chevronRight'), h('h1.ellipsis', p.title));
        const near = d.otherVersions.filter((v) => v.near);
        const best = d.versions.find((v) => v.type === 'release') || d.versions[0] || near.find((v) => v.type === 'release') || near[0];
        const inst = d.installed;
        const newer = inst && best && best.id !== inst.versionId && d.versions.findIndex((v) => v.id === best.id) < d.versions.findIndex((v) => v.id === inst.versionId) ? best : null;
        const doInstall = async (v) => { if (await installFlow(ctx, { project: p.id, version: v?.id, title: p.title })) { await load().catch(() => {}); route(['project', slug], ctx.query); } };
        const primary = p.type !== 'mod' ? null
          : inst ? (newer ? btn(`Update to ${newer.number}`, { icon: 'arrowUp', kind: 'primary', onclick: () => doInstall(newer) }) : badge(`Installed · ${inst.versionNumber}`, 'green', 'check'))
            : best ? btn(p.serverSide === 'unsupported' ? 'Install anyway' : 'Install', { icon: 'download', kind: p.serverSide === 'unsupported' ? 'danger' : 'primary', onclick: () => doInstall(best) })
              : h('span.badge.red', { 'data-tip': `No build for ${loaderName(t.loader)} ${t.mc}` }, `No ${t.mc} build`);
        const hero = h('div.card.cx-hero',
          h('div.cx-hero-main', modIcon(p.icon, p.title, 'xl'),
            h('div.grow',
              h('h2.cx-hero-title', p.title),
              h('p.cx-lead', p.description),
              h('div.cx-hero-meta',
                d.team.length ? h('span', icon('user'), d.team.slice(0, 3).map((m) => m.name).join(', ')) : null,
                h('span', { 'data-tip': `${num(p.downloads)} downloads` }, icon('download'), compact(p.downloads)),
                h('span', icon('heart'), compact(p.followers)),
                h('span', { 'data-tip': dateTime(p.updated) }, icon('clock'), `updated ${ago(p.updated)}`),
                p.license?.id ? h('span', icon('scroll'), p.license.name || p.license.id.replace(/^LicenseRef-/, '').replace(/-/g, ' ')) : null),
              h('div.row.wrap', { style: { marginTop: '10px' } }, ...sideBadges({ clientSide: p.clientSide, serverSide: p.serverSide }), (p.categories || []).filter((c) => !['fabric', 'quilt', 'forge', 'neoforge'].includes(c)).slice(0, 6).map((c) => h('span.badge', titleCase(c)))))),
          h('div.cx-hero-actions', primary, h('a.btn', { href: p.url, target: '_blank', rel: 'noopener' }, icon('external'), 'Modrinth')));
        const notes = [];
        if (p.serverSide === 'unsupported') notes.push(callout('danger', 'alert', 'This is a client-only mod', ' It runs in players’ games, not on servers. To share it with friends, add it to your client pack on the Modpacks page.', ' ', h('a', { href: `/${ctx.sid}/modpacks?tab=share` }, 'Share with friends →')));
        if (!d.versions.length && p.type === 'mod' && best) notes.push(callout('info', 'info', `Not tagged for ${t.mc} yet`, ` The newest build is for ${best.gameVersions.filter((g) => g.startsWith(t.mc.split('.').slice(0, 2).join('.'))).at(-1) || best.gameVersions.at(-1)}. Patch releases of the same version usually work with it.`));
        else if (!d.versions.length && p.type === 'mod') notes.push(callout('warn', 'alert', `No build for ${loaderName(t.loader)} ${t.mc} yet`, ` The newest versions are for ${(p.gameVersions || []).slice(-3).join(', ')}. Check back later or look at the versions below.`));
        if (inst && !inst.enabled) notes.push(callout('info', 'info', 'Installed but disabled', ` ${inst.file} is in the mods folder but switched off. Turn it on from the Installed tab.`));

        const tabsBar = h('div.tabs');
        const tabBody = h('div');
        const versionsAll = [...d.versions, ...d.otherVersions];
        const tabsList = [
          { id: 'desc', label: 'Description', icon: 'fileText', render: () => markdown(p.body || p.description) },
          p.gallery.length ? { id: 'gallery', label: 'Gallery', count: p.gallery.length, icon: 'image', render: () => gallery(p.gallery) } : null,
          { id: 'versions', label: 'Versions', count: d.totalVersions, icon: 'list', render: () => versionsTable(versionsAll, d, doInstall) },
        ].filter(Boolean);
        let cur = ctx.query.get('tab') && tabsList.some((x) => x.id === ctx.query.get('tab')) ? ctx.query.get('tab') : 'desc';
        const showTab = (id) => {
          cur = id;
          clear(tabsBar, tabsList.map((x) => h(`button${x.id === id ? '.on' : ''}`, { type: 'button', onclick: () => showTab(x.id) }, icon(x.icon), x.label, x.count != null ? h('span.badge', String(x.count)) : null)));
          clear(tabBody, tabsList.find((x) => x.id === id).render());
        };
        showTab(cur);
        const links = p.links;
        const side = h('div.col',
          h('div.card', h('div.card-head', h('h2', 'Compatibility')), h('div.body.col.cx-compat',
            d.versions.length ? h('div.row', h('span.ok', icon('checkCircle')), h('span', `${plural(d.versions.length, 'build')} for ${loaderName(t.loader)} ${t.mc}`)) : h('div.row', h('span.bad', icon('xCircle')), h('span', `Nothing for ${loaderName(t.loader)} ${t.mc}`)),
            h('div.small.muted', `Loaders: ${(p.loaders || []).map(loaderName).join(', ')}`),
            h('div.small.muted', `Server: ${sideText(p.serverSide)} · Players: ${sideText(p.clientSide)}`))),
          [links.source, links.issues, links.wiki, links.discord].some(Boolean) || links.donate?.length ? h('div.card', h('div.card-head', h('h2', 'Links')), h('div.body.col.cx-links',
            links.source ? h('a', { href: links.source, target: '_blank', rel: 'noopener noreferrer' }, icon('code'), 'Source code') : null,
            links.issues ? h('a', { href: links.issues, target: '_blank', rel: 'noopener noreferrer' }, icon('alert'), 'Report a problem') : null,
            links.wiki ? h('a', { href: links.wiki, target: '_blank', rel: 'noopener noreferrer' }, icon('scroll'), 'Wiki') : null,
            links.discord ? h('a', { href: links.discord, target: '_blank', rel: 'noopener noreferrer' }, icon('chat'), 'Discord') : null,
            ...(links.donate || []).map((x) => h('a', { href: x.url, target: '_blank', rel: 'noopener noreferrer' }, icon('heart'), x.platform || 'Donate')))) : null,
          d.team.length ? h('div.card', h('div.card-head', h('h2', 'Made by')), h('div.body.col', d.team.slice(0, 8).map((m) => h('div.row', m.avatar ? h('img.cx-avatar', { src: m.avatar, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : null, h('div', h('div.strong', m.name), h('div.small.dim', m.role)))))) : null);
        clear(view, h('div.col.cx-project',
          h('a.cx-back', { href: `/${ctx.sid}/mods/browse${state.browse.q ? `?q=${encodeURIComponent(state.browse.q)}` : ''}` }, icon('arrowLeft'), 'Back to results'),
          hero, ...notes,
          h('div.cx-project-grid', h('div.card.cx-project-main', h('div.body', tabsBar, tabBody)), side)));
      })();
      return () => { alive = false; ctx.setTitle(h('h1', 'Mods')); };
    }

    function gallery(items) {
      return h('div.cx-gallery', items.map((g) => h('a', { href: g.raw || g.url, target: '_blank', rel: 'noopener noreferrer' }, h('img', { src: g.url, alt: g.title || '', loading: 'lazy', referrerpolicy: 'no-referrer' }), g.title ? h('span', g.title) : null)));
    }

    function versionsTable(list, d, doInstall) {
      if (!list.length) return empty('list', 'No versions', null);
      const t = d.target;
      const gv = (v) => { const g = v.gameVersions; return g.length > 3 ? `${g.slice(-3).join(', ')} +${g.length - 3}` : g.join(', '); };
      const rows = list.map((v) => h(`tr${v.compatible || v.near ? '' : '.cx-incompat'}`,
        h('td', h('div.strong', v.number, ' ', typeBadge(v.type)), h('div.small.dim.ellipsis', { style: { maxWidth: '320px' } }, v.name)),
        h('td.small', { 'data-tip': v.gameVersions.join(', ') }, gv(v)),
        h('td.small', v.loaders.map(loaderName).join(', ')),
        h('td.small.dim', { 'data-tip': dateTime(v.date) }, ago(v.date)),
        h('td.actions', d.installed?.versionId === v.id ? badge('Installed', 'green', 'check')
          : v.compatible || v.near ? btn(d.installed ? 'Switch' : 'Install', { size: 'sm', icon: 'download', onclick: () => doInstall(v), title: v.near ? `Made for ${v.gameVersions.at(-1)}: patch releases usually work` : undefined })
            : iconBtn('moreV', `Not for ${loaderName(t.loader)} ${t.mc}`, (e) => menu(e.currentTarget, [{ label: `Not made for ${loaderName(t.loader)} ${t.mc}`, group: true }, { label: 'Install anyway', icon: 'alert', danger: true, onclick: () => doInstall(v) }])))));
      const compat = list.filter((v) => v.compatible).length;
      return h('div.col',
        h('div.small.muted', compat ? `${plural(compat, 'version')} made for ${loaderName(t.loader)} ${t.mc}${list.length > compat ? '; older or other ones are dimmed' : ''}.` : `None of these are made for ${loaderName(t.loader)} ${t.mc}.`),
        h('div.cx-table-wrap', h('table.table', h('thead', h('tr', h('th', 'Version'), h('th', 'Minecraft'), h('th', 'Loaders'), h('th', 'Published'), h('th', ''))), h('tbody', rows))),
        d.totalVersions > list.length ? h('div.small.dim', `Showing ${list.length} of ${d.totalVersions}. `, h('a', { href: `${d.project.url}/versions`, target: '_blank', rel: 'noopener' }, 'All versions on Modrinth')) : null);
    }

    route(ctx.sub, ctx.query);
    return () => { cleanupView?.(); offs.forEach((f) => f()); el.removeEventListener('dragenter', onDragEnter); };
  },
};

const plural = (n, w, p = w + 's') => `${n} ${n === 1 ? w : p}`;
const sideText = (s) => ({ required: 'required', optional: 'optional', unsupported: 'not supported', unknown: 'unknown' })[s] || 'unknown';
