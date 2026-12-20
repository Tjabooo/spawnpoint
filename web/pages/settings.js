// Settings: server.properties as a friendly form (live vs restart badges, dirty tracking, search), MOTD editor with a
// server-list preview, server icon cropper, Java memory, RCON/management "full control" setup, systemd service.
import { h, clear, icon, btn, iconBtn, switchEl, seg, toast, confirm, modal, prompt, callout, badge, empty, skeleton, copy, bytes, useCss, mcText, debounce } from '/js/ui.js';

const SEG_KEYS = new Set(['difficulty', 'gamemode']);
const SLIDER = { 'view-distance': [3, 32], 'simulation-distance': [3, 32], 'entity-broadcast-range-percentage': [10, 500] };
const EFFECT = { live: ['Live', 'green', 'Applies instantly while the server runs'], restart: ['Restart', 'gold', 'Takes effect after a restart'], newWorld: ['New worlds', 'blue', 'Only used when a new world is generated'] };
const MC_COLORS = [['0', 'Black', '#000000'], ['1', 'Dark blue', '#0000aa'], ['2', 'Dark green', '#00aa00'], ['3', 'Dark aqua', '#00aaaa'], ['4', 'Dark red', '#aa0000'], ['5', 'Purple', '#aa00aa'], ['6', 'Gold', '#ffaa00'], ['7', 'Gray', '#aaaaaa'],
  ['8', 'Dark gray', '#555555'], ['9', 'Blue', '#5555ff'], ['a', 'Green', '#55ff55'], ['b', 'Aqua', '#55ffff'], ['c', 'Red', '#ff5555'], ['d', 'Pink', '#ff55ff'], ['e', 'Yellow', '#ffff55'], ['f', 'White', '#ffffff']];
const MC_FORMATS = [['l', 'B', 'Bold'], ['o', 'I', 'Italic'], ['n', 'U', 'Underline'], ['m', 'S', 'Strikethrough'], ['k', '?', 'Obfuscated (scrambled)'], ['r', '↺', 'Reset formatting']];

