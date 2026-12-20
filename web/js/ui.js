// UI kit: element builder, overlays (modal/confirm/prompt/drawer/menu), toasts, tooltips, formatters,
// player heads, Minecraft text, sparklines. Every page should build with these so the app feels like one thing.
import { icon } from './icons.js';
export { icon };

// h('div.card.hl#id', { onclick, style: {...}, dataset: {...}, html: '...' }, ...children)
export function h(sel, attrs, ...kids) {
  if (attrs == null || typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs)) { kids.unshift(attrs); attrs = {}; }
  const m = sel.match(/^([a-z0-9-]*)((?:[.#][\w-]+)*)$/i);
  const el = document.createElement(m?.[1] || 'div');
  if (m?.[2]) for (const part of m[2].match(/[.#][\w-]+/g)) part[0] === '.' ? el.classList.add(part.slice(1)) : (el.id = part.slice(1));
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style' && typeof v === 'object') for (const [sk, sv] of Object.entries(v)) { if (sk.startsWith('--')) el.style.setProperty(sk, sv); else el.style[sk] = sv; }
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'class') el.className += (el.className ? ' ' : '') + v;
    else if (k in el && k !== 'list' && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, kids);
  return el;
}
function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false || k === true) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}
export const clear = (el, ...kids) => { el.replaceChildren(); append(el, kids); return el; };
// Load a page stylesheet once: useCss('/css/pages/mods.css'). Page CSS must scope its rules under a page class.
export function useCss(href) {
  if (document.querySelector(`link[data-page-css="${href}"]`)) return;
  document.head.append(h('link', { rel: 'stylesheet', href, dataset: { pageCss: href } }));
}
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// Buttons: btn('Save', { icon: 'save', kind: 'primary', size: 'sm', onclick })
export function btn(label, { icon: ic, kind = '', size = '', title, onclick, type = 'button', disabled } = {}) {
  const b = h(`button.btn${kind ? '.' + kind.split(' ').join('.') : ''}${size ? '.' + size : ''}${label ? '' : '.icon'}`, { type, title, 'aria-label': title || label, disabled, onclick: onclick && (async (e) => {
    if (b.classList.contains('loading')) return;
    const r = onclick(e);
    if (r?.then) { b.classList.add('loading'); try { await r; } catch (err) { toast.error(err.message || String(err)); } finally { b.classList.remove('loading'); } }
  }) }, ic ? icon(ic) : null, label || null);
  if (title) b.dataset.tip = title;
  return b;
}
export const iconBtn = (ic, title, onclick, opts = {}) => btn('', { icon: ic, title, onclick, kind: opts.kind || 'ghost', size: opts.size || 'sm' });

export function switchEl(checked, onchange, { disabled } = {}) {
  const input = h('input', { type: 'checkbox', checked: !!checked, disabled });
  const el = h('label.switch', input, h('span'));
  input.addEventListener('change', async () => {
    try { await onchange?.(input.checked); } catch (e) { input.checked = !input.checked; toast.error(e.message); }
  });
  el.input = input;
  return el;
}

// Segmented control. options: [{ value, label, icon }]
export function seg(options, value, onchange) {
  const el = h('div.seg');
  const render = () => clear(el, options.map((o) => h(`button${o.value === value ? '.on' : ''}`, { type: 'button', onclick: () => { value = o.value; render(); onchange(o.value); } }, o.icon ? icon(o.icon) : null, o.label)));
  render();
  el.set = (v) => { value = v; render(); };
  return el;
}

// Tabs that swap content. tabs([{ id, label, icon, render: (el) => cleanup? }], { active, onchange })
export function tabs(list, { active = list[0]?.id, onchange } = {}) {
  const bar = h('div.tabs'); const body = h('div');
  let cleanup = null;
  const show = (id) => {
    active = id; cleanup?.(); cleanup = null;
    clear(bar, list.map((t) => h(`button${t.id === id ? '.on' : ''}`, { type: 'button', onclick: () => show(t.id) }, t.icon ? icon(t.icon) : null, t.label, t.count != null ? h('span.badge', String(t.count)) : null)));
    clear(body);
    const r = list.find((t) => t.id === id)?.render(body);
    if (typeof r === 'function') cleanup = r;
    onchange?.(id);
  };
  show(active);
  const el = h('div', bar, body);
  el.show = show; el.destroy = () => cleanup?.();
  return el;
}

// ---------- toasts ----------
const toastRoot = () => document.querySelector('.toasts') || document.body.appendChild(h('div.toasts'));
export function toast(msg, { kind = 'info', sub, timeout = 3800 } = {}) {
  const ic = { ok: 'checkCircle', err: 'xCircle', info: 'info' }[kind];
  const el = h(`div.toast.${kind}`, icon(ic), h('div.grow', h('div', msg), sub ? h('div.sub', sub) : null));
  toastRoot().append(el);
  const close = () => { el.classList.add('out'); setTimeout(() => el.remove(), 200); };
  el.addEventListener('click', close);
  if (timeout) setTimeout(close, kind === 'err' ? Math.max(timeout, 6500) : timeout);
  return close;
}
toast.ok = (m, o) => toast(m, { ...o, kind: 'ok' });
toast.error = (m, o) => toast(m, { ...o, kind: 'err' });

// ---------- modal ----------
// modal({ title, body: Node|fn(close), foot: [buttons] | fn(close), wide }) → { el, close, done (promise of close value) }
export function modal({ title, icon: ic, body, foot, wide, onClose, dismiss = true }) {
  let resolve; const done = new Promise((r) => (resolve = r));
  const overlay = h('div.overlay');
  const close = (v) => { overlay.remove(); document.removeEventListener('keydown', onKey, true); onClose?.(v); resolve(v); };
  const onKey = (e) => { if (e.key === 'Escape' && dismiss) { e.stopPropagation(); close(); } };
  const m = h(`div.modal${wide === true ? '.wide' : wide ? '.' + wide : ''}`, { role: 'dialog', 'aria-modal': 'true' },
    h('div.modal-head', ic ? icon(ic) : null, h('h2', title), iconBtn('x', 'Close', () => close())),
    h('div.modal-body', typeof body === 'function' ? body(close) : body),
    foot ? h('div.modal-foot', typeof foot === 'function' ? foot(close) : foot) : null);
  overlay.append(m);
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay && dismiss) close(); });
  document.addEventListener('keydown', onKey, true);
  document.body.append(overlay);
  setTimeout(() => m.querySelector('[autofocus], .modal-body input, .modal-body textarea, .modal-body select')?.focus(), 30);
  return { el: m, close, done };
}

