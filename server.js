// Quiniela / QRACKS — backend
// Serves the static frontend and a small key-value API backed by Postgres, plus a
// handful of narrow endpoints for things that need real server-side rules
// (authentication, PIN/password hashing, pick deadlines, safe creation/migration).

const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { Pool } = require("pg");
const sportsDataProvider = require("./sportsDataProvider");
const { ProviderError } = require("./providers/theSportsDbAdapter");
const { nextSportsDataHealth, DEFAULT_SPORTS_DATA_HEALTH } = require("./sportsDataHealth");
const {
  DEFAULT_COMMERCIAL_CONFIG, isCommercialConfigValid, computeCompetitionIdentity,
  evaluateCompetitionBinding,
  buildFreeEntitlement, buildGrandfatheredEntitlement, buildPurchasedPlusEntitlement,
  buildPlusEntitlement, buildManualGrantEntitlement,
  checkParticipantCapacity, checkLifecycleRoundConsumption,
  summarizePlan, buildUpgradeOffer, isValidManualGrantLimits,
  entitlementScopeId,
} = require("./planLimits");
const competitionCoverage = require("./competitionCoverage");
const { outcomeFromRegulation } = require("./scoreContract");
const liguillaRules = require("./liguillaRules");
const { mergePicksWrite } = require("./picksMerge");
const liguillaScoringModule = require("./liguillaScoring");
// La Tabla: el MISMO módulo que usa el navegador (standings.js).
const standingsModule = require("./standings");
const { canonical } = require("./roundsConcurrency");
const {
  readStoredVersion, readExpectedVersion, isFreshWrite, stampVersion, mergePlatformIndex,
  applyEntitlementGrant, applyQuinielaSettings,
} = require("./platformState");
const {
  readParticipantsRevision, readParticipantRev, mergeParticipants, stampMetaRevisions,
  readTournamentEpoch,
} = require("./metaParticipants");
// HOTFIX-001. Who is allowed to replace meta.rounds, and what the server keeps
// when the answer is "not this writer". See roundsConcurrency.js for the bug
// this closes and why tournamentEpoch did not already cover it.
const {
  storedRoundsRevision, resolveRoundsWrite, stampRoundsRevision,
} = require("./roundsConcurrency");
// MS2 · the same protection for meta.customBets (the questions): a stale save
// can no longer delete or revert a question another admin just saved.
const {
  storedBetsRevision, resolveBetsWrite, stampBetsRevision,
} = require("./betsConcurrency");
const tournamentScope = require("./tournamentScope");
const { validateMetaIds } = require("./metaIds");
const { validateMetaNumbers } = require("./metaNumbers");
const { validateMetaShape } = require("./metaShape");
const { validateBetClosures, legacyScorerBetId } = require("./metaBets");
// MS2 · D4: cada pregunta de torneo con su propio cierre, puesto por el servidor.
const { betCloseState, withStoredBetFields, resolveBetCloses, archiveBetsForClose } = require("./betCloses");
const { planCompetitionSync, identityKey, matchFromFixture } = require("./competitionSync");
const paymentsDomain = require("./payments/paymentsDomain");
const stripeAdapter = require("./payments/stripeAdapter");
const { currentDefaultSeason } = require("./seasonDefaults");
const { isRoundEligibleForAutoResults } = require("./autoResults");
const adminPinClaim = require("./adminPinClaim");
const { createCredentialAttemptLimiter } = require("./credentialAttempts");
const clientIp = require("./clientIp");

// ---------- required configuration ----------
// No default secrets, ever. If these aren't set, the server refuses to boot
// rather than silently running with a guessable password.
const REQUIRED_ENV = ["DATABASE_URL", "PLATFORM_PASSWORD"];
const missingEnv = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missingEnv.length) {
  console.error(
    "Missing required environment variable(s): " + missingEnv.join(", ") + ".\n" +
    "Set them in Render (or your .env locally) before starting the server:\n" +
    "  DATABASE_URL      — your Postgres connection string\n" +
    "  PLATFORM_PASSWORD — the password for /panel-plataforma the FIRST time it's ever used " +
    "(after that, whatever password is saved in the dashboard takes over)"
  );
  process.exit(1);
}

// ---------- password/PIN hashing (scrypt, no extra dependency needed) ----------
function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(plain), salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}
function isHashed(value) {
  return typeof value === "string" && value.startsWith("scrypt$");
}
// A credential set to the value it already has keeps its stored hash. A new
// hash is a new credential version, and a new version starts the failed-
// attempt state from zero (credentialAttempts.js): re-typing the same PIN or
// password as the "new" one would hand an attacker a fresh set of free
// guesses. Only for callers that already proved the current credential (or
// hold platform rights): telling "same" from "different" is no oracle for
// them.
function hashUnlessUnchanged(plain, stored) {
  if (isHashed(stored) && verifyPassword(String(plain), stored)) return stored;
  return hashPassword(plain);
}
function verifyPassword(plain, stored) {
  if (plain == null || plain === "" || !stored) return false;
  if (!isHashed(stored)) {
    // Legacy plaintext (or the PLATFORM_PASSWORD env bootstrap): compare
    // digests in constant time rather than the strings themselves.
    const a = crypto.createHash("sha256").update(String(plain)).digest();
    const b = crypto.createHash("sha256").update(String(stored)).digest();
    return crypto.timingSafeEqual(a, b);
  }
  const parts = stored.split("$");
  if (parts.length !== 3) return false;
  const [, salt, hash] = parts;
  try {
    const check = crypto.scryptSync(String(plain), salt, 64).toString("hex");
    const a = Buffer.from(hash, "hex");
    const b = Buffer.from(check, "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) {
    return false;
  }
}

// ---------- signed session tokens (Access Link "remember this device") ----------
// The token itself lives ONLY in an HttpOnly cookie — the frontend never sees it,
// only the {name, isAdmin, hasPin} state that comes back from verifying it.
// Signed with a server secret (generated once, stored in the DB — no new env var
// needed) so nothing can be forged without the server's cooperation. A PIN reset
// invalidates every outstanding session for that participant automatically,
// because the token embeds a fingerprint of the PIN at the time it was issued.
let sessionSecret = null; // set at boot, see ensureSessionSecret()

function base64url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromBase64url(str) {
  str = String(str).replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  return Buffer.from(str, "base64");
}
function pinFingerprint(pin) {
  if (!pin) return "";
  return crypto.createHash("sha256").update(String(pin)).digest("hex");
}
function signSessionToken(payload) {
  const payloadB64 = base64url(Buffer.from(JSON.stringify(payload)));
  const sig = crypto.createHmac("sha256", sessionSecret).update(payloadB64).digest("hex");
  return payloadB64 + "." + sig;
}
function verifySessionToken(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  try {
    const expectedSig = crypto.createHmac("sha256", sessionSecret).update(payloadB64).digest("hex");
    const a = Buffer.from(sig, "hex");
    const b = Buffer.from(expectedSig, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return JSON.parse(fromBase64url(payloadB64).toString());
  } catch (e) {
    return null;
  }
}
// Minimal manual cookie reader — no new dependency (Express already has
// res.cookie()/res.clearCookie() built in for writing, just not a reader).
function parseCookies(header) {
  const out = {};
  if (!header) return out;
  header.split(";").forEach((pair) => {
    const idx = pair.indexOf("=");
    if (idx === -1) return;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch (e) { out[k] = v; }
  });
  return out;
}
function sessionCookieName(slug) {
  return "qracks_session_" + (slug || "_root");
}
// Secure only outside local dev (a plain-HTTP localhost can't set/send Secure
// cookies at all) — matches the same DATABASE_URL-based local/prod check
// already used for the Postgres SSL setting.
const IS_LOCAL = process.env.DATABASE_URL.includes("localhost");
const SESSION_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: !IS_LOCAL,
  sameSite: "lax",
  path: "/",
  maxAge: 365 * 24 * 60 * 60 * 1000
};
// clearCookie must NOT carry maxAge — Max-Age outranks Expires per the cookie
// spec, so reusing SESSION_COOKIE_OPTIONS as-is would set a fresh 1-year
// cookie instead of actually clearing it.
const SESSION_COOKIE_CLEAR_OPTIONS = {
  httpOnly: true,
  secure: !IS_LOCAL,
  sameSite: "lax",
  path: "/"
};
const SESSION_TOKEN_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000; // matches the cookie's own maxAge
function issueSessionCookie(res, slug, participant) {
  const token = signSessionToken({
    participantId: participant.id,
    slug: slug || "_root",
    pinFp: pinFingerprint(participant.pin),
    issuedAt: Date.now()
  });
  res.cookie(sessionCookieName(slug), token, SESSION_COOKIE_OPTIONS);
}
function readSessionFromCookie(req, slug) {
  const cookies = parseCookies(req.headers.cookie || "");
  const raw = cookies[sessionCookieName(slug)];
  if (!raw) return null;
  const session = verifySessionToken(raw);
  if (!session || session.slug !== (slug || "_root")) return null;
  // A token signed for another purpose (the admin setup claim below) is never
  // a session, even if someone moves it into this cookie by hand.
  if (session.purpose) return null;
  if (!session.issuedAt || Date.now() - session.issuedAt > SESSION_TOKEN_MAX_AGE_MS) return null;
  return session;
}
// Admin setup claim (see adminPinClaim.js): proof, held only by the browser
// that created the quiniela, that it may choose the creator's first PIN.
function issueAdminSetupClaim(res, slug, participantId) {
  const token = signSessionToken(adminPinClaim.buildAdminSetupClaimPayload({
    slug, participantId, now: Date.now()
  }));
  res.cookie(adminPinClaim.adminSetupClaimCookieName(slug), token, {
    ...SESSION_COOKIE_CLEAR_OPTIONS,
    maxAge: adminPinClaim.ADMIN_SETUP_CLAIM_MAX_AGE_MS
  });
}
function hasValidAdminSetupClaim(req, slug, participantId) {
  const cookies = parseCookies(req.headers.cookie || "");
  const raw = cookies[adminPinClaim.adminSetupClaimCookieName(slug)];
  if (!raw) return false;
  return adminPinClaim.isValidAdminSetupClaim(verifySessionToken(raw), {
    slug, participantId, now: Date.now()
  });
}
function clearAdminSetupClaim(res, slug) {
  res.clearCookie(adminPinClaim.adminSetupClaimCookieName(slug), SESSION_COOKIE_CLEAR_OPTIONS);
}
// The extra check alongside a PIN header, everywhere a participant needs to
// prove it's them: either their PIN matches, OR they have a valid session
// cookie for this exact participant whose fingerprint still matches their
// CURRENT pin (so resetting someone's PIN silently logs out every device
// that was resting on the old one).
// ---------- failed-credential limit (see credentialAttempts.js) ----------
// Every comparison of a PIN or owner password that a caller supplied goes
// through checkCredential(), so one budget covers every route: the X-Qracks-Auth
// header on GET/POST /api/kv, picks, bets and admin actions, and the body
// fields of verify-pin, set-pin and verify-owner.
//
// A supplied value is compared against ONE named target per check: "owner"
// (the admin password) or one participant id (that participant's PIN). The
// header is bound the same way: X-Qracks-Auth WITH X-Qracks-Participant is
// that participant's PIN and nothing else; X-Qracks-Auth alone is the admin
// password and nothing else. Comparing one value against every participant
// at once let a guess that matched the guesser's own PIN cost nothing while
// still revealing whether it was also an admin's.
//
// The counters survive restarts: every change is written (in batches, a few
// hundred ms later) to credential_attempt_buckets and read back at boot, so
// redeploys, crashes and Render free's spin-down after idle time do not hand
// out a fresh budget. Live counts are per process: N instances would each
// enforce their own copy (render.yaml: one). See
// docs/SECURITY_CREDENTIAL_LIMITS.md.
const credentialAttemptsDirty = new Map();
let credentialAttemptsFlushTimer = null;
const credentialLimiter = createCredentialAttemptLimiter({
  // Derived from the server secret (read at boot, before any request), so a
  // persisted bucket id names no IP, quiniela or participant and is the same
  // after a restart.
  idKey: () => crypto.createHmac("sha256", sessionSecret).update("credential-attempt-bucket-id").digest(),
  onChange: (snap) => {
    credentialAttemptsDirty.delete(snap.id);
    credentialAttemptsDirty.set(snap.id, snap);
    // While the database is unreachable the queue must not grow without end:
    // drop the oldest pending writes (memory still enforces the limit).
    if (credentialAttemptsDirty.size > 100000) credentialAttemptsDirty.delete(credentialAttemptsDirty.keys().next().value);
    if (!credentialAttemptsFlushTimer) {
      credentialAttemptsFlushTimer = setTimeout(() => { flushCredentialAttempts().catch(() => {}); }, 250);
      credentialAttemptsFlushTimer.unref();
    }
  },
});
// One flush at a time: a failed flush re-queues its rows only if nothing
// newer for the same bucket was queued meanwhile, and no later flush can have
// written a newer value in between.
let credentialAttemptsFlushing = null;
async function flushCredentialAttempts() {
  credentialAttemptsFlushTimer = null;
  if (credentialAttemptsFlushing) {
    await credentialAttemptsFlushing.catch(() => {});
    return flushCredentialAttempts();
  }
  if (!credentialAttemptsDirty.size) return;
  credentialAttemptsFlushing = writeCredentialAttempts();
  try { await credentialAttemptsFlushing; } finally { credentialAttemptsFlushing = null; }
}
async function writeCredentialAttempts() {
  const rows = [...credentialAttemptsDirty.values()];
  credentialAttemptsDirty.clear();
  try {
    await pool.query(
      `INSERT INTO credential_attempt_buckets (id, rule, scope, window_start, window_ms, count, version, updated_at)
       SELECT r.id, r.rule, r.scope, r."windowStart", r."windowMs", r.count, r.version, now()
         FROM jsonb_to_recordset($1::jsonb)
           AS r(id text, rule text, scope text, "windowStart" bigint, "windowMs" bigint, count int, version text)
       ON CONFLICT (id) DO UPDATE SET rule = EXCLUDED.rule, scope = EXCLUDED.scope,
         window_start = EXCLUDED.window_start, window_ms = EXCLUDED.window_ms,
         count = EXCLUDED.count, version = EXCLUDED.version, updated_at = now()`,
      [JSON.stringify(rows)]
    );
  } catch (err) {
    // The in-memory limit still applies; only restart-survival is degraded.
    // Re-queue what was not written unless something newer replaced it.
    rows.forEach((r) => { if (!credentialAttemptsDirty.has(r.id) && credentialAttemptsDirty.size < 100000) credentialAttemptsDirty.set(r.id, r); });
    console.error("credential_attempts_persist_failed", { rows: rows.length, code: err && err.code });
    if (!credentialAttemptsFlushTimer) {
      credentialAttemptsFlushTimer = setTimeout(() => { flushCredentialAttempts().catch(() => {}); }, 5000);
      credentialAttemptsFlushTimer.unref();
    }
  }
}
async function loadCredentialAttempts() {
  const cols = `id, rule, scope, window_start AS "windowStart", window_ms AS "windowMs", count, version`;
  const now = Date.now();
  // Credential (target) buckets: all of them. They are bounded by the number
  // of credentials that exist, and losing one would hand that credential a
  // fresh budget after a restart.
  const targets = await pool.query(
    `SELECT ${cols} FROM credential_attempt_buckets
      WHERE scope = 'target' AND window_start + window_ms > $1`,
    [now]
  );
  // Network/device buckets: the most recent 200k, loaded oldest-first so that,
  // past the in-memory cap, it is the oldest that get evicted.
  const others = await pool.query(
    `SELECT * FROM (
       SELECT ${cols}, updated_at FROM credential_attempt_buckets
        WHERE scope <> 'target' AND window_start + window_ms > $1
        ORDER BY updated_at DESC
        LIMIT 200000
     ) recent ORDER BY updated_at ASC`,
    [now]
  );
  const rows = [...others.rows, ...targets.rows];
  const restored = credentialLimiter.load(rows.map((row) => ({
    id: row.id, rule: row.rule, scope: row.scope, count: row.count, version: row.version,
    windowStart: Number(row.windowStart), windowMs: Number(row.windowMs),
  })));
  console.log("credential_attempts_loaded", JSON.stringify({ rows: rows.length, restored }));
}
setInterval(() => {
  credentialLimiter.sweep();
  pool.query("DELETE FROM credential_attempt_buckets WHERE window_start + window_ms <= $1", [Date.now()])
    .catch((err) => console.error("credential_attempts_sweep_failed", { code: err && err.code }));
}, 5 * 60 * 1000).unref();
// Render stops the process with SIGTERM (deploys, spin-down). Write what is
// pending first, with a short deadline so shutdown is never held hostage.
process.once("SIGTERM", () => {
  const deadline = new Promise((resolve) => setTimeout(resolve, 3000).unref());
  Promise.race([flushCredentialAttempts().catch(() => {}), deadline]).finally(() => process.exit(0));
});

// A target is one credential. The owner password is a sentinel that is not a
// string, and participants are namespaced ("pin:<id>"), so no participant id
// a writer chooses (say, "owner") can ever stand for the admin password.
const OWNER_TARGET = Object.freeze({ credential: "owner" });
// The platform password (Panel de plataforma) is its own credential in its
// own scope, which no quiniela slug can equal (slugs are [a-z0-9-]).
const PLATFORM_TARGET = Object.freeze({ credential: "platform" });
const PLATFORM_SCOPE = "__platform__";
function targetKey(target) {
  if (target === OWNER_TARGET) return "owner";
  if (target === PLATFORM_TARGET) return "platform";
  return "pin:" + String(target);
}
// Which version of a credential an attempt is against. Each new PIN or admin
// password gets its own budget (the scrypt string changes on every set), so a
// credential under attack can be recovered by resetting it; the attacker has
// to start over against the new one.
//
// Keyed with the server secret, and only ever over a scrypt hash: the
// attempt counters are persisted (credentialAttempts.js), and a fast digest
// of a plaintext credential (a legacy PIN, the PLATFORM_PASSWORD env
// bootstrap) would hand anyone reading that table a fast offline check. A
// plaintext credential is first run through scrypt (once per process per
// value, memoized), so rotating PLATFORM_PASSWORD still yields a fresh budget
// while exposing no more than a hashed password already does.
const plainCredentialVersions = new Map();
function credentialVersion(stored) {
  let material = String(stored);
  if (!isHashed(stored)) {
    let v = plainCredentialVersions.get(material);
    if (!v) {
      const salt = crypto.createHmac("sha256", sessionSecret).update("plain-credential-version-salt").digest("hex").slice(0, 32);
      v = "plain$" + crypto.scryptSync(material, salt, 32).toString("hex");
      if (plainCredentialVersions.size > 1000) plainCredentialVersions.clear();
      plainCredentialVersions.set(material, v);
    }
    material = v;
  }
  return crypto.createHmac("sha256", sessionSecret).update("credential-version\0" + material).digest("hex").slice(0, 16);
}
// The participant a header PIN claims to be, or null when the header carries
// the admin password.
function boundParticipantId(req) {
  const raw = req && typeof req.get === "function" ? req.get("x-qracks-participant") : null;
  return raw ? String(raw) : null;
}

// Trusted device: a browser that has already proven a credential gets a
// signed HttpOnly cookie naming it, so an attack on that credential can't lock
// its owner out of the devices they already use (credentialAttempts.js). It
// only changes which attempt budget applies; it never authenticates anything.
// Each entry names ONE VERSION of one credential ("pin:<id>@<version>",
// "owner@<version>"; the version is credentialVersion() of the stored hash).
// The server compares it with the credential as stored NOW, so changing or
// resetting a PIN or password ends the trust earned with the old one, on the
// server, with nothing to revoke: cookies collected while the old value was
// known are ordinary browsers again. Saving the same value keeps the hash,
// the version and the trust. v3: a v2 token (unversioned entries) is simply
// not recognised.
const TRUSTED_DEVICE_PURPOSE = "trusted_device_v3";
const TRUSTED_DEVICE_MAX_TARGETS = 8;
function trustedEntry(tKey, version) {
  return tKey + "@" + version;
}
function trustedDeviceCookieName(slug) {
  return "qracks_trust_" + (slug || "_root");
}
function readTrustedDevice(req, slug) {
  if (!req || !req.headers) return null;
  if (req.qzTrustedDevice && req.qzTrustedDevice.slug === (slug || "_root")) return req.qzTrustedDevice.token;
  const raw = parseCookies(req.headers.cookie || "")[trustedDeviceCookieName(slug)];
  const token = raw ? verifySessionToken(raw) : null;
  const ok = token && token.purpose === TRUSTED_DEVICE_PURPOSE && token.slug === (slug || "_root")
    && typeof token.id === "string" && Array.isArray(token.targets)
    && Number.isFinite(token.issuedAt) && Date.now() - token.issuedAt <= SESSION_TOKEN_MAX_AGE_MS;
  req.qzTrustedDevice = { slug: slug || "_root", token: ok ? token : null };
  return ok ? token : null;
}
// `stored` is the credential as stored right after it was proven (or set):
// the trust is for that version only.
function trustDevice(req, res, slug, target, stored) {
  if (!stored) return;
  const current = readTrustedDevice(req, slug);
  const key = targetKey(target);
  // One entry per credential: the new version replaces any older one.
  const targets = (current ? current.targets : []).filter((t) => String(t).slice(0, String(t).lastIndexOf("@")) !== key);
  targets.push(trustedEntry(key, credentialVersion(stored)));
  const token = {
    purpose: TRUSTED_DEVICE_PURPOSE,
    slug: slug || "_root",
    id: current ? current.id : crypto.randomBytes(12).toString("hex"),
    targets: targets.slice(-TRUSTED_DEVICE_MAX_TARGETS),
    issuedAt: Date.now()
  };
  res.cookie(trustedDeviceCookieName(slug), signSessionToken(token), SESSION_COOKIE_OPTIONS);
  req.qzTrustedDevice = { slug: token.slug, token };
}

function credentialContext(req, slug, target, plain, stored) {
  if (!req.qzCredentialContexts) req.qzCredentialContexts = new Map();
  const quiniela = slug || "_root";
  const tKey = targetKey(target);
  const version = credentialVersion(stored);
  const key = quiniela + "\0" + tKey + "@" + version + "\0" + plain;
  let ctx = req.qzCredentialContexts.get(key);
  if (ctx) return ctx;
  // Trust is for this version of the credential only (see trustDevice).
  const device = readTrustedDevice(req, slug);
  const trustedDeviceId = device && device.targets.includes(trustedEntry(tKey, version)) ? device.id : null;
  // No success, however it was sent, resets the credential's wait
  // (credentialAttempts.js): an attacker's budget never grows with the
  // owner's logins.
  const attempt = credentialLimiter.begin({ ip: requestClientIp(req), quiniela, target: tKey, version, value: plain, trustedDeviceId });
  ctx = { blocked: attempt.blocked, matched: false, memo: new Map() };
  req.qzCredentialContexts.set(key, ctx);
  if (attempt.blocked) {
    req.qzCredentialThrottled = true;
    req.qzCredentialRetryAfterMs = Math.max(req.qzCredentialRetryAfterMs || 0, attempt.retryAfterMs);
  } else if (req.res) {
    // 'close' also fires for a client that hangs up mid-request; the attempt
    // stays counted unless it matched before that.
    const settle = () => attempt.settle(ctx.matched);
    req.res.once("finish", settle);
    req.res.once("close", settle);
  } else {
    attempt.settle(false);
  }
  return ctx;
}
// verifyPassword() for a credential the CALLER supplied, against ONE target.
// No value, or nothing stored to compare with, is not an attempt. While
// throttled, supplied credentials simply don't match; session cookies are
// unaffected.
function checkCredential(req, slug, target, plain, stored) {
  // A JSON body can carry an array or object where a string belongs;
  // String(["x"]) === "x", so only strings (and numbers) count as a credential.
  if (plain != null && typeof plain !== "string" && typeof plain !== "number") return false;
  const value = plain == null ? "" : String(plain);
  if (!value || !stored) return false;
  if (!req) return verifyPassword(value, stored);
  const ctx = credentialContext(req, slug, target, value, stored);
  if (ctx.blocked) return false;
  if (ctx.memo.has(stored)) return ctx.memo.get(stored);
  const ok = verifyPassword(value, stored);
  ctx.memo.set(stored, ok);
  if (ok) ctx.matched = true;
  return ok;
}
// The X-Qracks-Auth header as the admin password: only when it is NOT bound
// to a participant.
function headerIsOwnerPassword(req, slug, value) {
  if (!req || boundParticipantId(req)) return false;
  const stored = value && value.settings ? value.settings.ownerPassword : null;
  return checkCredential(req, slug, OWNER_TARGET, req.get("x-qracks-auth") || "", stored);
}
// The X-Qracks-Platform-Auth header (or verify-platform's body) as the
// platform password, under the same failed-attempt limits.
function checkPlatformCredential(req, plain, stored) {
  return checkCredential(req, PLATFORM_SCOPE, PLATFORM_TARGET, plain, stored);
}
// For routes whose whole job is checking a credential: when the limit is what
// made it fail, say so (429 + Retry-After) instead of "wrong PIN".
// The wait is also in the body (retryAfterSeconds) so the screen can say
// "intenta de nuevo en N min" without reading headers.
function sendIfCredentialThrottled(req, res) {
  if (!req.qzCredentialThrottled) return false;
  const retryAfterSeconds = Math.max(1, Math.ceil((req.qzCredentialRetryAfterMs || 0) / 1000));
  res.set("Retry-After", String(retryAfterSeconds));
  res.status(429).json({ error: "too_many_attempts", retryAfterSeconds });
  return true;
}

function isAuthenticatedAsParticipantReq(req, slug, participant) {
  if (participant && participant.pin && boundParticipantId(req) === participant.id
    && checkCredential(req, slug, participant.id, req.get("x-qracks-auth") || "", participant.pin)) return true;
  const session = readSessionFromCookie(req, slug);
  if (!session || !participant) return false;
  return session.participantId === participant.id && session.pinFp === pinFingerprint(participant.pin);
}

// MON-003. Una sola definición del path del webhook: la usan el montaje del
// parser crudo y el handler, y si divergieran el handler recibiría un cuerpo
// ya parseado y ninguna firma verificaría jamás.
const STRIPE_WEBHOOK_PATH = stripeAdapter.WEBHOOK_PATH;

// ==========================================================================
// MON-003 Correction 10 — el estado de Payments, UNA vez y para todos.
//
// Se evalúa el entorno al arrancar (el entorno no cambia sin reiniciar) y se
// completa, en segundo plano, con lo que el proveedor diga de la clave. /plan,
// /checkout, el webhook, la reconciliación, el log de arranque y el diagnóstico
// del Panel de Plataforma leen TODOS de aquí: no hay otra interpretación.
// ==========================================================================
const PAYMENTS_ASSESSED = stripeAdapter.assessReadiness(process.env);
const PAYMENTS_RUNTIME = {
  assessed: PAYMENTS_ASSESSED,
  // Sólo se pregunta al proveedor cuando el entorno está completo.
  provider: { status: PAYMENTS_ASSESSED.state === stripeAdapter.PAYMENTS_STATE.READY ? "pending" : "skipped",
    livemode: null, checkedAt: null },
  webhook: { verified: 0, rejected: 0, lastVerifiedAt: null, lastRejectedAt: null, lastRejectReason: null },
};
function paymentsReadiness() {
  return stripeAdapter.combineReadiness(PAYMENTS_RUNTIME.assessed, PAYMENTS_RUNTIME.provider);
}
// Lo que se puede decir en voz alta: estado, qué falta, modo, host y la URL del
// webhook. Nunca un valor de credencial.
function paymentsDiagnostic() {
  const r = paymentsReadiness();
  return {
    state: r.state, problems: r.problems, warnings: r.warnings, mode: r.mode,
    host: r.host, returnBase: r.baseUrl, webhookUrl: r.webhookUrl,
    apiVersion: stripeAdapter.STRIPE_API_VERSION,
    events: stripeAdapter.HANDLED_EVENTS,
    provider: { status: PAYMENTS_RUNTIME.provider.status, checkedAt: PAYMENTS_RUNTIME.provider.checkedAt },
    webhook: { ...PAYMENTS_RUNTIME.webhook },
  };
}
function logPaymentsReadiness(when) {
  const d = paymentsDiagnostic();
  const line = JSON.stringify({ when, state: d.state, mode: d.mode, host: d.host, webhookUrl: d.webhookUrl,
    apiVersion: d.apiVersion, provider: d.provider.status, problems: d.problems, warnings: d.warnings });
  if (d.state === "misconfigured") console.error("PAYMENTS MISCONFIGURED " + line);
  else console.log("payments_readiness " + line);
}
// Se hace ANTES de abrir el puerto, para que la línea de arranque sea la
// definitiva: un "ready" que un segundo después pasa a "misconfigured" es justo
// la clase de sorpresa que esto existe para evitar. La consulta tiene su propio
// timeout; si el proveedor no contesta, se arranca igual (READY con aviso).
async function checkPaymentsProvider() {
  if (PAYMENTS_RUNTIME.assessed.state !== stripeAdapter.PAYMENTS_STATE.READY) {
    PAYMENTS_RUNTIME.provider = { status: "skipped", livemode: null, checkedAt: null };
    return;
  }
  const r = await stripeAdapter.verifyCredentials().catch(() => ({ status: "unreachable", livemode: null }));
  PAYMENTS_RUNTIME.provider = { status: r.status, livemode: r.livemode, checkedAt: new Date().toISOString() };
}

const app = express();
// Kept for req.protocol / req.secure (X-Forwarded-Proto from Render's proxy).
// It is NOT what attempt limits key on: on Render, req.ip under this setting
// is the right-most X-Forwarded-For entry, an address inside Render shared by
// everyone. Limits use requestClientIp() (clientIp.js) instead.
app.set("trust proxy", 1);

// Which network a request comes from (see clientIp.js). Computed once per
// request; the source is fixed at boot.
const CLIENT_IP_SOURCE = clientIp.resolveSource(process.env);
console.log("client_ip_source", JSON.stringify({ source: CLIENT_IP_SOURCE.kind, hops: CLIENT_IP_SOURCE.hops || null }));
function requestClientIp(req) {
  if (!req.qzClientIp) req.qzClientIp = clientIp.clientIpInfo(req, CLIENT_IP_SOURCE);
  return req.qzClientIp.ip;
}

// ---------- MON-003: el cuerpo CRUDO del webhook de Stripe ----------
//
// Va aquí arriba, antes del express.json() global, y el orden no es estético:
// verificar la firma de Stripe exige el cuerpo EXACTO tal y como llegó. En
// cuanto express.json() lo parsea, el original se pierde, y volver a
// serializarlo produce bytes distintos (espaciado, orden de claves, escapes)
// aunque el contenido sea el mismo. Firmar eso es firmar otra cosa.
//
// El alcance es esta ruta y sólo esta ruta: `express.raw` con un path exacto
// no toca el parsing del resto de la API, que sigue siendo JSON como siempre.
// El límite es pequeño a propósito — un evento de Stripe son unos pocos KB, y
// no hay razón para aceptar 3 MB en un endpoint sin autenticar.
app.post(STRIPE_WEBHOOK_PATH, express.raw({ type: "application/json", limit: "1mb" }));

app.use(express.json({ limit: "3mb" }));
// Every /api/* response is dynamic and often filtered per requester (draft
// results, open-round picks, platform-only fields) — never safe to cache,
// so this is explicit rather than left to whatever a browser/proxy defaults to.
app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false },
  // Explicit instead of relying on pg's defaults, so this is a deliberate,
  // documented choice rather than an implicit one. PG_POOL_MAX is optional —
  // only set it in Render if this default ever needs tuning for a specific
  // Postgres provider's own connection limit (e.g. Supabase's pooler).
  max: Number(process.env.PG_POOL_MAX) || 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000
});

async function ensureTable() {
  // Failed-credential counters (credentialAttempts.js). Ids are keyed hashes:
  // the table holds no IP address, quiniela, participant or credential.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS credential_attempt_buckets (
      id TEXT PRIMARY KEY,
      rule TEXT NOT NULL,
      scope TEXT NOT NULL,
      window_start BIGINT NOT NULL,
      window_ms BIGINT NOT NULL,
      count INTEGER NOT NULL,
      version TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // Same posture as kv / analytics_events (docs/security/sec-002-hardening.sql):
  // only this server, which owns the table, may touch it. With RLS on and no
  // policy, Supabase's anon/authenticated API roles see nothing.
  await pool.query(`ALTER TABLE credential_attempt_buckets ENABLE ROW LEVEL SECURITY`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // Seeded once so create/migrate can take a real row lock on it (SELECT ... FOR
  // UPDATE) from the very first request onward, instead of racing on an INSERT.
  await pool.query(
    `INSERT INTO kv (key, value, updated_at) VALUES ('platform_index', '{"quinielas":[]}'::jsonb, now())
     ON CONFLICT (key) DO NOTHING`
  );
  // AUTO-004: Sports Data health singleton — a real row from the start
  // (never absent) so the platform endpoint never has to special-case "no
  // row yet" vs. "row exists but nothing recorded" as two different shapes.
  // lastOutcome:null is what the frontend reads as UNKNOWN — never invented
  // as OK just because the row exists.
  await pool.query(
    `INSERT INTO kv (key, value, updated_at) VALUES ('sports_data_health', $1::jsonb, now())
     ON CONFLICT (key) DO NOTHING`,
    [JSON.stringify({
      lastAttemptAt: null, lastSuccessAt: null, lastFailureAt: null,
      lastOutcome: null, lastReliabilityState: null, lastOperation: null,
      provider: null, statusCode: null,
    })]
  );
  // Session-signing secret — generated once, reused forever after. Stored in
  // the DB (not an env var) so nothing new has to be configured in Render.
  await pool.query(
    `INSERT INTO kv (key, value, updated_at) VALUES ('__session_secret__', $1::jsonb, now())
     ON CONFLICT (key) DO NOTHING`,
    [JSON.stringify(crypto.randomBytes(32).toString("hex"))]
  );
  const secretRow = await pool.query("SELECT value FROM kv WHERE key = '__session_secret__'");
  sessionSecret = secretRow.rows[0].value;

  // HOTFIX-001 backfill. Every quiniela meta row written from now on carries a
  // server-owned board revision; the ones that already exist do not, and until
  // they do their Admin is in the one state this protocol must never produce —
  // no revision to have seen, so no way to prove they saw it. Stamping them at
  // 0 costs one UPDATE per boot after the first and makes the protection
  // effective for existing data immediately, instead of one write later.
  // jsonb_set with create_missing=true only touches rows that lack the key, and
  // `WHERE NOT ... ? 'roundsRevision'` makes reboots after the first a no-op.
  await pool.query(`
    UPDATE kv
       SET value = jsonb_set(value, '{roundsRevision}', '0'::jsonb, true)
     WHERE (key = 'quiniela_meta_v1' OR key LIKE 'quiniela:%:meta')
       AND jsonb_typeof(value) = 'object'
       AND NOT (value ? 'roundsRevision')
  `);
  // MS2: the questions' revision, backfilled the same way (betsConcurrency.js).
  await pool.query(`
    UPDATE kv
       SET value = jsonb_set(value, '{betsRevision}', '0'::jsonb, true)
     WHERE (key = 'quiniela_meta_v1' OR key LIKE 'quiniela:%:meta')
       AND jsonb_typeof(value) = 'object'
       AND NOT (value ? 'betsRevision')
  `);

  // Growth Loop funnel events — a plain table (not the kv blob store) since
  // this grows by appending rows, and needs to stay simply queryable
  // (SELECT * FROM analytics_events ORDER BY created_at DESC) without a
  // dashboard. No PII beyond an anonymous device id and whatever participant
  // id was already public within that quiniela.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS analytics_events (
      id SERIAL PRIMARY KEY,
      event_name TEXT NOT NULL,
      competition_slug TEXT,
      participant_id TEXT,
      is_new_user BOOLEAN,
      device_id TEXT,
      source TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // No query filters by this yet (today it's just SELECT * for a manual look),
  // but once one does — e.g. a single quiniela's own funnel — this is what
  // keeps that from becoming a full table scan as the table grows.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_analytics_events_competition_slug
    ON analytics_events (competition_slug);
  `);
  // Sprint 14.4 — el nuevo endpoint de lectura (/api/platform-analytics)
  // agrupa por event_name y filtra por created_at en 3 ventanas (7d/30d/total)
  // en una sola consulta. Sin este índice compuesto, eso escanea la tabla
  // completa cada vez que alguien abre /panel-plataforma.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_analytics_events_event_name_created
    ON analytics_events (event_name, created_at);
  `);

  // MON-001B: commercial_config — the dynamic, server-side SSOT for
  // pricing/limits. Seeded once from the code-level defaults; every read
  // after this happens against this row, never against the constants in
  // planLimits.js directly, so Panel Plataforma editing this row is a
  // real, immediate, no-deploy change everywhere that reads it.
  await pool.query(
    `INSERT INTO kv (key, value, updated_at) VALUES ('commercial_config', $1::jsonb, now())
     ON CONFLICT (key) DO NOTHING`,
    [JSON.stringify(DEFAULT_COMMERCIAL_CONFIG)]
  );

  // MON-001B: grandfathering migration. Idempotent, safe to run on every
  // boot (which it does — this whole function runs at startup): any
  // platform_index entry that doesn't yet have an `entitlement` gets one
  // stamped, explicitly marking it as pre-existing/grandfathered rather
  // than leaving it silently un-enforceable (MON-001A's mistake — missing
  // data must never mean "unlimited" as an accident of absence). A
  // pre-existing `exempt:true` flag is preserved as the REASON for the
  // grandfathered entitlement (still auditable — visible in the
  // entitlement itself, not lost), rather than continuing to be its own
  // separate silent bypass mechanism going forward. This makes "missing
  // entitlement" structurally impossible by the time any request can be
  // handled, which is what lets enforcement fail CLOSED (see
  // planLimits.js) without being able to break a real, already-existing
  // quiniela that simply hasn't been touched by this migration in a
  // given deploy cycle — it always has by the time this function returns.
  const idxRow = await pool.query("SELECT value FROM kv WHERE key = 'platform_index'");
  const idx = idxRow.rows[0] ? idxRow.rows[0].value : { quinielas: [] };
  let migrated = false;
  (idx.quinielas || []).forEach((entry) => {
    if (!entry.entitlement) {
      entry.entitlement = buildGrandfatheredEntitlement(new Date().toISOString(), {
        reason: entry.exempt
          ? "Migrated from legacy exempt:true flag."
          : "Existed before commercial enforcement shipped — preserved as-is.",
      });
      entry.entitlementHistory = [{ action: "grant", entitlement: entry.entitlement, at: entry.entitlement.grantedAt }];
      entry.lifecycleRoundsConsumed = 0;
      entry.lifecycleConsumedRoundIds = [];
      migrated = true;
    }

    // MON-002C: give every existing quiniela its FIRST tournament cycle.
    //
    // Conservative by construction, which is what a migration touching money
    // has to be. Whatever a quiniela is playing right now becomes cycle 1, so:
    //
    //   - a Plus already bought keeps covering exactly what it was covering,
    //     because that IS cycle 1 — no right is lost;
    //   - and it covers nothing else, because a second edition would be a
    //     cycle this purchase is not stamped for — no right is invented;
    //   - every round already published is attributed to cycle 1, so the
    //     budget picture does not change and old rounds can never spend a
    //     later cycle's allowance.
    //
    // Idempotent: an entry that already has a scope is left completely alone,
    // so running this on every boot converges after the first one.
    if (!entry.tournamentScope || !tournamentScope.isUsableScopeId(entry.tournamentScope.id)) {
      const boundIdentity = entry.entitlement && entry.entitlement.competitionIdentity;
      // The league id is the first half of the legacy "leagueId:season"
      // identity. It is read only to LABEL the cycle; the id itself comes
      // from the scope builder, never from the provider string.
      const legacyLeagueId = typeof boundIdentity === "string" && boundIdentity.includes(":")
        ? boundIdentity.split(":")[0] : null;
      const legacySeason = typeof boundIdentity === "string" && boundIdentity.includes(":")
        ? boundIdentity.slice(boundIdentity.indexOf(":") + 1) : null;
      entry.tournamentScope = tournamentScope.buildInitialScope({
        sportKey: "football",
        provider: legacyLeagueId ? "thesportsdb" : null,
        competitionId: legacyLeagueId,
        providerSeasonId: legacySeason,
        startedAt: entry.createdAt || new Date().toISOString(),
      });
      // A cycle we did not start and cannot ask a provider about is exactly
      // the case UNKNOWN exists for. It is never ENDED by assumption.
      entry.tournamentScope.lifecycle = tournamentScope.LIFECYCLE.UNKNOWN;
      entry.scopeHistory = Array.isArray(entry.scopeHistory) ? entry.scopeHistory : [];
      migrated = true;
    }

    const scopeId = entry.tournamentScope.id;
    // Everything published so far belongs to cycle 1.
    if (!entry.consumedRoundIdsByScope || typeof entry.consumedRoundIdsByScope !== "object" || Array.isArray(entry.consumedRoundIdsByScope)) {
      entry.consumedRoundIdsByScope = {
        [scopeId]: Array.isArray(entry.lifecycleConsumedRoundIds) ? entry.lifecycleConsumedRoundIds.map(String) : [],
      };
      migrated = true;
    }
    // Stamp the cycle onto the entitlement and onto every purchase in the
    // history, so "which tournament was this bought for" stops depending on
    // the un-stamped fallback.
    if (entry.entitlement && !entitlementScopeId(entry.entitlement)) {
      entry.entitlement.scopeId = scopeId;
      migrated = true;
    }
    (Array.isArray(entry.entitlementHistory) ? entry.entitlementHistory : []).forEach((h) => {
      if (h && h.entitlement && !entitlementScopeId(h.entitlement)) {
        h.entitlement.scopeId = scopeId;
        migrated = true;
      }
    });
  });
  if (migrated) {
    await pool.query(
      "UPDATE kv SET value = $1::jsonb, updated_at = now() WHERE key = 'platform_index'",
      [JSON.stringify(idx)]
    );
    console.error(`MON-001B/MON-002C migration: ${idx.quinielas.length} platform_index entries now carry an entitlement and a tournament cycle`);
  }
}

async function getRow(key, client) {
  const q = client || pool;
  const r = await q.query("SELECT value FROM kv WHERE key = $1", [key]);
  return r.rows.length ? r.rows[0].value : null;
}
// Locks the row for the rest of the transaction, so a second concurrent
// transaction reading the same key has to wait its turn instead of both
// reading a stale snapshot and one silently overwriting the other's change.
async function getRowLocked(key, client) {
  const r = await client.query("SELECT value FROM kv WHERE key = $1 FOR UPDATE", [key]);
  return r.rows.length ? r.rows[0].value : null;
}
async function putRow(key, value, client) {
  const q = client || pool;
  await q.query(
    `INSERT INTO kv (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, JSON.stringify(value)]
  );
}

// ---------- rate limiting for the endpoints that check a secret ----------
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const RATE_LIMIT_MAX = 40; // attempts per window, per IP+endpoint
const rateBuckets = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) {
    if (now - bucket.windowStart > RATE_LIMIT_WINDOW_MS) rateBuckets.delete(key);
  }
}, RATE_LIMIT_WINDOW_MS).unref();

function rateLimit(name) {
  return (req, res, next) => {
    const ip = requestClientIp(req);
    const bucketKey = name + ":" + ip;
    const now = Date.now();
    let bucket = rateBuckets.get(bucketKey);
    if (!bucket || now - bucket.windowStart > RATE_LIMIT_WINDOW_MS) {
      bucket = { count: 0, windowStart: now };
      rateBuckets.delete(bucketKey);
      rateBuckets.set(bucketKey, bucket);
      // Keyed per real client now (clientIp.js), so bounded: past the cap the
      // oldest window is dropped.
      if (rateBuckets.size > 100000) rateBuckets.delete(rateBuckets.keys().next().value);
    }
    bucket.count++;
    if (bucket.count > RATE_LIMIT_MAX) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.windowStart + RATE_LIMIT_WINDOW_MS - now) / 1000));
      res.set("Retry-After", String(retryAfterSeconds));
      return res.status(429).json({ error: "too_many_attempts", retryAfterSeconds });
    }
    next();
  };
}

// ---------- key classification ----------
// Only these exact keys/patterns are recognized. Anything else is rejected —
// the generic store/read/delete endpoints are for QRACKS's own data shapes,
// not an arbitrary key-value bucket anyone can stash unrelated things in.
const PLATFORM_KEYS = new Set(["platform_settings", "platform_index", "platform_payment_log", "commercial_config", "platform_payment_intents"]);
// MON-003 Correction 08. Filas que SOLO escribe el servidor. `platform_payment_intents`
// entró en PLATFORM_KEYS para que la plataforma pudiera LEERLA, y con ello quedó
// también escribible y borrable por el endpoint genérico — con la contraseña de
// plataforma bastaba para reescribir compras, intentos y pruebas de identidad, o
// para borrarlos. Esa fila ES la barrera contra el doble cobro: borrar un intento
// es olvidar la única ventana donde encontrar su sesión, y fabricar una prueba es
// autorizar una identidad nueva encima de una que cobra. Ninguna pantalla la
// escribe; sólo el servidor, bajo su candado.
const SERVER_OWNED_KEYS = new Set(["platform_payment_intents"]);

function classifyKey(key) {
  if (PLATFORM_KEYS.has(key)) return { kind: "platform" };
  if (key === "quiniela_meta_v1") return { kind: "quiniela-meta", metaKey: "quiniela_meta_v1" };
  let m = key.match(/^quiniela:([a-z0-9-]{1,60}):meta$/);
  if (m) return { kind: "quiniela-meta", metaKey: key, slug: m[1] };
  m = key.match(/^quiniela_picks_([a-z0-9_]{1,60})_v1$/i);
  if (m) return { kind: "picks", metaKey: "quiniela_meta_v1", participantId: m[1] };
  m = key.match(/^quiniela:([a-z0-9-]{1,60}):picks:([a-z0-9_]{1,60})$/i);
  if (m) return { kind: "picks", metaKey: `quiniela:${m[1]}:meta`, participantId: m[2], slug: m[1] };
  return { kind: "other" };
}

// ---------- secret stripping for reads ----------
function stripQuinielaSecrets(value, isAdminOrOwner, selfParticipantId) {
  const clone = JSON.parse(JSON.stringify(value));
  // Whether an admin password exists, never the password: the screens need it
  // to know whether publishing asks for one first (onboarding B).
  clone.ownerPasswordSet = !!(clone.settings && clone.settings.ownerPassword);
  if (clone.settings && "ownerPassword" in clone.settings) {
    delete clone.settings.ownerPassword;
  }
  // HOTFIX: el registro de correcciones de reglas de liguilla es auditoría del
  // admin; participantes y lecturas sin credencial no lo reciben.
  if (!isAdminOrOwner) delete clone.liguillaRulesHistory;
  if (Array.isArray(clone.participants)) {
    clone.participants.forEach((p) => {
      if ("pin" in p) {
        p.hasPin = !!p.pin;
        delete p.pin;
      }
      // A temporada-scope custom bet answer is a prediction, same spirit as a
      // match pick — it shouldn't be readable by the rest of the group before
      // it's graded, only by the person who wrote it (or an admin/owner, who
      // needs to see it to grade it). `.correct` always stays, though — every
      // participant's standings total depends on knowing whether everyone
      // else's answer was right, not on seeing what they guessed.
      // MS2 · D4 (Technical QA, heredado de main): la respuesta del «goleador»
      // de antes (golScorerGuess) es la misma clase de predicción y nunca se
      // enmascaraba. Sólo la ve su autor o un admin; el acierto
      // (golScorerCorrect) se queda, como `.correct`.
      if (!isAdminOrOwner && p.id !== selfParticipantId && "golScorerGuess" in p) delete p.golScorerGuess;
      if (!isAdminOrOwner && p.id !== selfParticipantId && p.customBetAnswers) {
        const masked = {};
        Object.keys(p.customBetAnswers).forEach((betId) => {
          const ans = p.customBetAnswers[betId] || {};
          masked[betId] = { correct: ans.correct === true ? true : (ans.correct === false ? false : null) };
        });
        p.customBetAnswers = masked;
      }
    });
  }
  // MS2 · D4: the same rule for the answers archived with a past tournament.
  if (!isAdminOrOwner && Array.isArray(clone.pastTournaments)) {
    const maskAnswer = (ans) => ({ correct: ans && ans.correct === true ? true : (ans && ans.correct === false ? false : null) });
    // { participantId: { betId: { guess, correct } } }
    const maskByBet = (byPerson) => {
      if (!byPerson || typeof byPerson !== "object") return byPerson;
      const out = {};
      Object.keys(byPerson).forEach((pid) => {
        const answers = byPerson[pid] || {};
        if (pid === selfParticipantId) { out[pid] = answers; return; }
        const masked = {};
        Object.keys(answers).forEach((betId) => { masked[betId] = maskAnswer(answers[betId]); });
        out[pid] = masked;
      });
      return out;
    };
    // { participantId: { guess, correct } } (el «goleador» de antes)
    const maskFlat = (byPerson) => {
      if (!byPerson || typeof byPerson !== "object") return byPerson;
      const out = {};
      Object.keys(byPerson).forEach((pid) => { out[pid] = pid === selfParticipantId ? byPerson[pid] : maskAnswer(byPerson[pid]); });
      return out;
    };
    clone.pastTournaments.forEach((t) => {
      if (!t || typeof t !== "object") return;
      if (t.betAnswers) t.betAnswers = maskByBet(t.betAnswers);
      if (t.legacyScorerBet && t.legacyScorerBet.answers) t.legacyScorerBet.answers = maskFlat(t.legacyScorerBet.answers);
      // P2-C: los borradores de resultados (una corrección sin publicar) de
      // una jornada archivada son del admin, igual que en las activas (abajo).
      // El resultado oficial (results/resultsPublished) y lo demás se quedan.
      if (Array.isArray(t.rounds)) t.rounds.forEach((r) => {
        if (r && typeof r === "object") { delete r.draftResults; delete r.draftScores; delete r.draftMatchStatus; }
      });
    });
  }
  if (!isAdminOrOwner && Array.isArray(clone.rounds)) {
    // Draft/pending-correction results are for the admin's eyes only, until
    // they're actually published — same rule whether it's a brand-new round
    // being captured for the first time or a correction to one that's already
    // live (which keeps its old, real `results` untouched and visible the
    // whole time this is happening).
    clone.rounds.forEach((r) => { delete r.draftResults; delete r.draftScores; delete r.draftMatchStatus; });
    // AUTO-001 HOTFIX (BUG 2): defense in depth — the frontend's own
    // visibleRounds() already hides published:false rounds from
    // participants, but that's UI, not a real barrier. A non-admin/owner
    // must never even RECEIVE an unpublished round's data over the wire in
    // the first place. published === undefined (legacy rounds) stays
    // visible, same as always.
    clone.rounds = clone.rounds.filter((r) => r.published !== false);
    // DATA-004C. Los fixtures en staging son fase final IMPORTADA Y NO
    // PUBLICADA: exactamente la misma clase de información que las jornadas
    // preparadas que la línea de arriba oculta. Un participante no debe
    // recibirlos por el cable, ni siquiera para ignorarlos en pantalla.
    delete clone.stagedFixtures;
    // HOTFIX-001. This copy of the board is DELIBERATELY incomplete, so it must
    // never be usable as proof of having seen the real one. Dropping the
    // revision means a write built from a participant's view can only ever be
    // judged as "did not say which board it saw" — refused if it proposes a
    // different board, which is precisely what a filtered echo would be.
    delete clone.roundsRevision;
    delete clone.betsRevision;
  }
  return clone;
}
// Used only for GET — is this request proven to be the quiniela's own admin
// or owner (PIN or password, header or session cookie — same rules as writes)?
function isRequestAdminOrOwner(req, slug, value) {
  if (headerIsOwnerPassword(req, slug, value)) return true;
  return (value && value.participants || []).some(
    (p) => p.isAdmin && p.pin && isAuthenticatedAsParticipantReq(req, slug, p)
  );
}
// Which participant (if any) is this request authenticated as, by their own
// PIN or session — needed so stripQuinielaSecrets can still show someone
// their own custom bet guesses while hiding everyone else's.
function requestSelfParticipantId(req, slug, value) {
  if (!value || !Array.isArray(value.participants)) return null;
  const found = value.participants.find((p) => isAuthenticatedAsParticipantReq(req, slug, p));
  return found ? found.id : null;
}
// MON-002B: a whitelist, not a blacklist. This used to return the whole row
// minus the password, to anybody, with no authentication — which meant
// depositInfo went out too: the platform's own bank, CLABE and account
// holder, readable by anyone who asked, with the slugs to ask about
// available from the public platform_index projection right next door.
// Nothing in platform_settings is public any more, so the public shape is
// empty and stays empty as fields are added; the dashboard reads the real
// row with the platform password, as it should always have.
function stripPlatformSecrets(value, isPlatformAuthed) {
  if (!isPlatformAuthed) return {};
  const clone = JSON.parse(JSON.stringify(value));
  // The password hash never leaves the server, authenticated or not.
  if ("dashboardPassword" in clone) delete clone.dashboardPassword;
  return clone;
}
// Public callers only get enough to render a plain list / check a slug is
// taken — nothing about contact info, payment/exemption status, or per-
// quiniela overrides. The authenticated platform dashboard gets everything.
function stripPlatformIndexForPublic(value) {
  const quinielas = Array.isArray(value.quinielas) ? value.quinielas : [];
  return { quinielas: quinielas.map((q) => ({ slug: q.slug, name: q.name })) };
}

// ---------- auth tiers ----------
function resolveMetaAuthTier(oldValue, providedOwnerAuth, providedPlatformAuth, platformHash, req, slug) {
  if (oldValue && oldValue.settings && !boundParticipantId(req)
    && checkCredential(req, slug, OWNER_TARGET, providedOwnerAuth, oldValue.settings.ownerPassword)) {
    return "owner";
  }
  if (providedPlatformAuth && checkPlatformCredential(req, providedPlatformAuth, platformHash)) {
    return "platform";
  }
  if (oldValue && (oldValue.participants || []).some(
    (p) => p.isAdmin && p.pin && req && isAuthenticatedAsParticipantReq(req, slug, p)
  )) {
    return "admin-pin";
  }
  return null;
}

// ---------- the creator of a quiniela (onboarding B) ----------
//
// A quiniela created from now on remembers who created it: `creatorId`,
// written once by create-quiniela and never by a request (see
// mergeProtectedMetaFields). It no longer asks for the admin password at
// creation; the creator sets it when publishing the first round, through
// /api/set-admin-password. Until then nobody else can take the owner's place:
// only the creator names or removes admins, nobody can remove, demote or reset
// the creator, and nothing is published.
//
// The rules of the game — name, entry fee, points per correct pick — change
// only with the admin password (or the platform), before it exists and after;
// a PIN or a session, the creator's included, keeps the stored values.
//
// A quiniela without creatorId (every one created before this) keeps its old
// rules for publishing and Ajustes by PIN. Nobody is inferred to be its
// creator. #49 · opción B: while it has no admin password it has no
// verifiable owner, so no PIN or session sets that first password, changes
// name, fee or points, or names, demotes or removes admins; Plataforma sets
// the password after verifying the organizer.
const ADMIN_PASSWORD_MIN_LENGTH = 8;
const ADMIN_PASSWORD_MAX_LENGTH = 200;
// Liguilla: la configuración de liguilla es una regla del juego más, con la
// misma protección (sprint de liguilla, H11).
const RULE_SETTINGS_FIELDS = Object.freeze(["entryFee", "pointsPerCorrectPick"]);
function creatorIdOf(value) {
  const id = value && value.creatorId;
  return typeof id === "string" && id ? id : null;
}
function hasOwnerPassword(value) {
  return !!(value && value.settings && value.settings.ownerPassword);
}
function creatorParticipant(value) {
  const id = creatorIdOf(value);
  if (!id || !Array.isArray(value.participants)) return null;
  return value.participants.find((p) => p && p.id === id) || null;
}
// The request is the creator, by their own PIN (bound header) or session.
function requestIsCreator(req, slug, value) {
  const creator = creatorParticipant(value);
  return !!(creator && creator.isAdmin && creator.pin && req && isAuthenticatedAsParticipantReq(req, slug, creator));
}
// Rounds this write would make visible that the stored row does not show.
function newlyPublishedRoundIds(oldValue, newValue) {
  const published = new Set((Array.isArray(oldValue && oldValue.rounds) ? oldValue.rounds : [])
    .filter((r) => r && r.published !== false).map((r) => r.id));
  return (Array.isArray(newValue && newValue.rounds) ? newValue.rounds : [])
    .filter((r) => r && r.published !== false && !published.has(r.id)).map((r) => r.id);
}
// MS2 · R1. A round that becomes visible in this write (a new one, or a
// prepared one that gets published) needs a deadline still ahead, judged by
// this server when the write arrives: a tab that waited (a refresh, a
// password) past the deadline must not open a round that already closed.
// Rounds that were already published (corrections, results, reopening) are
// not new publications and are never judged here. Returns the late round.
function lateNewlyPublishedRound(oldValue, newValue, nowMs) {
  const ids = new Set(newlyPublishedRoundIds(oldValue, newValue));
  if (!ids.size) return null;
  for (const r of newValue.rounds) {
    if (!r || !ids.has(r.id)) continue;
    const t = new Date(r.deadline).getTime();
    if (!Number.isFinite(t) || t <= nowMs) return r;
  }
  return null;
}
function cleanAdminPassword(value) {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  if (clean.length < ADMIN_PASSWORD_MIN_LENGTH || clean.length > ADMIN_PASSWORD_MAX_LENGTH) return null;
  return clean;
}

// { participantId: rev } — small enough to hand back on every write (a
// quiniela tops out at 50 people) and it saves the browser a refetch.
function participantRevMap(doc) {
  const out = {};
  (Array.isArray(doc && doc.participants) ? doc.participants : []).forEach((p) => {
    if (p && p.id != null) out[p.id] = readParticipantRev(p);
  });
  return out;
}

// MON-002C. Names that mean something specific in platform_index, and
// nothing at all here.
//
// A quiniela's meta document is owner-writable by design, so a determined
// owner can store whatever they like in it. What they must not be able to do
// is store a decoy: a key called `tournamentScope` sitting in meta is inert
// today (every commercial decision reads the locked platform_index row, and
// the probe proves an owner writing one cannot move their cycle), but it is
// exactly the kind of thing a future reader mistakes for the authority. So
// the names are refused at the door rather than left lying around looking
// official. This is hygiene, not enforcement — enforcement is that these
// fields are never read from here in the first place.
const META_RESERVED_COMMERCIAL_FIELDS = Object.freeze([
  "tournamentScope", "scopeHistory", "consumedRoundIdsByScope", "resultsRoundIdsByScope",
  "entitlement", "entitlementHistory",
  "lifecycleConsumedRoundIds", "lifecycleRoundsConsumed",
  "lastClose",
]);

// HOTFIX-001. The ONE call every meta write path makes before persisting.
// stampMetaRevisions() already carried the participant revisions; the board now
// travels with it, so a path cannot pick up one protection and quietly miss the
// other. Every `putRow(<a quiniela's meta key>, ...)` in this file goes through
// here — enforced by a structural test, because the failure mode of forgetting
// one is silent data loss, which is exactly what this ticket is about.
function stampMetaWrite(doc, oldValue) {
  return stampBetsRevision(stampRoundsRevision(stampMetaRevisions(doc, oldValue), oldValue), oldValue);
}

// HOTFIX-001. `roundsWrite` is the verdict resolveRoundsWrite() reached against
// the row read UNDER LOCK, and it is the ONLY source of the board that gets
// stored. Taking newValue.rounds directly — what this function used to do — is
// the lost update: a writer arbitrarily far behind replaced the whole array and
// the server said 200.
// `requesterIsCreator`: the request is authenticated as the quiniela's creator
// (requestIsCreator), which only matters while a quiniela with a creator has
// no admin password yet.
// Lo de cada participante que pertenece a UN torneo (el cierre lo reinicia o
// lo archiva). Una pestaña del torneo anterior no lo escribe en el nuevo.
const TOURNAMENT_PARTICIPANT_FIELDS = ["paid", "penalizedRounds", "customBetAnswers", "golScorerGuess", "golScorerCorrect"];
function mergeProtectedMetaFields(oldValue, newValue, authTier, roundsWrite, opts) {
  const requesterIsCreator = !!(opts && opts.requesterIsCreator);
  const merged = JSON.parse(JSON.stringify(newValue));
  META_RESERVED_COMMERCIAL_FIELDS.forEach((f) => { delete merged[f]; });
  // Onboarding B. Server-only: the stored creator always wins, so a request
  // can neither change it nor give one to a quiniela that never had one.
  // ownerPasswordSet is computed on every read and never stored.
  delete merged.creatorId;
  if (creatorIdOf(oldValue)) merged.creatorId = creatorIdOf(oldValue);
  delete merged.ownerPasswordSet;
  // The revision is server-owned, exactly like participantsRevision: whatever
  // the request carried was a CLAIM about what its writer had seen, already
  // spent by resolveRoundsWrite(). It must never survive into the stored row —
  // stampMetaWrite() below computes the value that does.
  delete merged.roundsRevision;
  // MS2: likewise for the questions' revision (betsConcurrency.js). A save
  // that says nothing about the questions keeps the stored ones.
  delete merged.betsRevision;
  if (opts && opts.betsWrite && opts.betsWrite.outcome === "no_statement" && Array.isArray(oldValue && oldValue.customBets)) {
    merged.customBets = JSON.parse(JSON.stringify(oldValue.customBets));
  }
  merged.rounds = roundsWrite
    ? JSON.parse(JSON.stringify(roundsWrite.rounds))
    : (Array.isArray(oldValue && oldValue.rounds) ? oldValue.rounds : []);

  // MON-002C QA-2. Two things in meta are written by the SERVER, on the close
  // path, and a request can only ever echo a stale copy of them back.
  //
  // pastTournaments is append-only history: the close endpoint is its only
  // writer, so the stored value always wins. Taking it from the request let a
  // tab that loaded before the close delete the archive it had never seen.
  //
  // The epoch counts closes and is likewise server-written. A document
  // carrying an older epoch was read before the last close, so its `rounds`
  // describe a board that has since been archived and cleared — putting them
  // back is not an edit, it is an undo of something the Admin asked for, and
  // it charged those rounds to the new tournament's budget. The stored board
  // wins, and the caller is told, the same way a restored participant is.
  merged.pastTournaments = Array.isArray(oldValue && oldValue.pastTournaments)
    ? oldValue.pastTournaments : [];
  // DATA-004C. Los fixtures en staging (fase final importada que todavía no es
  // jornada) los escribe SÓLO el sync, igual que pastTournaments. Tomarlos del
  // request dejaría que una pestaña atrasada borrara una importación que nunca
  // vio — exactamente la clase de pérdida silenciosa que cerró HOTFIX-001, en
  // un campo nuevo. La fila guardada siempre gana.
  merged.stagedFixtures = Array.isArray(oldValue && oldValue.stagedFixtures)
    ? oldValue.stagedFixtures : [];
  const storedEpoch = readTournamentEpoch(oldValue);
  const roundsAreStale = readTournamentEpoch(merged) < storedEpoch;
  if (roundsAreStale) {
    merged.rounds = Array.isArray(oldValue && oldValue.rounds) ? oldValue.rounds : [];
    // P1 · torneo nuevo. Una pestaña del torneo ANTERIOR tampoco repone la
    // competencia (que el organizador tiene que confirmar), ni su sugerencia,
    // ni las reglas de liguilla archivadas: manda lo guardado.
    const oldSettings = oldValue && oldValue.settings && typeof oldValue.settings === "object" ? oldValue.settings : {};
    if (!merged.settings || typeof merged.settings !== "object") merged.settings = {};
    for (const f of ["sportsdbLeagueId", "sportsdbSeason", "previousCompetition", "liguilla"]) {
      if (f in oldSettings) merged.settings[f] = JSON.parse(JSON.stringify(oldSettings[f]));
      else delete merged.settings[f];
    }
    // Ni la regla de descuentos del torneo anterior.
    if (oldValue && "paymentPenalty" in oldValue) merged.paymentPenalty = JSON.parse(JSON.stringify(oldValue.paymentPenalty));
    else delete merged.paymentPenalty;
  }
  merged.tournamentEpoch = storedEpoch;

  // MS2 · D4. Los ids de preguntas retirados y la marca de la migración de
  // cierres los escribe sólo el servidor; la fila guardada gana.
  delete merged.retiredBetIds;
  delete merged.betCloseMigration;
  if (oldValue && oldValue.betCloseMigration) merged.betCloseMigration = JSON.parse(JSON.stringify(oldValue.betCloseMigration));
  // El cierre de cada pregunta, con el tablero ya resuelto (betCloses.js). Si
  // el guardado intenta reabrir una cerrada, no se escribe nada.
  const betCloses = resolveBetCloses({
    stored: oldValue, merged, nowMs: Date.now(),
    legacyId: legacyScorerBetId(merged, oldValue || {}),
  });
  // A refusal is reported by the caller after the shape checks (a malformed
  // document is a 400 before it is anything else); nothing is written then.
  if (betCloses.ok) {
    if (Array.isArray(merged.customBets)) merged.customBets = betCloses.customBets;
    if (betCloses.retiredBetIds.length) merged.retiredBetIds = betCloses.retiredBetIds;
    // D4-01: el «goleador» de antes es el guardado (resolveLegacyScorer).
    if (betCloses.legacyScorer.keep) merged.golScorerBet = JSON.parse(JSON.stringify(betCloses.legacyScorer.value));
    else delete merged.golScorerBet;
  } else if (Array.isArray(oldValue && oldValue.retiredBetIds)) {
    merged.retiredBetIds = oldValue.retiredBetIds;
  }

  const oldSettings = (oldValue && oldValue.settings) || null;
  if (!merged.settings) merged.settings = {};

  const guarded = !!creatorIdOf(oldValue);
  const storedOwnerPw = !!(oldSettings && oldSettings.ownerPassword);
  const ownerOrPlatform = authTier === "owner" || authTier === "platform";
  // With a creator, the admin password is never set by a generic write while
  // it does not exist: /api/set-admin-password is the only way, and it asks
  // for the creator's PIN.
  // #49 · opción B: una quiniela antigua (sin creatorId) sin contraseña no
  // tiene dueño verificable. Antes cualquier admin con su PIN o su sesión
  // creaba esa contraseña y se quedaba con la quiniela (cierre, reglas,
  // admins). Ahora la PRIMERA la pone sólo Plataforma, tras verificar al
  // organizador (/api/platform/quinielas/:slug/settings); después, como
  // siempre, el dueño con su contraseña.
  const canChangeOwnerFields = ownerOrPlatform;
  // Naming or removing admins: the same as above, except that before the
  // password exists the creator may do it with their PIN or session.
  const canChangeAdminRoles = guarded
    ? (ownerOrPlatform || (!storedOwnerPw && authTier === "admin-pin" && requesterIsCreator))
    : canChangeOwnerFields;
  // Sin dueño verificable (quiniela antigua sin contraseña) los cambios de
  // dueño se rechazan diciendo qué falta: la verificación de Plataforma.
  const ownerUnverified = !guarded && !storedOwnerPw;
  const incomingPw = merged.settings.ownerPassword;
  let ownerPasswordTooShort = false;
  if (canChangeOwnerFields && guarded && typeof incomingPw === "string" && incomingPw && !isHashed(incomingPw)
    && !cleanAdminPassword(incomingPw)) {
    ownerPasswordTooShort = true;
  }
  if (!canChangeOwnerFields) {
    if (oldSettings && oldSettings.ownerPassword) {
      merged.settings.ownerPassword = isHashed(oldSettings.ownerPassword)
        ? oldSettings.ownerPassword
        : hashPassword(oldSettings.ownerPassword);
    } else {
      delete merged.settings.ownerPassword;
    }
  } else if (!incomingPw) {
    if (oldSettings && oldSettings.ownerPassword) {
      merged.settings.ownerPassword = isHashed(oldSettings.ownerPassword)
        ? oldSettings.ownerPassword
        : hashPassword(oldSettings.ownerPassword);
    }
  } else if (!isHashed(incomingPw)) {
    // canChangeOwnerFields: the writer proved the admin password (or is the
    // platform, or there is none yet), so keeping an unchanged hash is safe.
    merged.settings.ownerPassword = hashUnlessUnchanged(incomingPw, oldSettings && oldSettings.ownerPassword);
  }

  // MON-002B: the participant LIST no longer comes from the request as-is.
  // mergeParticipants() decides membership against the row that is actually
  // stored (read under lock by the caller), so a writer working from a stale
  // snapshot can no longer delete someone who registered in the meantime —
  // see metaParticipants.js for the reproduction. Per-participant field
  // protection below is unchanged and still applies to whatever survives
  // that merge.
  const participantMerge = mergeParticipants(oldValue, merged);
  merged.participants = participantMerge.participants;
  // Pestaña del torneo ANTERIOR (época vieja): lo de cada participante que es
  // de un torneo —pagó, descuentos registrados, respuestas a preguntas— lo
  // decide lo guardado, aunque su `rev` no haya cambiado con el cierre (quien
  // ya estaba en paid=false sigue igual). Lo demás (nombre, PIN, admin) sigue
  // la regla de siempre. Quien la pestaña agregue entra como en un torneo
  // nuevo: sin pago ni datos del anterior.
  if (roundsAreStale) {
    const storedById = new Map((Array.isArray(oldValue && oldValue.participants) ? oldValue.participants : [])
      .filter((p) => p && p.id != null).map((p) => [String(p.id), p]));
    merged.participants = merged.participants.map((p) => {
      if (!p || typeof p !== "object" || p.id == null) return p;
      const st = storedById.get(String(p.id));
      const out = { ...p };
      TOURNAMENT_PARTICIPANT_FIELDS.forEach((f) => {
        if (st && f in st) out[f] = JSON.parse(JSON.stringify(st[f]));
        else delete out[f];
      });
      if (!st) out.paid = false;
      return out;
    });
  }

  // Onboarding B. The creator is nobody else's to remove, demote or reset:
  // only the admin password (or the platform) does that, before the password
  // exists and after. Judged on the merge result against the stored row, so a
  // tab that was merely behind changes nothing here; the caller refuses the
  // whole write.
  let creatorChangesRefused = 0;
  if (guarded && !ownerOrPlatform) {
    const storedCreator = creatorParticipant(oldValue);
    if (storedCreator) {
      const incomingCreator = (Array.isArray(merged.participants) ? merged.participants : [])
        .find((p) => p && p.id === storedCreator.id);
      if (!incomingCreator) {
        creatorChangesRefused += 1;
      } else {
        if (!!incomingCreator.isAdmin !== !!storedCreator.isAdmin) creatorChangesRefused += 1;
        if ("pin" in incomingCreator && incomingCreator.pin !== storedCreator.pin) creatorChangesRefused += 1;
      }
    }
  }
  // Onboarding B. The rules of the game: with a creator, a PIN or a session
  // (the creator's too) never changes them; the stored values stay and the
  // caller says so. Kept rather than refused, because every Admin save sends
  // the whole document and a tab that loaded before the owner's change must
  // still be able to save a round.
  //
  // AUD-04: una quiniela sin creatorId (creada antes de onboarding B) que YA
  // tiene contraseña de administrador también la protege en el servidor, no
  // sólo en la pantalla de Ajustes: un PIN de co-admin no cambia nombre, cuota
  // ni puntos por API. Nadie se infiere creador.
  // #49 · opción B: sin contraseña todavía, tampoco (antes un PIN de admin los
  // cambiaba): no hay dueño verificable hasta que Plataforma lo verifique.
  let ruleFieldsKept = false;
  if (!ownerOrPlatform) {
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (!same(merged.groupName, oldValue.groupName)) ruleFieldsKept = true;
    if ("groupName" in oldValue) merged.groupName = oldValue.groupName;
    else delete merged.groupName;
    RULE_SETTINGS_FIELDS.forEach((f) => {
      const stored = oldSettings && f in oldSettings ? oldSettings[f] : undefined;
      if (!same(merged.settings[f], stored)) ruleFieldsKept = true;
      if (oldSettings && f in oldSettings) merged.settings[f] = oldSettings[f];
      else delete merged.settings[f];
    });
  }

  // Las reglas de liguilla (settings.liguilla) sólo las cambia
  // POST /api/quinielas/:slug/liguilla/rules: cualquier admin de la quiniela,
  // contra las reglas que veía (sin sobrescribir lo que otro guardó en medio)
  // y con registro de quién, cuándo y de qué a qué. Un guardado general de la
  // meta, de cualquier nivel, conserva siempre las guardadas: una pestaña
  // abierta antes no las revierte ni las borra en silencio.
  // Lo que traía la escritura se conserva aparte: al publicar la primera
  // jornada de liguilla, el candado sólo se fija si quien publica veía las
  // reglas guardadas (applyLiguillaWrite, `seenRules`).
  const seenLiguillaRules = merged.settings && "liguilla" in merged.settings
    ? JSON.parse(JSON.stringify(merged.settings.liguilla)) : undefined;
  const storedLiguillaRules = oldSettings && "liguilla" in oldSettings ? oldSettings.liguilla : undefined;
  // Se avisa (no se aplica) cuando la escritura traía otras reglas.
  const liguillaRulesKept = seenLiguillaRules !== undefined && !liguillaScoringModule.sameRules(seenLiguillaRules, storedLiguillaRules);
  if (oldSettings && "liguilla" in oldSettings) merged.settings.liguilla = JSON.parse(JSON.stringify(oldSettings.liguilla));
  else delete merged.settings.liguilla;

  // AUD-03: un descuento de una jornada ya archivada (de un torneo cerrado)
  // no vuelve al torneo en curso, venga de una pestaña abierta antes del
  // cierre o de una quiniela que se cerró antes de esta corrección. El
  // historial lo conserva en pastTournaments[].penalties.
  // Se mueven, no se tiran: si el torneo archivado todavía no los tenía
  // (se cerró antes de esta corrección), pasan a su pastTournaments[].penalties.
  const archivedRoundIds = new Map();   // id de jornada -> índice del torneo archivado
  (Array.isArray(merged.pastTournaments) ? merged.pastTournaments : []).forEach((t, ti) => {
    (t && Array.isArray(t.rounds) ? t.rounds : []).forEach((r) => { if (r && r.id != null) archivedRoundIds.set(String(r.id), ti); });
  });
  if (archivedRoundIds.size && Array.isArray(merged.participants)) {
    const liveRoundIds = new Set((Array.isArray(merged.rounds) ? merged.rounds : []).map((r) => r && String(r.id)));
    // Al historial sólo pasa lo que ya estaba en la fila guardada, nunca un
    // valor que trae la petición (Technical QA, P3 de edd9450).
    const storedLedger = new Map((oldValue && Array.isArray(oldValue.participants) ? oldValue.participants : [])
      .filter((p) => p && p.id != null && p.penalizedRounds && typeof p.penalizedRounds === "object")
      .map((p) => [p.id, p.penalizedRounds]));
    let past = null;
    merged.participants.forEach((p) => {
      if (!p || p.id == null || !p.penalizedRounds || typeof p.penalizedRounds !== "object") return;
      // Copia propia: la fila guardada (oldValue) nunca se toca aquí.
      if (Object.keys(p.penalizedRounds).some((rid) => archivedRoundIds.has(rid) && !liveRoundIds.has(rid))) p.penalizedRounds = { ...p.penalizedRounds };
      Object.keys(p.penalizedRounds).forEach((rid) => {
        if (!archivedRoundIds.has(rid) || liveRoundIds.has(rid)) return;
        if (!past) { past = JSON.parse(JSON.stringify(merged.pastTournaments)); merged.pastTournaments = past; }
        const t = past[archivedRoundIds.get(rid)];
        const stored = storedLedger.get(p.id);
        if (t && typeof t === "object" && stored && Object.prototype.hasOwnProperty.call(stored, rid) && Number.isFinite(stored[rid])) {
          if (!t.penalties || typeof t.penalties !== "object") t.penalties = {};
          if (!t.penalties[p.id] || typeof t.penalties[p.id] !== "object") t.penalties[p.id] = {};
          if (!(rid in t.penalties[p.id])) t.penalties[p.id][rid] = stored[rid];
        }
        delete p.penalizedRounds[rid];
      });
    });
  }

  const oldParticipants = (oldValue && Array.isArray(oldValue.participants)) ? oldValue.participants : [];
  let adminRoleChangesRefused = 0;
  // Sin prototipo: un participante guardado con id `__proto__` no puede
  // convertirse en el "anterior" de todos los demás.
  const oldById = Object.create(null);
  oldParticipants.forEach((p) => { oldById[p.id] = p; });
  if (Array.isArray(merged.participants)) {
    merged.participants.forEach((p) => {
      const old = oldById[p.id];
      // #49 · opción B: sin dueño verificado, resetear o cambiar el PIN de un
      // admin por una escritura de la meta es apropiarse de su asiento (se
      // le pone uno nuevo y se le deja fuera). Las lecturas nunca traen el
      // PIN, así que un `pin` en la escritura siempre es un cambio pedido.
      if (ownerUnverified && !canChangeAdminRoles && old && old.isAdmin && "pin" in p && p.pin !== old.pin) {
        adminRoleChangesRefused += 1;
      }
      if (!("pin" in p)) {
        if (old && "pin" in old && old.pin) {
          p.pin = isHashed(old.pin) ? old.pin : hashPassword(old.pin);
        } else if (old && "pin" in old) {
          p.pin = old.pin;
        }
      } else if (p.pin && !isHashed(p.pin)) {
        p.pin = hashPassword(p.pin);
      }
      if (!canChangeAdminRoles && !old && p.isAdmin) {
        // Adding someone who is already an admin is the same owner action as
        // promoting them (it used to slip through: there was no `old` to
        // compare with).
        adminRoleChangesRefused += 1;
        p.isAdmin = false;
      }
      if (!canChangeAdminRoles && old && p.isAdmin !== old.isAdmin) {
        // Counted, not just reverted: the caller refuses the whole write so
        // the Admin is told the change needs the owner password instead of
        // seeing "ahora es admin" while nothing changed. Only a real change
        // counts (a missing flag vs false is not one), and stale entries were
        // already replaced by the stored ones in mergeParticipants above.
        if (!!p.isAdmin !== !!old.isAdmin) adminRoleChangesRefused += 1;
        p.isAdmin = old.isAdmin;
      }
      // customBetAnswers: whoever is saving may only have had a masked view of
      // OTHER participants' guesses (correct-only, no guess text) — restore
      // whatever the client couldn't have faithfully echoed back, exactly like
      // pin/ownerPassword above. Only .guess is ever masked, never .correct,
      // so only .guess needs restoring here.
      if (old && old.customBetAnswers) {
        if (!("customBetAnswers" in p)) {
          p.customBetAnswers = old.customBetAnswers;
        } else if (p.customBetAnswers) {
          Object.keys(p.customBetAnswers).forEach((betId) => {
            const newAns = p.customBetAnswers[betId];
            const oldAns = old.customBetAnswers[betId];
            if (newAns && oldAns && !("guess" in newAns) && "guess" in oldAns) {
              newAns.guess = oldAns.guess;
            }
          });
        }
      }
    });
  }
  // #49 · opción B: en una quiniela sin dueño verificable, eliminar a un
  // admin también es administrar roles (si no, un co-admin dejaría fuera a
  // los demás). Se rechaza la escritura entera, igual que quitarle el admin.
  // Las quinielas con creador o con contraseña siguen como siempre.
  if (ownerUnverified && !canChangeAdminRoles) {
    const keptIds = new Set((Array.isArray(merged.participants) ? merged.participants : []).map((p) => p && String(p.id)));
    oldParticipants.forEach((o) => { if (o && o.isAdmin && !keptIds.has(String(o.id))) adminRoleChangesRefused += 1; });
  }
  // Liguilla (D1, D2, D5, D6): candado por torneo, copia de reglas por
  // jornada, publicación con reglas y sin rivales pendientes, y resultados
  // parciales sólo con estado explícito. Antes de sellar la revisión, para
  // que la copia de reglas que pone el servidor forme parte de ella.
  const liguilla = liguillaRules.applyLiguillaWrite({
    oldValue, merged, seenRules: seenLiguillaRules,
    scopeId: opts && opts.liguillaScopeId,
    nowIso: (opts && opts.nowIso) || new Date().toISOString(),
  });
  // Returns the value to store PLUS what the merge had to do, so the caller
  // can tell the Admin their tab was behind instead of quietly disagreeing
  // with them. The stored revision is computed from the merge result, never
  // taken from the request — the incoming one was only ever a claim about
  // what the writer had seen. Nothing about the merge itself is persisted.
  return {
    value: stampMetaWrite(merged, oldValue),
    participantsRestored: participantMerge.restored,
    participantsRefreshed: participantMerge.refreshed,
    roundsRestored: roundsAreStale,
    betClosesRefused: betCloses.ok ? null : betCloses,
    adminRoleChangesRefused,
    // Before the password exists, naming admins belongs to the creator alone;
    // after, to the password, as always.
    adminRoleRefusal: guarded && !storedOwnerPw ? "creator_only" : (ownerUnverified ? "owner_verification_required" : "owner_password_required"),
    creatorChangesRefused,
    ruleFieldsKept,
    ownerPasswordTooShort,
    canChangeOwnerPassword: canChangeOwnerFields,
    liguillaRefused: liguilla.ok ? null : liguilla,
    liguillaRulesKept,
  };
}

function mergeProtectedPlatformFields(oldValue, newValue) {
  const merged = JSON.parse(JSON.stringify(newValue));
  const incomingPw = merged.dashboardPassword;
  if (!incomingPw) {
    if (oldValue && oldValue.dashboardPassword) {
      merged.dashboardPassword = isHashed(oldValue.dashboardPassword)
        ? oldValue.dashboardPassword
        : hashPassword(oldValue.dashboardPassword);
    }
  } else if (!isHashed(incomingPw)) {
    merged.dashboardPassword = hashUnlessUnchanged(incomingPw, oldValue && oldValue.dashboardPassword);
  }
  return merged;
}

// A participant only counts as "authenticated as themselves" if they have a
// PIN AND it matches (isAuthenticatedAsParticipantReq, verify-pin). No PIN
// does NOT mean open access anymore — it means they haven't activated yet,
// and activation only happens through /api/set-pin (see below), never
// implicitly via a public request.

// Who is asking — computed ONCE per request. Figuring this out involves
// comparing a PIN against scrypt hashes, which is deliberately slow (that's
// what makes brute-forcing a PIN impractical) — fine to pay once per request,
// very much not fine to pay once per participant being filtered in a batch
// (that's what made picks-batch scale linearly with participant count instead
// of being flat).
function computeRequesterIdentity(req, slug, meta) {
  // Cheapest path: a valid session cookie already names the exact participant
  // — no password comparison needed at all.
  const session = readSessionFromCookie(req, slug);
  if (session) {
    const p = (meta.participants || []).find((x) => x.id === session.participantId);
    if (p && session.pinFp === pinFingerprint(p.pin)) {
      return { isAdminOrOwner: !!p.isAdmin, selfParticipantIds: new Set([p.id]) };
    }
  }
  // The header is the admin password when unbound, or the PIN of exactly the
  // participant X-Qracks-Participant names — never "whoever has this PIN"
  // (see checkCredential).
  const providedAuth = req.get("x-qracks-auth") || "";
  const bound = boundParticipantId(req);
  let isAdminOrOwner = headerIsOwnerPassword(req, slug, meta);
  const selfParticipantIds = new Set();
  const p = bound ? (meta.participants || []).find((x) => x.id === bound) : null;
  if (p && p.pin && checkCredential(req, slug, p.id, providedAuth, p.pin)) {
    selfParticipantIds.add(p.id);
    if (p.isAdmin) isAdminOrOwner = true;
  }
  return { isAdminOrOwner, selfParticipantIds };
}

async function filterPicksForRequest(req, info, picksValue, preloadedMeta, requesterIdentity) {
  const meta = preloadedMeta || await getRow(info.metaKey);
  // AUD-06b: sin quiniela no hay nadie que pueda ver estos pronósticos (ni su
  // dueño, que ya no existe en ninguna meta): no se devuelve nada. Una meta
  // antigua ya migrada ({ migratedTo }) tampoco es una quiniela: sus jornadas
  // viven en la nueva, así que aquí todas parecerían cerradas.
  if (!meta || meta.migratedTo) return {};
  const identity = requesterIdentity || computeRequesterIdentity(req, info.slug, meta);
  const { isAdminOrOwner, selfParticipantIds } = identity;

  if (selfParticipantIds.has(info.participantId)) return picksValue; // only the participant sees their own open-round answers

  const now = Date.now();
  // Como texto: las claves de los picks siempre lo son, y una jornada con id
  // numérico (heredada) no puede dejar de contar como abierta por el tipo.
  const openRoundIds = new Set(
    (meta.rounds || [])
      // Con resultados publicados ya se jugó (y sus pronósticos ya no
      // cambian: validatePicksDeadline), aunque su cierre quedara en el
      // futuro; si no, la Tabla de los demás sale sin sus puntos (Product QA,
      // P2 heredado de main).
      .filter((r) => !r.resultsPublished && new Date(r.deadline).getTime() > now)
      .map((r) => String(r && r.id))
  );
  const filtered = {};
  for (const roundId in picksValue) {
    if (!openRoundIds.has(roundId)) {
      // Closed round — already visible to everyone once it locks (existing behavior).
      filtered[roundId] = picksValue[roundId];
    } else if (isAdminOrOwner) {
      // Open round, admin/owner asking — reveal only that an answer exists per
      // match (and per jornada-scope bet, under __extra), never what it says.
      const entry = picksValue[roundId] || {};
      const revealed = {};
      Object.keys(entry).forEach((k) => {
        if (k === "__extra" && entry.__extra && typeof entry.__extra === "object") {
          const extraRevealed = {};
          Object.keys(entry.__extra).forEach((betId) => { extraRevealed[betId] = true; });
          revealed.__extra = extraRevealed;
        } else {
          revealed[k] = true;
        }
      });
      filtered[roundId] = revealed;
    }
    // Open round, requester is neither self nor admin/owner — omitted entirely.
  }
  return filtered;
}

// Rejects a picks write if it touches ANY round whose deadline already
// passed — including a round that's missing from the new value entirely
// (deleting/omitting a closed round's picks is exactly as forbidden as
// editing them, so this compares the UNION of old and new round ids).
async function validatePicksDeadline(info, oldValue, newValue, preloadedMeta, nowMs) {
  const meta = preloadedMeta !== undefined ? preloadedMeta : await getRow(info.metaKey);
  if (!meta) return { ok: true };
  const roundsById = Object.create(null);   // un id nunca resuelve a Object.prototype
  (meta.rounds || []).forEach((r) => { roundsById[r.id] = r; });
  const old = oldValue || {};
  const fresh = newValue || {};
  const now = nowMs != null ? nowMs : Date.now();
  const allRoundIds = new Set([...Object.keys(old), ...Object.keys(fresh)]);
  for (const roundId of allRoundIds) {
    const round = roundsById[roundId];
    const oldRoundPicks = JSON.stringify(old[roundId] || {});
    const newRoundPicks = JSON.stringify(fresh[roundId] || {});
    if (!round) {
      // The round no longer exists in the quiniela's config (e.g. an admin
      // deleted it after it closed). We can no longer check its deadline, so
      // — rather than silently treat that as "anything goes" — anything that
      // already had picks stays exactly as it was; nothing new can be added
      // under a round id that isn't real.
      if (oldRoundPicks !== newRoundPicks) return { ok: false };
      continue;
    }
    // AUTO-001 HOTFIX (BUG 2): real protection at the actual mutation point,
    // not just hiding the round from the UI — a round nobody could see yet
    // must not be able to receive picks at all, regardless of its deadline.
    // published === undefined (legacy rounds) is unaffected, same as always.
    if (round.published === false) {
      if (oldRoundPicks !== newRoundPicks) return { ok: false };
      continue;
    }
    // Una jornada con resultados publicados ya se jugó: sus pronósticos no
    // cambian aunque su cierre esté en el futuro (datos antiguos, o un cierre
    // movido después de publicar). Si no, se podría pronosticar viendo el
    // resultado (Technical QA, P1 heredado de main 9982f6d).
    if (round.resultsPublished) {
      if (oldRoundPicks !== newRoundPicks) return { ok: false };
      continue;
    }
    if (now <= new Date(round.deadline).getTime()) continue; // still open, fine
    if (oldRoundPicks !== newRoundPicks) return { ok: false };
  }
  return { ok: true };
}

// A round can only be marked resultsPublished if it has a real, valid result
// (win / draw / loss) for every one of ITS OWN matches — never a hardcoded
// count, always round.matches.length for that specific round. This runs on
// every quiniela-meta write, so it also catches a correction that publishes
// an incomplete draft, not just the first time.
const VALID_RESULT_VALUES = new Set(["A", "D", "B"]);
function validateRoundsIntegrity(newValue, oldValue, nowMs) {
  if (!Array.isArray(newValue.rounds)) return { ok: true };
  const now = nowMs != null ? nowMs : Date.now();
  const oldRoundsById = Object.create(null);   // un id nunca resuelve a Object.prototype
  if (oldValue && Array.isArray(oldValue.rounds)) {
    for (const r of oldValue.rounds) oldRoundsById[r.id] = r;
  }
  for (const round of newValue.rounds) {
    if (!round.resultsPublished) continue;
    // AUTO-001 HOTFIX (validation round, BUG 5 gap found via real end-to-end
    // testing): the "can't publish results for an unpublished round" guard
    // previously only lived in the frontend click handler — a direct API
    // call bypassing the UI could still set resultsPublished:true on a
    // published:false round. This is the real, server-side mutation point;
    // this check is what actually enforces it, same principle already
    // applied to picks writes in validatePicksDeadline().
    if (round.published === false) {
      return { ok: false, reason: "unpublished_round_results", roundNumber: round.number };
    }
    // AUTO-001.1 Admin lifecycle fix (FIX 2) — BLOCKING: official results
    // can only be published the FIRST time once the round is actually
    // closed (deadline passed). Without this, PUBLISHED/OPEN could jump
    // straight to RESULTS PUBLISHED, skipping CLOSED entirely — a real
    // integrity problem, not just a UI nicety, so it's enforced here, the
    // real mutation point, not only in the button's disabled state.
    // Corrections of an ALREADY-published round are explicitly exempt —
    // legacy/historical deadlines that look "future" due to old data must
    // never block a legitimate correction of results already live.
    const oldRound = oldRoundsById[round.id];
    const wasAlreadyPublished = !!(oldRound && oldRound.resultsPublished);
    // Una jornada ya jugada no se reabre: su cierre no se mueve al futuro (un
    // cierre futuro heredado que no cambia sigue pasando).
    if (wasAlreadyPublished && round.deadline !== oldRound.deadline) {
      const movedMs = new Date(round.deadline).getTime();
      if (Number.isFinite(movedMs) && movedMs > now) {
        return { ok: false, reason: "results_round_deadline_future", roundNumber: round.number };
      }
    }
    if (!wasAlreadyPublished) {
      const deadlineMs = new Date(round.deadline).getTime();
      if (Number.isFinite(deadlineMs) && now <= deadlineMs) {
        return { ok: false, reason: "round_not_closed", roundNumber: round.number };
      }
    }
    // Liguilla (D2): una jornada de liguilla puede publicar resultados
    // parciales con estado explícito por partido; eso lo revisa
    // liguillaRules.checkLiguillaResults(). La fase regular sigue igual.
    if (round.stage === "liguilla") continue;
    const results = round.results || {};
    const matches = Array.isArray(round.matches) ? round.matches : [];
    for (const m of matches) {
      if (!VALID_RESULT_VALUES.has(results[m.id])) {
        return { ok: false, reason: "incomplete_results", roundNumber: round.number };
      }
    }
  }
  return { ok: true };
}

async function getPlatformHash() {
  const platValue = await getRow("platform_settings");
  return platValue && platValue.dashboardPassword ? platValue.dashboardPassword : process.env.PLATFORM_PASSWORD;
}

// ---------- generic KV endpoints (QRACKS's own key shapes only) ----------

app.get("/api/kv/:key", async (req, res) => {
  try {
    const info = classifyKey(req.params.key);
    if (info.kind === "other") return res.status(400).json({ error: "invalid_key" });

    const r = await pool.query("SELECT value FROM kv WHERE key = $1", [req.params.key]);
    if (!r.rows.length) return res.status(404).json({ error: "not_found" });
    let value = r.rows[0].value;

    if (info.kind === "quiniela-meta") {
      const isAdminOrOwner = isRequestAdminOrOwner(req, info.slug, value);
      const selfParticipantId = isAdminOrOwner ? null : requestSelfParticipantId(req, info.slug, value);
      value = stripQuinielaSecrets(value, isAdminOrOwner, selfParticipantId);
      // Liguilla (D1): el candado del torneo EN CURSO, para que las pantallas
      // sepan si las reglas ya están fijas. Se calcula en cada lectura desde
      // platform_index; nunca se guarda (applyLiguillaWrite lo descarta).
      if (Array.isArray(value.liguillaLocks) && value.liguillaLocks.length) {
        let scopeId = null;
        if (info.slug) {
          const idx = await getRow("platform_index");
          const entry = idx && Array.isArray(idx.quinielas) ? idx.quinielas.find((q) => q.slug === info.slug) : null;
          scopeId = entry && entry.tournamentScope ? entry.tournamentScope.id : null;
        }
        value.liguillaLock = liguillaRules.lockFor(value.liguillaLocks, scopeId || liguillaRules.LEGACY_SCOPE);
      }
    } else if (info.kind === "platform") {
      if (req.params.key === "platform_settings") {
        const providedPlatformAuth = req.get("x-qracks-platform-auth") || "";
        const platformHash = await getPlatformHash();
        value = stripPlatformSecrets(value, checkPlatformCredential(req, providedPlatformAuth, platformHash));
      } else if (req.params.key === "platform_index") {
        const providedPlatformAuth = req.get("x-qracks-platform-auth") || "";
        const platformHash = await getPlatformHash();
        const isPlatformAuthed = checkPlatformCredential(req, providedPlatformAuth, platformHash);
        value = isPlatformAuthed ? value : stripPlatformIndexForPublic(value);
      } else if (req.params.key === "platform_payment_log"
        || req.params.key === "platform_payment_intents") {
        // Dinero y compras: sólo plataforma. MON-003 añade los purchase
        // intents a la misma regla que ya protegía el libro de pagos — llevan
        // identificadores del proveedor y el historial económico de cada
        // quiniela, y no son de nadie más.
        const providedPlatformAuth = req.get("x-qracks-platform-auth") || "";
        const platformHash = await getPlatformHash();
        if (!checkPlatformCredential(req, providedPlatformAuth, platformHash)) {
          if (sendIfCredentialThrottled(req, res)) return;
          return res.status(403).json({ error: "unauthorized" });
        }
      }
    } else if (info.kind === "picks") {
      // AUD-06b: una fila de pronósticos cuya quiniela no existe (huérfana) se
      // responde igual que una fila que no existe.
      const meta = await getRow(info.metaKey);
      if (!meta || meta.migratedTo) return res.status(404).json({ error: "not_found" });
      value = await filterPicksForRequest(req, info, value, meta);
    }
    res.json({ key: req.params.key, value });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "server_error" });
  }
});

// Same rules as GET /api/kv/quiniela:<slug>:picks:<pid>, one participant at a
// time — just batched. The meta is read exactly once here (instead of once
// per participant, which is what made the old N+1 pattern expensive on the
// database too), and every participant's picks still go through the SAME
// filterPicksForRequest() used by the single-participant endpoint, so a
// closed round stays visible to everyone, an open round stays hidden from
// everyone except that participant or an admin/owner — identical to before,
// just in one round trip instead of N.
app.post("/api/picks-batch", async (req, res) => {
  try {
    const { metaKey, participantIds } = req.body || {};
    if (!metaKey || !Array.isArray(participantIds)) {
      return res.status(400).json({ error: "invalid_params" });
    }
    let slug = null;
    if (metaKey !== "quiniela_meta_v1") {
      const m = metaKey.match(/^quiniela:([a-z0-9-]{1,60}):meta$/);
      if (!m) return res.status(400).json({ error: "invalid_metaKey" });
      slug = m[1];
    }
    const meta = await getRow(metaKey);
    if (!meta) return res.status(404).json({ error: "not_found" });

    // Dedup, drop anything that isn't an actual participant of this quiniela
    // (defends against unknown/forged ids without a DB round trip), then apply
    // the same hard cap as before — a sane ceiling, not a business rule.
    const validIds = new Set((meta.participants || []).map((p) => p.id));
    const requestedIds = [...new Set(participantIds)]
      .filter((pid) => validIds.has(pid))
      .slice(0, 2000);

    const picks = {};
    if (requestedIds.length === 0) return res.json({ ok: true, picks });

    const picksKeys = requestedIds.map((pid) =>
      slug ? `quiniela:${slug}:picks:${pid}` : `quiniela_picks_${pid}_v1`
    );
    // One query for every participant's picks, instead of one query per
    // participant — this was the last sequential-per-participant DB cost left
    // after the meta read was already deduplicated to a single call.
    const r = await pool.query("SELECT key, value FROM kv WHERE key = ANY($1)", [picksKeys]);
    const rowByKey = {};
    r.rows.forEach((row) => { rowByKey[row.key] = row.value; });

    // The whole reason this used to be slow: this used to be recomputed
    // (with several scrypt comparisons) inside the loop below, once per
    // participant. Same requester for the whole request, so it only needs
    // to be figured out once.
    const requesterIdentity = computeRequesterIdentity(req, slug, meta);

    for (const pid of requestedIds) {
      const key = slug ? `quiniela:${slug}:picks:${pid}` : `quiniela_picks_${pid}_v1`;
      const raw = rowByKey[key];
      if (raw == null) { picks[pid] = {}; continue; }
      // slug/pid/metaKey are already known here — building info directly skips
      // re-parsing the key we just built with classifyKey's regex, N times.
      const info = { kind: "picks", metaKey, participantId: pid, slug: slug || undefined };
      picks[pid] = await filterPicksForRequest(req, info, raw, meta, requesterIdentity);
    }
    res.json({ ok: true, picks });
  } catch (err) {
    console.error("picks-batch failed", err);
    res.status(500).json({ error: "server_error" });
  }
});

// A season-long custom bet answer ("¿quién será el goleador?") is the
// participant's own guess, same spirit as a match pick — but it lives inside
// meta.participants[].customBetAnswers, and the generic meta write endpoint
// only ever accepted admin/owner credentials. That silently meant a regular
// participant could never actually save their own answer. This is the narrow,
// participant-authenticated write path picks already had, extended to cover
// this one field too — nothing else in meta is touched or even readable here.
app.post("/api/submit-bet-answer", async (req, res) => {
  try {
    const { metaKey, participantId, betId, guess } = req.body || {};
    if (!metaKey || !participantId || !betId || typeof guess !== "string" || !guess.trim()) {
      return res.status(400).json({ error: "invalid_params" });
    }
    const cleanGuess = guess.trim().slice(0, 200);
    let slug = null;
    if (metaKey !== "quiniela_meta_v1") {
      const m = metaKey.match(/^quiniela:([a-z0-9-]{1,60}):meta$/);
      if (!m) return res.status(400).json({ error: "invalid_metaKey" });
      slug = m[1];
    }
    // MON-001F: this used to read the meta unlocked, mutate it, and write the
    // WHOLE document back. Because it writes the whole document, it could
    // revert ANY concurrent change to that quiniela — published results, a new
    // round, a participant — including changes made by the routes that do take
    // the lock, which made their locking incomplete. Same transaction + lock
    // protocol as the picks branch of /api/kv now: everything below reads from
    // the state observed AFTER the lock.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const value = await getRowLocked(metaKey, client);
      if (!value) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "not_found" });
      }
      const participant = (value.participants || []).find((p) => p.id === participantId);
      if (!participant) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "participant_not_found" });
      }
      if (!isAuthenticatedAsParticipantReq(req, slug, participant)) {
        await client.query("ROLLBACK");
        if (sendIfCredentialThrottled(req, res)) return;
        return res.status(403).json({ error: "unauthorized" });
      }
      const bet = (value.customBets || []).find((b) => b.id === betId && b.scope === "temporada");
      if (!bet) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "bet_not_found" });
      }
      // MS2 · D4: the question's OWN close (betCloses.js), never a round looked
      // up by number. Judged by Postgres's clock inside this transaction, with
      // the row locked, exactly like picks: an answer that arrives after the
      // close is refused even if it was sent a moment before. A question saved
      // before D4 and not migrated yet keeps the old rule (by number).
      const dbNowMs = (await client.query("SELECT NOW() as now")).rows[0].now.getTime();
      if (betCloseState(bet, value.rounds, dbNowMs).closed) {
        await client.query("ROLLBACK");
        return res.status(403).json({ error: "bet_locked" });
      }
      // Same reason as set-pin: this changes one participant's fields, so it
      // has to advance that participant's revision.
      const beforeAnswer = JSON.parse(JSON.stringify(value));
      if (!participant.customBetAnswers) participant.customBetAnswers = {};
      const prevCorrect = participant.customBetAnswers[betId] ? participant.customBetAnswers[betId].correct : null;
      participant.customBetAnswers[betId] = { guess: cleanGuess, correct: prevCorrect };
      const storedAfterAnswer = stampMetaWrite(value, beforeAnswer);
      await putRow(metaKey, storedAfterAnswer, client);
      await client.query("COMMIT");
      res.json({ ok: true, participantRevs: participantRevMap(storedAfterAnswer) });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error("submit-bet-answer failed", err);
    res.status(500).json({ error: "server_error" });
  }
});

app.post("/api/kv/:key", async (req, res) => {
  try {
    const value = req.body ? req.body.value : undefined;
    if (value === undefined) return res.status(400).json({ error: "missing_value" });
    const info = classifyKey(req.params.key);
    if (info.kind === "other") return res.status(400).json({ error: "invalid_key" });
    // Correction 08: estado económico propiedad del servidor. Ni con credencial.
    if (SERVER_OWNED_KEYS.has(req.params.key)) return res.status(403).json({ error: "server_owned_key" });

    const providedOwnerAuth = req.get("x-qracks-auth") || "";
    const providedPlatformAuth = req.get("x-qracks-platform-auth") || "";
    let finalValue = value;

    if (info.kind === "platform") {
      // All four platform-level keys validate against the SAME current
      // password (platform_settings' own hash, or the bootstrap env var if
      // that doesn't exist yet) — never against a per-key field, so
      // changing the password once in the dashboard immediately applies
      // everywhere, consistently.
      const platformHash = await getPlatformHash();
      if (!checkPlatformCredential(req, providedPlatformAuth, platformHash)) {
        if (sendIfCredentialThrottled(req, res)) return;
        return res.status(403).json({ error: "unauthorized" });
      }
      // Every platform row is a JSON OBJECT. Enforced explicitly because the
      // version stamp below spreads the value: handed an array or a
      // primitive it would silently produce a differently-shaped row
      // ({"0":…,"1":…}) instead of refusing malformed input.
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return res.status(400).json({ error: "invalid_value" });
      }
      if (req.params.key === "commercial_config") {
        // MON-001B: this write becomes the new live SSOT for every future
        // enforcement decision and every UX surface that shows pricing/
        // limits — reject anything that violates the basic invariants
        // (free <= plus, all limits >= 1, price >= 0) BEFORE it's ever
        // persisted, since a corrupt row here would corrupt every
        // enforcement decision made against it afterward.
        if (!isCommercialConfigValid(value)) {
          return res.status(400).json({ error: "invalid_commercial_config" });
        }
      }
      // MON-001F: a version that is PRESENT but not a safe non-negative
      // integer ("3", 1.5, NaN, -1) is rejected outright rather than being
      // coerced or ignored — silently treating it as "no expectation" would
      // be a way to opt out of the freshness check by sending garbage.
      const expectedVersion = readExpectedVersion(value);
      if (!expectedVersion.ok) {
        return res.status(400).json({ error: "invalid_version" });
      }

      // MON-001F: platform state used to be written as a BLIND full-document
      // overwrite from an unlocked read — the lost-update this fix exists to
      // close. Now every platform write is one transaction that locks the row
      // first, checks the client is writing from the version it actually read,
      // and only then persists. Exactly ONE row is locked here, so this path
      // cannot participate in a lock-order cycle with the two-row transactions
      // elsewhere (platform_index then meta).
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const current = await getRowLocked(req.params.key, client);
        const storedVersion = readStoredVersion(current);
        if (!isFreshWrite(storedVersion, expectedVersion.expected)) {
          await client.query("ROLLBACK");
          // 409, never a silent overwrite: the caller reloads and retries on
          // top of the state that actually won.
          return res.status(409).json({ error: "stale_version", currentVersion: storedVersion });
        }

        if (req.params.key === "platform_settings") {
          // Protected fields are carried over from the LOCKED read, not from
          // an unlocked one — otherwise a concurrent password rotation could
          // be reverted by a settings save that simply didn't include it.
          finalValue = mergeProtectedPlatformFields(current, value);
        } else if (req.params.key === "commercial_config") {
          finalValue = { ...value, updatedAt: new Date().toISOString(), updatedBy: "platform" };
        } else if (req.params.key === "platform_index") {
          // Field-level merge onto the current row. Locking alone would only
          // serialize two blind overwrites; this is what actually preserves
          // the concurrent server-side changes (new quinielas, entitlements,
          // lifecycle budget) an admin's snapshot cannot know about.
          finalValue = mergePlatformIndex(current, value);
        }
        finalValue = stampVersion(finalValue, storedVersion);

        await putRow(req.params.key, finalValue, client);
        await client.query("COMMIT");
        // A new platform password ends every device's trust in the old one
        // (trustDevice); the panel that typed it is trusted for the new one.
        if (req.params.key === "platform_settings" && typeof value.dashboardPassword === "string"
          && value.dashboardPassword && !isHashed(value.dashboardPassword)
          && finalValue.dashboardPassword && finalValue.dashboardPassword !== (current && current.dashboardPassword)) {
          trustDevice(req, res, PLATFORM_SCOPE, PLATFORM_TARGET, finalValue.dashboardPassword);
        }
        return res.json({ key: req.params.key, ok: true, version: finalValue.version });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    } else if (info.kind === "quiniela-meta") {
      // MON-001B: converted from an unlocked read-then-write (MON-001A's
      // real bug — two concurrent requests could both read the same
      // stale counts and both pass a capacity check that should only
      // have let ONE of them through) into a self-contained transaction,
      // matching the exact pattern the "picks" branch below already
      // established (SEC-001). Lock ORDER is always platform_index
      // first, then this quiniela's own meta row, second — followed
      // consistently everywhere two rows need locking together (see
      // self-register below), specifically to avoid a deadlock between
      // two transactions that might otherwise lock the same two rows in
      // opposite orders.
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const platformIdx = await getRowLocked("platform_index", client);
        const oldValue = await getRowLocked(info.metaKey, client);
        if (!oldValue) {
          await client.query("ROLLBACK");
          // Brand-new quinielas are only ever created through POST
          // /api/create-quiniela, which handles the meta + platform_index
          // registration together, atomically.
          return res.status(403).json({ error: "use_create_endpoint" });
        }
        const platformHash = await getPlatformHash();
        const authTier = resolveMetaAuthTier(oldValue, providedOwnerAuth, providedPlatformAuth, platformHash, req, info.slug);
        if (!authTier) {
          await client.query("ROLLBACK");
          if (sendIfCredentialThrottled(req, res)) return;
          return res.status(403).json({ error: "unauthorized" });
        }
        // HOTFIX-001. Un documento de quiniela es siempre un OBJETO. Se exige
        // explícitamente, en el mismo orden que ya usan las demás rutas
        // (404 -> 403 -> 400), porque a partir de aquí todo lo que sigue
        // asigna campos sobre él: entregado un array o un primitivo, esas
        // asignaciones no hacen nada en silencio y el fallo aparece varias
        // líneas más abajo como un 500 sin relación aparente. Falla cerrado.
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: "invalid_value" });
        }
        // Onboarding B, for every quiniela: `settings`, when sent, is an object
        // too. A string or a number used to be stored as-is and every later
        // read of the quiniela failed (500); an array dropped the entry fee and
        // the points — with a creator, without the admin password. Refused like
        // a malformed document. null still means "none sent", as before.
        // Same answer as metaShape.js, which also names the field.
        if (value.settings != null && (typeof value.settings !== "object" || Array.isArray(value.settings))) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: "invalid_value", field: "settings" });
        }

        // HOTFIX-001. Decided BEFORE anything is merged, checked or charged,
        // against the row read under lock — and after authorisation, so an
        // unauthenticated caller learns nothing about the board's state.
        //
        // A stale write must not reach the entitlement block below: rejecting
        // it here, on a transaction that ends in ROLLBACK, is what guarantees
        // the ticket's billing rule that a refused write consumes nothing. It
        // cannot consume a jornada because it never records one.
        const roundsWrite = resolveRoundsWrite({ stored: oldValue, incoming: value });
        if (roundsWrite.outcome === "invalid") {
          await client.query("ROLLBACK");
          // A board that cannot exist (two rounds sharing an id, a match with
          // no id) is refused rather than repaired: guessing what the writer
          // meant is the silent behaviour this ticket removes.
          return res.status(400).json({
            error: roundsWrite.reason, roundId: roundsWrite.roundId,
            matchId: roundsWrite.matchId, roundNumber: roundsWrite.roundNumber,
          });
        }
        if (roundsWrite.outcome === "conflict") {
          await client.query("ROLLBACK");
          console.log("meta write refused: stale rounds", {
            slug: info.slug, claimed: roundsWrite.claimedRevision, stored: roundsWrite.storedRevision,
          });
          // 409, never 200: this write proposed a DIFFERENT board from a
          // snapshot that had already been overtaken, so applying it would
          // delete or revert somebody else's change. Nothing at all is
          // written — not even the parts of the document that had no
          // conflict — because a half-applied save is its own silent loss.
          // The current revision goes back so the browser can reconcile and
          // confirm its refetch actually landed on this state.
          return res.status(409).json({
            error: "rounds_conflict",
            roundsRevision: roundsWrite.storedRevision,
            participantsRevision: readParticipantsRevision(oldValue),
            tournamentEpoch: readTournamentEpoch(oldValue),
          });
        }

        // MS2: the questions follow the board's rule. A write that changes
        // them must show it saw the ones it replaces; otherwise 409 and
        // nothing is written, so another admin's question is never lost.
        // MS2 · D4: omitir los campos de cierre que pone el servidor no es
        // borrarlos (un cliente anterior no los conoce); se rellenan con lo
        // guardado antes de comparar y de resolver.
        const betsValue = withStoredBetFields(oldValue, value);
        const betsWrite = resolveBetsWrite({ stored: oldValue, incoming: betsValue });
        if (betsWrite.outcome === "conflict") {
          await client.query("ROLLBACK");
          console.log("meta write refused: stale questions", {
            slug: info.slug, claimed: betsWrite.claimedRevision, stored: betsWrite.storedRevision,
          });
          return res.status(409).json({
            error: "bets_conflict",
            betsRevision: betsWrite.storedRevision,
            roundsRevision: roundsWrite.storedRevision,
          });
        }
        // Liguilla (D1): el candado de reglas se ata al ciclo de torneo en curso,
        // leído de platform_index bajo lock, nunca de la meta.
        const scopeEntry = info.slug && platformIdx && Array.isArray(platformIdx.quinielas)
          ? platformIdx.quinielas.find((q) => q.slug === info.slug) : null;
        const metaMerge = mergeProtectedMetaFields(oldValue, betsValue, authTier, roundsWrite, {
          requesterIsCreator: authTier === "admin-pin" && requestIsCreator(req, info.slug, oldValue),
          betsWrite,
          liguillaScopeId: (scopeEntry && scopeEntry.tournamentScope && scopeEntry.tournamentScope.id) || null,
          nowIso: new Date().toISOString(),
        });
        if (metaMerge.creatorChangesRefused > 0) {
          // Onboarding B: removing, demoting or resetting the creator takes
          // the admin password. Nothing half-applied.
          await client.query("ROLLBACK");
          if (sendIfCredentialThrottled(req, res)) return;
          return res.status(403).json({ error: "creator_protected" });
        }
        if (metaMerge.adminRoleChangesRefused > 0) {
          // Making or unmaking an admin is an owner action. Refusing the whole
          // write (nothing half-applied) is what lets the browser say so.
          await client.query("ROLLBACK");
          // If the admin password WAS sent but the attempt limit kept it from
          // being checked, say that — not "wrong password".
          if (sendIfCredentialThrottled(req, res)) return;
          if (metaMerge.adminRoleRefusal === "owner_verification_required") return res.status(403).json({ error: "owner_verification_required" });
          if (metaMerge.adminRoleRefusal !== "creator_only") return res.status(403).json({ error: "owner_password_required" });
          // Onboarding B: before the password exists, only the creator does it.
          return res.status(403).json({ error: "creator_only" });
        }
        if (metaMerge.ownerPasswordTooShort) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: "admin_password_too_short", minLength: ADMIN_PASSWORD_MIN_LENGTH });
        }
        if (metaMerge.liguillaRefused) {
          await client.query("ROLLBACK");
          const { status, ok, ...body } = metaMerge.liguillaRefused;
          return res.status(status).json(body);
        }

        const mergedValue = metaMerge.value;
        // Onboarding B. With a creator, nothing is published until the admin
        // password exists — whoever writes, through any client. Preparing,
        // editing and importing (published:false) stay open. Refused before
        // the plan is consulted, so it consumes nothing.
        if (creatorIdOf(oldValue) && !hasOwnerPassword(oldValue)
          && newlyPublishedRoundIds(oldValue, mergedValue).length > 0) {
          await client.query("ROLLBACK");
          return res.status(409).json({ error: "admin_password_required" });
        }
        const roundsCheck = validateRoundsIntegrity(mergedValue, oldValue);
        if (!roundsCheck.ok) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: roundsCheck.reason, roundNumber: roundsCheck.roundNumber });
        }
        // Las listas son listas y los objetos, objetos (metaShape.js): las
        // pantallas y la protección de los campos del dueño dan por hecha esa
        // forma.
        const shapeCheck = validateMetaShape(mergedValue, oldValue);
        if (!shapeCheck.ok) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: shapeCheck.reason, field: shapeCheck.field });
        }
        // Los ids nuevos de jornadas, partidos, participantes y apuestas vuelven
        // a pintarse en atributos HTML para todos: sólo con la forma de siempre
        // (metaIds.js).
        const idsCheck = validateMetaIds(mergedValue, oldValue);
        if (!idsCheck.ok) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: idsCheck.reason, kind: idsCheck.kind });
        }
        // Lo mismo para los números que se pintan: jornada, puntos, cuota,
        // penalización (metaNumbers.js).
        const numbersCheck = validateMetaNumbers(mergedValue, oldValue);
        if (!numbersCheck.ok) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: numbersCheck.reason, field: numbersCheck.field });
        }
        // MS2 · R1: una jornada que pasa a publicada con su cierre ya vencido
        // (la pestaña esperó, o la escritura esperó la fila) no se publica. Va
        // después de las revisiones de forma (400) y antes de la de las
        // preguntas, que de otro modo diría que su jornada ya cerró. Lo ya
        // publicado (corregir, resultados, reabrir) no pasa por aquí.
        const lateRound = lateNewlyPublishedRound(oldValue, mergedValue, Date.now());
        if (lateRound) {
          await client.query("ROLLBACK");
          // No deadline at all is not «already passed»: it is a malformed round.
          // (new Date(null) is the epoch, so the type is checked too.)
          const dl = lateRound.deadline;
          if (typeof dl !== "string" || !Number.isFinite(Date.parse(dl))) {
            return res.status(400).json({ error: "invalid_value", field: "rounds.deadline", roundNumber: lateRound.number });
          }
          return res.status(409).json({ error: "round_deadline_passed", roundNumber: lateRound.number });
        }
        // Una pregunta de torneo nueva (o a la que se le cambia el cierre)
        // cierra con una jornada que existe y todavía no cerró (metaBets.js):
        // sin eso, sus respuestas se podrían cambiar para siempre.
        // MS2 · D4: una pregunta cerrada no se reabre (409 bet_close_locked), un
        // id retirado no vuelve (409 bet_retired), una nueva nace con el cierre
        // de una jornada abierta (400 bet_close_required/_past) y el de una
        // abierta sólo se mueve a la hora de su propia jornada (400
        // bet_close_invalid). betCloses.js.
        if (metaMerge.betClosesRefused) {
          await client.query("ROLLBACK");
          const refused = metaMerge.betClosesRefused;
          return res.status(refused.status).json({ error: refused.error, betId: refused.betId });
        }
        const betsCheck = validateBetClosures(mergedValue, oldValue);
        if (!betsCheck.ok) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: betsCheck.reason, betId: betsCheck.betId });
        }

        // MON-001B: real, atomic, server-side enforcement of the actual
        // approved commercial model (see planLimits.js) — fixes both
        // MON-001's original P0 (no backend enforcement existed at all)
        // and MON-001A's own bugs (wrong numbers, a FREE_TRIAL that was
        // never approved, non-atomic checks, and fail-OPEN behavior on
        // unknown data). The entitlement is read fresh from
        // platform_index under lock here — never trusted from the
        // request body, which the quiniela owner controls.
        const entry = platformIdx && Array.isArray(platformIdx.quinielas)
          ? platformIdx.quinielas.find((q) => q.slug === info.slug)
          : null;
        if (info.slug) {
          // MON-001C fix #1: a real per-slug quiniela MUST have a
          // platform_index entry — created atomically alongside its meta
          // by POST /api/create-quiniela. If it's missing here, that's a
          // genuine data-integrity problem, not a legitimate state
          // (unlike the legacy single-tenant quiniela_meta_v1 key, which
          // has no slug at all and predates per-quiniela plans entirely —
          // see the `else` of this `if (info.slug)` for that case, which
          // intentionally skips entitlement enforcement). Silently
          // falling through to an unenforced write here — MON-001B's own
          // residual bug — would let a quiniela with a corrupted/missing
          // platform_index registration add unlimited rounds/participants.
          // Fail closed instead.
          if (!entry) {
            console.error("quiniela-meta write blocked: no platform_index entry found for a per-slug quiniela", { slug: info.slug });
            await client.query("ROLLBACK");
            return res.status(402).json({ error: "entitlement_unavailable" });
          }
          if (!entry.entitlement) {
            // Should be structurally impossible (ensureTable()'s
            // grandfathering migration runs at every boot), but if it
            // somehow still happens, fail CLOSED (deny new capacity)
            // rather than silently allowing it, and make it loud.
            console.error("quiniela-meta write blocked: no entitlement on platform_index entry", { slug: info.slug });
            await client.query("ROLLBACK");
            return res.status(402).json({ error: "entitlement_unavailable" });
          }

          // MON-001C FIX 4: league/season change policy. Selecting a
          // league for the FIRST time (previously unset) is always
          // allowed — that's the legitimate "sin liga -> con liga"
          // transition, and it adopts the tournament's identity from this
          // point on without refunding/resetting any manual lifecycle
          // already consumed. CHANGING an already-selected league/season
          // (or clearing it back to none) once the quiniela is already
          // operating within a commercial cycle — defined durably as
          // "has ever consumed manual lifecycle OR already has a
          // competitionIdentity on its entitlement" — is blocked for a
          // normal owner/admin edit, specifically to prevent
          // "Apertura -> change league -> Clausura -> change league ->
          // Premier" from extending a single quiniela/Plus purchase
          // across multiple real tournaments. A platform-authenticated
          // write (support/correction) is exempt from this restriction.
          const oldLeagueId = oldValue.settings && oldValue.settings.sportsdbLeagueId;
          const oldSeason = oldValue.settings && oldValue.settings.sportsdbSeason;
          const newLeagueId = mergedValue.settings && mergedValue.settings.sportsdbLeagueId;
          const newSeason = mergedValue.settings && mergedValue.settings.sportsdbSeason;
          const leagueOrSeasonChanged = (oldLeagueId || null) !== (newLeagueId || null) || (oldSeason || null) !== (newSeason || null);
          const wasAlreadyOperating = !!(entry.entitlement.competitionIdentity) ||
            (Number.isFinite(entry.lifecycleRoundsConsumed) && entry.lifecycleRoundsConsumed > 0);
          if (leagueOrSeasonChanged && oldLeagueId && wasAlreadyOperating && authTier !== "platform") {
            await client.query("ROLLBACK");
            return res.status(403).json({ error: "league_change_blocked" });
          }
          // Selecting a league for the first time (oldLeagueId was empty)
          // adopts its identity right now, on the entitlement itself —
          // never left null just because the quiniela didn't have one at
          // creation time (that was MON-001C's other fix, for
          // create-quiniela's own path).
          if (newLeagueId && !entry.entitlement.competitionIdentity) {
            entry.entitlement.competitionIdentity = computeCompetitionIdentity(newLeagueId, mergedValue.settings.sportsdbSeason);
          }

          const commercialConfig = (await getRow("commercial_config", client)) || DEFAULT_COMMERCIAL_CONFIG;
          // MON-002C: which tournament cycle this quiniela is playing. Every
          // commercial decision below is made against it, so a plan bought
          // for a previous tournament cannot answer for this one.
          const currentScopeId = entry.tournamentScope && entry.tournamentScope.id;
          const oldParticipantCount = (oldValue.participants || []).length;
          const newParticipantCount = (mergedValue.participants || []).length;
          if (newParticipantCount > oldParticipantCount) {
            const check = checkParticipantCapacity(entry.entitlement, commercialConfig, oldParticipantCount, newParticipantCount - oldParticipantCount, { currentScopeId });
            if (!check.allowed) {
              await client.query("ROLLBACK");
              // MON-002B: the rejection carries everything the paywall needs
              // to render itself — what was hit, and what Plus would give
              // instead. Without it the browser would have to fetch the plan
              // separately, which is both a second round trip and a window in
              // which the two answers can disagree.
              return res.status(402).json({
                error: check.reason, limitType: "participants", plan: check.plan, limit: check.limit,
                upgrade: buildUpgradeOffer(entry.entitlement, commercialConfig, {
                  checkout: await checkoutModeFor(entry.slug, currentScopeId),
                  coverage: plusCoverageOf(mergedValue.settings),
                }),
              });
            }
          }
          // Durable lifecycle: count only round IDs that (a) are
          // published in this write AND (b) have never been counted
          // before, per platform_index's own persisted ID list — NOT
          // meta.rounds.length or a published-count comparison. Deleting
          // a round never removes its ID from this list, so it can never
          // return consumed lifecycle budget; re-publishing a
          // previously-unpublished round with the SAME id (there's no
          // "unpublish" action in the product today, but this is
          // correct regardless) is also never double-counted, since the
          // id simply stays in the list once added.
          // MON-002C: consumption is attributed PER CYCLE, and what exempts a
          // round is that the STORED row still holds it — not merely that its
          // id was spent once. See newlyConsumedIds() for why: an id-only rule
          // let a whole new calendar be published free under the previous
          // cycle's ids, which was reproduced against a live server.
          //
          // oldValue is the row read under lock a few lines above. Passing the
          // INCOMING document here instead would hand the decision to exactly
          // the party the rule exists to constrain.
          const publishedIds = (mergedValue.rounds || [])
            .filter((r) => r && r.published !== false)
            .map((r) => r.id);
          const storedRoundIds = (oldValue.rounds || []).map((r) => r && r.id);
          const newlyConsumedIds = tournamentScope.newlyConsumedIds(entry, publishedIds, {
            currentScopeId, existingRoundIds: storedRoundIds,
          });
          if (newlyConsumedIds.length > 0) {
            const currentConsumed = tournamentScope.consumedInScope(entry, currentScopeId);
            const check = checkLifecycleRoundConsumption(entry.entitlement, commercialConfig, currentConsumed, newlyConsumedIds.length, { currentScopeId });
            if (!check.allowed) {
              await client.query("ROLLBACK");
              return res.status(402).json({
                error: check.reason, limitType: "rounds", plan: check.plan, limit: check.limit,
                upgrade: buildUpgradeOffer(entry.entitlement, commercialConfig, {
                  checkout: await checkoutModeFor(entry.slug, currentScopeId),
                  coverage: plusCoverageOf(mergedValue.settings),
                }),
              });
            }
          }

          // All checks passed — persist the durable lifecycle counters
          // (and the existing display-only participantCount/roundCount
          // cache) in the SAME transaction as the meta write itself, so
          // they can never drift apart under concurrency.
          entry.consumedRoundIdsByScope = tournamentScope.recordConsumption(entry, currentScopeId, newlyConsumedIds);
          // Orientation counter: the rounds of this cycle whose results were
          // published (stored row first, so a round deleted in this write
          // still counts). Recorded AFTER consumption, so a round published
          // in this same write belongs to the cycle.
          if (currentScopeId) {
            entry.resultsRoundIdsByScope = tournamentScope.recordResultsRounds(entry, currentScopeId, [oldValue.rounds, mergedValue.rounds]);
          }
          // Kept in step for anything still reading the flat pre-MON-002C
          // shape (and for a human reading the row): the durable list of every
          // round ever published, across every cycle.
          entry.lifecycleConsumedRoundIds = [...tournamentScope.allConsumedRoundIds(entry)];
          entry.lifecycleRoundsConsumed = tournamentScope.consumedInScope(entry, currentScopeId);
          entry.participantCount = newParticipantCount;
          entry.roundCount = (mergedValue.rounds || []).length;
          await putRow("platform_index", platformIdx, client);
        }
        // else: info.slug is undefined -- the legacy single-tenant
        // quiniela_meta_v1 key, which predates per-quiniela plans and
        // platform_index entirely. No entitlement concept applies to it,
        // consistent with grandfathering's own spirit -- there is nothing
        // to enforce here, by design, not by omission.

        await putRow(info.metaKey, mergedValue, client);
        await client.query("COMMIT");
        // A new admin password: every device's trust in the old one is over
        // (trustDevice). The device that set it is trusted for the new one --
        // only when THIS writer typed it and was allowed to change it (not,
        // say, a legacy plaintext value being migrated to a hash on someone
        // else's save: that writer never knew it).
        const oldOwnerPw = oldValue.settings ? oldValue.settings.ownerPassword : null;
        const newOwnerPw = mergedValue.settings ? mergedValue.settings.ownerPassword : null;
        const typedOwnerPw = value.settings ? value.settings.ownerPassword : null;
        const mayChangeOwnerPw = metaMerge.canChangeOwnerPassword;
        if (mayChangeOwnerPw && typeof typedOwnerPw === "string" && typedOwnerPw && !isHashed(typedOwnerPw)
          && newOwnerPw && newOwnerPw !== oldOwnerPw) {
          trustDevice(req, res, info.slug, OWNER_TARGET, newOwnerPw);
        }
        // participantsRevision goes back so the browser's copy stays current
        // and its NEXT write is judged fresh; participantsRestored tells it
        // that entries it did not know about were kept, which is its cue to
        // reload rather than keep editing a list it has already been shown to
        // be behind on.
        return res.json({
          key: req.params.key, ok: true,
          participantsRevision: readParticipantsRevision(mergedValue),
          participantsRestored: metaMerge.participantsRestored,
          // Fields this write claimed for people it had not seen the current
          // state of. The stored values won; saying so is what keeps this
          // from being a silent loss.
          participantsRefreshed: metaMerge.participantsRefreshed,
          // El tablero de esta pestaña era anterior al cierre del torneo, así
          // que se conservó el guardado. Decirlo evita que el Admin crea que
          // sus jornadas "se borraron solas".
          roundsRestored: metaMerge.roundsRestored,
          // Onboarding B: this write tried to change the name, the entry fee
          // or the points without the admin password; the stored ones stayed.
          ruleFieldsKept: metaMerge.ruleFieldsKept,
          liguillaRulesKept: metaMerge.liguillaRulesKept,
          // HOTFIX-001. The board's server-owned revision, so this tab's NEXT
          // save is judged against the state it just created instead of the
          // one it had loaded. Without it a tab would conflict with itself
          // after every successful write.
          roundsRevision: storedRoundsRevision(mergedValue),
          // MS2: the same for the questions, so this tab's next save is judged
          // against what it just stored.
          betsRevision: storedBetsRevision(mergedValue),
          // MS2 · D4: the questions as stored, with the close fields only the
          // server writes (closesAt, closesRoundId, closeSource…), so the tab
          // keeps them instead of echoing stale ones on its next save. Only
          // admins write meta; the questions hold no hidden answers.
          customBets: Array.isArray(mergedValue.customBets) ? mergedValue.customBets : undefined,
          // True when this write said nothing about the board at all (no
          // `rounds` array, or `rounds: null`). The stored board was kept.
          // Said out loud rather than absorbed, so a client that meant to send
          // one and did not finds out.
          roundsPreserved: roundsWrite.outcome === "no_statement",
          // The revs this write produced, so the tab that made it stays
          // current for its OWN next save instead of being judged stale
          // against the very state it just created.
          participantRevs: participantRevMap(mergedValue),
        });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    } else if (info.kind === "picks") {
      // SEC-001 — Atomic Round Lock: previously, reading the meta (to check the
      // deadline) and writing the picks were two separate, unlocked operations,
      // with a real gap between them. In that gap, a concurrent request — a
      // second pick attempt, or an admin closing/editing the round — could
      // change what "the deadline" means, and this write would never notice.
      // Locking the meta row for the whole check-then-write, inside one
      // transaction, closes that gap: any other request touching the same
      // quiniela's meta has to wait its turn. Postgres's own clock is the time
      // source (not the Node process's), read from inside the same
      // transaction, so it can't be fooled by drift or a slow event loop.
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const metaValue = await getRowLocked(info.metaKey, client);
        // AUD-06: sin quiniela no hay participante que pueda probar quién es,
        // así que no se escribe nada: ni una fila nueva ni encima de una fila
        // huérfana que ya existiera. Mismo 404 que /picks/:pid/match.
        if (!metaValue) {
          await client.query("ROLLBACK");
          return res.status(404).json({ error: "not_found" });
        }
        const participant = (metaValue.participants || []).find((p) => p.id === info.participantId);
        if (!isAuthenticatedAsParticipantReq(req, info.slug, participant)) {
          await client.query("ROLLBACK");
          if (sendIfCredentialThrottled(req, res)) return;
          return res.status(403).json({ error: participant && !participant.pin ? "pin_required" : "unauthorized" });
        }
        const oldPicks = await getRowLocked(req.params.key, client);
        const nowRow = await client.query("SELECT NOW() as now");
        const dbNowMs = nowRow.rows[0].now.getTime();
        // AUD-01: el documento que llega no se escribe tal cual. Se mezcla
        // campo por campo con lo guardado (leído bajo lock), según lo que el
        // navegador dice haber visto (`base`): un envío viejo, otra pestaña o
        // una lectura fallida ya no borran pronósticos confirmados.
        // Sin `base` (una pestaña de antes de esta regla): se aplica lo que
        // trae, campo por campo, sin borrar nada. Una base que no es objeto
        // se toma como vacía.
        const hasBase = !!req.body && Object.prototype.hasOwnProperty.call(req.body, "base");
        const rawBase = hasBase ? req.body.base : undefined;
        const merged = mergePicksWrite({
          stored: oldPicks, incoming: value,
          base: !hasBase ? undefined : (rawBase && typeof rawBase === "object" && !Array.isArray(rawBase) ? rawBase : {}),
        });
        if (!merged.ok) {
          // Un documento que pisaría un partido de liguilla se rechaza con el
          // mismo código de siempre (esos partidos se guardan uno por uno).
          const lgRound = merged.conflicts.map((c) => (metaValue && Array.isArray(metaValue.rounds) ? metaValue.rounds : [])
            .find((r) => r && String(r.id) === c.roundId && liguillaScoringModule.isLiguillaRound(r) && r.published !== false && !String(c.field).startsWith("__extra.")))
            .find(Boolean);
          if (lgRound) {
            await client.query("ROLLBACK");
            return res.status(409).json({ error: "liguilla_pick_conflict", roundId: lgRound.id });
          }
          // FIA-GPT-01: una pestaña de antes del despliegue (sin base) que
          // cambiaría un pronóstico guardado no puede demostrar qué vio: no se
          // escribe nada y se pide recargar. Nunca un éxito falso. El código
          // es uno que ese cliente viejo ya traduce como «…no se guardó nada.
          // Recarga la página…» (UX de ec81210); el motivo va en `reason`.
          if (merged.reloadRequired) {
            await client.query("ROLLBACK");
            return res.status(409).json({ error: "invalid_value", reason: "picks_reload_required", conflicts: merged.conflicts });
          }
          // Lo que se habría pisado sigue guardado: no se escribe nada, y la
          // pantalla recibe lo guardado para mostrarlo.
          const shown = await filterPicksForRequest(req, info, oldPicks || {}, metaValue);
          await client.query("ROLLBACK");
          return res.status(409).json({ error: "picks_conflict", conflicts: merged.conflicts, value: shown });
        }
        const deadlineCheck = await validatePicksDeadline(info, oldPicks, merged.value, metaValue, dbNowMs);
        if (!deadlineCheck.ok) {
          await client.query("ROLLBACK");
          return res.status(403).json({ error: "round_locked" });
        }
        // Liguilla: sus pronósticos se guardan partido a partido (ver
        // /picks/:pid/match). Un documento entero que trae otra cosa para una
        // jornada de liguilla —una pestaña antigua, u otra sesión que guardó
        // antes— se rechaza: nunca se pisa en silencio.
        const liguillaPicks = liguillaRules.validateLiguillaPicksWrite(metaValue, oldPicks, merged.value);
        if (!liguillaPicks.ok) {
          await client.query("ROLLBACK");
          return res.status(409).json({ error: "liguilla_pick_conflict", roundId: liguillaPicks.roundId });
        }
        if (merged.changed || !oldPicks) await putRow(req.params.key, merged.value, client);
        await client.query("COMMIT");
        // Lo que quedó guardado: la pantalla lo adopta como su nueva base.
        return res.json({ key: req.params.key, ok: true, value: merged.value });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }

    // Unreachable by construction: classifyKey only yields platform /
    // quiniela-meta / picks / other, "other" was rejected at the top, and all
    // three remaining branches are now fully self-contained (own transaction,
    // own commit, own return) -- "platform" became so in MON-001F, which is
    // what removed the last unlocked blind write in this handler. Kept as an
    // explicit refusal so a future branch that forgets to return can never
    // silently fall through to an untransactional write again.
    console.error("kv POST reached the unreachable tail for key", req.params.key);
    return res.status(500).json({ error: "server_error" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "server_error" });
  }
});

app.delete("/api/kv/:key", async (req, res) => {
  try {
    const info = classifyKey(req.params.key);
    if (info.kind === "other") return res.status(400).json({ error: "invalid_key" });
    // Correction 08: borrar la fila de compras es borrar la barrera entera.
    if (SERVER_OWNED_KEYS.has(req.params.key)) return res.status(403).json({ error: "server_owned_key" });
    if (info.kind === "quiniela-meta" || info.kind === "picks" || info.kind === "platform") {
      const providedPlatformAuth = req.get("x-qracks-platform-auth") || "";
      const platHash = await getPlatformHash();
      if (!checkPlatformCredential(req, providedPlatformAuth, platHash)) {
        if (sendIfCredentialThrottled(req, res)) return;
        return res.status(403).json({ error: "unauthorized" });
      }
    }
    await pool.query("DELETE FROM kv WHERE key = $1", [req.params.key]);
    res.json({ key: req.params.key, deleted: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "server_error" });
  }
});

// ---------- liguilla: un pronóstico, un partido ----------
//
// Sprint de liguilla. En una jornada de liguilla cada partido se guarda solo,
// en cuanto está completo, y el servidor lo confirma. Este endpoint escribe UN
// partido sobre lo guardado (leído bajo lock), así que dos sesiones que
// guardan partidos distintos nunca se pisan; y si dos guardan el MISMO
// partido, gana la que sabía lo que había: `expected` es lo que el navegador
// cree que está guardado, y si no coincide se devuelve 409 con lo guardado.
// El cierre se juzga con el reloj de Postgres, igual que en /api/kv.
const PICK_PARTICIPANT_ID = /^[a-z0-9_]{1,60}$/i;
const QUINIELA_SLUG = /^[a-z0-9-]{1,60}$/;
app.post("/api/quinielas/:slug/picks/:pid/match", async (req, res) => {
  const { slug, pid } = req.params;
  if (!QUINIELA_SLUG.test(slug) || !PICK_PARTICIPANT_ID.test(pid)) return res.status(400).json({ error: "invalid_key" });
  const body = req.body || {};
  if (typeof body.roundId !== "string" || typeof body.matchId !== "string") return res.status(400).json({ error: "invalid_params" });
  const metaKey = `quiniela:${slug}:meta`;
  const picksKey = `quiniela:${slug}:picks:${pid}`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const meta = await getRowLocked(metaKey, client);
    if (!meta) { await client.query("ROLLBACK"); return res.status(404).json({ error: "not_found" }); }
    const participant = (meta.participants || []).find((p) => p && p.id === pid);
    if (!isAuthenticatedAsParticipantReq(req, slug, participant)) {
      await client.query("ROLLBACK");
      if (sendIfCredentialThrottled(req, res)) return;
      return res.status(403).json({ error: participant && !participant.pin ? "pin_required" : "unauthorized" });
    }
    const picksDoc = (await getRowLocked(picksKey, client)) || {};
    const nowRow = await client.query("SELECT NOW() as now");
    const now = nowRow.rows[0].now;
    const out = liguillaRules.applyMatchPick({
      meta, picksDoc, roundId: body.roundId, matchId: body.matchId,
      value: body.value, expected: body.expected === undefined ? null : body.expected, nowMs: now.getTime(),
    });
    if (!out.ok) {
      await client.query("ROLLBACK");
      const { status, ok, ...rest } = out;
      return res.status(status).json(rest);
    }
    if (!out.unchanged) await putRow(picksKey, out.doc, client);
    await client.query("COMMIT");
    return res.json({ ok: true, value: out.accepted, acceptedAt: now.toISOString() });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("liguilla match pick failed", err);
    return res.status(500).json({ error: "server_error" });
  } finally {
    client.release();
  }
});

// ---------- liguilla: colocar un partido pendiente ----------
//
// D4. Un partido que el sync no pudo ubicar sin ambigüedad queda en
// `stagedFixtures` («pendientes de colocar»). Sólo el Admin lo coloca, y sólo
// en un borrador (jornada sin publicar, por tanto sin pronósticos): nada
// publicado se toca. `stagedFixtures` lo escribe sólo el servidor, por eso
// esto es un endpoint y no un guardado de la meta.
app.post("/api/quinielas/:slug/staged/place", async (req, res) => {
  const { slug } = req.params;
  if (!QUINIELA_SLUG.test(slug)) return res.status(400).json({ error: "invalid_key" });
  const body = req.body || {};
  if (typeof body.identityKey !== "string" || typeof body.roundId !== "string") return res.status(400).json({ error: "invalid_params" });
  const metaKey = `quiniela:${slug}:meta`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const meta = await getRowLocked(metaKey, client);
    if (!meta) { await client.query("ROLLBACK"); return res.status(404).json({ error: "not_found" }); }
    const { isAdminOrOwner } = computeRequesterIdentity(req, slug, meta);
    if (!isAdminOrOwner) {
      await client.query("ROLLBACK");
      if (sendIfCredentialThrottled(req, res)) return;
      return res.status(403).json({ error: "forbidden" });
    }
    const staged = Array.isArray(meta.stagedFixtures) ? meta.stagedFixtures : [];
    const at = staged.findIndex((f) => f && identityKey(f.provider, f.providerFixtureId) === body.identityKey);
    if (at < 0) { await client.query("ROLLBACK"); return res.status(404).json({ error: "staged_not_found" }); }
    const round = (meta.rounds || []).find((r) => r && r.id === body.roundId);
    if (!round) { await client.query("ROLLBACK"); return res.status(404).json({ error: "round_not_found" }); }
    if (round.published !== false || round.resultsPublished) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "round_not_draft" });
    }
    const before = JSON.parse(JSON.stringify(meta));
    const fx = staged[at];
    round.matches = Array.isArray(round.matches) ? round.matches : [];
    if (!round.matches.some((m) => m && identityKey(m.externalProvider || round.provider, m.externalEventId) === body.identityKey)) {
      round.matches.push({ id: "m_" + crypto.randomBytes(5).toString("hex"), ...matchFromFixture(fx) });
    }
    meta.stagedFixtures = staged.filter((_, i) => i !== at);
    await putRow(metaKey, stampMetaWrite(meta, before), client);
    await client.query("COMMIT");
    return res.json({ ok: true });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("staged place failed", err);
    return res.status(500).json({ error: "server_error" });
  } finally {
    client.release();
  }
});

// El módulo de puntos de la liguilla, el MISMO archivo que usa el servidor.
// Sin caché larga: si cambia con un deploy, el navegador lo vuelve a pedir.
// La Tabla, el MISMO archivo que usa el servidor para verificar la tabla final.
app.get("/standings.js", (req, res) => {
  res.set("Cache-Control", "no-cache");
  res.type("application/javascript");
  res.sendFile(path.join(__dirname, "standings.js"));
});

app.get("/liguillaScoring.js", (req, res) => {
  res.set("Cache-Control", "no-cache");
  res.type("application/javascript");
  res.sendFile(path.join(__dirname, "liguillaScoring.js"));
});

// ---------- narrow self-service endpoints ----------

// Las rutas públicas que reciben `metaKey` en el cuerpo (registrarse, PIN,
// contraseña de dueño, sesión) sólo pueden apuntar a la meta de una quiniela,
// igual que picks-batch y submit-bet-answer: nunca a otra fila de kv.
function isQuinielaMetaKey(key) {
  return key === "quiniela_meta_v1" || (typeof key === "string" && /^quiniela:[a-z0-9-]{1,60}:meta$/.test(key));
}

// The quiniela a metaKey names: its slug, or null for the legacy root key.
// Used to scope credential checks to the row actually being read or written,
// never to a client-supplied `slug`.
function slugFromMetaKey(metaKey) {
  const m = String(metaKey || "").match(/^quiniela:([a-z0-9-]{1,60}):meta$/);
  return m ? m[1] : null;
}

app.post("/api/verify-owner", rateLimit("verify-owner"), async (req, res) => {
  try {
    const { metaKey, password } = req.body || {};
    if (!metaKey) return res.status(400).json({ error: "missing_metaKey" });
    if (!isQuinielaMetaKey(metaKey)) return res.status(400).json({ error: "invalid_metaKey" });
    const value = await getRow(metaKey);
    if (!value) return res.json({ ok: false });
    const credSlug = slugFromMetaKey(metaKey);
    const stored = value.settings ? value.settings.ownerPassword : null;
    if (checkCredential(req, credSlug, OWNER_TARGET, password, stored)) {
      trustDevice(req, res, credSlug, OWNER_TARGET, stored);
      return res.json({ ok: true });
    }
    // Recovery fallback — reachable ONLY when there is currently no owner
    // password set at all (never as a bypass while a real one exists, since
    // this whole branch is gated behind `!stored`). In that specific state,
    // the extra owner-password layer is already absent for this quiniela —
    // so falling back to the same admin-or-owner credential already
    // accepted for every other meta write (owner password OR an admin
    // participant's own PIN, see isRequestAdminOrOwner) isn't a new, weaker
    // permission — it's the same rule the rest of the backend already uses,
    // applied here too, so an admin isn't locked out of Ajustes after a
    // PIN-based credential rotation.
    // Onboarding B: never for a quiniela with a creator. There the creator
    // sets the password first (/api/set-admin-password), and no PIN opens the
    // protected settings in the meantime.
    if (!stored && !creatorIdOf(value)) {
      const providedAuth = req.get("x-qracks-auth") || "";
      const bound = boundParticipantId(req);
      const admin = (value.participants || []).find(
        (p) => p.isAdmin && p.pin && p.id === bound && checkCredential(req, credSlug, p.id, providedAuth, p.pin)
      );
      if (admin) {
        trustDevice(req, res, credSlug, admin.id, admin.pin);
        return res.json({ ok: true });
      }
    }
    if (sendIfCredentialThrottled(req, res)) return;
    res.json({ ok: false });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "server_error" });
  }
});

app.post("/api/verify-platform", rateLimit("verify-platform"), async (req, res) => {
  try {
    const { password } = req.body || {};
    const stored = await getPlatformHash();
    const ok = checkPlatformCredential(req, password, stored);
    if (!ok && sendIfCredentialThrottled(req, res)) return;
    if (ok) trustDevice(req, res, PLATFORM_SCOPE, PLATFORM_TARGET, stored);
    res.json({ ok });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "server_error" });
  }
});

app.post("/api/verify-pin", rateLimit("verify-pin"), async (req, res) => {
  try {
    const { metaKey, participantId, pin } = req.body || {};
    if (!metaKey || !participantId) return res.status(400).json({ error: "missing_params" });
    if (!isQuinielaMetaKey(metaKey)) return res.status(400).json({ error: "invalid_metaKey" });
    const value = await getRow(metaKey);
    const participant = value ? (value.participants || []).find((p) => p.id === participantId) : null;
    // A participant with no PIN yet isn't "verified" — the frontend should
    // route them to /api/set-pin instead of treating this as a pass.
    const credSlug = slugFromMetaKey(metaKey);
    const ok = !!(participant && participant.pin
      && checkCredential(req, credSlug, participant.id, pin, participant.pin));
    if (!ok && sendIfCredentialThrottled(req, res)) return;
    if (ok) {
      // Scoped to the quiniela whose row was checked, never the body's slug.
      issueSessionCookie(res, credSlug, participant);
      trustDevice(req, res, credSlug, participant.id, participant.pin);
    }
    res.json({ ok });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "server_error" });
  }
});

// Who may choose the first PIN of an admin besides the setup-claim holder
// (adminPinClaim.js): the admin password, an admin's own session or bound PIN
// (isRequestAdminOrOwner) — or, unbound, ANY admin's PIN typed on this device
// ("pide a otro admin que escriba aquí su PIN"). Every value here is compared
// only against admin-level credentials, each as its own target, so a match is
// always the authorization itself and never a free guess.
function isAdminClaimAuthorized(req, slug, value) {
  if (isRequestAdminOrOwner(req, slug, value)) return true;
  if (boundParticipantId(req)) return false;
  const provided = req.get("x-qracks-auth") || "";
  return (value.participants || []).some(
    (p) => p.isAdmin && p.pin && checkCredential(req, slug, p.id, provided, p.pin)
  );
}

// This IS the controlled activation path for participants who don't have a
// PIN yet (old or new): if they have no PIN on file, no proof is required to
// set their first one (there's nothing to prove yet); if they already have
// one, the current PIN must match. Either way, this is the only way a PIN
// ever gets set — never implicitly through a public picks request.
// Exception: an ADMIN with no PIN is not up for grabs. Their first PIN needs
// the setup claim from create-quiniela or an admin/owner credential (see
// adminPinClaim.js) — otherwise whoever opened the link first after the
// creator left the onboarding would become the admin.
app.post("/api/set-pin", rateLimit("verify-pin"), async (req, res) => {
  try {
    const { metaKey, participantId, currentPin, newPin } = req.body || {};
    if (!metaKey || !participantId || !/^\d{4}$/.test(String(newPin || ""))) {
      return res.status(400).json({ error: "invalid_params" });
    }
    if (!isQuinielaMetaKey(metaKey)) return res.status(400).json({ error: "invalid_metaKey" });
    // MON-001F: same lock-bypass fix as submit-bet-answer — an unlocked
    // read-modify-write of the whole meta document could revert concurrent
    // changes to rounds, results, participants or settings. The current-PIN
    // check now also runs against the state observed AFTER the lock, so it
    // can't validate against a PIN that another request already replaced.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const value = await getRowLocked(metaKey, client);
      if (!value) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "not_found" });
      }
      const participant = (value.participants || []).find((p) => p.id === participantId);
      if (!participant) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "participant_not_found" });
      }
      // The slug the claim and the credentials are judged against comes from
      // the metaKey actually being written, never from the client's `slug`.
      const claimSlug = slugFromMetaKey(metaKey);
      if (participant.pin && !checkCredential(req, claimSlug, participant.id, currentPin, participant.pin)) {
        await client.query("ROLLBACK");
        if (sendIfCredentialThrottled(req, res)) return;
        return res.status(403).json({ error: "wrong_current_pin" });
      }
      // Onboarding B: the creator's first PIN is never authorized by another
      // admin's PIN or session — only by the setup claim or the admin password.
      const isCreatorSeat = creatorIdOf(value) === participant.id;
      // #49 · opción B: en una quiniela antigua sin dueño verificado, el PIN
      // de OTRO admin no autoriza el primer PIN de un admin (sería quedarse
      // con su asiento). Lo resuelve la contraseña que pone Plataforma.
      const ownerUnverifiedSeat = !creatorIdOf(value) && !hasOwnerPassword(value);
      const firstPin = adminPinClaim.decideFirstPin({
        participant,
        hasValidSetupClaim: !participant.pin && hasValidAdminSetupClaim(req, claimSlug, participant.id),
        isAdminOrOwner: !participant.pin && participant.isAdmin && (isCreatorSeat
          ? headerIsOwnerPassword(req, claimSlug, value)
          : (!ownerUnverifiedSeat && isAdminClaimAuthorized(req, claimSlug, value)))
      });
      if (!firstPin.ok) {
        await client.query("ROLLBACK");
        if (sendIfCredentialThrottled(req, res)) return;
        return res.status(403).json({ error: ownerUnverifiedSeat ? "owner_verification_required" : firstPin.error });
      }
      const claimingAdmin = !participant.pin && !!participant.isAdmin;
      // MON-002B QA fix: the snapshot is taken BEFORE the change so the
      // revision stamp can see it. Without advancing this participant's rev,
      // an Admin tab loaded before the reset would still look fresh, and its
      // next ordinary save would write the OLD pin straight back over it.
      const beforePinChange = JSON.parse(JSON.stringify(value));
      // The same PIN again keeps its hash (and so its failed-attempt state).
      // The caller proved the current PIN above, so this tells them nothing.
      participant.pin = hashUnlessUnchanged(newPin, participant.pin);
      const storedAfterPin = stampMetaWrite(value, beforePinChange);
      await putRow(metaKey, storedAfterPin, client);
      await client.query("COMMIT");
      if (claimingAdmin) clearAdminSetupClaim(res, claimSlug);
      // Same rule as self-register: the session is scoped to the quiniela
      // whose row was written, never to the client-supplied `slug`.
      issueSessionCookie(res, claimSlug, participant);
      // The device that completed the change is trusted for the NEW PIN; every
      // other device's trust was for the old version and no longer counts.
      trustDevice(req, res, claimSlug, participant.id, participant.pin);
      res.json({ ok: true, participantRevs: participantRevMap(storedAfterPin) });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "server_error" });
  }
});

// "¿Olvidaste tu PIN?" for an admin: a new PIN chosen by proving the ADMIN
// PASSWORD, with no session and no other admin needed (the sole admin who
// forgot their PIN had no way back before this). It grants nothing new: the
// admin password can already set any participant's PIN through Ajustes; this
// is the same power, reachable from the login screen.
// - Only for a participant who is an admin; anyone else asks an admin.
// - The admin password goes in X-Qracks-Auth, never in the body, unbound to a
//   participant, and is checked through checkCredential: the failed-attempt
//   limiter applies exactly as on verify-owner (429 with the time left).
// - The new PIN is ALWAYS hashed with a fresh salt, never kept even if it is
//   the same value: the credential gets a new version, so every other device's
//   trust in the old PIN and every old session for this person end
//   (trustDevice, pinFingerprint), and the answer never tells whether the
//   chosen PIN equals the old one. Nothing about the old PIN is ever returned.
// - The device that completes it gets a session and trust for the new PIN
//   (and for the admin password it just proved).
app.post("/api/recover-admin-pin", rateLimit("recover-admin-pin"), async (req, res) => {
  try {
    const { metaKey, participantId, newPin } = req.body || {};
    if (!metaKey || !participantId || !/^\d{4}$/.test(String(newPin || ""))) {
      return res.status(400).json({ error: "invalid_params" });
    }
    if (!isQuinielaMetaKey(metaKey)) return res.status(400).json({ error: "invalid_metaKey" });
    const slug = slugFromMetaKey(metaKey);
    if (!slug) return res.status(400).json({ error: "invalid_params" });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const value = await getRowLocked(metaKey, client);
      if (!value) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "not_found" });
      }
      const participant = (value.participants || []).find((p) => p.id === participantId);
      if (!participant || !participant.isAdmin) {
        // Checked before the password, so a non-admin target costs nothing
        // and answers nothing about the password.
        await client.query("ROLLBACK");
        return res.status(403).json({ error: "not_admin" });
      }
      const ownerPassword = value.settings ? value.settings.ownerPassword : null;
      if (!ownerPassword) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "no_admin_password" });
      }
      // Against the row read under lock: a password changed a moment ago is
      // the one that counts.
      if (!headerIsOwnerPassword(req, slug, value)) {
        await client.query("ROLLBACK");
        if (sendIfCredentialThrottled(req, res)) return;
        return res.status(403).json({ error: "wrong_admin_password" });
      }
      const hadPin = !!participant.pin;
      const beforePinChange = JSON.parse(JSON.stringify(value));
      participant.pin = hashPassword(newPin);
      const storedAfterPin = stampMetaWrite(value, beforePinChange);
      await putRow(metaKey, storedAfterPin, client);
      await client.query("COMMIT");
      if (!hadPin) clearAdminSetupClaim(res, slug);
      console.log("admin_pin_recovered", { slug, hadPin });
      issueSessionCookie(res, slug, participant);
      trustDevice(req, res, slug, participant.id, participant.pin);
      trustDevice(req, res, slug, OWNER_TARGET, ownerPassword);
      res.json({ ok: true, participantRevs: participantRevMap(storedAfterPin) });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "server_error" });
  }
});

// Onboarding B: the FIRST admin password of a quiniela with a creator.
// - Only the creator, and only with their PIN typed in this same request
//   (X-Qracks-Participant = the creator, X-Qracks-Auth = their PIN): a
//   session is not enough, since it lasts a year and the phone may be lent.
//   The PIN goes through checkCredential, so the failed-attempt limiter applies
//   (429 with the time left), exactly as on verify-pin.
// - Anyone else — a co-admin, a participant, nobody — gets 403 before any
//   credential is compared.
// - Under the row lock and only while there is none: of several concurrent
//   requests one wins and the rest get 409. Changing it afterwards takes the
//   current password (Ajustes), as always.
// - Quinielas without a creator are not served here: their rules are unchanged.
// It sets the password and nothing else: publishing stays a separate,
// explicit action of the Admin.
app.post("/api/set-admin-password", rateLimit("set-admin-password"), async (req, res) => {
  try {
    const { metaKey, password } = req.body || {};
    const slug = slugFromMetaKey(metaKey);
    if (!slug || typeof password !== "string") return res.status(400).json({ error: "invalid_params" });
    const cleanPassword = cleanAdminPassword(password);
    if (!cleanPassword) {
      return res.status(400).json({ error: "admin_password_too_short", minLength: ADMIN_PASSWORD_MIN_LENGTH });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const value = await getRowLocked(metaKey, client);
      if (!value) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "not_found" });
      }
      if (!creatorIdOf(value)) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "not_applicable" });
      }
      const participant = creatorParticipant(value);
      if (!participant || !participant.isAdmin || !participant.pin || boundParticipantId(req) !== participant.id) {
        await client.query("ROLLBACK");
        return res.status(403).json({ error: "not_creator" });
      }
      // Against the row read under lock: a PIN changed a moment ago is the one
      // that counts.
      if (!checkCredential(req, slug, participant.id, req.get("x-qracks-auth") || "", participant.pin)) {
        await client.query("ROLLBACK");
        if (sendIfCredentialThrottled(req, res)) return;
        return res.status(403).json({ error: "wrong_pin" });
      }
      if (hasOwnerPassword(value)) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "already_set" });
      }
      const beforePassword = JSON.parse(JSON.stringify(value));
      if (!value.settings || typeof value.settings !== "object") value.settings = {};
      value.settings.ownerPassword = hashPassword(cleanPassword);
      const storedAfterPassword = stampMetaWrite(value, beforePassword);
      await putRow(metaKey, storedAfterPassword, client);
      await client.query("COMMIT");
      console.log("admin_password_set", { slug });
      // The device that set it is trusted for it, and for the PIN it proved.
      trustDevice(req, res, slug, OWNER_TARGET, storedAfterPassword.settings.ownerPassword);
      trustDevice(req, res, slug, participant.id, participant.pin);
      res.json({ ok: true });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "server_error" });
  }
});

// Silent, read-only check used when the Access Link is opened: is there a
// still-valid session for this device? Only the resulting user state goes
// back to the frontend — the token itself never leaves this handler.
app.post("/api/verify-session", async (req, res) => {
  try {
    const { slug, metaKey } = req.body || {};
    if (!metaKey) return res.status(400).json({ error: "missing_params" });
    if (!isQuinielaMetaKey(metaKey)) return res.status(400).json({ error: "invalid_metaKey" });
    const session = readSessionFromCookie(req, slug);
    if (!session) {
      res.clearCookie(sessionCookieName(slug), SESSION_COOKIE_CLEAR_OPTIONS);
      return res.json({ ok: false });
    }
    const value = await getRow(metaKey);
    const participant = value ? (value.participants || []).find((p) => p.id === session.participantId) : null;
    if (!participant || session.pinFp !== pinFingerprint(participant.pin)) {
      res.clearCookie(sessionCookieName(slug), SESSION_COOKIE_CLEAR_OPTIONS);
      return res.json({ ok: false });
    }
    res.json({
      ok: true,
      participantId: participant.id,
      name: participant.name,
      isAdmin: !!participant.isAdmin,
      hasPin: !!participant.pin
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "server_error" });
  }
});

app.post("/api/clear-session", async (req, res) => {
  try {
    const { slug } = req.body || {};
    res.clearCookie(sessionCookieName(slug), SESSION_COOKIE_CLEAR_OPTIONS);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "server_error" });
  }
});

app.post("/api/self-register", async (req, res) => {
  const client = await pool.connect();
  try {
    const { metaKey, name, pin, slug } = req.body || {};
    const cleanName = String(name || "").trim();
    if (!metaKey || !cleanName || !/^\d{4}$/.test(String(pin || ""))) {
      // MON-001C fix #2: removed the manual client.release() that used to
      // live here — this `return` is still inside the outer try block, so
      // the `finally` at the bottom of this handler ALREADY runs on this
      // path too. Releasing here AND in finally was a real double-release
      // bug (releasing an already-released pg client back to the pool
      // twice). ONE release strategy now: finally, exclusively, on every
      // path out of this function.
      return res.status(400).json({ error: "invalid_params" });
    }
    if (!isQuinielaMetaKey(metaKey)) return res.status(400).json({ error: "invalid_metaKey" });
    // MON-001B: converted from an unlocked read-then-write (the same real
    // race MON-001A left open: two people registering at the exact same
    // moment could both read "9 participants" and both get accepted,
    // landing at 11 on a 10-person plan) into a locked transaction — same
    // lock ORDER as the generic quiniela-meta write path above
    // (platform_index first, then this quiniela's own meta row), so the
    // two paths can never deadlock against each other.
    await client.query("BEGIN");
    const metaKeyMatch = String(metaKey).match(/^quiniela:([a-z0-9-]{1,60}):meta$/);
    const derivedSlug = metaKeyMatch ? metaKeyMatch[1] : null;
    const platformIdx = derivedSlug ? await getRowLocked("platform_index", client) : null;
    const value = await getRowLocked(metaKey, client);
    // La quiniela heredada que ya se mudó a /q/<slug> sólo guarda a dónde se
    // fue: nadie se registra ahí.
    if (!value || value.migratedTo) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "not_found" });
    }
    if (!Array.isArray(value.participants)) value.participants = [];
    if (value.participants.some((p) => p.name.toLowerCase() === cleanName.toLowerCase())) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "name_taken" });
    }
    // Slug is derived from metaKey itself (the same pattern classifyKey()
    // already uses) rather than trusted from the request body's separate
    // `slug` field, so this can never be pointed at a different
    // quiniela's entitlement than the one actually being written to.
    const entry = platformIdx && Array.isArray(platformIdx.quinielas)
      ? platformIdx.quinielas.find((q) => q.slug === derivedSlug)
      : null;
    if (derivedSlug) {
      // MON-001C fix #1: same residual bypass as the generic write path
      // above — a real per-slug quiniela (derivedSlug present) with no
      // matching platform_index entry is a genuine data-integrity
      // problem, not a legitimate state to silently skip enforcement for.
      // Only the legacy single-tenant key (derivedSlug null) intentionally
      // has no entitlement concept at all.
      if (!entry) {
        console.error("self-register blocked: no platform_index entry found for a per-slug quiniela", { slug: derivedSlug });
        await client.query("ROLLBACK");
        return res.status(402).json({ error: "entitlement_unavailable" });
      }
      if (!entry.entitlement) {
        console.error("self-register blocked: no entitlement on platform_index entry", { slug: derivedSlug });
        await client.query("ROLLBACK");
        return res.status(402).json({ error: "entitlement_unavailable" });
      }
      const commercialConfig = (await getRow("commercial_config", client)) || DEFAULT_COMMERCIAL_CONFIG;
      const check = checkParticipantCapacity(entry.entitlement, commercialConfig, value.participants.length, 1, {
        currentScopeId: entry.tournamentScope && entry.tournamentScope.id,
      });
      if (!check.allowed) {
        await client.query("ROLLBACK");
        // MON-002B: deliberately the BARE code, with no plan name, no limit
        // and no upgrade block. This endpoint answers a participant, and
        // whether the organizer should pay QRACKS is not a participant's
        // business — they are told the quiniela is full and to talk to the
        // organizer, which is all they can act on. Every other capacity
        // rejection in this file is Admin-facing and does carry the details.
        return res.status(402).json({ error: check.reason });
      }
    }
    const newParticipant = {
      id: "p_" + crypto.randomBytes(9).toString("hex"),
      name: cleanName, isAdmin: false, paid: false, pin: hashPassword(pin)
    };
    // MON-002B: this write CHANGES the membership, so it advances the
    // revision — which is precisely what later marks an Admin tab loaded
    // before this moment as stale, so that tab's next save keeps this person
    // instead of overwriting them away (see metaParticipants.js).
    // HOTFIX-001: `rounds`/`roundsRevision` are part of this snapshot even
    // though registering nobody touches them. stampMetaWrite() computes the
    // stored board revision by comparing against what it is given, so a
    // snapshot that omitted the board would look like "the board changed" and
    // reset a revision every open Admin tab is being judged against.
    // MS2 (Technical QA, ronda 4): the same for the questions. Without them
    // here, registering looked like "the questions changed" and renumbered
    // betsRevision from 0, so an Admin tab that had missed another admin's
    // question passed as current and deleted it.
    const beforeRegistration = {
      participants: value.participants,
      participantsRevision: readParticipantsRevision(value),
      rounds: value.rounds,
      roundsRevision: storedRoundsRevision(value),
      customBets: value.customBets,
      betsRevision: storedBetsRevision(value),
    };
    value.participants = value.participants.concat([newParticipant]);
    if (entry) {
      entry.participantCount = value.participants.length;
      await putRow("platform_index", platformIdx, client);
    }
    const storedAfterRegistration = stampMetaWrite(value, beforeRegistration);
    await putRow(metaKey, storedAfterRegistration, client);
    await client.query("COMMIT");
    // MON-001C fix #3: the session cookie's quiniela identity must be the
    // SERVER-DERIVED, validated derivedSlug — never the client-supplied
    // `slug` field from the request body. Before this fix, a request
    // could send metaKey pointing at quiniela A (whose capacity was
    // actually checked and whose participant was actually written) but a
    // DIFFERENT `slug` field for quiniela B, and the session cookie would
    // have been scoped to B — a real identity-confusion bug, not just a
    // theoretical one. derivedSlug is null only for the legacy
    // single-tenant key, where the cookie's own scoping has always been
    // slug-less by design; issueSessionCookie handles that null the same
    // way it always has.
    issueSessionCookie(res, derivedSlug, newParticipant);
    trustDevice(req, res, derivedSlug, newParticipant.id, newParticipant.pin);
    res.json({ ok: true, participant: { id: newParticipant.id, name: newParticipant.name, isAdmin: false, paid: false, hasPin: true } });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(err);
    res.status(500).json({ error: "server_error" });
  } finally {
    client.release();
  }
});

// ---------- the plan a quiniela is actually on (MON-002B) ----------
//
// The one place the Admin's own screens read their plan from. Before this
// endpoint existed there was NO way for an organizer to see what plan they
// were on, how much of it they had used, or what upgrading would give them —
// the entire commercial model was invisible until it rejected an action, and
// the only thing that had ever been visible was a legacy banner quoting a
// different threshold and a different price than the server enforced.
//
// Backend is the single source of truth here, deliberately: the response is
// shaped so the browser can render the plan line, the warnings and the
// paywall WITHOUT knowing what FREE means, what PLUS costs, or when a round
// budget applies. Duplicating any of that in the client is exactly how the
// two paywalls drifted apart in the first place.
//
// It replaces GET /api/payment-status/:slug, which is gone: that endpoint
// served the legacy "N jornadas gratis, then deposit $10 x participants"
// model, needed no authentication at all, and handed anyone who asked the
// platform's own bank details along with it.
app.get("/api/quinielas/:slug/plan", async (req, res) => {
  try {
    const slug = req.params.slug;
    const meta = await getRow(`quiniela:${slug}:meta`);
    if (!meta) return res.status(404).json({ error: "not_found" });

    // Admin/owner only. A participant has no business seeing what the
    // organizer pays QRACKS, and this is the response that carries the price.
    const { isAdminOrOwner } = computeRequesterIdentity(req, slug, meta);
    if (!isAdminOrOwner) return sendIfCredentialThrottled(req, res) || res.status(403).json({ error: "forbidden" });

    const idx = await getRow("platform_index");
    const entry = idx && Array.isArray(idx.quinielas)
      ? idx.quinielas.find((q) => q.slug === slug)
      : null;
    if (!entry || !entry.entitlement) {
      // Same fail-closed answer the write paths give, rather than inventing
      // a plan to fill the screen with.
      return res.status(200).json({ available: false, error: "entitlement_unavailable" });
    }

    const commercialConfig = (await getRow("commercial_config")) || DEFAULT_COMMERCIAL_CONFIG;
    const participantsUsed = Array.isArray(meta.participants) ? meta.participants.length : 0;
    // MON-002C: the budget shown is the one being enforced — what the CURRENT
    // tournament cycle has spent, not everything the quiniela has ever
    // published. A quiniela on its second tournament starts at zero even
    // though its history is full of rounds.
    const currentScope = entry.tournamentScope || null;
    const roundsUsed = currentScope
      ? tournamentScope.consumedInScope(entry, currentScope.id)
      : (Number.isFinite(entry.lifecycleRoundsConsumed) ? entry.lifecycleRoundsConsumed : 0);

    const summary = summarizePlan(entry.entitlement, commercialConfig, { participantsUsed, roundsUsed }, {
      checkout: await checkoutModeFor(entry.slug, currentScope && currentScope.id),
      coverage: plusCoverageOf(meta.settings),
    });
    // The league's display NAME lives in the browser's own picker list and is
    // not a commercial rule, so it is not duplicated here; what the server
    // does own — which tournament this quiniela is bound to — is returned as
    // the identity itself plus a label that reads correctly on its own.
    const season = meta.settings && meta.settings.sportsdbSeason;
    res.json({
      ...summary,
      competition: {
        ...summary.competition,
        leagueId: (meta.settings && meta.settings.sportsdbLeagueId) || null,
        season: season || null,
        label: summary.competition.bound && season ? `Temporada ${season}` : null,
      },
      // MON-002C. Deliberately carries NO scope id and no provider ids: the
      // screens need to say which tournament is being played and whether it
      // is over, and neither of those is an identifier. Keeping the id out of
      // the response also keeps it out of anything a browser could echo back.
      // MON-003: la compra (id de QRACKS, no del proveedor) que otorgó el Plus
      // de ESTE torneo, si lo otorgó una. Ver confirmedPurchaseIdOf.
      confirmedPurchaseId: confirmedPurchaseIdOf(entry),
      tournament: currentScope ? {
        cycle: currentScope.editionSeq,
        name: currentScope.displayName || null,
        state: tournamentScope.readLifecycle(currentScope),
        startedAt: currentScope.startedAt || null,
        endedAt: currentScope.endedAt || null,
        // Whether this quiniela has ever played an earlier tournament — what
        // tells the screen to say "tu Plus anterior no se transfiere" rather
        // than explaining cycles to somebody on their first one.
        previousCycles: Array.isArray(entry.scopeHistory) ? entry.scopeHistory.length : 0,
        // Orientation: how many rounds of THIS tournament have had their
        // results published (a count, no ids), as RECORDED by the writes —
        // never re-derived from the round array here. null until this cycle
        // has a record (a quiniela from before it gets one on its next save).
        resultsRounds: tournamentScope.recordedResultsRounds(entry, currentScope.id),
      } : null,
    });
  } catch (err) {
    console.error("plan read failed", err);
    res.status(500).json({ error: "server_error" });
  }
});

// ---------- advancing the tournament cycle (MON-002C) ----------
//
// The ONE place a quiniela moves from one tournament to the next. Both
// endpoints below call it, so a close and a plain "empezar torneo nuevo"
// cannot drift into doing the transition differently — they are the same
// event, with different ceremony around it.
//
// It MUTATES `entry` (a platform_index entry already read under lock) and
// returns the transition, or null when the stored cycle is unusable. Writing
// the row and committing stays with the CALLER: that is what lets the close
// endpoint put this and the meta changes into the same transaction.
function advanceTournamentCycle(entry, { meta, displayName, now, commercialConfig }) {
  const previous = entry.tournamentScope;
  const ended = tournamentScope.endScope(previous, tournamentScope.ENDED_REASONS.ADMIN_STARTED_NEW_CYCLE, now);
  const next = tournamentScope.buildNextScope(previous, {
    sportKey: previous.sportKey,
    provider: previous.providerRefs && previous.providerRefs.provider,
    competitionId: previous.providerRefs && previous.providerRefs.competitionId,
    displayName,
    providerSeasonId: (meta && meta.settings && meta.settings.sportsdbSeason) || null,
    startedAt: now,
  });
  if (!next) return null;

  // The previous cycle moves into the history WITH what it spent, so the
  // record of how much each tournament used survives intact.
  entry.scopeHistory = Array.isArray(entry.scopeHistory) ? entry.scopeHistory : [];
  entry.scopeHistory.push({
    scope: ended,
    roundsConsumed: tournamentScope.consumedInScope(entry, previous.id),
    entitlementAtEnd: entry.entitlement,
    closedAt: now,
  });
  entry.tournamentScope = next;
  // The new cycle starts empty. The OLD cycle's ids stay exactly where they
  // are, which is what keeps a re-published old round free and a new round
  // chargeable.
  entry.consumedRoundIdsByScope = tournamentScope.recordConsumption(entry, next.id, []);
  entry.lifecycleRoundsConsumed = 0;
  // Orientation counter: the new tournament starts with none of its rounds'
  // results published (the old cycle keeps its own record).
  entry.resultsRoundIdsByScope = { ...tournamentScope.readResultsByScope(entry), [next.id]: [] };

  // ---- what carries into the new tournament, and what does not ----------
  //
  // The rule this ticket states is about a PURCHASE: Plus was bought for one
  // tournament, so the next tournament is a new decision and a new payment.
  // That is the whole no-rollover guarantee, and PLUS is reset here for it.
  //
  // GRANDFATHERED and MANUAL_GRANT are not purchases, and resetting them
  // would be a silent downgrade nobody asked for. Both were reproduced doing
  // real damage before this branch existed: an operator's 40-seat courtesy
  // grant vanished on the next tournament and left a 15-person group stuck
  // under the 10-person FREE cap, unable to admit anyone — and every legacy
  // quiniela grandfathered by MON-001B would have lost its preserved status
  // the first time it played a second tournament. Neither is a renewal
  // decision; both are statuses somebody deliberately granted, and an
  // operator can still revoke either in one click, which is not true of a
  // downgrade that happens by itself.
  //
  // So: the plan carries, re-stamped for the cycle it now covers, and the
  // history records that it carried rather than silently looking like a
  // fresh grant.
  const previousPlan = entry.entitlement && !entry.entitlement.revoked ? entry.entitlement.plan : null;
  const carriesOver = previousPlan === "GRANDFATHERED" || previousPlan === "MANUAL_GRANT";
  let freshEntitlement;
  if (carriesOver) {
    freshEntitlement = { ...entry.entitlement, grantedAt: now, scopeId: next.id };
    freshEntitlement.reason = entry.entitlement.reason
      ? `${entry.entitlement.reason} (se conserva en el torneo nuevo)`
      : "Se conserva en el torneo nuevo: no es una compra por torneo.";
  } else {
    freshEntitlement = buildFreeEntitlement(commercialConfig, now);
    freshEntitlement.source = "new_tournament_cycle";
    freshEntitlement.reason = "Torneo nuevo: el plan anterior no se transfiere.";
    freshEntitlement.scopeId = next.id;
  }
  // The competition binding starts over either way, so the new cycle can
  // adopt whichever tournament it actually imports.
  freshEntitlement.competitionIdentity = null;
  entry.entitlement = freshEntitlement;
  entry.entitlementHistory = Array.isArray(entry.entitlementHistory) ? entry.entitlementHistory : [];
  entry.entitlementHistory.push({
    action: carriesOver ? "new_cycle_carried" : "new_cycle",
    at: now, grantId: null, grantedBy: "admin",
    reason: freshEntitlement.reason, purchase: false,
    entitlement: freshEntitlement,
  });
  return { next, previous, ended, carriesOver };
}

// ---------- starting the next tournament (MON-002C) ----------
//
// The one action that moves a quiniela from one tournament to the next, and
// the only thing in the product that creates a new commercial scope.
//
// It exists because no provider wired into this server can tell one edition
// from the next. TheSportsDB reports Liga MX Apertura 2026 and Clausura 2027
// under the same season string, and declares neither MULTI_INSTANCE_SEASONS
// nor FINISHED_SIGNAL — so the boundary between two tournaments is drawn by
// the person who knows it happened, not guessed from a calendar that came
// back short or a date that passed.
//
// What it does, and just as importantly what it does NOT do:
//
//   preserves   participants, their PINs and roles, every past round, every
//               result, the whole history, and the record of what was bought
//   creates     a new cycle with its own budget, starting on FREE
//   never       charges anything, transfers the previous Plus, deletes a
//               round, or touches the payment log
//
// Starting a new tournament is also the one piece of EVIDENCE we have that
// the previous one is over, so the cycle being left behind is marked ENDED
// with that as its stated reason — a fact somebody asserted, not an
// inference.
// Rate-limited like every other endpoint that opens a locked multi-row
// transaction. Each call also appends to scopeHistory, so an unthrottled loop
// would grow one JSONB row without bound — a slow way to hurt the whole
// platform from a single authenticated organizer account.
// P1 · torneo nuevo con el tablero vacío. «Empezar un torneo nuevo» ya no deja
// las jornadas del anterior a la vista: es la MISMA operación atómica que el
// cierre (finishTournament, más abajo), con dos diferencias que decide Product:
// el torneo queda archivado como INTERRUMPIDO (kind "interrupted") y nunca se
// declara campeón; su tabla se guarda como «tabla al interrumpir», no como
// final. Exige lo mismo que el cierre: intención (closeIntentId), ciclo
// esperado, y la tabla armada de una lectura completa con su huella (basis).
// Un navegador con la versión anterior (sólo expectedCycle) recibe 400 y no
// avanza nada: ya no existe un torneo nuevo que conserve el tablero viejo.
app.post("/api/quinielas/:slug/tournament/new-cycle", rateLimit("new-cycle"), (req, res) => finishTournament(req, res, "interrupted"));


// ---------- closing the tournament, atomically (MON-002C QA-2) ----------
//
// THE BUG THIS REPLACES
//
// Closing used to be two calls the BROWSER orchestrated: advance the cycle,
// then write the archived meta. Between them there is no transaction, so a
// failure on the second left the server on e2 with e1's rounds still on the
// board — and the honest-looking "no se pudo archivar, intenta de nuevo"
// had nothing idempotent to retry INTO. A second click after a refresh sent
// expectedCycle=2 and legitimately produced e2 -> e3. One human intention to
// close one tournament could burn two commercial cycles.
//
// No amount of copy fixes that, because the browser cannot be the authority
// on whether a close already happened.
//
// WHAT REPLACES IT
//
// One transaction, under the same lock order as every other multi-row write
// in this file (platform_index, then the quiniela's meta). The cycle advance,
// the archive, the cleared board and the reset `paid` flags all commit
// together or not at all. The failure mode the QA found does not become
// better-handled; it stops existing.
//
// Atomicity alone still leaves one gap: the COMMIT lands and the response is
// lost (timeout, closed laptop, dropped connection). The client cannot tell
// that from "nothing happened", and guessing wrong in either direction is
// bad — retry and you burn a second cycle, don't retry and the Admin thinks
// their tournament is still open.
//
// So a close carries an INTENT ID: an opaque token the screen generates once
// per human decision and keeps until it hears a definitive answer. The server
// records the id of the close it performed, durably, on the platform_index
// entry it already owns. A request whose intent id matches that record is the
// SAME intention arriving twice: it replays the recorded outcome and mutates
// nothing.
//
// The id is a correlation token, never an authority. It cannot pick a cycle,
// cannot skip the expectedCycle precondition for a NEW intention, and cannot
// resurrect an intention older than the last one recorded (that falls through
// to the staleness check and is refused). A browser that loses its token
// simply sees the refreshed state; deciding to close again from there is a
// new, explicit intention, and the ticket says that one may advance.
//
// Order of checks, and why:
//   404 not_found          — no such quiniela
//   403 forbidden          — authorisation FIRST; nothing about the body is
//                            revealed to someone who may not call this
//   400 invalid_*          — shape; a malformed body is not a precondition
//   402 entitlement_*      — the row is not in a state that can be closed
//   200 replayed           — same intention, already done: no mutations
//   409 stale_*            — a different, out-of-date intention
//   200 closed             — performed now
function isUsableIntentId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value);
}

// The final table is DISPLAY data. It is computed from picks the browser
// already has, and it lands in meta, which the owner can write anyway — so
// accepting it here grants nothing new. What it must never do is reach a
// commercial decision, and it does not: nothing below reads it except to
// store it. It is still bounded and shape-checked, because a malformed or
// enormous payload would corrupt the row for everyone reading it later.
// Sólo acota lo que llega en la petición antes de validarlo; lo que se
// archiva sale de la tabla oficial del servidor (archivedCloseSummary), con
// todos los participantes (P2-D).
const MAX_ARCHIVED_STANDINGS = 500;
function sanitizeStandingRow(row) {
  if (!row || typeof row !== "object") return null;
  const name = typeof row.name === "string" ? row.name.trim().slice(0, 80) : null;
  if (!name) return null;
  const pts = Number.isFinite(row.pts) ? row.pts : 0;
  return { name, pts };
}
function sanitizeCloseSummary(body) {
  if (body.standings != null && !Array.isArray(body.standings)) return null;
  const standings = Array.isArray(body.standings)
    ? body.standings.slice(0, MAX_ARCHIVED_STANDINGS).map(sanitizeStandingRow).filter(Boolean)
    : [];
  // The champion is not taken on trust either: it is the top of the table we
  // just sanitised, so it can never disagree with the standings stored next
  // to it. Un empate arriba son campeones compartidos (championsOf).
  return { standings, ...championsOf(standings) };
}

// #49 · Empate en el primer lugar: TODOS los que comparten los puntos más
// altos son campeones, sin desempate inventado (el orden de la lista de
// participantes no es un criterio). `champions` lleva a todos; `champion`
// sólo existe cuando hay uno solo, así ningún lector puede tomar al primero
// de un empate como «el» campeón. Los historiales anteriores (sólo
// `champion`) se quedan como estaban.
// Sin puntos positivos arriba (todos en cero, o menos por descuentos) nadie
// sumó: no hay campeón y `noPoints` lo dice; la tabla se guarda igual.
function championsOf(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return { champion: null, champions: [], noPoints: false };
  const top = list[0].pts;
  if (!(top > 0)) return { champion: null, champions: [], noPoints: true };
  const champions = list.filter((r) => r.pts === top).map((r) => ({ name: r.name, pts: r.pts }));
  return { champion: champions.length === 1 ? { ...champions[0] } : null, champions, noPoints: false };
}

// ---------- AUD-02 / AUD-05: lo que el Admin leyó, completo ----------
//
// EL FALLO: si la lectura de los pronósticos fallaba, la pantalla seguía con
// un «nadie pronosticó» ({}), y con eso armaba la tabla final (un campeón
// equivocado quedaba archivado) o un respaldo vacío que anunciaba éxito.
//
// La tabla final la sigue calculando la pantalla (es la misma cuenta que la
// Tabla, con sus desempates), pero ahora a partir de UNA lectura completa del
// servidor: la meta y los pronósticos de TODOS los participantes, leídos en la
// misma transacción, con una huella (`basis`) de exactamente esas filas. El
// cierre exige esa huella y la vuelve a calcular bajo lock: si falta, o si
// algo cambió desde la lectura (un pronóstico, un resultado, un pago), no se
// cierra. Y la tabla tiene que listar a cada participante una vez, en orden.
// La huella se calcula sobre las filas guardadas; nunca sale de aquí nada que
// el Admin no pudiera ver.
function closeBasisOf(meta, picksById) {
  const ids = (Array.isArray(meta && meta.participants) ? meta.participants : []).map((p) => p && p.id).filter((id) => id != null);
  const picks = {};
  ids.forEach((id) => { picks[id] = picksById[id] === undefined ? null : picksById[id]; });
  return crypto.createHash("sha256").update(canonical({ meta, picks })).digest("hex");
}
async function readPicksRows(slug, meta, client) {
  const ids = (Array.isArray(meta && meta.participants) ? meta.participants : []).map((p) => p && p.id).filter((id) => id != null);
  const keys = ids.map((id) => `quiniela:${slug}:picks:${id}`);
  const out = {};
  if (!keys.length) return out;
  const r = await client.query("SELECT key, value FROM kv WHERE key = ANY($1)", [keys]);
  const byKey = {};
  r.rows.forEach((row) => { byKey[row.key] = row.value; });
  ids.forEach((id) => { const k = `quiniela:${slug}:picks:${id}`; if (k in byKey) out[id] = byKey[k]; });
  return out;
}
// La tabla que se archiva: cada participante una vez, de mayor a menor.
function closeStandingsProblem(meta, standings) {
  if (!Array.isArray(standings)) return "close_standings_incomplete";
  const ids = (Array.isArray(meta && meta.participants) ? meta.participants : []).map((p) => p && p.id).filter((id) => id != null);
  const seen = new Set();
  for (const row of standings) {
    if (!row || typeof row !== "object" || typeof row.id !== "string" || !ids.includes(row.id) || seen.has(row.id)) return "close_standings_incomplete";
    if (!Number.isFinite(row.pts)) return "close_standings_incomplete";
    seen.add(row.id);
  }
  if (seen.size !== ids.length) return "close_standings_incomplete";
  for (let i = 1; i < standings.length; i++) if (standings[i].pts > standings[i - 1].pts) return "close_standings_unordered";
  return null;
}

// Los descuentos por no pagar que restaron en la tabla final del torneo que
// se cierra, por participante y jornada. La misma regla que la pantalla
// (penaltyPointsFor en public/index.html), sin decidir nada nuevo:
// - con la penalización apagada (o sin jornada de inicio) no resta nada;
// - lo registrado (penalizedRounds) manda, también 0 (resuelto exento) y
//   también si su jornada se borró de este torneo; lo de jornadas de torneos
//   ya archivados no cuenta;
// - sin registro, una jornada publicada, cerrada y desde la de inicio resta
//   pointsPerRound a quien no ha pagado (el cálculo en vivo).
function closePenaltiesOf(meta, nowMs) {
  const out = {};
  const penalty = meta && meta.paymentPenalty;
  if (!penalty || !penalty.enabled || !penalty.startsAtRound) return out;
  const perRound = penalty.pointsPerRound != null ? penalty.pointsPerRound : 1;
  const archivedBefore = new Set();
  (Array.isArray(meta.pastTournaments) ? meta.pastTournaments : []).forEach((t) => {
    (t && Array.isArray(t.rounds) ? t.rounds : []).forEach((r) => { if (r && r.id != null) archivedBefore.add(String(r.id)); });
  });
  const rounds = Array.isArray(meta.rounds) ? meta.rounds : [];
  (Array.isArray(meta.participants) ? meta.participants : []).forEach((p) => {
    if (!p || p.id == null) return;
    const ledger = p.penalizedRounds && typeof p.penalizedRounds === "object" ? p.penalizedRounds : {};
    const entry = {};
    Object.keys(ledger).forEach((rid) => { if (!archivedBefore.has(rid) && Number.isFinite(ledger[rid])) entry[rid] = ledger[rid]; });
    if (!p.paid) rounds.forEach((r) => {
      if (!r || r.published === false || !(r.number >= penalty.startsAtRound)) return;
      const t = new Date(r.deadline).getTime();
      if (!(nowMs > t) || String(r.id) in ledger) return;
      entry[r.id] = perRound;
    });
    if (Object.keys(entry).length) out[p.id] = entry;
  });
  return out;
}

// La tabla oficial del cierre la calcula el SERVIDOR (standings.js, la misma
// cuenta y el mismo orden que la Tabla: puntos de mayor a menor y, en empate,
// el orden de la lista de participantes) sobre la meta y los pronósticos
// leídos bajo lock, a UNA sola hora: la del cierre (refMs). Con esa misma
// hora se archivan los descuentos y se cierran las preguntas (P2-B).
// - La tabla de la pantalla debe tener los mismos puntos por participante.
//   Su orden entre empatados no decide nada: se archiva el orden oficial, así
//   que una petición que reordene empatados no cambia al campeón (P2-A).
// - Si no coincide ahora pero sí a la hora de la lectura de la pantalla
//   (standingsAt, acotada), algo venció en medio (una jornada que cierra, un
//   descuento por no pagar): 409 close_standings_changed; se vuelve a leer y
//   a cerrar. Si no coincide en ninguna: 409 close_standings_mismatch.
function closeStandingsCheck(meta, picksById, standings, standingsAt, refMs) {
  const sent = new Map((Array.isArray(standings) ? standings : []).map((r) => [r.id, r.pts]));
  const tableAt = (ms) => standingsModule.standingsList(meta, picksById || {}, ms, liguillaScoringModule);
  const samePoints = (table) => table.length === sent.size && table.every((r) => sent.has(r.id) && sent.get(r.id) === r.pts);
  const table = tableAt(refMs);
  if (samePoints(table)) return { table: table.map((r) => ({ id: r.id, pts: r.pts })) };
  const askedAt = typeof standingsAt === "string" ? Date.parse(standingsAt) : NaN;
  const readAtMs = Number.isFinite(askedAt) && askedAt <= refMs && askedAt >= refMs - 6 * 3600 * 1000 ? askedAt : null;
  if (readAtMs != null && readAtMs !== refMs && samePoints(tableAt(readAtMs))) return { error: "close_standings_changed" };
  return { error: "close_standings_mismatch" };
}

function archivedCloseSummary(meta, standings) {
  const names = new Map((Array.isArray(meta && meta.participants) ? meta.participants : [])
    .filter((p) => p && p.id != null).map((p) => [p.id, typeof p.name === "string" ? p.name.trim().slice(0, 80) : ""]));
  // P2-D: TODOS, sin recortar. La tabla oficial ya tiene exactamente una fila
  // por participante guardado (los pronósticos se borran al cerrar: quien
  // quedara fuera no tendría cómo recuperar su lugar). El tamaño lo acota la
  // lista de participantes, no un número fijo.
  const rows = standings.map((r) => ({ name: names.get(r.id) || "Sin nombre", pts: r.pts }));
  return { standings: rows, ...championsOf(rows) };
}

// Lectura completa para el Admin: meta (vista de admin) + pronósticos de todos
// (vista de admin: en jornadas abiertas sólo «ya pronosticó», nunca qué) + la
// huella de esa lectura. La usan el cierre del torneo y el respaldo.
app.post("/api/quinielas/:slug/admin-snapshot", async (req, res) => {
  const slug = req.params.slug;
  if (!QUINIELA_SLUG.test(slug)) return res.status(400).json({ error: "invalid_key" });
  const metaKey = `quiniela:${slug}:meta`;
  const client = await pool.connect();
  try {
    // Una sola foto: la meta y los pronósticos leídos en la misma instantánea.
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const r = await client.query("SELECT value FROM kv WHERE key = $1", [metaKey]);
    if (!r.rows.length) { await client.query("ROLLBACK"); return res.status(404).json({ error: "not_found" }); }
    const meta = r.rows[0].value;
    const identity = computeRequesterIdentity(req, slug, meta);
    if (!identity.isAdminOrOwner) {
      await client.query("ROLLBACK");
      if (sendIfCredentialThrottled(req, res)) return;
      return res.status(403).json({ error: "forbidden" });
    }
    const rows = await readPicksRows(slug, meta, client);
    await client.query("COMMIT");
    const picks = {};
    for (const p of (Array.isArray(meta.participants) ? meta.participants : [])) {
      if (!p || p.id == null) continue;
      const info = { kind: "picks", metaKey, participantId: p.id, slug };
      picks[p.id] = rows[p.id] === undefined ? {} : await filterPicksForRequest(req, info, rows[p.id], meta, identity);
    }
    const shownMeta = stripQuinielaSecrets(meta, true, null);
    // Igual que GET de la meta: el candado de liguilla del torneo en curso,
    // calculado, nunca guardado (la pantalla que adopta esta lectura lo usa).
    if (Array.isArray(shownMeta.liguillaLocks) && shownMeta.liguillaLocks.length) {
      const idx = await getRow("platform_index");
      const entry = idx && Array.isArray(idx.quinielas) ? idx.quinielas.find((q) => q.slug === slug) : null;
      const scopeId = entry && entry.tournamentScope ? entry.tournamentScope.id : null;
      shownMeta.liguillaLock = liguillaRules.lockFor(shownMeta.liguillaLocks, scopeId || liguillaRules.LEGACY_SCOPE);
    }
    return res.json({
      ok: true,
      readAt: new Date().toISOString(),
      basis: closeBasisOf(meta, rows),
      meta: shownMeta,
      picks,
      participantCount: Object.keys(picks).length,
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("admin snapshot failed", err);
    return res.status(500).json({ error: "server_error" });
  } finally {
    client.release();
  }
});

app.post("/api/quinielas/:slug/tournament/close", rateLimit("new-cycle"), (req, res) => finishTournament(req, res, "closed"));

// Cerrar ("closed") o interrumpir ("interrupted") el torneo en curso y empezar
// el siguiente, en UNA transacción: archivo, tablero vacío (jornadas,
// borradores y partidos pendientes), pronósticos individuales borrados,
// pagos/penalizaciones/preguntas reiniciados, reglas de liguilla archivadas,
// competencia a confirmar, y el ciclo avanzado. O todo, o nada.
//
// IRREVERSIBLE: borrar los pronósticos individuales (filas
// quiniela:<slug>:picks:*) no se deshace. Antes se valida y se archiva la
// tabla (final o «al interrumpir») calculada de esos mismos pronósticos; el
// historial sólo lee lo archivado. Un rollback de código NO los recupera.
async function finishTournament(req, res, kind) {
  const interrupted = kind === "interrupted";
  const slug = req.params.slug;
  // Defensa explícita: el borrado de pronósticos usa LIKE sobre este slug, así
  // que sólo pasan slugs con la forma de siempre (sin % ni _).
  if (!QUINIELA_SLUG.test(slug)) return res.status(400).json({ error: "invalid_key" });
  const metaKey = `quiniela:${slug}:meta`;
  const body = req.body || {};
  const expectedCycle = body.expectedCycle;
  const intentId = body.closeIntentId;
  const displayName = typeof body.name === "string" && body.name.trim() !== ""
    ? body.name.trim().slice(0, 120) : null;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const platformIdx = await getRowLocked("platform_index", client);
    const metaBefore = await getRowLocked(metaKey, client);
    if (!metaBefore) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "not_found" });
    }
    // Terminar el torneo borra los pronósticos de todos (irreversible). Sólo
    // la contraseña de administrador (la del dueño) lo hace: un PIN o una
    // sesión de admin (co-admin) no basta, igual que no basta para cambiar
    // cuota, puntos o nombre (RULE_SETTINGS_FIELDS). Se comprueba UNA vez,
    // para no contar dos intentos fallidos (Technical QA P1).
    // #49: una quiniela antigua SIN esa contraseña no tiene un dueño que se
    // pueda verificar; antes cualquier admin con su PIN la cerraba. Ahora no
    // se cierra ni se reinicia hasta que exista (Ajustes → Acceso), y se dice
    // cómo resolverlo, sólo a un admin; a cualquier otro, lo de siempre.
    const storedOwnerPassword = !!(metaBefore.settings && metaBefore.settings.ownerPassword);
    if (!storedOwnerPassword) {
      const { isAdminOrOwner } = computeRequesterIdentity(req, slug, metaBefore);
      await client.query("ROLLBACK");
      if (!isAdminOrOwner) {
        if (sendIfCredentialThrottled(req, res)) return;
        return res.status(403).json({ error: "forbidden" });
      }
      return res.status(403).json({ error: "tournament_owner_password_missing" });
    }
    if (!headerIsOwnerPassword(req, slug, metaBefore)) {
      await client.query("ROLLBACK");
      if (sendIfCredentialThrottled(req, res)) return;
      return res.status(403).json({ error: "tournament_owner_password_required" });
    }
    if (!isUsableIntentId(intentId)) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "invalid_close_intent" });
    }
    if (!Number.isSafeInteger(expectedCycle) || expectedCycle < 1) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "invalid_expected_cycle" });
    }
    let summary = sanitizeCloseSummary(body);
    if (!summary) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "invalid_close_summary" });
    }
    const entry = platformIdx && Array.isArray(platformIdx.quinielas)
      ? platformIdx.quinielas.find((q) => q.slug === slug)
      : null;
    if (!entry || !entry.entitlement || !entry.tournamentScope) {
      console.error("close blocked: incomplete platform_index entry", { slug });
      await client.query("ROLLBACK");
      return res.status(402).json({ error: "entitlement_unavailable" });
    }

    // Same intention, arriving again. Whatever happened to the first response,
    // this one gets the recorded outcome and changes nothing — which is what
    // makes "we don't know if it went through" a safe thing for a screen to
    // recover from.
    const recorded = entry.lastClose;
    if (recorded && recorded.intentId === intentId) {
      await client.query("ROLLBACK");
      return res.json({
        ok: true, replayed: true, kind: recorded.kind || "closed",
        closedAt: recorded.at,
        tournament: { cycle: entry.tournamentScope.editionSeq, name: entry.tournamentScope.displayName, state: tournamentScope.readLifecycle(entry.tournamentScope) },
        previousCycles: Array.isArray(entry.scopeHistory) ? entry.scopeHistory.length : 0,
        archivedRounds: recorded.archivedRounds,
        champion: recorded.champion || null,
        // Un cierre registrado antes de los campeones compartidos sólo tiene
        // `champion`: se responde con él, tal como quedó.
        champions: Array.isArray(recorded.champions) ? recorded.champions : (recorded.champion ? [recorded.champion] : []),
        noPoints: !!recorded.noPoints,
      });
    }

    const storedCycle = entry.tournamentScope.editionSeq;
    if (expectedCycle !== storedCycle) {
      await client.query("ROLLBACK");
      console.log("close refused: stale cycle", { slug, expectedCycle, storedCycle });
      return res.status(409).json({ error: "stale_tournament_cycle", currentCycle: storedCycle });
    }

    // AUD-02: la tabla final tiene que salir de una lectura completa y vigente
    // (admin-snapshot). Sin huella no se cierra; con una que ya no coincide
    // con lo guardado (algo cambió desde que se leyó), tampoco. El lock de la
    // meta, tomado arriba, detiene los guardados de pronósticos mientras tanto.
    if (typeof body.basis !== "string" || !/^[a-f0-9]{64}$/.test(body.basis)) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "close_basis_required" });
    }
    const picksRowsNow = await readPicksRows(slug, metaBefore, client);
    const basisNow = closeBasisOf(metaBefore, picksRowsNow);
    if (basisNow !== body.basis) {
      await client.query("ROLLBACK");
      console.log("close refused: stale basis", { slug });
      return res.status(409).json({ error: "close_basis_stale" });
    }
    const standingsProblem = closeStandingsProblem(metaBefore, body.standings);
    if (standingsProblem) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: standingsProblem });
    }
    // Technical QA P2 (P1 · torneo nuevo). Los pronósticos se borran abajo, así
    // que la tabla que se archiva NO se toma a la palabra: el servidor la
    // recalcula con la MISMA fórmula que el navegador (standings.js), sobre la
    // meta y los pronósticos leídos bajo lock, a la hora del cierre, y sólo
    // sigue si los puntos de cada participante coinciden (closeStandingsCheck).
    // Una jornada con resultados publicados y su cierre todavía en el futuro
    // (datos antiguos, o la API): sus pronósticos siguen ocultos en la lectura
    // de la pantalla, así que su tabla nunca coincidiría con la del servidor.
    // Se dice CUÁL y cómo salir, en vez de un desacuerdo sin salida
    // (Technical QA P2 de 587d1d8). No se revelan pronósticos abiertos.
    // Un cierre FORMAL declara campeón: sin ningún resultado de partidos
    // publicado no hay de dónde (Product). La salida es «sin cierre formal».
    if (!interrupted && !(Array.isArray(metaBefore.rounds) ? metaBefore.rounds : [])
      .some((r) => r && r.published !== false && r.resultsPublished)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "close_requires_results" });
    }
    // P2-B: UNA hora para todo el cierre (tabla, descuentos, preguntas,
    // archivo), tomada ya bajo lock.
    const refMs = Date.now();
    const openWithResults = (Array.isArray(metaBefore.rounds) ? metaBefore.rounds : []).find((r) => {
      if (!r || !r.resultsPublished || r.published === false) return false;
      const t = new Date(r.deadline).getTime();
      return Number.isFinite(t) && t > refMs;
    });
    if (openWithResults) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "close_round_results_open", roundNumber: openWithResults.number });
    }
    const checked = closeStandingsCheck(metaBefore, picksRowsNow, body.standings, body.standingsAt, refMs);
    if (checked.error) {
      await client.query("ROLLBACK");
      console.log("close refused: standings", { slug, kind, error: checked.error });
      return res.status(409).json({ error: checked.error });
    }
    // Lo que se archiva sale de la tabla OFICIAL del servidor (su orden, con
    // el orden de siempre para mostrar empates; P2-A) con los NOMBRES
    // guardados, leídos bajo lock: una fila nunca se cae por un nombre raro.
    // Campeones: todos los que empatan arriba (#49, championsOf); ese orden
    // nunca elige a uno. Interrumpido: la misma tabla, pero NUNCA hay
    // campeón (Product).
    summary = archivedCloseSummary(metaBefore, checked.table);
    if (interrupted) summary = { standings: summary.standings, champion: null, champions: [], noPoints: false };

    const now = new Date(refMs).toISOString();
    const commercialConfig = (await getRow("commercial_config", client)) || DEFAULT_COMMERCIAL_CONFIG;

    // The meta is rebuilt from the row read UNDER LOCK, never from anything
    // the request supplied: which rounds get archived is a fact about what is
    // stored, not a claim a client gets to make.
    const meta = JSON.parse(JSON.stringify(metaBefore));
    // UX-ADM-005: published:false is a prepared calendar entry the group never
    // actually played, so it is not history. published===undefined (legacy) is
    // still treated as published, the same rule as everywhere else in QRACKS.
    const archived = (Array.isArray(meta.rounds) ? meta.rounds : []).filter((r) => r && r.published !== false);
    // MS2 · D4. Las preguntas que siguen abiertas se cierran ahora y todas (de
    // torneo y de jornada) se archivan con sus respuestas y aciertos; el torneo
    // nuevo empieza sin ellas, así que lo que sumaban no pasa a él (betCloses.js).
    const archivedBets = archiveBetsForClose(meta, now, Date.parse(now));
    // AUD-03: los descuentos por no pagar de ESTE torneo (el registro
    // penalizedRounds de cada quien) se archivan con él y el torneo nuevo
    // empieza sin ellos. Antes quedaban en el participante y, como sus
    // jornadas ya no estaban en el tablero, se seguían restando en el torneo
    // nuevo.
    // FIA-GPT-03: se archivan los descuentos que restaron en ESA tabla, con la
    // misma regla que la pantalla (penaltyPointsFor), también los que se
    // calculaban en vivo sin registro previo; una sola vez cada uno.
    // P2-B: a la MISMA hora con la que el servidor validó la tabla (refMs):
    // nunca se valida con una hora y se archiva con otra. Si algo venció
    // entre la lectura de la pantalla y ahora y cambió los puntos, el cierre
    // ya se rechazó arriba (close_standings_changed).
    const archivedPenalties = closePenaltiesOf(meta, refMs);
    if (Array.isArray(meta.participants)) meta.participants.forEach((p) => {
      if (p && "penalizedRounds" in p) p.penalizedRounds = {};
    });
    // Las reglas de liguilla de este torneo quedan con su archivo; el torneo
    // nuevo empieza sin configurar (los candados ya son por ciclo).
    const liguillaRulesArchived = meta.settings && meta.settings.liguilla != null
      ? JSON.parse(JSON.stringify(meta.settings.liguilla)) : null;
    // La regla de descuentos por no pagar es de ESTE torneo (Product): queda
    // en su archivo y el torneo nuevo empieza sin ella (desactivada, sin
    // puntos); el organizador la vuelve a configurar si la quiere.
    const paymentPenaltyArchived = meta.paymentPenalty != null
      ? JSON.parse(JSON.stringify(meta.paymentPenalty)) : null;
    meta.pastTournaments = Array.isArray(meta.pastTournaments) ? meta.pastTournaments : [];
    // Interrumpido sin nada que guardar (ninguna jornada publicada, pregunta
    // ni descuento): no se crea una entrada vacía en el historial.
    const hasActivity = archived.length > 0 || (archivedBets.customBets || []).length > 0
      || Object.keys(archivedPenalties).length > 0 || !!archivedBets.legacyScorer;
    const archivedCommon = {
      rounds: archived,
      customBets: archivedBets.customBets,
      betAnswers: archivedBets.betAnswers,
      ...(Object.keys(archivedPenalties).length ? { penalties: archivedPenalties } : {}),
      ...(archivedBets.legacyScorer ? { legacyScorerBet: archivedBets.legacyScorer } : {}),
      ...(liguillaRulesArchived ? { liguillaRules: liguillaRulesArchived } : {}),
      ...(paymentPenaltyArchived ? { paymentPenaltyRules: paymentPenaltyArchived } : {}),
      // Which cycle this archive belongs to, and which intention produced it.
      // Both are written by the server; they make a duplicated archive
      // detectable after the fact instead of being an indistinguishable
      // repeat of the same table.
      cycle: storedCycle,
      closeIntentId: intentId,
    };
    const archiveEntry = interrupted
      // NUNCA tabla final ni campeón: es la tabla al momento de interrumpir.
      ? (hasActivity ? { closedAt: now, kind: "interrupted", interruptedAt: now, champion: null, standings: null, interruptedStandings: summary.standings, ...archivedCommon } : null)
      : { closedAt: now, kind: "closed", champion: summary.champion, champions: summary.champions, ...(summary.noPoints ? { noPoints: true } : {}), standings: summary.standings, ...archivedCommon };
    if (archiveEntry) meta.pastTournaments.push(archiveEntry);
    meta.rounds = [];
    // DATA-004C — hallazgo del QA adversarial de este mismo ticket. Los fixtures
    // en staging pertenecen al torneo que se está cerrando. Dejarlos vivos los
    // habría dejado disponibles para convertirse en jornada DENTRO del ciclo
    // siguiente, y cargados a SU presupuesto: exactamente la fuga que MON-002C
    // cerró para el tablero, reabierta por un campo nuevo. Se limpian con él.
    // No se archivan porque no llevan nada propio de QRACKS —ni picks ni
    // resultados—: un resync los vuelve a traer si siguen siendo relevantes.
    meta.stagedFixtures = [];
    if (Array.isArray(meta.participants)) meta.participants.forEach((p) => { if (p) p.paid = false; });
    meta.settings = meta.settings && typeof meta.settings === "object" ? meta.settings : {};
    // Liguilla del torneo nuevo: sin configurar (lo anterior quedó archivado).
    delete meta.settings.liguilla;
    // Descuentos por no pagar: el estado de una quiniela nueva (sin regla).
    delete meta.paymentPenalty;
    // Competencia del torneo nuevo: la anterior queda como SUGERENCIA y el
    // organizador la confirma o elige otra (Product). Mientras tanto la
    // quiniela no tiene competencia: nada se importa ni se habilita por ella.
    const prevLeague = meta.settings.sportsdbLeagueId;
    const prevSeason = meta.settings.sportsdbSeason;
    if (prevLeague != null && prevLeague !== "") {
      meta.settings.previousCompetition = { sportsdbLeagueId: prevLeague, ...(prevSeason ? { sportsdbSeason: prevSeason } : {}) };
    } else {
      delete meta.settings.previousCompetition;
    }
    delete meta.settings.sportsdbLeagueId;
    delete meta.settings.sportsdbSeason;
    // Marca el corte. Cualquier documento leído antes de este punto queda
    // identificable como una vista pre-cierre del tablero.
    meta.tournamentEpoch = readTournamentEpoch(metaBefore) + 1;

    const moved = advanceTournamentCycle(entry, { meta, displayName, now, commercialConfig });
    if (!moved) {
      await client.query("ROLLBACK");
      return res.status(500).json({ error: "server_error" });
    }
    entry.lastClose = {
      intentId, at: now, kind,
      fromCycle: storedCycle, toCycle: moved.next.editionSeq,
      archivedRounds: archived.length,
      champion: summary.champion,
      champions: summary.champions,
      noPoints: !!summary.noPoints,
    };

    // Both rows, one COMMIT. This is the whole fix: there is no window in
    // which the cycle has moved and the board has not.
    await putRow("platform_index", stampVersion(platformIdx, readStoredVersion(platformIdx)), client);
    await putRow(metaKey, stampMetaWrite(meta, metaBefore), client);
    // Los pronósticos individuales del torneo que termina: ya están reflejados
    // en la tabla archivada (validada contra su huella arriba). Se borran en
    // esta MISMA transacción: si algo falla, no se borra nada. IRREVERSIBLE.
    const picksDeleted = await client.query("DELETE FROM kv WHERE key LIKE $1", [`quiniela:${slug}:picks:%`]);
    await client.query("COMMIT");
    console.log("tournament_finished", { slug, kind, fromCycle: storedCycle, toCycle: moved.next.editionSeq, archivedRounds: archived.length, archived: !!archiveEntry, picksDeleted: picksDeleted.rowCount });
    res.json({
      ok: true, replayed: false, kind, archived: !!archiveEntry,
      closedAt: now,
      tournament: { cycle: moved.next.editionSeq, name: moved.next.displayName, state: moved.next.lifecycle },
      previousCycles: entry.scopeHistory.length,
      archivedRounds: archived.length,
      champion: summary.champion,
      champions: summary.champions,
      noPoints: !!summary.noPoints,
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("finish tournament failed", { kind, message: err && err.message });
    res.status(500).json({ error: "server_error" });
  } finally {
    client.release();
  }
}

// Slug rules shared by creation: lowercase letters/numbers/hyphens only, no
// leading/trailing hyphens, reasonable length. Anything else gets normalized
// the same way the frontend already does, so what the user typed and what
// gets stored always match.
function normalizeSlug(raw) {
  return String(raw || "")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

// Creating a brand-new quiniela is one atomic operation: validate everything,
// make sure the slug is free in BOTH the meta table and the platform index,
// write the hashed-password meta with its first (admin) participant, and add
// the platform_index entry — all inside one transaction. If anything fails,
// nothing is left behind: no orphaned meta with no index entry, no orphaned
// index entry with no meta.
// AUD-06c: un slug que todavía tiene filas de pronósticos (huérfanas de una
// quiniela borrada antes del arreglo de AUD-06b) no se puede volver a usar: la
// quiniela nueva las daría por suyas y las mostraría en jornadas «cerradas».
// Se pregunta con platform_index ya bloqueado, como todo alta o movimiento de
// slug, así que ninguna otra alta o borrado del mismo slug corre a la vez; y
// sin meta nadie puede escribir pronósticos nuevos en ese slug (AUD-06). Sólo
// mira si existe alguna: no lee su contenido y no borra nada.
async function slugHasLeftoverPicks(slug, client) {
  const r = await client.query("SELECT 1 FROM kv WHERE key LIKE $1 LIMIT 1", [`quiniela:${slug}:picks:%`]);
  return r.rows.length > 0;
}

app.post("/api/create-quiniela", async (req, res) => {
  const { slug, groupName, creatorName, contact, password, sportsdbLeagueId } = req.body || {};
  const cleanSlug = normalizeSlug(slug) || "quiniela";
  const cleanGroupName = String(groupName || "").trim();
  const cleanCreatorName = String(creatorName || "").trim();
  const cleanContact = String(contact || "").trim();
  const cleanPassword = String(password || "").trim();
  // Optional — a bare numeric id matching TheSportsDB's own id shape. Anything
  // else is ignored rather than rejected, since this only ever drives a
  // convenience autocomplete list, never anything security- or data-critical.
  const cleanLeagueId = /^[0-9]{3,8}$/.test(String(sportsdbLeagueId || "").trim())
    ? String(sportsdbLeagueId).trim() : null;
  // The organizer's contact is optional: no feature uses it (it is only
  // listed in the platform panel). /crear no longer asks for it; an older
  // cached client that still sends it keeps it stored, and existing values
  // are never touched.
  // Onboarding B: so is the admin password. The creator sets it when
  // publishing the first round (/api/set-admin-password); an older cached
  // client that still sends one here keeps it, exactly as before.
  if (!cleanGroupName || !cleanCreatorName) {
    return res.status(400).json({ error: "invalid_params" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const existingMeta = await getRow(`quiniela:${cleanSlug}:meta`, client);
    const idx = (await getRowLocked("platform_index", client)) || { quinielas: [] };
    if (!Array.isArray(idx.quinielas)) idx.quinielas = [];
    // AUD-06c: un slug con pronósticos huérfanos tampoco está libre. Mismo
    // rechazo que un slug ocupado, sin decir por qué: no revela datos viejos.
    const slugTaken = !!existingMeta || idx.quinielas.some((q) => q.slug === cleanSlug)
      || await slugHasLeftoverPicks(cleanSlug, client);
    if (slugTaken) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "slug_taken" });
    }

    const creatorId = "p_" + crypto.randomBytes(9).toString("hex");
    const meta = {
      groupName: cleanGroupName,
      // Onboarding B: who created it, written here once and never by a
      // request (mergeProtectedMetaFields).
      creatorId,
      participants: [{ id: creatorId, name: cleanCreatorName, isAdmin: true, paid: false, pin: null }],
      rounds: [],
      // HOTFIX-001: the board's revision exists from the first byte, so the
      // very first Admin save is judged by the same rule as every later one
      // rather than being waved through as a legacy document.
      roundsRevision: 0,
      settings: {
        ...(cleanPassword ? { ownerPassword: hashPassword(cleanPassword) } : {}),
        entryFee: 0,
        sportsdbSeason: currentDefaultSeason(),
        pointsPerCorrectPick: 1,
        ...(cleanLeagueId ? { sportsdbLeagueId: cleanLeagueId } : {})
      }
    };
    // A plain INSERT (not upsert) so the database itself is the final word on
    // uniqueness: if another request created this exact slug a moment ago, this
    // throws instead of silently overwriting it.
    try {
      await client.query(
        `INSERT INTO kv (key, value, updated_at) VALUES ($1, $2, now())`,
        [`quiniela:${cleanSlug}:meta`, JSON.stringify(meta)]
      );
    } catch (insertErr) {
      if (insertErr.code === "23505") {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "slug_taken" });
      }
      throw insertErr;
    }

    // Note: manual grants/overrides are intentionally never settable here —
    // only the platform dashboard (with the platform password) can grant
    // those (see the entitlement model in planLimits.js). MON-001B: every
    // new quiniela starts on an explicit FREE entitlement — no trial, no
    // time component, and (per MON-001C) FREE never snapshots its limits;
    // it always tracks whatever commercial_config says FREE means at
    // enforcement time. MON-001C fix: if a league was already selected at
    // creation, competitionIdentity is computed and stored on the
    // entitlement right here — a quiniela created WITH a league must never
    // silently start out as competitionIdentity:null (which would make it
    // behave as manual 7/18 lifecycle by mistake, exactly the bug this
    // ticket flagged).
    const commercialConfig = (await getRow("commercial_config", client)) || DEFAULT_COMMERCIAL_CONFIG;
    const entitlement = buildFreeEntitlement(commercialConfig);
    if (cleanLeagueId) {
      entitlement.competitionIdentity = computeCompetitionIdentity(cleanLeagueId, meta.settings.sportsdbSeason);
    }
    // MON-002C: every quiniela starts on cycle 1 of a tournament scope, with
    // or without a league. The scope is what a purchase attaches to, so it has
    // to exist from the first moment — a quiniela with no scope would have
    // nothing to bound a Plus purchase to.
    const scope = tournamentScope.buildInitialScope({
      sportKey: "football",
      provider: cleanLeagueId ? "thesportsdb" : null,
      competitionId: cleanLeagueId,
      displayName: null,
      providerSeasonId: meta.settings.sportsdbSeason || null,
      startedAt: new Date().toISOString(),
    });
    entitlement.scopeId = scope.id;
    idx.quinielas.push({
      slug: cleanSlug, name: cleanGroupName, creatorName: cleanCreatorName,
      contact: cleanContact, createdAt: new Date().toISOString(),
      participantCount: 1, roundCount: 0,
      entitlement,
      entitlementHistory: [{ action: "grant", entitlement, at: entitlement.grantedAt }],
      tournamentScope: scope,
      scopeHistory: [],
      lifecycleRoundsConsumed: 0,
      lifecycleConsumedRoundIds: [],
      consumedRoundIdsByScope: { [scope.id]: [] },
    });
    await putRow("platform_index", idx, client);

    await client.query("COMMIT");
    // Only this browser may choose the creator's first PIN (see
    // adminPinClaim.js); without it the admin seat would be open to whoever
    // opened the link first if the creator left before the PIN step.
    issueAdminSetupClaim(res, cleanSlug, creatorId);
    // An older client's creator just chose the admin password on this device.
    if (meta.settings.ownerPassword) trustDevice(req, res, cleanSlug, OWNER_TARGET, meta.settings.ownerPassword);
    res.json({ ok: true, slug: cleanSlug });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("create-quiniela failed", err);
    res.status(500).json({ error: "server_error" });
  } finally {
    client.release();
  }
});

// Moving a quiniela from the shared root link to its own /q/:slug — also one
// transaction, also never sends the password hash or anyone's PIN to the
// browser.
app.post("/api/migrate-quiniela", async (req, res) => {
  const { toSlug } = req.body || {};
  const fromKey = "quiniela_meta_v1";
  const cleanSlug = normalizeSlug(toSlug);
  if (!cleanSlug) return res.status(400).json({ error: "invalid_slug" });
  const providedOwnerAuth = req.get("x-qracks-auth") || "";

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const meta = await getRow(fromKey, client);
    if (!meta) { await client.query("ROLLBACK"); return res.status(404).json({ error: "not_found" }); }
    if (!(meta.settings && !boundParticipantId(req)
      && checkCredential(req, null, OWNER_TARGET, providedOwnerAuth, meta.settings.ownerPassword))) {
      await client.query("ROLLBACK");
      if (sendIfCredentialThrottled(req, res)) return;
      return res.status(403).json({ error: "unauthorized" });
    }

    const targetKey = `quiniela:${cleanSlug}:meta`;
    const existing = await getRow(targetKey, client);
    const idx = (await getRowLocked("platform_index", client)) || { quinielas: [] };
    if (!Array.isArray(idx.quinielas)) idx.quinielas = [];
    if (existing || idx.quinielas.some((q) => q.slug === cleanSlug)
      || await slugHasLeftoverPicks(cleanSlug, client)) {   // AUD-06c
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "slug_taken" });
    }

    // HOTFIX-001: compared against ITSELF on purpose — migrating copies the
    // board unchanged to a new key, so the revision must be carried over, not
    // advanced (a legacy row with none starts at 0). Participant revisions are
    // deliberately left exactly as this path already handled them; nothing
    // about them changes here.
    await putRow(targetKey, stampRoundsRevision(meta, meta), client);

    for (const p of (meta.participants || [])) {
      const oldPicksKey = `quiniela_picks_${p.id}_v1`;
      const picks = await getRow(oldPicksKey, client);
      if (picks) await putRow(`quiniela:${cleanSlug}:picks:${p.id}`, picks, client);
    }

    const creator = (meta.participants || []).find((p) => p.isAdmin) || (meta.participants || [])[0] || {};
    // MON-002B: this used to push an entry with no entitlement and no
    // lifecycle counters at all, which broke in both directions. Until the
    // next restart every write to the migrated quiniela failed closed with
    // entitlement_unavailable; at that restart the grandfathering migration
    // stamped it GRANDFATHERED, which is a 100,000/100,000 ceiling — so a
    // move to a personal link quietly turned into unlimited-forever.
    //
    // It is grandfathered explicitly instead: this quiniela really does
    // predate commercial enforcement (it is the legacy single-tenant row,
    // which never had a plan), so it keeps exactly the experience it already
    // had — but as a recorded, auditable decision made here, not as an
    // accident of a missing field. The old exempt:true flag is preserved as
    // the stated reason rather than as a separate silent bypass.
    const migratedEntitlement = buildGrandfatheredEntitlement(new Date().toISOString(), {
      source: "migrate_quiniela",
      reason: "Movida desde el link raíz — ya existía antes del cobro por plan.",
    });
    const migratedScope = tournamentScope.buildInitialScope({
      sportKey: "football",
      provider: (meta.settings && meta.settings.sportsdbLeagueId) ? "thesportsdb" : null,
      competitionId: meta.settings && meta.settings.sportsdbLeagueId,
      providerSeasonId: (meta.settings && meta.settings.sportsdbSeason) || null,
      startedAt: new Date().toISOString(),
    });
    migratedEntitlement.scopeId = migratedScope.id;
    idx.quinielas.push({
      slug: cleanSlug, name: meta.groupName, creatorName: creator.name || "",
      createdAt: new Date().toISOString(),
      participantCount: (meta.participants || []).length, roundCount: (meta.rounds || []).length,
      entitlement: migratedEntitlement,
      entitlementHistory: [{ action: "grant", entitlement: migratedEntitlement, at: migratedEntitlement.grantedAt }],
      tournamentScope: migratedScope,
      scopeHistory: [],
      lifecycleRoundsConsumed: 0,
      lifecycleConsumedRoundIds: [],
      consumedRoundIdsByScope: { [migratedScope.id]: [] },
    });
    await putRow("platform_index", idx, client);

    await putRow(fromKey, { migratedTo: cleanSlug }, client);

    await client.query("COMMIT");
    res.json({ ok: true, slug: cleanSlug });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("migrate-quiniela failed", err);
    res.status(500).json({ error: "server_error" });
  } finally {
    client.release();
  }
});

// Deleting a quiniela — its meta, every participant's picks, and its
// platform_index entry — is one transaction: validate the platform password
// first, then either all of it goes away or (on any failure) none of it does.
app.post("/api/delete-quiniela", async (req, res) => {
  const { slug } = req.body || {};
  const cleanSlug = normalizeSlug(slug);
  if (!cleanSlug) return res.status(400).json({ error: "invalid_slug" });
  const providedPlatformAuth = req.get("x-qracks-platform-auth") || "";
  const platformHash = await getPlatformHash();
  if (!checkPlatformCredential(req, providedPlatformAuth, platformHash)) {
    if (sendIfCredentialThrottled(req, res)) return;
    return res.status(403).json({ error: "unauthorized" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const metaKey = `quiniela:${cleanSlug}:meta`;

    // AUD-06b: los bloqueos primero, en el orden de todo el archivo
    // (platform_index -> meta). Un guardado de pronósticos bloquea la meta
    // antes de escribir, así que con la meta bloqueada aquí ninguno puede
    // colarse entre el borrado de pronósticos y el de la meta: el que llegó
    // antes ya escribió (y su fila entra en el DELETE de abajo) y el que llega
    // después encuentra la meta borrada y no escribe (404).
    const idx = await getRowLocked("platform_index", client);
    await getRowLocked(metaKey, client);

    // Prefix delete — catches picks belonging to participants who may have
    // since been removed from metadata, not just the ones currently listed.
    await client.query("DELETE FROM kv WHERE key LIKE $1", [`quiniela:${cleanSlug}:picks:%`]);
    await client.query("DELETE FROM kv WHERE key = $1", [metaKey]);

    if (idx && Array.isArray(idx.quinielas)) {
      idx.quinielas = idx.quinielas.filter((q) => q.slug !== cleanSlug);
      await putRow("platform_index", idx, client);
    }

    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("delete-quiniela failed", err);
    res.status(500).json({ error: "server_error" });
  } finally {
    client.release();
  }
});

// ---------- platform admin operations that span more than one row ----------
//
// MON-001F.2. These exist because the dashboard used to perform multi-row
// admin actions as a SEQUENCE of independent whole-document writes, which
// meant a conflict partway through left the rows disagreeing with each other:
//
//   marking as paid   ->  platform_index.paid=true committed, then the
//                         payment-log append 409s and is silently dropped:
//                         a quiniela billed with no record of the payment
//   editing a quiniela ->  meta (name + owner password) committed, then the
//                         platform_index write 409s: name diverges between
//                         meta and index, and the jornada limit is lost
//
// Both are now single transactions driven by the admin's INTENT (the fields
// actually being changed) rather than by a whole document the browser has
// been holding since the page loaded. There is no stale snapshot to reject,
// so these cannot 409 at all — they read the current rows under lock and
// apply the change to them.
//
// LOCK ORDER, followed by every multi-row transaction in this file:
//   platform_index  ->  quiniela meta  ->  platform_payment_log
// Taking them in one consistent order is what keeps these from deadlocking
// against create-quiniela, the quiniela-meta branch of /api/kv and sync.

// The payment record's id comes from the client so that a retry after a lost
// response is recognisable as the SAME payment rather than a second one.
// An operator-supplied id used to make a grant retry-safe. Same shape rule
// the payment log already used, so ids stay greppable across both.
function isUsableGrantId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value);
}

// ---------- granting a plan (MON-002B) ----------
//
// The operation MON-001 was missing entirely. Before this, PLUS existed only
// as a builder function and a unit test: nothing in the running server ever
// created one, so a quiniela could be FREE or GRANDFATHERED and nothing else,
// and an organizer who hit a limit had no reachable path forward. The
// dashboard's "Pagado" and "Exenta" toggles wrote fields that no enforcement
// code read — they looked like an unlock and were not one.
//
// This replaces POST /api/platform/quinielas/:slug/paid. Recording money and
// granting the plan were two separate acts there, and only one of them did
// anything; they are one act now, in one transaction, so a quiniela can never
// again be billed without being upgraded or upgraded without being recorded.
//
// LOCK ORDER: platform_index -> platform_payment_log. The same order every
// other multi-row transaction in this file uses.
app.post("/api/platform/quinielas/:slug/entitlement", async (req, res) => {
  const providedPlatformAuth = req.get("x-qracks-platform-auth") || "";
  const platformHash = await getPlatformHash();
  if (!checkPlatformCredential(req, providedPlatformAuth, platformHash)) {
    if (sendIfCredentialThrottled(req, res)) return;
    return res.status(403).json({ error: "unauthorized" });
  }
  const body = req.body || {};
  const plan = body.plan;
  const grantId = body.grantId;
  if (!isUsableGrantId(grantId)) return res.status(400).json({ error: "invalid_grant_id" });
  if (plan !== "PLUS" && plan !== "MANUAL_GRANT" && plan !== "FREE") {
    return res.status(400).json({ error: "invalid_plan" });
  }
  // A manual override is the ONE grant allowed to name its own numbers, so
  // it is the one whose numbers get validated. PLUS never reads these.
  if (plan === "MANUAL_GRANT" && !isValidManualGrantLimits(body.participantLimit, body.manualRoundLimit)) {
    return res.status(400).json({ error: "invalid_limits" });
  }
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 300) : null;
  if (plan === "MANUAL_GRANT" && !reason) return res.status(400).json({ error: "reason_required" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const idx = await getRowLocked("platform_index", client);
    const entry = idx && Array.isArray(idx.quinielas)
      ? idx.quinielas.find((q) => q.slug === req.params.slug)
      : null;
    if (!entry) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "not_found" });
    }

    // Read INSIDE the transaction, and used as the sole source for a PLUS
    // grant's limits and price. Nothing about a purchase comes from the
    // request body — that is what stops a crafted call from minting a
    // 500-participant "PLUS" for zero pesos.
    const commercialConfig = (await getRow("commercial_config", client)) || DEFAULT_COMMERCIAL_CONFIG;
    const now = new Date().toISOString();
    let entitlement;
    if (plan === "PLUS") {
      entitlement = buildPlusEntitlement(commercialConfig, now, {
        source: "platform_grant", grantedBy: "platform", reason,
      });
    } else if (plan === "MANUAL_GRANT") {
      entitlement = buildManualGrantEntitlement(now, {
        grantedBy: "platform", reason,
        participantLimit: body.participantLimit, manualRoundLimit: body.manualRoundLimit,
      });
    } else {
      // Undoing a grant. FREE never snapshots numbers — it tracks whatever
      // commercial_config says FREE means at enforcement time (MON-001C).
      entitlement = buildFreeEntitlement(commercialConfig, now);
      entitlement.source = "platform_revoke";
      entitlement.grantedBy = "platform";
      entitlement.reason = reason;
    }

    // Only locked when there is money to record, and only for PLUS.
    const paymentLog = plan === "PLUS"
      ? ((await getRowLocked("platform_payment_log", client)) || { payments: [] })
      : null;

    const result = applyEntitlementGrant({
      index: idx, paymentLog, entitlement, slug: req.params.slug,
      grantId, grantedBy: "platform", reason, now,
    });
    if (!result.ok) {
      await client.query("ROLLBACK");
      // grant_id_conflict is a caller error (an id replayed for a DIFFERENT
      // quiniela), not a missing quiniela and not a malformed request.
      const status = result.error === "not_found" ? 404 : (result.error === "grant_id_conflict" ? 409 : 400);
      return res.status(status).json({ error: result.error });
    }
    // A replayed grantId applies nothing and writes nothing — not even a
    // version bump — so a retry can never disturb the row it already changed.
    if (result.paymentLog) await putRow("platform_payment_log", result.paymentLog, client);
    if (result.index) await putRow("platform_index", result.index, client);
    await client.query("COMMIT");
    res.json({
      ok: true, plan, applied: result.applied, recorded: result.recorded,
      // Tells the panel WHICH of the three outcomes happened — granted,
      // already on the plan, or purchased coverage restored — so it can say
      // something true instead of one message for all of them.
      reason: result.reason || null,
      indexVersion: result.index ? result.index.version : readStoredVersion(idx),
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("platform entitlement grant failed", err);
    res.status(500).json({ error: "server_error" });
  } finally {
    client.release();
  }
});

// ==========================================================================
// MON-003 — PAGOS
//
// Un pago sólo otorga PLUS cuando el SERVIDOR lo verifica contra el proveedor.
// Ni la URL de vuelta, ni un parámetro del navegador, ni la metadata que viaja
// en el propio evento pueden hacerlo por su cuenta.
//
// LOCK ORDER, extendido desde el de siempre y respetado por las dos
// transacciones de abajo:
//   platform_index -> quiniela meta -> platform_payment_intents -> platform_payment_log
// ==========================================================================

const PAYMENT_INTENTS_KEY = "platform_payment_intents";
// Cuánto vive un intento de compra reutilizable. Por debajo de esto, un
// segundo clic reutiliza el checkout que ya existe; por encima, se empieza uno
// nuevo. Stripe expira sus sesiones a las 24 h, así que quedarse por debajo
// evita ofrecer un enlace que el proveedor ya no honra.
const CHECKOUT_REUSE_WINDOW_MS = 20 * 60 * 60 * 1000;
// Y cuánto puede servirse ese enlace SIN preguntar nada (Correction 07).
//
// El camino rápido existe para que dos taps o dos pestañas no cuesten una llamada
// de red, y para que un segundo intento funcione aunque el proveedor esté lento.
// Pero no pregunta, así que lo que devuelve puede estar rancio: una sesión que un
// operador mató en el panel, o —si por una anomalía existiera— una hermana con el
// dinero que sólo se ve preguntando.
//
// No decide nada sobre dinero: no da nada por muerto, no otorga y no abre ninguna
// venta. Así que lo correcto no es quitarlo, es ACOTAR cuánto tiempo puede estar
// desactualizado. Diez minutos cubren de sobra el caso real —taps, pestañas, ir y
// volver— y reducen la ventana de rancidez de veinte horas a diez minutos.
const CHECKOUT_FASTPATH_WINDOW_MS = 10 * 60 * 1000;
// Cuánto vale el turno para reemplazar un checkout. Tiene que cubrir dos
// llamadas al proveedor con holgura, y ser lo bastante corto para que una
// petición que murió a medias no bloquee el torneo mucho tiempo.
const REPLACEMENT_CLAIM_TTL_MS = 90 * 1000;
// ==========================================================================
// CORRECTION 05 — localizar una sesión SIN conocer su id
//
// La clave de idempotencia del proveedor NO es una identidad eterna. Su
// documentación dice que los resultados pueden eliminarse pasadas al menos 24 h,
// y que reutilizar una clave podada genera una petición NUEVA. Así que apoyar la
// recuperación en "reanudar con la misma clave devuelve la misma sesión" tiene
// fecha de caducidad, y pasada esa fecha reanudar podría crear una SEGUNDA
// sesión cobrable junto a una que ya cobró.
//
// Por eso la recuperación no se apoya en la idempotencia, sino en preguntar:
// el listado de sesiones acotado por fecha de creación. Nosotros anotamos
// `creationAttemptedAt` al pedir la creación, así que la ventana donde pudo
// nacer esa sesión es diminuta y conocida. Lo que se busca dentro es nuestra
// propia identidad, que sembramos en dos campos independientes.
//
// El margen cubre latencia de red y desfase de reloj entre el proveedor y
// nosotros. Generoso a propósito: una ventana de más cuesta una página de
// listado; una ventana de menos puede dejar de encontrar una sesión que existe.
const SESSION_LOOKUP_MARGIN_MS = 15 * 60 * 1000;
// Tope de páginas. Si se agota SIN encontrarla, la respuesta es "no se sabe",
// nunca "no existe": una búsqueda truncada no demuestra una ausencia.
const SESSION_LOOKUP_MAX_PAGES = 20;
// El techo CONTRACTUAL de vida de una sesión, también aquí: sirve para explicar
// un bloqueo ("pasado esto ya no puede cobrar"), nunca para autorizar una venta,
// porque "ya no puede cobrar" no es "nunca cobró". El cálculo de la expiración que
// se manda al crear vive en el adaptador, que es donde está el contrato.
const SESSION_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
// ==========================================================================
// CORRECTION 08 — ninguna identidad nueva mientras otra pueda cobrar
//
// Gracia sobre el horizonte contractual de una identidad. El contrato fija
// CUÁNDO expira una sesión, pero no dice nada de la diferencia entre nuestro
// reloj y el del proveedor, ni de un pago que empezó un instante antes y cierra
// —3-D Secure incluido— un poco después. Nada de eso es contrato, así que se
// trata como desconocido y se espera: pasado T + gracia, sí. En T + 1 s, no.
const IDENTITY_EXPIRY_GRACE_MS = 15 * 60 * 1000;
// Lo que el dominio necesita saber del contrato para razonar sobre identidades,
// en un solo sitio. El dominio no conoce al proveedor: recibe números.
const IDENTITY_OPTS = Object.freeze({
  marginMs: SESSION_LOOKUP_MARGIN_MS,
  maxLifetimeMs: SESSION_MAX_LIFETIME_MS,
  graceMs: IDENTITY_EXPIRY_GRACE_MS,
  minLifetimeMs: stripeAdapter.SESSION_MIN_LIFETIME_MS,
});

// MON-003 Correction 09 — CÓMO puede comprar Plus esta quiniela, ahora mismo.
//
// La pantalla de Plus heredó de MON-002 un texto que decía "escríbenos y
// activamos Plus" siempre, también con el checkout funcionando. Quien decide qué
// camino existe es el servidor, porque es el único que sabe las dos cosas que
// importan: si la pasarela está configurada, y si hay un pago anterior del torneo
// que todavía puede cobrar.
//
//   "card"     pasarela configurada: se compra con tarjeta. Si en el momento de
//              pulsar hubiera algo cobrando, el checkout lo detecta y lo dice
//              (Correction 08); la hoja no ofrece otra vía.
//   "manual"   pasarela sin configurar y nada del torneo puede cobrar: el
//              respaldo manual es legítimo.
//   "blocked"  pasarela sin configurar pero con una compra abierta o una
//              identidad viva sin prueba: ofrecer pago manual sería invitar a un
//              segundo cobro. No se ofrece nada.
//
// Si no se puede leer el estado de las compras, "blocked": en la duda, no se
// empuja a nadie a pagar por otro canal.
// MON-003 · confirmación visible del pago. La compra que otorgó el Plus del
// torneo que se está jugando AHORA, o null. Sólo una compra con tarjeta
// confirmada por el proveedor (no un grant manual, no un Plus heredado), sin
// revocar, y estampada para el ciclo actual. Es lo que autoriza a la pantalla a
// decir "Pago completado. Tu quiniela ya tiene Plus.": nunca los parámetros de
// la URL de vuelta, ni tener Plus sin más.
function confirmedPurchaseIdOf(entry) {
  const e = entry && entry.entitlement;
  if (!e || e.revoked || e.plan !== "PLUS" || e.source !== "stripe_purchase") return null;
  if (typeof e.purchaseId !== "string" || !e.purchaseId) return null;
  const scopeId = entry.tournamentScope && entry.tournamentScope.id;
  if (!scopeId || entitlementScopeId(e) !== scopeId) return null;
  return e.purchaseId;
}

// MON-003. Qué cubre Plus en esta quiniela, según la competencia SELECCIONADA
// en sus ajustes. El nombre del campo es del proveedor de hoy (TheSportsDB); la
// traducción a "proveedor + id" se hace aquí, igual que al construir el ciclo de
// torneo, y el catálogo (competitionCoverage.js) no sabe de ajustes. Sin liga
// -> quiniela manual -> la frase genérica.
function plusCoverageOf(settings) {
  const leagueId = settings && settings.sportsdbLeagueId;
  return competitionCoverage.coverageFor(leagueId ? "thesportsdb" : null, leagueId || null);
}

async function checkoutModeFor(slug, scopeId) {
  // Correction 10: la MISMA readiness que el checkout. Mal configurado NO es
  // "desactivado": no se ofrece respaldo manual, se dice que no está disponible.
  const estado = paymentsReadiness().state;
  if (estado === stripeAdapter.PAYMENTS_STATE.READY) return "card";
  if (estado === stripeAdapter.PAYMENTS_STATE.MISCONFIGURED) return "unavailable";
  try {
    const store = await readPaymentIntents();
    // Sin torneo legible no se sabe cuál mirar: se miran TODOS los de la quiniela.
    const scopes = scopeId ? [scopeId]
      : [...new Set(store.purchases.filter((p) => p && p.slug === slug).map((p) => p.scopeId))];
    for (const sc of scopes) {
      if (paymentsDomain.openIntentsForScope(store.purchases, slug, sc).length) return "blocked";
      if (paymentsDomain.identityBlockers(store.purchases, slug, sc, Date.now(), IDENTITY_OPTS).length) return "blocked";
    }
    return "manual";
  } catch (err) {
    logPayment("checkout_mode_unreadable", { slug, message: err && err.message });
    return "blocked";
  }
}

async function readPaymentIntents(client) {
  const row = client ? await getRowLocked(PAYMENT_INTENTS_KEY, client) : await getRow(PAYMENT_INTENTS_KEY);
  if (!row || typeof row !== "object") return { purchases: [], seenEvents: [], audit: [] };
  // Se conserva la fila ENTERA y sólo se normalizan las listas. Devolver un
  // objeto nuevo con los dos campos que interesaban hacía que cada escritura
  // —que es un `{ ...store, ... }`— borrara en silencio todo lo demás, y lo
  // primero que se perdía era la auditoría de pagos.
  return {
    ...row,
    purchases: Array.isArray(row.purchases) ? row.purchases : [],
    seenEvents: Array.isArray(row.seenEvents) ? row.seenEvents : [],
    audit: Array.isArray(row.audit) ? row.audit : [],
  };
}

// Observabilidad sin secretos. Nunca la clave, nunca el signing secret, nunca
// el cuerpo crudo: sólo lo que hace falta para diagnosticar.
function logPayment(event, fields) {
  console.log(`payments ${event}`, JSON.stringify(fields || {}));
}

// El id de compra lo genera el servidor. El navegador no propone ninguno: un
// id que llega de fuera es un id que se puede repetir a propósito.
function newPurchaseId() {
  return "qpur_" + crypto.randomBytes(12).toString("hex");
}

// ---------- crear (o recuperar) el checkout ----------
//
// Devuelve SÓLO la URL del checkout hospedado. Ni scopeId, ni entitlement, ni
// identificadores internos: la respuesta de /plan ya evita filtrar el scope y
// ésta mantiene la misma regla.
app.post("/api/quinielas/:slug/checkout", rateLimit("checkout"), async (req, res) => {
  const slug = req.params.slug;
  let claim = null;
  try {
    const meta = await getRow(`quiniela:${slug}:meta`);
    if (!meta) return res.status(404).json({ error: "not_found" });
    const { isAdminOrOwner } = computeRequesterIdentity(req, slug, meta);
    if (!isAdminOrOwner) return sendIfCredentialThrottled(req, res) || res.status(403).json({ error: "forbidden" });

    // Sin Stripe configurado no se finge un checkout. Y el respaldo manual sólo
    // se ofrece si NADA del torneo puede estar cobrando (Correction 09): con una
    // compra abierta o una identidad viva, la respuesta es la misma que cuando
    // el checkout bloquea por eso, sin invitar a pagar por otro canal.
    const readiness = paymentsReadiness();
    if (readiness.state === stripeAdapter.PAYMENTS_STATE.MISCONFIGURED) {
      // Correction 10: un despliegue a medias. Ni checkout (podría no poder
      // confirmarse) ni respaldo manual (no es una decisión comercial).
      logPayment("checkout_refused_misconfigured", { slug, problems: readiness.problems });
      return res.status(503).json({ error: "payments_misconfigured" });
    }
    if (readiness.state !== stripeAdapter.PAYMENTS_STATE.READY) {
      const idxSinPasarela = await getRow("platform_index");
      const entradaSinPasarela = idxSinPasarela && Array.isArray(idxSinPasarela.quinielas)
        ? idxSinPasarela.quinielas.find((q) => q.slug === slug) : null;
      const scopeSinPasarela = entradaSinPasarela && entradaSinPasarela.tournamentScope
        ? entradaSinPasarela.tournamentScope.id : null;
      const modo = await checkoutModeFor(slug, scopeSinPasarela);
      return res.status(503).json({ error: modo === "manual" ? "payments_unavailable" : "checkout_unavailable" });
    }

    // ======================================================================
    // EL INVARIANT
    //
    // Como MÁXIMO un objeto del proveedor capaz de aceptar dinero por quiniela
    // + tournament scope. Hacer idempotente un purchase intent impedía dos
    // GRANTS; no impedía dos CARGOS.
    //
    // LA BARRERA ES DURABLE, y es la EXISTENCIA de una compra abierta — no lo
    // que sepamos de ella (Correction 03). "No tengo guardado el id de la
    // sesión" no significa "no existe una sesión allá": la respuesta pudo
    // perderse, o el proceso pudo morir entre que el proveedor la creó y que
    // nosotros la guardáramos. Así que una compra abierta SIEMPRE se reanuda con
    // SU PROPIA clave de idempotencia, y sólo cuando se demuestra terminal puede
    // nacer otra. Reanudar con la misma clave recupera la sesión que ya existía
    // en vez de crear una segunda.
    //
    // El turno (claim) es COORDINACIÓN, no la barrera: caduca, y dos peticiones
    // pueden creerse dueñas a la vez. Las dos resolverían la MISMA compra por el
    // mismo camino y llegarían a la MISMA sesión, así que no importa.
    //
    // EL CONTRATO, en orden y sin atajos (Correction 06):
    //
    //   1. marca de intento DURABLE   ->  sin ella no sale ninguna petición
    //   2. descubrimiento completo    ->  todas las páginas, todas las sesiones
    //   3. identidad verificada       ->  compra, quiniela, torneo, importe, moneda
    //   4. verdad del pago            ->  sólo `paid` del proveedor es dinero
    //
    // Cada paso depende del anterior y ninguno se puede saltar. La clave de
    // idempotencia del proveedor NO aparece en esa cadena: es una red secundaria
    // con fecha de caducidad, no una identidad.
    // ======================================================================

    // ---- fase 1: camino rápido, o tomar el turno ----
    let open = [];
    let offer = null;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const idx = await getRowLocked("platform_index", client);
      const entry = idx && Array.isArray(idx.quinielas)
        ? idx.quinielas.find((q) => q.slug === slug) : null;
      if (!entry || !entry.entitlement) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "entitlement_unavailable" });
      }
      const scope = entry.tournamentScope || null;
      if (!scope || !scope.id) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "tournament_scope_unavailable" });
      }
      // Comprar lo que ya se tiene no es una venta. Se corta aquí y no en el
      // proveedor, para que no llegue a existir un cobro que habría que
      // devolver.
      if (entry.entitlement.plan !== "FREE") {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "already_on_plan", plan: entry.entitlement.plan });
      }

      const store = await readPaymentIntents(client);
      const alreadyPaid = paymentsDomain.findPaidIntentForScope(store.purchases, slug, scope.id);
      if (alreadyPaid) {
        await client.query("ROLLBACK");
        // Se cobró pero el plan no está puesto: es una inconsistencia real,
        // no una invitación a cobrar otra vez.
        return res.status(409).json({ error: "payment_already_recorded" });
      }

      offer = readPlusOffer(await getRow("commercial_config", client),
        ((await getRow(`quiniela:${slug}:meta`, client)) || {}).settings);
      if (!offer) {
        await client.query("ROLLBACK");
        logPayment("checkout_creation_failed", { slug, reason: "unusable_offer" });
        return res.status(409).json({ error: "price_unavailable" });
      }

      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const reusable = paymentsDomain.findReusableIntent(
        store.purchases, slug, scope.id, nowMs, CHECKOUT_REUSE_WINDOW_MS);
      // El camino rápido también exige que ésa sea la ÚNICA compra abierta del
      // torneo. Si por lo que fuera coexistieran dos, devolver el enlace de una
      // dejaría la otra cobrando: se pasa por el camino largo, que las resuelve
      // todas. Es una comprobación en memoria sobre datos ya leídos.
      const abiertas = paymentsDomain.openIntentsForScope(store.purchases, slug, scope.id);

      // El camino rápido pide tres cosas, y las tres son locales y gratis:
      // que esta sea la única compra abierta, que su enlace siga sirviendo para lo
      // que hoy se vende, que la unicidad de su sesión esté establecida —si pudo
      // tener varias, devolver una sin preguntar dejaría invisible a la otra— y que
      // el enlace sea RECIENTE, para acotar cuánto puede estar rancio.
      const fresca = paymentsDomain.isReusableIntent(
        reusable, nowMs, CHECKOUT_FASTPATH_WINDOW_MS);
      if (abiertas.length === 1 && sameOffer(reusable, offer)
        && usableCheckoutUrl(reusable.providerCheckoutUrl)
        && abiertas[0].id === reusable.id
        && !paymentsDomain.needsSessionDiscovery(reusable)
        && fresca) {
        // Dos taps, dos pestañas: el mismo enlace, cero llamadas de red, cero
        // compras nuevas, ninguna sesión que reemplazar y ningún turno que
        // tomar. Es el camino que cubre la mayoría de los reintentos.
        await client.query("COMMIT");
        logPayment("checkout_reused", { slug, purchaseId: reusable.id });
        return res.json({ ok: true, checkoutUrl: reusable.providerCheckoutUrl, purchaseId: reusable.id });
      }

      const key = paymentsDomain.replacementKey(slug, scope.id);
      const claims = (store.replacements && typeof store.replacements === "object") ? store.replacements : {};
      if (paymentsDomain.isClaimActive(claims[key], nowMs, REPLACEMENT_CLAIM_TTL_MS)) {
        await client.query("ROLLBACK");
        logPayment("checkout_replacement_busy", { slug });
        return res.status(409).json({ error: "replacement_in_progress" });
      }
      claim = { key, token: "rep_" + crypto.randomBytes(8).toString("hex") };
      // Compras legadas del torneo cuyo último instante de emisión aún no está
      // acotado: se acota aquí, con el turno, para que su horizonte deje de ser
      // desconocido aunque este intento acabe sin emitir nada (Correction 08).
      const purchasesAcotadas = store.purchases.map((p) => (p && p.slug === slug
        && p.scopeId === scope.id && paymentsDomain.needsLegacyCutover(p)
        ? { ...p, legacyCutoverAt: now } : p));
      // TODAS las compras abiertas, con sesión conocida o sin ella — leídas de la
      // versión acotada, que es la que queda escrita.
      open = paymentsDomain.openIntentsForScope(purchasesAcotadas, slug, scope.id);
      await putRow(PAYMENT_INTENTS_KEY, {
        ...store, purchases: purchasesAcotadas,
        replacements: { ...claims, [key]: { at: now, token: claim.token } },
      }, client);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    // ---- fase 2: clasificar TODAS, y sólo entonces decidir ----
    //
    // Aquí NO hay ningún `return`. Correction 04: antes se respondía dentro del
    // bucle en cuanto una compra daba USED o no se podía resolver, y lo que
    // venía después en el array no se miraba nunca. Con A=USED y B=cobrable,
    // `[A, B]` respondía "hay un pago en curso" y dejaba B viva; `[B, A]` sí
    // mataba B. El invariant dependía del orden en que se habían escrito las
    // filas, que no es una entrada de negocio.
    //
    // Reutilizar tal cual sólo vale si hay UNA abierta: con dos, devolver el
    // enlace de una dejaría la otra cobrando, así que las cobrables se matan.
    const reusable = open.length === 1;
    const resolved = [];
    for (const a of open) {
      let r;
      try {
        r = await resolveOpenIntent(a, offer, reusable);
      } catch (err) {
        // El mensaje va SIEMPRE: un error de programación no tiene `code`, y sin
        // el mensaje se disfrazaba de "el proveedor no contesta".
        logPayment("checkout_resume_failed", {
          slug, purchaseId: a.id, code: err && err.code, message: err && err.message });
        r = { outcome: paymentsDomain.OPEN_INTENT.UNRESOLVED };
      }
      resolved.push({ id: a.id, outcome: r.outcome, url: r.url || null, paid: r.paid === true,
        proofs: Array.isArray(r.proofs) ? r.proofs : [] });
    }

    // La decisión la toma el dominio con el conjunto COMPLETO. Función pura:
    // mismas etiquetas, misma respuesta, en cualquier orden.
    const plan = paymentsDomain.decideOpenSet(resolved);

    if (plan.action === paymentsDomain.OPEN_SET.REUSE) {
      // Sirve tal cual: vende lo mismo, sigue cobrable y las demás están
      // demostradas muertas. Se devuelve su enlace en vez de abrir otra — que es
      // justo lo que había que evitar cuando la respuesta de creación se perdió.
      const it = resolved.find((r) => r.id === plan.purchaseId);
      const reuseUrl = usableCheckoutUrl(it && it.url);
      if (!reuseUrl) {
        // Sirve para cobrar pero no tenemos a dónde mandar a nadie. No se
        // inventa un enlace y no se abre otra compra: se pide reintentar.
        logPayment("checkout_reuse_without_url", { slug, purchaseId: plan.purchaseId });
        return res.status(503).json({ error: "checkout_unavailable" });
      }
      // Reutilizar NO es cobrar: `plan.winnerPaid` es false en esta rama, así que
      // el motivo que se escribe dice exactamente eso.
      await retireDeadSiblings(slug, plan.dead || [], plan.purchaseId, plan.winnerPaid, pruebasDe(resolved))
        .catch((err) => {
          logPayment("checkout_retire_failed", { slug, message: err && err.message });
        });
      logPayment("checkout_resumed", { slug, purchaseId: plan.purchaseId });
      return res.json({ ok: true, checkoutUrl: reuseUrl, purchaseId: plan.purchaseId });
    }

    if (plan.action === paymentsDomain.OPEN_SET.CONFIRM_EXISTING) {
      // Ya se usó, y todas las demás quedaron incobrables ANTES de responder.
      // Abrir otra sería ofrecer un segundo cargo por algo que ya se está
      // pagando: se devuelve ésa para que la pantalla la confirme.
      // Las hermanas demostradas muertas se RETIRAN antes de responder.
      //
      // No es cosmético: mientras una siga en `created` sin `supersededBy`, un
      // cobro que apareciera sobre ella otorgaría PLUS y registraría un segundo
      // pago del mismo torneo — la protección que Correction 02 construyó para
      // los reemplazos no cubría este camino. Si la escritura falla no se rompe
      // nada (sus sesiones ya están muertas allá), pero se dice.
      await retireDeadSiblings(slug, plan.dead || [], plan.purchaseId, plan.winnerPaid, pruebasDe(resolved))
        .catch((err) => {
          logPayment("checkout_retire_failed", { slug, message: err && err.message });
        });
      logPayment("checkout_found_used", {
        slug, purchaseId: plan.purchaseId, dead: (plan.dead || []).length });
      return res.status(409).json({ error: "payment_in_progress", purchaseId: plan.purchaseId });
    }

    if (plan.action !== paymentsDomain.OPEN_SET.OPEN_NEW) {
      // Fail closed. Mientras no se demuestre que ninguna de las anteriores
      // puede cobrar, no nace otra. Un enlace de menos es un problema; dos
      // cargos, otro. Y si el conjunto era ambiguo —más de una abierta y alguna
      // sin clasificar— queda anotado para que lo mire una persona: eso es una
      // capacidad de cobro que no se ha podido descartar, no un tropiezo.
      logPayment("checkout_blocked_unresolved", {
        slug, reason: plan.reason, unresolved: plan.unresolved.length, open: open.length });
      if (open.length > 1 && (plan.needsAttention || []).length) {
        await flagOpenSetAttention(slug, plan).catch((err) => {
          logPayment("checkout_attention_failed", { slug, message: err && err.message });
        });
      }
      return res.status(503).json({ error: "checkout_unavailable" });
    }

    // Regla 3: todas demostradas muertas. Son las que la compra nueva sustituye.
    const dead = resolved.filter((r) => r.outcome === paymentsDomain.OPEN_INTENT.DEAD);

    // ---- fase 3: crear la compra, con todo lo anterior demostrado muerto ----
    const opened = await openPurchase(slug, dead);
    if (opened.error) {
      logPayment("checkout_creation_failed", { slug, reason: opened.error });
      return res.status(opened.status || 409).json({ error: opened.publicError || opened.error });
    }
    const intent = opened.intent;

    // ---- fase 4: pedir la sesión de ESTA compra ----
    //
    // Esta compra nació hace microsegundos con un id que no existía antes, así que
    // no puede haber una sesión SUYA en el proveedor. Lo que sí puede haber es una
    // sesión de OTRA compra del torneo todavía cobrando: por eso la emisión pasa,
    // como todas, por `recordCreationAttempt`, que se niega si queda alguna
    // identidad del torneo viva sin prueba (Correction 08). `openPurchase` ya lo
    // comprobó antes de crear la compra; aquí se vuelve a comprobar bajo candado.
    //
    // Si esta llamada se pierde —o el proceso muere aquí mismo— la compra ya está
    // persistida y con su `creationAttemptedAt` puesto ANTES de la llamada: el
    // siguiente intento la encuentra abierta y LOCALIZA su sesión por listado
    // dentro de esa ventana (Correction 05). No puede nacer una segunda.
    let session;
    try {
      session = await createSessionFor(intent, slug);
    } catch (err) {
      logPayment("checkout_creation_failed", {
        slug, purchaseId: intent.id, code: err && err.code, message: err && err.message });
      // La barrera de identidad es un "todavía no", no un fallo del proveedor.
      return res.status(err && err.code === "identity_still_chargeable" ? 503 : 502)
        .json({ error: "checkout_unavailable" });
    }

    // ---- fase 5: guardar la sesión ----
    //
    // Si esto falla NO se rompe nada: la compra sigue abierta y el siguiente
    // intento la reanuda con la misma clave y recupera la misma sesión. El
    // enlace que se devuelve es el de ESTA compra, así que es seguro darlo — y
    // un pago sobre ella se localiza igual, porque su metadata lleva el id de
    // compra.
    try {
      // Una compra recién nacida con una sola emisión: la sesión que se acaba de
      // crear es la única que puede existir, así que la unicidad queda establecida y
      // el camino rápido podrá servir el mismo enlace sin preguntar nada.
      await attachProviderSession(intent.id, session,
        { verifiedAttempts: paymentsDomain.creationAttemptsOf(intent).length + 1 });
    } catch (err) {
      logPayment("checkout_session_persist_failed", {
        slug, purchaseId: intent.id, message: err && err.message,
      });
    }

    const newUrl = usableCheckoutUrl(session.url);
    if (!newUrl) {
      // La compra queda abierta y con su sesión: el siguiente intento la reanuda.
      // Lo que no se hace es mandar al navegador a ningún sitio inventado.
      logPayment("checkout_created_without_url", { slug, purchaseId: intent.id });
      return res.status(503).json({ error: "checkout_unavailable" });
    }
    logPayment("checkout_created", { slug, purchaseId: intent.id, amountMinor: intent.expectedAmountMinor });
    res.json({ ok: true, checkoutUrl: newUrl, purchaseId: intent.id });
  } catch (err) {
    console.error("checkout creation failed", { slug, message: err && err.message });
    res.status(500).json({ error: "server_error" });
  } finally {
    // El turno se suelta SIEMPRE, por cualquier salida. No es la barrera de
    // seguridad —eso es la compra abierta— pero dejarlo puesto bloquearía el
    // torneo hasta que caducara.
    if (claim) {
      await releaseReplacementClaim(claim).catch((err) => {
        logPayment("checkout_claim_release_failed", { slug, message: err && err.message });
      });
    }
  }
});

// La oferta de PLUS vigente, o null si no se puede leer entera. Vender sin
// saber qué se vende es peor que no vender (Correction 01).
//
// MON-003 · cobertura: la oferta también dice QUÉ cubre, con la frase de la
// competencia seleccionada en ESTA quiniela (`settings`, leídos en la misma
// transacción). Es lo que se congela en la compra y lo que ve la página de pago.
function readPlusOffer(commercialConfig, settings) {
  const cfg = commercialConfig || DEFAULT_COMMERCIAL_CONFIG;
  const plus = (cfg && cfg.plus) || null;
  if (!plus) return null;
  const amountMinor = paymentsDomain.toMinorUnits(plus.priceMXN);
  if (amountMinor == null || amountMinor <= 0) return null;
  if (!Number.isSafeInteger(plus.participantLimit) || !Number.isSafeInteger(plus.manualRoundLimit)) return null;
  return {
    amountMinor,
    participantLimit: plus.participantLimit,
    manualRoundLimit: plus.manualRoundLimit,
    configVersion: cfg.version,
    coverageText: competitionCoverage.plusCoverageText(plus.participantLimit, plusCoverageOf(settings)),
  };
}

// ¿Vende esta compra EXACTAMENTE lo mismo que la oferta de ahora? Con el precio
// solo no bastaba: la configuración pudo cambiar los límites sin tocar el
// importe, y reutilizar habría cobrado lo de antes prometiendo lo de ahora.
function sameOffer(purchase, offer) {
  return !!purchase && !!offer
    && purchase.expectedAmountMinor === offer.amountMinor
    && !!purchase.purchased
    && purchase.purchased.participantLimit === offer.participantLimit
    && purchase.purchased.manualRoundLimit === offer.manualRoundLimit
    // MON-003 · cobertura: una compra abierta que dice cubrir OTRA cosa (la
    // quiniela cambió de competencia desde que se abrió) no se reutiliza: su
    // página de pago diría la frase de antes. Una compra anterior a este cambio
    // no congeló ninguna frase y su página no describe nada, así que no miente.
    && (purchase.purchased.coverageText == null
      || purchase.purchased.coverageText === offer.coverageText);
}

// Suelta el turno PROPIO. Si otro lo tomó entre medias, no es nuestro.
async function releaseReplacementClaim(claim) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const store = await readPaymentIntents(client);
    const claims = (store.replacements && typeof store.replacements === "object") ? store.replacements : {};
    const cur = claims[claim.key];
    if (!cur || cur.token !== claim.token) {
      await client.query("ROLLBACK");
      return;
    }
    const next = { ...claims };
    delete next[claim.key];
    await putRow(PAYMENT_INTENTS_KEY, { ...store, replacements: next }, client);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Las pruebas de identidad que la fase 2 obtuvo, por compra.
function pruebasDe(resolved) {
  return new Map((resolved || []).filter((r) => r && Array.isArray(r.proofs) && r.proofs.length)
    .map((r) => [r.id, r.proofs]));
}

// Retira las compras cuya sesión se demostró incobrable, cuando NO se abre una
// nueva que las sustituya.
//
// `supersededBy` es lo que impide que un cobro tardío sobre ellas otorgue nada:
// dejarlas en `created` habría permitido un segundo pago registrado del mismo
// torneo. Apunta a la compra que se queda viva, que es la verdad de lo ocurrido:
// ésta se retiró porque el dinero va por la otra.
async function retireDeadSiblings(slug, deadIds, winnerId, winnerPaid, proofsById) {
  const retirar = new Set((deadIds || []).filter((id) => id && id !== winnerId));
  if (!retirar.size) return;
  // CORRECTION 05 (P2-2): el motivo describe lo que DE VERDAD pasó.
  //
  // Esta función se llama desde dos ramas. En una, la compra que se conserva ya
  // cobró; en la otra, sólo es la que sigue activa y nadie ha pagado nada.
  // Escribir "otra compra fue pagada" en el segundo caso es historia financiera
  // falsa: soporte leería un cobro donde sólo hubo una elección de checkout.
  const pagó = winnerPaid === true;
  const code = pagó
    ? paymentsDomain.ATTENTION.RETIRED_FOR_PAID_SIBLING
    : paymentsDomain.ATTENTION.RETIRED_FOR_ACTIVE_SIBLING;
  const decision = pagó ? "retired_for_paid_sibling" : "retired_for_active_sibling";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const store = await readPaymentIntents(client);
    const now = new Date().toISOString();
    const audit = store.audit.slice();
    let n = 0;
    const purchases = store.purchases.map((p) => {
      // Sólo lo que sigue abierto: una terminal ya tiene su historia escrita.
      if (!p || !retirar.has(p.id) || p.status !== paymentsDomain.PURCHASE_STATUS.CREATED) return p;
      n++;
      // Las pruebas de que no le queda nada que cobre se guardan CON la retirada
      // (Correction 08): son lo que después permite estrenar identidad en el torneo.
      const retired = paymentsDomain.withIdentityProofs({
        ...p, status: paymentsDomain.PURCHASE_STATUS.EXPIRED, updatedAt: now,
        attention: { code, at: now, detail: winnerId },
        supersededBy: winnerId,
      }, proofsById && proofsById.get(p.id), now);
      audit.push(paymentsDomain.buildPaymentAudit(retired, decision, "none", now));
      return retired;
    });
    if (!n) {
      await client.query("ROLLBACK");
      return;
    }
    await putRow(PAYMENT_INTENTS_KEY, { ...store, purchases, audit: audit.slice(-1000) }, client);
    await client.query("COMMIT");
    logPayment("checkout_retired_siblings", { slug, n, winner: winnerId, paid: pagó });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Anota que un conjunto de compras abiertas quedó sin poder demostrarse seguro.
//
// No cambia ningún estado ni otorga nada: sólo deja dicho, en la propia compra y
// en la auditoría, que ahí hay una capacidad de cobro que no se pudo descartar.
// Existe porque el caso peligroso es silencioso: el organizador ve "vuelve a
// intentarlo" y nadie se enteraría de que hay dos sesiones y una no se sabe.
async function flagOpenSetAttention(slug, plan) {
  // ======================================================================
  // CORRECTION 05 (P2-3 y P2-5) — la auditoría registra TODOS los incidentes.
  //
  // Antes esta función saltaba cualquier compra que ya tuviera una `attention`
  // previa, y si todas la tenían no escribía nada en absoluto: `n === 0`,
  // rollback, y un cargo doble consumado desaparecía del historial. El campo
  // `attention` es singular y su política sigue siendo conservar la PRIMERA
  // razón —quien llegó primero explica cómo se llegó aquí—, pero el rastro de
  // auditoría no es singular y no puede perder un hecho material.
  //
  // Y se recorren TODOS los incidentes del conjunto, no sólo el más grave: un
  // cargo doble ya ocurrido no se tapa porque además haya una sesión sin
  // resolver (P2-5).
  // ======================================================================
  const incidents = Array.isArray(plan.incidents) && plan.incidents.length
    ? plan.incidents
    // Compatibilidad hacia atrás: si un plan viniera sin desglose, se anota lo
    // que dijo, en vez de no anotar nada.
    : [{ kind: plan.reason, purchaseIds: plan.needsAttention || [] }];
  if (!incidents.length) return;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const store = await readPaymentIntents(client);
    const now = new Date().toISOString();
    const audit = store.audit.slice();
    const porId = new Map(store.purchases.filter(Boolean).map((p) => [p.id, p]));
    // Qué compra recibe qué razón en su campo singular: la del incidente más
    // grave que la afecta, y sólo si no tenía ninguna.
    const razonPara = new Map();
    let entradas = 0;

    for (const inc of incidents) {
      const kind = inc && inc.kind ? String(inc.kind) : "unknown";
      const code = paymentsDomain.INCIDENT_ATTENTION[kind]
        || paymentsDomain.ATTENTION.OPEN_SET_UNRESOLVED;
      const decision = "open_set_" + kind;
      for (const id of (inc.purchaseIds || [])) {
        const p = porId.get(id);
        if (!p) continue;
        // Un mismo incidente sobre una misma compra se anota UNA vez: el
        // organizador puede reintentar cien veces y eso no es cien incidentes.
        const yaAuditado = store.audit.some((x) => x
          && x.purchaseId === id && x.decision === decision);
        if (!yaAuditado) {
          audit.push(paymentsDomain.buildPaymentAudit(
            { ...p, attention: { code } }, decision, "none", now));
          entradas++;
        }
        if (!p.attention && !razonPara.has(id)) razonPara.set(id, { code, detail: kind });
      }
    }

    // El campo singular sólo se rellena donde estaba vacío. NUNCA se pisa una
    // razón anterior, y el estado del cobro no se toca: la compra tiene que
    // poder seguir confirmándose por webhook.
    const purchases = store.purchases.map((p) => {
      if (!p || !razonPara.has(p.id) || p.attention) return p;
      const r = razonPara.get(p.id);
      return { ...p, attention: { code: r.code, at: now, detail: r.detail }, updatedAt: now };
    });

    if (!entradas && !razonPara.size) {
      await client.query("ROLLBACK");
      return;
    }
    await putRow(PAYMENT_INTENTS_KEY, { ...store, purchases, audit: audit.slice(-1000) }, client);
    await client.query("COMMIT");
    logPayment("payment_requires_attention", {
      slug, incidents: incidents.map((x) => x.kind), auditEntries: entradas, flagged: razonPara.size });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Crea la compra nueva y, en la MISMA transacción, marca como sustituidas las
// que acaban de quedar demostradamente incobrables. No hay un instante en el que
// existan dos compras abiertas para el mismo torneo.
async function openPurchase(slug, superseded) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const idx = await getRowLocked("platform_index", client);
    const entry = idx && Array.isArray(idx.quinielas)
      ? idx.quinielas.find((q) => q.slug === slug) : null;
    const scope = entry && entry.tournamentScope ? entry.tournamentScope : null;
    if (!entry || !entry.entitlement || !scope || !scope.id) {
      await client.query("ROLLBACK");
      return { error: "tournament_scope_unavailable", status: 409 };
    }
    if (entry.entitlement.plan !== "FREE") {
      // El mundo cambió mientras hablábamos con el proveedor. Las sesiones
      // viejas ya están muertas, que es lo importante; simplemente no se abre
      // ninguna nueva.
      await client.query("ROLLBACK");
      return { error: "already_on_plan", status: 409 };
    }
    const offer = readPlusOffer(await getRow("commercial_config", client),
      ((await getRow(`quiniela:${slug}:meta`, client)) || {}).settings);
    if (!offer) {
      await client.query("ROLLBACK");
      return { error: "price_unavailable", status: 409 };
    }
    const store = await readPaymentIntents(client);
    const deadIds = new Set((superseded || []).map((c) => c.id));

    // ======================================================================
    // CORRECTION 05 (P2-1) — la observación de la fase 2 es VIEJA.
    //
    // Entre observar el proveedor y llegar aquí pasa una transacción y varias
    // llamadas de red. En ese hueco un webhook o una reconciliación pueden haber
    // movido cualquiera de estas compras, PAID incluido. Marcar a EXPIRED por el
    // solo hecho de estar en la lista de candidatas destruiría verdad económica
    // durable: es exactamente lo que `canAdvance` existe para impedir.
    //
    // Así que se vuelve a comprobar, bajo el candado, que cada candidata siga
    // siendo elegible. Si el mundo cambió, no se arregla a mano: se falla cerrado
    // y el siguiente intento vuelve a observar desde cero.
    // ======================================================================
    const porId = new Map(store.purchases.filter(Boolean).map((p) => [p.id, p]));
    const yaNoElegibles = [...deadIds].filter((id) => {
      const p = porId.get(id);
      return !p
        || p.status !== paymentsDomain.PURCHASE_STATUS.CREATED
        || !!p.supersededBy;
    });
    if (yaNoElegibles.length) {
      await client.query("ROLLBACK");
      logPayment("checkout_stale_observation", {
        slug, purchaseIds: yaNoElegibles.sort(),
        states: yaNoElegibles.sort().map((id) => (porId.get(id) || {}).status || "gone"),
      });
      return { error: "checkout_stale_observation", status: 409 };
    }

    // Y la comprobación que de verdad impide una segunda venta: si mientras
    // hablábamos con el proveedor alguna compra de este torneo pasó a PAID, aquí
    // no se abre nada. La fase 1 ya lo comprueba, pero la fase 1 ocurrió antes de
    // la red.
    const yaPagada = paymentsDomain.findPaidIntentForScope(store.purchases, slug, scope.id);
    if (yaPagada) {
      await client.query("ROLLBACK");
      logPayment("checkout_already_paid_under_lock", { slug, purchaseId: yaPagada.id });
      return { error: "payment_already_recorded", status: 409 };
    }

    // LA BARRERA, aquí y bajo el candado (Correction 03).
    //
    // Lo anterior —el turno, la prueba de que las sesiones murieron— es
    // coordinación, y la coordinación caduca: el turno tiene TTL, así que un
    // segundo request puede tomarlo mientras el primero sigue vivo, y los dos
    // pueden llegar hasta aquí. Si cada uno insertara su compra habría dos
    // claves de idempotencia distintas y, por tanto, DOS sesiones cobrables.
    //
    // Por eso la condición se vuelve a comprobar en la misma transacción que
    // inserta, serializada sobre `platform_index`: sólo nace una compra si no
    // queda ninguna otra abierta para este torneo que no sea una de las que se
    // acaban de demostrar muertas. El que llegue segundo no abre nada y
    // reintenta; encontrará la compra del primero y la reanudará.
    const stillOpen = paymentsDomain
      .openIntentsForScope(store.purchases, slug, scope.id)
      .filter((p) => !deadIds.has(p.id));
    if (stillOpen.length) {
      await client.query("ROLLBACK");
      // El id que se registra va ordenado: la DECISIÓN nunca dependió del orden
      // del array —depende de que haya alguna— pero un log que sí dependiera
      // haría creer a quien lo lea que la lógica también.
      logPayment("checkout_open_purchase_exists", {
        slug, purchaseId: stillOpen.map((p2) => p2.id).sort()[0], n: stillOpen.length,
      });
      return { error: "replacement_in_progress", status: 409 };
    }

    const now = new Date().toISOString();
    const nowMs = Date.parse(now);

    // CORRECTION 08 — la misma barrera que `recordCreationAttempt`, ANTES de que
    // nazca la compra. Una compra nueva es una identidad nueva: si algo del torneo
    // puede seguir cobrando sin prueba de lo contrario, no se crea nada —ni la
    // compra ni la sustitución de las anteriores—, en vez de crearla y descubrir
    // después que no puede emitir.
    const pruebas = new Map((superseded || []).map((c) => [c.id, c.proofs || []]));
    const conPruebas = store.purchases.map((p) => (p && deadIds.has(p.id)
      ? paymentsDomain.withIdentityProofs(p, pruebas.get(p.id), now) : p));
    const bloqueos = paymentsDomain.identityBlockers(conPruebas, slug, scope.id, nowMs, IDENTITY_OPTS);
    if (bloqueos.length) {
      await client.query("ROLLBACK");
      logPayment("checkout_identity_still_chargeable", { slug, blockers: bloqueos });
      return { error: "identity_still_chargeable", publicError: "checkout_unavailable", status: 503 };
    }

    const fresh = paymentsDomain.makePurchaseIntent({
      purchaseId: newPurchaseId(), slug, scopeId: scope.id,
      configVersion: offer.configVersion, expectedAmountMinor: offer.amountMinor,
      currency: "mxn", provider: "stripe", now,
      participantLimit: offer.participantLimit,
      manualRoundLimit: offer.manualRoundLimit,
      boundToCompetition: !!(entry.entitlement && entry.entitlement.competitionIdentity),
      // MON-003: la cobertura que se vende, con la frase de la oferta, según la
      // competencia seleccionada AHORA (leída en esta misma transacción).
      coverageText: offer.coverageText,
    });
    if (!fresh) {
      await client.query("ROLLBACK");
      return { error: "invalid_intent", status: 500 };
    }

    const audit = store.audit.slice();
    const purchases = conPruebas.map((p) => {
      // La condición de estado se repite AQUÍ además de comprobarse arriba: si
      // alguien añadiera un camino que se salte la comprobación, este map sigue
      // sin poder degradar nada que no esté abierto.
      if (!p || !deadIds.has(p.id) || p.status !== paymentsDomain.PURCHASE_STATUS.CREATED) return p;
      const dead = {
        ...p, status: paymentsDomain.PURCHASE_STATUS.EXPIRED, updatedAt: now,
        // Auditable: por qué murió, y quién la sustituyó. `supersededBy` es
        // además lo que impide que un pago sobre ella otorgue nada.
        attention: { code: paymentsDomain.ATTENTION.SUPERSEDED, at: now, detail: fresh.id },
        supersededBy: fresh.id,
      };
      audit.push(paymentsDomain.buildPaymentAudit(dead, "superseded", "none", now));
      return dead;
    });
    await putRow(PAYMENT_INTENTS_KEY, {
      ...store, purchases: purchases.concat([fresh]), audit: audit.slice(-1000),
    }, client);
    await client.query("COMMIT");
    if (deadIds.size) {
      logPayment("checkout_superseded", { slug, superseded: deadIds.size, purchaseId: fresh.id });
    }
    return { intent: fresh };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Pide al proveedor la sesión de ESTA compra.
//
// Los parámetros salen del snapshot CONGELADO de la compra, nunca de la
// configuración de hoy: con la misma clave de idempotencia y parámetros distintos
// el proveedor rechazaría, y con razón, porque sería otra venta. Por eso también
// la expiración se deriva de la compra y no de la hora de ahora.
//
// La clave de idempotencia se manda, pero NO es lo que sostiene la recuperación:
// eso es la marca durable de intento más el descubrimiento (Correction 06). El
// proveedor documenta que puede eliminar sus resultados de idempotencia pasadas al
// menos 24 h, así que apoyarse en ella tendría fecha de caducidad.
async function createSessionFor(intent, slug) {
  // Correction 10: el origen de vuelta sale de la readiness —validado y
  // normalizado al arrancar—, nunca del navegador ni de la cabecera Host. Sin él
  // no se emite nada.
  const readiness = paymentsReadiness();
  if (readiness.state !== stripeAdapter.PAYMENTS_STATE.READY || !readiness.baseUrl) {
    throw new Error("payments_not_ready");
  }
  const base = readiness.baseUrl;

  // ======================================================================
  // LA PRECONDICIÓN DE TODO (Correction 06, ampliada en Correction 07).
  //
  // Antes de emitir nada al proveedor tiene que existir, COMMITTED, un intento
  // que cubra ESTA emisión: su instante —que es lo que acota la ventana donde
  // buscar su sesión— y sus parámetros congelados.
  //
  // Sin red de escape: si el intento no queda escrito, no sale nada y el llamador
  // falla cerrado. El caso ambiguo cae del lado seguro — un intento de más sólo
  // amplía la búsqueda; uno de menos deja una sesión fuera de toda ventana.
  //
  // Y los parámetros salen DEL INTENTO, no de la hora de ahora. Eso es lo que
  // permite repetir con su misma clave de idempotencia: el proveedor declara
  // `idempotency_error` como tipo de error, y reutilizar una clave con parámetros
  // distintos es la forma de provocarlo.
  // ======================================================================
  const attempt = await recordCreationAttempt(intent.id, Date.now());
  const returnRoute = attempt.returnRoute === "a" ? "a" : "q";

  return stripeAdapter.createCheckoutSession({
    amountMinor: intent.expectedAmountMinor,
    currency: intent.currency,
    productName: "QRACKS Plus",
    // MON-003: lo que cubre, con la frase de la oferta. Congelada con el intento.
    productDescription: attempt.description || null,
    purchaseId: intent.id, slug, scopeId: intent.scopeId,
    // `qz_pago` es NUESTRO id de compra, que es lo único que hace falta para
    // reconciliar. `qz_sess` lo rellena el proveedor con el id de la sesión: es
    // una PISTA que ahorra descubrimiento, nunca una autoridad — el servidor la
    // verifica contra la compra y funciona igual si no llega.
    //
    // MON-003 · retorno a /a/: se vuelve al panel de Admin (/a/:slug), no a la
    // vista de participante. La ruta es un PARÁMETRO de la clave de idempotencia
    // —va dentro de success_url y cancel_url—, así que se congela con el intento:
    // repetir una clave emitida antes de este cambio manda su /q/ de siempre, o
    // el proveedor la rechazaría. La pantalla lleva igualmente a /a/ una vuelta
    // que llegue por /q/.
    successUrl: `${base}/${returnRoute}/${encodeURIComponent(slug)}`
      + `?qz_pago=${encodeURIComponent(intent.id)}&qz_sess={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${base}/${returnRoute}/${encodeURIComponent(slug)}?qz_pago_cancelado=1`,
    // Congelados con el intento. Ni uno ni otro se recalculan al reintentar.
    expiresAt: attempt.expiresAt,
    idempotencyKey: attempt.idempotencyKey,
    // La sesión dice de qué intento salió (Correction 08) — sólo si el intento
    // nació etiquetado: repetir una clave exige repetir sus parámetros.
    attemptTag: attempt.tagged ? attempt.idempotencyKey : null,
  });
}

// Registra DURABLEMENTE el intento que cubre la emisión que viene ahora — o se
// niega a que haya emisión.
//
// ES LA BARRERA ÚNICA de Correction 08. Toda petición de creación al proveedor
// pasa por aquí antes de salir, sea para una compra que se reanuda o para una
// recién nacida, así que la regla vive en un solo sitio y bajo el candado de la
// fila de compras:
//
//   A. el último intento puede repetirse (clave y expiración congeladas siguen
//      siendo válidas): se repite, con una fila nueva que fija SU ventana;
//   B. no puede repetirse y alguna identidad del torneo —de esta compra o de
//      cualquier otra— puede seguir cobrando sin prueba de lo contrario: NO sale
//      nada. Ni la clave vieja ni una nueva. Se lanza y el llamador falla cerrado;
//   C. nada del torneo puede cobrar ya: identidad nueva, etiquetada.
//
// Correction 07 pasaba de "no puedo repetir" a "estreno" sin más, y en la franja
// en que la sesión anterior tenía menos de 30 min de vida eso eran dos sesiones
// cobrables. Esa franja es exactamente B.
//
// LANZA si no consigue dejar el registro, incluido el caso en que la compra no está
// en la fila: eso no es un éxito silencioso, es que se iba a pedir una sesión para
// una compra que no existe.
async function recordCreationAttempt(purchaseId, nowMs) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const store = await readPaymentIntents(client);
    const target = store.purchases.find((p) => p && p.id === purchaseId);
    if (!target) {
      await client.query("ROLLBACK");
      throw new Error("creation_marker_purchase_missing");
    }
    const at = new Date(nowMs).toISOString();

    // Compras legadas del torneo cuyo último instante de emisión todavía no está
    // acotado: se acota AHORA, durable, antes de decidir. Sin esto su horizonte
    // sería desconocido para siempre y el torneo no podría volver a vender.
    let purchases = store.purchases.map((p) => (p && p.slug === target.slug
      && p.scopeId === target.scopeId && paymentsDomain.needsLegacyCutover(p)
      ? { ...p, legacyCutoverAt: at } : p));
    const acotadas = purchases.filter((p, i) => p !== store.purchases[i]).map((p) => p.id);
    const actual = purchases.find((p) => p && p.id === purchaseId);
    const delTorneo = purchases.filter((p) => p && p.slug === target.slug && p.scopeId === target.scopeId);

    const d = paymentsDomain.decideEmission(actual, delTorneo, nowMs, IDENTITY_OPTS);
    if (d.action === paymentsDomain.EMISSION.EXHAUSTED) {
      await client.query("ROLLBACK");
      // No se poda ninguna ventana: olvidar una es perder la única forma de
      // encontrar un cobro que hubiera ocurrido en ella. Así que se para y se pide
      // una persona — veinticuatro intentos sobre una compra ya no son un reintento.
      logPayment("checkout_attempts_exhausted", { purchaseId,
        attempts: paymentsDomain.creationAttemptsOf(actual).length });
      throw new Error("creation_attempts_exhausted");
    }
    if (d.action === paymentsDomain.EMISSION.BLOCKED) {
      // Lo único que se escribe es la cota legada, si hacía falta: es lo que hace
      // que este bloqueo tenga fin.
      if (acotadas.length) {
        await putRow(PAYMENT_INTENTS_KEY, { ...store, purchases }, client);
        await client.query("COMMIT");
        logPayment("checkout_legacy_cutover_recorded", { purchaseIds: acotadas.sort() });
      } else {
        await client.query("ROLLBACK");
      }
      logPayment("checkout_identity_still_chargeable", { purchaseId, blockers: d.blockers });
      const err = new Error("creation_identity_still_chargeable");
      err.code = "identity_still_chargeable";
      err.blockers = d.blockers;
      throw err;
    }

    const previos = paymentsDomain.creationAttemptsOf(actual);
    const seq = previos.reduce((m, x) => Math.max(m, x.seq), 0) + 1;
    const reusa = d.action === paymentsDomain.EMISSION.REUSE;
    // CADA EMISIÓN SE REGISTRA, aunque repita la clave del intento anterior: la
    // ventana donde buscar su sesión la fija el instante de ESTA emisión (C07).
    const attempt = reusa
      ? { seq, at, idempotencyKey: d.from.idempotencyKey, expiresAt: d.from.expiresAt,
          inherited: d.from.seq, tagged: d.from.tagged === true,
          // La ruta de vuelta es parámetro de la clave: se hereda con ella.
          returnRoute: d.from.returnRoute === "a" ? "a" : "q",
          // Y la descripción del producto, igual (MON-003): una clave emitida
          // sin descripción se repite sin ella.
          description: d.from.description || null }
      : { seq, at, idempotencyKey: `checkout:${purchaseId}:${seq}`,
          expiresAt: stripeAdapter.checkoutExpiresAt(at, nowMs), inherited: null, tagged: true,
          returnRoute: "a",
          // MON-003: la cobertura CONGELADA en la compra, como descripción del
          // producto en la página de pago. De la compra, no de la hora de ahora.
          description: paymentsDomain.productDescriptionForIntent(actual) };
    purchases = purchases.map((p) => (p && p.id === purchaseId
      ? {
          ...p,
          // Sólo los intentos REGISTRADOS; el legado se sigue leyendo de su marca,
          // que se conserva abajo y ya no puede quedar tapada (Correction 08).
          attempts: previos.filter((x) => !x.legacy)
            .map((x) => ({ seq: x.seq, at: x.at, idempotencyKey: x.idempotencyKey,
              expiresAt: x.expiresAt, ...(x.tagged ? { tagged: true } : {}),
              ...(x.returnRoute === "a" ? { returnRoute: "a" } : {}),
              ...(x.description ? { description: x.description } : {}) }))
            .concat([{ seq: attempt.seq, at: attempt.at, idempotencyKey: attempt.idempotencyKey,
              expiresAt: attempt.expiresAt, ...(attempt.tagged ? { tagged: true } : {}),
              ...(attempt.returnRoute === "a" ? { returnRoute: "a" } : {}),
              ...(attempt.description ? { description: attempt.description } : {}) }]),
          creationAttemptedAt: p.creationAttemptedAt || at,
        }
      : p));
    await putRow(PAYMENT_INTENTS_KEY, { ...store, purchases }, client);
    await client.query("COMMIT");
    logPayment("checkout_attempt_recorded", {
      purchaseId, seq, expiresAt: attempt.expiresAt, inherited: attempt.inherited,
      tagged: attempt.tagged, action: d.action });
    return attempt;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ¿Es esto un enlace de checkout al que se pueda mandar a alguien?
//
// El contrato del proveedor dice que la URL de una sesión "sólo está presente
// mientras la sesión está activa", y que el campo es nullable. Así que devolver
// lo que venga sin mirar puede acabar con el navegador yendo a la cadena "null".
// Un 503 y un reintento es un inconveniente; una pantalla en blanco después de
// pulsar "Pasar a Plus" es una venta perdida y un usuario que no entiende nada.
function usableCheckoutUrl(url) {
  if (typeof url !== "string" || !url) return null;
  return /^https:\/\/[^\s]+$/.test(url) ? url : null;
}

// Un id de sesión que llega de FUERA (la URL de vuelta del pago). No es una
// autoridad: es una pista. Sólo se filtra la forma, para no meter basura en una
// URL de la API; quien decide si vale es la verificación contra la compra.
function readSessionHint(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  return /^cs_[A-Za-z0-9_]{1,200}$/.test(v) ? v : null;
}

// ¿Qué sesiones tiene el proveedor para ESTA compra?
//
// Responde sin depender de que el proveedor conserve nuestra clave de idempotencia.
// Cuatro respuestas, y las diferencias entre ellas son lo que evita un segundo
// cobro:
//
//   { session }    hay EXACTAMENTE una, y se verificó que es de esta compra
//   { multiple }   hay VARIAS: anomalía material, decide quien llama
//   { absent }     se puede AFIRMAR que no existe ninguna
//   { unknown }    no se pudo demostrar nada -> fail closed
//
// EL CONJUNTO SE CONSTRUYE POR UNIÓN de tres fuentes, y ninguna puede tapar a otra:
//
//   1. las sesiones que YA tenemos guardadas (Correction 07). Antes el
//      descubrimiento sólo corría si no había ninguna guardada, así que en cuanto
//      una se persistía, una hermana quedaba invisible — y si la hermana era la que
//      tenía el dinero, el cobro se perdía. Ahora las guardadas SIEMPRE entran, así
//      que descubrir nunca puede perder de vista lo que ya se sabía.
//   2. la pista del navegador, verificada. Se UNE, nunca cortocircuita: aceptarla y
//      volver a casa dejaría invisible cualquier otra sesión de la compra. Su valor
//      real es encontrar una que el listado no pueda ver.
//   3. el listado, sobre TODAS las ventanas de intento (Correction 07). Antes había
//      una sola ventana, la del primer intento, y la sesión de un intento posterior
//      —horas después— quedaba fuera por construcción.
//
// Nunca crea nada. Buscar no es vender.
async function locateSessionForPurchase(intent, hint) {
  // Por id de sesión, para que la misma sesión vista por dos fuentes cuente UNA.
  const encontradas = new Map();
  let conflict = null;
  const mirar = async (sessionId, via) => {
    try {
      const observed = await stripeAdapter.retrieveCheckoutSession(sessionId);
      const v = paymentsDomain.verifySessionForPurchase(intent, observed);
      if (v.ok) { encontradas.set(observed.sessionId, observed); return true; }
      conflict = v.reason;
      logPayment("session_candidate_rejected", { purchaseId: intent.id, sessionId, via, reason: v.reason });
    } catch (err) {
      logPayment("session_lookup_failed", { purchaseId: intent.id, sessionId, via, code: err && err.code });
      // No poder mirar una que SABEMOS que existe no es una ausencia.
      if (via === "stored") conflict = conflict || "stored_session_unreadable";
    }
    return false;
  };

  // 1. Lo que ya consta guardado. Si una guardada no se puede leer o no verifica,
  //    queda como conflicto: jamás se concluye "no hay nada".
  for (const id of paymentsDomain.knownSessionIdsOf(intent)) await mirar(id, "stored");

  // 2. La pista del navegador.
  if (hint && !encontradas.has(hint)) await mirar(hint, "hint");

  // 3. El listado, ventana por ventana.
  const ventanas = paymentsDomain.discoveryWindows(intent, SESSION_LOOKUP_MARGIN_MS, Date.now());
  if (!ventanas.length) {
    // Sin ningún intento registrado, NINGUNA petición de creación salió de QRACKS,
    // así que no puede existir ninguna sesión. El registro se escribe y se commitea
    // ANTES de la llamada (ver createSessionFor), que es lo único que hace cierta
    // esta afirmación.
    if (encontradas.size) {
      logPayment("session_found_without_marker", {
        purchaseId: intent.id, sessions: [...encontradas.keys()].sort() });
      return decidirLocalizacion(encontradas, conflict, "without_marker");
    }
    return conflict
      ? { unknown: true, via: "stored_unreadable", reason: conflict }
      : { absent: true, via: "never_attempted" };
  }
  for (const w of ventanas) {
    const gte = Math.floor(w.from / 1000);
    const lte = Math.ceil(w.to / 1000);
    let startingAfter = null;
    let agotado = false;
    for (let page = 0; page < SESSION_LOOKUP_MAX_PAGES; page++) {
      const res = await stripeAdapter.listCheckoutSessions({
        createdGte: gte, createdLte: lte, limit: 100, startingAfter,
      });
      for (const candidate of (res.sessions || [])) {
        // Sólo se miran las que dicen ser de esta compra. Las demás son de otras
        // ventas y no se tocan ni se leen más allá de su identidad.
        if (candidate.purchaseId !== intent.id) continue;
        const v = paymentsDomain.verifySessionForPurchase(intent, candidate);
        if (v.ok) { encontradas.set(candidate.sessionId, candidate); continue; }
        // Dice ser nuestra y NO cuadra. Eso no se ignora: si se ignorara, el paso
        // siguiente concluiría "no existe ninguna" y crearía otra.
        conflict = v.reason;
        logPayment("session_candidate_rejected", {
          purchaseId: intent.id, sessionId: candidate.sessionId, via: "list", reason: v.reason });
      }
      if (!res.hasMore || !res.lastId) { agotado = true; break; }
      startingAfter = res.lastId;
    }
    if (!agotado) {
      // Ventana truncada. Lo que se haya encontrado sigue valiendo; lo que NO se
      // puede es afirmar una ausencia ni descartar que haya más.
      if (encontradas.size) {
        return { multiple: [...encontradas.values()], via: "list_truncated_with_matches" };
      }
      return { unknown: true, via: "list_truncated" };
    }
  }
  return decidirLocalizacion(encontradas, conflict, "list");
}

// Traduce el conjunto encontrado a la respuesta del descubrimiento. Aparte para
// que la regla "una es una, varias son una anomalía" esté escrita una sola vez.
function decidirLocalizacion(encontradas, conflict, via) {
  const todas = [...encontradas.values()];
  if (todas.length === 1) return { session: todas[0], via };
  if (todas.length > 1) return { multiple: todas, via };
  return conflict
    ? { unknown: true, via: "conflicting_candidate", reason: conflict }
    : { absent: true, via: via === "list" ? "list_exhausted" : via };
}

// "Muerta" como veredicto sobre una COMPRA (Correction 08).
//
// Hasta aquí bastaba con que las sesiones vistas estuvieran expiradas. Pero lo
// visto no es todo: una emisión cuya respuesta se perdió y que el listado no
// devuelve puede seguir cobrando, y dar la compra por muerta es exactamente lo que
// autoriza a vender otra encima — y a marcar ésta como sustituida, con lo que un
// pago sobre esa sesión invisible ni siquiera otorgaría el plan.
//
// Así que la compra sólo está muerta si CADA identidad suya que todavía podría
// cobrar queda probada incobrable por lo observado. Las pruebas se devuelven para
// guardarlas junto con la sustitución, en la misma transacción.
function proveDeadOrBlock(intent, observed, via) {
  const r = paymentsDomain.proveIdentities(intent, observed, Date.now(), IDENTITY_OPTS);
  if (r.unproven.length) {
    logPayment("checkout_dead_unproven", {
      slug: intent.slug, purchaseId: intent.id, via, unproven: r.unproven });
    return { ok: false, unproven: r.unproven };
  }
  return { ok: true, proofs: r.proofs };
}

// Varias sesiones del proveedor para UNA compra: qué se puede afirmar, y qué se
// puede arreglar.
//
// Correction 06. Aquí no se elige "la primera" jamás. Se mira el conjunto entero
// y, cuando el único obstáculo es que algo sigue vivo, se intenta CURAR —matar lo
// que puede cobrar y volver a comprobarlo— en vez de bloquear para siempre. Curar
// importa: si no se cura y el webhook nunca llega, el cobro de esa persona se
// queda sin recuperar.
//
// La multiplicidad se audita SIEMPRE, incluso cuando se cura: significa que en
// algún momento salieron dos peticiones de creación para la misma compra, y eso
// es material aunque hoy no cueste dinero.
async function resolveMultipleSessions(intent, sessions) {
  const D = paymentsDomain;
  let veredicto = D.decideSessionSet(sessions);
  logPayment("session_multiplicity", {
    slug: intent.slug, purchaseId: intent.id, n: sessions.length,
    kind: veredicto.kind, paid: veredicto.paid, live: veredicto.live });

  // Queda constancia antes de tocar nada: si lo que viene falla, el hecho ya está
  // escrito. Dos cobros se anotan como cargo doble; el resto, como multiplicidad.
  const anotar = async (kinds) => {
    const incidents = kinds.map((kind) => ({ kind, purchaseIds: [intent.id] }));
    await flagOpenSetAttention(intent.slug, { reason: incidents[0].kind, incidents }).catch((err) => {
      logPayment("checkout_attention_failed", { slug: intent.slug, message: err && err.message });
    });
  };
  await anotar(veredicto.kind === D.SESSION_SET.DOUBLE_CHARGE
    ? [D.INCIDENT.DOUBLE_CHARGE, D.INCIDENT.MANY_SESSIONS]
    : [D.INCIDENT.MANY_SESSIONS]);

  // Dos cobros ya ocurridos no se curan: se paran y se miran.
  if (veredicto.kind === D.SESSION_SET.DOUBLE_CHARGE) {
    return { outcome: D.OPEN_INTENT.UNRESOLVED, via: "double_charge" };
  }

  // Si algo puede cobrar, se mata — y se COMPRUEBA que quedó muerto.
  if (veredicto.live.length) {
    const vivos = new Set(veredicto.live);
    const despues = [];
    for (const o of sessions) {
      if (!vivos.has(o.sessionId)) { despues.push(o); continue; }
      const matada = await stripeAdapter.expireCheckoutSession(o.sessionId).catch(() => null);
      // Sin confirmación de muerte NO se supone: se vuelve a preguntar.
      const fresca = matada || await stripeAdapter.retrieveCheckoutSession(o.sessionId).catch(() => null);
      despues.push(fresca || o);
    }
    const antes = veredicto.kind;
    veredicto = D.decideSessionSet(despues);
    logPayment("session_multiplicity_healed", {
      slug: intent.slug, purchaseId: intent.id, de: antes, a: veredicto.kind });
    sessions = despues;
    // La curación puede REVELAR un cargo doble: una sesión que iba a matarse
    // resulta que acababa de cobrar, y ya había otra cobrada. Ese hecho no puede
    // quedarse sin auditar por haberse descubierto un instante después.
    if (veredicto.kind === D.SESSION_SET.DOUBLE_CHARGE && antes !== D.SESSION_SET.DOUBLE_CHARGE) {
      logPayment("session_double_charge_revealed", { slug: intent.slug, purchaseId: intent.id });
      await anotar([D.INCIDENT.DOUBLE_CHARGE]);
      return { outcome: D.OPEN_INTENT.UNRESOLVED, via: "double_charge_revealed" };
    }
  }

  // Y ahora, sólo con lo que se puede demostrar. El veredicto es del CONJUNTO, y
  // se devuelve como resultado final: quien llama NO vuelve a clasificar a partir
  // de una sola sesión, porque eso tiraría lo que se acaba de averiguar del resto
  // y haría que el resultado dependiera de cuál se eligiera.
  //
  // Cuando hay que señalar una sesión concreta, se elige por un CRITERIO, nunca
  // por su posición en el array.
  const porId = (xs) => xs.slice().sort((x, y) =>
    String(x.sessionId).localeCompare(String(y.sessionId)));

  if (veredicto.kind === D.SESSION_SET.PAID_ALONE) {
    // La elegida es la que TIENE el dinero. No es "la primera": es la única con un
    // pago declarado.
    const pagada = sessions.find((o) => o.paid === true);
    return { outcome: D.OPEN_INTENT.USED, session: pagada, decided: true, via: "paid_alone" };
  }
  if (veredicto.kind === D.SESSION_SET.CONSUMED) {
    // Nadie cobró, pero alguna se consumió y un pago asíncrono podría liquidarse
    // todavía. No se sustituye: se conserva para confirmar, igual que haría una
    // sola sesión consumida. La señalada es determinista por id.
    const consumidas = porId(sessions.filter((o) => o.paid !== true
      && D.sessionStateOf(o) === D.SESSION_STATE.USED));
    return { outcome: D.OPEN_INTENT.USED, session: consumidas[0] || null, decided: true,
      via: "consumed" };
  }
  if (veredicto.kind === D.SESSION_SET.ALL_DEAD) {
    // Todas las VISTAS están muertas. Eso no basta para sustituir la compra
    // (Correction 08): tiene que constar que no queda ninguna identidad suya capaz
    // de cobrar, vista o no. Sin esa prueba, se bloquea.
    const g = proveDeadOrBlock(intent, sessions, "many");
    if (!g.ok) return { outcome: D.OPEN_INTENT.UNRESOLVED, via: "identity_unproven" };
    // Se señala una por id, sólo para que la fila conserve una referencia auditable.
    return { outcome: D.OPEN_INTENT.DEAD, session: porId(sessions)[0] || null, decided: true,
      via: "all_dead", proofs: g.proofs };
  }
  // Cualquier otra cosa —sigue habiendo algo vivo, algo consumido junto a un
  // cobro, algo desconocido, o dos cobros— deja el invariant SIN restaurar.
  return { outcome: D.OPEN_INTENT.UNRESOLVED, via: veredicto.kind };
}

// Resuelve una compra ABIERTA hasta un estado en el que se pueda decidir.
//
// El paso clave es el primero: si no se conoce su sesión, se REANUDA la creación
// con la misma clave de idempotencia. El proveedor devuelve la sesión que ya
// hubiera creado —o la crea si nunca llegó la petición—, y en los dos casos
// queda exactamente UNA. Sin este paso, una compra sin sesión guardada era
// invisible y el reintento abría una segunda.
async function resolveOpenIntent(intent, currentOffer, reusable = true) {
  let sessionId = intent.providerSessionId || null;
  let observed = null;
  let url = intent.providerCheckoutUrl || null;

  // ======================================================================
  // CORRECTION 07 — QUÉ PRUEBA UNA SESIÓN YA GUARDADA
  //
  // Antes esto era `if (!sessionId)`: con una guardada no se descubría nada, y una
  // hermana quedaba invisible por el solo hecho de que otra se hubiera persistido
  // primero. Si la hermana tenía el dinero, el cobro se perdía.
  //
  // La pregunta honesta es qué demuestra un id guardado. Demuestra que QRACKS no
  // creó otra —eso lo garantizan los intentos registrados y la unicidad comprobada—
  // pero NO demuestra que no exista otra: una fila antigua, una anomalía del
  // proveedor o un estado corrupto pueden haberla puesto ahí, y de eso no hay señal
  // local ninguna. La única forma de saberlo es preguntar.
  //
  // Así que el reparto es por lo que cada camino DECIDE:
  //
  //   - el camino rápido no decide nada sobre dinero: devuelve un enlace que ya
  //     existe. Ahí basta con la unicidad comprobada, y cuesta cero llamadas.
  //   - este camino sí decide: puede dar una compra por muerta, sustituirla y
  //     vender otra vez. Aquí se descubre SIEMPRE.
  // ======================================================================
  {
    // ======================================================================
    // CORRECTION 05 — localizar ANTES de crear, siempre.
    //
    // Correction 03 reanudaba aquí con la misma clave de idempotencia, y eso es
    // correcto sólo mientras el proveedor la conserve. Su documentación dice que
    // puede eliminarla pasadas al menos 24 h, y que una clave podada produce una
    // petición NUEVA: es decir, una SEGUNDA sesión cobrable junto a una que pudo
    // haber cobrado ya. Así que primero se pregunta qué existe, y sólo se crea
    // cuando se puede AFIRMAR que no existe nada.
    //
    // La clave de idempotencia se sigue mandando, pero como segunda red, no como
    // la barrera.
    // ======================================================================
    const found = await locateSessionForPurchase(intent, null);
    if (found.multiple) {
      // Varias sesiones para esta compra. NO se elige una y NO se crea otra.
      const r = await resolveMultipleSessions(intent, found.multiple);
      if (r.outcome === paymentsDomain.OPEN_INTENT.UNRESOLVED) {
        logPayment("checkout_session_multiplicity_blocked", {
          slug: intent.slug, purchaseId: intent.id, via: r.via });
        return { outcome: paymentsDomain.OPEN_INTENT.UNRESOLVED, url: null, sessionId: null,
          paid: false, via: r.via };
      }
      // Resuelta. El veredicto ya se tomó con el conjunto ENTERO y con estado
      // fresco —se acaba de preguntar por cada una—, así que se devuelve tal cual.
      // Volver a clasificar a partir de la sesión señalada tiraría lo que se sabe
      // del resto y reintroduciría la dependencia del orden.
      sessionId = r.session ? r.session.sessionId : null;
      observed = r.session || null;
      url = usableCheckoutUrl(r.session && r.session.url) || null;
      if (sessionId) {
        // Se recuerdan TODAS las que se vieron: si algún día vuelve a aparecer una
        // de ellas, ya no puede ser invisible ni parecer ajena (Correction 07).
        await attachProviderSession(intent.id, { sessionId, url },
          { sessionIds: found.multiple.map((o) => o.sessionId) }).catch((err) => {
          logPayment("checkout_session_persist_failed", {
            slug: intent.slug, purchaseId: intent.id, message: err && err.message });
        });
      }
      logPayment("checkout_session_multiplicity_resolved", {
        slug: intent.slug, purchaseId: intent.id, outcome: r.outcome, via: r.via });
      return { outcome: r.outcome, url, sessionId,
        paid: !!(observed && observed.paid === true), via: r.via, proofs: r.proofs || [] };
    } else if (found.session) {
      sessionId = found.session.sessionId;
      observed = found.session;
      url = found.session.url || url;
      // Se guarda ya, y se ANOTA que la unicidad quedó comprobada con este número
      // de intentos: mientras no aparezca otro intento, no hace falta volver a
      // listar (Correction 07).
      await attachProviderSession(intent.id, { sessionId, url },
        { verifiedAttempts: paymentsDomain.creationAttemptsOf(intent).length }).catch((err) => {
        logPayment("checkout_session_persist_failed", {
          slug: intent.slug, purchaseId: intent.id, message: err && err.message,
        });
      });
      logPayment("checkout_session_recovered", {
        slug: intent.slug, purchaseId: intent.id, via: found.via });
    } else if (found.absent && !reusable) {
      // Correction 08. Hay OTRA compra abierta en el torneo, así que ésta no se va
      // a vender: su destino es morir. Crearle una sesión para expirarla acto
      // seguido —lo que se hacía antes— era estrenar una identidad cobrable
      // mientras otra del torneo lo era también, que es justo lo que no se puede.
      //
      // Lo que se pregunta es si se puede dar por muerta sin tocar nada: sí, si no
      // le queda ninguna identidad que pueda cobrar sin prueba (por ejemplo, nunca
      // se emitió nada, o todo lo emitido ya pasó su horizonte). Si no, se bloquea.
      const g = proveDeadOrBlock(intent, [], "absent_in_set");
      logPayment("checkout_absent_in_open_set", {
        slug: intent.slug, purchaseId: intent.id, via: found.via, dead: g.ok });
      return g.ok
        ? { outcome: paymentsDomain.OPEN_INTENT.DEAD, url: null, sessionId: null, paid: false,
            via: "absent_in_set", proofs: g.proofs }
        : { outcome: paymentsDomain.OPEN_INTENT.UNRESOLVED, url: null, sessionId: null, paid: false,
            via: "absent_in_set" };
    } else if (found.absent) {
      // Demostrado que no hay nada que duplicar.
      const created = await createSessionFor(intent, intent.slug);
      sessionId = created.sessionId;
      url = created.url;
      observed = created.observed;
      // Se demostró la ausencia sobre TODAS las ventanas y acto seguido se creó
      // exactamente una: la unicidad queda comprobada para los intentos que hay
      // ahora, incluido el que acaba de registrarse.
      await attachProviderSession(intent.id, created,
        { verifiedAttempts: paymentsDomain.creationAttemptsOf(intent).length + 1 }).catch((err) => {
        logPayment("checkout_session_persist_failed", {
          slug: intent.slug, purchaseId: intent.id, message: err && err.message,
        });
      });
      logPayment("checkout_session_created_after_lookup", {
        slug: intent.slug, purchaseId: intent.id, via: found.via });
    } else {
      // No se pudo demostrar nada. No se crea, no se da por muerta: se bloquea.
      logPayment("checkout_session_unlocatable", {
        slug: intent.slug, purchaseId: intent.id, via: found.via, reason: found.reason || null });
      return { outcome: paymentsDomain.OPEN_INTENT.UNRESOLVED, url: null, sessionId: null,
        paid: false, unlocatable: true, via: found.via };
    }
  }

  // La verdad fresca, siempre: lo que se localizó pudo observarse hace rato.
  const fresh = await stripeAdapter.retrieveCheckoutSession(sessionId);
  if (fresh) {
    observed = fresh;
    url = fresh.url || url;
  }

  // `reusable` es el permiso del llamador para devolver esta sesión tal cual.
  // Sin él, una sesión cobrable se trata como hay que matarla, aunque venda lo
  // mismo: es lo que impide dejar dos cobrando si coexistieran dos compras.
  const matches = reusable && sameOffer(intent, currentOffer);
  let outcome = paymentsDomain.classifyOpenIntent(observed, matches);

  if (outcome === paymentsDomain.OPEN_INTENT.MUST_EXPIRE) {
    // Cobrable, pero vende otra cosa. Se mata y se COMPRUEBA que quedó muerta,
    // en vez de suponerlo.
    const afterExpire = await stripeAdapter.expireCheckoutSession(sessionId).catch(() => null);
    if (afterExpire) observed = afterExpire;
    outcome = paymentsDomain.classifyOpenIntent(afterExpire, matches);
    // Sólo "muerta" sirve: si tras expirar sigue cobrable o no se sabe, se
    // bloquea.
    if (outcome !== paymentsDomain.OPEN_INTENT.DEAD
      && outcome !== paymentsDomain.OPEN_INTENT.USED) {
      outcome = paymentsDomain.OPEN_INTENT.UNRESOLVED;
    }
  }
  // Muerta, sí — pero ¿es TODO lo que esta compra pudo producir? (Correction 08)
  let proofs = [];
  if (outcome === paymentsDomain.OPEN_INTENT.DEAD) {
    const g = proveDeadOrBlock(intent, observed ? [observed] : [], "single");
    if (!g.ok) outcome = paymentsDomain.OPEN_INTENT.UNRESOLVED;
    else proofs = g.proofs;
  }
  // `paid` sube al conjunto porque "usada" no es "cobrada" (Correction 05,
  // P2-4): sólo el proveedor diciendo que se pagó cuenta como dinero.
  return { outcome, url, sessionId, paid: !!(observed && observed.paid === true), proofs };
}

// Adjunta la identidad del proveedor a una compra ya creada. Nunca la
// reescribe: si ya había sesión, la que llega se descarta. Sobrescribirla
// convertiría este registro en el de otro pago.
async function attachProviderSession(purchaseId, created, opts = {}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const store = await readPaymentIntents(client);
    const purchases = store.purchases.map((p) => {
      if (!p || p.id !== purchaseId) return p;
      const next = {
        ...p,
        providerSessionId: p.providerSessionId || created.sessionId,
        providerCheckoutUrl: p.providerCheckoutUrl || created.url,
        updatedAt: new Date().toISOString(),
      };
      // Correction 07: cuando se han visto VARIAS sesiones de esta compra, se
      // recuerdan todas. La primera no se sustituye —eso convertiría el registro en
      // el de otro pago— pero ninguna puede volver a ser invisible ni parecer ajena.
      const vistas = Array.isArray(opts.sessionIds) ? opts.sessionIds : [];
      if (vistas.length) {
        const ids = paymentsDomain.knownSessionIdsOf(next);
        for (const id of vistas) if (id && !ids.includes(id)) ids.push(id);
        next.providerSessionIds = ids.sort();
      }
      // Y cuando se ha DEMOSTRADO que sólo hay una, se anota con cuántos intentos
      // se demostró: si aparece otro intento después, la comprobación caduca y el
      // descubrimiento vuelve a correr.
      if (Number.isSafeInteger(opts.verifiedAttempts) && opts.verifiedAttempts >= 0
        && !(next.providerSessionIds && next.providerSessionIds.length > 1)) {
        next.sessionSetVerified = { at: next.updatedAt, attempts: opts.verifiedAttempts };
      }
      return next;
    });
    await putRow(PAYMENT_INTENTS_KEY, { ...store, purchases }, client);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------- confirmar un pago y otorgar el plan ----------
//
// El corazón transaccional de MON-003, y el ÚNICO camino por el que un pago se
// convierte en PLUS. Lo usan el webhook y la reconciliación, para que no pueda
// haber dos criterios distintos sobre qué es un pago válido.
//
// O se guardan las cuatro cosas —pago confirmado, auditoría, entitlement e
// historial— o no se guarda ninguna.
async function confirmPaymentAndGrant({ observed, eventId }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const idx = await getRowLocked("platform_index", client);
    const store = await readPaymentIntents(client);

    if (eventId && paymentsDomain.hasSeenEvent(store.seenEvents, eventId)) {
      await client.query("ROLLBACK");
      return { decision: paymentsDomain.DECISION.REPLAY_EVENT };
    }

    const intent = paymentsDomain.locateIntent(store.purchases, observed);
    if (!intent) {
      // Se registra el evento igualmente: si no, un evento desconocido se
      // reprocesaría en cada reintento sin llegar nunca a nada.
      if (eventId) {
        await putRow(PAYMENT_INTENTS_KEY, {
          ...store, seenEvents: paymentsDomain.rememberEvent(store.seenEvents, eventId),
        }, client);
      }
      await client.query("COMMIT");
      return { decision: paymentsDomain.DECISION.UNKNOWN_PURCHASE };
    }

    const entry = idx && Array.isArray(idx.quinielas)
      ? idx.quinielas.find((q) => q.slug === intent.slug) : null;
    // El scope actual sale de la fila BLOQUEADA, nunca del proveedor.
    const currentScopeId = entry && entry.tournamentScope ? entry.tournamentScope.id : null;

    // ---- la decisión FINAL, completa, antes de aplicar nada ----
    //
    // Correction 01: `quinielaExists` entra en la decisión, no después. Antes se
    // construía el intent y SÓLO ENTONCES se descubría que la quiniela ya no
    // estaba; la anotación se escribía sobre un objeto que ya se había usado,
    // así que no se persistía nunca. El pago quedaba cobrado, sin plan y sin
    // decir por qué — que es la peor de las tres cosas.
    const now = new Date().toISOString();
    const decision = paymentsDomain.evaluateConfirmation({
      intent, observed, currentScopeId, quinielaExists: !!entry,
    });

    let entitlementResult = "none";
    let nextIndex = null;
    let nextPaymentLog = null;

    if (decision.decision === paymentsDomain.DECISION.CONFIRM) {
      // Aquí la decisión ya garantiza que hay quiniela Y que el snapshot es
      // utilizable: el dominio lo comprobó arriba, así que este bloque no
      // vuelve a preguntarlo ni tiene que corregir la decisión a posteriori.
      const snapshot = paymentsDomain.purchasedSnapshotOf(intent);
      const entitlement = buildPurchasedPlusEntitlement(snapshot, now, {
        // Distinguible de un grant manual para siempre: esto SÍ representa
        // dinero recibido, y un ajuste manual no.
        source: "stripe_purchase", grantedBy: "stripe",
        reason: "Compra de Plus confirmada por el proveedor de pagos.",
      });
      entitlement.purchaseId = intent.id;
      const paymentLog = (await getRowLocked("platform_payment_log", client)) || { payments: [] };
      // El grantId deriva del id de compra: estable entre reintentos, así que
      // la idempotencia de MON-002B actúa como última red aunque todo lo
      // demás fallara.
      const grantId = ("stripe" + intent.id.replace(/[^A-Za-z0-9_-]/g, "")).slice(0, 64);
      const result = applyEntitlementGrant({
        index: idx, paymentLog, entitlement, slug: intent.slug,
        grantId, grantedBy: "stripe",
        reason: "Compra de Plus confirmada por el proveedor de pagos.", now,
      });
      if (!result.ok) {
        await client.query("ROLLBACK");
        logPayment("entitlement_grant_failed", { purchaseId: intent.id, error: result.error });
        return { decision: decision.decision, error: result.error };
      }
      entitlementResult = result.applied ? (result.reason || "granted") : (result.reason || "not_applied");
      nextIndex = result.index;
      nextPaymentLog = result.paymentLog;
    } else if (decision.decision === paymentsDomain.DECISION.QUINIELA_MISSING
      || decision.decision === paymentsDomain.DECISION.SNAPSHOT_UNUSABLE
      || decision.decision === paymentsDomain.DECISION.SCOPE_UNPROVEN
      || decision.decision === paymentsDomain.DECISION.SUPERSEDED_PURCHASE) {
      // El cobro es real y no hay nada que otorgar. Se nombra en la auditoría
      // con la misma palabra que usa la decisión, para que lo que se lee
      // después coincida con lo que se decidió.
      entitlementResult = decision.decision;
    }

    // Sólo ahora, con la decisión cerrada, se aplica sobre el intent. Cualquier
    // anotación que la decisión traiga viaja con ella y por tanto se persiste.
    const nextIntent = paymentsDomain.applyDecision(intent, decision, observed, now);

    const purchases = store.purchases.map((p) => (p && p.id === intent.id ? nextIntent : p));
    const audit = store.audit.slice();
    audit.push(paymentsDomain.buildPaymentAudit(nextIntent, decision.decision, entitlementResult, now));
    await putRow(PAYMENT_INTENTS_KEY, {
      ...store, purchases, audit: audit.slice(-1000),
      seenEvents: eventId ? paymentsDomain.rememberEvent(store.seenEvents, eventId) : store.seenEvents,
    }, client);
    if (nextPaymentLog) await putRow("platform_payment_log", nextPaymentLog, client);
    if (nextIndex) await putRow("platform_index", nextIndex, client);
    await client.query("COMMIT");
    return { decision: decision.decision, entitlement: entitlementResult, slug: intent.slug, purchaseId: intent.id };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------- el webhook: la autoridad ----------
app.post(STRIPE_WEBHOOK_PATH, async (req, res) => {
  // Correction 10: sólo con Payments LISTO se procesa nada. Con una configuración
  // a medias se contesta 503 —el proveedor reintenta— y se dice por qué en el
  // log: al corregir el entorno, los cobros pendientes se confirman solos.
  const readiness = paymentsReadiness();
  if (readiness.state !== stripeAdapter.PAYMENTS_STATE.READY) {
    const misconfigured = readiness.state === stripeAdapter.PAYMENTS_STATE.MISCONFIGURED;
    logPayment("webhook_rejected", { reason: misconfigured ? "misconfigured" : "not_configured",
      problems: readiness.problems });
    return res.status(503).json({ error: misconfigured ? "payments_misconfigured" : "payments_unavailable" });
  }
  const cfg = stripeAdapter.readConfig();
  // `req.body` aquí es el Buffer crudo que puso express.raw arriba. Si algo lo
  // hubiera parseado, el adaptador lo rechaza antes de comparar nada.
  const verified = stripeAdapter.verifyWebhookSignature(
    req.body, req.get("stripe-signature"), cfg.webhookSecret);
  if (!verified.ok) {
    // Falla cerrado y en silencio hacia fuera: el motivo se registra, pero no
    // se devuelve, para no ir enseñando a un atacante en qué punto falló.
    // Correction 10: y se cuenta. Un secreto de otro destino (test/live
    // cruzados) sólo se nota así: todas las firmas fallan.
    PAYMENTS_RUNTIME.webhook.rejected++;
    PAYMENTS_RUNTIME.webhook.lastRejectedAt = new Date().toISOString();
    PAYMENTS_RUNTIME.webhook.lastRejectReason = verified.reason;
    logPayment("webhook_invalid_signature", { reason: verified.reason });
    return res.status(400).json({ error: "invalid_signature" });
  }

  let parsed;
  try {
    parsed = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString("utf8") : String(req.body));
  } catch {
    logPayment("webhook_invalid_signature", { reason: "unparseable_body" });
    return res.status(400).json({ error: "invalid_payload" });
  }

  PAYMENTS_RUNTIME.webhook.verified++;
  PAYMENTS_RUNTIME.webhook.lastVerifiedAt = new Date().toISOString();
  // La versión de API con la que el destino serializa sus eventos. No se rechaza
  // por ella (los campos que se leen son estables), pero se avisa si difiere de
  // la fijada, para que el destino se cree con la misma.
  if (parsed && typeof parsed.api_version === "string" && parsed.api_version !== stripeAdapter.STRIPE_API_VERSION) {
    logPayment("webhook_api_version_differs", { event: parsed.api_version, pinned: stripeAdapter.STRIPE_API_VERSION });
  }
  const observed = stripeAdapter.normalizeEvent(parsed);
  // Un evento que no escuchamos se acepta con 200 y no se procesa: devolver
  // error haría que el proveedor lo reintentara para siempre sin motivo.
  if (!observed) return res.json({ received: true, handled: false });

  if (observed.kind === "audit_only") {
    // Reembolsos y disputas se REGISTRAN y no revocan nada por su cuenta. La
    // política de revocación es una decisión comercial que este ticket no
    // inventa; lo que sí hace es dejarla visible en vez de perderla.
    try {
      await flagPaymentAttention(observed);
    } catch (err) {
      console.error("payment attention flag failed", { message: err && err.message });
    }
    return res.json({ received: true, handled: true });
  }

  try {
    const result = await confirmPaymentAndGrant({ observed, eventId: observed.eventId });
    logPayment("webhook_processed", {
      type: observed.type, decision: result.decision,
      purchaseId: result.purchaseId || null, entitlement: result.entitlement || null,
      error: result.error || null,
    });
    if (result.error) {
      // El pago está cobrado en el proveedor y NO se pudo aplicar. La
      // transacción se deshizo entera, así que no hay nada a medias — pero
      // contestar 200 aquí le diría al proveedor "resuelto, no reintentes", y
      // entonces nadie volvería a intentarlo: alguien habría pagado y se
      // quedaría sin Plus hasta que un humano lo notara. Un 500 es lo que
      // mantiene vivo el reintento.
      logPayment("payment_requires_attention", {
        purchaseId: result.purchaseId || null, code: result.error,
      });
      return res.status(500).json({ error: "unapplied_payment" });
    }
    // 200 cuando el evento quedó resuelto, incluso si la decisión fue no
    // otorgar nada (importe que no cuadra, torneo viejo, reentrega): ésos ya
    // están correctamente decididos y reintentarlos no cambiaría el resultado.
    res.json({ received: true, handled: true });
  } catch (err) {
    console.error("webhook processing failed", { message: err && err.message });
    // Aquí sí conviene el reintento: falló la infraestructura, no el evento.
    res.status(500).json({ error: "server_error" });
  }
});

// Marca una anomalía económica sobre la compra correspondiente. No cambia el
// estado del pago ni toca el entitlement.
async function flagPaymentAttention(observed) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const store = await readPaymentIntents(client);
    const intent = paymentsDomain.locateIntent(store.purchases, observed);
    if (!intent) {
      await client.query("ROLLBACK");
      logPayment("attention_unknown_purchase", { type: observed.type });
      return;
    }
    const now = new Date().toISOString();
    const code = observed.attentionHint === "refunded"
      ? paymentsDomain.ATTENTION.REFUNDED : paymentsDomain.ATTENTION.DISPUTED;
    const purchases = store.purchases.map((p) => (p && p.id === intent.id
      ? { ...p, attention: { code, at: now, detail: observed.type }, updatedAt: now } : p));
    const audit = store.audit.slice();
    audit.push(paymentsDomain.buildPaymentAudit(
      { ...intent, attention: { code } }, observed.type, "unchanged", now));
    await putRow(PAYMENT_INTENTS_KEY, { ...store, purchases, audit: audit.slice(-1000) }, client);
    await client.query("COMMIT");
    logPayment("payment_requires_attention", { purchaseId: intent.id, code });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------- estado de una compra, con reconciliación acotada ----------
//
// La red de seguridad para cuando un webhook se pierde. El Admin vuelve del
// checkout, la pantalla pregunta por su compra, y si el proveedor dice que se
// cobró y nosotros todavía no lo sabíamos, se confirma aquí — sin soporte y
// sin un segundo cobro.
//
// Esto NO es "confiar en la URL de vuelta": la vuelta sólo aporta QUÉ compra
// mirar. Quien dice si se pagó es el proveedor, preguntado desde el servidor.
app.get("/api/quinielas/:slug/checkout/:purchaseId", rateLimit("checkout"), async (req, res) => {
  const { slug, purchaseId } = req.params;
  try {
    const meta = await getRow(`quiniela:${slug}:meta`);
    if (!meta) return res.status(404).json({ error: "not_found" });
    const { isAdminOrOwner } = computeRequesterIdentity(req, slug, meta);
    if (!isAdminOrOwner) return sendIfCredentialThrottled(req, res) || res.status(403).json({ error: "forbidden" });

    const store = await readPaymentIntents();
    let intent = paymentsDomain.findIntentById(store.purchases, purchaseId);
    // Una compra de OTRA quiniela no se describe aquí ni para decir que
    // existe: para este slug, sencillamente no está.
    if (!intent || intent.slug !== slug) return res.status(404).json({ error: "purchase_not_found" });

    // ======================================================================
    // CORRECTION 05 (P1-1) — un cobro conocido se recupera aunque el id de la
    // sesión nunca se haya guardado.
    //
    // Antes esta puerta exigía `intent.providerSessionId`, y ahí estaba el
    // agujero: si `attachProviderSession` falló, el usuario pagó y el webhook se
    // perdió, esta ruta no preguntaba NADA y la pantalla acababa diciendo "en
    // cuanto se confirme, Plus se activa solo" sin que existiera ninguna vía por
    // la que eso pudiera ocurrir. Un cobro real quedaba irrecuperable salvo
    // volviendo a comprar.
    //
    // Ahora, si no consta el id, se LOCALIZA. Y la vuelta del navegador puede
    // traer una pista que lo acelera, pero no decide nada: se verifica contra la
    // compra antes de adjuntarla. Este endpoint nunca crea una sesión — un GET
    // no vende.
    // ======================================================================
    if (intent.status === paymentsDomain.PURCHASE_STATUS.CREATED
      && paymentsReadiness().state === stripeAdapter.PAYMENTS_STATE.READY) {
      try {
        let observed = null;
        // Correction 07: esta ruta OTORGA, así que descubre siempre. Un id guardado
        // demuestra que QRACKS no creó otra sesión, no que no exista otra — y si la
        // que tiene el dinero es la hermana, confiar en el id guardado pierde el
        // cobro. El descubrimiento incluye siempre la guardada, así que preguntar
        // nunca puede perder de vista lo que ya se sabía.
        {
          const hint = readSessionHint(req.query && req.query.sess);
          const found = await locateSessionForPurchase(intent, hint);
          // Correction 06: varias sesiones para esta compra también aquí. No se
          // elige una; se resuelve el conjunto, y sólo si queda una verdad —el
          // cobro, con todo lo demás demostrado muerto— se reconcilia.
          let candidata = found.session || null;
          if (found.multiple) {
            const r = await resolveMultipleSessions(intent, found.multiple);
            candidata = (r.outcome === paymentsDomain.OPEN_INTENT.UNRESOLVED) ? null : (r.session || null);
            logPayment("reconcile_multiplicity", {
              purchaseId: intent.id, via: r.via, resuelto: !!candidata });
          }
          if (candidata) {
            observed = candidata;
            // Se adjunta la identidad que faltaba. Nunca reescribe una anterior. Y si
            // se vieron varias, se recuerdan todas; si sólo había una, se anota la
            // unicidad comprobada.
            await attachProviderSession(intent.id, {
              sessionId: observed.sessionId, url: observed.url || null,
            }, found.multiple
              ? { sessionIds: found.multiple.map((o) => o.sessionId) }
              : { verifiedAttempts: paymentsDomain.creationAttemptsOf(intent).length }).catch((err) => {
              logPayment("checkout_session_persist_failed", {
                slug, purchaseId: intent.id, message: err && err.message });
            });
            logPayment("reconcile_located_session", {
              purchaseId: intent.id, via: found.via, hinted: !!hint,
              multiple: !!found.multiple });
          } else {
            logPayment("reconcile_no_session", {
              purchaseId: intent.id, via: found.via, hinted: !!hint });
          }
        }
        if (observed) {
          // Quien decide si se cobró sigue siendo el mismo camino que el webhook,
          // con sus mismas comprobaciones de importe, moneda, torneo y quiniela.
          const result = await confirmPaymentAndGrant({ observed, eventId: null });
          logPayment("reconciled", { purchaseId: intent.id, decision: result.decision });
          const after = await readPaymentIntents();
          intent = paymentsDomain.findIntentById(after.purchases, purchaseId) || intent;
        }
      } catch (err) {
        // Reconciliar es un extra: si falla, se contesta con lo que se sabe.
        logPayment("reconcile_failed", { purchaseId, code: err && err.code, message: err && err.message });
      }
    }

    // MON-003: ¿ESTA compra es la que dio Plus al torneo actual? Se lee después
    // de reconciliar, de la fila de ahora.
    const idxAhora = await getRow("platform_index");
    const entryAhora = idxAhora && Array.isArray(idxAhora.quinielas)
      ? idxAhora.quinielas.find((q) => q.slug === slug) : null;
    res.json({
      ok: true,
      status: intent.status,
      // Que haga falta mirarlo es información del Admin; el detalle interno no.
      needsAttention: !!intent.attention,
      confirmedAt: intent.confirmedAt || null,
      plusApplied: intent.status === paymentsDomain.PURCHASE_STATUS.PAID
        && confirmedPurchaseIdOf(entryAhora) === intent.id,
    });
  } catch (err) {
    console.error("checkout status failed", { slug, message: err && err.message });
    res.status(500).json({ error: "server_error" });
  }
});

app.post("/api/platform/quinielas/:slug/settings", async (req, res) => {
  const providedPlatformAuth = req.get("x-qracks-platform-auth") || "";
  const platformHash = await getPlatformHash();
  if (!checkPlatformCredential(req, providedPlatformAuth, platformHash)) {
    if (sendIfCredentialThrottled(req, res)) return;
    return res.status(403).json({ error: "unauthorized" });
  }
  const body = req.body || {};
  const wantsName = typeof body.name === "string" && body.name.trim() !== "";
  const wantsPassword = typeof body.ownerPassword === "string" && body.ownerPassword.trim() !== "";
  // customJornadaLimit is gone with the rest of the legacy cobro model: it
  // was the per-quiniela version of the "jornadas gratis" threshold and fed
  // nothing but the client-side gate that has been removed. Giving one
  // quiniela a different round budget is a MANUAL_GRANT now, which
  // enforcement actually reads.
  if (!wantsName && !wantsPassword) return res.status(400).json({ error: "invalid_params" });

  const metaKey = `quiniela:${req.params.slug}:meta`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Lock order: platform_index first, then the meta row — the same order
    // create-quiniela and the quiniela-meta branch already use.
    const idx = await getRowLocked("platform_index", client);
    const entry = idx && Array.isArray(idx.quinielas)
      ? idx.quinielas.find((q) => q.slug === req.params.slug)
      : null;
    const meta = await getRowLocked(metaKey, client);
    if (!entry || !meta) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "not_found" });
    }

    const result = applyQuinielaSettings({
      index: idx, meta, slug: req.params.slug,
      name: wantsName ? body.name.trim().slice(0, 120) : null,
      hashedOwnerPassword: wantsPassword ? hashUnlessUnchanged(body.ownerPassword.trim(), meta.settings && meta.settings.ownerPassword) : null,
    });
    if (!result.ok) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: result.error });
    }
    // Both rows in the SAME transaction: either both changes land or neither
    // does.
    // HOTFIX-001: this path never touches the board, and stamping against the
    // row read under lock is what proves it — a revision that moved here would
    // mean something changed that nobody asked to change.
    await putRow(metaKey, stampRoundsRevision(result.meta, meta), client);
    await putRow("platform_index", result.index, client);
    await client.query("COMMIT");
    res.json({ ok: true, indexVersion: result.index.version });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("platform quiniela settings failed", err);
    res.status(500).json({ error: "server_error" });
  } finally {
    client.release();
  }
});

// ---------- Reglas de liguilla: configurarlas y corregirlas ----------
//
// Cualquier ADMIN VIGENTE de ESTA quiniela, con su propio acceso: la
// contraseña de administrador, su sesión de admin o su PIN de admin (atado a
// su participante). No hace falta ser el creador. También el nivel
// plataforma, como en el resto de la meta. Un admin revocado, un
// participante, otra quiniela o nada: 403 liguilla_admin_required.
//
// Antes de que la liguilla quede fija (sin candado en el torneo en curso):
// guarda la configuración (liguillaRules.configureLiguillaRules). Fijada:
// corrige los puntos (correctLiguillaRules) sin cambiar la forma de
// pronosticar. En los dos casos contra la fila leída bajo bloqueo y contra las
// reglas que el admin veía (`expected`): si otro las cambió en medio, 409 con
// las vigentes y no cambia nada. Todo se guarda en UNA escritura de la meta:
// configuración, candado, copia de cada jornada de liguilla publicada del
// torneo en curso y su registro (`liguillaRulesHistory`: quién, con qué
// acceso, cuándo, de qué a qué). Pronósticos, resultados y fase regular no se
// tocan, y ninguna captura cerrada se reabre.
function liguillaRulesActor(req, slug, value) {
  const participants = Array.isArray(value && value.participants) ? value.participants : [];
  const session = readSessionFromCookie(req, slug);
  const sessionAdmin = session
    ? participants.find((x) => x && x.id === session.participantId && x.isAdmin && session.pinFp === pinFingerprint(x.pin))
    : null;
  if (headerIsOwnerPassword(req, slug, value)) {
    return { participantId: sessionAdmin ? sessionAdmin.id : null, via: "admin_password" };
  }
  const bound = boundParticipantId(req);
  const provided = req.get("x-qracks-auth") || "";
  if (bound && provided) {
    const p = participants.find((x) => x && x.id === bound);
    if (p && p.isAdmin && p.pin && checkCredential(req, slug, p.id, provided, p.pin)) {
      return { participantId: p.id, via: "admin_pin" };
    }
  }
  if (sessionAdmin) return { participantId: sessionAdmin.id, via: "admin_session" };
  return null;
}
app.post("/api/quinielas/:slug/liguilla/rules", rateLimit("liguilla-rules"), async (req, res) => {
  const slug = req.params.slug;
  const metaKey = `quiniela:${slug}:meta`;
  const body = req.body || {};
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // platform_index primero y luego la meta, como el resto de rutas que
    // necesitan las dos.
    const platformIdx = await getRowLocked("platform_index", client);
    const value = await getRowLocked(metaKey, client);
    if (!value || value.migratedTo) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "not_found" });
    }
    let actor = liguillaRulesActor(req, slug, value);
    // El nivel plataforma conserva lo que ya podía hacer (antes, por el
    // guardado general de la meta): queda registrado como tal.
    const platformAuth = req.get("x-qracks-platform-auth") || "";
    if (!actor && platformAuth && checkPlatformCredential(req, platformAuth, await getPlatformHash())) {
      actor = { participantId: null, via: "platform" };
    }
    if (!actor) {
      await client.query("ROLLBACK");
      if (sendIfCredentialThrottled(req, res)) return;
      return res.status(403).json({ error: "liguilla_admin_required" });
    }
    const entry = platformIdx && Array.isArray(platformIdx.quinielas)
      ? platformIdx.quinielas.find((q) => q.slug === slug) : null;
    const scopeId = entry && entry.tournamentScope ? entry.tournamentScope.id : null;
    const consumed = scopeId ? tournamentScope.readConsumedByScope(entry)[scopeId] : null;
    const locked = !!liguillaRules.lockFor(value.liguillaLocks, scopeId || liguillaRules.LEGACY_SCOPE);
    const nowIso = new Date().toISOString();
    const result = locked
      ? liguillaRules.correctLiguillaRules({
        value, scopeId,
        scopeRoundIds: Array.isArray(consumed) ? new Set(consumed.map(String)) : null,
        expected: body.expected, next: body.rules, actor, nowIso,
      })
      : liguillaRules.configureLiguillaRules({ value, scopeId, expected: body.expected, next: body.rules, actor, nowIso });
    if (!result.ok) {
      await client.query("ROLLBACK");
      const { ok, status, ...rest } = result;
      return res.status(status).json(rest);
    }
    const storedAfterLiguillaRules = stampMetaWrite(result.value, value);
    await putRow(metaKey, storedAfterLiguillaRules, client);
    await client.query("COMMIT");
    console.log(locked ? "liguilla_rules_corrected" : "liguilla_rules_configured", { slug, scopeId, via: actor.via, from: result.entry.from, to: result.entry.to, rounds: result.entry.rounds.length });
    res.json({ ok: true, mode: locked ? "correct" : "configure", rules: result.entry.to, rounds: result.entry.rounds.length, roundsRevision: storedAfterLiguillaRules.roundsRevision });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("liguilla rules save failed", { slug, message: err.message });
    res.status(500).json({ error: "server_error" });
  } finally {
    client.release();
  }
});

// Simple health check (also useful for uptime pingers to avoid free-tier sleep)
app.get("/api/health", (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

// ---------- Sports data (DATA-001) ----------
// Replaces the old flow where the browser called TheSportsDB directly with
// the public free key "123" (public/index.html's fetchSportsdbSeason, now
// removed — see DATA-001). That endpoint truncated to 15 events regardless
// of season size, so any jornada past the first 1-2 rounds silently
// couldn't be auto-detected. This endpoint calls TheSportsDB V2 server-side
// (key never reaches the browser — see providers/theSportsDbAdapter.js) via
// SportsDataProvider, which does not truncate.
//
// Never returns raw provider JSON to the client — only normalized
// suggestions (or a reliability state) per DATA-001 §5/§11.

// AUTO-004: Sports Data Reliability / Observability. Everything the
// provider layer already computes (RELIABILITY_STATES) was being
// calculated, logged, and immediately discarded — this is the one place
// that persists the LATEST outcome of the only two operations that talk
// to TheSportsDB (competition_sync, automatic_results), reusing the
// existing `kv` table as a single singleton row. No new table, no
// scheduler, no polling.
//
// Deliberately excludes competition_not_supported from ever updating this
// row: a specific quiniela's league/season not being supported is a
// per-quiniela configuration fact, not a signal about whether the
// provider itself is reachable — see the ticket's explicit warning
// against marking global Sports Data health as ERROR just because one
// quiniela asked for an unsupported competition. The caller simply never
// invokes this function for that reliabilityState.
//
// Deliberately never throws and never blocks its caller on failure:
// observability must stay strictly secondary to the actual Sports Data
// operation. A DB hiccup writing this row must never turn an otherwise-
// successful Competition Sync/Automatic Results call into a visible error
// for the Admin (see CASE L in the ticket) — the read-then-write below can
// itself fail for any reason and the catch swallows it, logging only.
//
// Read-then-write (not a single atomic UPSERT): given this is a
// low-frequency, admin-triggered action (not high-concurrency background
// traffic), the tiny race window this leaves is an accepted, documented
// tradeoff in exchange for code that's simple to read and simple to test
// deterministically — matching the ticket's own preference for the
// smallest solution over a more sophisticated one.
async function recordSportsDataHealth({ operation, outcome, reliabilityState, statusCode }) {
  try {
    const existingRow = await pool.query("SELECT value FROM kv WHERE key = 'sports_data_health'");
    const prev = (existingRow.rows[0] && existingRow.rows[0].value) || {};
    const next = nextSportsDataHealth(prev, { operation, outcome, reliabilityState, statusCode });
    await pool.query(
      `INSERT INTO kv (key, value, updated_at) VALUES ('sports_data_health', $1::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = now()`,
      [JSON.stringify(next)]
    );
  } catch (err) {
    console.error("recordSportsDataHealth failed (non-fatal, ignored)", err.message);
  }
}

// DATA-004. Qué proveedor usa una quiniela. Opt-in EXPLÍCITO: sin el campo, es
// TheSportsDB, que es lo que hay hoy en producción. Ninguna quiniela existente
// cambia de comportamiento por este ticket, y ninguna heurística decide esto
// por su cuenta — un nombre de liga o de temporada nunca elige proveedor.
const SUPPORTED_PROVIDERS = Object.freeze(["thesportsdb", "sportmonks"]);
function providerOf(meta) {
  const p = meta && meta.settings && meta.settings.provider;
  return SUPPORTED_PROVIDERS.includes(p) ? p : "thesportsdb";
}

// AUTO-002 (bulk validation round): shared by both the single-round and
// whole-quiniela endpoints below, so "search this one round" and "search
// every pending round" produce identical suggestions from identical logic —
// no duplicated matching rules to drift apart.
function buildRoundSuggestions(round, events) {
  const suggestions = [];
  // Partidos encontrados en el proveedor para los que NO se pudo determinar un
  // 1X2 reglamentario. Se devuelven junto a las sugerencias para que el Admin
  // sepa que existen en vez de verlos simplemente ausentes.
  const unscorable = [];
  for (const match of round.matches || []) {
    // QA Correction 02: la identidad de un partido es `provider + id`. El
    // proveedor sale del partido, y si es heredado, de la jornada que lo
    // importó. Sin él no hay camino rápido por id — que es justo lo que impide
    // que un evento de un proveedor conteste por el partido de otro.
    const matchProvider = match.externalProvider || round.provider || null;
    const hit = sportsDataProvider.findMatchingEvent(events, match, round.deadline, matchProvider);
    if (!hit) continue;
    // Un evento sin los dos participantes no puede orientarse, y desestructurar
    // a ciegas tiraba la ruta entera —y con ella el autocompletado de los demás
    // partidos de la jornada— por un solo payload raro.
    const parts = Array.isArray(hit.participants) ? hit.participants : [];
    const [home, away] = parts;
    // QA Correction 03. Quién jugó de local decide si un partido con ganador se
    // sugiere como "A" o como "B" — es decir, decide quién cobra. Sale de los
    // ids de equipo del proveedor cuando existen, y sólo de los nombres cuando
    // no hay otra cosa; si no se puede demostrar, no se sugiere nada. Antes era
    // UNA comparación difusa de nombres cuyo "no casó" significaba lo mismo que
    // "casó al revés", así que un nombre distinto invertía el resultado en
    // silencio.
    const straight = sportsDataProvider.resolveOrientation(match, home, away);
    // DATA-004C. El 1X2 sale EXCLUSIVAMENTE del marcador de tiempo
    // reglamentario, y de ninguna otra cosa. Antes salía de hit.score sin
    // mirar el estado, así que un partido terminado en prórroga o penales
    // producía una sugerencia plausible y equivocada (riesgo R8 de DATA-004A).
    // Sin marcador reglamentario NO se sugiere nada: el Admin lo captura. Falla
    // cerrado, que en un producto que reparte dinero es la única opción.
    // Liguilla: se califica el marcador final SIN la tanda. Sólo se sugiere
    // cuando está demostrado (scoreContract.finalWithoutShootout: terminó en
    // los 90, sin prórroga ni penales). Con prórroga o penales no se sugiere
    // nada y el Admin captura a mano, también el 1X2.
    const liguilla = round.stage === "liguilla";
    const base = liguilla ? hit.finalWithoutShootout : hit.regulationScore;
    const result = liguilla
      ? outcomeFromRegulation(hit.finalWithoutShootout, straight)
      : outcomeFromRegulation(hit.regulationScore, straight);
    if (!result) {
      // No desaparece en silencio: se dice que se vio el partido y por qué no
      // se pudo proponer resultado.
      unscorable.push({
        matchId: match.id,
        externalEventId: hit.externalEventId,
        // La orientación se reporta aparte del marcador: "no sé quién jugó de
        // local" y "el proveedor no dio marcador reglamentario" son dos motivos
        // distintos y llevan al Admin a mirar cosas distintas.
        reason: straight === null
          ? "orientation_not_proven"
          : (liguilla && hit.regulationScore && !hit.finalWithoutShootout)
            ? "extra_time_or_penalties"
            : (hit.scoreReasons && hit.scoreReasons[0]) || "regulation_not_proven",
        providerStatus: hit.providerStatus || null,
      });
      continue;
    }
    suggestions.push({
      matchId: match.id,
      externalEventId: hit.externalEventId,
      // Se muestra el marcador de regulación, que es el que explica el 1X2
      // sugerido. Enseñar el final junto a un resultado derivado del
      // reglamentario haría que la sugerencia pareciera un error.
      score: `${base.home}-${base.away}`,
      // Liguilla con marcador: los goles orientados al tablero (a = teamA).
      ...(liguilla ? { goals: straight ? { a: base.home, b: base.away } : { a: base.away, b: base.home } } : {}),
      finalScore: hit.score ? `${hit.score.home}-${hit.score.away}` : null,
      result,
      date: hit.dateTime,
    });
  }
  return { suggestions, unscorable };
}

app.get("/api/quinielas/:slug/rounds/:roundId/sports-results", rateLimit("sports-results"), async (req, res) => {
  const { slug, roundId } = req.params;
  const metaKey = `quiniela:${slug}:meta`;
  const meta = await getRow(metaKey);
  if (!meta) return res.status(404).json({ error: "not_found" });

  const { isAdminOrOwner } = computeRequesterIdentity(req, slug, meta);
  if (!isAdminOrOwner) return sendIfCredentialThrottled(req, res) || res.status(403).json({ error: "forbidden" });

  const round = (meta.rounds || []).find((r) => r.id === roundId);
  if (!round) return res.status(404).json({ error: "round_not_found" });

  // AUTO-002: 0 requests to TheSportsDB when there's nothing worth asking
  // about — an unpublished round, one still open (deadline hasn't passed),
  // or one whose results QRACKS already has (resultsPublished:true is the
  // source of truth from that point on; TheSportsDB is never consulted
  // again for it). Legacy rounds (published === undefined) are eligible
  // exactly like published:true, same compatibility rule as everywhere else.
  if (!isRoundEligibleForAutoResults(round)) {
    return res.json({ ok: true, reliabilityState: null, suggestions: [] });
  }

  const externalLeagueId = meta.settings && meta.settings.sportsdbLeagueId;
  const season = (meta.settings && meta.settings.sportsdbSeason) || currentDefaultSeason();
  if (!externalLeagueId) {
    // No league configured for this quiniela — not a provider failure, just
    // nothing to look up. Manual capture is unaffected either way.
    return res.json({ ok: true, reliabilityState: "competition_not_supported", suggestions: [] });
  }

  try {
    const events = await sportsDataProvider.getSeasonEvents({
      provider: providerOf(meta),
      externalLeagueId,
      season,
    });
    recordSportsDataHealth({ operation: "automatic_results", outcome: "success" });
    // DATA-004C §G. `suggestions` mantiene EXACTAMENTE la forma que el
    // frontend ya consume (un array). `unscorable` es aditivo: los partidos
    // que sí se encontraron pero cuyo 1X2 reglamentario no se pudo determinar,
    // para que no parezcan simplemente ausentes.
    const built = buildRoundSuggestions(round, events);
    res.json({ ok: true, reliabilityState: null, suggestions: built.suggestions, unscorable: built.unscorable });
  } catch (err) {
    const reliabilityState = err instanceof ProviderError ? err.reliabilityState : "provider_invalid_response";
    if (reliabilityState !== "competition_not_supported") {
      recordSportsDataHealth({
        operation: "automatic_results", outcome: "failure", reliabilityState,
        statusCode: err instanceof ProviderError ? err.meta && err.meta.status : null,
      });
    }
    // Diagnostic context only — never the API key, never raw response bodies
    // that might contain it, never anything the organizer typed. This is the
    // observability DATA-001 was missing: a future truncation or outage
    // shows up here with enough context to diagnose it without an organizer
    // having to report "no aparecen resultados" first.
    console.error("sports-results provider failure", {
      slug,
      roundId,
      externalLeagueId,
      season,
      reliabilityState,
      message: err.message,
    });
    res.json({ ok: false, reliabilityState, suggestions: [] });
  }
});

// AUTO-002 (bulk validation round): "Buscar resultados automáticos" without
// making the admin visit every closed-but-pending round one at a time.
// Computes eligibility for EVERY round up front, then — if there's at least
// one eligible round — makes exactly ONE SportsDataProvider.getSeasonEvents()
// call (subject to its existing provider+league+season cache) and reuses
// those same events to build suggestions for every eligible round. Ineligible
// rounds (unpublished, still open, or already resultsPublished) are never
// touched, never counted against the provider. This is purely additive: the
// single-round endpoint above is untouched and still works exactly as
// before as a fallback for searching one round on its own.
app.get("/api/quinielas/:slug/sports-results", rateLimit("sports-results"), async (req, res) => {
  const { slug } = req.params;
  const metaKey = `quiniela:${slug}:meta`;
  const meta = await getRow(metaKey);
  if (!meta) return res.status(404).json({ error: "not_found" });

  const { isAdminOrOwner } = computeRequesterIdentity(req, slug, meta);
  if (!isAdminOrOwner) return sendIfCredentialThrottled(req, res) || res.status(403).json({ error: "forbidden" });

  const eligibleRounds = (meta.rounds || []).filter((r) => isRoundEligibleForAutoResults(r));
  if (!eligibleRounds.length) {
    // Nothing pending — 0 provider calls, same principle as the per-round endpoint.
    return res.json({ ok: true, reliabilityState: null, results: {} });
  }

  const externalLeagueId = meta.settings && meta.settings.sportsdbLeagueId;
  const season = (meta.settings && meta.settings.sportsdbSeason) || currentDefaultSeason();
  if (!externalLeagueId) {
    return res.json({ ok: true, reliabilityState: "competition_not_supported", results: {} });
  }

  try {
    const events = await sportsDataProvider.getSeasonEvents({
      provider: providerOf(meta),
      externalLeagueId,
      season,
    });
    recordSportsDataHealth({ operation: "automatic_results", outcome: "success" });
    // Misma regla que arriba: `results[roundId]` sigue siendo el array de
    // sugerencias que el frontend ya lee, y lo no puntuable viaja aparte.
    const results = {};
    const unscorable = {};
    for (const round of eligibleRounds) {
      const built = buildRoundSuggestions(round, events);
      results[round.id] = built.suggestions;
      if (built.unscorable.length) unscorable[round.id] = built.unscorable;
    }
    res.json({ ok: true, reliabilityState: null, results, unscorable });
  } catch (err) {
    const reliabilityState = err instanceof ProviderError ? err.reliabilityState : "provider_invalid_response";
    if (reliabilityState !== "competition_not_supported") {
      recordSportsDataHealth({
        operation: "automatic_results", outcome: "failure", reliabilityState,
        statusCode: err instanceof ProviderError ? err.meta && err.meta.status : null,
      });
    }
    console.error("sports-results (bulk) provider failure", {
      slug,
      externalLeagueId,
      season,
      reliabilityState,
      message: err.message,
    });
    // Fail-safe: never touches meta.rounds — this endpoint is read-only,
    // same as the single-round one. Existing results are never at risk.
    res.json({ ok: false, reliabilityState, results: {} });
  }
});

// ---------- AUTO-001: Competition Sync ----------
// Deliberately a SEPARATE endpoint from /api/create-quiniela, called by the
// frontend only after quiniela creation already succeeded — never embedded
// inside create-quiniela's own transaction (see AUTO-001 diagnostic §10):
// a provider call inside that transaction would let a TheSportsDB hiccup
// fail the quiniela creation itself, which must never happen.
//
// Fail-safe (§20): any provider failure rolls back and writes NOTHING —
// never partial rounds, never touches existing data. Idempotent (§9): a
// round already imported from this provider (matched by externalRoundId)
// is never recreated, never modified — re-running this is always safe and
// purely additive. Rounds come out with published:false — see §14/§15 for
// where publishing and participant visibility are handled.
app.post("/api/quinielas/:slug/sync-competition", rateLimit("sync-competition"), async (req, res) => {
  const { slug } = req.params;
  const metaKey = `quiniela:${slug}:meta`;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // MON-001D: platform_index is locked FIRST, before this quiniela's own
    // meta row — the SAME order already used by POST /api/kv/:key's
    // quiniela-meta branch and POST /api/self-register (MON-001B/C).
    // Before this ticket, sync-competition locked only metaKey; adding the
    // entitlement read in the opposite order would have introduced a real
    // deadlock risk against those two paths.
    const platformIdx = await getRowLocked("platform_index", client);
    const meta = await getRowLocked(metaKey, client);
    if (!meta) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "not_found" });
    }

    const { isAdminOrOwner } = computeRequesterIdentity(req, slug, meta);
    if (!isAdminOrOwner) {
      await client.query("ROLLBACK");
      if (sendIfCredentialThrottled(req, res)) return;
      return res.status(403).json({ error: "forbidden" });
    }

    const externalLeagueId = meta.settings && meta.settings.sportsdbLeagueId;
    const season = (meta.settings && meta.settings.sportsdbSeason) || currentDefaultSeason();
    if (!externalLeagueId) {
      // No competition configured for this quiniela — not a provider
      // failure, just nothing to import. Manual creation is unaffected.
      console.log("sync-competition: no league configured", { slug });
      await client.query("ROLLBACK");
      return res.json({ ok: true, reliabilityState: "competition_not_supported", createdRounds: 0, createdMatches: 0, skippedEvents: 0, eventsFetched: 0, distinctProviderRounds: 0 });
    }

    // MON-001D: competition binding enforcement — the real backend guard
    // that stops one quiniela (and one Plus purchase) from being reused
    // for a second tournament. The requested identity is derived from the
    // league+season THIS request would import, and compared against the
    // identity the quiniela's entitlement is bound to (platform_index,
    // platform-tier — not owner-writable). A mismatch is refused before
    // the provider is even called, so no data is fetched, imported, or
    // partially written for the wrong tournament.
    const requestedIdentity = computeCompetitionIdentity(externalLeagueId, season);
    const bindingEntry = platformIdx && Array.isArray(platformIdx.quinielas)
      ? platformIdx.quinielas.find((q) => q.slug === slug)
      : null;
    if (!bindingEntry) {
      // MON-002B: same fail-closed rule the two write paths already applied.
      // A real per-slug quiniela with no platform_index entry is a data
      // integrity problem, and letting the import proceed unbound would hand
      // it a tournament with no commercial identity attached at all.
      console.error("sync-competition blocked: no platform_index entry", { slug });
      await client.query("ROLLBACK");
      return res.status(402).json({ error: "entitlement_unavailable", createdRounds: 0, createdMatches: 0, skippedEvents: 0 });
    }
    let indexTouched = false;
    {
      const binding = evaluateCompetitionBinding(bindingEntry.entitlement, requestedIdentity);
      if (binding.violation) {
        await client.query("ROLLBACK");
        console.error("sync-competition blocked by competition binding", {
          slug, requestedIdentity, boundIdentity: binding.boundIdentity, reason: binding.reason,
        });
        return res.status(402).json({
          error: binding.reason,
          boundIdentity: binding.boundIdentity || null,
          requestedIdentity: requestedIdentity || null,
          createdRounds: 0, createdMatches: 0, skippedEvents: 0,
        });
      }
      // Not yet bound (a quiniela created without a league that has just
      // selected one, or one created before this ticket): adopt this
      // tournament now, forward-looking. Any manual rounds already played
      // keep their consumed lifecycle — adoption never refunds, resets, or
      // deletes anything (MON-001D §8).
      if (binding.adopt) {
        bindingEntry.entitlement.competitionIdentity = binding.identity;
        bindingEntry.entitlementHistory = bindingEntry.entitlementHistory || [];
        bindingEntry.entitlementHistory.push({
          action: "competition_bound", at: new Date().toISOString(),
          competitionIdentity: binding.identity, source: "sync_competition",
        });
        indexTouched = true;
      }

      // MON-002C: record WHICH competition the current cycle is playing, on
      // the scope's metadata. This is labelling only — the scope id does not
      // move, because a scope only ever changes when an Admin starts a new
      // tournament. That is exactly why binding a league to a cycle cannot
      // hand the cycle a different tournament's coverage.
      const scope = bindingEntry.tournamentScope;
      if (scope) {
        const refs = scope.providerRefs || {};
        if (refs.competitionId !== String(externalLeagueId) || refs.seasonId !== season) {
          scope.providerRefs = {
            ...refs,
            provider: providerOf(meta),
            competitionId: String(externalLeagueId),
            seasonId: season,
          };
          indexTouched = true;
        }
        // The provider wired into this path declares no finished signal, so
        // the honest answer about whether the tournament is over is "we do
        // not know" — never inferred from how many events came back.
        const canSignalFinish = false;
        const nextLifecycle = tournamentScope.resolveLifecycle(scope, { providerCanSignalFinish: canSignalFinish });
        if (nextLifecycle !== scope.lifecycle) {
          scope.lifecycle = nextLifecycle;
          indexTouched = true;
        }
      }
      if (indexTouched) await putRow("platform_index", platformIdx, client);
    }

    const syncProvider = providerOf(meta);
    let events;
    try {
      events = await sportsDataProvider.getSeasonEvents({ provider: syncProvider, externalLeagueId, season });
    } catch (err) {
      await client.query("ROLLBACK"); // fail-safe: no partial writes on provider failure
      const reliabilityState = err instanceof ProviderError ? err.reliabilityState : "provider_invalid_response";
      if (reliabilityState !== "competition_not_supported") {
        recordSportsDataHealth({
          operation: "competition_sync", outcome: "failure", reliabilityState,
          statusCode: err instanceof ProviderError ? err.meta && err.meta.status : null,
        });
      }
      console.error("sync-competition provider failure", {
        slug, externalLeagueId, season, reliabilityState, message: err.message,
      });
      return res.json({ ok: false, reliabilityState, createdRounds: 0, createdMatches: 0, skippedEvents: 0 });
    }
    recordSportsDataHealth({ operation: "competition_sync", outcome: "success" });

    // All grouping/idempotency/deadline-seeding decisions live in
    // competitionSync.js (pure, unit-tested) — this endpoint only assigns
    // ids (storage concern) and persists.
    const plan = planCompetitionSync({
      existingRounds: meta.rounds || [],
      existingStaged: meta.stagedFixtures || [],
      events,
      provider: syncProvider,
    });
    const { newRounds: plannedRounds, skippedEvents, matchUpdates, matchAdditions, stagedUpdates, diagnostics } = plan;
    const newRounds = plannedRounds.map((r) => ({
      id: "r_" + crypto.randomBytes(5).toString("hex"),
      ...r,
      // MON-001D: record which tournament each imported round belongs to.
      // Purely additive and audit-oriented -- enforcement itself is the
      // binding check above, never this field (which lives in
      // owner-writable meta and therefore can never be trusted as an
      // authority). It makes "are these rounds all from one tournament?"
      // answerable after the fact without re-querying the provider.
      competitionIdentity: requestedIdentity,
      matches: r.matches.map((m) => ({ id: "m_" + crypto.randomBytes(5).toString("hex"), ...m })),
    }));

    // AUTO-001.1 production bug fix: always-on diagnostics, not just on
    // failure. createdRounds:0 is ambiguous on its own — it can mean
    // "genuinely everything already imported" OR "the provider returned
    // nothing usable for this league+season" OR "every event collided with
    // an existing round number". These two numbers (how many events came
    // back at all, and how many distinct rounds they represent) are what
    // let that be told apart after the fact, without guessing — see
    // AUTO-001.1 §4 in the ticket that requested this.
    const distinctProviderRounds = new Set(events.map((e) => e.round).filter((r) => r != null)).size;
    const existingRoundCountBefore = (meta.rounds || []).length;

    // HOTFIX-001. El tablero ANTES del import, tomado de la fila leída bajo
    // lock, para que la revisión avance exactamente una vez y por exactamente
    // el cambio que este import hizo. Se captura antes de tocar nada.
    const boardBeforeImport = { rounds: meta.rounds, roundsRevision: storedRoundsRevision(meta) };
    let metaTouched = false;

    // DATA-004C §C — UPDATE PATH. Un fixture ya importado se ACTUALIZA, no se
    // duplica ni se ignora: es lo que permite que un cruce TBD acabe teniendo
    // equipos. La actualización es campo a campo y sólo sobre campos del
    // proveedor; `results`, `resultsPublished`, `published`, `deadline` y los
    // ids internos son de QRACKS y no se tocan nunca. Reemplazar el objeto
    // entero es como se borra el trabajo del Admin sin querer.
    let updatedMatches = 0;
    if (matchUpdates.length) {
      const roundById = new Map((meta.rounds || []).map((r) => [r && r.id, r]));
      for (const upd of matchUpdates) {
        const round = roundById.get(upd.roundId);
        if (!round) continue;
        const match = (round.matches || []).find((m) => m && m.id === upd.matchId);
        if (!match) continue;
        Object.assign(match, upd.changes);
        updatedMatches += 1;
      }
      if (updatedMatches) metaTouched = true;
    }

    // DATA-004 Paso C. Un partido que llega después y pertenece a una jornada
    // que YA existe se añade a ella, no funda una segunda. El planificador ya
    // decidió que es seguro (una jornada con resultados publicados o con la
    // votación cerrada nunca llega hasta aquí); esto sólo le pone el id interno
    // y lo guarda.
    let addedMatches = 0;
    if (matchAdditions.length) {
      const roundById = new Map((meta.rounds || []).map((r) => [r && r.id, r]));
      for (const add of matchAdditions) {
        const round = roundById.get(add.roundId);
        if (!round || !Array.isArray(round.matches)) continue;
        // QA Correction 03. Por IDENTIDAD COMPLETA, no por id a secas. Con el id
        // solo, un partido de Sportmonks con el mismo número que uno de
        // TheSportsDB ya presente en la jornada se descartaba aquí — en
        // silencio, y sin quedar en ninguna otra parte. La identidad es
        // `provider + id` también para decidir si algo ya está.
        const addKey = identityKey(add.match.externalProvider, add.match.externalEventId);
        // Sin `addKey` NO se deduplica: `null === null` habría hecho que
        // cualquier partido sin identidad demostrable ya presente se tragara la
        // adición, y el partido desaparecería sin quedar en ninguna otra parte.
        if (addKey && round.matches.some((m) => m && identityKey(m.externalProvider || round.provider, m.externalEventId) === addKey)) continue;
        round.matches.push({ id: "m_" + crypto.randomBytes(5).toString("hex"), ...add.match });
        addedMatches += 1;
      }
      if (addedMatches) metaTouched = true;
    }

    // DATA-004C §B — fixtures sin ronda. Se CONSERVAN, no se descartan. No se
    // convierten en jornada aquí: inventarles un número para que quepan en el
    // schema actual falsearía la semántica del dominio. La integración con la
    // UI es DATA-004D; lo que este ticket garantiza es que llegan enteros y no
    // se pierden por el camino.
    let stagedCreated = 0;
    let stagedUpdated = 0;
    if (plan.stagedFixtures.length || stagedUpdates.length || plan.promotedStagedIds.length || (meta.stagedFixtures || []).length) {
      const staged = Array.isArray(meta.stagedFixtures) ? [...meta.stagedFixtures] : [];
      // QA Correction 03: indexado por IDENTIDAD COMPLETA. Con el id a secas,
      // un pendiente de Sportmonks con el mismo número que uno de TheSportsDB
      // se perdía sin dejar rastro.
      const byId = new Map();
      staged.forEach((f, i) => {
        // Los pendientes sin identidad completa NO entran al índice: una clave
        // nula agruparía a todos bajo la misma entrada y una actualización
        // acabaría escrita sobre el fixture equivocado.
        const k = identityKey(f && f.provider, f && f.providerFixtureId);
        if (k && !byId.has(k)) byId.set(k, i);
      });
      for (const upd of stagedUpdates) {
        const at = byId.get(upd.identityKey || identityKey(upd.provider, upd.providerFixtureId));
        if (at == null) continue;   // nada que actualizar sin identidad demostrable
        staged[at] = { ...staged[at], ...upd.changes };
        stagedUpdated += 1;
      }
      for (const fx of plan.stagedFixtures) {
        const key = identityKey(fx.provider, fx.providerFixtureId);
        if (!key || byId.has(key)) continue;   // idempotente por identidad completa
        byId.set(key, staged.length);
        staged.push(fx);
        stagedCreated += 1;
      }
      // Un fixture que ya vive en una jornada no puede seguir además en
      // staging: sería la misma identidad en dos sitios, y el que quedara
      // huérfano no se actualizaría nunca más. `promotedStagedIds` son los que
      // acaban de colocarse en una jornada en ESTE mismo sync.
      const inRounds = new Set(plan.promotedStagedIds.filter(Boolean).map(String));
      for (const r of (meta.rounds || [])) {
        for (const m of (r && r.matches) || []) {
          const k = identityKey(m && (m.externalProvider || r.provider), m && m.externalEventId);
          if (k) inRounds.add(k);
        }
      }
      const deduped = staged.filter((f) => {
        const k = identityKey(f && f.provider, f && f.providerFixtureId);
        // Un pendiente sin identidad completa se conserva: no se puede
        // demostrar que sea el mismo que ninguno del tablero.
        return !k || !inRounds.has(k);
      });
      const stagedDropped = staged.length - deduped.length;
      if (stagedCreated || stagedUpdated || stagedDropped) {
        meta.stagedFixtures = deduped;
        metaTouched = true;
      }
    }

    if (newRounds.length) {
      meta.rounds = [...(meta.rounds || []), ...newRounds].sort((a, b) => (Number(a.number) || 0) - (Number(b.number) || 0));
      metaTouched = true;
    }
    if (metaTouched) {
      await putRow(metaKey, stampRoundsRevision(meta, boardBeforeImport), client);
    }

    // AUTO-001.1: diagnóstico siempre, no sólo al fallar. createdRounds:0 es
    // ambiguo por sí solo. DATA-004C añade lo que el sync hizo además de crear
    // jornadas — actualizar partidos ya conocidos y conservar fixtures sin
    // ronda — porque un sync que "no creó nada" pero actualizó doce cruces TBD
    // no es lo mismo que uno que no hizo nada.
    console.log("sync-competition diagnostics", {
      slug, externalLeagueId, season,
      eventsFetched: events.length,
      distinctProviderRounds,
      existingRoundCount: existingRoundCountBefore,
      createdRounds: newRounds.length,
      skippedEvents,
      updatedMatches,
      addedMatches,
      stagedCreated,
      stagedUpdated,
      promoted: plan.promotedStagedIds.length,
      diagnostics,
    });

    await client.query("COMMIT");
    res.json({
      ok: true,
      reliabilityState: null,
      createdRounds: newRounds.length,
      createdMatches: newRounds.reduce((n, r) => n + r.matches.length, 0),
      skippedEvents,
      // Exposed so the frontend can tell "genuinely fully imported" (we got
      // a real calendar back, nothing new in it) apart from "the provider
      // call succeeded technically but returned no usable calendar data at
      // all" (season/league mismatch, empty response, etc.) — see the UI
      // fix below. Not sensitive: just counts, no provider payload.
      eventsFetched: events.length,
      distinctProviderRounds,
      // DATA-004C §G — nada desaparece en silencio. Estos son los fixtures que
      // el sync tocó de otra forma que creando una jornada, y los motivos por
      // los que alguno no se pudo usar. `round_id = null` NUNCA aparece aquí:
      // no es un error, es la fase final.
      updatedMatches,
      addedMatches,
      stagedFixtures: stagedCreated,
      stagedUpdated,
      pendingFixtures: (meta.stagedFixtures || []).length,
      diagnostics,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("sync-competition failed", err);
    res.status(500).json({ error: "server_error" });
  } finally {
    client.release();
  }
});

// ---------- Growth Loop funnel events ----------
// Deliberately minimal: no dashboard, no aggregation — just a plain, appendable
// log meant to be queried directly in Postgres when someone wants to look.
const KNOWN_EVENTS = new Set([
  // MON-002B: the paywall's own primary action. Registered here because a
  // trackEvent() the server rejects is worse than no telemetry at all — it
  // looks instrumented and records nothing.
  "upgrade_cta_clicked",
  "access_link_opened",
  "join_started",
  "join_completed",
  "session_restored",
  "session_confirmation_accepted",
  "session_confirmation_rejected",
  // Sprint 14.4 — funnel de activación completo.
  "landing_viewed",
  "create_started",
  "quiniela_created",
  "first_pick_saved",
  "picks_completed",
  "invite_shared",
  "standings_shared",
  // Sprint 15.1 — funnel gap: cuándo (si) una quiniela llega a tener su
  // primera jornada jugable publicada.
  "first_round_published",
  // Sprint 15.1 — S15-3/S15-4: lifecycle del organizador (resultado
  // publicado) y del participante/organizador (regreso real a la tabla).
  "result_published",
  "standings_viewed",
  // ONB-14 — la demo «Ver cómo se juega»: conteos anónimos (ver DEMO_EVENTS).
  "demo_started",
  "demo_completed"
]);
// ONB-14 — los eventos de la demo son conteos de eventos, no de personas: el
// servidor guarda sólo el nombre y el origen «demo» y descarta cualquier
// identificador que llegue (dispositivo, quiniela, participante, usuario
// nuevo). Los demás eventos se tratan exactamente igual que antes.
const DEMO_EVENTS = new Set(["demo_started", "demo_completed"]);
app.post("/api/track-event", rateLimit("track-event"), async (req, res) => {
  try {
    const { event, competitionSlug, participantId, isNewUser, deviceId, source } = req.body || {};
    if (!KNOWN_EVENTS.has(event)) return res.status(400).json({ error: "unknown_event" });
    if (DEMO_EVENTS.has(event)) {
      await pool.query(
        `INSERT INTO analytics_events (event_name, competition_slug, participant_id, is_new_user, device_id, source)
         VALUES ($1, NULL, NULL, NULL, NULL, 'demo')`,
        [event]
      );
      return res.json({ ok: true });
    }
    await pool.query(
      `INSERT INTO analytics_events (event_name, competition_slug, participant_id, is_new_user, device_id, source)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        event,
        competitionSlug ? String(competitionSlug).slice(0, 80) : null,
        participantId ? String(participantId).slice(0, 80) : null,
        typeof isNewUser === "boolean" ? isNewUser : null,
        deviceId ? String(deviceId).slice(0, 80) : null,
        source ? String(source).slice(0, 40) : null
      ]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("track-event failed", err);
    // Analytics failures should never surface to the user or block anything.
    res.status(500).json({ error: "server_error" });
  }
});

// Sprint 14.4 — lectura agregada para /panel-plataforma. Nunca pública: mismo
// patrón de auth (header x-qracks-platform-auth) que /api/delete-quiniela.
// Toda la agregación (conteos, ventanas de 7/30 días, distinct participants)
// ocurre en PostgreSQL en una sola consulta — el frontend nunca recibe filas
// individuales de analytics_events, solo estos totales ya calculados. La
// respuesta no incluye ningún campo que pueda ser PII (no hay nombres,
// emails, picks ni resultados en la tabla en primer lugar).
const FUNNEL_EVENT_NAMES = [
  "landing_viewed",
  "create_started",
  "quiniela_created",
  "access_link_opened",
  "invite_shared",
  "join_completed",
  "first_pick_saved",
  "picks_completed",
  "first_round_published",
  "result_published",
  "standings_viewed",
  "standings_shared"
];
// MON-003 Correction 10. El estado de Payments para el operador, ANTES de
// cualquier prueba de punta a punta: qué estado, qué falta, a qué host vuelve el
// pago y qué URL de webhook hay que registrar. Sin valores de credenciales.
app.get("/api/platform/payments-readiness", async (req, res) => {
  const providedPlatformAuth = req.get("x-qracks-platform-auth") || "";
  const platformHash = await getPlatformHash();
  if (!checkPlatformCredential(req, providedPlatformAuth, platformHash)) {
    if (sendIfCredentialThrottled(req, res)) return;
    return res.status(403).json({ error: "unauthorized" });
  }
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, payments: paymentsDiagnostic() });
});

// Which network the attempt limits think this request came from, and how
// that was decided (clientIp.js). For checking a deployment: call it twice,
// once plainly and once with a made-up X-Forwarded-For / CF-Connecting-IP /
// True-Client-IP, and `ip` must not change. Platform-only; it only ever
// describes the caller's own request.
app.get("/api/platform/client-ip-check", rateLimit("client-ip-check"), async (req, res) => {
  const providedPlatformAuth = req.get("x-qracks-platform-auth") || "";
  const platformHash = await getPlatformHash();
  if (!checkPlatformCredential(req, providedPlatformAuth, platformHash)) {
    if (sendIfCredentialThrottled(req, res)) return;
    return res.status(403).json({ error: "unauthorized" });
  }
  requestClientIp(req);
  const entries = clientIp.xffEntries(req);
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true,
    source: CLIENT_IP_SOURCE.kind,
    via: req.qzClientIp.via,
    ip: req.qzClientIp.ip,
    headers: {
      cfConnectingIp: req.get("cf-connecting-ip") ? clientIp.normalizeIp(req.get("cf-connecting-ip")) : null,
      trueClientIp: req.get("true-client-ip") ? clientIp.normalizeIp(req.get("true-client-ip")) : null,
      xForwardedForEntries: entries.length,
      // Right to left, the shape Render documents: [Render internal, Cloudflare, client, ...client-written].
      xForwardedForFromRight: entries.slice().reverse().map((e) => clientIp.normalizeIp(e) || "invalid"),
    },
    expressReqIp: req.ip || null,
  });
});

app.get("/api/platform-sports-health", async (req, res) => {
  const providedPlatformAuth = req.get("x-qracks-platform-auth") || "";
  const platformHash = await getPlatformHash();
  if (!checkPlatformCredential(req, providedPlatformAuth, platformHash)) {
    if (sendIfCredentialThrottled(req, res)) return;
    return res.status(403).json({ error: "unauthorized" });
  }
  try {
    const row = await pool.query("SELECT value FROM kv WHERE key = 'sports_data_health'");
    // Seeded in ensureTable() so this row always exists — but fall back to
    // the same never-attempted shape defensively, rather than a 500, if
    // somehow it's ever missing.
    const health = (row.rows[0] && row.rows[0].value) || {
      lastAttemptAt: null, lastSuccessAt: null, lastFailureAt: null,
      lastOutcome: null, lastReliabilityState: null, lastOperation: null,
      provider: null, statusCode: null,
    };
    res.json({ ok: true, health });
  } catch (err) {
    console.error("platform-sports-health failed", err);
    res.status(500).json({ error: "server_error" });
  }
});

app.get("/api/platform-analytics", async (req, res) => {
  const providedPlatformAuth = req.get("x-qracks-platform-auth") || "";
  const platformHash = await getPlatformHash();
  if (!checkPlatformCredential(req, providedPlatformAuth, platformHash)) {
    if (sendIfCredentialThrottled(req, res)) return;
    return res.status(403).json({ error: "unauthorized" });
  }
  try {
    const result = await pool.query(
      `SELECT
         event_name,
         COUNT(*) FILTER (WHERE created_at >= now() - interval '7 days')  AS last7_total,
         COUNT(*) FILTER (WHERE created_at >= now() - interval '30 days') AS last30_total,
         COUNT(*)                                                        AS all_total,
         COUNT(DISTINCT participant_id) FILTER (WHERE created_at >= now() - interval '7 days')  AS last7_participants,
         COUNT(DISTINCT participant_id) FILTER (WHERE created_at >= now() - interval '30 days') AS last30_participants,
         COUNT(DISTINCT participant_id)                                                         AS all_participants,
         COUNT(DISTINCT device_id)                                                              AS all_devices
       FROM analytics_events
       WHERE event_name = ANY($1::text[])
       GROUP BY event_name`,
      [FUNNEL_EVENT_NAMES]
    );
    const events = {};
    for (const name of FUNNEL_EVENT_NAMES) {
      events[name] = {
        last7: { total: 0, participants: 0 },
        last30: { total: 0, participants: 0 },
        allTime: { total: 0, participants: 0, devices: 0 }
      };
    }
    for (const row of result.rows) {
      events[row.event_name] = {
        last7: { total: Number(row.last7_total), participants: Number(row.last7_participants) },
        last30: { total: Number(row.last30_total), participants: Number(row.last30_participants) },
        allTime: { total: Number(row.all_total), participants: Number(row.all_participants), devices: Number(row.all_devices) }
      };
    }
    res.json({ ok: true, events });
  } catch (err) {
    console.error("platform-analytics failed", err);
    res.status(500).json({ error: "server_error" });
  }
});

// ---------- Dynamic link previews for /q/:slug ----------
const INDEX_HTML_PATH = path.join(__dirname, "public", "index.html");
let indexHtmlCache = null;
function getIndexHtml() {
  if (!indexHtmlCache) indexHtmlCache = fs.readFileSync(INDEX_HTML_PATH, "utf8");
  return indexHtmlCache;
}

function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function injectMeta(html, { title, description, url }) {
  let out = html;
  // Con una función, el valor entra tal cual: en una cadena de reemplazo,
  // un `$&` o `$'` dentro del nombre del grupo se interpretaría como patrón.
  const put = (re, value) => { out = out.replace(re, (_, open, close) => open + value + close); };
  if (title != null) {
    put(/(<title id="page-title">)[^<]*(<\/title>)/, title);
    put(/(<meta property="og:title" content=")[^"]*("\s+id="og-title">)/, title);
  }
  if (description != null) {
    put(/(<meta property="og:description" content=")[^"]*("\s+id="og-description">)/, description);
  }
  if (url != null) {
    put(/(<meta property="og:url" content=")[^"]*("\s+id="og-url">)/, url);
  }
  return out;
}

// MON-003 · retorno a /a/: la misma aplicación, abierta en el panel de Admin. No
// es una página pública: ni se cachea ni se indexa, y no concede nada — el
// acceso de admin lo sigue decidiendo la sesión.
// ONB-14 · «Ver cómo se juega»: la misma aplicación, en su página de demo. Sin
// indexar (y fuera del sitemap). No lee ni escribe ninguna quiniela.
app.get("/demo", (req, res) => {
  res.set("Cache-Control", "no-cache");
  res.set("X-Robots-Tag", "noindex, nofollow");
  res.sendFile(INDEX_HTML_PATH);
});

app.get("/a/:slug", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("X-Robots-Tag", "noindex, nofollow");
  res.sendFile(INDEX_HTML_PATH);
});

app.get("/q/:slug", async (req, res) => {
  try {
    const slug = req.params.slug;
    const value = await getRow("quiniela:" + slug + ":meta");
    let html = getIndexHtml();
    if (value && value.groupName) {
      const name = escapeHtml(value.groupName);
      html = injectMeta(html, {
        title: `${name} · QRACKS`,
        description: `Vota tus pronósticos, checa la tabla de posiciones y no te quedes fuera de ${name}.`,
        url: `https://qracks.net/q/${encodeURIComponent(slug)}`
      });
    }
    res.set("Content-Type", "text/html; charset=utf-8");
    res.set("Cache-Control", "no-cache");
    res.send(html);
  } catch (err) {
    console.error("Error building link preview for /q/:slug", err);
    res.sendFile(INDEX_HTML_PATH);
  }
});

// Static frontend
app.use(express.static(path.join(__dirname, "public"), {
  setHeaders: (res, filePath) => {
    if (path.basename(filePath) === "index.html") {
      // The app itself changes with every deploy and has no cache-busting
      // filename — must always revalidate so a deploy is never masked by a
      // stale cached copy (still gets a fast 304 when nothing changed).
      res.set("Cache-Control", "no-cache");
    } else {
      // logo.svg / favicon.svg / og-image.png rarely change and aren't
      // security- or correctness-sensitive — safe to cache for a while.
      res.set("Cache-Control", "public, max-age=3600");
    }
  }
}));
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

const PORT = process.env.PORT || 3000;

async function start(retriesLeft){
  try{
    await ensureTable();
    // Before listening: a restart must not start with an empty attempt budget.
    await loadCredentialAttempts();
    await checkPaymentsProvider().catch(() => {});
    app.listen(PORT, () => {
      console.log("Quiniela server listening on port " + PORT);
      // Antes de ningún clic: qué estado tiene Payments y, si algo falta, qué.
      logPaymentsReadiness("startup");
    });
  }catch(err){
    console.error("Database not ready yet:", err.message);
    if(retriesLeft > 0){
      console.log("Retrying in 3s... (" + retriesLeft + " attempts left)");
      setTimeout(() => start(retriesLeft - 1), 3000);
    }else{
      console.error("Giving up waiting for the database. Check DATABASE_URL.");
      process.exit(1);
    }
  }
}
start(5);
