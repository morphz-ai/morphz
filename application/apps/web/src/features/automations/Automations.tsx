import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpRight,
  CalendarClock,
  CircleX,
  Clock3,
  History,
  MessageSquareReply,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Repeat2,
} from "lucide-react";
import {
  automationHistorySchema,
  automationItemSchema,
  automationLabels,
  automationPageSchema,
  automationResultSchema,
  type AutomationItem,
  type AutomationSpec,
  type AutomationWrite,
} from "../../../../../packages/core/src/automation.js";
import {
  modelCatalogSchema,
  type ModelCatalog,
} from "../../../../../packages/core/src/inference.js";
import { routinesName } from "../../../../../packages/core/src/application-names.js";
import type { TaskRunTraceStep } from "../../../../../packages/core/src/task-run-trace.js";
import { ComposerOptions, type ComposerOption } from "../../ComposerOptions.js";
import { CollectionCreateButton } from "../../components/CollectionCreateButton.js";
import { applicationCall } from "../../application-transport.js";
import type { WorkspaceClient } from "../../client.js";
import {
  Button,
  Dialog,
  DialogBody,
  DialogDescription,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogClose,
  EmptyState,
  Separator,
  Field,
  FieldError,
  Input,
  Select,
  Textarea,
} from "../../components/ui/index.js";
import { useResourceActions } from "../../resource-actions.js";

type ClientProps = { client: WorkspaceClient };
type Open = { id: string } | { projectId: string };
type Navigation = {
  openApp: () => void;
  detail: (id: string) => void;
  create: (projectId: string) => void;
  change: number;
  refresh: () => void;
};
const NavigationContext = createContext<Navigation | null>(null);
export const useAutomations = () => useContext(NavigationContext);
const invoke = (
  identityGeneration: string,
  params: unknown,
  signal?: AbortSignal,
) =>
  applicationCall("automations.invoke", params, {
    identityGeneration,
    signal: signal ?? AbortSignal.timeout(25000),
  });
