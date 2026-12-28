import { expect, test, type Page, type Request } from "@playwright/test";
import { readFile } from "node:fs/promises";

const readyImageUrl = "https://assets.example.test/ready.png";
const failedImageUrl = "https://assets.example.test/failed.png";

async function chooseUiOption(page: Page, name: string, option: string) {
  await page.getByRole("combobox", { name, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test("extension content script preserves ChatGPT rendered math in Chromium", async ({ page }) => {
  await page.route("https://chatgpt.com/**", (route) => route.fulfill({ headers: { "Content-Type": "text/html; charset=utf-8" }, body: `<!doctype html><html><head><title>世界模型入门</title></head><body><main><article><div class="markdown prose">
    <h1>世界模型与具身智能</h1>
    <p>这是一个足够长的测试回答，用于验证浏览助手会选择完整正文而不是导航或页面装饰。策略接收观察并产生动作，环境再返回下一时刻的观察，从而形成持续交互的闭环。下面的公式必须作为可编辑 TeX 保留下来。</p>
    <div contenteditable="false"><button type="button" aria-label="复制公式"><span class="katex-display"><span class="katex"><span class="katex-mathml"><math display="block"><semantics><mrow><mi>o</mi></mrow><annotation encoding="application/x-tex">观察 o_t \\to 策略 \\pi \\to 动作 a_t \\to 环境 \\to o_{t+1}</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">视觉公式不得重复</span></span></span></button></div>
    <button type="button"><span contenteditable="false"><span class="katex-display"><span class="katex"><span class="katex-mathml"><math display="block"><semantics><annotation encoding="application/x-tex">Q(s, a) = r + \\gamma V(s')</annotation></semantics></math></span></span></span></span></button>
    <div contenteditable="false"><button type="button" aria-label="复制公式"><span class="katex-display"><span class="katex"><span class="katex-mathml"><math display="block" data-latex="P_c = \\frac{\\sum_k N_{k,c}p_{k,c}}{\\sum_k N_{k,c}}"><mrow><mi>P</mi></mrow></math></span><span class="katex-html" aria-hidden="true">当前 ChatGPT 视觉公式不得重复</span></span></span></button></div>
    <p>行内公式之前 <span contenteditable="false"><math><mn>314159265</mn></math></span> 行内公式之后。</p>
    <button type="button" aria-label="复制公式"><span class="katex-display"><span class="katex"><span class="katex-mathml"><math display="block"><mrow><mi>P</mi><mo>=</mo><mfrac><mn>271828182</mn><mn>10</mn></mfrac></mrow></math></span></span></span></button>
    <button type="button"><math display="block"><mrow><mn>161803398</mn><math><mn>999999999</mn></math></mrow></math></button>
    <button type="button"><math display="block" data-latex="x $ ![outside](https://example.com/pixel.png)"><mi>x</mi></math></button>
    <p>可见层之前 <span contenteditable="false"><span class="katex"><span class="katex-mathml"><math><mn>11235813</mn></math></span><span class="katex-html" aria-hidden="true">VISIBLE_INLINE_314159</span></span></span> 可见层之后。</p>
    <button type="button"><span class="katex-display"><span class="katex"><span class="katex-mathml"><math display="block"><mn>22360679</mn></math></span><span class="katex-html" aria-hidden="true">VISIBLE_BLOCK_271828</span></span></span></button>
    <button type="button"><span class="katex"><span class="katex-html" aria-hidden="true">x $ ![visible-attack](https://example.com/visible.png)</span></span></button>
    <form class="katex" data-latex="FORM_SECRET"></form>
    <span class="katex" contenteditable="true" data-latex="EDITABLE_SECRET"></span>
    <p>后续段落继续解释模仿学习、强化学习与世界模型的区别，确保公式位于正文中间且前后内容都能被正常提取。</p>
  </div></article></main></body></html>` }));
  await page.goto("https://chatgpt.com/c/zhiye-math-fixture");
  await page.addScriptTag({ content: await readFile("dist/extensions/zhiye-clipper-chrome/content.js", "utf8") });
  const markdown = await page.evaluate(async () => (await (window as typeof window & { __ZHIYE_CLIP_RESULT__: Promise<{ markdown: string }> }).__ZHIYE_CLIP_RESULT__).markdown);
  const first = "观察 o_t \\to 策略 \\pi \\to 动作 a_t \\to 环境 \\to o_{t+1}";
  const second = "Q(s, a) = r + \\gamma V(s')";
  const third = "P_c = \\frac{\\sum_k N_{k,c}p_{k,c}}{\\sum_k N_{k,c}}";
  expect(markdown.split(first)).toHaveLength(2);
  expect(markdown.split(second)).toHaveLength(2);
  expect(markdown.split(third)).toHaveLength(2);
  expect(markdown.indexOf(first)).toBeLessThan(markdown.indexOf(second));
  expect(markdown.indexOf(second)).toBeLessThan(markdown.indexOf(third));
  expect(markdown).toContain("$314159265$");
  expect(markdown).toMatch(/\$\$[^$]*271828182[^$]*\$\$/u);
  expect(markdown.split("999999999")).toHaveLength(2);
  expect(markdown.indexOf("161803398")).toBeLessThan(markdown.indexOf("999999999"));
  expect(markdown).toContain("$VISIBLE_INLINE_314159$");
  expect(markdown).toMatch(/\$\$[^$]*VISIBLE_BLOCK_271828[^$]*\$\$/u);
  expect(markdown).not.toContain("11235813");
  expect(markdown).not.toContain("22360679");
  expect(markdown).not.toContain("FORM_SECRET");
  expect(markdown).not.toContain("EDITABLE_SECRET");
  expect(markdown).not.toContain("视觉公式不得重复");
  expect(markdown).not.toContain("当前 ChatGPT 视觉公式不得重复");
  expect(markdown).not.toContain("outside");
  expect(markdown).not.toContain("pixel.png");
  expect(markdown).not.toContain("visible-attack");
  expect(markdown).not.toContain("visible.png");
});

test("extension clips the X article body instead of its post or cover", async ({ page }) => {
  await page.route("https://x.com/**", (route) => {
    if (route.request().url().includes("missing") || route.request().url().includes("card")) return route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html><body><article data-testid="tweet">${route.request().url().includes("card")
        ? '<img src="https://pbs.twimg.com/media/cover.jpg" alt="Article cover image">'
        : '<a href="/i/article/123?src=card"><img src="https://pbs.twimg.com/media/cover.jpg" alt="Article cover image"></a>'}</article></body></html>`,
    });
    return route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html><head><title>Post on X</title><meta property="og:image" content="https://pbs.twimg.com/media/cover.jpg"></head><body>
      <article data-testid="tweet"><p>帖子摘要，不是长文正文。</p><img src="https://pbs.twimg.com/media/cover.jpg" alt="Article cover image"></article>
      <div itemscope itemtype="https://schema.org/Article" itemid="https://x.com/other/article/999">
        <h1>推荐文章</h1><div class="x-article-body"><p>推荐文章不属于当前帖子，不应被剪藏。</p></div>
      </div>
      <div itemscope itemtype="https://schema.org/Article" itemid="https://x.com/writer/article/123">
        <meta itemprop="datePublished" content="2026-09-23T02:06:27.000Z">
        <div><img itemprop="image" src="https://pbs.twimg.com/media/cover.jpg" alt="Article cover image">
          <h1 itemprop="headline">AI 时代的审美提高手册（下）</h1>
          <a itemprop="author publisher" href="/writer"><span itemprop="name">文章作者</span></a>
          <div class="x-article-body"><style>.contents { display: contents }</style><div class="contents">
            ${route.request().url().includes("loading") ? "" : `<p>抽象的审美，究竟应该怎么培养？这篇长文先讨论如何接触好的作品，再讲怎样通过比较形成自己的判断。</p>
            <h3>先知道什么是好的</h3><p>认真观察作品的细节，并阅读<a href="https://example.com/source">原始资料</a>，才能慢慢说明自己为什么喜欢。</p>
            <article data-testid="tweet"><p>正文中引用的 X 帖子。</p></article>
            <figure><img src="https://pbs.twimg.com/media/inside.jpg" alt="文章配图"></figure><p>最后回到自己的实践，把观察所得用在新的表达里。</p>`}
          </div></div>
        </div>
      </div>
      <article data-testid="tweet"><p>回复内容不应混入长文。</p></article>
    </body></html>`,
    });
  });
  for (const path of ["/writer/status/123", "/i/article/123"]) {
    await page.goto(`https://x.com${path}`);
    await page.addScriptTag({ content: await readFile("dist/extensions/zhiye-clipper-chrome/content.js", "utf8") });
    const result = await page.evaluate(async () => await (window as typeof window & { __ZHIYE_CLIP_RESULT__: Promise<{ title: string; author: string; publishedAt: string; markdown: string }> }).__ZHIYE_CLIP_RESULT__);
    expect(result.title).toBe("AI 时代的审美提高手册（下）");
    expect(result.author).toBe("文章作者");
    expect(result.publishedAt).toBe("2026-09-23");
    expect(result.markdown).toContain("抽象的审美，究竟应该怎么培养");
    expect(result.markdown).toContain("### 先知道什么是好的");
    expect(result.markdown).toContain("[原始资料](https://example.com/source)");
    expect(result.markdown).toContain("https://pbs.twimg.com/media/cover.jpg");
    expect(result.markdown.split("https://pbs.twimg.com/media/cover.jpg")).toHaveLength(2);
    expect(result.markdown).toContain("https://pbs.twimg.com/media/inside.jpg");
    expect(result.markdown).not.toContain("帖子摘要");
    expect(result.markdown).not.toContain("推荐文章");
    expect(result.markdown).not.toContain("回复内容");
  }
  await page.goto("https://x.com/i/article/123?loading");
  await page.addScriptTag({ content: await readFile("dist/extensions/zhiye-clipper-chrome/content.js", "utf8") });
  const error = await page.evaluate(async () => (window as typeof window & { __ZHIYE_CLIP_RESULT__: Promise<unknown> }).__ZHIYE_CLIP_RESULT__.catch((reason: Error) => reason.message));
  expect(error).toContain("正文尚未加载");
  await page.goto("https://x.com/writer/status/123?missing");
  await page.addScriptTag({ content: await readFile("dist/extensions/zhiye-clipper-chrome/content.js", "utf8") });
  const missingError = await page.evaluate(async () => (window as typeof window & { __ZHIYE_CLIP_RESULT__: Promise<unknown> }).__ZHIYE_CLIP_RESULT__.catch((reason: Error) => reason.message));
  expect(missingError).toContain("正文尚未加载");
  await page.goto("https://x.com/writer/status/123?card");
  await page.addScriptTag({ content: await readFile("dist/extensions/zhiye-clipper-chrome/content.js", "utf8") });
  const cardError = await page.evaluate(async () => (window as typeof window & { __ZHIYE_CLIP_RESULT__: Promise<unknown> }).__ZHIYE_CLIP_RESULT__.catch((reason: Error) => reason.message));
  expect(cardError).toContain("正文尚未加载");
});

test("extension clips X longform without schema metadata and keeps code blocks", async ({ page }) => {
  await page.route("https://x.com/**", (route) => {
    const direct = route.request().url().includes("/i/article/");
    const textOnly = route.request().url().includes("text-only");
    return route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html><head><title>Hanako on X</title></head><body>
      ${textOnly ? "" : '<div><h1>推荐文章</h1><div class="x-article-body"><p>推荐正文不应被选中。</p><a href="/other/article/999/media/1"><img src="https://pbs.twimg.com/media/other.jpg"></a></div></div>'}
      <div class="flex flex-col gap-3">
        <img src="https://pbs.twimg.com/media/cover.jpg" alt="文章封面图片">
        <h1>Jev Engineering: How to Stop Paying a Frontier Model to Make Yes-or-No Decisions (full course)</h1>
        ${direct ? "" : '<div><a href="/hanakoxbt/status/2101709924828934222">回复</a><button>喜欢</button></div>'}
        <div class="x-article-body"><style>.contents { display: contents }</style>
          <div class="contents"><p>Open the trace of any agent you have shipped and count the calls.</p><h3>01. Split - find the decisions, not the text</h3>
            <p>The answer space is known before you ask. Keep generation, execution and decision separate.</p></div>
          <div class="x-article-code"><div>python<button>复制代码</button></div><pre class="shiki"><code><span class="line">if confidence &gt;= 0.88:</span>
<span class="line">    decision = "ship"</span></code></pre></div>
          ${textOnly ? "" : '<figure><a href="/hanakoxbt/article/2101709924828934222/media/1"><img src="https://pbs.twimg.com/media/inside.jpg" alt="文章配图"></a></figure>'}
          <article data-testid="tweet"><p>正文中的引用帖。</p><button>喜欢</button></article>
          <div class="contents"><ul><li>collect real examples</li><li>pin the model version</li></ul><p>Start with one decision. Let it earn one branch.</p></div>
        </div>
      </div>
      <article data-testid="tweet"><div data-testid="tweetText">回复不得混入。</div></article>
    </body></html>`,
    });
  });
  for (const path of ["/hanakoxbt/status/2101709924828934222", "/i/article/2101709924828934222", "/i/article/2101709924828934222?text-only"]) {
    await page.goto(`https://x.com${path}`);
    await page.addScriptTag({ content: await readFile("dist/extensions/zhiye-clipper-chrome/content.js", "utf8") });
    const result = await page.evaluate(async () => await (window as typeof window & { __ZHIYE_CLIP_RESULT__: Promise<{ title: string; markdown: string }> }).__ZHIYE_CLIP_RESULT__);
    expect(result.title).toContain("Jev Engineering");
    expect(result.markdown).toContain("Open the trace");
    expect(result.markdown).toMatch(/### 01\\?\. Split/u);
    expect(result.markdown).toMatch(/```[^\n]*\nif confidence >= 0\.88:\n {4}decision = "ship"/u);
    expect(result.markdown).toContain("pin the model version");
    expect(result.markdown).toContain("Start with one decision");
    expect(result.markdown).toContain("https://pbs.twimg.com/media/cover.jpg");
    if (!path.includes("text-only")) expect(result.markdown).toContain("https://pbs.twimg.com/media/inside.jpg");
    expect(result.markdown).not.toContain("推荐正文");
    expect(result.markdown).not.toContain("回复不得混入");
    expect(result.markdown).not.toContain("复制代码");
  }
  await page.goto("https://x.com/i/article/888");
  await page.addScriptTag({ content: await readFile("dist/extensions/zhiye-clipper-chrome/content.js", "utf8") });
  const error = await page.evaluate(async () => (window as typeof window & { __ZHIYE_CLIP_RESULT__: Promise<unknown> }).__ZHIYE_CLIP_RESULT__.catch((reason: Error) => reason.message));
  expect(error).toContain("正文尚未加载");
});

test("extension content script drops blank lazy-load placeholders and keeps real images", async ({ page }) => {
  const coverUrl = "https://picx.zhimg.com/v2-76e720da28a568c43c906dcc240d19ed_b.jpg";
  const hiddenCoverUrl = "https://pic4.zhimg.com/v2-aabda40c0c21d3f4a9b5a132e553b775_b.jpg";
  const hydratedUrl = "https://pic2.zhimg.com/v2-6392982dbc08b9fe00ed650e6f0ff9c7_1440w.gif";
  const illustrationUrl = "https://pic1.zhimg.com/v2-41e4d3e797973f100306afa1caf41862_1440w.jpg";
  const blankCover = "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%221000%22%20height%3D%22768%22%3E%3C%2Fsvg%3E";
  const png = await readFile("src-tauri/icons/128x128.png");
  // The fixture's images are never actually fetched: this test is about which
  // destinations reach the Markdown, not about rendering them.
  await page.route("https://pic*.zhimg.com/**", (route) => route.fulfill({ contentType: "image/png", body: png }));
  await page.route("https://zhuanlan.zhihu.com/**", (route) => route.fulfill({ headers: { "Content-Type": "text/html; charset=utf-8" }, body: `<!doctype html><html><head><title>何为 Bento 式布局</title></head><body><main><article><div class="Post-RichText">
    <p>正文从这一段落开始，长度足以让提取器把这块识别为文章主体而不是页面装饰。下面依次是两个尚未水合的动图（一个用内联样式隐藏真实封面，一个用 class 隐藏）、一个已经水合的动图、一张普通插图，以及一个真的画得出内容的行内图形。</p>
    <div class="GifPlayer css-1isopsn"><img class="GifPlayer-cover css-qg9zh5" alt="" src="${blankCover}"><img class="ztext-gif" width="1000" role="presentation" alt="动图封面" src="${coverUrl}" data-thumbnail="${coverUrl}" style="display: none;"><div class="GifPlayer-icon css-d39tw7"></div></div>
    <p>两段图片之间保留可见文字，这样提取器不会把相邻的图片误判为同一张图的重复渲染，也能让正文边界保持完整。</p>
    <div class="GifPlayer css-1isopsn"><img class="GifPlayer-cover css-qg9zh5" alt="" src="${blankCover}"><img class="ztext-gif hidden" width="1080" role="presentation" alt="动图封面" src="${hiddenCoverUrl}" data-thumbnail="${hiddenCoverUrl}"></div>
    <p>再一段可见文字，随后是已经水合的动图，它的地址必须原样保留且不被替换成别的图片。</p>
    <div class="GifPlayer css-1isopsn"><img class="ztext-gif" width="1080" role="presentation" alt="动图封面" src="${hydratedUrl}" style="display: block;"></div>
    <p>接下来是普通插图与一个带圆形的行内 SVG，它确实会画出东西，因此必须原样保留在正文里。</p>
    <img src="${illustrationUrl}" alt="插图">
    <img src="data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2220%22%20height%3D%2220%22%3E%3Ccircle%20cx%3D%2210%22%20cy%3D%2210%22%20r%3D%228%22%2F%3E%3C%2Fsvg%3E" alt="圆点">
    <img src="data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMCIgaGVpZ2h0PSIxMCI+PC9zdmc+" alt="base64 占位">
    <p>结尾段落同样保留正文级文字长度，确保最后一张图片之后仍有可见内容。</p>
  </div></article></main></body></html>` }));
  await page.goto("https://zhuanlan.zhihu.com/p/670367265");
  await page.addScriptTag({ content: await readFile("dist/extensions/zhiye-clipper-chrome/content.js", "utf8") });
  const markdown = await page.evaluate(async () => (await (window as typeof window & { __ZHIYE_CLIP_RESULT__: Promise<{ markdown: string }> }).__ZHIYE_CLIP_RESULT__).markdown);

  // Both blank covers become their real picture, whichever channel hid it, and
  // the hydrated player and the illustration keep their own addresses.
  const destinations = [...markdown.matchAll(/!\[[^\]]*\]\(<?([^)\s>]+)>?/gu)].map((match) => match[1]!);
  expect(destinations.filter((url) => url.startsWith("https://"))).toEqual([coverUrl, hiddenCoverUrl, hydratedUrl, illustrationUrl]);
  expect(markdown).not.toContain("height%3D%22768%22");
  // The blank base64 placeholder has no picture behind it and must simply go;
  // the inline SVG that draws a circle is content and must survive.
  const inlineSvg = destinations.filter((url) => url.startsWith("data:"));
  expect(inlineSvg).toHaveLength(1);
  expect(decodeURIComponent(inlineSvg[0]!)).toContain("<circle");
});

test("refreshes the directory when the browser extension announces a saved clip", async ({ page }) => {
  await page.goto("/");
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  await deferSetup.or(page.getByLabel("网页链接")).first().waitFor();
  if (await deferSetup.isVisible()) await deferSetup.click();
  await expect(page.getByRole("region", { name: "未分组内容", exact: true })).toBeVisible();
  const folderName = `即时刷新-${Date.now()}`;
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("dialog", { name: "新建" }).getByRole("button", { name: "新建分组" }).click();
  await page.getByRole("dialog", { name: "新建分组" }).getByLabel("分组名称").fill(folderName);
  await page.getByRole("dialog", { name: "新建分组" }).getByRole("button", { name: "创建", exact: true }).click();
  const folder = page.locator(".folder-node").filter({ hasText: folderName });
  await expect(folder).toBeVisible();
  await folder.locator(":scope > button[aria-expanded]").click();
  await expect(page.getByText("这个分组里还没有织片。")).toBeVisible();
  const foldersRefresh = page.waitForRequest((request) => request.method() === "GET" && new URL(request.url()).pathname === "/api/folders");
  const rootRefresh = page.waitForRequest((request) => request.method() === "GET" && new URL(request.url()).pathname === "/api/documents" && new URL(request.url()).searchParams.get("unfiled") === "true");
  const folderRefresh = page.waitForRequest((request) => request.method() === "GET" && new URL(request.url()).pathname === "/api/documents" && new URL(request.url()).searchParams.has("folderId"));
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("zhiye:extension-saved", { detail: "extension-document-id" })));
  await Promise.all([foldersRefresh, rootRefresh, folderRefresh]);
  await expect(page.getByRole("status").filter({ hasText: "浏览助手已保存新织片，目录已刷新。" })).toBeVisible();
});

test("keeps the first-run guide deferrable, reopenable, readable, and durable", async ({ page, context }) => {
  // The guide's "seen" flag lives in the server database, and an earlier test
  // in this file dismisses the guide, so reset it instead of assuming order.
  const onboardingResponse = await page.request.get("/api/settings/onboarding");
  const onboarding = await onboardingResponse.json() as { completed: boolean; revision: number };
  if (onboarding.completed) {
    const reset = await page.request.put("/api/settings/onboarding", {
      data: { completed: false, revision: onboarding.revision },
      headers: { "X-Zhiye-Data-Epoch": onboardingResponse.headers()["x-zhiye-data-epoch"] },
    });
    expect(reset.ok()).toBe(true);
  }
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "本机保存" })).toBeVisible();
  await page.getByRole("button", { name: "稍后设置" }).click();
  await expect(page.getByLabel("网页链接")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("网页链接")).toBeVisible();
  await expect(page.getByRole("heading", { name: "本机保存" })).toBeHidden();
  await expect.poll(() => page.locator(".capture-copy p").evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(14);

  await page.getByRole("button", { name: "使用帮助", exact: true }).click();
  await page.getByRole("button", { name: "使用指南", exact: true }).click();
  const guide = page.getByRole("dialog", { name: "使用指南" });
  await expect(guide).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(guide).toBeHidden();

  await page.getByRole("button", { name: "使用帮助", exact: true }).click();
  await page.getByRole("button", { name: "使用指南", exact: true }).click();
  await page.getByRole("button", { name: "继续" }).click();
  await expect(page.getByRole("heading", { name: "存放位置" })).toBeVisible();
  await expect(page.getByText("KB_DATA_DIR=/你的/知识库目录 pnpm start")).toBeVisible();
  await page.getByRole("button", { name: "继续" }).click();
  await expect(guide.getByRole("heading", { name: "保存网页" })).toBeVisible();
  await page.getByRole("button", { name: "继续" }).click();
  await expect(page.getByRole("heading", { name: "查找整理" })).toBeVisible();
  await page.getByRole("button", { name: "继续" }).click();
  await expect(page.getByRole("heading", { name: "编辑文章" })).toBeVisible();
  await page.getByRole("button", { name: "继续" }).click();
  await expect(page.getByRole("heading", { name: "备份须知" })).toBeVisible();
  await page.getByRole("button", { name: "关闭指南", exact: true }).last().click();
  await expect(page.getByLabel("网页链接")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("网页链接")).toBeVisible();
  await expect(page.getByRole("heading", { name: "本机保存" })).toBeHidden();
  await expect(page.getByRole("button", { name: "使用帮助", exact: true })).toBeVisible();
  await context.setOffline(true);
  await expect(page.getByText("系统报告当前离线", { exact: false })).toBeVisible();
  await expect(page.getByLabel("网页链接")).toBeEnabled();
  await context.setOffline(false);
});

test("keeps the primary workspace keyboard and screen-reader reachable", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  if (await deferSetup.isVisible()) await deferSetup.click();
  await expect(page.getByLabel("网页链接")).toBeVisible();
  const issues = await page.evaluate(() => {
    const visible = (element: Element) => element.getClientRects().length > 0;
    const named = (element: Element) => Boolean(
      element.getAttribute("aria-label") ||
      element.getAttribute("aria-labelledby") ||
      element.getAttribute("title") ||
      element.textContent?.trim(),
    );
    const ids = [...document.querySelectorAll<HTMLElement>("[id]")].map(({ id }) => id);
    return [
      ...(document.querySelectorAll("main").length === 1 ? [] : ["页面必须有且只有一个 main"]),
      ...(document.querySelectorAll("h1").length === 1 ? [] : ["页面必须有且只有一个 h1"]),
      ...[...document.querySelectorAll("button, a[href]")].filter(visible).filter((element) => !named(element)).map(() => "可操作元素缺少名称"),
      ...[...document.querySelectorAll("img")].filter(visible).filter((element) => !element.hasAttribute("alt")).map(() => "图片缺少 alt"),
      ...[...document.querySelectorAll<HTMLElement>("[tabindex]")].filter((element) => element.tabIndex > 0).map(() => "禁止正数 tabindex"),
      ...(new Set(ids).size === ids.length ? [] : ["页面存在重复 id"]),
    ];
  });
  expect(issues).toEqual([]);
  const scrollbar = await page.evaluate(() => {
    const probe = document.createElement("div");
    const content = document.createElement("div");
    Object.assign(probe.style, { width: "48px", height: "48px", overflow: "scroll" });
    Object.assign(content.style, { width: "160px", height: "160px" });
    probe.append(content);
    document.body.append(probe);
    probe.scrollTo(32, 32);
    const result = {
      thumb: getComputedStyle(probe, "::-webkit-scrollbar-thumb").backgroundColor,
      width: getComputedStyle(probe, "::-webkit-scrollbar").width,
      scrollLeft: probe.scrollLeft,
      scrollTop: probe.scrollTop,
    };
    probe.remove();
    return result;
  });
  expect(scrollbar.thumb).toBe("rgb(189, 65, 44)");
  expect(await page.evaluate(() => getComputedStyle(document.documentElement, "::-webkit-scrollbar-track").backgroundColor)).toBe("rgba(189, 65, 44, 0.08)");
  expect(scrollbar.width).toBe("11px");
  expect(scrollbar.scrollLeft).toBeGreaterThan(0);
  expect(scrollbar.scrollTop).toBeGreaterThan(0);
  await page.emulateMedia({ forcedColors: "active" });
  const forcedScrollbar = await page.evaluate(() => {
    const probe = document.createElement("div");
    Object.assign(probe.style, { width: "48px", height: "48px", overflow: "scroll" });
    probe.append(document.createElement("div"));
    document.body.append(probe);
    const result = {
      colors: getComputedStyle(probe).scrollbarColor,
      thumb: getComputedStyle(probe, "::-webkit-scrollbar-thumb").backgroundColor,
      track: getComputedStyle(probe, "::-webkit-scrollbar-track").backgroundColor,
    };
    probe.remove();
    return result;
  });
  expect(forcedScrollbar.colors).toBe("auto");
  expect(forcedScrollbar.thumb).not.toBe("rgb(189, 65, 44)");
  expect(forcedScrollbar.track).not.toBe("rgba(0, 0, 0, 0)");
  await page.emulateMedia({ forcedColors: "none" });
  await page.getByLabel("网页链接").focus();
  await expect(page.getByLabel("网页链接")).toBeFocused();
});

test("returns home from the logo and toggles the knowledge sidebar", async ({ page }) => {
  await page.goto("/");
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  await expect(deferSetup.or(page.getByLabel("网页链接"))).toBeVisible();
  if (await deferSetup.isVisible()) await deferSetup.click();

  const collapse = page.getByRole("button", { name: "资料库" });
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await collapse.click();
  await expect(page.locator(".workspace")).toHaveClass(/library-collapsed/u);
  await expect(page.locator(".library-panel")).toBeHidden();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const rail = page.getByRole("navigation", { name: "工作台导航" });
  for (const label of ["快捷查找", "资料库", "知识地图", "导入", "设置"]) {
    await expect(rail.getByRole("button", { name: label, exact: true })).toBeVisible();
  }
  const expand = rail.getByRole("button", { name: "资料库", exact: true });
  await expect(expand).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".library-tabs")).toHaveCount(0);
  await page.setViewportSize({ width: 800, height: 900 });
  await expect(page.locator(".library-panel")).toBeHidden();
  await expand.click();
  await expect(page.locator(".library-panel")).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.locator(".workspace")).not.toHaveClass(/library-collapsed/u);
  await expect(page.getByText("更多筛选", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "按标签筛选" })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "按状态筛选" })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "按专题筛选" })).toHaveCount(0);

  await expect(page.getByRole("combobox", { name: "搜索范围" })).toHaveCount(0);

  await page.getByLabel("网页链接").fill("https://example.com/logo-return");
  await page.getByRole("button", { name: "保存网页" }).click();
  const title = page.getByLabel("文档标题");
  await expect(title).toHaveJSProperty("tagName", "INPUT");
  await expect(title).toHaveValue("远端测试文章", { timeout: 8_000 });
  await title.fill("保留这次未保存修改");
  await page.getByRole("button", { name: "返回首页" }).click();
  const discardDialog = page.getByRole("alertdialog", { name: "存在未保存修改" });
  await expect(discardDialog).toContainText("当前修改尚未保存");
  await discardDialog.getByRole("button", { name: "取消" }).click();
  await expect(title).toHaveValue("保留这次未保存修改");

  await title.fill("确认离开未保存修改");
  await page.getByRole("button", { name: "返回首页" }).click();
  await page.getByRole("alertdialog", { name: "存在未保存修改" }).getByRole("button", { name: "继续并放弃" }).click();
  await expect(page.getByLabel("网页链接")).toBeVisible();

  // Remove what this test created. A ready document keeps its cached image, so
  // leaving it behind puts an asset in later exports and duplicates its title.
  const capturedRow = page.getByRole("region", { name: "未分组内容" }).locator(".directory-document-row")
    .filter({ has: page.locator('a[href="https://example.com/logo-return"]') });
  await capturedRow.getByRole("button", { name: "更多操作：远端测试文章" }).click();
  await page.getByRole("dialog", { name: "操作：远端测试文章" }).getByRole("button", { name: "删除资料" }).click();
  await page.getByRole("alertdialog", { name: "删除资料" }).getByRole("button", { name: "删除资料" }).click();
  await page.getByRole("navigation", { name: "目录分类" }).getByRole("button", { name: "回收站", exact: true }).click();
  const trashedRow = page.locator(".document-list .directory-document-row")
    .filter({ has: page.locator('a[href="https://example.com/logo-return"]') });
  await trashedRow.getByRole("button", { name: "永久删除：远端测试文章" }).click();
  await page.getByRole("alertdialog", { name: "永久删除" }).getByRole("button", { name: "永久删除" }).click();
  await expect(trashedRow).toHaveCount(0);
});

test("creates a folder and moves one knowledge item with the accessible dialog", async ({ page }) => {
  await page.goto("/");
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  await expect(deferSetup.or(page.getByLabel("网页链接"))).toBeVisible();
  if (await deferSetup.isVisible()) await deferSetup.click();
  const captureUrl = `https://example.com/folder-${Date.now()}`;
  await page.getByLabel("网页链接").fill(captureUrl);
  await page.getByRole("button", { name: "保存网页" }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("远端测试文章", { timeout: 8_000 });
  const rootRow = page.getByRole("region", { name: "未分组内容" }).locator(".directory-document-row").filter({ has: page.locator(`a[href="${captureUrl}"]`) });
  await expect(rootRow.getByRole("button", { name: "远端测试文章", exact: true })).toBeVisible();
  await expect(page.locator(".folder-node").filter({ hasText: "未分组" })).toHaveCount(0);
  await expect(page.locator(".result-caption, .document-list")).toHaveCount(0);
  const folderName = `目录-${Date.now()}`;
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("dialog", { name: "新建" }).getByRole("button", { name: "新建分组" }).click();
  const create = page.getByRole("dialog", { name: "新建分组" });
  await create.getByLabel("分组名称").fill(folderName);
  await create.getByRole("button", { name: "创建" }).click();
  await expect(page.getByText(`已创建分组“${folderName}”。`)).toBeVisible();
  await rootRow.getByRole("button", { name: "更多操作：远端测试文章" }).click();
  const actions = page.getByRole("dialog", { name: "操作：远端测试文章" });
  await expect(actions).toBeVisible();
  await actions.getByRole("button", { name: "移动资料" }).click();
  const move = page.getByRole("dialog", { name: "移动资料" });
  await move.getByRole("combobox", { name: "移动到" }).click();
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.getByRole("option", { name: folderName }).click();
  await move.getByRole("button", { name: "移动", exact: true }).click();
  await expect(page.getByText(`已移到“${folderName}”。`)).toBeVisible();
  const folderBranch = page.locator(".folder-branch").filter({ hasText: folderName });
  await expect(folderBranch.locator(".folder-node > button").first()).toHaveAttribute("aria-expanded", "true");
  const movedRow = folderBranch.locator(".directory-document-row").filter({ has: page.locator(`a[href="${captureUrl}"]`) });
  await expect(movedRow).toBeVisible();
  const moreActions = movedRow.getByRole("button", { name: "更多操作：远端测试文章" });
  await moreActions.click();
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await expect(page.getByRole("dialog", { name: "操作：远端测试文章" })).toHaveCount(0);
  await expect(moreActions).toBeFocused();
  await moreActions.click();
  await page.getByRole("dialog", { name: "操作：远端测试文章" }).getByRole("button", { name: "删除资料" }).click();
  await page.getByRole("alertdialog", { name: "删除资料" }).getByRole("button", { name: "删除资料" }).click();
  await expect(page.getByRole("navigation", { name: "目录分类" }).getByRole("button", { name: "回收站", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".document-list .directory-document-row").filter({ has: page.locator(`a[href="${captureUrl}"]`) })).toBeVisible();
});

test("creates a top-level blank article from the directory menu", async ({ page }) => {
  await page.goto("/");
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  await expect(deferSetup.or(page.getByLabel("网页链接"))).toBeVisible();
  if (await deferSetup.isVisible()) await deferSetup.click();
  await expect(page.locator(".library-view-toggle")).toHaveCount(0);
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("dialog", { name: "新建" }).getByRole("button", { name: "新建文章" }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("未命名文章");
  await expect(page.locator(".document-kicker").getByText("本地文章", { exact: true })).toBeVisible();
  await expect(page.locator('.document-kicker a[href^="zhiye:"]')).toHaveCount(0);
  await expect(page.getByRole("region", { name: "未分组内容" }).getByRole("button", { name: "未命名文章", exact: true })).toHaveAttribute("aria-current", "true");
});

test("knowledge map selects a node and returns from the existing reader to the same map", async ({ page }) => {
  await page.goto("/");
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  await expect(deferSetup.or(page.getByLabel("网页链接"))).toBeVisible();
  if (await deferSetup.isVisible()) await deferSetup.click();
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("dialog", { name: "新建" }).getByRole("button", { name: "新建文章" }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("未命名文章");
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("网页链接")).toBeVisible();
  await page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "知识地图", exact: true }).click();
  await expect(page.getByRole("heading", { name: "知识地图", exact: true })).toBeVisible();
  await expect(page.getByText("03 · ATLAS", { exact: true })).toHaveCount(0);
  await expect(page.locator(".library-view-toggle")).toHaveCount(0);
  const graphCanvas = page.locator(".map-canvas-inner canvas");
  await expect(graphCanvas).toBeVisible();
  await expect.poll(() => graphCanvas.evaluate((canvas: HTMLCanvasElement) => canvas.width > 0 && canvas.height > 0)).toBe(true);
  await page.getByText(/^资料列表/u).click();
  await page.locator(".map-accessible-list").getByRole("button", { name: "未命名文章" }).last().click();
  await page.getByRole("button", { name: "打开资料" }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("未命名文章");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "知识地图", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "关闭详情" }).click();
  await expect(page.getByRole("button", { name: "当前关联" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "全部资料" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "资料库", exact: true }).click();
  await expect(page.getByRole("navigation", { name: "目录分类" })).toBeVisible();
  await expect(page.locator(".knowledge-map-host")).toHaveClass(/is-dormant/u);
});

test("knowledge map fills the window height at the bottom of the page", async ({ page }) => {
  await page.goto("/");
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  await expect(deferSetup.or(page.getByLabel("网页链接"))).toBeVisible();
  if (await deferSetup.isVisible()) await deferSetup.click();
  await page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "知识地图", exact: true }).click();
  await expect(page.getByRole("heading", { name: "知识地图", exact: true })).toBeVisible();

  // The map and its canvas fill the measured reader below the fixed chrome.
  for (const width of [1440, 1000, 800, 560]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(async () => page.locator(".knowledge-map-host").evaluate((element) =>
      Math.abs(Math.round(element.clientHeight - document.querySelector(".reader-layout")!.clientHeight)))).toBeLessThanOrEqual(2);
    const atBottom = await page.evaluate(() => {
      const reader = document.querySelector(".reader-layout") as HTMLElement;
      reader.scrollTo(0, 100_000);
      const bottomOf = (selector: string) => {
        const node = document.querySelector(selector) as HTMLElement | null;
        return node ? Math.round(node.getBoundingClientRect().bottom) : null;
      };
      const host = document.querySelector(".knowledge-map-host") as HTMLElement;
      return {
        top: Math.round(host.getBoundingClientRect().top),
        hostBottom: bottomOf(".knowledge-map-host"),
        mapBottom: bottomOf(".knowledge-map"),
        canvasBottom: bottomOf(".knowledge-map-canvas"),
        inner: Math.round(reader.getBoundingClientRect().bottom),
        readerTop: Math.round(reader.getBoundingClientRect().top),
        scrolled: Math.round(reader.scrollTop),
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    expect(atBottom.overflowX).toBeLessThanOrEqual(0);
    expect(Math.abs(atBottom.top - atBottom.readerTop)).toBeLessThanOrEqual(2);
    for (const bottom of [atBottom.hostBottom, atBottom.mapBottom, atBottom.canvasBottom]) {
      expect(bottom).not.toBeNull();
      expect(Math.abs((bottom as number) - atBottom.inner)).toBeLessThanOrEqual(2);
    }
    await page.evaluate(() => document.querySelector(".reader-layout")?.scrollTo(0, 0));
  }
});

test("knowledge map shows model-ranked semantic neighbors and applies the threshold", async ({ page }) => {
  const contentVersion = { value: 1 };
  const modelVersion = { value: "BAAI/bge-m3" };
  let mapRequests = 0;
  let vectorRequests = 0;
  const nodes = [
    { id: "semantic-article", kind: "article", title: "语义主题甲", folderId: null, folderName: null, status: "ready", favorite: false, archivedAt: null, updatedAt: "2026-01-01T00:00:00.000Z", pageCount: null, semanticState: "ready" },
    { id: "semantic-paper", kind: "paper", title: "语义主题乙", folderId: null, folderName: null, status: "ready", favorite: false, archivedAt: null, updatedAt: "2026-01-02T00:00:00.000Z", pageCount: 4, semanticState: "ready" },
    { id: "semantic-unrelated", kind: "article", title: "另一主题", folderId: null, folderName: null, status: "ready", favorite: false, archivedAt: null, updatedAt: "2026-01-03T00:00:00.000Z", pageCount: null, semanticState: "ready" },
  ];
  const vectorsByVersion = [
    [
      { id: "semantic-article", model: "BAAI/bge-m3", formatVersion: "semantic-text-v1", sourceHash: "a".repeat(64), vector: [1, 0, 0] },
      { id: "semantic-paper", model: "BAAI/bge-m3", formatVersion: "semantic-text-v1", sourceHash: "b".repeat(64), vector: [0.8, 0.6, 0] },
      { id: "semantic-unrelated", model: "BAAI/bge-m3", formatVersion: "semantic-text-v1", sourceHash: "c".repeat(64), vector: [0, 0, 1] },
    ],
    [
      { id: "semantic-article", model: "BAAI/bge-m3", formatVersion: "semantic-text-v1", sourceHash: "d".repeat(64), vector: [1, 0, 0] },
      { id: "semantic-paper", model: "BAAI/bge-m3", formatVersion: "semantic-text-v1", sourceHash: "e".repeat(64), vector: [0, 0, 1] },
      { id: "semantic-unrelated", model: "BAAI/bge-m3", formatVersion: "semantic-text-v1", sourceHash: "f".repeat(64), vector: [0, 1, 0] },
    ],
  ];
  await page.route("**/api/knowledge-map?*", (route) => {
    mapRequests += 1;
    const sourceHashes = vectorsByVersion[contentVersion.value - 1]!;
    return route.fulfill({ json: {
      items: nodes.map((node, index) => ({ ...node, semanticSourceHash: sourceHashes[index]!.sourceHash, semanticModel: modelVersion.value, semanticFormatVersion: "semantic-text-v1" })),
      folders: [], total: nodes.length, nextCursor: null,
    } });
  });
  await page.route("**/api/knowledge-map/vectors?*", (route) => {
    vectorRequests += 1;
    const vectors = vectorsByVersion[contentVersion.value - 1]!.map((entry) => ({ ...entry, model: modelVersion.value }));
    return route.fulfill({ json: { items: vectors, total: vectors.length, nextCursor: null } });
  });
  await page.goto("/");
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  await expect(deferSetup.or(page.getByLabel("网页链接"))).toBeVisible();
  if (await deferSetup.isVisible()) await deferSetup.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("navigation", { name: "工作台导航" }).getByRole("button", { name: "知识地图", exact: true }).click();
  await page.locator(".map-accessible-list summary").click();
  const articleNode = page.locator(".map-accessible-list").getByRole("button", { name: "语义主题甲" });
  await articleNode.focus();
  await page.keyboard.press("Enter");
  const detail = page.getByRole("complementary", { name: "资料详情" });
  await expect(detail.getByRole("heading", { name: "语义主题甲" })).toBeVisible();
  await expect.poll(() => detail.evaluate((element) => getComputedStyle(element).position)).toBe("fixed");
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect.poll(() => detail.evaluate((element) => getComputedStyle(element).position)).not.toBe("fixed");
  await expect(detail).toContainText("语义主题乙");
  await expect(detail).toContainText("相似分数 0.80");
  await expect(detail.locator(".map-model-score-note")).toContainText("不表示引用或内容正确");
  await expect(page.getByRole("slider", { name: "相似要求" })).toBeVisible();
  await page.getByRole("slider", { name: "相似要求" }).press("End");
  await expect(page.getByRole("slider", { name: "相似要求" })).toHaveValue("0.9");
  await expect(detail.getByRole("heading", { name: "语义主题甲" })).toBeVisible();
  const semanticPeers = detail.locator(".map-detail-related").filter({ has: page.getByRole("heading", { name: "内容相近", exact: true }) });
  await expect(semanticPeers).not.toContainText("语义主题乙");

  await page.getByRole("slider", { name: "相似要求" }).press("Home");
  await expect(detail).toContainText("语义主题乙");
  await semanticPeers.getByRole("button", { name: /语义主题乙/u }).click();
  await expect(detail.getByRole("heading", { name: "语义主题乙" })).toBeVisible();
  await expect(page.getByRole("button", { name: "全部资料" })).toHaveAttribute("aria-pressed", "true");
  await detail.getByRole("button", { name: "聚焦关联", exact: true }).click();
  await expect(page.getByRole("button", { name: "当前关联" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "全部资料" }).click();
  await expect(page.getByRole("button", { name: "全部资料" })).toHaveAttribute("aria-pressed", "true");
  contentVersion.value = 2;
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("zhiye:extension-saved", { detail: "semantic-refresh" })));
  await expect.poll(() => vectorRequests).toBe(2);
  await expect(page.locator(".map-semantic-status")).toHaveCount(0);
  await expect(detail.locator(".map-detail-related").first()).not.toContainText("语义主题甲");

  expect(vectorRequests).toBe(2);
  const previousMapRequests = mapRequests;
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("zhiye:extension-saved", { detail: "semantic-progress" })));
  await expect.poll(() => mapRequests).toBeGreaterThan(previousMapRequests);
  await expect(page.locator(".map-semantic-status")).toHaveCount(0);
  expect(vectorRequests).toBe(2);

  const beforeModelChange = mapRequests;
  modelVersion.value = "test-other-model";
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("zhiye:extension-saved", { detail: "semantic-model-change" })));
  await expect.poll(() => mapRequests).toBeGreaterThan(beforeModelChange);
  await expect.poll(() => vectorRequests).toBe(3);
  await expect(page.locator(".map-semantic-status")).toHaveCount(0);
});

test("semantic indexing remains opt-in until a credential and model probe are available", async ({ page }) => {
  await page.goto("/");
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  await expect(deferSetup.or(page.getByLabel("网页链接"))).toBeVisible();
  if (await deferSetup.isVisible()) await deferSetup.click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "智能设置", exact: true }).click();
  await expect(page.getByRole("heading", { name: "相关资料" })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "自动推荐" })).not.toBeChecked();
  await expect(page.locator(".semantic-settings").getByRole("button", { name: "测试连接" })).toBeDisabled();
});

