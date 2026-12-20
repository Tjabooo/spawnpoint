// Dependency-free archive helpers: read ZIP files (jars, .mrpack) from a Buffer, write ZIP files (modpack export)
// and write POSIX tar streams (to unpack files on a host with plain `tar -x`).
import zlib from 'node:zlib';

const EOCD = 0x06054b50, CEN = 0x02014b50, LOC = 0x04034b50, Z64_EOCD = 0x06064b50, Z64_LOC = 0x07064b50;

// Find the end-of-central-directory record. Returns { cdOffset, cdSize, count } (zip64 aware).
export function zipDirectoryInfo(buf, baseOffset = 0) {
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) !== EOCD) continue;
    let count = buf.readUInt16LE(i + 10), cdSize = buf.readUInt32LE(i + 12), cdOffset = buf.readUInt32LE(i + 16);
    if ((cdOffset === 0xffffffff || count === 0xffff) && i >= 20 && buf.readUInt32LE(i - 20) === Z64_LOC) {
      const z = Number(buf.readBigUInt64LE(i - 12)) - baseOffset;
      if (z >= 0 && buf.readUInt32LE(z) === Z64_EOCD) {
        count = Number(buf.readBigUInt64LE(z + 32)); cdSize = Number(buf.readBigUInt64LE(z + 40)); cdOffset = Number(buf.readBigUInt64LE(z + 48));
      }
    }
    return { cdOffset, cdSize, count, eocdAt: i };
  }
  throw new Error('not a zip file (no end of central directory)');
}

// Parse central directory entries. `cd` is a Buffer holding exactly the central directory.
export function parseCentralDirectory(cd) {
  const out = [];
  let p = 0;
  while (p + 46 <= cd.length && cd.readUInt32LE(p) === CEN) {
    const flags = cd.readUInt16LE(p + 8), method = cd.readUInt16LE(p + 10);
    let compSize = cd.readUInt32LE(p + 20), size = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28), extraLen = cd.readUInt16LE(p + 30), commentLen = cd.readUInt16LE(p + 32);
    let offset = cd.readUInt32LE(p + 42);
    const name = cd.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen);
    // zip64 extra field
    let e = p + 46 + nameLen; const eEnd = e + extraLen;
    while (e + 4 <= eEnd) {
      const id = cd.readUInt16LE(e), len = cd.readUInt16LE(e + 2);
      if (id === 1) {
        let q = e + 4;
        if (size === 0xffffffff) { size = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (compSize === 0xffffffff) { compSize = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (offset === 0xffffffff) { offset = Number(cd.readBigUInt64LE(q)); q += 8; }
      }
      e += 4 + len;
    }
    out.push({ name, method, compSize, size, offset, dir: name.endsWith('/') });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

// Decompress one entry given a buffer that starts at the entry's local header.
export function inflateEntry(local, entry) {
  if (local.readUInt32LE(0) !== LOC) throw new Error(`bad local header for ${entry.name}`);
  const start = 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  const data = local.subarray(start, start + entry.compSize);
  if (data.length < entry.compSize) throw new Error(`truncated entry ${entry.name}`);
  if (entry.method === 0) return Buffer.from(data);
  if (entry.method === 8) return zlib.inflateRawSync(data, { maxOutputLength: Math.max(entry.size, 1) * 2 + 1024 });
  throw new Error(`unsupported compression method ${entry.method} for ${entry.name}`);
}

// Whole-buffer reader: const z = readZip(buf); z.names(); z.read('fabric.mod.json') → Buffer | null
export function readZip(buf) {
  const info = zipDirectoryInfo(buf);
  const entries = parseCentralDirectory(buf.subarray(info.cdOffset, info.cdOffset + info.cdSize));
  const byName = new Map(entries.map((e) => [e.name, e]));
  return {
    entries,
    has: (n) => byName.has(n),
    names: () => entries.map((e) => e.name),
    read(n) { const e = byName.get(n); return e ? inflateEntry(buf.subarray(e.offset), e) : null; },
    text(n) { const b = this.read(n); return b ? b.toString('utf8').replace(/^﻿/, '') : null; },
  };
}

// ---------- writer ----------
// writeZip([{ name, data: Buffer|string, store?: bool }]) → Buffer
export function writeZip(files) {
  const parts = []; const central = []; let offset = 0;
  const dosTime = toDos(new Date());
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    const crc = zlib.crc32(raw);
    const deflated = f.store ? null : zlib.deflateRawSync(raw, { level: 9 });
    const useStore = !deflated || deflated.length >= raw.length;
    const body = useStore ? raw : deflated; const method = useStore ? 0 : 8;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(LOC, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime.time, 10); lh.writeUInt16LE(dosTime.date, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(CEN, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(dosTime.time, 12); ch.writeUInt16LE(dosTime.date, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(f.name.endsWith('/') ? 0x10 : 0, 38); ch.writeUInt32LE(offset, 42);
    parts.push(lh, name, body); central.push(ch, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}
function toDos(d) {
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}

// ---------- tar ----------
// writeTar([{ name, data, mode? }]) → Buffer (ustar, PAX headers for long names). Directories are created by tar.
export function writeTar(files) {
  const blocks = [];
  const header = (name, size, type = '0', mode = 0o644) => {
    const b = Buffer.alloc(512);
    b.write(name, 0, 100, 'utf8');
    b.write(mode.toString(8).padStart(7, '0') + '\0', 100, 'ascii');
    b.write('0000000\0', 108, 'ascii'); b.write('0000000\0', 116, 'ascii');
    b.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
    b.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 'ascii');
    b.write('        ', 148, 'ascii'); b.write(type, 156, 'ascii');
    b.write('ustar\0', 257, 'ascii'); b.write('00', 263, 'ascii');
    let sum = 0; for (const x of b) sum += x;
    b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
    return b;
  };
  const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);
  for (const f of files) {
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    let name = f.name;
    if (Buffer.byteLength(name) > 99) {
      // PAX record: "<len> path=<name>\n" where <len> counts its own digits too
      const rec = (k, v) => { const s = ` ${k}=${v}\n`; const n = Buffer.byteLength(s); let len = n + String(n).length; if (String(len).length > String(n).length) len = n + String(len).length; return `${len}${s}`; };
      const pax = Buffer.from(rec('path', name), 'utf8');
      blocks.push(header('PaxHeader', pax.length, 'x'), pax, pad(pax.length));
      name = name.slice(-90).replace(/^[^/]*\//, '') || 'file';
    }
    blocks.push(header(name, data.length, '0', f.mode || 0o644), data, pad(data.length));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

// Safe relative path for archive entries: no absolute paths, no .., no backslashes.
export function safeRelPath(p) {
  const s = String(p).replace(/\\/g, '/');
  if (!s || s.startsWith('/') || /^[a-zA-Z]:/.test(s)) return null;
  const parts = s.split('/').filter((x) => x && x !== '.');
  if (parts.some((x) => x === '..')) return null;
  return parts.join('/') || null;
}
