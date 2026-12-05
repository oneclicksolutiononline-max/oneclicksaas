// Online payments: gateway-neutral payment requests, hosted checkout and verified, idempotent webhooks.
// No live gateway is selected (owner decision 2026-12-05). The only built-in adapter is a local TEST gateway
// that cannot run in production (it requires CONTROL_ORIGIN_OVERRIDE, which is never set there).
// Card or bank details never reach ONE CLICK: customers pay on the gateway's hosted page.
// Manual payments (service.recordPayment) are unchanged.
import { auditStmt } from "./auth.mjs";
import { hmacHex, timingSafeEqual } from "./crypto.mjs";
import * as v from "./http.mjs";
import { fail, readBody } from "./http.mjs";

const DAY = 86400000;
const nowIso = () => new Date().toISOString();
const enc = new TextEncoder();

// ---------------------------------------------------------------- gateway adapters
// Interface a real adapter must implement (one file per gateway, added only after owner approval):
//   name, createOrder(env, req) -> { orderId, checkoutUrl }, cancelOrder?(env, orderId),
//   verifyWebhook(env, request, rawBodyText) -> { eventId, type, orderId, paymentId, amountMinor, currency, outcome: 'paid'|'failed'|'ignored', occurredAt }
//   verifyWebhook MUST check the gateway signature over the raw body and throw ApiError 401 on mismatch.
const testGateway = {
  name: "test",
  usable: (env) => !!env.CONTROL_ORIGIN_OVERRIDE && typeof env.PAYMENT_TEST_SECRET === "string" && env.PAYMENT_TEST_SECRET.length >= 16,
  async createOrder(env, req) {
    const orderId = "test_order_" + req.id.replaceAll("-", "").slice(0, 20);
    return { orderId, checkoutUrl: `${env.CONTROL_ORIGIN_OVERRIDE}/api/payments/v1/test-checkout/${req.id}` };
  },
  async verifyWebhook(env, request, raw) {
    const sig = request.headers.get("X-Test-Signature") || "";
    if (!/^[0-9a-f]{64}$/.test(sig) || !timingSafeEqual(await hmacHex(enc.encode(env.PAYMENT_TEST_SECRET), raw), sig)) fail(401, "SIGNATURE_INVALID", "Signature mismatch.");
    let e; try { e = JSON.parse(raw); } catch { fail(400, "INVALID_JSON", "Malformed JSON."); }
    return { eventId: String(e.event_id || ""), type: String(e.type || ""), orderId: String(e.order_id || ""), paymentId: String(e.payment_id || ""), amountMinor: e.amount_minor, currency: e.currency, outcome: e.type === "payment.captured" ? "paid" : e.type === "payment.failed" ? "failed" : "ignored", occurredAt: e.occurred_at };
  },
  async sign(env, body) { return hmacHex(enc.encode(env.PAYMENT_TEST_SECRET), body); },
};
const GATEWAYS = { test: testGateway };

/** The configured, usable gateway or null (online payments then stay unavailable; manual payments still work). */
export function activeGateway(env) {
  const g = GATEWAYS[env.PAYMENT_GATEWAY];
  return g && g.usable(env) ? g : null;
}

