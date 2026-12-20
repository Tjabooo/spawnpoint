# Changelog

All notable changes to this project are listed here ([Keep a Changelog](https://keepachangelog.com), [SemVer](https://semver.org)).

## [Unreleased]

- Chat: clear the chat history (everything, or messages older than a day, week or month). Joins, deaths and playtime
  stay, and cleared messages are never read back in from the server logs.
- Fixed: turning on profiles could stop the server from starting again when the start script runs Java through a relative
  path like `../jdk/bin/java`. The path is now made absolute first (the old script is kept as `.bak`).

## [0.1.0] - 2026-12-20

- First release.
