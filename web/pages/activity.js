// Activity: everything that happened on the server (joins, chat, deaths, advancements, moderation, starts and crashes),
// read from the server logs and kept by spawnpoint, plus the audit log of what was done through the dashboard.
// /:sid/activity?player=Name filters to one player; ?tab=audit opens the audit log.
import { h, clear, icon, btn, iconBtn, tabs, toast, modal, empty, skeleton, callout, head, ago, dateTime, num, plural, switchEl, debounce, useCss, prettyId } from '/js/ui.js';
import { usePeopleCss, GROUPS, KIND, eventText, kindIcon, dayLabel, hhmm } from '/js/people.js';

const PAGE = 120;
const AUDIT_AREAS = {
  access: ['shield', 'Access'], activity: ['activity', 'Activity'], backups: ['archive', 'Backups'], chat: ['chat', 'Chat'], command: ['terminal', 'Console'],
  console: ['terminal', 'Console'], files: ['folder', 'Files'], modpacks: ['layers', 'Modpacks'], mods: ['package', 'Mods'], perf: ['activity', 'Performance'],
  player: ['user', 'Players'], power: ['power', 'Power'], restart: ['power', 'Power'], service: ['power', 'Service'], profiles: ['layers', 'Profiles'],
  rpc: ['zap', 'Management API'], schedule: ['calendar', 'Schedule'], settings: ['sliders', 'Settings'], versions: ['tag', 'Versions'], world: ['globe', 'World'],
};
const WORLD_ACTIONS = ['border', 'spawn', 'time', 'weather', 'difficulty', 'new-world', 'reset-dimension', 'datapack-remove', 'datapack-upload', 'switch', 'delete-folder'];
const words = (s) => { const t = String(s).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_/.]+/g, ' ').trim().toLowerCase().replace(/\b(ip|uuid|api|rcon|tps)\b/g, (m) => m.toUpperCase()); return t.charAt(0).toUpperCase() + t.slice(1); };
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const show = (x) => typeof x === 'boolean' ? (x ? 'yes' : 'no') : typeof x === 'object' ? JSON.stringify(x).slice(0, 120) : ISO.test(String(x)) ? dateTime(Date.parse(x)) : String(x).slice(0, 160);
const dayKey = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };

export default {
  async mount(el, ctx) {
    usePeopleCss(); useCss('/css/pages/activity.css');
    el.classList.add('pp', 'pg-activity');
    const st = { gone: false, summary: null, tab: ctx.query.get('tab') === 'audit' ? 'audit' : 'timeline' };
    const summaryP = h('p.muted', 'Loading…');
    el.append(h('div.page-head', h('div.grow', summaryP),
      btn('Notifications', { icon: 'bell', onclick: () => notifyDialog() }),
      btn('Rescan logs', { icon: 'refresh', onclick: rescan })));
    const tabHost = h('div');
    el.append(tabHost);

    async function loadSummary() {
      try { st.summary = await ctx.api.get('/activity/summary'); } catch { st.summary = st.summary || { counts: {}, players: [], total: 0 }; }
      const s = st.summary;
      summaryP.textContent = s.total ? `${num(s.total)} events from ${plural(s.players.length, 'player')}, since ${new Date(s.first).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}.` : 'Nothing recorded yet.';
      if (s.ready === false) summaryP.append(h('span.act-reading', h('i.spin-dot'), ' reading old logs…'));
      tl?.refreshChips();
    }
    async function rescan() {
      const r = await ctx.api.post('/activity/rescan');
      toast.ok('Logs scanned again', { sub: r?.added != null ? `${plural(r.added, 'new event')} found` : undefined });
      await loadSummary(); tl?.reload();
    }

    // ---------- timeline ----------
    let tl = null;
    function timeline(body) {
      const f = { groups: new Set(), player: new URLSearchParams(location.search).get('player') || '', q: '', date: '' };
      const t = { items: [], ids: new Map(), next: null, more: false, busy: false, seq: 0 };
      const chips = h('div.row.wrap.chips.act-chips');
      const pickBtn = h('button.act-pick', { type: 'button', onclick: () => playerPicker(pickBtn) });
      const search = h('input.input', { type: 'search', placeholder: 'Search messages and names', autocomplete: 'off', spellcheck: false });
      search.addEventListener('input', debounce(() => { f.q = search.value.trim(); reload(); }, 250));
      const date = h('input.input.act-date', { type: 'date', max: new Date().toISOString().slice(0, 10), title: 'Jump to a day', onchange: () => { f.date = date.value; reload(); } });
      const clearBtn = btn('Clear', { icon: 'x', kind: 'ghost', size: 'sm', onclick: () => { f.groups.clear(); f.player = ''; f.q = ''; f.date = ''; search.value = ''; date.value = ''; syncUrl(); reload(); } });
      const list = h('div.act-list');
      const sentinel = h('div.act-more');
      const banner = h('div');
      clear(body, h('div.card.act-filters', chips, h('div.act-tools', pickBtn, h('div.input-wrap.search.grow', icon('search'), search), h('label.act-date-wrap', icon('calendar'), date), clearBtn)),
        banner, list, sentinel);

      function kinds() { return [...f.groups].flatMap((g) => GROUPS.find((x) => x.id === g)?.kinds || []); }
      function refreshChips() {
        const c = st.summary?.counts || {};
        const total = Object.values(c).reduce((a, b) => a + b, 0);
        clear(chips, h(`button.chip${f.groups.size ? '' : '.on'}`, { type: 'button', onclick: () => { f.groups.clear(); refreshChips(); reload(); } }, 'All', h('span.count', num(total))),
          GROUPS.map((g) => {
            const n = g.kinds.reduce((a, k) => a + (c[k] || 0), 0);
            return h(`button.chip${f.groups.has(g.id) ? '.on' : ''}`, { type: 'button', onclick: () => { f.groups.has(g.id) ? f.groups.delete(g.id) : f.groups.add(g.id); refreshChips(); reload(); } }, icon(g.icon), g.label, h('span.count', num(n)));
          }));
        clear(pickBtn, f.player ? head(f.player, 'sm') : icon('users'), h('span', f.player || 'All players'), icon('chevronDown'));
        pickBtn.classList.toggle('on', !!f.player);
        clearBtn.classList.toggle('hidden', !(f.groups.size || f.player || f.q || f.date));
      }
      function playerPicker(anchor) {
        document.querySelector('.act-pop')?.remove();
        const players = st.summary?.players || [];
        const q = h('input.input.sm', { placeholder: 'Find a player', autocomplete: 'off', spellcheck: false });
        const ul = h('div.act-pop-list');
        const pop = h('div.act-pop', q, ul);
        const choose = (name) => { f.player = name; pop.remove(); syncUrl(); refreshChips(); reload(); };
        const draw = () => {
          const s = q.value.trim().toLowerCase();
          clear(ul, !s ? h('button.act-pop-item', { type: 'button', onclick: () => choose('') }, h('span.ic', icon('users')), h('span.grow', 'All players'), f.player ? null : icon('check')) : null,
            players.filter((p) => !s || p.name.toLowerCase().includes(s)).slice(0, 60).map((p) => h('button.act-pop-item', { type: 'button', onclick: () => choose(p.name) },
              head(p.name, 'sm'), h('span.grow', p.name), h('span.tiny.dim', num(p.events)), p.name === f.player ? icon('check') : null)),
            players.length ? null : h('div.tiny.dim.act-pop-none', 'Nobody yet'));
        };
        q.addEventListener('input', draw);
        q.addEventListener('keydown', (e) => { if (e.key === 'Enter') ul.querySelector('.act-pop-item:not(:first-child), .act-pop-item')?.click(); if (e.key === 'Escape') pop.remove(); });
        draw();
        document.body.append(pop);
        const r = anchor.getBoundingClientRect();
        Object.assign(pop.style, { left: `${Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8))}px`, top: `${Math.min(r.bottom + 6, innerHeight - pop.offsetHeight - 8)}px` });
        q.focus();
        setTimeout(() => { const off = (e) => { if (!pop.contains(e.target)) { pop.remove(); document.removeEventListener('mousedown', off); } }; document.addEventListener('mousedown', off); });
      }
      function syncUrl() {
        const u = new URL(location.href);
        if (f.player) u.searchParams.set('player', f.player); else u.searchParams.delete('player');
        history.replaceState(history.state, '', u.pathname + u.search);
      }

      function params(before) {
        const p = new URLSearchParams({ limit: String(PAGE) });
        const k = kinds(); if (k.length) p.set('kind', k.join(','));
        if (f.player) p.set('player', f.player);
        if (f.q) p.set('q', f.q);
        if (before) p.set('before', before);
        else if (f.date) { const d = new Date(`${f.date}T00:00:00`); d.setDate(d.getDate() + 1); p.set('before', String(d.getTime())); }
        return p;
      }
      async function reload() {
        const my = ++t.seq;
        t.items = []; t.ids.clear(); t.next = null; t.more = false;
        clear(list, h('div.card.act-skel', skeleton(8, 16)));
        await page(my);
      }
      async function page(my = t.seq) {
        if (t.busy && my === t.seq && t.items.length) return;
        t.busy = true;
        try {
          const r = await ctx.api.get(`/activity?${params(t.next)}`);
          if (my !== t.seq || st.gone) return;
          if (!t.items.length) clear(list);
          clear(banner, r.ready === false ? callout('info', 'hourglass', 'Reading the server logs', ' Older history is still being imported; it fills in by itself.') : null);
          for (const ev of r.items) { if (t.ids.has(ev.id)) continue; t.items.push(ev); place(ev, false); }
          t.next = r.next; t.more = r.more;
          if (!t.items.length) clear(list, h('div.card', emptyState()));
          sentinel.classList.toggle('end', !t.more);
          clear(sentinel, t.more ? h('span.tiny.dim', 'Loading more…') : t.items.length ? h('span.tiny.dim', st.summary?.first ? `That's everything since ${dateTime(st.summary.first)}` : 'That\'s everything') : null);
        } catch (e) {
          if (my === t.seq) clear(list, h('div.card', empty('alert', 'Could not load activity', e.message)));
        } finally { if (my === t.seq) t.busy = false; }
        if (my === t.seq && t.more && sentinelVisible()) page(my);
      }
      const sentinelVisible = () => { const r = sentinel.getBoundingClientRect(); return r.top < innerHeight + 400 && r.height >= 0 && sentinel.isConnected; };
      function emptyState() {
        if (f.groups.size || f.player || f.q || f.date) return empty('filter', 'Nothing matches', 'Try fewer filters, or another day.', btn('Clear filters', { onclick: () => clearBtn.click() }));
        return empty('activity', 'No activity yet', 'Joins, chat, deaths and advancements appear here as they happen. Older history is read from the server logs.');
      }

      // one section per day, rows newest first
      function section(ts) {
        const key = dayKey(ts);
        let sec = list.querySelector(`.act-day[data-day="${key}"]`);
        if (sec) return sec;
        sec = h('section.act-day', { dataset: { day: key, ts: String(new Date(ts).setHours(0, 0, 0, 0)) } },
          h('div.act-day-head', h('span.act-day-label', dayLabel(ts)), h('span.act-day-n')), h('div.card.act-rows'));
        // keep days ordered newest first
        const after = [...list.querySelectorAll('.act-day')].find((s) => Number(s.dataset.ts) < Number(sec.dataset.ts));
        if (after) list.insertBefore(sec, after); else list.append(sec);
        return sec;
      }
      function rowFor(ev) {
        const k = KIND[ev.kind] || {};
        return h(`div.act-row.k-${ev.kind}`, { dataset: { id: String(ev.id), ts: String(ev.ts) } },
          h('span.act-time', { title: dateTime(ev.ts) }, hhmm(ev.ts)),
          kindIcon(ev.kind),
          h('div.act-text', ev.player ? head(ev.player, 'sm') : null, h('span.act-body', eventText(ev, ctx.sid))),
          h('span.act-kind', k.label || prettyId(ev.kind)));
      }
      function place(ev, live) {
        const sec = section(ev.ts);
        const rows = sec.querySelector('.act-rows');
        const node = rowFor(ev);
        const old = t.ids.get(ev.id);
        if (old?.isConnected) old.replaceWith(node);
        else if (live) {
          const before = [...rows.children].find((r) => Number(r.dataset.ts) <= ev.ts);
          rows.insertBefore(node, before || null);
          node.classList.add('fresh');
        } else rows.append(node);
        t.ids.set(ev.id, node);
        sec.querySelector('.act-day-n').textContent = plural(rows.children.length, 'event');
      }
      function matches(ev) {
        const k = kinds();
        if (k.length && !k.includes(ev.kind)) return false;
        if (f.player && ev.player?.toLowerCase() !== f.player.toLowerCase()) return false;
        if (f.q && !`${ev.player || ''} ${ev.text || ''}`.toLowerCase().includes(f.q.toLowerCase())) return false;
        return !f.date;
      }
      const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting) && t.more && !t.busy) page(); }, { rootMargin: '600px' });
      io.observe(sentinel);
      const onEvent = (ev) => {
        if (!ev?.id || !matches(ev)) return;
        if (!t.items.length) clear(list);
        if (!t.ids.has(ev.id)) t.items.unshift(ev);
        place(ev, true);
      };
      refreshChips();
      reload();
      tl = { refreshChips, reload, onEvent };
      return () => { io.disconnect(); tl = null; document.querySelector('.act-pop')?.remove(); };
    }

    // ---------- dashboard audit ----------
    function audit(body) {
      const search = h('input.input', { type: 'search', placeholder: 'Search actions', autocomplete: 'off', spellcheck: false });
      const list = h('div.act-list');
      let rows = [];
      clear(body, h('div.card.act-filters', h('div.act-tools', h('div.input-wrap.search.grow', icon('search'), search), h('span.small.dim', 'Everything changed through spawnpoint, newest first.'))), list);
      const draw = () => {
        const q = search.value.trim().toLowerCase();
        const items = rows.filter((r) => !q || `${r.action} ${r.detail || ''}`.toLowerCase().includes(q));
        if (!items.length) return clear(list, h('div.card', rows.length ? empty('filter', 'Nothing matches', 'Try another word.') : empty('history', 'Nothing yet', 'Changes made through the dashboard are listed here.')));
        clear(list);
        let sec = null; let key = '';
        for (const r of items) {
          if (dayKey(r.ts) !== key) {
            key = dayKey(r.ts);
            sec = h('div.card.act-rows');
            list.append(h('section.act-day', h('div.act-day-head', h('span.act-day-label', dayLabel(r.ts)), h('span.act-day-n')), sec));
          }
          sec.append(auditRow(r));
          sec.previousSibling.querySelector('.act-day-n').textContent = plural(sec.children.length, 'action');
        }
      };
      search.addEventListener('input', debounce(draw, 120));
      clear(list, h('div.card.act-skel', skeleton(8, 16)));
      ctx.api.get('/audit?limit=1000').then((r) => { rows = r; draw(); }).catch((e) => clear(list, h('div.card', empty('alert', 'Could not load the audit log', e.message))));
    }
    function auditRow(r) {
      const [area, ...rest] = r.action.split(':');
      const known = AUDIT_AREAS[area] || (WORLD_ACTIONS.includes(area) ? AUDIT_AREAS.world : null);
      const [ic, label] = known || ['zap', words(area)];
      const what = rest.length ? rest.join(':') : area;
      return h('div.act-row.audit',
        h('span.act-time', { title: dateTime(r.ts) }, hhmm(r.ts)),
        h('span.kind-ic', icon(ic)),
        h('div.act-text', h('div.act-body', h('b', words(what)), detailNodes(r.detail))),
        h('span.act-kind', label));
    }
    function detailNodes(detail) {
      if (detail == null || detail === '') return null;
      let v = detail;
      try { v = JSON.parse(detail); } catch { /* plain text */ }
      if (v == null) return null;
      if (typeof v !== 'object') return h('span.audit-plain', String(v).slice(0, 300));
      if (Array.isArray(v)) return h('span.audit-plain.mono', JSON.stringify(v).slice(0, 300));
      return h('span.audit-kv', Object.entries(v).filter(([, x]) => x != null && x !== '').slice(0, 8).map(([k, x]) =>
        h('span.kv', h('i', words(k)), show(x))));
    }

    // ---------- notifications ----------
    async function notifyDialog() {
      const s = await ctx.api.get('/activity/settings');
      const sw = (key, title, sub) => h('label.row.notify-row', switchEl(s[key], async (v) => { Object.assign(s, await ctx.api.put('/activity/settings', { [key]: v })); }, { disabled: !s.notifyAvailable }),
        h('div', h('div', title), h('div.tiny.dim', sub)));
      modal({
        title: 'Desktop notifications', icon: 'bell',
        body: h('div.notify-body',
          h('p.muted', 'spawnpoint can pop up a desktop notification (notify-send) on the computer it runs on when something happens on this server.'),
          !s.notifyAvailable ? callout('warn', 'alert', 'notify-send is not installed', ' Install libnotify on the machine running spawnpoint to use this.') : null,
          sw('notifyJoins', 'Someone joins', 'Includes the player name.'),
          sw('notifyLeaves', 'Someone leaves', 'And why, if they were kicked or timed out.'),
          sw('notifyDeaths', 'Someone dies', 'With the death message.')),
        foot: (close) => [btn('Done', { kind: 'primary', onclick: () => close() })],
      });
    }

    const tabsEl = tabs([
      { id: 'timeline', label: 'Timeline', icon: 'activity', render: timeline },
      { id: 'audit', label: 'Dashboard audit', icon: 'history', render: audit },
    ], { active: st.tab, onchange: (id) => { st.tab = id; const u = new URL(location.href); if (id === 'audit') u.searchParams.set('tab', 'audit'); else u.searchParams.delete('tab'); history.replaceState(history.state, '', u.pathname + u.search); } });
    tabHost.append(tabsEl);

    ctx.on('activity', (ev) => { tl?.onEvent(ev); if (st.summary) { st.summary.counts[ev.kind] = (st.summary.counts[ev.kind] || 0) + 1; st.summary.total++; } refreshSoon(); });
    ctx.on('chat-cleared', () => { tl?.reload(); loadSummary(); });
    const refreshSoon = debounce(loadSummary, 3000);
    ctx.onRoute((sub, query) => tabsEl.show(query.get('tab') === 'audit' ? 'audit' : 'timeline'));
    loadSummary();
    return () => { st.gone = true; tabsEl.destroy(); };
  },
};