test("renders a stored cloud image URI through the same-origin asset route", async ({ page }) => {
  const hash = "a".repeat(64);
  await page.route(`**/api/assets/${hash}`, (route) => route.fulfill({
    contentType: "image/png",
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
  }));
  await page.goto("/");
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  await expect(deferSetup.or(page.getByLabel("网页链接"))).toBeVisible();
  if (await deferSetup.isVisible()) await deferSetup.click();
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("dialog", { name: "新建" }).getByRole("button", { name: "新建文章" }).click();
  await page.getByLabel("Markdown 编辑器").fill(`![云端图片](zhiye://asset/${hash})`);
  await page.getByRole("button", { name: "预览", exact: true }).click();

  const image = page.getByRole("img", { name: "云端图片" });
  await expect(image).toHaveAttribute("src", `/api/assets/${hash}`);
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
});

test("opens one keyboard-accessible help and about dialog in normal and recovery modes", async ({ page }) => {
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.goto("/");
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  await expect(deferSetup.or(page.getByLabel("网页链接"))).toBeVisible();
  if (await deferSetup.isVisible()) await deferSetup.click();

  const helpButton = page.getByRole("button", { name: "使用帮助", exact: true });
  await helpButton.focus();
  await helpButton.click();
  const help = page.getByRole("dialog", { name: "使用帮助" });
  await expect(help).toBeVisible();
  await expect(help.getByText("02 · BROWSER CLIPPER", { exact: true })).toHaveCount(0);
  await expect(help.getByRole("heading", { name: "浏览助手" })).toBeVisible();
  await expect(help.getByRole("heading", { name: "快速上手" })).toHaveCount(0);
  await expect(help.getByText(/^v\d+\.\d+\.\d+(?:-[\w.]+)?$/u)).toHaveCount(0);
  await expect(help.getByText("本地 Web", { exact: true })).toHaveCount(0);
  await expect(help.getByText("MIT", { exact: true })).toHaveCount(0);
  await expect(help.getByText("点击读取后", { exact: false })).toHaveCount(0);
  const extensionNotes = help.locator(".extension-downloads p, .extension-code-empty, .extension-privacy");
  await expect(extensionNotes).toHaveCount(4);
  await expect(extensionNotes.nth(0)).toHaveText("Chrome：覆盖旧文件夹，重新加载扩展。");
  await expect(extensionNotes.nth(1)).toHaveText("Firefox：下载 XPI，在扩展管理页安装。");
  const privacyNote = extensionNotes.nth(3);
  await expect(privacyNote).toHaveText("仅向 clip.sarainoq.cn 保存新织片。保存后会通知已打开的织页刷新列表。图片会尝试缓存，失败时保留链接。不上传登录凭证、完整网页结构。不上传需登录才能读取的图片内容。");
  for (const note of await extensionNotes.all()) {
    await expect(note).toHaveCSS("white-space", "normal");
    expect(await note.evaluate((element) => element.textContent)).not.toMatch(/[\r\n]/u);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const privacySize = await privacyNote.evaluate((element) => ({
    clientWidth: element.clientWidth,
    clientHeight: element.clientHeight,
    scrollWidth: element.scrollWidth,
    fontSize: Number.parseFloat(getComputedStyle(element).fontSize),
  }));
  expect(privacySize.scrollWidth).toBeLessThanOrEqual(privacySize.clientWidth);
  expect(privacySize.clientHeight).toBeGreaterThan(privacySize.fontSize * 1.5);
  await page.setViewportSize({ width: 1280, height: 720 });
  await help.getByRole("button", { name: "连接码" }).click();
  await expect(help.getByRole("status")).toContainText(/[A-Z2-9]{10}/u);
  await page.setViewportSize({ width: 320, height: 844 });
  const codeBounds = await help.locator(".extension-code").evaluate((element) => ({
    width: element.clientWidth, scrollWidth: element.scrollWidth,
  }));
  expect(codeBounds.scrollWidth).toBeLessThanOrEqual(codeBounds.width);
  expect(await help.locator(".help-card").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 720 });
  for (const link of await help.getByRole("navigation", { name: "项目帮助链接" }).getByRole("link").all()) {
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", /noopener/u);
  }
  await page.keyboard.press("Escape");
  await expect(help).toBeHidden();
  await expect(helpButton).toBeFocused();

  await page.keyboard.press("?");
  await expect(help).toBeVisible();
  await help.getByRole("button", { name: "使用指南" }).click();
  const guide = page.getByRole("dialog", { name: "使用指南" });
  await expect(guide).toBeVisible();
  await page.keyboard.press("Escape");

  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":{"code":"DATA_UNAVAILABLE","message":"recovery"}}' }));
  await page.route("**/api/startup-status", (route) => route.fulfill({ json: { mode: "recovery", maintenance: false } }));
  await page.route("**/api/data-safety", async (route) => {
    const response = await route.fetch();
    const body = await response.json() as Record<string, unknown>;
    await route.fulfill({ response, json: { ...body, mode: "recovery", recoveryError: { code: "DATABASE_CORRUPT", message: "recovery" } } });
  });
  await page.reload();
  await expect(page.getByRole("heading", { name: "备份恢复", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "使用帮助", exact: true }).click();
  await expect(help.getByText("恢复资料后才能生成扩展连接码。", { exact: true })).toBeVisible();
  await expect(help.getByRole("button", { name: "恢复资料后可打开指南" })).toBeDisabled();
});

test("previews a batch before importing it", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "批量导入" }).click();
  const dialog = page.getByRole("dialog", { name: "导入" });
  await dialog.getByRole("button", { name: "Markdown" }).click();
  await dialog.getByLabel("选择 Markdown 文件").setInputFiles(Array.from({ length: 101 }, (_, index) => ({
    name: `note-${index}.md`, mimeType: "text/markdown", buffer: Buffer.from("# note"),
  })));
  await expect(dialog.getByText("最多选择 100 个 Markdown 文件。")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "检查内容" })).toBeDisabled();
  await dialog.getByRole("button", { name: "浏览书签" }).click();
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "bookmarks.html", mimeType: "text/html", buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
  });
  await expect(dialog.getByText("导入文件合计不能超过 10 MiB。")).toBeVisible();
  await dialog.getByRole("button", { name: "网页链接" }).click();
  await dialog.getByLabel("每行一个公开网页链接").fill("not-a-url");
  await dialog.getByRole("button", { name: "检查内容" }).click();
  await expect(dialog.locator(".bulk-preview-list li")).toContainText("not-a-url");
  await expect(dialog.locator(".bulk-preview-list li")).toContainText("无效");
  await expect(dialog.getByRole("button", { name: "开始导入" })).toBeDisabled();
  await dialog.getByRole("button", { name: "重新选择" }).click();
  await dialog.getByRole("button", { name: "Markdown" }).click();
  await dialog.getByLabel("选择 Markdown 文件").setInputFiles({
    name: "batch-close.md", mimeType: "text/markdown", buffer: Buffer.from("# 批量关闭测试"),
  });
  await dialog.getByRole("button", { name: "检查内容" }).click();
  await dialog.getByRole("button", { name: "开始导入" }).click();
  await expect(dialog.getByText(/新增 1/u)).toBeVisible();
  const cleanup = page.waitForRequest((request) => request.method() === "DELETE" && /\/api\/imports\//u.test(new URL(request.url()).pathname));
  const closeReady = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/desktop/close-ready");
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("zhiye:close-requested", { detail: { attemptId: "9100" } })));
  await cleanup;
  await closeReady;
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("zhiye:close-timeout", { detail: { attemptId: "9100" } })));
  await dialog.getByRole("button", { name: "关闭导入" }).click();
  await expect(dialog).toBeHidden();

  const downloadStarted = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出全部" }).click();
  const download = await downloadStarted;
  expect(download.suggestedFilename()).toMatch(/^zhiye-export-\d{4}-\d{2}-\d{2}\.zip$/u);
  await expect(page.getByText("知识包已生成：", { exact: false })).toBeVisible();
  const bundlePath = await download.path();
  if (!bundlePath) throw new Error("Portable bundle download has no local path");
  await page.getByRole("button", { name: "批量导入" }).click();
  await dialog.getByRole("button", { name: "资料包" }).click();
  await dialog.locator('input[type="file"]').setInputFiles({
    name: download.suggestedFilename(), mimeType: "application/zip", buffer: await readFile(bundlePath),
  });
  await dialog.getByRole("button", { name: "检查内容" }).click();
  await expect(dialog.locator(".bulk-counts")).toContainText("文档");
  await expect(dialog.locator(".bulk-counts")).toContainText("资源");
  await expect(dialog.locator(".bulk-counts .is-assets strong")).toHaveText("0");
  await dialog.getByRole("button", { name: "关闭导入" }).click();
  await expect(dialog).toBeHidden();
});

