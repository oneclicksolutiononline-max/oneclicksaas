// Unified dashboard: server-side bridge to the legacy Supabase SaaS modules that have no Control Center
// equivalent yet (invoices & billing, support, platform) plus a read-only archive of overlapping records.
//
// Security model
//  * Browsers never talk to Supabase. Staff are authenticated and authorised by the Control Center
//    (one login, role permissions); the Worker then calls Supabase as a dedicated bridge account.
//  * The bridge account is an ordinary legacy Super Admin with its own TOTP factor, so every Supabase
//    RPC, RLS policy and MFA (aal2) check keeps applying. No service-role key is used.
//  * Only the modules, columns, fields and actions declared below are reachable; inputs are validated here
//    and again by Supabase. Every write is recorded in the Control Center audit log with the real actor.
//  * Bridge tokens are stored AES-GCM encrypted in D1 (saas_bridge_session).
import { auditStmt } from "./auth.mjs";
import { decryptSecret, encryptSecret, randomToken, sha256Hex, totpAt } from "./crypto.mjs";
import * as v from "./http.mjs";
import { fail } from "./http.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAY_METHODS = ["bank_transfer", "upi", "card", "cash", "other"];
const MAX_DOC = 10 * 1024 * 1024;
const DOC_TYPES = ["application/pdf", "image/png", "image/jpeg"];

