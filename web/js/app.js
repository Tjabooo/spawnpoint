// App shell: sidebar, top bar (status + power), banners, router, command palette, login.
import { api, srv, store } from './api.js';
const PROFILE_COLORS = { orange: '#ff8c1a', gold: '#f5a524', red: '#e5484d', green: '#7fbf5a', blue: '#6aa6d8', purple: '#b48ee0', pink: '#e58ac0', teal: '#4fb8a8' };
import { h, clear, icon, btn, iconBtn, menu, toast, confirm, modal, copy, duration, head, num, debounce } from './ui.js';

// Navigation. Each page lives in /pages/<id>.js and exports default { mount(el, ctx) → cleanup? }.
export const PAGES = [
  { group: 'Server' },
  { id: 'overview', label: 'Overview', icon: 'dashboard', keys: 'home dashboard status' },
  { id: 'profiles', label: 'Profiles', icon: 'layers', keys: 'switch worlds setups friends instances' },
  { id: 'console', label: 'Console', icon: 'terminal', keys: 'commands log rcon' },
  { id: 'players', label: 'Players', icon: 'users', keys: 'online kick tp gamemode inventory' },
  { id: 'chat', label: 'Chat', icon: 'chat', keys: 'messages say broadcast' },
  { group: 'World' },
  { id: 'world', label: 'World', icon: 'globe', keys: 'gamerules time weather seed border datapacks map' },
  { id: 'backups', label: 'Backups', icon: 'archive', keys: 'restore snapshot save' },
  { group: 'Content' },
  { id: 'mods', label: 'Mods', icon: 'package', keys: 'modrinth fabric install update' },
  { id: 'modpacks', label: 'Modpacks', icon: 'layers', keys: 'mrpack pack' },
  { id: 'versions', label: 'Versions', icon: 'tag', keys: 'update upgrade minecraft loader fabric' },
  { group: 'Configure' },
  { id: 'settings', label: 'Settings', icon: 'sliders', keys: 'server.properties motd icon memory java difficulty' },
  { id: 'access', label: 'Access', icon: 'shield', keys: 'whitelist allowlist ops operators bans' },
  { id: 'files', label: 'Files', icon: 'folder', keys: 'editor config browse' },
  { id: 'schedule', label: 'Schedule', icon: 'calendar', keys: 'tasks automation cron restart timer' },
  { group: 'Insights' },
  { id: 'performance', label: 'Performance', icon: 'activity', keys: 'tps mspt cpu ram lag graphs' },
  { id: 'activity', label: 'Activity', icon: 'history', keys: 'events joins deaths audit log history' },
  { id: 'network', label: 'Network', icon: 'wifi', keys: 'address dns tunnel ping reachability playit' },
];
const pageList = PAGES.filter((p) => p.id);

const state = { servers: [], sid: null, page: null, cleanup: null, offs: [], me: null };
const root = document.getElementById('app');

// ---------- boot ----------
async function boot() {
  state.me = await api.get('/api/me').catch(() => ({ authRequired: false, authed: true }));
  if (state.me.authRequired && !state.me.authed) return showLogin();
  state.servers = await api.get('/api/servers');
  window.addEventListener('popstate', route);
  window.addEventListener('spawnpoint:login', showLogin);
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href^="/"]');
    if (a && !a.target && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.button === 0) { e.preventDefault(); navigate(a.getAttribute('href')); }
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); palette(); }
    else if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName) && !document.activeElement?.isContentEditable) { e.preventDefault(); palette(); }
  });
  route();
}

export function navigate(path, { replace = false } = {}) {
  if (replace) history.replaceState(null, '', path); else history.pushState(null, '', path);
  route();
}

function parsePath() {
  const [sid, page, ...sub] = location.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  return { sid, page, sub };
}

