import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CopyResourceButton, useSourceOption } from "./resource-actions.js";
import {
  Activity,
  ArrowLeft,
  Calendar,
  CheckCircle2,
  ChevronDown,
  Clock,
  ExternalLink,
  FolderOpen,
  GitBranch,
  History,
  Pencil,
  Play,
  Repeat,
  RotateCcw,
  Send,
  Square,
  Timer,
  User,
} from "lucide-react";
import { TaskMarkdown } from "./TaskMarkdown.js";
import type {
  TaskContent,
  TaskResponseKind,
  Workspace,
} from "../../../packages/core/src/model.js";
import {
  taskPresentation,
  taskRunBusy,
  type TaskRuntime,
} from "../../../packages/core/src/task-runtime.js";
import type { WorkspaceClient } from "./client.js";
import { actorName } from "./client.js";
import type { PlatformContent } from "./platform-client.js";
import {
  composeDueDateValue,
  dueDateDay,
  dueDateTimePart,
  isoToLocalDateTimeInput,
  localDay,
  localDateTimeInputToIso,
  nextLocalDay,
  snoozePresetIso,
  taskProjectLabel,
  type TaskArtifact,
} from "./task-list.js";
import { useTaskArrangement } from "./TaskArrangement.js";
import { RunningActivityIcon } from "./RunningActivityIcon.js";
import { TaskRunTraceView } from "./TaskRunTraceView.js";
import { useObservedRead } from "./useObservedRead.js";
import {
  buildTaskAssigneeOptions,
  isBuiltinMorphzAgent,
  isCollaboratorActantId,
} from "./collaborators/collaborator-helpers.js";
import {
  Badge,
  Button,
  Input,
  Select,
  Textarea,
} from "./components/ui/index.js";

type MilestoneBadge = {
  label: string;
  variant: "default" | "accent" | "success" | "warning";
};

function responseMilestoneBadge(
  kind: TaskResponseKind,
  isDeclineContext: boolean,
): MilestoneBadge | null {
  switch (kind) {
    case "comment":
      return null;
    case "agent_update":
      return { label: "交付", variant: "accent" };
    case "result":
      return { label: "提交结果", variant: "default" };
    case "review_accept":
      return { label: "已通过", variant: "success" };
    case "review_reject":
      return { label: "退回修改", variant: "warning" };
    case "decline_redirect":
      return isDeclineContext
        ? { label: "已驳回", variant: "warning" }
        : { label: "已转交", variant: "accent" };
    default:
      return null;
  }
}

export type TaskCollaborationEntry = {
  id: string;
  taskId: string;
  taskRevision: number;
  kind: TaskResponseKind;
  body: string;
  author: { principalId: string; actantId: string };
  createdAt: string;
};

