// Players: who's online right now (live cards), everyone who ever joined (searchable table), and a player drawer
// with overview, inventory, stats, history and owner actions. /:sid/players?p=<name> opens that player's drawer.
import { h, clear, icon, btn, iconBtn, tabs, toast, confirm, modal, drawer, menu, empty, skeleton, callout, badge, field, copy, head, duration, ago, dateTime, num, plural, seg, debounce, $$ } from '/js/ui.js';
import {
  usePeopleCss, loadLang, itemIcon, effectIcon, itemName, effectName, enchName, entityName, advTitle, advDesc, roman, dimInfo, dimBadge, coordsText,
  GAMEMODE, modeBadge, hearts, food, xpBar, eventText, kindIcon, hhmm, texSrc, L,
} from '/js/people.js';

const SORTS = [{ value: 'seen', label: 'Last seen' }, { value: 'playtime', label: 'Playtime' }, { value: 'name', label: 'Name' }, { value: 'first', label: 'First joined' }];
const FILTERS = [{ id: 'all', label: 'Everyone' }, { id: 'online', label: 'Online', icon: 'activity' }, { id: 'whitelisted', label: 'Whitelisted', icon: 'shieldCheck' }, { id: 'op', label: 'Operators', icon: 'crown' }, { id: 'banned', label: 'Banned', icon: 'ban' }];

