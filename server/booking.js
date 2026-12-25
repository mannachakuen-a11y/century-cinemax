"use strict";
const crypto = require("node:crypto");
const { db, tx, one, all, run } = require("./db");
const U = require("./util");
const K = require("./catalog");
const PAY = require("./payments");
const mail = require("./mail");

const HOLD_MS = 10 * 60e3;
const MINAGE = { "16+": 16, "16": 16, R16: 16, R: 18, "18": 18, "18+": 18 };
const METHOD_NAME = { mpesa: "M-Pesa", card: "Card", apple: "Apple Pay", gpay: "Google Pay", airtel: "Airtel Money" };

/* ---------- seats & schedule ---------- */
function seatState(st, exceptHold) {
  const seats = K.seatsFor(st.imax), seeded = K.seededTaken(st, seats), t = U.now();
  const locks = all("SELECT seat,kind,hold_id FROM seat_locks WHERE showtime_id=? AND (kind='sold' OR expires_at>?)", st.id, t);
  const taken = new Set(seeded);
  locks.forEach((l) => { if (!(exceptHold && l.hold_id === exceptHold)) taken.add(l.seat); });
  return { seats, taken };
}

function schedule(cin, from, days) {
  const c = K.cinema(cin); if (!c) throw new U.HttpError(404, "Unknown cinema");
  const t = U.now(), today = U.todayEAT();
  const counts = new Map(all("SELECT showtime_id id, COUNT(*) n FROM seat_locks WHERE showtime_id LIKE ? AND (kind='sold' OR expires_at>?) GROUP BY showtime_id", cin + "~%", t).map((r) => [r.id, r.n]));
  const out = [];
  for (let i = 0; i < days; i++) {
    const date = U.addDays(from, i);
    c.f.forEach(([k, fmts]) => fmts.forEach((fmt) => {
      const r = K.timesFor(cin, k, fmt, date);
      r.list.forEach(({ t: time, s }) => {
        const id = K.sid(cin, k, fmt, date, time), st = { id, imax: fmt === "IMAX", date, t: time };
        const seats = K.seatsFor(st.imax), cap = seats.length, taken = K.seededTaken(st, seats).size + (counts.get(id) || 0), free = Math.max(0, cap - taken);
        out.push({ id, film: k, fmt, date, time, screen: s, live: r.live, free, cap, status: free === 0 ? "sold" : free / cap < 0.15 ? "low" : "ok", past: !K.bookable(st) });
      });
    }));
  }
  return { cinema: cin, today, from, days, showtimes: out };
}

function seatsResponse(sid) {
  const st = K.parseSid(sid); if (!st) throw new U.HttpError(404, "Showtime not found");
  const { seats, taken } = seatState(st);
  return { showtime: { id: st.id, film: st.k, cinema: st.cin, fmt: st.fmt, date: st.date, time: st.t, screen: st.screen, bookable: K.bookable(st) }, layout: st.imax ? "imax" : "standard", taken: [...taken], prices: K.C.price, total: seats.length };
}

/* ---------- holds ---------- */
function createHold(sid, seatIds) {
  const st = K.parseSid(sid); if (!st) throw new U.HttpError(404, "Showtime not found");
  if (!K.bookable(st)) throw new U.HttpError(409, "This show has started or closes for booking soon");
  if (!Array.isArray(seatIds) || !seatIds.length) throw new U.HttpError(400, "Pick at least one seat");
  const want = [...new Set(seatIds.map(String))];
  if (want.length > 10) throw new U.HttpError(400, "Up to 10 seats per booking");
  const seats = K.seatsFor(st.imax), byId = new Map(seats.map((s) => [s.id, s]));
  for (const id of want) if (!byId.has(id)) throw new U.HttpError(400, "Unknown seat " + id);
  const seeded = K.seededTaken(st, seats);
  const id = "h_" + U.token(12), exp = U.now() + HOLD_MS;
  return tx(() => {
    run("DELETE FROM seat_locks WHERE showtime_id=? AND kind='hold' AND expires_at<=?", st.id, U.now());
    const clash = want.filter((s) => seeded.has(s) || one("SELECT 1 FROM seat_locks WHERE showtime_id=? AND seat=?", st.id, s));
    if (clash.length) throw new U.HttpError(409, clash.length === 1 ? `Seat ${clash[0]} was just taken` : `Seats ${clash.join(", ")} were just taken`, { taken: clash });
    const ins = db.prepare("INSERT INTO seat_locks(showtime_id,seat,kind,hold_id,expires_at) VALUES(?,?, 'hold', ?, ?)");
    want.forEach((s) => ins.run(st.id, s, id, exp));
    const lines = want.map((s) => { const x = byId.get(s); return { seat: s, row: x.R, num: x.c, type: x.vip ? "Premium" : "Standard", price: K.priceOf(x, st.fmt) }; });
    const amount = lines.reduce((a, l) => a + l.price, 0);
    run("INSERT INTO holds(id,showtime_id,seats,amount,expires_at,status,created_at) VALUES(?,?,?,?,?,'active',?)", id, st.id, JSON.stringify(lines), amount, exp, U.now());
    return { holdId: id, expiresAt: exp, amount, lines, showtime: st.id };
  });
}
function releaseHold(id) {
  // only a hold nobody is paying for can be let go; a pending payment is cancelled through its order instead
  tx(() => { const h = one("SELECT status FROM holds WHERE id=?", id); if (!h || h.status !== "active") return;
    run("DELETE FROM seat_locks WHERE hold_id=? AND kind='hold'", id); run("UPDATE holds SET status='released' WHERE id=?", id); });
}

