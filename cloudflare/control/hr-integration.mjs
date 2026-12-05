// Server-to-server integration with ONE CLICK HR. Contract: docs/hr-integration-contract.md
// Every request in both directions is HMAC-SHA256 signed over a direction-bound canonical string,
// with a ±300 s timestamp window and single-use nonces. No database is shared.
import { auditStmt } from "./auth.mjs";
import { hmacHex, randomToken, sha256Hex, timingSafeEqual } from "./crypto.mjs";
import { buildSnapshot } from "./entitlements.mjs";
import * as v from "./http.mjs";
import { fail, json, readBody } from "./http.mjs";
import { createService } from "./service.mjs";

export const AUD_HR_TO_SAAS = "oneclick-hr->oneclick-saas";
export const AUD_SAAS_TO_HR = "oneclick-saas->oneclick-hr";
const WINDOW_S = 300;
const enc = new TextEncoder();

export async function canonical(audience, method, path, ts, nonce, bodyBytes) {
  return [audience, method.toUpperCase(), path, ts, nonce, await sha256Hex(bodyBytes)].join("\n");
}
export async function sign(secret, audience, method, path, bodyBytes, now = Date.now()) {
  const ts = String(Math.floor(now / 1000)), nonce = randomToken(24);
  const sig = await hmacHex(enc.encode(secret), await canonical(audience, method, path, ts, nonce, bodyBytes));
  return { "X-OC-Key-Id": "v1", "X-OC-Timestamp": ts, "X-OC-Nonce": nonce, "X-OC-Signature": sig };
}
function secrets(env) {
  return [env.HR_INTEGRATION_SECRET, env.HR_INTEGRATION_SECRET_PREVIOUS].filter((s) => typeof s === "string" && s.length >= 32);
}

/** Verifies an inbound HR request. Returns the raw body bytes. */
export async function verifyInbound(env, db, request, path) {
  if (env.HR_INTEGRATION_ENABLED !== "true") fail(503, "INTEGRATION_DISABLED", "HR integration is not enabled.");
  const keys = secrets(env);
  if (!keys.length) fail(503, "INTEGRATION_UNCONFIGURED", "HR integration is not configured.");
  const h = (k) => request.headers.get(k) || "";
  const ts = h("X-OC-Timestamp"), nonce = h("X-OC-Nonce"), sig = h("X-OC-Signature");
  if (h("X-OC-Key-Id") !== "v1" || !/^\d{10}$/.test(ts) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sig)) fail(401, "SIGNATURE_INVALID", "Signature required.");
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(ts)) > WINDOW_S) fail(401, "SIGNATURE_EXPIRED", "Request timestamp outside the allowed window.");
  const body = await readBody(request, 65536);
  const msg = await canonical(AUD_HR_TO_SAAS, request.method, path, ts, nonce, body);
  let ok = false;
  for (const k of keys) if (timingSafeEqual(await hmacHex(enc.encode(k), msg), sig)) ok = true;
  if (!ok) fail(401, "SIGNATURE_INVALID", "Signature mismatch.");
  // Single-use nonce (insert fails if already seen within the retention window).
  try { await db.prepare("INSERT INTO saas_integration_nonces(nonce,seen_at) VALUES(?,?)").bind(nonce, now).run(); }
  catch { fail(401, "REPLAYED", "Nonce already used."); }
  return body;
}

function parse(body) {
  let o; try { o = JSON.parse(new TextDecoder().decode(body) || "{}"); } catch { fail(400, "INVALID_JSON", "Malformed JSON."); }
  if (!o || typeof o !== "object" || Array.isArray(o)) fail(400, "INVALID_JSON", "JSON object required.");
  return o;
}
async function resolveClient(db, o) {
  if (o.client_id) return db.prepare("SELECT id FROM saas_clients WHERE id=?").bind(v.id(o.client_id, "client_id")).first();
  if (o.company_code) {
    // A renamed client is still found by its previous (reserved) code, so stale HR calls never miss or misroute.
    const code = v.companyCode(o.company_code);
    return db.prepare("SELECT id FROM saas_clients WHERE company_code=? UNION ALL SELECT client_id AS id FROM saas_company_code_history WHERE code=? LIMIT 1").bind(code, code).first();
  }
  v.badInput("client_id", "client_id or company_code required.");
}
const hrAudit = (db, action, o = {}) => auditStmt(db, { actorType: "hr", actorId: "oneclickhr", action, ...o });

