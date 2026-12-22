import { expect, test } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";

for (const narrow of [false, true]) test(`reader tools ${narrow ? "mobile" : "desktop"}: translate directly, stream, save and link without changing Markdown`, async ({ page, request }, testInfo) => {
  await page.setViewportSize(narrow ? { width: 390, height: 844 } : { width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.addInitScript(() => localStorage.setItem("zhiye.reader-tools.enabled", '["translation"]'));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `阅读工具${narrow}-${Date.now()}`, peerTitle = `关联资料${narrow}-${Date.now()}`;
  const first = await (await request.post("/api/documents", { headers, data: { title } })).json();
  const second = await (await request.post("/api/documents", { headers, data: { title: peerTitle } })).json();
  const markdown = "# 阅读工具验证\n\nbefore selected words after\n\nwhole-document-secret";
  expect((await request.patch(`/api/documents/${first.document.id}`, { headers, data: { revision: first.document.revision, markdown } })).ok()).toBe(true);
  let translations = 0;
  await page.route("**/api/reader-tools/documents/*/translate", async (route) => { translations += 1; expect(route.request().postDataJSON().text).toBe("selected words"); expect(route.request().postData()).not.toContain("whole-document-secret"); await route.continue(); });
  const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  if (narrow) await page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "资料库", exact: true }).click();
  const directory = page.getByRole("complementary", { name: "知识列表", exact: true });
  await expect(directory).toBeVisible();
  await directory.getByRole("button", { name: title, exact: true }).click();
  const readMode = page.getByRole("button", { name: "预览", exact: true });
  if (await readMode.isVisible()) await readMode.click();
  const body = page.locator(".reader-main .markdown-preview p").filter({ hasText: "before selected words after" });
  await expect(body).toBeVisible();
  await body.evaluate((element) => { const node = element.firstChild!; const range = document.createRange(); range.setStart(node, 7); range.setEnd(node, 21); const selection = getSelection()!; selection.removeAllRanges(); selection.addRange(range); element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })); });
  const ribbon = page.getByRole("toolbar", { name: "选区操作" });
  await expect(ribbon).toBeVisible(); await ribbon.getByRole("button", { name: "翻译", exact: true }).click();
  const floating = page.getByRole("dialog", { name: "翻译", exact: true });
  await expect(floating).toBeVisible(); await expect(floating.getByLabel("待翻译选区")).toHaveText("selected words");
  const languageBounds = (await floating.getByRole("combobox", { name: "目标语言", exact: true }).boundingBox())!;
  const translateBounds = (await floating.getByRole("button", { name: "翻译选区", exact: true }).boundingBox())!;
  expect(translateBounds.x).toBeGreaterThanOrEqual(languageBounds.x + languageBounds.width);
  expect(Math.abs(translateBounds.y + translateBounds.height - languageBounds.y - languageBounds.height)).toBeLessThan(2);
  expect(translations).toBe(0);
  await floating.getByRole("button", { name: "翻译选区", exact: true }).click();
  await expect.poll(() => translations).toBe(1);
  await expect(page.getByRole("alertdialog", { name: "确认发送选区" })).toHaveCount(0);
  await expect(floating.getByLabel("选区译文")).toHaveText("选区译文：selected words");
  await expect(floating.getByRole("button", { name: "保存译文摘录" })).toBeEnabled();
  expect((await new AxeBuilder({ page }).include(".reader-tool-float").analyze()).violations).toEqual([]);
  const bounds = await floating.boundingBox(); expect(bounds!.x).toBeGreaterThanOrEqual(0); expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(narrow ? 390 : 1440);
  await page.screenshot({ path: testInfo.outputPath(`translation-${narrow ? "mobile" : "desktop"}.png`) });
  await floating.getByRole("button", { name: "保存译文摘录" }).click();
  await expect.poll(async () => (await (await request.get(`/api/reader-tools/documents/${first.document.id}/data`)).json()).annotations.length).toBe(1);
  await page.keyboard.press("Escape"); await expect(floating).toBeHidden();
  if (!narrow) {
    await page.getByRole("button", { name: "边写边看", exact: true }).click();
    const editor = page.getByLabel("Markdown 编辑器");
    await editor.press("ControlOrMeta+a");
    await expect(page.getByRole("toolbar", { name: "选中文字格式" })).toBeVisible();
    await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe(markdown);
    await expect(ribbon).toBeHidden();
    await page.keyboard.press("Alt+t");
    await expect(floating.getByLabel("待翻译选区")).toHaveText(markdown);
    await page.keyboard.press("Escape");
    await editor.press("ArrowRight"); await expect(ribbon).toBeHidden();
  }
  if (await page.getByRole("button", { name: "展开侧栏", exact: true }).isVisible()) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
  const sidebar = page.getByRole("complementary", { name: "右侧功能区" });
  await sidebar.getByRole("button", { name: "管理", exact: true }).click();
  await expect(sidebar).toContainText("选区译文：selected words");
  await sidebar.getByRole("button", { name: "定位原文", exact: true }).click();
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("selected words");
  await sidebar.getByRole("textbox", { name: "查找要关联的资料" }).fill(peerTitle);
  await sidebar.locator(".connection-search").getByRole("button", { name: peerTitle, exact: true }).click();
  await sidebar.getByRole("textbox", { name: "关联说明" }).fill("同一研究问题");
  await sidebar.getByRole("button", { name: "建立关联", exact: true }).click();
  await expect.poll(async () => (await (await request.get(`/api/reader-tools/documents/${second.document.id}/data`)).json()).connections[0]?.note).toBe("同一研究问题");
  expect((await (await request.get(`/api/documents/${first.document.id}`)).json()).markdown).toBe(markdown);
  if (!narrow) {
    await page.getByRole("button", { name: "知识地图", exact: true }).click();
    const map = page.getByRole("region", { name: "知识地图", exact: true });
    await map.locator(".map-accessible-list summary").click(); await map.locator(".map-accessible-list").getByRole("button", { name: title }).click();
    const detail = map.getByRole("complementary", { name: "资料详情" }); await expect(detail).toContainText("同一研究问题");
    await detail.getByRole("button", { name: "聚焦关联", exact: true }).click();
    await map.getByRole("button", { name: "3D", exact: true }).click(); await expect(map.locator(".map-3d canvas")).toBeVisible();
    await expect(detail.getByRole("heading", { name: title, exact: true })).toBeVisible(); await expect(detail).toContainText("同一研究问题");
    await map.getByRole("button", { name: "2D", exact: true }).click(); await expect(detail).toContainText("同一研究问题");
    await detail.getByRole("button", { name: "打开资料", exact: false }).click();
    await expect(page.getByLabel("Markdown 编辑器")).toBeVisible(); await page.keyboard.press("Alt+t"); await expect(page.getByRole("dialog", { name: "翻译", exact: true })).toBeVisible();
  }
  expect(errors).toEqual([]);
});

