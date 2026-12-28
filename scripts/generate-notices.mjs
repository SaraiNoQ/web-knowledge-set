import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputPath = resolve(root, "docs", "THIRD_PARTY_NOTICES.md");
const licensesPath = resolve(root, "THIRD_PARTY_LICENSES.txt");
const check = process.argv.includes("--check");
const pnpm = process.env.npm_execpath
  ? [process.execPath, process.env.npm_execpath]
  : ["pnpm"];

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) throw result.error || new Error(result.stderr || `${command} failed`);
  return JSON.parse(result.stdout);
}

function license(value, name) {
  if (!value || /unknown|unlicensed|see license/i.test(value)) {
    throw new Error(`Unknown license for ${name}`);
  }
  return value;
}

const cell = (value) => String(value).replace(/\s+/g, " ").replaceAll("|", "\\|");

function texts(directory) {
  return readdirSync(directory)
    .filter((name) => /^(licen[cs]e|copying|notice)([._-].*)?$/i.test(name))
    .flatMap((name) => {
      const path = resolve(directory, name);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return [];
      const text = readFileSync(path, "utf8").trim();
      return text && !text.includes("\0") ? [text] : [];
    });
}

const licenseTexts = new Map();
const missingTexts = [];
function collectText(item, text) {
  text = text.replace(/\r\n?/g, "\n");
  const hash = createHash("sha256").update(text).digest("hex");
  const entry = licenseTexts.get(hash) ?? { hash, text, packages: new Set() };
  entry.packages.add(`${item.name}@${item.version}`);
  licenseTexts.set(hash, entry);
}
function collectTexts(item, directory) {
  const found = texts(directory);
  if (found.length === 0) missingTexts.push(item);
  found.forEach((text) => collectText(item, text));
}

