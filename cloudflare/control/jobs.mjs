// Scheduled maintenance (Cron Trigger). Idempotent; safe to run repeatedly.
import { auditStmt } from "./auth.mjs";
import { addMonths, quote } from "./entitlements.mjs";
import { dispatchOutbox } from "./hr-integration.mjs";
import { dispatchEmails } from "./mailer.mjs";
import { expirePaymentRequests } from "./payments.mjs";

const DAY = 86400000;
const bump = (db, clientId) => [
  db.prepare("UPDATE saas_clients SET revision=revision+1,updated_at=? WHERE id=?").bind(new Date().toISOString(), clientId),
  db.prepare("UPDATE saas_hr_outbox SET status='superseded' WHERE client_id=? AND status IN('pending','failed')").bind(clientId),
  db.prepare("INSERT INTO saas_hr_outbox(id,client_id,event_type,client_revision) SELECT ?,id,'entitlements.updated',revision FROM saas_clients WHERE id=?").bind(crypto.randomUUID(), clientId),
];

/** Lapse subscriptions past term_end + grace; auto-renew those that opted in and whose plan version is still sellable. */
export async function processExpiries(env, now = Date.now()) {
  const db = env.DB;
  const candidates = ((await db.prepare("SELECT s.*,v.status AS version_status,v.billing_months AS v_months,v.price_minor,v.pricing_mode AS v_mode,v.employee_limit,p.status AS plan_status FROM saas_subscriptions s JOIN saas_plan_versions v ON v.id=s.plan_version_id JOIN saas_plans p ON p.code=v.plan_code WHERE s.status IN('trial','active') AND s.term_end<=? LIMIT 200").bind(new Date(now).toISOString()).all()).results ?? []);
  const out = { renewed: 0, expired: 0 };
  for (const s of candidates) {
    const end = Date.parse(s.term_end);
    const canRenew = s.auto_renew === 1 && s.status === "active" && s.version_status === "published" && s.plan_status === "active";
    if (canRenew) {
      // Auto-renewal is contiguous and invoiced at the version's current terms; payment is collected separately.
      const addons = ((await db.prepare("SELECT * FROM saas_client_addons WHERE client_id=? AND status='active'").bind(s.client_id).all()).results ?? []).filter((a) => Date.parse(a.ends_at) > end);
      const q = quote({ version: { price_minor: s.price_minor, pricing_mode: s.v_mode, billing_months: s.v_months }, licensedEmployees: Math.min(s.licensed_employees, s.employee_limit), addons });
      const id = crypto.randomUUID(), newEnd = addMonths(s.term_end, s.v_months);
      await db.batch([
        db.prepare("UPDATE saas_subscriptions SET status='superseded',status_reason='Auto-renewed',updated_at=? WHERE id=? AND status='active'").bind(new Date(now).toISOString(), s.id),
        db.prepare("INSERT INTO saas_guard(ok) SELECT changes()=1"),
        db.prepare(`INSERT INTO saas_subscriptions(id,client_id,plan_version_id,status,term_start,term_end,grace_days,licensed_employees,billing_months,pricing_mode,unit_price_minor,base_amount_minor,addons_amount_minor,discount_minor,total_amount_minor,auto_renew,renewed_from,created_by)
          VALUES(?,?,?,'active',?,?,?,?,?,?,?,?,?,0,?,1,?,'system:auto-renew')`).bind(id, s.client_id, s.plan_version_id, s.term_end, newEnd, s.grace_days, Math.min(s.licensed_employees, s.employee_limit), s.v_months, s.v_mode, q.unit_price_minor, q.base_amount_minor, q.addons_amount_minor, q.total_amount_minor, s.id),
        ...bump(db, s.client_id),
        auditStmt(db, { actorType: "system", actorId: "scheduler", action: "subscription.auto_renew", targetType: "subscription", targetId: id, clientId: s.client_id, details: { renewed_from: s.id, term_end: newEnd, total_amount_minor: q.total_amount_minor } }),
      ]).then(() => out.renewed++).catch(() => {});
      continue;
    }
    if (now < end + s.grace_days * DAY) continue; // in grace: access continues, dashboard flags it
    await db.batch([
      db.prepare("UPDATE saas_subscriptions SET status='expired',status_reason=?,updated_at=? WHERE id=? AND status=?").bind(s.status === "trial" ? "Trial ended" : "Term ended without renewal", new Date(now).toISOString(), s.id, s.status),
      db.prepare("INSERT INTO saas_guard(ok) SELECT changes()=1"),
      ...bump(db, s.client_id),
      auditStmt(db, { actorType: "system", actorId: "scheduler", action: "subscription.expire", targetType: "subscription", targetId: s.id, clientId: s.client_id, details: { term_end: s.term_end, grace_days: s.grace_days } }),
    ]).then(() => out.expired++).catch(() => {});
  }
  return out;
}

export async function prune(env, now = Date.now()) {
  const db = env.DB;
  await db.batch([
    db.prepare("DELETE FROM saas_integration_nonces WHERE seen_at<?").bind(Math.floor(now / 1000) - 900),
    db.prepare("DELETE FROM saas_rate_limits WHERE bucket<?").bind(Math.floor(now / 1000) - 2 * 86400),
    db.prepare("DELETE FROM saas_sessions WHERE expires_at<? OR revoked_at<?").bind(new Date(now - DAY).toISOString(), new Date(now - 7 * DAY).toISOString()),
  ]);
}

export async function scheduled(env) {
  const expiries = await processExpiries(env);
  await prune(env);
  await expirePaymentRequests(env);
  const outbox = await dispatchOutbox(env);
  const email = await dispatchEmails(env);
  return { expiries, outbox, email };
}
