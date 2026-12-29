import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
const runtime = resolve(process.argv[2]);
process.env.PLAYWRIGHT_BROWSERS_PATH = join(runtime, "browsers");
const { chromium } = createRequire(join(runtime, "package.json"))("playwright");
const { browserLaunchOptions } = await import(pathToFileURL(join(runtime, "dist-server/server/browser.js")));
const options = browserLaunchOptions("http://127.0.0.1:9");
assert.equal(options.chromiumSandbox, true);
const browser = await chromium.launch({ ...options, args: [...options.args, "--enable-automation"] });
try {
  const page = await browser.newPage();
  await page.setContent("<title>packaged</title><p>fixture</p>");
  assert.equal(await page.title(), "packaged");
  const session = await browser.newBrowserCDPSession();
  const { arguments: args } = await session.send("Browser.getBrowserCommandLine");
  assert.ok(!args.includes("--no-sandbox"));
  assert.ok(args.includes("--force-webrtc-ip-handling-policy=disable_non_proxied_udp"));
} finally { await browser.close(); }
console.log("Staged Chromium: sandbox, page rendering, WebRTC transport policy and close passed");
