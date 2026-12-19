import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  Check,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  RefreshCw,
} from "lucide-react";
import {
  STATIC_CHANNEL_CATALOG,
  type ChannelAccountView,
  type ChannelKind,
  type ChannelLoginSnapshot,
} from "../../../../packages/core/src/channels.js";
import { subscribeChannelEvents } from "../application-transport.js";
import { copyText } from "../clipboard-text.js";
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  Input,
} from "../components/ui/index.js";
import { t, useLocale } from "../i18n/index.js";
import {
  ChannelBrandIcon,
  getChannelUiMeta,
} from "./ChannelBrandIcon.js";
import {
  cancelChannelLogin,
  claimChannelManual,
  fetchChannelCatalog,
  getChannelAccount,
  getChannelLogin,
  regenerateChannelClaimCode,
  startChannelLogin,
  submitChannelVerifyCode,
  type ChannelCatalogResponse,
} from "./channel-client.js";
import { QrCodeSvg } from "./QrCodeSvg.js";

type OnboardingStep = "choose" | "qr" | "credentials" | "claim";

function isActiveLoginStatus(status: ChannelLoginSnapshot["status"] | undefined) {
  return (
    status === "starting" ||
    status === "qr_ready" ||
    status === "scanned" ||
    status === "verify_code_required"
  );
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function ChannelOnboardingDialog({
  open,
  initialChannel,
  initialAccount,
  onClose,
  onAccountCreated,
  onCompleted,
}: {
  open: boolean;
  initialChannel?: ChannelKind;
  initialAccount?: ChannelAccountView | null;
  onClose: () => void;
  onAccountCreated?: (account: ChannelAccountView) => void;
  onCompleted: (account: ChannelAccountView) => void;
}) {
  useLocale();
  const titleId = useId();
  const manualFormId = useId();
  const claimFormId = useId();

  const [step, setStep] = useState<OnboardingStep>("choose");
  const [selectedChannel, setSelectedChannel] = useState<ChannelKind>("wechat");
  const [catalog, setCatalog] = useState<ChannelCatalogResponse | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);

  const [loginSnap, setLoginSnap] = useState<ChannelLoginSnapshot | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [verifyCode, setVerifyCode] = useState("");
  const [verifyBusy, setVerifyBusy] = useState(false);

  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});
  const [manualToggleOpen, setManualToggleOpen] = useState(false);

  const [claimAccount, setClaimAccount] = useState<ChannelAccountView | null>(
    null,
  );
  const [claimCode, setClaimCode] = useState<string | null>(null);
  const [manualPeerId, setManualPeerId] = useState("");
  const [manualClaimOpen, setManualClaimOpen] = useState(false);
  const [claimBusy, setClaimBusy] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [error, setError] = useState("");
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyResetTimerRef.current) {
        clearTimeout(copyResetTimerRef.current);
      }
    };
  }, []);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onAccountCreatedRef = useRef(onAccountCreated);
  onAccountCreatedRef.current = onAccountCreated;
  const onCompletedRef = useRef(onCompleted);
  onCompletedRef.current = onCompleted;
  const stepRef = useRef<OnboardingStep>(step);
  stepRef.current = step;
  const confirmedHandledRef = useRef<string | null>(null);

  const activeLoginRef = useRef<{
    loginId: string;
    status: ChannelLoginSnapshot["status"];
  } | null>(null);

  const cleanupActiveLogin = useCallback(() => {
    const active = activeLoginRef.current;
    activeLoginRef.current = null;
    confirmedHandledRef.current = null;
    if (active && isActiveLoginStatus(active.status)) {
      void cancelChannelLogin(active.loginId).catch(() => {});
    }
  }, []);

  const handleClose = useCallback(() => {
    cleanupActiveLogin();
    onCloseRef.current();
  }, [cleanupActiveLogin]);

  const finishWithAccount = useCallback(
    (account: ChannelAccountView) => {
      cleanupActiveLogin();
      onCompletedRef.current(account);
      onCloseRef.current();
    },
    [cleanupActiveLogin],
  );

  const handleConfirmedLogin = useCallback(
    async (snap: ChannelLoginSnapshot) => {
      activeLoginRef.current = null;
      if (!snap.accountId) return;
      if (confirmedHandledRef.current === snap.loginId) return;
      confirmedHandledRef.current = snap.loginId;
      try {
        const account = await getChannelAccount({ accountId: snap.accountId });
        if (!account) {
          confirmedHandledRef.current = null;
          setError(t("channels.onboarding.errorAccountMissing"));
          return;
        }
        if (account.ownerPeerId && !account.ownerClaimPending) {
          finishWithAccount(account);
          return;
        }
        onAccountCreatedRef.current?.(account);
        setClaimAccount(account);
        setClaimCode(snap.claimCode ?? account.claimCode ?? null);
        setManualPeerId("");
        setManualClaimOpen(false);
        setError("");
        setStep("claim");
      } catch (err) {
        confirmedHandledRef.current = null;
        setError(errorText(err, t("channels.onboarding.errorGetDetails")));
      }
    },
    [finishWithAccount],
  );

  const beginQrFlow = useCallback(
    async (channel: ChannelKind) => {
      cleanupActiveLogin();
      setSelectedChannel(channel);
      setStep("qr");
      setLoginSnap(null);
      setVerifyCode("");
      setError("");
      setLoginBusy(true);
      try {
        const snap = await startChannelLogin({ channel, mode: "qr" });
        activeLoginRef.current = {
          loginId: snap.loginId,
          status: snap.status,
        };
        setLoginSnap(snap);
        if (snap.status === "confirmed") {
          await handleConfirmedLogin(snap);
        } else if (snap.status === "failed" || snap.status === "expired") {
          setError(snap.message || t("channels.onboarding.errorGenerateQr"));
        }
      } catch (err) {
        setError(errorText(err, t("channels.onboarding.errorStartQr")));
      } finally {
        setLoginBusy(false);
      }
    },
    [cleanupActiveLogin, handleConfirmedLogin],
  );

  // Initialize dialog mode when opened
  useEffect(() => {
    if (!open) {
      cleanupActiveLogin();
      return;
    }
    setError("");
    setCredentials({});
    setRevealedKeys({});
    setVerifyCode("");
    setCopiedCode(false);
    setManualToggleOpen(false);
    setManualClaimOpen(false);

    if (initialAccount && !initialAccount.ownerPeerId) {
      setSelectedChannel(initialAccount.channel);
      setClaimAccount(initialAccount);
      setClaimCode(initialAccount.claimCode ?? null);
      setStep("claim");
      return;
    }

    if (initialAccount) {
      const meta = getChannelUiMeta(initialAccount.channel);
      setSelectedChannel(initialAccount.channel);
      if (meta.defaultLoginMode === "qr") {
        void beginQrFlow(initialAccount.channel);
      } else {
        setStep("credentials");
      }
      return;
    }

    if (initialChannel) {
      const meta = getChannelUiMeta(initialChannel);
      setSelectedChannel(initialChannel);
      if (meta.defaultLoginMode === "qr") {
        void beginQrFlow(initialChannel);
      } else {
        setStep("credentials");
      }
      return;
    }

    setStep("choose");
    setClaimAccount(null);
    setClaimCode(null);
    setLoginSnap(null);
  }, [open, initialAccount, initialChannel, beginQrFlow, cleanupActiveLogin]);

  // Demand-driven catalog read ONLY when dialog is open on selection step
  useEffect(() => {
    if (!open || step !== "choose") return;
    const controller = new AbortController();
    setCatalogLoading(true);
    void fetchChannelCatalog(controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setCatalog(res);
          setCatalogLoading(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setCatalogLoading(false);
        }
      });
    return () => controller.abort();
  }, [open, step]);

  // Subscribe to `/channels/stream?loginId=...` during QR / Credentials / Verify step with subscribe-before-gap catchup
  const activeLoginId =
    step === "qr" || step === "credentials"
      ? (loginSnap?.loginId ?? null)
      : null;
  const activeLoginTerminal =
    loginSnap?.status === "confirmed" ||
    loginSnap?.status === "cancelled" ||
    loginSnap?.status === "expired" ||
    loginSnap?.status === "failed";

  useEffect(() => {
    if (!open || !activeLoginId || activeLoginTerminal) return;
    let disposed = false;
    const dispose = subscribeChannelEvents(
      { kind: "channels", loginId: activeLoginId },
      (event) => {
        if (disposed || event.type !== "login_update") return;
        const snap = event.snapshot;
        if (snap.loginId !== activeLoginId) return;
        activeLoginRef.current = {
          loginId: snap.loginId,
          status: snap.status,
        };
        setLoginSnap(snap);
        if (snap.status === "confirmed") {
          void handleConfirmedLogin(snap);
        } else if (snap.status === "failed" || snap.status === "expired") {
          setError(
            snap.message ||
              (stepRef.current === "credentials"
                ? t("channels.onboarding.errorVerifyCredentials")
                : t("channels.onboarding.errorLoginExpired")),
          );
        }
      },
      {
        onOpen: () => {
          void getChannelLogin(activeLoginId)
            .then((snap) => {
              if (disposed) return;
              activeLoginRef.current = {
                loginId: snap.loginId,
                status: snap.status,
              };
              setLoginSnap(snap);
              if (snap.status === "confirmed") {
                void handleConfirmedLogin(snap);
              } else if (snap.status === "failed" || snap.status === "expired") {
                setError(
                  snap.message ||
                    (stepRef.current === "credentials"
                      ? t("channels.onboarding.errorVerifyCredentials")
                      : t("channels.onboarding.errorLoginExpired")),
                );
              }
            })
            .catch(() => {});
        },
      },
    );
    return () => {
      disposed = true;
      dispose();
    };
  }, [open, activeLoginId, activeLoginTerminal, handleConfirmedLogin]);

  // Subscribe to `owner_claimed` when awaiting 6-digit pairing in Step 2C
  useEffect(() => {
    if (!open || step !== "claim" || !claimAccount) return;
    let disposed = false;
    const dispose = subscribeChannelEvents({ kind: "channels" }, (event) => {
      if (
        disposed ||
        event.type !== "owner_claimed" ||
        event.accountId !== claimAccount.accountId
      ) {
        return;
      }
      void getChannelAccount({ accountId: claimAccount.accountId })
        .then((fresh) => {
          if (!disposed && fresh) {
            finishWithAccount(fresh);
          }
        })
        .catch(() => {});
    });
    return () => {
      disposed = true;
      dispose();
    };
  }, [open, step, claimAccount, finishWithAccount]);

  async function handleVerifyCodeSubmit(event: FormEvent) {
    event.preventDefault();
    if (!loginSnap || verifyBusy) return;
    const code = verifyCode.trim();
    if (!code) {
      setError(t("channels.onboarding.errorVerifyCodeRequired"));
      return;
    }
    setVerifyBusy(true);
    setError("");
    try {
      const next = await submitChannelVerifyCode({
        loginId: loginSnap.loginId,
        code,
      });
      activeLoginRef.current = {
        loginId: next.loginId,
        status: next.status,
      };
      setLoginSnap(next);
      if (next.status === "confirmed") {
        await handleConfirmedLogin(next);
      }
    } catch (err) {
      setError(errorText(err, t("channels.onboarding.errorSubmitVerifyCode")));
    } finally {
      setVerifyBusy(false);
    }
  }

  const credentialsVerifying =
    step === "credentials" &&
    (loginBusy || isActiveLoginStatus(loginSnap?.status));

  async function handleCredentialsSubmit(event: FormEvent) {
    event.preventDefault();
    if (credentialsVerifying) return;
    const meta = getChannelUiMeta(selectedChannel);
    const cleanCreds: Record<string, string> = {};
    for (const field of meta.credentialFields) {
      const val = (credentials[field.key] ?? "").trim();
      if (!val) {
        setError(
          t("channels.onboarding.errorFieldRequired", { label: field.label }),
        );
        return;
      }
      cleanCreds[field.key] = val;
    }
    cleanupActiveLogin();
    setLoginSnap(null);
    setLoginBusy(true);
    setError("");
    try {
      const snap = await startChannelLogin({
        channel: selectedChannel,
        mode: "credentials",
        credentials: cleanCreds,
      });
      activeLoginRef.current = {
        loginId: snap.loginId,
        status: snap.status,
      };
      setLoginSnap(snap);
      if (snap.status === "confirmed") {
        await handleConfirmedLogin(snap);
      } else if (snap.status === "failed" || snap.status === "expired") {
        setError(
          snap.message || t("channels.onboarding.errorVerifyCredentials"),
        );
      }
    } catch (err) {
      setError(errorText(err, t("channels.onboarding.errorConnectCredentials")));
    } finally {
      setLoginBusy(false);
    }
  }

  async function handleRegenerateClaim() {
    if (!claimAccount || claimBusy) return;
    setClaimBusy(true);
    setError("");
    try {
      const updated = await regenerateChannelClaimCode({
        commandId: crypto.randomUUID(),
        accountId: claimAccount.accountId,
        expectedRevision: claimAccount.revision,
      });
      setClaimAccount(updated);
      setClaimCode(updated.claimCode ?? null);
    } catch (err) {
      setError(errorText(err, t("channels.onboarding.errorRefreshClaimCode")));
    } finally {
      setClaimBusy(false);
    }
  }

  async function handleManualClaimSubmit(event: FormEvent) {
    event.preventDefault();
    if (!claimAccount || claimBusy) return;
    const cleanPeer = manualPeerId.trim();
    if (!cleanPeer) {
      setError(t("channels.onboarding.errorPeerIdRequired"));
      return;
    }
    setClaimBusy(true);
    setError("");
    try {
      const updated = await claimChannelManual({
        commandId: crypto.randomUUID(),
        accountId: claimAccount.accountId,
        expectedRevision: claimAccount.revision,
        peerId: cleanPeer,
      });
      finishWithAccount(updated);
    } catch (err) {
      setError(errorText(err, t("channels.onboarding.errorManualClaim")));
    } finally {
      setClaimBusy(false);
    }
  }

  async function handleCopyCode() {
    if (!claimCode) return;
    setError("");
    try {
      await copyText(claimCode);
      setCopiedCode(true);
      if (copyResetTimerRef.current) {
        clearTimeout(copyResetTimerRef.current);
      }
      copyResetTimerRef.current = setTimeout(() => {
        copyResetTimerRef.current = null;
        setCopiedCode(false);
      }, 1800);
    } catch {
      setError(t("channels.onboarding.errorCopyCode"));
    }
  }

  const meta = getChannelUiMeta(selectedChannel);
  const entries = catalog?.channels ?? [...STATIC_CHANNEL_CATALOG];
  const unavailable = catalog?.available === false;

  const dialogTitle =
    step === "choose"
      ? t("channels.onboarding.titleChoose")
      : step === "qr"
        ? t("channels.onboarding.titleQr", { name: meta.name })
        : step === "credentials"
          ? t("channels.onboarding.titleCredentials", { name: meta.name })
          : t("channels.onboarding.titleClaim", { name: meta.name });

  return (
    <Dialog
      open={open}
      onClose={handleClose}
      size={step === "choose" ? "lg" : "md"}
      busy={loginBusy || verifyBusy || claimBusy}
      aria-labelledby={titleId}
    >
      <DialogHeader>
        <DialogTitle id={titleId}>{dialogTitle}</DialogTitle>
        <DialogClose
          aria-label={t("channels.onboarding.closeAriaLabel")}
          disabled={loginBusy || verifyBusy || claimBusy}
          onClick={handleClose}
        />
      </DialogHeader>

      <DialogBody>
        {step === "choose" && (
          <div className="channel-onboarding-section">
            <DialogDescription>
              {t("channels.onboarding.chooseDescription")}
            </DialogDescription>
            {unavailable && (
              <div className="channel-unavailable-notice" role="status">
                {catalog?.unavailableReason ||
                  t("channels.onboarding.unavailableFallback")}
              </div>
            )}
            <div
              className="channel-onboarding-grid"
              role="list"
              aria-label={t("channels.onboarding.supportedListLabel")}
            >
              {entries.map((entry) => {
                const channelKind = entry.name as ChannelKind;
                const channelMeta = getChannelUiMeta(channelKind);
                if (!channelMeta) return null;
                const disabled =
                  unavailable || entry.availability === "planned";
                return (
                  <Button
                    key={channelKind}
                    type="button"
                    variant="outline"
                    className="channel-onboarding-card flex h-auto w-full flex-col items-start justify-start gap-1.5 whitespace-normal rounded-[12px] p-3.5 text-left font-normal leading-normal"
                    disabled={disabled || catalogLoading}
                    data-channel-choice={channelKind}
                    onClick={() => {
                      if (channelMeta.defaultLoginMode === "qr") {
                        void beginQrFlow(channelKind);
                      } else {
                        setSelectedChannel(channelKind);
                        setCredentials({});
                        setError("");
                        setStep("credentials");
                      }
                    }}
                  >
                    <span className="channel-onboarding-card-head">
                      <span className="channel-onboarding-card-brand min-w-0">
                        <ChannelBrandIcon channel={channelKind} size={18} />
                        <strong>{channelMeta.name}</strong>
                      </span>
                      <Badge
                        className="shrink-0"
                        variant={
                          channelMeta.defaultLoginMode === "qr"
                            ? "accent"
                            : "outline"
                        }
                      >
                        {channelMeta.defaultLoginMode === "qr"
                          ? t("channels.onboarding.modeQr")
                          : t("channels.onboarding.modeCredentials")}
                      </Badge>
                    </span>
                    <span className="channel-onboarding-card-tier w-full">
                      {channelMeta.tierLabel}
                    </span>
                    <span className="channel-onboarding-card-desc w-full">
                      {channelMeta.summary}
                    </span>
                  </Button>
                );
              })}
            </div>
          </div>
        )}

        {step === "qr" && (
          <div className="channel-onboarding-section">
            <DialogDescription>{meta.summary}</DialogDescription>

            <div className="channel-qr-box">
              {loginBusy && !loginSnap ? (
                <p className="channel-qr-placeholder" role="status">
                  {t("channels.onboarding.qrGenerating", { name: meta.name })}
                </p>
              ) : loginSnap?.qrUrl ? (
                <QrCodeSvg
                  value={loginSnap.qrUrl}
                  label={t("channels.onboarding.qrImageLabel", {
                    name: meta.name,
                  })}
                />
              ) : (
                <p className="channel-qr-placeholder" role="status">
                  {loginSnap?.status === "expired" || loginSnap?.status === "failed"
                    ? t("channels.onboarding.qrExpiredShort")
                    : t("channels.onboarding.qrFetching")}
                </p>
              )}

              <div className="channel-qr-status" role="status" aria-live="polite">
                {loginSnap?.status === "qr_ready" && (
                  <span>
                    {t("channels.onboarding.qrReady", { name: meta.name })}
                  </span>
                )}
                {loginSnap?.status === "scanned" && (
                  <span>
                    {loginSnap.hint
                      ? t("channels.onboarding.qrScannedWithHint", {
                          hint: loginSnap.hint,
                        })
                      : t("channels.onboarding.qrScanned")}
                  </span>
                )}
                {loginSnap?.status === "verify_code_required" && (
                  <span>
                    {loginSnap.retry
                      ? t("channels.onboarding.qrVerifyRetry")
                      : t("channels.onboarding.qrVerifyPrompt")}
                  </span>
                )}
                {loginSnap?.status === "expired" && (
                  <span>{t("channels.onboarding.qrExpired")}</span>
                )}
                {loginSnap?.status === "failed" && (
                  <span>
                    {loginSnap.message || t("channels.onboarding.qrFailed")}
                  </span>
                )}
              </div>

              {loginSnap?.pageUrl && (
                <a
                  href={loginSnap.pageUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="channel-qr-link"
                >
                  {t("channels.onboarding.openAuthPage")}
                  <ExternalLink size={13} aria-hidden="true" />
                </a>
              )}
            </div>

            {selectedChannel === "wechat" && (
              <div className="channel-qr-protocol-note" role="note">
                {t("channels.onboarding.wechatProtocolNote")}
              </div>
            )}

            {loginSnap?.status === "verify_code_required" && (
              <form
                onSubmit={(e) => void handleVerifyCodeSubmit(e)}
                className="channel-verify-form"
              >
                <Field>
                  <span>{t("channels.onboarding.verifyCodeLabel")}</span>
                  <div className="channel-verify-row">
                    <Input
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder={t("channels.onboarding.verifyCodePlaceholder")}
                      value={verifyCode}
                      onChange={(e) => setVerifyCode(e.target.value)}
                      required
                    />
                    <Button type="submit" variant="primary" disabled={verifyBusy}>
                      {verifyBusy
                        ? t("channels.onboarding.verifySubmitting")
                        : t("channels.onboarding.verifySubmit")}
                    </Button>
                  </div>
                </Field>
              </form>
            )}

            {(loginSnap?.status === "expired" ||
              loginSnap?.status === "failed") && (
              <div className="channel-qr-actions">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={loginBusy}
                  onClick={() => void beginQrFlow(selectedChannel)}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  {t("channels.onboarding.refreshQr")}
                </Button>
              </div>
            )}

            {meta.supportsManualCredentials && (
              <div className="channel-advanced-fold">
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  aria-expanded={manualToggleOpen}
                  aria-controls={manualFormId}
                  onClick={() => {
                    setManualToggleOpen((prev) => !prev);
                    cleanupActiveLogin();
                    setError("");
                    setStep("credentials");
                  }}
                >
                  {t("channels.onboarding.switchToManualCredentials")}
                </Button>
              </div>
            )}

            {error && <FieldError>{error}</FieldError>}
          </div>
        )}

        {step === "credentials" && (
          <form
            id={manualFormId}
            className="channel-onboarding-section"
            onSubmit={(e) => void handleCredentialsSubmit(e)}
          >
            <DialogDescription>{meta.summary}</DialogDescription>

            {meta.credentialFields.map((field, idx) => {
              const revealed = Boolean(revealedKeys[field.key]);
              const value = credentials[field.key] ?? "";
              return (
                <Field key={field.key}>
                  <span>{field.label}</span>
                  <div className="channel-secret-input-row">
                    <Input
                      type={field.secret && !revealed ? "password" : "text"}
                      name={field.key}
                      autoFocus={idx === 0}
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      disabled={credentialsVerifying}
                      placeholder={field.placeholder}
                      value={value}
                      onChange={(e) =>
                        setCredentials((prev) => ({
                          ...prev,
                          [field.key]: e.target.value,
                        }))
                      }
                      required
                    />
                    {field.secret && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-pressed={revealed}
                        aria-label={
                          revealed
                            ? t("channels.onboarding.hideField", {
                                label: field.label,
                              })
                            : t("channels.onboarding.showField", {
                                label: field.label,
                              })
                        }
                        onClick={() =>
                          setRevealedKeys((prev) => ({
                            ...prev,
                            [field.key]: !prev[field.key],
                          }))
                        }
                      >
                        {revealed ? (
                          <EyeOff size={15} aria-hidden="true" />
                        ) : (
                          <Eye size={15} aria-hidden="true" />
                        )}
                      </Button>
                    )}
                  </div>
                  {field.hint && (
                    <small className="channel-field-hint">{field.hint}</small>
                  )}
                </Field>
              );
            })}

            {error && <FieldError>{error}</FieldError>}
          </form>
        )}

        {step === "claim" && claimAccount && (
          <div className="channel-onboarding-section">
            <DialogDescription>
              {t("channels.onboarding.claimDescriptionPrefix")}{" "}
              <strong>{claimAccount.displayName}</strong>{" "}
              {t("channels.onboarding.claimDescriptionSuffix")}
            </DialogDescription>

            <div className="channel-claim-box">
              <p className="channel-claim-guide">
                {getChannelUiMeta(claimAccount.channel).ownerClaimGuide}
              </p>
              <div className="channel-claim-code-row">
                <code className="channel-claim-code" data-testid="channel-claim-code">
                  {claimCode ?? t("channels.onboarding.claimCodeExpired")}
                </code>
                {claimCode && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => void handleCopyCode()}
                  >
                    {copiedCode ? (
                      <Check size={14} aria-hidden="true" />
                    ) : (
                      <Copy size={14} aria-hidden="true" />
                    )}
                    {copiedCode
                      ? t("channels.action.copied")
                      : t("channels.action.copy")}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={claimBusy}
                  onClick={() => void handleRegenerateClaim()}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  {t("channels.onboarding.refreshClaimCode")}
                </Button>
              </div>
              <p className="channel-claim-wait" role="status" aria-live="polite">
                {t("channels.onboarding.claimWaitingPrefix")}{" "}
                <code>{t("channels.onboarding.claimWaitingCode")}</code>
                {t("channels.onboarding.claimWaitingSuffix")}
              </p>
            </div>

            <div className="channel-advanced-fold">
              <Button
                type="button"
                variant="link"
                size="xs"
                aria-expanded={manualClaimOpen}
                aria-controls={claimFormId}
                onClick={() => setManualClaimOpen((prev) => !prev)}
              >
                {t("channels.onboarding.manualClaimToggle")}
              </Button>
            </div>

            {manualClaimOpen && (
              <form
                id={claimFormId}
                className="channel-verify-form"
                onSubmit={(e) => void handleManualClaimSubmit(e)}
              >
                <Field>
                  <span>{t("channels.onboarding.manualPeerIdLabel")}</span>
                  <div className="channel-verify-row">
                    <Input
                      type="text"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder={t("channels.onboarding.manualPeerIdPlaceholder")}
                      value={manualPeerId}
                      onChange={(e) => setManualPeerId(e.target.value)}
                      required
                    />
                    <Button type="submit" variant="secondary" disabled={claimBusy}>
                      {claimBusy
                        ? t("channels.onboarding.binding")
                        : t("channels.onboarding.confirmBind")}
                    </Button>
                  </div>
                </Field>
              </form>
            )}

            {error && <FieldError>{error}</FieldError>}
          </div>
        )}
      </DialogBody>

      <DialogFooter>
        {step === "qr" && !initialAccount && !initialChannel && (
          <Button
            type="button"
            variant="ghost"
            disabled={loginBusy}
            onClick={() => {
              cleanupActiveLogin();
              setError("");
              setStep("choose");
            }}
          >
            {t("channels.action.backPrev")}
          </Button>
        )}
        {step === "credentials" ? (
          <>
            {!initialAccount && !initialChannel && (
              <Button
                type="button"
                variant="ghost"
                disabled={credentialsVerifying}
                onClick={() => {
                  cleanupActiveLogin();
                  setLoginSnap(null);
                  setError("");
                  setStep(
                    meta.defaultLoginMode === "qr" ? "qr" : "choose",
                  );
                  if (meta.defaultLoginMode === "qr") {
                    void beginQrFlow(selectedChannel);
                  }
                }}
              >
                {meta.defaultLoginMode === "qr"
                  ? t("channels.action.backToQr")
                  : t("channels.action.back")}
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              onClick={handleClose}
            >
              {t("channels.action.close")}
            </Button>
            <Button
              type="submit"
              form={manualFormId}
              variant="primary"
              disabled={credentialsVerifying}
            >
              {credentialsVerifying
                ? t("channels.onboarding.verifyingAndConnecting")
                : t("channels.onboarding.verifyAndConnect")}
            </Button>
          </>
        ) : (
          <Button type="button" variant="secondary" onClick={handleClose}>
            {step === "claim"
              ? t("channels.onboarding.verifyLaterAndClose")
              : t("channels.action.close")}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}
