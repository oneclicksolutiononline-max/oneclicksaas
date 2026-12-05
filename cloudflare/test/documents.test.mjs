// Company documents on D1 + R2 (migrated from the legacy Supabase module). Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import { bootstrapSuperAdmin, makeEnv, staff } from "./helpers.mjs";

const data = (r) => { if (!r.body.ok) throw new Error(`${r.status} ${JSON.stringify(r.body.error)}`); return r.body.data; };
const enc = new TextEncoder();
const pdf = (text = "synthetic") => enc.encode("%PDF-1.4\n" + text);
const png = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const client = async (owner, code) => data(await owner.post("/api/v1/clients", { company_code: code, legal_name: code + " Synthetic Pvt Ltd", contact_name: "Uma Example", contact_email: `uma@${code.toLowerCase()}.synthetic.test` }));
const upload = (b, clientId, category, filename, bytes, type = "application/pdf") =>
  b.req("PUT", `/api/v1/documents/upload?${new URLSearchParams({ client_id: clientId, category, filename })}`, bytes, { "Content-Type": type });

test("documents: upload to R2 per company, list, authorised download, archive keeps the file", async () => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const a = await client(owner, "DOC-ONE"), b = await client(owner, "DOC-TWO");

  const d1 = data(await upload(owner, a.id, "agreement", "Master agreement.pdf", pdf("one")));
  assert.equal(d1.status, "uploaded");
  assert.equal(d1.mime_type, "application/pdf");
  assert.equal(d1.object_key, undefined, "storage keys are not exposed");
  const row = await env.DB.prepare("SELECT object_key,sha256 FROM saas_documents WHERE id=?").bind(d1.id).first();
  assert.equal(row.object_key, `company-documents/${a.id}/${d1.id}`);
  assert.ok(env.FILES.objects.has(row.object_key));
  assert.equal(env.FILES.objects.get(row.object_key).httpMetadata.contentType, "application/pdf");
  const d2 = data(await upload(owner, b.id, "other", "logo.png", png(), "image/png"));

  const list = data(await owner.get("/api/v1/documents"));
  assert.deepEqual(list.items.map((x) => x.id), [d2.id, d1.id]);
  assert.deepEqual(data(await owner.get("/api/v1/documents?q=DOC-ONE")).items.map((x) => x.id), [d1.id]);
  assert.deepEqual(data(await owner.get(`/api/v1/documents?client_id=${b.id}`)).items.map((x) => x.id), [d2.id]);

  const dl = await owner.get(`/api/v1/documents/${d1.id}/download`);
  assert.equal(dl.status, 200);
  assert.equal(new TextDecoder().decode(dl.body), "%PDF-1.4\none");
  assert.match(dl.headers.get("Content-Disposition"), /^attachment; filename="Master agreement.pdf"; filename\*=UTF-8''Master%20agreement.pdf$/);
  assert.equal(dl.headers.get("X-Content-Type-Options"), "nosniff");
  assert.match(dl.headers.get("Cache-Control"), /no-store/);

  // Archive: no longer downloadable, file retained, final state.
  assert.equal(data(await owner.post(`/api/v1/documents/${d1.id}/archive`, {})).status, "archived");
  assert.equal((await owner.get(`/api/v1/documents/${d1.id}/download`)).status, 404);
  assert.ok(env.FILES.objects.has(row.object_key), "archived file is retained");
  await assert.rejects(env.DB.prepare("UPDATE saas_documents SET status='uploaded' WHERE id=?").bind(d1.id).run(), /SAAS_INVALID_DOCUMENT_STATE/);
  await assert.rejects(env.DB.prepare("DELETE FROM saas_documents WHERE id=?").bind(d1.id).run(), /SAAS_DOCUMENT_NO_DELETE/);
  await assert.rejects(env.DB.prepare("UPDATE saas_documents SET client_id=? WHERE id=?").bind(a.id, d2.id).run(), /SAAS_DOCUMENT_IMMUTABLE/);
  await assert.rejects(env.DB.prepare("UPDATE saas_documents SET object_key='company-documents/x/y' WHERE id=?").bind(d2.id).run());

  const audit = data(await owner.get("/api/v1/audit?action=document."));
  for (const act of ["document.create", "document.upload", "document.download", "document.archive"]) assert.ok(audit.items.some((x) => x.action === act), act);
});

