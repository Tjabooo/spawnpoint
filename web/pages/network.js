// Network: how players reach the server. Join instructions, the server as other players see it (real Server List
// Ping), a plain-language check list (DNS → tunnel → host → server), uptime/latency history, tunnel log, ports.
import { h, clear, icon, btn, iconBtn, toast, callout, badge, empty, skeleton, copy, ago, dateTime, useCss, sparkline, head, num, duration } from '/js/ui.js';
import { serverListEntry } from '/pages/settings.js';

const ST = { ok: ['checkCircle', 'green', 'OK'], warn: ['alert', 'gold', 'Warning'], fail: ['xCircle', 'red', 'Problem'], skip: ['info', '', 'Skipped'] };

export default {
  async mount(el, ctx) {
    useCss('/css/pages/settings.css');
    useCss('/css/pages/network.css');
    el.classList.add('pg-network');
    const hero = h('div.card.nw-hero', h('div.body', skeleton(3, 22)));
    const seen = h('div.card', h('div.card-head', icon('eye'), h('div', h('h2', 'As other players see it'), h('div.sub', 'A real server-list ping through your public address.'))), h('div.body', skeleton(3, 18)));
    const checks = h('div.card', h('div.card-head', icon('shieldCheck'), h('div', h('h2', 'Can people connect?'), h('div.sub', 'Each step a player’s connection goes through.'))), h('div.body', skeleton(5, 18)));
    const uptime = h('div.card', h('div.card-head', icon('activity'), h('div', h('h2', 'Uptime from outside'), h('div.sub', 'A public ping every 5 minutes while spawnpoint runs.'))), h('div.body', skeleton(3, 18)));
    const tunnelCard = h('div');
    const ports = h('div.card', h('div.card-head', icon('network'), h('div', h('h2', 'Ports'), h('div.sub', 'What each port is for and who can reach it.'))), h('div.body', skeleton(4, 16)));
    const dnsCard = h('div');
    const refreshBtn = btn('Check again', { icon: 'refresh', onclick: () => load() });
    const updated = h('span.small.dim');
    clear(el, h('div.page-head', h('div.grow', h('p', 'How players reach your server, and what to fix when they can’t.')), updated, refreshBtn),
      hero, h('div.nw-grid', h('div.col.nw-left', checks, tunnelCard), h('div.col.nw-right', seen, uptime)), ports, dnsCard);

    let data = null; let loading = null;
    async function load() {
      if (loading) return loading;
      refreshBtn.classList.add('loading');
      loading = (async () => {
        try {
          data = await ctx.api.get('/network');
          renderHero(); renderSeen(); renderChecks(); renderTunnel(); renderPorts(); renderDns();
          updated.textContent = `Checked ${new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
        } catch (e) {
          clear(hero, h('div.body', callout('danger', 'alert', "Couldn't run the network checks", e.message)));
        } finally { refreshBtn.classList.remove('loading'); loading = null; }
      })();
      return loading;
    }

    // ---------- hero: how to join ----------
    function renderHero() {
      const d = data; const pub = d.pings.public; const reachable = pub?.ok;
      const failing = d.checks.filter((c) => c.status === 'fail');
      const verdict = !d.address ? ['', 'info', 'No public address set'] : reachable ? ['green', 'checkCircle', 'Reachable from the internet'] : ['red', 'xCircle', failing[0]?.label || 'Not reachable from the internet'];
      const version = pub?.version?.name || d.pings.host?.version?.name || ctx.status?.version;
      const lan = d.lan && d.pings.lan?.ok ? `${d.lan.host}${d.lan.port === 25565 ? '' : `:${d.lan.port}`}` : null;
      clear(hero, h('div.nw-hero-in',
        h('div.nw-hero-main',
          h('div.nw-kicker', h(`span.dot.${verdict[0] || 'gold'}`), verdict[2]),
          d.address ? h('div.nw-address', h('span.mono', d.address), iconBtn('copy', 'Copy the address', () => copy(d.address, 'Address copied'), { size: '' }))
            : h('div.nw-address.dim', 'No address'),
          d.address ? h('ol.nw-steps',
            h('li', 'Open Minecraft', version ? h('span.dim', ` ${version}`) : null, ' → ', h('b', 'Multiplayer'), ' → ', h('b', 'Add Server')),
            h('li', 'Server Address: ', h('code', d.address), d.publicTarget?.via === 'srv' ? h('span.dim', ' (no port needed)') : null),
            h('li', 'Join. ', d.onlineMode ? h('span.dim', 'Players need a Minecraft account (online mode is on).') : h('span.warn', 'Online mode is off: any name can join.')))
            : callout('info', 'info', 'Add a public address', 'Set "address" for this server in the spawnpoint config (for example play.example.com) to check internet reachability and show players how to join.')),
        h('div.nw-hero-side',
          h('div.nw-fact', icon('globe'), h('div', h('div.small.dim', 'Public'), h('div', d.publicTarget ? h('span.mono', `${d.publicTarget.host}:${d.publicTarget.port}`) : '—'),
            pub ? h('div.small', pub.ok ? h('span.ok', `${pub.latency ?? '?'} ms`) : h('span.bad', 'not answering')) : null)),
          h('div.nw-fact', icon('home'), h('div', h('div.small.dim', 'At home (LAN)'), h('div', lan ? h('span.mono', lan) : h('span.dim', d.lan ? 'not reachable' : 'unknown')),
            lan ? h('div.small.dim', 'Faster for people on your network') : d.bind && /^127\.|^localhost$/.test(d.bind) ? h('div.small.dim', `server-ip is ${d.bind}`) : null),
            lan ? iconBtn('copy', 'Copy the LAN address', () => copy(lan, 'LAN address copied')) : null),
          h('div.nw-fact', icon('server'), h('div', h('div.small.dim', 'On the server'), h('div', h('span.mono', `port ${d.gamePort}`)),
            d.pings.host ? h('div.small', d.pings.host.ok ? h('span.ok', 'answering') : h('span.bad', 'not answering')) : null)))));
    }

    // ---------- as other players see it ----------
    function renderSeen() {
      const d = data; const p = d.pings.public?.ok ? d.pings.public : null; const local = !p && d.pings.host?.ok ? d.pings.host : null; const r = p || local;
      const body = h('div.body.col');
      const entry = serverListEntry({ name: ctx.status?.name || d.address || 'Minecraft Server' });
      entry.update(r ? { motd: r.motd, online: r.players?.online ?? 0, max: r.players?.max ?? 0, latency: r.latency, icon: r.favicon, version: r.version?.name, hidePlayers: r.players?.online == null }
        : { offline: true, motd: '' });
      body.append(entry);
      if (local) body.append(callout('warn', 'alert', null, 'The public address is not answering, so this is how the server answers on its own machine.'));
      if (!r && d.address) body.append(h('p.small.dim', { style: { margin: 0 } }, 'Players see “Can’t connect to server” right now. The checks on the left say why.'));
      if (r) {
        const sample = r.players?.sample || [];
        body.append(...[h('dl.kv.nw-kv',
          h('dt', 'Version'), h('dd', r.version?.name || '—', r.version?.protocol != null ? h('span.dim.small', ` (protocol ${r.version.protocol})`) : null),
          h('dt', 'Players'), h('dd', `${r.players?.online ?? '?'} of ${r.players?.max ?? '?'}`),
          r.enforcesSecureChat != null ? [h('dt', 'Secure chat'), h('dd', r.enforcesSecureChat ? 'required' : 'not required')] : null,
          h('dt', 'Icon'), h('dd', r.favicon ? 'shown' : h('span', 'none ', h('a', { href: `/${ctx.sid}/settings/general` }, 'add one')))),
          sample.length ? h('div.nw-sample', h('div.small.dim', 'Shown when hovering the player count'), h('div.row.wrap', sample.map((s) => h('span.chip', head(s.name, 'sm'), s.name)))) : null].filter(Boolean));
      }
      clear(seen, seen.firstChild, body);
    }

    // ---------- check list ----------
    function renderChecks() {
      const list = data.checks;
      const worst = list.some((c) => c.status === 'fail') ? 'fail' : list.some((c) => c.status === 'warn') ? 'warn' : 'ok';
      clear(checks, checks.firstChild, h('div.nw-checks', list.map((c) => {
        const [ic, color, word] = ST[c.status];
        return h(`div.nw-check.${c.status}`, h(`span.nw-check-ic.${color || 'dim'}`, icon(ic)),
          h('div.grow', h('div.row.wrap', h('b', c.label), c.status !== 'ok' ? badge(word, color) : null), c.detail ? h('div.small.muted.nw-detail', c.detail) : null,
            c.help ? h('div.nw-help', icon('wand'), h('span', c.help)) : null));
      })), worst === 'ok' ? h('div.nw-allgood', icon('checkCircle'), 'Everything checks out.') : null);
    }

    // ---------- tunnel ----------
    function renderTunnel() {
      const t = data.tunnel;
      if (!t) return clear(tunnelCard);
      const up = t.state === 'active';
      clear(tunnelCard, h('div.card', h('div.card-head', icon('link'), h('div', h('h2', t.label), h('div.sub', h('code', t.unit), t.description ? ` · ${t.description}` : '')),
        h('div.actions', badge(t.error ? 'unknown' : up ? 'Running' : t.state || 'stopped', t.error ? 'gold' : up ? 'green' : 'red'), iconBtn('refresh', 'Refresh the log', async () => { data.tunnel = await ctx.api.get('/network/tunnel'); renderTunnel(); }))),
        h('div.body.col',
          t.error ? callout('warn', 'alert', null, t.error) : h('div.row.wrap.small.muted.nw-tunnel-facts',
            t.since && up ? h('span', icon('clock'), `Up for ${duration(Date.now() - t.since, { parts: 2 })}`) : null,
            t.restarts ? h('span', icon('restart'), `Restarted ${t.restarts}×`) : null,
            h('span', icon('info'), 'The tunnel carries players from the public address to this server, so your router needs no port forwarding.')),
          t.log?.length ? h('div.log.nw-log', t.log.map((l) => h('div.ln', h('span.t', l.at ? new Date(l.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : ''), h('span.m', l.text)))) : h('p.small.dim', { style: { margin: 0 } }, 'No recent log lines.'))));
      const lg = tunnelCard.querySelector('.nw-log'); if (lg) lg.scrollTop = lg.scrollHeight;
    }

    // ---------- ports ----------
    function renderPorts() {
      const exp = (r) => {
        if (!r.enabled) return badge('off', '');
        if (r.listening === false) return badge('not listening', 'red');
        if (r.proto === 'UDP') return badge('on (UDP)', 'blue');
        if (r.exposure === 'local') return badge('this machine only', 'green', 'lock');
        if (r.exposure === 'lan') return badge(r.id === 'game' ? 'LAN' : 'whole network', r.id === 'game' ? 'blue' : 'gold', r.id === 'game' ? null : 'alert');
        return badge(r.exposure, '');
      };
      clear(ports, ports.firstChild, h('div.nw-tablewrap', h('table.table.nw-ports', h('thead', h('tr', h('th', 'Port'), h('th', 'For'), h('th', 'Reachable by'), h('th', 'From the internet'))),
        h('tbody', data.ports.map((r) => h('tr', h('td', h('b.mono', r.port || '—'), h('div.tiny.dim', r.proto)),
          h('td', h('div.strong', r.label), h('div.small.muted', r.what)),
          h('td', exp(r), r.addrs?.length ? h('div.tiny.dim.mono', r.addrs.join(', ')) : null),
          h('td', r.id === 'game' ? (r.publicVia ? h('span.small', h('span.mono', r.publicVia)) : h('span.small.dim', 'no public address')) : r.enabled ? h('span.small.ok', 'not forwarded (good)') : h('span.small.dim', '—'))))))),
      data.firewall?.checked ? h('div.nw-foot.small.dim', data.firewall.active.length ? `Firewall on ${data.hostLabel}: ${data.firewall.active.join(', ')} (rules need root to read).` : `No firewall service is running on ${data.hostLabel}.`) : null);
    }

    // ---------- DNS ----------
    function renderDns() {
      const d = data.dns;
      if (!d || d.error) return clear(dnsCard, d?.error ? h('div.card', h('div.card-head', icon('globe'), h('h2', 'DNS')), h('div.body', callout('danger', 'alert', 'DNS lookup failed', d.error))) : null);
      const rows = [['SRV', `_minecraft._tcp.${d.address}`], ['CNAME', d.address], ['A', d.address], ['AAAA', d.address]];
      clear(dnsCard, h('details.card.nw-dns', h('summary.card-head', icon('globe'), h('div', h('h2', 'DNS records'), h('div.sub', `Public answers from ${d.provider || 'public DNS'}${d.mismatch ? '; this machine sees something different' : ''}.`)), h('span.actions', icon('chevronDown'))),
        h('div.nw-tablewrap', h('table.table', h('thead', h('tr', h('th', 'Type'), h('th', 'Name'), h('th', 'Public answer'), h('th', 'This machine'))),
          h('tbody', rows.map(([type, name]) => {
            const pub = d.records?.[type] || []; const loc = d.local?.[type] || [];
            const same = JSON.stringify(pub.map((x) => x.replace(/\.$/, '')).sort()) === JSON.stringify(loc.map((x) => x.replace(/\.$/, '')).sort());
            return h('tr', h('td', h('b', type)), h('td.mono.small', name), h('td.mono.small', pub.length ? pub.join('\n') : h('span.dim', 'none')),
              h('td.mono.small', loc.length ? loc.join('\n') : h('span.dim', 'none'), !same && !d.localError ? badge('differs', 'gold') : null));
          })))),
        h('div.nw-foot.small.dim', 'An SRV record lets players type the address without a port. Its target and port point at your tunnel or public IP.')));
    }

    // ---------- uptime history ----------
    async function loadHistory() {
      let hist;
      try { hist = await ctx.api.get('/network/history?hours=24'); } catch (e) { return clear(uptime, uptime.firstChild, h('div.body', callout('danger', 'alert', null, e.message))); }
      const slots = 96; const now = Date.now(); const step = (24 * 3600e3) / slots;
      const cells = Array.from({ length: slots }, () => null);
      for (const r of hist.rows) { const i = Math.floor((r.ts - (now - 24 * 3600e3)) / step); if (i >= 0 && i < slots) cells[i] = cells[i] === false ? false : !!r.ok && cells[i] !== false ? true : false; }
      const strip = h('div.nw-strip', { role: 'img', 'aria-label': 'Ping results over the last 24 hours' }, cells.map((c, i) => h(`i${c === true ? '.up' : c === false ? '.down' : ''}`, { 'data-tip': c == null ? null : `${new Date(now - 24 * 3600e3 + i * step).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}: ${c ? 'reachable' : 'not reachable'}` })));
      const lat = hist.rows.map((r) => (r.ok ? r.ms : null));
      const pingNow = btn('Ping now', { icon: 'send', size: 'sm', onclick: async () => {
        const r = await ctx.api.post('/network/ping');
        if (r.ok) toast.ok(`Reachable: ${r.latency ?? '?'} ms`, { sub: `${r.players?.online ?? '?'} online` }); else toast.error('Not reachable', { sub: r.error });
        loadHistory();
      } });
      clear(uptime, h('div.card-head', icon('activity'), h('div', h('h2', 'Uptime from outside'), h('div.sub', 'A public ping every 5 minutes while spawnpoint runs.')), data?.address ? h('div.actions', pingNow) : null),
        h('div.body.col',
          !data?.address ? h('p.small.dim', { style: { margin: 0 } }, 'Needs a public address in the config.')
            : !hist.rows.length ? empty('clock', 'No pings yet', 'The first one runs a few seconds after spawnpoint starts, then every 5 minutes.')
              : [h('div.grid.c3.nw-stats',
                h('div.stat', h('div.label', 'Uptime (24 h)'), h('div.value', hist.uptime == null ? '–' : `${num(hist.uptime * 100, hist.uptime === 1 ? 0 : 1)}%`)),
                h('div.stat', h('div.label', 'Median ping'), h('div.value', hist.medianMs == null ? '–' : [num(hist.medianMs), h('small', 'ms')])),
                h('div.stat', h('div.label', 'Last problem'), h('div.value.nw-last', hist.lastFail ? ago(hist.lastFail.ts) : 'none'), hist.lastFail ? h('div.foot.ellipsis', { 'data-tip': hist.lastFail.error }, hist.lastFail.error) : null)),
              strip, h('div.row.between.tiny.dim', h('span', '24 h ago'), h('span', 'now')),
              lat.filter((x) => x != null).length > 1 ? h('div.col', { style: { gap: '4px' } }, h('div.small.muted', 'Latency'), sparkline(lat, { color: 'var(--orange)', height: 44, min: 0 })) : null]));
    }

    await load();
    loadHistory();
    const timer = setInterval(() => { if (!document.hidden) { load(); loadHistory(); } }, 120000);
    return () => clearInterval(timer);
  },
};
