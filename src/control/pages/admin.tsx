import React, { useState } from "react"
import { api, dateTime, go, relative, titleCase, useLoad, useRoute, type Me } from "../lib"
import { Badge, Btn, Card, ConfirmButton, ErrorBox, Field, Form, Icon, Loading, Notice, OneTime, Page, Table, useCan } from "../ui"
import { AuditList } from "./clients"

const ROLE_HELP: Record<string, string> = {
  super_admin: "Everything, including pricing, staff, catalogue, archive and audit.",
  csm: "Client onboarding, invitations, branding, feature switches and lifecycle.",
  billing: "Subscriptions, renewals, payments, add-ons and storage quotas.",
  viewer: "Read-only access to clients, plans and usage.",
}

export function Admins({ me }: { me: Me }) {
  const { data, error, loading, reload } = useLoad(() => api<any[]>("GET", "/admins"))
  const [link, setLink] = useState<any>(null)
  return (
    <Page title="Staff & roles" subtitle="Control Center accounts. Every account must use two-factor authentication." back={null}
      actions={<Btn kind="primary" onClick={() => go("/admins/new")}><Icon name="plus" /> Invite staff</Btn>}>
      <ErrorBox error={error} onRetry={reload} />
      {link && <Card><OneTime title={`New setup link for ${link.email}`} value={link.setup_url} note="Shown once. The previous password and authenticator were cleared and all sessions signed out. The link expires in 72 hours." /></Card>}
      {loading && !data ? <Loading /> : data && <Card>
        <Table rows={data} cols={[
          { label: "Name", cell: (a: any) => <><strong>{a.display_name}{a.id === me.admin?.id && " (you)"}</strong><small>{a.email}</small></> },
          { label: "Role", cell: (a: any) => a.id === me.admin?.id ? titleCase(a.role) : (
            <select aria-label={`Role for ${a.email}`} defaultValue={a.role} onChange={async (e) => { try { await api("PATCH", "/admins/" + a.id, { role: e.target.value }) } catch (err) { e.target.value = a.role; e.target.setCustomValidity((err as Error).message); e.target.reportValidity() } reload() }}>
              {Object.keys(ROLE_HELP).map((r) => <option key={r} value={r}>{titleCase(r)}</option>)}
            </select>) },
          { label: "Status", cell: (a: any) => <><Badge value={a.status} />{a.totp_enabled ? <Badge value="active" label="2FA" /> : null}{a.locked_until && Date.parse(a.locked_until) > Date.now() && <Badge value="suspended" label="locked" />}</> },
          { label: "Last sign-in", cell: (a: any) => a.last_login_at ? relative(a.last_login_at) : a.status === "invited" ? `Link expires ${relative(a.setup_expires_at)}` : "—" },
          { label: "", cell: (a: any) => a.id !== me.admin?.id && <div className="oc-row">
            {a.status !== "disabled" ? <ConfirmButton label="Disable" kind="danger" confirm="Disable and sign out?" onConfirm={async () => { await api("PATCH", "/admins/" + a.id, { status: "disabled" }); reload() }} />
              : <ConfirmButton label="Enable" confirm="Re-enable account?" onConfirm={async () => { await api("PATCH", "/admins/" + a.id, { status: "active" }); reload() }} />}
            {a.status !== "disabled" && <ConfirmButton label="Reset access" confirm="Clear password and 2FA?" onConfirm={async () => { setLink({ email: a.email, ...(await api<any>("POST", `/admins/${a.id}/reset`)) }); reload() }} />}
          </div> },
        ]} />
      </Card>}
      <Card title="Roles">
        <dl className="oc-dl">{Object.entries(ROLE_HELP).map(([r, h]) => <React.Fragment key={r}><dt>{titleCase(r)}</dt><dd>{h}</dd></React.Fragment>)}</dl>
      </Card>
    </Page>
  )
}

