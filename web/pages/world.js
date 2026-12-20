// World: overview (seed, size, time, weather, spawn), quick time/weather/difficulty controls, game rules editor,
// data packs, world border + spawn, live map (BlueMap/squaremap/Dynmap via the proxy), and world management
// (switch worlds, clean up old copies, new world, reset the Nether/End) in a clearly separated danger zone.
import { h, clear, btn, iconBtn, switchEl, seg, tabs, toast, modal, confirm, empty, skeleton, callout, badge, card, field,
  bytes, ago, dateTime, num, plural, debounce, useCss, icon, copy } from '/js/ui.js';

const TABS = [
  { id: 'overview', label: 'Overview', icon: 'globe' },
  { id: 'rules', label: 'Game rules', icon: 'sliders' },
  { id: 'datapacks', label: 'Data packs', icon: 'package' },
  { id: 'border', label: 'Border & spawn', icon: 'frame' },
  { id: 'map', label: 'Map', icon: 'map' },
  { id: 'manage', label: 'Worlds', icon: 'layers' },
];
const GEN = {
  'minecraft:normal': ['Default', 'Normal Minecraft terrain.'],
  'minecraft:flat': ['Superflat', 'Completely flat. Good for building and testing.'],
  'minecraft:large_biomes': ['Large biomes', 'Like Default, but every biome is 16 times bigger.'],
  'minecraft:amplified': ['Amplified', 'Extreme mountains and deep valleys. Needs a strong server.'],
  'minecraft:single_biome_surface': ['Single biome', 'One biome everywhere.'],
  'minecraft:debug_all_block_states': ['Debug', 'Every block state in a grid (debug world).'],
};
const DIFF = [
  { value: 'peaceful', label: 'Peaceful', text: 'No hostile mobs, health and hunger refill.' },
  { value: 'easy', label: 'Easy', text: 'Hostile mobs deal less damage, hunger never kills.' },
  { value: 'normal', label: 'Normal', text: 'The standard challenge; starving stops at half a heart.' },
  { value: 'hard', label: 'Hard', text: 'Mobs hit hard, starving can kill, zombies break doors.' },
];
const TIMES = [['sunrise', 'Sunrise', 'sunrise'], ['day', 'Morning', 'sun'], ['noon', 'Noon', 'sun'], ['sunset', 'Sunset', 'sunset'], ['night', 'Night', 'moon'], ['midnight', 'Midnight', 'moon']];
const WEATHER = { clear: ['Clear', 'sun'], rain: ['Rain', 'rain'], thunder: ['Thunder', 'storm'] };
const CATS = ['Players', 'Mobs', 'Drops', 'World', 'Chat', 'Commands', 'Other'];

