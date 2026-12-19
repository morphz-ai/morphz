import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ArrowUpRight,
  BookmarkCheck,
  BookmarkPlus,
  Brain,
  CalendarClock,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleX,
  Clock3,
  History,
  MessageSquarePlus,
  MessageSquareReply,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Repeat2,
  Sparkles,
} from "lucide-react";
import {
  routineFeedSchema,
  routineHistorySchema,
  routineItemSchema,
  routinePageSchema,
  routineResultSchema,
  type RoutineFeedEntry,
  type RoutineItem,
  type RoutineMindUpdate,
  type RoutineRun,
  type RoutineSpec,
  type RoutineWrite,
} from "../../../../../packages/core/src/routine.js";
import {
  modelCatalogSchema,
  type ModelCatalog,
} from "../../../../../packages/core/src/inference.js";
import { routinesName } from "../../../../../packages/core/src/application-names.js";
import type { TaskRunTraceStep } from "../../../../../packages/core/src/task-run-trace.js";
import { ComposerOptions, type ComposerOption } from "../../ComposerOptions.js";
import { CollectionCreateButton } from "../../components/CollectionCreateButton.js";
import { SafeMarkdown } from "../../SafeMarkdown.js";
import { applicationCall } from "../../application-transport.js";
import type { WorkspaceClient } from "../../client.js";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Field,
  FieldError,
  Input,
  Radio,
  Select,
  Separator,
  Textarea,
} from "../../components/ui/index.js";
import { useResourceActions } from "../../resource-actions.js";
import { t, useLocale } from "../../i18n/index.js";
import { formatDateTime } from "../../i18n/format.js";

const FEED_SELECTION = "__feed__";
const CORE_INTERVALS = [0, 3600, 86400, 604800] as const;

type ClientProps = { client: WorkspaceClient };
type Open = { id: string } | { projectId: string };
type Navigation = {
  openApp: () => void;
  openInWorkspace: (id: string) => void;
  selectedWorkspaceId: string | null;
  clearSelectedWorkspaceId: () => void;
  detail: (id: string) => void;
  create: (projectId: string) => void;
  discuss: (text: string) => void;
  openDocument: (id: string) => void;
  change: number;
  refresh: () => void;
};
const NavigationContext = createContext<Navigation | null>(null);
export const useRoutines = () => useContext(NavigationContext);

const invoke = (
  identityGeneration: string,
  params: unknown,
  signal?: AbortSignal,
) =>
  applicationCall("routines.invoke", params, {
    identityGeneration,
    signal: signal ?? AbortSignal.timeout(25000),
  });

