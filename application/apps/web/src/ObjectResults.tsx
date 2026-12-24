import { useState, useEffect, useRef } from "react";
import {
  CalendarClock,
  CheckSquare,
  ChevronRight,
  Folder,
  Link2Off,
  MessageSquareReply,
} from "lucide-react";
import { z } from "zod";
import {
  compareReferences,
  referenceKinds,
  scheduleReferenceSchema,
  type ScheduleReference,
  referencePageSchema,
  referenceSourceSchema,
  type ObjectReference,
  type ReferencePage,
  type SourceRequest,
} from "../../../packages/core/src/object-reference.js";
import { type RuntimeSchedule } from "../../../packages/core/src/conversation.js";
import type { Workspace } from "../../../packages/core/src/model.js";
import {
  actorName,
  localizeActorDisplayName,
  type WorkspaceClient,
} from "./client.js";
import { applicationCall } from "./application-transport.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogHeader,
  DialogTitle,
} from "./components/ui/index.js";
import { ObjectIcon } from "./ui/ObjectIcon.js";
import { useRoutines } from "./features/routines/routine-context.js";
import { useResourceActions, useSourceOption } from "./resource-actions.js";
import { runtimeArrangementLabel } from "./subject-schedules-model.js";
import { RuntimeScheduleActions } from "./features/subject/RuntimeScheduleActions.js";
import {
  isInternalContinuationSchedule,
  type ResultGroup,
} from "./reference-timeline.js";
import { t, useLocale } from "./i18n/index.js";

const sourceResponse = z.object({
  source: referenceSourceSchema,
  schedule: scheduleReferenceSchema.optional(),
});
export async function readReferenceSource(
  identityGeneration: string,
  request: SourceRequest,
) {
  return sourceResponse.parse(
    await applicationCall("references.source", request, {
      identityGeneration,
      signal: AbortSignal.timeout(15000),
    }),
  );
}