/** Router for /api/hr/v1/* (POST only). */
export async function handleHr(request, env, path) {
  const db = env.DB;
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const body = parse(await verifyInbound(env, db, request, path));
  const svc = createService({ db, env, admin: null });

  switch (path) {
    case "/api/hr/v1/entitlements": {
      const c = await resolveClient(db, body);
      if (!c) return json({ found: false, access: { allowed: false, reason: "client_not_found" } }, 404);
      return json({ found: true, snapshot: await svc.snapshot(c.id) });
    }
    case "/api/hr/v1/usage": {
      const c = await resolveClient(db, body);
      if (!c) return json({ error: "Client not found" }, 404);
      const employees = v.int(body.active_employees, "active_employees", { min: 0, max: 10000000 });
      const seq = v.int(body.sequence, "sequence", { min: 1 });
      const reported = v.isoDate(body.reported_at, "reported_at");
      if (Date.parse(reported) > Date.now() + 120000) v.badInput("reported_at", "reported_at is in the future.");
      const storage = body.storage ?? {};
      if (typeof storage !== "object" || Array.isArray(storage) || Object.keys(storage).length > 20) v.badInput("storage");
      const breakdown = {};
      for (const [k, b] of Object.entries(storage)) {
        if (!/^[a-z_]{2,32}$/.test(k)) v.badInput("storage");
        breakdown[k] = v.int(b, "storage." + k, { min: 0, max: 1099511627776000 });
      }
      const brandingBytes = (await db.prepare("SELECT COALESCE(logo_bytes,0) AS b FROM saas_client_branding WHERE client_id=?").bind(c.id).first())?.b ?? 0;
      if (brandingBytes) breakdown.saas_branding = brandingBytes;
      const total = Object.values(breakdown).reduce((a, b) => a + b, 0);
      const res = await db.batch([
        // Out-of-order reports are ignored (sequence must increase).
        db.prepare(`INSERT INTO saas_client_usage(client_id,active_employees,storage_used_bytes,breakdown_json,reported_at,hr_sequence) VALUES(?,?,?,?,?,?)
          ON CONFLICT(client_id) DO UPDATE SET active_employees=excluded.active_employees,storage_used_bytes=excluded.storage_used_bytes,breakdown_json=excluded.breakdown_json,reported_at=excluded.reported_at,hr_sequence=excluded.hr_sequence WHERE excluded.hr_sequence>saas_client_usage.hr_sequence`)
          .bind(c.id, employees, total, JSON.stringify(breakdown), reported, seq),
        db.prepare("INSERT INTO saas_usage_history(client_id,reported_at,active_employees,storage_used_bytes) VALUES(?,?,?,?) ON CONFLICT DO NOTHING").bind(c.id, reported, employees, total),
      ]);
      const applied = (res[0]?.meta?.changes ?? 0) > 0;
      const snap = await svc.snapshot(c.id);
      const over = { employees: employees > snap.limits.employees, storage: total > snap.limits.storage_bytes };
      if (applied && (over.employees || over.storage)) await hrAudit(db, "usage.over_limit", { targetType: "client", targetId: c.id, clientId: c.id, outcome: "failure", details: { employees, storage_bytes: total, limits: snap.limits } }).run();
      return json({ applied, limits: snap.limits, over_limit: over, revision: snap.revision });
    }
    case "/api/hr/v1/invitations/inspect": {
      const token = typeof body.token === "string" && /^[A-Za-z0-9_-]{43}$/.test(body.token) ? body.token : null;
      if (!token) return json({ valid: false }, 404);
      const inv = await db.prepare("SELECT i.email,i.full_name,i.role,i.status,i.expires_at,c.company_code,c.display_name,c.lifecycle FROM saas_invitations i JOIN saas_clients c ON c.id=i.client_id WHERE i.token_hash=?").bind(await sha256Hex(token)).first();
      if (!inv || inv.status !== "pending" || Date.parse(inv.expires_at) <= Date.now() || !["draft", "onboarding", "active"].includes(inv.lifecycle)) return json({ valid: false }, 404);
      return json({ valid: true, company_code: inv.company_code, company_name: inv.display_name, email: inv.email, full_name: inv.full_name, role: inv.role, expires_at: inv.expires_at });
    }
    case "/api/hr/v1/invitations/redeem": {
      const token = typeof body.token === "string" && /^[A-Za-z0-9_-]{43}$/.test(body.token) ? body.token : null;
      const addr = v.email(body.email);
      const ref = v.text(body.hr_user_ref, "hr_user_ref", { min: 1, max: 128 });
      if (!token) return json({ redeemed: false, reason: "invalid_token" }, 404);
      const inv = await db.prepare("SELECT i.*,c.lifecycle FROM saas_invitations i JOIN saas_clients c ON c.id=i.client_id WHERE i.token_hash=?").bind(await sha256Hex(token)).first();
      if (!inv || inv.status !== "pending" || Date.parse(inv.expires_at) <= Date.now() || !["draft", "onboarding", "active"].includes(inv.lifecycle)) return json({ redeemed: false, reason: "invalid_or_expired" }, 404);
      // HR must have verified ownership of this exact email (OTP) before redeeming.
      if (inv.email.toLowerCase() !== addr) {
        await hrAudit(db, "invitation.redeem", { targetType: "invitation", targetId: inv.id, clientId: inv.client_id, outcome: "denied", details: { reason: "email_mismatch" } }).run();
        return json({ redeemed: false, reason: "email_mismatch" }, 403);
      }
      const now = new Date().toISOString();
      await db.batch([
        db.prepare("UPDATE saas_invitations SET status='accepted',accepted_at=?,hr_user_ref=? WHERE id=? AND status='pending'").bind(now, ref, inv.id),
        db.prepare("INSERT INTO saas_guard(ok) SELECT changes()=1"),
        db.prepare("UPDATE saas_clients SET revision=revision+1,updated_at=? WHERE id=?").bind(now, inv.client_id),
        db.prepare("UPDATE saas_hr_outbox SET status='superseded' WHERE client_id=? AND status IN('pending','failed')").bind(inv.client_id),
        db.prepare("INSERT INTO saas_hr_outbox(id,client_id,event_type,client_revision) SELECT ?,id,'entitlements.updated',revision FROM saas_clients WHERE id=?").bind(crypto.randomUUID(), inv.client_id),
        hrAudit(db, "invitation.redeem", { targetType: "invitation", targetId: inv.id, clientId: inv.client_id, details: { email: inv.email, role: inv.role, hr_user_ref: ref } }),
      ]);
      return json({ redeemed: true, client_id: inv.client_id, role: inv.role, full_name: inv.full_name, snapshot: await svc.snapshot(inv.client_id) });
    }
    case "/api/hr/v1/branding/logo": {
      const c = await resolveClient(db, body);
      const logo = c && (await svc.logo(c.id));
      if (!logo) return json({ error: "No logo" }, 404);
      return new Response(logo.body, { headers: { "Content-Type": logo.type, "Cache-Control": "private, no-store", ETag: `"${logo.etag}"`, "X-Content-Type-Options": "nosniff" } });
    }
    case "/api/hr/v1/clients": {
      // Reconciliation feed: HR compares revisions and pulls any snapshot it missed.
      const after = body.after ? v.text(body.after, "after", { max: 64 }) : "";
      const rows = (await db.prepare("SELECT id,company_code,revision,lifecycle,updated_at FROM saas_clients WHERE id>? ORDER BY id LIMIT 500").bind(after).all()).results ?? [];
      return json({ clients: rows, next_after: rows.length === 500 ? rows[499].id : null });
    }
    default:
      return json({ error: "Not found" }, 404);
  }
}

