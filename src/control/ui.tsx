import React, { createContext, useContext, useEffect, useState } from "react"
import { ApiError, go, parentOf, pct } from "./lib"

// ---------------------------------------------------------------- permissions context
export const PermsContext = createContext<string[]>([])
export const useCan = () => { const p = useContext(PermsContext); return (perm: string) => p.includes(perm) }

// ---------------------------------------------------------------- page shell
export function Page({ title, subtitle, back, actions, children }: { title: string; subtitle?: React.ReactNode; back?: string | null; actions?: React.ReactNode; children: React.ReactNode }) {
  const target = back === undefined ? parentOf(location.hash.slice(1).split("?")[0]) : back
  useEffect(() => { document.title = `${title} · ONE CLICK SaaS` }, [title])
  return (
    <section className="oc-page" aria-labelledby="oc-page-title">
      <header className="oc-page-head">
        {target && <button type="button" className="oc-back" onClick={() => go(target)} aria-label="Back"><Icon name="back" /> Back</button>}
        <div className="oc-page-titles">
          <h1 id="oc-page-title">{title}</h1>
          {subtitle && <p className="oc-sub">{subtitle}</p>}
        </div>
        {actions && <div className="oc-page-actions">{actions}</div>}
      </header>
      {children}
    </section>
  )
}

export function Card({ title, actions, children, className = "" }: { title?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <div className={"oc-card " + className}>
      {(title || actions) && <div className="oc-card-head">{title && <h2>{title}</h2>}{actions && <div className="oc-row">{actions}</div>}</div>}
      {children}
    </div>
  )
}

export function Stat({ label, value, hint, tone }: { label: string; value: React.ReactNode; hint?: React.ReactNode; tone?: "gold" | "warn" | "bad" | "ok" }) {
  return <div className={"oc-stat " + (tone ? "tone-" + tone : "")}><span>{label}</span><strong>{value}</strong>{hint && <small>{hint}</small>}</div>
}

const TONES: Record<string, string> = {
  active: "ok", trial: "gold", delivered: "ok", accepted: "ok", available: "ok", published: "ok", success: "ok",
  onboarding: "gold", pending: "gold", beta: "gold", grace: "warn", draft: "muted", planned: "muted", invited: "gold",
  suspended: "bad", expired: "bad", failed: "bad", revoked: "muted", cancelled: "muted", superseded: "muted", archived: "muted", retired: "muted", disabled: "bad", denied: "bad", failure: "bad",
  pending_activation: "gold", none: "muted",
  paid: "ok", partial: "gold", unpaid: "warn", open: "gold", in_progress: "gold", resolved: "ok", closed: "muted", uploaded: "ok", sent: "gold", queued: "gold", review: "warn", bounced: "bad", complained: "bad", invoiced: "ok", issued: "ok",
}
export function Badge({ value, label }: { value: string; label?: string }) {
  return <span className={"oc-badge tone-" + (TONES[value] ?? "muted")}>{label ?? value.replace(/_/g, " ")}</span>
}

export function Meter({ used, limit, label, format = (n: number) => String(n) }: { used: number; limit: number; label: string; format?: (n: number) => string }) {
  const p = pct(used, limit)
  return (
    <div className="oc-meter">
      <div className="oc-meter-top"><span>{label}</span><span>{format(used)} / {limit ? format(limit) : "—"}</span></div>
      <div className={"oc-meter-bar " + (p >= 100 ? "bad" : p >= 80 ? "warn" : "")} role="progressbar" aria-valuenow={p} aria-valuemin={0} aria-valuemax={100} aria-label={label}><i style={{ width: p + "%" }} /></div>
    </div>
  )
}

