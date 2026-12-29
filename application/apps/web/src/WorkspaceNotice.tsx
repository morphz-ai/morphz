import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { CheckCircle2, RotateCw, X } from "lucide-react";
import { Button } from "./components/ui/index.js";
import { compensateNotice } from "./features/exchange/user-scroll-intent.js";
import { t, useLocale } from "./i18n/index.js";

export const WORKSPACE_TOAST_DURATION_MS = 2000;
export const WORKSPACE_ACTION_TOAST_DURATION_MS = 3000;

export interface WorkspaceToastAction {
  label: string;
  onClick: () => void;
  title?: string;
  disabled?: boolean;
}

const TITLE_BEARING_CONFIRMATION_PREFIX =
  /^(?:已保存为文档：|已存入资料：|已复制|已(?:取消)?收藏：|已(?:取消)?置顶：|已归档：|已创建关联事项：|已关联到项目「|已(?:移除|删除|暂停|恢复|吊销|断开|指派给|接入|连接|同步)\s+\S)/;

const PERSISTENT_CAVEAT_PATTERN =
  /(?:失败|错误|异常|无法|未能|不能|不可|不存在|无权|没有|尚未|未找到|已失效|已过期|已变化|请稍后|请重试|请刷新|请重新|请核对|可能再次|重开后|保留|；)/;

const GENERAL_CONFIRMATION_PATTERN =
  /^(?:已保存为语音记录文档|已保存\s*v\d+$|已保存局部修改\s*v\d+$|已恢复\s*v\d+\s*为\s*v\d+$|已回退为\s*v\d+$|已取消项目关联。?$|已提交授权决定。?$|已拒绝本次请求。?$|已(?:保存|完成|清除|重置|取消|刷新|更新|创建|添加|同步|断开|移除|删除|吊销)。?$|[\u4e00-\u9fa5A-Za-z0-9]{1,8}已(?:保存|提交|更新|完成|同步|清除|重置|删除|移除)。?$)/;

export function isTransientConfirmationNotice(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  if (TITLE_BEARING_CONFIRMATION_PREFIX.test(trimmed)) {
    return true;
  }
  if (PERSISTENT_CAVEAT_PATTERN.test(trimmed)) {
    return false;
  }
  return GENERAL_CONFIRMATION_PATTERN.test(trimmed);
}

/** Transient non-blocking confirmation toast floating outside scrolling content. */
export function WorkspaceToast({
  message,
  durationMs,
  action,
  position = "workspace",
  busy = false,
  onDismiss,
}: {
  message: string;
  durationMs?: number;
  action?: WorkspaceToastAction;
  position?: "workspace" | "fixed";
  busy?: boolean;
  onDismiss: () => void;
}) {
  useLocale();
  const effectiveDurationMs =
    durationMs ??
    (action
      ? WORKSPACE_ACTION_TOAST_DURATION_MS
      : WORKSPACE_TOAST_DURATION_MS);
  const [paused, setPaused] = useState(false);
  const isPaused = paused || busy;
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const remainingRef = useRef(effectiveDurationMs);
  const startedAtRef = useRef(0);

  useEffect(() => {
    remainingRef.current = effectiveDurationMs;
    startedAtRef.current = 0;
    setPaused(false);
  }, [message, effectiveDurationMs]);

  useEffect(() => {
    if (!message || isPaused) return;
    if (remainingRef.current <= 0) {
      onDismissRef.current();
      return;
    }
    startedAtRef.current = Date.now();
    const timer = window.setTimeout(() => {
      remainingRef.current = 0;
      onDismissRef.current();
    }, remainingRef.current);
    return () => {
      const elapsed =
        startedAtRef.current > 0 ? Date.now() - startedAtRef.current : 0;
      remainingRef.current = Math.max(0, remainingRef.current - elapsed);
      window.clearTimeout(timer);
    };
  }, [message, isPaused]);

  const pause = () => {
    setPaused(true);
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
      className={`workspace-toast${position === "fixed" ? " is-fixed" : ""}${action ? " has-action" : ""}`}
      data-paused={isPaused ? "true" : undefined}
      role="status"
      aria-live="polite"
      style={
        {
          "--workspace-toast-duration": `${effectiveDurationMs}ms`,
        } as CSSProperties
      }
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
      {action && (
        <Button
          type="button"
          variant="secondary"
          size="xs"
          className="workspace-toast-action-btn"
          disabled={busy || action.disabled}
          title={action.title}
          onClick={action.onClick}
        >
          {action.label}
        </Button>
      )}
      <Button
        unstyled
        type="button"
        className="workspace-toast-dismiss"
        aria-label={t("common_a.notice.closeToast")}
        title={t("common_a.notice.close")}
        disabled={busy}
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
  useLocale();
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
        compensateNotice(reading, flowHeight);
        compensated = flowHeight;
      }
    }
    return () => {
      observer.disconnect();
      root.style.removeProperty("--workspace-notice-max-height");
      if (compensated > 0 && reading.isConnected && reading.scrollTop > 0) {
        compensateNotice(reading, -compensated);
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
          aria-label={t("common_a.notice.retryHistory")}
          onClick={onRetry}
        >
          <RotateCw />
        </Button>
      )}
      {onDismiss && (
        <Button
          unstyled
          className="icon-button"
          aria-label={t("common_a.notice.closeToast")}
          onClick={onDismiss}
        >
          <X />
        </Button>
      )}
    </div>
  );
}
