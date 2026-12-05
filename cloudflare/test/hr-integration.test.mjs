// HR <-> SaaS integration contract: signatures, replay protection, push outbox and reconciliation.
import test from "node:test";
import assert from "node:assert/strict";
import { hmacHex } from "../control/crypto.mjs";
import { AUD_HR_TO_SAAS, AUD_SAAS_TO_HR, canonical, dispatchOutbox, sign } from "../control/hr-integration.mjs";
import worker from "../worker.mjs";
import { ORIGIN, bootstrapSuperAdmin, hrCall, makeEnv } from "./helpers.mjs";

const data = (r) => { if (!r.body.ok) throw new Error(`${r.status} ${JSON.stringify(r.body.error)}`); return r.body.data; };

async function seedClient(env, owner) {
  const plans = data(await owner.get("/api/v1/plans"));
  const basic = plans.find((p) => p.code === "BASIC");
  const ver = data(await owner.post("/api/v1/plans/BASIC/versions", { price: "40", pricing_mode: "per_employee", billing_months: 1, employee_limit: 20, storage_bytes: 1073741824, trial_days: 7, features: basic.template_features }));
  const c = data(await owner.post("/api/v1/clients", { company_code: "SIPL", legal_name: "Synthetic Integration Pvt Ltd", contact_name: "Ira Example", contact_email: "ira@integration.synthetic.test" }));
  data(await owner.post(`/api/v1/clients/${c.id}/subscriptions`, { revision: 1, plan_version_id: ver.id, kind: "trial", licensed_employees: 5 }));
  return c;
}

test("signed requests: tampering, wrong key, stale timestamp, replay and reflected direction are all refused", async () => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const c = await seedClient(env, owner);
  const good = await hrCall(env, "/api/hr/v1/entitlements", { client_id: c.id });
  assert.equal(good.status, 200);
  assert.equal(good.body.snapshot.client.company_code, c.company_code);
  assert.equal(good.body.snapshot.access.allowed, false, "draft clients are not yet allowed");

  assert.equal((await hrCall(env, "/api/hr/v1/entitlements", { client_id: c.id }, { secret: "x".repeat(48) })).status, 401);
  assert.equal((await hrCall(env, "/api/hr/v1/entitlements", { client_id: c.id }, { audience: AUD_SAAS_TO_HR })).status, 401);
  assert.equal((await hrCall(env, "/api/hr/v1/entitlements", { client_id: c.id }, { mutate: (h) => ({ ...h, "X-OC-Timestamp": String(Math.floor(Date.now() / 1000) - 900) }) })).status, 401);
  assert.equal((await hrCall(env, "/api/hr/v1/entitlements", { client_id: c.id }, { mutate: (h) => ({ ...h, "X-OC-Signature": "0".repeat(64) }) })).status, 401);
  const noSig = await worker.fetch(new Request(ORIGIN + "/api/hr/v1/entitlements", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }), env, {});
  assert.equal(noSig.status, 401);

  // Exact replay of a captured request.
  const bytes = new TextEncoder().encode(JSON.stringify({ client_id: c.id }));
  const headers = { "Content-Type": "application/json", ...(await sign(env.HR_INTEGRATION_SECRET, AUD_HR_TO_SAAS, "POST", "/api/hr/v1/entitlements", bytes)) };
  const send = () => worker.fetch(new Request(ORIGIN + "/api/hr/v1/entitlements", { method: "POST", headers, body: bytes }), env, {});
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 401);

  // Body tampering with a valid header set.
  const h2 = { "Content-Type": "application/json", ...(await sign(env.HR_INTEGRATION_SECRET, AUD_HR_TO_SAAS, "POST", "/api/hr/v1/entitlements", bytes)) };
  const tampered = await worker.fetch(new Request(ORIGIN + "/api/hr/v1/entitlements", { method: "POST", headers: h2, body: JSON.stringify({ company_code: "OTHER-CODE" }) }), env, {});
  assert.equal(tampered.status, 401);
});

test("secret rotation: previous secret accepted during the overlap window", async () => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const c = await seedClient(env, owner);
  const old = env.HR_INTEGRATION_SECRET;
  env.HR_INTEGRATION_SECRET = "n".repeat(20) + old;
  env.HR_INTEGRATION_SECRET_PREVIOUS = old;
  assert.equal((await hrCall(env, "/api/hr/v1/entitlements", { client_id: c.id }, { secret: old })).status, 200);
  delete env.HR_INTEGRATION_SECRET_PREVIOUS;
  assert.equal((await hrCall(env, "/api/hr/v1/entitlements", { client_id: c.id }, { secret: old })).status, 401);
});

