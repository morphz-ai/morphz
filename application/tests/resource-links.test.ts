import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { initialWorkspace } from "../packages/core/src/model.js";
import {
  parseResourceAddress, readReference, resourceAddress,
} from "../packages/core/src/resource-address.js";
import {
  attachmentLink,
  contentLink,
  localFileLink,
  literalResourceLink,
  resourceLinkError,
  relativeFileLink,
  resolveWorkspaceFileLink,
  sessionPermissionsReadScope,
  targetFileLink,
} from "../apps/web/src/resource-links.js";

const styles = registerHooks({
  load(url, context, next) {
    return url.endsWith(".css")
      ? { format: "module", source: "", shortCircuit: true }
      : next(url, context);
  },
});
const { SafeMarkdown } = await import("../apps/web/src/SafeMarkdown.js");
styles.deregister();

const id = "content_5eefb5c3701eb07613d4a81c0cd3f903fa3a1bb6";
function render(children: string) {
  return renderToStaticMarkup(
    createElement(SafeMarkdown, {
      children,
      state: initialWorkspace(),
      onOpen: () => {},
    }),
  );
}

test("relative Markdown files retain link semantics and resolve only beneath an explicit execution workspace", () => {
  const source = "artifacts/24frames-wechat-header-fix-20261025.jpg";
  const html = render(`[打开修复版预览二维码](${source})`);
  assert.match(html, /markdown-file-link/);
  assert.match(html, /<button[^>]*>打开修复版预览二维码<\/button>/);
  assert.equal(relativeFileLink(source), source);
  assert.equal(
    resolveWorkspaceFileLink(source, "/tmp/TEST workspace"),
    "/tmp/TEST workspace/" + source,
  );
  assert.equal(
    resolveWorkspaceFileLink(
      "./artifacts/中文%20预览%2520.jpg",
      "/tmp/TEST workspace",
    ),
    "/tmp/TEST workspace/artifacts/中文 预览%20.jpg",
  );
  for (const value of [
    "../secret.jpg",
    "artifacts/../../secret.jpg",
    "artifacts/%2e%2e/secret.jpg",
    "//remote/a.jpg",
    "javascript:alert.jpg",
    "data:image/test.jpg",
    "artifacts/a.jpg?token=secret",
    "artifacts/a.jpg#x",
    "artifacts/%2fsecret.jpg",
    "artifacts/a\\b.jpg",
    "a\0.jpg",
    "artifacts/%00a.jpg",
    "artifacts/no-extension",
  ])
    assert.equal(relativeFileLink(value), null, value);
  assert.equal(resolveWorkspaceFileLink(source, "relative-root"), null);
});

test("native link errors retain the actionable cause without IPC implementation details", () => {
  assert.equal(
    resourceLinkError(
      new Error(
        "Error invoking remote method 'open-local-file': Error: 文件不存在或已移动，请核对路径后重试。",
      ),
    ),
    "文件不存在或已移动，请核对路径后重试。",
  );
  assert.equal(resourceLinkError(new Error("没有权限。")), "没有权限。");
  assert.equal(resourceLinkError(null), "链接未打开，请重试。");
});

