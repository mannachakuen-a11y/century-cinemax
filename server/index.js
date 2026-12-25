"use strict";
// Century Cinemax — API + web server. Zero npm dependencies: Node 22.5+ (node:http, node:sqlite, fetch).
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const zlib = require("node:zlib");
const crypto = require("node:crypto");

// load .env if present (no dependency)
try { fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8").split(/\r?\n/).forEach((l) => { const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l); if (m && !(m[1] in process.env)) { let v = m[2].trim(); v = /^["']/.test(v) ? v.replace(/^(["'])(.*)\1.*$/, "$2") : v.replace(/\s+#.*$/, ""); process.env[m[1]] = v; } }); } catch {}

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
const ADMIN_PIN = process.env.ADMIN_PIN || (PROD ? "" : "admin2026");
if (PROD && ADMIN_PIN.length < 8) throw new Error("ADMIN_PIN (8+ characters) must be set in production");
const { uploads: UPLOADS } = require("./db");
// admin changes to films / lineups / showtimes / prices live in the database and are applied at start-up
try { K.applyAdmin(JSON.parse((one("SELECT value FROM settings WHERE key='catalog'") || {}).value || "{}")); } catch (e) { console.error("[admin] bad catalog settings", e.message); K.applyAdmin({}); }

/* ---------- sessions ---------- */
function session(req, kind) {
  const c = U.cookies(req)[COOKIE[kind]]; if (!c) return null;
  const s = one("SELECT * FROM sessions WHERE token_hash=? AND kind=? AND expires_at>?", U.sha256(c), kind, U.now());
  return s || null;
}
const COOKIE = { user: "cc_s", staff: "cc_staff", admin: "cc_admin" };
function currentUser(req) { const s = session(req, "user"); return s ? one("SELECT * FROM users WHERE id=?", s.user_id) : null; }
function newSession(userId, kind, days) {
  const t = U.token(32); run("INSERT INTO sessions(token_hash,user_id,kind,expires_at) VALUES(?,?,?,?)", U.sha256(t), userId, kind, U.now() + days * 864e5);
  return U.setCookie(COOKIE[kind], t, days * 86400);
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
route("POST", "/api/orders/:id/resend", async (req, q, p, body) => {
  const o = orderFor(req, p.id, body.token); if (!o) throw new U.HttpError(404, "Order not found");
  U.rateLimit("resend:" + o.id, 3, 30 * 60e3); await BK.resendTickets(o.id); return { ok: true, email: o.email };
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
  return { orders: all("SELECT * FROM orders WHERE (user_id=? OR email=?) AND status IN ('paid','needs_refund','refund_pending','refunded') ORDER BY created_at DESC LIMIT 100", u.id, u.email).map(BK.serialize) };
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
route("GET", "/api/staff/me", (req) => ({ staff: !!session(req, "staff"), cinemas: K.C.cinemas.map((c) => ({ id: c.id, n: c.n })) }));
route("POST", "/api/staff/scan", (req, q, p, body) => {
  if (!session(req, "staff")) throw new U.HttpError(401, "Crew sign-in needed");
  const raw = String(body.code || "").trim().toUpperCase(), code = BK.codeOk(raw);
  if (!code) { U.rateLimit("badscan:" + ip(req), 60, 10 * 60e3); return { result: "bad", code: raw }; } // slows down anyone guessing codes
  const t = one("SELECT t.*, o.status ostatus, o.film, o.cinema, o.screen, o.date, o.time, o.fmt, o.name, o.age, o.showtime_id FROM tickets t JOIN orders o ON o.id=t.order_id WHERE t.code=?", code);
  if (!t || t.ostatus !== "paid") return { result: "bad", code };
  const info = { code, film: t.film, cinema: t.cinema, screen: t.screen, date: t.date, time: t.time, fmt: t.fmt, seat: t.seat, type: t.type, name: t.name, age: t.age };
  const today = U.todayEAT(), gate = String(body.gate || "");
  // a gate set to one cinema refuses tickets for another cinema (staff can still let someone in with "Admit anyway")
  if (gate && K.cinema(gate) && t.showtime_id.split("~")[0] !== gate && !body.force) return Object.assign({ result: "wrongcinema", gateName: K.cinema(gate).n }, info);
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

/* Airtel Money callback: not signed, so it only triggers a status check with Airtel */
route("POST", "/api/payments/airtel/callback", async (req, q, p, body) => {
  const id = String((body && body.transaction && body.transaction.id) || "");
  const o = id && one("SELECT * FROM orders WHERE provider='airtel' AND provider_ref=?", id);
  if (o) await BK.refreshPending(o, true);
  return { ok: true };
});

/* M-Pesa reversal result (refunds) */
route("POST", "/api/payments/mpesa/reversal", (req, q, p, body) => {
  const oid = String(q.get("o") || "");
  if (!U.safeEq(String(q.get("s") || ""), BK.cbSig("rv" + oid))) throw new U.HttpError(401, "Bad callback signature");
  const r = PAY.parseReversalResult(body); if (r) BK.finishRefund(oid, r.ok, r.reason);
  return { ResultCode: 0, ResultDesc: "Accepted" };
});

/* ---------- admin panel API ---------- */
const needAdmin = (req) => { if (!session(req, "admin")) throw new U.HttpError(401, "Admin sign-in needed"); };
const FMTS = ["IMAX", "3D ATMOS", "2D ATMOS", "3D", "2D", "MAX", "Infinity Vision 3D"];
const HM = /^([01]\d|2[0-3]):[0-5]\d$/, DAY = /^\d{4}-\d{2}-\d{2}$/;
function saveCatalog(next, who, what) {
  run("INSERT INTO settings(key,value,updated_at) VALUES('catalog',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at", JSON.stringify(next), U.now());
  K.applyAdmin(next); BK.audit(who, "catalog", what);
}
const adminCopy = () => JSON.parse(JSON.stringify(K.getAdmin()));
function adminState() {
  const A = K.getAdmin(), films = {};
  for (const k of new Set([...Object.keys(K.BASE.films), ...Object.keys(A.films)])) {
    const base = K.BASE.films[k] || {}, ov = A.films[k] || {};
    films[k] = Object.assign({ key: k, custom: !K.BASE.films[k], hidden: A.hidden.includes(k), edited: !!A.films[k] }, base, ov, { poster: ov.poster || (K.C.posters || {})[k] || "" });
  }
  return { films, admin: A, cinemas: K.BASE.cinemas.map((c) => ({ id: c.id, n: c.n, base: c.f, lineup: A.lineup[c.id] || c.f })), formats: FMTS, prices: K.C.price, basePrices: K.BASE.price, today: U.todayEAT(),
    refunds: { mpesa: PAY.MPESA() ? (PAY.MPESA_REVERSAL() ? "auto" : "manual") : "test", card: PAY.PAYSTACK() ? "auto" : "test" } };
}
route("POST", "/api/admin/login", (req, q, p, body, res) => {
  U.rateLimit("admin:" + ip(req), 6, 15 * 60e3);
  if (!ADMIN_PIN || !U.safeEq(String(body.pin || ""), ADMIN_PIN)) throw new U.HttpError(401, "Wrong passcode");
  res.setHeader("Set-Cookie", newSession(0, "admin", 0.5)); BK.audit("admin", "login", ip(req)); return { ok: true };
});
route("POST", "/api/admin/logout", (req, q, p, body, res) => { const c = U.cookies(req).cc_admin; if (c) run("DELETE FROM sessions WHERE token_hash=?", U.sha256(c)); res.setHeader("Set-Cookie", U.setCookie("cc_admin", "", 0)); return { ok: true }; });
route("GET", "/api/admin/me", (req) => ({ admin: !!session(req, "admin") }));
route("GET", "/api/admin/state", (req) => { needAdmin(req); return adminState(); });

// films: create / edit / hide / restore
route("PUT", "/api/admin/films/:key", (req, q, p, body) => {
  needAdmin(req);
  const k = String(p.key).toLowerCase(); if (!/^[a-z0-9-]{2,30}$/.test(k)) throw new U.HttpError(400, "Film ID: 2–30 letters, numbers or dashes");
  const f = {}, b = body || {};
  f.t = U.clean(b.t, 90); if (f.t.length < 1) throw new U.HttpError(400, "Add a title");
  f.r = U.clean(b.r, 8) || "TBC"; f.d = U.clean(b.d, 12); f.g = U.clean(b.g, 20); f.s = U.clean(b.s, 400);
  f.rel = b.rel ? String(b.rel) : null; if (f.rel && !DAY.test(f.rel)) throw new U.HttpError(400, "Release date must be YYYY-MM-DD");
  f.fm = FMTS.includes(b.fm) ? b.fm : null;
  f.yt = (String(b.yt || "").match(/(?:v=|youtu\.be\/|embed\/|^)([\w-]{11})(?:\b|$)/) || [])[1] || "";
  for (const x of ["poster", "hero", "banner"]) { const v = String(b[x] || ""); if (v && (!/^\/(uploads|img)\/[\w./-]+(\?v=\w+)?$/.test(v) || v.includes(".."))) throw new U.HttpError(400, "Upload the image first"); f[x] = v; }
  f.cast = Array.isArray(b.cast) ? b.cast.map((x) => U.clean(x, 40)).filter(Boolean).slice(0, 8) : [];
  if (Array.isArray(b.c) && b.c.length === 2 && b.c.every((x) => /^#[0-9a-f]{6}$/i.test(x))) f.c = b.c;
  const A = adminCopy(); A.films[k] = f;
  saveCatalog(A, "admin", (K.BASE.films[k] ? "edit film " : "add film ") + k); return adminState();
});
route("POST", "/api/admin/films/:key/hide", (req, q, p, body) => {
  needAdmin(req); const k = String(p.key); if (!K.C.films[k]) throw new U.HttpError(404, "Unknown film");
  const A = adminCopy(); A.hidden = A.hidden.filter((x) => x !== k); if (body.hidden) A.hidden.push(k);
  saveCatalog(A, "admin", (body.hidden ? "hide " : "show ") + k); return adminState();
});
route("POST", "/api/admin/films/:key/reset", (req, q, p) => {
  needAdmin(req); const k = String(p.key), A = adminCopy();
  if (!K.BASE.films[k]) { // custom film: delete it everywhere
    if (one("SELECT 1 FROM orders WHERE showtime_id LIKE ? AND status IN ('paid','pending')", "%~" + k + "~%")) throw new U.HttpError(409, "This film has bookings — hide it instead");
    for (const c of Object.keys(A.lineup)) A.lineup[c] = A.lineup[c].filter(([x]) => x !== k);
    for (const key of Object.keys(A.times)) if (key.split("|")[1] === k) delete A.times[key];
    A.hidden = A.hidden.filter((x) => x !== k);
  }
  delete A.films[k]; saveCatalog(A, "admin", "reset film " + k); return adminState();
});
// what a cinema is showing
route("PUT", "/api/admin/lineup/:cin", (req, q, p, body) => {
  needAdmin(req); const c = K.BASE.cinemas.find((x) => x.id === p.cin); if (!c) throw new U.HttpError(404, "Unknown cinema");
  const list = (Array.isArray(body.lineup) ? body.lineup : []).map(([k, f]) => [String(k), (Array.isArray(f) ? f : []).filter((x) => FMTS.includes(x))]).filter(([k, f]) => K.C.films[k] && f.length);
  if (list.some(([, f]) => f.includes("IMAX")) && !c.imax && c.id !== "gc") throw new U.HttpError(400, "Only Garden City has an IMAX screen");
  const A = adminCopy(); if (body.reset) delete A.lineup[c.id]; else A.lineup[c.id] = list;
  saveCatalog(A, "admin", "lineup " + c.id); return adminState();
});
// fixed showtimes for a cinema / film / format over a date range
route("PUT", "/api/admin/times", (req, q, p, body) => {
  needAdmin(req);
  const cin = String(body.cin || ""), k = String(body.film || ""), fmt = String(body.fmt || "");
  if (!K.cinema(cin) || !K.C.films[k] || !FMTS.includes(fmt)) throw new U.HttpError(400, "Pick a cinema, film and format");
  const rules = (Array.isArray(body.rules) ? body.rules : []).slice(0, 20).map((r) => {
    if (!DAY.test(r.from) || !DAY.test(r.to) || r.to < r.from) throw new U.HttpError(400, "Each block needs a from and to date");
    const t = (Array.isArray(r.t) ? r.t : []).map(([h, s]) => [String(h), U.clean(s, 24) || "Screen 1"]).filter(([h]) => HM.test(h)).sort((a, b) => a[0].localeCompare(b[0])).slice(0, 12);
    if (!t.length) throw new U.HttpError(400, "Add at least one time (HH:MM)");
    const days = Array.isArray(r.days) ? r.days.map(Number).filter((d) => d >= 0 && d <= 6) : [];
    return { from: r.from, to: r.to, days: days.length === 7 ? [] : days, t };
  });
  const A = adminCopy(), key = `${cin}|${k}|${fmt}`; if (rules.length) A.times[key] = rules; else delete A.times[key];
  saveCatalog(A, "admin", "times " + key); return adminState();
});
route("PUT", "/api/admin/prices", (req, q, p, body) => {
  needAdmin(req); const A = adminCopy(), P = {};
  for (const x of ["std", "fx", "vip", "imax"]) { const v = parseInt(body[x], 10); if (!(v >= 0 && v <= 20000)) throw new U.HttpError(400, "Prices must be 0–20,000 KES"); if (v !== K.BASE.price[x]) P[x] = v; }
  A.prices = P; saveCatalog(A, "admin", "prices " + JSON.stringify(P)); return adminState();
});
// image upload (poster / hero) → data/uploads, served at /uploads/
route("POST", "/api/admin/upload", (req, q, p, body) => {
  needAdmin(req);
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.data || "")); if (!m) throw new U.HttpError(400, "Upload a JPG, PNG or WebP image");
  const buf = Buffer.from(m[2], "base64"); if (buf.length > 6 * 1024 * 1024) throw new U.HttpError(413, "Image must be under 6 MB");
  const sig = { png: [0x89, 0x50], jpeg: [0xff, 0xd8], webp: [0x52, 0x49] }[m[1]]; if (buf[0] !== sig[0] || buf[1] !== sig[1]) throw new U.HttpError(400, "That file isn't a valid image");
  const name = crypto.createHash("sha1").update(buf).digest("hex").slice(0, 20) + "." + (m[1] === "jpeg" ? "jpg" : m[1]);
  fs.writeFileSync(path.join(UPLOADS, name), buf); return { url: "/uploads/" + name };
});
// orders & refunds
route("GET", "/api/admin/orders", (req, q) => {
  needAdmin(req);
  const view = String(q.get("view") || "attention"), s = String(q.get("q") || "").trim();
  const where = { attention: "status IN ('needs_refund','refund_pending')", paid: "status='paid'", refunded: "status IN ('refunded','refund_pending')", all: "status NOT IN ('expired','cancelled')" }[view] || "1";
  const rows = s ? all(`SELECT * FROM orders WHERE ref=? OR email LIKE ? OR receipt=? OR phone LIKE ? ORDER BY created_at DESC LIMIT 100`, s.toUpperCase().replace(/^CCX-?/, "").slice(0, 6), "%" + s.toLowerCase() + "%", s.toUpperCase(), "%" + s.replace(/\D/g, "").slice(-9) + "%")
    : all(`SELECT * FROM orders WHERE ${where} ORDER BY created_at DESC LIMIT 200`);
  const today = U.todayEAT();
  const t = one("SELECT COUNT(*) sold, SUM(CASE WHEN t.admitted_at IS NOT NULL THEN 1 ELSE 0 END) inside FROM tickets t JOIN orders o ON o.id=t.order_id WHERE o.status='paid' AND o.date=?", today);
  const counts = one("SELECT SUM(status='needs_refund') nr, SUM(status='refund_pending') rp, SUM(status='paid') paid, SUM(CASE WHEN status='paid' THEN amount ELSE 0 END) revenue, SUM(CASE WHEN status='refunded' THEN amount ELSE 0 END) refunded FROM orders");
  Object.assign(counts, { todaySold: t.sold || 0, todayIn: t.inside || 0, today });
  return { counts, orders: rows.map((o) => Object.assign(BK.serialize(o), { phone: o.phone, refundMode: PAY.refundMode(o), refundRef: o.refund_ref, refundNote: o.refund_note, showtimeId: o.showtime_id })) };
});
route("POST", "/api/admin/orders/:id/refund", async (req, q, p, body) => {
  needAdmin(req);
  return BK.refundOrder(p.id, { reason: body.reason, by: "admin", manualRef: body.manual ? String(body.manualRef || "manual") : undefined, note: body.note, force: !!body.force });
});
route("POST", "/api/admin/orders/:id/resend", async (req, q, p) => { needAdmin(req); await BK.resendTickets(p.id); BK.audit("admin", "resend", p.id); return { ok: true }; });
route("GET", "/api/admin/audit", (req) => { needAdmin(req); return { log: all("SELECT * FROM audit ORDER BY id DESC LIMIT 100") }; });

// public: the admin's changes, for the website to layer on top of its built-in listings
route("GET", "/api/catalog", () => { const A = K.getAdmin(); return { films: A.films, hidden: A.hidden, lineup: A.lineup, prices: K.C.price }; });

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
  let f = pathname === "/" || pathname === "/scan" ? "/index.html" : pathname === "/admin" ? "/admin.html" : pathname;
  const root = f.startsWith("/uploads/") ? UPLOADS : PUB; if (root === UPLOADS) f = f.slice(8);
  const file = path.normalize(path.join(root, f));
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return false;
  const type = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".json": "application/json", ".webmanifest": "application/manifest+json", ".ico": "image/x-icon", ".webp": "image/webp" }[path.extname(file)] || "application/octet-stream";
  const st = fs.statSync(file), key = file + st.mtimeMs;
  let e = cache.get(key); if (!e) { const buf = fs.readFileSync(file); e = { buf, gz: /^(text|application\/json|image\/svg)/.test(type) ? zlib.gzipSync(buf, { level: 6 }) : null, etag: '"' + crypto.createHash("sha1").update(buf).digest("hex").slice(0, 16) + '"' }; cache.set(key, e); }
  if (req.headers["if-none-match"] === e.etag) { res.writeHead(304); res.end(); return true; }
  const gz = /^(text|application\/json|image\/svg)/.test(type) && /\bgzip\b/.test(req.headers["accept-encoding"] || "");
  res.writeHead(200, { "Content-Type": type, ETag: e.etag, "Cache-Control": f === "/index.html" || f === "/admin.html" ? "no-cache" : f.startsWith("/img/") || root === UPLOADS ? "public, max-age=31536000, immutable" : "public, max-age=3600", ...(gz ? { "Content-Encoding": "gzip" } : {}), Vary: "Accept-Encoding",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin" });
  res.end(req.method === "HEAD" ? undefined : gz ? e.gz : e.buf);
  return true;
}

const NOT_FOUND = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Not found — Century Cinemax</title><link rel="icon" href="/favicon-32.png">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#000;color:#fff;font-family:"Archivo","Helvetica Neue",Arial,sans-serif;text-align:center;padding:24px}
.p{position:fixed;inset:8px;border-radius:22px;background:radial-gradient(70% 70% at 15% 10%,#ff4a2baa,transparent 70%),radial-gradient(70% 80% at 90% 90%,#3a6bff99,transparent 70%),#151313;z-index:-1}
h1{font-size:clamp(70px,16vw,150px);font-weight:800;font-stretch:70%;text-transform:uppercase;line-height:.9;margin:0 0 14px}p{color:rgba(255,255,255,.75);margin:0 0 26px}
a{display:inline-block;background:#fff;color:#000;text-decoration:none;font-weight:800;font-stretch:72%;text-transform:uppercase;font-size:18px;padding:12px 20px}</style></head>
<body><div class="p"></div><div><img src="/logo.png" alt="Century Cinemax" style="height:24px;margin-bottom:28px"><h1>Wrong screen</h1><p>This page doesn't exist. The films are this way.</p><a href="/">Back to the films</a></div></body></html>`;

/* ---------- server ---------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x"), pathname = url.pathname;
  try {
    if (pathname.startsWith("/api/") || pathname.startsWith("/dev/")) {
      const r = routes.find((x) => x.method === req.method && x.re.test(pathname));
      if (!r) throw new U.HttpError(404, "Not found");
      let body = {}, raw = Buffer.alloc(0);
      if (["POST", "PATCH", "PUT"].includes(req.method)) ({ json: body, raw } = await U.readJSON(req, pathname === "/api/admin/upload" ? 8 * 1024 * 1024 : undefined));
      const out = await r.fn(req, url.searchParams, r.re.exec(pathname).groups || {}, body, res, raw);
      if (out !== null && !res.headersSent) U.send(res, 200, out);
      return;
    }
    if ((req.method === "GET" || req.method === "HEAD") && serveStatic(req, res, pathname)) return;
    if (req.method === "GET" && !/\.\w{2,5}$/.test(pathname)) { res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" }); res.end(NOT_FOUND); return; }
    U.send(res, 404, "Not found");
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(e);
    if (!res.headersSent) U.send(res, status, Object.assign({ error: status >= 500 ? "Something went wrong" : e.message }, e.extra || {}));
  }
});

setInterval(() => { try { BK.sweep(); } catch (e) { console.error("[sweep]", e); } }, 30e3).unref();
BK.sweep();
function lanUrls() { const out = []; for (const list of Object.values(require("node:os").networkInterfaces())) for (const n of list || []) if (n.family === "IPv4" && !n.internal) out.push(`http://${n.address}:${PORT}`); return out; }
if (require.main === module) server.once("listening", () => setImmediate(() => { const lan = lanUrls(); if (lan.length) console.log("On your phone (same Wi-Fi): " + lan.join("  or  ")); }));
if (require.main === module) server.listen(PORT, () => console.log(`Century Cinemax on http://localhost:${PORT}  ·  payments: ${PAY.methods().map((m) => m.id + (m.live ? "(live)" : "(test)")).join(" ")}  ·  mail: ${mail.live() ? "Resend" : "outbox (/dev/outbox)"}`));
module.exports = server;
