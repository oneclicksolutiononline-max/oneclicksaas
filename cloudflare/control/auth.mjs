// Super Admin / staff authentication for the Control Center.
// Password (PBKDF2) + mandatory TOTP. Sessions are random tokens in a __Host- HttpOnly cookie;
// only SHA-256 hashes are stored. Every privileged request re-reads the admin row.
import {
  burnPasswordCheck, decryptSecret, encryptSecret, hashPassword, keyedHash, newTotpSecret, otpauthUri,
  passwordProblem, randomToken, sha256Hex, timingSafeEqual, verifyPassword, verifyTotp,
} from "./crypto.mjs";
import { clientIp, email as vEmail, fail, text } from "./http.mjs";

export const COOKIE = "__Host-oc_ctl";
const PENDING_MS = 10 * 60 * 1000;
const IDLE_MS = 30 * 60 * 1000;
const ABSOLUTE_MS = 12 * 60 * 60 * 1000;
const LOCK_AFTER = 5, LOCK_MS = 15 * 60 * 1000;
export const SETUP_TTL_MS = 72 * 60 * 60 * 1000;

const ALL = [
  "dashboard.view", "clients.view", "clients.manage", "clients.lifecycle", "clients.archive", "invitations.manage", "branding.manage",
  "features.view", "features.catalogue", "features.client", "features.complimentary",
  "plans.view", "plans.manage", "subscriptions.view", "subscriptions.manage", "payments.record", "addons.manage",
  "storage.manage", "usage.view", "audit.view", "admins.manage", "integration.view",
  "payments.view", "payments.online",
  // Legacy Supabase modules served through the bridge. Billing and platform management stay Super Admin
  // only, exactly as in the legacy app (where these actions required a Super Admin).
  "legacy.billing.view", "legacy.billing.manage", "legacy.support.view", "legacy.support.manage", "tickets.view", "tickets.manage", "documents.view", "documents.manage", "documents.sensitive",
  "legacy.platform.view", "legacy.platform.manage", "legacy.records.view",
];
export const PERMISSIONS = Object.freeze({
  super_admin: ALL,
  csm: ["dashboard.view", "clients.view", "clients.manage", "clients.lifecycle", "invitations.manage", "branding.manage", "features.view", "features.client", "plans.view", "subscriptions.view", "usage.view", "integration.view", "legacy.billing.view", "legacy.support.view", "legacy.support.manage", "legacy.records.view", "tickets.view", "tickets.manage", "documents.view", "documents.manage"],
  billing: ["dashboard.view", "clients.view", "features.view", "plans.view", "subscriptions.view", "subscriptions.manage", "payments.record", "addons.manage", "storage.manage", "usage.view", "payments.view", "payments.online", "legacy.billing.view", "legacy.support.view", "legacy.records.view", "tickets.view", "documents.view"],
  viewer: ["dashboard.view", "clients.view", "features.view", "plans.view", "subscriptions.view", "usage.view", "payments.view", "legacy.billing.view", "legacy.support.view", "legacy.platform.view", "legacy.records.view", "tickets.view", "documents.view"],
});
export const can = (admin, perm) => !!admin && (PERMISSIONS[admin.role] || []).includes(perm);
export function require(ctx, perm) {
  if (!can(ctx.admin, perm)) fail(403, "FORBIDDEN", "Your role does not allow this action.");
}

