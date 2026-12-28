import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import test from "node:test";

const read = path => readFileSync(path, "utf8");
const workflow = read(".github/workflows/macos-dmg.yml");
test("platform packaging is independent and publication uses one verified all-platform gate", () => {
  for (const job of ["build", "windows-build", "linux-build"]) {
    assert.match(workflow, new RegExp("\\n  " + job + ":\\n    needs: source"));
  }
  assert.match(workflow, /publish:\n    needs: \[source, manual-ci, build, windows-build, linux-build\]/);
  assert.doesNotMatch(workflow, /\n  macos-smoke:/);
  assert.match(workflow, /Exercise release application and packaged browser security/);
  assert.match(workflow, /uses: \.\/\.github\/actions\/macos-debug-validation/);
  assert.match(read(".github/workflows/macos-desktop-smoke.yml"), /uses: \.\/\.github\/actions\/macos-debug-validation/);
  const debug = read(".github/actions/macos-debug-validation/action.yml");
  for (const step of ["cargo audit", "pnpm notices:check", "cargo clippy", "cargo test", "macos-browser-security-smoke.mjs", "macos-desktop-smoke.sh", "source.cdx.json", "macos-app.cdx.json"]) assert.ok(debug.includes(step), step);
  assert.doesNotMatch(workflow, /publish-(?:macos|windows|linux):/);
  assert.match(workflow, /desktop-build-v/);
  assert.match(workflow, /GITHUB_REF_NAME\.replace\(\/\^desktop-build-\/, ''\)/);
  assert.match(read(".github/workflows/desktop-packages.yml"), /github.event_name == 'workflow_dispatch' \|\| github.event_name == 'push'/);
  assert.doesNotMatch(workflow, /\n  pull_request:/);
  assert.match(read(".github/workflows/desktop-packages.yml"), /fail-fast: false/);
});
test("Cloudflare listens to independent Web-only CI and requires exact successful Web gate", () => {
  const deploy = read(".github/workflows/cloudflare-deploy.yml");
  const web = read(".github/workflows/web-ci.yml");
  assert.match(deploy, /workflows: \[Web delivery CI\]/);
  assert.match(deploy, /branch=main&head_sha=\$SOURCE_SHA/);
  assert.match(deploy, /\.name == "web-required" and \.conclusion == "success"/);
  assert.doesNotMatch(web, /runs-on:\s*macos|uses:.*desktop-smoke|uses:.*desktop-packages/);
  assert.match(web, /needs: \[policy, linux\]/);
});