test("keeps optional AI generation explicit, cancellable, inert, and manually adopted", async ({ page }) => {
  test.setTimeout(90_000);
  const modelRequests: string[] = [];
  await page.route("https://model.example.test/**", async (route) => {
    modelRequests.push(route.request().url());
    await route.abort();
  });
  // The server seeds an enabled local endpoint for the other suites, but this
  // test asserts against a disabled remote one, so put that in place here
  // instead of inheriting whatever the seed (or an earlier test) left behind.
  const settingsResponse = await page.request.get("/api/settings/llm");
  const stored = await settingsResponse.json() as {
    remote: { endpointUrl: string; model: string };
    local: { endpointUrl: string; model: string; trusted: boolean };
    revision: number;
  };
  const preset = await page.request.put("/api/settings/llm", {
    data: { enabled: false, target: "remote", remote: stored.remote, local: stored.local, revision: stored.revision },
    headers: { "X-Zhiye-Data-Epoch": settingsResponse.headers()["x-zhiye-data-epoch"] },
  });
  expect(preset.ok()).toBe(true);
  await page.goto("/");
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  await deferSetup.or(page.getByLabel("网页链接")).first().waitFor();
  if (await deferSetup.isVisible()) await deferSetup.click();
  await page.getByLabel("网页链接").fill("https://example.com/ai-lifecycle");
  await page.getByRole("button", { name: "保存网页" }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("AI 生命周期文章", { timeout: 8_000 });

  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "智能设置", exact: true }).click();
  const remoteProvider = page.getByRole("combobox", { name: "服务平台" });
  await remoteProvider.click();
  await expect(page.getByRole("option")).toHaveCount(10);
  await remoteProvider.press("Escape");
  await page.getByLabel("在线模型").fill("remote-e2e-model");
  await page.getByLabel("平台密钥").fill("e2e-memory-only-key");
  const keyRequest = page.waitForRequest((request) => request.method() === "PUT" && new URL(request.url()).pathname === "/api/settings/llm/key");
  // The AI dialog also nests the semantic panel, which has its own 保存密钥 button.
  await page.locator(".ai-keychain").getByRole("button", { name: "保存密钥" }).click();
  expect((await keyRequest).postDataJSON()).toEqual({
    apiKey: "e2e-memory-only-key",
    endpointUrl: "https://api.openai.com/v1/chat/completions",
  });
  await expect(page.getByText("密钥已立即生效", { exact: false })).toBeVisible();
  await expect(page.getByText("当前平台密钥已就绪", { exact: false })).toBeVisible();
  await page.reload();
  const deferAfterReload = page.getByRole("button", { name: "稍后设置" });
  await deferAfterReload.or(page.getByRole("button", { name: "设置", exact: true })).first().waitFor();
  if (await deferAfterReload.isVisible()) await deferAfterReload.click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "智能设置", exact: true }).click();
  await expect(page.getByText("当前平台密钥已就绪", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "删除密钥" })).toBeVisible();
  await page.getByLabel("在线模型").fill("remote-e2e-model");
  await page.getByLabel("平台密钥").fill("must-not-cross-platforms");
  await expect(page.locator(".ai-connection-test").getByRole("button", { name: "测试连接" })).toBeDisabled();
  await expect(page.getByText("先保存密钥，再测试", { exact: false })).toBeVisible();
  await chooseUiOption(page, "服务平台", "DeepSeek");
  await expect(page.getByText("https://api.deepseek.com/chat/completions", { exact: true })).toBeVisible();
  await expect(page.getByLabel("在线服务地址")).toHaveCount(0);
  await expect(page.getByLabel("平台密钥")).toHaveValue("");
  await expect(page.getByText("请填写当前平台的密钥", { exact: false })).toBeVisible();
  await expect(page.locator(".ai-connection-test").getByRole("button", { name: "测试连接" })).toBeDisabled();
  await page.getByText("开启助手", { exact: true }).click();
  await expect(page.getByRole("button", { name: "保存设置" })).toBeDisabled();
  await page.getByText("开启助手", { exact: true }).click();
  await chooseUiOption(page, "服务平台", "手动填写");
  await expect(page.getByLabel("在线服务地址")).toBeVisible();
  await page.getByLabel("在线服务地址").fill("http://insecure.example.test/v1/chat/completions");
  await page.getByLabel("平台密钥").fill("must-not-bind-to-insecure-endpoint");
  await page.locator(".ai-keychain").getByRole("button", { name: "保存密钥" }).click();
  await expect(page.getByRole("alert")).toContainText("服务地址无效");
  await expect(page.getByText("请填写当前平台的密钥", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "删除密钥" }).click();
  await page.getByRole("alertdialog", { name: "删除在线模型密钥" }).getByRole("button", { name: "删除密钥" }).click();
  await expect(page.getByText("请填写当前平台的密钥", { exact: false })).toBeVisible();
  await chooseUiOption(page, "服务平台", "OpenAI");
  await page.getByRole("button", { name: "本机服务" }).click();
  await page.getByLabel("本机服务地址").fill("http://127.0.0.1:4175/v1/chat/completions");
  await page.getByLabel("本机模型").fill("fake-e2e-model");
  await page.getByText("我信任这个本机服务", { exact: false }).click();
  await expect(page.locator(".ai-enable input")).not.toBeChecked();
  const probeRequest = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/settings/llm/test");
  await page.locator(".ai-connection-test").getByRole("button", { name: "测试连接" }).click();
  await expect(page.getByLabel("本机模型")).toBeDisabled();
  expect((await probeRequest).postDataJSON()).toEqual({
    target: "local",
    endpointUrl: "http://127.0.0.1:4175/v1/chat/completions",
    model: "fake-e2e-model",
    trusted: true,
  });
  await expect(page.getByRole("status").getByText("连接成功", { exact: true })).toBeVisible({ timeout: 8_000 });
  await expect(page.getByText("测试未发送正文", { exact: false })).toBeVisible();
  const persistedBeforeSave = await page.evaluate(() => fetch("/api/settings/llm").then((response) => response.json())) as {
    enabled: boolean;
    local: { model: string };
  };
  expect(persistedBeforeSave.enabled).toBe(false);
  expect(persistedBeforeSave.local.model).not.toBe("fake-e2e-model");

  await page.getByLabel("本机服务地址").fill("http://127.0.0.1:4176/v1/chat/completions");
  await expect(page.getByRole("status").getByText("连接成功", { exact: true })).toHaveCount(0);
  await page.getByText("我信任这个本机服务", { exact: false }).click();
  const failedProbe = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/settings/llm/test");
  await page.locator(".ai-connection-test").getByRole("button", { name: "测试连接" }).click();
  const failedProbeBody = (await failedProbe).postData() || "";
  expect(failedProbeBody).not.toContain("AI 生命周期文章");
  expect(failedProbeBody).not.toContain("这是可搜索的本地知识正文");
  await expect(page.getByRole("alert")).toBeVisible({ timeout: 8_000 });
  await expect(page.getByText("密钥不会因测试失败而写入数据库或备份。", { exact: true })).toBeVisible();
  await page.getByLabel("本机服务地址").fill("http://127.0.0.1:4175/v1/chat/completions");
  await page.getByText("我信任这个本机服务", { exact: false }).click();
  await page.getByText("开启助手", { exact: true }).click();
  await page.getByRole("button", { name: "保存设置" }).click();
  await expect(page.getByText("智能助手已启用，可手动发起生成。", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "返回列表" }).click();
  await page.getByRole("button", { name: "AI 生命周期文章", exact: true }).click();

  await page.getByRole("button", { name: "智能助手", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "智能助手" });
  const summaryPreviewResponse = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/derived-preview"));
  const summaryTaskRequest = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname.endsWith("/derived-task"));
  await panel.getByRole("button", { name: "开始生成", exact: true }).click();
  const summaryPreview = await (await summaryPreviewResponse).json() as { revision: number; sendHash: string };
  expect((await summaryTaskRequest).postDataJSON()).toMatchObject({ type: "summary", revision: summaryPreview.revision, sendHash: summaryPreview.sendHash });
  await expect(panel.getByLabel("模型发送范围预览")).toHaveCount(0);
  await expect(panel.getByText("内容摘要正在生成")).toBeVisible();
  await panel.getByRole("button", { name: "取消生成" }).click();
  await expect(panel.getByText("内容摘要已取消")).toBeVisible();
  await panel.getByRole("button", { name: "重试" }).click();
  await expect(panel.getByRole("heading", { name: "本地摘要" })).toBeVisible({ timeout: 5_000 });
  await expect(panel.getByText("不可点击")).toBeVisible();
  await expect(panel.getByText("不可点击").locator("xpath=ancestor::a")).toHaveCount(0);
  await expect(panel.getByText("图片请求已阻止", { exact: false })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __modelXss?: boolean }).__modelXss)).not.toBe(true);
  expect(modelRequests).toEqual([]);
  await panel.getByRole("button", { name: "固定摘要" }).click();
  await panel.getByRole("button", { name: "关闭助手" }).click();
  await expect(page.getByRole("region", { name: "固定摘要" })).toContainText("本地摘要");

  await page.getByRole("button", { name: "智能助手", exact: true }).click();
  await panel.getByRole("button", { name: "关键词", exact: true }).click();
  await panel.getByRole("button", { name: "开始生成", exact: true }).click();
  await expect(panel.locator(".derived-keywords")).toHaveText("联邦学习 · 原型聚合 · 余弦相似度", { timeout: 5_000 });
  await panel.getByRole("button", { name: "提问分析", exact: true }).click();
  const customPrompt = panel.getByLabel("提问分析 Prompt");
  await expect(customPrompt).toBeVisible();
  await customPrompt.fill("找出文章中最值得反驳的假设");
  const customPreviewRequest = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname.endsWith("/derived-preview"));
  await expect(panel.getByLabel("模型发送范围预览")).toHaveCount(0);
  const customTaskRequest = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname.endsWith("/derived-task"));
  await panel.getByRole("button", { name: "发送生成" }).click();
  expect((await customPreviewRequest).postDataJSON()).toMatchObject({ type: "summary", customPrompt: "找出文章中最值得反驳的假设" });
  expect((await customTaskRequest).postDataJSON()).toMatchObject({ type: "summary", customPrompt: "找出文章中最值得反驳的假设" });
  await expect(panel.getByText("提问分析正在生成")).toBeVisible();
  await expect(panel.locator(".derived-history li").filter({ hasText: "提问分析" })).toBeVisible({ timeout: 5_000 });

  await panel.getByRole("button", { name: "推荐标签", exact: true }).click();
  const tagPreviewResponse = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/derived-preview"));
  const tagTaskRequest = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname.endsWith("/derived-task"));
  await panel.getByRole("button", { name: "开始生成", exact: true }).click();
  const tagPreview = await (await tagPreviewResponse).json() as { revision: number; sendHash: string };
  expect((await tagTaskRequest).postDataJSON()).toMatchObject({ type: "tag-suggestions", revision: tagPreview.revision, sendHash: tagPreview.sendHash });
  await expect(panel.getByLabel("模型发送范围预览")).toHaveCount(0);
  const suggested = panel.getByLabel("#人工智能");
  await expect(suggested).toBeVisible({ timeout: 5_000 });
  await expect(suggested).not.toBeChecked();
  await suggested.check();
  await panel.getByRole("button", { name: "添加标签" }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("AI 生命周期文章");
  await expect(page.locator(".tag-field input")).toHaveValue(/人工智能/u);

  await panel.getByRole("button", { name: "关闭助手" }).click();
  const editor = page.getByLabel("Markdown 编辑器");
  const longMarkdown = `# 超长原文\n\n${"完整翻译段落。".repeat(35_800)}`;
  const longSave = page.waitForResponse((response) => {
    const request = response.request();
    return response.ok() && request.method() === "PATCH" && /\/api\/documents\/[^/]+$/u.test(new URL(request.url()).pathname) &&
      (request.postDataJSON() as { markdown?: string }).markdown === longMarkdown;
  });
  await editor.fill(longMarkdown);
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await longSave;
  await expect(page.getByText("已保存", { exact: true })).toBeVisible({ timeout: 8_000 });
  const originalMarkdown = await editor.textContent();
  await page.getByRole("button", { name: "翻译", exact: true }).click();
  await expect(panel.getByRole("button", { name: "翻译", exact: true })).toHaveAttribute("aria-pressed", "true");
  const language = panel.getByLabel("翻译目标语言");
  await language.click();
  await expect(page.getByRole("option")).toHaveCount(11);
  await page.getByRole("option", { name: "English", exact: true }).click();
  const translationPreviewResponse = page.waitForResponse((response) => response.request().method() === "POST" && /\/derived-preview$/u.test(new URL(response.url()).pathname));
  const translationRequest = page.waitForRequest((request) => request.method() === "POST" && /\/derived-task$/u.test(new URL(request.url()).pathname));
  await panel.getByRole("button", { name: "开始生成", exact: true }).click();
  const translationPreview = await (await translationPreviewResponse).json() as { revision: number; sendHash: string };
  expect((await translationRequest).postDataJSON()).toMatchObject({ type: "translation", revision: translationPreview.revision, sendHash: translationPreview.sendHash });
  await expect(panel.getByLabel("模型发送范围预览")).toHaveCount(0);
  await expect(panel.getByText("翻译 · English正在生成")).toBeVisible();
  await expect(panel.getByText(/处理进度 [1-9]\d* \/ \d+/u)).toBeVisible({ timeout: 8_000 });
  await expect(page.locator(".ui-toast--success").getByText("翻译 · English已生成", { exact: false })).toBeVisible({ timeout: 45_000 });
  await expect(panel.getByText("翻译 · English", { exact: true }).last()).toBeVisible();
  await expect(panel.getByText("结果超过25万字符", { exact: false })).toBeVisible();
  await expect(panel.getByLabel("生成结果纯文本")).toBeVisible();
  await expect(panel.getByRole("heading", { name: "译文：超长原文" })).toHaveCount(0);
  await panel.getByRole("button", { name: "显示排版" }).click();
  await expect(panel.getByRole("heading", { name: "译文：超长原文" })).toBeVisible();
  await expect(page.getByLabel("Markdown 编辑器")).toHaveText(originalMarkdown || "");

  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "智能设置", exact: true }).click();
  await page.getByRole("button", { name: "关闭清空" }).click();
  await page.getByRole("alertdialog", { name: "关闭清空" }).getByRole("button", { name: "关闭清空" }).click();
  await expect(page.getByText(/AI 已关闭，并删除 5 条生成结果/u)).toBeVisible();
  await page.getByRole("button", { name: "返回列表" }).click();
  await page.getByRole("button", { name: "智能助手", exact: true }).click();
  await expect(page.getByText("还没有生成结果。", { exact: false })).toBeVisible();
});

