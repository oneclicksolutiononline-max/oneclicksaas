# ONE CLICK SaaS ↔ ONE CLICK HR integration contract (v1)

Status: **implemented on the SaaS side** (branch `saas-control-center`). The HR side still has to build the items marked **HR must implement**.

## 1. Principles

- **Ownership:** SaaS owns clients, company codes, plans, subscriptions, feature entitlements, limits, branding and administrator invitations. HR owns employees, attendance, payroll and documents, and it *enforces* what SaaS grants.
- **Separate databases:** SaaS (`oneclick-saas-db`) and HR never share a database, and neither side reads the other's tables. Every exchange goes through the signed HTTP calls below.
- **Server to server only:** no browser ever calls these endpoints, and the shared secret never reaches a client device.
- **Fail closed:** if HR cannot get a valid snapshot, it must deny access to paid features and must not grant more than the last snapshot it verified.

## 2. Transport and authentication

Every request in both directions is an HTTPS `POST` with a JSON body, signed with HMAC-SHA256.

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `X-OC-Key-Id` | `v1` |
| `X-OC-Timestamp` | Unix seconds, 10 digits |
| `X-OC-Nonce` | 16–64 chars from `[A-Za-z0-9_-]`, random, used only once |
| `X-OC-Signature` | lowercase hex HMAC-SHA256 (64 chars) |

The canonical string is the following lines joined with `\n` (no trailing newline):

```
<audience>
<HTTP METHOD, uppercase>
<URL path only, no query string>
<X-OC-Timestamp>
<X-OC-Nonce>
<lowercase hex SHA-256 of the exact raw body bytes>
```

| Direction | Audience string |
|---|---|
| HR → SaaS | `oneclick-hr->oneclick-saas` |
| SaaS → HR | `oneclick-saas->oneclick-hr` |

Because the audience is part of the signed string, a signature made for one direction cannot be replayed in the other.

**Verification rules (the receiver must apply all of them):**

- Reject the request if the timestamp is more than 300 s away from the receiver's clock.
- Hash the raw body bytes *before* parsing the JSON.
- Compare signatures in constant time.
- Store each nonce for at least 10 minutes and reject any nonce seen before.
- Body size limit: 64 KiB.

**Shared secret:** one random value of at least 32 characters. It is stored as `HR_INTEGRATION_SECRET` on both Workers using `cf`/`wrangler secret put`. It must never be committed or logged.

**Key rotation:**
1. Set the new value as `HR_INTEGRATION_SECRET` and move the old one to `HR_INTEGRATION_SECRET_PREVIOUS` on the verifying side. Verifiers accept either value.
2. Switch the senders to the new value.
3. Delete `HR_INTEGRATION_SECRET_PREVIOUS`.

### Reference signer (JavaScript, Workers runtime)

```js
const enc = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function signedPost(url, payload, secret, audience = "oneclick-hr->oneclick-saas") {
  const body = enc.encode(JSON.stringify(payload));
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const bodyHash = hex(await crypto.subtle.digest("SHA-256", body));
  const msg = [audience, "POST", new URL(url).pathname, ts, nonce, bodyHash].join("\n");
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = hex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
  return fetch(url, { method: "POST", body, headers: {
    "Content-Type": "application/json", "X-OC-Key-Id": "v1", "X-OC-Timestamp": ts, "X-OC-Nonce": nonce, "X-OC-Signature": sig } });
}
```

### Error responses from SaaS

| Status | `code` | Meaning |
|---|---|---|
| 401 | `SIGNATURE_INVALID`, `SIGNATURE_EXPIRED`, `REPLAYED` | Authentication failed. Do not retry with the same nonce. |
| 503 | `INTEGRATION_DISABLED`, `INTEGRATION_UNCONFIGURED` | The release flag is off or the secret is missing. |
| 400 | `INVALID_INPUT`, `INVALID_JSON` | The payload is wrong. Fix it; do not retry as-is. |
| 413 | `BODY_TOO_LARGE` | The body is over 64 KiB. |
| 404 | (endpoint specific) | The client, invitation or logo was not found. |

