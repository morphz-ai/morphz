import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import test from "node:test";

async function render(path = "/") {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}-${path}`);
  const { default: worker } = await import(workerUrl.href);
  return worker.fetch(
    new Request(`http://localhost${path}`, { headers: { accept: "text/html" } }),
    { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } },
    { waitUntil() {}, passThroughOnException() {} },
  );
}

test("uses Vinext's supported hostname option for LAN previews", async () => {
  const { scripts } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(scripts.dev, /\bvinext\s+dev\b/);
  assert.match(scripts.dev, /--hostname\s+0\.0\.0\.0(?:\s|$)/);
  assert.doesNotMatch(scripts.dev, /(?:^|\s)--host(?:\s|=|$)/);
});

test("renders the finished Chinese and English home pages", async () => {
  const [zhResponse, enResponse] = await Promise.all([render("/"), render("/en")]);
  assert.equal(zhResponse.status, 200);
  assert.equal(enResponse.status, 200);
  const [zh, en] = await Promise.all([zhResponse.text(), enResponse.text()]);
  assert.match(zh, /让智能体的上下文<br\s*\/>可以逐次修订。/);
  assert.match(zh, /将原始对话记录与活跃认知状态分离/);
  assert.match(zh, /接入现有系统/);
  assert.match(zh, /本地试跑指南/);
  assert.match(zh, /href="\/docs\/getting-started"/);
  assert.match(zh, /四层确定性架构/);
  assert.match(zh, /多路会话接入层/);
  assert.match(zh, /结构化上下文与认知层/);
  assert.match(zh, /确定性并发调度内核/);
  assert.match(zh, /沙箱、Edge 与模型路由层/);
  assert.match(zh, /从对话补全，到结构化上下文求值/);
  assert.match(zh, /原理解析 · 3:04/);
  assert.match(zh, /运行实录 · 1:17/);
  assert.match(zh, /日志留在历史里，(?:<br\s*\/>)?结论留在上下文里/);
  assert.match(zh, /同一个智能体，(?:<br\s*\/>)?多线程并行，对话不中断/);
  assert.match(zh, /多台设备共用同一个大脑，(?:<br\s*\/>)?工具留在各自环境安全执行/);
  assert.match(zh, /给智能体安装专业工作方法，(?:<br\s*\/>)?同时保留它对项目的记忆/);
  assert.match(zh, /从本地运行到系统接入/);
  assert.match(zh, /\/api\/contexts/);
  assert.match(zh, /\/api\/sessions/);
  assert.match(zh, /\/api\/auth\/ticket/);
  assert.match(zh, /直接运行（CLI \+ 内置控制台）/);
  assert.match(zh, /最小 HTTP \/ WS 契约（接入任意语言）/);
  assert.doesNotMatch(zh, /\/api\/sessions\/sess_1/);
  assert.match(zh, /STATE-Bench 跨任务经验复用实测对比/);
  assert.match(zh, /122 \/ 150/);
  assert.match(zh, /116 \/ 150/);
  assert.match(zh, /114 \/ 150/);
  assert.match(zh, /id="demo"/);
  assert.match(zh, /morphz-structured-context-zh-20261026-v6\.mp4/);
  assert.match(zh, /morphz-structured-context-zh-20261026-v6\.jpg/);
  assert.match(zh, /morphz-structured-context-zh-20261026-v6\.vtt/);
  assert.match(zh, /href="\/docs\/execution-lifecycle"[^>]*><h3>并发与目标/);
  assert.match(zh, /href="\/docs\/execution-targets"[^>]*><h3>执行与安全/);
  assert.match(zh.replace(/<[^>]+>/g, ""), /curl -fsSL https:\/\/morphz\.dev\/install\.sh \| sh/);
  assert.match(zh, /aria-label="选择安装系统"/);
  assert.match(zh, /macOS · Linux/);
  assert.match(zh, /Windows/);
  assert.match(zh.replace(/<[^>]+>/g, ""), /morphz serve/);
  assert.match(zh, /href="https:\/\/newvar\.ai"/);
  assert.doesNotMatch(zh, /cargo build --release/);
  assert.match(zh, /aria-label="切换到英文"[^>]*>EN<\/a>/);
  assert.match(en, /aria-label="Switch to Chinese"[^>]*>CN<\/a>/);
  assert.doesNotMatch(zh, /开发者预览|MORPHZ \/ DEVELOPER PREVIEW|CONTEXT SELF-MAINTENANCE|SESSION WORKING SET|检视源码|一个 Agent/);
  assert.doesNotMatch(zh, /兼容 MCP|四级时限授权|\[host_tools\]|5 大领域|分层 MVCC|分层 Frame MVCC|Frame MVCC|原生三端沙箱/);
  assert.doesNotMatch(zh, /会话结束，/);
  assert.doesNotMatch(zh, /Mind 不被压缩|NO MIND COMPACTION|挂载同一 Context|已同步|证据路径|先看结果|再追问|为什么能做到|不会被包装|论文实验继续运行|准备开源发布/);
  assert.match(en, /Context your<br\s*\/>agent can revise\./);
  assert.match(en, /Separate raw conversation history from active cognitive state/);
  assert.match(en, /Integrate into your stack/);
  assert.match(en, /Local trial guide/);
  assert.match(en, /href="\/en\/docs\/getting-started"/);
  assert.match(en, /Four-layer deterministic architecture/);
  assert.match(en, /From Chat Completion to Structured Context Evaluation/);
  assert.match(en, /Explainer · 3:04/);
  assert.match(en, /Runtime film · 1:17/);
  assert.match(en, /Keep the conclusion,(?:\s|<br\s*\/>)+not the entire log/);
  assert.match(en, /One shared agent,(?:\s|<br\s*\/>)+many causal threads advancing in parallel/);
  assert.match(en, /One agent brain across devices,(?:\s|<br\s*\/>)+tools stay in their native environments/);
  assert.match(en, /Install reusable domain methods(?:\s|<br\s*\/>)+while keeping the agent’s own memory/);
  assert.match(en, /From local runs to integration/);
  assert.match(en, /Standalone Runtime \(CLI \+ Embedded Dashboard\)/);
  assert.match(en, /Minimal HTTP \/ WS Contract \(Any Language\)/);
  assert.match(en, /\/api\/auth\/ticket/);
  assert.doesNotMatch(en, /\/api\/sessions\/sess_1/);
  assert.match(en, /STATE-Bench cross-task experience reuse/);
  assert.match(en, /122 \/ 150/);
  assert.match(en, /morphz-structured-context-en-20261026-v6\.mp4/);
  assert.match(en, /morphz-structured-context-en-20261026-v6\.vtt/);
  assert.match(en, /poster="\/video\/morphz-structured-context-en-20261026-v6\.jpg"/);
  assert.match(en.replace(/<[^>]+>/g, ""), /curl -fsSL https:\/\/morphz\.dev\/install\.sh \| sh/);
  assert.match(en, /aria-label="Choose your platform"/);
  assert.match(en, /href="\/en\/docs\/execution-lifecycle"[^>]*><h3>Concurrency and goals/);
  assert.match(en, /href="\/en\/docs\/execution-targets"[^>]*><h3>Execution and safety/);
  assert.match(en, /href="https:\/\/newvar\.ai"/);
  assert.doesNotMatch(en, /DEVELOPER PREVIEW/i);
  assert.doesNotMatch(en, /MCP support|4-scope time-bounded|\[host_tools\]|5 areas|Layered MVCC|Layered Frame MVCC|Frame MVCC/i);
  assert.doesNotMatch(en, /NO MIND COMPACTION|compacting the Mind|Sessions mounted in one Context|synced|EVIDENCE PATH|See the behavior|ask how it holds|WHY IT WORKS|not presented as a production promise|Keep the paper experiment|Prepare the open-source release/i);
  for (const html of [zh, en]) {
    assert.equal((html.match(/<video\b/g) ?? []).length, 1);
    assert.match(html, /<video[^>]*controls=""[^>]*playsInline=""[^>]*preload="none"/i);
    assert.match(html, /<video[^>]*aria-label="[^"]+"/);
    assert.doesNotMatch(html, /<video[^>]*autoplay/i);
    assert.match(html, /morphz-(?:promo-(?:zh|en)-20261004-v1|structured-context-(?:zh|en)-20261026-v6)\.vtt/);
    assert.match(html, /poster="\/video\/(?:morphz-live-demo-poster-v1|morphz-structured-context-(?:zh|en)-20261026-v6)\.jpg"/);
    assert.doesNotMatch(html, /morphz-concept-demo|morphz-live-demo-en-v1\.(?:mp4|vtt)/);
    assert.match(html, /Morphz/);
    assert.match(html, /github\.com\/morphz-ai\/morphz/);
    assert.doesNotMatch(html, /github\.com\/yaowenai\/morphz/);
    assert.doesNotMatch(html, /共享认知 Agent|Shared-Mind Agent/);
    assert.doesNotMatch(html, /实时人格|Live agent/);
    assert.doesNotMatch(html, /S 表达式认知机|S-Expression Cognitive Machine/);
    assert.doesNotMatch(html, /codex-preview|Your site is taking shape|react-loading-skeleton/i);
  }
});

