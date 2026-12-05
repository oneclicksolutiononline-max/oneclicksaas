// Legacy modules (invoices & billing, support, platform, archived records) served through the Worker's
// authenticated Supabase bridge. Same sidebar, same full-screen pages, same single Back button.
import React, { useMemo, useState } from "react"
import { api, bytes, date, dateTime, go, titleCase, useLoad } from "../lib"
import { Badge, Btn, Card, ConfirmButton, Empty, ErrorBox, Field, Form, Loading, Notice, OneTime, Page, Table } from "../ui"

type Action = { key: string; label: string; scope: "row" | "module"; read: boolean }
type FieldDef = { name: string; label: string; type: string; options?: string[]; ref?: string; refLabel?: string; optional?: boolean; max?: number }
type Module = { key: string; title: string; group: string; cols: string[]; fields: FieldDef[] | null; appendOnly: boolean; can_manage: boolean; actions: Action[] }
type Catalogue = { configured: boolean; groups: Record<string, string>; modules: Module[] }

const useCatalogue = () => useLoad<Catalogue>(() => api("GET", "/legacy"))
const listRows = (key: string) => api<{ rows: any[] }>("GET", `/legacy/${key}`).then((r) => r.rows)

/** Columns that point at another legacy module, shown by their label instead of a UUID. */
const REFS: Record<string, [string, (r: any) => string]> = {
  company_id: ["companies", (r) => `${r.name} (${r.code})`],
  invoice_id: ["invoices", (r) => r.invoice_no],
  product_id: ["products", (r) => r.name],
  plan_id: ["plans", (r) => r.name],
}
/** Loads the label maps a module's columns need; modules the role cannot read are skipped quietly. */
function useRefs(cols: string[]) {
  const need = cols.filter((c) => REFS[c])
  return useLoad<Record<string, Map<string, string>>>(async () => {
    const out: Record<string, Map<string, string>> = {}
    await Promise.all(need.map(async (c) => {
      const [mod, label] = REFS[c]
      try { out[c] = new Map((await listRows(mod)).map((r) => [r.id, label(r)])) } catch { /* no access: show the id */ }
    }))
    return out
  }, [need.join(",")])
}

const inr = (minor: unknown, currency = "INR") => new Intl.NumberFormat("en-IN", { style: "currency", currency: String(currency || "INR"), maximumFractionDigits: 2 }).format(Number(minor ?? 0) / 100)
function cell(col: string, row: any, refs?: Record<string, Map<string, string>>) {
  const v = row[col]
  if (v === null || v === undefined || v === "") return "—"
  if (REFS[col]) return refs?.[col]?.get(v) ?? <code className="oc-mono">{String(v).slice(0, 8)}</code>
  if (col.endsWith("_minor")) return inr(v, row.currency)
  if (col.endsWith("_bytes")) return bytes(Number(v))
  if (typeof v === "boolean") return v ? "Yes" : "No"
  if (col.endsWith("_at")) return dateTime(v)
  if (col.endsWith("_on")) return date(v)
  if (["status", "state", "term_state", "payment_state", "effective_state", "onboarding_status", "priority", "payment_status"].includes(col)) return <Badge value={String(v)} />
  if (typeof v === "object") return JSON.stringify(v).slice(0, 80)
  return String(v)
}
const colLabel = (c: string) => titleCase(c.replace(/_minor$/, "").replace(/_id$/, "").replace(/_bytes$/, " size"))

function NotConnected() {
  return <Card><Notice tone="warn"><span><b>The legacy modules are not connected yet.</b> They are served from the existing ONE CLICK SaaS (Supabase) through a dedicated, MFA-protected bridge account. Once the owner approves and the bridge account is configured, these pages fill in automatically. Nothing else in the Control Center depends on it.</span></Notice></Card>
}

