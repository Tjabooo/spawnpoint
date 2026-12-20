// Client for Minecraft's built-in Server Management Protocol (JSON-RPC 2.0 over WebSocket, Java Edition 1.21.9+).
// Methods are "minecraft:players", "minecraft:allowlist/add", ...; notifications arrive as
// "minecraft:notification/players/joined" etc. Schema: docs/management-api-*.json (from rpc.discover).
import { EventEmitter } from 'node:events';

export class Management extends EventEmitter {
  constructor({ url, secret, timeout = 10000 }) {
    super();
    Object.assign(this, { url, secret, timeout });
    this.ws = null; this.id = 0; this.pending = new Map(); this.connected = false; this.closed = false; this.backoff = 1000;
  }

  start() { this.closed = false; this.#open(); return this; }

  #open() {
    if (this.closed) return;
    let ws;
    try { ws = new WebSocket(this.url, { headers: { Authorization: `Bearer ${this.secret}` } }); } catch (e) { this.#retry(e); return; }
    this.ws = ws;
    ws.onopen = () => { this.connected = true; this.backoff = 1000; this.emit('open'); };
    ws.onmessage = (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id); this.pending.delete(msg.id); clearTimeout(p.timer);
        if (msg.error) p.reject(Object.assign(new Error(msg.error.message || 'rpc error'), { rpc: msg.error }));
        else p.resolve(msg.result);
      } else if (msg.method) this.emit('notification', msg.method.replace(/^minecraft:notification\//, ''), msg.params?.[0] ?? msg.params);
    };
    ws.onclose = () => {
      const was = this.connected; this.connected = false; this.ws = null;
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('management connection closed')); }
      this.pending.clear();
      if (was) this.emit('close');
      this.#retry();
    };
    ws.onerror = () => {};
  }

  #retry() {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.#open(), this.backoff);
    this.retryTimer.unref?.();
    this.backoff = Math.min(this.backoff * 2, 15000);
  }

  // Reconnect right away (e.g. right after the server started).
  kick() { if (!this.connected && !this.closed) { this.backoff = 1000; clearTimeout(this.retryTimer); if (!this.ws) this.#open(); } }

  call(method, params) {
    if (!this.connected) return Promise.reject(new Error('management API not connected'));
    const id = ++this.id;
    const full = method.includes(':') ? method : `minecraft:${method}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${full} timed out`)); }, this.timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method: full, ...(params === undefined ? {} : { params: Array.isArray(params) ? params : [params] }) }));
    });
  }

  stop() { this.closed = true; clearTimeout(this.retryTimer); this.ws?.close(); }
}