/* ---------- orders ---------- */
const cbSig = (id) => U.hmac("cb:" + id).toString("hex").slice(0, 24);
function newRef() { for (;;) { const r = crypto.randomBytes(4).readUInt32BE() % 2176782336; const s = r.toString(36).toUpperCase().padStart(6, "0"); if (!one("SELECT 1 FROM orders WHERE ref=?", s)) return s; } }
function ticketCode(ref, seat) { const sig = U.hmac("t:" + ref + ":" + seat).readUInt32BE(0).toString(36).toUpperCase().padStart(7, "0").slice(0, 5); return `CCX-${ref}-${seat}-${sig}`; }
function codeOk(code) { const m = /^CCX-([0-9A-Z]{6})-([A-K]\d{1,2})-([0-9A-Z]{5})$/.exec(String(code || "").trim().toUpperCase()); if (!m) return null; return U.safeEq(ticketCode(m[1], m[2]), m[0]) ? m[0] : null; }

function serialize(o) {
  if (!o) return null;
  const tix = all("SELECT code,seat,row,num,type,price,admitted_at FROM tickets WHERE order_id=? ORDER BY row,num", o.id);
  const st = K.parseSid(o.showtime_id) || {};
  return { id: o.id, ref: o.ref, status: o.status, film: o.film, k: st.k || null, cin: st.cin || null, cinema: o.cinema, screen: o.screen, date: o.date, time: o.time, fmt: o.fmt,
    seats: JSON.parse(o.seats || "[]"), lines: JSON.parse(o.lines || "[]"), amount: o.amount, method: o.method, methodName: METHOD_NAME[o.method] || o.method, provider: o.provider,
    receipt: o.receipt, refund: o.refund_status ? { status: o.refund_status, reason: o.refund_reason, at: o.refunded_at } : null, name: o.name, age: o.age, email: o.email, createdAt: o.created_at, paidAt: o.paid_at, failReason: o.fail_reason,
    tickets: tix.map((t) => ({ code: t.code, seat: t.seat, row: t.row, num: t.num, type: t.type, price: t.price, admittedAt: t.admitted_at })) };
}

