import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Archive, CheckCircle2, RotateCcw, X } from "lucide-react";
import { Button } from "./components/ui/index.js";
import { WORKSPACE_ACTION_TOAST_DURATION_MS } from "./WorkspaceNotice.js";
import { t, useLocale } from "./i18n/index.js";

export type LibraryUndoNotice =
  | {
      kind: "archive";
      contentId: string;
      title: string;
      revision: number;
    }
  | {
      kind: "rename" | "move";
      title: string;
      revision: number;
    };

/** Non-blocking undo toast for reversible Library actions.
 * Driven by the countdown bar's onAnimationEnd so dismissal happens immediately
 * when the progress animation finishes; pauses on hover or keyboard focus. */
export function LibraryUndoToast({
  notice,
  busy = false,
  onUndo,
  onDismiss,
}: {
  notice: LibraryUndoNotice | null;
  busy?: boolean;
  onUndo: () => void;
  onDismiss: () => void;
}) {
  useLocale();
  const [paused, setPaused] = useState(false);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const isArchive = notice?.kind === "archive";
  const noticeKey = notice
    ? `${notice.kind}:${"contentId" in notice ? notice.contentId : notice.title}:${notice.revision}`
    : "";

  useEffect(() => {
    setPaused(false);
  }, [noticeKey]);

  // Fallback timer only when reduced motion disables the countdown CSS animation.
  useEffect(() => {
    if (!noticeKey || paused || busy) return;
    if (
      typeof window === "undefined" ||
      !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      onDismissRef.current();
    }, WORKSPACE_ACTION_TOAST_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [noticeKey, paused, busy]);

  if (!notice) return null;

  const message = isArchive
    ? t("common.libraryUndo.archived", { title: notice.title })
    : notice.kind === "rename"
      ? t("common.libraryUndo.renamed", { title: notice.title })
      : t("common.libraryUndo.moved", { title: notice.title });

  return (
    <div
      key={noticeKey}
      className={`library-undo-toast${isArchive ? " is-archive" : ""}`}
      data-kind={notice.kind}
      data-paused={paused || busy ? "true" : undefined}
      role="status"
      aria-live="polite"
      style={
        {
          "--workspace-toast-duration": `${WORKSPACE_ACTION_TOAST_DURATION_MS}ms`,
        } as CSSProperties
      }
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setPaused(false);
        }
      }}
    >
      <span className="library-undo-badge" aria-hidden="true">
        {isArchive ? (
          <Archive className="w-3.5 h-3.5" strokeWidth={1.9} />
        ) : (
          <CheckCircle2 className="w-3.5 h-3.5" strokeWidth={1.9} />
        )}
      </span>
      <span className="library-undo-message" title={message}>
        {message}
      </span>
      <div className="library-undo-actions">
        <Button
          unstyled
          type="button"
          className="library-undo-action-btn"
          disabled={busy}
          onClick={onUndo}
        >
          <RotateCcw className="w-3 h-3" strokeWidth={2} aria-hidden="true" />
          <span>{t("common.libraryUndo.undo")}</span>
        </Button>
        <Button
          unstyled
          type="button"
          className="library-undo-dismiss-btn"
          aria-label={t("common.libraryUndo.dismissAriaLabel")}
          title={t("common.libraryUndo.dismiss")}
          disabled={busy}
          onClick={onDismiss}
        >
          <X className="w-3.5 h-3.5" strokeWidth={1.9} aria-hidden="true" />
        </Button>
      </div>
      <span
        className="library-undo-progress"
        aria-hidden="true"
        onAnimationEnd={(event) => {
          if (event.animationName === "library-undo-countdown" && !busy) {
            onDismissRef.current();
          }
        }}
      />
    </div>
  );
}
