// Request/response helpers and strict input validation for the control API.
export class ApiError extends Error {
  constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra; }
}
export const fail = (status, code, message, extra) => { throw new ApiError(status, code, message, extra); };
export const badInput = (field, message) => fail(400, "INVALID_INPUT", message || `Invalid ${field}.`, { field });

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store", ...headers },
  });
}

export async function readBody(request, max = 32768) {
  if (!request.body) return new Uint8Array();
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > max) fail(413, "BODY_TOO_LARGE", "Request body too large.");
  const reader = request.body.getReader();
  const parts = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) { await reader.cancel(); fail(413, "BODY_TOO_LARGE", "Request body too large."); }
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
  const out = new Uint8Array(size); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
export async function readJson(request, max) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") || "")) fail(415, "JSON_REQUIRED", "JSON body required.");
  const bytes = await readBody(request, max);
  let body;
  try { body = JSON.parse(new TextDecoder().decode(bytes) || "{}"); } catch { fail(400, "INVALID_JSON", "Malformed JSON."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) fail(400, "INVALID_JSON", "JSON object required.");
  return body;
}

// ---------------------------------------------------------------- validators
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
export function text(v, field, { min = 1, max = 200, optional = false } = {}) {
  if (v === undefined || v === null || (optional && v === "")) {
    if (optional) return "";
    badInput(field, `${label(field)} is required.`);
  }
  if (typeof v !== "string") badInput(field);
  const s = v.trim().replace(/\s+/g, " ");
  if (CONTROL.test(s)) badInput(field);
  if (s.length < min) badInput(field, `${label(field)} must be at least ${min} characters.`);
  if (s.length > max) badInput(field, `${label(field)} must be at most ${max} characters.`);
  return s;
}
export function multiline(v, field, max = 500) {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string" || v.length > max || CONTROL.test(v.replace(/[\r\n\t]/g, ""))) badInput(field);
  return v.trim();
}
export function email(v, field = "email") {
  const s = text(v, field, { min: 3, max: 254 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s)) badInput(field, "Enter a valid email address.");
  return s;
}
export function int(v, field, { min = 0, max = Number.MAX_SAFE_INTEGER, optional = false } = {}) {
  if ((v === undefined || v === null || v === "") && optional) return null;
  const n = typeof v === "string" && /^-?\d+$/.test(v.trim()) ? Number(v) : v;
  if (!Number.isSafeInteger(n) || n < min || n > max) badInput(field, `${label(field)} must be a whole number between ${min} and ${max}.`);
  return n;
}
export function bool(v, field) { if (typeof v !== "boolean") badInput(field); return v; }
export function oneOf(v, field, values) { if (!values.includes(v)) badInput(field, `${label(field)} must be one of: ${values.join(", ")}.`); return v; }
export function isoDate(v, field, { optional = false } = {}) {
  if ((v === undefined || v === null || v === "") && optional) return null;
  if (typeof v !== "string" || v.length > 40) badInput(field);
  const d = new Date(v);
  if (!Number.isFinite(d.valueOf()) || d.getUTCFullYear() < 2020 || d.getUTCFullYear() > 2100) badInput(field, `${label(field)} must be a valid date.`);
  return d.toISOString();
}
export function featureKey(v, field = "feature_key") {
  if (typeof v !== "string" || !/^[a-z0-9_]{2,64}$/.test(v)) badInput(field, "Feature keys use lowercase letters, digits and underscores.");
  return v;
}
export function id(v, field = "id") {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(v)) badInput(field);
  return v;
}
export function color(v, field) {
  if (typeof v !== "string" || !/^#[0-9a-fA-F]{6}$/.test(v)) badInput(field, `${label(field)} must be a hex colour like #826324.`);
  return v.toLowerCase();
}
export function companyCode(v, field = "company_code") {
  const s = typeof v === "string" ? v.trim().toUpperCase() : "";
  // Shared rule with ONE CLICK HR and the legacy app: 3–32 chars, A–Z 0–9 _ -, starting with a letter or digit.
  if (!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(s)) badInput(field, "Company code: 3–32 characters (A–Z, 0–9, hyphen, underscore), starting with a letter or digit.");
  return s;
}
export function gstin(v) {
  if (v === undefined || v === null || v === "") return null;
  const s = String(v).trim().toUpperCase();
  if (!/^[0-9]{2}[A-Z0-9]{13}$/.test(s)) badInput("gstin", "GSTIN must be 15 characters.");
  return s;
}
export function phone(v) {
  if (v === undefined || v === null || v === "") return "";
  const s = String(v).trim();
  if (!/^\+?[0-9][0-9 -]{6,18}$/.test(s)) badInput("contact_phone", "Enter a valid phone number.");
  return s;
}
/** Rupees as string/number with up to 2 decimals -> integer paise. */
export function money(v, field) {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) badInput(field, `${label(field)} must be an amount in rupees (max 2 decimals).`);
  const [r, p = ""] = s.split(".");
  return Number(r) * 100 + Number(p.padEnd(2, "0"));
}
const label = (f) => f.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

export function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}
