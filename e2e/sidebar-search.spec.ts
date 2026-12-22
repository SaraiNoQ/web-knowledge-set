import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/health", (route) => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.route("**/api/settings/appearance", (route) => route.fulfill({ json: { immersiveMode: route.request().method() === "GET" ? false : route.request().postDataJSON().immersiveMode } }));
});

async function seed(request: APIRequestContext, title: string, markdown: string, favorite = false) {
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const created = await request.post("/api/documents", { headers, data: { title } });
  expect(created.ok()).toBe(true);
  const { document } = await created.json();
  const patched = await request.patch(`/api/documents/${document.id}`, { headers, data: { markdown, favorite, revision: document.revision } });
  expect(patched.ok()).toBe(true);
  return patched.json();
}

async function chooseSearchOption(page: Page, name: string, option: string) {
  await page.locator(".library-search").getByRole("combobox", { name, exact: true }).click();
  await expect(page.getByRole("listbox", { name, exact: true })).toBeVisible();
  await page.getByRole("option", { name: option, exact: true }).click();
}

async function search(page: Page, query: string) {
  await page.getByLabel("目录分类", { exact: true }).getByRole("button", { name: "搜索", exact: true }).click();
  await page.getByRole("searchbox", { name: "搜索文档", exact: true }).fill(query);
  return page.locator(".library-search");
}

function result(id: string, title: string, matches: string[] = []) {
  return { id, title, kind: "article", sourceUrl: "", finalUrl: null, canonicalUrl: null, author: null, status: "ready", warning: null, errorCode: null, errorMessage: null, tags: [], collections: [], folderId: null, favorite: false, archivedAt: null, revision: 1, deletedAt: null, createdAt: "2026-10-05T00:00:00.000Z", updatedAt: "2026-10-05T00:00:00.000Z", searchMatches: matches };
}

test("directory categories align with article tabs and reuse existing views", async ({ page, request }) => {
  const document = await seed(request, "顶部分类验收文章", "顶部分类验收正文", true);
  await page.goto("/");
  const categories = page.getByLabel("目录分类", { exact: true });
  await expect(categories.getByRole("group", { name: "目录视图切换", exact: true }).getByRole("button")).toHaveCount(5);
  await expect(categories.getByRole("button", { name: "收起资料目录", exact: true })).toBeVisible();
  await expect(categories.getByRole("button", { name: "全部资料", exact: true })).toHaveAttribute("aria-pressed", "true");
  for (const immersive of [false, true]) {
    if (immersive) await page.getByRole("button", { name: "全屏", exact: true }).click();
    const header = await categories.boundingBox();
    const articleTabs = await page.locator(".document-tabbar").boundingBox();
    expect(header!.height).toBe(42);
    expect(header!.y).toBe(articleTabs!.y);
    expect(header!.height).toBe(articleTabs!.height);
    if (immersive) await page.getByRole("button", { name: "退出全屏", exact: true }).click();
  }
  await categories.getByRole("button", { name: "收藏", exact: true }).click();
  await expect(page.locator(".directory-document-row").getByRole("button", { name: document.title, exact: true })).toBeVisible();
  await expect(categories.getByRole("button", { name: "收藏", exact: true })).toHaveAttribute("aria-pressed", "true");
  for (const [name, field, value] of [["论文", "kind", "paper"], ["回收站", "trash", "only"]]) {
    const queried = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return url.pathname === "/api/documents" && url.searchParams.get(field) === value;
    });
    await categories.getByRole("button", { name, exact: true }).click();
    await queried;
    await expect(categories.getByRole("button", { name, exact: true })).toHaveAttribute("aria-pressed", "true");
  }
  await categories.getByRole("button", { name: "全部资料", exact: true }).click();
  await expect(page.locator(".directory-document-row").getByRole("button", { name: document.title, exact: true })).toBeVisible();
});

