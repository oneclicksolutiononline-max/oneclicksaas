import React, { useEffect, useState } from "react"
import { api, bytes, date, dateTime, go, money, protectedImage, relative, titleCase, useLoad, useRoute } from "../lib"
import { Badge, Btn, Card, ConfirmButton, Empty, ErrorBox, Field, Form, Icon, Loading, Meter, Notice, OneTime, Page, Stat, Table, Tabs, useCan } from "../ui"

const LIFECYCLES = ["", "draft", "onboarding", "active", "suspended", "archived"]

export function ClientList() {
  const can = useCan()
  const { query } = useRoute()
  const [q, setQ] = useState(query.get("q") ?? "")
  const lifecycle = query.get("lifecycle") ?? ""
  const [debounced, setDebounced] = useState(q)
  useEffect(() => { const t = setTimeout(() => setDebounced(q), 250); return () => clearTimeout(t) }, [q])
  const { data, error, loading, reload } = useLoad(() => api<any[]>("GET", `/clients?${new URLSearchParams({ ...(debounced ? { q: debounced } : {}), ...(lifecycle ? { lifecycle } : {}) })}`), [debounced, lifecycle])
  return (
    <Page title="Clients" subtitle="Every company on the platform, its plan, access and capacity." back={null}
      actions={can("clients.manage") && <Btn kind="primary" onClick={() => go("/clients/new")}><Icon name="plus" /> Onboard client</Btn>}>
      <div className="oc-toolbar">
        <label className="oc-search"><Icon name="search" /><input type="search" placeholder="Search name, company code or email" value={q} onChange={(e) => setQ(e.target.value)} maxLength={80} aria-label="Search clients" /></label>
        <div className="oc-chips" role="radiogroup" aria-label="Lifecycle filter">
          {LIFECYCLES.map((l) => <button key={l || "all"} type="button" role="radio" aria-checked={lifecycle === l} className={lifecycle === l ? "on" : ""} onClick={() => go(`/clients${l ? "?lifecycle=" + l : ""}`, true)}>{l ? titleCase(l) : "All"}</button>)}
        </div>
      </div>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? <Loading /> : data && (
        <Card>
          <Table rows={data} empty={debounced || lifecycle ? "No clients match these filters." : "No clients yet. Onboard your first client."} onRow={(r: any) => go("/clients/" + r.id)} cols={[
            { label: "Client", cell: (r: any) => <div className="oc-client-cell"><span className="oc-avatar" style={{ background: r.primary_color || "#826324" }}>{r.display_name.slice(0, 1)}</span><div><strong>{r.display_name}</strong><small className="oc-mono">{r.company_code}</small></div></div> },
            { label: "Lifecycle", cell: (r: any) => <Badge value={r.lifecycle} /> },
            { label: "Plan", cell: (r: any) => r.plan_code ? <>{r.plan_name} <small>v{r.plan_version}</small></> : <span className="oc-muted">No subscription</span> },
            { label: "Access", cell: (r: any) => <><Badge value={r.access.status} />{r.term_end && <small>{relative(r.term_end)}</small>}</> },
            { label: "Seats", cell: (r: any) => r.seat_limit ? <Meter label="Seats" used={r.active_employees ?? 0} limit={r.seat_limit} /> : "—", className: "hide-sm" },
            { label: "Storage", cell: (r: any) => r.storage_quota ? <Meter label="Storage" used={r.storage_used_bytes ?? 0} limit={r.storage_quota} format={bytes} /> : "—", className: "hide-sm" },
          ]} />
        </Card>
      )}
    </Page>
  )
}