// await confirm({ title, message, confirm: 'Delete', danger: true, typeToConfirm: 'world' }) → true/false
export function confirm({ title = 'Are you sure?', message, confirm: label = 'Confirm', danger = false, typeToConfirm, icon: ic }) {
  let input;
  const okBtn = btn(label, { kind: danger ? 'danger solid' : 'primary' });
  const m = modal({
    title, icon: ic || (danger ? 'alert' : null),
    body: h('div', message ? (typeof message === 'string' ? h('p', message) : message) : null,
      typeToConfirm ? h('div.field', h('label', 'Type ', h('code', typeToConfirm), ' to confirm'), input = h('input.input.mono', { autocomplete: 'off', oninput: () => (okBtn.disabled = input.value !== typeToConfirm) })) : null),
    foot: (close) => { okBtn.onclick = () => close(true); return [btn('Cancel', { kind: 'ghost', onclick: () => close(false) }), okBtn]; },
  });
  if (typeToConfirm) okBtn.disabled = true; else setTimeout(() => okBtn.focus(), 40);
  m.el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !okBtn.disabled && e.target.tagName !== 'TEXTAREA') m.close(true); });
  return m.done.then((v) => v === true);
}

// await prompt({ title, label, value, placeholder, hint, multiline, validate: (v) => errorString|null }) → string | null
export function prompt({ title, label, value = '', placeholder = '', hint, confirm: okLabel = 'Save', multiline, mono, validate, type = 'text' }) {
  const input = multiline ? h(`textarea.input${mono ? '.mono' : ''}`, { placeholder, rows: 6 }, value) : h(`input.input${mono ? '.mono' : ''}`, { value, placeholder, type, autocomplete: 'off' });
  const err = h('div.hint.bad');
  const m = modal({
    title,
    body: h('div.field', label ? h('label', label) : null, input, hint ? h('div.hint', hint) : null, err),
    foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close(null) }), btn(okLabel, { kind: 'primary', onclick: submit })],
  });
  function submit() { const v = input.value; const e = validate?.(v); if (e) { err.textContent = e; return; } m.close(v); }
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (!multiline || e.ctrlKey)) { e.preventDefault(); submit(); } });
  setTimeout(() => { input.focus(); input.select?.(); }, 30);
  return m.done.then((v) => (typeof v === 'string' ? v : null));
}

