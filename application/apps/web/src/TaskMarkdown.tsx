import Markdown from "react-markdown";
import { MarkdownTable } from "./MarkdownTable.js";
import {
  markdownRemarkPlugins,
  normalizeMathDelimiters,
} from "./markdown-parsing.js";
import { preserveMarkdownLineBreaks } from "./markdown-line-breaks.js";
import { markdownMathRehypePlugins } from "./markdown-math-rehype.js";

/** Shared safe Markdown renderer for task descriptions and activity entries. */
export function TaskMarkdown({ source }: { source: string }) {
  return (
    <Markdown
      skipHtml
      remarkPlugins={markdownRemarkPlugins}
      rehypePlugins={[
        preserveMarkdownLineBreaks,
        ...markdownMathRehypePlugins,
      ]}
      components={{
        table: MarkdownTable,
        a: ({ children }) => <span>{children}</span>,
        img: ({ alt }) => <span>[图片：{alt}]</span>,
      }}
    >
      {normalizeMathDelimiters(source)}
    </Markdown>
  );
}
