// Test-only D1 and R2 stand-ins backed by real SQLite (node:sqlite), applying the real migrations.
// Mirrors D1 semantics that matter here: integer binding, undefined rejected, atomic batch with rollback.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));

function conv(v, i) {
  if (v === undefined) throw new Error(`D1_TYPE_ERROR: Type 'undefined' not supported for value at index ${i}`);
  if (typeof v === "boolean") return v ? 1n : 0n;
  if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  if (v instanceof Uint8Array) return v;
  return v;
}
const isRead = (sql) => /^\s*(SELECT|WITH)\b/i.test(sql);

class Stmt {
  constructor(d1, sql, args = []) { this.d1 = d1; this.sql = sql; this.args = args; }
  bind(...args) { return new Stmt(this.d1, this.sql, args.map(conv)); }
  _exec() {
    const st = this.d1.raw.prepare(this.sql);
    try {
      const results = st.all(...this.args);
      const changes = isRead(this.sql) ? 0 : Number(this.d1.raw.prepare("SELECT changes() AS c").get().c);
      return { success: true, results, meta: { changes } };
    } catch (e) {
      throw new Error("D1_ERROR: " + e.message);
    }
  }
  async all() { return this.d1.serial(() => this._exec()); }
  async run() { return this.d1.serial(() => this._exec()); }
  async first(col) {
    const r = await this.all();
    const row = r.results[0];
    return row === undefined ? null : col ? row[col] : row;
  }
}

export class D1Shim {
  constructor() {
    this.raw = new DatabaseSync(":memory:");
    this.raw.exec("PRAGMA foreign_keys=ON");
    for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith(".sql")).sort()) this.raw.exec(readFileSync(MIGRATIONS + f, "utf8"));
    this.queue = Promise.resolve();
  }
  // Serialise like a single D1 primary so interleaved awaits cannot split a batch.
  serial(fn) { const p = this.queue.then(fn); this.queue = p.catch(() => {}); return p; }
  prepare(sql) { return new Stmt(this, sql); }
  async batch(stmts) {
    return this.serial(() => {
      this.raw.exec("BEGIN");
      try {
        const out = stmts.map((s) => s._exec());
        this.raw.exec("COMMIT");
        return out;
      } catch (e) {
        this.raw.exec("ROLLBACK");
        throw e;
      }
    });
  }
  async exec(sql) { return this.serial(() => this.raw.exec(sql)); }
}

export class R2Shim {
  constructor() { this.objects = new Map(); }
  async put(key, bytes, opts = {}) { this.objects.set(key, { bytes: new Uint8Array(bytes), httpMetadata: opts.httpMetadata, customMetadata: opts.customMetadata }); return { key }; }
  async get(key) {
    const o = this.objects.get(key);
    if (!o) return null;
    return { body: new Response(o.bytes).body, httpMetadata: o.httpMetadata, customMetadata: o.customMetadata };
  }
  async delete(key) { this.objects.delete(key); }
}
