import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("Web tabs scroll instead of closing, and warm sessions preserve edits and undo", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route("**/health", (route) => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const titles = Array.from({ length: 7 }, (_, index) => `会话${Date.now()}-${index} 长标题检验`);
  const ids: string[] = [];
  for (const title of titles) {
    const result = await request.post("/api/documents", { headers, data: { title } });
    expect(result.ok()).toBe(true);
    ids.push((await result.json()).document.id);
  }
  await page.goto("/");
  const tabs = page.getByRole("navigation", { name: "已打开的文章" });
  for (const title of titles) {
    await page.locator(".directory-document-row").getByRole("button", { name: title, exact: true }).click();
    await expect(tabs.getByRole("button", { name: title, exact: true })).toHaveAttribute("aria-pressed", "true");
  }
  await expect(tabs.locator(".document-tab")).toHaveCount(7);
  await tabs.getByRole("button", { name: titles[0], exact: true }).click();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Markdown 编辑器" });
  await editor.fill("# 必须保留的草稿");
  await editor.press("End");
  await editor.press("ArrowLeft");
  const selection = await editor.evaluate(() => window.getSelection()?.anchorOffset);
  await page.getByRole("button", { name: "边写边看", exact: true }).click();
  const patch = page.waitForResponse(response => response.request().method() === "PATCH" && response.url().endsWith(`/api/documents/${ids[0]}`));
  await tabs.getByRole("button", { name: titles[1], exact: true }).click();
  expect((await patch).ok()).toBe(true);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect((await (await request.get(`/api/documents/${ids[0]}`)).json()).markdown).toBe("# 必须保留的草稿");
  // Warm UI must appear without waiting for the revision recheck.
  let finishLoad!: () => void;
  const held = new Promise<void>(resolve => { finishLoad = resolve; });
  await page.route(`**/api/documents/${ids[0]}`, async route => {
    if (route.request().method() === "GET") await held;
    await route.continue();
  });
  try {
    await tabs.getByRole("button", { name: titles[0], exact: true }).click();
    await expect(editor).toHaveText("# 必须保留的草稿");
    await expect(page.getByRole("button", { name: "边写边看", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: "撤销", exact: true })).toBeEnabled();
  } finally { finishLoad(); }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(tabs.locator(".document-tab")).toHaveCount(7);
  expect(await tabs.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  await expect(tabs.locator('.document-tab-select[aria-pressed="true"]')).toHaveAttribute("title", titles[0]);
  await expect(editor).toHaveText("# 必须保留的草稿");
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(editor.locator(".cm-placeholder")).toBeVisible();
  await page.getByRole("button", { name: "重做", exact: true }).click();
  await expect(editor).toHaveText("# 必须保留的草稿");
  expect(selection).not.toBeNull();
});

test("Web tab overflow never closes a session during an organization update", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route("**/health", (route) => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const titles = Array.from({ length: 3 }, (_, index) => `延迟收藏标签${Date.now()}-${index}`);
  for (const title of titles) expect((await request.post("/api/documents", { headers, data: { title } })).ok()).toBe(true);
  let finishUpdate!: () => void;
  const pending = new Promise<void>((resolve) => { finishUpdate = resolve; });
  await page.route("**/api/documents/*", async (route) => {
    if (route.request().method() === "PATCH" && "favorite" in route.request().postDataJSON()) await pending;
    await route.continue();
  });
  await page.goto("/");
  for (const title of titles) {
    await page.locator(".directory-document-row").getByRole("button", { name: title, exact: true }).click();
    await expect(page.getByRole("navigation", { name: "已打开的文章" }).getByRole("button", { name: title, exact: true })).toHaveAttribute("aria-pressed", "true");
  }
  await page.locator(".document-actions").getByRole("button", { name: "收藏", exact: true }).click();
  const tabs = page.getByRole("navigation", { name: "已打开的文章" });
  await expect(tabs.locator(".document-tab-select").last()).toBeDisabled();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(tabs.locator(".document-tab")).toHaveCount(3);
  finishUpdate();
  await expect(tabs.locator(".document-tab-select").last()).toBeEnabled();
  await expect(tabs.locator(".document-tab-select")).toHaveText(titles);
});

test("paper ink outline clears immediately when switching articles", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => localStorage.setItem("zhiye.interfaceTheme", "paper-ink"));
  await page.route("**/health", (route) => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const firstTitle = "有大纲的文章";
  const secondTitle = "无大纲的文章";
  const { document: second } = await (await request.post("/api/documents", { headers, data: { title: secondTitle } })).json();
  const { document: first } = await (await request.post("/api/documents", { headers, data: { title: firstTitle } })).json();
  expect((await request.patch(`/api/documents/${first.id}`, { headers, data: { revision: first.revision, markdown: "# 第一篇章\n\n## 第一篇小节\n" } })).ok()).toBe(true);

  await page.goto("/");
  const directory = page.locator(".directory-document-row");
  const firstArticle = directory.getByRole("button", { name: firstTitle, exact: true });
  const secondArticle = directory.getByRole("button", { name: secondTitle, exact: true });
  await firstArticle.click();
  const sidebar = page.getByRole("complementary", { name: "右侧功能区" });
  const outline = sidebar.getByRole("navigation", { name: "Markdown 大纲" });
  const section = outline.getByRole("button", { name: "第一篇小节", exact: true });
  await section.click();
  await expect(section).toHaveAttribute("aria-current", "location");

  let finishLoad!: () => void;
  const pending = new Promise<void>((resolve) => { finishLoad = resolve; });
  await page.route(`**/api/documents/${second.id}`, async (route) => {
    await pending;
    await route.continue();
  });
  await secondArticle.evaluate((button) => {
    const observer = new MutationObserver(() => {
      if (button.getAttribute("aria-current") === "true" && document.querySelector("#document-tools .outline-heading")) {
        button.setAttribute("data-stale-outline", "true");
      }
    });
    observer.observe(button, { attributes: true, attributeFilter: ["aria-current"] });
  });
  await secondArticle.click();
  await expect(page.getByRole("status", { name: "正在打开织片…" })).toBeVisible();
  await expect(outline).toHaveCount(0);
  finishLoad();
  await expect(page.locator(".ink-article-head h1")).toHaveText(secondTitle);
  await expect(secondArticle).not.toHaveAttribute("data-stale-outline", "true");
  await expect(outline).toHaveCount(0);
  await expect(sidebar.getByText("添加文章标题后，这里会显示大纲。", { exact: true })).toHaveCount(0);
  await expect(sidebar.getByRole("button", { name: "收起大纲" })).toHaveCount(0);

  await firstArticle.click();
  await expect(section).toBeVisible();
  await expect(section).not.toHaveAttribute("aria-current", "location");
  await page.getByRole("button", { name: "收起侧栏", exact: true }).click();
  await expect(sidebar).toHaveCount(0);
});

