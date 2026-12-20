// Binary NBT reader (Minecraft's Named Binary Tag format, big-endian), e.g. world/players/data/<uuid>.dat.
// Gzip/zlib input is detected and inflated. Output is plain JS: compounds → objects, lists/arrays → arrays,
// numbers → numbers (longs outside the safe integer range → strings), so it has the same shape as parseSnbt().
import zlib from 'node:zlib';

const T = { END: 0, BYTE: 1, SHORT: 2, INT: 3, LONG: 4, FLOAT: 5, DOUBLE: 6, BYTE_ARRAY: 7, STRING: 8, LIST: 9, COMPOUND: 10, INT_ARRAY: 11, LONG_ARRAY: 12 };

export function readNbt(input) {
  let buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
  else if (buf[0] === 0x78 && [0x01, 0x5e, 0x9c, 0xda].includes(buf[1])) buf = zlib.inflateSync(buf);
  const r = new Reader(buf);
  const type = r.u8();
  if (type === T.END) return null;
  if (type !== T.COMPOUND && type !== T.LIST) throw new Error(`NBT: unexpected root tag ${type}`);
  r.string(); // root name (usually empty)
  return r.payload(type, 0);
}

class Reader {
  constructor(buf) { this.b = buf; this.o = 0; }
  need(n) { if (this.o + n > this.b.length) throw new Error('NBT: unexpected end of data'); }
  u8() { this.need(1); return this.b[this.o++]; }
  i8() { this.need(1); return this.b.readInt8(this.o++); }
  i16() { this.need(2); const v = this.b.readInt16BE(this.o); this.o += 2; return v; }
  u16() { this.need(2); const v = this.b.readUInt16BE(this.o); this.o += 2; return v; }
  i32() { this.need(4); const v = this.b.readInt32BE(this.o); this.o += 4; return v; }
  i64() {
    this.need(8); const v = this.b.readBigInt64BE(this.o); this.o += 8;
    return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
  }
  f32() { this.need(4); const v = this.b.readFloatBE(this.o); this.o += 4; return v; }
  f64() { this.need(8); const v = this.b.readDoubleBE(this.o); this.o += 8; return v; }
  string() { const n = this.u16(); this.need(n); const s = decodeMutf8(this.b, this.o, n); this.o += n; return s; }
  len() { const n = this.i32(); if (n < 0 || n > this.b.length) throw new Error('NBT: bad length'); return n; }
  payload(type, depth) {
    if (depth > 512) throw new Error('NBT: nested too deep');
    switch (type) {
      case T.BYTE: return this.i8();
      case T.SHORT: return this.i16();
      case T.INT: return this.i32();
      case T.LONG: return this.i64();
      case T.FLOAT: return this.f32();
      case T.DOUBLE: return this.f64();
      case T.BYTE_ARRAY: { const n = this.len(); const a = []; for (let i = 0; i < n; i++) a.push(this.i8()); return a; }
      case T.STRING: return this.string();
      case T.LIST: {
        const et = this.u8(); const n = this.i32(); const a = [];
        if (n > 0 && et === T.END) throw new Error('NBT: list of END tags');
        for (let i = 0; i < n; i++) a.push(this.payload(et, depth + 1));
        return a;
      }
      case T.COMPOUND: {
        const o = {};
        for (;;) {
          const t = this.u8();
          if (t === T.END) return o;
          const name = this.string();
          o[name] = this.payload(t, depth + 1);
        }
      }
      case T.INT_ARRAY: { const n = this.len(); const a = []; for (let i = 0; i < n; i++) a.push(this.i32()); return a; }
      case T.LONG_ARRAY: { const n = this.len(); const a = []; for (let i = 0; i < n; i++) a.push(this.i64()); return a; }
      default: throw new Error(`NBT: unknown tag type ${type}`);
    }
  }
}

// Java's "modified UTF-8": like UTF-8 but NUL is C0 80 and supplementary characters are CESU-8 surrogate pairs.
function decodeMutf8(b, start, n) {
  let ascii = true;
  for (let i = start; i < start + n; i++) if (b[i] & 0x80) { ascii = false; break; }
  if (ascii) return b.toString('latin1', start, start + n);
  let s = ''; let i = start; const end = start + n;
  while (i < end) {
    const c = b[i++];
    if (c < 0x80) s += String.fromCharCode(c);
    else if ((c & 0xe0) === 0xc0) s += String.fromCharCode(((c & 0x1f) << 6) | (b[i++] & 0x3f));
    else { s += String.fromCharCode(((c & 0x0f) << 12) | ((b[i] & 0x3f) << 6) | (b[i + 1] & 0x3f)); i += 2; }
  }
  return s;
}

// Four signed ints (NBT int-array UUID) → "xxxxxxxx-xxxx-…" string.
export function uuidFromInts(a) {
  if (!Array.isArray(a) || a.length !== 4) return null;
  const hex = a.map((n) => (n >>> 0).toString(16).padStart(8, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
