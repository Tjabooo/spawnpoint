// Backups: health at a glance, back up now, a day-grouped list with restore/download/pin/rename/delete, uploads,
// retention + local mirror settings, and live progress for backups and restores.
import { h, clear, btn, iconBtn, switchEl, seg, toast, modal, confirm, prompt, menu, empty, skeleton, callout, badge, card, field,
  meter, bytes, duration, ago, dateTime, plural, debounce, useCss, icon, copy } from '/js/ui.js';

const REASON = {
  manual: { label: 'Manual', icon: 'archive', color: '' },
  scheduled: { label: 'Scheduled', icon: 'calendar', color: 'blue' },
  'pre-update': { label: 'Before update', icon: 'shield', color: 'purple' },
  'pre-restore': { label: 'Before restore', icon: 'shield', color: 'purple' },
  'pre-new-world': { label: 'Before new world', icon: 'shield', color: 'purple' },
  'pre-reset': { label: 'Before reset', icon: 'shield', color: 'purple' },
  'pre-delete': { label: 'Archived world', icon: 'shield', color: 'purple' },
  upload: { label: 'Uploaded', icon: 'upload', color: 'gold' },
  external: { label: 'Not made here', icon: 'file', color: '' },
};
const reasonOf = (b) => REASON[b.reason] || REASON.manual;
const titleOf = (b) => b.label || ({ manual: 'Manual backup', scheduled: 'Scheduled backup', upload: 'Uploaded world', external: b.file })[b.reason] || reasonOf(b).label;
const STAGES = {
  backup: [['preparing', 'Checking space'], ['saving', 'Saving the world'], ['archiving', 'Archiving'], ['mirroring', 'Copying to this machine']],
  restore: [['preparing', 'Getting ready'], ['uploading', 'Copying the backup to the server'], ['safety', 'Safety backup of the current world'], ['extracting', 'Unpacking the backup'], ['stopping', 'Stopping the server'], ['swapping', 'Swapping the worlds'], ['starting', 'Starting the server']],
  mirror: [['mirroring', 'Copying to this machine'], ['uploading', 'Copying to the server']],
};

