// One-time copy of legacy company documents (Supabase public.saas_documents + storage bucket
// saas-company-documents) into D1 (saas_documents, migration 0005) and R2 (bucket oneclick-saas-files).
//
// Safety
//  * It only READS from Supabase (GET requests as the MFA bridge account). It never changes, moves or deletes
//    legacy rows or files.
//  * It never writes to D1 or R2. It stages verified copies of the files in a local folder and writes:
//      documents.sql      reviewable, idempotent SQL for D1 (INSERT OR IGNORE, guarded by client existence)
//      r2-upload.sh       one `wrangler r2 object put` per file, for an approved operator to run
//      report.json        what was staged, skipped or needs attention (with SHA-256 for every file)
//  * Every file is checked before staging: size equals the recorded size, the real type (from the bytes)
//    equals the recorded type, at most 10 MB. Anything else is skipped and reported.
//  * Run after the company import: documents keep their legacy UUIDs and reference clients by the same UUID.
//  * The staging folder contains private documents (some tax/registration): keep it on an encrypted disk
//    and delete it after the upload is verified.
//
// Order for the approved production run: apply migration 0005 -> company import -> run r2-upload.sh ->
// apply documents.sql -> verify downloads in the Control Center -> delete the staging folder.
//
// Usage
//   node scripts/import-legacy-documents.mjs --fetch --out-dir <folder>              (reads the SUPABASE_* bridge variables)
//   node scripts/import-legacy-documents.mjs --from export.json --files <dir> --out-dir <folder>
//     export.json: { "saas_companies": [...], "saas_documents": [...] }; <dir>/<company_id>/<document_id> holds each file.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { D1Shim } from "../cloudflare/test/d1-shim.mjs";
import { totpAt } from "../cloudflare/control/crypto.mjs";
import { quotaBytes, sniffDocument } from "../cloudflare/control/documents.mjs";
import { buildImport } from "./import-legacy.mjs";

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TYPES = ["application/pdf", "image/jpeg", "image/png"];
const CATEGORIES = ["agreement", "registration", "tax", "other", "gst", "udyam", "pan"];
const MAX = 10 * 1024 * 1024;
const BUCKET = "oneclick-saas-files";
const q = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : "'" + String(v).replace(/'/g, "''") + "'");
const sh = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

/** Read-only access to the legacy project as the bridge account (password + TOTP, aal2). */
async function legacySource() {
  const { SUPABASE_URL: url, SUPABASE_ANON_KEY: key, SUPABASE_BRIDGE_EMAIL: email, SUPABASE_BRIDGE_PASSWORD: password, SUPABASE_BRIDGE_TOTP_SECRET: totp } = process.env;
  if (!url || !key || !email || !password || !totp) throw Error("Set SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_BRIDGE_EMAIL, SUPABASE_BRIDGE_PASSWORD and SUPABASE_BRIDGE_TOTP_SECRET.");
  const call = async (path, { method = "GET", body, token, raw = false } = {}) => {
    const r = await fetch(url + path, { method, headers: { apikey: key, ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: "Bearer " + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (raw) return r;
    if (!r.ok) throw Error(`${method} ${path.split("?")[0]} -> HTTP ${r.status}`);
    return r.json();
  };
  const s = await call("/auth/v1/token?grant_type=password", { method: "POST", body: { email, password } });
  const factor = s.user?.factors?.find((f) => f.factor_type === "totp" && f.status === "verified");
  if (!factor) throw Error("Bridge account has no verified TOTP factor.");
  const ch = await call(`/auth/v1/factors/${factor.id}/challenge`, { method: "POST", body: {}, token: s.access_token });
  const v = await call(`/auth/v1/factors/${factor.id}/verify`, { method: "POST", body: { challenge_id: ch.id, code: await totpAt(totp, Math.floor(Date.now() / 30000)) }, token: s.access_token });
  const token = v.access_token;
  const get = (t) => call(`/rest/v1/${t}?select=*&order=created_at.asc&limit=100000`, { token });
  return {
    data: { saas_companies: await get("saas_companies"), saas_documents: await get("saas_documents") },
    async file(d) {
      const r = await call("/storage/v1/object/authenticated/saas-company-documents/" + String(d.object_path).split("/").map(encodeURIComponent).join("/"), { token, raw: true });
      if (r.status === 400 || r.status === 404) return null;
      if (!r.ok) throw Error(`download ${d.id} -> HTTP ${r.status}`);
      const len = Number(r.headers.get("Content-Length") || 0);
      if (len > MAX) return { tooLarge: true };
      const b = new Uint8Array(await r.arrayBuffer());
      return b.length > MAX ? { tooLarge: true } : b;
    },
  };
}
function localSource(exportFile, filesDir) {
  return {
    data: JSON.parse(readFileSync(exportFile, "utf8")),
    async file(d) {
      const p = join(filesDir, String(d.company_id), String(d.id));
      if (!existsSync(p)) return null;
      const b = new Uint8Array(readFileSync(p));
      return b.length > MAX ? { tooLarge: true } : b;
    },
  };
}

/** Verifies and stages files, then builds the SQL, upload script and report. Pure apart from `stage(id, bytes)`. */
export async function buildDocumentImport(src, { stage = () => {}, now = new Date().toISOString(), quota = quotaBytes({}) } = {}) {
  const companies = new Set(buildImport({ saas_companies: src.data.saas_companies ?? [] }, {}, { withAdmins: false }).report.companies.imported.map((c) => c.id));
  const report = { generated_at: now, staged: [], archived_without_file: [], skipped: [], over_quota: [], notes: [] };
  const sql = ["-- Legacy company documents -> D1 saas_documents. Run AFTER the company import and AFTER r2-upload.sh. Idempotent."];
  const upload = ["#!/usr/bin/env bash", "# Uploads verified legacy documents to R2. Run only with owner approval, from the staging folder.", "set -euo pipefail", 'cd "$(dirname "$0")"'];
  const used = new Map();
  for (const d of src.data.saas_documents ?? []) {
    const skip = (reason) => report.skipped.push({ id: d.id, company_id: d.company_id, filename: d.filename, status: d.status, reason });
    if (!UUID.test(d.id ?? "") || !UUID.test(d.company_id ?? "")) { skip("invalid id"); continue; }
    if (!companies.has(d.company_id)) { skip("company not imported (missing from export or skipped by the company import)"); continue; }
    if (d.status === "pending") { skip("upload never completed in the legacy system (pending); re-upload it in the Control Center if needed"); continue; }
    if (!["uploaded", "archived"].includes(d.status)) { skip(`unknown status ${d.status}`); continue; }
    const filename = typeof d.filename === "string" ? d.filename.normalize("NFC").replace(/[\\/]/g, "_").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200) : "";
    if (!filename) { skip("empty filename"); continue; }
    if (!TYPES.includes(d.mime_type)) { skip(`unsupported type ${d.mime_type}`); continue; }
    if (!CATEGORIES.includes(d.category)) { skip(`unknown category ${d.category}`); continue; }
    const size = Number(d.size_bytes);
    if (!Number.isInteger(size) || size < 1 || size > MAX) { skip("recorded size outside 1 byte – 10 MB"); continue; }
    const key = `company-documents/${d.company_id}/${d.id}`;
    const created = !Number.isNaN(Date.parse(d.created_at)) ? new Date(d.created_at).toISOString() : now;

    let bytes;
    try { bytes = await src.file(d); } catch (e) { skip(`download failed: ${e.message}`); continue; }
    let status = d.status, sha = null;
    if (bytes && !bytes.tooLarge) {
      const real = sniffDocument(bytes);
      if (bytes.length !== size) { skip(`file size ${bytes.length} does not match recorded ${size}`); continue; }
      if (real !== d.mime_type) { skip(`file content is ${real ?? "not a PDF/PNG/JPEG"}, recorded ${d.mime_type}`); continue; }
      sha = createHash("sha256").update(bytes).digest("hex");
      await stage(d, bytes);
      upload.push(`npx wrangler r2 object put ${sh(`${BUCKET}/${key}`)} --file ${sh(`files/${d.company_id}/${d.id}`)} --content-type ${sh(d.mime_type)} --remote`);
      report.staged.push({ id: d.id, company_id: d.company_id, filename, category: d.category, status, size_bytes: size, sha256: sha });
    } else if (status === "archived") {
      report.archived_without_file.push({ id: d.id, company_id: d.company_id, filename, reason: bytes?.tooLarge ? "file larger than 10 MB" : "file missing in legacy storage" });
    } else { skip(bytes?.tooLarge ? "file larger than 10 MB" : "file missing in legacy storage"); continue; }

    const uploadedAt = status === "uploaded" ? created : null, archivedAt = status === "archived" ? now : null;
    sql.push(`INSERT OR IGNORE INTO saas_documents(id,client_id,filename,mime_type,size_bytes,category,status,object_key,sha256,created_at,uploaded_at,archived_at,created_by,updated_by)
  SELECT ${[d.id, d.company_id, filename, d.mime_type, size, d.category, status, key, sha, created, uploadedAt, archivedAt, "legacy-import", "legacy-import"].map(q).join(",")} WHERE EXISTS (SELECT 1 FROM saas_clients WHERE id=${q(d.company_id)});`);
    sql.push(`INSERT OR IGNORE INTO saas_legacy_map(source_table,source_id,target_table,target_id) VALUES('saas_documents',${q(d.id)},'saas_documents',${q(d.id)});`);
    used.set(d.company_id, (used.get(d.company_id) ?? 0) + size);
  }
  for (const [company, bytes] of used) if (bytes > quota) report.over_quota.push({ company_id: company, bytes, quota_bytes: quota });
  report.notes.push("Imported files bypass the per-upload quota check. Companies listed under over_quota cannot upload more until the quota (COMPANY_DOCUMENTS_QUOTA_MB) is raised.");
  report.notes.push("Legacy rows and files are untouched. Delete the staging folder after the R2 upload and the D1 import are verified.");
  upload.push('echo "Uploaded ' + report.staged.length + ' files. Next: apply documents.sql to D1."');
  return { sql: sql.join("\n") + "\n", upload: upload.join("\n") + "\n", report };
}

/** Company import + document import together on a throwaway local schema; returns the row count. */
export async function dryRun(src, documentSql) {
  const db = new D1Shim();
  try {
    db.raw.exec("BEGIN");
    db.raw.exec(buildImport({ saas_companies: src.data.saas_companies ?? [] }, {}, { withAdmins: false }).sql);
    db.raw.exec(documentSql);
    const n = db.raw.prepare("SELECT count(*) AS n FROM saas_documents").get().n;
    db.raw.exec("ROLLBACK");
    return { ok: true, documents_inserted: n };
  } catch (e) { try { db.raw.exec("ROLLBACK"); } catch {} return { ok: false, error: e.message }; }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/import-legacy-documents.mjs")) {
  const outDir = resolve(opt("--out-dir") || "legacy-documents-staging");
  if (existsSync(outDir) && readdirSync(outDir).length) throw Error(`${outDir} is not empty. Use a new, empty folder.`);
  mkdirSync(join(outDir, "files"), { recursive: true });
  const src = args.includes("--fetch") ? await legacySource() : localSource(opt("--from") || "export.json", opt("--files") || "files");
  const stage = (d, bytes) => { mkdirSync(join(outDir, "files", d.company_id), { recursive: true }); writeFileSync(join(outDir, "files", d.company_id, d.id), bytes); };
  const { sql, upload, report } = await buildDocumentImport(src, { stage });
  const check = await dryRun(src, sql);
  writeFileSync(join(outDir, "documents.sql"), sql);
  writeFileSync(join(outDir, "r2-upload.sh"), upload);
  writeFileSync(join(outDir, "report.json"), JSON.stringify({ ...report, dry_run: check }, null, 2));
  const expected = report.staged.length + report.archived_without_file.length;
  console.log(`Documents: ${report.staged.length} files staged, ${report.archived_without_file.length} archived without file, ${report.skipped.length} skipped, ${report.over_quota.length} companies over quota.`);
  console.log(`Dry run against the local D1 schema: ${check.ok ? `OK (${check.documents_inserted} rows)` : "FAILED - " + check.error}`);
  console.log(`Wrote ${outDir}. Nothing was written to Supabase, D1 or R2. The folder holds private files: delete it after the approved upload.`);
  if (!check.ok || check.documents_inserted !== expected) process.exitCode = 1;
}
