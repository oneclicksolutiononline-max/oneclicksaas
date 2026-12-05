// Transactional email: branded client-administrator invitations.
// Provider-neutral outbox (saas_email_messages) + the owner-approved Resend adapter.
// Release-gated: nothing is sent unless EMAIL_PROVIDER=resend and RESEND_API_KEY + EMAIL_FROM are set.
// The message body carries a single-use activation link, so it is stored encrypted and wiped once sent.
import { auditStmt } from "./auth.mjs";
import { decryptSecret, encryptSecret, timingSafeEqual } from "./crypto.mjs";
import { fail, readBody } from "./http.mjs";

const RESEND_API = "https://api.resend.com/emails";
const BACKOFF_MIN = [1, 5, 15, 60, 240];
const SIG_WINDOW_S = 300;
const enc = new TextEncoder();
const nowIso = () => new Date().toISOString();

/** Returns the active provider name, or null when email is not configured (invites fall back to copy-link). */
export function emailProvider(env) {
  if (env.EMAIL_PROVIDER === "resend" && typeof env.RESEND_API_KEY === "string" && env.RESEND_API_KEY.length >= 10 && validFrom(env.EMAIL_FROM)) return "resend";
  return null;
}
const validFrom = (s) => typeof s === "string" && s.length <= 200 && /^[^<>\r\n]*<?[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>?$/.test(s.trim());

// ---------------------------------------------------------------- template
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const safeColor = (c, d) => (/^#[0-9a-fA-F]{6}$/.test(c || "") ? c : d);
export function formatExpiry(iso) {
  return new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" }).format(new Date(iso)) + " IST";
}
/** Branded invitation: company name, company code, activation link and expiry. Text + HTML, no remote images or scripts. */
export function renderInvitation({ companyName, companyCode, fullName, role, inviteUrl, expiresAt, brand = {} }) {
  const primary = safeColor(brand.primary_color, "#826324"), accent = safeColor(brand.accent_color, "#252521");
  const roleLabel = role === "hr_admin" ? "HR administrator" : "company administrator";
  const expiry = formatExpiry(expiresAt);
  const subject = `Activate your ONE CLICK HR access for ${companyName}`.slice(0, 200);
  const text = [
    `Hello ${fullName},`, "",
    `You have been invited as the ${roleLabel} for ${companyName} on ONE CLICK HR.`, "",
    `Company name: ${companyName}`, `Company code: ${companyCode}`, `Link expires: ${expiry}`, "",
    `Activate your access: ${inviteUrl}`, "",
    "This link works once. During activation you will confirm this email address with a one-time code.",
    "If you were not expecting this invitation, ignore this email; nothing will happen.", "",
    "ONE CLICK SOLUTION",
  ].join("\n");
  const row = (k, v) => `<tr><td style="padding:6px 0;color:#6b6b63;font-size:13px">${esc(k)}</td><td style="padding:6px 0 6px 16px;font-size:14px;font-weight:600;color:#252521">${esc(v)}</td></tr>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f6f4ef;font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#252521">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f4ef;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;border:1px solid #e7e2d6;overflow:hidden">
<tr><td style="background:${accent};padding:18px 28px;color:#ffffff;font-size:17px;font-weight:700;letter-spacing:.3px">ONE CLICK <span style="color:${primary === accent ? "#d9b866" : "#e9d39a"}">HR</span></td></tr>
<tr><td style="padding:28px">
<p style="margin:0 0 12px;font-size:16px">Hello ${esc(fullName)},</p>
<p style="margin:0 0 20px;font-size:15px;line-height:1.55">You have been invited as the <strong>${esc(roleLabel)}</strong> for <strong>${esc(companyName)}</strong> on ONE CLICK HR.</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px">${row("Company name", companyName)}${row("Company code", companyCode)}${row("Link expires", expiry)}</table>
<table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="border-radius:10px;background:${primary}"><a href="${esc(inviteUrl)}" style="display:inline-block;padding:13px 26px;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px">Activate access</a></td></tr></table>
<p style="margin:22px 0 0;font-size:13px;line-height:1.55;color:#6b6b63">This link works once. During activation you will confirm this email address with a one-time code. If the button does not work, copy this address into your browser:<br><span style="word-break:break-all;color:#252521">${esc(inviteUrl)}</span></p>
<p style="margin:18px 0 0;font-size:13px;color:#6b6b63">Not expecting this invitation? Ignore this email; nothing will happen.</p>
</td></tr>
<tr><td style="padding:16px 28px;border-top:1px solid #eee9dd;font-size:12px;color:#8a8a80">ONE CLICK SOLUTION · Sent on behalf of ${esc(companyName)}</td></tr>
</table></td></tr></table></body></html>`;
  return { subject, text, html };
}

// ---------------------------------------------------------------- outbox
/** Statements that queue an encrypted invitation email in the caller's batch. */
export async function queueInvitationEmail(env, db, { messageId, clientId, invitationId, to, content, actor }) {
  const payload = await encryptSecret(env, JSON.stringify({ to, ...content }), "email:" + messageId);
  return db.prepare("INSERT INTO saas_email_messages(id,kind,client_id,invitation_id,to_email,subject,provider,payload_enc,created_by) VALUES(?,'client_invitation',?,?,?,?,?,?,?)")
    .bind(messageId, clientId, invitationId, to, content.subject, emailProvider(env), payload, actor);
}

/** Human-readable reason shown to staff (never includes secrets). */
function describe(status, body) {
  const detail = typeof body?.message === "string" ? body.message.slice(0, 160) : "";
  if (status === 401 || status === 403) return "The email provider rejected the API key or sending domain. Check the email settings.";
  if (status === 422 || status === 400) return "The email provider rejected the message" + (detail ? `: ${detail}` : ".");
  if (status === 429) return "The email provider is rate limiting. It will retry automatically.";
  if (status >= 500) return "The email provider is temporarily unavailable. It will retry automatically.";
  return `Unexpected response from the email provider (HTTP ${status}).`;
}

async function sendViaResend(env, msg, content) {
  const transport = env.EMAIL_TRANSPORT ?? { fetch: (r) => fetch(r) }; // EMAIL_TRANSPORT: test/local stand-in only
  const res = await transport.fetch(new Request(RESEND_API, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": msg.id, "User-Agent": "oneclick-saas" },
    body: JSON.stringify({
      from: env.EMAIL_FROM.trim(), to: [content.to], subject: content.subject, html: content.html, text: content.text,
      ...(env.EMAIL_REPLY_TO ? { reply_to: env.EMAIL_REPLY_TO } : {}),
      tags: [{ name: "kind", value: "client_invitation" }],
    }),
    signal: AbortSignal.timeout(10000),
  }));
  let body = null;
  try { body = await res.json(); } catch { /* non-JSON error page */ }
  if (res.ok && typeof body?.id === "string" && body.id.length <= 128) return { ok: true, providerId: body.id };
  return { ok: false, retry: res.status === 429 || res.status >= 500, error: describe(res.status, body) };
}

/** Sends due messages. Safe to run concurrently: each message is claimed with a compare-and-set. */
export async function dispatchEmails(env, { limit = 20, now = Date.now() } = {}) {
  const db = env.DB;
  if (!emailProvider(env)) return { attempted: 0, skipped: "not_configured" };
  // Recover messages stuck in 'sending' (worker crash); the provider idempotency key prevents duplicates.
  await db.prepare("UPDATE saas_email_messages SET status='queued' WHERE status='sending' AND updated_at<?").bind(new Date(now - 10 * 60000).toISOString()).run();
  const due = (await db.prepare("SELECT * FROM saas_email_messages WHERE status='queued' AND next_attempt_at<=? ORDER BY created_at LIMIT ?").bind(new Date(now + 1000).toISOString(), limit).all()).results ?? [];
  let sent = 0;
  for (const m of due) {
    const claim = await db.prepare("UPDATE saas_email_messages SET status='sending',attempts=attempts+1,updated_at=? WHERE id=? AND status='queued'").bind(nowIso(), m.id).run();
    if ((claim.meta?.changes ?? 0) !== 1) continue;
    let r;
    try {
      if (!m.payload_enc) throw Object.assign(Error("missing payload"), { permanent: true });
      const content = JSON.parse(await decryptSecret(env, m.payload_enc, "email:" + m.id));
      r = await sendViaResend(env, m, content);
    } catch (e) {
      r = { ok: false, retry: !e?.permanent && e?.name !== "OperationError", error: e?.name === "TimeoutError" ? "The email provider did not respond in time. It will retry automatically." : "The message could not be prepared or sent." };
    }
    if (r.ok) {
      await db.batch([
        db.prepare("UPDATE saas_email_messages SET status='sent',provider_message_id=?,payload_enc=NULL,sent_at=?,last_error='',updated_at=? WHERE id=? AND status='sending'").bind(r.providerId, nowIso(), nowIso(), m.id),
        auditStmt(db, { actorType: "system", actorId: "mailer", action: "email.sent", targetType: "invitation", targetId: m.invitation_id, clientId: m.client_id, details: { message_id: m.id, to: m.to_email } }),
      ]);
      sent++;
      continue;
    }
    const attempts = m.attempts + 1;
    if (r.retry && attempts < BACKOFF_MIN.length + 1) {
      await db.prepare("UPDATE saas_email_messages SET status='queued',last_error=?,next_attempt_at=?,updated_at=? WHERE id=? AND status='sending'").bind(r.error.slice(0, 300), new Date(Date.now() + BACKOFF_MIN[attempts - 1] * 60000).toISOString(), nowIso(), m.id).run();
    } else {
      await db.batch([
        db.prepare("UPDATE saas_email_messages SET status='failed',payload_enc=NULL,last_error=?,updated_at=? WHERE id=? AND status='sending'").bind(r.error.slice(0, 300), nowIso(), m.id),
        auditStmt(db, { actorType: "system", actorId: "mailer", action: "email.failed", targetType: "invitation", targetId: m.invitation_id, clientId: m.client_id, outcome: "failure", details: { message_id: m.id, to: m.to_email, error: r.error.slice(0, 200) } }),
      ]);
    }
  }
  return { attempted: due.length, sent };
}

// ---------------------------------------------------------------- delivery webhooks (Resend, signed with Svix)
const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
export async function svixSignature(secret, id, ts, body) {
  const raw = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const key = await crypto.subtle.importKey("raw", Uint8Array.from(atob(raw), (c) => c.charCodeAt(0)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64(await crypto.subtle.sign("HMAC", key, enc.encode(`${id}.${ts}.${body}`)));
}
const RANK = { queued: 0, sending: 0, sent: 1, delivery_delayed: 2, delivered: 3, bounced: 4, complained: 4, failed: 4, cancelled: 4 };
const EVENT_STATUS = { "email.sent": "sent", "email.delivered": "delivered", "email.delivery_delayed": "delivery_delayed", "email.bounced": "bounced", "email.complained": "complained", "email.failed": "failed" };

export async function handleEmailWebhook(request, env) {
  const db = env.DB;
  const secret = env.RESEND_WEBHOOK_SECRET;
  if (env.EMAIL_PROVIDER !== "resend" || typeof secret !== "string" || secret.length < 16) fail(503, "EMAIL_WEBHOOK_DISABLED", "Email webhooks are not configured.");
  const id = request.headers.get("svix-id") || "", ts = request.headers.get("svix-timestamp") || "", sigs = request.headers.get("svix-signature") || "";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || !/^\d{10}$/.test(ts) || !sigs) fail(401, "SIGNATURE_INVALID", "Signature required.");
  if (Math.abs(Date.now() / 1000 - Number(ts)) > SIG_WINDOW_S) fail(401, "SIGNATURE_EXPIRED", "Webhook timestamp outside the allowed window.");
  const body = new TextDecoder().decode(await readBody(request, 65536));
  let expected;
  try { expected = await svixSignature(secret, id, ts, body); } catch { fail(503, "EMAIL_WEBHOOK_DISABLED", "Email webhook secret is malformed."); }
  const match = sigs.split(" ").some((p) => { const [ver, sig] = p.split(","); return ver === "v1" && typeof sig === "string" && timingSafeEqual(sig, expected); });
  if (!match) fail(401, "SIGNATURE_INVALID", "Signature mismatch.");
  let evt; try { evt = JSON.parse(body); } catch { fail(400, "INVALID_JSON", "Malformed JSON."); }
  const status = EVENT_STATUS[evt?.type];
  const providerId = typeof evt?.data?.email_id === "string" ? evt.data.email_id : null;
  const msg = providerId ? await db.prepare("SELECT id,status,client_id,invitation_id,to_email FROM saas_email_messages WHERE provider='resend' AND provider_message_id=?").bind(providerId).first() : null;
  // De-duplicate deliveries first; a replayed event id is acknowledged without effect.
  const first = await db.prepare("INSERT INTO saas_email_events(provider,event_id,message_id,type) VALUES('resend',?,?,?) ON CONFLICT DO NOTHING").bind(id, msg?.id ?? null, String(evt?.type || "unknown").slice(0, 64)).run();
  if ((first.meta?.changes ?? 0) === 0 || !status || !msg) return { received: true, applied: false };
  if (RANK[status] <= RANK[msg.status] && !(status === "sent" && msg.status === "sending")) return { received: true, applied: false };
  const at = nowIso();
  const stmts = [db.prepare("UPDATE saas_email_messages SET status=?,delivered_at=CASE WHEN ?='delivered' THEN ? ELSE delivered_at END,last_error=?,payload_enc=NULL,updated_at=? WHERE id=?")
    .bind(status, status, at, ["bounced", "complained", "failed"].includes(status) ? describeEvent(status, evt) : "", at, msg.id)];
  if (["bounced", "complained", "failed"].includes(status)) stmts.push(auditStmt(db, { actorType: "system", actorId: "mailer", action: "email." + status, targetType: "invitation", targetId: msg.invitation_id, clientId: msg.client_id, outcome: "failure", details: { message_id: msg.id, to: msg.to_email } }));
  await db.batch(stmts);
  return { received: true, applied: true, status };
}
function describeEvent(status, evt) {
  if (status === "bounced") return ("The recipient's mail server rejected the message" + (evt?.data?.bounce?.message ? `: ${String(evt.data.bounce.message).slice(0, 150)}` : ".")).slice(0, 300);
  if (status === "complained") return "The recipient marked the message as spam.";
  return "The email provider could not deliver the message.";
}
