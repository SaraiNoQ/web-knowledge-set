import { expect, test } from "@playwright/test";

// Paper extraction refuses to start unless AI is enabled, and the server is
// shared by every spec file, so state the prerequisite here rather than inherit
// whatever the seed or an earlier suite left behind.
test.beforeEach(async ({ request }) => {
  const response = await request.get("/api/settings/llm");
  const settings = await response.json() as {
    enabled: boolean;
    target: string;
    remote: { endpointUrl: string; model: string };
    local: { endpointUrl: string; model: string; trusted: boolean };
    revision: number;
  };
  const { local } = settings;
  if (settings.enabled && settings.target === "local" && local.endpointUrl && local.model && local.trusted) return;
  const enabled = await request.put("/api/settings/llm", {
    data: { enabled: true, target: "local", remote: settings.remote, local, revision: settings.revision },
    headers: { "X-Zhiye-Data-Epoch": response.headers()["x-zhiye-data-epoch"] },
  });
  expect(enabled.ok()).toBe(true);
});

test("imports a paper and opens the bilingual page reader", async ({ page }) => {
  await page.goto("/");
  // The onboarding screen can render after this check, so wait for the button
  // rather than testing for it once and skipping the click.
  await page.getByRole("button", { name: "稍后设置" }).click({ timeout: 5_000 }).catch(() => undefined);

  await expect(page.getByRole("button", { name: "导入", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "导入", exact: true }).click();
  await page.getByRole("button", { name: "论文 PDF", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导入" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "上传文件" }).click();
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "e2e-paper.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.7\nE2E fixture\n", "ascii"),
  });
  await dialog.getByRole("button", { name: "添加论文" }).click();

  await expect(page.getByRole("heading", { name: "E2E 论文" })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("一篇 E2E 论文。", { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("中文对照 · 第 1 页", { exact: true })).toBeVisible();
  const fontSize = page.getByRole("combobox", { name: "中文字号", exact: true });
  await expect(page.locator(".paper-reader-block p")).toHaveCSS("font-size", "14px");
  await fontSize.click();
  await page.getByRole("option", { name: "20 px", exact: true }).click();
  await expect(page.locator(".paper-reader-block p")).toHaveCSS("font-size", "20px");
  await expect(page.locator(".paper-reader-zoom span")).toHaveText("100%");
  await page.reload();
  await page.locator(".directory-title").filter({ hasText: /^E2E 论文$/ }).click();
  await expect(page.locator(".paper-reader-block p")).toHaveCSS("font-size", "20px");


  await page.getByRole("button", { name: "编辑译文" }).click();
  await expect(page.locator(".paper-reader-pages button").first()).toBeDisabled();
  await expect(page.locator("textarea")).toHaveCount(1);
  await expect(page.locator("textarea")).toHaveCSS("font-size", "20px");
  await page.locator("textarea").fill("修改后的论文译文。");
  await page.getByRole("button", { name: "保存本页" }).click();
  await expect(page.locator(".paper-reader-notice")).toContainText("本页译文已保存。");
  await page.getByRole("button", { name: "整理为文章", exact: true }).click();
  await expect(page.getByLabel("Markdown 编辑器")).toContainText("修改后的论文译文。");
  await expect(page.getByLabel("Markdown 编辑器")).toContainText("## 第 1 页");
  await page.locator(".directory-title").filter({ hasText: /^E2E 论文$/ }).click();
  await expect(page.locator(".paper-reader-block p")).toHaveCSS("font-size", "20px");


  await page.getByRole("button", { name: "更多操作：E2E 论文", exact: true }).click();
  await page.getByRole("dialog", { name: "操作：E2E 论文", exact: true }).getByRole("button", { name: "删除资料" }).click();
  const trashResponse = page.waitForResponse((response) => response.request().method() === "DELETE" && /^\/api\/documents\/[^/]+$/u.test(new URL(response.url()).pathname));
  await page.getByRole("alertdialog", { name: "删除资料" }).getByRole("button", { name: "删除资料" }).click();
  expect((await trashResponse).status()).toBe(200);
  await expect(page.getByRole("navigation", { name: "目录分类" }).getByRole("button", { name: "回收站", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "永久删除：E2E 论文" })).toBeVisible();
  await page.getByRole("button", { name: "永久删除：E2E 论文" }).click();
  await page.getByRole("alertdialog", { name: "永久删除" }).getByRole("button", { name: "永久删除" }).click();
  await expect(page.getByRole("button", { name: "E2E 论文", exact: true })).toHaveCount(0);
});

// A valid one-page PDF, so PDF.js really rasterises the page and the zoom can
// be measured instead of assumed.
function minimalPdf() {
  const content = "0 0 1 rg 60 60 480 640 re f\n";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const startxref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`;
  return Buffer.from(pdf, "ascii");
}

test("the reader scrolls its own panes, zooms the page, and resizes the split", async ({ page }) => {
  const reader = page.getByRole("region", { name: "论文阅读", exact: true });
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByRole("button", { name: "稍后设置" }).click({ timeout: 5_000 }).catch(() => undefined);
  await page.getByRole("button", { name: "导入", exact: true }).click();
  await page.getByRole("button", { name: "论文 PDF", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导入" });
  await dialog.getByRole("button", { name: "上传文件" }).click();
  await dialog.locator('input[type="file"]').setInputFiles({ name: "layout.pdf", mimeType: "application/pdf", buffer: minimalPdf() });
  await dialog.getByRole("button", { name: "添加论文" }).click();
  await expect(page.getByRole("heading", { name: "E2E 论文" })).toBeVisible({ timeout: 10_000 });

  // Registering a page count is the same call the renderer makes; asking for 60
  // pages gives the rail more entries than any viewport can show.
  const paperId = (await page.locator(".paper-reader").getAttribute("data-paper-id"))!;
  expect(paperId).toBeTruthy();
  await page.evaluate(async (id) => {
    const epoch = (await fetch("/api/settings/onboarding")).headers.get("x-zhiye-data-epoch");
    await fetch(`/api/papers/${id}/page-renders`, { method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch! }, body: JSON.stringify({ pageCount: 60 }) });
  }, paperId);
  await page.reload();
  await page.getByRole("button", { name: /^(?:layout\.pdf|E2E 论文)$/u }).first().click();
  await expect(page.getByRole("heading", { name: "E2E 论文" })).toBeVisible({ timeout: 15_000 });

  // The page rail keeps a fixed height and scrolls, rather than growing the page.
  const rail = await page.locator(".paper-reader-pages").evaluate((element) => ({
    client: element.clientHeight,
    scroll: element.scrollHeight,
    overflowY: getComputedStyle(element).overflowY,
  }));
  expect(rail.overflowY).toBe("auto");
  expect(rail.scroll).toBeGreaterThan(rail.client);
  const readerFits = await page.locator(".paper-reader").evaluate((element) => element.scrollHeight <= element.clientHeight + 1);
  expect(readerFits).toBe(true);

  // The content area is exactly one reading viewport tall and the reader's own header
  // sits above it in the page flow, so scrolling past the header and the app
  // chrome leaves the paper filling the reading area with nothing left over below it.
  for (const width of [1440, 1000, 800]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(async () => page.evaluate(() => {
      const body = document.querySelector(".paper-reader-body") as HTMLElement;
      return Math.abs(Math.round(body.clientHeight - document.querySelector(".reader-main")!.clientHeight));
    })).toBeLessThanOrEqual(2);
    const atBottom = await page.evaluate(() => {
      const reader = document.querySelector(".reader-main") as HTMLElement;
      reader.scrollTo(0, 100_000);
      const body = document.querySelector(".paper-reader-body") as HTMLElement;
      const header = document.querySelector(".paper-reader-header") as HTMLElement;
      const rect = body.getBoundingClientRect();
      return {
        top: Math.round(rect.top),
        bottom: Math.round(rect.bottom),
        inner: Math.round(reader.getBoundingClientRect().bottom),
        readerTop: Math.round(reader.getBoundingClientRect().top),
        headerBottom: Math.round(header.getBoundingClientRect().bottom),
        scrolled: Math.round(reader.scrollTop),
      };
    });
    // The chrome and the reader's header must be scrollable away, and the paper
    // must then fill the reading area exactly.
    expect(atBottom.scrolled).toBeGreaterThan(0);
    expect(atBottom.headerBottom).toBeLessThanOrEqual(atBottom.readerTop + 1);
    expect(Math.abs(atBottom.top - atBottom.readerTop)).toBeLessThanOrEqual(2);
    expect(Math.abs(atBottom.bottom - atBottom.inner)).toBeLessThanOrEqual(2);
    await page.locator(".reader-main").evaluate((element) => element.scrollTo(0, 0));
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // Zoom really rescales the rendered page, and the pane scrolls it rather than
  // pushing the layout taller.
  const canvasWidth = () => page.locator(".paper-reader-pdf-scroll canvas").evaluate((element) => Math.round(element.getBoundingClientRect().width));
  // Wait for the viewport resize to finish before comparing font-only changes.
  await expect.poll(async () => Math.abs(await canvasWidth() - await page.locator(".paper-reader-pdf-scroll").evaluate((pane) => pane.clientWidth - 2))).toBeLessThanOrEqual(1);
  const fitted = await canvasWidth();
  await page.getByRole("combobox", { name: "中文字号", exact: true }).click();
  await page.getByRole("option", { name: "24 px", exact: true }).click();
  await expect(page.locator(".paper-reader-block p").first()).toHaveCSS("font-size", "24px");
  expect(await canvasWidth()).toBe(fitted);
  await reader.getByRole("button", { name: "下一页", exact: true }).click();
  await reader.getByRole("button", { name: "上一页", exact: true }).click();
  await expect(page.locator(".paper-reader-block p").first()).toHaveCSS("font-size", "24px");

  expect(fitted).toBeGreaterThan(0);
  await page.getByRole("button", { name: "放大" }).click();
  await page.getByRole("button", { name: "放大" }).click();
  await page.getByRole("button", { name: "放大" }).click();
  await expect(page.locator(".paper-reader-zoom span")).toHaveText("160%");
  await expect.poll(canvasWidth).toBeGreaterThan(fitted + 50);
  const pane = await page.locator(".paper-reader-pdf-scroll").evaluate((element) => ({ client: element.clientHeight, scroll: element.scrollHeight, overflowY: getComputedStyle(element).overflowY }));
  expect(pane.overflowY).toBe("auto");
  expect(pane.scroll).toBeGreaterThan(pane.client);
  await page.getByRole("button", { name: "重置大小" }).click();
  await expect(page.locator(".paper-reader-zoom span")).toHaveText("100%");

  // The divider drags to a new split, and the arrow keys nudge it for keyboards.
  const split = page.getByRole("separator", { name: "调整原文与译文的宽度" });
  expect(await split.getAttribute("aria-valuenow")).toBe("50");
  await expect(page.locator(".paper-reader-pdf-scroll")).toHaveAttribute("tabindex", "0");
  await expect(page.locator(".paper-reader-translation-scroll")).toHaveAttribute("tabindex", "0");
  const beforeDrag = await canvasWidth();
  const rect = await split.boundingBox();
  expect(rect).not.toBeNull();
  await page.mouse.move(rect!.x + rect!.width / 2, rect!.y + rect!.height / 2);
  await page.mouse.down();
  await page.mouse.move(rect!.x + rect!.width / 2 - 280, rect!.y + rect!.height / 2, { steps: 12 });
  await page.mouse.up();
  await expect.poll(async () => Number(await split.getAttribute("aria-valuenow"))).toBeLessThan(30);
  // Narrowing the pane re-fits the page into it rather than leaving the page at
  // the width it was first drawn with.
  await expect.poll(canvasWidth).toBeLessThan(beforeDrag - 50);
  await split.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => Number(await split.getAttribute("aria-valuenow"))).toBeGreaterThan(20);

  // The removed provenance column must not come back.
  await expect(page.locator(".paper-reader-inspector")).toHaveCount(0);

  // Below the breakpoint the panes stack and are taller than any viewport, so
  // the reader has to stop pinning its height: a fixed box with nothing able to
  // scroll would spill the lower pane over the page.
  await page.setViewportSize({ width: 720, height: 800 });
  await expect(page.locator(".paper-reader-split")).toBeHidden();
  const stacked = await page.locator(".paper-reader").evaluate((reader) => {
    const pdf = document.querySelector(".paper-reader-pdf-page") as HTMLElement;
    const translation = document.querySelector(".paper-reader-translation") as HTMLElement;
    return {
      sameRow: Math.abs(pdf.getBoundingClientRect().top - translation.getBoundingClientRect().top) < 8,
      clipped: reader.scrollHeight > reader.clientHeight + 1,
    };
  });
  expect(stacked.sameRow).toBe(false);
  expect(stacked.clipped).toBe(false);
  await page.setViewportSize({ width: 390, height: 844 });
  const fontControl = page.getByRole("combobox", { name: "中文字号", exact: true });
  await fontControl.scrollIntoViewIfNeeded();
  const fontBounds = await fontControl.boundingBox();
  const nextBounds = await reader.getByRole("button", { name: "下一页", exact: true }).boundingBox();
  expect(fontBounds!.x).toBeGreaterThanOrEqual(0);
  expect(nextBounds!.x + nextBounds!.width).toBeLessThanOrEqual(390);
  await fontControl.click();
  await page.getByRole("option", { name: "12 px", exact: true }).click();
  await expect(page.locator(".paper-reader-block p").first()).toHaveCSS("font-size", "12px");
  await page.setViewportSize({ width: 1440, height: 900 });

  // The "论文" view narrows the very same listing to paper knowledge.
  const paperListing = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === "/api/documents" && url.searchParams.get("kind") === "paper";
  });
  await page.getByRole("navigation", { name: "目录分类" }).getByRole("button", { name: "论文", exact: true }).click();
  await paperListing;
  await expect(page.locator(".directory-title", { hasText: /^E2E 论文$/ })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "目录分类" }).getByRole("button", { name: "论文", exact: true })).toHaveAttribute("aria-pressed", "true");
  // Reopen it so the cleanup below still trashes the document the reader holds.
  await page.locator(".directory-title", { hasText: /^E2E 论文$/ }).click();
  await expect(page.getByRole("heading", { name: "E2E 论文" })).toBeVisible({ timeout: 15_000 });

  await page.getByRole("button", { name: "更多操作：E2E 论文", exact: true }).click();
  await page.getByRole("dialog", { name: "操作：E2E 论文", exact: true }).getByRole("button", { name: "删除资料" }).click();
  await page.getByRole("alertdialog", { name: "删除资料" }).getByRole("button", { name: "删除资料" }).click();
  await page.getByRole("button", { name: "永久删除：E2E 论文" }).click();
  await page.getByRole("alertdialog", { name: "永久删除" }).getByRole("button", { name: "永久删除" }).click();
  await expect(page.getByRole("button", { name: "E2E 论文", exact: true })).toHaveCount(0);
});

test("automatically restores the PDF and translation reading positions", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 640 });
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.goto("/");
  await page.getByRole("button", { name: "导入", exact: true }).click();
  await page.getByRole("button", { name: "论文 PDF", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导入" });
  await dialog.getByRole("button", { name: "上传文件" }).click();
  await dialog.locator('input[type="file"]').setInputFiles({ name: "restore-paper.pdf", mimeType: "application/pdf", buffer: minimalPdf() });
  await dialog.getByRole("button", { name: "添加论文" }).click();
  await expect(page.locator(".paper-reader-block p")).toHaveText("一篇 E2E 论文。", { timeout: 10_000 });
  await expect(page.locator("canvas[data-rendered-page='1']")).toBeVisible();
  const paperId = (await page.locator(".paper-reader").getAttribute("data-paper-id"))!;
  await page.getByRole("button", { name: "编辑译文", exact: true }).click();
  await page.locator("textarea").fill("用于验证中文对照的自动恢复位置。\n".repeat(100));
  await page.getByRole("button", { name: "保存本页", exact: true }).click();
  await expect(page.locator(".paper-reader-notice")).toContainText("本页译文已保存");
  const response = await request.get(`/api/documents/${paperId}`), document = await response.json();
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": response.headers()["x-zhiye-data-epoch"] };
  const title = `论文位置恢复${Date.now()}`;
  expect((await request.patch(`/api/documents/${paperId}`, { headers, data: { revision: document.revision, title } })).ok()).toBe(true);
  const progress = await (await request.get(`/api/study/documents/${paperId}/progress`)).json();
  expect((await request.put(`/api/study/documents/${paperId}/progress`, { headers, data: { revision: progress?.revision ?? 0, documentRevision: document.revision + 1, fraction: .6, anchor: null, read: false } })).ok()).toBe(true);
  await page.reload();
  await page.locator(".library-directory").getByRole("button", { name: title, exact: true }).click();
  for (const selector of [".paper-reader-pdf-scroll", ".paper-reader-translation-scroll"]) {
    await expect.poll(() => page.locator(selector).evaluate((pane) => pane.scrollTop / Math.max(1, pane.scrollHeight - pane.clientHeight))).toBeCloseTo(.6, 2);
  }
});