// The regular schedule inventory intentionally drops cancelled/finished
// timers. Keep only their exact locators, never intent, status or access.
// A locator is a hint. Rejoin only IDs on the currently readable input page.
// Runtime revalidates both the source event and the session on every lookup.
export function useScheduleReferences(
  client: WorkspaceClient,
  inputIds: string[],
  active: RuntimeSchedule[],
) {
  const { centerId, principalId, actantId, csrfToken } = client.boot!;
  const scope =
    "morphz:timer-links:" + [centerId, principalId, actantId].join(":") + ":";
  const inputs = JSON.stringify(
    inputIds.map((id) => [
      id,
      client.boot?.objectReferences?.[id]?.timerIds ?? [],
    ]),
  );
  const generation = client.conversationSearchGeneration;
  const visible = new Set(inputIds);
  const current = JSON.stringify(
    active
      .filter(
        (row) =>
          (row.notBefore || row.intervalSeconds) &&
          !isInternalContinuationSchedule(row) &&
          visible.has(row.inputId),
      )
      .map((row) => [row.inputId, row.scheduleId]),
  );
  const key = JSON.stringify([csrfToken, scope, generation, inputs, current]);
  const [history, setHistory] = useState<{
    key: string;
    values: ScheduleReference[];
    unavailable: Set<string>;
  }>();
  // Avoid re-reading every completed timer on each new message. Retain only
  // this page's terminal rows, within the same verified access generation.
  const retained = useRef(new Map<string, ScheduleReference>());
  useEffect(() => {
    const index = new Map<string, Set<string>>();
    for (const [inputId, id] of JSON.parse(current) as [string, string][]) {
      if (!index.has(inputId)) index.set(inputId, new Set());
      index.get(inputId)!.add(id);
    }
    const missing: { id: string; inputId: string }[] = [];
    for (const [inputId, known] of JSON.parse(inputs) as [string, string[]][]) {
      const live = index.get(inputId);
      const knownIds = new Set(known);
      try {
        const saved = z
          .array(z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/))
          .parse(JSON.parse(localStorage.getItem(scope + inputId) ?? "[]"));
        for (const id of saved) knownIds.add(id);
        if (live && [...live].some((id) => !saved.includes(id)))
          localStorage.setItem(
            scope + inputId,
            JSON.stringify([...new Set([...saved, ...live])]),
          );
      } catch {
        /* Storage may be disabled. Live receipts remain available. */
      }
      for (const id of knownIds)
        if (!live?.has(id)) missing.push({ id, inputId });
    }
    const cacheKey = (inputId: string, id: string) =>
      JSON.stringify([scope, csrfToken, generation, inputId, id]);
    const keys = new Set(missing.map((row) => cacheKey(row.inputId, row.id)));
    for (const id of retained.current.keys())
      if (!keys.has(id)) retained.current.delete(id);
    if (!missing.length) return;
    let stale = false;
    async function recover() {
      const values: ScheduleReference[] = [];
      const unavailable = new Set<string>();
      for (const locator of missing) {
        if (stale) return;
        const id = cacheKey(locator.inputId, locator.id);
        const previous = retained.current.get(id);
        if (previous) {
          values.push(previous);
          continue;
        }
        try {
          const result = await readReferenceSource(csrfToken, {
            kind: "schedule",
            ...locator,
          });
          if (stale) return;
          const row = result.schedule;
          if (
            result.source.inputId !== locator.inputId ||
            row?.scheduleId !== locator.id ||
            row.inputId !== locator.inputId
          )
            throw Error();
          if (row.internalContinuation === true) {
            try {
              const storageKey = scope + locator.inputId;
              const saved = z
                .array(z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/))
                .parse(JSON.parse(localStorage.getItem(storageKey) ?? "[]"));
              const cleaned = saved.filter((id) => id !== locator.id);
              if (cleaned.length) {
                localStorage.setItem(storageKey, JSON.stringify(cleaned));
              } else {
                localStorage.removeItem(storageKey);
              }
            } catch {
              /* Storage may be disabled. */
            }
            continue;
          }
          values.push(row);
          if (
            row.status === "cancelled" ||
            row.status === "completed" ||
            (row.status === "dispatched" && !row.intervalSeconds)
          )
            retained.current.set(id, row);
        } catch {
          unavailable.add(locator.inputId);
        }
      }
      if (!stale) setHistory({ key, values, unavailable });
    }
    void recover();
    return () => {
      stale = true;
    };
  }, [scope, csrfToken, inputs, current, key]);
  const visibleActive = active.filter(
    (row) => !isInternalContinuationSchedule(row),
  );
  return history?.key === key
    ? {
        timers: [...visibleActive, ...history.values],
        unavailable: history.unavailable,
      }
    : { timers: visibleActive, unavailable: undefined };
}

function getTaskStatus(): Record<string, string> {
  return {
    planned: t("common.objectResults.taskStatus.planned"),
    active: t("common.objectResults.taskStatus.active"),
    waiting: t("common.objectResults.taskStatus.waiting"),
    completed: t("common.objectResults.taskStatus.completed"),
    cancelled: t("common.objectResults.taskStatus.cancelled"),
  };
}
function getReferenceKindName(kind: keyof typeof referenceKinds): string {
  switch (kind) {
    case "content":
      return t("common.objectResults.kind.content");
    case "project":
      return t("common.objectResults.kind.project");
    case "task":
      return t("common.objectResults.kind.task");
    case "routine":
      return t("common.objectResults.kind.routine");
    case "schedule":
      return t("common.objectResults.kind.schedule");
    default:
      return String(kind);
  }
}
const icons = { task: CheckSquare, project: Folder, routine: CalendarClock, schedule: CalendarClock };

export function ScheduleSourceButton({ row }: { row: RuntimeSchedule }) {
  useLocale();
  const action = useSourceOption()({
    kind: "schedule",
    id: row.scheduleId,
    inputId: row.inputId,
  });
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      aria-label={t("common.objectResults.backToSource")}
      title={action.title}
      onClick={action.onSelect}
    >
      {action.icon}
    </Button>
  );
}