async function checkout(body, user) {
  const hold = one("SELECT * FROM holds WHERE id=?", String(body.holdId || ""));
  if (!hold || !["active", "checkout"].includes(hold.status) || hold.expires_at <= U.now()) throw new U.HttpError(410, "Your seat hold expired — pick your seats again");
  const st = K.parseSid(hold.showtime_id); if (!st || !K.bookable(st)) throw new U.HttpError(409, "This show is no longer on sale");
  const name = U.clean(body.name, 80), age = parseInt(body.age, 10), email = U.clean(body.email, 200).toLowerCase(), method = String(body.method || "");
  if (name.length < 2) throw new U.HttpError(400, "Add your name");
  if (!(age >= 3 && age <= 120)) throw new U.HttpError(400, "Add your age");
  if (!U.isEmail(email)) throw new U.HttpError(400, "Add a valid email");
  const min = MINAGE[st.rating]; if (min && age < min) throw new U.HttpError(400, `${st.filmTitle} is rated ${st.rating}. Guests must be ${min} or older.`);
  if (!METHOD_NAME[method]) throw new U.HttpError(400, "Choose a payment method");
  const m = PAY.methods().find((x) => x.id === method); if (!m || m.hidden) throw new U.HttpError(400, "That payment method isn't available");
  const provider = PAY.providerFor(method);
  let phone = "";
  if (method === "mpesa" || method === "airtel") phone = PAY.msisdn(body.phone, method === "airtel" ? "Airtel" : "Safaricom");

  const id = "o_" + U.token(12), ref = newRef(), tok = U.token(24), exp = U.now() + HOLD_MS;
  tx(() => {
    const locks = one("SELECT COUNT(*) n FROM seat_locks WHERE hold_id=? AND kind='hold'", hold.id).n;
    if (locks !== JSON.parse(hold.seats).length) throw new U.HttpError(410, "Your seat hold expired — pick your seats again");
    run("UPDATE seat_locks SET expires_at=? WHERE hold_id=?", exp, hold.id);
    run("UPDATE holds SET status='checkout', expires_at=? WHERE id=?", exp, hold.id);
    run(`INSERT INTO orders(id,ref,token_hash,hold_id,showtime_id,film,cinema,fmt,date,time,screen,seats,lines,amount,name,age,email,phone,method,status,provider,user_id,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?)`, id, ref, U.sha256(tok), hold.id, st.id, st.filmTitle, st.cinemaName, st.fmt, st.date, st.t, st.screen,
      JSON.stringify(JSON.parse(hold.seats).map((l) => l.seat)), hold.seats, hold.amount, name, age, email, phone, method, provider, user ? user.id : null, U.now());
  });
  const order = one("SELECT * FROM orders WHERE id=?", id);
  const base = mail.BASE();
  try {
    if (provider === "mpesa") {
      const r = await PAY.stkPush(order, base + "/api/payments/mpesa/callback?o=" + id + "&s=" + cbSig(id));
      run("UPDATE orders SET provider_ref=? WHERE id=?", r.providerRef, id);
      return { orderId: id, token: tok, ref, status: "pending", next: "poll", expiresAt: exp };
    }
    if (provider === "airtel") {
      const r = await PAY.airtelPush(order);
      run("UPDATE orders SET provider_ref=? WHERE id=?", r.providerRef, id);
      return { orderId: id, token: tok, ref, status: "pending", next: "poll", expiresAt: exp };
    }
    if (provider === "paystack") {
      const r = await PAY.paystackInit(order, base + "/api/payments/paystack/return");
      run("UPDATE orders SET provider_ref=? WHERE id=?", r.providerRef, id);
      return { orderId: id, token: tok, ref, status: "pending", next: "redirect", redirect: r.redirect, expiresAt: exp };
    }
    // simulator
    const decline = phone.endsWith("000");
    setTimeout(() => { try { decline ? markFailed(id, "Request cancelled by user (test number)") : markPaid(id, { receipt: "TEST" + ref }); } catch (e) { console.error(e); } }, method === "mpesa" || method === "airtel" ? 4000 : 2500).unref();
    return { orderId: id, token: tok, ref, status: "pending", next: "poll", test: true, expiresAt: exp };
  } catch (e) {
    markFailed(id, e.message || "Payment couldn't start");
    throw e;
  }
}

function markPaid(orderId, info = {}) {
  let sendIt = false;
  setImmediate(() => autoRefund(orderId));
  tx(() => {
    const o = one("SELECT * FROM orders WHERE id=?", orderId); if (!o || o.status === "paid") return;
    if (info.amount != null && Number(info.amount) < o.amount) { run("UPDATE orders SET status='needs_refund', fail_reason=? WHERE id=?", "Amount mismatch: paid " + info.amount, orderId); return; }
    const lines = JSON.parse(o.lines);
    const seeded = K.seededTaken({ id: o.showtime_id }, K.seatsFor(o.fmt === "IMAX"));
    for (const l of lines) {
      const lock = one("SELECT * FROM seat_locks WHERE showtime_id=? AND seat=?", o.showtime_id, l.seat);
      if (lock && lock.hold_id === o.hold_id) continue;
      if (lock && (lock.kind === "sold" || lock.expires_at > U.now())) { run("UPDATE orders SET status='needs_refund', fail_reason=?, receipt=? WHERE id=?", "Seat " + l.seat + " was resold after the hold expired", info.receipt || null, orderId); return; }
      if (seeded.has(l.seat)) { run("UPDATE orders SET status='needs_refund', fail_reason=? WHERE id=?", "Seat unavailable", orderId); return; }
      run("INSERT OR REPLACE INTO seat_locks(showtime_id,seat,kind,hold_id,expires_at) VALUES(?,?,'hold',?,?)", o.showtime_id, l.seat, o.hold_id, U.now() + 60e3);
    }
    run("UPDATE seat_locks SET kind='sold', order_id=?, expires_at=NULL WHERE hold_id=?", orderId, o.hold_id);
    run("UPDATE holds SET status='converted' WHERE id=?", o.hold_id);
    const ins = db.prepare("INSERT OR IGNORE INTO tickets(code,order_id,seat,row,num,type,price) VALUES(?,?,?,?,?,?,?)");
    lines.forEach((l) => ins.run(ticketCode(o.ref, l.seat), orderId, l.seat, l.row, l.num, l.type, l.price));
    run("UPDATE orders SET status='paid', paid_at=?, receipt=COALESCE(?,receipt) WHERE id=?", U.now(), info.receipt || null, orderId);
    sendIt = true;
  });
  if (sendIt) {
    const o = serialize(one("SELECT * FROM orders WHERE id=?", orderId));
    mail.tickets(Object.assign({}, o, { date: niceDate(o.date) }), o.tickets, mailExtra(o)).catch((e) => console.error("[mail]", e));
  }
}
function markFailed(orderId, reason) {
  tx(() => {
    const o = one("SELECT * FROM orders WHERE id=?", orderId); if (!o || o.status !== "pending") return;
    run("UPDATE orders SET status='failed', fail_reason=? WHERE id=?", U.clean(reason, 200), orderId);
    run("DELETE FROM seat_locks WHERE hold_id=? AND kind='hold'", o.hold_id);
    run("UPDATE holds SET status='released' WHERE id=?", o.hold_id);
  });
}
function cancelOrder(o) {
  if (o.status !== "pending") return;
  tx(() => { run("UPDATE orders SET status='cancelled' WHERE id=? AND status='pending'", o.id); run("DELETE FROM seat_locks WHERE hold_id=? AND kind='hold'", o.hold_id); run("UPDATE holds SET status='released' WHERE id=?", o.hold_id); });
}

