import { useEffect, useRef, useState } from "react";
import { ExternalLink, RefreshCw, Settings2 } from "lucide-react";
import { ModelSettings } from "./ModelSettings.js";
import type { WorkspaceClient } from "./client.js";
import { RequestError } from "./client.js";
import type { ConnectionDetails as Details } from "../../../packages/core/src/connection.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  Input,
  Switch,
} from "./components/ui/index.js";
export function ConnectionDetails({
  client,
  onClose,
}: {
  client: WorkspaceClient;
  onClose: () => void;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const [modelBusy, setModelBusy] = useState(false);
  const [models, setModels] = useState(false);
  return (
    <Dialog
      className="connection-dialog"
      aria-label={models ? "模型设置" : "连接详情"}
      initialFocus={closeButton}
      busy={modelBusy}
      onClose={onClose}
      size="md"
    >
      {models ? (
        <ModelSettings
          isCloudWorkspace={Boolean(
            client.boot?.capabilities.cloudWorkspaceProjection,
          )}
          onChanged={() => void client.refresh()}
          onBusy={setModelBusy}
          exitLocked={modelBusy}
          closeButton={closeButton}
          onClose={onClose}
          onBack={() => {
            setModels(false);
            requestAnimationFrame(() => closeButton.current?.focus());
          }}
        />
      ) : (
        <ConnectionSettings
          client={client}
          onClose={onClose}
          closeButton={closeButton}
          onModels={() => setModels(true)}
          onBusy={setModelBusy}
        />
      )}
    </Dialog>
  );
}

/** The same connection controls are used by Settings and contextual recovery. */
export function ConnectionSettings({
  client,
  onClose,
  closeButton,
  onModels,
  onBusy,
  embedded = false,
  developerMode = false,
  onDeveloperModeChange,
}: {
  client: WorkspaceClient;
  onClose: () => void;
  closeButton: React.RefObject<HTMLButtonElement | null>;
  onModels: () => void;
  onBusy: (busy: boolean) => void;
  embedded?: boolean;
  developerMode?: boolean;
  onDeveloperModeChange?: (enabled: boolean) => void;
}) {
  const body = useRef<HTMLDivElement>(null);
  const runtime = client.boot!.runtime;
  const latest = useRef(client);
  latest.current = client;
  const request = useRef<AbortController | null>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const credentialInput = useRef<HTMLInputElement>(null);
  const setupButton = useRef<HTMLButtonElement>(null);
  const checkButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<"setup" | "check" | null>(null);
  const [details, setDetails] = useState<Details | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    onBusy(busy && editing);
  }, [busy, editing, onBusy]);
  useEffect(() => () => onBusy(false), [onBusy]);
  useEffect(() => {
    if (editing) (endpoint ? credentialInput : addressInput).current?.focus();
  }, [editing]);
  useEffect(() => {
    if (editing || busy) return;
    const target = returnFocus.current;
    returnFocus.current = null;
    // Restore focus lost to a removed/disabled control, never newer user focus.
    if (
      target &&
      (document.activeElement === document.body ||
        document.activeElement === body.current?.closest("dialog"))
    )
      (target === "setup" ? setupButton : checkButton).current?.focus();
  }, [editing, busy]);
  const finishEditing = () => {
    returnFocus.current = "setup";
    setEditing(false);
    setToken("");
  };
  async function check() {
    if (request.current) return;
    const pending = new AbortController();
    request.current = pending;
    if (document.activeElement === checkButton.current)
      returnFocus.current = "check";
    setBusy(true);
    setError("");
    try {
      if (!latest.current.online) {
        await latest.current.refresh();
        if (pending.signal.aborted) return;
      }
      const value = await latest.current.checkConnection(pending.signal);
      if (!pending.signal.aborted) setDetails(value);
    } catch (e) {
      if (!pending.signal.aborted) {
        setDetails(null);
        setError(
          e instanceof RequestError && e.status === 404
            ? "当前版本尚不支持连接检查，请更新应用后重试。"
            : "未能完成连接检查，请稍后重试；草稿仍保留在本机。",
        );
      }
    } finally {
      if (request.current === pending) {
        request.current = null;
        if (!pending.signal.aborted) setBusy(false);
      }
    }
  }
  useEffect(() => {
    void check();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, []);
  async function save() {
    if (!details?.version || request.current) return;
    const pending = new AbortController();
    request.current = pending;
    setBusy(true);
    setError("");
    try {
      const saved = await latest.current.configureConnection(
        { endpoint, token, expectedVersion: details.version },
        pending.signal,
      );
      if (pending.signal.aborted) return;
      setDetails(saved);
      finishEditing();
      await latest.current.refresh();
    } catch (e) {
      if (!pending.signal.aborted)
        setError(e instanceof Error ? e.message : "连接未保存，请重试。");
    } finally {
      if (request.current === pending) {
        request.current = null;
        if (!pending.signal.aborted) setBusy(false);
      }
    }
  }
  const serviceLabel = details
    ? {
        "not-configured": "尚未连接",
        connected: "已连接",
        unreachable: "无法连接",
        "authentication-required": "需要更新凭据",
        error: "连接异常",
      }[details.state]
    : busy
      ? "检查中…"
      : "待确认";
  const modelLabel =
    details?.modelState === "configured"
      ? details.model
      : details?.modelState === "not-configured"
        ? "尚未配置"
        : "待确认";
  const startEditing = () => {
    setEndpoint(details?.endpoint ?? "");
    setError("");
    setEditing(true);
  };
  const setupLabel =
    details?.state === "not-configured"
      ? "连接智能体"
      : details?.state === "authentication-required"
        ? "更新连接凭据"
        : "连接设置";
  const failure = details?.lastReadFailure;
  const readNames = {
    status: "运行服务状态",
    "session-events": "会话增量事件",
    "conversation-history": "会话消息分页",
    "activity-current": "当前活动",
    "activity-history": "活动历史",
    "activity-projection": "活动状态整理",
  };
  const readPaths = {
    status: "GET /api/admin/status",
    "session-events": "GET /api/sessions/:session/events · 增量分页",
    "conversation-history":
      "GET /api/sessions/:session/timeline · 消息分页或最新位置",
    "activity-current": "GET /api/admin/contexts/:context/scheduler · 当前状态",
    "activity-history": "GET /api/admin/contexts/:context/scheduler · 历史分页",
    "activity-projection": "应用内状态投影",
  };
  const headerContent = (
    <>
      {embedded ? (
        <h2>智能体连接</h2>
      ) : (
        <DialogTitle>连接详情</DialogTitle>
      )}
      <div className="dialog-actions flex items-center gap-1.5">
        <Button
          ref={checkButton}
          variant="secondary"
          size="sm"
          className="secondary-action"
          disabled={busy}
          onClick={() => void check()}
        >
          <RefreshCw size={14} aria-hidden="true" />
          {busy ? "检查中…" : !client.online ? "重新连接" : "检查连接"}
        </Button>
        {!embedded && (
          <DialogClose
            ref={closeButton}
            aria-label="关闭连接详情"
            disabled={busy && editing}
            onClick={onClose}
          />
        )}
      </div>
    </>
  );
  const bodyContent = (
    <div ref={body} className="connection-settings">
      {embedded && <header>{headerContent}</header>}
      <dl className="connection-facts">
        <dt>应用数据</dt>
        <dd>{client.online ? "可访问" : "暂不可访问"}</dd>
        <dt>智能体</dt>
        <dd>{client.online ? serviceLabel : "待确认"}</dd>
        <dt>当前模型</dt>
        <dd>{client.online ? modelLabel : "待确认"}</dd>
      </dl>
      {!client.online ? (
        <p role="status">暂时无法读取应用数据，草稿已保留。请重新连接。</p>
      ) : (
        details?.message && <p role="status">{details.message}</p>
      )}
      {client.online &&
        details &&
        !details.configurable &&
        (details.state !== "connected" ||
          ["not-configured", "unavailable"].includes(details.modelState)) && (
          <p className="muted">
            {Boolean(client.boot?.capabilities.cloudWorkspaceProjection)
              ? details.state !== "connected"
                ? "尚未连接到工作空间，请点击“重新检查”或稍后重试。"
                : details.modelState === "not-configured"
                  ? details.modelSettingsAvailable
                    ? "尚未配置默认模型，点击下方“设置模型”即可完成配置。"
                    : "尚未配置默认模型，请先完成模型配置。"
                  : details.modelSettingsAvailable
                    ? "当前默认模型暂不可用，请在下方“设置模型”中检查或切换模型。"
                    : "当前默认模型暂不可用，请点击“重新检查”或稍后重试。"
              : "请联系此工作空间的管理员检查连接和模型配置，然后重新检查。"}
          </p>
        )}
      {error && <FieldError className="mt-2">{error}</FieldError>}
      {failure && (
        <details className="connection-read-failure" open>
          <summary>
            {readNames[failure.operation]}
            {failure.code === "TimeoutError" ? "读取超时" : "读取失败"}
            {failure.recoveredAt ? " · 已恢复" : ""}
          </summary>
          <dl className="connection-facts">
            <dt>发生时间</dt>
            <dd>
              {new Date(failure.at).toLocaleString("zh-CN", { hour12: false })}
            </dd>
            <dt>错误代码</dt>
            <dd>
              <code>{failure.code}</code>
              {failure.httpStatus ? `（HTTP ${failure.httpStatus}）` : ""}
            </dd>
            <dt>失败读取</dt>
            <dd>
              <code>{readPaths[failure.operation]}</code>
            </dd>
            {failure.code === "TimeoutError" && (
              <>
                <dt>等待上限</dt>
                <dd>{failure.timeoutMs / 1000} 秒</dd>
              </>
            )}
          </dl>
        </details>
      )}
      {editing ? (
        <form
          className="connection-setup"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Field>
            运行服务地址
            <Input
              ref={addressInput}
              type="url"
              value={endpoint}
              readOnly={!!details?.endpoint}
              required
              className="read-only:bg-surface-subtle read-only:text-muted-foreground"
              placeholder="http://127.0.0.1:18089"
              onChange={(event) => setEndpoint(event.target.value)}
            />
          </Field>
          <Field>
            连接凭据
            <Input
              ref={credentialInput}
              type="password"
              value={token}
              required
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setToken(event.target.value)}
            />
          </Field>
          <div className="dialog-actions">
            <Button
              type="button"
              variant="secondary"
              className="secondary-action"
              disabled={busy}
              onClick={() => {
                finishEditing();
                setError("");
              }}
            >
              取消设置
            </Button>
            <Button
              type="submit"
              variant="primary"
              className="primary"
              disabled={
                busy || !client.online || !endpoint.trim() || !token.trim()
              }
            >
              {busy ? "验证中…" : "验证并连接"}
            </Button>
          </div>
          <small className="muted">
            使用本机运行服务提供的连接凭据，不是模型 API Key。
          </small>
        </form>
      ) : (
        <div className="connection-actions mt-2.5">
          {client.online && details?.configurable && (
            <Button
              ref={setupButton}
              variant="secondary"
              className="secondary-action"
              disabled={busy}
              onClick={startEditing}
            >
              <Settings2 size={14} aria-hidden="true" />
              {setupLabel}
            </Button>
          )}
          {client.online &&
            details?.state === "connected" &&
            details.modelSettingsAvailable && (
              <Button
                variant="secondary"
                className="secondary-action"
                disabled={busy}
                title="管理账号和默认模型"
                onClick={onModels}
              >
                <Settings2 size={14} aria-hidden="true" />
                设置模型
              </Button>
            )}
        </div>
      )}
      {(client.error || runtime.error) && (
        <details className="connection-error-detail">
          <summary>错误详情</summary>
          <p>{client.error || runtime.error}</p>
        </details>
      )}
      {details?.checkedAt && !busy && (
        <small className="muted connection-checked">
          上次检查{" "}
          {new Date(details.checkedAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          })}
        </small>
      )}
      {onDeveloperModeChange && (() => {
        let dashboardUrl: string | null = null;
        if (details?.state === "connected" && details.endpoint) {
          try {
            const parsed = new URL(details.endpoint);
            if (parsed.protocol === "http:" || parsed.protocol === "https:") {
              dashboardUrl = parsed.origin;
            }
          } catch {
            dashboardUrl = null;
          }
        }
        return (
          <div className="connection-developer mt-4 pt-3.5 border-t border-[var(--line)]">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[13px] font-medium text-[var(--ink)]">
                  开发者模式
                </div>
                <p className="muted text-[12px] m-0 mt-0.5">
                  开启后可在浏览器中打开本机 Runtime Dashboard 调试面板。
                </p>
              </div>
              <Switch
                checked={Boolean(developerMode)}
                onChange={(event) => onDeveloperModeChange(event.target.checked)}
                aria-label="开发者模式"
              />
            </div>
            {developerMode && client.online && dashboardUrl && (
              <div className="mt-2.5">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="secondary-action"
                  onClick={() => {
                    if (window.morphzDesktop?.openExternal) {
                      void window.morphzDesktop.openExternal(dashboardUrl);
                    } else {
                      window.open(dashboardUrl, "_blank", "noopener,noreferrer");
                    }
                  }}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  打开 Runtime Dashboard
                </Button>
              </div>
            )}
          </div>
        );
      })()}
    </div>
  );
  if (embedded) return bodyContent;
  return (
    <>
      <DialogHeader>{headerContent}</DialogHeader>
      {bodyContent}
    </>
  );
}
