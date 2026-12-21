import { expect, test } from "@playwright/test";

test("editor colors, recolors and clears selected text without changing neighboring text", async ({ page, request }) => {
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const title = "文字背景色测试";
  const created = await request.post("/api/documents", { headers, data: { title } });
  expect(created.ok()).toBe(true);
  await page.goto("/");
  await page.getByRole("button", { name: title, exact: true }).click();
  const editor = page.getByLabel("Markdown 编辑器");
  await editor.fill("电源输入(24V50A)");
  await editor.press("ControlOrMeta+Home");
  for (let i = 0; i < 4; i++) await editor.press("Shift+ArrowRight");
  const select = page.getByRole("combobox", { name: "文字背景色", exact: true });
  const choose = async (name: string) => {
    await select.click();
    await page.getByRole("option", { name, exact: true }).click();
    await expect(editor).toBeFocused();
  };
  const preview = page.locator(".markdown-preview");
  await choose("浅黄色");
  await expect(editor.locator(".editor-highlight--yellow")).toHaveText("电源输入");
  await expect(preview.locator("mark")).toHaveText("电源输入");
  await expect(preview.locator("mark")).toHaveCSS("background-color", "rgb(255, 241, 138)");
  await expect(preview).toHaveText("电源输入(24V50A)");
  await choose("橙色");
  await expect(preview.locator("mark.editor-highlight--orange")).toHaveText("电源输入");
  await choose("清除高亮");
  await expect(editor).toHaveText("电源输入(24V50A)");
  await expect(preview.locator("mark")).toHaveCount(0);
  await choose("橙色");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.locator(".save-indicator > span[aria-live]")).toHaveText("已保存");
  await page.reload();
  await page.getByRole("button", { name: title, exact: true }).click();
  await expect(preview.locator("mark.editor-highlight--orange")).toHaveText("电源输入");
});