test("search opens body matches and category changes protect unsaved edits", async ({ page, request }) => {
  const document = await seed(request, "联邦搜索验收", "第一段正文。\n\n唯一检索词：联邦原型分析。");
  await page.goto("/");
  const panel = await search(page, "联邦原型");
  await expect(panel.locator(".library-search-result-title")).toHaveText(document.title);
  await expect(panel.locator("mark")).toContainText(["联邦原型"]);
  await panel.locator(".library-search-snippets button").first().click();
  await expect(page.getByRole("navigation", { name: "已打开的文章" }).getByRole("button", { name: document.title, exact: true })).toBeVisible();
  await page.getByLabel("目录分类", { exact: true }).getByRole("button", { name: "搜索", exact: true }).click();
  await expect(page.getByRole("button", { name: /^修改标题：/u })).toHaveAttribute("title", document.title);
  await page.getByLabel("目录分类", { exact: true }).getByRole("button", { name: "全部资料", exact: true }).click();
  await page.getByLabel("目录分类", { exact: true }).getByRole("button", { name: "搜索", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "搜索文档", exact: true })).toHaveValue("联邦原型");
  await expect(panel.locator(".library-search-result-title")).toHaveText(document.title);
  await panel.locator(".library-search-result-title").click();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Markdown 编辑器" });
  await editor.fill("分类切换前尚未保存的正文");
  await page.getByLabel("目录分类", { exact: true }).getByRole("button", { name: "收藏", exact: true }).click();
  await page.getByRole("alertdialog", { name: "存在未保存修改" }).getByRole("button", { name: "取消", exact: true }).click();
  await expect(editor).toHaveText("分类切换前尚未保存的正文");
  await expect(page.getByLabel("目录分类", { exact: true }).getByRole("button", { name: "搜索", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("quick actions search, open results, create named articles, and protect drafts", async ({ page, request }) => {
  const suffix = Date.now();
  const searchTerm = `QuickPaletteBody${suffix}`;
  const document = await seed(request, `快捷面板搜索结果${suffix}`, `${searchTerm} 命中正文。`, false);
  await page.goto("/");
  const railSearch = page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "快捷查找", exact: true });
  await railSearch.click();
  const dialog = page.getByRole("dialog", { name: "快捷查找", exact: true });
  const input = dialog.getByRole("combobox", { name: "搜索资料或输入文章标题", exact: true });
  await expect(input).toBeFocused();
  await input.fill(searchTerm);
  await expect(dialog.getByRole("option", { name: new RegExp(document.title) })).toBeVisible();
  await input.press("ArrowDown");
  await input.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "已打开的文章" }).getByRole("button", { name: document.title, exact: true })).toBeVisible();

  await railSearch.click();
  const currentInput = dialog.getByRole("combobox", { name: "搜索资料或输入文章标题", exact: true });
  await expect(dialog.getByRole("option", { name: /新建空白文章/ })).toBeVisible();
  await currentInput.fill(searchTerm);
  await expect(dialog.getByRole("option", { name: new RegExp(document.title) })).toBeVisible();
  await currentInput.fill(`${searchTerm} `);
  await expect(dialog.getByRole("option", { name: new RegExp(document.title) })).toBeVisible();
  await currentInput.press("Enter");
  await expect(dialog).toHaveCount(0);

  await railSearch.click();
  const createTitle = `快捷面板新建标题${suffix}`;
  await dialog.getByRole("combobox", { name: "搜索资料或输入文章标题", exact: true }).fill(createTitle);
  await expect(dialog.getByRole("option", { name: new RegExp(createTitle) })).toBeVisible();
  await dialog.getByRole("combobox", { name: "搜索资料或输入文章标题", exact: true }).press("Shift+Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^修改标题：/u })).toHaveAttribute("title", createTitle);

  await railSearch.click();
  const enterTitle = `回车创建的快捷文章${suffix}`;
  const enterInput = dialog.getByRole("combobox", { name: "搜索资料或输入文章标题", exact: true });
  await enterInput.fill(enterTitle);
  await expect(dialog.getByRole("option", { name: new RegExp(enterTitle) })).toBeVisible();
  await enterInput.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^修改标题：/u })).toHaveAttribute("title", enterTitle);

  await page.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Markdown 编辑器" });
  await editor.fill("创建前必须保护的未保存正文");
  await railSearch.click();
  const openInput = dialog.getByRole("combobox", { name: "搜索资料或输入文章标题", exact: true });
  await openInput.fill(searchTerm);
  await expect(dialog.getByRole("option", { name: new RegExp(document.title) })).toBeVisible();
  await openInput.press("Enter");
  const openDiscard = page.getByRole("alertdialog", { name: "存在未保存修改" });
  await expect(openDiscard).toBeVisible();
  await openDiscard.getByRole("button", { name: "取消", exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(openInput).toBeFocused();
  await expect(editor).toHaveText("创建前必须保护的未保存正文");

  const unsavedTitle = `不应创建的文章${suffix}`;
  const createInput = dialog.getByRole("combobox", { name: "搜索资料或输入文章标题", exact: true });
  await createInput.fill(unsavedTitle);
  await expect(dialog.getByRole("option", { name: new RegExp(unsavedTitle) })).toBeVisible();
  await createInput.press("Enter");
  const discard = page.getByRole("alertdialog", { name: "存在未保存修改" });
  await expect(discard).toBeVisible();
  await discard.getByRole("button", { name: "取消", exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(createInput).toHaveValue(unsavedTitle);
  await expect(createInput).toBeFocused();
  await expect(dialog.getByRole("alert")).toContainText("未保存内容和当前输入都已保留");
  await expect(editor).toHaveText("创建前必须保护的未保存正文");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^修改标题：/u })).toHaveAttribute("title", enterTitle);
  await expect(editor).toHaveText("创建前必须保护的未保存正文");
});

