import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Trash2, X } from "lucide-react";
import {
  observeTextPopover,
  positionTextPopover,
} from "../../../../../packages/core/src/text-popover-layout.js";
import type { ReadingMark } from "../../../../../packages/core/src/reader.js";
import type { MarkColor } from "./useDocumentMarks.js";
import {
  Button,
  Input,
  PopoverSurface,
} from "../../components/ui/index.js";

const COLOR_OPTIONS: Array<{ value: MarkColor; label: string }> = [
  { value: "yellow", label: "琥珀黄" },
  { value: "green", label: "薄荷绿" },
  { value: "blue", label: "晴空蓝" },
  { value: "pink", label: "珊瑚粉" },
];

export type DocumentMarkPopoverTarget =
  | {
      mode: "create";
      quote: string;
      anchor: { x: number; y: number; rect?: DOMRect };
      onSave: (color: MarkColor, note: string) => Promise<void>;
    }
  | {
      mode: "edit";
      mark: ReadingMark;
      anchor: { x: number; y: number; rect?: DOMRect };
      onSave: (color: MarkColor, note: string) => Promise<void>;
      onRemove: () => Promise<void>;
    };

export function DocumentMarkPopover({
  target,
  busy,
  online,
  onClose,
}: {
  target: DocumentMarkPopoverTarget | null;
  busy: boolean;
  online: boolean;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const initialColor: MarkColor =
    target?.mode === "edit" ? target.mark.color : "yellow";
  const initialNote = target?.mode === "edit" ? target.mark.note : "";
  const [color, setColor] = useState<MarkColor>(initialColor);
  const [note, setNote] = useState(initialNote);

  useEffect(() => {
    if (!target) return;
    setColor(target.mode === "edit" ? target.mark.color : "yellow");
    setNote(target.mode === "edit" ? target.mark.note : "");
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [target]);

  useEffect(() => {
    if (!target) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!panelRef.current?.contains(event.target as Node)) {
        closeRef.current();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [target]);

  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!target || !el) return;
    return observeTextPopover(el, () => {
      void positionTextPopover(el, target.anchor, "bottom-start");
    });
  }, [target]);

  if (!target) return null;

  const quote =
    target.mode === "edit" ? target.mark.quote : target.quote;

  async function handleSave() {
    if (!target || busy || !online) return;
    await target.onSave(color, note);
    onClose();
  }

  return createPortal(
    <PopoverSurface
      ref={panelRef}
      className="doc-mark-popover"
      role="dialog"
      aria-label={target.mode === "edit" ? "编辑高亮笔记" : "添加高亮笔记"}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="doc-mark-popover-header">
        <span className="doc-mark-popover-title">
          {target.mode === "edit" ? "高亮与笔记" : "记录笔记"}
        </span>
        <div className="doc-mark-popover-header-tools">
          <div
            className="doc-mark-color-row"
            role="group"
            aria-label="选择高亮颜色"
          >
            {COLOR_OPTIONS.map((c) => (
              <Button
                key={c.value}
                type="button"
                variant="ghost"
                size="icon-xs"
                className="doc-mark-color-dot-btn rounded-full p-0"
                data-color={c.value}
                aria-label={c.label}
                title={c.label}
                aria-pressed={color === c.value}
                disabled={busy || !online}
                onClick={() => {
                  setColor(c.value);
                  if (target.mode === "edit") {
                    void target.onSave(c.value, note);
                  }
                }}
              >
                <span
                  className="selection-color-dot"
                  data-color={c.value}
                  aria-hidden="true"
                />
              </Button>
            ))}
          </div>
          <span className="doc-mark-header-divider" aria-hidden="true" />
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="doc-mark-close-btn"
            aria-label="关闭笔记弹窗"
            disabled={busy}
            onClick={onClose}
          >
            <X size={13} aria-hidden="true" />
          </Button>
        </div>
      </div>
      <div className="doc-mark-popover-quote" data-color={color} title={quote}>
        <span className="doc-mark-popover-quote-text">{quote}</span>
      </div>
      <div className="doc-mark-note-input-row">
        <Input
          ref={inputRef}
          unstyled
          className="doc-mark-note-input"
          aria-label="高亮笔记内容"
          placeholder="写一条笔记（回车保存）…"
          value={note}
          disabled={busy || !online}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.nativeEvent.isComposing &&
              e.keyCode !== 229
            ) {
              e.preventDefault();
              void handleSave();
            }
          }}
        />
      </div>
      <div className="doc-mark-popover-footer">
        {target.mode === "edit" ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="doc-mark-remove-btn"
            disabled={busy || !online}
            onClick={() => {
              void target.onRemove().then(() => onClose());
            }}
          >
            <Trash2 size={13} aria-hidden="true" />
            移除高亮
          </Button>
        ) : (
          <span />
        )}
        <div className="doc-mark-popover-actions">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="doc-mark-cancel-btn"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            size="xs"
            className="doc-mark-save-btn"
            disabled={busy || !online}
            onClick={() => void handleSave()}
          >
            {busy ? "保存中…" : "保存"}
          </Button>
        </div>
      </div>
    </PopoverSurface>,
    document.body,
  );
}