// drawer({ title, body, foot, wide }) → { el, close }
export function drawer({ title, sub, head, body, foot, wide, onClose }) {
  const ov = h('div.drawer-overlay');
  const close = () => { ov.remove(); d.remove(); document.removeEventListener('keydown', onKey, true); onClose?.(); };
  const onKey = (e) => { if (e.key === 'Escape' && !document.querySelector('.overlay')) { e.stopPropagation(); close(); } };
  const d = h(`div.drawer${wide ? '.wide' : ''}`, { role: 'dialog' },
    h('div.drawer-head', head || h('div.grow', h('h2', title), sub ? h('div.small.muted', sub) : null), iconBtn('x', 'Close', close)),
    h('div.drawer-body', typeof body === 'function' ? body(close) : body),
    foot ? h('div.drawer-foot', typeof foot === 'function' ? foot(close) : foot) : null);
  ov.addEventListener('click', close);
  document.addEventListener('keydown', onKey, true);
  document.body.append(ov, d);
  return { el: d, body: d.querySelector('.drawer-body'), close };
}

// Context/dropdown menu anchored to an element or a mouse event.
// menu(anchorOrEvent, [{ label, icon, onclick, danger, hint } | '-' | { label: 'Group', group: true }])
export function menu(anchor, items) {
  document.querySelector('.menu')?.remove();
  const el = h('div.menu', { role: 'menu' }, items.filter(Boolean).map((it) => it === '-' ? h('div.sep') : it.group ? h('div.label', it.label)
    : h(`button${it.danger ? '.danger' : ''}`, { type: 'button', disabled: it.disabled, onclick: async () => { el.remove(); try { await it.onclick?.(); } catch (e) { toast.error(e.message); } } },
      it.icon ? icon(it.icon) : null, it.label, it.hint ? h('span.hint', it.hint) : null)));
  document.body.append(el);
  const r = anchor instanceof Event ? { left: anchor.clientX, right: anchor.clientX, bottom: anchor.clientY, top: anchor.clientY } : anchor.getBoundingClientRect();
  const w = el.offsetWidth, hgt = el.offsetHeight;
  let x = anchor instanceof Event ? r.left : r.right - w; let y = r.bottom + 6;
  if (x < 8) x = 8; if (x + w > innerWidth - 8) x = innerWidth - w - 8;
  if (y + hgt > innerHeight - 8) y = Math.max(8, r.top - hgt - 6);
  Object.assign(el.style, { left: `${x}px`, top: `${y}px` });
  setTimeout(() => {
    const off = (e) => { if (!el.contains(e.target)) { el.remove(); document.removeEventListener('mousedown', off); document.removeEventListener('keydown', esc); } };
    const esc = (e) => { if (e.key === 'Escape') { el.remove(); document.removeEventListener('keydown', esc); } };
    document.addEventListener('mousedown', off); document.addEventListener('keydown', esc);
  });
  if (anchor instanceof Event) anchor.preventDefault();
  return el;
}

// Global tooltips: any element with data-tip="text".
let tipEl = null;
document.addEventListener('mouseover', (e) => {
  const t = e.target.closest?.('[data-tip]');
  if (!t) { tipEl?.remove(); tipEl = null; return; }
  if (tipEl?.owner === t) return;
  tipEl?.remove();
  tipEl = h('div.tooltip', t.dataset.tip); tipEl.owner = t; document.body.append(tipEl);
  const r = t.getBoundingClientRect(); const w = tipEl.offsetWidth;
  tipEl.style.left = `${Math.min(Math.max(8, r.left + r.width / 2 - w / 2), innerWidth - w - 8)}px`;
  tipEl.style.top = `${r.top - tipEl.offsetHeight - 8 < 4 ? r.bottom + 8 : r.top - tipEl.offsetHeight - 8}px`;
});
document.addEventListener('mousedown', () => { tipEl?.remove(); tipEl = null; });