export function AdminNew() {
  const [result, setResult] = useState<any>(null)
  return (
    <Page title="Invite staff member" back="/admins">
      <Card>
        {result ? <>
          <OneTime title={`Setup link for ${result.email}`} value={result.setup_url} note="Share this privately. It is shown only once and expires in 72 hours. The person sets a password and enrols two-factor authentication." />
          <Btn kind="primary" onClick={() => go("/admins")}>Done</Btn>
        </> : <Form submit="Create setup link" onSubmit={async (fd) => setResult({ email: fd.get("email"), ...(await api("POST", "/admins", { email: fd.get("email"), display_name: fd.get("display_name"), role: fd.get("role") })) })}>
          <Field label="Full name"><input name="display_name" required minLength={2} maxLength={120} autoFocus /></Field>
          <Field label="Work email"><input name="email" type="email" required maxLength={254} /></Field>
          <Field label="Role" wide hint="Choose the least access needed."><select name="role" defaultValue="csm">{Object.entries(ROLE_HELP).map(([r, h]) => <option key={r} value={r}>{titleCase(r)} — {h}</option>)}</select></Field>
        </Form>}
      </Card>
    </Page>
  )
}

export function Audit() {
  const { query } = useRoute()
  const [filters, setFilters] = useState({ action: query.get("action") ?? "", outcome: query.get("outcome") ?? "" })
  const [before, setBefore] = useState<string[]>([])
  const cursor = before.at(-1)
  const { data, error, loading, reload } = useLoad(() => api<any>("GET", "/audit?" + new URLSearchParams({ limit: "50", ...(filters.action ? { action: filters.action } : {}), ...(filters.outcome ? { outcome: filters.outcome } : {}), ...(cursor ? { before: cursor } : {}) })), [filters.action, filters.outcome, cursor])
  return (
    <Page title="Audit log" subtitle="Append-only record of every sign-in, configuration change and HR integration event." back={null}>
      <div className="oc-toolbar">
        <label className="oc-search"><Icon name="search" /><input placeholder="Action prefix, e.g. subscription. or auth." value={filters.action} maxLength={60} onChange={(e) => { setBefore([]); setFilters({ ...filters, action: e.target.value.trim() }) }} aria-label="Filter by action" /></label>
        <select value={filters.outcome} onChange={(e) => { setBefore([]); setFilters({ ...filters, outcome: e.target.value }) }} aria-label="Outcome"><option value="">All outcomes</option><option value="success">Success</option><option value="denied">Denied</option><option value="failure">Failure</option></select>
      </div>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? <Loading /> : data && <Card>
        <AuditList items={data.items} />
        <div className="oc-row">
          {before.length > 0 && <Btn onClick={() => setBefore(before.slice(0, -1))}>Newer</Btn>}
          {data.next_before && <Btn onClick={() => setBefore([...before, data.next_before])}>Older</Btn>}
        </div>
      </Card>}
    </Page>
  )
}

export function Integration() {
  const { data, error, loading, reload } = useLoad(() => api<any>("GET", "/integration"))
  return (
    <Page title="Integrations" subtitle="ONE CLICK HR sync, invitation email and payment gateway. No database is shared." back={null} actions={<Btn onClick={reload}>Refresh</Btn>}>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? <Loading /> : data && <>
        <Card title="Configuration">
          <ul className="oc-checks">
            <li className={data.configured.enabled ? "ok" : "bad"}>Integration enabled (HR_INTEGRATION_ENABLED)</li>
            <li className={data.configured.shared_secret ? "ok" : "bad"}>Shared signing secret configured (HR_INTEGRATION_SECRET, ≥ 32 characters)</li>
            <li className={data.configured.push_url ? "ok" : "bad"}>Push target configured (HR_INTEGRATION_URL or HR_SERVICE binding)</li>
          </ul>
          {!(data.configured.enabled && data.configured.shared_secret && data.configured.push_url) && <Notice tone="warn">Until all three are set, HR cannot pull entitlements and changes queue in the outbox. Secrets are set with the Cloudflare CLI, never in the UI or Git.</Notice>}
        </Card>
        <Card title="Recent entitlement pushes">
          <Table rows={data.recent} empty="No events yet." cols={[
            { label: "Client", cell: (r: any) => <button type="button" className="oc-link" onClick={() => go("/clients/" + r.client_id)}>{r.display_name}</button> },
            { label: "Revision", cell: (r: any) => r.client_revision },
            { label: "Status", cell: (r: any) => <Badge value={r.status} /> },
            { label: "Attempts", cell: (r: any) => r.attempts },
            { label: "Detail", cell: (r: any) => r.status === "delivered" ? `Delivered ${relative(r.delivered_at)}` : r.last_error ? `${r.last_error} · next ${relative(r.next_attempt_at)}` : dateTime(r.created_at) },
          ]} />
        </Card>
      </>}
      <EmailStatus />
      <GatewayStatus />
    </Page>
  )
}

