// Full-screen action pages for a client. Each has one Back button returning to the client workspace.
import React, { useEffect, useMemo, useState } from "react"
import { api, bytes, date, fromLocalInput, GB, go, money, rupees, titleCase, toLocalInput, useLoad, useRoute } from "../lib"
import { Btn, Card, ErrorBox, Field, Form, Loading, Notice, OneTime, Page, Stat, useCan } from "../ui"

function useClient(id: string) {
  return useLoad(() => api<any>("GET", "/clients/" + id), [id])
}
function Shell({ id, title, children, subtitle }: { id: string; title: string; subtitle?: React.ReactNode; children: (d: any, reload: () => void) => React.ReactNode }) {
  const { data, error, loading, reload } = useClient(id)
  return (
    <Page title={title} subtitle={data ? <>{data.client.display_name} · <span className="oc-mono">{data.client.company_code}</span>{subtitle && <> · {subtitle}</>}</> : undefined} back={"/clients/" + id}>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? <Loading /> : data && children(data, reload)}
    </Page>
  )
}

// ---------------------------------------------------------------- subscribe / renew / change plan
export function Subscribe({ id }: { id: string }) {
  const { query } = useRoute()
  const mode = (query.get("mode") ?? "start") as "start" | "renew" | "change"
  const onboarding = query.get("onboarding") === "1"
  const plans = useLoad(() => api<any[]>("GET", "/plans"))
  const title = { start: "Start subscription", renew: "Renew subscription", change: "Change plan" }[mode]
  return (
    <Shell id={id} title={title} subtitle={onboarding ? "Onboarding step 2 of 4" : undefined}>
      {(d) => plans.data ? <SubscribeForm d={d} mode={mode} plans={plans.data} onboarding={onboarding} /> : <><ErrorBox error={plans.error} /><Loading /></>}
    </Shell>
  )
}
function SubscribeForm({ d, mode, plans, onboarding }: { d: any; mode: string; plans: any[]; onboarding: boolean }) {
  const subId = new URLSearchParams(location.hash.split("?")[1]).get("sub")
  const base = d.subscriptions.find((s: any) => s.id === subId) ?? d.sub
  const versions = useMemo(() => plans.filter((p) => p.status === "active" && (!p.client_id || p.client_id === d.client.id)).flatMap((p) => p.versions.filter((v: any) => v.status === "published").map((v: any) => ({ ...v, plan: p }))), [plans, d.client.id])
  const [versionId, setVersionId] = useState<string>(mode === "renew" && base ? base.plan_version_id : versions[0]?.id ?? "")
  const ver = versions.find((v) => v.id === versionId)
  const [kind, setKind] = useState<"paid" | "trial">("paid")
  const [seats, setSeats] = useState<number>(base?.licensed_employees ?? ver?.employee_limit ?? 1)
  const [discount, setDiscount] = useState("")
  const [quote, setQuote] = useState<any>(null)
  const [quoteErr, setQuoteErr] = useState<Error | null>(null)
  useEffect(() => { if (ver && seats > ver.employee_limit) setSeats(ver.employee_limit) }, [versionId])
  useEffect(() => {
    if (!ver) return
    const t = setTimeout(() => {
      api("POST", "/quote", { client_id: d.client.id, plan_version_id: ver.id, licensed_employees: seats, discount: discount || undefined, kind, include_credit: mode === "change" && d.sub?.status === "active" }).then((q) => { setQuote(q); setQuoteErr(null) }, setQuoteErr)
    }, 200)
    return () => clearTimeout(t)
  }, [versionId, seats, discount, kind])
  if (!versions.length) return <Notice tone="warn">No plan versions are published yet. A Super Admin must publish a priced version under Plans first.</Notice>
  return <div className="oc-split">
    <Card title="Terms">
      <Form submit={mode === "start" ? (kind === "trial" ? "Start trial" : "Start subscription") : mode === "renew" ? "Renew" : "Change plan"} onSubmit={async (fd) => {
        const body: any = { plan_version_id: versionId, licensed_employees: seats, discount: discount || undefined, auto_renew: fd.get("auto_renew") === "on", grace_days: Number(fd.get("grace_days")), revision: d.client.revision }
        if (mode === "start") { body.kind = kind; if (fd.get("term_start")) body.term_start = fromLocalInput(String(fd.get("term_start"))); await api("POST", `/clients/${d.client.id}/subscriptions`, body) }
        else if (mode === "renew") await api("POST", `/subscriptions/${base.id}/renew`, body)
        else await api("POST", `/subscriptions/${base.id}/change-plan`, body)
        go(onboarding ? `/clients/${d.client.id}/invite?onboarding=1` : `/clients/${d.client.id}?tab=subscription`)
      }}>
        <Field label="Plan version" wide>
          <select value={versionId} onChange={(e) => setVersionId(e.target.value)} required>
            {versions.map((v) => <option key={v.id} value={v.id}>{v.plan.name} v{v.version} — {money(v.price_minor)}/{v.pricing_mode === "per_employee" ? "employee/" : ""}month · billed every {v.billing_months} mo · up to {v.employee_limit} employees{v.plan.kind === "custom" ? " · custom" : ""}</option>)}
          </select>
        </Field>
        {mode === "start" && <Field label="Type">
          <select value={kind} onChange={(e) => setKind(e.target.value as any)}>
            <option value="paid">Paid subscription</option>
            <option value="trial" disabled={!ver?.trial_days}>Free trial{ver?.trial_days ? ` (${ver.trial_days} days)` : " (not offered)"}</option>
          </select>
        </Field>}
        <Field label="Licensed employees" hint={`1 – ${ver?.employee_limit ?? "?"} for this plan. Add seat add-ons for mid-term growth.`}><input type="number" min={1} max={ver?.employee_limit} value={seats} onChange={(e) => setSeats(Math.max(1, Number(e.target.value)))} required /></Field>
        {kind === "paid" && <Field label="Discount (₹)" hint="Applied to this term only."><input inputMode="decimal" pattern="\d{1,10}(\.\d{1,2})?" value={discount} onChange={(e) => setDiscount(e.target.value)} placeholder="0.00" /></Field>}
        {mode === "start" && <Field label="Start" hint="Defaults to now. Up to 31 days back-dating allowed."><input name="term_start" type="datetime-local" /></Field>}
        <Field label="Grace period (days)" hint="HR access continues this long after the term ends."><input name="grace_days" type="number" min={0} max={30} defaultValue={base?.grace_days ?? 7} /></Field>
        <label className="oc-check"><input name="auto_renew" type="checkbox" defaultChecked={!!base?.auto_renew} /> Auto-renew at term end (invoice raised, payment recorded separately)</label>
      </Form>
    </Card>
    <Card title="Price summary" className="oc-sticky">
      <ErrorBox error={quoteErr} />
      {quote ? <dl className="oc-dl price">
        <dt>Rate</dt><dd>{money(quote.unit_price_minor)} {quote.pricing_mode === "per_employee" ? "× " + quote.licensed_employees + " employees" : "per company"} / month</dd>
        <dt>Billing period</dt><dd>{kind === "trial" ? `${ver?.trial_days} day trial` : `${quote.months} months`}</dd>
        <dt>Plan</dt><dd>{money(quote.base_amount_minor)}</dd>
        <dt>Add-ons</dt><dd>{money(quote.addons_amount_minor)}</dd>
        <dt>Discount</dt><dd>− {money(quote.discount_minor)}</dd>
        {quote.proration_credit_minor > 0 && <><dt>Unused credit</dt><dd>− {money(quote.proration_credit_minor)}</dd></>}
        <dt className="total">Total for term</dt><dd className="total">{money(quote.total_after_credit_minor ?? quote.total_amount_minor)}</dd>
      </dl> : <Loading label="Calculating" />}
      {mode === "renew" && d.sub && <p className="oc-muted">The new term starts {date(d.sub.term_end)}, straight after the current one.</p>}
      {mode === "change" && <p className="oc-muted">The new plan starts now. Unused value of the current paid term is credited.</p>}
      <p className="oc-muted">Features: {ver?.features.length ?? 0} included · Storage {bytes(ver?.storage_bytes)}</p>
    </Card>
  </div>
}

