import { expect, test } from "@playwright/test";

test("production page serves a decodable brand favicon", async ({ page }) => {
  await page.goto("/");
  const icon = page.locator('link[rel="icon"]');
  await expect(icon).toHaveAttribute("type", "image/svg+xml");
  const href = await icon.getAttribute("href");
  expect(href).toBeTruthy();
  const response = await page.request.get(href!);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("image/svg+xml");
  const dimensions = await page.evaluate(async (url) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    return [image.naturalWidth, image.naturalHeight];
  }, href!);
  expect(dimensions[0]).toBeGreaterThan(0);
  expect(dimensions[1]).toBeGreaterThan(0);
});

test("switching interface themes updates both the favicon and workspace logo", async ({ page }) => {
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.goto("/");
  const favicon = page.locator('link[rel="icon"]');
  await expect(favicon).toHaveAttribute("href", "/favicon.svg");
  const settings = page.getByRole("button", { name: "设置", exact: true });
  await settings.click();
  const theme = page.getByRole("combobox", { name: "界面主题" });
  await theme.click();
  await page.getByRole("option", { name: "纸墨", exact: true }).click();
  await expect(favicon).toHaveAttribute("href", "/favicon-paper-ink.svg");
  await expect(page.locator('.rail-brand img[src="/favicon-paper-ink.svg"]')).toBeVisible();
  await expect.poll(() => page.locator('.rail-brand img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await theme.click();
  await page.getByRole("option", { name: "默认", exact: true }).click();
  await expect(favicon).toHaveAttribute("href", "/favicon.svg");
  await expect(page.locator('.rail-brand img[src="/favicon.svg"]')).toBeVisible();
});
