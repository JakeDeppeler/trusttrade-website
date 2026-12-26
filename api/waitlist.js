// Waitlist sign-up (the home page's "On Android? Get one email when it lands." form).
//
// It saves one row to waitlist_signups and nothing else. It sends no email: the form promises one
// email on the day, and a confirmation email here would let anyone make Trust Trade write to any address.
// It talks to the database over plain HTTPS, so it needs no packages.
import { createHash } from "node:crypto";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const POSTCODE_RE = /^[0-9]{4}$/;
// Phone: digits, spaces, +, brackets, hyphens. 8 to 20 characters.
const PHONE_RE = /^[+\d][\d\s\-().]{7,19}$/;

// At most this many sign-ups from one address in an hour, and this many from everyone.
const PER_IP_PER_HOUR = 5;
const ALL_PER_HOUR = 200;

const SITE_HOSTS = new Set(["trusttrade.au", "www.trusttrade.au"]);

// Anything that isn't a string (a number, a list, an object) counts as empty, so .trim() can't throw.
const str = (v) => (typeof v === "string" ? v.trim() : "");

function badRequest(res, message) {
  return res.status(400).json({ ok: false, error: message });
}

// Browsers always send Origin on a POST. Another website's page can't post here; a request with no
// Origin (a script, a monitor) is still held to the hourly limits below.
function originAllowed(req) {
  const origin = req.headers["origin"];
  if (!origin) return true;
  let host;
  try {
    host = new URL(origin).hostname;
  } catch {
    return false;
  }
  if (SITE_HOSTS.has(host) || host === "localhost") return true;
  // A preview build of this same project.
  return Boolean(process.env.VERCEL_URL) && host === process.env.VERCEL_URL;
}

function hashIp(ip) {
  if (!ip) return null;
  // Its own salt (WAITLIST_IP_SALT), or one derived from the service key, never the key itself.
  const salt =
    process.env.WAITLIST_IP_SALT ||
    createHash("sha256").update(`waitlist-ip-salt:${SUPABASE_SERVICE_ROLE_KEY}`).digest("hex");
  return createHash("sha256").update(`${salt}:${ip}`).digest("hex").slice(0, 32);
}

function db(path, init = {}) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      ...(init.headers || {}),
    },
  });
}

// How many rows match, read from the Content-Range header ("0-4/5" or "*/0"). null if it can't tell.
async function countRows(filters) {
  const q = new URLSearchParams({ select: "id", ...filters });
  const r = await db(`waitlist_signups?${q}`, { method: "HEAD", headers: { Prefer: "count=exact" } });
  if (!r.ok) return null;
  const total = Number((r.headers.get("content-range") || "").split("/")[1]);
  return Number.isFinite(total) ? total : null;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false, error: "method not allowed" });
  }

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error("[waitlist] missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
    return res.status(500).json({ ok: false, error: "server not configured" });
  }

  if (!originAllowed(req)) {
    return res.status(403).json({ ok: false, error: "not allowed" });
  }

  const parsed = typeof req.body === "string" ? safeParse(req.body) : req.body;
  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  const email = str(body.email).toLowerCase();
  const role = str(body.role).toLowerCase();
  const postcode = str(body.postcode);
  const businessName = str(body.businessName);
  const phone = str(body.phone);
  const name = str(body.name);
  const source = (str(body.source) || String(req.headers["referer"] || "")).slice(0, 200);

  if (!EMAIL_RE.test(email) || email.length > 254) return badRequest(res, "Please enter a valid email address.");
  if (role !== "homeowner" && role !== "tradie") return badRequest(res, "Please pick homeowner or tradie.");
  if (postcode && !POSTCODE_RE.test(postcode)) return badRequest(res, "Postcode should be 4 digits.");

  if (role === "tradie") {
    if (businessName.length < 2) return badRequest(res, "Business name is required for tradies.");
    if (businessName.length > 120) return badRequest(res, "Business name is a bit long. Try under 120 characters.");
    if (!phone) return badRequest(res, "We need a mobile so we can reach you.");
    if (!PHONE_RE.test(phone)) return badRequest(res, "Please enter a valid phone number.");
  } else {
    if (businessName.length > 120) return badRequest(res, "Business name is a bit long. Try under 120 characters.");
    if (phone && !PHONE_RE.test(phone)) return badRequest(res, "Please enter a valid phone number.");
  }
  if (name.length > 80) return badRequest(res, "Name is too long. Try under 80 characters.");

  const userAgent = String(req.headers["user-agent"] || "").slice(0, 300);
  const ip =
    String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket?.remoteAddress || "";
  const ipHash = hashIp(ip);

  try {
    // Hourly limits, checked before anything is saved. If the count can't be read, nothing is saved.
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const [mine, everyone] = await Promise.all([
      ipHash ? countRows({ ip_hash: `eq.${ipHash}`, created_at: `gte.${since}` }) : Promise.resolve(0),
      countRows({ created_at: `gte.${since}` }),
    ]);
    if (mine === null || everyone === null) {
      console.error("[waitlist] could not read the hourly count");
      return res.status(500).json({ ok: false, error: "could not save signup" });
    }
    if (mine >= PER_IP_PER_HOUR || everyone >= ALL_PER_HOUR) {
      res.setHeader("Retry-After", "3600");
      return res.status(429).json({ ok: false, error: "Too many sign-ups just now. Try again in an hour." });
    }

    const r = await db("waitlist_signups", {
      method: "POST",
      headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({
        email,
        role,
        name: name || null,
        postcode: postcode || null,
        business_name: businessName || null,
        phone: phone || null,
        source: source || null,
        user_agent: userAgent || null,
        ip_hash: ipHash,
      }),
    });

    if (r.ok) return res.status(200).json({ ok: true });

    const err = await r.json().catch(() => ({}));
    // 23505 = this email is already on the list. That is a success for the person signing up.
    if (r.status === 409 || err.code === "23505") {
      return res.status(200).json({ ok: true, alreadyOnList: true });
    }
    console.error("[waitlist] insert failed", r.status, err.code || "");
    return res.status(500).json({ ok: false, error: "could not save signup" });
  } catch (e) {
    console.error("[waitlist] request failed", e?.message || e);
    return res.status(500).json({ ok: false, error: "could not save signup" });
  }
}

function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}
