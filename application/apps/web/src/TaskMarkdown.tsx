import Markdown from "react-markdown";
import { MarkdownTable } from "./MarkdownTable.js";
import {
  markdownRemarkPlugins,
  normalizeMathDelimiters,
} from "./markdown-parsing.js";
import { preserveMarkdownLineBreaks } from "./markdown-line-breaks.js";
import { markdownMathRehypePlugins } from "./markdown-math-rehype.js";
import { t, useLocale } from "./i18n/index.js";

/** Shared safe Markdown renderer for task descriptions and activity entries. */
export function TaskMarkdown({ source }: { source: string }) {
  useLocale();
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
        img: ({ alt }) => (
          <span>{t("tasks.markdown.imageAlt", { alt: alt ?? "" })}</span>
        ),
      }}
    >
      {normalizeMathDelimiters(source)}
    </Markdown>
  );
}
