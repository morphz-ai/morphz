import { CollectionSearch } from "./CollectionSearch.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  Circle,
  CircleDashed,
  CircleCheck,
  CircleDot,
  Ban,
  ChevronDown,
  Clock3,
  Inbox,
  MessageCircle,
  Plus,
  SlidersHorizontal,
  X,
  List,
  Columns3,
  GripVertical,
} from "lucide-react";
import {
  orderedTasks,
  type Workspace,
  type TaskContent,
} from "../../../packages/core/src/model.js";
import { contentOwnershipTitle } from "../../../packages/core/src/content.js";
import type { WorkspaceClient } from "./client.js";
import { ComposerOptions } from "./ComposerOptions.js";
import {
  TaskProperties,
  TaskStatusSelect,
  useTaskArrangement,
} from "./TaskArrangement.js";
import { actorName } from "./client.js";
import { TaskRunPanel } from "./TaskRunPanel.js";
import { taskPresentation } from "../../../packages/core/src/task-runtime.js";
import {
  localDay,
  nextLocalDay,
  targetDueDateForGroup,
  taskGroups,
  taskOwners,
  taskStates,
  type TaskListOptions,
  type TaskArtifact,
} from "./task-list.js";
import { useObservedRead } from "./useObservedRead.js";
import { Button, EmptyState, Input, Select } from "./components/ui/index.js";

