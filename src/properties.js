// server.properties: Java .properties subset Minecraft writes. Keeps comments and key order on save.

const unescape = (s) => s.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, c) => (c[0] === 'u' && c.length === 5 ? String.fromCharCode(parseInt(c.slice(1), 16))
  : ({ t: '\t', n: '\n', r: '\r', f: '\f' })[c] ?? c));
const escape = (s) => String(s).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/:/g, '\\:').replace(/=/g, '\\=')
  .replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function parseProperties(text) {
  const values = {};
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim() || /^\s*[#!]/.test(line)) continue;
    const m = line.match(/^\s*((?:\\.|[^=:\s\\])+)\s*[=:]?\s*(.*)$/);
    if (m) values[unescape(m[1])] = unescape(m[2]);
  }
  return values;
}

// Apply changes (key → value, null deletes) to the original text.
export function updateProperties(text, changes) {
  const left = new Map(Object.entries(changes));
  const lines = String(text).split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    const m = !/^\s*[#!]/.test(line) && line.match(/^\s*((?:\\.|[^=:\s\\])+)\s*[=:]?/);
    const key = m ? unescape(m[1]) : null;
    if (key !== null && left.has(key)) {
      const v = left.get(key); left.delete(key);
      if (v !== null && v !== undefined) out.push(`${m[1]}=${escape(v)}`);
      continue;
    }
    out.push(line);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  for (const [k, v] of left) if (v !== null && v !== undefined) out.push(`${k}=${escape(v)}`);
  return out.join('\n') + '\n';
}