// ---------------------------------------------------------------- invitation
export function Invite({ id }: { id: string }) {
  const onboarding = new URLSearchParams(location.hash.split("?")[1]).get("onboarding") === "1"
  const [result, setResult] = useState<any>(null)
  return (
    <Shell id={id} title="Invite administrator" subtitle={onboarding ? "Onboarding step 3 of 4" : undefined}>
      {(d) => result ? <Card>
        {result.invite_url
          ? <OneTime title={`Invitation for ${result.email}`} value={result.invite_url} note={`Send this link to the administrator securely. It is shown only once and expires ${date(result.expires_at)}. They will verify their email with a one-time code in ONE CLICK HR (company code ${result.company_code}).`} />
          : <Notice tone="ok"><span><b>Invitation emailed to {result.email}.</b> It includes the company name, company code {result.company_code}, a single-use activation link and its expiry ({date(result.expires_at)}). Track delivery on the Administrators tab.</span></Notice>}
        <div className="oc-row"><Btn kind="primary" onClick={() => go(onboarding ? `/clients/${id}?tab=branding` : `/clients/${id}?tab=admins`)}>{onboarding ? "Continue to branding" : "Done"}</Btn></div>
      </Card> : <Card>
        <Form submit="Create invitation" onSubmit={async (fd) => setResult(await api("POST", `/clients/${id}/invitations`, { email: fd.get("email"), full_name: fd.get("full_name"), role: fd.get("role") }))}>
          <Field label="Full name"><input name="full_name" required minLength={2} maxLength={120} autoFocus defaultValue={d.invitations.length ? "" : d.client.contact_name} /></Field>
          <Field label="Email"><input name="email" type="email" required maxLength={254} defaultValue={d.invitations.length ? "" : d.client.contact_email} /></Field>
          <Field label="Role"><select name="role" defaultValue="client_admin"><option value="client_admin">Client administrator (owner)</option><option value="hr_admin">HR administrator</option></select></Field>
          {d.email_configured
            ? <Notice>A branded invitation email is sent automatically. Re-inviting the same email replaces the earlier link.</Notice>
            : <Notice tone="warn">Invitation email is not switched on yet: you will get a one-time link to share securely. Re-inviting the same email revokes the earlier link.</Notice>}
        </Form>
      </Card>}
    </Shell>
  )
}