test("publisher rejects a missing or corrupted installer before a network write", () => {
  const root = mkdtempSync(join(tmpdir(), "desktop-publish-test-"));
  try {
    const artifacts = join(root, "artifacts");
    mkdirSync(artifacts);
    const gh = join(root, "gh");
    const log = join(root, "calls");
    writeFileSync(gh, '#!/bin/bash\nprintf "%s\\n" "$*" >> "$TEST_LOG"\nif [[ "$*" == *"/git/ref/tags/"* ]]; then echo "(HTTP 404)" >&2; exit 1; fi\nprintf "%s\\n" "$SOURCE_SHA"\n', { mode: 0o755 });
    const filename = "Zhiye_1.1.0_amd64.deb";
    const script = resolve("scripts/publish-desktop-platform.sh");
    const env = { ...process.env, PATH: root + ":" + process.env.PATH, TEST_LOG: log,
      PLATFORM: "linux", VERSION: "1.1.0", SOURCE_SHA: "a".repeat(40), ARTIFACT_DIR: artifacts,
      GITHUB_REPOSITORY: "fixture/repo", GITHUB_EVENT_NAME: "workflow_dispatch" };
    const sum = (filename, content) => createHash("sha256").update(content).digest("hex") + "  " + filename + "\n";
    for (const [actual, manifest] of [["other.deb", sum("other.deb", "valid")], [filename, sum(filename, "different")]]) {
      writeFileSync(log, "");
      writeFileSync(join(artifacts, actual), "valid");
      writeFileSync(join(artifacts, "SHA256SUMS"), manifest);
      const result = spawnSync("bash", [script], { cwd: root, env, encoding: "utf8" });
      assert.notEqual(result.status, 0);
      assert.doesNotMatch(readFileSync(log, "utf8"), /--method|release (create|upload|edit)/);
      rmSync(join(root, "release-assets"), { recursive: true, force: true });
      rmSync(join(artifacts, actual), { force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("version anchor permits later platform on A after main advances to B, rejects release from B", () => {
  const root = mkdtempSync(join(tmpdir(), "release-anchor-test-"));
  try {
    const script = resolve("scripts/desktop-release-anchor.sh");
    const gh = join(root, "gh");
    const a = "a".repeat(40), b = "b".repeat(40);
    writeFileSync(gh, `#!/bin/bash
case "$2" in
  */commits/main) printf '%s' "$MAIN_SHA";;
  */git/ref/tags/desktop-source-v1.1.0|*/commits/desktop-source-v1.1.0)
    if [[ -f "$TEST_STATE" ]]; then cat "$TEST_STATE"; else echo "(HTTP 404)" >&2; exit 1; fi;;
  */git/ref/tags/*) echo "(HTTP 404)" >&2; exit 1;;
  */compare/*) echo ahead;;
  --method)
    if [[ -n "$RACE_SHA" ]]; then printf '%s' "$RACE_SHA" > "$TEST_STATE"; exit 1; fi
    printf '%s' "$SOURCE_SHA" > "$TEST_STATE";;
  *) exit 1;;
esac
`, { mode: 0o755 });
    const run = (source, main, operation, race = "") => spawnSync("bash", ["-euc", 'source "$1"; ' + operation, "bash", script], {
      env: { ...process.env, PATH: root + ":" + process.env.PATH, SOURCE_SHA: source, MAIN_SHA: main,
        GITHUB_REPOSITORY: "fixture/repo", VERSION: "1.1.0", TEST_STATE: join(root, "anchor"), RACE_SHA: race },
    }).status;
    assert.equal(run(a, a, 'verify_authorized_source; ensure_tag "$(anchor_tag)"'), 0);
    assert.equal(run(a, b, 'verify_authorized_source; ensure_tag "$(anchor_tag)"'), 0);
    assert.notEqual(run(b, b, 'verify_authorized_source'), 0);
    rmSync(join(root, 'anchor'));
    assert.equal(run(a, a, 'ensure_tag "$(anchor_tag)"', a), 0);
    rmSync(join(root, 'anchor'));
    assert.notEqual(run(a, a, 'ensure_tag "$(anchor_tag)"', b), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("unified publisher refuses incomplete/corrupt platform data before any tag or release write", () => {
  const root = mkdtempSync(join(tmpdir(), "desktop-unified-test-"));
  try {
    const sha = "a".repeat(40), version = "1.2.0";
    const artifacts = join(root, "artifacts");
    const log = join(root, "calls");
    writeFileSync(join(root, "gh"), '#!/bin/bash\nprintf "%s\\n" "$*" >> "$TEST_LOG"\ncase "$*" in *"/git/ref/tags/"*) echo "(HTTP 404)" >&2; exit 1;; *"/compare/"*) echo identical;; *) echo "$SOURCE_SHA";; esac\n', { mode: 0o755 });
    const fixture = { macos: ["Zhiye_1.2.0_aarch64.dmg", "Zhiye_1.2.0_aarch64.pkg", "RELEASE_NOTES.md"], windows: ["Zhiye_1.2.0_x64-setup.exe"], linux: ["Zhiye_1.2.0_amd64.deb"] };
    for (const [platform, files] of Object.entries(fixture)) {
      const folder = join(artifacts, platform);
      mkdirSync(folder, {recursive: true});
      writeFileSync(join(folder,"SHA256SUMS"), files.map(file => {
        writeFileSync(join(folder,file), file);
        return createHash("sha256").update(file).digest("hex") + "  " + file + "\n";
      }).join(""));
    }
    const env = { ...process.env, PATH: root + ":" + process.env.PATH, TEST_LOG: log,
      VERSION: version, SOURCE_SHA: sha, GITHUB_SHA: sha, VALIDATED_SOURCE_SHA: sha, ARTIFACT_DIR: artifacts, GITHUB_REF: "refs/heads/release/desktop-v1.2.0",
      GITHUB_REPOSITORY: "fixture/repo", GITHUB_EVENT_NAME: "workflow_dispatch" };
    const exe = join(artifacts,"windows",fixture.windows[0]);
    for (const corrupted of [false,true]) {
      if (corrupted) writeFileSync(exe, "different"); else rmSync(exe);
      writeFileSync(log,"");
      const result = spawnSync("bash",[resolve("scripts/publish-desktop-release.sh")], {cwd: root, env, encoding:"utf8"});
      assert.notEqual(result.status,0);
      assert.doesNotMatch(readFileSync(log,"utf8"), /--method|release (create|upload|edit)/);
      rmSync(join(root,"release-assets"),{recursive:true,force:true});
    }
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test("first desktop dispatch/tag checks the actual selected branch and current-main ancestry", () => {
  const root = mkdtempSync(join(tmpdir(), "desktop-first-source-"));
  try {
    const sha = "a".repeat(40), main = "b".repeat(40);
    const script = resolve("scripts/desktop-release-anchor.sh");
    const log = join(root, "calls");
    writeFileSync(join(root, "gh"), `#!/bin/bash
printf '%s\\n' "$*" >> "$TEST_LOG"
case "$2" in
 */git/ref/tags/desktop-build-v1.2.0|*/commits/desktop-build-v1.2.0|*/commits/release/desktop-v1.2.0) echo "$SOURCE_SHA";;
 */git/ref/tags/*) echo '(HTTP 404)' >&2; exit 1;;
 */commits/main) echo "$MAIN_SHA";;
 */compare/*) echo ahead;;
 *) exit 1;;
esac
`, {mode: 0o755});
    for (const [event, ref] of [["workflow_dispatch","refs/heads/release/desktop-v1.2.0"],["push","refs/tags/desktop-build-v1.2.0"]]) {
      writeFileSync(log, "");
      const env = {...process.env, PATH: root + ":" + process.env.PATH, SOURCE_SHA: sha, MAIN_SHA: main,
        TEST_LOG: log, GITHUB_REPOSITORY: "fixture/repo", VERSION: "1.2.0", GITHUB_EVENT_NAME: event, GITHUB_REF: ref};
      const result = spawnSync("bash",["-euc",'source "$1"; verify_desktop_dispatch_source',"bash",script],{env,encoding:"utf8"});
      assert.equal(result.status,0,result.stderr);
      assert.match(read(log), /commits\/release\/desktop-v1\.2\.0/);
      assert.doesNotMatch(read(log), /commits\/v1\.2\.0-linux/);
      assert.match(read(log), new RegExp("compare/" + main + "\\.\\.\\." + sha));
    }
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test("publishing stays pinned to the validated run even when main and the desktop branch advance", () => {
  const root = mkdtempSync(join(tmpdir(), "desktop-publish-source-"));
  try {
    const sha = "a".repeat(40), moved = "b".repeat(40);
    const script = resolve("scripts/desktop-release-anchor.sh");
    const log = join(root, "calls");
    writeFileSync(join(root, "gh"), `#!/bin/bash
printf '%s\n' "$*" >> "$TEST_LOG"
case "$2" in
 */git/ref/tags/desktop-source-v1.2.0|*/commits/desktop-source-v1.2.0)
    if [[ -n "$ANCHOR_SHA" ]]; then echo "$ANCHOR_SHA"; else echo '(HTTP 404)' >&2; exit 1; fi;;
 */git/ref/tags/*) echo '(HTTP 404)' >&2; exit 1;;
 */commits/main|*/commits/release/desktop-v1.2.0) echo "$MOVED_SHA";;
 */compare/*) echo diverged;;
 *) exit 1;;
esac
`, {mode: 0o755});
    const env = {...process.env, PATH: root + ":" + process.env.PATH, SOURCE_SHA: sha, GITHUB_SHA: sha, VALIDATED_SOURCE_SHA: sha, MOVED_SHA: moved,
      GITHUB_REPOSITORY: "fixture/repo", VERSION: "1.2.0", TEST_LOG: log, ANCHOR_SHA: "", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/release/desktop-v1.2.0"};
    const run = (operation, overrides = {}) => spawnSync("bash", ["-euc", 'source "$1"; ' + operation, "bash", script], {env: {...env, ...overrides}, encoding:"utf8"});
    assert.notEqual(run("verify_desktop_dispatch_source").status, 0);
    writeFileSync(log, "");
    assert.equal(run("verify_desktop_publish_source").status, 0);
    assert.doesNotMatch(read(log), /commits\/main|commits\/release|compare\//);
    assert.notEqual(run("verify_desktop_publish_source", {VALIDATED_SOURCE_SHA: moved}).status, 0);
    assert.notEqual(run("verify_desktop_publish_source", {GITHUB_SHA: moved}).status, 0);
    assert.notEqual(run("verify_desktop_publish_source", {ANCHOR_SHA: moved}).status, 0);
    assert.equal(run("verify_desktop_publish_source", {ANCHOR_SHA: sha}).status, 0);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
