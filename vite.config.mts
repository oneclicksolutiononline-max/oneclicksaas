import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { fileURLToPath, URL } from "node:url"

const root = (p: string) => fileURLToPath(new URL(p, import.meta.url))
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": root(".") } },
  // Two entries: the existing app (index.html) and the Control Center (control.html, served at /control/).
  build: { rollupOptions: { input: { main: root("./index.html"), control: root("./control.html") } } },
})
