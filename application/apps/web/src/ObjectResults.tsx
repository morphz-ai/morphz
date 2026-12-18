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
import { actorName, type WorkspaceClient } from "./client.js";
import { applicationCall } from "./application-transport.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogHeader,
  DialogTitle,
} from "./components/ui/index.js";
import { ObjectIcon } from "./ui/ObjectIcon.js";
import { useAutomations } from "./features/automations/Automations.js";
import { useResourceActions, useSourceOption } from "./resource-actions.js";
import { runtimeArrangementLabel } from "./subject-schedules-model.js";
import { RuntimeScheduleActions } from "./features/subject/RuntimeScheduleActions.js";
import type { ResultGroup } from "./reference-timeline.js";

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
          (row.notBefore || row.intervalSeconds) && visible.has(row.inputId),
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
  return history?.key === key
    ? {
        timers: [...active, ...history.values],
        unavailable: history.unavailable,
      }
    : { timers: active, unavailable: undefined };
}

const taskStatus: Record<string, string> = {
  planned: "待处理",
  active: "进行中",
  waiting: "等待",
  completed: "已完成",
  cancelled: "已取消",
};
const icons = { task: CheckSquare, project: Folder, automation: CalendarClock, schedule: CalendarClock };

export function ScheduleSourceButton({ row }: { row: RuntimeSchedule }) {
  const action = useSourceOption()({
    kind: "schedule",
    id: row.scheduleId,
    inputId: row.inputId,
  });
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      aria-label="回到原消息"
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
  const actions = useResourceActions();
  const automations=useAutomations();
  const [pending, setPending] = useState(false);
  const [detail, setDetail] = useState<ScheduleReference | null>(null);
  if (item.kind === "unavailable") {
    return (
      <div className="delivery-object reference-unavailable">
        <Link2Off aria-hidden />
        <span>对象已删除或无权访问</span>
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
        <span>对象已删除或无权访问</span>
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
  let label = referenceKinds[kind].name as string;
  let extra = "";
  if (item.kind === "task") {
    const task =
      currentTask?.content.kind === "task" ? currentTask.content : item;
    label +=
      " · " +
      (task.assigneeId
        ? (client.collaborators?.find((c) => c.actantId === task.assigneeId)
            ?.name ?? actorName(state, task.assigneeId))
        : "未指派");
    extra =
      task.delivery === "ready" ? "待验收" : (taskStatus[task.execution] ?? "");
  } else if (item.kind === "project") {
    extra = (currentProject ? currentProject.archivedAt : item.archived)
      ? "已归档"
      : "";
  } else if (item.kind === "content") {
    label = "交付内容";
    extra = "v" + item.revision;
    if (item.latestRevision && item.latestRevision > item.revision) {
      label += " · 最新 v" + item.latestRevision;
      extra = "当时 v" + item.revision;
    }
  } else if(item.kind==="schedule") {
    label += " · " + runtimeArrangementLabel(item.schedule);
  }
  async function open() {
    if (pending || !actions) return;
    if(item.kind==="automation"){automations?.detail(item.id);return;}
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
      actions.notify("对象已不可用或无权访问。");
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
          (kind === "content"
            ? "打开交付"
            : "打开" + referenceKinds[kind].name) +
          "：" +
          title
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
          aria-label="定时任务详情"
          onClose={() => setDetail(null)}
          lightDismiss
        >
          <DialogHeader>
            <DialogTitle>定时任务</DialogTitle>
            <DialogClose aria-label="关闭" onClick={() => setDetail(null)} />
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
              回到原消息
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
      actions?.notify("更多成果暂时无法读取，请重试。");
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
    <div className="reference-results" role="group" aria-label="本次成果">
      {[...byReceipt.values()].sort(compareReferences).map((item) => (
        <ResultCard key={item.commandId} {...{ state, client, item, onOpen }} />
      ))}
      {group.timerUnavailable && (
        <div className="delivery-object reference-unavailable">
          <Link2Off aria-hidden />
          <span>定时任务已不可用或无权访问</span>
        </div>
      )}
      {next && (
        <Button variant="ghost" size="sm" onClick={more} disabled={pending}>
          查看更多成果
        </Button>
      )}
    </div>
  );
}
