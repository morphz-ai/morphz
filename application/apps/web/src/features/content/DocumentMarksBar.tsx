import { useEffect, useState } from "react";
import { BookOpen, Check, Highlighter, Plus, RotateCcw, Trash2, X } from "lucide-react";
import type { ReadingMark } from "../../../../../packages/core/src/reader.js";
import type { MarkColor } from "./useDocumentMarks.js";
import {
  Button,
  FieldError,
  Input,
} from "../../components/ui/index.js";

const COLOR_OPTIONS: Array<{ value: MarkColor; label: string }> = [
  { value: "yellow", label: "琥珀黄" },
  { value: "green", label: "薄荷绿" },
  { value: "blue", label: "晴空蓝" },
  { value: "pink", label: "珊瑚粉" },
];

/** Unified personal highlights & notes bar backed by Reader marks. */
export function DocumentMarksBar({
  pendingQuote,
  marks,
  loading,
  busy,
  error,
  undoMark,
  online,
  onAdd,
  onUpdate,
  onRemove,
  onRestoreUndo,
  onCancelPending,
  onOpenReader,
  onJumpToMark,
}: {
  pendingQuote: string | null;
  marks: ReadingMark[];
  loading: boolean;
  busy: boolean;
  error: string;
  undoMark: { id: string; revision: number; quote: string } | null;
  online: boolean;
  onAdd(quote: string, color: MarkColor, note: string): Promise<ReadingMark | null>;
  onUpdate(mark: ReadingMark, color: MarkColor, note: string): Promise<void>;
  onRemove(mark: ReadingMark): Promise<void>;
  onRestoreUndo(): Promise<void>;
  onCancelPending(): void;
  onOpenReader?: () => void;
  onJumpToMark?: (markId: string) => void;
}) {
  const [newColor, setNewColor] = useState<MarkColor>("yellow");
  const [newNote, setNewNote] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingNote, setEditingNote] = useState("");
  const [editingColor, setEditingColor] = useState<MarkColor>("yellow");
  const [expanded, setExpanded] = useState(true);

  useEffect(() => {
    if (pendingQuote) {
      setNewNote("");
      setExpanded(true);
    }
  }, [pendingQuote]);

  if (!pendingQuote && !marks.length && !undoMark && !error && !loading) {
    return null;
  }
  if (!pendingQuote && !marks.length && !undoMark && !error && loading) {
    return null;
  }

  async function submitNew() {
    if (!pendingQuote || busy || !online) return;
    try {
      await onAdd(pendingQuote, newColor, newNote);
      setNewNote("");
      onCancelPending();
    } catch {
      // Error surfaced via `error` prop.
    }
  }

  return (
    <section
      className="doc-marks-bar"
      role="region"
      aria-label="高亮与笔记"
    >
      <div className="doc-marks-header">
        <div className="doc-marks-title">
          <Highlighter size={14} aria-hidden="true" />
          <span>高亮与笔记</span>
          {marks.length > 0 && (
            <span className="doc-marks-count">{marks.length}</span>
          )}
        </div>
        <div className="doc-marks-header-actions">
          {undoMark && (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={busy}
              onClick={() => void onRestoreUndo()}
            >
              <RotateCcw size={12} aria-hidden="true" />
              撤销删除高亮
            </Button>
          )}
          {onOpenReader && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onOpenReader}
            >
              <BookOpen size={12} aria-hidden="true" />
              阅读模式查看
            </Button>
          )}
          {marks.length > 0 && !pendingQuote && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? "收起" : "展开"}
            </Button>
          )}
        </div>
      </div>

      {error && <FieldError>{error}</FieldError>}

      {pendingQuote && (
        <div className="doc-mark-composer">
          <p className="doc-mark-quote-preview">
            <mark className="doc-mark-quote" data-color={newColor}>
              {pendingQuote}
            </mark>
          </p>
          <div className="doc-mark-color-row" role="group" aria-label="选择高亮颜色">
            {COLOR_OPTIONS.map((c) => (
              <Button
                key={c.value}
                type="button"
                variant={newColor === c.value ? "secondary" : "ghost"}
                size="xs"
                aria-pressed={newColor === c.value}
                onClick={() => setNewColor(c.value)}
              >
                <span className="doc-mark-swatch" data-color={c.value} aria-hidden="true" />
                {c.label}
              </Button>
            ))}
          </div>
          <div className="doc-mark-note-input-row">
            <Input
              aria-label="高亮笔记内容"
              placeholder="补充随手笔记（留空则仅保留高亮）…"
              value={newNote}
              disabled={busy}
              onChange={(e) => setNewNote(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault();
                  void submitNew();
                }
              }}
            />
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={busy}
              onClick={onCancelPending}
            >
              <X size={13} aria-hidden="true" />
              取消
            </Button>
            <Button
              type="button"
              variant="primary"
              size="xs"
              disabled={busy || !online}
              onClick={() => void submitNew()}
            >
              <Plus size={13} aria-hidden="true" />
              {busy ? "保存中…" : "保存高亮"}
            </Button>
          </div>
        </div>
      )}

      {expanded && marks.length > 0 && (
        <ul className="doc-marks-list">
          {marks.map((mark) => {
            const isEditing = editingId === mark.id;
            return (
              <li key={mark.id} className="doc-mark-item">
                <div className="doc-mark-item-main">
                  <mark
                    className="doc-mark-quote"
                    data-color={isEditing ? editingColor : mark.color}
                    onClick={
                      onJumpToMark
                        ? () => onJumpToMark(mark.id)
                        : undefined
                    }
                    style={onJumpToMark ? { cursor: "pointer" } : undefined}
                    title={onJumpToMark ? "点击定位到正文高亮处" : undefined}
                  >
                    {mark.quote}
                  </mark>
                  {isEditing ? (
                    <div className="doc-mark-edit-box">
                      <div className="doc-mark-color-row" role="group" aria-label="修改高亮颜色">
                        {COLOR_OPTIONS.map((c) => (
                          <Button
                            key={c.value}
                            type="button"
                            variant={editingColor === c.value ? "secondary" : "ghost"}
                            size="xs"
                            aria-pressed={editingColor === c.value}
                            onClick={() => setEditingColor(c.value)}
                          >
                            <span className="doc-mark-swatch" data-color={c.value} aria-hidden="true" />
                            {c.label}
                          </Button>
                        ))}
                      </div>
                      <div className="doc-mark-note-input-row">
                        <Input
                          aria-label="编辑笔记"
                          value={editingNote}
                          disabled={busy}
                          onChange={(e) => setEditingNote(e.target.value)}
                          onKeyDown={(e) => {
                            if (
                              e.key === "Enter" &&
                              !e.nativeEvent.isComposing &&
                              e.keyCode !== 229
                            ) {
                              e.preventDefault();
                              void onUpdate(mark, editingColor, editingNote).then(() =>
                                setEditingId(null),
                              );
                            }
                          }}
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={busy}
                          onClick={() => setEditingId(null)}
                        >
                          取消
                        </Button>
                        <Button
                          type="button"
                          variant="primary"
                          size="xs"
                          disabled={busy || !online}
                          onClick={() =>
                            void onUpdate(mark, editingColor, editingNote).then(() =>
                              setEditingId(null),
                            )
                          }
                        >
                          <Check size={12} aria-hidden="true" />
                          保存
                        </Button>
                      </div>
                    </div>
                  ) : (
                    mark.note && <p className="doc-mark-note-text">{mark.note}</p>
                  )}
                </div>
                {!isEditing && (
                  <div className="doc-mark-item-actions">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      aria-label="编辑高亮笔记"
                      disabled={busy || !online}
                      onClick={() => {
                        setEditingId(mark.id);
                        setEditingNote(mark.note);
                        setEditingColor(mark.color);
                      }}
                    >
                      编辑
                    </Button>
                    <Button
                      type="button"
                      variant="destructive-ghost"
                      size="xs"
                      aria-label="删除高亮笔记"
                      disabled={busy || !online}
                      onClick={() => void onRemove(mark)}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