test("quick actions shortcuts open the centered panel and Escape restores focus", async ({ page }) => {
  await page.goto("/");
  const railSearch = page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "快捷查找", exact: true });
  await railSearch.click();
  const dialog = page.getByRole("dialog", { name: "快捷查找", exact: true });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(railSearch).toBeFocused();

  await page.keyboard.press("Control+k");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("quick actions keep their paper surface inside narrow dark viewports", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "深色外观", exact: true }).click();
  const railSearch = page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "快捷查找", exact: true });
  await railSearch.click();
  const dialog = page.getByRole("dialog", { name: "快捷查找", exact: true });
  await expect(dialog).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const panel = await dialog.locator(".quick-actions-panel").boundingBox();
    expect(panel).not.toBeNull();
    expect(panel!.x).toBeGreaterThanOrEqual(0);
    expect(panel!.x + panel!.width).toBeLessThanOrEqual(width);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("quick actions stay compact and accessible across themes, content, and search states", async ({ page }) => {
  let failOnce = true;
  let finishSearch!: () => void;
  const searchReady = new Promise<void>((resolve) => { finishSearch = resolve; });
  await page.route("**/api/documents?**", async (route) => {
    const query = new URL(route.request().url()).searchParams.get("q");
    if (!query) return route.continue();
    if (query === "失败状态" && failOnce) {
      failOnce = false;
      return route.fulfill({ status: 503, json: { error: { code: "INTERNAL_ERROR", message: "搜索暂不可用，请稍后重试。" } } });
    }
    await searchReady;
    return route.fulfill({ json: { items: Array.from({ length: 7 }, (_, index) => result(`visual-${index}`, `${index + 1} · 长标题与中英文混排 ${"检索体验 / Reading notes ".repeat(12)}`, ["用于检查命中片段的行高、层级与截断。".repeat(8)])), total: 9, page: 1, pageSize: 50 } });
  });
  await page.goto("/");
  await page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "快捷查找", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "快捷查找", exact: true });
  const panel = dialog.locator(".quick-actions-panel");
  const input = dialog.getByRole("combobox", { name: "搜索资料或输入文章标题", exact: true });
  await expect(panel.locator(".quick-actions-header > svg, .quick-actions-header > button")).toHaveCount(0);
  expect(await input.evaluate((element) => parseFloat(getComputedStyle(element).paddingLeft))).toBeGreaterThanOrEqual(12);
  const empty = await panel.boundingBox();
  expect(empty!.width).toBeLessThanOrEqual(640);
  expect(empty!.height).toBeLessThan(210);
  await panel.screenshot({ path: "test-results/quick-actions-light.png" });
  await input.fill("长标题检索");
  await expect(dialog.getByRole("status", { name: "正在搜索资料" })).toBeVisible();
  finishSearch();
  await expect(dialog.getByRole("option")).toHaveCount(7);
  await input.press("ArrowDown");
  await expect(dialog.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");
  await panel.screenshot({ path: "test-results/quick-actions-results.png" });
  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    for (const width of [1440, 800, 390, 320]) {
      await page.setViewportSize({ width, height: 700 });
      const bounds = await panel.boundingBox();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(700);
      expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      await expect(dialog.locator(".quick-actions-footer")).toBeInViewport();
      await input.press("End");
      for (let index = 0; index < 7; index++) {
        await input.press("ArrowDown");
        await expect(dialog.locator('[role="option"][aria-selected="true"]')).toBeInViewport();
      }
    }
    expect((await new AxeBuilder({ page }).include(".quick-actions-panel").analyze()).violations).toEqual([]);
    await panel.screenshot({ path: `test-results/quick-actions-${theme}-mobile.png` });
  }
  await input.fill("失败状态");
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(input).toBeFocused();
  await expect(dialog.getByRole("button", { name: "重新搜索" })).toBeVisible();
  await input.press("Enter");
  await expect(dialog.getByRole("option")).toHaveCount(7);
  await expect(input).toHaveValue("失败状态");
  await expect(input).toBeFocused();
  await input.fill("");
  await expect(dialog.getByRole("option", { name: /新建空白文章/ })).toBeVisible();
  await input.press("Tab");
  await expect(dialog.getByRole("option", { name: /新建空白文章/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("the map rail entry returns to the selected directory category", async ({ page, request }) => {
  const document = await seed(request, `地图返回收藏${Date.now()}`, "收藏状态应保留。", true);
  await page.goto("/");
  const categories = page.getByRole("navigation", { name: "目录分类" });
  await categories.getByRole("button", { name: "收藏", exact: true }).click();
  await expect(page.locator(".directory-document-row").getByRole("button", { name: document.title, exact: true })).toBeVisible();
  await page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "知识地图", exact: true }).click();
  await expect(page.getByRole("heading", { name: "知识地图", exact: true })).toBeVisible();
  await page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "资料库", exact: true }).click();
  await expect(categories.getByRole("button", { name: "收藏", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".directory-document-row").getByRole("button", { name: document.title, exact: true })).toBeVisible();
});

