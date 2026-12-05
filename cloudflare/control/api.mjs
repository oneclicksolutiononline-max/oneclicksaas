// /api/v1/* — Control Center API. Session cookie auth + CSRF header + Origin check + role permissions.
import * as auth from "./auth.mjs";
import { can, loadSession, require as requirePerm } from "./auth.mjs";
import { keyedHash } from "./crypto.mjs";
import { ApiError, clientIp, fail, json, readBody, readJson } from "./http.mjs";
import { createService } from "./service.mjs";
import { dispatchOutbox } from "./hr-integration.mjs";
import { dispatchEmails } from "./mailer.mjs";
import { createPayments } from "./payments.mjs";
import { catalogue as legacyCatalogue, createBridge } from "./legacy-bridge.mjs";
import { createTickets } from "./tickets.mjs";
import { createDocuments, MAX_DOCUMENT_BYTES } from "./documents.mjs";

export const PROD_ORIGIN = "https://saas.oneclicksolution.online";

const DB_ERRORS = [
  [/UNIQUE constraint failed: saas_clients\.company_code/, 409, "CODE_TAKEN", "That company code is already in use."],
  [/UNIQUE constraint failed: saas_admins\.email/, 409, "EMAIL_TAKEN", "An admin with that email already exists."],
  [/UNIQUE constraint failed: saas_features\.feature_key/, 409, "FEATURE_EXISTS", "A feature with that key already exists."],
  [/UNIQUE constraint failed: saas_subscriptions\.client_id/, 409, "SUBSCRIPTION_EXISTS", "This client already has a current subscription."],
  [/UNIQUE constraint failed: saas_invitations/, 409, "INVITATION_EXISTS", "An open invitation already exists for that email."],
  [/UNIQUE constraint failed: saas_payments/, 409, "DUPLICATE_PAYMENT", "A payment with that reference is already recorded."],
  [/UNIQUE constraint failed: saas_plans/, 409, "PLAN_EXISTS", "That plan already exists."],
  [/SAAS_PRECONDITION_FAILED/, 409, "CONFLICT", "This record changed or a precondition is no longer met. Reload and try again."],
  [/SAAS_ACTIVE_SUBSCRIPTION_REQUIRED/, 409, "SUBSCRIPTION_REQUIRED", "An active subscription is required."],
  [/SAAS_CLIENT_ADMIN_REQUIRED/, 409, "CLIENT_ADMIN_REQUIRED", "A client administrator must accept their invitation first."],
  [/SAAS_SEATS_BELOW_ACTIVE_EMPLOYEES/, 409, "SEATS_BELOW_USAGE", "Licensed seats cannot be lower than active employees."],
  [/SAAS_LAST_SUPER_ADMIN/, 409, "LAST_SUPER_ADMIN", "At least one active Super Admin must remain."],
  [/SAAS_PLAN_NOT_SELLABLE/, 409, "PLAN_NOT_SELLABLE", "That plan version cannot be sold to this client."],
  [/SAAS_FEATURE_NOT_ADDON_ELIGIBLE/, 409, "NOT_ADDON_ELIGIBLE", "That feature is not sold as an add-on."],
  [/SAAS_INVALID_LIFECYCLE/, 409, "INVALID_LIFECYCLE", "That lifecycle change is not allowed from the current state."],
  [/SAAS_INVALID_SUBSCRIPTION_STATE/, 409, "INVALID_STATE", "That subscription change is not allowed from the current state."],
  [/SAAS_COMPANY_CODE_RESERVED/, 409, "CODE_RESERVED", "That company code was used by another client and stays reserved."],
  [/UNIQUE constraint failed: saas_payment_requests\.subscription_id|saas_payment_request_open/, 409, "PAYMENT_REQUEST_OPEN", "An online payment request is already open for this term. Cancel it first."],
  [/SAAS_INVALID_PAYMENT_REQUEST_STATE/, 409, "INVALID_STATE", "That payment request can no longer be changed."],
  [/SAAS_INVALID_DOCUMENT_STATE/, 409, "INVALID_STATE", "That document can no longer be changed."],
  [/FOREIGN KEY constraint failed/, 400, "INVALID_REFERENCE", "A referenced record does not exist."],
  [/(SAAS_[A-Z_]+)/, 409, null, "The change was rejected by a data integrity rule."],
];
export function mapError(e) {
  if (e instanceof ApiError) return e;
  const m = String(e?.message || "");
  for (const [re, status, code, message] of DB_ERRORS) {
    const hit = m.match(re);
    if (hit) return new ApiError(status, code || hit[1], message);
  }
  return null;
}

