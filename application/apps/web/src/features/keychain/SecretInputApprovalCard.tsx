import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Eye, EyeOff, KeyRound, Lock, ShieldAlert } from "lucide-react";
import {
  secretInputAlias,
  type ExecutionAttention,
} from "../../../../../packages/core/src/execution.js";
import {
  keychainInspectResponseSchema,
  keychainReadResponseSchema,
  type ManagedSecret,
  type SecretBackendStatus,
  type SecretScopeKind,
} from "../../../../../packages/core/src/keychain.js";
import { applicationCall } from "../../application-transport.js";
import type { WorkspaceClient } from "../../client.js";
import { Button, FieldError } from "../../components/ui/index.js";
import {
  secretBackendLabel,
  secretKindLabel,
  secretScopeLabel,
  writableBackends,
} from "./keychain-helpers.js";

export function SecretInputApprovalCard({
  entry,
  client,
  available,
  origin,
  onInspect,
  onRecheckNotice,
  onDone,
}: {
  entry: ExecutionAttention["approvals"][number];
  client: WorkspaceClient;
  available: boolean;
  origin?: string;
  onInspect?: () => void;
  onRecheckNotice?: (message: string) => void;
  onDone?: () => void;
}) {
  const { approval, scope } = entry;
  const meta = approval.request.secret_request;
  const alias = secretInputAlias(approval) ?? "SECRET";
  const label = meta?.label?.trim();
  const kindLabel = secretKindLabel(meta?.kind);
  const replaceExisting = meta?.replace_existing === true;
  const targetId = meta?.target_id;
  const canManageKeychain = Boolean(client.boot?.capabilities.keychain);

  const formId = useId();
  const secretInputId = useId();
  const toggleWarningId = useId();
  const helpId = useId();

  const [existing, setExisting] = useState<ManagedSecret | null>(null);
  const [existingChecked, setExistingChecked] = useState(false);
  const [backends, setBackends] = useState<SecretBackendStatus[]>([]);
  const [defaultBackend, setDefaultBackend] = useState<string>("");
  const [selectedBackend, setSelectedBackend] = useState<string>("");

  const scopeOptions = useMemo(() => {
    const items: { value: SecretScopeKind; label: string }[] = [
      { value: "session", label: "当前会话" },
      { value: "context", label: "当前项目" },
      { value: "runtime", label: "全局运行时" },
    ];
    if (targetId) {
      items.push({ value: "execution_target", label: "当前执行节点" });
    }
    return items;
  }, [targetId]);

  const initialScope: SecretScopeKind = useMemo(() => {
    const suggested = meta?.suggested_scope;
    if (
      suggested &&
      scopeOptions.some((option) => option.value === suggested)
    ) {
      return suggested;
    }
    return "session";
  }, [meta?.suggested_scope, scopeOptions]);

  const [scopeKind, setScopeKind] = useState<SecretScopeKind>(initialScope);
  const [mode, setMode] = useState<"provide" | "use_existing">("provide");
  const [secretValue, setSecretValue] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [resolved, setResolved] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const approvalId = approval.request.approval_id;
  const fingerprint = approval.fingerprint;
  const previouslySubmitted = client.approvalSubmitted(approvalId, fingerprint);

  useEffect(() => {
    setSecretValue("");
    setRevealed(false);
    setError("");
    setStatusMessage("");
    setResolved(false);
    setScopeKind(initialScope);
  }, [approvalId, fingerprint, initialScope]);

  const existingCoversApproval = useMemo(() => {
    if (!existing) return false;
    if (existing.scope_kind === "runtime") return true;
    if (existing.scope_kind === "context") {
      return existing.scope_id === approval.request.context_id;
    }
    if (existing.scope_kind === "session") {
      return existing.scope_id === approval.request.session_id;
    }
    if (existing.scope_kind === "execution_target") {
      return !!targetId && existing.scope_id === targetId;
    }
    return false;
  }, [approval.request.context_id, approval.request.session_id, existing, targetId]);

  useEffect(() => {
    if (!canManageKeychain || approval.status !== "pending_human") {
      setExistingChecked(true);
      return;
    }
    const controller = new AbortController();
    let active = true;
    void Promise.all([
      applicationCall(
        "keychain.inspect",
        { name: alias },
        { signal: controller.signal },
      )
        .then((raw) => keychainInspectResponseSchema.parse(raw))
        .catch(() => null),
      applicationCall(
        "keychain.read",
        { collection: "backends", limit: 20 },
        { signal: controller.signal },
      )
        .then((raw) => keychainReadResponseSchema.parse(raw))
        .catch(() => null),
    ]).then(([inspected, backendPage]) => {
      if (!active || controller.signal.aborted) return;
      if (inspected?.exists && inspected.secret) {
        const found = inspected.secret;
        const covers =
          found.scope_kind === "runtime" ||
          (found.scope_kind === "context" &&
            found.scope_id === approval.request.context_id) ||
          (found.scope_kind === "session" &&
            found.scope_id === approval.request.session_id) ||
          (found.scope_kind === "execution_target" &&
            !!targetId &&
            found.scope_id === targetId);
        setExisting(found);
        setMode(covers && !replaceExisting ? "use_existing" : "provide");
      } else {
        setExisting(null);
        setMode("provide");
      }
      if (backendPage) {
        setBackends(backendPage.backends);
        setDefaultBackend(backendPage.default_value_backend);
        const writable = writableBackends(backendPage.backends);
        const preferred =
          writable.find((b) => b.id === backendPage.default_value_backend)?.id ??
          writable[0]?.id ??
          "";
        setSelectedBackend(preferred);
      }
      setExistingChecked(true);
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    alias,
    approval.request.context_id,
    approval.request.session_id,
    approval.status,
    canManageKeychain,
    replaceExisting,
    targetId,
  ]);

  if (approval.status !== "pending_human") return null;

  const writable = writableBackends(backends);
  const busy = submitting || previouslySubmitted;
  const disabled = !available || busy || resolved;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || !canManageKeychain) return;
    setError("");
    if (mode === "provide" && !secretValue) {
      setError("请输入要保存的密钥值。");
      inputRef.current?.focus();
      return;
    }
    const capturedValue = secretValue;
    setSubmitting(true);
    setStatusMessage(
      mode === "provide" ? "正在安全保存至钥匙串并继续…" : "正在确认使用已有密钥…",
    );
    try {
      await client.fulfillSecretRequest({
        scope,
        approvalId,
        fingerprint,
        mode,
        name: alias,
        ...(mode === "provide"
          ? {
              value: capturedValue,
              scopeKind,
              ...(scopeKind === "execution_target" && targetId
                ? { scopeId: targetId }
                : {}),
              ...(selectedBackend ? { valueBackend: selectedBackend } : {}),
            }
          : {}),
      });
      setResolved(true);
      setStatusMessage("密钥已就绪，智能体将继续执行。");
      onRecheckNotice?.("密钥已就绪，智能体将继续执行。");
      onDone?.();
    } catch (cause) {
      setStatusMessage("");
      setError(
        cause instanceof Error ? cause.message : "保存密钥失败，请重试。",
      );
    } finally {
      // Clear plaintext from React state immediately after submission.
      setSecretValue("");
      setRevealed(false);
      setSubmitting(false);
    }
  }

  async function handleDeny() {
    if (disabled) return;
    setError("");
    setSubmitting(true);
    setStatusMessage("正在拒绝此密钥请求…");
    try {
      await client.controlExecution({
        scope,
        action: { type: "deny", approvalId, fingerprint },
      });
      setResolved(true);
      setStatusMessage("已拒绝此次密钥请求。");
      onDone?.();
    } catch (cause) {
      setStatusMessage("");
      setError(
        cause instanceof Error ? cause.message : "未能提交拒绝操作，请重试。",
      );
    } finally {
      setSecretValue("");
      setRevealed(false);
      setSubmitting(false);
      void client.refresh();
    }
  }

  return (
    <section
      className="execution-approval inline-approval secret-input-approval"
      aria-labelledby={formId}
      data-approval-id={approvalId}
    >
      {(origin || onInspect) && (
        <div className="approval-source">
          {origin && (
            <small className="approval-origin" title={origin}>
              {origin}
            </small>
          )}
          {onInspect && (
            <Button variant="secondary" size="sm" onClick={onInspect}>
              查看执行
            </Button>
          )}
        </div>
      )}

      <div className="secret-approval-header">
        <span className="secret-approval-icon" aria-hidden="true">
          <KeyRound size={16} />
        </span>
        <div className="secret-approval-heading">
          <h4 id={formId}>
            {label ? `需要安全输入：${label}` : "需要安全输入密钥"}
          </h4>
          <div className="secret-approval-meta">
            <code className="secret-alias-badge">{alias}</code>
            <span className="secret-kind-badge">{kindLabel}</span>
            {replaceExisting && (
              <span className="secret-kind-badge is-warn">建议更新</span>
            )}
          </div>
        </div>
      </div>

      {approval.request.justification && (
        <p className="secret-approval-reason">{approval.request.justification}</p>
      )}

      <div className="secret-approval-trust-note" role="note">
        <Lock size={13} aria-hidden="true" />
        <span>明文直接写入钥匙串，不进入对话记录，也不会发给大模型。</span>
      </div>

      {!canManageKeychain ? (
        <div className="secret-approval-readonly">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>仅工作空间所有者可安全提供密钥。</span>
          <div className="execution-actions approval-actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={disabled}
              onClick={() => void handleDeny()}
            >
              拒绝
            </Button>
          </div>
        </div>
      ) : (
        <form className="secret-approval-form" onSubmit={(e) => void handleSubmit(e)}>
          {existingChecked && existing && (
            <fieldset className="secret-mode-fieldset">
              <legend className="visually-hidden">选择密钥提供方式</legend>
              <label className="secret-mode-option">
                <input
                  type="radio"
                  name={`mode-${approvalId}`}
                  value="use_existing"
                  checked={mode === "use_existing"}
                  disabled={disabled || !existingCoversApproval}
                  onChange={() => {
                    setMode("use_existing");
                    setError("");
                  }}
                />
                <span>
                  使用已保存的密钥
                  <small>
                    {secretScopeLabel(existing.scope_kind)} ·{" "}
                    {secretBackendLabel(existing.value_backend)}
                    {!existingCoversApproval
                      ? " · 当前作用域未覆盖，需覆盖保存或调整作用域"
                      : ""}
                  </small>
                </span>
              </label>
              <label className="secret-mode-option">
                <input
                  type="radio"
                  name={`mode-${approvalId}`}
                  value="provide"
                  checked={mode === "provide"}
                  disabled={disabled}
                  onChange={() => {
                    setMode("provide");
                    setError("");
                  }}
                />
                <span>输入新值并覆盖保存</span>
              </label>
            </fieldset>
          )}

          {mode === "provide" && (
            <>
              <div className="secret-field">
                <label htmlFor={secretInputId}>
                  {label || alias} 值
                </label>
                <div className="secret-password-row">
                  <input
                    ref={inputRef}
                    id={secretInputId}
                    name="secret-value"
                    type={revealed ? "text" : "password"}
                    value={secretValue}
                    onChange={(event) => {
                      setSecretValue(event.target.value);
                      if (error) setError("");
                    }}
                    placeholder="粘贴或输入密钥值"
                    autoComplete="new-password"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    enterKeyHint="done"
                    disabled={disabled}
                    aria-describedby={helpId}
                    aria-invalid={error ? "true" : undefined}
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    aria-pressed={revealed}
                    aria-label={revealed ? "隐藏密钥值" : "显示密钥值"}
                    aria-describedby={toggleWarningId}
                    disabled={disabled}
                    onClick={() => setRevealed((prev) => !prev)}
                  >
                    {revealed ? (
                      <EyeOff size={15} aria-hidden="true" />
                    ) : (
                      <Eye size={15} aria-hidden="true" />
                    )}
                  </Button>
                </div>
                <span id={toggleWarningId} className="visually-hidden">
                  注意：切换后将在屏幕上显示密钥明文。
                </span>
                <small id={helpId} className="secret-field-hint">
                  保存后将仅通过环境变量别名引用，不会回显。
                </small>
              </div>

              <fieldset className="secret-scope-fieldset">
                <legend>可用范围</legend>
                <div className="secret-scope-pills">
                  {scopeOptions.map((option) => (
                    <label
                      key={option.value}
                      className={`secret-scope-pill${
                        scopeKind === option.value ? " is-selected" : ""
                      }`}
                    >
                      <input
                        type="radio"
                        name={`scope-${approvalId}`}
                        value={option.value}
                        checked={scopeKind === option.value}
                        disabled={disabled}
                        onChange={() => setScopeKind(option.value)}
                      />
                      <span>{option.label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              {writable.length > 1 && (
                <div className="secret-field">
                  <label htmlFor={`${formId}-backend`}>存储后端</label>
                  <select
                    id={`${formId}-backend`}
                    value={selectedBackend || defaultBackend}
                    disabled={disabled}
                    onChange={(event) => setSelectedBackend(event.target.value)}
                  >
                    {writable.map((backend) => (
                      <option key={backend.id} value={backend.id}>
                        {secretBackendLabel(backend.id)}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </>
          )}

          {error && <FieldError>{error}</FieldError>}
          {statusMessage && (
            <p role="status" className="secret-approval-status">
              {statusMessage}
            </p>
          )}

          <div className="execution-actions approval-actions">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={disabled}
              onClick={() => void handleDeny()}
            >
              拒绝
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={disabled}>
              {submitting
                ? "处理中…"
                : mode === "use_existing"
                  ? "确认使用并继续"
                  : "安全保存并继续"}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