// ---------- small components ----------
export const empty = (ic, title, text, ...actions) => h('div.empty', icon(ic), h('h3', title), text ? h('p', text) : null, actions.length ? h('div.row', { style: { marginTop: '8px' } }, actions) : null);
export const skeleton = (lines = 3, height = 14) => h('div.col', Array.from({ length: lines }, (_, i) => h('div.skeleton', { style: { height: `${height}px`, width: `${90 - (i % 3) * 18}%` } })));
export const callout = (kind, ic, title, text, ...extra) => h(`div.callout.${kind}`, icon(ic), h('div.grow', title ? h('b', title) : null, text, ...extra));
export const badge = (text, color = '', ic) => h(`span.badge${color ? '.' + color : ''}`, ic ? icon(ic) : null, text);
export const card = (title, { actions, sub, icon: ic, cls = '' } = {}, ...body) => h(`div.card${cls ? '.' + cls.split(' ').join('.') : ''}`,
  title ? h('div.card-head', ic ? icon(ic) : null, h('div', h('h2', title), sub ? h('div.sub', sub) : null), actions ? h('div.actions', actions) : null) : null,
  h('div.body', body));
export const field = (label, control, hint) => h('div.field', label ? h('label', label) : null, control, hint ? h('div.hint', hint) : null);
export const meter = (pct, color = '') => h(`div.meter${color ? '.' + color : ''}`, h('i', { style: { width: `${Math.max(0, Math.min(100, pct || 0))}%` } }));

export async function copy(text, label = 'Copied') {
  try { await navigator.clipboard.writeText(text); }
  catch { const t = h('textarea', { style: { position: 'fixed', opacity: 0 } }, text); document.body.append(t); t.select(); document.execCommand('copy'); t.remove(); }
  toast.ok(label, { sub: text.length < 80 ? text : undefined, timeout: 2000 });
}

