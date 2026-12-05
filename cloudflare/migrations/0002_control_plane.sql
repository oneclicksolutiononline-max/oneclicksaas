-- ONE CLICK SaaS control plane. Authoritative for clients, plans, subscriptions, features,
-- add-ons, licensing, storage quotas, branding and audit. This database never stores HR data;
-- HR receives signed entitlement snapshots through the integration API only.
-- No administrator, client, price or credential is seeded.

-- Atomic precondition guard for D1 batches: INSERT INTO saas_guard(ok) SELECT <condition>
-- aborts and rolls back the whole batch when the condition is not exactly 1.
CREATE VIEW IF NOT EXISTS saas_guard AS SELECT 1 AS ok;
CREATE TRIGGER IF NOT EXISTS saas_guard_check INSTEAD OF INSERT ON saas_guard WHEN NEW.ok IS NOT 1 BEGIN SELECT RAISE(ABORT,'SAAS_PRECONDITION_FAILED'); END;

-- ---------------------------------------------------------------- administrators
CREATE TABLE IF NOT EXISTS saas_admins (
 id TEXT PRIMARY KEY NOT NULL,
 email TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK(length(email) BETWEEN 3 AND 254 AND email LIKE '%_@_%'),
 display_name TEXT NOT NULL CHECK(length(trim(display_name)) BETWEEN 1 AND 120),
 role TEXT NOT NULL CHECK(role IN('super_admin','csm','billing','viewer')),
 status TEXT NOT NULL DEFAULT 'invited' CHECK(status IN('invited','active','disabled')),
 password_hash TEXT,
 totp_secret_enc TEXT,
 totp_enabled INTEGER NOT NULL DEFAULT 0 CHECK(totp_enabled IN(0,1)),
 totp_last_step INTEGER NOT NULL DEFAULT 0,
 setup_token_hash TEXT UNIQUE,
 setup_expires_at TEXT,
 failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK(failed_attempts>=0),
 locked_until TEXT,
 last_login_at TEXT,
 password_changed_at TEXT,
 created_by TEXT,
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 CHECK(status<>'active' OR password_hash IS NOT NULL),
 CHECK(totp_enabled=0 OR totp_secret_enc IS NOT NULL)
);
-- The last enabled super admin cannot be disabled or demoted.
CREATE TRIGGER IF NOT EXISTS saas_last_super_admin_guard BEFORE UPDATE OF role,status ON saas_admins
 WHEN OLD.role='super_admin' AND OLD.status='active' AND (NEW.role<>'super_admin' OR NEW.status<>'active')
 AND (SELECT count(*) FROM saas_admins WHERE role='super_admin' AND status='active' AND id<>OLD.id)=0
BEGIN SELECT RAISE(ABORT,'SAAS_LAST_SUPER_ADMIN'); END;
CREATE TRIGGER IF NOT EXISTS saas_admin_no_delete BEFORE DELETE ON saas_admins BEGIN SELECT RAISE(ABORT,'SAAS_DISABLE_INSTEAD'); END;

