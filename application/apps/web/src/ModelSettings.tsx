import { useEffect, useRef, useState, type RefObject } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  Copy,
  Lock,
  Plus,
  RefreshCw,
  Pencil,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import {
  ModelProviderGlyph,
  modelServiceSubtitle,
} from "./features/settings/ModelProviderBrand.js";
import { ApiConnectionEditor } from "./ApiConnectionEditor.js";
import { CollectionSearch } from "./CollectionSearch.js";
import { applicationCall } from "./application-transport.js";
import { copyText } from "./clipboard-text.js";
import {
  modelLabel,
  reasoningDisplayLabels,
  reasoningEffortSchema,
  reasoningLabels,
  reasoningLevels,
  resolveReasoningEffort,
  type ReasoningEffort,
} from "../../../packages/core/src/inference.js";
import {
  modelSettingsSchema,
  modelSettingsResultSchema,
  type ModelSettingsAction,
  type ModelSettingsSnapshot,
  type ModelLogin,
  type ApiConnectionSettings,
} from "../../../packages/core/src/model-settings.js";
import {
  Badge,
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
import { t, useLocale } from "./i18n/index.js";
import {
  SettingsGroup,
  SettingsInlineBanner,
  SettingsPageHeader,
  SettingsRow,
  SettingsSegmented,
  SettingsSubpageHeader,
} from "./features/settings/SettingsPrimitives.js";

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
  useLocale();
  const { current, options } = catalog;
  const [draft, setDraft] = useState<string[] | null>(null);
  const selected = draft ?? allowed;
  const choices = new Map(options.map((option) => [option.id, modelLabel(option)]));
  for (const id of [current, ...allowed]) {
    if (!choices.has(id)) {
      choices.set(id, t("settings.model.unavailableOption", { id }));
    }
  }
  const dirty = allowed.some((id) => !selected.includes(id)) ||
    selected.some((id) => !allowed.includes(id));
  return (
    <details>
      <summary className="cursor-pointer py-2">
        {t("settings.model.agentAccess.summary")}
        <small className="muted ml-2">
          {dirty
            ? t("settings.model.agentAccess.unsaved")
            : t("settings.model.agentAccess.authorizedCount", {
                count: new Set([current, ...allowed]).size,
              })}
        </small>
      </summary>
      <small className="muted">{t("settings.model.agentAccess.help")}</small>
      <div
        className="model-enabled-list"
        role="group"
        aria-label={t("settings.model.agentAccess.summary")}
      >
        {Array.from(choices, ([id, label]) => {
          const isChecked = id === current || selected.includes(id);
          return (
            <label
              key={id}
              className={`model-choice-row${isChecked ? " is-selected" : ""}`}
            >
              <Checkbox
                disabled={busy || id === current || (!selected.includes(id) && !options.some((option) => option.id === id))}
                checked={isChecked}
                onChange={(e) =>
                  setDraft(e.target.checked ? [...selected, id] : selected.filter((item) => item !== id))
                }
              />
              <span title={id}>
                {label}
                {id === current && t("settings.model.agentAccess.defaultBadge")}
              </span>
            </label>
          );
        })}
      </div>
      <div className="dialog-actions">
        <Button variant="secondary" disabled={busy || !dirty} onClick={() => setDraft(null)}>
          {t("settings.model.agentAccess.cancel")}
        </Button>
        <Button variant="primary" className="primary" disabled={busy || !dirty}
          onClick={() => save(selected.filter((id) => id !== current))}>
          {t("settings.model.agentAccess.save")}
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
  const locale = useLocale();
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
  const [notice, setNoticeState] = useState("");
  const [noticeTone, setNoticeTone] = useState<"success" | "warning">("success");
  const setNotice = (message: string, tone: "success" | "warning" = "success") => {
    setNoticeState(message);
    setNoticeTone(tone);
  };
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
        setError(
          e instanceof Error ? e.message : t("settings.model.error.generic"),
        );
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
        throw new Error(t("settings.model.error.deleteUnconfirmed"));
      changed();
      returnFocus.current = true;
      setRemoval(null);
      setView("main");
      setNotice(t("settings.model.notice.deleted"));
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
      setError(t("settings.model.error.openBrowser"));
    }
  }
  async function finishLogin(id: string, signal: AbortSignal) {
    clearCopiedCodeTimer();
    activeLogin.current = null;
    setLogin(null);
    setCallback("");
    setCopiedCode(false);
    setNotice(t("settings.model.notice.connected"));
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
        setError(t("settings.model.error.authExpired"));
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
      setNotice(t("settings.model.notice.defaultSaved"));
      changed();
      await load(signal);
    });
  const defaultReasoningLevels =
    snapshot?.catalog.reasoning && snapshot.catalog.current
      ? reasoningLevels(snapshot.catalog, snapshot.catalog.current)
      : [];
  const defaultReasoningStops = reasoningEffortSchema.options.filter((level) =>
    defaultReasoningLevels.includes(level),
  );
  const currentDefaultReasoning =
    snapshot?.catalog.reasoning && snapshot.catalog.current
      ? resolveReasoningEffort(
          defaultReasoningStops,
          snapshot.catalog.reasoning.current,
        )
      : undefined;
  const effortLabel = (level: ReasoningEffort) =>
    locale === "en" ? reasoningLabels[level] : reasoningDisplayLabels[level];
  const saveDefaultReasoning = (next: ReasoningEffort) => {
    if (!snapshot?.catalog.current) return;
    void run(async (signal) => {
      await update(
        {
          action: "default-reasoning",
          reasoningEffort: next,
          expectedCurrentModel: snapshot.catalog.current,
          expectedReasoningEffort: snapshot.catalog.reasoning?.current ?? null,
        },
        signal,
      );
      setNotice(t("settings.model.notice.defaultReasoningSaved"));
      changed();
      await load(signal);
    });
  };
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
    ? t("settings.model.title.login")
    : view === "add"
      ? t("settings.model.title.add")
      : view === "models"
        ? t("settings.model.title.models")
        : view === "connection"
          ? t("settings.model.title.connection")
          : view === "delete"
            ? t("settings.model.title.delete")
            : embedded
              ? t("settings.model.title.embedded")
              : t("settings.model.title.dialog");
  const isSubpage = Boolean(login) || view !== "main";
  const handleBack = () => {
    if (view === "main") onBack?.();
    else if (view === "delete") cancelRemoval();
    else {
      setView("main");
      setConnection(null);
      resetApi();
      setError("");
      setNotice("");
    }
  };
  const backLabel =
    view === "main"
      ? t("settings.model.backToConnection")
      : t("settings.model.backToSettings");
  const headingLeft = (
    <div className="model-settings-heading">
      {!login && (view !== "main" || onBack) && (
        <Button
          variant="ghost"
          size="icon"
          disabled={exitLocked}
          aria-label={backLabel}
          title={backLabel}
          onClick={handleBack}
        >
          <ArrowLeft size={16} aria-hidden="true" />
        </Button>
      )}
      <DialogTitle>{headingTitle}</DialogTitle>
    </div>
  );
  const refreshAction = (
    <Button
      ref={refreshButton}
      variant="ghost"
      size="icon-sm"
      disabled={busy}
      onClick={() => void run(load, true, false)}
      aria-label={t("settings.model.refreshAria")}
      title={t("settings.model.refreshAria")}
    >
      <RefreshCw size={15} aria-hidden="true" />
    </Button>
  );
  const addAccountButton = (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      className={embedded ? undefined : "secondary-action model-add-account"}
      disabled={busy}
      onClick={() => {
        resetApi();
        setView("add");
        setError("");
        setNotice("");
      }}
    >
      <Plus size={14} aria-hidden="true" />
      {t("settings.model.addAccount")}
    </Button>
  );
  const accountStateBadge = (state: ModelSettingsSnapshot["accounts"][number]["state"]) => {
    const label = {
      ready: t("settings.model.accountState.ready"),
      disabled: t("settings.model.accountState.disabled"),
      "needs-login": t("settings.model.accountState.needsLogin"),
      configured: t("settings.model.accountState.configured"),
    }[state];
    const variant =
      state === "ready"
        ? "success"
        : state === "needs-login"
          ? "warning"
          : state === "configured"
            ? "accent"
            : "outline";
    return <Badge variant={variant}>{label}</Badge>;
  };
  const modeSwitcher =
    snapshot && view === "add" && !login ? (
      <SettingsSegmented
        ariaLabel={t("settings.model.connectionModesAria")}
        value={mode}
        disabled={busy}
        options={[
          { value: "oauth", label: t("settings.model.kind.oauth") },
          { value: "api", label: t("settings.model.kind.api") },
        ]}
        onChange={(next) => {
          setMode(next);
          if (next === "oauth") resetApi();
          setError("");
        }}
      />
    ) : null;
  return (
    <>
      {embedded ? (
        isSubpage ? (
          <SettingsSubpageHeader
            title={headingTitle}
            backLabel={backLabel}
            onBack={!login ? handleBack : undefined}
            disabled={exitLocked}
            actions={view === "add" && !login ? modeSwitcher : undefined}
          />
        ) : (
          <SettingsPageHeader
            title={headingTitle}
            description={t("settings.dialog.models.desc")}
            scope="workspace"
            actions={refreshAction}
          />
        )
      ) : (
        <DialogHeader>
          {headingLeft}
          <DialogClose
            ref={closeButton}
            aria-label={t("settings.model.closeAria")}
            disabled={exitLocked}
            onClick={onClose}
          />
        </DialogHeader>
      )}
      <div
        className={`model-settings${embedded ? " is-embedded" : ""}`}
        ref={body}
        tabIndex={-1}
        aria-busy={busy}
      >
        {error &&
          (embedded ? (
            <SettingsInlineBanner tone="error">{error}</SettingsInlineBanner>
          ) : (
            <FieldError>{error}</FieldError>
          ))}
        {notice &&
          (embedded ? (
            <SettingsInlineBanner tone={noticeTone}>{notice}</SettingsInlineBanner>
          ) : (
            <p role="status">{notice}</p>
          ))}
        {!snapshot && (
          <p className="muted">
            {busy
              ? t("settings.model.loading")
              : t("settings.model.loadFailed")}
          </p>
        )}
        {!snapshot && !busy && (
          <Button
            variant="secondary"
            className="secondary-action"
            onClick={() => void run(load, true, false)}
          >
            {t("settings.model.reload")}
          </Button>
        )}
        {snapshot && view === "main" && embedded && (
          <div className="settings-stack">
            <SettingsGroup
              id="settings-card-models-default"
              title={t("settings.dialog.models.defaultGroup")}
            >
              <div className="settings-row-embed">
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
                      label={t("settings.model.filterDefaultLabel")}
                      clearLabel={t("settings.model.clearFilter")}
                      placeholder={t("settings.model.filterDefaultPlaceholder")}
                      value={defaultFilter}
                      disabled={busy}
                      onChange={setDefaultFilter}
                    />
                  )}
                  <Field>
                    {t("settings.model.defaultModel")}
                    <Select
                      aria-label={t("settings.model.defaultModel")}
                      value={model}
                      disabled={busy || !snapshot.catalog.options.length}
                      onChange={(e) => setModel(e.target.value)}
                    >
                      {!snapshot.catalog.options.some((m) => m.id === model) && (
                        <option value={model}>
                          {model
                            ? t("settings.model.currentUnavailable")
                            : t("settings.model.noModelsAvailable")}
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
                    {t("settings.model.setDefault")}
                  </Button>
                  {model && model !== snapshot.catalog.current && (
                    <small className="model-unsaved-hint">
                      {t("settings.model.unsavedDefaultHint")}
                    </small>
                  )}
                  <small className="muted">
                    {t("settings.model.defaultModelHelp")}
                  </small>
                </form>
              </div>
              {snapshot.catalog.reasoning && snapshot.catalog.current && (
                <SettingsRow
                  label={t("settings.model.defaultReasoning")}
                  description={t("settings.model.defaultReasoningHelp")}
                  descriptionId="default-reasoning-help"
                  control={
                    <Select
                      aria-label={t("settings.model.defaultReasoning")}
                      aria-describedby="default-reasoning-help"
                      value={currentDefaultReasoning ?? ""}
                      disabled={busy || defaultReasoningStops.length === 0}
                      onChange={(e) => {
                        const parsed = reasoningEffortSchema.safeParse(
                          e.target.value,
                        );
                        if (parsed.success) saveDefaultReasoning(parsed.data);
                      }}
                    >
                      {defaultReasoningStops.length === 0 ? (
                        <option value="">
                          {t("settings.model.defaultReasoningUnavailable")}
                        </option>
                      ) : (
                        defaultReasoningStops.map((level) => (
                          <option key={level} value={level}>
                            {effortLabel(level)}
                          </option>
                        ))
                      )}
                    </Select>
                  }
                />
              )}
              {snapshot.catalog.current && snapshot.agentModels && (
                <div className="settings-row-embed">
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
                        if (receipt.kind !== "saved") {
                          throw new Error(
                            t("settings.model.agentAccess.confirmError"),
                          );
                        }
                        setSnapshot({ ...snapshot, agentModels: models });
                        setNotice(t("settings.model.agentAccess.savedNotice"));
                      });
                    }}
                  />
                </div>
              )}
              <SettingsRow
                as="label"
                label={t("settings.model.annotations.title")}
                description={t("settings.model.annotations.help")}
                descriptionId="response-annotations-help"
                control={
                  <Switch
                    aria-label={t("settings.model.annotations.title")}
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
                            next === "on"
                              ? t("settings.model.annotations.enabled")
                              : t("settings.model.annotations.disabled"),
                          );
                          changed();
                        }
                      });
                    }}
                  />
                }
              />
            </SettingsGroup>
            <SettingsGroup
              id="settings-card-models-accounts"
              title={t("settings.model.connectedAccounts")}
              ariaLabel={t("settings.model.connectedAccounts")}
              actions={addAccountButton}
            >
              {!snapshot.accounts.length ? (
                <div className="settings-row-empty">
                  <p className="muted m-0">{t("settings.model.noAccounts")}</p>
                </div>
              ) : (
                <ul className="model-account-list is-embedded">
                  {snapshot.accounts.map((a) => (
                    <li key={a.id}>
                      <div className="model-account-meta">
                        <div className="flex items-center gap-2 flex-wrap">
                          <strong title={a.label}>{a.label}</strong>
                          {accountStateBadge(a.state)}
                        </div>
                        <small className="muted">
                          {a.kind === "oauth"
                            ? t("settings.model.kind.oauth")
                            : t("settings.model.kind.api")}{" "}
                          ·{" "}
                          {t("settings.model.accountModelsCount", {
                            count: a.models.filter((m) => m.enabled).length,
                          })}
                        </small>
                      </div>
                      <div className="model-account-actions">
                        {a.kind === "api" && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t("settings.model.editConnectionAria", {
                              label: a.label,
                            })}
                            title={t("settings.model.editConnectionAria", {
                              label: a.label,
                            })}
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
                          aria-label={t("settings.model.selectModelsAria", {
                            label: a.label,
                          })}
                          title={t("settings.model.selectModelsAria", {
                            label: a.label,
                          })}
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
                          aria-label={t("settings.model.deleteAccountAria", {
                            label: a.label,
                          })}
                          title={t("settings.model.deleteAccountAria", {
                            label: a.label,
                          })}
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
              )}
            </SettingsGroup>
          </div>
        )}
        {snapshot && view === "main" && !embedded && (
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
                  label={t("settings.model.filterDefaultLabel")}
                  clearLabel={t("settings.model.clearFilter")}
                  placeholder={t("settings.model.filterDefaultPlaceholder")}
                  value={defaultFilter}
                  disabled={busy}
                  onChange={setDefaultFilter}
                />
              )}
              <Field>
                {t("settings.model.defaultModel")}
                <Select
                  aria-label={t("settings.model.defaultModel")}
                  value={model}
                  disabled={busy || !snapshot.catalog.options.length}
                  onChange={(e) => setModel(e.target.value)}
                >
                  {!snapshot.catalog.options.some((m) => m.id === model) && (
                    <option value={model}>
                      {model
                        ? t("settings.model.currentUnavailable")
                        : t("settings.model.noModelsAvailable")}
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
                {t("settings.model.setDefault")}
              </Button>
              {model && model !== snapshot.catalog.current && (
                <small className="model-unsaved-hint">
                  {t("settings.model.unsavedDefaultHint")}
                </small>
              )}
              <small className="muted">
                {t("settings.model.defaultModelHelp")}
              </small>
            </form>
            {snapshot.catalog.reasoning && snapshot.catalog.current && (
              <label className="settings-row model-reasoning-setting">
                <span>
                  {t("settings.model.defaultReasoning")}
                  <small id="default-reasoning-help">
                    {t("settings.model.defaultReasoningHelp")}
                  </small>
                </span>
                <Select
                  aria-label={t("settings.model.defaultReasoning")}
                  aria-describedby="default-reasoning-help"
                  value={currentDefaultReasoning ?? ""}
                  disabled={busy || defaultReasoningStops.length === 0}
                  onChange={(e) => {
                    const parsed = reasoningEffortSchema.safeParse(
                      e.target.value,
                    );
                    if (parsed.success) saveDefaultReasoning(parsed.data);
                  }}
                >
                  {defaultReasoningStops.length === 0 ? (
                    <option value="">
                      {t("settings.model.defaultReasoningUnavailable")}
                    </option>
                  ) : (
                    defaultReasoningStops.map((level) => (
                      <option key={level} value={level}>
                        {effortLabel(level)}
                      </option>
                    ))
                  )}
                </Select>
              </label>
            )}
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
                    if (receipt.kind !== "saved") {
                      throw new Error(
                        t("settings.model.agentAccess.confirmError"),
                      );
                    }
                    setSnapshot({ ...snapshot, agentModels: models });
                    setNotice(t("settings.model.agentAccess.savedNotice"));
                  });
                }}
              />
            )}
            <label className="settings-row model-annotations-setting">
              <span>
                {t("settings.model.annotations.title")}
                <small id="response-annotations-help">
                  {t("settings.model.annotations.help")}
                </small>
              </span>
              <Switch
                aria-label={t("settings.model.annotations.title")}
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
                        next === "on"
                          ? t("settings.model.annotations.enabled")
                          : t("settings.model.annotations.disabled"),
                      );
                      changed();
                    }
                  });
                }}
              />
            </label>
            <section aria-label={t("settings.model.connectedAccounts")}>
              <div className="model-settings-section-heading">
                <h3>{t("settings.model.connectedAccounts")}</h3>
                <Button
                  ref={refreshButton}
                  variant="ghost"
                  size="icon"
                  disabled={busy}
                  onClick={() => void run(load, true, false)}
                  aria-label={t("settings.model.refreshAria")}
                  title={t("settings.model.refreshAria")}
                >
                  <RefreshCw size={16} aria-hidden="true" />
                </Button>
              </div>
              {!snapshot.accounts.length && (
                <p className="muted">{t("settings.model.noAccounts")}</p>
              )}
              <ul className="model-account-list">
                {snapshot.accounts.map((a) => (
                  <li key={a.id}>
                    <div>
                      <strong title={a.label}>{a.label}</strong>
                      <small className="muted">
                        {a.kind === "oauth"
                          ? t("settings.model.kind.oauth")
                          : t("settings.model.kind.api")}{" "}
                        ·{" "}
                        {
                          {
                            ready: t("settings.model.accountState.ready"),
                            disabled: t("settings.model.accountState.disabled"),
                            "needs-login": t(
                              "settings.model.accountState.needsLogin",
                            ),
                            configured: t(
                              "settings.model.accountState.configured",
                            ),
                          }[a.state]
                        }{" "}
                        ·{" "}
                        {t("settings.model.accountModelsCount", {
                          count: a.models.filter((m) => m.enabled).length,
                        })}
                      </small>
                    </div>
                    <div className="model-account-actions">
                      {a.kind === "api" && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={t("settings.model.editConnectionAria", {
                            label: a.label,
                          })}
                          title={t("settings.model.editConnectionAria", {
                            label: a.label,
                          })}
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
                        aria-label={t("settings.model.selectModelsAria", {
                          label: a.label,
                        })}
                        title={t("settings.model.selectModelsAria", {
                          label: a.label,
                        })}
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
                        aria-label={t("settings.model.deleteAccountAria", {
                          label: a.label,
                        })}
                        title={t("settings.model.deleteAccountAria", {
                          label: a.label,
                        })}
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
              {t("settings.model.addAccount")}
            </Button>
          </>
        )}
        {view === "delete" && removal && (
          <section
            className="model-account-removal"
            aria-label={t("settings.model.deleteConfirmAria")}
          >
            <p>
              {t("settings.model.deleteConfirmPrefix")}
              <strong>{removal.label}</strong>
              {t("settings.model.deleteConfirmSuffix")}
            </p>
            <p>{t("settings.model.deleteConfirmDetail")}</p>
            <p className="muted">{t("settings.model.deleteConfirmNote")}</p>
            <div className="dialog-actions">
              <Button
                ref={deleteCancel}
                variant="secondary"
                className="secondary-action"
                disabled={busy}
                onClick={cancelRemoval}
              >
                {t("settings.model.cancel")}
              </Button>
              <Button
                variant="destructive"
                className="primary danger"
                disabled={busy}
                onClick={() => void removeAccount()}
              >
                {busy
                  ? t("settings.model.deleting")
                  : t("settings.model.deleteConfirmButton")}
              </Button>
            </div>
          </section>
        )}
        {snapshot && view === "add" && !login && (
          <div className="model-add-panel">
            {!embedded && modeSwitcher}
            {mode === "oauth" ? (
              <section className="model-add-oauth-section">
                <p className="model-add-intro">{t("settings.model.oauthHint")}</p>
                {snapshot.servicesUnavailable && (
                  <FieldError className="flex flex-wrap items-center gap-2">
                    {t("settings.model.servicesUnavailable")}
                    <Button
                      variant="secondary"
                      size="sm"
                      className="secondary-action"
                      disabled={busy}
                      onClick={() => void run(load, true, false)}
                    >
                      {t("settings.model.retry")}
                    </Button>
                  </FieldError>
                )}
                {!snapshot.servicesUnavailable && !snapshot.services.length && (
                  <p className="muted">{t("settings.model.noOauthServices")}</p>
                )}
                <div
                  className="model-service-list"
                  role="group"
                  aria-label={t("settings.model.connectableAccountsAria")}
                >
                  {snapshot.services.map((s) => (
                    <Button
                      unstyled
                      key={s.id}
                      className="model-service-button"
                      aria-label={t("settings.model.serviceButtonAria", {
                        label: s.label,
                        experimental: s.experimental
                          ? t("settings.model.experimentalSuffix")
                          : "",
                      })}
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
                      <ModelProviderGlyph id={s.id} label={s.label} />
                      <span className="model-service-copy">
                        <span className="model-service-name">
                          <span className="model-service-title">{s.label}</span>
                          {s.experimental && (
                            <Badge variant="outline" className="model-service-exp">
                              {t("settings.model.experimentalBadge")}
                            </Badge>
                          )}
                        </span>
                        <small className="model-service-sub">
                          {modelServiceSubtitle(s.id, s.label, locale)}
                        </small>
                      </span>
                      <span className="model-service-action">
                        <span className="model-service-action-text">
                          {connectingService === s.id
                            ? t("settings.model.connecting")
                            : t("settings.model.signInAndConnect")}
                        </span>
                        <ArrowUpRight size={13} aria-hidden="true" />
                      </span>
                    </Button>
                  ))}
                </div>
              </section>
            ) : (
              <form
                className="model-api-form model-api-card"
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
                      setNotice(t("settings.model.notice.apiSaved"));
                      changed();
                      await load(signal);
                    }
                  });
                }}
              >
                <div className="model-api-grid">
                  <Field>
                    {t("settings.model.api.name")}
                    <Input
                      value={api.label}
                      required
                      maxLength={100}
                      disabled={busy}
                      placeholder={t("settings.model.api.namePlaceholder")}
                      onChange={(e) => setApi({ ...api, label: e.target.value })}
                    />
                  </Field>
                  <Field>
                    {t("settings.model.api.protocol")}
                    <Select
                      aria-label={t("settings.model.api.protocol")}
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
                </div>
                <Field>
                  {t("settings.model.api.baseUrl")}
                  <Input
                    type="url"
                    value={api.baseUrl}
                    required
                    disabled={busy}
                    placeholder={t("settings.model.api.baseUrlPlaceholder")}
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
                    autoComplete="new-password"
                    spellCheck={false}
                    disabled={busy}
                    onChange={(e) => {
                      setApi({ ...api, apiKey: e.target.value });
                      setDiscovered([]);
                    }}
                  />
                </Field>
                <Field>
                  {t("settings.model.api.model")}
                  <Input
                    value={api.model}
                    required
                    list="model-settings-discovered"
                    disabled={busy}
                    placeholder={t("settings.model.api.modelPlaceholder")}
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
                        label={t("settings.model.api.filterDiscoveredLabel")}
                        clearLabel={t("settings.model.clearFilter")}
                        placeholder={t(
                          "settings.model.api.filterDiscoveredPlaceholder",
                        )}
                        value={discoveredFilter}
                        disabled={busy}
                        onChange={setDiscoveredFilter}
                      />
                    )}
                    <div
                      className="model-discovered-list"
                      role="group"
                      aria-label={t("settings.model.api.discoveredListAria")}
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
                <small className="model-api-security-note">
                  <Lock size={12} aria-hidden="true" />
                  <span>{t("settings.model.api.securityNote")}</span>
                </small>
                <div className="dialog-actions model-api-actions">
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
                                ? t("settings.model.api.discoveredCount", {
                                    count: result.models.length,
                                  })
                                : t("settings.model.api.discoveredEmpty"),
                            );
                          }
                        },
                        true,
                        false,
                      )
                    }
                  >
                    {t("settings.model.api.discover")}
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
                    {busy
                      ? t("settings.model.api.processing")
                      : t("settings.model.api.saveConnection")}
                  </Button>
                </div>
              </form>
            )}
          </div>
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
                      ? t("settings.model.connection.keyUpdated")
                      : t("settings.model.connection.endpointSaved"),
                  );
                  changed();
                  return true;
                }))
              }
            />
          ) : (
            <>
              <p className="muted">
                {busy
                  ? t("settings.model.connection.loading")
                  : t("settings.model.connection.loadFailed")}
              </p>
              <Button
                variant="secondary"
                className="secondary-action"
                disabled={busy}
                onClick={() => void readConnection(account.id)}
              >
                {t("settings.model.connection.reload")}
              </Button>
            </>
          ))}
        {login && (
          <section
            className="model-login"
            aria-label={t("settings.model.login.aria")}
          >
            <h3>{t("settings.model.login.heading")}</h3>
            <p className="muted">
              {login.userCode
                ? t("settings.model.login.hintUserCode")
                : login.manualResponse && isRemoteHost
                  ? t("settings.model.login.hintRemoteManual")
                  : t("settings.model.login.hintDefault")}
            </p>
            {login.userCode && (
              <p className="flex flex-wrap items-center gap-2">
                <span>
                  {t("settings.model.login.codeLabel")}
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
                        setError(t("settings.model.login.copyError"));
                      });
                  }}
                >
                  {copiedCode ? (
                    <Check size={14} aria-hidden="true" />
                  ) : (
                    <Copy size={14} aria-hidden="true" />
                  )}
                  {copiedCode
                    ? t("settings.model.login.copied")
                    : t("settings.model.login.copyCode")}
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
                {t("settings.model.login.cancel")}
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
                  {t("settings.model.login.continueCheck")}
                </Button>
              )}
              <Button
                variant="primary"
                className="primary"
                disabled={busy}
                onClick={() => void openAuthorization(login)}
              >
                {t("settings.model.login.goAuthorize")}
              </Button>
            </div>
            {login.manualResponse && (
              <details open={isRemoteHost}>
                <summary>
                  {isRemoteHost
                    ? t("settings.model.login.manualSummaryRemote")
                    : t("settings.model.login.manualSummaryLocal")}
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
                    {t("settings.model.login.authResult")}
                    <Input
                      type="password"
                      autoComplete="off"
                      value={callback}
                      disabled={busy}
                      placeholder={t(
                        "settings.model.login.authResultPlaceholder",
                      )}
                      onChange={(e) => setCallback(e.target.value)}
                    />
                  </Field>
                  <Button
                    type="submit"
                    variant="primary"
                    className="primary"
                    disabled={busy || !callback.trim()}
                  >
                    {t("settings.model.login.complete")}
                  </Button>
                </form>
              </details>
            )}
          </section>
        )}
        {snapshot && view === "models" && account && (() => {
          const filteredAccountModels = account.models.filter((m) => {
            const q = accountModelFilter.trim().toLocaleLowerCase();
            return !q || m.id.toLocaleLowerCase().includes(q);
          });
          return (
          <section
            className="model-picker-subpage"
            aria-label={t("settings.model.accountModels.aria")}
          >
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
                    if (result.kind === "saved") {
                      if (result.warning) {
                        setNotice(result.warning, "warning");
                      } else {
                        setNotice(t("settings.model.accountModels.updated"));
                      }
                    }
                  })
                }
              >
                <RefreshCw size={14} aria-hidden="true" />
                {t("settings.model.accountModels.refreshAndTest")}
              </Button>
            </div>
            <div className="model-picker-intro">
              <p className="muted">{t("settings.model.accountModels.desc")}</p>
              <small className="muted">
                {t("settings.model.accountModels.note")}
              </small>
            </div>
            {!account.models.length && (
              <p>{t("settings.model.accountModels.empty")}</p>
            )}
            {account.models.length > 8 && (
              <CollectionSearch
                type="search"
                className="w-full"
                label={t("settings.model.accountModels.filterLabel")}
                clearLabel={t("settings.model.clearFilter")}
                placeholder={t(
                  "settings.model.accountModels.filterPlaceholder",
                )}
                value={accountModelFilter}
                disabled={busy}
                onChange={setAccountModelFilter}
              />
            )}
            {account.models.length > 0 && (
              <div className="model-enabled-list">
                {filteredAccountModels.length === 0 ? (
                  <p className="model-enabled-list-empty">
                    {t("settings.model.accountModels.noMatch")}
                  </p>
                ) : (
                  filteredAccountModels.map((m) => {
                    const isChecked = selected.includes(m.id);
                    return (
                      <label
                        key={m.id}
                        className={`model-choice-row${isChecked ? " is-selected" : ""}`}
                      >
                        <Checkbox
                          disabled={busy}
                          checked={isChecked}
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
                    );
                  })
                )}
              </div>
            )}
            <div className="model-picker-footer">
              <span className="model-picker-selection-count">
                {t("settings.model.accountModels.selectedSummary", {
                  selected: selected.length,
                  total: account.models.length,
                })}
              </span>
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
                    setNotice(t("settings.model.accountModels.savedNotice"));
                    setView("main");
                    changed();
                    await load(signal);
                  })
                }
              >
                {t("settings.model.accountModels.save")}
              </Button>
            </div>
          </section>
          );
        })()}
      </div>
    </>
  );
}
