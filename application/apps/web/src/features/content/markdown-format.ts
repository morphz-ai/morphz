export type MarkdownFormatAction =
  | "h1"
  | "h2"
  | "h3"
  | "bold"
  | "italic"
  | "strike"
  | "inlineCode"
  | "bulletList"
  | "orderedList"
  | "taskList"
  | "quote"
  | "codeBlock"
  | "divider";

export const MARKDOWN_FORMAT_ITEMS: ReadonlyArray<
  readonly [MarkdownFormatAction, string, string]
> = [
  ["h1", "H1", "一级标题（# + 空格）"],
  ["h2", "H2", "二级标题（## + 空格）"],
  ["h3", "H3", "三级标题（### + 空格）"],
  ["bold", "粗体", "加粗选中文字（⌘B / **文字**）"],
  ["italic", "斜体", "斜体选中文字（⌘I / *文字*）"],
  ["strike", "删除线", "删除线（~~文字~~）"],
  ["inlineCode", "行内代码", "行内代码（`代码`）"],
  ["bulletList", "无序列表", "无序列表（- + 空格）"],
  ["orderedList", "有序列表", "有序列表（1. + 空格）"],
  ["taskList", "待办", "待办清单（[ ] + 空格）"],
  ["quote", "引用", "引用块（> + 空格）"],
  ["codeBlock", "代码块", "代码块（``` + 回车）"],
  ["divider", "分割线", "分割线（---）"],
];

export function applyMarkdownFormat(
  markdown: string,
  start: number,
  end: number,
  action: MarkdownFormatAction,
): { next: string; selectStart: number; selectEnd: number } {
  const selected = markdown.slice(start, end);
  if (
    action === "bold" ||
    action === "italic" ||
    action === "strike" ||
    action === "inlineCode"
  ) {
    const config = {
      bold: { marker: "**", placeholder: "加粗内容" },
      italic: { marker: "*", placeholder: "斜体内容" },
      strike: { marker: "~~", placeholder: "删除内容" },
      inlineCode: { marker: "`", placeholder: "代码" },
    }[action];
    const inner = selected || config.placeholder;
    const inserted = `${config.marker}${inner}${config.marker}`;
    return {
      next: markdown.slice(0, start) + inserted + markdown.slice(end),
      selectStart: start + config.marker.length,
      selectEnd: start + config.marker.length + inner.length,
    };
  }
  if (action === "codeBlock") {
    const inner = selected || "代码内容";
    const inserted = `\n\`\`\`\n${inner}\n\`\`\`\n`;
    return {
      next: markdown.slice(0, start) + inserted + markdown.slice(end),
      selectStart: start + 5,
      selectEnd: start + 5 + inner.length,
    };
  }
  if (action === "divider") {
    const inserted = "\n\n---\n\n";
    return {
      next: markdown.slice(0, start) + inserted + markdown.slice(end),
      selectStart: start + inserted.length,
      selectEnd: start + inserted.length,
    };
  }
  const lineStart = markdown.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const lineEndRaw = markdown.indexOf("\n", end);
  const lineEnd = lineEndRaw === -1 ? markdown.length : lineEndRaw;
  const block = markdown.slice(lineStart, lineEnd);
  if (action === "orderedList") {
    const lines = block
      .split("\n")
      .map((line, idx) => (line ? `${idx + 1}. ${line}` : `${idx + 1}. `));
    const replaced = lines.join("\n");
    return {
      next: markdown.slice(0, lineStart) + replaced + markdown.slice(lineEnd),
      selectStart: lineStart + 3,
      selectEnd: lineStart + replaced.length,
    };
  }
  const prefix = {
    h1: "# ",
    h2: "## ",
    h3: "### ",
    bulletList: "- ",
    taskList: "- [ ] ",
    quote: "> ",
  }[action];
  const lines = block
    .split("\n")
    .map((line) => (line ? `${prefix}${line}` : prefix));
  const replaced = lines.join("\n");
  return {
    next: markdown.slice(0, lineStart) + replaced + markdown.slice(lineEnd),
    selectStart: lineStart + prefix.length,
    selectEnd: lineStart + replaced.length,
  };
}