// ---------- routing ----------
async function route() {
  let { sid, page, sub } = parsePath();
  if (!state.servers.find((s) => s.id === sid)) { sid = state.servers[0]?.id; page = 'overview'; sub = []; history.replaceState(null, '', `/${sid}/overview`); }
  if (!pageList.find((p) => p.id === page)) { page = 'overview'; history.replaceState(null, '', `/${sid}/overview`); }
  if (sid !== state.sid) { state.sid = sid; renderShell(); }
  if (page === state.page && state.subKey === sub.join('/') && state.query === location.search) return;
  const samePage = page === state.page;
  state.page = page; state.subKey = sub.join('/'); state.query = location.search;
  highlightNav();
  const info = pageList.find((p) => p.id === page);
  document.title = `${info.label} · ${state.servers.find((s) => s.id === sid)?.name || sid} · spawnpoint`;
  state.titleEl.replaceChildren(h('h1', info.label));
  // pages may handle sub-path changes themselves (ctx.onRoute); otherwise remount
  if (samePage && state.onRoute) { state.onRoute(sub, new URLSearchParams(location.search)); return; }
  await mountPage(info, sub);
}

async function mountPage(info, sub) {
  try { state.cleanup?.(); } catch (e) { console.error(e); }
  state.offs.forEach((f) => f()); state.offs = []; state.cleanup = null; state.onRoute = null;
  const el = h('div.page');
  clear(state.contentEl, el);
  state.contentEl.scrollTop = 0;
  const sid = state.sid; const s = store(sid);
  const ctx = {
    sid, api: srv(sid), store: s, sub, query: new URLSearchParams(location.search),
    get status() { return s.status; },
    navigate: (p, o) => navigate(p.startsWith('/') ? p : `/${sid}/${p}`, o),
    // Subscribe to live events; unsubscribed automatically when the page unmounts.
    on: (type, fn) => { const off = s.on(type, fn); state.offs.push(off); return off; },
    // Let the page handle /sid/page/<sub> changes without a remount.
    onRoute: (fn) => { state.onRoute = fn; },
    setTitle: (...nodes) => state.titleEl.replaceChildren(...nodes),
    servers: state.servers,
  };
  try {
    const mod = await import(`/pages/${info.id}.js`);
    if (state.page !== info.id) return; // navigated away while loading
    const r = await mod.default.mount(el, ctx);
    if (typeof r === 'function') state.cleanup = r;
  } catch (e) {
    console.error(e);
    clear(el, h('div.empty', icon('alert'), h('h3', `${info.label} failed to load`), h('p.mono.small', e.message)));
  }
}

// ---------- shell ----------
function renderShell() {
  state.offs.forEach((f) => f()); state.offs = [];
  state.shellOffs?.forEach((f) => f());
  const s = store(state.sid);
  const server = state.servers.find((x) => x.id === state.sid);
  state.navEl = h('nav.nav', PAGES.map((p) => p.group ? null : null));
  // grouped nav
  let groupEl = null; const groups = [];
  for (const p of PAGES) {
    if (p.group) { groupEl = h('div.nav-group', h('div.label', p.group)); groups.push(groupEl); continue; }
    groupEl.append(h('a', { href: `/${state.sid}/${p.id}`, dataset: { page: p.id }, onclick: () => root.querySelector('.app')?.classList.remove('nav-open') }, icon(p.icon), h('span', p.label), h('span.badge.hidden')));
  }
  clear(state.navEl, groups);

  state.switchEl = h('button.server-switch', { type: 'button', onclick: (e) => switchServer(e.currentTarget) });
  state.titleEl = h('div.title');
  state.statusEl = h('div.row');
  state.bannerEl = h('div');
  state.contentEl = h('main.content');
  const sidebar = h('aside.sidebar',
    h('a.brand', { href: `/${state.sid}/overview`, style: { textDecoration: 'none' } }, logo(), h('div.brand-name', 'spawn', h('span', 'point'))),
    state.switchEl, state.navEl,
    h('div.sidebar-foot', h('span.dot', { id: 'conn-dot' }), h('span', { id: 'conn-text' }, 'Connecting…'), h('span.grow'),
      h('kbd', { 'data-tip': 'Command palette' }, 'Ctrl K')));
  const topbar = h('header.topbar',
    btn('', { icon: 'menu', kind: 'ghost menu-btn', title: 'Menu', onclick: () => root.querySelector('.app').classList.toggle('nav-open') }),
    state.titleEl, h('div.spacer'),
    Object.assign(btn('Search', { icon: 'search', kind: 'ghost', onclick: palette, title: 'Search pages, players and actions (Ctrl K)' }), { className: 'btn ghost search-btn' }),
    state.statusEl);
  clear(root, h('div.app', sidebar, h('div.main', topbar, state.bannerEl, state.contentEl)));
  state.page = null;

  let profileId = (s.status || server)?.profile?.id ?? null;
  const update = (st) => {
    if (!st) return;
    renderSwitch(st); renderStatus(st); renderBanners(st);
    // another profile went live (from this tab, another tab or a scheduled switch): every page's data is now stale
    const pid = st.profile?.id ?? null;
    if (pid !== profileId) {
      const was = profileId; profileId = pid;
      if (was && pid && state.page && state.page !== 'profiles') {
        const info = pageList.find((p) => p.id === state.page);
        if (info) { toast(`Now showing ${st.profile.name}`, { sub: 'The server switched profiles' }); mountPage(info, parsePath().sub); }
      }
    }
  };
  update(s.status || server);
  state.shellOffs = [s.on('status', update), s.on('connection', (ok) => {
    document.getElementById('conn-dot').className = `dot ${ok ? 'green' : 'red'}`;
    document.getElementById('conn-text').textContent = ok ? 'Live' : 'Reconnecting…';
  })];
}