test("search keeps snippets as text and treats punctuation and multiple words literally", async ({ page, request }) => {
  const title = "SearchSafe Alpha [bracket]";
  await seed(request, title, '<img src=x onerror="window.__searchXss=true"> SearchSafe Alpha [bracket] 100%_marker');
  await seed(request, "SearchSafe Alpha distractor", "SearchSafe Alpha only");
  await page.goto("/");
  const panel = await search(page, "SearchSafe [bracket]");
  await expect(panel.locator(".library-search-result-title")).toHaveText(title);
  await expect(panel.locator(".library-search-snippets")).toContainText('<img src=x onerror="window.__searchXss=true">');
  await expect(panel.locator("img, script")).toHaveCount(0);
  expect(await page.evaluate(() => (window as typeof window & { __searchXss?: boolean }).__searchXss)).toBeUndefined();
  await page.getByRole("searchbox", { name: "搜索文档", exact: true }).fill("100%_marker");
  await expect(panel.locator(".library-search-result-title")).toHaveText(title);
  await expect(panel.locator("mark")).toContainText(["100%_marker"]);
});

test("search settings use actual fields and Aa distinguishes case", async ({ page, request }) => {
  const document = await seed(request, "SearchCASE 标题", "SearchCASE 正文 alpha", true);
  await page.goto("/");
  const panel = await search(page, "searchcase");
  await expect(panel.locator(".library-search-result-title")).toHaveText(document.title);
  await panel.getByRole("button", { name: "区分大小写", exact: true }).click();
  await expect(panel.getByText("没找到织片，试试换词或调整范围。", { exact: true })).toBeVisible();
  await page.getByRole("searchbox", { name: "搜索文档", exact: true }).fill("SearchCASE");
  await expect(panel.locator(".library-search-result-title")).toHaveText(document.title);
  await panel.getByRole("button", { name: "搜索设置", exact: true }).click();
  await chooseSearchOption(page, "搜索范围", "正文");
  await chooseSearchOption(page, "搜索资料类型", "文章");
  await panel.getByRole("checkbox", { name: "只看收藏", exact: true }).check();
  await expect(panel.locator(".library-search-result-title")).toHaveText(document.title);
  await page.getByRole("searchbox", { name: "搜索文档", exact: true }).fill("SearchCASE 标题");
  await expect(panel.getByText("没找到织片，试试换词或调整范围。", { exact: true })).toBeVisible();
  await chooseSearchOption(page, "搜索范围", "标题");
  await expect(panel.locator(".library-search-result-title")).toHaveText(document.title);
});

test("search supports paging, sorting, collapsing and more context", async ({ page }) => {
  const requests: URL[] = [];
  await page.route("**/api/documents?**", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("q") !== "PagingMatch") return route.continue();
    requests.push(url);
    const currentPage = Number(url.searchParams.get("page") || 1);
    await route.fulfill({ json: { items: [result(`page-${currentPage}`, `PagingMatch 文档 ${currentPage}`, Array.from({ length: 5 }, (_, index) => `PagingMatch 第 ${index + 1} 个上下文`))], total: 21, page: currentPage, pageSize: 20 } });
  });
  await page.goto("/");
  const panel = await search(page, "PagingMatch");
  await expect(panel.locator(".library-search-snippets button")).toHaveCount(2);
  await panel.getByRole("button", { name: "下一页", exact: true }).click();
  await expect(panel.locator(".library-search-result-title")).toHaveText("PagingMatch 文档 2");
  await chooseSearchOption(page, "搜索结果排序", "标题排序");
  await expect(panel.locator(".library-search-result-title")).toHaveText("PagingMatch 文档 1");
  await expect.poll(() => requests.at(-1)?.searchParams.get("sort")).toBe("title");
  await panel.getByRole("button", { name: "搜索设置", exact: true }).click();
  await panel.getByRole("switch", { name: "更多原文", exact: true }).check();
  await expect(panel.locator(".library-search-snippets button")).toHaveCount(5);
  await panel.getByRole("switch", { name: "收起片段", exact: true }).check();
  await expect(panel.locator(".library-search-snippets")).toHaveCount(0);
  await panel.getByRole("button", { name: "展开 PagingMatch 文档 1 的搜索结果", exact: true }).click();
  await expect(panel.locator(".library-search-snippets button")).toHaveCount(5);
});

test("late search responses cannot overwrite newer results and history can be cleared", async ({ page }) => {
  let releaseOld!: () => void;
  const oldResponse = new Promise<void>((resolve) => { releaseOld = resolve; });
  let oldStarted = false;
  let oldFinished = false;
  await page.route("**/api/documents?**", async (route) => {
    const query = new URL(route.request().url()).searchParams.get("q");
    if (query !== "StaleOld" && query !== "FreshNew") return route.continue();
    if (query === "StaleOld") { oldStarted = true; await oldResponse; }
    await route.fulfill({ json: { items: [result(query, `${query} 文档`, [`${query} 正文`])], total: 1, page: 1, pageSize: 20 } }).catch(() => undefined);
    if (query === "StaleOld") oldFinished = true;
  });
  await page.goto("/");
  const panel = await search(page, "StaleOld");
  await expect.poll(() => oldStarted).toBe(true);
  await page.getByRole("searchbox", { name: "搜索文档", exact: true }).fill("FreshNew");
  await expect(panel.locator(".library-search-result-title")).toHaveText("FreshNew 文档");
  releaseOld();
  await expect.poll(() => oldFinished).toBe(true);
  await expect(panel.locator(".library-search-result-title")).toHaveText("FreshNew 文档");
  await panel.getByRole("button", { name: "清空输入", exact: true }).click();
  await expect(panel.getByRole("button", { name: "FreshNew", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "StaleOld", exact: true })).toHaveCount(0);
  await panel.getByRole("button", { name: "FreshNew", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "搜索文档", exact: true })).toHaveValue("FreshNew");
  await expect(panel.locator(".library-search-result-title")).toHaveText("FreshNew 文档");
  await panel.getByRole("button", { name: "清空输入", exact: true }).click();
  await panel.getByRole("button", { name: "清除记录", exact: true }).click();
  await expect(panel.getByText("最近搜索", { exact: true })).toHaveCount(0);
});