// ---------------------------------------------------------------- add-on
export function AddonNew({ id }: { id: string }) {
  const features = useLoad(() => api<any[]>("GET", "/features"))
  const [type, setType] = useState("feature")
  const [feature, setFeature] = useState("")
  return (
    <Shell id={id} title="Add paid add-on">
      {(d) => {
        const owned = new Set(d.features.filter((f: any) => f.effective).map((f: any) => f.feature_key))
        const eligible = (features.data ?? []).filter((f) => f.addon_eligible && ["available", "beta"].includes(f.status) && !owned.has(f.feature_key))
        const selected = eligible.find((f) => f.feature_key === feature)
        return <Card>
          <Form submit="Add to client" onSubmit={async (fd) => {
            const body: any = { addon_type: type, price: fd.get("price"), note: fd.get("note"), starts_at: fromLocalInput(String(fd.get("starts_at"))), ends_at: fromLocalInput(String(fd.get("ends_at"))), revision: d.client.revision }
            if (type === "feature") body.feature_key = feature
            if (type === "employees") body.quantity = Number(fd.get("quantity"))
            if (type === "storage") body.quantity = Math.round(Number(fd.get("quantity")) * GB)
            await api("POST", `/clients/${id}/addons`, body)
            go(`/clients/${id}?tab=addons`)
          }}>
            <Field label="Add-on type"><select value={type} onChange={(e) => setType(e.target.value)}><option value="feature">Module / feature</option><option value="employees">Extra employee seats</option><option value="storage">Extra storage</option></select></Field>
            {type === "feature" && <Field label="Module" hint={eligible.length ? undefined : "Every add-on eligible module is already available to this client."}>
              <select value={feature} onChange={(e) => setFeature(e.target.value)} required><option value="">Choose…</option>{eligible.map((f) => <option key={f.feature_key} value={f.feature_key}>{f.label} ({f.feature_group}){f.addon_price_minor != null ? ` — list ${money(f.addon_price_minor)}/mo` : ""}</option>)}</select>
            </Field>}
            {type === "employees" && <Field label="Extra seats"><input name="quantity" type="number" min={1} max={100000} required /></Field>}
            {type === "storage" && <Field label="Extra storage (GB)"><input name="quantity" type="number" min={1} max={100000} required /></Field>}
            <Field label="Price per month (₹)"><input name="price" inputMode="decimal" pattern="\d{1,10}(\.\d{1,2})?" required key={feature} defaultValue={selected?.addon_price_minor != null ? rupees(selected.addon_price_minor) : ""} /></Field>
            <Field label="Starts"><input name="starts_at" type="datetime-local" defaultValue={toLocalInput(new Date().toISOString())} /></Field>
            <Field label="Ends" hint="Defaults to the end of the current term."><input name="ends_at" type="datetime-local" defaultValue={toLocalInput(d.sub?.term_end)} /></Field>
            <Field label="Note" wide><input name="note" maxLength={300} placeholder="Agreement or PO reference" /></Field>
          </Form>
        </Card>
      }}
    </Shell>
  )
}

