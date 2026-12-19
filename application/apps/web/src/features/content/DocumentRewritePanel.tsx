import { useEffect, useState } from "react";
import { Check, CornerDownLeft, Sparkles, X } from "lucide-react";
import { computeLineDiff } from "../../conflict-diff.js";
import {
  Button,
  FieldError,
  Input,
  Textarea,
} from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";

function getRewritePresets(): string[] {
  return [
    t("library.rewrite.presetPolish"),
    t("library.rewrite.presetSummarize"),
    t("library.rewrite.presetExpand"),
    t("library.rewrite.presetProofread"),
  ];
}

export type RewriteApplyMode = "replace" | "insert-after";

/** Replace or insert below an exact selected substring in the document markdown. */
export function applySelectionRewrite(
  markdown: string,
  selection: string,
  replacement: string,
  mode: RewriteApplyMode,
): string | null {
  const index = markdown.indexOf(selection);
  if (index >= 0) {
    if (mode === "replace") {
      return (
        markdown.slice(0, index) +
        replacement +
        markdown.slice(index + selection.length)
      );
    }
    const afterIndex = index + selection.length;
    const prefix = markdown.slice(0, afterIndex);
    const suffix = markdown.slice(afterIndex);
    const leadingBreak = prefix.endsWith("\n") ? "\n" : "\n\n";
    const trailingBreak = suffix.startsWith("\n\n")
      ? ""
      : suffix.startsWith("\n")
        ? "\n"
        : suffix
          ? "\n\n"
          : "";
    return `${prefix}${leadingBreak}${replacement}${trailingBreak}${suffix}`;
  }
  if (mode === "insert-after") {
    const trimmed = markdown.trimEnd();
    return trimmed ? `${trimmed}\n\n${replacement}` : replacement;
  }
  return null;
}

/** Local Canvas-style partial rewrite and line-diff comparison card. */
export function DocumentRewritePanel({
  selection,
  markdown,
  saving,
  online,
  onAskAgent,
  onApply,
  onClose,
}: {
  selection: string;
  markdown: string;
  saving: boolean;
  online: boolean;
  onAskAgent(instruction: string, quote: string): void;
  onApply(nextMarkdown: string, mode: RewriteApplyMode): Promise<void>;
  onClose(): void;
}) {
  useLocale();
  const rewritePresets = getRewritePresets();
  const [instruction, setInstruction] = useState("");
  const [candidate, setCandidate] = useState(selection);
  const [error, setError] = useState("");

  useEffect(() => {
    setCandidate(selection);
    setInstruction("");
    setError("");
  }, [selection]);

  const diffLines = computeLineDiff(selection, candidate).lines;
  const canReplace = markdown.includes(selection);

  async function commit(mode: RewriteApplyMode) {
    if (saving || !candidate.trim()) return;
    setError("");
    const nextMarkdown = applySelectionRewrite(
      markdown,
      selection,
      candidate,
      mode,
    );
    if (nextMarkdown === null) {
      setError(t("library.rewrite.exactNotFound"));
      return;
    }
    try {
      await onApply(nextMarkdown, mode);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("library.rewrite.applyFailed"));
    }
  }

  return (
    <section
      className="doc-rewrite-panel"
      role="region"
      aria-label={t("library.rewrite.regionAria")}
    >
      <div className="doc-rewrite-header">
        <div className="doc-rewrite-title">
          <Sparkles size={15} aria-hidden="true" />
          <span>{t("library.rewrite.title")}</span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label={t("library.rewrite.closeAria")}
          disabled={saving}
          onClick={onClose}
        >
          <X size={14} aria-hidden="true" />
          {t("library.rewrite.discard")}
        </Button>
      </div>

      <blockquote className="doc-rewrite-source" title={selection}>
        {selection}
      </blockquote>

      <div className="doc-rewrite-presets" role="group" aria-label={t("library.rewrite.presetsAria")}>
        {rewritePresets.map((preset) => (
          <Button
            key={preset}
            type="button"
            variant="secondary"
            size="xs"
            disabled={saving}
            onClick={() => setInstruction(preset)}
          >
            {preset}
          </Button>
        ))}
      </div>

      <div className="doc-rewrite-ask-row">
        <Input
          aria-label={t("library.rewrite.instructionAria")}
          placeholder={t("library.rewrite.instructionPlaceholder")}
          value={instruction}
          disabled={saving}
          onChange={(e) => setInstruction(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.nativeEvent.isComposing &&
              e.keyCode !== 229
            ) {
              e.preventDefault();
              onAskAgent(
                instruction.trim() || t("library.rewrite.defaultInstruction"),
                selection,
              );
            }
          }}
        />
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={saving}
          onClick={() =>
            onAskAgent(
              instruction.trim() || t("library.rewrite.defaultInstruction"),
              selection,
            )
          }
        >
          {t("library.rewrite.askAgent")}
        </Button>
      </div>

      <label className="field doc-rewrite-candidate-field">
        <span>{t("library.rewrite.candidateLabel")}</span>
        <Textarea
          aria-label={t("library.rewrite.candidateAria")}
          className="doc-rewrite-candidate"
          rows={4}
          disabled={saving}
          value={candidate}
          onChange={(e) => {
            setCandidate(e.target.value);
            if (error) setError("");
          }}
        />
      </label>

      {candidate !== selection && (
        <div
          className="conflict-diff doc-rewrite-diff"
          role="region"
          aria-label={t("library.rewrite.diffAria")}
        >
          {diffLines.map((line, idx) => (
            <div
              key={`${line.kind}-${idx}`}
              className={`conflict-diff-line ${line.kind}`}
            >
              <span aria-hidden="true">
                {line.kind === "added"
                  ? "+ "
                  : line.kind === "removed"
                    ? "- "
                    : "  "}
              </span>
              <span>{line.text || " "}</span>
            </div>
          ))}
        </div>
      )}

      {error && <FieldError>{error}</FieldError>}

      <div className="doc-rewrite-footer">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={saving || !online || !candidate.trim()}
          onClick={() => void commit("insert-after")}
        >
          <CornerDownLeft size={14} aria-hidden="true" />
          {t("library.rewrite.insertBelow")}
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={saving || !online || !candidate.trim() || !canReplace}
          title={
            canReplace ? undefined : t("library.rewrite.replaceDisabledTitle")
          }
          onClick={() => void commit("replace")}
        >
          <Check size={14} aria-hidden="true" />
          {saving ? t("library.common.saving") : t("library.rewrite.replaceOriginal")}
        </Button>
      </div>
    </section>
  );
}