test("documents: file validation, quota enforcement and archived clients", async () => {
  const env = makeEnv({ COMPANY_DOCUMENTS_QUOTA_MB: "1" });
  const { b: owner } = await bootstrapSuperAdmin(env);
  const a = await client(owner, "DOC-QUOTA");
  // Real type is checked from the bytes; declared type must agree.
  assert.equal((await upload(owner, a.id, "other", "fake.pdf", enc.encode("MZ executable"))).status, 415);
  assert.equal((await upload(owner, a.id, "other", "lie.pdf", png())).status, 415);
  assert.equal((await upload(owner, a.id, "other", "empty.pdf", new Uint8Array())).status, 413);
  assert.equal((await upload(owner, a.id, "secret", "x.pdf", pdf())).status, 400, "category must be one of the upload categories");
  assert.equal((await upload(owner, a.id, "other", "a/../b.pdf", pdf())).status, 201, "path separators are neutralised");
  assert.equal(data(await owner.get("/api/v1/documents")).items[0].filename, "a_.._b.pdf");
  const big = new Uint8Array(10 * 1024 * 1024 + 1); big.set(pdf());
  assert.equal((await upload(owner, a.id, "other", "big.pdf", big)).status, 413);
  assert.equal(env.FILES.objects.size, 1, "rejected files never reach storage");

  // 1 MB quota per company: 600 KB fits, a second 600 KB does not (archived files still count).
  const half = new Uint8Array(600 * 1024); half.set(pdf());
  const ok = data(await upload(owner, a.id, "other", "half.pdf", half));
  data(await owner.post(`/api/v1/documents/${ok.id}/archive`, {}));
  const over = await upload(owner, a.id, "other", "half2.pdf", half);
  assert.equal(over.status, 413);
  assert.equal(over.body.error.code, "QUOTA_EXCEEDED");
  const q = data(await owner.get(`/api/v1/documents/quota?client_id=${a.id}`));
  assert.equal(q.quota_bytes, 1024 * 1024);
  assert.ok(q.used_bytes > 600 * 1024 && q.used_bytes < 1024 * 1024);
  const b = await client(owner, "DOC-OTHER");
  assert.equal((await upload(owner, b.id, "other", "half.pdf", half)).status, 201, "quota is per company");

  // Concurrent uploads cannot jointly exceed the quota (atomic check in SQL).
  const c = await client(owner, "DOC-RACE");
  const results = await Promise.all([1, 2, 3].map((i) => upload(owner, c.id, "other", `r${i}.pdf`, half)));
  assert.equal(results.filter((r) => r.status === 201).length, 1);

  assert.equal(data(await owner.post(`/api/v1/clients/${b.id}/lifecycle`, { revision: 1, action: "archive", reason: "Synthetic archive" })).lifecycle, "archived");
  assert.equal((await upload(owner, b.id, "other", "late.pdf", pdf())).status, 409);
});

test("documents: a pending upload is retried only with the original file", async () => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const a = await client(owner, "DOC-RETRY");
  const put = env.FILES.put.bind(env.FILES);
  env.FILES.put = async () => { throw new Error("R2 down"); };
  const failed = await upload(owner, a.id, "agreement", "contract.pdf", pdf("orig"));
  assert.equal(failed.status, 503);
  assert.equal(failed.body.error.code, "UPLOAD_FAILED");
  env.FILES.put = put;
  const pending = data(await owner.get("/api/v1/documents?status=pending")).items[0];
  assert.equal(pending.filename, "contract.pdf");
  assert.equal((await owner.get(`/api/v1/documents/${pending.id}/download`)).status, 404);
  const retry = (bytes, name = "contract.pdf") => owner.req("PUT", `/api/v1/documents/${pending.id}/upload?filename=${encodeURIComponent(name)}`, bytes, { "Content-Type": "application/pdf" });
  assert.equal((await retry(pdf("orig"), "other.pdf")).status, 409);
  assert.equal((await retry(pdf("longer file"))).status, 409);
  assert.equal(data(await retry(pdf("orig"))).status, "uploaded");
  assert.equal((await retry(pdf("orig"))).status, 409, "only pending uploads can be retried");
});

