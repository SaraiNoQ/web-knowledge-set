import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

const statusId = "2101709924828934222";
const articleId = "2101601158846447616";
const title = "Jev Engineering: How to Stop Paying a Frontier Model to Make Yes-or-No Decisions (full course)";

// The logged-in reader uses the selectors supported by Defuddle's existing
// XArticleExtractor, rather than the public .x-article-body layout.
function reader(id: string, empty = false, readView = true) {
  return `<article data-testid="tweet"><a href="/hanakoxbt/status/${id}"><time datetime="2026-09-21T00:27:00Z">Sep 21</time></a>
    <div ${readView ? 'data-testid="twitterArticleReadView"' : ""}>
      <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/cover.jpg?format=jpg&amp;name=medium" alt="Article cover image"></div>
      <div data-testid="twitter-article-title">${id === statusId ? title : "RECOMMENDED_ARTICLE"}</div>
      <div data-testid="twitterArticleRichTextView"><div class="public-DraftEditor-content" contenteditable="false">
        ${empty ? "" : `<div data-block="true" class="longform-unstyled"><div class="public-DraftStyleDefault-block"><span data-text="true">${id === statusId ? "Open the trace of any agent you have shipped and count the calls." : "RECOMMENDED_TEXT"}</span></div></div>
        <h2 data-testid="longform-header"><span>01. Split - find the decisions, not the text</span></h2>
        <h1>ARTICLE_SECTION_HEADING</h1>
        <div class="longform-unstyled"><span>The answer space is known before you ask. Read the <a href="https://example.com/source">original source</a>.</span></div>
        <div data-testid="markdown-code-block" contenteditable="false"><span>python</span><button>Copy code</button><pre><code class="language-python">if confidence &gt;= 0.88:\n    decision = "ship"</code></pre></div>
        <ul><li>collect real examples</li><li>pin the model version</li></ul>
        <div data-block="true"><div data-testid="tweetPhoto"><a href="/hanakoxbt/article/${id === statusId ? articleId : id}/media/1"><img src="https://pbs.twimg.com/media/inside.jpg?format=jpg&amp;name=medium" alt="Diagram"></a></div></div>
        <div contenteditable="true">EDITABLE_SECRET</div><form><p>FORM_SECRET</p></form>
        <div class="longform-unstyled"><span>Start with one decision. Give it the minimum state.</span></div>`}
      </div></div>
      <button>Summarize with Grok</button>
    </div>
  </article>`;
}