const jsGroups = run(pnpm[0], [...pnpm.slice(1), "licenses", "list", "--prod", "--long", "--json"]);
const javascript = Object.values(jsGroups)
  .flat()
  .flatMap((item) => item.paths.map((path) => {
    const manifest = JSON.parse(readFileSync(resolve(path, "package.json"), "utf8"));
    const dependency = {
      name: item.name,
      version: manifest.version,
      license: license(item.license, item.name),
      attribution: typeof item.author === "string" ? item.author : "—",
      source: item.homepage || `https://www.npmjs.com/package/${item.name}`,
    };
    collectTexts(dependency, path);
    return dependency;
  }))
  .filter((item, index, items) => index === items.findIndex((other) => other.name === item.name && other.version === item.version))
  .sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`, "en"));
// Inventory every optional canvas binary so macOS and Linux produce the same notices.
const canvas = Object.values(jsGroups).flat().find((item) => item.name === "@napi-rs/canvas");
if (canvas) {
  const directory = canvas.paths[0];
  const manifest = JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8"));
  for (let index = javascript.length - 1; index >= 0; index--) {
    if (javascript[index].name.startsWith("@napi-rs/canvas-")) javascript.splice(index, 1);
  }
  for (const [name, version] of Object.entries(manifest.optionalDependencies ?? {})) {
    if (!name.startsWith("@napi-rs/canvas-")) continue;
    const item = { name, version, license: license(manifest.license, name), attribution: typeof manifest.author === "string" ? manifest.author : "—", source: `https://www.npmjs.com/package/${name}` };
    collectTexts(item, directory);
    javascript.push(item);
  }
}
const platformJavascript = [{
  name: "fsevents",
  version: "2.3.2",
  license: "MIT",
  attribution: "Philipp Dunkel, Ben Noordhuis, Elan Shankar, Paul Miller",
  source: "https://github.com/fsevents/fsevents",
  licenseFile: "fsevents-LICENSE-MIT.txt",
  licenseHash: "2a8a5d6197bb97a018b8a190dd3ed853d750ca87c8e80c17aad41d6c6ff448e1",
}];
for (const item of platformJavascript) {
  if (javascript.some((dependency) => dependency.name === item.name && dependency.version === item.version)) continue;
  const text = readFileSync(resolve(root, "licenses", "overrides", item.licenseFile), "utf8").trim();
  if (createHash("sha256").update(`${text}\n`).digest("hex") !== item.licenseHash) {
    throw new Error(`License override changed: ${item.licenseFile}`);
  }
  collectText(item, text);
  javascript.push(item);
}
javascript.sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`, "en"));

const rustupCargo = join(homedir(), ".cargo", "bin", "cargo");
const cargo = run(process.env.CARGO || (existsSync(rustupCargo) ? rustupCargo : "cargo"), [
  "metadata",
  "--locked",
  "--format-version",
  "1",
  "--filter-platform",
  "aarch64-apple-darwin",
], resolve(root, "src-tauri"));
const rust = cargo.packages
  .filter((item) => item.source || item.name === "tauri-plugin-single-instance")
  .map((item) => {
    const dependency = {
      name: item.name,
      version: item.version,
      license: license(item.license, item.name),
      attribution: item.authors.join(", ") || "—",
      source: item.repository || `https://crates.io/crates/${item.name}`,
    };
    collectTexts(dependency, dirname(item.manifest_path));
    return dependency;
  })
  .sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`, "en"));

const donor = {
  // The font package declares Apache-2.0 but npm omits its license file.
  // The application imports only the MathJax TeX parser, not these fonts.
  "@mathjax/mathjax-newcm-font@4.1.3": ["@mathjax/src@4.1.3"],
  "@napi-rs/canvas-linux-x64-gnu@1.0.13": ["@napi-rs/canvas@1.0.13"],
  "@napi-rs/canvas-darwin-arm64@1.0.13": ["@napi-rs/canvas@1.0.13"],
  "alloc-stdlib@0.3.0": ["alloc-no-stdlib@3.0.0"],
  "defmt-parser@1.0.0": ["defmt@1.1.1"],
  "selectors@0.38.0": ["cssparser@0.37.0"],
  "tauri-plugin@2.7.2": ["tauri-build@2.7.4"],
};
const override = new Map([
  [["block2@0.6.2", "dispatch2@0.3.1", "objc2@0.6.5", "objc2-quartz-core@0.3.2", "objc2-app-kit@0.3.2", "objc2-core-foundation@0.3.2", "objc2-core-graphics@0.3.2", "objc2-encode@4.1.0", "objc2-exception-helper@0.1.1", "objc2-foundation@0.3.2", "objc2-io-surface@0.3.2", "objc2-osa-kit@0.3.2", "objc2-web-kit@0.3.2"], "objc2-LICENSE.md"],
  [["rehype-katex@7.0.1", "remark-math@6.0.0"], "remark-math-LICENSE-MIT.txt"],
  [["sigchld@0.2.4"], "sigchld-LICENSE-MIT.txt"],
  [["selectors@0.38.0"], "selectors-NOTICE-MPL-2.0.txt"],
  [["bezier-js@6.1.4"], "bezier-js-LICENSE-MIT.txt"],
  [["react-force-graph-2d@1.29.1"], "react-force-graph-LICENSE-MIT.txt"],
  [["unic-char-property@0.9.0", "unic-char-range@0.9.0", "unic-common@0.9.0", "unic-ucd-ident@0.9.0", "unic-ucd-version@0.9.0"], "rust-unic-NOTICE.txt"],
].flatMap(([packages, file]) => packages.map((name) => [name, file])));
const overrideHashes = {
  "objc2-LICENSE.md": "d2acb74dfbf5e6a9f80a7431925da31f4ea29e59d4b6dedec5cb39acc48e435a",
  "bezier-js-LICENSE-MIT.txt": "963ed616e71c23078e47b37f243096b4cda4c748d96e542f248ddaf064e19990",
  "react-force-graph-LICENSE-MIT.txt": "1906ba789f47eb3bb5f8525c5fb3fd0acf2a2fce3f70863798876e6a3c9b4c4c",
  "remark-math-LICENSE-MIT.txt": "b4c9077a6fe03b40387623026f4de8c05ad819f1f86e7e0ad3230976bbf3fd90",
  "rust-unic-NOTICE.txt": "ad68113eef6907387d6095debdd4b1a12a38bbc3533b65e434d501a996f6336d",
  "selectors-NOTICE-MPL-2.0.txt": "834301b9c18a65446fcc74ad560db50d58544f1e0ca0ac2f31017fa80b12df10",
  "sigchld-LICENSE-MIT.txt": "f427674c31022b54bb6aaa28135efa4f026fd08d63c318411e0380be942e51ce",
};
for (const item of missingTexts) {
  const name = `${item.name}@${item.version}`;
  if (donor[name]) {
    const entries = [...licenseTexts.values()].filter((entry) => donor[name].some((source) => entry.packages.has(source)));
    if (entries.length === 0) throw new Error(`Missing license donor for ${name}`);
    entries.forEach((entry) => entry.packages.add(name));
  }
  if (override.has(name)) {
    const file = override.get(name);
    const text = readFileSync(resolve(root, "licenses", "overrides", file), "utf8").trim();
    if (createHash("sha256").update(`${text}\n`).digest("hex") !== overrideHashes[file]) {
      throw new Error(`License override changed: ${file}`);
    }
    collectText(item, text);
  }
}
const uncovered = missingTexts.filter((item) => {
  const name = `${item.name}@${item.version}`;
  return !donor[name] && !override.has(name);
});
if (uncovered.length > 0) {
  throw new Error(`Missing license text for ${uncovered.map((item) => `${item.name}@${item.version}`).join(", ")}`);
}

const table = (items) => items
  .map((item) => `| ${cell(item.name)} | ${cell(item.version)} | ${cell(item.license)} | ${cell(item.attribution)} | ${cell(item.source)} |`)
  .join("\n");
const output = `# Third-Party Notices

