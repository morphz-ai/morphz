import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { CheckCircle2, RotateCw, X } from "lucide-react";
import { Button } from "./components/ui/index.js";

export const WORKSPACE_TOAST_DURATION_MS = 3500;

export function isTransientConfirmationNotice(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  return /^(已保存为文档：|已复制|已保存\s*v\d+$|已保存局部修改\s*v\d+$|已恢复\s*v\d+\s*为\s*v\d+$|已(?:取消)?收藏：|已(?:取消)?置顶：|已归档：|已创建关联事项：|已关联到项目「|已取消项目关联。)/.test(
    trimmed,
  );
}

/** Transient non-blocking confirmation toast floating outside scrolling content. */
export function WorkspaceToast({
  message,
  durationMs = WORKSPACE_TOAST_DURATION_MS,
  onDismiss,
}: {
  message: string;
  durationMs?: number;
  onDismiss: () => void;
}) {
  const [paused, setPaused] = useState(false);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const remainingRef = useRef(durationMs);
  const startedAtRef = useRef(0);

  useEffect(() => {
    remainingRef.current = durationMs;
    setPaused(false);
  }, [message, durationMs]);

  useEffect(() => {
    if (!message || paused) return;
    if (remainingRef.current <= 0) {
      onDismissRef.current();
      return;
    }
    startedAtRef.current = Date.now();
    const timer = window.setTimeout(() => {
      remainingRef.current = 0;
      onDismissRef.current();
    }, remainingRef.current);
    return () => window.clearTimeout(timer);
  }, [message, paused]);

  const pause = () => {
    setPaused((current) => {
      if (current) return current;
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(0, remainingRef.current - elapsed);
      return true;
    });
  };

  const resume = () => {
    if (remainingRef.current <= 0) {
      onDismissRef.current();
      return;
    }
    setPaused(false);
  };

  return (
    <div
      key={message}
      className="workspace-toast"
      data-paused={paused ? "true" : undefined}
      role="status"
      aria-live="polite"
      style={{ "--workspace-toast-duration": `${durationMs}ms` } as CSSProperties}
      onMouseEnter={pause}
      onMouseLeave={resume}
      onFocus={pause}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          resume();
      }}
    >
      <span className="workspace-toast-badge" aria-hidden="true">
        <CheckCircle2 size={14} strokeWidth={2} />
      </span>
      <span className="workspace-toast-message" title={message}>
        {message}
      </span>
      <Button
        unstyled
        type="button"
        className="workspace-toast-dismiss"
        aria-label="关闭提示"
        title="关闭"
        onPointerDown={(event) => event.preventDefault()}
        onClick={onDismiss}
      >
        <X size={13} strokeWidth={2} aria-hidden="true" />
      </Button>
      <span className="workspace-toast-progress" aria-hidden="true" />
    </div>
  );
}

/** A read failure belongs only to its still-selected authorized conversation. */
export function ConversationHistoryNotice({
  error,
  projectId,
  conversationId,
  onRetry,
}: {
  error: { projectId: string; conversationId: string; message: string } | null;
  projectId: string;
  conversationId: string;
  onRetry: () => void;
}) {
  return error?.projectId === projectId &&
    error.conversationId === conversationId ? (
    <WorkspaceNotice message={error.message} scrollable onRetry={onRetry} />
  ) : null;
}

/** The same real notice is placed in the active reading surface or workspace. */
export function WorkspaceNotice({
  message,
  onDismiss,
  onRetry,
  scrollable = false,
}: {
  message: string;
  onDismiss?: () => void;
  onRetry?: () => void;
  scrollable?: boolean;
}) {
  const notice = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = notice.current;
    const reading = scrollable
      ? root?.closest<HTMLElement>(".conversation")
      : null;
    if (!root || !reading) return;
    const measure = () => {
      const readingStyle = getComputedStyle(reading);
      const noticeStyle = getComputedStyle(root);
      // clientHeight and computed padding are layout CSS pixels, including
      // under CSS zoom. The border-box limit already includes this notice's
      // padding/border; reserve its flow margins as well so sticky positioning
      // never pushes an oversized notice above the reading controls.
      const available = Math.max(
        0,
        Math.floor(
          reading.clientHeight -
            parseFloat(readingStyle.paddingTop) -
            parseFloat(readingStyle.paddingBottom) -
            parseFloat(noticeStyle.marginTop) -
            parseFloat(noticeStyle.marginBottom),
        ),
      );
      const limit = `${available}px`;
      if (
        root.style.getPropertyValue("--workspace-notice-max-height") !== limit
      )
        root.style.setProperty("--workspace-notice-max-height", limit);
    };
    // Observe the existing reading box, not the notice or its inner scrolling
    // text. The limit only follows available space; no layout state or polling.
    const observer = new ResizeObserver(measure);
    observer.observe(reading);
    measure();
    let compensated = 0;
    if (reading.scrollTop > 0) {
      const noticeStyle = getComputedStyle(root);
      const flowHeight =
        root.offsetHeight +
        parseFloat(noticeStyle.marginTop) +
        parseFloat(noticeStyle.marginBottom);
      if (flowHeight > 0) {
        reading.scrollTop += flowHeight;
        compensated = flowHeight;
      }
    }
    return () => {
      observer.disconnect();
      root.style.removeProperty("--workspace-notice-max-height");
      if (compensated > 0 && reading.isConnected && reading.scrollTop > 0) {
        reading.scrollTop = Math.max(0, reading.scrollTop - compensated);
      }
    };
  }, [scrollable]);
  return (
    <div className="workspace-notice" ref={notice}>
      <span role="alert" tabIndex={scrollable ? 0 : undefined}>
        {message}
      </span>
      {onRetry && (
        <Button
          unstyled
          className="icon-button"
          aria-label="重试读取对话历史"
          onClick={onRetry}
        >
          <RotateCw />
        </Button>
      )}
      {onDismiss && (
        <Button
          unstyled
          className="icon-button"
          aria-label="关闭提示"
          onClick={onDismiss}
        >
          <X />
        </Button>
      )}
    </div>
  );
}
