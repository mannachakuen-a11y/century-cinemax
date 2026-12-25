# Century Cinemax — notes for Claude Code

Redesign concept of centurycinemax.co.ke (Nairobi) with a working backend. User = designer; keep their design language exactly.

## Run
- `npm start` (build + serve :8080), `npm test`, `npm run mock` (fake Daraja/Paystack). Node ≥ 22.5, zero dependencies — keep it that way unless asked.
- `node build.js --inline` makes `public/index.inline.html`, a single-file offline preview (no backend; falls back to demo logic).

## Frontend (src/index.template.html)
- Single file; placeholders `__LOGO__ __POSTERS__ __FILMS__ __CINEMAS__` filled by build.js (images as /img files, or inline).
- DATA block (`/* ===== DATA` … `const PRICE=`) is the single source of truth for films/cinemas/live times/prices; build.js evaluates it into `server/catalog.json`.
- Backend client block: `API` (null when opened as file), `api()`, `loadSchedule` → `SCHED`, `showsFor` reads it; `openBooking(fmt,tm,scr,sid)` loads `/api/showtimes/:sid/seats`; `#bNext` creates a hold; `payLive()` → `/api/checkout` then `pollOrder`; Paystack returns to `/#order=ID` (handled in `bootBackend`). `bookings()` returns server orders (`BKS`) mapped to the old ledger shape. `prof()/saveProf()/reminders()` sync to `/api/me` when signed in (`ME`).
- Design rules: matte black (#000), Archivo condensed caps, Palace-style menus/dropdowns (`#dd`), Instagram-style bottom bar (mobile), Explore = Coming Soon/Now Playing deck, 3D (three.js) + 2D seat maps (IMAX Cinema 5 = 235 seats, real layout).

## Backend (server/)
- SQLite tables: users, login_codes, sessions, holds, seat_locks (PK showtime+seat — the double-booking guard), orders, tickets, outbox, interest.
- Showtime id = `cin~film~FMT~YYYY-MM-DD~HHMM`, validated by regenerating the schedule (`catalog.parseSid`).
- Prices always computed server-side. Seeded box-office sales are deterministic (`SEED_SALES=0` disables).
- Ticket code `CCX-<ref>-<seat>-<hmac5>`; scanner validates signature + DB, admits atomically.
- M-Pesa callback URL carries an HMAC (`cbSig`) so forged callbacks are rejected; Paystack webhook checks x-paystack-signature; return URL re-verifies with Paystack.
- Payment modes: per-method live if keys exist, else simulator (UI shows "Test mode").

## Admin & email
- `/admin` (ADMIN_PIN): films/posters, lineups, fixed showtimes, prices, orders & refunds, activity log. Overlay stored in `settings` table key `catalog`, applied via `catalog.applyAdmin`; site reads `/api/catalog`.
- Refunds: `booking.refundOrder` (Paystack API, M-Pesa reversal if initiator creds set, else recorded by hand); `needs_refund` auto-refunds where possible.
- Emails (server/mail.js) embed logo, film banner (`assets/email/<film>.jpg`, 1120×500, generated from posters) and QR codes as inline `cid:` attachments, so they render without the site being reachable.

- Scanner gate: `/api/staff/scan` takes `gate` (cinema id) → `wrongcinema`; `force` admits anyway (still once).
- Airtel: `payments.airtelPush/airtelQuery`, callback only triggers a status re-check.

## Not done yet
- Real Century showtime/box-office feed. Airtel refund endpoint should be confirmed against Airtel's docs for the merchant account.