function ResultCard({
  client,
  state,
  item,
  onOpen,
}: {
  client: WorkspaceClient;
  state: Workspace;
  item: ObjectReference;
  onOpen: (id: string, revision?: number) => void;
}) {
  useLocale();
  const actions = useResourceActions();
  const routines=useRoutines();
  const [pending, setPending] = useState(false);
  const [detail, setDetail] = useState<ScheduleReference | null>(null);
  if (item.kind === "unavailable") {
    return (
      <div className="delivery-object reference-unavailable">
        <Link2Off aria-hidden />
        <span>{t("common.objectResults.unavailable")}</span>
      </div>
    );
  }
  const { kind, id } = item;
  const artifact =
    kind === "task" || kind === "content"
      ? state.artifacts.find((a) => a.id === id)
      : undefined;
  const entry =
    kind === "content"
      ? client.contentCatalog.find((c) => c.id === id)
      : undefined;
  const project =
    kind === "project" ? state.projects.find((p) => p.id === id) : undefined;
  const unavailable =
    (kind === "content" &&
      (entry?.availability === "deleted" || (!entry && !artifact))) ||
    !!project?.deletedAt;
  if (unavailable)
    return (
      <div className="delivery-object reference-unavailable">
        <Link2Off aria-hidden />
        <span>{t("common.objectResults.unavailable")}</span>
      </div>
    );
  const currentTask =
    kind === "task" &&
    artifact?.content.kind === "task" &&
    artifact.revision >= item.revision
      ? artifact
      : null;
  const currentProject =
    kind === "project" && project && (project.revision ?? 0) >= item.revision
      ? project
      : null;
  const title = currentTask?.title ?? currentProject?.title ?? item.title;
  const Icon = kind === "content" ? null : icons[kind];
  const isDependencyWait =
    item.kind === "schedule" && item.schedule.dependencyThreadIds.length > 0;
  const kindName = isDependencyWait
    ? t("common.objectResults.kind.dependencyWait")
    : getReferenceKindName(kind);
  let label = kindName;
  let extra = "";
  const taskStatus = getTaskStatus();
  if (item.kind === "task") {
    const task =
      currentTask?.content.kind === "task" ? currentTask.content : item;
    label +=
      " · " +
      (task.assigneeId
        ? (() => {
            const collabName = client.collaborators?.find(
              (c) => c.actantId === task.assigneeId,
            )?.name;
            return collabName
              ? localizeActorDisplayName(collabName)
              : actorName(state, task.assigneeId);
          })()
        : t("common.objectResults.unassigned"));
    extra =
      task.delivery === "ready"
        ? t("common.objectResults.awaitingReview")
        : (taskStatus[task.execution] ?? "");
  } else if (item.kind === "project") {
    extra = (currentProject ? currentProject.archivedAt : item.archived)
      ? t("common.objectResults.archived")
      : "";
  } else if (item.kind === "content") {
    label = t("common.objectResults.deliveredContent");
    extra = "v" + item.revision;
    if (item.latestRevision && item.latestRevision > item.revision) {
      label += t("common.objectResults.latestRevision", {
        revision: item.latestRevision,
      });
      extra = t("common.objectResults.snapshotRevision", {
        revision: item.revision,
      });
    }
  } else if(item.kind==="schedule") {
    label += " · " + runtimeArrangementLabel(item.schedule);
  }
  async function open() {
    if (pending || !actions) return;
    if(item.kind==="routine"){routines?.detail(item.id);return;}
    if (item.kind === "content") {
      onOpen(
        item.id,
        referenceKinds.content.versioned ? item.revision : undefined,
      );
      return;
    }
    setPending(true);
    try {
      if (item.kind === "schedule") {
        const auth = client.boot!.csrfToken;
        const { schedule } = await readReferenceSource(auth, {
          kind: "schedule",
          id: item.id,
          inputId: item.inputId,
        });
        if (client.getSnapshot()?.csrfToken !== auth) return;
        if (
          !schedule ||
          schedule.scheduleId !== item.id ||
          schedule.threadId !== item.schedule.threadId
        )
          throw Error();
        setDetail({ ...item.schedule, ...schedule });
      } else if (item.kind !== "unavailable")
        await actions.open({
          kind: referenceKinds[item.kind].target,
          id: item.id,
        });
    } catch {
      actions.notify(t("common.objectResults.openUnavailable"));
    } finally {
      setPending(false);
    }
  }
  const row =
    item.kind === "schedule" && detail && item.revision >= detail.revision
      ? item.schedule
      : detail;
  return (
    <>
      <Button
        unstyled
        className="delivery-object"
        disabled={pending}
        aria-label={
          kind === "content"
            ? t("common.objectResults.openDeliveryAriaLabel", { title })
            : t("common.objectResults.openKindAriaLabel", {
                kind: kindName,
                title,
              })
        }
        onClick={open}
      >
        {Icon ? (
          <Icon aria-hidden />
        ) : (
          <ObjectIcon
            kind={
              (artifact?.content.kind ??
                entry?.kind ??
                "document") as Parameters<typeof ObjectIcon>[0]["kind"]
            }
          />
        )}
        <span className="delivery-object-info">
          <small>{label}</small>
          <span>{title}</span>
        </span>
        {extra && <small>{extra}</small>}
        <ChevronRight aria-hidden size={14} />
      </Button>
      {row && (
        <Dialog
          size="sm"
          className="execution-control-dialog"
          aria-label={
            isDependencyWait
              ? t("common.objectResults.dependencyWaitDialogAriaLabel")
              : t("common.objectResults.scheduleDialogAriaLabel")
          }
          onClose={() => setDetail(null)}
          lightDismiss
        >
          <DialogHeader>
            <DialogTitle>
              {isDependencyWait
                ? t("common.objectResults.dependencyWaitDialogTitle")
                : t("common.objectResults.scheduleDialogTitle")}
            </DialogTitle>
            <DialogClose
              aria-label={t("common.objectResults.close")}
              onClick={() => setDetail(null)}
            />
          </DialogHeader>
          <p className="reference-intent">{row.intent}</p>
          <p className="muted">{runtimeArrangementLabel(row)}</p>
          <div className="reference-controls">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setDetail(null);
                void actions?.source({
                  kind: "schedule",
                  id: row.scheduleId,
                  inputId: row.inputId,
                });
              }}
            >
              <MessageSquareReply aria-hidden size={16} />
              {t("common.objectResults.backToSource")}
            </Button>
            {["queued", "paused"].includes(row.status) && (
              <RuntimeScheduleActions
                row={row}
                client={client}
                disabled={!client.online}
                onUpdated={() => void open()}
              />
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}

export function ObjectResults({
  group,
  client,
  state,
  onOpen,
  scope,
}: {
  group: ResultGroup;
  client: WorkspaceClient;
  state: Workspace;
  onOpen: (id: string, revision?: number) => void;
  scope: { projectId: string; conversationId: string };
}) {
  useLocale();
  const [tail, setTail] = useState<ReferencePage | null>(null);
  const [pending, setPending] = useState(false);
  const actions = useResourceActions();
  const next = tail ? tail.next : group.next;
  async function more() {
    if (!next || pending) return;
    const auth = client.boot!.csrfToken;
    setPending(true);
    try {
      const page = referencePageSchema.parse(
        await applicationCall(
          "references.more",
          { ...scope, inputId: group.inputId, after: next },
          { identityGeneration: auth, signal: AbortSignal.timeout(15000) },
        ),
      );
      if (client.getSnapshot()?.csrfToken !== auth) return;
      if (
        page.items.some((row) => row.inputId !== group.inputId) ||
        page.next?.commandId === next.commandId
      )
        throw Error();
      setTail({
        items: [...(tail?.items ?? []), ...page.items],
        next: page.next,
      });
    } catch {
      actions?.notify(t("common.objectResults.loadMoreFailed"));
    } finally {
      setPending(false);
    }
  }
  const byReceipt = new Map(
    [...group.items, ...(tail?.items ?? [])].map((item) => [
      item.commandId,
      item,
    ]),
  );
  return (
    <div
      className="reference-results"
      role="group"
      aria-label={t("common.objectResults.groupAriaLabel")}
    >
      {[...byReceipt.values()].sort(compareReferences).map((item) => (
        <ResultCard key={item.commandId} {...{ state, client, item, onOpen }} />
      ))}
      {group.timerUnavailable && (
        <div className="delivery-object reference-unavailable">
          <Link2Off aria-hidden />
          <span>{t("common.objectResults.timerUnavailable")}</span>
        </div>
      )}
      {next && (
        <Button variant="ghost" size="sm" onClick={more} disabled={pending}>
          {t("common.objectResults.viewMore")}
        </Button>
      )}
    </div>
  );
}
