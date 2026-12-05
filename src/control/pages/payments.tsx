// Unified payment history: manual payments and gateway payments across all clients.
import React, { useState } from "react"
import { api, dateTime, go, money, relative, titleCase, useLoad } from "../lib"
import { Badge, Card, ConfirmButton, ErrorBox, Loading, Notice, Page, Stat, Table, Tabs, useCan } from "../ui"

export function Payments() {
  const can = useCan()
  const [channel, setChannel] = useState("")
  const [q, setQ] = useState("")
  const [term, setTerm] = useState("")
  const data = useLoad<any>(() => api("GET", `/payments?${new URLSearchParams({ ...(channel ? { channel } : {}), ...(term ? { q: term } : {}) })}`), [channel, term])
  const gw = data.data?.gateway
  const total = (data.data?.payments ?? []).reduce((s: number, p: any) => s + p.amount_minor, 0)
  return (
    <Page title="Payments" subtitle="Manual and online payments across all clients" back={null}>
      {gw && !gw.configured && <Notice tone="info">Online payments are not enabled: no payment gateway has been selected yet. Manual payments (bank transfer, UPI, cheque, cash) are recorded from each client's Subscription tab.</Notice>}
      {gw?.test_mode && <Notice tone="warn">Test gateway active (local only). No real money moves.</Notice>}
      <div className="oc-stats compact">
        <Stat label="Payments shown" value={data.data?.payments.length ?? "—"} />
        <Stat label="Total received" value={money(total)} tone="ok" />
        <Stat label="Open online requests" value={data.data?.open_requests.filter((r: any) => ["created", "pending"].includes(r.status)).length ?? "—"} />
        <Stat label="Needs review" value={data.data?.open_requests.filter((r: any) => r.status === "review").length ?? "—"} tone="warn" />
      </div>
      {data.data?.open_requests.length > 0 && <Card title="Online payment requests needing attention">
        <Table rows={data.data.open_requests} cols={[
          { label: "Client", cell: (r: any) => <button type="button" className="oc-link" onClick={() => go(`/clients/${r.client_id}?tab=subscription`)}>{r.display_name} <small>{r.company_code}</small></button> },
          { label: "Amount", className: "num", cell: (r: any) => money(r.amount_minor) },
          { label: "Status", cell: (r: any) => <Badge value={r.status} /> },
          { label: "Detail", cell: (r: any) => r.last_error ?? (r.status === "pending" ? `Expires ${relative(r.expires_at)}` : dateTime(r.created_at)) },
          { label: "", cell: (r: any) => can("payments.online") && ["created", "pending"].includes(r.status) ? <ConfirmButton label="Cancel link" kind="danger" confirm="Cancel this payment link?" onConfirm={async () => { await api("POST", `/payment-requests/${r.id}/cancel`, {}); data.reload() }} /> : null },
        ]} />
      </Card>}
      <Card>
        <Tabs tabs={[["", "All"], ["manual", "Manual"], ["gateway", "Online"]]} active={channel} onChange={setChannel} />
        <form className="oc-toolbar" onSubmit={(e) => { e.preventDefault(); setTerm(q.trim()) }}>
          <input type="search" placeholder="Client, company code or reference" aria-label="Search payments" value={q} onChange={(e) => setQ(e.target.value)} />
        </form>
        {data.loading && !data.data ? <Loading /> : data.error ? <ErrorBox error={data.error} onRetry={data.reload} /> :
          <Table rows={data.data.payments} empty="No payments recorded." onRow={(p: any) => go(`/clients/${p.client_id}?tab=subscription`)} cols={[
            { label: "Received", cell: (p: any) => dateTime(p.received_at) },
            { label: "Client", cell: (p: any) => <>{p.display_name} <small className="oc-muted">{p.company_code}</small></> },
            { label: "Amount", className: "num", cell: (p: any) => money(p.amount_minor) },
            { label: "Channel", cell: (p: any) => <Badge value={p.channel === "gateway" ? "active" : "none"} label={p.channel === "gateway" ? `Online · ${p.gateway}` : "Manual"} /> },
            { label: "Method", cell: (p: any) => titleCase(p.method) },
            { label: "Reference", cell: (p: any) => p.gateway_payment_id ?? p.reference },
          ]} />}
      </Card>
    </Page>
  )
}
