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

Do NOT set `ALLOW_TEST_OTP` on Render. It exists only for local testing
(accepts code `123456` without sending SMS) and would let anyone log in.

## Storage — read this

- With `DATABASE_URL` set: Postgres (auto-created `kv` table, JSONB blobs).
  Free option: create a Neon project (neon.tech) and paste its connection
  string as `DATABASE_URL`.
- Without it: a local `data.json` file. **Render's free disk is ephemeral** —
  users, orders and enrollments in `data.json` are wiped on every restart
  or redeploy. Fine for a quick test, not for keeping accounts.

## API

Public / legacy (kept working):
- `GET /health` → `{ ok, configured, allowedPhones, paymentsConfigured, db }`
- `POST /send-otp` `{phone}` · `POST /verify-otp` `{phone, code}`
- `POST /create-order` `{amountPaise}` · `POST /verify-payment` `{...signature}`

Auth:
- `POST /auth/request-otp` `{phone}`
- `POST /auth/verify-otp` `{phone, code}` → `{token, user}` or
  `{needsSignup: true, signupToken}` for a new number
- `POST /auth/complete-signup` `{signupToken, name, email}` → `{token, user}`
- `GET /auth/me` · `POST /auth/logout` (Bearer token)

Logged-in (`Authorization: Bearer <token>`):
- `POST /orders` `{items: [courseIds], voucher}` — amount computed
  server-side from the course price table; returns Razorpay order details
  when Razorpay keys are configured
- `POST /orders/:id/confirm` — verifies Razorpay signature (or completes
  the order directly when Razorpay is not configured), creates enrollments
- `GET /orders` · `GET /enrollments`
- `GET /progress?courseId=` · `POST /progress` `{courseId, kind, key, value}`

CORS currently allows all origins so the Netlify frontend can call it.
Tighten `Access-Control-Allow-Origin` in `server.js` to the Netlify domain
once it is known. OTPs, tokens and phone numbers are never logged.

Customers see the business/brand name set in Razorpay (use
"MIS GATE Academy"), never bank account details; settlements land in the
linked bank account.