test("old message content IDs become navigable without changing visible or stored words", () => {
  const source = `旧消息：${id}，以及 \`${id}\`。`;
  const html = render(source);
  assert.equal((html.match(/class="inline-object-link/g) ?? []).length, 2);
  assert.equal((html.match(new RegExp(id, "g")) ?? []).length, 2);
  assert.match(html, /<code>/);
  assert.equal(source, `旧消息：${id}，以及 \`${id}\`。`);
});

test("explicit content revisions and local file paths survive the Markdown URL policy", () => {
  const html = render(
    `[第二版](morphz://content/${id}?revision=2) [本机文件](</tmp/TEST 中文 文件.md>) [文件 URI](file:///tmp/TEST%20document.pdf)`,
  );
  assert.match(html, /inline-object-link[^>]*>第二版/);
  assert.equal((html.match(/markdown-file-link/g) ?? []).length, 2);
  assert.doesNotMatch(html, /href="file:/);
});

test("工作区链接只允许精确的 ID 与原件版本，不能附带地址、凭据或其它参数", () => {
  for (const ref of [
    { kind: "content", id },
    { kind: "content", id, revision: 8 },
    { kind: "task", id: "task-03" },
    { kind: "project", id: "test_project" },
    { kind: "conversation", projectId: "space", id: "conv-1" },
  ] as const) {
    const uri = resourceAddress(ref);
    assert.deepEqual(parseResourceAddress(uri), ref);
    assert.equal(literalResourceLink(uri), uri);
    const html = render(
      "看这里：" + uri + "。\n\n[打开](" + uri + ")\n\n`" + uri + "`",
    );
    assert.equal(
      (html.match(/class="inline-object-link/g) ?? []).length,
      3,
      uri,
    );
    assert.doesNotMatch(render("~~~\n" + uri + "\n~~~"), /inline-object-link/);
  }
  for (const path of [
    "task/../task/x",
    "task/one?revision=2",
    "project/one/",
    "task/foo#",
    "user@content/key",
    "content/k?",
    "content/k?revision=2&revision=2",
    "content/key?revision=01",
    "content/key?revision=9007199254740992",
    "content/x%2Fy",
    "content/x?token=a",
    "conversation//name",
    "conversation/foo",
    "conversation/foo/name/other",
    "app/",
    "file/target?path=/file.txt",
  ])
    assert.equal(parseResourceAddress("morphz://" + path), null, path);
  assert.throws(() => readReference("task", "morphz://content/a"));
  assert.throws(() =>
    readReference("content", "morphz://content/a?revision=3", 2),
  );
  assert.throws(() => resourceAddress({ kind: "project", id: "../task/a" }));
});

test("code blocks, URLs, longer identifiers and image destinations are not inferred as content navigation", () => {
  const html = render(
    `\`key=${id}\`\n\n~~~txt\n${id}\n~~~\n\nhttps://example.org/${id}\n\nx${id} ${id}abc\n\n![not local](file:///tmp/private.png)`,
  );
  assert.doesNotMatch(html, /inline-object-link|markdown-file-link|<img/);
  assert.match(html, /href="https:\/\/example.org\//);
});

test("inline resource code uses the parsed AST and never creates nested links", () => {
  const html = render(
    `[\`${id}\`](https://example.org) 和 \`/tmp/TEST 100% #1?.md\`。`,
  );
  assert.equal((html.match(/inline-object-link/g) ?? []).length, 1);
  assert.match(html, /<a[^>]+><code>content_/);
  assert.match(html, /markdown-file-link/);
  assert.doesNotMatch(render(`~~~\n${id}\n~~~`), /inline-object-link/);
});

test("resource URL validation rejects ambiguous protocols, shares, credentials and invalid versions", () => {
  assert.deepEqual(contentLink(`morphz://content/${id}?revision=2`), {
    id,
    revision: 2,
  });
  assert.deepEqual(contentLink(`artifact:${id}`), { id });
  for (const value of [
    `morphz://content/${id}?revision=0`,
    `morphz://content/${id}?revision=2&revision=3`,
    `morphz://content/${id}?revision=9007199254740992`,
    `morphz://content/${id}?other=2`,
    `morphz://x@content/${id}`,
    `morphz://content/${id}#other`,
    `morphz://content/${id}/extra`,
  ])
    assert.equal(contentLink(value), null, value);
  for (const value of [
    "//server/share",
    "file://server/share",
    "file:///tmp/a?query",
    "file:///tmp/a#fragment",
    "file:///tmp/a%00b",
    "file:///tmp/%2froot",
    "file:///tmp/%5cserver",
    "file:///tmp/%zz",
    "javascript:alert(1)",
    "data:text/html,test",
    "../relative.md",
    "/api/assets/a",
    "/artifacts/a",
  ])
    assert.equal(localFileLink(value), null, value);
  assert.equal(localFileLink("/tmp/TEST%20中文.md"), "/tmp/TEST 中文.md");
  assert.equal(localFileLink("file:///C:/TEST%20file.txt"), "C:/TEST file.txt");
  assert.equal(
    localFileLink(literalResourceLink("/tmp/100% #1?.md")!),
    "/tmp/100% #1?.md",
  );
  assert.equal(literalResourceLink(`key=${id}`), null);
});

test("target-qualified morphz://file links parse, preserve inline code display, and reject unsafe paths", () => {
  const utf8Uri =
    "morphz://file/target-node_3240-workspace?path=%2Fworkspace%2F%E5%B0%8F%E9%9B%A8%E7%9A%84%E4%BE%BF%E7%AD%BE-20261210.txt";
  assert.deepEqual(targetFileLink(utf8Uri), {
    targetId: "target-node_3240-workspace",
    path: "/workspace/小雨的便签-20261210.txt",
  });
  assert.deepEqual(
    targetFileLink("morphz://file/target-mini-m4?path=logs%2Fbuild%20(1).log"),
    {
      targetId: "target-mini-m4",
      path: "logs/build (1).log",
    },
  );
  assert.equal(literalResourceLink(utf8Uri), utf8Uri);

  for (const invalid of [
    "morphz://file/bad/extra?path=%2Ftmp%2Fa.txt",
    "morphz://file/target-m4?other=1&path=%2Ftmp%2Fa.txt",
    "morphz://file/target-m4?path=%2Ftmp%2Fdir%2F",
    "morphz://file/target-m4?path=..%2Fsecret.txt",
    "morphz://file/target-m4?path=%2F%2Fserver%2Fshare.txt",
    "morphz://user@file/target-m4?path=%2Ftmp%2Fa.txt",
    "morphz://file/target-m4?path=%2Ftmp%2Fa.txt#frag",
  ]) {
    assert.equal(targetFileLink(invalid), null, invalid);
  }

  const html = render(
    `[\`/workspace/小雨的便签-20261210.txt\`](${utf8Uri}) 和 [本机报告](morphz://file/target-m4?path=%2FUsers%2Fshafreeck%2Freport.md)`,
  );
  assert.equal((html.match(/markdown-file-link/g) ?? []).length, 2);
  assert.match(html, /<code>\/workspace\/小雨的便签-20261210\.txt<\/code>/);
  assert.match(html, />本机报告<\/button>/);
});

test("plain-text absolute file paths become clickable without misclassifying URLs, ratios or API routes", () => {
  const html = render(
    [
      "哥哥，HTML 建好了 👇",
      "",
      "/workspace/xiaoyu-page.html",
      "位置：/workspace/小雨的便签-20261210.txt。",
      "Windows 报告：C:\\Users\\demo\\report.html",
      "普通网址 https://example.com/workspace/xiaoyu-page.html",
      "日期 2026/12/10，比例 HTTP/2，相对 A/B/c.txt，接口 /api/assets/a.png 和 /artifacts/a.txt",
    ].join("\n"),
  );
  assert.equal((html.match(/markdown-file-link/g) ?? []).length, 3);
  assert.match(html, />\/workspace\/xiaoyu-page\.html<\/button>/);
  assert.match(html, />\/workspace\/小雨的便签-20261210\.txt<\/button>/);
  assert.match(html, />C:\\Users\\demo\\report\.html<\/button>/);
  assert.match(
    html,
    /href="https:\/\/example\.com\/workspace\/xiaoyu-page\.html"/,
  );
  assert.doesNotMatch(html, /markdown-file-link[^>]*>\/api\/assets\/a\.png/);
  assert.doesNotMatch(html, /markdown-file-link[^>]*>\/artifacts\/a\.txt/);
});

test("sessionPermissionsReadScope strips threadId/rootTurnId so /api/session-permissions query never fails validation", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const fullScope = {
    projectId: "proj-1",
    conversationId: "conv-1",
    threadId: "thread-1",
    rootTurnId: "turn-1",
  };
  assert.deepEqual(sessionPermissionsReadScope(fullScope), {
    projectId: "proj-1",
    conversationId: "conv-1",
  });
  const safeMarkdownSource = readFileSync(
    resolve("apps/web/src/SafeMarkdown.tsx"),
    "utf8",
  );
  assert.doesNotMatch(
    safeMarkdownSource,
    /applicationCall\(\s*["']session-permissions\.read["']\s*,\s*resourceScope\s*[,)]/,
  );
});

test("session workspace Markdown images use controlled placeholders when resourceScope exists and block raw file/unscoped images", () => {
  const scopedHtml = renderToStaticMarkup(
    createElement(SafeMarkdown, {
      children: [
        "![浅色模式](Monitor-Pricing.XEjxaB/light.png)",
        "![远程图](morphz://file/target-default?path=out%2Fchart.png)",
        "![矢量图](Monitor-Pricing.XEjxaB/diagram.svg)",
      ].join("\n\n"),
      state: initialWorkspace(),
      onOpen: () => {},
      resourceScope: {
        projectId: "proj-1",
        conversationId: "conv-1",
        threadId: "thread-1",
        rootTurnId: "turn-1",
      },
    }),
  );
  assert.match(
    scopedHtml,
    /class="markdown-session-image-placeholder"[^>]*data-session-image="Monitor-Pricing\.XEjxaB\/light\.png"[^>]*>浅色模式</,
  );
  assert.match(
    scopedHtml,
    /class="markdown-session-image-placeholder"[^>]*data-session-image="out\/chart\.png"[^>]*>远程图</,
  );
  assert.match(scopedHtml, /class="inline-object-link markdown-file-link"[^>]*>查看图片：矢量图/);
  assert.doesNotMatch(scopedHtml, /图片不可用/);
  assert.doesNotMatch(scopedHtml, /<img/);

  const unscopedHtml = render(
    "![未绑定相对图](Monitor-Pricing.XEjxaB/light.png)\n\n![未绑定本地图](file:///tmp/private.png)",
  );
  assert.doesNotMatch(unscopedHtml, /<img|markdown-file-link|markdown-session-image/);
  assert.match(unscopedHtml, /未绑定相对图（图片不可用）/);
  assert.match(unscopedHtml, /未绑定本地图（图片不可用）/);
});

test("morphz://attachment links parse strictly and render as controlled inline images or clickable attachment links", () => {
  const validUri =
    "morphz://attachment/output_work_1/attachment_9599919171161f63";
  assert.equal(attachmentLink(validUri), validUri);
  assert.equal(literalResourceLink(validUri), validUri);
  for (const invalid of [
    "morphz://attachment/../secret",
    "morphz://attachment/evt/..",
    "morphz://attachment/evt",
    "morphz://attachment/evt/a/b",
    "morphz://attachment/evt/id?x=1",
    "morphz://attachment/evt/id#frag",
    "morphz://file/target-default?path=a.png",
  ]) {
    assert.equal(attachmentLink(invalid), null, invalid);
  }

  const scopedHtml = renderToStaticMarkup(
    createElement(SafeMarkdown, {
      children: [
        `![标志实验](${validUri})`,
        `[下载附件](${validUri})`,
        `查看 \`${validUri}\` 原图`,
      ].join("\n\n"),
      state: initialWorkspace(),
      onOpen: () => {},
      resourceScope: {
        projectId: "proj-1",
        conversationId: "conv-1",
        threadId: "thread-1",
        rootTurnId: "turn-1",
      },
    }),
  );
  assert.match(
    scopedHtml,
    /class="markdown-session-image-placeholder"[^>]*data-session-image="morphz:\/\/attachment\/output_work_1\/attachment_9599919171161f63"[^>]*>标志实验</,
  );
  assert.match(
    scopedHtml,
    /class="inline-object-link markdown-file-link"[^>]*>下载附件</,
  );
  assert.match(
    scopedHtml,
    /class="inline-object-link markdown-file-link"[^>]*><code>morphz:\/\/attachment\/output_work_1\/attachment_9599919171161f63<\/code>/,
  );
  assert.doesNotMatch(scopedHtml, /图片不可用/);
  assert.doesNotMatch(scopedHtml, /<img/);

  const unscopedHtml = render(`![标志实验](${validUri})`);
  assert.match(unscopedHtml, /标志实验（图片不可用）/);
  assert.doesNotMatch(unscopedHtml, /<img|markdown-session-image/);
});

test("home-relative paths and local directories become clickable without misclassifying routes or unsafe escapes", () => {
  const dirHome = "~/Codes/morphz-ai-biz/docs/whitepaper/edition-2026-12/";
  const dirAbs = "/Users/shafreeck/Codes/morphz-ai-biz/docs/whitepaper/edition-2026-12/";
  const fileHome = "~/Codes/morphz-ai-biz/docs/whitepaper/A_product_and_ecosystem.md";
  assert.equal(localFileLink(dirHome), dirHome);
  assert.equal(localFileLink(dirAbs), dirAbs);
  assert.equal(localFileLink(fileHome), fileHome);
  assert.equal(literalResourceLink(dirHome), dirHome);
  assert.equal(
    localFileLink(literalResourceLink("~/My Docs/100% #1?/")!),
    "~/My Docs/100% #1?/",
  );

  for (const invalid of [
    "~",
    "~/",
    "~//etc",
    "~otheruser/docs",
    "~/../secret",
    "~/a/%2e%2e/b",
    "~/a?x=1",
    "~/a#frag",
    "~/a%2fb",
    "/api/v1/",
    "/artifacts/x/",
  ]) {
    assert.equal(localFileLink(invalid), null, invalid);
  }
  assert.equal(relativeFileLink(fileHome), null);
  assert.equal(relativeFileLink(dirHome), null);

  const html = render(
    [
      `两篇白皮书都在：\`${dirHome}\``,
      `纯文本目录 ${dirHome} 和 ${dirAbs}。`,
      `纯文本文件 ${fileHome}.`,
      `显式链接 [打开目录](${dirHome})`,
      "不应误伤目录：/settings/",
      "不应误伤网址：https://example.com/~/a/b/",
      "不应误伤区间：大约 1~2/3",
    ].join("\n\n"),
  );
  assert.equal((html.match(/markdown-file-link/g) ?? []).length, 5);
  assert.match(html, /<code>~\/Codes\/morphz-ai-biz\/docs\/whitepaper\/edition-2026-12\/<\/code>/);
  assert.match(html, />~\/Codes\/morphz-ai-biz\/docs\/whitepaper\/edition-2026-12\/<\/button>/);
  assert.match(html, />\/Users\/shafreeck\/Codes\/morphz-ai-biz\/docs\/whitepaper\/edition-2026-12\/<\/button>/);
  assert.match(html, /title="打开文件：~\/Codes\/morphz-ai-biz\/docs\/whitepaper\/A_product_and_ecosystem\.md">~\/Codes\/morphz-ai-biz\/docs\/whitepaper\/A_product_and_ecosystem\.md<\/button>/);
  assert.match(html, />打开目录<\/button>/);
  assert.doesNotMatch(html, /markdown-file-link[^>]*>\/settings\//);
  assert.match(html, /href="https:\/\/example\.com\/~\/a\/b\/"/);
  assert.doesNotMatch(html, /markdown-file-link[^>]*>[^<]*1~2\/3/);

  const unscopedImage = render("![私图](~/private.png)");
  assert.match(unscopedImage, /私图（图片不可用）/);
  assert.doesNotMatch(unscopedImage, /<img|markdown-session-image/);
});
