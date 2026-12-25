"use strict";
const path = require("node:path");
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");

const file = process.env.DB_PATH || path.join(__dirname, "..", "data", "cinemax.db");
fs.mkdirSync(path.dirname(file), { recursive: true });
const db = new DatabaseSync(file);
db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");

db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, age INTEGER, phone TEXT, cinema TEXT,
  prefs TEXT DEFAULT '{}', reminders TEXT DEFAULT '[]', member INTEGER DEFAULT 0, created_at INTEGER);
CREATE TABLE IF NOT EXISTS login_codes(email TEXT PRIMARY KEY, code_hash TEXT, expires_at INTEGER, attempts INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER, kind TEXT, expires_at INTEGER);
CREATE TABLE IF NOT EXISTS holds(
  id TEXT PRIMARY KEY, showtime_id TEXT NOT NULL, seats TEXT NOT NULL, amount INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'active', created_at INTEGER);
CREATE TABLE IF NOT EXISTS seat_locks(
  showtime_id TEXT NOT NULL, seat TEXT NOT NULL, kind TEXT NOT NULL, hold_id TEXT, order_id TEXT, expires_at INTEGER,
  PRIMARY KEY(showtime_id, seat));
CREATE TABLE IF NOT EXISTS orders(
  id TEXT PRIMARY KEY, ref TEXT UNIQUE NOT NULL, token_hash TEXT NOT NULL, hold_id TEXT, showtime_id TEXT NOT NULL,
  film TEXT, cinema TEXT, fmt TEXT, date TEXT, time TEXT, screen TEXT, seats TEXT, lines TEXT, amount INTEGER,
  name TEXT, age INTEGER, email TEXT, phone TEXT, method TEXT, status TEXT NOT NULL, provider TEXT, provider_ref TEXT,
  receipt TEXT, user_id INTEGER, fail_reason TEXT, created_at INTEGER, paid_at INTEGER);
CREATE INDEX IF NOT EXISTS orders_email ON orders(email);
CREATE INDEX IF NOT EXISTS orders_provider ON orders(provider_ref);
CREATE TABLE IF NOT EXISTS tickets(
  code TEXT PRIMARY KEY, order_id TEXT NOT NULL, seat TEXT, row TEXT, num INTEGER, type TEXT, price INTEGER,
  admitted_at INTEGER, admitted_by TEXT);
CREATE INDEX IF NOT EXISTS tickets_order ON tickets(order_id);
CREATE TABLE IF NOT EXISTS outbox(id INTEGER PRIMARY KEY, to_addr TEXT, subject TEXT, html TEXT, status TEXT, error TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS interest(email TEXT, kind TEXT, created_at INTEGER, PRIMARY KEY(email, kind));
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, who TEXT, action TEXT, detail TEXT, created_at INTEGER);
`);
// columns added after launch (safe to re-run)
{ const have = new Set(db.prepare("PRAGMA table_info(orders)").all().map((c) => c.name));
  for (const [c, t] of [["refund_status", "TEXT"], ["refund_ref", "TEXT"], ["refund_reason", "TEXT"], ["refund_note", "TEXT"], ["refunded_at", "INTEGER"]]) if (!have.has(c)) db.exec(`ALTER TABLE orders ADD COLUMN ${c} ${t}`); }

function tx(fn) {
  db.exec("BEGIN IMMEDIATE");
  try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
}
const one = (sql, ...a) => db.prepare(sql).get(...a);
const all = (sql, ...a) => db.prepare(sql).all(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);

const uploads = require("node:path").join(require("node:path").dirname(file), "uploads");
fs.mkdirSync(uploads, { recursive: true });
module.exports = { db, tx, one, all, run, file, uploads };
