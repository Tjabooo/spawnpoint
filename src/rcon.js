// Minimal Source RCON client (the protocol Minecraft uses), one TCP connection, queued requests.
import net from 'node:net';

const AUTH = 3, EXEC = 2, RESPONSE = 0;

export class Rcon {
  constructor({ host = '127.0.0.1', port, password, timeout = 8000 }) {
    Object.assign(this, { host, port, password, timeout });
    this.sock = null; this.buf = Buffer.alloc(0); this.nextId = 1; this.pending = new Map(); this.ready = null;
  }

  connect() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      const sock = net.connect({ host: this.host, port: this.port });
      const fail = (err) => { this.close(); reject(err); };
      sock.setNoDelay(true);
      sock.once('error', fail);
      sock.on('data', (d) => this.#onData(d));
      sock.on('close', () => this.close(new Error('rcon connection closed')));
      sock.once('connect', () => {
        this.sock = sock;
        sock.off('error', fail);
        sock.on('error', () => {});
        this.#request(AUTH, this.password).then((p) => {
          if (p.id === -1) fail(new Error('rcon authentication failed (wrong rcon.password?)'));
          else resolve();
        }, fail);
      });
      setTimeout(() => fail(new Error('rcon connect timeout')), this.timeout).unref();
    });
    return this.ready;
  }

  close(err = new Error('rcon closed')) {
    if (this.sock) { this.sock.destroy(); this.sock = null; }
    this.ready = null; this.buf = Buffer.alloc(0);
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  // Responses over 4096 bytes arrive as several packets with the same id. Minecraft closes the connection on the
  // usual "empty RESPONSE_VALUE end marker" trick, so a packet shorter than the split size ends the reply, and a
  // full-size packet waits briefly for more.
  // Requests are sent one at a time: Minecraft's RCON reads one packet per socket read and drops the connection
  // when several pipelined packets arrive together.
  command(cmd) {
    const run = async () => { await this.connect(); return (await this.#request(EXEC, cmd)).body; };
    const p = (this.queue || Promise.resolve()).then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  #request(type, body) {
    const id = (this.nextId = (this.nextId % 0x7ffffff0) + 1);
    const payload = Buffer.from(body, 'utf8');
    const pkt = Buffer.alloc(14 + payload.length);
    pkt.writeInt32LE(10 + payload.length, 0); pkt.writeInt32LE(id, 4); pkt.writeInt32LE(type, 8);
    payload.copy(pkt, 12);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('rcon timeout')); this.close(); }, this.timeout);
      const done = (v) => { clearTimeout(timer); this.pending.delete(id); resolve(v); };
      this.pending.set(id, { type, parts: [], idle: null, done, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.sock.write(pkt);
    });
  }

  #onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= 4) {
      const len = this.buf.readInt32LE(0);
      if (this.buf.length < 4 + len) break;
      const id = this.buf.readInt32LE(4);
      const raw = this.buf.subarray(12, 4 + len - 2);
      this.buf = this.buf.subarray(4 + len);
      if (id === -1) { // auth failure
        for (const p of this.pending.values()) if (p.type === AUTH) p.done({ id: -1 });
        continue;
      }
      const p = this.pending.get(id);
      if (!p) continue;
      p.parts.push(raw);
      clearTimeout(p.idle);
      const finish = () => p.done({ id, body: Buffer.concat(p.parts).toString('utf8') });
      if (raw.length < 4000) finish();
      else p.idle = setTimeout(finish, 150);
    }
  }
}