function logo() {
  const el = h('div.brand-mark');
  el.innerHTML = `<svg viewBox="0 0 32 32" fill="none"><defs><linearGradient id="spg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff4d1f"/><stop offset="1" stop-color="#f5a524"/></linearGradient></defs>
  <path d="M16 2l12 7v14l-12 7-12-7V9z" fill="#221913" stroke="url(#spg)" stroke-width="2" stroke-linejoin="round"/>
  <path d="M4 9l12 7 12-7M16 16v14" stroke="url(#spg)" stroke-width="2" stroke-linejoin="round" opacity=".55"/>
  <circle cx="16" cy="9.5" r="2.6" fill="#ff8c1a"/></svg>`;
  return el;
}

function highlightNav() {
  for (const a of state.navEl.querySelectorAll('a')) a.classList.toggle('active', a.dataset.page === state.page);
}

function stateInfo(st) {
  const sv = st.service?.state;
  if (st.busy) return { dot: 'orange pulse', label: st.busy };
  if (sv === 'unreachable') return { dot: 'red', label: 'Host unreachable' };
  if (sv === 'activating' || (sv === 'active' && !st.online)) return { dot: 'gold pulse', label: 'Starting' };
  if (sv === 'deactivating') return { dot: 'gold pulse', label: 'Stopping' };
  if (sv === 'active' && st.paused) return { dot: 'green', label: 'Online · idle' };
  if (sv === 'active') return { dot: 'green', label: 'Online' };
  if (sv === 'failed') return { dot: 'red', label: 'Crashed' };
  if (sv === 'unknown') return { dot: '', label: 'Checking…' };
  return { dot: 'red', label: 'Offline' };
}

function renderSwitch(st) {
  const i = stateInfo(st);
  clear(state.switchEl, h(`span.dot${i.dot ? '.' + i.dot.split(' ').join('.') : ''}`),
    h('div.meta', h('div.name.ellipsis', st.name),
      st.profile ? h('div.profile.ellipsis', h('i', { style: { background: PROFILE_COLORS[st.profile.color] || 'var(--orange)' } }), st.profile.name)
        : h('div.addr.ellipsis', st.address || st.hostLabel || '')),
    state.servers.length > 1 || st.profile ? icon('chevronDown') : null);
}