This inventory is generated from the locked production dependency metadata. Bundled package and browser directories retain their upstream license files.

## Bundled runtimes

| Component | Version | License | Source |
| --- | --- | --- | --- |
| Node.js | 24.19.0 | MIT | https://nodejs.org/ |
| Chromium headless shell | Playwright 1.62.1 revision | BSD-3-Clause and component licenses | https://www.chromium.org/ |

## JavaScript production dependencies

| Package | Version | License | Attribution | Source |
| --- | --- | --- | --- | --- |
${table(javascript)}

## Rust dependencies

| Crate | Version | License | Attribution | Source |
| --- | --- | --- | --- | --- |
${table(rust)}
`;
const licenses = `Third-Party License and Notice Texts

This file is generated from the license, copying, and notice files shipped with the locked dependencies. Identical texts are stored once.

${[...licenseTexts.values()]
  .sort((a, b) => a.hash.localeCompare(b.hash, "en"))
  .map((entry) => `${"=".repeat(80)}
SHA-256: ${entry.hash}
Provided by: ${[...entry.packages].sort((a, b) => a.localeCompare(b, "en")).join(", ")}
${"-".repeat(80)}
${entry.text}`)
  .join("\n\n")}
`;

if (check) {
  const committedNotices = readFileSync(outputPath, "utf8");
  const missingNotices = [...javascript, ...rust]
    .filter((item) => !committedNotices.includes(`| ${cell(item.name)} | ${cell(item.version)} | ${cell(item.license)} |`));
  if (missingNotices.length > 0) {
    throw new Error(`Missing notices for ${missingNotices.map((item) => `${item.name}@${item.version}`).join(", ")}`);
  }
  const committedLicenses = readFileSync(licensesPath, "utf8");
  const committedBlocks = new Map([...committedLicenses.matchAll(
    /^={80}\nSHA-256: ([0-9a-f]{64})\nProvided by: (.+)\n-{80}\n([\s\S]*?)(?=\n\n={80}\nSHA-256: |(?![\s\S]))/gm,
  )].map((match) => {
    const text = match[3].trimEnd();
    if (createHash("sha256").update(text).digest("hex") !== match[1]) {
      throw new Error(`License text hash mismatch: ${match[1]}`);
    }
    return [match[1], new Set(match[2].split(", "))];
  }));
  for (const entry of licenseTexts.values()) {
    const packages = committedBlocks.get(entry.hash);
    if (!packages || [...entry.packages].some((name) => !packages.has(name))) {
      throw new Error(`Missing license block: ${entry.hash}`);
    }
  }
  const licensedPackages = new Set([...committedBlocks.values()].flatMap((packages) => [...packages]));
  const missingLicenses = [...javascript, ...rust]
    .filter((item) => !licensedPackages.has(`${item.name}@${item.version}`));
  if (missingLicenses.length > 0) {
    throw new Error(`Missing license text for ${missingLicenses.map((item) => `${item.name}@${item.version}`).join(", ")}`);
  }
} else {
  writeFileSync(outputPath, output);
  writeFileSync(licensesPath, licenses);
}