/** Resolves the module from the catalogue (permissions are applied server-side) and renders children. */
function WithModule({ moduleKey, title, children }: { moduleKey: string; title?: string; children: (m: Module, cat: Catalogue) => React.ReactNode }) {
  const cat = useCatalogue()
  const m = cat.data?.modules.find((x) => x.key === moduleKey)
  return (
    <Page title={title ?? m?.title ?? "Legacy module"} subtitle={m ? cat.data?.groups[m.group] : undefined}>
      {cat.loading && !cat.data ? <Loading /> : cat.error ? <ErrorBox error={cat.error} onRetry={cat.reload} />
        : !m ? <Notice tone="bad">This module is not available for your role.</Notice>
          : !cat.data!.configured ? <NotConnected /> : children(m, cat.data!)}
    </Page>
  )
}

// ---------------------------------------------------------------- hub: every module the role can open
export function LegacyHub() {
  const cat = useCatalogue()
  return (
    <Page title="Legacy records" subtitle="Records kept in the existing ONE CLICK SaaS for reference and reconciliation after the import" back={null}>
      {cat.loading && !cat.data ? <Loading /> : cat.error ? <ErrorBox error={cat.error} onRetry={cat.reload} /> : <>
        {!cat.data!.configured && <NotConnected />}
        {Object.entries(cat.data!.groups).map(([g, label]) => {
          const mods = cat.data!.modules.filter((m) => m.group === g)
          if (!mods.length) return null
          return <Card key={g} title={label}>
            <div className="oc-hub">{mods.map((m) => <button key={m.key} type="button" className="oc-hub-item" onClick={() => go("/legacy/" + m.key)}><b>{m.title}</b><small>{m.can_manage ? "View and manage" : "View only"}</small></button>)}</div>
          </Card>
        })}
        <Notice>Clients, plans, subscriptions, staff and audit now live in the Control Center. The legacy copies above are read-only.</Notice>
      </>}
    </Page>
  )
}

// ---------------------------------------------------------------- module list
export function LegacyModule({ moduleKey }: { moduleKey: string }) {
  return <WithModule moduleKey={moduleKey}>{(m) => <ModuleTable m={m} />}</WithModule>
}
function ModuleTable({ m }: { m: Module }) {
  const rows = useLoad(() => listRows(m.key), [m.key])
  const refs = useRefs(m.cols)
  const [q, setQ] = useState("")
  const moduleActions = m.actions.filter((a) => a.scope === "module")
  const rowActions = m.actions.filter((a) => a.scope === "row")
  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase()
    if (!s) return rows.data ?? []
    return (rows.data ?? []).filter((r) => m.cols.some((c) => String(REFS[c] ? refs.data?.[c]?.get(r[c]) ?? "" : r[c] ?? "").toLowerCase().includes(s)))
  }, [rows.data, refs.data, q, m.cols])
  const cols = m.cols.map((c) => ({ label: colLabel(c), cell: (r: any) => cell(c, r, refs.data), className: c.endsWith("_minor") ? "num" : undefined }))
  const canEdit = m.can_manage && !!m.fields && !m.appendOnly
  if (rowActions.length || canEdit) cols.push({ label: "Actions", className: "oc-actions-cell", cell: (r: any) => <RowActions m={m} row={r} actions={rowActions} canEdit={canEdit} onDone={rows.reload} /> })
  return (
    <Card actions={<>
      {m.can_manage && m.fields && <Btn kind="primary" onClick={() => go(`/legacy/${m.key}/new`)}>{m.appendOnly ? "Record" : "Add"} {m.title.toLowerCase().replace(/s$/, "")}</Btn>}
      {moduleActions.map((a) => <Btn key={a.key} kind="primary" onClick={() => go(`/legacy/${m.key}/_/${a.key}`)}>{a.label}</Btn>)}
    </>}>
      <div className="oc-toolbar"><input type="search" placeholder="Search" aria-label={`Search ${m.title}`} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      {rows.loading && !rows.data ? <Loading /> : rows.error ? <ErrorBox error={rows.error} onRetry={rows.reload} /> : <Table rows={filtered} cols={cols} empty="No records." />}
    </Card>
  )
}

