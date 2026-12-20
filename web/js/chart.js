// Time-series chart (SVG, no dependencies). Multiple series, optional band (e.g. avg → p95), threshold lines,
// event markers, hover crosshair + tooltip (also keyboard: focus the chart, ←/→), y ticks, time axis, gaps where
// data is missing, and it re-renders when its container resizes.
//
//   import { chart } from '/js/chart.js';
//   const c = chart(el, {
//     height: 220,                                   // px (width follows the container)
//     series: [{ key: 'mspt', label: 'Avg', color: 'var(--orange)', area: true, dash: false, width: 2 }],
//     band: { lo: 'mspt', hi: 'p95', label: 'p95', color: 'var(--orange)' },   // filled area between two keys
//     y: { min: 0, max: null, softMax: 50, ticks: 4, format: (v) => `${v} ms` },  // max null → auto (≥ softMax)
//     format: (v, key) => `${v.toFixed(1)} ms`,     // tooltip value format (defaults to y.format)
//     thresholds: [{ value: 50, label: '50 ms budget', color: 'var(--red)' }],
//     markers: [{ t, label, color }],               // thin vertical ticks at the bottom (lag spikes…)
//     gap: 30000,                                   // break lines where samples are further apart (ms); default 3× median step
//     range: [from, to],                            // fixed x domain (default: data extent)
//     empty: 'No data for this period',
//   });
//   c.set({ t: [ms…], mspt: [...], p95: [...] });   // columns keyed like series/band keys; null = missing
//   c.append(t, { mspt: 1.2, p95: 3 }, { keepMs });  // live point; drops points older than t - keepMs
//   c.update({ thresholds, markers, range, series… }) // change options and re-render
//   c.destroy();
// Colors may be CSS variables. Tooltip text uses textContent only.
import { h } from './ui.js';

const NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}, style) => {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  if (style) Object.assign(el.style, style);
  return el;
};
let uid = 0;