// ---------- formatting ----------
export function bytes(n, digits = 1) {
  if (n == null || isNaN(n)) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; n = Number(n);
  while (Math.abs(n) >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i === 0 ? 0 : n >= 100 ? 0 : digits)} ${u[i]}`;
}
export function duration(ms, { short = false, parts = 2 } = {}) {
  if (ms == null || isNaN(ms)) return '–';
  let s = Math.max(0, Math.floor(ms / 1000));
  const units = [['d', 86400], ['h', 3600], ['m', 60], ['s', 1]];
  const out = [];
  for (const [u, n] of units) { if (s >= n || (u === 's' && !out.length)) { out.push(`${Math.floor(s / n)}${short ? u : ' ' + ({ d: 'day', h: 'hr', m: 'min', s: 'sec' })[u]}`); s %= n; } if (out.length >= parts) break; }
  return out.join(' ');
}
export function ago(t) {
  if (!t) return 'never';
  const d = (Date.now() - new Date(t).getTime()) / 1000;
  if (d < 0) return `in ${duration(-d * 1000, { short: true, parts: 1 })}`;
  if (d < 45) return 'just now';
  if (d < 3600) return `${Math.round(d / 60)} min ago`;
  if (d < 86400) return `${Math.round(d / 3600)} h ago`;
  if (d < 86400 * 30) return `${Math.round(d / 86400)} d ago`;
  return new Date(t).toLocaleDateString();
}
export const dateTime = (t) => (t ? new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '–');
export const timeOnly = (t) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const num = (n, d = 0) => (n == null || isNaN(n) ? '–' : Number(n).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d }));
export const plural = (n, word, pl = word + 's') => `${n} ${n === 1 ? word : pl}`;
export const titleCase = (s) => String(s).replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
// "minecraft:diamond_sword" → "Diamond Sword"
export const prettyId = (id) => titleCase(String(id).replace(/^minecraft:/, '').replace(/^[a-z0-9_.-]+:/, ''));
export function debounce(fn, ms = 250) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
export function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }

// Minecraft § formatting → spans (MOTD, chat, server messages).
export function mcText(text, cls = 'mc') {
  const root = h(`span.${cls}`);
  let color = null; let fmts = new Set();
  for (const part of String(text ?? '').split(/(§[0-9a-fk-or])/i)) {
    const m = part.match(/^§([0-9a-fk-or])$/i);
    if (m) {
      const c = m[1].toLowerCase();
      if (/[0-9a-f]/.test(c)) { color = c; fmts = new Set(); } else if (c === 'r') { color = null; fmts = new Set(); } else fmts.add(c);
      continue;
    }
    if (!part) continue;
    const span = h('span', part);
    if (color) span.classList.add(`mc-${color}`);
    for (const f of fmts) span.classList.add(`mc-${f}`);
    root.append(span);
  }
  return root;
}

// ---------- player heads ----------
// head('Tjaboob' | uuid, 'sm'|''|'lg'|'xl') → <img> that fills in once the skin loads (cached per session).
const headCache = new Map();
export function head(who, size = '') {
  const img = h(`img.head${size ? '.' + size : ''}`, { alt: '', loading: 'lazy', draggable: false });
  // names that can't be accounts ("Anonymous Player" in server-list samples) get the default head, no lookup
  if (!who || !/^([A-Za-z0-9_.]{1,16}|[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})$/i.test(String(who))) { img.src = defaultHead(); return img; }
  const key = String(who).toLowerCase();
  if (!headCache.has(key)) headCache.set(key, renderHead(who));
  headCache.get(key).then((src) => { img.src = src; });
  img.title = String(who).length === 36 ? '' : String(who);
  return img;
}
function renderHead(who) {
  return new Promise((resolve) => {
    const skin = new Image();
    skin.onload = () => {
      const c = document.createElement('canvas'); c.width = 8; c.height = 8;
      const g = c.getContext('2d'); g.imageSmoothingEnabled = false;
      g.drawImage(skin, 8, 8, 8, 8, 0, 0, 8, 8);
      // hat layer; legacy 64×32 skins often fill it with an opaque colour, which the game ignores too
      const o = document.createElement('canvas'); o.width = 8; o.height = 8; const og = o.getContext('2d');
      og.drawImage(skin, 40, 8, 8, 8, 0, 0, 8, 8);
      const px = og.getImageData(0, 0, 8, 8).data; let opaque = true;
      for (let i = 3; i < px.length; i += 4) if (px[i] < 255) { opaque = false; break; }
      if (!(opaque && skin.height === 32)) g.drawImage(o, 0, 0);
      resolve(c.toDataURL());
    };
    skin.onerror = () => resolve(defaultHead());
    skin.src = `/api/skins/${encodeURIComponent(who)}`;
  });
}
let defHead = null;
function defaultHead() {
  if (defHead) return defHead;
  const c = document.createElement('canvas'); c.width = 8; c.height = 8; const g = c.getContext('2d');
  const px = ['33221133', '32222223', '22222222', '2ff22ff2', '2fb22bf2', '22244222', '22433422', '22222222'];
  const col = { 1: '#2b1e16', 2: '#b98a66', 3: '#46301f', 4: '#8a5a3c', f: '#ffffff', b: '#4a5fbd' };
  px.forEach((row, y) => [...row].forEach((ch, x) => { g.fillStyle = col[ch]; g.fillRect(x, y, 1, 1); }));
  return (defHead = c.toDataURL());
}

// ---------- tiny charts ----------
// sparkline(values, { color, min, max, height, fill }) → SVG (width 100%)
export function sparkline(values, { color = 'var(--orange)', min, max, height = 34, fill = true, width = 200 } = {}) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`); svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'spark'); svg.style.width = '100%'; svg.style.height = `${height}px`; svg.style.display = 'block';
  const vals = values.filter((v) => v != null && !isNaN(v));
  if (vals.length < 2) return svg;
  const lo = min ?? Math.min(...vals); const hi = max ?? Math.max(...vals); const span = hi - lo || 1;
  const pts = values.map((v, i) => [(i / (values.length - 1)) * width, v == null ? null : height - 2 - ((v - lo) / span) * (height - 4)]).filter((p) => p[1] != null);
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
  const id = `g${Math.random().toString(36).slice(2, 8)}`;
  svg.innerHTML = `<defs><linearGradient id="${id}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".28"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>`
    + (fill ? `<path d="${d}L${pts.at(-1)[0]},${height}L${pts[0][0]},${height}Z" fill="url(#${id})"/>` : '')
    + `<path d="${d}" fill="none" stroke="${color}" stroke-width="1.6" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>`;
  return svg;
}