test("both READMEs link to the localized homepage film with its matching poster", async () => {
  for (const [file, href, labels, posterPattern] of [
    [
      "README.md",
      "https://morphz.dev/en/#demo",
      ["Watch the technical explainer · 3:04", "Watch the runtime film · 1:17"],
      /website\/public\/video\/morphz-structured-context-en-20261026-v6\.jpg/,
    ],
    [
      "README.zh-CN.md",
      "https://morphz.dev/#demo",
      ["观看技术原理解析 · 3:04", "观看真实运行实录 · 1:17"],
      /website\/public\/video\/morphz-structured-context-zh-20261026-v6\.jpg/,
    ],
  ]) {
    const text = await readFile(new URL(`../../${file}`, import.meta.url), "utf8");
    assert.ok(text.includes(`href="${href}"`));
    for (const label of labels) {
      assert.ok(text.includes(label));
    }
    assert.match(text, posterPattern);
    assert.doesNotMatch(
      text,
      /Developer Preview|开发者预览|S-Expression Cognitive Machine|S 表达式认知机|74 seconds|74 秒|morphz-concept-demo/i,
    );
  }
  for (const file of [
    "morphz-structured-context-en-20261026-v6.jpg",
    "morphz-structured-context-zh-20261026-v6.jpg",
    "morphz-live-demo-en-v1.mp4",
    "morphz-live-demo-poster-v1.jpg",
    "morphz-live-demo-en-v1.vtt",
  ]) {
    assert.ok((await stat(new URL(`../public/video/${file}`, import.meta.url))).size > 0);
  }
  const captions = await readFile(new URL("../public/video/morphz-live-demo-en-v1.vtt", import.meta.url), "utf8");
  assert.match(captions, /^WEBVTT/);
  assert.match(captions, /02:40\.000/);
});

