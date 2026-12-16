import { useEffect, useState } from "react";
import { ExternalLink, KeyRound } from "lucide-react";
import { applicationCall } from "../../application-transport.js";
import { Badge, Button, Field, Input } from "../../components/ui/index.js";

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
        err instanceof Error && err.message ? err.message : "发起授权失败，请检查地址后重试。",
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
      setNote("账号已连接");
    } catch (err) {
      setErrorText(
        err instanceof Error && err.message ? err.message : "完成授权失败，请重试。",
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
      aria-label="账号授权"
    >
      <div className="cognitive-app-manager-action-row">
        <h4>账号授权</h4>
        <Badge variant={status?.connected ? "success" : "default"}>
          <KeyRound size={12} aria-hidden="true" />
          <span>{status?.connected ? "已连接" : "未连接"}</span>
        </Badge>
      </div>
      {status?.connected && (
        <p className="cognitive-app-manager-hint">
          当前账号标识：{status.clientId}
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
            {status?.connected ? "重新授权" : "连接账号"}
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
            授权地址
            <Input
              value={authorizeEndpoint}
              placeholder="https://example.com/oauth/authorize"
              disabled={disabled || busy !== null}
              onChange={(e) => setAuthorizeEndpoint(e.target.value)}
            />
          </Field>
          <Field>
            令牌地址
            <Input
              value={tokenEndpoint}
              placeholder="https://example.com/oauth/token"
              disabled={disabled || busy !== null}
              onChange={(e) => setTokenEndpoint(e.target.value)}
            />
          </Field>
          <Field>
            客户端标识
            <Input
              value={clientId}
              placeholder="输入客户端标识"
              disabled={disabled || busy !== null}
              onChange={(e) => setClientId(e.target.value)}
            />
          </Field>
          <Field>
            权限范围
            <Input
              value={scope}
              placeholder="可选，多个范围用空格分隔"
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
              <span>{busy === "start" ? "正在打开…" : "前往授权"}</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy !== null}
              onClick={() => setConfiguring(false)}
            >
              取消
            </Button>
          </div>
        </div>
      )}
      {pendingSession && (
        <div className="trust-tier-controls">
          <p className="cognitive-app-manager-hint">
            已在浏览器打开授权页面，确认后点击下方完成连接。
          </p>
          <Field>
            回调地址或授权码
            <Input
              value={callbackInput}
              placeholder="自动接收回调时可留空"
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
              {busy === "complete" ? "连接中…" : "完成连接"}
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
              取消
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
