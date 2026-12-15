import rehypeKatex from "rehype-katex";
import type { PluggableList } from "unified";

type HastNode = {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

const hasKatexOutput = (node: HastNode): boolean => {
  const classes = Array.isArray(node.properties?.className)
    ? node.properties.className
    : [];
  return (
    classes.includes("katex") ||
    classes.includes("katex-display") ||
    classes.includes("katex-error")
  );
};

function unwrapResidualMathWrappers() {
  return (tree: HastNode) => {
    const visit = (node: HastNode) => {
      if (!Array.isArray(node.children)) return;
      for (let i = 0; i < node.children.length; i += 1) {
        const child = node.children[i]!;
        if (child.type === "element" && child.tagName === "pre") {
          const nonBlank = (child.children ?? []).filter(
            (item) => !(item.type === "text" && !item.value?.trim()),
          );
          if (nonBlank.length === 1 && hasKatexOutput(nonBlank[0]!)) {
            child.tagName = "div";
            child.properties = { className: ["markdown-math-display"] };
          }
        } else if (child.type === "element" && child.tagName === "code") {
          const classes = Array.isArray(child.properties?.className)
            ? child.properties.className
            : [];
          if (
            classes.includes("math-inline") &&
            (child.children ?? []).some(hasKatexOutput)
          ) {
            child.tagName = "span";
            child.properties = { className: ["markdown-math-inline"] };
          }
        }
        visit(child);
      }
    };
    visit(tree);
  };
}

/** Shared KaTeX math rendering pipeline for chat, documents, and tasks. */
export const markdownMathRehypePlugins: PluggableList = [
  [
    rehypeKatex,
    {
      strict: "ignore",
      trust: false,
      errorColor: "var(--studio-danger)",
    },
  ],
  unwrapResidualMathWrappers,
];
