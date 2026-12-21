import { useEffect, useRef, useState } from "react";
import { Check, Cloud, Copy, ExternalLink } from "lucide-react";
import { BrandMark } from "./BrandMark.js";
import { formatCloudAccountLabel } from "./cloud-account-label.js";
import { copyText } from "./clipboard-text.js";
import type { DesktopCloudState } from "./desktop.js";
import { writeDesktopCloudModeHint } from "./StartupButterflyStage.js";
import { clearStartupScopeHint } from "./startup-preload-hint.js";
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  Input,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

function friendlyError(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message) {
    if (cause.message.includes("No handler registered for 'cloud:")) {
      return t("common.cloudLogin.desktopMainOutdated");
    }
    return cause.message;
  }
  return fallback;
}

export function CloudLoginDialog({
  open,
  state,
  onClose,
}: {
  open: boolean;
  state: DesktopCloudState | null;
  onClose: () => void;
}) {
  useLocale();
  const cloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  const primaryButtonRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [inviteCode, setInviteCode] = useState("");
  const [providers, setProviders] = useState<Array<{ id: string; label: string }>>([
    { id: "github", label: "GitHub" },
  ]);
  const [emailOtpEnabled, setEmailOtpEnabled] = useState(false);

  const hasSession = Boolean(state?.hasSession);
  const inviteRequired = hasSession && Boolean(state?.account?.inviteRequired);
  const loginFlow = state?.loginFlow ?? null;
  const displayError = actionError || state?.error || "";

  useEffect(() => {
    if (!open) {
      setActionError("");
      setCopiedUrl(false);
      setInviteCode("");
      return;
    }
    if (hasSession && !inviteRequired) {
      onClose();
      return;
    }
    let cancelled = false;
    if (cloudBridge?.loginProviders) {
      void cloudBridge
        .loginProviders()
        .then((res) => {
          if (cancelled || !res) return;
          if (Array.isArray(res.providers) && res.providers.length > 0) {
            setProviders(res.providers.map((p) => ({ id: p.id, label: p.label })));
          }
          setEmailOtpEnabled(Boolean(res.emailOtpEnabled));
        })
        .catch(() => {
          // Keep legacy GitHub fallback when provider discovery is unavailable.
        });
    }
    return () => {
      cancelled = true;
    };
  }, [open, hasSession, inviteRequired, onClose, cloudBridge]);

  function providerLabel(id: string): string {
    switch (id) {
      case "github":
        return t("common.cloudLogin.signInWithGithub");
      case "google":
        return t("common.cloudLogin.signInWithGoogle");
      case "wechat_web":
        return t("common.cloudLogin.signInWithWechat");
      case "x":
        return t("common.cloudLogin.signInWithX");
      case "facebook":
        return t("common.cloudLogin.signInWithFacebook");
      case "email":
        return t("common.cloudLogin.signInWithEmail");
      default:
        return t("common.cloudLogin.signInWithGithub");
    }
  }

  async function runAction(
    action: () => Promise<unknown>,
    fallbackError: string,
  ) {
    setBusy(true);
    setActionError("");
    try {
      await action();
    } catch (cause) {
      setActionError(friendlyError(cause, fallbackError));
    } finally {
      setBusy(false);
    }
  }

  async function copyAuthorizeUrl(url: string) {
    setActionError("");
    try {
      await copyText(url);
      setCopiedUrl(true);
    } catch {
      setActionError(t("common.cloudLogin.copyFailed"));
    }
  }

  return (
    <Dialog
      open={open}
      size="sm"
      aria-label={t("common.cloudLogin.dialogAriaLabel")}
      className="cloud-login-dialog"
      lightDismiss={!busy}
      busy={busy}
      initialFocus={loginFlow || inviteRequired ? closeButtonRef : primaryButtonRef}
      onClose={onClose}
    >
      <DialogHeader className="justify-between">
        <DialogTitle>{t("common.cloudLogin.title")}</DialogTitle>
        <DialogClose
          ref={closeButtonRef}
          aria-label={t("common.cloudLogin.closeDialog")}
          disabled={busy}
          onClick={onClose}
        />
      </DialogHeader>

      {loginFlow ? (
        <DialogBody className="flex flex-col gap-3">
          <div className="cloud-login-brand">
            <div className="cloud-login-emblem" aria-hidden="true">
              <BrandMark />
            </div>
            <div>
              <h3 className="text-[15px] font-semibold leading-6 text-ink m-0">
                {t("common.cloudLogin.waitingBrowserTitle")}
              </h3>
              <p className="text-[12px] leading-5 text-muted-foreground m-0 mt-0.5">
                {t("common.cloudLogin.waitingBrowserDesc")}
              </p>
            </div>
          </div>

          {loginFlow.userCode && (
            <div className="cloud-login-code-box">
              <span className="text-[12px] text-muted-foreground">
                {t("common.cloudLogin.confirmationCode")}
              </span>
              <code className="cloud-login-code">{loginFlow.userCode}</code>
            </div>
          )}

          {displayError && <FieldError>{displayError}</FieldError>}

          <div className="dialog-actions mt-1">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="flex-1 justify-center"
              disabled={busy}
              onClick={() =>
                void runAction(async () => {
                  const openExternal = window.morphzDesktop?.openExternal;
                  if (!openExternal) {
                    throw new Error(
                      t("common.cloudLogin.openExternalUnsupported"),
                    );
                  }
                  await openExternal(loginFlow.authorizeUrl);
                }, t("common.cloudLogin.openUrlFailed"))
              }
            >
              <ExternalLink size={14} aria-hidden="true" />
              {t("common.cloudLogin.reopenBrowser")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void copyAuthorizeUrl(loginFlow.authorizeUrl)}
            >
              {copiedUrl ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              {copiedUrl
                ? t("common.cloudLogin.copied")
                : t("common.cloudLogin.copyLink")}
            </Button>
          </div>
          <DialogFooter className="mt-1 pt-2 border-t border-border justify-end">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy || !cloudBridge}
              onClick={() =>
                void runAction(
                  () => cloudBridge!.cancelLogin(),
                  t("common.cloudLogin.cancelLoginFailed"),
                )
              }
            >
              {t("common.cloudLogin.cancelLogin")}
            </Button>
          </DialogFooter>
        </DialogBody>
      ) : inviteRequired ? (
        <DialogBody className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-medium text-ink">
              {formatCloudAccountLabel(state?.account)}
            </span>
            <Badge variant="outline">
              {t("common.cloudLogin.pendingActivation")}
            </Badge>
          </div>
          <p className="text-[12px] leading-5 text-muted-foreground m-0">
            {t("common.cloudLogin.inviteDesc")}
          </p>
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!cloudBridge || !inviteCode.trim()) return;
              void runAction(async () => {
                clearStartupScopeHint();
                writeDesktopCloudModeHint("cloud");
                await cloudBridge.redeemInvite(
                  inviteCode.trim(),
                  state?.activeAccountId ?? undefined,
                );
              }, t("common.cloudLogin.inviteFailed"));
            }}
          >
            <Field>
              {t("common.cloudLogin.inviteCode")}
              <Input
                aria-label={t("common.cloudLogin.inviteCode")}
                value={inviteCode}
                onChange={(event) => setInviteCode(event.target.value)}
                placeholder="MZ-XXXX-XXXX"
                disabled={busy}
                className="font-mono uppercase"
                autoFocus
              />
            </Field>
            {displayError && <FieldError>{displayError}</FieldError>}
            <DialogFooter>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={onClose}
              >
                {t("common.cloudLogin.later")}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={busy || !inviteCode.trim() || !cloudBridge}
              >
                {busy
                  ? t("common.cloudLogin.activating")
                  : t("common.cloudLogin.activateAndEnter")}
              </Button>
            </DialogFooter>
          </form>
        </DialogBody>
      ) : (
        <DialogBody className="flex flex-col gap-4">
          <div className="cloud-login-brand">
            <div className="cloud-login-emblem" aria-hidden="true">
              <BrandMark />
            </div>
            <div>
              <h3 className="text-[15px] font-semibold leading-6 text-ink m-0">
                {t("common.cloudLogin.cloudTitle")}
              </h3>
              <p className="text-[12px] leading-5 text-muted-foreground m-0 mt-0.5">
                {t("common.cloudLogin.cloudDesc")}
              </p>
            </div>
          </div>

          {displayError && <FieldError>{displayError}</FieldError>}

          {(providers.length > 1 || emailOtpEnabled) ? (
            <div className="flex flex-col gap-2">
              {emailOtpEnabled && (
                <Button
                  ref={primaryButtonRef}
                  type="button"
                  variant="primary"
                  size="sm"
                  className="w-full justify-center"
                  disabled={busy || !cloudBridge}
                  onClick={() =>
                    void runAction(async () => {
                      clearStartupScopeHint();
                      writeDesktopCloudModeHint("cloud");
                      await cloudBridge!.startLogin({ provider: "email" });
                    }, t("common.cloudLogin.startLoginFailed"))
                  }
                >
                  {providerLabel("email")}
                </Button>
              )}
              {providers.map((item, idx) => (
                <Button
                  key={item.id}
                  ref={!emailOtpEnabled && idx === 0 ? primaryButtonRef : undefined}
                  type="button"
                  variant={!emailOtpEnabled && idx === 0 ? "primary" : "secondary"}
                  size="sm"
                  className="w-full justify-center"
                  disabled={busy || !cloudBridge}
                  onClick={() =>
                    void runAction(async () => {
                      clearStartupScopeHint();
                      writeDesktopCloudModeHint("cloud");
                      await cloudBridge!.startLogin(
                        item.id === "github" ? undefined : { provider: item.id },
                      );
                    }, t("common.cloudLogin.startLoginFailed"))
                  }
                >
                  <Cloud size={14} aria-hidden="true" />
                  {providerLabel(item.id)}
                </Button>
              ))}
              <DialogFooter className="pt-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={onClose}
                >
                  {t("common.cloudLogin.cancel")}
                </Button>
              </DialogFooter>
            </div>
          ) : (
            <DialogFooter className="pt-1">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={onClose}
              >
                {t("common.cloudLogin.cancel")}
              </Button>
              <Button
                ref={primaryButtonRef}
                type="button"
                variant="primary"
                size="sm"
                disabled={busy || !cloudBridge}
                onClick={() =>
                  void runAction(async () => {
                    clearStartupScopeHint();
                    writeDesktopCloudModeHint("cloud");
                    await cloudBridge!.startLogin();
                  }, t("common.cloudLogin.startLoginFailed"))
                }
              >
                <Cloud size={14} aria-hidden="true" />
                {t("common.cloudLogin.signInWithGithub")}
              </Button>
            </DialogFooter>
          )}
        </DialogBody>
      )}
    </Dialog>
  );
}
