-- ONE CLICK SaaS: owner-approved changes of 2026-12-05.
--   * editable, manually entered company codes with permanent reservation of retired codes
--   * automatic invitation emails (provider-neutral outbox, Resend adapter) with delivery status
--   * online payment requests through a gateway-neutral adapter with verified, idempotent webhooks
--   * unified dashboard: legacy Supabase import map and the server-side bridge session
-- Additive only: no existing table is altered or dropped. Safe to re-run.

-- ---------------------------------------------------------------- company code history
-- A retired code stays reserved for the client that used it, so HR, invoices and bookmarks that still
-- carry an old code can never resolve to a different company. The owning client may take it back.
CREATE TABLE IF NOT EXISTS saas_company_code_history (
 code TEXT PRIMARY KEY NOT NULL,
 client_id TEXT NOT NULL REFERENCES saas_clients(id) ON DELETE RESTRICT,
 retired_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS saas_code_history_client ON saas_company_code_history(client_id);
CREATE TRIGGER IF NOT EXISTS saas_client_code_reserved_insert BEFORE INSERT ON saas_clients
 WHEN EXISTS(SELECT 1 FROM saas_company_code_history WHERE code=NEW.company_code)
BEGIN SELECT RAISE(ABORT,'SAAS_COMPANY_CODE_RESERVED'); END;
CREATE TRIGGER IF NOT EXISTS saas_client_code_reserved_update BEFORE UPDATE OF company_code ON saas_clients
 WHEN NEW.company_code<>OLD.company_code AND EXISTS(SELECT 1 FROM saas_company_code_history WHERE code=NEW.company_code AND client_id<>NEW.id)
BEGIN SELECT RAISE(ABORT,'SAAS_COMPANY_CODE_RESERVED'); END;
CREATE TRIGGER IF NOT EXISTS saas_client_code_history AFTER UPDATE OF company_code ON saas_clients
 WHEN NEW.company_code<>OLD.company_code
BEGIN
 DELETE FROM saas_company_code_history WHERE code=NEW.company_code AND client_id=NEW.id;
 INSERT OR REPLACE INTO saas_company_code_history(code,client_id) VALUES(OLD.company_code,NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS saas_code_history_no_update BEFORE UPDATE ON saas_company_code_history BEGIN SELECT RAISE(ABORT,'SAAS_CODE_HISTORY_APPEND_ONLY'); END;

-- ---------------------------------------------------------------- email outbox
-- The message body contains a single-use activation link, so it is stored only AES-GCM encrypted
-- (SAAS_ENCRYPTION_KEY) and wiped as soon as the message reaches a final state.
CREATE TABLE IF NOT EXISTS saas_email_messages (
 id TEXT PRIMARY KEY NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN('client_invitation')),
 client_id TEXT NOT NULL REFERENCES saas_clients(id) ON DELETE RESTRICT,
 invitation_id TEXT REFERENCES saas_invitations(id) ON DELETE RESTRICT,
 to_email TEXT NOT NULL COLLATE NOCASE CHECK(length(to_email) BETWEEN 3 AND 254),
 subject TEXT NOT NULL CHECK(length(subject) BETWEEN 1 AND 200),
 status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN('queued','sending','sent','delivered','delivery_delayed','bounced','complained','failed','cancelled')),
 provider TEXT NOT NULL CHECK(length(provider) BETWEEN 1 AND 32),
 provider_message_id TEXT UNIQUE,
 payload_enc TEXT,
 attempts INTEGER NOT NULL DEFAULT 0,
 next_attempt_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 last_error TEXT NOT NULL DEFAULT '' CHECK(length(last_error)<=300),
 created_by TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 sent_at TEXT,
 delivered_at TEXT,
 CHECK(status NOT IN('delivered','bounced','complained','failed','cancelled') OR payload_enc IS NULL)
);
CREATE INDEX IF NOT EXISTS saas_email_due ON saas_email_messages(status,next_attempt_at);
CREATE INDEX IF NOT EXISTS saas_email_invitation ON saas_email_messages(invitation_id,created_at);
CREATE TRIGGER IF NOT EXISTS saas_email_no_delete BEFORE DELETE ON saas_email_messages BEGIN SELECT RAISE(ABORT,'SAAS_EMAIL_HISTORY_REQUIRED'); END;
-- Provider webhook deliveries, de-duplicated by the provider's event id.
CREATE TABLE IF NOT EXISTS saas_email_events (
 provider TEXT NOT NULL,
 event_id TEXT NOT NULL CHECK(length(event_id) BETWEEN 1 AND 128),
 message_id TEXT REFERENCES saas_email_messages(id) ON DELETE RESTRICT,
 type TEXT NOT NULL CHECK(length(type)<=64),
 received_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 PRIMARY KEY(provider,event_id)
);