export function ClientForm({ client }: { client?: any }) {
  const editing = !!client
  return (
    <Page title={editing ? "Edit client details" : "Onboard a new client"} subtitle={editing ? client.legal_name : "Step 1 of 4 · Company profile. Next: subscription, administrator invitation and branding."} back={editing ? "/clients/" + client.id : "/clients"}>
      <Card>
        <Form submit={editing ? "Save changes" : "Create client"} onSubmit={async (fd) => {
          const body: any = Object.fromEntries([...fd.entries()].map(([k, v]) => [k, String(v)]))
          if (!body.gstin) body.gstin = null
          if (editing) { await api("PATCH", "/clients/" + client.id, { ...body, revision: client.revision }); go("/clients/" + client.id) }
          else { const r = await api<any>("POST", "/clients", body); go(`/clients/${r.id}/subscribe?mode=start&onboarding=1`) }
        }}>
          <Field label="Registered legal name"><input name="legal_name" required minLength={2} maxLength={200} defaultValue={client?.legal_name} autoFocus /></Field>
          <Field label="Display name" hint="Shown in HR and on the client's branding."><input name="display_name" minLength={2} maxLength={120} defaultValue={client?.display_name} /></Field>
          <CodeField client={client} />
          <Field label="Industry"><input name="industry" maxLength={80} defaultValue={client?.industry} /></Field>
          <Field label="Primary contact"><input name="contact_name" required minLength={2} maxLength={120} defaultValue={client?.contact_name} /></Field>
          <Field label="Contact email"><input name="contact_email" type="email" required maxLength={254} defaultValue={client?.contact_email} /></Field>
          <Field label="Contact phone"><input name="contact_phone" type="tel" maxLength={20} defaultValue={client?.contact_phone} /></Field>
          <Field label="GSTIN (optional)"><input name="gstin" className="oc-mono" maxLength={15} pattern="[0-9]{2}[A-Za-z0-9]{13}" defaultValue={client?.gstin ?? ""} /></Field>
          <Field label="Registered address" wide><textarea name="address" maxLength={500} rows={3} defaultValue={client?.address} /></Field>
        </Form>
      </Card>
    </Page>
  )
}

/** Manually entered company code with a live availability check (server re-validates on save). */
function CodeField({ client }: { client?: any }) {
  const [value, setValue] = useState<string>(client?.company_code ?? "")
  const [status, setStatus] = useState<{ tone: "ok" | "bad" | "info"; text: string } | null>(null)
  useEffect(() => {
    const code = value.trim().toUpperCase()
    if (!code) { setStatus(null); return }
    if (!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(code)) { setStatus({ tone: "bad", text: "3–32 characters: A–Z, 0–9, hyphen or underscore, starting with a letter or digit." }); return }
    if (client && code === client.company_code) { setStatus(null); return }
    setStatus({ tone: "info", text: "Checking availability…" })
    let live = true
    const t = setTimeout(() => {
      api<any>("GET", `/clients/check-code?code=${encodeURIComponent(code)}${client ? "&client_id=" + client.id : ""}`)
        .then((r) => live && setStatus({ tone: r.available ? "ok" : "bad", text: r.message }))
        .catch((e) => live && setStatus({ tone: "bad", text: e.message }))
    }, 350)
    return () => { live = false; clearTimeout(t) }
  }, [value, client])
  const changed = client && value.trim().toUpperCase() !== client.company_code
  return (
    <Field label="Company code" hint={<>
      {status ? <span className={"oc-code-status tone-" + status.tone} role="status">{status.text}</span> : client ? "Used by administrators to sign in to ONE CLICK HR." : "Enter the code agreed with the client, e.g. ACME-PUNE."}
      {changed && <span className="oc-code-status tone-info"> Saving updates ONE CLICK HR automatically. The old code stays reserved for this client and keeps working for HR lookups.</span>}
    </>}>
      <input name="company_code" className="oc-mono oc-upper" required minLength={3} maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9_\-]{2,31}" value={value} autoComplete="off" spellCheck={false}
        disabled={client?.lifecycle === "archived"} onChange={(e) => setValue(e.target.value.toUpperCase())} aria-invalid={status?.tone === "bad" || undefined} />
    </Field>
  )
}

export function ClientEdit({ id }: { id: string }) {
  const { data, error, loading, reload } = useLoad(() => api<any>("GET", "/clients/" + id), [id])
  if (loading && !data) return <Page title="Edit client"><Loading /></Page>
  if (error) return <Page title="Edit client"><ErrorBox error={error} onRetry={reload} /></Page>
  return <ClientForm client={data.client} />
}