/** Actions that change data immediately get an inline confirmation; the rest open a full-screen page. */
const INLINE: Record<string, string> = { cancel_payment: "Close this unpaid payment link permanently?", revoke: "Revoke this credential? Apps using it stop working.", generate_invoice: "Generate a draft tax invoice for this term?" }
function RowActions({ m, row, actions, canEdit, onDone }: { m: Module; row: any; actions: Action[]; canEdit: boolean; onDone: () => void }) {
  const visible = actions.filter((a) => applies(m.key, a.key, row))
  return <div className="oc-row" onClick={(e) => e.stopPropagation()}>
    {canEdit && <Btn kind="ghost" onClick={() => go(`/legacy/${m.key}/${row.id}/edit`)}>Edit</Btn>}
    {visible.map((a) => INLINE[a.key]
      ? <ConfirmButton key={a.key} label={a.label} confirm={INLINE[a.key]} kind={a.key === "generate_invoice" ? "default" : "danger"} onConfirm={async () => { await api("POST", `/legacy/${m.key}/${row.id}/${a.key}`, {}); onDone() }} />
      : a.key === "download" ? <DownloadButton key={a.key} id={row.id} filename={row.filename} />
        : <Btn key={a.key} kind="ghost" onClick={() => go(`/legacy/${m.key}/${row.id}/${a.key}`)}>{a.label}</Btn>)}
  </div>
}
/** Mirrors the legacy app's button visibility so staff are not offered actions the database would refuse. */
function applies(mod: string, action: string, r: any) {
  if (mod === "billing_drafts") {
    const issued = r.kind === "proforma" && !!r.submitted_at, open = issued && !r.payment_received_at && !r.payment_cancelled_at
    if (action === "prepare_payment") return r.kind === "proforma" && !r.submitted_at
    if (action === "confirm_received" || action === "cancel_payment") return open
  }
  if (mod === "license_clients" && action === "revoke") return r.enabled !== false
  if (mod === "documents" && action === "download") return r.status === "uploaded"
  if (mod === "subscription_terms" && action === "generate_invoice") return r.term_state !== "invoiced"
  return true
}

function DownloadButton({ id, filename }: { id: string; filename?: string }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  return <>
    <Btn kind="ghost" busy={busy} onClick={async () => {
      setBusy(true); setErr(null)
      try {
        const res = await fetch(`/api/v1/legacy/documents/${id}/download`, { headers: { "X-OC-Control": "1" }, credentials: "same-origin", cache: "no-store" })
        if (!res.ok) { const j = await res.json().catch(() => null); throw new Error(j?.error?.message ?? "Download failed.") }
        const url = URL.createObjectURL(await res.blob())
        const a = document.createElement("a"); a.href = url; a.download = filename || "document"; a.click()
        setTimeout(() => URL.revokeObjectURL(url), 10000)
      } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
    }}>Download</Btn>
    {err && <em className="oc-inline-error">{err}</em>}
  </>
}

