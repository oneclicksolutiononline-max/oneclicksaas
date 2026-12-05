// Support tickets on D1 (migrated from the legacy Supabase module). Same fields, rules and workflow:
// list and search, create, edit (including status). No delete. Every change is audited.
import { auditStmt } from "./auth.mjs";
import * as v from "./http.mjs";
import { fail } from "./http.mjs";

export const PRIORITIES = ["normal", "low", "high", "urgent"];
export const STATUSES = ["open", "in_progress", "resolved", "closed"];
const nowIso = () => new Date().toISOString();
const SELECT = `SELECT t.id,t.client_id,t.subject,t.details,t.priority,t.status,t.created_at,t.updated_at,c.display_name,c.company_code,c.lifecycle
  FROM saas_tickets t JOIN saas_clients c ON c.id=t.client_id`;

function fields(body, partial) {
  const out = {};
  if (!partial || "client_id" in body) out.client_id = v.id(body.client_id, "client_id");
  if (!partial || "subject" in body) {
    const s = typeof body.subject === "string" ? body.subject.trim() : body.subject;
    out.subject = v.text(s, "subject", { min: 1, max: 200 });
  }
  if (!partial || "details" in body) out.details = body.details == null || body.details === "" ? "" : v.multiline(body.details, "details", 5000);
  if (!partial || "priority" in body) out.priority = body.priority == null || body.priority === "" ? "normal" : v.oneOf(body.priority, "priority", PRIORITIES);
  if (!partial || "status" in body) out.status = body.status == null || body.status === "" ? "open" : v.oneOf(body.status, "status", STATUSES);
  return out;
}

export function createTickets({ db, admin, ipHash }) {
  const audit = (action, o) => auditStmt(db, { actorType: "admin", actorId: admin.id, action, ipHash, targetType: "ticket", ...o });
  const one = async (id) => (await db.prepare(SELECT + " WHERE t.id=?").bind(id).first()) ?? fail(404, "NOT_FOUND", "Ticket not found.");
  const client = async (id) => {
    const c = await db.prepare("SELECT id,lifecycle FROM saas_clients WHERE id=?").bind(id).first();
    if (!c) v.badInput("client_id", "Choose an existing client.");
    return c;
  };

  return {
    async list(query) {
      const status = query.get("status"), clientId = query.get("client_id");
      if (status && !STATUSES.includes(status)) v.badInput("status");
      const q = (query.get("q") || "").trim().slice(0, 80);
      const like = q ? "%" + q.replace(/[\\%_]/g, (m) => "\\" + m) + "%" : null;
      const rows = await db.prepare(`${SELECT}
        WHERE (? IS NULL OR t.status=?) AND (? IS NULL OR t.client_id=?)
          AND (? IS NULL OR t.subject LIKE ? ESCAPE '\\' OR c.display_name LIKE ? ESCAPE '\\' OR c.company_code LIKE ? ESCAPE '\\' OR t.priority LIKE ? ESCAPE '\\' OR t.status LIKE ? ESCAPE '\\')
        ORDER BY t.created_at DESC, t.id DESC LIMIT 1000`)
        .bind(status || null, status || null, clientId ? v.id(clientId, "client_id") : null, clientId || null, like, like, like, like, like, like).all();
      const open = await db.prepare("SELECT count(*) AS n FROM saas_tickets WHERE status IN ('open','in_progress')").first();
      return { items: rows.results ?? [], open_count: open.n };
    },
    get: (id) => one(v.id(id, "id")),

    async create(body) {
      const f = fields(body, false);
      const c = await client(f.client_id);
      if (c.lifecycle === "archived") fail(409, "CLIENT_ARCHIVED", "Archived clients cannot receive new tickets.");
      const id = crypto.randomUUID(), at = nowIso();
      await db.batch([
        db.prepare("INSERT INTO saas_tickets(id,client_id,subject,details,priority,status,created_at,updated_at,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?)")
          .bind(id, f.client_id, f.subject, f.details, f.priority, f.status, at, at, admin.id, admin.id),
        audit("ticket.create", { targetId: id, clientId: f.client_id, details: { subject: f.subject, priority: f.priority, status: f.status } }),
      ]);
      return one(id);
    },

    async update(id, body) {
      const cur = await one(v.id(id, "id"));
      const f = fields(body, true);
      if (f.client_id && f.client_id !== cur.client_id) await client(f.client_id);
      const changed = Object.fromEntries(Object.entries(f).filter(([k, val]) => cur[k] !== val));
      if (!Object.keys(changed).length) return cur;
      // Optimistic concurrency: reject if someone else saved since this form was opened.
      if (body.updated_at != null && body.updated_at !== cur.updated_at) fail(409, "STALE", "This ticket was changed by someone else. Reload and try again.");
      const cols = Object.keys(changed);
      await db.batch([
        db.prepare(`UPDATE saas_tickets SET ${cols.map((k) => k + "=?").join(",")},updated_at=?,updated_by=? WHERE id=? AND updated_at=?`)
          .bind(...cols.map((k) => changed[k]), nowIso(), admin.id, cur.id, cur.updated_at),
        db.prepare("INSERT INTO saas_guard(ok) SELECT changes()=1"),
        audit("ticket.update", { targetId: cur.id, clientId: changed.client_id ?? cur.client_id, details: Object.fromEntries(cols.map((k) => [k, k === "details" ? "(edited)" : { from: cur[k], to: changed[k] }])) }),
      ]);
      return one(cur.id);
    },
  };
}