// Minecraft day time (0 = 06:00) → "14:30"
export const clock = (daytime) => {
  const t = ((Number(daytime) % 24000) + 24000) % 24000;
  const hh = Math.floor(t / 1000 + 6) % 24; const mm = Math.floor(((t % 1000) / 1000) * 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
};
const isNight = (daytime) => { const t = Number(daytime) % 24000; return t >= 12542 && t < 23460; };
const dimName = (id) => ({ 'minecraft:overworld': 'Overworld', 'minecraft:the_nether': 'Nether', 'minecraft:the_end': 'End' })[id] || id;

export default {
  async mount(el, ctx) {
    useCss('/css/pages/world.css');
    el.classList.add('pg-world');
    let info = null;
    const timers = [];
    const progressEl = h('div');
    const tabFromSub = (sub) => (TABS.find((t) => t.id === sub[0]) ? sub[0] : 'overview');
    const RENDER = {};
    let t = null; let current = tabFromSub(ctx.sub);

    const running = () => ctx.status?.service?.state === 'active';
    const online = () => running() && ctx.status?.online;

    async function loadInfo(fresh) { info = await ctx.api.get(`/world${fresh ? '?fresh=1' : ''}`); return info; }

    ctx.on('world-progress', (p) => {
      if (p.done || p.error) { clear(progressEl); return; }
      clear(progressEl, h('div.card.wp', h('span.spinner'), h('div.grow', h('div.strong', p.message || 'Working…'))));
    });

    // ================= overview =================
    RENDER.overview = (body) => {
      clear(body, h('div.col', h('div.card', { style: { padding: '18px' } }, skeleton(3, 18)), h('div.grid.c4', Array.from({ length: 4 }, () => h('div.card.stat', skeleton(2))))));
      let alive = true;
      const heroEl = h('div'); const statsEl = h('div.grid.c4.stats'); const controlsEl = h('div.grid.c2.controls'); const mapEl = h('div');
      const draw = () => {
        if (!alive || !info) return;
        renderHero(heroEl); renderStats(statsEl); updateSky(controlsEl);
      };
      (async () => {
        try { await loadInfo(); } catch (e) { clear(body, empty('alert', "Couldn't read the world", e.message, btn('Try again', { icon: 'refresh', onclick: () => RENDER.overview(body) }))); return; }
        if (!alive) return;
        if (!info.exists) {
          clear(body, card(null, {}, empty('globe', `No world called "${info.level}" yet`, running() ? 'The server is generating it right now.' : 'Start the server once and Minecraft creates it.',
            !running() ? btn('Start the server', { icon: 'play', kind: 'primary', onclick: () => ctx.api.power('start').then(() => toast('Starting…')) }) : null)));
          return;
        }
        clear(body, h('div.col.ov', heroEl, statsEl, controlsEl, mapEl));
        renderControls(controlsEl); draw(); renderMapPreview(mapEl);
      })();
      const tick = setInterval(async () => { if (document.hidden || !alive || !online()) return; try { await loadInfo(); draw(); } catch { /* keep old */ } }, 15000);
      return () => { alive = false; clearInterval(tick); };
    };

    function renderHero(el2) {
      let shown = false;
      const seedVal = h('span.seed-val.mono', '•••••••••••••');
      const toggle = iconBtn('eye', 'Show the seed', () => { shown = !shown; seedVal.textContent = shown ? info.seed : '•••••••••••••'; toggle.replaceChildren(icon(shown ? 'eyeOff' : 'eye')); });
      const gen = GEN[info.generator] || [info.generator || 'Unknown', ''];
      clear(el2, h('div.card.hero',
        h('div.hero-mark', icon('globe')),
        h('div.grow',
          h('div.row.wrap', h('h2.world-name', info.level),
            info.version ? badge(info.version, 'green') : null,
            badge(gen[0], '', 'layers'),
            info.hardcore ? badge('Hardcore', 'red', 'skull') : null,
            info.difficulty ? badge(DIFF.find((d) => d.value === info.difficulty)?.label || info.difficulty, 'orange') : null,
            !info.generateStructures ? badge('No structures', '') : null),
          h('div.small.muted', info.lastPlayed ? `Last saved ${ago(info.savedAt || info.lastPlayed)}` : '', running() ? '' : ' · server offline: showing the saved state')),
        info.seed != null ? h('div.seed', h('div.label-text.dim', 'Seed'), h('div.row', seedVal, toggle, iconBtn('copy', 'Copy the seed', () => copy(info.seed, 'Seed copied')))) : null));
    }

    function renderStats(el2) {
      const sz = info.sizes;
      const parts = sz ? [['Overworld', sz.overworld, 'ow'], ['Nether', sz.nether, 'ne'], ['End', sz.end, 'en'], ...sz.other.map((o) => [o.id, o.size, 'ot'])].filter((p) => p[1]) : [];
      const sum = parts.reduce((a, p) => a + p[1], 0) || 1;
      const tm = info.time; const w = info.weather; const night = tm && isNight(tm.daytime);
      const tile = (ic, label, value, foot) => h('div.card.stat', h('div.label', icon(ic), label), h('div.value', value), foot ? h('div.foot', foot) : null);
      clear(el2,
        tile('disk', 'Size on disk', sz ? bytes(sz.total) : '–', parts.length ? h('div.col', { style: { gap: '6px' } },
          h('div.dimbar', parts.map((p) => h(`i.${p[2]}`, { style: { width: `${(p[1] / sum) * 100}%` }, 'data-tip': `${dimName(p[0])}: ${bytes(p[1])}` }))),
          h('div.row.wrap.legend', parts.slice(0, 3).map((p) => h('span', h(`i.${p[2]}`), `${dimName(p[0])} ${bytes(p[1])}`)))) : null),
        tile(night ? 'moon' : 'sun', 'Time', tm ? h('span', clock(tm.daytime), h('small', `day ${num(tm.day)}`)) : '–', tm?.source === 'saved' ? 'as of the last save' : tm ? (night ? 'Night: monsters spawn outside' : 'Daytime') : null),
        tile(WEATHER[w?.state]?.[1] || 'cloud', 'Weather', w ? WEATHER[w.state][0] : '–', w ? (w.source === 'saved' ? 'as of the last save' : w.state === 'clear' ? 'Clear skies' : w.state === 'rain' ? 'Rain (snow in cold biomes)' : 'Thunderstorm: monsters spawn in the open') : null),
        tile('mapPin', 'World spawn', info.spawn ? h('span.mono.coords', `${info.spawn.x} ${info.spawn.y} ${info.spawn.z}`) : '–',
          info.border ? `Border ${info.border.size >= 59999968 ? 'off (full size)' : `${num(info.border.size)} blocks wide`}` : null));
    }

    function renderControls(el2) {
      const live = online();
      const off = !live ? h('div.small.dim', 'Start the server to change these.') : null;
      let rules = null;
      const cycleRow = h('div.row.wrap.cycles');
      const loadCycles = async () => {
        if (!live) return;
        try { rules = (await ctx.api.get('/world/gamerules')).rules; } catch { return; }
        const r = (id) => rules.find((x) => x.id === id || x.id === { advance_time: 'doDaylightCycle', advance_weather: 'doWeatherCycle' }[id]);
        clear(cycleRow, [['advance_time', 'Daylight cycle', 'Off freezes the time of day'], ['advance_weather', 'Weather cycle', 'Off keeps the current weather']].map(([id, label, tip]) => {
          const rule = r(id); if (!rule) return null;
          return h('label.cycle', { 'data-tip': tip }, switchEl(rule.value, async (v) => { await ctx.api.put(`/world/gamerules/${encodeURIComponent(rule.key)}`, { value: v }); toast.ok(`${label} ${v ? 'on' : 'off'}`); }), h('span', label));
        }));
      };
      const setTime = (k, label) => async () => { const r = await ctx.api.post('/world/time', { set: k }); toast.ok(`Time set to ${label.toLowerCase()}`, { sub: r.time ? `${clock(r.time.daytime)} · day ${r.time.day}` : undefined }); await loadInfo(); renderStats(el2.parentNode.querySelector('.stats')); };
      const setWeather = (k) => async () => { await ctx.api.post('/world/weather', { weather: k }); toast.ok(`Weather: ${WEATHER[k][0].toLowerCase()}`); await loadInfo(); renderStats(el2.parentNode.querySelector('.stats')); };
      clear(el2,
        card('Time & weather', { icon: 'sun', sub: live ? 'Changes apply instantly for everyone' : null },
          h('div.col',
            skyBar(live),
            h('div.time-grid', TIMES.map(([k, label, ic]) => btn(label, { icon: ic, size: 'sm', disabled: !live, onclick: setTime(k, label) }))),
            h('div.row.wrap', { style: { gap: '6px' } }, Object.entries(WEATHER).map(([k, [label, ic]]) => btn(label, { icon: ic, size: 'sm', kind: info.weather?.state === k ? 'primary' : '', disabled: !live, onclick: setWeather(k) }))),
            cycleRow, off)),
        card('Difficulty', { icon: 'skull', sub: info.hardcore ? 'Hardcore worlds are always Hard' : 'Saved to server.properties too' },
          h('div.col.diffs', DIFF.map((d) => h(`button.diff${info.difficulty === d.value ? '.on' : ''}`, { type: 'button', disabled: !live && false, dataset: { v: d.value }, onclick: async (e) => {
            const b = e.currentTarget; if (b.classList.contains('on')) return;
            try {
              await ctx.api.post('/world/difficulty', { difficulty: d.value }); info.difficulty = d.value;
              el2.querySelectorAll('.diff').forEach((x) => x.classList.toggle('on', x.dataset.v === d.value));
              toast.ok(`Difficulty: ${d.label}`, { sub: live ? undefined : 'Applies when the server starts' });
              renderHero(el2.parentNode.querySelector('.ov > div'));
            } catch (err) { toast.error(err.message); }
          } }, h('span.radio'), h('span.grow', h('b', d.label), h('span.small.muted', d.text)))),
          info.difficultyLocked ? callout('warn', 'lock', null, 'The difficulty is locked in this world (set in single player); the server may ignore changes.') : null)));
      loadCycles();
    }

    // A day strip (06:00 → 06:00) with the current time marked; click to set the time there.
    function skyBar(live) {
      const marker = h('i.sky-now');
      const bar = h(`div.sky${live ? '.live' : ''}`, { 'data-tip': live ? 'Click to set the time' : null, onclick: async (e) => {
        if (!live) return;
        const r = e.currentTarget.getBoundingClientRect();
        const ticks = Math.round(((e.clientX - r.left) / r.width) * 24000 / 100) * 100;
        const res = await ctx.api.post('/world/time', { set: ticks % 24000 }).catch((err) => toast.error(err.message));
        if (res?.time) { info.time = { ...res.time, source: 'live' }; toast.ok(`Time set to ${clock(res.time.daytime)}`); renderStats(el.querySelector('.stats')); updateSky(el); }
      } }, marker);
      return h('div.sky-wrap', bar, h('div.sky-labels', ['06:00', '12:00', '18:00', '00:00', '06:00'].map((x) => h('span', x))));
    }
    function updateSky(root) {
      const m = root.querySelector('.sky-now');
      if (!m || !info?.time) return;
      m.style.left = `${((info.time.daytime % 24000) / 24000) * 100}%`;
      m.dataset.tip = clock(info.time.daytime);
    }

    async function renderMapPreview(el2) {
      const m = await ctx.api.get('/world/map').catch(() => null);
      if (!m) return;
      if (m.found?.reachable) {
        clear(el2, card(`Live map · ${m.found.mod}`, { icon: 'map', actions: [btn('Full screen', { size: 'sm', icon: 'external', onclick: () => t.show('map') })] },
          h('div.map-frame.small-frame', h('iframe', { src: `${ctx.api.base}/map/`, title: `${m.found.mod} map`, loading: 'lazy' }))));
      } else clear(el2, mapCard(m.found));
    }

    function mapCard(found) {
      if (found) {
        return card(`${found.mod} is installed`, { icon: 'map' },
          callout('warn', 'alert', running() ? `The ${found.mod} web map isn't answering on port ${found.port}` : 'The server is offline',
            found.note || (running() ? `Check that its web server is enabled in its config (port ${found.port}) and that it finished starting.` : 'Start the server to see the map.')));
      }
      return card('Live map', { icon: 'map', sub: 'Not installed' },
        h('div.mapless',
          h('div.grow', h('p', 'A map mod renders your world into a web map you can browse here, with players moving on it in real time.'),
            h('ul.maps',
              h('li', h('b', 'BlueMap'), ' — 3D map you can fly through. The prettiest; uses more CPU and disk while rendering.'),
              h('li', h('b', 'squaremap'), ' — fast, light 2D top-down map.'),
              h('li', h('b', 'Dynmap'), ' — the classic 2D map with many add-ons.')),
            h('div.row.wrap', { style: { marginTop: '12px' } },
              btn('Find BlueMap', { icon: 'package', kind: 'primary', size: 'sm', onclick: () => ctx.navigate('mods/browse?q=bluemap') }),
              btn('Find squaremap', { icon: 'package', size: 'sm', onclick: () => ctx.navigate('mods/browse?q=squaremap') }))),
          h('div.map-art', icon('map'))));
    }

    // ================= game rules =================
    RENDER.rules = (body) => {
      let data = null; let q = ''; let cat = 'All'; let changedOnly = false; let alive = true;
      const listEl = h('div', skeleton(8, 16));
      const searchInput = h('input.input', { placeholder: 'Search game rules, e.g. "keep inventory" or "mob"', type: 'search' });
      const chipsEl = h('div.row.wrap.chips');
      const headEl = h('div');
      clear(body, h('div.col', headEl, h('div.card.flush', h('div.rules-toolbar', h('div.input-wrap.grow', icon('search'), searchInput), chipsEl), listEl)));
      searchInput.addEventListener('input', debounce(() => { q = searchInput.value.trim().toLowerCase(); renderRules(); }, 120));

      async function load() {
        try { data = await ctx.api.get('/world/gamerules'); } catch (e) { clear(listEl, empty('alert', "Couldn't load game rules", e.message)); return; }
        if (!alive) return;
        renderHead(); renderRules();
      }
      function renderHead() {
        const changed = data.rules.filter((r) => r.changed);
        clear(headEl,
          !data.editable ? callout('info', 'info', data.source === 'saved' ? 'The server is offline' : "Game rules can't be read right now",
            data.source === 'saved' ? 'These are the rules saved in the world. Start the server to change them.' : 'Turn on RCON or the management API in Settings → Connections.') : null,
          changed.length && data.editable ? h('div.row.wrap.changed-bar', icon('info'), h('span.grow', `${plural(changed.length, 'rule')} differ${changed.length === 1 ? 's' : ''} from the Minecraft defaults.`),
            btn('Reset all to defaults', { size: 'sm', icon: 'undo', onclick: async () => {
              if (!(await confirm({ title: 'Reset game rules?', message: h('div', h('p', 'These go back to their default values:'), h('ul.small', changed.map((r) => h('li', `${r.label}: ${fmt(r, r.value)} → ${fmt(r, r.default)}`)))), confirm: 'Reset' }))) return;
              const r = await ctx.api.post('/world/gamerules/reset'); toast.ok(`Reset ${plural(r.reset.length, 'rule')}`); load();
            } })) : null);
      }
      const fmt = (r, v) => (r.type === 'boolean' ? (v ? 'on' : 'off') : `${num(v)}${r.unit ? ' ' + r.unit : ''}`);
      function renderRules() {
        const rules = data.rules;
        const counts = Object.fromEntries(CATS.map((c) => [c, rules.filter((r) => r.category === c).length]));
        const changedCount = rules.filter((r) => r.changed).length;
        clear(chipsEl, ['All', ...CATS.filter((c) => counts[c])].map((c) => h(`button.chip${cat === c ? '.on' : ''}`, { type: 'button', onclick: () => { cat = c; renderRules(); } }, c)),
          changedCount ? h(`button.chip${changedOnly ? '.on' : ''}`, { type: 'button', onclick: () => { changedOnly = !changedOnly; renderRules(); } }, icon('filter'), `Changed (${changedCount})`) : null);
        const match = (r) => (cat === 'All' || r.category === cat) && (!changedOnly || r.changed) && (!q || `${r.label} ${r.id} ${r.description || ''}`.toLowerCase().includes(q));
        const shown = rules.filter(match);
        if (!shown.length) { clear(listEl, empty('search', 'No game rules match', q ? `Nothing for "${q}".` : 'Try another category.')); return; }
        const groups = CATS.map((c) => [c, shown.filter((r) => r.category === c).sort((a, b) => (a.order ?? 999) - (b.order ?? 999) || a.id.localeCompare(b.id))]).filter(([, l]) => l.length);
        clear(listEl, groups.map(([c, list]) => h('div.rule-group', h('div.group-head', c, h('span.dim', String(list.length))), list.map(ruleRow))));
      }
      function ruleRow(r) {
        let control;
        if (r.type === 'boolean') control = switchEl(r.value, (v) => save(r, v), { disabled: !data.editable });
        else {
          const input = h('input.input.sm.num', { type: 'number', value: r.value, disabled: !data.editable, step: 1 });
          const commit = async () => {
            const v = Number(input.value);
            if (input.value === '' || !Number.isInteger(v)) { input.value = r.value; toast.error('Whole numbers only'); return; }
            if (v === r.value) return;
            try { await save(r, v); } catch (e) { input.value = r.value; toast.error(e.message); }
          };
          input.addEventListener('change', commit);
          input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); if (e.key === 'Escape') { input.value = r.value; input.blur(); } });
          control = h('div.num-wrap', input, r.unit ? h('span.unit', r.unit) : null);
        }
        const row = h(`div.rule${r.changed ? '.changed' : ''}${r.type === 'boolean' ? '' : '.int'}`, { dataset: { key: r.key } },
          h('div.grow',
            h('div.row.wrap.rule-title', h('span.title', r.label), r.changed ? h('span.changed-dot', { 'data-tip': `Default: ${fmt(r, r.default)}` }) : null, h('code.rule-id', r.id)),
            r.description ? h('div.desc', r.description) : null),
          h('div.row.rule-ctl',
            r.changed && data.editable ? iconBtn('undo', `Reset to default (${fmt(r, r.default)})`, () => save(r, r.default).then(() => { const n = row.querySelector('.rule-ctl input'); if (n && r.type !== 'boolean') n.value = r.default; })) : null,
            control));
        return row;
      }
      async function save(r, v) {
        await ctx.api.put(`/world/gamerules/${encodeURIComponent(r.key)}`, { value: v });
        apply(r.key, v);
        toast.ok(`${r.label}: ${fmt(r, v)}`);
      }
      function apply(key, value) {
        const r = data?.rules.find((x) => x.key === key || x.id === key || `minecraft:${x.id}` === key);
        if (!r || r.value === value) return;
        r.value = value; r.changed = r.default != null && value !== r.default;
        const old = listEl.querySelector(`.rule[data-key="${CSS.escape(r.key)}"]`);
        if (old && !old.contains(document.activeElement)) old.replaceWith(ruleRow(r));
        renderHead();
      }
      ctx.on('notification', (n) => { if (alive && n.method === 'gamerules/updated' && n.params) apply(n.params.key, n.params.value); });
      load();
      return () => { alive = false; };
    };

    // ================= data packs =================
    RENDER.datapacks = (body) => {
      let alive = true;
      const listEl = h('div', skeleton(4, 18));
      const fileInput = h('input', { type: 'file', accept: '.zip', multiple: true, style: { display: 'none' }, onchange: () => { const fs = [...fileInput.files]; fileInput.value = ''; uploadAll(fs); } });
      const drop = h('div.dropzone', { onclick: () => fileInput.click() }, icon('upload'), h('div', h('b', 'Add a data pack'), h('div.small.muted', 'Drop .zip files here or click to choose. They are installed into this world and turned on.')), fileInput);
      drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
      drop.addEventListener('dragleave', () => drop.classList.remove('over'));
      drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); uploadAll([...e.dataTransfer.files]); });
      clear(body, h('div.col', h('p.muted.intro', 'Data packs change recipes, loot, advancements, world generation and more without mods. Each world has its own.'), drop, listEl));
      async function load() {
        let d;
        try { d = await ctx.api.get('/world/datapacks'); } catch (e) { clear(listEl, empty('alert', "Couldn't load data packs", e.message)); return; }
        if (!alive) return;
        const live = d.source === 'live';
        const enabled = d.packs.filter((p) => p.enabled); const other = d.packs.filter((p) => !p.enabled);
        const row = (p) => h('div.list-item.pack',
          h(`div.pack-icon.${p.file ? 'world' : p.experimental ? 'exp' : 'builtin'}`, icon(p.file ? 'package' : p.experimental ? 'sparkles' : 'box')),
          h('div.grow',
            h('div.row.wrap', h('span.title', p.label || (p.file ? p.file.replace(/\.zip$/i, '') : p.id)),
              p.experimental ? badge('Experiment', 'purple') : p.file ? badge('This world', 'orange') : badge(p.source || 'built-in'),
              p.pending ? badge('Not loaded yet', 'gold') : null),
            h('div.sub', p.experimental ? 'Experimental features can only be turned on when a world is created (Worlds → New world).' : h('span.mono', p.id), p.size ? ` · ${bytes(p.size)}` : '')),
          h('div.row', { style: { gap: '6px' } },
            p.removable ? iconBtn('trash', 'Remove this data pack', async () => {
              if (!(await confirm({ title: `Remove ${p.file}?`, message: 'It is turned off and moved out of the world into .spawnpoint/removed-datapacks, so you can get it back from Files.', confirm: 'Remove', danger: true }))) return;
              await ctx.api.del(`/world/datapacks/${encodeURIComponent(p.file)}`); toast.ok('Data pack removed'); load();
            }) : null,
            switchEl(p.enabled, async (on) => { await ctx.api.post('/world/datapacks/toggle', { id: p.id, enable: on }); toast.ok(`${on ? 'Enabled' : 'Disabled'} ${p.label || p.file || p.id}`); load(); },
              { disabled: !live || p.experimental || p.id === 'vanilla' })));
        clear(listEl,
          !live ? callout('info', 'info', 'The server is offline', 'Showing what the world had enabled when it was last saved. Start the server to turn packs on or off.') : null,
          card('Enabled', { icon: 'checkCircle', sub: enabled.length > 1 ? 'Later packs win when two change the same thing' : null }, enabled.length ? h('div.list.flushlist', enabled.map(row)) : empty('package', 'Nothing enabled', null)),
          other.length ? card('Available', { icon: 'package' }, h('div.list.flushlist', other.map(row))) : null);
      }
      async function uploadAll(files) {
        for (const f of files) {
          if (!/\.zip$/i.test(f.name)) { toast.error(`${f.name} is not a .zip`); continue; }
          try {
            const r = await ctx.api.upload(`/world/datapacks/upload?name=${encodeURIComponent(f.name)}`, f);
            toast.ok(`Installed ${r.name}`, { sub: r.enabled ? 'Turned on.' : online() ? 'Turn it on below.' : 'It loads when the server starts.' });
          } catch (e) { toast.error(`${f.name}: ${e.message}`); }
        }
        load();
      }
      load();
      return () => { alive = false; };
    };

    // ================= border & spawn =================
    RENDER.border = (body) => {
      clear(body, skeleton(6, 18));
      (async () => {
        try { await loadInfo(); } catch (e) { clear(body, empty('alert', "Couldn't read the world", e.message)); return; }
        const b = info.border || { centerX: 0, centerZ: 0, size: 59999968, warningBlocks: 5, warningTime: 15, damagePerBlock: 0.2, safeZone: 5 };
        const live = online();
        const inp = (v, attrs = {}) => h('input.input.num', { type: 'number', value: v, disabled: !live, ...attrs });
        const size = inp(b.size >= 59999968 ? 59999968 : Math.round(b.size), { min: 1, max: 59999968 });
        const over = inp(0, { min: 0 });
        const cx = inp(Math.round(b.centerX * 10) / 10, { step: 0.5 }); const cz = inp(Math.round(b.centerZ * 10) / 10, { step: 0.5 });
        const wd = inp(b.warningBlocks, { min: 0 }); const wt = inp(Math.round(b.warningTime), { min: 0 });
        const dmg = inp(Math.round(b.damagePerBlock * 100) / 100, { min: 0, step: 0.1 }); const buf = inp(b.safeZone, { min: 0 });
        const preset = (n, label) => h('button.chip', { type: 'button', disabled: !live, onclick: () => { size.value = n; } }, label);
        const protEl = h('div');
        if (live && ctx.status?.channels?.management) {
          ctx.api.rpc('serversettings/spawn_protection_radius').then((radius) => {
            const pin = h('input.input.num', { type: 'number', min: 0, max: 1000, value: radius });
            pin.addEventListener('change', async () => {
              const v = Math.max(0, Math.round(Number(pin.value) || 0));
              try { await ctx.api.rpc('serversettings/spawn_protection_radius/set', [v]); toast.ok(v ? `Spawn protection: ${v} blocks` : 'Spawn protection off'); } catch (e) { toast.error(e.message); }
            });
            clear(protEl, h('div.field.inline', h('div', h('label', 'Spawn protection'), h('div.hint', 'Players who are not operators cannot build within this many blocks of spawn. 0 = off.')), pin));
          }).catch(() => {});
        }
        const sx = inp(info.spawn?.x ?? 0); const sy = inp(info.spawn?.y ?? 64); const sz = inp(info.spawn?.z ?? 0);
        const boxPx = Math.round(18 + Math.min(1, Math.log10(Math.max(10, b.size)) / Math.log10(59999968)) * 112);
        const off = (v, c) => Math.max(-boxPx / 2, Math.min(boxPx / 2, ((v - c) / Math.max(1, b.size)) * boxPx));
        const diag = h('div.border-diag', h('div.bd-box', { style: { width: `${boxPx}px`, height: `${boxPx}px` } }, h('span', b.size >= 59999968 ? 'no border' : `${num(b.size)} blocks`)),
          info.spawn ? h('i.bd-spawn', { 'data-tip': 'World spawn', style: { transform: `translate(${off(info.spawn.x, b.centerX)}px, ${off(info.spawn.z, b.centerZ)}px)` } }) : null);
        clear(body, h('div.grid.c2.border-tab',
          card('World border', { icon: 'frame', sub: 'The edge of the playable world' },
            h('div.col',
              !live ? callout('info', 'info', null, 'Start the server to change the border.') : null,
              diag,
              b.target && Math.round(b.target) !== Math.round(b.size) ? callout('info', 'info', null, `The border is moving towards ${num(b.target)} blocks.`) : null,
              field('Diameter (blocks)', size, 'Full width of the square. 59,999,968 = no border.'),
              h('div.row.wrap', { style: { gap: '6px' } }, preset(1000, '1k'), preset(5000, '5k'), preset(10000, '10k'), preset(20000, '20k'), preset(50000, '50k'), preset(59999968, 'No border')),
              field('Move there over (seconds)', over, '0 = instantly. A slow shrink gives players time to get inside.'),
              h('div.grid.c2', field('Center X', cx), field('Center Z', cz)),
              h('div.row', btn('Use the world spawn as center', { size: 'sm', icon: 'mapPin', disabled: !live || !info.spawn, onclick: () => { cx.value = info.spawn.x; cz.value = info.spawn.z; } })),
              h('details.more', h('summary', 'Warnings and damage'),
                h('div.grid.c2', { style: { marginTop: '10px' } },
                  field('Warning distance', wd, 'Screen turns red this many blocks from the border.'), field('Warning time (s)', wt, 'Warn when a moving border reaches you within this time.'),
                  field('Damage per block', dmg, 'Hearts lost per second, per block outside the safe zone.'), field('Safe zone (blocks)', buf, 'No damage this far past the border.'))),
              h('div.row.between', h('span'), btn('Apply border', { kind: 'primary', icon: 'check', disabled: !live, onclick: async () => {
                const body2 = { centerX: cx.value, centerZ: cz.value, size: size.value, over: over.value, warningDistance: wd.value, warningTime: wt.value, damage: dmg.value, buffer: buf.value };
                if (Number(size.value) < b.size && Number(size.value) < 59999968 && !(await confirm({ title: 'Shrink the border?', message: 'Players and builds outside the new border take damage until they get back inside. Nothing is deleted.', confirm: 'Shrink' }))) return;
                await ctx.api.post('/world/border', body2); toast.ok('World border updated'); RENDER.border(body);
              } })))),
          card('World spawn', { icon: 'mapPin', sub: 'Where new players and players without a bed appear' },
            h('div.col',
              h('div.grid.c3', field('X', sx), field('Y', sy), field('Z', sz)),
              h('div.small.muted', 'Tip: stand where you want it in game, press F3 and read your block position. Players appear within the spawn radius game rule around this point.'),
              protEl,
              h('div.row.between', h('span.small.dim', info.spawn ? `Now: ${info.spawn.x} ${info.spawn.y} ${info.spawn.z} (${dimName(info.spawn.dimension)})` : ''),
                btn('Set spawn', { kind: 'primary', icon: 'check', disabled: !live, onclick: async () => { await ctx.api.post('/world/spawn', { x: sx.value, y: sy.value, z: sz.value }); toast.ok('World spawn moved'); RENDER.border(body); } }))))));
      })();
    };

    // ================= map =================
    RENDER.map = (body) => {
      clear(body, skeleton(3, 18));
      (async () => {
        const m = await ctx.api.get('/world/map').catch((e) => ({ error: e.message }));
        if (m.error) { clear(body, empty('alert', "Couldn't check for a map mod", m.error)); return; }
        if (!m.found?.reachable) { clear(body, mapCard(m.found)); return; }
        clear(body, h('div.col',
          h('div.row.between', h('div.small.muted', `${m.found.mod} on port ${m.found.port}, shown through spawnpoint.`), btn('Open in a new tab', { size: 'sm', icon: 'external', onclick: () => window.open(`${ctx.api.base}/map/`, '_blank', 'noopener') })),
          h('div.map-frame.big-frame', h('iframe', { src: `${ctx.api.base}/map/`, title: `${m.found.mod} map` }))));
      })();
    };

    // ================= worlds & danger zone =================
    RENDER.manage = (body) => {
      clear(body, skeleton(6, 18));
      (async () => {
        let w;
        try { [w] = await Promise.all([ctx.api.get('/world/worlds'), info ? null : loadInfo()]); } catch (e) { clear(body, empty('alert', "Couldn't list worlds", e.message)); return; }
        const kindBadge = (x) => x.active ? badge('In use', 'green', 'check') : x.kind === 'pre-restore' ? badge('Kept by a restore', 'purple') : x.kind === 'old' ? badge('Replaced by a new world', 'purple') : x.kind === 'dimension' ? badge('Dimension folder', '') : null;
        const worldRow = (x) => h(`div.list-item.wrow${x.active ? '.active' : ''}`,
          h('div.w-icon', icon(x.active ? 'globe' : 'folder')),
          h('div.grow',
            h('div.row.wrap', h('span.title.mono', x.name), kindBadge(x), x.hardcore ? badge('Hardcore', 'red') : null),
            h('div.sub', [bytes(x.size), x.version, x.lastPlayed ? `saved ${ago(x.lastPlayed)}` : null].filter(Boolean).join(' · '))),
          x.active ? null : h('div.row', { style: { gap: '6px' } },
            x.kind !== 'dimension' ? btn('Switch to', { size: 'sm', icon: 'refresh', onclick: () => switchTo(x) }) : null,
            iconBtn('trash', 'Delete this folder', () => delFolder(x))));
        const leftoverRow = (x) => h('div.list-item.wrow',
          h('div.w-icon', icon('folder')),
          h('div.grow', h('div.row.wrap', h('span.title.mono', x.name), badge({ reset: 'Reset dimension', staging: 'Unfinished restore', 'pre-restore-files': 'Server files before a restore' }[x.kind] || 'Leftover', '')), h('div.sub', bytes(x.size))),
          iconBtn('trash', 'Delete this folder', () => delFolder(x)));
        const kept = w.worlds.filter((x) => !x.active);
        clear(body, h('div.col.manage',
          card('Worlds in the server folder', { icon: 'layers', sub: 'Switching restarts the server with the other world; nothing is deleted' },
            h('div.list.flushlist', w.worlds.map(worldRow))),
          w.leftovers.length ? card('Other leftovers', { icon: 'folder', sub: 'Folders spawnpoint kept aside, just in case' }, h('div.list.flushlist', w.leftovers.map(leftoverRow))) : null,
          kept.length || w.leftovers.length ? h('div.small.dim', `Old copies use ${bytes([...kept, ...w.leftovers].reduce((a, b) => a + b.size, 0))}.`) : null,
          h('div.danger-zone',
            h('div.dz-head', icon('alert'), h('div', h('h2', 'Danger zone'), h('div.small.muted', 'Each of these makes a backup first and keeps the old folders, but players will notice.'))),
            dzRow('New world', 'Generate a fresh world with a new seed and options. The current one is kept as a folder you can switch back to.', btn('New world…', { kind: 'danger', icon: 'sparkles', onclick: newWorld })),
            dzRow('Reset the Nether', 'Regenerates the Nether from scratch, e.g. after an update added new biomes. Portals relink on first use.', btn('Reset the Nether…', { kind: 'danger', icon: 'refresh', onclick: () => resetDim('nether') })),
            dzRow('Reset the End', 'Regenerates the End: new outer islands, and the dragon fight is back.', btn('Reset the End…', { kind: 'danger', icon: 'refresh', onclick: () => resetDim('end') })))));
      })();
      const dzRow = (title, text, button) => h('div.dz-row', h('div.grow', h('div.strong', title), h('div.small.muted', text)), button);

      async function switchTo(x) {
        const players = ctx.status?.players?.length || 0;
        if (!(await confirm({ title: `Switch to ${x.name}?`, icon: 'refresh', confirm: running() ? 'Switch and restart' : 'Switch',
          message: h('div', h('p', running() ? `The server restarts with ${x.name}.${players ? ` ${plural(players, 'player')} will be disconnected.` : ''}` : `The server uses ${x.name} the next time it starts.`),
            h('p.small.muted', `${info?.level || 'The current world'} stays in the server folder; you can switch back any time.`)) }))) return;
        try { await ctx.api.post('/world/switch', { name: x.name }); toast.ok(`Now using ${x.name}`); info = null; RENDER.manage(body); } catch (e) { toast.error(e.message); }
      }
      async function delFolder(x) {
        let archive = true;
        const ok = await confirm({ title: `Delete ${x.name}?`, danger: true, typeToConfirm: x.name, confirm: 'Delete',
          message: h('div.wd', h('p', `${x.name} (${bytes(x.size)}) is removed from the server folder.`),
            h('label.check', h('input', { type: 'checkbox', checked: true, onchange: (e) => { archive = e.target.checked; } }),
              h('span', h('b', 'Archive it into the backups first'), h('span.small.muted.block', 'Keeps a compressed copy you can restore later. Untick to free the space for good.')))) });
        if (!ok) return;
        try { const r = await ctx.api.del(`/world/folders/${encodeURIComponent(x.name)}${archive ? '?archive=1' : ''}`); toast.ok(`Deleted ${x.name}`, { sub: r.archived ? `Archived as ${r.archived}` : undefined }); RENDER.manage(body); }
        catch (e) { toast.error(e.message); }
      }
      async function resetDim(dim) {
        const name = dim === 'end' ? 'the End' : 'the Nether';
        const ok = await confirm({ title: `Reset ${name}?`, danger: true, typeToConfirm: `reset ${dim}`, confirm: `Reset ${name}`,
          message: h('div.wd', h('ol.steps', h('li', 'The whole world is backed up.'), h('li', 'The server stops' + (ctx.status?.players?.length ? ' and players are disconnected.' : '.')),
            h('li', `${name[0].toUpperCase() + name.slice(1)} is moved aside (kept in the server folder).`), h('li', 'The server starts and generates a fresh one when someone goes there.')),
          h('p.small.muted', { style: { marginTop: '10px' } }, `Everything built in ${name} disappears from the game, and players who are there now are moved to their spawn point.`)) });
        if (!ok) return;
        try { const r = await ctx.api.post('/world/reset-dimension', { dimension: dim }); toast.ok(`${name[0].toUpperCase() + name.slice(1)} was reset`, { sub: `Old copy: ${r.keptAs.join(', ')}` }); RENDER.manage(body); }
        catch (e) { toast.error(e.message); }
      }
      function newWorld() {
        const seed = h('input.input.mono', { placeholder: 'Random', maxlength: 100 });
        let type = 'minecraft:normal'; let structures = true; let hardcore = false; let diff = info?.difficulty || 'easy'; const exps = new Set();
        const typeDesc = h('span', GEN[type][1]);
        const name = h('input.input.mono', { placeholder: `${info?.level || 'world'} (the current one is kept as ${info?.level || 'world'}.old-…)`, maxlength: 64 });
        const typeSel = h('select.input', { onchange: () => { type = typeSel.value; typeDesc.textContent = GEN[type][1]; } },
          ['minecraft:normal', 'minecraft:flat', 'minecraft:large_biomes', 'minecraft:amplified', 'minecraft:single_biome_surface'].map((k) => h('option', { value: k }, GEN[k][0])));
        const err = h('div.hint.bad');
        const typed = h('input.input.mono', { autocomplete: 'off', placeholder: 'new world' });
        const goBtn = btn('Create the new world', { kind: 'danger solid', icon: 'sparkles', disabled: true, onclick: go });
        typed.addEventListener('input', () => { goBtn.disabled = typed.value.trim().toLowerCase() !== 'new world'; });
        const m = modal({
          title: 'New world', icon: 'sparkles', wide: true,
          body: h('div.col.nw.wd',
            h('div.grid.c2',
              field('Seed', h('div.row', seed, iconBtn('dice', 'Random seed', () => { seed.value = String(BigInt.asIntN(64, BigInt(Math.floor(Math.random() * 2 ** 53)) * 2654435761n)); })), 'Leave empty for a random one. Words work too.'),
              field('World type', typeSel, typeDesc)),
            h('div.grid.c2',
              h('div.check', switchEl(true, (v) => { structures = v; }), h('span', h('b', 'Structures'), h('span.small.muted.block', 'Villages, temples, strongholds, ancient cities…'))),
              h('div.check', switchEl(false, (v) => { hardcore = v; }), h('span', h('b', 'Hardcore'), h('span.small.muted.block', 'Hard difficulty and players are banned when they die.')))),
            field('Difficulty', seg(DIFF.map((d) => ({ value: d.value, label: d.label })), diff, (v) => { diff = v; })),
            h('details.more', h('summary', 'More options'),
              h('div.col', { style: { marginTop: '10px' } },
                field('Folder name', name, 'Leave empty to reuse the current name. A different name keeps both worlds side by side.'),
                h('div.label-text', 'Experiments'),
                h('div.row.wrap', [['trade_rebalance', 'Villager trade rebalance'], ['redstone_experiments', 'Redstone experiments'], ['minecart_improvements', 'Minecart improvements']].map(([k, l]) =>
                  h('label.chip', h('input', { type: 'checkbox', onchange: (e) => (e.target.checked ? exps.add(k) : exps.delete(k)) }), l))),
                h('div.small.dim', 'Experimental features from Mojang; they can only be chosen now and never turned off again in this world.'))),
            callout('warn', 'alert', 'What happens', h('ol.steps', h('li', 'The current world is backed up.'), h('li', 'The server stops' + (ctx.status?.players?.length ? ' and players are disconnected.' : '.')),
              h('li', 'The current world folder is kept (renamed) so you can switch back on this page.'), h('li', 'The server starts and generates the new world. Big worlds take a minute.'))),
            field(h('span', 'Type ', h('code', 'new world'), ' to confirm'), typed), err),
          foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close() }), goBtn],
        });
        async function go() {
          err.textContent = '';
          try {
            const r = await ctx.api.post('/world/new', { seed: seed.value.trim(), levelType: type, generateStructures: structures, hardcore, difficulty: diff, name: name.value.trim() || undefined, experiments: [...exps] });
            m.close(); info = null;
            toast.ok('New world created', { sub: r.keptAs.length ? `Old world kept as ${r.keptAs[0]}` : undefined });
            RENDER.manage(body);
          } catch (e) { err.textContent = e.message; }
        }
      }
    };

    t = tabs(TABS.map((x) => ({ ...x, render: (body) => RENDER[x.id](body) })), {
      active: current,
      onchange: (id) => { current = id; const want = `world${id === 'overview' ? '' : '/' + id}`; if (location.pathname !== `/${ctx.sid}/${want}`) ctx.navigate(want); },
    });
    el.append(progressEl, t);
    ctx.onRoute((sub) => { const id = tabFromSub(sub); if (id !== current) t.show(id); });

    // re-read when the server starts/stops so offline/online states are right
    let lastState = ctx.status?.service?.state; let lastOnline = ctx.status?.online;
    ctx.on('status', (s) => {
      const st = s.service?.state;
      if (st !== lastState || s.online !== lastOnline) {
        lastState = st; lastOnline = s.online;
        if (!s.busy) setTimeout(() => t.show(current), 300);
      }
    });
    return () => { timers.forEach(clearInterval); t.destroy(); };
  },
};
