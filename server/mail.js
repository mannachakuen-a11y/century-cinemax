"use strict";
// Email: sends through Resend (RESEND_API_KEY) when configured; every message is also kept in the outbox table.
// Without a key (local dev) mail stays in the outbox — open /dev/outbox to read it.
const { run } = require("./db");
const { esc, now } = require("./util");
const { qrPNG } = require("./qr");

const KEY = process.env.RESEND_API_KEY || "";
const FROM = process.env.MAIL_FROM || "Century Cinemax <tickets@example.com>";
const BASE = () => (process.env.BASE_URL || "http://localhost:" + (process.env.PORT || 8080)).replace(/\/$/, "");
const live = () => !!KEY;

async function sendMail({ to, subject, html, attachments }) {
  const id = Number(run("INSERT INTO outbox(to_addr,subject,html,status,created_at) VALUES(?,?,?,?,?)", to, subject, html, KEY ? "sending" : "outbox", now()).lastInsertRowid);
  if (!KEY) return { id, queued: true };
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM, to: [to], subject, html, attachments: (attachments || []).map((a) => ({ filename: a.filename, content: a.content.toString("base64") })) }),
    });
    if (!r.ok) throw new Error("Resend " + r.status + " " + (await r.text()).slice(0, 200));
    run("UPDATE outbox SET status='sent' WHERE id=?", id);
    return { id, sent: true };
  } catch (e) {
    run("UPDATE outbox SET status='failed', error=? WHERE id=?", String(e.message || e), id);
    console.error("[mail]", e.message || e);
    return { id, failed: true };
  }
}

const shell = (inner) => `<!doctype html><html><body style="margin:0;background:#000;font-family:Helvetica,Arial,sans-serif;color:#fff">
<div style="max-width:560px;margin:0 auto;padding:28px 20px">
<div style="font-weight:800;letter-spacing:.02em;font-size:20px;margin-bottom:22px"><span style="font-size:10px;color:#c9302c">century</span> <span style="color:#e3262b">CINE</span><span style="color:#e3262b;font-size:24px">MAX</span></div>
${inner}
<p style="margin-top:30px;font-size:11px;color:#777">Century Cinemax · Nairobi</p></div></body></html>`;

function loginCode(to, code) {
  return sendMail({ to, subject: `${code} is your Century Cinemax code`, html: shell(`<p style="font-size:13px;color:#bbb;margin:0 0 6px">Your sign-in code</p>
  <p style="font-size:42px;font-weight:800;letter-spacing:.18em;margin:0 0 14px">${code}</p><p style="font-size:12px;color:#999">It expires in 10 minutes. If you didn't ask for it, ignore this email.</p>`) });
}

function tickets(order, tix) {
  const rows = [["Guest", `${esc(order.name)} · ${order.age}`], ["Cinema", `${esc(order.cinema)} · ${esc(order.screen)}`], ["Date", esc(order.date)], ["Time", `${esc(order.time)} · ${esc(order.fmt)}`], ["Seats", tix.map((t) => t.seat).join(", ")], ["Paid", `KES ${order.amount.toLocaleString("en-KE")} · ${esc(order.methodName || order.method)}${order.receipt ? " · " + esc(order.receipt) : ""}`]];
  const html = shell(`<p style="font-size:10px;letter-spacing:.16em;text-transform:uppercase;color:#aaa;margin:0">Booking confirmed · ${order.ref}</p>
  <h1 style="font-size:34px;line-height:1;margin:8px 0 18px;text-transform:uppercase">${esc(order.film)}</h1>
  <table style="width:100%;border-collapse:collapse;font-size:13px">${rows.map(([a, b]) => `<tr><td style="padding:8px 0;color:#999;border-bottom:1px solid #222;width:90px">${a}</td><td style="padding:8px 0;border-bottom:1px solid #222">${b}</td></tr>`).join("")}</table>
  ${tix.map((t, i) => `<div style="margin-top:16px;background:#fff;color:#000;border-radius:14px;padding:14px;display:flex;gap:14px;align-items:center">
    <img src="${BASE()}/api/qr/${encodeURIComponent(t.code)}.png" width="132" height="132" alt="QR ${t.code}" style="display:block">
    <div><b style="font-size:15px">Ticket ${i + 1} · Seat ${t.seat}</b><br><span style="font-size:11px;font-family:monospace">${t.code}</span><br><span style="font-size:11px;color:#555">Show this at the entrance. One scan per ticket.</span></div></div>`).join("")}
  <p style="font-size:12px;color:#999;margin-top:18px">Doors open 20 minutes before the show. Your tickets are also in History on the website.</p>`);
  return sendMail({ to: order.email, subject: `Your tickets: ${order.film} · ${order.date}, ${order.time}`, html, attachments: tix.map((t) => ({ filename: `ticket-${t.seat}.png`, content: qrPNG(t.code) })) });
}

function refund(o, pending) {
  const html = shell(`<p style="font-size:10px;letter-spacing:.16em;text-transform:uppercase;color:#aaa;margin:0">Refund · ${esc(o.ref)}</p>
  <h1 style="font-size:30px;line-height:1;margin:8px 0 16px;text-transform:uppercase">${esc(o.film)}</h1>
  <p style="font-size:14px;line-height:1.5;margin:0 0 10px">${pending ? "We've started" : "We've sent"} a refund of <b>KES ${Number(o.amount).toLocaleString("en-KE")}</b> to your ${esc(o.methodName || o.method)}.</p>
  ${o.refund_reason ? `<p style="font-size:13px;color:#bbb;margin:0 0 10px">Reason: ${esc(o.refund_reason)}</p>` : ""}
  <p style="font-size:12px;color:#999;line-height:1.5">${o.method === "mpesa" ? "M-Pesa refunds usually arrive within minutes." : "Card refunds can take 5–10 working days to show on your statement."} Your tickets for this booking no longer work.</p>`);
  return sendMail({ to: o.email, subject: `Refund for ${o.film} · ${o.ref}`, html });
}

module.exports = { sendMail, loginCode, tickets, refund, live, BASE };
