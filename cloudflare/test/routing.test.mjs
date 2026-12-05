import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.mjs";
import { makeEnv } from "./helpers.mjs";

const PROD = "https://saas.oneclicksolution.online", PREVIEW = "https://oneclicksaas.oneclicksolution-online.workers.dev", PAY = "https://pay.oneclicksolution.online";
const call = (env, url, init = {}) => worker.fetch(new Request(url, init), env, { waitUntil() {} });

test("Control API is behind an explicit release flag", async () => {
  const env = makeEnv({ CONTROL_ENABLED: undefined });
  const r = await call(env, PROD + "/api/v1/auth/me", { headers: { "X-OC-Control": "1" } });
  assert.equal(r.status, 503);
});

test("Control Center page is served full-screen at /control/ with strict headers", async () => {
  const env = makeEnv();
  const r = await call(env, PROD + "/control/");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /control\.html/);
  assert.match(r.headers.get("Content-Security-Policy"), /script-src 'self'/);
  assert.equal(r.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal((await call(env, PROD + "/control")).status, 301);
});

test("preview and payment hosts cannot reach the Control or HR APIs", async () => {
  const env = makeEnv();
  assert.equal((await call(env, PREVIEW + "/api/v1/auth/me", { headers: { "X-OC-Control": "1" } })).status, 403);
  assert.equal((await call(env, PREVIEW + "/api/hr/v1/entitlements", { method: "POST" })).status, 403);
  assert.equal((await call(env, PAY + "/api/v1/auth/me", { headers: { "X-OC-Control": "1" } })).status, 404);
  assert.equal((await call(env, PAY + "/api/hr/v1/entitlements", { method: "POST" })).status, 404);
  assert.equal((await call(env, "https://evil.example/api/v1/auth/me")).status, 404);
});

test("legacy routes keep working", async () => {
  const env = makeEnv();
  const r = await call(env, PROD + "/");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /index\.html/);
  const csm = await call(env, PROD + "/api/csm", { method: "POST" });
  assert.equal(csm.status, 503, "legacy CSM endpoint remains disabled");
});

test("scheduled handler is a no-op unless the Control Center is enabled", async () => {
  const waits = [];
  await worker.scheduled({}, makeEnv({ CONTROL_ENABLED: undefined }), { waitUntil: (p) => waits.push(p) });
  assert.equal(waits.length, 0);
  const env = makeEnv();
  await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) });
  const [result] = await Promise.all(waits);
  assert.deepEqual(result.expiries, { renewed: 0, expired: 0 });
});