export function TaskList({
  state: rawState,
  client,
  loading = false,
  options,
  onOptions,
  onOpen,
  onCreate,
  toolbarTarget,
}: {
  state: Workspace;
  client: WorkspaceClient;
  loading?: boolean;
  options: TaskListOptions;
  onOptions(options: TaskListOptions): void;
  onOpen(id: string): void;
  onCreate(): void;
  toolbarTarget: HTMLElement | null;
}) {
  const [today, setToday] = useState(localDay);
  const [optimisticTasks, setOptimisticTasks] = useState<
    Map<string, Record<string, unknown>>
  >(() => new Map());
  const [optimisticOrder, setOptimisticOrder] = useState<string[] | null>(null);
  const setOptimisticTaskPatch = (
    taskId: string,
    patch: Record<string, unknown> | null,
  ) => {
    setOptimisticTasks((previous) => {
      const next = new Map(previous);
      if (patch === null) next.delete(taskId);
      else next.set(taskId, { ...(next.get(taskId) ?? {}), ...patch });
      return next;
    });
  };
  const state: Workspace =
    optimisticTasks.size === 0 && !optimisticOrder
      ? rawState
      : {
          ...rawState,
          ...(optimisticOrder ? { taskOrder: optimisticOrder } : {}),
          artifacts: rawState.artifacts.map((artifact) => {
            const patch = optimisticTasks.get(artifact.id);
            if (!patch || artifact.content.kind !== "task") return artifact;
            const { projectId, ...contentPatch } = patch;
            return {
              ...artifact,
              ...(typeof projectId === "string" ? { projectId } : {}),
              content: {
                ...artifact.content,
                ...contentPatch,
              } as TaskContent,
            };
          }),
        };
  const edit = useTaskArrangement(client, setOptimisticTaskPatch);
  const [dragging, setDragging] = useState<TaskArtifact | null>(null);
  const pointerDrag = useRef<{
    task: TaskArtifact;
    x: number;
    y: number;
    startX: number;
    startY: number;
  } | null>(null);
  const board = options.view === "board";
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState("");
  const [observedRuntimeErrors, setRuntimeErrors] = useState<{
    scope: string;
    errors: Record<string, string>;
  }>({ scope: "", errors: {} });
  const api = useRef(client);
  api.current = client;
  const [orderUndo, setOrderUndo] = useState<{
    ids: string[];
    revision: number;
    move?: {
      taskId: string;
      expectedRevision: number;
      execution: TaskContent["execution"];
    };
  } | null>(null);
  const [undo, setUndo] = useState<{
    id: string;
    title: string;
    revision: number;
    completed: boolean;
  } | null>(null);
  const undoButton = useRef<HTMLButtonElement>(null);
  const quickInputRef = useRef<HTMLInputElement>(null);
  const [quickTitle, setQuickTitle] = useState("");
  const [quickProjectId, setQuickProjectId] = useState("");
  const [quickBusy, setQuickBusy] = useState(false);
  const [quickFocused, setQuickFocused] = useState(false);
  const [folded, setFolded] = useState<string[]>([]);
  // A new filter should reveal its matches, including previously folded groups.
  useEffect(() => {
    setFolded([]);
  }, [options.owner, options.status, options.projectId, options.query, today]);
  const listRoot = useRef<HTMLElement>(null);
  const pendingBoardFocus = useRef<{
    id: string;
    targetStatus: string;
    origin: HTMLElement;
    outcome?: "confirmed" | "unconfirmed";
  } | null>(null);
  const cancelBoardFocusWatch = useRef<(() => void) | null>(null);
  function clearPendingBoardFocus() {
    cancelBoardFocusWatch.current?.();
    cancelBoardFocusWatch.current = null;
    pendingBoardFocus.current = null;
  }
  useEffect(() => () => clearPendingBoardFocus(), []);
  useEffect(() => {
    const tick = () => setToday(localDay());
    const timer = setInterval(tick, 60000);
    window.addEventListener("focus", tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", tick);
    };
  }, []);
  useEffect(() => {
    // A completed row leaves the pending list. Keep keyboard navigation in the
    // task surface without taking focus back from intentional navigation.
    if (undo && document.activeElement === document.body)
      undoButton.current?.focus();
  }, [undo]);
  const dateGroups = taskGroups(
    state,
    client.boot!.principalId,
    options,
    today,
    client.boot!.taskRuns,
  );
  // Observe the authorized list scope before applying execution-state filters.
  // A hidden row cannot observe itself, especially after restoring a saved filter.
  const runtimeTasks = taskGroups(
    state,
    client.boot!.principalId,
    { ...options, status: "all" },
    today,
  )
    .flatMap((group) => group.tasks)
    .filter(
      (task) =>
        task.content.runRequested > 0 &&
        state.actants.find((actor) => actor.id === task.content.assigneeId)
          ?.kind === "agent",
    );
  const runtimeScope = JSON.stringify({
    center: client.boot!.centerId,
    human: client.boot!.principalId,
    actant: client.boot!.actantId,
    identity: client.boot!.csrfToken,
    tasks: runtimeTasks.map((task) => [
      task.id,
      task.projectId,
      task.revision,
      task.content.assigneeId,
      task.content.runRequested,
    ]),
  });
  const runtimeErrors =
    observedRuntimeErrors.scope === runtimeScope
      ? observedRuntimeErrors.errors
      : {};
  const taskDomainRevision =
    (client.domainChangeRevisions?.platform ?? client.workspaceChangeRevision) +
    (client.domainChangeRevisions?.runtime ?? 0);
  useObservedRead({
    scope: runtimeScope,
    enabled: client.online && !!runtimeTasks.length,
    revision: taskDomainRevision,
    read: async (signal) => {
      let next = 0;
      const errors: Record<string, string> = {};
      const read = async () => {
        while (!signal.aborted && next < runtimeTasks.length) {
          const task = runtimeTasks[next++]!;
          try {
            await api.current.taskRuntime(task.id, undefined, {
              signal,
              isCurrent: () => !signal.aborted,
            });
          } catch (cause) {
            errors[task.id] =
              cause instanceof Error ? cause.message : "无法读取执行状态。";
          }
        }
      };
      // Bound concurrent Runtime reads; do not overlap batches or reread each
      // card separately. Filters cannot prevent hidden rows being reconciled.
      await Promise.all(
        Array.from({ length: Math.min(4, runtimeTasks.length) }, read),
      );
      // Failed reads alone may be retried. A healthy idle list has no timer.
      if (Object.keys(errors).length) throw errors;
      return errors;
    },
    publish: (errors) => {
      setRuntimeErrors((previous) =>
        previous.scope === runtimeScope &&
        JSON.stringify(previous.errors) === JSON.stringify(errors)
          ? previous
          : { scope: runtimeScope, errors },
      );
    },
    failed: (errors) =>
      setRuntimeErrors({
        scope: runtimeScope,
        errors: errors as Record<string, string>,
      }),
  });
  const actors = new Map(state.actants.map((actor) => [actor.id, actor]));
  const projectTitles = new Map(
    state.projects.map((p) => [p.id, p.kind === "inbox" ? "无项目" : p.title]),
  );
  const resultRequired = new Set<string>();
  for (const { content } of state.artifacts) {
    if (
      content.kind === "task" &&
      !["completed", "cancelled"].includes(content.execution)
    ) {
      for (const id of content.dependsOnIds) resultRequired.add(id);
    }
  }
  const presented = (a: TaskArtifact) =>
    taskPresentation(
      a.content,
      actors.get(a.content.assigneeId)?.kind === "human",
      client.boot!.taskRuns[a.id],
    );
  const boardGroups =
    board && options.status === "open"
      ? taskGroups(
          state,
          client.boot!.principalId,
          { ...options, status: "all" },
          today,
          client.boot!.taskRuns,
        )
      : dateGroups;
  const visibleIds = new Set(
    boardGroups
      .flatMap((g) => g.tasks)
      .filter((a) =>
        board && options.status === "open"
          ? presented(a).state !== "cancelled"
          : true,
      )
      .map((a) => a.id),
  );
  const tasks = orderedTasks(state).filter((a) => visibleIds.has(a.id));
  const quickProjects = state.projects.filter(
    (p) =>
      p.members.includes(client.boot!.principalId) &&
      !p.deletedAt &&
      !p.archivedAt &&
      (!p.kind || ["project", "desk"].includes(p.kind)),
  );
  const resolvedQuickProjectId =
    options.projectId && quickProjects.some((p) => p.id === options.projectId)
      ? options.projectId
      : quickProjectId && quickProjects.some((p) => p.id === quickProjectId)
        ? quickProjectId
        : (quickProjects.find((p) => p.kind === "desk")?.id ??
          quickProjects[0]?.id ??
          "");
  const columns = [
    { label: "待处理", status: "planned" },
    { label: "进行中", status: "active" },
    { label: "等待", status: "waiting" },
    { label: "已完成", status: "completed" },
  ] as const;
  const groups = board
    ? [
        ...columns.map((column) => ({
          ...column,
          tasks: tasks.filter((a) => presented(a).state === column.status),
        })),
        ...(tasks.some((a) => presented(a).state === "cancelled")
          ? [
              {
                label: "已取消",
                status: "cancelled" as const,
                tasks: tasks.filter((a) => presented(a).state === "cancelled"),
              },
            ]
          : []),
      ]
    : dateGroups.map((group) => ({ ...group, status: null }));
  const count = tasks.length;
  useLayoutEffect(() => {
    const target = pendingBoardFocus.current;
    if (!target) return;
    if (!board || !client.online) {
      clearPendingBoardFocus();
      return;
    }
    if (busy || edit.busy || !target.outcome) return;
    const column =
      target.outcome === "unconfirmed"
        ? ""
        : `[data-task-state="${target.targetStatus}"] `;
    const handle = listRoot.current?.querySelector<HTMLButtonElement>(
      `${column}[data-task-id="${CSS.escape(target.id)}"] .task-drag-handle`,
    );
    if (!handle || handle.getAttribute("aria-disabled") === "true") return;
    clearPendingBoardFocus();
    const active = document.activeElement;
    if (
      active === null ||
      active === document.body ||
      active === target.origin
    ) {
      handle.focus({ preventScroll: true });
    }
  }, [board, busy, edit.busy, client.online, groups]);
  async function reorder(
    source: TaskArtifact,
    target: TaskArtifact | undefined,
    after = false,
    status?: TaskContent["execution"],
    targetGroupLabel?: string,
  ) {
    if (pending.current || edit.busy) return;
    if (!board) {
      const sourceGroup = groups.find((g) =>
        g.tasks.some((t) => t.id === source.id),
      );
      const destLabel =
        targetGroupLabel ??
        (target
          ? groups.find((g) => g.tasks.some((t) => t.id === target.id))?.label
          : undefined);
      if (destLabel && sourceGroup && destLabel !== sourceGroup.label) {
        if (["completed", "cancelled"].includes(presented(source).state)) {
          setError("已完成或已取消的事项不会按截止日期分组；请先调整状态。");
          return;
        }
        const nextDue = targetDueDateForGroup(destLabel, today);
        if (nextDue === undefined) {
          setError(
            `不能拖入「${destLabel}」分组；请直接修改截止日期或状态。`,
          );
          return;
        }
        pending.current = true;
        setBusy(true);
        setError("");
        setOptimisticTaskPatch(source.id, { dueDate: nextDue });
        try {
          await client.execute({
            type: "arrange-task",
            taskId: source.id,
            expectedRevision: source.revision,
            changes: { dueDate: nextDue },
          });
        } catch (e) {
          setError(e instanceof Error ? e.message : "截止日期未保存。");
        } finally {
          setOptimisticTaskPatch(source.id, null);
          pending.current = false;
          setBusy(false);
        }
        return;
      }
    }
    const move =
      status && status !== presented(source).state
        ? {
            taskId: source.id,
            expectedRevision: source.revision,
            execution: status,
          }
        : undefined;
    if (move && source.content.assigneeId !== client.boot!.actantId) {
      setError("Morphz 的执行进度不能拖动修改；可以在同一列调整顺序。");
      return;
    }
    const previous = tasks.map((a) => a.id),
      next = previous.filter((id) => id !== source.id);
    const index = target
      ? next.indexOf(target.id) + (after ? 1 : 0)
      : next.length;
    next.splice(Math.max(0, index), 0, source.id);
    if (!move && JSON.stringify(previous) === JSON.stringify(next)) return;
    pending.current = true;
    const boardFocus =
      pendingBoardFocus.current?.id === source.id
        ? pendingBoardFocus.current
        : null;
    setBusy(true);
    setError("");
    setOptimisticOrder(next);
    if (move) setOptimisticTaskPatch(source.id, { execution: move.execution });
    try {
      await client.execute({
        type: "reorder-tasks",
        taskIds: next,
        expectedOrderRevision: state.taskOrderRevision,
        ...(move ? { move } : {}),
      });
      if (boardFocus && pendingBoardFocus.current === boardFocus)
        boardFocus.outcome = "confirmed";
      setOrderUndo({
        ids: previous,
        revision: state.taskOrderRevision + 1,
        ...(move
          ? {
              move: {
                ...move,
                expectedRevision: source.revision + 1,
                execution: source.content.execution,
              },
            }
          : {}),
      });
    } catch (e) {
      if (boardFocus && pendingBoardFocus.current === boardFocus)
        boardFocus.outcome = "unconfirmed";
      setError(e instanceof Error ? e.message : "排序未确认。");
    } finally {
      setOptimisticOrder(null);
      if (move) setOptimisticTaskPatch(source.id, null);
      pending.current = false;
      setBusy(false);
    }
  }
  async function undoOrder() {
    if (!orderUndo || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await client.execute({
        type: "reorder-tasks",
        taskIds: orderUndo.ids,
        expectedOrderRevision: orderUndo.revision,
        move: orderUndo.move,
      });
      setOrderUndo(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "撤销未确认。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  async function createQuickTask() {
    const title = quickTitle.trim();
    if (!title || quickBusy || !resolvedQuickProjectId || !client.online) return;
    setQuickBusy(true);
    setError("");
    try {
      await client.execute({
        type: "create-artifact",
        projectId: resolvedQuickProjectId,
        title,
        content: {
          kind: "task",
          description: "",
          assigneeId: client.boot!.actantId,
          model: null,
          reasoningEffort: null,
          priority: "normal",
          assignment: "proposed",
          execution: "planned",
          delivery: "none",
          dueDate: null,
          notBefore: null,
          everySeconds: null,
          runRequested: 0,
          dependsOnIds: [],
          watchSourceIds: [],
          resultIds: [],
        },
      });
      setQuickTitle("");
      setFolded((labels) => labels.filter((label) => label !== "未设截止日期"));
      requestAnimationFrame(() => quickInputRef.current?.focus());
    } catch (e) {
      setError(e instanceof Error ? e.message : "快速创建事项失败。");
    } finally {
      setQuickBusy(false);
    }
  }
  async function complete(
    id: string,
    revision: number,
    completed: boolean,
    title: string,
  ) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setOptimisticTaskPatch(id, {
      execution: completed ? "completed" : "planned",
    });
    try {
      await client.execute({
        type: "set-task-completed",
        taskId: id,
        expectedRevision: revision,
        completed,
      });
      setUndo({ id, revision: revision + 1, completed, title });
    } catch (error) {
      setError(error instanceof Error ? error.message : "操作未确认，请重试。");
    } finally {
      setOptimisticTaskPatch(id, null);
      pending.current = false;
      setBusy(false);
    }
  }
  const ownerSelect = (
    <Select
      className="w-auto max-w-[130px]"
      aria-label="事项负责人筛选"
      value={options.owner}
      onChange={(e) =>
        onOptions({
          ...options,
          owner: e.target.value as TaskListOptions["owner"],
        })
      }
    >
      {Object.entries(taskOwners).map(([key, label]) => (
        <option key={key} value={key}>
          {label}
        </option>
      ))}
    </Select>
  );
  // The board keeps completed cards visible after a drag, excluding cancelled cards.
  const statusLabels = board ? { ...taskStates, open: "未取消" } : taskStates;
  const statusSelect = (
    <Select
      className="w-auto max-w-[130px]"
      aria-label="事项状态筛选"
      value={options.status}
      onChange={(e) =>
        onOptions({
          ...options,
          status: e.target.value as TaskListOptions["status"],
        })
      }
    >
      {Object.entries(statusLabels).map(([key, label]) => (
        <option key={key} value={key}>
          {label}
        </option>
      ))}
    </Select>
  );
  const projectSelect = (
    <Select
      className="w-auto max-w-[130px]"
      aria-label="事项项目筛选"
      value={options.projectId ?? ""}
      onChange={(e) => onOptions({ ...options, projectId: e.target.value })}
    >
      <option value="">全部项目</option>
      {state.projects
        .filter((p) => !p.deletedAt && !p.archivedAt)
        .filter(
          (p) =>
            !p.kind ||
            p.kind === "project" ||
            (p.kind === "inbox" &&
              p.ownerPrincipalId === client.boot!.principalId),
        )
        .map((p) => (
          <option key={p.id} value={p.id}>
            {p.kind === "inbox" ? "无项目" : p.title}
          </option>
        ))}
    </Select>
  );
  const search = (
    <CollectionSearch
      className="task-search"
      label="搜索事项"
      clearLabel="清除事项搜索"
      maxLength={200}
      value={options.query}
      onChange={(query) => onOptions({ ...options, query })}
    />
  );
  return (
    <section
      ref={listRoot}
      className={`collection matter-collection task-list${board ? " task-board" : ""}`}
      aria-label="事项列表"
    >
      {toolbarTarget &&
        createPortal(
          <div className="task-list-toolbar">
            <div className="task-view-tabs" role="group" aria-label="事项视图">
              <Button
                unstyled
                title="清单"
                aria-label="清单视图"
                aria-pressed={!board}
                onClick={() => onOptions({ ...options, view: "list" })}
              >
                <List />
              </Button>
              <Button
                unstyled
                title="看板"
                aria-label="看板视图"
                aria-pressed={board}
                onClick={() => onOptions({ ...options, view: "board" })}
              >
                <Columns3 />
              </Button>
            </div>
            <div className="task-list-wide">
              <div
                className="task-owner-tabs"
                role="group"
                aria-label="事项负责人"
              >
                {Object.entries(taskOwners).map(([key, label]) => (
                  <Button
                    unstyled
                    key={key}
                    aria-pressed={options.owner === key}
                    onClick={() =>
                      onOptions({
                        ...options,
                        owner: key as TaskListOptions["owner"],
                      })
                    }
                  >
                    {label}
                  </Button>
                ))}
              </div>
              {search}
              {statusSelect}
              {projectSelect}
            </div>
            <div className="task-list-narrow">
              {search}
              <ComposerOptions
                below
                label={`筛选事项：${taskOwners[options.owner]} · ${statusLabels[options.status]}`}
                menuLabel="筛选事项"
                triggerIcon={
                  <>
                    <SlidersHorizontal />
                    <span>
                      {taskOwners[options.owner]} ·{" "}
                      {statusLabels[options.status]}
                    </span>
                  </>
                }
                options={[]}
                content={() => (
                  <div className="task-filter-panel">
                    <label>负责人{ownerSelect}</label>
                    <label>状态{statusSelect}</label>
                    <label>项目{projectSelect}</label>
                    {search}
                  </div>
                )}
              />
            </div>
            <small className="task-list-count">{count} 项</small>
            <Button
              variant="secondary"
              size="sm"
              className="secondary-action"
              aria-label="新建事项"
              title="新建事项"
              onClick={onCreate}
            >
              <Plus />
              <span className="toolbar-action-label">新建</span>
            </Button>
          </div>,
          toolbarTarget,
        )}
      {error && (
        <div role="alert" className="task-list-error">
          <span>{error}</span>
          <Button
            unstyled
            className="icon-button"
            aria-label="关闭错误提示"
            onClick={() => setError("")}
          >
            <X />
          </Button>
        </div>
      )}
      {edit.feedback}
      {orderUndo && (
        <div className="task-completion-feedback" role="status">
          <span>已调整顺序</span>
          <Button
            variant="secondary"
            size="xs"
            disabled={busy || !client.online}
            onClick={() => void undoOrder()}
          >
            撤销
          </Button>
          <Button
            unstyled
            className="icon-button"
            aria-label="关闭排序提示"
            onClick={() => setOrderUndo(null)}
          >
            <X />
          </Button>
        </div>
      )}
      {undo && (
        <div className="task-completion-feedback" role="status">
          <span>
            {undo.completed ? "已完成" : "已重新打开"}：{undo.title}
          </span>
          <Button
            variant="secondary"
            size="xs"
            ref={undoButton}
            disabled={busy || !client.online}
            title="撤销事项状态，不会撤回已产生的后续执行或结果"
            onClick={() =>
              void complete(undo.id, undo.revision, !undo.completed, undo.title)
            }
          >
            撤销
          </Button>
          <Button
            unstyled
            className="icon-button"
            aria-label="关闭完成提示"
            onClick={() => setUndo(null)}
          >
            <X />
          </Button>
        </div>
      )}
      {quickProjects.length > 0 && (
        <form
          className="task-quick-add"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget))
              setQuickFocused(false);
          }}
          aria-label="快速新建事项"
          onSubmit={(e) => {
            e.preventDefault();
            void createQuickTask();
          }}
        >
          <Plus aria-hidden="true" />
          <Input
            unstyled
            ref={quickInputRef}
            aria-label="快速新建事项标题"
            placeholder="快速添加我的事项，按 Enter 创建…"
            maxLength={180}
            value={quickTitle}
            disabled={quickBusy || !client.online}
            onFocus={() => setQuickFocused(true)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape") {
                event.stopPropagation();
                event.currentTarget.blur();
              }
            }}
            onChange={(e) => setQuickTitle(e.target.value)}
          />
          {(quickTitle.trim() || quickFocused) &&
            !options.projectId &&
            quickProjects.length > 1 && (
              <Select
                aria-label="快速新建归属项目"
                value={resolvedQuickProjectId}
                disabled={quickBusy || !client.online}
                onChange={(e) => setQuickProjectId(e.target.value)}
              >
                {quickProjects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {contentOwnershipTitle(p)}
                  </option>
                ))}
              </Select>
            )}
          <Button
            type="submit"
            variant="secondary"
            size="sm"
            className="secondary-action"
            disabled={
              quickBusy ||
              !quickTitle.trim() ||
              !resolvedQuickProjectId ||
              !client.online
            }
          >
            {quickBusy ? "创建中…" : "添加"}
          </Button>
        </form>
      )}
      <div className={board ? "task-board-columns" : "task-list-groups"}>
        {groups.map((group) => (
          <section
            className={`task-date-group${board ? (group.status === "cancelled" ? " task-cancelled-group" : " task-board-column") : ""}`}
            key={group.label}
            aria-label={group.label}
            data-task-state={group.status ?? ""}
            data-task-group={group.label}
            data-drop-target={
              !!dragging &&
              (board || targetDueDateForGroup(group.label, today) !== undefined)
            }
            onDragOver={(e) => {
              if (dragging) {
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (dragging)
                void reorder(
                  dragging,
                  group.tasks.filter((a) => a.id !== dragging.id).at(-1),
                  true,
                  group.status ?? undefined,
                  group.label,
                );
              setDragging(null);
            }}
          >
            <h2
              className="task-group-heading"
              data-overdue={group.label === "已逾期"}
            >
              {board ? (
                <>
                  {group.status === "completed" ? (
                    <CircleCheck />
                  ) : group.status === "active" ? (
                    <CircleDot />
                  ) : group.status === "waiting" ? (
                    <Clock3 />
                  ) : group.status === "cancelled" ? (
                    <Ban />
                  ) : (
                    <CircleDashed />
                  )}
                  <span>{group.label}</span>
                  <small>{group.tasks.length}</small>
                </>
              ) : (
                <Button
                  size="sm"
                  className="task-fold"
                  aria-expanded={!folded.includes(group.label)}
                  onClick={() =>
                    setFolded((labels) =>
                      labels.includes(group.label)
                        ? labels.filter((label) => label !== group.label)
                        : [...labels, group.label],
                    )
                  }
                >
                  <ChevronDown aria-hidden="true" />
                  {group.label}
                  <small>{group.tasks.length}</small>
                </Button>
              )}
            </h2>
            <ul hidden={!board && folded.includes(group.label)}>
              {group.tasks.map((a) => {
                const task = a.content;
                const actor = actors.get(task.assigneeId);
                const own =
                  actor?.kind === "human" &&
                  task.assigneeId === client.boot!.actantId;
                const progress = presented(a);
                const done = progress.state === "completed";
                const ended = done || progress.state === "cancelled";
                const status = progress.label;
                const canComplete =
                  own &&
                  task.execution !== "cancelled" &&
                  client.boot!.capabilities.taskCompletion;
                const needsResult = !done && resultRequired.has(a.id);
                const arrangement = (
                  <ComposerOptions
                    below
                    label={`安排事项：${a.title}`}
                    menuLabel="安排事项"
                    triggerIcon={<SlidersHorizontal />}
                    options={[]}
                    content={() => (
                      <div className="task-arrange-popover">
                        <TaskProperties
                          artifact={a}
                          state={state}
                          client={client}
                          busy={busy || edit.busy}
                          onChange={edit.save}
                          showStatus={false}
                        />
                      </div>
                    )}
                  />
                );
                const executionActions = (!own || !board) && (
                  <TaskRunPanel
                    compact
                    runtimeObserved
                    runtimeReadError={runtimeErrors[a.id]}
                    artifact={a}
                    state={state}
                    client={client}
                    onRespond={() => onOpen(a.id)}
                    onOpen={onOpen}
                    beforeMore={board ? undefined : arrangement}
                    rowStatus={
                      own && !board ? (
                        <TaskStatusSelect
                          artifact={a}
                          client={client}
                          busy={busy || edit.busy}
                          onChange={edit.save}
                        />
                      ) : undefined
                    }
                  />
                );
                return (
                  <li
                    className="task-row"
                    key={a.id}
                    data-completed={done}
                    data-status={progress.state}
                    data-task-id={a.id}
                    draggable={!busy && !edit.busy && client.online}
                    onDragStart={(e) => {
                      // The grip owns a captured pointer gesture. Do not let
                      // its draggable ancestor also start a native drag loop,
                      // which can consume pointerup on the desktop host.
                      if (
                        pointerDrag.current ||
                        (e.target as HTMLElement).closest("input, select")
                      ) {
                        e.preventDefault();
                        return;
                      }
                      setDragging(a);
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", a.id);
                    }}
                    onDragEnd={() => setDragging(null)}
                    onDragOver={(e) => {
                      if (dragging) {
                        e.preventDefault();
                        e.stopPropagation();
                        e.dataTransfer.dropEffect = "move";
                      }
                    }}
                    onDrop={(e) => {
                      if (!dragging) return;
                      e.preventDefault();
                      e.stopPropagation();
                      if (dragging.id !== a.id)
                        void reorder(
                          dragging,
                          a,
                          e.clientY >
                            e.currentTarget.getBoundingClientRect().top +
                              e.currentTarget.getBoundingClientRect().height /
                                2,
                          group.status ?? undefined,
                          group.label,
                        );
                      setDragging(null);
                    }}
                  >
                    <Button
                      unstyled
                      className="task-drag-handle"
                      aria-label={`排序：${a.title}`}
                      title={
                        board
                          ? own
                            ? "拖动排序或移到其他状态列；按 ↑ / ↓ 调序，按 ← / → 切换状态列"
                            : "同列拖动排序；执行状态由 Morphz 更新"
                          : "同组拖动排序，或拖到其他日期组调整截止日期；按 ↑ / ↓ 调序"
                      }
                      aria-disabled={busy || edit.busy || !client.online}
                      style={{ touchAction: "none" }}
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        if (
                          pending.current ||
                          busy ||
                          edit.busy ||
                          !client.online
                        ) {
                          e.preventDefault();
                          return;
                        }
                        e.preventDefault();
                        e.currentTarget.focus();
                        e.currentTarget.setPointerCapture(e.pointerId);
                        pointerDrag.current = {
                          task: a,
                          x: e.clientX,
                          y: e.clientY,
                          startX: e.clientX,
                          startY: e.clientY,
                        };
                      }}
                      onPointerMove={(e) => {
                        const start = pointerDrag.current;
                        if (start) {
                          start.x = e.clientX;
                          start.y = e.clientY;
                        }
                        if (
                          start &&
                          Math.hypot(
                            start.x - start.startX,
                            start.y - start.startY,
                          ) > 6
                        )
                          setDragging(start.task);
                      }}
                      onPointerUp={() => {
                        const start = pointerDrag.current;
                        pointerDrag.current = null;
                        setDragging(null);
                        if (
                          !start ||
                          Math.hypot(
                            start.x - start.startX,
                            start.y - start.startY,
                          ) <= 6
                        )
                          return;
                        const hit = document.elementFromPoint(start.x, start.y);
                        const row = hit?.closest<HTMLElement>("[data-task-id]");
                        const column =
                          hit?.closest<HTMLElement>("[data-task-group]");
                        if (!column) return;
                        const destGroupLabel = column.dataset.taskGroup;
                        const destination = groups.find(
                          (g) => g.label === destGroupLabel,
                        );
                        const target = row
                          ? tasks.find((t) => t.id === row.dataset.taskId)
                          : destination?.tasks
                              .filter((t) => t.id !== start.task.id)
                              .at(-1);
                        if (target?.id === start.task.id) return;
                        void reorder(
                          start.task,
                          target,
                          row
                            ? start.y >
                                row.getBoundingClientRect().top +
                                  row.getBoundingClientRect().height / 2
                            : true,
                          destination?.status ?? undefined,
                          destGroupLabel,
                        );
                      }}
                      onPointerCancel={() => {
                        pointerDrag.current = null;
                        setDragging(null);
                      }}
                      onLostPointerCapture={() => {
                        pointerDrag.current = null;
                        setDragging(null);
                      }}
                      onKeyDown={(e) => {
                        if (
                          pending.current ||
                          busy ||
                          edit.busy ||
                          !client.online
                        )
                          return;
                        if (
                          board &&
                          own &&
                          (e.key === "ArrowLeft" || e.key === "ArrowRight")
                        ) {
                          const colIndex = columns.findIndex(
                            (c) => c.status === group.status,
                          );
                          if (colIndex < 0) return;
                          const nextCol =
                            columns[
                              colIndex + (e.key === "ArrowLeft" ? -1 : 1)
                            ];
                          if (!nextCol) return;
                          e.preventDefault();
                          const dest = groups.find(
                            (g) => g.status === nextCol.status,
                          );
                          const origin = e.currentTarget;
                          const target = {
                            id: a.id,
                            targetStatus: nextCol.status,
                            origin,
                          };
                          clearPendingBoardFocus();
                          pendingBoardFocus.current = target;
                          const onPointerDown = (event: PointerEvent) => {
                            const node = event.target as Node | null;
                            if (!node || !origin.contains(node)) {
                              clearPendingBoardFocus();
                            }
                          };
                          const onFocusIn = (event: FocusEvent) => {
                            const node = event.target as Node | null;
                            if (
                              node &&
                              node !== document.body &&
                              node !== document.documentElement &&
                              node !== origin &&
                              !origin.contains(node)
                            ) {
                              clearPendingBoardFocus();
                            }
                          };
                          document.addEventListener(
                            "pointerdown",
                            onPointerDown,
                            true,
                          );
                          document.addEventListener("focusin", onFocusIn, true);
                          cancelBoardFocusWatch.current = () => {
                            document.removeEventListener(
                              "pointerdown",
                              onPointerDown,
                              true,
                            );
                            document.removeEventListener(
                              "focusin",
                              onFocusIn,
                              true,
                            );
                          };
                          void reorder(
                            a,
                            dest?.tasks.filter((t) => t.id !== a.id).at(-1),
                            true,
                            nextCol.status,
                          );
                          return;
                        }
                        if (!["ArrowUp", "ArrowDown"].includes(e.key)) return;
                        e.preventDefault();
                        const index = group.tasks.findIndex(
                          (t) => t.id === a.id,
                        );
                        const target =
                          group.tasks[index + (e.key === "ArrowUp" ? -1 : 1)];
                        if (target)
                          void reorder(a, target, e.key === "ArrowDown");
                      }}
                    >
                      <GripVertical />
                    </Button>
                    {canComplete && needsResult ? (
                      <Button
                        unstyled
                        className="task-toggle"
                        aria-label={`提交结果：${a.title}`}
                        title="此事项关联后续工作，请打开详情提交结果"
                        onClick={() => onOpen(a.id)}
                      >
                        <MessageCircle />
                      </Button>
                    ) : canComplete ? (
                      <Button
                        unstyled
                        className="task-toggle"
                        role="checkbox"
                        aria-checked={done}
                        aria-label={`${done ? "重新打开" : "标记完成"}：${a.title}`}
                        disabled={busy || !client.online}
                        title={
                          done
                            ? "重新打开事项（不撤回已产生的后续执行）"
                            : "标记完成"
                        }
                        onClick={() =>
                          void complete(a.id, a.revision, !done, a.title)
                        }
                      >
                        {done ? <Check /> : <Circle />}
                      </Button>
                    ) : (
                      <span className="task-status-icon" title={status}>
                        {done ? (
                          <Check />
                        ) : presented(a).state === "cancelled" ? (
                          <Ban />
                        ) : presented(a).state === "waiting" ? (
                          <Clock3 />
                        ) : (
                          <CircleDashed />
                        )}
                      </span>
                    )}
                    <Button
                      unstyled
                      className="task-row-open"
                      aria-label={`打开事项：${a.title}`}
                      onClick={() => onOpen(a.id)}
                    >
                      <span className="task-row-copy">
                        <h3>{a.title}</h3>
                        <span className="task-row-details">
                          {!board && (
                            <span>{projectTitles.get(a.projectId)}</span>
                          )}
                          {!board && options.owner !== "mine" && (
                            <span>{actorName(state, task.assigneeId)}</span>
                          )}
                          {own && needsResult && <span>需提交结果</span>}
                          {(board
                            ? status !== group.label
                            : !own || progress.state === "waiting") && (
                            <span
                              title={[status, progress.reason]
                                .filter(Boolean)
                                .join("。")}
                            >
                              {status}
                            </span>
                          )}
                        </span>
                      </span>
                      <span className="task-row-trailing">
                        {!board && task.dueDate && (
                          <time
                            dateTime={task.dueDate}
                            className="task-due"
                            data-overdue={!ended && task.dueDate < today}
                            title={`截止日期：${task.dueDate}`}
                          >
                            {task.dueDate === today
                              ? "今天"
                              : task.dueDate.slice(0, 4) === today.slice(0, 4)
                                ? `${Number(task.dueDate.slice(5, 7))}月${Number(task.dueDate.slice(8))}日`
                                : task.dueDate}
                          </time>
                        )}
                      </span>
                    </Button>
                    {board ? (
                      <>
                        <TaskProperties
                          artifact={a}
                          state={state}
                          client={client}
                          busy={busy || edit.busy}
                          onChange={edit.save}
                          showStatus={false}
                        />
                        {executionActions}
                      </>
                    ) : (
                      <div className="task-row-controls">
                        {executionActions}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
      {dragging &&
        !board &&
        !["completed", "cancelled"].includes(presented(dragging).state) &&
        (["今天到期", "之后到期", "未设截止日期"] as const).some(
          (label) => !groups.some((g) => g.label === label),
        ) && (
          <div className="task-date-drop-dock" aria-label="拖放调整截止日期">
            {(["今天到期", "之后到期", "未设截止日期"] as const)
              .filter((label) => !groups.some((g) => g.label === label))
              .map((label) => (
                <div
                  key={label}
                  className="task-date-drop-target"
                  data-task-group={label}
                  data-drop-target="true"
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (dragging)
                      void reorder(dragging, undefined, true, undefined, label);
                    setDragging(null);
                  }}
                >
                  <span>移至「{label}」</span>
                  <small>
                    {label === "今天到期"
                      ? today
                      : label === "之后到期"
                        ? nextLocalDay(today)
                        : "清除截止日期"}
                  </small>
                </div>
              ))}
          </div>
        )}
      {!count && loading && (
        <div
          className="empty-state mt-4 flex flex-col items-center justify-center gap-2 py-8 text-sm text-[var(--mz-ink-muted,currentColor)] opacity-75"
          role="status"
          aria-live="polite"
        >
          <Clock3 className="w-4 h-4 animate-spin" aria-hidden="true" />
          <span>正在加载事项…</span>
        </div>
      )}
      {!count && !loading && (
        <EmptyState
          className="empty-state mt-4"
          icon={<Inbox className="w-4 h-4" />}
          title={
            options.query.trim()
              ? "没有找到匹配的事项"
              : options.status === "completed"
                ? "还没有已完成事项"
                : options.status === "open"
                  ? "目前没有待处理事项"
                  : "没有符合筛选的事项"
          }
          action={
            options.query.trim() ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onOptions({ ...options, query: "" })}
              >
                清除搜索
              </Button>
            ) : options.owner !== "mine" ||
              options.status !== "open" ||
              (options.projectId ?? "") !== "" ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  onOptions({
                    ...options,
                    owner: "mine",
                    status: "open",
                    projectId: "",
                  })
                }
              >
                重置筛选
              </Button>
            ) : (
              <Button variant="primary" size="sm" onClick={onCreate}>
                创建第一条事项
              </Button>
            )
          }
        />
      )}
    </section>
  );
}
