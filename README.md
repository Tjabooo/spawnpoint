# spawnpoint

[![CI](https://github.com/Tjabooo/spawnpoint/actions/workflows/ci.yml/badge.svg)](https://github.com/Tjabooo/spawnpoint/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/Tjabooo/spawnpoint?include_prereleases&sort=semver)](https://github.com/Tjabooo/spawnpoint/releases) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A web dashboard for running a Minecraft Java server: live console, players, mods, modpacks, versions, backups,
profiles and every setting, in one place. It runs on your own machine and manages servers there or on another one over SSH.

![Overview](docs/overview.png)

## Features

- **Overview**: state, address, uptime, live players, TPS / tick time / CPU / memory / world size with sparklines,
  recent activity, quick actions and a setup checklist.
- **Profiles**: keep several complete setups (world, mods, settings, whitelist, even the Minecraft version) and switch
  between them on the same address in under a minute, with a countdown or "when everyone has left". Turning profiles on
  needs no restart.
- **Console**: live log with level filters, search, follow mode, and a command line with history and autocomplete built
  from the server's real command tree (players, items, entities, game rules, mod commands). Old log files are searchable.
- **Players**: live cards (health, food, XP, position, held item), everyone who ever joined with playtime and stats, an
  inventory and ender-chest view with item icons, and actions: message, teleport, gamemode, give, heal, kick, ban, op…
- **Chat**: a messaging-style chat with joins and deaths inline; send as the server with colours, whisper, @mentions; clear the chat history (all of it or only older messages).
- **Access**: whitelist, operators with permission levels explained, bans with reasons and durations, IP bans.
- **Activity**: a timeline of joins, chat, deaths, advancements, restarts and crashes (backfilled from old logs), plus an
  audit log of everything done in the dashboard.
- **Mods**: installed mods with icons and metadata, enable/disable, update checks, and Modrinth browse/install with
  dependency resolution; client-only mods are caught before they break the server.
- **Modpacks**: install Modrinth packs (or your own `.mrpack`) with a backup first and one-click uninstall, and export a
  pack of your server's mods so friends can join with one import.
- **Versions**: change Minecraft or Fabric loader versions with a compatibility check of every mod, an automatic backup,
  mod updates along the way and rollback if the new version doesn't start.
- **World**: seed, sizes, time and weather, game rules with descriptions, data packs, world border, difficulty, new
  world / reset Nether or End, and live map embedding for BlueMap / squaremap / Dynmap.
- **Backups**: consistent snapshots (save-off, flush, zstd), retention, pinning, restore with a safety backup,
  restore as a new world, uploads, downloads, and an optional copy on the dashboard machine.
- **Schedule**: nightly backups, restarts with warnings, commands and announcements, with conditions like "only if empty".
- **Settings**: every `server.properties` key with plain-language descriptions, applied live where Minecraft allows it;
  MOTD editor with a server-list preview, server icon cropper, Java memory, service autostart.
- **Files**: a file manager with an editor (syntax colours, JSON validation), uploads, downloads and a trash.
- **Performance**: charts over 1 h to 30 days, lag spikes, an entity census, spark integration.
- **Network**: how players join, DNS/SRV checks, reachability through the public address, the LAN and the host, tunnel
  status (e.g. playit.gg) and uptime from the outside.
- Command palette (Ctrl+K), live updates everywhere, works on phones.

| Players | Profiles |
| --- | --- |
| ![Players](docs/players.png) | ![Profiles](docs/profiles.png) |
| **Console** | **Mods** |
| ![Console](docs/console.png) | ![Mods](docs/mods.png) |

## Requirements

- Node.js 22.5 or newer on the dashboard machine. No npm dependencies.
- A Minecraft Java server run by systemd (a user or system unit). Fabric is fully supported for mods, modpacks and
  version changes; everything else works with any server that writes the vanilla log.
- For a server on another machine: key-based SSH access (the dashboard uses `ssh`, `sh`, `tar`, `curl` there).
- Best with Minecraft 1.21.9+ (its built-in management API); RCON is used for the rest. The Settings page can turn both
  on for you (management API on localhost only; the dashboard reaches it through its SSH connection).

## Install

```sh
git clone https://github.com/Tjabooo/spawnpoint ~/spawnpoint
mkdir -p ~/.config/spawnpoint
cp ~/spawnpoint/config.example.json ~/.config/spawnpoint/config.json   # then edit it
node ~/spawnpoint/bin/spawnpoint.js
```

Open http://127.0.0.1:8565. To keep it running, use the systemd user unit in `contrib/spawnpoint.service`:

```sh
cp ~/spawnpoint/contrib/spawnpoint.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now spawnpoint
```

## Configuration

`~/.config/spawnpoint/config.json` (or `$SPAWNPOINT_CONFIG`):

| Key | What it does |
| --- | --- |
| `listen.host`, `listen.port` | Where the dashboard listens (default `127.0.0.1:8565`). |
| `password` | Optional login password (also `$SPAWNPOINT_PASSWORD`); set one before listening on a LAN address. |
| `dataDir` | Local state: history, caches, backup copies (default `~/.local/share/spawnpoint`). |
| `servers[].id`, `name`, `address` | Identifier, display name, and the address players use (for the network checks). |
| `servers[].host` | `{ "type": "local" }` or `{ "type": "ssh", "target": "user@host" }` (plus optional `port`, `identity`). |
| `servers[].dir` | The server folder (`~` is expanded on the server's machine). |
| `servers[].service` | `{ "type": "systemd", "scope": "user" | "system", "unit": "minecraft.service" }`. |
| `servers[].console.fifo` | Optional console FIFO (systemd `ListenFIFO`), used when RCON is off. |
| `servers[].startScript` | Script that starts Java (for memory settings and the Java path). |
| `servers[].backupDir` | Where backups go (default: `backups/` next to the server folder). |
| `servers[].tunnel` | Optional `{ "unit": "playit.service", "label": "playit.gg" }` to show a tunnel's status. |
| `servers[].profiles.dir` | Where profiles live (default: `profiles/` next to the server folder). |

## How it works

The dashboard is one Node process with a small router, Server-Sent Events for live updates and SQLite (`node:sqlite`)
for history. For each server it keeps an SSH control connection (or runs locally), follows `logs/latest.log`, talks to
Minecraft over RCON and the built-in management API through SSH port forwards, and runs everything else as plain shell
commands on the server's machine: downloads happen there, archives are made there. The frontend is dependency-free ES
modules. Profiles turn the server folder into a symlink to `profiles/<name>/` and swap it atomically when you switch.
Developer notes are in [`docs/DEV.md`](docs/DEV.md).

## License

MIT. Inter font: SIL Open Font License (`web/fonts/Inter-LICENSE.txt`).
