import { expect, test } from "@playwright/test";

for (const workerMode of ["enabled", "blocked", "silent"] as const) test(`split Markdown shares source-safe outline with ${workerMode} worker`, async ({ page, request }) => {
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  let workerRequests = 0;
  await page.route("**/*markdown-outline.worker*", async route => {
    workerRequests++;
    if (workerMode === "blocked") await route.abort();
    else if (workerMode === "silent") await route.fulfill({ contentType: "text/javascript", body: `self.addEventListener("message", () => {});` });
    else await route.continue();
  });
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `Markdown 分析 ${workerMode} ${Date.now()}`;
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  expect((await request.patch(`/api/documents/${document.id}`, { headers, data: { revision: document.revision, markdown: "# 开篇\r\n\r\n## 二级标题\r\n\r\n普通正文" } })).ok()).toBe(true);
  await page.goto("/");
  await page.getByRole("button", { name: title, exact: true }).click();
  const editor = page.getByLabel("Markdown 编辑器");
  await expect(editor).toBeVisible();
  const preview = page.locator(".markdown-preview");
  await expect(preview.getByRole("heading", { name: "二级标题", exact: true })).toHaveAttribute("data-heading-offset", "6", { timeout: workerMode === "silent" ? 12_000 : 5_000 });
  await expect.poll(() => workerRequests).toBeGreaterThan(0);
  if (workerMode === "silent") return; // Timeout fallback already verified; rapid revisions are covered in the other cases.
  await editor.fill("# 中间版本\n\n旧正文");
  await editor.fill("# 最新版本\n\n新正文");
  await expect(preview.getByRole("heading", { name: "最新版本", exact: true })).toBeVisible();
  await expect(preview.getByRole("heading", { name: "中间版本", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "预览", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(preview.getByRole("heading", { name: "最新版本", exact: true })).toBeVisible();
});
