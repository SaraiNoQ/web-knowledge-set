import { expect, test } from "@playwright/test";

const titles = ["从阅读到实践：构建自己的知识工作流", "关于复杂系统的长期观察与一份需要认真保存的研究笔记", "A practical guide to thoughtful software design", "用更少的步骤，完成更好的工作", "一次小规模研究", "没有图片也可以成为一本好书"];
const cards = titles.map((title, i) => ({ documentId: `polish-${i}`, title, folderId: `folder-${i % 3}`, folderName: ["研究与方法", "产品和设计", "工程实践"][i % 3], createdAt: "2026-10-20T00:00:00Z", featured: true, position: i, coverHash: i === 3 ? "a".repeat(64) : null, color: ["sage", "rust", "sky", "paper", "ochre", "sage"][i], shortTitle: "", fit: "contain" }));

test("paper ink home editor previews the current list and edits each cover independently", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => localStorage.setItem("zhiye.interfaceTheme", "paper-ink"));
  await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.route(/\/api\/home(?:\?|$)/, route => route.fulfill({ json: { revision: 1, items: cards, total: cards.length, libraryTotal: cards.length, page: 1, folders: [] } }));
  await page.goto("/");
  await page.getByRole("button", { name: "布置首页", exact: true }).click();
  const editor = page.getByRole("region", { name: "首页布置", exact: true });
  const preview = editor.getByRole("region", { name: "文章封面设置" });
  const title = preview.locator(".home-cover-preview .article-cover-title");
  const save = editor.getByRole("button", { name: "保存布置" });
  const shortTitle = preview.getByRole("textbox", { name: "封面短标题" });
  await expect(title).toHaveText(titles[0]!);
  await expect(preview.getByRole("button", { name: "上一篇文章" })).toBeDisabled();
  await expect(preview.getByRole("checkbox")).toHaveCount(0);
  await expect(preview.getByRole("button", { name: "继续挑选文章" })).toHaveCount(0);
  await expect(editor.locator(".home-editor-heading p")).toHaveCount(0);
  await expect(editor).toHaveCSS("padding-top", "16px");
  await editor.getByRole("heading", { name: "布置首页" }).click();
  await expect(page.locator("#reader-panel")).toBeFocused();
  await expect(page.locator("#reader-panel")).toHaveCSS("outline-style", "none");
  await page.keyboard.press("Tab");
  await expect(editor.locator(".home-back")).toBeFocused();
  await expect(editor.locator(".home-back")).toHaveCSS("outline-style", "solid");

  await preview.getByRole("button", { name: "下一篇文章" }).click();
  await expect(title).toHaveText(titles[1]!);
  await expect(save).toBeDisabled();
  await shortTitle.fill("阅读与写作");
  await preview.getByRole("button", { name: "经典" }).press("ArrowRight");
  await expect(preview.getByRole("button", { name: "线装" })).toHaveAttribute("aria-pressed", "true");
  await preview.getByRole("button", { name: "麦黄" }).click();
  await expect(title).toHaveCSS("writing-mode", "vertical-rl");
  expect(await title.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)).toBe(true);
  await expect(editor.locator(".home-article-list .is-active .article-cover")).toHaveAttribute("data-cover-skin", "binding");
  await expect(save).toBeEnabled();
  await preview.getByRole("button", { name: "上一篇文章" }).click();
  await expect(title).toHaveText(titles[0]!);
  await expect(preview.getByRole("button", { name: "苔绿" })).toHaveAttribute("aria-pressed", "true");
  await editor.getByRole("button", { name: /^已选文章/ }).click();
  await expect(editor.locator(".home-list-help")).toHaveCount(0);
  await editor.getByRole("button", { name: `下移：${titles[0]}` }).click();
  await expect(editor.locator(".home-article-select strong").first()).toHaveText(titles[1]!);
  await editor.locator(".home-article-select").first().click();
  await expect(title).toHaveText("阅读与写作");
  await preview.locator('input[type="file"]').setInputFiles({ name: "bad.png", mimeType: "image/png", buffer: Buffer.from("invalid") });
  await expect(preview.getByRole("alert")).toContainText("只支持有效的 PNG、JPEG 和静态 WebP 图片");
  await expect(editor.getByRole("button", { name: "重新加载" })).toHaveCount(0);
  await expect(shortTitle).toHaveValue("阅读与写作");
  await expect(preview.getByRole("button", { name: "麦黄" })).toHaveAttribute("aria-pressed", "true");
  await preview.getByRole("button", { name: "恢复文章标题" }).click();
  await expect(title).toHaveText(titles[1]!);

  await editor.getByRole("button", { name: "挑选文章", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  const second = editor.getByRole("checkbox", { name: `在首页展示：${titles[1]}` });
  await second.uncheck();
  await expect(second).toBeInViewport();
  await editor.locator(".home-article-select").nth(1).click();
  await expect(preview.locator(".home-cover-preview")).toBeInViewport();
  await expect(save).toBeInViewport();
  await expect(preview.getByRole("button", { name: "线装" })).toBeInViewport();
  expect(await editor.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test("new reading UI keeps covers, keyboard tabs and editor usable across sizes", async ({ page }) => {
  let state: "ready" | "empty" | "error" = "ready";
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.route("**/api/home/covers/**", route => route.fulfill({ status: 404, body: "missing" }));
  await page.route(/\/api\/home(?:\?|$)/, route => {
    const url = new URL(route.request().url()), folder = url.searchParams.get("folder");
    if (state === "error") return route.fulfill({ status: 503, json: { error: { code: "HOME_ERROR" } } });
    if (state === "empty") return route.fulfill({ json: { revision: 1, items: [], total: 0, libraryTotal: 0, page: 1, folders: [] } });
    const items = folder ? cards.filter(c => c.folderId === folder) : cards;
    return route.fulfill({ json: { revision: 1, items, total: items.length, libraryTotal: 6, page: 1, folders: ["研究与方法", "产品和设计", "工程实践"].map((name,i)=>({id:`folder-${i}`,name})) } });
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const shelf = page.getByRole("region", { name: "首页书架", exact: true });
  await expect(shelf.locator(".home-book")).toHaveCount(6);
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect(shelf).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: `/tmp/new-ui-home-${width}.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole("tab", { name: "全部", exact: true }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "研究与方法", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(shelf.locator(".home-book")).toHaveCount(2);
  await expect(page.getByRole("tab", { name: "研究与方法", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "产品和设计", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "布置首页", exact: true }).click();
  const editor = page.getByRole("region", { name: "首页布置", exact: true });
  await editor.locator(".home-article-select").first().click();
  await editor.getByRole("button", { name: /^已选文章/ }).click();
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (await page.locator("#reader-panel").evaluate(element => element.clientWidth) <= 640) {
      const list = await editor.locator(".home-catalog").boundingBox();
      const preview = await editor.locator(".home-cover-editor").boundingBox();
      expect(preview!.y).toBeGreaterThanOrEqual(list!.y + list!.height);
      expect((await editor.getByRole("button", { name: `下移：${titles[0]}`, exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await page.screenshot({ path: `/tmp/new-ui-editor-${width}.png`, fullPage: true });
  }
  const lightInk = await editor.evaluate(element => getComputedStyle(element).color);
  await page.getByRole("button", { name: "深色外观", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  // The theme attribute may change a frame before the new colors are painted.
  await expect.poll(() => editor.evaluate(element => getComputedStyle(element).color)).not.toBe(lightInk);
  const darkInk = await editor.evaluate(element => getComputedStyle(element).color);
  const inactive = editor.locator('.home-article-select[aria-pressed="false"]').first();
  const active = editor.locator('.home-article-select[aria-pressed="true"]');
  await expect(inactive).toHaveCSS("color", darkInk);
  await expect(active).not.toHaveCSS("color", darkInk);
  await page.screenshot({ path: "/tmp/new-ui-editor-dark.png", fullPage: true, animations: "disabled" });
  await editor.locator(".home-cover-preview").scrollIntoViewIfNeeded();
  await expect(editor.getByRole("button", { name: "保存布置", exact: true })).toBeInViewport();
  state = "error"; await page.reload();
  await expect(page.getByRole("alert")).toContainText("书架暂时没有打开");
  state = "ready"; await page.getByRole("button", { name: "重试", exact: true }).click();
  await expect(shelf.locator(".home-book")).toHaveCount(6);
  await expect(shelf.locator(".home-book").nth(3).locator(".article-cover-title")).toHaveText(titles[3]!);
  state = "empty"; await page.reload();
  await expect(shelf.getByRole("button", { name: "导入文章", exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

for (const theme of ["default", "paper-ink"] as const) {
  test(`home books open without moving the grid and picker rows align (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(theme => localStorage.setItem("zhiye.interfaceTheme", theme), theme);
    await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
    await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
    await page.route(/\/api\/home(?:\?|$)/, route => route.fulfill({ json: { revision: 1, items: cards, total: cards.length, libraryTotal: cards.length, page: 1, folders: [] } }));
    await page.goto("/");
    const shelf = page.getByRole("region", { name: "首页书架" });
    const book = shelf.getByRole("button", { name: `阅读： ${titles[0]}`, exact: true });
    await expect(book).toHaveAttribute("title", titles[0]!);
    await expect(book.locator(".home-book-meta")).toContainText(cards[0]!.folderName);
    await expect(book.locator(".home-book-meta time")).toBeVisible();
    await expect(book.locator(":scope > *")).toHaveCount(2);
    const cover = book.locator(".article-cover");
    const bounds = await book.boundingBox();
    await expect(cover).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
    await book.hover();
    await expect(cover).toHaveCSS("transform", /^matrix3d\(/);
    expect(await book.boundingBox()).toEqual(bounds);
    await page.mouse.move(1, 1);
    await shelf.getByRole("button", { name: "布置首页", exact: true }).focus();
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      if (await book.evaluate(el => el === document.activeElement)) break;
    }
    await expect(book).toBeFocused();
    await expect(cover).toHaveCSS("transform", /^matrix3d\(/);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(cover).toHaveCSS("transform", "none");

    const arrange = shelf.getByRole("button", { name: "布置首页", exact: true });
    await arrange.click();
    const editor = page.getByRole("region", { name: "首页布置" });
    const rows = editor.locator(".home-article-list > li");
    await expect(rows).toHaveCount(cards.length);
    for (const width of [1440, 768, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const positions = await rows.evaluateAll(els => els.map(el => [".home-mini-cover", ".home-article-select strong", ".home-article-select small"].map(selector => el.querySelector(selector)!.getBoundingClientRect().left)));
      for (const pos of positions) pos.forEach((x, i) => expect(Math.abs(x - positions[0]![i]!)).toBeLessThanOrEqual(1));
    }
  });
}
