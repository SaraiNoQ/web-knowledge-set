import { expect, test } from "@playwright/test";

test("sidebar settings persist and saved article versions can be inspected and restored", async ({ page, request }) => {
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  const title = "右侧边栏历史验证";
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const response = await request.post("/api/documents", { headers, data: { title } });
  expect(response.status()).toBe(201);
  const { document } = await response.json();
  const historyPath = `/api/documents/${document.id}/revisions?view=history`;
  await page.goto("/");
  const article = page.getByRole("button", { name: title, exact: true });
  const openArticle = async () => {
    if (await article.count() > 1) await page.locator("#library-panel").getByRole("button", { name: title, exact: true }).click();
    else await article.click();
  };
  const settings = () => page.getByRole("button", { name: "设置", exact: true });
  const readerTools = page.getByRole("complementary", { name: "右侧功能区" });
  const editor = page.getByLabel("Markdown 编辑器");
  const showSidebar = async () => {
    if (!await readerTools.isVisible()) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
  };
  const save = async (body: string) => {
    if (!await editor.isVisible()) {
      const edit = page.getByRole("button", { name: "进入编辑", exact: true }).or(page.getByRole("button", { name: "编辑", exact: true }));
      await edit.click();
    }
    await editor.fill(body);
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect.poll(async () => (await (await request.get(`/api/documents/${document.id}`)).json()).markdown).toBe(body);
  };
  await openArticle();
  await save("未开启历史的正文");
  expect((await (await request.get(historyPath)).json()).entries).toHaveLength(1); // only initial local snapshot
  await settings().click();
  await page.getByRole("button", { name: "右侧边栏", exact: true }).click();
  await page.getByRole("checkbox", { name: "记录文章编辑历史" }).check();
  const order = page.getByRole("list", { name: "文章侧栏预览" }).getByRole("listitem");
  await expect(order.filter({ hasText: "历史" })).toHaveCount(1);
  const initial = await order.allTextContents();
  for (let index = initial.indexOf("历史"); index > 0; index--) {
    await page.getByRole("button", { name: "上移历史" }).click();
  }
  const outline = page.getByRole("checkbox", { name: "显示大纲" });
  await outline.uncheck();
  await page.getByRole("button", { name: "返回列表" }).click();
  if (!await editor.isVisible()) await openArticle();
  await save("第一版：橙色标签");
  await save("第二版：修改正文");
  await showSidebar();
  const tabs = readerTools.getByRole("navigation", { name: "阅读功能" });
  await expect(tabs.getByRole("button").first()).toHaveText("历史");
  await expect(tabs.getByRole("button", { name: "大纲" })).toHaveCount(0);
  await tabs.getByRole("button", { name: "历史", exact: true }).click();
  const { entries } = await (await request.get(historyPath)).json() as {
    entries: Array<{ revision: number; preview: string; createdAt: string }>;
  };
  const first = entries.find(entry => entry.preview === "第一版：橙色标签")!;
  const second = entries.find(entry => entry.preview === "第二版：修改正文")!;
  expect(first.revision).toBeLessThan(second.revision);
  const history = readerTools.getByLabel("文章编辑历史");
  const versionButton = (scope: typeof history, revision: number) =>
    scope.getByRole("button", { name: new RegExp(`^版本 ${revision} `) });
  const target = versionButton(history, first.revision);
  await expect(target).toBeVisible();
  await expect(target.locator("time")).toHaveAttribute("datetime", first.createdAt);
  // The sidebar shows only revision and timestamp, not title or Markdown excerpts.
  await expect(history.locator(".history-version-row")).toHaveCount(entries.length);
  await expect(history.getByText(title, { exact: true })).toHaveCount(0);
  await expect(history.getByText("第一版：橙色标签")).toHaveCount(0);
  await versionButton(history, second.revision).click();
  const workspace = page.getByRole("dialog", { name: "版本历史" });
  const source = workspace.getByLabel("历史 Markdown 源文");
  await expect(source.locator(".history-source-removed code")).toHaveText("第一版：橙色标签");
  await expect(source.locator(".history-source-added code")).toHaveText("第二版：修改正文");
  await expect(versionButton(workspace, second.revision)).toHaveAttribute("aria-current", "true");
  await versionButton(workspace, first.revision).click();
  await expect(source.locator("code").filter({ hasText: "第一版：橙色标签" })).toBeVisible();
  await expect(versionButton(workspace, first.revision)).toHaveAttribute("aria-current", "true");
  await workspace.getByRole("button", { name: "返回文章" }).click();
  await expect(workspace).toHaveCount(0);
  await expect(editor).toContainText("第二版：修改正文");
  await target.click();
  await expect(source.locator("code").filter({ hasText: "第一版：橙色标签" })).toBeVisible();
  await workspace.getByRole("button", { name: "恢复版本" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "恢复", exact: true }).click();
  await expect.poll(async () => (await (await request.get(`/api/documents/${document.id}`)).json()).markdown).toBe("第一版：橙色标签");
  const restored = await (await request.get(historyPath)).json() as { entries: Array<{ revision: number; preview: string }> };
  expect(restored.entries[0].revision).toBeGreaterThan(second.revision);
  expect(restored.entries[0].preview).toBe("第一版：橙色标签");
  expect(restored.entries.some(entry => entry.revision === second.revision && entry.preview === "第二版：修改正文")).toBe(true);
  await page.reload();
  await openArticle();
  await showSidebar();
  await expect(tabs.getByRole("button").first()).toHaveText("历史");
  await expect(tabs.getByRole("button", { name: "大纲" })).toHaveCount(0);
});
