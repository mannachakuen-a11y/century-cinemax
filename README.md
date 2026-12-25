# Century Cinemax — website + booking backend

Redesign of centurycinemax.co.ke with a working booking system: real seat holds, M-Pesa and card payments, emailed QR tickets, accounts, booking history and a crew gate scanner.

**No npm install.** Needs Node 22.5 or newer (uses the built-in `node:sqlite`).

```bash
cp .env.example .env      # optional — everything runs in test mode without keys
npm start                 # builds the site, then serves http://localhost:8080
npm test                  # end-to-end API test (simulator)
```

## What works

| | |
|---|---|
| Showtimes | `/api/schedule` per cinema for 10 days. Live times from Century's listings where known; otherwise a generated schedule. |
| Seats | Real availability per show. Choosing seats places a **10-minute hold** — two people can't buy the same seat. |
| Payments | **M-Pesa** STK push (Safaricom Daraja). **Card / Apple Pay / Google Pay** via Paystack's hosted checkout (card numbers never reach this server). Without keys a simulator confirms after a few seconds; numbers ending `000` are declined. |
| Tickets | One signed QR code per seat (`CCX-REF-SEAT-SIG`), emailed through Resend, and saved in History. |
| Accounts | Passwordless: email a 6-digit code. Guest bookings are attached to the account automatically. |
| Gate scanner | `/#scan` → crew PIN → camera (Chrome/Android) or typed code. Every crew phone checks the same list; a ticket admits once. |
| Help | Payment status lookup by booking reference, cancel a pending payment, membership interest list. |

## Going live

1. **M-Pesa** — create an app at developer.safaricom.co.ke, test on sandbox (shortcode 174379), then apply for go-live with Century's paybill/till. Set the `MPESA_*` variables. `BASE_URL` must be public HTTPS so Safaricom can reach `/api/payments/mpesa/callback`.
2. **Cards** — Paystack account (Kenya, KES). Set `PAYSTACK_SECRET_KEY`, and add `BASE_URL/api/payments/paystack/webhook` as the webhook URL.
3. **Email** — Resend account + verified domain. Set `RESEND_API_KEY` and `MAIL_FROM`.
4. Set `NODE_ENV=production`, a long random `APP_SECRET` and a `STAFF_PIN`.
5. Deploy anywhere that runs Node with a persistent disk for the SQLite file (Render blueprint in `render.yaml`, or the `Dockerfile`).

Live payments should run on Century Cinemax's own merchant accounts.

## Local testing of the live payment code

`npm run mock` starts fake Daraja + Paystack servers on :9099 — see the comment at the top of `tests/mock-providers.js` for the env vars.

## Layout

```
src/index.template.html   the whole frontend (design + app logic)
src/qr.js                 QR encoder shared by the site and the server
assets/                   posters, cinema photos, logo
build.js                  → public/ (site + /img) and server/catalog.json
server/index.js           HTTP server + routes
server/booking.js         schedule, holds, orders, tickets
server/payments.js        Daraja + Paystack + simulator
server/mail.js            Resend + outbox (/dev/outbox in development)
server/db.js              SQLite schema
tests/                    API test + mock payment providers
```


## Admin panel — `/admin`

Sign in with `ADMIN_PIN` (dev default `admin2026`). Everything saves to the database and goes live on the site immediately.

- **Orders & refunds** — revenue, search by ref / email / phone / M-Pesa code, and a *Needs attention* queue.
  Refunding cancels the tickets (the gate scanner rejects them), frees the seats and emails the customer.
  - Card / Apple Pay / Google Pay: refunded through Paystack's API.
  - M-Pesa: refunded through Daraja *Transaction Reversal* when `MPESA_INITIATOR_NAME` + `MPESA_SECURITY_CREDENTIAL` are set;
    otherwise reverse it in the M-Pesa org portal and record the reference in the panel.
  - Orders where money arrived but the seats were lost (hold expired, amount mismatch) refund automatically
    where the provider allows it (`AUTO_REFUND=0` turns that off).
- **Films** — add a film (poster upload, rating, runtime, trailer, synopsis, release date), edit built-in films, hide or delete.
  A future release date puts a film in Coming Soon.
- **Cinemas** — what each cinema is showing, and in which formats.
- **Showtimes** — fixed times per cinema / film / format over date ranges and weekdays. Outside those ranges the schedule is generated.
- **Prices** — standard, 3D/Atmos add-on, recliner add-on, IMAX.
- **Activity** — every admin change and refund.

Uploaded images are stored next to the database (`data/uploads`), so on Render they live on the same persistent disk.

## Airtel Money

Set `AIRTEL_CLIENT_ID` / `AIRTEL_CLIENT_SECRET` (and `AIRTEL_ENV=production` once Airtel approves KYC). Customers get a
USSD prompt for their Airtel Money PIN. Airtel's callback isn't signed, so the server always re-checks the payment with
Airtel's status API before issuing tickets. Refunds go through Airtel's refund API (check the endpoint against your
Airtel contract's docs before going live); if it fails, the order stays in *Needs refund* for a manual refund.

## Gate scanner

Each crew phone picks the cinema it's at ("This gate is at …"). Tickets for another cinema, or another day, show a warning
with an **Admit anyway** button. Every ticket still admits only once.

## Email banners

Built-in films use `assets/email/<film>.jpg`. Films added (or re-imaged) in the admin panel get a banner generated in the
browser from their wide image or poster, saved to `data/uploads`.