export function TaskResponseTimeline({
  responses,
  state,
  needsHumanResult,
}: {
  responses: readonly TaskCollaborationEntry[];
  state: Workspace;
  needsHumanResult: boolean;
}) {
  const actors = new Map(state.actants.map((a) => [a.id, a]));
  return (
    <ul className="task-detail-timeline">
      {responses.map((item) => {
        const author = actors.get(item.author.actantId);
        const milestone = responseMilestoneBadge(
          item.kind,
          needsHumanResult,
        );
        return (
          <li
            key={item.id}
            className="task-detail-event"
            data-response-kind={item.kind}
            data-author-kind={author?.kind ?? "human"}
          >
            <div className="task-detail-event-meta">
              <strong>{actorName(state, item.author.actantId)}</strong>
              {milestone && (
                <Badge variant={milestone.variant}>{milestone.label}</Badge>
              )}
              <time className="tabular-nums">
                {formatShortTime(item.createdAt)}
              </time>
            </div>
            <div className="task-detail-event-body task-detail-desc-markdown">
              <TaskMarkdown source={item.body} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function formatShortTime(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16);
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${min}`;
}

export function TaskInspectorPanel({
  task: rawTask,
  state,
  client,
  skipRuntimeRead = false,
  onClose,
  onOpenHistory,
  onOpenArtifact,
  onOpenConversation,
  onSelectTask,
}: {
  task: TaskArtifact;
  state: Workspace;
  client: WorkspaceClient;
  skipRuntimeRead?: boolean;
  onClose: () => void;
  onOpenHistory: (taskId: string) => void;
  onOpenArtifact: (id: string) => void;
  onOpenConversation?: (projectId: string, conversationId: string) => void;
  onSelectTask?: (taskId: string) => void;
}) {
  const sourceOption = useSourceOption();
  const [optimisticPatch, setOptimisticPatch] = useState<
    Record<string, unknown> | null
  >(null);
  const task: TaskArtifact = optimisticPatch
    ? {
        ...rawTask,
        ...(typeof optimisticPatch.projectId === "string"
          ? { projectId: optimisticPatch.projectId }
          : {}),
        content: {
          ...rawTask.content,
          ...optimisticPatch,
        } as TaskContent,
      }
    : rawTask;

  const content = task.content;
  const arrangement = useTaskArrangement(client, (_id, patch) =>
    setOptimisticPatch(patch),
  );
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [descDraft, setDescDraft] = useState(content.description);
  const [commentDraft, setCommentDraft] = useState("");
  const [decisionMode, setDecisionMode] = useState<
    null | "complete_result" | "decline_redirect" | "request_changes"
  >(null);
  const [decisionBody, setDecisionBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [inspectorTab, setInspectorTab] = useState<"detail" | "trace">(
    "detail",
  );
  const [editingDoc, setEditingDoc] = useState(false);
  const [focusDocTarget, setFocusDocTarget] = useState<"title" | "desc">(
    "desc",
  );
  const titleEditRef = useRef<HTMLTextAreaElement>(null);
  const descEditRef = useRef<HTMLTextAreaElement>(null);
  const [responsesVersion, setResponsesVersion] = useState(0);

  const [runtimeState, setRuntimeState] = useState<{
    scope: string;
    view: TaskRuntime;
  } | null>(null);
  const [responsesState, setResponsesState] = useState<{
    scope: string;
    items: TaskCollaborationEntry[];
  } | null>(null);
  const [responsesError, setResponsesError] = useState("");
  const api = useRef(client);
  api.current = client;

  const taskKey = `${rawTask.id}:${rawTask.revision}:${rawTask.title}:${rawTask.content.description}`;
  const [syncedKey, setSyncedKey] = useState(taskKey);
  if (syncedKey !== taskKey) {
    setSyncedKey(taskKey);
    setOptimisticPatch(null);
    setTitleDraft(rawTask.title);
    setDescDraft(rawTask.content.description);
    setDecisionMode(null);
    setDecisionBody("");
    setError("");
  }
  const [syncedTaskId, setSyncedTaskId] = useState(rawTask.id);
  if (syncedTaskId !== rawTask.id) {
    setSyncedTaskId(rawTask.id);
    setInspectorTab("detail");
    setEditingDoc(false);
  }

  useLayoutEffect(() => {
    if (!editingDoc) return;
    const resize = (el: HTMLTextAreaElement | null, minHeight: number) => {
      if (!el) return;
      el.style.height = "0px";
      el.style.height = `${Math.max(minHeight, el.scrollHeight)}px`;
    };
    resize(titleEditRef.current, 34);
    resize(descEditRef.current, 160);
  }, [editingDoc, titleDraft, descDraft]);

  useEffect(() => {
    if (!editingDoc) return;
    const targetEl =
      focusDocTarget === "title" ? titleEditRef.current : descEditRef.current;
    if (!targetEl) return;
    targetEl.focus({ preventScroll: true });
    const end = targetEl.value.length;
    targetEl.setSelectionRange(end, end);
  }, [editingDoc, focusDocTarget]);

  const actors = new Map(state.actants.map((a) => [a.id, a]));
  const assignee = actors.get(content.assigneeId ?? "");
  const isHumanAssignee = assignee?.kind === "human";
  const isMine =
    isHumanAssignee && content.assigneeId === client.boot?.actantId;
  const isAgentAssignee = assignee?.kind === "agent";
  const isCollaboratorAssignee = isCollaboratorActantId(content.assigneeId ?? "");
  const isBuiltinAgentAssignee = isBuiltinMorphzAgent(content.assigneeId ?? "");
  const project = state.projects.find((p) => p.id === task.projectId);
  const agentActor = state.actants.find(
    (a) => isBuiltinMorphzAgent(a.id) && project?.members.includes(a.principalId),
  );
  const ended =
    content.execution === "completed" || content.execution === "cancelled";

  const observationScope = JSON.stringify({
    center: client.boot?.centerId,
    human: client.boot?.principalId,
    csrf: client.boot?.csrfToken,
    taskId: task.id,
    revision: task.revision,
    runRequested: content.runRequested,
  });

  const taskDomainRevision =
    (client.domainChangeRevisions?.platform ?? client.workspaceChangeRevision) +
    (client.domainChangeRevisions?.runtime ?? 0);

  useObservedRead({
    scope: observationScope,
    enabled:
      !skipRuntimeRead &&
      client.online &&
      !!content.assigneeId &&
      ((isAgentAssignee && isBuiltinAgentAssignee) || content.runRequested > 0),
    revision: taskDomainRevision,
    read: () => api.current.taskRuntime(task.id),
    publish: (view) =>
      setRuntimeState({
        scope: observationScope,
        view: { ...view, approvalCount: undefined },
      }),
    failed: () => {},
  });

  useObservedRead({
    scope: observationScope,
    enabled: client.online,
    revision:
      (client.domainChangeRevisions?.platform ?? 0) +
      client.workspaceChangeRevision +
      responsesVersion,
    read: () => api.current.taskCollaborationResponses(task.id),
    publish: (items) => {
      setResponsesState({ scope: observationScope, items });
      setResponsesError("");
    },
    failed: (cause) =>
      setResponsesError(
        cause instanceof Error ? cause.message : "无法读取事项协作记录。",
      ),
  });

  const runtimeView =
    !skipRuntimeRead && runtimeState?.scope === observationScope
      ? runtimeState.view
      : client.boot?.taskRuns[task.id]
        ? { ...client.boot.taskRuns[task.id]!, approvalCount: undefined }
        : undefined;
  const run = runtimeView?.runs.find((r) => r.run === content.runRequested);
  const runBusy = isAgentAssignee && taskRunBusy(content, runtimeView);
  const presentation = taskPresentation(content, !isAgentAssignee, runtimeView);
  const threadId = run?.record?.thread_id ?? content.originThreadId ?? undefined;

  const responses =
    responsesState?.scope === observationScope ? responsesState.items : [];
  const responsesLoading =
    client.online &&
    responsesState?.scope !== observationScope &&
    !responsesError;

  const dirty =
    titleDraft.trim() !== task.title || descDraft !== content.description;
  const today = localDay();
  const isSnoozed =
    typeof content.snoozeUntil === "string" &&
    content.snoozeUntil > new Date().toISOString();
  const createdByActor = task.createdBy?.actantId
    ? actors.get(task.createdBy.actantId)
    : undefined;
  const requestedByAgent =
    Boolean(task.createdBy?.actantId) &&
    createdByActor?.principalId !== client.boot?.principalId &&
    createdByActor?.kind === "agent";
  const needsHumanResult =
    requestedByAgent || (content.downstreamBlockingCount ?? 0) > 0;

  const personalInbox = state.projects.find(
    (p) =>
      p.kind === "inbox" &&
      p.ownerPrincipalId === client.boot?.principalId &&
      !p.deletedAt &&
      !p.archivedAt,
  );
  const personalDesk = state.projects.find(
    (p) =>
      p.kind === "desk" &&
      p.ownerPrincipalId === client.boot?.principalId &&
      !p.deletedAt &&
      !p.archivedAt,
  );
  const defaultPersonalProject = personalInbox ?? personalDesk ?? null;
  const assignableProjects = [
    ...(defaultPersonalProject ? [defaultPersonalProject] : []),
    ...state.projects.filter(
      (p) => !p.deletedAt && !p.archivedAt && (!p.kind || p.kind === "project"),
    ),
  ];
  if (project && !assignableProjects.some((p) => p.id === project.id)) {
    assignableProjects.push(project);
  }
  const assigneeOptions = buildTaskAssigneeOptions({
    actants: state.actants,
    collaborators: client.collaborators,
    project,
    currentAssigneeId: content.assigneeId ?? "",
    currentActantId: client.boot?.actantId,
  });
  const upstreamDeps = content.dependsOnIds
    .map((id) => state.artifacts.find((a) => a.id === id))
    .filter((a): a is TaskArtifact => Boolean(a && a.content.kind === "task"));
  const downstreamDeps = state.artifacts.filter(
    (a): a is TaskArtifact =>
      a.content.kind === "task" &&
      a.id !== task.id &&
      a.content.execution !== "completed" &&
      a.content.execution !== "cancelled" &&
      a.content.dependsOnIds.includes(task.id),
  );
  const missingResultIds = content.resultIds.filter(
    (id) =>
      !state.artifacts.some((a) => a.id === id) &&
      !client.contentCatalog.some((entry) => entry.id === id),
  );
  const clientRef = useRef(client);
  clientRef.current = client;
  const missingScope = JSON.stringify([
    client.boot?.centerId ?? "",
    client.boot?.principalId ?? "",
    client.boot?.csrfToken ?? "",
    client.contentCatalogVersion ?? 0,
    client.online ? 1 : 0,
    missingResultIds,
  ]);
  const [resolvedResults, setResolvedResults] = useState<{
    scope: string;
    entries: Map<string, PlatformContent>;
  }>({ scope: "", entries: new Map() });
  useEffect(() => {
    const currentClient = clientRef.current;
    const uniqueMissingIds = Array.from(new Set(missingResultIds));
    if (!currentClient.online || uniqueMissingIds.length === 0) return;
    const controller = new AbortController();
    void (async () => {
      const entries = new Map<string, PlatformContent>();
      const chunks: string[][] = [];
      for (let i = 0; i < uniqueMissingIds.length; i += 50) {
        chunks.push(uniqueMissingIds.slice(i, i + 50));
      }
      if (typeof currentClient.listContentPage === "function") {
        const pages = await Promise.all(
          chunks.map((chunk) =>
            currentClient
              .listContentPage(
                {
                  contentIds: chunk,
                  archived: "all",
                  includeDeleted: true,
                  limit: chunk.length,
                },
                controller.signal,
              )
              .catch(() => null),
          ),
        );
        if (controller.signal.aborted) return;
        for (const page of pages) {
          for (const entry of page?.items ?? []) entries.set(entry.id, entry);
        }
      } else {
        for (let i = 0; i < uniqueMissingIds.length; i += 8) {
          const batch = await Promise.all(
            uniqueMissingIds
              .slice(i, i + 8)
              .map((id) =>
                currentClient
                  .resolveCatalogContent(id, { includeDeleted: true })
                  .catch(() => null),
              ),
          );
          if (controller.signal.aborted) return;
          for (const entry of batch) if (entry) entries.set(entry.id, entry);
        }
      }
      if (!controller.signal.aborted) {
        setResolvedResults({ scope: missingScope, entries });
      }
    })();
    return () => {
      controller.abort();
    };
  }, [missingScope]);
  const [linkedDeliverables, setLinkedDeliverables] = useState<{
    scope: string;
    items: Array<{ id: string; title: string; deleted: boolean; unavailable: boolean }>;
  }>({ scope: "", items: [] });
  const relationScope = `${client.boot?.csrfToken ?? ""}:${task.id}:${task.revision}`;
  useEffect(() => {
    const currentClient = clientRef.current;
    if (!currentClient.online || typeof currentClient.workRelationsFor !== "function") return;
    const controller = new AbortController();
    void (async () => {
      const rels = await currentClient.workRelationsFor(task.id, controller.signal).catch(() => []);
      if (controller.signal.aborted) return;
      const candidateIds = [
        ...new Set(
          rels
            .filter(
              (rel) =>
                (rel.type === "produces" || rel.type === "references") &&
                rel.fromId === task.id &&
                !content.resultIds.includes(rel.toId),
            )
            .map((rel) => rel.toId),
        ),
      ].slice(0, 10);
      if (candidateIds.length === 0) {
        setLinkedDeliverables({ scope: relationScope, items: [] });
        return;
      }
      const fetched = new Map<string, PlatformContent>();
      const missing = candidateIds.filter(
        (id) =>
          !state.artifacts.some((a) => a.id === id) &&
          !currentClient.contentCatalog.some((c) => c.id === id),
      );
      if (missing.length > 0 && typeof currentClient.listContentPage === "function") {
        const page = await currentClient
          .listContentPage(
            {
              contentIds: missing,
              archived: "all",
              includeDeleted: true,
              limit: missing.length,
            },
            controller.signal,
          )
          .catch(() => null);
        if (controller.signal.aborted) return;
        for (const item of page?.items ?? []) fetched.set(item.id, item);
      }
      const items = candidateIds
        .map((id) => {
          const entry =
            state.artifacts.find((a) => a.id === id) ??
            currentClient.contentCatalog.find((c) => c.id === id) ??
            fetched.get(id);
          if (!entry) return null;
          if ("content" in entry && entry.content.kind === "task") return null;
          return {
            id,
            title: entry.title,
            deleted: Boolean("availability" in entry && entry.availability === "deleted"),
            unavailable: false,
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);
      setLinkedDeliverables({ scope: relationScope, items });
    })();
    return () => {
      controller.abort();
    };
  }, [relationScope, task.id, content.resultIds]);
  const deliverables = [
    ...content.resultIds.map((id) => {
      const entry =
        state.artifacts.find((a) => a.id === id) ??
        client.contentCatalog.find((item) => item.id === id) ??
        (resolvedResults.scope === missingScope
          ? resolvedResults.entries.get(id)
          : undefined);
      const isDeleted =
        !!entry &&
        "availability" in entry &&
        entry.availability === "deleted";
      return {
        id,
        title: entry?.title ?? "查看交付产物",
        deleted: isDeleted,
        unavailable: !entry,
      };
    }),
    ...(linkedDeliverables.scope === relationScope ? linkedDeliverables.items : []),
  ];

  async function runAction(fn: () => Promise<unknown>) {
    if (busy || arrangement.busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作未确认，请重试。");
    } finally {
      setBusy(false);
    }
  }

  function openDocEditor(focusOn: "title" | "desc" = "desc") {
    setFocusDocTarget(focusOn);
    setEditingDoc(true);
  }

  function cancelCoreEdits() {
    setTitleDraft(task.title);
    setDescDraft(content.description);
    setEditingDoc(false);
    setError("");
  }

  async function saveCoreEdits() {
    const trimmedTitle = titleDraft.trim();
    if (!trimmedTitle) {
      setError("事项标题不能为空。");
      return;
    }
    if (!dirty) {
      setEditingDoc(false);
      return;
    }
    await runAction(async () => {
      await client.execute({
        type: "revise-artifact",
        artifactId: task.id,
        expectedRevision: task.revision,
        title: trimmedTitle,
        content: { ...content, description: descDraft },
      });
      setEditingDoc(false);
    });
  }

  async function sendComment() {
    const text = commentDraft.trim();
    if (!text) return;
    await runAction(async () => {
      await client.execute({
        type: "comment-task",
        taskId: task.id,
        body: text,
      });
      setCommentDraft("");
      setResponsesVersion((v) => v + 1);
      if (isAgentAssignee && !ended && !runBusy) {
        void client.taskRuntime(task.id).catch(() => {});
      }
    });
  }

  async function submitDecision() {
    const body = decisionBody.trim();
    if (decisionMode === "decline_redirect") {
      if (!body) {
        setError("请说明调整意见或要求。");
        return;
      }
      await runAction(async () => {
        await client.execute({
          type: "respond-task",
          taskId: task.id,
          expectedRevision: task.revision,
          body,
          mode: "decline_redirect",
        });
        setDecisionMode(null);
        setDecisionBody("");
      });
      return;
    }
    if (decisionMode === "request_changes") {
      if (!body) {
        setError(
          content.delivery === "ready"
            ? "请先写明修改意见。"
            : "请先写明需要补充的要求。",
        );
        return;
      }
      await runAction(async () => {
        await client.execute({
          type: "review-task",
          taskId: task.id,
          expectedRevision: task.revision,
          action: "request_changes",
          body,
        });
        setDecisionMode(null);
        setDecisionBody("");
      });
      return;
    }
    if (decisionMode === "complete_result") {
      if (!body && needsHumanResult) {
        setError("请先写下结果说明。");
        return;
      }
      await runAction(async () => {
        if (body) {
          await client.execute({
            type: "respond-task",
            taskId: task.id,
            expectedRevision: task.revision,
            body,
            mode: "complete",
          });
        } else {
          await client.execute({
            type: "set-task-completed",
            taskId: task.id,
            expectedRevision: task.revision,
            completed: true,
          });
        }
        setDecisionMode(null);
        setDecisionBody("");
      });
    }
  }

  const allBusy = busy || arrangement.busy || !client.online;
  const isLiveRunning =
    !ended &&
    (runBusy ||
      presentation.state === "active" ||
      presentation.label === "正在确认执行安排" ||
      presentation.label === "已排队");
  const scheduledFuture =
    !runBusy &&
    content.runRequested === 0 &&
    typeof content.notBefore === "string" &&
    Date.parse(content.notBefore) > Date.now();
  const runActionLabel =
    presentation.label === "执行失败"
      ? "重试"
      : presentation.label === "已运行 · 待确认" ||
          presentation.label === "已停止"
        ? "重新执行"
        : scheduledFuture
          ? "安排定时执行"
          : "开始执行";

  return (
    <aside
      className="task-inspector-panel task-detail-surface"
      aria-label={`事项详情：${task.title}`}
      data-task-inspector-id={task.id}
    >
      <header className="task-detail-header">
        <div className="task-detail-header-left">
          <span className="task-detail-back-slot">
            <Button
              variant="ghost"
              size="sm"
              className="task-detail-back"
              aria-label="关闭事项详情"
              onClick={onClose}
            >
              <ArrowLeft aria-hidden="true" />
              <span>返回</span>
            </Button>
          </span>
          <Badge
            className={isLiveRunning ? "task-status-badge-live" : undefined}
            variant={
              content.delivery === "ready"
                ? "warning"
                : presentation.state === "completed"
                  ? "success"
                  : isLiveRunning
                    ? "accent"
                    : presentation.label === "执行失败"
                      ? "destructive"
                      : "default"
            }
          >
            {isLiveRunning && <RunningActivityIcon />}
            <span>{!content.assigneeId && !ended ? "未指派" : presentation.label}</span>
          </Badge>
          {content.downstreamBlockingCount ? (
            <Badge
              variant="warning"
              title={`有 ${content.downstreamBlockingCount} 个未完成事项依赖此事项先完成`}
            >
              阻塞 {content.downstreamBlockingCount} 项
            </Badge>
          ) : null}
        </div>
        <div className="task-detail-header-right">
          <CopyResourceButton resource={{ kind: "task", id: task.id }} />
          {ended && !decisionMode && (
            <Button
              variant="secondary"
              size="xs"
              disabled={allBusy}
              onClick={() =>
                void runAction(() =>
                  client.execute({
                    type: "set-task-completed",
                    taskId: task.id,
                    expectedRevision: task.revision,
                    completed: false,
                  }),
                )
              }
            >
              <RotateCcw aria-hidden="true" />
              <span>重新打开</span>
            </Button>
          )}
          {(Boolean(threadId) || content.runRequested > 0 || isLiveRunning) &&
            (inspectorTab === "trace" ? (
              <Button
                variant="secondary"
                size="xs"
                aria-label="返回事项详情"
                onClick={() => setInspectorTab("detail")}
              >
                <ArrowLeft aria-hidden="true" />
                <span>返回详情</span>
              </Button>
            ) : isLiveRunning ? (
              <Button
                variant="ghost"
                size="xs"
                className="task-trace-live-btn"
                data-live="true"
                aria-label="查看执行记录"
                title="查看当前正在执行的过程"
                onClick={() => setInspectorTab("trace")}
              >
                <RunningActivityIcon />
                <span className="task-live-shimmer-text">执行中</span>
              </Button>
            ) : (
              <Button
                variant="ghost"
                size="xs"
                aria-label="查看执行记录"
                onClick={() => setInspectorTab("trace")}
              >
                <Activity aria-hidden="true" />
                <span>执行过程</span>
              </Button>
            ))}
          {inspectorTab === "detail" && !editingDoc && (
            <Button
              variant="ghost"
              size="xs"
              aria-label="编辑事项"
              disabled={!client.online || busy}
              onClick={() => openDocEditor("desc")}
            >
              <Pencil aria-hidden="true" />
              <span>编辑</span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="xs"
            aria-label={`版本与历史：${task.title}`}
            onClick={() => onOpenHistory(task.id)}
          >
            <History aria-hidden="true" />
            <span>历史</span>
          </Button>
          {!ended && !runBusy && !decisionMode && (
            <Button
              variant="ghost"
              size="xs"
              aria-label="取消事项"
              className="task-detail-cancel-btn"
              disabled={allBusy}
              onClick={() =>
                void runAction(() =>
                  client.execute({
                    type: "cancel-task",
                    taskId: task.id,
                    expectedRevision: task.revision,
                  }),
                )
              }
            >
              取消
            </Button>
          )}
        </div>
      </header>

      <div className="task-detail-scroll">
        {inspectorTab === "trace" &&
        (Boolean(threadId) || content.runRequested > 0 || isLiveRunning) ? (
          <TaskRunTraceView
            task={task}
            threadId={threadId}
            client={client}
            runBusy={runBusy}
            onOpenArtifact={onOpenArtifact}
            onBack={() => setInspectorTab("detail")}
          />
        ) : (
          <>
            {error && (
              <div className="task-detail-alert" role="alert">
                <span>{error}</span>
              </div>
            )}
            {arrangement.feedback}

            <section className="task-detail-doc">
              {editingDoc ? (
                <>
                  <Textarea
                    ref={titleEditRef}
                    unstyled
                    aria-label="事项标题"
                    className="task-detail-title-input resize-none"
                    rows={1}
                    maxLength={180}
                    value={titleDraft}
                    disabled={allBusy}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        cancelCoreEdits();
                      } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                        e.preventDefault();
                        void saveCoreEdits();
                      }
                    }}
                  />
                  <Textarea
                    ref={descEditRef}
                    unstyled
                    aria-label="事项说明"
                    className="task-detail-desc-input"
                    placeholder="添加说明（支持 Markdown 格式）…"
                    rows={7}
                    maxLength={30000}
                    value={descDraft}
                    disabled={allBusy}
                    onChange={(e) => setDescDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        cancelCoreEdits();
                      } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                        e.preventDefault();
                        void saveCoreEdits();
                      }
                    }}
                  />
                  <div className="task-detail-save-row">
                    <Button
                      variant="primary"
                      size="xs"
                      disabled={allBusy || !titleDraft.trim() || !dirty}
                      onClick={() => void saveCoreEdits()}
                    >
                      保存修改
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={busy}
                      onClick={cancelCoreEdits}
                    >
                      取消
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <h2
                    className="task-detail-title"
                    title={client.online ? "点击编辑标题" : undefined}
                    onClick={() => {
                      if (!client.online || busy) return;
                      if (window.getSelection()?.toString()) return;
                      openDocEditor("title");
                    }}
                  >
                    {task.title}
                  </h2>
                  {content.description ? (
                    <div
                      className="task-detail-desc-markdown task-description"
                      aria-label="事项说明"
                    >
                      <TaskMarkdown source={content.description} />
                    </div>
                  ) : (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="task-detail-desc-empty"
                      disabled={allBusy}
                      onClick={() => openDocEditor("desc")}
                    >
                      添加说明（支持 Markdown）…
                    </Button>
                  )}
                </>
              )}
            </section>

        {!!content.assigneeId && (!ended || decisionMode) && (
          <section className="task-detail-actions-block" aria-label="事项决策操作">
            {decisionMode && (
              <div className="task-detail-decision-form">
                <Textarea
                  className="resize-none bg-transparent"
                  aria-label={
                    decisionMode === "decline_redirect"
                      ? needsHumanResult
                        ? "驳回说明"
                        : "转交说明"
                      : decisionMode === "request_changes"
                        ? content.delivery === "ready"
                          ? "修改意见"
                          : "补充要求"
                        : "结果说明"
                  }
                  placeholder={
                    decisionMode === "decline_redirect"
                      ? needsHumanResult
                        ? "说明原因或希望智能体如何调整…"
                        : "补充要求，智能体将接手处理…"
                      : decisionMode === "request_changes"
                        ? content.delivery === "ready"
                          ? "说明需要修改的地方…"
                          : "补充要求或调整说明，智能体将继续执行…"
                        : "写下结果或结论…"
                  }
                  rows={3}
                  maxLength={30000}
                  value={decisionBody}
                  disabled={allBusy}
                  onChange={(e) => setDecisionBody(e.target.value)}
                />
                <div className="task-detail-decision-actions">
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={
                      allBusy ||
                      ((decisionMode === "decline_redirect" ||
                        decisionMode === "request_changes" ||
                        needsHumanResult) &&
                        !decisionBody.trim())
                    }
                    onClick={() => void submitDecision()}
                  >
                    {decisionMode === "decline_redirect"
                      ? needsHumanResult
                        ? "确认驳回"
                        : "确认转交"
                      : decisionMode === "request_changes"
                        ? content.delivery === "ready"
                          ? "确认退回"
                          : "发送并继续"
                        : "确认提交"}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      setDecisionMode(null);
                      setDecisionBody("");
                      setError("");
                    }}
                  >
                    取消
                  </Button>
                </div>
              </div>
            )}

            {!decisionMode && !ended && content.delivery === "ready" && !isMine && (
              <div className="task-detail-actions-row">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={allBusy}
                  onClick={() =>
                    void runAction(() =>
                      client.execute({
                        type: "review-task",
                        taskId: task.id,
                        expectedRevision: task.revision,
                        action: "accept",
                      }),
                    )
                  }
                >
                  <CheckCircle2 aria-hidden="true" />
                  <span>通过</span>
                </Button>
                {isBuiltinAgentAssignee && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={allBusy}
                    onClick={() => {
                      setDecisionMode("request_changes");
                      setDecisionBody("");
                    }}
                  >
                    <RotateCcw aria-hidden="true" />
                    <span>退回修改</span>
                  </Button>
                )}
              </div>
            )}

            {!decisionMode && !ended && isMine && (
              <div className="task-detail-actions-row">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={allBusy}
                  onClick={() => {
                    if (needsHumanResult) {
                      setDecisionMode("complete_result");
                      setDecisionBody("");
                    } else {
                      void runAction(() =>
                        client.execute({
                          type: "set-task-completed",
                          taskId: task.id,
                          expectedRevision: task.revision,
                          completed: true,
                        }),
                      );
                    }
                  }}
                >
                  <CheckCircle2 aria-hidden="true" />
                  <span>{needsHumanResult ? "提交结果" : "完成"}</span>
                </Button>
                {(needsHumanResult || Boolean(agentActor)) && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={allBusy}
                    onClick={() => {
                      setDecisionMode("decline_redirect");
                      setDecisionBody("");
                    }}
                  >
                    {needsHumanResult ? "驳回" : "转交智能体"}
                  </Button>
                )}
              </div>
            )}

            {!decisionMode &&
              !ended &&
              isCollaboratorAssignee &&
              content.delivery !== "ready" && (
                <p className="task-detail-collaborator-note">
                  由协作伙伴推进并提交交付
                </p>
              )}

            {!decisionMode &&
              !ended &&
              isBuiltinAgentAssignee &&
              content.delivery !== "ready" && (
                <div className="task-detail-actions-row">
                  {!runBusy ? (
                    presentation.label === "已运行 · 待确认" ? (
                      <>
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={allBusy}
                          onClick={() =>
                            void runAction(() =>
                              client.execute({
                                type: "review-task",
                                taskId: task.id,
                                expectedRevision: task.revision,
                                action: "accept",
                              }),
                            )
                          }
                        >
                          <CheckCircle2 aria-hidden="true" />
                          <span>确认完成</span>
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={allBusy}
                          onClick={() => {
                            setDecisionMode("request_changes");
                            setDecisionBody("");
                          }}
                        >
                          <RotateCcw aria-hidden="true" />
                          <span>补充要求</span>
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={allBusy || !client.boot?.capabilities.runtime}
                          onClick={() =>
                            void runAction(() =>
                              client.execute({
                                type: "request-task-run",
                                taskId: task.id,
                                expectedRevision: task.revision,
                              }),
                            )
                          }
                        >
                          <Play aria-hidden="true" />
                          <span>重新执行</span>
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={allBusy || !client.boot?.capabilities.runtime}
                          onClick={() =>
                            void runAction(() =>
                              client.execute({
                                type: "request-task-run",
                                taskId: task.id,
                                expectedRevision: task.revision,
                              }),
                            )
                          }
                        >
                          <Play aria-hidden="true" />
                          <span>{runActionLabel}</span>
                        </Button>
                        {content.runRequested > 0 && (
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={allBusy}
                            onClick={() => {
                              setDecisionMode("request_changes");
                              setDecisionBody("");
                            }}
                          >
                            <RotateCcw aria-hidden="true" />
                            <span>补充要求</span>
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={allBusy}
                          onClick={() =>
                            void runAction(() =>
                              client.execute({
                                type: "review-task",
                                taskId: task.id,
                                expectedRevision: task.revision,
                                action: "accept",
                              }),
                            )
                          }
                        >
                          <CheckCircle2 aria-hidden="true" />
                          <span>标记完成</span>
                        </Button>
                      </>
                    )
                  ) : run ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={allBusy || run.stopRequested}
                      onClick={() =>
                        void runAction(() =>
                          client.taskRuntime(task.id, {
                            run: run.run,
                            revision: run.controlRevision,
                            action: "stop",
                          }),
                        )
                      }
                    >
                      <Square aria-hidden="true" />
                      <span>{run.stopRequested ? "停止待确认" : "停止执行"}</span>
                    </Button>
                  ) : null}
                </div>
              )}
          </section>
        )}

        <section className="task-detail-props" aria-label="事项安排属性">
          <label
            className="task-prop-row"
            title={runBusy ? "先停止执行，再修改负责人" : undefined}
          >
            <span className="task-prop-label">
              <User aria-hidden="true" />
              <span>负责人</span>
            </span>
            <span className="task-prop-select-wrap">
              <Select
                unstyled
                className="task-prop-select"
                aria-label="详情页负责人"
                value={content.assigneeId ?? ""}
                disabled={allBusy || runBusy}
                onChange={(e) =>
                  void arrangement.save(task, {
                    assigneeId: e.target.value || null,
                  })
                }
              >
                <option value="">未指派</option>
                {assigneeOptions.members.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.id === client.boot?.actantId ? "我" : a.name}
                  </option>
                ))}
                {assigneeOptions.collaborators.length > 0 && (
                  <optgroup label="协作伙伴">
                    {assigneeOptions.collaborators.map((a) => (
                      <option key={a.id} value={a.id} disabled={a.disabled}>
                        {a.name}
                      </option>
                    ))}
                  </optgroup>
                )}
              </Select>
              <ChevronDown className="task-prop-chevron" aria-hidden="true" />
            </span>
          </label>

          <label
            className="task-prop-row"
            title={runBusy ? "先停止执行，再修改项目" : undefined}
          >
            <span className="task-prop-label">
              <FolderOpen aria-hidden="true" />
              <span>项目</span>
            </span>
            <span className="task-prop-select-wrap">
              <Select
                unstyled
                className="task-prop-select"
                aria-label="详情页所属项目"
                value={task.projectId}
                disabled={allBusy || runBusy}
                onChange={(e) =>
                  void arrangement.save(task, { projectId: e.target.value })
                }
              >
                {assignableProjects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {taskProjectLabel(p)}
                  </option>
                ))}
              </Select>
              <ChevronDown className="task-prop-chevron" aria-hidden="true" />
            </span>
          </label>

          <label className="task-prop-row">
            <span className="task-prop-label">
              <Calendar aria-hidden="true" />
              <span>计划</span>
            </span>
            <Input
              unstyled
              type="date"
              className="task-prop-date"
              data-empty={content.scheduledFor ? undefined : "true"}
              aria-label="详情页计划日期"
              value={content.scheduledFor ?? ""}
              disabled={allBusy}
              onChange={(e) =>
                void arrangement.save(task, {
                  scheduledFor: e.target.value || null,
                })
              }
            />
          </label>

          <div className="task-prop-row">
            <span className="task-prop-label">
              <Clock aria-hidden="true" />
              <span>截止</span>
            </span>
            <div className="task-prop-datetime-group">
              <Input
                unstyled
                type="date"
                className="task-prop-date"
                data-empty={content.dueDate && dueDateDay(content.dueDate) ? undefined : "true"}
                aria-label="详情页截止日期"
                value={content.dueDate ? dueDateDay(content.dueDate) : ""}
                disabled={allBusy}
                onChange={(e) => {
                  const nextDay = e.target.value;
                  const currentTime = content.dueDate
                    ? dueDateTimePart(content.dueDate)
                    : "";
                  void arrangement.save(task, {
                    dueDate: composeDueDateValue(nextDay, currentTime),
                  });
                }}
              />
              <Input
                unstyled
                type="time"
                className="task-prop-time"
                data-empty={content.dueDate && dueDateTimePart(content.dueDate) ? undefined : "true"}
                aria-label="详情页截止时间"
                value={content.dueDate ? dueDateTimePart(content.dueDate) : ""}
                disabled={allBusy}
                title="可选精确时刻（留空为仅按日期截止）"
                onChange={(e) => {
                  const day = content.dueDate
                    ? dueDateDay(content.dueDate)
                    : today;
                  void arrangement.save(task, {
                    dueDate: composeDueDateValue(day, e.target.value),
                  });
                }}
              />
            </div>
          </div>

          {isBuiltinAgentAssignee && (
            <>
              <label className="task-prop-row">
                <span className="task-prop-label">
                  <Timer aria-hidden="true" />
                  <span>定时</span>
                </span>
                <Input
                  unstyled
                  type="datetime-local"
                  className="task-prop-date"
                  data-empty={content.notBefore ? undefined : "true"}
                  aria-label="详情页定时触发时间"
                  value={isoToLocalDateTimeInput(content.notBefore)}
                  disabled={allBusy || runBusy}
                  title={
                    runBusy
                      ? "事项已有执行在途，请先停止执行再修改定时"
                      : "留空为点击后立即执行；设为未来时间则由 Runtime 准时触发"
                  }
                  onChange={(e) =>
                    void arrangement.save(task, {
                      notBefore: localDateTimeInputToIso(e.target.value),
                    })
                  }
                />
              </label>

              <label className="task-prop-row">
                <span className="task-prop-label">
                  <Repeat aria-hidden="true" />
                  <span>重复</span>
                </span>
                <span className="task-prop-select-wrap">
                  <Select
                    unstyled
                    className="task-prop-select"
                    aria-label="详情页重复周期"
                    value={
                      content.everySeconds === null
                        ? ""
                        : String(content.everySeconds)
                    }
                    disabled={allBusy || runBusy}
                    onChange={(e) =>
                      void arrangement.save(task, {
                        everySeconds: e.target.value
                          ? Number(e.target.value)
                          : null,
                      })
                    }
                  >
                    <option value="">单次</option>
                    <option value="900">每 15 分钟</option>
                    <option value="3600">每小时</option>
                    <option value="86400">每天</option>
                    <option value="604800">每周</option>
                    {content.everySeconds !== null &&
                      ![900, 3600, 86400, 604800].includes(
                        content.everySeconds,
                      ) && (
                        <option value={String(content.everySeconds)}>
                          每 {Math.round(content.everySeconds / 60)} 分钟
                        </option>
                      )}
                  </Select>
                  <ChevronDown
                    className="task-prop-chevron"
                    aria-hidden="true"
                  />
                </span>
              </label>
            </>
          )}

          {isMine && !ended && (
            <div
              className="task-prop-row task-prop-row-wide"
              role="group"
              aria-label="延后安排"
            >
              <span className="task-prop-label">稍后</span>
              <div className="task-prop-chips">
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={allBusy}
                  onClick={() =>
                    void arrangement.save(task, {
                      snoozeUntil: snoozePresetIso("tomorrow"),
                      scheduledFor: nextLocalDay(today),
                    })
                  }
                >
                  明天再处理
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={allBusy}
                  onClick={() =>
                    void arrangement.save(task, {
                      snoozeUntil: snoozePresetIso("next_week"),
                    })
                  }
                >
                  下周一
                </Button>
                {isSnoozed && (
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={allBusy}
                    onClick={() =>
                      void arrangement.save(task, { snoozeUntil: null })
                    }
                  >
                    恢复到今天
                  </Button>
                )}
              </div>
            </div>
          )}
        </section>

        {presentation.reason && (
          <p className="task-detail-reason">{presentation.reason}</p>
        )}

        {(createdByActor?.kind === 'agent' || content.originThreadId || content.originConversationId ||
          upstreamDeps.length > 0 ||
          downstreamDeps.length > 0 ||
          deliverables.length > 0) && (
          <section className="task-detail-relations" aria-label="来源与关联">
            {createdByActor?.kind === 'agent' || content.originThreadId ? (
              <div className="task-detail-relation-row">
                <span className="task-detail-section-label"><ExternalLink aria-hidden="true"/>来源对话</span>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={sourceOption({ kind: "task", id: task.id }).onSelect}
                >
                  回到原消息
                </Button>
              </div>
            ) : content.originConversationId &&
              content.originProjectId &&
              onOpenConversation && (
                <div className="task-detail-relation-row">
                  <span className="task-detail-section-label">
                    <ExternalLink aria-hidden="true" />
                    <span>来源对话</span>
                  </span>
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() =>
                      onOpenConversation(
                        content.originProjectId!,
                        content.originConversationId!,
                      )
                    }
                  >
                    回到原对话
                  </Button>
                </div>
              )}
            {upstreamDeps.length > 0 && (
              <div className="task-detail-relation-row">
                <span className="task-detail-section-label">
                  <GitBranch aria-hidden="true" />
                  <span>前置事项</span>
                </span>
                <div className="task-detail-chip-row">
                  {upstreamDeps.map((dep) => (
                    <Button
                      key={dep.id}
                      variant="outline"
                      size="xs"
                      onClick={() => (onSelectTask ?? onOpenHistory)(dep.id)}
                    >
                      {dep.title}
                    </Button>
                  ))}
                </div>
              </div>
            )}
            {downstreamDeps.length > 0 && (
              <div className="task-detail-relation-row">
                <span className="task-detail-section-label">
                  <GitBranch aria-hidden="true" />
                  <span>等待此事项</span>
                </span>
                <div className="task-detail-chip-row">
                  {downstreamDeps.map((dep) => (
                    <Button
                      key={dep.id}
                      variant="outline"
                      size="xs"
                      onClick={() => (onSelectTask ?? onOpenHistory)(dep.id)}
                    >
                      {dep.title}
                    </Button>
                  ))}
                </div>
              </div>
            )}
            {deliverables.length > 0 && (
              <div className="task-detail-relation-row">
                <span className="task-detail-section-label">
                  <Calendar aria-hidden="true" />
                  <span>交付产物</span>
                </span>
                <div className="task-detail-chip-row">
                  {deliverables.map((item) => (
                    <Button
                      key={item.id}
                      variant="outline"
                      size="xs"
                      disabled={item.deleted || (item.unavailable && !client.online)}
                      title={
                        item.deleted
                          ? `${item.title}（该资料已被彻底清理）`
                          : item.title
                      }
                      onClick={() => onOpenArtifact(item.id)}
                    >
                      {item.deleted
                        ? `${item.title}（该资料已被彻底清理）`
                        : item.title}
                    </Button>
                  ))}
                </div>
              </div>
            )}
          </section>
        )}

        <section className="task-detail-stream" aria-label="事项动态">
          {responses.length > 0 && (
            <div className="task-detail-stream-head">
              <span className="task-detail-section-label">动态</span>
              <span className="tabular-nums text-xs opacity-60">
                {responses.length}
              </span>
            </div>
          )}

          {responsesLoading && (
            <p className="task-detail-muted" role="status">
              正在读取记录…
            </p>
          )}
          {responsesError && (
            <p className="task-detail-error" role="alert">
              {responsesError}
            </p>
          )}

          {responses.length > 0 && (
            <TaskResponseTimeline
              responses={responses}
              state={state}
              needsHumanResult={needsHumanResult}
            />
          )}

          <div className="task-detail-comment-box">
            <Input
              unstyled
              className="task-detail-comment-input"
              aria-label="事项留言输入"
              placeholder={
                isAgentAssignee && !ended && !runBusy
                  ? "回复智能体，发送后自动继续执行…"
                  : isAgentAssignee && !ended && runBusy
                    ? "添加留言（智能体正在执行中）…"
                    : "添加留言…"
              }
              maxLength={30000}
              value={commentDraft}
              disabled={allBusy}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void sendComment();
                }
              }}
              onChange={(e) => setCommentDraft(e.target.value)}
            />
            <Button
              variant="ghost"
              size="xs"
              className="task-detail-comment-send"
              aria-label="发送事项留言"
              disabled={allBusy || !commentDraft.trim()}
              onClick={() => void sendComment()}
            >
              <Send aria-hidden="true" />
              <span>发送</span>
            </Button>
          </div>
        </section>
          </>
        )}
      </div>
    </aside>
  );
}