test("deletes a complete backup after confirmation", async ({ page }) => {
  await page.goto("/");
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  if (await deferSetup.isVisible()) await deferSetup.click();
  await page.getByRole("button", { name: "备份恢复", exact: true }).click();
  await expect(page.getByRole("heading", { name: "备份恢复", exact: true })).toBeVisible();
  const backupRows = page.locator(".backup-row");
  const before = await backupRows.count();
  await page.getByRole("button", { name: "立即备份" }).click();
  await expect(page.getByText("备份已完成，并通过检查。")).toBeVisible();
  await expect(backupRows).toHaveCount(before + 1);
  await backupRows.first().getByRole("button", { name: "删除备份" }).click();
  const dialog = page.getByRole("alertdialog", { name: "删除备份" });
  await expect(dialog).toContainText("删除后无法恢复");
  await dialog.getByRole("button", { name: "删除备份" }).click();
  await expect(page.getByText("备份已删除。")).toBeVisible();
  await expect(backupRows).toHaveCount(before);
});

test("imports, restores history, trashes, restores, searches, exports, and blocks raw scripts", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("zhiye:reader-sidebar:v1", JSON.stringify({ recordHistory: true })));
  test.setTimeout(60_000);
  const remoteImageRequests: string[] = [];
  await page.route("https://assets.example.test/**", async (route) => {
    remoteImageRequests.push(route.request().url());
    await route.abort();
  });
  const onboardingResponse = await page.request.get("/api/settings/onboarding");
  const onboarding = await onboardingResponse.json() as { completed: boolean; revision: number };
  if (!onboarding.completed) {
    const completed = await page.request.put("/api/settings/onboarding", {
      data: { completed: true, revision: onboarding.revision },
      headers: { "X-Zhiye-Data-Epoch": onboardingResponse.headers()["x-zhiye-data-epoch"] },
    });
    expect(completed.ok()).toBe(true);
  }
  await page.goto("/");
  await page.getByRole("button", { name: "备份恢复", exact: true }).click();
  await expect(page.getByRole("heading", { name: "备份恢复", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "立即备份" }).click();
  await expect(page.getByText("备份已完成，并通过检查。")).toBeVisible();
  await expect(page.getByText("检查通过").first()).toBeVisible();
  const backupRows = page.locator(".backup-row");
  const backupCount = await backupRows.count();
  const exportButton = backupRows.first().getByRole("button", { name: "下载备份" });
  const downloadPromise = page.waitForEvent("download");
  await exportButton.click();
  const exportDialog = page.getByRole("alertdialog", { name: "下载备份" });
  await expect(exportDialog).toContainText("包含完整资料");
  await exportDialog.getByRole("button", { name: "继续下载" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.zhiye-backup$/u);
  const downloadPath = await download.path();
  if (!downloadPath) throw new Error("浏览器未保留导出备份");

  const restoreRequests: string[] = [];
  const recordRestore = (request: Request) => {
    if (/\/api\/data-safety\/backups\/[^/]+\/restore$/u.test(new URL(request.url()).pathname)) restoreRequests.push(request.url());
  };
  page.on("request", recordRestore);
  const importResponsePromise = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/data-safety/backups/import");
  await page.getByLabel("导入备份文件").setInputFiles({
    name: download.suggestedFilename(),
    mimeType: "application/vnd.zhiye.backup+zip",
    buffer: await readFile(downloadPath),
  });
  const importDialog = page.getByRole("alertdialog", { name: "导入备份" });
  await expect(importDialog).toContainText("导入不替换当前资料，也不会自动恢复");
  await importDialog.getByRole("button", { name: "继续导入" }).click();
  const importResponse = await importResponsePromise;
  expect(importResponse.status()).toBe(201);
  const importedBackup = await importResponse.json() as { id: string };
  await expect(page.getByText("备份已导入并检查，当前资料未改动。")).toBeVisible();
  await expect(backupRows).toHaveCount(backupCount + 1);
  expect(restoreRequests).toEqual([]);
  page.off("request", recordRestore);
  await expect(page.getByRole("heading", { name: "备份恢复", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "返回列表" }).click();

  const markerUrl = "https://example.com/full-backup-restore-marker";
  await page.getByLabel("网页链接").fill(markerUrl);
  const markerResponsePromise = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/documents");
  await page.getByRole("button", { name: "保存网页" }).click();
  const markerResponse = await markerResponsePromise;
  const marker = await markerResponse.json() as { document: { id: string } };
  await expect(page.getByLabel("文档标题")).toHaveValue("远端测试文章", { timeout: 8_000 });

  await page.getByRole("button", { name: "备份恢复", exact: true }).click();
  const importedRow = backupRows.first();
  await expect(importedRow).toHaveCount(1);
  const restoredResponsePromise = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/data-safety/backups/${encodeURIComponent(importedBackup.id)}/restore`);
  const reloadPromise = page.waitForEvent("framenavigated");
  await importedRow.getByRole("button", { name: "恢复备份" }).click();
  await page.getByRole("alertdialog", { name: "恢复备份" }).getByRole("button", { name: "开始恢复" }).click();
  expect((await restoredResponsePromise).ok()).toBe(true);
  await reloadPromise;
  expect((await page.request.get(`/api/documents/${encodeURIComponent(marker.document.id)}`)).status()).toBe(404);
  await expect(page.getByLabel("网页链接")).toBeVisible();

  await page.getByLabel("网页链接").fill("https://example.com/requested");
  await page.getByRole("button", { name: "保存网页" }).click();

  await expect(page.getByLabel("文档标题")).toHaveValue("远端测试文章", { timeout: 8_000 });
  await expect(page.getByRole("heading", { name: "抓取成功" })).toBeVisible();
  const offlineImage = page.locator(".offline-image img");
  await expect(offlineImage).toHaveAttribute("src", /\/api\/assets\/[a-f0-9]{64}$/u);
  await expect.poll(() => offlineImage.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  await expect(page.getByText("图片离线保存失败", { exact: false })).toBeVisible();
  await expect(page.locator(".markdown-preview img")).toHaveCount(1);
  await expect(page.getByLabel("Markdown 编辑器")).toContainText(readyImageUrl);
  await expect(page.getByLabel("Markdown 编辑器")).toContainText(failedImageUrl);
  expect(remoteImageRequests).toEqual([]);
  expect(await page.evaluate(() => (window as typeof window & { __zhiyeXss?: boolean }).__zhiyeXss)).toBeUndefined();

  await page.getByRole("button", { name: "内容检查" }).click();
  const quality = page.getByRole("complementary", { name: "内容检查" });
  await expect(quality.getByText("正文待确认")).toBeVisible();
  await expect(quality.getByText("1 张图片未能离线保存")).toBeVisible();
  await quality.getByRole("button", { name: "查看记录" }).click();
  const captureHistory = page.getByRole("complementary", { name: "收取记录" });
  await expect(captureHistory.getByText("e2e-capture@1")).toBeVisible();
  await captureHistory.getByRole("button", { name: "重新整理" }).click();
  await expect(captureHistory.getByText("已从本地 网页存档生成候选，尚未修改正文。")).toBeVisible();
  await expect(page.getByLabel("Markdown 编辑器")).not.toContainText("只来自网页存档");
  await captureHistory.getByLabel("替换正文").check();
  await page.evaluate(async () => {
    const listResponse = await fetch("/api/documents?page=1");
    const epoch = listResponse.headers.get("X-Zhiye-Data-Epoch")!;
    const list = await listResponse.json() as {
      items: Array<{ id: string }>;
    };
    const document = await fetch(`/api/documents/${list.items[0].id}`).then((response) => response.json()) as {
      id: string;
      revision: number;
    };
    await fetch(`/api/documents/${document.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch },
      body: JSON.stringify({ revision: document.revision, markdown: "# 并发保护正文" }),
    });
  });
  await captureHistory.getByRole("button", { name: "确认替换" }).click();
  await expect(captureHistory.getByText("文档已在别处变化，请重新从快照生成对比。")).toBeVisible();
  await expect(page.getByLabel("Markdown 编辑器")).toContainText("并发保护正文");
  await captureHistory.getByRole("button", { name: "重新整理" }).click();
  await expect(captureHistory.getByText("已从本地 网页存档生成候选，尚未修改正文。")).toBeVisible();
  await captureHistory.getByLabel("替换正文").check();
  await captureHistory.getByRole("button", { name: "确认替换" }).click();
  await expect(captureHistory.getByText("已确认替换，原修订仍保留在历史中。")).toBeVisible();
  await expect(page.getByLabel("Markdown 编辑器")).toContainText("只来自网页存档");
  await captureHistory.getByRole("button", { name: "关闭收取记录" }).click();

  await page.evaluate(async () => {
    const listResponse = await fetch("/api/documents?page=1");
    const epoch = listResponse.headers.get("X-Zhiye-Data-Epoch")!;
    const list = await listResponse.json() as {
      items: Array<{ id: string }>;
    };
    const document = await fetch(`/api/documents/${list.items[0].id}`).then((response) => response.json()) as {
      id: string;
      revision: number;
      title: string;
      tags: string[];
    };
    await fetch(`/api/documents/${document.id}/draft`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch },
      body: JSON.stringify({
        expectedDraftRevision: null,
        baseRevision: document.revision,
        title: document.title,
        markdown: "## 恢复草稿\n\n关闭前必须落盘。",
        tags: document.tags,
      }),
    });
  });
  await page.reload();
  await page.locator("#library-panel").getByRole("button", { name: "远端测试文章", exact: true }).click();
  await expect(page.getByText("已恢复上次未正式保存的本地草稿。")).toBeVisible();
  const closeMarker = `close-${Date.now()}`;
  const closeMarkdown = `## 关闭前草稿\n\n${closeMarker}`;
  const closeAttemptId = "9001";
  const closeOrder: string[] = [];
  page.on("requestfinished", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (request.method() === "PUT" && pathname.endsWith("/draft")) {
      const body = request.postDataJSON() as { markdown?: string };
      if (body.markdown === closeMarkdown) closeOrder.push("draft");
    }
    if (request.method() === "POST" && pathname === "/api/desktop/close-ready") {
      const body = request.postDataJSON() as { attemptId?: string };
      if (body.attemptId === closeAttemptId) closeOrder.push("ready");
    }
  });
  const closeEditor = page.getByLabel("Markdown 编辑器");
  await closeEditor.fill(closeMarkdown);
  await page.evaluate((attemptId) => {
    window.dispatchEvent(new CustomEvent("zhiye:close-requested", { detail: { attemptId } }));
  }, closeAttemptId);
  await expect(page.getByLabel("文档标题")).toBeDisabled();
  await expect.poll(() => closeOrder.at(-1)).toBe("ready");
  expect(closeOrder).toEqual(["draft", "ready"]);
  await page.evaluate((attemptId) => {
    window.dispatchEvent(new CustomEvent("zhiye:close-timeout", { detail: { attemptId } }));
  }, closeAttemptId);
  await expect(page.getByLabel("文档标题")).toBeEnabled();

  const titleEditor = page.getByLabel("文档标题");
  await titleEditor.fill("  人工整理标题  ");
  const editor = page.getByLabel("Markdown 编辑器");
  await editor.click();
  await editor.press("Control+A");
  await editor.fill("# 第一版\n\n第一版正文");
  await page.getByPlaceholder("用逗号分隔").fill("测试, 本地");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("已保存", { exact: true })).toBeVisible({ timeout: 5_000 });
  await expect(page.getByText("已同步", { exact: true })).toBeVisible({ timeout: 5_000 });

  const currentStoredDraft = () => page.evaluate(async () => {
    const list = await fetch("/api/documents?page=1").then((response) => response.json()) as {
      items: Array<{ id: string }>;
    };
    const draft = await fetch(`/api/documents/${list.items[0].id}/draft`).then((response) => response.json()) as {
      markdown: string;
    } | null;
    return draft?.markdown ?? null;
  });
  const currentStoredMarkdown = () => page.evaluate(async () => {
    const list = await fetch("/api/documents?page=1").then((response) => response.json()) as {
      items: Array<{ id: string }>;
    };
    const document = await fetch(`/api/documents/${list.items[0].id}`).then((response) => response.json()) as {
      markdown: string;
    };
    return document.markdown;
  });
  await expect(titleEditor).toHaveValue("人工整理标题");
  await expect.poll(currentStoredDraft).toBeNull();
  await page.reload();
  await page.locator("#library-panel").getByRole("button", { name: "人工整理标题", exact: true }).click();
  await expect(page.getByText("已恢复上次未正式保存的本地草稿。")).toHaveCount(0);
  await expect(titleEditor).toHaveValue("人工整理标题");

  const undoneMarker = `undo-${Date.now()}`;
  const firstMarkdown = "# 第一版\n\n第一版正文";
  let releaseUndoPut!: () => void;
  let undoPutStarted = false;
  let releaseUndoDelete!: () => void;
  let undoDeleteStarted = false;
  const undoPutGate = new Promise<void>((resolve) => {
    releaseUndoPut = resolve;
  });
  const undoDeleteGate = new Promise<void>((resolve) => {
    releaseUndoDelete = resolve;
  });
  await page.route("**/api/documents/*/draft", async (route) => {
    const request = route.request();
    const body = request.method() === "PUT" ? request.postDataJSON() as { markdown?: string } : null;
    if (body?.markdown?.includes(undoneMarker)) {
      undoPutStarted = true;
      await undoPutGate;
    }
    if (request.method() === "DELETE") {
      undoDeleteStarted = true;
      await undoDeleteGate;
    }
    await route.continue();
  });
  await editor.fill(`${firstMarkdown}\n\n${undoneMarker}`);
  const undoPutResponse = page.waitForResponse((response) => {
    const request = response.request();
    if (request.method() !== "PUT" || !new URL(request.url()).pathname.endsWith("/draft")) return false;
    return (request.postDataJSON() as { markdown?: string }).markdown?.includes(undoneMarker) ?? false;
  });
  await expect.poll(() => undoPutStarted).toBe(true);
  await editor.fill(firstMarkdown);
  releaseUndoPut();
  await undoPutResponse;
  const undoDeleteResponse = page.waitForResponse((response) =>
    response.request().method() === "DELETE" && new URL(response.url()).pathname.endsWith("/draft")
  );
  await expect.poll(() => undoDeleteStarted).toBe(true);
  expect(await page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    return { dispatched: window.dispatchEvent(event), prevented: event.defaultPrevented };
  })).toEqual({ dispatched: false, prevented: true });
  releaseUndoDelete();
  await undoDeleteResponse;
  await expect.poll(currentStoredDraft).toBeNull();
  await page.unroute("**/api/documents/*/draft");
  await page.reload();
  await page.locator("#library-panel").getByRole("button", { name: "人工整理标题", exact: true }).click();
  await expect(page.getByText("已恢复上次未正式保存的本地草稿。")).toHaveCount(0);
  await expect(editor).not.toContainText(undoneMarker);

  const remoteMarker = `remote-${Date.now()}`;
  const localConflictMarker = `local-${Date.now()}`;
  await editor.fill(`${firstMarkdown}\n\n准备草稿`);
  await expect.poll(currentStoredDraft).toContain("准备草稿");
  await page.evaluate(async (markdown) => {
    const listResponse = await fetch("/api/documents?page=1");
    const epoch = listResponse.headers.get("X-Zhiye-Data-Epoch")!;
    const list = await listResponse.json() as {
      items: Array<{ id: string }>;
    };
    const document = await fetch(`/api/documents/${list.items[0].id}`).then((response) => response.json()) as {
      id: string;
      revision: number;
      title: string;
      tags: string[];
    };
    const draft = await fetch(`/api/documents/${document.id}/draft`).then((response) => response.json()) as {
      draftRevision: number;
    };
    await fetch(`/api/documents/${document.id}/draft`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch },
      body: JSON.stringify({
        expectedDraftRevision: draft.draftRevision,
        baseRevision: document.revision,
        title: document.title,
        markdown,
        tags: document.tags,
      }),
    });
  }, `${firstMarkdown}\n\n${remoteMarker}`);
  await editor.fill(`${firstMarkdown}\n\n${localConflictMarker}`);
  await expect(page.getByText("草稿在另一窗口发生了变化")).toBeVisible();
  expect(await page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    return { dispatched: window.dispatchEvent(event), prevented: event.defaultPrevented };
  })).toEqual({ dispatched: false, prevented: true });
  await page.getByRole("button", { name: "保留草稿" }).click();
  await expect(page.getByText("草稿在另一窗口发生了变化")).toHaveCount(0);
  await expect.poll(currentStoredDraft).toContain(localConflictMarker);
  await editor.fill(firstMarkdown);
  await expect.poll(currentStoredDraft).toBeNull();

  await editor.fill("# 第二版\n\n这段文字会被历史恢复替换。");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(currentStoredMarkdown).toContain("这段文字会被历史恢复替换。");
  const sidebar = page.getByRole("complementary", { name: "右侧功能区" });
  if (!await sidebar.isVisible()) await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
  await sidebar.getByRole("button", { name: "历史", exact: true }).click();
  await expect(sidebar.getByRole("heading", { name: "历史版本" })).toHaveCount(0);
  await expect(sidebar.getByLabel("文章编辑历史").locator(".history-version-row").first()).toBeVisible();
  const revisions = await page.evaluate(async () => {
    const list = await fetch("/api/documents?page=1").then(response => response.json()) as { items: Array<{ id: string }> };
    return fetch(`/api/documents/${list.items[0].id}/revisions?view=history`).then(response => response.json()) as Promise<{ entries: Array<{ revision: number; preview: string }> }>;
  });
  const secondNumber = revisions.entries[0].revision;
  const firstNumber = revisions.entries.find(entry => entry.preview.includes("第一版正文"))!.revision;
  const history = sidebar.getByLabel("文章编辑历史");
  await expect(history.getByText("第一版正文")).toHaveCount(0);
  await history.getByRole("button", { name: new RegExp(`^版本 ${secondNumber} `) }).click();
  const workspace = page.getByRole("dialog", { name: "版本历史" });
  const source = workspace.getByLabel("历史 Markdown 源文");
  await expect(source.locator(".history-source-added")).toContainText(["# 第二版", "这段文字会被历史恢复替换。"]);
  await expect(source.locator(".history-source-removed")).toContainText(["# 第一版", "第一版正文"]);
  await workspace.getByRole("button", { name: new RegExp(`^版本 ${firstNumber} `) }).click();
  await expect(source).toContainText("第一版正文");
  await workspace.getByRole("button", { name: "返回文章" }).click();
  await expect(workspace).toHaveCount(0);
  await expect(editor).toContainText("这段文字会被历史恢复替换。");
  const firstRevision = history.getByRole("button", { name: new RegExp(`^版本 ${firstNumber} `) });
  await expect(firstRevision).toBeVisible();
  await page.evaluate(async () => {
    const listResponse = await fetch("/api/documents?page=1");
    const epoch = listResponse.headers.get("X-Zhiye-Data-Epoch")!;
    const list = await listResponse.json() as {
      items: Array<{ id: string }>;
    };
    const document = await fetch(`/api/documents/${list.items[0].id}`).then((response) => response.json()) as {
      id: string;
      revision: number;
    };
    await fetch(`/api/documents/${document.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch },
      body: JSON.stringify({ revision: document.revision, title: "另一窗口更新" }),
    });
  });
  let releaseRevisionRestore!: () => void;
  let revisionRestoreStarted = false;
  const revisionRestoreGate = new Promise<void>((resolve) => {
    releaseRevisionRestore = resolve;
  });
  await page.route("**/api/documents/*/revisions/*/restore", async (route) => {
    revisionRestoreStarted = true;
    await revisionRestoreGate;
    await route.continue();
  });
  await firstRevision.click();
  await expect(workspace.getByLabel("历史 Markdown 源文")).toContainText("第一版正文");
  await workspace.getByRole("button", { name: "恢复版本" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "恢复", exact: true }).click();
  await expect.poll(() => revisionRestoreStarted).toBe(true);
  await expect(page.getByLabel("网页链接")).toBeDisabled();
  releaseRevisionRestore();
  await expect(page.getByText("织片已有新版")).toBeVisible();
  await page.unroute("**/api/documents/*/revisions/*/restore");
  await expect.poll(currentStoredDraft).toContain("第一版正文");
  const conflictMarker = `conflict-${Date.now()}`;
  await editor.fill(`# 第一版\n\n第一版正文\n\n${conflictMarker}`);
  await expect.poll(currentStoredDraft).toContain(conflictMarker);
  await page.reload();
  await page.getByRole("button", { name: "另一窗口更新", exact: true }).click();
  await expect(page.getByText("已恢复上次未正式保存的本地草稿。")).toBeVisible();
  await expect(page.getByText("织片已有新版")).toBeVisible();
  await expect(editor).toContainText(conflictMarker);
  await page.getByRole("button", { name: "保留修改" }).click();
  await expect(page.getByText("已保存", { exact: true })).toBeVisible({ timeout: 5_000 });
  await expect(page.getByRole("heading", { name: "第一版" })).toBeVisible();

  await editor.click();
  await editor.press("Control+A");
  await editor.fill("# 第一版\n\n第一版正文\n\n删除冲突后仍保留。");
  await page.evaluate(async () => {
    const listResponse = await fetch("/api/documents?page=1");
    const epoch = listResponse.headers.get("X-Zhiye-Data-Epoch")!;
    const list = await listResponse.json() as {
      items: Array<{ id: string; revision: number }>;
    };
    await fetch(`/api/documents/${list.items[0].id}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch },
      body: JSON.stringify({ revision: list.items[0].revision }),
    });
  });
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("织片已删除")).toBeVisible({ timeout: 5_000 });
  await page.getByRole("button", { name: "保留修改" }).click();
  await expect(page.getByText("已保存", { exact: true })).toBeVisible({ timeout: 5_000 });
  await expect(page.getByLabel("Markdown 预览").getByText("删除冲突后仍保留。")).toBeVisible();

  const downloadStarted = page.waitForEvent("download");
  await page.getByRole("link", { name: /导出 \.md/ }).click();
  expect((await downloadStarted).suggestedFilename()).toMatch(/\.md$/u);

  await page.getByRole("button", { name: "删除资料" }).click();
  const trashDialog = page.getByRole("alertdialog", { name: "删除资料" });
  await expect(trashDialog).toContainText("之后可以恢复");
  await trashDialog.getByRole("button", { name: "删除资料" }).click();
  await expect(page.getByRole("navigation", { name: "目录分类" }).getByRole("button", { name: "回收站", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel("文档标题")).toBeDisabled();
  let releaseTrashRestore!: () => void;
  let trashRestoreStarted = false;
  const trashRestoreGate = new Promise<void>((resolve) => {
    releaseTrashRestore = resolve;
  });
  await page.route("**/api/documents/*/restore", async (route) => {
    trashRestoreStarted = true;
    await trashRestoreGate;
    await route.continue();
  });
  await page.getByRole("button", { name: "恢复资料" }).click();
  await expect.poll(() => trashRestoreStarted).toBe(true);
  await expect(page.getByLabel("网页链接")).toBeDisabled();
  releaseTrashRestore();
  await expect(page.getByRole("button", { name: "资料库", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel("文档标题")).toBeEnabled();
  await page.unroute("**/api/documents/*/restore");

  await page.reload();
  await page.locator("#library-panel").getByRole("button", { name: "人工整理标题", exact: true }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("人工整理标题");
  await expect(page.getByRole("heading", { name: "第一版" })).toBeVisible();
  await page.getByRole("navigation", { name: "目录分类" }).getByRole("button", { name: "搜索", exact: true }).click();
  await page.getByRole("searchbox", { name: "搜索文档", exact: true }).fill("第一版正文");
  await expect(page.locator(".library-search-result-title").filter({ hasText: "人工整理标题" })).toBeVisible();
  await page.getByRole("navigation", { name: "目录分类" }).getByRole("button", { name: "全部资料", exact: true }).click();

  const captureBand = page.locator(".capture-band");
  const captureInput = page.getByLabel("网页链接");
  await captureInput.fill("https://example.com/requested");
  await page.getByRole("button", { name: "保存网页" }).click();
  const sourceDuplicate = captureBand.locator(".import-duplicate");
  await expect(sourceDuplicate.getByText("这个网页已经保存过。")).toBeVisible();
  await expect(sourceDuplicate.getByRole("button", { name: "保留两篇" })).toHaveCount(0);
  await sourceDuplicate.getByRole("button", { name: "打开已有" }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("人工整理标题");

  await captureInput.fill("https://example.com/canonical");
  await page.getByRole("button", { name: "保存网页" }).click();
  const resolvedPrompt = captureBand.locator(".import-duplicate");
  await expect(resolvedPrompt.getByText("这个链接对应的织片已存在。")).toBeVisible();
  await expect(resolvedPrompt.getByRole("button", { name: "打开已有" })).toBeVisible();
  await resolvedPrompt.getByRole("button", { name: "保留两篇" }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("远端测试文章", { timeout: 8_000 });
  await expect(captureBand.getByText("已保留为另一张织片，两篇内容都不会被删除。")).toBeVisible();
  await expect(page.locator(".duplicate-banner")).toHaveCount(0);
  await page.locator("#library-panel").getByRole("button", { name: "人工整理标题", exact: true }).click();
  await page.locator("#library-panel").getByRole("button", { name: "远端测试文章", exact: true }).click();
  await expect(page.locator(".duplicate-banner")).toHaveCount(0);

  await page.reload();
  await page.locator("#library-panel").getByRole("button", { name: "远端测试文章", exact: true }).click();
  const duplicateBanner = page.locator(".duplicate-banner");
  await expect(duplicateBanner.getByText("发现另一篇相同来源的知识")).toBeVisible();
  await expect(duplicateBanner.getByRole("button", { name: "打开已有" })).toBeVisible();
  await duplicateBanner.getByRole("button", { name: "打开已有" }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("人工整理标题");
  await page.getByRole("navigation", { name: "目录分类" }).getByRole("button", { name: "回收站", exact: true }).click();
  await expect(page.getByRole("navigation", { name: "目录分类" }).getByRole("button", { name: "回收站", exact: true })).toHaveAttribute("aria-pressed", "true");

  await page.getByRole("navigation", { name: "目录分类" }).getByRole("button", { name: "全部资料", exact: true }).click();
  await page.locator("#library-panel").getByRole("button", { name: "远端测试文章", exact: true }).click();
  await expect(duplicateBanner).toHaveCount(0);

  await captureBand.getByRole("button", { name: "暂停收取" }).click();
  await expect(captureBand.getByRole("button", { name: "继续收取" })).toBeVisible();
  await captureInput.fill("https://example.com/queued-cancel");
  await page.getByRole("button", { name: "保存网页" }).click();
  await expect(page.getByRole("heading", { name: "等待继续收取" })).toBeVisible();
  await expect(captureBand.getByText("队列已暂停 · 1 篇等待")).toBeVisible();
  await page.getByRole("button", { name: "取消等待" }).click();
  await expect(page.getByText("CAPTURE_CANCELLED")).toBeVisible();
  await captureBand.getByRole("button", { name: "继续收取" }).click();
  await expect(captureBand.getByRole("button", { name: "暂停收取" })).toBeVisible();

  await page.locator("#library-panel").getByRole("button", { name: "人工整理标题", exact: true }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("人工整理标题");
  await page.getByLabel("作者", { exact: true }).fill("林舟");
  await page.getByLabel("发布日期").fill("2025-05-06");
  await page.getByLabel("来源备注").fill("用于 M3 的来源核验。");
  await page.getByRole("button", { name: "保存来源" }).click();
  await expect(page.getByText("来源信息已保存。")).toBeVisible();

  await page.locator(".document-actions").getByRole("button", { name: "收藏" }).click();
  await expect(page.getByRole("button", { name: "取消收藏" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("region", { name: "文档工作台" }).getByRole("button", { name: "归档", exact: true }).click();
  await expect(page.getByRole("button", { name: "取消归档" })).toBeVisible();

  await page.getByRole("button", { name: "分类管理" }).click();
  const collectionManager = page.getByRole("complementary", { name: "专题管理" });
  await collectionManager.getByLabel("新专题名").fill("阅读清单");
  await collectionManager.getByRole("button", { name: "新建专题" }).click();
  await expect(collectionManager.getByText("阅读清单", { exact: true })).toBeVisible();
  await page.getByRole("group", { name: "专题" }).getByLabel("阅读清单").click();
  await expect(page.getByText("已加入专题。")).toBeVisible();
  await expect(page.getByRole("group", { name: "专题" }).getByLabel("阅读清单")).toBeChecked();
  await collectionManager.getByRole("button", { name: "改名 阅读清单" }).click();
  await collectionManager.getByLabel("专题名称", { exact: true }).fill("研究清单");
  await collectionManager.getByRole("button", { name: "保存名称" }).click();
  await expect(page.getByText("专题已更名为“研究清单”。")).toBeVisible();

  await page.reload();
  await page.locator("#library-panel").getByRole("button", { name: "人工整理标题", exact: true }).click();
  await expect(page.getByLabel("作者", { exact: true })).toHaveValue("林舟");
  await expect(page.getByLabel("发布日期")).toHaveValue("2025-05-06");
  await expect(page.getByLabel("来源备注")).toHaveValue("用于 M3 的来源核验。");
  await expect(page.getByRole("button", { name: "取消收藏" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "取消归档" })).toBeVisible();
  await expect(page.getByRole("group", { name: "专题" }).getByLabel("研究清单")).toBeChecked();

  await page.getByRole("button", { name: "分类管理" }).click();
  const reloadedCollectionManager = page.getByRole("complementary", { name: "专题管理" });
  await reloadedCollectionManager.getByLabel("新专题名").fill("临时专题");
  await reloadedCollectionManager.getByRole("button", { name: "新建专题" }).click();
  await page.getByRole("group", { name: "专题" }).getByLabel("临时专题").click();
  await expect(page.getByText("已加入专题。")).toBeVisible();
  const temporaryCollection = reloadedCollectionManager.getByRole("listitem").filter({ hasText: "临时专题" });
  await expect(temporaryCollection.getByText("1 张织片")).toBeVisible();
  await temporaryCollection.getByRole("button", { name: "删除 临时专题" }).click();
  const deleteCollectionDialog = page.getByRole("alertdialog", { name: "删除专题" });
  await expect(deleteCollectionDialog).toContainText("临时专题");
  await expect(deleteCollectionDialog).toContainText("1 张织片");
  await deleteCollectionDialog.getByRole("button", { name: "删除专题" }).click();
  await expect(page.getByText("已删除专题“临时专题”，从 1 张织片中移除。")).toBeVisible();
  await expect(page.getByRole("group", { name: "专题" }).getByLabel("临时专题")).toHaveCount(0);

  let releaseStaleCollections!: () => void;
  let staleCollectionsReady = false;
  let staleCollectionsSettled = false;
  const staleCollectionsGate = new Promise<void>((resolve) => {
    releaseStaleCollections = resolve;
  });
  await page.route("**/api/collections", async (route) => {
    if (route.request().method() !== "GET" || staleCollectionsReady) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    staleCollectionsReady = true;
    await staleCollectionsGate;
    try {
      await route.fulfill({ response });
    } catch {
      // A successful collection mutation aborts this obsolete request.
    } finally {
      staleCollectionsSettled = true;
    }
  });
  await page.getByRole("button", { name: "备份恢复", exact: true }).click();
  await page.getByRole("button", { name: "返回列表" }).click();
  await expect.poll(() => staleCollectionsReady).toBe(true);
  const delayedCollectionManager = page.getByRole("complementary", { name: "专题管理" });
  await delayedCollectionManager.getByLabel("新专题名").fill("延迟响应专题");
  await delayedCollectionManager.getByRole("button", { name: "新建专题" }).click();
  await expect(delayedCollectionManager.getByText("延迟响应专题", { exact: true })).toBeVisible();
  releaseStaleCollections();
  await expect.poll(() => staleCollectionsSettled).toBe(true);
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
  await expect(delayedCollectionManager.getByText("延迟响应专题", { exact: true })).toBeVisible();
  await page.unroute("**/api/collections");

  await page.getByRole("button", { name: "关闭分类管理" }).click();
  const libraryViews = page.getByRole("navigation", { name: "目录分类" });
  await libraryViews.getByRole("button", { name: "收藏", exact: true }).click();
  const keyboardRow = page.locator("#library-panel").getByRole("button", { name: "人工整理标题", exact: true });
  await expect(keyboardRow).toBeVisible();
  await page.keyboard.press("?");
  await expect(page.getByRole("dialog", { name: "使用帮助" })).toBeVisible();
  await page.getByRole("button", { name: "关闭帮助" }).click();
  await keyboardRow.focus();
  await page.keyboard.press("x");
  await expect(page.getByLabel("选择 人工整理标题")).toBeChecked();
  await chooseUiOption(page, "批量操作", "取消归档");
  await page.getByRole("button", { name: "执行操作", exact: true }).click();
  await expect(page.getByText("已处理全部已选的 1 张织片。")).toBeVisible();
  await page.locator("#library-panel").getByRole("button", { name: "人工整理标题", exact: true }).click();
  await expect(page.getByRole("region", { name: "文档工作台" }).getByRole("button", { name: "归档", exact: true })).toBeVisible();

  let releaseMetadataPatch!: () => void;
  let metadataPatchStarted = false;
  let metadataPatchCount = 0;
  const metadataPatchGate = new Promise<void>((resolve) => {
    releaseMetadataPatch = resolve;
  });
  await page.route("**/api/documents/*", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.method() === "PATCH" && /^\/api\/documents\/[^/]+$/u.test(pathname)) {
      const body = request.postDataJSON() as { sourceNote?: string };
      if (body.sourceNote?.includes("关闭等待回归")) {
        metadataPatchCount += 1;
        if (metadataPatchCount === 1) {
          metadataPatchStarted = true;
          await metadataPatchGate;
        }
      }
    }
    await route.continue();
  });
  await page.getByLabel("来源备注").fill("关闭等待回归：不应用旧 revision 重复保存。");
  await page.getByRole("button", { name: "保存来源" }).click();
  await expect.poll(() => metadataPatchStarted).toBe(true);
  const metadataCloseAttemptId = "9002";
  const metadataCloseReady = page.waitForRequest((request) => {
    if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/desktop/close-ready") return false;
    return (request.postDataJSON() as { attemptId?: string }).attemptId === metadataCloseAttemptId;
  });
  await page.evaluate((attemptId) => {
    window.dispatchEvent(new CustomEvent("zhiye:close-requested", { detail: { attemptId } }));
  }, metadataCloseAttemptId);
  releaseMetadataPatch();
  await metadataCloseReady;
  expect(metadataPatchCount).toBe(1);
  await expect(page.getByLabel("来源备注")).toHaveValue("关闭等待回归：不应用旧 revision 重复保存。");
  await page.evaluate((attemptId) => {
    window.dispatchEvent(new CustomEvent("zhiye:close-timeout", { detail: { attemptId } }));
  }, metadataCloseAttemptId);
  await page.unroute("**/api/documents/*");

  let releaseOrganizationConflict!: () => void;
  let organizationPatchStarted = false;
  let conflictCloseReadyCount = 0;
  const organizationConflictGate = new Promise<void>((resolve) => {
    releaseOrganizationConflict = resolve;
  });
  await page.route("**/api/documents/*", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    const body = request.method() === "PATCH" ? request.postDataJSON() as { favorite?: boolean } : {};
    if (!/^\/api\/documents\/[^/]+$/u.test(pathname) || typeof body.favorite !== "boolean") {
      await route.continue();
      return;
    }
    organizationPatchStarted = true;
    await organizationConflictGate;
    const current = await route.fetch({ method: "GET", headers: { Accept: "application/json" } });
    await route.fulfill({
      status: 409,
      headers: {
        "Content-Type": "application/json",
        "X-Zhiye-Data-Epoch": request.headers()["x-zhiye-data-epoch"],
      },
      body: JSON.stringify({ error: { code: "REVISION_CONFLICT", message: "conflict", document: await current.json() } }),
    });
  });
  page.on("request", (request) => {
    if (
      request.method() === "POST" && new URL(request.url()).pathname === "/api/desktop/close-ready" &&
      (request.postDataJSON() as { attemptId?: string }).attemptId === "9003"
    ) conflictCloseReadyCount += 1;
  });
  await page.getByRole("button", { name: "取消收藏" }).click();
  await expect.poll(() => organizationPatchStarted).toBe(true);
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("zhiye:close-requested", { detail: { attemptId: "9003" } }));
  });
  releaseOrganizationConflict();
  await expect(page.getByText("关闭前无法保存更改：请先处理来源信息的版本有变。")).toBeVisible();
  expect(conflictCloseReadyCount).toBe(0);
  await page.unroute("**/api/documents/*");
});

test("desktop data safety shows the current knowledge-base path", async ({ page }) => {
  const dataDirectory = "/Users/e2e/Library/Application Support/io.github.sarainoq.zhiye";
  await page.addInitScript((path) => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {
        invoke: async (command: string) => {
          if (command === "take_external_intents") return [];
          if (command === "get_data_directory") return path;
          throw new Error(`Unexpected desktop command: ${command}`);
        },
      },
    });
  }, dataDirectory);
  const onboardingResponse = await page.request.get("/api/settings/onboarding");
  const onboarding = await onboardingResponse.json() as { completed: boolean; revision: number };
  if (onboarding.completed) {
    const reset = await page.request.put("/api/settings/onboarding", {
      data: { completed: false, revision: onboarding.revision },
      headers: { "X-Zhiye-Data-Epoch": onboardingResponse.headers()["x-zhiye-data-epoch"] },
    });
    expect(reset.ok()).toBe(true);
  }
  await page.goto("/");
  const setup = page.getByRole("dialog", { name: "开始使用织页" });
  await expect(setup.getByLabel("当前知识库路径", { exact: true })).toHaveText(dataDirectory);
  await setup.getByRole("button", { name: "使用此位置", exact: true }).click();
  await expect(setup).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "数据与存储", exact: true })).toBeVisible();
  await expect(setup).toHaveCount(0);
  await page.getByRole("button", { name: "数据与存储", exact: true }).click();
  const location = page.getByLabel(`当前知识库路径：${dataDirectory}`, { exact: true });
  await expect(location).toBeVisible();
  await expect(location).toHaveAttribute("title", dataDirectory);
  await page.getByRole("button", { name: "返回列表", exact: true }).click();
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("dialog", { name: "新建" }).getByRole("button", { name: "新建文章" }).click();
  await expect(page.locator(".workspace-location").getByText("未命名文章", { exact: true })).toBeVisible();
  const reader = page.getByRole("region", { name: "文档工作台" });
  await expect(reader.getByRole("button", { name: "编辑", exact: true })).toBeVisible();
  await expect(reader.getByLabel("来源信息")).toHaveCount(0);
  await reader.getByRole("button", { name: "智能助手", exact: true }).click();
  const derived = page.getByRole("complementary", { name: "智能助手" });
  await expect(derived).toBeVisible();
  await expect(derived.getByRole("button", { name: "推荐标签", exact: true })).toHaveCount(0);
  await derived.getByRole("button", { name: "关闭助手" }).click();
  await reader.getByRole("button", { name: "编辑", exact: true }).click();
  await expect(reader.getByRole("button", { name: "返回阅读", exact: true })).toBeVisible();
  await expect(reader.getByLabel("Markdown 编辑器")).toBeVisible();
});

test("desktop AI settings explains local key failures without cloud wording", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {
        invoke: async (command: string, args?: { endpointUrl?: string }) => {
          if (command === "take_external_intents") return [];
          if (command === "llm_keychain_status") return { configured: false, endpointUrl: null };
          if (command === "set_llm_api_key") return { configured: true, endpointUrl: args?.endpointUrl ?? null };
          if (command === "delete_llm_api_key") return { configured: false, endpointUrl: null };
          throw new Error(`Unexpected desktop command: ${command}`);
        },
      },
    });
  });
  await page.route("**/api/settings/llm/test", (route) => route.fulfill({
    status: 400,
    contentType: "application/json",
    body: JSON.stringify({ error: { code: "LLM_TARGET_BLOCKED", message: "blocked" } }),
  }));
  await page.goto("/");
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  if (await deferSetup.isVisible()) await deferSetup.click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "智能设置", exact: true }).click();
  await page.getByRole("button", { name: "在线服务", exact: true }).click();
  await page.getByLabel("在线模型").fill("desktop-e2e-model");
  await page.getByLabel("平台密钥").fill("desktop-e2e-key");
  await page.locator(".ai-keychain").getByRole("button", { name: "保存密钥", exact: true }).click();
  await expect(page.getByText("密钥已立即生效", { exact: false })).toBeVisible();
  await page.locator(".ai-connection-test").getByRole("button", { name: "测试连接", exact: true }).click();
  await expect(page.getByText("不允许访问这个服务地址", { exact: false })).toBeVisible();
  await expect(page.getByText("密钥不会因测试失败而写入数据库或备份。", { exact: true })).toBeVisible();
  await expect(page.getByText("密钥不会因测试失败而写入 D1 或备份。", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "删除密钥", exact: true }).click();
  await page.getByRole("alertdialog", { name: "删除在线模型密钥" }).getByRole("button", { name: "删除密钥", exact: true }).click();
  await expect(page.getByText("请填写当前平台的密钥", { exact: false })).toBeVisible();
});

test("routes desktop capture and file intents through existing imports", async ({ page }) => {
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.addInitScript(() => {
    const coldIntents = [
      { kind: "capture", url: "https://example.com/desktop-deep-link" },
      { kind: "markdown", token: "desktop-markdown", name: "desktop-note.md" },
    ];
    let takes = 0;
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {
        invoke: async (command: string, args?: { token?: string }) => {
          if (command === "take_external_intents") {
            takes += 1;
            if (takes === 1) return coldIntents.splice(0);
            if (takes === 2) {
              window.dispatchEvent(new Event("zhiye:external-intents-ready"));
              return [];
            }
            if (takes === 3) return [{ kind: "capture", url: "https://example.com/desktop-warm-link" }];
            return [];
          }
          if (command === "read_external_text" && args?.token === "desktop-markdown") {
            return { name: "desktop-note.md", content: "# 桌面 Markdown\n\n从 Finder 打开。" };
          }
          if (command === "get_data_directory") return "/Users/e2e/Library/Application Support/io.github.sarainoq.zhiye";
          throw new Error(`Unexpected desktop command: ${command}`);
        },
      },
    });
  });
  await page.route("**/health", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ ok: true, mode: "cloud-core" }),
  }));
  await page.goto("/");
  const deferSetup = page.getByRole("button", { name: "稍后设置" });
  if (await deferSetup.isVisible()) await deferSetup.click();
  await expect(page.locator(".portable-toolbar")).toHaveCount(0);
  await expect(page.locator(".library-directory .row-select")).toHaveCount(0);
  await expect(page.locator(".workspace-location").getByText("远端测试文章", { exact: true })).toBeVisible({ timeout: 8_000 });
  const reader = page.getByRole("region", { name: "文档工作台" });
  await expect(reader.getByRole("button", { name: "编辑", exact: true })).toBeVisible();
  await expect(reader.getByLabel("来源信息")).toHaveCount(0);
  for (const label of ["归档", "分类管理", "内容检查", "收取记录", "历史版本", "删除资料"]) {
    await expect(reader.getByRole("button", { name: label, exact: true })).toHaveCount(0);
  }
  await expect(reader.getByLabel("Markdown 预览")).toBeVisible();
  await expect(reader.getByText("READ ONLY · MARKDOWN", { exact: true })).toBeHidden();
  await expect.poll(() => page.evaluate(async () => {
    const value = await fetch("/api/documents?page=1").then((response) => response.json()) as {
      items: Array<{ sourceUrl: string }>;
    };
    return value.items.some((item) => item.sourceUrl === "https://example.com/desktop-warm-link");
  })).toBe(true);
  await expect(page.getByRole("dialog", { name: "导入" })).toHaveCount(0);
  await expect.poll(() => page.evaluate(async () => {
    const value = await fetch("/api/documents?page=1").then((response) => response.json());
    return value.items.some((item: { title: string }) => item.title === "desktop-note");
  })).toBe(true);
});

test("desktop Markdown opens in preview and reopening a source-linked file preserves existing edits", async ({ page }) => {
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.addInitScript(() => {
    let pending = true;
    window.addEventListener("test:open-markdown", () => {
      pending = true;
      window.dispatchEvent(new Event("zhiye:external-intents-ready"));
    });
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {
      invoke: async (command: string) => {
        if (command === "take_external_intents") {
          if (!pending) return [];
          pending = false;
          return [{ kind: "markdown", token: "preview-file", name: "preview-file.md" }];
        }
        if (command === "read_external_text") return { name: "preview-file.md", content: '---\nsource: "https://example.com/finder-preview"\n---\n# Finder preview\n\nOriginal file content.' };
        if (command === "discard_external_tokens") { window.dispatchEvent(new Event("test:discarded")); return null; }
        if (command === "updater_configured") return false;
        if (command === "get_data_directory") return "/tmp/zhiye-test";
        throw new Error(`Unexpected desktop command: ${command}`);
      },
    } });
  });
  await page.goto("/");
  const preview = page.getByLabel("Markdown 预览", { exact: true });
  await expect(preview).toContainText("Original file content.");
  await expect(page.getByRole("dialog", { name: "导入" })).toHaveCount(0);
  const id = await page.evaluate(async () => {
    const list = await fetch("/api/documents?page=1").then((response) => response.json());
    const item = list.items.find((value: { title: string }) => value.title === "preview-file");
    const current = await fetch(`/api/documents/${item.id}`);
    const document = await current.json();
    const response = await fetch(`/api/documents/${item.id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json", "x-zhiye-data-epoch": current.headers.get("x-zhiye-data-epoch")! },
      body: JSON.stringify({ markdown: "Preserved library edits.", revision: document.revision }),
    });
    if (!response.ok) throw new Error(`Edit failed: ${response.status}`);
    return item.id as string;
  });
  const reopened = page.waitForResponse((response) => /\/api\/imports\/[^/]+\/apply$/u.test(response.url()) && response.request().method() === "POST");
  await page.evaluate(() => window.dispatchEvent(new Event("test:open-markdown")));
  expect((await reopened).ok()).toBe(true);
  await expect.poll(() => page.evaluate(async (documentId) => {
    const document = await fetch(`/api/documents/${documentId}`).then((response) => response.json());
    const list = await fetch("/api/documents?page=1").then((response) => response.json());
    return { markdown: document.markdown, copies: list.items.filter((item: { title: string }) => item.title === "preview-file").length };
  }, id)).toEqual({ markdown: "Preserved library edits.", copies: 1 });
  await expect(page.getByRole("dialog", { name: "导入" })).toHaveCount(0);
  await page.getByRole("button", { name: "导入", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导入", exact: true });
  await dialog.getByRole("button", { name: "Markdown", exact: true }).click();
  await dialog.getByLabel("选择 Markdown 文件").setInputFiles({ name: "staged.md", mimeType: "text/markdown", buffer: Buffer.from("Staged content") });
  await dialog.getByRole("button", { name: "检查内容" }).click();
  await expect(dialog.locator(".bulk-preview-list")).toContainText("staged");
  const externalRequests: string[] = [];
  page.on("request", (request) => { if (request.method() === "POST" && request.url().includes("/api/imports/")) externalRequests.push(request.url()); });
  await page.evaluate(() => new Promise<void>((resolve) => {
    window.addEventListener("test:discarded", () => resolve(), { once: true });
    window.dispatchEvent(new Event("test:open-markdown"));
  }));
  await expect(page.getByText("请先完成或关闭当前导入窗口，再重新打开 Markdown 文件。", { exact: true })).toBeVisible();
  await expect(dialog.locator(".bulk-preview-list")).toContainText("staged");
  expect(externalRequests).toEqual([]);

});

test("desktop updater confirms, verifies a backup, reports progress, and keeps failures retryable", async ({ page }) => {
  await page.addInitScript(() => {
    type UpdaterHarness = {
      check: "none" | "available";
      download: "waiting" | "failed";
      calls: string[];
      releaseDownload?: () => void;
    };
    const harness: UpdaterHarness = { check: "none", download: "failed", calls: [] };
    Object.assign(window, { __UPDATER_TEST__: harness });
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {
        transformCallback: () => 1,
        unregisterCallback: () => undefined,
        invoke: async (command: string, args?: { onEvent?: { onmessage: (event: unknown) => void } }) => {
          harness.calls.push(command);
          if (command === "take_external_intents") return [];
          if (command === "updater_configured") return new URL(location.href).searchParams.get("updater") !== "0";
          if (command === "plugin:resources|close") return undefined;
          if (command === "plugin:updater|check") {
            return harness.check === "none" ? null : {
              rid: 7,
              currentVersion: "0.9.0",
              version: "1.0.0",
              date: "2026-08-12T00:00:00Z",
              body: "签名正式版",
              rawJson: {},
            };
          }
          if (command === "plugin:updater|download_and_install") {
            args?.onEvent?.onmessage({ event: "Started", data: { contentLength: 100 } });
            args?.onEvent?.onmessage({ event: "Progress", data: { chunkLength: 25 } });
            if (harness.download === "failed") throw new Error("模拟下载中断");
            await new Promise<void>((resolve) => { harness.releaseDownload = resolve; });
            args?.onEvent?.onmessage({ event: "Progress", data: { chunkLength: 75 } });
            args?.onEvent?.onmessage({ event: "Finished" });
            return undefined;
          }
          if (command === "restart_after_update") return undefined;
          throw new Error(`Unexpected desktop command: ${command}`);
        },
      },
    });
  });
  await page.route("**/api/settings/onboarding", (route) => route.fulfill({ json: { completed: true, revision: 1 } }));
  await page.goto("/?updater=0");
  const deferOnboarding = page.getByRole("button", { name: "稍后设置" });
  if (await deferOnboarding.isVisible()) await deferOnboarding.click();
  await expect(page.locator(".masthead")).toHaveCount(0);
  await page.getByRole("button", { name: "使用帮助", exact: true }).click();
  await expect(page.getByRole("button", { name: "检查更新" })).toHaveCount(0);
  await page.goto("/");
  if (await deferOnboarding.isVisible()) await deferOnboarding.click();
  await page.getByRole("button", { name: "使用帮助", exact: true }).click();
  const updateButton = page.getByRole("button", { name: "检查更新" });
  await expect(updateButton).toBeVisible();

  await updateButton.click();
  await expect(page.getByText("已是最新版本。")).toBeVisible();
  await page.getByRole("button", { name: "稍后", exact: true }).click();

  await page.evaluate(() => {
    (window as typeof window & { __UPDATER_TEST__: { check: string } }).__UPDATER_TEST__.check = "available";
  });
  await updateButton.click();
  await expect(page.getByText("v0.9.0 → v1.0.0")).toBeVisible();
  await page.getByRole("button", { name: "稍后", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "软件更新" })).toBeHidden();

  await page.route("**/api/data-safety/backups", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "BACKUP_FAILED", message: "模拟备份失败" } }) });
    } else await route.continue();
  });
  await updateButton.click();
  await page.getByRole("button", { name: "备份更新" }).click();
  await expect(page.getByRole("alert")).toContainText("完整备份创建失败");
  expect(await page.evaluate(() => (window as typeof window & { __UPDATER_TEST__: { calls: string[] } }).__UPDATER_TEST__.calls.filter((value) => value === "plugin:updater|download_and_install").length)).toBe(0);
  await page.getByRole("button", { name: "稍后", exact: true }).click();
  await page.unroute("**/api/data-safety/backups");

  await updateButton.click();
  await page.getByRole("button", { name: "备份更新" }).click();
  await expect(page.getByRole("alert")).toContainText("更新未完成");
  await page.getByRole("button", { name: "稍后", exact: true }).click();

  await page.evaluate(() => {
    (window as typeof window & { __UPDATER_TEST__: { download: string } }).__UPDATER_TEST__.download = "waiting";
  });
  await updateButton.click();
  await page.getByRole("button", { name: "备份更新" }).click();
  await expect(page.getByText("正在下载并检查更新… 25%")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "软件更新", exact: true })).toBeVisible();
  await expect(page.locator(".help-card")).toHaveCount(1);
  await page.evaluate(() => {
    (window as typeof window & { __UPDATER_TEST__: { releaseDownload?: () => void } }).__UPDATER_TEST__.releaseDownload?.();
  });
  await expect(page.getByText("更新已安装，正在安全保存并重新启动…")).toBeVisible();
  expect(await page.evaluate(() => (window as typeof window & { __UPDATER_TEST__: { calls: string[] } }).__UPDATER_TEST__.calls)).toContain("restart_after_update");
});

