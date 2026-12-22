# MIS OTP Service (Render)

Tiny relay that sends and checks login OTPs via Twilio Verify.
The MIS GATE Academy site calls this service; the Auth Token lives only in
Render environment variables — never in code, never in the site.

## Before deploying: rotate the exposed token

The old Auth Token was pasted in chat, so do not use it.
Twilio Console → Admin → Account management → API keys & tokens →
Request a secondary token → Promote to Primary.
Use the NEW token below.

## Deploy on Render

1. Push this folder to a GitHub repo (or use Render's manual deploy).
2. Render Dashboard → New → Web Service → connect the repo.
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: Free
3. In the service's **Environment** tab, add:
   - `TWILIO_ACCOUNT_SID` = your Account SID (starts with AC)
   - `TWILIO_AUTH_TOKEN` = the NEW rotated Auth Token
   - `TWILIO_VERIFY_SERVICE_SID` = your Verify Service SID (starts with VA)
   - `ALLOWED_PHONES` = your mobile in +91 format, e.g. `+919876543210`
     (only these numbers can receive OTPs — keep this while on trial)
4. Deploy. Open `https://<your-service>.onrender.com/health` —
   it should show `{"ok":true,"configured":true,"allowedPhones":1}`.
5. Send that Render URL back in chat. The MIS site will be wired to it:
   enter number → OTP by SMS → enter code → logged in.

Note: Render free services sleep after inactivity, so the first OTP after a
while can take ~30-60 seconds to wake up. That is normal on the free plan.

## API

- `GET /health` → `{ ok, configured }`
- `POST /send-otp` `{ "phone": "9876543210" }` → `{ ok: true }`
- `POST /verify-otp` `{ "phone": "9876543210", "code": "123456" }`
  → `{ ok: true, approved: true|false }`

The OTP itself is never returned by this service.

## Payments (Razorpay)

Same service also creates Razorpay orders and verifies payment signatures.
Add two more Render environment variables:

- `RAZORPAY_KEY_ID` = Key ID from Razorpay Dashboard (rzp_test_... first)
- `RAZORPAY_KEY_SECRET` = Key Secret (Render only, never in chat or code)

Endpoints:

- `POST /create-order` `{ "amountPaise": 4088200, "receipt": "order_1" }`
  → `{ ok, orderId, amount, currency, keyId }`
- `POST /verify-payment`
  `{ "razorpay_order_id": "...", "razorpay_payment_id": "...", "razorpay_signature": "..." }`
  → `{ ok, verified: true|false }`

`/health` also reports `paymentsConfigured`.
Customers see the business/brand name set in Razorpay (use "MIS GATE Academy"),
never your bank account details; settlements land in your linked bank account.
