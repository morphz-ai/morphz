import { Wrench } from "lucide-react";
import { computeLineDiff } from "../../conflict-diff.js";
import { highlightCode } from "../../code-highlight.js";
import type { LiveMessage } from "../../../../../packages/core/src/live-conversation.js";
import { Button } from "../../components/ui/index.js";
import { MarkdownTextBlock } from "../../MarkdownTextBlock.js";
import { useTextQuotes } from "../../TextQuotes.js";
import { t, useLocale } from "../../i18n/index.js";
import { commandExit, type requestedEdits } from "./code-timeline.js";

type Tool = NonNullable<LiveMessage["tool"]>;

function record(raw?: string): Record<string, unknown> | undefined {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed;
  } catch {
    // A streaming or clipped payload must still be readable verbatim.
  }
}

function language(path: unknown) {
  const ext =
    typeof path === "string" ? path.split(".").pop()?.toLowerCase() : "";
  return ext && /^[a-z0-9]{1,12}$/.test(ext) ? ext : "text";
}

function Block({ text, lang = "text" }: { text: string; lang?: string }) {
  return (
    <MarkdownTextBlock>
      <code className={`language-${lang}`}>{text}</code>
    </MarkdownTextBlock>
  );
}

function InlineTokens({ text, lang }: { text: string; lang: string }) {
  const tokens = highlightCode(text, lang);
  if (!text) return <span>{" "}</span>;
  return (
    <>
      {tokens.map((tok, i) => (
        <span key={i} className={tok.kind === "plain" ? undefined : `tok-${tok.kind}`}>
          {tok.text}
        </span>
      ))}
    </>
  );
}

export function EditPreview({
  edit,
  args,
}: {
  edit: ReturnType<typeof requestedEdits>[number];
  args?: string;
}) {
  useLocale();
  const lang = language(record(args)?.path);
  const diff =
    edit.before !== null
      ? computeLineDiff(edit.before, edit.after)
      : null;

  return (
    <div className="code-changes">
      {diff && (
        <div className="code-inline-diff" aria-label={t("code.payload.lineDiffAria")}>
          <div className="code-inline-diff-summary">
            <span>{t("code.payload.lineDiffTitle")}</span>
            <span>+{diff.added} / -{diff.removed}</span>
          </div>
          <div className="code-inline-diff-lines">
            {diff.lines.slice(0, 60).map((line, idx) => (
              <div
                key={idx}
                className={
                  line.kind === "added"
                    ? "code-inline-diff-row is-added"
                    : line.kind === "removed"
                      ? "code-inline-diff-row is-removed"
                      : "code-inline-diff-row"
                }
              >
                <span className="code-diff-sign">
                  {line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}
                </span>
                <code>
                  <InlineTokens text={line.text} lang={lang} />
                </code>
              </div>
            ))}
          </div>
        </div>
      )}
      {edit.before !== null && (
        <div className="code-before">
          <span>{t("code.payload.beforeTitle")}</span>
          <div aria-label={t("code.payload.beforeAria")}>
            <Block lang={lang} text={edit.before} />
          </div>
        </div>
      )}
      <div className="code-after">
        <span>{t("code.payload.afterTitle")}</span>
        <div aria-label={t("code.payload.afterAria")}>
          {edit.after ? (
            <Block lang={lang} text={edit.after} />
          ) : edit.before === null ? (
            t("code.payload.emptyFile")
          ) : (
            t("code.payload.deleted")
          )}
        </div>
      </div>
    </div>
  );
}

function Payload({
  title,
  raw,
  open,
}: {
  title: string;
  raw: string;
  open: boolean;
}) {
  useLocale();
  let pretty: string | undefined;
  if (/^\s*[{[]/.test(raw) && raw.length <= 100_000) {
    try {
      pretty = JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      /* Incomplete JSON: use the original text. */
    }
  }
  return (
    <details open={open}>
      <summary>{title}</summary>
      {pretty && pretty !== raw ? (
        <>
          <Block lang="json" text={pretty} />
          <details>
            <summary>{t("code.payload.rawText")}</summary>
            <Block text={raw} />
          </details>
        </>
      ) : (
        <Block
          lang={pretty ? "json" : "text"}
          text={raw || t("code.payload.noTextOutput")}
        />
      )}
    </details>
  );
}

export function CodePayload({
  tool,
  hasPreview,
  projectId,
  exitCode,
}: {
  tool: Tool;
  hasPreview: boolean;
  projectId?: string;
  exitCode?: number | null;
}) {
  useLocale();
  const textQuotes = useTextQuotes();
  const args = record(tool.arguments);
  const result = record(tool.result);
  const shell = ["exec", "exec_command", "exec/background"].includes(tool.name);
  const command =
    shell && typeof args?.command === "string" ? args.command : undefined;
  const output =
    shell && typeof result?.output === "string" ? result.output : undefined;
  const source =
    tool.name === "read" && typeof result?.content === "string"
      ? result.content
      : undefined;
  const effectiveExit =
    exitCode !== null && exitCode !== undefined ? exitCode : commandExit(tool);
  const commandFailed =
    shell && effectiveExit !== undefined && effectiveExit !== 0;

  return (
    <>
      {command && <Block lang="sh" text={command} />}
      {output !== undefined &&
        (output ? <Block text={output} /> : <p>{t("code.payload.noTextOutput")}</p>)}
      {commandFailed && textQuotes && projectId && (
        <div className="code-command-fix">
          <Button
            variant="secondary"
            size="xs"
            type="button"
            onClick={(event) => {
              const snippet = (output ?? tool.result ?? "").slice(0, 1200);
              const rect = event.currentTarget.getBoundingClientRect();
              textQuotes.comment({
                quote: {
                  id: crypto.randomUUID(),
                  source: {
                    kind: "surface",
                    projectId,
                    title: t("code.payload.failedCommandTitle", {
                      exitCode: effectiveExit,
                    }),
                  },
                  text: t("code.payload.failedCommandQuote", {
                    command: command ?? tool.name,
                    exitCode: effectiveExit,
                    snippet,
                  }),
                  comment: "",
                },
                point: { x: rect.left, y: rect.bottom },
              });
            }}
          >
            <Wrench size={12} aria-hidden="true" />
            <span>{t("code.payload.askAgentFix")}</span>
          </Button>
        </div>
      )}
      {source !== undefined && (
        <Block lang={language(args?.path)} text={source} />
      )}
      {tool.arguments && (
        <Payload
          title={t("code.payload.arguments")}
          raw={tool.arguments}
          open={!hasPreview && !command && source === undefined}
        />
      )}
      {tool.result !== undefined && (
        <Payload
          title={t("code.payload.result")}
          raw={tool.result}
          open={output === undefined && source === undefined}
        />
      )}
    </>
  );
}
