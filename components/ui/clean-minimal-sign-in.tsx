"use client"

import { useLayoutEffect } from "react"
import { LogIn, Lock, Mail, ShieldCheck } from "lucide-react"

// The legacy auth controller owns this form's uncontrolled values and events.
// No demo authentication, password persistence or provider tokens in React state.
function GoogleMark() {
  return <svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true"><path fill="#4285F4" d="M43.61 24.46c0-1.36-.12-2.67-.35-3.94H24v7.46h11.03a9.43 9.43 0 0 1-4.09 6.19v5.15h6.62c3.87-3.56 6.05-8.79 6.05-14.86Z"/><path fill="#34A853" d="M24 44c5.51 0 10.13-1.82 13.51-4.68l-6.62-5.15a12.14 12.14 0 0 1-18.07-6.36H6v5.31A20 20 0 0 0 24 44Z"/><path fill="#FBBC05" d="M12.82 27.81a12 12 0 0 1 0-7.62v-5.31H6a20 20 0 0 0 0 18.24l6.82-5.31Z"/><path fill="#EA4335" d="M24 11.9c2.91 0 5.52 1 7.57 2.96l5.68-5.68A19.2 19.2 0 0 0 24 4 20 20 0 0 0 6 14.88l6.82 5.31A12 12 0 0 1 24 11.9Z"/></svg>
}
function WorkspaceArt() {
  return <svg className="oc-workspace-art" viewBox="0 0 550 300" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="oc-metal" x1="0" x2="0" y1="0" y2="1"><stop stopColor="#f4f6f8"/><stop offset=".52" stopColor="#b6bec8"/><stop offset="1" stopColor="#505a68"/></linearGradient>
      <linearGradient id="oc-chart-gold" x1="0" x2="1" y1="0" y2="1"><stop stopColor="#f5d27a"/><stop offset=".55" stopColor="#c28a24"/><stop offset="1" stopColor="#936011"/></linearGradient>
      <linearGradient id="oc-screen" x1="0" x2="1" y1="0" y2="1"><stop stopColor="#ffffff"/><stop offset="1" stopColor="#f7f8fa"/></linearGradient>
      <radialGradient id="oc-shadow"><stop stopColor="#737e90" stopOpacity=".23"/><stop offset="1" stopColor="#737e90" stopOpacity="0"/></radialGradient>
    </defs>
    <ellipse cx="276" cy="263" rx="257" ry="17" fill="url(#oc-shadow)"/>
    <g transform="translate(115 21) skewX(-8)">
      <rect x="0" y="0" width="323" height="222" rx="13" fill="#131b28" stroke="#59616c" strokeWidth="2"/>
      <rect x="9" y="10" width="305" height="201" rx="6" fill="url(#oc-screen)"/>
      <circle cx="161.5" cy="5" r="1.8" fill="#929aaa"/>
      <rect x="20" y="22" width="23" height="13" rx="4" fill="#c18c2e"/><rect x="51" y="26" width="92" height="5" rx="2.5" fill="#dce1e8"/>
      <rect x="252" y="22" width="51" height="12" rx="4" fill="#f3e7ca"/>
      <rect x="20" y="44" width="59" height="151" rx="5" fill="#f3f5f8"/>
      {[0,1,2,3,4,5,6].map(i=><g key={i}><rect x="28" y={56+i*19} width="6" height="6" rx="2" fill={i===0?"#d6a546":"#cfd5df"}/><rect x="39" y={57+i*19} width={i%2?27:31} height="4" rx="2" fill="#d7dce5"/></g>)}
      <rect x="90" y="44" width="111" height="151" rx="6" fill="#fff" stroke="#e9ebef"/>
      <rect x="100" y="56" width="57" height="6" rx="3" fill="#c6ccd5"/><rect x="100" y="69" width="35" height="4" rx="2" fill="#e6e9ee"/>
      {[0,1,2,3].map(i=><path key={i} d={`M100 ${99+i*22}H190`} stroke="#edf0f3"/>)}
      {[42,60,78,105].map((v,i)=><rect key={i} x={105+i*21} y={179-v} width="14" height={v} rx="2" fill="url(#oc-chart-gold)"/>)}
      <rect x="210" y="44" width="94" height="151" rx="6" fill="#fff" stroke="#e9ebef"/>
      <rect x="221" y="56" width="54" height="6" rx="3" fill="#c6ccd5"/>
      <circle cx="257" cy="121" r="32" fill="none" stroke="#f0e4c9" strokeWidth="18"/>
      <circle cx="257" cy="121" r="32" fill="none" stroke="url(#oc-chart-gold)" strokeWidth="18" strokeDasharray="142 202" transform="rotate(-90 257 121)"/>
      <rect x="231" y="169" width="52" height="5" rx="2" fill="#dfe3e9"/>
    </g>
    <path d="M88 243H444L494 254V261Q488 266 473 266H52Q41 265 34 260V254Z" fill="url(#oc-metal)" stroke="#9ca4af" strokeWidth=".7"/>
    <path d="M196 244H325L312 250H209Z" fill="#a0a8b4"/>
    <g transform="translate(410 105) rotate(6)">
      <rect x="0" y="0" width="93" height="166" rx="15" fill="#151c27" stroke="#808a99" strokeWidth="1.3"/>
      <rect x="5" y="5" width="83" height="156" rx="11" fill="#fff"/>
      <rect x="31" y="9" width="31" height="8" rx="4" fill="#151c27"/>
      <rect x="14" y="26" width="19" height="7" rx="3" fill="#d4a13b"/><rect x="39" y="28" width="32" height="4" rx="2" fill="#dce1e8"/>
      {[0,1,2,3,4].map(i=><g key={i}><rect x="12" y={41+i*22} width="69" height="18" rx="4" fill="#f7f8fa" stroke="#eceef1"/><circle cx="22" cy={50+i*22} r="5" fill="#d0a04b"/><rect x="33" y={46+i*22} width="36" height="3" rx="1.5" fill="#bfc6d1"/><rect x="33" y={52+i*22} width="25" height="2" rx="1" fill="#e1e4ea"/></g>)}
      <rect x="29" y="154" width="35" height="3" rx="1.5" fill="#353b45"/>
    </g>
  </svg>
}
function Skyline() {
  return <svg className="oc-skyline" viewBox="0 0 700 130" aria-hidden="true" preserveAspectRatio="xMaxYMax meet"><g fill="#dce2eb">
    <path d="M0 130V99H24V84H46V130M52 130V71H79V60H91V71H109V130M119 130V89H146V130M155 130V51H201V130M207 130V84H228V130M238 130V64H282V130M292 130V89H314V130M326 130V43H366V33H376V43H389V130M401 130V78H434V130M444 130V63H483V130M494 130V91H518V130M525 130V54H565V130M576 130V80H600V130M611 130V99H637V130M645 130V73H684V130Z"/>
    </g><g stroke="#fff" opacity=".8" strokeWidth="3" strokeDasharray="4 8">{[164,175,186,247,258,269,337,349,360,372,453,464,475,537,548,559].map(x=><path key={x} d={`M${x} 72V125`}/>)}</g>
    <g stroke="#c7a04f" strokeWidth="2" fill="none"><path d="M565 130V18M561 130V18M514 25H673M514 25L565 5 673 25M565 5V18M565 18L552 25M565 18L578 25M649 25V57M646 57H652"/><path d="M561 36L565 46 561 56 565 66 561 76 565 86 561 96 565 106 561 116 565 126"/></g></svg>
}