// ---------------------------------------------------------------- client workspace
export function ClientDetail({ id }: { id: string }) {
  const can = useCan()
  const { query } = useRoute()
  const tab = query.get("tab") ?? "overview"
  const { data, error, loading, reload } = useLoad(() => api<any>("GET", "/clients/" + id), [id])
  const [logo, setLogo] = useState<string | null>(null)
  useEffect(() => { if (data?.branding?.logo_key) protectedImage(`/clients/${id}/logo`).then(setLogo); else setLogo(null) }, [id, data?.branding?.logo_sha256])
  if (loading && !data) return <Page title="Client" back="/clients"><Loading /></Page>
  if (error) return <Page title="Client" back="/clients"><ErrorBox error={error} onRetry={reload} /></Page>
  const { client, sub, access, limits, usage, snapshot } = data
  const rev = client.revision
  const lifecycle = async (action: string) => { await api("POST", `/clients/${id}/lifecycle`, { action, revision: rev }); reload() }
  const setTab = (t: string) => go(`/clients/${id}?tab=${t}`, true)
  const adminAccepted = data.invitations.some((i: any) => i.role === "client_admin" && i.status === "accepted")

  return (
    <Page title={client.display_name} back="/clients"
      subtitle={<><span className="oc-mono oc-code">{client.company_code}</span><Badge value={client.lifecycle} /><Badge value={access.status} label={"access: " + access.status.replace(/_/g, " ")} /></>}
      actions={can("clients.manage") && client.lifecycle !== "archived" && <Btn onClick={() => go(`/clients/${id}/edit`)}>Edit details</Btn>}>
      <OnboardingSteps data={data} adminAccepted={adminAccepted} can={can} lifecycle={lifecycle} />
      <Tabs active={tab} onChange={setTab} tabs={[["overview", "Overview"], ["subscription", "Subscription & billing"], ["features", "Features"], ["addons", "Add-ons & limits"], ["branding", "Branding"], ["admins", "Administrators"], ["activity", "Activity"]]} />

      {tab === "overview" && <div className="oc-bento">
        <Card title="Access">
          <div className="oc-stats compact">
            <Stat label="Status" value={<Badge value={access.status} />} hint={access.reason ? titleCase(String(access.reason)) : access.days_left != null ? `${access.days_left} days left` : undefined} />
            <Stat label="Valid until" value={date(access.valid_until)} hint={sub ? `Grace ${sub.grace_days} days` : undefined} />
          </div>
          <Meter label="Employee seats" used={usage?.active_employees ?? 0} limit={limits.employees} />
          <Meter label="Storage" used={usage?.storage_used_bytes ?? 0} limit={limits.storage_bytes} format={bytes} />
          <small className="oc-muted">{usage ? `Usage reported by HR ${relative(usage.reported_at)}.` : "HR has not reported usage yet."}</small>
        </Card>
        <Card title="Company">
          <dl className="oc-dl">
            <dt>Legal name</dt><dd>{client.legal_name}</dd>
            <dt>Contact</dt><dd>{client.contact_name}<br /><a href={"mailto:" + client.contact_email}>{client.contact_email}</a>{client.contact_phone && <><br />{client.contact_phone}</>}</dd>
            {client.gstin && <><dt>GSTIN</dt><dd className="oc-mono">{client.gstin}</dd></>}
            {client.industry && <><dt>Industry</dt><dd>{client.industry}</dd></>}
            {data.previous_codes?.length > 0 && <><dt>Previous codes</dt><dd className="oc-mono">{data.previous_codes.join(", ")}</dd></>}
            <dt>Created</dt><dd>{date(client.created_at)}</dd>
            {client.activated_at && <><dt>Activated</dt><dd>{date(client.activated_at)}</dd></>}
            {client.lifecycle_reason && <><dt>Note</dt><dd>{client.lifecycle_reason}</dd></>}
          </dl>
        </Card>
        <Card title="Lifecycle" className="span-2">
          <div className="oc-row wrap">
            {can("clients.lifecycle") && client.lifecycle === "draft" && <ConfirmButton label="Start onboarding" confirm="Move to onboarding?" kind="primary" disabled={!sub} onConfirm={() => lifecycle("start_onboarding")} />}
            {can("clients.lifecycle") && client.lifecycle === "onboarding" && <><ConfirmButton label="Activate client" kind="primary" confirm="Activate and enable HR access?" disabled={!adminAccepted || !sub} onConfirm={() => lifecycle("activate")} /><ConfirmButton label="Back to draft" confirm="Return to draft?" onConfirm={() => lifecycle("revert_to_draft")} /></>}
            {can("clients.lifecycle") && client.lifecycle === "active" && <Btn kind="danger" onClick={() => go(`/clients/${id}/reason?action=suspend`)}>Suspend client</Btn>}
            {can("clients.lifecycle") && client.lifecycle === "suspended" && <ConfirmButton label="Reactivate" kind="primary" confirm="Restore HR access?" onConfirm={() => lifecycle("reactivate")} />}
            {can("clients.archive") && client.lifecycle !== "archived" && <Btn kind="ghost" onClick={() => go(`/clients/${id}/reason?action=archive`)}>Archive…</Btn>}
            {can("clients.manage") && <ConfirmButton label="Resend to HR" confirm="Queue a fresh entitlement push?" onConfirm={async () => { await api("POST", `/clients/${id}/resync`); reload() }} />}
          </div>
          {client.lifecycle === "onboarding" && !adminAccepted && <Notice tone="warn">Activation unlocks once the invited client administrator accepts in ONE CLICK HR.</Notice>}
        </Card>
      </div>}

      {tab === "subscription" && <SubscriptionTab data={data} reload={reload} />}
      {tab === "features" && <FeaturesTab data={data} />}
      {tab === "addons" && <AddonsTab data={data} reload={reload} />}
      {tab === "branding" && <BrandingTab data={data} logo={logo} reload={reload} />}
      {tab === "admins" && <AdminsTab data={data} reload={reload} />}
      {tab === "activity" && <ActivityTab id={id} />}
      {tab === "overview" && <details className="oc-snapshot"><summary>Entitlement snapshot sent to HR (revision {snapshot.revision})</summary><pre>{JSON.stringify(snapshot, null, 2)}</pre></details>}
    </Page>
  )
}

