// End-to-end API test in simulator mode. Run: npm test
"use strict";
const os = require("node:os"), path = require("node:path"), fs = require("node:fs");
process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ccx-")), "t.db");
process.env.PAYMENTS_MODE = "simulate"; process.env.SEED_SALES = "0"; process.env.STAFF_PIN = "1111"; process.env.PORT = "0";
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
