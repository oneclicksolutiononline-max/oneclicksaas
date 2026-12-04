"use client"

import { LogIn, Lock, Mail, ShieldCheck } from "lucide-react"

// The legacy auth controller owns this form's uncontrolled values and events.
// No demo authentication, password persistence or provider tokens in React state.
function GoogleMark() {
  return <svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true"><path fill="#4285F4" d="M43.61 24.46c0-1.36-.12-2.67-.35-3.94H24v7.46h11.03a9.43 9.43 0 0 1-4.09 6.19v5.15h6.62c3.87-3.56 6.05-8.79 6.05-14.86Z"/><path fill="#34A853" d="M24 44c5.51 0 10.13-1.82 13.51-4.68l-6.62-5.15a12.14 12.14 0 0 1-18.07-6.36H6v5.31A20 20 0 0 0 24 44Z"/><path fill="#FBBC05" d="M12.82 27.81a12 12 0 0 1 0-7.62v-5.31H6a20 20 0 0 0 0 18.24l6.82-5.31Z"/><path fill="#EA4335" d="M24 11.9c2.91 0 5.52 1 7.57 2.96l5.68-5.68A19.2 19.2 0 0 0 24 4 20 20 0 0 0 6 14.88l6.82 5.31A12 12 0 0 1 24 11.9Z"/></svg>
}
export function SignIn2() {
  return <section id="login" className="login oc-signin relative w-full">
    <div className="oc-brandline"><span className="brand-mark">OC</span><span>ONE CLICK <strong>SaaS</strong></span></div>
    <div className="oc-login-icon"><LogIn size={26} strokeWidth={1.6} aria-hidden="true"/></div>
    <h1>Sign in to your workspace</h1>
    <p className="oc-description">Secure access to your SaaS control center.</p>
    <p id="sessionStatus" role="status" hidden>Checking your secure session…</p>
    <form id="signin">
      <label htmlFor="signinEmail">Email address</label>
      <div className="oc-field"><Mail size={17} aria-hidden="true"/><input id="signinEmail" name="email" type="email" placeholder="Enter your email" autoComplete="username" required /></div>
      <label htmlFor="passwordField">Password</label>
      <div className="oc-field oc-password"><Lock size={17} aria-hidden="true"/><input id="passwordField" type="password" name="password" placeholder="Enter your password" autoComplete="current-password" required/><button id="passwordToggle" type="button" aria-label="Show password" aria-pressed="false">Show</button></div>
      <label className="remember"><input id="rememberMe" type="checkbox" name="remember"/><span>Remember me for 24 hours<small>Only on a trusted personal device.</small></span></label>
      <button id="signinSubmit" className="oc-submit" type="submit" disabled>Sign in <span aria-hidden="true">→</span></button>
      <div className="oc-auth-links"><button id="emailOtpButton" type="button">Sign in with email OTP</button><button id="forgotButton" type="button">Forgot password?</button></div><div className="oc-divider"><span>or continue with</span></div>
      <button id="googleSignin" className="oc-google" type="button" disabled><GoogleMark/><span>Continue with Google</span></button>
      <small id="googleStatus" className="oc-provider-status" role="status">Checking Google sign-in availability…</small>
    </form>
    <form id="mfa" hidden>
      <h2>Two-step verification</h2><p id="mfaHint"></p><code id="mfaSecret" aria-label="Authenticator setup key"></code>
      <label htmlFor="mfaCode">Authenticator code</label><input id="mfaCode" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} placeholder="000000" required/>
      <button id="mfaVerify" type="submit">Verify and continue</button><button type="button" className="secondary" id="mfaCancel">Cancel</button>
    </form>
    <form id="otpForm" hidden><h2 id="otpTitle">Email verification</h2><p id="otpHint"></p><label htmlFor="otpEmail">Registered email</label><input id="otpEmail" type="email" required/><button id="sendEmailCode" type="button" className="secondary">Send email code</button><label htmlFor="emailCode">Email code</label><input id="emailCode" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required/><button id="verifyEmailCode" type="submit">Verify code</button><button id="otpCancel" type="button" className="secondary">Cancel</button></form><form id="passwordSetup" hidden><h2>Set your own password</h2><p>Use at least 12 characters. Your password is private.</p><label htmlFor="newPassword">New password</label><input id="newPassword" type="password" autoComplete="new-password" minLength={12} maxLength={128} required/><label htmlFor="confirmPassword">Confirm password</label><input id="confirmPassword" type="password" autoComplete="new-password" minLength={12} maxLength={128} required/><button id="savePassword" type="submit">Save password</button><button id="passwordSetupCancel" type="button" className="secondary">Cancel</button></form><div className="oc-secure"><ShieldCheck size={15} aria-hidden="true"/> <span>Authorized administrators only · MFA protected</span></div>
  </section>
}