export default {
  async mount(el, ctx) {
    usePeopleCss(); loadLang();
    el.classList.add('pp', 'pg-players');
    const st = { players: null, live: null, q: '', filter: 'all', sort: 'seen', dir: -1, drawer: null, timer: null, liveBusy: false, gone: false };

    const summary = h('p.muted');
    const headEl = h('div.page-head', h('div.grow', summary),
      btn('Whitelist a player', { icon: 'userPlus', onclick: () => ctx.navigate('access?add=1') }),
      iconBtn('refresh', 'Refresh', () => Promise.all([loadList(true), loadLive()]), { kind: '', size: '' }));
    const onlineGrid = h('div.online-grid');
    const onlineHead = h('div.section-head', h('h2', 'Online now'), h('span.badge.green', '0'));
    const tableWrap = h('div');
    const search = h('input.input', { placeholder: 'Search players', type: 'search', autocomplete: 'off', spellcheck: false, oninput: debounce(() => { st.q = search.value.trim().toLowerCase(); renderTable(); }, 120) });
    const chips = h('div.row.wrap.chips');
    const sortSel = h('select.input.sm', { onchange: () => { st.sort = sortSel.value; st.dir = st.sort === 'name' ? 1 : -1; renderTable(); }, 'aria-label': 'Sort players' }, SORTS.map((s) => h('option', { value: s.value }, s.label)));
    el.append(headEl,
      onlineHead, onlineGrid,
      h('div.card.all-players',
        h('div.card-head', icon('users'), h('div', h('h2', 'All players'), h('div.sub', 'Everyone who has joined, been whitelisted, opped or banned')),
          h('div.actions', h('div.input-wrap.search', icon('search'), search))),
        h('div.toolbar', chips, h('span.grow'), h('label.small.muted', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, 'Sort', sortSel)),
        tableWrap));

    // ---------- online cards (live) ----------
    async function loadLive() {
      if (st.liveBusy || st.gone) return;
      st.liveBusy = true;
      try { st.live = await ctx.api.get('/players/online'); } catch { st.live = st.live || { players: [] }; } finally { st.liveBusy = false; }
      renderOnline();
    }
    function renderOnline() {
      const s = ctx.status || {};
      const list = st.live?.players || [];
      const names = (s.players || []).map((p) => p.name);
      onlineHead.querySelector('.badge').textContent = String(names.length);
      if (s.service?.state !== 'active') return clear(onlineGrid, h('div.card.empty-card', empty('power', 'The server is offline', 'Start it from the top bar to see who joins.')));
      if (!names.length) return clear(onlineGrid, h('div.card.empty-card', empty('users', 'Nobody is online', 'Players show up here the moment they join, with their health, location and what they are holding.')));
      // keep existing card nodes (no flicker); add/remove as people come and go
      const existing = new Map($$('.pcard', onlineGrid).map((c) => [c.dataset.name, c]));
      onlineGrid.querySelector('.empty-card')?.remove();
      for (const name of names) {
        const p = list.find((x) => x.name === name) || { name };
        const card = playerCard(p);
        if (existing.has(name)) { existing.get(name).replaceWith(card); existing.delete(name); } else onlineGrid.append(card);
      }
      for (const c of existing.values()) c.remove();
      // order like the server list
      for (const name of names) { const c = onlineGrid.querySelector(`.pcard[data-name="${CSS.escape(name)}"]`); if (c) onlineGrid.append(c); }
    }
    function playerCard(p) {
      const hasData = p.health != null;
      const open = () => openPlayer(p.name);
      return h('div.card.pcard', { dataset: { name: p.name }, tabIndex: 0, role: 'button', 'aria-label': `Open ${p.name}`, onclick: (e) => { if (!e.target.closest('button')) open(); }, onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) open(); } },
        h('div.pc-top', head(p.name, 'lg'),
          h('div.grow',
            h('div.row', h('b.pc-name.ellipsis', p.name), hasData ? modeBadge(p.gamemode) : null),
            h('div.small.muted.ellipsis', p.since ? `online ${duration(Date.now() - p.since, { short: true })}` : 'online', hasData ? [' · ', h('span', { class: `k-${dimInfo(p.dim).color}` }, dimInfo(p.dim).label)] : null)),
          iconBtn('moreV', 'Actions', (e) => { e.stopPropagation(); quickMenu(e.currentTarget, p.name); })),
        hasData ? h('div.pc-vitals',
          h('div.row.between', hearts(p.health, p.maxHealth, p.absorption), p.gamemode === 'survival' || p.gamemode === 'adventure' ? food(p.food, p.saturation) : null),
          xpBar(p.xpLevel, p.xpProgress)) : h('div.small.dim.pc-vitals', ctx.status?.channels?.rcon === false ? 'Turn on RCON to see health and location live.' : 'Loading…'),
        hasData ? h('div.pc-foot',
          h('span.row.small.muted', { style: { gap: '6px' } }, icon('mapPin'), h('span.mono', coordsText(p.pos))),
          h('span.grow'),
          p.flying ? badge('flying', 'blue') : null, p.sleeping ? badge('asleep', 'blue') : null, p.vehicle ? badge(`riding ${entityName(p.vehicle)}`, 'blue') : null,
          p.held ? h('span.held', { 'data-tip': `Holding ${itemName(p.held.id)}` }, itemIcon(p.held.id)) : null) : null);
    }
    function quickMenu(anchor, name) {
      menu(anchor, [
        { label: 'Open player', icon: 'user', onclick: () => openPlayer(name) },
        { label: 'Send a message', icon: 'whisper', onclick: () => openPlayer(name, 'actions') },
        { label: 'Teleport to world spawn', icon: 'home', onclick: () => act(name, { action: 'tp', spawn: true }) },
        { label: 'Heal and feed', icon: 'heart', onclick: () => act(name, { action: 'heal' }) },
        '-',
        { label: 'Kick…', icon: 'userX', danger: true, onclick: () => kickFlow(name) },
        { label: 'Ban…', icon: 'ban', danger: true, onclick: () => banFlow(name) },
      ]);
    }

    // ---------- all players table ----------
    async function loadList(fresh) {
      try { const r = await ctx.api.get(`/players${fresh ? '?fresh=1' : ''}`); st.players = r.players; }
      catch (e) { if (!st.players) clear(tableWrap, h('div.card-pad', callout('danger', 'alert', "Couldn't load players", e.message))); return; }
      renderTable(); renderSummary();
    }
    function renderSummary() {
      const s = ctx.status || {}; const all = st.players || [];
      summary.textContent = `${s.players?.length ?? 0} of ${s.maxPlayers ?? '?'} online · ${plural(all.filter((p) => p.name).length, 'known player')}`;
      const counts = { all: all.length, online: all.filter((p) => p.online).length, whitelisted: all.filter((p) => p.whitelisted).length, op: all.filter((p) => p.op).length, banned: all.filter((p) => p.banned).length };
      clear(chips, FILTERS.map((f) => h(`button.chip${st.filter === f.id ? '.on' : ''}`, { type: 'button', onclick: () => { st.filter = f.id; renderSummary(); renderTable(); } }, f.icon ? icon(f.icon) : null, f.label, h('span.count', String(counts[f.id])))));
    }
    function renderTable() {
      if (!st.players) return clear(tableWrap, h('div.card-pad', skeleton(6, 18)));
      let list = st.players.filter((p) => p.name || p.uuid);
      if (st.filter === 'online') list = list.filter((p) => p.online);
      else if (st.filter === 'whitelisted') list = list.filter((p) => p.whitelisted);
      else if (st.filter === 'op') list = list.filter((p) => p.op);
      else if (st.filter === 'banned') list = list.filter((p) => p.banned);
      if (st.q) list = list.filter((p) => (p.name || '').toLowerCase().includes(st.q) || (p.uuid || '').startsWith(st.q));
      const key = { seen: (p) => (p.online ? Infinity : p.lastSeen || 0), playtime: (p) => p.playtimeMs || 0, name: (p) => (p.name || '~').toLowerCase(), first: (p) => p.firstSeen || 0 }[st.sort];
      list.sort((a, b) => { const x = key(a), y = key(b); return (x < y ? -1 : x > y ? 1 : 0) * st.dir; });
      if (!list.length) return clear(tableWrap, empty('search', st.q || st.filter !== 'all' ? 'No players match' : 'No players yet', st.q || st.filter !== 'all' ? 'Try another name or filter.' : 'Once someone joins (or you whitelist someone) they show up here.'));
      const th = (label, sort) => h('th', sort ? h('button.th-sort', { type: 'button', onclick: () => { if (st.sort === sort) st.dir *= -1; else { st.sort = sort; st.dir = sort === 'name' ? 1 : -1; } sortSel.value = st.sort; renderTable(); } }, label, st.sort === sort ? icon(st.dir > 0 ? 'chevronUp' : 'chevronDown') : null) : label);
      clear(tableWrap, h('div.table-scroll', h('table.table.clickable.players-table',
        h('thead', h('tr', th('Player', 'name'), th('Last seen', 'seen'), th('First joined', 'first'), th('Playtime', 'playtime'), h('th.c-deaths', 'Deaths'), h('th', 'Access'))),
        h('tbody', list.slice(0, 500).map((p) => h('tr', { tabIndex: 0, onclick: () => openPlayer(p.name || p.uuid), onkeydown: (e) => e.key === 'Enter' && openPlayer(p.name || p.uuid) },
          h('td', h('div.row', head(p.name || p.uuid, ''), h('div.col', { style: { gap: 0 } }, h('b.strong', p.name || 'Unknown player'), !p.name ? h('span.tiny.dim.mono', p.uuid.slice(0, 13) + '…') : null))),
          h('td', p.online ? h('span.row.ok', { style: { gap: '6px' } }, h('span.dot.green'), 'Online') : h('span', { 'data-tip': p.lastSeen ? dateTime(p.lastSeen) : null }, p.lastSeen ? ago(p.lastSeen) : h('span.dim', 'never'))),
          h('td.muted', { 'data-tip': p.firstSeen ? dateTime(p.firstSeen) : null }, p.firstSeen ? new Date(p.firstSeen).toLocaleDateString(undefined, { dateStyle: 'medium' }) : h('span.dim', '–')),
          h('td.num', p.playtimeMs ? duration(p.playtimeMs, { short: true }) : h('span.dim', '–')),
          h('td.num.c-deaths', p.deaths ?? h('span.dim', '–')),
          h('td', h('div.row.wrap', { style: { gap: '5px' } },
            p.op ? badge(`Op ${p.op}`, 'purple', 'crown') : null, p.whitelisted ? badge('Whitelisted', 'blue', 'shieldCheck') : null,
            p.banned ? h('span.badge.red', { 'data-tip': p.banned.reason || 'Banned' }, icon('ban'), 'Banned') : null))))))),
        list.length > 500 ? h('div.card-pad.small.dim', `Showing 500 of ${list.length}. Search to narrow it down.`) : null);
    }

    // ---------- actions ----------
    async function act(name, body, { quiet } = {}) {
      const r = await ctx.api.post(`/players/${encodeURIComponent(name)}/action`, body);
      if (!quiet) toast.ok(r.message || 'Done', r.reply && r.reply !== r.message ? { sub: r.reply } : undefined);
      setTimeout(() => { loadLive(); loadList(true); st.drawer?.refresh(); }, 400);
      return r;
    }
    async function kickFlow(name) {
      const reason = await reasonPrompt(`Kick ${name}?`, 'They can rejoin straight away (unless the whitelist or a ban stops them).', 'Kick', 'Kicked by an operator');
      if (reason === null) return;
      await act(name, { action: 'kick', reason });
    }
    async function banFlow(name) {
      let reason = ''; let expires = '';
      const ok = await new Promise((resolve) => {
        const input = h('input.input', { placeholder: 'Reason (shown to them)', maxLength: 256 });
        const dur = seg([{ value: '', label: 'Forever' }, { value: '1h', label: '1 hour' }, { value: '1d', label: '1 day' }, { value: '7d', label: '7 days' }, { value: '30d', label: '30 days' }], '', (v) => { expires = v; });
        {
          const m = modal({
            title: `Ban ${name}?`, icon: 'ban',
            body: h('div.col', h('p', 'They are disconnected now and can\'t join again until the ban ends or you unban them.'), field('Reason', input), field('Length', dur, 'Timed bans need the management API while the server runs.')),
            foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close(false) }), btn('Ban', { kind: 'danger solid', icon: 'ban', onclick: () => { reason = input.value; close(true); } })],
          });
          m.done.then((v) => resolve(v === true));
        }
      });
      if (!ok) return;
      await act(name, { action: 'ban', reason, expires: expires || null });
    }
    function reasonPrompt(title, text, label, placeholder) {
      return new Promise((resolve) => {
        const input = h('input.input', { placeholder, maxLength: 256 });
        const m = modal({
          title, icon: 'userX', body: h('div.col', h('p', text), field('Reason (optional, shown to them)', input)),
          foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close(null) }), btn(label, { kind: 'danger solid', onclick: () => close(input.value) })],
        });
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') m.close(input.value); });
        m.done.then((v) => resolve(typeof v === 'string' ? v : null));
      });
    }

    // ---------- player drawer ----------
    function openPlayer(name, tab) { ctx.navigate(`players?p=${encodeURIComponent(name)}${tab ? `&tab=${tab}` : ''}`); }
    ctx.onRoute((sub, query) => syncDrawer(query));
    function syncDrawer(query) {
      const p = query.get('p');
      if (!p) { st.drawer?.close(true); return; }
      if (st.drawer?.name.toLowerCase() === p.toLowerCase()) { if (query.get('tab')) st.drawer.show(query.get('tab')); return; }
      st.drawer?.close(true);
      st.drawer = playerDrawer(p, query.get('tab'));
    }

    function playerDrawer(name, firstTab) {
      const d = { name, detail: null, tab: firstTab || 'overview', closed: false };
      const headBox = h('div.pd-head.grow');
      const body = h('div');
      const dr = drawer({ head: headBox, body, wide: true, onClose: () => { d.closed = true; clearInterval(d.timer); if (st.drawer === d) st.drawer = null; if (!st.gone && new URLSearchParams(location.search).get('p')) ctx.navigate('players', { replace: true }); } });
      dr.el.classList.add('pp', 'pdrawer');
      d.close = (silent) => { if (!d.closed) { d.closed = true; if (silent) { clearInterval(d.timer); if (st.drawer === d) st.drawer = null; dr.el.remove(); document.querySelector('.drawer-overlay')?.remove(); } else dr.close(); } };
      clear(headBox, h('div.row', head(name, 'lg'), h('div.grow', h('h2', name), h('div.small.dim', 'Loading…'))));
      clear(body, skeleton(8, 16));
      let tabsEl = null; let lastJson = '';
      const TABS = [
        { id: 'overview', label: 'Overview', icon: 'user', render: (b) => renderOverview(b, d) },
        { id: 'inventory', label: 'Inventory', icon: 'backpack', render: (b) => renderInventory(b, d) },
        { id: 'stats', label: 'Stats', icon: 'bars', render: (b) => renderStats(b, d) },
        { id: 'history', label: 'History', icon: 'history', render: (b) => renderHistory(b, d) },
        { id: 'actions', label: 'Actions', icon: 'wand', render: (b) => renderActions(b, d) },
      ];
      d.show = (id) => tabsEl?.show(id);
      d.refresh = async () => {
        try {
          const det = await ctx.api.get(`/players/${encodeURIComponent(name)}`);
          if (d.closed) return;
          d.detail = det;
          renderHead();
          const json = JSON.stringify([det.data, det.profile.online, det.profile.op, det.profile.whitelisted, !!det.profile.banned]);
          if (!tabsEl) { tabsEl = tabs(TABS, { active: d.tab, onchange: (id) => { d.tab = id; } }); clear(body, tabsEl); }
          else if (json !== lastJson && d.tab !== 'actions' && d.tab !== 'history') { const sc = dr.body.scrollTop; tabsEl.show(d.tab); dr.body.scrollTop = sc; }
          lastJson = json;
        } catch (e) {
          if (d.closed) return;
          clear(headBox, h('div.row', head(name, 'lg'), h('div.grow', h('h2', name))));
          clear(body, empty('userX', e.status === 404 ? 'Never seen here' : "Couldn't load this player", e.message));
        }
      };
      function renderHead() {
        const p = d.detail.profile;
        clear(headBox, h('div.row.pd-id', head(p.name || name, 'xl'),
          h('div.grow',
            h('div.row.wrap', { style: { gap: '8px' } }, h('h2', p.name || name),
              p.online ? h('span.badge.green', h('span.dot.green'), 'Online') : h('span.badge', p.lastSeen ? `Seen ${ago(p.lastSeen)}` : 'Never joined'),
              p.op ? badge(`Operator · level ${p.op}`, 'purple', 'crown') : null, p.whitelisted ? badge('Whitelisted', 'blue', 'shieldCheck') : null,
              p.banned ? badge('Banned', 'red', 'ban') : null),
            p.uuid ? h('button.uuid.mono.tiny', { type: 'button', 'data-tip': 'Copy UUID', onclick: () => copy(p.uuid, 'UUID copied') }, p.uuid, icon('copy')) : null)));
      }
      d.refresh();
      d.timer = setInterval(() => { if (d.detail?.profile?.online && !document.hidden) d.refresh(); }, 5000);
      st.drawer = d;
      return d;
    }

    // ----- Overview -----
    function renderOverview(b, d) {
      const { profile: p, data, source, stats, advancements } = d.detail;
      const out = [];
      if (!data) out.push(callout('info', 'info', p.unknown ? `${p.name} has never joined` : 'No saved player data yet', p.unknown ? 'You can still whitelist, op or ban them from the Actions tab.' : 'The game writes player data when they log out or the world saves.'));
      else {
        if (source === 'file') out.push(h('div.small.dim.src-note', icon('save'), `Saved data from the world files${p.lastSeen ? ` (as of ${ago(p.lastSeen)})` : ''}. Live data appears while they are online.`));
        out.push(h('div.vitals',
          vital('Health', h('div.col', { style: { gap: '4px' } }, hearts(data.health ?? 0, data.maxHealth, data.absorption), h('span.small.muted', `${num(data.health, 1)} / ${num(data.maxHealth)}`))),
          vital('Food', h('div.col', { style: { gap: '4px' } }, food(data.food ?? 0, data.saturation), h('span.small.muted', `${data.food ?? '–'} / 20 · saturation ${num(data.saturation, 1)}`))),
          vital('Experience', h('div.col', { style: { gap: '6px' } }, xpBar(data.xp.level, data.xp.progress), h('span.small.muted', `${num(data.xp.total)} points collected`))),
          vital('Game mode', h('div.row.wrap', modeBadge(data.gamemode) || h('span.dim', 'unknown'), data.abilities?.mayfly && data.gamemode === 'survival' ? badge('can fly', 'blue') : null))));
        out.push(h('div.kv-grid',
          kvCard('mapPin', 'Location', data.pos ? h('div.col', { style: { gap: '6px' } }, h('div.row.wrap', dimBadge(data.dim), h('b.mono', coordsText(data.pos))),
            h('div.row', btn('Copy /tp', { size: 'sm', icon: 'copy', kind: 'ghost', onclick: () => copy(`/execute in ${data.dim} run tp @s ${data.pos.map((v) => v.toFixed(1)).join(' ')}`, 'Teleport command copied') }))) : h('span.dim', 'Unknown')),
          kvCard('home', 'Spawn point', data.spawn ? h('div.row.wrap', dimBadge(data.spawn.dim), h('b.mono', coordsText(data.spawn.pos)), data.spawn.forced ? badge('set by command', '') : null) : h('span.muted', 'World spawn (no bed or anchor)')),
          kvCard('skull', 'Last death', data.lastDeath ? h('div.row.wrap', dimBadge(data.lastDeath.dim), h('b.mono', coordsText(data.lastDeath.pos))) : h('span.muted', stats?.custom?.['minecraft:deaths'] ? 'Unknown' : 'Never died')),
          data.vehicle ? kvCard('compass', 'Riding', h('b', entityName(data.vehicle))) : null));
        out.push(h('div.section-title', 'Effects'),
          data.effects.length ? h('div.effects', data.effects.map((e) => h('div.effect', effectIcon(e.id), h('div', h('b', `${effectName(e.id)}${e.amplifier ? ' ' + roman(e.amplifier + 1) : ''}`), h('div.small.muted', e.duration < 0 ? 'infinite' : duration(e.duration * 50, { short: true })))))) : h('p.small.dim', 'No active effects.'));
      }
      out.push(h('div.section-title', 'About'),
        h('dl.kv',
          h('dt', 'First joined'), h('dd', p.firstSeen ? dateTime(p.firstSeen) : '–'),
          h('dt', 'Last seen'), h('dd', p.online ? 'Online now' : p.lastSeen ? `${dateTime(p.lastSeen)} (${ago(p.lastSeen)})` : '–'),
          h('dt', 'Playtime'), h('dd', p.playtimeMs ? duration(p.playtimeMs, { parts: 3 }) : '–', p.sessions ? h('span.dim', ` over ${plural(p.sessions, 'session')}`) : null),
          h('dt', 'Deaths'), h('dd', String(stats?.custom?.['minecraft:deaths'] ?? p.deaths ?? 0)),
          p.lastIp ? [h('dt', 'Last IP'), h('dd', h('button.linkish.mono', { type: 'button', 'data-tip': 'Copy', onclick: () => copy(p.lastIp, 'IP copied') }, p.lastIp))] : null,
          p.banned ? [h('dt', 'Ban'), h('dd', p.banned.reason || 'No reason given', p.banned.expires ? h('span.dim', ` · until ${p.banned.expires}`) : null)] : null));
      if (advancements?.count) {
        out.push(h('div.section-title', `Advancements · ${advancements.count}`),
          h('div.advs', advancements.done.slice(0, 8).map((a) => h('div.adv-row', { 'data-tip': advDesc(a.id) || null }, h('span.kind-ic.k-gold', icon('trophy')), h('b.grow.ellipsis', advTitle(a.id)), h('span.small.dim', a.at ? ago(a.at) : '')))),
          advancements.count > 8 ? h('p.small.dim', `and ${advancements.count - 8} more`) : null);
      }
      clear(b, out);
    }
    const vital = (label, content) => h('div.vital', h('div.label', label), content);
    const kvCard = (ic, label, content) => h('div.inset.kvc', h('div.label', icon(ic), label), content);

    // ----- Inventory -----
    function renderInventory(b, d) {
      const { data, profile: p, source } = d.detail;
      if (!data) return clear(b, empty('backpack', 'No inventory to show', 'Player data appears after their first login.'));
      const live = source === 'live' && p.online;
      const bySlot = new Map(data.inventory.map((it) => [it.slot, it]));
      const slotEl = (it, { slot, empty: emptyIcon, selected } = {}) => {
        const s = h(`div.slot${selected ? '.selected' : ''}${it ? '' : '.vacant'}`, { dataset: { slot: slot || '' } });
        if (it) {
          s.append(itemIcon(it.id));
          if (isEnchanted(it)) s.classList.add('glint');
          if (it.count > 1) s.append(h('span.count', String(it.count)));
          const dur = durability(it); if (dur) s.append(h('span.dura', h('i', { style: { width: `${dur.pct}%`, background: `hsl(${Math.round(dur.pct * 1.2)}, 80%, 50%)` } })));
          s.addEventListener('mouseenter', (e) => showTip(e, it)); s.addEventListener('mousemove', moveTip); s.addEventListener('mouseleave', hideTip);
          if (live && slot) { s.classList.add('act'); s.addEventListener('click', (e) => { hideTip(); slotMenu(e, d.name, it, slot); }); }
        } else if (emptyIcon) s.append(h('img.slot-ghost', { src: texSrc(`gui/sprites/container/slot/${emptyIcon}`), alt: '' }));
        return s;
      };
      const eq = data.equipment || {};
      const grid = (from, to) => h('div.slots', Array.from({ length: to - from }, (_, i) => slotEl(bySlot.get(from + i), { slot: `container.${from + i}` })));
      const ender = new Map(data.enderChest.map((it) => [it.slot, it]));
      clear(b,
        live ? null : h('div.small.dim.src-note', icon('save'), source === 'file' ? 'As saved in the world files. Click items while they are online to remove them.' : ''),
        h('div.inv',
          h('div.inv-side', h('div.inv-label', 'Armor'),
            slotEl(eq.head, { slot: 'armor.head', empty: 'helmet' }), slotEl(eq.chest, { slot: 'armor.chest', empty: 'chestplate' }),
            slotEl(eq.legs, { slot: 'armor.legs', empty: 'leggings' }), slotEl(eq.feet, { slot: 'armor.feet', empty: 'boots' }),
            h('div.inv-label', 'Off hand'), slotEl(eq.offhand, { slot: 'weapon.offhand', empty: 'shield' })),
          h('div.inv-main', h('div.inv-label', 'Inventory'), grid(9, 36), h('div.inv-label', 'Hotbar'),
            h('div.slots', Array.from({ length: 9 }, (_, i) => slotEl(bySlot.get(i), { slot: `container.${i}`, selected: data.selectedSlot === i }))))),
        eq.body || eq.saddle ? h('div.row', { style: { marginTop: '10px' } }, eq.body ? [h('span.inv-label', 'Body'), slotEl(eq.body, { slot: 'armor.body' })] : null, eq.saddle ? [h('span.inv-label', 'Saddle'), slotEl(eq.saddle, { slot: 'saddle' })] : null) : null,
        h('div.inv-label.ender', icon('box'), 'Ender chest'),
        h('div.slots.ender', Array.from({ length: 27 }, (_, i) => slotEl(ender.get(i), { slot: `enderchest.${i}` }))),
        h('div.row.wrap.inv-foot', h('span.small.muted', `${plural(data.inventory.length, 'stack')} in the inventory · ${plural(data.enderChest.length, 'stack')} in the ender chest`), h('span.grow'),
          live ? btn('Give item', { icon: 'gift', size: 'sm', onclick: () => d.show('actions') }) : null));
    }
    function slotMenu(e, name, it, slot) {
      menu(e, [
        { label: `${itemName(it.id)}${it.count > 1 ? ` × ${it.count}` : ''}`, group: true },
        { label: 'Give one more', icon: 'gift', onclick: () => act(name, { action: 'give', item: it.id, count: 1 }) },
        { label: 'Copy item id', icon: 'copy', onclick: () => copy(it.id) },
        '-',
        { label: 'Remove this stack', icon: 'trash', danger: true, onclick: async () => { if (await confirm({ title: 'Remove this item?', message: `${itemName(it.id)}${it.count > 1 ? ` × ${it.count}` : ''} disappears from ${name}'s ${slot.startsWith('enderchest') ? 'ender chest' : 'inventory'}. This can't be undone.`, confirm: 'Remove', danger: true })) await act(name, { action: 'clearSlot', slot }); } },
      ]);
    }

    // ----- Stats -----
    function renderStats(b, d) {
      const s = d.detail.stats;
      if (!s) return clear(b, empty('bars', 'No statistics yet', 'The game saves statistics every few minutes and when players log out.'));
      const c = s.custom; const g = (k) => c[`minecraft:${k}`] || 0;
      const dist = Object.entries(c).filter(([k]) => k.endsWith('_one_cm')).reduce((a, [, v]) => a + v, 0);
      const tiles = [
        ['clock', 'Play time', duration(g('play_time') * 50, { short: true })], ['skull', 'Deaths', num(g('deaths'))],
        ['sword', 'Mob kills', num(g('mob_kills'))], ['users', 'Player kills', num(g('player_kills'))],
        ['footprints', 'Distance', km(dist)], ['arrowUp', 'Jumps', num(g('jump'))],
        ['hammer', 'Blocks mined', num(s.totals.mined)], ['wrench', 'Items crafted', num(s.totals.crafted)],
      ];
      const moves = Object.entries(c).filter(([k, v]) => k.endsWith('_one_cm') && v > 0).sort((a, b) => b[1] - a[1]);
      const general = Object.entries(c).filter(([k, v]) => !k.endsWith('_one_cm') && v > 0).sort((a, b) => statLabel(a[0]).localeCompare(statLabel(b[0])));
      clear(b,
        h('div.stat-tiles', tiles.map(([ic, label, v]) => h('div.inset.stile', h('div.label', icon(ic), label), h('div.value', v)))),
        moves.length ? [h('div.section-title', 'Getting around'), bars(moves.map(([k, v]) => [statLabel(k), v, km(v)]))] : null,
        h('div.top-lists',
          topList('Most mined', s.mined, 'item'), topList('Most crafted', s.crafted, 'item'), topList('Most used', s.used, 'item'),
          topList('Most picked up', s.pickedUp, 'item'), topList('Mobs killed', s.killed, 'entity'), topList('Killed by', s.killedBy, 'entity')),
        general.length ? [h('div.section-title', 'Everything else'), h('dl.kv.stats-kv', general.map(([k, v]) => [h('dt', statLabel(k)), h('dd.num', statValue(k, v))]))] : null);
    }
    const km = (cm) => (cm >= 100000 ? `${num(cm / 100000, 2)} km` : `${num(cm / 100, 0)} m`);
    const statLabel = (k) => { const id = k.replace(/^minecraft:/, ''); return L[`stat.minecraft.${id}`] || id.replace(/_one_cm$/, '').replace(/_/g, ' ').replace(/^\w/, (x) => x.toUpperCase()); };
    const statValue = (k, v) => {
      const id = k.replace(/^minecraft:/, '');
      if (/time|minute/.test(id) && !/interact|times/.test(id)) return duration(v * 50, { short: true });
      if (/^damage_/.test(id)) return `${num(v / 20, 1)} ♥`;
      if (id.endsWith('_one_cm')) return km(v);
      return num(v);
    };
    function bars(rows) {
      const max = Math.max(...rows.map((r) => r[1]), 1);
      return h('div.hbars', rows.map(([label, v, txt]) => h('div.hbar', h('span.l', label), h('span.b', h('i', { style: { width: `${Math.max(2, (v / max) * 100)}%` } })), h('span.v', txt))));
    }
    function topList(title, rows, type) {
      if (!rows?.length) return null;
      const max = rows[0][1] || 1;
      return h('div.inset.toplist', h('div.label', title),
        rows.slice(0, 8).map(([id, v]) => h('div.tl-row', type === 'item' ? itemIcon(id) : h('span.ent', icon('skull')),
          h('span.grow.ellipsis', type === 'item' ? itemName(id) : entityName(id)), h('span.tl-bar', h('i', { style: { width: `${(v / max) * 100}%` } })), h('b.num', num(v)))));
    }

    // ----- History -----
    async function renderHistory(b, d) {
      clear(b, skeleton(6, 16));
      const name = d.detail.profile.name || d.name;
      const [sessions, events] = await Promise.all([
        ctx.api.get(`/activity/sessions?player=${encodeURIComponent(name)}&limit=200`).catch(() => []),
        ctx.api.get(`/activity?player=${encodeURIComponent(name)}&limit=40`).catch(() => ({ items: [] })),
      ]);
      if (!b.isConnected) return;
      // playtime per day, last 14 days
      const days = Array.from({ length: 14 }, (_, i) => { const t = new Date(); t.setHours(0, 0, 0, 0); t.setDate(t.getDate() - 13 + i); return { start: t.getTime(), ms: 0 }; });
      for (const s of sessions) {
        const end = s.end ?? Date.now();
        for (const dd of days) { const a = Math.max(s.start, dd.start); const z = Math.min(end, dd.start + 86400e3); if (z > a) dd.ms += z - a; }
      }
      const max = Math.max(...days.map((x) => x.ms), 1);
      clear(b,
        h('div.section-title', 'Last 14 days'),
        h('div.daychart', days.map((x) => h('div.dc', { 'data-tip': `${new Date(x.start).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}: ${x.ms ? duration(x.ms, { short: true }) : 'not online'}` },
          h('i', { style: { height: `${x.ms ? Math.max(4, (x.ms / max) * 100) : 0}%` } }), h('span', new Date(x.start).toLocaleDateString(undefined, { weekday: 'narrow' }))))),
        h('div.section-title', `Sessions${sessions.length ? ` · ${sessions.length}` : ''}`),
        sessions.length ? h('div.sessions', sessions.slice(0, 30).map((s) => h('div.sess',
          h('span.dot', { class: s.online ? 'green' : '' }), h('span.grow', dateTime(s.start), h('span.dim', s.online ? ' → now' : s.end ? ` → ${hhmm(s.end)}` : ' → ?')),
          h('b.num', s.unclosed && !s.end ? '?' : duration(s.ms, { short: true })), s.ended ? h('span.tiny.dim', { 'data-tip': `Ended by a server ${s.ended}` }, ` (${s.ended})`) : null))) : h('p.small.dim', 'No sessions recorded yet. spawnpoint reads them from the server log.'),
        h('div.section-title', 'Recent activity'),
        events.items.length ? h('div.evlist', events.items.map((ev) => h('div.ev', kindIcon(ev.kind), h('div.grow', eventText(ev, ctx.sid)), h('span.small.dim', { 'data-tip': dateTime(ev.ts) }, ago(ev.ts))))) : h('p.small.dim', 'Nothing yet.'),
        h('a.small', { href: `/${ctx.sid}/activity?player=${encodeURIComponent(name)}` }, 'Open in Activity →'));
    }

    // ----- Actions -----
    function renderActions(b, d) {
      const p = d.detail.profile; const name = p.name || d.name; const on = !!p.online;
      const others = (ctx.status?.players || []).map((x) => x.name).filter((n) => n.toLowerCase() !== name.toLowerCase());
      const group = (title, ic, sub, ...rows) => h('div.inset.agroup', h('div.ag-head', icon(ic), h('div', h('b', title), sub ? h('div.small.dim', sub) : null)), h('div.ag-body', rows));
      const row = (...kids) => h('div.row.wrap.arow', kids);
      const needOnline = on ? null : h('div.small.dim', `Available while ${name} is online.`);

      const msg = h('input.input', { placeholder: `Message to ${name}`, maxLength: 256, disabled: !on });
      const sendMsg = async () => { if (!msg.value.trim()) return; await act(name, { action: 'message', text: msg.value }); msg.value = ''; };
      msg.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendMsg(); });

      const gm = on ? seg(Object.entries(GAMEMODE).map(([v, g]) => ({ value: v, label: g[0], icon: g[2] })), d.detail.data?.gamemode, (v) => act(name, { action: 'gamemode', mode: v })) : null;

      const tpWho = h('select.input.sm', { disabled: !on || !others.length }, others.length ? others.map((n) => h('option', n)) : h('option', 'nobody else online'));
      const cx = h('input.input.sm.mono', { placeholder: 'x', inputMode: 'decimal' }); const cy = h('input.input.sm.mono', { placeholder: 'y', inputMode: 'decimal' }); const cz = h('input.input.sm.mono', { placeholder: 'z', inputMode: 'decimal' });
      if (d.detail.data?.pos) { const [x, y, z] = d.detail.data.pos; cx.value = Math.floor(x); cy.value = Math.floor(y); cz.value = Math.floor(z); }
      const dimSel = h('select.input.sm', ['minecraft:overworld', 'minecraft:the_nether', 'minecraft:the_end'].map((v) => h('option', { value: v, selected: v === d.detail.data?.dim }, dimInfo(v).label)));

      const itemIn = h('input.input.sm', { placeholder: 'Item, e.g. diamond', list: 'pp-items', autocomplete: 'off', spellcheck: false });
      const itemPrev = h('span.item-prev');
      itemIn.addEventListener('input', debounce(() => { const v = itemIn.value.trim().toLowerCase().replace(/\s+/g, '_'); clear(itemPrev, v ? itemIcon(v.includes(':') ? v : `minecraft:${v}`) : null); }, 200));
      const count = h('input.input.sm.num', { type: 'number', min: 1, max: 6400, value: 1, style: { width: '84px' } });
      itemList();

      const effSel = h('select.input.sm', EFFECTS.map((e) => h('option', { value: `minecraft:${e}` }, effectName(e))));
      const effSecs = h('select.input.sm', [['30', '30 s'], ['60', '1 min'], ['300', '5 min'], ['1200', '20 min'], ['infinite', 'Forever']].map(([v, l]) => h('option', { value: v, selected: v === '300' }, l)));
      const effLvl = h('select.input.sm', [0, 1, 2, 3, 4].map((a) => h('option', { value: a }, `Level ${roman(a + 1)}`)));

      const xpAmt = h('input.input.sm.num', { type: 'number', value: 5, style: { width: '84px' } });
      const xpUnit = h('select.input.sm', h('option', { value: 'levels' }, 'levels'), h('option', { value: 'points' }, 'points'));

      const levelSel = h('select.input.sm', [1, 2, 3, 4].map((l) => h('option', { value: l, selected: l === (p.op || 4) }, `Level ${l} · ${OP_LEVELS[l]}`)));
      const levelHelp = h('div.small.dim', OP_HELP[levelSel.value]);
      levelSel.addEventListener('change', () => { levelHelp.textContent = OP_HELP[levelSel.value]; });

      clear(b, h('div.agroups',
        group('Message', 'whisper', 'Only they see it, in their chat', row(h('div.grow', msg), btn('Send', { icon: 'send', kind: 'primary', size: 'sm', disabled: !on, onclick: sendMsg })), needOnline),
        group('Game mode', 'gamepad', 'Survival, creative, adventure (can\'t break blocks) or spectator (flies through walls, invisible)', on ? gm : needOnline),
        group('Teleport', 'teleport', null,
          row(h('span.small.muted', 'To player'), tpWho, btn('Go', { size: 'sm', disabled: !on || !others.length, onclick: () => act(name, { action: 'tp', to: tpWho.value }) }),
            btn(`Bring here`, { size: 'sm', kind: 'ghost', icon: 'users', title: `Teleport the selected player to ${name}`, disabled: !on || !others.length, onclick: () => act(name, { action: 'bring', who: tpWho.value }) })),
          row(h('span.small.muted', 'To'), cx, cy, cz, dimSel, btn('Go', { size: 'sm', disabled: !on, onclick: () => act(name, { action: 'tp', x: cx.value, y: cy.value, z: cz.value, dim: dimSel.value }) })),
          row(btn('World spawn', { size: 'sm', icon: 'home', disabled: !on, onclick: () => act(name, { action: 'tp', spawn: true }) }),
            btn('Their bed / spawn point', { size: 'sm', icon: 'mapPin', disabled: !on, onclick: () => act(name, { action: 'tp', ownSpawn: true }) }),
            btn('Set spawn point here', { size: 'sm', kind: 'ghost', icon: 'flag', title: 'Sets their respawn point to where they stand now', disabled: !on, onclick: () => act(name, { action: 'spawnpoint' }) })),
          needOnline),
        group('Health', 'heart', null,
          row(btn('Heal & feed', { size: 'sm', icon: 'heart', disabled: !on, onclick: () => act(name, { action: 'heal' }) }), btn('Feed', { size: 'sm', icon: 'drumstick', disabled: !on, onclick: () => act(name, { action: 'feed' }) }),
            btn('Clear effects', { size: 'sm', icon: 'sparkles', disabled: !on, onclick: () => act(name, { action: 'clearEffects' }) })),
          row(h('span.small.muted', 'Give effect'), effSel, effLvl, effSecs, btn('Apply', { size: 'sm', disabled: !on, onclick: () => act(name, { action: 'effect', effect: effSel.value, amplifier: effLvl.value, seconds: effSecs.value }) })),
          needOnline),
        group('Items', 'gift', null,
          row(itemPrev, h('div.grow', itemIn), count, btn('Give', { size: 'sm', kind: 'primary', icon: 'gift', disabled: !on, onclick: async () => { const v = itemIn.value.trim().toLowerCase().replace(/\s+/g, '_'); if (!v) return toast.error('Type an item first'); await act(name, { action: 'give', item: v, count: count.value }); } })),
          row(h('span.small.muted', 'Experience'), xpAmt, xpUnit, btn('Add', { size: 'sm', disabled: !on, onclick: () => act(name, { action: 'xp', mode: 'add', amount: xpAmt.value, unit: xpUnit.value }) }), btn('Set to', { size: 'sm', kind: 'ghost', disabled: !on, onclick: () => act(name, { action: 'xp', mode: 'set', amount: xpAmt.value, unit: xpUnit.value }) })),
          needOnline),
        group('Permissions', 'crown', 'Operators can use commands; the level decides which',
          row(p.whitelisted ? btn('Remove from whitelist', { size: 'sm', icon: 'userMinus', onclick: () => act(name, { action: 'unwhitelist' }) }) : btn('Add to whitelist', { size: 'sm', icon: 'shieldCheck', onclick: () => act(name, { action: 'whitelist' }) })),
          row(levelSel, btn(p.op ? 'Change level' : 'Make operator', { size: 'sm', icon: 'crown', onclick: async () => { if (Number(levelSel.value) >= 3 && !(await confirm({ title: `Give ${name} level ${levelSel.value}?`, message: OP_HELP[levelSel.value], confirm: 'Make operator' }))) return; await act(name, { action: 'op', level: Number(levelSel.value) }); } }),
            p.op ? btn('Remove operator', { size: 'sm', kind: 'ghost', icon: 'userMinus', onclick: () => act(name, { action: 'deop' }) }) : null),
          levelHelp),
        group('Moderation', 'shield', null,
          row(btn('Kick…', { size: 'sm', icon: 'userX', kind: 'danger', disabled: !on, onclick: () => kickFlow(name) }),
            p.banned ? btn('Unban', { size: 'sm', icon: 'checkCircle', onclick: () => act(name, { action: 'pardon' }) }) : btn('Ban…', { size: 'sm', icon: 'ban', kind: 'danger', onclick: () => banFlow(name) }),
            p.lastIp ? btn('Ban IP…', { size: 'sm', icon: 'ban', kind: 'danger', title: `Blocks ${p.lastIp}, so alternate accounts from there can't join either`, onclick: async () => { if (await confirm({ title: `Ban the IP ${p.lastIp}?`, message: `Everyone connecting from ${p.lastIp} is blocked, including other accounts in the same home. Unban it from Access → IP bans.`, confirm: 'Ban IP', danger: true })) await act(name, { action: 'ipban' }); } }) : null)),
        group('Danger zone', 'alert', null,
          row(btn('Clear inventory…', { size: 'sm', icon: 'trash', kind: 'danger', disabled: !on, onclick: async () => { if (await confirm({ title: `Clear ${name}'s inventory?`, message: 'Every item in their inventory, armor and off hand is deleted. Ender chest stays. This can\'t be undone.', confirm: 'Clear everything', danger: true, typeToConfirm: name })) await act(name, { action: 'clear' }); } }),
            btn('Kill', { size: 'sm', icon: 'skull', kind: 'danger', disabled: !on, onclick: async () => { if (await confirm({ title: `Kill ${name}?`, message: 'They die and drop their items where they stand (unless keepInventory is on).', confirm: 'Kill', danger: true })) await act(name, { action: 'kill' }); } })),
          needOnline)));
    }

    // item id autocomplete (data-generator registry if another module provides it, else ids from the client assets)
    let itemsLoaded = false;
    async function itemList() {
      if (itemsLoaded || document.getElementById('pp-items')) return; itemsLoaded = true;
      let ids = [];
      try { const r = await ctx.api.get('/reports/registry/item'); ids = Array.isArray(r) ? r : r.entries ? Object.keys(r.entries) : r.items || r.ids || Object.keys(r || {}); } catch { /* not available */ }
      if (!ids.length) { try { ids = (await (await fetch('/api/assets/items')).json()).items || []; } catch { /* still downloading */ } }
      const dl = h('datalist#pp-items', ids.map((id) => h('option', { value: String(id).replace(/^minecraft:/, '') }, itemName(id))));
      document.body.append(dl);
    }

    // ---------- tooltip ----------
    let tip = null;
    function showTip(e, it) { hideTip(); tip = h('div.mc-tip.pp', itemTooltip(it)); document.body.append(tip); moveTip(e); }
    function moveTip(e) { if (!tip) return; const w = tip.offsetWidth, hh = tip.offsetHeight; let x = e.clientX + 14, y = e.clientY - 10; if (x + w > innerWidth - 8) x = e.clientX - w - 14; if (y + hh > innerHeight - 8) y = innerHeight - hh - 8; tip.style.left = `${Math.max(8, x)}px`; tip.style.top = `${Math.max(8, y)}px`; }
    function hideTip() { tip?.remove(); tip = null; }

    // ---------- lifecycle ----------
    ctx.on('status', () => { renderSummary(); const names = (ctx.status?.players || []).map((p) => p.name).join(','); if (names !== st.lastNames) { st.lastNames = names; loadLive(); loadList(); } });
    ctx.on('activity', (ev) => { if (['join', 'leave', 'op', 'deop', 'ban', 'pardon', 'whitelist'].includes(ev.kind)) setTimeout(() => loadList(true), 600); });
    clear(onlineGrid, h('div.card.empty-card', h('div.card-pad', skeleton(3, 14))));
    renderTable();
    await Promise.all([loadList(), loadLive()]);
    st.lastNames = (ctx.status?.players || []).map((p) => p.name).join(',');
    st.timer = setInterval(() => { if (!document.hidden && (ctx.status?.players || []).length) loadLive(); }, 5000);
    syncDrawer(ctx.query);
    return () => { st.gone = true; clearInterval(st.timer); hideTip(); st.drawer?.close(true); document.getElementById('pp-items')?.remove(); };
  },
};