test("home sharing cards reference the versioned cover at its actual dimensions", async () => {
  const png = await readFile(new URL("../public/brand/og-cyan-v2.png", import.meta.url));
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  for (const path of ["/", "/en"]) {
    const response = await render(path);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /property="og:image" content="https:\/\/morphz\.dev\/brand\/og-cyan-v2\.png"/);
    assert.match(html, /name="twitter:image" content="https:\/\/morphz\.dev\/brand\/og-cyan-v2\.png"/);
    assert.match(html, /name="twitter:card" content="summary_large_image"/);
    assert.match(html, new RegExp(`property="og:image:width" content="${width}"`));
    assert.match(html, new RegExp(`property="og:image:height" content="${height}"`));
    assert.match(html, /property="og:image:alt" content="Morphz — Autonomous context maintenance\. Concurrent scheduling\. Governed execution\."/);
  }
});

test("site pages share the new SVG favicon and a PNG fallback", async () => {
  const routes = ["/", "/en", "/docs/core-concepts", "/en/blog/from-chat-completion-to-structured-context-evaluation"];
  for (const path of routes) {
    const response = await render(path);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /<link[^>]+rel="icon"[^>]+href="\/brand\/morphz-favicon-cyan-32\.png"[^>]+type="image\/png"[^>]+sizes="32x32"/);
    assert.match(html, /<link[^>]+rel="icon"[^>]+href="\/brand\/morphz-favicon-cyan\.svg"[^>]+type="image\/svg\+xml"[^>]+sizes="any"/);
    const header = html.match(/<header class="site-header">[\s\S]*?<\/header>/)?.[0] ?? "";
    const mark = header.match(/<img[^>]*class="brand__mark"[^>]*>/)?.[0] ?? "";
    assert.match(mark, /src="\/brand\/morphz-mark-cyan\.svg"/);
    assert.match(mark, /alt=""/);
    assert.match(mark, /width="28"/);
    assert.match(mark, /height="28"/);
  }
});

test("home and article pages omit the decorative butterfly overlay while keeping the header brand mark", async () => {
  for (const path of ["/", "/en"]) {
    const html = await (await render(path)).text();
    assert.doesNotMatch(html, /class="butterfly-arrival"/);
    assert.match(html, /class="brand__icon" aria-hidden="true"/);
    assert.match(html, /class="brand__wing brand__wing--left"/);
  }
  const article = await (await render("/en/blog/from-chat-completion-to-structured-context-evaluation")).text();
  assert.doesNotMatch(article, /class="butterfly-arrival"/);
});

test("uses one site header across landing and content pages", async () => {
  const zhRoutes = ["/", "/paper", "/download", "/docs", "/blog"];
  const enRoutes = ["/en", "/en/paper", "/en/download", "/en/docs", "/en/blog"];
  const responses = await Promise.all([...zhRoutes, ...enRoutes].map(render));
  for (const response of responses) assert.equal(response.status, 200);
  const pages = await Promise.all(responses.map((response) => response.text()));

  for (const html of pages.slice(0, zhRoutes.length)) {
    const header = html.match(/<header class="site-header">[\s\S]*?<\/header>/)?.[0] ?? "";
    assert.match(header, /文章[\s\S]*?论文[\s\S]*?文档[\s\S]*?下载[\s\S]*?源码[\s\S]*?class="language-switch"[^>]*>EN<\/a>/);
    assert.match(header, /class="theme-toggle"[\s\S]*?aria-label="切换明暗主题"/);
    assert.doesNotMatch(header, /共享认知 Agent|实时人格|>English<|导航[\s\S]*?\+/);
  }

  for (const html of pages.slice(zhRoutes.length)) {
    const header = html.match(/<header class="site-header">[\s\S]*?<\/header>/)?.[0] ?? "";
    assert.match(header, /Articles[\s\S]*?Paper[\s\S]*?Docs[\s\S]*?Download[\s\S]*?Source[\s\S]*?class="language-switch"[^>]*>CN<\/a>/);
    assert.match(header, /class="theme-toggle"[\s\S]*?aria-label="Toggle color theme"/);
    assert.doesNotMatch(header, /Shared-Mind Agent|Live agent|>Chinese<|Menu[\s\S]*?\+/);
  }
});