// ---------------------------------------------------------------- payment
export function Payment({ id }: { id: string }) {
  const subId = new URLSearchParams(location.hash.split("?")[1]).get("sub")
  return (
    <Shell id={id} title="Record payment">
      {(d) => {
        const s = d.subscriptions.find((x: any) => x.id === subId)
        if (!s) return <Notice tone="bad">Subscription not found.</Notice>
        return <div className="oc-split">
          <Card>
            <Form submit="Record payment" onSubmit={async (fd) => {
              await api("POST", `/subscriptions/${s.id}/payments`, { amount: fd.get("amount"), method: fd.get("method"), reference: fd.get("reference"), received_at: fromLocalInput(String(fd.get("received_at"))) })
              go(`/clients/${id}?tab=subscription`)
            }}>
              <Field label="Amount received (₹)"><input name="amount" inputMode="decimal" pattern="\d{1,10}(\.\d{1,2})?" required defaultValue={rupees(s.balance_minor)} autoFocus /></Field>
              <Field label="Method"><select name="method" defaultValue="bank_transfer">{["bank_transfer", "upi", "cheque", "card", "cash", "other"].map((m) => <option key={m} value={m}>{titleCase(m)}</option>)}</select></Field>
              <Field label="Reference (UTR / cheque no.)"><input name="reference" required maxLength={120} className="oc-mono" /></Field>
              <Field label="Received on"><input name="received_at" type="datetime-local" defaultValue={toLocalInput(new Date().toISOString())} max={toLocalInput(new Date().toISOString())} /></Field>
              <Notice>Payments are permanent records and cannot be edited or deleted.</Notice>
            </Form>
          </Card>
          <Card title="Term">
            <div className="oc-stats compact">
              <Stat label="Term value" value={money(s.total_amount_minor)} />
              <Stat label="Paid" value={money(s.paid_minor)} />
              <Stat label="Balance" value={money(s.balance_minor)} tone="warn" />
            </div>
            <p className="oc-muted">{date(s.term_start)} → {date(s.term_end)}</p>
          </Card>
        </div>
      }}
    </Shell>
  )
}

