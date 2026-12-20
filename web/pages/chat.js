// Chat: the server's chat like a messaging app. Player messages with faces, joins/deaths/advancements inline,
// day separators, sticky scroll, and a composer that broadcasts as the server (styled /tellraw or plain /say),
// whispers to one player and autocompletes @mentions of online players.
import { h, clear, icon, btn, iconBtn, toast, menu, modal, empty, skeleton, head, seg, dateTime, switchEl, debounce, plural, useCss } from '/js/ui.js';
import { usePeopleCss, eventText, kindIcon, dayLabel, hhmm, playerLink, MC_COLORS } from '/js/people.js';

const CHAT_KINDS = ['chat', 'say', 'whisper'];
const SYSTEM_KINDS = ['join', 'leave', 'death', 'advancement', 'kick', 'ban', 'start', 'stop', 'crash'];
const GROUP_MS = 5 * 60e3;
const STYLE_KEY = 'spawnpoint:chat-style';
const DAY_MS = 86400e3;
const CLEAR_RANGES = [
  { value: 0, label: 'Any age' },
  { value: DAY_MS, label: '1 day' },
  { value: 7 * DAY_MS, label: '1 week' },
  { value: 30 * DAY_MS, label: '1 month' },
];

export default {
  async mount(el, ctx) {
    usePeopleCss(); useCss('/css/pages/chat.css');
    el.classList.add('full', 'pp', 'pg-chat');
    const st = {
      events: [], ids: new Set(), next: null, more: false, loadingOlder: false, filter: localStorage.getItem('spawnpoint:chat-filter') || 'all',
      to: null, unseen: 0, style: { mode: 'styled', color: 'white', bold: false, italic: false, prefix: 'Server', ...JSON.parse(localStorage.getItem(STYLE_KEY) || '{}') },
    };
    const kinds = () => (st.filter === 'chat' ? CHAT_KINDS : [...CHAT_KINDS, ...SYSTEM_KINDS]);

    // ---------- layout ----------
    const list = h('div.chat-list');
    const scroller = h('div.chat-scroll', { role: 'log', 'aria-live': 'polite' }, list);
    const pill = h('button.new-pill.hidden', { type: 'button', onclick: () => toBottom(true) }, icon('arrowDown'), h('span'));
    const filterSeg = seg([{ value: 'chat', label: 'Chat only', icon: 'chat' }, { value: 'all', label: 'Everything', icon: 'list' }], st.filter, (v) => { st.filter = v; localStorage.setItem('spawnpoint:chat-filter', v); reload(); });
    const onlineCount = h('span.badge.green');
    const peopleBtn = btn('', { icon: 'users', kind: 'ghost', title: 'Online players', onclick: (e) => peopleMenu(e.currentTarget) });
    peopleBtn.classList.add('people-btn');
    const clearBtn = iconBtn('trash', 'Clear chat history', () => clearHistory());

    const input = h('input.input.chat-input', { placeholder: 'Message everyone…', maxLength: 1000, autocomplete: 'off', spellcheck: true, 'aria-label': 'Message' });
    const toChip = h('button.to-chip', { type: 'button', onclick: (e) => targetMenu(e.currentTarget) });
    const styleBtn = btn('', { icon: 'palette', kind: 'ghost', title: 'Message style', onclick: (e) => stylePopover(e.currentTarget) });
    const sendBtn = btn('Send', { icon: 'send', kind: 'primary', onclick: () => send() });
    const mentionBox = h('div.mention-box.hidden', { role: 'listbox' });
    const offlineNote = h('div.composer-note.hidden');
    const composer = h('div.composer', offlineNote, h('div.composer-row', toChip, h('div.grow.input-holder', input, mentionBox), styleBtn, sendBtn));
    const side = h('aside.card.chat-side');

    el.append(h('div.chat-layout',
      h('section.card.chat-main',
        h('div.chat-bar', filterSeg, h('span.grow'), onlineCount, peopleBtn, clearBtn),
        h('div.chat-body', scroller, pill),
        composer),
      side));

    // ---------- rendering ----------
    let last = null; // { day, player, kind, ts, group }
    function renderAll() {
      last = null;
      clear(list);
      if (!st.events.length) {
        list.append(empty('chat', st.filter === 'chat' ? 'No chat yet' : 'Nothing has happened yet', 'Messages show up here live. Say hi to your players below.'));
        return;
      }
      if (st.more) list.append(h('div.older', st.loadingOlder ? h('span.spinner') : btn('Load older messages', { size: 'sm', kind: 'ghost', icon: 'chevronUp', onclick: loadOlder })));
      for (const ev of st.events) list.append(...nodesFor(ev));
    }
    function nodesFor(ev) {
      const out = [];
      const day = new Date(ev.ts).toDateString();
      if (!last || last.day !== day) { out.push(h('div.day-sep', h('span', dayLabel(ev.ts)))); last = { day }; }
      if (CHAT_KINDS.includes(ev.kind)) {
        const who = ev.kind === 'chat' ? ev.player : ev.kind === 'say' ? `say:${ev.data?.from || ev.player || 'Server'}` : `whisper:${ev.player}`;
        if (last.group && last.who === who && ev.ts - last.ts < GROUP_MS) { last.group.querySelector('.bubbles').append(bubble(ev)); last.ts = ev.ts; return out; }
        const g = group(ev);
        out.push(g);
        Object.assign(last, { who, ts: ev.ts, group: g });
      } else {
        out.push(h(`div.sys.k-${ev.kind}`, { dataset: { id: ev.id } }, kindIcon(ev.kind), h('span.sys-text', eventText(ev, ctx.sid)), h('span.t', { 'data-tip': dateTime(ev.ts) }, hhmm(ev.ts))));
        last.group = null; last.who = null;
      }
      return out;
    }
    function group(ev) {
      const d = ev.data || {};
      let avatar; let name; let cls = '';
      if (ev.kind === 'chat') { avatar = h('a', { href: `/${ctx.sid}/players?p=${encodeURIComponent(ev.player)}`, 'aria-label': ev.player }, head(ev.player, 'lg')); name = playerLink(ctx.sid, ev.player); }
      else if (ev.kind === 'say') {
        const from = d.from === 'system' ? 'Server' : d.from || ev.player || 'Server';
        avatar = ev.player && from === ev.player ? head(ev.player, 'lg') : h('span.srv-av', icon('megaphone'));
        name = h('b.srv-name', from); cls = '.from-server';
      } else { avatar = h('span.srv-av.wh', icon('whisper')); name = h('span', h('b.srv-name', d.from || 'Server'), h('span.dim', ' whispered to '), playerLink(ctx.sid, ev.player)); cls = '.whisper'; }
      return h(`div.msg-group${cls}`, avatar, h('div.grow.min0', h('div.msg-meta', name, h('span.t', { 'data-tip': dateTime(ev.ts) }, hhmm(ev.ts)), d.via === 'dashboard' ? h('span.via', 'from spawnpoint') : d.unsigned ? h('span.via', { 'data-tip': 'Not signed by the player\'s Minecraft account (normal on offline-mode servers and with some mods)' }, 'unsigned') : null), h('div.bubbles', bubble(ev))));
    }
    function bubble(ev) {
      const d = ev.data || {};
      const style = {};
      if (d.color) { const c = MC_COLORS.find(([n]) => n === d.color); if (c && d.color !== 'white') style.color = c[1]; else if (d.color.startsWith('#')) style.color = d.color; }
      if (d.bold) style.fontWeight = '700';
      if (d.italic || ev.kind === 'whisper') style.fontStyle = 'italic';
      const text = h('span.bubble-text', { style }, d.emote ? h('i.dim', `* ${ev.player} `) : null, linkify(ev.text || '', ev));
      return h('div.bubble', { dataset: { id: ev.id }, title: new Date(ev.ts).toLocaleString() }, text);
    }
    // highlight @mentions of known players
    function linkify(text, ev) {
      const names = new Set([...(ctx.status?.players || []).map((p) => p.name), ...(ev.data?.mentions || [])]);
      if (!text.includes('@') || !names.size) return text;
      const re = new RegExp(`(@(?:${[...names].map((n) => n.replace(/[^\w]/g, '')).join('|')}))\\b`, 'gi');
      return text.split(re).map((s) => (re.test(s) ? ((re.lastIndex = 0), h('b.mention', s)) : s));
    }

    // ---------- scroll handling ----------
    const atBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
    function toBottom(smooth) { scroller.scrollTo({ top: scroller.scrollHeight, behavior: smooth ? 'smooth' : 'auto' }); st.unseen = 0; updatePill(); }
    function updatePill() { pill.classList.toggle('hidden', !st.unseen); pill.querySelector('span').textContent = `${st.unseen} new message${st.unseen === 1 ? '' : 's'}`; }
    scroller.addEventListener('scroll', debounce(() => {
      if (atBottom()) { st.unseen = 0; updatePill(); }
      if (scroller.scrollTop < 80 && st.more && !st.loadingOlder) loadOlder();
    }, 80));

    // ---------- data ----------
    async function reload() {
      st.events = []; st.ids.clear(); st.next = null; st.more = false;
      clear(list, h('div.chat-skel', skeleton(6, 16)));
      try {
        const r = await ctx.api.get(`/activity?kind=${kinds().join(',')}&limit=80`);
        st.events = r.items.reverse(); st.events.forEach((e) => st.ids.add(e.id)); st.next = r.next; st.more = r.more;
      } catch (e) { clear(list, empty('alert', "Couldn't load the chat", e.message)); return; }
      renderAll(); toBottom(false);
    }
    async function loadOlder() {
      if (!st.next || st.loadingOlder) return;
      st.loadingOlder = true;
      const prevH = scroller.scrollHeight; const prevTop = scroller.scrollTop;
      try {
        const r = await ctx.api.get(`/activity?kind=${kinds().join(',')}&limit=80&before=${st.next}`);
        const older = r.items.reverse().filter((e) => !st.ids.has(e.id));
        older.forEach((e) => st.ids.add(e.id));
        st.events = [...older, ...st.events]; st.next = r.next; st.more = r.more;
      } catch (e) { toast.error(e.message); }
      st.loadingOlder = false;
      renderAll();
      scroller.scrollTop = scroller.scrollHeight - prevH + prevTop;
    }
    ctx.on('activity', (ev) => {
      if (!kinds().includes(ev.kind) || st.ids.has(ev.id)) return;
      const stick = atBottom();
      st.ids.add(ev.id); st.events.push(ev);
      if (st.events.length === 1) renderAll(); else list.append(...nodesFor(ev));
      if (stick) toBottom(false); else { st.unseen++; updatePill(); }
    });

    ctx.on('chat-cleared', () => reload());

    // ---------- clear history ----------
    function clearHistory() {
      let range = 0; let seq = 0;
      const summary = h('div.clear-summary');
      const okBtn = btn('Delete', { kind: 'danger solid', icon: 'trash' });
      const refresh = async () => {
        const my = ++seq;
        okBtn.disabled = true;
        clear(summary, h('span.spinner'));
        try {
          const r = await ctx.api.get(`/chat/history?olderThan=${range}`);
          if (my !== seq) return;
          clear(summary, r.count
            ? [h('b', plural(r.count, 'message')), h('span.muted', range ? ` of ${r.total} will be deleted, the newest from ${dateTime(r.before)}.` : ' will be deleted.')]
            : h('span.muted', r.total ? `Nothing that old: all ${plural(r.total, 'message')} are newer.` : 'There is no chat to delete.'));
          okBtn.disabled = !r.count;
          okBtn.lastChild.textContent = r.count ? `Delete ${plural(r.count, 'message')}` : 'Delete';
        } catch (e) { if (my === seq) clear(summary, h('span.err', e.message)); }
      };
      const m = modal({
        title: 'Clear chat history', icon: 'trash',
        body: h('div.col.clear-chat', { style: { gap: '14px' } },
          h('div.field', h('span.label-text', 'Delete messages older than'), seg(CLEAR_RANGES, range, (v) => { range = v; refresh(); })),
          summary,
          h('ul.small.muted.clear-notes',
            h('li', 'Removes player chat, /say and whispers from spawnpoint for this server', ctx.status?.profile?.name ? ` (profile ${ctx.status.profile.name})` : '', '. It can\'t be undone.'),
            h('li', 'Joins, deaths, advancements and playtime stay.'),
            h('li', 'Deleted messages are not read back in from the server\'s log files. Those files on the server keep their copy.'))),
        foot: (close) => {
          okBtn.onclick = async () => {
            okBtn.classList.add('loading');
            try {
              const r = await ctx.api.del(`/chat/history?olderThan=${range}`);
              toast.ok(r.deleted ? `Deleted ${plural(r.deleted, 'message')}` : 'Nothing to delete');
              close(true);
            } catch (e) { toast.error(e.message); } finally { okBtn.classList.remove('loading'); }
          };
          return [btn('Cancel', { kind: 'ghost', onclick: () => close(false) }), okBtn];
        },
      });
      m.el.classList.add('pg-chat-clear');
      refresh();
    }

    // ---------- people (side panel) ----------
    function renderSide() {
      const players = ctx.status?.players || [];
      onlineCount.textContent = `${players.length} online`;
      clear(side, h('div.card-head', icon('users'), h('h2', 'Online'), h('span.badge', String(players.length))),
        players.length ? h('div.side-list', players.map((p) => h('div.side-p', { class: st.to === p.name ? 'on' : '' },
          head(p.name, ''), h('a.grow.ellipsis', { href: `/${ctx.sid}/players?p=${encodeURIComponent(p.name)}` }, p.name),
          iconBtn('at', `Mention ${p.name}`, () => mention(p.name)),
          iconBtn('whisper', `Whisper to ${p.name}`, () => setTarget(p.name)))))
          : h('div.side-empty', icon('users'), h('p', ctx.status?.service?.state === 'active' ? 'Nobody is online right now.' : 'The server is offline.')),
        h('div.side-tips', h('div.small.dim', 'Tips'),
          h('p.small.muted', h('kbd', '@'), ' mentions a player (highlighted and pinged in game).'),
          h('p.small.muted', h('kbd', 'Enter'), ' sends. Pick a person under ', h('b', 'To'), ' to whisper; only they see it.')));
    }
    function peopleMenu(anchor) {
      const players = ctx.status?.players || [];
      menu(anchor, players.length ? [{ label: 'Online', group: true }, ...players.flatMap((p) => [{ label: `Whisper to ${p.name}`, icon: 'whisper', onclick: () => setTarget(p.name) }, { label: `Mention ${p.name}`, icon: 'at', onclick: () => mention(p.name) }])] : [{ label: 'Nobody is online', disabled: true }]);
    }
    function mention(name) { const v = input.value; input.value = `${v}${v && !v.endsWith(' ') ? ' ' : ''}@${name} `; input.focus(); }

    // ---------- composer ----------
    function setTarget(name) { st.to = name; renderComposer(); renderSide(); input.focus(); }
    function targetMenu(anchor) {
      const players = ctx.status?.players || [];
      menu(anchor, [{ label: 'Send to', group: true }, { label: 'Everyone', icon: 'megaphone', hint: st.to ? '' : 'current', onclick: () => setTarget(null) },
        ...(players.length ? ['-', { label: 'Whisper to…', group: true }, ...players.map((p) => ({ label: p.name, icon: 'whisper', hint: st.to === p.name ? 'current' : '', onclick: () => setTarget(p.name) }))] : [])]);
    }
    function renderComposer() {
      const running = ctx.status?.service?.state === 'active';
      if (st.to && !(ctx.status?.players || []).some((p) => p.name === st.to)) st.to = null;
      clear(toChip, st.to ? [head(st.to, 'sm'), h('span', st.to)] : [icon('megaphone'), h('span', 'Everyone')], icon('chevronDown'));
      toChip.classList.toggle('whisper', !!st.to);
      input.placeholder = st.to ? `Whisper to ${st.to}…` : st.style.mode === 'say' ? 'Message everyone (/say)…' : `Message everyone as [${st.style.prefix || 'Server'}]…`;
      input.disabled = sendBtn.disabled = !running;
      offlineNote.classList.toggle('hidden', running);
      offlineNote.textContent = running ? '' : 'The server is offline. Start it to chat with players.';
      styleBtn.classList.toggle('styled', st.style.mode === 'styled' && (st.style.color !== 'white' || st.style.bold || st.style.italic));
    }
    async function send() {
      const text = input.value.trim();
      if (!text) return;
      sendBtn.classList.add('loading');
      try {
        await ctx.api.post('/chat', { text, to: st.to, mode: st.style.mode, color: st.style.color, bold: st.style.bold, italic: st.style.italic, prefix: st.style.prefix });
        input.value = ''; hideMentions();
        toBottom(true);
      } catch (e) { toast.error(e.message); } finally { sendBtn.classList.remove('loading'); input.focus(); }
    }
    function stylePopover(anchor) {
      document.querySelector('.chat-style-pop')?.remove();
      const save = () => { localStorage.setItem(STYLE_KEY, JSON.stringify(st.style)); renderComposer(); renderPreview(); };
      const preview = h('div.style-preview');
      const renderPreview = () => {
        const c = MC_COLORS.find(([n]) => n === st.style.color)?.[1] || '#fff';
        clear(preview, st.style.mode === 'say' ? [h('span', { style: { color: '#fff' } }, '[Rcon] '), h('span', { style: { color: '#fff' } }, 'Hello everyone!')]
          : [st.style.prefix ? h('span', { style: { color: '#ffaa00' } }, `[${st.style.prefix}] `) : null, h('span', { style: { color: c, fontWeight: st.style.bold ? 700 : 400, fontStyle: st.style.italic ? 'italic' : 'normal' } }, 'Hello everyone!')]);
      };
      const prefix = h('input.input.sm', { value: st.style.prefix, maxLength: 24, placeholder: 'Server', oninput: () => { st.style.prefix = prefix.value.replace(/[[\]]/g, ''); save(); } });
      const swatches = h('div.swatches', MC_COLORS.map(([n, hex]) => h(`button.sw${st.style.color === n ? '.on' : ''}`, { type: 'button', style: { background: hex }, 'data-tip': n.replace(/_/g, ' '), 'aria-label': n, onclick: (e) => { st.style.color = n; swatches.querySelectorAll('.sw').forEach((b) => b.classList.remove('on')); e.currentTarget.classList.add('on'); save(); } })));
      const styledBits = h('div.col', { style: { gap: '12px' } },
        h('label.field', h('span.label-text', 'Name in front'), prefix),
        h('div.field', h('span.label-text', 'Colour'), swatches),
        h('div.row', h('label.row.small', switchEl(st.style.bold, (v) => { st.style.bold = v; save(); }), icon('bold'), 'Bold'), h('label.row.small', switchEl(st.style.italic, (v) => { st.style.italic = v; save(); }), icon('italic'), 'Italic')));
      const modeSeg = seg([{ value: 'styled', label: 'Styled' }, { value: 'say', label: 'Plain /say' }], st.style.mode, (v) => { st.style.mode = v; styledBits.classList.toggle('hidden', v === 'say'); save(); });
      styledBits.classList.toggle('hidden', st.style.mode === 'say');
      const pop = h('div.chat-style-pop.pp', h('div.col', { style: { gap: '14px' } },
        h('div.row.between', h('b', 'Message style'), iconBtn('x', 'Close', () => close())),
        modeSeg, styledBits,
        h('div.field', h('span.label-text', 'How it looks in game'), preview),
        h('p.small.dim', 'Plain /say shows as [Rcon] in game. Whispers always use the styled look.')));
      renderPreview();
      document.body.append(pop);
      const r = anchor.getBoundingClientRect();
      pop.style.left = `${Math.max(8, Math.min(r.right - pop.offsetWidth, innerWidth - pop.offsetWidth - 8))}px`;
      pop.style.top = `${Math.max(8, r.top - pop.offsetHeight - 8)}px`;
      const off = (e) => { if (!pop.contains(e.target) && e.target !== anchor && !anchor.contains(e.target)) close(); };
      const esc = (e) => { if (e.key === 'Escape') close(); };
      function close() { pop.remove(); document.removeEventListener('mousedown', off); document.removeEventListener('keydown', esc); }
      setTimeout(() => { document.addEventListener('mousedown', off); document.addEventListener('keydown', esc); });
    }

    // @mention autocomplete
    let mIdx = 0; let mItems = [];
    function hideMentions() { mentionBox.classList.add('hidden'); mItems = []; }
    function updateMentions() {
      const pos = input.selectionStart ?? input.value.length;
      const m = input.value.slice(0, pos).match(/(^|\s)@(\w{0,16})$/);
      if (!m) return hideMentions();
      const q = m[2].toLowerCase();
      mItems = (ctx.status?.players || []).map((p) => p.name).filter((n) => n.toLowerCase().startsWith(q)).slice(0, 8);
      if (!mItems.length) return hideMentions();
      mIdx = Math.min(mIdx, mItems.length - 1);
      clear(mentionBox, h('div.tiny.dim.mb-title', 'Mention'), mItems.map((n, i) => h(`button.mb-item${i === mIdx ? '.on' : ''}`, { type: 'button', role: 'option', onmousedown: (e) => { e.preventDefault(); pick(n); } }, head(n, 'sm'), n)));
      mentionBox.classList.remove('hidden');
    }
    function pick(name) {
      const pos = input.selectionStart ?? input.value.length;
      const before = input.value.slice(0, pos).replace(/@(\w{0,16})$/, `@${name} `);
      input.value = before + input.value.slice(pos);
      input.setSelectionRange(before.length, before.length);
      hideMentions();
    }
    input.addEventListener('input', () => { mIdx = 0; updateMentions(); });
    input.addEventListener('click', updateMentions);
    input.addEventListener('blur', () => setTimeout(hideMentions, 120));
    input.addEventListener('keydown', (e) => {
      if (mItems.length && !mentionBox.classList.contains('hidden')) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); mIdx = (mIdx + (e.key === 'ArrowDown' ? 1 : -1) + mItems.length) % mItems.length; updateMentions(); return; }
        if (e.key === 'Enter' || e.key === 'Tab') {
          // name already typed in full: Enter sends instead of just completing it
          const typed = (input.value.slice(0, input.selectionStart ?? input.value.length).match(/@(\w{0,16})$/) || [])[1] || '';
          const full = typed.toLowerCase() === mItems[mIdx].toLowerCase();
          e.preventDefault(); pick(mItems[mIdx]);
          if (!(full && e.key === 'Enter')) return;
          send(); return;
        }
        if (e.key === 'Escape') { hideMentions(); return; }
      }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
      if (e.key === 'Escape' && st.to) setTarget(null);
    });

    // ---------- lifecycle ----------
    let lastSig = '';
    ctx.on('status', () => { const sig = `${ctx.status?.service?.state}|${(ctx.status?.players || []).map((p) => p.name).join(',')}`; if (sig !== lastSig) { lastSig = sig; renderSide(); renderComposer(); } });
    renderSide(); renderComposer();
    await reload();
    setTimeout(() => input.focus(), 50);
    return () => { document.querySelector('.chat-style-pop')?.remove(); };
  },
};