// ---------------------------------------------------------------- create / edit (declared fields only)
export function LegacyRecordForm({ moduleKey, id }: { moduleKey: string; id?: string }) {
  return <WithModule moduleKey={moduleKey} title={id ? "Edit record" : "New record"}>{(m) => <RecordForm m={m} id={id} />}</WithModule>
}
function RecordForm({ m, id }: { m: Module; id?: string }) {
  const rows = useLoad(() => (id ? listRows(m.key) : Promise.resolve([])), [m.key, id])
  const refFields = (m.fields ?? []).filter((f) => f.type === "ref")
  const refs = useLoad(async () => Object.fromEntries(await Promise.all(refFields.map(async (f) => [f.name, await listRows(f.ref!)] as const))), [m.key])
  if (!m.can_manage || !m.fields) return <Notice tone="bad">Your role cannot change this module.</Notice>
  if (rows.loading || refs.loading) return <Loading />
  if (rows.error || refs.error) return <ErrorBox error={rows.error ?? refs.error} />
  const current = id ? rows.data!.find((r) => r.id === id) : null
  if (id && !current) return <Notice tone="bad">Record not found.</Notice>
  return (
    <Card>
      <Form submit={id ? "Save changes" : "Save"} onSubmit={async (fd) => {
        const body: Record<string, unknown> = {}
        for (const f of m.fields!) {
          if (f.type === "bool") body[f.name] = fd.get(f.name) === "on"
          else if (f.type === "datetime") { const v = String(fd.get(f.name) ?? ""); body[f.name] = v ? new Date(v).toISOString() : "" }
          else body[f.name] = fd.get(f.name) ?? ""
        }
        if (id) await api("PATCH", `/legacy/${m.key}/${id}`, body)
        else await api("POST", `/legacy/${m.key}`, body)
        go("/legacy/" + m.key)
      }}>
        {m.fields.map((f) => <InputFor key={f.name} f={f} value={current?.[f.name]} options={refs.data?.[f.name]} />)}
        {m.appendOnly && <Notice>Recorded payments are permanent. Check the amount and reference against the bank or UPI statement before saving.</Notice>}
      </Form>
    </Card>
  )
}
function InputFor({ f, value, options }: { f: FieldDef; value?: any; options?: any[] }) {
  const req = !f.optional
  switch (f.type) {
    case "ref": return <Field label={f.label}><select name={f.name} required={req} defaultValue={value ?? ""}><option value="" disabled>Select…</option>{(options ?? []).map((o) => <option key={o.id} value={o.id}>{o[f.refLabel ?? "name"]}{o.code ? ` (${o.code})` : ""}</option>)}</select></Field>
    case "select": return <Field label={f.label}><select name={f.name} required={req} defaultValue={value ?? f.options?.[0]}>{f.options!.map((o) => <option key={o} value={o}>{titleCase(o)}</option>)}</select></Field>
    case "money": return <Field label={f.label}><input name={f.name} inputMode="decimal" pattern="\d{1,10}(\.\d{1,2})?" required={req} defaultValue={value != null ? (Number(value) / 100).toFixed(2) : ""} /></Field>
    case "bool": return <Field label={f.label}><input type="checkbox" name={f.name} defaultChecked={value ?? true} /></Field>
    case "datetime": return <Field label={f.label}><input type="datetime-local" name={f.name} required={req} /></Field>
    case "textarea": return <Field label={f.label} wide><textarea name={f.name} rows={4} maxLength={2000} required={req} defaultValue={value ?? ""} /></Field>
    case "code": return <Field label={f.label} hint="2–32 characters: A–Z, 0–9, hyphen, underscore"><input name={f.name} className="oc-upper" pattern="[A-Za-z0-9][A-Za-z0-9_\-]{1,31}" required={req} defaultValue={value ?? ""} /></Field>
    default: return <Field label={f.label}><input name={f.name} maxLength={f.max ?? 160} required={req} defaultValue={value ?? ""} /></Field>
  }
}

// ---------------------------------------------------------------- action pages
export function LegacyAction({ moduleKey, id, action }: { moduleKey: string; id?: string; action: string }) {
  const cat = useCatalogue()
  const a = cat.data?.modules.find((x) => x.key === moduleKey)?.actions.find((x) => x.key === action)
  return <WithModule moduleKey={moduleKey} title={a?.label ?? "Action"}>{(m) => !a ? <Notice tone="bad">This action is not available for your role.</Notice> : <ActionBody m={m} id={id} action={action} />}</WithModule>
}
function ActionBody({ m, id, action }: { m: Module; id?: string; action: string }) {
  switch (`${m.key}.${action}`) {
    case "billing_drafts.create_draft": return <CreateDraft />
    case "billing_drafts.prepare_payment": return <PreparePayment id={id!} />
    case "billing_drafts.confirm_received": return <ConfirmReceived id={id!} />
    case "billing_drafts.print": case "invoices.print": case "invoice_payments.receipt": return <PrintView mod={m.key} id={id!} action={action} />
    case "companies.ledger": return <Ledger id={id!} />
    case "license_clients.create_key": return <CreateKey />
    case "documents.upload": return <UploadDocument />
  }
  return <Notice tone="bad">Unknown action.</Notice>
}

