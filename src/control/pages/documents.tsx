// Company documents (metadata in D1, files in R2). Same table, actions and upload form as before:
// upload, retry a pending upload with the original file, download, archive (file retained).
import React, { useState } from "react"
import { api, bytes, dateTime, go, titleCase, useLoad } from "../lib"
import { Badge, Btn, Card, ConfirmButton, ErrorBox, Field, Form, Loading, Meter, Notice, Page, Table, useCan } from "../ui"

const MAX = 10 * 1024 * 1024
const TYPES = ["application/pdf", "image/png", "image/jpeg"]
function checkFile(file: File | null) {
  if (!file || !file.size) throw new Error("Choose a file.")
  if (file.size > MAX) throw new Error("Files must be 10 MB or smaller.")
  if (!TYPES.includes(file.type)) throw new Error("Upload a PDF, PNG or JPEG file.")
  return file
}

export function Documents() {
  const can = useCan()
  const [q, setQ] = useState("")
  const [term, setTerm] = useState("")
  const list = useLoad<any>(() => api("GET", `/documents${term ? "?q=" + encodeURIComponent(term) : ""}`), [term])
  const cols = [
    { label: "Company", cell: (r: any) => <>{r.display_name} <small className="oc-mono oc-muted">{r.company_code}</small></> },
    { label: "Category", cell: (r: any) => r.category },
    { label: "Filename", cell: (r: any) => r.filename },
    { label: "Size", cell: (r: any) => bytes(r.size_bytes) },
    { label: "Status", cell: (r: any) => <Badge value={r.status} /> },
    { label: "Created At", cell: (r: any) => dateTime(r.created_at) },
    { label: "Actions", cell: (r: any) => <div className="oc-row" onClick={(e) => e.stopPropagation()}>
      {r.status === "uploaded" && <DownloadButton id={r.id} filename={r.filename} />}
      {r.status === "uploaded" && can("documents.manage") && <ConfirmButton label="Archive" kind="danger" confirm="Archive this document? The stored file is retained." onConfirm={async () => { await api("POST", `/documents/${r.id}/archive`, {}); list.reload() }} />}
      {r.status === "pending" && can("documents.manage") && <Btn kind="ghost" onClick={() => go(`/documents/${r.id}/retry`)}>Retry upload</Btn>}
    </div> },
  ]
  return (
    <Page title="Company documents" subtitle="Support" back={null}>
      <Card actions={can("documents.manage") ? <Btn kind="primary" onClick={() => go("/documents/upload")}>Upload document</Btn> : undefined}>
        <form className="oc-toolbar" onSubmit={(e) => { e.preventDefault(); setTerm(q.trim()) }}>
          <input type="search" placeholder="Search" aria-label="Search Company documents" value={q} onChange={(e) => { setQ(e.target.value); if (!e.target.value) setTerm("") }} />
        </form>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : <Table rows={list.data.items} cols={cols} empty="No records." />}
      </Card>
    </Page>
  )
}

function DownloadButton({ id, filename }: { id: string; filename: string }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  return <>
    <Btn kind="ghost" busy={busy} onClick={async () => {
      setBusy(true); setErr(null)
      try {
        const res = await fetch(`/api/v1/documents/${id}/download`, { headers: { "X-OC-Control": "1" }, credentials: "same-origin", cache: "no-store" })
        if (!res.ok) { const j = await res.json().catch(() => null); throw new Error(j?.error?.message ?? "Private download failed.") }
        const url = URL.createObjectURL(await res.blob())
        const a = document.createElement("a"); a.href = url; a.download = filename || "document"; a.click()
        setTimeout(() => URL.revokeObjectURL(url), 10000)
      } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
    }}>Download</Btn>
    {err && <em className="oc-inline-error">{err}</em>}
  </>
}

function QuotaMeter({ clientId }: { clientId: string }) {
  const q = useLoad<any>(() => api("GET", `/documents/quota?client_id=${clientId}`), [clientId])
  if (!q.data) return null
  return <Meter label="Company document storage" used={q.data.used_bytes} limit={q.data.quota_bytes} format={(n) => bytes(n)} />
}

export function DocumentUpload() {
  const can = useCan()
  const clients = useLoad<any[]>(() => api("GET", "/clients"))
  const meta = useLoad<any>(() => api("GET", "/documents/quota"))
  const [clientId, setClientId] = useState("")
  return (
    <Page title="Upload document" subtitle="Support" back="/documents">
      {!can("documents.manage") ? <Notice tone="bad">Your role cannot change this module.</Notice>
        : clients.loading || meta.loading ? <Loading /> : clients.error || meta.error ? <ErrorBox error={clients.error ?? meta.error} />
          : <Card>
            <Form submit="Upload" onSubmit={async (fd) => {
              const file = checkFile(fd.get("file") as File | null)
              const qs = new URLSearchParams({ client_id: String(fd.get("client_id")), category: String(fd.get("category")), filename: file.name })
              await api("PUT", `/documents/upload?${qs}`, undefined, { bytes: file, type: file.type })
              go("/documents")
            }}>
              <Field label="Company"><select name="client_id" required value={clientId} onChange={(e) => setClientId(e.target.value)}>
                <option value="" disabled>Select…</option>
                {clients.data!.filter((c) => c.lifecycle !== "archived").map((c) => <option key={c.id} value={c.id}>{c.display_name} ({c.company_code})</option>)}
              </select></Field>
              <Field label="Document category"><select name="category">{meta.data.categories.map((o: string) => <option key={o} value={o}>{titleCase(o)}</option>)}</select></Field>
              <Field label="Private file (PDF, PNG, JPEG; max 10 MB)" wide><input type="file" name="file" accept="application/pdf,image/png,image/jpeg" required /></Field>
              {clientId && <div className="wide"><QuotaMeter clientId={clientId} /></div>}
            </Form>
          </Card>}
    </Page>
  )
}

export function DocumentRetry({ id }: { id: string }) {
  const can = useCan()
  const doc = useLoad<any>(() => api("GET", "/documents?status=pending").then((r) => r.items.find((d: any) => d.id === id) ?? null), [id])
  return (
    <Page title="Retry upload" subtitle="Support" back="/documents">
      {!can("documents.manage") ? <Notice tone="bad">Your role cannot change this module.</Notice>
        : doc.loading ? <Loading /> : doc.error ? <ErrorBox error={doc.error} /> : !doc.data ? <Notice tone="bad">This upload is no longer pending.</Notice>
          : <Card>
            <Form submit="Upload" onSubmit={async (fd) => {
              const file = checkFile(fd.get("file") as File | null)
              if (file.name !== doc.data.filename || file.size !== doc.data.size_bytes || file.type !== doc.data.mime_type) throw new Error("Retry with the original file.")
              await api("PUT", `/documents/${id}/upload?filename=${encodeURIComponent(file.name)}`, undefined, { bytes: file, type: file.type })
              go("/documents")
            }}>
              <Notice>Choose the original file: <b>{doc.data.filename}</b> ({bytes(doc.data.size_bytes)}) for {doc.data.display_name}.</Notice>
              <Field label="Private file (PDF, PNG, JPEG; max 10 MB)" wide><input type="file" name="file" accept="application/pdf,image/png,image/jpeg" required /></Field>
            </Form>
          </Card>}
    </Page>
  )
}
