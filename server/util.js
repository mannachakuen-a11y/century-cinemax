"use strict";
const crypto = require("node:crypto");

const SECRET = process.env.APP_SECRET || (process.env.NODE_ENV === "production" ? null : "dev-secret-change-me");
if (!SECRET) throw new Error("APP_SECRET must be set in production");

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const hmac = (s) => crypto.createHmac("sha256", SECRET).update(String(s)).digest();
const token = (n = 32) => crypto.randomBytes(n).toString("base64url");
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const now = () => Date.now();

// Kenya is UTC+3 all year (no DST).
const EAT = 3 * 3600 * 1000;
const todayEAT = () => new Date(Date.now() + EAT).toISOString().slice(0, 10);
const minutesNowEAT = () => { const d = new Date(Date.now() + EAT); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const addDays = (iso, n) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

class HttpError extends Error { constructor(status, msg, extra) { super(msg); this.status = status; this.extra = extra; } }

function send(res, status, body, headers = {}) {
  const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, Object.assign({ "Content-Type": typeof body === "object" && !Buffer.isBuffer(body) ? "application/json; charset=utf-8" : "text/plain; charset=utf-8", "Cache-Control": "no-store" }, headers));
  res.end(data);
}

async function readBody(req, limit = 100 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0, over = false; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > limit) { if (!over) { over = true; reject(new HttpError(413, "That request is too large")); } } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
async function readJSON(req, limit) {
  const ct = req.headers["content-type"] || "";
  if (!ct.includes("application/json")) throw new HttpError(415, "Send JSON");
  const raw = await readBody(req, limit);
  try { return { json: raw.length ? JSON.parse(raw.toString("utf8")) : {}, raw }; } catch { throw new HttpError(400, "Invalid JSON"); }
}

function cookies(req) {
  const out = {}; (req.headers.cookie || "").split(";").forEach((p) => { const i = p.indexOf("="); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
function setCookie(name, value, maxAgeSec) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}

// tiny in-memory rate limiter
const buckets = new Map();
function rateLimit(key, max, windowMs) {
  const t = now(); const b = buckets.get(key) || { n: 0, reset: t + windowMs };
  if (t > b.reset) { b.n = 0; b.reset = t + windowMs; }
  b.n++; buckets.set(key, b);
  if (b.n > max) throw new HttpError(429, "Too many attempts — try again in a few minutes");
}
setInterval(() => { const t = now(); for (const [k, b] of buckets) if (t > b.reset) buckets.delete(k); }, 60000).unref();

const isEmail = (s) => typeof s === "string" && s.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const clean = (s, n = 120) => String(s == null ? "" : s).replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, n);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

module.exports = { SECRET, sha256, hmac, token, safeEq, now, todayEAT, minutesNowEAT, addDays, HttpError, send, readBody, readJSON, cookies, setCookie, rateLimit, isEmail, clean, esc };
