// Company documents on D1 + R2 (migrated from the legacy Supabase module). Same fields, rules and workflow:
// list and search, upload (pending -> uploaded), retry a pending upload with the original file, download
// uploaded files, archive (file retained). No delete. Every change is audited.
//
// Security
//  * Files live in R2 under company-documents/<client_id>/<document_id>; the key is derived server-side and
//    pinned by a CHECK constraint, so a document can never point at another company's object.
//  * Downloads are streamed by the Worker only after the caller's permissions are checked (no public URLs).
//  * Sensitive categories (GST, Udyam, PAN, tax, registration) are visible to Super Admins only, as in the
//    legacy row-level security policy.
//  * The file's real type is checked from its first bytes; a SHA-256 is stored and re-checked on retries.
//  * Per-company storage quota (COMPANY_DOCUMENTS_QUOTA_MB, default 500 MB), enforced atomically in SQL.
import { auditStmt } from "./auth.mjs";
import { sha256Hex } from "./crypto.mjs";
import * as v from "./http.mjs";
import { fail } from "./http.mjs";

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const TYPES = ["application/pdf", "image/jpeg", "image/png"];
export const UPLOAD_CATEGORIES = ["agreement", "registration", "tax", "other"];
export const ALL_CATEGORIES = [...UPLOAD_CATEGORIES, "gst", "udyam", "pan"];
export const SENSITIVE = ["gst", "udyam", "pan", "tax", "registration"];
const nowIso = () => new Date().toISOString();
const COLS = "d.id,d.client_id,d.filename,d.mime_type,d.size_bytes,d.category,d.status,d.created_at,d.uploaded_at,d.archived_at,c.display_name,c.company_code";

export function quotaBytes(env) {
  const mb = Number(env.COMPANY_DOCUMENTS_QUOTA_MB);
  return Math.round((Number.isFinite(mb) && mb > 0 ? Math.min(mb, 1024 * 1024) : 500) * 1024 * 1024);
}
/** The type from the file's own bytes (PDF, PNG or JPEG), or null. */
export function sniffDocument(b) {
  if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) return "application/pdf";
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  return null;
}
export const objectKey = (clientId, id) => `company-documents/${clientId}/${id}`;
function cleanName(raw) {
  const s = typeof raw === "string" ? raw.normalize("NFC").replace(/[\\/]/g, "_").replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
  if (!s || s.length > 200) v.badInput("filename", "File name must be 1–200 characters.");
  return s;
}

