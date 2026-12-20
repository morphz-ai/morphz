import Markdown from "react-markdown";
import { MarkdownTable } from "./MarkdownTable.js";
import {
  markdownRemarkPlugins,
  normalizeMathDelimiters,
} from "./markdown-parsing.js";
import { preserveMarkdownLineBreaks } from "./markdown-line-breaks.js";
import { useMarkdownMathPlugins } from "./markdown-math-registry.js";
import { t, useLocale } from "./i18n/index.js";

/** Shared safe Markdown renderer for task descriptions and activity entries. */
export function TaskMarkdown({ source }: { source: string }) {
  useLocale();
  const normalized = normalizeMathDelimiters(source);
  const mathRehypePlugins = useMarkdownMathPlugins(normalized);
  return (
    <Markdown
      skipHtml
      remarkPlugins={markdownRemarkPlugins}
      rehypePlugins={[
        preserveMarkdownLineBreaks,
        ...mathRehypePlugins,
      ]}
      components={{
        table: MarkdownTable,
        a: ({ children }) => <span>{children}</span>,
        img: ({ alt }) => (
          <span>{t("tasks.markdown.imageAlt", { alt: alt ?? "" })}</span>
        ),
      }}
    >
      {normalized}
    </Markdown>
  );
}
