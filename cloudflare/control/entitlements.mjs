// Effective entitlement computation. Pure functions over rows loaded from the SaaS D1 database.
// The same snapshot is shown in the Control Center, returned to HR on pull, and pushed via the outbox.
export const SNAPSHOT_SCHEMA = "oneclick.entitlements.v1";
const DAY = 86400000;
const SELLABLE = new Set(["available", "beta"]);

/** Subscription access state at `now`. */
export function accessState(client, sub, now = Date.now()) {
  if (!client) return { allowed: false, status: "unknown", reason: "client_not_found" };
  if (client.lifecycle === "archived") return { allowed: false, status: "archived", reason: "client_archived" };
  if (!sub) return { allowed: false, status: "none", reason: "no_subscription" };
  const end = Date.parse(sub.term_end), graceEnd = end + (sub.grace_days ?? 0) * DAY;
  const base = { valid_until: sub.term_end, grace_until: new Date(graceEnd).toISOString(), subscription_id: sub.id };
  if (sub.status === "suspended" || client.lifecycle === "suspended") return { ...base, allowed: false, status: "suspended", reason: sub.status_reason || client.lifecycle_reason || "suspended" };
  if (!["trial", "active"].includes(sub.status)) return { ...base, allowed: false, status: sub.status, reason: "subscription_" + sub.status };
  if (client.lifecycle !== "active") return { ...base, allowed: false, status: "pending_activation", reason: "client_" + client.lifecycle };
  if (now < end) {
    const daysLeft = Math.ceil((end - now) / DAY);
    return { ...base, allowed: true, status: sub.status, reason: null, days_left: daysLeft };
  }
  if (now < graceEnd) return { ...base, allowed: true, status: "grace", reason: "renewal_due", days_left: 0 };
  return { ...base, allowed: false, status: "expired", reason: "subscription_expired" };
}

const addonLive = (a, now) => a.status === "active" && Date.parse(a.starts_at) <= now && now < Date.parse(a.ends_at);

/**
 * Feature resolution:
 *   included = plan snapshot ∪ live paid add-ons ∪ complimentary overrides
 *   minus explicit client switch-offs, minus non-sellable catalogue states,
 *   minus anything whose prerequisite is not itself effective (fail closed on cycles).
 */
export function resolveFeatures({ catalogue, planFeatures, addons, overrides, now = Date.now() }) {
  const cat = new Map(catalogue.map((f) => [f.feature_key, f]));
  const fromPlan = new Set(planFeatures);
  const fromAddon = new Set(addons.filter((a) => a.addon_type === "feature" && addonLive(a, now)).map((a) => a.feature_key));
  const ov = new Map(overrides.map((o) => [o.feature_key, o]));
  const rows = [];
  const candidate = new Map();
  for (const f of catalogue) {
    const o = ov.get(f.feature_key);
    let source = fromPlan.has(f.feature_key) ? "plan" : fromAddon.has(f.feature_key) ? "addon" : null;
    if (o?.enabled === 1 && !source) source = "complimentary";
    let on = !!source;
    let blocked = null;
    if (on && o?.enabled === 0) { on = false; blocked = "switched_off"; }
    if (on && !SELLABLE.has(f.status)) { on = false; blocked = "not_released"; }
    candidate.set(f.feature_key, on);
    rows.push({ feature_key: f.feature_key, label: f.label, feature_group: f.feature_group, requires_feature: f.requires_feature, catalogue_status: f.status, source, blocked, override: o ? { enabled: o.enabled === 1, reason: o.reason } : null });
  }
  // Dependency closure: a feature is effective only if every prerequisite in its chain is.
  const memo = new Map();
  const effective = (key, seen = new Set()) => {
    if (memo.has(key)) return memo.get(key);
    if (seen.has(key) || seen.size > 32) return false;
    seen.add(key);
    const f = cat.get(key);
    const ok = !!f && candidate.get(key) === true && (!f.requires_feature || effective(f.requires_feature, seen));
    memo.set(key, ok);
    return ok;
  };
  for (const r of rows) {
    r.effective = effective(r.feature_key);
    if (!r.effective && r.source && !r.blocked) r.blocked = "prerequisite_missing";
  }
  return rows;
}