function CreateDraft() {
  const data = useLoad(async () => { const [subs, companies] = await Promise.all([listRows("subscriptions"), listRows("companies")]); return { subs, companies } })
  if (data.loading) return <Loading />
  if (data.error) return <ErrorBox error={data.error} />
  const name = (cid: string) => data.data!.companies.find((c) => c.id === cid)
  const eligible = data.data!.subs.filter((s) => name(s.company_id) && name(s.company_id).status !== "archived")
  if (!eligible.length) return <Empty title="No legacy subscriptions">Proforma and tax invoices are issued against subscriptions in the legacy system.</Empty>
  return (
    <Card>
      <Form submit="Create draft" onSubmit={async (fd) => {
        await api("POST", "/legacy/billing_drafts/_/create_draft", { subscription: fd.get("subscription"), kind: fd.get("kind"), months: Number(fd.get("months")), gst: Number(fd.get("gst")), tax_mode: fd.get("tax_mode"), sac: fd.get("sac"), place: fd.get("place") })
        go("/legacy/billing_drafts")
      }}>
        <Field label="Company subscription" wide><select name="subscription" required>{eligible.map((s) => <option key={s.id} value={s.id}>{name(s.company_id).name} · {s.state}</option>)}</select></Field>
        <Field label="Document type"><select name="kind"><option value="proforma">Proforma invoice</option><option value="tax_draft">Tax invoice draft</option></select></Field>
        <Field label="Billing months"><input name="months" type="number" min={1} max={120} defaultValue={1} required /></Field>
        <Field label="GST rate (%)" hint="Confirm the applicable rate"><input name="gst" type="number" min={0} max={100} step="0.01" required /></Field>
        <Field label="Tax treatment"><select name="tax_mode"><option value="cgst_sgst">CGST + SGST</option><option value="igst">IGST</option><option value="none">No GST</option></select></Field>
        <Field label="SAC" hint="Verify the classification"><input name="sac" maxLength={20} required /></Field>
        <Field label="Place of supply (state)"><input name="place" maxLength={60} required /></Field>
      </Form>
    </Card>
  )
}

function PreparePayment({ id }: { id: string }) {
  const data = useLoad(async () => { const [docs, terms] = await Promise.all([listRows("billing_drafts"), listRows("subscription_terms")]); return { doc: docs.find((d) => d.id === id), terms } })
  if (data.loading) return <Loading />
  if (data.error) return <ErrorBox error={data.error} />
  const doc = data.data!.doc
  if (!doc) return <Notice tone="bad">Document not found.</Notice>
  const terms = data.data!.terms.filter((t) => !doc.subscription_id || t.subscription_id === doc.subscription_id)
  return (
    <div className="oc-split">
      <Card>
        <Form submit="Submit proforma" onSubmit={async (fd) => { await api("POST", `/legacy/billing_drafts/${id}/prepare_payment`, { term: fd.get("term") }); go("/legacy/billing_drafts") }}>
          <Field label="Unpaid term" wide hint="The legacy system checks that the term matches this proforma's amount and period."><select name="term" required>{terms.map((t) => <option key={t.id} value={t.id}>{date(t.starts_at)} – {date(t.ends_at)} · {t.licensed_users} users · {inr(t.agreed_total_minor)}</option>)}</select></Field>
          <Notice>Submitting issues the proforma number and its payment link. It is a payment request, not a GST tax invoice.</Notice>
        </Form>
      </Card>
      <Card title="Proforma"><p><b>{doc.description}</b></p><p>{inr(doc.total_minor, doc.currency)}</p></Card>
    </div>
  )
}

