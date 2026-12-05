import React from "react"
import { createRoot } from "react-dom/client"
import { App } from "./App"
import "./control.css"

const root = document.getElementById("oc-root")
if (!root) throw new Error("Control Center mount missing")
createRoot(root).render(<React.StrictMode><App /></React.StrictMode>)
