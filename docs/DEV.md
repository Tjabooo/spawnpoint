# spawnpoint developer guide

spawnpoint is a web dashboard for a Minecraft (Java Edition) server. It runs on one machine (the "dashboard
machine") and manages servers on the same machine (`host.type: "local"`) or another one over SSH
(`host.type: "ssh"`). Node 22.5+ (we run 26), **no npm dependencies** in the backend or frontend.

## Layout

```
bin/spawnpoint.js        entry
src/main.js              wires config, db, servers, HTTP; auto-loads every src/modules/*.js (sorted by name)
src/config.js            config loader ($SPAWNPOINT_CONFIG or ~/.config/spawnpoint/config.json)
src/host.js              LocalHost / SshHost: run/sh/readFile/writeFile/exists/stream/forward, q() shell quoting
src/server.js            McServer: one managed server (see API below)
src/rcon.js              RCON client          src/mgmt.js  Management API (JSON-RPC over WebSocket) client
src/logtail.js           follows logs/latest.log, parses lines
src/properties.js        server.properties parse/update (keeps comments + order)
src/http.js              App router, HttpError, sse(), download(), readJson()
src/db.js                node:sqlite: db.getKv/setKv(server,key,…), db.audit(server, action, detail)
src/modules/NN-name.js   feature modules: export default function (ctx) { ctx.app.get(...) }
web/index.html, web/css/app.css (design system), web/js/{app,api,ui,icons}.js, web/pages/<page>.js
docs/management-api-26.4.1.json   full schema of Minecraft's management API (rpc.discover output)
dev/testserver.sh        throwaway Minecraft test servers on this machine (systemd user units)
dev/shot.mjs             headless Chromium screenshot + scripted clicks/evals (CDP, no deps)
```

## Backend

### Module context (`export default function (ctx)`)
- `ctx.app` router: `app.get/post/put/delete(path, handler, { raw, public })`. Paths like
  `/api/servers/:sid/mods/:file`. Handler gets `{ req, res, params, query, body, url }` and returns a
  JSON-able value (or writes `res` itself). Throw `new HttpError(status, msg)` (from `../http.js`) for errors.
  `raw: true` → body not parsed; read `req` yourself (uploads). Non-GET requests need header `X-Spawnpoint: 1`
  (the frontend `api` helper sends it).
- `ctx.server(params)` → McServer for `:sid` (404 otherwise). `ctx.servers` Map of all.
- `ctx.db` (sqlite). Create your own tables with `CREATE TABLE IF NOT EXISTS` at module load; prefix table
  names with your module name. `ctx.db.audit(server.id, 'mods:install', detail)` for every owner action.
- `ctx.services` shared services between modules, looked up at call time:
  - `services.backups.create(server, { label, reason }) → { file, size }` (backups module)
  - `services.reports.get(server) → { commands, registries, version }` (console module; data-generator reports)
  - `services.activity.add(server, { kind, player, text, data })` (activity module)
  - Check existence before use: `ctx.services.backups?.create(...)`.
- `ctx.dataDir` local data dir (caches go in `path.join(ctx.dataDir, 'cache', ...)`).
- `ctx.app.profile(nameOrUuid)` → `{ id, name }` from Mojang (null if no such account), cached.

### McServer (`src/server.js`)
- `server.host`: run shell commands on the server's machine. `await host.sh(cmd)` (throws on non-zero),
  `host.run(cmd, { input, timeout })` → `{ code, stdout: Buffer, stderr }`, `host.readFile(abs)`,
  `host.writeFile(abs, data)` (atomic), `host.exists(abs)`, `host.stream(cmd)` → ChildProcess.
  **Always quote with `q()`** from `../host.js`. Commands run in POSIX `sh`. The host may be another
  machine: never use local `fs` for server files.
- `server.dir` absolute server folder; `server.resolve(rel)` → absolute path, refuses escapes;
  `server.readText(rel)`, `server.writeText(rel, text)`, `server.readJson(rel, fallback)`.
- `server.props` (parsed server.properties), `await server.setProperties({ key: value })`,
  `await server.reloadProperties()`.
- `server.command(cmd)` → `{ via, reply }`: console command, shown in the live console.
  `server.query(cmd)` → reply string or null: **quiet** RCON read for polling (not shown in the console).
  Use `query` for data you parse (`data get entity`, `list`, `time query`), `command` for owner actions.
- `server.rpc(method, params)` management API (`'players'`, `'allowlist/add'`, … see
  docs/management-api-26.4.1.json). Params are positional: `server.rpc('allowlist/add', [[{ name: 'Steve' }]])`.
- `server.say(text)` broadcast. `server.power('start'|'stop'|'restart'|'kill')`,
  `server.stopAndWait()` → wasRunning, `server.startAndWait()`, `server.scheduleRestart({ mode })`.
- `server.exclusive(label, fn)` for long operations (backup, restore, version change): sets the busy banner,
  other exclusive calls get 409.
- `server.needsRestart(key, reason)` shows "Restart to apply: reason" (cleared on next start);
  `server.needsRestart(key, null)` removes it.
- `server.javaPath()`, `server.backupDir`, `server.startScript`, `server.unit`, `server.running`,
  `server.snapshot()` (status object the UI gets), `server.tail.lines` (recent parsed log lines).
- Events: `server.on('log', line)` (parsed latest.log line: `{ seq, at, raw, time, thread, level, msg, cont }`),
  `'console'`, `'notification'` (`{ method: 'players/joined', params }` from the management API),
  `'status'`, `'service'` (`{ from, to }` systemd state change), `'tick'`, `'broadcast'` (`{ text }` sent by `server.say` through the management API, which never reaches the log).
  `'profile'` (`{ from, to }`): Profiles swapped the server folder (a symlink) to another setup. **Clear every
  per-server cache** that describes the folder's contents (mod list, world size, realpath, players…) on it; db state that
  belongs to the folder goes in `PER_PROFILE_KV` in `60-profiles.js` (stashed per profile on every switch).
  Push your own live data to browsers with `server.emit('push', { type: 'mods', data })`; the page gets it
  with `ctx.on('mods', fn)`.

### Rules
- Generic code only: nothing about one particular machine, user or server in code. Settings go in the config
  or in `db.setKv`.
- Every destructive action (delete, restore, overwrite, version change) makes it safe: back up first or
  keep the old file (`.disabled`, `.old`) and confirm in the UI.
- Long operations stream progress with `server.emit('push', { type: '<module>-progress', data })` and return quickly
  or hold the request; don't block other requests.
- External APIs: Modrinth (`https://api.modrinth.com/v2`, send `User-Agent: spawnpoint/0.1 (github.com/Tjabooo/spawnpoint)`),
  Fabric meta (`https://meta.fabricmc.net/v2`), Mojang (`piston-meta.mojang.com`). Cache responses.
  Downloads run **on the host** (`curl -fL`/`wget`), not through the dashboard, so big files don't cross the network twice.
  Check hashes (Modrinth gives sha512/sha1).

## Frontend

- Pages: `web/pages/<id>.js` → `export default { async mount(el, ctx) { …; return cleanup } }`.
  `el` is a `div.page`; add `el.classList.add('full')` for full-height pages (console).
- `ctx`: `sid`, `api` (`ctx.api.get('/mods')` → GET /api/servers/:sid/mods, also `post/put/del/upload`,
  `command(cmd)`, `rpc(method, params)`, `power(action)`), `store`, `status` (latest snapshot),
  `on(type, fn)` (live SSE events, auto-removed on unmount: `'status'`, `'log'`, `'console'`,
  `'notification'`, `'tick'`, plus your pushed types), `sub` (path segments after the page:
  `/main/mods/browse` → `['browse']`), `query` (URLSearchParams), `navigate('mods/browse')`,
  `onRoute(fn)` (handle sub-path changes without remount), `setTitle(...nodes)`.
- UI kit in `web/js/ui.js`: `h()`, `clear()`, `btn()`, `iconBtn()`, `switchEl()`, `seg()`, `tabs()`, `toast/toast.ok/toast.error`,
  `modal()`, `confirm({ danger, typeToConfirm })`, `prompt()`, `drawer()`, `menu()`, `empty()`, `skeleton()`,
  `callout()`, `badge()`, `card()`, `field()`, `meter()`, `copy()`, `head(name, size)` (player face),
  `mcText()` (§ codes), `sparkline()`, formatters (`bytes`, `duration`, `ago`, `dateTime`, `num`, `prettyId`…),
  `useCss(href)`, `data-tip="…"` tooltips. Icons: `icon(name)` from `web/js/icons.js` (add new icons at the end).
- Design system: `web/css/app.css`. Use its classes (`card`, `card-head`, `grid c2/c3/c4`, `stat`, `btn primary/danger/ghost/sm`,
  `input`, `field`, `switch`, `seg`, `tabs`, `badge <color>`, `chip`, `table`, `list-item`, `kv`, `callout`, `banner`, `log`…)
  and its colour tokens only (`var(--orange)` etc.). Page-specific CSS goes in `web/css/pages/<page>.css`, loaded with
  `useCss('/css/pages/<page>.css')`, every rule scoped under a page class (`.pg-mods …`) you add to `el`.
- UX bar: it must feel like a polished product. Every list has an empty state, every load a skeleton, every
  action feedback (toast) and errors in plain words. Dangerous actions confirm and say what happens. Live data
  updates in place without flicker or losing scroll/focus. Keyboard friendly. Works down to ~380 px wide.
  Explain Minecraft jargon in hints (what "simulation distance" does). No lorem ipsum, no dead buttons.

## Testing

- Throwaway servers: `dev/testserver.sh create NAME PORTBASE` (game port PORTBASE, RCON +1, management +2; RCON
  and management are on, offline mode, flat world), then `dev/testserver.sh start NAME`, `stop`, `status`, `rm`.
  Units are `spawnpoint-test@NAME.service`, console FIFO `$XDG_RUNTIME_DIR/spawnpoint-test-NAME.stdin`, files in
  `~/.local/share/spawnpoint-dev/instances/NAME/{server,start.sh,backups}`. Template = a copy of the real server
  (Fabric 26.4.1 + fabric-api, lithium, ferritecore) with JDK at `~/.local/share/spawnpoint-dev/jdk`.
- Fake players for testing: the Carpet mod (Modrinth `carpet`, has a 26.4.1 build) adds `/player <name> spawn`.
- Run your own dashboard instance: write `dev/config.<you>.json` (copy `dev/config.dev.json`, point it at your test
  server, pick your own port and `dataDir`), then `SPAWNPOINT_CONFIG=dev/config.<you>.json node bin/spawnpoint.js`
  (run it in the background, kill it when done).
- UI checks: `node dev/shot.mjs http://127.0.0.1:PORT/SID/PAGE /tmp/x.png [--size 1440x900] [--wait 2500]
  [--click css] [--type "css=>text"] [--key Enter] [--eval "js"] [--full]`, then look at the PNG. It prints page
  errors/exceptions; fix every one. Check a narrow size too (`--size 390x844`).
- Backend unit tests: `test/*.test.mjs` with `node:test` (`npm test`).
- **Never touch the real server** (the SSH host in the user's config). All testing on your own test server.
