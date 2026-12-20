// One managed Minecraft server: host access, service control, console (RCON/FIFO), management API, live log,
// and a status snapshot that the UI gets over SSE. Feature modules build on the helpers here.
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { createHost, q } from './host.js';
import { Rcon } from './rcon.js';
import { Management } from './mgmt.js';
import { parseProperties, updateProperties } from './properties.js';
import { LogTail } from './logtail.js';

export class McServer extends EventEmitter {
  constructor(cfg, { db, log = console } = {}) {
    super();
    this.setMaxListeners(200);
    this.cfg = cfg; this.id = cfg.id; this.name = cfg.name || cfg.id; this.db = db; this.log = log;
    this.host = createHost(cfg.host);
    this.props = {};
    this.restartReasons = new Map(); // key → human reason, shown as "restart to apply"
    this.status = {
      id: this.id, name: this.name, address: cfg.address || null, hostLabel: this.host.label,
      service: { state: 'unknown', sub: null, since: null, pid: null },
      online: false, paused: false, version: null, players: [], maxPlayers: null, motd: null,
      tps: null, mspt: null, cpu: null, rssMB: null, heapMaxMB: null,
      channels: { rcon: false, management: false, fifo: false, log: false },
      restartRequired: [], busy: null, error: null,
    };
    this.busy = null;
  }