// ---------------------------------------------------------------- staff operations
export function createPayments({ db, env, admin, ipHash }) {
  const actor = admin?.id || "system";
  const audit = (action, o = {}) => auditStmt(db, { actorType: admin ? "admin" : "system", actorId: actor, action, ipHash, ...o });

  return {
    status() {
      const g = activeGateway(env);
      return { gateway: g?.name ?? null, configured: !!g, live: false, test_mode: g?.name === "test", requested: env.PAYMENT_GATEWAY || null };
    },

    async createRequest(subscriptionId, body) {
      const g = activeGateway(env);
      if (!g) fail(503, "GATEWAY_NOT_CONFIGURED", "Online payments are not enabled yet. Record the payment manually.");
      const sub = await db.prepare("SELECT s.*,c.display_name,c.company_code,c.lifecycle FROM saas_subscriptions s JOIN saas_clients c ON c.id=s.client_id WHERE s.id=?").bind(v.id(subscriptionId)).first();
      if (!sub) fail(404, "NOT_FOUND", "Subscription not found.");
      if (sub.lifecycle === "archived") fail(409, "CLIENT_ARCHIVED", "Archived clients cannot be billed online.");
      const paid = (await db.prepare("SELECT COALESCE(sum(amount_minor),0) AS p FROM saas_payments WHERE subscription_id=?").bind(sub.id).first()).p;
      const balance = sub.total_amount_minor - paid;
      if (balance <= 0) fail(409, "NOTHING_DUE", "This term is fully paid.");
      const amount = body.amount == null || body.amount === "" ? balance : v.money(body.amount, "amount");
      if (amount <= 0) v.badInput("amount", "Amount must be greater than zero.");
      if (amount > balance) fail(409, "OVERPAYMENT", "The amount exceeds the outstanding balance for this term.");
      const days = body.expires_days == null ? 7 : v.int(body.expires_days, "expires_days", { min: 1, max: 30 });
      const note = v.text(body.note, "note", { max: 300, optional: true });
      const id = crypto.randomUUID(), expires = new Date(Date.now() + days * DAY).toISOString();
      await db.batch([
        db.prepare("INSERT INTO saas_payment_requests(id,client_id,subscription_id,amount_minor,gateway,status,note,expires_at,created_by) VALUES(?,?,?,?,?,'created',?,?,?)").bind(id, sub.client_id, sub.id, amount, g.name, note, expires, actor),
        audit("payment_request.create", { targetType: "payment_request", targetId: id, clientId: sub.client_id, details: { subscription_id: sub.id, amount_minor: amount, gateway: g.name, expires_at: expires } }),
      ]);
      let order;
      try {
        order = await g.createOrder(env, { id, amountMinor: amount, currency: "INR", expiresAt: expires, description: `${sub.display_name} (${sub.company_code})` });
        if (!order?.orderId || !/^https?:\/\//.test(order.checkoutUrl || "")) throw Error("bad gateway response");
      } catch (e) {
        await db.prepare("UPDATE saas_payment_requests SET status='failed',last_error=?,updated_at=? WHERE id=? AND status='created'").bind("The payment gateway did not create a checkout. Try again or record the payment manually.", nowIso(), id).run();
        fail(502, "GATEWAY_ERROR", "The payment gateway did not create a checkout. Try again or record the payment manually.");
      }
      await db.prepare("UPDATE saas_payment_requests SET status='pending',gateway_order_id=?,checkout_url=?,updated_at=? WHERE id=? AND status='created'").bind(order.orderId, order.checkoutUrl, nowIso(), id).run();
      return { id, status: "pending", amount_minor: amount, checkout_url: order.checkoutUrl, expires_at: expires, gateway: g.name };
    },

    async cancelRequest(requestId) {
      const r = await db.prepare("SELECT * FROM saas_payment_requests WHERE id=?").bind(v.id(requestId)).first();
      if (!r) fail(404, "NOT_FOUND", "Payment request not found.");
      if (!["created", "pending"].includes(r.status)) fail(409, "INVALID_STATE", "Only open payment requests can be cancelled.");
      await db.batch([
        db.prepare("UPDATE saas_payment_requests SET status='cancelled',updated_at=? WHERE id=? AND status IN('created','pending')").bind(nowIso(), r.id),
        db.prepare("INSERT INTO saas_guard(ok) SELECT changes()=1"),
        audit("payment_request.cancel", { targetType: "payment_request", targetId: r.id, clientId: r.client_id, details: { amount_minor: r.amount_minor } }),
      ]);
      try { await GATEWAYS[r.gateway]?.cancelOrder?.(env, r.gateway_order_id); } catch { /* the link is closed on our side regardless */ }
      return { id: r.id, status: "cancelled" };
    },

    /** Unified payment history: manual and online payments across clients. */
    async history(query) {
      const channel = query.get("channel");
      if (channel && !["manual", "gateway"].includes(channel)) v.badInput("channel");
      const q = (query.get("q") || "").trim().slice(0, 80);
      const like = q ? "%" + q.replace(/[\\%_]/g, (m) => "\\" + m) + "%" : null;
      const [payments, requests] = await db.batch([
        db.prepare(`SELECT p.id,p.amount_minor,p.method,p.channel,p.gateway,p.gateway_payment_id,p.reference,p.received_at,p.recorded_by,s.id AS subscription_id,c.id AS client_id,c.display_name,c.company_code
          FROM saas_payments p JOIN saas_subscriptions s ON s.id=p.subscription_id JOIN saas_clients c ON c.id=s.client_id
          WHERE (? IS NULL OR p.channel=?) AND (? IS NULL OR c.display_name LIKE ? ESCAPE '\\' OR c.company_code LIKE ? ESCAPE '\\' OR p.reference LIKE ? ESCAPE '\\')
          ORDER BY p.received_at DESC LIMIT 300`).bind(channel || null, channel || null, like, like, like, like),
        db.prepare(`SELECT r.id,r.amount_minor,r.status,r.gateway,r.expires_at,r.created_at,r.paid_at,r.last_error,c.id AS client_id,c.display_name,c.company_code
          FROM saas_payment_requests r JOIN saas_clients c ON c.id=r.client_id WHERE r.status IN('created','pending','review','failed') ORDER BY r.created_at DESC LIMIT 100`),
      ]);
      return { payments: payments.results ?? [], open_requests: requests.results ?? [], gateway: this.status() };
    },
  };
}

// ---------------------------------------------------------------- webhook (public, signature-verified)
export async function handlePaymentWebhook(request, env, gatewayName, rawOverride = null) {
  const db = env.DB;
  const g = activeGateway(env);
  if (!g || g.name !== gatewayName) fail(503, "GATEWAY_NOT_CONFIGURED", "This payment gateway is not enabled.");
  const raw = rawOverride ?? new TextDecoder().decode(await readBody(request, 65536));
  const e = await g.verifyWebhook(env, request, raw);
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(e.eventId)) fail(400, "INVALID_INPUT", "Event id missing.");
  const seen = await db.prepare("SELECT outcome FROM saas_payment_events WHERE gateway=? AND event_id=?").bind(g.name, e.eventId).first();
  if (seen) return { received: true, duplicate_event: true, outcome: seen.outcome };
  const event = (requestId, outcome, details = {}) => db.prepare("INSERT INTO saas_payment_events(gateway,event_id,payment_request_id,type,outcome,details_json) VALUES(?,?,?,?,?,?)")
    .bind(g.name, e.eventId, requestId, e.type.slice(0, 64), outcome, JSON.stringify(details).slice(0, 2000));
  const sys = (action, o) => auditStmt(db, { actorType: "system", actorId: "gateway:" + g.name, action, ...o });
  const once = async (stmts, outcome) => {
    try { await db.batch(stmts); return { received: true, outcome }; }
    catch (err) {
      // Concurrent delivery of the same event or payment: the unique keys made the second one a no-op.
      if (/UNIQUE constraint failed: (saas_payment_events|saas_payments)/.test(String(err?.message))) return { received: true, duplicate_event: true, outcome: "duplicate" };
      throw err;
    }
  };

  const r = e.orderId ? await db.prepare("SELECT r.*,s.total_amount_minor FROM saas_payment_requests r JOIN saas_subscriptions s ON s.id=r.subscription_id WHERE r.gateway=? AND r.gateway_order_id=?").bind(g.name, e.orderId).first() : null;
  if (!r || e.outcome === "ignored") return once([event(r?.id ?? null, "ignored", { order_id: e.orderId.slice(0, 64) })], "ignored");
  if (e.outcome === "failed") {
    return once([event(r.id, "failed"), sys("payment.online_failed", { targetType: "payment_request", targetId: r.id, clientId: r.client_id, outcome: "failure", details: { order_id: e.orderId } })], "failed");
  }
  // outcome === 'paid'
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(e.paymentId)) fail(400, "INVALID_INPUT", "Payment id missing.");
  const dupe = await db.prepare("SELECT id FROM saas_payments WHERE gateway=? AND gateway_payment_id=?").bind(g.name, e.paymentId).first();
  if (dupe) return once([event(r.id, "duplicate_payment", { payment_id: e.paymentId })], "duplicate_payment");
  const paid = (await db.prepare("SELECT COALESCE(sum(amount_minor),0) AS p FROM saas_payments WHERE subscription_id=?").bind(r.subscription_id).first()).p;
  const problem = e.currency !== "INR" || e.amountMinor !== r.amount_minor ? "amount_mismatch"
    : r.status === "paid" ? "second_charge"
    : paid + r.amount_minor > r.total_amount_minor ? "overpayment" : null;
  if (problem) {
    // Money may have been taken but is not booked automatically: staff review and refund or reconcile.
    const stmts = [event(r.id, "review", { problem, payment_id: e.paymentId, amount_minor: e.amountMinor, currency: e.currency }),
      sys("payment.online_review", { targetType: "payment_request", targetId: r.id, clientId: r.client_id, outcome: "failure", details: { problem, payment_id: e.paymentId, amount_minor: e.amountMinor } })];
    if (r.status !== "paid" && r.status !== "review") stmts.push(db.prepare("UPDATE saas_payment_requests SET status='review',last_error=?,updated_at=? WHERE id=?").bind(REVIEW_TEXT[problem], nowIso(), r.id));
    return once(stmts, "review");
  }
  const receivedAt = !Number.isNaN(Date.parse(e.occurredAt)) && Date.parse(e.occurredAt) <= Date.now() + 60000 ? new Date(e.occurredAt).toISOString() : nowIso();
  return once([
    event(r.id, "recorded", { payment_id: e.paymentId }),
    db.prepare("INSERT INTO saas_payments(id,subscription_id,amount_minor,method,reference,received_at,recorded_by,channel,payment_request_id,gateway,gateway_payment_id) VALUES(?,?,?,'online',?,?,?,'gateway',?,?,?)")
      .bind(crypto.randomUUID(), r.subscription_id, r.amount_minor, (g.name + ":" + e.paymentId).slice(0, 120), receivedAt, "gateway:" + g.name, r.id, g.name, e.paymentId),
    db.prepare("UPDATE saas_payment_requests SET status='paid',paid_at=?,last_error='',updated_at=? WHERE id=?").bind(receivedAt, nowIso(), r.id),
    sys("payment.online_received", { targetType: "subscription", targetId: r.subscription_id, clientId: r.client_id, details: { amount_minor: r.amount_minor, gateway: g.name, payment_id: e.paymentId, request_id: r.id } }),
  ], "recorded");
}
const REVIEW_TEXT = {
  amount_mismatch: "The gateway reported a different amount or currency. Check the gateway dashboard before reconciling.",
  second_charge: "A second payment arrived for an already-paid request. Refund it from the gateway dashboard.",
  overpayment: "This payment exceeds the remaining balance (another payment was recorded meanwhile). Refund or reconcile it.",
};

