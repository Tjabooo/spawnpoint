// Access: who may join (whitelist), who runs commands (operators), who is kept out (bans, IP bans).
// /:sid/access?add=1 opens "Whitelist a player"; ?tab=ops|bans|ip opens that list.
import { h, clear, icon, btn, iconBtn, tabs, toast, confirm, modal, menu, empty, skeleton, callout, badge, field, copy, head, ago, dateTime, plural, seg, switchEl, debounce, useCss } from '/js/ui.js';

const OP_LEVELS = [
  { level: 1, name: 'Moderator', text: 'Can build inside spawn protection. No commands beyond what everyone has.' },
  { level: 2, name: 'Game master', text: 'Cheats and world tools: /gamemode, /give, /tp, /effect, /time, /weather, command blocks.' },
  { level: 3, name: 'Admin', text: 'Everything above plus moderation: /kick, /ban, /pardon, /op and /deop, /whitelist.' },
  { level: 4, name: 'Owner', text: 'Full control, including /stop, /save-all and the debug and profiling commands.' },
];
const DURATIONS = [{ value: '', label: 'Permanent' }, { value: '1h', label: '1 hour' }, { value: '1d', label: '1 day' }, { value: '7d', label: '7 days' }, { value: '30d', label: '30 days' }];
const VIA = {
  management: ['green', 'zap', 'Live', 'Changes apply instantly through the management API.'],
  commands: ['blue', 'terminal', 'Commands', 'Changes are sent as console commands to the running server.'],
  files: ['', 'fileText', 'Files', 'The server is stopped, so changes are written to its list files and apply on the next start.'],
};
const TABS = ['allowlist', 'ops', 'bans', 'ip'];

