import { expect, test } from "@playwright/test";

// Exercise platform selection independently of the machine running Chromium.
// This checks CSS and font delivery, not the native Windows rasterizer.
test.use({ viewport: { width: 1366, height: 820 }, reducedMotion: "reduce" });
test.beforeEach(async ({ page }) => {
  await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
});

for (const scale of [1, 1.25, 1.5]) test.describe(`Windows Web at ${scale}x`, () => {
  test.use({ deviceScaleFactor: scale, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36" });

  test("paper ink uses local variable faces, stable icons and themed scrollers", async ({ page, request }) => {
    const listing = await request.get("/api/documents");
    const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
    const title = `纸墨排版 ${scale}`;
    const { document: doc } = await (await request.post("/api/documents", { headers, data: { title } })).json();
    const markdown = "## 从一句话开始\n\n阅读、记录与写作。Mixed text 0123\n\n".repeat(45);
    expect((await request.patch(`/api/documents/${doc.id}`, { headers, data: { revision: doc.revision, markdown } })).ok()).toBe(true);

    const fonts: string[] = [];
    page.on("request", request => { if (/noto-(sans|serif)-sc/.test(request.url())) fonts.push(request.url()); });
    await page.goto("/");
    const root = page.locator("html");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const theme = page.getByRole("combobox", { name: "界面主题" });
    await theme.click();
    expect(fonts).toHaveLength(0);
    await page.getByRole("option", { name: "纸墨", exact: true }).click();
    await expect(root).toHaveAttribute("data-ink-windows", "");
    await page.getByRole("button", { name: "返回列表" }).click();
    await page.locator(".library-directory").getByRole("button", { name: title, exact: true }).click();
    const reader = page.locator(".cloud-reader");
    const text = reader.locator(".markdown-preview p").first();
    const heading = reader.locator(".ink-article-head");
    await expect(heading).toHaveCSS("background-color", "rgb(244, 242, 235)");
    await expect(text).toHaveCSS("font-family", /^"Noto Sans SC Variable"/);
    await expect.poll(() => fonts.some(url => url.includes("noto-sans-sc"))).toBe(true);
    const checkFont = (family: string, weight: number) => page.evaluate(async ({ family, weight }) => {
      await document.fonts.ready;
      const faces = await document.fonts.load(`${weight} 16px "${family}"`, "阅读");
      return faces.length > 0 && faces.every(face => face.status === "loaded" && face.weight.includes(" "));
    }, { family, weight });
    expect(await checkFont("Noto Sans SC Variable", 430)).toBe(true);
    expect(await checkFont("Noto Sans SC Variable", 590)).toBe(true);
    await expect(page.locator(".directory-title[aria-current=true]")).toHaveCSS("font-weight", "590");
    await expect(page.locator(".ink-library-tabs svg path").first()).toHaveCSS("vector-effect", "non-scaling-stroke");
    const wordmark = page.locator(".ink-brand img.zhiye-brand-mark");
    await expect(wordmark).toBeVisible();
    await expect(wordmark).toHaveAttribute("src", "/favicon-paper-ink.svg");
    await expect.poll(() => wordmark.evaluate((image: HTMLImageElement) =>
      image.complete && image.naturalWidth > 0 && image.naturalHeight > 0)).toBe(true);
    const scrollbar = () => reader.evaluate(el => {
      const style = (part: string) => getComputedStyle(el, "::-webkit-scrollbar" + part);
      return [style("").width, style("-thumb").backgroundColor, style("-track").backgroundColor, style("-button").display];
    });
    await page.mouse.move(0, 0);
    expect(await scrollbar()).toEqual(["11px", "rgb(168, 178, 170)", "rgba(0, 0, 0, 0)", "none"]);
    await expect(reader).toHaveCSS("scrollbar-gutter", "stable");
    await reader.evaluate(el => { el.scrollTop = 150; });
    expect(await reader.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await reader.evaluate(el => { el.scrollTop = 0; });
    await reader.getByRole("combobox", { name: "页面风格" }).click();
    await page.getByRole("option", { name: "书刊" }).click();
    await expect(text).toHaveCSS("font-family", /^"Noto Serif SC Variable"/);
    expect(await checkFont("Noto Serif SC Variable", 750)).toBe(true);
    expect(fonts.every(url => new URL(url).origin === new URL(page.url()).origin)).toBe(true);
    await page.locator(".ink-foot").getByRole("button", { name: "深色外观" }).click();
    await expect(root).toHaveAttribute("data-theme", "dark");
    expect((await scrollbar())[1]).toBe("rgb(98, 115, 109)");
    await expect(heading).toHaveCSS("background-color", "rgb(30, 40, 39)");
    for (const width of [1280, 1024, 900]) {
      await page.setViewportSize({ width, height: 760 });
      for (const selector of [".ink-topbar", ".ink-library-tabs", ".reader-sidebar-content", ".cloud-reader"]) {
        expect(await page.locator(selector).evaluate(el => el.scrollWidth - el.clientWidth), selector).toBeLessThanOrEqual(1);
      }
    }
    await page.emulateMedia({ forcedColors: "active" });
    await expect(reader).toHaveCSS("scrollbar-color", "auto");
    await page.emulateMedia({ forcedColors: "none" });
    await page.locator(".ink-foot").getByRole("button", { name: "设置" }).click();
    await theme.click();
    await page.getByRole("option", { name: "默认", exact: true }).click();
    await expect(root).not.toHaveAttribute("data-ink-windows", "");
    await expect(root).not.toHaveCSS("font-family", /Noto Sans SC Variable/);
  });
});

test("Mac paper ink keeps system fonts and does not request the Windows bundle", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", request => { if (/windows-fonts|noto-(sans|serif)-sc/.test(request.url())) requests.push(request.url()); });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" });
    localStorage.setItem("zhiye.interfaceTheme", "paper-ink");
  });
  await page.goto("/");
  await expect(page.locator(".ink-topbar")).toHaveCSS("font-family", /PingFang SC/);
  await expect(page.locator(".ink-library-tabs svg path").first()).toHaveCSS("vector-effect", "none");
  await expect(page.locator("html")).not.toHaveAttribute("data-ink-windows", "");
  expect(requests).toEqual([]);
});
