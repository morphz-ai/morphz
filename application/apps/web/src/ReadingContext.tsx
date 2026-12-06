import { BookOpen, ChevronDown, X } from "lucide-react";
import type { ReadingFocus } from "./reading-context-model.js";
import { Button } from "./components/ui/index.js";
export type {
  ReadingFocus,
  ReadingSurface,
  ReadingContextChange,
} from "./reading-context-model.js";

/** A compact, inspectable attachment; no second input or automatic model call. */
export function ReadingContext({
  focus,
  onRemove,
}: {
  focus: ReadingFocus | null;
  onRemove: () => void;
}) {
  const r = focus?.reference;
  return (
    <div
      className="composer-reading-context"
      role="group"
      aria-label="阅读引用"
    >
      <details>
        <summary
          title={
            r ? `${r.book.title} · ${r.chapter}` : "请稍后重试，或移除引用。"
          }
        >
          <BookOpen size={14} />
          <span role={r ? undefined : "status"}>
            {r
              ? `${focus!.selected ? "选文" : "当前阅读"} · ${r.chapter}`
              : "阅读位置暂不可用"}
          </span>
          <ChevronDown size={12} className="reading-context-chevron" />
        </summary>
        <div className="reading-context-preview">
          {r ? (
            <>
              <small>{r.book.title}</small>
              {focus?.selected && (
                <blockquote>{focus.reference.quote}</blockquote>
              )}
            </>
          ) : (
            <p>暂时无法获取阅读位置。请稍后重试，或移除引用。</p>
          )}
        </div>
      </details>
      <Button
        unstyled
        className="icon-button"
        data-size="icon-xs"
        aria-label="移除阅读引用"
        title="移除引用"
        onClick={onRemove}
      >
        <X size={14} />
      </Button>
    </div>
  );
}
