import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { parseFragment, serialize, type DefaultTreeAdapterTypes } from "parse5";
import {
  artifactSchema,
  initialWorkspace,
  taskContentSchema,
} from "../packages/core/src/model.js";
import {
  markdownRemarkPlugins,
  normalizeMathDelimiters,
} from "../packages/core/src/markdown-parsing.js";
import { sourceContainsSelection } from "../packages/application/src/platform-message-source.js";

const styles = registerHooks({
  load(url, context, nextLoad) {
    return url.endsWith(".css")
      ? { format: "module", source: "export {};", shortCircuit: true }
      : nextLoad(url, context);
  },
});
const [{ SafeMarkdown }, { TaskSummary }, { markdownMathRehypePlugins }, { streamingTextPlugin }, { preserveMarkdownLineBreaks }] =
  await (async () => {
    try {
      return await Promise.all([
        import("../apps/web/src/SafeMarkdown.js"),
        import("../apps/web/src/TaskSummary.js"),
        import("../apps/web/src/markdown-math-rehype.js"),
        import("../apps/web/src/streaming-text.js"),
        import("../apps/web/src/markdown-line-breaks.js"),
      ]);
    } finally {
      styles.deregister();
    }
  })();

const now = "2026-10-03T00:00:00.000Z";

function renderSafeMarkdown(markdown: string, streaming = false) {
  return renderToStaticMarkup(
    createElement(SafeMarkdown, {
      children: markdown,
      state: initialWorkspace(now),
      streaming,
      onOpen() {
        assert.fail("SSR must not navigate or open content");
      },
    }),
  );
}

function renderTaskDescription(markdown: string) {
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
    id: "math-task",
    projectId: "first-project",
    title: "TEST 数学公式",
    revision: 1,
    content,
    createdBy: author,
    createdAt: now,
    updatedAt: now,
    versions: [
      {
        revision: 1,
        title: "TEST 数学公式",
        content,
        author,
        createdAt: now,
      },
    ],
  });
  state.artifacts.push(artifact);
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
  assert.ok(description);
  return serialize(description);
}

test("SafeMarkdown and TaskSummary render inline $...$ and display $$...$$ with KaTeX", () => {
  const inlineSource = "质能方程是 $E = mc^2$，非常简洁。";
  for (const html of [
    renderSafeMarkdown(inlineSource),
    renderTaskDescription(inlineSource),
  ]) {
    assert.match(html, /class="katex"/);
    assert.match(html, /<math[\s>]/);
    assert.match(html, /<span class="katex-html" aria-hidden="true">/);
    assert.match(html, /style="[^"]+"/);
    assert.doesNotMatch(html, /<code\b/);
    assert.doesNotMatch(html, /markdown-code-block/);
  }

  for (const displaySource of [
    "$$\n\\int_0^1 x^2 \\, dx = \\frac{1}{3}\n$$",
    "$$\\int_0^1 x^2 \\, dx = \\frac{1}{3}$$",
  ]) {
    for (const html of [
      renderSafeMarkdown(displaySource),
      renderTaskDescription(displaySource),
    ]) {
      assert.match(html, /class="katex-display"/);
      assert.match(html, /<math[^>]*display="block"/);
      assert.match(html, /<span class="katex-html" aria-hidden="true">/);
      assert.doesNotMatch(html, /<pre\b|markdown-code-block/);
    }
  }
});

test("LLM delimiters \\(...\\) and \\[...\\] render as inline and block KaTeX", () => {
  const inlineHtml = renderSafeMarkdown(
    "勾股定理为 \\(a^2 + b^2 = c^2\\) 成立。",
  );
  assert.match(inlineHtml, /class="katex"/);
  assert.doesNotMatch(inlineHtml, /class="katex-display"/);
  assert.doesNotMatch(inlineHtml, /\\\(|\\\)/);

  const displayHtml = renderSafeMarkdown(
    "结论如下：\n\\[\n\\sum_{i=1}^n i = \\frac{n(n+1)}{2}\n\\]\n推导完成。",
  );
  assert.match(displayHtml, /class="katex-display"/);
  assert.match(displayHtml, /<math[^>]*display="block"/);
  assert.doesNotMatch(displayHtml, /\\\[|\\\]/);
});

test("fenced code blocks and inline code spans remain literal and never render math", () => {
  const source = [
    "行内代码 `$x^2$` 与 `\\(a + b\\)` 原样保留。",
    "",
    "```tex",
    "$$\\int_0^1 x^2 dx$$",
    "\\[E = mc^2\\]",
    "```",
    "",
    "~~~markdown",
    "$E = mc^2$",
    "~~~",
  ].join("\n");
  const html = renderSafeMarkdown(source);
  assert.doesNotMatch(html, /class="katex"/);
  assert.match(html, /<code>\$x\^2\$<\/code>/);
  assert.match(html, /<code>\\\(a \+ b\\\)<\/code>/);
  assert.match(html, /\$\$\\int_0\^1 x\^2 dx\$\$/);
  assert.match(html, /\\\[E = mc\^2\\\]/);
});

test("currency prose stays literal text while mixed prose + math renders only math", () => {
  for (const currency of [
    "价格从 $50 到 $200，净赚 $150。",
    "区间 $50-$200。",
    "单价 $100。",
  ]) {
    const html = renderSafeMarkdown(currency);
    assert.doesNotMatch(html, /class="katex"/, currency);
    assert.ok(html.includes("$50") || html.includes("$100"), currency);
  }

  const mixed = "当 $x = 1$ 且 $y = 2$ 时，费用 $100。";
  const mixedHtml = renderSafeMarkdown(mixed);
  assert.equal((mixedHtml.match(/class="katex"/g) ?? []).length, 2);
  assert.ok(mixedHtml.includes("费用 $100。"));
});

test("partial or invalid streaming LaTeX renders safely and preserves stream spans", () => {
  for (const partial of [
    "推导中 $\\frac{1}{",
    "$$\\begin{matrix} 1 & 2",
    "$x + y",
  ]) {
    const html = renderSafeMarkdown(partial, true);
    assert.ok(html.length > 0);
  }

  const source = normalizeMathDelimiters("推导 $x^2$ 后继续输出中文内容。");
  const streamHtml = renderToStaticMarkup(
    createElement(Markdown, {
      children: source,
      skipHtml: true,
      remarkPlugins: markdownRemarkPlugins,
      rehypePlugins: [
        [
          streamingTextPlugin,
          { source, ranges: [{ start: 0, end: source.length, at: 100 }] },
        ],
        preserveMarkdownLineBreaks,
        ...markdownMathRehypePlugins,
      ],
    }),
  );
  assert.match(streamHtml, /class="katex"/);
  assert.match(streamHtml, /data-stream-at="100"/);
});

test("sourceContainsSelection validates quotes containing prose and math formulas", () => {
  const source = "当 $x = 1$ 时，方程 \\(a^2 + b^2 = c^2\\) 成立。\n\n$$\nE = mc^2\n$$";
  assert.equal(sourceContainsSelection(source, "当 x = 1 时，方程"), true);
  assert.equal(sourceContainsSelection(source, "a^2 + b^2 = c^2"), true);
  assert.equal(sourceContainsSelection(source, "E = mc^2"), true);
  assert.equal(sourceContainsSelection("价格从 $50 到 $200", "$50 到 $200"), true);
  assert.equal(sourceContainsSelection(source, "不存在的公式"), false);
});