export function Account({ me }: { me: Me }) {
  return (
    <Page title="My account" subtitle={`${me.admin?.display_name} · ${me.admin?.email} · ${titleCase(me.admin?.role ?? "")}`} back={null}>
      <Card title="Change password">
        <Notice>Changing your password signs you out everywhere, including this browser.</Notice>
        <Form submit="Change password" onSubmit={async (fd) => {
          if (fd.get("new_password") !== fd.get("confirm")) throw new Error("The new passwords do not match.")
          await api("POST", "/auth/password", { current_password: fd.get("current_password"), new_password: fd.get("new_password") })
          window.dispatchEvent(new Event("oc:signed-out"))
        }}>
          <Field label="Current password"><input name="current_password" type="password" autoComplete="current-password" required /></Field>
          <Field label="New password"><input name="new_password" type="password" autoComplete="new-password" minLength={12} required /></Field>
          <Field label="Confirm new password"><input name="confirm" type="password" autoComplete="new-password" minLength={12} required /></Field>
        </Form>
      </Card>
    </Page>
  )
}

function EmailStatus() {
  const { data, error, loading, reload } = useLoad(() => api<any>("GET", "/email"))
  return (
    <Card title="Invitation email" actions={<Btn kind="ghost" onClick={reload}>Refresh</Btn>}>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? <Loading /> : data && <>
        <ul className="oc-checks">
          <li className={data.configured ? "ok" : "bad"}>Email provider switched on (EMAIL_PROVIDER=resend, RESEND_API_KEY, EMAIL_FROM){data.from ? ` · sending as ${data.from}` : ""}</li>
          <li className={data.webhook_configured ? "ok" : "bad"}>Delivery webhook verified (RESEND_WEBHOOK_SECRET)</li>
        </ul>
        {!data.configured && <Notice tone="warn">Invitation email is off until the owner approves activation. Until then, invitations produce a one-time link to share securely.</Notice>}
        <div className="oc-stats compact">{["queued", "sent", "delivered", "bounced", "failed"].map((k) => <div key={k} className="oc-stat"><span>{titleCase(k)}</span><strong>{data.counts[k] ?? 0}</strong></div>)}</div>
        <Table rows={data.recent} empty="No invitation emails yet." cols={[
          { label: "Client", cell: (r: any) => <button type="button" className="oc-link" onClick={() => go(`/clients/${r.client_id}?tab=admins`)}>{r.display_name}</button> },
          { label: "To", cell: (r: any) => r.to_email },
          { label: "Status", cell: (r: any) => <Badge value={r.status} /> },
          { label: "Detail", cell: (r: any) => r.last_error ?? (r.delivered_at ? `Delivered ${relative(r.delivered_at)}` : r.sent_at ? `Sent ${relative(r.sent_at)}` : dateTime(r.created_at)) },
        ]} />
      </>}
    </Card>
  )
}

function GatewayStatus() {
  const can = useCan()
  const { data, error, loading } = useLoad(() => (can("payments.view") ? api<any>("GET", "/payments?channel=gateway") : Promise.resolve(null)))
  if (!can("payments.view")) return null
  const gw = data?.gateway
  return (
    <Card title="Online payments">
      <ErrorBox error={error} />
      {loading && !data ? <Loading /> : gw && <>
        <ul className="oc-checks">
          <li className={gw.configured ? "ok" : "bad"}>Payment gateway {gw.configured ? `connected: ${gw.gateway}${gw.test_mode ? " (test mode, local only)" : ""}` : "not selected"}</li>
          <li className={gw.live ? "ok" : "bad"}>Live payments {gw.live ? "on" : "off (needs owner approval)"}</li>
        </ul>
        <Notice>Card and bank details are entered only on the gateway's hosted page and never reach ONE CLICK. Gateway notifications are signature-verified and booked exactly once.</Notice>
      </>}
    </Card>
  )
}