test("extension clips the X native read view without losing read-only rich text", async ({ page, browserName }) => {
  const script = await readFile(`dist/extensions/zhiye-clipper-${browserName === "firefox" ? "firefox" : "chrome"}/content.js`, "utf8");
  await page.route("https://x.com/**", (route) => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html><head><title>Hanako on X</title></head><body><main data-testid="primaryColumn">
      <aside>${reader("999")}</aside>
      ${reader(statusId, false, !route.request().url().includes("body-only"))
        .replace('<article data-testid="tweet">', route.request().url().includes("schema")
          ? `<article data-testid="tweet" itemtype="https://schema.org/Article" itemid="https://x.com/hanakoxbt/article/${statusId}">` : '<article data-testid="tweet">')
        .replace('alt="Article cover image"', route.request().url().includes("schema") ? 'itemprop="image" alt="Article cover image"' : 'alt="Article cover image"')}
      <article data-testid="tweet"><p>REPLY_OUTSIDE_ARTICLE</p></article>
    </main></body></html>`,
  }));
  await page.route("https://pbs.twimg.com/**", (route) => route.abort());
  for (const path of [`/hanakoxbt/status/${statusId}`, `/hanakoxbt/article/${articleId}`, `/hanakoxbt/status/${statusId}?body-only`, `/hanakoxbt/article/${articleId}?body-only`, `/hanakoxbt/status/${statusId}?schema`]) {
    await page.goto(`https://x.com${path}`);
    await page.addScriptTag({ content: script });
    const result = await page.evaluate(async () => await (window as typeof window & {
      __ZHIYE_CLIP_RESULT__: Promise<{ title: string; markdown: string }>;
    }).__ZHIYE_CLIP_RESULT__);
    expect(result.title).toBe(title);
    expect(result.markdown).toContain("Open the trace");
    expect(result.markdown).toMatch(/## 01\\?\. Split/u);
    expect(result.markdown).toContain("[original source](https://example.com/source)");
    expect(result.markdown).toMatch(/```python\nif confidence >= 0\.88:\n {4}decision = "ship"/u);
    expect(result.markdown).toContain("pin the model version");
    expect(result.markdown).toContain("Start with one decision");
    expect(result.markdown).toContain("https://pbs.twimg.com/media/cover.jpg");
    expect(result.markdown.split("https://pbs.twimg.com/media/cover.jpg")).toHaveLength(2);
    expect(result.markdown).toContain("https://pbs.twimg.com/media/inside.jpg");
    expect(result.markdown.split("Open the trace")).toHaveLength(2);
    expect(result.markdown).not.toMatch(/RECOMMENDED_TEXT|REPLY_OUTSIDE_ARTICLE|EDITABLE_SECRET|FORM_SECRET|Copy code|Summarize with Grok/u);
  }
});

test("extension clips a standalone X native reader and rejects an unrelated post reader", async ({ page, browserName }) => {
  await page.route("https://x.com/**", (route) => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html><body><main data-testid="primaryColumn">${route.request().url().includes("unrelated")
      ? reader("999")
      : reader(statusId, false, !route.request().url().includes("body-only")).replace(/<article data-testid="tweet"><a[^>]+><time[^>]+>[^<]+<\/time><\/a>/u, "").replace(/<\/article>$/u, "")}</main></body></html>`,
  }));
  await page.route("https://pbs.twimg.com/**", (route) => route.abort());
  const script = await readFile(`dist/extensions/zhiye-clipper-${browserName === "firefox" ? "firefox" : "chrome"}/content.js`, "utf8");
  for (const suffix of ["", "?body-only"]) {
    await page.goto(`https://x.com/hanakoxbt/status/${statusId}${suffix}`);
    await page.addScriptTag({ content: script });
    const result = await page.evaluate(async () => await (window as typeof window & {
      __ZHIYE_CLIP_RESULT__: Promise<{ title: string; markdown: string }>;
    }).__ZHIYE_CLIP_RESULT__);
    expect(result.title).toBe(title);
    expect(result.markdown).toContain("Open the trace");
    expect(result.markdown).toContain("Start with one decision");
    expect(result.markdown).toContain("https://pbs.twimg.com/media/cover.jpg");
  }
  await page.goto(`https://x.com/hanakoxbt/status/${statusId}?unrelated`);
  await page.addScriptTag({ content: script });
  const error = await page.evaluate(async () => (window as typeof window & {
    __ZHIYE_CLIP_RESULT__: Promise<unknown>;
  }).__ZHIYE_CLIP_RESULT__.catch((reason: Error) => reason.message));
  expect(error).toContain("正文尚未加载");
});

