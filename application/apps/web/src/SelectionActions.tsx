import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  observeTextPopover,
  positionTextPopover,
} from "../../../packages/core/src/text-popover-layout.js";
import { createPortal } from "react-dom";
import {
  MessageCircle,
  MessageSquarePlus,
  Highlighter,
  Sparkles,
  StickyNote,
  Volume2,
} from "lucide-react";
import type { MarkColor } from "./features/content/useDocumentMarks.js";
import { scopedStorage } from "./client.js";
import { Button, PopoverSurface } from "./components/ui/index.js";
import { useTextQuotes } from "./TextQuotes.js";
import { captureTextQuote, type QuoteSelection } from "./text-quote-dom.js";

const QUICK_HIGHLIGHT_COLORS: Array<{ value: MarkColor; label: string }> = [
  { value: "yellow", label: "琥珀黄" },
  { value: "green", label: "薄荷绿" },
  { value: "blue", label: "晴空蓝" },
  { value: "pink", label: "珊瑚粉" },
];

export function SelectionActions({
  root,
  onAction,
  onRewrite,
  onHighlight,
  onQuickHighlight,
  onAddNote,
}: {
  root: RefObject<HTMLElement | null>;
  onAction(action: "ask" | "annotate" | "read", text: string): void;
  onRewrite?: (text: string) => void;
  onHighlight?: (text: string) => void;
  onQuickHighlight?: (
    text: string,
    color: MarkColor,
    quote: QuoteSelection | null,
  ) => void;
  onAddNote?: (
    text: string,
    anchor: { x: number; y: number; rect?: DOMRect },
    quote: QuoteSelection | null,
  ) => void;
}) {
  const quotes = useTextQuotes();
  const panel = useRef<HTMLDivElement>(null);
  const [defaultColor, setDefaultColor] = useState<MarkColor>(() => {
    const saved = scopedStorage().readLocal<string>(
      "reader-highlight-color",
      "yellow",
    );
    return saved === "green" || saved === "blue" || saved === "pink"
      ? saved
      : "yellow";
  });
  function setHighlightColor(color: MarkColor) {
    setDefaultColor(color);
    try {
      scopedStorage().writeLocal("reader-highlight-color", color);
    } catch {
      /* Preference still updates in memory. */
    }
  }
  const [selection, setSelection] = useState<{
    text: string;
    x: number;
    y: number;
    quote: QuoteSelection | null;
  } | null>(null);
  useEffect(() => {
    const refresh = () => {
      const selected = window.getSelection();
      const container = root.current;
      if (!selected?.rangeCount || !selected.toString().trim() || !container) {
        setSelection(null);
        return;
      }
      const rawRange = selected.getRangeAt(0);
      const contents = document.createRange();
      contents.selectNodeContents(container);
      const startPoint = contents.comparePoint(
        rawRange.startContainer,
        rawRange.startOffset,
      );
      const endPoint = contents.comparePoint(
        rawRange.endContainer,
        rawRange.endOffset,
      );
      if (startPoint === 1 || endPoint === -1) {
        setSelection(null);
        return;
      }
      const range = rawRange.cloneRange();
      if (startPoint === -1) {
        const outside = rawRange.cloneRange();
        outside.setEnd(container, 0);
        if (outside.toString().trim()) {
          setSelection(null);
          return;
        }
        range.setStart(container, 0);
      }
      if (endPoint === 1) {
        const outside = rawRange.cloneRange();
        outside.setStart(container, container.childNodes.length);
        if (outside.toString().trim()) {
          setSelection(null);
          return;
        }
        range.setEnd(container, container.childNodes.length);
      }
      const selectedText = range.toString().trim();
      if (range.collapsed || !selectedText) {
        setSelection(null);
        return;
      }
      const ancestor = range.commonAncestorContainer;
      const ancestorEl =
        ancestor instanceof Element ? ancestor : ancestor.parentElement;
      const isTouch = window.matchMedia?.("(pointer: coarse)").matches;
      if (isTouch && ancestorEl?.closest("pre")) {
        setSelection(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      setSelection({
        quote: captureTextQuote(),
        text: selectedText,
        x: Math.max(12, Math.min(innerWidth - 300, rect.left)),
        y: Math.max(
          8,
          Math.min(innerHeight - 50, rect.bottom + (isTouch ? 18 : 8)),
        ),
      });
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && panel.current) {
        event.preventDefault();
        event.stopPropagation();
        setSelection(null);
      }
    };
    document.addEventListener("selectionchange", refresh);
    document.addEventListener("scroll", refresh, true);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("resize", refresh);
    return () => {
      document.removeEventListener("selectionchange", refresh);
      document.removeEventListener("scroll", refresh, true);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("resize", refresh);
    };
  }, [root]);
  useLayoutEffect(() => {
    const element = panel.current;
    if (!selection || !element) return;
    return observeTextPopover(element, () => {
      const rect = selection.quote?.range?.getBoundingClientRect();
      void positionTextPopover(
        element,
        { x: selection.x, y: selection.y, ...(rect ? { rect } : {}) },
        "top-start",
      );
    });
  }, [selection]);
  return (
    selection &&
    createPortal(
      <PopoverSurface
        ref={panel}
        className="selection-actions"
        role="toolbar"
        aria-label="选中文本操作"
        onPointerDown={(e) => e.preventDefault()}
      >
        {onRewrite && (
          <Button
            unstyled
            type="button"
            aria-label="局部改写"
            title="局部改写"
            onClick={() => {
              onRewrite(selection.text);
              setSelection(null);
            }}
          >
            <Sparkles size={13} aria-hidden="true" />
            局部改写
          </Button>
        )}
        {onQuickHighlight ? (
          <div
            className="selection-highlight-group"
            role="group"
            aria-label="快捷高亮"
          >
            <Button
              unstyled
              type="button"
              className="selection-highlight-trigger"
              aria-label="高亮选文"
              title="高亮"
              onClick={() => {
                onQuickHighlight(selection.text, defaultColor, selection.quote);
                setSelection(null);
              }}
            >
              <Highlighter size={13} aria-hidden="true" />
              高亮
            </Button>
            {QUICK_HIGHLIGHT_COLORS.map((c) => (
              <Button
                unstyled
                key={c.value}
                type="button"
                className="selection-color-dot-btn"
                aria-pressed={defaultColor === c.value}
                data-color={c.value}
                aria-label={`${c.label}高亮`}
                title={`${c.label}高亮`}
                onClick={() => {
                  setHighlightColor(c.value);
                  onQuickHighlight(selection.text, c.value, selection.quote);
                  setSelection(null);
                }}
              >
                <span className="selection-color-dot" aria-hidden="true" />
              </Button>
            ))}
          </div>
        ) : (
          onHighlight && (
            <Button
              unstyled
              type="button"
              aria-label="高亮笔记"
              title="高亮笔记"
              onClick={() => {
                onHighlight(selection.text);
                setSelection(null);
              }}
            >
              <Highlighter size={13} aria-hidden="true" />
              高亮笔记
            </Button>
          )
        )}
        {onAddNote && (
          <Button
            unstyled
            type="button"
            aria-label="添加笔记"
            title="添加批注"
            onClick={() => {
              const rect = selection.quote?.range?.getBoundingClientRect();
              onAddNote(
                selection.text,
                {
                  x: selection.x,
                  y: selection.y,
                  ...(rect ? { rect } : {}),
                },
                selection.quote,
              );
              setSelection(null);
            }}
          >
            <StickyNote size={13} aria-hidden="true" />
            批注
          </Button>
        )}
        {quotes?.discuss && (
          <Button
            unstyled
            aria-label="讨论选中文字"
            onClick={() => {
              quotes.discuss?.(selection.quote);
              setSelection(null);
            }}
          >
            <MessageCircle size={13} aria-hidden="true" />
            讨论
          </Button>
        )}
        {(
          [
            ["ask", "加入对话", "将选文加入对话", MessageSquarePlus],
            ...(!onQuickHighlight && !onAddNote
              ? ([["annotate", "批注", "批注", Highlighter]] as const)
              : []),
            ["read", "朗读", "朗读", Volume2],
          ] as const
        ).map(([action, label, name, Icon]) => (
          <Button
            unstyled
            key={action}
            disabled={action === "ask" && !quotes?.comment}
            aria-label={name}
            title={name}
            onClick={() => {
              if (action === "ask") quotes?.comment(selection.quote);
              else onAction(action, selection.text);
              setSelection(null);
            }}
          >
            <Icon size={13} aria-hidden="true" />
            {label}
          </Button>
        ))}
      </PopoverSurface>,
      document.body,
    )
  );
}
