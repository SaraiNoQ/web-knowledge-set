import { expect, test } from "@playwright/test";

test("cloud backup screen pulls current data and creates a reference backup", async ({ page }) => {
  await page.route("**/health", (route) => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.route("**/api/data-safety", (route) => route.fulfill({ json: { mode: "ready", maintenance: false, recoveryError: null, backups: [], settings: null, health: null } }));
  await page.route("**/api/data-safety/pull", (route) => route.fulfill({
    contentType: "application/vnd.zhiye.cloud-reference-backup+json",
    body: JSON.stringify({ format: "zhiye-cloud-reference-backup", version: 1, resources: [] }),
  }));
  let requests = 0;
  await page.route("**/api/data-safety/backups", (route) => {
    requests += 1;
    expect(route.request().postDataJSON()).toEqual({ media: "reference" });
    return route.fulfill({ status: 201, json: { id: "backup-fixture", media: "reference" } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "备份恢复", exact: true }).click();
  await expect(page.getByRole("heading", { name: "云端备份" })).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "拉取云端资料" }).click();
  expect((await download).suggestedFilename()).toBe("zhiye-cloud-current.zhiye-cloud-ref");
  expect(requests).toBe(0);
  await page.getByRole("button", { name: "创建轻量备份" }).click();
  await expect.poll(() => requests).toBe(1);
});