  // ---------- lifecycle ----------
  async init() {
    const c = this.cfg;
    this.dir = await this.host.expand(c.dir);
    this.fifo = c.console?.fifo ? await this.host.expand(c.console.fifo) : null;
    this.startScript = c.startScript ? await this.host.expand(c.startScript) : null;
    this.backupDir = await this.host.expand(c.backupDir || path.posix.join(path.posix.dirname(this.dir), 'backups'));
    // Profiles (src/modules/60-profiles.js): the server folder is a symlink into <profiles>/<id>; backups go per profile.
    const link = (await this.host.sh(`[ -L ${q(this.dir)} ] && readlink ${q(this.dir)} || true`).catch(() => '')).trim();
    this.baseBackupDir = this.backupDir;
    if (link) { this.profileId = path.posix.basename(link.replace(/\/+$/, '')); this.backupDir = path.posix.join(this.baseBackupDir, this.profileId); }
    this.unit = c.service?.unit || null;
    this.scope = c.service?.scope === 'system' ? '' : '--user';
    await this.reloadProperties().catch((e) => this.#setError(`cannot read server.properties: ${e.message}`));
    this.tail = new LogTail(this.host, path.posix.join(this.dir, 'logs/latest.log'));
    this.tail.on('line', (l) => this.emit('log', l));
    this.tail.on('state', (ok) => { this.status.channels.log = ok; });
    this.tail.on('line', (l) => this.#watchLog(l));
    this.tail.start();
    // RCON/management tunnels connect in the background (an SSH forward can take a few seconds)
    this.#connectChannels().catch((e) => this.#setError(`cannot connect RCON/management: ${e.message}`));
    this.#poll();
    this.pollTimer = setInterval(() => this.#poll(), 3000);
    this.tickTimer = setInterval(() => this.#tickQuery(), 10000);
    return this;
  }

  close() {
    clearInterval(this.pollTimer); clearInterval(this.tickTimer);
    this.tail?.stop(); this.mgmt?.stop(); this.rcon?.close(); this.rconFw?.close(); this.mgmtFw?.close(); this.host.close();
  }

  // (Re)build RCON + management connections from server.properties (ports/secrets may change on edit).
  async #connectChannels() {
    const p = this.props;
    this.rcon?.close(); this.rconFw?.close(); this.rcon = null;
    if (p['enable-rcon'] === 'true' && p['rcon.password']) {
      const ip = p['server-ip'] || 'localhost';
      this.rconFw = await this.host.forward(Number(p['rcon.port'] || 25575), ip);
      this.rcon = new Rcon({ host: this.rconFw.host, port: this.rconFw.port, password: p['rcon.password'] });
    }
    this.mgmt?.stop(); this.mgmtFw?.close(); this.mgmt = null;
    this.status.channels.management = false;
    if (p['management-server-enabled'] === 'true' && Number(p['management-server-port']) > 0) {
      const tls = p['management-server-tls-enabled'] === 'true';
      this.mgmtFw = await this.host.forward(Number(p['management-server-port']), p['management-server-host'] || 'localhost');
      this.mgmt = new Management({ url: `${tls ? 'wss' : 'ws'}://${this.mgmtFw.host}:${this.mgmtFw.port}`, secret: p['management-server-secret'] });
      this.mgmt.on('open', () => { this.status.channels.management = true; this.#refreshPlayers(); this.#emitStatus(); });
      this.mgmt.on('close', () => { this.status.channels.management = false; this.#emitStatus(); });
      this.mgmt.on('notification', (method, params) => this.#onNotification(method, params));
      this.mgmt.start();
    }
    this.status.channels.fifo = !!this.fifo;
  }

  // Re-read server.properties and rebuild RCON/management connections (e.g. after switching profiles).
  async reconnect() {
    this.tail?.restart();
    await this.reloadProperties();
    await this.#connectChannels();
    this.status.version = null; this.lastCpu = null; this.heapPid = null; this.status.heapMaxMB = null;
    this.#emitStatus();
  }

  async reloadProperties() {
    const text = (await this.host.readFile(path.posix.join(this.dir, 'server.properties'))).toString('utf8');
    this.propsText = text; this.props = parseProperties(text);
    this.status.maxPlayers = Number(this.props['max-players']) || null;
    this.status.motd = this.props.motd ?? null;
    return this.props;
  }

  // Write server.properties changes. Returns the keys that only take effect after a restart.
  async setProperties(changes) {
    await this.reloadProperties();
    const text = updateProperties(this.propsText, changes);
    await this.host.writeFile(path.posix.join(this.dir, 'server.properties'), text);
    const before = this.props;
    await this.reloadProperties();
    const channelKeys = Object.keys(changes).filter((k) => /^(enable-rcon|rcon\.|management-server|server-ip)/.test(k));
    if (channelKeys.length && channelKeys.some((k) => before[k] !== this.props[k])) await this.#connectChannels();
    return Object.keys(changes);
  }

  // ---------- paths & files ----------
  // Resolve a path relative to the server dir; refuses anything that escapes it.
  resolve(rel = '.') {
    const full = path.posix.resolve(this.dir, String(rel).replace(/^\/+/, ''));
    if (full !== this.dir && !full.startsWith(this.dir + '/')) throw Object.assign(new Error('path outside the server folder'), { status: 400 });
    return full;
  }
  readText(rel) { return this.host.readFile(this.resolve(rel)).then((b) => b.toString('utf8')); }
  writeText(rel, text) { return this.host.writeFile(this.resolve(rel), text); }
  async readJson(rel, fallback) { try { return JSON.parse(await this.readText(rel)); } catch (e) { if (fallback !== undefined) return fallback; throw e; } }

  // Java binary the server runs with: the live process's, else config "java", else the one in the start script, else java.
  // configured: ignore the live process and say what the next start will use.
  async javaPath({ configured = false } = {}) {
    if (!configured && this.status.service.pid) {
      const exe = (await this.host.sh(`readlink /proc/${this.status.service.pid}/exe`).catch(() => '')).trim();
      if (exe) return exe;
    }
    if (this.cfg.java) return this.host.expand(this.cfg.java);
    if (this.startScript) {
      const text = (await this.host.readFile(this.startScript).catch(() => Buffer.from(''))).toString();
      if (text.includes('.java/bin')) { // a JDK linked into the server folder, see serverjava.js
        const linked = path.posix.join(this.dir, '.java/bin/java');
        if (await this.host.exists(linked)) return linked;
        const bin = text.match(/^\s*JDK_BIN=(["']?)(\/.+?)\1\s*$/m);
        if (bin) return `${bin[2]}/java`;
      }
      const m = text.match(/(?:^|\s)((?:\S*\/)?java)\s/m);
      if (m && m[1].includes('/')) return m[1].startsWith('/') ? m[1] : path.posix.resolve(this.dir, m[1]);
    }
    return 'java';
  }

  // ---------- console ----------
  get running() { return this.status.service.state === 'active'; }

  // Run a console command. Prefers RCON (returns the reply); falls back to the FIFO (reply shows up in the log).
  async command(cmd, { source = 'dashboard', echo = true } = {}) {
    cmd = String(cmd).trim().replace(/^\//, '');
    if (!cmd) throw Object.assign(new Error('empty command'), { status: 400 });
    if (!this.running) throw Object.assign(new Error('server is not running'), { status: 409 });
    if (echo) this.emit('console', { t: Date.now(), kind: 'cmd', text: cmd, source });
    if (this.rcon) {
      try {
        const reply = await this.rcon.command(cmd);
        this.status.channels.rcon = true;
        if (echo && String(reply).trim()) this.emit('console', { t: Date.now(), kind: 'reply', text: stripFormatting(reply), source });
        return { via: 'rcon', reply: stripFormatting(reply) };
      } catch (e) {
        this.status.channels.rcon = false;
        if (!this.fifo) throw e;
      }
    }
    if (this.fifo) {
      await this.host.sh(`[ -p ${q(this.fifo)} ] && printf '%s\\n' ${q(cmd)} > ${q(this.fifo)}`, { timeout: 5000 });
      return { via: 'fifo', reply: null };
    }
    throw Object.assign(new Error('no console channel: enable RCON or configure a console FIFO'), { status: 409 });
  }

  // Quiet RCON query for polling/structured reads (not echoed in the console). Null when unavailable.
  async query(cmd) {
    if (!this.rcon || !this.running) return null;
    try { const r = await this.rcon.command(cmd); this.status.channels.rcon = true; return stripFormatting(r); }
    catch { this.status.channels.rcon = false; return null; }
  }

  // Management API call (throws if not connected).
  rpc(method, params) {
    if (!this.mgmt) throw Object.assign(new Error('management API is off: enable it in Settings → Connections'), { status: 409 });
    return this.mgmt.call(method, params);
  }

  // ---------- service control ----------
  async power(action) {
    if (!this.unit) throw Object.assign(new Error('no service unit configured'), { status: 409 });
    const map = { start: 'start', stop: 'stop', restart: 'restart', kill: 'kill' };
    if (!map[action]) throw Object.assign(new Error('unknown action'), { status: 400 });
    this.emit('console', { t: Date.now(), kind: 'system', text: `${action} requested from spawnpoint` });
    if (action === 'restart' || action === 'start') this.restartReasons.clear();
    if (action !== 'start') { this.pendingRestart = null; clearInterval(this.countdownTimer); this.countdownTimer = null; }
    const cmd = action === 'kill' ? `systemctl ${this.scope} kill -s KILL ${q(this.unit)}` : `systemctl ${this.scope} ${map[action]} --no-block ${q(this.unit)}`;
    await this.host.sh(cmd, { timeout: 20000 });
    setTimeout(() => this.#poll(), 400);
    if (action !== 'stop' && action !== 'kill') setTimeout(() => this.mgmt?.kick(), 8000);
    return { ok: true };
  }

  // Scheduled restarts: { mode: 'empty' } restarts once nobody is online; { mode: 'countdown', seconds } warns in chat
  // first; { mode: 'cancel' } drops a pending one.
  scheduleRestart({ mode, seconds = 60 }) {
    clearInterval(this.countdownTimer); this.countdownTimer = null;
    if (mode === 'cancel') { if (this.pendingRestart) this.say('Scheduled restart cancelled.').catch(() => {}); this.pendingRestart = null; this.#emitStatus(); return { ok: true }; }
    if (!this.running) throw Object.assign(new Error('server is not running'), { status: 409 });
    if (mode === 'empty') {
      this.pendingRestart = { mode, since: Date.now() };
      this.#emitStatus();
      if (!this.status.players.length) this.#checkEmptyRestart();
      return { ok: true };
    }
    if (mode !== 'countdown') throw Object.assign(new Error('unknown mode'), { status: 400 });
    seconds = Math.max(5, Math.min(3600, Number(seconds) || 60));
    const at = Date.now() + seconds * 1000;
    this.pendingRestart = { mode, at };
    const marks = new Set([600, 300, 120, 60, 30, 10, 5, 4, 3, 2, 1]);
    const said = new Set();
    const tick = () => {
      const left = Math.round((at - Date.now()) / 1000);
      if (left <= 0) {
        clearInterval(this.countdownTimer); this.countdownTimer = null; this.pendingRestart = null;
        this.power('restart').catch((e) => this.log.warn?.(e.message));
        return;
      }
      if ((marks.has(left) || said.size === 0) && !said.has(left)) {
        const first = !said.size; said.add(left);
        const t = left >= 60 && left % 60 === 0 ? `${left / 60} minute${left === 60 ? '' : 's'}` : `${left} second${left === 1 ? '' : 's'}`;
        this.say(`Server restarting in ${t}.`, { quiet: !first }).catch(() => {});
      }
    };
    tick(); this.countdownTimer = setInterval(tick, 250);
    this.#emitStatus();
    return { ok: true, at };
  }

  #checkEmptyRestart() {
    if (this.pendingRestart?.mode !== 'empty' || !this.running || !this.status.online || this.status.players.length) return;
    this.pendingRestart = null;
    this.emit('console', { t: Date.now(), kind: 'system', text: 'server is empty: running the scheduled restart' });
    this.power('restart').catch((e) => this.log.warn?.(e.message));
  }

  // Broadcast a server message (management API system message, else /say).
  // quiet: don't add it to the activity/chat history (countdown ticks after the first warning)
  async say(text, { quiet = false } = {}) {
    if (this.mgmt?.connected) {
      // system messages never reach latest.log, so tell listeners (activity/chat) ourselves; the /say fallback is logged
      try { await this.mgmt.call('server/system_message', [{ message: { literal: text }, overlay: false }]); if (!quiet) this.emit('broadcast', { text }); return; } catch { /* fall back */ }
    }
    await this.command(`say ${text}`, { echo: false });
  }

  // Mark that a change needs a restart (shown in the top bar until the next start).
  needsRestart(key, reason) { if (reason) this.restartReasons.set(key, reason); else this.restartReasons.delete(key); this.#emitStatus(); }

  // Exclusive long operation (backup, version change...). Others get 409 while it runs.
  async exclusive(label, fn) {
    if (this.busy) throw Object.assign(new Error(`busy: ${this.busy}`), { status: 409 });
    this.busy = label; this.#emitStatus();
    try { return await fn(); } finally { this.busy = null; this.#emitStatus(); }
  }

  // Stop the server and wait until it's down (used by restore/version change). Returns whether it was running.
  async stopAndWait(timeoutMs = 120000) {
    await this.#poll();
    if (!this.running && this.status.service.state !== 'activating' && this.status.service.state !== 'deactivating') return false;
    await this.host.sh(`systemctl ${this.scope} stop ${q(this.unit)}`, { timeout: timeoutMs });
    await this.#poll();
    return true;
  }
  async startAndWait() { await this.host.sh(`systemctl ${this.scope} start ${q(this.unit)}`, { timeout: 30000 }); this.restartReasons.clear(); await this.#poll(); }

  // ---------- status ----------
  snapshot() {
    return { ...this.status, busy: this.busy, restartRequired: [...this.restartReasons.values()], pendingRestart: this.pendingRestart || null };
  }
  #emitStatus() { this.emit('status', this.snapshot()); }
  #setError(msg) { this.status.error = msg; this.log.warn?.(`[${this.id}] ${msg}`); }

  async #poll() {
    if (this.polling) return this.polling;
    this.polling = (async () => {
      try {
        if (this.unit) {
          const out = await this.host.sh(`systemctl ${this.scope} show -p ActiveState,SubState,MainPID,ActiveEnterTimestampMonotonic ${q(this.unit)}; cat /proc/uptime; getconf CLK_TCK`, { timeout: 10000 });
          const kv = Object.fromEntries(out.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
          const lines = out.trim().split('\n'); const uptime = parseFloat(lines.at(-2)); const hz = Number(lines.at(-1)) || 100;
          const prev = this.status.service.state;
          const pid = Number(kv.MainPID) || null;
          const since = kv.ActiveEnterTimestampMonotonic && Number(kv.ActiveEnterTimestampMonotonic) > 0
            ? Date.now() - (uptime * 1e6 - Number(kv.ActiveEnterTimestampMonotonic)) / 1000 : null;
          this.status.service = { state: kv.ActiveState, sub: kv.SubState, pid, since: since ? Math.round(since) : null };
          if (pid) await this.#procStats(pid, hz); else { this.status.cpu = null; this.status.rssMB = null; }
          if (prev !== kv.ActiveState) {
            this.emit('service', { from: prev, to: kv.ActiveState });
            if (kv.ActiveState !== 'active') this.status.readyAt = null;
            if (kv.ActiveState === 'active') this.mgmt?.kick();
          }
        }
        this.status.error = null;
      } catch (e) { this.#setError(`cannot reach ${this.host.label}: ${e.message}`); this.status.service.state = 'unreachable'; }
      if (this.running) { await this.#refreshPlayers(); this.#checkEmptyRestart(); }
      else { this.status.online = false; this.status.players = []; this.status.tps = this.status.mspt = null; }
      this.#emitStatus();
    })().finally(() => { this.polling = null; });
    return this.polling;
  }

  async #procStats(pid, hz) {
    const out = await this.host.sh(`cat /proc/${pid}/stat /proc/${pid}/status 2>/dev/null | head -c 8000`).catch(() => '');
    const stat = out.split('\n')[0]; const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = Number(fields[11]) + Number(fields[12]);
    const now = Date.now();
    if (this.lastCpu && this.lastCpu.pid === pid) {
      const dt = (now - this.lastCpu.at) / 1000;
      this.status.cpu = dt > 0 ? Math.max(0, Math.round(((ticks - this.lastCpu.ticks) / hz / dt) * 1000) / 10) : null;
    }
    this.lastCpu = { pid, ticks, at: now };
    const rss = out.match(/VmRSS:\s+(\d+)/); this.status.rssMB = rss ? Math.round(Number(rss[1]) / 1024) : null;
    if (!this.status.heapMaxMB || this.heapPid !== pid) {
      this.heapPid = pid;
      const cmdline = await this.host.sh(`tr '\\0' ' ' < /proc/${pid}/cmdline`).catch(() => '');
      const m = cmdline.match(/-Xmx(\d+)([kKmMgG]?)/);
      this.status.heapMaxMB = m ? Math.round(Number(m[1]) * ({ g: 1024, m: 1, k: 1 / 1024, '': 1 / 1048576 })[m[2].toLowerCase()]) : null;
    }
  }

  async #refreshPlayers() {
    if (this.mgmt?.connected) {
      try {
        const st = await this.mgmt.call('server/status');
        this.status.online = !!st.started;
        this.status.version = st.version?.name || this.status.version;
        this.status.protocol = st.version?.protocol ?? null;
        this.status.players = (st.players || []).map((p) => ({ name: p.name, id: p.id }));
        return;
      } catch { /* fall through to RCON */ }
    }
    const list = await this.query('list uuids');
    if (list === null) { this.status.online = this.status.channels.log && this.running; return; }
    this.status.online = true;
    const m = list.match(/online:\s*(.*)$/s);
    this.status.players = m && m[1].trim() ? m[1].split(/,\s*/).map((s) => {
      const mm = s.trim().match(/^(\S+)(?: \(([0-9a-f-]{36})\))?/); return mm ? { name: mm[1], id: mm[2] || null } : null;
    }).filter(Boolean) : [];
  }

  async #tickQuery() {
    if (!this.running || !this.rcon) return;
    const r = await this.query('tick query');
    if (!r) return;
    const target = r.match(/Target tick rate: ([\d.]+)/); const avg = r.match(/Average time per tick: ([\d.]+)ms/);
    this.status.paused = /frozen|paused/i.test(r.split('\n')[0]) || this.status.paused && !/running normally/i.test(r);
    if (/running normally|sprinting|overloaded|behind/i.test(r)) this.status.paused = false;
    if (avg) {
      const mspt = Number(avg[1]); const tr = target ? Number(target[1]) : 20;
      this.status.mspt = mspt;
      this.status.tps = Math.round(Math.min(tr, 1000 / Math.max(mspt, 1e-6)) * 10) / 10;
      const pct = r.match(/P50: ([\d.]+)ms P95: ([\d.]+)ms P99: ([\d.]+)ms/);
      this.status.msptPct = pct ? { p50: +pct[1], p95: +pct[2], p99: +pct[3] } : null;
    }
    this.emit('tick', { tps: this.status.tps, mspt: this.status.mspt });
  }

  #onNotification(method, params) {
    this.emit('notification', { method, params, t: Date.now() });
    if (method.startsWith('players/') || method === 'server/started' || method === 'server/stopping') this.#refreshPlayers().then(() => this.#emitStatus());
    if (method === 'server/status' && params) {
      this.status.players = (params.players || []).map((p) => ({ name: p.name, id: p.id }));
      this.status.online = !!params.started; this.status.version = params.version?.name || this.status.version;
      this.#emitStatus();
    }
  }

  // Server log hints that don't need polling.
  #watchLog(l) {
    if (/Server empty for \d+ seconds, pausing/.test(l.msg)) { this.status.paused = true; this.#emitStatus(); }
    else if (/ joined the game$/.test(l.msg)) { this.status.paused = false; }
    // without the management API (before 1.21.9) the log is the only place that tells the version
    const v = l.msg.match(/^(?:Loading Minecraft|Starting minecraft server version) (\S+)/);
    if (v) this.status.version = v[1];
    if (/^Done \([\d.]+s\)! For help/.test(l.msg)) { if (this.running) this.status.readyAt = Date.now(); this.mgmt?.kick(); this.#poll(); }
  }
}

// Strip § formatting codes from command replies.
export const stripFormatting = (s) => String(s ?? '').replace(/§[0-9a-fk-orx]/gi, '');