test("renders documentation indexes and bilingual article routes", async () => {
  const routes = [
    "/docs",
    "/en/docs",
    "/docs/core-concepts",
    "/en/docs/core-concepts",
    "/docs/contexts-and-recall",
    "/docs/principals-and-authority",
    "/en/docs/principals-and-authority",
    "/docs/sessions-and-concurrency",
    "/en/docs/sessions-and-concurrency",
    "/docs/cognitive-applications",
    "/en/docs/cognitive-applications",
    "/docs/agent-trajectories",
    "/en/docs/agent-trajectories",
  ];
  const responses = await Promise.all(routes.map(render));
  for (const response of responses) assert.equal(response.status, 200);
  const pages = new Map(await Promise.all(responses.map(async (response, index) => [routes[index], await response.text()])));
  assert.match(pages.get("/docs"), /从真实任务开始理解 Morphz/);
  assert.match(pages.get("/en/docs"), /Learn Morphz through real tasks/);
  assert.match(pages.get("/docs/core-concepts"), /面向长期、并发工作的开源智能体/);
  assert.match(pages.get("/docs/core-concepts"), /认知自进化/);
  assert.match(pages.get("/docs/core-concepts"), /主体/);
  assert.match(pages.get("/docs/core-concepts"), /长期记忆与认知自进化/);
  assert.match(pages.get("/docs/core-concepts"), /主体与授权/);
  assert.match(pages.get("/en/docs/core-concepts"), /open-source agent for durable, concurrent work/);
  assert.match(pages.get("/en/docs/core-concepts"), /self-evolving cognition/);
  assert.match(pages.get("/en/docs/core-concepts"), /Principal identity/);
  assert.match(pages.get("/docs/principals-and-authority"), /谁正在与智能体交互/);
  assert.match(pages.get("/en/docs/principals-and-authority"), /source of authority/);
  assert.match(pages.get("/docs/contexts-and-recall"), /退役不是失效或删除/);
  assert.match(pages.get("/docs/sessions-and-concurrency"), /会话退役与恢复/);
  assert.match(pages.get("/en/docs/sessions-and-concurrency"), /Retiring and restoring Session attention/);
  assert.match(pages.get("/docs/cognitive-applications"), /安装不等于运行或授权/);
  assert.match(pages.get("/en/docs/cognitive-applications"), /Installation is not activation or authority/);
  assert.match(pages.get("/docs/agent-trajectories"), /执行轨迹只投影其中与指定范围有关的因果状态转换/);
  assert.match(pages.get("/en/docs/agent-trajectories"), /Trajectory projects only the causal state transitions relevant to its selected scope/);
  assert.doesNotMatch(pages.get("/docs/core-concepts"), /status-badge--current/);
  assert.doesNotMatch(pages.get("/en/docs/core-concepts"), /status-badge--current/);
  assert.match(pages.get("/docs/core-concepts"), /href="\/en\/docs\/core-concepts"[^>]*class="language-switch"/);
  assert.match(pages.get("/en/docs/core-concepts"), /href="\/docs\/core-concepts"[^>]*class="language-switch"/);
  assert.doesNotMatch(pages.get("/docs/core-concepts"), /docs-toolbar__language/);
  assert.doesNotMatch(pages.get("/en/docs/core-concepts"), /docs-toolbar__language/);
});

