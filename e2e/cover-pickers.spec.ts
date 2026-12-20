import { expect, test, type Locator, type Page } from "@playwright/test";

const layouts = ["A · 翻阅画廊", "B · 样本图鉴", "C · 抽取书脊"];
const palettes = ["1 · 纸样色扇", "2 · 四季色笺", "3 · 手调墨盘"];
const button = (page: Page | Locator, name: string) => page.getByRole("button", { name, exact: true });

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("zhiye.interfaceTheme", "paper-ink"));
  await page.route("**/health", (route) => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.goto("/");
});

test("paper ink offers nine live combinations, defaults to C+1 and remembers only the picker preferences", async ({ page }) => {
  const writes: string[] = [];
  page.on("request", (req) => {
    if (/\/api\/home/.test(req.url()) && req.method() !== "GET") writes.push(req.url());
  });
  const settings = async () => {
    await button(page, "设置").click();
    await button(page, "书封设计").click();
  };
  await settings();
  await expect(button(page, layouts[2])).toHaveAttribute("aria-pressed", "true");
  await expect(button(page, palettes[0])).toHaveAttribute("aria-pressed", "true");
  const preview = page.getByRole("region", { name: "书封效果预览" });
  const proof = preview.locator(".home-cover-preview .article-cover");
  await expect(proof).toHaveAttribute("data-cover-skin", "mountains");
  const skin = preview.getByRole("group", { name: "书封版式" });
  const color = preview.getByRole("group", { name: "书封配色" });
  for (const layout of layouts) {
    await button(page, layout).click();
    for (const palette of palettes) {
      await button(page, palette).click();
      await expect(skin.locator("button")).toHaveCount(12);
      await expect(color.locator("[data-option]")).toHaveCount(12);
      // Motion reduction must not collapse a fan, gallery or color wheel to one hit target.
      for (const parent of [skin, color]) {
        const distinct = await parent
          .locator("[data-option]:visible")
          .evaluateAll((elements) => new Set(elements.map((el) => Math.round(el.getBoundingClientRect().x))).size);
        expect(distinct).toBeGreaterThan(4);
      }
      await button(preview, "下一款版式").click();
      await expect(skin.locator('[aria-pressed="true"]')).toHaveCount(1);
      await button(color, "麦黄").click();
      await expect(button(color, "麦黄")).toHaveAttribute("aria-pressed", "true");
    }
  }
  await button(page, layouts[1]).click();
  await button(skin, "竹影").click();
  await expect(proof).toHaveAttribute("data-cover-skin", "bamboo");
  await page.reload();
  await settings();
  await expect(button(page, layouts[1])).toHaveAttribute("aria-pressed", "true");
  await expect(button(page, palettes[2])).toHaveAttribute("aria-pressed", "true");
  await expect(proof).toHaveAttribute("data-cover-skin", "mountains");
  await button(page, "恢复默认").click();
  await expect(button(page, layouts[2])).toHaveAttribute("aria-pressed", "true");
  await expect(button(page, palettes[0])).toHaveAttribute("aria-pressed", "true");
  expect(writes).toEqual([]);
});

test("hovering is temporary, dragging commits, and a custom illustrated cover survives a refresh", async ({ page, request }) => {
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"]! };
  const title = "书封交互验证" + Date.now();
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  const open = async () => {
    await button(page, "布置首页").click();
    const searched = page.waitForResponse(
      (response) => new URL(response.url()).searchParams.get("q") === title && new URL(response.url()).pathname === "/api/home",
    );
    await page.getByRole("textbox", { name: "搜索首页候选文章" }).fill(title);
    await searched;
    await expect(page.locator(".home-article-select")).toHaveCount(1);
    await expect(page.locator(".home-article-select strong")).toHaveText(title);
  };
  await open();
  const preview = page.getByRole("region", { name: "文章封面设置" });
  const proof = preview.locator(".home-cover-preview .article-cover");
  const save = button(page, "保存布置");
  await button(preview, "潮汐").hover();
  await expect(proof).toHaveAttribute("data-cover-skin", "tides");
  await page.mouse.move(0, 0);
  await expect(proof).toHaveAttribute("data-cover-skin", "classic");
  await expect(save).toBeDisabled();
  const fan = (await preview.locator(".ink-colors--fan").boundingBox())!;
  const x = fan.x + fan.width / 2,
    y = fan.y + fan.height - 14;
  await page.mouse.move(x - 85, y - 68);
  await page.mouse.down();
  await page.mouse.move(x + 90, y - 55, { steps: 8 });
  await page.mouse.up();
  await page.mouse.move(0, 0);
  await expect(button(preview, "靛夜")).toHaveAttribute("aria-pressed", "true");
  await expect(save).toBeEnabled();
  await page.getByRole("region", { name: "首页布置" }).getByRole("button", { name: "返回首页" }).click();
  await button(page, "放弃修改").click();
  await button(page, "设置").click();
  await button(page, "书封设计").click();
  await button(page, layouts[0]).click();
  await button(page, palettes[2]).click();
  await button(page, "返回列表").click();
  await open();
  await page.getByRole("checkbox", { name: "在首页展示：" + title, exact: true }).check();
  const flow = (await preview.locator(".ink-skins--flow").boundingBox())!;
  await page.mouse.move(flow.x + flow.width * 0.75, flow.y + flow.height / 2);
  await page.mouse.down();
  await page.mouse.move(flow.x + flow.width * 0.3, flow.y + flow.height / 2, { steps: 9 });
  await page.mouse.up();
  await page.mouse.move(0, 0);
  await expect(proof).toHaveAttribute("data-cover-skin", "mountains");
  const slider = preview.getByRole("slider", { name: "明暗" });
  await slider.press("ArrowLeft");
  const chosen = await preview.locator('input[type="color"]').inputValue();
  await expect(proof).toHaveClass(/article-cover--custom/);
  await button(preview, "放大书封").click();
  await expect(page.getByRole("dialog", { name: "书封预览" }).locator("use")).toHaveAttribute("href", "#book-mountains");
  await page.keyboard.press("Escape");
  await save.click();
  await expect(page.locator(".home-folder-tabs")).toBeVisible();
  await page.reload();
  const saved = button(page, "阅读： " + title).locator(".article-cover");
  await expect(saved).toHaveAttribute("data-cover-skin", "mountains");
  await expect(saved).toHaveCSS("--cover-paper", chosen);
  const home = await (await request.get("/api/home?manage=true&q=" + encodeURIComponent(title))).json();
  expect(home.items[0]).toMatchObject({
    documentId: document.id,
    color: chosen,
    skin: "mountains",
  });
  // The shared test server is reused by other bookshelf scenarios.
  const { documentId, position, color, skin, coverHash, shortTitle, fit } = home.items[0];
  const result = await request.put("/api/home", {
    headers,
    data: { revision: home.revision, changes: [{ documentId, position, color, skin, coverHash, shortTitle, fit, featured: false }] },
  });
  expect(result.ok()).toBe(true);
});
