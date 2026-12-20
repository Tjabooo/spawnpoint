// Overview: the landing page. Hero (name, MOTD, address, state), live stat tiles with sparklines, who's online,
// recent activity, quick actions and a health checklist that only lists what's missing.
import { h, clear, icon, btn, toast, prompt, menu, copy, empty, skeleton, callout, badge, bytes, duration, ago, num, plural, mcText, head, sparkline, useCss, meter } from '/js/ui.js';

export default {
  async mount(el, ctx) {
    useCss('/css/pages/overview.css');
    el.classList.add('pg-overview');
    const offs = [];
    const S = () => ctx.status || {};

    // ---------- layout ----------
    const heroEl = h('section.card.ov-hero');
    const tilesEl = h('section.ov-tiles');
    const playersEl = h('div.card.ov-players');
    const activityEl = h('div.card.ov-activity');
    const actionsEl = h('div.card.ov-actions');
    const healthEl = h('div.ov-health');
    el.append(heroEl, tilesEl, h('div.ov-grid', h('div.col.ov-main', playersEl, activityEl), h('div.col.ov-side', actionsEl, healthEl)));

    // ---------- hero ----------
    let overview = null; let iconOk = null;
    const iconImg = h('img.ov-icon-img', { alt: '', draggable: false, onload: () => { iconOk = true; iconWrap.classList.add('has'); }, onerror: () => { iconOk = false; iconWrap.classList.remove('has'); } });
    iconImg.src = `${ctx.api.base}/settings/icon?t=${Date.now()}`;
    const iconWrap = h('div.ov-icon', iconImg, h('div.ov-icon-fallback', icon('server')));
    function stateOf(st) {
      const sv = st.service?.state;
      if (st.busy) return { key: 'busy', label: st.busy, dot: 'orange pulse' };
      if (sv === 'unreachable') return { key: 'unreachable', label: 'Host unreachable', dot: 'red' };
      if (sv === 'activating' || (sv === 'active' && !st.online)) return { key: 'starting', label: 'Starting', dot: 'gold pulse' };
      if (sv === 'deactivating') return { key: 'stopping', label: 'Stopping', dot: 'gold pulse' };
      if (sv === 'active') return { key: 'online', label: st.paused ? 'Online · idle' : 'Online', dot: 'green' };
      if (sv === 'failed') return { key: 'crashed', label: 'Crashed', dot: 'red' };
      if (sv === 'unknown' || !sv) return { key: 'unknown', label: 'Checking…', dot: '' };
      return { key: 'offline', label: 'Offline', dot: 'red' };
    }
    let startProgress = null;
    function renderHero() {
      const st = S(); const s = stateOf(st);
      heroEl.className = `card ov-hero state-${s.key}`;
      const addr = st.address;
      const motd = st.motd != null && st.motd !== '' ? mcText(st.motd.replace(/\\n/g, '\n'), 'mc ov-motd') : h('span.ov-motd.dim', 'No MOTD set');
      const facts = h('div.ov-facts',
        addr ? h('button.ov-addr', { type: 'button', 'data-tip': 'Copy the address players type in Minecraft', onclick: () => copy(addr, 'Address copied') }, icon('globe'), h('span', addr), icon('copy')) : null,
        st.version ? badge(`Minecraft ${st.version}`, '', 'tag') : null,
        st.hostLabel ? badge(st.hostLabel, '', 'server') : null,
        overview?.public === false && !addr ? badge('Local only', '') : null);
      // right side: state + main action
      const sv = st.service?.state;
      const running = sv === 'active' || sv === 'activating';
      const right = h('div.ov-state');
      right.append(h('div.ov-state-line', h(`span.dot${s.dot ? '.' + s.dot.split(' ').join('.') : ''}`), h('b', s.label)));
      if (s.key === 'online' && st.service?.since) right.append(h('div.ov-uptime', { 'data-tip': `Since ${new Date(st.service.since).toLocaleString()}` }, `Up ${duration(Date.now() - st.service.since, { parts: 2 })}`));
      if (s.key === 'starting') right.append(h('div.ov-uptime', startProgress || 'Loading the world…'));
      if (!running && sv !== 'deactivating' && sv !== 'unreachable') {
        right.append(btn('Start server', { icon: 'play', kind: 'primary lg', disabled: !!st.busy, onclick: async () => { await ctx.api.power('start'); toast('Starting…', { sub: 'This usually takes 10–60 seconds.' }); } }));
      } else if (s.key === 'online') {
        right.append(h('div.row.ov-hero-btns',
          btn('Console', { icon: 'terminal', size: 'sm', onclick: () => ctx.navigate('console') }),
          btn('Players', { icon: 'users', size: 'sm', onclick: () => ctx.navigate('players') })));
      }
      const crash = !running && overview?.crash;
      const crashBox = crash && (crash.crashed || crash.report) ? crashCallout(crash) : null;
      clear(heroEl,
        h('div.ov-hero-main', iconWrap, h('div.ov-hero-text', h('h1.ellipsis', st.name || ctx.sid), h('div.ov-motd-wrap', motd), facts), right),
        crashBox,
        st.pendingRestart ? h('div.ov-pending', icon(st.pendingRestart.mode === 'empty' ? 'hourglass' : 'clock'),
          h('span', st.pendingRestart.mode === 'empty' ? 'Restart scheduled for when the last player leaves' : `Restarting in ${duration(st.pendingRestart.at - Date.now(), { short: true })}`),
          btn('Cancel', { size: 'sm', kind: 'ghost', onclick: () => ctx.api.post('/power/schedule', { mode: 'cancel' }).then(() => toast('Scheduled restart cancelled')) })) : null);
    }
    function crashCallout(c) {
      const title = c.report ? 'The server crashed' : c.crashed ? 'The server stopped unexpectedly' : 'Last stop';
      const reason = c.report?.description ? `${c.report.description}${c.report.exception ? `: ${c.report.exception}` : ''}` : c.lines?.at(-1) || (c.status ? `Java exited with code ${c.status}` : null);
      return callout('danger', 'alert', title,
        h('div', reason ? h('div.mono.small.ov-crash-reason', reason) : 'No error message was logged.',
          c.exitedAt ? h('div.small.dim', `Stopped ${ago(c.exitedAt)}`) : null,
          h('div.row.wrap', { style: { marginTop: '8px' } },
            btn('Read the log', { size: 'sm', icon: 'fileText', onclick: () => ctx.navigate('console/files') }),
            c.report ? btn('Open crash report', { size: 'sm', icon: 'file', onclick: () => ctx.navigate(`files?path=${encodeURIComponent(c.report.file)}`) }) : null)));
    }

    // ---------- stat tiles ----------
    const series = { t: [], tps: [], mspt: [], players: [], cpu: [], rss: [] };
    let disk = null; let cores = null;
    const tile = (key, ic, label) => {
      const value = h('div.value'); const foot = h('div.foot'); const spark = h('div.ov-spark'); const extra = h('div.ov-extra');
      const el2 = h(`div.card.stat.ov-tile.t-${key}`, h('div.label', icon(ic), label), value, extra, spark, foot);
      return { el: el2, value, foot, spark, extra };
    };
    const tiles = {
      players: tile('players', 'users', 'Players'), tps: tile('tps', 'gauge', 'TPS'), mspt: tile('mspt', 'clock', 'Tick time'),
      cpu: tile('cpu', 'cpu', 'CPU'), ram: tile('ram', 'memory', 'Memory'), disk: tile('disk', 'disk', 'World'),
    };
    tiles.players.el.classList.add('clickable'); tiles.players.el.addEventListener('click', () => ctx.navigate('players'));
    for (const k of ['tps', 'mspt', 'cpu', 'ram']) { tiles[k].el.classList.add('clickable'); tiles[k].el.addEventListener('click', () => ctx.navigate('performance')); }
    tilesEl.append(...Object.values(tiles).map((t) => t.el));
    const v = (n, unit) => [String(n), unit ? h('small', unit) : null];
    const health = (tps) => (tps == null ? '' : tps >= 19 ? 'good' : tps >= 15 ? 'warn' : 'bad');
    function renderTiles() {
      const st = S(); const on = st.service?.state === 'active' && st.online;
      const lastN = (arr) => arr.filter((x) => x != null);
      const sp = (arr, color, o = {}) => { const vals = arr.slice(-180); return lastN(vals).length > 1 ? sparkline(vals, { color, height: 30, ...o }) : h('div.ov-spark-empty'); };
      // players
      const pl = st.players?.length ?? 0;
      clear(tiles.players.value, on ? v(pl, `/ ${st.maxPlayers ?? '?'}`) : '–');
      const peak = Math.max(0, ...lastN(series.players));
      clear(tiles.players.foot, on ? (peak > pl ? `Peak ${peak} in the last hour` : pl ? 'Click to manage players' : 'Nobody online right now') : 'Server offline');
      clear(tiles.players.spark, sp(series.players, 'var(--blue)', { min: 0, max: Math.max(2, peak, st.maxPlayers ? Math.min(st.maxPlayers, peak * 2) : 0) }));
      // tps
      const tps = on ? st.tps : null;
      clear(tiles.tps.value, tps != null ? h(`span.${health(tps)}`, num(tps, 1)) : '–', tps != null ? h('small', '/ 20') : null);
      clear(tiles.tps.foot, tps == null ? (on ? 'Needs RCON' : 'Server offline') : st.paused ? 'Paused while empty: ticks resume when someone joins' : tps >= 19.5 ? 'Running at full speed' : tps >= 15 ? 'Slightly behind' : 'Struggling to keep up');
      clear(tiles.tps.spark, sp(series.tps, 'var(--green)', { min: 0, max: 20 }));
      // mspt
      const mspt = on ? st.mspt : null; const p95 = st.msptPct?.p95;
      clear(tiles.mspt.value, mspt != null ? v(num(mspt, mspt < 10 ? 1 : 0), 'ms') : '–');
      clear(tiles.mspt.extra, mspt != null ? meter((mspt / 50) * 100, mspt > 50 ? 'red' : mspt > 35 ? 'gold' : 'green') : null);
      clear(tiles.mspt.foot, mspt != null ? (p95 != null ? `p95 ${num(p95, 1)} ms · limit 50` : 'limit 50 ms per tick') : on ? 'Needs RCON' : 'Server offline');
      tiles.mspt.foot.dataset.tip = 'Each tick must finish within 50 ms for a steady 20 TPS. p95 = the slowest 5 % of recent ticks.';
      clear(tiles.mspt.spark, sp(series.mspt, 'var(--orange)', { min: 0, max: Math.max(10, ...lastN(series.mspt)) }));
      // cpu
      const cpu = on || st.service?.state === 'active' ? st.cpu : null;
      clear(tiles.cpu.value, cpu != null ? v(num(cpu, cpu < 10 ? 1 : 0), '%') : '–');
      clear(tiles.cpu.foot, cpu != null ? `of one core${cores ? ` · host has ${cores}` : ''}` : 'Server offline');
      clear(tiles.cpu.spark, sp(series.cpu, 'var(--gold)', { min: 0, max: Math.max(50, ...lastN(series.cpu)) }));
      // ram
      const rss = st.rssMB; const heap = st.heapMaxMB;
      clear(tiles.ram.value, rss != null ? v(bytes(rss * 1048576).split(' ')[0], bytes(rss * 1048576).split(' ')[1]) : '–');
      clear(tiles.ram.extra, rss != null && heap ? meter(Math.min(100, (rss / heap) * 100), rss > heap * 1.3 ? 'gold' : '') : null);
      clear(tiles.ram.foot, rss != null ? (heap ? `Java heap limit ${bytes(heap * 1048576)}` : 'process memory') : 'Server offline');
      clear(tiles.ram.spark, sp(series.rss, 'var(--purple)', { min: 0, max: Math.max(heap || 0, ...lastN(series.rss)) }));
      // disk
      if (disk?.world != null) {
        clear(tiles.disk.value, v(bytes(disk.world).split(' ')[0], bytes(disk.world).split(' ')[1]));
        const used = disk.total && disk.free != null ? 1 - disk.free / disk.total : null;
        clear(tiles.disk.extra, used != null ? meter(used * 100, used > 0.92 ? 'red' : used > 0.8 ? 'gold' : 'green') : null);
        clear(tiles.disk.foot, disk.free != null ? `${bytes(disk.free)} free on disk` : '');
        tiles.disk.foot.dataset.tip = disk.total ? `${bytes(disk.free)} free of ${bytes(disk.total)}` : '';
      } else { clear(tiles.disk.value, '–'); clear(tiles.disk.foot, 'Measured every 5 minutes'); }
      clear(tiles.disk.spark);
    }

    // ---------- players ----------
    function renderPlayers() {
      const st = S(); const list = st.players || [];
      const on = st.service?.state === 'active' && st.online;
      const head2 = h('div.card-head', icon('users'), h('div', h('h2', 'Online now'), h('div.sub', on ? `${list.length} of ${st.maxPlayers ?? '?'} slots` : 'Server offline')),
        h('div.actions', btn('All players', { size: 'sm', kind: 'ghost', icon: 'chevronRight', onclick: () => ctx.navigate('players') })));
      let body;
      if (!on) body = h('div.ov-players-empty', icon('moon'), h('div', h('b', 'Nobody can join right now'), h('div.small.dim', 'Start the server and players show up here with their faces.')));
      else if (!list.length) body = h('div.ov-players-empty', icon('users'), h('div', h('b', 'Nobody’s online'), h('div.small.dim', st.address ? h('span', 'Invite someone: the address is ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); copy(st.address, 'Address copied'); } }, st.address)) : 'Players appear here the moment they join.')));
      else body = h('div.ov-faces', list.map((p) => h('a.ov-face', { href: `/${ctx.sid}/players?p=${encodeURIComponent(p.name)}`, 'data-tip': `Open ${p.name}` }, head(p.name, 'lg'), h('span.ellipsis', p.name))));
      clear(playersEl, head2, h('div.body', body));
    }

    // ---------- activity ----------
    let activity = null; let activityErr = null;
    const KIND = {
      join: ['logIn', 'green', 'joined'], leave: ['logOut', 'dim', 'left'], chat: ['chat', 'fg', ''], say: ['send', 'blue', ''], whisper: ['mail', 'dim', ''],
      death: ['skull', 'red', ''], advancement: ['trophy', 'gold', ''], kick: ['userX', 'red', ''], ban: ['ban', 'red', ''], pardon: ['userPlus', 'green', ''],
      op: ['crown', 'purple', ''], deop: ['crown', 'dim', ''], whitelist: ['shield', 'blue', ''], ipban: ['ban', 'red', ''], denied: ['lock', 'gold', ''],
      start: ['play', 'green', ''], stop: ['stop', 'dim', ''], crash: ['alert', 'red', ''], lag: ['zap', 'gold', ''], profile: ['layers', 'blue', ''],
    };
    function renderActivity() {
      const head2 = h('div.card-head', icon('history'), h('div', h('h2', 'Recent activity'), h('div.sub', 'Joins, chat, deaths and more')),
        h('div.actions', btn('Everything', { size: 'sm', kind: 'ghost', icon: 'chevronRight', onclick: () => ctx.navigate('activity') })));
      let body;
      if (activityErr) body = h('div.body', empty('history', 'Activity isn’t available', activityErr));
      else if (!activity) body = h('div.body', skeleton(5));
      else if (!activity.length) body = h('div.body', empty('history', 'Nothing has happened yet', 'Joins, chat messages, deaths and advancements show up here as they happen.'));
      else body = h('div.list.ov-feed', activity.slice(0, 12).map((e) => {
        const [ic, color] = KIND[e.kind] || ['info', 'dim'];
        return h('div.list-item.ov-ev', { class: `k-${e.kind}` },
          e.player && /^[A-Za-z0-9_]{1,16}$/.test(e.player) ? h('div.ov-ev-ic', head(e.player, 'sm'), h(`span.ov-ev-badge.${color}`, icon(ic))) : h(`div.ov-ev-ic.solo.${color}`, icon(ic)),
          h('div.grow.ov-ev-text', e.kind === 'chat' && e.player ? [h('b', e.player), ' ', h('span.muted', e.text?.replace(new RegExp(`^<?${e.player}>?:?\\s*`), '') || '')] : eventText(e)),
          h('span.small.dim.nowrap', { 'data-tip': new Date(e.ts).toLocaleString() }, ago(e.ts)));
      }));
      clear(activityEl, head2, body);
    }
    function eventText(e) {
      const t = e.text || '';
      if (e.kind === 'start' && !t) return `Server started${e.data?.boot ? ` in ${num(e.data.boot, 1)} s` : ''}`;
      if (e.kind === 'say' && e.data?.from) return [h('b', `[${e.data.from === 'system' ? 'Server' : e.data.from}]`), ' ', t];
      if (e.player && t.startsWith(e.player)) return [h('b', e.player), t.slice(e.player.length)];
      if (t && t !== e.kind) return t;
      if (e.kind === 'lag') return `Lag spike${e.data?.ms ? `: ${num(e.data.ms)} ms behind` : ''}`;
      if (e.kind === 'whitelist' && e.player && e.data?.action === 'remove') return [h('b', e.player), ' was removed from the whitelist'];
      const verb = { join: 'joined the game', leave: 'left the game', kick: 'was kicked', ban: 'was banned', pardon: 'was unbanned', op: 'became an operator', deop: 'is no longer an operator', whitelist: 'was whitelisted', denied: 'was refused entry', death: 'died', advancement: 'made an advancement' }[e.kind];
      if (e.player && verb) return [h('b', e.player), ` ${verb}`];
      return { start: 'Server started', stop: 'Server stopped', crash: 'Server crashed' }[e.kind] || `${e.player || ''} ${e.kind}`.trim();
    }

    // ---------- quick actions ----------
    function renderActions() {
      const st = S(); const on = st.service?.state === 'active';
      const a = (ic, label, sub, onclick, opts = {}) => h('button.ov-act', { type: 'button', disabled: (opts.needsOnline !== false && !on) || undefined, 'data-tip': !on && opts.needsOnline !== false ? 'Start the server first' : null,
        onclick: async (e) => { const b = e.currentTarget; b.classList.add('busy'); try { await onclick(); } catch (err) { toast.error(err.message); } finally { b.classList.remove('busy'); } } },
        h('span.ov-act-ic', icon(ic)), h('span.ov-act-t', h('b', label), h('span', sub)));
      const cmd = (c, ok) => async () => { const r = await ctx.api.command(c); toast.ok(ok, { sub: r.reply || undefined }); };
      clear(actionsEl, h('div.card-head', icon('zap'), h('h2', 'Quick actions')),
        h('div.ov-acts',
          a('save', 'Save world', 'Write everything to disk', cmd('save-all', 'World saved')),
          a('archive', 'Back up now', 'Snapshot the world', () => ctx.navigate('backups?new=1'), { needsOnline: false }),
          a('send', 'Broadcast', 'Message everyone', async () => {
            const text = await prompt({ title: 'Broadcast a message', label: 'Message', placeholder: 'Server restarts in 10 minutes!', confirm: 'Send', hint: 'Shows in everyone’s chat as [Server].' });
            if (!text?.trim()) return;
            await ctx.api.command(`say ${text.trim()}`); toast.ok('Message sent');
          }),
          a('sun', 'Make it day', 'time set day', cmd('time set day', 'It’s morning')),
          a('moon', 'Make it night', 'time set night', cmd('time set night', 'Night falls')),
          a('cloud', 'Clear weather', 'Stop rain and storms', cmd('weather clear', 'Weather cleared')),
          a('hourglass', 'Restart when empty', st.pendingRestart?.mode === 'empty' ? 'Scheduled: click to cancel' : 'After the last player leaves', async () => {
            if (st.pendingRestart?.mode === 'empty') { await ctx.api.post('/power/schedule', { mode: 'cancel' }); toast('Scheduled restart cancelled'); return; }
            await ctx.api.post('/power/schedule', { mode: 'empty' }); toast('Restarts when the last player leaves');
          }),
          a('terminal', 'Run a command', 'Open the console', () => ctx.navigate('console'), { needsOnline: false })));
    }

    // ---------- health ----------
    function renderHealth() {
      const st = S();
      const items = [...(overview?.checks || [])];
      if (st.restartRequired?.length) items.unshift({ id: 'restart', level: 'warn', title: 'Restart to apply changes', text: st.restartRequired.join(' · '), action: { label: 'Restart when empty', run: () => ctx.api.post('/power/schedule', { mode: 'empty' }).then(() => toast('Restarts when the last player leaves')) } });
      if (!overview) { clear(healthEl); return; }
      if (!items.length) {
        clear(healthEl, h('div.card.ov-allgood', icon('shieldCheck'), h('div', h('b', 'All set'), h('div.small.dim', 'RCON, management API, backups and access all look good.'))));
        return;
      }
      clear(healthEl, h('div.card', h('div.card-head', icon('shield'), h('div', h('h2', 'Setup checklist'), h('div.sub', `${plural(items.length, 'thing')} to look at`))),
        h('div.list', items.map((c) => h(`div.list-item.ov-check.${c.level}`,
          h('span.ov-check-ic', icon(c.level === 'bad' ? 'alert' : c.level === 'info' ? 'info' : 'alert')),
          h('div.grow', h('div.title', c.title), h('div.sub', c.text)),
          c.action ? btn(c.action.label, { size: 'sm', onclick: () => (c.action.run ? c.action.run() : ctx.navigate(c.action.page)) }) : null)))));
    }

    // ---------- data ----------
    const renderAll = () => { renderHero(); renderTiles(); renderPlayers(); renderActions(); renderHealth(); };
    renderAll(); renderActivity();
    let lastKey = '';
    offs.push(ctx.on('status', () => {
      const st = S();
      const key = JSON.stringify([st.service?.state, st.online, st.players?.map((p) => p.name), st.busy, st.pendingRestart, st.restartRequired, st.paused, st.name, st.motd, st.version]);
      renderTiles();
      if (key !== lastKey) {
        const wasRunning = /"active"|"activating"/.test(lastKey);
        lastKey = key; renderHero(); renderPlayers(); renderActions(); renderHealth();
        if (wasRunning !== (st.service?.state === 'active' || st.service?.state === 'activating')) loadOverview();
      }
    }));
    offs.push(ctx.on('log', (l) => {
      const m = l.msg?.match(/Preparing spawn area: (\d+)%/); if (m) { startProgress = `Preparing the world: ${m[1]}%`; if (stateOf(S()).key === 'starting') renderHero(); }
      if (/^Done \(/.test(l.msg || '')) startProgress = null;
    }));
    offs.push(ctx.on('metrics', (row) => {
      series.t.push(row.t); series.tps.push(row.tps); series.mspt.push(row.mspt); series.players.push(row.players); series.cpu.push(row.cpu); series.rss.push(row.rss);
      for (const k of Object.keys(series)) if (series[k].length > 400) series[k].shift();
      renderTiles();
    }));
    offs.push(ctx.on('metrics-disk', (d) => { disk = d; renderTiles(); }));
    offs.push(ctx.on('activity', (ev) => { if (!activity) return; if (activity.some((x) => x.id === ev.id)) return; activity.unshift(ev); renderActivity(); }));
    const uptimeTimer = setInterval(() => { if (stateOf(S()).key === 'online') renderHero(); }, 30000);

    async function loadOverview() { try { overview = await ctx.api.get('/overview'); renderHero(); renderHealth(); } catch { /* optional */ } }
    loadOverview();
    ctx.api.get('/metrics?range=1h').then((m) => {
      Object.assign(series, { t: m.series.t, tps: m.series.tps, mspt: m.series.mspt, players: m.series.players, cpu: m.series.cpu, rss: m.series.rss });
      disk = m.disk.at(-1) || null; renderTiles();
    }).catch(() => {});
    ctx.api.get('/metrics/latest').then((m) => { if (m.disk) { disk = m.disk; renderTiles(); } }).catch(() => {});
    ctx.api.get('/perf/system').then((sys) => { cores = sys.host?.cores || null; renderTiles(); }).catch(() => {});
    ctx.api.get('/activity?limit=12').then((r) => { activity = Array.isArray(r) ? r : r.items || []; renderActivity(); })
      .catch((e) => { if (e.status === 404) { activity = []; } else activityErr = e.message; renderActivity(); });

    void menu; void iconOk;
    return () => { offs.forEach((f) => f()); clearInterval(uptimeTimer); };
  },
};
