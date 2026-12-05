// Control-plane domain service. Callers authenticate and authorise before invoking (see api.mjs).
// Every mutation is one atomic D1 batch: precondition guards + change + audit row + HR outbox event.
import { auditStmt, SETUP_TTL_MS } from "./auth.mjs";
import { randomToken, sha256Hex } from "./crypto.mjs";
import { accessState, addMonths, buildSnapshot, computeLimits, quote, resolveFeatures } from "./entitlements.mjs";
import * as v from "./http.mjs";
import { fail } from "./http.mjs";
import { emailProvider, queueInvitationEmail, renderInvitation } from "./mailer.mjs";

const DAY = 86400000;
const nowIso = () => new Date().toISOString();
const all = async (stmt) => (await stmt.all()).results ?? [];
const guard = (db, sql, ...args) => db.prepare("INSERT INTO saas_guard(ok) SELECT " + sql).bind(...args);
const RESERVED_CODES = new Set(["ADMIN", "ROOT", "SAAS", "TEST", "DEMO", "SUPPORT", "ONECLICK", "SYSTEM"]);
const INVITE_TTL_MS = 7 * DAY;

export function createService({ db, env, admin, ipHash, origin = "https://saas.oneclicksolution.online" }) {
  const actor = admin?.id || "system";
  const audit = (action, o = {}) => auditStmt(db, { actorType: admin ? "admin" : "system", actorId: actor, action, ipHash, ...o });

  // Revision guard + bump + outbox event for any change that affects a client's entitlements.
  const touch = (clientId, expectedRevision) => {
    const s = [];
    if (expectedRevision != null) s.push(guard(db, "(SELECT revision FROM saas_clients WHERE id=?)=?", clientId, expectedRevision));
    s.push(db.prepare("UPDATE saas_clients SET revision=revision+1,updated_at=? WHERE id=?").bind(nowIso(), clientId));
    s.push(db.prepare("UPDATE saas_hr_outbox SET status='superseded' WHERE client_id=? AND status IN('pending','failed')").bind(clientId));
    s.push(db.prepare("INSERT INTO saas_hr_outbox(id,client_id,event_type,client_revision) SELECT ?,id,'entitlements.updated',revision FROM saas_clients WHERE id=?").bind(crypto.randomUUID(), clientId));
    return s;
  };
  const rev = (body) => v.int(body.revision, "revision", { min: 1 });

  async function getClientRow(clientId) {
    const c = await db.prepare("SELECT * FROM saas_clients WHERE id=?").bind(v.id(clientId, "client_id")).first();
    if (!c) fail(404, "NOT_FOUND", "Client not found.");
    return c;
  }
  async function currentSub(clientId) {
    return db.prepare("SELECT * FROM saas_subscriptions WHERE client_id=? AND status IN('trial','active','suspended')").bind(clientId).first();
  }
  async function getVersion(versionId) {
    const ver = await db.prepare("SELECT v.*,p.name AS plan_name,p.kind,p.client_id AS plan_client_id,p.status AS plan_status,p.tier_rank FROM saas_plan_versions v JOIN saas_plans p ON p.code=v.plan_code WHERE v.id=?").bind(v.id(versionId, "plan_version_id")).first();
    if (!ver) fail(404, "NOT_FOUND", "Plan version not found.");
    return ver;
  }
  function assertSellable(ver, clientId) {
    if (ver.status !== "published" || ver.plan_status !== "active") fail(409, "PLAN_NOT_SELLABLE", "That plan version is retired.");
    if (ver.plan_client_id && ver.plan_client_id !== clientId) fail(409, "PLAN_NOT_SELLABLE", "That custom plan belongs to another client.");
  }

  // ------------------------------------------------------------ client state & snapshot
  async function loadState(clientId) {
    const [client, subs, catalogue, addons, overrides, branding, invitations, usage, codes] = await db.batch([
      db.prepare("SELECT * FROM saas_clients WHERE id=?").bind(clientId),
      db.prepare("SELECT * FROM saas_subscriptions WHERE client_id=? ORDER BY (status IN('trial','active','suspended')) DESC, created_at DESC LIMIT 1").bind(clientId),
      db.prepare("SELECT feature_key,label,feature_group,module_key,requires_feature,status,addon_eligible,addon_price_minor,recommended_tier,description,sort_order FROM saas_features ORDER BY sort_order,label"),
      db.prepare("SELECT * FROM saas_client_addons WHERE client_id=? ORDER BY created_at DESC").bind(clientId),
      db.prepare("SELECT feature_key,enabled,reason,updated_by,updated_at FROM saas_client_feature_overrides WHERE client_id=?").bind(clientId),
      db.prepare("SELECT * FROM saas_client_branding WHERE client_id=?").bind(clientId),
      db.prepare("SELECT id,email,full_name,role,status,expires_at,hr_user_ref,created_at,accepted_at,revoked_at FROM saas_invitations WHERE client_id=? ORDER BY created_at DESC").bind(clientId),
      db.prepare("SELECT * FROM saas_client_usage WHERE client_id=?").bind(clientId),
      db.prepare("SELECT code,retired_at FROM saas_company_code_history WHERE client_id=? ORDER BY retired_at DESC").bind(clientId),
    ]);
    const c = client.results?.[0];
    if (!c) fail(404, "NOT_FOUND", "Client not found.");
    const sub = subs.results?.[0] ?? null;
    let version = null, plan = null, planFeatures = [];
    if (sub) {
      const [vr, pf] = await db.batch([
        db.prepare("SELECT v.*,p.name AS plan_name,p.kind,p.tier_rank FROM saas_plan_versions v JOIN saas_plans p ON p.code=v.plan_code WHERE v.id=?").bind(sub.plan_version_id),
        db.prepare("SELECT feature_key FROM saas_plan_version_features WHERE plan_version_id=?").bind(sub.plan_version_id),
      ]);
      version = vr.results?.[0] ?? null;
      plan = version ? { code: version.plan_code, name: version.plan_name, kind: version.kind } : null;
      planFeatures = (pf.results ?? []).map((r) => r.feature_key);
    }
    return { client: c, sub, version, plan, planFeatures, catalogue: catalogue.results ?? [], addons: addons.results ?? [], overrides: overrides.results ?? [], branding: branding.results?.[0] ?? null, invitations: invitations.results ?? [], usage: usage.results?.[0] ?? null, previousCodes: (codes.results ?? []).map((r) => r.code) };
  }

  /** Availability of a manually entered company code (for a new client, or for clientId when renaming). */
  async function codeStatus(raw, clientId = null) {
    const code = v.companyCode(raw);
    if (RESERVED_CODES.has(code)) return { code, available: false, reason: "reserved", message: "That code is reserved by ONE CLICK." };
    const [cur, hist] = await db.batch([
      db.prepare("SELECT id FROM saas_clients WHERE company_code=?").bind(code),
      db.prepare("SELECT client_id FROM saas_company_code_history WHERE code=?").bind(code),
    ]);
    const owner = cur.results?.[0]?.id, former = hist.results?.[0]?.client_id;
    if (owner && owner !== clientId) return { code, available: false, reason: "in_use", message: "Another client already uses this code." };
    if (owner && owner === clientId) return { code, available: true, reason: "current", message: "This is the client's current code." };
    if (former && former !== clientId) return { code, available: false, reason: "retired", message: "This code belonged to another client and stays reserved." };
    return { code, available: true, reason: former ? "own_previous" : "free", message: former ? "This client used this code before; it can be restored." : "Available." };
  }

  const svc = {
    loadState,
    async snapshot(clientId) { return buildSnapshot(await loadState(clientId)); },
    async checkCode(query) { return codeStatus(query.get("code") || "", query.get("client_id") || null); },

    // ---------------------------------------------------------- dashboard
    async dashboard() {
      const now = nowIso(), soon = new Date(Date.now() + 30 * DAY).toISOString();
      const [lc, subs, renewals, lapsed, util, outstanding, recent, outbox] = await db.batch([
        db.prepare("SELECT lifecycle,count(*) AS n FROM saas_clients GROUP BY lifecycle"),
        db.prepare("SELECT status,count(*) AS n,COALESCE(sum(total_amount_minor*1.0/billing_months),0) AS monthly FROM saas_subscriptions WHERE status IN('trial','active','suspended') GROUP BY status"),
        db.prepare("SELECT s.id,s.client_id,c.display_name,c.company_code,s.term_end,s.status,s.auto_renew,v.plan_code FROM saas_subscriptions s JOIN saas_clients c ON c.id=s.client_id JOIN saas_plan_versions v ON v.id=s.plan_version_id WHERE s.status IN('trial','active') AND s.term_end>? AND s.term_end<=? ORDER BY s.term_end LIMIT 20").bind(now, soon),
        db.prepare("SELECT s.id,s.client_id,c.display_name,c.company_code,s.term_end,s.grace_days,s.status FROM saas_subscriptions s JOIN saas_clients c ON c.id=s.client_id WHERE s.status IN('trial','active') AND s.term_end<=? ORDER BY s.term_end LIMIT 20").bind(now),
        db.prepare(`SELECT c.id AS client_id,c.display_name,c.company_code,u.active_employees,u.storage_used_bytes,s.licensed_employees,
          COALESCE(c.storage_quota_override_bytes,v.storage_bytes+(SELECT COALESCE(sum(quantity),0) FROM saas_client_addons a WHERE a.client_id=c.id AND a.status='active' AND a.addon_type='storage' AND a.starts_at<=? AND a.ends_at>?)) AS storage_quota,
          s.licensed_employees+(SELECT COALESCE(sum(quantity),0) FROM saas_client_addons a WHERE a.client_id=c.id AND a.status='active' AND a.addon_type='employees' AND a.starts_at<=? AND a.ends_at>?) AS seat_limit
          FROM saas_clients c JOIN saas_subscriptions s ON s.client_id=c.id AND s.status IN('trial','active','suspended') JOIN saas_plan_versions v ON v.id=s.plan_version_id JOIN saas_client_usage u ON u.client_id=c.id`).bind(now, now, now, now),
        db.prepare("SELECT COALESCE(sum(s.total_amount_minor-COALESCE((SELECT sum(amount_minor) FROM saas_payments p WHERE p.subscription_id=s.id),0)),0) AS due FROM saas_subscriptions s WHERE s.status IN('active','suspended','expired') AND s.total_amount_minor>COALESCE((SELECT sum(amount_minor) FROM saas_payments p WHERE p.subscription_id=s.id),0)"),
        db.prepare("SELECT id,at,actor_type,actor_id,action,target_type,target_id,client_id,outcome FROM saas_audit_log ORDER BY at DESC LIMIT 12"),
        db.prepare("SELECT status,count(*) AS n FROM saas_hr_outbox WHERE status IN('pending','failed') GROUP BY status"),
      ]);
      const alerts = (util.results ?? []).flatMap((r) => {
        const out = [];
        if (r.seat_limit > 0 && r.active_employees / r.seat_limit >= 0.9) out.push({ kind: "seats", client_id: r.client_id, display_name: r.display_name, company_code: r.company_code, used: r.active_employees, limit: r.seat_limit });
        if (r.storage_quota > 0 && r.storage_used_bytes / r.storage_quota >= 0.8) out.push({ kind: "storage", client_id: r.client_id, display_name: r.display_name, company_code: r.company_code, used: r.storage_used_bytes, limit: r.storage_quota });
        return out;
      });
      const byLifecycle = Object.fromEntries((lc.results ?? []).map((r) => [r.lifecycle, r.n]));
      const bySub = Object.fromEntries((subs.results ?? []).map((r) => [r.status, r.n]));
      const mrr = Math.round((subs.results ?? []).filter((r) => r.status === "active").reduce((s, r) => s + r.monthly, 0));
      return {
        clients: { total: Object.values(byLifecycle).reduce((a, b) => a + b, 0), ...byLifecycle },
        subscriptions: bySub, mrr_minor: mrr, outstanding_minor: outstanding.results?.[0]?.due ?? 0,
        renewals_due: renewals.results ?? [], lapsed: lapsed.results ?? [], alerts,
        recent_activity: recent.results ?? [],
        integration: Object.fromEntries((outbox.results ?? []).map((r) => [r.status, r.n])),
      };
    },

    // ---------------------------------------------------------- clients
    async listClients(query) {
      const lifecycle = query.get("lifecycle");
      if (lifecycle && !["draft", "onboarding", "active", "suspended", "archived"].includes(lifecycle)) v.badInput("lifecycle");
      const q = (query.get("q") || "").trim().slice(0, 80);
      const like = q ? "%" + q.replace(/[\\%_]/g, (m) => "\\" + m) + "%" : null;
      const now = nowIso();
      const rows = await all(db.prepare(`SELECT c.id,c.company_code,c.display_name,c.legal_name,c.lifecycle,c.lifecycle_reason,c.revision,c.contact_name,c.contact_email,c.created_at,c.activated_at,c.storage_quota_override_bytes,
        s.id AS subscription_id,s.status AS subscription_status,s.term_end,s.grace_days,s.licensed_employees,s.total_amount_minor,s.billing_months,
        v.plan_code,v.version AS plan_version,p.name AS plan_name,v.storage_bytes AS plan_storage_bytes,
        u.active_employees,u.storage_used_bytes,u.reported_at,
        b.logo_key IS NOT NULL AS has_logo,b.primary_color,
        (SELECT COALESCE(sum(quantity),0) FROM saas_client_addons a WHERE a.client_id=c.id AND a.status='active' AND a.addon_type='employees' AND a.starts_at<=? AND a.ends_at>?) AS extra_seats,
        (SELECT COALESCE(sum(quantity),0) FROM saas_client_addons a WHERE a.client_id=c.id AND a.status='active' AND a.addon_type='storage' AND a.starts_at<=? AND a.ends_at>?) AS extra_storage
        FROM saas_clients c
        LEFT JOIN saas_subscriptions s ON s.client_id=c.id AND s.status IN('trial','active','suspended')
        LEFT JOIN saas_plan_versions v ON v.id=s.plan_version_id LEFT JOIN saas_plans p ON p.code=v.plan_code
        LEFT JOIN saas_client_usage u ON u.client_id=c.id LEFT JOIN saas_client_branding b ON b.client_id=c.id
        WHERE (? IS NULL OR c.lifecycle=?) AND (? IS NULL OR c.display_name LIKE ? ESCAPE '\\' OR c.legal_name LIKE ? ESCAPE '\\' OR c.company_code LIKE ? ESCAPE '\\' OR c.contact_email LIKE ? ESCAPE '\\')
        ORDER BY CASE c.lifecycle WHEN 'archived' THEN 1 ELSE 0 END, c.display_name LIMIT 300`)
        .bind(now, now, now, now, lifecycle || null, lifecycle || null, like, like, like, like, like));
      return rows.map((r) => {
        const sub = r.subscription_id ? { id: r.subscription_id, status: r.subscription_status, term_end: r.term_end, grace_days: r.grace_days } : null;
        return { ...r, has_logo: !!r.has_logo, access: accessState(r, sub), seat_limit: sub ? r.licensed_employees + r.extra_seats : 0, storage_quota: sub ? (r.storage_quota_override_bytes ?? r.plan_storage_bytes + r.extra_storage) : 0 };
      });
    },

    async getClient(clientId) {
      const state = await loadState(v.id(clientId, "client_id"));
      const access = accessState(state.client, state.sub);
      const features = resolveFeatures(state);
      const limits = computeLimits(state);
      const [history, payments, plans, emails, requests] = await db.batch([
        db.prepare("SELECT s.*,v.plan_code,v.version AS plan_version FROM saas_subscriptions s JOIN saas_plan_versions v ON v.id=s.plan_version_id WHERE s.client_id=? ORDER BY s.created_at DESC LIMIT 50").bind(state.client.id),
        db.prepare("SELECT p.* FROM saas_payments p JOIN saas_subscriptions s ON s.id=p.subscription_id WHERE s.client_id=? ORDER BY p.received_at DESC LIMIT 100").bind(state.client.id),
        db.prepare("SELECT code,name FROM saas_plans WHERE client_id=?").bind(state.client.id),
        db.prepare("SELECT id,invitation_id,status,last_error,attempts,created_at,sent_at,delivered_at FROM saas_email_messages WHERE client_id=? ORDER BY created_at DESC LIMIT 100").bind(state.client.id),
        db.prepare("SELECT id,subscription_id,amount_minor,currency,gateway,status,checkout_url,expires_at,created_at,paid_at,last_error,note FROM saas_payment_requests WHERE client_id=? ORDER BY created_at DESC LIMIT 50").bind(state.client.id),
      ]);
      const latestEmail = new Map();
      for (const e of emails.results ?? []) if (!latestEmail.has(e.invitation_id)) latestEmail.set(e.invitation_id, e);
      const paid = new Map();
      for (const p of payments.results ?? []) paid.set(p.subscription_id, (paid.get(p.subscription_id) ?? 0) + p.amount_minor);
      return {
        ...state, access, features, limits,
        subscriptions: (history.results ?? []).map((s) => ({ ...s, paid_minor: paid.get(s.id) ?? 0, balance_minor: s.total_amount_minor - (paid.get(s.id) ?? 0) })),
        invitations: state.invitations.map((i) => ({ ...i, email_delivery: latestEmail.get(i.id) ?? null })),
        payments: payments.results ?? [], custom_plans: plans.results ?? [], payment_requests: requests.results ?? [],
        email_configured: !!emailProvider(env), previous_codes: state.previousCodes,
        snapshot: buildSnapshot(state),
      };
    },

    async createClient(body) {
      const legal = v.text(body.legal_name, "legal_name", { min: 2, max: 200 });
      const display = v.text(body.display_name || legal, "display_name", { min: 2, max: 120 });
      const input = {
        industry: v.text(body.industry, "industry", { max: 80, optional: true }),
        contact_name: v.text(body.contact_name, "contact_name", { min: 2, max: 120 }),
        contact_email: v.email(body.contact_email, "contact_email"),
        contact_phone: v.phone(body.contact_phone),
        gstin: v.gstin(body.gstin),
        address: v.multiline(body.address, "address", 500),
      };
      if (!body.company_code) v.badInput("company_code", "Enter the company code.");
      const st = await codeStatus(body.company_code);
      if (!st.available) fail(409, st.reason === "in_use" ? "CODE_TAKEN" : "CODE_RESERVED", st.message);
      const code = st.code;
      const id = crypto.randomUUID();
      await db.batch([
        db.prepare("INSERT INTO saas_clients(id,company_code,legal_name,display_name,industry,contact_name,contact_email,contact_phone,gstin,address,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
          .bind(id, code, legal, display, input.industry, input.contact_name, input.contact_email, input.contact_phone, input.gstin, input.address, actor),
        db.prepare("INSERT INTO saas_client_branding(client_id,brand_name) VALUES(?,?)").bind(id, display),
        audit("client.create", { targetType: "client", targetId: id, clientId: id, details: { company_code: code, legal_name: legal } }),
      ]);
      return { id, company_code: code, lifecycle: "draft", revision: 1 };
    },

    async updateClient(clientId, body) {
      const c = await getClientRow(clientId);
      const r = rev(body);
      const fields = {};
      if ("legal_name" in body) fields.legal_name = v.text(body.legal_name, "legal_name", { min: 2, max: 200 });
      if ("display_name" in body) fields.display_name = v.text(body.display_name, "display_name", { min: 2, max: 120 });
      if ("industry" in body) fields.industry = v.text(body.industry, "industry", { max: 80, optional: true });
      if ("contact_name" in body) fields.contact_name = v.text(body.contact_name, "contact_name", { min: 2, max: 120 });
      if ("contact_email" in body) fields.contact_email = v.email(body.contact_email, "contact_email");
      if ("contact_phone" in body) fields.contact_phone = v.phone(body.contact_phone);
      if ("gstin" in body) fields.gstin = v.gstin(body.gstin);
      if ("address" in body) fields.address = v.multiline(body.address, "address", 500);
      if ("company_code" in body) {
        const st = await codeStatus(body.company_code, c.id);
        if (!st.available) fail(409, st.reason === "in_use" ? "CODE_TAKEN" : "CODE_RESERVED", st.message);
        if (st.code !== c.company_code) {
          if (c.lifecycle === "archived") fail(409, "CLIENT_ARCHIVED", "Archived clients cannot be renamed.");
          fields.company_code = st.code;
        }
      }
      const keys = Object.keys(fields);
      if (!keys.length) v.badInput("body", "Nothing to update.");
      await db.batch([
        ...touch(c.id, r).slice(0, 1),
        db.prepare(`UPDATE saas_clients SET ${keys.map((k) => k + "=?").join(",")} WHERE id=?`).bind(...keys.map((k) => fields[k]), c.id),
        ...touch(c.id, null),
        audit("client.update", { targetType: "client", targetId: c.id, clientId: c.id, details: fields }),
        ...(fields.company_code ? [audit("client.code_change", { targetType: "client", targetId: c.id, clientId: c.id, details: { from: c.company_code, to: fields.company_code } })] : []),
      ]);
      return { id: c.id, revision: r + 1 };
    },

    async lifecycle(clientId, body) {
      const c = await getClientRow(clientId);
      const r = rev(body);
      const action = v.oneOf(body.action, "action", ["start_onboarding", "revert_to_draft", "activate", "suspend", "reactivate", "archive"]);
      const reason = ["suspend", "archive"].includes(action) ? v.text(body.reason, "reason", { min: 3, max: 300 }) : v.text(body.reason, "reason", { max: 300, optional: true });
      const target = { start_onboarding: "onboarding", revert_to_draft: "draft", activate: "active", suspend: "suspended", reactivate: "active", archive: "archived" }[action];
      const sub = await currentSub(c.id);
      if (action === "start_onboarding" && !sub) fail(409, "SUBSCRIPTION_REQUIRED", "Start a subscription or trial before onboarding.");
      if (action === "activate" || action === "reactivate") {
        if (!sub || !["trial", "active"].includes(sub.status) || Date.parse(sub.term_end) <= Date.now()) fail(409, "SUBSCRIPTION_REQUIRED", "An active, unexpired subscription is required.");
        const adminOk = await db.prepare("SELECT 1 FROM saas_invitations WHERE client_id=? AND role='client_admin' AND status='accepted'").bind(c.id).first();
        if (!adminOk) fail(409, "CLIENT_ADMIN_REQUIRED", "A client administrator must accept their invitation first.");
      }
      const stmts = [
        ...touch(c.id, r).slice(0, 1),
        db.prepare("UPDATE saas_clients SET lifecycle=?,lifecycle_reason=?,activated_at=CASE WHEN ?='active' AND activated_at IS NULL THEN ? ELSE activated_at END WHERE id=?").bind(target, reason, target, nowIso(), c.id),
      ];
      if (action === "archive") {
        stmts.push(db.prepare("UPDATE saas_subscriptions SET status='cancelled',status_reason=?,updated_at=? WHERE client_id=? AND status IN('trial','active','suspended')").bind("Client archived: " + reason, nowIso(), c.id));
        stmts.push(db.prepare("UPDATE saas_invitations SET status='revoked',revoked_at=? WHERE client_id=? AND status='pending'").bind(nowIso(), c.id));
      }
      stmts.push(...touch(c.id, null), audit("client.lifecycle." + action, { targetType: "client", targetId: c.id, clientId: c.id, details: { from: c.lifecycle, to: target, reason } }));
      await db.batch(stmts);
      return { id: c.id, lifecycle: target, revision: r + 1 };
    },

    // ---------------------------------------------------------- invitations
    async createInvitation(clientId, body) {
      const c = await getClientRow(clientId);
      const provider = emailProvider(env);
      const sendEmail = provider && body.send_email !== false;
      if (!["draft", "onboarding", "active"].includes(c.lifecycle)) fail(409, "CLIENT_NOT_OPEN", "Invitations are not available for suspended or archived clients.");
      const addr = v.email(body.email);
      const name = v.text(body.full_name, "full_name", { min: 2, max: 120 });
      const role = v.oneOf(body.role || "client_admin", "role", ["client_admin", "hr_admin"]);
      const existing = await db.prepare("SELECT id,status,expires_at FROM saas_invitations WHERE client_id=? AND email=? AND status IN('pending','accepted')").bind(c.id, addr).first();
      const stmts = [];
      if (existing?.status === "accepted") fail(409, "ALREADY_ACCEPTED", "That person is already an administrator for this client.");
      if (existing) stmts.push(db.prepare("UPDATE saas_invitations SET status='revoked',revoked_at=? WHERE id=? AND status='pending'").bind(nowIso(), existing.id));
      const token = randomToken(32), id = crypto.randomUUID(), expires = new Date(Date.now() + INVITE_TTL_MS).toISOString();
      const base = (env.HR_INVITE_URL || "https://hr.oneclicksolution.online/invite").replace(/[?#].*$/, "");
      const inviteUrl = `${base}#token=${token}`;
      stmts.push(
        db.prepare("INSERT INTO saas_invitations(id,client_id,email,full_name,role,token_hash,expires_at,created_by) VALUES(?,?,?,?,?,?,?,?)").bind(id, c.id, addr, name, role, await sha256Hex(token), expires, actor),
        audit(existing ? "invitation.reissue" : "invitation.create", { targetType: "invitation", targetId: id, clientId: c.id, details: { email: addr, role, replaced: existing?.id ?? null, delivery: sendEmail ? "email" : "manual_link" } }),
      );
      let messageId = null;
      if (sendEmail) {
        messageId = crypto.randomUUID();
        const brand = await db.prepare("SELECT primary_color,accent_color FROM saas_client_branding WHERE client_id=?").bind(c.id).first();
        const content = renderInvitation({ companyName: c.display_name, companyCode: c.company_code, fullName: name, role, inviteUrl, expiresAt: expires, brand: brand ?? {} });
        stmts.push(await queueInvitationEmail(env, db, { messageId, clientId: c.id, invitationId: id, to: addr, content, actor }));
      }
      await db.batch(stmts);
      // When emailed, the link is never shown to staff: only the invitee receives the single-use token.
      if (sendEmail) return { id, email: addr, role, expires_at: expires, company_code: c.company_code, delivery: { method: "email", status: "queued", message_id: messageId, provider } };
      return { id, email: addr, role, expires_at: expires, company_code: c.company_code, invite_url: inviteUrl, shown_once: true, delivery: { method: "manual_link", status: provider ? "not_requested" : "not_configured" } };
    },
    /** Resend = reissue: a fresh single-use link replaces the old one (which stops working), then it is emailed again. */
    async resendInvitation(invitationId, body = {}) {
      const inv = await db.prepare("SELECT * FROM saas_invitations WHERE id=?").bind(v.id(invitationId)).first();
      if (!inv) fail(404, "NOT_FOUND", "Invitation not found.");
      if (inv.status !== "pending") fail(409, "INVITATION_CLOSED", inv.status === "accepted" ? "This invitation was already accepted." : "This invitation was revoked. Create a new one.");
      return svc.createInvitation(inv.client_id, { email: inv.email, full_name: inv.full_name, role: inv.role, send_email: body.send_email });
    },
    async emailStatus() {
      const provider = emailProvider(env);
      const [counts, recent] = await db.batch([
        db.prepare("SELECT status,count(*) AS n FROM saas_email_messages GROUP BY status"),
        db.prepare("SELECT m.id,m.status,m.to_email,m.subject,m.attempts,m.last_error,m.created_at,m.sent_at,m.delivered_at,c.display_name,c.id AS client_id FROM saas_email_messages m JOIN saas_clients c ON c.id=m.client_id ORDER BY m.created_at DESC LIMIT 25"),
      ]);
      return { provider, configured: !!provider, from: provider ? env.EMAIL_FROM : null, webhook_configured: typeof env.RESEND_WEBHOOK_SECRET === "string" && env.RESEND_WEBHOOK_SECRET.length >= 16, counts: Object.fromEntries((counts.results ?? []).map((r) => [r.status, r.n])), recent: recent.results ?? [] };
    },
    async revokeInvitation(invitationId) {
      const inv = await db.prepare("SELECT * FROM saas_invitations WHERE id=?").bind(v.id(invitationId)).first();
      if (!inv) fail(404, "NOT_FOUND", "Invitation not found.");
      if (inv.status === "revoked") return { id: inv.id, status: "revoked" };
      const stmts = [
        db.prepare("UPDATE saas_invitations SET status='revoked',revoked_at=? WHERE id=? AND status=?").bind(nowIso(), inv.id, inv.status),
        guard(db, "changes()=1"),
        audit("invitation.revoke", { targetType: "invitation", targetId: inv.id, clientId: inv.client_id, details: { email: inv.email, was: inv.status } }),
      ];
      if (inv.status === "accepted") stmts.push(...touch(inv.client_id, null));
      await db.batch(stmts);
      return { id: inv.id, status: "revoked" };
    },

    // ---------------------------------------------------------- branding
    async updateBranding(clientId, body) {
      const c = await getClientRow(clientId);
      const r = rev(body);
      const name = v.text(body.brand_name, "brand_name", { min: 1, max: 120 });
      const primary = v.color(body.primary_color, "primary_color"), accent = v.color(body.accent_color, "accent_color");
      await db.batch([
        ...touch(c.id, r).slice(0, 1),
        db.prepare("INSERT INTO saas_client_branding(client_id,brand_name,primary_color,accent_color,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(client_id) DO UPDATE SET brand_name=excluded.brand_name,primary_color=excluded.primary_color,accent_color=excluded.accent_color,updated_at=excluded.updated_at").bind(c.id, name, primary, accent, nowIso()),
        ...touch(c.id, null),
        audit("branding.update", { targetType: "client", targetId: c.id, clientId: c.id, details: { brand_name: name, primary_color: primary, accent_color: accent } }),
      ]);
      return { revision: r + 1 };
    },
    async uploadLogo(clientId, revision, bytes, declaredType) {
      if (!env.FILES) fail(503, "STORAGE_UNAVAILABLE", "File storage is not configured.");
      const c = await getClientRow(clientId);
      const r = v.int(revision, "revision", { min: 1 });
      const type = sniffImage(bytes);
      if (!type || (declaredType && declaredType !== type)) fail(415, "UNSUPPORTED_IMAGE", "Upload a PNG, JPEG or WebP image.");
      if (bytes.length > 524288) fail(413, "IMAGE_TOO_LARGE", "Logo must be 512 KB or smaller.");
      const sha = await sha256Hex(bytes);
      const key = `branding/${c.id}/${sha}.${type.split("/")[1]}`;
      const old = await db.prepare("SELECT logo_key FROM saas_client_branding WHERE client_id=?").bind(c.id).first();
      await env.FILES.put(key, bytes, { httpMetadata: { contentType: type, cacheControl: "private, max-age=0" }, customMetadata: { client_id: c.id, uploaded_by: actor } });
      try {
        await db.batch([
          ...touch(c.id, r).slice(0, 1),
          db.prepare("UPDATE saas_client_branding SET logo_key=?,logo_sha256=?,logo_content_type=?,logo_bytes=?,updated_at=? WHERE client_id=?").bind(key, sha, type, bytes.length, nowIso(), c.id),
          ...touch(c.id, null),
          audit("branding.logo.upload", { targetType: "client", targetId: c.id, clientId: c.id, details: { sha256: sha, bytes: bytes.length, content_type: type } }),
        ]);
      } catch (e) {
        if (old?.logo_key !== key) await env.FILES.delete(key).catch(() => {});
        throw e;
      }
      if (old?.logo_key && old.logo_key !== key) await env.FILES.delete(old.logo_key).catch(() => {});
      return { sha256: sha, content_type: type, bytes: bytes.length, revision: r + 1 };
    },
    async removeLogo(clientId, body) {
      const c = await getClientRow(clientId);
      const r = rev(body);
      const old = await db.prepare("SELECT logo_key FROM saas_client_branding WHERE client_id=?").bind(c.id).first();
      await db.batch([
        ...touch(c.id, r).slice(0, 1),
        db.prepare("UPDATE saas_client_branding SET logo_key=NULL,logo_sha256=NULL,logo_content_type=NULL,logo_bytes=NULL,updated_at=? WHERE client_id=?").bind(nowIso(), c.id),
        ...touch(c.id, null),
        audit("branding.logo.remove", { targetType: "client", targetId: c.id, clientId: c.id }),
      ]);
      if (old?.logo_key && env.FILES) await env.FILES.delete(old.logo_key).catch(() => {});
      return { revision: r + 1 };
    },
    async logo(clientId) {
      const b = await db.prepare("SELECT logo_key,logo_content_type,logo_sha256 FROM saas_client_branding WHERE client_id=?").bind(v.id(clientId, "client_id")).first();
      if (!b?.logo_key || !env.FILES) return null;
      const obj = await env.FILES.get(b.logo_key);
      return obj ? { body: obj.body, type: b.logo_content_type, etag: b.logo_sha256 } : null;
    },

    // ---------------------------------------------------------- feature catalogue
    async listFeatures() {
      const [features, templates] = await db.batch([
        db.prepare("SELECT * FROM saas_features ORDER BY sort_order,label"),
        db.prepare("SELECT plan_code,feature_key FROM saas_plan_template_features"),
      ]);
      const t = {};
      for (const r of templates.results ?? []) (t[r.feature_key] ??= []).push(r.plan_code);
      return (features.results ?? []).map((f) => ({ ...f, templates: t[f.feature_key] ?? [] }));
    },
    async createFeature(body) {
      const key = v.featureKey(body.feature_key);
      if (["face_verification", "attendance_photo"].includes(key)) fail(400, "FEATURE_PROHIBITED", "That capability is prohibited by policy.");
      const f = featureFields(body, true);
      await db.batch([
        db.prepare("INSERT INTO saas_features(feature_key,label,feature_group,description,module_key,requires_feature,recommended_tier,status,addon_eligible,addon_price_minor,sort_order) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
          .bind(key, f.label, f.feature_group, f.description, f.module_key, f.requires_feature, f.recommended_tier, f.status, f.addon_eligible, f.addon_price_minor, f.sort_order),
        audit("feature.create", { targetType: "feature", targetId: key, details: { ...f } }),
      ]);
      return { feature_key: key };
    },
    async updateFeature(key, body) {
      v.featureKey(key);
      const cur = await db.prepare("SELECT * FROM saas_features WHERE feature_key=?").bind(key).first();
      if (!cur) fail(404, "NOT_FOUND", "Feature not found.");
      const f = featureFields({ ...cur, ...body }, false);
      if (f.requires_feature) {
        // Reject dependency cycles.
        let k = f.requires_feature, depth = 0;
        while (k && depth++ < 40) {
          if (k === key) fail(400, "DEPENDENCY_CYCLE", "That prerequisite would create a cycle.");
          k = (await db.prepare("SELECT requires_feature FROM saas_features WHERE feature_key=?").bind(k).first())?.requires_feature;
        }
      }
      // Entitlement-affecting edits fan out to every client currently using the feature.
      const affected = await all(db.prepare(`SELECT DISTINCT client_id FROM (SELECT s.client_id FROM saas_subscriptions s JOIN saas_plan_version_features pf ON pf.plan_version_id=s.plan_version_id WHERE s.status IN('trial','active','suspended') AND pf.feature_key=?
        UNION SELECT client_id FROM saas_client_addons WHERE feature_key=? AND status='active' UNION SELECT client_id FROM saas_client_feature_overrides WHERE feature_key=?)`).bind(key, key, key));
      const entitlementChange = f.status !== cur.status || f.requires_feature !== cur.requires_feature || f.module_key !== cur.module_key;
      await db.batch([
        db.prepare("UPDATE saas_features SET label=?,feature_group=?,description=?,module_key=?,requires_feature=?,recommended_tier=?,status=?,addon_eligible=?,addon_price_minor=?,sort_order=?,updated_at=? WHERE feature_key=?")
          .bind(f.label, f.feature_group, f.description, f.module_key, f.requires_feature, f.recommended_tier, f.status, f.addon_eligible, f.addon_price_minor, f.sort_order, nowIso(), key),
        ...(entitlementChange ? affected.flatMap((a) => touch(a.client_id, null)) : []),
        audit("feature.update", { targetType: "feature", targetId: key, details: { before: pick(cur, Object.keys(f)), after: f, clients_notified: entitlementChange ? affected.length : 0 } }),
      ]);
      return { feature_key: key, clients_notified: entitlementChange ? affected.length : 0 };
    },
    async setTemplateFeature(planCode, key, enabled) {
      const plan = await db.prepare("SELECT code,kind FROM saas_plans WHERE code=?").bind(String(planCode)).first();
      if (!plan) fail(404, "NOT_FOUND", "Plan not found.");
      v.featureKey(key); v.bool(enabled, "enabled");
      await db.batch([
        enabled ? db.prepare("INSERT INTO saas_plan_template_features(plan_code,feature_key) VALUES(?,?) ON CONFLICT DO NOTHING").bind(plan.code, key)
          : db.prepare("DELETE FROM saas_plan_template_features WHERE plan_code=? AND feature_key=?").bind(plan.code, key),
        audit("plan.template.feature", { targetType: "plan", targetId: plan.code, details: { feature_key: key, enabled, existing_subscriptions_changed: false } }),
      ]);
      return { plan_code: plan.code, feature_key: key, enabled };
    },

    // ---------------------------------------------------------- plans
    async listPlans() {
      const [plans, versions, vf, templates, usage] = await db.batch([
        db.prepare("SELECT p.*,c.display_name AS client_name FROM saas_plans p LEFT JOIN saas_clients c ON c.id=p.client_id ORDER BY p.kind,p.tier_rank,p.code"),
        db.prepare("SELECT * FROM saas_plan_versions ORDER BY plan_code,version DESC"),
        db.prepare("SELECT plan_version_id,feature_key FROM saas_plan_version_features"),
        db.prepare("SELECT plan_code,feature_key FROM saas_plan_template_features"),
        db.prepare("SELECT plan_version_id,count(*) AS n FROM saas_subscriptions WHERE status IN('trial','active','suspended') GROUP BY plan_version_id"),
      ]);
      const feats = groupBy(vf.results ?? [], "plan_version_id", "feature_key");
      const tmpl = groupBy(templates.results ?? [], "plan_code", "feature_key");
      const used = Object.fromEntries((usage.results ?? []).map((r) => [r.plan_version_id, r.n]));
      const vers = (versions.results ?? []).map((x) => ({ ...x, features: feats[x.id] ?? [], active_subscriptions: used[x.id] ?? 0 }));
      return (plans.results ?? []).map((p) => ({ ...p, template_features: tmpl[p.code] ?? [], versions: vers.filter((x) => x.plan_code === p.code) }));
    },
    async createCustomPlan(body) {
      const c = await getClientRow(body.client_id);
      const name = v.text(body.name, "name", { min: 2, max: 120 });
      const suffix = c.company_code.replace(/[^A-Z0-9]/g, "").slice(0, 12);
      const n = (await db.prepare("SELECT count(*) AS n FROM saas_plans WHERE client_id=?").bind(c.id).first()).n + 1;
      const code = `CUSTOM-${suffix}${n > 1 ? "-" + n : ""}`;
      await db.batch([
        db.prepare("INSERT INTO saas_plans(code,name,kind,tier_rank,client_id,description) VALUES(?,?,'custom',4,?,?)").bind(code, name, c.id, v.multiline(body.description, "description", 500)),
        audit("plan.custom.create", { targetType: "plan", targetId: code, clientId: c.id, details: { name } }),
      ]);
      return { code };
    },
    async publishVersion(planCode, body) {
      const plan = await db.prepare("SELECT * FROM saas_plans WHERE code=?").bind(String(planCode)).first();
      if (!plan) fail(404, "NOT_FOUND", "Plan not found.");
      if (plan.status !== "active") fail(409, "PLAN_RETIRED", "This plan is retired.");
      const terms = {
        price_minor: v.money(body.price, "price"),
        pricing_mode: v.oneOf(body.pricing_mode, "pricing_mode", ["per_company", "per_employee"]),
        billing_months: v.oneOf(Number(body.billing_months), "billing_months", [1, 3, 6, 12]),
        employee_limit: v.int(body.employee_limit, "employee_limit", { min: 1, max: 1000000 }),
        storage_bytes: v.int(body.storage_bytes, "storage_bytes", { min: 0, max: 1099511627776000 }),
        trial_days: v.int(body.trial_days ?? 0, "trial_days", { min: 0, max: 90 }),
        notes: v.multiline(body.notes, "notes", 500),
      };
      if (!Array.isArray(body.features) || body.features.length > 200) v.badInput("features");
      const features = [...new Set(body.features.map((k) => v.featureKey(k)))];
      const catalogue = new Map((await all(db.prepare("SELECT feature_key,status,requires_feature FROM saas_features"))).map((f) => [f.feature_key, f]));
      for (const k of features) {
        const f = catalogue.get(k);
        if (!f) fail(400, "UNKNOWN_FEATURE", `Unknown feature: ${k}`);
        if (f.status === "retired") fail(400, "FEATURE_RETIRED", `Retired feature cannot be sold: ${k}`);
        if (f.requires_feature && !features.includes(f.requires_feature)) fail(400, "PREREQUISITE_MISSING", `${k} requires ${f.requires_feature}; include it too.`);
      }
      const id = crypto.randomUUID();
      const next = ((await db.prepare("SELECT MAX(version) AS m FROM saas_plan_versions WHERE plan_code=?").bind(plan.code).first())?.m ?? 0) + 1;
      await db.batch([
        db.prepare("INSERT INTO saas_plan_versions(id,plan_code,version,price_minor,pricing_mode,billing_months,employee_limit,storage_bytes,trial_days,notes,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
          .bind(id, plan.code, next, terms.price_minor, terms.pricing_mode, terms.billing_months, terms.employee_limit, terms.storage_bytes, terms.trial_days, terms.notes, actor),
        ...features.map((k) => db.prepare("INSERT INTO saas_plan_version_features(plan_version_id,feature_key) VALUES(?,?)").bind(id, k)),
        audit("plan.version.publish", { targetType: "plan_version", targetId: id, details: { plan_code: plan.code, version: next, ...terms, features } }),
      ]);
      return { id, plan_code: plan.code, version: next };
    },
    async retireVersion(versionId) {
      const ver = await getVersion(versionId);
      if (ver.status === "retired") return { id: ver.id, status: "retired" };
      await db.batch([
        db.prepare("UPDATE saas_plan_versions SET status='retired' WHERE id=?").bind(ver.id),
        audit("plan.version.retire", { targetType: "plan_version", targetId: ver.id, details: { plan_code: ver.plan_code, version: ver.version, note: "Existing subscriptions keep their terms until renewal." } }),
      ]);
      return { id: ver.id, status: "retired" };
    },

    // ---------------------------------------------------------- subscriptions & pricing
    async quote(body) {
      const c = await getClientRow(body.client_id);
      const ver = await getVersion(body.plan_version_id);
      assertSellable(ver, c.id);
      const seats = v.int(body.licensed_employees ?? ver.employee_limit, "licensed_employees", { min: 1, max: ver.employee_limit });
      const now = Date.now();
      const addons = (await all(db.prepare("SELECT * FROM saas_client_addons WHERE client_id=? AND status='active'").bind(c.id))).filter((a) => Date.parse(a.ends_at) > now);
      const discount = body.discount ? v.money(body.discount, "discount") : 0;
      const result = body.kind === "trial" ? { months: 0, unit_price_minor: ver.price_minor, base_amount_minor: 0, addons_amount_minor: 0, discount_minor: 0, total_amount_minor: 0 } : quote({ version: ver, licensedEmployees: seats, addons, discountMinor: discount });
      const cur = await currentSub(c.id);
      const credit = body.include_credit && cur ? prorationCredit(cur) : 0;
      return { ...result, proration_credit_minor: Math.min(credit, result.total_amount_minor), total_after_credit_minor: Math.max(0, result.total_amount_minor - credit), licensed_employees: seats, pricing_mode: ver.pricing_mode, billing_months: ver.billing_months };
    },

    async startSubscription(clientId, body) {
      const c = await getClientRow(clientId);
      const r = rev(body);
      if (["archived", "suspended"].includes(c.lifecycle)) fail(409, "CLIENT_NOT_OPEN", "Reactivate the client before starting a subscription.");
      if (await currentSub(c.id)) fail(409, "SUBSCRIPTION_EXISTS", "This client already has a current subscription. Renew or change plan instead.");
      const ver = await getVersion(body.plan_version_id);
      assertSellable(ver, c.id);
      const kind = v.oneOf(body.kind || "paid", "kind", ["paid", "trial"]);
      if (kind === "trial" && ver.trial_days < 1) fail(409, "NO_TRIAL", "This plan version does not offer a trial.");
      const start = body.term_start ? v.isoDate(body.term_start, "term_start") : nowIso();
      if (Date.parse(start) < Date.now() - 31 * DAY) fail(400, "INVALID_INPUT", "Start date cannot be more than 31 days in the past.");
      return insertSubscription({ c, r, ver, kind, start, body, renewedFrom: null, supersede: null, action: "subscription.start" });
    },

    async renew(subscriptionId, body) {
      const sub = await db.prepare("SELECT * FROM saas_subscriptions WHERE id=?").bind(v.id(subscriptionId)).first();
      if (!sub) fail(404, "NOT_FOUND", "Subscription not found.");
      const c = await getClientRow(sub.client_id);
      const r = rev(body);
      if (c.lifecycle === "archived") fail(409, "CLIENT_NOT_OPEN", "Archived clients cannot be renewed.");
      const cur = await currentSub(c.id);
      if (cur && cur.id !== sub.id) fail(409, "NOT_CURRENT", "Only the current subscription can be renewed.");
      if (!cur) {
        const latest = await db.prepare("SELECT id FROM saas_subscriptions WHERE client_id=? ORDER BY created_at DESC LIMIT 1").bind(c.id).first();
        if (latest?.id !== sub.id) fail(409, "NOT_CURRENT", "Only the latest subscription can be renewed.");
      }
      if (sub.status === "suspended") fail(409, "SUSPENDED", "Resume the subscription before renewing.");
      const ver = await getVersion(body.plan_version_id || sub.plan_version_id);
      assertSellable(ver, c.id);
      // Contiguous renewal while current; immediate restart after lapse.
      const start = cur && Date.parse(cur.term_end) > Date.now() ? cur.term_end : nowIso();
      return insertSubscription({ c, r, ver, kind: "paid", start, body: { licensed_employees: sub.licensed_employees, auto_renew: sub.auto_renew === 1, grace_days: sub.grace_days, ...body }, renewedFrom: sub.id, supersede: cur, action: "subscription.renew" });
    },

    async changePlan(subscriptionId, body) {
      const cur = await db.prepare("SELECT * FROM saas_subscriptions WHERE id=? AND status IN('trial','active')").bind(v.id(subscriptionId)).first();
      if (!cur) fail(409, "NOT_CURRENT", "Only a current trial or active subscription can change plan.");
      const c = await getClientRow(cur.client_id);
      const r = rev(body);
      const ver = await getVersion(body.plan_version_id);
      assertSellable(ver, c.id);
      const credit = cur.status === "trial" ? 0 : prorationCredit(cur);
      return insertSubscription({ c, r, ver, kind: "paid", start: nowIso(), body: { licensed_employees: Math.min(cur.licensed_employees, ver.employee_limit), auto_renew: cur.auto_renew === 1, grace_days: cur.grace_days, ...body }, renewedFrom: cur.id, supersede: cur, action: "subscription.change_plan", credit });
    },

    async setSubscriptionStatus(subscriptionId, body) {
      const sub = await db.prepare("SELECT * FROM saas_subscriptions WHERE id=?").bind(v.id(subscriptionId)).first();
      if (!sub) fail(404, "NOT_FOUND", "Subscription not found.");
      const r = rev(body);
      const action = v.oneOf(body.action, "action", ["suspend", "resume", "cancel"]);
      const reason = action === "resume" ? v.text(body.reason, "reason", { max: 300, optional: true }) : v.text(body.reason, "reason", { min: 3, max: 300 });
      const allowed = { suspend: ["trial", "active"], resume: ["suspended"], cancel: ["trial", "active", "suspended"] }[action];
      if (!allowed.includes(sub.status)) fail(409, "INVALID_STATE", `Cannot ${action} a ${sub.status} subscription.`);
      let next = { suspend: "suspended", cancel: "cancelled" }[action];
      if (action === "resume") {
        // A resumed subscription returns to trial when it was created as a zero-value trial.
        next = sub.total_amount_minor === 0 && sub.base_amount_minor === 0 ? "trial" : "active";
        if (Date.parse(sub.term_end) + sub.grace_days * DAY <= Date.now()) next = "expired";
      }
      await db.batch([
        ...touch(sub.client_id, r).slice(0, 1),
        db.prepare("UPDATE saas_subscriptions SET status=?,status_reason=?,updated_at=? WHERE id=? AND status=?").bind(next, reason, nowIso(), sub.id, sub.status),
        guard(db, "changes()=1"),
        ...touch(sub.client_id, null),
        audit("subscription." + action, { targetType: "subscription", targetId: sub.id, clientId: sub.client_id, details: { from: sub.status, to: next, reason } }),
      ]);
      return { id: sub.id, status: next, revision: r + 1 };
    },

    async updateSubscription(subscriptionId, body) {
      const sub = await db.prepare("SELECT s.*,v.employee_limit FROM saas_subscriptions s JOIN saas_plan_versions v ON v.id=s.plan_version_id WHERE s.id=? AND s.status IN('trial','active','suspended')").bind(v.id(subscriptionId)).first();
      if (!sub) fail(409, "NOT_CURRENT", "Only the current subscription can be edited.");
      const r = rev(body);
      const sets = [], args = [], details = {};
      if ("licensed_employees" in body) {
        const seats = v.int(body.licensed_employees, "licensed_employees", { min: 1, max: sub.employee_limit });
        const used = (await db.prepare("SELECT active_employees FROM saas_client_usage WHERE client_id=?").bind(sub.client_id).first())?.active_employees ?? 0;
        if (seats < used) fail(409, "SEATS_BELOW_USAGE", `${used} employees are active; reduce employees in HR first.`);
        sets.push("licensed_employees=?"); args.push(seats); details.licensed_employees = { from: sub.licensed_employees, to: seats };
      }
      if ("auto_renew" in body) { sets.push("auto_renew=?"); args.push(v.bool(body.auto_renew, "auto_renew") ? 1 : 0); details.auto_renew = body.auto_renew; }
      if ("grace_days" in body) { sets.push("grace_days=?"); args.push(v.int(body.grace_days, "grace_days", { min: 0, max: 30 })); details.grace_days = body.grace_days; }
      if (!sets.length) v.badInput("body", "Nothing to update.");
      await db.batch([
        ...touch(sub.client_id, r).slice(0, 1),
        db.prepare(`UPDATE saas_subscriptions SET ${sets.join(",")},updated_at=? WHERE id=?`).bind(...args, nowIso(), sub.id),
        ...touch(sub.client_id, null),
        audit("subscription.update", { targetType: "subscription", targetId: sub.id, clientId: sub.client_id, details }),
      ]);
      return { id: sub.id, revision: r + 1 };
    },

    async recordPayment(subscriptionId, body) {
      const sub = await db.prepare("SELECT * FROM saas_subscriptions WHERE id=?").bind(v.id(subscriptionId)).first();
      if (!sub) fail(404, "NOT_FOUND", "Subscription not found.");
      const amount = v.money(body.amount, "amount");
      if (amount <= 0) v.badInput("amount", "Amount must be greater than zero.");
      const paid = (await db.prepare("SELECT COALESCE(sum(amount_minor),0) AS p FROM saas_payments WHERE subscription_id=?").bind(sub.id).first()).p;
      if (paid + amount > sub.total_amount_minor) fail(409, "OVERPAYMENT", "Payment exceeds the outstanding balance for this term.");
      const id = crypto.randomUUID();
      const p = { method: v.oneOf(body.method, "method", ["bank_transfer", "upi", "cheque", "card", "cash", "other"]), reference: v.text(body.reference, "reference", { min: 1, max: 120 }), received_at: v.isoDate(body.received_at || nowIso(), "received_at") };
      if (Date.parse(p.received_at) > Date.now() + 60000) v.badInput("received_at", "Payment date cannot be in the future.");
      await db.batch([
        db.prepare("INSERT INTO saas_payments(id,subscription_id,amount_minor,method,reference,received_at,recorded_by) VALUES(?,?,?,?,?,?,?)").bind(id, sub.id, amount, p.method, p.reference, p.received_at, actor),
        guard(db, "(SELECT COALESCE(sum(amount_minor),0) FROM saas_payments WHERE subscription_id=?)<=?", sub.id, sub.total_amount_minor),
        audit("payment.record", { targetType: "subscription", targetId: sub.id, clientId: sub.client_id, details: { amount_minor: amount, ...p } }),
      ]);
      return { id, balance_minor: sub.total_amount_minor - paid - amount };
    },

    // ---------------------------------------------------------- add-ons, overrides, storage
    async createAddon(clientId, body) {
      const c = await getClientRow(clientId);
      const r = rev(body);
      const sub = await currentSub(c.id);
      if (!sub) fail(409, "SUBSCRIPTION_REQUIRED", "Add-ons require a current subscription.");
      const type = v.oneOf(body.addon_type, "addon_type", ["feature", "employees", "storage"]);
      let feature = null, quantity = 1;
      if (type === "feature") {
        feature = v.featureKey(body.feature_key);
        const f = await db.prepare("SELECT addon_eligible,status,requires_feature FROM saas_features WHERE feature_key=?").bind(feature).first();
        if (!f || !f.addon_eligible || !["available", "beta"].includes(f.status)) fail(409, "NOT_ADDON_ELIGIBLE", "That feature is not sold as an add-on.");
        const dup = await db.prepare("SELECT 1 FROM saas_client_addons WHERE client_id=? AND feature_key=? AND status='active' AND ends_at>?").bind(c.id, feature, nowIso()).first();
        if (dup) fail(409, "ADDON_EXISTS", "This client already has that add-on.");
      } else quantity = v.int(body.quantity, "quantity", { min: 1, max: type === "storage" ? 1099511627776000 : 1000000 });
      const price = v.money(body.price ?? "0", "price");
      const starts = body.starts_at ? v.isoDate(body.starts_at, "starts_at") : nowIso();
      const ends = body.ends_at ? v.isoDate(body.ends_at, "ends_at") : sub.term_end;
      if (Date.parse(ends) <= Date.parse(starts) || Date.parse(ends) <= Date.now()) v.badInput("ends_at", "End date must be in the future and after the start date.");
      if (type === "feature") {
        // Refuse to sell an add-on that would not actually take effect.
        const state = await loadState(c.id);
        const sim = resolveFeatures({ ...state, addons: [...state.addons, { addon_type: "feature", feature_key: feature, status: "active", starts_at: starts, ends_at: ends }], now: Math.max(Date.now(), Date.parse(starts)) + 1 });
        const row = sim.find((x) => x.feature_key === feature);
        if (!row?.effective) {
          if (row?.blocked === "switched_off") fail(409, "FEATURE_SWITCHED_OFF", "This feature is switched off for the client. Clear the override first.");
          const missing = []; let k = row?.requires_feature;
          while (k && missing.length < 10) { const d = sim.find((x) => x.feature_key === k); if (d?.effective) break; missing.push(k); k = d?.requires_feature; }
          fail(409, "PREREQUISITE_MISSING", `This add-on needs ${missing.join(" → ") || "a prerequisite"}, which the client's plan does not include. Add the prerequisite first or choose a higher plan.`, { missing });
        }
      }
      const id = crypto.randomUUID();
      await db.batch([
        ...touch(c.id, r).slice(0, 1),
        db.prepare("INSERT INTO saas_client_addons(id,client_id,addon_type,feature_key,quantity,price_minor,starts_at,ends_at,note,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)").bind(id, c.id, type, feature, quantity, price, starts, ends, v.multiline(body.note, "note", 300), actor),
        ...touch(c.id, null),
        audit("addon.create", { targetType: "addon", targetId: id, clientId: c.id, details: { addon_type: type, feature_key: feature, quantity, price_minor: price, starts_at: starts, ends_at: ends } }),
      ]);
      return { id, revision: r + 1 };
    },
    async revokeAddon(addonId, body) {
      const a = await db.prepare("SELECT * FROM saas_client_addons WHERE id=?").bind(v.id(addonId)).first();
      if (!a) fail(404, "NOT_FOUND", "Add-on not found.");
      if (a.status === "revoked") return { id: a.id, status: "revoked" };
      const r = rev(body);
      const now = nowIso();
      const stmts = [...touch(a.client_id, r).slice(0, 1), db.prepare("UPDATE saas_client_addons SET status='revoked',revoked_at=? WHERE id=? AND status='active'").bind(now, a.id)];
      if (a.addon_type === "employees") stmts.push(guard(db, `COALESCE((SELECT licensed_employees FROM saas_subscriptions WHERE client_id=? AND status IN('trial','active','suspended')),0)
        +(SELECT COALESCE(sum(quantity),0) FROM saas_client_addons WHERE client_id=? AND status='active' AND addon_type='employees' AND starts_at<=? AND ends_at>?)
        >=COALESCE((SELECT active_employees FROM saas_client_usage WHERE client_id=?),0)`, a.client_id, a.client_id, now, now, a.client_id));
      if (a.addon_type === "storage") stmts.push(guard(db, `(SELECT COALESCE(c.storage_quota_override_bytes,v.storage_bytes+(SELECT COALESCE(sum(quantity),0) FROM saas_client_addons x WHERE x.client_id=c.id AND x.status='active' AND x.addon_type='storage' AND x.starts_at<=? AND x.ends_at>?))
        FROM saas_clients c JOIN saas_subscriptions s ON s.client_id=c.id AND s.status IN('trial','active','suspended') JOIN saas_plan_versions v ON v.id=s.plan_version_id WHERE c.id=?)>=COALESCE((SELECT storage_used_bytes FROM saas_client_usage WHERE client_id=?),0)`, now, now, a.client_id, a.client_id));
      stmts.push(...touch(a.client_id, null), audit("addon.revoke", { targetType: "addon", targetId: a.id, clientId: a.client_id, details: { addon_type: a.addon_type, feature_key: a.feature_key, quantity: a.quantity } }));
      await db.batch(stmts).catch((e) => {
        if (String(e?.message).includes("SAAS_PRECONDITION_FAILED") && a.addon_type !== "feature") fail(409, "IN_USE", `Revoking would put the client over its ${a.addon_type === "storage" ? "storage quota" : "seat limit"}, or the record changed. Reload and try again.`);
        throw e;
      });
      return { id: a.id, status: "revoked", revision: r + 1 };
    },
    async setFeatureOverride(clientId, key, body, canComplimentary) {
      const c = await getClientRow(clientId);
      v.featureKey(key);
      const r = rev(body);
      const f = await db.prepare("SELECT feature_key FROM saas_features WHERE feature_key=?").bind(key).first();
      if (!f) fail(404, "NOT_FOUND", "Feature not found.");
      const stmts = [...touch(c.id, r).slice(0, 1)];
      let details;
      if (body.enabled === null) {
        stmts.push(db.prepare("DELETE FROM saas_client_feature_overrides WHERE client_id=? AND feature_key=?").bind(c.id, key));
        details = { feature_key: key, override: "cleared" };
      } else {
        const enabled = v.bool(body.enabled, "enabled");
        const reason = v.text(body.reason, "reason", { min: 3, max: 300 });
        if (enabled) {
          const state = await loadState(c.id);
          const row = resolveFeatures(state).find((x) => x.feature_key === key);
          if (!row?.source || row.source === "complimentary") {
            if (!canComplimentary) fail(403, "FORBIDDEN", "Only a Super Admin can grant a complimentary feature.");
          }
        }
        stmts.push(db.prepare("INSERT INTO saas_client_feature_overrides(client_id,feature_key,enabled,reason,updated_by,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(client_id,feature_key) DO UPDATE SET enabled=excluded.enabled,reason=excluded.reason,updated_by=excluded.updated_by,updated_at=excluded.updated_at").bind(c.id, key, enabled ? 1 : 0, reason, actor, nowIso()));
        details = { feature_key: key, enabled, reason };
      }
      stmts.push(...touch(c.id, null), audit("client.feature.override", { targetType: "client", targetId: c.id, clientId: c.id, details }));
      await db.batch(stmts);
      return { revision: r + 1 };
    },
    async setStorageQuota(clientId, body) {
      const c = await getClientRow(clientId);
      const r = rev(body);
      const quota = body.quota_bytes === null ? null : v.int(body.quota_bytes, "quota_bytes", { min: 0, max: 1099511627776000 });
      const used = (await db.prepare("SELECT storage_used_bytes FROM saas_client_usage WHERE client_id=?").bind(c.id).first())?.storage_used_bytes ?? 0;
      if (quota !== null && quota < used) fail(409, "QUOTA_BELOW_USAGE", "The quota cannot be lower than the storage already in use.");
      await db.batch([
        ...touch(c.id, r).slice(0, 1),
        db.prepare("UPDATE saas_clients SET storage_quota_override_bytes=? WHERE id=?").bind(quota, c.id),
        guard(db, "? IS NULL OR ?>=COALESCE((SELECT storage_used_bytes FROM saas_client_usage WHERE client_id=?),0)", quota, quota, c.id),
        ...touch(c.id, null),
        audit("client.storage.quota", { targetType: "client", targetId: c.id, clientId: c.id, details: { from: c.storage_quota_override_bytes, to: quota } }),
      ]);
      return { revision: r + 1 };
    },

    // ---------------------------------------------------------- admins (staff)
    async listAdmins() {
      return all(db.prepare("SELECT id,email,display_name,role,status,totp_enabled,last_login_at,locked_until,created_at,setup_expires_at FROM saas_admins ORDER BY status='disabled',display_name"));
    },
    async createAdmin(body) {
      const addr = v.email(body.email);
      const name = v.text(body.display_name, "display_name", { min: 2, max: 120 });
      const role = v.oneOf(body.role, "role", ["super_admin", "csm", "billing", "viewer"]);
      const token = randomToken(32), id = crypto.randomUUID(), expires = new Date(Date.now() + SETUP_TTL_MS).toISOString();
      await db.batch([
        db.prepare("INSERT INTO saas_admins(id,email,display_name,role,status,setup_token_hash,setup_expires_at,created_by) VALUES(?,?,?,?,'invited',?,?,?)").bind(id, addr, name, role, await sha256Hex(token), expires, actor),
        audit("admin.invite", { targetType: "admin", targetId: id, details: { email: addr, role } }),
      ]);
      return { id, setup_url: `${origin}/control/#/setup/${token}`, expires_at: expires, shown_once: true };
    },
    async updateAdmin(adminId, body) {
      v.id(adminId);
      if (adminId === actor) fail(409, "SELF_CHANGE", "You cannot change your own role or status.");
      const cur = await db.prepare("SELECT * FROM saas_admins WHERE id=?").bind(adminId).first();
      if (!cur) fail(404, "NOT_FOUND", "Admin not found.");
      const role = "role" in body ? v.oneOf(body.role, "role", ["super_admin", "csm", "billing", "viewer"]) : cur.role;
      let status = cur.status;
      if ("status" in body) {
        status = v.oneOf(body.status, "status", ["active", "disabled"]);
        if (status === "active" && !cur.password_hash) status = "invited";
      }
      await db.batch([
        db.prepare("UPDATE saas_admins SET role=?,status=?,updated_at=? WHERE id=?").bind(role, status, nowIso(), adminId),
        db.prepare("UPDATE saas_sessions SET revoked_at=? WHERE admin_id=? AND revoked_at IS NULL").bind(nowIso(), adminId),
        audit("admin.update", { targetType: "admin", targetId: adminId, details: { role: { from: cur.role, to: role }, status: { from: cur.status, to: status } } }),
      ]);
      return { id: adminId, role, status };
    },
    async resetAdmin(adminId) {
      v.id(adminId);
      if (adminId === actor) fail(409, "SELF_CHANGE", "Use change password for your own account.");
      const cur = await db.prepare("SELECT * FROM saas_admins WHERE id=?").bind(adminId).first();
      if (!cur) fail(404, "NOT_FOUND", "Admin not found.");
      if (cur.status === "disabled") fail(409, "DISABLED", "Re-enable the account before resetting it.");
      const token = randomToken(32), expires = new Date(Date.now() + SETUP_TTL_MS).toISOString();
      await db.batch([
        db.prepare("UPDATE saas_admins SET status='invited',password_hash=NULL,totp_enabled=0,totp_secret_enc=NULL,totp_last_step=0,setup_token_hash=?,setup_expires_at=?,failed_attempts=0,locked_until=NULL,updated_at=? WHERE id=?").bind(await sha256Hex(token), expires, nowIso(), adminId),
        db.prepare("UPDATE saas_sessions SET revoked_at=? WHERE admin_id=? AND revoked_at IS NULL").bind(nowIso(), adminId),
        audit("admin.reset", { targetType: "admin", targetId: adminId, details: { email: cur.email } }),
      ]);
      return { id: adminId, setup_url: `${origin}/control/#/setup/${token}`, expires_at: expires, shown_once: true };
    },

    // ---------------------------------------------------------- audit & integration
    async listAudit(query) {
      const limit = Math.min(Number(query.get("limit")) || 50, 200);
      const filters = [], args = [];
      const add = (sql, val) => { filters.push(sql); args.push(val); };
      if (query.get("client_id")) add("client_id=?", v.id(query.get("client_id"), "client_id"));
      if (query.get("actor_id")) add("actor_id=?", String(query.get("actor_id")).slice(0, 128));
      if (query.get("action")) add("action LIKE ? ESCAPE '\\'", String(query.get("action")).slice(0, 60).replace(/[\\%_]/g, (m) => "\\" + m) + "%");
      if (query.get("outcome")) add("outcome=?", v.oneOf(query.get("outcome"), "outcome", ["success", "denied", "failure"]));
      if (query.get("from")) add("at>=?", v.isoDate(query.get("from"), "from"));
      if (query.get("to")) add("at<=?", v.isoDate(query.get("to"), "to"));
      if (query.get("before")) add("at<?", v.isoDate(query.get("before"), "before"));
      const rows = await all(db.prepare(`SELECT l.*,a.display_name AS actor_name,a.email AS actor_email,c.display_name AS client_name FROM saas_audit_log l LEFT JOIN saas_admins a ON a.id=l.actor_id LEFT JOIN saas_clients c ON c.id=l.client_id ${filters.length ? "WHERE " + filters.map((f) => "l." + f).join(" AND ") : ""} ORDER BY l.at DESC,l.id DESC LIMIT ?`).bind(...args, limit + 1));
      return { items: rows.slice(0, limit).map((r) => ({ ...r, details: safeJson(r.details_json) })), next_before: rows.length > limit ? rows[limit - 1].at : null };
    },
    async integrationStatus() {
      const [counts, recent] = await db.batch([
        db.prepare("SELECT status,count(*) AS n,MAX(delivered_at) AS last_delivered FROM saas_hr_outbox GROUP BY status"),
        db.prepare("SELECT o.id,o.client_id,c.display_name,o.client_revision,o.status,o.attempts,o.next_attempt_at,o.last_error,o.created_at,o.delivered_at FROM saas_hr_outbox o JOIN saas_clients c ON c.id=o.client_id ORDER BY o.created_at DESC LIMIT 30"),
      ]);
      return {
        configured: { push_url: !!env.HR_INTEGRATION_URL || !!env.HR_SERVICE, shared_secret: typeof env.HR_INTEGRATION_SECRET === "string" && env.HR_INTEGRATION_SECRET.length >= 32, enabled: env.HR_INTEGRATION_ENABLED === "true" },
        outbox: counts.results ?? [], recent: recent.results ?? [],
      };
    },
    async retryOutbox(clientId) {
      const c = await getClientRow(clientId);
      await db.batch([...touch(c.id, null), audit("integration.resync", { targetType: "client", targetId: c.id, clientId: c.id })]);
      return { queued: true };
    },
  };

  // ------------------------------------------------------------ helpers needing closure
  async function insertSubscription({ c, r, ver, kind, start, body, renewedFrom, supersede, action, credit = 0 }) {
    const seats = v.int(body.licensed_employees ?? ver.employee_limit, "licensed_employees", { min: 1, max: ver.employee_limit });
    const used = (await db.prepare("SELECT active_employees FROM saas_client_usage WHERE client_id=?").bind(c.id).first())?.active_employees ?? 0;
    if (seats < used) fail(409, "SEATS_BELOW_USAGE", `${used} employees are active in HR; licence at least that many.`);
    const graceDays = v.int(body.grace_days ?? 7, "grace_days", { min: 0, max: 30 });
    const autoRenew = body.auto_renew === undefined ? false : v.bool(body.auto_renew, "auto_renew");
    const startMs = Date.parse(start);
    const addons = (await all(db.prepare("SELECT * FROM saas_client_addons WHERE client_id=? AND status='active'").bind(c.id))).filter((a) => Date.parse(a.ends_at) > startMs);
    let q, end;
    if (kind === "trial") {
      q = { unit_price_minor: ver.price_minor, base_amount_minor: 0, addons_amount_minor: 0, discount_minor: 0, total_amount_minor: 0 };
      end = new Date(startMs + ver.trial_days * DAY).toISOString();
    } else {
      const discount = (body.discount ? v.money(body.discount, "discount") : 0) + credit;
      q = quote({ version: ver, licensedEmployees: seats, addons, discountMinor: discount });
      end = addMonths(start, ver.billing_months);
    }
    const id = crypto.randomUUID();
    const stmts = [...touch(c.id, r).slice(0, 1)];
    if (supersede) {
      stmts.push(db.prepare("UPDATE saas_subscriptions SET status='superseded',status_reason=?,updated_at=? WHERE id=? AND status=?").bind(action === "subscription.renew" ? "Renewed" : "Plan changed", nowIso(), supersede.id, supersede.status));
      stmts.push(guard(db, "changes()=1"));
    }
    stmts.push(
      db.prepare(`INSERT INTO saas_subscriptions(id,client_id,plan_version_id,status,term_start,term_end,grace_days,licensed_employees,billing_months,pricing_mode,unit_price_minor,base_amount_minor,addons_amount_minor,discount_minor,total_amount_minor,auto_renew,renewed_from,created_by)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id, c.id, ver.id, kind === "trial" ? "trial" : "active", start, end, graceDays, seats, ver.billing_months, ver.pricing_mode, q.unit_price_minor, q.base_amount_minor, q.addons_amount_minor, q.discount_minor, q.total_amount_minor, autoRenew ? 1 : 0, renewedFrom, actor),
      ...touch(c.id, null),
      audit(action, { targetType: "subscription", targetId: id, clientId: c.id, details: { plan_code: ver.plan_code, version: ver.version, kind, term_start: start, term_end: end, licensed_employees: seats, ...q, proration_credit_minor: credit, renewed_from: renewedFrom } }),
    );
    await db.batch(stmts);
    return { id, status: kind === "trial" ? "trial" : "active", term_start: start, term_end: end, ...q, revision: r + 1 };
  }

  return svc;
}

// ---------------------------------------------------------------- pure helpers
export function prorationCredit(sub, now = Date.now()) {
  const s = Date.parse(sub.term_start), e = Date.parse(sub.term_end);
  if (now >= e || sub.total_amount_minor <= 0) return 0;
  const from = Math.max(now, s);
  return Math.floor((sub.total_amount_minor * (e - from)) / (e - s));
}
export function sniffImage(b) {
  if (!(b instanceof Uint8Array) || b.length < 12) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}
function featureFields(b, creating) {
  return {
    label: v.text(b.label, "label", { min: 1, max: 120 }),
    feature_group: v.text(b.feature_group, "feature_group", { min: 1, max: 60 }),
    description: v.multiline(b.description, "description", 500),
    module_key: b.module_key ? v.oneOf(b.module_key, "module_key", ["employees", "attendance", "leave", "payroll", "reports", "documents", "branding", "geofence", "device_binding"]) : null,
    requires_feature: b.requires_feature ? v.featureKey(b.requires_feature, "requires_feature") : null,
    recommended_tier: v.int(b.recommended_tier ?? 1, "recommended_tier", { min: 1, max: 3 }),
    status: v.oneOf(b.status ?? (creating ? "planned" : undefined), "status", ["available", "beta", "planned", "retired"]),
    addon_eligible: (typeof b.addon_eligible === "boolean" ? b.addon_eligible : b.addon_eligible === 1) ? 1 : 0,
    addon_price_minor: b.addon_price !== undefined && b.addon_price !== null && b.addon_price !== "" ? v.money(b.addon_price, "addon_price") : (creating ? null : b.addon_price_minor ?? null),
    sort_order: v.int(b.sort_order ?? 500, "sort_order", { min: 0, max: 100000 }),
  };
}
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const groupBy = (rows, key, val) => rows.reduce((m, r) => ((m[r[key]] ??= []).push(r[val]), m), {});
const safeJson = (s) => { try { return JSON.parse(s); } catch { return {}; } };
