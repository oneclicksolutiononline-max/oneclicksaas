import React, { useMemo, useState } from "react"
import { api, bytes, date, GB, go, money, rupees, titleCase, useLoad } from "../lib"
import { Badge, Btn, Card, ConfirmButton, Empty, ErrorBox, Field, Form, Icon, Loading, Notice, Page, Table, useCan } from "../ui"

export function Plans() {
  const can = useCan()
  const { data, error, loading, reload } = useLoad(() => api<any[]>("GET", "/plans"))
  return (
    <Page title="Plans & pricing" subtitle="Basic, Standard, Premium and client-specific custom plans. Published versions are immutable; existing subscriptions keep their terms." back={null}
      actions={can("plans.manage") && <Btn onClick={() => go("/plans/custom")}><Icon name="plus" /> Custom plan</Btn>}>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? <Loading /> : data && <div className="oc-plan-grid">
        {data.map((p) => {
          const latest = p.versions.find((v: any) => v.status === "published")
          return <Card key={p.code} className={"oc-plan tier-" + p.tier_rank} title={<>{p.name} {p.kind === "custom" && <Badge value="trial" label={"custom · " + (p.client_name ?? "")} />}</>}
            actions={can("plans.manage") && p.status === "active" && <Btn kind="primary" onClick={() => go(`/plans/${p.code}/publish`)}>{latest ? "New version" : "Publish first version"}</Btn>}>
            <p className="oc-muted">{p.description || "—"}</p>
            {latest ? <div className="oc-price"><strong>{money(latest.price_minor)}</strong><span>/{latest.pricing_mode === "per_employee" ? "employee/" : ""}month</span><small>Billed every {latest.billing_months} months · up to {latest.employee_limit} employees · {bytes(latest.storage_bytes)} · {latest.features.length} features{latest.trial_days ? ` · ${latest.trial_days}-day trial` : ""}</small></div>
              : <Notice tone="warn">No published version — this plan cannot be sold yet.</Notice>}
            {p.versions.length > 0 && <Table rows={p.versions} cols={[
              { label: "Version", cell: (v: any) => <>v{v.version} <small>{date(v.created_at)}</small></> },
              { label: "Price", cell: (v: any) => money(v.price_minor) },
              { label: "Subscribers", cell: (v: any) => v.active_subscriptions },
              { label: "Status", cell: (v: any) => <Badge value={v.status} /> },
              { label: "", cell: (v: any) => can("plans.manage") && v.status === "published" && <ConfirmButton label="Retire" confirm="Stop selling this version?" onConfirm={async () => { await api("POST", `/plan-versions/${v.id}/retire`); reload() }} /> },
            ]} />}
          </Card>
        })}
      </div>}
    </Page>
  )
}

