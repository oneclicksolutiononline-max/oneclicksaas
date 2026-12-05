import React, { useEffect, useState } from "react"
import QRCode from "qrcode"
import { api, go } from "../lib"
import { Btn, ErrorBox, Field, Notice } from "../ui"

function AuthCard({ title, lead, children }: { title: string; lead: string; children: React.ReactNode }) {
  return (
    <main className="oc-auth">
      <div className="oc-auth-card">
        <div className="oc-brand"><img src="/branding/one-click-icon-hd.svg" alt="" width="40" height="40" /><span>ONE CLICK <b>SaaS</b><small>CONTROL CENTER</small></span></div>
        <h1>{title}</h1>
        <p>{lead}</p>
        {children}
      </div>
      <p className="oc-auth-foot">Protected area. Two-factor authentication is mandatory for every account.</p>
    </main>
  )
}

function useSubmit(fn: (fd: FormData) => Promise<void>) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const onSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault(); if (busy) return
    setBusy(true); setError(null)
    try { await fn(new FormData(e.currentTarget)) } catch (err) { setError(err as Error) } finally { setBusy(false) }
  }
  return { busy, error, onSubmit }
}

export function Login({ onStage }: { onStage: (stage: string) => void }) {
  const { busy, error, onSubmit } = useSubmit(async (fd) => {
    const r = await api<{ stage: string }>("POST", "/auth/login", { email: fd.get("email"), password: fd.get("password") })
    onStage(r.stage)
  })
  return (
    <AuthCard title="Sign in" lead="Super Admin and staff access to the SaaS control plane.">
      <form className="oc-form" onSubmit={onSubmit}>
        <ErrorBox error={error} />
        <Field label="Work email"><input name="email" type="email" autoComplete="username" required maxLength={254} autoFocus /></Field>
        <Field label="Password"><input name="password" type="password" autoComplete="current-password" required maxLength={256} /></Field>
        <Btn type="submit" kind="primary" busy={busy} className="block">Continue</Btn>
      </form>
    </AuthCard>
  )
}

export function Mfa({ stage, onDone, onCancel }: { stage: string; onDone: () => void; onCancel: () => void }) {
  const enrolling = stage === "mfa_enroll"
  const [enroll, setEnroll] = useState<{ secret: string; qr: string } | null>(null)
  const [enrollError, setEnrollError] = useState<Error | null>(null)
  useEffect(() => {
    if (!enrolling) return
    api<{ secret: string; otpauth_uri: string }>("POST", "/auth/mfa/enroll")
      .then(async (r) => setEnroll({ secret: r.secret, qr: await QRCode.toDataURL(r.otpauth_uri, { margin: 1, width: 220, color: { dark: "#252521", light: "#ffffff" } }) }))
      .catch(setEnrollError)
  }, [enrolling])
  const { busy, error, onSubmit } = useSubmit(async (fd) => { await api("POST", "/auth/mfa/verify", { code: String(fd.get("code") || "").replace(/\s/g, "") }); onDone() })
  return (
    <AuthCard title={enrolling ? "Set up two-factor authentication" : "Two-factor verification"} lead={enrolling ? "Scan the code with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password), then enter the 6-digit code." : "Enter the 6-digit code from your authenticator app."}>
      <ErrorBox error={enrollError} />
      {enrolling && enroll && (
        <div className="oc-qr">
          <img src={enroll.qr} alt="Authenticator QR code" width={220} height={220} />
          <details><summary>Can't scan? Enter the key manually</summary><code>{enroll.secret.replace(/(.{4})/g, "$1 ").trim()}</code></details>
        </div>
      )}
      <form className="oc-form" onSubmit={onSubmit}>
        <ErrorBox error={error} />
        <Field label="Authentication code"><input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} required autoFocus /></Field>
        <Btn type="submit" kind="primary" busy={busy} className="block">Verify</Btn>
        <Btn kind="ghost" className="block" onClick={onCancel}>Use a different account</Btn>
      </form>
    </AuthCard>
  )
}

export function Setup({ token }: { token: string }) {
  const [done, setDone] = useState<string | null>(null)
  const { busy, error, onSubmit } = useSubmit(async (fd) => {
    if (fd.get("password") !== fd.get("confirm")) throw new Error("The passwords do not match.")
    const r = await api<{ email: string }>("POST", "/auth/setup", { token, password: fd.get("password") })
    history.replaceState(null, "", location.pathname)
    setDone(r.email)
  })
  if (done) return (
    <AuthCard title="Password set" lead={`Your account ${done} is ready. Sign in next and set up two-factor authentication.`}>
      <Btn kind="primary" className="block" onClick={() => go("/dashboard", true)}>Go to sign in</Btn>
    </AuthCard>
  )
  return (
    <AuthCard title="Set your password" lead="This one-time link activates your account. It expires 72 hours after it was issued.">
      <form className="oc-form" onSubmit={onSubmit}>
        <ErrorBox error={error} />
        <Notice>Use at least 12 characters and mix three of: lowercase, uppercase, digits and symbols.</Notice>
        <Field label="New password"><input name="password" type="password" autoComplete="new-password" minLength={12} maxLength={256} required autoFocus /></Field>
        <Field label="Confirm password"><input name="confirm" type="password" autoComplete="new-password" minLength={12} maxLength={256} required /></Field>
        <Btn type="submit" kind="primary" busy={busy} className="block">Activate account</Btn>
      </form>
    </AuthCard>
  )
}