CREATE TABLE IF NOT EXISTS saas_sessions (
 token_hash TEXT PRIMARY KEY NOT NULL CHECK(length(token_hash)=64),
 admin_id TEXT NOT NULL REFERENCES saas_admins(id) ON DELETE CASCADE,
 stage TEXT NOT NULL CHECK(stage IN('mfa_pending','mfa_enroll','full')),
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 last_seen_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 expires_at TEXT NOT NULL,
 ip_hash TEXT,
 revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS saas_sessions_admin ON saas_sessions(admin_id,revoked_at);
-- Disabling an admin or changing role/credentials revokes every session immediately.
CREATE TRIGGER IF NOT EXISTS saas_admin_revoke_sessions AFTER UPDATE OF status,role,password_hash,totp_enabled ON saas_admins
 WHEN OLD.status IS NOT NEW.status OR OLD.role IS NOT NEW.role OR OLD.password_hash IS NOT NEW.password_hash OR (OLD.totp_enabled=1 AND NEW.totp_enabled=0)
BEGIN UPDATE saas_sessions SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE admin_id=OLD.id AND revoked_at IS NULL AND stage='full'; END;

CREATE TABLE IF NOT EXISTS saas_rate_limits (
 scope_hash TEXT NOT NULL CHECK(length(scope_hash)=64),
 bucket INTEGER NOT NULL,
 hits INTEGER NOT NULL CHECK(hits>0),
 PRIMARY KEY(scope_hash,bucket)
);

-- ---------------------------------------------------------------- feature catalogue
-- Keys are shared with the HR enforcement catalogue (contract: docs/hr-integration-contract.md).
CREATE TABLE IF NOT EXISTS saas_features (
 feature_key TEXT PRIMARY KEY NOT NULL CHECK(length(feature_key) BETWEEN 2 AND 64 AND feature_key NOT GLOB '*[^a-z0-9_]*'),
 label TEXT NOT NULL CHECK(length(trim(label)) BETWEEN 1 AND 120),
 feature_group TEXT NOT NULL CHECK(length(trim(feature_group)) BETWEEN 1 AND 60),
 description TEXT NOT NULL DEFAULT '' CHECK(length(description)<=500),
 module_key TEXT CHECK(module_key IS NULL OR module_key IN('employees','attendance','leave','payroll','reports','documents','branding','geofence','device_binding')),
 requires_feature TEXT REFERENCES saas_features(feature_key) ON DELETE RESTRICT,
 recommended_tier INTEGER NOT NULL DEFAULT 1 CHECK(recommended_tier BETWEEN 1 AND 3),
 status TEXT NOT NULL DEFAULT 'available' CHECK(status IN('available','beta','planned','retired')),
 addon_eligible INTEGER NOT NULL DEFAULT 0 CHECK(addon_eligible IN(0,1)),
 addon_price_minor INTEGER CHECK(addon_price_minor IS NULL OR (typeof(addon_price_minor)='integer' AND addon_price_minor>=0)),
 sort_order INTEGER NOT NULL DEFAULT 100,
 updated_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 CHECK(requires_feature IS NULL OR requires_feature<>feature_key),
 CHECK(feature_key NOT IN('face_verification','attendance_photo'))
);
CREATE TRIGGER IF NOT EXISTS saas_feature_no_delete BEFORE DELETE ON saas_features BEGIN SELECT RAISE(ABORT,'SAAS_RETIRE_INSTEAD'); END;
CREATE TRIGGER IF NOT EXISTS saas_feature_key_immutable BEFORE UPDATE OF feature_key ON saas_features BEGIN SELECT RAISE(ABORT,'SAAS_FEATURE_KEY_IMMUTABLE'); END;

INSERT INTO saas_features(feature_key,label,feature_group,module_key,requires_feature,recommended_tier,addon_eligible,sort_order) VALUES
('dashboard','Dashboard','Core',NULL,NULL,1,0,10),
('employees','Employee master','Core','employees',NULL,1,0,20),
('team','Team directory','Core','employees',NULL,1,0,30),
('departments','Departments and designations','Core','employees',NULL,1,0,40),
('self_service','Employee self-service','Core',NULL,NULL,1,0,50),
('branding','Company branding','Core','branding',NULL,1,0,60),
('attendance','Attendance check-in/out','Attendance','attendance',NULL,1,0,100),
('geofence','Geofence at attendance','Attendance','geofence','attendance',1,0,110),
('device_binding','Attendance device binding','Attendance','device_binding','attendance',1,0,120),
('muster','Monthly attendance muster','Attendance','attendance','attendance',1,0,130),
('requests','Attendance correction requests','Attendance','attendance','attendance',1,0,140),
('outside','Outside-geofence review','Attendance','attendance','attendance',2,1,150),
('leave','Leave and balances','Leave','leave',NULL,1,0,200),
('rulebook','Shifts, holidays and rules','Organization','attendance','attendance',1,0,300),
('lists','Custom master lists','Organization','employees','employees',2,0,310),
('company_policies','Company policies','Organization','documents','documents',2,0,320),
('notices','Notifications','Organization',NULL,NULL,2,0,330),
('workflow','Approval workflow','Organization',NULL,NULL,2,1,340),
('newemp','Employee onboarding and joining','HR Operations','employees','employees',2,1,400),
('transfers','Employee transfers','HR Operations','employees','employees',2,0,410),
('documents','Employee documents','HR Operations','documents','employees',2,1,420),
('papers','Document expiry alerts','HR Operations','documents','documents',2,0,430),
('recruitment','Recruitment','HR Operations',NULL,NULL,2,1,440),
('training','Training','HR Operations',NULL,NULL,2,1,450),
('performance','Performance management','HR Operations',NULL,NULL,3,1,460),
('reports','Reports and exports','Reporting','reports',NULL,2,1,500),
('month','Month verification','Payroll','attendance','muster',2,0,600),
('payroll','Payroll and payslips','Payroll','payroll','month',2,1,610),
('expenses','Expense management','Finance',NULL,NULL,2,1,700),
('reimbursements','Reimbursements','Finance',NULL,'expenses',2,1,710),
('travel','Travel management','Finance',NULL,'expenses',3,1,720),
('assets','Asset management','Operations',NULL,NULL,2,1,800),
('tasks','Task management','Operations',NULL,NULL,2,1,810),
('timesheets','Timesheets','Operations',NULL,NULL,2,1,820),
('ai','ONE CLICK AI assistant','Advanced',NULL,NULL,3,1,900),
('ai_automation','AI automation','Advanced',NULL,'ai',3,1,910),
('location_tracking','Duty-time location tracking','Advanced',NULL,'attendance',3,1,920)
ON CONFLICT(feature_key) DO NOTHING;
-- Catalogue entries without a tested HR implementation are sold only after HR marks them ready.
UPDATE saas_features SET status='planned' WHERE feature_key IN('recruitment','training','performance','assets','tasks','timesheets','travel','ai_automation','location_tracking') AND status='available';

-- ---------------------------------------------------------------- clients
CREATE TABLE IF NOT EXISTS saas_clients (
 id TEXT PRIMARY KEY NOT NULL,
 -- Same rule as ONE CLICK HR (hr_client_companies) and the legacy Supabase app: 3-32 chars, A-Z 0-9 _ -, alphanumeric first.
 company_code TEXT NOT NULL UNIQUE CHECK(length(company_code) BETWEEN 3 AND 32 AND company_code=upper(company_code) AND company_code NOT GLOB '*[^A-Z0-9_-]*' AND substr(company_code,1,1) GLOB '[A-Z0-9]'),
 legal_name TEXT NOT NULL CHECK(length(trim(legal_name)) BETWEEN 2 AND 200),
 display_name TEXT NOT NULL CHECK(length(trim(display_name)) BETWEEN 2 AND 120),
 industry TEXT NOT NULL DEFAULT '' CHECK(length(industry)<=80),
 contact_name TEXT NOT NULL CHECK(length(trim(contact_name)) BETWEEN 2 AND 120),
 contact_email TEXT NOT NULL COLLATE NOCASE CHECK(length(contact_email) BETWEEN 3 AND 254 AND contact_email LIKE '%_@_%'),
 contact_phone TEXT NOT NULL DEFAULT '' CHECK(length(contact_phone)<=20 AND contact_phone NOT GLOB '*[^0-9+ -]*'),
 gstin TEXT CHECK(gstin IS NULL OR (length(gstin)=15 AND gstin=upper(gstin) AND gstin NOT GLOB '*[^A-Z0-9]*')),
 address TEXT NOT NULL DEFAULT '' CHECK(length(address)<=500),
 lifecycle TEXT NOT NULL DEFAULT 'draft' CHECK(lifecycle IN('draft','onboarding','active','suspended','archived')),
 lifecycle_reason TEXT NOT NULL DEFAULT '' CHECK(length(lifecycle_reason)<=300),
 storage_quota_override_bytes INTEGER CHECK(storage_quota_override_bytes IS NULL OR (typeof(storage_quota_override_bytes)='integer' AND storage_quota_override_bytes>=0)),
 revision INTEGER NOT NULL DEFAULT 1 CHECK(typeof(revision)='integer' AND revision>0),
 created_by TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 activated_at TEXT
);
CREATE INDEX IF NOT EXISTS saas_clients_lifecycle ON saas_clients(lifecycle,display_name);
CREATE TRIGGER IF NOT EXISTS saas_client_no_delete BEFORE DELETE ON saas_clients BEGIN SELECT RAISE(ABORT,'SAAS_ARCHIVE_INSTEAD'); END;
-- Company codes are editable at any lifecycle stage (owner decision 2026-12-05); old codes stay reserved in saas_company_code_history (0003).
CREATE TRIGGER IF NOT EXISTS saas_client_lifecycle_guard BEFORE UPDATE OF lifecycle ON saas_clients WHEN OLD.lifecycle<>NEW.lifecycle AND NOT (
 (OLD.lifecycle='draft' AND NEW.lifecycle IN('onboarding','archived')) OR
 (OLD.lifecycle='onboarding' AND NEW.lifecycle IN('draft','active','archived')) OR
 (OLD.lifecycle='active' AND NEW.lifecycle IN('suspended','archived')) OR
 (OLD.lifecycle='suspended' AND NEW.lifecycle IN('active','archived'))
) BEGIN SELECT RAISE(ABORT,'SAAS_INVALID_LIFECYCLE'); END;

-- ---------------------------------------------------------------- plans
CREATE TABLE IF NOT EXISTS saas_plans (
 code TEXT PRIMARY KEY NOT NULL CHECK(length(code) BETWEEN 3 AND 40 AND code=upper(code) AND code NOT GLOB '*[^A-Z0-9_-]*'),
 name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 120),
 kind TEXT NOT NULL CHECK(kind IN('standard','custom')),
 tier_rank INTEGER NOT NULL CHECK(tier_rank BETWEEN 1 AND 4),
 client_id TEXT REFERENCES saas_clients(id) ON DELETE RESTRICT,
 description TEXT NOT NULL DEFAULT '' CHECK(length(description)<=500),
 status TEXT NOT NULL DEFAULT 'active' CHECK(status IN('active','retired')),
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 CHECK((kind='standard' AND client_id IS NULL AND code IN('BASIC','STANDARD','PREMIUM')) OR (kind='custom' AND code GLOB 'CUSTOM-*'))
);
CREATE TRIGGER IF NOT EXISTS saas_plan_no_delete BEFORE DELETE ON saas_plans BEGIN SELECT RAISE(ABORT,'SAAS_RETIRE_INSTEAD'); END;
CREATE TRIGGER IF NOT EXISTS saas_plan_identity_immutable BEFORE UPDATE OF code,kind,client_id ON saas_plans BEGIN SELECT RAISE(ABORT,'SAAS_PLAN_IDENTITY_IMMUTABLE'); END;
INSERT INTO saas_plans(code,name,kind,tier_rank,description) VALUES
('BASIC','Basic','standard',1,'Core HR, attendance and leave for small teams.'),
('STANDARD','Standard','standard',2,'Adds HR operations, documents, reports and payroll.'),
('PREMIUM','Premium','standard',3,'Full suite including advanced and AI capabilities.')
ON CONFLICT(code) DO NOTHING;