// ---------- item helpers ----------
const OP_LEVELS = { 1: 'Moderator', 2: 'Gamemaster', 3: 'Admin', 4: 'Owner' };
const OP_HELP = {
  1: 'Level 1: can build inside the spawn protection area. No commands.',
  2: 'Level 2: cheats like /gamemode, /tp, /give, /time and command blocks.',
  3: 'Level 3: also moderation: /kick, /ban, /op and /deop.',
  4: 'Level 4: everything, including /stop and /save-all. Give this only to people you fully trust.',
};
const EFFECTS = ['speed', 'haste', 'strength', 'jump_boost', 'regeneration', 'resistance', 'fire_resistance', 'water_breathing', 'night_vision', 'invisibility', 'slow_falling', 'absorption', 'saturation', 'luck', 'glowing', 'levitation', 'slowness', 'weakness', 'blindness', 'poison'];

const comp = (it, key) => it.components?.[`minecraft:${key}`] ?? it.components?.[key];
function enchantsOf(it) {
  const e = comp(it, 'enchantments') || comp(it, 'stored_enchantments');
  if (!e) return [];
  const levels = e.levels && typeof e.levels === 'object' ? e.levels : e;
  return Object.entries(levels).filter(([, v]) => typeof v === 'number');
}
const isEnchanted = (it) => enchantsOf(it).length > 0 && !comp(it, 'stored_enchantments') || comp(it, 'enchantment_glint_override') === 1;
const MAXDUR = {
  wooden: 59, stone: 131, iron: 250, golden: 32, diamond: 1561, netherite: 2031, copper: 190,
  bow: 384, crossbow: 465, trident: 250, shield: 336, elytra: 432, fishing_rod: 64, shears: 238, flint_and_steel: 64, carrot_on_a_stick: 25, warped_fungus_on_a_stick: 100, mace: 500, brush: 64, turtle_helmet: 275, wolf_armor: 64,
};
const ARMOR = { leather: [55, 80, 75, 65], chainmail: [165, 240, 225, 195], iron: [165, 240, 225, 195], golden: [77, 112, 105, 91], diamond: [363, 528, 495, 429], netherite: [407, 592, 555, 481], copper: [121, 176, 165, 143] };
function maxDurability(it) {
  const m = comp(it, 'max_damage'); if (typeof m === 'number') return m;
  const id = it.id.replace(/^minecraft:/, '');
  if (MAXDUR[id]) return MAXDUR[id];
  const a = id.match(/^(\w+?)_(helmet|chestplate|leggings|boots)$/); if (a && ARMOR[a[1]]) return ARMOR[a[1]][['helmet', 'chestplate', 'leggings', 'boots'].indexOf(a[2])];
  const t = id.match(/^(\w+?)_(sword|pickaxe|axe|shovel|hoe|spear)$/); if (t && MAXDUR[t[1]]) return MAXDUR[t[1]];
  return null;
}
function durability(it) {
  const dmg = comp(it, 'damage'); if (!dmg) return null;
  const max = maxDurability(it); if (!max) return null;
  return { left: max - dmg, max, pct: Math.max(0, Math.min(100, ((max - dmg) / max) * 100)) };
}
// Text component (string, JSON string or object) → plain string
function textOf(c) {
  if (c == null) return '';
  if (typeof c === 'string') { if (/^[{["]/.test(c)) { try { return textOf(JSON.parse(c)); } catch { return c; } } return c; }
  if (Array.isArray(c)) return c.map(textOf).join('');
  return (c.text ?? (c.translate ? c.translate.split('.').pop().replace(/_/g, ' ') : '')) + (c.extra || []).map(textOf).join('');
}
function itemTooltip(it) {
  const custom = comp(it, 'custom_name') ?? comp(it, 'item_name');
  const ench = enchantsOf(it);
  const rarity = comp(it, 'rarity') || (ench.length && !comp(it, 'stored_enchantments') ? 'rare' : null);
  const lines = [h(`div.t-name${rarity ? '.r-' + String(rarity).replace(/^minecraft:/, '') : ''}${custom ? '.custom' : ''}`, custom ? textOf(custom) : itemName(it.id))];
  for (const [id, lvl] of ench) lines.push(h('div.t-ench', `${enchName(id)}${lvl > 1 || !/mending|silk_touch|infinity|flame|channeling|multishot|aqua_affinity|binding|vanishing/.test(id) ? ' ' + roman(lvl) : ''}`));
  const pot = comp(it, 'potion_contents'); if (pot?.potion) lines.push(h('div.t-blue', prettyPotion(pot.potion)));
  const lore = comp(it, 'lore'); if (Array.isArray(lore)) for (const l of lore.slice(0, 6)) lines.push(h('div.t-lore', textOf(l)));
  if (comp(it, 'unbreakable')) lines.push(h('div.t-blue', 'Unbreakable'));
  const dur = durability(it); if (dur) lines.push(h('div.t-gray', `Durability: ${dur.left} / ${dur.max}`));
  if (it.count > 1) lines.push(h('div.t-gray', `Count: ${it.count}`));
  lines.push(h('div.t-id', it.id));
  const known = /^(minecraft:)?(enchantments|stored_enchantments|custom_name|item_name|damage|max_damage|lore|rarity|potion_contents|unbreakable|enchantment_glint_override|repair_cost)$/;
  const other = Object.keys(it.components || {}).filter((k) => !known.test(k));
  if (other.length) lines.push(h('div.t-id', `+ ${other.length} component${other.length > 1 ? 's' : ''}: ${other.map((k) => k.replace(/^minecraft:/, '')).slice(0, 4).join(', ')}${other.length > 4 ? '…' : ''}`));
  return lines;
}
const prettyPotion = (id) => String(id).replace(/^minecraft:/, '').replace(/^(long|strong)_(.+)$/, '$2 ($1)').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
