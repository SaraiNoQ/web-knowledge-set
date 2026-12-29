import { expect, test, type Locator } from "@playwright/test";

const title = "阅读精确定位";
const sections = Array.from({ length: 36 }, (_, n) =>
  `## 重复标题\n\n段落 ${n + 1}：这是相同的中文正文与 emoji 🌳。\n\n${n % 3 === 0 ? "> 引用文字\n\n| 一 | 二 |\n| - | - |\n| 甲 | 乙 |\n\n$$\nx^2 + 1\n$$\n\n" : ""}`);
const markdown = "# 阅读精确定位\n\n" + sections.join("");
const target = "段落 21：这是相同的中文正文与 emoji 🌳。";
const targetOffset = markdown.indexOf(target);

function scrollToTop(locator: Locator) {
  return locator.evaluate(el => { const pane = el.closest<HTMLElement>(".preview-pane")!;
    pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientTop;
  });
}
function topPreview(pane: Locator) {
  return pane.evaluate(el => {
    const top = el.getBoundingClientRect().top + el.clientTop;
    return [...el.querySelectorAll<HTMLElement>("[data-reader-from]")].find(block => block.getBoundingClientRect().bottom > top + 1)?.textContent;
  });
}
function topSource(scroller: Locator) {
  return scroller.evaluate(el => {
    const top = el.getBoundingClientRect().top + el.clientTop;
    return [...el.querySelectorAll<HTMLElement>(".cm-line")].find(line => line.getBoundingClientRect().bottom > top + 1 && line.textContent?.trim())?.textContent;
  });
}
for (const theme of ["default", "paper-ink"] as const) test(`reading position follows the floating edit button in ${theme}, including both split panes and remembered modes`, async ({ page, request }) => {
  test.setTimeout(75_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(theme => localStorage.setItem("zhiye.interfaceTheme", theme), theme);
  await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const documentTitle = `${title}-${theme}-${Date.now()}`;
  const otherTitle = `另一篇-${theme}-${Date.now()}`;
  const unopenedTitle = `未打开-${theme}-${Date.now()}`;
  for (const name of [documentTitle, otherTitle, unopenedTitle]) {
    const response = await request.post("/api/documents", { headers, data: { title: name } });
    expect(response.ok()).toBe(true);
    const { document } = await response.json();
    expect((await request.patch(`/api/documents/${document.id}`, { headers, data: { revision: document.revision, markdown: name === documentTitle ? markdown.replace(/\n/gu, "\r\n") : "# B\n\n" + sections.join("") } })).ok()).toBe(true);
  }
  await page.goto("/");
  const documents = page.locator(".directory-document-row");
  await documents.getByRole("button", { name: documentTitle, exact: true }).click();
  const reader = page.locator(".cloud-reader");
  const readingTarget = reader.getByText(target, { exact: true });
  await expect(readingTarget).toHaveAttribute("data-reader-from", String(targetOffset));
  await expect(reader.locator("[data-source-offset]")).toHaveCount(0);
  await scrollToTop(readingTarget);
  await expect.poll(() => topPreview(reader)).toBe(target);
  await page.getByRole("button", { name: "编辑文章", exact: true }).click();
  const scroller = page.locator(".cm-scroller");
  const preview = page.locator(".editor-grid > .preview-pane");
  await expect(page.getByRole("button", { name: "边写边看", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => topSource(scroller)).toBe(target);
  await expect.poll(() => topPreview(preview)).toBe(target);
  await expect(page.locator(".cm-activeLineGutter")).toHaveText(String(markdown.slice(0, targetOffset).split("\n").length));
  const returnButton = page.getByRole("button", { name: "返回阅读" });
  await expect(returnButton).toHaveClass(/ui-button--primary/);
  const colors = await returnButton.evaluate(el => {
    const computed = getComputedStyle(el); return [computed.backgroundColor, computed.color];
  });
  expect(colors[0]).not.toBe("rgba(0, 0, 0, 0)");
  expect(colors[0]).not.toBe(colors[1]);

  // Direct preview scroll updates the source passively, without changing the caret.
  const later = "段落 27：这是相同的中文正文与 emoji 🌳。";
  await preview.dispatchEvent("wheel", { deltaY: 1 });
  await scrollToTop(preview.getByText(later, { exact: true }));
  await expect.poll(() => topSource(scroller)).toBe(later);
  await expect.poll(() => topPreview(preview)).toBe(later);
  // Wheel scroll in source aligns preview to exactly the same authored block.
  const nextText = "段落 28：这是相同的中文正文与 emoji 🌳。";
  const sourceTarget = scroller.locator(".cm-line").filter({ hasText: nextText });
  await expect(sourceTarget).toHaveCount(1);
  await scroller.hover();
  // Input marks source authoritative even if it was the previous sync target.
  await scroller.dispatchEvent("wheel", { deltaY: 1 });
  await sourceTarget.evaluate(el => {
    const pane = el.closest<HTMLElement>(".cm-scroller")!;
    pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientTop;
  });
  await expect.poll(() => topSource(scroller)).toBe(nextText);
  await expect.poll(() => topPreview(preview)).toBe(nextText);

  const mode = (label: string) => page.getByRole("button", { name: label, exact: true });
  await mode("编辑").click();
  await expect(mode("编辑")).toHaveAttribute("aria-pressed", "true");
  await expect(preview).toHaveCount(0);
  await documents.getByRole("button", { name: otherTitle, exact: true }).click();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await expect(mode("编辑")).toHaveAttribute("aria-pressed", "true");
  await mode("预览").click();
  await expect(mode("预览")).toHaveAttribute("aria-pressed", "true");
  await expect(scroller).toHaveCount(0);
  await documents.getByRole("button", { name: documentTitle, exact: true }).click();
  // A warm open tab retains its own editing mode, independent of the new default.
  await expect(mode("编辑")).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await documents.getByRole("button", { name: documentTitle, exact: true }).click();
  const afterReload = page.locator(".cloud-reader").getByText(target, { exact: true });
  // Real user scroll cancels any asynchronous saved reading-progress restore.
  await page.locator(".cloud-reader").dispatchEvent("wheel", { deltaY: 1 });
  await scrollToTop(afterReload);
  await expect.poll(() => topPreview(page.locator(".cloud-reader"))).toBe(target);
  await page.getByRole("button", { name: "编辑文章", exact: true }).click();
  await expect(mode("预览")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => topPreview(preview)).toBe(target);
  await expect(scroller).toHaveCount(0);
  await mode("边写边看").click();
  await expect.poll(() => topSource(scroller)).toBe(target);
  await expect.poll(() => topPreview(preview)).toBe(target);

  // Deliberately diverge the two scroll positions without marking a user
  // scroll input. The left viewport must win at return, not the saved caret,
  // server progress, last active pane, or right viewport.
  const returnTarget = "段落 23：这是相同的中文正文与 emoji 🌳。";
  const leftTarget = scroller.locator(".cm-line").filter({ hasText: returnTarget });
  await expect(leftTarget).toHaveCount(1);
  await leftTarget.evaluate(el => {
    const pane = el.closest<HTMLElement>(".cm-scroller")!;
    pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientTop;
  });
  await scrollToTop(preview.getByText(later, { exact: true }));
  await expect.poll(() => topSource(scroller)).toBe(returnTarget);
  await expect.poll(() => topPreview(preview)).toBe(later);
  await returnButton.click();
  await expect.poll(() => topPreview(reader)).toBe(returnTarget);

  // The return location is also the next floating-edit entry point.
  await page.getByRole("button", { name: "编辑文章", exact: true }).click();
  await expect.poll(() => topSource(scroller)).toBe(returnTarget);
  await mode("编辑").click();
  await expect.poll(() => topSource(scroller)).toBe(returnTarget);
  await returnButton.click();
  await expect.poll(() => topPreview(reader)).toBe(returnTarget);

  await page.getByRole("button", { name: "编辑文章", exact: true }).click();
  await mode("预览").click();
  await preview.dispatchEvent("wheel", { deltaY: 1 });
  await scrollToTop(preview.getByText(later, { exact: true }));
  await expect.poll(() => topPreview(preview)).toBe(later);
  await returnButton.click();
  await expect.poll(() => topPreview(reader)).toBe(later);

  // A real edit shifts every later offset. Returning after discarding must
  // preserve the visible paragraph in the saved document, not the dirty offset.
  await page.getByRole("button", { name: "编辑文章", exact: true }).click();
  await mode("编辑").click();
  await expect.poll(() => topSource(scroller)).toBe(later);
  const content = scroller.locator(".cm-content");
  await content.press("Control+Home");
  await page.keyboard.insertText("# 待放弃的新标题\n\n".repeat(12));
  // Navigate within the source by keyboard (CodeMirror virtualizes long docs).
  await content.press("Control+End");
  await expect.poll(() => scroller.evaluate(el => el.scrollTop > 0)).toBe(true);
  const discardTarget = await topSource(scroller);
  expect(discardTarget).toBeTruthy();
  await returnButton.click();
  const dialog = page.getByRole("alertdialog", { name: "存在未保存修改" });
  await dialog.getByRole("button", { name: "继续并放弃" }).click();
  await expect(reader).toBeVisible();
  await expect(reader.getByText("待放弃的新标题", { exact: true })).toHaveCount(0);
  const atEnd = () => reader.evaluate(el => el.scrollTop / Math.max(1, el.scrollHeight - el.clientHeight));
  await expect.poll(atEnd).toBeGreaterThan(.75);

  // A later explicit navigation must not resurrect the prior document handoff.
  await documents.getByRole("button", { name: unopenedTitle, exact: true }).click();
  await expect(reader.getByText("B", { exact: true })).toBeVisible();
  await expect(reader).not.toContainText(title);
  await expect.poll(() => reader.evaluate(el => el.scrollTop)).toBe(0);
});


