import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
