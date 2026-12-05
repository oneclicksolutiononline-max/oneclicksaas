// Local-only stand-ins for external services, used by scripts/local-control-server.mjs for browser tests.
// They never contact Resend or Supabase, and they hold SYNTHETIC data only.
import { svixSignature } from "../cloudflare/control/mailer.mjs";

/** Fake Resend: accepts every email, then posts a signed "delivered" webhook back to the Worker. */
export function fakeResend(deliver) {
  const s = {
    sent: [],
    async fetch(r) {
      const body = JSON.parse(await r.text());
      const id = "em_" + crypto.randomUUID();
      s.sent.push({ id, to: body.to, subject: body.subject, html: body.html, text: body.text });
      // A bounce for addresses containing "bounce" so the failure path can be seen in the UI.
      const type = [].concat(body.to).some((t) => String(t).includes("bounce")) ? "email.bounced" : "email.delivered";
      setTimeout(() => deliver({ type, created_at: new Date().toISOString(), data: { email_id: id, to: [].concat(body.to), ...(type === "email.bounced" ? { bounce: { message: "Mailbox does not exist (synthetic)." } } : {}) } }).catch(() => {}), 1500);
      return new Response(JSON.stringify({ id }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  };
  return s;
}
export async function signedResendWebhook(secret, payload) {
  const body = JSON.stringify(payload), id = "msg_" + crypto.randomUUID(), ts = String(Math.floor(Date.now() / 1000));
  return { body, headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": "v1," + (await svixSignature(secret, id, ts, body)), "Content-Type": "application/json" } };
}

/** Fake legacy Supabase (auth with TOTP step-up, PostgREST tables, RPCs and storage). */
export function fakeLegacySupabase(password) {
  const jwt = (claims) => "h." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".s";
  const id = () => crypto.randomUUID();
  const now = Date.now(), iso = (d) => new Date(now + d * 86400000).toISOString();
  const issuer = { legal_name: "ONE CLICK SOLUTION (synthetic)", address: "1 Example Road, Pune, Maharashtra", gstin: "27AAAAA0000A1Z5", contact_email: "billing@synthetic.test" };
  const co = [
    { id: id(), code: "LEGACY-ONE", name: "Legacy One Synthetic Pvt Ltd", contact_person: "Lata Example", admin_account_email: "lata@legacy1.synthetic.test", status: "active" },
    { id: id(), code: "LEGACY-TWO", name: "Legacy Two Synthetic LLP", contact_person: "Om Example", admin_account_email: "om@legacy2.synthetic.test", status: "trial" },
  ];
  const plan = { id: id(), name: "Legacy Standard", price_minor: 9900, currency: "INR", billing_cycle: "monthly", employee_limit: 100, trial_days: 14, active: true };
  const subs = co.map((c, i) => ({ id: id(), company_id: c.id, plan_id: plan.id, licensed_users: 40 + i * 10, state: i ? "trial" : "active", starts_at: iso(-60), ends_at: iso(300) }));
  const terms = subs.map((s) => ({ id: id(), company_id: s.company_id, subscription_id: s.id, term_state: "unpaid", licensed_users: s.licensed_users, billing_months: 12, agreed_total_minor: s.licensed_users * 9900 * 12, starts_at: iso(-30), ends_at: iso(335) }));
  const draft = (s, extra) => price({ id: id(), subscription_id: s.id, kind: "proforma", description: "ONE CLICK HR subscription (synthetic)", licensed_users: s.licensed_users, billing_months: 12, unit_minor: 9900, subtotal_minor: s.licensed_users * 9900 * 12, gst_rate: 18, tax_mode: "cgst_sgst", tax_minor: Math.round(s.licensed_users * 9900 * 12 * 0.18), total_minor: Math.round(s.licensed_users * 9900 * 12 * 1.18), currency: "INR", sac: "998314", place_of_supply: "Maharashtra", issuer, recipient: { name: co.find((c) => c.id === s.company_id).name, address: "Synthetic address", code: co.find((c) => c.id === s.company_id).code }, created_at: iso(-5), payment_status: "draft", ...extra });
  function price(d) { d.subtotal_minor = d.licensed_users * d.unit_minor * d.billing_months; d.tax_minor = d.tax_mode === "none" ? 0 : Math.round(d.subtotal_minor * d.gst_rate / 100); d.total_minor = d.subtotal_minor + d.tax_minor; return d; }
  const issued = draft(subs[0], { kind: "tax_draft", document_no: "TD-0001", payment_status: "n/a" });
  const db = {
    saas_companies: co, saas_plans: [plan], saas_subscriptions: subs, saas_subscription_terms: terms,
    saas_billing_drafts: [draft(subs[1], {}), draft(subs[0], { document_no: "PF-0001", submitted_at: iso(-3), payment_status: "pending", payment_token: "tok" }), issued],
    saas_invoices: [], saas_payments: [], saas_invoice_balances: [],
    saas_tickets: [{ id: id(), company_id: co[0].id, subject: "Payslip PDF shows old logo", details: "Synthetic ticket", priority: "normal", status: "open", created_at: iso(-2) }],
    saas_documents: [], saas_products: [{ id: id(), code: "HR", name: "ONE CLICK HR", active: true, created_at: iso(-200) }],
    saas_license_clients: [], saas_ai_settings: [{ id: id(), setting: "provider", value: "disabled" }],
    saas_infra_metrics: [{ id: id(), provider: "cloudflare", scope: "workers", metric: "requests", value_numeric: 120345, unit: "count", state: "ok", observed_at: iso(-1) }],
    saas_entitlements: [{ id: id(), company_code: "LEGACY-ONE", product_code: "HR", plan_name: "Legacy Standard", employee_limit: 100, effective_state: "active", ends_at: iso(300) }],
    saas_usage: [], saas_staff: [{ id: id(), display_name: "Legacy Admin", email: "legacy-admin@synthetic.test", role_name: "super_admin", enabled: true, onboarding_status: "active", created_at: iso(-300) }],
    saas_audit: [{ id: id(), created_at: iso(-1), actor: "legacy-admin@synthetic.test", entity: "company", entity_id: co[0].id, action: "update" }],
  };
  const inv = { id: id(), invoice_no: "INV-0001", amount_minor: issued.total_minor, currency: "INR", status: "issued", due_on: iso(15).slice(0, 10), created_at: iso(-4), issued_at: iso(-4), billing_document_id: issued.id, company_id: co[0].id };
  db.saas_invoices.push(inv);
  db.saas_payments.push({ id: id(), invoice_id: inv.id, amount_minor: 50000, currency: "INR", method: "bank_transfer", reference: "UTR-LEGACY-1", paid_at: iso(-1) });
  const balances = () => db.saas_invoices.map((i) => { const paid = db.saas_payments.filter((p) => p.invoice_id === i.id).reduce((s, p) => s + Number(p.amount_minor), 0); return { id: i.id, invoice_no: i.invoice_no, currency: i.currency, amount_minor: i.amount_minor, paid_minor: paid, balance_minor: i.amount_minor - paid, payment_state: paid >= i.amount_minor ? "paid" : paid ? "partial" : "unpaid", due_on: i.due_on }; });
  const files = new Map();
  const rpc = {
    saas_create_billing_draft: (a) => { const s = subs.find((x) => x.id === a.p_subscription); if (!s) throw 400; const d = draft(s, { kind: a.p_kind, billing_months: a.p_months, gst_rate: a.p_gst, tax_mode: a.p_tax_mode, sac: a.p_sac, place_of_supply: a.p_place, created_at: new Date().toISOString() }); db.saas_billing_drafts.unshift(d); return d.id; },
    saas_prepare_proforma_payment: (a) => { const d = db.saas_billing_drafts.find((x) => x.id === a.p_document); Object.assign(d, { submitted_at: new Date().toISOString(), document_no: "PF-" + String(db.saas_billing_drafts.length).padStart(4, "0"), payment_status: "pending", payment_term_id: a.p_term }); return d.document_no; },
    saas_confirm_proforma_received: (a) => { const d = db.saas_billing_drafts.find((x) => x.id === a.p_document); Object.assign(d, { payment_received_at: a.p_paid_at, payment_status: "paid" }); return true; },
    saas_cancel_proforma_payment: (a) => { const d = db.saas_billing_drafts.find((x) => x.id === a.p_document); if (!d || d.payment_received_at || d.payment_cancelled_at) return false; Object.assign(d, { payment_cancelled_at: new Date().toISOString(), payment_status: "cancelled" }); return true; },
    saas_generate_term_invoice: (a) => { const t = terms.find((x) => x.id === a.p_term_id); t.term_state = "invoiced"; const i = { id: id(), invoice_no: "INV-" + String(db.saas_invoices.length + 1).padStart(4, "0"), amount_minor: t.agreed_total_minor, currency: "INR", status: "draft", due_on: iso(30).slice(0, 10), created_at: new Date().toISOString(), company_id: t.company_id }; db.saas_invoices.unshift(i); return i.id; },
    saas_client_ledger: (a) => {
      const invs = db.saas_invoices.filter((i) => i.company_id === a.p_company && i.status !== "draft");
      const rows = [...invs.map((i) => ({ occurred_at: i.issued_at, kind: "invoice", reference: i.invoice_no, currency: "INR", debit_minor: i.amount_minor, credit_minor: 0 })), ...db.saas_payments.filter((p) => invs.some((i) => i.id === p.invoice_id)).map((p) => ({ occurred_at: p.paid_at, kind: "payment", reference: p.reference, currency: "INR", debit_minor: 0, credit_minor: p.amount_minor }))].sort((x, y) => x.occurred_at.localeCompare(y.occurred_at));
      let bal = 0; for (const r of rows) r.balance_minor = bal += r.debit_minor - r.credit_minor;
      const inv = rows.reduce((s, r) => s + r.debit_minor, 0), rec = rows.reduce((s, r) => s + r.credit_minor, 0);
      return { entries: rows, totals: rows.length ? [{ currency: "INR", invoiced_minor: inv, received_minor: rec, outstanding_minor: inv - rec }] : [] };
    },
  };
  const json = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { "Content-Type": "application/json" } });
  return {
    async fetch(r) {
      const u = new URL(r.url), p = u.pathname, ct = r.headers.get("Content-Type") || "";
      const body = ["POST", "PATCH"].includes(r.method) ? (ct.includes("json") ? JSON.parse((await r.text()) || "null") : new Uint8Array(await r.arrayBuffer())) : null;
      if (p === "/auth/v1/token") {
        if (u.searchParams.get("grant_type") === "password") return body?.password === password ? json({ access_token: jwt({ aal: "aal1" }), refresh_token: "r1", expires_in: 3600, user: { factors: [{ id: "f1", factor_type: "totp", status: "verified" }] } }) : json({ message: "Invalid login" }, 400);
        return json({ access_token: jwt({ aal: "aal2" }), refresh_token: "r3", expires_in: 3600 });
      }
      if (p === "/auth/v1/factors/f1/challenge") return json({ id: "c1" });
      if (p === "/auth/v1/factors/f1/verify") return json({ access_token: jwt({ aal: "aal2" }), refresh_token: "r2", expires_in: 3600 });
      if (!(r.headers.get("Authorization") || "").includes(jwt({ aal: "aal2" }))) return json({ message: "aal2 required" }, 401);
      if (p.startsWith("/rest/v1/rpc/")) { try { return json(rpc[p.slice(13)](body)); } catch { return json({ message: "Rejected by legacy rules (synthetic)." }, 400); } }
      if (p.startsWith("/storage/v1/object/authenticated/")) { const f = files.get(p.split("/saas-company-documents/")[1]); return f ? new Response(f.bytes, { headers: { "Content-Type": f.type } }) : json({}, 404); }
      if (p.startsWith("/storage/v1/object/")) { files.set(p.split("/saas-company-documents/")[1], { bytes: body, type: ct }); return json({ Key: p }); }
      const table = p.replace("/rest/v1/", "");
      const rows = table === "saas_invoice_balances" ? balances() : db[table];
      if (!rows) return json({ message: "unknown table" }, 404);
      const idEq = u.searchParams.get("id")?.replace("eq.", "");
      if (r.method === "GET") return json(idEq ? rows.filter((x) => x.id === idEq) : rows);
      if (r.method === "POST") {
        const row = { id: id(), created_at: new Date().toISOString(), ...body };
        if (table === "saas_documents") Object.assign(row, { object_path: `${body.company_id}/${row.id}.bin`, status: "pending" });
        if (table === "saas_license_clients") Object.assign(row, { enabled: true });
        if (table === "saas_payments" && !db.saas_invoices.some((i) => i.id === body.invoice_id && i.status !== "draft")) return json({ message: "Payments can only be recorded against issued invoices." }, 400);
        rows.unshift(row);
        return json([row], 201);
      }
      if (r.method === "PATCH") { const hit = rows.filter((x) => x.id === idEq); hit.forEach((x) => Object.assign(x, body)); return json(hit); }
      return json({}, 405);
    },
  };
}