for (const cloud of [false, true]) test(`right outline folds and navigates real headings in ${cloud ? "web" : "local"} mode`, async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  if (cloud) await page.route("**/health", (route) => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `大纲验收${cloud}-${Date.now()}`;
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  const markdown = `# 根标题\n\n## 子标题\n\n#### 跳级标题\n\n\`\`\`md\n# 代码中的假标题\n\`\`\`\n\n${"正文段落。\n\n".repeat(50)}## 中部跳转\n\n${"正文段落。\n\n".repeat(50)}## 重复标题\n\n内容\n\n## 重复标题\n`;
  expect((await request.patch(`/api/documents/${document.id}`, { headers, data: { markdown, revision: document.revision } })).ok()).toBe(true);
  await page.goto("/");
  await page.locator(".directory-document-row").getByRole("button", { name: title, exact: true }).click();
  await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
  const outline = page.getByRole("navigation", { name: "Markdown 大纲" });
  await expect(outline.locator(".outline-fold-space")).toHaveCount(0);
  await expect(outline.getByRole("button", { name: "代码中的假标题", exact: true })).toHaveCount(0);
  await expect(outline.locator(".outline-heading")).toHaveCount(6);
  await expect(outline.locator(".outline-heading").first()).toHaveCSS("justify-content", /^(?:flex-start|flow-start)$/u);
  await outline.getByRole("button", { name: "折叠 子标题", exact: true }).click();
  await expect(outline.getByRole("button", { name: "跳级标题", exact: true })).toHaveCount(0);
  await outline.getByRole("button", { name: "展开 子标题", exact: true }).click();
  await outline.getByRole("button", { name: "重复标题", exact: true }).last().click();
  await expect(page.locator('.reader-main .markdown-preview h2').last()).toBeInViewport();
  await page.screenshot({ path: `test-results/outline-${cloud ? "web" : "local"}-reading.png` });
  if (cloud) await page.getByRole("button", { name: "编辑", exact: true }).click();
  await page.getByRole("button", { name: "边写边看", exact: true }).click();
  await outline.getByRole("button", { name: "中部跳转", exact: true }).click();
  await expect.poll(async () => {
    const heading = await page.locator(".markdown-preview").getByRole("heading", { name: "中部跳转", exact: true }).boundingBox();
    const toolbar = await page.locator(".editor-toolbar").boundingBox();
    return heading!.y >= toolbar!.y + toolbar!.height - 1 && heading!.y + heading!.height <= page.viewportSize()!.height;
  }).toBe(true);
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await outline.getByRole("button", { name: "折叠 子标题", exact: true }).click();
  await page.getByRole("textbox", { name: "Markdown 编辑器" }).fill(`前言段落。\n\n${markdown}`);
  await expect(outline.getByRole("button", { name: "展开 子标题", exact: true })).toHaveAttribute("aria-expanded", "false");
  await expect(outline.getByRole("button", { name: "跳级标题", exact: true })).toHaveCount(0);
  await expect(outline.getByRole("button", { name: "子标题", exact: true }).first()).toBeEnabled();
  await page.getByRole("textbox", { name: "Markdown 编辑器" }).fill("# 删除前父级\n\n## 保留子级\n");
  await outline.getByRole("button", { name: "折叠 删除前父级", exact: true }).click();
  await page.getByRole("textbox", { name: "Markdown 编辑器" }).fill("## 保留子级\n\n### 保留后代\n");
  await expect(outline.getByRole("button", { name: "保留后代", exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Markdown 编辑器" }).fill("# 新草稿\n\n## 编辑定位\n");
  await expect(outline.getByRole("button", { name: "新草稿", exact: true })).toBeVisible();
  await outline.getByRole("button", { name: "编辑定位", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Markdown 编辑器" })).toBeFocused();
  await page.getByRole("button", { name: "收起侧栏", exact: true }).click();
  await expect(outline).toHaveCount(0);
  await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
  for (const width of [1440, 800, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.getByRole("button", { name: "深色外观", exact: true }).click();
  await page.screenshot({ path: `test-results/outline-${cloud ? "web" : "local"}-mobile.png` });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: `test-results/outline-${cloud ? "web" : "local"}-desktop.png` });
  expect((await new AxeBuilder({ page }).include(".document-tools").analyze()).violations).toEqual([]);
});

for (const cloud of [false, true]) {
  test(`document tabs switch, close and protect edits in ${cloud ? "web" : "local"} mode`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
    await page.route("**/api/settings/appearance", (route) => route.fulfill({ json: { immersiveMode: route.request().method() === "GET" ? false : route.request().postDataJSON().immersiveMode } }));
    if (cloud) await page.route("**/health", (route) => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
    await page.goto("/");
    const create = { click: async () => {
      await page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "快捷查找", exact: true }).click();
      await page.getByRole("dialog", { name: "快捷查找", exact: true }).getByRole("option", { name: /新建空白文章/ }).click();
    } };
    await create.click();
    if (cloud) await page.getByRole("button", { name: "编辑", exact: true }).click();
    if (cloud) {
      await page.getByRole("button", { name: /^修改标题：/u }).dblclick();
      await page.getByRole("textbox", { name: "文章标题", exact: true }).fill("第一篇工作笔记");
      await page.getByRole("textbox", { name: "文章标题", exact: true }).press("Enter");
      await expect(page.getByRole("button", { name: /^修改标题：/u })).toHaveAttribute("title", "第一篇工作笔记");
    } else await page.getByLabel("文档标题").fill("第一篇工作笔记");
    await page.getByRole("textbox", { name: "Markdown 编辑器" }).fill("第一篇已保存正文。");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.getByText("已保存", { exact: true })).toBeVisible();
    await create.click();
    const tabs = page.getByRole("navigation", { name: "已打开的文章" });
    await expect(tabs.locator(".document-tab-select")).toHaveCount(2);
    const tabTitle = tabs.locator(".document-tab-select").first();
    await expect(tabTitle).toHaveCSS("justify-content", /^(?:flex-start|flow-start)$/u);
    await tabTitle.hover();
    await expect(tabTitle).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(tabTitle).toHaveCSS("box-shadow", "none");
    if (cloud) await page.getByRole("button", { name: "编辑", exact: true }).click();
    if (cloud) {
      await page.getByRole("button", { name: /^修改标题：/u }).dblclick();
      await page.getByRole("textbox", { name: "文章标题", exact: true }).fill("第二篇工作笔记");
      await page.getByRole("textbox", { name: "文章标题", exact: true }).press("Enter");
      await expect(page.getByRole("button", { name: /^修改标题：/u })).toHaveAttribute("title", "第二篇工作笔记");
    } else await page.getByLabel("文档标题").fill("第二篇工作笔记");
    await page.getByRole("textbox", { name: "Markdown 编辑器" }).fill("第二篇已保存正文。");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(tabs.getByRole("button", { name: "第二篇工作笔记", exact: true })).toBeVisible();
    await tabs.getByRole("button", { name: "第一篇工作笔记", exact: true }).click();
    await expect(tabs.getByRole("button", { name: "第一篇工作笔记", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(tabs.locator(".document-tab-select")).toHaveCount(2);
    await tabs.getByRole("button", { name: "第一篇工作笔记", exact: true }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(tabs.getByRole("button", { name: "第二篇工作笔记", exact: true })).toBeFocused();
    await page.keyboard.press("Home");
    await expect(tabs.getByRole("button", { name: "第一篇工作笔记", exact: true })).toBeFocused();
    if (!cloud) {
      await page.getByLabel("作者", { exact: true }).fill("尚未保存的作者");
      await tabs.getByRole("button", { name: "第二篇工作笔记", exact: true }).click();
      const metadataDialog = page.getByRole("alertdialog", { name: "存在未保存修改" });
      await metadataDialog.getByRole("button", { name: "取消" }).click();
      await expect(page.getByLabel("作者", { exact: true })).toHaveValue("尚未保存的作者");
      await page.getByLabel("作者", { exact: true }).fill("");
    }
    if (cloud && await page.getByRole("button", { name: "编辑", exact: true }).isVisible()) await page.getByRole("button", { name: "编辑", exact: true }).click();
    await page.getByRole("textbox", { name: "Markdown 编辑器" }).fill("尚未保存的内容。");
    await page.getByRole("button", { name: "关闭文章：第一篇工作笔记" }).click();
    const dialog = page.getByRole("alertdialog", { name: "存在未保存修改" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "取消" }).click();
    await expect(tabs.locator(".document-tab-select")).toHaveCount(2);
    await expect(page.getByRole("textbox", { name: "Markdown 编辑器" })).toHaveText("尚未保存的内容。");
    await page.setViewportSize({ width: 1440, height: 600 });
    for (const immersive of [false, true]) {
      if (immersive) await page.getByRole("button", { name: cloud ? "全屏" : "专注阅读", exact: true }).click();
      await page.locator(".editor-toolbar").evaluate((element) => element.scrollIntoView({ block: "start" }));
      const toolbar = await page.locator(".editor-toolbar").boundingBox();
      const bar = await page.locator(".document-tabbar").boundingBox();
      expect(toolbar!.y).toBeGreaterThanOrEqual(bar!.y + bar!.height);
      await expect(page.getByRole("button", { name: "保存", exact: true })).toBeVisible();
      if (immersive) await page.getByRole("button", { name: cloud ? "退出全屏" : "退出专注", exact: true }).click();
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: info.outputPath(`workspace-${cloud ? "web" : "local"}.png`), style: `button[aria-label="关闭通知"] { visibility: hidden; }` });
    await page.getByRole("button", { name: "关闭文章：第二篇工作笔记" }).click();
    await expect(tabs.locator(".document-tab-select")).toHaveCount(1);
    await expect(page.getByRole("textbox", { name: "Markdown 编辑器" })).toHaveText("尚未保存的内容。");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.getByText("已保存", { exact: true })).toBeVisible();
    await create.click();
    await page.getByRole("button", { name: "关闭文章：未命名文章" }).click();
    await expect(tabs.getByRole("button", { name: "第一篇工作笔记", exact: true })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "返回目录", exact: true }).click();
    await expect(tabs.locator(".document-tab-select")).toHaveCount(1);
    await tabs.getByRole("button", { name: "第一篇工作笔记", exact: true }).click();
    await expect(tabs.getByRole("button", { name: "第一篇工作笔记", exact: true })).toHaveAttribute("aria-pressed", "true");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    while (await page.getByRole("button", { name: "关闭通知", exact: true }).count()) await page.getByRole("button", { name: "关闭通知", exact: true }).first().click();
    await page.screenshot({ path: info.outputPath(`workspace-mobile-${cloud ? "web" : "local"}.png`) });
    await page.getByRole("button", { name: "关闭文章：第一篇工作笔记" }).click();
    await expect(page.getByRole("region", { name: "首页书架" })).toBeVisible();
    await page.getByRole("button", { name: "资料库", exact: true }).click();
    await expect(page.getByRole("complementary", { name: "知识列表" })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "工作台导航" })).toBeVisible();
  });
}

test("long folder breadcrumbs fit small screens and the rail scrolls on landscape", async ({ page, request }) => {
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.route("**/api/settings/appearance", (route) => route.fulfill({ json: { immersiveMode: route.request().method() === "GET" ? false : route.request().postDataJSON().immersiveMode } }));
  const list = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": list.headers()["x-zhiye-data-epoch"] };
  const folderName = "这是用于检验小屏幕位置栏截断的长分组名称".repeat(3);
  const created = await request.post("/api/folders", { headers, data: { name: folderName } });
  expect(created.ok()).toBe(true);
  const folder = await created.json();
  await page.goto("/");
  await page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "快捷查找", exact: true }).click();
  await page.getByRole("dialog", { name: "快捷查找", exact: true }).getByRole("option", { name: /新建空白文章/ }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("未命名文章");
  const row = page.locator(".directory-document-row.is-selected");
  await row.getByRole("button", { name: /^更多操作/ }).click();
  await page.getByRole("dialog", { name: /^操作/ }).getByRole("button", { name: "移动资料" }).click();
  const move = page.getByRole("dialog", { name: "移动资料" });
  await move.getByRole("combobox").click();
  await page.getByRole("option", { name: folderName, exact: true }).click();
  await move.getByRole("button", { name: "移动", exact: true }).click();
  await expect(page.locator(".workspace-location > span")).toHaveText(folderName);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 844, height: 390 });
  const rail = page.getByRole("navigation", { name: "工作台导航" });
  await expect.poll(() => rail.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  await rail.getByRole("button", { name: "设置", exact: true }).scrollIntoViewIfNeeded();
  const button = await rail.getByRole("button", { name: "设置", exact: true }).boundingBox();
  expect(button!.y).toBeGreaterThanOrEqual(0);
  expect(button!.y + button!.height).toBeLessThanOrEqual(390);
  await request.delete(`/api/folders/${folder.id}`, { headers });
});