function errorText(e: unknown) {
  return e instanceof Error ? e.message : t("tasks.routines.loadError");
}
function localTime(iso: string) {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
}
function time(iso: string) {
  return formatDateTime(iso, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}
function shortTime(iso: string) {
  return formatDateTime(iso, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}
function sameLocalDay(a: Date, b: Date) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}
function formatRunTime(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date();
  if (sameLocalDay(d, now)) return shortTime(iso);
  return time(iso);
}
function routineStatusLabel(status: RoutineItem["status"]): string {
  switch (status) {
    case "queued":
      return t("tasks.routines.status.queued");
    case "paused":
      return t("tasks.routines.status.paused");
    case "dispatched":
      return t("tasks.routines.status.dispatched");
    case "completed":
      return t("tasks.routines.status.completed");
    case "cancelled":
      return t("tasks.routines.status.cancelled");
    case "failed":
      return t("tasks.routines.status.failed");
    case "pending":
      return t("tasks.routines.status.pending");
    case "unavailable":
      return t("tasks.routines.status.unavailable");
  }
}
function frequency(seconds: number | null) {
  if (!seconds) return t("tasks.routines.freq.once");
  if (seconds === 3600) return t("tasks.routines.freq.hourly");
  if (seconds === 86400) return t("tasks.routines.freq.daily");
  if (seconds === 604800) return t("tasks.routines.freq.weekly");
  for (const [value, key] of [
    [86400, "tasks.routines.unit.day"],
    [3600, "tasks.routines.unit.hour"],
    [60, "tasks.routines.unit.minute"],
    [1, "tasks.routines.unit.second"],
  ] as const)
    if (!(seconds % value))
      return t("tasks.routines.freq.every", {
        count: seconds / value,
        unit: t(key),
      });
  return "";
}
function scheduleStatus(row: RoutineItem) {
  return row.status === "queued" && row.nextAt
    ? t("tasks.routines.nextAt", { time: time(row.nextAt) })
    : routineStatusLabel(row.status);
}
function when(row: RoutineItem) {
  return [frequency(row.intervalSeconds), scheduleStatus(row)].join(" · ");
}
function outcomeLabel(outcome: RoutineRun["outcome"]) {
  switch (outcome) {
    case "replied":
      return t("tasks.routines.outcomeReplied");
    case "silent":
      return t("tasks.routines.outcomeSilent");
    case "running":
      return t("tasks.routines.outcomeRunning");
    case "failed":
      return t("tasks.routines.outcomeFailed");
  }
}
function stepKindLabel(kind: TaskRunTraceStep["kind"]) {
  switch (kind) {
    case "progress":
      return t("tasks.routines.stepProgress");
    case "action":
      return t("tasks.routines.stepAction");
    case "observation":
      return t("tasks.routines.stepObservation");
    case "reasoning":
      return t("tasks.routines.stepReasoning");
    case "result":
      return t("tasks.routines.stepResult");
    case "error":
      return t("tasks.routines.stepError");
    default:
      return t("tasks.routines.historyRunLabel");
  }
}
function summarizeMindVersion(updates: readonly RoutineMindUpdate[]): string | null {
  if (!updates.length) return null;
  let minBefore: number | null = null;
  let maxAfter: number | null = null;
  for (const u of updates) {
    if (
      u.beforeVersion != null &&
      (minBefore == null || u.beforeVersion < minBefore)
    ) {
      minBefore = u.beforeVersion;
    }
    if (u.afterVersion != null && (maxAfter == null || u.afterVersion > maxAfter)) {
      maxAfter = u.afterVersion;
    }
  }
  if (minBefore != null && maxAfter != null && maxAfter !== minBefore) {
    return t("tasks.routines.mindVersionRange", {
      before: minBefore,
      after: maxAfter,
    });
  }
  if (maxAfter != null) {
    return t("tasks.routines.mindVersionAfter", { after: maxAfter });
  }
  return t("tasks.routines.mindUpdated");
}
function isActiveRoutine(row: RoutineItem) {
  return (
    row.status === "queued" ||
    row.status === "dispatched" ||
    row.status === "pending"
  );
}
/** Synthesize RoutineRun[] when talking to an older response or test mock
 * that only supplies flat `steps`. */
function synthesizeRunsFromSteps(steps: readonly TaskRunTraceStep[]): RoutineRun[] {
  if (!steps.length) return [];
  return steps
    .filter((step) => step.kind !== "trigger")
    .map((step): RoutineRun => {
      if (step.kind === "error") {
        return {
          id: step.id,
          sequence: step.sequence,
          startedAt: step.createdAt,
          endedAt: step.createdAt,
          outcome: "failed",
          replyText: null,
          errorText: step.text,
          triggerSummary: null,
          mindUpdates: [],
          traceSteps: [],
        };
      }
      if (step.kind === "silent_end") {
        return {
          id: step.id,
          sequence: step.sequence,
          startedAt: step.createdAt,
          endedAt: step.createdAt,
          outcome: "silent",
          replyText: null,
          errorText: null,
          triggerSummary: null,
          mindUpdates: [],
          traceSteps: [],
        };
      }
      return {
        id: step.id,
        sequence: step.sequence,
        startedAt: step.createdAt,
        endedAt: step.createdAt,
        outcome: "replied",
        replyText: step.text,
        errorText: null,
        triggerSummary: null,
        mindUpdates: [],
        traceSteps: [],
      };
    });
}
function normalizeHistoryRuns(
  result: ReturnType<typeof routineHistorySchema.parse>,
): RoutineRun[] {
  if (result.runs && result.runs.length > 0) return result.runs;
  return synthesizeRunsFromSteps(result.steps);
}
function mergeRuns(existing: readonly RoutineRun[], incoming: readonly RoutineRun[]) {
  const map = new Map<string, RoutineRun>();
  for (const r of existing) map.set(r.id, r);
  for (const r of incoming) if (!map.has(r.id)) map.set(r.id, r);
  return [...map.values()].sort((a, b) => b.sequence - a.sequence);
}

function nextPresetDate(kind: "hour" | "tomorrow" | "monday"): string {
  const d = new Date();
  if (kind === "hour") {
    d.setMinutes(d.getMinutes() + 60, 0, 0);
  } else if (kind === "tomorrow") {
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
  } else {
    const day = d.getDay();
    const diff = day === 0 ? 1 : 8 - day;
    d.setDate(d.getDate() + diff);
    d.setHours(9, 0, 0, 0);
  }
  return localTime(d.toISOString());
}

export function RoutineProvider({
  client,
  openApp,
  onDiscuss,
  onOpenDocument,
  children,
}: ClientProps & {
  openApp: () => void;
  onDiscuss?: (text: string) => void;
  onOpenDocument?: (id: string) => void;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState<{ target: Open; identity: string }>();
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(
    null,
  );
  const [change, invalidate] = useState(0);
  const identity =
    client.boot!.csrfToken + ":" + client.conversationSearchGeneration;
  const refresh = useCallback(() => invalidate((v) => v + 1), []);
  const open = useCallback(
    (target: Open) => setOpened({ target, identity }),
    [identity],
  );
  const openInWorkspace = useCallback(
    (id: string) => {
      setSelectedWorkspaceId(id);
      setOpened(undefined);
      openApp();
    },
    [openApp],
  );
  const clearSelectedWorkspaceId = useCallback(
    () => setSelectedWorkspaceId(null),
    [],
  );
  const discuss = useCallback(
    (text: string) => {
      onDiscuss?.(text);
    },
    [onDiscuss],
  );
  const openDocument = useCallback(
    (id: string) => {
      onOpenDocument?.(id);
    },
    [onOpenDocument],
  );
  return (
    <NavigationContext.Provider
      value={{
        openApp,
        openInWorkspace,
        selectedWorkspaceId,
        clearSelectedWorkspaceId,
        detail: (id) => open({ id }),
        create: (projectId) => open({ projectId }),
        discuss,
        openDocument,
        change,
        refresh,
      }}
    >
      {children}
      {opened?.identity === identity && (
        <RoutineDialog
          key={
            ("id" in opened.target ? opened.target.id : "new") + ":" + identity
          }
          client={client}
          target={opened.target}
          close={() => setOpened(undefined)}
        />
      )}
    </NavigationContext.Provider>
  );
}

function useDirectory(client: WorkspaceClient, active: boolean, limit: number) {
  const nav = useRoutines();
  const identity = client.boot!.csrfToken;
  const [page, setPage] = useState<{
    items: RoutineItem[];
    next: string | null;
    identity: string;
  }>();
  const [cursor, setCursor] = useState<{ scope: string; after: string }>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const epoch = nav?.change;
  const enabled = !!nav && active && client.online;
  // No I/O from hidden applications, status clocks or typing. An exact new
  // creation receipt invalidates the visible directory even on another device.
  const receipts = active
    ? Object.values(client.boot?.objectReferences ?? {})
        .flatMap((p) =>
          p.items
            .filter((i) => i.kind === "routine")
            .map((i) => i.commandId),
        )
        .join(",")
    : "";
  const generation = client.conversationSearchGeneration;
  const scope = JSON.stringify([identity, epoch, receipts, generation, limit]);
  const after = cursor?.scope === scope ? cursor.after : undefined;
  useEffect(() => {
    if (!enabled) {
      setCursor(undefined);
      setPage(undefined);
    }
  }, [enabled]);
  useEffect(() => {
    setPage(undefined);
  }, [scope]);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void invoke(
      identity,
      { request: { action: "list", limit, after } },
      controller.signal,
    )
      .then((v) => {
        const result = routinePageSchema.parse(v);
        if (controller.signal.aborted) return;
        setPage((old) => ({
          identity,
          next: result.next,
          items:
            after && old?.identity === identity
              ? [...old.items, ...result.items]
              : result.items,
        }));
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(errorText(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [identity, epoch, receipts, generation, enabled, limit, after]);
  const visible = page?.identity === identity && enabled ? page : undefined;
  return {
    items: visible?.items ?? [],
    loading,
    error: client.online ? error : t("tasks.routines.offlineError"),
    next: visible?.next,
    more: () => visible?.next && setCursor({ scope, after: visible.next }),
    refresh: nav?.refresh,
  };
}

function RoutineRunCard({
  client,
  routineId,
  routineTitle,
  projectId,
  run,
  showRoutineHeader = false,
  onSelectRoutine,
  onActionDone,
}: ClientProps & {
  routineId: string;
  routineTitle: string;
  projectId: string;
  run: RoutineRun;
  showRoutineHeader?: boolean;
  onSelectRoutine?: (id: string) => void;
  onActionDone?: () => void;
}) {
  const nav = useRoutines();
  const actions = useResourceActions();
  const [savingDoc, setSavingDoc] = useState(false);
  const [savedDocId, setSavedDocId] = useState<string | null>(null);
  const [saveError, setSaveError] = useState("");
  const workspace = client.boot?.workspace;
  const runTime = run.endedAt ?? run.startedAt;
  const formattedTime = formatRunTime(runTime);
  const mindSummary = summarizeMindVersion(run.mindUpdates);
  const hasProcess = run.traceSteps.length > 0 || run.mindUpdates.length > 0;
  const processLabel =
    run.traceSteps.length > 0
      ? t("tasks.routines.viewProcess", { count: run.traceSteps.length })
      : t("tasks.routines.viewProcessSimple");

  const handleDiscuss = () => {
    if (!nav) return;
    let text = "";
    if (run.outcome === "replied" && run.replyText) {
      text = `${t("tasks.routines.discussReplyPrefix", {
        title: routineTitle,
        time: time(runTime),
      })}\n\n${run.replyText}`;
    } else if (run.outcome === "failed") {
      text = `${t("tasks.routines.discussFailedPrompt", {
        title: routineTitle,
        time: time(runTime),
      })}\n\n${run.errorText ?? t("tasks.routines.defaultFailedText")}`;
    } else {
      text = t("tasks.routines.discussSilentPrompt", {
        title: routineTitle,
        time: time(runTime),
      });
    }
    onActionDone?.();
    nav.discuss(text);
  };

  const handleSaveDocument = async () => {
    if (!run.replyText || savingDoc || savedDocId) return;
    setSavingDoc(true);
    setSaveError("");
    try {
      const dateLabel = formatDateTime(runTime, {
        month: "2-digit",
        day: "2-digit",
      });
      const receipt = await client.execute({
        type: "create-artifact",
        projectId,
        title: `${routineTitle} · ${dateLabel}`,
        content: {
          kind: "document",
          markdown: run.replyText,
        },
      });
      setSavedDocId(receipt.entityId);
      actions?.notify(t("tasks.routines.savedDocumentNotice"));
    } catch (e) {
      setSaveError(
        e instanceof Error && e.message
          ? e.message
          : t("tasks.routines.saveDocumentError"),
      );
    } finally {
      setSavingDoc(false);
    }
  };

  const statusTone =
    run.outcome === "failed"
      ? "is-failed"
      : run.outcome === "running"
        ? "is-running"
        : run.outcome === "silent"
          ? "is-silent"
          : "is-replied";

  return (
    <article
      className={`routine-run-entry ${statusTone}`}
      data-routine-run-outcome={run.outcome}
      data-routine-id={routineId}
    >
      <header className="routine-run-meta">
        <span className="routine-run-meta-lead">
          {showRoutineHeader && onSelectRoutine ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="routine-run-source-link h-auto p-0 justify-start text-left"
              onClick={() => onSelectRoutine(routineId)}
            >
              {routineTitle}
            </Button>
          ) : (
            <span className={`routine-outcome-label ${statusTone}`}>
              {run.outcome === "replied" && (
                <CircleCheck className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {run.outcome === "silent" && (
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {run.outcome === "running" && (
                <RefreshCw className="h-3.5 w-3.5 spin" aria-hidden="true" />
              )}
              {run.outcome === "failed" && (
                <CircleAlert className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {outcomeLabel(run.outcome)}
            </span>
          )}
          {showRoutineHeader && (
            <span className={`routine-outcome-pill ${statusTone}`}>
              {outcomeLabel(run.outcome)}
            </span>
          )}
          {mindSummary && (
            <span className="routine-mind-chip tabular-nums">
              <Brain className="h-3 w-3" aria-hidden="true" />
              {mindSummary}
            </span>
          )}
        </span>
        <time className="routine-run-time tabular-nums" dateTime={runTime}>
          {formattedTime}
        </time>
      </header>

      {run.outcome === "replied" && run.replyText && (
        <div className="routine-report-body reply-content">
          {workspace ? (
            <SafeMarkdown
              state={workspace}
              onOpen={(id) => {
                onActionDone?.();
                nav?.openDocument(id);
              }}
            >
              {run.replyText}
            </SafeMarkdown>
          ) : (
            <p className="whitespace-pre-wrap">{run.replyText}</p>
          )}
        </div>
      )}

      {run.outcome === "silent" && (
        <p className="routine-silent-summary">
          {mindSummary
            ? t("tasks.routines.mindUpdated")
            : t("tasks.routines.silentCheckDone")}
        </p>
      )}

      {run.outcome === "running" && (() => {
        const lastStep = run.traceSteps.at(-1);
        return (
          <p className="routine-silent-summary">
            {lastStep
              ? lastStep.kind === "trigger"
                ? lastStep.summary
                : lastStep.text
              : t("tasks.routines.runningHint")}
          </p>
        );
      })()}

      {run.outcome === "failed" && (
        <p className="routine-failed-summary" role="alert">
          {run.errorText ?? t("tasks.routines.defaultFailedText")}
        </p>
      )}

      {hasProcess && (
        <details className="routine-process-details">
          <summary className="routine-process-summary">{processLabel}</summary>
          <div className="routine-process-panel">
            {run.mindUpdates.length > 0 && (
              <div className="routine-mind-updates">
                <span className="routine-mind-updates-title">
                  {t("tasks.routines.mindUpdateLabel")}
                </span>
                <ul className="routine-mind-update-list">
                  {run.mindUpdates.map((u) => {
                    const ver =
                      u.beforeVersion != null && u.afterVersion != null
                        ? `v${u.beforeVersion} → v${u.afterVersion}`
                        : u.afterVersion != null
                          ? `v${u.afterVersion}`
                          : "";
                    const detail = [
                      ver,
                      u.operations.join(" · "),
                      u.targets.join(" · "),
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      <li key={u.id} className="tabular-nums">
                        {detail || t("tasks.routines.mindUpdated")}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {run.traceSteps.length > 0 && (
              <ol className="routine-trace-list">
                {run.traceSteps.map((step) => (
                  <li key={step.id} className="routine-trace-step">
                    <span className="routine-trace-step-head">
                      <span className="routine-trace-kind">
                        {stepKindLabel(step.kind)}
                      </span>
                      {"meta" in step && step.meta && (
                        <span className="routine-trace-meta">{step.meta}</span>
                      )}
                      <time
                        className="routine-trace-time tabular-nums"
                        dateTime={step.createdAt}
                      >
                        {shortTime(step.createdAt)}
                      </time>
                    </span>
                    <span className="routine-trace-text">
                      {step.kind === "trigger" ? step.summary : step.text}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </details>
      )}

      <footer className="routine-run-actions">
        {nav && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="routine-inline-action"
            onClick={handleDiscuss}
          >
            <MessageSquarePlus className="h-3.5 w-3.5" aria-hidden="true" />
            {t("tasks.routines.continueInDialogue")}
          </Button>
        )}
        {run.outcome === "replied" && run.replyText && (
          savedDocId ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="routine-inline-action is-saved"
              onClick={() => {
                onActionDone?.();
                nav?.openDocument(savedDocId);
              }}
            >
              <BookmarkCheck className="h-3.5 w-3.5" aria-hidden="true" />
              {t("tasks.routines.openSavedDocument")}
            </Button>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="routine-inline-action"
              disabled={savingDoc || !client.online}
              onClick={() => void handleSaveDocument()}
            >
              <BookmarkPlus className="h-3.5 w-3.5" aria-hidden="true" />
              {savingDoc
                ? t("tasks.routines.savingDocument")
                : t("tasks.routines.saveAsDocument")}
            </Button>
          )
        )}
      </footer>
      {saveError && <FieldError>{saveError}</FieldError>}
    </article>
  );
}

export function RoutineSidebar({ client }: ClientProps) {
  const locale = useLocale();
  const nav = useRoutines();
  const { items, error, loading, next, refresh } = useDirectory(
    client,
    true,
    4,
  );
  if (!nav) return null;
  return (
    <>
      <div className="subject-section-heading">
        <h3>{locale === "en" ? routinesName.en : routinesName.zh}</h3>
        <Button
          variant="ghost"
          size="icon-sm"
          className="icon-button"
          aria-label={t("tasks.routines.viewAllAria")}
          title={t("tasks.routines.viewAllAria")}
          onClick={nav.openApp}
        >
          <ArrowUpRight aria-hidden="true" />
        </Button>
      </div>
      {error ? (
        <p role="alert" className="muted">
          {error}{" "}
          <Button variant="link" disabled={!client.online} onClick={refresh}>
            {t("tasks.common.retry")}
          </Button>
        </p>
      ) : (
        items.map((a) => (
          <Button
            key={a.id}
            variant="ghost"
            className="subject-record h-auto w-full justify-start text-left whitespace-normal"
            onClick={() => nav.detail(a.id)}
          >
            <span className="subject-record-icon">
              {a.intervalSeconds ? (
                <Repeat2 aria-hidden="true" />
              ) : (
                <Clock3 aria-hidden="true" />
              )}
            </span>
            <span>
              <strong>{a.title}</strong>
              <small>{when(a)}</small>
            </span>
          </Button>
        ))
      )}
      {!items.length && !error && !loading && (
        <p className="muted">{t("tasks.routines.sidebarEmpty")}</p>
      )}
      {loading && (
        <p className="muted" role="status">
          {t("tasks.common.loading")}
        </p>
      )}
      {next && (
        <small className="muted">{t("tasks.routines.sidebarLimitNote")}</small>
      )}
      <Separator className="my-3" />
    </>
  );
}

export function RoutinesWorkspace({
  client,
  projectId,
  active,
  toolbarTarget,
}: ClientProps & {
  projectId: string;
  active: boolean;
  toolbarTarget?: HTMLElement | null;
}) {
  useLocale();
  const nav = useRoutines();
  const actions = useResourceActions();
  const identity = client.boot!.csrfToken;
  const { items, error, loading, next, more, refresh } = useDirectory(
    client,
    active,
    12,
  );
  const [selection, setSelection] = useState<string>(FEED_SELECTION);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);

  // Consume external deep-link requests (e.g. "在日常中打开" from RoutineDialog).
  useEffect(() => {
    if (!active || !nav?.selectedWorkspaceId) return;
    setSelection(nav.selectedWorkspaceId);
    setMobileDetailOpen(true);
    nav.clearSelectedWorkspaceId();
  }, [active, nav]);

  // Feed state (demand-driven only when active, items exist, and feed is visible).
  const [feedState, setFeedState] = useState<{
    entries: RoutineFeedEntry[];
    truncated: boolean;
    loading: boolean;
    error: string;
  }>({ entries: [], truncated: false, loading: false, error: "" });
  const [feedEpoch, setFeedEpoch] = useState(0);

  const feedEnabled =
    Boolean(nav) &&
    active &&
    client.online &&
    items.length > 0 &&
    selection === FEED_SELECTION;

  useEffect(() => {
    if (!feedEnabled) return;
    const ctl = new AbortController();
    setFeedState((prev) => ({ ...prev, loading: true, error: "" }));
    void invoke(
      identity,
      { request: { action: "feed", limit: 8 } },
      ctl.signal,
    )
      .then((v) => {
        if (ctl.signal.aborted) return;
        const result = routineFeedSchema.parse(v);
        setFeedState({
          entries: result.entries,
          truncated: Boolean(result.truncated),
          loading: false,
          error: "",
        });
      })
      .catch((e) => {
        if (ctl.signal.aborted) return;
        setFeedState((prev) => ({
          ...prev,
          loading: false,
          error: errorText(e),
        }));
      });
    return () => ctl.abort();
  }, [feedEnabled, identity, nav?.change, feedEpoch]);

  // Derive latest run pulse per routine from the already-fetched feed (zero extra I/O).
  const latestByRoutine = useMemo(() => {
    const map = new Map<string, RoutineRun>();
    for (const entry of feedState.entries) {
      if (!map.has(entry.routineId)) map.set(entry.routineId, entry.run);
    }
    return map;
  }, [feedState.entries]);

  // Single-routine detail + history state.
  const selectedId = selection === FEED_SELECTION ? null : selection;
  const selectedSummary = useMemo(
    () => (selectedId ? items.find((item) => item.id === selectedId) : undefined),
    [items, selectedId],
  );
  const [detailItem, setDetailItem] = useState<RoutineItem | undefined>();
  const [detailError, setDetailError] = useState("");
  const [runs, setRuns] = useState<RoutineRun[]>([]);
  const [historyBefore, setHistoryBefore] = useState<number | null>(null);
  const [historyTruncated, setHistoryTruncated] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [historyEpoch, setHistoryEpoch] = useState(0);
  const [intentExpanded, setIntentExpanded] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [actionError, setActionError] = useState("");
  const [dialogMode, setDialogMode] = useState<"edit" | "cancel" | null>(null);
  const commandRef = useRef<
    { fingerprint: string; commandId: string } | undefined
  >(undefined);

  const currentItem =
    detailItem && detailItem.id === selectedId ? detailItem : selectedSummary;

  // Fetch exact routine detail + initial run history on selection change.
  useEffect(() => {
    setIntentExpanded(false);
    setActionError("");
    if (!active || !selectedId || !client.online) {
      setDetailItem(undefined);
      setRuns([]);
      setHistoryBefore(null);
      setHistoryTruncated(false);
      setDetailError("");
      setHistoryError("");
      return;
    }
    const ctl = new AbortController();
    setDetailError("");
    setHistoryError("");
    setHistoryLoading(true);
    setRuns([]);
    setHistoryBefore(null);
    setHistoryTruncated(false);

    void invoke(identity, { request: { action: "get", id: selectedId } }, ctl.signal)
      .then((v) => {
        if (!ctl.signal.aborted) setDetailItem(routineItemSchema.parse(v));
      })
      .catch(() => {
        if (!ctl.signal.aborted) setDetailError(t("tasks.routines.notFoundError"));
      });

    void invoke(
      identity,
      { request: { action: "history", id: selectedId } },
      ctl.signal,
    )
      .then((v) => {
        if (ctl.signal.aborted) return;
        const parsed = routineHistorySchema.parse(v);
        setRuns(normalizeHistoryRuns(parsed));
        setHistoryBefore(parsed.next);
        setHistoryTruncated(Boolean(parsed.truncated));
      })
      .catch((e) => {
        if (!ctl.signal.aborted) setHistoryError(errorText(e));
      })
      .finally(() => {
        if (!ctl.signal.aborted) setHistoryLoading(false);
      });

    return () => ctl.abort();
  }, [active, client.online, identity, selectedId, historyEpoch]);

  async function loadOlderHistory() {
    if (!selectedId || historyBefore == null || historyLoading || !client.online)
      return;
    setHistoryLoading(true);
    setHistoryError("");
    try {
      const parsed = routineHistorySchema.parse(
        await invoke(identity, {
          request: { action: "history", id: selectedId, before: historyBefore },
        }),
      );
      setRuns((prev) => mergeRuns(prev, normalizeHistoryRuns(parsed)));
      setHistoryBefore(parsed.next);
      setHistoryTruncated(Boolean(parsed.truncated));
    } catch (e) {
      setHistoryError(errorText(e));
    } finally {
      setHistoryLoading(false);
    }
  }

  async function mutateSelected(request: RoutineWrite) {
    if (!currentItem || mutating) return;
    setMutating(true);
    setActionError("");
    const fingerprint = JSON.stringify(request);
    if (commandRef.current?.fingerprint !== fingerprint) {
      commandRef.current = { fingerprint, commandId: crypto.randomUUID() };
    }
    try {
      const result = routineResultSchema.parse(
        await invoke(identity, {
          request,
          commandId: commandRef.current.commandId,
        }),
      );
      setDetailItem(result.item);
      setDialogMode(null);
      nav?.refresh();
      if (request.action === "run") {
        actions?.notify(t("tasks.routines.runSubmittedNotice"));
      }
      if (!result.confirmed) {
        setActionError(t("tasks.routines.unconfirmedError"));
      }
      commandRef.current = undefined;
    } catch (e) {
      setActionError(errorText(e));
      nav?.refresh();
    } finally {
      setMutating(false);
    }
  }

  if (!active || !nav) return null;

  const add = () => nav.create(projectId);
  const selectFeed = () => {
    setSelection(FEED_SELECTION);
    setMobileDetailOpen(true);
  };
  const selectRoutine = (id: string) => {
    setSelection(id);
    setMobileDetailOpen(true);
  };

  const recurringItems = items.filter(
    (item) => item.intervalSeconds != null && isActiveRoutine(item),
  );
  const upcomingItems = items.filter(
    (item) => item.intervalSeconds == null && isActiveRoutine(item),
  );
  const inactiveItems = items.filter((item) => !isActiveRoutine(item));
  const inactiveSelected =
    selectedId != null && inactiveItems.some((item) => item.id === selectedId);

  const tools = (
    <div className="ml-auto flex items-center gap-2">
      <Button
        size="icon-sm"
        variant="ghost"
        className="icon-button"
        aria-label={t("tasks.routines.refreshAria")}
        title={t("tasks.routines.refreshAria")}
        disabled={loading || !client.online}
        onClick={refresh}
      >
        <RefreshCw
          className={loading ? "spin" : undefined}
          aria-hidden="true"
        />
      </Button>
      <CollectionCreateButton
        label={t("tasks.routines.addLabel")}
        text={t("tasks.routines.addShort")}
        onClick={add}
        disabled={!client.online}
      />
    </div>
  );

  const renderRailRow = (item: RoutineItem) => {
    const selected = selection === item.id;
    const pulse = latestByRoutine.get(item.id);
    return (
      <li key={item.id} className="min-w-0">
        <Button
          type="button"
          variant="ghost"
          className={`routine-rail-item h-auto w-full items-start justify-start whitespace-normal text-left font-normal${selected ? " is-selected" : ""}`}
          aria-current={selected ? "page" : undefined}
          onClick={() => selectRoutine(item.id)}
        >
          <span className="routine-rail-icon" aria-hidden="true">
            {item.intervalSeconds ? <Repeat2 /> : <Clock3 />}
          </span>
          <span className="routine-rail-copy">
            <span className="routine-rail-title">{item.title}</span>
            <span className="routine-rail-meta tabular-nums">
              {frequency(item.intervalSeconds)} · {scheduleStatus(item)}
            </span>
            {pulse && (
              <span
                className={`routine-rail-pulse tabular-nums is-${pulse.outcome}`}
              >
                {t("tasks.routines.feedPulse", {
                  time: formatRunTime(pulse.endedAt ?? pulse.startedAt),
                  outcome:
                    pulse.outcome === "silent" && pulse.mindUpdates.length > 0
                      ? t("tasks.routines.mindUpdated")
                      : outcomeLabel(pulse.outcome),
                })}
              </span>
            )}
          </span>
        </Button>
      </li>
    );
  };

  const mutable =
    currentItem &&
    (currentItem.status === "queued" || currentItem.status === "paused");
  const detailOptions: ComposerOption[] = [];
  if (
    currentItem &&
    currentItem.status !== "pending" &&
    currentItem.status !== "unavailable" &&
    mutable
  ) {
    detailOptions.push({
      label: t("tasks.routines.headingCancel"),
      icon: <CircleX aria-hidden="true" />,
      destructive: true,
      onSelect: () => setDialogMode("cancel"),
    });
  }
  const longIntent = Boolean(
    currentItem &&
      (currentItem.intent.length > 140 ||
        currentItem.intent.split("\n").length > 3),
  );

  return (
    <section
      className="routines-workspace-root"
      aria-label={t("tasks.routines.workspaceAria")}
    >
      {toolbarTarget ? createPortal(tools, toolbarTarget) : tools}
      {!items.length && !error && !loading && (
        <div className="routines-empty-wrap">
          <EmptyState
            icon={<CalendarClock className="w-4 h-4" aria-hidden="true" />}
            title={t("tasks.routines.emptyTitle")}
            description={t("tasks.routines.emptyDesc")}
            action={
              <Button
                variant="secondary"
                size="sm"
                className="secondary-action"
                onClick={add}
                disabled={!client.online}
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                {t("tasks.routines.addFirst")}
              </Button>
            }
          />
        </div>
      )}
      {error && !items.length && (
        <div className="routines-empty-wrap">
          <FieldError>
            {error}{" "}
            <Button
              variant="link"
              onClick={refresh}
              disabled={!client.online || loading}
            >
              {t("tasks.common.retry")}
            </Button>
          </FieldError>
        </div>
      )}
      {loading && !items.length && (
        <div className="routines-empty-wrap">
          <p className="muted" role="status">
            {t("tasks.common.loading")}
          </p>
        </div>
      )}
      {items.length > 0 && (
        <div
          className={`routines-workspace${mobileDetailOpen ? " is-detail-open" : ""}`}
        >
          <nav
            className="routines-rail"
            aria-label={t("tasks.routines.myRoutines")}
          >
            <Button
              type="button"
              variant="ghost"
              className={`routine-rail-feed h-auto w-full justify-start whitespace-normal text-left${selection === FEED_SELECTION ? " is-selected" : ""}`}
              aria-current={selection === FEED_SELECTION ? "page" : undefined}
              onClick={selectFeed}
            >
              <Sparkles className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="routine-rail-feed-label">
                {t("tasks.routines.feedTab")}
              </span>
              {feedState.entries.length > 0 && (
                <span className="routine-rail-count tabular-nums">
                  {feedState.entries.length}
                </span>
              )}
            </Button>

            <h2 className="sr-only">{t("tasks.routines.myRoutines")}</h2>

            {recurringItems.length > 0 && (
              <div className="routine-rail-group">
                <h3 className="routine-rail-group-title">
                  {t("tasks.routines.groupRecurring")}
                </h3>
                <ul className="routine-rail-list">
                  {recurringItems.map(renderRailRow)}
                </ul>
              </div>
            )}

            {upcomingItems.length > 0 && (
              <div className="routine-rail-group">
                <h3 className="routine-rail-group-title">
                  {t("tasks.routines.groupUpcoming")}
                </h3>
                <ul className="routine-rail-list">
                  {upcomingItems.map(renderRailRow)}
                </ul>
              </div>
            )}

            {inactiveItems.length > 0 && (
              <details
                className="routine-rail-group routine-rail-inactive"
                open={inactiveSelected || undefined}
              >
                <summary className="routine-rail-group-summary">
                  {t("tasks.routines.groupInactive")}
                  <span className="tabular-nums">{inactiveItems.length}</span>
                </summary>
                <ul className="routine-rail-list">
                  {inactiveItems.map(renderRailRow)}
                </ul>
              </details>
            )}

            {error && (
              <FieldError className="px-2">
                {error}{" "}
                <Button
                  variant="link"
                  onClick={refresh}
                  disabled={!client.online || loading}
                >
                  {t("tasks.common.retry")}
                </Button>
              </FieldError>
            )}

            {loading ? (
              <p className="muted routine-rail-status" role="status">
                {t("tasks.common.loading")}
              </p>
            ) : (
              next && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="routine-rail-more"
                  onClick={more}
                >
                  {t("tasks.routines.loadMore")}
                </Button>
              )
            )}
          </nav>

          <div className="routines-stage">
            <div className="routines-mobile-back">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setMobileDetailOpen(false)}
              >
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                {t("tasks.routines.backToList")}
              </Button>
            </div>

            {selection === FEED_SELECTION ? (
              <div className="routines-stage-inner">
                <header className="routines-stage-header">
                  <div className="routines-stage-heading">
                    <h2 className="routines-stage-title">
                      {t("tasks.routines.feedTab")}
                    </h2>
                  </div>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    className="icon-button"
                    aria-label={t("tasks.routines.refreshHistoryAria")}
                    title={t("tasks.routines.refreshHistoryAria")}
                    disabled={feedState.loading || !client.online}
                    onClick={() => setFeedEpoch((v) => v + 1)}
                  >
                    <RefreshCw
                      className={feedState.loading ? "spin" : undefined}
                      aria-hidden="true"
                    />
                  </Button>
                </header>

                {feedState.error && <FieldError>{feedState.error}</FieldError>}

                {feedState.loading && !feedState.entries.length && (
                  <p className="muted routines-stage-status" role="status">
                    {t("tasks.common.loading")}
                  </p>
                )}

                {!feedState.loading &&
                  !feedState.error &&
                  !feedState.entries.length && (
                    <div className="routines-feed-empty">
                      <EmptyState
                        icon={<Sparkles className="w-4 h-4" aria-hidden="true" />}
                        title={t("tasks.routines.noRecentRuns")}
                        description={t("tasks.routines.noRecentRunsDesc")}
                      />
                    </div>
                  )}

                {feedState.entries.length > 0 && (
                  <div className="routine-run-stream">
                    {feedState.entries.map((entry) => {
                      const routineItem = items.find(
                        (item) => item.id === entry.routineId,
                      );
                      return (
                        <RoutineRunCard
                          key={`${entry.routineId}:${entry.run.id}`}
                          client={client}
                          routineId={entry.routineId}
                          routineTitle={entry.routineTitle}
                          projectId={routineItem?.projectId ?? projectId}
                          run={entry.run}
                          showRoutineHeader
                          onSelectRoutine={selectRoutine}
                        />
                      );
                    })}
                    {feedState.truncated && (
                      <p className="routine-stream-note muted">
                        {t("tasks.routines.feedTruncated")}
                      </p>
                    )}
                  </div>
                )}
              </div>
            ) : currentItem ? (
              <div className="routines-stage-inner">
                <header className="routines-detail-header">
                  <div className="routines-detail-head-copy">
                    <h2 className="routines-detail-title">
                      {currentItem.title}
                    </h2>
                    <p className="routines-detail-meta tabular-nums">
                      <span
                        className={`routine-status-text is-${currentItem.status}`}
                      >
                        {routineStatusLabel(currentItem.status)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{frequency(currentItem.intervalSeconds)}</span>
                      {currentItem.status === "queued" && currentItem.nextAt && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>
                            {t("tasks.routines.nextAt", {
                              time: time(currentItem.nextAt),
                            })}
                          </span>
                        </>
                      )}
                    </p>
                  </div>

                  <div className="routines-detail-actions">
                    {currentItem.status === "pending" ? (
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        disabled={mutating || !client.online}
                        onClick={() =>
                          void mutateSelected({
                            action: "retry",
                            id: currentItem.id,
                            revision: currentItem.revision,
                          })
                        }
                      >
                        {t("tasks.routines.verifyRetry")}
                      </Button>
                    ) : currentItem.status === "unavailable" ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={mutating || !client.online}
                        onClick={() => {
                          refresh?.();
                          setHistoryEpoch((v) => v + 1);
                        }}
                      >
                        {t("tasks.routines.reload")}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        disabled={mutating || !client.online}
                        onClick={() =>
                          void mutateSelected({
                            action: "run",
                            id: currentItem.id,
                            revision: currentItem.revision,
                          })
                        }
                      >
                        {t("tasks.routines.runOnce")}
                      </Button>
                    )}

                    {mutable && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={mutating || !client.online}
                        onClick={() =>
                          void mutateSelected({
                            action:
                              currentItem.status === "paused"
                                ? "resume"
                                : "pause",
                            id: currentItem.id,
                            revision: currentItem.revision,
                          })
                        }
                      >
                        {currentItem.status === "paused" ? (
                          <Play className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        {currentItem.status === "paused"
                          ? t("tasks.routines.resume")
                          : t("tasks.routines.pause")}
                      </Button>
                    )}

                    {currentItem.status !== "pending" &&
                      currentItem.status !== "unavailable" &&
                      currentItem.status !== "paused" && (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={mutating || !client.online}
                          onClick={() => setDialogMode("edit")}
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                          {mutable
                            ? t("tasks.common.edit")
                            : t("tasks.routines.reschedule")}
                        </Button>
                      )}

                    {detailOptions.length > 0 && (
                      <ComposerOptions
                        label={t("tasks.routines.moreActionsAria")}
                        menuLabel={t("tasks.routines.moreActionsMenu")}
                        below
                        triggerClassName="icon-button"
                        triggerDisabled={mutating || !client.online}
                        options={detailOptions}
                      />
                    )}
                  </div>
                </header>

                {actionError && <FieldError>{actionError}</FieldError>}
                {detailError && <FieldError>{detailError}</FieldError>}

                <section
                  className="routine-intent-block"
                  aria-label={t("tasks.routines.intentHeading")}
                >
                  <p
                    className={`routine-intent-text${longIntent && !intentExpanded ? " is-clamped" : ""}`}
                  >
                    {currentItem.intent}
                  </p>
                  <div className="routine-intent-footer">
                    <span className="routine-intent-model">
                      {currentItem.model ?? t("tasks.common.defaultModel")}
                    </span>
                    <div className="routine-intent-links">
                      {longIntent && (
                        <Button
                          type="button"
                          variant="link"
                          size="xs"
                          className="routine-text-link h-auto p-0"
                          onClick={() => setIntentExpanded((v) => !v)}
                        >
                          {intentExpanded
                            ? t("tasks.routines.collapseIntent")
                            : t("tasks.routines.showFullIntent")}
                        </Button>
                      )}
                      {currentItem.inputId && (
                        <Button
                          type="button"
                          variant="link"
                          size="xs"
                          className="routine-text-link h-auto p-0"
                          onClick={() =>
                            void actions?.source({
                              kind: "routine",
                              id: currentItem.id,
                            })
                          }
                        >
                          <MessageSquareReply
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          {t("tasks.routines.backToMessage")}
                        </Button>
                      )}
                    </div>
                  </div>
                </section>

                <section
                  className="routine-history-section"
                  aria-label={t("tasks.routines.headingHistory")}
                >
                  <div className="routine-history-heading">
                    <h3>{t("tasks.routines.headingHistory")}</h3>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      className="icon-button"
                      title={t("tasks.routines.refreshHistoryAria")}
                      aria-label={t("tasks.routines.refreshHistoryAria")}
                      disabled={historyLoading || !client.online}
                      onClick={() => setHistoryEpoch((v) => v + 1)}
                    >
                      <RefreshCw
                        className={historyLoading ? "spin" : undefined}
                        aria-hidden="true"
                      />
                    </Button>
                  </div>

                  {historyError && <FieldError>{historyError}</FieldError>}

                  {!runs.length && !historyLoading && !historyError && (
                    <p className="routine-stream-note muted">
                      {historyBefore != null
                        ? t("tasks.routines.historyPageEmpty")
                        : t("tasks.routines.historyEmpty")}
                    </p>
                  )}

                  {runs.length > 0 && (
                    <div className="routine-run-stream">
                      {runs.map((run) => (
                        <RoutineRunCard
                          key={run.id}
                          client={client}
                          routineId={currentItem.id}
                          routineTitle={currentItem.title}
                          projectId={currentItem.projectId}
                          run={run}
                        />
                      ))}
                    </div>
                  )}

                  {historyTruncated && historyBefore != null && (
                    <p className="routine-stream-note muted">
                      {t("tasks.routines.truncatedHistoryHint")}
                    </p>
                  )}

                  {historyBefore != null && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={historyLoading}
                      onClick={() => void loadOlderHistory()}
                    >
                      {t("tasks.routines.olderHistory")}
                    </Button>
                  )}

                  {historyLoading && (
                    <p className="muted routines-stage-status" role="status">
                      {t("tasks.common.loading")}
                    </p>
                  )}
                </section>
              </div>
            ) : detailError ? (
              <div className="routines-stage-inner">
                <FieldError>{detailError}</FieldError>
              </div>
            ) : (
              <div className="routines-stage-inner">
                <p className="muted routines-stage-status" role="status">
                  {t("tasks.routines.selectPrompt")}
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {dialogMode === "edit" && currentItem && (
        <Dialog
          size="md"
          className="open:flex flex-col overflow-hidden"
          aria-label={t("tasks.routines.headingEdit")}
          busy={mutating}
          onClose={() => !mutating && setDialogMode(null)}
        >
          <RuleEditor
            header={
              <DialogHeader>
                <DialogTitle className="truncate">
                  {t("tasks.routines.headingEdit")}
                </DialogTitle>
                <div className="dialog-actions">
                  <DialogClose
                    disabled={mutating}
                    onClick={() => setDialogMode(null)}
                  />
                </div>
              </DialogHeader>
            }
            item={currentItem}
            busy={mutating}
            error={actionError}
            back={() => setDialogMode(null)}
            save={(spec) =>
              void mutateSelected({
                action: "update",
                id: currentItem.id,
                revision: currentItem.revision,
                ...spec,
              })
            }
          />
        </Dialog>
      )}

      {dialogMode === "cancel" && currentItem && (
        <Dialog
          size="sm"
          className="open:flex flex-col overflow-hidden"
          aria-label={t("tasks.routines.headingCancel")}
          busy={mutating}
          onClose={() => !mutating && setDialogMode(null)}
        >
          <DialogHeader>
            <DialogTitle className="truncate">
              {t("tasks.routines.headingCancel")}
            </DialogTitle>
            <div className="dialog-actions">
              <DialogClose
                disabled={mutating}
                onClick={() => setDialogMode(null)}
              />
            </div>
          </DialogHeader>
          <DialogBody className="gap-2">
            <p className="wrap-anywhere text-base font-medium">
              {currentItem.title}
            </p>
            <DialogDescription>
              {t("tasks.routines.cancelDesc")}
            </DialogDescription>
            {actionError && <FieldError>{actionError}</FieldError>}
          </DialogBody>
          <DialogFooter>
            <Button
              variant="secondary"
              onClick={() => setDialogMode(null)}
              disabled={mutating}
              autoFocus
            >
              {t("tasks.routines.keepSchedule")}
            </Button>
            <Button
              variant="destructive"
              disabled={mutating}
              onClick={() =>
                void mutateSelected({
                  action: "cancel",
                  id: currentItem.id,
                  revision: currentItem.revision,
                })
              }
            >
              {mutating
                ? t("tasks.routines.cancelling")
                : t("tasks.routines.confirmCancel")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </section>
  );
}

type Mode = "detail" | "edit" | "history" | "cancel";
function RoutineDialog({
  client,
  target,
  close,
}: ClientProps & { target: Open; close: () => void }) {
  const locale = useLocale();
  const identity = client.boot!.csrfToken;
  const nav = useRoutines()!;
  const actions = useResourceActions();
  const [item, setItem] = useState<RoutineItem>();
  const [mode, modeTo] = useState<Mode>("id" in target ? "detail" : "edit");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState("");
  const [reload, load] = useState(0);
  const current = useRef(true);
  const [runs, setRuns] = useState<RoutineRun[]>([]);
  const [before, setBefore] = useState<number | null>();
  const command = useRef<
    { fingerprint: string; commandId: string } | undefined
  >(undefined);
  const id = "id" in target ? target.id : undefined;
  useEffect(() => {
    current.current = true;
    const ctl = new AbortController();
    if (id || reload) {
      setError("");
      void invoke(
        identity,
        { request: { action: "get", id: id ?? item?.id } },
        ctl.signal,
      )
        .then((v) => {
          if (!ctl.signal.aborted) setItem(routineItemSchema.parse(v));
        })
        .catch(() => {
          if (!ctl.signal.aborted) setError(t("tasks.routines.notFoundError"));
        });
    }
    return () => {
      current.current = false;
      ctl.abort();
    };
  }, [id, identity, reload]);
  const display = (mode: Mode) => {
    setError("");
    modeTo(mode);
  };
  async function change(request: RoutineWrite) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    const fingerprint = JSON.stringify(request);
    if (command.current?.fingerprint !== fingerprint)
      command.current = { fingerprint, commandId: crypto.randomUUID() };
    try {
      const result = routineResultSchema.parse(
        await invoke(identity, {
          request,
          commandId: command.current.commandId,
          projectId: "projectId" in target ? target.projectId : undefined,
        }),
      );
      if (!current.current) return;
      setItem(result.item);
      display("detail");
      nav.refresh();
      if (request.action === "run")
        actions?.notify(t("tasks.routines.runSubmittedNotice"));
      if (!result.confirmed) setError(t("tasks.routines.unconfirmedError"));
      command.current = undefined;
    } catch (e) {
      if (current.current) {
        setError(errorText(e));
        nav.refresh();
      }
    } finally {
      pending.current = false;
      if (current.current) setBusy(false);
    }
  }
  async function history(older = false) {
    if (!item || busy) return;
    display("history");
    setBusy(true);
    if (!older) {
      setRuns([]);
      setBefore(undefined);
    }
    try {
      const result = routineHistorySchema.parse(
        await invoke(identity, {
          request: {
            action: "history",
            id: item.id,
            before: older ? before : undefined,
          },
        }),
      );
      if (!current.current) return;
      const incoming = normalizeHistoryRuns(result);
      setRuns((previous) =>
        older ? mergeRuns(previous, incoming) : incoming,
      );
      setBefore(result.next);
    } catch (e) {
      if (current.current) setError(errorText(e));
    } finally {
      if (current.current) setBusy(false);
    }
  }
  const back = () => (item ? display("detail") : close());
  const mutable =
    item && (item.status === "queued" || item.status === "paused");
  const act = (action: "run" | "pause" | "resume" | "retry" | "cancel") =>
    item && void change({ action, id: item.id, revision: item.revision });
  const heading =
    mode === "edit"
      ? item
        ? t("tasks.routines.headingEdit")
        : t("tasks.routines.headingAdd")
      : mode === "history"
        ? t("tasks.routines.headingHistory")
        : mode === "cancel"
          ? t("tasks.routines.headingCancel")
          : (item?.title ??
            (locale === "en" ? routinesName.en : routinesName.zh));
  const options: ComposerOption[] = [];
  if (item && item.status !== "pending" && item.status !== "unavailable") {
    if (item.status !== "paused") {
      options.push({
        label: mutable
          ? t("tasks.common.edit")
          : t("tasks.routines.reschedule"),
        icon: <Pencil aria-hidden="true" />,
        onSelect: () => display("edit"),
      });
    }
    if (mutable) {
      const paused = item.status === "paused";
      options.push(
        {
          label: paused
            ? t("tasks.routines.resume")
            : t("tasks.routines.pause"),
          icon: paused ? (
            <Play aria-hidden="true" />
          ) : (
            <Pause aria-hidden="true" />
          ),
          onSelect: () => act(paused ? "resume" : "pause"),
        },
        {
          label: t("tasks.routines.headingCancel"),
          icon: <CircleX aria-hidden="true" />,
          destructive: true,
          onSelect: () => display("cancel"),
        },
      );
    }
  }

  const header = (
    <DialogHeader>
      <DialogTitle className="truncate" title={heading}>
        {heading}
      </DialogTitle>
      <div className="dialog-actions">
        {mode === "detail" && options.length > 0 && (
          <ComposerOptions
            label={t("tasks.routines.moreActionsAria")}
            menuLabel={t("tasks.routines.moreActionsMenu")}
            below
            triggerClassName="icon-button"
            triggerDisabled={busy || !client.online}
            options={options}
          />
        )}
        {mode === "history" && (
          <Button
            size="icon"
            variant="ghost"
            className="icon-button"
            title={t("tasks.routines.refreshHistoryAria")}
            aria-label={t("tasks.routines.refreshHistoryAria")}
            disabled={busy || !client.online}
            onClick={() => void history()}
          >
            <RefreshCw
              className={busy ? "spin" : undefined}
              aria-hidden="true"
            />
          </Button>
        )}
        <DialogClose disabled={busy} onClick={close} />
      </div>
    </DialogHeader>
  );
  return (
    <Dialog
      size={mode === "cancel" ? "sm" : "md"}
      className="open:flex flex-col overflow-hidden"
      aria-label={heading}
      busy={busy}
      onCancel={(event) => {
        if (mode !== "detail" && item) {
          event.preventDefault();
          if (!busy) back();
        }
      }}
      onClose={close}
    >
      {mode === "edit" ? (
        <RuleEditor
          header={header}
          item={item}
          busy={busy}
          error={error}
          back={back}
          save={(s) =>
            void change(
              item
                ? {
                    action: "update",
                    id: item.id,
                    revision: item.revision,
                    ...s,
                  }
                : { action: "create", ...s },
            )
          }
        />
      ) : (
        <>
          {header}
          <DialogBody className="gap-2">
            {mode === "history" ? (
              <>
                {!runs.length && !busy && !error && (
                  <DialogDescription>
                    {before
                      ? t("tasks.routines.historyPageEmpty")
                      : t("tasks.routines.historyEmpty")}
                  </DialogDescription>
                )}
                {runs.length > 0 && item && (
                  <div className="routine-run-stream is-compact">
                    {runs.map((run) => (
                      <RoutineRunCard
                        key={run.id}
                        client={client}
                        routineId={item.id}
                        routineTitle={item.title}
                        projectId={item.projectId}
                        run={run}
                        onActionDone={close}
                      />
                    ))}
                  </div>
                )}
                {before != null && (
                  <Button
                    variant="ghost"
                    onClick={() => void history(true)}
                    disabled={busy}
                  >
                    {t("tasks.routines.olderHistory")}
                  </Button>
                )}
                {busy && (
                  <DialogDescription role="status">
                    {t("tasks.common.loading")}
                  </DialogDescription>
                )}
              </>
            ) : mode === "cancel" ? (
              <>
                <p className="wrap-anywhere text-base font-medium">
                  {item?.title}
                </p>
                <DialogDescription>
                  {t("tasks.routines.cancelDesc")}
                </DialogDescription>
              </>
            ) : item ? (
              <>
                <DialogDescription className="flex items-center gap-2 tabular-nums">
                  <CalendarClock
                    className="h-4 w-4 shrink-0"
                    aria-hidden="true"
                  />
                  {when(item)}
                </DialogDescription>
                <p className="whitespace-pre-wrap wrap-anywhere text-base leading-relaxed">
                  {item.intent}
                </p>
                <DialogDescription className="wrap-anywhere">
                  {t("tasks.routines.savedInHistory", {
                    model: item.model ?? t("tasks.common.defaultModel"),
                  })}
                </DialogDescription>
                <div className="flex flex-wrap items-center gap-2">
                  {item.inputId && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        close();
                        void actions?.source({ kind: "routine", id: item.id });
                      }}
                    >
                      <MessageSquareReply size={16} aria-hidden="true" />
                      {t("tasks.routines.backToMessage")}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => nav.openInWorkspace(item.id)}
                  >
                    <ChevronRight size={16} aria-hidden="true" />
                    {t("tasks.routines.openInWorkspace")}
                  </Button>
                </div>
              </>
            ) : !error ? (
              <DialogDescription role="status">
                {t("tasks.common.loading")}
              </DialogDescription>
            ) : null}
            {error && <FieldError>{error}</FieldError>}
          </DialogBody>
          {(mode !== "detail" || item || error) && (
            <DialogFooter>
              {mode === "history" ? (
                <Button variant="secondary" onClick={back} disabled={busy}>
                  {t("tasks.common.back")}
                </Button>
              ) : mode === "cancel" ? (
                <>
                  <Button
                    variant="secondary"
                    onClick={back}
                    disabled={busy}
                    autoFocus
                  >
                    {t("tasks.routines.keepSchedule")}
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={busy}
                    onClick={() => act("cancel")}
                  >
                    {busy
                      ? t("tasks.routines.cancelling")
                      : t("tasks.routines.confirmCancel")}
                  </Button>
                </>
              ) : (
                <>
                  {item && (
                    <Button
                      variant="secondary"
                      onClick={() => void history()}
                      disabled={busy}
                    >
                      <History className="h-3.5 w-3.5" aria-hidden="true" />
                      {t("tasks.routines.headingHistory")}
                    </Button>
                  )}
                  {item?.status === "pending" ? (
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => act("retry")}
                    >
                      {t("tasks.routines.verifyRetry")}
                    </Button>
                  ) : !item || item.status === "unavailable" ? (
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => load((v) => v + 1)}
                    >
                      {t("tasks.routines.reload")}
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => act("run")}
                    >
                      {t("tasks.routines.runOnce")}
                    </Button>
                  )}
                </>
              )}
            </DialogFooter>
          )}
        </>
      )}
    </Dialog>
  );
}

function RuleEditor({
  header,
  item,
  busy,
  save,
  back,
  error,
}: {
  header: ReactNode;
  item?: RoutineItem;
  busy: boolean;
  save: (value: RoutineSpec) => void;
  back: () => void;
  error: string;
}) {
  useLocale();
  const helpId = useId();
  const errorId = useId();
  const repeatGroupId = useId();
  const dateField = useRef<HTMLInputElement>(null);
  const feedback = useRef<HTMLParagraphElement>(null);
  const [title, setTitle] = useState(item?.title ?? "");
  const [intent, setIntent] = useState(item?.intent ?? "");
  const [date, setDate] = useState(() =>
    localTime(item?.nextAt ?? new Date(Date.now() + 3600000).toISOString()),
  );
  const [model, setModel] = useState(item?.model ?? "");
  const [models, setModels] = useState<ModelCatalog["options"]>([]);
  const [period, setPeriod] = useState(item?.intervalSeconds ?? 0);
  const [invalid, showInvalid] = useState(false);

  useEffect(() => {
    if (invalid) dateField.current?.focus();
    feedback.current?.scrollIntoView({ block: "nearest" });
  }, [error, invalid]);
  useEffect(() => {
    const ctl = new AbortController();
    void applicationCall("models", undefined, { signal: ctl.signal })
      .then((value) => {
        if (!ctl.signal.aborted)
          setModels(modelCatalogSchema.parse(value).options);
      })
      .catch(() => {});
    return () => ctl.abort();
  }, []);

  const intervalOptions = CORE_INTERVALS.includes(
    period as (typeof CORE_INTERVALS)[number],
  )
    ? [...CORE_INTERVALS]
    : [...CORE_INTERVALS, period];

  const parsedDate = date ? new Date(date) : null;
  const dateValid = parsedDate != null && !Number.isNaN(parsedDate.getTime());
  const scheduleSummary = dateValid
    ? period > 0
      ? t("tasks.routines.schedulePreviewRecurring", {
          time: time(parsedDate.toISOString()),
          freq: frequency(period),
        })
      : t("tasks.routines.schedulePreviewOnce", {
          time: time(parsedDate.toISOString()),
        })
    : "";

  const templates = [
    {
      key: "daily",
      title: t("tasks.routines.templateDailyTitle"),
      intent: t("tasks.routines.templateDailyIntent"),
      period: 86400,
      preset: "tomorrow" as const,
    },
    {
      key: "weekly",
      title: t("tasks.routines.templateWeeklyTitle"),
      intent: t("tasks.routines.templateWeeklyIntent"),
      period: 604800,
      preset: "monday" as const,
    },
    {
      key: "reminder",
      title: t("tasks.routines.templateReminderTitle"),
      intent: t("tasks.routines.templateReminderIntent"),
      period: 0,
      preset: "hour" as const,
    },
  ];

  return (
    <form
      className="flex flex-col gap-2 flex-1 min-h-0"
      onSubmit={(e) => {
        e.preventDefault();
        if (busy || !intent.trim() || !title.trim()) return;
        if (!(new Date(date).getTime() > Date.now())) {
          showInvalid(true);
          return;
        }
        save({
          title: title.trim(),
          intent: intent.trim(),
          notBefore: new Date(date).toISOString(),
          intervalSeconds: period || null,
          model: model || null,
        });
      }}
    >
      {header}
      <DialogBody className="gap-3">
        {!item && (
          <div className="routine-templates-row">
            <span className="routine-templates-label">
              {t("tasks.routines.templatesLabel")}
            </span>
            <div className="routine-chip-group">
              {templates.map((tpl) => (
                <Button
                  key={tpl.key}
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="routine-preset-chip h-auto"
                  disabled={busy}
                  onClick={() => {
                    setTitle(tpl.title);
                    setIntent(tpl.intent);
                    setPeriod(tpl.period);
                    setDate(nextPresetDate(tpl.preset));
                    showInvalid(false);
                  }}
                >
                  {tpl.title}
                </Button>
              ))}
            </div>
          </div>
        )}

        <Field>
          {t("tasks.routines.fieldName")}
          <Input
            autoFocus
            value={title}
            disabled={busy}
            required
            maxLength={120}
            placeholder={t("tasks.routines.fieldNamePlaceholder")}
            onChange={(e) => setTitle(e.target.value)}
          />
        </Field>
        <Field>
          {t("tasks.routines.fieldIntent")}
          <Textarea
            required
            value={intent}
            disabled={busy}
            maxLength={4000}
            rows={3}
            placeholder={t("tasks.routines.fieldIntentPlaceholder")}
            onChange={(e) => setIntent(e.target.value)}
          />
        </Field>

        <fieldset
          className="routine-rhythm-fieldset"
          aria-labelledby={repeatGroupId}
        >
          <legend id={repeatGroupId} className="routine-rhythm-legend">
            {t("tasks.routines.fieldRepeat")}
          </legend>
          <div className="routine-rhythm-segmented" role="radiogroup">
            {intervalOptions.map((n) => {
              const checked = period === n;
              return (
                <label
                  key={n}
                  className={`routine-rhythm-option${checked ? " is-selected" : ""}`}
                >
                  <Radio
                    name="routine-interval"
                    className="sr-only"
                    value={n}
                    checked={checked}
                    disabled={busy}
                    onChange={() => setPeriod(n)}
                  />
                  <span>{frequency(n)}</span>
                </label>
              );
            })}
          </div>
        </fieldset>

        <Field>
          {t("tasks.routines.fieldFirstRun")}
          <Input
            ref={dateField}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? errorId : scheduleSummary ? helpId : undefined}
            required
            type="datetime-local"
            value={date}
            onChange={(e) => {
              setDate(e.target.value);
              showInvalid(false);
            }}
            onBlur={() => {
              if (date && !(new Date(date).getTime() > Date.now())) {
                showInvalid(true);
              }
            }}
            disabled={busy}
          />
        </Field>
        <div className="routine-chip-group">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="routine-preset-chip h-auto"
            disabled={busy}
            onClick={() => {
              setDate(nextPresetDate("hour"));
              showInvalid(false);
            }}
          >
            {t("tasks.routines.quickInOneHour")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="routine-preset-chip h-auto"
            disabled={busy}
            onClick={() => {
              setDate(nextPresetDate("tomorrow"));
              showInvalid(false);
            }}
          >
            {t("tasks.routines.quickTomorrowMorning")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="routine-preset-chip h-auto"
            disabled={busy}
            onClick={() => {
              setDate(nextPresetDate("monday"));
              showInvalid(false);
            }}
          >
            {t("tasks.routines.quickNextMonday")}
          </Button>
        </div>

        {invalid ? (
          <FieldError ref={feedback} id={errorId}>
            {t("tasks.routines.invalidFutureTime")}
          </FieldError>
        ) : scheduleSummary ? (
          <DialogDescription id={helpId} className="tabular-nums">
            {scheduleSummary}
          </DialogDescription>
        ) : null}

        <Field>
          {t("tasks.routines.fieldModel")}
          <Select
            value={model}
            disabled={busy}
            onChange={(e) => setModel(e.target.value)}
          >
            <option value="">{t("tasks.common.defaultModel")}</option>
            {model && !models.some((m) => m.id === model) && (
              <option value={model}>{model}</option>
            )}
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </Select>
        </Field>
        {!invalid && error && <FieldError ref={feedback}>{error}</FieldError>}
      </DialogBody>
      <DialogFooter>
        <Button
          disabled={busy}
          type="button"
          variant="secondary"
          onClick={back}
        >
          {t("tasks.common.cancel")}
        </Button>
        <Button
          variant="primary"
          type="submit"
          className="primary"
          disabled={busy || !title.trim() || !intent.trim()}
        >
          {busy
            ? t("tasks.routines.confirming")
            : item
              ? t("tasks.common.save")
              : t("tasks.routines.addShort")}
        </Button>
      </DialogFooter>
    </form>
  );
}
