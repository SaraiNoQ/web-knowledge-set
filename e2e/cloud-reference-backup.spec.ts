import { expect, test } from "@playwright/test";

test("web backup screen creates a reference backup without a pull action", async ({ page }) => {
  await page.route("**/health", (route) => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.route("**/api/data-safety", (route) => route.fulfill({ json: { mode: "ready", maintenance: false, recoveryError: null, backups: [], settings: null, health: null } }));
  let requests = 0;
  await page.route("**/api/data-safety/backups", (route) => {
    requests += 1;
    expect(route.request().postDataJSON()).toEqual({ media: "reference" });
    return route.fulfill({ status: 201, json: { id: "backup-fixture", media: "reference" } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "备份恢复", exact: true }).click();
  await expect(page.getByRole("heading", { name: "云端备份" })).toBeVisible();
  await expect(page.getByRole("button", { name: "拉取云端资料" })).toHaveCount(0);
  await page.getByRole("button", { name: "创建轻量备份" }).click();
  await expect.poll(() => requests).toBe(1);
});

test("cloud overview reports backup facts and wraps at narrow widths", async ({ page }) => {
  const base = { media: "reference", directoryName: "sample", reason: "manual", createdAt: "2026-01-09T08:00:00Z", totalBytes: 1024 };
  const backups = [{ ...base, id: "one", status: "verified" }, { ...base, id: "two", status: "failed" }];
  await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.route("**/api/data-safety", route => route.fulfill({ json: {
    mode: "ready", maintenance: false, backups, settings: null,
    health: { database: { integrityCheck: ["ok"], foreignKeyViolations: [] }, missingSnapshots: [], orphanSnapshots: [],
      unsafeSnapshotEntries: [], missingAssets: [], orphanAssets: [], unsafeAssetEntries: [], storageBytes: 2048, recentBackup: backups[0] },
  } }));
  await page.goto("/");
  await page.getByRole("button", { name: "备份恢复", exact: true }).click();
  const overview = page.getByRole("region", { name: "备份概况" });
  await expect(overview.locator("article")).toHaveText(["备份总数2 份", "检查通过1 份", "备份总大小2.0 KB", /最近备份.*2026/u]);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await overview.locator("article, span, strong").evaluateAll(nodes => nodes.every(el => el.scrollWidth <= el.clientWidth + 1))).toBe(true);
  }
});
