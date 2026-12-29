import { expect, test } from "@playwright/test";

test("folder menu creates an article in that folder and persists pin and unpin", async ({ page, request }) => {
  await page.route("**/api/settings/onboarding", route => route.fulfill({ json: { completed: true, revision: 1 } }));
  const listing = await request.get("/api/documents");
  const headers = { Origin: "http://127.0.0.1:4174", "X-Zhiye-Data-Epoch": listing.headers()["x-zhiye-data-epoch"] };
  const folder = async (name: string) => {
    const response = await request.post("/api/folders", { headers, data: { name } });
    expect(response.status()).toBe(201);
    return response.json() as Promise<{ id: string }>;
  };
  const calibration = await folder("标定");
  await folder("较新的文件夹");
  const rootArticle = await request.post("/api/documents", { headers, data: { title: "根目录文章" } });
  expect(rootArticle.status()).toBe(201);
  const missingFolder = await request.post("/api/documents", { headers, data: { title: "不应创建", folderId: "deleted-folder" } });
  expect(missingFolder.status()).toBe(404);
  await page.goto("/");
  const root = page.getByRole("region", { name: "未分组内容" });
  const first = root.locator(":scope > .directory-document-row, :scope > .folder-branch").first();
  const actions = () => root.getByRole("button", { name: "更多操作：标定", exact: true }).click();
  const menu = page.getByRole("dialog", { name: "分组操作：标定", exact: true });
  await expect(first).not.toContainText("标定");
  await actions();
  await menu.getByRole("button", { name: "置顶显示" }).click();
  await expect(first.locator(".folder-node strong")).toHaveText("标定");
  await expect(first.locator(".directory-pin-icon")).toBeVisible();
  // Local/desktop pin storage remains device-local; no cloud pin PATCH.
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("zhiye:directory-pinned-folders:v1") ?? "[]"))).toContain(calibration.id);
  await page.reload();
  await expect(first.locator(".folder-node strong")).toHaveText("标定");
  await actions();
  await menu.getByRole("button", { name: "取消置顶" }).click();
  await expect(first).not.toContainText("标定");
  await actions();
  await menu.getByRole("button", { name: "新建文章", exact: true }).click();
  const branch = root.locator(".folder-branch").filter({ has: page.getByRole("button", { name: "更多操作：标定", exact: true }) });
  await expect(branch.getByRole("button", { name: "未命名文章", exact: true })).toBeVisible();
  await expect(page.getByLabel("Markdown 编辑器")).toBeVisible();
  const children = await (await request.get(`/api/documents?folderId=${calibration.id}`)).json();
  expect(children.items.map(({ title, folderId }: { title: string; folderId: string }) => [title, folderId])).toEqual([["未命名文章", calibration.id]]);
  const unfiled = await (await request.get("/api/documents?unfiled=true")).json();
  expect(unfiled.items.map(({ id }: { id: string }) => id)).not.toContain(children.items[0].id);
  await page.reload();
  await expect(root.locator(".directory-pin-icon")).toHaveCount(0);
});
