// SNBT parser (the text form of NBT that `/data get` prints), e.g.
//   {Health: 20.0f, Pos: [0.5d, 64.0d, 0.5d], UUID: [I; 1, 2, 3, 4], "minecraft:custom_name": "Excalibur"}
// Output matches readNbt(): compounds → objects, lists/typed arrays → arrays, typed numbers → numbers
// (longs beyond the safe integer range stay strings), true/false → 1/0 like the game stores them.
export function parseSnbt(text) {
  const p = new Parser(String(text));
  p.ws();
  const v = p.value(0);
  p.ws();
  if (p.i < p.s.length) p.fail('trailing characters');
  return v;
}

// The reply of `data get entity <name>` is "<name> has the following entity data: {...}".
export function parseDataGetReply(reply) {
  if (reply == null) return null;
  const i = reply.indexOf(': ');
  if (i < 0 || !/has the following .*data/.test(reply.slice(0, i + 1))) return null;
  return parseSnbt(reply.slice(i + 2).trim());
}

const NUM = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?[bslfd]?$/i;
const UNQUOTED = /[0-9A-Za-z_\-.+]/;

class Parser {
  constructor(s) { this.s = s; this.i = 0; }
  fail(msg) { throw new Error(`SNBT: ${msg} at ${this.i}: ${JSON.stringify(this.s.slice(Math.max(0, this.i - 20), this.i + 20))}`); }
  ws() { while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++; }
  peek() { return this.s[this.i]; }
  expect(c) { this.ws(); if (this.s[this.i] !== c) this.fail(`expected ${c}`); this.i++; }

  value(depth) {
    if (depth > 512) this.fail('nested too deep');
    this.ws();
    const c = this.peek();
    if (c === '{') return this.compound(depth);
    if (c === '[') return this.list(depth);
    if (c === '"' || c === "'") return this.quoted();
    return this.literal();
  }

  compound(depth) {
    this.i++; const o = {};
    this.ws();
    if (this.peek() === '}') { this.i++; return o; }
    for (;;) {
      this.ws();
      const c = this.peek();
      const key = c === '"' || c === "'" ? this.quoted() : this.bare();
      if (!key && key !== '') this.fail('expected key');
      this.expect(':');
      o[key] = this.value(depth + 1);
      this.ws();
      if (this.peek() === ',') { this.i++; this.ws(); if (this.peek() === '}') { this.i++; return o; } continue; }
      if (this.peek() === '}') { this.i++; return o; }
      this.fail('expected , or }');
    }
  }

  list(depth) {
    this.i++;
    this.ws();
    // typed arrays: [B; ...] [I; ...] [L; ...]
    const m = this.s.slice(this.i, this.i + 3).match(/^([BIL])\s*;/i);
    if (m) { this.i += this.s.slice(this.i).indexOf(';') + 1; }
    const a = [];
    this.ws();
    if (this.peek() === ']') { this.i++; return a; }
    for (;;) {
      a.push(this.value(depth + 1));
      this.ws();
      if (this.peek() === ',') { this.i++; this.ws(); if (this.peek() === ']') { this.i++; return a; } continue; }
      if (this.peek() === ']') { this.i++; return a; }
      this.fail('expected , or ]');
    }
  }

  quoted() {
    const q = this.s[this.i++]; let out = '';
    for (;;) {
      if (this.i >= this.s.length) this.fail('unterminated string');
      const c = this.s[this.i++];
      if (c === q) return out;
      if (c === '\\') {
        const e = this.s[this.i++];
        if (e === 'n') out += '\n'; else if (e === 't') out += '\t'; else if (e === 'r') out += '\r'; else if (e === 'b') out += '\b'; else if (e === 'f') out += '\f';
        else if (e === 's') out += ' ';
        else if (e === 'x') { out += String.fromCharCode(parseInt(this.s.substr(this.i, 2), 16)); this.i += 2; }
        else if (e === 'u') { out += String.fromCharCode(parseInt(this.s.substr(this.i, 4), 16)); this.i += 4; }
        else if (e === 'U') { out += String.fromCodePoint(parseInt(this.s.substr(this.i, 8), 16)); this.i += 8; }
        else if (e === 'N') { const end = this.s.indexOf('}', this.i); out += `\\N${this.s.slice(this.i, end + 1)}`; this.i = end + 1; }
        else out += e;
      } else out += c;
    }
  }

  bare() { const st = this.i; while (this.i < this.s.length && UNQUOTED.test(this.s[this.i])) this.i++; return this.s.slice(st, this.i); }

  literal() {
    const tok = this.bare();
    if (!tok) this.fail('expected a value');
    if (tok === 'true') return 1;
    if (tok === 'false') return 0;
    if (NUM.test(tok)) {
      const suf = /[bslfd]$/i.test(tok) ? tok.at(-1).toLowerCase() : '';
      const body = suf ? tok.slice(0, -1) : tok;
      if (suf === 'l' || (!suf && /^[-+]?\d+$/.test(body) && body.replace(/^[-+]/, '').length > 15)) {
        const big = BigInt(body.replace(/^\+/, ''));
        return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big.toString();
      }
      return Number(body);
    }
    return tok; // unquoted string (e.g. minecraft:stone)
  }
}
