"use strict";
// Century Cinemax — API + web server. Zero npm dependencies: Node 22.5+ (node:http, node:sqlite, fetch).
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const zlib = require("node:zlib");
const crypto = require("node:crypto");

// load .env if present (no dependency)
try { fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8").split(/\r?\n/).forEach((l) => { const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, ""); }); } catch {}

const U = require("./util");
const { one, all, run, tx } = require("./db");
const K = require("./catalog");
const BK = require("./booking");
const PAY = require("./payments");
const mail = require("./mail");
const { qrPNG } = require("./qr");

const PROD = process.env.NODE_ENV === "production";
const PORT = Number(process.env.PORT || 8080);
const STAFF_PIN = process.env.STAFF_PIN || (PROD ? "" : "4321");
if (PROD && !STAFF_PIN) throw new Error("STAFF_PIN must be set in production");

/* ---------- sessions ---------- */
function session(req, kind) {
  const c = U.cookies(req)[kind === "staff" ? "cc_staff" : "cc_s"]; if (!c) return null;
  const s = one("SELECT * FROM sessions WHERE token_hash=? AND kind=? AND expires_at>?", U.sha256(c), kind, U.now());
  return s || null;
}
function currentUser(req) { const s = session(req, "user"); return s ? one("SELECT * FROM users WHERE id=?", s.user_id) : null; }
function newSession(userId, kind, days) {
  const t = U.token(32); run("INSERT INTO sessions(token_hash,user_id,kind,expires_at) VALUES(?,?,?,?)", U.sha256(t), userId, kind, U.now() + days * 864e5);
  return U.setCookie(kind === "staff" ? "cc_staff" : "cc_s", t, days * 86400);
}
const pubUser = (u) => u && { email: u.email, name: u.name || "", age: u.age || "", phone: u.phone || "", cinema: u.cinema || "", prefs: JSON.parse(u.prefs || "{}"), reminders: JSON.parse(u.reminders || "[]"), member: !!u.member };
const ip = (req) => (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "";

function orderFor(req, id, tok) {
  const o = one("SELECT * FROM orders WHERE id=?", String(id || "")); if (!o) return null;
  if (tok && U.safeEq(U.sha256(tok), o.token_hash)) return o;
  const u = currentUser(req); if (u && (o.user_id === u.id || o.email === u.email)) return o;
  return null;
}

/* ---------- routes ---------- */
const routes = [];
const route = (method, pattern, fn) => routes.push({ method, re: new RegExp("^" + pattern.replace(/:(\w+)/g, "(?<$1>[^/]+)") + "$"), fn });

route("GET", "/api/health", () => ({ ok: true, time: U.now() }));
route("GET", "/api/config", () => {
  const m = PAY.methods();
  return { today: U.todayEAT(), testMode: m.some((x) => !x.live && !x.hidden), methods: m.filter((x) => !x.hidden), mail: mail.live() ? "live" : "outbox", holdMinutes: 10 };
});
route("GET", "/api/schedule", (req, q) => {
  const cin = String(q.get("cinema") || ""), days = Math.min(K.DAYS, Math.max(1, parseInt(q.get("days") || K.DAYS, 10)));
  return BK.schedule(cin, U.todayEAT(), days);
});
route("GET", "/api/showtimes/:sid/seats", (req, q, p) => BK.seatsResponse(decodeURIComponent(p.sid)));

route("POST", "/api/holds", async (req, q, p, body) => { U.rateLimit("hold:" + ip(req), 40, 10 * 60e3); return BK.createHold(String(body.showtimeId || ""), body.seats); });
route("DELETE", "/api/holds/:id", (req, q, p) => { BK.releaseHold(p.id); return { ok: true }; });

route("POST", "/api/checkout", async (req, q, p, body) => { U.rateLimit("pay:" + ip(req), 20, 10 * 60e3); return BK.checkout(body, currentUser(req)); });
route("GET", "/api/orders/:id", async (req, q, p) => {
  let o = orderFor(req, p.id, q.get("t") || req.headers["x-order-token"]); if (!o) throw new U.HttpError(404, "Order not found");
  await BK.refreshPending(o); o = one("SELECT * FROM orders WHERE id=?", o.id);
  return BK.serialize(o);
});
route("POST", "/api/orders/:id/cancel", (req, q, p, body) => { const o = orderFor(req, p.id, body.token); if (!o) throw new U.HttpError(404, "Order not found"); BK.cancelOrder(o); return { ok: true }; });
route("POST", "/api/orders/lookup", (req, q, p, body) => {
  const list = Array.isArray(body.orders) ? body.orders.slice(0, 50) : [];
  return { orders: list.map((x) => orderFor(req, x.id, x.token)).filter(Boolean).map(BK.serialize) };
});
route("GET", "/api/payment-status", (req, q) => {
  U.rateLimit("ps:" + ip(req), 30, 10 * 60e3);
  const s = String(q.get("q") || "").trim().toUpperCase().slice(0, 40); if (s.length < 6) throw new U.HttpError(400, "Enter your booking reference");
  const o = one("SELECT * FROM orders WHERE ref=? OR receipt=? ORDER BY created_at DESC LIMIT 1", s.replace(/^CCX-?/, "").slice(0, 6), s);
  if (!o) return { found: false };
  return { found: true, ref: o.ref, status: o.status, film: o.film, cinema: o.cinema, date: o.date, time: o.time, tickets: one("SELECT COUNT(*) n FROM tickets WHERE order_id=?", o.id).n, amount: o.amount };
});

// QR image for emails (the code itself is the secret; the image only encodes it)
route("GET", "/api/qr/:code", (req, q, p, body, res) => {
  const code = BK.codeOk(decodeURIComponent(p.code).replace(/\.png$/i, "")); if (!code) throw new U.HttpError(404, "Not found");
  res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" }); res.end(qrPNG(code)); return null;
});

/* payments: callbacks */
route("POST", "/api/payments/mpesa/callback", (req, q, p, body) => {
  const cb = PAY.parseStkCallback(body); if (!cb) return { ResultCode: 0, ResultDesc: "Ignored" };
  const oid = String(q.get("o") || "");
  if (!U.safeEq(String(q.get("s") || ""), BK.cbSig(oid))) throw new U.HttpError(401, "Bad callback signature");
  const o = one("SELECT * FROM orders WHERE id=? AND provider='mpesa' AND provider_ref=?", oid, cb.providerRef);
  if (o) cb.ok ? BK.markPaid(o.id, { receipt: cb.receipt, amount: cb.amount }) : BK.markFailed(o.id, cb.reason);
  return { ResultCode: 0, ResultDesc: "Accepted" };
});
route("GET", "/api/payments/paystack/return", async (req, q, p, body, res) => {
  const ref = String(q.get("reference") || q.get("trxref") || "");
  const o = one("SELECT * FROM orders WHERE provider='paystack' AND provider_ref=?", ref);
  if (o) { const r = await PAY.paystackVerify(ref); if (r.state === "paid" && r.currency === "KES") BK.markPaid(o.id, { amount: r.amount, receipt: r.receipt }); else if (r.state === "failed") BK.markFailed(o.id, r.reason); }
  res.writeHead(302, { Location: "/" + (o ? "#order=" + o.id : "") }); res.end(); return null;
});
route("POST", "/api/payments/paystack/webhook", (req, q, p, body, res, raw) => {
  if (!PAY.paystackSigOk(raw, req.headers["x-paystack-signature"])) throw new U.HttpError(401, "Bad signature");
  if (body.event === "charge.success" && body.data) {
    const o = one("SELECT * FROM orders WHERE provider='paystack' AND provider_ref=?", String(body.data.reference || ""));
    if (o && body.data.currency === "KES") BK.markPaid(o.id, { amount: body.data.amount / 100, receipt: body.data.reference });
  }
  return { ok: true };
});

/* accounts: passwordless email codes */
route("POST", "/api/auth/start", async (req, q, p, body) => {
  const email = U.clean(body.email, 200).toLowerCase(); if (!U.isEmail(email)) throw new U.HttpError(400, "Enter a valid email");
  U.rateLimit("auth:" + ip(req), 10, 15 * 60e3); U.rateLimit("auth:" + email, 5, 15 * 60e3);
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, "0");
  run("INSERT OR REPLACE INTO login_codes(email,code_hash,expires_at,attempts) VALUES(?,?,?,0)", email, U.sha256(email + ":" + code), U.now() + 10 * 60e3);
  await mail.loginCode(email, code);
  return Object.assign({ ok: true }, !mail.live() && !PROD ? { devCode: code } : {});
});
route("POST", "/api/auth/verify", (req, q, p, body, res) => {
  const email = U.clean(body.email, 200).toLowerCase(), code = String(body.code || "").replace(/\D/g, "");
  const row = one("SELECT * FROM login_codes WHERE email=? AND expires_at>?", email, U.now());
  if (!row) throw new U.HttpError(400, "That code expired — send a new one");
  if (row.attempts >= 5) throw new U.HttpError(429, "Too many tries — send a new code");
  if (!U.safeEq(row.code_hash, U.sha256(email + ":" + code))) { run("UPDATE login_codes SET attempts=attempts+1 WHERE email=?", email); throw new U.HttpError(400, "Wrong code"); }
  run("DELETE FROM login_codes WHERE email=?", email);
  let u = one("SELECT * FROM users WHERE email=?", email);
  if (!u) { run("INSERT INTO users(email,created_at) VALUES(?,?)", email, U.now()); u = one("SELECT * FROM users WHERE email=?", email); }
  run("UPDATE orders SET user_id=? WHERE email=? AND user_id IS NULL", u.id, email);
  res.setHeader("Set-Cookie", newSession(u.id, "user", 30));
  return { user: pubUser(u) };
});
route("POST", "/api/auth/logout", (req, q, p, body, res) => {
  const c = U.cookies(req).cc_s; if (c) run("DELETE FROM sessions WHERE token_hash=?", U.sha256(c));
  res.setHeader("Set-Cookie", U.setCookie("cc_s", "", 0)); return { ok: true };
});
route("GET", "/api/me", (req) => ({ user: pubUser(currentUser(req)) }));
route("PATCH", "/api/me", (req, q, p, body) => {
  const u = currentUser(req); if (!u) throw new U.HttpError(401, "Sign in first");
  const f = {};
  if ("name" in body) f.name = U.clean(body.name, 80);
  if ("age" in body) { const a = parseInt(body.age, 10); f.age = a >= 3 && a <= 120 ? a : null; }
  if ("phone" in body) f.phone = U.clean(body.phone, 20);
  if ("cinema" in body && K.cinema(String(body.cinema))) f.cinema = String(body.cinema);
  if ("prefs" in body && body.prefs && typeof body.prefs === "object") f.prefs = JSON.stringify(Object.assign(JSON.parse(u.prefs || "{}"), { notif: body.prefs.notif, seat: body.prefs.seat, pay: body.prefs.pay }));
  if ("reminders" in body && Array.isArray(body.reminders)) f.reminders = JSON.stringify(body.reminders.filter((k) => K.film(k)).slice(0, 40));
  if ("member" in body) f.member = body.member ? 1 : 0;
  const keys = Object.keys(f); if (keys.length) run(`UPDATE users SET ${keys.map((k) => k + "=?").join(",")} WHERE id=?`, ...keys.map((k) => f[k]), u.id);
  return { user: pubUser(one("SELECT * FROM users WHERE id=?", u.id)) };
});
route("GET", "/api/me/bookings", (req) => {
  const u = currentUser(req); if (!u) throw new U.HttpError(401, "Sign in first");
  return { orders: all("SELECT * FROM orders WHERE (user_id=? OR email=?) AND status IN ('paid','needs_refund') ORDER BY created_at DESC LIMIT 100", u.id, u.email).map(BK.serialize) };
});
route("POST", "/api/membership/interest", (req, q, p, body) => {
  const u = currentUser(req), email = U.clean(body.email || (u && u.email), 200).toLowerCase();
  if (!U.isEmail(email)) throw new U.HttpError(400, "Add your email");
  run("INSERT OR IGNORE INTO interest(email,kind,created_at) VALUES(?,?,?)", email, "membership", U.now());
  if (u) run("UPDATE users SET member=1 WHERE id=?", u.id);
  return { ok: true };
});

/* crew scanner */
route("POST", "/api/staff/login", (req, q, p, body, res) => {
  U.rateLimit("staff:" + ip(req), 8, 15 * 60e3);
  if (!STAFF_PIN || !U.safeEq(String(body.pin || ""), STAFF_PIN)) throw new U.HttpError(401, "Wrong PIN");
  res.setHeader("Set-Cookie", newSession(0, "staff", 1)); return { ok: true };
});
route("POST", "/api/staff/logout", (req, q, p, body, res) => { const c = U.cookies(req).cc_staff; if (c) run("DELETE FROM sessions WHERE token_hash=?", U.sha256(c)); res.setHeader("Set-Cookie", U.setCookie("cc_staff", "", 0)); return { ok: true }; });
route("GET", "/api/staff/me", (req) => ({ staff: !!session(req, "staff") }));
route("POST", "/api/staff/scan", (req, q, p, body) => {
  if (!session(req, "staff")) throw new U.HttpError(401, "Crew sign-in needed");
  const raw = String(body.code || "").trim().toUpperCase(), code = BK.codeOk(raw);
  if (!code) return { result: "bad", code: raw };
  const t = one("SELECT t.*, o.status ostatus, o.film, o.cinema, o.screen, o.date, o.time, o.fmt, o.name, o.age FROM tickets t JOIN orders o ON o.id=t.order_id WHERE t.code=?", code);
  if (!t || t.ostatus !== "paid") return { result: "bad", code };
  const info = { code, film: t.film, cinema: t.cinema, screen: t.screen, date: t.date, time: t.time, fmt: t.fmt, seat: t.seat, type: t.type, name: t.name, age: t.age };
  const today = U.todayEAT();
  if (t.date !== today && !body.force) return Object.assign({ result: "wrongday" }, info);
  if (t.admitted_at) return Object.assign({ result: "dup", admittedAt: t.admitted_at }, info);
  const r = run("UPDATE tickets SET admitted_at=?, admitted_by=? WHERE code=? AND admitted_at IS NULL", U.now(), "crew", code);
  if (r.changes !== 1) { const a = one("SELECT admitted_at FROM tickets WHERE code=?", code); return Object.assign({ result: "dup", admittedAt: a.admitted_at }, info); }
  return Object.assign({ result: "ok", admittedAt: U.now() }, info);
});
route("GET", "/api/staff/stats", (req) => {
  if (!session(req, "staff")) throw new U.HttpError(401, "Crew sign-in needed");
  const today = U.todayEAT();
  const r = one("SELECT COUNT(*) issued, SUM(CASE WHEN t.admitted_at IS NOT NULL THEN 1 ELSE 0 END) admitted FROM tickets t JOIN orders o ON o.id=t.order_id WHERE o.date=? AND o.status='paid'", today);
  return { date: today, issued: r.issued || 0, admitted: r.admitted || 0 };
});

/* dev: read emails that would have been sent */
route("GET", "/dev/outbox", (req, q, p, body, res) => {
  if (PROD) throw new U.HttpError(404, "Not found");
  const id = q.get("id");
  if (id) { const m = one("SELECT * FROM outbox WHERE id=?", id); if (!m) throw new U.HttpError(404, "Not found"); res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(m.html); return null; }
  const rows = all("SELECT id,to_addr,subject,status,created_at FROM outbox ORDER BY id DESC LIMIT 100");
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><body style="font-family:system-ui;background:#000;color:#fff;padding:24px"><h1>Outbox</h1>${rows.map((r) => `<p><a style="color:#ffb02e" href="/dev/outbox?id=${r.id}">${U.esc(r.subject)}</a><br><small>${U.esc(r.to_addr)} · ${r.status} · ${new Date(r.created_at).toLocaleString()}</small></p>`).join("") || "<p>Empty</p>"}</body>`);
  return null;
});

/* ---------- static ---------- */
const PUB = path.join(__dirname, "..", "public");
const cache = new Map();
function serveStatic(req, res, pathname) {
  let f = pathname === "/" || pathname === "/scan" ? "/index.html" : pathname;
  const file = path.normalize(path.join(PUB, f));
  if (!file.startsWith(PUB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return false;
  const type = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".json": "application/json", ".webmanifest": "application/manifest+json", ".ico": "image/x-icon" }[path.extname(file)] || "application/octet-stream";
  const st = fs.statSync(file), key = file + st.mtimeMs;
  let e = cache.get(key); if (!e) { const buf = fs.readFileSync(file); e = { buf, gz: /^(text|application\/json|image\/svg)/.test(type) ? zlib.gzipSync(buf, { level: 6 }) : null, etag: '"' + crypto.createHash("sha1").update(buf).digest("hex").slice(0, 16) + '"' }; cache.set(key, e); }
  if (req.headers["if-none-match"] === e.etag) { res.writeHead(304); res.end(); return true; }
  const gz = /^(text|application\/json|image\/svg)/.test(type) && /\bgzip\b/.test(req.headers["accept-encoding"] || "");
  res.writeHead(200, { "Content-Type": type, ETag: e.etag, "Cache-Control": f === "/index.html" ? "no-cache" : f.startsWith("/img/") ? "public, max-age=31536000, immutable" : "public, max-age=3600", ...(gz ? { "Content-Encoding": "gzip" } : {}), Vary: "Accept-Encoding",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin" });
  res.end(req.method === "HEAD" ? undefined : gz ? e.gz : e.buf);
  return true;
}

/* ---------- server ---------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x"), pathname = url.pathname;
  try {
    if (pathname.startsWith("/api/") || pathname.startsWith("/dev/")) {
      const r = routes.find((x) => x.method === req.method && x.re.test(pathname));
      if (!r) throw new U.HttpError(404, "Not found");
      let body = {}, raw = Buffer.alloc(0);
      if (["POST", "PATCH", "PUT"].includes(req.method)) ({ json: body, raw } = await U.readJSON(req));
      const out = await r.fn(req, url.searchParams, r.re.exec(pathname).groups || {}, body, res, raw);
      if (out !== null && !res.headersSent) U.send(res, 200, out);
      return;
    }
    if ((req.method === "GET" || req.method === "HEAD") && serveStatic(req, res, pathname)) return;
    U.send(res, 404, "Not found");
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(e);
    if (!res.headersSent) U.send(res, status, Object.assign({ error: status >= 500 ? "Something went wrong" : e.message }, e.extra || {}));
  }
});

setInterval(() => { try { BK.sweep(); } catch (e) { console.error("[sweep]", e); } }, 30e3).unref();
BK.sweep();
if (require.main === module) server.listen(PORT, () => console.log(`Century Cinemax on http://localhost:${PORT}  ·  payments: ${PAY.methods().map((m) => m.id + (m.live ? "(live)" : "(test)")).join(" ")}  ·  mail: ${mail.live() ? "Resend" : "outbox (/dev/outbox)"}`));
module.exports = server;