test("documents: roles match the legacy module; sensitive categories are Super Admin only", async () => {
  const env = makeEnv();
  const { b: owner } = await bootstrapSuperAdmin(env);
  const a = await client(owner, "DOC-ROLE");
  const tax = data(await upload(owner, a.id, "tax", "gst-certificate.pdf", pdf("tax")));
  const agr = data(await upload(owner, a.id, "agreement", "agreement.pdf", pdf("agr")));
  await env.DB.prepare("INSERT INTO saas_documents(id,client_id,filename,mime_type,size_bytes,category,status,object_key) VALUES(?,?,?,?,?,?,?,?)")
    .bind("11111111-1111-4111-8111-111111111111", a.id, "pan.pdf", "application/pdf", 5, "pan", "pending", `company-documents/${a.id}/11111111-1111-4111-8111-111111111111`).run();

  const csm = await staff(env, owner, "csm", "csm@docs.synthetic.test");
  const viewer = await staff(env, owner, "viewer", "viewer@docs.synthetic.test");
  const billing = await staff(env, owner, "billing", "billing@docs.synthetic.test");
  assert.equal(data(await owner.get("/api/v1/documents")).items.length, 3);
  for (const s of [csm, viewer, billing]) {
    const items = data(await s.get("/api/v1/documents")).items;
    assert.deepEqual(items.map((x) => x.id), [agr.id], "sensitive categories hidden");
    assert.equal((await s.get(`/api/v1/documents/${tax.id}/download`)).status, 404);
    assert.equal((await s.get(`/api/v1/documents/${agr.id}/download`)).status, 200);
  }
  assert.deepEqual(data(await csm.get("/api/v1/documents/quota")).categories, ["agreement", "other"]);
  assert.deepEqual(data(await owner.get("/api/v1/documents/quota")).categories, ["agreement", "registration", "tax", "other"]);
  assert.equal((await upload(csm, a.id, "registration", "reg.pdf", pdf())).status, 403);
  assert.equal((await upload(csm, a.id, "agreement", "csm.pdf", pdf("csm"))).status, 201);
  assert.equal((await csm.post(`/api/v1/documents/${tax.id}/archive`, {})).status, 404);
  for (const ro of [viewer, billing]) {
    assert.equal((await upload(ro, a.id, "other", "no.pdf", pdf())).status, 403);
    assert.equal((await ro.post(`/api/v1/documents/${agr.id}/archive`, {})).status, 403);
  }
  assert.equal((await new (await import("./helpers.mjs")).Browser(env).get(`/api/v1/documents/${agr.id}/download`)).status, 401, "signed-out requests are refused");
});

test("documents: legacy migration verifies files, keeps ids, skips unsafe rows and never touches the source", async () => {
  const { buildDocumentImport, dryRun } = await import("../../scripts/import-legacy-documents.mjs");
  const co = { id: crypto.randomUUID(), code: "LEG-DOCS", name: "Legacy Docs Synthetic Ltd", contact_person: "Ved Example", admin_account_email: "ved@legdocs.synthetic.test", status: "active", created_at: "2026-01-01T00:00:00Z" };
  const files = new Map(), reads = [];
  const doc = (o, bytes) => { const d = { id: crypto.randomUUID(), company_id: co.id, filename: "file.pdf", mime_type: "application/pdf", size_bytes: bytes?.length ?? 9, category: "agreement", status: "uploaded", created_at: "2026-03-01T10:00:00Z", ...o }; if (bytes) files.set(d.id, bytes); return d; };
  const good = pdf("good"), docs = [
    doc({ filename: "O'Brien agreement.pdf" }, good),
    doc({ category: "gst", filename: "gst.png", mime_type: "image/png" }, png()),
    doc({ status: "archived" }),                                   // archived, file gone: metadata kept
    doc({ status: "pending" }, pdf()),                             // never completed: skipped
    doc({}, enc.encode("MZ not a pdf!")),                          // content does not match type: skipped
    doc({ size_bytes: 999 }, pdf("size")),                         // size mismatch: skipped
    doc({}),                                                       // uploaded but file missing: skipped
    doc({ company_id: crypto.randomUUID() }, pdf()),               // company not imported: skipped
  ];
  const src = { data: { saas_companies: [co], saas_documents: docs }, async file(d) { reads.push(d.id); return files.get(d.id) ?? null; } };
  const staged = [];
  const { sql, upload, report } = await buildDocumentImport(src, { stage: (d, b) => staged.push([d.id, b.length]), quota: 10 });
  assert.equal(report.staged.length, 2);
  assert.equal(report.archived_without_file.length, 1);
  assert.equal(report.skipped.length, 5);
  assert.deepEqual(staged.map((s) => s[0]), [docs[0].id, docs[1].id]);
  assert.equal(report.staged[0].sha256.length, 64);
  assert.ok(sql.includes("'O''Brien agreement.pdf'"));
  assert.ok(!sql.includes(docs[3].id) && !sql.includes(docs[4].id));
  assert.equal((upload.match(/wrangler r2 object put/g) ?? []).length, 2);
  assert.ok(upload.includes(`'oneclick-saas-files/company-documents/${co.id}/${docs[0].id}'`));
  assert.equal(report.over_quota.length, 1, "a tiny quota is reported, not enforced, on import");
  assert.deepEqual(await dryRun(src, sql + sql), { ok: true, documents_inserted: 3 }, "idempotent");
  assert.ok(!reads.includes(docs[7].id) && !reads.includes(docs[3].id), "skipped rows are not even downloaded");
});