test("Web session LRU resets old state without closing tabs, preserves failed drafts and lets users retry", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const titles = Array.from({ length: 6 }, (_, index) => `会话淘汰${Date.now()}-${index}`);
  const ids: string[] = [];
  for (const title of titles) {
    const response = await request.post("/api/documents", { headers, data: { title } });
    expect(response.ok()).toBeTruthy();
    ids.push((await response.json()).document.id);
  }
  await page.goto("/");
  const tabs = page.getByRole("navigation", { name: "已打开的文章" });
  const open = async (title: string) => {
    await page.locator(".directory-document-row").getByRole("button", { name: title, exact: true }).click();
    await expect(tabs.getByRole("button", { name: title, exact: true })).toHaveAttribute("aria-pressed", "true");
  };
  await open(titles[0]);
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await page.getByRole("button", { name: "预览", exact: true }).click();
  for (const title of titles.slice(1)) await open(title);
  await expect(tabs.locator(".document-tab")).toHaveCount(6);
  await tabs.getByRole("button", { name: titles[0], exact: true }).click();
  await expect(page.getByRole("button", { name: "编辑", exact: true })).toBeVisible(); // oldest view was evicted
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await expect(page.getByRole("button", { name: "预览", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Markdown 编辑器" });
  await editor.fill("不能在失败时被淘汰的修改");
  let failed = false;
  await page.route(`**/api/documents/${ids[0]}`, async route => {
    if (route.request().method() === "PATCH" && !failed) {
      failed = true;
      await route.fulfill({ status: 503, json: { error: { code: "REQUEST_FAILED", message: "save unavailable" } } });
    } else await route.continue();
  });
  await tabs.getByRole("button", { name: titles[1], exact: true }).click();
  await expect.poll(() => failed).toBe(true);
  await expect(page.getByRole("alert").filter({ hasText: "未能自动保存" })).toBeVisible();
  await page.getByRole("button", { name: "关闭通知", exact: true }).first().click();
  for (const title of titles.slice(2)) await tabs.getByRole("button", { name: title, exact: true }).click();
  await expect(tabs.locator(".document-tab")).toHaveCount(6);
  await tabs.locator(".document-tab-select").filter({ hasText: titles[0] }).click();
  await expect(editor).toHaveText("不能在失败时被淘汰的修改");
  await expect(page.getByText("保存失败", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("已保存", { exact: true })).toBeVisible();
  expect((await (await request.get(`/api/documents/${ids[0]}`)).json()).markdown).toBe("不能在失败时被淘汰的修改");
});

test("Web switch-save serializes edits across a rapid return and leaves again", async ({ page, request }) => {
  await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const one = `后台保存A${Date.now()}`, two = `后台保存B${Date.now()}`;
  const { document: a } = await (await request.post("/api/documents", { headers, data: { title: one } })).json();
  const { document: b } = await (await request.post("/api/documents", { headers, data: { title: two } })).json();
  await page.goto("/");
  const tabs = page.getByRole("navigation", { name: "已打开的文章" });
  await page.locator(".directory-document-row").getByRole("button", { name: two, exact: true }).click();
  await expect(tabs.getByRole("button", { name: two, exact: true })).toHaveAttribute("aria-pressed","true");
  await page.locator(".directory-document-row").getByRole("button", { name: one, exact: true }).click();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Markdown 编辑器" });
  await editor.fill("第一次修改");
  const writes: Array<{ markdown: string; revision: number }> = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/documents/${a.id}`, async route => {
    if (route.request().method() === "PATCH") {
      writes.push(route.request().postDataJSON());
      if (writes.length === 1) await held;
    }
    await route.continue();
  });
  try {
    await tabs.getByRole("button", { name: two, exact: true }).click();
    await expect.poll(() => writes.length).toBe(1);
    await tabs.locator(".document-tab-select").filter({ hasText: one }).click();
    await expect(editor).toHaveText("第一次修改");
    await editor.fill("第二次修改");
    await tabs.getByRole("button", { name: two, exact: true }).click();
    await expect(tabs.getByRole("button", { name: two, exact: true })).toHaveAttribute("aria-pressed", "true");
    expect(writes).toHaveLength(1);
  } finally { release(); }
  await expect.poll(async () => (await (await request.get(`/api/documents/${a.id}`)).json()).markdown).toBe("第二次修改");
  expect(writes.map(write => write.markdown)).toEqual(["第一次修改","第二次修改"]);
  expect(writes[1].revision).toBe(writes[0].revision + 1);
  expect((await (await request.get(`/api/documents/${b.id}`)).json()).markdown).toBe("");
});

test("Web switch-save revision conflict never overwrites another writer", async ({ page, request }) => {
  await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const one = `冲突A${Date.now()}`, two = `冲突B${Date.now()}`;
  const { document: a } = await (await request.post("/api/documents", { headers, data: { title: one } })).json();
  await request.post("/api/documents", { headers, data: { title: two } });
  await page.goto("/");
  const tabs = page.getByRole("navigation", { name: "已打开的文章" });
  await page.locator(".directory-document-row").getByRole("button", { name: two, exact: true }).click();
  await expect(tabs.getByRole("button", { name: two, exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.locator(".directory-document-row").getByRole("button", { name: one, exact: true }).click();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Markdown 编辑器" });
  await editor.fill("我的修改");
  const external = await request.patch(`/api/documents/${a.id}`, { headers, data: { markdown: "其他用户的修改", revision: a.revision } });
  expect(external.ok()).toBe(true);
  const failure = page.waitForResponse(response => response.request().method() === "PATCH" && response.url().endsWith(`/api/documents/${a.id}`));
  await tabs.getByRole("button", { name: two, exact: true }).click();
  expect((await failure).status()).toBe(409);
  await tabs.locator(".document-tab-select").filter({ hasText: one }).click();
  await expect(editor).toHaveText("我的修改");
  await expect(page.getByText("这张织片已在别处更新")).toBeVisible();
  expect((await (await request.get(`/api/documents/${a.id}`)).json()).markdown).toBe("其他用户的修改");
  await page.getByRole("button", { name: "载入最新版" }).click();
  await expect(editor).toHaveText("其他用户的修改");
});

test("Web session settings persist and cached source/preview scroll positions restore", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const one = `滚动A${Date.now()}`, two = `滚动B${Date.now()}`;
  const { document: a } = await (await request.post("/api/documents", { headers, data: { title: one } })).json();
  await request.post("/api/documents", { headers, data: { title: two } });
  await request.patch(`/api/documents/${a.id}`, { headers, data: { markdown: Array.from({ length: 120 }, (_, index) => `## 段落 ${index}\n\n这是长文内容\n\n`).join(""), revision: a.revision } });
  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "编辑与上传", exact: true }).click();
  const setting = page.getByRole("combobox", { name: "保留文章会话数" });
  await expect(setting).toContainText("5 篇");
  await setting.click();
  await page.getByRole("option", { name: "10 篇", exact: true }).click();
  await expect(setting).toContainText("10 篇");
  await page.getByRole("button", { name: "返回列表", exact: true }).click();
  const tabs = page.getByRole("navigation", { name: "已打开的文章" });
  await page.locator(".directory-document-row").getByRole("button", { name: two, exact: true }).click();
  await expect(tabs.getByRole("button", { name: two, exact: true })).toHaveAttribute("aria-pressed","true");
  await page.locator(".directory-document-row").getByRole("button", { name: one, exact: true }).click();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.locator(".cm-scroller");
  const preview = page.locator(".editor-grid > .preview-pane");
  await expect(preview.locator("h2").first()).toBeVisible();
  // User scroll now synchronizes the split view; snapshot the resulting
  // aligned pair, rather than independently forcing inconsistent pixel offsets.
  await expect(page.locator(".cm-content")).toBeVisible();
  await preview.dispatchEvent("wheel", { deltaY: 620 });
  await preview.evaluate(element => { element.scrollTop = 620; });
  await expect.poll(() => editor.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  const positions = await Promise.all([editor,preview].map(locator => locator.evaluate(element => element.scrollTop)));
  expect(positions.every(position => position > 0)).toBe(true);
  await tabs.getByRole("button", { name: two, exact: true }).click();
  await tabs.getByRole("button", { name: one, exact: true }).click();
  for (const [index, locator] of [editor,preview].entries()) await expect.poll(() => locator.evaluate(element => Math.round(element.scrollTop))).toBe(Math.round(positions[index]));
  await page.reload();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "编辑与上传", exact: true }).click();
  await expect(setting).toContainText("10 篇");
});

