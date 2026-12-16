import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseFragment, serialize, type DefaultTreeAdapterTypes } from "parse5";
import {
  artifactSchema,
  initialWorkspace,
  taskContentSchema,
} from "../packages/core/src/model.js";

// This Node lane checks real SSR markup and content, not browser paint. Keep
// component-owned styles inert only while importing those actual components.
const styles = registerHooks({
  load(url, context, nextLoad) {
    return url.endsWith(".css")
      ? { format: "module", source: "export {};", shortCircuit: true }
      : nextLoad(url, context);
  },
});
const [{ TaskSummary }, { SafeMarkdown }, { MarkdownTable }, { TaskMarkdown }, { TaskResponseTimeline }] =
  await (async () => {
    try {
      return await Promise.all([
        import("../apps/web/src/TaskSummary.js"),
        import("../apps/web/src/SafeMarkdown.js"),
        import("../apps/web/src/MarkdownTable.js"),
        import("../apps/web/src/TaskMarkdown.js"),
        import("../apps/web/src/TaskInspectorPanel.js"),
      ]);
    } finally {
      styles.deregister();
    }
  })();

const now = "2026-10-03T00:00:00.000Z";

function taskDescription(markdown: string) {
  const state = initialWorkspace(now);
  const content = taskContentSchema.parse({
    kind: "task",
    description: markdown,
    assigneeId: "local-human",
    model: null,
    dueDate: null,
    assignment: "accepted",
    execution: "planned",
    delivery: "none",
    resultIds: [],
  });
  const author = { principalId: "local-owner", actantId: "local-human" };
  const artifact = artifactSchema.parse({
    id: "markdown-task",
    projectId: "first-project",
    title: "TEST 事项 Markdown",
    revision: 1,
    content,
    createdBy: author,
    createdAt: now,
    updatedAt: now,
    versions: [
      {
        revision: 1,
        title: "TEST 事项 Markdown",
        content,
        author,
        createdAt: now,
      },
    ],
  });
  state.artifacts.push(artifact);
  const before = structuredClone(state);
  const html = renderToStaticMarkup(
    createElement(TaskSummary, {
      value: content,
      artifact,
      state,
      revision: 1,
      onOpen() {
        assert.fail("SSR must not navigate or open content");
      },
    }),
  );
  assert.deepEqual(
    state,
    before,
    "Rendering must not mutate the task or its versions",
  );
  assert.equal(content.description, markdown);
  const findDescription = (
    node: DefaultTreeAdapterTypes.Node,
  ): DefaultTreeAdapterTypes.Element | undefined => {
    if (
      "attrs" in node &&
      node.attrs.some(
        (attr) => attr.name === "aria-label" && attr.value === "事项说明",
      )
    )
      return node;
    if ("childNodes" in node)
      for (const child of node.childNodes) {
        const found = findDescription(child);
        if (found) return found;
      }
    return undefined;
  };
  const description = findDescription(parseFragment(html));
  assert.ok(
    description,
    "Use the real TaskSummary description, not its properties or metadata",
  );
  return serialize(description);
}

function sharedDescription(markdown: string) {
  return renderToStaticMarkup(
    createElement(SafeMarkdown, {
      children: markdown,
      state: initialWorkspace(now),
      onOpen() {
        assert.fail("SSR must not navigate or open content");
      },
    }),
  );
}

test("actual TaskSummary parses GFM tables like chat/document Markdown", () => {
  const source =
    "| 项目 | 状态 |\n| --- | --- |\n| 检查 | 完成 |\n| 验证 | 待处理 |";
  const reference = sharedDescription(source);
  assert.match(reference, /<table>/);
  const actual = taskDescription(source);
  assert.match(
    actual,
    /<div class="markdown-table-scroll" role="region" aria-label="表格" tabindex="0"><table>/,
  );
  assert.match(actual, /<table>/);
  assert.equal((actual.match(/<tr>/g) ?? []).length, 3);
  assert.match(actual, /<td>待处理<\/td>/);
  assert.doesNotMatch(actual, /\| 项目 \|/);
  // Both real renderers use the same keyboard-accessible bounded region.
  assert.equal(actual, serialize(parseFragment(reference)));
});