-- Template defaults prefill new versions. Editing a template never changes existing subscriptions.
CREATE TABLE IF NOT EXISTS saas_plan_template_features (
 plan_code TEXT NOT NULL REFERENCES saas_plans(code) ON DELETE RESTRICT,
 feature_key TEXT NOT NULL REFERENCES saas_features(feature_key) ON DELETE RESTRICT,
 PRIMARY KEY(plan_code,feature_key)
);
INSERT INTO saas_plan_template_features(plan_code,feature_key)
 SELECT p.code,f.feature_key FROM saas_plans p JOIN saas_features f ON f.recommended_tier<=p.tier_rank WHERE p.kind='standard' AND f.status IN('available','beta')
 ON CONFLICT DO NOTHING;

-- Published versions are immutable commercial snapshots.
CREATE TABLE IF NOT EXISTS saas_plan_versions (
 id TEXT PRIMARY KEY NOT NULL,
 plan_code TEXT NOT NULL REFERENCES saas_plans(code) ON DELETE RESTRICT,
 version INTEGER NOT NULL CHECK(typeof(version)='integer' AND version>0),
 price_minor INTEGER NOT NULL CHECK(typeof(price_minor)='integer' AND price_minor BETWEEN 0 AND 100000000000),
 currency TEXT NOT NULL DEFAULT 'INR' CHECK(currency='INR'),
 pricing_mode TEXT NOT NULL CHECK(pricing_mode IN('per_company','per_employee')),
 billing_months INTEGER NOT NULL CHECK(billing_months IN(1,3,6,12)),
 employee_limit INTEGER NOT NULL CHECK(typeof(employee_limit)='integer' AND employee_limit BETWEEN 1 AND 1000000),
 storage_bytes INTEGER NOT NULL CHECK(typeof(storage_bytes)='integer' AND storage_bytes BETWEEN 0 AND 1099511627776000),
 trial_days INTEGER NOT NULL DEFAULT 0 CHECK(trial_days BETWEEN 0 AND 90),
 status TEXT NOT NULL DEFAULT 'published' CHECK(status IN('published','retired')),
 notes TEXT NOT NULL DEFAULT '' CHECK(length(notes)<=500),
 created_by TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 UNIQUE(plan_code,version)
);
CREATE TRIGGER IF NOT EXISTS saas_plan_version_immutable BEFORE UPDATE OF plan_code,version,price_minor,currency,pricing_mode,billing_months,employee_limit,storage_bytes,trial_days,created_by,created_at ON saas_plan_versions
BEGIN SELECT RAISE(ABORT,'SAAS_USE_NEW_PLAN_VERSION'); END;
CREATE TRIGGER IF NOT EXISTS saas_plan_version_status_guard BEFORE UPDATE OF status ON saas_plan_versions WHEN OLD.status='retired' AND NEW.status<>'retired' BEGIN SELECT RAISE(ABORT,'SAAS_RETIRED_VERSION_FINAL'); END;
CREATE TRIGGER IF NOT EXISTS saas_plan_version_no_delete BEFORE DELETE ON saas_plan_versions BEGIN SELECT RAISE(ABORT,'SAAS_RETIRE_INSTEAD'); END;