function renderStatus(st) {
  const i = stateInfo(st);
  const sv = st.service?.state;
  const running = sv === 'active' || sv === 'activating';
  const pill = h('div.status-pill', h(`span.dot${i.dot ? '.' + i.dot.split(' ').join('.') : ''}`), h('b', i.label));
  if (sv === 'active' && st.online) {
    pill.append(h('span.sep'), h('span', icon('users', ''), ' '), h('span.num', `${st.players?.length ?? 0}/${st.maxPlayers ?? '?'}`));
    if (st.tps != null) pill.append(h('span.sep.opt'), h('span.num.opt', { 'data-tip': st.mspt != null ? `${num(st.mspt, 1)} ms per tick` : null }, `${num(st.tps, 1)} TPS`));
  }
  if (st.pendingRestart) pill.append(h('span.sep'), h('span.warn', { 'data-tip': 'Restart scheduled' }, st.pendingRestart.mode === 'empty' ? 'Restart when empty' : `Restart ${duration(st.pendingRestart.at - Date.now(), { short: true })}`));
  pill.querySelectorAll('svg').forEach((s) => { s.style.width = '14px'; s.style.height = '14px'; s.style.verticalAlign = '-2px'; });
  const power = srv(state.sid);
  const act = (a, msg) => async () => { await power.power(a); toast(msg); };
  const controls = running
    ? [btn('Restart', { icon: 'restart', onclick: () => restartFlow(st), title: 'Restart the server' }),
      iconBtn('moreV', 'More power options', (e) => menu(e.currentTarget, [
        { label: 'Stop server', icon: 'stop', onclick: async () => { if (await confirm({ title: 'Stop the server?', message: st.players?.length ? `${st.players.length} player(s) online will be disconnected.` : 'Nobody is online.', confirm: 'Stop', danger: true })) await act('stop', 'Stopping…')(); } },
        { label: 'Restart when empty', icon: 'hourglass', onclick: () => power.post('/power/schedule', { mode: 'empty' }).then(() => toast('Restarts when the last player leaves')) },
        { label: 'Restart with countdown', icon: 'clock', onclick: () => power.post('/power/schedule', { mode: 'countdown', seconds: 60 }).then(() => toast('Restarting in 60 s; players are warned')) },
        st.pendingRestart ? { label: 'Cancel scheduled restart', icon: 'x', onclick: () => power.post('/power/schedule', { mode: 'cancel' }).then(() => toast('Scheduled restart cancelled')) } : null,
        '-',
        { label: 'Force kill', icon: 'zap', danger: true, onclick: async () => { if (await confirm({ title: 'Force kill the server?', message: 'The world is not saved first. Only use this when the server is frozen.', confirm: 'Kill', danger: true })) await act('kill', 'Killed')(); } },
      ]), { kind: '', size: '' })]
    : [btn('Start', { icon: 'play', kind: 'primary', onclick: act('start', 'Starting…'), disabled: sv === 'unreachable' || !!st.busy })];
  clear(state.statusEl, pill, ...controls);
}

async function restartFlow(st) {
  const p = srv(state.sid);
  if (!st.players?.length) { await p.power('restart'); toast('Restarting…'); return; }
  const m = modal({
    title: 'Restart the server', icon: 'restart',
    body: h('div', h('p', `${st.players.length} player${st.players.length === 1 ? ' is' : 's are'} online: `, h('span.heads', { style: { display: 'inline-flex', verticalAlign: 'middle' } }, st.players.slice(0, 8).map((pl) => head(pl.name, 'sm')))),
      h('div.col',
        choice('hourglass', 'When everyone has left', 'Waits until the server is empty, then restarts. Nobody is interrupted.', () => p.post('/power/schedule', { mode: 'empty' }).then(() => { m.close(); toast('Restarts when the last player leaves'); })),
        choice('clock', 'In 60 seconds, with warnings', 'Counts down in chat (60, 30, 10, 5…1) so players can get somewhere safe.', () => p.post('/power/schedule', { mode: 'countdown', seconds: 60 }).then(() => { m.close(); toast('Restarting in 60 s'); })),
        choice('zap', 'Right now', 'Saves and restarts immediately.', () => p.power('restart').then(() => { m.close(); toast('Restarting…'); })))),
  });
}
const choice = (ic, title, text, onclick) => h('button.inset', { type: 'button', style: { textAlign: 'left', cursor: 'pointer', color: 'inherit', font: 'inherit', display: 'flex', gap: '12px', alignItems: 'flex-start' }, onclick: async (e) => { e.currentTarget.disabled = true; try { await onclick(); } catch (err) { toast.error(err.message); e.currentTarget.disabled = false; } } },
  icon(ic), h('div', h('div.strong', title), h('div.small.muted', text)));