const lastPoll = new Map();
async function refreshPending(o, now) {
  if (o.status !== "pending" || !o.provider_ref || o.provider === "simulator") return;
  if (!now && (U.now() - o.created_at < (o.provider === "airtel" ? 8e3 : 15e3) || U.now() - (lastPoll.get(o.id) || 0) < 6e3)) return;
  lastPoll.set(o.id, U.now());
  try {
    if (o.provider === "mpesa") { const r = await PAY.stkQuery(o.provider_ref); if (r.state === "paid") markPaid(o.id, {}); else if (r.state === "failed") markFailed(o.id, r.reason); }
    if (o.provider === "airtel") { const r = await PAY.airtelQuery(o.provider_ref); if (r.state === "paid") markPaid(o.id, { receipt: r.receipt }); else if (r.state === "failed") markFailed(o.id, r.reason); }
    if (o.provider === "paystack") { const r = await PAY.paystackVerify(o.provider_ref); if (r.state === "paid" && r.currency === "KES") markPaid(o.id, { amount: r.amount, receipt: r.receipt }); else if (r.state === "failed") markFailed(o.id, r.reason); }
  } catch (e) { console.error("[poll]", e.message); }
}

const niceDate = (d) => { const x = new Date(d + "T12:00:00Z"); return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][x.getUTCDay()] + " " + x.getUTCDate() + " " + ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][x.getUTCMonth()]; };
const mailExtra = (o) => {
  const c = o.cin && K.cinema(o.cin), A = o.k && K.getAdmin().films[o.k];
  // a banner made in the admin panel wins; otherwise the built-in one for that film (assets/email/<film>.jpg)
  const bannerFile = A && A.banner && A.banner.startsWith("/uploads/") ? require("node:path").join(require("./db").uploads, A.banner.slice(9).split("?")[0]) : null;
  return { banner: o.k || null, bannerFile, address: c && c.a && c.a.length ? c.a.join(", ") : "" };
};

