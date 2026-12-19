import {
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Copy,
  Download,
  Play,
} from "lucide-react";
import { copyText } from "./clipboard-text.js";
import {
  highlightCode,
  isPreviewableHtmlBlock,
} from "./code-highlight.js";
import { maxHtmlPreviewLength } from "../../../packages/core/src/resource-policy.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import {
  HtmlPreviewDialog,
  triggerHtmlDownload,
} from "./HtmlPreviewDialog.js";

const LANGUAGE_LABELS: Record<string, string> = {
  html: "HTML",
  htm: "HTML",
  xml: "XML",
  svg: "SVG",
  css: "CSS",
  scss: "SCSS",
  less: "LESS",
  js: "JavaScript",
  javascript: "JavaScript",
  jsx: "JSX",
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  json: "JSON",
  jsonc: "JSONC",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  md: "Markdown",
  markdown: "Markdown",
  py: "Python",
  python: "Python",
  rs: "Rust",
  rust: "Rust",
  go: "Go",
  java: "Java",
  sh: "Shell",
  bash: "Bash",
  zsh: "Zsh",
  shell: "Shell",
  sql: "SQL",
  diff: "Diff",
};

function extractRawCodeLanguage(children: ReactNode): string {
  if (isValidElement<{ className?: unknown }>(children)) {
    const cls =
      typeof children.props.className === "string"
        ? children.props.className
        : "";
    const match = /language-([^\s]+)/i.exec(cls);
    if (match?.[1]) return match[1].toLowerCase();
  }
  return "";
}

function formatLanguageLabel(raw: string): string {
  if (!raw) return t("conversation.markdown.langCode");
  if (raw === "text" || raw === "txt" || raw === "plaintext")
    return t("conversation.markdown.langText");
  return (
    LANGUAGE_LABELS[raw] ??
    (raw.length <= 4 ? raw.toUpperCase() : raw)
  );
}

function extractNodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractNodeText).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return "";
}

function isPlainTextNode(node: ReactNode): boolean {
  if (
    node === null ||
    node === undefined ||
    typeof node === "boolean" ||
    typeof node === "string" ||
    typeof node === "number"
  ) {
    return true;
  }
  if (Array.isArray(node)) {
    return node.every(isPlainTextNode);
  }
  return false;
}

function countLines(text: string): number {
  const normalized = text.replace(/\n$/, "");
  if (!normalized) return 0;
  return normalized.split("\n").length;
}

