// Versions: what the server runs, what's out, a compatibility check for a target version, and the guided change
// (backup → stop → install → mods → start → verify) with rollback.
import { h, clear, icon, btn, badge, callout, confirm, empty, skeleton, toast, ago, dateTime, useCss, menu } from '/js/ui.js';
import { contentCss, modIcon, jobView, loaderName } from './_content.js';

const olderLoader = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0); return false; };

export default {
  async mount(el, ctx) {
    contentCss(); useCss('/css/pages/versions.css');
    el.classList.add('pg-content', 'pg-versions');
    let data = null; let alive = true;
    const sel = { mc: null, loader: null, snapshots: false, opts: { backup: true, updateMods: true, disableMissing: true, start: true } };
    let compatSeq = 0;

    const top = h('div.grid.cx-v-top');
    const jobCard = h('div.card.hidden', h('div.card-head', icon('activity'), h('h2', 'Progress')), h('div.body'));
    const jv = jobView({ onRollback: () => rollback(), onClose: () => { jobCard.classList.add('hidden'); dismissed = data?.job?.id; } });
    jobCard.querySelector('.body').append(jv);
    let dismissed = null;
    const change = h('div.card');
    const historyCard = h('div.card');
    el.append(h('div.col.cx-v', top, jobCard, change, historyCard));
    clear(top, h('div.card.card-pad', skeleton(4, 18)), h('div.card.card-pad', skeleton(4, 18)));

    async function load(fresh) {
      data = await ctx.api.get(`/versions${fresh ? '?fresh=1' : ''}`);
      if (!alive) return;
      renderTop(); renderHistory(); renderJob(data.job);
      if (!sel.mc) { sel.mc = data.current.mc; }
      renderChange();
    }

    // ---------- current ----------
    function renderTop() {
      const c = data.current; const a = data.available;
      const rel = a.games.find((g) => g.version === c.mc);
      const loaderLatest = a.latest?.loader;
      const running = c.running;
      const cards = [
        h('div.card.cx-v-cur',
          h('div.cx-v-cur-grid',
            h('div.cx-v-cell', h('div.cx-kicker', icon('box'), 'Minecraft'), h('div.cx-big', c.mc || 'Unknown'),
              h('div.small.muted', rel?.released ? `Released ${new Date(rel.released).toLocaleDateString(undefined, { dateStyle: 'medium' })}` : c.mc ? '' : 'Couldn’t tell from the server jar'),
              rel && !rel.stable ? badge('Snapshot', 'gold') : null),
            h('div.cx-v-cell', h('div.cx-kicker', icon('layers'), 'Mod loader'), h('div.cx-big', c.loader ? `${loaderName(c.loader)}` : 'Vanilla'),
              h('div.small.muted', c.loaderVersion ? `Loader ${c.loaderVersion}${c.loader === 'fabric' && loaderLatest === c.loaderVersion ? ' · newest' : ''}` : c.loader ? '' : 'No mods possible')),
            h('div.cx-v-cell', h('div.cx-kicker', icon('cpu'), 'Java'), h('div.cx-big', c.java?.major ? String(c.java.major) : '?'),
              h('div.small.muted.ellipsis', { 'data-tip': c.java?.path || '' }, c.java?.version ? `${c.java.version}${c.java.vendor ? ` · ${c.java.vendor.replace(/Runtime Environment\s*/i, '').replace(/\s*\(.*$/, '').replace(/[-\s]v?\d[\w.+-]*$/, '')}` : ''}` : 'Not found'))),
          h('div.cx-v-meta',
            c.jar ? h('span', { 'data-tip': 'The jar the start command runs' }, icon('file'), h('code', c.jar)) : null,
            c.installer ? h('span', { 'data-tip': 'Fabric server launcher version' }, icon('package'), `launcher ${c.installer}`) : null,
            running ? h('span', icon('play'), `running ${running.mc}${running.loaderVersion ? ` · Fabric ${running.loaderVersion}` : ''}`) : h('span', icon('stop'), 'not running'),
            iconBtn('refresh', 'Check again', () => load(true))),
          ...c.notes.map((n) => callout('warn', 'alert', null, n)),
          c.pendingRestart ? callout('warn', 'restart', 'Restart to switch', ` The server still runs ${running.mc}${running.loaderVersion ? ` with Fabric ${running.loaderVersion}` : ''}; it starts ${c.mc}${c.loaderVersion ? ` with Fabric ${c.loaderVersion}` : ''} next time.`) : null),
      ];
      const ups = [];
      if (data.updates?.mc) ups.push(h('div.cx-v-up', icon('sparkles'), h('div.grow', h('div.strong', `Minecraft ${data.updates.mc} is out`), h('div.small.muted', 'Check which mods are ready before you switch.')), btn('Review', { size: 'sm', kind: 'primary', onclick: () => pick(data.updates.mc) })));
      if (data.updates?.loader) ups.push(h('div.cx-v-up', icon('arrowUp'), h('div.grow', h('div.strong', `Fabric loader ${data.updates.loader}`), h('div.small.muted', `You have ${c.loaderVersion}. Loader updates are small and safe: mods stay as they are.`)), btn('Review', { size: 'sm', onclick: () => pick(c.mc, data.updates.loader) })));
      if (!ups.length && c.loader === 'fabric' && !a.error) ups.push(h('div.cx-v-up.ok', icon('checkCircle'), h('div.grow', h('div.strong', 'Up to date'), h('div.small.muted', `Newest stable Minecraft and Fabric loader.`))));
      if (a.error) ups.push(callout('warn', 'wifi', "Can't reach Fabric's version list", ` ${a.error}`));
      if (c.loader && !['fabric'].includes(c.loader)) ups.push(callout('info', 'info', `${loaderName(c.loader)} server`, ' Version changes here work for Fabric servers. For this one, use its own installer.'));
      cards.push(h('div.card', h('div.card-head', icon('bell'), h('h2', 'Updates')), h('div.body.col', ups)));
      clear(top, cards);
    }
    const iconBtn = (ic, title, fn) => btn('', { icon: ic, kind: 'ghost', size: 'sm', title, onclick: fn });

    function pick(mc, loader = null) {
      sel.mc = mc; sel.loader = loader;
      const g = data.available.games.find((x) => x.version === mc);
      if (g && !g.stable) sel.snapshots = true;
      renderChange();
      change.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    // ---------- change ----------
    let compatEl, loaderSel, summaryEl, goBtn, optsEl;
    function renderChange() {
      if (!data) return;
      const c = data.current;
      const games = data.available.games.filter((g) => sel.snapshots || g.stable || g.version === sel.mc || g.version === c.mc);
      if (c.loader && c.loader !== 'fabric') { clear(change, h('div.card-head', icon('tag'), h('h2', 'Change version')), h('div.body', empty('tag', `Not available for ${loaderName(c.loader)}`, 'spawnpoint changes versions of Fabric servers.'))); return; }
      const mcSel = h('select.input', { 'aria-label': 'Minecraft version', onchange: () => { sel.mc = mcSel.value; sel.loader = null; renderChange(); } },
        h('optgroup', { label: 'Releases' }, games.filter((g) => g.stable).map((g) => h('option', { value: g.version, selected: g.version === sel.mc }, `${g.version}${g.version === c.mc ? ' (current)' : g.version === data.available.latest.release ? ' (newest)' : ''}`))),
        sel.snapshots ? h('optgroup', { label: 'Snapshots & pre-releases' }, games.filter((g) => !g.stable).slice(0, 80).map((g) => h('option', { value: g.version, selected: g.version === sel.mc }, `${g.version}${g.version === c.mc ? ' (current)' : ''}`))) : null);
      const snapCb = h('input', { type: 'checkbox', checked: sel.snapshots, onchange: () => { sel.snapshots = snapCb.checked; renderChange(); } });
      loaderSel = h('select.input', { 'aria-label': 'Fabric loader version', disabled: true }, h('option', 'Loading…'));
      compatEl = h('div.col');
      summaryEl = h('div.cx-v-summary');
      goBtn = btn('Change version', { kind: 'primary', icon: 'arrowRight', onclick: start, disabled: true });
      optsEl = h('div.cx-v-opts');
      const busy = data.job?.state === 'running';
      clear(change,
        h('div.card-head', icon('tag'), h('div', h('h2', 'Change version'), h('div.sub', 'Pick a version: spawnpoint checks your mods first and does the rest.'))),
        h('div.body.col',
          h('div.cx-v-pickers',
            h('div.field', h('label', 'Minecraft'), mcSel, h('label.cx-check.small', snapCb, 'Show snapshots')),
            h('div.field', h('label', 'Fabric loader'), loaderSel, h('div.hint', 'Newest stable is picked for you. Mods rarely care about the loader version.'))),
          summaryEl, compatEl, optsEl,
          h('div.row.cx-v-go', goBtn, busy ? h('span.small.muted', 'A change is running…') : null)));
      loadLoaders();
    }

    async function loadLoaders() {
      const mc = sel.mc; const c = data.current;
      try {
        const list = await ctx.api.get(`/versions/loaders?mc=${encodeURIComponent(mc)}`);
        if (mc !== sel.mc || !alive) return;
        if (!list.length) { clear(loaderSel, h('option', 'Fabric doesn’t support this version')); loaderSel.disabled = true; renderPlan(); return; }
        const best = list.find((l) => l.stable)?.version || list[0].version;
        if (!sel.loader || !list.some((l) => l.version === sel.loader)) sel.loader = mc === c.mc && c.loaderVersion && list.some((l) => l.version === c.loaderVersion) && !data.updates?.loader ? c.loaderVersion : best;
        if (mc === c.mc && data.updates?.loader && !sel.loaderTouched) sel.loader = sel.loader || best;
        clear(loaderSel, list.slice(0, 40).map((l) => h('option', { value: l.version, selected: l.version === sel.loader }, `${l.version}${l.version === best ? ' (newest stable)' : !l.stable ? ' (beta)' : ''}${l.version === c.loaderVersion ? ' · current' : ''}`)));
        loaderSel.disabled = false;
        loaderSel.onchange = () => { sel.loader = loaderSel.value; sel.loaderTouched = true; renderPlan(); };
      } catch (e) { clear(loaderSel, h('option', 'Couldn’t load')); toast.error(e.message); }
      renderPlan();
    }

    let compat = null;
    async function renderPlan() {
      const c = data.current; const mc = sel.mc; const lv = sel.loader;
      const sameMc = mc === c.mc; const sameAll = sameMc && lv === c.loaderVersion && c.loader === 'fabric';
      const g = data.available.games;
      const downgrade = g.findIndex((x) => x.version === mc) > g.findIndex((x) => x.version === c.mc) && g.findIndex((x) => x.version === c.mc) >= 0;
      clear(summaryEl, h('div.cx-v-path',
        h('span.cx-v-ver', `${c.mc || '?'}`, h('small', `Fabric ${c.loaderVersion || '–'}`)), icon('arrowRight'),
        h(`span.cx-v-ver${sameAll ? '' : '.to'}`, mc, h('small', `Fabric ${lv || '–'}`)),
        sameAll ? badge('Current', '') : downgrade ? badge('Downgrade', 'red', 'alert') : sameMc ? (olderLoader(lv, c.loaderVersion) ? badge('Older loader', 'gold') : badge('Loader update', 'blue')) : badge('Update', 'green', 'arrowUp')));
      goBtn.disabled = sameAll || !lv || data.job?.state === 'running';
      clear(goBtn, icon('arrowRight'), sameAll ? 'Already on this version' : sameMc ? `Switch to Fabric ${lv}` : `Switch to Minecraft ${mc}`);
      renderOpts(downgrade, sameMc);
      optsEl.classList.toggle('hidden', sameAll); goBtn.parentElement?.classList.toggle('hidden', sameAll);
      if (sameAll) { compat = null; clear(compatEl, h('div.small.muted', 'This is what the server runs now. Pick another Minecraft version or loader above.')); return; }
      const my = ++compatSeq;
      clear(compatEl, h('div.row.small.muted', h('span.spinner'), sameMc ? `Checking your mods against Fabric ${lv}…` : `Checking your mods against Minecraft ${mc}…`));
      try {
        compat = await ctx.api.get(`/versions/compat?mc=${encodeURIComponent(mc)}&loader=${encodeURIComponent(lv || '')}`);
        if (my !== compatSeq || !alive) return;
        if (sameMc) { const n = needsCallout(compat); clear(compatEl, n || callout('ok', 'checkCircle', 'Mods stay as they are', ' Only the Fabric loader changes and every mod accepts it.')); compat = null; return; }
        renderCompat(compat, downgrade);
      } catch (e) { if (my === compatSeq) clear(compatEl, callout('warn', 'alert', "Couldn't check mods", ` ${e.message}`)); }
    }

    // Mods whose fabric.mod.json asks for another loader/Minecraft version: Fabric refuses to start with them.
    function needsCallout(cp) {
      if (!cp.needs?.length) return null;
      return callout('danger', 'alert', `${cp.needs.length === 1 ? '1 mod won’t' : `${cp.needs.length} mods won’t`} accept this`, h('div',
        h('ul.cx-plain', cp.needs.map((n) => h('li', h('b', n.name), ` needs ${n.what} ${n.range}`))),
        h('div.small', { style: { marginTop: '6px' } }, 'Fabric refuses to start the server with them. Pick a newer loader, or go ahead and roll back if it fails.')));
    }

    function renderCompat(cp, downgrade) {
      const STATUS = {
        ok: { label: 'Works', color: 'green', ic: 'check' }, likely: { label: 'Likely works', color: 'green', ic: 'check' }, update: { label: 'Will update', color: 'blue', ic: 'arrowUp' },
        missing: { label: 'No build: disabled', color: 'red', ic: 'x' }, unknown: { label: 'Unknown', color: 'gold', ic: 'info' },
      };
      const order = { missing: 0, unknown: 1, likely: 2, update: 3, ok: 4 };
      const rows = [...cp.rows].sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name));
      const items = [];
      if (downgrade) items.push(callout('danger', 'alert', `Going back from ${cp.from} to ${cp.mc}`, ' Worlds can’t be moved to an older Minecraft version: blocks, items or whole chunks may be lost or the world may refuse to load. A backup is made first and you’ll have to type the version to confirm. Restoring that backup is the only way back.'));
      if (cp.javaNeeded && cp.java?.major && cp.java.major !== cp.javaNeeded && cp.javaAuto) items.push(callout('info', 'cpu', `Java ${cp.javaNeeded} comes along`, ` Minecraft ${cp.mc} is made for Java ${cp.javaNeeded}; the server uses Java ${cp.java.major}. It is switched for this server only, and downloaded if the host doesn’t have it.`));
      else if (cp.javaNeeded && cp.java?.major && cp.java.major < cp.javaNeeded) items.push(callout('danger', 'cpu', `Minecraft ${cp.mc} needs Java ${cp.javaNeeded}`, ` The server uses Java ${cp.java.major}. Install a newer Java and point the start command at it first, or the server won’t start.`));
      if (cp.offline) items.push(callout('warn', 'wifi', "Can't reach Modrinth", ' Mod compatibility is unknown right now.'));
      const nc = needsCallout(cp); if (nc) items.push(nc);
      const total = cp.rows.length;
      items.push(h('div.cx-v-counts',
        h('div', h('b.ok', String(cp.counts.ok + (cp.counts.likely || 0))), ' work as is', cp.counts.likely ? h('span.dim', { 'data-tip': 'Tagged for another patch release of this version on Modrinth. Those almost always work.' }, ` (${cp.counts.likely} likely)`) : null),
        h('div', h('b.blue', String(cp.counts.update)), ' will be updated'),
        h('div', h('b.bad', String(cp.counts.missing)), ' have no build yet'),
        h('div', h('b.warn', String(cp.counts.unknown)), ' unknown'),
        cp.disabled ? h('div.dim', `${cp.disabled} disabled mods ignored`) : null));
      if (cp.counts.missing) items.push(callout('warn', 'alert', `${cp.counts.missing} mod${cp.counts.missing === 1 ? '' : 's'} won’t come along`, ' They get disabled (not deleted) so the server can start. Turn them back on once their authors release a build for this version.'));
      if (!total) items.push(h('div.small.muted', 'No mods installed, so nothing to check.'));
      else items.push(h('div.cx-table-wrap', h('table.table.cx-v-table', h('thead', h('tr', h('th', 'Mod'), h('th', 'Now'), h('th', `On ${cp.mc}`), h('th', ''))),
        h('tbody', rows.map((r) => {
          const st = STATUS[r.status];
          return h('tr', h('td', h('div.row', modIcon(r.icon, r.name, 'sm'), h('div.ellipsis', h('div.strong.ellipsis', r.name), h('div.small.dim.ellipsis', r.file, r.update && r.status === 'update' ? h('span.cx-v-to', `→ ${r.update.versionNumber}`) : null)))),
            h('td.small.mono', r.version || '–'),
            h('td.small', r.update && r.status === 'update' ? h('span.mono', r.update.versionNumber) : h('span.dim', r.status === 'ok' || r.status === 'likely' ? 'same file' : r.status === 'missing' ? 'disabled' : '–')),
            h('td', h('span', { 'data-tip': r.note }, badge(st.label, st.color, st.ic))));
        })))));
      clear(compatEl, items);
    }

    function renderOpts(downgrade, sameMc) {
      const o = sel.opts;
      if (downgrade) o.backup = true;
      const cb = (key, label, hint, { disabled } = {}) => {
        const input = h('input', { type: 'checkbox', checked: o[key], disabled, onchange: () => { o[key] = input.checked; } });
        return h('label.cx-check', input, h('div', h('div', label), hint ? h('div.small.dim', hint) : null));
      };
      clear(optsEl,
        cb('backup', 'Back up first', downgrade ? 'Required when going back to an older version.' : 'World, mods and config, so you can always go back.', { disabled: downgrade }),
        sameMc ? null : cb('updateMods', 'Update mods that have a build', 'Old jars are kept for rollback.'),
        sameMc ? null : cb('disableMissing', 'Disable mods without a build', 'Otherwise the server would refuse to start.'),
        cb('start', 'Start the server afterwards and check it works', ctx.status?.service?.state === 'active' ? 'It’s running now, so it restarts either way.' : 'Leave off to keep it stopped.', { disabled: ctx.status?.service?.state === 'active' }));
    }

    async function start() {
      const c = data.current; const mc = sel.mc; const lv = sel.loader;
      const g = data.available.games;
      const downgrade = mc !== c.mc && g.findIndex((x) => x.version === mc) > g.findIndex((x) => x.version === c.mc);
      const players = ctx.status?.players?.length || 0;
      const what = mc === c.mc ? `Fabric loader ${c.loaderVersion} → ${lv}` : `Minecraft ${c.mc} → ${mc}`;
      const steps = [sel.opts.backup ? 'back up the world, mods and config' : null, ctx.status?.service?.state === 'active' ? `stop the server${players ? ` (${players} online get kicked)` : ''}` : null,
        `install ${mc === c.mc ? `Fabric ${lv}` : `Minecraft ${mc} with Fabric ${lv}`}`,
        compat && mc !== c.mc ? [compat.counts.update && sel.opts.updateMods ? `update ${compat.counts.update} mod${compat.counts.update === 1 ? '' : 's'}` : null, compat.counts.missing && sel.opts.disableMissing ? `disable ${compat.counts.missing}` : null].filter(Boolean).join(' and ') || null : null,
        sel.opts.start || ctx.status?.service?.state === 'active' ? 'start it and wait until it’s up' : null].filter(Boolean);
      const ok = await confirm({
        title: downgrade ? `Downgrade to Minecraft ${mc}?` : `Switch: ${what}?`, danger: downgrade, confirm: downgrade ? 'Downgrade' : 'Start', icon: downgrade ? 'alert' : 'tag',
        typeToConfirm: downgrade ? mc : undefined,
        message: h('div', h('p', 'spawnpoint will:'), h('ol.cx-plain', steps.map((s) => h('li', s[0].toUpperCase() + s.slice(1)))),
          downgrade ? callout('danger', 'alert', 'The world may not survive this', ' Only the backup can undo it.') : h('p.small', { style: { marginTop: '10px' } }, 'If the server doesn’t come up, you get a one-click rollback.')),
      });
      if (!ok) return;
      try {
        const job = await ctx.api.post('/versions/change', { mc, loaderVersion: lv, confirm: downgrade ? mc : undefined, backup: sel.opts.backup, updateMods: sel.opts.updateMods, disableMissing: sel.opts.disableMissing, start: sel.opts.start || ctx.status?.service?.state === 'active' });
        dismissed = null; data.job = job; renderJob(job); renderPlan();
        jobCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch (e) { toast.error(e.message); }
    }

    async function rollback(id) {
      const rec = id ? data.history.find((r) => r.id === id) : data.history[0];
      if (!rec) return;
      const ok = await confirm({
        title: `Roll back to Minecraft ${rec.from.mc}?`, confirm: 'Roll back', icon: 'restart',
        message: h('div', h('p', `Puts back the previous launcher (Minecraft ${rec.from.mc}, Fabric ${rec.from.loaderVersion}) and the mods exactly as they were, then starts the server.`),
          rec.status === 'done' && rec.from.mc !== rec.to.mc ? callout('warn', 'alert', 'The server already ran the new version', ` If the world was opened on ${rec.to.mc}, going back can damage it. Restoring the backup from before the change is safer${rec.backup?.file ? ` (${rec.backup.file.split('/').pop()})` : ''}.`) : null),
      });
      if (!ok) return;
      try { const job = await ctx.api.post('/versions/rollback', { id: rec.id }); dismissed = null; data.job = job; renderJob(job); }
      catch (e) { toast.error(e.message); }
    }

    function renderJob(job) {
      if (!job || job.id === dismissed) { jobCard.classList.add('hidden'); return; }
      jobCard.classList.remove('hidden');
      jv.update(job);
    }

    // ---------- history ----------
    function renderHistory() {
      const hist = data.history || [];
      const statusBadge = (s) => ({ done: badge('Done', 'green', 'check'), failed: badge('Failed', 'red', 'x'), running: badge('Running', 'blue'), 'rolled-back': badge('Rolled back', '', 'restart') })[s] || badge(s);
      clear(historyCard, h('div.card-head', icon('history'), h('div', h('h2', 'History'), h('div.sub', 'Version changes made here. Old launcher jars and mods are kept so a change can be undone.'))),
        hist.length ? h('div.list', hist.slice(0, 12).map((r, i) => h('div.list-item',
          h('div.grow', h('div.title', r.from.mc === r.to.mc ? `Fabric ${r.from.loaderVersion} → ${r.to.loaderVersion}` : `Minecraft ${r.from.mc} → ${r.to.mc}`),
            h('div.sub', `${dateTime(r.ts)} · Fabric ${r.to.loaderVersion}${r.moved?.length ? ` · ${r.moved.length} mods updated` : ''}${r.disabled?.length ? ` · ${r.disabled.length} disabled` : ''}${r.failure?.reason ? ` · ${r.failure.reason.split('\n')[0].slice(0, 90)}` : ''}`)),
          statusBadge(r.status),
          i === 0 && r.status !== 'rolled-back' && r.status !== 'running' && (r.jarOld || r.moved?.length || r.disabled?.length) ? btn('Roll back', { size: 'sm', icon: 'restart', onclick: () => rollback(r.id) }) : null)))
          : h('div.body', h('div.small.muted', 'No changes yet.')));
    }

    ctx.on('versions-progress', (job) => {
      if (!data) return;
      data.job = job; renderJob(job);
      if (job.state !== 'running') { load(true).catch(() => {}); if (job.state === 'done') toast.ok(job.kind === 'rollback' ? 'Rolled back' : 'Version changed', { sub: job.title }); else toast.error('Version change failed', { sub: job.error || '' }); }
    });

    try { await load(); }
    catch (e) { clear(el, empty('alert', "Couldn't read the server version", e.message, btn('Try again', { icon: 'refresh', onclick: () => location.reload() }))); }
    return () => { alive = false; };
  },
};