test("extension rejects a native X cover with no rendered article body", async ({ page, browserName }) => {
  await page.route("https://x.com/**", (route) => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html><body><main data-testid="primaryColumn">${reader(statusId, true)
      .replace('<div class="public-DraftEditor-content" contenteditable="false">', '<div class="public-DraftEditor-content" contenteditable="false"><form><p>FORM_ONLY</p></form><button><p>CONTROL_ONLY</p></button>')}</main></body></html>`,
  }));
  await page.route("https://pbs.twimg.com/**", (route) => route.abort());
  await page.goto(`https://x.com/hanakoxbt/status/${statusId}`);
  await page.addScriptTag({ content: await readFile(`dist/extensions/zhiye-clipper-${browserName === "firefox" ? "firefox" : "chrome"}/content.js`, "utf8") });
  const error = await page.evaluate(async () => (window as typeof window & {
    __ZHIYE_CLIP_RESULT__: Promise<unknown>;
  }).__ZHIYE_CLIP_RESULT__.catch((reason: Error) => reason.message));
  expect(error).toContain("正文尚未加载");
});

test("extension clips the requested X post and its photos without the conversation", async ({ page, browserName }) => {
  const script = await readFile(`dist/extensions/zhiye-clipper-${browserName === "firefox" ? "firefox" : "chrome"}/content.js`, "utf8");
  const path = "/mentalium_/status/2133984213963526447";
  const caption = "How to Use AI to Win at Learning Anything:";
  const post = `<article data-testid="tweet">
    <div data-testid="User-Name"><a href="/mentalium_">mentalium</a><a href="/mentalium_">@mentalium_</a></div>
    <img src="https://pbs.twimg.com/profile_images/avatar.jpg" alt="Avatar">
    <div data-testid="tweetText" dir="auto" lang="en"><span>${caption}</span></div>
    <a role="link" href="${path}/photo/1"><div data-testid="tweetPhoto">
      <div style="background-image:url(https://pbs.twimg.com/media/first?format=jpg&amp;name=small)"></div>
      <img alt="" src="https://pbs.twimg.com/media/first?format=jpg&amp;name=medium">
    </div></a>
    <a role="link" href="${path}/photo/2"><div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/second?format=png&amp;name=small"></div></a>
    <div role="link" data-testid="quoteTweet"><div data-testid="tweetText">QUOTED</div><img src="https://pbs.twimg.com/media/quoted" alt="Quoted photo"></div>
    <a href="${path}?s=20"><time datetime="2026-12-18T17:54:00Z">12月19日</time></a>
    <a href="${path}/quotes">查看引用</a>
  </article>`;
  const reply = `<article data-testid="tweet"><a href="/other/status/999"><time>昨天</time></a>
    <div data-testid="tweetText" dir="auto" lang="en">REPLY TEXT <a href="${path}">Original</a></div>
    <img src="https://pbs.twimg.com/media/reply" alt="Reply photo"></article>`;
  const layouts: Record<string, string> = {
    standard: post,
    semantic: post.replaceAll(/ data-testid="[^"]+"/gu, ""),
    list: `<p>${caption}</p><a href="${path}/quotes">查看引用</a>
      <button><img alt="First" srcset="https://pbs.twimg.com/media/first?format=jpg&amp;name=small 1x"></button>
      <button><img src="data:," data-src="https://pbs.twimg.com/media/second?format=png&amp;name=small"></button>`,
    photo: `<a href="${path}/photo/1"><div style="background-image:url(https://pbs.twimg.com/media/only?format=jpg&amp;name=small)"></div></a>`,
    loading: post.replace("https://pbs.twimg.com/media/second", "data:,"),
    missing: "",
  };
  await page.route("https://pbs.twimg.com/**", route => route.abort());
  await page.route("https://x.com/**", route => {
    const layout = new URL(route.request().url()).searchParams.get("layout")!;
    const body = `<main><h2>对话</h2><ul><li data-testid="cellInnerDiv">${reply}</li>
      <li>${layouts[layout]}</li><li data-testid="cellInnerDiv">${reply}</li></ul></main>`;
    return route.fulfill({ contentType: "text/html; charset=utf-8", body });
  });
  for (const layout of Object.keys(layouts)) {
    const url = `https://x.com${path}?layout=${layout}`;
    await page.goto(url);
    await page.addScriptTag({ content: script });
    const result = await page.evaluate(async () => (window as typeof window & {
      __ZHIYE_CLIP_RESULT__: Promise<{ markdown: string; author: string; sourceUrl: string }>;
    }).__ZHIYE_CLIP_RESULT__.catch((error: Error) => error.message));
    if (layout === "missing" || layout === "loading") {
      expect(result).toContain(layout === "missing" ? "未找到当前 X 推文" : "图片尚未加载完整");
      continue;
    }
    if (typeof result === "string") throw new Error(result);
    expect(result.sourceUrl).toBe(url);
    const { markdown } = result;
    expect(markdown).not.toMatch(/REPLY TEXT|QUOTED|Comments|对话|查看引用|avatar|media\/(?:quoted|reply)/u);
    if (layout === "photo") {
      expect(markdown).toMatch(/^!\[[^\]]*\]\(https:\/\/pbs\.twimg\.com\/media\/only\?format=jpg&name=large\)$/u);
    } else {
      expect(result.author).toBe("@mentalium_");
      expect(markdown).toContain(caption);
      if (layout === "list") expect(markdown).toContain("![First]");
      expect([...markdown.matchAll(/!\[[^\]]*\]\(([^)]+)\)/gu)].map(match => match[1])).toEqual([
        "https://pbs.twimg.com/media/first?format=jpg&name=large",
        "https://pbs.twimg.com/media/second?format=png&name=large",
      ]);
    }
  }
});

