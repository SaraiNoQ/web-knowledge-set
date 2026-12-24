import { expect, test } from "@playwright/test";

for (const theme of ["default", "paper-ink"] as const) test(`settings headers and rows match in ${theme}`, async ({ page }, info) => {
  await page.addInitScript(theme => localStorage.setItem("zhiye.interfaceTheme", theme), theme);
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const back = page.getByRole("button", { name: "返回列表", exact: true });
  const title = page.getByRole("heading", { name: "设置", exact: true });
  expect((await back.boundingBox())!.x).toBeLessThan((await title.boundingBox())!.x);
  expect(Math.abs((await back.boundingBox())!.y + (await back.boundingBox())!.height / 2 - (await title.boundingBox())!.y - (await title.boundingBox())!.height / 2)).toBeLessThan(3);
  const measured = async (label: string) => {
    const heading = page.getByRole("heading", { name: label, exact: true });
    await expect(heading).toHaveClass(/reading-settings-title/);
    return heading.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.fontFamily, style.fontSize, style.fontWeight, style.lineHeight];
    });
  };
  const reference = await measured("阅读外观");
  const categories = ["阅读工具", "右侧边栏", "智能设置", "编辑与上传", ...(theme === "paper-ink" ? ["书封设计"] : [])];
  for (const category of categories) {
    await page.getByRole("button", { name: category, exact: true }).click();
    expect(await measured(category)).toEqual(reference);
    await page.screenshot({ path: info.outputPath(`${theme}-${category}.png`) });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  for (const category of categories) {
    await page.getByRole("button", { name: category, exact: true }).click();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});

test("Paper Ink editor omits redundant actions and preserves outline through edits", async ({ page, request }) => {
  await page.addInitScript(() => localStorage.setItem("zhiye.interfaceTheme", "paper-ink"));
  await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `纸墨编辑验收 ${Date.now()}`;
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  const markdown = "# Root\n\n## Parent\n\n### Child\n\ntext\n\n## Next";
  expect((await request.patch(`/api/documents/${document.id}`, { headers, data: { revision: document.revision, markdown } })).ok()).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.locator(".library-directory").getByRole("button", { name: title, exact: true }).click();
  await page.locator(".ink-article-actions").getByRole("button", { name: "编辑", exact: true }).click();
  const top = page.locator(".document-head");
  await expect(top.getByRole("button", { name: "智能助手", exact: true })).toHaveCount(0);
  await expect(top.getByRole("button", { name: "翻译", exact: true })).toHaveCount(0);
  await expect(top.getByText("本地文章", { exact: true })).toHaveCount(0);
  const outline = page.getByRole("navigation", { name: "Markdown 大纲" });
  await outline.getByRole("button", { name: "折叠 Parent" }).click();
  const editor = page.getByLabel("Markdown 编辑器");
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  const parent = outline.getByRole("button", { name: "Parent", exact: true });
  await parent.click();
  await expect(parent).toHaveAttribute("aria-current", "location");
  const handle = await parent.elementHandle();
  const edited = "A new paragraph\n\n" + markdown.replace("text", "different text");
  await editor.fill(edited);
  await expect(outline.getByRole("button", { name: "展开 Parent" })).toBeVisible();
  await expect(outline.getByRole("button", { name: "Child", exact: true })).toHaveCount(0);
  await expect(parent).toBeEnabled();
  await expect(parent).toHaveAttribute("aria-current", "location");
  expect(await handle!.evaluate(el => el.isConnected)).toBe(true);
  await parent.click();
  await expect(editor).toBeFocused();
  // Change the grammar, not just heading lines: fenced text is no heading and
  // Setext headings must appear after the latest worker result.
  await editor.fill("# Root\n\n```md\n## Parent\n```\n\n");
  await editor.fill("# Root\n\n```md\n## Parent\n```\n\nSetext\n------\n");
  await expect(outline.getByRole("button", { name: "Setext", exact: true })).toBeEnabled();
  await expect(parent).toHaveCount(0);
});

