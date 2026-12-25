"use strict";
// Payment providers.
//  • M-Pesa: Safaricom Daraja STK Push (Lipa na M-Pesa Online) — sandbox or production.
//  • Card / Apple Pay / Google Pay: Paystack hosted checkout (card details never touch this server).
//  • Simulator: used for any method whose keys aren't set. Confirms after a few seconds; phone numbers ending
//    in 000 are declined so you can test failures. The site shows "Test mode" whenever the simulator is in use.
const crypto = require("node:crypto");
const { HttpError } = require("./util");

const env = (k) => process.env[k] || "";
const MPESA = () => !!(env("MPESA_CONSUMER_KEY") && env("MPESA_CONSUMER_SECRET") && env("MPESA_SHORTCODE") && env("MPESA_PASSKEY"));
const PAYSTACK = () => !!env("PAYSTACK_SECRET_KEY");
const AIRTEL = () => !!(env("AIRTEL_CLIENT_ID") && env("AIRTEL_CLIENT_SECRET"));
const forceSim = () => env("PAYMENTS_MODE") === "simulate";

function providerFor(method) {
  if (forceSim()) return "simulator";
  if (method === "mpesa") return MPESA() ? "mpesa" : "simulator";
  if (["card", "apple", "gpay"].includes(method)) return PAYSTACK() ? "paystack" : "simulator";
  if (method === "airtel") return AIRTEL() ? "airtel" : "simulator";
  return "simulator";
}
function methods() {
  const live = (m) => providerFor(m) !== "simulator";
  return [
    { id: "mpesa", live: live("mpesa") },
    { id: "card", live: live("card") },
    { id: "apple", live: live("apple") },
    { id: "gpay", live: live("gpay") },
    { id: "airtel", live: live("airtel"), hidden: !live("airtel") && !forceSim() && (MPESA() || PAYSTACK()) }, // a test-only option is hidden once real payments are on
  ];
}

