import { expect, test } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";

test("paper-ink sidebar settings reorder the real tabs, enforce four selections and survive reload", async ({ page, request }, info) => {
  test.setTimeout(65_000);
  await page.setViewportSize({ width: 1440, height: 950 });
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.addInitScript(() => {
    localStorage.setItem("zhiye.interfaceTheme", "paper-ink");
    localStorage.setItem("zhiye.reader-tools.enabled", '["translation"]');
    if (!localStorage.getItem("zhiye:reader-sidebar:v1")) {
      localStorage.setItem("zhiye:reader-sidebar:v1", JSON.stringify({ order: ["outline", "history", "notes", "links", "translation"], hidden: [], recordHistory: false }));
    }
  });
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = "右侧边栏排序回归";
  const created = await request.post("/api/documents", { headers, data: { title } });
  expect(created.status()).toBe(201);
  const { document } = await created.json();
  expect((await request.patch(`/api/documents/${document.id}`, { headers, data: { revision: document.revision, markdown: "## 校验标题\n\n读一段正文。" } })).ok()).toBe(true);

  await page.goto("/");
  const openSettings = async () => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "右侧边栏", exact: true }).click();
  };
  const section = page.getByRole("region", { name: "右侧边栏", exact: true });
  const preview = section.getByRole("list", { name: "文章侧栏预览" }).getByRole("listitem");
  const status = section.getByRole("status");
  const translation = section.getByRole("checkbox", { name: "显示翻译" });
  await openSettings();
  await expect(preview).toHaveText(["大纲", "摘录", "关联"]);
  await expect(section.getByLabel("已选择 4 项，最多 4 项")).toBeVisible();
  await expect(translation).toHaveAttribute("aria-disabled", "true");
  // Focus and press Space to verify the limit still announces attempted activation.
  await translation.focus();
  await page.keyboard.press("Space");
  await expect(status).toHaveText("已选满四项，请先取消一项。");
  await expect(translation).not.toBeChecked();
  const up = section.getByRole("button", { name: "上移摘录" });
  await up.focus();
  await page.keyboard.press("Enter");
  await expect(status).toHaveText("已将摘录移至第 1 位");
  await expect(up).toBeFocused();
  await expect(preview).toHaveText(["摘录", "大纲", "关联"]);

  await section.getByRole("checkbox", { name: "显示关联" }).uncheck();
  await translation.check();
  await expect(preview).toHaveText(["摘录", "大纲", "翻译"]);
  await section.getByRole("checkbox", { name: "记录文章编辑历史" }).check();
  const expected = ["摘录", "历史", "大纲", "翻译"];
  await expect(preview).toHaveText(expected);
  await expect(section.getByRole("checkbox", { checked: true, name: /^显示/ })).toHaveCount(4);
  await expect(section.getByRole("button", { name: "上移关联" })).toHaveCount(0);
  expect((await new AxeBuilder({ page }).include(".sidebar-settings").analyze()).violations).toEqual([]);
  await page.screenshot({ path: info.outputPath("sidebar-settings-desktop.png"), animations: "disabled" });

  const article = page.locator(".library-directory").getByRole("button", { name: title, exact: true });
  const reader = page.getByRole("complementary", { name: "右侧功能区" });
  const tabs = reader.getByRole("navigation", { name: "阅读功能" }).getByRole("button");
  const openReader = async () => {
    await article.click();
    if (!await reader.isVisible()) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
    await expect(tabs).toHaveText(expected);
  };
  await page.getByRole("button", { name: "返回列表", exact: true }).click();
  await openReader();
  await page.reload();
  await openReader();
  await openSettings();
  await expect(preview).toHaveText(expected);
  await page.setViewportSize({ width: 320, height: 780 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(() => section.evaluate(node => node.scrollWidth <= node.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: info.outputPath("sidebar-settings-mobile.png"), animations: "disabled" });
  await section.getByRole("button", { name: "恢复默认布局" }).click();
  await expect(status).toHaveText("已恢复默认布局");
  await expect(preview).toHaveText(["大纲", "摘录", "关联", "历史"]);
  await expect(section.getByRole("checkbox", { name: "记录文章编辑历史" })).toBeChecked();
});