function useLoginViewport() {
  useLayoutEffect(() => {
    const root = document.getElementById("login")
    if (!root) return
    const vv = window.visualViewport
    let frame = 0, baseline = 0, width = 0
    const update = () => {
      if (root.hidden) return
      if (vv && Math.abs(vv.scale - 1) > .025) return
      const h = Math.floor(vv?.height ?? window.innerHeight)
      const w = Math.floor(vv?.width ?? window.innerWidth)
      const active = document.activeElement
      const typing = active instanceof HTMLInputElement && root.contains(active) && !["checkbox","radio","button","submit"].includes(active.type)
      if (Math.abs(w-width)>60) { width=w; baseline=h }
      if (!typing) baseline=h
      else baseline=Math.max(baseline,h)
      const keyboard = typing && window.matchMedia('(pointer: coarse)').matches && baseline-h>100
      root.style.setProperty("--oc-visible-height",h+"px")
      root.style.setProperty("--oc-visible-top",keyboard?Math.max(0,vv?.offsetTop??0)+"px":"0px")
      root.classList.toggle("oc-compact",h<800)
      root.classList.toggle("oc-tight",h<590)
      root.classList.toggle("oc-tiny",h<440 || (w<700 && h<520))
      root.classList.toggle("oc-keyboard-open",keyboard)
      // Keep the document stationary; only reveal a focused field inside the card
      // if a very short viewport cannot fit the entire form.
      if (typing) {
        const card = root.querySelector<HTMLElement>(".oc-login-card")
        if (card) {
          const rect=active.getBoundingClientRect(), bounds=card.getBoundingClientRect()
          if(rect.bottom>bounds.bottom-8)card.scrollTop+=rect.bottom-bounds.bottom+12
          else if(rect.top<bounds.top+8)card.scrollTop-=bounds.top-rect.top+12
        }
      }
    }
    const queue=()=>{cancelAnimationFrame(frame);frame=requestAnimationFrame(update)}
    const observer=new MutationObserver(queue)
    observer.observe(root,{attributes:true,attributeFilter:["hidden"]})
    window.addEventListener("resize",queue)
    vv?.addEventListener("resize",queue)
    vv?.addEventListener("scroll",queue)
    root.addEventListener("focusin",queue)
    root.addEventListener("focusout",queue)
    update()
    return ()=>{observer.disconnect();cancelAnimationFrame(frame);window.removeEventListener("resize",queue);vv?.removeEventListener("resize",queue);vv?.removeEventListener("scroll",queue);root.removeEventListener("focusin",queue);root.removeEventListener("focusout",queue)}
  }, [])
}

