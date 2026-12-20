// Tiny PNG codec (no dependencies) for Minecraft textures: decode any non-interlaced PNG to RGBA, encode RGBA.
import zlib from 'node:zlib';

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// → { width, height, data: Uint8Array RGBA }
export function decodePng(buf) {
  if (!buf || buf.length < 8 || !SIG.equals(buf.subarray(0, 8))) throw new Error('png: not a PNG');
  let p = 8; let ihdr = null; let palette = null; let trns = null; const idat = [];
  while (p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p); const type = buf.toString('latin1', p + 4, p + 8); const d = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') ihdr = { w: d.readUInt32BE(0), h: d.readUInt32BE(4), depth: d[8], ct: d[9], interlace: d[12] };
    else if (type === 'PLTE') palette = d;
    else if (type === 'tRNS') trns = d;
    else if (type === 'IDAT') idat.push(d);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (!ihdr) throw new Error('png: no IHDR');
  const { w, h, depth, ct } = ihdr;
  if (ihdr.interlace) throw new Error('png: interlaced PNGs are not supported');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  if (!channels) throw new Error(`png: colour type ${ct}`);
  const bpp = Math.max(1, (channels * depth) >> 3); // bytes per pixel for filtering
  const stride = Math.ceil((w * channels * depth) / 8);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(stride * h);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)]; const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = px.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[x - bpp] : 0; const b = prev[x]; const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pp = a + b - c; const pa = Math.abs(pp - a); const pb = Math.abs(pp - b); const pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[x] = v & 255;
    }
    prev = out;
  }
  const data = new Uint8Array(w * h * 4);
  const sample = (row, i) => { // i-th sample of a row, scaled to 8 bits
    if (depth === 8) return px[row * stride + i];
    if (depth === 16) return px[row * stride + i * 2];
    const perByte = 8 / depth; const byte = px[row * stride + Math.floor(i / perByte)];
    const shift = 8 - depth * ((i % perByte) + 1); return (byte >> shift) & ((1 << depth) - 1);
  };
  const scale = depth < 8 ? 255 / ((1 << depth) - 1) : 1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4;
    if (ct === 3) {
      const i = sample(y, x);
      data[o] = palette[i * 3]; data[o + 1] = palette[i * 3 + 1]; data[o + 2] = palette[i * 3 + 2];
      data[o + 3] = trns && i < trns.length ? trns[i] : 255;
    } else if (ct === 0 || ct === 4) {
      const g = Math.round(sample(y, x * channels) * scale);
      data[o] = data[o + 1] = data[o + 2] = g;
      data[o + 3] = ct === 4 ? sample(y, x * 2 + 1) : 255;
      if (ct === 0 && trns && trns.length >= 2 && sample(y, x) === trns.readUInt16BE(0) >> (depth === 16 ? 8 : 0)) data[o + 3] = 0;
    } else {
      data[o] = sample(y, x * channels); data[o + 1] = sample(y, x * channels + 1); data[o + 2] = sample(y, x * channels + 2);
      data[o + 3] = ct === 6 ? sample(y, x * 4 + 3) : 255;
    }
  }
  return { width: w, height: h, data };
}

export function encodePng({ width, height, data }) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) { raw[y * (stride + 1)] = 0; Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1); }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}
