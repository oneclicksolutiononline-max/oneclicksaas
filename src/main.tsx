import React from "react"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import { SignIn2 } from "@/components/ui/clean-minimal-sign-in"
import "./index.css"
import "../style.css"

if (location.hostname === "pay.oneclicksolution.online") {
  // Fail closed if the static SPA is ever served on the public payment domain.
  const match = location.pathname.match(/^\/p\/([0-9a-f-]{36})$/i)
  if (location.pathname !== "/api/pay") location.replace(match ? "/api/pay?token=" + encodeURIComponent(match[1]) : "/api/pay")
  else document.body.replaceChildren(document.createTextNode("Payment page unavailable. Contact billing."))
} else {
const root = document.getElementById("login-root")
if (!root) throw new Error("Login mount missing")
flushSync(() => createRoot(root).render(<SignIn2 />))
// Mount all existing IDs before attaching the existing verified auth handlers.
import("../app.js").catch(() => {
  const status = document.getElementById("sessionStatus")
  if (status) { status.hidden = false; status.textContent = "Unable to initialize sign-in. Reload or contact support." }
  const form = document.getElementById("signin")
  if (form) form.hidden = true
})

}