test("history pager and diff counters navigate without redundant headers", async ({ page, request }, info) => {
  await page.addInitScript(() => {
    localStorage.setItem("zhiye.interfaceTheme", "paper-ink");
    localStorage.setItem("zhiye:reader-sidebar:v1", JSON.stringify({ recordHistory: true }));
  });
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 900 });
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `历史分页验收 ${Date.now()}`;
  let { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  const prefix = Array.from({ length: 160 }, (_, i) => `Stable line ${i + 1}\n`).join("");
  for (let i = 1; i <= 14; i++) {
    document = await (await request.patch(`/api/documents/${document.id}`, { headers, data: { revision: document.revision, markdown: prefix + `Changed line ${i}\n` + prefix } })).json();
  }
  // A metadata-only change creates a revision with zero body additions/deletions.
  document = await (await request.patch(`/api/documents/${document.id}`, { headers, data: { revision: document.revision, tags: ["unchanged-body"] } })).json();
  await page.goto("/");
  await page.locator(".library-directory").getByRole("button", { name: title, exact: true }).click();
  await page.locator(".reader-sidebar").getByRole("button", { name: "历史", exact: true }).click();
  const history = page.getByRole("region", { name: "文章编辑历史" });
  await expect(history.getByRole("heading", { name: "历史版本" })).toHaveCount(0);
  const pager = history.getByRole("navigation", { name: "历史分页" });
  await expect(pager.getByText("第 1 页")).toBeVisible();
  await expect(pager.getByRole("button", { name: "较新" })).toBeDisabled();
  // A failed older-page request keeps the user able to return to page one.
  await page.route(`**/api/documents/${document.id}/revisions?*`, route =>
    new URL(route.request().url()).searchParams.has("before") ? route.fulfill({ status: 500, json: {} }) : route.continue());
  await pager.getByRole("button", { name: "较旧" }).click();
  await expect(history.getByRole("alert")).toBeVisible();
  await pager.getByRole("button", { name: "较新" }).click();
  await expect(history.locator(".history-version-row")).toHaveCount(12);
  await page.unroute(`**/api/documents/${document.id}/revisions?*`);
  await pager.getByRole("button", { name: "较旧" }).click();
  await expect(pager.getByText("第 2 页")).toBeVisible();
  await expect(pager.getByRole("button", { name: "较新" })).toBeEnabled();
  await expect(pager.getByRole("button", { name: "较旧" })).toBeDisabled();
  await pager.getByRole("button", { name: "较新" }).click();
  await expect(pager.getByText("第 1 页")).toBeVisible();
  await expect(history.locator(".history-version-row")).toHaveCount(12);
  await history.screenshot({ path: info.outputPath("history-sidebar.png") });
  await history.locator(".history-version-row").first().click();
  const dialog = page.getByRole("dialog", { name: "版本历史" });
  await expect(dialog.locator(".history-comparison-header")).toHaveCount(0);
  await expect(dialog.getByRole("heading", { name: "版本历史" })).toHaveCount(0);
  const source = dialog.getByRole("region", { name: "历史 Markdown 源文" });
  await expect(dialog.getByRole("button", { name: "+0 行新增" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "−0 行删除" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "恢复版本" })).toHaveCount(0);
  await dialog.locator(".history-version-row").nth(1).click();
  await expect(dialog.getByRole("button", { name: "恢复版本" })).toBeEnabled();
  await dialog.getByRole("button", { name: "+1 行新增" }).click();
  await expect(source.locator(".history-source-added").first()).toBeFocused();
  await expect(source.locator(".history-source-added").first()).toBeInViewport();
  await dialog.getByRole("button", { name: "−1 行删除" }).click();
  await expect(source.locator(".history-source-removed").first()).toBeFocused();
  await expect(source.locator(".history-source-removed").first()).toBeInViewport();
  expect(await source.evaluate(el => el.scrollTop)).toBeGreaterThan(1000);
  await page.screenshot({ path: info.outputPath("history-comparison.png") });
  await dialog.getByRole("button", { name: "返回文章" }).click();
  await expect(dialog).toHaveCount(0);
});