export default {
  async mount(el, ctx) {
    useCss('/css/pages/access.css');
    el.classList.add('pg-access');
    const st = { data: null, q: '', tab: TABS.includes(ctx.query.get('tab')) ? ctx.query.get('tab') : 'allowlist', gone: false };
    const online = () => new Set((ctx.status?.players || []).map((p) => p.name.toLowerCase()));

    const summary = h('p.muted');
    const addBtn = btn('Whitelist a player', { icon: 'userPlus', kind: 'primary', onclick: () => addFlow(st.tab) });
    const gate = h('div.acc-gate');
    const tabsHost = h('div');
    el.append(h('div.page-head', h('div.grow', summary), addBtn), gate, h('div.card.acc-card', tabsHost));

    async function load() {
      try { st.data = await ctx.api.get('/access'); } catch (e) { if (!st.data) { clear(tabsHost, empty('alert', 'Could not read the lists', e.message)); return; } }
      render();
    }

    function render() {
      const d = st.data; if (!d) return;
      const s = d.settings || {};
      summary.textContent = `${plural(d.allowlist.length, 'player')} whitelisted, ${plural(d.ops.length, 'operator')}, ${plural(d.bans.length + d.ipBans.length, 'ban')}.`;
      renderGate(d, s);
      const tabsEl = tabs([
        { id: 'allowlist', label: 'Whitelist', icon: 'shieldCheck', count: d.allowlist.length, render: (b) => listView(b, 'allowlist') },
        { id: 'ops', label: 'Operators', icon: 'crown', count: d.ops.length, render: (b) => listView(b, 'ops') },
        { id: 'bans', label: 'Bans', icon: 'ban', count: d.bans.length, render: (b) => listView(b, 'bans') },
        { id: 'ip', label: 'IP bans', icon: 'globe', count: d.ipBans.length, render: (b) => listView(b, 'ip') },
      ], { active: st.tab, onchange: (id) => { st.tab = id; setAddLabel(); } });
      clear(tabsHost, tabsEl);
      setAddLabel();
    }
    function setAddLabel() {
      const [label, ic] = { allowlist: ['Whitelist a player', 'userPlus'], ops: ['Make operator', 'crown'], bans: ['Ban a player', 'ban'], ip: ['Ban an IP', 'globe'] }[st.tab];
      const nb = btn(label, { icon: ic, kind: st.tab === 'bans' || st.tab === 'ip' ? 'danger' : 'primary', onclick: () => addFlow(st.tab) });
      addBtn.replaceChildren(...nb.childNodes); addBtn.className = nb.className;
    }

    // ---------- whitelist on/off + enforce ----------
    function renderGate(d, s) {
      const [vc, vi, vl, vt] = VIA[d.via] || VIA.files;
      const on = !!s.useAllowlist;
      const openWarn = !on ? callout(s.onlineMode ? 'warn' : 'err', 'alert', s.onlineMode ? 'Anyone can join' : 'Anyone can join, under any name',
        s.onlineMode ? ' The whitelist is off, so anyone who knows the address can join.' : ' The whitelist is off and the server runs in offline mode: people can join with any name, including an operator\'s, without a Minecraft account check.') : null;
      clear(gate,
        h('div.card.gate-card',
          h(`div.gate-ic${on ? '.on' : ''}`, icon(on ? 'shieldCheck' : 'shieldOff')),
          h('div.grow.min0',
            h('div.gate-title', on ? 'Whitelist is on' : 'Whitelist is off', h(`span.badge.${vc || 'dim'}`, { title: vt }, icon(vi), vl)),
            h('div.sub', on ? 'Only players on the whitelist can join.' : 'The whitelist is ignored; everyone who is not banned can join.')),
          switchEl(on, async (v) => {
            if (!v && !(await confirm({ title: 'Turn off the whitelist?', icon: 'shieldOff', danger: true, confirm: 'Turn off',
              message: h('div', h('p', 'Anyone who knows the address will be able to join.'), !s.onlineMode ? callout('err', 'alert', 'Offline mode', ' This server does not check Minecraft accounts, so people could also join as you or any operator.') : null) }))) throw new Error('Kept the whitelist on');
            await ctx.api.put('/access/settings', { useAllowlist: v });
            toast.ok(v ? 'Whitelist turned on' : 'Whitelist turned off'); await load();
          })),
        h('div.card.gate-card.small-card',
          h('div.grow.min0',
            h('div.gate-title', 'Kick players who are not whitelisted'),
            h('div.sub', 'When the whitelist changes, anyone online who is no longer on it is removed right away.')),
          switchEl(!!s.enforceAllowlist, async (v) => { const r = await ctx.api.put('/access/settings', { enforceAllowlist: v }); toast.ok(v ? 'Enforcement on' : 'Enforcement off', { sub: r?.restart ? 'Applies after a restart' : undefined }); await load(); }, { disabled: !on })),
        openWarn);
    }

    // ---------- lists ----------
    function listView(body, kind) {
      const d = st.data;
      const rows = { allowlist: d.allowlist, ops: d.ops, bans: d.bans, ip: d.ipBans }[kind];
      const search = h('input.input', { type: 'search', placeholder: kind === 'ip' ? 'Search IPs' : 'Search names', value: st.q, autocomplete: 'off', spellcheck: false });
      const list = h('div.acc-list');
      const draw = () => {
        const q = st.q.toLowerCase();
        const items = rows.filter((r) => !q || (r.name || r.ip || '').toLowerCase().includes(q) || (r.reason || '').toLowerCase().includes(q))
          .sort((a, b) => kind === 'ops' ? b.level - a.level || a.name.localeCompare(b.name) : (kind === 'bans' || kind === 'ip') ? (b.created || 0) - (a.created || 0) : (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' }));
        if (!rows.length) return clear(list, emptyFor(kind));
        if (!items.length) return clear(list, h('div.acc-none', `Nothing matches "${st.q}".`));
        clear(list, items.map((r) => rowFor(kind, r)));
      };
      search.addEventListener('input', debounce(() => { st.q = search.value.trim(); draw(); }, 100));
      clear(body, rows.length > 6 ? h('div.acc-tools', h('div.input-wrap.search.grow', icon('search'), search)) : null, list, footNote(kind));
      draw();
    }
    function emptyFor(kind) {
      const e = {
        allowlist: ['shieldCheck', 'Nobody is whitelisted', 'Add friends here before turning the whitelist on, or they will be turned away at the door.', 'Whitelist a player'],
        ops: ['crown', 'No operators', 'Operators can run commands in game. You can always run them from spawnpoint\'s console.', 'Make someone operator'],
        bans: ['ban', 'Nobody is banned', 'Banned players can\'t join, even if they are whitelisted.', null],
        ip: ['globe', 'No IP bans', 'An IP ban blocks every account that connects from that address.', null],
      }[kind];
      return empty(e[0], e[1], e[2], e[3] ? btn(e[3], { icon: 'plus', onclick: () => addFlow(kind) }) : null);
    }
    function footNote(kind) {
      if (kind === 'ops') return h('p.acc-foot', icon('info'), `Plain /op gives level ${st.data.settings?.opLevel || 4} (op-permission-level in server.properties). Click a level to change it.`);
      if (kind === 'ip') return h('p.acc-foot', icon('info'), 'You can ban by player name too: spawnpoint uses the last address that player joined from.');
      return null;
    }

    function who(r, extra) {
      const on = online().has((r.name || '').toLowerCase());
      return h('div.acc-who',
        h('a.acc-face', { href: `/${ctx.sid}/players?p=${encodeURIComponent(r.name)}` }, head(r.name || r.uuid, 'lg'), on ? h('i.on-dot', { title: 'Online' }) : null),
        h('div.min0',
          h('div.acc-name', h('a', { href: `/${ctx.sid}/players?p=${encodeURIComponent(r.name)}` }, r.name || 'Unknown'), extra),
          r.uuid ? h('button.acc-uuid', { type: 'button', title: 'Copy UUID', onclick: () => copy(r.uuid, 'UUID copied') }, r.uuid) : null));
    }

    function rowFor(kind, r) {
      if (kind === 'allowlist') {
        const isOp = st.data.ops.find((o) => o.name?.toLowerCase() === r.name?.toLowerCase());
        const banned = st.data.bans.find((o) => o.name?.toLowerCase() === r.name?.toLowerCase());
        return h('div.acc-row', who(r, [isOp ? badge(`Op ${isOp.level}`, 'gold', 'crown') : null, banned ? badge('Banned', 'red') : null]),
          h('div.acc-acts', moreBtn(r.name, 'allowlist'), removeBtn('Remove', () => removeFrom('allowlist', r.name))));
      }
      if (kind === 'ops') {
        const lv = OP_LEVELS.find((l) => l.level === r.level) || OP_LEVELS[3];
        const lvBtn = h('button.lv-chip', { type: 'button', title: 'Change level', onclick: (e) => levelMenu(e.currentTarget, r) }, h('b', String(r.level)), lv.name, icon('chevronDown'));
        return h('div.acc-row', who(r, r.bypassesPlayerLimit ? badge('Skips player limit', '', 'users') : null),
          h('div.acc-acts', lvBtn, removeBtn('Remove op', () => removeFrom('ops', r.name))));
      }
      const meta = h('div.ban-meta',
        r.reason ? h('div.ban-reason', `“${r.reason}”`) : null,
        h('div.tiny.dim', [r.created ? `Banned ${ago(r.created)}` : 'Banned', r.source ? ` by ${r.source}` : '', ' · ',
          r.expires ? h('span', { title: dateTime(r.expires) }, r.expires < Date.now() ? 'expired' : `until ${dateTime(r.expires)}`) : 'permanent']));
      if (kind === 'bans') return h('div.acc-row.ban', who(r), meta, h('div.acc-acts', removeBtn('Unban', () => removeFrom('bans', r.name))));
      return h('div.acc-row.ban', h('div.acc-who', h('div.ip-ic', icon('globe')), h('div.min0', h('div.acc-name.mono', r.ip))), meta,
        h('div.acc-acts', removeBtn('Unban', () => removeFrom('ip', r.ip))));
    }
    function removeBtn(label, fn) { return btn(label, { kind: 'ghost', size: 'sm', onclick: fn }); }
    function moreBtn(name, from) {
      return iconBtn('more', 'More', (e) => menu(e.currentTarget, [
        { label: 'Open player', icon: 'user', onclick: () => ctx.navigate(`players?p=${encodeURIComponent(name)}`) },
        { label: 'Make operator', icon: 'crown', onclick: () => opFlow(name) },
        { label: 'Ban', icon: 'ban', danger: true, onclick: () => banFlow(name) },
      ]), { kind: 'ghost', size: 'sm' });
    }

    async function removeFrom(kind, name) {
      const t = {
        allowlist: [`Remove ${name} from the whitelist?`, 'They won\'t be able to join while the whitelist is on.', 'Remove', `/access/allowlist/${encodeURIComponent(name)}`, `${name} removed from the whitelist`],
        ops: [`Remove ${name} as operator?`, 'They keep playing but can no longer run commands.', 'Remove op', `/access/ops/${encodeURIComponent(name)}`, `${name} is no longer an operator`],
        bans: [`Unban ${name}?`, 'They can join again (if the whitelist lets them).', 'Unban', `/access/bans/${encodeURIComponent(name)}`, `${name} unbanned`],
        ip: [`Unban ${name}?`, 'Connections from this address are allowed again.', 'Unban', `/access/ip-bans/${encodeURIComponent(name)}`, `${name} unbanned`],
      }[kind];
      if (!(await confirm({ title: t[0], message: t[1], confirm: t[2], danger: kind === 'allowlist' || kind === 'ops' }))) return;
      const r = await ctx.api.del(t[3]);
      toast.ok(t[4], { sub: viaSub(r?.via) }); await load();
    }
    const viaSub = (via) => via === 'files' ? 'Saved to the list file; applies when the server starts' : undefined;

    function levelMenu(anchor, r) {
      menu(anchor, [{ label: 'Operator level', group: true }, ...OP_LEVELS.map((l) => ({
        label: `${l.level} · ${l.name}`, icon: l.level === r.level ? 'check' : null, hint: l.level === r.level ? 'current' : '',
        onclick: async () => { if (l.level === r.level) return; try { await ctx.api.post('/access/ops', { name: r.name, level: l.level, bypassesPlayerLimit: r.bypassesPlayerLimit }); toast.ok(`${r.name} is now level ${l.level}`); load(); } catch (e) { toast.error(e.message); } },
      })), { label: r.bypassesPlayerLimit ? 'Stop skipping the player limit' : 'Let them skip the player limit', icon: 'users',
        onclick: async () => { try { await ctx.api.post('/access/ops', { name: r.name, level: r.level, bypassesPlayerLimit: !r.bypassesPlayerLimit }); load(); } catch (e) { toast.error(e.message); } } }]);
    }

    // ---------- add flows ----------
    function addFlow(kind) { ({ allowlist: allowFlow, ops: opFlow, bans: banFlow, ip: ipFlow })[kind](''); }

    // name box with a live Mojang lookup and a preview card
    function lookupBox(initial, { onChange, purpose }) {
      const input = h('input.input', { placeholder: 'Minecraft name', value: initial || '', maxLength: 16, autocomplete: 'off', spellcheck: false, autofocus: true });
      const prev = h('div.lk-prev.idle', h('div.lk-face', head(null, 'xl')), h('div.min0', h('div.lk-name.dim', 'Type a name'), h('div.tiny.dim', 'The account is looked up as you type.')));
      let seq = 0; let result = null;
      const run = debounce(async () => {
        const name = input.value.trim(); const my = ++seq;
        result = null; onChange?.(null);
        if (!name) return clear(prev, h('div.lk-face', head(null, 'xl')), h('div.min0', h('div.lk-name.dim', 'Type a name'), h('div.tiny.dim', 'The account is looked up as you type.')));
        if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) return clear(prev, h('div.lk-face', head(null, 'xl')), h('div.min0', h('div.lk-name', name), h('div.lk-line.err', icon('xCircle'), 'Names use letters, numbers and _ (up to 16).')));
        prev.classList.add('busy');
        try {
          const r = await ctx.api.get(`/access/lookup?name=${encodeURIComponent(name)}`);
          if (my !== seq) return;
          result = r; prev.classList.remove('busy', 'idle');
          const lines = [];
          if (r.exists) lines.push(h('div.lk-line.ok', icon('checkCircle'), r.offlineMode ? 'Minecraft account found (offline-mode server uses a name-based UUID)' : 'Minecraft account found'));
          else if (r.mojangError) lines.push(h('div.lk-line.warn', icon('alert'), `Could not reach Mojang (${r.mojangError}); using the name as typed`));
          else lines.push(h(`div.lk-line.${r.offlineMode ? 'warn' : 'err'}`, icon(r.offlineMode ? 'alert' : 'xCircle'), r.offlineMode ? 'No Mojang account with this name (fine on an offline-mode server)' : 'No Minecraft account has this name'));
          lines.push(h('div.lk-line', icon(r.seen ? 'logIn' : 'clock'), r.seen ? 'Has played here before' : 'Never joined this server'));
          if (purpose === 'allowlist' && r.whitelisted) lines.push(h('div.lk-line.warn', icon('info'), 'Already on the whitelist'));
          if (r.op != null) lines.push(h('div.lk-line', icon('crown'), `Operator, level ${r.op}`));
          if (r.banned) lines.push(h('div.lk-line.err', icon('ban'), 'Banned'));
          clear(prev, h('div.lk-face', head(r.exists ? r.name : r.uuid || r.name, 'xl')), h('div.min0', h('div.lk-name', r.name), h('div.lk-uuid.mono', r.uuid || ''), lines));
          onChange?.(r);
        } catch (e) {
          if (my !== seq) return;
          prev.classList.remove('busy');
          clear(prev, h('div.lk-face', head(null, 'xl')), h('div.min0', h('div.lk-name', name), h('div.lk-line.err', icon('xCircle'), e.message)));
        }
      }, 350);
      input.addEventListener('input', run);
      if (initial) run();
      return { el: h('div.lk', field('Player', input), prev), input, get result() { return result; } };
    }

    function allowFlow(initial) {
      let okBtn;
      const lk = lookupBox(initial, { purpose: 'allowlist', onChange: (r) => { okBtn.disabled = !r || r.whitelisted || (!r.exists && !r.offlineMode && !r.mojangError); } });
      const m = modal({
        title: 'Whitelist a player', icon: 'userPlus',
        body: h('div.acc-modal', lk.el, !st.data?.settings?.useAllowlist ? callout('info', 'info', 'The whitelist is off', ' They are added to the list, but it only matters once the whitelist is turned on.') : null),
        foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close() }), okBtn = btn('Add to whitelist', { kind: 'primary', icon: 'plus', disabled: true, onclick: async () => {
          const r = await ctx.api.post('/access/allowlist', { name: lk.input.value.trim() });
          toast.ok(`${r.name || lk.input.value.trim()} can join now`, { sub: viaSub(r?.via) }); close(); load();
        } })],
      });
      submitOnEnter(m, () => okBtn);
    }

    function opFlow(initial) {
      let okBtn; let level = st.data?.settings?.opLevel || 4; let bypass = false;
      const lk = lookupBox(initial, { purpose: 'ops', onChange: (r) => { okBtn.disabled = !r; } });
      const cards = h('div.lv-cards');
      const drawCards = () => clear(cards, OP_LEVELS.map((l) => h(`button.lv-card${l.level === level ? '.on' : ''}`, { type: 'button', onclick: () => { level = l.level; drawCards(); } },
        h('div.lv-top', h('b.lv-num', String(l.level)), h('span', l.name), l.level === (st.data?.settings?.opLevel || 4) ? h('span.tiny.dim', 'default') : null), h('div.lv-text', l.text))));
      drawCards();
      const by = switchEl(false, (v) => { bypass = v; });
      const m = modal({
        title: 'Make operator', icon: 'crown', wide: true,
        body: h('div.acc-modal.op-modal', lk.el,
          h('div.field', h('label', 'Permission level'), cards),
          h('label.row.by-row', by, h('div', h('div', 'Can join when the server is full'), h('div.tiny.dim', 'Skips max-players for this operator.')))),
        foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close() }), okBtn = btn('Make operator', { kind: 'primary', icon: 'crown', disabled: true, onclick: async () => {
          const r = await ctx.api.post('/access/ops', { name: lk.input.value.trim(), level, bypassesPlayerLimit: bypass });
          toast.ok(`${r.name} is an operator (level ${r.level})`, { sub: viaSub(r?.via) }); close(); load();
        } })],
      });
      submitOnEnter(m, () => okBtn);
    }

    function banFlow(initial) {
      let okBtn; let dur = '';
      const lk = lookupBox(initial, { purpose: 'bans', onChange: (r) => { okBtn.disabled = !r || r.banned; } });
      const reason = h('input.input', { placeholder: 'Banned by an operator.', maxLength: 256 });
      const m = modal({
        title: 'Ban a player', icon: 'ban',
        body: h('div.acc-modal', lk.el, field('Reason', reason, 'Shown to them when they try to join.'), field('How long', seg(DURATIONS, dur, (v) => { dur = v; }))),
        foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close() }), okBtn = btn('Ban', { kind: 'danger solid', icon: 'ban', disabled: true, onclick: async () => {
          const r = await ctx.api.post('/access/bans', { name: lk.input.value.trim(), reason: reason.value.trim(), expires: dur || undefined });
          toast.ok(`${r.name} is banned`, { sub: viaSub(r?.via) }); close(); load();
        } })],
      });
      submitOnEnter(m, () => okBtn);
    }

    function ipFlow(initial) {
      let dur = '';
      const target = h('input.input.mono', { placeholder: '203.0.113.7 or a player name', value: initial || '', autocomplete: 'off', spellcheck: false, autofocus: true });
      const reason = h('input.input', { placeholder: 'Banned by an operator.', maxLength: 256 });
      const okBtn = btn('Ban address', { kind: 'danger solid', icon: 'globe', onclick: async () => {
        const r = await ctx.api.post('/access/ip-bans', { ip: target.value.trim(), reason: reason.value.trim(), expires: dur || undefined });
        toast.ok(`${r.ip} is banned`, { sub: viaSub(r?.via) }); m.close(); load();
      } });
      const m = modal({
        title: 'Ban an IP address', icon: 'globe',
        body: h('div.acc-modal', field('Address or player', target, 'A player name bans the address they last joined from, and kicks everyone online from it.'),
          field('Reason', reason), field('How long', seg(DURATIONS, dur, (v) => { dur = v; }))),
        foot: (close) => [btn('Cancel', { kind: 'ghost', onclick: () => close() }), okBtn],
      });
      submitOnEnter(m, () => okBtn);
    }

    function submitOnEnter(m, getBtn) {
      m.el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') { const b = getBtn(); if (b && !b.disabled) { e.preventDefault(); b.click(); } } });
    }

    clear(tabsHost, h('div.acc-skel', skeleton(5, 18)));
    ctx.on('access', () => load());
    let lastOn = '';
    ctx.on('status', () => { const sig = (ctx.status?.players || []).map((p) => p.name).join(',') + ctx.status?.service?.state; if (sig !== lastOn) { lastOn = sig; if (st.data) render(); } });
    await load();
    if (ctx.query.get('add') === '1') { addFlow(st.tab); history.replaceState(history.state, '', location.pathname + (st.tab !== 'allowlist' ? `?tab=${st.tab}` : '')); }
    return () => { st.gone = true; };
  },
};
