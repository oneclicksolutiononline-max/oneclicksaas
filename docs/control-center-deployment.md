# Control Center: deployment and operations

The Control Center lives at `https://saas.oneclicksolution.online/control/`, with its API at `/api/v1/*` and the HR integration at `/api/hr/v1/*`. It ships inside the existing `oneclicksaas` Worker. While its release flags are off, the Worker behaves exactly as it does today.

> Every production step below (secrets, migration, deploy) requires explicit owner approval, per CLAUDE.md.

## 1. Prerequisites

- **Node.js ≥ 22.18.** The `cf` CLI cannot load `cloudflare.config.ts` on 22.14.
- `npm ci && npm test && npm run build` must pass. There are 61 tests, all run on synthetic data.

## 2. Local verification (no Cloudflare access)

```
npm run control:local      # builds, then serves http://localhost:8788/control/
```

This runs the real Worker against in-memory SQLite and R2, seeded with synthetic clients. The console prints the synthetic sign-in, the TOTP secret, and the current code. Nothing is sent to Cloudflare.

Locally, every external service is replaced by a synthetic stand-in (`scripts/local-fakes.mjs`): Resend accepts mail and posts a signed "delivered" webhook back, the **test** payment gateway offers a simulated checkout, and a fake legacy Supabase serves the legacy modules. Nothing leaves the machine.

## 3. Secrets (set with the CLI, never committed)

| Name | Value | Purpose |
|---|---|---|
| `SAAS_ENCRYPTION_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`) | Encrypts TOTP secrets at rest and keys the IP/rate-limit hashes. **Do not rotate casually:** a new key invalidates every enrolled authenticator, so staff would have to re-enrol after a reset. |
| `SAAS_BOOTSTRAP_TOKEN` | ≥ 32 random characters | One-time creation of the first Super Admin. Delete it after bootstrap. |
| `HR_INTEGRATION_SECRET` | ≥ 32 random characters, the same value on the HR Worker | HMAC for the signed HR integration. See `docs/hr-integration-contract.md`. |
| `HR_INTEGRATION_SECRET_PREVIOUS` | optional | Only during key rotation. |
| `RESEND_API_KEY` | Resend API key with "sending access" for the verified domain only | Invitation email. Set **only after owner approval** of Resend activation. |
| `RESEND_WEBHOOK_SECRET` | `whsec_…` from the Resend webhook | Verifies delivery-status webhooks (Svix signatures). |
| `SUPABASE_BRIDGE_PASSWORD` | the bridge account's password | Legacy modules bridge (see §5b). |
| `SUPABASE_BRIDGE_TOTP_SECRET` | the bridge account's base32 TOTP secret | Lets the Worker reach MFA level `aal2` as the bridge account. |

```
npx wrangler secret put SAAS_ENCRYPTION_KEY       # or the equivalent cf command
npx wrangler secret put SAAS_BOOTSTRAP_TOKEN
npx wrangler secret put HR_INTEGRATION_SECRET
```

## 4. Variables (release flags)

| Name | Value | Effect |
|---|---|---|
| `CONTROL_ENABLED` | `"true"` | Enables `/api/v1/*` and the cron job. With any other value, the API returns 503 `DISABLED` and the cron does nothing. |
| `HR_INTEGRATION_ENABLED` | `"true"` | Enables `/api/hr/v1/*` and the outbox push. Otherwise these return 503 or are skipped. |
| `HR_INTEGRATION_URL` | `https://<hr-host>/api/integration/v1/saas-events` | The push target. It can be replaced by an `HR_SERVICE` service binding. |
| `HR_INVITE_URL` | `https://hr.oneclicksolution.online/invite` | The base URL for client admin invite links; the token is appended as `#token=…`. |
| `UNIFIED_LOGIN` | `"true"` | One login: `/` and `/index.html` redirect to `/control/`, and the legacy `/api/session` returns 410. Turn on only after the import (§5a) and staff onboarding are done. |
| `EMAIL_PROVIDER` | `"resend"` | Switches invitation email on. Needs `RESEND_API_KEY` and `EMAIL_FROM`. Without it, invitations return a one-time link to share manually (the current behaviour). |
| `EMAIL_FROM` | `ONE CLICK HR <invites@oneclicksolution.online>` | Sender. The domain must be verified in Resend (SPF/DKIM DNS records). |
| `EMAIL_REPLY_TO` | optional support address | Reply-To header. |
| `PAYMENT_GATEWAY` | unset | **No live gateway is selected.** The only built-in adapter is `test`, which works only with `CONTROL_ORIGIN_OVERRIDE` (local). A real gateway needs an owner decision and a new adapter. |
| `COMPANY_DOCUMENTS_QUOTA_MB` | optional, default `500` | Per-company storage quota for Company documents, in MB. Archived documents still count because their files are retained. Uploads beyond it return 413 `QUOTA_EXCEEDED`. |
| `LEGACY_BRIDGE_ENABLED` | `"true"` | Serves the legacy-only modules (invoices & billing, support, platform) inside the Control Center. |
| `SUPABASE_URL` / `SUPABASE_ANON_KEY` / `SUPABASE_BRIDGE_EMAIL` | legacy project URL, publishable key, bridge account email | Bridge connection. No service-role key is ever used. |

