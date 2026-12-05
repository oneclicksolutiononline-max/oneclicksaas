import React from "react"
import { api, bytes, date, dateTime, go, money, relative, titleCase, useLoad } from "../lib"
import { Badge, Btn, Card, Empty, ErrorBox, Icon, Loading, Meter, Page, Stat, Table, useCan } from "../ui"

export function Dashboard() {
  const can = useCan()
  const { data, error, loading, reload } = useLoad(() => api<any>("GET", "/dashboard"))
  return (
    <Page title="Dashboard" subtitle="Clients, revenue, renewals and capacity at a glance." back={null}
      actions={can("clients.manage") && <Btn kind="primary" onClick={() => go("/clients/new")}><Icon name="plus" /> Onboard client</Btn>}>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data && <Loading />}
      {data && <>
        <div className="oc-stats">
          <Stat label="Active clients" value={data.clients.active ?? 0} hint={`${data.clients.total} total · ${data.clients.onboarding ?? 0} onboarding`} tone="gold" />
          <Stat label="Monthly recurring revenue" value={money(data.mrr_minor)} hint="Active paid terms, normalised per month" />
          <Stat label="Outstanding" value={money(data.outstanding_minor)} hint="Billed minus payments recorded" tone={data.outstanding_minor > 0 ? "warn" : "ok"} />
          <Stat label="Trials / suspended" value={`${data.subscriptions.trial ?? 0} / ${data.subscriptions.suspended ?? 0}`} hint="Current subscriptions" tone={(data.subscriptions.suspended ?? 0) > 0 ? "bad" : undefined} />
        </div>
        <div className="oc-bento">
          <Card title="Renewals due in 30 days" className="span-2">
            <Table rows={data.renewals_due} empty="No renewals due in the next 30 days." onRow={(r: any) => go("/clients/" + r.client_id)} cols={[
              { label: "Client", cell: (r: any) => <><strong>{r.display_name}</strong><small className="oc-mono">{r.company_code}</small></> },
              { label: "Plan", cell: (r: any) => titleCase(r.plan_code.toLowerCase()) },
              { label: "Ends", cell: (r: any) => <>{date(r.term_end)} <small>{relative(r.term_end)}</small></> },
              { label: "Status", cell: (r: any) => <><Badge value={r.status} />{r.auto_renew ? <Badge value="active" label="auto-renew" /> : null}</> },
            ]} />
          </Card>
          <Card title="Needs attention">
            {!data.lapsed.length && !data.alerts.length && <Empty title="All clear">No lapsed terms or capacity alerts.</Empty>}
            <ul className="oc-list">
              {data.lapsed.map((r: any) => <li key={r.id}><button type="button" className="oc-link" onClick={() => go("/clients/" + r.client_id)}>{r.display_name}</button><span>Term ended {relative(r.term_end)} · grace {r.grace_days} days</span><Badge value="grace" /></li>)}
              {data.alerts.map((a: any) => (
                <li key={a.kind + a.client_id}>
                  <button type="button" className="oc-link" onClick={() => go("/clients/" + a.client_id)}>{a.display_name}</button>
                  <Meter label={a.kind === "seats" ? "Employee seats" : "Storage"} used={a.used} limit={a.limit} format={a.kind === "storage" ? bytes : String} />
                </li>
              ))}
            </ul>
          </Card>
          <Card title="Recent activity" className="span-2" actions={can("audit.view") && <Btn kind="ghost" onClick={() => go("/audit")}>Full audit log</Btn>}>
            <ul className="oc-timeline">
              {data.recent_activity.map((e: any) => <li key={e.id}><Badge value={e.outcome} label={e.action} /><span>{e.actor_type === "admin" ? "Staff" : titleCase(e.actor_type)} · {dateTime(e.at)}</span></li>)}
            </ul>
          </Card>
          <Card title="HR integration">
            <p className="oc-muted">Pending pushes: <b>{data.integration.pending ?? 0}</b> · Failed: <b>{data.integration.failed ?? 0}</b></p>
            {(data.integration.failed ?? 0) > 0 && <p className="oc-warn-text">Some entitlement updates have not reached HR yet. They retry automatically.</p>}
            {can("integration.view") && <Btn kind="ghost" onClick={() => go("/integration")}>Integration status</Btn>}
          </Card>
        </div>
      </>}
    </Page>
  )
}
