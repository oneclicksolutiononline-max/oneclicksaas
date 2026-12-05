// Local-only Control Center server for browser testing. Runs the real Worker against in-memory
// SQLite (D1 shim) + in-memory R2, serves ./dist, and seeds SYNTHETIC data. Never touches Cloudflare.
// Usage: npm run build && node --no-warnings scripts/local-control-server.mjs [port]
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../cloudflare/worker.mjs";
import { totpAt } from "../cloudflare/control/crypto.mjs";
import { Browser, PASSWORD, PNG_1PX, hrCall, makeEnv, signIn } from "../cloudflare/test/helpers.mjs";
import { fakeLegacySupabase, fakeResend, signedResendWebhook } from "./local-fakes.mjs";

const PORT = Number(process.argv[2] || 8788);
const LOCAL = `http://localhost:${PORT}`;
const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".webp": "image/webp", ".png": "image/png", ".json": "application/json" };

// Synthetic stand-ins for every external service (see scripts/local-fakes.mjs). Nothing leaves this machine.
const WEBHOOK_SECRET = "whsec_" + Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64");
const BRIDGE_PASSWORD = "Bridge#Synthetic-" + crypto.randomUUID();
const env = makeEnv({
  UNIFIED_LOGIN: "true",
  EMAIL_PROVIDER: "resend", RESEND_API_KEY: "re_synthetic_local_only", EMAIL_FROM: "ONE CLICK HR <invites@synthetic.test>", RESEND_WEBHOOK_SECRET: WEBHOOK_SECRET,
  EMAIL_TRANSPORT: fakeResend(async (payload) => {
    const { body, headers } = await signedResendWebhook(WEBHOOK_SECRET, payload);
    await worker.fetch(new Request("https://saas.oneclicksolution.online/api/email/v1/webhooks/resend", { method: "POST", headers, body }), env, { waitUntil: () => {} });
  }),
  PAYMENT_GATEWAY: "test", PAYMENT_TEST_SECRET: "synthetic-local-test-secret-" + crypto.randomUUID(),
  LEGACY_BRIDGE_ENABLED: "true", SUPABASE_URL: "https://synthetic-legacy.supabase.co", SUPABASE_ANON_KEY: "sb_publishable_synthetic", SUPABASE_BRIDGE_EMAIL: "bridge@synthetic.test",
  SUPABASE_BRIDGE_PASSWORD: BRIDGE_PASSWORD, SUPABASE_BRIDGE_TOTP_SECRET: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", SUPABASE_TRANSPORT: fakeLegacySupabase(BRIDGE_PASSWORD),
  ASSETS: {
    async fetch(req) {
      const p = normalize(decodeURIComponent(new URL(req.url).pathname)).replace(/^([/\\])+/, "");
      if (p.includes("..")) return new Response("Not found", { status: 404 });
      try { return new Response(await readFile(join(DIST, p)), { headers: { "Content-Type": TYPES[extname(p)] ?? "application/octet-stream" } }); }
      catch { return new Response("Not found", { status: 404 }); }
    },
  },
});

