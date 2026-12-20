// Minimal zip reader (no dependencies): reads the central directory of a zip/jar held in memory and extracts
// stored or deflated entries. Enough for Minecraft client jars (no encryption, no multi-disk).
import zlib from 'node:zlib';

export class Zip {
  constructor(buf) {
    this.buf = buf;
    this.entries = new Map();
    const eocd = findEocd(buf);
    let count = buf.readUInt16LE(eocd + 10);
    let cdSize = buf.readUInt32LE(eocd + 12);
    let cdOff = buf.readUInt32LE(eocd + 16);
    // zip64: the EOCD64 locator sits right before the EOCD record
    if ((count === 0xffff || cdOff === 0xffffffff) && eocd >= 20 && buf.readUInt32LE(eocd - 20) === 0x07064b50) {
      const z = Number(buf.readBigUInt64LE(eocd - 12));
      if (buf.readUInt32LE(z) !== 0x06064b50) throw new Error('zip: bad zip64 record');
      count = Number(buf.readBigUInt64LE(z + 32)); cdSize = Number(buf.readBigUInt64LE(z + 40)); cdOff = Number(buf.readBigUInt64LE(z + 48));
    }
    let p = cdOff;
    const end = cdOff + cdSize;
    for (let i = 0; i < count && p < end; i++) {
      if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip: bad central directory');
      const method = buf.readUInt16LE(p + 10);
      let compSize = buf.readUInt32LE(p + 20); let size = buf.readUInt32LE(p + 24);
      const nameLen = buf.readUInt16LE(p + 28); const extraLen = buf.readUInt16LE(p + 30); const commentLen = buf.readUInt16LE(p + 32);
      let offset = buf.readUInt32LE(p + 42);
      const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
      // zip64 extra field
      let x = p + 46 + nameLen; const xEnd = x + extraLen;
      while (x + 4 <= xEnd) {
        const id = buf.readUInt16LE(x); const len = buf.readUInt16LE(x + 2); let q = x + 4;
        if (id === 0x0001) {
          if (size === 0xffffffff) { size = Number(buf.readBigUInt64LE(q)); q += 8; }
          if (compSize === 0xffffffff) { compSize = Number(buf.readBigUInt64LE(q)); q += 8; }
          if (offset === 0xffffffff) { offset = Number(buf.readBigUInt64LE(q)); q += 8; }
        }
        x += 4 + len;
      }
      if (!name.endsWith('/')) this.entries.set(name, { name, method, compSize, size, offset });
      p += 46 + nameLen + extraLen + commentLen;
    }
  }

  names() { return [...this.entries.keys()]; }
  has(name) { return this.entries.has(name); }

  read(name) {
    const e = typeof name === 'string' ? this.entries.get(name) : name;
    if (!e) return null;
    const b = this.buf;
    if (b.readUInt32LE(e.offset) !== 0x04034b50) throw new Error(`zip: bad local header for ${e.name}`);
    const start = e.offset + 30 + b.readUInt16LE(e.offset + 26) + b.readUInt16LE(e.offset + 28);
    const data = b.subarray(start, start + e.compSize);
    if (e.method === 0) return Buffer.from(data);
    if (e.method === 8) return zlib.inflateRawSync(data);
    throw new Error(`zip: unsupported compression method ${e.method} for ${e.name}`);
  }
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) if (buf.readUInt32LE(i) === 0x06054b50) return i;
  throw new Error('zip: end of central directory not found (not a zip file?)');
}
