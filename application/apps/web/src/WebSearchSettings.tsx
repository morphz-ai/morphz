import { useEffect, useId, useRef, useState } from "react";
import { ApplicationRequestError } from "../../../packages/core/src/application-api.js";
import {
  webSearchApiKeySchema,
  webSearchProviderNames,
  webSearchSettingsSchema,
  webSearchSettingsStateSchema,
  type WebSearchProvider,
  type WebSearchSettingsCommand,
  type WebSearchSettings as Settings,
} from "../../../packages/core/src/web-search-settings.js";
import { applicationCall } from "./application-transport.js";
import {
  Button,
  Field,
  FieldError,
  Input,
  Switch,
} from "./components/ui/index.js";

type Change =
  | { action: "toggle"; enabled: boolean }
  | { action: "save-key"; apiKey: string }
  | { action: "remove-key" };

export function WebSearchSettings({
  identityGeneration,
  online,
  onBusy,
}: {
  identityGeneration: string;
  online: boolean;
  onBusy: (busy: boolean) => void;
}) {
  const [state, setState] = useState<Settings>();
  const [editing, setEditing] = useState<WebSearchProvider>();
  const [keyDraft, setKeyDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [readAttempt, setReadAttempt] = useState(0);
  const [readError, setReadError] = useState(false);
  const [issue, setIssue] = useState<{ message: string; refresh?: boolean }>();
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<WebSearchSettingsCommand>();
  const [saving, setSaving] = useState(false);
  const mutation = useRef<AbortController | null>(null);
  const keyField = useRef<HTMLInputElement>(null);
  const editTrigger = useRef<HTMLButtonElement>(null);
  const fieldId = useId();

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setReadError(false);
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(8000),
    ]);
    void applicationCall("web-search-settings.read", undefined, {
      identityGeneration,
      signal,
    })
      .then((value) => {
        if (!controller.signal.aborted)
          setState(webSearchSettingsSchema.parse(value));
      })
      .catch(() => {
        if (!controller.signal.aborted) setReadError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [identityGeneration, readAttempt]);

  useEffect(
    () => () => {
      if (mutation.current) {
        mutation.current.abort();
        onBusy(false);
      }
    },
    [onBusy],
  );
  useEffect(() => {
    if (editing) keyField.current?.focus();
  }, [editing]);

  async function submit(command: WebSearchSettingsCommand) {
    if (!online || mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setSaving(true);
    onBusy(true);
    setIssue(undefined);
    setNotice("");
    try {
      const next = webSearchSettingsStateSchema.parse(
        await applicationCall("web-search-settings.update", command, {
          identityGeneration,
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(8000),
          ]),
        }),
      );
      if (controller.signal.aborted) return;
      if (
        next.provider !== command.provider ||
        next.revision !== command.expectedRevision + 1 ||
        (command.action === "toggle" && next.enabled !== command.enabled) ||
        (command.action === "save-key" && !next.hasApiKey) ||
        (command.action === "remove-key" && (next.enabled || next.hasApiKey))
      )
        throw new Error("回执与操作不匹配。");
      setState((saved) => {
        if (!saved) return saved;
        return webSearchSettingsSchema.parse({
          ...saved,
          sources: saved.sources.map((old) =>
            old.provider === next.provider && old.revision <= next.revision
              ? next
              : old,
          ),
        });
      });
      setPending(undefined);
      if (command.action !== "toggle") {
        setKeyDraft("");
        setEditing(undefined);
        // Restore the disclosure trigger after the form has unmounted and
        // the settings dialog has released its pending-action lock.
        const trigger = editTrigger.current;
        requestAnimationFrame(() => trigger?.focus());
      }
      const name = webSearchProviderNames[command.provider];
      setNotice(
        command.action === "save-key"
          ? `${name} API Key 已保存。`
          : command.action === "remove-key"
            ? `${name} 已关闭，API Key 已移除。`
            : `${name} 已${next.enabled ? "开启" : "关闭"}。`,
      );
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApplicationRequestError && error.status === 409) {
        setPending(undefined);
        setIssue({
          message: "设置已在其他位置更新。请重新读取后再保存。",
          refresh: true,
        });
      } else if (
        error instanceof ApplicationRequestError &&
        [400, 401, 403, 404].includes(error.status)
      ) {
        setPending(undefined);
        setIssue({
          message:
            error.status === 400
              ? "未能保存。请核对 API Key 和当前开关状态。"
              : "此账号无法更新设置。请检查登录状态后重试。",
        });
      } else {
        // Retry must reuse the original command, not generate another write.
        setPending(command);
        setIssue({ message: "保存结果未确认。请重试原操作。" });
      }
    } finally {
      mutation.current = null;
      if (!controller.signal.aborted) {
        setSaving(false);
        onBusy(false);
      }
    }
  }

  function change(provider: WebSearchProvider, action: Change) {
    if (loading || readError || issue?.refresh || pending) return;
    const source = state?.sources.find((row) => row.provider === provider);
    if (source)
      void submit({
        ...action,
        provider,
        commandId: crypto.randomUUID(),
        expectedRevision: source.revision,
      });
  }
  function retryRead() {
    setIssue(undefined);
    setNotice("");
    setReadAttempt((attempt) => attempt + 1);
  }

  const blocked =
    !online || loading || readError || saving || !!pending || !!issue?.refresh;
  return (
    <section className="web-search-settings" aria-label="网页搜索设置">
      <header>
        <h2>网页搜索</h2>
      </header>
      <p className="settings-note">
        Agent
        只会在使用已开启的来源时发送搜索词，费用由该来源计收。普通文件搜索不受影响。
      </p>
      {!online && <p className="settings-note">当前未连接，无法保存设置。</p>}
      {loading && (
        <p className="settings-note" role="status">
          正在读取网页搜索设置…
        </p>
      )}
      {readError && (
        <div className="web-search-key-controls">
          <FieldError>读取失败，无法确认搜索设置。</FieldError>
          <Button variant="secondary" onClick={retryRead}>
            重试读取
          </Button>
        </div>
      )}
      {issue && (
        <div className="web-search-key-controls">
          <FieldError>{issue.message}</FieldError>
          {issue.refresh && (
            <Button variant="secondary" onClick={retryRead}>
              重新读取
            </Button>
          )}
          {pending && (
            <Button
              variant="secondary"
              disabled={saving || !online}
              onClick={() => void submit(pending)}
            >
              重试保存
            </Button>
          )}
        </div>
      )}
      {notice && (
        <p className="settings-note" role="status">
          {notice}
        </p>
      )}
      {state && !state.apiKeysAvailable && (
        <p className="settings-note">
          当前中心未配置凭据保护，暂不能保存 API Key 或开启来源。
        </p>
      )}
      {state?.sources.map((source) => {
        const { provider, enabled, hasApiKey } = source;
        const name = webSearchProviderNames[provider];
        const open = editing === provider;
        return (
          <section
            className="web-search-provider"
            key={provider}
            aria-label={name}
          >
            <div className="settings-row">
              <span>
                <strong>{name}</strong>
                <small>{hasApiKey ? "API Key 已保存" : "需要 API Key"}</small>
              </span>
              <Button
                ref={open ? editTrigger : undefined}
                variant="secondary"
                size="sm"
                disabled={blocked || (!state.apiKeysAvailable && !hasApiKey)}
                aria-label={`${hasApiKey ? "管理" : "配置"} ${name} API Key`}
                aria-expanded={open}
                aria-controls={open ? fieldId : undefined}
                onClick={() => {
                  setEditing(open ? undefined : provider);
                  setKeyDraft("");
                  setIssue(undefined);
                  setNotice("");
                }}
              >
                {hasApiKey ? "管理 Key" : "配置 Key"}
              </Button>
              <Switch
                checked={enabled}
                aria-label={`启用 ${name}`}
                disabled={
                  blocked ||
                  (!enabled && (!hasApiKey || !state.apiKeysAvailable))
                }
                onChange={(event) =>
                  change(provider, {
                    action: "toggle",
                    enabled: event.target.checked,
                  })
                }
              />
            </div>
            {open && (
              <form
                id={fieldId}
                className="web-search-key-form"
                autoComplete="off"
                onSubmit={(event) => {
                  event.preventDefault();
                  const parsed = webSearchApiKeySchema.safeParse(
                    keyDraft.trim(),
                  );
                  if (!parsed.success) {
                    setIssue({
                      message: "请输入有效的 API Key（不能含空格）。",
                    });
                    keyField.current?.focus();
                    return;
                  }
                  change(provider, { action: "save-key", apiKey: parsed.data });
                }}
              >
                <Field>
                  {name} API Key
                  <Input
                    ref={keyField}
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    maxLength={512}
                    value={keyDraft}
                    disabled={blocked || !state.apiKeysAvailable}
                    onChange={(event) => setKeyDraft(event.target.value)}
                    placeholder={
                      hasApiKey ? "输入新 Key 以替换" : "粘贴你的 API Key"
                    }
                  />
                </Field>
                <div className="web-search-key-controls">
                  <Button
                    variant="primary"
                    type="submit"
                    disabled={
                      blocked || !state.apiKeysAvailable || !keyDraft.trim()
                    }
                  >
                    保存 Key
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={saving || !!pending}
                    onClick={() => {
                      editTrigger.current?.focus();
                      setEditing(undefined);
                      setKeyDraft("");
                    }}
                  >
                    取消
                  </Button>
                  {hasApiKey && (
                    <Button
                      variant="destructive-ghost"
                      disabled={blocked}
                      onClick={() => change(provider, { action: "remove-key" })}
                    >
                      移除 Key 并关闭
                    </Button>
                  )}
                </div>
              </form>
            )}
          </section>
        );
      })}
    </section>
  );
}