export function SignIn2() {
  useLoginViewport()
  return <section id="login" className="login oc-signin relative w-full">
    <div className="oc-corner oc-corner-top" aria-hidden="true"/><div className="oc-corner oc-corner-bottom" aria-hidden="true"/><Skyline/>
    <div className="oc-hero"><div className="oc-brandline"><img className="oc-company-logo" src="/branding/one-click-wordmark-hd.svg" width={800} height={170} alt="ONE CLICK SOLUTION" /></div>
    <h1>Sign in to your <span className="oc-accent">Workspace</span></h1>
    <p className="oc-description">Secure access to your SaaS control center.</p><span className="oc-hero-rule" aria-hidden="true"/><WorkspaceArt/></div>
    <div className="oc-login-card">
    <p id="sessionStatus" role="status" hidden>Checking your secure session…</p>
    <form id="signin">
      <label className="oc-label" htmlFor="signinEmail"><Mail size={19} aria-hidden="true"/> Email or username</label>
      <div className="oc-field"><input id="signinEmail" name="email" type="text" placeholder="Enter your email or username" autoComplete="username" required /></div>
      <label className="oc-label" htmlFor="passwordField"><Lock size={19} aria-hidden="true"/> Password</label>
      <div className="oc-field oc-password"><input id="passwordField" type="password" name="password" placeholder="Enter your password" autoComplete="current-password" required/><button id="passwordToggle" type="button" aria-label="Show password" aria-pressed="false">Show</button></div>
      <label className="remember"><input id="rememberMe" type="checkbox" name="remember"/><span>Remember me<small>Only on a trusted personal device.</small></span></label>
      <button id="signinSubmit" className="oc-submit" type="submit" disabled><LogIn size={23} aria-hidden="true"/> Sign In</button>
      <div className="oc-auth-links"><button id="emailOtpButton" type="button">Sign in with email OTP</button><button id="forgotButton" type="button">Forgot password?</button></div><div className="oc-divider"><span>or continue with</span></div>
      <button id="googleSignin" className="oc-google" type="button" disabled><GoogleMark/><span>Continue with Google</span></button>
      <small id="googleStatus" className="oc-provider-status" role="status">Checking Google sign-in availability…</small>
    </form>
    <form id="mfa" hidden>
      <h2>Two-step verification</h2><p id="mfaHint"></p><code id="mfaSecret" aria-label="Authenticator setup key"></code>
      <label htmlFor="mfaCode">Authenticator code</label><input id="mfaCode" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} placeholder="000000" required/>
      <button id="mfaVerify" type="submit">Verify and continue</button><button type="button" className="secondary" id="mfaCancel">Cancel</button>
    </form>
    <form id="otpForm" hidden><h2 id="otpTitle">Email verification</h2><p id="otpHint"></p><label htmlFor="otpEmail">Registered email</label><input id="otpEmail" type="email" required/><button id="sendEmailCode" type="button" className="secondary">Send email code</button><label htmlFor="emailCode">Email code</label><input id="emailCode" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required/><button id="verifyEmailCode" type="submit">Verify code</button><button id="otpCancel" type="button" className="secondary">Cancel</button></form><form id="passwordSetup" hidden><h2>Set your own password</h2><p>Minimum 6 characters. Use a longer, unique password for better security.</p><div id="usernameField" hidden><label htmlFor="newUsername">Choose username</label><input id="newUsername" autoComplete="username" minLength={3} maxLength={32} pattern="[A-Za-z0-9._-]{3,32}" placeholder="e.g. your.name"/><small>3–32 characters. Leave blank if you already have a username.</small></div><label htmlFor="newPassword">New password</label><input id="newPassword" type="password" autoComplete="new-password" minLength={6} maxLength={128} required/><label htmlFor="confirmPassword">Confirm password</label><input id="confirmPassword" type="password" autoComplete="new-password" minLength={6} maxLength={128} required/><button id="savePassword" type="submit">Save password</button><button id="passwordSetupCancel" type="button" className="secondary">Cancel</button></form><div className="oc-secure"><ShieldCheck size={15} aria-hidden="true"/> <span>Authorized administrators only · MFA protected</span></div>
  </div>
  </section>
}