export default {
  async mount(el, ctx) {
    useCss('/css/pages/backups.css');
    el.classList.add('pg-backups');
    let data = null; let filter = 'all'; let search = '';
    let restoreWatch = null; // live stage view inside an open restore dialog

    const progressEl = h('div');
    const healthEl = h('div.grid.c4.health', Array.from({ length: 4 }, () => h('div.card.stat', skeleton(2))));
    const noticesEl = h('div.col');
    const listEl = h('div', skeleton(6, 18));
    const sideEl = h('div.col.side');
    const fileInput = h('input', { type: 'file', accept: '.zip,.tar,.gz,.tgz,.zst,.xz,.bz2', style: { display: 'none' }, onchange: () => { const f = fileInput.files[0]; fileInput.value = ''; if (f) upload(f); } });

    el.append(
      h('div.page-head',
        h('div.grow', h('p', 'Snapshots of your world you can roll back to. They are made while the server runs: the world is saved first and auto-save waits until the archive is done.')),
        h('div.row.wrap', fileInput,
          btn('Upload a world', { icon: 'upload', title: 'Import a world from a .zip or .tar archive', onclick: () => fileInput.click() }),
          btn('Back up now', { icon: 'archive', kind: 'primary', onclick: () => createDialog() }))),
      progressEl, healthEl, noticesEl,
      h('div.layout', h('div.main-col', listEl), sideEl));

    // ---------- data ----------
    async function load() {
      try { data = await ctx.api.get('/backups'); }
      catch (e) { clear(listEl, empty('alert', "Couldn't load backups", e.message, btn('Try again', { icon: 'refresh', onclick: load }))); clear(healthEl); return; }
      renderHealth(); renderList(); renderSide(); renderProgress(data.active); loadLeftovers();
    }
    const reload = debounce(load, 300);

    // ---------- progress ----------
    function renderProgress(p) {
      if (restoreWatch) restoreWatch(p);
      if (!p || p.done || p.error) { clear(progressEl); return; }
      const stages = STAGES[p.op] || STAGES.backup;
      const label = stages.find(([k]) => k === p.stage)?.[1] || p.message || 'Working';
      const pct = p.pct != null ? Math.max(2, p.pct) : null;
      clear(progressEl, h('div.card.progress-card',
        h('div.row', h('span.spinner'), h('div.grow', h('div.strong', { op: 'Restoring', backup: 'Backing up', mirror: 'Copying' }[p.op] || 'Working', ': ', label),
          h('div.small.muted', p.message && p.message !== label ? p.message : '', p.bytes != null && p.total ? ` · ${bytes(p.bytes)} of ~${bytes(p.total)}` : p.bytes ? ` · ${bytes(p.bytes)}` : '')),
          pct != null ? h('div.pct.num', `${Math.round(p.pct)}%`) : null),
        h(`div.meter${pct == null ? '.progress-indeterminate' : ''}`, h('i', { style: { width: `${pct ?? 30}%` } }))));
    }
    ctx.on('backup-progress', (p) => {
      renderProgress(p);
      if (p.done) { if (p.op === 'backup' || !p.op) toast.ok('Backup finished', { sub: p.file ? `${p.file} · ${bytes(p.size)}` : undefined }); reload(); }
      else if (p.error) { toast.error(p.op === 'restore' ? 'Restore failed' : 'Backup failed', { sub: p.error }); reload(); }
    });

    // ---------- health ----------
    function renderHealth() {
      const list = data.backups;
      const last = list[0];
      const age = last ? Date.now() - last.created : Infinity;
      const tone = age < 26 * 3600e3 ? 'ok' : age < 4 * 86400e3 ? 'warn' : 'bad';
      const total = list.reduce((a, b) => a + (b.size || 0), 0);
      const sch = data.schedule;
      const missing = list.filter((b) => b.where === 'host').length;
      const tile = (ic, labelText, value, foot, extraCls = '') => h(`div.card.stat${extraCls}`, h('div.label', icon(ic), labelText), h('div.value', value), h('div.foot', foot));
      clear(healthEl,
        tile('history', 'Last backup', h(`span.${tone}`, last ? ago(last.created) : 'Never'),
          last ? `${titleOf(last)} · ${bytes(last.size)}` : 'Make your first one with "Back up now".', tone === 'bad' ? '.alarm' : ''),
        tile('archive', 'Stored', h('span', String(list.length), h('small', list.length === 1 ? 'backup' : 'backups')),
          data.disk ? h('span', `${bytes(total)} · ${bytes(data.disk.free)} free on ${data.host}`) : bytes(total)),
        tile('calendar', 'Schedule', sch?.enabled ? h('span.ok', 'On') : h('span.warn', 'Off'),
          sch?.enabled ? h('span', sch.describe[0], sch.next ? ` · next ${ago(sch.next)}` : '') : h('a', { href: `/${ctx.sid}/schedule?preset=backup` }, 'Set up nightly backups →')),
        data.sameMachine
          ? tile('monitor', 'Copy elsewhere', h('span.dim', 'Same machine'), 'The server runs on this machine, so there is no second copy.')
          : tile('monitor', `Copy on ${data.dashboardHost}`, data.settings.mirror ? h('span.ok', 'On') : h('span.warn', 'Off'),
            data.settings.mirror ? (missing ? `${plural(missing, 'backup')} not copied yet` : `All ${list.length} copied`) : 'Turn it on below: survives a dead server disk.'));
    }

    async function loadLeftovers() {
      clear(noticesEl);
      const w = await ctx.api.get('/world/worlds').catch(() => null);
      if (!w) return;
      const kept = [...w.worlds.filter((x) => x.kind === 'pre-restore' || x.kind === 'old'), ...w.leftovers];
      if (!kept.length) return;
      const size = kept.reduce((a, b) => a + b.size, 0);
      noticesEl.append(callout('info', 'info', `${plural(kept.length, 'old world copy', 'old world copies')} in the server folder (${bytes(size)})`,
        'Restores and new worlds keep the previous world next to the new one, just in case. Delete them once you are sure you do not need them.',
        h('div', { style: { marginTop: '8px' } }, btn('Review on the World page', { size: 'sm', icon: 'globe', onclick: () => ctx.navigate('world/manage') }))));
    }

    // ---------- list ----------
    function renderList() {
      const all = data.backups;
      if (!all.length) {
        clear(listEl, h('div.card', empty('archive', 'No backups yet', 'A backup is a compressed copy of your world. Make one now, and schedule one every night so you never lose more than a day.',
          btn('Back up now', { icon: 'archive', kind: 'primary', onclick: () => createDialog() }),
          btn('Schedule nightly backups', { icon: 'calendar', onclick: () => ctx.navigate('schedule?preset=backup') }))));
        return;
      }
      const counts = { all: all.length, manual: all.filter((b) => b.reason === 'manual').length, scheduled: all.filter((b) => b.reason === 'scheduled').length,
        safety: all.filter((b) => b.reason.startsWith('pre-')).length, pinned: all.filter((b) => b.pinned).length, other: all.filter((b) => b.reason === 'external' || b.reason === 'upload').length };
      const match = (b) => (filter === 'all' || (filter === 'safety' ? b.reason.startsWith('pre-') : filter === 'pinned' ? b.pinned : filter === 'other' ? (b.reason === 'external' || b.reason === 'upload') : b.reason === filter))
        && (!search || `${b.file} ${b.label || ''} ${reasonOf(b).label}`.toLowerCase().includes(search));
      const shown = all.filter(match);
      const chips = [['all', 'All'], ['manual', 'Manual'], ['scheduled', 'Scheduled'], ['safety', 'Safety'], ['pinned', 'Pinned'], ['other', 'Imported']].filter(([k]) => k === 'all' || counts[k]);
      const searchInput = h('input.input.sm', { placeholder: 'Search backups', value: search, oninput: debounce(() => { search = searchInput.value.trim().toLowerCase(); const pos = searchInput.selectionStart; renderList(); const i = listEl.querySelector('.toolbar input'); i.focus(); i.setSelectionRange(pos, pos); }, 150) });
      const toolbar = h('div.toolbar', h('div.row.wrap.chips', chips.map(([k, l]) => h(`button.chip${filter === k ? '.on' : ''}`, { type: 'button', onclick: () => { filter = k; renderList(); } }, l, h('span.count', String(counts[k]))))),
        h('div.input-wrap.search', icon('search'), searchInput));
      const groups = new Map();
      for (const b of shown) {
        const d = new Date(b.created); const key = d.toDateString();
        if (!groups.has(key)) groups.set(key, { d, items: [] });
        groups.get(key).items.push(b);
      }
      const dayLabel = (d) => {
        const today = new Date(); const y = new Date(Date.now() - 86400e3);
        if (d.toDateString() === today.toDateString()) return 'Today';
        if (d.toDateString() === y.toDateString()) return 'Yesterday';
        return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
      };
      clear(listEl, h('div.card.flush.list-card',
        h('div.card-head', icon('archive'), h('div', h('h2', 'Backups'), h('div.sub', `${plural(all.length, 'backup')} · ${bytes(all.reduce((a, b) => a + (b.size || 0), 0))}`))),
        toolbar,
        shown.length ? [...groups.values()].map((g) => h('div.day', h('div.day-head', h('span', dayLabel(g.d)), h('span.dim', plural(g.items.length, 'backup'))), g.items.map(row)))
          : h('div', empty('search', 'Nothing matches', 'Try another filter or search.'))));
    }

    function row(b) {
      const r = reasonOf(b);
      const where = { host: [['server', data.host]], local: [['monitor', data.dashboardHost]], both: [['server', data.host], ['monitor', data.dashboardHost]] }[b.where];
      const versionMismatch = b.mcVersion && ctx.status?.version && b.mcVersion !== ctx.status.version;
      return h('div.list-item.bk', { dataset: { file: b.file } },
        h(`div.bk-icon.${r.color || 'plain'}`, icon(r.icon)),
        h('div.grow',
          h('div.row.wrap.title-row', h('span.title.ellipsis', titleOf(b)),
            b.pinned ? badge('Pinned', 'gold', 'pin') : null,
            b.reason !== 'manual' && b.reason !== 'external' ? badge(r.label, r.color) : null,
            b.reason === 'external' ? badge('Not made by spawnpoint', '', 'file') : null,
            b.scope === 'full' ? badge('Whole server', 'orange', 'server') : null,
            b.warning ? h('span.warn', { 'data-tip': b.warning }, icon('alert')) : null),
          h('div.sub.row.wrap.meta',
            h('span', { 'data-tip': dateTime(b.created) }, new Date(b.created).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })),
            h('span.sep-dot'), h('span.num', bytes(b.size)),
            b.mcVersion ? [h('span.sep-dot'), h(`span${versionMismatch ? '.warn' : ''}`, { 'data-tip': versionMismatch ? `Made on ${b.mcVersion}; the server now runs ${ctx.status.version}` : null }, b.mcVersion)] : null,
            b.duration >= 1000 ? [h('span.sep-dot'), h('span', { 'data-tip': 'How long the backup took' }, duration(b.duration, { short: true }))] : null,
            h('span.sep-dot'),
            h('span.where', where.map(([ic, name]) => h('span.loc', { 'data-tip': ic === 'server' ? `Stored on ${name} (the server)` : `Copy on ${name} (this dashboard's machine)` }, icon(ic), name))),
            h('span.file.mono.ellipsis', { 'data-tip': b.file }, b.file))),
        h('div.row.actions',
          btn('Restore', { size: 'sm', icon: 'undo', onclick: () => restoreDialog(b) }),
          iconBtn('moreV', 'More', (e) => menu(e.currentTarget, [
            { label: 'Restore as a new world', icon: 'plus', onclick: () => newWorldDialog(b) },
            { label: 'Download', icon: 'download', onclick: () => { location.href = `${ctx.api.base}/backups/${encodeURIComponent(b.file)}/download`; } },
            '-',
            { label: b.pinned ? 'Unpin' : 'Pin (never auto-delete)', icon: 'pin', onclick: () => update(b, { pinned: !b.pinned }, b.pinned ? 'Unpinned' : 'Pinned: retention will keep it') },
            { label: 'Rename', icon: 'edit', onclick: () => rename(b) },
            data.sameMachine ? null : b.where === 'host' ? { label: `Copy to ${data.dashboardHost}`, icon: 'monitor', onclick: () => mirrorOne(b) }
              : b.where === 'local' ? { label: `Copy back to ${data.host}`, icon: 'server', onclick: () => toHost(b) } : null,
            { label: 'Copy file name', icon: 'copy', onclick: () => copy(b.file, 'File name copied') },
            '-',
            { label: 'Delete…', icon: 'trash', danger: true, onclick: () => remove(b) },
          ]))));
    }

    // ---------- actions ----------
    async function update(b, patch, msg) {
      await ctx.api.put(`/backups/${encodeURIComponent(b.file)}`, patch);
      toast.ok(msg); load();
    }
    async function rename(b) {
      const v = await prompt({ title: 'Rename backup', label: 'Label', value: b.label || '', placeholder: 'e.g. Before the big build', hint: 'Only the label changes; the file keeps its name.', validate: (x) => (x.length > 80 ? 'Keep it under 80 characters' : null) });
      if (v === null) return;
      await update(b, { label: v.trim() }, 'Renamed');
    }
    async function remove(b) {
      let where = 'all';
      const body = h('div.bkd',
        h('p', `"${titleOf(b)}" from ${dateTime(b.created)} (${bytes(b.size)}) will be deleted. This can't be undone.`),
        b.pinned ? callout('warn', 'pin', 'This backup is pinned', 'You pinned it so it would be kept.') : null,
        b.where === 'both' ? field('Delete which copy?', seg([{ value: 'all', label: 'Both copies' }, { value: 'host', label: `Only on ${data.host}` }, { value: 'local', label: `Only on ${data.dashboardHost}` }], 'all', (v) => { where = v; })) : null,
        data.backups.length === 1 ? callout('danger', 'alert', 'This is your only backup', 'After this there is nothing to roll back to.') : null);
      if (!(await confirm({ title: 'Delete this backup?', message: body, confirm: 'Delete', danger: true }))) return;
      await ctx.api.del(`/backups/${encodeURIComponent(b.file)}?where=${where}`);
      toast.ok('Backup deleted'); load();
    }
    async function mirrorOne(b) {
      toast(`Copying to ${data.dashboardHost}…`);
      try { await ctx.api.post(`/backups/${encodeURIComponent(b.file)}/mirror`); toast.ok(`Copied to ${data.dashboardHost}`); } catch (e) { toast.error('Copy failed', { sub: e.message }); }
      load();
    }
    async function toHost(b) {
      toast(`Copying to ${data.host}…`);
      try { await ctx.api.post(`/backups/${encodeURIComponent(b.file)}/to-host`); toast.ok(`Copied back to ${data.host}`); } catch (e) { toast.error('Copy failed', { sub: e.message }); }
      load();
    }

    function createDialog() {
      if (ctx.status?.busy) { toast.error(`Busy: ${ctx.status.busy}`, { sub: 'Wait until it finishes.' }); return; }
      let scope = data?.settings?.scope || 'world';
      const label = h('input.input', { placeholder: 'Optional, e.g. Before the End fight', maxlength: 80 });
      const online = ctx.status?.service?.state === 'active';
      const m = modal({
        title: 'Back up now', icon: 'archive',
        body: h('div.col.bkd',
          field('Label', label, 'Helps you find it later. Leave empty for a plain timestamp.'),
          field('What to include', seg([{ value: 'world', label: 'World only', icon: 'globe' }, { value: 'full', label: 'Whole server', icon: 'server' }], scope, (v) => { scope = v; }),
            'Whole server adds server.properties, the whitelist, operators, bans, mods and their config.'),
          callout('info', 'info', null, online ? 'Players can keep playing. The world is saved first and auto-save pauses until the archive is written.' : 'The server is offline, so the files are archived as they are.')),
        foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close() }), btn('Back up now', { kind: 'primary', icon: 'archive', onclick: () => { close(); run(); } })],
      });
      label.addEventListener('keydown', (e) => { if (e.key === 'Enter') { m.close(); run(); } });
      async function run() {
        renderProgress({ op: 'backup', stage: 'preparing', pct: null });
        try {
          const r = await ctx.api.post('/backups', { label: label.value.trim(), scope });
          if (r.mirrorError) toast.error(`Saved, but the copy to ${data.dashboardHost} failed`, { sub: r.mirrorError });
          if (r.pruned?.length) toast(`Removed ${plural(r.pruned.length, 'old backup')} (retention)`);
        } catch (e) { toast.error('Backup failed', { sub: e.message }); renderProgress(null); }
        load();
      }
    }

    function stageList(op, opts) {
      const stages = STAGES[op].filter(([k]) => opts.include?.includes(k) ?? true);
      const items = stages.map(([k, l]) => h('li', { dataset: { stage: k } }, h('span.st'), h('span', l), h('span.grow'), h('span.small.dim.num')));
      const el2 = h('ol.stages', items);
      let reached = -1;
      el2.update = (p) => {
        const i = stages.findIndex(([k]) => k === p.stage);
        if (i >= 0) reached = Math.max(reached, i);
        items.forEach((li, j) => {
          li.className = p.done ? 'done' : j < reached ? 'done' : j === reached ? (p.error ? 'failed' : 'now') : '';
          li.lastChild.textContent = j === reached && !p.done && p.pct != null ? `${Math.round(p.pct)}%` : '';
        });
      };
      return el2;
    }

    function restoreDialog(b) {
      if (ctx.status?.busy) { toast.error(`Busy: ${ctx.status.busy}`, { sub: 'Wait until it finishes.' }); return; }
      const st = ctx.status || {};
      const running = st.service?.state === 'active';
      const players = st.players || [];
      const level = data.level;
      let includeFiles = false; let phase = 'ask';
      const versionMismatch = b.mcVersion && st.version && b.mcVersion !== st.version;
      const agree = h('input', { type: 'checkbox' });
      const stamp = new Date(b.created).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
      const stages = stageList('restore', { include: ['preparing', ...(b.where === 'local' ? ['uploading'] : []), 'safety', 'extracting', 'stopping', 'swapping', 'starting'] });
      const bodyEl = h('div.restore.bkd');
      const goBtn = btn('Restore this backup', { kind: 'danger solid', icon: 'undo', disabled: true, onclick: go });
      const cancelBtn = btn('Cancel', { kind: 'ghost', onclick: () => m.close() });
      agree.addEventListener('change', () => { goBtn.disabled = !agree.checked; });
      const ask = h('div.col',
        h('div.inset.summary', h('div.row', h('div.bk-icon.plain', icon(reasonOf(b).icon)), h('div.grow', h('div.strong', titleOf(b)), h('div.small.muted', `${stamp} · ${ago(b.created)} · ${bytes(b.size)}${b.mcVersion ? ' · ' + b.mcVersion : ''}`)))),
        versionMismatch ? callout('warn', 'alert', `Made on Minecraft ${b.mcVersion}, the server runs ${st.version}`, 'Older worlds are upgraded when they load; a world from a newer version usually will not load at all.') : null,
        h('div.label-text', 'What happens'),
        h('ol.steps',
          h('li', h('b', 'A safety backup'), ' of the current world is made first, so you can undo this.'),
          h('li', 'The backup is unpacked next to the server', running ? ' (it keeps running meanwhile).' : '.'),
          running ? h('li', h('b', 'The server stops'), players.length ? ` and ${plural(players.length, 'player')} online ${players.length === 1 ? 'is' : 'are'} disconnected.` : ' (nobody is online).') : null,
          h('li', 'The current world folder is renamed to ', h('code', `${level}.pre-restore-…`), ' and kept.'),
          h('li', 'The backup becomes ', h('code', level), running ? ' and the server starts again.' : '. Start the server when you are ready.')),
        b.where === 'local' ? callout('info', 'monitor', null, `This copy only exists on ${data.dashboardHost}; it is copied to ${data.host} first.`) : null,
        b.scope === 'full' ? h('label.check', h('input', { type: 'checkbox', onchange: (e) => { includeFiles = e.target.checked; } }),
          h('span', h('b', 'Also restore server files'), h('span.small.muted.block', 'server.properties, whitelist, operators, bans, mods and config from the backup. The current ones are kept in a spawnpoint-pre-restore folder.'))) : null,
        h('label.check.agree', agree, h('span', `Everything built since ${stamp} will be rolled back (it stays in the safety backup).`)));
      clear(bodyEl, ask);
      const m = modal({ title: 'Restore a backup', icon: 'undo', wide: true, body: bodyEl, foot: [cancelBtn, goBtn], dismiss: true, onClose: () => { restoreWatch = null; } });
      async function go() {
        phase = 'run';
        clear(bodyEl, h('div.col', h('p', 'Restoring ', h('b', titleOf(b)), '. You can close this window; the restore keeps going and shows its progress at the top of the page.'), stages));
        goBtn.remove(); cancelBtn.textContent = 'Close';
        restoreWatch = (p) => { if (p && (p.op === 'restore' || !p.op)) stages.update(p); };
        stages.update({ stage: 'preparing' });
        try {
          const r = await ctx.api.post(`/backups/${encodeURIComponent(b.file)}/restore`, { mode: 'replace', includeServerFiles: includeFiles });
          phase = 'done'; stages.update({ done: true });
          bodyEl.append(callout('ok', 'checkCircle', 'Restored', h('div', 'The previous world is kept as ', h('code', r.keptAs?.[0] || '—'), r.safety ? [' and in the safety backup ', h('code', r.safety)] : null, '.', r.restarted ? ' The server is starting.' : '')));
          toast.ok('Backup restored');
        } catch (e) {
          phase = 'failed';
          bodyEl.append(callout('danger', 'xCircle', 'The restore did not finish', h('div', e.message, h('div.small.muted', 'If it stopped after the safety backup, your current world was not touched.'))));
        }
        restoreWatch = null; load();
      }
    }

    function newWorldDialog(b) {
      if (ctx.status?.busy) { toast.error(`Busy: ${ctx.status.busy}`, { sub: 'Wait until it finishes.' }); return; }
      const d = new Date(b.created);
      const pad = (n) => String(n).padStart(2, '0');
      const name = h('input.input.mono', { value: `${data.level}-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`, maxlength: 64 });
      const err = h('div.hint.bad');
      let switchTo = false;
      const running = ctx.status?.service?.state === 'active';
      const m = modal({
        title: 'Restore as a new world', icon: 'plus',
        body: h('div.col.bkd',
          h('p', 'Unpacks the backup into its own world folder. Your current world is not touched, and you can switch between them on the World page.'),
          field('Folder name', name, 'Letters, digits, spaces, dots, dashes and underscores.'), err,
          h('label.check', h('input', { type: 'checkbox', onchange: (e) => { switchTo = e.target.checked; } }),
            h('span', h('b', 'Switch to it right away'), h('span.small.muted.block', running ? 'Restarts the server with the restored world.' : 'The server uses it the next time it starts.')))),
        foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close() }), btn('Restore as new world', { kind: 'primary', icon: 'plus', onclick: go })],
      });
      async function go() {
        const v = name.value.trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/.test(v)) { err.textContent = 'Use letters, digits, spaces, dots, dashes or underscores.'; return; }
        try {
          const r = await ctx.api.post(`/backups/${encodeURIComponent(b.file)}/restore`, { mode: 'new', name: v, switchTo });
          m.close();
          toast.ok(`Restored as "${r.world}"`, { sub: switchTo ? 'The server now uses it.' : 'Switch to it on the World page.' });
          load();
        } catch (e) { err.textContent = e.message; }
      }
    }

    async function upload(f) {
      if (!/\.(zip|tar|tar\.gz|tgz|tar\.zst|tar\.xz|tar\.bz2)$/i.test(f.name)) { toast.error('Not a world archive', { sub: 'Upload a .zip, .tar.gz, .tar.zst, .tar.xz or .tar file.' }); return; }
      const bar = h('div.meter', h('i', { style: { width: '0%' } }));
      const status = h('div.small.muted', `Uploading ${f.name} (${bytes(f.size)})…`);
      const m = modal({ title: 'Upload a world', icon: 'upload', body: h('div.col', status, bar), dismiss: false });
      try {
        const r = await ctx.api.upload(`/backups/upload?name=${encodeURIComponent(f.name)}`, f, {
          onProgress: (x) => { bar.firstChild.style.width = `${x * 100}%`; if (x >= 1) status.textContent = 'Checking the archive for a world…'; },
        });
        m.close();
        await load();
        const b = data.backups.find((x) => x.file === r.file);
        const next = modal({
          title: 'World uploaded', icon: 'checkCircle',
          body: h('div.col', h('p', `${f.name} is stored with your backups (pinned, so retention keeps it). What do you want to do with it?`)),
          foot: (close) => [btn('Keep it for later', { kind: 'ghost', onclick: () => close() }),
            btn('Import as a new world', { icon: 'plus', onclick: () => { close(); newWorldDialog(b); } }),
            btn('Replace the current world', { kind: 'primary', icon: 'undo', onclick: () => { close(); restoreDialog(b); } })],
        });
        void next;
      } catch (e) { m.close(); toast.error('Upload failed', { sub: e.message }); }
    }

    // ---------- settings side ----------
    function renderSide() {
      const s = data.settings;
      const keepLast = h('input.input.sm.num', { type: 'number', min: 0, max: 10000, value: s.keepLast });
      const keepDays = h('input.input.sm.num', { type: 'number', min: 0, max: 3650, value: s.keepDays });
      const preview = h('div.small.muted.preview');
      const saveBtn = btn('Save', { size: 'sm', kind: 'primary', disabled: true, onclick: async () => {
        const next = await ctx.api.put('/backups/settings', { keepLast: keepLast.value, keepDays: keepDays.value });
        data.settings = next;
        const r = await ctx.api.post('/backups/retention/apply');
        toast.ok('Retention saved', { sub: r.deleted.length ? `Removed ${plural(r.deleted.length, 'old backup')}` : undefined });
        load();
      } });
      const refresh = debounce(async () => {
        saveBtn.disabled = Number(keepLast.value) === s.keepLast && Number(keepDays.value) === s.keepDays;
        const kl = Number(keepLast.value) || 0; const kd = Number(keepDays.value) || 0;
        if (!kl && !kd) { preview.textContent = 'Keeps every backup forever. Watch the free space.'; return; }
        try {
          const r = await ctx.api.post('/backups/retention/preview', { keepLast: kl, keepDays: kd });
          preview.textContent = r.victims.length ? `With these numbers ${plural(r.victims.length, 'backup')} would be deleted now.` : 'Nothing would be deleted right now.';
          preview.className = `small preview ${r.victims.length ? 'warn' : 'muted'}`;
        } catch { /* ignore */ }
      }, 250);
      keepLast.addEventListener('input', refresh); keepDays.addEventListener('input', refresh);
      refresh();

      const missing = data.backups.filter((b) => b.where === 'host').length;
      const mirrorCard = data.sameMachine ? null : card(`Copy on ${data.dashboardHost}`, { icon: 'monitor', actions: switchEl(s.mirror, async (on) => {
        data.settings = await ctx.api.put('/backups/settings', { mirror: on });
        toast.ok(on ? `New backups are copied to ${data.dashboardHost}` : 'Copies turned off');
        renderHealth(); renderSide();
      }) },
      h('p.small.muted', `After every backup, a copy is downloaded to ${data.dashboardHost}, the machine running this dashboard. If ${data.host}'s disk dies, your worlds survive. Restoring a copy that only exists here uploads it back first.`),
      h('div.kv.small', h('dt', 'Folder'), h('dd.mono', data.local.dir), h('dt', 'Copies'), h('dd', `${data.local.count} · ${bytes(data.local.size)}`),
        data.local.disk ? [h('dt', 'Free'), h('dd', bytes(data.local.disk.free))] : null),
      missing ? h('div', { style: { marginTop: '12px' } }, btn(`Copy ${plural(missing, 'missing backup')} now`, { size: 'sm', icon: 'download', onclick: async () => {
        try { const r = await ctx.api.post('/backups/mirror-all'); toast.ok(`Copied ${plural(r.copied.length, 'backup')}`); } catch (e) { toast.error('Copy failed', { sub: e.message }); }
        load();
      } })) : null);

      const used = data.disk ? data.disk.total - data.disk.free : 0;
      clear(sideEl,
        card('Keep', { icon: 'history', sub: 'Old backups are deleted after each new one' },
          h('div.col',
            h('div.field.inline', h('label', 'Newest backups to keep'), keepLast),
            h('div.field.inline', h('label', 'Also keep everything from the last … days'), keepDays),
            h('div.hint.small.dim', '0 turns a rule off. Pinned, uploaded and backups not made by spawnpoint are never deleted automatically.'),
            h('div.row.between', preview, saveBtn))),
        mirrorCard,
        card('Default contents', { icon: 'layers' },
          seg([{ value: 'world', label: 'World only' }, { value: 'full', label: 'Whole server' }], s.scope, async (v) => { data.settings = await ctx.api.put('/backups/settings', { scope: v }); toast.ok(v === 'full' ? 'Backups include the whole server' : 'Backups include only the world'); }),
          h('p.small.muted', { style: { margin: '10px 0 0' } }, 'Used by scheduled backups and as the preset for "Back up now".')),
        card(`On ${data.host}`, { icon: 'server' },
          h('div.kv.small', h('dt', 'Folder'), h('dd.mono', data.dir), data.disk ? [h('dt', 'Disk'), h('dd', `${bytes(data.disk.free)} free of ${bytes(data.disk.total)}`)] : null),
          data.disk ? h('div', { style: { marginTop: '10px' } }, meter((used / data.disk.total) * 100, used / data.disk.total > 0.9 ? 'red' : used / data.disk.total > 0.8 ? 'gold' : '')) : null));
    }

    ctx.on('status', (s) => { if (!s.busy && data && progressEl.firstChild && !data.active) { /* stale bar cleared on next event */ } });
    ctx.on('schedule', () => reload());

    await load();
    if (ctx.query.get('new') === '1') { createDialog(); history.replaceState(null, '', `/${ctx.sid}/backups`); }
    const timer = setInterval(() => { if (data && !document.hidden) { renderHealth(); } }, 60000);
    return () => clearInterval(timer);
  },
};
