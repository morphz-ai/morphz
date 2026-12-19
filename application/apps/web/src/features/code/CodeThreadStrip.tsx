import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  CheckCircle2,
  ChevronDown,
  CornerDownRight,
  Layers,
  XCircle,
} from "lucide-react";
import type { ActivityThread } from "../../execution-activity.js";
import { Button, PopoverSurface } from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";

export type CodeThreadStripItem = {
  thread: ActivityThread;
  label: string;
  title: string;
  needsIntervention: boolean;
  running: boolean;
  failed: boolean;
  stepCount: number;
  summary?: string;
};

type Props = {
  threads: readonly CodeThreadStripItem[];
  allThreadsForTree: readonly ActivityThread[];
  focusedThreadId: string | null;
  onSelectThread: (threadId: string | null) => void;
  hasEarlier: boolean;
  pagingEarlier: boolean;
  onEarlier: () => void;
  atLatest: boolean;
  onLatest: () => void;
};

export function CodeThreadStrip({
  threads,
  allThreadsForTree,
  focusedThreadId,
  onSelectThread,
  hasEarlier,
  pagingEarlier,
  onEarlier,
  atLatest,
  onLatest,
}: Props) {
  useLocale();
  const [treeOpen, setTreeOpen] = useState(false);
  const popoverAnchorRef = useRef<HTMLDivElement>(null);

  const orderedThreads = useMemo(() => {
    return [...threads].sort((a, b) => {
      if (a.needsIntervention !== b.needsIntervention) {
        return a.needsIntervention ? -1 : 1;
      }
      if (a.running !== b.running) return a.running ? -1 : 1;
      return b.thread.updatedAt.localeCompare(a.thread.updatedAt);
    });
  }, [threads]);

  const waitingCount = useMemo(
    () => orderedThreads.filter((t) => t.needsIntervention).length,
    [orderedThreads],
  );

  const activeIds = useMemo(
    () => new Set(orderedThreads.map((t) => t.thread.id)),
    [orderedThreads],
  );

  const recentInactive = useMemo(
    () =>
      allThreadsForTree
        .filter((t) => !activeIds.has(t.id))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 12),
    [allThreadsForTree, activeIds],
  );

  useEffect(() => {
    if (!treeOpen) return;
    function handleKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.stopPropagation();
        setTreeOpen(false);
      }
    }
    function handlePointer(event: MouseEvent) {
      const target = event.target as Node | null;
      if (target && popoverAnchorRef.current?.contains(target)) return;
      setTreeOpen(false);
    }
    window.addEventListener("keydown", handleKey, true);
    window.addEventListener("mousedown", handlePointer);
    return () => {
      window.removeEventListener("keydown", handleKey, true);
      window.removeEventListener("mousedown", handlePointer);
    };
  }, [treeOpen]);

  return (
    <div
      className="code-thread-strip"
      role="region"
      aria-label={t("code.threadStrip.ariaLabel")}
    >
      <div className="code-thread-strip-pills">
        <Button
          variant={focusedThreadId === null ? "secondary" : "ghost"}
          size="xs"
          type="button"
          className={cn(
            "code-thread-pill",
            focusedThreadId === null && "is-selected",
          )}
          title={t("code.threadStrip.overviewTitle")}
          onClick={() => onSelectThread(null)}
        >
          <Layers size={12} aria-hidden="true" />
          <span>{t("code.threadStrip.overview")}</span>
        </Button>

        {orderedThreads.length === 0 ? (
          <span className="code-thread-empty-label">
            {t("code.threadStrip.empty")}
          </span>
        ) : (
          orderedThreads.map((item) => {
            const selected = focusedThreadId === item.thread.id;
            return (
              <Button
                key={item.thread.id}
                variant={selected ? "secondary" : "ghost"}
                size="xs"
                type="button"
                className={cn(
                  "code-thread-pill",
                  selected && "is-selected",
                  item.needsIntervention && "is-waiting",
                  item.running && !item.needsIntervention && "is-running",
                  item.failed && "is-failed",
                )}
                onClick={() => onSelectThread(item.thread.id)}
                title={item.summary || item.title}
              >
                {item.needsIntervention ? (
                  <AlertTriangle size={12} className="shrink-0" aria-hidden="true" />
                ) : item.failed ? (
                  <XCircle size={12} className="shrink-0" aria-hidden="true" />
                ) : item.running ? (
                  <span className="code-thread-pulse" aria-hidden="true" />
                ) : (
                  <CheckCircle2 size={12} className="shrink-0" aria-hidden="true" />
                )}
                <span className="max-w-[148px] truncate">{item.title}</span>
                {item.stepCount > 0 && (
                  <span className="code-thread-pill-meta">
                    {t("code.threadStrip.stepsCount", { count: item.stepCount })}
                  </span>
                )}
              </Button>
            );
          })
        )}
      </div>

      <div className="code-thread-strip-actions" ref={popoverAnchorRef}>
        {(orderedThreads.length > 0 || recentInactive.length > 0) && (
          <Button
            variant="ghost"
            size="xs"
            type="button"
            aria-expanded={treeOpen}
            aria-label={t("code.threadStrip.expandTreeAria")}
            onClick={() => setTreeOpen((open) => !open)}
          >
            <span>
              {t("code.threadStrip.runningCount", {
                count: orderedThreads.length,
              })}
              {waitingCount > 0
                ? t("code.threadStrip.waitingSuffix", { count: waitingCount })
                : ""}
              {recentInactive.length > 0
                ? t("code.threadStrip.recentSuffix", {
                    count: recentInactive.length,
                  })
                : ""}
            </span>
            <ChevronDown size={12} aria-hidden="true" />
          </Button>
        )}
        {hasEarlier && (
          <Button
            variant="ghost"
            size="xs"
            type="button"
            disabled={pagingEarlier}
            onClick={onEarlier}
          >
            {pagingEarlier
              ? t("code.common.loading")
              : t("code.threadStrip.earlier")}
          </Button>
        )}
        <Button
          variant="ghost"
          size="xs"
          type="button"
          aria-label={t("code.threadStrip.latestAria")}
          disabled={atLatest}
          onClick={onLatest}
        >
          <ArrowDown size={13} aria-hidden="true" />
          <span>{t("code.threadStrip.latest")}</span>
        </Button>

        {treeOpen && (
          <PopoverSurface
            className="code-thread-popover"
            role="dialog"
            aria-label={t("code.threadStrip.popoverAria")}
          >
            <div className="code-thread-popover-section">
              <div className="code-thread-popover-heading">
                {t("code.threadStrip.activeHeading")}
              </div>
              {orderedThreads.length === 0 ? (
                <p className="code-thread-popover-empty">
                  {t("code.threadStrip.noRunning")}
                </p>
              ) : (
                orderedThreads.map((item) => {
                  const children = allThreadsForTree.filter(
                    (child) => child.parentThreadId === item.thread.id,
                  );
                  return (
                    <div key={item.thread.id} className="code-thread-popover-group">
                      <Button
                        variant={focusedThreadId === item.thread.id ? "secondary" : "ghost"}
                        size="sm"
                        type="button"
                        className="w-full justify-between text-left"
                        onClick={() => {
                          onSelectThread(item.thread.id);
                          setTreeOpen(false);
                        }}
                      >
                        <span className="truncate">{item.title}</span>
                        <span className="text-[11px] text-ink-secondary">
                          {item.label}
                        </span>
                      </Button>
                      {children.map((child) => (
                        <div key={child.id} className="code-thread-child-row">
                          <CornerDownRight size={12} aria-hidden="true" />
                          <span className="truncate flex-1">{child.title || child.id}</span>
                          <span className="text-[11px] text-ink-secondary">{child.phase}</span>
                        </div>
                      ))}
                    </div>
                  );
                })
              )}
            </div>
            {recentInactive.length > 0 && (
              <div className="code-thread-popover-section">
                <div className="code-thread-popover-heading">
                  {t("code.threadStrip.recentHeading")}
                </div>
                {recentInactive.map((thread) => (
                  <div key={thread.id} className="code-thread-child-row">
                    <span className="truncate flex-1">{thread.title || thread.id}</span>
                    <span className="text-[11px] text-ink-secondary">{thread.lifecycle}</span>
                  </div>
                ))}
              </div>
            )}
          </PopoverSurface>
        )}
      </div>
    </div>
  );
}
