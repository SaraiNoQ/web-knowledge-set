import { expect, test } from "@playwright/test";

test("editor upload settings default to automatic and persist a selected compression mode", async ({ page }) => {
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.goto("/");
  const defer = page.getByRole("button", { name: "稍后设置", exact: true });
  if (await defer.isVisible()) await defer.click();
  const openSettings = async () => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "编辑与上传", exact: true }).click();
    await expect(page.getByRole("heading", { name: "编辑与上传", exact: true })).toBeVisible();
  };
  const mode = page.getByRole("combobox", { name: "图片压缩", exact: true });
  await openSettings();
  await expect(mode).toHaveText("自动");
  await mode.click();
  const choices = page.getByRole("listbox", { name: "图片压缩" }).getByRole("option");
  for (const [index, label] of ["质量", "性能", "自动"].entries()) {
    await expect(choices.nth(index)).toHaveAccessibleName(label);
  }
  await page.getByRole("option", { name: "性能", exact: true }).click();
  await expect(mode).toHaveText("性能");
  await page.reload();
  await openSettings();
  await expect(mode).toHaveText("性能");
});
