-- Company documents, migrated from Supabase (public.saas_documents + storage bucket saas-company-documents)
-- to D1 (metadata) and R2 (files, bucket oneclick-saas-files, prefix company-documents/<client_id>/<id>).
-- Same fields, rules and workflow as the legacy module: upload (pending -> uploaded), retry a pending upload,
-- download uploaded files, archive (the file is retained). No delete. Additive and idempotent.
CREATE TABLE IF NOT EXISTS saas_documents (
  id           TEXT PRIMARY KEY,                                  -- legacy UUIDs are kept on import
  client_id    TEXT NOT NULL REFERENCES saas_clients(id),         -- legacy company_id (same UUID after the company import)
  filename     TEXT NOT NULL CHECK (length(filename) BETWEEN 1 AND 200),
  mime_type    TEXT NOT NULL CHECK (mime_type IN ('application/pdf','image/jpeg','image/png')),
  size_bytes   INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 10485760),
  category     TEXT NOT NULL DEFAULT 'other' CHECK (category IN ('agreement','registration','tax','other','gst','udyam','pan')),
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','uploaded','archived')),
  object_key   TEXT NOT NULL UNIQUE,                              -- company-documents/<client_id>/<id>
  sha256       TEXT CHECK (sha256 IS NULL OR (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*')),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  uploaded_at  TEXT,
  archived_at  TEXT,
  created_by   TEXT,
  updated_by   TEXT,
  CHECK (object_key = 'company-documents/' || client_id || '/' || id),
  CHECK (status <> 'uploaded' OR (sha256 IS NOT NULL AND uploaded_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS saas_documents_client ON saas_documents(client_id);
CREATE INDEX IF NOT EXISTS saas_documents_created ON saas_documents(created_at DESC);

-- Documents are never deleted (archived files are retained, as in the legacy module).
CREATE TRIGGER IF NOT EXISTS saas_documents_no_delete BEFORE DELETE ON saas_documents
BEGIN SELECT RAISE(ABORT, 'SAAS_DOCUMENT_NO_DELETE'); END;

-- Only the status (and its timestamps / hash) may change; the file's identity is fixed once written.
CREATE TRIGGER IF NOT EXISTS saas_documents_immutable BEFORE UPDATE ON saas_documents
WHEN NEW.id IS NOT OLD.id OR NEW.client_id IS NOT OLD.client_id OR NEW.filename IS NOT OLD.filename OR NEW.mime_type IS NOT OLD.mime_type
  OR NEW.size_bytes IS NOT OLD.size_bytes OR NEW.category IS NOT OLD.category OR NEW.object_key IS NOT OLD.object_key
  OR NEW.created_at IS NOT OLD.created_at OR NEW.created_by IS NOT OLD.created_by
  OR (OLD.sha256 IS NOT NULL AND NEW.sha256 IS NOT OLD.sha256)
BEGIN SELECT RAISE(ABORT, 'SAAS_DOCUMENT_IMMUTABLE'); END;

-- Workflow: pending -> uploaded, pending -> archived, uploaded -> archived. Archived is final.
CREATE TRIGGER IF NOT EXISTS saas_documents_status BEFORE UPDATE OF status ON saas_documents
WHEN NEW.status IS NOT OLD.status AND NOT (
  (OLD.status = 'pending' AND NEW.status IN ('uploaded','archived')) OR (OLD.status = 'uploaded' AND NEW.status = 'archived'))
BEGIN SELECT RAISE(ABORT, 'SAAS_INVALID_DOCUMENT_STATE'); END;
