import { expect, test as base } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApp } from "../server/app.js";
import { openDatabase } from "../server/db.js";

const test = base.extend<{ governanceOrigin: string }>({
  governanceOrigin: async ({}, use) => {
    // This one acceptance scenario needs exclusive ownership of its real local library.
    const root = mkdtempSync(join(tmpdir(), "zhiye-e2e-governance-"));
    const app = createApp({
      dataDir: root,
      database: openDatabase(root),
      staticDir: resolve("dist"),
      bootstrapToken: "governance-e2e-token",
      dev: false,
    });
    const server = createServer((request, response) => void app.handler(request, response));
    try {
      await new Promise<void>((done, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", done);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Governance fixture did not bind");
      await use(`http://127.0.0.1:${address.port}`);
    } finally {
      await new Promise<void>(done => server.close(() => done()));
      try { await app.close(); } finally { rmSync(root, { recursive: true, force: true }); }
    }
  },
});

test.beforeEach(async({page})=>{
  await page.setViewportSize({width:1440,height:900});
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.route("**/api/settings/onboarding",route=>route.fulfill({json:{completed:true,revision:1}}));
});

for (const silentWorker of [false, true]) test(`topic question reaches the real service transport and opens its returned citation (${silentWorker ? "silent worker" : "normal worker"})`,async({page,request})=>{
  let workerLoads = 0;
  if (silentWorker) await page.route("**/*markdown-outline.worker*", route => {
    workerLoads++;
    return route.fulfill({ contentType: "text/javascript", body: `self.addEventListener("message", () => {});` });
  });
  const state=await request.get("/api/documents"),headers={Origin:"http://127.0.0.1:4174","X-Zhiye-Data-Epoch":state.headers()["x-zhiye-data-epoch"]},title=`真实问答${Date.now()}`;
  const {document}=await(await request.post("/api/documents",{headers,data:{title}})).json();
  const text="The paper states that graph learning shares representations across nodes.";
  await request.patch(`/api/documents/${document.id}`,{headers,data:{revision:document.revision,markdown:text}});
  const topic=await(await request.post("/api/study/topics",{headers,data:{name:`真实研究${Date.now()}`}})).json();
  await request.patch(`/api/study/topics/${topic.id}`,{headers,data:{revision:topic.revision,documentId:document.id}});
  await page.goto("/");await page.getByRole("button",{name:"研究",exact:true}).click();
  const workspace=page.getByRole("region",{name:"研究工作台"});await workspace.getByRole("button",{name:topic.name,exact:true}).click();
  const question=workspace.getByRole("region",{name:"专题问答"});
  await question.getByRole("textbox",{name:"问题",exact:true}).fill("Which representations does graph learning share?");
  await question.getByRole("button",{name:"基于专题提问",exact:true}).click();
  await expect(question.getByLabel("专题回答")).toContainText(text);
  await question.getByRole("button",{name:title,exact:true}).click();
  await expect(page.getByLabel("Markdown 编辑器")).toContainText(text);
  try {
    await expect.poll(() => page.evaluate(() => getSelection()?.toString()), { timeout: silentWorker ? 12_000 : 5_000 }).toBe(text);
  } catch (error) {
    console.error("Citation readiness", await page.evaluate(() => ({
      status: [...document.querySelectorAll('[role="alert"], [role="status"]')].map(node => node.textContent),
      activeClass: document.activeElement?.className,
      selectionParent: window.getSelection()?.anchorNode?.parentElement?.className,
      preview: Boolean(document.querySelector(".markdown-preview")),
      pending: Boolean(document.querySelector("[data-markdown-pending]")),
      editor: Boolean(document.querySelector(".cm-content")),
    })));
    throw error;
  }
  if (silentWorker) expect(workerLoads).toBeGreaterThan(0);
});

test("manual duplicate governance preserves both original records and can undo the merge",async({page, governanceOrigin})=>{
  await page.context().clearCookies();
  const request = page.request;
  const url = (path: string) => new URL(path, governanceOrigin).href;
  expect((await request.get(url("/launch?token=governance-e2e-token"), {maxRedirects: 0})).status()).toBe(302);
  const state=await request.get(url("/api/documents")),headers={Origin:governanceOrigin,"X-Zhiye-Data-Epoch":state.headers()["x-zhiye-data-epoch"]},suffix=Date.now();
  const names=[`治理保留${suffix}`,`治理来源${suffix}`],docs:Array<{id:string}>=[];
  // The production scanner caps results per page. Use 96 unique tokens, not
  // repetitive boilerplate that competes with unrelated fixtures in the full suite.
  const body = Array.from({ length: 96 }, (_, index) => `research${suffix}token${index}`).join(" ");
  for (const title of names) {
    const created = await request.post(url("/api/documents"), { headers, data: { title } });
    expect(created.ok()).toBe(true);
    const { document } = await created.json();
    const updated = await request.patch(url(`/api/documents/${document.id}`), { headers, data: { revision: document.revision, markdown: body } });
    expect(updated.ok()).toBe(true);
    docs.push(document);
  }
  await page.goto(governanceOrigin);await page.getByRole("button",{name:"研究",exact:true}).click();const workspace=page.getByRole("region",{name:"研究工作台"});
  await workspace.getByRole("button",{name:"治理",exact:true}).click();
  const candidate=workspace.locator(".study-duplicate-list > li").filter({hasText:names[0]}).filter({hasText:names[1]});
  await expect(candidate).toBeVisible();
  await expect(candidate.getByRole("button", { name: `查看资料：${names[0]}`, exact: true })).toBeVisible();
  await expect(candidate).not.toContainText("zhiye://");
  await candidate.getByRole("radio",{name:new RegExp(names[0]!)}).check();await candidate.getByRole("button",{name:"合并所选资料",exact:true}).click();
  await page.getByRole("alertdialog",{name:"确认合并资料",exact:true}).getByRole("button",{name:"合并资料",exact:true}).click();
  await expect.poll(async()=>(await(await request.get(url(`/api/documents/${docs[1]!.id}`))).json()).deletedAt).not.toBeNull();
  expect((await(await request.get(url(`/api/documents/${docs[1]!.id}`))).json()).markdown).toBe(body);
  const history=workspace.getByRole("region",{name:"合并历史"}).locator("li").filter({hasText:names[0]}).filter({hasText:names[1]});
  await history.getByRole("button",{name:"撤回合并",exact:true}).click();await page.getByRole("alertdialog",{name:"撤回合并",exact:true}).getByRole("button",{name:"撤回合并",exact:true}).click();
  await expect.poll(async()=>(await(await request.get(url(`/api/documents/${docs[1]!.id}`))).json()).deletedAt).toBeNull();
  expect((await(await request.get(url(`/api/documents/${docs[0]!.id}`))).json()).markdown).toBe(body);
});