export function chart(container, options = {}) {
  let opt = { height: 200, series: [], y: {}, thresholds: [], markers: [], ...options };
  let data = { t: [] };
  const id = `ch${++uid}`;
  const root = h('div.sp-chart', { style: { position: 'relative', height: `${opt.height}px` } });
  const s = svg('svg', { class: 'sp-chart-svg', tabindex: '0', role: 'img' }, { display: 'block', width: '100%', height: '100%', overflow: 'visible', outline: 'none' });
  const tip = h('div.sp-chart-tip', { style: { display: 'none' } });
  const emptyEl = h('div.sp-chart-empty', { style: { display: 'none' } });
  root.append(s, tip, emptyEl);
  container.append(root);
  injectCss();

  let W = 0; let H = opt.height; let geo = null; let hover = null;
  const ro = new ResizeObserver(() => { const w = root.clientWidth; if (w && w !== W) { W = w; render(); } });
  ro.observe(root);

  // ---------- geometry ----------
  const PAD = { l: 44, r: 12, t: 10, b: 24 };
  function domain() {
    const t = data.t;
    const x0 = opt.range?.[0] ?? t[0]; const x1 = opt.range?.[1] ?? t.at(-1);
    let lo = Infinity; let hi = -Infinity;
    const keys = [...opt.series.map((x) => x.key), ...(opt.band ? [opt.band.lo, opt.band.hi] : [])];
    for (const k of keys) for (const v of data[k] || []) if (v != null && !isNaN(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
    if (!isFinite(lo)) { lo = 0; hi = 1; }
    let yMin = opt.y.min ?? Math.min(0, lo);
    let yMax = opt.y.max ?? Math.max(hi, opt.y.softMax ?? -Infinity);
    for (const th of opt.thresholds || []) if (opt.y.max == null && th.value > yMax && th.value < yMax * 1.6) yMax = th.value;
    if (yMax <= yMin) yMax = yMin + 1;
    const ticks = niceTicks(yMin, yMax, opt.y.ticks ?? 4);
    if (opt.y.max == null) yMax = ticks.at(-1);
    return { x0, x1: x1 === x0 ? x0 + 1 : x1, yMin, yMax, ticks: ticks.filter((v) => v >= yMin - 1e-9 && v <= yMax + 1e-9) };
  }

  function render() {
    if (!W) return;
    H = opt.height; root.style.height = `${H}px`;
    s.replaceChildren();
    const has = data.t.length > 0;
    emptyEl.style.display = has ? 'none' : '';
    emptyEl.textContent = opt.empty || 'No data yet';
    const d = domain();
    const fmtY = opt.y.format || ((v) => fmtNum(v));
    // left padding fits the widest tick label
    PAD.l = Math.max(30, Math.max(...d.ticks.map((v) => String(fmtY(v)).length)) * 6.6 + 12);
    const iw = Math.max(10, W - PAD.l - PAD.r); const ih = Math.max(10, H - PAD.t - PAD.b);
    const X = (t) => PAD.l + ((t - d.x0) / (d.x1 - d.x0)) * iw;
    const Y = (v) => PAD.t + ih - ((v - d.yMin) / (d.yMax - d.yMin)) * ih;
    geo = { d, X, Y, iw, ih };

    const defs = svg('defs'); s.append(defs);
    // grid + y labels
    const grid = svg('g', { class: 'grid' });
    for (const v of d.ticks) {
      const y = Math.round(Y(v)) + 0.5;
      grid.append(svg('line', { x1: PAD.l, x2: W - PAD.r, y1: y, y2: y }, { stroke: 'var(--line-soft)', strokeWidth: '1', ...(v === d.yMin ? { stroke: 'var(--line)' } : {}) }));
      const tx = svg('text', { x: PAD.l - 8, y: y + 4, 'text-anchor': 'end' }, { fill: 'var(--dim)', font: '11px var(--font)', fontVariantNumeric: 'tabular-nums' });
      tx.textContent = fmtY(v); grid.append(tx);
    }
    // time axis
    if (has || opt.range) {
      const span = d.x1 - d.x0;
      const step = timeStep(span, iw);
      const first = Math.ceil((d.x0 + tzOff(d.x0)) / step) * step - tzOff(d.x0);
      for (let t = first; t <= d.x1; t += step) {
        const x = X(t);
        if (x < PAD.l + 14 || x > W - PAD.r - 14) continue;
        grid.append(svg('line', { x1: x, x2: x, y1: PAD.t + ih, y2: PAD.t + ih + 4 }, { stroke: 'var(--line)' }));
        const tx = svg('text', { x, y: H - 6, 'text-anchor': 'middle' }, { fill: 'var(--dim)', font: '11px var(--font)', fontVariantNumeric: 'tabular-nums' });
        tx.textContent = fmtTime(t, span, step); grid.append(tx);
      }
    }
    s.append(grid);
    if (!has) return;

    const segs = segments(data.t, opt.gap);
    // band
    if (opt.band && data[opt.band.lo] && data[opt.band.hi]) {
      const lo = data[opt.band.lo]; const hi = data[opt.band.hi];
      let p = '';
      for (const [a, b] of segs) {
        const idx = range(a, b).filter((i) => lo[i] != null && hi[i] != null);
        if (idx.length < 2) continue;
        p += idx.map((i, j) => `${j ? 'L' : 'M'}${X(data.t[i]).toFixed(1)},${Y(Math.max(hi[i], lo[i])).toFixed(1)}`).join('')
          + idx.slice().reverse().map((i) => `L${X(data.t[i]).toFixed(1)},${Y(lo[i]).toFixed(1)}`).join('') + 'Z';
      }
      if (p) s.append(svg('path', { d: p }, { fill: opt.band.color || 'var(--orange)', opacity: String(opt.band.opacity ?? 0.16) }));
    }
    // thresholds
    for (const th of opt.thresholds || []) {
      if (th.value < d.yMin || th.value > d.yMax) continue;
      const y = Math.round(Y(th.value)) + 0.5;
      s.append(svg('line', { x1: PAD.l, x2: W - PAD.r, y1: y, y2: y }, { stroke: th.color || 'var(--red)', strokeWidth: '1', strokeDasharray: '4 4', opacity: '.75' }));
      if (th.label) {
        const tx = svg('text', { x: PAD.l + 6, y: y - 5, 'text-anchor': 'start' }, { fill: 'var(--sub)', font: '500 10.5px var(--font)', paintOrder: 'stroke', stroke: 'var(--panel)', strokeWidth: '3px' });
        tx.textContent = th.label; s.append(tx);
      }
    }
    // series
    opt.series.forEach((ser, si) => {
      const vals = data[ser.key]; if (!vals) return;
      let line = ''; let area = '';
      for (const [a, b] of segs) {
        // split further on null values
        let run = [];
        const flush = () => {
          if (run.length === 1) { line += `M${X(data.t[run[0]]).toFixed(1)},${Y(vals[run[0]]).toFixed(1)}h0.01`; }
          if (run.length >= 2) {
            const pts = run.map((i) => [X(data.t[i]), Y(vals[i])]);
            const pd = pts.map((p, j) => `${j ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
            line += pd;
            if (ser.area) area += `${pd}L${pts.at(-1)[0].toFixed(1)},${(PAD.t + ih).toFixed(1)}L${pts[0][0].toFixed(1)},${(PAD.t + ih).toFixed(1)}Z`;
          }
          run = [];
        };
        for (let i = a; i <= b; i++) { if (vals[i] == null || isNaN(vals[i])) flush(); else run.push(i); }
        flush();
      }
      if (ser.area && area) {
        const gid = `${id}-g${si}`;
        const g = svg('linearGradient', { id: gid, x1: '0', x2: '0', y1: '0', y2: '1' });
        g.append(svg('stop', { offset: '0' }, { stopColor: ser.color, stopOpacity: String(ser.areaOpacity ?? 0.22) }), svg('stop', { offset: '1' }, { stopColor: ser.color, stopOpacity: '0' }));
        defs.append(g);
        s.append(svg('path', { d: area, fill: `url(#${gid})` }));
      }
      if (line) s.append(svg('path', { d: line, fill: 'none', 'stroke-linejoin': 'round', 'stroke-linecap': 'round' },
        { stroke: ser.color || 'var(--orange)', strokeWidth: String(ser.width ?? 2), strokeDasharray: ser.dash ? (ser.dash === true ? '5 4' : ser.dash) : '', opacity: String(ser.opacity ?? 1) }));
    });
    // markers
    for (const m of opt.markers || []) {
      if (m.t < d.x0 || m.t > d.x1) continue;
      const x = X(m.t);
      s.append(svg('line', { x1: x, x2: x, y1: PAD.t, y2: PAD.t + ih }, { stroke: m.color || 'var(--red)', strokeWidth: '1', opacity: '.22' }));
      s.append(svg('path', { d: `M${x - 4},${PAD.t + ih} L${x + 4},${PAD.t + ih} L${x},${PAD.t + ih - 6}Z` }, { fill: m.color || 'var(--red)' }));
    }
    // hover layer
    const cross = svg('line', { y1: PAD.t, y2: PAD.t + ih }, { stroke: 'var(--sub)', strokeWidth: '1', opacity: '.5', display: 'none', pointerEvents: 'none' });
    const dots = svg('g', {}, { display: 'none', pointerEvents: 'none' });
    s.append(cross, dots);
    geo.cross = cross; geo.dots = dots;
    s.setAttribute('aria-label', ariaSummary());
    if (hover != null) showAt(Math.min(hover, data.t.length - 1));
  }

  function ariaSummary() {
    const parts = opt.series.map((ser) => {
      const v = (data[ser.key] || []).filter((x) => x != null);
      if (!v.length) return null;
      const f = opt.format || opt.y.format || fmtNum;
      return `${ser.label || ser.key}: latest ${f(v.at(-1), ser.key)}, min ${f(Math.min(...v), ser.key)}, max ${f(Math.max(...v), ser.key)}`;
    }).filter(Boolean);
    return `${opt.label ? opt.label + '. ' : ''}${parts.join('; ')}`;
  }

  // ---------- hover ----------
  function nearest(px) {
    const t = data.t; if (!t.length || !geo) return null;
    const target = geo.d.x0 + ((px - PAD.l) / geo.iw) * (geo.d.x1 - geo.d.x0);
    let lo = 0; let hi = t.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (t[m] < target) lo = m; else hi = m; }
    return Math.abs(t[lo] - target) <= Math.abs(t[hi] - target) ? lo : hi;
  }
  function showAt(i) {
    if (i == null || !geo || !data.t.length) return hideTip();
    hover = i;
    const t = data.t[i]; const x = geo.X(t);
    geo.cross.setAttribute('x1', x); geo.cross.setAttribute('x2', x); geo.cross.style.display = '';
    geo.dots.replaceChildren(); geo.dots.style.display = '';
    const f = opt.format || ((v) => (opt.y.format || fmtNum)(v));
    const rows = [];
    for (const ser of opt.series) {
      const v = data[ser.key]?.[i];
      if (v == null || isNaN(v)) { rows.push([ser, null]); continue; }
      geo.dots.append(svg('circle', { cx: x, cy: geo.Y(v), r: 4 }, { fill: ser.color, stroke: 'var(--panel)', strokeWidth: '2' }));
      rows.push([ser, v]);
    }
    tip.replaceChildren(h('div.sp-chart-tip-t', fmtTip(t, geo.d.x1 - geo.d.x0)));
    for (const [ser, v] of rows) {
      tip.append(h('div.sp-chart-tip-row', h('i', { style: { background: ser.color, ...(ser.dash ? { background: `repeating-linear-gradient(90deg, ${ser.color} 0 4px, transparent 4px 6px)` } : {}) } }),
        h('b', v == null ? '–' : f(v, ser.key)), h('span', ser.label || ser.key)));
    }
    if (opt.band && opt.band.label) {
      const v = data[opt.band.hi]?.[i];
      tip.append(h('div.sp-chart-tip-row', h('i.band', { style: { background: opt.band.color || 'var(--orange)' } }), h('b', v == null ? '–' : f(v, opt.band.hi)), h('span', opt.band.label)));
    }
    for (const ex of opt.extra?.(i, data) || []) tip.append(h('div.sp-chart-tip-row', h('i', { style: { background: 'transparent' } }), h('b', ex.value), h('span', ex.label)));
    tip.style.display = '';
    const tw = tip.offsetWidth; const th = tip.offsetHeight;
    let left = x + 14; if (left + tw > W - 4) left = x - tw - 14; if (left < 0) left = 4;
    tip.style.left = `${left}px`; tip.style.top = `${Math.max(0, Math.min(PAD.t + 4, H - th))}px`;
  }
  function hideTip() {
    hover = null; tip.style.display = 'none';
    if (geo?.cross) { geo.cross.style.display = 'none'; geo.dots.style.display = 'none'; }
  }
  s.addEventListener('pointermove', (e) => { const r = s.getBoundingClientRect(); showAt(nearest(e.clientX - r.left)); });
  s.addEventListener('pointerleave', hideTip);
  s.addEventListener('blur', hideTip);
  s.addEventListener('keydown', (e) => {
    if (!data.t.length) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const n = data.t.length; const step = e.shiftKey ? Math.max(1, Math.round(n / 20)) : 1;
      showAt(Math.max(0, Math.min(n - 1, (hover ?? (e.key === 'ArrowLeft' ? n : -1)) + (e.key === 'ArrowLeft' ? -step : step))));
    } else if (e.key === 'Escape') hideTip();
  });

  // ---------- API ----------
  return {
    el: root,
    set(cols) { data = { ...cols, t: cols.t || [] }; render(); },
    append(t, values, { keepMs } = {}) {
      if (data.t.length && t <= data.t.at(-1)) return;
      data.t.push(t);
      const keys = new Set([...Object.keys(data).filter((k) => k !== 't'), ...Object.keys(values)]);
      for (const k of keys) { (data[k] ||= Array(data.t.length - 1).fill(null)).push(values[k] ?? null); }
      if (keepMs) {
        let cut = 0; while (cut < data.t.length && data.t[cut] < t - keepMs) cut++;
        if (cut) for (const k of Object.keys(data)) data[k] = data[k].slice(cut);
      }
      render();
    },
    update(o) { opt = { ...opt, ...o, y: { ...opt.y, ...(o.y || {}) } }; render(); },
    get data() { return data; },
    destroy() { ro.disconnect(); root.remove(); },
  };
}

// ---------- helpers ----------
function range(a, b) { const r = []; for (let i = a; i <= b; i++) r.push(i); return r; }

// Split index ranges where samples are further apart than `gap` (default 3× the median step).
function segments(t, gap) {
  if (t.length < 2) return t.length ? [[0, 0]] : [];
  if (!gap) {
    const diffs = []; for (let i = 1; i < t.length; i++) diffs.push(t[i] - t[i - 1]);
    diffs.sort((a, b) => a - b);
    gap = diffs[diffs.length >> 1] * 3;
  }
  const out = []; let start = 0;
  for (let i = 1; i < t.length; i++) if (t[i] - t[i - 1] > gap) { out.push([start, i - 1]); start = i; }
  out.push([start, t.length - 1]);
  return out;
}

export function niceTicks(lo, hi, n = 4) {
  const span = hi - lo || 1;
  const raw = span / Math.max(1, n);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || 10 * mag;
  const out = [];
  for (let v = Math.floor(lo / step) * step; v <= hi + step * 0.999; v += step) out.push(Math.round(v * 1e6) / 1e6);
  if (out[out.length - 1] < hi) out.push(out[out.length - 1] + step);
  return out;
}

const MIN = 60e3; const HOUR = 3600e3; const DAY = 86400e3;
const STEPS = [MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY];
function timeStep(span, width) {
  const want = Math.max(2, Math.floor(width / 90));
  return STEPS.find((s) => span / s <= want) || 14 * DAY;
}
const tzOff = (t) => -new Date(t).getTimezoneOffset() * 60e3;
function fmtTime(t, span, step) {
  const d = new Date(t);
  if (step >= DAY) return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  if (span > DAY && d.getHours() === 0 && d.getMinutes() === 0) return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' });
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
}
function fmtTip(t, span) {
  const d = new Date(t);
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', ...(span <= 2 * HOUR ? { second: '2-digit' } : {}), hour12: false });
  if (span <= DAY && new Date().toDateString() === d.toDateString()) return time;
  return `${d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}, ${time}`;
}
export function fmtNum(v) {
  if (v == null || isNaN(v)) return '–';
  const a = Math.abs(v);
  if (a >= 1e6) return `${(v / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e4) return `${(v / 1e3).toFixed(a >= 1e5 ? 0 : 1)}k`;
  if (a >= 100 || Number.isInteger(v)) return String(Math.round(v));
  return String(Math.round(v * 10) / 10);
}

let cssDone = false;
function injectCss() {
  if (cssDone) return; cssDone = true;
  document.head.append(h('style', `
.sp-chart { user-select: none; touch-action: pan-y; }
.sp-chart-svg:focus-visible { outline: 2px solid rgba(255,140,26,.5) !important; outline-offset: 3px; border-radius: 6px; }
.sp-chart-tip { position: absolute; z-index: 5; pointer-events: none; min-width: 130px; background: #2a1f18f2; border: 1px solid var(--line); border-radius: 9px;
  padding: 8px 10px; box-shadow: var(--shadow-pop); font-size: 12px; color: var(--sub); backdrop-filter: blur(4px); }
.sp-chart-tip-t { color: var(--dim); font-size: 11px; margin-bottom: 4px; font-variant-numeric: tabular-nums; }
.sp-chart-tip-row { display: flex; align-items: center; gap: 8px; line-height: 1.7; white-space: nowrap; }
.sp-chart-tip-row i { width: 12px; height: 2px; border-radius: 2px; flex: none; }
.sp-chart-tip-row i.band { height: 8px; opacity: .45; border-radius: 2px; }
.sp-chart-tip-row b { color: var(--fg-strong); font-weight: 650; font-variant-numeric: tabular-nums; min-width: 42px; }
.sp-chart-empty { position: absolute; inset: 0 0 24px 44px; display: grid; place-items: center; color: var(--dim); font-size: 13px; }
`));
}