/* ---------- refunds ---------- */
// Paid order → money back, seats released, tickets void. needs_refund orders (paid but seats lost) are refunded
// automatically where the provider allows it; everything else goes through the admin panel.
async function refundOrder(orderId, { reason, by = "admin", manualRef, note, force } = {}) {
  const o = one("SELECT * FROM orders WHERE id=?", orderId); if (!o) throw new U.HttpError(404, "Order not found");
  if (o.status === "refunded") throw new U.HttpError(409, "Already refunded");
  if (o.status === "refund_pending") throw new U.HttpError(409, "A refund is already on its way");
  if (!["paid", "needs_refund"].includes(o.status)) throw new U.HttpError(409, "Only paid orders can be refunded");
  const admitted = one("SELECT COUNT(*) n FROM tickets WHERE order_id=? AND admitted_at IS NOT NULL", o.id).n;
  if (admitted && !force) throw new U.HttpError(409, `${admitted} ticket${admitted > 1 ? "s were" : " was"} already scanned at the gate — tick "refund anyway" to continue`);
  const why = U.clean(reason || o.fail_reason || "Refund", 200);
  const manual = manualRef != null;
  if (!manual && PAY.refundMode(o) !== "auto") throw new U.HttpError(400, "This payment can't be refunded automatically — refund it in the M-Pesa portal, then record it here");
  // void first so the seats/tickets can't be used while the money moves
  tx(() => {
    run("UPDATE orders SET status='refund_pending', refund_status='pending', refund_reason=? WHERE id=?", why, o.id);
    run("DELETE FROM seat_locks WHERE order_id=? OR (hold_id=? AND kind='sold')", o.id, o.hold_id);
  });
  try {
    const r = manual ? { state: "done", ref: U.clean(manualRef, 60) || "manual" } : await PAY.refund(o, mail.BASE() + "/api/payments/mpesa/reversal?o=" + o.id + "&s=" + cbSig("rv" + o.id));
    run("UPDATE orders SET refund_ref=?, refund_note=? WHERE id=?", r.ref, U.clean(note || (manual ? "Recorded by hand" : ""), 300), o.id);
    if (r.state === "done") finishRefund(o.id, true); else run("UPDATE orders SET refund_status='processing' WHERE id=?", o.id);
    audit(by, "refund", `${o.ref} ${o.amount} ${manual ? "manual" : o.provider} — ${why}`);
    return serialize(one("SELECT * FROM orders WHERE id=?", o.id));
  } catch (e) {
    // money didn't move: put the order back (seats stay released — they may already be resold)
    run("UPDATE orders SET status=?, refund_status='failed', refund_note=? WHERE id=?", o.status === "needs_refund" ? "needs_refund" : "paid", U.clean(e.message, 300), o.id);
    if (o.status === "paid") run("UPDATE orders SET status='needs_refund', fail_reason=? WHERE id=?", "Refund failed: " + U.clean(e.message, 150), o.id);
    audit(by, "refund_failed", `${o.ref} — ${e.message}`);
    throw e;
  }
}
function finishRefund(orderId, ok, reason) {
  const o = one("SELECT * FROM orders WHERE id=?", orderId); if (!o || o.status !== "refund_pending") return;
  if (ok) {
    run("UPDATE orders SET status='refunded', refund_status='done', refunded_at=? WHERE id=?", U.now(), orderId);
    const s = serialize(one("SELECT * FROM orders WHERE id=?", orderId));
    mail.refund(Object.assign({}, s, { refund_reason: o.refund_reason }), false, mailExtra(s)).catch((e) => console.error("[mail]", e));
  } else {
    run("UPDATE orders SET status='needs_refund', refund_status='failed', refund_note=? WHERE id=?", U.clean(reason || "Provider declined the refund", 300), orderId);
  }
}
async function autoRefund(orderId) {
  if (process.env.AUTO_REFUND === "0") return;
  const o = one("SELECT * FROM orders WHERE id=?", orderId);
  if (!o || o.status !== "needs_refund" || o.refund_status || PAY.refundMode(o) !== "auto") return;
  try { await refundOrder(orderId, { reason: o.fail_reason, by: "auto" }); } catch (e) { console.error("[refund]", e.message); }
}
const audit = (who, action, detail) => run("INSERT INTO audit(who,action,detail,created_at) VALUES(?,?,?,?)", who, action, U.clean(detail, 500), U.now());

/* ---------- housekeeping ---------- */
function sweep() {
  const t = U.now();
  tx(() => {
    run("DELETE FROM seat_locks WHERE kind='hold' AND expires_at<=?", t);
    run("UPDATE holds SET status='expired' WHERE status IN ('active','checkout') AND expires_at<=?", t);
    run("UPDATE orders SET status='expired', fail_reason='Payment not completed in time' WHERE status='pending' AND created_at<=?", t - 20 * 60e3);
    run("DELETE FROM sessions WHERE expires_at<=?", t);
    run("DELETE FROM login_codes WHERE expires_at<=?", t);
  });
}

function resendTickets(orderId) {
  const o = serialize(one("SELECT * FROM orders WHERE id=?", orderId));
  if (!o || o.status !== "paid") throw new U.HttpError(409, "Only paid bookings have tickets to send");
  return mail.tickets(Object.assign({}, o, { date: niceDate(o.date) }), o.tickets, mailExtra(o));
}
module.exports = { resendTickets, refundOrder, finishRefund, autoRefund, audit, cbSig, schedule, seatsResponse, createHold, releaseHold, checkout, markPaid, markFailed, cancelOrder, refreshPending, serialize, codeOk, ticketCode, sweep, METHOD_NAME };