export default {
  async mount(el, ctx) {
    useCss('/css/pages/settings.css');
    el.classList.add('pg-settings');
    const st = { data: null, edits: new Map(), errors: new Map(), section: ctx.sub[0] || 'general', search: '', iconVer: Date.now(), cleanups: [] };
    const navEl = h('nav.st-nav');
    const mainEl = h('div.st-main');
    const searchInput = h('input.input', { placeholder: 'Search all settings…', type: 'search', autocomplete: 'off', spellcheck: false,
      oninput: debounce(() => { st.search = searchInput.value.trim(); renderNav(); renderMain(); }, 120) });
    const saveCount = h('span');
    const saveBtn = btn('Save changes', { icon: 'save', kind: 'primary', onclick: () => save() });
    const bar = h('div.st-savebar', h('div.grow.row', h('span.dot.orange'), saveCount),
      btn('Discard', { kind: 'ghost', onclick: () => { st.edits.clear(); st.errors.clear(); refreshBar(); renderMain(); } }), saveBtn);
    clear(el, h('div.st-layout', h('aside.st-side', h('div.input-wrap.st-search', icon('search'), searchInput), navEl), h('div.st-body', mainEl, bar)));
    clear(mainEl, skeleton(8, 18));

    // ---------- data ----------
    const schemaBy = () => new Map(st.data.schema.map((s) => [s.key, s]));
    let BY = new Map();
    const orig = (k) => st.data.values[k];
    const val = (k) => (st.edits.has(k) ? st.edits.get(k) : orig(k) ?? BY.get(k)?.default ?? '');
    const load = async () => {
      st.data = await ctx.api.get('/settings');
      BY = schemaBy();
    };
    try { await load(); } catch (e) { clear(mainEl, empty('alert', "Couldn't load settings", e.message, btn('Try again', { icon: 'refresh', onclick: () => location.reload() }))); return; }

    function setEdit(key, value) {
      const o = orig(key);
      const base = o !== undefined ? o : BY.has(key) ? BY.get(key).default : undefined;
      if (value === base) st.edits.delete(key); else st.edits.set(key, value);
      const err = localError(BY.get(key), value);
      if (err) st.errors.set(key, err); else st.errors.delete(key);
      for (const r of el.querySelectorAll(`.set-row[data-key="${CSS.escape(key)}"]`)) r.syncState?.();
      refreshBar();
    }
    function refreshBar() {
      const n = st.edits.size;
      bar.classList.toggle('on', n > 0);
      saveCount.textContent = st.errors.size ? `Fix ${st.errors.size} setting${st.errors.size === 1 ? '' : 's'} before saving` : `${n} unsaved change${n === 1 ? '' : 's'}`;
      saveBtn.disabled = !!st.errors.size;
      renderNav();
    }

    async function save() {
      if (!st.edits.size || st.errors.size) return;
      const changes = Object.fromEntries(st.edits);
      try {
        const r = await ctx.api.put('/settings', { changes });
        st.data.values = r.values; st.data.pending = r.pending || st.data.pending;
        st.edits.clear(); st.errors.clear(); refreshBar(); renderMain();
        const name = (k) => BY.get(k)?.label || k;
        const parts = [];
        if (r.live?.length) parts.push(`Applied live: ${r.live.map(name).join(', ')}`);
        if (r.restart?.length) parts.push(`After a restart: ${r.restart.map(name).join(', ')}`);
        if (r.newWorld?.length) parts.push(`Used for new worlds: ${r.newWorld.map(name).join(', ')}`);
        if (r.failed?.length) toast.error(`Couldn't apply ${r.failed.map((f) => name(f.key)).join(', ')} live; saved for the next restart`, { sub: r.failed[0].error });
        toast.ok(Object.keys(changes).length === 1 ? `${name(Object.keys(changes)[0])} saved` : `${Object.keys(changes).length} settings saved`, { sub: parts.join(' · ') || undefined, timeout: 5000 });
      } catch (e) { toast.error("Couldn't save", { sub: e.message }); }
    }

    // ---------- nav ----------
    const sections = () => [
      { id: 'general', label: 'General', icon: 'home' },
      ...st.data.groups.filter((g) => !['connections', 'advanced'].includes(g.id)),
      { id: 'connections', label: 'Connections', icon: 'plug' },
      { id: 'java', label: 'Java & memory', icon: 'cpu' },
      { id: 'service', label: 'Service', icon: 'server' },
      { id: 'advanced', label: 'Advanced', icon: 'code' },
    ];
    function renderNav() {
      const dirtyIn = (id) => [...st.edits.keys()].some((k) => (BY.get(k)?.group || 'advanced') === id || (id === 'general' && (k === 'motd' || BY.get(k)?.essential)));
      clear(navEl, sections().map((s) => h(`a${!st.search && s.id === st.section ? '.active' : ''}`, { href: `/${ctx.sid}/settings/${s.id}`, onclick: (e) => { e.preventDefault(); go(s.id); } },
        icon(s.icon), h('span', s.label), dirtyIn(s.id) ? h('span.dot.orange', { 'data-tip': 'Unsaved changes' }) : null)));
    }
    function go(id) {
      if (st.search) { st.search = ''; searchInput.value = ''; }
      ctx.navigate(`settings/${id}`);
    }
    ctx.onRoute((sub) => { st.section = sub[0] || 'general'; renderNav(); renderMain(); el.closest('.content')?.scrollTo({ top: 0 }); });

    // ---------- main ----------
    function renderMain() {
      st.cleanups.forEach((f) => f()); st.cleanups = [];
      renderNav();
      if (st.search) return renderSearch();
      const sec = sections().find((s) => s.id === st.section) || sections()[0];
      st.section = sec.id;
      const head = h('div.st-head', h('h2', icon(sec.icon), sec.label), sec.desc || DESCS[sec.id] ? h('p', sec.desc || DESCS[sec.id]) : null);
      const body = h('div.col.st-sections');
      clear(mainEl, head, liveNotice(), body);
      ({ general: renderGeneral, connections: renderConnections, java: renderJava, service: renderService, advanced: renderAdvanced }[sec.id] || renderGroup)(body, sec.id);
    }
    const DESCS = { connections: 'How this dashboard talks to the server: RCON and the management API.', advanced: 'Rarely needed settings, keys from mods, and the raw file.', general: 'What players see in the server list, and the settings you change most.', java: 'How much memory the server gets and which Java runs it.', service: 'How the server starts with the machine and recovers from crashes.' };

    function liveNotice() {
      const d = st.data;
      if (!d.running) return callout('info', 'info', null, 'The server is stopped: changes are saved to server.properties and used on the next start.');
      if (!d.live) return callout('warn', 'alert', 'Live changes are off', 'Without the management API every change waits for a restart. ', h('a', { href: `/${ctx.sid}/settings/connections` }, 'Enable it in Connections'));
      return null;
    }

    function rowsCard(title, list, { sub, icon: ic } = {}) {
      return h('div.card.st-card', title ? h('div.card-head', ic ? icon(ic) : null, h('div', h('h2', title), sub ? h('div.sub', sub) : null)) : null, h('div.set-rows', list.map(row)));
    }
    const visible = (s) => !s.legacy || orig(s.key) !== undefined;

    function renderGroup(body, gid) {
      const list = st.data.schema.filter((s) => s.group === gid && visible(s));
      body.append(list.length ? rowsCard(null, list) : empty('box', 'Nothing here', 'This server has no settings in this group.'));
    }

    function renderSearch() {
      const ql = st.search.toLowerCase();
      const match = (s) => `${s.label} ${s.key} ${s.desc}`.toLowerCase().includes(ql);
      const hits = [...st.data.schema.filter((s) => visible(s) && match(s)), ...unknownKeys().filter((k) => k.toLowerCase().includes(ql)).map(unknownSchema)];
      const head = h('div.st-head', h('h2', icon('search'), `Results for “${st.search}”`), h('p', hits.length ? `${hits.length} setting${hits.length === 1 ? '' : 's'}` : ''));
      if (!hits.length) return clear(mainEl, head, empty('search', 'No settings match', 'Try another word, like "distance", "whitelist" or "port".'));
      const groups = [{ id: 'general', label: 'General' }, ...st.data.groups];
      clear(mainEl, head, h('div.col.st-sections', groups.map((g) => {
        const list = hits.filter((s) => (s.group || 'advanced') === g.id);
        return list.length ? rowsCard(g.label, list, { icon: g.icon }) : null;
      })));
    }

    // ---------- one setting row ----------
    function row(s) {
      if (s.type === 'motd') return motdRow(s);
      const key = s.key;
      const errEl = h('div.set-err');
      const resetBtn = iconBtn('undo', `Reset to default (${s.default === '' ? 'empty' : fmtVal(s, s.default)})`, () => { setEdit(key, s.default); el2.refresh?.(); });
      const el2 = control(s);
      const effect = EFFECT[s.effect];
      const pend = () => st.data.pending?.[key] !== undefined && !st.edits.has(key);
      const pendBadge = h('span.badge.gold.hidden', { 'data-tip': 'Saved, waiting for a restart' }, icon('hourglass'), 'Waiting for restart');
      const r = h('div.set-row', { dataset: { key } },
        h('div.set-info',
          h('div.set-title', h('label.set-label', s.label), effect ? h(`span.badge.${effect[1]}`, { 'data-tip': effect[2] }, effect[0]) : null, pendBadge, s.unknown ? h('span.badge', 'custom') : null),
          s.desc ? h('div.set-desc', s.desc) : null,
          h('div.set-key', h('code', key), s.default !== '' && !s.unknown ? h('span', ` · default ${fmtVal(s, s.default)}`) : null),
          errEl),
        h('div.set-ctl', el2, s.unknown ? iconBtn('trash', 'Remove this setting from the file', async () => {
          if (await confirm({ title: `Remove ${key}?`, message: 'The line is deleted from server.properties when you save.', confirm: 'Remove', danger: true })) setEdit(key, null);
        }) : resetBtn));
      r.syncState = () => {
        const v = val(key);
        r.classList.toggle('dirty', st.edits.has(key));
        r.classList.toggle('removed', st.edits.has(key) && st.edits.get(key) === null);
        resetBtn.classList.toggle('invisible', s.unknown || v === s.default);
        pendBadge.classList.toggle('hidden', !pend());
        errEl.textContent = st.errors.get(key) || '';
        r.classList.toggle('invalid', st.errors.has(key));
        if (s.warnOff && v === 'false') errEl.textContent = s.warnOff;
        r.classList.toggle('warned', !!(s.warnOff && v === 'false'));
      };
      r.syncState();
      return r;
    }

    function control(s) {
      const key = s.key; const v = val(key);
      let el2;
      if (s.type === 'bool') {
        el2 = switchEl(v === 'true', (on) => setEdit(key, on ? 'true' : 'false'));
        el2.refresh = () => { el2.input.checked = val(key) === 'true'; };
        el2.input.setAttribute('aria-label', s.label);
      } else if (s.type === 'enum' && SEG_KEYS.has(key)) {
        el2 = seg(s.options.map((o) => ({ value: o.value, label: o.label })), v, (x) => setEdit(key, x));
        el2.refresh = () => el2.set(val(key));
      } else if (s.type === 'enum') {
        const opts = [...s.options]; if (v && !opts.some((o) => o.value === v)) opts.push({ value: v, label: v });
        el2 = h('select.input', { onchange: () => setEdit(key, el2.value), 'aria-label': s.label }, opts.map((o) => h('option', { value: o.value, selected: o.value === v }, o.label)));
        el2.refresh = () => { el2.value = val(key); };
      } else if (s.type === 'int') {
        el2 = stepper(s, v, (x) => setEdit(key, x));
      } else if (s.type === 'secret') {
        const input = h('input.input.mono', { type: 'password', value: v, autocomplete: 'new-password', spellcheck: false, placeholder: '(not set)', 'aria-label': s.label, oninput: () => setEdit(key, input.value) });
        const eye = iconBtn('eye', 'Show', () => { input.type = input.type === 'password' ? 'text' : 'password'; });
        const gen = iconBtn('refresh', 'Generate a strong random value', () => { input.value = randomToken(key === 'management-server-secret' ? 40 : 32); input.type = 'text'; setEdit(key, input.value); });
        el2 = h('div.row.set-secret', input, eye, gen, iconBtn('copy', 'Copy', () => copy(input.value, 'Copied')));
        el2.refresh = () => { input.value = val(key); };
      } else {
        const input = h(`input.input${s.mono ? '.mono' : ''}`, { value: v ?? '', placeholder: s.placeholder || '', spellcheck: false, 'aria-label': s.label, oninput: () => setEdit(key, input.value) });
        el2 = input; el2.refresh = () => { input.value = val(key) ?? ''; };
      }
      return el2;
    }

    function stepper(s, v, onchange) {
      const input = h('input.input.num', { value: v, inputmode: 'numeric', 'aria-label': s.label, oninput: () => { onchange(input.value.trim()); syncRange(); } });
      const step = (d) => { const n = Number(input.value); const next = clamp((Number.isFinite(n) ? n : Number(s.default)) + d * stepSize(s, n), s.min, s.max); input.value = String(next); onchange(input.value); syncRange(); };
      const range = SLIDER[s.key] ? h('input', { type: 'range', min: SLIDER[s.key][0], max: SLIDER[s.key][1], value: v, 'aria-label': s.label, oninput: () => { input.value = range.value; onchange(range.value); } }) : null;
      const syncRange = () => { if (range && /^\d+$/.test(input.value)) range.value = input.value; };
      const wrap = h(`div.set-int${range ? '.with-range' : ''}`, range,
        h('div.stepper', h('button', { type: 'button', 'aria-label': 'Decrease', onclick: () => step(-1) }, icon('minus')), input, s.unit ? h('span.unit', s.unit) : null, h('button', { type: 'button', 'aria-label': 'Increase', onclick: () => step(1) }, icon('plus'))));
      input.addEventListener('keydown', (e) => { if (e.key === 'ArrowUp') { e.preventDefault(); step(1); } if (e.key === 'ArrowDown') { e.preventDefault(); step(-1); } });
      wrap.refresh = () => { input.value = val(s.key); syncRange(); };
      return wrap;
    }

    // ---------- General ----------
    function renderGeneral(body) {
      const motdCard = h('div.card.st-card', h('div.card-head', icon('chat'), h('div', h('h2', 'Server list'), h('div.sub', 'How your server looks in the Minecraft multiplayer screen.'))), h('div.body', motdEditor()));
      const iconCard = h('div.card.st-card', h('div.card-head', icon('image'), h('div', h('h2', 'Server icon'), h('div.sub', '64×64 PNG shown next to your server in the list.'))), h('div.body', iconEditor()));
      body.append(h('div.st-general', motdCard, iconCard), rowsCard('Essentials', st.data.schema.filter((s) => s.essential), { icon: 'star', sub: 'The settings owners change most. Everything else is in the sections on the left.' }));
    }

    function motdRow(s) {
      // used in search results: a compact MOTD row that opens General
      const r = h('div.set-row', { dataset: { key: s.key } }, h('div.set-info', h('div.set-title', h('span.set-label', s.label), h('span.badge.green', 'Live')), h('div.set-desc', s.desc),
        h('div.st-motd-inline', mcText(val('motd').replace(/\n/g, ' ⏎ ')))), h('div.set-ctl', btn('Edit', { icon: 'edit', size: 'sm', onclick: () => go('general') })));
      r.syncState = () => r.classList.toggle('dirty', st.edits.has('motd'));
      r.syncState();
      return r;
    }

    function motdEditor() {
      const ta = h('textarea.input.mono.st-motd-input', { rows: 2, spellcheck: false, 'aria-label': 'MOTD', value: val('motd') });
      ta.value = val('motd');
      const preview = serverListEntry({ name: ctx.status?.name || st.data.values['level-name'] || 'Minecraft Server' });
      const counter = h('div.small.dim');
      const amp = btn('Convert & codes', { size: 'sm', kind: 'ghost', icon: 'wand', onclick: () => { ta.value = ta.value.replace(/&([0-9a-fk-or])/gi, '§$1'); sync(); } });
      const resetM = btn('Reset', { size: 'sm', kind: 'ghost', icon: 'undo', onclick: () => { ta.value = orig('motd') ?? ''; sync(); } });
      const sync = () => {
        let v = ta.value.replace(/\r/g, '');
        if (v.split('\n').length > 2) { v = v.split('\n').slice(0, 2).join('\n'); const p = ta.selectionStart; ta.value = v; ta.selectionStart = ta.selectionEnd = Math.min(p, v.length); }
        setEdit('motd', v);
        updatePreview();
        const lines = v.split('\n').map((l) => l.replace(/§[0-9a-fk-or]/gi, '').length);
        counter.textContent = lines.map((n, i) => `Line ${i + 1}: ${n} characters`).join(' · ') + (lines.some((n) => n > 45) ? ' · long lines get cut off in the list' : '');
        counter.classList.toggle('warn', lines.some((n) => n > 45));
        amp.classList.toggle('hidden', !/&[0-9a-fk-or]/i.test(v));
        resetM.classList.toggle('hidden', !st.edits.has('motd'));
      };
      const updatePreview = () => preview.update({ motd: val('motd'), online: ctx.status?.players?.length ?? 0, max: Number(val('max-players')) || 0, latency: ctx.status?.online ? 12 : null,
        offline: !ctx.status?.online, icon: st.iconUrl });
      st.updatePreview = updatePreview;
      ta.addEventListener('input', sync);
      ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && ta.value.includes('\n')) e.preventDefault(); });
      const insert = (code) => {
        const a = ta.selectionStart; const b = ta.selectionEnd; const v = ta.value;
        if (a !== b && code !== 'r') { ta.value = `${v.slice(0, a)}§${code}${v.slice(a, b)}§r${v.slice(b)}`; ta.selectionStart = a; ta.selectionEnd = b + 4; }
        else { ta.value = `${v.slice(0, a)}§${code}${v.slice(b)}`; ta.selectionStart = ta.selectionEnd = a + 2; }
        ta.focus(); sync();
      };
      const tools = h('div.st-motd-tools',
        h('div.st-swatches', MC_COLORS.map(([c, name, hex]) => h('button.st-swatch', { type: 'button', style: { background: hex }, 'data-tip': `${name} (§${c})`, 'aria-label': name, onmousedown: (e) => e.preventDefault(), onclick: () => insert(c) }))),
        h('div.st-fmts', MC_FORMATS.map(([c, label, name]) => h(`button.st-fmt.f-${c}`, { type: 'button', 'data-tip': `${name} (§${c})`, 'aria-label': name, onmousedown: (e) => e.preventDefault(), onclick: () => insert(c) }, c === 'r' ? icon('undo') : label))));
      sync();
      st.cleanups.push(ctx.on('status', () => updatePreview()));
      return h('div.col.st-motd', preview, tools, ta, h('div.row.between.wrap', counter, h('div.row', amp, resetM)),
        h('div.hint.small.dim', 'Select text and click a colour to colour just that part. Two lines at most; press Enter for the second line. A running server shows the new MOTD within seconds (once it wakes up if it is paused because nobody is online).'));
    }

    function iconEditor() {
      const img = h('img.st-icon-img', { alt: 'Server icon' });
      const none = h('div.st-icon-none', icon('image'));
      const fileIn = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: () => fileIn.files[0] && cropFlow(fileIn.files[0]) });
      const removeBtn = btn('Remove', { icon: 'trash', kind: 'ghost', size: 'sm', onclick: async () => {
        if (!(await confirm({ title: 'Remove the server icon?', message: 'The old icon is kept as server-icon.png.bak. Players see the default icon after the next restart.', confirm: 'Remove', danger: true }))) return;
        await ctx.api.del('/settings/icon'); toast.ok('Icon removed', { sub: 'Shows after the next restart' }); st.data.hasIcon = false; loadIcon(false);
      } });
      const drop = h('div.st-icon-drop', { tabindex: 0, role: 'button', onclick: () => fileIn.click(), onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileIn.click(); } } },
        h('div.st-icon-frame', img, none), h('div.col', { style: { gap: '4px' } }, h('b', 'Drop an image here'), h('span.small.dim', 'or click to pick one. Any size: you crop it to a square next.')), fileIn);
      for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
      for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); });
      drop.addEventListener('drop', (e) => { const f = [...(e.dataTransfer?.files || [])].find((x) => x.type.startsWith('image/')); if (f) cropFlow(f); else toast.error('Drop an image file (PNG, JPG, GIF, WebP)'); });
      const loadIcon = (known) => {
        if (known === false) { img.classList.add('hidden'); none.classList.remove('hidden'); removeBtn.classList.add('hidden'); st.iconUrl = null; st.updatePreview?.(); return; }
        const url = `${ctx.api.base}/settings/icon?v=${Date.now()}`;
        const probe = new Image();
        probe.onload = () => { img.src = url; img.classList.remove('hidden'); none.classList.add('hidden'); removeBtn.classList.remove('hidden'); st.iconUrl = url; st.updatePreview?.(); };
        probe.onerror = () => { img.classList.add('hidden'); none.classList.remove('hidden'); removeBtn.classList.add('hidden'); st.iconUrl = null; st.updatePreview?.(); };
        probe.src = url;
      };
      loadIcon(st.data.hasIcon);
      async function cropFlow(file) {
        fileIn.value = '';
        const blob = await cropModal(file, ctx);
        if (!blob) return;
        try {
          await ctx.api.upload('/settings/icon', blob, { method: 'PUT', headers: { 'Content-Type': 'image/png' } });
          toast.ok('Server icon saved', { sub: ctx.status?.service?.state === 'active' ? 'Players see it after the next restart' : 'Used on the next start' });
          st.data.hasIcon = true; loadIcon(true);
        } catch (e) { toast.error("Couldn't save the icon", { sub: e.message }); }
      }
      return h('div.col', drop, h('div.row.between', h('span.small.dim', 'Changes show after a restart.'), removeBtn));
    }

    // ---------- Connections ----------
    function renderConnections(body) {
      const status = h('div', skeleton(4, 16));
      body.append(h('div.card.st-card', h('div.card-head', icon('plug'), h('div', h('h2', 'Dashboard control'), h('div.sub', 'RCON runs commands; the management API gives live players, settings and events.'))), h('div.body', status)));
      const keys = st.data.schema.filter((s) => s.group === 'connections');
      const det = h('details.st-details', h('summary', icon('chevronRight'), 'Connection settings'), rowsCard(null, keys));
      body.append(det);
      const load = async () => {
        let c;
        try { c = await ctx.api.get('/settings/connections'); } catch (e) { clear(status, callout('danger', 'alert', "Couldn't check the connections", e.message)); return; }
        const tile = (name, on, connected, lines) => h('div.st-conn', h('div.row', h(`span.dot.${connected ? 'green' : on ? 'gold' : 'red'}`), h('b', name), h('span.grow'),
          badge(connected ? 'Connected' : on ? (c.running ? 'Not connected' : 'Waiting for start') : 'Off', connected ? 'green' : on ? 'gold' : 'red')), h('div.small.muted', lines));
        const via = c.host.type === 'ssh' ? `through an SSH tunnel to ${c.host.label}` : 'directly on this machine';
        const bindAll = c.rcon.enabled && !c.rcon.bind;
        const ready = c.rcon.enabled && c.management.enabled && c.rcon.strong && c.management.secretSet && !c.management.tls;
        clear(status, h('div.col',
          h('div.grid.c2.st-conn-grid',
            tile('RCON', c.rcon.enabled, c.rcon.connected, c.rcon.enabled ? `Port ${c.rcon.port} · password ${c.rcon.passwordSet ? (c.rcon.strong ? 'strong' : 'weak') : 'missing'}` : 'Commands fall back to the console pipe, without replies.'),
            tile('Management API', c.management.enabled, c.management.connected, c.management.enabled ? `${c.management.host}:${c.management.port}${c.management.tls ? ' · TLS' : ''}` : 'No live player list, live settings or join/leave events.')),
          c.pending.length ? callout('warn', 'restart', 'Restart to finish', 'The new connection settings are saved. Restart the server to turn them on.') : null,
          !ready ? h('div.st-enable', h('div.grow', h('b', 'Enable full control'), h('div.small.muted', 'Turns on RCON with a strong random password and the management API on localhost with a random secret. Nothing is opened to the internet.')),
            btn('Enable full control', { icon: 'zap', kind: 'primary', onclick: enable })) : callout('ok', 'checkCircle', 'Full control is set up', `The dashboard reaches both ${via}.`),
          h('ul.st-notes',
            h('li', icon('lock'), h('span', `The dashboard connects ${via}${c.host.type === 'ssh' ? '; no ports need to be open on the server' : ''}.`)),
            h('li', c.management.host === 'localhost' || c.management.host === '127.0.0.1' ? icon('shieldCheck') : icon('alert', 'warn'), h('span', c.management.host === 'localhost' || c.management.host === '127.0.0.1' ? 'The management API only listens on localhost.' : `The management API listens on ${c.management.host}; set it to localhost unless something else needs it.`)),
            c.rcon.enabled ? h('li', bindAll && !c.firewall.active.length ? icon('alert', 'warn') : icon('shieldCheck'), h('span', bindAll
              ? `Vanilla RCON listens on every network interface (server-ip is empty). ${c.firewall.active.length ? `A firewall (${c.firewall.active.join(', ')}) is active; keep port ${c.rcon.port} closed to the internet.` : `No firewall was found on ${c.host.label}: anyone on your network can reach port ${c.rcon.port}, so keep a strong password and never forward that port.`}`
              : `RCON only listens on ${c.rcon.bind}.`)) : null,
            !c.fifo.configured ? null : h('li', icon('terminal'), h('span', 'A console pipe is configured as a fallback for commands.')))));
      };
      async function enable() {
        const ok = await confirm({ title: 'Enable full control?', icon: 'zap', confirm: 'Enable',
          message: h('div', h('p', 'This updates server.properties:'), h('ul.st-list',
            h('li', 'RCON on, with a strong random password (only if the current one is missing or weak)'),
            h('li', 'RCON commands are no longer echoed to operators’ chat'),
            h('li', 'Management API on localhost, on a free port, without TLS, with a random 40-character secret')),
            h('p', 'Then restart the server to turn them on.')) });
        if (!ok) return;
        try {
          const r = await ctx.api.post('/settings/connections/enable');
          toast.ok(r.changed.length ? 'Saved' : 'Already set up', { sub: r.changed.length ? (r.restart ? 'Restart the server to turn them on' : 'Used on the next start') : undefined });
          await reloadData(); renderMain();
        } catch (e) { toast.error("Couldn't enable it", { sub: e.message }); }
      }
      load();
    }

    // ---------- Java & memory ----------
    function renderJava(body) {
      const memBody = h('div.body', skeleton(5, 16)); const javaBody = h('div.body', skeleton(4, 14));
      body.append(h('div.card.st-card', h('div.card-head', icon('memory'), h('div', h('h2', 'Memory'), h('div.sub', 'The most RAM Java may use for the world, players and mods (-Xmx).'))), memBody),
        h('div.card.st-card', h('div.card-head', icon('cpu'), h('div', h('h2', 'Java'), h('div.sub', 'Runtime and start command.'))), javaBody));
      (async () => {
        let j;
        try { j = await ctx.api.get('/settings/java'); } catch (e) { clear(memBody, callout('danger', 'alert', "Couldn't read the Java setup", e.message)); clear(javaBody); return; }
        renderMemory(memBody, j); renderJavaInfo(javaBody, j);
      })();
    }

    function renderMemory(body, j) {
      if (!j.startScript) return clear(body, callout('info', 'info', 'No start script configured', 'Add "startScript" (the script your service runs) to this server in the spawnpoint config to change memory here.'));
      if (j.scriptError) return clear(body, callout('danger', 'alert', "Couldn't read the start script", `${j.startScript}: ${j.scriptError}`));
      const totalMB = Math.floor((j.host.totalBytes || 0) / 1048576);
      const cur = j.memory?.xmxMB || null; const curMs = j.memory?.xmsMB || null;
      let xmx = cur || 2048; let same = curMs != null && curMs === cur;
      const maxMB = Math.max(1024, Math.floor((totalMB - 512) / 512) * 512) || 32768;
      const big = h('div.st-mem-value');
      const range = h('input', { type: 'range', min: 512, max: maxMB, step: 256, value: xmx, 'aria-label': 'Maximum memory', oninput: () => { xmx = Number(range.value); update(); } });
      const barEl = h('div.st-ram');
      const note = h('div');
      const sameSw = switchEl(same, (on) => { same = on; update(); });
      const targetMs = () => (same ? xmx : curMs && curMs !== cur ? Math.min(curMs, xmx) : Math.min(1024, xmx));
      const saveMem = btn('Save memory', { icon: 'save', kind: 'primary', onclick: async () => {
        const r = await ctx.api.put('/settings/java/memory', { xmxMB: xmx, xmsMB: targetMs() });
        toast.ok(r.changed ? `Memory set to ${fmtMB(xmx)}` : 'Nothing changed', { sub: r.changed ? (ctx.status?.service?.state === 'active' ? 'Restart the server to use it. The old script is kept as .bak.' : 'Used on the next start') : undefined });
        renderJava(clear(body.closest('.st-sections')));
      } });
      const presets = [[2048, 'Vanilla, a few friends'], [4096, 'Light mods'], [6144, 'Modpack'], [10240, 'Big modpack']].filter(([mb]) => mb <= maxMB);
      const update = () => {
        range.value = xmx;
        clear(big, h('span.num', fmtMB(xmx)), cur && cur !== xmx ? h('span.small.dim', ` (now ${fmtMB(cur)})`) : null);
        const used = j.host.totalBytes - j.host.availableBytes; const curBytes = (j.heapMaxMB && ctx.status?.service?.state === 'active' ? Math.min(j.rssMB || 0, j.heapMaxMB * 1.25) : 0) * 1048576;
        const others = Math.max(0, used - curBytes);
        const pct = (b) => `${Math.max(0, Math.min(100, (b / j.host.totalBytes) * 100))}%`;
        clear(barEl, j.host.totalBytes ? [h('i.others', { style: { width: pct(others) }, 'data-tip': `Other programs: ${bytes(others)}` }), h('i.server', { style: { width: pct(xmx * 1048576 * 1.15) }, 'data-tip': `This server: about ${bytes(xmx * 1048576 * 1.15)} (heap + ~15% Java overhead)` })] : null);
        const free = (j.host.totalBytes - others - xmx * 1048576 * 1.15);
        const msgs = [];
        if (j.host.totalBytes && free < 1.5 * 1073741824) msgs.push(callout('danger', 'alert', 'Too much for this machine', `With other programs using ${bytes(others)}, this leaves under 1.5 GB free. The system may start swapping or kill the server.`));
        else if (xmx > 16384) msgs.push(callout('warn', 'info', 'More is not always better', 'Above 12–16 GB garbage collection pauses get longer. Only go this high for very large modpacks.'));
        else if (xmx < 2048) msgs.push(callout('warn', 'info', 'Quite little', 'Modern versions want at least 2 GB, even for vanilla.'));
        clear(note, msgs);
        saveMem.disabled = xmx === cur && targetMs() === curMs;
      };
      update();
      clear(body, h('div.col',
        h('div.row.between.wrap', big, h('div.row.wrap.st-presets', presets.map(([mb, label]) => h('button.chip', { type: 'button', onclick: () => { xmx = mb; update(); } }, h('b', fmtMB(mb)), ` ${label}`)))),
        range, h('div.row.between.small.dim', h('span', '512 MB'), h('span', `${fmtMB(maxMB)}`)),
        j.host.totalBytes ? h('div.col', { style: { gap: '6px' } }, barEl, h('div.row.wrap.small.st-legend', h('span', h('i.l-others'), 'Other programs'), h('span', h('i.l-server'), 'This server (estimate)'), h('span', h('i.l-free'), 'Free'), h('span.grow'), h('span.dim', `${bytes(j.host.totalBytes)} RAM · ${j.host.cpus || '?'} CPU threads on the host`))) : null,
        note,
        h('div.st-mem-foot', h('label.row', sameSw, h('div', h('div', 'Reserve it all at start'), h('div.small.dim', 'Sets -Xms to the same value. Recommended for a dedicated server: steadier performance.'))), h('span.grow'), saveMem),
        j.running && j.running.memory.xmxMB && j.running.memory.xmxMB !== cur ? callout('info', 'info', null, `The server is running with ${fmtMB(j.running.memory.xmxMB)}; restart it to use ${fmtMB(cur)}.`) : null));
    }

    function renderJavaInfo(body, j) {
      const need = javaNeeded(ctx.status?.version);
      const old = need && j.java.major && j.java.major < need;
      clear(body, h('div.col',
        h('dl.kv',
          h('dt', 'Version'), h('dd', j.java.version ? h('span', `Java ${j.java.major} `, h('span.dim.small', `(${j.java.version})`), old ? h('span.badge.red', { style: { marginLeft: '8px' } }, `Minecraft ${ctx.status.version} needs Java ${need}+`) : null) : h('span.dim', 'unknown')),
          h('dt', 'Path'), h('dd', h('code', j.java.path)),
          j.jar ? [h('dt', 'Server jar'), h('dd', h('code', j.jar))] : null,
          j.startScript ? [h('dt', 'Start script'), h('dd', h('code', j.startScript))] : null),
        j.flags.length ? h('div.col', { style: { gap: '6px' } }, h('div.small.muted', 'JVM flags'), h('div.row.wrap.st-flags', j.flags.map((f) => h('code.st-flag', f)))) : null,
        j.startScript && j.script != null ? h('div.row', btn('Edit start script', { icon: 'edit', onclick: () => scriptModal(j) }), h('span.small.dim', 'For other flags. The old version is kept as .bak.')) : null));
    }

    function scriptModal(j) {
      const ta = h('textarea.input.mono', { rows: 12, spellcheck: false, style: { minHeight: '260px' } }); ta.value = j.script;
      modal({ title: 'Start script', icon: 'terminal', wide: true,
        body: h('div.col', h('div.small.dim', h('code', j.startScript)), ta, callout('warn', 'alert', null, 'A mistake here can stop the server from starting. The previous version is saved next to it as .bak.')),
        foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close() }), btn('Save', { kind: 'primary', icon: 'save', onclick: async () => {
          const r = await ctx.api.put('/settings/java/script', { script: ta.value });
          close(); toast.ok(r.changed ? 'Start script saved' : 'Nothing changed', { sub: r.changed && ctx.status?.service?.state === 'active' ? 'Restart to use it' : undefined }); renderMain();
        } })] });
    }

    // ---------- Service ----------
    function renderService(body) {
      const b = h('div.body', skeleton(5, 16));
      body.append(h('div.card.st-card', h('div.card-head', icon('server'), h('div', h('h2', 'System service'), h('div.sub', 'The systemd unit that runs the server.'))), b));
      (async () => {
        let sv;
        try { sv = await ctx.api.get('/settings/service'); } catch (e) { return clear(b, callout('danger', 'alert', "Couldn't read the service", e.message)); }
        if (!sv.unit) return clear(b, callout('info', 'info', 'No service configured', 'Add "service": { "unit": "…" } to this server in the spawnpoint config.'));
        const isStatic = ['static', 'indirect', 'generated', 'transient'].includes(sv.enabled);
        const enabled = sv.enabled.startsWith('enabled') || sv.enabled === 'alias';
        const put = async (patch, msg) => { await ctx.api.put('/settings/service', patch); toast.ok(msg); renderService(clear(body)); };
        const autostart = switchEl(enabled, (on) => put({ autostart: on }, on ? 'Starts with the machine' : 'No longer starts with the machine'), { disabled: isStatic });
        const crash = switchEl(sv.restart !== 'no', (on) => put({ restartOnCrash: on }, on ? 'Restarts automatically after a crash' : 'Automatic restart turned off'), { disabled: !sv.canEditRestart || (sv.restart !== 'no' && !sv.ownDropIn) });
        clear(b, h('div.col',
          h('dl.kv', h('dt', 'Unit'), h('dd', h('code', sv.unit), ` (${sv.scope})`), sv.description ? [h('dt', 'Description'), h('dd', sv.description)] : null,
            h('dt', 'State'), h('dd', `${sv.active} (${sv.sub})`), h('dt', 'Restart policy'), h('dd', h('code', `Restart=${sv.restart}`), sv.restarts ? ` · restarted ${sv.restarts}× since the last start` : ''),
            sv.fragmentPath ? [h('dt', 'Unit file'), h('dd', h('code.small', sv.fragmentPath))] : null),
          h('div.set-rows.st-svc',
            h('div.set-row', h('div.set-info', h('div.set-title', h('span.set-label', 'Start when the machine boots')),
              h('div.set-desc', isStatic ? `${sv.unit} is ${sv.enabled}: it has no [Install] section, so something else (a socket, timer or another unit) starts it.` : 'Start the server automatically after a reboot or power cut.')), h('div.set-ctl', autostart)),
            h('div.set-row', h('div.set-info', h('div.set-title', h('span.set-label', 'Restart if it crashes')),
              h('div.set-desc', !sv.canEditRestart ? 'System services need root: run sudo systemctl edit and set Restart=on-failure.' : sv.restart !== 'no' && !sv.ownDropIn ? `The unit already sets Restart=${sv.restart}.` : 'Bring the server back 10 seconds after a crash (adds a small systemd drop-in). A force kill counts as a crash too.')), h('div.set-ctl', crash))),
          sv.scope === 'user' && enabled && sv.linger === false ? callout('warn', 'alert', 'Your user services only start when you log in', h('span', 'Turn on lingering so they start at boot: ', h('code', `sudo loginctl enable-linger ${sv.user}`), ' ', iconBtn('copy', 'Copy', () => copy(`sudo loginctl enable-linger ${sv.user}`, 'Command copied'))))
            : sv.scope === 'user' && sv.linger ? callout('ok', 'checkCircle', null, `Lingering is on for ${sv.user}: user services start at boot.`) : null));
      })();
    }

    // ---------- Advanced ----------
    function unknownKeys() { const known = new Set(st.data.schema.map((s) => s.key)); return [...new Set([...Object.keys(st.data.values), ...[...st.edits.keys()]])].filter((k) => !known.has(k)); }
    function unknownSchema(k) { return { key: k, label: k, group: 'advanced', type: 'string', default: '', desc: '', effect: 'restart', unknown: true, mono: true }; }
    function renderAdvanced(body) {
      body.append(rowsCard(null, st.data.schema.filter((s) => s.group === 'advanced' && visible(s))));
      const others = unknownKeys();
      body.append(h('div.card.st-card', h('div.card-head', icon('puzzle'), h('div', h('h2', 'Other settings'), h('div.sub', 'Keys in server.properties this page does not know (from mods or newer versions).')),
        h('div.actions', btn('Add', { icon: 'plus', size: 'sm', onclick: async () => {
          const k = await prompt({ title: 'Add a setting', label: 'Key', placeholder: 'some-setting', mono: true, confirm: 'Add', validate: (v) => (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v) ? 'Letters, digits, . _ and - only' : BY.has(v) || st.data.values[v] !== undefined ? 'That setting already exists' : null) });
          if (k) { setEdit(k, ''); renderMain(); }
        } }))),
      others.length ? h('div.set-rows', others.map((k) => row(unknownSchema(k)))) : h('div.body', h('p.small.dim', { style: { margin: 0 } }, 'None. Every key in the file is listed in the sections on the left.'))));
      body.append(h('div.row.wrap', btn('Open server.properties in the editor', { icon: 'fileText', onclick: () => ctx.navigate('files?path=server.properties') }),
        h('span.small.dim', 'For comments or anything this page can’t do.')));
    }

    async function reloadData() { const keep = new Map(st.edits); await load(); st.edits = keep; }

    // ---------- page-level wiring ----------
    const onKey = (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && st.edits.size) { e.preventDefault(); save(); } };
    const onBeforeUnload = (e) => { if (st.edits.size) { e.preventDefault(); e.returnValue = ''; } };
    // in-app navigation away with unsaved changes → ask first
    const onNav = async (e) => {
      const a = e.target.closest?.('a[href^="/"]');
      if (!a || !st.edits.size || e.ctrlKey || e.metaKey || e.button !== 0) return;
      if (a.getAttribute('href').startsWith(`/${ctx.sid}/settings`)) return;
      e.preventDefault(); e.stopPropagation();
      if (await confirm({ title: 'Discard unsaved changes?', message: `You have ${st.edits.size} unsaved change${st.edits.size === 1 ? '' : 's'} in Settings.`, confirm: 'Discard', danger: true })) { st.edits.clear(); ctx.navigate(a.getAttribute('href')); }
    };
    document.addEventListener('keydown', onKey);
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('click', onNav, true);
    let lastState = ctx.status?.service?.state;
    ctx.on('status', async (s) => {
      if (s.service?.state === lastState) return;
      lastState = s.service?.state;
      try { await reloadData(); if (!document.activeElement?.closest('.st-main')) renderMain(); } catch { /* keep the old view */ }
    });

    renderNav(); renderMain(); refreshBar();
    return () => { st.cleanups.forEach((f) => f()); document.removeEventListener('keydown', onKey); window.removeEventListener('beforeunload', onBeforeUnload); document.removeEventListener('click', onNav, true); };
  },
};