// ---------------------------------------------------------------- online payment request
export function PayOnline({ id }: { id: string }) {
  const subId = new URLSearchParams(location.hash.split("?")[1]).get("sub")
  const status = useLoad(() => api<any>("GET", "/payments?channel=gateway"))
  const [created, setCreated] = useState<any>(null)
  return (
    <Shell id={id} title="Request online payment">
      {(d) => {
        const s = d.subscriptions.find((x: any) => x.id === subId)
        if (!s) return <Notice tone="bad">Subscription not found.</Notice>
        const gw = status.data?.gateway
        if (status.loading && !gw) return <Loading />
        if (gw && !gw.configured) return <Card><Notice tone="warn"><span><b>Online payments are not enabled yet.</b> No payment gateway has been selected. Record payments received by bank transfer, UPI or cheque with <button type="button" className="oc-link" onClick={() => go(`/clients/${id}/payment?sub=${s.id}`)}>Record payment</button>.</span></Notice></Card>
        if (created) return <Card>
          <OneTime title={`Payment link for ${money(created.amount_minor)}`} value={created.checkout_url} note={`The client pays on the gateway's secure page; card and bank details never reach ONE CLICK. The payment is recorded automatically when the gateway confirms it. Link expires ${date(created.expires_at)}.`} />
          {gw?.test_mode && <Notice tone="warn">Test gateway: no real money moves. Open the link to simulate a payment.</Notice>}
          <div className="oc-row"><Btn kind="primary" onClick={() => go(`/clients/${id}?tab=subscription`)}>Done</Btn></div>
        </Card>
        return <div className="oc-split">
          <Card>
            <Form submit="Create payment link" onSubmit={async (fd) => setCreated(await api("POST", `/subscriptions/${s.id}/payment-requests`, { amount: fd.get("amount"), expires_days: Number(fd.get("expires_days")), note: fd.get("note") }))}>
              <Field label="Amount (₹)" hint="Up to the outstanding balance of this term."><input name="amount" inputMode="decimal" pattern="\d{1,10}(\.\d{1,2})?" required defaultValue={rupees(s.balance_minor)} autoFocus /></Field>
              <Field label="Link valid for"><select name="expires_days" defaultValue="7">{[1, 3, 7, 14, 30].map((n) => <option key={n} value={n}>{n} day{n > 1 ? "s" : ""}</option>)}</select></Field>
              <Field label="Note" wide><input name="note" maxLength={300} placeholder="Shown to staff only, e.g. invoice reference" /></Field>
              <Notice>One open link per term. Duplicate gateway notifications and second charges are never booked twice; they are flagged for review.</Notice>
            </Form>
          </Card>
          <Card title="Term">
            <div className="oc-stats compact">
              <Stat label="Term value" value={money(s.total_amount_minor)} />
              <Stat label="Paid" value={money(s.paid_minor)} />
              <Stat label="Balance" value={money(s.balance_minor)} tone="warn" />
            </div>
            <p className="oc-muted">Gateway: {gw?.gateway ?? "—"}{gw?.test_mode ? " (test mode)" : ""}</p>
          </Card>
        </div>
      }}
    </Shell>
  )
}

// ---------------------------------------------------------------- reason-required actions
const REASONS: Record<string, { title: string; submit: string; note: string }> = {
  suspend: { title: "Suspend client", submit: "Suspend client", note: "HR access stops immediately for every user of this company. Data is retained." },
  archive: { title: "Archive client", submit: "Archive permanently", note: "Cancels the current subscription, revokes pending invitations and stops HR access. History is kept. This cannot be undone." },
  suspend_sub: { title: "Suspend subscription", submit: "Suspend subscription", note: "Use for billing holds such as overdue payment. HR access stops until resumed." },
  cancel_sub: { title: "Cancel subscription", submit: "Cancel subscription", note: "Ends the current term now. A new subscription is needed to restore access." },
}
export function ReasonAction({ id }: { id: string }) {
  const q = new URLSearchParams(location.hash.split("?")[1])
  const action = q.get("action") ?? ""
  const cfg = REASONS[action]
  if (!cfg) return <Page title="Unknown action" back={"/clients/" + id}><Notice tone="bad">Unknown action.</Notice></Page>
  return (
    <Shell id={id} title={cfg.title}>
      {(d) => <Card>
        <Notice tone="warn">{cfg.note}</Notice>
        <Form danger submit={cfg.submit} onSubmit={async (fd) => {
          const reason = fd.get("reason")
          if (action === "suspend" || action === "archive") await api("POST", `/clients/${id}/lifecycle`, { action, reason, revision: d.client.revision })
          else await api("POST", `/subscriptions/${q.get("sub")}/status`, { action: action === "suspend_sub" ? "suspend" : "cancel", reason, revision: d.client.revision })
          go(`/clients/${id}${action.endsWith("_sub") ? "?tab=subscription" : ""}`)
        }}>
          <Field label="Reason (recorded in the audit log)" wide><textarea name="reason" required minLength={3} maxLength={300} rows={3} autoFocus /></Field>
        </Form>
      </Card>}
    </Shell>
  )
}