CREATE TABLE IF NOT EXISTS saas_plan_version_features (
 plan_version_id TEXT NOT NULL REFERENCES saas_plan_versions(id) ON DELETE RESTRICT,
 feature_key TEXT NOT NULL REFERENCES saas_features(feature_key) ON DELETE RESTRICT,
 PRIMARY KEY(plan_version_id,feature_key)
);
CREATE TRIGGER IF NOT EXISTS saas_version_features_no_update BEFORE UPDATE ON saas_plan_version_features BEGIN SELECT RAISE(ABORT,'SAAS_USE_NEW_PLAN_VERSION'); END;
CREATE TRIGGER IF NOT EXISTS saas_version_features_no_delete BEFORE DELETE ON saas_plan_version_features BEGIN SELECT RAISE(ABORT,'SAAS_USE_NEW_PLAN_VERSION'); END;


CREATE TABLE IF NOT EXISTS saas_client_branding (
 client_id TEXT PRIMARY KEY NOT NULL REFERENCES saas_clients(id) ON DELETE RESTRICT,
 brand_name TEXT NOT NULL CHECK(length(trim(brand_name)) BETWEEN 1 AND 120),
 primary_color TEXT NOT NULL DEFAULT '#826324' CHECK(length(primary_color)=7 AND substr(primary_color,1,1)='#' AND lower(substr(primary_color,2)) NOT GLOB '*[^0-9a-f]*'),
 accent_color TEXT NOT NULL DEFAULT '#252521' CHECK(length(accent_color)=7 AND substr(accent_color,1,1)='#' AND lower(substr(accent_color,2)) NOT GLOB '*[^0-9a-f]*'),
 logo_key TEXT CHECK(logo_key IS NULL OR logo_key GLOB 'branding/*'),
 logo_sha256 TEXT CHECK(logo_sha256 IS NULL OR length(logo_sha256)=64),
 logo_content_type TEXT CHECK(logo_content_type IS NULL OR logo_content_type IN('image/png','image/jpeg','image/webp')),
 logo_bytes INTEGER CHECK(logo_bytes IS NULL OR logo_bytes BETWEEN 1 AND 524288),
 updated_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 CHECK((logo_key IS NULL)=(logo_sha256 IS NULL) AND (logo_key IS NULL)=(logo_content_type IS NULL) AND (logo_key IS NULL)=(logo_bytes IS NULL))
);