test("shared Markdown table keeps the original accessible wrapper and cell content", () => {
  const actual = renderToStaticMarkup(
    createElement(
      MarkdownTable,
      null,
      createElement(
        "tbody",
        null,
        createElement("tr", null, createElement("td", null, "宽表正文")),
      ),
    ),
  );
  assert.equal(
    serialize(parseFragment(actual)),
    '<div class="markdown-table-scroll" role="region" aria-label="表格" tabindex="0"><table><tbody><tr><td>宽表正文</td></tr></tbody></table></div>',
  );
});

test("dense GFM tables share the same bounded column floor without rewriting cells", () => {
  const source = [
    "| 一 | 二 | 三 | 四 | 五 |",
    "| --- | --- | --- | --- | --- |",
    "| 原文 | **强调** | `exact_token` | 中文 | 结果 |",
  ].join("\n");
  const reference = sharedDescription(source);
  assert.match(reference, /--markdown-table-min-width:35em/);
  assert.match(reference, /<td>原文<\/td>/);
  assert.match(reference, /<strong>强调<\/strong>/);
  assert.match(reference, /<code>exact_token<\/code>/);
  assert.equal(taskDescription(source), serialize(parseFragment(reference)));
});

test("actual TaskSummary parses GFM task lists without making task state editable", () => {
  const source = "- [x] 已核对\n- [ ] 仍待验证";
  assert.equal(
    (sharedDescription(source).match(/type="checkbox"/g) ?? []).length,
    2,
  );
  const actual = taskDescription(source);
  const boxes = actual.match(/<input[^>]*>/g) ?? [];
  assert.equal(boxes.length, 2);
  assert.ok(
    boxes.every(
      (box) => /type="checkbox"/.test(box) && /disabled=""/.test(box),
    ),
  );
  assert.equal(boxes.filter((box) => /checked=""/.test(box)).length, 1);
  assert.doesNotMatch(actual, /\[x\]|\[ \]/);
});

test("actual TaskSummary parses CJK punctuation emphasis like chat/document Markdown", () => {
  const source =
    "是的，截图里**「截图输入」弹窗和灰色遮罩挡住了 PDF**，同时继续。\n\n当天 **上午 9:30（北京时间）**在本会话提醒。";
  for (const render of [sharedDescription, taskDescription]) {
    const actual = render(source);
    assert.match(
      actual,
      /<strong>「截图输入」弹窗和灰色遮罩挡住了 PDF<\/strong>/,
    );
    assert.match(actual, /<strong>上午 9:30（北京时间）<\/strong>/);
    assert.doesNotMatch(actual, /\*\*/);
  }
});

test("actual TaskSummary preserves soft/hard breaks and literal code without changing source", () => {
  for (const newline of ["\n", "\r\n", "\r"]) {
    const source = ["第一行", "第二行", "第三行"].join(newline);
    assert.equal(taskDescription(source), "<p>第一行<br>第二行<br>第三行</p>");
  }
  assert.equal(taskDescription("A  \nB\nC"), "<p>A<br>B<br>C</p>");
  const source =
    "`中文**「原样」**保留`\n\n```txt\n- [x] 原样代码\n    下一行\n```";
  const actual = taskDescription(source);
  assert.match(actual, /<code>中文\*\*「原样」\*\*保留<\/code>/);
  assert.match(
    actual,
    /<pre><code class="language-txt">- \[x\] 原样代码\n    下一行\n<\/code><\/pre>/,
  );
  assert.doesNotMatch(actual, /<input/);
});

