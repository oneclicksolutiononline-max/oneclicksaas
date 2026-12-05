// One-time copy of legacy Supabase support tickets (public.saas_tickets) into D1 (saas_tickets, migration 0004).
// Like scripts/import-legacy.mjs it NEVER writes to any database: it produces a reviewable SQL file plus a report,
// and dry-runs the SQL (together with the company import it depends on) against a local in-memory D1 schema.
// Applying it to production is a separate, owner-approved step, AFTER the company import (tickets reference clients
// by the same UUID the company import keeps).
//
// Usage
//   node scripts/import-legacy-tickets.mjs --from export.json [--out legacy-tickets.sql]
//   node scripts/import-legacy-tickets.mjs --fetch [--out legacy-tickets.sql]   (reads the SUPABASE_* bridge variables)
//
// export.json: { "saas_companies": [...], "saas_tickets": [...] }
import { readFileSync, writeFileSync } from "node:fs";
import { D1Shim } from "../cloudflare/test/d1-shim.mjs";
import { totpAt } from "../cloudflare/control/crypto.mjs";
import { buildImport } from "./import-legacy.mjs";

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRIORITIES = ["low", "normal", "high", "urgent"], STATUSES = ["open", "in_progress", "resolved", "closed"];
const q = (v) => (v === null || v === undefined ? "NULL" : "'" + String(v).replace(/'/g, "''") + "'");

async function fetchExport() {
  const { SUPABASE_URL: url, SUPABASE_ANON_KEY: key, SUPABASE_BRIDGE_EMAIL: email, SUPABASE_BRIDGE_PASSWORD: password, SUPABASE_BRIDGE_TOTP_SECRET: totp } = process.env;
  if (!url || !key || !email || !password || !totp) throw Error("Set SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_BRIDGE_EMAIL, SUPABASE_BRIDGE_PASSWORD and SUPABASE_BRIDGE_TOTP_SECRET.");
  const call = async (path, { method = "GET", body, token } = {}) => {
    const r = await fetch(url + path, { method, headers: { apikey: key, "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) throw Error(`${method} ${path.split("?")[0]} -> HTTP ${r.status}`);
    return r.json();
  };
  const s = await call("/auth/v1/token?grant_type=password", { method: "POST", body: { email, password } });
  const factor = s.user?.factors?.find((f) => f.factor_type === "totp" && f.status === "verified");
  if (!factor) throw Error("Bridge account has no verified TOTP factor.");
  const ch = await call(`/auth/v1/factors/${factor.id}/challenge`, { method: "POST", body: {}, token: s.access_token });
  const v = await call(`/auth/v1/factors/${factor.id}/verify`, { method: "POST", body: { challenge_id: ch.id, code: await totpAt(totp, Math.floor(Date.now() / 30000)) }, token: s.access_token });
  const get = (t) => call(`/rest/v1/${t}?select=*&order=created_at.asc&limit=100000`, { token: v.access_token });
  return { saas_companies: await get("saas_companies"), saas_tickets: await get("saas_tickets") };
}

/** Builds idempotent SQL. A ticket is inserted only if its client exists in D1 (guarded in SQL, too). */
export function buildTicketImport(src) {
  // Only companies the company import actually brings over (same UUID) can own tickets.
  const companies = new Set(buildImport({ saas_companies: src.saas_companies ?? [] }, {}, { withAdmins: false }).report.companies.imported.map((c) => c.id));
  const sql = ["-- Legacy support tickets -> D1 saas_tickets. Run AFTER the company import. Idempotent (INSERT OR IGNORE)."];
  const report = { imported: [], skipped: [], adjusted: [] };
  for (const t of src.saas_tickets ?? []) {
    const why = !UUID.test(t.id ?? "") ? "invalid id" : !UUID.test(t.company_id ?? "") ? "invalid company_id" : !companies.has(t.company_id) ? "company not imported (missing from export or skipped by the company import)" : null;
    const subject = typeof t.subject === "string" ? t.subject.trim().slice(0, 200) : "";
    if (why || !subject) { report.skipped.push({ id: t.id, reason: why ?? "empty subject" }); continue; }
    let details = typeof t.details === "string" ? t.details : "";
    if (details.length > 5000) { details = details.slice(0, 5000); report.adjusted.push({ id: t.id, change: "details truncated to 5000 characters" }); }
    const priority = PRIORITIES.includes(t.priority) ? t.priority : "normal";
    const status = STATUSES.includes(t.status) ? t.status : "open";
    if (priority !== t.priority || status !== t.status) report.adjusted.push({ id: t.id, change: `priority/status normalised to ${priority}/${status}` });
    const created = !Number.isNaN(Date.parse(t.created_at)) ? new Date(t.created_at).toISOString() : new Date().toISOString();
    sql.push(`INSERT OR IGNORE INTO saas_tickets(id,client_id,subject,details,priority,status,created_at,updated_at,created_by,updated_by)
  SELECT ${q(t.id)},${q(t.company_id)},${q(subject)},${q(details)},${q(priority)},${q(status)},${q(created)},${q(created)},'legacy-import','legacy-import' WHERE EXISTS (SELECT 1 FROM saas_clients WHERE id=${q(t.company_id)});`);
    sql.push(`INSERT OR IGNORE INTO saas_legacy_map(source_table,source_id,target_table,target_id) VALUES('saas_tickets',${q(t.id)},'saas_tickets',${q(t.id)});`);
    report.imported.push({ id: t.id, company_id: t.company_id, status });
  }
  return { sql: sql.join("\n") + "\n", report };
}

/** Runs the company import and the ticket import together on a throwaway local schema and counts the rows. */
export async function dryRun(src, ticketSql) {
  const db = new D1Shim();
  const companies = buildImport({ saas_companies: src.saas_companies ?? [] }, {}, { withAdmins: false }).sql;
  try {
    db.raw.exec("BEGIN"); db.raw.exec(companies); db.raw.exec(ticketSql);
    const n = db.raw.prepare("SELECT count(*) AS n FROM saas_tickets").get().n;
    db.raw.exec("ROLLBACK");
    return { ok: true, tickets_inserted: n };
  } catch (e) { try { db.raw.exec("ROLLBACK"); } catch {} return { ok: false, error: e.message }; }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/import-legacy-tickets.mjs")) {
  const OUT = opt("--out") || "legacy-tickets.sql";
  const src = args.includes("--fetch") ? await fetchExport() : JSON.parse(readFileSync(opt("--from") || "export.json", "utf8"));
  const { sql, report } = buildTicketImport(src);
  const check = await dryRun(src, sql);
  writeFileSync(OUT, sql);
  writeFileSync(OUT.replace(/\.sql$/, "") + ".report.json", JSON.stringify({ ...report, dry_run: check }, null, 2));
  console.log(`Tickets: ${report.imported.length} to import, ${report.skipped.length} skipped, ${report.adjusted.length} adjusted.`);
  console.log(`Dry run against the local D1 schema: ${check.ok ? `OK (${check.tickets_inserted} rows)` : "FAILED - " + check.error}`);
  console.log(`Wrote ${OUT} and its report. Nothing was written to any database.`);
  if (!check.ok || (check.ok && check.tickets_inserted !== report.imported.length)) process.exitCode = 1;
}