function OnboardingSteps({ data, adminAccepted, can, lifecycle }: any) {
  const { client, sub, invitations, branding } = data
  if (!["draft", "onboarding"].includes(client.lifecycle)) return null
  const steps = [
    { done: true, label: "Company profile" },
    { done: !!sub, label: "Subscription", go: `/clients/${client.id}/subscribe?mode=start&onboarding=1`, perm: "subscriptions.manage" },
    { done: adminAccepted, pending: invitations.some((i: any) => i.status === "pending"), label: adminAccepted ? "Administrator accepted" : "Invite administrator", go: `/clients/${client.id}/invite?onboarding=1`, perm: "invitations.manage" },
    { done: !!branding?.logo_key, optional: true, label: "Branding & logo", go: `/clients/${client.id}?tab=branding`, perm: "branding.manage" },
  ]
  return (
    <ol className="oc-steps" aria-label="Onboarding progress">
      {steps.map((s, i) => (
        <li key={i} className={s.done ? "done" : s.pending ? "pending" : ""}>
          <span className="n">{s.done ? "✓" : i + 1}</span>
          <span>{s.label}{s.optional && <small> optional</small>}{s.pending && !s.done && <small> invitation sent</small>}</span>
          {!s.done && s.go && can(s.perm) && <button type="button" className="oc-link" onClick={() => go(s.go!)}>{s.pending ? "Re-send" : "Do this"}</button>}
        </li>
      ))}
      {client.lifecycle === "draft" && sub && can("clients.lifecycle") && <li><ConfirmButton label="Start onboarding" kind="primary" confirm="Move to onboarding?" onConfirm={() => lifecycle("start_onboarding")} /></li>}
      {client.lifecycle === "onboarding" && sub && adminAccepted && can("clients.lifecycle") && <li><ConfirmButton label="Activate client" kind="primary" confirm="Activate and enable HR access?" onConfirm={() => lifecycle("activate")} /></li>}
    </ol>
  )
}

