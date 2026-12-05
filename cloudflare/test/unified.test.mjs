// Owner-approved changes (2026-12-05): manual company codes, invitation email, online payments, unified dashboard.
// All data and secrets are synthetic; no network traffic leaves the process (transports are stubs).
import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker.mjs";
import { b64url, randomBytes } from "../control/crypto.mjs";
import { svixSignature } from "../control/mailer.mjs";
import { hmacHex } from "../control/crypto.mjs";
import { ORIGIN, bootstrapSuperAdmin, hrCall, makeEnv, staff } from "./helpers.mjs";

const data = (r) => { if (!r.body.ok) throw new Error(`${r.status} ${JSON.stringify(r.body.error)}`); return r.body.data; };
const GB = 1024 ** 3;
const enc = new TextEncoder();

async function paidClient(env, owner, code = "PAYCO") {
  const plans = data(await owner.get("/api/v1/plans"));
  const ver = data(await owner.post("/api/v1/plans/STANDARD/versions", { price: "100", pricing_mode: "per_employee", billing_months: 12, employee_limit: 100, storage_bytes: GB, trial_days: 0, features: plans.find((p) => p.code === "STANDARD").template_features }));
  const c = data(await owner.post("/api/v1/clients", { company_code: code, legal_name: "Synthetic Payments Pvt Ltd", contact_name: "Pia Example", contact_email: "pia@pay.synthetic.test" }));
  data(await owner.post(`/api/v1/clients/${c.id}/subscriptions`, { revision: 1, plan_version_id: ver.id, kind: "paid", licensed_employees: 10 }));
  const d = data(await owner.get("/api/v1/clients/" + c.id));
  return { client: c, sub: d.sub }; // 10 seats × ₹100 × 12 months = ₹12,000
}

// ---------------------------------------------------------------- email
function resendStub() {
  return { sent: [], reply: () => ({ status: 200, body: { id: "em_" + crypto.randomUUID() } }), async fetch(r) {
    const body = JSON.parse(await r.text());
    this.sent.push({ url: r.url, headers: Object.fromEntries(r.headers), body });
    const { status, body: out } = this.reply(body);
    return new Response(JSON.stringify(out), { status, headers: { "Content-Type": "application/json" } });
  } };
}
const emailEnv = (over = {}) => makeEnv({ EMAIL_PROVIDER: "resend", RESEND_API_KEY: "re_synthetic_key_123", EMAIL_FROM: "ONE CLICK HR <invites@synthetic.test>", RESEND_WEBHOOK_SECRET: "whsec_" + btoa(String.fromCharCode(...randomBytes(24))), EMAIL_TRANSPORT: resendStub(), ...over });
async function hook(env, evt, { id = "msg_" + crypto.randomUUID().replaceAll("-", ""), ts = Math.floor(Date.now() / 1000), secret = env.RESEND_WEBHOOK_SECRET } = {}) {
  const body = JSON.stringify(evt);
  const sig = await svixSignature(secret, id, String(ts), body);
  const res = await worker.fetch(new Request(ORIGIN + "/api/email/v1/webhooks/resend", { method: "POST", headers: { "svix-id": id, "svix-timestamp": String(ts), "svix-signature": "v1," + sig, "Content-Type": "application/json" }, body }), env, {});
  return { status: res.status, body: await res.json() };
}

