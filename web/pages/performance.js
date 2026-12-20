// Performance: history charts (TPS, tick time with p95, players, CPU, memory, world size), lag spikes,
// entity census with cleanup, spark profiler, JVM + host info.
import { h, clear, icon, btn, iconBtn, toast, confirm, modal, copy, empty, skeleton, callout, badge, bytes, duration, ago, num, dateTime, timeOnly, prettyId, useCss, seg, meter, switchEl } from '/js/ui.js';
import { chart } from '/js/chart.js';

const RANGES = [{ value: '1h', label: '1 h' }, { value: '6h', label: '6 h' }, { value: '24h', label: '24 h' }, { value: '7d', label: '7 d' }, { value: '30d', label: '30 d' }];
const RANGE_MS = { '1h': 3600e3, '6h': 6 * 3600e3, '24h': 86400e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3 };
const DIM_LABEL = { 'minecraft:overworld': 'Overworld', 'minecraft:the_nether': 'Nether', 'minecraft:the_end': 'The End' };
const dimName = (d) => DIM_LABEL[d] || prettyId(d);

export default {
  async mount(el, ctx) {
    useCss('/css/pages/performance.css');
    el.classList.add('pg-perf');
    const offs = [];
    let range = ['1h', '6h', '24h', '7d', '30d'].includes(ctx.query.get('range')) ? ctx.query.get('range') : '1h';
    let data = null;

    // ---------- header ----------
    const rangeSeg = seg(RANGES, range, (v) => { range = v; history.replaceState(null, '', `/${ctx.sid}/performance${v === '1h' ? '' : `?range=${v}`}`); load(); });
    const liveTag = h('span.pf-live', h('span.dot.green'), 'Live');
    el.append(h('div.page-head', h('div.grow', h('h1', 'Performance'), h('p', 'How smoothly the server runs over time. Sampled every 10 seconds while it’s up.')), h('div.row', liveTag, rangeSeg)));

    // ---------- current values ----------
    const now = h('div.pf-now');
    el.append(now);
    function renderNow() {
      const st = ctx.status || {}; const on = st.service?.state === 'active' && st.online;
      const p = st.msptPct;
      const cell = (label, value, sub, cls = '') => h(`div.pf-now-cell${cls ? '.' + cls : ''}`, h('div.l', label), h('div.v', value), h('div.s', sub));
      const tpsCls = st.tps == null ? '' : st.tps >= 19 ? 'good' : st.tps >= 15 ? 'warn' : 'bad';
      clear(now,
        cell('TPS', on && st.tps != null ? num(st.tps, 1) : '–', st.paused ? 'paused (empty)' : 'target 20', tpsCls),
        cell('Tick time', on && st.mspt != null ? [num(st.mspt, 1), h('small', ' ms')] : '–', p ? `p95 ${num(p.p95, 1)} · p99 ${num(p.p99, 1)} ms` : 'avg of 100 ticks', st.mspt > 50 ? 'bad' : st.mspt > 35 ? 'warn' : ''),
        cell('Players', on ? `${st.players?.length ?? 0}` : '–', `of ${st.maxPlayers ?? '?'}`),
        cell('CPU', st.cpu != null ? [num(st.cpu, st.cpu < 10 ? 1 : 0), h('small', ' %')] : '–', 'of one core'),
        cell('Memory', st.rssMB != null ? bytes(st.rssMB * 1048576) : '–', st.heapMaxMB ? `heap limit ${bytes(st.heapMaxMB * 1048576)}` : 'process'),
        cell('World', disk?.world != null ? bytes(disk.world) : '–', disk?.free != null ? `${bytes(disk.free)} free` : 'on disk'));
    }
    let disk = null;

    // ---------- charts ----------
    const charts = {};
    const chartCard = (key, title, sub, ic, opts, cls = '') => {
      const legend = h('div.pf-legend');
      const body = h('div.pf-chart');
      const c = h(`div.card.pf-card${cls ? '.' + cls : ''}`, h('div.card-head', icon(ic), h('div', h('h2', title), sub ? h('div.sub', sub) : null), h('div.actions', legend)), h('div.body', body));
      charts[key] = { card: c, legend, body, opts };
      return c;
    };
    const grid = h('div.pf-grid',
      chartCard('tps', 'TPS', 'Ticks per second; 20 is full speed', 'gauge', { y: { min: 0, max: 20, ticks: 4 }, format: (v) => num(v, 1),
        series: [{ key: 'tps', label: 'TPS', color: 'var(--green)', area: true }] }),
      chartCard('mspt', 'Tick time', 'Milliseconds per tick; over 50 ms the server falls behind', 'clock', { y: { min: 0, softMax: 10, format: (v) => num(v, v % 1 ? 1 : 0) }, format: (v) => `${num(v, 1)} ms`,
        series: [{ key: 'mspt', label: 'Average', color: 'var(--orange)', area: true }], band: { lo: 'mspt', hi: 'p95', label: 'p95 (slowest 5 %)', color: 'var(--orange)' },
        thresholds: [{ value: 50, label: '50 ms: lag', color: 'var(--red)' }] }),
      chartCard('players', 'Players online', null, 'users', { y: { min: 0, softMax: 4, ticks: 4, format: (v) => (Number.isInteger(v) ? String(v) : '') }, format: (v) => num(v, v % 1 ? 1 : 0),
        series: [{ key: 'players', label: 'Players', color: 'var(--blue)', area: true }] }),
      chartCard('cpu', 'CPU', '100 % = one full core', 'cpu', { y: { min: 0, softMax: 100, format: (v) => `${num(v)}%` }, format: (v) => `${num(v, 1)} %`,
        series: [{ key: 'cpu', label: 'CPU', color: 'var(--gold)', area: true }] }),
      chartCard('ram', 'Memory', 'Java process memory against its heap limit', 'memory', { y: { min: 0 },
        series: [{ key: 'rss', label: 'In use', color: 'var(--purple)', area: true }, { key: 'heap', label: 'Heap limit', color: 'var(--sub)', dash: true, width: 1.5 }] }),
      chartCard('disk', 'World size', 'Measured every 5 minutes', 'disk', { y: { min: 0 }, gap: 3 * 3600e3,
        series: [{ key: 'world', label: 'World', color: 'var(--orange)', area: true }] }),
    );
    el.append(grid);
    for (const [key, c] of Object.entries(charts)) {
      c.chart = chart(c.body, { height: 190, label: key, empty: 'No samples in this period yet', ...c.opts });
      const items = [...c.opts.series.map((s) => [s.label, s.color, s.dash ? 'dash' : 'line']), ...(c.opts.band ? [[c.opts.band.label, c.opts.band.color, 'band']] : [])];
      if (items.length > 1) clear(c.legend, items.map(([l, col, kind]) => h('span.pf-leg', h(`i.${kind}`, { style: `--c: ${col}` }), l)));
    }
    const summaryEls = {};
    for (const k of Object.keys(charts)) { summaryEls[k] = h('div.pf-sum'); charts[k].card.querySelector('.body').append(summaryEls[k]); }

    function renderCharts() {
      if (!data) return;
      const s = data.series; const span = [data.from, data.to];
      const markers = data.spikes.map((sp) => ({ t: sp.ts, color: 'var(--red)' }));
      const long = range === '7d' || range === '30d';
      charts.tps.chart.update({ range: span, markers, series: [{ key: 'tps', label: long ? 'Average' : 'TPS', color: 'var(--green)', area: true }, ...(range !== '1h' ? [{ key: 'tpsMin', label: 'Lowest', color: 'var(--green)', dash: true, width: 1.2, opacity: 0.6 }] : [])] });
      charts.tps.chart.set({ t: s.t, tps: s.tps, tpsMin: s.tpsMin });
      charts.mspt.chart.update({ range: span, markers, series: [{ key: 'mspt', label: 'Average', color: 'var(--orange)', area: true }, ...(range !== '1h' ? [{ key: 'msptMax', label: 'Worst', color: 'var(--red)', dash: true, width: 1.2, opacity: 0.7 }] : [])] });
      charts.mspt.chart.set({ t: s.t, mspt: s.mspt, p95: s.p95, msptMax: s.msptMax });
      charts.players.chart.update({ range: span, series: [{ key: 'players', label: range === '1h' ? 'Players' : 'Average', color: 'var(--blue)', area: true }, ...(range !== '1h' ? [{ key: 'playersMax', label: 'Peak', color: 'var(--blue)', dash: true, width: 1.2, opacity: 0.7 }] : [])], y: { softMax: Math.max(4, (ctx.status?.maxPlayers || 0) > 8 ? 8 : 4) } });
      charts.players.chart.set({ t: s.t, players: s.players, playersMax: s.playersMax });
      charts.cpu.chart.update({ range: span }); charts.cpu.chart.set({ t: s.t, cpu: s.cpu });
      // memory and world size in a unit that gives round axis ticks (MB or GB)
      const ramU = unitFor(Math.max(0, ...s.rss.filter((x) => x != null), ...s.heap.filter((x) => x != null)) * 1048576);
      charts.ram.chart.update({ range: span, y: { format: ramU.tick }, format: ramU.tip });
      charts.ram.chart.set({ t: s.t, rss: s.rss.map((x) => (x == null ? null : (x * 1048576) / ramU.div)), heap: s.heap.map((x) => (x == null ? null : (x * 1048576) / ramU.div)) });
      const diskU = unitFor(Math.max(0, ...data.disk.map((d) => d.world || 0)));
      charts.disk.chart.update({ range: span, y: { format: diskU.tick }, format: diskU.tip });
      charts.disk.chart.set({ t: data.disk.map((d) => d.t), world: data.disk.map((d) => (d.world == null ? null : d.world / diskU.div)) });
      renderLegends();
      // summaries under each chart
      const stats = (arr) => { const v = arr.filter((x) => x != null); if (!v.length) return null; return { min: Math.min(...v), max: Math.max(...v), avg: v.reduce((a, b) => a + b, 0) / v.length }; };
      const line = (k, parts) => clear(summaryEls[k], parts.filter(Boolean).map(([l, val]) => h('span', h('b', val), ` ${l}`)));
      const t = stats(s.tps); const tm = stats(s.tpsMin.length ? s.tpsMin : s.tps);
      line('tps', t ? [['average', num(t.avg, 1)], ['lowest', num(tm.min, 1)], ['of the time below 19', pctBelow(s.tps, 19)]] : []);
      const m = stats(s.mspt); const mm = stats(s.msptMax.length ? s.msptMax : s.mspt); const p = stats(s.p95);
      line('mspt', m ? [['ms average', num(m.avg, 1)], p ? ['ms p95 average', num(p.avg, 1)] : null, ['ms worst', num(mm.max, 1)]] : []);
      const pl = stats(s.playersMax.length ? s.playersMax : s.players);
      line('players', pl ? [['peak', num(pl.max)], ['average', num(stats(s.players).avg, 1)]] : []);
      const c = stats(s.cpu); line('cpu', c ? [['% average', num(c.avg, 1)], ['% peak', num(c.max, 0)]] : []);
      const r = stats(s.rss); line('ram', r ? [['average', bytes(r.avg * 1048576)], ['peak', bytes(r.max * 1048576)]] : []);
      const dw = data.disk.filter((d) => d.world != null);
      line('disk', dw.length ? [['now', bytes(dw.at(-1).world)], dw.length > 1 ? [`in ${RANGES.find((x) => x.value === range).label}`, `${dw.at(-1).world >= dw[0].world ? '+' : '−'}${bytes(Math.abs(dw.at(-1).world - dw[0].world))}`] : null, dw.at(-1).free != null ? ['free on disk', bytes(dw.at(-1).free)] : null] : []);
    }
    function renderLegends() {
      const set = (k, items) => clear(charts[k].legend, items.map(([l, col, kind]) => h('span.pf-leg', h(`i.${kind}`, { style: `--c: ${col}` }), l)));
      const long = range !== '1h';
      set('tps', long ? [['Average', 'var(--green)', 'line'], ['Lowest', 'var(--green)', 'dash']] : []);
      set('mspt', [['Average', 'var(--orange)', 'line'], ['p95', 'var(--orange)', 'band'], ...(long ? [['Worst', 'var(--red)', 'dash']] : [])]);
      set('players', long ? [['Average', 'var(--blue)', 'line'], ['Peak', 'var(--blue)', 'dash']] : []);
      set('ram', [['In use', 'var(--purple)', 'line'], ['Heap limit', 'var(--sub)', 'dash']]);
    }
    const unitFor = (maxBytes) => {
      const [div, u] = maxBytes >= 1073741824 ? [1073741824, 'GB'] : maxBytes >= 1048576 ? [1048576, 'MB'] : [1024, 'KB'];
      return { div, tick: (v) => (v === 0 ? '0' : `${num(v, v % 1 ? 1 : 0)} ${u}`), tip: (v) => bytes(v * div) };
    };
    const pctBelow = (arr, x) => { const v = arr.filter((a) => a != null); if (!v.length) return '0 %'; const n = v.filter((a) => a < x).length; return `${num((n / v.length) * 100, 0)} %`; };

    // ---------- lag spikes ----------
    const spikesBody = h('div');
    const spikesCard = h('div.card.pf-spikes', h('div.card-head', icon('zap'), h('div', h('h2', 'Lag spikes'), h('div.sub', '“Can’t keep up” warnings and stretches where ticks took over 50 ms')),
      h('div.actions', iconBtn('trash', 'Clear the list', async () => {
        if (!(await confirm({ title: 'Clear the lag spike list?', message: 'Removes the recorded spikes for this server. Charts are not affected.', confirm: 'Clear', danger: true }))) return;
        await ctx.api.del('/metrics/spikes'); toast.ok('Lag spikes cleared'); load();
      }))), spikesBody);
    function renderSpikes() {
      if (!data) { clear(spikesBody, h('div.body', skeleton(4))); return; }
      const list = data.spikes;
      if (!list.length) { clear(spikesBody, h('div.body', empty('checkCircle', 'No lag spikes', `Nothing in the last ${RANGES.find((r) => r.value === range).label.replace(' ', ' ')}. The server kept up the whole time.`))); return; }
      clear(spikesBody, h('div.pf-spike-list', list.slice(0, 100).map((sp) => {
        const dur = sp.until && sp.until > sp.ts ? sp.until - sp.ts + 10000 : null;
        const what = sp.kind === 'log'
          ? [h('b', `${num(sp.ms)} ms behind`), h('span.dim', ` · skipped ${num(sp.ticks)} tick${sp.ticks === 1 ? '' : 's'}`)]
          : [h('b', `${num(sp.mspt, 0)} ms per tick`), h('span.dim', dur ? ` · for ${duration(dur, { short: true })}` : '')];
        return h('div.list-item.pf-spike', h(`span.pf-spike-ic.${sp.kind}`, icon(sp.kind === 'log' ? 'alert' : 'zap')),
          h('div.grow', h('div.title', what), h('div.sub', sp.kind === 'log' ? 'Server log: “Can’t keep up! Is the server overloaded?”' : 'Sustained slow ticks', sp.players != null ? ` · ${sp.players} online` : '')),
          h('div.small.dim.num', { 'data-tip': dateTime(sp.ts), style: { textAlign: 'right', whiteSpace: 'nowrap' } }, range === '1h' || range === '6h' || range === '24h' ? timeOnly(sp.ts) : dateTime(sp.ts), h('br'), ago(sp.ts)));
      })), list.length > 100 ? h('div.small.dim', { style: { padding: '8px 18px' } }, `${list.length - 100} more not shown`) : null);
    }

    // ---------- entity census ----------
    const census = { data: null, loading: false, error: null, dim: 'all', sort: 'count', dir: -1, q: '' };
    const censusBody = h('div');
    const censusMeta = h('span.small.dim');
    const countBtn = btn('Count entities', { icon: 'refresh', size: 'sm', onclick: () => runCensus(true) });
    const censusCard = h('div.card.pf-census', h('div.card-head', icon('skull'), h('div', h('h2', 'Entities'), h('div.sub', 'Mobs, items, minecarts and other entities in loaded chunks')), h('div.actions', censusMeta, countBtn)), censusBody);
    async function runCensus(force) {
      const st = ctx.status || {};
      if (st.service?.state !== 'active' || !st.online) { census.error = 'Start the server to count its entities.'; census.data = null; renderCensus(); return; }
      census.loading = true; census.error = null; renderCensus();
      try { census.data = await ctx.api.get(`/perf/entities${force ? '?force=1' : ''}`); } catch (e) { census.error = e.message; }
      census.loading = false; renderCensus();
    }
    function renderCensus() {
      countBtn.classList.toggle('loading', census.loading);
      const d = census.data;
      censusMeta.textContent = d ? `Counted ${ago(d.at)} · ${d.ms} ms` : '';
      if (census.error && !d) { clear(censusBody, h('div.body', empty('skull', 'Can’t count entities', census.error))); return; }
      if (!d) { clear(censusBody, h('div.body', census.loading ? skeleton(6) : empty('skull', 'Not counted yet', 'Counts every entity type in each dimension through RCON. Takes a moment on busy servers.', btn('Count now', { kind: 'primary', size: 'sm', icon: 'refresh', onclick: () => runCensus(true) })))); return; }
      const dims = d.dimensions;
      const dimSeg = seg([{ value: 'all', label: `All · ${num(d.total)}` }, ...dims.map((x) => ({ value: x.id, label: `${dimName(x.id)} · ${num(x.total)}` }))], census.dim, (v) => { census.dim = v; renderCensus(); });
      // rows: type × dimension (all → merged per type)
      let rows;
      if (census.dim === 'all') {
        const m = new Map();
        for (const x of dims) for (const t of x.types) { const r = m.get(t.id) || { id: t.id, count: 0, dims: [] }; r.count += t.count; r.dims.push({ id: x.id, count: t.count }); m.set(t.id, r); }
        rows = [...m.values()];
      } else rows = (dims.find((x) => x.id === census.dim)?.types || []).map((t) => ({ ...t, dims: [{ id: census.dim, count: t.count }] }));
      const total = rows.reduce((n, r) => n + r.count, 0) || 1;
      if (census.q) rows = rows.filter((r) => r.id.includes(census.q.toLowerCase()) || prettyId(r.id).toLowerCase().includes(census.q.toLowerCase()));
      rows.sort((a, b) => (census.sort === 'name' ? prettyId(a.id).localeCompare(prettyId(b.id)) : a.count - b.count) * (census.sort === 'name' ? -census.dir : census.dir) || prettyId(a.id).localeCompare(prettyId(b.id)));
      const max = Math.max(1, ...rows.map((r) => r.count));
      const th = (key, label, cls = '') => h(`th.sortable${cls ? '.' + cls : ''}${census.sort === key ? '.on' : ''}`, { onclick: () => { if (census.sort === key) census.dir *= -1; else { census.sort = key; census.dir = key === 'name' ? -1 : -1; } renderCensus(); } },
        label, census.sort === key ? icon(census.dir === -1 && key !== 'name' ? 'arrowDown' : census.dir === -1 ? 'arrowUp' : 'arrowDown') : null);
      const search = h('input.input.sm', { type: 'search', placeholder: 'Filter types', value: census.q, oninput: (e) => { census.q = e.target.value; const pos = e.target.selectionStart; renderCensus(); const ni = censusBody.querySelector('.pf-census-tools input'); ni.focus(); ni.setSelectionRange(pos, pos); } });
      const forced = dims.reduce((n, x) => n + (x.forceloaded || 0), 0);
      clear(censusBody,
        h('div.pf-census-tools', h('div.pf-dimseg', dimSeg), h('div.input-wrap', icon('search'), search)),
        rows.length ? h('div.pf-table-wrap', h('table.table.pf-table', h('thead', h('tr', th('name', 'Type'), th('count', 'Count', 'num'), h('th', 'Share'), h('th.actions', ''))),
          h('tbody', rows.map((r) => h('tr',
            h('td', h('div.row.pf-ent', entIcon(r.id), h('div.grow', h('div.strong', prettyId(r.id)), h('div.tiny.dim.mono', r.id.replace(/^minecraft:/, ''), census.dim === 'all' && r.dims.length > 1 ? ` · ${r.dims.map((x) => `${dimName(x.id)} ${x.count}`).join(', ')}` : census.dim === 'all' ? ` · ${dimName(r.dims[0].id)}` : '')))),
            h('td.num.pf-count', num(r.count)),
            h('td.pf-share', h('div.row', meter((r.count / max) * 100, r.count > 500 ? 'red' : r.count > 150 ? 'gold' : ''), h('span.tiny.dim.num', `${num((r.count / total) * 100, r.count / total < 0.1 ? 1 : 0)}%`))),
            h('td.actions', r.id === 'minecraft:player' ? h('span.tiny.dim', 'players') : iconBtn('trash', `Remove ${prettyId(r.id)}`, () => killFlow(r))))))))
          : h('div.body', empty(census.q ? 'search' : 'checkCircle', census.q ? 'No matching types' : 'No entities here', census.q ? `Nothing matches “${census.q}”.` : 'No entities are loaded in this dimension right now (unloaded chunks aren’t counted).')),
        h('div.pf-census-foot.small.dim', icon('info'), h('span', 'Only entities in loaded chunks (near players, spawn and force-loaded areas) count.', forced ? ` ${num(forced)} force-loaded chunk${forced === 1 ? ' keeps its area' : 's keep areas'} loaded without players.` : '')));
    }
    function entIcon(id) {
      const wrap = h('span.pf-ent-ic', icon(id === 'minecraft:item' ? 'box' : id === 'minecraft:player' ? 'user' : 'skull'));
      const egg = id === 'minecraft:item' || id === 'minecraft:player' ? null : `${id}_spawn_egg`;
      if (egg) {
        const img = h('img', { alt: '', loading: 'lazy', src: `/api/assets/item/${encodeURIComponent(egg)}` });
        img.onload = () => { if (img.naturalWidth > 1 && !img.src.includes('placeholder')) { wrap.classList.add('img'); wrap.replaceChildren(img); } };
      }
      return wrap;
    }
    async function killFlow(r) {
      const dimsOf = r.dims;
      let spare = true; let drops = false;
      const m = modal({
        title: `Remove ${prettyId(r.id)}?`, icon: 'trash',
        body: h('div',
          h('p', `Removes ${num(r.count)} ${prettyId(r.id).toLowerCase()} entit${r.count === 1 ? 'y' : 'ies'} from ${dimsOf.map((x) => dimName(x.id)).join(', ')}. This can’t be undone (restore a backup if you change your mind).`),
          h('div.col', { style: { gap: '12px' } },
            h('label.field.inline', h('div', h('div.label-text', 'Spare named mobs and pets'), h('div.hint', 'Keeps anything with a name tag or an owner (tamed wolves, cats, horses…).')), switchEl(spare, (v) => { spare = v; })),
            h('label.field.inline', h('div', h('div.label-text', 'Drop their loot'), h('div.hint', 'Off: removed mobs drop nothing, so the cleanup doesn’t leave items lying around.')), switchEl(drops, (v) => { drops = v; })))),
        foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close(false) }), btn(`Remove ${num(r.count)}`, { kind: 'danger solid', icon: 'trash', onclick: () => close(true) })],
      });
      if (!(await m.done)) return;
      let removed = 0; let left = 0;
      try {
        for (const x of dimsOf) { const res = await ctx.api.post('/perf/entities/kill', { type: r.id, dim: x.id, spare, drops }); removed += res.removed; left += res.left; }
        toast.ok(`Removed ${num(removed)} ${prettyId(r.id).toLowerCase()}`, { sub: left ? `${num(left)} left (named, pets or newly spawned)` : undefined });
      } catch (e) { toast.error(e.message); }
      runCensus(true);
    }

    // ---------- spark ----------
    const sparkCard = h('div.card.pf-spark');
    let spark = null; let sparkOut = null;
    async function loadSpark() { try { spark = await ctx.api.get('/perf/spark'); } catch { spark = { installed: false }; } renderSpark(); }
    function renderSpark() {
      const head2 = h('div.card-head', icon('zap'), h('div', h('h2', 'spark profiler'), h('div.sub', 'Finds what is making the server slow')));
      if (!spark) { clear(sparkCard, head2, h('div.body', skeleton(3))); return; }
      if (!spark.installed) {
        clear(sparkCard, head2, h('div.body', h('div.pf-spark-promo', h('div.pf-spark-logo', icon('zap')), h('div.grow',
          h('p', h('b', 'spark'), ' is a free mod that profiles the server: it shows which mods, entities or chunks eat the tick time, and checks memory and GC.'),
          h('div.row.wrap', btn('Install spark', { kind: 'primary', size: 'sm', icon: 'download', onclick: () => ctx.navigate('mods/browse?q=spark') }), h('a.small', { href: 'https://spark.lucko.me/docs', target: '_blank', rel: 'noopener' }, 'What it does ', icon('external')))))));
        return;
      }
      const on = ctx.status?.service?.state === 'active';
      const run = (action, label) => btn(label, { size: 'sm', disabled: !on, onclick: async () => {
        sparkOut = { action, text: null, loading: true }; renderSpark();
        try { const r = await ctx.api.post('/perf/spark', { action }); sparkOut = { action, ...r }; if (action === 'profiler') { spark.profiler = { started: Date.now(), until: Date.now() + 30000 }; tickProfiler(); } }
        catch (e) { sparkOut = { action, error: e.message }; }
        renderSpark();
      } });
      const prof = spark.profiler;
      const profBox = prof ? (prof.url
        ? callout('ok', 'checkCircle', 'Profile ready', h('div', h('a', { href: prof.url, target: '_blank', rel: 'noopener' }, prof.url), ' ', iconBtn('copy', 'Copy link', () => copy(prof.url, 'Link copied'))))
        : Date.now() < prof.until ? callout('info', 'clock', 'Profiling…', h('div', `Recording for ${Math.max(0, Math.ceil((prof.until - Date.now()) / 1000))} more seconds. The link to the report appears here.`, meter(((Date.now() - prof.started) / (prof.until - prof.started)) * 100)))
          : callout('info', 'clock', 'Uploading the report…', 'spark is uploading the profile; the link appears here in a moment.')) : null;
      clear(sparkCard, head2, h('div.body.col',
        h('div.row.wrap', run('health', 'Health report'), run('tps', 'TPS & tick times'), run('gc', 'Garbage collection'), run('profiler', 'Profile 30 s'), h('span.small.dim', spark.file)),
        profBox,
        sparkOut ? (sparkOut.loading ? skeleton(4) : sparkOut.error ? callout('danger', 'alert', 'spark failed', sparkOut.error)
          : h('div.pf-spark-out', sparkOut.url ? h('div', h('a', { href: sparkOut.url, target: '_blank', rel: 'noopener' }, sparkOut.url)) : null, h('pre.mono', sparkOut.text || 'spark printed nothing; check the console.'))) : null));
    }
    let profTimer = null;
    function tickProfiler() { clearInterval(profTimer); profTimer = setInterval(() => { if (!spark?.profiler || spark.profiler.url) return clearInterval(profTimer); renderSpark(); if (Date.now() > spark.profiler.until + 90000) clearInterval(profTimer); }, 1000); }
    offs.push(ctx.on('spark-profile', (p) => { if (spark) { spark.profiler = { ...(spark.profiler || {}), url: p.url }; renderSpark(); toast.ok('spark profile ready', { sub: p.url }); } }));

    // ---------- JVM + host ----------
    const sysCard = h('div.card.pf-sys');
    let sys = null;
    async function loadSys() { try { sys = await ctx.api.get('/perf/system'); } catch (e) { sys = { error: e.message }; } renderSys(); }
    function renderSys() {
      const head2 = h('div.card-head', icon('server'), h('div', h('h2', 'Java & host'), h('div.sub', sys?.host ? `${sys.host.hostname || sys.host.label}${sys.host.os ? ` · ${sys.host.os}` : ''}` : '')), h('div.actions', iconBtn('refresh', 'Refresh', loadSys)));
      if (!sys) { clear(sysCard, head2, h('div.body', skeleton(6))); return; }
      if (sys.error) { clear(sysCard, head2, h('div.body', empty('alert', 'Can’t read system info', sys.error))); return; }
      const { jvm, host } = sys;
      const kv = (pairs) => h('dl.kv', pairs.filter(Boolean).map(([k, v]) => [h('dt', k), h('dd', v)]));
      const memUsed = host.memTotal && host.memAvailable != null ? host.memTotal - host.memAvailable : null;
      const diskUsed = host.disk?.total && host.disk.free != null ? host.disk.total - host.disk.free : null;
      const load1 = host.load?.[0];
      const jvmPart = jvm ? h('div.pf-sys-col', h('h3', 'Java process'), kv([
        ['Java', jvm.javaVersion ? `${jvm.javaVersion}${jvm.vendor ? ` · ${jvm.vendor.replace(/^OpenJDK Runtime Environment\s*/, '')}` : ''}` : '–'],
        ['Heap', `${jvm.xms ? `${bytes(jvm.xms * 1048576)} start` : 'default start'} · ${jvm.xmx ? `${bytes(jvm.xmx * 1048576)} max` : 'default max'}`],
        ['Garbage collector', jvm.gc ? `${jvm.gc}${jvm.aikar ? ' (Aikar’s flags)' : ''}` : 'JVM default (G1)'],
        ['Threads', jvm.threads != null ? num(jvm.threads) : '–'],
        ['Peak memory', jvm.rssPeak ? bytes(jvm.rssPeak) : '–'],
        ['Runs', h('span.mono.small', jvm.main || '–', jvm.appArgs?.length ? ` ${jvm.appArgs.join(' ')}` : '')],
        ['PID', `${jvm.pid}${jvm.since ? ` · up ${duration(Date.now() - jvm.since, { short: true })}` : ''}`],
      ]), (jvm.flags.length || jvm.properties.length || jvm.other.length) ? h('details.pf-flags', h('summary', `${jvm.flags.length + jvm.properties.length + jvm.other.length} JVM flag${jvm.flags.length + jvm.properties.length + jvm.other.length === 1 ? '' : 's'}`),
        h('div.pf-flag-list', [...jvm.other, ...jvm.flags, ...jvm.properties].map((f) => h('code', f))), iconBtn('copy', 'Copy all flags', () => copy([...jvm.other, ...jvm.flags, ...jvm.properties].join(' '), 'Flags copied'))) : null)
        : h('div.pf-sys-col', h('h3', 'Java process'), h('p.small.dim', 'The server isn’t running, so there’s no Java process to inspect.'));
      clear(sysCard, head2, h('div.body.pf-sys-body',
        jvmPart,
        h('div.pf-sys-col', h('h3', 'Host'), kv([
          ['CPU', host.cpuModel ? `${host.cpuModel.trim()}` : '–'],
          ['Cores', host.cores != null ? `${host.cores}` : '–'],
          ['Load', host.load?.length ? h('span', h('b.num', host.load.map((x) => num(x, 2)).join('  ')), h('span.dim.small', ' (1, 5, 15 min)')) : '–'],
          ['Uptime', host.uptimeSec ? duration(host.uptimeSec * 1000, { parts: 2 }) : '–'],
          ['System', host.kernel || '–'],
        ]),
        h('div.pf-bars',
          memUsed != null ? bar('RAM', memUsed, host.memTotal, `${bytes(memUsed)} of ${bytes(host.memTotal)}`) : null,
          load1 != null && host.cores ? bar('CPU load', Math.min(load1, host.cores), host.cores, `${num((load1 / host.cores) * 100, 0)} % of ${host.cores} cores`) : null,
          diskUsed != null ? bar('Disk', diskUsed, host.disk.total, `${bytes(host.disk.free)} free of ${bytes(host.disk.total)}`) : null,
          host.swapTotal ? bar('Swap', host.swapTotal - host.swapFree, host.swapTotal, `${bytes(host.swapTotal - host.swapFree)} of ${bytes(host.swapTotal)}`) : null))));
    }
    const bar = (label, used, total, text) => { const p = (used / total) * 100; return h('div.pf-bar', h('div.row.between', h('span.small', label), h('span.small.dim.num', text)), meter(p, p > 90 ? 'red' : p > 75 ? 'gold' : 'green')); };

    el.append(h('div.pf-lower', h('div.col.pf-lower-main', spikesCard, censusCard), h('div.col.pf-lower-side', sparkCard, sysCard)));

    // ---------- data ----------
    let loadToken = 0;
    async function load() {
      const my = ++loadToken;
      grid.classList.add('loading');
      liveTag.classList.toggle('hidden', range !== '1h');
      try {
        const d = await ctx.api.get(`/metrics?range=${range}`);
        if (my !== loadToken) return;
        data = d; disk = d.disk.at(-1) || disk;
        renderCharts(); renderSpikes(); renderNow();
      } catch (e) { if (my === loadToken) toast.error(`Can’t load metrics: ${e.message}`); }
      finally { if (my === loadToken) grid.classList.remove('loading'); }
    }
    offs.push(ctx.on('metrics', (row) => {
      if (!data || range !== '1h') return;
      const s = data.series; if (s.t.length && row.t <= s.t.at(-1)) return;
      const add = { tps: row.tps, tpsMin: row.tps, mspt: row.mspt, msptMax: row.mspt, p95: row.p95, players: row.players, playersMax: row.players, cpu: row.cpu, rss: row.rss, heap: row.heap };
      s.t.push(row.t); for (const [k, v] of Object.entries(add)) s[k].push(v ?? null);
      const cut = row.t - RANGE_MS['1h']; while (s.t.length && s.t[0] < cut) { s.t.shift(); for (const k of Object.keys(add)) s[k].shift(); }
      data.from = row.t - RANGE_MS['1h']; data.to = row.t;
      renderCharts();
    }));
    offs.push(ctx.on('metrics-disk', (d) => { disk = d; if (data) { data.disk.push(d); renderCharts(); } renderNow(); }));
    offs.push(ctx.on('metrics-spike', (sp) => { if (data) { data.spikes.unshift({ ...sp, until: sp.ts }); renderSpikes(); renderCharts(); } }));
    let lastSv = ctx.status?.service?.state;
    offs.push(ctx.on('status', (st) => {
      renderNow();
      if (st.service?.state !== lastSv) { lastSv = st.service?.state; renderSpark(); loadSys(); if (lastSv === 'active' && !census.data) setTimeout(() => runCensus(false), 4000); }
    }));
    const slowTimer = setInterval(() => { if (range !== '1h') load(); }, 5 * 60e3);

    renderNow(); renderSpikes(); renderCensus(); renderSpark(); renderSys();
    load(); loadSpark(); loadSys();
    if (ctx.status?.service?.state === 'active') runCensus(false);
    void badge;
    return () => { offs.forEach((f) => f()); clearInterval(slowTimer); clearInterval(profTimer); Object.values(charts).forEach((c) => c.chart.destroy()); };
  },
};
