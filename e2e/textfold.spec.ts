import { expect, test } from "@playwright/test";

for (const cloud of [false, true]) {
  test(`${cloud ? "cloud" : "local"} reader opens the original and exposes the remaining AI controls`, async ({ page, request }) => {
    await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
    if (cloud) await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
    const listing = await request.get("/api/documents");
    const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
    const title = `原文验证${cloud}-${Date.now()}`;
    const created = await request.post("/api/documents", { headers, data: { title } });
    expect(created.ok()).toBe(true);
    const { document } = await created.json();
    const paragraph = "阅读应完整保留这里的原文。文中的限制条件和技术细节同等重要，应与原始段落一并显示。保存的文章需要在阅读时呈现它的完整内容。";
    const markdown = `# 原文标题\n\n${paragraph}\n\n**保留排版**`;
    const saved = await request.patch(`/api/documents/${document.id}`, { headers, data: { markdown, revision: document.revision } });
    expect(saved.ok()).toBe(true);

    await page.goto("/");
    await page.locator(".directory-document-row").getByRole("button", { name: title, exact: true }).click();
    const preview = page.locator(".markdown-preview");
    await expect(preview.getByRole("heading", { name: "原文标题" })).toBeVisible();
    await expect(preview).toContainText(paragraph);
    await expect(preview.locator("strong")).toHaveText("保留排版");
    await expect(page.getByRole("button", { name: "智能助手", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "翻译", exact: true })).toBeVisible();
    await expect(page.getByText(/阅读层级|阅读分层/u)).toHaveCount(0);
    await expect(page.locator(".reading-levels")).toHaveCount(0);
  });
}