// ---------- helpers ----------
const clamp = (n, lo, hi) => Math.max(lo ?? -Infinity, Math.min(hi ?? Infinity, n));
const stepSize = (s, n) => (s.unit === 'ms' ? 1000 : s.key === 'spawn-protection' ? 1 : s.unit === 'blocks' && Math.abs(n) > 10000 ? 1000 : s.unit === '%' ? 10 : 1);
const fmtMB = (mb) => (mb >= 1024 ? `${Math.round((mb / 1024) * 10) / 10} GB` : `${mb} MB`);
function fmtVal(s, v) {
  if (s.type === 'bool') return v === 'true' ? 'on' : 'off';
  if (s.type === 'enum') return s.options.find((o) => o.value === v)?.label || v;
  return `${v}${s.unit ? ` ${s.unit}` : ''}`;
}
function localError(s, v) {
  if (!s || v === null) return null;
  if (s.type === 'int') {
    if (!/^-?\d+$/.test(String(v).trim())) return 'Enter a whole number';
    const n = Number(v);
    if (s.min != null && n < s.min) return `At least ${s.min}`;
    if (s.max != null && n > s.max) return `At most ${s.max}`;
  }
  if (/[\r\n]/.test(v) && s.key !== 'motd') return 'No line breaks';
  return null;
}
function randomToken(n) { const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'; const a = crypto.getRandomValues(new Uint8Array(n)); return [...a].map((x) => abc[x % abc.length]).join(''); }
// Java a Minecraft version needs (1.20.5+ → 21, 1.18+ → 17, 1.17 → 16; new year-based versions → 21+).
function javaNeeded(v) {
  if (!v) return null;
  const m = String(v).match(/^1\.(\d+)(?:\.(\d+))?/);
  if (!m) return /^\d{2}\./.test(v) ? 21 : null;
  const minor = Number(m[1]); const patch = Number(m[2] || 0);
  if (minor > 20 || (minor === 20 && patch >= 5)) return 21;
  if (minor >= 18) return 17;
  if (minor === 17) return 16;
  return 8;
}

// ---------- server list entry mock (also used by the Network page) ----------
// serverListEntry({ name }) → element with .update({ motd, online, max, latency, offline, icon, version, sample })
export function serverListEntry({ name }) {
  const iconEl = h('div.mcl-icon');
  const motd = h('div.mcl-motd');
  const count = h('span.mcl-count');
  const bars = h('span.mcl-ping');
  const el = h('div.mcl', iconEl, h('div.mcl-text', h('div.mcl-top', h('span.mcl-name', name), h('span.grow'), count, bars), motd));
  el.update = ({ motd: m = '', online = 0, max = 0, latency = null, offline = false, icon: url = null, version = null, hidePlayers = false }) => {
    clear(iconEl, url ? h('img', { src: url, alt: '' }) : defaultIcon());
    const lines = String(m || '').split('\n').slice(0, 2);
    clear(motd, offline && !m ? h('span.mc-4', "Can't connect to server") : lines.map((l) => h('div.mcl-line', mcText(l || ' '))));
    clear(count, offline ? null : hidePlayers ? '???' : h('span', h('span.mc-7', String(online)), h('span.mc-8', '/'), h('span.mc-7', String(max))));
    clear(bars, pingBars(offline ? null : latency));
    bars.dataset.tip = offline ? 'No connection' : latency != null ? `${latency} ms` : 'Pinging…';
    el.dataset.tip = version ? `Version ${version}` : '';
    if (!version) delete el.dataset.tip;
  };
  el.update({});
  return el;
}
function pingBars(ms) {
  const ns = 'http://www.w3.org/2000/svg'; const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 10 8'); svg.setAttribute('class', 'mcl-bars');
  const n = ms == null ? 0 : ms < 150 ? 5 : ms < 300 ? 4 : ms < 600 ? 3 : ms < 1000 ? 2 : 1;
  svg.innerHTML = ms == null && ms !== 0 ? '<path d="M2 1l6 6M8 1l-6 6" stroke="#ff5555" stroke-width="1.6"/>'
    : [0, 1, 2, 3, 4].map((i) => `<rect x="${i * 2}" y="${7 - (i + 1) * 1.4}" width="1.4" height="${(i + 1) * 1.4}" fill="${i < n ? '#55ff55' : '#555'}"/>`).join('');
  return svg;
}
function defaultIcon() {
  const c = h('canvas', { width: 16, height: 16, class: 'mcl-default' }); const g = c.getContext('2d');
  // little grass block, like Minecraft's "unknown server" pack icon
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
    const top = y < 5 + ((x * 7) % 3 === 0 ? 1 : 0);
    const n = ((x * 13 + y * 7) % 5) / 30;
    g.fillStyle = top ? `hsl(100, 45%, ${34 + n * 60}%)` : `hsl(25, 35%, ${28 + n * 60}%)`;
    g.fillRect(x, y, 1, 1);
  }
  return c;
}

