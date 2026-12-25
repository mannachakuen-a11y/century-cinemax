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
  // the outbox copy (for /dev/outbox) points cid: images at files the dev server can show
  const preview = html.replace(/src="cid:([\w.-]+)"/g, (m, id) => { const a = (attachments || []).find((x) => x.cid === id); return a ? `src="data:${a.type};base64,${a.content.toString("base64")}"` : m; });
  const id = Number(run("INSERT INTO outbox(to_addr,subject,html,status,created_at) VALUES(?,?,?,?,?)", to, subject, preview, KEY ? "sending" : "outbox", now()).lastInsertRowid);
  if (!KEY) return { id, queued: true };
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/json" },
      // images ride along as inline attachments (content_id) so they show without the site being online
      body: JSON.stringify({ from: FROM, to: [to], subject, html, attachments: (attachments || []).map((a) => Object.assign({ filename: a.filename, content: a.content.toString("base64") }, a.cid ? { content_id: a.cid, content_type: a.type } : {})) }),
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

/* ---------- design: black card, logo, film banner, condensed caps (matches the site) ---------- */
const fs = require("node:fs"), path = require("node:path");
const EMAIL_DIR = path.join(__dirname, "..", "assets", "email");
const fileImg = (name, cid, type) => { const f = path.join(EMAIL_DIR, name); return fs.existsSync(f) ? { filename: name, cid, type, content: fs.readFileSync(f) } : null; };
const FONT = `'Archivo','Helvetica Neue',Helvetica,Arial,sans-serif`;
const HEAD = `font-family:${FONT};font-weight:800;text-transform:uppercase;letter-spacing:-.01em;line-height:1;color:#fff`;
const LABEL = `font-family:${FONT};font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:#9a9a9a`;
function shell(inner, { banner, bannerFile, footer } = {}) {
  const atts = [fileImg("logo.png", "cc-logo", "image/png")];
  let ban = null;
  if (bannerFile && fs.existsSync(bannerFile)) ban = { filename: "banner.jpg", cid: "cc-banner", type: "image/jpeg", content: fs.readFileSync(bannerFile) };
  else if (banner && /^[\w-]+$/.test(banner)) ban = fileImg(banner + ".jpg", "cc-banner", "image/jpeg");
  if (ban) atts.push(ban);
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light">
<link href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,400..900&display=swap" rel="stylesheet"></head>
<body style="margin:0;padding:0;background:#ffffff">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;background:#000000;border-radius:10px;overflow:hidden;font-family:${FONT};color:#ffffff">
<tr><td style="padding:18px 20px 16px"><img src="cid:cc-logo" width="110" height="32" alt="Century Cinemax" style="display:block;border:0;height:32px;width:auto"></td></tr>
${ban ? `<tr><td style="padding:0;line-height:0"><img src="cid:cc-banner" width="560" alt="" style="display:block;width:100%;height:auto;border:0"></td></tr>` : ""}
<tr><td style="padding:${ban ? "6px" : "4px"} 20px 22px">${inner}
<p style="font-family:${FONT};font-size:11px;line-height:1.5;color:#8a8a8a;margin:20px 0 0">${footer || "Century Cinemax · Nairobi"}</p></td></tr>
</table></td></tr></table></body></html>`;
  return { html, attachments: atts.filter(Boolean) };
}

function loginCode(to, code) {
  const { html, attachments } = shell(`<p style="${LABEL};margin:0 0 10px">Your sign-in code</p>
  <p style="${HEAD};font-size:46px;letter-spacing:.14em;margin:0 0 14px">${code}</p>
  <p style="font-size:13px;line-height:1.5;color:#bdbdbd;margin:0">It expires in 10 minutes. If you didn't ask for it, you can ignore this email.</p>`);
  return sendMail({ to, subject: `${code} is your Century Cinemax code`, html, attachments });
}

