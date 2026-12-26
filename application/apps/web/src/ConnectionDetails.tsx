import { useEffect, useRef, useState } from "react";
import { ExternalLink, RefreshCw, Settings2 } from "lucide-react";
import { ModelSettings } from "./ModelSettings.js";
import type { WorkspaceClient } from "./client.js";
import { RequestError } from "./client.js";
import type { ConnectionDetails as Details } from "../../../packages/core/src/connection.js";
import {
  Badge,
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
import { t, useLocale } from "./i18n/index.js";
import { intlLocale } from "./i18n/format.js";
import { SettingsInlineBanner } from "./features/settings/SettingsPrimitives.js";
import { classifyConnectionNetworkError } from "./connection-error-diagnosis.js";
export function ConnectionDetails({
  client,
  onClose,
}: {
  client: WorkspaceClient;
  onClose: () => void;
}) {
  useLocale();
  const closeButton = useRef<HTMLButtonElement>(null);
  const [modelBusy, setModelBusy] = useState(false);
  const [models, setModels] = useState(false);
  return (
    <Dialog
      className="connection-dialog"
      aria-label={
        models
          ? t("settings.connection.dialogModels")
          : t("settings.connection.dialogDetails")
      }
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
  onDetailsChange,
}: {
  client: WorkspaceClient;
  onClose: () => void;
  closeButton: React.RefObject<HTMLButtonElement | null>;
  onModels: () => void;
  onBusy: (busy: boolean) => void;
  embedded?: boolean;
  developerMode?: boolean;
  onDeveloperModeChange?: (enabled: boolean) => void;
  onDetailsChange?: (details: Details | null) => void;
}) {
  useLocale();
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
  const onDetailsChangeRef = useRef(onDetailsChange);
  onDetailsChangeRef.current = onDetailsChange;
  useEffect(() => {
    onDetailsChangeRef.current?.(details);
  }, [details]);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [browserOnline, setBrowserOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine !== false,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncOnline = () =>
      setBrowserOnline(
        typeof navigator === "undefined" ? true : navigator.onLine !== false,
      );
    window.addEventListener("online", syncOnline);
    window.addEventListener("offline", syncOnline);
    return () => {
      window.removeEventListener("online", syncOnline);
      window.removeEventListener("offline", syncOnline);
    };
  }, []);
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
        if (e instanceof RequestError && e.status === 404) {
          setError(t("settings.connection.error.unsupported"));
        } else {
          const diagnosis = classifyConnectionNetworkError({
            error: e,
            errorMessage: latest.current.error,
            navigatorOnLine:
              typeof navigator === "undefined"
                ? browserOnline
                : navigator.onLine !== false,
            isHttpRequestError: e instanceof RequestError,
          });
          setError(
            diagnosis === "browser-offline"
              ? t("settings.connection.error.browserOffline")
              : diagnosis === "network-unreachable"
                ? t("settings.connection.error.networkUnreachable")
                : t("settings.connection.error.checkFailed"),
          );
        }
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
        setError(
          e instanceof Error
            ? e.message
            : t("settings.connection.error.saveFailed"),
        );
    } finally {
      if (request.current === pending) {
        request.current = null;
        if (!pending.signal.aborted) setBusy(false);
      }
    }
  }
  const serviceLabel = details
    ? {
        "not-configured": t("settings.connection.state.notConfigured"),
        connected: t("settings.connection.state.connected"),
        unreachable: t("settings.connection.state.unreachable"),
        "authentication-required": t("settings.connection.state.authRequired"),
        error: t("settings.connection.state.error"),
      }[details.state]
    : busy
      ? t("settings.connection.state.checking")
      : t("settings.connection.state.pending");
  const modelLabel =
    details?.modelState === "configured"
      ? details.model
      : details?.modelState === "not-configured"
        ? t("settings.connection.model.notConfigured")
        : t("settings.connection.state.pending");
  const startEditing = () => {
    setEndpoint(details?.endpoint ?? "");
    setError("");
    setEditing(true);
  };
  const setupLabel =
    details?.state === "not-configured"
      ? t("settings.connection.setup.connect")
      : details?.state === "authentication-required"
        ? t("settings.connection.setup.updateToken")
        : t("settings.connection.setup.settings");
  const failure = details?.lastReadFailure;
  const readNames = {
    status: t("settings.connection.read.status"),
    "session-events": t("settings.connection.read.sessionEvents"),
    "conversation-history": t("settings.connection.read.conversationHistory"),
    "activity-current": t("settings.connection.read.activityCurrent"),
    "activity-history": t("settings.connection.read.activityHistory"),
    "activity-projection": t("settings.connection.read.activityProjection"),
  };
  const readPaths = {
    status: "GET /api/admin/status",
    "session-events": t("settings.connection.readPath.sessionEvents"),
    "conversation-history": t(
      "settings.connection.readPath.conversationHistory",
    ),
    "activity-current": t("settings.connection.readPath.activityCurrent"),
    "activity-history": t("settings.connection.readPath.activityHistory"),
    "activity-projection": t("settings.connection.readPath.activityProjection"),
  };
  const offlineDiagnosis = !client.online
    ? classifyConnectionNetworkError({
        errorMessage: client.error,
        navigatorOnLine: browserOnline,
        isHttpRequestError: Boolean(client.errorCode),
      })
    : "other";
  const offlineNoticeText =
    offlineDiagnosis === "browser-offline"
      ? t("settings.connection.offlineBrowserNotice")
      : offlineDiagnosis === "network-unreachable"
        ? t("settings.connection.offlineNetworkNotice")
        : t("settings.connection.offlineNotice");
  const serviceBadgeVariant = !client.online
    ? "warning"
    : details?.state === "connected"
      ? "success"
      : details?.state === "unreachable" ||
          details?.state === "error" ||
          details?.state === "authentication-required"
        ? "warning"
        : "outline";
  const checkActionButton = (
    <Button
      ref={checkButton}
      variant="secondary"
      size="sm"
      className={embedded ? undefined : "secondary-action"}
      disabled={busy}
      onClick={() => void check()}
    >
      <RefreshCw size={14} aria-hidden="true" />
      {busy
        ? t("settings.connection.state.checking")
        : !client.online
          ? t("settings.connection.action.reconnect")
          : t("settings.connection.action.check")}
    </Button>
  );
  const headerContent = (
    <>
      {embedded ? (
        <div className="settings-connection-embedded-bar">
          <span className="muted text-[12px]">
            {details?.checkedAt && !busy
              ? `${t("settings.connection.lastChecked")} ${new Date(
                  details.checkedAt,
                ).toLocaleTimeString(intlLocale(), {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                })}`
              : ""}
          </span>
          {checkActionButton}
        </div>
      ) : (
        <>
          <DialogTitle>{t("settings.connection.dialogDetails")}</DialogTitle>
          <div className="dialog-actions flex items-center gap-1.5">
            {checkActionButton}
            <DialogClose
              ref={closeButton}
              aria-label={t("settings.connection.closeAria")}
              disabled={busy && editing}
              onClick={onClose}
            />
          </div>
        </>
      )}
    </>
  );
  const bodyContent = (
    <div ref={body} className={`connection-settings${embedded ? " is-embedded" : ""}`}>
      {embedded ? (
        <dl className="settings-connection-facts">
          <div>
            <dt>{t("settings.connection.fact.appData")}</dt>
            <dd>
              <Badge variant={client.online ? "success" : "warning"}>
                {client.online
                  ? t("settings.connection.fact.accessible")
                  : t("settings.connection.fact.inaccessible")}
              </Badge>
            </dd>
          </div>
          <div>
            <dt>{t("settings.connection.fact.agent")}</dt>
            <dd>
              <Badge variant={serviceBadgeVariant}>
                {client.online
                  ? serviceLabel
                  : t("settings.connection.state.pending")}
              </Badge>
            </dd>
          </div>
          <div>
            <dt>{t("settings.connection.fact.currentModel")}</dt>
            <dd title={client.online ? modelLabel : undefined}>
              {client.online ? modelLabel : t("settings.connection.state.pending")}
            </dd>
          </div>
        </dl>
      ) : (
        <dl className="connection-facts">
          <dt>{t("settings.connection.fact.appData")}</dt>
          <dd>
            {client.online
              ? t("settings.connection.fact.accessible")
              : t("settings.connection.fact.inaccessible")}
          </dd>
          <dt>{t("settings.connection.fact.agent")}</dt>
          <dd>
            {client.online
              ? serviceLabel
              : t("settings.connection.state.pending")}
          </dd>
          <dt>{t("settings.connection.fact.currentModel")}</dt>
          <dd>
            {client.online ? modelLabel : t("settings.connection.state.pending")}
          </dd>
        </dl>
      )}
      {!client.online ? (
        embedded ? (
          <SettingsInlineBanner tone="warning">
            {offlineNoticeText}
          </SettingsInlineBanner>
        ) : (
          <p role="status">{offlineNoticeText}</p>
        )
      ) : (
        details?.message &&
        (embedded ? (
          <SettingsInlineBanner
            tone={details.state === "connected" ? "info" : "warning"}
          >
            {details.message}
          </SettingsInlineBanner>
        ) : (
          <p role="status">{details.message}</p>
        ))
      )}
      {client.online &&
        details &&
        !details.configurable &&
        (details.state !== "connected" ||
          ["not-configured", "unavailable"].includes(details.modelState)) && (
          <p className="muted">
            {Boolean(client.boot?.capabilities.cloudWorkspaceProjection)
              ? details.state !== "connected"
                ? t("settings.connection.cloudNotConnected")
                : details.modelState === "not-configured"
                  ? details.modelSettingsAvailable
                    ? t("settings.connection.cloudNoModelActionable")
                    : t("settings.connection.cloudNoModel")
                  : details.modelSettingsAvailable
                    ? t("settings.connection.cloudModelUnavailableActionable")
                    : t("settings.connection.cloudModelUnavailable")
              : t("settings.connection.contactAdmin")}
          </p>
        )}
      {error &&
        (embedded ? (
          <SettingsInlineBanner tone="error">{error}</SettingsInlineBanner>
        ) : (
          <FieldError className="mt-2">{error}</FieldError>
        ))}
      {failure && (
        <details className="connection-read-failure" open>
          <summary>
            {readNames[failure.operation]}
            {failure.code === "TimeoutError"
              ? t("settings.connection.readTimeout")
              : t("settings.connection.readFailed")}
            {failure.recoveredAt ? t("settings.connection.recovered") : ""}
          </summary>
          <dl className="connection-facts">
            <dt>{t("settings.connection.failureAt")}</dt>
            <dd>
              {new Date(failure.at).toLocaleString(intlLocale(), {
                hour12: false,
              })}
            </dd>
            <dt>{t("settings.connection.failureCode")}</dt>
            <dd>
              <code>{failure.code}</code>
              {failure.httpStatus
                ? t("settings.connection.failureHttpStatus", {
                    status: failure.httpStatus,
                  })
                : ""}
            </dd>
            <dt>{t("settings.connection.failurePath")}</dt>
            <dd>
              <code>{readPaths[failure.operation]}</code>
            </dd>
            {failure.code === "TimeoutError" && (
              <>
                <dt>{t("settings.connection.failureTimeout")}</dt>
                <dd>
                  {t("settings.connection.failureTimeoutValue", {
                    seconds: failure.timeoutMs / 1000,
                  })}
                </dd>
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
            {t("settings.connection.endpointLabel")}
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
            {t("settings.connection.tokenLabel")}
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
              {t("settings.connection.cancelSetup")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              className="primary"
              disabled={
                busy || !client.online || !endpoint.trim() || !token.trim()
              }
            >
              {busy
                ? t("settings.connection.verifying")
                : t("settings.connection.verifyAndConnect")}
            </Button>
          </div>
          <small className="muted">{t("settings.connection.tokenHint")}</small>
        </form>
      ) : (() => {
        const showConfigure = Boolean(client.online && details?.configurable);
        const showModels = Boolean(
          client.online &&
            details?.state === "connected" &&
            details.modelSettingsAvailable,
        );
        if (!showConfigure && !showModels) return null;
        return (
          <div className="connection-actions">
            {showConfigure && (
              <Button
                ref={setupButton}
                variant="secondary"
                size={embedded ? "sm" : undefined}
                className={embedded ? undefined : "secondary-action"}
                disabled={busy}
                onClick={startEditing}
              >
                <Settings2 size={14} aria-hidden="true" />
                {setupLabel}
              </Button>
            )}
            {showModels && (
              <Button
                variant="secondary"
                size={embedded ? "sm" : undefined}
                className={embedded ? undefined : "secondary-action"}
                disabled={busy}
                title={t("settings.connection.modelsTitle")}
                onClick={onModels}
              >
                <Settings2 size={14} aria-hidden="true" />
                {t("settings.connection.setModels")}
              </Button>
            )}
          </div>
        );
      })()}
      {(client.error || runtime.error) && (
        <details className="connection-error-detail">
          <summary>{t("settings.connection.errorDetails")}</summary>
          <p>{client.error || runtime.error}</p>
        </details>
      )}
      {embedded ? (
        headerContent
      ) : (
        details?.checkedAt &&
        !busy && (
          <small className="muted connection-checked">
            {t("settings.connection.lastChecked")}{" "}
            {new Date(details.checkedAt).toLocaleTimeString(intlLocale(), {
              hour: "2-digit",
              minute: "2-digit",
              second: "2-digit",
            })}
          </small>
        )
      )}
      {!embedded && onDeveloperModeChange && (() => {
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
                  {t("settings.connection.developerMode")}
                </div>
                <p className="muted text-[12px] m-0 mt-0.5">
                  {t("settings.connection.developerModeDesc")}
                </p>
              </div>
              <Switch
                checked={Boolean(developerMode)}
                onChange={(event) => onDeveloperModeChange(event.target.checked)}
                aria-label={t("settings.connection.developerMode")}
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
                    if (window.morphzDesktop?.openRuntimeDashboard) {
                      void window.morphzDesktop.openRuntimeDashboard();
                    } else if (window.morphzDesktop?.openExternal) {
                      void window.morphzDesktop.openExternal(dashboardUrl);
                    } else {
                      window.open(dashboardUrl, "_blank", "noopener,noreferrer");
                    }
                  }}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  {t("settings.connection.openDashboard")}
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
