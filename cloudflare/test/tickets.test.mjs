// Support tickets on D1 (migrated from the legacy Supabase module). Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import { bootstrapSuperAdmin, makeEnv, staff } from "./helpers.mjs";

const data = (r) => { if (!r.body.ok) throw new Error(`${r.status} ${JSON.stringify(r.body.error)}`); return r.body.data; };
const client = async (owner, code, name) => data(await owner.post("/api/v1/clients", { company_code: code, legal_name: name, contact_name: "Tara Example", contact_email: `tara@${code.toLowerCase()}.synthetic.test` }));

test("tickets: create, list, search, edit and status workflow with legacy field rules", async () => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const a = await client(owner, "TKT-ONE", "Ticket One Synthetic Pvt Ltd");
  const b = await client(owner, "TKT-TWO", "Ticket Two Synthetic LLP");

  // Defaults match the legacy table: priority normal, status open, details "".
  const t1 = data(await owner.post("/api/v1/tickets", { client_id: a.id, subject: "  Payslip PDF shows old logo  ", sneaky: "x" }));
  assert.equal(t1.subject, "Payslip PDF shows old logo");
  assert.equal(t1.priority, "normal");
  assert.equal(t1.status, "open");
  assert.equal(t1.details, "");
  assert.equal(t1.company_code, "TKT-ONE");
  assert.equal(t1.sneaky, undefined);
  const t2 = data(await owner.post("/api/v1/tickets", { client_id: b.id, subject: "Attendance sync delayed", details: "Since Monday", priority: "urgent", status: "in_progress" }));

  // Validation mirrors the legacy CHECK constraints.
  for (const bad of [{ subject: "" }, { subject: "x".repeat(201) }, { priority: "critical" }, { status: "done" }, { client_id: "00000000-0000-4000-8000-000000000000" }]) {
    const r = await owner.post("/api/v1/tickets", { client_id: a.id, subject: "ok", ...bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }

  // List newest first, open count, search by subject / company code / status.
  const all = data(await owner.get("/api/v1/tickets"));
  assert.deepEqual(all.items.map((t) => t.id), [t2.id, t1.id]);
  assert.equal(all.open_count, 2);
  assert.deepEqual(data(await owner.get("/api/v1/tickets?q=payslip")).items.map((t) => t.id), [t1.id]);
  assert.deepEqual(data(await owner.get("/api/v1/tickets?q=TKT-TWO")).items.map((t) => t.id), [t2.id]);
  assert.deepEqual(data(await owner.get("/api/v1/tickets?q=in_progress")).items.map((t) => t.id), [t2.id]);
  assert.deepEqual(data(await owner.get("/api/v1/tickets?q=50%25")).items, [], "LIKE wildcards are escaped");

  // Edit: status workflow, field changes, audit, optimistic concurrency.
  const e1 = data(await owner.patch(`/api/v1/tickets/${t1.id}`, { status: "resolved", priority: "high", updated_at: t1.updated_at }));
  assert.equal(e1.status, "resolved");
  assert.equal(e1.priority, "high");
  assert.equal(e1.created_at, t1.created_at);
  const stale = await owner.patch(`/api/v1/tickets/${t1.id}`, { status: "closed", updated_at: t1.updated_at });
  assert.equal(stale.status, 409);
  assert.equal(data(await owner.patch(`/api/v1/tickets/${t1.id}`, { client_id: b.id, details: "Moved" })).company_code, "TKT-TWO");
  assert.equal(data(await owner.get("/api/v1/tickets")).open_count, 1);
  assert.equal((await owner.get("/api/v1/tickets/00000000-0000-4000-8000-000000000000")).status, 404);

  const audit = data(await owner.get("/api/v1/audit?action=ticket."));
  assert.ok(audit.items.some((x) => x.action === "ticket.create") && audit.items.some((x) => x.action === "ticket.update"));

  // No delete, in the API or the database.
  assert.equal((await owner.req("DELETE", `/api/v1/tickets/${t1.id}`)).status, 404);
  await assert.rejects(env.DB.prepare("DELETE FROM saas_tickets WHERE id=?").bind(t1.id).run(), /SAAS_TICKET_NO_DELETE/);
  await assert.rejects(env.DB.prepare("UPDATE saas_tickets SET created_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(t1.id).run(), /SAAS_TICKET_IMMUTABLE/);
});

test("tickets: roles keep the same access as the legacy Support module; archived clients get no new tickets", async () => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const a = await client(owner, "TKT-ROLE", "Ticket Roles Synthetic Ltd");
  const csm = await staff(env, owner, "csm", "csm@tickets.synthetic.test");
  const billing = await staff(env, owner, "billing", "billing@tickets.synthetic.test");
  const viewer = await staff(env, owner, "viewer", "viewer@tickets.synthetic.test");
  const t = data(await csm.post("/api/v1/tickets", { client_id: a.id, subject: "CSM can create" }));
  assert.equal(data(await csm.patch(`/api/v1/tickets/${t.id}`, { status: "closed" })).status, "closed");
  for (const ro of [billing, viewer]) {
    assert.equal((await ro.get("/api/v1/tickets")).status, 200);
    assert.equal((await ro.post("/api/v1/tickets", { client_id: a.id, subject: "nope" })).status, 403);
    assert.equal((await ro.patch(`/api/v1/tickets/${t.id}`, { status: "open" })).status, 403);
  }
  assert.equal(data(await owner.post(`/api/v1/clients/${a.id}/lifecycle`, { revision: 1, action: "archive", reason: "Synthetic archive" })).lifecycle, "archived");
  assert.equal((await owner.post("/api/v1/tickets", { client_id: a.id, subject: "late" })).status, 409);
  assert.equal(data(await owner.get("/api/v1/tickets")).items.length, 1, "existing tickets stay visible");
});

test("tickets: legacy import keeps ids and dates, skips orphans, and is idempotent", async () => {
  const { buildTicketImport, dryRun } = await import("../../scripts/import-legacy-tickets.mjs");
  const co = { id: crypto.randomUUID(), code: "LEG-TKT", name: "Legacy Ticket Synthetic Ltd", contact_person: "Ira Example", admin_account_email: "ira@legtkt.synthetic.test", status: "active", created_at: "2026-01-01T00:00:00Z" };
  const t = (o) => ({ id: crypto.randomUUID(), company_id: co.id, subject: "Synthetic", details: "", priority: "normal", status: "open", created_at: "2026-02-01T09:30:00+05:30", ...o });
  const src = { saas_companies: [co], saas_tickets: [t({ subject: "O'Brien's payslip" }), t({ status: "resolved", priority: "urgent" }), t({ company_id: crypto.randomUUID() })] };
  const { sql, report } = buildTicketImport(src);
  assert.equal(report.imported.length, 2);
  assert.equal(report.skipped.length, 1);
  const check = await dryRun(src, sql + sql); // applying twice must not duplicate
  assert.deepEqual(check, { ok: true, tickets_inserted: 2 });
  assert.ok(sql.includes("'O''Brien''s payslip'") && sql.includes("'2026-02-01T04:00:00.000Z'"));
});
