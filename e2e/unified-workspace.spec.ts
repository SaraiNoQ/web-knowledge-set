import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.route("**/health", (route) => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
});

test("root and expanded folders lazily fill every document while the reader scrolls below its tabs", async ({ page, request }) => {
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const prefix = `连续目录${Date.now()}`;
  const folder = await (await request.post("/api/folders", { headers, data: { name: prefix } })).json();
  let articleId = "";
  for (let index = 0; index < 96; index++) {
    const { document } = await (await request.post("/api/documents", { headers, data: { title: `${prefix}-${index}` } })).json();
    if (index === 0) articleId = document.id;
    if (index >= 61) expect((await request.patch(`/api/documents/${document.id}`, { headers, data: { revision: document.revision, folderId: folder.id } })).ok()).toBe(true);
  }
  const body = `# 连续阅读\n\n${Array.from({ length: 100 }, (_, index) => `## 章节 ${index}\n\n阅读正文。\n\n`).join("")}\n\n## 最后章节\n\n末尾。`;
  expect((await request.patch(`/api/documents/${articleId}`, { headers, data: { revision: 1, markdown: body } })).ok()).toBe(true);
  const upload = await request.post("/api/papers/upload", { headers: { ...headers, "Content-Type": "application/pdf", "X-Filename": "directory-paper.pdf" }, data: Buffer.from("%PDF-1.7\nRoot fixture\n") });
  expect(upload.ok()).toBe(true);
  const { paper } = await upload.json();
  const paperDocument = await (await request.get(`/api/documents/${paper.id}`)).json();
  expect(paperDocument.folderId).toBe(null);
  await page.goto("/");
  await expect(page.locator('.root-contents button[aria-description="论文"]').filter({ hasText: paperDocument.title })).toBeVisible();
  await expect(page.locator(".directory-kind-badge")).toHaveCount(0);
  await expect(page.locator(".root-contents > .directory-document-row .directory-document-label").filter({ hasText: prefix })).toHaveCount(61);
  await expect(page.getByRole("navigation", { name: "未分组分页" })).toHaveCount(0);
  await expect(page.locator(".library-directory .panel-heading").getByRole("button", { name: "新建", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "分组", exact: true })).toHaveCount(0);
  await page.locator(".folder-node > button[aria-expanded]").filter({ hasText: prefix }).click();
  await expect(page.locator(".folder-contents .directory-document-label").filter({ hasText: prefix })).toHaveCount(35);
  await expect(page.getByRole("navigation", { name: `${prefix}分页` })).toHaveCount(0);
  const folderButton = page.locator(".folder-node > button[aria-expanded]").filter({ hasText: prefix });
  await folderButton.hover();
  await expect(folderButton).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const folderActions = page.getByRole("button", { name: `更多操作：${prefix}`, exact: true });
  await folderActions.click();
  await expect(page.getByRole("dialog", { name: `分组操作：${prefix}` }).getByRole("button", { name: "修改名称" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".folder-contents")).toHaveCSS("overflow-y", "visible");
  await expect(page.locator(".folder-contents")).toHaveCSS("max-height", "none");
  await folderButton.locator("..").screenshot({ path: "/tmp/zhiye-folder-flat-light.png" });
  await page.getByRole("button", { name: "深色外观", exact: true }).click();
  await folderActions.hover();
  await folderButton.locator("..").screenshot({ path: "/tmp/zhiye-folder-flat-dark.png" });
  await page.getByRole("button", { name: "浅色外观", exact: true }).click();
  await expect(page.locator(".folder-contents .directory-document-label").filter({ hasText: prefix })).toHaveCount(35);
  expect(await page.locator(".reader-main").evaluate((element) => element.scrollHeight <= element.clientHeight)).toBe(true);
  await page.screenshot({ path: "/tmp/zhiye-reader-empty.png" });
  await page.locator(".root-contents").getByRole("button", { name: `${prefix}-0`, exact: true }).click();
  const tabs = await page.locator(".document-tabbar").boundingBox();
  const scroll = await page.locator(".reader-layout").boundingBox();
  const location = (await page.locator(".workspace-location").boundingBox())!;
  expect(location.height).toBe(42);
  expect(Math.abs(location.y - tabs!.y - tabs!.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(scroll!.y - location.y - location.height)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true);
  await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
  const outline = page.locator(".document-tools");
  expect((await outline.boundingBox())!.height).toBeLessThanOrEqual(scroll!.height + 1);
  const outlineTop = (await outline.boundingBox())!.y;
  await outline.locator(".reader-sidebar-content").evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(outline.getByRole("button", { name: "最后章节", exact: true })).toBeInViewport();
  const preview = page.locator(".preview-pane.cloud-reader");
  const previewTop = (await preview.boundingBox())!.y;
  const headTop = (await page.locator(".compact-document-head").boundingBox())!.y;
  await preview.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  expect(await page.locator(".reader-layout").evaluate((element) => element.scrollTop)).toBe(0);
  expect(await page.locator(".reader-main").evaluate((element) => element.scrollTop)).toBe(0);
  expect((await page.locator(".workspace-location").boundingBox())!.y).toBe(location.y);
  expect((await page.locator(".compact-document-head").boundingBox())!.y).toBe(headTop);
  expect((await preview.boundingBox())!.y).toBe(previewTop);
  await expect(page.locator(".markdown-preview h2").last()).toBeInViewport();
  await outline.getByRole("button", { name: "最后章节", exact: true }).click();
  await expect(page.locator(".markdown-preview h2").last()).toBeInViewport();
  expect(Math.abs((await outline.boundingBox())!.y - outlineTop)).toBeLessThanOrEqual(1);
  await page.getByRole("button", { name: "收起侧栏", exact: true }).first().click();
  expect((await page.locator(".document-tabbar").boundingBox())!.y).toBe(tabs!.y);
  await page.screenshot({ path: "/tmp/zhiye-reader-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".document-tabbar")).toBeVisible();
  await page.getByRole("button", { name: "深色外观", exact: true }).click();
  await page.screenshot({ path: "/tmp/zhiye-reader-mobile-dark.png" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("leaving the reader before a preview completes prevents the send", async ({ page, request }) => {
  await page.unroute("**/health");
  const settingsResponse = await request.get("/api/settings/llm");
  const settings = await settingsResponse.json();
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": settingsResponse.headers()["x-zhiye-data-epoch"] };
  expect((await request.put("/api/settings/llm", { headers, data: { revision: settings.revision, enabled: true, target: "local", remote: settings.remote, local: settings.local } })).ok()).toBe(true);
  const title = `离开后不发送${Date.now()}`;
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  expect((await request.patch(`/api/documents/${document.id}`, { headers, data: { revision: 1, markdown: "测试正文。" } })).ok()).toBe(true);
  let release!: () => void;
  let arrived!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const received = new Promise<void>((resolve) => { arrived = resolve; });
  const starts: string[] = [];
  page.on("request", (value) => { if (value.method() === "POST" && value.url().endsWith("/derived-task")) starts.push(value.url()); });
  await page.route("**/derived-preview", async (route) => { const response = await route.fetch(); arrived(); await held; await route.fulfill({ response }); });
  await page.goto("/");
  await page.locator(".root-contents").getByRole("button", { name: title, exact: true }).click();
  await page.getByRole("button", { name: "智能助手", exact: true }).click();
  await page.getByRole("button", { name: "提问分析", exact: true }).click();
  await page.getByLabel("提问分析 Prompt").fill("分析正文");
  await page.getByRole("button", { name: "发送生成", exact: true }).click();
  await received;
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const finished = page.waitForResponse((response) => response.url().endsWith("/derived-preview"));
  release();
  await (await finished).finished();
  await page.getByRole("button", { name: "返回列表", exact: true }).click();
  await page.getByRole("button", { name: "智能助手", exact: true }).click();
  await expect(page.locator(".derived-empty")).toBeVisible();
  expect(starts).toEqual([]);
});

test("shared controls keep the same upload design, focus, widths and theme", async ({ page, request }) => {
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `控件统一${Date.now()}`;
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  expect((await request.patch(`/api/documents/${document.id}`, { headers, data: { revision: 1, markdown: "# 统一阅读\n\n正文保留纸张风格。" } })).ok()).toBe(true);
  await page.goto("/");
  await page.locator(".root-contents").getByRole("button", { name: title, exact: true }).click();
  await page.getByRole("button", { name: "导入", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "导入", exact: true });
  await modal.getByRole("button", { name: "Markdown", exact: true }).click();
  const markdownButton = modal.getByRole("button", { name: "选择文件", exact: true });
  const markdownStyle = await markdownButton.evaluate((element) => { const style = getComputedStyle(element); return [style.height, style.borderRadius, style.boxShadow, style.fontFamily]; });
  await modal.getByRole("button", { name: "论文 PDF", exact: true }).click();
  await modal.getByRole("button", { name: "上传文件", exact: true }).click();
  const pdf = modal.getByRole("button", { name: "选择文件", exact: true });
  expect(await pdf.evaluate((element) => { const style = getComputedStyle(element); return [style.height, style.borderRadius, style.boxShadow, style.fontFamily]; })).toEqual(markdownStyle);
  expect((await new AxeBuilder({ page }).include(".bulk-import-card").analyze()).violations).toEqual([]);
  await page.screenshot({ path: "/tmp/zhiye-unified-upload-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "/tmp/zhiye-unified-upload-mobile.png" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "阅读外观", exact: true }).click();
  const select = await page.getByRole("combobox", { name: "字体", exact: true }).boundingBox();
  const numbers = page.locator(".reading-setting .reading-number");
  await expect(numbers).toHaveCount(4);
  for (const number of await numbers.all()) expect((await number.boundingBox())!.width).toBe(select!.width);
  const size = page.getByRole("spinbutton", { name: "字号", exact: true });
  await size.fill("16"); await size.focus();
  const box = (await size.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -100);
  await expect(size).toHaveValue("17");
  await expect(page.locator(".reading-text-preview")).toHaveCSS("font-size", "17px");
  await page.getByRole("button", { name: "深色外观", exact: true }).click();
  expect((await new AxeBuilder({ page }).include(".workspace-settings").analyze()).violations).toEqual([]);
  await page.screenshot({ path: "/tmp/zhiye-unified-settings-dark.png" });
  await page.getByRole("button", { name: "浅色外观", exact: true }).click();
  await page.getByRole("button", { name: "返回列表", exact: true }).click();
  await page.getByRole("button", { name: "智能助手", exact: true }).click();
  await page.getByRole("button", { name: "提问分析", exact: true }).click();
  await expect(page.getByRole("button", { name: "发送生成", exact: true })).toBeVisible();
  await expect(page.locator(".derived-panel").getByText("01 · GENERATE", { exact: true })).toHaveCount(0);
  expect((await new AxeBuilder({ page }).include(".derived-panel").analyze()).violations).toEqual([]);
  await page.screenshot({ path: "/tmp/zhiye-unified-ai-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "/tmp/zhiye-unified-ai-mobile.png" });
});


test("sidebar rows align left and composite controls keep a single focus surface", async ({ page, request }) => {
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const titles = [`短${Date.now()}`, `长标题${Date.now()}用于检查目录同层图标固定对齐和文本省略`];
  for (const title of titles) expect((await request.post("/api/documents", { headers, data: { title } })).ok()).toBe(true);
  await page.goto("/");
  for (const theme of ["light", "dark"] as const) {
    if (theme === "dark") await page.getByRole("button", { name: "深色外观", exact: true }).click();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const rows = titles.map((title) => page.locator(".root-contents").getByRole("button", { name: title, exact: true }));
      const icons = [];
      for (const row of rows) {
        const box = (await row.boundingBox())!;
        const icon = (await row.locator("svg").boundingBox())!;
        icons.push(icon.x - box.x);
        expect(icon.x - box.x).toBeLessThan(8);
        await row.hover();
        await expect(row).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await expect(row).toHaveCSS("box-shadow", "none");
        await row.click();
        if (width < 821) await page.getByRole("button", { name: "返回目录", exact: true }).click();
        await expect(row).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        expect((await row.locator("svg").boundingBox())!.x).toBe(icon.x);
      }
      expect(icons[0]).toBe(icons[1]);
      const more = page.locator(".root-contents").getByRole("button", { name: `更多操作：${titles[0]}`, exact: true });
      await more.hover();
      await expect(more).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(more).toHaveCSS("box-shadow", "none");
      await rows[0].hover();
      await page.screenshot({ path: `/tmp/zhiye-sidebar-${theme}-${width}.png` });
      const searchTab = page.locator(".sidebar-category-toggle").getByRole("button", { name: "搜索", exact: true });
      await searchTab.hover();
      await expect(searchTab).toHaveCSS("box-shadow", "none");
      await expect(searchTab).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await searchTab.click();
      const input = page.getByRole("searchbox", { name: "搜索文档", exact: true });
      await expect(input).toBeFocused();
      await expect(input).toHaveCSS("outline-style", "none");
      const tray = page.locator(".library-search-input");
      await expect.poll(() => tray.evaluate((element) => { const probe = document.createElement("span"); probe.style.color = "var(--vermilion)"; element.append(probe); const accent = getComputedStyle(probe).color; probe.remove(); return getComputedStyle(element).borderTopColor === accent; })).toBe(true);
      await page.screenshot({ path: `/tmp/zhiye-search-${theme}-${width}.png` });
      await page.keyboard.press("Tab");
      const caseButton = page.getByRole("button", { name: "区分大小写", exact: true });
      await expect(caseButton).toBeFocused();
      await expect(caseButton).toHaveCSS("outline-style", "solid");
      await page.locator(".sidebar-category-toggle").getByRole("button", { name: "全部资料", exact: true }).click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  await page.emulateMedia({ forcedColors: "active" });
  await page.locator(".sidebar-category-toggle").getByRole("button", { name: "搜索", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "搜索文档", exact: true })).toHaveCSS("outline-style", "none");
  await expect(page.locator(".library-search-input")).toHaveCSS("outline-style", "solid");
  await expect(page.locator(".library-search-input")).toHaveCSS("outline-width", "2px");
});


test("flat controls reserve material depth for interaction and directory menus share one surface", async ({ page, request }) => {
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `平面菜单${Date.now()}`;
  expect((await request.post("/api/documents", { headers, data: { title } })).ok()).toBe(true);
  await page.goto("/");
  for (const theme of ["light", "dark"]) {
    if (theme === "dark") await page.getByRole("button", { name: "深色外观", exact: true }).click();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      if (width === 390 && !await page.locator("#library-panel").isVisible()) await page.getByRole("button", { name: "资料库", exact: true }).click();
      await expect(page.locator(".sidebar-category-toggle")).toHaveCSS("box-shadow", "none");
      await expect(page.locator(".sidebar-category-toggle .ui-segmented-surface")).toHaveCSS("box-shadow", "none");
      const trigger = page.getByRole("button", { name: `更多操作：${title}`, exact: true });
      await trigger.click();
      const menu = page.getByRole("dialog", { name: `操作：${title}`, exact: true });
      await expect(menu).toHaveCSS("box-shadow", "none");
      for (const button of await menu.getByRole("button").all()) await expect(button).toHaveCSS("box-shadow", "none");
      const move = menu.getByRole("button", { name: "移动资料", exact: true });
      await expect(move).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(move).toHaveCSS("font-weight", "500");
      await move.hover();
      await expect(move).toHaveCSS("box-shadow", "none");
      await page.screenshot({ path: `/tmp/zhiye-flat-menu-${theme}-${width}.png` });
      await page.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  await page.getByRole("button", { name: "导入", exact: true }).click();
  const upload = page.getByRole("dialog", { name: "导入", exact: true });
  await upload.getByRole("button", { name: "Markdown", exact: true }).click();
  const file = upload.getByRole("button", { name: "选择文件", exact: true });
  await expect(file).toHaveCSS("box-shadow", "none");
  await file.hover();
  await expect.poll(() => file.evaluate((element) => getComputedStyle(element).boxShadow)).not.toBe("none");
  await page.mouse.down();
  await expect.poll(() => file.evaluate((element) => getComputedStyle(element).boxShadow)).toContain("inset");
  // Cancel the pointer activation so this visual check does not open a file chooser.
  await page.mouse.move(1, 1);
  await page.mouse.up();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "快捷查找", exact: true }).click();
  const quick = page.getByRole("dialog", { name: "快捷查找", exact: true });
  await expect(quick.locator(".quick-actions-header > button, .quick-actions-header > svg")).toHaveCount(0);
  await page.screenshot({ path: "/tmp/zhiye-flat-quick-desktop.png" });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.screenshot({ path: "/tmp/zhiye-flat-quick-mobile.png" });
  await page.keyboard.press("Escape");
});


test("derived controls adapt to their inputs without a top gap and success expires as a toast", async ({ page, request }) => {
  const settingsResponse = await request.get("/api/settings/llm");
  const settings = await settingsResponse.json();
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": settingsResponse.headers()["x-zhiye-data-epoch"] };
  expect((await request.put("/api/settings/llm", { headers, data: { revision: settings.revision, enabled: true, target: "local", remote: settings.remote, local: settings.local } })).ok()).toBe(true);
  const title = `派生布局${Date.now()}`;
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  expect((await request.patch(`/api/documents/${document.id}`, { headers, data: { revision: 1, markdown: "# 生成布局\n\n测试摘要内容。" } })).ok()).toBe(true);
  await page.route("**/derived-results?*", async (route) => { const response = await route.fetch(); await route.fulfill({ json: { ...await response.json(), total: 31 } }); });
  let releasePoll!: () => void;
  let pollArrived!: () => void;
  const heldPoll = new Promise<void>((resolve) => { releasePoll = resolve; });
  const receivedPoll = new Promise<void>((resolve) => { pollArrived = resolve; });
  let firstPoll = true;
  await page.route("**/api/derived-tasks/*", async (route) => {
    if (route.request().method() !== "GET" || !firstPoll) return route.continue();
    firstPoll = false;
    const response = await route.fetch();
    const value = await response.json();
    pollArrived();
    await heldPoll;
    await route.fulfill({ json: { ...value, status: "succeeded" } });
  });
  await page.goto("/");
  await page.locator(".root-contents").getByRole("button", { name: title, exact: true }).click();
  await page.getByRole("button", { name: "智能助手", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "智能助手", exact: true });
  await expect(panel.getByText("选择生成内容", { exact: true })).toHaveCount(0);
  for (const theme of ["light", "dark"]) {
    if (theme === "dark") await page.getByRole("button", { name: "深色外观", exact: true }).click();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      for (const type of ["内容摘要", "文章提纲", "关键词", "翻译"]) {
        await panel.getByRole("button", { name: type, exact: true }).click();
        const tabs = (await panel.locator(".ui-segmented").boundingBox())!;
        const get = (await panel.getByRole("button", { name: "开始生成", exact: true }).boundingBox())!;
        const readingTop = (await page.locator(".cloud-reader").boundingBox())!.y;
        expect(Math.abs((await panel.boundingBox())!.y - readingTop)).toBeLessThanOrEqual(1);
        if (type === "翻译") {
          expect(Math.abs(tabs.x + tabs.width - get.x - get.width)).toBeLessThanOrEqual(1);
          expect(get.y).toBeGreaterThanOrEqual(tabs.y + tabs.height);
        } else if (width > 580) {
          expect(Math.abs(get.y - tabs.y)).toBeLessThanOrEqual(1);
          expect(Math.abs(get.height - tabs.height)).toBeLessThanOrEqual(1);
          expect(get.x).toBeGreaterThan(tabs.x + tabs.width);
        } else {
          expect(get.y).toBeGreaterThanOrEqual(tabs.y + tabs.height);
          expect(Math.abs(get.x - tabs.x)).toBeLessThanOrEqual(1);
          expect(Math.abs(get.width - tabs.width)).toBeLessThanOrEqual(1);
        }
        if (type === "内容摘要") await page.screenshot({ path: `/tmp/zhiye-derived-inline-${theme}-${width}.png` });
        if (type === "翻译") await page.screenshot({ path: `/tmp/zhiye-derived-translation-${width}.png` });
      }
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await panel.getByRole("button", { name: "内容摘要", exact: true }).click();
  await page.screenshot({ path: "/tmp/zhiye-derived-fullwidth.png" });
  await panel.getByRole("button", { name: "开始生成", exact: true }).click();
  await receivedPoll;
  await panel.getByRole("navigation", { name: "生成记录分页" }).getByRole("button", { name: "下一页", exact: true }).click();
  await expect(panel.getByRole("navigation", { name: "生成记录分页" })).toContainText("2 / 2");
  const toast = page.locator(".ui-toast--success").filter({ hasText: "摘要已生成" });
  await expect(toast).toHaveCount(1, { timeout: 12_000 });
  const retiredResponse = page.waitForResponse((response) => response.url().includes("/api/derived-tasks/"));
  releasePoll();
  await (await retiredResponse).finished();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(toast).toHaveCount(1);
  await expect(panel.locator(".derived-message")).toHaveCount(0);
  await expect(toast).toHaveCount(0, { timeout: 6_000 });
  await panel.getByRole("button", { name: "开始生成", exact: true }).click();
  await expect(toast).toHaveCount(1);
  await expect(toast).toHaveCount(0, { timeout: 6_000 });
});

test("stale article summaries stay readable and keep generation details available", async ({ page, request, baseURL }) => {
  const listing = await request.get("/api/documents");
  const headers = { Origin: new URL(baseURL!).origin, "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `历史摘要${Date.now()}`;
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  await page.route(`**/api/documents/${document.id}/derived-results?*`, route => route.fulfill({ json: {
    page: 1, pageSize: 30, total: 1, items: [{
      id: "previous", documentId: document.id, type: "summary", model: "e2e", endpointId: "endpoint-local-example",
      promptVersion: "summary-v1", targetLanguage: null, inputHash: "previous", output: "这是一条旧版摘要。",
      durationMs: 1400, usage: null, sourceChars: 12, sentChars: 12, truncated: false, pinned: true, stale: true,
      createdAt: "2026-08-09T10:00:00Z",
    }],
  } }));
  await page.goto("/");
  await page.locator(".root-contents").getByRole("button", { name: title, exact: true }).click();
  await page.getByRole("button", { name: "智能助手", exact: true }).click();
  const card = page.locator(".derived-history > ol > li").filter({ hasText: "正文已改" });
  await expect(card).toContainText("这是一条旧版摘要。");
  await expect(card.getByText(/endpoint-local-example/)).toBeHidden();
  await card.locator("summary").press("Enter");
  await expect(card.getByText(/endpoint-local-example/)).toBeVisible();
  await expect(card.getByRole("button", { name: "取消固定" })).toBeEnabled();
  for (const theme of ["light", "dark"]) {
    if (theme === "dark") await page.getByRole("button", { name: "深色外观" }).click();
    await page.setViewportSize({ width: 320, height: 844 });
    expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    expect((await new AxeBuilder({ page }).include(".derived-history").withRules(["color-contrast"]).analyze()).violations).toEqual([]);
  }
  await page.getByRole("button", { name: "关闭助手" }).click();
  const pinned = page.getByRole("region", { name: "固定摘要" });
  await expect(pinned).toContainText("这是一条旧版摘要。");
  await page.getByRole("button", { name: "浅色外观" }).click();
  expect((await new AxeBuilder({ page }).include(".derived-pinned").withRules(["color-contrast"]).analyze()).violations).toEqual([]);
});

for (const theme of ["default", "paper-ink"]) test(`trashed web articles are read-only and recover in ${theme}`, async ({ page, request, baseURL }) => {
  await page.addInitScript(value => localStorage.setItem("zhiye.interfaceTheme", value), theme);
  const listing = await request.get("/api/documents");
  const headers = { Origin: new URL(baseURL!).origin, "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `回收站文章 ${Date.now()}`;
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  const path = `/api/documents/${document.id}`;
  const markdown = "## 旧笔记\n\n恢复后仍可阅读的正文。";
  const saved = await (await request.patch(path, { headers, data: { revision: document.revision, markdown } })).json();
  const deleted = await (await request.delete(path, { headers, data: { revision: saved.revision } })).json();
  expect(deleted.deletedAt).toBeTruthy();
  const progress: string[] = [];
  page.on("request", req => { if (req.url().includes(document.id) && req.url().includes("/progress")) progress.push(req.url()); });
  await page.goto("/");
  await page.getByRole("button", { name: "回收站", exact: true }).click();
  await page.locator(".directory-document-row").getByRole("button", { name: title, exact: true }).click();
  const preview = page.getByRole("region", { name: "回收站文档预览" });
  await expect(preview).toContainText("恢复后仍可阅读的正文。");
  if (theme === "default") await page.getByRole("button", { name: "展开侧栏" }).click();
  const sidebar = page.getByRole("complementary", { name: "右侧功能区" });
  await expect(sidebar.getByRole("navigation", { name: "阅读功能" })).toHaveCount(0);
  const heading = sidebar.getByRole("button", { name: "旧笔记" });
  await heading.click();
  await expect(heading).toHaveAttribute("aria-current", "location");
  await expect(page.getByRole("button", { name: "编辑", exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Markdown 编辑器")).toHaveCount(0);
  await page.route(`**${path}/restore`, route => route.fulfill({ status: 503, json: { error: { code: "REQUEST_FAILED" } } }), { times: 1 });
  const restore = preview.getByRole("button", { name: "恢复资料" });
  await restore.click();
  await expect(preview.getByRole("alert")).toBeVisible();
  expect((await (await request.get(path)).json()).deletedAt).toBeTruthy();
  expect(progress).toEqual([]);
  const response = page.waitForResponse(res => new URL(res.url()).pathname === path + "/restore" && res.ok());
  await restore.click();
  expect((await response).request().postDataJSON()).toEqual({ revision: deleted.revision });
  await expect(preview).toHaveCount(0);
  await expect(page.getByRole("button", { name: "编辑", exact: true })).toBeEnabled();
  expect(await (await request.get(path)).json()).toMatchObject({ title, markdown, deletedAt: null });
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await expect(page.getByLabel("Markdown 编辑器")).toBeEditable();
});

test("trashed web papers require restoration before processing", async ({ page, request, baseURL }) => {
  const listing = await request.get("/api/documents");
  const headers = { Origin: new URL(baseURL!).origin, "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const marker = Date.now();
  const uploaded = await request.post("/api/papers/upload", {
    headers: { ...headers, "Content-Type": "application/pdf", "X-Filename": `paper-${marker}.pdf` },
    data: Buffer.from(`%PDF-1.7\nTest ${marker}\n`),
  });
  const { paper } = await uploaded.json();
  const path = `/api/documents/${paper.id}`;
  const original = await (await request.get(path)).json();
  const deleted = await (await request.delete(path, { headers, data: { revision: original.revision } })).json();
  expect(deleted.deletedAt).toBeTruthy();
  await page.goto("/");
  await page.getByRole("button", { name: "回收站", exact: true }).click();
  await page.locator(".directory-document-row").getByRole("button", { name: original.title, exact: true }).click();
  const preview = page.getByRole("region", { name: "回收站文档预览" });
  await expect(preview).toContainText(original.title);
  await expect(page.getByRole("button", { name: /开始处理|重新处理|编辑译文/ })).toHaveCount(0);
  await preview.getByRole("button", { name: "恢复资料" }).click();
  await expect(page.getByRole("button", { name: "开始处理" })).toBeEnabled();
  expect(await (await request.get(path)).json()).toMatchObject({ id: original.id, deletedAt: null });
  await page.getByRole("button", { name: "更多操作：" + original.title, exact: true }).click();
  await page.getByRole("dialog", { name: "操作：" + original.title }).getByRole("button", { name: "删除资料" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "删除资料" }).click();
  await expect(preview).toContainText(original.title);
  await expect(page.getByRole("button", { name: "开始处理" })).toHaveCount(0);
  await preview.getByRole("button", { name: "恢复资料" }).click();
  await expect(page.getByRole("button", { name: "开始处理" })).toBeEnabled();
});
