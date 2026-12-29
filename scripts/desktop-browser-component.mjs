import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// A component is the exact prebuilt Playwright browser tree produced by the
// existing pinned installer in CI, not an arbitrary user's browser executable.
// The expected manifest must come from the application build, never just from
// the separate payload. This allows detection of changed bytes or extra files.
export function browserManifest(runtime, browserPath) {
  const core = JSON.parse(readFileSync(join(runtime, "node_modules/playwright-core/package.json"), "utf8"));
  const revisions = JSON.parse(readFileSync(join(runtime, "node_modules/playwright-core/browsers.json"), "utf8")).browsers;
  const revision = revisions.find(item => item.name === "chromium-headless-shell")?.revision;
  if (!revision) throw new Error("Missing locked Chromium revision");
  const files = [];
  function walk(path) {
    for (const name of readdirSync(path).sort()) {
      const child = join(path, name);
      const stat = lstatSync(child);
      // Chromium headless-shell distributions must contain regular files and
      // directories. Never let payload paths or a symlink read outside it.
      if (stat.isSymbolicLink()) throw new Error(`Browser component contains symlink: ${child}`);
      if (stat.isDirectory()) walk(child);
      else if (stat.isFile()) files.push({ path: relative(browserPath, child).split(/[\\/]/u).join("/"), size: stat.size, sha256: createHash("sha256").update(readFileSync(child)).digest("hex"), executable: process.platform !== "win32" && !!(stat.mode & 0o111) });
      else throw new Error(`Unsupported browser component entry: ${child}`);
    }
  }
  if (lstatSync(browserPath).isSymbolicLink()) throw new Error("Browser component root is a symlink");
  walk(browserPath);
  if (!files.length) throw new Error("Empty browser component");
  return { format: 1, platform: process.platform, arch: process.arch, playwright: core.version, revision, files };
}

export function stageBrowserComponent(runtime, destination) {
  const browserPath = join(runtime, "browsers");
  // Playwright registry links contain build-machine absolute package paths;
  // they are installer bookkeeping, not required for launching Chromium.
  rmSync(join(browserPath, ".links"), { recursive: true, force: true });
  const manifest = browserManifest(runtime, browserPath);
  writeFileSync(join(runtime, "legal/browser-component.json"), JSON.stringify(manifest, null, 2) + "\n");
  if (!destination) return manifest;
  const target = resolve(destination);
  if (existsSync(target)) throw new Error("Browser component output already exists");
  // Keep split output outside runtime resources. Do not accidentally re-embed it.
  const relativeTarget = relative(runtime, target);
  if (relativeTarget !== ".." && !relativeTarget.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) throw new Error("Component output must be outside runtime");
  mkdirSync(dirname(target), { recursive: true });
  cpSync(browserPath, target, { recursive: true, errorOnExist: true, force: false });
  verifyBrowserComponent(runtime, target);
  return manifest;
}

export function verifyBrowserComponent(runtime, browserPath) {
  const expected = JSON.parse(readFileSync(join(runtime, "legal/browser-component.json"), "utf8"));
  const actual = browserManifest(runtime, browserPath);
  if (JSON.stringify(expected) !== JSON.stringify(actual)) throw new Error("Browser component is incompatible or failed integrity verification");
  return actual;
}

// Developer-side manual hydration of a browserless *staging directory*, never
// an installed signed app. This is foundational until first-use cache/installer
// integration and signing verification are validated independently.
export function hydrateBrowserStage(runtime, browserPath) {
  const target = join(runtime, "browsers");
  if (existsSync(target)) throw new Error("Verified stage already contains browsers; refusing overwrite");
  verifyBrowserComponent(runtime, browserPath);
  const temporary = join(runtime, `.browser-stage-${process.pid}`);
  if (existsSync(temporary)) throw new Error("Existing browser hydration stage");
  try {
    cpSync(browserPath, temporary, { recursive: true, errorOnExist: true, force: false });
    verifyBrowserComponent(runtime, temporary);
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