### Company codes (changed in v1.1, additive)

- Codes are entered manually by the Super Admin and follow the same rule as HR's `hr_client_companies`: `^[A-Z0-9][A-Z0-9_-]{2,31}# ONE CLICK SaaS ↔ ONE CLICK HR integration contract (v1)

Status: **implemented on the SaaS side** (branch `saas-control-center`). The HR side still has to build the items marked **HR must implement**.

## 1. Principles

- **Ownership:** SaaS owns clients, company codes, plans, subscriptions, feature entitlements, limits, branding and administrator invitations. HR owns employees, attendance, payroll and documents, and it *enforces* what SaaS grants.
- **Separate databases:** SaaS (`oneclick-saas-db`) and HR never share a database, and neither side reads the other's tables. Every exchange goes through the signed HTTP calls below.
- **Server to server only:** no browser ever calls these endpoints, and the shared secret never reaches a client device.
- **Fail closed:** if HR cannot get a valid snapshot, it must deny access to paid features and must not grant more than the last snapshot it verified.

## 2. Transport and authentication

Every request in both directions is an HTTPS `POST` with a JSON body, signed with HMAC-SHA256.

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `X-OC-Key-Id` | `v1` |
| `X-OC-Timestamp` | Unix seconds, 10 digits |
| `X-OC-Nonce` | 16–64 chars from `[A-Za-z0-9_-]`, random, used only once |
| `X-OC-Signature` | lowercase hex HMAC-SHA256 (64 chars) |

The canonical string is the following lines joined with `\n` (no trailing newline):

```
<audience>
<HTTP METHOD, uppercase>
<URL path only, no query string>
<X-OC-Timestamp>
<X-OC-Nonce>
<lowercase hex SHA-256 of the exact raw body bytes>
```

| Direction | Audience string |
|---|---|
| HR → SaaS | `oneclick-hr->oneclick-saas` |
| SaaS → HR | `oneclick-saas->oneclick-hr` |

Because the audience is part of the signed string, a signature made for one direction cannot be replayed in the other.

**Verification rules (the receiver must apply all of them):**

- Reject the request if the timestamp is more than 300 s away from the receiver's clock.
- Hash the raw body bytes *before* parsing the JSON.
- Compare signatures in constant time.
- Store each nonce for at least 10 minutes and reject any nonce seen before.
- Body size limit: 64 KiB.

**Shared secret:** one random value of at least 32 characters. It is stored as `HR_INTEGRATION_SECRET` on both Workers using `cf`/`wrangler secret put`. It must never be committed or logged.

**Key rotation:**
1. Set the new value as `HR_INTEGRATION_SECRET` and move the old one to `HR_INTEGRATION_SECRET_PREVIOUS` on the verifying side. Verifiers accept either value.
2. Switch the senders to the new value.
3. Delete `HR_INTEGRATION_SECRET_PREVIOUS`.

### Reference signer (JavaScript, Workers runtime)

```js
const enc = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function signedPost(url, payload, secret, audience = "oneclick-hr->oneclick-saas") {
  const body = enc.encode(JSON.stringify(payload));
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const bodyHash = hex(await crypto.subtle.digest("SHA-256", body));
  const msg = [audience, "POST", new URL(url).pathname, ts, nonce, bodyHash].join("\n");
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = hex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
  return fetch(url, { method: "POST", body, headers: {
    "Content-Type": "application/json", "X-OC-Key-Id": "v1", "X-OC-Timestamp": ts, "X-OC-Nonce": nonce, "X-OC-Signature": sig } });
}
```

### Error responses from SaaS

