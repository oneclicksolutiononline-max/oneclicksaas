-- Support tickets, migrated from the legacy Supabase table public.saas_tickets to D1.
-- Same fields, rules and workflow as the legacy module (create, edit, status; no delete).
-- Additive and idempotent: creates new objects only.
CREATE TABLE IF NOT EXISTS saas_tickets (
  id          TEXT PRIMARY KEY,                                   -- legacy UUIDs are kept on import
  client_id   TEXT NOT NULL REFERENCES saas_clients(id),          -- legacy company_id (same UUID after the company import)
  subject     TEXT NOT NULL CHECK (length(trim(subject)) BETWEEN 1 AND 200),
  details     TEXT NOT NULL DEFAULT '' CHECK (length(details) <= 5000),
  priority    TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved','closed')),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  created_by  TEXT,                                               -- admin id, or 'legacy-import'
  updated_by  TEXT
);
CREATE INDEX IF NOT EXISTS saas_tickets_client ON saas_tickets(client_id);
CREATE INDEX IF NOT EXISTS saas_tickets_created ON saas_tickets(created_at DESC);
CREATE INDEX IF NOT EXISTS saas_tickets_open ON saas_tickets(status) WHERE status IN ('open','in_progress');

-- Tickets are never deleted (the legacy module had no delete either).
CREATE TRIGGER IF NOT EXISTS saas_tickets_no_delete BEFORE DELETE ON saas_tickets
BEGIN SELECT RAISE(ABORT, 'SAAS_TICKET_NO_DELETE'); END;

-- The creation time, creator and id are fixed once written.
CREATE TRIGGER IF NOT EXISTS saas_tickets_immutable BEFORE UPDATE OF id, created_at, created_by ON saas_tickets
WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at OR NEW.created_by IS NOT OLD.created_by
BEGIN SELECT RAISE(ABORT, 'SAAS_TICKET_IMMUTABLE'); END;
