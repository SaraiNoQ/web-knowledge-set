import { build } from "esbuild";
import { builtinModules, createRequire } from "node:module";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// Keep these runtime distributions intact: Playwright resolves its browser
// revisions and scripts relative to the installed package; fflate constructs
// worker sources from function bodies at runtime (bundler renaming is unsafe).
const externalPackages = ["playwright", "fflate"];
const optionalExternals = ["canvas", "cssstyle"]; // upstream guarded try/catch fallbacks; not in the lockfile
const builtin = new Set(builtinModules.map(name => name.replace(/^node:/, "")));

function packageDirectory(require, name) {
  let path = dirname(require.resolve(name));
  while (true) {
    const manifest = join(path, "package.json");
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).name === name) return path;
    const parent = dirname(path);
    if (parent === path) throw new Error(`Missing manifest: ${name}`);
    path = parent;
  }
}

export function treeMetrics(directory, { legacySymlinks = false } = {}) {
  let bytes = 0, files = 0, symlinks = 0, symlinkBytes = 0;
  function walk(path) {
    for (const item of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, item.name);
      if (item.isSymbolicLink()) {
        if (!legacySymlinks) throw new Error(`Unexpected symlink in desktop runtime: ${child}`);
        symlinks += 1;
        symlinkBytes += lstatSync(child).size;
        continue; // Count legacy link entries separately; never traverse or double-count their targets.
      }
      if (item.isDirectory()) walk(child);
      else if (item.isFile()) { bytes += statSync(child).size; files += 1; }
      else throw new Error(`Unexpected runtime entry: ${child}`);
    }
  }
  walk(directory);
  return legacySymlinks ? { bytes, files, symlinks, symlinkBytes } : { bytes, files };
}

export async function prepareServerRuntime(root, runtime) {
  const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const target = join(runtime, "dist-server", "server");
  mkdirSync(target, { recursive: true });
  mkdirSync(join(runtime, "node_modules"), { recursive: true });
  // package.json remains in the old sidecar location for its version lookup and
  // ESM semantics. Full locked dependency and license inventories are retained separately.
  writeFileSync(join(runtime, "package.json"), JSON.stringify({ name: metadata.name, version: metadata.version, private: true, type: "module" }, null, 2) + "\n");

  const result = await build({
    absWorkingDir: root,
    entryPoints: ["server/index.ts", "server/browser.ts", "server/capture.ts", "server/extract.ts"],
    outdir: target,
    platform: "node",
    target: "node24",
    format: "esm",
    bundle: true,
    splitting: true,
    legalComments: "eof",
    external: [...externalPackages, ...optionalExternals, "vite"],
    banner: { js: 'import { createRequire as __desktopRequire } from "node:module"; const require = __desktopRequire(import.meta.url);' },
    metafile: true,
  });
  for (const output of Object.values(result.metafile.outputs)) {
    for (const item of output.imports.filter(item => item.external)) {
      if (builtin.has(item.path.replace(/^node:/, "")) || [...externalPackages, ...optionalExternals, "vite"].includes(item.path)) continue;
      throw new Error(`Unreviewed external desktop dependency: ${item.path}`);
    }
  }

  // Record actual source packages and versions from the resolved graph, not
  // just the output filenames; the full pnpm lock and upstream notices stay shipped.
  const bundled = new Map();
  for (const source of Object.keys(result.metafile.inputs)) {
    const path = resolve(root, source);
    const parts = path.split(/[\\/]/u);
    const i = parts.lastIndexOf("node_modules");
    if (i === -1) continue;
    const count = parts[i + 1].startsWith("@") ? 2 : 1;
    let folder = dirname(path);
    for (let depth = parts.length - i - count - 2; depth > 0; depth--) folder = dirname(folder);
    const pkg = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    bundled.set(`${pkg.name}@${pkg.version}`, { name: pkg.name, version: pkg.version, license: pkg.license ?? null });
  }
  const external = new Map();
  function copyPackage(name, require) {
    const source = realpathSync(packageDirectory(require, name));
    const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
    const existing = external.get(name);
    if (existing) {
      if (existing.version !== pkg.version) throw new Error(`Conflicting desktop runtime dependency ${name}`);
      return;
    }
    external.set(name, { name, version: pkg.version, license: pkg.license ?? null });
    const destination = join(runtime, "node_modules", name);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(source, destination, { recursive: true, dereference: true });
    for (const dep of Object.keys(pkg.dependencies ?? {})) copyPackage(dep, createRequire(join(source, "package.json")));
    if (Object.keys(pkg.optionalDependencies ?? {}).length) throw new Error(`Review new optional runtime dependencies of ${name}`);
  }
  const require = createRequire(join(root, "package.json"));
  for (const name of externalPackages) copyPackage(name, require);
  const inventory = { bundled: [...bundled.values()].sort((a, b) => a.name.localeCompare(b.name)), external: [...external.values()].sort((a, b) => a.name.localeCompare(b.name)), optionalAbsent: optionalExternals, buildOnly: ["vite"], server: treeMetrics(target), externalPackages: treeMetrics(join(runtime, "node_modules")) };
  mkdirSync(join(runtime, "legal"), { recursive: true });
  writeFileSync(join(runtime, "legal", "desktop-runtime-inventory.json"), JSON.stringify(inventory, null, 2) + "\n");
  return inventory;
}