for (const source of ["preview", "editor"] as const) test(`reader selection survives wheel scrolling and unrelated key events in ${source}`, async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.addInitScript(() => localStorage.setItem("zhiye.reader-tools.enabled", '["translation"]'));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `滚动选区${source}-${Date.now()}`, quote = "selectedword original passage.";
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  const markdown = quote + "\n\n" + Array.from({ length: 100 }, (_, index) => `Later paragraph ${index}. Another passage that must not replace the selected words.`).join("\n\n");
  await request.patch(`/api/documents/${document.id}`, { headers, data: { revision: document.revision, markdown } });
  await page.goto("/"); await page.getByRole("button", { name: title, exact: true }).click();
  if (source === "preview") await page.getByRole("button", { name: "预览", exact: true }).click();
  const paragraph = page.locator(".markdown-preview p").first();
  await paragraph.scrollIntoViewIfNeeded();
  if (source === "editor") { const editor = page.getByLabel("Markdown 编辑器"); await editor.press("Control+Home"); await editor.press("Shift+End"); }
  else await paragraph.evaluate((element) => { const range = document.createRange(); range.selectNodeContents(element); getSelection()!.removeAllRanges(); getSelection()!.addRange(range); element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })); });
  await expect(page.getByRole("toolbar", { name: "选区操作" }))[source === "editor" ? "toBeHidden" : "toBeVisible"]();
  const scroll = page.locator(source === "editor" ? ".cm-scroller" : ".preview-pane");
  await scroll.hover(); await page.mouse.wheel(0, 700);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect(page.getByRole("toolbar", { name: "选区操作" })).toBeHidden();
  await page.keyboard.press("Alt+t");
  const floating = page.getByRole("dialog", { name: "翻译", exact: true });
  await expect(floating.getByLabel("待翻译选区")).toHaveText(quote);
  // A changed native DOM range outside a new reading gesture must not replace the captured text.
  await page.locator(".markdown-preview p").nth(1).evaluate((element) => { const range = document.createRange(); range.selectNodeContents(element); getSelection()!.removeAllRanges(); getSelection()!.addRange(range); document.querySelector(".reader-tool-float h2")!.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", bubbles: true })); });
  await expect(floating.getByLabel("待翻译选区")).toHaveText(quote);
  let tool = floating;
  if (source === "preview") {
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
    tool = page.getByRole("complementary", { name: "右侧功能区" });
    await tool.getByRole("button", { name: "翻译", exact: true }).click();
    await expect(tool.getByLabel("待翻译选区")).toHaveText(quote);
  }
  let sent = "", release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/reader-tools/documents/*/translate", async (route) => { sent = route.request().postDataJSON().text; await held; await route.fulfill({ contentType: "application/x-ndjson", body: '{"type":"delta","text":"kept translation"}\n{"type":"done"}\n' }); });
  try {
    await tool.getByRole("button", { name: "翻译选区", exact: true }).click();
    await expect.poll(() => sent).toBe(quote);
    const top = await scroll.evaluate((element) => element.scrollTop);
    await scroll.hover(); await page.mouse.wheel(0, 700);
    await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(top);
    await expect(tool.getByLabel("待翻译选区")).toHaveText(quote);
  } finally { release(); }
  await expect(tool.getByLabel("选区译文")).toHaveText("kept translation");
  await expect(tool.getByRole("button", { name: "保存译文摘录" })).toBeEnabled();
  if (source === "preview") {
    await paragraph.scrollIntoViewIfNeeded();
    // Deliver the programmatic scroll before starting a fresh selection gesture.
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const left = await paragraph.evaluate((element) => { const range = document.createRange(); range.selectNodeContents(element); getSelection()!.removeAllRanges(); getSelection()!.addRange(range); element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })); return range.getBoundingClientRect().left; });
    const ribbon = page.getByRole("toolbar", { name: "选区操作" }); await expect(ribbon).toBeVisible();
    await expect.poll(async () => Math.abs((await ribbon.boundingBox())!.x - Math.max(8, Math.min(left, 1440 - 230)))).toBeLessThan(1);
    await expect(tool.getByLabel("选区译文")).toHaveText("kept translation");
  }
});

test("reader tool can be enabled and disabled independently and resets across documents", async ({ page, request }) => {
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = `工具开关${Date.now()}`;
  await request.post("/api/documents", { headers, data: { title } });
  await page.goto("/"); await page.getByRole("button", { name: title, exact: true }).click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "阅读工具", exact: true }).click();
  const enabled = page.getByRole("checkbox", { name: "翻译" }); await enabled.check();
  await expect(enabled).toHaveCSS("accent-color", "rgb(189, 65, 44)");
  await expect(page.locator(".reader-tool-settings .ui-checkbox-field").filter({ has: enabled }).locator(".ui-checkbox-label")).toHaveText("翻译");
  await page.getByRole("button", { name: "返回列表", exact: true }).click();
  await page.keyboard.press("Alt+t"); await expect(page.getByRole("dialog", { name: "翻译", exact: true })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "翻译", exact: true }).getByRole("heading", { name: "翻译" })).toBeFocused();
  await expect(page.getByRole("button", { name: "翻译选区", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "设置", exact: true }).click(); await page.getByRole("button", { name: "阅读工具", exact: true }).click(); await enabled.uncheck();
  await page.getByRole("button", { name: "返回列表", exact: true }).click(); await page.keyboard.press("Alt+t");
  await expect(page.getByRole("dialog", { name: "翻译", exact: true })).toBeHidden();
});

test("PDF text selection has source anchors; long floating content stays reachable", async ({ page, request }, testInfo) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.addInitScript(() => localStorage.setItem("zhiye.reader-tools.enabled", '["translation"]'));
  const content = "BT /F1 20 Tf 60 700 Td (Paper selection words) Tj ET\n";
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>", `<< /Length ${content.length} >>\nstream\n${content}endstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let pdf = "%PDF-1.4\n"; const offsets: number[] = [];
  objects.forEach((body, index) => { offsets.push(pdf.length); pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((value) => `${String(value).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  await page.goto("/"); await page.getByRole("button", { name: "导入", exact: true }).click(); await page.getByRole("button", { name: "论文 PDF", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导入", exact: true }); await dialog.getByRole("button", { name: "上传文件" }).click(); await dialog.locator('input[type="file"]').setInputFiles({ name: "selection.pdf", mimeType: "application/pdf", buffer: Buffer.from(pdf, "ascii") }); await dialog.getByRole("button", { name: "添加论文" }).click();
  await expect(page.getByText("一篇 E2E 论文。", { exact: true })).toBeVisible({ timeout: 10000 });
  await expect(page.locator(".reader-overlay-host")).not.toHaveCSS("visibility", "hidden");
  const text = page.locator(".paper-text-layer span").filter({ hasText: "Paper selection words" }); await expect(text).toHaveCount(1);
  expect((await text.boundingBox())!.width).toBeGreaterThan(50);
  const select = async () => text.evaluate((element) => { const range = document.createRange(); range.selectNodeContents(element); getSelection()!.removeAllRanges(); getSelection()!.addRange(range); element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })); });
  await select(); const ribbon = page.getByRole("toolbar", { name: "选区操作" }); await expect(ribbon).toBeVisible();
  await text.evaluate((element) => { getSelection()!.collapse(element.firstChild, 0); element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })); }); await expect(ribbon).toBeHidden();
  await select(); await page.locator(".paper-reader-pdf-scroll").evaluate((element) => element.dispatchEvent(new Event("scroll"))); await expect(ribbon).toBeHidden();
  await page.keyboard.press("Alt+t"); await expect(page.getByRole("dialog", { name: "翻译", exact: true }).getByLabel("待翻译选区")).toHaveText("Paper selection words"); await page.keyboard.press("Escape");
  await select(); await ribbon.getByRole("button", { name: "保存摘录", exact: true }).click();
  const paperId = (await page.locator(".paper-reader").getAttribute("data-paper-id"))!; expect(paperId).toBeTruthy();
  await expect.poll(async () => (await (await request.get(`/api/reader-tools/documents/${paperId}/data`)).json()).annotations[0]?.anchor.source).toBe("paper-original");
  await select(); await ribbon.getByRole("button", { name: "翻译", exact: true }).click();
  const floating = page.getByRole("dialog", { name: "翻译", exact: true });
  await page.route("**/api/reader-tools/documents/*/translate", (route) => route.fulfill({ contentType: "application/x-ndjson", body: JSON.stringify({ type: "delta", text: "较长的选区译文。".repeat(1800) }) + '\n{"type":"done"}\n' }));
  await floating.getByRole("button", { name: "翻译选区", exact: true }).click();
  await expect(floating.getByRole("button", { name: "保存译文摘录" })).toBeEnabled();
  await expect.poll(async () => { const bounds = await floating.boundingBox(); return bounds ? bounds.y + bounds.height : Infinity; }).toBeLessThanOrEqual(600);
  expect((await floating.boundingBox())!.y).toBeGreaterThanOrEqual(0);
  await floating.getByRole("button", { name: "保存译文摘录" }).scrollIntoViewIfNeeded(); await expect(floating.getByRole("button", { name: "保存译文摘录" })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("translation-long-short-window.png") });
});