`CONTROL_ORIGIN_OVERRIDE` exists **only** for the local server. Never set it in production, because it relaxes the Origin (CSRF) check.

## 5. Database migration (remote D1 `oneclick-saas-db`)

`cloudflare/migrations/0002_control_plane.sql` creates only new `saas_*` tables, triggers and views:

- It does not alter or drop existing tables.
- It is idempotent (`IF NOT EXISTS` / `INSERT OR IGNORE`).
- It seeds the feature catalogue and the BASIC, STANDARD and PREMIUM plan shells. It seeds no prices and no admins.

```
npx wrangler d1 execute oneclick-saas-db --remote --file cloudflare/migrations/0002_control_plane.sql
```

Then apply `cloudflare/migrations/0003_unified_platform.sql` the same way. It adds company-code history, the email outbox and events, payment requests and events, the legacy map and the bridge session table. It is additive and idempotent too.

Then apply `cloudflare/migrations/0004_support_tickets.sql`. It creates `saas_tickets` for the Support tickets module, which now runs on D1 instead of Supabase. It is additive and idempotent, and tickets can never be deleted (a trigger blocks it, as in the legacy module).

Then apply `cloudflare/migrations/0005_company_documents.sql`. It creates `saas_documents` for the Company documents module, which now runs on D1 (metadata) and the R2 bucket `oneclick-saas-files` (files, under `company-documents/<client_id>/<document_id>`) instead of Supabase. It is additive and idempotent. Triggers block deletes, keep each document's company, file and R2 key fixed, and allow only the legacy status flow (pending → uploaded → archived). The Worker needs the existing `FILES` R2 binding.

Take a backup first (`wrangler d1 export oneclick-saas-db --remote --output backup.sql`), and run the statements against a preview or staging database before production. (A read-only check on 2026-12-05 showed neither migration has been applied remotely yet.)

### 5a. One-time import of legacy companies (owner approval required)

```
node scripts/import-legacy.mjs --from export.json --plan-map plan-map.json --out legacy-import.sql
```

- The script **never writes to any database.** It produces `legacy-import.sql` and a report, and it dry-runs the SQL against a local in-memory copy of the D1 schema.
- Each legacy company becomes a client with the same UUID and code. Branding and a `saas_legacy_map` row come with it.
- By default, the legacy `admin_account_email` is recorded as an accepted `client_admin`. Use `--no-admins` to re-invite instead.
- Subscriptions are imported only through an explicit `plan-map.json` (legacy plan → Control Center plan version). That map is a commercial decision; nothing is guessed.
- Legacy staff accounts cannot be migrated (passwords and MFA); the report lists them for re-invitation from **Staff & roles**.
- **Support tickets:** after the company import, run `node scripts/import-legacy-tickets.mjs --from export.json --out legacy-tickets.sql` (or `--fetch`). It keeps each ticket's id, dates, priority and status, skips tickets whose company was not imported, and dry-runs both imports together. Until it is applied, legacy tickets stay readable in Supabase but no longer appear in the Control Center.
- **Company documents:** after the company import, run `node scripts/import-legacy-documents.mjs --from export.json --files <downloaded-files-dir>` (or `--fetch`, which only reads from Supabase). It writes to a new, empty `legacy-documents-staging/` folder (git-ignored): `documents.sql`, `r2-upload.sh`, `report.json` and the checked files. It never writes to D1, R2 or Supabase. Each file's size and real type are checked against its record and a SHA-256 is computed. Pending uploads, missing or mismatched files and documents of companies that were not imported are skipped and listed in the report. Archived records without a file are kept as metadata only. Companies over the quota are flagged. Apply in this order, after approval: run `r2-upload.sh` (uploads the files to `oneclick-saas-files` with `wrangler r2 object put --remote`), then `wrangler d1 execute … --remote --file legacy-documents-staging/documents.sql`, then compare counts with the report and test a few downloads. Delete the staging folder afterwards; it holds company files. Legacy documents stay untouched in Supabase.
- Review the SQL and report, then apply them to production with `wrangler d1 execute … --remote --file legacy-import.sql` only after approval.

