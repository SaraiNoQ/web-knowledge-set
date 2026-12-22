import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

async function seed(request: APIRequestContext, title: string, markdown = title) {
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  const response = await request.patch(`/api/documents/${document.id}`, { headers, data: { markdown, revision: document.revision } });
  expect(response.ok()).toBe(true);
  return response.json();
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    localStorage.setItem("zhiye.interfaceTheme", "paper-ink");
    localStorage.setItem("zhiye.reader-tools.enabled", '["translation"]');
    localStorage.setItem("zhiye:reader-sidebar:v1", JSON.stringify({ hidden: ["history"] }));
  });
  await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
});

const open = (page: Page, name: string) => page.locator(".library-directory").getByRole("button", { name, exact: true }).click();

test("paper ink history follows visits, protects edits and branches independently of open tabs", async ({ page, request }) => {
  const names = ["早春的河岸", "夏日散步", "深秋的山谷"];
  for (const title of names) await seed(request, title);
  await page.goto("/");
  page.setDefaultTimeout(4000);
  const toolbar = page.locator(".ink-topbar");
  const back = toolbar.getByRole("button", { name: "后退", exact: true });
  const forward = toolbar.getByRole("button", { name: "前进", exact: true });
  const title = page.locator(".ink-article-head h1");
  await expect(back).toBeDisabled();
  await expect(forward).toBeDisabled();
  for (const name of names) {
    await open(page, name);
    await expect(title).toHaveText(name);
  }
  await toolbar.getByRole("button", { name: names[0], exact: true }).click();
  await expect(title).toHaveText(names[0]);
  await back.click();
  await expect(title).toHaveText(names[2]);
  await page.mouse.move(0, 0);
  await toolbar.screenshot({ path: test.info().outputPath("history.png") });
  await forward.click();
  await expect(title).toHaveText(names[0]);
  await page.locator(".ink-article-actions").getByRole("button", { name: "编辑" }).click();
  const editor = page.getByLabel("Markdown 编辑器");
  await editor.fill("还未保存的内容");
  await back.click();
  const dialog = page.getByRole("alertdialog", { name: "存在未保存修改" });
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(editor).toHaveText("还未保存的内容");
  await expect(forward).toBeDisabled();
  await back.click();
  await dialog.getByRole("button", { name: "继续并放弃" }).click();
  await expect(title).toHaveText(names[2]);
  await toolbar.getByRole("button", { name: `关闭文章：${names[1]}` }).click();
  await back.click();
  await expect(title).toHaveText(names[1]);
  await expect(forward).toBeEnabled();
  await open(page, names[0]);
  await expect(title).toHaveText(names[0]);
  await expect(forward).toBeDisabled();
  await toolbar.getByRole("button", { name: "知识地图" }).click();
  await expect(page.locator(".workspace")).toHaveClass(/is-map-mode/);
  await back.click();
  await expect(title).toHaveText(names[0]);
  await expect(page.locator("#library-panel")).toBeVisible();
  await forward.click();
  await expect(page.locator(".workspace")).toHaveClass(/is-map-mode/);
  await expect(page.locator("#library-panel")).toBeHidden();
  await back.click();
  await expect(title).toHaveText(names[0]);
  for (const name of [names[1], names[0]]) {
    await back.click();
    await expect(title).toHaveText(name);
  }
  await back.click();
  await expect(page.getByRole("region", { name: "首页书架" })).toBeVisible();
  await expect(back).toBeDisabled();
  await forward.click();
  await expect(title).toHaveText(names[0]);
  const categories = page.getByLabel("目录分类");
  await categories.getByRole("button", { name: "我的收藏" }).click();
  await categories.getByRole("button", { name: "高级搜索" }).click();
  await back.click();
  await expect(categories.getByRole("button", { name: "我的收藏" })).toHaveAttribute("aria-pressed", "true");
  await forward.click();
  await expect(page.getByRole("searchbox", { name: "搜索文档" })).toBeVisible();
});

