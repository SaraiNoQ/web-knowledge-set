import { test,expect,type Page } from "@playwright/test";

test("web collaborators render remote selection, converge, persist, and remain off until opted in",async({browser})=>{
  const alice=await browser.newContext({extraHTTPHeaders:{"X-Collab-Test-Actor":"alice"},baseURL:"http://127.0.0.1:4184"});
  const bob=await browser.newContext({extraHTTPHeaders:{"X-Collab-Test-Actor":"bob"},baseURL:"http://127.0.0.1:4184"});
  const a=await alice.newPage(),b=await bob.newPage();
  async function enable(page:Page) {
    await page.goto("/");
    await page.getByRole("button",{name:"设置",exact:true}).click();
    await page.getByRole("button",{name:"编辑与上传",exact:true}).click();
    const check=page.getByRole("checkbox",{name:"多人协作编辑（Dev）"});
    await expect(check).toBeEnabled();
    await expect(check).not.toBeChecked();
    await check.check();
    await page.getByRole("button",{name:"返回列表",exact:true}).click();
    await page.getByText("协作测试文章",{exact:true}).first().click();
    await expect(page.getByRole("button",{name:"多人协作",exact:true})).toBeVisible();
    await page.getByRole("button",{name:"多人协作",exact:true}).click();
    await expect(page.getByLabel("协作 Markdown 编辑器",{exact:true})).toBeVisible();
  }
  try{
    await Promise.all([enable(a),enable(b)]);
    const ea=a.getByLabel("协作 Markdown 编辑器",{exact:true}),eb=b.getByLabel("协作 Markdown 编辑器",{exact:true});
    await expect(a.getByLabel("在线协作者")).toContainText("协作者");
    await expect(b.getByLabel("在线协作者")).toContainText("协作者");
    await ea.click();await a.keyboard.press("End");await a.keyboard.press("Shift+ArrowLeft");
    await expect(b.locator(".collab-remote-caret")).toBeVisible();
    await expect(b.locator(".collab-remote-selection")).toBeVisible();
    await a.keyboard.press("End");
    await Promise.all([a.keyboard.insertText(" Alice"),(async()=>{await eb.click();await b.keyboard.press("Home");await b.keyboard.insertText("Bob ");})()]);
    for(const editor of [ea,eb]){
      await expect(editor).toContainText("Alice");
      await expect(editor).toContainText("Bob");
    }
    await expect(a.getByRole("status").filter({hasText:"已同步"})).toBeVisible();
    await expect(b.getByRole("status").filter({hasText:"已同步"})).toBeVisible();
    for(const page of [a,b]){
      await page.getByRole("button",{name:"退出协作",exact:true}).click();
      await expect(page.getByRole("dialog",{name:/多人协作/})).toHaveCount(0);
      await expect(page.locator(".markdown-preview").filter({hasText:"Alice"})).toContainText("Bob");
    }
  }finally{await alice.close();await bob.close();}
});

test("access revocation isolates the library and preserves unconfirmed collaborative text", async ({ browser }) => {
  const context = await browser.newContext({extraHTTPHeaders:{"X-Collab-Test-Actor":"alice"},baseURL:"http://127.0.0.1:4184"});
  const page = await context.newPage();
  try {
    await page.goto("/");
    await page.getByRole("button", { name:"设置", exact:true }).click();
    await page.getByRole("button", { name:"编辑与上传", exact:true }).click();
    await page.getByRole("checkbox", {name:"多人协作编辑（Dev）"}).check();
    await page.getByRole("button", {name:"返回列表", exact:true}).click();
    await page.getByText("协作测试文章", {exact:true}).first().click();
    await page.getByRole("button", {name:"多人协作", exact:true}).click();
    const editor = page.getByLabel("协作 Markdown 编辑器", {exact:true});
    await expect(editor).toBeVisible();
    await expect(page.getByRole("status").filter({hasText:"已同步"})).toBeVisible();
    await page.route("**/collaboration/sync", async route => {
      const payload = route.request().postDataJSON();
      if (payload.updates.length) await route.fulfill({status:403,json:{error:{code:"COLLAB_FORBIDDEN",message:"Revoked"}}});
      else await route.continue();
    });
    await editor.click(); await page.keyboard.press("End"); await page.keyboard.insertText(" 未同步的协作草稿");
    await expect(page.getByRole("heading", {name:"知识库访问已变更"})).toBeVisible();
    await expect(page.getByLabel("未保存正文 1",{exact:true})).toHaveValue(/未同步的协作草稿/);
    await expect(editor).toHaveCount(0);
    await expect(page.getByRole("button", {name:"编辑",exact:true})).toHaveCount(0);
  } finally { await context.close(); }
});


test("cloud folder pins survive browser changes and stale local migration cannot undo an unpin", async ({ browser }) => {
  const origin = "http://127.0.0.1:4184";
  const config = { extraHTTPHeaders: { "X-Collab-Test-Actor": "alice" }, baseURL: origin };
  const a = await browser.newContext(config), b = await browser.newContext(config);
  const pageA = await a.newPage(), pageB = await b.newPage();
  const stamp = Date.now();
  const name = "跨浏览器置顶 " + stamp;
  const otherName = "其他分组 " + stamp;
  const initial = await a.request.get("/api/folders");
  const headers = { "X-Zhiye-Data-Epoch": initial.headers()["x-zhiye-data-epoch"]! };
  const create = async (name: string) => {
    const response = await a.request.post("/api/folders", { headers, data: { name } });
    expect(response.status()).toBe(201);
    return await response.json() as { id: string };
  };
  const folder = await create(name);
  const other = await create(otherName);
  const key = "zhiye:directory-pinned-folders:v1";
  const branch = (page: Page) => page.locator(".folder-branch").filter({ has: page.getByRole("button", { name: `更多操作：${name}`, exact: true }) });
  const pin = (page: Page) => branch(page).locator(".directory-pin-icon");
  const toggle = async (page: Page, label: string) => {
    await page.getByRole("button", { name: `更多操作：${name}`, exact: true }).click();
    await page.getByRole("dialog", { name: `分组操作：${name}`, exact: true }).getByRole("button", { name: label, exact: true }).click();
  };
  try {
    await pageA.addInitScript(({ key, id }) => localStorage.setItem(key, JSON.stringify([id])), { key, id: folder.id });
    await pageA.goto("/");
    await expect(pin(pageA)).toBeVisible();
    await pageB.goto("/");
    await expect(pin(pageB)).toBeVisible();
    await expect(pageB.getByRole("region", { name: "未分组内容" }).locator(":scope > .folder-branch").first()).toContainText(name);
    await toggle(pageB, "取消置顶");
    await expect(pin(pageB)).toHaveCount(0);
    await pageA.reload();
    await expect(branch(pageA)).toBeVisible();
    await expect(pin(pageA)).toHaveCount(0);
    await toggle(pageA, "置顶显示");
    await expect(pin(pageA)).toBeVisible();
    // Also refresh an already-open browser, without closing/reloading its tab.
    await pageB.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(pin(pageB)).toBeVisible();
  } finally {
    for (const id of [folder.id, other.id]) await a.request.delete(`/api/folders/${id}`, { headers, data: {} });
    await a.close(); await b.close();
  }
});