export function PublishVersion({ code }: { code: string }) {
  const plans = useLoad(() => api<any[]>("GET", "/plans"))
  const features = useLoad(() => api<any[]>("GET", "/features"))
  const plan = plans.data?.find((p) => p.code === code)
  const latest = plan?.versions[0]
  const [selected, setSelected] = useState<Set<string> | null>(null)
  const sel = selected ?? new Set<string>(latest?.features ?? plan?.template_features ?? [])
  const catalogue = (features.data ?? []).filter((f) => f.status !== "retired")
  const byKey = useMemo(() => new Map(catalogue.map((f) => [f.feature_key, f])), [features.data])
  const toggle = (k: string, on: boolean) => {
    const next = new Set(sel)
    const add = (key: string) => { next.add(key); const f = byKey.get(key); if (f?.requires_feature) add(f.requires_feature) }
    const remove = (key: string) => { next.delete(key); for (const f of catalogue) if (f.requires_feature === key && next.has(f.feature_key)) remove(f.feature_key) }
    on ? add(k) : remove(k)
    setSelected(next)
  }
  const groups = new Map<string, any[]>()
  for (const f of catalogue) groups.set(f.feature_group, [...(groups.get(f.feature_group) ?? []), f])
  return (
    <Page title={plan ? `Publish ${plan.name} version ${(latest?.version ?? 0) + 1}` : "Publish version"} subtitle="A new version is offered for new subscriptions and renewals. Existing subscriptions keep their current version until they renew or change plan." back="/plans">
      <ErrorBox error={plans.error || features.error} />
      {!plan || !features.data ? <Loading /> : <Card>
        <Form submit="Publish version" onSubmit={async (fd) => {
          await api("POST", `/plans/${code}/versions`, { price: fd.get("price"), pricing_mode: fd.get("pricing_mode"), billing_months: Number(fd.get("billing_months")), employee_limit: Number(fd.get("employee_limit")), storage_bytes: Math.round(Number(fd.get("storage_gb")) * GB), trial_days: Number(fd.get("trial_days")), notes: fd.get("notes"), features: [...sel] })
          go("/plans")
        }}>
          <Field label="Price per month (₹)"><input name="price" inputMode="decimal" pattern="\d{1,10}(\.\d{1,2})?" required defaultValue={latest ? rupees(latest.price_minor) : ""} autoFocus /></Field>
          <Field label="Pricing basis"><select name="pricing_mode" defaultValue={latest?.pricing_mode ?? "per_employee"}><option value="per_employee">Per licensed employee</option><option value="per_company">Flat per company</option></select></Field>
          <Field label="Billing cycle"><select name="billing_months" defaultValue={latest?.billing_months ?? 12}>{[1, 3, 6, 12].map((m) => <option key={m} value={m}>{m === 1 ? "Monthly" : m === 12 ? "Yearly" : `Every ${m} months`}</option>)}</select></Field>
          <Field label="Employee limit"><input name="employee_limit" type="number" min={1} max={1000000} required defaultValue={latest?.employee_limit ?? ""} /></Field>
          <Field label="Storage (GB)"><input name="storage_gb" type="number" min={0} step="0.5" required defaultValue={latest ? latest.storage_bytes / GB : ""} /></Field>
          <Field label="Free trial (days)"><input name="trial_days" type="number" min={0} max={90} defaultValue={latest?.trial_days ?? 0} /></Field>
          <Field label="Internal notes" wide><input name="notes" maxLength={500} /></Field>
          <fieldset className="oc-fieldset wide">
            <legend>Included features ({sel.size}) — prerequisites are added automatically</legend>
            <div className="oc-feature-pick">
              {[...groups].map(([g, list]) => <div key={g}><h3>{g}</h3>{list.map((f) => (
                <label key={f.feature_key} className="oc-check"><input type="checkbox" checked={sel.has(f.feature_key)} onChange={(e) => toggle(f.feature_key, e.target.checked)} />
                  <span>{f.label}{f.status !== "available" && <> <Badge value={f.status} /></>}{f.requires_feature && <small> needs {byKey.get(f.requires_feature)?.label ?? f.requires_feature}</small>}</span></label>
              ))}</div>)}
            </div>
          </fieldset>
        </Form>
      </Card>}
    </Page>
  )
}

export function CustomPlan() {
  const clients = useLoad(() => api<any[]>("GET", "/clients"))
  return (
    <Page title="Create custom plan" subtitle="A plan sold to one client only. Publish a priced version next." back="/plans">
      <ErrorBox error={clients.error} />
      {!clients.data ? <Loading /> : <Card>
        <Form submit="Create plan" onSubmit={async (fd) => { const r = await api<any>("POST", "/plans/custom", { client_id: fd.get("client_id"), name: fd.get("name"), description: fd.get("description") }); go(`/plans/${r.code}/publish`) }}>
          <Field label="Client"><select name="client_id" required><option value="">Choose…</option>{clients.data.filter((c) => c.lifecycle !== "archived").map((c) => <option key={c.id} value={c.id}>{c.display_name} ({c.company_code})</option>)}</select></Field>
          <Field label="Plan name"><input name="name" required minLength={2} maxLength={120} placeholder="Enterprise agreement 2027" /></Field>
          <Field label="Description" wide><textarea name="description" maxLength={500} rows={2} /></Field>
        </Form>
      </Card>}
    </Page>
  )
}

export function Features() {
  const can = useCan()
  const { data, error, loading, reload } = useLoad(() => api<any[]>("GET", "/features"))
  const [busyKey, setBusyKey] = useState("")
  return (
    <Page title="Feature catalogue" subtitle="Every capability that can be sold, bundled into plans, or offered as a paid add-on. Keys are shared with ONE CLICK HR." back={null}
      actions={can("features.catalogue") && <Btn kind="primary" onClick={() => go("/features/new")}><Icon name="plus" /> Register feature</Btn>}>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? <Loading /> : data && <Card>
        <Notice>Template ticks only pre-fill new plan versions. They never change existing subscriptions.</Notice>
        <Table rows={data} onRow={can("features.catalogue") ? (f: any) => go("/features/" + f.feature_key) : undefined} cols={[
          { label: "Feature", cell: (f: any) => <><strong>{f.label}</strong><small className="oc-mono">{f.feature_key}{f.requires_feature && ` → ${f.requires_feature}`}</small></> },
          { label: "Group", cell: (f: any) => f.feature_group, className: "hide-sm" },
          { label: "Status", cell: (f: any) => <Badge value={f.status} /> },
          { label: "Add-on", cell: (f: any) => f.addon_eligible ? (f.addon_price_minor != null ? money(f.addon_price_minor) + "/mo" : "Yes") : "—" },
          ...["BASIC", "STANDARD", "PREMIUM"].map((p) => ({ label: titleCase(p.toLowerCase()), cell: (f: any) => (
            <input type="checkbox" aria-label={`${f.label} in ${p} template`} checked={f.templates.includes(p)} disabled={!can("plans.manage") || busyKey === f.feature_key + p || f.status === "retired"}
              onClick={(e) => e.stopPropagation()} onChange={async (e) => { setBusyKey(f.feature_key + p); try { await api("PUT", `/plans/${p}/template/${f.feature_key}`, { enabled: e.target.checked }); reload() } finally { setBusyKey("") } }} />
          ) })),
        ]} />
      </Card>}
    </Page>
  )
}

