// Profiles: separate server setups (world + mods + settings + whitelist + version) that share one address.
import { h, clear, icon, btn, iconBtn, menu, toast, confirm, modal, prompt, empty, skeleton, head, bytes, ago, useCss, plural, callout } from '/js/ui.js';

export const PROFILE_COLORS = { orange: '#ff8c1a', gold: '#f5a524', red: '#e5484d', green: '#7fbf5a', blue: '#6aa6d8', purple: '#b48ee0', pink: '#e58ac0', teal: '#4fb8a8' };

export default {
  async mount(el, ctx) {
    useCss('/css/pages/profiles.css');
    el.classList.add('pg-profiles');
    let data = null; let progressModal = null;

    const load = async (fresh) => {
      try { data = await ctx.api.get(`/profiles${fresh ? '?fresh=1' : ''}`); render(); }
      catch (e) { clear(el, empty('alert', 'Profiles unavailable', e.message)); }
    };

    clear(el, h('div.page-head', h('div.grow', h('h1', 'Profiles'), h('p', 'Separate worlds that share one address.'))), skeleton(4, 18));
    await load();
    const sw = ctx.query.get('switch');
    if (sw && data?.profiles.find((p) => p.id === sw)) switchDialog(data.profiles.find((p) => p.id === sw));

    ctx.on('status', (st) => { if (data && !progressModal) updateLive(st); });
    ctx.on('profiles-progress', (p) => showProgress(p));

    function render() {
      if (!data.enabled) return renderIntro();
      const active = data.profiles.find((p) => p.active);
      const others = data.profiles.filter((p) => !p.active);
      clear(el,
        h('div.page-head',
          h('div.grow', h('h1', 'Profiles'), h('p', `${plural(data.profiles.length, 'profile')} on ${ctx.status?.address || 'this server'}. Each has its own world, mods, settings, whitelist and Minecraft version; switching takes about a minute.`)),
          btn('New profile', { icon: 'plus', kind: 'primary', onclick: () => createDialog() })),
        data.pending ? pendingBanner() : null,
        active ? activeCard(active) : null,
        h('div.pf-section', h('h2', others.length ? 'Switch to' : 'Other profiles')),
        h('div.pf-grid', others.map(profileCard), newCard()),
        data.trashSize ? trashRow() : null);
      updateLive(ctx.status);
    }

    function renderIntro() {
      const cur = data.profiles[0];
      const name = h('input.input', { value: 'Main', placeholder: 'e.g. Survival with friends', maxlength: 48 });
      let color = 'orange';
      const swatches = colorPicker(color, (c) => { color = c; });
      clear(el,
        h('div.pf-intro.card',
          h('div.pf-intro-art', ['blue', 'orange', 'green'].map((c, i) => h('div.pf-art-card', { style: { '--pc': PROFILE_COLORS[c], '--i': i } }, h('i'), h('b'), h('span')))),
          h('div.pf-intro-text',
            h('div.badge.orange', icon('layers'), 'Profiles'),
            h('h1', 'One address, as many worlds as you like'),
            h('p', 'Keep separate setups, like a world with your partner and another with a friend group, each with its own world, mods, settings and whitelist, even its own Minecraft version. Switch between them here; everyone keeps joining ', h('b', ctx.status?.address || 'the same address'), '.'),
            cur ? h('div.pf-intro-cur', icon('server'), h('span', 'Your current setup becomes the first profile: ', h('b', cur.mcVersion ? `Minecraft ${cur.mcVersion}` : 'this server'), `, ${plural(cur.mods, 'mod')}, world ${bytes(cur.worldSize)}.`)) : null,
            h('div.pf-intro-form',
              h('div.field', h('label', 'Name for your current setup'), name),
              h('div.field', h('label', 'Colour'), swatches)),
            h('div.row.wrap',
              btn('Turn on profiles', { icon: 'layers', kind: 'primary lg', onclick: async () => {
                data = await ctx.api.post('/profiles/enable', { name: name.value.trim() || 'Main', color });
                toast.ok('Profiles are on', { sub: 'Create your next profile to switch between them.' });
                render(); createDialog();
              } }),
              h('span.small.muted', icon('checkCircle'), ' No restart, nothing is copied or lost.')))));
    }

    function pendingBanner() {
      const p = data.profiles.find((x) => x.id === data.pending.id);
      const text = data.pending.mode === 'empty' ? `Switching to ${p?.name || data.pending.id} as soon as everyone has left.` : `Switching to ${p?.name || data.pending.id} after the countdown.`;
      return h('div.callout.warn.pf-pending', icon('hourglass'), h('div.grow', h('b', 'Switch scheduled'), text),
        btn('Switch now', { size: 'sm', onclick: () => doSwitch(p, { mode: 'now' }) }),
        btn('Cancel', { size: 'sm', kind: 'ghost', onclick: async () => { await ctx.api.post('/profiles/switch', { mode: 'cancel' }); toast('Switch cancelled'); load(true); } }));
    }

    function chips(p) {
      const activeVer = data.profiles.find((x) => x.active)?.mcVersion;
      return h('div.pf-chips',
        p.mcVersion ? h(`span.badge${!p.active && activeVer && p.mcVersion !== activeVer ? '.gold' : ''}`, { 'data-tip': !p.active && activeVer && p.mcVersion !== activeVer ? `Different Minecraft version than the live profile (${activeVer}); players need ${p.mcVersion}` : 'Minecraft version' }, icon('tag'), p.mcVersion) : null,
        h('span.badge', { 'data-tip': 'Mods installed' }, icon('package'), plural(p.mods, 'mod')),
        h('span.badge', { 'data-tip': `World “${p.levelName}”` }, icon('globe'), bytes(p.worldSize)));
    }

    function whitelistFaces(p) {
      if (!p.whitelist.length) return h('span.small.dim', 'Whitelist empty');
      return h('div.row', { style: { gap: '8px' } }, h('div.heads', p.whitelist.slice(0, 7).map((n) => head(n, 'sm'))),
        h('span.small.muted', p.whitelist.length > 7 ? `+${p.whitelist.length - 7}` : p.whitelist.length === 1 ? p.whitelist[0] : `${p.whitelist.length} whitelisted`));
    }

    function activeCard(p) {
      return h('div.card.pf-active', { style: { '--pc': PROFILE_COLORS[p.color] || PROFILE_COLORS.orange } },
        h('div.pf-active-glow'),
        h('div.pf-active-main',
          h('div.pf-avatar.lg', p.name.slice(0, 1).toUpperCase()),
          h('div.grow',
            h('div.row', h('span.badge.green', h('span.dot.green'), 'Live now'), h('span.small.dim', p.lastActiveAt ? `switched ${ago(p.lastActiveAt)}` : '')),
            h('h2.pf-name', p.name),
            p.description ? h('p.pf-desc', p.description) : null,
            chips(p)),
          h('div.pf-active-side',
            h('div.pf-online', { id: 'pf-online' }),
            h('div.row', btn('Edit', { icon: 'edit', size: 'sm', onclick: () => editDialog(p) }),
              iconBtn('moreV', 'More', (e) => menu(e.currentTarget, [
                { label: 'Duplicate', icon: 'copy', onclick: () => createDialog({ from: p.id, mode: 'copy', name: `${p.name} copy` }) },
                { label: 'Open folder in Files', icon: 'folder', onclick: () => ctx.navigate('files') },
              ]), { kind: '', size: 'sm' })))),
        h('div.pf-active-foot', icon('users'), whitelistFaces(p)));
    }

    function profileCard(p) {
      return h('div.card.pf-card', { style: { '--pc': PROFILE_COLORS[p.color] || PROFILE_COLORS.orange } },
        h('div.pf-card-top',
          h('div.pf-avatar', p.name.slice(0, 1).toUpperCase()),
          h('div.grow', h('div.pf-name.ellipsis', p.name), h('div.small.dim', p.lastActiveAt ? `Last played ${ago(p.lastActiveAt)}` : 'Never played yet')),
          iconBtn('moreV', 'More', (e) => menu(e.currentTarget, [
            { label: 'Edit', icon: 'edit', onclick: () => editDialog(p) },
            { label: 'Duplicate', icon: 'copy', onclick: () => createDialog({ from: p.id, mode: 'copy', name: `${p.name} copy` }) },
            '-',
            { label: 'Delete', icon: 'trash', danger: true, onclick: () => deleteProfile(p) },
          ]))),
        p.description ? h('p.pf-desc', p.description) : null,
        chips(p),
        h('div.pf-card-foot', whitelistFaces(p),
          btn('Switch', { icon: 'arrowRight', kind: 'primary', size: 'sm', onclick: () => switchDialog(p), disabled: !!ctx.status?.busy })));
    }

    function newCard() {
      return h('button.pf-new', { type: 'button', onclick: () => createDialog() }, icon('plus'), h('b', 'New profile'), h('span', 'Fresh world, a copy, or an empty server'));
    }

    function trashRow() {
      return h('div.pf-trash', icon('trash'), h('span.grow', `Deleted profiles take ${bytes(data.trashSize)}.`), btn('Manage', { size: 'sm', kind: 'ghost', onclick: trashDialog }));
    }

    function updateLive(st) {
      const box = el.querySelector('#pf-online'); if (!box || !st) return;
      const pl = st.players || [];
      clear(box, pl.length ? [h('div.heads', pl.slice(0, 8).map((x) => head(x.name, 'sm'))), h('span.small.muted', `${pl.length} online`)]
        : h('span.small.dim', st.service?.state === 'active' ? 'Nobody online' : 'Server offline'));
    }

    // ---------- dialogs ----------
    function colorPicker(value, onchange) {
      const wrap = h('div.pf-swatches');
      const render = () => clear(wrap, Object.entries(PROFILE_COLORS).map(([k, c]) => h(`button.pf-swatch${k === value ? '.on' : ''}`, { type: 'button', style: { '--c': c }, 'aria-label': k, 'data-tip': k, onclick: () => { value = k; render(); onchange(k); } })));
      render(); return wrap;
    }

    function switchDialog(p) {
      if (!p) return;
      const st = ctx.status || {};
      const players = st.players || [];
      const activeP = data.profiles.find((x) => x.active);
      let startAfter = true;
      const startSw = h('input', { type: 'checkbox', checked: true, onchange: (e) => { startAfter = e.target.checked; } });
      const verWarn = activeP?.mcVersion && p.mcVersion && activeP.mcVersion !== p.mcVersion
        ? callout('warn', 'alert', `Different Minecraft version (${p.mcVersion})`, `Players need Minecraft ${p.mcVersion} to join this profile.`) : null;
      const choices = players.length ? [
        choice('clock', 'In 30 seconds, with warnings', 'Counts down in chat so everyone can get somewhere safe.', () => doSwitch(p, { mode: 'countdown', seconds: 30, start: startAfter }, m)),
        choice('hourglass', 'When everyone has left', 'Nobody gets kicked; it switches once the server is empty.', () => doSwitch(p, { mode: 'empty', start: startAfter }, m)),
        choice('zap', 'Right now', `Disconnects ${plural(players.length, 'player')}. The world is saved first.`, () => doSwitch(p, { mode: 'now', start: startAfter }, m)),
      ] : null;
      const m = modal({
        title: `Switch to ${p.name}?`, icon: 'layers',
        body: h('div.col',
          h('div.pf-switch-vis',
            h('div.pf-mini', { style: { '--pc': PROFILE_COLORS[activeP?.color] } }, h('div.pf-avatar.sm', (activeP?.name || '?').slice(0, 1)), h('span.ellipsis', activeP?.name || 'Current')),
            icon('arrowRight'),
            h('div.pf-mini.on', { style: { '--pc': PROFILE_COLORS[p.color] } }, h('div.pf-avatar.sm', p.name.slice(0, 1)), h('span.ellipsis', p.name))),
          h('p', { style: { margin: 0 } }, 'The server saves and stops, then ', h('b', p.name), ` starts on ${st.address || 'the same address'}. Usually under a minute.`),
          verWarn,
          players.length ? h('div.col', h('div.small.strong', `${plural(players.length, 'player')} online right now:`), ...choices) : null,
          h('label.row.small', { style: { cursor: 'pointer' } }, startSw, 'Start the server after switching')),
        foot: players.length ? null : (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close() }), btn(`Switch to ${p.name}`, { kind: 'primary', icon: 'arrowRight', onclick: () => doSwitch(p, { mode: 'now', start: startAfter }, m) })],
      });
    }
    const choice = (ic, title, text, onclick) => h('button.inset.pf-choice', { type: 'button', onclick: async (e) => { e.currentTarget.disabled = true; try { await onclick(); } catch (err) { toast.error(err.message); e.currentTarget.disabled = false; } } },
      icon(ic), h('div', h('div.strong', title), h('div.small.muted', text)));

    async function doSwitch(p, opts, m) {
      const r = await ctx.api.post('/profiles/switch', { id: p.id, ...opts });
      m?.close();
      if (r.scheduled === 'empty') toast(`Switches to ${p.name} when the server is empty`);
      else if (r.scheduled === 'countdown') toast(`Switching to ${p.name} in ${opts.seconds || 30} s`);
      else showProgress({ step: 'stop', label: 'Saving and stopping the server…', to: p.id });
      load(true);
    }

    function showProgress(p) {
      const steps = [['stop', 'Stop'], ['swap', 'Switch'], ['start', 'Start'], ['done', 'Live']];
      const target = data?.profiles.find((x) => x.id === p.to);
      if (p.step === 'copy' || (p.done && p.step === 'done' && !target)) return; // create progress is shown by the create dialog
      if (!progressModal) {
        progressModal = modal({ title: target ? `Switching to ${target.name}` : 'Switching profile', icon: 'layers', dismiss: false, body: h('div.pf-progress'), onClose: () => { progressModal = null; } });
      }
      const idx = steps.findIndex(([s]) => s === p.step);
      const body = progressModal.el.querySelector('.pf-progress');
      clear(body,
        h('div.pf-steps', steps.map(([s, label], i) => h(`div.pf-step${i < idx || p.step === 'done' ? '.done' : i === idx && !p.error ? '.now' : ''}${p.error && i === idx ? '.err' : ''}`,
          h('span.pf-step-dot', i < idx || p.step === 'done' ? icon('check') : p.error && i === Math.max(idx, 0) ? icon('x') : String(i + 1)), h('span', label)))),
        h(`div.pf-progress-label${p.error ? '.bad' : ''}`, p.error ? null : p.done ? icon('checkCircle') : h('span.spinner'), p.label),
        p.done || p.error ? h('div.row', { style: { justifyContent: 'flex-end', marginTop: '14px' } },
          p.error ? btn('Open console', { icon: 'terminal', onclick: () => { progressModal?.close(); ctx.navigate('console'); } }) : null,
          btn(p.error ? 'Close' : 'Done', { kind: 'primary', onclick: () => progressModal?.close() })) : null);
      if (p.done) { load(true); setTimeout(() => progressModal?.close(), 2500); }
      if (p.error) load(true);
    }

    function createDialog(preset = {}) {
      const active = data.profiles.find((x) => x.active);
      let mode = preset.mode || 'new-world'; let color = Object.keys(PROFILE_COLORS)[(data.profiles.length + 3) % 8]; let from = preset.from || active?.id;
      const name = h('input.input', { value: preset.name || '', placeholder: 'e.g. Friends SMP', maxlength: 48, autofocus: true });
      const desc = h('input.input', { placeholder: 'Optional: who it’s for, what’s special', maxlength: 300 });
      const seed = h('input.input.mono', { placeholder: 'Random' });
      const players = h('select.input', h('option', { value: 'copy' }, 'Copy whitelist and operators'), h('option', { value: 'empty' }, 'Start with an empty whitelist'));
      const src = h('select.input', data.profiles.map((p) => h('option', { value: p.id, selected: p.id === from }, p.active ? `${p.name} (live)` : p.name)));
      src.addEventListener('change', () => { from = src.value; });
      const modes = [
        ['new-world', 'globe', 'New world', 'Same Minecraft version, mods and settings; a freshly generated world.'],
        ['fresh', 'sparkles', 'Clean server', 'Same Minecraft version, no mods, default-ish settings, new world.'],
        ['copy', 'copy', 'Exact copy', 'Everything, including the world. Good for a test copy or a fork.'],
      ];
      const modeWrap = h('div.pf-modes');
      const seedField = h('div.field', h('label', 'World seed'), seed, h('div.hint', 'Leave empty for a random world.'));
      const renderModes = () => { clear(modeWrap, modes.map(([id, ic, t, d]) => h(`button.pf-mode${id === mode ? '.on' : ''}`, { type: 'button', onclick: () => { mode = id; renderModes(); } }, icon(ic), h('b', t), h('span', d)))); seedField.classList.toggle('hidden', mode === 'copy'); };
      renderModes();
      const m = modal({
        title: 'New profile', icon: 'plus', wide: true,
        body: h('div.col', { style: { gap: '16px' } },
          h('div.grid.c2', h('div.field', h('label', 'Name'), name), h('div.field', h('label', 'Colour'), colorPicker(color, (c) => { color = c; }))),
          h('div.field', h('label', 'Description'), desc),
          h('div.field', h('label', 'Start from'), modeWrap),
          h('div.grid.c2', h('div.field', h('label', 'Based on'), src, h('div.hint', 'Its Minecraft version, server files and (unless clean) mods are used.')), h('div.field', h('label', 'Players'), players)),
          seedField,
          h('div.small.dim', 'The live server keeps running while the profile is created.')),
        foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close() }), btn('Create profile', { kind: 'primary', icon: 'check', onclick: async () => {
          if (!name.value.trim()) { name.focus(); toast.error('Give the profile a name'); return; }
          const r = await ctx.api.post('/profiles', { name: name.value.trim(), description: desc.value, color, mode, from, players: players.value, seed: seed.value });
          close(); data = r; render();
          const created = r.profiles.find((x) => x.id === r.id);
          toast.ok(`${created?.name || 'Profile'} created`, { sub: 'Switch to it whenever you’re ready.' });
          if (created) setTimeout(() => el.querySelector('.pf-card:last-of-type')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
        } })],
      });
      void m;
    }

    function editDialog(p) {
      let color = p.color;
      const name = h('input.input', { value: p.name, maxlength: 48 });
      const desc = h('textarea.input', { rows: 3, maxlength: 300 }, p.description || '');
      modal({
        title: `Edit ${p.name}`, icon: 'edit',
        body: h('div.col', h('div.field', h('label', 'Name'), name), h('div.field', h('label', 'Description'), desc), h('div.field', h('label', 'Colour'), colorPicker(color, (c) => { color = c; }))),
        foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close() }), btn('Save', { kind: 'primary', onclick: async () => { data = await ctx.api.put(`/profiles/${encodeURIComponent(p.id)}`, { name: name.value, description: desc.value, color }); close(); render(); toast.ok('Saved'); } })],
      });
    }

    async function deleteProfile(p) {
      if (!(await confirm({ title: `Delete ${p.name}?`, danger: true, confirm: 'Delete profile', typeToConfirm: p.name,
        message: h('div', h('p', `Its world (${bytes(p.worldSize)}), mods and settings move to the profiles trash. You can restore it from there until you empty it.`)) }))) return;
      data = await ctx.api.del(`/profiles/${encodeURIComponent(p.id)}`); render(); toast.ok(`${p.name} moved to trash`);
    }

    async function trashDialog() {
      const items = await ctx.api.get('/profiles/trash');
      const m = modal({
        title: 'Deleted profiles', icon: 'trash',
        body: items.length ? h('div.list', items.map((t) => h('div.list-item', h('div.grow', h('div.title', t.name), h('div.sub', `${bytes(t.size)} · ${t.folder}`)),
          btn('Restore', { size: 'sm', onclick: async () => { data = await ctx.api.post(`/profiles/trash/${encodeURIComponent(t.folder)}/restore`); m.close(); render(); toast.ok(`${t.name} restored`); } }),
          btn('Delete forever', { size: 'sm', kind: 'danger', onclick: async () => { if (await confirm({ title: `Delete ${t.name} forever?`, message: 'This cannot be undone.', danger: true, confirm: 'Delete forever' })) { await ctx.api.del(`/profiles/trash/${encodeURIComponent(t.folder)}`); m.close(); load(true); toast.ok('Deleted'); } } }))))
          : empty('trash', 'Trash is empty', null),
      });
    }
  },
};
