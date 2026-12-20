// Server List Ping: what the Minecraft multiplayer screen does to show a server (Java Edition 1.7+ protocol).
// Handshake (next state 1) → status request → JSON response, then ping/pong for the round-trip time.
import net from 'node:net';

// ---------- VarInt framing ----------
export function varInt(n) {
  const out = []; n >>>= 0;
  do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n);
  return Buffer.from(out);
}
// Read a VarInt at offset → [value, bytesUsed] or null when the buffer is too short.
export function readVarInt(buf, off = 0) {
  let val = 0; let shift = 0;
  for (let i = 0; i < 5; i++) {
    if (off + i >= buf.length) return null;
    const b = buf[off + i];
    val |= (b & 0x7f) << shift;
    if (!(b & 0x80)) return [val | 0, i + 1];
    shift += 7;
  }
  throw new Error('VarInt too long');
}
const mcString = (s) => { const b = Buffer.from(String(s), 'utf8'); return Buffer.concat([varInt(b.length), b]); };
export const packet = (id, ...parts) => { const body = Buffer.concat([varInt(id), ...parts]); return Buffer.concat([varInt(body.length), body]); };

export function handshake(host, port, protocol = -1) {
  const p = Buffer.alloc(2); p.writeUInt16BE(port);
  return packet(0x00, varInt(protocol), mcString(host), p, varInt(1));
}

// ---------- text components → legacy § string ----------
const COLORS = { black: '0', dark_blue: '1', dark_green: '2', dark_aqua: '3', dark_red: '4', dark_purple: '5', gold: '6', gray: '7',
  dark_gray: '8', blue: '9', green: 'a', aqua: 'b', red: 'c', light_purple: 'd', yellow: 'e', white: 'f' };
const RGB = { 0: 0x000000, 1: 0x0000aa, 2: 0x00aa00, 3: 0x00aaaa, 4: 0xaa0000, 5: 0xaa00aa, 6: 0xffaa00, 7: 0xaaaaaa, 8: 0x555555,
  9: 0x5555ff, a: 0x55ff55, b: 0x55ffff, c: 0xff5555, d: 0xff55ff, e: 0xffff55, f: 0xffffff };
export function nearestColor(hex) {
  const v = parseInt(hex.replace('#', ''), 16); const r = v >> 16, g = (v >> 8) & 255, b = v & 255;
  let best = 'f'; let bd = Infinity;
  for (const [c, x] of Object.entries(RGB)) { const d = (r - (x >> 16)) ** 2 + (g - ((x >> 8) & 255)) ** 2 + (b - (x & 255)) ** 2; if (d < bd) { bd = d; best = c; } }
  return best;
}
const FMT = [['bold', 'l'], ['italic', 'o'], ['underlined', 'n'], ['strikethrough', 'm'], ['obfuscated', 'k']];
export function componentToLegacy(c, inherited = {}) {
  if (c == null) return '';
  if (typeof c === 'string') return Object.keys(inherited).length ? componentToLegacy({ text: c }, inherited) : c;
  if (Array.isArray(c)) return c.map((x) => componentToLegacy(x, inherited)).join('');
  const style = { ...inherited };
  if (c.color) style.color = COLORS[c.color] ?? (c.color.startsWith('#') ? nearestColor(c.color) : style.color);
  for (const [k] of FMT) if (c[k] !== undefined) style[k] = !!c[k];
  let text = c.text ?? c.translate ?? '';
  if (typeof text !== 'string') text = String(text);
  let prefix = '';
  if (text) {
    prefix = '§r' + (style.color ? '§' + style.color : '');
    for (const [k, code] of FMT) if (style[k]) prefix += '§' + code;
  }
  return (text ? prefix + text : '') + (c.extra ? c.extra.map((x) => componentToLegacy(x, style)).join('') : '');
}
// Tidy a legacy string: drop a leading reset and redundant codes at the very end.
export const tidyLegacy = (s) => String(s).replace(/^(§r)+/, '').replace(/(§[0-9a-fk-or])+$/i, '');

// ---------- the ping ----------
// ping({ host, port, timeout, hostname }) → { latency, version: { name, protocol }, players: { max, online, sample }, motd (legacy §),
//   favicon (data URL | null), enforcesSecureChat, raw } ; throws Error with .stage ('connect' | 'status' | 'timeout').
export function ping({ host, port = 25565, timeout = 5000, hostname, protocol = -1 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    let buf = Buffer.alloc(0); let stage = 'connect'; let status = null; let pingSent = 0; let connectedAt = 0;
    const done = (err, val) => { clearTimeout(timer); sock.destroy(); err ? reject(err) : resolve(val); };
    const fail = (msg) => done(Object.assign(new Error(msg), { stage }));
    const timer = setTimeout(() => {
      // got the status but no pong: still useful, report without latency
      if (status) done(null, { ...status, latency: null });
      else fail(stage === 'connect' ? `no answer from ${host}:${port} (timed out)` : `${host}:${port} accepted the connection but never answered like a Minecraft server`);
    }, timeout);
    sock.setNoDelay(true);
    sock.on('connect', () => {
      stage = 'status'; connectedAt = Date.now();
      sock.write(Buffer.concat([handshake(hostname || host, port, protocol), packet(0x00)]));
    });
    sock.on('error', (e) => fail(e.code === 'ECONNREFUSED' ? `nothing is listening on ${host}:${port} (connection refused)`
      : e.code === 'ECONNRESET' ? `${host}:${port} accepted the connection, then dropped it (whatever is behind it is not answering)`
      : e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH' ? `${host} is unreachable from here` : e.code === 'ENOTFOUND' ? `${host} does not resolve` : e.message));
    sock.on('close', () => { if (status) done(null, { ...status, latency: status.latency ?? null }); else fail(stage === 'connect' ? 'connection closed' : 'the server closed the connection without a status reply'); });
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length > 4 * 1024 * 1024) return fail('status reply too large');
      for (;;) {
        let len; try { len = readVarInt(buf); } catch (e) { return fail(e.message); }
        if (!len || buf.length < len[1] + len[0]) return;
        const body = buf.subarray(len[1], len[1] + len[0]); buf = buf.subarray(len[1] + len[0]);
        const id = readVarInt(body);
        if (!id) return fail('bad packet');
        if (id[0] === 0x00 && !status) {
          const sl = readVarInt(body, id[1]);
          let json;
          try { json = JSON.parse(body.subarray(id[1] + sl[1], id[1] + sl[1] + sl[0]).toString('utf8')); } catch { return fail('the status reply is not valid JSON'); }
          status = parseStatus(json, Date.now() - connectedAt);
          pingSent = Date.now();
          const payload = Buffer.alloc(8); payload.writeBigInt64BE(BigInt(pingSent));
          sock.write(packet(0x01, payload));
        } else if (id[0] === 0x01 && status) {
          return done(null, { ...status, latency: Date.now() - pingSent });
        }
      }
    });
  });
}

export function parseStatus(json, statusMs = null) {
  const desc = json.description;
  return {
    version: { name: json.version?.name ?? null, protocol: json.version?.protocol ?? null },
    players: { max: json.players?.max ?? null, online: json.players?.online ?? null, sample: (json.players?.sample || []).map((p) => ({ name: p.name, id: p.id })) },
    motd: tidyLegacy(componentToLegacy(desc)),
    favicon: typeof json.favicon === 'string' && json.favicon.startsWith('data:image/') ? json.favicon : null,
    enforcesSecureChat: json.enforcesSecureChat ?? null,
    statusMs,
    raw: { ...json, favicon: json.favicon ? '(data URL)' : undefined },
  };
}
