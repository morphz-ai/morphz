import { useEffect, useRef, useState, type RefObject } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  Copy,
  Plus,
  RefreshCw,
  Pencil,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { ApiConnectionEditor } from "./ApiConnectionEditor.js";
import { CollectionSearch } from "./CollectionSearch.js";
import { applicationCall } from "./application-transport.js";
import { copyText } from "./clipboard-text.js";
import { modelLabel } from "../../../packages/core/src/inference.js";
import {
  modelSettingsSchema,
  modelSettingsResultSchema,
  type ModelSettingsAction,
  type ModelSettingsSnapshot,
  type ModelLogin,
  type ApiConnectionSettings,
} from "../../../packages/core/src/model-settings.js";
import {
  Button,
  Checkbox,
  DialogClose,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  Input,
  Select,
  Switch,
} from "./components/ui/index.js";

function AgentModelAccess({
  catalog,
  allowed,
  busy,
  save,
}: {
  catalog: ModelSettingsSnapshot["catalog"];
  allowed: string[];
  busy: boolean;
  save: (models: string[]) => void;
}) {
  const { current, options } = catalog;
  const [draft, setDraft] = useState<string[] | null>(null);
  const selected = draft ?? allowed;
  const choices = new Map(options.map((option) => [option.id, modelLabel(option)]));
  for (const id of [current, ...allowed]) {
    if (!choices.has(id)) choices.set(id, id + "（当前不可用）");
  }
  const dirty = allowed.some((id) => !selected.includes(id)) ||
    selected.some((id) => !allowed.includes(id));
  return (
    <details>
      <summary className="cursor-pointer py-2">
        Agent 可用模型
        <small className="muted ml-2">
          {dirty ? "未保存" : `已授权 ${new Set([current, ...allowed]).size} 个`}
        </small>
      </summary>
      <small className="muted">
        Agent 可主动选择勾选的模型。调用子智能体时，未指定模型就沿用本次请求的模型。
      </small>
      <div className="model-enabled-list" role="group" aria-label="Agent 可用模型">
        {Array.from(choices, ([id, label]) => (
          <label key={id}>
            <Checkbox
              disabled={busy || id === current || (!selected.includes(id) && !options.some((option) => option.id === id))}
              checked={id === current || selected.includes(id)}
              onChange={(e) =>
                setDraft(e.target.checked ? [...selected, id] : selected.filter((item) => item !== id))
              }
            />
            <span title={id}>{label}{id === current && "（默认）"}</span>
          </label>
        ))}
      </div>
      <div className="dialog-actions">
        <Button variant="secondary" disabled={busy || !dirty} onClick={() => setDraft(null)}>
          取消修改
        </Button>
        <Button variant="primary" className="primary" disabled={busy || !dirty}
          onClick={() => save(selected.filter((id) => id !== current))}>
          保存授权
        </Button>
      </div>
    </details>
  );
}