test("actual TaskSummary retains inert links, image placeholders and skipped HTML", () => {
  const source = [
    "[外部地址](https://example.invalid/path)",
    "<https://example.invalid/autolink>",
    "GFM 裸地址 https://example.invalid/bare 与 test@example.invalid",
    "[对象](morphz://artifact/hidden)",
    "[危险地址](javascript:alert(1))",
    "![远程图片](https://example.invalid/private.png)",
    "<script>window.TEST_SCRIPT_EXECUTED = true</script>",
    '<iframe src="https://example.invalid/frame"></iframe>',
  ].join("\n\n");
  const actual = taskDescription(source);
  assert.match(actual, /<span>外部地址<\/span>/);
  assert.match(actual, /<span>https:\/\/example.invalid\/autolink<\/span>/);
  assert.match(actual, /<span>https:\/\/example.invalid\/bare<\/span>/);
  assert.match(actual, /<span>test@example.invalid<\/span>/);
  assert.match(actual, /<span>对象<\/span>/);
  assert.match(actual, /<span>危险地址<\/span>/);
  assert.match(actual, /\[图片：远程图片\]/);
  assert.doesNotMatch(
    actual,
    /<(?:a|img|script|iframe|button)\b|href=|src=|TEST_SCRIPT_EXECUTED/,
  );
});

test("TaskMarkdown and TaskResponseTimeline render rich Markdown safely and views.css guards against horizontal clipping", () => {
  const mdSource = [
    "1. 第一步：**确认改动** `apps/web/src/TaskMarkdown.tsx`",
    "2. 第二步：检查列表",
    "",
    "- 子项 **重点**",
    "- 数学：$E = mc^2$",
    "",
    "```ts",
    "const ok = true;",
    "```",
    "",
    "| 项目 | 状态 |",
    "| --- | --- |",
    "| 构建 | 通过 |",
    "",
    "[安全链接](https://example.invalid) <script>alert(1)</script>",
  ].join("\n");

  const directHtml = renderToStaticMarkup(
    createElement(TaskMarkdown, { source: mdSource }),
  );
  assert.match(directHtml, /<ol>/);
  assert.match(directHtml, /<ul>/);
  assert.match(directHtml, /<code>apps\/web\/src\/TaskMarkdown\.tsx<\/code>/);
  assert.match(directHtml, /<strong>确认改动<\/strong>/);
  assert.match(directHtml, /<strong>重点<\/strong>/);
  assert.match(directHtml, /class="katex"/);
  assert.match(directHtml, /<table>/);
  assert.match(directHtml, /<span>安全链接<\/span>/);
  assert.doesNotMatch(directHtml, /<script|<a\b|href=/);

  const state = initialWorkspace(now);
  const timelineHtml = renderToStaticMarkup(
    createElement(TaskResponseTimeline, {
      state,
      needsHumanResult: false,
      responses: [
        {
          id: "resp-1",
          taskId: "task-1",
          taskRevision: 2,
          kind: "agent_update",
          body: [
            "1. 已更新 `TaskInspectorPanel.tsx`",
            "- 验证 **67 项测试通过**",
            "<script>window.XSS_TEST = true</script>",
          ].join("\n"),
          author: { principalId: "morphz-agent", actantId: "morphz-agent" },
          createdAt: now,
        },
      ],
    }),
  );
  assert.match(timelineHtml, /<div class="task-detail-event-body task-detail-desc-markdown">/);
  assert.match(timelineHtml, /<ol>/);
  assert.match(timelineHtml, /<ul>/);
  assert.match(timelineHtml, /<code>TaskInspectorPanel\.tsx<\/code>/);
  assert.match(timelineHtml, /<strong>67 项测试通过<\/strong>/);
  assert.doesNotMatch(timelineHtml, /<script|XSS_TEST|\*\*67/);

  const css = readFileSync(resolve("apps/web/src/styles/views.css"), "utf8");
  const timelineBlock = css.match(/\.task-detail-timeline\s*\{[\s\S]*?\}/);
  const eventBlock = css.match(/\.task-detail-event\s*\{[\s\S]*?\}/);
  const eventBodyBlock = css.match(/\.task-detail-event-body\s*\{[\s\S]*?\}/);
  assert.ok(timelineBlock && eventBlock && eventBodyBlock);
  assert.match(timelineBlock[0], /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(eventBlock[0], /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.doesNotMatch(eventBodyBlock[0], /white-space:\s*pre-wrap/);
});