-- ---------------------------------------------------------------- online payments
-- A request for a specific amount against a subscription term, paid on the gateway's hosted page.
-- No card or bank data ever reaches ONE CLICK. One open request per subscription term.
CREATE TABLE IF NOT EXISTS saas_payment_requests (
 id TEXT PRIMARY KEY NOT NULL,
 client_id TEXT NOT NULL REFERENCES saas_clients(id) ON DELETE RESTRICT,
 subscription_id TEXT NOT NULL REFERENCES saas_subscriptions(id) ON DELETE RESTRICT,
 amount_minor INTEGER NOT NULL CHECK(typeof(amount_minor)='integer' AND amount_minor>0),
 currency TEXT NOT NULL DEFAULT 'INR' CHECK(currency='INR'),
 gateway TEXT NOT NULL CHECK(length(gateway) BETWEEN 1 AND 32),
 gateway_order_id TEXT,
 checkout_url TEXT CHECK(checkout_url IS NULL OR checkout_url LIKE 'https://%' OR checkout_url LIKE 'http://localhost%' OR checkout_url LIKE 'http://127.0.0.1%'),
 status TEXT NOT NULL DEFAULT 'created' CHECK(status IN('created','pending','paid','review','expired','cancelled','failed')),
 note TEXT NOT NULL DEFAULT '' CHECK(length(note)<=300),
 expires_at TEXT NOT NULL,
 last_error TEXT NOT NULL DEFAULT '' CHECK(length(last_error)<=300),
 created_by TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 paid_at TEXT,
 UNIQUE(gateway,gateway_order_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS saas_payment_request_open ON saas_payment_requests(subscription_id) WHERE status IN('created','pending');
CREATE INDEX IF NOT EXISTS saas_payment_request_client ON saas_payment_requests(client_id,created_at);
CREATE TRIGGER IF NOT EXISTS saas_payment_request_no_delete BEFORE DELETE ON saas_payment_requests BEGIN SELECT RAISE(ABORT,'SAAS_PAYMENT_HISTORY_REQUIRED'); END;
CREATE TRIGGER IF NOT EXISTS saas_payment_request_state_guard BEFORE UPDATE OF status ON saas_payment_requests WHEN OLD.status<>NEW.status AND NOT (
 (OLD.status='created' AND NEW.status IN('pending','cancelled','failed','expired','paid','review')) OR
 (OLD.status='pending' AND NEW.status IN('paid','review','expired','cancelled','failed')) OR
 (OLD.status IN('expired','cancelled','failed') AND NEW.status IN('paid','review')) OR
 (OLD.status='review' AND NEW.status='paid')
) BEGIN SELECT RAISE(ABORT,'SAAS_INVALID_PAYMENT_REQUEST_STATE'); END;
-- Every verified gateway webhook, once per (gateway, event id): the duplicate-delivery barrier.
CREATE TABLE IF NOT EXISTS saas_payment_events (
 gateway TEXT NOT NULL,
 event_id TEXT NOT NULL CHECK(length(event_id) BETWEEN 1 AND 128),
 payment_request_id TEXT REFERENCES saas_payment_requests(id) ON DELETE RESTRICT,
 type TEXT NOT NULL CHECK(length(type)<=64),
 outcome TEXT NOT NULL CHECK(outcome IN('recorded','duplicate_payment','review','ignored','failed')),
 details_json TEXT NOT NULL DEFAULT '{}' CHECK(length(details_json)<=2000),
 received_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 PRIMARY KEY(gateway,event_id)
);
CREATE TRIGGER IF NOT EXISTS saas_payment_events_no_update BEFORE UPDATE ON saas_payment_events BEGIN SELECT RAISE(ABORT,'SAAS_PAYMENT_EVENTS_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS saas_payment_events_no_delete BEFORE DELETE ON saas_payment_events BEGIN SELECT RAISE(ABORT,'SAAS_PAYMENT_EVENTS_APPEND_ONLY'); END;

-- ---------------------------------------------------------------- unified dashboard
-- Provenance of records imported once from the legacy Supabase SaaS database.
CREATE TABLE IF NOT EXISTS saas_legacy_map (
 source_table TEXT NOT NULL CHECK(source_table IN('saas_companies','saas_subscriptions')),
 source_id TEXT NOT NULL,
 target_table TEXT NOT NULL,
 target_id TEXT NOT NULL,
 imported_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 PRIMARY KEY(source_table,source_id)
);
CREATE INDEX IF NOT EXISTS saas_legacy_map_target ON saas_legacy_map(target_table,target_id);
-- Encrypted Supabase session of the dedicated bridge service account (one row).
CREATE TABLE IF NOT EXISTS saas_bridge_session (
 id TEXT PRIMARY KEY NOT NULL CHECK(id='supabase'),
 access_enc TEXT NOT NULL,
 refresh_enc TEXT NOT NULL,
 expires_at INTEGER NOT NULL,
 updated_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