| Status | `code` | Meaning |
|---|---|---|
| 401 | `SIGNATURE_INVALID`, `SIGNATURE_EXPIRED`, `REPLAYED` | Authentication failed. Do not retry with the same nonce. |
| 503 | `INTEGRATION_DISABLED`, `INTEGRATION_UNCONFIGURED` | The release flag is off or the secret is missing. |
| 400 | `INVALID_INPUT`, `INVALID_JSON` | The payload is wrong. Fix it; do not retry as-is. |
| 413 | `BODY_TOO_LARGE` | The body is over 64 KiB. |
| 404 | (endpoint specific) | The client, invitation or logo was not found. |

 (3–32 characters, upper case).
- A code is unique across all clients **and** across every code a client has used before.
- A code **can be changed**. The change is pushed to HR as an ordinary `entitlements.updated` event with a higher `revision`. The snapshot's `client.company_code` is the new code, and `client.previous_codes` lists the codes that client used before.
- Every endpoint that accepts `company_code` also accepts a previous code of the same client and resolves to that client. This keeps sign-in working while HR catches up.
- **HR must key its stored snapshot on `client.id` (the stable UUID), not on the code.** When a snapshot arrives with a different `company_code` for a known `client.id`, HR updates its stored code. A retired code is never reassigned to another client.

## 3. Endpoints SaaS exposes (HR → SaaS)

Base URL: `https://saas.oneclicksolution.online`. All endpoints are `POST`.

### 3.1 `/api/hr/v1/entitlements`: pull the current snapshot

Request: `{ "company_code": "AT-X7GY" }` or `{ "client_id": "<uuid>" }`

- **200:** `{ "found": true, "snapshot": <Snapshot> }`
- **404:** `{ "found": false, "access": { "allowed": false, "reason": "client_not_found" } }`

Call it:
- when a company signs in and the cached snapshot is older than 15 minutes, and
- whenever the reconciliation feed (3.6) shows a higher revision.

### 3.2 `/api/hr/v1/usage`: report consumption

```json
{ "company_code": "AT-X7GY", "active_employees": 112,
  "storage": { "documents": 19327352832, "payroll": 3221225472 },
  "sequence": 42, "reported_at": "2026-12-05T08:00:00Z" }
```

- `sequence`: a strictly increasing integer per client, starting at 1. SaaS ignores reports whose sequence is not greater than the last one applied (`applied: false`), so retries and out-of-order delivery are safe.
- `storage`: bytes by category. Keys must match `^[a-z_]{2,32}$`, with at most 20 keys. SaaS adds its own `saas_branding` bytes (logo) to the total.
- `reported_at`: ISO 8601. It must not be in the future (2 minutes of clock skew is allowed).

Response:

```json
{ "applied": true, "limits": { "employees": 120, "storage_bytes": 26843545600 },
  "over_limit": { "employees": false, "storage": false }, "revision": 9 }
```

Report at least daily, and right after any change that adds or removes employees or a large amount of storage. When `over_limit` is true, HR must block *new* employee creation or uploads. It must not delete existing data.

### 3.3 `/api/hr/v1/invitations/inspect`: show invite details before sign-up

Request: `{ "token": "<43-char token from the invite link>" }`

- **200:** `{ "valid": true, "company_code", "company_name", "email", "full_name", "role", "expires_at" }`
- **404:** `{ "valid": false }`. The token is unknown, revoked, expired, already used, or the client is suspended or archived.

### 3.4 `/api/hr/v1/invitations/redeem`: accept an invitation

Request: `{ "token": "...", "email": "admin@client.example", "hr_user_ref": "<HR user id>" }`

**HR must verify that the user controls `email` (for example with an email OTP) before calling this endpoint.** SaaS rejects the call if the email does not exactly match the invited address (case-insensitive).

- **200:** `{ "redeemed": true, "client_id", "role", "full_name", "snapshot": <Snapshot> }`
- **403:** `{ "redeemed": false, "reason": "email_mismatch" }`
- **404:** `{ "redeemed": false, "reason": "invalid_token" | "invalid_or_expired" }`

Each token is single-use. A client cannot be activated in the Control Center until at least one `client_admin` invitation has been redeemed.

