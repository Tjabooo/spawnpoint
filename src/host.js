// Where a Minecraft server lives: this machine (LocalHost) or another one reached over SSH (SshHost).
// Every operation is a POSIX shell command, so both hosts share one implementation.
import { spawn } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
let tmpSeq = 0; // writeFile temp-name counter

export const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

class BaseHost {
  constructor(cfg) { this.cfg = cfg; this.home = null; }

  // Run a shell command; resolves { code, stdout: Buffer, stderr: string }. Never rejects on a non-zero exit.
  run(cmd, { input, timeout = 60000, maxBuffer = 256 * 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
      const child = this.spawn(cmd);
      const out = []; let size = 0; const err = [];
      let killed = false;
      const timer = timeout ? setTimeout(() => { killed = true; child.kill('SIGKILL'); }, timeout) : null;
      child.stdout.on('data', (d) => { size += d.length; if (size > maxBuffer) { killed = true; child.kill('SIGKILL'); } else out.push(d); });
      child.stderr.on('data', (d) => err.push(d));
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('close', (code) => {
        clearTimeout(timer);
        const stderr = Buffer.concat(err).toString('utf8');
        resolve({ code: killed ? -1 : code, stdout: Buffer.concat(out), stderr: killed ? `${stderr}\n(killed: timeout or output too large)` : stderr });
      });
      if (input !== undefined) {
        child.stdin.on('error', () => {});
        if (typeof input?.pipe === 'function') input.pipe(child.stdin);
        else child.stdin.end(input);
      } else child.stdin.end();
    });
  }

  // Run and return stdout as text; throws with stderr on a non-zero exit.
  async sh(cmd, opts) {
    const r = await this.run(cmd, opts);
    if (r.code !== 0) {
      const e = new Error((r.stderr || r.stdout.toString()).trim().split('\n').slice(-3).join(' ') || `exit ${r.code}`);
      e.code = r.code; throw e;
    }
    return r.stdout.toString('utf8');
  }

  async resolveHome() {
    if (!this.home) this.home = (await this.sh('printf %s "$HOME"')).trim();
    return this.home;
  }

  // Expand ~ and $XDG_RUNTIME_DIR in configured remote paths.
  async expand(p) {
    if (!p) return p;
    if (p.startsWith('~')) p = (await this.resolveHome()) + p.slice(1);
    if (p.includes('$XDG_RUNTIME_DIR') || p.includes('%t')) {
      this.runtime ??= (await this.sh('printf %s "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"')).trim();
      p = p.replace('$XDG_RUNTIME_DIR', this.runtime).replace('%t', this.runtime);
    }
    return p;
  }

  readFile(p, opts) { return this.run(`cat -- ${q(p)}`, opts).then((r) => { if (r.code) throw Object.assign(new Error(r.stderr.trim() || `cannot read ${p}`), { code: 'ENOENT' }); return r.stdout; }); }

  // Atomic write: temp file in the same directory, then rename. data: string | Buffer | Readable
  async writeFile(p, data, { mode } = {}) {
    const tmp = `${p}.spawnpoint-tmp-${process.pid}-${Date.now()}-${++tmpSeq}`; // unique even for two writes in the same ms
    const chmod = mode ? ` && chmod ${mode.toString(8)} ${q(tmp)}` : '';
    // keep the original file mode when replacing
    const keep = ` && { [ -e ${q(p)} ] && chmod --reference=${q(p)} ${q(tmp)} 2>/dev/null; true; }`;
    await this.sh(`mkdir -p -- ${q(path.posix.dirname(p))} && cat > ${q(tmp)}${keep}${chmod} && mv -f -- ${q(tmp)} ${q(p)}`, { input: data, timeout: 0 });
  }

  exists(p) { return this.run(`[ -e ${q(p)} ]`).then((r) => r.code === 0); }

  // Long-running command whose stdout is consumed as a stream (e.g. tail -F). Returns the ChildProcess.
  stream(cmd) { return this.spawn(cmd); }
}

export class LocalHost extends BaseHost {
  get label() { return os.hostname(); }
  spawn(cmd) { return spawn('sh', ['-c', cmd], { stdio: ['pipe', 'pipe', 'pipe'] }); }
  async forward(port, remoteHost = '127.0.0.1') { return { host: remoteHost === 'localhost' ? '127.0.0.1' : remoteHost, port, close() {} }; }
  close() {}
}

export class SshHost extends BaseHost {
  constructor(cfg) {
    super(cfg);
    this.target = cfg.target;
    const rt = process.env.XDG_RUNTIME_DIR || os.tmpdir();
    this.base = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
      '-o', 'ControlMaster=auto', '-o', `ControlPath=${rt}/spawnpoint-ssh-%C`, '-o', 'ControlPersist=10m',
      ...(cfg.port ? ['-p', String(cfg.port)] : []), ...(cfg.identity ? ['-i', cfg.identity] : []), ...(cfg.sshArgs || [])];
    this.forwards = new Set();
  }
  get label() { return this.target; }
  spawn(cmd) { return spawn('ssh', [...this.base, this.target, '--', `exec sh -c ${q(cmd)}`], { stdio: ['pipe', 'pipe', 'pipe'] }); }

  // Keep a supervised `ssh -N -L` alive and return the local end. Reconnects when ssh dies.
  async forward(remotePort, remoteHost = 'localhost') {
    const localPort = await freePort();
    const fw = { host: '127.0.0.1', port: localPort, child: null, closed: false, close: () => { fw.closed = true; fw.child?.kill(); this.forwards.delete(fw); } };
    const start = () => {
      if (fw.closed) return;
      // forwards get their own connection (no ControlMaster) so a master restart doesn't kill them
      const own = this.base.filter((a, i, arr) => !(a.startsWith('Control') || (a === '-o' && arr[i + 1]?.startsWith('Control'))));
      const child = spawn('ssh', [...own, '-N', '-o', 'ExitOnForwardFailure=yes', '-L', `127.0.0.1:${localPort}:${remoteHost}:${remotePort}`, this.target], { stdio: 'ignore' });
      fw.child = child;
      child.on('exit', () => { if (!fw.closed) setTimeout(start, 3000).unref(); });
    };
    start();
    this.forwards.add(fw);
    await waitPort(localPort, 10000).catch(() => {});
    return fw;
  }
  close() { for (const f of [...this.forwards]) f.close(); spawn('ssh', [...this.base, '-O', 'exit', this.target], { stdio: 'ignore' }); }
}

export function createHost(cfg = { type: 'local' }) {
  if (cfg.type === 'ssh') return new SshHost(cfg);
  return new LocalHost(cfg);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

export function waitPort(port, ms, host = '127.0.0.1') {
  const until = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const s = net.connect({ port, host }, () => { s.destroy(); resolve(); });
      s.on('error', () => { s.destroy(); if (Date.now() > until) reject(new Error('port not open')); else setTimeout(tryOnce, 200); });
    };
    tryOnce();
  });
}