test("search categories and controls fit mobile dark mode", async ({ page }) => {
  await page.goto("/");
  await search(page, "");
  await page.getByRole("button", { name: "深色外观", exact: true }).click();
  await page.locator(".library-search").getByRole("button", { name: "搜索设置", exact: true }).click();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.getByLabel("目录分类", { exact: true }).getByRole("button", { name: "搜索", exact: true })).toBeVisible();
    await expect(page.getByRole("searchbox", { name: "搜索文档", exact: true })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});

test("mobile rail opens quick actions without leaving the current search or reader", async ({ page, request }) => {
  const document = await seed(request, "手机搜索返回验收", "MobileReturnToken 正文用于验证手机搜索返回。");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "资料库", exact: true }).click();
  const panel = await search(page, "MobileReturnToken");
  const resultTitle = panel.locator(".library-search-result-title");
  await expect(resultTitle).toHaveText(document.title);
  await resultTitle.click();
  await expect(page.getByRole("button", { name: /^修改标题：/u })).toHaveText(document.title);
  await expect(panel).toBeHidden();
  const railSearch = page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "快捷查找", exact: true });
  await railSearch.click();
  const quickActions = page.getByRole("dialog", { name: "快捷查找", exact: true });
  await expect(quickActions).toBeVisible();
  await expect(panel).toBeHidden();
  await expect(quickActions.getByRole("combobox", { name: "搜索资料或输入文章标题", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(quickActions).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^修改标题：/u })).toHaveAttribute("title", document.title);
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Markdown 编辑器" });
  await editor.fill("手机搜索返回之前尚未保存的正文");
  await railSearch.click();
  await expect(quickActions).toBeVisible();
  await expect(page.getByRole("alertdialog", { name: "存在未保存修改" })).toHaveCount(0);
  await expect(editor).toHaveText("手机搜索返回之前尚未保存的正文");
  await page.keyboard.press("Escape");
  await expect(quickActions).toHaveCount(0);
  await expect(editor).toHaveText("手机搜索返回之前尚未保存的正文");
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("directory scroll leaves the category bar fixed and has no duplicate search filters", async ({ page }) => {
  await page.route("**/api/documents?**", (route) => route.fulfill({ json: {
    items: Array.from({ length: 60 }, (_, index) => result(`scroll-${index}`, `滚动验收文档 ${index + 1}`)),
    total: 60, page: 1, pageSize: 100,
  } }));
  await page.goto("/");
  const library = page.getByRole("complementary", { name: "知识列表" });
  const categories = page.getByRole("navigation", { name: "目录分类" });
  await expect(library.getByRole("searchbox")).toHaveCount(0);
  await expect(library.getByRole("combobox", { name: "搜索范围", exact: true })).toHaveCount(0);
  await expect(library.getByText("搜索范围", { exact: true })).toHaveCount(0);
  await expect(library.getByRole("button", { name: "滚动验收文档 60", exact: true })).toBeAttached();
  const region = library.locator(".sidebar-scroll-region");
  await region.hover();
  // Hover can scroll the containing page into view; compare only the wheel's
  // effect after that positioning has completed.
  const barBefore = (await categories.boundingBox())!;
  const regionBefore = (await region.boundingBox())!;
  expect(regionBefore.y).toBeGreaterThanOrEqual(barBefore.y + barBefore.height);
  await page.mouse.wheel(0, 2000);
  await expect.poll(() => region.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect.poll(() => library.evaluate((element) => element.scrollTop)).toBe(0);
  const barAfter = (await categories.boundingBox())!;
  expect(barAfter.y).toBe(barBefore.y);
  expect(barAfter.height).toBe(barBefore.height);
  await region.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(library.getByRole("button", { name: "滚动验收文档 60", exact: true })).toBeInViewport();
});

test("search input and custom field menus reuse the existing compact controls", async ({ page, request }) => {
  const document = await seed(request, "控件样式验收", "CustomSelectToken 正文");
  await page.goto("/");
  const panel = await search(page, "CustomSelectToken");
  await expect(panel.locator(".library-search-input")).toHaveCSS("border-radius", "4px");
  expect((await panel.getByRole("button", { name: "清空输入", exact: true }).locator("svg").boundingBox())!.width).toBeGreaterThanOrEqual(16);
  const settingsButton = panel.getByRole("button", { name: "搜索设置", exact: true });
  expect((await settingsButton.locator("svg").boundingBox())!.width).toBeGreaterThanOrEqual(18);
  await panel.screenshot({ path: "/tmp/zhiye-reader-search-settings.png" });
  await settingsButton.click();
  const scope = panel.getByRole("combobox", { name: "搜索范围", exact: true });
  await scope.click();
  const menu = page.getByRole("listbox", { name: "搜索范围", exact: true });
  await expect(menu).toHaveClass(/ui-select-menu/u);
  await page.getByRole("option", { name: "正文", exact: true }).click();
  await expect(menu).toHaveCount(0);
  await expect(scope).toContainText("正文");
  await expect(panel.locator(".library-search-result-title")).toHaveText(document.title);
  await chooseSearchOption(page, "搜索范围", "标题");
  await expect(panel.getByText("没找到织片，试试换词或调整范围。", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "清除筛选" }).click();
  await expect(scope).toContainText("全部内容");
  await expect(panel.getByRole("searchbox")).toBeFocused();
  await expect(panel.locator(".library-search-result-title")).toHaveText(document.title);
  await chooseSearchOption(page, "搜索范围", "正文");
  await expect(panel.locator(".library-search-result-title")).toHaveText(document.title);
});


test("search explains source scope only when selected", async ({ page }) => {
  await page.goto("/");
  const panel = await search(page, "");
  await expect(panel.getByRole("heading", { name: "搜索选项", exact: true })).toHaveCount(0);
  const help = panel.getByText("查找链接、作者和来源备注。", { exact: true });
  await expect(help).toHaveCount(0);
  await panel.getByRole("button", { name: "搜索设置", exact: true }).click();
  await chooseSearchOption(page, "搜索范围", "来源信息");
  await expect(help).toBeVisible();
  await expect(panel.getByRole("combobox", { name: "搜索范围", exact: true })).toHaveAccessibleDescription(/查找链接、作者和来源备注。/);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(help).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await chooseSearchOption(page, "搜索范围", "标题");
  await expect(help).toHaveCount(0);
});


test("paper ink keeps the active article close button reachable and the home editor unobstructed on resize", async ({ page, request }) => {
  await page.addInitScript(() => localStorage.setItem("zhiye.interfaceTheme", "paper-ink"));
  const title = "窄屏关闭验证" + Date.now();
  await seed(request, title, "文章正文");
  await page.goto("/");
  const row = page.locator(".directory-title").filter({ hasText: title });
  await row.hover();
  const detail = page.getByRole("tooltip");
  await expect(detail).toContainText(title);
  await expect(detail).not.toContainText("zhiye://");
  const more = page.getByRole("button", { name: `更多操作：${title}`, exact: true });
  const trigger = (await more.boundingBox())!;
  expect((await detail.boundingBox())!.x).toBeGreaterThan(trigger.x + trigger.width);
  await row.click();
  const tabs = page.getByRole("navigation", { name: "已打开的文章" });
  const close = tabs.getByRole("button", { name: "关闭文章：" + title });
  await expect(close).toBeVisible();
  for (const width of [320, 390, 414]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(close).toBeInViewport({ ratio: 1 });
  }
  await close.click();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: "我的收藏" }).click();
  await page.getByRole("button", { name: "布置首页" }).click();
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(page.locator("#library-panel")).toBeHidden();
  await page.getByRole("textbox", { name: "搜索首页候选文章" }).fill(title);
  await expect(page.locator(".home-article-select strong")).toHaveText([title]);
});

