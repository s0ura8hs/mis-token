# MIS GATE Academy Backend (Render)

Backend for the MIS GATE Academy site (frontend on Netlify, separate repo).
Handles OTP login, users, orders, enrollments, classroom progress and
Razorpay payments. All secrets live only in Render environment variables —
never in code, never in the frontend.

## Deploy on Render

Already deployed as `mis-token` (https://mis-token.onrender.com) from the
GitHub repo `s0ura8hs/mis-token`. Pushing to that repo redeploys it.
Build command `npm install`, start command `npm start`, free plan.
Free services sleep after inactivity; the first request can take
~30–60 seconds. The frontend warms it up on page load.

## Environment variables (Render → Environment tab)

| Variable | Purpose |
|---|---|
| `TWILIO_ACCOUNT_SID` | Twilio Account SID (starts with AC) |
| `TWILIO_AUTH_TOKEN` | Twilio Auth Token (secret) |
| `TWILIO_VERIFY_SERVICE_SID` | Verify Service SID (starts with VA) |
| `ALLOWED_PHONES` | Comma-separated mobiles allowed to receive OTPs, e.g. `+919876543210` (bare 10-digit also works). Keep set while on Twilio trial. |
| `RAZORPAY_KEY_ID` | Razorpay Key ID (`rzp_test_...` first, then live) |
| `RAZORPAY_KEY_SECRET` | Razorpay Key Secret (secret) |
| `DATABASE_URL` | Postgres connection string (see storage warning below) |
| `RESEND_API_KEY` | Resend API key for email OTP (preferred provider) |
| `BREVO_API_KEY` | Brevo API key for email OTP (used if no Resend key) |
| `EMAIL_FROM` | Sender, e.g. `MIS GATE Academy <onboarding@resend.dev>` (default) |
| `OTP_PEPPER` | Optional stable secret used to hash email OTP codes at rest |
| `TEST_LOGIN_EMAIL` + `TEST_LOGIN_OTP` | Reviewer test login — see below, remove after review |

Do NOT set `ALLOW_TEST_OTP` on Render. It exists only for local testing
(accepts code `123456` without sending SMS/email) and would let anyone log in.

## Email OTP setup

Login offers Mobile (SMS) and Email tabs. Email OTP needs one provider key
in Render env (never in code or chat):

- **Resend** (preferred): free tier 100 emails/day. Set `RESEND_API_KEY`.
  With the default sender `onboarding@resend.dev`, mail is delivered **only
  to the Resend account's own email address** until you verify your own
  domain in Resend and set `EMAIL_FROM` to an address on that domain.
- **Brevo**: free tier 300 emails/day. Set `BREVO_API_KEY` and `EMAIL_FROM`
  to a verified sender. Brevo may require account approval before sending.

Codes are 6 digits, valid 10 minutes, max 5 attempts, stored only as a
peppered hash. Account matching rule: **email first, then phone** — logging
in by email and later by mobile (or vice versa) with matching details uses
the same account, no duplicates.

## Reviewer test login (payment-gateway review)

Payment gateways (e.g. Razorpay activation) ask for a website link and a
test email + test password because payment requires login. For that review
only, set BOTH on Render:

- `TEST_LOGIN_EMAIL` = the test email you share with the reviewer
- `TEST_LOGIN_OTP` = a 6-digit code you share as the "test password"

Then that email receives no mail; entering that code on the Email tab logs
the reviewer into a normal account that can reach checkout. Share them in
the gateway form as test email / test password. **Remove both env vars
immediately after activation** — while set, anyone who knows them can log
in as that account. `/health` never reveals whether test login is enabled.

## Storage — read this (database / memory)

All collections — users, sessions, orders, enrollments, progress,
pendingSignups, emailOtps — are persisted through one storage layer.

- With `DATABASE_URL` set: Postgres (auto-created `kv` table, JSONB blobs).
  Accounts, orders, enrollments and progress survive Render restarts and
  redeploys. `/health` then reports `db: "postgres"`, `dbConnected: true`
  and `lastWriteAt` (time of the last successful write).
- Without it: a local `data.json` file. **Render's free disk is ephemeral** —
  users, orders, enrollments and progress in `data.json` are **wiped on
  every restart or redeploy**, so the site "forgets" everyone. Fine for a
  quick test, not for keeping accounts. `/health` shows `db: "file"`.
- If `DATABASE_URL` is set but Postgres is unreachable at boot, the service
  still starts on the file fallback (login keeps working) and `/health`
  shows `db: "file"`, `dbConnected: false` — fix the connection string and
  redeploy; do not ignore that state.

### Neon free Postgres setup (one-time, ~5 minutes)

1. Go to **neon.tech** and sign up (GitHub/Google login works, no card).
2. **Create project** — name it e.g. `mis-gate-academy`, region closest to
   your Render region, Postgres version default.
3. On the project dashboard, open **Connection Details** (or "Connect").
   Choose the **pooled** connection string if offered (host contains
   `-pooler`), database `neondb`, role `neondb_owner`. Copy the full
   string — it looks like
   `postgresql://neondb_owner:****@ep-xxxx-pooler.<region>.aws.neon.tech/neondb?sslmode=require`.
   Treat it as a secret: never paste it in chat or code.
4. Render → `mis-token` service → **Environment** → add
   `DATABASE_URL` = that connection string (no quotes, no spaces).
5. **Save** — Render redeploys automatically. The `kv` table is created on
   first boot; no SQL to run by hand.
6. Verify: open https://mis-token.onrender.com/health — it must show
   `"db":"postgres"` and `"dbConnected":true`. Then sign up on the site,
   restart/redeploy the Render service once, and log in again — the account
   and My Courses must still be there.
7. Until step 6 passes, accounts/orders reset on every Render restart
   (current file mode). Existing file-mode accounts do **not** migrate
   automatically — set Neon up before real users sign up.

Note on OTP audience: `ALLOWED_PHONES` currently restricts SMS OTP to the
owner's number only (protects the Twilio trial quota). For other users to
log in by mobile, remove/extend `ALLOWED_PHONES` **and** upgrade Twilio off
the trial (trial only sends to verified numbers). Email OTP has no such
allow-list but needs the Resend/Brevo sender setup above.

## API

Public / legacy (kept working):
- `GET /health` → `{ ok, configured, allowedPhones, paymentsConfigured, emailConfigured, db, dbConnected, lastWriteAt }`
- `POST /send-otp` `{phone}` · `POST /verify-otp` `{phone, code}`
- `POST /create-order` `{amountPaise}` · `POST /verify-payment` `{...signature}`

Auth:
- `POST /auth/request-otp` `{phone}`
- `POST /auth/verify-otp` `{phone, code}` → `{token, user}` or
  `{needsSignup: true, signupToken}` for a new number
- `POST /auth/request-email-otp` `{email}` · `POST /auth/verify-email-otp`
  `{email, code}` → `{token, user}` or `{needsSignup: true, signupToken}`
- `POST /auth/complete-signup` `{signupToken, name, email}` (from SMS) or
  `{signupToken, name, mobile?}` (from email) → `{token, user}`
- `GET /auth/me` · `POST /auth/logout` (Bearer token)

Logged-in (`Authorization: Bearer <token>`):
- `POST /orders` `{items: [courseIds], voucher}` — amount computed
  server-side from the course price table; returns Razorpay order details
  when Razorpay keys are configured
- `POST /orders/:id/confirm` — verifies Razorpay signature (or completes
  the order directly when Razorpay is not configured), creates enrollments
- `GET /orders` · `GET /enrollments`
- `GET /progress?courseId=` · `POST /progress` `{courseId, kind, key, value}`
- `GET /doubts` · `POST /doubts` `{courseId, subject, question, image}` —
  Doubt Solving, real course enrollment required (Test Series pack alone
  does not unlock it). `image` is an optional JPEG/PNG/WebP data URL
  (max ~1 MB). Doubts persist in the `doubts` collection. The mentor reply
  (faculty name, Jitsi meeting link, next 7:00 PM IST call slot) is
  generated on first read after `DOUBT_REPLY_DELAY_MS` (default 90000 =
  90 seconds) and then stored. Limit: 10 doubts per student per 24 hours.
- `DELETE /doubts/:id` — deletes the logged-in student's own doubt
  (auth + ownership only, no course check). Another student's doubt or a
  missing id returns 404. Returns `{ok:true}`.

CORS currently allows all origins so the Netlify frontend can call it.
Tighten `Access-Control-Allow-Origin` in `server.js` to the Netlify domain
once it is known. OTPs, tokens and phone numbers are never logged.

Customers see the business/brand name set in Razorpay (use
"MIS GATE Academy"), never bank account details; settlements land in the
linked bank account.

## OTP troubleshooting (SMS)

The site shows only a plain error, but Render logs print
`Twilio send failed <status> <code>` and the API response carries
`debug: {status, code}` (visible in the browser console). Fixes by status:

| Status / code | Meaning | Fix |
|---|---|---|
| **401 / 20003** | Twilio rejected the Account SID + Auth Token pair (authentication error). Code path is fine; the credentials in Render env are wrong or mismatched. | Re-copy **Account SID** and **Auth Token** from the Twilio Console dashboard (same account that owns the Verify Service), paste into Render env `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` with **no quotes and no spaces**, save and redeploy. If the token was rotated, the old one stops working — always use the current primary token. |
| 403 | Number not verified on the trial account, or India geo permission disabled. | Verify the number in Twilio Console (Phone Numbers → Verified Caller IDs) and enable India in Verify → Settings → Geo Permissions. |
| 403 / `not_allowed` (our debug code) | Number entered is not in `ALLOWED_PHONES`. | Set `ALLOWED_PHONES` in Render env to the exact mobile number used on the site (10-digit, 91… or +91… all work), save and redeploy. |
| 404 | Verify Service SID wrong / belongs to another account. | Re-copy `TWILIO_VERIFY_SERVICE_SID` (starts with `VA`) from Verify → Services in the same Twilio account. |
| 429 | Too many OTP requests. | Wait 10 minutes; limits are 5 sends / 10 verify attempts per number per 10 minutes. |
| 503 | Twilio env vars missing on Render. | Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_VERIFY_SERVICE_SID` and redeploy; `/health` should show `configured:true`. |
