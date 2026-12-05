// End-to-end business lifecycle on synthetic data: plans -> client -> onboarding -> billing -> entitlements -> expiry.
import test from "node:test";
import assert from "node:assert/strict";
import { processExpiries } from "../control/jobs.mjs";
import { PNG_1PX, bootstrapSuperAdmin, hrCall, makeEnv, staff } from "./helpers.mjs";

const GB = 1024 ** 3;
const data = (r) => { if (!r.body.ok) throw new Error(`${r.status} ${JSON.stringify(r.body.error)}`); return r.body.data; };

async function publishTiers(owner) {
  const plans = data(await owner.get("/api/v1/plans"));
  const tpl = Object.fromEntries(plans.map((p) => [p.code, p.template_features]));
  const v = {};
  v.BASIC = data(await owner.post("/api/v1/plans/BASIC/versions", { price: "49.00", pricing_mode: "per_employee", billing_months: 1, employee_limit: 25, storage_bytes: 5 * GB, trial_days: 14, features: tpl.BASIC }));
  v.STANDARD = data(await owner.post("/api/v1/plans/STANDARD/versions", { price: "99.50", pricing_mode: "per_employee", billing_months: 12, employee_limit: 100, storage_bytes: 25 * GB, trial_days: 0, features: tpl.STANDARD }));
  v.PREMIUM = data(await owner.post("/api/v1/plans/PREMIUM/versions", { price: "25000", pricing_mode: "per_company", billing_months: 3, employee_limit: 500, storage_bytes: 100 * GB, trial_days: 30, features: tpl.PREMIUM }));
  return v;
}

