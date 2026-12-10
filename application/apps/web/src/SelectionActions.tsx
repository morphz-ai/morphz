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
  Volume2,
} from "lucide-react";
import { Button, PopoverSurface } from "./components/ui/index.js";
import { useTextQuotes } from "./TextQuotes.js";
import { captureTextQuote, type QuoteSelection } from "./text-quote-dom.js";

export function SelectionActions({
  root,
  onAction,
}: {
  root: RefObject<HTMLElement | null>;
  onAction(action: "ask" | "annotate" | "read", text: string): void;
}) {
  const quotes = useTextQuotes();
  const panel = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<{
    text: string;
    x: number;
    y: number;
    quote: QuoteSelection | null;
  } | null>(null);
  useEffect(() => {
    const refresh = () => {
      const selected = window.getSelection();
      if (
        !selected?.rangeCount ||
        !selected.toString().trim() ||
        !root.current?.contains(selected.anchorNode) ||
        !root.current?.contains(selected.focusNode)
      ) {
        setSelection(null);
        return;
      }
      const range = selected.getRangeAt(0);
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
        text: selected.toString().trim(),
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
        {quotes?.discuss && (
          <Button
            unstyled
            aria-label="讨论选中文字"
            onClick={() => {
              quotes.discuss?.(selection.quote);
              setSelection(null);
            }}
          >
            <MessageCircle size={14} aria-hidden="true" />
            讨论
          </Button>
        )}
        {(
          [
            ["ask", "加入对话", "将选文加入对话", MessageSquarePlus],
            ["annotate", "批注", "批注", Highlighter],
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
            <Icon size={14} aria-hidden="true" />
            {label}
          </Button>
        ))}
      </PopoverSurface>,
      document.body,
    )
  );
}
