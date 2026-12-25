// Fake Daraja + Paystack for local testing of the live payment code paths.
// node tests/mock-providers.js   (listens on :9099). Then start the app with:
//   MPESA_BASE_URL=http://localhost:9099 MPESA_CONSUMER_KEY=x MPESA_CONSUMER_SECRET=x MPESA_SHORTCODE=174379 MPESA_PASSKEY=x \
//   PAYSTACK_BASE_URL=http://localhost:9099 PAYSTACK_SECRET_KEY=sk_test_x node server/index.js
"use strict";
const http = require("node:http");
const tx = new Map(), airtel = new Map();
http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
  const json = (o, st = 200) => { res.writeHead(st, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/oauth/v1/generate") return json({ access_token: "tok", expires_in: "3599" });
  if (u.pathname === "/mpesa/stkpush/v1/processrequest") {
    const id = "ws_CO_" + Date.now(); console.log("STK push", body.PhoneNumber, "KES", body.Amount, "->", body.CallBackURL);
    setTimeout(() => fetch(body.CallBackURL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Body: { stkCallback: { MerchantRequestID: "m1", CheckoutRequestID: id, ResultCode: 0, ResultDesc: "The service request is processed successfully.", CallbackMetadata: { Item: [{ Name: "Amount", Value: body.Amount }, { Name: "MpesaReceiptNumber", Value: "TLK" + Math.random().toString(36).slice(2, 9).toUpperCase() }, { Name: "PhoneNumber", Value: Number(body.PhoneNumber) }] } } } }) }).then((r) => console.log("callback ->", r.status)), 1500);
    return json({ MerchantRequestID: "m1", CheckoutRequestID: id, ResponseCode: "0", ResponseDescription: "Success", CustomerMessage: "Success" });
  }
  if (u.pathname === "/mpesa/stkpushquery/v1/query") return json({ ResultCode: "0", ResultDesc: "ok" });
  if (u.pathname === "/transaction/initialize") { tx.set(body.reference, body); console.log("Paystack init", body.reference, body.amount, body.currency); return json({ status: true, data: { reference: body.reference, authorization_url: body.callback_url + "?reference=" + encodeURIComponent(body.reference) } }); }
  if (u.pathname === "/auth/oauth2/token") return json({ access_token: "airtel-tok", expires_in: "3600", token_type: "bearer" });
  if (u.pathname === "/merchant/v2/payments/") { console.log("Airtel push", body.transaction.id, body.transaction.amount, body.subscriber.msisdn); airtel.set(body.transaction.id, body); return json({ data: { transaction: { id: body.transaction.id, status: "Success." } }, status: { code: "200", success: true, message: "SUCCESS" } }); }
  if (u.pathname.startsWith("/standard/v1/payments/") && req.method === "GET") { const id = decodeURIComponent(u.pathname.split("/").pop()); const t = airtel.get(id); return json({ data: { transaction: t ? { id, status: t.subscriber.msisdn.endsWith("000") ? "TF" : "TS", airtel_money_id: "AM" + id.slice(-6), message: "done" } : { id, status: "TF", message: "unknown" } }, status: { success: true } }); }
  if (u.pathname === "/standard/v1/payments/refund") { console.log("Airtel refund", body.transaction.airtel_money_id); return json({ data: { transaction: { airtel_money_id: body.transaction.airtel_money_id, status: "TS" } }, status: { code: "200", success: true, message: "SUCCESS" } }); }
  if (u.pathname === "/refund") { console.log("Paystack refund", body.transaction); return json({ status: true, data: { id: 9001, status: "processed" } }); }
  if (u.pathname === "/mpesa/reversal/v1/request") {
    console.log("M-Pesa reversal", body.TransactionID, body.Amount);
    setTimeout(() => fetch(body.ResultURL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ Result: { ResultCode: 0, ResultDesc: "Reversal accepted", TransactionID: "RV" + body.TransactionID } }) }).catch(() => {}), 500);
    return json({ ResponseCode: "0", ConversationID: "AG_mock_1", ResponseDescription: "Accept the service request successfully." });
  }
  if (u.pathname.startsWith("/transaction/verify/")) { const ref = decodeURIComponent(u.pathname.split("/").pop()), t = tx.get(ref); return json({ status: true, data: t ? { status: "success", amount: t.amount, currency: t.currency, reference: ref } : { status: "failed" } }); }
  json({ status: false, message: "not mocked" }, 404);
}).listen(9099, () => console.log("mock providers on :9099"));