function SubscriptionTab({ data, reload }: { data: any; reload: () => void }) {
  const can = useCan()
  const { client, sub, version, subscriptions } = data
  const id = client.id
  const save = async (body: any) => { await api("PATCH", "/subscriptions/" + sub.id, { ...body, revision: client.revision }); reload() }
  return <div className="oc-bento">
    <Card title="Current term" className="span-2" actions={can("subscriptions.manage") && client.lifecycle !== "archived" && <>
      {!sub && <Btn kind="primary" onClick={() => go(`/clients/${id}/subscribe?mode=start`)}>Start subscription</Btn>}
      {sub && sub.status !== "suspended" && <Btn kind="primary" onClick={() => go(`/clients/${id}/subscribe?mode=renew&sub=${sub.id}`)}>Renew</Btn>}
      {sub && ["trial", "active"].includes(sub.status) && <Btn onClick={() => go(`/clients/${id}/subscribe?mode=change&sub=${sub.id}`)}>{sub.status === "trial" ? "Convert to paid" : "Change plan"}</Btn>}
      {!sub && subscriptions[0] && <Btn onClick={() => go(`/clients/${id}/subscribe?mode=renew&sub=${subscriptions[0].id}`)}>Renew lapsed term</Btn>}
    </>}>
      {!sub ? <Empty title="No current subscription">{subscriptions.length ? "The last term has ended." : "Start a paid subscription or a free trial."}</Empty> : <>
        <div className="oc-stats compact">
          <Stat label="Plan" value={`${version?.plan_name ?? sub.plan_code} v${version?.version}`} hint={titleCase(sub.pricing_mode)} />
          <Stat label="Status" value={<Badge value={sub.status} />} hint={sub.status_reason || undefined} />
          <Stat label="Term" value={`${date(sub.term_start)} → ${date(sub.term_end)}`} hint={`${sub.billing_months} month billing`} />
          <Stat label="Term value" value={money(sub.total_amount_minor)} hint={sub.discount_minor ? `incl. ${money(sub.discount_minor)} discount` : undefined} />
        </div>
        {can("subscriptions.manage") && <div className="oc-row wrap">
          <label className="oc-inline-field">Licensed employees <input type="number" min={1} max={version?.employee_limit} defaultValue={sub.licensed_employees} onInput={(e) => e.currentTarget.setCustomValidity("")} onBlur={(e) => inlineSave(e.currentTarget, sub.licensed_employees, (n) => save({ licensed_employees: n }))} /></label>
          <label className="oc-inline-field">Grace days <input type="number" min={0} max={30} defaultValue={sub.grace_days} onInput={(e) => e.currentTarget.setCustomValidity("")} onBlur={(e) => inlineSave(e.currentTarget, sub.grace_days, (n) => save({ grace_days: n }))} /></label>
          <label className="oc-check"><input type="checkbox" defaultChecked={!!sub.auto_renew} onChange={(e) => save({ auto_renew: e.target.checked })} /> Auto-renew at term end</label>
          {["trial", "active"].includes(sub.status) && <Btn kind="danger" onClick={() => go(`/clients/${id}/reason?action=suspend_sub&sub=${sub.id}`)}>Suspend</Btn>}
          {sub.status === "suspended" && <ConfirmButton label="Resume" kind="primary" confirm="Resume access?" onConfirm={async () => { await api("POST", `/subscriptions/${sub.id}/status`, { action: "resume", revision: client.revision }); reload() }} />}
          <Btn kind="ghost" onClick={() => go(`/clients/${id}/reason?action=cancel_sub&sub=${sub.id}`)}>Cancel…</Btn>
        </div>}
      </>}
    </Card>
    <Card title="Billing history" className="span-3">
      <Table rows={subscriptions} empty="No terms yet." cols={[
        { label: "Plan", cell: (s: any) => <>{titleCase(s.plan_code.toLowerCase())} <small>v{s.plan_version}</small></> },
        { label: "Term", cell: (s: any) => `${date(s.term_start)} → ${date(s.term_end)}` },
        { label: "Status", cell: (s: any) => <Badge value={s.status} /> },
        { label: "Value", cell: (s: any) => money(s.total_amount_minor) },
        { label: "Paid", cell: (s: any) => money(s.paid_minor) },
        { label: "Balance", cell: (s: any) => s.balance_minor > 0 ? <b className="oc-warn-text">{money(s.balance_minor)}</b> : money(0) },
        { label: "", cell: (s: any) => s.balance_minor > 0 && <div className="oc-row wrap">
          {can("payments.record") && <Btn kind="ghost" onClick={() => go(`/clients/${id}/payment?sub=${s.id}`)}>Record payment</Btn>}
          {can("payments.online") && <Btn kind="ghost" onClick={() => go(`/clients/${id}/pay-online?sub=${s.id}`)}>Request online payment</Btn>}
        </div> },
      ]} />
    </Card>
    {data.payment_requests?.length > 0 && <Card title="Online payment requests" className="span-3">
      <Table rows={data.payment_requests} cols={[
        { label: "Created", cell: (r: any) => date(r.created_at) },
        { label: "Amount", cell: (r: any) => money(r.amount_minor) },
        { label: "Status", cell: (r: any) => <><Badge value={REQUEST_TONE[r.status] ?? r.status} label={titleCase(r.status)} />{r.last_error && <small className="oc-error-text">{r.last_error}</small>}</> },
        { label: "Expires", cell: (r: any) => r.paid_at ? `Paid ${date(r.paid_at)}` : date(r.expires_at) },
        { label: "", cell: (r: any) => ["created", "pending"].includes(r.status) && <div className="oc-row wrap">
          {r.checkout_url && <CopyButton value={r.checkout_url} label="Copy payment link" />}
          {can("payments.online") && <ConfirmButton label="Cancel" kind="danger" confirm="Close this payment link?" onConfirm={async () => { await api("POST", `/payment-requests/${r.id}/cancel`, {}); reload() }} />}
        </div> },
      ]} />
    </Card>}
    <Card title="Payments received" className="span-3">
      <Table rows={data.payments} empty="No payments recorded." cols={[
        { label: "Received", cell: (p: any) => date(p.received_at) },
        { label: "Amount", cell: (p: any) => money(p.amount_minor) },
        { label: "Channel", cell: (p: any) => <Badge value={p.channel === "gateway" ? "active" : "draft"} label={p.channel === "gateway" ? "Online" : "Manual"} /> },
        { label: "Method", cell: (p: any) => titleCase(p.method) },
        { label: "Reference", cell: (p: any) => <span className="oc-mono">{p.reference}</span> },
      ]} />
    </Card>
  </div>
}

