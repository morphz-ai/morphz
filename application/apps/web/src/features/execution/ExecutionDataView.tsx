import { useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import type { ExecutionSnapshot } from "../../../../../packages/core/src/execution.js";
import {
  executionJSON,
  executionFieldLabel,
  executionReferenceField,
  type ExecutionJSON,
} from "./execution-json.js";
import { copyText } from "../../clipboard-text.js";
import { Button } from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";

function LazyDetails({
  label,
  count,
  initialOpen = false,
  children,
}: {
  label: string;
  count?: number;
  initialOpen?: boolean;
  children: ReactNode;
}) {
  useLocale();
  const [open, setOpen] = useState(initialOpen);
  return (
    <details
      className="execution-data-details"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        {label}
        {count !== undefined && (
          <small>{t("execution.data.count", { count })}</small>
        )}
      </summary>
      {open && children}
    </details>
  );
}

function Scalar({
  node,
}: {
  node: Extract<ExecutionJSON, { kind: "string" | "literal" }>;
}) {
  useLocale();
  return node.kind === "string" ? (
    <pre className="execution-value-text">
      {node.value || t("execution.data.emptyString")}
    </pre>
  ) : (
    <span className="execution-value-scalar">
      {node.value === "true"
        ? t("execution.data.true")
        : node.value === "false"
          ? t("execution.data.false")
          : node.value === "null"
            ? t("execution.data.null")
            : node.value}
    </span>
  );
}
function Fields({
  entries,
  depth,
}: {
  entries: { key: string; value: ExecutionJSON }[];
  depth: number;
}) {
  useLocale();
  return (
    <dl className="execution-data-fields">
      {entries.slice(0, 16).map(({ key, value }, at) => {
        const block =
          value.kind === "object" ||
          value.kind === "array" ||
          (value.kind === "string" &&
            (value.value.length > 72 ||
              value.value.includes("\n") ||
              /^(body|text|note|message|error|warning|description|explanation|stdout|stderr)$/.test(
                key,
              )));
        return (
          <div
            className="execution-data-field"
            data-block={block || undefined}
            data-field={key}
            key={at}
          >
            <dt title={key}>{executionFieldLabel(key)}</dt>
            <dd>
              <Value node={value} depth={depth} />
            </dd>
          </div>
        );
      })}
      {entries.length > 16 && (
        <div className="execution-data-field" data-block="true">
          <dd>
            <LazyDetails
              label={t("execution.data.moreFields")}
              count={entries.length - 16}
            >
              <Fields entries={entries.slice(16)} depth={depth} />
            </LazyDetails>
          </dd>
        </div>
      )}
    </dl>
  );
}
function Value({ node, depth = 0 }: { node: ExecutionJSON; depth?: number }) {
  useLocale();
  if (node.kind === "string" || node.kind === "literal")
    return <Scalar node={node} />;
  if (node.kind === "object") {
    if (!node.entries.length)
      return (
        <span className="execution-value-empty">
          {t("execution.data.emptyObject")}
        </span>
      );
    return (
      <LazyDetails
        label={t("execution.data.fields")}
        count={node.entries.length}
        initialOpen={depth === 0 && node.entries.length <= 6}
      >
        <Fields entries={node.entries} depth={depth + 1} />
      </LazyDetails>
    );
  }
  if (!node.items.length)
    return (
      <span className="execution-value-empty">
        {t("execution.data.emptyArray")}
      </span>
    );
  return (
    <LazyDetails label={t("execution.data.array")} count={node.items.length}>
      <ArrayItems items={node.items} depth={depth + 1} />
    </LazyDetails>
  );
}
function ArrayItems({
  items,
  depth,
  start = 1,
}: {
  items: ExecutionJSON[];
  depth: number;
  start?: number;
}) {
  useLocale();
  return (
    <>
      <ol className="execution-data-list" start={start}>
        {items.slice(0, 16).map((node, at) => (
          <li key={at}>
            <Value node={node} depth={depth} />
          </li>
        ))}
      </ol>
      {items.length > 16 && (
        <LazyDetails
          label={t("execution.data.moreItems")}
          count={items.length - 16}
        >
          <ArrayItems
            items={items.slice(16)}
            depth={depth}
            start={start + 16}
          />
        </LazyDetails>
      )}
    </>
  );
}

/** Local display state only. Never reads another receipt, navigates from data,
 * sends commands, derives success, or decodes arbitrary JSON-looking strings. */
export function ExecutionDataView({
  text,
  label,
  truncated = false,
  emptyText,
}: {
  text: string;
  label: string;
  truncated?: boolean;
  emptyText?: string;
}) {
  useLocale();
  const resolvedEmptyText = emptyText ?? t("execution.dialog.emptyResult");
  const parsed = useMemo(
    () => executionJSON(text, truncated),
    [text, truncated],
  );
  const [raw, setRaw] = useState(false);
  const [copiedRaw, setCopiedRaw] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copyRawButton = text ? (
    <Button
      unstyled
      type="button"
      className="execution-data-copy"
      onClick={() => {
        void copyText(text).then(() => {
          setCopiedRaw(true);
          clearTimeout(copyTimer.current);
          copyTimer.current = setTimeout(() => setCopiedRaw(false), 1800);
        });
      }}
    >
      {copiedRaw ? (
        <Check size={12} aria-hidden="true" />
      ) : (
        <Copy size={12} aria-hidden="true" />
      )}
      <span>
        {copiedRaw
          ? t("execution.sidebar.copied")
          : t("execution.sidebar.copy")}
      </span>
    </Button>
  ) : null;
  const entries = parsed?.kind === "object" ? parsed.entries : undefined;
  const visible = entries?.filter(
    (entry) => !executionReferenceField(entry.key),
  );
  const references = entries?.filter((entry) =>
    executionReferenceField(entry.key),
  );
  const failed = entries?.some(
    (entry) =>
      entry.key === "ok" &&
      entry.value.kind === "literal" &&
      entry.value.value === "false",
  );
  return (
    <div
      className="execution-data-view"
      data-returned-false={failed || undefined}
    >
      {parsed ? (
        <div
          className="execution-data-modes"
          role="group"
          aria-label={t("execution.data.viewAriaLabel", { label })}
        >
          <Button
            unstyled
            type="button"
            aria-pressed={!raw}
            onClick={() => setRaw(false)}
          >
            {label}
          </Button>
          <Button
            unstyled
            type="button"
            aria-pressed={raw}
            onClick={() => setRaw(true)}
          >
            {t("execution.data.raw")}
          </Button>
          {copyRawButton}
        </div>
      ) : (
        <div className="execution-data-modes">
          <small className="execution-data-format">
            {t("execution.data.rawText")}
          </small>
          {copyRawButton}
        </div>
      )}
      {raw || !parsed ? (
        <pre className="execution-data-raw">{text || resolvedEmptyText}</pre>
      ) : (
        <div className="execution-data-readable">
          {entries ? (
            <>
              {visible!.length > 0 && <Fields entries={visible!} depth={0} />}
              {references!.length > 0 && (
                <LazyDetails label={t("execution.data.references")}>
                  <Fields entries={references!} depth={0} />
                </LazyDetails>
              )}
              {!entries.length && (
                <span className="execution-value-empty">
                  {t("execution.data.emptyObject")}
                </span>
              )}
            </>
          ) : (
            <Value node={parsed} />
          )}
        </div>
      )}
    </div>
  );
}

export function ExecutionRequestDetails({
  job,
}: {
  job: ExecutionSnapshot["jobs"][number];
}) {
  useLocale();
  const text = useMemo(
    () => JSON.stringify(job.request, null, 2) ?? "",
    [job.request],
  );
  return (
    <>
      <ExecutionDataView
        text={text}
        label={t("execution.sidebar.args")}
        emptyText={t("execution.data.noArgs")}
      />
      <LazyDetails label={t("execution.data.executionInfo")}>
        <dl className="execution-data-fields execution-data-identity">
          {[
            [t("execution.data.infoTool"), job.tool_name],
            [t("execution.data.infoTarget"), job.target_id],
            [t("execution.data.infoJobId"), job.id],
            [t("execution.data.infoThreadId"), job.thread_id],
            [t("execution.data.infoSessionId"), job.session_id],
            [t("execution.data.infoContextId"), job.context_id],
            [t("execution.data.infoResultEventId"), job.result_event_id],
            [t("execution.data.infoExitCode"), job.exit_code],
          ]
            .filter(([, value]) => value !== null && value !== undefined)
            .map(([label, value]) => (
              <div className="execution-data-field" key={label!}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
        </dl>
      </LazyDetails>
    </>
  );
}