// ---------------------------------------------------------------- synthetic seed
async function seed() {
  const owner = new Browser(env);
  const send = (b) => async (m, p, body, h) => { const r = await b.req(m, p, body, h); if (r.status >= 300) throw new Error(`${m} ${p} -> ${r.status} ${JSON.stringify(r.body)}`); return r.body.data; };
  await owner.post("/api/v1/auth/bootstrap", { bootstrap_token: env.SAAS_BOOTSTRAP_TOKEN, email: "owner@synthetic.test", display_name: "Synthetic Owner", password: PASSWORD });
  const secret = await signIn(owner, "owner@synthetic.test");
  const o = send(owner);
  const plans = await o("GET", "/api/v1/plans");
  const tpl = Object.fromEntries(plans.map((p) => [p.code, p.template_features]));
  const GB = 1024 ** 3;
  const basic = await o("POST", "/api/v1/plans/BASIC/versions", { price: "49", pricing_mode: "per_employee", billing_months: 1, employee_limit: 25, storage_bytes: 5 * GB, trial_days: 14, features: tpl.BASIC });
  const std = await o("POST", "/api/v1/plans/STANDARD/versions", { price: "99.50", pricing_mode: "per_employee", billing_months: 12, employee_limit: 150, storage_bytes: 25 * GB, trial_days: 0, features: tpl.STANDARD });
  const prem = await o("POST", "/api/v1/plans/PREMIUM/versions", { price: "25000", pricing_mode: "per_company", billing_months: 3, employee_limit: 500, storage_bytes: 100 * GB, trial_days: 30, features: tpl.PREMIUM });
  await o("PATCH", "/api/v1/features/ai", { addon_price: "1500" });
  const mk = async (code, legal, display, contact, email, ver, kind, seats) => {
    const c = await o("POST", "/api/v1/clients", { company_code: code, legal_name: legal, display_name: display, contact_name: contact, contact_email: email, industry: "Synthetic" });
    await o("POST", `/api/v1/clients/${c.id}/subscriptions`, { revision: 1, plan_version_id: ver.id, kind, licensed_employees: seats, auto_renew: kind === "paid" });
    return c;
  };
  const a = await mk("AURORA-TEX", "Aurora Synthetic Textiles Pvt Ltd", "Aurora Textiles", "Asha Example", "asha@aurora.synthetic.test", std, "paid", 120);
  await o("POST", `/api/v1/clients/${a.id}/lifecycle`, { revision: 2, action: "start_onboarding" });
  const inv = await o("POST", `/api/v1/clients/${a.id}/invitations`, { email: "admin@aurora.synthetic.test", full_name: "Ravi Example", role: "client_admin", send_email: false });
  await hrCall(env, "/api/hr/v1/invitations/redeem", { token: inv.invite_url.split("#token=")[1], email: "admin@aurora.synthetic.test", hr_user_ref: "hr-synthetic-1" });
  await o("POST", `/api/v1/clients/${a.id}/lifecycle`, { revision: 4, action: "activate" });
  await o("PUT", `/api/v1/clients/${a.id}/branding`, { revision: 5, brand_name: "Aurora HR", primary_color: "#1f6feb", accent_color: "#0b2545" });
  await owner.req("PUT", `/api/v1/clients/${a.id}/logo?revision=6`, PNG_1PX, { "Content-Type": "image/png" });
  await hrCall(env, "/api/hr/v1/usage", { client_id: a.id, active_employees: 112, storage: { documents: 18 * GB, payroll: 3 * GB }, sequence: 1, reported_at: new Date().toISOString() });
  await o("POST", `/api/v1/clients/${a.id}/addons`, { revision: 7, addon_type: "feature", feature_key: "ai", price: "1500" });
  const ad = await o("GET", `/api/v1/clients/${a.id}`);
  await o("POST", `/api/v1/subscriptions/${ad.sub.id}/payments`, { amount: "50000", method: "bank_transfer", reference: "UTR-SYNTH-001" });
  const b = await mk("BANYAN-LOG", "Banyan Synthetic Logistics LLP", "Banyan Logistics", "Meera Example", "meera@banyan.synthetic.test", basic, "trial", 12);
  await o("POST", `/api/v1/clients/${b.id}/lifecycle`, { revision: 2, action: "start_onboarding" });
  await o("POST", `/api/v1/clients/${b.id}/invitations`, { email: "it@banyan.synthetic.test", full_name: "Kiran Example", role: "client_admin" });
  await mk("CEDAR-FOODS", "Cedar Synthetic Foods Ltd", "Cedar Foods", "Dev Example", "dev@cedar.synthetic.test", prem, "paid", 300);
  await o("POST", "/api/v1/clients", { company_code: "DELTA_01", legal_name: "Delta Synthetic Works", contact_name: "Nia Example", contact_email: "nia@delta.synthetic.test" });
  await o("POST", "/api/v1/admins", { email: "csm@synthetic.test", display_name: "Synthetic CSM", role: "csm" });
  await o("POST", "/api/v1/tickets", { client_id: a.id, subject: "Payslip PDF shows old logo", details: "Synthetic ticket", priority: "normal", status: "open" });
  await o("POST", "/api/v1/tickets", { client_id: b.id, subject: "Attendance sync delayed", priority: "urgent", status: "in_progress" });
  const doc = (c, category, filename, text) => owner.req("PUT", `/api/v1/documents/upload?${new URLSearchParams({ client_id: c.id, category, filename })}`, new TextEncoder().encode("%PDF-1.4\n" + text), { "Content-Type": "application/pdf" });
  await doc(a, "agreement", "Aurora master agreement.pdf", "Synthetic agreement");
  await doc(a, "tax", "Aurora GST certificate.pdf", "Synthetic tax document");
  await doc(b, "other", "Banyan onboarding checklist.pdf", "Synthetic checklist");
  return secret;
}

const secret = await seed();
env.CONTROL_ORIGIN_OVERRIDE = LOCAL; // browser requests come from localhost
createServer(async (req, res) => {
  try {
    const chunks = []; for await (const c of req) chunks.push(c);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    headers.set("CF-Connecting-IP", "127.0.0.1");
    const url = "https://saas.oneclicksolution.online" + req.url;
    const request = new Request(url, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks) });
    const out = await worker.fetch(request, env, { waitUntil: (p) => p.catch?.(() => {}) });
    const h = {};
    out.headers.forEach((v, k) => { if (k !== "set-cookie") h[k] = v; });
    const cookies = out.headers.getSetCookie?.() ?? [];
    if (cookies.length) h["set-cookie"] = cookies;
    if (out.status === 301 || out.status === 302) h.location = (out.headers.get("location") || "/").replace("https://saas.oneclicksolution.online", LOCAL);
    res.writeHead(out.status, h);
    res.end(Buffer.from(await out.arrayBuffer()));
  } catch (e) { res.writeHead(500); res.end(String(e)); }
}).listen(PORT, "127.0.0.1", () => {
  console.log(`Control Center (local, synthetic data): ${LOCAL}/control/`);
  console.log(`Sign in: owner@synthetic.test / ${PASSWORD}`);
  console.log(`TOTP secret (synthetic): ${secret}`);
  setInterval(async () => { process.stdout.write(`\rCurrent TOTP: ${await totpAt(secret, Math.floor(Date.now() / 30000))}  `); }, 5000);
});
