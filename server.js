// MIS OTP service — tiny Twilio Verify relay for Render.
// Secrets come ONLY from environment variables set in the Render dashboard.
// Nothing secret is in this file, and the OTP is never returned to callers.

const http = require("node:http");

const PORT = process.env.PORT || 3000;
const ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || "";
const AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || "";
const SERVICE_SID = process.env.TWILIO_VERIFY_SERVICE_SID || "";
// Numbers allowed to receive OTPs, comma-separated. Each entry is run
// through normalizePhone below, so +919876543210, 919876543210 and the bare
// 9876543210 all work — a format mismatch here would silently block every OTP.
// Keep this set while testing on a trial account so nobody else can burn quota.
const ALLOWED_PHONES_RAW = (process.env.ALLOWED_PHONES || "")
  .split(",")
  .map((s) => s.trim().replace(/^["']|["']$/g, ""))
  .filter(Boolean);

const configured = Boolean(ACCOUNT_SID && AUTH_TOKEN && SERVICE_SID);

// Simple in-memory rate limits (per phone).
const hits = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) {
    hits.set(key, arr);
    return true;
  }
  arr.push(now);
  hits.set(key, arr);
  return false;
}

function normalizePhone(raw) {
  if (typeof raw !== "string") return null;
  let p = raw.replace(/[\s()-]/g, "");
  if (/^[6-9]\d{9}$/.test(p)) p = "+91" + p; // bare Indian mobile
  if (/^91[6-9]\d{9}$/.test(p)) p = "+" + p;
  if (!/^\+[1-9]\d{7,14}$/.test(p)) return null;
  return p;
}

const ALLOWED_PHONES = ALLOWED_PHONES_RAW.map(normalizePhone).filter(Boolean);

async function twilio(path, params) {
  const res = await fetch(
    `https://verify.twilio.com/v2/Services/${SERVICE_SID}/${path}`,
    {
      method: "POST",
      headers: {
        Authorization:
          "Basic " +
          Buffer.from(`${ACCOUNT_SID}:${AUTH_TOKEN}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(10000),
    }
  );
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 10000) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}"));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, {
      ok: true,
      configured,
      allowedPhones: ALLOWED_PHONES.length,
    });
  }

  if (req.method !== "POST") {
    return sendJson(res, 404, { ok: false, error: "Not found" });
  }

  if (!configured) {
    console.error("Missing TWILIO_* environment variables");
    return sendJson(res, 503, {
      ok: false,
      error: "Unable to send OTP to this number right now. Please try again.",
    });
  }

  const body = await readBody(req);
  const phone = normalizePhone(body.phone);
  if (!phone) {
    return sendJson(res, 400, { ok: false, error: "Invalid mobile number" });
  }
  if (ALLOWED_PHONES.length && !ALLOWED_PHONES.includes(phone)) {
    return sendJson(res, 403, {
      ok: false,
      error: "Unable to send OTP to this number right now. Please try again.",
    });
  }

  try {
    if (url.pathname === "/send-otp") {
      if (rateLimited("send:" + phone, 5, 10 * 60 * 1000)) {
        return sendJson(res, 429, {
          ok: false,
          error: "Too many OTP requests. Please wait a few minutes.",
        });
      }
      const { status } = await twilio("Verifications", {
        To: phone,
        Channel: "sms",
      });
      if (status >= 200 && status < 300) {
        return sendJson(res, 200, { ok: true });
      }
      console.error("Twilio send failed with status", status);
      return sendJson(res, 502, {
        ok: false,
        error: "Unable to send OTP to this number right now. Please try again.",
      });
    }

    if (url.pathname === "/verify-otp") {
      const code = typeof body.code === "string" ? body.code.trim() : "";
      if (!/^\d{4,10}$/.test(code)) {
        return sendJson(res, 400, { ok: false, error: "Invalid OTP" });
      }
      if (rateLimited("verify:" + phone, 10, 10 * 60 * 1000)) {
        return sendJson(res, 429, {
          ok: false,
          error: "Too many attempts. Please wait a few minutes.",
        });
      }
      const { status, data } = await twilio("VerificationCheck", {
        To: phone,
        Code: code,
      });
      if (status >= 200 && status < 300 && data.status === "approved") {
        return sendJson(res, 200, { ok: true, approved: true });
      }
      return sendJson(res, 200, { ok: true, approved: false });
    }

    return sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    console.error("OTP service error:", err.name || "unknown");
    return sendJson(res, 502, {
      ok: false,
      error: "Unable to send OTP to this number right now. Please try again.",
    });
  }
});

server.listen(PORT, () => {
  console.log(`OTP service listening on ${PORT}, configured=${configured}`);
});