const iso = (ms) => new Date(ms).toISOString();
export function cookieHeader(token, maxAgeSec) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSec}`;
}
export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
function readCookie(request) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === COOKIE) {
      const v = part.slice(i + 1);
      return /^[A-Za-z0-9_-]{43}$/.test(v) ? v : null;
    }
  }
  return null;
}

export function auditStmt(db, { actorType = "admin", actorId, action, targetType = "", targetId = "", clientId = null, outcome = "success", ipHash = null, details = {} }) {
  let d = JSON.stringify(details ?? {});
  if (d.length > 8000) d = JSON.stringify({ truncated: true });
  return db.prepare("INSERT INTO saas_audit_log(id,actor_type,actor_id,action,target_type,target_id,client_id,outcome,ip_hash,details_json) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .bind(crypto.randomUUID(), actorType, String(actorId || "unknown").slice(0, 128), action, targetType, String(targetId || "").slice(0, 128), clientId, outcome, ipHash, d);
}

/** Fixed-window counter. Returns hits in the current window; throws 429 above `limit`. */
export async function rateLimit(env, db, scope, limit, windowSec) {
  const bucket = Math.floor(Date.now() / 1000 / windowSec) * windowSec; // window start (epoch s)
  const scopeHash = await keyedHash(env, scope);
  const row = await db.prepare("INSERT INTO saas_rate_limits(scope_hash,bucket,hits) VALUES(?,?,1) ON CONFLICT(scope_hash,bucket) DO UPDATE SET hits=hits+1 RETURNING hits")
    .bind(scopeHash, bucket).first();
  if ((row?.hits ?? 0) > limit) fail(429, "RATE_LIMITED", "Too many attempts. Please wait and try again.", { retry_after: windowSec });
  return row?.hits ?? 0;
}

async function createSession(env, db, adminId, stage, request) {
  const token = randomToken(32);
  const now = Date.now();
  const expires = stage === "full" ? now + ABSOLUTE_MS : now + PENDING_MS;
  const stmt = db.prepare("INSERT INTO saas_sessions(token_hash,admin_id,stage,expires_at,ip_hash) VALUES(?,?,?,?,?)")
    .bind(await sha256Hex(token), adminId, stage, iso(expires), await keyedHash(env, clientIp(request)));
  return { token, stmt, maxAge: Math.floor((expires - now) / 1000) };
}

/** Resolve the session cookie. Returns null when absent/invalid. Applies idle + absolute expiry. */
export async function loadSession(env, db, request) {
  const token = readCookie(request);
  if (!token) return null;
  const hash = await sha256Hex(token);
  const row = await db.prepare(
    `SELECT s.token_hash,s.stage,s.created_at,s.last_seen_at,s.expires_at,a.id,a.email,a.display_name,a.role,a.status,a.totp_enabled
     FROM saas_sessions s JOIN saas_admins a ON a.id=s.admin_id WHERE s.token_hash=? AND s.revoked_at IS NULL`).bind(hash).first();
  if (!row || row.status !== "active") return null;
  const now = Date.now();
  if (Date.parse(row.expires_at) <= now) return null;
  if (row.stage === "full" && now - Date.parse(row.last_seen_at) > IDLE_MS) {
    await db.prepare("UPDATE saas_sessions SET revoked_at=? WHERE token_hash=?").bind(iso(now), hash).run();
    return null;
  }
  if (row.stage === "full" && now - Date.parse(row.last_seen_at) > 60000)
    await db.prepare("UPDATE saas_sessions SET last_seen_at=? WHERE token_hash=?").bind(iso(now), hash).run();
  return {
    tokenHash: hash, stage: row.stage,
    admin: { id: row.id, email: row.email, display_name: row.display_name, role: row.role, totp_enabled: row.totp_enabled === 1 },
  };
}

// ---------------------------------------------------------------- handlers
export async function login(env, db, request, body) {
  const ip = clientIp(request);
  const ipHash = await keyedHash(env, ip);
  await rateLimit(env, db, "login-ip:" + ip, 30, 900);
  const addr = vEmail(body.email);
  const password = typeof body.password === "string" ? body.password : "";
  if (!password || password.length > 256) fail(400, "INVALID_INPUT", "Email and password are required.");
  await rateLimit(env, db, "login-email:" + addr, 10, 900);
  const admin = await db.prepare("SELECT id,email,role,status,password_hash,totp_enabled,failed_attempts,locked_until FROM saas_admins WHERE email=?").bind(addr).first();
  const denied = async (reason) => {
    await auditStmt(db, { actorType: "anonymous", actorId: admin?.id || "unknown", action: "auth.login", outcome: "denied", ipHash, details: { reason } }).run();
    fail(401, "INVALID_CREDENTIALS", "Incorrect email or password.");
  };
  if (!admin || admin.status !== "active" || !admin.password_hash) { await burnPasswordCheck(password); return denied(admin ? "not_active" : "unknown_email"); }
  if (admin.locked_until && Date.parse(admin.locked_until) > Date.now()) {
    await burnPasswordCheck(password);
    await auditStmt(db, { actorType: "anonymous", actorId: admin.id, action: "auth.login", outcome: "denied", ipHash, details: { reason: "locked" } }).run();
    fail(423, "ACCOUNT_LOCKED", "Too many failed attempts. Try again in 15 minutes.");
  }
  if (!(await verifyPassword(password, admin.password_hash))) {
    const attempts = admin.failed_attempts + 1;
    await db.prepare("UPDATE saas_admins SET failed_attempts=?,locked_until=? WHERE id=?")
      .bind(attempts >= LOCK_AFTER ? 0 : attempts, attempts >= LOCK_AFTER ? iso(Date.now() + LOCK_MS) : null, admin.id).run();
    return denied(attempts >= LOCK_AFTER ? "bad_password_locked" : "bad_password");
  }
  const stage = admin.totp_enabled ? "mfa_pending" : "mfa_enroll";
  const s = await createSession(env, db, admin.id, stage, request);
  await db.batch([
    db.prepare("UPDATE saas_admins SET failed_attempts=0,locked_until=NULL WHERE id=?").bind(admin.id),
    s.stmt,
    auditStmt(db, { actorId: admin.id, action: "auth.password_verified", ipHash, details: { next: stage } }),
  ]);
  return { body: { stage }, cookie: cookieHeader(s.token, s.maxAge) };
}

export async function mfaEnroll(env, db, request, session) {
  if (session?.stage !== "mfa_enroll") fail(403, "MFA_STAGE", "Sign in again to set up two-factor authentication.");
  const secret = newTotpSecret();
  const encrypted = await encryptSecret(env, secret, "totp:" + session.admin.id);
  await db.prepare("UPDATE saas_admins SET totp_secret_enc=?,totp_enabled=0,totp_last_step=0 WHERE id=? AND totp_enabled=0").bind(encrypted, session.admin.id).run();
  return { secret, otpauth_uri: otpauthUri(secret, session.admin.email) };
}

export async function mfaVerify(env, db, request, session, body) {
  if (!session || !["mfa_pending", "mfa_enroll"].includes(session.stage)) fail(403, "MFA_STAGE", "Sign in again.");
  await rateLimit(env, db, "mfa:" + session.tokenHash, 6, 300);
  const ipHash = await keyedHash(env, clientIp(request));
  const row = await db.prepare("SELECT totp_secret_enc,totp_last_step,totp_enabled FROM saas_admins WHERE id=?").bind(session.admin.id).first();
  if (!row?.totp_secret_enc) fail(400, "MFA_NOT_ENROLLED", "Start two-factor setup first.");
  const secret = await decryptSecret(env, row.totp_secret_enc, "totp:" + session.admin.id);
  const step = await verifyTotp(secret, String(body.code || "").trim(), row.totp_last_step);
  if (!step) {
    await auditStmt(db, { actorId: session.admin.id, action: "auth.mfa", outcome: "denied", ipHash }).run();
    fail(401, "INVALID_CODE", "That code is not valid. Check your authenticator app and try again.");
  }
  const s = await createSession(env, db, session.admin.id, "full", request);
  const res = await db.batch([
    // Compare-and-set on the last step prevents concurrent replay of the same code.
    db.prepare("UPDATE saas_admins SET totp_last_step=?,totp_enabled=1,last_login_at=? WHERE id=? AND totp_last_step=?").bind(step, iso(Date.now()), session.admin.id, row.totp_last_step),
    db.prepare("INSERT INTO saas_guard(ok) SELECT changes()=1"),
    db.prepare("UPDATE saas_sessions SET revoked_at=? WHERE token_hash=?").bind(iso(Date.now()), session.tokenHash),
    s.stmt,
    auditStmt(db, { actorId: session.admin.id, action: row.totp_enabled ? "auth.login" : "auth.mfa_enrolled", ipHash }),
  ]);
  void res;
  return { body: { stage: "full" }, cookie: cookieHeader(s.token, Math.floor(ABSOLUTE_MS / 1000)) };
}

export async function logout(env, db, request, session) {
  if (session) {
    await db.batch([
      db.prepare("UPDATE saas_sessions SET revoked_at=? WHERE token_hash=?").bind(iso(Date.now()), session.tokenHash),
      auditStmt(db, { actorId: session.admin.id, action: "auth.logout", ipHash: await keyedHash(env, clientIp(request)) }),
    ]);
  }
  return { body: { ok: true }, cookie: clearCookie() };
}

export async function completeSetup(env, db, request, body) {
  await rateLimit(env, db, "setup-ip:" + clientIp(request), 20, 900);
  const token = typeof body.token === "string" && /^[A-Za-z0-9_-]{43}$/.test(body.token) ? body.token : null;
  if (!token) fail(400, "INVALID_TOKEN", "This setup link is invalid or has expired.");
  const admin = await db.prepare("SELECT id,email,status,setup_expires_at FROM saas_admins WHERE setup_token_hash=?").bind(await sha256Hex(token)).first();
  if (!admin || admin.status === "disabled" || !admin.setup_expires_at || Date.parse(admin.setup_expires_at) <= Date.now())
    fail(400, "INVALID_TOKEN", "This setup link is invalid or has expired.");
  const problem = passwordProblem(body.password, admin.email);
  if (problem) fail(400, "WEAK_PASSWORD", problem);
  const now = iso(Date.now());
  await db.batch([
    db.prepare("UPDATE saas_admins SET password_hash=?,status='active',setup_token_hash=NULL,setup_expires_at=NULL,totp_enabled=0,totp_secret_enc=NULL,totp_last_step=0,failed_attempts=0,locked_until=NULL,password_changed_at=?,updated_at=? WHERE id=? AND setup_token_hash IS NOT NULL")
      .bind(await hashPassword(body.password), now, now, admin.id),
    db.prepare("INSERT INTO saas_guard(ok) SELECT changes()=1"),
    db.prepare("UPDATE saas_sessions SET revoked_at=? WHERE admin_id=? AND revoked_at IS NULL").bind(now, admin.id),
    auditStmt(db, { actorId: admin.id, action: "auth.setup_completed", targetType: "admin", targetId: admin.id, ipHash: await keyedHash(env, clientIp(request)) }),
  ]);
  return { ok: true, email: admin.email };
}

export async function changePassword(env, db, request, session, body) {
  const row = await db.prepare("SELECT password_hash,email FROM saas_admins WHERE id=?").bind(session.admin.id).first();
  await rateLimit(env, db, "pwchange:" + session.admin.id, 5, 900);
  if (!(await verifyPassword(String(body.current_password || ""), row.password_hash))) fail(400, "INVALID_CREDENTIALS", "Current password is incorrect.");
  const problem = passwordProblem(body.new_password, row.email);
  if (problem) fail(400, "WEAK_PASSWORD", problem);
  if (timingSafeEqual(String(body.current_password), String(body.new_password))) fail(400, "WEAK_PASSWORD", "Choose a different password.");
  const now = iso(Date.now());
  await db.batch([
    db.prepare("UPDATE saas_admins SET password_hash=?,password_changed_at=?,updated_at=? WHERE id=?").bind(await hashPassword(body.new_password), now, now, session.admin.id),
    db.prepare("UPDATE saas_sessions SET revoked_at=? WHERE admin_id=? AND revoked_at IS NULL").bind(now, session.admin.id),
    auditStmt(db, { actorId: session.admin.id, action: "auth.password_changed", targetType: "admin", targetId: session.admin.id }),
  ]);
  return { body: { ok: true, signed_out: true }, cookie: clearCookie() };
}

/** One-time creation of the first super admin. Requires the SAAS_BOOTSTRAP_TOKEN secret and an empty admin table. */
export async function bootstrap(env, db, request, body) {
  await rateLimit(env, db, "bootstrap:" + clientIp(request), 5, 3600);
  const expected = env.SAAS_BOOTSTRAP_TOKEN;
  if (typeof expected !== "string" || expected.length < 32 || !timingSafeEqual(String(body.bootstrap_token || ""), expected))
    fail(403, "BOOTSTRAP_DENIED", "Bootstrap is not available.");
  const addr = vEmail(body.email);
  const name = text(body.display_name, "display_name", { min: 2, max: 120 });
  const problem = passwordProblem(body.password, addr);
  if (problem) fail(400, "WEAK_PASSWORD", problem);
  const id = crypto.randomUUID();
  await db.batch([
    db.prepare("INSERT INTO saas_guard(ok) SELECT (SELECT count(*) FROM saas_admins)=0"),
    db.prepare("INSERT INTO saas_admins(id,email,display_name,role,status,password_hash,password_changed_at,created_by) VALUES(?,?,?,'super_admin','active',?,?,'bootstrap')")
      .bind(id, addr, name, await hashPassword(body.password), iso(Date.now())),
    auditStmt(db, { actorType: "system", actorId: "bootstrap", action: "admin.bootstrap", targetType: "admin", targetId: id, ipHash: await keyedHash(env, clientIp(request)), details: { email: addr } }),
  ]).catch((e) => { if (String(e?.message).includes("SAAS_PRECONDITION_FAILED")) fail(403, "BOOTSTRAP_DENIED", "Bootstrap is not available."); throw e; });
  return { ok: true, next: "Sign in and enrol two-factor authentication." };
}
