import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const META = 'CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);';

const FILES = `CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, slot TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL,
  mime TEXT NOT NULL, previewable INTEGER NOT NULL, crc INTEGER NOT NULL, created_at INTEGER NOT NULL, uploaded_by TEXT);`;

/** Who may log in, which clients exist, and the shared style gallery (files = its uploaded pictures). No answers live here. */
export const USERS = `users(id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('client','admin')), pass TEXT, disabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, last_seen INTEGER, client_id TEXT REFERENCES clients(id),
  CHECK((role='client') = (client_id IS NOT NULL)))`;
export const REGISTRY = `${META}
CREATE TABLE IF NOT EXISTS clients(id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, welcome TEXT NOT NULL,
  form TEXT NOT NULL, created_at INTEGER NOT NULL, archived_at INTEGER);
CREATE TABLE IF NOT EXISTS ${USERS};
CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS invites(hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), name TEXT NOT NULL,
  role TEXT NOT NULL, expires INTEGER NOT NULL, used_at INTEGER, client_id TEXT REFERENCES clients(id));
${FILES}
CREATE TABLE IF NOT EXISTS samples(id TEXT PRIMARY KEY, uploaded INTEGER NOT NULL, pos INTEGER NOT NULL, name TEXT NOT NULL,
  style TEXT NOT NULL, tags TEXT NOT NULL, w INTEGER NOT NULL, h INTEGER NOT NULL, thumb_id TEXT, edited INTEGER NOT NULL DEFAULT 0,
  hidden_at INTEGER, gone_at INTEGER);`;

/** One client's checklist. */
export const CHECKLIST = `${META}
CREATE TABLE IF NOT EXISTS answers(id TEXT PRIMARY KEY, value TEXT NOT NULL, rev INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, updated_by TEXT, updated_by_id INTEGER);
CREATE TABLE IF NOT EXISTS answers_history(n INTEGER PRIMARY KEY, field TEXT NOT NULL, value TEXT NOT NULL, rev INTEGER NOT NULL,
  at INTEGER NOT NULL, by TEXT);
CREATE INDEX IF NOT EXISTS history_field ON answers_history(field, n);
${FILES}`;

export function openDb(file, schema = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const raw = new DatabaseSync(file);
  try {
    // secure_delete: what is deleted is overwritten, not just marked as free.
    raw.exec('PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
    // Switching a new file to WAL ignores busy_timeout, so two processes starting together need this loop.
    for (let n = 0; ; n++) {
      try { raw.exec('PRAGMA journal_mode=WAL'); break; } catch (e) {
        if (n > 200 || !/locked|busy/.test(e.message)) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    raw.exec(schema);
  } catch (e) { raw.close(); throw e; }
  const cache = new Map();
  const stmt = sql => cache.get(sql) ?? cache.set(sql, raw.prepare(sql)).get(sql);
  let inTx = false;
  const db = {
    raw,
    get inTx() { return inTx; },
    get: (sql, ...p) => stmt(sql).get(...p),
    all: (sql, ...p) => stmt(sql).all(...p),
    run: (sql, ...p) => stmt(sql).run(...p),
    /** All or nothing. A tx inside a tx simply joins the outer one. */
    tx(fn) {
      if (inTx) return fn();
      raw.exec('BEGIN IMMEDIATE');
      inTx = true;
      try { const r = fn(); raw.exec('COMMIT'); return r; } catch (e) { raw.exec('ROLLBACK'); throw e; } finally { inTx = false; }
    },
    meta: key => db.get('SELECT value FROM meta WHERE key=?', key)?.value,
    setMeta: (key, value) => db.run('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, String(value)),
    close: () => raw.close(),
  };
  return db;
}

/**
 * Keeps at most `max` databases open, closing the one used longest ago. The result of open() is used like any
 * database; it opens itself again when needed. All SQLite work here is synchronous, so between two calls
 * nothing is in use, except a transaction, and those are skipped.
 */
export function makePool(max) {
  const live = new Map(); // key -> open database, least recently used first
  const shut = key => { const db = live.get(key); live.delete(key); db?.close(); };
  return {
    get size() { return live.size; },
    open(file, schema) {
      const key = {};
      const use = () => {
        let db = live.get(key);
        live.delete(key);
        if (!db) {
          if (!fs.existsSync(file)) throw new Error(`Missing database: ${file}`); // never start an empty one by accident
          for (const [k, other] of live) { if (live.size < max) break; if (!other.inTx) shut(k); }
          db = openDb(file, schema);
        }
        live.set(key, db);
        return db;
      };
      return { get: (...a) => use().get(...a), all: (...a) => use().all(...a), run: (...a) => use().run(...a), tx: fn => use().tx(fn),
        meta: k => use().meta(k), setMeta: (k, v) => use().setMeta(k, v), close: () => shut(key) };
    },
  };
}
