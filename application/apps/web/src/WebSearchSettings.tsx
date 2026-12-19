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
  Input,
  Switch,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import { SettingsInlineBanner } from "./features/settings/SettingsPrimitives.js";

type Change =
  | { action: "toggle"; enabled: boolean }
  | { action: "save-key"; apiKey: string }
  | { action: "remove-key" };

export function WebSearchSettings({
  identityGeneration,
  online,
  onBusy,
  embedded = false,
}: {
  identityGeneration: string;
  online: boolean;
  onBusy: (busy: boolean) => void;
  embedded?: boolean;
}) {
  useLocale();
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
        throw new Error(t("settings.webSearch.error.receiptMismatch"));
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
          ? t("settings.webSearch.notice.keySaved", { name })
          : command.action === "remove-key"
            ? t("settings.webSearch.notice.keyRemoved", { name })
            : next.enabled
              ? t("settings.webSearch.notice.enabled", { name })
              : t("settings.webSearch.notice.disabled", { name }),
      );
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApplicationRequestError && error.status === 409) {
        setPending(undefined);
        setIssue({
          message: t("settings.webSearch.error.conflict"),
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
              ? t("settings.webSearch.error.badRequest")
              : t("settings.webSearch.error.auth"),
        });
      } else {
        // Retry must reuse the original command, not generate another write.
        setPending(command);
        setIssue({ message: t("settings.webSearch.error.unknown") });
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
    <section
      className={`web-search-settings${embedded ? " is-embedded" : ""}`}
      aria-label={t("settings.webSearch.aria")}
    >
      {!embedded && (
        <header>
          <h2>{t("settings.webSearch.title")}</h2>
        </header>
      )}
      <div className={embedded ? "settings-row-embed" : undefined}>
        <p className={embedded ? "settings-row-desc m-0" : "settings-note"}>
          {t("settings.webSearch.note")}
        </p>
        {!online && (
          <SettingsInlineBanner tone="warning" className="mt-2">
            {t("settings.webSearch.offline")}
          </SettingsInlineBanner>
        )}
        {loading && (
          <p className="settings-note" role="status">
            {t("settings.webSearch.loading")}
          </p>
        )}
        {readError && (
          <SettingsInlineBanner
            tone="error"
            className="mt-2"
            action={
              <Button variant="secondary" size="xs" onClick={retryRead}>
                {t("settings.webSearch.retryRead")}
              </Button>
            }
          >
            {t("settings.webSearch.readError")}
          </SettingsInlineBanner>
        )}
        {issue && (
          <SettingsInlineBanner
            tone="error"
            className="mt-2"
            action={
              <div className="flex items-center gap-1.5">
                {issue.refresh && (
                  <Button variant="secondary" size="xs" onClick={retryRead}>
                    {t("settings.webSearch.reload")}
                  </Button>
                )}
                {pending && (
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={saving || !online}
                    onClick={() => void submit(pending)}
                  >
                    {t("settings.webSearch.retrySave")}
                  </Button>
                )}
              </div>
            }
          >
            {issue.message}
          </SettingsInlineBanner>
        )}
        {notice && (
          <SettingsInlineBanner tone="success" className="mt-2">
            {notice}
          </SettingsInlineBanner>
        )}
        {state && !state.apiKeysAvailable && (
          <SettingsInlineBanner tone="warning" className="mt-2">
            {t("settings.webSearch.credentialsUnavailable")}
          </SettingsInlineBanner>
        )}
      </div>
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
                <small>
                  {hasApiKey
                    ? t("settings.webSearch.hasKey")
                    : t("settings.webSearch.needsKey")}
                </small>
              </span>
              <Button
                ref={open ? editTrigger : undefined}
                variant="secondary"
                size="sm"
                disabled={blocked || (!state.apiKeysAvailable && !hasApiKey)}
                aria-label={
                  hasApiKey
                    ? t("settings.webSearch.manageKeyAria", { name })
                    : t("settings.webSearch.configureKeyAria", { name })
                }
                aria-expanded={open}
                aria-controls={open ? fieldId : undefined}
                onClick={() => {
                  setEditing(open ? undefined : provider);
                  setKeyDraft("");
                  setIssue(undefined);
                  setNotice("");
                }}
              >
                {hasApiKey
                  ? t("settings.webSearch.manageKey")
                  : t("settings.webSearch.configureKey")}
              </Button>
              <Switch
                checked={enabled}
                aria-label={t("settings.webSearch.enableAria", { name })}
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
                      message: t("settings.webSearch.invalidKey"),
                    });
                    keyField.current?.focus();
                    return;
                  }
                  change(provider, { action: "save-key", apiKey: parsed.data });
                }}
              >
                <Field>
                  {t("settings.webSearch.keyLabel", { name })}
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
                      hasApiKey
                        ? t("settings.webSearch.keyPlaceholderReplace")
                        : t("settings.webSearch.keyPlaceholderNew")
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
                    {t("settings.webSearch.saveKey")}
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
                    {t("settings.webSearch.cancel")}
                  </Button>
                  {hasApiKey && (
                    <Button
                      variant="destructive-ghost"
                      disabled={blocked}
                      onClick={() => change(provider, { action: "remove-key" })}
                    >
                      {t("settings.webSearch.removeKey")}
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
