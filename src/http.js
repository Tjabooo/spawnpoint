// Tiny dependency-free HTTP layer: router with :params, JSON bodies, SSE, static files, optional password.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.json': 'application/json', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

export class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

export class App {
  constructor({ webRoot, password = null, secret = crypto.randomBytes(32).toString('hex') }) {
    this.routes = []; this.webRoot = webRoot; this.password = password; this.secret = secret;
  }

  route(method, pattern, handler, opts = {}) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/\/\*$/, '/(?<rest>.*)').replace(/:(\w+)/g, (_, k) => { keys.push(k); return `(?<${k}>[^/]+)`; }) + '/?$');
    this.routes.push({ method, re, handler, opts });
  }
  get(p, h, o) { this.route('GET', p, h, o); }
  post(p, h, o) { this.route('POST', p, h, o); }
  put(p, h, o) { this.route('PUT', p, h, o); }
  delete(p, h, o) { this.route('DELETE', p, h, o); }

  // opts.raw: handler reads the request body itself (uploads). opts.public: no auth.
  async handle(req, res) {
    const url = new URL(req.url, 'http://x');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    if (!url.pathname.startsWith('/api/')) return this.static(url.pathname, res);
    const r = this.routes.find((x) => x.method === req.method && x.re.test(url.pathname));
    if (!r) return send(res, 404, { error: 'not found' });
    try {
      if (!r.opts.public && !this.authed(req)) throw new HttpError(401, 'login required');
      if (req.method !== 'GET' && req.headers['x-spawnpoint'] !== '1') throw new HttpError(403, 'missing X-Spawnpoint header');
      const params = Object.fromEntries(Object.entries(url.pathname.match(r.re).groups || {}).map(([k, v]) => [k, decodeURIComponent(v)]));
      const body = r.opts.raw || req.method === 'GET' ? undefined : await readJson(req);
      const ctx = { req, res, params, query: Object.fromEntries(url.searchParams), body, url };
      const out = await r.handler(ctx);
      if (res.headersSent || res.writableEnded) return;
      if (out === undefined) return send(res, 204);
      send(res, 200, out);
    } catch (e) {
      const status = e.status || (e.code === 'ENOENT' ? 404 : 500);
      if (status >= 500) console.error(`${req.method} ${url.pathname}:`, e);
      if (!res.headersSent) send(res, status, { error: e.message || String(e) });
      else res.end();
    }
  }

  static(p, res) {
    let file = path.join(this.webRoot, path.normalize(decodeURIComponent(p)).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(this.webRoot)) return send(res, 403, 'forbidden');
    fs.stat(file, (err, st) => {
      if (err || st.isDirectory()) file = path.join(this.webRoot, 'index.html'); // SPA fallback
      const type = MIME[path.extname(file)] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
      fs.createReadStream(file).on('error', () => res.end()).pipe(res);
    });
  }

  // ---------- auth (only when a password is configured) ----------
  token() { const exp = Date.now() + 30 * 86400e3; return `${exp}.${crypto.createHmac('sha256', this.secret).update(String(exp)).digest('hex')}`; }
  authed(req) {
    if (!this.password) return true;
    const m = (req.headers.cookie || '').match(/(?:^|;\s*)spawnpoint=([^;]+)/);
    if (!m) return false;
    const [exp, sig] = m[1].split('.');
    if (!exp || Number(exp) < Date.now()) return false;
    const want = crypto.createHmac('sha256', this.secret).update(exp).digest('hex');
    return sig?.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
  }
  login(password, res) {
    const a = crypto.createHash('sha256').update(String(password)).digest(); const b = crypto.createHash('sha256').update(this.password).digest();
    if (!crypto.timingSafeEqual(a, b)) throw new HttpError(401, 'wrong password');
    res.setHeader('Set-Cookie', `spawnpoint=${this.token()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${30 * 86400}`);
    return { ok: true };
  }

  listen(port, host) {
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.server.keepAliveTimeout = 65000;
    return new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(port, host, () => resolve(this.server)); });
  }
}

export function send(res, status, body) {
  if (body === undefined) { res.writeHead(status); return res.end(); }
  if (typeof body === 'string' || Buffer.isBuffer(body)) { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end(body); }
  const s = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(s);
}

export function readJson(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (d) => { size += d.length; if (size > limit) { reject(new HttpError(413, 'body too large')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => {
      if (!size) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'invalid JSON')); }
    });
    req.on('error', reject);
  });
}

// Server-Sent Events. Returns { send(event, data), onClose(fn) }; keeps the connection alive with comments.
export function sse(ctx) {
  const { res, req } = ctx;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  const closers = [];
  req.on('close', () => { clearInterval(ping); closers.forEach((f) => f()); });
  return {
    send(event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); },
    onClose(fn) { closers.push(fn); },
  };
}

// Stream a host command's stdout to the client as a download.
export function download(ctx, child, filename, type = 'application/octet-stream') {
  const { res, req } = ctx;
  res.writeHead(200, { 'Content-Type': type, 'Content-Disposition': `attachment; filename="${filename.replace(/["\\\r\n]/g, '_')}"` });
  child.stdout.pipe(res);
  req.on('close', () => child.kill());
  return new Promise((resolve) => child.on('close', resolve));
}
