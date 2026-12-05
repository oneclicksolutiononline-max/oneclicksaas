// Shared test harness. All values are synthetic and generated per run; nothing here is a real credential.
import worker from "../worker.mjs";
import { b64url, base32Decode, randomBytes, totpAt } from "../control/crypto.mjs";
import { AUD_HR_TO_SAAS, sign } from "../control/hr-integration.mjs";
import { D1Shim, R2Shim } from "./d1-shim.mjs";

export const ORIGIN = "https://saas.oneclicksolution.online";
export const PASSWORD = "Synthetic#Pass-2026";

export function makeEnv(over = {}) {
  return {
    DB: new D1Shim(), FILES: new R2Shim(),
    ASSETS: { fetch: async (r) => new Response(`<html><body>${new URL(r.url).pathname}</body></html>`, { headers: { "Content-Type": "text/html" } }) },
    CONTROL_ENABLED: "true", HR_INTEGRATION_ENABLED: "true",
    SAAS_ENCRYPTION_KEY: b64url(randomBytes(32)).replace(/-/g, "+").replace(/_/g, "/") + "=",
    SAAS_BOOTSTRAP_TOKEN: b64url(randomBytes(32)),
    HR_INTEGRATION_SECRET: b64url(randomBytes(40)),
    HR_INTEGRATION_URL: "https://hr.test.invalid/api/integration/v1/saas-events",
    // Recording stand-in for the HR service binding: no network traffic leaves the test process.
    HR_SERVICE: { received: [], status: 200, async fetch(r) { this.received.push({ url: r.url, headers: Object.fromEntries(r.headers), body: new Uint8Array(await r.arrayBuffer()) }); return new Response("ok", { status: this.status }); } },
    ...over,
  };
}

let ipCounter = 1;
/** Browser-like session: keeps the cookie and sends the CSRF header + Origin. */
export class Browser {
  constructor(env) { this.env = env; this.cookie = ""; this.ip = `198.51.100.${ipCounter++ % 250}`; this.waits = []; }
  async req(method, path, body, headers = {}) {
    const h = { "X-OC-Control": "1", "CF-Connecting-IP": this.ip, ...headers };
    if (method !== "GET") h.Origin = ORIGIN;
    if (this.cookie) h.Cookie = this.cookie;
    let payload;
    if (body instanceof Uint8Array) payload = body;
    else if (body !== undefined) { payload = JSON.stringify(body); h["Content-Type"] = "application/json"; }
    const ctx = { waitUntil: (p) => this.waits.push(p) };
    const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: h, body: payload }), this.env, ctx);
    const set = res.headers.get("Set-Cookie");
    if (set) { const v = set.split(";")[0]; this.cookie = v.endsWith("=") ? "" : v; }
    const type = res.headers.get("Content-Type") || "";
    const data = type.includes("json") ? await res.json() : await res.arrayBuffer();
    return { status: res.status, body: data, headers: res.headers };
  }
  get(p) { return this.req("GET", p); }
  post(p, b = {}) { return this.req("POST", p, b); }
  patch(p, b) { return this.req("PATCH", p, b); }
  put(p, b) { return this.req("PUT", p, b); }
  async settle() { await Promise.allSettled(this.waits.splice(0)); }
}

export async function currentTotp(secret, offsetSteps = 0) {
  return totpAt(secret, Math.floor(Date.now() / 30000) + offsetSteps);
}
export { base32Decode };

/** Sign in end to end (password -> MFA enrol or verify). Returns the TOTP secret. */
export async function signIn(b, email, password = PASSWORD, secret = null) {
  const login = await b.post("/api/v1/auth/login", { email, password });
  if (login.status !== 200) throw new Error("login failed " + JSON.stringify(login.body));
  if (login.body.data.stage === "mfa_enroll") {
    const e = await b.post("/api/v1/auth/mfa/enroll");
    secret = e.body.data.secret;
  }
  // Use the next step if the current one was already consumed by an earlier sign-in in this window.
  for (const off of [0, 1]) {
    const v = await b.post("/api/v1/auth/mfa/verify", { code: await currentTotp(secret, off) });
    if (v.status === 200) return secret;
  }
  throw new Error("mfa failed");
}

export async function bootstrapSuperAdmin(env, email = "owner@synthetic.test") {
  const b = new Browser(env);
  const r = await b.post("/api/v1/auth/bootstrap", { bootstrap_token: env.SAAS_BOOTSTRAP_TOKEN, email, display_name: "Synthetic Owner", password: PASSWORD });
  if (r.status !== 200) throw new Error("bootstrap failed " + JSON.stringify(r.body));
  const secret = await signIn(b, email);
  return { b, secret };
}

/** Invite a staff member and complete setup + MFA as them. */
export async function staff(env, admin, role, email) {
  const inv = await admin.post("/api/v1/admins", { email, display_name: "Synthetic " + role, role });
  const token = inv.body.data.setup_url.split("/setup/")[1];
  const b = new Browser(env);
  const s = await b.post("/api/v1/auth/setup", { token, password: PASSWORD });
  if (s.status !== 200) throw new Error("setup failed " + JSON.stringify(s.body));
  await signIn(b, email);
  return b;
}

/** Signed HR -> SaaS request, exactly as the HR backend would send it. */
export async function hrCall(env, path, body, { secret = env.HR_INTEGRATION_SECRET, audience = AUD_HR_TO_SAAS, mutate } = {}) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  let headers = { "Content-Type": "application/json", ...(await sign(secret, audience, "POST", path, bytes)) };
  if (mutate) headers = mutate(headers);
  const res = await worker.fetch(new Request(ORIGIN + path, { method: "POST", headers, body: bytes }), env, { waitUntil() {} });
  const type = res.headers.get("Content-Type") || "";
  return { status: res.status, body: type.includes("json") ? await res.json() : new Uint8Array(await res.arrayBuffer()), headers };
}

export const PNG_1PX = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