// ---------------------------------------------------------------- feature override
export function FeatureOverride({ id }: { id: string }) {
  const can = useCan()
  const key = new URLSearchParams(location.hash.split("?")[1]).get("key") ?? ""
  return (
    <Shell id={id} title="Configure feature">
      {(d) => {
        const f = d.features.find((x: any) => x.feature_key === key)
        if (!f) return <Notice tone="bad">Unknown feature.</Notice>
        const included = !!f.source && f.source !== "complimentary"
        return <Card title={f.label}>
          <p className="oc-muted">{included ? `Included via ${f.source === "plan" ? "the plan" : "a paid add-on"}.` : f.source === "complimentary" ? "Granted as a complimentary feature." : "Not included in this client's plan or add-ons."} {f.requires_feature && `Requires “${f.requires_feature}”.`}</p>
          {f.override && <Notice>Current override: {f.override.enabled ? "enabled" : "switched off"} — “{f.override.reason}”</Notice>}
          <Form submit="Apply" onSubmit={async (fd) => {
            const choice = String(fd.get("choice"))
            await api("PUT", `/clients/${id}/features/${key}`, { enabled: choice === "clear" ? null : choice === "on", reason: fd.get("reason") || undefined, revision: d.client.revision })
            go(`/clients/${id}?tab=features`)
          }}>
            <Field label="Setting" wide>
              <select name="choice" defaultValue={f.override ? (f.override.enabled ? "on" : "off") : included ? "off" : "on"}>
                {included && <option value="off">Switch off for this client</option>}
                {!included && <option value="on" disabled={!can("features.complimentary")}>Grant complimentary access{!can("features.complimentary") ? " (Super Admin only)" : ""}</option>}
                {f.override && <option value="clear">Remove override (use plan and add-ons)</option>}
              </select>
            </Field>
            <Field label="Reason" wide hint="Required for enabling or switching off; recorded in the audit log."><input name="reason" maxLength={300} /></Field>
          </Form>
        </Card>
      }}
    </Shell>
  )
}

// ---------------------------------------------------------------- storage quota
export function StorageQuota({ id }: { id: string }) {
  return (
    <Shell id={id} title="Storage quota">
      {(d) => <Card>
        <p className="oc-muted">Plan allowance {bytes(d.version?.storage_bytes ?? 0)} + add-ons {bytes(d.limits.extra_storage_bytes)}. In use: {bytes(d.usage?.storage_used_bytes ?? 0)}.</p>
        <Form submit="Save quota" onSubmit={async (fd) => {
          const v = String(fd.get("gb") ?? "").trim()
          await api("PUT", `/clients/${id}/storage`, { quota_bytes: v === "" ? null : Math.round(Number(v) * GB), revision: d.client.revision })
          go(`/clients/${id}?tab=addons`)
        }}>
          <Field label="Custom quota (GB)" hint="Leave empty to use the plan allowance plus add-ons. Cannot be set below current usage."><input name="gb" type="number" min={0} step="0.5" defaultValue={d.client.storage_quota_override_bytes != null ? (d.client.storage_quota_override_bytes / GB).toString() : ""} /></Field>
        </Form>
      </Card>}
    </Shell>
  )
}