const paragraph = "我以前读书，喜欢把句子画下来。一本书读完，留下几十条划线，合上书却说不出它改变了什么。后来我给自己定了一个很小的规矩，每次读完，先合上书，写一段话给明天的自己。";
const quote = "Writing is a way of reading twice. The second time, you notice what made you stop.";
const translation = "写作，是把书再读一遍。第二次读时，你才留意到，是什么让自己停了下来。";

async function selectQuote(page: Page) {
  await page.locator(".cloud-reader .markdown-preview blockquote p").evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  });
}

test("paper ink separates excerpts and links, uses settings glossary and renders four reading styles", async ({ page, request }, info) => {
  const peers = ["卡片笔记的三个习惯", "如何重读一本书", "留白与信息的节奏", "在纸上整理思绪", "记住一本书的方式"];
  const related: import("../shared/related.js").RelatedItem[] = [];
  for (const name of peers) {
    const text = "**阅读笔记**里，最有意思的往往是留在页边的问题。再翻开书的时候，你会发现，自己已经有了新的回答。";
    const doc = await seed(request, name, text);
    related.push({
      document: doc, score: 1, reasons: [{ type: "semantic", label: "内容相近", score: .86 - related.length * .04 }],
      evidence: [{ basis: "context", id: doc.id, documentId: doc.id, documentRevision: doc.revision, title: name,
        anchor: { quote: text, prefix: "", suffix: "", source: "editor" } }],
    });
  }
  const title = "阅读的另一半是写作";
  const article = await seed(request, title, [
    "# " + title, paragraph, "## 从一句话开始",
    "不必从第一章开始，也不用急着概括整本书。先问自己，今天读到的哪句话让我停了一会儿？",
    "> " + quote, "## 用自己的话重写",
    "摘录能留下作者说过的话，重写才让我发现自己究竟懂了多少。写到一半卡住，恰好说明有一处值得重读。",
    "## 让笔记彼此相遇", "把新想法放到旧笔记旁边，看看它们之间有没有意想不到的联系。",
    "## 留下一个问题", "如果明天再回到这本书，我会翻开哪一页？",
  ].join("\n\n"));
  await page.route(`**/api/study/related/${article.id}?*`, route => route.fulfill({
    json: { sourceId: article.id, sourceRevision: article.revision, items: related, scannedDocuments: 5, nextCursor: null },
  }));
  const translations: unknown[] = [];
  await page.route("**/api/reader-tools/documents/*/translate", route => {
    translations.push(route.request().postDataJSON());
    return route.fulfill({ contentType: "application/x-ndjson", body: JSON.stringify({ type: "delta", text: translation }) + '\n{"type":"done"}\n' });
  });
  await page.goto("/");
  await page.locator(".ink-foot").getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "阅读工具", exact: true }).click();
  const glossary = page.getByRole("region", { name: "翻译术语表" });
  for (const [source, target] of [["reading", "阅读"], ["excerpt", "摘录"], ["marginalia", "页边批注"]]) {
    await glossary.getByLabel("原词").fill(source);
    await glossary.getByLabel("首选译法").fill(target);
    await glossary.getByRole("button", { name: "添加术语" }).click();
    await expect(glossary.getByText(target, { exact: true })).toBeVisible();
  }
  await page.mouse.move(0, 0);
  await page.screenshot({ path: info.outputPath("glossary.png") });
  await page.getByRole("button", { name: "返回列表" }).click();
  await open(page, title);
  const sidebar = page.locator(".reader-sidebar");
  const tabs = sidebar.getByRole("navigation", { name: "阅读功能" });
  await expect(tabs.getByRole("button")).toHaveText(["大纲", "摘录", "关联", "翻译"]);
  const select = page.locator(".ink-article-actions").getByRole("combobox", { name: "页面风格" });
  await expect(sidebar.locator(".ink-related-link")).toHaveCount(3);
  await expect.poll(() => page.locator(".ink-engraving img").evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await page.evaluate(() => document.fonts.ready);
  for (const [name, id] of [["纸页", "paper"], ["极简", "minimal"], ["紧凑", "technical"], ["书刊", "editorial"]]) {
    await select.click();
    await page.getByRole("option", { name, exact: true }).click();
    await expect(page.locator(".ink-workbench")).toHaveAttribute("data-reading-style", id);
    await page.mouse.move(0, 0);
    await page.screenshot({ path: info.outputPath(id + ".png") });
    const reader = page.locator(".cloud-reader");
    await reader.screenshot({ path: info.outputPath(id + "-article.png") });
    expect(await reader.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await select.press("Enter");
  await expect(page.getByRole("listbox", { name: "页面风格" })).toHaveCSS("opacity", "1");
  await page.screenshot({ path: info.outputPath("style-menu.png"), animations: "disabled" });
  await select.press("Escape");
  await tabs.getByRole("button", { name: "翻译" }).click();
  const panel = sidebar.locator(".ink-translation");
  await expect(panel.locator(".translation-glossary")).toHaveCount(0);
  await expect(panel.getByRole("checkbox")).not.toBeChecked();
  await page.mouse.move(0, 0);
  await sidebar.screenshot({ path: info.outputPath("translate-empty.png") });
  await selectQuote(page);
  await panel.getByRole("button", { name: "翻译选区" }).click();
  await expect(panel.getByLabel("选区译文")).toHaveText(translation);
  await expect(page.getByRole("toolbar", { name: "选区操作" })).toBeHidden();
  expect(translations).toMatchObject([{ text: quote, glossary: [{ source: "reading", target: "阅读" }] }]);
  await page.mouse.move(0, 0);
  await sidebar.screenshot({ path: info.outputPath("translation.png") });
  await panel.getByRole("button", { name: "保存译文摘录" }).click();
  await expect(page.getByText("译文已保存为摘录，正文未修改。")).toBeVisible();
  await tabs.getByRole("button", { name: "摘录" }).click();
  await expect(sidebar.locator(".reader-excerpts")).toContainText(translation);
  await expect(sidebar.locator(".reader-recommendations")).toHaveCount(0);
  await page.mouse.move(0, 0);
  await page.getByRole("button", { name: "关闭通知" }).click();
  await sidebar.screenshot({ path: info.outputPath("notes.png") });
  await tabs.getByRole("button", { name: "关联" }).click();
  await expect(sidebar.locator(".ink-peer")).toHaveCount(related.length);
  await sidebar.getByRole("button", { name: "添加关联" }).click();
  await sidebar.getByLabel("查找要关联的资料").fill(peers[4]);
  await sidebar.locator(".connection-search").getByRole("button", { name: peers[4] }).click();
  await sidebar.getByLabel("关联说明").fill("写读书笔记时，一起重读。");
  await sidebar.getByRole("button", { name: "建立关联" }).click();
  await expect(sidebar.locator(".connection-title")).toHaveText(peers[4]);
  const passage = sidebar.locator(".ink-passages").first();
  await passage.locator("summary").click();
  await expect(passage.getByRole("button")).not.toContainText("**");
  await page.mouse.move(0, 0);
  await page.getByRole("button", { name: "关闭通知" }).click();
  await page.mouse.move(0, 0);
  await sidebar.screenshot({ path: info.outputPath("links.png") });
  await page.screenshot({ path: info.outputPath("links-light.png") });
  await page.locator(".ink-foot").getByRole("button", { name: "深色外观" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.mouse.move(0, 0);
  await expect(page.locator(".ui-toast")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("links-dark.png") });
  await tabs.getByRole("button", { name: "翻译" }).click();
  await selectQuote(page);
  await panel.getByRole("button", { name: "翻译选区" }).click();
  await expect(panel.getByLabel("选区译文")).toHaveText(translation);
  await expect(page.getByRole("toolbar", { name: "选区操作" })).toBeHidden();
  await page.mouse.move(0, 0);
  await sidebar.screenshot({ path: info.outputPath("translation-dark.png") });
  await page.screenshot({ path: info.outputPath("translation-workspace.png") });
  await panel.getByRole("checkbox", { name: "自动翻译" }).check();
  await panel.getByRole("combobox").click();
  await page.getByRole("option", { name: "English", exact: true }).click();
  await expect.poll(() => translations.length).toBe(2);
  await expect(panel.getByLabel("选区译文")).toHaveText(translation);
  for (const width of [900, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    if (width === 390) await page.getByRole("button", { name: "展开侧栏" }).click();
    await expect(sidebar).toBeVisible();
    await expect(page.locator(".ink-topbar").getByRole("button", { name: "后退" })).toBeInViewport();
    expect(await page.locator(".ink-topbar").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    for (const name of ["大纲", "摘录", "关联", "翻译"]) {
      await tabs.getByRole("button", { name }).click();
      const content = sidebar.locator(".reader-sidebar-content");
      expect(await content.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
  }
});

test("paper ink selection menu keeps the quote, writes notes, copies citations and searches the library", async ({ page, request }, info) => {
  const title = "界面设计中的一致性";
  const quote = "让熟悉的操作出现在熟悉的位置。";
  const markdown = [
    "# " + title, "当我们打开一款应用，往往只需要几秒钟，就能判断它是不是顺手。这个判断来自许多很小的细节。",
    "## 让操作变得可预期",
    "菜单、标签页和快捷键，共同构成了人们对界面的记忆。",
    quote + " 当一段文字被选中时，工具就该在手边。",
    "下一次打开文档时，读者应该能沿着熟悉的路径，轻松回到上次读到的地方。",
    "## 为内容保留空间",
    "一个安静的阅读界面，应该让视线自然地落在文字上。用户只想读完一页时，工具可以暂时退到一旁。",
    "## 把选择留给读者", "同一句话，今天读到和明天读到，可能有全然不同的感受。值得留下的，既有书里的句子，也有此刻的想法。",
    "## 让笔记回到原处", "翻到这页时，页边的标记会提醒我们，上一次曾在哪里停过，为什么停下。",
  ].join("\n\n");
  const doc = await seed(request, title, markdown);
  const captured: string[] = [];
  await page.exposeFunction("recordCopy", (value: string) => captured.push(value));
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
    value: { writeText: (value: string) => (window as unknown as {recordCopy: (text: string) => Promise<void>}).recordCopy(value) },
  }));
  await page.goto("/");
  await open(page, title);
  const line = page.locator(".cloud-reader .markdown-preview p").filter({ hasText: quote });
  const menu = page.getByRole("toolbar", { name: "选区操作" });
  await expect(line).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const highlight = async () => {
    const bounds = await line.evaluate((node, length) => {
      const range = document.createRange();
      range.setStart(node.firstChild!, 0); range.setEnd(node.firstChild!, length);
      const selection = window.getSelection()!;
      selection.removeAllRanges(); selection.addRange(range);
      node.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      return range.getBoundingClientRect().toJSON();
    }, quote.length);
    await expect(menu).toBeVisible();
    const box = (await menu.boundingBox())!;
    expect(box.y + box.height <= bounds.top || box.y >= bounds.bottom).toBe(true);
    expect(box.x).toBeGreaterThanOrEqual(7);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width - 7);
    return bounds;
  };
  // Check a native drag in addition to the exact ranges used for clipboard assertions.
  const text = await line.boundingBox();
  await page.mouse.move(text!.x + 6, text!.y + 12);
  await page.mouse.down();
  await page.mouse.move(text!.x + 180, text!.y + 12, { steps: 6 });
  await page.mouse.up();
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  const bounds = await highlight();
  const clip = { x: Math.round(bounds.x - 49), y: Math.round(bounds.y - 128), width: 802, height: 278 };
  await page.mouse.move(0, 0);
  await page.screenshot({ path: info.outputPath("selection-light.png"), clip });
  await page.screenshot({ path: info.outputPath("selection-workspace.png") });
  await expect(menu).toHaveAttribute("data-side", "above");
  await menu.getByRole("button", { name: "复制", exact: true }).click();
  await expect(menu).toBeHidden();
  expect(captured).toEqual([quote]);
  await highlight();
  await menu.getByRole("button", { name: "更多选区操作" }).click();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: info.outputPath("selection-more.png"), clip });
  await menu.getByRole("button", { name: "复制为引用" }).click();
  await expect(menu).toBeHidden();
  expect(captured[1]).toBe(`> ${quote}\n>\n> ——《${title}》`);
  await highlight();
  await menu.getByRole("button", { name: "更多选区操作" }).click();
  await menu.getByRole("button", { name: "库内查找" }).click();
  const search = page.getByRole("dialog", { name: "快捷查找" });
  await expect(search.getByRole("combobox")).toHaveValue(quote);
  await expect(search.getByRole("option").first()).toContainText(title);
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await page.locator(".ink-brand").getByRole("button", { name: "快捷查找" }).click();
  await expect(search.getByRole("combobox")).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();

  await highlight();
  await menu.getByRole("button", { name: "写笔记" }).click();
  const composer = page.getByRole("dialog", { name: "写笔记" });
  await expect(composer.locator("blockquote")).toHaveText(quote);
  await expect(composer.getByRole("button", { name: "保存笔记" })).toBeDisabled();
  const note = "下次评审时，试试只用键盘走一遍阅读流程。";
  await composer.getByRole("textbox").fill(note);
  await page.mouse.move(0, 0);
  await page.screenshot({ path: info.outputPath("selection-note.png"), clip: { x: 440, y: 252, width: 560, height: 456 }, animations: "disabled" });
  await composer.getByRole("textbox").press("ControlOrMeta+Enter");
  await expect(composer).toBeHidden();
  const saved = async () => (await (await request.get(`/api/reader-tools/documents/${doc.id}/data`)).json()).annotations;
  expect(await saved()).toMatchObject([{ note, anchor: { quote } }]);
  await highlight();
  await menu.getByRole("button", { name: "保存摘录" }).click();
  await expect(menu).toBeHidden();
  expect(await saved()).toHaveLength(2);
  expect((await (await request.get(`/api/documents/${doc.id}`)).json()).markdown).toBe(markdown);
  await highlight();
  await menu.getByRole("button", { name: "翻译", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "翻译" }).getByLabel("待翻译选区")).toHaveText(quote);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "翻译" })).toBeHidden();
  await page.locator(".ink-foot").getByRole("button", { name: "深色外观" }).click();
  await page.mouse.move(0, 0);
  await highlight();
  await page.screenshot({ path: info.outputPath("selection-dark.png"), clip });
  await menu.getByRole("button", { name: "复制" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(menu.getByRole("button", { name: "保存摘录" })).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(menu.getByRole("button", { name: "库内查找" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu.getByRole("button", { name: "更多选区操作" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(line).toBeVisible();
  await page.setViewportSize({ width: 320, height: 550 });
  await expect(page.locator(".reader-sidebar")).toHaveCount(0);
  await expect.poll(() => page.locator(".cloud-reader").evaluate(el => el.clientWidth)).toBeGreaterThan(290);
  await line.evaluate(node => {
    const pane = node.closest(".cloud-reader")!;
    pane.scrollTop += node.getBoundingClientRect().top - pane.getBoundingClientRect().top - 18;
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(line).toBeInViewport({ ratio: 1 });
  await highlight();
  await expect(menu).toHaveAttribute("data-side", "below");
  const barBounds = (await menu.boundingBox())!;
  for (const toast of await page.locator(".ui-toast").all()) {
    const toastBounds = await toast.boundingBox();
    if (toastBounds) expect(toastBounds.y).toBeGreaterThan(barBounds.y + barBounds.height);
  }
  await expect(page.locator(".ui-toast")).toHaveCount(0);
  await expect(line).toBeInViewport({ ratio: 1 });
  await expect(menu).toBeInViewport({ ratio: 1 });
  const header = (await page.locator(".ink-topbar").boundingBox())!;
  expect((await menu.boundingBox())!.y).toBeGreaterThan(header.y + header.height);
  await page.screenshot({ path: info.outputPath("selection-mobile.png") });
  expect(await page.locator(".cloud-reader").evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  await page.locator(".cloud-reader").evaluate(node => { node.scrollTop = 0; });
  await expect(menu).toBeHidden();
});

test("AI assistant folds toward the bottom without losing the draft or question scope", async ({ page, request }) => {
  const title = "AI 助手折叠测试";
  await seed(request, title, "# 第一节\n\n## 第二节");
  await page.goto("/");
  await open(page, title);
  const sidebar = page.getByRole("complementary", { name: "右侧功能区" });
  const assistant = sidebar.getByRole("region", { name: "文章 AI 助手" });
  const collapse = assistant.getByRole("button", { name: "收起 AI 助手" });
  const expand = assistant.getByRole("button", { name: "展开 AI 助手" });
  const history = assistant.getByRole("button", { name: "查看生成记录" });
  const question = assistant.getByRole("textbox", { name: "就这篇文章提问" });
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  expect((await collapse.boundingBox())!.x).toBeLessThan((await history.boundingBox())!.x);
  await question.fill("保留这条未发送的问题");
  await assistant.getByRole("button", { name: "当前文章", exact: true }).click();
  await assistant.getByRole("button", { name: "所有文章", exact: true }).click();
  const expanded = (await assistant.boundingBox())!;
  const sidebarContent = sidebar.locator(".reader-sidebar-content");
  const oldContentHeight = (await sidebarContent.boundingBox())!.height;
  await collapse.focus();
  await page.keyboard.press("Enter");
  await expect(expand).toBeFocused();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(question).toBeHidden();
  await expect(history).toBeVisible();
  const folded = (await assistant.boundingBox())!;
  expect(folded.height).toBeLessThan(expanded.height);
  expect(folded.y).toBeGreaterThan(expanded.y);
  expect(Math.abs(folded.y + folded.height - expanded.y - expanded.height)).toBeLessThan(2);
  expect((await sidebarContent.boundingBox())!.height).toBeGreaterThan(oldContentHeight);
  await history.click();
  const dialog = page.getByRole("dialog", { name: "生成记录" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expand.click();
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(question).toHaveValue("保留这条未发送的问题");
  await expect(assistant.getByRole("button", { name: "所有文章", exact: true })).toBeVisible();
});

test("floating edit follows the back-to-top button and opens the current article editor", async ({ page, request }) => {
  const title = "阅读页浮动编辑测试";
  const source = ["# 第一节", ...Array.from({ length: 45 }, (_, index) => `第 ${index + 1} 段正文。`)].join("\n\n");
  await seed(request, title, source);
  await page.goto("/");
  await open(page, title);
  const reader = page.locator(".cloud-reader");
  const back = page.getByRole("button", { name: "回到顶部", exact: true });
  const edit = page.getByRole("button", { name: "编辑文章", exact: true });
  await expect(back).toBeHidden();
  await expect(edit).toBeHidden();

  const scrollDown = () => reader.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await scrollDown();
  await expect(back).toBeVisible();
  await expect(edit).toBeVisible();
  const backBounds = (await back.boundingBox())!;
  const editBounds = (await edit.boundingBox())!;
  expect(editBounds.x).toBeCloseTo(backBounds.x);
  expect(editBounds.width).toBeCloseTo(backBounds.width);
  expect(editBounds.y + editBounds.height).toBeLessThan(backBounds.y);

  await back.click();
  await expect(back).toBeHidden();
  await expect(edit).toBeHidden();

  await scrollDown();
  await edit.press("Enter");
  await expect(page.getByRole("textbox", { name: "Markdown 编辑器" })).toContainText("# 第一节");
  await expect(edit).toBeHidden();
});
