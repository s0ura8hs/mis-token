// MIS GATE Academy backend — OTP relay + app API for Render.
// Secrets come ONLY from environment variables set in the Render dashboard.
// Nothing secret is in this file, and OTPs are never returned to callers
// or logged. Phone numbers and tokens are never logged either.

const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const PORT = process.env.PORT || 3000;
const ACCOUNT_SID = (process.env.TWILIO_ACCOUNT_SID || "").trim();
const AUTH_TOKEN = (process.env.TWILIO_AUTH_TOKEN || "").trim();
const SERVICE_SID = (process.env.TWILIO_VERIFY_SERVICE_SID || "").trim();
// Numbers allowed to receive OTPs, comma-separated. Each entry is run
// through normalizePhone below, so +919876543210, 919876543210 and the bare
// 9876543210 all work — a format mismatch here would silently block every OTP.
// Keep this set while testing on a trial account so nobody else can burn quota.
const ALLOWED_PHONES_RAW = (process.env.ALLOWED_PHONES || "")
  .split(",")
  .map((s) => s.trim().replace(/^["']|["']$/g, ""))
  .filter(Boolean);

const configured = Boolean(ACCOUNT_SID && AUTH_TOKEN && SERVICE_SID);

// Razorpay: Key ID is public (the site checkout uses it), Key Secret stays
// only in Render environment variables, exactly like the Twilio token.
const RAZORPAY_KEY_ID = (process.env.RAZORPAY_KEY_ID || "").trim();
const RAZORPAY_KEY_SECRET = (process.env.RAZORPAY_KEY_SECRET || "").trim();
const paymentsConfigured = Boolean(RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET);

// Email OTP provider: Resend preferred, Brevo fallback. Keys only in env.
// EMAIL_FROM must be a verified sender/domain for real delivery (the
// onboarding@resend.dev default only delivers to the Resend account owner).
const RESEND_API_KEY = (process.env.RESEND_API_KEY || "").trim();
const BREVO_API_KEY = (process.env.BREVO_API_KEY || "").trim();
const EMAIL_FROM = (process.env.EMAIL_FROM || "").trim() ||
  "MIS GATE Academy <onboarding@resend.dev>";
const emailConfigured = Boolean(RESEND_API_KEY || BREVO_API_KEY);
// Pepper for hashing email OTP codes at rest. Set OTP_PEPPER in env for a
// stable value; falls back to other server secrets, then a local default.
// Reviewer test login (e.g. payment-gateway website review): when BOTH are
// set, that one email gets no mail and only that OTP is accepted. Set on
// Render only during review, then REMOVE both. Health never reveals this.
const TEST_LOGIN_EMAIL = (process.env.TEST_LOGIN_EMAIL || "").trim().toLowerCase();
const TEST_LOGIN_OTP = (process.env.TEST_LOGIN_OTP || "").trim();
const testLoginEnabled = Boolean(TEST_LOGIN_EMAIL && TEST_LOGIN_OTP);
const OTP_PEPPER = (process.env.OTP_PEPPER || "").trim() ||
  AUTH_TOKEN || RAZORPAY_KEY_SECRET || "mis-local-pepper";

// LOCAL TESTING ONLY. When ALLOW_TEST_OTP=1, /auth/request-otp sends no SMS
// and code 123456 is accepted. NEVER set this in production (Render).
const ALLOW_TEST_OTP = process.env.ALLOW_TEST_OTP === "1";

// Doubt Solving: mentor reply (call link + slot) appears this long after a
// doubt is raised. Default 90 seconds; env override exists for local tests.
const DOUBT_REPLY_DELAY_MS = Math.max(0,
  Number(process.env.DOUBT_REPLY_DELAY_MS) || 90000);

// ---------------------------------------------------------------- courses
// Server-side price table — the amount charged is always computed here,
// never trusted from the browser. fee + gst, in rupees.
const COURSES = {
  "gate28-in":   { name: "GATE Live Online 2028 (Instrumentation)", fee: 40760, gst: 7337 },
  "gate28-ce":   { name: "GATE Live Online 2028 (Civil)",           fee: 40760, gst: 7337 },
  "gate28-ee":   { name: "GATE Live Online 2028 (Electrical)",      fee: 34646, gst: 6236 },
  "gate28-ec":   { name: "GATE Live Online 2028 (E&C)",             fee: 34646, gst: 6236 },
  "gate28-dsai": { name: "GATE Live Online 2028 (DS&AI)",           fee: 34646, gst: 6236 },
  "gate28-csit": { name: "GATE Live Online 2028 (CS&IT)",           fee: 34646, gst: 6236 },
  "gate28-me":   { name: "GATE Live Online 2028 (Mechanical)",      fee: 34646, gst: 6236 },
  "gate27-in":   { name: "GATE Live Online 2027 (Instrumentation)", fee: 34000, gst: 6120 },
  "gate27-ce":   { name: "GATE Live Online 2027 (Civil)",           fee: 34000, gst: 6120 },
  "gate27-ee":   { name: "GATE Live Online 2027 (Electrical)",      fee: 34000, gst: 6120 },
  "gate27-ec":   { name: "GATE Live Online 2027 (E&C)",             fee: 34000, gst: 6120 },
  "gate27-dsai": { name: "GATE Live Online 2027 (DS & AI)",         fee: 34000, gst: 6120 },
  "gate27-csit": { name: "GATE Live Online 2027 (CS & IT)",         fee: 34000, gst: 6120 },
  "gate27-me":   { name: "GATE Live Online 2027 (Mechanical)",      fee: 38093, gst: 6857 },
  // TEST-PAYMENT (temporary, remove after live-payment verification):
  // hidden ₹1 course, total exactly 100 paise, no GST. Removal touch
  // points: this entry, the 409 exemption and voucher exclusion in
  // POST /orders, plus the frontend TEST_COURSE block in app.js.
  "test-payment": { name: "MIS GATE Academy — Payment Test (₹1)", fee: 1, gst: 0 },
  // Hidden free variant of CS&IT 2028 (owner link only, never listed or
  // sold): distinct id/name so it never collides with the paid course's
  // already-enrolled check. Enrolled only via POST /free-enroll.
  "gate28-csit-free": { name: "GATE Live Online 2028 (CS & IT)", fee: 0, gst: 0 },
  // Standalone Test Series packs: one per branch, ₹5,000 total payable
  // INCLUDING GST (fee 4237 + gst 763 = 5000; nothing added on top).
  // Free with any course of the same branch; GATE30 never discounts these.
  "test-series-cs":   { name: "GATE Test Series — CS&IT",           fee: 4237, gst: 763, type: "test-series", branch: "CS" },
  "test-series-dsai": { name: "GATE Test Series — DS&AI",           fee: 4237, gst: 763, type: "test-series", branch: "DSAI" },
  "test-series-ec":   { name: "GATE Test Series — E&C",             fee: 4237, gst: 763, type: "test-series", branch: "EC" },
  "test-series-ee":   { name: "GATE Test Series — Electrical",      fee: 4237, gst: 763, type: "test-series", branch: "EE" },
  "test-series-me":   { name: "GATE Test Series — Mechanical",      fee: 4237, gst: 763, type: "test-series", branch: "ME" },
  "test-series-ce":   { name: "GATE Test Series — Civil",           fee: 4237, gst: 763, type: "test-series", branch: "CE" },
  "test-series-in":   { name: "GATE Test Series — Instrumentation", fee: 4237, gst: 763, type: "test-series", branch: "IN" },
};
// Branch of each course, so a Test Series pack is never sold to a student
// who already gets that branch's test series free with their course.
const COURSE_BRANCH = {
  "gate28-in": "IN", "gate28-ce": "CE", "gate28-ee": "EE", "gate28-ec": "EC",
  "gate28-dsai": "DSAI", "gate28-csit": "CS", "gate28-me": "ME",
  "gate27-in": "IN", "gate27-ce": "CE", "gate27-ee": "EE", "gate27-ec": "EC",
  "gate27-dsai": "DSAI", "gate27-csit": "CS", "gate27-me": "ME",
  "gate28-csit-free": "CS",
};

// Hidden free-enrollment link (owner only, never linked on the site).
// Only the SHA-256 hash of the link token lives here — the token itself
// exists solely in the private link. To revoke/rotate, replace this hash
// with the hash of a new token.
const FREE_ENROLL_COURSE_ID = "gate28-csit-free";
const FREE_ENROLL_TOKEN_HASH =
  "9276e411397bf609b929943b95a007f7735c5d8a1daaafdc0a5917bed4fe8399";

// ---------------------------------------------------------------- storage
// DATABASE_URL set  -> Postgres (Neon free tier works), JSONB blobs.
// Not set           -> data.json next to this file. WARNING: Render's free
// disk is ephemeral, so data.json is wiped on restart/redeploy. Set
// DATABASE_URL for anything you want to keep.
const COLLECTIONS = ["users", "sessions", "orders", "enrollments", "progress", "pendingSignups", "emailOtps", "doubts"];
const store = {};
for (const c of COLLECTIONS) store[c] = new Map();
let dbMode = "file";
let pgPool = null;
let dbConnected = false;   // true only when Postgres init succeeded
let lastWriteAt = null;    // ISO time of last successful persisted write
const DATA_FILE = path.join(__dirname, "data.json");

function fileSave() {
  const out = {};
  for (const c of COLLECTIONS) out[c] = Object.fromEntries(store[c]);
  const tmp = DATA_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(out));
  fs.renameSync(tmp, DATA_FILE);
}
function fileLoad() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    for (const c of COLLECTIONS)
      for (const [k, v] of Object.entries(raw[c] || {})) store[c].set(k, v);
  } catch { /* first run */ }
}
async function pgInit() {
  const { Pool } = require("pg"); // lazy: only needed with DATABASE_URL
  const url = (process.env.DATABASE_URL || "").trim();
  // Neon (and most hosted Postgres) require SSL. Localhost does not.
  // sslmode=disable in the string is respected; otherwise non-local
  // connections use SSL with rejectUnauthorized:false (Neon pooler certs).
  const isLocal = /localhost|127\.0\.0\.1/.test(url);
  const ssl = isLocal || /sslmode=disable/.test(url)
    ? false
    : { rejectUnauthorized: false };
  pgPool = new Pool({
    connectionString: url,
    ssl,
    max: 5,                        // Neon free tier: keep pool small
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000, // Neon cold start can be slow
  });
  pgPool.on("error", (e) => {
    // Idle-client errors must not crash the service.
    dbConnected = false;
    console.error("Postgres pool error:", e.code || e.name);
  });
  await pgPool.query(
    `CREATE TABLE IF NOT EXISTS kv (
       collection TEXT NOT NULL, id TEXT NOT NULL, data JSONB NOT NULL,
       PRIMARY KEY (collection, id))`
  );
  const { rows } = await pgPool.query("SELECT collection, id, data FROM kv");
  for (const r of rows)
    if (store[r.collection]) store[r.collection].set(r.id, r.data);
  dbConnected = true;
}
function persist(collection, id) {
  if (dbMode === "postgres" && pgPool) {
    const v = store[collection].get(id);
    const q = v === undefined
      ? pgPool.query("DELETE FROM kv WHERE collection=$1 AND id=$2", [collection, id])
      : pgPool.query(
          `INSERT INTO kv (collection, id, data) VALUES ($1,$2,$3)
           ON CONFLICT (collection, id) DO UPDATE SET data=EXCLUDED.data`,
          [collection, id, JSON.stringify(v)]
        );
    q.then(() => { dbConnected = true; lastWriteAt = new Date().toISOString(); })
     .catch((e) => {
       dbConnected = false;
       console.error("DB write failed:", e.code || e.name);
     });
  } else {
    try {
      fileSave();
      lastWriteAt = new Date().toISOString();
    } catch (e) { console.error("File store write failed:", e.code || e.name); }
  }
}
function put(collection, id, value) { store[collection].set(id, value); persist(collection, id); }
function del(collection, id) { store[collection].delete(id); persist(collection, id); }