// ---------------------------------------------------------------- status & loading
export function Notice({ tone = "info", children }: { tone?: "info" | "ok" | "bad" | "warn"; children: React.ReactNode }) {
  return <div className={"oc-notice tone-" + tone} role={tone === "bad" ? "alert" : "status"}>{children}</div>
}
export function ErrorBox({ error, onRetry }: { error?: ApiError | Error | null; onRetry?: () => void }) {
  if (!error) return null
  return <Notice tone="bad"><span>{error.message}</span>{onRetry && <button type="button" className="oc-link" onClick={onRetry}>Retry</button>}</Notice>
}
export function Loading({ label = "Loading" }: { label?: string }) {
  return <div className="oc-loading" aria-busy="true" aria-live="polite"><span className="oc-spinner" />{label}…</div>
}
export function Empty({ title, children }: { title: string; children?: React.ReactNode }) {
  return <div className="oc-empty"><Icon name="spark" /><strong>{title}</strong>{children && <p>{children}</p>}</div>
}

// ---------------------------------------------------------------- forms
export function Field({ label, hint, children, wide }: { label: string; hint?: React.ReactNode; children: React.ReactNode; wide?: boolean }) {
  return <label className={"oc-field" + (wide ? " wide" : "")}><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
}
export function Btn({ kind = "default", busy, children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement> & { kind?: "default" | "primary" | "danger" | "ghost"; busy?: boolean }) {
  return <button type="button" {...rest} className={"oc-btn " + kind + " " + (rest.className ?? "")} disabled={busy || rest.disabled} aria-busy={busy || undefined}>{busy && <span className="oc-spinner sm" />}{children}</button>
}

/**
 * Form wrapper with in-page result banner. Runs `onSubmit` with the FormData, shows API errors inline,
 * and keeps the user on a full-screen page (no popups).
 */
export function Form({ onSubmit, submit = "Save", children, danger, footer }: { onSubmit: (fd: FormData) => Promise<unknown>; submit?: string; children: React.ReactNode; danger?: boolean; footer?: React.ReactNode }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  return (
    <form className="oc-form" noValidate={false} onSubmit={async (e) => {
      e.preventDefault()
      if (busy) return
      setBusy(true); setError(null)
      try { await onSubmit(new FormData(e.currentTarget)) } catch (err) { setError(err as Error); requestAnimationFrame(() => document.querySelector(".oc-form .oc-notice")?.scrollIntoView({ block: "nearest", behavior: "smooth" })) } finally { setBusy(false) }
    }}>
      <ErrorBox error={error} />
      <div className="oc-grid">{children}</div>
      <div className="oc-form-foot">{footer}<Btn type="submit" kind={danger ? "danger" : "primary"} busy={busy}>{submit}</Btn></div>
    </form>
  )
}

/** Two-step inline confirmation instead of a popup dialog. */
export function ConfirmButton({ label, confirm, onConfirm, kind = "default", disabled }: { label: string; confirm: string; onConfirm: () => Promise<unknown>; kind?: "default" | "danger" | "primary"; disabled?: boolean }) {
  const [armed, setArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  if (!armed) return <Btn kind={kind} disabled={disabled} onClick={() => { setArmed(true); setError(null) }}>{label}</Btn>
  return (
    <span className="oc-confirm" role="group" aria-label={confirm}>
      <span>{confirm}</span>
      <Btn kind={kind === "default" ? "primary" : kind} busy={busy} onClick={async () => { setBusy(true); try { await onConfirm(); setArmed(false) } catch (e) { setError(e as Error) } finally { setBusy(false) } }}>Confirm</Btn>
      <Btn kind="ghost" onClick={() => setArmed(false)}>Cancel</Btn>
      {error && <em className="oc-inline-error">{error.message}</em>}
    </span>
  )
}

export function Tabs({ tabs, active, onChange }: { tabs: [string, string][]; active: string; onChange: (k: string) => void }) {
  return (
    <div className="oc-tabs" role="tablist">
      {tabs.map(([k, l]) => <button key={k} role="tab" type="button" aria-selected={active === k} className={active === k ? "on" : ""} onClick={() => onChange(k)}>{l}</button>)}
    </div>
  )
}

/** Responsive table: a table on wide screens, stacked cards on phones (labels via data-label). */
export function Table<T>({ rows, cols, onRow, empty = "Nothing here yet." }: { rows: T[]; cols: { label: string; cell: (r: T) => React.ReactNode; className?: string }[]; onRow?: (r: T) => void; empty?: string }) {
  if (!rows.length) return <Empty title={empty} />
  return (
    <div className="oc-table-wrap">
      <table className="oc-table">
        <thead><tr>{cols.map((c) => <th key={c.label} className={c.className}>{c.label}</th>)}</tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className={onRow ? "clickable" : ""} onClick={onRow ? () => onRow(r) : undefined} tabIndex={onRow ? 0 : undefined} onKeyDown={onRow ? (e) => { if (e.key === "Enter") onRow(r) } : undefined}>
              {cols.map((c) => <td key={c.label} data-label={c.label} className={c.className}>{c.cell(r)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** One-time secret display (setup links, invitations). */
export function OneTime({ title, value, note }: { title: string; value: string; note: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="oc-onetime">
      <strong>{title}</strong>
      <code>{value}</code>
      <div className="oc-row"><Btn kind="primary" onClick={async () => { await navigator.clipboard.writeText(value); setCopied(true) }}>{copied ? "Copied" : "Copy link"}</Btn></div>
      <small>{note}</small>
    </div>
  )
}

// ---------------------------------------------------------------- icons (inline SVG, no remote assets)
const PATHS: Record<string, string> = {
  dashboard: "M4 13h6V4H4zm0 7h6v-5H4zm10 0h6v-9h-6zm0-16v5h6V4z",
  clients: "M16 11a3 3 0 1 0-3-3 3 3 0 0 0 3 3zm-8 0a3 3 0 1 0-3-3 3 3 0 0 0 3 3zm0 2c-2.7 0-6 1.3-6 3v3h12v-3c0-1.7-3.3-3-6-3zm8 0c-.3 0-.6 0-1 .1a4 4 0 0 1 2 2.9v3h5v-3c0-1.7-3.3-3-6-3z",
  plans: "M3 7l9-4 9 4-9 4zm0 5l9 4 9-4M3 17l9 4 9-4",
  features: "M12 2l2.4 5 5.6.8-4 3.9.9 5.6L12 14.8 7.1 17.3l.9-5.6-4-3.9L9.6 7z",
  admins: "M12 2l8 4v6c0 5-3.4 9.3-8 10-4.6-.7-8-5-8-10V6z",
  audit: "M9 5h11M9 12h11M9 19h11M4 5h.01M4 12h.01M4 19h.01",
  integration: "M8 7h8M8 17h8M5 12h14M12 3v4m0 10v4",
  account: "M12 12a4 4 0 1 0-4-4 4 4 0 0 0 4 4zm0 2c-4 0-8 2-8 5v1h16v-1c0-3-4-5-8-5z",
  back: "M15 18l-6-6 6-6",
  menu: "M4 6h16M4 12h16M4 18h16",
  close: "M6 6l12 12M18 6L6 18",
  plus: "M12 5v14M5 12h14",
  logout: "M15 17l5-5-5-5M20 12H9M12 21H5V3h7",
  spark: "M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6",
  search: "M11 19a8 8 0 1 1 5.3-2l4.7 4.7",
  support: "M4 5h16v11H8l-4 4zM8 9h8M8 12h5",
  document: "M6 2h8l4 4v16H6zM14 2v4h4M9 12h6M9 16h6",
  product: "M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4M12 11v10",
  payment: "M3 6h18v12H3zM3 10h18M7 15h3",
  invoice: "M6 2h12v20l-3-2-3 2-3-2-3 2zM9 7h6M9 11h6M9 15h4",
  receivable: "M12 3v18M17 7.5C17 5.6 14.8 4.5 12 4.5S7 5.6 7 7.5s2 3 5 3.5 5 1.6 5 3.5-2.2 3-5 3-5-1.1-5-3",
  key: "M14 10a4 4 0 1 0-4 4l1.5 1.5H14V18h2.5v2.5H20V17l-6-7z",
  server: "M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01",
  archive: "M3 4h18v4H3zM5 8v12h14V8M10 12h4",
}
export function Icon({ name }: { name: string }) {
  return <svg className="oc-icon" viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[name] ?? PATHS.spark} /></svg>
}