test("extension clips only the current post's own loaded video when its text is empty", async ({ page, browserName }) => {
  const script = await readFile(`dist/extensions/zhiye-clipper-${browserName === "firefox" ? "firefox" : "chrome"}/content.js`, "utf8");
  const video = '<div data-testid="videoPlayer"><video src="blob:https://x.com/video-fixture" poster="https://pbs.twimg.com/ext_tw_video_thumb/123/pu/img/poster.jpg" controls></video></div>';
  const timestamp = (id: string) => `<a href="/videoauthor/status/${id}"><time datetime="2026-10-29T00:00:00Z">Oct 29</time></a>`;
  const author = '<div data-testid="User-Name"><a href="/videoauthor">Video Author</a><a href="/videoauthor">@videoauthor</a></div>';
  const tweet = (body: string, id = statusId) => `<article data-testid="tweet">${author}${timestamp(id)}${body}</article>`;
  const marker = `[视频推文](https://x.com/i/status/${statusId})`;
  const cases = [
    { name: "video-only", body: tweet(video), fallback: true },
    { name: "source-only", body: tweet('<div data-testid="videoPlayer"><video><source src="blob:https://x.com/video-fixture" type="video/mp4"></video></div>'), fallback: true },
    { name: "existing-text", body: tweet(`<div data-testid="tweetText">The original text stays intact.</div>${video}`), fallback: false },
    { name: "empty-post", body: tweet(""), fallback: false },
    { name: "loading-player", body: tweet('<div data-testid="videoPlayer"><video></video></div>'), fallback: false },
    { name: "reply-only", body: tweet("") + tweet(video, "999"), fallback: false },
    { name: "wrong-post", body: tweet(video, "999"), fallback: false },
    { name: "quoted-only", body: tweet(`<div role="link" data-testid="quoteTweet">${author}${timestamp("999")}${video}</div>`), fallback: false },
    { name: "aria-quoted-only", body: tweet(`<div aria-labelledby="id__quoted">${author}${timestamp("999")}${video}</div>`), fallback: false },
    { name: "quoted-current-post", body: tweet(`<div role="link">${tweet(video)}</div>`, "999"), fallback: false },
    { name: "no-permalink", body: `<article data-testid="tweet">${author}${video}</article>`, fallback: false },
    { name: "hidden-post", body: `<aside>${tweet(video)}</aside>`, fallback: false },
  ];
  await page.route("https://pbs.twimg.com/**", route => route.abort());
  await page.route("https://x.com/**", route => {
    if (route.request().resourceType() !== "document") return route.abort();
    const item = cases.find(value => new URL(route.request().url()).searchParams.get("fixture") === value.name)!;
    return route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><html><head><title>Video author on X</title></head><body><main data-testid="primaryColumn">${item.body}</main></body></html>` });
  });
  for (const item of cases) {
    await page.goto(`https://x.com/videoauthor/status/${statusId}?fixture=${item.name}`);
    await page.addScriptTag({ content: script });
    const result = await page.evaluate(async () => {
      try {
        return { markdown: (await (window as typeof window & { __ZHIYE_CLIP_RESULT__: Promise<{ markdown: string }> }).__ZHIYE_CLIP_RESULT__).markdown, error: null };
      } catch (error) { return { markdown: null, error: (error as Error).message }; }
    });
    if (item.fallback) expect(result.markdown, item.name).toBe(marker);
    else expect(result.markdown ?? "", item.name).not.toContain("[视频推文]");
    if (item.name === "existing-text") expect(result.markdown).toContain("The original text stays intact.");
  }
});


test("X clipper extracts fifty photos in source order without replies or duplicate thumbnails", async ({ page, browserName }) => {
  const path = `/mediaauthor/status/${statusId}`;
  const photos = Array.from({ length: 50 }, (_, i) => `<a href="${path}/photo/${i + 1}"><div data-testid="tweetPhoto"><div style="background-image:url(https://pbs.twimg.com/media/fixture-${i}?format=jpg&amp;name=small)"></div><img src="https://pbs.twimg.com/media/fixture-${i}?format=jpg&amp;name=medium" alt="Photo ${i}"></div></a>`).join("");
  await page.route("https://pbs.twimg.com/**", route => route.abort());
  await page.route("https://x.com/**", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><html><body><main><article data-testid="tweet"><div data-testid="tweetText" lang="en">A media-heavy post</div>${photos}<a href="${path}"><time datetime="2026-12-29T00:00:00Z">Dec 29</time></a></article><article data-testid="tweet"><a href="/reply/status/999"><time>Yesterday</time></a><img src="https://pbs.twimg.com/media/reply" alt="Reply photo"></article></main></body></html>` }));
  await page.goto(`https://x.com${path}`);
  await page.addScriptTag({ content: await readFile(`dist/extensions/zhiye-clipper-${browserName === "firefox" ? "firefox" : "chrome"}/content.js`, "utf8") });
  const result = await page.evaluate(async () => await (window as typeof window & { __ZHIYE_CLIP_RESULT__: Promise<{ markdown: string }> }).__ZHIYE_CLIP_RESULT__);
  expect(result.markdown).toContain("A media-heavy post");
  expect([...result.markdown.matchAll(/https:\/\/pbs\.twimg\.com\/media\/fixture-(\d+)\?format=jpg&name=large/gu)].map(match => Number(match[1]))).toEqual(Array.from({ length: 50 }, (_, i) => i));
  expect(result.markdown).not.toContain("media/reply");
});