test("debounces automatic document saves until 20 seconds idle", async ({ page }) => {
  await page.goto("/");
  const deferOnboarding = page.getByRole("button", { name: "稍后设置" });
  if (await deferOnboarding.isVisible()) await deferOnboarding.click();
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("dialog", { name: "新建" }).getByRole("button", { name: "新建文章" }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("未命名文章");

  await page.clock.install();
  const patches: Array<{ title?: string; markdown?: string; tags?: string[] }> = [];
  page.on("request", (request) => {
    if (request.method() !== "PATCH" || !/^\/api\/documents\/[^/]+$/u.test(new URL(request.url()).pathname)) return;
    patches.push(request.postDataJSON() as { title?: string; markdown?: string; tags?: string[] });
  });
  const editor = page.getByLabel("Markdown 编辑器");
  await editor.fill("# 第一版");
  await expect(page.getByText("未保存", { exact: true })).toBeVisible();
  await page.clock.runFor(0);
  await page.clock.fastForward(10_000);
  expect(patches).toEqual([]);

  await editor.fill("# 第二版");
  await page.clock.runFor(0);
  await page.clock.fastForward(9_000);
  expect(patches).toEqual([]);

  // Crossing the first edit's deadline must not save the second edit early.
  await page.clock.fastForward(9_000);
  await expect(page.getByText("未保存", { exact: true })).toBeVisible();
  expect(patches).toEqual([]);

  const automaticSave = page.waitForResponse((response) =>
    response.ok() && response.request().method() === "PATCH" && /^\/api\/documents\/[^/]+$/u.test(new URL(response.url()).pathname) &&
    (response.request().postDataJSON() as { markdown?: string }).markdown === "# 第二版",
  );
  await page.clock.fastForward(2_100);
  await automaticSave;
  expect(patches).toHaveLength(1);
  expect(patches[0]).toMatchObject({ markdown: "# 第二版", tags: [] });
  await expect(page.getByText("已保存", { exact: true })).toBeVisible();

  const title = page.getByLabel("文档标题");
  const tags = page.getByPlaceholder("用逗号分隔");
  const metadataSave = page.waitForResponse((response) => {
    const body = response.request().postDataJSON() as { title?: string; tags?: string[] };
    return response.ok() && response.request().method() === "PATCH" && /^\/api\/documents\/[^/]+$/u.test(new URL(response.url()).pathname) &&
      body.title === "自动标题" && Boolean(body.tags?.includes("自动标签"));
  });
  await title.fill("自动标题");
  await tags.fill("自动标签");
  await page.clock.runFor(0);
  await page.clock.fastForward(19_000);
  expect(patches).toHaveLength(1);
  await page.clock.fastForward(1_000);
  await metadataSave;
  expect(patches).toHaveLength(2);

  const manualSave = page.waitForResponse((response) =>
    response.ok() && response.request().method() === "PATCH" && /^\/api\/documents\/[^/]+$/u.test(new URL(response.url()).pathname) &&
    (response.request().postDataJSON() as { markdown?: string }).markdown === "# 手动保存",
  );
  await editor.fill("# 手动保存");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await manualSave;
  expect(patches).toHaveLength(3);
});

test("renders inline and display LaTeX in article previews", async ({ page }) => {
  await page.goto("/");
  const deferOnboarding = page.getByRole("button", { name: "稍后设置" });
  if (await deferOnboarding.isVisible()) await deferOnboarding.click();
  await page.getByLabel("网页链接").fill("https://example.com/latex-preview");
  await page.getByRole("button", { name: "保存网页" }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("远端测试文章", { timeout: 8_000 });

  await page.setViewportSize({ width: 520, height: 800 });
  const terms = Array.from({ length: 24 }, (_, index) => `x_{${index}}`).join(" + ");
  await page.getByLabel("Markdown 编辑器").fill(`行内公式 $x$。\n\n$$\n${terms}\n$$`);
  const preview = page.getByLabel("Markdown 预览");
  await expect(preview.locator(".katex")).toHaveCount(2);
  const display = preview.locator(".katex-display");
  await expect(display).toHaveCount(1);
  await expect.poll(() => display.evaluate((element) => getComputedStyle(element).overflowX)).toBe("auto");
  await expect.poll(() => display.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  await display.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
  await expect.poll(() => display.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
});

test("keeps selected rows aligned and the article header fixed while reading", async ({ page }) => {
  await page.goto("/");
  const deferOnboarding = page.getByRole("button", { name: "稍后设置" });
  await deferOnboarding.or(page.getByLabel("网页链接")).first().waitFor();
  if (await deferOnboarding.isVisible()) await deferOnboarding.click();
  await page.getByLabel("网页链接").fill("https://example.com/back-to-title");
  await page.getByRole("button", { name: "保存网页" }).click();
  await expect(page.getByLabel("文档标题")).toHaveValue("远端测试文章", { timeout: 8_000 });

  const selectedTitle = page.locator(".directory-document-row.is-selected .directory-title");
  await expect(selectedTitle).toBeVisible();
  await expect.poll(() => selectedTitle.evaluate((element) => getComputedStyle(element).paddingLeft)).toBe("4px");
  await selectedTitle.hover();
  await expect.poll(() => selectedTitle.evaluate((element) => getComputedStyle(element).paddingLeft)).toBe("4px");

  await page.getByLabel("文档标题").fill("返回标题滚动测试");
  await page.getByLabel("Markdown 编辑器").fill(Array.from({ length: 120 }, (_, index) => `第 ${index + 1} 段长文，用于验证真实滚轮滚动。`).join("\n\n"));
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("已保存", { exact: true })).toBeVisible();
  await page.route("**/health", (route) => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.reload();
  const deferAfterReload = page.getByRole("button", { name: "稍后设置" });
  if (await deferAfterReload.isVisible()) await deferAfterReload.click();
  await page.getByRole("button", { name: "返回标题滚动测试", exact: true }).click();

  const backToTitle = page.getByRole("button", { name: "回到顶部" });
  await expect(backToTitle).toBeHidden();
  await page.mouse.move(1000, 520);
  await page.mouse.wheel(0, 1_200);
  const reader = page.locator(".preview-pane.cloud-reader");
  await expect.poll(() => reader.evaluate((element) => element.scrollTop)).toBeGreaterThan(240);
  await expect.poll(() => page.locator(".document-head").evaluate((element) => Math.abs(element.getBoundingClientRect().top - document.querySelector(".reader-layout")!.getBoundingClientRect().top))).toBeLessThan(2);
  await expect(backToTitle).toBeHidden();
});

test("favorites from the cloud title area and labels the article as favorited", async ({ page }) => {
  await page.goto("/");
  const deferOnboarding = page.getByRole("button", { name: "稍后设置" });
  if (await deferOnboarding.isVisible()) await deferOnboarding.click();
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("dialog", { name: "新建" }).getByRole("button", { name: "新建文章" }).click();
  await page.getByLabel("文档标题").fill("云端收藏入口测试");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("已保存", { exact: true })).toBeVisible();

  await page.route("**/health", (route) => route.fulfill({ json: { ok: true, mode: "cloud-core" } }));
  await page.reload();
  const deferAfterReload = page.getByRole("button", { name: "稍后设置" });
  if (await deferAfterReload.isVisible()) await deferAfterReload.click();
  await page.getByRole("button", { name: "云端收藏入口测试", exact: true }).click();
  const favorite = page.locator(".document-actions").getByRole("button", { name: "收藏" });
  await expect(favorite).toBeVisible();
  await favorite.click();
  await expect(page.getByRole("button", { name: "取消收藏" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".document-kicker .status")).toHaveText("已收藏");
});

test("permanently deletes a trashed article from its directory row", async ({ page }) => {
  await page.goto("/");
  const deferOnboarding = page.getByRole("button", { name: "稍后设置" });
  await deferOnboarding.or(page.getByRole("button", { name: "新建", exact: true })).first().waitFor();
  if (await deferOnboarding.isVisible()) await deferOnboarding.click();
  const firstCreated = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/documents");
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("dialog", { name: "新建" }).getByRole("button", { name: "新建文章" }).click();
  const { document: { id: firstId } } = await (await firstCreated).json() as { document: { id: string } };
  await page.getByLabel("文档标题").fill("含草稿待删除文章");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("已保存", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "删除资料" }).click();
  await page.getByRole("alertdialog", { name: "删除资料" }).getByRole("button", { name: "删除资料" }).click();

  await page.getByRole("navigation", { name: "目录分类" }).getByRole("button", { name: "全部资料", exact: true }).click();
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("dialog", { name: "新建" }).getByRole("button", { name: "新建文章" }).click();
  await page.getByLabel("文档标题").fill("待永久删除文章");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("已保存", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "删除资料" }).click();
  await page.getByRole("alertdialog", { name: "删除资料" }).getByRole("button", { name: "删除资料" }).click();
  await expect(page.getByRole("navigation", { name: "目录分类" }).getByRole("button", { name: "回收站", exact: true })).toHaveAttribute("aria-pressed", "true");

  await page.route(`**/api/documents/${firstId}/draft`, (route) => route.fulfill({ json: {
    documentId: firstId, draftRevision: 1, baseRevision: 2, title: "未保存草稿", markdown: "草稿", tags: [], updatedAt: new Date().toISOString(),
  } }));
  await page.getByRole("button", { name: "永久删除：含草稿待删除文章" }).click();
  const draftWarning = page.getByRole("alertdialog", { name: "永久删除" });
  await expect(draftWarning).toContainText("检测到未保存草稿");
  await draftWarning.getByRole("button", { name: "取消" }).click();

  const permanentlyDelete = page.getByRole("button", { name: "永久删除：待永久删除文章" });
  await expect(permanentlyDelete).toBeVisible();
  await permanentlyDelete.click();
  await page.getByRole("alertdialog", { name: "永久删除" }).getByRole("button", { name: "永久删除" }).click();
  await expect(page.getByRole("button", { name: "待永久删除文章", exact: true })).toHaveCount(0);
});
