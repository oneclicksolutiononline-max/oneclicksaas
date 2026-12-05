# Control Center: deployment and operations

The Control Center lives at `https://saas.oneclicksolution.online/control/`, with its API at `/api/v1/*` and the HR integration at `/api/hr/v1/*`. It ships inside the existing `oneclicksaas` Worker. While its release flags are off, the Worker behaves exactly as it does today.

> Every production step below (secrets, migration, deploy) requires explicit owner approval, per CLAUDE.md.

## 1. Prerequisites

- **Node.js ≥ 22.18.** The `cf` CLI cannot load `cloudflare.config.ts` on 22.14.
- `npm ci && npm test && npm run build` must pass. There are 45 tests, all run on synthetic data.

## 2. Local verification (no Cloudflare access)

```
npm run control:local      # builds, then serves http://localhost:8788/control/
```

This runs the real Worker against in-memory SQLite and R2, seeded with synthetic clients. The console prints the synthetic sign-in, the TOTP secret, and the current code. Nothing is sent to Cloudflare.

## 3. Secrets (set with the CLI, never committed)

| Name | Value | Purpose |
|---|---|---|
| `SAAS_ENCRYPTION_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`) | Encrypts TOTP secrets at rest and keys the IP/rate-limit hashes. **Do not rotate casually:** a new key invalidates every enrolled authenticator, so staff would have to re-enrol after a reset. |
| `SAAS_BOOTSTRAP_TOKEN` | ≥ 32 random characters | One-time creation of the first Super Admin. Delete it after bootstrap. |
| `HR_INTEGRATION_SECRET` | ≥ 32 random characters, the same value on the HR Worker | HMAC for the signed HR integration. See `docs/hr-integration-contract.md`. |
| `HR_INTEGRATION_SECRET_PREVIOUS` | optional | Only during key rotation. |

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

`CONTROL_ORIGIN_OVERRIDE` exists **only** for the local server. Never set it in production, because it relaxes the Origin (CSRF) check.

## 5. Database migration (remote D1 `oneclick-saas-db`)

`cloudflare/migrations/0002_control_plane.sql` creates only new `saas_*` tables, triggers and views:

- It does not alter or drop existing tables.
- It is idempotent (`IF NOT EXISTS` / `INSERT OR IGNORE`).
- It seeds the feature catalogue and the BASIC, STANDARD and PREMIUM plan shells. It seeds no prices and no admins.

```
npx wrangler d1 execute oneclick-saas-db --remote --file cloudflare/migrations/0002_control_plane.sql
```

Take a backup first (`wrangler d1 export oneclick-saas-db --remote --output backup.sql`), and run the statement against a preview or staging database before production.

## 6. Cron trigger

Add a cron trigger for the Worker, for example every 15 minutes (`*/15 * * * *`), in `cloudflare.config.ts` or the dashboard. Each run:

- expires subscriptions after their grace period and applies opt-in auto-renewals,
- delivers pending HR pushes with backoff, and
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
6. Invite other staff from **Staff & roles**. Each new staff member gets a 72-hour setup link to share through a trusted channel, because there is no email delivery yet.
7. Publish prices under **Plans & pricing**. No plan can be sold until a priced version exists.
8. When the HR side has implemented the contract, set `HR_INTEGRATION_ENABLED=true` and check the **HR integration** page.

## 8. Rollback

Set `CONTROL_ENABLED` and `HR_INTEGRATION_ENABLED` to anything other than `"true"`. The Control Center and integration go dark immediately. The `saas_*` tables are inert and can stay.

## 9. Security notes

- Sessions use the `__Host-oc_ctl` cookie (HttpOnly, Secure, SameSite=Strict), with a 30-minute idle timeout and a 12-hour absolute limit. Only the SHA-256 hash of the session token is stored.
- An account locks for 15 minutes after 5 failed sign-ins. Sign-in, MFA, bootstrap and setup are rate-limited.
- The last active Super Admin cannot be disabled or demoted; a database trigger enforces this.
- The audit log is append-only (triggers block UPDATE and DELETE), and so are payments.
- The CSP on `/control/` blocks inline script and style. Logos are served from R2 under a sandboxed CSP.