-- Client administrator invitations. Only a SHA-256 of the token is stored; HR redeems via signed API.
CREATE TABLE IF NOT EXISTS saas_invitations (
 id TEXT PRIMARY KEY NOT NULL,
 client_id TEXT NOT NULL REFERENCES saas_clients(id) ON DELETE RESTRICT,
 email TEXT NOT NULL COLLATE NOCASE CHECK(length(email) BETWEEN 3 AND 254 AND email LIKE '%_@_%'),
 full_name TEXT NOT NULL CHECK(length(trim(full_name)) BETWEEN 2 AND 120),
 role TEXT NOT NULL CHECK(role IN('client_admin','hr_admin')),
 token_hash TEXT NOT NULL UNIQUE CHECK(length(token_hash)=64),
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','accepted','revoked')),
 expires_at TEXT NOT NULL,
 hr_user_ref TEXT,
 created_by TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 accepted_at TEXT,
 revoked_at TEXT,
 CHECK(status<>'accepted' OR (accepted_at IS NOT NULL AND hr_user_ref IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS saas_invitation_open ON saas_invitations(client_id,email) WHERE status IN('pending','accepted');
CREATE TRIGGER IF NOT EXISTS saas_invitation_state_guard BEFORE UPDATE OF status ON saas_invitations WHEN OLD.status<>NEW.status AND NOT (
 (OLD.status='pending' AND NEW.status IN('accepted','revoked')) OR (OLD.status='accepted' AND NEW.status='revoked')
) BEGIN SELECT RAISE(ABORT,'SAAS_INVALID_INVITATION_STATE'); END;
CREATE TRIGGER IF NOT EXISTS saas_invitation_identity_immutable BEFORE UPDATE OF client_id,email,role,token_hash,created_by,created_at ON saas_invitations BEGIN SELECT RAISE(ABORT,'SAAS_INVITATION_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS saas_invitation_no_delete BEFORE DELETE ON saas_invitations BEGIN SELECT RAISE(ABORT,'SAAS_REVOKE_INSTEAD'); END;

-- ---------------------------------------------------------------- subscriptions and billing
CREATE TABLE IF NOT EXISTS saas_subscriptions (
 id TEXT PRIMARY KEY NOT NULL,
 client_id TEXT NOT NULL REFERENCES saas_clients(id) ON DELETE RESTRICT,
 plan_version_id TEXT NOT NULL REFERENCES saas_plan_versions(id) ON DELETE RESTRICT,
 status TEXT NOT NULL CHECK(status IN('trial','active','suspended','expired','superseded','cancelled')),
 term_start TEXT NOT NULL CHECK(julianday(term_start) IS NOT NULL),
 term_end TEXT NOT NULL CHECK(julianday(term_end)>julianday(term_start)),
 grace_days INTEGER NOT NULL DEFAULT 7 CHECK(grace_days BETWEEN 0 AND 30),
 licensed_employees INTEGER NOT NULL CHECK(typeof(licensed_employees)='integer' AND licensed_employees BETWEEN 1 AND 1000000),
 billing_months INTEGER NOT NULL CHECK(billing_months IN(1,3,6,12)),
 pricing_mode TEXT NOT NULL CHECK(pricing_mode IN('per_company','per_employee')),
 unit_price_minor INTEGER NOT NULL CHECK(unit_price_minor>=0),
 base_amount_minor INTEGER NOT NULL CHECK(base_amount_minor>=0),
 addons_amount_minor INTEGER NOT NULL DEFAULT 0 CHECK(addons_amount_minor>=0),
 discount_minor INTEGER NOT NULL DEFAULT 0 CHECK(discount_minor>=0),
 total_amount_minor INTEGER NOT NULL CHECK(total_amount_minor=base_amount_minor+addons_amount_minor-discount_minor AND total_amount_minor>=0),
 currency TEXT NOT NULL DEFAULT 'INR' CHECK(currency='INR'),
 auto_renew INTEGER NOT NULL DEFAULT 0 CHECK(auto_renew IN(0,1)),
 renewed_from TEXT REFERENCES saas_subscriptions(id) ON DELETE RESTRICT,
 status_reason TEXT NOT NULL DEFAULT '' CHECK(length(status_reason)<=300),
 created_by TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- Exactly one current (trial/active/suspended) subscription per client.
CREATE UNIQUE INDEX IF NOT EXISTS saas_subscription_current ON saas_subscriptions(client_id) WHERE status IN('trial','active','suspended');
CREATE INDEX IF NOT EXISTS saas_subscription_expiry ON saas_subscriptions(status,term_end);
CREATE TRIGGER IF NOT EXISTS saas_subscription_terms_immutable BEFORE UPDATE OF client_id,plan_version_id,term_start,billing_months,pricing_mode,unit_price_minor,base_amount_minor,discount_minor,currency,renewed_from,created_by,created_at ON saas_subscriptions
BEGIN SELECT RAISE(ABORT,'SAAS_SUBSCRIPTION_TERMS_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS saas_subscription_state_guard BEFORE UPDATE OF status ON saas_subscriptions WHEN OLD.status<>NEW.status AND NOT (
 (OLD.status IN('trial','active') AND NEW.status IN('suspended','expired','superseded','cancelled')) OR
 (OLD.status='trial' AND NEW.status='active') OR
 (OLD.status='suspended' AND NEW.status IN('active','trial','expired','superseded','cancelled'))
) BEGIN SELECT RAISE(ABORT,'SAAS_INVALID_SUBSCRIPTION_STATE'); END;
CREATE TRIGGER IF NOT EXISTS saas_subscription_no_delete BEFORE DELETE ON saas_subscriptions BEGIN SELECT RAISE(ABORT,'SAAS_SUBSCRIPTION_HISTORY_REQUIRED'); END;
-- Only published versions may be sold; custom plans only to their own client.
CREATE TRIGGER IF NOT EXISTS saas_subscription_plan_guard BEFORE INSERT ON saas_subscriptions BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM saas_plan_versions v JOIN saas_plans p ON p.code=v.plan_code WHERE v.id=NEW.plan_version_id AND v.status='published' AND p.status='active' AND (p.client_id IS NULL OR p.client_id=NEW.client_id)) THEN RAISE(ABORT,'SAAS_PLAN_NOT_SELLABLE') END;
 SELECT CASE WHEN NEW.status NOT IN('trial','active') THEN RAISE(ABORT,'SAAS_INVALID_SUBSCRIPTION_STATE') END;
END;

CREATE TABLE IF NOT EXISTS saas_payments (
 id TEXT PRIMARY KEY NOT NULL,
 subscription_id TEXT NOT NULL REFERENCES saas_subscriptions(id) ON DELETE RESTRICT,
 amount_minor INTEGER NOT NULL CHECK(typeof(amount_minor)='integer' AND amount_minor>0),
 method TEXT NOT NULL CHECK(method IN('bank_transfer','upi','cheque','card','cash','other','online')),
 channel TEXT NOT NULL DEFAULT 'manual' CHECK(channel IN('manual','gateway')),
 payment_request_id TEXT,
 gateway TEXT,
 gateway_payment_id TEXT,
 reference TEXT NOT NULL CHECK(length(trim(reference)) BETWEEN 1 AND 120),
 received_at TEXT NOT NULL CHECK(julianday(received_at) IS NOT NULL),
 recorded_by TEXT NOT NULL,
 recorded_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 UNIQUE(subscription_id,reference),
 CHECK((channel='manual' AND gateway IS NULL AND gateway_payment_id IS NULL) OR (channel='gateway' AND gateway IS NOT NULL AND gateway_payment_id IS NOT NULL AND payment_request_id IS NOT NULL))
);
-- A gateway payment can be recorded at most once, whatever the webhook retry pattern.
CREATE UNIQUE INDEX IF NOT EXISTS saas_payment_gateway_once ON saas_payments(gateway,gateway_payment_id) WHERE channel='gateway';
CREATE TRIGGER IF NOT EXISTS saas_payment_no_update BEFORE UPDATE ON saas_payments BEGIN SELECT RAISE(ABORT,'SAAS_PAYMENTS_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS saas_payment_no_delete BEFORE DELETE ON saas_payments BEGIN SELECT RAISE(ABORT,'SAAS_PAYMENTS_APPEND_ONLY'); END;

-- ---------------------------------------------------------------- client configuration
-- Paid add-ons: a module (feature), extra employee seats, or extra storage.
CREATE TABLE IF NOT EXISTS saas_client_addons (
 id TEXT PRIMARY KEY NOT NULL,
 client_id TEXT NOT NULL REFERENCES saas_clients(id) ON DELETE RESTRICT,
 addon_type TEXT NOT NULL CHECK(addon_type IN('feature','employees','storage')),
 feature_key TEXT REFERENCES saas_features(feature_key) ON DELETE RESTRICT,
 quantity INTEGER NOT NULL DEFAULT 1 CHECK(typeof(quantity)='integer' AND quantity>0),
 price_minor INTEGER NOT NULL CHECK(typeof(price_minor)='integer' AND price_minor>=0),
 starts_at TEXT NOT NULL CHECK(julianday(starts_at) IS NOT NULL),
 ends_at TEXT NOT NULL CHECK(julianday(ends_at)>julianday(starts_at)),
 status TEXT NOT NULL DEFAULT 'active' CHECK(status IN('active','revoked')),
 note TEXT NOT NULL DEFAULT '' CHECK(length(note)<=300),
 created_by TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 revoked_at TEXT,
 CHECK((addon_type='feature' AND feature_key IS NOT NULL AND quantity=1) OR (addon_type<>'feature' AND feature_key IS NULL))
);
CREATE INDEX IF NOT EXISTS saas_addon_client ON saas_client_addons(client_id,status,ends_at);
CREATE TRIGGER IF NOT EXISTS saas_addon_terms_immutable BEFORE UPDATE OF client_id,addon_type,feature_key,quantity,price_minor,starts_at,ends_at,created_by,created_at ON saas_client_addons BEGIN SELECT RAISE(ABORT,'SAAS_ADDON_TERMS_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS saas_addon_state_guard BEFORE UPDATE OF status ON saas_client_addons WHEN OLD.status='revoked' AND NEW.status<>'revoked' BEGIN SELECT RAISE(ABORT,'SAAS_ADDON_REVOKED_FINAL'); END;
CREATE TRIGGER IF NOT EXISTS saas_addon_no_delete BEFORE DELETE ON saas_client_addons BEGIN SELECT RAISE(ABORT,'SAAS_REVOKE_INSTEAD'); END;
CREATE TRIGGER IF NOT EXISTS saas_addon_feature_guard BEFORE INSERT ON saas_client_addons WHEN NEW.addon_type='feature' BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM saas_features WHERE feature_key=NEW.feature_key AND addon_eligible=1 AND status IN('available','beta')) THEN RAISE(ABORT,'SAAS_FEATURE_NOT_ADDON_ELIGIBLE') END;
END;

-- Per-client overrides: enabled=0 switches off an entitled feature; enabled=1 grants a complimentary feature.
CREATE TABLE IF NOT EXISTS saas_client_feature_overrides (
 client_id TEXT NOT NULL REFERENCES saas_clients(id) ON DELETE RESTRICT,
 feature_key TEXT NOT NULL REFERENCES saas_features(feature_key) ON DELETE RESTRICT,
 enabled INTEGER NOT NULL CHECK(enabled IN(0,1)),
 reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 3 AND 300),
 updated_by TEXT NOT NULL,
 updated_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 PRIMARY KEY(client_id,feature_key)
);

-- Usage reported by HR (employees, storage) plus SaaS-owned branding bytes.
CREATE TABLE IF NOT EXISTS saas_client_usage (
 client_id TEXT PRIMARY KEY NOT NULL REFERENCES saas_clients(id) ON DELETE RESTRICT,
 active_employees INTEGER NOT NULL DEFAULT 0 CHECK(active_employees>=0),
 storage_used_bytes INTEGER NOT NULL DEFAULT 0 CHECK(storage_used_bytes>=0),
 breakdown_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(breakdown_json)),
 reported_at TEXT NOT NULL,
 hr_sequence INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS saas_usage_history (
 client_id TEXT NOT NULL REFERENCES saas_clients(id) ON DELETE RESTRICT,
 reported_at TEXT NOT NULL,
 active_employees INTEGER NOT NULL,
 storage_used_bytes INTEGER NOT NULL,
 PRIMARY KEY(client_id,reported_at)
);

-- ---------------------------------------------------------------- audit and integration
CREATE TABLE IF NOT EXISTS saas_audit_log (
 id TEXT PRIMARY KEY NOT NULL,
 at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 actor_type TEXT NOT NULL CHECK(actor_type IN('admin','system','hr','anonymous')),
 actor_id TEXT NOT NULL CHECK(length(actor_id) BETWEEN 1 AND 128),
 action TEXT NOT NULL CHECK(length(action) BETWEEN 3 AND 80),
 target_type TEXT NOT NULL DEFAULT '' CHECK(length(target_type)<=40),
 target_id TEXT NOT NULL DEFAULT '' CHECK(length(target_id)<=128),
 client_id TEXT,
 outcome TEXT NOT NULL DEFAULT 'success' CHECK(outcome IN('success','denied','failure')),
 ip_hash TEXT,
 details_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details_json) AND length(details_json)<=8192)
);
CREATE INDEX IF NOT EXISTS saas_audit_time ON saas_audit_log(at);
CREATE INDEX IF NOT EXISTS saas_audit_client ON saas_audit_log(client_id,at);
CREATE INDEX IF NOT EXISTS saas_audit_actor ON saas_audit_log(actor_id,at);
CREATE TRIGGER IF NOT EXISTS saas_audit_no_update BEFORE UPDATE ON saas_audit_log BEGIN SELECT RAISE(ABORT,'SAAS_AUDIT_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS saas_audit_no_delete BEFORE DELETE ON saas_audit_log BEGIN SELECT RAISE(ABORT,'SAAS_AUDIT_APPEND_ONLY'); END;

-- Replay protection for signed HR requests (5-minute window; expired rows pruned by cron).
CREATE TABLE IF NOT EXISTS saas_integration_nonces (
 nonce TEXT PRIMARY KEY NOT NULL CHECK(length(nonce) BETWEEN 16 AND 64),
 seen_at INTEGER NOT NULL
);
-- Transactional outbox: entitlement changes are pushed to HR with retries; HR may also pull.
CREATE TABLE IF NOT EXISTS saas_hr_outbox (
 id TEXT PRIMARY KEY NOT NULL,
 client_id TEXT NOT NULL REFERENCES saas_clients(id) ON DELETE RESTRICT,
 event_type TEXT NOT NULL CHECK(event_type IN('entitlements.updated')),
 client_revision INTEGER NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','delivered','failed','superseded')),
 attempts INTEGER NOT NULL DEFAULT 0,
 next_attempt_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 last_error TEXT NOT NULL DEFAULT '' CHECK(length(last_error)<=300),
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS saas_outbox_due ON saas_hr_outbox(status,next_attempt_at);

-- ---------------------------------------------------------------- cross-table guards
-- Feature snapshots can only be written in the same batch that creates the version (no subscription yet).
CREATE TRIGGER IF NOT EXISTS saas_version_features_frozen_insert BEFORE INSERT ON saas_plan_version_features
 WHEN EXISTS(SELECT 1 FROM saas_subscriptions WHERE plan_version_id=NEW.plan_version_id)
BEGIN SELECT RAISE(ABORT,'SAAS_USE_NEW_PLAN_VERSION'); END;
-- Activation requires a valid current subscription and an accepted client administrator.
CREATE TRIGGER IF NOT EXISTS saas_client_activation_guard BEFORE UPDATE OF lifecycle ON saas_clients WHEN NEW.lifecycle='active' AND OLD.lifecycle<>'active' BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM saas_subscriptions s WHERE s.client_id=NEW.id AND s.status IN('trial','active') AND julianday(s.term_end)>julianday('now')) THEN RAISE(ABORT,'SAAS_ACTIVE_SUBSCRIPTION_REQUIRED') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM saas_invitations i WHERE i.client_id=NEW.id AND i.role='client_admin' AND i.status='accepted') THEN RAISE(ABORT,'SAAS_CLIENT_ADMIN_REQUIRED') END;
END;
-- Licensed seats can never drop below the active employees last reported by HR.
CREATE TRIGGER IF NOT EXISTS saas_subscription_seat_guard BEFORE UPDATE OF licensed_employees ON saas_subscriptions WHEN NEW.licensed_employees < COALESCE((SELECT active_employees FROM saas_client_usage WHERE client_id=NEW.client_id),0)
BEGIN SELECT RAISE(ABORT,'SAAS_SEATS_BELOW_ACTIVE_EMPLOYEES'); END;