const REQUEST_TONE: Record<string, string> = { created: "pending", pending: "pending", paid: "delivered", review: "grace", expired: "expired", cancelled: "cancelled", failed: "failed" }
export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [done, setDone] = useState(false)
  return <Btn kind="ghost" onClick={async () => { await navigator.clipboard.writeText(value); setDone(true); setTimeout(() => setDone(false), 2000) }}>{done ? "Copied" : label}</Btn>
}

/** Saves a numeric inline field on blur; on rejection restores the value and shows the server message on the input. */
function inlineSave(input: HTMLInputElement, current: number, saveFn: (n: number) => Promise<unknown>) {
  const n = Number(input.value)
  if (n === current) return
  saveFn(n).catch((err: Error) => { input.value = String(current); input.setCustomValidity(err.message); input.reportValidity() })
}

const SOURCE_LABEL: Record<string, string> = { plan: "Plan", addon: "Paid add-on", complimentary: "Complimentary" }
const BLOCK_LABEL: Record<string, string> = { switched_off: "Switched off", not_released: "Not released", prerequisite_missing: "Needs prerequisite" }
function FeaturesTab({ data }: { data: any }) {
  const can = useCan()
  const groups = new Map<string, any[]>()
  for (const f of data.features) groups.set(f.feature_group, [...(groups.get(f.feature_group) ?? []), f])
  return <>
    {!data.access.allowed && <Notice tone="warn">HR access is currently off ({data.access.status.replace(/_/g, " ")}), so HR receives no features until access is restored.</Notice>}
    <div className="oc-feature-groups">
      {[...groups].map(([g, list]) => (
        <Card key={g} title={g}>
          <ul className="oc-features">
            {list.map((f) => (
              <li key={f.feature_key} className={f.effective ? "on" : ""}>
                <div><strong>{f.label}</strong><small className="oc-mono">{f.feature_key}{f.requires_feature && ` · needs ${f.requires_feature}`}</small></div>
                <div className="oc-row">
                  {f.source && <Badge value={f.effective ? "active" : "draft"} label={SOURCE_LABEL[f.source]} />}
                  {f.blocked && <Badge value="suspended" label={BLOCK_LABEL[f.blocked]} />}
                  {f.catalogue_status !== "available" && <Badge value={f.catalogue_status} />}
                  {can("features.client") && data.client.lifecycle !== "archived" && <button type="button" className="oc-link" onClick={() => go(`/clients/${data.client.id}/feature?key=${f.feature_key}`)}>{f.override ? "Override set" : "Configure"}</button>}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      ))}
    </div>
  </>
}

function AddonsTab({ data, reload }: { data: any; reload: () => void }) {
  const can = useCan()
  const { client, limits, addons, usage, version } = data
  const live = (a: any) => a.status === "active" && Date.parse(a.ends_at) > Date.now()
  return <div className="oc-bento">
    <Card title="Effective limits" className="span-1">
      <Meter label="Employee seats" used={usage?.active_employees ?? 0} limit={limits.employees} />
      <p className="oc-muted">Plan {data.sub?.licensed_employees ?? 0} + add-on seats {limits.extra_seats}</p>
      <Meter label="Storage" used={usage?.storage_used_bytes ?? 0} limit={limits.storage_bytes} format={bytes} />
      <p className="oc-muted">{limits.storage_overridden ? "Custom quota override in effect." : `Plan ${bytes(version?.storage_bytes ?? 0)} + add-on ${bytes(limits.extra_storage_bytes)}`}</p>
      {usage?.breakdown_json && <dl className="oc-dl">{Object.entries(JSON.parse(usage.breakdown_json)).map(([k, v]) => <React.Fragment key={k}><dt>{titleCase(k)}</dt><dd>{bytes(v as number)}</dd></React.Fragment>)}</dl>}
      {can("storage.manage") && client.lifecycle !== "archived" && <Btn kind="ghost" onClick={() => go(`/clients/${client.id}/storage`)}>Set storage quota</Btn>}
    </Card>
    <Card title="Add-ons" className="span-2" actions={can("addons.manage") && data.sub && <Btn kind="primary" onClick={() => go(`/clients/${client.id}/addon`)}><Icon name="plus" /> Add-on</Btn>}>
      <Table rows={addons} empty="No add-ons." cols={[
        { label: "Add-on", cell: (a: any) => a.addon_type === "feature" ? <><strong>{a.feature_key}</strong><small>Module</small></> : a.addon_type === "employees" ? <><strong>+{a.quantity} seats</strong><small>Employees</small></> : <><strong>+{bytes(a.quantity)}</strong><small>Storage</small></> },
        { label: "Price / month", cell: (a: any) => money(a.price_minor) },
        { label: "Period", cell: (a: any) => `${date(a.starts_at)} → ${date(a.ends_at)}` },
        { label: "Status", cell: (a: any) => <Badge value={a.status === "active" && !live(a) ? "expired" : a.status} /> },
        { label: "", cell: (a: any) => can("addons.manage") && a.status === "active" && <ConfirmButton label="Revoke" kind="danger" confirm="Revoke now?" onConfirm={async () => { await api("POST", `/addons/${a.id}/revoke`, { revision: client.revision }); reload() }} /> },
      ]} />
    </Card>
  </div>
}

function BrandingTab({ data, logo, reload }: { data: any; logo: string | null; reload: () => void }) {
  const can = useCan()
  const b = data.branding ?? { brand_name: data.client.display_name, primary_color: "#826324", accent_color: "#252521" }
  const [preview, setPreview] = useState({ primary: b.primary_color, accent: b.accent_color, name: b.brand_name })
  const [file, setFile] = useState<File | null>(null)
  const [filePreview, setFilePreview] = useState<string | null>(null)
  const [upload, setUpload] = useState<{ busy: boolean; error?: Error }>({ busy: false })
  const editable = can("branding.manage") && data.client.lifecycle !== "archived"
  return <div className="oc-bento">
    <Card title="Brand identity" className="span-2">
      <Form submit="Save branding" onSubmit={async (fd) => { await api("PUT", `/clients/${data.client.id}/branding`, { brand_name: fd.get("brand_name"), primary_color: fd.get("primary_color"), accent_color: fd.get("accent_color"), revision: data.client.revision }); reload() }}>
        <Field label="Brand name" wide><input name="brand_name" maxLength={120} required defaultValue={b.brand_name} disabled={!editable} onChange={(e) => setPreview({ ...preview, name: e.target.value })} /></Field>
        <Field label="Primary colour"><input name="primary_color" type="color" defaultValue={b.primary_color} disabled={!editable} onChange={(e) => setPreview({ ...preview, primary: e.target.value })} /></Field>
        <Field label="Accent colour"><input name="accent_color" type="color" defaultValue={b.accent_color} disabled={!editable} onChange={(e) => setPreview({ ...preview, accent: e.target.value })} /></Field>
      </Form>
    </Card>
    <Card title="Preview in HR">
      <div className="oc-brand-preview" style={{ borderColor: preview.primary }}>
        <div className="bar" style={{ background: preview.primary }}>{(filePreview || logo) ? <img src={filePreview || logo!} alt="" /> : <span className="oc-avatar" style={{ background: preview.accent }}>{preview.name.slice(0, 1)}</span>}<strong>{preview.name}</strong></div>
        <div className="body"><span style={{ background: preview.accent }} /><span /><span /></div>
      </div>
    </Card>
    <Card title="Company logo" className="span-3">
      <div className="oc-logo-row">
        <div className="oc-logo-box">{filePreview || logo ? <img src={filePreview || logo!} alt="Company logo" /> : <span className="oc-muted">No logo</span>}</div>
        {editable && <div className="oc-stack">
          <input type="file" accept="image/png,image/jpeg,image/webp" aria-label="Choose logo image" onChange={(e) => {
            const f = e.target.files?.[0] ?? null; setFile(f); setUpload({ busy: false })
            if (f) { if (f.size > 512 * 1024) { setUpload({ busy: false, error: new Error("Logo must be 512 KB or smaller.") }); return } const r = new FileReader(); r.onload = () => setFilePreview(String(r.result)); r.readAsDataURL(f) } else setFilePreview(null)
          }} />
          <small className="oc-muted">PNG, JPEG or WebP up to 512 KB. Square images of at least 256 px look best. SVG is not accepted for security reasons.</small>
          {upload.error && <Notice tone="bad">{upload.error.message}</Notice>}
          <div className="oc-row">
            <Btn kind="primary" disabled={!file || !!upload.error} busy={upload.busy} onClick={async () => {
              if (!file) return
              setUpload({ busy: true })
              try { await api("PUT", `/clients/${data.client.id}/logo?revision=${data.client.revision}`, undefined, { bytes: file, type: file.type }); setFile(null); setFilePreview(null); setUpload({ busy: false }); reload() } catch (e) { setUpload({ busy: false, error: e as Error }) }
            }}>Upload logo</Btn>
            {data.branding?.logo_key && <ConfirmButton label="Remove logo" kind="danger" confirm="Remove the current logo?" onConfirm={async () => { await api("POST", `/clients/${data.client.id}/logo/remove`, { revision: data.client.revision }); reload() }} />}
          </div>
        </div>}
      </div>
    </Card>
  </div>
}

const DELIVERY_LABEL: Record<string, string> = { queued: "Queued", sending: "Sending", sent: "Sent", delivered: "Delivered", delivery_delayed: "Delayed", bounced: "Bounced", complained: "Marked as spam", failed: "Failed", cancelled: "Cancelled" }
const DELIVERY_TONE: Record<string, string> = { queued: "pending", sending: "pending", sent: "pending", delivered: "delivered", delivery_delayed: "grace", bounced: "failed", complained: "failed", failed: "failed", cancelled: "cancelled" }
function AdminsTab({ data, reload }: { data: any; reload: () => void }) {
  const can = useCan()
  const [resent, setResent] = useState<any>(null)
  const resend = async (i: any) => { const r = await api<any>("POST", `/invitations/${i.id}/resend`, {}); setResent(r); reload() }
  return <Card title="Client administrators" actions={can("invitations.manage") && ["draft", "onboarding", "active"].includes(data.client.lifecycle) && <Btn kind="primary" onClick={() => go(`/clients/${data.client.id}/invite`)}><Icon name="plus" /> Invite administrator</Btn>}>
    <p className="oc-muted">Administrators sign in to ONE CLICK HR with company code <b className="oc-mono">{data.client.company_code}</b> and an email one-time code. Accepting an invitation happens in HR.</p>
    {!data.email_configured && <Notice tone="warn">Invitation email is not switched on yet, so invitation links are shown once for you to share securely.</Notice>}
    {resent && (resent.invite_url
      ? <OneTime title={`New invitation link for ${resent.email}`} value={resent.invite_url} note={`The previous link no longer works. This one is shown only once and expires ${date(resent.expires_at)}.`} />
      : <Notice tone="ok">A new invitation email is on its way to {resent.email}. The previous link no longer works.</Notice>)}
    <Table rows={data.invitations} empty="No invitations sent yet." cols={[
      { label: "Person", cell: (i: any) => <><strong>{i.full_name}</strong><small>{i.email}</small></> },
      { label: "Role", cell: (i: any) => titleCase(i.role) },
      { label: "Status", cell: (i: any) => <Badge value={i.status === "pending" && Date.parse(i.expires_at) < Date.now() ? "expired" : i.status} /> },
      { label: "Email", cell: (i: any) => i.email_delivery ? <><Badge value={DELIVERY_TONE[i.email_delivery.status] ?? "draft"} label={DELIVERY_LABEL[i.email_delivery.status] ?? i.email_delivery.status} />{i.email_delivery.last_error && <small className="oc-error-text">{i.email_delivery.last_error}</small>}</> : <span className="oc-muted">Link shared manually</span> },
      { label: "Dates", cell: (i: any) => i.accepted_at ? `Accepted ${date(i.accepted_at)}` : i.revoked_at ? `Revoked ${date(i.revoked_at)}` : `Expires ${date(i.expires_at)}` },
      { label: "", cell: (i: any) => can("invitations.manage") && <div className="oc-row wrap">
        {i.status === "pending" && <ConfirmButton label="Resend" confirm="Send a new link? The current one stops working." onConfirm={() => resend(i)} />}
        {i.status !== "revoked" && <ConfirmButton label="Revoke" kind="danger" confirm={i.status === "accepted" ? "Remove this administrator?" : "Revoke invitation?"} onConfirm={async () => { await api("POST", `/invitations/${i.id}/revoke`); reload() }} />}
      </div> },
    ]} />
  </Card>
}

function ActivityTab({ id }: { id: string }) {
  const can = useCan()
  const { data, error, loading } = useLoad(() => (can("audit.view") ? api<any>("GET", `/audit?client_id=${id}&limit=100`) : Promise.resolve(null)), [id])
  if (!can("audit.view")) return <Notice>Only Super Admins can view the audit trail.</Notice>
  if (loading) return <Loading />
  return <Card title="Audit trail"><ErrorBox error={error} /><AuditList items={data?.items ?? []} /></Card>
}

export function AuditList({ items }: { items: any[] }) {
  return <Table rows={items} empty="No events." cols={[
    { label: "When", cell: (e: any) => dateTime(e.at) },
    { label: "Action", cell: (e: any) => <><Badge value={e.outcome} label={e.action} /></> },
    { label: "Actor", cell: (e: any) => e.actor_name ? <>{e.actor_name}<small>{e.actor_email}</small></> : titleCase(e.actor_type) },
    { label: "Client", cell: (e: any) => e.client_name ?? "—", className: "hide-sm" },
    { label: "Details", cell: (e: any) => <details className="oc-details"><summary>View</summary><pre>{JSON.stringify(e.details, null, 2)}</pre></details> },
  ]} />
}
