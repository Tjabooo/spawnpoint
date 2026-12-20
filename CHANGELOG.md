# Changelog

All notable changes to this project are listed here ([Keep a Changelog](https://keepachangelog.com), [SemVer](https://semver.org)).

## [Unreleased]

- Chat: clear the chat history (everything, or messages older than a day, week or month). Joins, deaths and playtime
  stay, and cleared messages are never read back in from the server logs.
- Versions and modpacks now bring the right Java along: each server folder can link its own JDK (`.java`), reused from the
  host or downloaded from Eclipse Temurin. Packs like COBBLEVERSE need exactly Java 21 while Minecraft 26.x needs 25.
- Modpacks: libraries a pack marks "client only" are installed anyway when a server mod depends on them.
- Modpacks: installing a pack for an older Minecraft sets the current world aside (uninstalling brings it back) instead of
  starting the old version on a world it can't read.
- Fixed: a server that fails on incompatible mods after a change is stopped instead of restarting forever.
- Fixed: the Minecraft version shown for servers older than 1.21.9 could be stale.
- Fixed: turning on profiles could stop the server from starting again when the start script runs Java through a relative
  path like `../jdk/bin/java`. The path is now made absolute first (the old script is kept as `.bak`).

## [0.1.0] - 2026-12-20

- First release.
