// API client + live server store (one SSE stream per server).
const json = async (res) => {
  const text = await res.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (res.status === 401 && !location.pathname.startsWith('/login')) { window.dispatchEvent(new Event('spawnpoint:login')); }
  if (!res.ok) throw Object.assign(new Error(data?.error || `${res.status} ${res.statusText}`), { status: res.status, data });
  return data;
};
const headers = { 'Content-Type': 'application/json', 'X-Spawnpoint': '1' };

export const api = {
  get: (url) => fetch(url, { credentials: 'same-origin' }).then(json),
  post: (url, body) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body ?? {}) }).then(json),
  put: (url, body) => fetch(url, { method: 'PUT', headers, body: JSON.stringify(body ?? {}) }).then(json),
  del: (url, body) => fetch(url, { method: 'DELETE', headers, body: body ? JSON.stringify(body) : undefined }).then(json),
  // Raw upload (File/Blob) with progress: upload(url, file, { onProgress(fraction), headers })
  upload(url, file, { onProgress, headers: extra = {}, method = 'POST' } = {}) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open(method, url);
      x.setRequestHeader('X-Spawnpoint', '1');
      for (const [k, v] of Object.entries(extra)) x.setRequestHeader(k, v);
      x.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
      x.onload = () => { let d = null; try { d = JSON.parse(x.responseText); } catch { d = x.responseText; } x.status < 300 ? resolve(d) : reject(new Error(d?.error || `upload failed (${x.status})`)); };
      x.onerror = () => reject(new Error('upload failed (network)'));
      x.send(file);
    });
  },
};

// Server-scoped helpers: srv('main').get('/mods') → GET /api/servers/main/mods
export const srv = (sid) => {
  const base = `/api/servers/${encodeURIComponent(sid)}`;
  return {
    base,
    get: (p) => api.get(base + p), post: (p, b) => api.post(base + p, b), put: (p, b) => api.put(base + p, b), del: (p, b) => api.del(base + p, b),
    upload: (p, f, o) => api.upload(base + p, f, o),
    command: (command) => api.post(`${base}/command`, { command }),
    rpc: (method, params) => api.post(`${base}/rpc`, { method, params }).then((r) => r.result),
    power: (action) => api.post(`${base}/power`, { action }),
  };
};

// Live store: status snapshot + event bus for one server. store.on('log'|'console'|'status'|..., fn) → off()
class ServerStore extends EventTarget {
  constructor(sid) {
    super();
    this.sid = sid; this.status = null; this.connected = false;
    this.es = new EventSource(`/api/servers/${encodeURIComponent(sid)}/events`);
    this.es.onopen = () => { this.connected = true; this.#fire('connection', true); };
    this.es.onerror = () => { this.connected = false; this.#fire('connection', false); };
    this.known = new Set();
    this.listen('status', (s) => { this.status = s; });
  }
  listen(type, extra) {
    if (!this.known.has(type)) {
      this.known.add(type);
      this.es.addEventListener(type, (e) => { let d; try { d = JSON.parse(e.data); } catch { d = e.data; } this.#fire(type, d); });
    }
    if (extra) this.addEventListener(type, (e) => extra(e.detail));
  }
  #fire(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  on(type, fn) {
    this.listen(type);
    const h = (e) => fn(e.detail);
    this.addEventListener(type, h);
    return () => this.removeEventListener(type, h);
  }
  close() { this.es.close(); }
}
const stores = new Map();
export const store = (sid) => { if (!stores.has(sid)) stores.set(sid, new ServerStore(sid)); return stores.get(sid); };