/* ---------- M-Pesa Daraja ---------- */
const darajaBase = () => env("MPESA_BASE_URL") || (env("MPESA_ENV") === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke");
const PS = () => env("PAYSTACK_BASE_URL") || "https://api.paystack.co";
let tokenCache = { t: "", exp: 0 };
async function darajaToken() {
  if (tokenCache.exp > Date.now() + 30e3) return tokenCache.t;
  const auth = Buffer.from(env("MPESA_CONSUMER_KEY") + ":" + env("MPESA_CONSUMER_SECRET")).toString("base64");
  const r = await fetch(darajaBase() + "/oauth/v1/generate?grant_type=client_credentials", { headers: { Authorization: "Basic " + auth } });
  if (!r.ok) throw new Error("Daraja auth failed " + r.status);
  const j = await r.json(); tokenCache = { t: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3599) * 1000 };
  return tokenCache.t;
}
const stamp = () => { const d = new Date(Date.now() + 3 * 3600e3); const p = (n) => String(n).padStart(2, "0"); return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`; };
function msisdn(phone, net = "Safaricom") {
  const v = String(phone || "").replace(/\D/g, "").replace(/^254/, "").replace(/^0/, "");
  if (!/^[17]\d{8}$/.test(v)) throw new HttpError(400, `Enter a valid ${net} number, e.g. ${net === "Airtel" ? "733 123 456" : "712 345 678"}`);
  return "254" + v;
}
async function stkPush(order, callbackUrl) {
  const ts = stamp(), sc = env("MPESA_SHORTCODE");
  const body = {
    BusinessShortCode: sc, Password: Buffer.from(sc + env("MPESA_PASSKEY") + ts).toString("base64"), Timestamp: ts,
    TransactionType: env("MPESA_TYPE") || "CustomerPayBillOnline", Amount: order.amount, PartyA: msisdn(order.phone),
    PartyB: env("MPESA_PARTYB") || sc, PhoneNumber: msisdn(order.phone), CallBackURL: callbackUrl,
    AccountReference: ("CCX" + order.ref).slice(0, 12), TransactionDesc: "Cinema tickets",
  };
  const r = await fetch(darajaBase() + "/mpesa/stkpush/v1/processrequest", { method: "POST", headers: { Authorization: "Bearer " + (await darajaToken()), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ResponseCode !== "0") throw new HttpError(502, j.errorMessage || j.CustomerMessage || "M-Pesa didn't accept the request — try again");
  return { providerRef: j.CheckoutRequestID };
}
async function stkQuery(checkoutId) {
  const ts = stamp(), sc = env("MPESA_SHORTCODE");
  const r = await fetch(darajaBase() + "/mpesa/stkpushquery/v1/query", { method: "POST", headers: { Authorization: "Bearer " + (await darajaToken()), "Content-Type": "application/json" }, body: JSON.stringify({ BusinessShortCode: sc, Password: Buffer.from(sc + env("MPESA_PASSKEY") + ts).toString("base64"), Timestamp: ts, CheckoutRequestID: checkoutId }) });
  const j = await r.json().catch(() => ({}));
  if (j.ResultCode === undefined) return { state: "pending" };
  return String(j.ResultCode) === "0" ? { state: "paid" } : { state: "failed", reason: j.ResultDesc || "Payment not completed" };
}
function parseStkCallback(body) {
  const cb = body && body.Body && body.Body.stkCallback; if (!cb) return null;
  const items = Object.fromEntries(((cb.CallbackMetadata && cb.CallbackMetadata.Item) || []).map((i) => [i.Name, i.Value]));
  return { providerRef: cb.CheckoutRequestID, ok: String(cb.ResultCode) === "0", reason: cb.ResultDesc, receipt: items.MpesaReceiptNumber, amount: Number(items.Amount) };
}

/* ---------- Paystack ---------- */
async function paystackInit(order, callbackUrl) {
  const channels = order.method === "apple" ? ["apple_pay", "card"] : ["card"];
  const r = await fetch(PS() + "/transaction/initialize", {
    method: "POST", headers: { Authorization: "Bearer " + env("PAYSTACK_SECRET_KEY"), "Content-Type": "application/json" },
    body: JSON.stringify({ email: order.email, amount: order.amount * 100, currency: "KES", reference: "CCX-" + order.ref + "-" + crypto.randomBytes(3).toString("hex"), callback_url: callbackUrl, channels, metadata: { order_id: order.id } }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.status) throw new HttpError(502, j.message || "Card payment couldn't start — try again");
  return { providerRef: j.data.reference, redirect: j.data.authorization_url };
}
async function paystackVerify(reference) {
  const r = await fetch(PS() + "/transaction/verify/" + encodeURIComponent(reference), { headers: { Authorization: "Bearer " + env("PAYSTACK_SECRET_KEY") } });
  const j = await r.json().catch(() => ({}));
  if (!j.status || !j.data) return { state: "pending" };
  if (j.data.status === "success") return { state: "paid", amount: j.data.amount / 100, currency: j.data.currency, receipt: j.data.reference };
  if (["failed", "abandoned", "reversed"].includes(j.data.status)) return { state: "failed", reason: j.data.gateway_response || j.data.status };
  return { state: "pending" };
}
const paystackSigOk = (raw, sig) => {
  if (!sig || !PAYSTACK()) return false;
  const h = crypto.createHmac("sha512", env("PAYSTACK_SECRET_KEY")).update(raw).digest("hex");
  return h.length === String(sig).length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(String(sig)));
};

/* ---------- Airtel Money (Airtel Africa Open API, Kenya) ----------
   USSD push → customer enters their Airtel Money PIN → Airtel calls the callback URL set in the Airtel developer
   portal. The callback isn't signed, so we never trust it: it only tells us which payment to re-check with Airtel. */
const airtelBase = () => env("AIRTEL_BASE_URL") || (env("AIRTEL_ENV") === "production" ? "https://openapi.airtel.africa" : "https://openapiuat.airtel.africa");
let airtelTok = { t: "", exp: 0 };
async function airtelToken() {
  if (airtelTok.exp > Date.now() + 30e3) return airtelTok.t;
  const r = await fetch(airtelBase() + "/auth/oauth2/token", { method: "POST", headers: { "Content-Type": "application/json", Accept: "*/*" }, body: JSON.stringify({ client_id: env("AIRTEL_CLIENT_ID"), client_secret: env("AIRTEL_CLIENT_SECRET"), grant_type: "client_credentials" }) });
  if (!r.ok) throw new Error("Airtel auth failed " + r.status);
  const j = await r.json(); airtelTok = { t: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return airtelTok.t;
}
const airtelHeaders = async () => ({ Authorization: "Bearer " + (await airtelToken()), "Content-Type": "application/json", Accept: "*/*", "X-Country": "KE", "X-Currency": "KES" });
async function airtelPush(order) {
  const id = ("CCX" + order.ref + crypto.randomBytes(3).toString("hex")).toUpperCase();
  const r = await fetch(airtelBase() + "/merchant/v2/payments/", { method: "POST", headers: await airtelHeaders(),
    body: JSON.stringify({ reference: "Cinema tickets " + order.ref, subscriber: { country: "KE", currency: "KES", msisdn: msisdn(order.phone, "Airtel").slice(3) }, transaction: { amount: order.amount, country: "KE", currency: "KES", id } }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || (j.status && j.status.success === false)) throw new HttpError(502, (j.status && j.status.message) || "Airtel Money didn't accept the request — try again");
  return { providerRef: id };
}
async function airtelQuery(id) {
  const r = await fetch(airtelBase() + "/standard/v1/payments/" + encodeURIComponent(id), { headers: await airtelHeaders() });
  const j = await r.json().catch(() => ({}));
  const t = j.data && j.data.transaction; if (!t) return { state: "pending" };
  if (t.status === "TS") return { state: "paid", receipt: t.airtel_money_id || null };
  if (t.status === "TF") return { state: "failed", reason: t.message || "Payment not completed" };
  return { state: "pending" };
}

/* ---------- refunds ----------
   Paystack: full refund through the API (lands on the customer's card in a few working days).
   M-Pesa: Daraja Transaction Reversal — needs an API initiator from the M-Pesa org portal (MPESA_INITIATOR_NAME +
   MPESA_SECURITY_CREDENTIAL). Without those, the refund is done by hand in the portal and recorded in the admin panel.
   Simulator: refunds instantly. */
const MPESA_REVERSAL = () => MPESA() && !!(env("MPESA_INITIATOR_NAME") && env("MPESA_SECURITY_CREDENTIAL"));
function refundMode(order) {
  if (order.provider === "simulator") return "auto";
  if (order.provider === "paystack") return PAYSTACK() ? "auto" : "manual";
  if (order.provider === "mpesa") return MPESA_REVERSAL() && order.receipt ? "auto" : "manual";
  if (order.provider === "airtel") return AIRTEL() && order.receipt ? "auto" : "manual";
  return "manual";
}
async function refund(order, resultUrl) {
  if (order.provider === "simulator") return { state: "done", ref: "TESTRF" + order.ref };
  if (order.provider === "paystack") {
    const r = await fetch(PS() + "/refund", { method: "POST", headers: { Authorization: "Bearer " + env("PAYSTACK_SECRET_KEY"), "Content-Type": "application/json" }, body: JSON.stringify({ transaction: order.provider_ref, merchant_note: "Century Cinemax refund " + order.ref }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.status) throw new HttpError(502, "Paystack: " + (j.message || "refund failed"));
    const st = j.data && j.data.status;
    return { state: st === "processed" ? "done" : "pending", ref: String((j.data && j.data.id) || "") };
  }
  if (order.provider === "mpesa") {
    const sc = env("MPESA_SHORTCODE");
    const r = await fetch(darajaBase() + "/mpesa/reversal/v1/request", { method: "POST", headers: { Authorization: "Bearer " + (await darajaToken()), "Content-Type": "application/json" },
      body: JSON.stringify({ Initiator: env("MPESA_INITIATOR_NAME"), SecurityCredential: env("MPESA_SECURITY_CREDENTIAL"), CommandID: "TransactionReversal", TransactionID: order.receipt, Amount: order.amount,
        ReceiverParty: sc, RecieverIdentifierType: "11", ResultURL: resultUrl, QueueTimeOutURL: resultUrl, Remarks: "Ticket refund " + order.ref, Occasion: "Refund" }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || String(j.ResponseCode) !== "0") throw new HttpError(502, "M-Pesa: " + (j.errorMessage || j.ResponseDescription || "reversal not accepted"));
    return { state: "pending", ref: j.ConversationID || j.OriginatorConversationID || "" };
  }
  if (order.provider === "airtel") {
    const r = await fetch(airtelBase() + "/standard/v1/payments/refund", { method: "POST", headers: await airtelHeaders(), body: JSON.stringify({ transaction: { airtel_money_id: order.receipt } }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !(j.status && j.status.success)) throw new HttpError(502, "Airtel: " + ((j.status && j.status.message) || "refund failed"));
    const st = j.data && j.data.transaction && j.data.transaction.status;
    return { state: st === "TS" || !st ? "done" : "pending", ref: (j.data && j.data.transaction && (j.data.transaction.airtel_money_id || j.data.transaction.id)) || "" };
  }
  throw new HttpError(400, "No automatic refunds for this payment method");
}
function parseReversalResult(body) {
  const r = body && body.Result; if (!r) return null;
  return { ok: String(r.ResultCode) === "0", reason: r.ResultDesc, ref: r.TransactionID || r.ConversationID };
}

module.exports = { AIRTEL, airtelPush, airtelQuery, refund, refundMode, parseReversalResult, MPESA_REVERSAL, providerFor, methods, msisdn, stkPush, stkQuery, parseStkCallback, paystackInit, paystackVerify, paystackSigOk, MPESA, PAYSTACK };