const ok = (data, status = 200) => json({ ok: true, data }, status);
const withCookie = (res, cookie) => { if (cookie) res.headers.append("Set-Cookie", cookie); return res; };

export async function handleControl(request, env, ctx) {
  if (env.CONTROL_ENABLED !== "true") return json({ ok: false, error: { code: "DISABLED", message: "Control Center is not enabled." } }, 503);
  const db = env.DB;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method;
  const allowedOrigin = env.CONTROL_ORIGIN_OVERRIDE || PROD_ORIGIN;
  try {
    // CSRF: custom header forces a CORS preflight cross-origin; Origin must match for every request.
    if (request.headers.get("X-OC-Control") !== "1") fail(403, "CSRF", "Request not permitted.");
    const origin = request.headers.get("Origin");
    if (method !== "GET" ? origin !== allowedOrigin : origin && origin !== allowedOrigin) fail(403, "CSRF", "Request not permitted.");

    // ---------------------------------------------------------- unauthenticated & staged auth
    if (path === "/api/v1/auth/login" && method === "POST") {
      const r = await auth.login(env, db, request, await readJson(request, 4096));
      return withCookie(ok(r.body), r.cookie);
    }
    if (path === "/api/v1/auth/setup" && method === "POST") return ok(await auth.completeSetup(env, db, request, await readJson(request, 4096)));
    if (path === "/api/v1/auth/bootstrap" && method === "POST") return ok(await auth.bootstrap(env, db, request, await readJson(request, 4096)));

    const session = await loadSession(env, db, request);
    if (path === "/api/v1/auth/me" && method === "GET") {
      if (!session) return ok({ authenticated: false });
      return ok({ authenticated: session.stage === "full", stage: session.stage, admin: session.admin, permissions: auth.PERMISSIONS[session.admin.role] || [] });
    }
    if (path === "/api/v1/auth/logout" && method === "POST") {
      const r = await auth.logout(env, db, request, session);
      return withCookie(ok(r.body), r.cookie);
    }
    if (path === "/api/v1/auth/mfa/enroll" && method === "POST") return ok(await auth.mfaEnroll(env, db, request, session));
    if (path === "/api/v1/auth/mfa/verify" && method === "POST") {
      const r = await auth.mfaVerify(env, db, request, session, await readJson(request, 1024));
      return withCookie(ok(r.body), r.cookie);
    }
    if (!session || session.stage !== "full") fail(401, "UNAUTHENTICATED", "Please sign in.");
    if (path === "/api/v1/auth/password" && method === "POST") {
      const r = await auth.changePassword(env, db, request, session, await readJson(request, 2048));
      return withCookie(ok(r.body), r.cookie);
    }

    // ---------------------------------------------------------- authenticated routes
    const c = { admin: session.admin };
    const ipHash = await keyedHash(env, clientIp(request));
    const svc = createService({ db, env, admin: session.admin, ipHash, origin: allowedOrigin });
    const need = (perm) => requirePerm(c, perm);
    const body = () => readJson(request);
    const seg = path.split("/").slice(3); // after /api/v1
    const [a, id, b, key] = seg;
    const kick = () => { ctx?.waitUntil?.(dispatchOutbox(env).catch(() => {})); ctx?.waitUntil?.(dispatchEmails(env).catch(() => {})); };
    const has = (perm) => can(session.admin, perm);
    const pay = () => createPayments({ db, env, admin: session.admin, ipHash: ipHash });
    const mutated = async (p) => { const r = await p; kick(); return ok(r); };

    if (a === "dashboard" && method === "GET" && seg.length === 1) { need("dashboard.view"); return ok(await svc.dashboard()); }
    if (a === "quote" && method === "POST") { need("subscriptions.view"); return ok(await svc.quote(await body())); }

    if (a === "clients" && id === "check-code" && method === "GET") { need("clients.view"); return ok(await svc.checkCode(url.searchParams)); }
    if (a === "clients") {
      if (!id && method === "GET") { need("clients.view"); return ok(await svc.listClients(url.searchParams)); }
      if (!id && method === "POST") { need("clients.manage"); return ok(await svc.createClient(await body()), 201); }
      if (id && !b && method === "GET") { need("clients.view"); return ok(await svc.getClient(id)); }
      if (id && !b && method === "PATCH") { need("clients.manage"); return await mutated(svc.updateClient(id, await body())); }
      if (b === "lifecycle" && method === "POST") {
        const input = await body();
        need(input.action === "archive" ? "clients.archive" : "clients.lifecycle");
        return await mutated(svc.lifecycle(id, input));
      }
      if (b === "invitations" && method === "POST") { need("invitations.manage"); const r = await svc.createInvitation(id, await body()); kick(); return ok(r, 201); }
      if (b === "branding" && method === "PUT") { need("branding.manage"); return await mutated(svc.updateBranding(id, await body())); }
      if (b === "logo" && !key && method === "GET") {
        need("clients.view");
        const logo = await svc.logo(id);
        if (!logo) return json({ ok: false, error: { code: "NOT_FOUND", message: "No logo." } }, 404);
        return new Response(logo.body, { headers: { "Content-Type": logo.type, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", ETag: `"${logo.etag}"` } });
      }
      if (b === "logo" && !key && method === "PUT") {
        need("branding.manage");
        const bytes = await readBody(request, 524288);
        return await mutated(svc.uploadLogo(id, url.searchParams.get("revision"), bytes, (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase()));
      }
      if (b === "logo" && key === "remove" && method === "POST") { need("branding.manage"); return await mutated(svc.removeLogo(id, await body())); }
      if (b === "subscriptions" && method === "POST") { need("subscriptions.manage"); return await mutated(svc.startSubscription(id, await body())); }
      if (b === "addons" && method === "POST") { need("addons.manage"); return await mutated(svc.createAddon(id, await body())); }
      if (b === "features" && key && method === "PUT") {
        need("features.client");
        return await mutated(svc.setFeatureOverride(id, key, await body(), can(session.admin, "features.complimentary")));
      }
      if (b === "storage" && method === "PUT") { need("storage.manage"); return await mutated(svc.setStorageQuota(id, await body())); }
      if (b === "resync" && method === "POST") { need("clients.manage"); return await mutated(svc.retryOutbox(id)); }
    }
    if (a === "invitations" && id && b === "resend" && method === "POST") { need("invitations.manage"); const r = await svc.resendInvitation(id, await body()); kick(); return ok(r, 201); }
    if (a === "email" && !id && method === "GET") { need("integration.view"); return ok(await svc.emailStatus()); }
    if (a === "payments" && !id && method === "GET") { need("payments.view"); return ok(await pay().history(url.searchParams)); }
    if (a === "subscriptions" && id && b === "payment-requests" && method === "POST") { need("payments.online"); return ok(await pay().createRequest(id, await body()), 201); }
    if (a === "payment-requests" && id && b === "cancel" && method === "POST") { need("payments.online"); return ok(await pay().cancelRequest(id)); }
    if (a === "tickets") {
      const tk = createTickets({ db, admin: session.admin, ipHash });
      if (!id && method === "GET") { need("tickets.view"); return ok(await tk.list(url.searchParams)); }
      if (!id && method === "POST") { need("tickets.manage"); return ok(await tk.create(await body()), 201); }
      if (id && !b && method === "GET") { need("tickets.view"); return ok(await tk.get(id)); }
      if (id && !b && method === "PATCH") { need("tickets.manage"); return ok(await tk.update(id, await body())); }
    }
    if (a === "documents") {
      const dk = createDocuments({ db, env, admin: session.admin, ipHash, can: has });
      const mime = () => (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
      if (!id && method === "GET") { need("documents.view"); return ok(await dk.list(url.searchParams)); }
      if (id === "quota" && !b && method === "GET") { need("documents.view"); return ok(await dk.quota(url.searchParams.get("client_id"))); }
      if (id === "upload" && !b && method === "PUT") { need("documents.manage"); return ok(await dk.upload(url.searchParams, await readBody(request, MAX_DOCUMENT_BYTES), mime()), 201); }
      if (id && b === "upload" && method === "PUT") { need("documents.manage"); return ok(await dk.retry(id, url.searchParams, await readBody(request, MAX_DOCUMENT_BYTES), mime())); }
      if (id && b === "archive" && method === "POST") { need("documents.manage"); return ok(await dk.archive(id)); }
      if (id && b === "download" && method === "GET") { need("documents.view"); return await dk.download(id); }
    }
    if (a === "legacy") {
      const bridge = createBridge({ db, env, admin: session.admin, ipHash: ipHash, can: has });
      if (!id && method === "GET") return ok(legacyCatalogue(env, has));
      if (id && !b && method === "GET") return ok(await bridge.list(id, url.searchParams));
      if (id && !b && method === "POST") return ok(await bridge.create(id, await body()), 201);
      if (id && b && !key && method === "PATCH") return ok(await bridge.update(id, b, await body()));
      if (id && b && key && method === "POST") return ok(await bridge.action(id, key, b === "_" ? undefined : b, await body()));
      if (id && b && key && method === "GET") return ok(await bridge.action(id, key, b === "_" ? undefined : b, {}));
    }
    if (a === "invitations" && id && b === "revoke" && method === "POST") { need("invitations.manage"); return await mutated(svc.revokeInvitation(id)); }
    if (a === "subscriptions" && id) {
      if (!b && method === "PATCH") { need("subscriptions.manage"); return await mutated(svc.updateSubscription(id, await body())); }
      if (b === "renew" && method === "POST") { need("subscriptions.manage"); return await mutated(svc.renew(id, await body())); }
      if (b === "change-plan" && method === "POST") { need("subscriptions.manage"); return await mutated(svc.changePlan(id, await body())); }
      if (b === "status" && method === "POST") { need("subscriptions.manage"); return await mutated(svc.setSubscriptionStatus(id, await body())); }
      if (b === "payments" && method === "POST") { need("payments.record"); return ok(await svc.recordPayment(id, await body()), 201); }
    }
    if (a === "addons" && id && b === "revoke" && method === "POST") { need("addons.manage"); return await mutated(svc.revokeAddon(id, await body())); }
    if (a === "features") {
      if (!id && method === "GET") { need("features.view"); return ok(await svc.listFeatures()); }
      if (!id && method === "POST") { need("features.catalogue"); return ok(await svc.createFeature(await body()), 201); }
      if (id && !b && method === "PATCH") { need("features.catalogue"); return await mutated(svc.updateFeature(id, await body())); }
    }
    if (a === "plans") {
      if (!id && method === "GET") { need("plans.view"); return ok(await svc.listPlans()); }
      if (id === "custom" && !b && method === "POST") { need("plans.manage"); return ok(await svc.createCustomPlan(await body()), 201); }
      if (id && b === "versions" && method === "POST") { need("plans.manage"); return ok(await svc.publishVersion(id, await body()), 201); }
      if (id && b === "template" && key && method === "PUT") { need("plans.manage"); const i = await body(); return ok(await svc.setTemplateFeature(id, key, i.enabled)); }
    }
    if (a === "plan-versions" && id && b === "retire" && method === "POST") { need("plans.manage"); return ok(await svc.retireVersion(id)); }
    if (a === "admins") {
      if (!id && method === "GET") { need("admins.manage"); return ok(await svc.listAdmins()); }
      if (!id && method === "POST") { need("admins.manage"); return ok(await svc.createAdmin(await body()), 201); }
      if (id && !b && method === "PATCH") { need("admins.manage"); return ok(await svc.updateAdmin(id, await body())); }
      if (id && b === "reset" && method === "POST") { need("admins.manage"); return ok(await svc.resetAdmin(id)); }
    }
    if (a === "audit" && method === "GET") { need("audit.view"); return ok(await svc.listAudit(url.searchParams)); }
    if (a === "integration" && method === "GET") { need("integration.view"); return ok(await svc.integrationStatus()); }
    fail(404, "NOT_FOUND", "Unknown endpoint.");
  } catch (e) {
    const err = mapError(e);
    if (err) {
      const res = json({ ok: false, error: { code: err.code, message: err.message, ...(err.extra || {}) } }, err.status);
      if (err.status === 429 && err.extra?.retry_after) res.headers.set("Retry-After", String(err.extra.retry_after));
      return res;
    }
    console.error("control api error", e?.message);
    return json({ ok: false, error: { code: "UNAVAILABLE", message: "The service is temporarily unavailable." } }, 503);
  }
}
