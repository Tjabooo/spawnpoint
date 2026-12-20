// Follows logs/latest.log on the host (tail -F survives the rotation on every restart) and parses lines.
import { EventEmitter } from 'node:events';
import { q } from './host.js';

const LINE = /^\[(\d\d:\d\d:\d\d)\] \[([^\]]*?)\/([A-Z]+)\]: ?(.*)$/;

export function parseLogLine(raw, prevLevel = 'INFO') {
  const m = raw.match(LINE);
  if (m) return { time: m[1], thread: m[2], level: m[3], msg: m[4], cont: false };
  return { time: null, thread: null, level: prevLevel, msg: raw, cont: true }; // stack trace / multi-line continuation
}

export class LogTail extends EventEmitter {
  constructor(host, file, { keep = 3000 } = {}) {
    super();
    this.host = host; this.file = file; this.keep = keep;
    this.lines = []; this.seq = 0; this.stopped = false; this.lastLevel = 'INFO';
  }

  start(backlogLines = 400) {
    if (this.stopped) return;
    // -n: backlog on (re)connect; we drop exact duplicates of what we already hold so reconnects don't double lines.
    const child = this.host.stream(`exec tail -n ${backlogLines} -F ${q(this.file)} 2>/dev/null`);
    this.child = child;
    let buf = '';
    const backlog = new Set(this.lines.slice(-400).map((l) => l.raw));
    let replaying = backlog.size > 0;
    const replayUntil = Date.now() + 1500;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      this.emit('state', true);
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const raw = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
        if (replaying && Date.now() < replayUntil && backlog.has(raw)) continue;
        replaying = false;
        this.#push(raw);
      }
    });
    child.on('exit', () => {
      this.emit('state', false);
      if (!this.stopped) setTimeout(() => this.start(), 3000).unref();
    });
  }

  #push(raw) {
    const p = parseLogLine(raw, this.lastLevel);
    if (!p.cont) this.lastLevel = p.level;
    const line = { seq: ++this.seq, at: Date.now(), raw, ...p };
    this.lines.push(line);
    if (this.lines.length > this.keep) this.lines.splice(0, this.lines.length - this.keep);
    this.emit('line', line);
  }

  // Follow the path again from scratch, e.g. after a profile switch re-pointed the server folder symlink: a running
  // tail -F keeps watching the old folder. No backlog: the other folder's old log isn't news.
  restart() {
    if (this.stopped) return;
    const c = this.child; this.child = null;
    if (c) { c.removeAllListeners('exit'); c.kill(); }
    this.start(0);
  }

  since(seq = 0, limit = 1000) { return this.lines.filter((l) => l.seq > seq).slice(-limit); }
  stop() { this.stopped = true; this.child?.kill(); }
}