const row = (a, b) => `<tr><td style="padding:11px 0;border-top:1px solid #222;font-size:12px;color:#9a9a9a;width:42%">${a}</td><td style="padding:11px 0;border-top:1px solid #222;font-size:12px;font-weight:700;color:#ffffff">${b}</td></tr>`;
function tickets(order, tix, extra = {}) {
  const tbl = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:16px">
    ${row("Guest", `${esc(order.name)} · ${order.age}`)}${row("Cinema", `${esc(order.cinema)} · ${esc(order.screen)}`)}${row("Date", esc(order.date))}
    ${row("Time", `${esc(order.time)} · ${esc(order.fmt)}`)}${row("Seats", esc(tix.map((t) => t.seat).join(", ")))}${row("Paid", `KES ${Number(order.amount).toLocaleString("en-KE")} · ${esc(order.methodName || order.method)}`)}
    <tr><td colspan="2" style="border-top:1px solid #222;font-size:0;line-height:0">&nbsp;</td></tr></table>`;
  const cards = tix.map((t, i) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:${i ? 10 : 18}px;background:#ffffff;border-radius:10px"><tr>
    <td width="112" style="padding:16px 0 16px 18px;vertical-align:middle"><img src="cid:qr${i}" width="96" height="96" alt="QR code ${esc(t.code)}" style="display:block;border:0;width:96px;height:96px"></td>
    <td style="padding:16px 18px 16px 16px;vertical-align:middle;color:#000000;font-family:${FONT}"><b style="font-size:14px">Ticket ${i + 1} · Seat ${esc(t.seat)}</b><br>
      <span style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:10.5px;color:#666">${esc(t.code)}</span><br>
      <span style="font-size:11.5px;color:#333">Show this QR at the entrance. One scan per ticket.</span></td></tr></table>`).join("");
  const { html, attachments } = shell(`<p style="${LABEL};margin:0">Booking confirmed · ${esc(order.ref)}</p>
  <h1 style="${HEAD};font-size:30px;margin:10px 0 0">${esc(order.film)}</h1>${tbl}${cards}`,
    { banner: extra.banner, bannerFile: extra.bannerFile, footer: `Doors open 20 minutes before the show.${extra.address ? " Century Cinemax " + esc(order.cinema) + ", " + esc(extra.address) + "." : ""}` });
  tix.forEach((t, i) => attachments.push({ filename: `ticket-${t.seat}.png`, cid: "qr" + i, type: "image/png", content: qrPNG(t.code, 6, 2) }));
  return sendMail({ to: order.email, subject: `Your tickets: ${order.film} · ${order.date}, ${order.time}`, html, attachments });
}

function refund(o, pending, extra = {}) {
  const { html, attachments } = shell(`<p style="${LABEL};margin:0">Refund · ${esc(o.ref)}</p>
  <h1 style="${HEAD};font-size:30px;margin:10px 0 16px">${esc(o.film)}</h1>
  <p style="font-size:14px;line-height:1.55;margin:0 0 10px;color:#fff">${pending ? "We've started" : "We've sent"} a refund of <b>KES ${Number(o.amount).toLocaleString("en-KE")}</b> to your ${esc(o.methodName || o.method)}.</p>
  ${o.refund_reason ? `<p style="font-size:13px;color:#bdbdbd;margin:0 0 10px">Reason: ${esc(o.refund_reason)}</p>` : ""}
  <p style="font-size:12px;color:#9a9a9a;line-height:1.55;margin:0">${o.method === "mpesa" || o.method === "airtel" ? "Mobile money refunds usually arrive within minutes." : "Card refunds can take 5–10 working days to show on your statement."} The tickets for this booking no longer work.</p>`, { banner: extra.banner, bannerFile: extra.bannerFile });
  return sendMail({ to: o.email, subject: `Refund for ${o.film} · ${o.ref}`, html, attachments });
}

module.exports = { sendMail, loginCode, tickets, refund, live, BASE };
