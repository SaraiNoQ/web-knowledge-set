import { expect, test } from "@playwright/test";

test("image worker preserves small auto uploads and sends fewer PNG bytes in performance mode", async ({ page, request }) => {
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const { document: doc } = await (await request.post("/api/documents", { headers, data: { title: "图片压缩测试" } })).json();
  const requests: Array<{ bytes: number; width: number; height: number }> = [];
  page.on("request", req => {
    if (req.method() !== "POST" || !req.url().endsWith(`/${doc.id}/assets`)) return;
    const png = req.postDataBuffer();
    if (png) requests.push({ bytes: png.length, width: png.readUInt32BE(16), height: png.readUInt32BE(20) });
  });
  await page.goto("/");
  const defer = page.getByRole("button", { name: "稍后设置", exact: true });
  if (await defer.isVisible()) await defer.click();
  await page.getByRole("button", { name: "图片压缩测试", exact: true }).click();
  const picker = page.locator(".markdown-format-toolbar input[type=file]");
  const status = page.locator(".editor-image-status");
  const fixture = async (side: number, noise: boolean) => Buffer.from(await page.evaluate(({ side, noise }) => {
    const canvas = document.createElement("canvas");
    canvas.width = side; canvas.height = noise ? side : 40;
    const context = canvas.getContext("2d")!;
    if (noise) {
      const frame = context.createImageData(side, side);
      let seed = 1643;
      for (let i = 0; i < frame.data.length; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        frame.data[i] = i % 4 === 3 ? 255 : seed >>> 24;
      }
      context.putImageData(frame, 0, 0);
    } else {
      context.fillStyle = "rgba(43,110,159,.65)";
      context.fillRect(0, 0, side, 40);
    }
    return canvas.toDataURL("image/png").split(",")[1]!;
  }, { side, noise }), "base64");
  const upload = async (image: Buffer, mode: string, index: number) => {
    await page.evaluate(mode => localStorage.setItem("zhiye:image-compression", mode), mode);
    await picker.setInputFiles({ name: "sample.png", mimeType: "image/png", buffer: image });
    await expect.poll(() => requests.length).toBe(index + 1);
    await expect(status).toHaveText("图片已插入，保存文档后保留。");
    return requests[index]!;
  };
  const small = await fixture(1800, false);
  expect(small.length).toBeLessThan(512 * 1024);
  expect(await upload(small, "auto", 0)).toMatchObject({ width: 1800, height: 40 });
  const large = await fixture(1150, true);
  expect(large.length).toBeGreaterThan(2 * 1024 * 1024);
  const quality = await upload(large, "quality", 1);
  const performance = await upload(large, "performance", 2);
  expect(performance.bytes).toBeLessThan(quality.bytes);
  expect(await upload(large, "auto", 3)).toEqual(performance);
});
