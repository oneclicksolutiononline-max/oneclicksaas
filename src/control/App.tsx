import React, { useCallback, useEffect, useState } from "react"
import { api, go, useRoute, type Me } from "./lib"
import { Icon, Loading, PermsContext } from "./ui"
import { Login, Mfa, Setup } from "./pages/auth"
import { Dashboard } from "./pages/dashboard"
import { ClientDetail, ClientEdit, ClientForm, ClientList } from "./pages/clients"
import { AddonNew, FeatureOverride, Invite, PayOnline, Payment, ReasonAction, StorageQuota, Subscribe } from "./pages/client-actions"
import { CustomPlan, FeatureEdit, Features, Plans, PublishVersion } from "./pages/catalogue"
import { Account, AdminNew, Admins, Audit, Integration } from "./pages/admin"
import { Payments } from "./pages/payments"
import { TicketForm, Tickets } from "./pages/tickets"
import { DocumentRetry, DocumentUpload, Documents } from "./pages/documents"
import { LegacyAction, LegacyHub, LegacyModule, LegacyRecordForm } from "./pages/legacy"

// One sidebar for the whole SaaS: Control Center pages plus the legacy-only modules served through the
// Worker bridge. Each destination appears exactly once; overlapping legacy pages (companies, plans,
// subscriptions, staff, audit) are reachable only as read-only records under "Legacy records".
const NAV: { group: string; items: { path: string; label: string; icon: string; perm: string }[] }[] = [
  { group: "Overview", items: [{ path: "/dashboard", label: "Dashboard", icon: "dashboard", perm: "dashboard.view" }] },
  { group: "Clients", items: [
    { path: "/clients", label: "Clients", icon: "clients", perm: "clients.view" },
    { path: "/tickets", label: "Support tickets", icon: "support", perm: "tickets.view" },
    { path: "/documents", label: "Company documents", icon: "document", perm: "documents.view" },
  ] },
  { group: "Commercial", items: [
    { path: "/plans", label: "Plans & pricing", icon: "plans", perm: "plans.view" },
    { path: "/features", label: "Feature catalogue", icon: "features", perm: "features.view" },
    { path: "/legacy/products", label: "Products", icon: "product", perm: "legacy.platform.view" },
  ] },
  { group: "Billing", items: [
    { path: "/payments", label: "Payments", icon: "payment", perm: "payments.view" },
    { path: "/legacy/billing_drafts", label: "Proforma & tax invoices", icon: "invoice", perm: "legacy.billing.view" },
    { path: "/legacy/invoices", label: "Invoice register", icon: "invoice", perm: "legacy.billing.view" },
    { path: "/legacy/invoice_balances", label: "Receivables", icon: "receivable", perm: "legacy.billing.view" },
    { path: "/legacy/invoice_payments", label: "Invoice payments", icon: "payment", perm: "legacy.billing.view" },
    { path: "/legacy/subscription_terms", label: "Billing terms", icon: "plans", perm: "legacy.billing.view" },
  ] },
  { group: "Platform", items: [
    { path: "/legacy/license_clients", label: "License API credentials", icon: "key", perm: "legacy.platform.view" },
    { path: "/legacy/ai_settings", label: "AI settings", icon: "spark", perm: "legacy.platform.view" },
    { path: "/legacy/infra_metrics", label: "Infrastructure & costs", icon: "server", perm: "legacy.platform.view" },
  ] },
  { group: "Security", items: [
    { path: "/admins", label: "Staff & roles", icon: "admins", perm: "admins.manage" },
    { path: "/audit", label: "Audit log", icon: "audit", perm: "audit.view" },
    { path: "/integration", label: "Integrations", icon: "integration", perm: "integration.view" },
    { path: "/legacy", label: "Legacy records", icon: "archive", perm: "legacy.records.view" },
  ] },
]
const NAV_PATHS = NAV.flatMap((g) => g.items.map((i) => i.path))
/** The most specific sidebar entry that contains the current route. */
const activeNav = (path: string) => NAV_PATHS.filter((p) => path === p || path.startsWith(p + "/")).sort((a, b) => b.length - a.length)[0] ?? ""

