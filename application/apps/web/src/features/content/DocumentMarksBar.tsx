import { useEffect, useState } from "react";
import { BookOpen, Check, Highlighter, Plus, RotateCcw, Trash2, X } from "lucide-react";
import type { ReadingMark } from "../../../../../packages/core/src/reader.js";
import type { MarkColor } from "./useDocumentMarks.js";
import {
  Button,
  FieldError,
  Input,
} from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";

function getColorOptions(): Array<{ value: MarkColor; label: string }> {
  return [
    { value: "yellow", label: t("library.marks.colorYellow") },
    { value: "green", label: t("library.marks.colorGreen") },
    { value: "blue", label: t("library.marks.colorBlue") },
    { value: "pink", label: t("library.marks.colorPink") },
  ];
}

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
  useLocale();
  const colorOptions = getColorOptions();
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
      aria-label={t("library.marks.sectionTitle")}
    >
      <div className="doc-marks-header">
        <div className="doc-marks-title">
          <Highlighter size={14} aria-hidden="true" />
          <span>{t("library.marks.sectionTitle")}</span>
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
              {t("library.marks.undoRemove")}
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
              {t("library.marks.openInReader")}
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
              {expanded ? t("library.marks.collapse") : t("library.marks.expand")}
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
          <div className="doc-mark-color-row" role="group" aria-label={t("library.marks.chooseColor")}>
            {colorOptions.map((c) => (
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
              aria-label={t("library.marks.noteContentAria")}
              placeholder={t("library.marks.barPlaceholder")}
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
              {t("library.common.cancel")}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="xs"
              disabled={busy || !online}
              onClick={() => void submitNew()}
            >
              <Plus size={13} aria-hidden="true" />
              {busy ? t("library.common.saving") : t("library.marks.saveHighlight")}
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
                    title={onJumpToMark ? t("library.marks.jumpTitle") : undefined}
                  >
                    {mark.quote}
                  </mark>
                  {isEditing ? (
                    <div className="doc-mark-edit-box">
                      <div className="doc-mark-color-row" role="group" aria-label={t("library.marks.changeColor")}>
                        {colorOptions.map((c) => (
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
                          aria-label={t("library.marks.editNoteAria")}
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
                          {t("library.common.cancel")}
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
                          {t("library.common.save")}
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
                      aria-label={t("library.marks.popoverEditAria")}
                      disabled={busy || !online}
                      onClick={() => {
                        setEditingId(mark.id);
                        setEditingNote(mark.note);
                        setEditingColor(mark.color);
                      }}
                    >
                      {t("library.common.edit")}
                    </Button>
                    <Button
                      type="button"
                      variant="destructive-ghost"
                      size="xs"
                      aria-label={t("library.marks.deleteAria")}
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
