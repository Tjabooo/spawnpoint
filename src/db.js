// Local state (metrics history, events, audit trail, settings) in SQLite via node:sqlite (Node 22.5+).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS kv (server TEXT NOT NULL, key TEXT NOT NULL, value TEXT, PRIMARY KEY (server, key));
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, server TEXT, action TEXT NOT NULL, detail TEXT);
    CREATE INDEX IF NOT EXISTS audit_ts ON audit (server, ts);
  `);
  return Object.assign(db, {
    // JSON key/value per server (module settings, schedules, ...)
    getKv(server, key, fallback = null) {
      const row = db.prepare('SELECT value FROM kv WHERE server = ? AND key = ?').get(server, key);
      return row ? JSON.parse(row.value) : fallback;
    },
    setKv(server, key, value) {
      db.prepare('INSERT INTO kv (server, key, value) VALUES (?, ?, ?) ON CONFLICT (server, key) DO UPDATE SET value = excluded.value')
        .run(server, key, JSON.stringify(value));
    },
    audit(server, action, detail = null) {
      db.prepare('INSERT INTO audit (ts, server, action, detail) VALUES (?, ?, ?, ?)').run(Date.now(), server, action, detail == null ? null : typeof detail === 'string' ? detail : JSON.stringify(detail));
    },
  });
}