**Invitation delivery (v1.1).** When email delivery is switched on, SaaS emails the invite link directly to the administrator. The email carries the company name, company code, a single-use activation link (`HR_INVITE_URL#token=…`) and the expiry. If the invitation is re-sent, a new token is issued and the previous one stops working. Nothing changes for HR: the link and token format are the same, `inspect` and `redeem` are unchanged, and **HR must still verify the email with an OTP before calling redeem.**

### 3.5 `/api/hr/v1/branding/logo`: fetch the company logo

Request: `{ "company_code": "AT-X7GY" }`

- **200:** the image bytes (`image/png`, `image/jpeg` or `image/webp`, at most 512 KB) with an `ETag` of `"<sha256>"`.
- **404:** the client has no logo.

Cache the logo against `snapshot.branding.logo.sha256` and fetch it again only when that hash changes. Serve it from the HR origin; never hotlink the SaaS endpoint from a browser.

### 3.6 `/api/hr/v1/clients`: reconciliation feed

Request: `{ "after": "" }` for the first page, then `{ "after": "<next_after>" }`.

Response: `{ "clients": [{ "id", "company_code", "revision", "lifecycle", "updated_at" }], "next_after": "<id>" | null }`. Pages hold up to 500 rows.

Run it every 15–60 minutes. For every client whose `revision` is higher than the stored snapshot's revision, pull 3.1. This recovers from any push that was missed.

## 4. Endpoint HR must implement (SaaS → HR)

### `POST /api/integration/v1/saas-events` (**HR must implement**)

SaaS calls the URL configured in `HR_INTEGRATION_URL`, or the `HR_SERVICE` service binding if one is set. Requests are signed with audience `oneclick-saas->oneclick-hr`.

```json
{ "event": "entitlements.updated", "event_id": "<uuid>", "snapshot": <Snapshot> }
```

HR must:

1. Verify the signature, timestamp and nonce as described in section 2.
2. Treat `event_id` as idempotent: a repeated id is a no-op that still returns 200.
3. Apply the snapshot **only if** `snapshot.revision` is greater than the stored revision for that client. A lower or equal revision is a no-op that returns 200.
4. Return any 2xx within 10 seconds.

Any other response, or a timeout, is retried after 1, 5, 15, 60, 180, 360, 720 and 1440 minutes. A newer change to the same client supersedes older undelivered events. The Control Center shows failures under **HR integration**, where staff can retry them.

At present the only event is `entitlements.updated`. It is sent after every change that affects a client: lifecycle, subscription, renewal, expiry, add-ons, overrides, storage, branding, invitations, and catalogue changes to features the client uses.

## 5. Snapshot schema `oneclick.entitlements.v1`

```json
{
  "schema": "oneclick.entitlements.v1",
  "issued_at": "2026-12-05T08:00:00.000Z",
  "revision": 9,
  "client": { "id": "uuid", "company_code": "AT-X7GY", "previous_codes": ["AT-OLD1"], "legal_name": "…", "display_name": "…", "lifecycle": "active" },
  "access": { "allowed": true, "status": "active", "reason": null,
              "valid_until": "2027-12-05T…Z", "grace_until": "2027-12-12T…Z" },
  "plan": { "code": "STANDARD", "name": "Standard", "kind": "standard", "version": 2, "version_id": "uuid" },
  "limits": { "employees": 120, "storage_bytes": 26843545600 },
  "features": ["attendance", "dashboard", "employees", "…"],
  "modules": ["attendance", "employees", "…"],
  "branding": { "brand_name": "Aurora HR", "primary_color": "#1f6feb", "accent_color": "#0b2545",
                "logo": { "sha256": "…", "content_type": "image/png", "bytes": 1234 } },
  "administrators": [{ "email": "…", "full_name": "…", "role": "client_admin", "hr_user_ref": "hr-123" }],
  "usage_seen": { "active_employees": 112, "storage_used_bytes": 22548578304, "reported_at": "…" }
}
```

