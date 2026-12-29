import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hydrateBrowserStage, stageBrowserComponent, verifyBrowserComponent } from "./desktop-browser-component.mjs";
const work = mkdtempSync(join(tmpdir(), "zhiye-component-"));
try {
  const runtime = join(work, "runtime"), component = join(work, "component"), browser = join(runtime, "browsers");
  const core = join(runtime, "node_modules/playwright-core");
  mkdirSync(core, { recursive: true }); mkdirSync(join(runtime, "legal")); mkdirSync(browser);
  writeFileSync(join(core, "package.json"), JSON.stringify({ version: "1.64.1" }));
  writeFileSync(join(core, "browsers.json"), JSON.stringify({ browsers: [{ name: "chromium-headless-shell", revision: "1248" }] }));
  writeFileSync(join(browser, "fixture"), "synthetic-only\n");
  stageBrowserComponent(runtime, component);
  verifyBrowserComponent(runtime, component);
  assert.throws(() => hydrateBrowserStage(runtime, component), /refusing overwrite/);
  rmSync(browser, { recursive: true });
  writeFileSync(join(component, "fixture"), "synthetic-modified\n");
  assert.throws(() => hydrateBrowserStage(runtime, component), /integrity verification/);
  writeFileSync(join(component, "fixture"), "synthetic-only\n");
  writeFileSync(join(component, "extra"), "extra\n");
  assert.throws(() => hydrateBrowserStage(runtime, component), /integrity verification/);
  rmSync(join(component, "extra"));
  hydrateBrowserStage(runtime, component);
  assert.equal(readFileSync(join(browser, "fixture"), "utf8"), "synthetic-only\n");
  verifyBrowserComponent(runtime, browser);
  console.log("Detached browser stage: integrity, extra-file rejection, no-overwrite and verified hydration passed");
} finally { rmSync(work, { recursive: true, force: true }); }
