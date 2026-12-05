// Support tickets (served from D1). Same table, search, full-screen add/edit form and fields as before.
import React, { useState } from "react"
import { api, dateTime, go, titleCase, useLoad } from "../lib"
import { Badge, Btn, Card, ErrorBox, Field, Form, Loading, Notice, Page, Table, useCan } from "../ui"

const PRIORITIES = ["normal", "low", "high", "urgent"]
const STATUSES = ["open", "in_progress", "resolved", "closed"]

export function Tickets() {
  const can = useCan()
  const [q, setQ] = useState("")
  const [term, setTerm] = useState("")
  const list = useLoad<any>(() => api("GET", `/tickets${term ? "?q=" + encodeURIComponent(term) : ""}`), [term])
  const cols = [
    { label: "Company", cell: (r: any) => <>{r.display_name} <small className="oc-mono oc-muted">{r.company_code}</small></> },
    { label: "Subject", cell: (r: any) => r.subject },
    { label: "Priority", cell: (r: any) => <Badge value={r.priority} /> },
    { label: "Status", cell: (r: any) => <Badge value={r.status} /> },
    { label: "Created At", cell: (r: any) => dateTime(r.created_at) },
  ]
  if (can("tickets.manage")) cols.push({ label: "Actions", cell: (r: any) => <div className="oc-row" onClick={(e) => e.stopPropagation()}><Btn kind="ghost" onClick={() => go(`/tickets/${r.id}/edit`)}>Edit</Btn></div> })
  return (
    <Page title="Support tickets" subtitle="Support" back={null}>
      <Card actions={can("tickets.manage") ? <Btn kind="primary" onClick={() => go("/tickets/new")}>Add support ticket</Btn> : undefined}>
        <form className="oc-toolbar" onSubmit={(e) => { e.preventDefault(); setTerm(q.trim()) }}>
          <input type="search" placeholder="Search" aria-label="Search Support tickets" value={q} onChange={(e) => { setQ(e.target.value); if (!e.target.value) setTerm("") }} />
        </form>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : <Table rows={list.data.items} cols={cols} empty="No records." />}
      </Card>
    </Page>
  )
}

export function TicketForm({ id }: { id?: string }) {
  const can = useCan()
  const ticket = useLoad<any>(() => (id ? api("GET", `/tickets/${id}`) : Promise.resolve(null)), [id])
  const clients = useLoad<any[]>(() => api("GET", "/clients"))
  return (
    <Page title={id ? "Edit record" : "New record"} subtitle="Support" back="/tickets">
      {!can("tickets.manage") ? <Notice tone="bad">Your role cannot change this module.</Notice>
        : ticket.loading || clients.loading ? <Loading />
          : ticket.error || clients.error ? <ErrorBox error={ticket.error ?? clients.error} />
            : <Card>
              <Form submit={id ? "Save changes" : "Save"} onSubmit={async (fd) => {
                const body = { client_id: fd.get("client_id"), subject: fd.get("subject"), details: fd.get("details") ?? "", priority: fd.get("priority"), status: fd.get("status") }
                if (id) await api("PATCH", `/tickets/${id}`, { ...body, updated_at: ticket.data.updated_at })
                else await api("POST", "/tickets", body)
                go("/tickets")
              }}>
                <Field label="Company"><select name="client_id" required defaultValue={ticket.data?.client_id ?? ""}>
                  <option value="" disabled>Select…</option>
                  {clients.data!.filter((c) => c.lifecycle !== "archived" || c.id === ticket.data?.client_id).map((c) => <option key={c.id} value={c.id}>{c.display_name} ({c.company_code})</option>)}
                </select></Field>
                <Field label="Subject"><input name="subject" required maxLength={200} defaultValue={ticket.data?.subject ?? ""} /></Field>
                <Field label="Details" wide><textarea name="details" rows={4} maxLength={5000} defaultValue={ticket.data?.details ?? ""} /></Field>
                <Field label="Priority"><select name="priority" defaultValue={ticket.data?.priority ?? "normal"}>{PRIORITIES.map((o) => <option key={o} value={o}>{titleCase(o)}</option>)}</select></Field>
                <Field label="Status"><select name="status" defaultValue={ticket.data?.status ?? "open"}>{STATUSES.map((o) => <option key={o} value={o}>{titleCase(o)}</option>)}</select></Field>
              </Form>
            </Card>}
    </Page>
  )
}
