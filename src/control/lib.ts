// API client, formatting and hash routing for the Control Center.
import { useEffect, useState, useSyncExternalStore, useCallback } from "react"

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public extra: Record<string, unknown> = {}) { super(message) }
}

export async function api<T = any>(method: string, path: string, body?: unknown, raw?: { bytes: Blob; type: string }): Promise<T> {
  const headers: Record<string, string> = { "X-OC-Control": "1" }
  let payload: BodyInit | undefined
  if (raw) { payload = raw.bytes; headers["Content-Type"] = raw.type }
  else if (body !== undefined) { payload = JSON.stringify(body); headers["Content-Type"] = "application/json" }
  let res: Response
  try { res = await fetch("/api/v1" + path, { method, headers, body: payload, credentials: "same-origin", cache: "no-store" }) }
  catch { throw new ApiError(0, "NETWORK", "Network unavailable. Check your connection and retry.") }
  let json: any = null
  try { json = await res.json() } catch { /* non-JSON */ }
  if (!res.ok || !json?.ok) {
    const e = json?.error ?? {}
    if (res.status === 401 && e.code === "UNAUTHENTICATED") window.dispatchEvent(new Event("oc:signed-out"))
    throw new ApiError(res.status, e.code ?? "ERROR", e.message ?? `Request failed (${res.status}).`, e)
  }
  return json.data as T
}

/** Fetches a protected image and returns a data: URL (CSP allows data: images, not blob:). */
export async function protectedImage(path: string): Promise<string | null> {
  const res = await fetch("/api/v1" + path, { headers: { "X-OC-Control": "1" }, credentials: "same-origin", cache: "no-store" })
  if (!res.ok) return null
  const blob = await res.blob()
  return new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.onerror = () => resolve(null); r.readAsDataURL(blob) })
}

export function useLoad<T>(loader: () => Promise<T>, deps: unknown[] = []) {
  const [state, setState] = useState<{ data?: T; error?: ApiError; loading: boolean }>({ loading: true })
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true
    setState((s) => ({ ...s, loading: true, error: undefined }))
    loader().then((data) => live && setState({ data, loading: false }), (error) => live && setState({ error, loading: false }))
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick])
  const reload = useCallback(() => setTick((t) => t + 1), [])
  return { ...state, reload }
}

// ---------------------------------------------------------------- routing (hash based, full-screen pages)
const subscribe = (cb: () => void) => { window.addEventListener("hashchange", cb); return () => window.removeEventListener("hashchange", cb) }
export function useRoute() {
  const hash = useSyncExternalStore(subscribe, () => location.hash || "#/dashboard")
  const [path, query = ""] = hash.slice(1).split("?")
  return { path, parts: path.split("/").filter(Boolean), query: new URLSearchParams(query) }
}
export function go(path: string, replace = false) {
  const target = "#" + path
  if (replace) history.replaceState(null, "", target), window.dispatchEvent(new HashChangeEvent("hashchange"))
  else location.hash = path
  window.scrollTo({ top: 0 })
}
/** Parent of the current route: the single Back button always goes one level up. */
export function parentOf(path: string) {
  const p = path.split("/").filter(Boolean)
  if (p.length <= 1) return null
  if (p[0] === "clients" && p.length >= 3) return "/clients/" + p[1]
  if (p[0] === "legacy" && p.length >= 3) return "/legacy/" + p[1]
  if (p[0] === "legacy" && p.length === 2) return null // top-level sidebar destinations
  return "/" + p.slice(0, -1).join("/")
}

// ---------------------------------------------------------------- formatting
const inr = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 })
export const money = (paise?: number | null) => inr.format((paise ?? 0) / 100)
export const rupees = (paise?: number | null) => ((paise ?? 0) / 100).toFixed(2)
export function bytes(n?: number | null) {
  if (n == null) return "—"
  const u = ["B", "KB", "MB", "GB", "TB"]
  let i = 0, v = n
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++ }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`
}
export const GB = 1024 ** 3
const df = new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "numeric" })
const dtf = new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
export const date = (s?: string | null) => (s ? df.format(new Date(s)) : "—")
export const dateTime = (s?: string | null) => (s ? dtf.format(new Date(s)) : "—")
export function relative(s?: string | null) {
  if (!s) return "—"
  const d = (Date.parse(s) - Date.now()) / 86400000
  const r = new Intl.RelativeTimeFormat("en", { numeric: "auto" })
  if (Math.abs(d) < 1) { const h = Math.round(d * 24); return Math.abs(h) < 1 ? "just now" : r.format(h, "hour") }
  return r.format(Math.round(d), "day")
}
export const toLocalInput = (iso?: string | null) => { if (!iso) return ""; const d = new Date(iso); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16) }
export const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : undefined)
export const pct = (used: number, limit: number) => (limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0)
export const titleCase = (s: string) => s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())

export type Me = { authenticated: boolean; stage?: string; admin?: { id: string; email: string; display_name: string; role: string }; permissions?: string[] }