function ConfirmReceived({ id }: { id: string }) {
  const data = useLoad(() => listRows("billing_drafts").then((d) => d.find((x) => x.id === id)))
  if (data.loading) return <Loading />
  if (data.error) return <ErrorBox error={data.error} />
  const doc = data.data
  if (!doc) return <Notice tone="bad">Document not found.</Notice>
  return (
    <Card>
      <Form submit="Confirm payment received" onSubmit={async (fd) => {
        if (fd.get("reviewed") !== "on") throw new Error("Confirm that you reviewed the bank or UPI statement.")
        await api("POST", `/legacy/billing_drafts/${id}/confirm_received`, { amount: fd.get("amount"), method: fd.get("method"), reference: fd.get("reference"), paid_at: new Date(String(fd.get("paid_at"))).toISOString(), reviewed: true })
        go("/legacy/billing_drafts")
      }}>
        <Field label="Amount received (₹)" hint={`Must equal the proforma total, ${inr(doc.total_minor, doc.currency)}`}><input name="amount" inputMode="decimal" required defaultValue={(Number(doc.total_minor) / 100).toFixed(2)} /></Field>
        <Field label="Method"><select name="method">{["bank_transfer", "upi", "card", "cash", "other"].map((o) => <option key={o} value={o}>{titleCase(o)}</option>)}</select></Field>
        <Field label="Transaction reference"><input name="reference" maxLength={160} required /></Field>
        <Field label="Payment date and time"><input name="paid_at" type="datetime-local" required /></Field>
        <label className="oc-check wide"><input type="checkbox" name="reviewed" required /> I reviewed the bank or UPI statement and the amount matches.</label>
      </Form>
    </Card>
  )
}

function CreateKey() {
  const products = useLoad(() => listRows("products"))
  const [made, setMade] = useState<{ token: string; label: string } | null>(null)
  if (made) return <Card>
    <OneTime title={`Credential for ${made.label}`} value={made.token} note="Copy it now: only its fingerprint is stored, so it cannot be shown again. Give it to the product securely." />
    <div className="oc-row"><Btn kind="primary" onClick={() => go("/legacy/license_clients")}>Done</Btn></div>
  </Card>
  if (products.loading) return <Loading />
  if (products.error) return <ErrorBox error={products.error} />
  return (
    <Card>
      <Form submit="Issue credential" onSubmit={async (fd) => {
        const r = await api<any>("POST", "/legacy/license_clients/_/create_key", { product_id: fd.get("product_id"), label: fd.get("label") })
        setMade({ token: r.token, label: String(fd.get("label")) })
      }}>
        <Field label="Product"><select name="product_id" required>{products.data!.filter((p) => p.active !== false).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
        <Field label="Label"><input name="label" maxLength={100} required placeholder="e.g. HR production" /></Field>
      </Form>
    </Card>
  )
}

function UploadDocument() {
  const companies = useLoad(() => listRows("companies"))
  if (companies.loading) return <Loading />
  if (companies.error) return <ErrorBox error={companies.error} />
  return (
    <Card>
      <Form submit="Upload" onSubmit={async (fd) => {
        const file = fd.get("file") as File | null
        if (!file || !file.size) throw new Error("Choose a file.")
        if (file.size > 10 * 1024 * 1024) throw new Error("Files must be 10 MB or smaller.")
        const qs = new URLSearchParams({ company_id: String(fd.get("company_id")), category: String(fd.get("category")), filename: file.name })
        await api("PUT", `/legacy/documents/upload?${qs}`, undefined, { bytes: file, type: file.type })
        go("/legacy/documents")
      }}>
        <Field label="Company"><select name="company_id" required>{companies.data!.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.code})</option>)}</select></Field>
        <Field label="Category"><select name="category">{["agreement", "registration", "tax", "other"].map((o) => <option key={o} value={o}>{titleCase(o)}</option>)}</select></Field>
        <Field label="File" wide hint="PDF, PNG or JPEG, up to 10 MB"><input type="file" name="file" accept="application/pdf,image/png,image/jpeg" required /></Field>
      </Form>
    </Card>
  )
}