// ---------------------------------------------------------------- module registry (shared with the UI)
const f = (name, label, type = "text", o = {}) => ({ name, label, type, ...o });
const P = { billV: "legacy.billing.view", billM: "legacy.billing.manage", supV: "legacy.support.view", supM: "legacy.support.manage", platV: "legacy.platform.view", platM: "legacy.platform.manage", rec: "legacy.records.view" };
export const MODULES = {
  // Invoices & billing (legacy-only; GST documents are issued by the legacy Supabase functions)
  billing_drafts: { title: "Proforma & tax invoices", group: "billing", table: "saas_billing_drafts", order: "created_at.desc", view: P.billV, manage: P.billM,
    cols: ["document_no", "kind", "description", "licensed_users", "billing_months", "total_minor", "submitted_at", "payment_status"],
    actions: { create_draft: { label: "Create billing draft", scope: "module" }, prepare_payment: { label: "Submit proforma", scope: "row" }, confirm_received: { label: "Confirm payment received", scope: "row" }, cancel_payment: { label: "Close payment link", scope: "row" }, print: { label: "View / print", scope: "row", read: true } } },
  invoices: { title: "Invoice register", group: "billing", table: "saas_invoices", order: "created_at.desc", view: P.billV, manage: P.billM,
    cols: ["invoice_no", "amount_minor", "currency", "status", "due_on", "created_at"], actions: { print: { label: "Tax invoice", scope: "row", read: true } } },
  invoice_balances: { title: "Receivables", group: "billing", table: "saas_invoice_balances", order: "due_on.asc.nullslast", view: P.billV, manage: P.billM,
    cols: ["invoice_no", "currency", "amount_minor", "paid_minor", "balance_minor", "payment_state", "due_on"] },
  invoice_payments: { title: "Invoice payments", group: "billing", table: "saas_payments", order: "paid_at.desc", view: P.billV, manage: P.billM, appendOnly: true,
    cols: ["invoice_id", "amount_minor", "currency", "method", "reference", "paid_at"],
    fields: [f("invoice_id", "Issued invoice", "ref", { ref: "invoices", refLabel: "invoice_no" }), f("amount_minor", "Amount received (₹)", "money"), f("method", "Payment method", "select", { options: PAY_METHODS }), f("reference", "Transaction reference"), f("paid_at", "Payment date and time", "datetime"), f("notes", "Notes", "textarea", { optional: true })],
    actions: { receipt: { label: "Receipt", scope: "row", read: true } } },
  subscription_terms: { title: "Billing terms", group: "billing", table: "saas_subscription_terms", order: "starts_at.desc", view: P.billV, manage: P.billM,
    cols: ["company_id", "term_state", "licensed_users", "billing_months", "agreed_total_minor", "starts_at", "ends_at"], actions: { generate_invoice: { label: "Generate draft invoice", scope: "row" } } },
  // Support
  tickets: { title: "Support tickets", group: "support", table: "saas_tickets", order: "created_at.desc", view: P.supV, manage: P.supM,
    cols: ["company_id", "subject", "priority", "status", "created_at"],
    fields: [f("company_id", "Company", "ref", { ref: "companies", refLabel: "name" }), f("subject", "Subject", "text", { max: 160 }), f("details", "Details", "textarea", { optional: true }), f("priority", "Priority", "select", { options: ["normal", "low", "high", "urgent"] }), f("status", "Status", "select", { options: ["open", "in_progress", "resolved", "closed"] })] },
  documents: { title: "Company documents", group: "support", table: "saas_documents", order: "created_at.desc", view: P.supV, manage: P.supM,
    cols: ["company_id", "category", "filename", "size_bytes", "status", "created_at"], actions: { upload: { label: "Upload document", scope: "module" }, download: { label: "Download", scope: "row", read: true } } },
  // Platform
  products: { title: "Products", group: "platform", table: "saas_products", order: "name.asc", view: P.platV, manage: P.platM,
    cols: ["code", "name", "active", "created_at"], fields: [f("code", "Product code", "code"), f("name", "Product name", "text", { max: 100 }), f("active", "Enabled", "bool")] },
  license_clients: { title: "License API credentials", group: "platform", table: "saas_license_clients", order: "created_at.desc", view: P.platV, manage: P.platM,
    select: "id,product_id,label,enabled,created_at,expires_at", cols: ["product_id", "label", "enabled", "created_at", "expires_at"],
    actions: { create_key: { label: "Issue credential", scope: "module" }, revoke: { label: "Revoke", scope: "row" } } },
  ai_settings: { title: "AI settings", group: "platform", table: "saas_ai_settings", order: "setting.asc", view: P.platV, manage: P.platM, cols: ["setting", "value"] },
  infra_metrics: { title: "Infrastructure & costs", group: "platform", table: "saas_infra_metrics", order: "observed_at.desc", view: P.platV, manage: P.platM, cols: ["provider", "scope", "metric", "value_numeric", "unit", "state", "observed_at"] },
  // Read-only archive of legacy records that overlap the Control Center (kept for reconciliation after import)
  companies: { title: "Companies", group: "records", table: "saas_companies", order: "name.asc", view: P.rec, cols: ["code", "name", "contact_person", "admin_account_email", "status"], actions: { ledger: { label: "Statement of account", scope: "row", read: true, perm: P.billV } } },
  plans: { title: "Pricing & plans", group: "records", table: "saas_plans", order: "name.asc", view: P.rec, cols: ["name", "price_minor", "currency", "billing_cycle", "employee_limit", "trial_days", "active"] },
  subscriptions: { title: "Subscriptions", group: "records", table: "saas_subscriptions", order: "ends_at.desc", view: P.rec, cols: ["company_id", "plan_id", "licensed_users", "state", "starts_at", "ends_at"] },
  entitlements: { title: "License control", group: "records", table: "saas_entitlements", order: "company_code.asc", view: P.rec, cols: ["company_code", "product_code", "plan_name", "employee_limit", "effective_state", "ends_at"] },
  usage: { title: "Client usage", group: "records", table: "saas_usage", order: "recorded_on.desc", view: P.rec, cols: ["subscription_id", "recorded_on", "employees", "storage_bytes", "api_requests"] },
  staff: { title: "Users & access", group: "records", table: "saas_staff", order: "created_at.desc", view: P.rec, select: "id,display_name,email,role_name,enabled,onboarding_status,created_at", cols: ["display_name", "email", "role_name", "enabled", "onboarding_status", "created_at"] },
  audit: { title: "Audit log", group: "records", table: "saas_audit", order: "created_at.desc", view: P.rec, cols: ["created_at", "actor", "entity", "entity_id", "action"] },
};
export const GROUPS = { billing: "Invoices & billing", support: "Support", platform: "Platform", records: "Legacy records" };

export function bridgeConfigured(env) {
  return env.LEGACY_BRIDGE_ENABLED === "true" && /^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(env.SUPABASE_URL || "") && !!env.SUPABASE_ANON_KEY
    && !!env.SUPABASE_BRIDGE_EMAIL && typeof env.SUPABASE_BRIDGE_PASSWORD === "string" && /^[A-Z2-7]{16,}=*$/.test(env.SUPABASE_BRIDGE_TOTP_SECRET || "");
}

