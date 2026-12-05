import test from "node:test";
import assert from "node:assert/strict";
import { decryptSecret, encryptSecret, hashPassword, passwordProblem, totpAt, base32Encode, verifyPassword, verifyTotp } from "../control/crypto.mjs";
import worker from "../worker.mjs";
import { Browser, ORIGIN, PASSWORD, bootstrapSuperAdmin, currentTotp, makeEnv, signIn, staff } from "./helpers.mjs";

test("TOTP matches RFC 6238 SHA-1 test vector", async () => {
  const secret = base32Encode(new TextEncoder().encode("12345678901234567890"));
  assert.equal(await totpAt(secret, Math.floor(59 / 30)), "287082");
  assert.equal(await totpAt(secret, Math.floor(1111111109 / 30)), "081804");
  // Replay of an already-used step is refused.
  const step = Math.floor(Date.now() / 30000);
  const code = await totpAt(secret, step);
  assert.equal(await verifyTotp(secret, code, 0), step);
  assert.equal(await verifyTotp(secret, code, step), 0);
});

test("passwords are salted PBKDF2 and policy is enforced", async () => {
  const h1 = await hashPassword(PASSWORD), h2 = await hashPassword(PASSWORD);
  assert.notEqual(h1, h2);
  assert.ok(await verifyPassword(PASSWORD, h1));
  assert.ok(!(await verifyPassword(PASSWORD + "x", h1)));
  assert.ok(passwordProblem("short"));
  assert.ok(passwordProblem("alllowercaseletters"));
  assert.ok(passwordProblem("Owner-Secret-2026!", "owner@x.test"));
  assert.equal(passwordProblem("Synthetic#Pass-2026", "owner@x.test"), null);
});

test("secrets at rest are AES-GCM bound to their owner", async () => {
  const env = makeEnv();
  const ct = await encryptSecret(env, "JBSWY3DPEHPK3PXP", "totp:a");
  assert.equal(await decryptSecret(env, ct, "totp:a"), "JBSWY3DPEHPK3PXP");
  await assert.rejects(decryptSecret(env, ct, "totp:b"));
  await assert.rejects(encryptSecret({}, "x", "y"), /SAAS_ENCRYPTION_KEY_MISSING/);
});

test("bootstrap requires the secret token and works only once", async () => {
  const env = makeEnv();
  const b = new Browser(env);
  const bad = await b.post("/api/v1/auth/bootstrap", { bootstrap_token: "wrong".repeat(10), email: "a@synthetic.test", display_name: "First Owner", password: PASSWORD });
  assert.equal(bad.status, 403);
  await bootstrapSuperAdmin(env);
  const again = await new Browser(env).post("/api/v1/auth/bootstrap", { bootstrap_token: env.SAAS_BOOTSTRAP_TOKEN, email: "b@synthetic.test", display_name: "Second Owner", password: PASSWORD });
  assert.equal(again.status, 403);
  const noToken = makeEnv({ SAAS_BOOTSTRAP_TOKEN: undefined });
  assert.equal((await new Browser(noToken).post("/api/v1/auth/bootstrap", { bootstrap_token: "", email: "c@synthetic.test", display_name: "Third Owner", password: PASSWORD })).status, 403);
});

test("login requires password then TOTP; pending session cannot reach data", async () => {
  const env = makeEnv();
  await bootstrapSuperAdmin(env);
  const b = new Browser(env);
  const login = await b.post("/api/v1/auth/login", { email: "owner@synthetic.test", password: PASSWORD });
  assert.equal(login.body.data.stage, "mfa_pending");
  assert.match(login.headers.get("Set-Cookie"), /^__Host-oc_ctl=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict/);
  assert.equal((await b.get("/api/v1/dashboard")).status, 401);
  assert.equal((await b.post("/api/v1/auth/mfa/verify", { code: "000000" })).status, 401);
  const me = await b.get("/api/v1/auth/me");
  assert.equal(me.body.data.authenticated, false);
  assert.equal(me.body.data.stage, "mfa_pending");
});

test("wrong passwords lock the account and are audited without revealing which part failed", async () => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const b = new Browser(env);
  for (let i = 0; i < 5; i++) {
    const r = await b.post("/api/v1/auth/login", { email: "owner@synthetic.test", password: "Wrong#Password-99" });
    assert.equal(r.status, 401);
    assert.equal(r.body.error.message, "Incorrect email or password.");
  }
  const locked = await b.post("/api/v1/auth/login", { email: "owner@synthetic.test", password: PASSWORD });
  assert.equal(locked.status, 423);
  const unknown = await b.post("/api/v1/auth/login", { email: "nobody@synthetic.test", password: PASSWORD });
  assert.equal(unknown.status, 401);
  const audit = await owner.get("/api/v1/audit?action=auth.login&outcome=denied");
  assert.ok(audit.body.data.items.length >= 6);
  assert.ok(audit.body.data.items.every((x) => !JSON.stringify(x).includes("Wrong#Password")));
});