// ---------------------------------------------------------------- printable documents
function Paper({ title, subtitle, number, when, children }: { title: string; subtitle: string; number: string; when?: string; children: React.ReactNode }) {
  return (
    <>
      <div className="oc-row oc-no-print"><Btn kind="primary" onClick={() => window.print()}>Print / save as PDF</Btn></div>
      <article className="oc-paper">
        <header className="oc-paper-head"><img src="/branding/one-click-wordmark-hd.svg" alt="ONE CLICK SOLUTION" /><div><h2>{title}</h2><p>{number}</p><p>{when ? new Date(when).toLocaleDateString("en-IN") : ""}</p></div></header>
        <p className="oc-muted">{subtitle}</p>
        {children}
      </article>
    </>
  )
}
function Party({ heading, obj, fields }: { heading: string; obj: any; fields: [string, string][] }) {
  return <section className="oc-paper-party"><h3>{heading}</h3>{fields.filter(([, k]) => obj?.[k]).map(([l, k]) => <p key={k}>{l ? `${l}: ` : ""}{obj[k]}</p>)}</section>
}
function PaperTable({ head, rows }: { head: string[]; rows: React.ReactNode[][] }) {
  return <table className="oc-paper-table"><thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead><tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c ?? "—"}</td>)}</tr>)}</tbody></table>
}

function PrintView({ mod, id, action }: { mod: string; id: string; action: string }) {
  const data = useLoad<any>(() => api("GET", `/legacy/${mod}/${id}/${action}`), [mod, id, action])
  if (data.loading) return <Loading />
  if (data.error) return <ErrorBox error={data.error} onRetry={data.reload} />
  const { document: r, invoice: inv, payment } = data.data
  if (payment) {
    return <Paper title="PAYMENT RECEIPT" subtitle="Recorded payment · Not independent bank confirmation" number={"RC-" + payment.id} when={payment.paid_at}>
      {r && <div className="oc-paper-parties"><Party heading="Received by" obj={r.issuer} fields={[["", "legal_name"], ["Address", "address"], ["GSTIN", "gstin"]]} /><Party heading="Received from" obj={r.recipient} fields={[["", "name"], ["Address", "address"]]} /></div>}
      <PaperTable head={["Invoice", "Method", "Reference", "Amount received"]} rows={[[inv.invoice_no, titleCase(payment.method), payment.reference, inr(payment.amount_minor, payment.currency)]]} />
      <p className="oc-paper-total">Received · {inr(payment.amount_minor, payment.currency)}</p>
      <p>Authorized signatory: ____________________</p>
    </Paper>
  }
  const tax = !!inv, issued = tax || (r.kind === "proforma" && r.submitted_at)
  const half = Number(r.tax_minor) / 2
  return (
    <Paper title={tax ? "TAX INVOICE" : r.kind === "proforma" ? "PROFORMA INVOICE" : "TAX INVOICE DRAFT"} subtitle={tax ? "Original for recipient · Reviewed by issuer" : issued ? "Proforma — not a tax invoice" : "DRAFT — NOT ISSUED"}
      number={inv?.invoice_no || r.document_no || "Draft"} when={inv?.issued_at || r.submitted_at || r.created_at}>
      <div className="oc-paper-parties">
        <Party heading="Supplier" obj={r.issuer} fields={[["", "legal_name"], ["Address", "address"], ["GSTIN", "gstin"], ["PAN", "pan"], ["Udyam", "udyam"], ["Email", "contact_email"], ["Phone", "phone"]]} />
        <Party heading="Bill to" obj={r.recipient} fields={[["", "name"], ["Address", "address"], ["GSTIN", "gstin"], ["Email", "email"], ["Company code", "code"]]} />
      </div>
      <p>Place of supply: {r.place_of_supply} · SAC: {r.sac}{tax ? " · Reverse charge: No" : ""}{inv?.due_on ? ` · Payment due: ${date(inv.due_on)}` : ""}</p>
      <PaperTable head={["Description", "Users", "Months", "Rate / month", "Taxable value"]} rows={[[r.description, r.licensed_users, r.billing_months, inr(r.unit_minor, r.currency), inr(r.subtotal_minor, r.currency)]]} />
      <div className="oc-paper-totals">
        <p>Subtotal · {inr(r.subtotal_minor, r.currency)}</p>
        {r.tax_mode === "cgst_sgst"
          ? <><p>CGST {Number(r.gst_rate) / 2}% · {inr(half, r.currency)}</p><p>SGST {Number(r.gst_rate) / 2}% · {inr(half, r.currency)}</p></>
          : <p>{String(r.tax_mode).toUpperCase()} {r.gst_rate}% · {inr(r.tax_minor, r.currency)}</p>}
        <p className="oc-paper-total">Total · {inr(r.total_minor, r.currency)}</p>
      </div>
      {tax ? <p>Authorized signatory: ____________________</p>
        : r.kind === "proforma" ? <p>Proforma is a payment request, not a GST tax invoice.{r.payment_received_at ? " Payment received." : r.payment_cancelled_at ? " Payment link closed." : ""}</p>
          : <p>Draft only — not a payment request.</p>}
    </Paper>
  )
}