function renderBanners(st) {
  const items = [];
  const sv = st.service?.state;
  if (sv === 'unreachable' || st.error) items.push(h('div.banner.red', icon('alert'), h('div.grow', st.error || `Can't reach ${st.hostLabel}`)));
  if (st.busy) items.push(h('div.banner.blue', h('span.spinner'), h('div.grow', st.busy, '…')));
  if (st.restartRequired?.length && sv === 'active') {
    items.push(h('div.banner.gold', icon('restart'), h('div.grow', h('b', 'Restart to apply: '), st.restartRequired.join(' · ')),
      st.pendingRestart
        ? btn('Cancel scheduled restart', { size: 'sm', icon: 'x', kind: 'ghost', onclick: () => srv(state.sid).post('/power/schedule', { mode: 'cancel' }).then(() => toast('Scheduled restart cancelled')) })
        : btn('Restart when empty', { size: 'sm', icon: 'hourglass', onclick: () => srv(state.sid).post('/power/schedule', { mode: 'empty' }).then(() => toast('Restarts when the last player leaves')) }),
      btn('Restart now', { size: 'sm', kind: 'primary', icon: 'restart', onclick: () => restartFlow(st) })));
  }
  clear(state.bannerEl, items);
}

async function switchServer(anchor) {
  const st = store(state.sid).status || {};
  const items = [];
  if (state.servers.length > 1) items.push({ label: 'Servers', group: true }, ...state.servers.map((s) => ({ label: s.name, icon: 'server', hint: s.id === state.sid ? 'current' : '', onclick: () => navigate(`/${s.id}/${state.page || 'overview'}`) })));
  if (st.profile) {
    const pf = await srv(state.sid).get('/profiles').catch(() => null);
    if (pf?.enabled) {
      if (items.length) items.push('-');
      items.push({ label: 'Profiles', group: true }, ...pf.profiles.map((p) => ({ label: p.name, icon: p.active ? 'check' : 'layers', hint: p.active ? 'live' : 'switch', onclick: () => navigate(p.active ? `/${state.sid}/profiles` : `/${state.sid}/profiles?switch=${encodeURIComponent(p.id)}`) })),
        { label: 'Manage profiles…', icon: 'settings', onclick: () => navigate(`/${state.sid}/profiles`) });
    }
  }
  if (!items.length) { navigate(`/${state.sid}/overview`); return; }
  menu(anchor, items);
}