### 5b. Legacy modules bridge

1. In the legacy Supabase project, create a dedicated Super Admin user (for example `bridge@oneclicksolution.online`), enrol a TOTP factor, and keep the base32 secret.
2. Set the bridge secrets and variables (§3, §4) and `LEGACY_BRIDGE_ENABLED=true`.
3. The Worker signs in as that account, steps up to `aal2`, and stores the tokens AES-GCM encrypted in `saas_bridge_session`. Browsers never talk to Supabase. Staff permissions are checked in the Control Center, and Supabase RLS and RPC checks still apply. Every write is audited as `legacy.<module>.<action>`.

### 5c. Invitation email (Resend), after owner approval

1. Verify the sending domain in Resend (DNS SPF and DKIM records).
2. Create an API key limited to sending, and a webhook to `https://saas.oneclicksolution.online/api/email/v1/webhooks/resend` for the `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained` and `email.failed` events.
3. Set `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, `EMAIL_FROM` and `EMAIL_PROVIDER=resend`. The **Integrations** page shows the status.

Email bodies are stored encrypted until they are sent, and then deleted. Sending retries with backoff (1, 5, 15, 60 and 240 minutes), and a bounce or failure shows on the client's Administrators tab with a clear reason.

## 6. Cron trigger

Add a cron trigger for the Worker, for example every 15 minutes (`*/15 * * * *`), in `cloudflare.config.ts` or the dashboard. Each run:

- expires subscriptions after their grace period and applies opt-in auto-renewals,
- delivers pending HR pushes with backoff,
- sends queued invitation emails and expires stale online payment links, and
- prunes old nonces, sessions and rate-limit rows.

## 7. Deploy and bootstrap

1. Deploy with the flags **off**, and confirm the existing site and `/api/*` still behave the same.
2. Set `CONTROL_ENABLED=true` and redeploy.
3. Create the first Super Admin once. The headers satisfy the CSRF guard.

   ```
   curl -X POST https://saas.oneclicksolution.online/api/v1/auth/bootstrap \
     -H "Content-Type: application/json" -H "X-OC-Control: 1" \
     -H "Origin: https://saas.oneclicksolution.online" \
     -d '{"bootstrap_token":"<token>","email":"<owner email>","display_name":"<name>","password":"<12+ chars, 3 classes>"}'
   ```

   This works only while there are no admins. Afterwards it always returns 403.
4. Delete `SAAS_BOOTSTRAP_TOKEN`.
5. Sign in at `/control/`. TOTP enrolment (QR code) is mandatory on first sign-in.
6. Invite other staff from **Staff & roles**. Each new staff member gets a 72-hour setup link to share through a trusted channel. Staff email is not automated; only client administrator invitations are.
7. Publish prices under **Plans & pricing**. No plan can be sold until a priced version exists.
8. When the HR side has implemented the contract, set `HR_INTEGRATION_ENABLED=true` and check the **Integrations** page.

## 8. Rollback

Set `CONTROL_ENABLED`, `HR_INTEGRATION_ENABLED`, `UNIFIED_LOGIN`, `LEGACY_BRIDGE_ENABLED` and `EMAIL_PROVIDER` to anything other than their "on" values. With `UNIFIED_LOGIN` off, the legacy sign-in at `/` works again unchanged. The Control Center and integration go dark immediately. The `saas_*` tables are inert and can stay.

## 9. Security notes

- Sessions use the `__Host-oc_ctl` cookie (HttpOnly, Secure, SameSite=Strict), with a 30-minute idle timeout and a 12-hour absolute limit. Only the SHA-256 hash of the session token is stored.
- An account locks for 15 minutes after 5 failed sign-ins. Sign-in, MFA, bootstrap and setup are rate-limited.
- The last active Super Admin cannot be disabled or demoted; a database trigger enforces this.
- The audit log is append-only (triggers block UPDATE and DELETE), and so are payments.
- Online payments: card and bank details are entered only on the gateway's hosted page and never reach ONE CLICK. Webhooks are signature-verified. Duplicate events, second charges and amount mismatches are never booked twice; they go to review.
- The CSP on `/control/` blocks inline script and style. Logos are served from R2 under a sandboxed CSP.
- Company documents are never public. The Worker streams each download only after checking the staff member's permissions (`documents.view`; GST, Udyam, PAN, tax and registration documents need `documents.sensitive`, which only Super Admins have, as in the legacy RLS policy). Responses are attachments with `nosniff`, a sandboxed CSP and `no-store`, and every upload, archive and download is audited.