// ---------- icon cropper ----------
function cropModal(file, ctx) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onerror = () => { URL.revokeObjectURL(url); toast.error("Couldn't read that image"); resolve(null); };
    img.onload = () => {
      const V = 280;
      const view = h('canvas.st-crop-view', { width: V * 2, height: V * 2 });
      const out = h('canvas.st-crop-out', { width: 64, height: 64 });
      const g = view.getContext('2d'); const og = out.getContext('2d');
      const cover = Math.max(V / img.width, V / img.height);
      let scale = cover; let ox = (V - img.width * scale) / 2; let oy = (V - img.height * scale) / 2;
      let sharp = img.width <= 128 && img.height <= 128;
      const zoom = h('input', { type: 'range', min: 1, max: 6, step: 0.01, value: 1, 'aria-label': 'Zoom' });
      const preview = serverListEntry({ name: ctx.status?.name || 'Minecraft Server' });
      const clampPos = () => { ox = Math.min(0, Math.max(V - img.width * scale, ox)); oy = Math.min(0, Math.max(V - img.height * scale, oy)); };
      const draw = () => {
        clampPos();
        g.setTransform(2, 0, 0, 2, 0, 0); g.imageSmoothingEnabled = !sharp; g.clearRect(0, 0, V, V);
        g.drawImage(img, ox, oy, img.width * scale, img.height * scale);
        og.imageSmoothingEnabled = !sharp; og.imageSmoothingQuality = 'high'; og.clearRect(0, 0, 64, 64);
        og.drawImage(img, -ox / scale, -oy / scale, V / scale, V / scale, 0, 0, 64, 64);
        preview.update({ motd: ctx.status?.motd || 'A Minecraft Server', online: ctx.status?.players?.length || 0, max: ctx.status?.maxPlayers || 20, latency: 20, icon: out.toDataURL('image/png') });
      };
      zoom.addEventListener('input', () => {
        const c = V / 2; const ns = cover * Number(zoom.value);
        ox = c - ((c - ox) / scale) * ns; oy = c - ((c - oy) / scale) * ns; scale = ns; draw();
      });
      let drag = null;
      view.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, ox, oy }; view.setPointerCapture(e.pointerId); });
      view.addEventListener('pointermove', (e) => { if (!drag) return; const k = V / view.getBoundingClientRect().width; ox = drag.ox + (e.clientX - drag.x) * k; oy = drag.oy + (e.clientY - drag.y) * k; draw(); });
      view.addEventListener('pointerup', () => { drag = null; });
      view.addEventListener('wheel', (e) => { e.preventDefault(); zoom.value = Math.max(1, Math.min(6, Number(zoom.value) * (e.deltaY < 0 ? 1.08 : 1 / 1.08))); zoom.dispatchEvent(new Event('input')); }, { passive: false });
      const sharpSw = switchEl(sharp, (on) => { sharp = on; draw(); });
      const m = modal({ title: 'Crop the server icon', icon: 'crop', wide: true, onClose: () => URL.revokeObjectURL(url),
        body: h('div.st-crop',
          h('div.col', h('div.st-crop-frame', view), h('div.row.st-crop-zoom', icon('minus'), zoom, icon('plus')), h('div.small.dim', 'Drag to move, scroll or use the slider to zoom.')),
          h('div.col.st-crop-side', h('div.small.muted', 'Result (64×64)'), h('div.row', { style: { gap: '14px', alignItems: 'flex-end' } }, h('div.st-crop-big', out), h('img.st-crop-small', { alt: '' })),
            h('label.row', sharpSw, h('div', h('div', 'Pixel-art scaling'), h('div.small.dim', 'Keeps hard edges; best for pixel art and small images.'))),
            h('div.small.muted', { style: { marginTop: '6px' } }, 'In the server list'), preview)),
        foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close(null) }), btn('Use this icon', { kind: 'primary', icon: 'check', onclick: () => out.toBlob((b) => close(b), 'image/png') })] });
      const small = m.el.querySelector('.st-crop-small');
      const syncSmall = () => { small.src = out.toDataURL('image/png'); };
      const origDraw = draw;
      const drawAll = () => { origDraw(); syncSmall(); };
      zoom.addEventListener('input', syncSmall); view.addEventListener('pointerup', syncSmall);
      sharpSw.input.addEventListener('change', syncSmall);
      drawAll();
      m.done.then((v) => resolve(v instanceof Blob ? v : null));
    };
    img.src = url;
  });
}