test("uses the Dashboard electric-cyan palette across the public site", async () => {
  const [css, homeCss] = await Promise.all([
    readFile(new URL("../app/clean-theme.css", import.meta.url), "utf8"),
    readFile(new URL("../app/os-home.css", import.meta.url), "utf8"),
  ]);
  assert.match(css, /--theme-accent: light-dark\(#168997, #56d0de\);/);
  assert.match(css, /--theme-accent-strong: light-dark\(#08636e, #8adfe7\);/);
  assert.match(css, /--theme-accent-bright: light-dark\(#56d0de, #63d5df\);/);
  assert.match(css, /--max:\s*1240px;/);
  assert.match(css, /min-height:\s*72px;/);
  assert.match(css, /grid-template-columns:\s*1fr auto auto;/);
  assert.doesNotMatch(css, /#315bea|#2448ca|#edf1ff/i);
  assert.match(homeCss, /--dev-ground:\s*var\(--paper\);/);
  assert.match(homeCss, /--dev-action:\s*light-dark\(var\(--accent-strong\), var\(--accent\)\);/);
  assert.doesNotMatch(homeCss, /\.landing-os\s+\.site-header\b/);
  assert.doesNotMatch(homeCss, /#e8f3ef|#00675c|#75e1cb|#c8f1dd|#075745|#102f35|#8bdac5|#9aefd6/i);
});

test("follows the system color scheme and remembers an explicit theme", async () => {
  const [css, layout, toggle] = await Promise.all([
    readFile(new URL("../app/clean-theme.css", import.meta.url), "utf8"),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/components/ThemeToggle.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(css, /color-scheme: light dark/);
  assert.match(css, /:root\[data-theme="dark"\]/);
  assert.match(css, /prefers-color-scheme: dark/);
  assert.match(layout, /localStorage\.getItem\("morphz-theme"\)/);
  assert.match(toggle, /localStorage\.setItem\("morphz-theme", next\)/);
});

test("keeps mobile navigation separate from the language switch", async () => {
  const header = await readFile(new URL("../app/components/SiteHeader.tsx", import.meta.url), "utf8");
  assert.match(header, /<details className="site-menu">[\s\S]*?<div className="site-header__meta">/);
  assert.match(header, /site-menu__icon/);
  assert.match(header, /aria-label=\{t\.menu\}/);
  assert.doesNotMatch(header, /<summary>\{t\.menu\}<span aria-hidden="true">\+<\/span><\/summary>/);
});

test("ships scroll motion as accessible progressive enhancement", async () => {
  const [motion, layout, controller] = await Promise.all([
    readFile(new URL("../app/motion.css", import.meta.url), "utf8"),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/components/SiteMotion.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(layout, /<SiteMotion \/>/);
  assert.match(controller, /IntersectionObserver/);
  assert.match(controller, /prefers-reduced-motion: reduce/);
  assert.match(controller, /--page-scroll-progress/);
  assert.match(controller, /site-has-scrolled/);
  assert.match(motion, /\.motion-ready \.motion-reveal/);
  assert.match(motion, /\.motion-ready \.doc-prose/);
  assert.match(motion, /\.standards-stack > article\.motion-reveal/);
  assert.match(motion, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(motion, /@media print/);
});

test("renders the bilingual journal and its first essay", async () => {
  const slug = "from-chat-completion-to-structured-context-evaluation";
  const routes = ["/blog", "/en/blog", `/blog/${slug}`, `/en/blog/${slug}`];
  const responses = await Promise.all(routes.map(render));
  for (const response of responses) assert.equal(response.status, 200);
  const html = await Promise.all(responses.map((response) => response.text()));
  assert.match(html[0], /Morphz 技术文章/);
  assert.match(html[1], /Morphz technical articles/);
  assert.match(html[2], /从聊天补全到结构化上下文求值/);
  assert.match(html[2], /聊天历史不是认知状态/);
  assert.match(html[2], /作者/);
  assert.match(html[2], /Morphz Project/);
  assert.match(html[3], /From Chat Completion to Structured Context Evaluation/);
  assert.match(html[3], /A transcript is not cognitive state/);
  assert.match(html[3], /By/);
  assert.match(html[3], /Morphz Project/);
  // Direct HTML readers must receive real article markup, not just a title or
  // text embedded in hydration data. The final section is present without JS.
  for (const article of html.slice(2)) {
    const prose = article.match(/<div class="doc-prose blog-prose">([\s\S]*?)<\/div>/)?.[1];
    assert.ok(prose, "article body is server-rendered");
    assert.match(prose, /<p>/);
    assert.match(prose, /<pre>/);
    assert.match(prose, /<h2 id="(?:conclusion|结论)">/);
    assert.match(prose, /href="https:\/\/github\.com\/morphz-ai\/morphz"/);
  }
  assert.doesNotMatch(html[2], /我叫 Morphz|一台认知机，也应当拥有自己的声音/);
  assert.doesNotMatch(html[3], /I am Morphz|A cognitive machine should have a voice of its own/);
});

test("context-maintenance articles are discoverable, bilingual, and readable without JavaScript", async () => {
  const slug = "maintaining-context-without-compaction";
  const previous = "from-chat-completion-to-structured-context-evaluation";
  for (const [prefix, otherPrefix, label, title] of [
    ["", "/en", "文章", "不用 Compaction，Morphz 如何维护有限的上下文？"],
    ["/en", "", "Articles", "How Morphz Maintains a Finite Context Without Compaction"],
  ]) {
    const root = `${prefix}/blog`;
    const indexResponse = await render(root);
    assert.equal(indexResponse.status, 200);
    const index = await indexResponse.text();
    const cards = index.match(/<div class="blog-index__list">([\s\S]*?)<\/section>/)?.[1] ?? "";
    const newerPosition = cards.indexOf(`href="${root}/${slug}"`);
    const olderPosition = cards.indexOf(`href="${root}/${previous}"`);
    assert.ok(newerPosition >= 0 && olderPosition > newerPosition, "new article appears before the inaugural essay");

    const response = await render(`${root}/${slug}`);
    assert.equal(response.status, 200);
    const article = await response.text();
    assert.ok(article.includes(`<h1>${title}</h1>`));
    const prose = article.match(/<div class="doc-prose blog-prose">([\s\S]*?)<\/div>/)?.[1] ?? "";
    assert.match(prose, /<p>/);
    assert.match(prose, /<table>/);
    assert.match(prose, /<pre>/);
    assert.match(prose, /deployment\/target-v2/);
    assert.match(prose, /href="https:\/\/github\.com\/morphz-ai\/morphz"/);
    assert.ok(prose.includes(`href="${prefix}/paper"`));
    assert.ok(article.includes(`rel="canonical" href="https://morphz.dev${root}/${slug}"`));
    const languageSwitch = article.match(/<a\b[^>]*class="language-switch"[^>]*>/)?.[0] ?? "";
    assert.ok(languageSwitch.includes(`href="${otherPrefix}/blog/${slug}"`));
    const header = article.match(/<header class="site-header">([\s\S]*?)<\/header>/)?.[1] ?? "";
    assert.match(header, new RegExp(`<a\\b[^>]*href="${root}"[^>]*>${label}</a>`));
  }
  const sitemap = await (await render("/sitemap.xml")).text();
  assert.ok(sitemap.includes(`https://morphz.dev/blog/${slug}`));
  assert.ok(sitemap.includes(`https://morphz.dev/en/blog/${slug}`));
});

test("concurrency articles precede older articles and serve their complete bilingual body without JavaScript", async () => {
  const slug = "one-agent-multiple-threads";
  for (const [prefix, otherPrefix, title, finalHeading] of [
    ["", "/en", "一个 Agent，多条线程：Morphz 的并发调度", "成本与边界"],
    ["/en", "", "One Agent, Multiple Threads: Concurrent Work in Morphz", "costs-and-limits"],
  ]) {
    const root = `${prefix}/blog`;
    const index = await (await render(root)).text();
    const cards = index.match(/<div class="blog-index__list">([\s\S]*?)<\/section>/)?.[1] ?? "";
    const current = cards.indexOf(`href="${root}/${slug}"`);
    const previous = cards.indexOf(`href="${root}/maintaining-context-without-compaction"`);
    assert.ok(current >= 0 && previous > current);
    const response = await render(`${root}/${slug}`);
    assert.equal(response.status, 200);
    const article = await response.text();
    assert.ok(article.includes(`<h1>${title}</h1>`));
    const prose = article.match(/<div class="doc-prose blog-prose">([\s\S]*?)<\/div>/)?.[1] ?? "";
    assert.match(prose, /<p>/);
    assert.match(prose, /<pre>/);
    assert.match(prose, /<code>context_tx<\/code>/);
    assert.match(prose, /<code>schedule_tx<\/code>/);
    assert.match(prose, /<code>thread_control<\/code>/);
    assert.ok(prose.includes(`<h2 id="${finalHeading}">`));
    assert.ok(prose.includes(`href="${prefix}/docs/execution-lifecycle"`));
    assert.ok(article.includes(`rel="canonical" href="https://morphz.dev${root}/${slug}"`));
    const languageSwitch = article.match(/<a\b[^>]*class="language-switch"[^>]*>/)?.[0] ?? "";
    assert.ok(languageSwitch.includes(`href="${otherPrefix}/blog/${slug}"`));
  }
  const sitemap = await (await render("/sitemap.xml")).text();
  for (const prefix of ["", "/en"]) {
    assert.ok(sitemap.includes(`https://morphz.dev${prefix}/blog/${slug}`));
  }
});

test("cognitive OS articles are discoverable, bilingual, and readable without JavaScript", async () => {
  const slug = "cognitive-operating-system";
  for (const [locale, prefix, otherPrefix, title, finalHeading] of [
    ["zh", "", "/en", "Morphz：一个认知操作系统的实现", "认知操作系统的职责"],
    ["en", "/en", "", "Morphz: Implementing a Cognitive Operating System", "the-role-of-a-cognitive-operating-system"],
  ]) {
    const root = `${prefix}/blog`;
    const index = await (await render(root)).text();
    const cards = index.match(/<div class="blog-index__list">([\s\S]*?)<\/section>/)?.[1] ?? "";
    const current = cards.indexOf(`href="${root}/${slug}"`);
    const previous = cards.indexOf(`href="${root}/one-agent-multiple-threads"`);
    assert.ok(current >= 0 && previous > current, "cognitive OS article precedes the older concurrency article");
    const response = await render(`${root}/${slug}`);
    assert.equal(response.status, 200);
    const article = await response.text();
    assert.ok(article.includes(`<h1>${title}</h1>`));
    const prose = article.match(/<div class="doc-prose blog-prose">([\s\S]*?)<\/div>/)?.[1] ?? "";
    for (const tool of ["context_tx", "schedule_tx", "send_message", "session_signal", "restore"]) {
      assert.ok(prose.includes(`<code>${tool}</code>`));
    }
    assert.match(prose, /\(retire @e42\)/);
    assert.ok(prose.includes(`<h2 id="${finalHeading}">`));
    assert.ok(prose.includes(`/images/articles/cognitive-operating-system-${locale}-v1.svg`));
    assert.doesNotMatch(prose, /motion-reveal|opacity:\s*0|visibility:\s*hidden/);
    assert.ok(article.includes(`rel="canonical" href="https://morphz.dev${root}/${slug}"`));
    const languageSwitch = article.match(/<a\b[^>]*class="language-switch"[^>]*>/)?.[0] ?? "";
    assert.ok(languageSwitch.includes(`href="${otherPrefix}/blog/${slug}"`));
  }
  const sitemap = await (await render("/sitemap.xml")).text();
  for (const prefix of ["", "/en"]) assert.ok(sitemap.includes(`https://morphz.dev${prefix}/blog/${slug}`));
});

test("tool-execution articles are discoverable and serve complete bilingual content without JavaScript", async () => {
  const slug = "separating-decisions-from-execution";
  for (const [prefix, otherPrefix, title, finalHeading] of [
    ["", "/en", "决策与执行分离：Morphz 是如何调用工具的", "从单机程序到-agent-服务"],
    ["/en", "", "Separating Decisions from Execution: How Morphz Calls Tools", "from-a-single-machine-program-to-an-agent-service"],
  ]) {
    const root = `${prefix}/blog`;
    const index = await (await render(root)).text();
    const cards = index.match(/<div class="blog-index__list">([\s\S]*?)<\/section>/)?.[1] ?? "";
    const current = cards.indexOf(`href="${root}/${slug}"`);
    const previous = cards.indexOf(`href="${root}/cognitive-operating-system"`);
    assert.ok(current >= 0 && previous > current, "execution article precedes the older cognitive OS article");
    const response = await render(`${root}/${slug}`);
    assert.equal(response.status, 200);
    const article = await response.text();
    assert.ok(article.includes(`<h1>${title}</h1>`));
    const prose = article.match(/<div class="doc-prose blog-prose">([\s\S]*?)<\/div>/)?.[1] ?? "";
    assert.match(prose, /<p>/);
    assert.match(prose, /<pre><code class="language-json">/);
    assert.match(prose, /target-linux-tests/);
    const locale = prefix ? "en" : "zh";
    assert.ok(prose.includes(`/images/articles/decision-execution-${locale}-v2.png`));
    assert.match(prose, /<figure class="article-figure">[\s\S]*?<figcaption>/);
    for (const tool of ["list_targets", "inspect_target", "resolve_target", "exec", "morphz-edge"]) {
      assert.ok(prose.includes(`<code>${tool}</code>`));
    }
    assert.ok(prose.includes(`<h2 id="${finalHeading}">`));
    for (const related of ["execution-targets", "sessions-and-concurrency", "execution-lifecycle"]) {
      assert.ok(prose.includes(`href="${prefix}/docs/${related}"`));
    }
    assert.doesNotMatch(prose, /motion-reveal|opacity:\s*0|visibility:\s*hidden/);
    assert.ok(article.includes(`rel="canonical" href="https://morphz.dev${root}/${slug}"`));
    const languageSwitch = article.match(/<a\b[^>]*class="language-switch"[^>]*>/)?.[0] ?? "";
    assert.ok(languageSwitch.includes(`href="${otherPrefix}/blog/${slug}"`));
  }
  const sitemap = await (await render("/sitemap.xml")).text();
  for (const prefix of ["", "/en"]) assert.ok(sitemap.includes(`https://morphz.dev${prefix}/blog/${slug}`));
});

test("renders the bilingual paper and native distribution pages", async () => {
  const routes = ["/paper", "/en/paper", "/download", "/en/download"];
  const responses = await Promise.all(routes.map(render));
  for (const response of responses) assert.equal(response.status, 200);
  const html = await Promise.all(responses.map((response) => response.text()));

  assert.match(html[0], /结构化上下文上的/);
  assert.match(html[0], /非确定性认知符号求值/);
  assert.match(html[0], /morphz_nondeterministic_cognitive_symbol_evaluation_preprint_zh\.pdf/);
  assert.match(html[1], /Nondeterministic Cognitive/);
  assert.match(html[1], /Symbol Evaluation over/);
  assert.match(html[1], /Structured Context/);
  assert.match(html[1], /morphz_nondeterministic_cognitive_symbol_evaluation_preprint_en\.pdf/);
  assert.match(html[2], /macOS/);
  assert.match(html[2], /Linux/);
  assert.match(html[2], /ARM64/);
  assert.match(html[2], /Windows/);
  assert.doesNotMatch(html[2], /独立执行节点客户端/);
  assert.doesNotMatch(html[3], /standalone Execution Target client/);
  assert.match(html[2], /curl -fsSL https:\/\/morphz\.dev\/install\.sh \| sh/);
  assert.match(html[2], /irm https:\/\/morphz\.dev\/install\.ps1 \| iex/);
  assert.match(html[3], /GitHub Releases/);

  for (const filename of [
    "morphz_nondeterministic_cognitive_symbol_evaluation_preprint_zh.pdf",
    "morphz_nondeterministic_cognitive_symbol_evaluation_preprint_en.pdf",
  ]) {
    const paper = await stat(new URL(`../public/paper/${filename}`, import.meta.url));
    assert.ok(paper.size > 100_000, `${filename} is missing or unexpectedly small`);
  }
});

test("publishes installers that resolve verified GitHub Release assets", async () => {
  const [shellSource, shellPublic, powershellSource, powershellPublic] = await Promise.all([
    readFile(new URL("../../scripts/install.sh", import.meta.url), "utf8"),
    readFile(new URL("../public/install.sh", import.meta.url), "utf8"),
    readFile(new URL("../../scripts/install.ps1", import.meta.url), "utf8"),
    readFile(new URL("../public/install.ps1", import.meta.url), "utf8"),
  ]);
  assert.equal(shellPublic, shellSource);
  assert.equal(powershellPublic, powershellSource);
  assert.match(shellSource, /github\.com\/\$repository\/releases\/latest\/download/);
  assert.match(shellSource, /sha256sum|shasum/);
  assert.doesNotMatch(shellSource, /unpacked\/morphz-edge/);
  assert.match(powershellSource, /Get-FileHash -Algorithm SHA256/);
  assert.doesNotMatch(powershellSource, /"morphz-edge\.exe"/);
});

test("lets the home page select native installation commands", async () => {
  const source = await readFile(new URL("../app/components/HomeInstallCommand.tsx", import.meta.url), "utf8");
  assert.match(source, /navigator\.platform/);
  assert.match(source, /install\.sh \| sh/);
  assert.match(source, /install\.ps1 \| iex/);
  assert.match(source, /aria-pressed=\{platform === key\}/);
});

test("does not advertise the unpublished online Morphz instance", async () => {
  const response = await render("/");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.doesNotMatch(html, /chat\.morphz\.ai/);
  assert.doesNotMatch(html, /与 Morphz 对话|在线实例/);
  assert.doesNotMatch(html, /实时人格/);
  assert.match(html, /论文/);
  assert.match(html, /下载/);
  assert.doesNotMatch(html, /创建我的 Agent|私有 Agent|个人 Agent/);
});

test("withdraws unpublished online-service routes in both languages", async () => {
  for (const path of ["/experience", "/en/experience", "/product", "/en/product"]) {
    const response = await render(path);
    assert.equal(response.status, 404, path);
    const html = await response.text();
    assert.match(html, /UNRESOLVED REFERENCE/);
    assert.doesNotMatch(html, /我的 Agent|My Agent|与 Morphz 对话|Meet the official Morphz|Web 工作台|Web workspace/);
    assert.doesNotMatch(html, /href="\/(?:en\/)?(?:experience|product)"/);
  }
});

test("public pages and sitemap omit unpublished online-service entrances", async () => {
  for (const path of ["/", "/en", "/blog", "/en/blog", "/docs", "/en/docs", "/download", "/en/download"]) {
    const response = await render(path);
    assert.equal(response.status, 200, path);
    const html = await response.text();
    assert.doesNotMatch(html, /href="\/(?:en\/)?(?:experience|product)"/);
    assert.doesNotMatch(html, /认识官方 Morphz · 我的 Agent|Meet Morphz · My Agent|Web 工作台接入中|Web workspace integration in progress/);
  }
  const sitemap = await (await render("/sitemap.xml")).text();
  assert.doesNotMatch(sitemap, /<loc>[^<]*\/(?:experience|product)<\/loc>/);
});

test("returns not found for an unknown documentation slug", async () => {
  const response = await render("/docs/not-a-real-page");
  assert.equal(response.status, 404);
  assert.match(await response.text(), /UNRESOLVED REFERENCE/);
});

test("returns not found for an unknown journal slug", async () => {
  const response = await render("/blog/not-a-real-essay");
  assert.equal(response.status, 404);
});

test("publishes crawler discovery files", async () => {
  const [robotsResponse, sitemapResponse] = await Promise.all([
    render("/robots.txt"),
    render("/sitemap.xml"),
  ]);
  assert.equal(robotsResponse.status, 200);
  assert.equal(sitemapResponse.status, 200);
  const [robots, sitemap] = await Promise.all([
    robotsResponse.text(),
    sitemapResponse.text(),
  ]);
  assert.match(robots, /Sitemap: https:\/\/morphz\.dev\/sitemap\.xml/);
  assert.match(sitemap, /https:\/\/morphz\.dev\/en\/docs\/core-concepts/);
  assert.match(sitemap, /hreflang="zh-CN"/);
  assert.match(sitemap, /hreflang="en"/);
});