export function computeLimits({ sub, version, addons, client, now = Date.now() }) {
  const live = addons.filter((a) => addonLive(a, now));
  const extraSeats = live.filter((a) => a.addon_type === "employees").reduce((s, a) => s + a.quantity, 0);
  const extraStorage = live.filter((a) => a.addon_type === "storage").reduce((s, a) => s + a.quantity, 0);
  const employees = sub ? sub.licensed_employees + extraSeats : 0;
  const planStorage = version ? version.storage_bytes : 0;
  const storage = client?.storage_quota_override_bytes ?? planStorage + extraStorage;
  return { employees, extra_seats: extraSeats, storage_bytes: storage, extra_storage_bytes: extraStorage, storage_overridden: client?.storage_quota_override_bytes != null };
}

/** Billing quote in paise. `price_minor` on a plan version is the monthly rate (per company or per employee). */
export function quote({ version, licensedEmployees, addons = [], discountMinor = 0, months }) {
  const m = months ?? version.billing_months;
  const seats = version.pricing_mode === "per_employee" ? licensedEmployees : 1;
  const base = version.price_minor * seats * m;
  const addonsAmount = addons.reduce((s, a) => s + a.price_minor * m, 0);
  const discount = Math.min(discountMinor, base + addonsAmount);
  return { months: m, unit_price_minor: version.price_minor, base_amount_minor: base, addons_amount_minor: addonsAmount, discount_minor: discount, total_amount_minor: base + addonsAmount - discount };
}

export function addMonths(iso, months) {
  const d = new Date(iso);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString();
}

/** Build the versioned snapshot that HR consumes. Contains no secrets and no HR data. */
export function buildSnapshot(state, now = Date.now()) {
  const { client, sub, version, plan, catalogue, planFeatures, addons, overrides, branding, invitations, usage } = state;
  const access = accessState(client, sub, now);
  const features = resolveFeatures({ catalogue, planFeatures, addons, overrides, now });
  const limits = computeLimits({ sub, version, addons, client, now });
  const enabled = access.allowed ? features.filter((f) => f.effective).map((f) => f.feature_key).sort() : [];
  const modules = [...new Set(catalogue.filter((f) => f.module_key && enabled.includes(f.feature_key)).map((f) => f.module_key))].sort();
  return {
    schema: SNAPSHOT_SCHEMA,
    issued_at: new Date(now).toISOString(),
    revision: client.revision,
    // previous_codes: codes this client used before (still reserved to it). HR keys on client.id and renames on change.
    client: { id: client.id, company_code: client.company_code, previous_codes: state.previousCodes ?? [], legal_name: client.legal_name, display_name: client.display_name, lifecycle: client.lifecycle },
    access: { allowed: access.allowed, status: access.status, reason: access.reason, valid_until: access.valid_until ?? null, grace_until: access.allowed ? access.grace_until : null },
    plan: plan && version ? { code: plan.code, name: plan.name, kind: plan.kind, version: version.version, version_id: version.id } : null,
    limits: { employees: access.allowed ? limits.employees : 0, storage_bytes: access.allowed ? limits.storage_bytes : 0 },
    features: enabled,
    modules,
    branding: branding ? {
      brand_name: branding.brand_name, primary_color: branding.primary_color, accent_color: branding.accent_color,
      logo: branding.logo_key ? { sha256: branding.logo_sha256, content_type: branding.logo_content_type, bytes: branding.logo_bytes } : null,
    } : { brand_name: client.display_name, primary_color: "#826324", accent_color: "#252521", logo: null },
    administrators: invitations.filter((i) => i.status === "accepted").map((i) => ({ email: i.email, full_name: i.full_name, role: i.role, hr_user_ref: i.hr_user_ref })),
    usage_seen: usage ? { active_employees: usage.active_employees, storage_used_bytes: usage.storage_used_bytes, reported_at: usage.reported_at } : null,
  };
}
