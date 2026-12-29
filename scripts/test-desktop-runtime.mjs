import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { prepareServerRuntime } from "./desktop-runtime.mjs";

// Stage outside the checkout to ensure resolution cannot fall back to its node_modules.
const root = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "zhiye-runtime-"));
let child;
try {
  const runtime = join(work, "runtime");
  const inventory = await prepareServerRuntime(root, runtime);
  assert.deepEqual(inventory.external.map(item => item.name).sort(), ["fflate", "playwright", "playwright-core"]);
  cpSync(join(root, "dist"), join(runtime, "dist"), { recursive: true });
  child = spawn(process.execPath, [join(runtime, "dist-server/server/index.js")], { cwd: runtime, env: { ...process.env, NODE_ENV: "production", KB_DEV: "0", KB_DESKTOP: "1", KB_TRUST_LOCALHOST: "0", KB_DATA_DIR: join(work, "DATA"), KB_STATIC_DIR: join(runtime, "dist"), PLAYWRIGHT_BROWSERS_PATH: join(runtime, "browsers"), KB_PORT: "0", KB_BOOTSTRAP_TOKEN: "" }, stdio: ["pipe", "pipe", "inherit"] });
  let timer;
  const ready = await new Promise((done, reject) => {
    const reader = createInterface({ input: child.stdout });
    timer = setTimeout(() => reject(new Error("Sidecar readiness timed out")), 15000);
    child.once("exit", code => reject(new Error(`Sidecar prematurely exited: ${code}`)));
    child.once("error", reject);
    reader.on("line", line => { if (line.startsWith("ZHIYE_READY ")) { clearTimeout(timer); done(new URL(line.slice(12))); } });
  }).finally(() => clearTimeout(timer));
  const base = ready.origin;
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ok: true });
  assert.equal((await fetch(`${base}/api/documents`)).status, 401);
  const launch = await fetch(ready, { redirect: "manual" });
  assert.equal(launch.status, 302);
  assert.equal((await fetch(ready, { redirect: "manual" })).status, 401);
  const cookie = launch.headers.get("set-cookie").split(";", 1)[0];
  const startupDeadline = Date.now() + 15000;
  for (;;) {
    const status = await (await fetch(`${base}/api/startup-status`, { headers: { Cookie: cookie } })).json();
    assert.equal(status.mode, "ready");
    if (!status.maintenance) break;
    assert.ok(Date.now() < startupDeadline, "Startup maintenance did not complete");
    await new Promise(done => setTimeout(done, 100));
  }
  const queue = await fetch(`${base}/api/capture-queue`, { headers: { Cookie: cookie } });
  const epoch = queue.headers.get("x-zhiye-data-epoch");
  assert.ok(epoch);
  const headers = { Cookie: cookie, Origin: base, "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch };
  const preview = await (await fetch(`${base}/api/imports/preview`, { method: "POST", headers, body: JSON.stringify({ kind: "markdown", files: [{ path: "离线.md", content: "# 离线测试\n\n测试正文" }] }) })).json();
  assert.equal(preview.counts?.valid, 1, JSON.stringify(preview));
  const applied = await (await fetch(`${base}/api/imports/${preview.id}/apply`, { method: "POST", headers, body: JSON.stringify({ strategy: "skip" }) })).json();
  assert.equal(applied.counts.created, 1);
  const document = await (await fetch(`${base}/api/documents/${applied.items[0].documentId}`, { headers: { Cookie: cookie } })).json();
  assert.match(document.markdown, /测试正文/u);
  const zip = await fetch(`${base}/api/exports/portable`, { method: "POST", headers, body: JSON.stringify({ scope: "selected", documentIds: [document.id] }) });
  assert.equal(zip.status, 200);
  const archive = Buffer.from(await zip.arrayBuffer());
  assert.ok(archive.length > 100);
  const bundle = await fetch(`${base}/api/imports/bundle/preview`, { method: "POST", headers: { ...headers, "Content-Type": "application/zip" }, body: archive });
  assert.equal(bundle.status, 201);
  // Exercise the actual bundled extraction implementation with a local fixture.
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(runtime, "browsers");
  const { captureUrl } = await import(pathToFileURL(join(runtime, "dist-server/server/capture.js")));
  const { extractHtml } = await import(pathToFileURL(join(runtime, "dist-server/server/extract.js")));
  const direct = await extractHtml(readFileSync(join(root, "tests/fixtures/article.html"), "utf8"), "https://example.com/original"); assert.match(direct.markdown, /A reliable local knowledge base/);
  // Static capture must work without browser files; this exercises bundled
  // Defuddle, Linkedom and Markdown conversion through the real safe-fetch path.
  const fixture = createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(readFileSync(join(root, "tests/fixtures/article.html"), "utf8")); });
  await new Promise(done => fixture.listen(0, "127.0.0.1", done));
  try {
    const url = `http://127.0.0.1:${fixture.address().port}/article`;
    const captured = await captureUrl(url, { resolveTarget: async input => ({ url: new URL(input), address: "127.0.0.1", family: 4 }) });
    assert.equal(captured.mode, "http");
    assert.match(captured.markdown, /A reliable local knowledge base/);
  } finally { fixture.close(); }
  // Browser component intentionally absent: the reader/ZIP path is functional offline.
  assert.equal((await fetch(`${base}/`, { headers: { Cookie: cookie } })).status, 200);
  const exit = new Promise(done => child.once("exit", done));
  child.stdin.write("ZHIYE_SHUTDOWN\n");
  const timeout = setTimeout(() => child.kill(), 10000);
  assert.equal(await exit, 0);
  clearTimeout(timeout);
  console.log("Isolated packaged sidecar: startup, auth, Markdown import/read, portable ZIP export/import preview, static article capture, static app and graceful shutdown passed", inventory.server, inventory.externalPackages);
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise(done => child.once("exit", done));
    child.kill();
    await exited;
  }
  rmSync(work, { recursive: true, force: true });
}
