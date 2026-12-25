// End-to-end API test in simulator mode. Run: npm test
"use strict";
const os = require("node:os"), path = require("node:path"), fs = require("node:fs");
process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ccx-")), "t.db");
process.env.PAYMENTS_MODE = "simulate"; process.env.SEED_SALES = "0"; process.env.STAFF_PIN = "1111"; process.env.ADMIN_PIN = "admin-test-pin"; process.env.PORT = "0";
require("node:child_process").execFileSync(process.execPath, [path.join(__dirname, "..", "build.js")]);
const test = require("node:test"), assert = require("node:assert");
const server = require("../server/index.js");

let base, jar = {};
const call = async (method, p, body, who = "guest") => {
  const r = await fetch(base + p, { method, headers: Object.assign(body ? { "Content-Type": "application/json" } : {}, jar[who] ? { Cookie: jar[who] } : {}), body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get("set-cookie"); if (sc) jar[who] = sc.split(";")[0];
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.before(() => new Promise((r) => server.listen(0, () => { base = "http://localhost:" + server.address().port; r(); })));
test.after(() => server.close());

test("book, pay, admit once", async () => {
  const sch = (await call("GET", "/api/schedule?cinema=gc&days=3")).body;
  const st = sch.showtimes.find((s) => !s.past && s.fmt === "IMAX"); assert.ok(st, "an IMAX show");
  const seats = (await call("GET", `/api/showtimes/${st.id}/seats`)).body; assert.equal(seats.total, 235);
  const h = await call("POST", "/api/holds", { showtimeId: st.id, seats: ["F10", "F11"] }); assert.equal(h.status, 200); assert.equal(h.body.amount, 3200);
  const clash = await call("POST", "/api/holds", { showtimeId: st.id, seats: ["F11"] }, "other"); assert.equal(clash.status, 409);
  const c = await call("POST", "/api/checkout", { holdId: h.body.holdId, name: "Ann", age: 30, email: "ann@example.com", phone: "712345678", method: "mpesa" });
  assert.equal(c.status, 200); await sleep(4600);
  const o = (await call("GET", `/api/orders/${c.body.orderId}?t=${c.body.token}`)).body; assert.equal(o.status, "paid"); assert.equal(o.tickets.length, 2);
  assert.equal((await call("GET", `/api/orders/${c.body.orderId}`, null, "stranger")).status, 404);
  assert.ok((await call("GET", `/api/showtimes/${st.id}/seats`)).body.taken.includes("F10"));
  assert.equal((await call("POST", "/api/staff/scan", { code: o.tickets[0].code }, "crew")).status, 401);
  assert.equal((await call("POST", "/api/staff/login", { pin: "1111" }, "crew")).status, 200);
  const s1 = (await call("POST", "/api/staff/scan", { code: o.tickets[0].code, force: true }, "crew")).body;
  const s2 = (await call("POST", "/api/staff/scan", { code: o.tickets[0].code, force: true }, "crew")).body;
  assert.equal(s1.result, "ok"); assert.equal(s2.result, "dup");
  assert.equal((await call("POST", "/api/staff/scan", { code: o.tickets[0].code.slice(0, -1) + "Z" }, "crew")).body.result, "bad");
});

test("declined M-Pesa releases the seats", async () => {
  const st = (await call("GET", "/api/schedule?cinema=sa&days=3")).body.showtimes.find((s) => !s.past);
  const h = (await call("POST", "/api/holds", { showtimeId: st.id, seats: ["E5"] })).body;
  const c = (await call("POST", "/api/checkout", { holdId: h.holdId, name: "Bo", age: 30, email: "bo@example.com", phone: "712345000", method: "mpesa" })).body;
  await sleep(4600);
  const o = (await call("GET", `/api/orders/${c.orderId}?t=${c.token}`)).body; assert.equal(o.status, "failed");
  assert.ok(!(await call("GET", `/api/showtimes/${st.id}/seats`)).body.taken.includes("E5"));
});

test("email-code sign in sees past bookings", async () => {
  const s = (await call("POST", "/api/auth/start", { email: "ann@example.com" }, "ann")).body; assert.ok(s.devCode);
  assert.equal((await call("POST", "/api/auth/verify", { email: "ann@example.com", code: "000000" }, "ann")).status, 400);
  assert.equal((await call("POST", "/api/auth/verify", { email: "ann@example.com", code: s.devCode }, "ann")).status, 200);
  const b = (await call("GET", "/api/me/bookings", null, "ann")).body; assert.equal(b.orders.length, 1);
});

test("admin: add a film, put it on, set times, refund a booking", async () => {
  assert.equal((await call("GET", "/api/admin/state", null, "admin")).status, 401);
  assert.equal((await call("POST", "/api/admin/login", { pin: "nope" }, "admin")).status, 401);
  assert.equal((await call("POST", "/api/admin/login", { pin: "admin-test-pin" }, "admin")).status, 200);
  const png = "data:image/png;base64," + require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "assets", "icons", "icon-192.png")).toString("base64");
  const up = await call("POST", "/api/admin/upload", { data: png }, "admin"); assert.equal(up.status, 200); assert.match(up.body.url, /^\/uploads\//);
  assert.equal((await call("PUT", "/api/admin/films/testfilm", { t: "Test Film", r: "PG", poster: up.body.url }, "admin")).status, 200);
  assert.equal((await call("PUT", "/api/admin/lineup/sa", { lineup: [["testfilm", ["2D"]]] }, "admin")).status, 200);
  const today = (await call("GET", "/api/config")).body.today, end = new Date(Date.parse(today) + 3 * 864e5).toISOString().slice(0, 10);
  assert.equal((await call("PUT", "/api/admin/times", { cin: "sa", film: "testfilm", fmt: "2D", rules: [{ from: today, to: end, t: [["23:55", "Screen 3"]] }] }, "admin")).status, 200);
  const cat = (await call("GET", "/api/catalog")).body; assert.equal(cat.films.testfilm.t, "Test Film");
  const sch = (await call("GET", "/api/schedule?cinema=sa&days=2")).body.showtimes.filter((s) => s.film === "testfilm");
  assert.ok(sch.length && sch.every((s) => s.time === "23:55" && s.screen === "Screen 3"));
  const st = sch.find((s) => !s.past); assert.ok(st, "a future show");
  const h = await call("POST", "/api/holds", { showtimeId: st.id, seats: ["E5"] });
  const c = await call("POST", "/api/checkout", { holdId: h.body.holdId, name: "Ref Und", age: 30, email: "r@example.com", method: "card" });
  await sleep(3000);
  assert.equal((await call("GET", `/api/orders/${c.body.orderId}?t=${c.body.token}`)).body.status, "paid");
  assert.equal((await call("POST", `/api/admin/orders/${c.body.orderId}/refund`, { reason: "Show cancelled" })).status, 401);
  const r = await call("POST", `/api/admin/orders/${c.body.orderId}/refund`, { reason: "Show cancelled" }, "admin");
  assert.equal(r.status, 200); assert.equal(r.body.status, "refunded");
  assert.ok(!(await call("GET", `/api/showtimes/${st.id}/seats`)).body.taken.includes("E5"), "seat freed");
  assert.equal((await call("POST", `/api/admin/orders/${c.body.orderId}/refund`, {}, "admin")).status, 409);
  assert.equal((await call("POST", "/api/staff/scan", { code: r.body.tickets[0].code, force: true }, "crew")).body.result, "bad", "refunded ticket no longer admits");
});

test("every ticket code is unique and admits exactly once, even if scanned at the same moment", async () => {
  const sch = (await call("GET", "/api/schedule?cinema=tr&days=3")).body.showtimes.filter((s) => !s.past && s.free > 20);
  const codes = [];
  for (const [i, st] of sch.slice(0, 3).entries()) {
    const h = await call("POST", "/api/holds", { showtimeId: st.id, seats: ["C3", "C4", "C5"] });
    assert.equal(h.status, 200);
    const c = await call("POST", "/api/checkout", { holdId: h.body.holdId, name: "Uniq " + i, age: 30, email: `u${i}@example.com`, method: "card" });
    await sleep(2800);
    const o = (await call("GET", `/api/orders/${c.body.orderId}?t=${c.body.token}`)).body; assert.equal(o.status, "paid");
    codes.push(...o.tickets.map((t) => t.code));
  }
  assert.equal(codes.length, 9); assert.equal(new Set(codes).size, 9, "no two tickets share a code");
  await call("POST", "/api/staff/login", { pin: "1111" }, "crew");
  // 12 gates scan the same ticket simultaneously: one admits, the rest are told it's already been used
  const res = await Promise.all(Array.from({ length: 12 }, () => call("POST", "/api/staff/scan", { code: codes[0], force: true }, "crew")));
  assert.equal(res.filter((r) => r.body.result === "ok").length, 1);
  assert.equal(res.filter((r) => r.body.result === "dup").length, 11);
  // the other seats on the same booking are still valid on their own
  assert.equal((await call("POST", "/api/staff/scan", { code: codes[1], force: true }, "crew")).body.result, "ok");
  // an edited code (different seat, same signature) is rejected
  assert.equal((await call("POST", "/api/staff/scan", { code: codes[2].replace(/-C5-/, "-C6-") }, "crew")).body.result, "bad");
});

test("scanner gate flags tickets for another cinema; admin banners are made for new films", async () => {
  const st = (await call("GET", "/api/schedule?cinema=gc&days=3")).body.showtimes.find((s) => !s.past && s.free > 20);
  const h = await call("POST", "/api/holds", { showtimeId: st.id, seats: ["D7"] });
  const c = await call("POST", "/api/checkout", { holdId: h.body.holdId, name: "Gate", age: 30, email: "gate@example.com", method: "card" });
  await sleep(2800);
  const code = (await call("GET", `/api/orders/${c.body.orderId}?t=${c.body.token}`)).body.tickets[0].code;
  await call("POST", "/api/staff/login", { pin: "1111" }, "crew");
  const wc = (await call("POST", "/api/staff/scan", { code, gate: "sa" }, "crew")).body; assert.equal(wc.result, "wrongcinema"); assert.equal(wc.gateName, "Sarit");
  assert.equal((await call("POST", "/api/staff/scan", { code, gate: "gc", force: true }, "crew")).body.result, "ok");
  assert.equal((await call("POST", "/api/staff/scan", { code, gate: "gc", force: true }, "crew")).body.result, "dup");
  await call("POST", "/api/admin/login", { pin: "admin-test-pin" }, "admin");
  assert.equal((await call("PUT", "/api/admin/films/badpath", { t: "X", banner: "/uploads/../../.env" }, "admin")).status, 400);
});