| Field | Rule for HR |
|---|---|
| `revision` | Increases monotonically per client. Store it and never apply a lower one. |
| `client.id` | The stable key. Store snapshots by this value. |
| `client.company_code` / `previous_codes` | The current code and the codes the client used before. On a change, update the stored code and keep accepting sign-ins with the old one until users have been told about the new one. |
| `access.allowed` | If `false`, block sign-in for everyone except a read-only notice page. `features` is `[]` and `limits` are `0`. |
| `access.status` | One of `active`, `trial`, `grace`, `expired`, `suspended`, `pending_activation`, `archived`, `none`, `cancelled`. In `grace`, show a renewal banner but keep access. |
| `access.grace_until` | After this time, treat the client as expired even if no new snapshot has arrived. |
| `features` | The **complete** effective list. SaaS has already applied the plan, add-ons, complimentary grants, switch-offs, release status and prerequisites. HR must not add features locally. Anything not listed is off. |
| `modules` | A convenience grouping derived from `features`, for navigation. |
| `limits.employees` | The maximum number of active employees, including extra-seat add-ons. |
| `limits.storage_bytes` | The total storage quota, including add-ons or a manual override. |
| `branding.logo` | `null` means use the default ONE CLICK mark. |

Unknown fields must be ignored, because new optional fields may be added without a schema bump. A breaking change will use a new `schema` value.

## 6. Shared feature keys

The SaaS catalogue (`saas_features`) uses the same keys as HR's `csm_feature_catalogue`. The prerequisite for each key is shown after the arrow.

- **Core:** `dashboard`, `employees`, `team` → employees, `departments` → employees, `self_service`, `branding`
- **Attendance:** `attendance`, `geofence` → attendance, `device_binding` → attendance, `muster` → attendance, `requests` → attendance, `outside` → attendance
- **Leave:** `leave`
- **Organization:** `rulebook` → attendance, `lists` → employees, `company_policies` → documents, `notices`, `workflow`
- **HR Operations:** `newemp` → employees, `transfers` → employees, `documents` → employees, `papers` → documents
- **Reporting:** `reports`
- **Payroll:** `month` → muster, `payroll` → month
- **Finance:** `expenses`, `reimbursements` → expenses
- **Operations:** `assets`, `tasks`, `timesheets`
- **Advanced:** `ai`, `ai_automation` → ai, `location_tracking` → attendance
- **Planned** (catalogue status `planned`, never granted until released): `recruitment`, `training`, `performance`, `assets`, `tasks`, `timesheets`, `travel`, `ai_automation`, `location_tracking`

New features are created in the SaaS catalogue first. HR adds support for a key, and only then does SaaS move the key to `available` or `beta`.

## 7. Mapping guidance for HR (HR-side, for the HR developer)

- Store the latest verified snapshot per company, for example in `hr_client_companies` or a new `hr_saas_snapshots` table keyed by `client.id` (with `company_code` as a unique, updatable column), plus `revision`, `issued_at` and the JSON.
- Derive `csm_tenant_modules`, `csm_tenant_feature_switches` and limits from the snapshot. Do not edit them by hand. HR's existing CSM write APIs should become read-only, or be removed, once this integration is live. SaaS is then the single writer of commercial state.
- Enforce limits at the point of write: employee creation and file upload.
- Hold a per-client monotonic counter for the `usage.sequence`.

## 8. Test vectors

The SaaS repository contains executable tests of this contract. They cover signatures, the timestamp window, nonce replay, the audience swap, ordered usage reports, invitation inspect and redeem (including email mismatch), the logo, reconciliation, the outbox push and retry, company code changes (old code still resolves, `previous_codes`, reserved codes) and emailed single-use invitations:

```
npm test          # cloudflare/test/hr-integration.test.mjs, lifecycle.test.mjs and unified.test.mjs
```

The tests generate a random synthetic secret on each run (`cloudflare/test/helpers.mjs`). For joint end-to-end testing, both teams set the same throwaway test secret in their local or staging environments. Never use the production secret for testing.