// ---------- command palette ----------
function palette() {
  if (document.querySelector('.palette')) return;
  const sid = state.sid; const st = store(sid).status || {};
  const p = srv(sid);
  const input = h('input.input', { placeholder: 'Jump to a page, find a player, or type /command', autocomplete: 'off', spellcheck: false });
  const results = h('div.results');
  const ov = h('div.overlay', h('div.palette', h('div.input-wrap', icon('search'), input), results,
    h('div.foot', h('span', h('kbd', '↑↓'), ' navigate'), h('span', h('kbd', 'Enter'), ' open'), h('span', h('kbd', '/'), ' run a console command'), h('span', h('kbd', 'Esc'), ' close'))));
  const close = () => ov.remove();
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
  let items = []; let active = 0;
  const sv = st.service?.state; const up = sv === 'active' || sv === 'activating';
  const actions = [
    up ? null : { label: 'Start server', icon: 'play', run: () => p.power('start').then(() => toast('Starting…')) },
    up ? { label: 'Restart server', icon: 'restart', run: () => restartFlow(store(sid).status || st) } : null,
    up ? { label: 'Restart when empty', icon: 'hourglass', run: () => p.post('/power/schedule', { mode: 'empty' }).then(() => toast('Restarts when the last player leaves')) } : null,
    { label: 'Save the world now', icon: 'save', run: () => p.command('save-all').then(() => toast.ok('World saved')) },
    { label: 'Back up now', icon: 'archive', run: () => navigate(`/${sid}/backups?new=1`) },
    { label: 'Install a mod', icon: 'package', run: () => navigate(`/${sid}/mods/browse`) },
    { label: 'Whitelist a player', icon: 'userPlus', run: () => navigate(`/${sid}/access?add=1`) },
    { label: 'Broadcast a message', icon: 'send', run: () => navigate(`/${sid}/chat`) },
    { label: 'Copy server address', icon: 'copy', run: () => copy(st.address || '', 'Address copied') },
  ];
  const render = () => {
    const qv = input.value.trim(); const ql = qv.toLowerCase();
    items = [];
    if (qv.startsWith('/')) items.push({ group: 'Console', label: `Run ${qv}`, icon: 'terminal', hint: 'Enter', run: async () => { const r = await p.command(qv.slice(1)); toast.ok(qv, { sub: r.reply || 'sent' }); } });
    const match = (s) => !ql || s.toLowerCase().includes(ql);
    for (const pg of pageList) if (match(`${pg.label} ${pg.keys}`)) items.push({ group: 'Pages', label: pg.label, icon: pg.icon, run: () => navigate(`/${sid}/${pg.id}`) });
    for (const pl of (store(sid).status?.players || [])) if (match(pl.name)) items.push({ group: 'Online players', label: pl.name, head: pl.name, run: () => navigate(`/${sid}/players?p=${encodeURIComponent(pl.name)}`) });
    for (const a of actions) if (a && match(a.label)) items.push({ group: 'Actions', ...a });
    if (ql && !qv.startsWith('/') && /^[A-Za-z0-9_]{3,16}$/.test(qv)) items.push({ group: 'Players', label: `Look up player “${qv}”`, icon: 'user', run: () => navigate(`/${sid}/players?p=${encodeURIComponent(qv)}`) });
    active = Math.min(active, Math.max(0, items.length - 1));
    let last = null;
    clear(results, items.length ? items.map((it, i) => {
      const out = [];
      if (it.group !== last) { out.push(h('div.group', it.group)); last = it.group; }
      out.push(h(`div.item${i === active ? '.active' : ''}`, { onmouseenter: () => { active = i; render(); }, onclick: () => go(i) }, it.head ? head(it.head, 'sm') : icon(it.icon), h('span', it.label), it.hint ? h('span.hint', it.hint) : null));
      return out;
    }) : h('div.empty', { style: { padding: '24px' } }, h('p', 'Nothing matches. Start with / to run a console command.')));
    results.querySelector('.item.active')?.scrollIntoView({ block: 'nearest' });
  };
  const go = async (i) => { const it = items[i]; if (!it) return; close(); try { await it.run(); } catch (e) { toast.error(e.message); } };
  input.addEventListener('input', () => { active = 0; render(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); active = (active + 1) % Math.max(1, items.length); render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = (active - 1 + items.length) % Math.max(1, items.length); render(); }
    else if (e.key === 'Enter') { e.preventDefault(); go(active); }
    else if (e.key === 'Escape') close();
  });
  document.body.append(ov); render(); input.focus();
}

// ---------- login ----------
function showLogin() {
  const input = h('input.input', { type: 'password', placeholder: 'Password', autofocus: true });
  const err = h('div.small.bad');
  const submit = async (e) => {
    e?.preventDefault();
    try { await api.post('/api/login', { password: input.value }); location.reload(); } catch (x) { err.textContent = x.message; }
  };
  clear(root, h('div.login', h('form.card', { onsubmit: submit },
    h('div.row', { style: { marginBottom: '18px' } }, logo(), h('div.brand-name', 'spawn', h('span', 'point'))),
    h('div.col', input, err, btn('Sign in', { kind: 'primary', type: 'submit' })))));
  input.focus();
}

boot();
