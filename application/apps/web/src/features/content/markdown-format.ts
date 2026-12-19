import { t } from "../../i18n/index.js";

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

export function getMarkdownFormatItems(): ReadonlyArray<
  readonly [MarkdownFormatAction, string, string]
> {
  return [
    ["h1", t("library.markdown.h1.label"), t("library.markdown.h1.tip")],
    ["h2", t("library.markdown.h2.label"), t("library.markdown.h2.tip")],
    ["h3", t("library.markdown.h3.label"), t("library.markdown.h3.tip")],
    ["bold", t("library.markdown.bold.label"), t("library.markdown.bold.tip")],
    ["italic", t("library.markdown.italic.label"), t("library.markdown.italic.tip")],
    ["strike", t("library.markdown.strike.label"), t("library.markdown.strike.tip")],
    ["inlineCode", t("library.markdown.inlineCode.label"), t("library.markdown.inlineCode.tip")],
    ["bulletList", t("library.markdown.bulletList.label"), t("library.markdown.bulletList.tip")],
    ["orderedList", t("library.markdown.orderedList.label"), t("library.markdown.orderedList.tip")],
    ["taskList", t("library.markdown.taskList.label"), t("library.markdown.taskList.tip")],
    ["quote", t("library.markdown.quote.label"), t("library.markdown.quote.tip")],
    ["codeBlock", t("library.markdown.codeBlock.label"), t("library.markdown.codeBlock.tip")],
    ["divider", t("library.markdown.divider.label"), t("library.markdown.divider.tip")],
  ];
}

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
      bold: { marker: "**", placeholder: t("library.markdown.placeholder.bold") },
      italic: { marker: "*", placeholder: t("library.markdown.placeholder.italic") },
      strike: { marker: "~~", placeholder: t("library.markdown.placeholder.strike") },
      inlineCode: { marker: "`", placeholder: t("library.markdown.placeholder.inlineCode") },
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
    const inner = selected || t("library.markdown.placeholder.codeBlock");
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
