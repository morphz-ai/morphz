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
  ChevronRight,
  Clock3,
  History,
  MessageSquareReply,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Repeat2,
  Zap,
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
import { applicationCall } from "../../application-transport.js";
import type { WorkspaceClient } from "../../client.js";
import {
  Button,
  Dialog,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogClose,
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
function when(row: AutomationItem) {
  return [
    frequency(row.intervalSeconds),
    row.status === "queued" && row.nextAt
      ? "下次 " + time(row.nextAt)
      : automationLabels[row.status],
  ].join(" · ");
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
    <div className="automation-side">
      <div className="subject-section-heading">
        <h3>{routinesName.zh}</h3>
        <Button size="sm" variant="ghost" onClick={nav.openApp}>
          全部
          <ArrowUpRight size={14} />
        </Button>
      </div>
      {error ? (
        <Button variant="ghost" onClick={refresh}>
          读取失败，重试
        </Button>
      ) : (
        items.map((a) => (
          <Button
            key={a.id}
            variant="ghost"
            className="subject-record h-auto w-full justify-start text-left whitespace-normal"
            onClick={() => nav.detail(a.id)}
          >
            <span className="subject-record-icon">
              <Repeat2 />
            </span>
            <span>
              <strong>{a.title}</strong>
              <small>{when(a)}</small>
            </span>
          </Button>
        ))
      )}
      {!items.length && !error && !loading && (
        <Button variant="ghost" onClick={nav.openApp}>
          查看日常安排
          <ChevronRight size={14} />
        </Button>
      )}
      {loading && <p className="muted">读取中…</p>}
      {next && <small className="muted">仅显示最近添加的 4 项</small>}
    </div>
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
    <div className="automation-tools">
      <Button
        size="icon"
        variant="ghost"
        aria-label="刷新日常"
        title="刷新"
        disabled={loading}
        onClick={refresh}
      >
        <RefreshCw size={15} />
      </Button>
      <Button
        size="sm"
        variant="primary"
        onClick={add}
        disabled={!client.online}
      >
        <Plus size={16} />
        添加日常
      </Button>
    </div>
  );
  return (
    <section className="automation-workspace" aria-label="日常工作区">
      {toolbarTarget ? createPortal(tools, toolbarTarget) : tools}
      <div className="automation-inner">
        {!items.length && !error && !loading ? (
          <div className="automation-empty">
            <Zap size={30} />
            <h2>有哪些事想交给 Morphz 定期做？</h2>
            <p>试着在对话里说「每周五，帮我整理这周的读书笔记」。</p>
            <Button onClick={add} variant="secondary">
              <Plus size={15} />
              添加第一项日常
            </Button>
          </div>
        ) : null}
        {items.length > 0 && (
          <>
            <div className="automation-section-name">我的日常</div>
            {items.map((a) => (
              <Button
                key={a.id}
                variant="ghost"
                className="automation-row h-auto w-full justify-start text-left whitespace-normal"
                onClick={() => nav.detail(a.id)}
              >
                <span
                  className="automation-glyph"
                  data-active={a.status === "queued"}
                >
                  {a.intervalSeconds ? (
                    <Repeat2 size={19} />
                  ) : (
                    <Clock3 size={18} />
                  )}
                </span>
                <span className="automation-describe">
                  <strong>{a.title}</strong>
                  <small>{when(a)}</small>
                </span>
                <span className="automation-model">
                  {a.model ?? "默认模型"}
                </span>
                <ChevronRight size={15} />
              </Button>
            ))}
          </>
        )}
        {error && (
          <FieldError>
            {error}{" "}
            <Button variant="ghost" onClick={refresh}>
              重试
            </Button>
          </FieldError>
        )}
        {loading ? (
          <p className="muted">读取中…</p>
        ) : (
          next && (
            <Button variant="ghost" onClick={more}>
              加载更多
            </Button>
          )
        )}
      </div>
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
          if (!ctl.signal.aborted) setError("这项日常已不存在或你没有查看权限。");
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
  return (
    <Dialog
      className="automation-dialog"
      size="md"
      aria-label={heading}
      onClose={() => {
        if (!busy) close();
      }}
    >
      <DialogHeader>
        <DialogTitle>{heading}</DialogTitle>
        {mode === "history" && (
          <Button
            size="icon"
            variant="ghost"
            className="ml-auto"
            title="刷新"
            aria-label="刷新运行记录"
            disabled={busy}
            onClick={() => void history()}
          >
            <RefreshCw size={16} />
          </Button>
        )}
        <DialogClose disabled={busy} aria-label="关闭" onClick={close} />
      </DialogHeader>
      {mode === "edit" ? (
        <RuleEditor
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
          {mode === "history" ? (
            <div className="automation-history">
              {!steps.length && !busy && !error && (
                <p className="muted">
                  {before ? "本页没有可显示的结果。" : "还没有运行记录。"}
                </p>
              )}
              {steps.map((step) => (
                <article key={step.id}>
                  <small>
                    {time(step.createdAt)} ·{" "}
                    {step.kind === "trigger"
                      ? step.label
                      : (step.title ?? "运行")}
                  </small>
                  <p>{step.kind === "trigger" ? step.summary : step.text}</p>
                </article>
              ))}
              {before && (
                <Button
                  variant="ghost"
                  onClick={() => void history(true)}
                  disabled={busy}
                >
                  更早记录
                </Button>
              )}
              {busy && <span>读取中…</span>}
            </div>
          ) : mode === "cancel" ? (
            <p>
              取消「{item?.title}」的后续安排？已开始的工作会继续，运行记录也会保留。
            </p>
          ) : item ? (
            <div className="automation-detail">
              <strong>
                <CalendarClock size={16} />
                {when(item)}
              </strong>
              <p>{item.intent}</p>
              <small>{item.model ?? "默认模型"} · 结果保存在运行记录中</small>
              <div className="automation-tools">
                <Button
                  variant="ghost"
                  onClick={() => void history()}
                  disabled={busy}
                >
                  <History size={15} />
                  运行记录
                </Button>
                {item.inputId && (
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      close();
                      void actions?.source({ kind: "automation", id: item.id });
                    }}
                  >
                    <MessageSquareReply size={15} />
                    回到原消息
                  </Button>
                )}
              </div>
            </div>
          ) : !error ? (
            <p>读取中…</p>
          ) : null}
          {error && <FieldError>{error}</FieldError>}
          <DialogFooter
            className={
              mode === "detail" && mutable
                ? "automation-actions @max-[410px]:grid @max-[410px]:grid-cols-2"
                : undefined
            }
          >
            {mode === "history" ? (
              <Button variant="secondary" onClick={back} disabled={busy}>
                返回
              </Button>
            ) : mode === "cancel" ? (
              <>
                <Button variant="secondary" onClick={back} disabled={busy}>
                  返回
                </Button>
                <Button
                  variant="destructive"
                  disabled={busy}
                  onClick={() => act("cancel")}
                >
                  确认取消
                </Button>
              </>
            ) : item?.status === "pending" ? (
              <Button disabled={busy} onClick={() => act("retry")}>
                核对并重试
              </Button>
            ) : !item || item.status === "unavailable" ? (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => load((v) => v + 1)}
              >
                重新读取
              </Button>
            ) : (
              <>
                {mutable && (
                  <Button
                    variant="destructive-ghost"
                    disabled={busy}
                    onClick={() => display("cancel")}
                  >
                    取消安排
                  </Button>
                )}
                {item.status !== "paused" && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => display("edit")}
                  >
                    {mutable ? "编辑" : "重新安排"}
                  </Button>
                )}
                {mutable && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      act(item.status === "paused" ? "resume" : "pause")
                    }
                  >
                    {item.status === "paused" ? (
                      <>
                        <Play size={14} />
                        恢复
                      </>
                    ) : (
                      <>
                        <Pause size={14} />
                        暂停
                      </>
                    )}
                  </Button>
                )}
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() => act("run")}
                >
                  <Play size={14} />
                  运行一次
                </Button>
              </>
            )}
          </DialogFooter>
        </>
      )}
    </Dialog>
  );
}
function RuleEditor({
  item,
  busy,
  save,
  back,
  error,
}: {
  item?: AutomationItem;
  busy: boolean;
  save: (value: AutomationSpec) => void;
  back: () => void;
  error: string;
}) {
  const formId = useId();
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
    <>
      <form
        className="automation-form"
        id={formId}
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
        <Field>
          名称
          <Input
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
            rows={4}
            placeholder="整理过去 24 小时的行业新闻，附上原文链接。"
            onChange={(e) => setIntent(e.target.value)}
          />
        </Field>
        <div className="automation-fields">
          <Field>
            首次运行
            <Input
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
          <Field>
            重复
            <Select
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
        </div>
        {period > 0 && (
          <small>
            从首次运行开始，每次触发后间隔
            {period === 86400
              ? " 24 小时"
              : period === 604800
                ? " 7 天"
                : period === 3600
                  ? " 1 小时"
                  : " " + period + " 秒"}
            再次运行。
          </small>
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
        {(error || invalid) && (
          <FieldError>{invalid ? "请选择未来的时间。" : error}</FieldError>
        )}
      </form>
      <DialogFooter>
        <Button disabled={busy} variant="secondary" onClick={back}>
          返回
        </Button>
        <Button
          variant="primary"
          type="submit"
          form={formId}
          disabled={busy || !title.trim() || !intent.trim()}
        >
          {busy ? "正在确认…" : item ? "保存" : "添加"}
        </Button>
      </DialogFooter>
    </>
  );
}