test("integration is fail-closed when disabled or unconfigured", async () => {
  const env = makeEnv({ HR_INTEGRATION_ENABLED: "false" });
  assert.equal((await hrCall(env, "/api/hr/v1/entitlements", { company_code: "ABCD-1234" })).status, 503);
  const env2 = makeEnv({ HR_INTEGRATION_SECRET: "short" });
  assert.equal((await hrCall(env2, "/api/hr/v1/entitlements", { company_code: "ABCD-1234" }, { secret: "short" })).status, 503);
  const env3 = makeEnv();
  const nf = await hrCall(env3, "/api/hr/v1/entitlements", { company_code: "NOPE-1234" });
  assert.equal(nf.status, 404);
  assert.equal(nf.body.access.allowed, false);
});

test("outbox pushes signed snapshots to HR, supersedes stale events and retries with backoff", async () => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const c = await seedClient(env, owner);
  await owner.settle();
  const hr = env.HR_SERVICE;
  assert.ok(hr.received.length >= 1, "mutation triggered an immediate push");
  const last = hr.received.at(-1);
  // HR-side verification exactly as documented in the contract.
  const msg = await canonical(AUD_SAAS_TO_HR, "POST", new URL(last.url).pathname, last.headers["x-oc-timestamp"], last.headers["x-oc-nonce"], last.body);
  assert.equal(await hmacHex(new TextEncoder().encode(env.HR_INTEGRATION_SECRET), msg), last.headers["x-oc-signature"]);
  const payload = JSON.parse(new TextDecoder().decode(last.body));
  assert.equal(payload.event, "entitlements.updated");
  assert.equal(payload.snapshot.client.id, c.id);

  // Only the latest revision per client stays pending.
  const pending = await env.DB.prepare("SELECT count(*) AS n FROM saas_hr_outbox WHERE client_id=? AND status IN('pending','failed')").bind(c.id).first();
  assert.ok(pending.n <= 1);

  // Failure path: HR down -> failed with a future retry time, then recovers.
  hr.status = 503;
  await owner.post(`/api/v1/clients/${c.id}/resync`);
  await owner.settle();
  const failed = await env.DB.prepare("SELECT * FROM saas_hr_outbox WHERE client_id=? ORDER BY created_at DESC LIMIT 1").bind(c.id).first();
  assert.equal(failed.status, "failed");
  assert.equal(failed.last_error, "HTTP 503");
  assert.ok(Date.parse(failed.next_attempt_at) > Date.now());
  hr.status = 200;
  await env.DB.prepare("UPDATE saas_hr_outbox SET next_attempt_at=? WHERE id=?").bind(new Date(Date.now() - 1000).toISOString(), failed.id).run();
  const res = await dispatchOutbox(env);
  assert.equal(res.delivered, 1);
  const status = data(await owner.get("/api/v1/integration"));
  assert.equal(status.configured.shared_secret, true);
  assert.ok(!JSON.stringify(status).includes(env.HR_INTEGRATION_SECRET), "secret never exposed");
});

test("reconciliation feed and usage validation", async () => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const c = await seedClient(env, owner);
  const feed = await hrCall(env, "/api/hr/v1/clients", {});
  assert.ok(feed.body.clients.some((x) => x.id === c.id && x.revision >= 2));
  assert.equal((await hrCall(env, "/api/hr/v1/usage", { client_id: c.id, active_employees: -1, sequence: 1, reported_at: new Date().toISOString() })).status, 400);
  assert.equal((await hrCall(env, "/api/hr/v1/usage", { client_id: c.id, active_employees: 3, storage: { "../x": 1 }, sequence: 1, reported_at: new Date().toISOString() })).status, 400);
  const over = await hrCall(env, "/api/hr/v1/usage", { client_id: c.id, active_employees: 9, storage: { documents: 5 }, sequence: 2, reported_at: new Date().toISOString() });
  assert.equal(over.status, 200);
  assert.equal(over.body.over_limit.employees, true, "not active yet: limit is 0 so HR must block");
});