/** Cron: close requests whose checkout window has passed. */
export async function expirePaymentRequests(env, now = Date.now()) {
  await env.DB.prepare("UPDATE saas_payment_requests SET status='expired',updated_at=? WHERE status IN('created','pending') AND expires_at<=?").bind(new Date(now).toISOString(), new Date(now).toISOString()).run();
}

// ---------------------------------------------------------------- local TEST checkout simulator
// Mimics a hosted checkout page so the full flow (redirect, signed webhook, recording) can be exercised locally.
const page = (title, inner) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;background:#f6f4ef;margin:0;display:grid;place-items:center;min-height:100vh}main{background:#fff;border:1px solid #e7e2d6;border-radius:14px;padding:28px;max-width:420px;width:calc(100% - 32px)}.t{background:#fde68a;color:#78350f;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700}button{font:inherit;padding:12px 18px;border-radius:10px;border:0;margin:8px 8px 0 0;cursor:pointer}.p{background:#826324;color:#fff}.f{background:#eee}</style></head><body><main>${inner}</main></body></html>`,
  { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" } });
const fmt = (m) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(m / 100);

export async function handleTestCheckout(request, env, requestId) {
  if (activeGateway(env)?.name !== "test") return new Response("Not found", { status: 404 });
  const r = await env.DB.prepare("SELECT r.*,c.display_name,c.id AS cid FROM saas_payment_requests r JOIN saas_clients c ON c.id=r.client_id WHERE r.id=? AND r.gateway='test'").bind(String(requestId).slice(0, 64)).first();
  if (!r) return page("Not found", "<h1>Checkout not found</h1>");
  if (request.method === "GET") {
    if (r.status !== "pending") return page("Closed", `<span class="t">TEST MODE</span><h1>Checkout closed</h1><p>Status: ${r.status}</p>`);
    return page("Test checkout", `<span class="t">TEST MODE · no real money</span><h1>${fmt(r.amount_minor)}</h1><p>${r.display_name.replace(/[<>&"]/g, "")}</p>
      <form method="post"><input type="hidden" name="outcome" value="paid"><button class="p">Simulate successful payment</button></form>
      <form method="post"><input type="hidden" name="outcome" value="failed"><button class="f">Simulate failed payment</button></form>`);
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const outcome = new URLSearchParams(new TextDecoder().decode(await readBody(request, 1024))).get("outcome") === "failed" ? "failed" : "paid";
  const body = JSON.stringify({ event_id: "evt_" + crypto.randomUUID().replaceAll("-", ""), type: outcome === "paid" ? "payment.captured" : "payment.failed", order_id: r.gateway_order_id, payment_id: "pay_" + crypto.randomUUID().replaceAll("-", "").slice(0, 18), amount_minor: r.amount_minor, currency: "INR", occurred_at: nowIso() });
  const signed = new Request(request.url, { method: "POST", headers: { "X-Test-Signature": await testGateway.sign(env, body) } });
  await handlePaymentWebhook(signed, env, "test", body);
  return new Response(null, { status: 303, headers: { Location: `${env.CONTROL_ORIGIN_OVERRIDE}/control/#/clients/${r.cid}?tab=subscription`, "Cache-Control": "no-store" } });
}
