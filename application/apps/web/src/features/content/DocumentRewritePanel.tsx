import { useEffect, useState } from "react";
import { Check, CornerDownLeft, Sparkles, X } from "lucide-react";
import { computeLineDiff } from "../../conflict-diff.js";
import {
  Button,
  FieldError,
  Input,
  Textarea,
} from "../../components/ui/index.js";

const REWRITE_PRESETS = [
  "润色表达，更清晰自然",
  "精简提炼为要点",
  "扩写细节并补充示例",
  "检查错别字与语病",
] as const;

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
      setError("原选段在 Markdown 源码中未找到精确对应位置，可改用「插入下方」或交由智能体全文改写。");
      return;
    }
    try {
      await onApply(nextMarkdown, mode);
    } catch (e) {
      setError(e instanceof Error ? e.message : "应用局部修改失败。");
    }
  }

  return (
    <section
      className="doc-rewrite-panel"
      role="region"
      aria-label="局部改写协作"
    >
      <div className="doc-rewrite-header">
        <div className="doc-rewrite-title">
          <Sparkles size={15} aria-hidden="true" />
          <span>局部改写</span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label="关闭局部改写"
          disabled={saving}
          onClick={onClose}
        >
          <X size={14} aria-hidden="true" />
          放弃
        </Button>
      </div>

      <blockquote className="doc-rewrite-source" title={selection}>
        {selection}
      </blockquote>

      <div className="doc-rewrite-presets" role="group" aria-label="改写快捷指令">
        {REWRITE_PRESETS.map((preset) => (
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
          aria-label="改写要求"
          placeholder="输入对这段文字的改写要求，交由智能体协助…"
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
              onAskAgent(instruction.trim() || "请帮我润色改写这段文字", selection);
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
              instruction.trim() || "请帮我润色改写这段文字",
              selection,
            )
          }
        >
          交由智能体改写
        </Button>
      </div>

      <label className="field doc-rewrite-candidate-field">
        <span>对照编辑与替换文本</span>
        <Textarea
          aria-label="改写候选文本"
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
          aria-label="局部改写差异对照"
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
          插入下方
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={saving || !online || !candidate.trim() || !canReplace}
          title={
            canReplace ? undefined : "原选段未在源码精确匹配，可使用插入下方"
          }
          onClick={() => void commit("replace")}
        >
          <Check size={14} aria-hidden="true" />
          {saving ? "保存中…" : "替换原文"}
        </Button>
      </div>
    </section>
  );
}