export function App() {
  const { parts } = useRoute()
  const [me, setMe] = useState<Me | null>(null)
  const [stage, setStage] = useState<string | null>(null)
  const [bootError, setBootError] = useState<string | null>(null)
  const refreshMe = useCallback(async () => {
    try { const m = await api<Me>("GET", "/auth/me"); setMe(m); setStage(m.authenticated ? "full" : m.stage ?? null); setBootError(null) }
    catch (e) { setBootError((e as Error).message) }
  }, [])
  useEffect(() => { refreshMe() }, [refreshMe])
  useEffect(() => {
    const out = () => { setMe({ authenticated: false }); setStage(null) }
    window.addEventListener("oc:signed-out", out)
    return () => window.removeEventListener("oc:signed-out", out)
  }, [])

  if (parts[0] === "setup" && parts[1]) return <Setup token={parts[1]} />
  if (bootError) return <main className="oc-auth"><div className="oc-auth-card"><h1>Control Center unavailable</h1><p>{bootError}</p><button className="oc-btn primary" onClick={refreshMe}>Retry</button></div></main>
  if (!me) return <main className="oc-auth"><Loading label="Checking session" /></main>
  if (!me.authenticated) {
    if (stage === "mfa_pending" || stage === "mfa_enroll") return <Mfa stage={stage} onDone={refreshMe} onCancel={async () => { await api("POST", "/auth/logout").catch(() => {}); setStage(null); setMe({ authenticated: false }) }} />
    return <Login onStage={(s) => (s === "full" ? refreshMe() : setStage(s))} />
  }
  return <PermsContext.Provider value={me.permissions ?? []}><Shell me={me} onSignOut={async () => { await api("POST", "/auth/logout").catch(() => {}); setMe({ authenticated: false }); setStage(null) }} /></PermsContext.Provider>
}

function Shell({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const { path, parts } = useRoute()
  const [drawer, setDrawer] = useState(false)
  const perms = new Set(me.permissions)
  useEffect(() => { setDrawer(false) }, [path])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setDrawer(false) }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])
  // Keep the server session alive while the user is active; the server enforces a 30-minute idle timeout.
  useEffect(() => {
    let last = Date.now()
    const mark = () => { last = Date.now() }
    const t = setInterval(() => { if (Date.now() - last < 5 * 60000) api("GET", "/auth/me").then((m: Me) => { if (!m.authenticated) window.dispatchEvent(new Event("oc:signed-out")) }).catch(() => {}) }, 4 * 60000)
    for (const ev of ["pointerdown", "keydown"]) window.addEventListener(ev, mark, { passive: true })
    return () => { clearInterval(t); for (const ev of ["pointerdown", "keydown"]) window.removeEventListener(ev, mark) }
  }, [])
  const active = activeNav(parts.length ? path : "/dashboard")
  return (
    <div className={"oc-shell" + (drawer ? " drawer-open" : "")}>
      <a className="oc-skip" href="#oc-main" onClick={(e) => { e.preventDefault(); document.getElementById("oc-main")?.focus() }}>Skip to content</a>
      <header className="oc-topbar">
        <button type="button" className="oc-icon-btn oc-menu" aria-label={drawer ? "Close navigation" : "Open navigation"} aria-expanded={drawer} aria-controls="oc-nav" onClick={() => setDrawer(!drawer)}><Icon name={drawer ? "close" : "menu"} /></button>
        <div className="oc-brand"><img src="/branding/one-click-icon-hd.svg" alt="" width="34" height="34" /><span>ONE CLICK <b>SaaS</b><small>CONTROL CENTER</small></span></div>
        <div className="oc-spacer" />
        <button type="button" className="oc-user" onClick={() => go("/account")} aria-label="My account"><span className="oc-avatar">{me.admin?.display_name.slice(0, 1)}</span><span className="oc-user-text"><b>{me.admin?.display_name}</b><small>{me.admin?.role.replace("_", " ")}</small></span></button>
      </header>
      <nav id="oc-nav" className="oc-nav" aria-label="Primary">
        {NAV.map((g) => {
          const items = g.items.filter((i) => perms.has(i.perm))
          if (!items.length) return null
          return <div key={g.group} className="oc-nav-group"><span className="oc-nav-label">{g.group}</span>
            {items.map((i) => <a key={i.path} href={"#" + i.path} className={active === i.path ? "on" : ""} aria-current={active === i.path ? "page" : undefined} title={i.label}><Icon name={i.icon} /><span>{i.label}</span></a>)}
          </div>
        })}
        <div className="oc-nav-foot">
          <a href="#/account" className={active === "/account" ? "on" : ""} title="My account"><Icon name="account" /><span>My account</span></a>
          <button type="button" onClick={onSignOut} title="Sign out"><Icon name="logout" /><span>Sign out</span></button>
        </div>
      </nav>
      <div className="oc-scrim" onClick={() => setDrawer(false)} aria-hidden="true" />
      <main id="oc-main" className="oc-main" tabIndex={-1}><Route me={me} /></main>
    </div>
  )
}

