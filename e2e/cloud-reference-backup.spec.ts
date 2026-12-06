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

test("desktop backup screen stages the cloud pull after native login", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {
      invoke: async () => null,
      transformCallback: () => 1,
    } });
  });
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.route("**/api/data-safety", (route) => route.fulfill({ json: { mode: "ready", maintenance: false, recoveryError: null, backups: [], settings: null, health: null } }));
  await page.route("**/api/data-safety/cloud-pull", (route) => {
    expect(route.request().postDataJSON()).toEqual({ requestId: expect.stringMatching(/^[a-f0-9-]{36}$/u) });
    return route.fulfill({ status: 201, json: { id: "desktop-fixture" } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "备份恢复", exact: true }).click();
  await page.getByRole("button", { name: "拉取云端资料", exact: true }).click();
  await expect(page.getByText("云端资料已存为本机备份。需要启用时，请选择“恢复备份”。")).toBeVisible();
});
