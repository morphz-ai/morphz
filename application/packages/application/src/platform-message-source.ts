import { unified } from "unified";
import remarkParse from "remark-parse";
import {
  markdownRemarkPlugins,
  normalizeMathDelimiters,
} from "../../core/src/markdown-parsing.js";

type MarkdownNode = {
  type: string;
  value?: unknown;
  children?: MarkdownNode[];
};

function displayedText(node: MarkdownNode): string {
  if (
    (node.type === "text" ||
      node.type === "inlineCode" ||
      node.type === "code" ||
      node.type === "inlineMath" ||
      node.type === "math") &&
    typeof node.value === "string"
  )
    return node.value;
  if (!node.children) return "";
  const separator = new Set([
    "root",
    "list",
    "listItem",
    "blockquote",
    "table",
    "tableRow",
  ]).has(node.type)
    ? "\n"
    : "";
  return node.children.map(displayedText).join(separator);
}

const normalize = (value: string) => value.replace(/\s+/gu, " ").trim();
// Match SafeMarkdown's parsing rules, including emphasis next to CJK text.
const markdown = unified().use(remarkParse).use(markdownRemarkPlugins);

/** Verify excerpts from versioned resources (documents, books and scripts).
 * Conversation selections are attached by message ID, never by text. */
export function sourceContainsSelection(source: string, selected: string) {
  const target = normalize(selected);
  if (!target) return false;
  if (normalize(source).includes(target)) return true;
  const prepared = normalizeMathDelimiters(source);
  return normalize(
    displayedText(markdown.runSync(markdown.parse(prepared), prepared)),
  ).includes(target);
}