test("invitations are emailed automatically, branded, single-use, with delivery status and resend", async () => {
  const env = emailEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const c = data(await owner.post("/api/v1/clients", { company_code: "MAIL-CO", legal_name: "Synthetic Mail Pvt Ltd", display_name: "Synthetic Mail", contact_name: "Mo Example", contact_email: "mo@mail.synthetic.test" }));
  const inv = data(await owner.post(`/api/v1/clients/${c.id}/invitations`, { email: "admin@mail.synthetic.test", full_name: "Asha Admin", role: "client_admin" }));
  assert.equal(inv.invite_url, undefined, "emailed links are never shown to staff");
  assert.deepEqual([inv.delivery.method, inv.delivery.status], ["email", "queued"]);
  await owner.settle();
  const t = env.EMAIL_TRANSPORT;
  assert.equal(t.sent.length, 1);
  const m = t.sent[0];
  assert.equal(m.url, "https://api.resend.com/emails");
  assert.equal(m.headers.authorization, "Bearer re_synthetic_key_123");
  assert.equal(m.headers["idempotency-key"], inv.delivery.message_id);
  assert.deepEqual(m.body.to, ["admin@mail.synthetic.test"]);
  for (const part of ["Synthetic Mail", "MAIL-CO", "Link expires", "#token="]) assert.ok(m.body.text.includes(part) && m.body.html.includes(part.replace("#", "#")), part);
  assert.ok(!/<script/i.test(m.body.html));
  const token = m.body.text.match(/#token=([A-Za-z0-9_-]{43})/)[1];
  assert.equal((await hrCall(env, "/api/hr/v1/invitations/inspect", { token })).body.company_code, "MAIL-CO");

  // Encrypted body is wiped once sent; status is visible per invitation.
  const row = await env.DB.prepare("SELECT status,payload_enc,provider_message_id FROM saas_email_messages WHERE id=?").bind(inv.delivery.message_id).first();
  assert.deepEqual([row.status, row.payload_enc], ["sent", null]);
  let d = data(await owner.get("/api/v1/clients/" + c.id));
  assert.equal(d.invitations[0].email_delivery.status, "sent");

  // Signed delivery webhook; replays and forgeries are ignored or refused.
  const evt = { type: "email.delivered", data: { email_id: row.provider_message_id } };
  const ok = await hook(env, evt, { id: "msg_delivered_1" });
  assert.deepEqual([ok.status, ok.body.data.applied], [200, true]);
  assert.equal((await hook(env, evt, { id: "msg_delivered_1" })).body.data.applied, false);
  assert.equal((await hook(env, evt, { secret: "whsec_" + btoa("wrong-secret-wrong-secret") })).status, 401);
  assert.equal((await hook(env, evt, { ts: Math.floor(Date.now() / 1000) - 3600 })).status, 401);
  assert.equal((await hook(env, { type: "email.delivery_delayed", data: { email_id: row.provider_message_id } })).body.data.applied, false, "no status regression");
  d = data(await owner.get("/api/v1/clients/" + c.id));
  assert.equal(d.invitations[0].email_delivery.status, "delivered");

  // Resend reissues: the old link stops working, a new email goes out.
  const again = data(await owner.post(`/api/v1/invitations/${inv.id}/resend`, {}));
  await owner.settle();
  assert.equal(t.sent.length, 2);
  assert.equal((await hrCall(env, "/api/hr/v1/invitations/inspect", { token })).status, 404);
  const token2 = t.sent[1].body.text.match(/#token=([A-Za-z0-9_-]{43})/)[1];
  assert.notEqual(token2, token);
  assert.equal((await hrCall(env, "/api/hr/v1/invitations/inspect", { token: token2 })).body.valid, true);
  // Email OTP stays mandatory on the HR side: redeem still requires the exact invited address.
  assert.equal((await hrCall(env, "/api/hr/v1/invitations/redeem", { token: token2, email: "other@mail.synthetic.test", hr_user_ref: "hr-x" })).status, 403);
  assert.equal((await hrCall(env, "/api/hr/v1/invitations/redeem", { token: token2, email: "admin@mail.synthetic.test", hr_user_ref: "hr-1" })).body.redeemed, true);
  assert.equal((await hrCall(env, "/api/hr/v1/invitations/redeem", { token: token2, email: "admin@mail.synthetic.test", hr_user_ref: "hr-1" })).status, 404, "single use");
  assert.equal((await owner.post(`/api/v1/invitations/${again.id}/resend`, {})).status, 409);

  const status = data(await owner.get("/api/v1/email"));
  assert.equal(status.configured, true);
  assert.ok(status.counts.delivered >= 1);
});

test("email failures: provider rejection is final with a clear reason; outages retry; no provider falls back to copy-link", async () => {
  const env = emailEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const c = data(await owner.post("/api/v1/clients", { company_code: "FAIL-CO", legal_name: "Synthetic Fail Ltd", contact_name: "Fa Example", contact_email: "fa@fail.synthetic.test" }));
  env.EMAIL_TRANSPORT.reply = () => ({ status: 422, body: { message: "Invalid `to` field." } });
  const a = data(await owner.post(`/api/v1/clients/${c.id}/invitations`, { email: "a@fail.synthetic.test", full_name: "Ann Example" }));
  await owner.settle();
  let r = await env.DB.prepare("SELECT * FROM saas_email_messages WHERE id=?").bind(a.delivery.message_id).first();
  assert.equal(r.status, "failed");
  assert.equal(r.payload_enc, null);
  assert.match(r.last_error, /rejected the message: Invalid `to` field/);
  env.EMAIL_TRANSPORT.reply = () => ({ status: 503, body: {} });
  const b = data(await owner.post(`/api/v1/clients/${c.id}/invitations`, { email: "b@fail.synthetic.test", full_name: "Ben Example" }));
  await owner.settle();
  r = await env.DB.prepare("SELECT * FROM saas_email_messages WHERE id=?").bind(b.delivery.message_id).first();
  assert.equal(r.status, "queued");
  assert.ok(r.payload_enc && Date.parse(r.next_attempt_at) > Date.now());
  assert.match(r.last_error, /retry automatically/);
  // Audit trail of the failure.
  const audit = data(await owner.get("/api/v1/audit?action=email.failed"));
  assert.equal(audit.items.length, 1);

  const plain = makeEnv();
  const { b: o2 } = await bootstrapSuperAdmin(plain);
  const c2 = data(await o2.post("/api/v1/clients", { company_code: "NOMAIL", legal_name: "Synthetic No Mail Ltd", contact_name: "No Example", contact_email: "no@nomail.synthetic.test" }));
  const i2 = data(await o2.post(`/api/v1/clients/${c2.id}/invitations`, { email: "x@nomail.synthetic.test", full_name: "Xia Example" }));
  assert.match(i2.invite_url, /#token=/);
  assert.equal(i2.delivery.status, "not_configured");
  assert.equal((await hook(plain, { type: "email.delivered", data: {} }, { secret: "whsec_" + btoa("synthetic-unused-secret") })).status, 503);
});

// ---------------------------------------------------------------- payments
const payEnv = (over = {}) => makeEnv({ PAYMENT_GATEWAY: "test", PAYMENT_TEST_SECRET: b64url(randomBytes(24)), CONTROL_ORIGIN_OVERRIDE: ORIGIN, ...over });
async function gatewayHook(env, evt, secret = env.PAYMENT_TEST_SECRET) {
  const body = JSON.stringify({ event_id: "evt_" + crypto.randomUUID().replaceAll("-", ""), currency: "INR", occurred_at: new Date().toISOString(), ...evt });
  const res = await worker.fetch(new Request(ORIGIN + "/api/payments/v1/webhooks/test", { method: "POST", headers: { "X-Test-Signature": await hmacHex(enc.encode(secret), body) }, body }), env, {});
  return { status: res.status, body: await res.json(), sent: JSON.parse(body) };
}

test("online payments: hosted checkout, verified webhook, exactly-once recording and duplicate prevention", async () => {
  const env = payEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const { client, sub } = await paidClient(env, owner);
  assert.equal(sub.total_amount_minor, 1200000);
  const req = data(await owner.post(`/api/v1/subscriptions/${sub.id}/payment-requests`, { amount: "5000" }));
  assert.match(req.checkout_url, /\/api\/payments\/v1\/test-checkout\//);
  assert.equal((await owner.post(`/api/v1/subscriptions/${sub.id}/payment-requests`, {})).body.error.code, "PAYMENT_REQUEST_OPEN");
  const r = await env.DB.prepare("SELECT * FROM saas_payment_requests WHERE id=?").bind(req.id).first();

  assert.equal((await gatewayHook(env, { type: "payment.captured", order_id: r.gateway_order_id, payment_id: "pay_1", amount_minor: 500000 }, "x".repeat(24))).status, 401, "forged signature");
  const paid = await gatewayHook(env, { type: "payment.captured", order_id: r.gateway_order_id, payment_id: "pay_1", amount_minor: 500000 });
  assert.deepEqual([paid.status, paid.body.data.outcome], [200, "recorded"]);
  // Same event redelivered, and a different event for the same gateway payment: both no-ops.
  const replay = await worker.fetch(new Request(ORIGIN + "/api/payments/v1/webhooks/test", { method: "POST", headers: { "X-Test-Signature": await hmacHex(enc.encode(env.PAYMENT_TEST_SECRET), JSON.stringify(paid.sent)) }, body: JSON.stringify(paid.sent) }), env, {});
  assert.equal((await replay.json()).data.duplicate_event, true);
  assert.equal((await gatewayHook(env, { type: "payment.captured", order_id: r.gateway_order_id, payment_id: "pay_1", amount_minor: 500000 })).body.data.outcome, "duplicate_payment");
  // A second, different charge for the same request is held for review, not booked.
  assert.equal((await gatewayHook(env, { type: "payment.captured", order_id: r.gateway_order_id, payment_id: "pay_2", amount_minor: 500000 })).body.data.outcome, "review");
  const pays = await env.DB.prepare("SELECT * FROM saas_payments WHERE subscription_id=?").bind(sub.id).all();
  assert.equal(pays.results.length, 1);
  assert.deepEqual([pays.results[0].channel, pays.results[0].method, pays.results[0].amount_minor], ["gateway", "online", 500000]);

  // Amount mismatch -> review.
  const req2 = data(await owner.post(`/api/v1/subscriptions/${sub.id}/payment-requests`, { amount: "1000" }));
  const r2 = await env.DB.prepare("SELECT * FROM saas_payment_requests WHERE id=?").bind(req2.id).first();
  assert.equal((await gatewayHook(env, { type: "payment.captured", order_id: r2.gateway_order_id, payment_id: "pay_3", amount_minor: 1 })).body.data.outcome, "review");
  assert.equal((await env.DB.prepare("SELECT status FROM saas_payment_requests WHERE id=?").bind(req2.id).first()).status, "review");

  // Manual payments are unchanged and appear in the same history.
  data(await owner.post(`/api/v1/subscriptions/${sub.id}/payments`, { amount: "1000", method: "upi", reference: "UTR-SYN-9" }));
  const hist = data(await owner.get("/api/v1/payments"));
  assert.deepEqual(hist.payments.map((p) => p.channel).sort(), ["gateway", "manual"]);
  assert.ok(hist.open_requests.some((x) => x.status === "review"));
  assert.equal(hist.gateway.live, false);

  // Simulator page (local test gateway only) runs the same signed path end to end.
  const req3 = data(await owner.post(`/api/v1/subscriptions/${sub.id}/payment-requests`, { amount: "500" }));
  const page = await worker.fetch(new Request(req3.checkout_url), env, {});
  assert.match(await page.text(), /TEST MODE/);
  const go = await worker.fetch(new Request(req3.checkout_url, { method: "POST", body: "outcome=paid", headers: { "Content-Type": "application/x-www-form-urlencoded" } }), env, {});
  assert.equal(go.status, 303);
  assert.equal((await env.DB.prepare("SELECT status FROM saas_payment_requests WHERE id=?").bind(req3.id).first()).status, "paid");

  // Cancel, roles, audit.
  const req4 = data(await owner.post(`/api/v1/subscriptions/${sub.id}/payment-requests`, { amount: "100" }));
  assert.equal(data(await owner.post(`/api/v1/payment-requests/${req4.id}/cancel`, {})).status, "cancelled");
  const viewer = await staff(env, owner, "viewer", "viewer@pay.synthetic.test");
  assert.equal((await viewer.post(`/api/v1/subscriptions/${sub.id}/payment-requests`, {})).status, 403);
  assert.equal((await viewer.get("/api/v1/payments")).status, 200);
  const audit = data(await owner.get("/api/v1/audit?action=payment.online"));
  assert.ok(audit.items.some((a) => a.action === "payment.online_received") && audit.items.some((a) => a.action === "payment.online_review"));
  assert.ok(client.id);
});

test("the test gateway can never run in production; no card data fields exist", async () => {
  const env = payEnv({ CONTROL_ORIGIN_OVERRIDE: undefined });
  const { b: owner } = await bootstrapSuperAdmin(env);
  const { sub } = await paidClient(env, owner, "PRODCO");
  const r = await owner.post(`/api/v1/subscriptions/${sub.id}/payment-requests`, {});
  assert.deepEqual([r.status, r.body.error.code], [503, "GATEWAY_NOT_CONFIGURED"]);
  assert.equal((await gatewayHook(env, { type: "payment.captured" })).status, 503);
  const cols = (await env.DB.prepare("SELECT group_concat(name) AS c FROM pragma_table_info('saas_payments')").first()).c + "," + (await env.DB.prepare("SELECT group_concat(name) AS c FROM pragma_table_info('saas_payment_requests')").first()).c;
  assert.ok(!/card|cvv|pan_|expiry/i.test(cols), cols);
});

// ---------------------------------------------------------------- legacy bridge (fake Supabase)
function fakeSupabase(totpSecret) {
  const jwt = (claims) => "h." + btoa(JSON.stringify(claims)).replace(/=+$/, "") + ".s";
  const db = {
    saas_billing_drafts: [{ id: "11111111-1111-4111-8111-111111111111", document_no: "PF-0001", kind: "proforma", total_minor: 118000, currency: "INR", payment_status: "pending" }],
    saas_companies: [{ id: "22222222-2222-4222-8222-222222222222", code: "LEGACY1", name: "Legacy Co", status: "active" }],
    saas_tickets: [], saas_license_clients: [], saas_documents: [], saas_products: [],
  };
  const s = { db, logins: 0, rpc: [], uploads: [], async fetch(r) {
    const u = new URL(r.url), p = u.pathname, body = ["POST", "PATCH"].includes(r.method) ? (r.headers.get("Content-Type") || "").includes("json") ? JSON.parse(await r.text()) : new Uint8Array(await r.arrayBuffer()) : null;
    const res = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { "Content-Type": "application/json" } });
    const auth = r.headers.get("Authorization") || "";
    if (p === "/auth/v1/token" && u.searchParams.get("grant_type") === "password") { s.logins++; return body.password === "Bridge#Synthetic-1" ? res({ access_token: jwt({ aal: "aal1" }), refresh_token: "r1", expires_in: 3600, user: { factors: [{ id: "f1", factor_type: "totp", status: "verified" }] } }) : res({ message: "bad" }, 400); }
    if (p === "/auth/v1/factors/f1/challenge") return res({ id: "c1" });
    if (p === "/auth/v1/factors/f1/verify") { s.lastCode = body.code; return res({ access_token: jwt({ aal: "aal2" }), refresh_token: "r2", expires_in: 3600 }); }
    if (!auth.includes(jwt({ aal: "aal2" }))) return res({ message: "aal2 required" }, 401);
    if (p.startsWith("/rest/v1/rpc/")) { s.rpc.push({ fn: p.slice(13), args: body }); return res(p.endsWith("cancel_proforma_payment") ? true : { ok: true }); }
    if (p.startsWith("/storage/v1/object/authenticated/")) return new Response(new Uint8Array([37, 80, 68, 70]), { headers: { "Content-Type": "application/pdf" } });
    if (p.startsWith("/storage/v1/object/")) { s.uploads.push({ path: p, bytes: body.length }); return res({ Key: p }); }
    const table = p.replace("/rest/v1/", ""), rows = db[table] ?? [];
    const idEq = u.searchParams.get("id")?.replace("eq.", "");
    if (r.method === "GET") return res(idEq ? rows.filter((x) => x.id === idEq) : rows);
    if (r.method === "POST") { const row = { id: crypto.randomUUID(), ...body, ...(table === "saas_documents" ? { object_path: "co/" + crypto.randomUUID() + ".pdf", status: "pending" } : {}) }; rows.push(row); db[table] = rows; return res([row], 201); }
    if (r.method === "PATCH") { const hit = rows.filter((x) => x.id === idEq); hit.forEach((x) => Object.assign(x, body)); return res(hit); }
    return res({}, 404);
  } };
  return s;
}
const bridgeEnv = () => {
  const totp = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  return makeEnv({ LEGACY_BRIDGE_ENABLED: "true", SUPABASE_URL: "https://legacyproj.supabase.co", SUPABASE_ANON_KEY: "sb_publishable_synthetic", SUPABASE_BRIDGE_EMAIL: "bridge@synthetic.test", SUPABASE_BRIDGE_PASSWORD: "Bridge#Synthetic-1", SUPABASE_BRIDGE_TOTP_SECRET: totp, SUPABASE_TRANSPORT: fakeSupabase(totp) });
};

test("legacy modules are served through the authenticated server-side bridge with role checks and audit", async () => {
  const env = bridgeEnv();
  const sbx = env.SUPABASE_TRANSPORT;
  const { b: owner } = await bootstrapSuperAdmin(env);
  const cat = data(await owner.get("/api/v1/legacy"));
  assert.equal(cat.configured, true);
  assert.ok(["billing_drafts", "documents", "products", "companies"].every((k) => cat.modules.some((m) => m.key === k)));
  assert.ok(!cat.modules.some((m) => m.key === "tickets"), "tickets now live in D1, not the bridge");
  const drafts = data(await owner.get("/api/v1/legacy/billing_drafts"));
  assert.equal(drafts.rows[0].document_no, "PF-0001");
  data(await owner.get("/api/v1/legacy/companies"));
  assert.equal(sbx.logins, 1, "bridge session (aal2) is cached, encrypted, in D1");
  assert.match(sbx.lastCode, /^\d{6}$/);
  const stored = await env.DB.prepare("SELECT access_enc FROM saas_bridge_session").first();
  assert.ok(stored.access_enc.startsWith("v1.") && !stored.access_enc.includes("aal2"));

  // RPC actions are validated and mapped exactly as the legacy app called them.
  data(await owner.post("/api/v1/legacy/billing_drafts/_/create_draft", { subscription: "33333333-3333-4333-8333-333333333333", kind: "proforma", months: 12, gst: 18, tax_mode: "cgst_sgst", sac: "998314", place: "Maharashtra" }));
  assert.deepEqual(sbx.rpc.at(-1), { fn: "saas_create_billing_draft", args: { p_subscription: "33333333-3333-4333-8333-333333333333", p_kind: "proforma", p_months: 12, p_gst: 18, p_tax_mode: "cgst_sgst", p_sac: "998314", p_place: "Maharashtra" } });
  const id = drafts.rows[0].id;
  assert.equal((await owner.post(`/api/v1/legacy/billing_drafts/${id}/confirm_received`, { amount: "1", reference: "UTR", method: "upi", paid_at: new Date().toISOString(), reviewed: true })).body.error.code, "AMOUNT_MISMATCH");
  data(await owner.post(`/api/v1/legacy/billing_drafts/${id}/confirm_received`, { amount: "1180", reference: "UTR-1", method: "upi", paid_at: new Date().toISOString(), reviewed: true }));
  assert.equal(sbx.rpc.at(-1).args.p_amount, 118000);
  assert.equal((await owner.post("/api/v1/legacy/billing_drafts/_/drop_table", {})).status, 404, "only declared actions");

  // License credential: token shown once, only its SHA-256 reaches Supabase.
  const key = data(await owner.post("/api/v1/legacy/license_clients/_/create_key", { product_id: "44444444-4444-4444-8444-444444444444", label: "HR server" }));
  assert.match(key.token, /^oc_lic_/);
  assert.equal(sbx.db.saas_license_clients[0].token_hash.length, 64);
  assert.ok(!JSON.stringify(sbx.db.saas_license_clients).includes(key.token));

  // Declared-field CRUD with validation (products); tickets are no longer reachable through the bridge.
  const pr = data(await owner.post("/api/v1/legacy/products", { code: "hr2", name: "HR Two", active: true, sneaky: "x" }));
  assert.equal(pr.sneaky, undefined);
  assert.equal(pr.code, "HR2");
  assert.equal((await owner.post("/api/v1/legacy/products", { code: "!", name: "x", active: true })).status, 400);
  assert.equal((await owner.get("/api/v1/legacy/tickets")).status, 404);
  // Document upload and download.
  const doc = data(await owner.req("PUT", "/api/v1/legacy/documents/upload?company_id=22222222-2222-4222-8222-222222222222&category=tax&filename=gst.pdf", enc.encode("%PDF-1.4 synthetic"), { "Content-Type": "application/pdf" }));
  assert.equal(doc.status, "uploaded");
  assert.equal(sbx.uploads.length, 1);
  const dl = await owner.get(`/api/v1/legacy/documents/${doc.id}/download`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get("Content-Disposition"), /attachment/);

  // Roles: CSM sees support and billing (read) but cannot issue billing documents or keys.
  const csm = await staff(env, owner, "csm", "csm@bridge.synthetic.test");
  const ccat = data(await csm.get("/api/v1/legacy"));
  assert.ok(!ccat.modules.some((m) => m.key === "products" && m.can_manage));
  assert.equal((await csm.post("/api/v1/legacy/billing_drafts/_/create_draft", {})).status, 403);
  assert.equal((await csm.post("/api/v1/legacy/license_clients/_/create_key", {})).status, 403);
  assert.equal((await csm.get("/api/v1/legacy/documents")).status, 200);
  const audit = data(await owner.get("/api/v1/audit?action=legacy."));
  assert.ok(audit.items.some((a) => a.action === "legacy.billing_drafts.create_draft") && audit.items.some((a) => a.action === "legacy.documents.upload"));
});

test("bridge is fail-closed when not configured", async () => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  assert.equal(data(await owner.get("/api/v1/legacy")).configured, false);
  const r = await owner.get("/api/v1/legacy/billing_drafts");
  assert.deepEqual([r.status, r.body.error.code], [503, "BRIDGE_NOT_CONFIGURED"]);
});

test("one login: with UNIFIED_LOGIN the legacy sign-in is retired and / opens the Control Center", async () => {
  const on = makeEnv({ UNIFIED_LOGIN: "true" });
  const root = await worker.fetch(new Request(ORIGIN + "/"), on, {});
  assert.deepEqual([root.status, root.headers.get("Location")], [302, "/control/"]);
  const sess = await worker.fetch(new Request(ORIGIN + "/api/session", { method: "POST", headers: { Origin: ORIGIN } }), on, {});
  assert.equal(sess.status, 410);
  const off = makeEnv();
  assert.equal((await worker.fetch(new Request(ORIGIN + "/"), off, {})).status, 200, "legacy app still served until the flag is set");
});

test("legacy import: generated SQL applies cleanly, keeps codes, maps plans explicitly and yields working clients", async () => {
  const { buildImport } = await import("../../scripts/import-legacy.mjs");
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const plans = data(await owner.get("/api/v1/plans"));
  const ver = data(await owner.post("/api/v1/plans/STANDARD/versions", { price: "100", pricing_mode: "per_employee", billing_months: 12, employee_limit: 100, storage_bytes: GB, trial_days: 0, features: plans.find((p) => p.code === "STANDARD").template_features }));
  const src = {
    saas_companies: [
      { id: "aaaaaaaa-0000-4000-8000-000000000001", code: "rcl-demo", name: "Synthetic Legacy One", contact_email: "one@legacy.synthetic.test", admin_account_email: "admin@legacy.synthetic.test", tax_id: "27ABCDE1234F1Z5", status: "active" },
      { id: "aaaaaaaa-0000-4000-8000-000000000002", code: "OLD_2", name: "Synthetic Legacy Two", company_email: "two@legacy.synthetic.test", status: "active" },
      { id: "aaaaaaaa-0000-4000-8000-000000000003", code: "NOEMAIL", name: "No Email", status: "active" },
    ],
    saas_subscriptions: [
      { id: "bbbbbbbb-0000-4000-8000-000000000001", company_id: "aaaaaaaa-0000-4000-8000-000000000001", plan_id: "cccccccc-0000-4000-8000-000000000001", state: "active", licensed_users: 40, billing_months: 12, agreed_total_minor: 4800000, starts_at: new Date(Date.now() - 86400000).toISOString(), ends_at: new Date(Date.now() + 300 * 86400000).toISOString() },
      { id: "bbbbbbbb-0000-4000-8000-000000000002", company_id: "aaaaaaaa-0000-4000-8000-000000000002", plan_id: "cccccccc-0000-4000-8000-000000000999", state: "active", licensed_users: 5, billing_months: 1, agreed_total_minor: 500, starts_at: new Date().toISOString(), ends_at: new Date(Date.now() + 86400000 * 30).toISOString() },
    ],
  };
  const { sql, report } = buildImport(src, { "cccccccc-0000-4000-8000-000000000001": ver.id });
  env.DB.raw.exec(sql);
  env.DB.raw.exec(sql); // idempotent
  assert.equal(report.companies.imported.length, 2);
  assert.equal(report.companies.skipped[0].reason, "no valid contact, company or admin email");
  assert.equal(report.subscriptions.needs_plan_map.length, 1);
  const list = data(await owner.get("/api/v1/clients"));
  const one = list.find((c) => c.company_code === "RCL-DEMO");
  assert.deepEqual([one.lifecycle, one.subscription_status, one.total_amount_minor], ["active", "active", 4800000]);
  assert.equal(list.find((c) => c.company_code === "OLD_2").lifecycle, "onboarding");
  const snap = (await hrCall(env, "/api/hr/v1/entitlements", { company_code: "RCL-DEMO" })).body.snapshot;
  assert.equal(snap.access.allowed, true);
  assert.equal(snap.limits.employees, 40);
  assert.deepEqual(snap.administrators.map((a) => a.email), ["admin@legacy.synthetic.test"]);
  const map = await env.DB.prepare("SELECT count(*) AS n FROM saas_legacy_map").first();
  assert.equal(map.n, 3);
});
