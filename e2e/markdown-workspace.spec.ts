import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
});

for (const cloud of [false, true]) test(`${cloud ? "cloud" : "local"} editor formats selections, inserts blocks, and keeps saved Markdown portable`, async ({ page, request }) => {
  if (cloud) await page.route("**/health", (route) => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `格式验证${cloud}-${Date.now()}`;
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  await page.goto("/");
  const defer = page.getByRole("button", { name: "稍后设置", exact: true });
  if (await defer.isVisible()) await defer.click();
  await page.getByRole("button", { name: title, exact: true }).click();
  if (cloud) await page.locator(".compact-document-head").getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByLabel("Markdown 编辑器");
  await editor.fill("选中文字");
  await editor.press("ControlOrMeta+Home");
  await editor.press("ControlOrMeta+Shift+End");
  const bubble = page.getByRole("toolbar", { name: "选中文字格式", exact: true });
  await expect(bubble).toBeVisible();
  await bubble.getByRole("button", { name: "加粗", exact: true }).click();
  await expect(editor).toHaveText("**选中文字**");
  await expect(page.locator(".markdown-preview strong")).toHaveText("选中文字");
  const tools = page.getByRole("toolbar", { name: "Markdown 格式工具", exact: true });
  await tools.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(editor).toHaveText("选中文字");
  await tools.getByRole("button", { name: "重做", exact: true }).click();
  await expect(editor).toHaveText("**选中文字**");
  await editor.press("Escape");
  await expect(bubble).toBeHidden();
  await editor.press("ControlOrMeta+Home");
  await editor.press("ControlOrMeta+Shift+End");
  await editor.press("ControlOrMeta+k");
  await expect(editor).toHaveText("[**选中文字**](https://)");
  await page.keyboard.insertText("https://example.com");
  await expect(page.locator(".markdown-preview a")).toHaveAttribute("href", "https://example.com/");
  await editor.press("ControlOrMeta+End");
  await tools.getByRole("combobox", { name: "插入 Markdown", exact: true }).click();
  await page.getByRole("option", { name: "表格", exact: true }).click();
  await expect(editor).toBeFocused();
  await page.keyboard.insertText("列名");
  await expect(page.locator(".markdown-preview table")).toBeVisible();
  await expect(page.locator(".markdown-preview th").first()).toHaveText("列名");
  await page.getByRole("combobox", { name: "页面风格", exact: true }).click();
  await page.getByRole("option", { name: "紧凑", exact: true }).click();
  await expect(page.locator(".app-shell")).toHaveAttribute("data-reading-style", "technical");
  let releaseSave = () => {};
  if (cloud) {
    const held = new Promise<void>((resolve) => { releaseSave = resolve; });
    await page.route(`**/api/documents/${document.id}`, async (route) => {
      if (route.request().method() === "PATCH") await held;
      await route.continue();
    });
  }
  try {
    await page.getByRole("button", { name: "保存", exact: true }).click();
    if (cloud) {
      await expect(tools.getByRole("button", { name: "加粗", exact: true })).toBeDisabled();
      await expect(bubble).toBeHidden();
    }
  } finally { releaseSave(); }
  await expect(page.locator(".save-indicator > span[aria-live]")).toHaveText("已保存");
  const saved = await (await request.get(`/api/documents/${document.id}`)).json();
  expect(saved.markdown).toContain("[**选中文字**](https://example.com)");
  expect(saved.markdown).toContain("| 列名 | 内容 |");
  expect(saved.markdown).not.toContain("technical");
  await page.reload();
  await expect(page.locator(".app-shell")).toHaveAttribute("data-reading-style", "technical");
  await page.getByRole("button", { name: title, exact: true }).click();
  await expect(page.locator(".markdown-preview table")).toBeVisible();
});

test("four reading treatments share accessible controls across light, dark and narrow screens", async ({ page, request }) => {
  await page.route("**/health", (route) => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `阅读风格${Date.now()}`;
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  const markdown = "# 让知识有自己的节奏\n\n记录值得留下的想法，让阅读与思考在同一处发生。\n\n## 从一段文字开始\n\n段落中的 **重点** 与 `Markdown`，都应清晰而克制。\n\n> 好的排版，让内容更容易被理解。\n\n- 日常笔记\n- 长文阅读\n\n```ts\nconst idea = 'keep it simple';\n```\n\n| 主题 | 用途 |\n| --- | --- |\n| 纸页 | 日常阅读 |\n| 技术 | 项目说明 |\n\n- [x] 留下一个想法\n";
  expect((await request.patch(`/api/documents/${document.id}`, { headers, data: { revision: 1, markdown } })).ok()).toBe(true);
  await page.goto("/");
  const defer = page.getByRole("button", { name: "稍后设置", exact: true });
  if (await defer.isVisible()) await defer.click();
  await page.getByRole("button", { name: title, exact: true }).click();
  for (const theme of ["light", "dark"]) {
    if (theme === "dark") await page.getByRole("button", { name: "深色外观", exact: true }).click();
    for (const [id, label] of [["paper", "纸页"], ["minimal", "极简"], ["editorial", "书刊"], ["technical", "紧凑"]]) {
      await page.getByRole("combobox", { name: "页面风格", exact: true }).click();
      await page.getByRole("option", { name: label, exact: true }).click();
      await expect(page.locator(".app-shell")).toHaveAttribute("data-reading-style", id);
      await expect(page.locator(".markdown-preview h1")).toHaveText("让知识有自己的节奏");
      await page.locator(".reader-panel").screenshot({ path: `/tmp/zhiye-md-${id}-${theme}.png` });
    }
  }
  await page.locator(".compact-document-head").getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByLabel("Markdown 编辑器");
  await editor.press("ControlOrMeta+Home");
  await editor.press("ControlOrMeta+Shift+ArrowRight");
  await expect(page.getByRole("toolbar", { name: "选中文字格式", exact: true })).toBeVisible();
  expect((await new AxeBuilder({ page }).include(".editor-workbench").analyze()).violations).toEqual([]);
  await page.screenshot({ path: "/tmp/zhiye-md-editor-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "编辑", exact: true }).last().click();
  await expect(page.getByRole("toolbar", { name: "Markdown 格式工具", exact: true })).toBeVisible();
  await editor.press("ControlOrMeta+Home");
  await editor.press("ControlOrMeta+Shift+ArrowRight");
  await page.screenshot({ path: "/tmp/zhiye-md-editor-mobile.png" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const box = await page.getByRole("toolbar", { name: "选中文字格式", exact: true }).boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
});

test("long Markdown keeps preview paused and responds to editing without rebuilding its view", async ({ page, request }) => {
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `长文排版${Date.now()}`;
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  const markdown = "# 长文\n\n" + "保留每一个想法，也保留输入时的流畅。\n\n".repeat(16_000);
  expect(markdown.length).toBeGreaterThan(250_000);
  expect((await request.patch(`/api/documents/${document.id}`, { headers, data: { revision: 1, markdown } })).ok()).toBe(true);
  await page.goto("/");
  const defer = page.getByRole("button", { name: "稍后设置", exact: true });
  if (await defer.isVisible()) await defer.click();
  await page.getByRole("button", { name: title, exact: true }).click();
  await expect(page.locator(".editor-grid")).toHaveClass(/mode-edit/);
  await expect(page.locator(".markdown-preview")).toHaveCount(0);
  const editor = page.getByLabel("Markdown 编辑器");
  await editor.press("ControlOrMeta+End");
  await editor.evaluate((element) => { element.dataset.viewIdentity = "retained"; });
  const started = Date.now();
  await page.keyboard.insertText("继续记录");
  await expect(editor.locator(".cm-line").last()).toContainText("继续记录");
  const elapsed = Date.now() - started;
  expect(elapsed).toBeLessThan(2_000);
  test.info().annotations.push({ type: "long-document-input", description: `${markdown.length} characters, ${elapsed} ms to visible edit (server Chromium)` });
  await page.getByRole("combobox", { name: "页面风格", exact: true }).click();
  await page.getByRole("option", { name: "书刊", exact: true }).click();
  await expect(editor).toHaveAttribute("data-view-identity", "retained");
  await expect(page.locator(".markdown-preview")).toHaveCount(0);
});

for (const cloud of [false, true]) test(`${cloud ? "paper ink" : "local"} keeps the insertion point through Chinese composition and a delayed autosave`, async ({ page, request }) => {
  if (cloud) {
    await page.addInitScript(() => localStorage.setItem("zhiye.interfaceTheme", "paper-ink"));
    await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  }
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `输入位置验证${Date.now()}`;
  const { document: doc } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  const url = `/api/documents/${doc.id}`;
  await page.goto("/");
  await page.getByRole("button", { name: title, exact: true }).first().click();
  if (cloud) await page.locator(".ink-article-actions").getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByLabel("Markdown 编辑器");
  const status = page.locator(".save-indicator > span[aria-live]");
  await expect(editor).toBeVisible();
  await page.clock.install();
  const patches: string[] = [];
  let releaseSave!: () => void;
  const held = new Promise<void>(resolve => { releaseSave = resolve; });
  await page.route(`**${url}`, async route => {
    if (route.request().method() === "PATCH") {
      patches.push(route.request().postDataJSON().markdown);
      await held;
    }
    await route.continue();
  });
  const ime = await page.context().newCDPSession(page);
  try {
    await editor.fill("这是正文。");
    await editor.press("Home");
    await editor.press("ArrowRight");
    await editor.press("ArrowRight");
    await ime.send("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 });
    await expect(editor).toHaveText("这是zhong正文。");
    await page.clock.fastForward(21_000);
    await expect(status).toHaveText("未保存");
    expect(patches).toEqual([]);
    await ime.send("Input.insertText", { text: "中文" });
    await expect(editor).toHaveText("这是中文正文。");
    await page.clock.fastForward(20_100);
    await expect(status).toHaveText("正在保存");
    await expect.poll(() => patches).toEqual(["这是中文正文。"]);
    await ime.send("Input.imeSetComposition", { text: "shu", selectionStart: 3, selectionEnd: 3 });
    await ime.send("Input.insertText", { text: "输入" });
    await expect(editor).toHaveText("这是中文输入正文。");
  } finally { releaseSave(); }
  await expect(status).toHaveText("未保存");
  await expect(editor).toBeFocused();
  await page.keyboard.insertText("测试");
  await expect(editor).toHaveText("这是中文输入测试正文。");
  await page.clock.fastForward(20_100);
  await expect(status).toHaveText("已保存");
  expect(patches).toEqual(["这是中文正文。", "这是中文输入测试正文。"]);
  expect((await (await request.get(url)).json()).markdown).toBe("这是中文输入测试正文。");
});
