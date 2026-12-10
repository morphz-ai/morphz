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
} from "lucide-react";
import { copyText } from "./clipboard-text.js";
import { Button } from "./components/ui/index.js";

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
  text: "文本",
  txt: "文本",
  plaintext: "文本",
};

function extractCodeLanguage(children: ReactNode): string {
  if (isValidElement<{ className?: unknown }>(children)) {
    const cls =
      typeof children.props.className === "string"
        ? children.props.className
        : "";
    const match = /language-([^\s]+)/i.exec(cls);
    if (match?.[1]) {
      const raw = match[1].toLowerCase();
      return (
        LANGUAGE_LABELS[raw] ??
        (raw.length <= 4 ? raw.toUpperCase() : match[1])
      );
    }
  }
  return "代码";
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
  const content = useRef<HTMLPreElement>(null);
  const [status, setStatus] = useState<"idle" | "copying" | "copied" | "error">(
    "idle",
  );
  const [collapsed, setCollapsed] = useState(false);
  const copying = useRef(false);
  const lifetime = useRef(0);
  const previousText = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const languageLabel = useMemo(
    () => extractCodeLanguage(children),
    [children],
  );
  const renderedText = useMemo(() => extractNodeText(children), [children]);
  const lineCount = useMemo(() => countLines(renderedText), [renderedText]);
  const collapsible = copyable && lineCount >= 24;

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

  const copyLabel =
    status === "copied" ? "已复制" : status === "error" ? "重试" : "复制";
  const statusAnnouncement =
    status === "copied"
      ? "已复制"
      : status === "error"
        ? "复制失败，请点击重试"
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
              <span className="markdown-code-lines">{lineCount} 行</span>
            )}
          </div>
          <div className="markdown-code-actions">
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
                <span>{collapsed ? "展开" : "收起"}</span>
              </Button>
            )}
            <Button
              unstyled
              type="button"
              className="markdown-code-copy"
              data-state={status}
              onClick={async () => {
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
              }}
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
      <pre ref={content}>{children}</pre>
      {collapsible && collapsed && (
        <div className="markdown-code-collapsed-bar">
          <Button
            unstyled
            type="button"
            className="markdown-code-expand-button"
            onClick={() => setCollapsed(false)}
          >
            展开全部 {lineCount} 行
          </Button>
        </div>
      )}
    </div>
  );
}
