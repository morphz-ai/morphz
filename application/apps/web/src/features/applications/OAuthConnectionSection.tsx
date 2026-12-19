import { useEffect, useState } from "react";
import { ExternalLink, KeyRound } from "lucide-react";
import { applicationCall } from "../../application-transport.js";
import { Badge, Button, Field, Input } from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";

type OAuthStatusDto =
  | { readonly connected: false }
  | {
      readonly connected: true;
      readonly clientId: string;
      readonly tokenType: string;
      readonly scope: string | null;
      readonly expiresIn: number | null;
      readonly connectedAt: string;
    };

type StartedOAuthDto = Readonly<{
  sessionId: string;
  authorizeUrl: string;
  redirectUri: string;
  expiresAt: string;
}>;

/** On-demand foreground OAuth2 PKCE connection setup for a cognitive app. */
export function OAuthConnectionSection({
  appId,
  csrfToken,
  disabled,
}: {
  appId: string;
  csrfToken: string;
  disabled: boolean;
}) {
  useLocale();
  const [status, setStatus] = useState<OAuthStatusDto | null>(null);
  const [configuring, setConfiguring] = useState(false);
  const [authorizeEndpoint, setAuthorizeEndpoint] = useState("");
  const [tokenEndpoint, setTokenEndpoint] = useState("");
  const [clientId, setClientId] = useState("");
  const [scope, setScope] = useState("");
  const [pendingSession, setPendingSession] = useState<StartedOAuthDto | null>(null);
  const [callbackInput, setCallbackInput] = useState("");
  const [busy, setBusy] = useState<"load" | "start" | "complete" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setStatus(null);
    setConfiguring(false);
    setPendingSession(null);
    setCallbackInput("");
    setNote(null);
    setErrorText(null);
    setBusy("load");
    void applicationCall(
      "cognitive-app-sdk.oauth.status",
      { appId },
      { identityGeneration: csrfToken, signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted) {
          setStatus(res as OAuthStatusDto);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setStatus({ connected: false });
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(null);
      });
    return () => controller.abort();
  }, [appId, csrfToken]);

  async function startAuthorization() {
    setBusy("start");
    setErrorText(null);
    setNote(null);
    try {
      const started = (await applicationCall(
        "cognitive-app-sdk.oauth.start",
        {
          appId,
          authorizeEndpoint: authorizeEndpoint.trim(),
          tokenEndpoint: tokenEndpoint.trim(),
          clientId: clientId.trim(),
          ...(scope.trim() ? { scope: scope.trim() } : {}),
        },
        { identityGeneration: csrfToken, signal: AbortSignal.timeout(10000) },
      )) as StartedOAuthDto;
      setPendingSession(started);
      if (window.morphzDesktop?.openExternal) {
        await window.morphzDesktop.openExternal(started.authorizeUrl);
      } else {
        window.open(started.authorizeUrl, "_blank", "noopener,noreferrer");
      }
    } catch (err) {
      setErrorText(
        err instanceof Error && err.message
          ? err.message
          : t("applications.oauth.startError"),
      );
    } finally {
      setBusy(null);
    }
  }

  async function completeAuthorization() {
    if (!pendingSession) return;
    setBusy("complete");
    setErrorText(null);
    setNote(null);
    try {
      const summary = (await applicationCall(
        "cognitive-app-sdk.oauth.complete",
        {
          appId,
          sessionId: pendingSession.sessionId,
          ...(callbackInput.trim() ? { callbackInput: callbackInput.trim() } : {}),
        },
        { identityGeneration: csrfToken, signal: AbortSignal.timeout(15000) },
      )) as { clientId: string; tokenType: string; scope: string | null; expiresIn: number | null; connectedAt: string };
      setStatus({
        connected: true,
        ...summary,
      });
      setPendingSession(null);
      setConfiguring(false);
      setCallbackInput("");
      setNote(t("applications.oauth.connectedNotice"));
    } catch (err) {
      setErrorText(
        err instanceof Error && err.message
          ? err.message
          : t("applications.oauth.completeError"),
      );
    } finally {
      setBusy(null);
    }
  }

  const canStart =
    !disabled &&
    busy === null &&
    Boolean(authorizeEndpoint.trim() && tokenEndpoint.trim() && clientId.trim());

  return (
    <section
      className="cognitive-app-manager-section"
      aria-label={t("applications.oauth.sectionTitle")}
    >
      <div className="cognitive-app-manager-action-row">
        <h4>{t("applications.oauth.sectionTitle")}</h4>
        <Badge variant={status?.connected ? "success" : "default"}>
          <KeyRound size={12} aria-hidden="true" />
          <span>
            {status?.connected
              ? t("applications.oauth.status.connected")
              : t("applications.oauth.status.disconnected")}
          </span>
        </Badge>
      </div>
      {status?.connected && (
        <p className="cognitive-app-manager-hint">
          {t("applications.oauth.currentClientId", {
            clientId: status.clientId,
          })}
        </p>
      )}
      {!configuring && !pendingSession && (
        <div className="trust-tier-actions">
          <Button
            variant="secondary"
            size="sm"
            disabled={disabled || busy === "load"}
            onClick={() => {
              setConfiguring(true);
              setErrorText(null);
              setNote(null);
            }}
          >
            {status?.connected
              ? t("applications.oauth.reauthorize")
              : t("applications.oauth.connectAccount")}
          </Button>
          {note && (
            <span className="cognitive-app-manager-hint" role="status">
              {note}
            </span>
          )}
        </div>
      )}
      {configuring && !pendingSession && (
        <div className="trust-tier-controls">
          <Field>
            {t("applications.oauth.authorizeEndpoint")}
            <Input
              value={authorizeEndpoint}
              placeholder="https://example.com/oauth/authorize"
              disabled={disabled || busy !== null}
              onChange={(e) => setAuthorizeEndpoint(e.target.value)}
            />
          </Field>
          <Field>
            {t("applications.oauth.tokenEndpoint")}
            <Input
              value={tokenEndpoint}
              placeholder="https://example.com/oauth/token"
              disabled={disabled || busy !== null}
              onChange={(e) => setTokenEndpoint(e.target.value)}
            />
          </Field>
          <Field>
            {t("applications.oauth.clientId")}
            <Input
              value={clientId}
              placeholder={t("applications.oauth.clientIdPlaceholder")}
              disabled={disabled || busy !== null}
              onChange={(e) => setClientId(e.target.value)}
            />
          </Field>
          <Field>
            {t("applications.oauth.scope")}
            <Input
              value={scope}
              placeholder={t("applications.oauth.scopePlaceholder")}
              disabled={disabled || busy !== null}
              onChange={(e) => setScope(e.target.value)}
            />
          </Field>
          <div className="trust-tier-actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={!canStart}
              onClick={() => void startAuthorization()}
            >
              <ExternalLink size={13} aria-hidden="true" />
              <span>
                {busy === "start"
                  ? t("applications.oauth.opening")
                  : t("applications.oauth.goAuthorize")}
              </span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy !== null}
              onClick={() => setConfiguring(false)}
            >
              {t("applications.common.cancel")}
            </Button>
          </div>
        </div>
      )}
      {pendingSession && (
        <div className="trust-tier-controls">
          <p className="cognitive-app-manager-hint">
            {t("applications.oauth.pendingHint")}
          </p>
          <Field>
            {t("applications.oauth.callbackLabel")}
            <Input
              value={callbackInput}
              placeholder={t("applications.oauth.callbackPlaceholder")}
              disabled={disabled || busy !== null}
              onChange={(e) => setCallbackInput(e.target.value)}
            />
          </Field>
          <div className="trust-tier-actions">
            <Button
              variant="primary"
              size="sm"
              disabled={disabled || busy !== null}
              onClick={() => void completeAuthorization()}
            >
              {busy === "complete"
                ? t("applications.oauth.connecting")
                : t("applications.oauth.completeConnection")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy !== null}
              onClick={() => {
                setPendingSession(null);
                setCallbackInput("");
              }}
            >
              {t("applications.common.cancel")}
            </Button>
          </div>
        </div>
      )}
      {errorText && (
        <p className="cognitive-app-manager-hint" role="alert">
          {errorText}
        </p>
      )}
    </section>
  );
}