/** Metadata for the UI: only modules the caller may see. */
export function catalogue(env, can) {
  const modules = Object.entries(MODULES).filter(([, m]) => can(m.view)).map(([key, m]) => ({
    key, title: m.title, group: m.group, cols: m.cols, fields: m.fields ?? null, appendOnly: !!m.appendOnly,
    can_manage: !!m.manage && can(m.manage),
    actions: Object.entries(m.actions ?? {}).filter(([, a]) => can(a.perm ?? (a.read ? m.view : m.manage))).map(([k, a]) => ({ key: k, label: a.label, scope: a.scope, read: !!a.read })),
  }));
  return { configured: bridgeConfigured(env), groups: GROUPS, modules };
}

// ---------------------------------------------------------------- Supabase session (bridge account, aal2)
const jwtClaims = (t) => { try { return JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); } catch { return {}; } };
function transport(env) { return env.SUPABASE_TRANSPORT ?? { fetch: (r) => fetch(r) }; }
async function sb(env, path, { method = "GET", body, token, headers = {}, raw = false } = {}) {
  const h = { apikey: env.SUPABASE_ANON_KEY, ...headers };
  if (token) h.Authorization = "Bearer " + token;
  if (body !== undefined && !(body instanceof Uint8Array) && !h["Content-Type"]) h["Content-Type"] = "application/json";
  const res = await transport(env).fetch(new Request(env.SUPABASE_URL + path, { method, headers: h, body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body), signal: AbortSignal.timeout(15000) }));
  if (raw) return res;
  const text = await res.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { ok: res.ok, status: res.status, data };
}