// ---------------------------------------------------------------- outbound push
const BACKOFF_MIN = [1, 5, 15, 60, 180, 360, 720, 1440];
export async function dispatchOutbox(env, { limit = 25, fetcher = fetch } = {}) {
  const db = env.DB;
  if (env.HR_INTEGRATION_ENABLED !== "true" || !secrets(env).length || !(env.HR_INTEGRATION_URL || env.HR_SERVICE)) return { attempted: 0, skipped: "not_configured" };
  // 1 s tolerance on "due": SQLite rounds its own "now" slightly ahead of the JS clock.
  const due = (await db.prepare("SELECT * FROM saas_hr_outbox WHERE status IN('pending','failed') AND attempts<? AND next_attempt_at<=? ORDER BY created_at LIMIT ?").bind(BACKOFF_MIN.length + 2, new Date(Date.now() + 1000).toISOString(), limit).all()).results ?? [];
  const svc = createService({ db, env, admin: null });
  let delivered = 0;
  for (const ev of due) {
    let err = "";
    try {
      const snapshot = buildSnapshot(await svc.loadState(ev.client_id));
      const bodyBytes = enc.encode(JSON.stringify({ event: ev.event_type, event_id: ev.id, snapshot }));
      const url = new URL(env.HR_INTEGRATION_URL || "https://hr.internal/api/integration/v1/saas-events");
      const headers = { "Content-Type": "application/json", ...(await sign(env.HR_INTEGRATION_SECRET, AUD_SAAS_TO_HR, "POST", url.pathname, bodyBytes)) };
      const send = env.HR_SERVICE ? (r) => env.HR_SERVICE.fetch(r) : fetcher;
      const res = await send(new Request(url, { method: "POST", headers, body: bodyBytes, signal: AbortSignal.timeout(10000) }));
      if (res.ok) {
        await db.prepare("UPDATE saas_hr_outbox SET status='delivered',attempts=attempts+1,delivered_at=?,last_error='' WHERE id=? AND status IN('pending','failed')").bind(new Date().toISOString(), ev.id).run();
        delivered++;
        continue;
      }
      err = `HTTP ${res.status}`;
    } catch (e) { err = String(e?.name || "error").slice(0, 60); }
    const wait = BACKOFF_MIN[Math.min(ev.attempts, BACKOFF_MIN.length - 1)];
    await db.prepare("UPDATE saas_hr_outbox SET status='failed',attempts=attempts+1,last_error=?,next_attempt_at=? WHERE id=? AND status IN('pending','failed')").bind(err, new Date(Date.now() + wait * 60000).toISOString(), ev.id).run();
  }
  return { attempted: due.length, delivered };
}