test("quick and sidebar search present plain excerpts and keep literal asset searches", async ({ page }) => {
  const hash = "3a7f".repeat(16);
  const title = "山居笔记";
  await page.route("**/api/documents?**", route => {
    const query = new URL(route.request().url()).searchParams.get("q");
    if (!query) return route.continue();
    const item = result("plain-excerpt", title, [`## ${title}\n\n![松林](zhiye://asset/${hash}) 清晨在山中阅读。`]);
    return route.fulfill({ json: { items: [item], page: 1, pageSize: 50, total: 1 } });
  });
  await page.goto("/");
  const sidebar = await search(page, "阅读");
  await expect(sidebar.locator(".library-search-snippets")).toHaveText("松林 清晨在山中阅读。");
  await page.getByRole("button", { name: "快捷查找", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "快捷查找" });
  await panel.getByRole("combobox").fill("阅读");
  await expect(panel.locator(".quick-actions-result-copy small")).toHaveText("松林 清晨在山中阅读。");
  await expect(panel.locator("mark")).toHaveText("阅读");
  await panel.getByRole("combobox").fill(hash);
  await expect(panel.locator("mark")).toHaveText(hash);
});

test("paper ink search cycles sort modes and shows readable matches and history", async ({ page, request }, info) => {
  await page.addInitScript(() => localStorage.setItem("zhiye.interfaceTheme", "paper-ink"));
  const hash = "3a7f".repeat(16);
  const keyword = `ZHIYE${String(Date.now()).replace(/\d/g, digit => 'GHIJKLMNOP'[Number(digit)])}`;
  const title = `${keyword} 只打草稿，定稿还得设计师来`;
  await seed(request, title, `![插图](zhiye://asset/${hash})\n\n让 ${keyword} 做个开关、做个按钮，出来的只是草稿。真正定稿时，还要判断每个状态是否清楚。`);
  await seed(request, "设计笔记：从草稿到成品", `用 ${keyword} 做第一版，再把时间留给排版与交互。`);
  await page.goto("/");
  await page.getByRole("button", { name: "高级搜索", exact: true }).click();
  const panel = page.getByRole("region", { name: "搜索文档" });
  const input = panel.getByRole("searchbox");
  await panel.getByRole("button", { name: "区分大小写" }).click();
  await input.fill("草稿");
  await expect(panel.locator(".library-search-result").filter({ has: page.getByRole("button", { name: title, exact: true }) })).toBeVisible();
  await input.fill(keyword);
  await expect(panel.locator(".library-search-result")).toHaveCount(2);
  await expect(input).toHaveCSS("outline-style", "none");
  await expect(panel.locator(".library-search-input")).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
  const sort = panel.getByRole("button", { name: /^搜索结果排序/ });
  const icons = new Set<string>();
  await sort.hover();
  await expect(page.getByRole("tooltip")).toContainText("最近修改");
  await page.mouse.move(0, 0);
  await sort.focus();
  await expect(page.getByRole("tooltip")).toBeVisible();
  for (const [value, label] of [["created","最近添加"], ["title","标题排序"], ["updated","最近修改"]]) {
    icons.add(await sort.locator("svg").innerHTML());
    const changed = page.waitForRequest(req => {
      const url = new URL(req.url());
      return url.pathname === "/api/documents" && url.searchParams.get("q") === keyword && url.searchParams.get("sort") === value;
    });
    await sort.press("Enter");
    await changed;
    await expect(sort).toHaveAccessibleName("搜索结果排序：" + label);
    await expect(page.getByRole("tooltip")).toContainText(label);
  }
  expect(icons.size).toBe(3);
  await sort.press("Escape");
  const item = panel.locator(".library-search-result").filter({ has: page.getByRole("button", { name: title, exact: true }) });
  await expect(item.locator(".library-search-snippets")).toContainText(`让 ${keyword} 做个开关`);
  await expect(item.locator(".library-search-snippets")).not.toContainText("3a7f");
  await item.getByRole("button", { name: /^折叠/ }).click();
  await expect(item.locator(".library-search-snippets")).toHaveCount(0);
  await item.getByRole("button", { name: /^展开/ }).click();
  await page.mouse.move(0, 0);
  await page.locator(".sidebar-search-host").screenshot({ path: info.outputPath("search-light.png") });
  await page.getByRole("button", { name: "深色外观", exact: true }).click();
  await page.locator(".sidebar-search-host").screenshot({ path: info.outputPath("search-dark.png") });
  await panel.getByRole("button", { name: "清空输入" }).click();
  const recent = panel.getByRole("button", { name: keyword, exact: true });
  const rowBounds = (await recent.boundingBox())!;
  const iconBounds = (await recent.locator("svg").boundingBox())!;
  expect(iconBounds.x - rowBounds.x).toBeLessThan(12);
  await expect(recent).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await page.locator(".sidebar-search-host").screenshot({ path: info.outputPath("search-history.png") });
  await recent.click();
  await expect(input).toHaveValue(keyword);
});