test("Web access invalidation removes cached readers and preserves only unsaved copy recovery", async ({ page, request }) => {
  await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const one = `失效草稿${Date.now()}`, two = `失效旧缓存${Date.now()}`;
  const { document: a } = await (await request.post("/api/documents", { headers, data: { title: one } })).json();
  const { document: b } = await (await request.post("/api/documents", { headers, data: { title: two } })).json();
  await request.patch(`/api/documents/${b.id}`, { headers, data: { markdown: "不再展示的缓存正文", revision: b.revision } });
  await page.goto("/");
  const tabs = page.getByRole("navigation", { name: "已打开的文章" });
  await page.locator(".directory-document-row").getByRole("button", { name: two, exact: true }).click();
  await expect(page.locator(".markdown-preview")).toContainText("不再展示的缓存正文");
  await page.locator(".directory-document-row").getByRole("button", { name: one, exact: true }).click();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await page.getByRole("textbox", { name: "Markdown 编辑器" }).fill("仅复制恢复的未保存修改");
  await page.route(`**/api/documents/${a.id}`, async route => {
    if (route.request().method() === "PATCH") await route.fulfill({ status: 403, json: { error: { code: "REQUEST_FAILED", message: "Access revoked" } } });
    else await route.continue();
  });
  await tabs.getByRole("button", { name: two, exact: true }).click();
  await expect(page.getByRole("heading", { name: "知识库访问已变更" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "未保存正文 1" })).toHaveValue("仅复制恢复的未保存修改");
  await expect(page.getByRole("textbox", { name: "未保存正文 1" })).toHaveJSProperty("readOnly", true);
  await expect(tabs).toHaveCount(0);
  await expect(page.getByText("不再展示的缓存正文")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "保存", exact: true })).toHaveCount(0);
});