// ---------------------------------------------------------------- helpers
const hits = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr); return false;
}
function normalizePhone(raw) {
  if (typeof raw !== "string") return null;
  let p = raw.replace(/[\s()-]/g, "");
  if (/^[6-9]\d{9}$/.test(p)) p = "+91" + p;
  if (/^91[6-9]\d{9}$/.test(p)) p = "+" + p;
  if (!/^\+[1-9]\d{7,14}$/.test(p)) return null;
  return p;
}
const ALLOWED_PHONES = ALLOWED_PHONES_RAW.map(normalizePhone).filter(Boolean);
const uid = (p) => p + crypto.randomBytes(9).toString("hex");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

async function twilio(pathname, params) {
  const res = await fetch(
    `https://verify.twilio.com/v2/Services/${SERVICE_SID}/${pathname}`,
    {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(`${ACCOUNT_SID}:${AUTH_TOKEN}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(10000),
    }
  );
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// Returns {ok} or {error, status, debug?}. Shared by /send-otp and /auth.
async function sendOtp(phone) {
  if (rateLimited("send:" + phone, 5, 10 * 60 * 1000))
    return { status: 429, error: "Too many OTP requests. Please wait a few minutes." };
  if (ALLOW_TEST_OTP) return { ok: true };
  if (!configured)
    return { status: 503, error: "Unable to send OTP to this number right now. Please try again." };
  const { status, data } = await twilio("Verifications", { To: phone, Channel: "sms" });
  if (status >= 200 && status < 300) return { ok: true };
  console.error("Twilio send failed", status, data && data.code);
  return {
    status: 502,
    error: "Unable to send OTP to this number right now. Please try again.",
    debug: { status, code: (data && data.code) || null },
  };
}
async function checkOtp(phone, code) {
  if (rateLimited("verify:" + phone, 10, 10 * 60 * 1000)) return false;
  if (ALLOW_TEST_OTP) return code === "123456";
  if (!configured) return false;
  const { status, data } = await twilio("VerificationCheck", { To: phone, Code: code });
  return status >= 200 && status < 300 && data.status === "approved";
}
function phoneGate(body) {
  const phone = normalizePhone(body && body.phone);
  if (!phone) return { status: 400, error: "Invalid mobile number" };
  if (ALLOWED_PHONES.length && !ALLOWED_PHONES.includes(phone)) {
    console.error("OTP blocked: number not in ALLOWED_PHONES");
    return { status: 403, error: "Unable to send OTP to this number right now. Please try again.", debug: { status: 403, code: "not_allowed" } };
  }
  return { phone };
}

// ---- email OTP ----
const normalizeEmail = (raw) => {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : null;
};
const emailOtpHash = (email, code) => sha256(email + "|" + code + "|" + OTP_PEPPER);

async function sendEmail(to, subject, text) {
  // Returns true on provider accept. Never logs address, code or key.
  try {
    if (RESEND_API_KEY) {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + RESEND_API_KEY,
          "Content-Type": "application/json",
          "User-Agent": "mis-gate-academy/1.0",
        },
        body: JSON.stringify({ from: EMAIL_FROM, to: [to], subject, text }),
        signal: AbortSignal.timeout(15000),
      });
      if (r.status >= 200 && r.status < 300) return true;
      console.error("Email send failed with status", r.status);
      return false;
    }
    // Brevo: sender must be a verified sender; EMAIL_FROM may be
    // "Name <addr>" or a bare address.
    const m = /^(.*?)\s*<([^>]+)>$/.exec(EMAIL_FROM);
    const sender = m ? { name: m[1] || "MIS GATE Academy", email: m[2] }
                     : { name: "MIS GATE Academy", email: EMAIL_FROM };
    const r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": BREVO_API_KEY,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        sender, to: [{ email: to }], subject, textContent: text,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (r.status >= 200 && r.status < 300) return true;
    console.error("Email send failed with status", r.status);
    return false;
  } catch (err) {
    console.error("Email send error:", err.name || "unknown");
    return false;
  }
}

// Returns {ok} or {error, status}. Code stored only as a peppered hash.
async function sendEmailOtp(email) {
  if (rateLimited("email-send:" + email, 5, 10 * 60 * 1000))
    return { status: 429, error: "Too many OTP requests. Please wait a few minutes." };
  if (!ALLOW_TEST_OTP && !emailConfigured)
    return { status: 503, error: "Unable to send OTP to this email right now. Please try again." };
  const code = ALLOW_TEST_OTP ? "123456"
    : String(crypto.randomInt(100000, 1000000));
  const key = sha256(email);
  put("emailOtps", key, {
    hash: emailOtpHash(email, code),
    expiresAt: Date.now() + 10 * 60 * 1000,
    attempts: 0,
  });
  if (ALLOW_TEST_OTP) return { ok: true };
  const sent = await sendEmail(
    email,
    "Your MIS GATE Academy login code",
    `Your MIS GATE Academy login code is ${code}.\n\n` +
    "It is valid for 10 minutes. Do not share this code with anyone.\n\n" +
    "If you did not request this code, you can ignore this email."
  );
  if (!sent) {
    del("emailOtps", key);
    return { status: 502, error: "Unable to send OTP to this email right now. Please try again." };
  }
  return { ok: true };
}

function checkEmailOtp(email, code) {
  if (rateLimited("email-verify:" + email, 10, 10 * 60 * 1000)) return false;
  const key = sha256(email);
  const rec = store.emailOtps.get(key);
  if (!rec || rec.expiresAt < Date.now()) { if (rec) del("emailOtps", key); return false; }
  if (rec.attempts >= 5) { del("emailOtps", key); return false; }
  const expected = emailOtpHash(email, code);
  const valid = expected.length === rec.hash.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(rec.hash));
  if (valid) { del("emailOtps", key); return true; }
  rec.attempts += 1;
  if (rec.attempts >= 5) del("emailOtps", key); else put("emailOtps", key, rec);
  return false;
}

// Account matching rule: email first, then phone — one person, one account.
const findUser = ({ email, phone }) => {
  const users = [...store.users.values()];
  if (email) {
    const byEmail = users.find((u) => (u.email || "").toLowerCase() === email);
    if (byEmail) return byEmail;
  }
  if (phone) return users.find((u) => u.phone === phone) || null;
  return null;
};
function fillUserGaps(user, { name, email, phone }) {
  let changed = false;
  if (!user.name && name) { user.name = name; changed = true; }
  if (!user.email && email) { user.email = email; changed = true; }
  if (!user.phone && phone) { user.phone = phone; changed = true; }
  if (changed) put("users", user.id, user);
  return user;
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    // CORS: allow all origins for now (Netlify frontend). Tighten to the
    // Netlify domain later via a fixed Access-Control-Allow-Origin.
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}
function readBody(req, maxBytes = 100000) {
  return new Promise((resolve) => {
    let data = "";
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return; // keep draining, stop storing
      data += chunk;
      if (data.length > maxBytes) { tooLarge = true; data = ""; }
    });
    req.on("end", () => {
      if (tooLarge) return resolve({ __tooLarge: true });
      try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); }
    });
    req.on("error", () => resolve({}));
  });
}
function authUser(req) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || "");
  if (!m) return null;
  const session = store.sessions.get(sha256(m[1].trim()));
  if (!session || session.expiresAt < Date.now()) return null;
  return store.users.get(session.userId) || null;
}
function issueSession(user) {
  const token = crypto.randomBytes(32).toString("hex");
  put("sessions", sha256(token), {
    userId: user.id,
    expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
  });
  return token;
}
const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, phone: u.phone });
const userEnrollments = (userId) =>
  [...store.enrollments.values()].filter((e) => e.userId === userId);

// ------------------------------------------------------------- doubts
// Doubt Solving is a COURSE benefit: only a real course enrollment unlocks
// it. A standalone Test Series pack and the Rs.1 payment-test item do not.
const realCourseEnrollments = (userId) => userEnrollments(userId)
  .filter((e) => COURSE_BRANCH[e.courseId]);
// Mentor pool mirrors the faculty shown on the site (name + subjects), so
// the reply comes from the branch faculty member closest to the subject.
const MENTORS = {
  CS: [["Er. Rohit Sharma", "Algorithms & Data Structures"],
       ["Dr. Priya Nair", "Operating Systems & DBMS"],
       ["Er. Amit Verma", "Computer Networks & TOC"],
       ["Dr. Sneha Kulkarni", "Compiler Design & COA"],
       ["Er. Vikram Singh", "Discrete Mathematics & Digital Logic"]],
  DSAI: [["Dr. Ananya Iyer", "Machine Learning"],
         ["Er. Kunal Mehta", "Probability & Statistics"],
         ["Dr. Ritu Malhotra", "Linear Algebra & AI"],
         ["Er. Arjun Patel", "DBMS & Data Structures"]],
  EE: [["Er. Sandeep Yadav", "Electrical Machines & Power Systems"],
       ["Dr. Kavita Rao", "Control Systems & Signals"],
       ["Er. Manoj Gupta", "Network Theory & Analog Electronics"],
       ["Dr. Farhan Khan", "Electromagnetic Fields"]],
  EC: [["Er. Nikhil Joshi", "Analog Circuits"],
       ["Dr. Meera Pillai", "Communications"],
       ["Er. Rahul Chauhan", "Signals & Control Systems"],
       ["Dr. Shweta Mishra", "Digital Circuits & Microprocessors"]],
  ME: [["Er. Deepak Tyagi", "Thermodynamics & Heat Transfer"],
       ["Dr. Pooja Deshmukh", "Fluid Mechanics"],
       ["Er. Harish Chandra", "Strength of Materials & Machine Design"],
       ["Dr. Imran Sheikh", "Theory of Machines & Manufacturing"]],
  CE: [["Er. Ankit Rawat", "Structural Analysis & RCC Design"],
       ["Dr. Geeta Nambiar", "Geotechnical Engineering"],
       ["Er. Saurabh Pandey", "Transportation & Surveying"],
       ["Dr. Lakshmi Venkat", "Environmental & Fluid Mechanics"]],
  IN: [["Er. Varun Kapoor", "Sensors & Process Control"],
       ["Dr. Nandini Bose", "Control Systems"],
       ["Er. Tarun Malhotra", "Analog & Digital Electronics"],
       ["Dr. Asha Menon", "Signals & Measurements"]],
};
function pickMentor(branch, subject, seedText) {
  const pool = MENTORS[branch] || MENTORS.CS;
  const words = new Set(String(subject || "").toLowerCase()
    .split(/[^a-z]+/).filter((w) => w.length > 2));
  let best = null, bestScore = -1;
  for (const [name, subjects] of pool) {
    const score = subjects.toLowerCase().split(/[^a-z]+/)
      .filter((w) => words.has(w)).length;
    if (score > bestScore) { bestScore = score; best = { name, subjects }; }
  }
  if (bestScore <= 0) { // deterministic pick when subject matches nobody
    const n = [...String(seedText)].reduce((a, c) => a + c.charCodeAt(0), 0);
    const [name, subjects] = pool[n % pool.length];
    best = { name, subjects };
  }
  return best;
}
// Next mentor call slot: 7:00 PM IST, today if that is still at least an
// hour away, otherwise tomorrow. IST = UTC+5:30 (no DST).
function nextMentorSlot(nowMs) {
  const IST = 5.5 * 3600 * 1000;
  const istNow = new Date(nowMs + IST);
  let slotIst = Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(),
    istNow.getUTCDate(), 19, 0, 0);
  if (slotIst - (nowMs + IST) < 3600 * 1000) slotIst += 24 * 3600 * 1000;
  const slotAt = slotIst - IST;
  const d = new Date(slotIst);
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const days = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
  const sameDay = d.getUTCDate() === istNow.getUTCDate() &&
    d.getUTCMonth() === istNow.getUTCMonth();
  const slotLabel = `${sameDay ? "Today" : "Tomorrow"}, ${days[d.getUTCDay()]} ` +
    `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} at 7:00 PM IST`;
  return { slotAt, slotLabel };
}
// Mentor reply is generated once, on first read after the delay, then
// stored with the doubt so link/slot never change afterwards.
function maybeReplyDoubt(doubt) {
  if (doubt.reply) return doubt;
  const now = Date.now();
  if (now - doubt.createdAt < DOUBT_REPLY_DELAY_MS) return doubt;
  const mentor = pickMentor(doubt.branch, doubt.subject, doubt.id);
  const { slotAt, slotLabel } = nextMentorSlot(now);
  const shortId = doubt.id.replace(/^dbt_/, "").slice(0, 10);
  doubt.reply = {
    mentorName: mentor.name,
    mentorSubject: mentor.subjects,
    text: `Namaste! Your ${doubt.subject} doubt is scheduled for a live ` +
      `call with me. Please join the meeting link below at the given ` +
      `time and keep your question (and rough work, if any) ready — we ` +
      `will solve it step by step together on the call.`,
    meetingLink: `https://meet.jit.si/mis-gate-doubt-${shortId}`,
    slotAt, slotLabel, repliedAt: now,
  };
  put("doubts", doubt.id, doubt);
  return doubt;
}
const publicDoubt = (d) => ({
  id: d.id, courseId: d.courseId, courseName: d.courseName,
  branch: d.branch, subject: d.subject, question: d.question,
  image: d.image || null, createdAt: d.createdAt,
  status: d.reply ? "mentor-replied" : "question-raised",
  reply: d.reply || null,
});

async function razorpayCreateOrder(amountPaise, receipt) {
  const r = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      Authorization: "Basic " +
        Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString("base64"),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ amount: amountPaise, currency: "INR", receipt }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await r.json().catch(() => ({}));
  if (r.status >= 200 && r.status < 300 && data.id) return data;
  console.error("Razorpay order failed with status", r.status);
  return null;
}
function razorpaySignatureValid(orderId, paymentId, signature) {
  if (![orderId, paymentId, signature].every((v) => typeof v === "string")) return false;
  const expected = crypto.createHmac("sha256", RAZORPAY_KEY_SECRET)
    .update(orderId + "|" + paymentId).digest("hex");
  return expected.length === signature.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

// ---------------------------------------------------------------- server
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const route = req.method + " " + url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400",
    });
    return res.end();
  }

  try {
    if (route === "GET /health") {
      return sendJson(res, 200, {
        ok: true, configured, allowedPhones: ALLOWED_PHONES.length,
        paymentsConfigured, emailConfigured, db: dbMode,
        dbConnected, lastWriteAt,
      });
    }

    // ---- legacy OTP relay (kept backward compatible) ----
    if (route === "POST /send-otp" || route === "POST /auth/request-otp") {
      const body = await readBody(req);
      const gate = phoneGate(body);
      if (!gate.phone) return sendJson(res, gate.status, { ok: false, error: gate.error, ...(gate.debug ? { debug: gate.debug } : {}) });
      const r = await sendOtp(gate.phone);
      if (r.ok) return sendJson(res, 200, { ok: true });
      return sendJson(res, r.status, { ok: false, error: r.error, ...(r.debug ? { debug: r.debug } : {}) });
    }
    if (route === "POST /verify-otp") {
      const body = await readBody(req);
      const gate = phoneGate(body);
      if (!gate.phone) return sendJson(res, gate.status, { ok: false, error: gate.error, ...(gate.debug ? { debug: gate.debug } : {}) });
      const code = typeof body.code === "string" ? body.code.trim() : "";
      if (!/^\d{4,10}$/.test(code))
        return sendJson(res, 400, { ok: false, error: "Invalid OTP" });
      const approved = await checkOtp(gate.phone, code);
      return sendJson(res, 200, { ok: true, approved });
    }

    // ---- auth ----
    if (route === "POST /auth/verify-otp") {
      const body = await readBody(req);
      const gate = phoneGate(body);
      if (!gate.phone) return sendJson(res, gate.status, { ok: false, error: gate.error, ...(gate.debug ? { debug: gate.debug } : {}) });
      const code = typeof body.code === "string" ? body.code.trim() : "";
      if (!/^\d{4,10}$/.test(code))
        return sendJson(res, 400, { ok: false, error: "Invalid OTP" });
      if (!(await checkOtp(gate.phone, code)))
        return sendJson(res, 401, { ok: false, error: "Incorrect or expired OTP. Please try again." });
      const name0 = typeof body.name === "string" ? body.name.trim() : "";
      const email0 = normalizeEmail(body.email) || "";
      let user = findUser({ email: email0, phone: gate.phone });
      if (user) fillUserGaps(user, { name: name0, email: email0, phone: gate.phone });
      if (!user) {
        const name = name0;
        const email = email0;
        if (!name) {
          // OTP is consumed; hand back a short-lived signup token so the
          // name/email step does not need a second OTP.
          const signupToken = crypto.randomBytes(24).toString("hex");
          put("pendingSignups", sha256(signupToken), {
            phone: gate.phone, expiresAt: Date.now() + 10 * 60 * 1000,
          });
          return sendJson(res, 200, { ok: true, needsSignup: true, signupToken });
        }
        user = { id: uid("u_"), phone: gate.phone, name, email, createdAt: Date.now() };
        put("users", user.id, user);
      }
      return sendJson(res, 200, { ok: true, token: issueSession(user), user: publicUser(user) });
    }
    if (route === "POST /auth/request-email-otp") {
      const body = await readBody(req);
      const email = normalizeEmail(body.email);
      if (!email)
        return sendJson(res, 400, { ok: false, error: "Please enter a valid email address." });
      if (testLoginEnabled && email === TEST_LOGIN_EMAIL) {
        if (rateLimited("email-send:" + email, 5, 10 * 60 * 1000))
          return sendJson(res, 429, { ok: false, error: "Too many OTP requests. Please wait a few minutes." });
        return sendJson(res, 200, { ok: true });
      }
      const r = await sendEmailOtp(email);
      if (r.ok) return sendJson(res, 200, { ok: true });
      return sendJson(res, r.status, { ok: false, error: r.error });
    }
    if (route === "POST /auth/verify-email-otp") {
      const body = await readBody(req);
      const email = normalizeEmail(body.email);
      if (!email)
        return sendJson(res, 400, { ok: false, error: "Please enter a valid email address." });
      const code = typeof body.code === "string" ? body.code.trim() : "";
      if (!/^\d{4,10}$/.test(code))
        return sendJson(res, 400, { ok: false, error: "Invalid OTP" });
      if (testLoginEnabled && email === TEST_LOGIN_EMAIL) {
        const okCode = !rateLimited("email-verify:" + email, 10, 10 * 60 * 1000) &&
          code.length === TEST_LOGIN_OTP.length &&
          crypto.timingSafeEqual(Buffer.from(code), Buffer.from(TEST_LOGIN_OTP));
        if (!okCode)
          return sendJson(res, 401, { ok: false, error: "Incorrect or expired OTP. Please try again." });
        let testUser = findUser({ email });
        if (!testUser) {
          testUser = { id: uid("u_"), phone: null, name: "Test Account", email, createdAt: Date.now() };
          put("users", testUser.id, testUser);
        }
        return sendJson(res, 200, { ok: true, token: issueSession(testUser), user: publicUser(testUser) });
      }
      if (!checkEmailOtp(email, code))
        return sendJson(res, 401, { ok: false, error: "Incorrect or expired OTP. Please try again." });
      const user = findUser({ email });
      if (!user) {
        const signupToken = crypto.randomBytes(24).toString("hex");
        put("pendingSignups", sha256(signupToken), {
          email, expiresAt: Date.now() + 10 * 60 * 1000,
        });
        return sendJson(res, 200, { ok: true, needsSignup: true, signupToken });
      }
      return sendJson(res, 200, { ok: true, token: issueSession(user), user: publicUser(user) });
    }
    if (route === "POST /auth/complete-signup") {
      const body = await readBody(req);
      const key = typeof body.signupToken === "string" ? sha256(body.signupToken) : "";
      const pending = store.pendingSignups.get(key);
      if (!pending || pending.expiresAt < Date.now())
        return sendJson(res, 401, { ok: false, error: "Session expired. Please request a new OTP." });
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name) return sendJson(res, 400, { ok: false, error: "Please enter your name." });
      // Email is already verified when signup started from email OTP;
      // phone is already verified when it started from SMS OTP. The other
      // one is optional here.
      const email = pending.email || normalizeEmail(body.email) || "";
      if (body.email && !pending.email && !email)
        return sendJson(res, 400, { ok: false, error: "Please enter a valid email address." });
      let phone = pending.phone || null;
      if (!phone && (body.mobile || body.phone)) {
        phone = normalizePhone(body.mobile || body.phone);
        if (!phone)
          return sendJson(res, 400, { ok: false, error: "Please enter a valid 10-digit mobile number." });
      }
      del("pendingSignups", key);
      let user = findUser({ email, phone });
      if (user) fillUserGaps(user, { name, email, phone });
      if (!user) {
        user = { id: uid("u_"), phone, name, email, createdAt: Date.now() };
        put("users", user.id, user);
      }
      return sendJson(res, 200, { ok: true, token: issueSession(user), user: publicUser(user) });
    }
    if (route === "GET /auth/me") {
      const user = authUser(req);
      if (!user) return sendJson(res, 401, { ok: false, error: "Please log in again." });
      return sendJson(res, 200, { ok: true, user: publicUser(user) });
    }
    if (route === "POST /auth/logout") {
      const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || "");
      if (m) del("sessions", sha256(m[1].trim()));
      return sendJson(res, 200, { ok: true });
    }

    // ---- legacy Razorpay relay (kept backward compatible) ----
    if (route === "POST /create-order" || route === "POST /verify-payment") {
      if (!paymentsConfigured)
        return sendJson(res, 503, { ok: false, error: "Payments are not available right now. Please try again." });
      const body = await readBody(req);
      if (route === "POST /create-order") {
        const amount = Number(body.amountPaise);
        if (!Number.isInteger(amount) || amount < 100 || amount > 100000000)
          return sendJson(res, 400, { ok: false, error: "Invalid amount" });
        const receipt = typeof body.receipt === "string" && body.receipt.length <= 40
          ? body.receipt : "mis_" + Date.now();
        const data = await razorpayCreateOrder(amount, receipt);
        if (!data)
          return sendJson(res, 502, { ok: false, error: "Payments are not available right now. Please try again." });
        return sendJson(res, 200, {
          ok: true, orderId: data.id, amount: data.amount,
          currency: data.currency, keyId: RAZORPAY_KEY_ID,
        });
      }
      const valid = razorpaySignatureValid(
        body.razorpay_order_id, body.razorpay_payment_id, body.razorpay_signature);
      return sendJson(res, 200, { ok: true, verified: valid });
    }

    // ---- orders / enrollments / progress (login required) ----
    const confirmMatch = /^\/orders\/([\w-]+)\/confirm$/.exec(url.pathname);
    const doubtDeleteMatch = /^\/doubts\/([\w-]+)$/.exec(url.pathname);
    if (url.pathname.startsWith("/orders") || url.pathname === "/enrollments" ||
        url.pathname === "/progress" || url.pathname === "/doubts" ||
        url.pathname === "/free-enroll" ||
        url.pathname.startsWith("/doubts/")) {
      const user = authUser(req);
      if (!user) return sendJson(res, 401, { ok: false, error: "Please log in again." });

      if (route === "POST /orders") {
        const body = await readBody(req);
        const items = Array.isArray(body.items) ? [...new Set(body.items)] : [];
        if (!items.length || items.some((id) => !COURSES[id]) ||
            items.includes(FREE_ENROLL_COURSE_ID))
          return sendJson(res, 400, { ok: false, error: "Your cart has an invalid item." });
        const enrolled = new Set(userEnrollments(user.id).map((e) => e.courseId));
        // TEST-PAYMENT: repeat purchase allowed for the ₹1 test course only.
        if (items.some((id) => id !== "test-payment" && enrolled.has(id)))
          return sendJson(res, 409, { ok: false, error: "One of these courses is already in My Courses." });
        // Test Series is FREE with a course of the same branch: never sell
        // the standalone pack to a student who already has it included,
        // whether via an existing enrollment or a course in this same order.
        const ownedBranches = new Set(
          [...enrolled, ...items].map((id) => COURSE_BRANCH[id]).filter(Boolean));
        if (items.some((id) => COURSES[id].type === "test-series" &&
            ownedBranches.has(COURSES[id].branch)))
          return sendJson(res, 409, { ok: false,
            error: "This branch's Test Series is already included free with your course." });
        const lines = items.map((id) => ({
          courseId: id, name: COURSES[id].name,
          type: COURSES[id].type || "course",
          branch: COURSES[id].branch || COURSE_BRANCH[id] || null,
          fee: COURSES[id].fee, gst: COURSES[id].gst,
          total: COURSES[id].fee + COURSES[id].gst,
        }));
        const subtotal = lines.reduce((s, l) => s + l.total, 0);
        const voucher = typeof body.voucher === "string" ? body.voucher.trim().toUpperCase() : "";
        // Voucher never discounts the ₹1 test item or Test Series packs
        // (₹5,000 incl. GST is final); total floored at ₹1 for Razorpay.
        const discountable = lines.filter((l) =>
          l.courseId !== "test-payment" && l.type !== "test-series")
          .reduce((sum, l) => sum + l.total, 0);
        const discount = voucher === "GATE30" ? Math.round(discountable * 0.30) : 0;
        const order = {
          id: uid("ord_"), userId: user.id, items: lines, subtotal,
          voucher: discount ? voucher : null, discount,
          total: Math.max(subtotal - discount, 1), status: "created",
          razorpayOrderId: null, paymentId: null, createdAt: Date.now(),
        };
        if (paymentsConfigured) {
          const rp = await razorpayCreateOrder(order.total * 100, order.id);
          if (!rp)
            return sendJson(res, 502, { ok: false, error: "Payments are not available right now. Please try again." });
          order.razorpayOrderId = rp.id;
        }
        put("orders", order.id, order);
        return sendJson(res, 200, {
          ok: true, order, paymentsConfigured,
          ...(paymentsConfigured
            ? { keyId: RAZORPAY_KEY_ID, razorpayOrderId: order.razorpayOrderId }
            : {}),
        });
      }

      if (req.method === "POST" && confirmMatch) {
        const body = await readBody(req);
        const order = store.orders.get(confirmMatch[1]);
        if (!order || order.userId !== user.id)
          return sendJson(res, 404, { ok: false, error: "Order not found." });
        if (order.status === "paid")
          return sendJson(res, 200, { ok: true, order, enrollments: userEnrollments(user.id) });
        if (paymentsConfigured) {
          const valid = razorpaySignatureValid(
            order.razorpayOrderId, body.razorpay_payment_id, body.razorpay_signature);
          if (!valid)
            return sendJson(res, 400, { ok: false, error: "Payment could not be verified. Please contact support." });
          order.paymentId = body.razorpay_payment_id;
        }
        order.status = "paid";
        order.paidAt = Date.now();
        put("orders", order.id, order);
        for (const line of order.items) {
          const id = user.id + "|" + line.courseId;
          if (!store.enrollments.has(id))
            put("enrollments", id, {
              id, userId: user.id, courseId: line.courseId,
              type: line.type || "course", branch: line.branch || null,
              orderId: order.id, createdAt: Date.now(),
            });
        }
        return sendJson(res, 200, { ok: true, order, enrollments: userEnrollments(user.id) });
      }

      if (route === "POST /free-enroll") {
        // Hidden owner link: token checked by hash, timing-safe. A wrong
        // token reveals nothing about what the link is for.
        if (rateLimited("free-enroll:" + user.id, 10, 10 * 60 * 1000))
          return sendJson(res, 429, { ok: false, error: "Too many attempts. Please try again later." });
        const body = await readBody(req);
        const token = typeof body.token === "string" ? body.token.trim() : "";
        const given = Buffer.from(sha256(token));
        const expected = Buffer.from(FREE_ENROLL_TOKEN_HASH);
        if (!token || given.length !== expected.length ||
            !crypto.timingSafeEqual(given, expected))
          return sendJson(res, 403, { ok: false, error: "This link is not valid." });
        const courseId = FREE_ENROLL_COURSE_ID;
        const enrollId = user.id + "|" + courseId;
        if (store.enrollments.has(enrollId))
          return sendJson(res, 200, { ok: true, alreadyEnrolled: true,
            enrollments: userEnrollments(user.id) });
        const order = {
          id: uid("ord_"), userId: user.id,
          items: [{ courseId, name: COURSES[courseId].name, type: "course",
            branch: COURSE_BRANCH[courseId], fee: 0, gst: 0, total: 0 }],
          subtotal: 0, voucher: null, discount: 0, total: 0,
          status: "paid", free: true,
          razorpayOrderId: null, paymentId: null,
          createdAt: Date.now(), paidAt: Date.now(),
        };
        put("orders", order.id, order);
        put("enrollments", enrollId, {
          id: enrollId, userId: user.id, courseId,
          type: "course", branch: COURSE_BRANCH[courseId],
          orderId: order.id, createdAt: Date.now(),
        });
        return sendJson(res, 200, { ok: true, alreadyEnrolled: false,
          order, enrollments: userEnrollments(user.id) });
      }

      if (route === "GET /orders") {
        const orders = [...store.orders.values()]
          .filter((o) => o.userId === user.id)
          .sort((a, b) => b.createdAt - a.createdAt);
        return sendJson(res, 200, { ok: true, orders });
      }
      if (route === "GET /enrollments")
        return sendJson(res, 200, { ok: true, enrollments: userEnrollments(user.id) });

      if (route === "GET /progress") {
        const courseId = url.searchParams.get("courseId") || "";
        const progress = [...store.progress.values()]
          .filter((p) => p.userId === user.id && (!courseId || p.courseId === courseId));
        return sendJson(res, 200, { ok: true, progress });
      }
      if (route === "POST /progress") {
        const body = await readBody(req);
        const { courseId, kind, key, value } = body;
        if (!COURSES[courseId] || typeof kind !== "string" || typeof key !== "string" ||
            kind.length > 40 || key.length > 200)
          return sendJson(res, 400, { ok: false, error: "Invalid progress data." });
        if (!userEnrollments(user.id).some((e) => e.courseId === courseId))
          return sendJson(res, 403, { ok: false, error: "This course is not in My Courses." });
        const id = [user.id, courseId, kind, key].join("|");
        const record = { id, userId: user.id, courseId, kind, key, value, updatedAt: Date.now() };
        put("progress", id, record);
        return sendJson(res, 200, { ok: true, progress: record });
      }

      // ---- Doubt Solving (real course enrollment required) ----
      // Deleting needs only auth + ownership (no course check), so a
      // student can always remove their own doubt. Another student's
      // doubt is a plain 404 — existence is never leaked.
      if (req.method === "DELETE" && doubtDeleteMatch) {
        const doubt = store.doubts.get(doubtDeleteMatch[1]);
        if (!doubt || doubt.userId !== user.id)
          return sendJson(res, 404, { ok: false, error: "Doubt not found." });
        del("doubts", doubt.id);
        return sendJson(res, 200, { ok: true });
      }

      if (route === "POST /doubts" || route === "GET /doubts") {
        const myCourses = realCourseEnrollments(user.id);
        if (!myCourses.length)
          return sendJson(res, 403, { ok: false,
            error: "Doubt Solving is available after you purchase a course." });

        if (route === "GET /doubts") {
          const doubts = [...store.doubts.values()]
            .filter((d) => d.userId === user.id)
            .sort((a, b) => b.createdAt - a.createdAt)
            .map((d) => publicDoubt(maybeReplyDoubt(d)));
          return sendJson(res, 200, { ok: true, doubts });
        }

        const body = await readBody(req, 1400000);
        if (body.__tooLarge)
          return sendJson(res, 413, { ok: false,
            error: "That image is too large. Please upload a smaller photo." });
        const courseId = typeof body.courseId === "string" ? body.courseId : "";
        if (!myCourses.some((e) => e.courseId === courseId))
          return sendJson(res, 403, { ok: false,
            error: "Please choose a course from My Courses." });
        const subject = typeof body.subject === "string" ? body.subject.trim() : "";
        if (!subject || subject.length > 80)
          return sendJson(res, 400, { ok: false, error: "Please select a subject." });
        const question = typeof body.question === "string" ? body.question.trim() : "";
        if (question.length > 2000)
          return sendJson(res, 400, { ok: false,
            error: "Please keep your question within 2000 characters." });
        let image = null;
        if (body.image !== undefined && body.image !== null && body.image !== "") {
          const m = typeof body.image === "string" &&
            /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(body.image);
          if (!m)
            return sendJson(res, 400, { ok: false,
              error: "Please upload a JPG, PNG or WebP image." });
          if (body.image.length > 1000000)
            return sendJson(res, 413, { ok: false,
              error: "That image is too large. Please upload a smaller photo." });
          image = body.image;
        }
        if (!question && !image)
          return sendJson(res, 400, { ok: false,
            error: "Type your question or upload a photo of it." });
        const dayAgo = Date.now() - 24 * 3600 * 1000;
        const recent = [...store.doubts.values()]
          .filter((d) => d.userId === user.id && d.createdAt > dayAgo).length;
        if (recent >= 10)
          return sendJson(res, 429, { ok: false,
            error: "You have raised 10 doubts in the last 24 hours. Please try again later." });
        const doubt = {
          id: uid("dbt_"), userId: user.id, courseId,
          courseName: COURSES[courseId].name,
          branch: COURSE_BRANCH[courseId], subject, question, image,
          createdAt: Date.now(), reply: null,
        };
        put("doubts", doubt.id, doubt);
        return sendJson(res, 200, { ok: true, doubt: publicDoubt(doubt) });
      }
    }

    return sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    console.error("Service error:", err.name || "unknown");
    return sendJson(res, 500, { ok: false, error: "Something went wrong. Please try again." });
  }
});

(async () => {
  if (process.env.DATABASE_URL) {
    try {
      await pgInit();
      dbMode = "postgres";
    } catch (e) {
      // DATABASE_URL set but unreachable: keep serving (file fallback) so
      // login still works, but /health shows db:"file", dbConnected:false
      // so the misconfiguration is visible instead of silent data loss.
      console.error("Postgres init failed, falling back to file store:", e.code || e.name);
      dbMode = "file";
      dbConnected = false;
      fileLoad();
    }
  } else {
    fileLoad();
  }
  server.listen(PORT, () => {
    console.log(`MIS backend listening on ${PORT}, configured=${configured}, payments=${paymentsConfigured}, email=${emailConfigured}, db=${dbMode}`);
  });
})();