test("paper ink topbar opens notes, quick search, research and a full-width map", async ({ page }, info) => {
  await page.addInitScript(() => localStorage.setItem("zhiye.interfaceTheme", "paper-ink"));
  await page.goto("/");
  const toolbar = page.locator(".ink-topbar");
  const library = page.getByRole("complementary", { name: "知识列表" });
  const directory = toolbar.getByRole("button", { name: "切换资料目录" });
  const map = toolbar.getByRole("button", { name: "知识地图", exact: true });
  const research = toolbar.getByRole("button", { name: "研究", exact: true });
  const shortcuts = library.locator(".ink-brand-actions");
  const search = shortcuts.getByRole("button", { name: "快捷查找", exact: true });
  await expect(library.getByRole("button", { name: /^(搜索|知识地图|研究|新建笔记)$/u })).toHaveCount(0);

  await search.click();
  const dialog = page.getByRole("dialog", { name: "快捷查找", exact: true });
  await expect(dialog.getByRole("combobox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(library.getByRole("button", { name: "高级搜索", exact: true })).toBeVisible();
  const note = toolbar.getByRole("button", { name: "新建笔记", exact: true });
  const created = page.waitForResponse(response => new URL(response.url()).pathname === "/api/documents" && response.request().method() === "POST");
  await note.click();
  expect((await created).ok()).toBe(true);
  await expect(page.locator(".ink-article-head h1")).toHaveText("未命名文章");

  await page.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Markdown 编辑器" });
  await editor.fill("测试地图入口的未保存正文");
  await map.click();
  const discard = page.getByRole("alertdialog", { name: "存在未保存修改" });
  await discard.getByRole("button", { name: "取消", exact: true }).click();
  await expect(editor).toHaveText("测试地图入口的未保存正文");
  await expect(directory).toHaveAttribute("aria-expanded", "true");
  await map.click();
  await discard.getByRole("button", { name: "继续并放弃", exact: true }).click();
  await expect(page.getByRole("heading", { name: "知识地图", exact: true })).toBeVisible();
  await expect(map).toHaveAttribute("aria-pressed", "true");
  await expect(directory).toHaveAttribute("aria-expanded", "false");
  await expect(library).toBeHidden();
  await toolbar.screenshot({ path: info.outputPath("map-topbar.png") });

  await directory.click();
  await expect(library).toBeVisible();
  await map.click();
  await expect(library).toBeHidden();
  await research.click();
  await expect(page.getByRole("region", { name: "研究工作台" })).toBeVisible();
  await page.getByRole("button", { name: "返回首页", exact: true }).click();
  await expect(toolbar).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await directory.click();
  await expect(library).toBeVisible();
  await map.click();
  await expect(library).toBeHidden();
  await expect(directory).toHaveAttribute("aria-expanded", "false");
  await expect(research).toBeInViewport();
  expect(await toolbar.evaluate(el => el.scrollWidth)).toBeLessThanOrEqual(390);
});

test("paper ink sidebar keeps all five view tabs on one row", async ({ page }, info) => {
  await page.addInitScript(() => localStorage.setItem("zhiye.interfaceTheme", "paper-ink"));
  await page.route("**/api/documents?**", route => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("q") || url.searchParams.has("trash")) return route.continue();
    const items = Array.from({ length: 60 }, (_, index) => result(`ink-row-${index}`, `纸墨滚动验收 ${index + 1}`));
    return route.fulfill({ json: { items, page: 1, pageSize: items.length, total: items.length } });
  });
  await page.goto("/");
  const library = page.getByRole("complementary", { name: "知识列表" });
  const nav = library.getByRole("navigation", { name: "目录分类" });
  const tabs = nav.getByRole("button");
  await expect(tabs).toHaveCount(5);
  await expect(tabs).toHaveText(["", "", "", "", ""]);
  await expect(nav.locator("button > svg")).toHaveCount(5);
  const labels = ["全部资料", "我的收藏", "论文", "回收站", "高级搜索"];
  await expect(nav.getByRole("button", { name: "全部资料" })).toHaveAttribute("aria-pressed", "true");
  await expect(library.getByRole("heading", { name: "整理", exact: true })).toHaveCount(0);
  await expect(library.getByRole("button", { name: /^(集合|标签|归档)$/u })).toHaveCount(0);
  for (const width of [1440, 900, 320]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 320) await page.getByRole("button", { name: "切换资料目录" }).click();
    await expect(nav).toBeVisible();
    for (const [index, label] of labels.entries()) await expect(tabs.nth(index)).toHaveAccessibleName(label);
    const bounds = await tabs.evaluateAll(elements => elements.map(el => el.getBoundingClientRect().toJSON()));
    const first = bounds[0];
    let right = first.x;
    for (const tab of bounds) {
      expect(tab.y).toBe(first.y);
      expect(tab.x).toBeGreaterThanOrEqual(right);
      right = tab.right;
    }
    expect(right).toBeLessThanOrEqual((await nav.boundingBox())!.x + (await nav.boundingBox())!.width);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  const trash = nav.getByRole("button", { name: "回收站" });
  const advanced = nav.getByRole("button", { name: "高级搜索" });
  const region = library.locator(".sidebar-scroll-region");
  const bar = (await nav.boundingBox())!;
  const regionBounds = (await region.boundingBox())!;
  expect(regionBounds.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  await expect.poll(() => region.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await region.evaluate(el => { el.scrollTop = 300; });
  expect(await region.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  expect((await nav.boundingBox())!.y).toBe(bar.y);
  await expect(nav.locator("button[title]")).toHaveCount(0);
  await trash.hover();
  await advanced.focus();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await trash.click();
  await expect(trash).toHaveAttribute("aria-pressed", "true");
  await expect(library.getByRole("heading", { name: "回收站", exact: true })).toBeVisible();
  await expect(library.getByText("已移除的网页", { exact: true })).toHaveCount(0);
  await expect(library.locator(".result-caption")).toHaveCount(0);
  await trash.press("ArrowRight");
  await expect(library.getByRole("searchbox", { name: "搜索文档" })).toBeFocused();
  await expect(advanced).toHaveAttribute("aria-pressed", "true");
  await page.mouse.move(0, 0);
  const sidebar = (await library.boundingBox())!;
  await page.screenshot({
    path: info.outputPath("paper-ink-sidebar-tabs.png"),
    clip: { x: sidebar.x, y: sidebar.y, width: sidebar.width, height: 226 },
  });
});
