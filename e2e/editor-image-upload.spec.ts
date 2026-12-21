import { expect, test, type Locator } from "@playwright/test";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC";

async function paste(editor: Locator, image?: string) {
  await editor.evaluate((element, data) => {
    const clipboardData = new DataTransfer();
    if (data) clipboardData.items.add(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], "screenshot.png", { type: "image/png" }));
    else clipboardData.setData("text/plain", "普通文本");
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, image);
}

test("editor inserts an uploaded or pasted raster image and rejects invalid image data before requesting storage", async ({ page, request }) => {
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = "编辑器插图验证";
  const { document } = await (await request.post("/api/documents", { headers, data: { title } })).json();
  const assetPath = `/api/documents/${document.id}/assets`;
  const rejected = await request.post(assetPath, { headers: { ...headers, "Content-Type": "image/png" },
    data: Buffer.from("not an image") });
  expect(rejected.status()).toBe(422);
  expect(await (await request.get(assetPath)).json()).toEqual([]);
  const writes: string[] = [];
  page.on("request", req => {
    if (req.method() === "POST" && new URL(req.url()).pathname === `/api/documents/${document.id}/assets`) writes.push(req.headers()["content-type"]);
  });
  await page.goto("/");
  const defer = page.getByRole("button", { name: "稍后设置", exact: true });
  if (await defer.isVisible()) await defer.click();
  await page.getByRole("button", { name: title, exact: true }).click();
  const editor = page.getByLabel("Markdown 编辑器");
  await editor.fill("第一段");
  await editor.press("ControlOrMeta+End");
  let releaseFirst = () => {};
  const firstHeld = new Promise<void>(resolve => { releaseFirst = resolve; });
  let dispatched = false;
  await page.route(`**/api/documents/${document.id}/assets`, async route => {
    if (!dispatched && route.request().method() === "POST") {
      dispatched = true;
      await firstHeld;
    }
    await route.continue();
  });
  const choose = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "插入图片", exact: true }).click();
  await (await choose).setFiles({ name: "screenshot.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
  const status = page.locator(".editor-image-status");
  try {
    await expect.poll(() => dispatched).toBe(true);
    await editor.press("ControlOrMeta+Home");
    await page.keyboard.insertText("新增的");
    await paste(editor, png);
    await expect(status).toContainText("本次未粘贴");
  } finally { releaseFirst(); }
  await expect(status).toHaveText("图片已插入，保存文档后保留。");
  const images = page.locator(".markdown-preview img[alt='图片']");
  await expect(images).toHaveCount(1);
  await expect(page.locator(".markdown-preview p").first()).toHaveText("新增的第一段");
  await expect.poll(() => images.first().evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
  await editor.press("ControlOrMeta+End");
  await paste(editor, png);
  await expect(images).toHaveCount(2);
  const picker = page.locator(".markdown-format-toolbar input[type=file]");
  await picker.setInputFiles({ name: "damaged.png", mimeType: "image/png", buffer: Buffer.from("not a picture") });
  await expect(status).toHaveAttribute("data-error", "true");
  expect(writes).toEqual(["image/png", "image/png"]);
  await editor.press("ControlOrMeta+End");
  await paste(editor);
  await expect(editor).toContainText("普通文本");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.locator(".save-indicator > span[aria-live]")).toHaveText("已保存");
  await page.reload();
  await page.getByRole("button", { name: title, exact: true }).click();
  await expect(images).toHaveCount(2);
  await expect.poll(() => images.first().evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
});
