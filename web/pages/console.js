// Console: live log + owner commands with brigadier-driven autocomplete, history, pinned commands; old log files.
import { h, clear, icon, btn, iconBtn, toast, menu, prompt, copy, empty, skeleton, bytes, dateTime, ago, debounce, useCss, seg, head } from '/js/ui.js';
import { complete } from '/pages/console-complete.js';

const MAX_LINES = 3000;
const VIEW_KEY = 'sp.console.view';
const NOISE = (e) => e.kind === 'log' && (/^(RCON (Listener|Client)|Management server IO)/.test(e.thread || '') || /^Thread RCON Client /.test(e.msg));
const LEVEL_GROUP = (lv) => (lv === 'WARN' ? 'warn' : lv === 'ERROR' || lv === 'FATAL' ? 'error' : 'info');
const two = (n) => String(n).padStart(2, '0');
const clock = (t) => { const d = new Date(t); return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`; };

export default {
  async mount(el, ctx) {
    useCss('/css/pages/console.css');
    el.classList.add('full', 'pg-console');
    const cleanups = [];
    let view = 'live';
    const liveEl = h('div.con-live');
    const filesEl = h('div.con-files.hidden');
    const mkSwitch = () => seg([{ value: 'live', label: 'Live console', icon: 'terminal' }, { value: 'files', label: 'Log files', icon: 'fileText' }], view, (v) => ctx.navigate(v === 'files' ? 'console/files' : 'console'));
    const switcher = mkSwitch(); const mSwitcher = mkSwitch(); // the second one sits in the page on narrow screens
    el.append(h('div.con-mswitch', mSwitcher), liveEl, filesEl);
    ctx.setTitle(h('h1', 'Console'), h('div.con-switch', switcher));

    const live = mountLive(liveEl, ctx, cleanups);
    let files = null;
    const show = (sub) => {
      view = sub[0] === 'files' ? 'files' : 'live';
      switcher.set(view); mSwitcher.set(view);
      liveEl.classList.toggle('hidden', view !== 'live');
      filesEl.classList.toggle('hidden', view !== 'files');
      if (view === 'files' && !files) files = mountFiles(filesEl, ctx);
      if (view === 'live') live.focus();
    };
    ctx.onRoute((sub) => show(sub));
    show(ctx.sub);
    return () => { cleanups.forEach((f) => f()); };
  },
};

// =====================================================================================================
// Live console
// =====================================================================================================
function mountLive(root, ctx, cleanups) {
  const opts = { time: true, thread: false, wrap: true, noise: true, levels: { info: true, warn: true, error: true }, ...JSON.parse(localStorage.getItem(VIEW_KEY) || '{}') };
  const save = () => localStorage.setItem(VIEW_KEY, JSON.stringify(opts));

  const entries = []; // { kind, seq?, t, time, thread, level, msg, el }
  let needle = ''; let needleLc = '';
  let follow = true; let unseen = 0; let lastLogSeq = 0; let lastConsoleT = 0;
  let selAnchor = null;

  // ---------- toolbar ----------
  const chip = (key, label, cls) => {
    const c = h(`button.chip.lvl.${cls}${opts.levels[key] ? '.on' : ''}`, { type: 'button', 'aria-pressed': String(!!opts.levels[key]), onclick: () => {
      opts.levels[key] = !opts.levels[key]; c.classList.toggle('on', opts.levels[key]); c.setAttribute('aria-pressed', String(opts.levels[key])); save(); refilter();
    } }, h('span.dot'), label, h('span.count', '0'));
    return c;
  };
  const chips = { info: chip('info', 'Info', 'info'), warn: chip('warn', 'Warnings', 'warn'), error: chip('error', 'Errors', 'error') };
  const searchInput = h('input.input.sm', { type: 'search', placeholder: 'Search the log', autocomplete: 'off', spellcheck: false, 'aria-label': 'Search the log' });
  const searchCount = h('span.con-search-count');
  const searchWrap = h('div.input-wrap.con-search', icon('search'), searchInput, searchCount);
  searchInput.addEventListener('input', debounce(() => { needle = searchInput.value.trim(); needleLc = needle.toLowerCase(); refilter(); }, 120));
  searchInput.addEventListener('keydown', (e) => { if (e.key === 'Escape') { searchInput.value = ''; needle = needleLc = ''; refilter(); input.focus(); } });
  const copyBtn = btn('Copy', { icon: 'copy', size: 'sm', kind: 'ghost', title: 'Copy the selected lines (or everything shown)', onclick: () => copyLines() });
  const viewBtn = btn('View', { icon: 'eye', size: 'sm', kind: 'ghost', title: 'Display options', onclick: (e) => viewMenu(e.currentTarget) });
  const clearBtn = btn('Clear', { icon: 'trash', size: 'sm', kind: 'ghost', title: 'Clear the view (Ctrl+L). The log file is not touched.', onclick: () => clearView() });
  const toolbar = h('div.con-toolbar', h('div.row.con-chips', chips.info, chips.warn, chips.error), searchWrap, h('div.spacer'), copyBtn, viewBtn, clearBtn);

  function viewMenu(anchor) {
    const toggle = (k, f) => () => { opts[k] = !opts[k]; save(); f?.(); applyView(); };
    const item = (k, label, ic, f) => ({ label, icon: ic, hint: opts[k] ? 'On' : 'Off', onclick: toggle(k, f) });
    menu(anchor, [
      { label: 'Display', group: true },
      item('time', 'Timestamps', 'clock'),
      item('thread', 'Thread names', 'list'),
      item('wrap', 'Wrap long lines', 'menu'),
      item('noise', 'Hide RCON / API connection lines', 'wifi', refilter),
      '-',
      { label: 'Browse old log files', icon: 'fileText', onclick: () => ctx.navigate('console/files') },
      { label: 'Download latest.log', icon: 'download', onclick: () => { location.href = `${ctx.api.base}/logs/latest.log/download`; } },
    ]);
  }

  // ---------- log body ----------
  const logEl = h('div.log.con-log', { role: 'log', 'aria-live': 'off', tabindex: '0' });
  const pill = h('button.con-pill.hidden', { type: 'button', onclick: () => { follow = true; scrollToEnd(); } }, icon('arrowDown'), h('span'));
  const emptyEl = h('div.con-empty.hidden');
  const body = h('div.con-body', logEl, emptyEl, pill);
  logEl.addEventListener('scroll', () => {
    const atEnd = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 24;
    if (atEnd !== follow) { follow = atEnd; if (follow) { unseen = 0; updatePill(); } }
  }, { passive: true });
  logEl.addEventListener('click', (e) => {
    const ln = e.target.closest('.ln'); if (!ln) return;
    if (!window.getSelection().isCollapsed) return; // the user is selecting text
    const i = entries.findIndex((x) => x.el === ln);
    if (e.shiftKey && selAnchor != null) {
      const [a, b] = [Math.min(selAnchor, i), Math.max(selAnchor, i)];
      for (let k = a; k <= b; k++) if (!entries[k].el.classList.contains('hide')) entries[k].el.classList.add('sel');
    } else { ln.classList.toggle('sel'); selAnchor = i; }
    updateCopy();
  });
  logEl.addEventListener('contextmenu', (e) => {
    const ln = e.target.closest('.ln'); if (!ln) return;
    const en = entries.find((x) => x.el === ln); if (!en) return;
    menu(e, [
      { label: 'Copy line', icon: 'copy', onclick: () => copy(rawOf(en), 'Line copied') },
      { label: 'Copy message only', icon: 'copy', onclick: () => copy(en.msg, 'Message copied') },
      en.kind === 'cmd' ? { label: 'Run again', icon: 'restart', onclick: () => run(en.msg) } : null,
      en.kind === 'cmd' ? { label: 'Put in the command box', icon: 'edit', onclick: () => { setInput(en.msg); } } : null,
      en.thread ? { label: `Search “${en.thread}”`, icon: 'search', onclick: () => { searchInput.value = en.thread; searchInput.dispatchEvent(new Event('input')); } } : null,
      document.querySelector('.ln.sel') ? '-' : null,
      document.querySelector('.ln.sel') ? { label: 'Clear selection', icon: 'x', onclick: () => { clearSel(); } } : null,
    ]);
  });

  function rawOf(e) {
    if (e.kind === 'log') return e.raw || `[${e.time}] [${e.thread}/${e.level}]: ${e.msg}`;
    return `[${clock(e.t)}] ${e.kind === 'cmd' ? '> ' : ''}${e.msg}`;
  }
  function clearSel() { logEl.querySelectorAll('.ln.sel').forEach((x) => x.classList.remove('sel')); selAnchor = null; updateCopy(); }
  function updateCopy() {
    const n = logEl.querySelectorAll('.ln.sel').length;
    copyBtn.lastChild.textContent = n ? `Copy ${n}` : 'Copy';
  }
  async function copyLines() {
    const sel = entries.filter((e) => e.el.classList.contains('sel'));
    const list = sel.length ? sel : entries.filter((e) => !e.el.classList.contains('hide'));
    if (!list.length) return toast('Nothing to copy');
    await copy(list.map(rawOf).join('\n'), `Copied ${list.length} line${list.length === 1 ? '' : 's'}`);
    if (sel.length) clearSel();
  }

  function render(e) {
    const ln = document.createElement('div');
    ln.className = `ln ${e.kind === 'log' ? e.level : e.kind}${e.cont ? ' cont' : ''}`;
    const t = document.createElement('span'); t.className = 't'; t.textContent = e.time || (e.t ? clock(e.t) : ''); ln.append(t);
    if (e.kind === 'log') {
      const lv = document.createElement('span'); lv.className = `lv ${e.level}`; lv.textContent = e.cont ? '' : e.level; ln.append(lv);
      const th = document.createElement('span'); th.className = 'th'; th.textContent = e.thread ? `${e.thread}` : ''; ln.append(th);
    } else {
      const tag = document.createElement('span'); tag.className = 'lv tag';
      tag.textContent = e.kind === 'cmd' ? (e.source === 'console' || !e.source ? 'YOU' : String(e.source).slice(0, 5).toUpperCase()) : e.kind === 'reply' ? '' : e.kind === 'error' ? 'FAIL' : 'NOTE';
      ln.append(tag);
    }
    const m = document.createElement('span'); m.className = 'm'; ln.append(m);
    paintMsg(m, e.msg);
    e.el = ln;
    applyFilter(e);
    return ln;
  }
  function paintMsg(m, text) {
    if (!needle) { m.textContent = text; return; }
    m.replaceChildren();
    const lc = text.toLowerCase(); let i = 0; let j;
    while ((j = lc.indexOf(needleLc, i)) >= 0) {
      if (j > i) m.append(text.slice(i, j));
      const mk = document.createElement('mark'); mk.textContent = text.slice(j, j + needle.length); m.append(mk);
      i = j + needle.length;
    }
    if (i < text.length) m.append(text.slice(i));
  }
  function visible(e) {
    if (e.kind === 'log') {
      if (!opts.levels[LEVEL_GROUP(e.level)]) return false;
      if (opts.noise && NOISE(e)) return false;
    }
    if (needle) return (e.msg.toLowerCase().includes(needleLc) || (e.thread || '').toLowerCase().includes(needleLc));
    return true;
  }
  function applyFilter(e) { e.el.classList.toggle('hide', !visible(e)); }
  let matchCount = 0;
  function refilter() {
    matchCount = 0;
    for (const e of entries) { applyFilter(e); if (needle) { paintMsg(e.el.querySelector('.m'), e.msg); if (!e.el.classList.contains('hide')) matchCount++; } }
    searchCount.textContent = needle ? `${matchCount}` : '';
    searchCount.title = needle ? `${matchCount} matching line${matchCount === 1 ? '' : 's'}` : '';
    updateEmpty(); scrollToEnd();
  }
  function countLevels() {
    const c = { info: 0, warn: 0, error: 0 };
    for (const e of entries) if (e.kind === 'log' && !(opts.noise && NOISE(e))) c[LEVEL_GROUP(e.level)]++;
    for (const k of Object.keys(chips)) chips[k].querySelector('.count').textContent = c[k] > 999 ? '999+' : String(c[k]);
  }
  function applyView() {
    logEl.classList.toggle('no-time', !opts.time);
    logEl.classList.toggle('no-thread', !opts.thread);
    logEl.classList.toggle('nowrap', !opts.wrap);
    countLevels();
  }
  function updateEmpty() {
    const any = entries.some((e) => !e.el.classList.contains('hide'));
    emptyEl.classList.toggle('hidden', any);
    if (!any) clear(emptyEl, entries.length
      ? empty('filter', 'No lines match', needle ? `Nothing in the last ${entries.length} lines contains “${needle}”.` : 'All lines are hidden by the level filters.', btn('Show everything', { size: 'sm', onclick: () => { searchInput.value = ''; needle = needleLc = ''; Object.keys(opts.levels).forEach((k) => { opts.levels[k] = true; chips[k].classList.add('on'); }); save(); refilter(); } }))
      : empty('terminal', 'The log is quiet', ctx.status?.service?.state === 'active' ? 'New server output shows up here as it happens.' : 'Start the server to see its output here.'));
  }
  function updatePill() {
    pill.classList.toggle('hidden', follow || !unseen);
    pill.querySelector('span').textContent = `${unseen > 999 ? '999+' : unseen} new line${unseen === 1 ? '' : 's'}`;
  }
  function scrollToEnd() { if (follow) logEl.scrollTop = logEl.scrollHeight; }

  // batched appends (a busy log can send hundreds of lines a second)
  let queue = []; let raf = 0;
  function push(e) { queue.push(e); if (!raf) raf = requestAnimationFrame(flush); }
  function flush() {
    raf = 0;
    if (!queue.length) return;
    let batch = queue; queue = [];
    if (batch.length > MAX_LINES) batch = batch.slice(-MAX_LINES);
    const frag = document.createDocumentFragment();
    let shown = 0;
    for (const e of batch) { frag.append(render(e)); entries.push(e); if (!e.el.classList.contains('hide')) shown++; if (needle && !e.el.classList.contains('hide')) matchCount++; }
    logEl.append(frag);
    const over = entries.length - MAX_LINES;
    if (over > 0) {
      const removed = entries.splice(0, over);
      const keepTop = !follow ? logEl.scrollTop : null; const before = logEl.scrollHeight;
      for (const e of removed) e.el.remove();
      if (keepTop != null) logEl.scrollTop = Math.max(0, keepTop - (before - logEl.scrollHeight));
      if (selAnchor != null) selAnchor = Math.max(0, selAnchor - over);
    }
    if (needle) searchCount.textContent = String(entries.filter((e) => !e.el.classList.contains('hide')).length);
    if (follow) scrollToEnd(); else { unseen += shown; updatePill(); }
    countLevels(); updateEmpty();
  }
  function clearView() {
    for (const e of entries) e.el.remove();
    entries.length = 0; unseen = 0; follow = true; selAnchor = null;
    updatePill(); countLevels(); updateEmpty(); updateCopy();
    if (needle) searchCount.textContent = '0';
  }

  const fromLog = (l) => ({ kind: 'log', seq: l.seq, t: l.at, time: l.time, thread: l.thread, level: l.level || 'INFO', msg: l.msg, raw: l.raw, cont: l.cont });
  const fromConsole = (c) => ({ kind: c.kind, t: c.t, msg: String(c.text ?? ''), source: c.source, level: c.kind === 'error' ? 'ERROR' : 'INFO' });

  // ---------- pins ----------
  const pinsEl = h('div.con-pins');
  let pins = [];
  function renderPins() {
    clear(pinsEl,
      h('span.con-pins-label', icon('pin'), 'Pinned'),
      pins.map((p, i) => {
        const b = h('button.chip.con-pin', { type: 'button', 'data-tip': p.label ? `/${p.command}` : 'Click to run · right-click for options', onclick: () => run(p.command), oncontextmenu: (e) => pinMenu(e, i) },
          h('span.mono', p.label || `/${p.command}`),
          h('span.x', { role: 'button', 'aria-label': 'Unpin', onclick: (e) => { e.stopPropagation(); unpin(i); } }, icon('x')));
        return b;
      }),
      h('button.chip.con-pin-add', { type: 'button', onclick: () => addPin(), 'data-tip': 'Pin the command in the box (or type one)' }, icon('plus'), 'Pin'));
  }
  function pinMenu(e, i) {
    const p = pins[i];
    menu(e, [
      { label: 'Run', icon: 'play', onclick: () => run(p.command) },
      { label: 'Put in the command box', icon: 'edit', onclick: () => setInput(p.command + (p.command.endsWith(' ') ? '' : '')) },
      { label: 'Rename', icon: 'tag', onclick: async () => { const v = await prompt({ title: 'Rename pinned command', label: 'Label (empty = show the command)', value: p.label || '', confirm: 'Save' }); if (v === null) return; pins[i] = { ...p, label: v.trim() || undefined }; await savePins(); } },
      { label: 'Move left', icon: 'chevronLeft', disabled: i === 0, onclick: () => { [pins[i - 1], pins[i]] = [pins[i], pins[i - 1]]; return savePins(); } },
      '-',
      { label: 'Unpin', icon: 'x', danger: true, onclick: () => unpin(i) },
    ]);
  }
  async function savePins() { pins = await ctx.api.put('/console/pins', { pins }); renderPins(); }
  async function unpin(i) { const p = pins[i]; pins.splice(i, 1); await savePins(); toast(`Unpinned /${p.command}`); }
  async function addPin() {
    let cmd = input.value.trim().replace(/^\//, '');
    if (!cmd) {
      cmd = await prompt({ title: 'Pin a command', label: 'Command', placeholder: 'weather clear', mono: true, confirm: 'Pin', hint: 'Pinned commands sit above the command box; one click runs them.' });
      if (!cmd) return; cmd = cmd.trim().replace(/^\//, '');
    }
    if (pins.some((p) => p.command === cmd)) return toast('Already pinned');
    pins.push({ command: cmd }); await savePins(); toast.ok(`Pinned /${cmd}`);
  }

  // ---------- command input ----------
  const input = h('input.con-input', { type: 'text', autocomplete: 'off', spellcheck: false, autocapitalize: 'off', 'aria-label': 'Console command', 'aria-autocomplete': 'list', role: 'combobox', 'aria-expanded': 'false' });
  const ghost = h('div.con-ghost', { 'aria-hidden': 'true' });
  const sugEl = h('div.con-sug.hidden', { role: 'listbox' });
  const usageEl = h('div.con-usage');
  const runBtn = btn('Run', { icon: 'send', kind: 'primary', size: 'sm', title: 'Run (Enter)', onclick: () => run(input.value) });
  const box = h('div.con-box', sugEl, usageEl, h('div.con-inrow', h('span.con-prompt', '/'), h('div.con-field', ghost, input), runBtn));

  let tree = null; let treeErr = null; let treeVersion = null;
  const regCache = new Map(); // key → ids | 'loading' | 'error'
  const env = {
    get players() { return (ctx.status?.players || []).map((p) => p.name); },
    registry(name, { tags } = {}) {
      const key = `${name}${tags ? '+tags' : ''}`;
      const v = regCache.get(key);
      if (Array.isArray(v)) return v;
      if (v === 'error') return [];
      if (!v) {
        regCache.set(key, 'loading');
        ctx.api.get(`/reports/registry/${encodeURIComponent(name)}${tags ? '?tags=1' : ''}`)
          .then((ids) => { regCache.set(key, ids); if (document.activeElement === input) updateComplete(); })
          .catch(() => { regCache.set(key, 'error'); updateComplete(); });
      }
      return null;
    },
  };

  let state = null; let sugIndex = 0; let sugOpen = false; let sugPicked = false;
  function updateComplete({ open } = {}) {
    const text = input.value.slice(0, input.selectionStart ?? input.value.length);
    if (!tree) {
      clear(usageEl, h('span.dim', treeErr ? `Autocomplete unavailable (${treeErr}). Commands still run.` : input.value ? 'Loading the command list…' : ''), !treeErr && !input.value ? hintLine() : null);
      ghost.textContent = ''; closeSug(); return;
    }
    state = complete(tree, text, env);
    // usage
    const parts = state.usage.map((u) => h(`span.u.${u.state}${u.optional ? '.opt' : ''}`, u.optional && u.state !== 'done' ? `[${u.text}]` : u.text));
    const about = state.error ? h('span.err', icon('alert'), state.error) : state.arg ? h('span.about', h('b', state.arg.name), ` ${state.arg.about}`) : null;
    clear(usageEl, input.value ? [h('span.usage', parts), about] : hintLine());
    usageEl.classList.toggle('bad', !!state.error);
    // suggestions
    const list = state.suggestions.filter((s) => s.kind !== 'loading' || state.suggestions.length === 1);
    const wantOpen = open || (sugOpen || state.partial.length > 0 || /\s$/.test(text)) && list.length > 0;
    if (wantOpen && list.length && !(list.length === 1 && list[0].value === state.partial)) { renderSug(list); } else closeSug();
    // ghost text: completion of the top suggestion
    const top = sugOpen ? list[sugIndex] : null;
    const cursorAtEnd = (input.selectionStart ?? 0) === input.value.length;
    ghost.textContent = '';
    if (top && top.kind !== 'loading' && cursorAtEnd && state.partial && top.value.toLowerCase().startsWith(state.partial.toLowerCase())) {
      ghost.append(h('span.pre', input.value), h('span.rest', top.value.slice(state.partial.length)));
    }
  }
  function hintLine() {
    return h('span.dim.hint', h('kbd', 'Tab'), ' complete ', h('kbd', '↑'), h('kbd', '↓'), ' history ', h('kbd', 'Enter'), ' run ', h('kbd', 'Ctrl L'), ' clear view');
  }
  function renderSug(list) {
    sugOpen = true; input.setAttribute('aria-expanded', 'true');
    sugIndex = Math.min(sugIndex, list.length - 1);
    const pl = state.partial.toLowerCase();
    clear(sugEl, list.map((s, i) => {
      const v = s.label || s.value; const lc = v.toLowerCase();
      const at = pl ? lc.indexOf(pl.replace(/^minecraft:/, '')) : -1; const len = pl.replace(/^minecraft:/, '').length;
      const label = s.kind === 'loading' ? h('span.dim', h('span.spinner.xs'), ' Loading suggestions…')
        : at >= 0 && len ? h('span.v', v.slice(0, at), h('b', v.slice(at, at + len)), v.slice(at + len)) : h('span.v', v);
      return h(`div.opt${i === sugIndex ? '.on' : ''}`, { role: 'option', 'aria-selected': String(i === sugIndex), onmousedown: (e) => { e.preventDefault(); sugIndex = i; accept(list[i]); }, onmousemove: () => { if (sugIndex !== i) { sugIndex = i; sugPicked = true; markSug(); } } },
        s.kind === 'player' ? headImg(s.value) : h(`span.k.${s.kind}`, kindIcon(s.kind)), label, s.detail || s.kind !== 'literal' ? h('span.d', s.detail || s.kind.replace(/_/g, ' ')) : null);
    }));
    sugEl.classList.remove('hidden');
    sugEl._list = list;
    // anchor the list under the token being completed
    const field = input.parentElement; const boxRect = box.getBoundingClientRect(); const fRect = field.getBoundingClientRect();
    const x = fRect.left - boxRect.left + charWidth() * state.start - input.scrollLeft - 40;
    const w = Math.min(480, boxRect.width - 16);
    sugEl.style.width = `${w}px`;
    sugEl.style.left = `${Math.max(8, Math.min(x, boxRect.width - w - 8))}px`;
    sugEl.querySelector('.opt.on')?.scrollIntoView({ block: 'nearest' });
  }
  let cw = 0;
  function charWidth() {
    if (!cw) { const c = document.createElement('canvas').getContext('2d'); c.font = getComputedStyle(input).font; cw = c.measureText('0000000000').width / 10 || 8.4; }
    return cw;
  }
  function markSug() {
    [...sugEl.children].forEach((c, i) => { c.classList.toggle('on', i === sugIndex); c.setAttribute('aria-selected', String(i === sugIndex)); });
    sugEl.children[sugIndex]?.scrollIntoView({ block: 'nearest' });
    updateGhost();
  }
  function updateGhost() {
    const top = sugEl._list?.[sugIndex]; ghost.textContent = '';
    if (top && state?.partial && top.value.toLowerCase().startsWith(state.partial.toLowerCase())) ghost.append(h('span.pre', input.value), h('span.rest', top.value.slice(state.partial.length)));
  }
  function closeSug() { sugOpen = false; sugPicked = false; sugIndex = 0; sugEl.classList.add('hidden'); input.setAttribute('aria-expanded', 'false'); sugEl._list = null; }
  function accept(s) {
    if (!s || s.kind === 'loading' || !state) return;
    const v = input.value;
    const tail = v.slice(state.end).replace(/^\S*/, '');
    const add = /[[{(]$/.test(s.value) ? '' : ' ';
    const next = v.slice(0, state.start) + s.value + (tail.startsWith(' ') ? tail : add + tail.trimStart());
    input.value = next;
    const caret = state.start + s.value.length + (add && !tail.startsWith(' ') ? 1 : tail.startsWith(' ') ? 1 : 0);
    input.setSelectionRange(caret, caret);
    sugIndex = 0; sugPicked = false;
    updateComplete({ open: true });
  }
  function setInput(text) { input.value = text; input.focus(); input.setSelectionRange(text.length, text.length); updateComplete(); }

  // history
  let history = []; let hIndex = -1; let draft = '';
  function histMove(d) {
    if (!history.length) return;
    if (hIndex === -1) draft = input.value;
    hIndex = Math.max(-1, Math.min(history.length - 1, hIndex + d));
    input.value = hIndex === -1 ? draft : history[hIndex];
    input.setSelectionRange(input.value.length, input.value.length);
    closeSug(); updateComplete();
  }

  input.addEventListener('input', () => { hIndex = -1; sugPicked = false; updateComplete(); });
  input.addEventListener('click', () => updateComplete());
  input.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== input) { closeSug(); ghost.textContent = ''; } }, 120));
  input.addEventListener('focus', () => updateComplete());
  input.addEventListener('keydown', (e) => {
    const list = sugEl._list;
    if (e.key === 'Tab') {
      e.preventDefault();
      if (sugOpen && list?.length) { if (e.shiftKey) { sugIndex = (sugIndex - 1 + list.length) % list.length; sugPicked = true; markSug(); } else accept(list[sugIndex]); }
      else updateComplete({ open: true });
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (sugOpen && list?.length && (sugPicked || hIndex === -1)) { sugIndex = (sugIndex + 1) % list.length; sugPicked = true; markSug(); } else histMove(-1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (sugOpen && list?.length && sugPicked) { sugIndex = (sugIndex - 1 + list.length) % list.length; markSug(); } else histMove(1);
    } else if (e.key === 'ArrowRight' && sugOpen && list?.length && input.selectionStart === input.value.length && ghost.textContent) {
      e.preventDefault(); accept(list[sugIndex]);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (sugOpen && sugPicked && list?.[sugIndex]) accept(list[sugIndex]);
      else run(input.value);
    } else if (e.key === 'Escape') {
      if (sugOpen) { e.preventDefault(); e.stopPropagation(); closeSug(); ghost.textContent = ''; }
      else if (input.value) { e.preventDefault(); input.value = ''; updateComplete(); }
    } else if (e.key.toLowerCase() === 'l' && e.ctrlKey) { e.preventDefault(); clearView(); }
  });
  const onDocKey = (e) => {
    if (e.ctrlKey && e.key.toLowerCase() === 'l' && root.isConnected && !root.classList.contains('hidden') && !e.target.closest?.('.overlay')) { e.preventDefault(); clearView(); }
  };
  document.addEventListener('keydown', onDocKey);
  cleanups.push(() => document.removeEventListener('keydown', onDocKey));

  async function run(raw) {
    const cmd = String(raw || '').trim().replace(/^\//, '');
    if (!cmd) { input.focus(); return; }
    if (ctx.status?.service?.state !== 'active') { toast.error('The server is not running', { sub: 'Start it from the top bar first.' }); return; }
    if (history[0] !== cmd) history.unshift(cmd);
    hIndex = -1; draft = '';
    if (input.value.trim().replace(/^\//, '') === cmd) { input.value = ''; closeSug(); updateComplete(); }
    follow = true; scrollToEnd();
    runBtn.classList.add('loading');
    try {
      const r = await ctx.api.command(cmd);
      if (r.via === 'fifo') push(fromConsole({ kind: 'system', t: Date.now(), text: 'sent through the console pipe; the reply appears in the log below' }));
    } catch (e) {
      push(fromConsole({ kind: 'error', t: Date.now(), text: `/${cmd}: ${e.message}` }));
    } finally { runBtn.classList.remove('loading'); }
    input.focus();
  }

  function setOnline() {
    const on = ctx.status?.service?.state === 'active';
    input.disabled = false;
    input.placeholder = on ? (ctx.status?.channels?.rcon || ctx.status?.channels?.fifo ? 'Type a command, e.g. give @p diamond 3' : 'Type a command') : 'Server is offline: start it to run commands';
    runBtn.disabled = !on;
    box.classList.toggle('off', !on);
  }

  root.append(toolbar, body, pinsEl, box);
  applyView(); renderPins(); setOnline(); updateEmpty();

  // ---------- data ----------
  const buffered = [];
  let ready = false;
  cleanups.push(ctx.on('log', (l) => { if (!ready) buffered.push(['log', l]); else if (l.seq > lastLogSeq) { lastLogSeq = l.seq; push(fromLog(l)); } }));
  cleanups.push(ctx.on('console', (c) => { if (!ready) buffered.push(['console', c]); else { lastConsoleT = Math.max(lastConsoleT, c.t); push(fromConsole(c)); } }));
  cleanups.push(ctx.on('status', () => setOnline()));

  (async () => {
    const [log, recent] = await Promise.all([ctx.api.get('/log?limit=1500').catch(() => ({ lines: [] })), ctx.api.get('/console/recent').catch(() => [])]);
    const all = [...log.lines.map(fromLog), ...recent.map(fromConsole)].sort((a, b) => a.t - b.t || (a.seq || 0) - (b.seq || 0));
    lastLogSeq = log.lines.at(-1)?.seq || 0; lastConsoleT = recent.at(-1)?.t || 0;
    for (const e of all) push(e);
    for (const [k, v] of buffered) {
      if (k === 'log' && v.seq > lastLogSeq) { lastLogSeq = v.seq; push(fromLog(v)); }
      if (k === 'console' && v.t > lastConsoleT) { lastConsoleT = v.t; push(fromConsole(v)); }
    }
    ready = true;
  })();
  ctx.api.get('/console/history?limit=500').then((rows) => { history = rows.map((r) => r.command); }).catch(() => {});
  ctx.api.get('/console/pins').then((p) => { pins = p; renderPins(); }).catch(() => {});
  ctx.api.get('/reports/commands').then((r) => { tree = r.tree; treeVersion = r.version; updateComplete(); }).catch((e) => { treeErr = e.message.replace(/^command data unavailable: /, ''); updateComplete(); });
  void treeVersion;

  setTimeout(() => input.focus(), 50);
  return { focus: () => setTimeout(() => { input.focus(); scrollToEnd(); }, 30) };
}

const KIND_ICON = { literal: 'chevronRight', player: 'user', selector: 'users', item: 'box', block: 'grid', entity: 'skull', mob_effect: 'sparkles', enchantment: 'wand', value: 'tag', dimension: 'globe', biome: 'leaf', loading: 'clock', sound_event: 'bell', particle: 'sparkles' };
const kindIcon = (k) => icon(KIND_ICON[k] || 'tag');
const headImg = (name) => h('span.k.player', head(name, 'sm'));

// =====================================================================================================
// Log files
// =====================================================================================================
function mountFiles(root, ctx) {
  const listEl = h('div.list.con-filelist', skeleton(6));
  const viewer = h('div.con-viewer');
  const left = h('div.card.con-files-left', h('div.card-head', icon('archive'), h('div', h('h2', 'Log files'), h('div.sub', 'One file per server start')), h('div.actions', iconBtn('refresh', 'Refresh', () => load()))), listEl);
  const right = h('div.card.con-files-right', viewer);
  clear(root, left, right);
  let files = []; let current = null;

  async function load() {
    try { files = await ctx.api.get('/logs'); } catch (e) { clear(listEl, empty('alert', 'Can’t list the logs', e.message)); return; }
    if (!files.length) { clear(listEl, empty('fileText', 'No log files yet', 'Minecraft writes logs/latest.log once the server has started.')); clear(viewer); return; }
    renderList();
    if (!current || !files.find((f) => f.name === current)) open(files[0].name);
  }
  function label(f) {
    if (f.name === 'latest.log') return { title: 'latest.log', sub: 'Current session' };
    const m = f.name.match(/^(\d{4})-(\d\d)-(\d\d)-(\d+)\.log(\.gz)?$/);
    if (m) {
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      return { title: d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }), sub: `Session ${m[4]} · ${f.name}` };
    }
    return { title: f.name, sub: '' };
  }
  function renderList() {
    clear(listEl, files.map((f) => {
      const l = label(f);
      return h(`div.list-item.clickable${f.name === current ? '.on' : ''}`, { onclick: () => open(f.name), tabindex: '0', onkeydown: (e) => { if (e.key === 'Enter') open(f.name); } },
        icon(f.name === 'latest.log' ? 'activity' : 'fileText'),
        h('div.grow', h('div.title.ellipsis', l.title), h('div.sub.ellipsis', l.sub)),
        h('div.small.dim.num', { style: { textAlign: 'right' } }, bytes(f.size), h('br'), ago(f.mtime)));
    }));
  }

  let q = ''; let level = ''; let offset = 0; const LIMIT = 3000;
  const search = h('input.input.sm', { type: 'search', placeholder: 'Search this file', autocomplete: 'off', spellcheck: false });
  search.addEventListener('input', debounce(() => { q = search.value.trim(); read(true); }, 300));
  const levelSeg = seg([{ value: '', label: 'All' }, { value: 'WARN', label: 'Warnings+' }, { value: 'ERROR', label: 'Errors' }], level, (v) => { level = v; read(true); });
  const meta = h('div.small.dim');
  const out = h('div.log.con-filelog');
  const moreBtn = btn('Load more', { size: 'sm', icon: 'chevronDown', onclick: () => read(false) });
  const foot = h('div.con-filefoot', moreBtn);
  const titleEl = h('h2.ellipsis');
  const dlBtn = btn('Download', { size: 'sm', icon: 'download', onclick: (e) => {
    const f = files.find((x) => x.name === current); if (!f) return;
    const base = `${ctx.api.base}/logs/${encodeURIComponent(f.name)}/download`;
    if (!f.gz) { location.href = base; return; }
    menu(e.currentTarget, [{ label: 'As text (.log)', icon: 'fileText', onclick: () => { location.href = `${base}?plain=1`; } }, { label: 'Compressed (.log.gz)', icon: 'archive', onclick: () => { location.href = base; } }]);
  } });
  clear(viewer,
    h('div.card-head.con-viewer-head', icon('fileText'), h('div.grow', titleEl, meta), dlBtn),
    h('div.con-viewer-tools', h('div.input-wrap.grow', icon('search'), search), levelSeg),
    h('div.con-viewer-body', out, foot));

  function open(name) {
    current = name; offset = 0; renderList();
    const l = label(files.find((f) => f.name === name) || { name });
    titleEl.textContent = l.title; titleEl.title = name;
    read(true);
  }
  let token = 0;
  async function read(reset) {
    if (!current) return;
    if (reset) { offset = 0; clear(out, h('div', { style: { padding: '14px' } }, skeleton(10, 12))); }
    const my = ++token;
    const params = new URLSearchParams({ offset, limit: LIMIT }); if (q) params.set('q', q); if (level) params.set('level', level);
    let r;
    try { r = await ctx.api.get(`/logs/${encodeURIComponent(current)}?${params}`); } catch (e) { if (my === token) clear(out, empty('alert', 'Can’t read this log', e.message)); return; }
    if (my !== token) return;
    if (reset) clear(out);
    const f = files.find((x) => x.name === current);
    meta.textContent = `${q || level ? `${r.total.toLocaleString()} matching line${r.total === 1 ? '' : 's'}` : `${r.total.toLocaleString()} lines`}${f ? ` · ${bytes(f.size)}${f.gz ? ' compressed' : ''} · ${dateTime(f.mtime)}` : ''}`;
    if (!r.lines.length && reset) clear(out, empty(q ? 'search' : 'fileText', q ? 'No matches' : 'Empty file', q ? `Nothing in this file contains “${q}”.` : level ? 'No warnings or errors in this file. Nice.' : 'This log has no lines.'));
    const frag = document.createDocumentFragment();
    const ql = q.toLowerCase();
    for (const l of r.lines) {
      const ln = h(`div.ln.${l.level}${l.cont ? '.cont' : ''}`, h('span.n', String(l.n)), h('span.t', l.time || ''), h(`span.lv.${l.level}`, l.cont ? '' : l.level), h('span.th', l.thread || ''));
      const m = h('span.m');
      if (ql) { const lc = l.msg.toLowerCase(); let i = 0; let j; while ((j = lc.indexOf(ql, i)) >= 0) { if (j > i) m.append(l.msg.slice(i, j)); m.append(h('mark', l.msg.slice(j, j + q.length))); i = j + q.length; } if (i < l.msg.length) m.append(l.msg.slice(i)); }
      else m.textContent = l.msg;
      ln.append(m); frag.append(ln);
    }
    out.append(frag);
    offset = r.offset + r.lines.length;
    foot.classList.toggle('hidden', !r.more);
    moreBtn.lastChild.textContent = `Load more (${(r.total - offset).toLocaleString()} left)`;
  }
  load();
  return { reload: load };
}
