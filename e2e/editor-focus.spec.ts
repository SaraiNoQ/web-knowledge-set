import { expect, test } from "@playwright/test";

test("paper ink shows the editor caret without outlining the text surface", async ({ page, request }) => {
  await page.route("**/health", route => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.addInitScript(() => localStorage.setItem("zhiye.interfaceTheme", "paper-ink"));

  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const draft = await request.post("/api/documents", { headers, data: { title: "编辑焦点测试" } });
  expect(draft.ok()).toBe(true);
  const { document } = await draft.json();
  const saved = await request.patch(`/api/documents/${document.id}`, {
    headers, data: { revision: document.revision, markdown: "检查文字编辑区的焦点。" },
  });
  expect(saved.ok()).toBe(true);

  await page.goto("/");
  await page.locator(".library-directory").getByRole("button", { name: "编辑焦点测试", exact: true }).click();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByLabel("Markdown 编辑器");
  await editor.click({ position: { x: 85, y: 12 } });
  await expect(editor).toBeFocused();
  await expect(editor).toHaveCSS("outline-style", "none");
  await expect(page.locator(".markdown-editor")).not.toHaveCSS("box-shadow", "none");
  await editor.press("End");
  await editor.press("a");
  await expect(editor).toContainText("检查文字编辑区的焦点。a");

  const save = page.getByRole("button", { name: "保存", exact: true });
  await save.focus();
  await expect(save).toHaveCSS("outline-style", "solid");
});