export function ModelSettings({
  onChanged,
  onBusy,
  onBack,
  onClose,
  closeButton,
  exitLocked,
  embedded = false,
  isCloudWorkspace = false,
}: {
  onChanged: () => void;
  onBusy: (busy: boolean) => void;
  onBack?: () => void;
  onClose: () => void;
  closeButton: RefObject<HTMLButtonElement | null>;
  exitLocked: boolean;
  embedded?: boolean;
  isCloudWorkspace?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<ModelSettingsSnapshot | null>(null);
  const [view, setView] = useState<
    "main" | "add" | "models" | "connection" | "delete"
  >("main");
  const [removal, setRemoval] = useState<{
    id: string;
    label: string;
    version: string;
  } | null>(null);
  const [connection, setConnection] = useState<ApiConnectionSettings | null>(
    null,
  );
  const [connectionRead, setConnectionRead] = useState(0);
  const [mode, setMode] = useState<"oauth" | "api">("oauth");
  const [busy, setBusy] = useState(false);
  const [connectingService, setConnectingService] = useState<string | null>(
    null,
  );
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [model, setModel] = useState("");
  const [accountId, setAccountId] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [login, setLogin] = useState<ModelLogin | null>(null);
  const [polling, setPolling] = useState(true);
  const [callback, setCallback] = useState("");
  const [copiedCode, setCopiedCode] = useState(false);
  const [discovered, setDiscovered] = useState<string[]>([]);
  const [defaultFilter, setDefaultFilter] = useState("");
  const [accountModelFilter, setAccountModelFilter] = useState("");
  const [discoveredFilter, setDiscoveredFilter] = useState("");
  const [api, setApi] = useState({
    requestId: crypto.randomUUID(),
    label: "",
    protocol: "openai-responses" as
      | "openai-responses"
      | "openai-chat"
      | "anthropic-messages"
      | "gemini-content",
    baseUrl: "",
    apiKey: "",
    model: "",
  });
  const pending = useRef<AbortController | null>(null);
  const activeLogin = useRef<ModelLogin | null>(null);
  const copiedCodeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  function clearCopiedCodeTimer() {
    if (copiedCodeTimer.current) {
      clearTimeout(copiedCodeTimer.current);
      copiedCodeTimer.current = null;
    }
  }
  const callbacks = useRef({ onChanged, onBusy });
  callbacks.current = { onChanged, onBusy };
  const body = useRef<HTMLDivElement>(null);
  const deleteCancel = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const deleteButtons = useRef(new Map<string, HTMLButtonElement>());
  const returnFocus = useRef<string | true | null>(null);
  activeLogin.current = login;
  const account = snapshot?.accounts.find((a) => a.id === accountId);
  const isRemoteHost =
    Boolean(isCloudWorkspace) ||
    (typeof window !== "undefined" &&
      !["127.0.0.1", "localhost", "::1", "[::1]"].includes(
        window.location.hostname,
      ));
  function changed() {
    window.dispatchEvent(new Event("morphz:models-changed"));
    callbacks.current.onChanged();
  }
  async function load(signal: AbortSignal, keepSelection = false) {
    const next = modelSettingsSchema.parse(
      await applicationCall("model-settings.read", undefined, { signal }),
    );
    if (!signal.aborted) {
      setSnapshot(next);
      setModel((current) =>
        keepSelection &&
        next.catalog.options.some((option) => option.id === current)
          ? current
          : next.catalog.current,
      );
    }
    return next;
  }
  async function run<T>(
    action: (signal: AbortSignal) => Promise<T>,
    clearNotice = true,
    lockExit = true,
  ) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    callbacks.current.onBusy(lockExit);
    setError("");
    if (clearNotice) setNotice("");
    try {
      return await action(controller.signal);
    } catch (e) {
      if (!controller.signal.aborted)
        setError(e instanceof Error ? e.message : "操作未完成，请重试。");
    } finally {
      if (pending.current === controller) pending.current = null;
      if (!controller.signal.aborted) {
        setBusy(false);
        callbacks.current.onBusy(false);
      }
    }
  }
  const update = async (action: ModelSettingsAction, signal: AbortSignal) =>
    modelSettingsResultSchema.parse(
      await applicationCall("model-settings.update", action, { signal }),
    );
  useEffect(() => {
    void run(load, true, false);
    return () => {
      clearCopiedCodeTimer();
      pending.current?.abort();
      pending.current = null;
      // Closing the dialog cancels only this unfinished login, never a saved account.
      const current = activeLogin.current;
      if (current)
        void applicationCall(
          "model-settings.update",
          { action: "oauth-cancel", loginId: current.loginId },
          { signal: AbortSignal.timeout(5000) },
        ).catch(() => {});
      callbacks.current.onBusy(false);
    };
  }, []);
  useEffect(() => {
    if (view === "delete") {
      deleteCancel.current?.focus({ preventScroll: true });
      return;
    }
    if (view === "main" && returnFocus.current) {
      // The new list can mount before the write/read cycle releases busy.
      // Keep the return target until its real button can receive focus.
      return;
    }
    body.current?.focus({ preventScroll: true });
  }, [view, !!login]);
  useEffect(() => {
    if (busy || view !== "main" || !returnFocus.current) return;
    const target =
      (returnFocus.current === true
        ? refreshButton.current
        : deleteButtons.current.get(returnFocus.current)) ??
      refreshButton.current;
    returnFocus.current = null;
    target?.focus({ preventScroll: true });
  }, [busy, view]);
  function cancelRemoval() {
    returnFocus.current = removal?.id ?? true;
    setRemoval(null);
    setView("main");
    setError("");
    setNotice("");
  }
  function removeAccount() {
    const target = removal;
    if (!target) return;
    return run(async (signal) => {
      const result = await update(
        {
          action: "account-delete",
          accountId: target.id,
          expectedVersion: target.version,
        },
        signal,
      );
      if (result.kind !== "removed" || result.accountId !== target.id)
        throw new Error("未能确认账号删除，请刷新设置后检查。");
      changed();
      returnFocus.current = true;
      setRemoval(null);
      setView("main");
      setNotice("账号已从此应用删除。");
      await load(signal, true);
    });
  }
  function editAccount(next: ModelSettingsSnapshot, id: string) {
    const found = next.accounts.find((a) => a.id === id);
    setAccountId(id);
    setAccountModelFilter("");
    setSelected(found?.models.filter((m) => m.enabled).map((m) => m.id) ?? []);
    setView("models");
  }
  async function openAuthorization(current: ModelLogin) {
    try {
      if (window.morphzDesktop?.openExternal)
        await window.morphzDesktop.openExternal(current.url);
      else window.open(current.url, "_blank", "noopener,noreferrer");
    } catch {
      setError("浏览器未能打开，请点击「前往授权」重试。");
    }
  }
  async function finishLogin(id: string, signal: AbortSignal) {
    clearCopiedCodeTimer();
    activeLogin.current = null;
    setLogin(null);
    setCallback("");
    setCopiedCode(false);
    setNotice("账号已连接，请选择要使用的模型。");
    changed();
    const next = await load(signal);
    editAccount(next, id);
    // Runtime's catalog refresh also probes a model. Keep that explicit;
    // completing a login must not silently spend inference quota.
  }
  useEffect(() => {
    if (!login || !polling) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (stopped) return;
      if (Date.now() >= Date.parse(login!.expiresAt)) {
        setError("授权已过期，请取消后重新登录。");
        setPolling(false);
        return;
      }
      if (pending.current) {
        timer = setTimeout(poll, 1000);
        return;
      }
      let seconds = login!.pollSeconds;
      const result = await run(
        async (signal) => {
          const result = await update(
            { action: "oauth-poll", loginId: login!.loginId },
            signal,
          );
          if (result.kind === "saved" && result.accountId)
            await finishLogin(result.accountId, signal);
          if (result.kind === "pending") seconds = result.retrySeconds;
          return result;
        },
        false,
        false,
      );
      if (stopped) return;
      if (!result) {
        setPolling(false);
        return;
      }
      if (result.kind === "pending") timer = setTimeout(poll, seconds * 1000);
    }
    timer = setTimeout(poll, login.pollSeconds * 1000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [login, polling]);
  const saveDefault = () =>
    run(async (signal) => {
      await update(
        {
          action: "default",
          model,
          expectedCurrent: snapshot!.catalog.current,
        },
        signal,
      );
      setNotice("默认模型已保存。");
      changed();
      await load(signal);
    });
  const resetApi = () => {
    setApi({
      requestId: crypto.randomUUID(),
      label: "",
      protocol: "openai-responses",
      baseUrl: "",
      apiKey: "",
      model: "",
    });
    setDiscovered([]);
    setDiscoveredFilter("");
  };
  const readConnection = (id: string) =>
    run(
      async (signal) => {
        const result = await update(
          { action: "api-connection-read", accountId: id },
          signal,
        );
        if (result.kind === "connection") {
          setConnection(result.connection);
          setConnectionRead((n) => n + 1);
        }
      },
      true,
      false,
    );
  const headingTitle = login
    ? "连接账号"
    : view === "add"
      ? "添加账号"
      : view === "models"
        ? "选择模型"
        : view === "connection"
          ? "编辑 API 连接"
          : view === "delete"
            ? "删除账号"
            : embedded
              ? "模型与账号"
              : "模型设置";
  const headingLeft = (
    <div className="model-settings-heading">
      {!login && (view !== "main" || onBack) && (
        <Button
          variant="ghost"
          size="icon"
          disabled={exitLocked}
          aria-label={view === "main" ? "返回连接详情" : "返回模型设置"}
          title={view === "main" ? "返回连接详情" : "返回模型设置"}
          onClick={() => {
            if (view === "main") onBack?.();
            else if (view === "delete") cancelRemoval();
            else {
              setView("main");
              setConnection(null);
              resetApi();
              setError("");
              setNotice("");
            }
          }}
        >
          <ArrowLeft size={16} aria-hidden="true" />
        </Button>
      )}
      {embedded ? <h2>{headingTitle}</h2> : <DialogTitle>{headingTitle}</DialogTitle>}
    </div>
  );
  return (
    <>
      {embedded ? (
        <header>{headingLeft}</header>
      ) : (
        <DialogHeader>
          {headingLeft}
          <DialogClose
            ref={closeButton}
            aria-label="关闭模型设置"
            disabled={exitLocked}
            onClick={onClose}
          />
        </DialogHeader>
      )}
      <div className="model-settings" ref={body} tabIndex={-1} aria-busy={busy}>
        {error && <FieldError>{error}</FieldError>}
        {notice && <p role="status">{notice}</p>}
        {!snapshot && (
          <p className="muted">
            {busy ? "正在读取模型设置…" : "暂时无法读取模型设置。"}
          </p>
        )}
        {!snapshot && !busy && (
          <Button
            variant="secondary"
            className="secondary-action"
            onClick={() => void run(load, true, false)}
          >
            重新加载
          </Button>
        )}
        {snapshot && view === "main" && (
          <>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void saveDefault();
              }}
              className="model-default-form"
            >
              {snapshot.catalog.options.length > 8 && (
                <CollectionSearch
                  type="search"
                  className="col-span-full w-full"
                  label="筛选默认模型"
                  clearLabel="清除筛选"
                  placeholder="按名称或 ID 筛选模型…"
                  value={defaultFilter}
                  disabled={busy}
                  onChange={setDefaultFilter}
                />
              )}
              <Field>
                默认模型
                <Select
                  aria-label="默认模型"
                  value={model}
                  disabled={busy || !snapshot.catalog.options.length}
                  onChange={(e) => setModel(e.target.value)}
                >
                  {!snapshot.catalog.options.some((m) => m.id === model) && (
                    <option value={model}>
                      {model ? "当前模型不可用" : "尚无可用模型"}
                    </option>
                  )}
                  {snapshot.catalog.options
                    .filter((m) => {
                      const q = defaultFilter.trim().toLocaleLowerCase();
                      if (!q || m.id === model) return true;
                      return (
                        m.id.toLocaleLowerCase().includes(q) ||
                        modelLabel(m).toLocaleLowerCase().includes(q)
                      );
                    })
                    .map((m) => (
                      <option key={m.id} value={m.id}>
                        {modelLabel(m)}
                      </option>
                    ))}
                </Select>
              </Field>
              <Button
                type="submit"
                variant="primary"
                className="primary"
                disabled={busy || !model || model === snapshot.catalog.current}
              >
                设为默认
              </Button>
              {model && model !== snapshot.catalog.current && (
                <small className="model-unsaved-hint">
                  已选新默认模型，点击「设为默认」后生效。
                </small>
              )}
              <small className="muted">
                新消息默认使用此模型，也可在输入框中单独选择。
              </small>
            </form>
            {snapshot.catalog.current && snapshot.agentModels && (
              <AgentModelAccess
                key={JSON.stringify([snapshot.catalog.current, snapshot.agentModels])}
                catalog={snapshot.catalog}
                allowed={snapshot.agentModels}
                busy={busy}
                save={(models) => {
                  const expectedModels = snapshot.agentModels;
                  if (!expectedModels) return;
                  void run(async (signal) => {
                    const receipt = await update({
                      action: "agent-models",
                      models,
                      expectedCurrent: snapshot.catalog.current,
                      expectedModels,
                    }, signal);
                    if (signal.aborted) return;
                    if (receipt.kind !== "saved") throw new Error("未能确认授权，请刷新模型设置。");
                    setSnapshot({ ...snapshot, agentModels: models });
                    setNotice("Agent 模型授权已保存。");
                  });
                }}
              />
            )}
            <label className="settings-row model-annotations-setting">
              <span>
                响应注解
                <small id="response-annotations-help">
                  为执行补充简短说明；未提供时显示原记录。仅影响新请求。
                </small>
              </span>
              <Switch
                aria-label="响应注解"
                aria-describedby="response-annotations-help"
                checked={snapshot.responseAnnotations === "on"}
                disabled={busy}
                onChange={(event) => {
                  const next = event.target.checked ? "on" : "off";
                  void run(async (signal) => {
                    await update(
                      {
                        action: "response-annotations",
                        mode: next,
                        expectedMode: snapshot.responseAnnotations,
                      },
                      signal,
                    );
                    const saved = modelSettingsSchema.parse(
                      await applicationCall("model-settings.read", undefined, {
                        signal,
                      }),
                    );
                    if (!signal.aborted) {
                      setSnapshot(saved);
                      setNotice(
                        next === "on" ? "响应注解已开启。" : "响应注解已关闭。",
                      );
                      changed();
                    }
                  });
                }}
              />
            </label>
            <section aria-label="已连接账号">
              <div className="model-settings-section-heading">
                <h3>已连接账号</h3>
                <Button
                  ref={refreshButton}
                  variant="ghost"
                  size="icon"
                  disabled={busy}
                  onClick={() => void run(load, true, false)}
                  aria-label="刷新模型设置"
                  title="刷新模型设置"
                >
                  <RefreshCw size={16} aria-hidden="true" />
                </Button>
              </div>
              {!snapshot.accounts.length && (
                <p className="muted">
                  还没有账号。登录已有订阅，或填写 API Key。
                </p>
              )}
              <ul className="model-account-list">
                {snapshot.accounts.map((a) => (
                  <li key={a.id}>
                    <div>
                      <strong title={a.label}>{a.label}</strong>
                      <small className="muted">
                        {a.kind === "oauth" ? "账号登录" : "API Key"} ·{" "}
                        {
                          {
                            ready: "已连接",
                            disabled: "已停用",
                            "needs-login": "需要登录",
                            configured: "已配置",
                          }[a.state]
                        }{" "}
                        · {a.models.filter((m) => m.enabled).length} 个模型
                      </small>
                    </div>
                    <div className="model-account-actions">
                      {a.kind === "api" && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`编辑连接：${a.label}`}
                          title={`编辑连接：${a.label}`}
                          disabled={busy}
                          onClick={() => {
                            setAccountId(a.id);
                            setConnection(null);
                            setView("connection");
                            void readConnection(a.id);
                          }}
                        >
                          <Pencil size={16} aria-hidden="true" />
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`选择模型：${a.label}`}
                        title={`选择模型：${a.label}`}
                        disabled={busy || a.state === "disabled"}
                        onClick={() => {
                          editAccount(snapshot, a.id);
                          setError("");
                          setNotice("");
                        }}
                      >
                        <SlidersHorizontal size={16} aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="destructive-ghost"
                        size="icon-sm"
                        aria-label={`删除账号：${a.label}`}
                        title={`删除账号：${a.label}`}
                        disabled={busy}
                        ref={(button) => {
                          if (button) deleteButtons.current.set(a.id, button);
                          else deleteButtons.current.delete(a.id);
                        }}
                        onClick={() => {
                          setRemoval({
                            id: a.id,
                            label: a.label,
                            version: a.version,
                          });
                          setView("delete");
                          setError("");
                          setNotice("");
                        }}
                      >
                        <Trash2 size={16} aria-hidden="true" />
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
            <Button
              variant="secondary"
              className="secondary-action model-add-account"
              disabled={busy}
              onClick={() => {
                resetApi();
                setView("add");
                setError("");
                setNotice("");
              }}
            >
              <Plus size={14} aria-hidden="true" />
              添加账号
            </Button>
          </>
        )}
        {view === "delete" && removal && (
          <section className="model-account-removal" aria-label="确认删除账号">
            <p>
              确定从此应用删除 <strong>{removal.label}</strong> 吗？
            </p>
            <p>
              将移除此账号及仅由它使用的模型配置和凭据，共用配置会保留。
              不会注销服务商账号，也不会删除对话或文件。
            </p>
            <p className="muted">
              仍在使用此账号的任务可能受影响，请先切换模型或等任务完成。
              删除后需要重新连接才能再次使用。
            </p>
            <div className="dialog-actions">
              <Button
                ref={deleteCancel}
                variant="secondary"
                className="secondary-action"
                disabled={busy}
                onClick={cancelRemoval}
              >
                取消
              </Button>
              <Button
                variant="destructive"
                className="primary danger"
                disabled={busy}
                onClick={() => void removeAccount()}
              >
                {busy ? "正在删除…" : "删除账号"}
              </Button>
            </div>
          </section>
        )}
        {snapshot && view === "add" && !login && (
          <>
            <div
              className="model-connection-modes"
              role="group"
              aria-label="账号连接方式"
            >
              <Button
                unstyled
                aria-pressed={mode === "oauth"}
                disabled={busy}
                onClick={() => {
                  setMode("oauth");
                  resetApi();
                  setError("");
                }}
              >
                账号登录
              </Button>
              <Button
                unstyled
                aria-pressed={mode === "api"}
                disabled={busy}
                onClick={() => {
                  setMode("api");
                  setError("");
                }}
              >
                API Key
              </Button>
            </div>
            {mode === "oauth" ? (
              <>
                <p className="muted">选择服务商，在浏览器完成授权。</p>
                {snapshot.servicesUnavailable && (
                  <FieldError className="flex flex-wrap items-center gap-2">
                    暂时无法读取登录方式。
                    <Button
                      variant="secondary"
                      size="sm"
                      className="secondary-action"
                      disabled={busy}
                      onClick={() => void run(load, true, false)}
                    >
                      重试
                    </Button>
                  </FieldError>
                )}
                {!snapshot.servicesUnavailable && !snapshot.services.length && (
                  <p className="muted">
                    当前运行服务未提供账号登录，可使用 API Key。
                  </p>
                )}
                <div
                  className="model-service-list"
                  role="group"
                  aria-label="可连接的账号"
                >
                  {snapshot.services.map((s) => (
                    <Button
                      unstyled
                      key={s.id}
                      className="secondary-action model-service-button"
                      aria-label={`登录并连接 ${s.label}${s.experimental ? "（实验性）" : ""}`}
                      disabled={busy}
                      onClick={() =>
                        void run(async (signal) => {
                          setConnectingService(s.id);
                          try {
                            const result = await update(
                              { action: "oauth-start", service: s.id },
                              signal,
                            );
                            if (result.kind === "login") {
                              activeLogin.current = result.login;
                              setLogin(result.login);
                              setPolling(true);
                              await openAuthorization(result.login);
                            }
                          } finally {
                            setConnectingService(null);
                          }
                        })
                      }
                    >
                      <span className="model-service-name">
                        {s.label}
                        {s.experimental && (
                          <small className="muted">实验性</small>
                        )}
                      </span>
                      <span className="model-service-action">
                        {connectingService === s.id
                          ? "正在连接…"
                          : "登录并连接"}
                        <ArrowUpRight size={14} aria-hidden="true" />
                      </span>
                    </Button>
                  ))}
                </div>
              </>
            ) : (
              <form
                className="model-api-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(async (signal) => {
                    const result = await update(
                      { action: "connect-api", ...api },
                      signal,
                    );
                    if (result.kind === "saved") {
                      resetApi();
                      setView("main");
                      setNotice("API 连接已保存，可在上方设为默认模型。");
                      changed();
                      await load(signal);
                    }
                  });
                }}
              >
                <Field>
                  名称
                  <Input
                    value={api.label}
                    required
                    maxLength={100}
                    disabled={busy}
                    placeholder="例如：我的 API"
                    onChange={(e) => setApi({ ...api, label: e.target.value })}
                  />
                </Field>
                <Field>
                  API 协议
                  <Select
                    aria-label="API 协议"
                    value={api.protocol}
                    disabled={busy}
                    onChange={(e) => {
                      setApi({
                        ...api,
                        protocol: e.target.value as typeof api.protocol,
                      });
                      setDiscovered([]);
                    }}
                  >
                    <option value="openai-responses">OpenAI Responses</option>
                    <option value="openai-chat">OpenAI Chat Completions</option>
                    <option value="anthropic-messages">
                      Anthropic Messages
                    </option>
                    <option value="gemini-content">Gemini</option>
                  </Select>
                </Field>
                <Field>
                  API 地址
                  <Input
                    type="url"
                    value={api.baseUrl}
                    required
                    disabled={busy}
                    placeholder="服务商提供的 API 地址"
                    onChange={(e) => {
                      setApi({ ...api, baseUrl: e.target.value });
                      setDiscovered([]);
                    }}
                  />
                </Field>
                <Field>
                  API Key
                  <Input
                    type="password"
                    value={api.apiKey}
                    required
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    onChange={(e) => {
                      setApi({ ...api, apiKey: e.target.value });
                      setDiscovered([]);
                    }}
                  />
                </Field>
                <Field>
                  模型
                  <Input
                    value={api.model}
                    required
                    list="model-settings-discovered"
                    disabled={busy}
                    placeholder="填写模型 ID，或先读取列表"
                    onChange={(e) => setApi({ ...api, model: e.target.value })}
                  />
                </Field>
                <datalist id="model-settings-discovered">
                  {discovered.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
                {discovered.length > 0 && (
                  <div className="model-discovered-box">
                    {discovered.length > 8 && (
                      <CollectionSearch
                        type="search"
                        className="w-full"
                        label="筛选读取到的模型"
                        clearLabel="清除筛选"
                        placeholder="筛选读取到的模型…"
                        value={discoveredFilter}
                        disabled={busy}
                        onChange={setDiscoveredFilter}
                      />
                    )}
                    <div
                      className="model-discovered-list"
                      role="group"
                      aria-label="已读取到的模型"
                    >
                      {discovered
                        .filter((m) =>
                          discoveredFilter.trim()
                            ? m
                                .toLocaleLowerCase()
                                .includes(
                                  discoveredFilter.trim().toLocaleLowerCase(),
                                )
                            : true,
                        )
                        .slice(0, 40)
                        .map((m) => (
                          <Button
                            type="button"
                            variant={api.model === m ? "primary" : "secondary"}
                            size="xs"
                            className="rounded-full"
                            key={m}
                            aria-pressed={api.model === m}
                            disabled={busy}
                            onClick={() => setApi({ ...api, model: m })}
                          >
                            {m}
                          </Button>
                        ))}
                    </div>
                  </div>
                )}
                <small className="muted">
                  凭据由运行服务保存，不会放进对话。保存配置不会发起模型推理。
                </small>
                <div className="dialog-actions">
                  <Button
                    type="button"
                    variant="secondary"
                    className="secondary-action"
                    disabled={busy || !api.baseUrl.trim() || !api.apiKey.trim()}
                    onClick={() =>
                      void run(
                        async (signal) => {
                          const result = await update(
                            {
                              action: "discover",
                              protocol: api.protocol,
                              baseUrl: api.baseUrl,
                              apiKey: api.apiKey,
                            },
                            signal,
                          );
                          if (result.kind === "discovered") {
                            setDiscovered(result.models);
                            setDiscoveredFilter("");
                            setNotice(
                              result.models.length
                                ? `已读取 ${result.models.length} 个模型，可在下方点选或输入。`
                                : "服务未返回模型列表，可以直接填写模型 ID。",
                            );
                          }
                        },
                        true,
                        false,
                      )
                    }
                  >
                    读取模型
                  </Button>
                  <Button
                    type="submit"
                    variant="primary"
                    className="primary"
                    disabled={
                      busy ||
                      !api.label.trim() ||
                      !api.baseUrl.trim() ||
                      !api.apiKey.trim() ||
                      !api.model.trim()
                    }
                  >
                    {busy ? "处理中…" : "保存连接"}
                  </Button>
                </div>
              </form>
            )}
          </>
        )}
        {view === "connection" &&
          account &&
          (connection ? (
            <ApiConnectionEditor
              key={`${account.id}:${connectionRead}`}
              connection={connection}
              label={account.label}
              busy={busy}
              onReload={() => void readConnection(account.id)}
              onSave={async (action) =>
                !!(await run(async (signal) => {
                  const result = await update(action, signal);
                  if (result.kind !== "connection") return false;
                  setConnection(result.connection);
                  setNotice(
                    action.action === "api-key"
                      ? "密钥已更新。"
                      : "API 地址已保存。",
                  );
                  changed();
                  return true;
                }))
              }
            />
          ) : (
            <>
              <p className="muted">
                {busy ? "正在读取连接…" : "暂时无法读取连接设置。"}
              </p>
              <Button
                variant="secondary"
                className="secondary-action"
                disabled={busy}
                onClick={() => void readConnection(account.id)}
              >
                重新载入连接
              </Button>
            </>
          ))}
        {login && (
          <section className="model-login" aria-label="账号授权">
            <h3>等待账号授权</h3>
            <p className="muted">
              {login.userCode
                ? "请点击「前往授权」，在打开的页面中输入下方配对码完成登录，这里会自动同步结果。"
                : login.manualResponse && isRemoteHost
                  ? "云端工作空间无法直接接收本地回调。完成授权后，如果浏览器跳转到 localhost 显示无法访问，复制地址栏完整网址或页内显示的 code#state 字符串粘贴到下方即可。"
                  : "请在浏览器中完成登录，这里会自动接收结果。"}
            </p>
            {login.userCode && (
              <p className="flex items-center gap-2">
                <span>
                  授权码：
                  <strong className="model-user-code">{login.userCode}</strong>
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  className="secondary-action"
                  disabled={!login.userCode}
                  onClick={() => {
                    void copyText(login.userCode ?? "")
                      .then(() => {
                        setCopiedCode(true);
                        clearCopiedCodeTimer();
                        copiedCodeTimer.current = setTimeout(() => {
                          copiedCodeTimer.current = null;
                          setCopiedCode(false);
                        }, 2000);
                      })
                      .catch(() => {
                        setError("无法自动复制配对码，请手动选中复制。");
                      });
                  }}
                >
                  {copiedCode ? (
                    <Check size={14} aria-hidden="true" />
                  ) : (
                    <Copy size={14} aria-hidden="true" />
                  )}
                  {copiedCode ? "已复制" : "复制配对码"}
                </Button>
              </p>
            )}
            <div className="dialog-actions">
              <Button
                variant="secondary"
                className="secondary-action"
                disabled={busy}
                onClick={() => {
                  setPolling(false);
                  void run(async (signal) => {
                    await update(
                      { action: "oauth-cancel", loginId: login.loginId },
                      signal,
                    );
                    activeLogin.current = null;
                    setLogin(null);
                    setCallback("");
                    clearCopiedCodeTimer();
                    setCopiedCode(false);
                  });
                }}
              >
                取消登录
              </Button>
              {!polling && (
                <Button
                  variant="secondary"
                  className="secondary-action"
                  disabled={busy}
                  onClick={() => {
                    setError("");
                    setPolling(true);
                  }}
                >
                  继续检查
                </Button>
              )}
              <Button
                variant="primary"
                className="primary"
                disabled={busy}
                onClick={() => void openAuthorization(login)}
              >
                前往授权
              </Button>
            </div>
            {login.manualResponse && (
              <details open={isRemoteHost}>
                <summary>
                  {isRemoteHost ? "手动完成云端授权" : "浏览器没有自动返回？"}
                </summary>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    setPolling(false);
                    void run(async (signal) => {
                      const result = await update(
                        {
                          action: "oauth-complete",
                          loginId: login.loginId,
                          response: callback,
                        },
                        signal,
                      );
                      if (result.kind === "saved" && result.accountId)
                        await finishLogin(result.accountId, signal);
                      else setPolling(true);
                    });
                  }}
                >
                  <Field>
                    授权结果
                    <Input
                      type="password"
                      autoComplete="off"
                      value={callback}
                      disabled={busy}
                      placeholder="粘贴浏览器返回的完整地址或 code#state"
                      onChange={(e) => setCallback(e.target.value)}
                    />
                  </Field>
                  <Button
                    type="submit"
                    variant="primary"
                    className="primary"
                    disabled={busy || !callback.trim()}
                  >
                    完成授权
                  </Button>
                </form>
              </details>
            )}
          </section>
        )}
        {snapshot && view === "models" && account && (
          <section aria-label="账号模型">
            <div className="model-settings-section-heading">
              <h3 title={account.label}>{account.label}</h3>
              <Button
                variant="secondary"
                className="secondary-action"
                disabled={busy}
                onClick={() =>
                  void run(async (signal) => {
                    const result = await update(
                      { action: "account-refresh", accountId },
                      signal,
                    );
                    editAccount(await load(signal), accountId);
                    changed();
                    if (result.kind === "saved")
                      setNotice(result.warning ?? "模型列表已更新。");
                  })
                }
              >
                <RefreshCw size={14} aria-hidden="true" />
                读取并测试
              </Button>
            </div>
            <p className="muted">选择可供对话和事项使用的模型。</p>
            <small className="muted">
              读取并测试会向服务商获取模型列表并发起少量测试请求，不发送对话内容。
            </small>
            {!account.models.length && (
              <p>尚未读取模型，请点击「读取并测试」。</p>
            )}
            {account.models.length > 8 && (
              <CollectionSearch
                type="search"
                className="w-full"
                label="筛选账号模型"
                clearLabel="清除筛选"
                placeholder="筛选模型名称或 ID…"
                value={accountModelFilter}
                disabled={busy}
                onChange={setAccountModelFilter}
              />
            )}
            <div className="model-enabled-list">
              {account.models
                .filter((m) => {
                  const q = accountModelFilter.trim().toLocaleLowerCase();
                  return !q || m.id.toLocaleLowerCase().includes(q);
                })
                .map((m) => (
                  <label key={m.id}>
                    <Checkbox
                      disabled={busy}
                      checked={selected.includes(m.id)}
                      onChange={(e) =>
                        setSelected(
                          e.target.checked
                            ? [...selected, m.id]
                            : selected.filter((id) => id !== m.id),
                        )
                      }
                    />
                    <span title={m.id}>{m.id}</span>
                  </label>
                ))}
            </div>
            <div className="dialog-actions">
              <Button
                variant="primary"
                className="primary"
                disabled={busy || !selected.length}
                onClick={() =>
                  void run(async (signal) => {
                    await update(
                      {
                        action: "account-models",
                        accountId,
                        models: selected,
                        expectedVersion: account.version,
                      },
                      signal,
                    );
                    setNotice("可用模型已保存。");
                    setView("main");
                    changed();
                    await load(signal);
                  })
                }
              >
                保存模型
              </Button>
            </div>
          </section>
        )}
      </div>
    </>
  );
}