function errorText(e: unknown) {
  return e instanceof Error ? e.message : "暂时无法加载日常安排。";
}
function localTime(iso: string) {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
}
function time(iso: string) {
  return new Date(iso).toLocaleString("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}
function frequency(seconds: number | null) {
  if (!seconds) return "单次";
  if (seconds === 3600) return "每小时";
  if (seconds === 86400) return "每天";
  if (seconds === 604800) return "每周";
  for (const [value, name] of [
    [86400, "天"],
    [3600, "小时"],
    [60, "分钟"],
    [1, "秒"],
  ] as const)
    if (!(seconds % value)) return "每 " + seconds / value + " " + name;
  return "";
}
function scheduleStatus(row: AutomationItem) {
  return row.status === "queued" && row.nextAt
    ? "下次 " + time(row.nextAt)
    : automationLabels[row.status];
}
function when(row: AutomationItem) {
  return [frequency(row.intervalSeconds), scheduleStatus(row)].join(" · ");
}
export function AutomationProvider({
  client,
  openApp,
  children,
}: ClientProps & { openApp: () => void; children: ReactNode }) {
  const [opened, setOpened] = useState<{ target: Open; identity: string }>();
  const [change, invalidate] = useState(0);
  const identity =
    client.boot!.csrfToken + ":" + client.conversationSearchGeneration;
  const refresh = useCallback(() => invalidate((v) => v + 1), []);
  const open = (target: Open) => setOpened({ target, identity });
  return (
    <NavigationContext.Provider
      value={{
        openApp,
        detail: (id) => open({ id }),
        create: (projectId) => open({ projectId }),
        change,
        refresh,
      }}
    >
      {children}
      {opened?.identity === identity && (
        <AutomationDialog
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
  const nav = useAutomations();
  const identity = client.boot!.csrfToken;
  const [page, setPage] = useState<{
    items: AutomationItem[];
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
            .filter((i) => i.kind === "automation")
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
        const result = automationPageSchema.parse(v);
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
    error: client.online ? error : "连接已断开，重新连接后可查看日常安排。",
    next: visible?.next,
    more: () => visible?.next && setCursor({ scope, after: visible.next }),
    refresh: nav?.refresh,
  };
}
export function AutomationSidebar({ client }: ClientProps) {
  const nav = useAutomations();
  const { items, error, loading, next, refresh } = useDirectory(
    client,
    true,
    4,
  );
  if (!nav) return null;
  return (
    <>
      <div className="subject-section-heading">
        <h3>{routinesName.zh}</h3>
        <Button
          variant="ghost"
          size="icon-sm"
          className="icon-button"
          aria-label="查看全部日常"
          title="查看全部日常"
          onClick={nav.openApp}
        >
          <ArrowUpRight aria-hidden="true" />
        </Button>
      </div>
      {error ? (
        <p role="alert" className="muted">
          {error}{" "}
          <Button variant="link" disabled={!client.online} onClick={refresh}>
            重试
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
        <p className="muted">还没有日常安排。</p>
      )}
      {loading && (
        <p className="muted" role="status">
          读取中…
        </p>
      )}
      {next && <small className="muted">仅显示最近添加的 4 项</small>}
      <Separator className="my-3" />
    </>
  );
}

export function AutomationsWorkspace({
  client,
  projectId,
  active,
  toolbarTarget,
}: ClientProps & {
  projectId: string;
  active: boolean;
  toolbarTarget?: HTMLElement | null;
}) {
  const nav = useAutomations();
  const { items, error, loading, next, more, refresh } = useDirectory(
    client,
    active,
    12,
  );
  if (!active || !nav) return null;
  const add = () => nav.create(projectId);
  const tools = (
    <div className="ml-auto flex items-center gap-2">
      <Button
        size="icon-sm"
        variant="ghost"
        className="icon-button"
        aria-label="刷新日常"
        title="刷新日常"
        disabled={loading || !client.online}
        onClick={refresh}
      >
        <RefreshCw
          className={loading ? "spin" : undefined}
          aria-hidden="true"
        />
      </Button>
      <CollectionCreateButton
        label="添加日常"
        text="添加"
        onClick={add}
        disabled={!client.online}
      />
    </div>
  );
  return (
    <section
      className="task-stream-inner collection-results"
      aria-label="日常工作区"
    >
      {toolbarTarget ? createPortal(tools, toolbarTarget) : tools}
      {!items.length && !error && !loading && (
        <EmptyState
          icon={<CalendarClock className="w-4 h-4" aria-hidden="true" />}
          title="还没有日常安排"
          description="试着在对话里说「每周五，帮我整理这周的读书笔记」。"
          action={
            <Button
              variant="secondary"
              size="sm"
              className="secondary-action"
              onClick={add}
              disabled={!client.online}
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              添加第一项日常
            </Button>
          }
        />
      )}
      {items.length > 0 && (
        <div className="task-stream-section">
          <h2 className="task-section-heading">我的日常</h2>
          <ul className="task-stream-list">
            {items.map((a) => (
              <li key={a.id} className="min-w-0">
                <Button
                  variant="ghost"
                  className="task-row task-stream-item h-auto w-full items-start justify-start gap-2 text-left font-normal whitespace-normal"
                  onClick={() => nav.detail(a.id)}
                >
                  <span className="task-status-icon" aria-hidden="true">
                    {a.intervalSeconds ? <Repeat2 /> : <Clock3 />}
                  </span>
                  <span className="task-stream-main">
                    <span className="task-stream-title-row flex-wrap">
                      <span className="task-stream-title">{a.title}</span>
                      <span className="task-due tabular-nums">
                        {scheduleStatus(a)}
                      </span>
                    </span>
                    <span className="task-stream-meta wrap-anywhere">
                      {frequency(a.intervalSeconds)} · {a.model ?? "默认模型"}
                    </span>
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && (
        <FieldError>
          {error}{" "}
          <Button
            variant="link"
            onClick={refresh}
            disabled={!client.online || loading}
          >
            重试
          </Button>
        </FieldError>
      )}
      {loading ? (
        <p className="muted" role="status">
          读取中…
        </p>
      ) : (
        next && (
          <Button variant="ghost" onClick={more}>
            加载更多
          </Button>
        )
      )}
    </section>
  );
}

type Mode = "detail" | "edit" | "history" | "cancel";
function AutomationDialog({
  client,
  target,
  close,
}: ClientProps & { target: Open; close: () => void }) {
  const identity = client.boot!.csrfToken;
  const nav = useAutomations()!;
  const actions = useResourceActions();
  const [item, setItem] = useState<AutomationItem>();
  const [mode, modeTo] = useState<Mode>("id" in target ? "detail" : "edit");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState("");
  const [reload, load] = useState(0);
  const current = useRef(true);
  const [steps, setSteps] = useState<TaskRunTraceStep[]>([]);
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
          if (!ctl.signal.aborted) setItem(automationItemSchema.parse(v));
        })
        .catch(() => {
          if (!ctl.signal.aborted)
            setError("这项日常已不存在或你没有查看权限。");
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
  async function change(request: AutomationWrite) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    const fingerprint = JSON.stringify(request);
    if (command.current?.fingerprint !== fingerprint)
      command.current = { fingerprint, commandId: crypto.randomUUID() };
    try {
      const result = automationResultSchema.parse(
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
        actions?.notify("已提交单次运行，原计划不变。");
      if (!result.confirmed) setError("仍待确认，请核对原操作。");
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
      setSteps([]);
      setBefore(undefined);
    }
    try {
      const result = automationHistorySchema.parse(
        await invoke(identity, {
          request: {
            action: "history",
            id: item.id,
            before: older ? before : undefined,
          },
        }),
      );
      if (!current.current) return;
      setSteps((previous) =>
        older ? [...previous, ...result.steps] : result.steps,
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
        ? "编辑日常"
        : "添加日常"
      : mode === "history"
        ? "运行记录"
        : mode === "cancel"
          ? "取消安排"
          : (item?.title ?? routinesName.zh);
  const options: ComposerOption[] = [];
  if (item && item.status !== "pending" && item.status !== "unavailable") {
    if (item.status !== "paused") {
      options.push({
        label: mutable ? "编辑" : "重新安排",
        icon: <Pencil aria-hidden="true" />,
        onSelect: () => display("edit"),
      });
    }
    if (mutable) {
      const paused = item.status === "paused";
      options.push(
        {
          label: paused ? "恢复" : "暂停",
          icon: paused ? (
            <Play aria-hidden="true" />
          ) : (
            <Pause aria-hidden="true" />
          ),
          onSelect: () => act(paused ? "resume" : "pause"),
        },
        {
          label: "取消安排",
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
            label="更多日常操作"
            menuLabel="日常操作"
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
            title="刷新运行记录"
            aria-label="刷新运行记录"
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
                {!steps.length && !busy && !error && (
                  <DialogDescription>
                    {before ? "本页没有可显示的结果。" : "还没有运行记录。"}
                  </DialogDescription>
                )}
                {steps.map((step, index) => (
                  <article className="min-w-0 wrap-anywhere" key={step.id}>
                    {index > 0 && <Separator className="mb-2" />}
                    <DialogDescription className="tabular-nums">
                      {time(step.createdAt)} ·{" "}
                      {step.kind === "trigger"
                        ? step.label
                        : (step.title ?? "运行")}
                    </DialogDescription>
                    <p className="whitespace-pre-wrap text-base leading-relaxed">
                      {step.kind === "trigger" ? step.summary : step.text}
                    </p>
                  </article>
                ))}
                {before != null && (
                  <Button
                    variant="ghost"
                    onClick={() => void history(true)}
                    disabled={busy}
                  >
                    更早记录
                  </Button>
                )}
                {busy && (
                  <DialogDescription role="status">读取中…</DialogDescription>
                )}
              </>
            ) : mode === "cancel" ? (
              <>
                <p className="wrap-anywhere text-base font-medium">
                  {item?.title}
                </p>
                <DialogDescription>
                  取消后将不再按计划运行。已开始的工作会继续，运行记录也会保留。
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
                  {item.model ?? "默认模型"} · 结果保存在运行记录中
                </DialogDescription>
                {item.inputId && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="self-start"
                    disabled={busy}
                    onClick={() => {
                      close();
                      void actions?.source({ kind: "automation", id: item.id });
                    }}
                  >
                    <MessageSquareReply size={16} aria-hidden="true" />
                    回到原消息
                  </Button>
                )}
              </>
            ) : !error ? (
              <DialogDescription role="status">读取中…</DialogDescription>
            ) : null}
            {error && <FieldError>{error}</FieldError>}
          </DialogBody>
          {(mode !== "detail" || item || error) && (
            <DialogFooter>
              {mode === "history" ? (
                <Button variant="secondary" onClick={back} disabled={busy}>
                  返回
                </Button>
              ) : mode === "cancel" ? (
                <>
                  <Button
                    variant="secondary"
                    onClick={back}
                    disabled={busy}
                    autoFocus
                  >
                    保留安排
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={busy}
                    onClick={() => act("cancel")}
                  >
                    {busy ? "取消中…" : "确认取消"}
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
                      运行记录
                    </Button>
                  )}
                  {item?.status === "pending" ? (
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => act("retry")}
                    >
                      核对并重试
                    </Button>
                  ) : !item || item.status === "unavailable" ? (
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => load((v) => v + 1)}
                    >
                      重新读取
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => act("run")}
                    >
                      运行一次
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
  item?: AutomationItem;
  busy: boolean;
  save: (value: AutomationSpec) => void;
  back: () => void;
  error: string;
}) {
  const helpId = useId();
  const errorId = useId();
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
      <DialogBody className="gap-2">
        <Field>
          名称
          <Input
            autoFocus
            value={title}
            disabled={busy}
            required
            maxLength={120}
            placeholder="例如，每日简报"
            onChange={(e) => setTitle(e.target.value)}
          />
        </Field>
        <Field>
          交给 Morphz 的工作
          <Textarea
            required
            value={intent}
            disabled={busy}
            maxLength={4000}
            rows={3}
            placeholder="整理过去 24 小时的行业新闻，附上原文链接。"
            onChange={(e) => setIntent(e.target.value)}
          />
        </Field>

        <Field>
          首次运行
          <Input
            ref={dateField}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? errorId : undefined}
            required
            type="datetime-local"
            value={date}
            onChange={(e) => {
              setDate(e.target.value);
              showInvalid(false);
            }}
            disabled={busy}
          />
        </Field>
        {invalid && (
          <FieldError ref={feedback} id={errorId}>
            请选择未来的时间。
          </FieldError>
        )}
        <Field>
          重复
          <Select
            aria-describedby={period ? helpId : undefined}
            value={period}
            disabled={busy}
            onChange={(e) => setPeriod(Number(e.target.value))}
          >
            {[...new Set([0, 3600, 86400, 604800, period])].map((n) => (
              <option key={n} value={n}>
                {frequency(n)}
              </option>
            ))}
          </Select>
        </Field>
        {period > 0 && (
          <DialogDescription id={helpId}>
            从首次运行开始，每次触发后间隔
            {period === 86400
              ? " 24 小时"
              : period === 604800
                ? " 7 天"
                : period === 3600
                  ? " 1 小时"
                  : " " + period + " 秒"}
            再次运行。
          </DialogDescription>
        )}
        <Field>
          执行模型
          <Select
            value={model}
            disabled={busy}
            onChange={(e) => setModel(e.target.value)}
          >
            <option value="">默认模型</option>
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
          取消
        </Button>
        <Button
          variant="primary"
          type="submit"
          className="primary"
          disabled={busy || !title.trim() || !intent.trim()}
        >
          {busy ? "正在确认…" : item ? "保存" : "添加"}
        </Button>
      </DialogFooter>
    </form>
  );
}