function Route({ me }: { me: Me }) {
  const { parts } = useRoute()
  const [a, b, c] = parts
  const has = (p: string) => (me.permissions ?? []).includes(p)
  const denied = <section className="oc-page"><h1>Not available</h1><p className="oc-muted">Your role does not include this area.</p></section>
  switch (a) {
    case undefined: case "dashboard": return <Dashboard />
    case "clients":
      if (!b) return <ClientList />
      if (b === "new") return has("clients.manage") ? <ClientForm /> : denied
      switch (c) {
        case undefined: return <ClientDetail id={b} />
        case "edit": return <ClientEdit id={b} />
        case "subscribe": return <Subscribe id={b} />
        case "invite": return <Invite id={b} />
        case "addon": return <AddonNew id={b} />
        case "payment": return <Payment id={b} />
        case "reason": return <ReasonAction id={b} />
        case "feature": return <FeatureOverride id={b} />
        case "storage": return <StorageQuota id={b} />
        case "pay-online": return has("payments.online") ? <PayOnline id={b} /> : denied
      }
      break
    case "plans":
      if (!b) return <Plans />
      if (b === "custom") return has("plans.manage") ? <CustomPlan /> : denied
      if (c === "publish") return has("plans.manage") ? <PublishVersion code={b} /> : denied
      break
    case "features":
      if (!b) return <Features />
      return has("features.catalogue") ? <FeatureEdit featureKey={b === "new" ? undefined : b} /> : denied
    case "admins": if (!has("admins.manage")) return denied; return b === "new" ? <AdminNew /> : <Admins me={me} />
    case "audit": return has("audit.view") ? <Audit /> : denied
    case "integration": return has("integration.view") ? <Integration /> : denied
    case "account": return <Account me={me} />
    case "payments": return has("payments.view") ? <Payments /> : denied
    case "documents":
      if (!has("documents.view")) return denied
      if (!b) return <Documents />
      if (b === "upload") return <DocumentUpload />
      if (c === "retry") return <DocumentRetry id={b} />
      break
    case "tickets":
      if (!has("tickets.view")) return denied
      if (!b) return <Tickets />
      if (b === "new") return <TicketForm />
      if (c === "edit") return <TicketForm id={b} />
      break
    case "legacy": {
      const d = parts[3]
      if (!b) return <LegacyHub />
      if (b === "tickets") return <Redirect to="/tickets" /> // moved to D1
      if (b === "documents") return <Redirect to="/documents" /> // moved to D1 + R2
      if (!c) return <LegacyModule moduleKey={b} />
      if (c === "new") return <LegacyRecordForm moduleKey={b} />
      if (d === "edit") return <LegacyRecordForm moduleKey={b} id={c} />
      if (d) return <LegacyAction moduleKey={b} id={c === "_" ? undefined : c} action={d} />
      break
    }
  }
  return <section className="oc-page"><h1>Page not found</h1><button className="oc-btn" onClick={() => go("/dashboard")}>Go to dashboard</button></section>
}

/** Replaces an old address with its new one (keeps bookmarks working). */
function Redirect({ to }: { to: string }) {
  useEffect(() => { go(to, true) }, [to])
  return null
}