test("full client journey with synthetic data", async (t) => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const csm = await staff(env, owner, "csm", "csm@synthetic.test");
  const billing = await staff(env, owner, "billing", "billing@synthetic.test");
  const ver = await publishTiers(owner);
  let client, rev = 1;
  const refresh = async () => { const d = data(await owner.get("/api/v1/clients/" + client.id)); rev = d.client.revision; return d; };

  await t.test("plan versions are immutable and priced in paise", async () => {
    const plans = data(await owner.get("/api/v1/plans"));
    const std = plans.find((p) => p.code === "STANDARD").versions[0];
    assert.equal(std.price_minor, 9950);
    assert.ok(std.features.includes("payroll") && !std.features.includes("ai"));
    await assert.rejects(env.DB.prepare("UPDATE saas_plan_versions SET price_minor=1 WHERE id=?").bind(std.id).run(), /SAAS_USE_NEW_PLAN_VERSION/);
    const bad = await owner.post("/api/v1/plans/BASIC/versions", { price: "10", pricing_mode: "per_company", billing_months: 1, employee_limit: 5, storage_bytes: 0, features: ["payroll"] });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.message, /requires month/);
  });

  await t.test("CSM creates a client with a manually entered company code after an availability check", async () => {
    const free = data(await csm.get("/api/v1/clients/check-code?code=sw-0001"));
    assert.deepEqual([free.code, free.available, free.reason], ["SW-0001", true, "free"]);
    assert.equal((await csm.post("/api/v1/clients", { legal_name: "No Code Co", contact_name: "Bo Example", contact_email: "bo@x.synthetic.test" })).status, 400);
    assert.equal(data(await csm.get("/api/v1/clients/check-code?code=ADMIN")).reason, "reserved");
    client = data(await csm.post("/api/v1/clients", { company_code: "sw-0001", legal_name: "Synthetic Widgets Private Limited", display_name: "Synthetic Widgets", contact_name: "Asha Example", contact_email: "asha@widgets.synthetic.test", contact_phone: "+91 90000 00000", gstin: "27AAAAA0000A1Z5", industry: "Manufacturing" }));
    assert.equal(client.company_code, "SW-0001");
    assert.equal(data(await csm.get("/api/v1/clients/check-code?code=SW-0001")).reason, "in_use");
    const dup = await csm.post("/api/v1/clients", { legal_name: "Another Co", contact_name: "Bo Example", contact_email: "bo@x.synthetic.test", company_code: client.company_code });
    assert.equal(dup.status, 409);
    const bad = await csm.post("/api/v1/clients", { legal_name: "Bad Code Co", contact_name: "Bo Example", contact_email: "bo@x.synthetic.test", company_code: "A" });
    assert.equal(bad.status, 400);
  });

  await t.test("company code can be edited during onboarding and the revision guards stale writes", async () => {
    await refresh();
    data(await csm.patch("/api/v1/clients/" + client.id, { revision: rev, company_code: "SYNWIDGETS" }));
    const stale = await csm.patch("/api/v1/clients/" + client.id, { revision: rev, display_name: "Stale write" });
    assert.equal(stale.status, 409);
    const d = await refresh();
    assert.equal(d.client.company_code, "SYNWIDGETS");
    client.company_code = "SYNWIDGETS";
  });

  await t.test("onboarding requires a subscription; trial is free and time-boxed", async () => {
    assert.equal((await csm.post(`/api/v1/clients/${client.id}/lifecycle`, { revision: rev, action: "start_onboarding" })).status, 409);
    assert.equal((await csm.post(`/api/v1/clients/${client.id}/subscriptions`, { revision: rev, plan_version_id: ver.BASIC.id, kind: "trial" })).status, 403);
    const trial = data(await billing.post(`/api/v1/clients/${client.id}/subscriptions`, { revision: rev, plan_version_id: ver.BASIC.id, kind: "trial", licensed_employees: 10 }));
    assert.equal(trial.total_amount_minor, 0);
    assert.equal(Math.round((Date.parse(trial.term_end) - Date.parse(trial.term_start)) / 86400000), 14);
    await refresh();
    assert.equal((await billing.post(`/api/v1/clients/${client.id}/subscriptions`, { revision: rev, plan_version_id: ver.BASIC.id, kind: "trial" })).status, 409);
    data(await csm.post(`/api/v1/clients/${client.id}/lifecycle`, { revision: rev, action: "start_onboarding" }));
  });

  let inviteToken;
  await t.test("administrator invitation: token shown once, stored hashed, activation blocked until HR redeems", async () => {
    await refresh();
    const inv = data(await csm.post(`/api/v1/clients/${client.id}/invitations`, { email: "Admin@Widgets.Synthetic.Test", full_name: "Ravi Example", role: "client_admin" }));
    inviteToken = inv.invite_url.split("#token=")[1];
    assert.match(inviteToken, /^[A-Za-z0-9_-]{43}$/);
    const stored = await env.DB.prepare("SELECT token_hash FROM saas_invitations WHERE id=?").bind(inv.id).first();
    assert.notEqual(stored.token_hash, inviteToken);
    const blocked = await csm.post(`/api/v1/clients/${client.id}/lifecycle`, { revision: rev, action: "activate" });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, "CLIENT_ADMIN_REQUIRED");
    const inspect = await hrCall(env, "/api/hr/v1/invitations/inspect", { token: inviteToken });
    assert.equal(inspect.body.company_code, "SYNWIDGETS");
    assert.equal(inspect.body.email, "admin@widgets.synthetic.test");
    const wrong = await hrCall(env, "/api/hr/v1/invitations/redeem", { token: inviteToken, email: "someone@else.test", hr_user_ref: "hr-user-1" });
    assert.equal(wrong.status, 403);
    const ok = await hrCall(env, "/api/hr/v1/invitations/redeem", { token: inviteToken, email: "admin@widgets.synthetic.test", hr_user_ref: "hr-user-1" });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.role, "client_admin");
    const again = await hrCall(env, "/api/hr/v1/invitations/redeem", { token: inviteToken, email: "admin@widgets.synthetic.test", hr_user_ref: "hr-user-1" });
    assert.equal(again.status, 404);
  });

  await t.test("activation succeeds and HR receives an allowed snapshot", async () => {
    await refresh();
    data(await csm.post(`/api/v1/clients/${client.id}/lifecycle`, { revision: rev, action: "activate" }));
    const snap = (await hrCall(env, "/api/hr/v1/entitlements", { company_code: "SYNWIDGETS" })).body.snapshot;
    assert.equal(snap.schema, "oneclick.entitlements.v1");
    assert.equal(snap.access.allowed, true);
    assert.equal(snap.access.status, "trial");
    assert.equal(snap.limits.employees, 10);
    assert.equal(snap.limits.storage_bytes, 5 * GB);
    assert.ok(snap.features.includes("attendance") && snap.features.includes("geofence"));
    assert.ok(!snap.features.includes("payroll"));
    assert.deepEqual(snap.administrators.map((a) => a.email), ["admin@widgets.synthetic.test"]);
    const code = await data(await owner.get("/api/v1/clients/" + client.id)).client.company_code;
    assert.equal(code, "SYNWIDGETS");
    // Company codes stay editable after activation; the old code stays reserved and HR is told via the snapshot.
    const renamed = data(await csm.patch("/api/v1/clients/" + client.id, { revision: (await refresh()).client.revision, company_code: "SYN_WIDGETS" }));
    assert.ok(renamed.revision > 0);
    const snap2 = (await hrCall(env, "/api/hr/v1/entitlements", { company_code: "SYNWIDGETS" })).body.snapshot; // stale code still resolves
    assert.equal(snap2.client.company_code, "SYN_WIDGETS");
    assert.deepEqual(snap2.client.previous_codes, ["SYNWIDGETS", "SW-0001"].filter((c) => snap2.client.previous_codes.includes(c)));
    assert.ok(snap2.client.previous_codes.includes("SYNWIDGETS"));
    assert.equal(data(await csm.get("/api/v1/clients/check-code?code=SYNWIDGETS")).reason, "retired");
    const steal = await csm.post("/api/v1/clients", { company_code: "SYNWIDGETS", legal_name: "Code Thief Pvt Ltd", contact_name: "Bo Example", contact_email: "bo@thief.synthetic.test" });
    assert.equal(steal.status, 409);
    assert.equal(steal.body.error.code, "CODE_RESERVED");
    assert.equal(data(await csm.get("/api/v1/clients/check-code?code=SYNWIDGETS&client_id=" + client.id)).reason, "own_previous");
    data(await csm.patch("/api/v1/clients/" + client.id, { revision: (await refresh()).client.revision, company_code: "SYNWIDGETS" }));
    const back = await refresh();
    assert.equal(back.client.company_code, "SYNWIDGETS");
    assert.ok(back.previous_codes.includes("SYN_WIDGETS") && !back.previous_codes.includes("SYNWIDGETS"));
    const audit = data(await owner.get("/api/v1/audit?action=client.code_change"));
    assert.ok(audit.items.some((r) => r.action === "client.code_change" && r.details.from === "SYNWIDGETS"));
  });

  await t.test("HR usage reports drive seat and storage enforcement", async () => {
    const r = await hrCall(env, "/api/hr/v1/usage", { client_id: client.id, active_employees: 8, storage: { documents: 2 * GB, payroll: 1 * GB }, sequence: 1, reported_at: new Date().toISOString() });
    assert.equal(r.body.applied, true);
    const old = await hrCall(env, "/api/hr/v1/usage", { client_id: client.id, active_employees: 1, storage: {}, sequence: 1, reported_at: new Date().toISOString() });
    assert.equal(old.body.applied, false);
    const d = await refresh();
    const sub = d.sub;
    const tooLow = await billing.patch("/api/v1/subscriptions/" + sub.id, { revision: rev, licensed_employees: 5 });
    assert.equal(tooLow.status, 409);
    assert.equal(tooLow.body.error.code, "SEATS_BELOW_USAGE");
    await assert.rejects(env.DB.prepare("UPDATE saas_subscriptions SET licensed_employees=3 WHERE id=?").bind(sub.id).run(), /SAAS_SEATS_BELOW_ACTIVE_EMPLOYEES/);
    const quotaLow = await billing.put(`/api/v1/clients/${client.id}/storage`, { revision: rev, quota_bytes: 1 * GB });
    assert.equal(quotaLow.status, 409);
    data(await billing.put(`/api/v1/clients/${client.id}/storage`, { revision: rev, quota_bytes: 8 * GB }));
    assert.equal((await refresh()).limits.storage_bytes, 8 * GB);
    data(await billing.put(`/api/v1/clients/${client.id}/storage`, { revision: rev, quota_bytes: null }));
  });

  await t.test("trial converts to a paid plan with per-employee pricing", async () => {
    const d = await refresh();
    const q = data(await billing.post("/api/v1/quote", { client_id: client.id, plan_version_id: ver.STANDARD.id, licensed_employees: 40 }));
    assert.equal(q.base_amount_minor, 9950 * 40 * 12);
    const paid = data(await billing.post(`/api/v1/subscriptions/${d.sub.id}/change-plan`, { revision: rev, plan_version_id: ver.STANDARD.id, licensed_employees: 40, discount: "1000" }));
    assert.equal(paid.status, "active");
    assert.equal(paid.discount_minor, 100000);
    assert.equal(paid.total_amount_minor, 9950 * 40 * 12 - 100000);
    const after = await refresh();
    assert.equal(after.subscriptions.find((s) => s.id === d.sub.id).status, "superseded");
    const snap = after.snapshot;
    assert.ok(snap.features.includes("payroll"));
    assert.equal(snap.limits.employees, 40);
    assert.equal(snap.plan.code, "STANDARD");
  });

  await t.test("payments are append-only and cannot exceed the balance", async () => {
    const d = await refresh();
    const p = data(await billing.post(`/api/v1/subscriptions/${d.sub.id}/payments`, { amount: "10000", method: "bank_transfer", reference: "UTR-SYN-0001" }));
    assert.equal(p.balance_minor, d.sub.total_amount_minor - 1000000);
    assert.equal((await billing.post(`/api/v1/subscriptions/${d.sub.id}/payments`, { amount: "1", method: "upi", reference: "UTR-SYN-0001" })).status, 409);
    assert.equal((await billing.post(`/api/v1/subscriptions/${d.sub.id}/payments`, { amount: "99999999", method: "upi", reference: "UTR-SYN-0002" })).status, 409);
    await assert.rejects(env.DB.prepare("UPDATE saas_payments SET amount_minor=1").run(), /SAAS_PAYMENTS_APPEND_ONLY/);
  });

  await t.test("paid module add-ons, seat and storage add-ons", async () => {
    let d = await refresh();
    assert.equal((await billing.post(`/api/v1/clients/${client.id}/addons`, { revision: rev, addon_type: "feature", feature_key: "dashboard", price: "0" })).status, 409);
    const planned = await billing.post(`/api/v1/clients/${client.id}/addons`, { revision: rev, addon_type: "feature", feature_key: "ai_automation", price: "500" });
    assert.equal(planned.status, 409);
    const ai = data(await billing.post(`/api/v1/clients/${client.id}/addons`, { revision: rev, addon_type: "feature", feature_key: "ai", price: "1500" }));
    d = await refresh();
    assert.ok(d.snapshot.features.includes("ai"));
    assert.equal(d.features.find((f) => f.feature_key === "ai").source, "addon");
    data(await billing.post(`/api/v1/clients/${client.id}/addons`, { revision: rev, addon_type: "employees", quantity: 10, price: "995" }));
    data(await billing.post(`/api/v1/clients/${client.id}/addons`, { revision: (await refresh()).client.revision, addon_type: "storage", quantity: 10 * GB, price: "300" }));
    d = await refresh();
    assert.equal(d.snapshot.limits.employees, 50);
    assert.equal(d.snapshot.limits.storage_bytes, 35 * GB);
    data(await billing.post(`/api/v1/addons/${ai.id}/revoke`, { revision: rev }));
    assert.ok(!(await refresh()).snapshot.features.includes("ai"));
  });

  await t.test("payroll add-on on a Basic plan is refused because its prerequisite chain is missing", async () => {
    const other = data(await csm.post("/api/v1/clients", { company_code: "SBT_01", legal_name: "Synthetic Basic Traders LLP", contact_name: "Meera Example", contact_email: "meera@basic.synthetic.test" }));
    data(await billing.post(`/api/v1/clients/${other.id}/subscriptions`, { revision: 1, plan_version_id: ver.BASIC.id, licensed_employees: 5 }));
    const r = await billing.post(`/api/v1/clients/${other.id}/addons`, { revision: 2, addon_type: "feature", feature_key: "payroll", price: "999" });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "PREREQUISITE_MISSING");
    assert.deepEqual(r.body.error.missing, ["month"]);
    data(await billing.post(`/api/v1/clients/${other.id}/addons`, { revision: 2, addon_type: "feature", feature_key: "reports", price: "299" }));
  });

  await t.test("client feature switches cascade to dependants; complimentary grants are Super Admin only", async () => {
    let d = await refresh();
    data(await csm.put(`/api/v1/clients/${client.id}/features/attendance`, { revision: rev, enabled: false, reason: "Client requested pause" }));
    d = await refresh();
    for (const k of ["attendance", "geofence", "muster", "month", "payroll"]) assert.ok(!d.snapshot.features.includes(k), k);
    assert.equal(d.features.find((f) => f.feature_key === "geofence").blocked, "prerequisite_missing");
    data(await csm.put(`/api/v1/clients/${client.id}/features/attendance`, { revision: rev, enabled: null }));
    d = await refresh();
    assert.ok(d.snapshot.features.includes("payroll"));
    assert.equal((await csm.put(`/api/v1/clients/${client.id}/features/ai`, { revision: rev, enabled: true, reason: "Pilot" })).status, 403);
    data(await owner.put(`/api/v1/clients/${client.id}/features/ai`, { revision: rev, enabled: true, reason: "Pilot programme" }));
    d = await refresh();
    assert.equal(d.features.find((f) => f.feature_key === "ai").source, "complimentary");
    assert.ok(d.snapshot.features.includes("ai"));
  });

  await t.test("branding and logo: images only, sniffed, stored in R2", async () => {
    let d = await refresh();
    data(await csm.put(`/api/v1/clients/${client.id}/branding`, { revision: rev, brand_name: "Widgets HR", primary_color: "#1F6FEB", accent_color: "#111111" }));
    d = await refresh();
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    assert.equal((await csm.req("PUT", `/api/v1/clients/${client.id}/logo?revision=${rev}`, svg, { "Content-Type": "image/svg+xml" })).status, 415);
    assert.equal((await csm.req("PUT", `/api/v1/clients/${client.id}/logo?revision=${rev}`, PNG_1PX, { "Content-Type": "image/jpeg" })).status, 415);
    data(await csm.req("PUT", `/api/v1/clients/${client.id}/logo?revision=${rev}`, PNG_1PX, { "Content-Type": "image/png" }));
    const img = await csm.get(`/api/v1/clients/${client.id}/logo`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get("Content-Type"), "image/png");
    assert.match(img.headers.get("Content-Security-Policy"), /sandbox/);
    d = await refresh();
    assert.equal(d.snapshot.branding.primary_color, "#1f6feb");
    assert.equal(d.snapshot.branding.logo.bytes, PNG_1PX.length);
    const hrLogo = await hrCall(env, "/api/hr/v1/branding/logo", { client_id: client.id });
    assert.equal(hrLogo.status, 200);
    assert.deepEqual([...hrLogo.body], [...PNG_1PX]);
    assert.equal(env.FILES.objects.size, 1);
  });

  await t.test("subscription suspension and client suspension both cut HR access", async () => {
    let d = await refresh();
    data(await billing.post(`/api/v1/subscriptions/${d.sub.id}/status`, { revision: rev, action: "suspend", reason: "Payment overdue" }));
    let snap = (await hrCall(env, "/api/hr/v1/entitlements", { client_id: client.id })).body.snapshot;
    assert.equal(snap.access.allowed, false);
    assert.deepEqual(snap.features, []);
    assert.equal(snap.limits.employees, 0);
    d = await refresh();
    data(await billing.post(`/api/v1/subscriptions/${d.sub.id}/status`, { revision: rev, action: "resume" }));
    await refresh();
    data(await csm.post(`/api/v1/clients/${client.id}/lifecycle`, { revision: rev, action: "suspend", reason: "Compliance review" }));
    snap = (await hrCall(env, "/api/hr/v1/entitlements", { client_id: client.id })).body.snapshot;
    assert.equal(snap.access.status, "suspended");
    await refresh();
    data(await csm.post(`/api/v1/clients/${client.id}/lifecycle`, { revision: rev, action: "reactivate" }));
    assert.equal((await hrCall(env, "/api/hr/v1/entitlements", { client_id: client.id })).body.snapshot.access.allowed, true);
  });

  await t.test("renewal is contiguous and supersedes the current term", async () => {
    const d = await refresh();
    const r = data(await billing.post(`/api/v1/subscriptions/${d.sub.id}/renew`, { revision: rev }));
    assert.equal(r.term_start, d.sub.term_end);
    const after = await refresh();
    assert.equal(after.sub.id, r.id);
    assert.equal(after.subscriptions.find((s) => s.id === d.sub.id).status, "superseded");
  });

  await t.test("expiry job: grace period, then expiry; auto-renew when opted in", async () => {
    const d = await refresh();
    const end = Date.parse(d.sub.term_end);
    const statusOf = async () => (await env.DB.prepare("SELECT status FROM saas_subscriptions WHERE id=?").bind(d.sub.id).first()).status;
    await processExpiries(env, end + 2 * 86400000); // inside the 7-day grace window
    assert.equal(await statusOf(), "active");
    await processExpiries(env, end + 8 * 86400000);
    assert.equal(await statusOf(), "expired");
    let snap = (await hrCall(env, "/api/hr/v1/entitlements", { client_id: client.id })).body.snapshot;
    assert.equal(snap.access.allowed, false);
    assert.equal(snap.access.status, "expired");
    assert.equal(snap.access.reason, "subscription_expired");
    // Renew after lapse restarts immediately; then opt in to auto-renew and let the job renew it.
    const lapsed = await refresh();
    const re = data(await billing.post(`/api/v1/subscriptions/${lapsed.subscriptions[0].id}/renew`, { revision: rev }));
    assert.ok(Math.abs(Date.parse(re.term_start) - Date.now()) < 60000);
    const cur = await refresh();
    data(await billing.patch(`/api/v1/subscriptions/${cur.sub.id}`, { revision: rev, auto_renew: true }));
    const auto = await processExpiries(env, Date.parse(cur.sub.term_end) + 1000);
    assert.equal(auto.renewed, 1);
    const fin = await refresh();
    assert.equal(fin.sub.renewed_from, cur.sub.id);
    assert.equal(fin.sub.term_start, cur.sub.term_end);
  });

  await t.test("dashboard, audit trail and append-only enforcement", async () => {
    const dash = data(await owner.get("/api/v1/dashboard"));
    assert.ok(dash.clients.total >= 2);
    assert.ok(dash.mrr_minor > 0);
    assert.ok(dash.outstanding_minor > 0);
    const audit = data(await owner.get(`/api/v1/audit?client_id=${client.id}&limit=200`));
    const actions = new Set(audit.items.map((x) => x.action));
    for (const a of ["client.create", "subscription.start", "invitation.create", "invitation.redeem", "client.lifecycle.activate", "subscription.change_plan", "payment.record", "addon.create", "addon.revoke", "client.feature.override", "branding.logo.upload", "subscription.suspend", "subscription.renew", "subscription.expire", "subscription.auto_renew"]) assert.ok(actions.has(a), a);
    await assert.rejects(env.DB.prepare("DELETE FROM saas_audit_log").run(), /SAAS_AUDIT_APPEND_ONLY/);
    await assert.rejects(env.DB.prepare("DELETE FROM saas_clients").run(), /SAAS_ARCHIVE_INSTEAD/);
  });

  await t.test("archiving cancels the subscription and revokes pending invitations", async () => {
    await refresh();
    assert.equal((await csm.post(`/api/v1/clients/${client.id}/lifecycle`, { revision: rev, action: "archive", reason: "Contract ended" })).status, 403);
    data(await owner.post(`/api/v1/clients/${client.id}/lifecycle`, { revision: rev, action: "archive", reason: "Contract ended" }));
    const d = await refresh();
    assert.equal(d.client.lifecycle, "archived");
    assert.equal(d.sub.status, "cancelled");
    assert.equal(d.snapshot.access.allowed, false);
  });
});