function Ledger({ id }: { id: string }) {
  const data = useLoad<any>(async () => { const [ledger, companies] = await Promise.all([api("GET", `/legacy/companies/${id}/ledger`), listRows("companies")]); return { ledger, company: companies.find((c) => c.id === id) } })
  if (data.loading) return <Loading />
  if (data.error) return <ErrorBox error={data.error} onRetry={data.reload} />
  const { ledger, company } = data.data
  const entries: any[] = ledger?.entries ?? []
  const csv = () => {
    const esc = (v: unknown) => { let s = String(v ?? ""); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
    const lines = [["Date", "Type", "Reference", "Currency", "Debit", "Credit", "Balance"], ...entries.map((e) => [e.occurred_at?.slice(0, 10), e.kind, e.reference, e.currency, Number(e.debit_minor) / 100, Number(e.credit_minor) / 100, Number(e.balance_minor) / 100])]
    const url = URL.createObjectURL(new Blob([lines.map((l) => l.map(esc).join(",")).join("\n")], { type: "text/csv" }))
    const a = document.createElement("a"); a.href = url; a.download = `statement-${company?.code ?? id}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 10000)
  }
  return (
    <Paper title="STATEMENT OF ACCOUNT" subtitle="Issued invoices and recorded payments · Proformas excluded" number={company?.code ?? ""} when={new Date().toISOString()}>
      <h3>{company?.name}</h3>
      {(ledger?.totals ?? []).map((t: any) => <p key={t.currency}>{t.currency} · Invoiced {inr(t.invoiced_minor, t.currency)} · Received {inr(t.received_minor, t.currency)} · Outstanding {inr(t.outstanding_minor, t.currency)}</p>)}
      {entries.length ? <PaperTable head={["Date", "Type", "Reference", "Currency", "Debit", "Credit", "Balance"]} rows={entries.map((e) => [new Date(e.occurred_at).toLocaleDateString("en-IN"), e.kind, e.reference, e.currency, inr(e.debit_minor, e.currency), inr(e.credit_minor, e.currency), inr(e.balance_minor, e.currency)])} /> : <p>No issued invoices or payments.</p>}
      <div className="oc-no-print"><Btn onClick={csv}>Export CSV</Btn></div>
    </Paper>
  )
}

