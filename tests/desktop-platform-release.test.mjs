import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import test from "node:test";

const read = path => readFileSync(path, "utf8");
const workflow = read(".github/workflows/macos-dmg.yml");
const needs = job => workflow.match(new RegExp("\n  " + job + ":\\n    needs: \\[([^\\]]+)\\]"))[1].split(", ");
const dependencies = Object.fromEntries(["macos", "windows", "linux"].map(platform => [platform, needs("publish-" + platform)]));
const eligible = (platform, failures) => dependencies[platform].every(job => !failures.includes(job));

test("a platform build or smoke failure cannot close another platform gate", () => {
  for (const [failed, jobs] of Object.entries({ macos: ["build", "macos-smoke"], windows: ["windows-build"], linux: ["linux-build"] })) {
    for (const job of jobs) for (const platform of Object.keys(dependencies)) {
      assert.equal(eligible(platform, [job]), platform !== failed);
    }
  }
  for (const platform of Object.keys(dependencies)) {
    assert.equal(eligible(platform, ["source"]), false);
    assert.equal(eligible(platform, ["manual-ci"]), false);
  }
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
    writeFileSync(gh, '#!/bin/bash\nprintf "%s\\n" "$*" >> "$TEST_LOG"\nprintf "%s\\n" "$SOURCE_SHA"\n', { mode: 0o755 });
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
      assert.equal(readFileSync(log, "utf8"), "api repos/fixture/repo/commits/main --jq .sha\n");
      rmSync(join(root, "release-assets"), { recursive: true, force: true });
      rmSync(join(artifacts, actual), { force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