export function createDocuments({ db, env, admin, ipHash, can }) {
  const sensitiveOk = can("documents.sensitive");
  const visible = sensitiveOk ? "1=1" : `d.category NOT IN (${SENSITIVE.map((c) => `'${c}'`).join(",")})`;
  const audit = (action, o) => auditStmt(db, { actorType: "admin", actorId: admin.id, action, ipHash, targetType: "document", ...o });
  const storage = () => env.FILES ?? fail(503, "STORAGE_UNAVAILABLE", "File storage is not configured.");
  const one = async (id) => (await db.prepare(`SELECT ${COLS},d.object_key,d.sha256 FROM saas_documents d JOIN saas_clients c ON c.id=d.client_id WHERE d.id=? AND ${visible}`).bind(v.id(id, "id")).first()) ?? fail(404, "NOT_FOUND", "Document not found.");
  const usage = async (clientId) => (await db.prepare("SELECT COALESCE(sum(size_bytes),0) AS used FROM saas_documents WHERE client_id=?").bind(clientId).first()).used;
  const strip = ({ object_key, sha256, ...r }) => r;

  /** Validates bytes against the record or the declared type, stores them in R2 and marks the record uploaded. */
  async function store(doc, bytes, declaredType) {
    const type = sniffDocument(bytes);
    if (!type || (declaredType && declaredType !== type)) fail(415, "UNSUPPORTED_FILE", "Upload a PDF, PNG or JPEG file.");
    if (type !== doc.mime_type || bytes.length !== doc.size_bytes) fail(409, "FILE_MISMATCH", "Retry with the original file.");
    const sha = await sha256Hex(bytes);
    if (doc.sha256 && doc.sha256 !== sha) fail(409, "FILE_MISMATCH", "Retry with the original file.");
    try {
      await storage().put(doc.object_key, bytes, { httpMetadata: { contentType: type, contentDisposition: "attachment", cacheControl: "private, no-store" }, customMetadata: { client_id: doc.client_id, document_id: doc.id, sha256: sha } });
    } catch { fail(503, "UPLOAD_FAILED", "The file upload failed; the pending record was kept. Retry the upload."); }
    const at = nowIso();
    await db.batch([
      db.prepare("UPDATE saas_documents SET status='uploaded',sha256=?,uploaded_at=?,updated_by=? WHERE id=? AND status='pending'").bind(sha, at, admin.id, doc.id),
      db.prepare("INSERT INTO saas_guard(ok) SELECT changes()=1"),
      audit("document.upload", { targetId: doc.id, clientId: doc.client_id, details: { filename: doc.filename, category: doc.category, size_bytes: doc.size_bytes, sha256: sha } }),
    ]);
    return strip(await one(doc.id));
  }

  return {
    async list(query) {
      const status = query.get("status"), clientId = query.get("client_id");
      if (status && !["pending", "uploaded", "archived"].includes(status)) v.badInput("status");
      const q = (query.get("q") || "").trim().slice(0, 80);
      const like = q ? "%" + q.replace(/[\\%_]/g, (m) => "\\" + m) + "%" : null;
      const rows = await db.prepare(`SELECT ${COLS} FROM saas_documents d JOIN saas_clients c ON c.id=d.client_id
        WHERE ${visible} AND (? IS NULL OR d.status=?) AND (? IS NULL OR d.client_id=?)
          AND (? IS NULL OR d.filename LIKE ? ESCAPE '\\' OR d.category LIKE ? ESCAPE '\\' OR d.status LIKE ? ESCAPE '\\' OR c.display_name LIKE ? ESCAPE '\\' OR c.company_code LIKE ? ESCAPE '\\')
        ORDER BY d.created_at DESC, d.id DESC LIMIT 1000`)
        .bind(status || null, status || null, clientId ? v.id(clientId, "client_id") : null, clientId || null, like, like, like, like, like, like).all();
      return { items: rows.results ?? [] };
    },

    /** Upload limits for the caller; with a client_id, that company's current usage too. */
    async quota(clientId) {
      const out = { quota_bytes: quotaBytes(env), max_file_bytes: MAX_DOCUMENT_BYTES, categories: sensitiveOk ? UPLOAD_CATEGORIES : UPLOAD_CATEGORIES.filter((c) => !SENSITIVE.includes(c)) };
      if (!clientId) return out;
      const id = v.id(clientId, "client_id");
      return { ...out, client_id: id, used_bytes: await usage(id) };
    },

    /** New upload: query carries client_id, category and filename; the body is the raw file. */
    async upload(query, bytes, declaredType) {
      storage();
      const clientId = v.id(query.get("client_id"), "client_id");
      const category = v.oneOf(query.get("category"), "category", UPLOAD_CATEGORIES);
      if (SENSITIVE.includes(category) && !sensitiveOk) fail(403, "FORBIDDEN", "Only a Super Admin can upload tax and registration documents.");
      const filename = cleanName(query.get("filename"));
      if (!bytes.length || bytes.length > MAX_DOCUMENT_BYTES) fail(413, "FILE_TOO_LARGE", "Files must be between 1 byte and 10 MB.");
      const type = sniffDocument(bytes);
      if (!type || (declaredType && declaredType !== type)) fail(415, "UNSUPPORTED_FILE", "Upload a PDF, PNG or JPEG file.");
      const c = await db.prepare("SELECT id,lifecycle FROM saas_clients WHERE id=?").bind(clientId).first();
      if (!c) v.badInput("client_id", "Choose an existing client.");
      if (c.lifecycle === "archived") fail(409, "CLIENT_ARCHIVED", "Archived clients cannot receive new documents.");
      const quota = quotaBytes(env);
      const quotaError = async () => fail(413, "QUOTA_EXCEEDED", `This company's document storage is full (${Math.round((await usage(clientId)) / 1048576)} MB of ${Math.round(quota / 1048576)} MB used). Archived files still count because they are retained.`);
      if ((await usage(clientId)) + bytes.length > quota) await quotaError();
      const id = crypto.randomUUID();
      // Atomic quota check: the row is only written if the company stays within its quota.
      const ins = await db.prepare(`INSERT INTO saas_documents(id,client_id,filename,mime_type,size_bytes,category,status,object_key,created_by,updated_by)
        SELECT ?,?,?,?,?,?,'pending',?,?,? WHERE (SELECT COALESCE(sum(size_bytes),0) FROM saas_documents WHERE client_id=?) + ? <= ?`)
        .bind(id, clientId, filename, type, bytes.length, category, objectKey(clientId, id), admin.id, admin.id, clientId, bytes.length, quota).run();
      if ((ins.meta?.changes ?? 0) !== 1) await quotaError();
      await audit("document.create", { targetId: id, clientId, details: { filename, category, size_bytes: bytes.length, mime_type: type } }).run();
      const doc = await one(id);
      return store(doc, bytes, declaredType);
    },

    /** Retry a pending upload with the original file (same name, size and type, as in the legacy module). */
    async retry(id, query, bytes, declaredType) {
      const doc = await one(id);
      if (doc.status !== "pending") fail(409, "INVALID_STATE", "Only pending uploads can be retried.");
      if (query.get("filename") != null && cleanName(query.get("filename")) !== doc.filename) fail(409, "FILE_MISMATCH", "Retry with the original file.");
      if (!bytes.length || bytes.length > MAX_DOCUMENT_BYTES) fail(413, "FILE_TOO_LARGE", "Files must be between 1 byte and 10 MB.");
      return store(doc, bytes, declaredType);
    },

    async archive(id) {
      const doc = await one(id);
      if (doc.status === "archived") return strip(doc);
      await db.batch([
        db.prepare("UPDATE saas_documents SET status='archived',archived_at=?,updated_by=? WHERE id=? AND status=?").bind(nowIso(), admin.id, doc.id, doc.status),
        db.prepare("INSERT INTO saas_guard(ok) SELECT changes()=1"),
        audit("document.archive", { targetId: doc.id, clientId: doc.client_id, details: { filename: doc.filename, category: doc.category, was: doc.status } }),
      ]);
      return strip(await one(doc.id));
    },

    async download(id) {
      const doc = await one(id);
      if (doc.status !== "uploaded") fail(404, "NOT_FOUND", "This document has no downloadable file.");
      const obj = await storage().get(doc.object_key);
      if (!obj) fail(404, "NOT_FOUND", "The stored file is missing. Ask a Super Admin to check storage.");
      const ascii = doc.filename.replace(/[^\w. ()-]/g, "_").slice(0, 120) || "document";
      await audit("document.download", { targetId: doc.id, clientId: doc.client_id, details: { filename: doc.filename, category: doc.category } }).run();
      return new Response(obj.body, { headers: {
        "Content-Type": doc.mime_type, "Content-Length": String(doc.size_bytes),
        "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(doc.filename)}`,
        "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox",
      } });
    },
  };
}