export function MarkdownTextBlock({
  children,
  copyable = true,
}: {
  children?: ReactNode;
  copyable?: boolean;
}) {
  useLocale();
  const content = useRef<HTMLPreElement>(null);
  const [status, setStatus] = useState<"idle" | "copying" | "copied" | "error">(
    "idle",
  );
  const [collapsed, setCollapsed] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const copying = useRef(false);
  const lifetime = useRef(0);
  const previousText = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const rawLanguage = useMemo(
    () => extractRawCodeLanguage(children),
    [children],
  );
  const languageLabel = useMemo(
    () => formatLanguageLabel(rawLanguage),
    [rawLanguage],
  );
  const renderedText = useMemo(() => extractNodeText(children), [children]);
  const lineCount = useMemo(() => countLines(renderedText), [renderedText]);
  const collapsible = copyable && lineCount >= 24;
  const htmlPreviewable = useMemo(
    () => copyable && isPreviewableHtmlBlock(renderedText, rawLanguage),
    [copyable, renderedText, rawLanguage],
  );
  const canRunPreview =
    htmlPreviewable && renderedText.length <= maxHtmlPreviewLength;

  const codeClassName = isValidElement<{ className?: unknown }>(children) &&
    typeof children.props.className === "string"
    ? children.props.className
    : undefined;

  const canHighlight = useMemo(() => {
    if (!rawLanguage) return false;
    if (isValidElement<{ children?: ReactNode }>(children) && children.type === "code") {
      return isPlainTextNode(children.props.children);
    }
    return false;
  }, [children, rawLanguage]);

  const highlightedTokens = useMemo(() => {
    if (!canHighlight) return null;
    const tokens = highlightCode(renderedText, rawLanguage);
    if (tokens.length <= 1 && tokens[0]?.kind === "plain") return null;
    return tokens;
  }, [canHighlight, renderedText, rawLanguage]);

  useEffect(() => {
    const text = content.current?.textContent ?? null;
    if (text !== previousText.current) {
      previousText.current = text;
      lifetime.current++;
      copying.current = false;
      clearTimeout(timer.current);
      setStatus("idle");
    }
  }, [children]);

  useEffect(
    () => () => {
      lifetime.current++;
      clearTimeout(timer.current);
    },
    [],
  );

  async function handleCopy() {
    if (copying.current) return;
    const text = content.current?.textContent;
    if (text === undefined || text === null) return;
    const current = lifetime.current;
    copying.current = true;
    clearTimeout(timer.current);
    setStatus("copying");
    try {
      await copyText(text);
      if (current !== lifetime.current) return;
      setStatus("copied");
      timer.current = setTimeout(() => {
        if (current === lifetime.current) setStatus("idle");
      }, 2000);
    } catch {
      if (current === lifetime.current) setStatus("error");
    } finally {
      if (current === lifetime.current) copying.current = false;
    }
  }

  const copyLabel =
    status === "copied"
      ? t("conversation.markdown.copied")
      : status === "error"
        ? t("conversation.markdown.retry")
        : t("conversation.markdown.copy");
  const footerCopyLabel =
    status === "copied"
      ? t("conversation.markdown.copiedCode")
      : status === "error"
        ? t("conversation.markdown.copyFailedRetry")
        : t("conversation.markdown.copyCode");
  const statusAnnouncement =
    status === "copied"
      ? t("conversation.markdown.copied")
      : status === "error"
        ? t("conversation.markdown.copyFailedAnnouncement")
        : "";

  return (
    <div
      className="markdown-code-block"
      data-copyable={copyable || undefined}
      data-collapsed={collapsible && collapsed ? "true" : undefined}
    >
      {copyable && (
        <div className="markdown-code-header">
          <div className="markdown-code-meta">
            <span className="markdown-code-lang">{languageLabel}</span>
            {lineCount >= 10 && (
              <span className="markdown-code-lines">
                {t("conversation.markdown.lineCount", { count: lineCount })}
              </span>
            )}
          </div>
          <div className="markdown-code-actions">
            {htmlPreviewable && (
              <>
                {canRunPreview && (
                  <Button
                    variant="ghost"
                    size="xs"
                    type="button"
                    className="markdown-code-preview"
                    onClick={() => setPreviewOpen(true)}
                  >
                    <Play size={13} aria-hidden="true" />
                    <span>{t("conversation.markdown.preview")}</span>
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  className="markdown-code-download"
                  aria-label={t("conversation.markdown.downloadHtml")}
                  onClick={() => triggerHtmlDownload(renderedText)}
                >
                  <Download size={13} aria-hidden="true" />
                  <span>{t("conversation.markdown.download")}</span>
                </Button>
              </>
            )}
            {collapsible && (
              <Button
                unstyled
                type="button"
                className="markdown-code-toggle"
                aria-expanded={!collapsed}
                onClick={() => setCollapsed((current) => !current)}
              >
                {collapsed ? (
                  <ChevronDown size={14} aria-hidden="true" />
                ) : (
                  <ChevronUp size={14} aria-hidden="true" />
                )}
                <span>
                  {collapsed
                    ? t("conversation.markdown.expand")
                    : t("conversation.markdown.collapse")}
                </span>
              </Button>
            )}
            <Button
              unstyled
              type="button"
              className="markdown-code-copy"
              data-state={status}
              onClick={handleCopy}
            >
              {status === "copied" ? (
                <Check size={14} aria-hidden="true" />
              ) : status === "error" ? (
                <CircleAlert size={14} aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              <span>{copyLabel}</span>
            </Button>
            <span className="visually-hidden" role="status">
              {statusAnnouncement}
            </span>
          </div>
        </div>
      )}
      <pre ref={content}>
        {highlightedTokens ? (
          <code className={codeClassName}>
            {highlightedTokens.map((tok, index) =>
              tok.kind === "plain" ? (
                tok.text
              ) : (
                <span key={index} className={`tok-${tok.kind}`}>
                  {tok.text}
                </span>
              ),
            )}
          </code>
        ) : (
          children
        )}
      </pre>
      {copyable && collapsible && !collapsed && (
        <div className="markdown-code-footer">
          {canRunPreview && (
            <Button
              variant="ghost"
              size="xs"
              type="button"
              className="markdown-code-footer-preview"
              onClick={() => setPreviewOpen(true)}
            >
              <Play size={13} aria-hidden="true" />
              <span>{t("conversation.markdown.runPreview")}</span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="xs"
            type="button"
            className="markdown-code-footer-copy"
            data-state={status}
            onClick={handleCopy}
          >
            {status === "copied" ? (
              <Check size={13} aria-hidden="true" />
            ) : status === "error" ? (
              <CircleAlert size={13} aria-hidden="true" />
            ) : (
              <Copy size={13} aria-hidden="true" />
            )}
            <span>{footerCopyLabel}</span>
          </Button>
        </div>
      )}
      {collapsible && collapsed && (
        <div className="markdown-code-collapsed-bar">
          <Button
            unstyled
            type="button"
            className="markdown-code-expand-button"
            onClick={() => setCollapsed(false)}
          >
            {t("conversation.markdown.expandAllLines", { count: lineCount })}
          </Button>
        </div>
      )}
      {canRunPreview && previewOpen && (
        <HtmlPreviewDialog
          open={previewOpen}
          html={renderedText}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </div>
  );
}