export function FeatureEdit({ featureKey }: { featureKey?: string }) {
  const { data, error } = useLoad(() => api<any[]>("GET", "/features"))
  const f = featureKey ? data?.find((x) => x.feature_key === featureKey) : null
  const creating = !featureKey
  return (
    <Page title={creating ? "Register feature" : `Edit ${f?.label ?? "feature"}`} subtitle={creating ? "New features start as Planned. Mark Available only after ONE CLICK HR has implemented and tested them." : undefined} back="/features">
      <ErrorBox error={error} />
      {!data ? <Loading /> : !creating && !f ? <Empty title="Feature not found" /> : <Card>
        <Form submit={creating ? "Register" : "Save"} onSubmit={async (fd) => {
          const body: any = { label: fd.get("label"), feature_group: fd.get("feature_group"), description: fd.get("description"), module_key: fd.get("module_key") || null, requires_feature: fd.get("requires_feature") || null, recommended_tier: Number(fd.get("recommended_tier")), status: fd.get("status"), addon_eligible: fd.get("addon_eligible") === "on", addon_price: fd.get("addon_price") || null, sort_order: Number(fd.get("sort_order")) }
          if (creating) await api("POST", "/features", { ...body, feature_key: fd.get("feature_key") })
          else await api("PATCH", "/features/" + featureKey, body)
          go("/features")
        }}>
          <Field label="Stable key" hint="Lowercase letters, digits and underscores. Cannot change later."><input name="feature_key" className="oc-mono" pattern="[a-z0-9_]{2,64}" required={creating} disabled={!creating} defaultValue={f?.feature_key} autoFocus={creating} /></Field>
          <Field label="Label"><input name="label" required maxLength={120} defaultValue={f?.label} /></Field>
          <Field label="Group"><input name="feature_group" required maxLength={60} list="oc-groups" defaultValue={f?.feature_group} /><datalist id="oc-groups">{[...new Set(data.map((x) => x.feature_group))].map((g) => <option key={g} value={g} />)}</datalist></Field>
          <Field label="Status"><select name="status" defaultValue={f?.status ?? "planned"}><option value="planned">Planned (not sellable)</option><option value="beta">Beta</option><option value="available">Available</option><option value="retired">Retired</option></select></Field>
          <Field label="Prerequisite"><select name="requires_feature" defaultValue={f?.requires_feature ?? ""}><option value="">None</option>{data.filter((x) => x.feature_key !== featureKey).map((x) => <option key={x.feature_key} value={x.feature_key}>{x.label}</option>)}</select></Field>
          <Field label="HR module" hint="Links to an HR module switch, if any."><select name="module_key" defaultValue={f?.module_key ?? ""}><option value="">None</option>{["employees", "attendance", "leave", "payroll", "reports", "documents", "branding", "geofence", "device_binding"].map((m) => <option key={m} value={m}>{titleCase(m)}</option>)}</select></Field>
          <Field label="Recommended tier"><select name="recommended_tier" defaultValue={f?.recommended_tier ?? 2}><option value={1}>Basic</option><option value={2}>Standard</option><option value={3}>Premium</option></select></Field>
          <Field label="Sort order"><input name="sort_order" type="number" min={0} max={100000} defaultValue={f?.sort_order ?? 500} /></Field>
          <label className="oc-check"><input name="addon_eligible" type="checkbox" defaultChecked={!!f?.addon_eligible} /> Sold as an individual paid add-on</label>
          <Field label="List add-on price per month (₹)"><input name="addon_price" inputMode="decimal" pattern="\d{1,10}(\.\d{1,2})?" defaultValue={f?.addon_price_minor != null ? rupees(f.addon_price_minor) : ""} /></Field>
          <Field label="Description" wide><textarea name="description" maxLength={500} rows={2} defaultValue={f?.description} /></Field>
          {!creating && <Notice>Changing status, prerequisite or module re-sends entitlements to HR for every client using this feature.</Notice>}
        </Form>
      </Card>}
    </Page>
  )
}
