-- Internal onboarding queue only. Does not create active subscriptions, auth users, or HR access.
CREATE TABLE IF NOT EXISTS cf_onboarding_drafts (
 id TEXT PRIMARY KEY NOT NULL,
 company_name TEXT NOT NULL CHECK(length(trim(company_name))>0),
 company_code TEXT UNIQUE CHECK(company_code IS NULL OR (length(company_code) BETWEEN 3 AND 32 AND company_code=upper(company_code) AND company_code NOT GLOB '*[^A-Z0-9_-]*' AND substr(company_code,1,1) GLOB '[A-Z0-9]')),
 onboarding_order INTEGER NOT NULL UNIQUE CHECK(onboarding_order>0),
 state TEXT NOT NULL DEFAULT 'draft' CHECK(state='draft'),
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO cf_onboarding_drafts(id,company_name,onboarding_order) VALUES('oneclick-first-tenant','ONE CLICK SOLUTION',1) ON CONFLICT(id) DO NOTHING;