test("CSRF: custom header and exact Origin are required", async () => {
  const env = makeEnv();
  const { b } = await bootstrapSuperAdmin(env);
  const noHeader = await worker.fetch(new Request(ORIGIN + "/api/v1/clients", { method: "POST", headers: { Origin: ORIGIN, Cookie: b.cookie, "Content-Type": "application/json" }, body: "{}" }), env, {});
  assert.equal(noHeader.status, 403);
  const foreign = await worker.fetch(new Request(ORIGIN + "/api/v1/clients", { method: "POST", headers: { Origin: "https://evil.example", "X-OC-Control": "1", Cookie: b.cookie, "Content-Type": "application/json" }, body: "{}" }), env, {});
  assert.equal(foreign.status, 403);
  const formPost = await b.req("POST", "/api/v1/clients", new TextEncoder().encode("a=1"), { "Content-Type": "application/x-www-form-urlencoded" });
  assert.equal(formPost.status, 415);
});

test("logout and admin disablement revoke sessions immediately", async () => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const csm = await staff(env, owner, "csm", "csm@synthetic.test");
  assert.equal((await csm.get("/api/v1/dashboard")).status, 200);
  const list = await owner.get("/api/v1/admins");
  const csmId = list.body.data.find((a) => a.email === "csm@synthetic.test").id;
  assert.equal((await owner.patch("/api/v1/admins/" + csmId, { status: "disabled" })).status, 200);
  assert.equal((await csm.get("/api/v1/dashboard")).status, 401);
  assert.equal((await owner.patch("/api/v1/admins/" + (await owner.get("/api/v1/auth/me")).body.data.admin.id, { status: "disabled" })).status, 409);
  await owner.post("/api/v1/auth/logout");
  assert.equal((await owner.get("/api/v1/dashboard")).status, 401);
});

test("role permissions are enforced server-side", async () => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const viewer = await staff(env, owner, "viewer", "viewer@synthetic.test");
  const csm = await staff(env, owner, "csm", "csm2@synthetic.test");
  const billing = await staff(env, owner, "billing", "billing@synthetic.test");
  assert.equal((await viewer.get("/api/v1/clients")).status, 200);
  assert.equal((await viewer.post("/api/v1/clients", {})).status, 403);
  assert.equal((await csm.post("/api/v1/plans/BASIC/versions", {})).status, 403);
  assert.equal((await csm.get("/api/v1/audit")).status, 403);
  assert.equal((await billing.get("/api/v1/admins")).status, 403);
  assert.equal((await billing.post("/api/v1/features", {})).status, 403);
  const me = await csm.get("/api/v1/auth/me");
  assert.ok(me.body.data.permissions.includes("clients.manage"));
  assert.ok(!me.body.data.permissions.includes("plans.manage"));
});

test("the last active Super Admin cannot be removed; setup links are single-use", async () => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  await assert.rejects(env.DB.prepare("UPDATE saas_admins SET status='disabled' WHERE role='super_admin'").run(), /SAAS_LAST_SUPER_ADMIN/);
  const inv = await owner.post("/api/v1/admins", { email: "second@synthetic.test", display_name: "Second", role: "super_admin" });
  const token = inv.body.data.setup_url.split("/setup/")[1];
  const b = new Browser(env);
  assert.equal((await b.post("/api/v1/auth/setup", { token, password: "weak" })).status, 400);
  assert.equal((await b.post("/api/v1/auth/setup", { token, password: PASSWORD })).status, 200);
  assert.equal((await b.post("/api/v1/auth/setup", { token, password: PASSWORD })).status, 400);
  const row = await env.DB.prepare("SELECT setup_token_hash,password_hash FROM saas_admins WHERE email='second@synthetic.test'").first();
  assert.equal(row.setup_token_hash, null);
  assert.ok(!row.password_hash.includes(PASSWORD));
});

test("MFA codes cannot be replayed to open a second session", async () => {
  const env = makeEnv();
  const { secret } = await bootstrapSuperAdmin(env);
  const b1 = new Browser(env), b2 = new Browser(env);
  await b1.post("/api/v1/auth/login", { email: "owner@synthetic.test", password: PASSWORD });
  await b2.post("/api/v1/auth/login", { email: "owner@synthetic.test", password: PASSWORD });
  const code = await currentTotp(secret, 1);
  assert.equal((await b1.post("/api/v1/auth/mfa/verify", { code })).status, 200);
  assert.equal((await b2.post("/api/v1/auth/mfa/verify", { code })).status, 401);
  void signIn;
});