async function storeSession(env, s) {
  const exp = Number(s.expires_at) || Math.floor(Date.now() / 1000) + (Number(s.expires_in) || 3600);
  await env.DB.prepare("INSERT INTO saas_bridge_session(id,access_enc,refresh_enc,expires_at,updated_at) VALUES('supabase',?,?,?,?) ON CONFLICT(id) DO UPDATE SET access_enc=excluded.access_enc,refresh_enc=excluded.refresh_enc,expires_at=excluded.expires_at,updated_at=excluded.updated_at")
    .bind(await encryptSecret(env, s.access_token, "bridge:access"), await encryptSecret(env, s.refresh_token, "bridge:refresh"), exp, new Date().toISOString()).run();
  return s.access_token;
}
async function elevate(env, s) {
  // Step up to aal2 with the bridge account's own TOTP factor.
  if (jwtClaims(s.access_token).aal === "aal2") return s;
  const factor = (s.user?.factors ?? []).find((x) => x.factor_type === "totp" && x.status === "verified");
  if (!factor) fail(503, "BRIDGE_MFA_MISSING", "The legacy bridge account has no verified authenticator.");
  const ch = await sb(env, `/auth/v1/factors/${factor.id}/challenge`, { method: "POST", body: {}, token: s.access_token });
  if (!ch.ok || !ch.data?.id) fail(503, "BRIDGE_UNAVAILABLE", "The legacy system refused the MFA challenge.");
  const code = await totpAt(env.SUPABASE_BRIDGE_TOTP_SECRET, Math.floor(Date.now() / 30000));
  const vr = await sb(env, `/auth/v1/factors/${factor.id}/verify`, { method: "POST", body: { challenge_id: ch.data.id, code }, token: s.access_token });
  if (!vr.ok || !vr.data?.access_token) fail(503, "BRIDGE_UNAVAILABLE", "The legacy system refused the bridge MFA code.");
  return vr.data;
}
export async function bridgeToken(env, { force = false } = {}) {
  if (!bridgeConfigured(env)) fail(503, "BRIDGE_NOT_CONFIGURED", "The legacy modules are not connected yet.");
  const row = force ? null : await env.DB.prepare("SELECT * FROM saas_bridge_session WHERE id='supabase'").first();
  if (row && row.expires_at > Date.now() / 1000 + 90) return decryptSecret(env, row.access_enc, "bridge:access");
  if (row) {
    const r = await sb(env, "/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: await decryptSecret(env, row.refresh_enc, "bridge:refresh") } });
    if (r.ok && r.data?.access_token && jwtClaims(r.data.access_token).aal === "aal2") return storeSession(env, r.data);
  }
  const login = await sb(env, "/auth/v1/token?grant_type=password", { method: "POST", body: { email: env.SUPABASE_BRIDGE_EMAIL, password: env.SUPABASE_BRIDGE_PASSWORD } });
  if (!login.ok || !login.data?.access_token) fail(503, "BRIDGE_UNAVAILABLE", login.status === 429 ? "The legacy system is rate limiting sign-in. Try again shortly." : "The legacy bridge account could not sign in.");
  return storeSession(env, await elevate(env, login.data));
}
/** Authenticated Supabase call; re-authenticates once if the stored session was revoked. */
async function call(env, path, opts = {}) {
  let r = await sb(env, path, { ...opts, token: await bridgeToken(env) });
  if (r.status === 401) r = await sb(env, path, { ...opts, token: await bridgeToken(env, { force: true }) });
  if (!r.ok) {
    const msg = typeof r.data?.message === "string" ? r.data.message.slice(0, 200) : "";
    if (r.status === 400 || r.status === 409 || r.status === 422 || (r.status === 403 && msg)) fail(409, "LEGACY_REJECTED", msg || "The legacy system rejected the request.");
    if (r.status === 404) fail(404, "NOT_FOUND", "Record not found in the legacy system.");
    fail(503, "BRIDGE_UNAVAILABLE", "The legacy system is temporarily unavailable.");
  }
  return r.data;
}
const rest = (table, q) => `/rest/v1/${table}?${q}`;

// ---------------------------------------------------------------- input validation for declared fields
function fieldValue(fd, raw) {
  if ((raw === undefined || raw === null || raw === "") && fd.optional) return fd.type === "textarea" ? "" : null;
  switch (fd.type) {
    case "money": return v.money(raw, fd.name);
    case "bool": return v.bool(raw, fd.name);
    case "select": return v.oneOf(raw, fd.name, fd.options);
    case "ref": if (typeof raw !== "string" || !UUID.test(raw)) v.badInput(fd.name); return raw;
    case "code": { const s = String(raw ?? "").trim().toUpperCase(); if (!/^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(s)) v.badInput(fd.name, "Code: 2–32 characters, A–Z, 0–9, hyphen, underscore."); return s; }
    case "datetime": { const d = v.isoDate(raw, fd.name); if (Date.parse(d) > Date.now() + 60000) v.badInput(fd.name, "Date cannot be in the future."); return d; }
    case "textarea": return v.multiline(raw, fd.name, 2000);
    default: return v.text(raw, fd.name, { min: 1, max: fd.max ?? 160 });
  }
}
const pickFields = (m, body, partial) => {
  const out = {};
  for (const fd of m.fields ?? []) if (!partial || fd.name in body) out[fd.name] = fieldValue(fd, body[fd.name]);
  if (!Object.keys(out).length) v.badInput("body", "Nothing to save.");
  return out;
};
const rowId = (id) => { if (typeof id !== "string" || !UUID.test(id)) v.badInput("id"); return id; };

// ---------------------------------------------------------------- operations
export function createBridge({ db, env, admin, ipHash, can }) {
  const audit = (action, o) => auditStmt(db, { actorType: "admin", actorId: admin.id, action: "legacy." + action, ipHash, ...o }).run();
  const mod = (key, perm = "view") => {
    const m = MODULES[key];
    if (!m) fail(404, "NOT_FOUND", "Unknown legacy module.");
    if (!can(m[perm] ?? "__none__")) fail(403, "FORBIDDEN", "Your role does not allow this action.");
    return m;
  };
  const one = async (m, id) => (await call(env, rest(m.table, `select=${m.select ?? "*"}&id=eq.${rowId(id)}`)))?.[0] ?? fail(404, "NOT_FOUND", "Record not found.");

  return {
    async list(key, query) {
      const m = mod(key);
      const limit = Math.min(Number(query.get("limit")) || 500, 1000);
      const rows = await call(env, rest(m.table, `select=${m.select ?? "*"}&order=${m.order}&limit=${limit}`));
      return { module: key, rows: Array.isArray(rows) ? rows : [] };
    },
    async create(key, body) {
      const m = mod(key, "manage");
      if (!m.fields) fail(405, "READ_ONLY", "This module is read-only.");
      const values = pickFields(m, body, false);
      const data = await call(env, rest(m.table, `select=${m.select ?? "*"}`), { method: "POST", body: values, headers: { Prefer: "return=representation" } });
      await audit(key + ".create", { targetType: key, targetId: data?.[0]?.id, details: Object.fromEntries(Object.entries(values).filter(([k]) => k !== "notes")) });
      return data?.[0] ?? null;
    },
    async update(key, id, body) {
      const m = mod(key, "manage");
      if (!m.fields || m.appendOnly) fail(405, "READ_ONLY", "Records in this module cannot be edited.");
      const values = pickFields(m, body, true);
      const data = await call(env, rest(m.table, `id=eq.${rowId(id)}&select=${m.select ?? "*"}`), { method: "PATCH", body: values, headers: { Prefer: "return=representation" } });
      if (!data?.length) fail(404, "NOT_FOUND", "Record not found or not editable.");
      await audit(key + ".update", { targetType: key, targetId: id, details: values });
      return data[0];
    },

    /** Declared actions only. Returns the RPC result or document data. */
    async action(key, actionKey, id, body) {
      const m = MODULES[key];
      const a = m?.actions?.[actionKey];
      if (!a) fail(404, "NOT_FOUND", "Unknown action.");
      mod(key, a.read ? "view" : "manage");
      if (a.perm && !can(a.perm)) fail(403, "FORBIDDEN", "Your role does not allow this action.");
      const rpc = (fn, args) => call(env, `/rest/v1/rpc/${fn}`, { method: "POST", body: args });
      let result;
      switch (`${key}.${actionKey}`) {
        case "billing_drafts.create_draft":
          result = await rpc("saas_create_billing_draft", {
            p_subscription: rowId(body.subscription), p_kind: v.oneOf(body.kind, "kind", ["proforma", "tax_draft"]), p_months: v.int(body.months, "months", { min: 1, max: 120 }),
            p_gst: (() => { const n = Number(body.gst); if (!Number.isFinite(n) || n < 0 || n > 100 || Math.round(n * 100) !== n * 100) v.badInput("gst"); return n; })(),
            p_tax_mode: v.oneOf(body.tax_mode, "tax_mode", ["cgst_sgst", "igst", "none"]), p_sac: v.text(body.sac, "sac", { min: 1, max: 20 }), p_place: v.text(body.place, "place", { min: 1, max: 60 }),
          });
          break;
        case "billing_drafts.prepare_payment": result = await rpc("saas_prepare_proforma_payment", { p_document: rowId(id), p_term: rowId(body.term) }); break;
        case "billing_drafts.confirm_received": {
          const doc = await one(m, id);
          const amount = v.money(body.amount, "amount");
          if (amount !== Number(doc.total_minor)) fail(409, "AMOUNT_MISMATCH", "Received amount must exactly match the proforma total.");
          if (body.reviewed !== true) v.badInput("reviewed", "Confirm that you reviewed the bank or UPI statement.");
          result = await rpc("saas_confirm_proforma_received", { p_document: doc.id, p_amount: amount, p_reference: v.text(body.reference, "reference", { min: 1, max: 160 }), p_method: v.oneOf(body.method, "method", PAY_METHODS), p_paid_at: v.isoDate(body.paid_at, "paid_at"), p_reviewed: true });
          break;
        }
        case "billing_drafts.cancel_payment":
          result = await rpc("saas_cancel_proforma_payment", { p_document: rowId(id) });
          if (result !== true) fail(409, "LEGACY_REJECTED", "The payment link was already closed or paid.");
          break;
        case "billing_drafts.print": return { document: await one(m, id) };
        case "invoices.print": {
          const inv = await one(m, id);
          if (!inv.billing_document_id) fail(404, "NOT_FOUND", "This invoice has no reviewed document snapshot.");
          return { invoice: inv, document: await one(MODULES.billing_drafts, inv.billing_document_id) };
        }
        case "invoice_payments.receipt": {
          const pay = await one(m, id);
          const inv = await one(MODULES.invoices, pay.invoice_id);
          return { payment: pay, invoice: inv, document: inv.billing_document_id ? await one(MODULES.billing_drafts, inv.billing_document_id) : null };
        }
        case "subscription_terms.generate_invoice": result = await rpc("saas_generate_term_invoice", { p_term_id: rowId(id) }); break;
        case "companies.ledger": return rpc("saas_client_ledger", { p_company: rowId(id) });
        case "license_clients.create_key": {
          const token = "oc_lic_" + randomToken(32);
          const values = { product_id: rowId(body.product_id), label: v.text(body.label, "label", { min: 1, max: 100 }), token_hash: await sha256Hex(token) };
          const data = await call(env, rest(m.table, `select=${m.select}`), { method: "POST", body: values, headers: { Prefer: "return=representation" } });
          await audit("license_clients.create_key", { targetType: "license_clients", targetId: data?.[0]?.id, details: { product_id: values.product_id, label: values.label } });
          return { credential: data?.[0] ?? null, token, shown_once: true };
        }
        case "license_clients.revoke": {
          const data = await call(env, rest(m.table, `id=eq.${rowId(id)}&select=id,enabled`), { method: "PATCH", body: { enabled: false }, headers: { Prefer: "return=representation" } });
          if (!data?.length) fail(404, "NOT_FOUND", "Credential not found.");
          result = data[0];
          break;
        }
        default: fail(400, "INVALID_INPUT", "This action needs a file upload.");
      }
      await audit(`${key}.${actionKey}`, { targetType: key, targetId: id ?? "", details: { result: typeof result === "object" ? undefined : result } });
      return { result };
    },

    async uploadDocument(query, bytes, type) {
      const m = mod("documents", "manage");
      if (!DOC_TYPES.includes(type)) v.badInput("file", "Upload a PDF, PNG or JPEG file.");
      if (!bytes.length || bytes.length > MAX_DOC) v.badInput("file", "Files must be between 1 byte and 10 MB.");
      const meta = { company_id: rowId(query.get("company_id")), category: v.oneOf(query.get("category"), "category", ["agreement", "registration", "tax", "other"]), filename: v.text(query.get("filename"), "filename", { min: 1, max: 160 }).replace(/[\\/]/g, "_"), mime_type: type, size_bytes: bytes.length };
      const rec = (await call(env, rest(m.table, "select=*"), { method: "POST", body: meta, headers: { Prefer: "return=representation" } }))?.[0];
      if (!rec?.object_path) fail(503, "BRIDGE_UNAVAILABLE", "The legacy system did not accept the document record.");
      const path = "/storage/v1/object/saas-company-documents/" + rec.object_path.split("/").map(encodeURIComponent).join("/");
      const up = await sb(env, path, { method: "POST", body: bytes, token: await bridgeToken(env), headers: { "Content-Type": type, "x-upsert": "false" } });
      if (!up.ok) fail(503, "UPLOAD_FAILED", "The file upload failed; the pending record was kept. Retry the upload.");
      const done = await call(env, rest(m.table, `id=eq.${rec.id}&select=*`), { method: "PATCH", body: { status: "uploaded" }, headers: { Prefer: "return=representation" } });
      await audit("documents.upload", { targetType: "documents", targetId: rec.id, details: { company_id: meta.company_id, category: meta.category, filename: meta.filename, size_bytes: meta.size_bytes } });
      return done?.[0] ?? rec;
    },
    async downloadDocument(id) {
      const m = mod("documents");
      const rec = await one(m, id);
      if (!rec.object_path || rec.status !== "uploaded") fail(404, "NOT_FOUND", "This document has no uploaded file.");
      const res = await sb(env, "/storage/v1/object/authenticated/saas-company-documents/" + rec.object_path.split("/").map(encodeURIComponent).join("/"), { token: await bridgeToken(env), raw: true });
      if (!res.ok) fail(503, "BRIDGE_UNAVAILABLE", "The file could not be retrieved.");
      const type = DOC_TYPES.includes(rec.mime_type) ? rec.mime_type : "application/octet-stream";
      const name = String(rec.filename || "document").replace(/[^\w. -]/g, "_").slice(0, 120);
      return new Response(res.body, { headers: { "Content-Type": type, "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox" } });
    },
  };
}
