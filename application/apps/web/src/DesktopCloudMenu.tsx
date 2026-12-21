import { useMemo, useRef, useState } from "react";
import {
  Bot,
  Check,
  Copy,
  ExternalLink,
  LogOut,
  Monitor,
  Plus,
  Upload,
} from "lucide-react";
import { ComposerOptions } from "./ComposerOptions.js";
import { formatCloudAccountLabel, resolveCloudAccountId } from "./cloud-account-label.js";
import { copyText } from "./clipboard-text.js";
import type {
  CloudAgentListResponse,
  DesktopCloudAccountSummary,
  DesktopCloudState,
} from "./desktop.js";
import { writeDesktopCloudModeHint } from "./StartupButterflyStage.js";
import { clearStartupScopeHint } from "./startup-preload-hint.js";
import { Badge, Button, FieldError } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

function CloudWorkspaceIcon({
  size = 18,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      data-icon="cloud-workspace"
      aria-hidden="true"
    >
      <path d="M 6.2 14.8 C 3.7 14.8 2 13.1 2 10.8 C 2 8.7 3.5 7 5.7 6.7 C 6.5 4 9 2.5 12 2.5 C 15.3 2.5 18 4.6 18.5 7.6 C 20.5 7.9 22 9.4 22 11.3 C 22 13.4 20.3 14.8 18 14.8 Z" />
      <path d="M 12 14.8 V 18.1" />
      <circle cx="12" cy="19.6" r="1.5" />
      <path d="M 6.8 19.6 H 10.5" />
      <path d="M 13.5 19.6 H 17.2" />
    </svg>
  );
}

function friendlyError(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message) {
    if (cause.message.includes("No handler registered for 'cloud:")) {
      return t("shell.desktopCloud.mainProcessOutdated");
    }
    return cause.message;
  }
  return fallback;
}

export function DesktopCloudMenu({
  state,
  onOpenSettings,
  onOpenLocalUpload,
  onHide,
}: {
  state: DesktopCloudState | null;
  onOpenSettings: () => void;
  onOpenLocalUpload?: () => void;
  onHide: () => void;
}) {
  useLocale();
  const cloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [confirmLogoutId, setConfirmLogoutId] = useState<string | null>(null);
  const [agentList, setAgentList] = useState<{
    accountId: string;
    data: CloudAgentListResponse;
  } | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const normalizedAccounts = useMemo<DesktopCloudAccountSummary[]>(() => {
    if (Array.isArray(state?.accounts) && state.accounts.length > 0) {
      return state.accounts;
    }
    if (state?.hasSession && state.account) {
      return [
        {
          id:
            state.activeAccountId ||
            resolveCloudAccountId(state.account),
          account: state.account,
          expiresAt: null,
          edge: {
            enabled: state.edge.enabled,
            workspaceDir: state.edge.workspaceDir,
            lockWorkspace: state.edge.lockWorkspace,
            credentialPath: state.edge.credentialPath,
          },
        },
      ];
    }
    return [];
  }, [state]);

  if (!cloudBridge || state?.lockedToArgs) {
    return null;
  }

  const hasSession = Boolean(state?.hasSession);
  const hasAnyAccount = normalizedAccounts.length > 0;
  const activeId =
    state?.activeAccountId ??
    (hasSession ? normalizedAccounts[0]?.id ?? null : null);
  const isCloudMode = hasSession && state?.mode === "cloud";
  const isLoggingIn = Boolean(state?.loginFlow);
  const inviteRequired = hasSession && Boolean(state?.account?.inviteRequired);
  const displayError = actionError || state?.error || "";

  async function runAction(
    action: () => Promise<unknown>,
    fallbackError: string,
  ): Promise<boolean> {
    setBusy(true);
    setActionError("");
    try {
      await action();
      return true;
    } catch (cause) {
      setActionError(friendlyError(cause, fallbackError));
      return false;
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
      setActionError(t("shell.desktopCloud.copyUrlFailed"));
    }
  }

  async function switchToAccount(accountId: string, close: () => void) {
    if (!cloudBridge) return false;
    clearStartupScopeHint();
    writeDesktopCloudModeHint("cloud");
    const ok = await runAction(async () => {
      if (!isCloudMode && accountId === activeId) {
        await cloudBridge.switchMode("cloud", accountId);
      } else if (cloudBridge.switchAccount) {
        await cloudBridge.switchAccount(accountId);
      } else {
        await cloudBridge.switchMode("cloud", accountId);
      }
      close();
    }, t("shell.desktopCloud.switchCloudFailed"));
    return ok;
  }

  async function logoutAccount(accountId: string) {
    if (!cloudBridge) return false;
    const removingActive = isCloudMode && activeId === accountId;
    const ok = await runAction(async () => {
      if (removingActive) {
        clearStartupScopeHint();
        writeDesktopCloudModeHint("local");
      }
      await cloudBridge.logout(accountId);
    }, t("shell.desktopCloud.logoutFailed"));
    if (ok) {
      setConfirmLogoutId(null);
      requestAnimationFrame(() => {
        const panel = panelRef.current;
        if (!panel) return;
        const target =
          panel.querySelector<HTMLElement>(
            '[role="radio"][aria-checked="true"]:not(:disabled), button:not(:disabled)',
          ) ?? panel.closest<HTMLElement>("[data-slot='popover']");
        target?.focus({ preventScroll: true });
      });
    }
    return ok;
  }

  const triggerLabel = isLoggingIn
    ? t("shell.desktopCloud.loggingInEllipsis")
    : inviteRequired
      ? t("shell.desktopCloud.accountPendingInvite")
      : isCloudMode
        ? formatCloudAccountLabel(state?.account)
          ? t("shell.desktopCloud.currentAccount", {
              login: state?.account?.githubLogin || formatCloudAccountLabel(state?.account),
            })
          : t("shell.desktopCloud.currentCloud")
        : hasSession || hasAnyAccount
          ? t("shell.desktopCloud.currentLocal")
          : t("shell.desktopCloud.brand");

  const triggerIcon =
    (hasSession || hasAnyAccount) && !isCloudMode && !inviteRequired ? (
      <Monitor size={18} strokeWidth={1.85} aria-hidden="true" />
    ) : (
      <CloudWorkspaceIcon size={18} />
    );

  const singleAccount = normalizedAccounts.length === 1 ? normalizedAccounts[0] : null;

  return (
    <ComposerOptions
      label={triggerLabel}
      triggerTitle={triggerLabel}
      menuLabel={t("shell.desktopCloud.menuLabel")}
      below
      triggerClassName="icon-button desktop-cloud-trigger"
      triggerIcon={triggerIcon}
      menuClassName="desktop-cloud-menu"
      options={[]}
      onOpenChange={(open) => {
        if (!open) {
          setActionError("");
          setCopiedUrl(false);
          setConfirmLogoutId(null);
          return;
        }
        const targetId =
          state?.activeAccountId ??
          (state?.hasSession ? normalizedAccounts[0]?.id ?? null : null);
        const targetAccount = normalizedAccounts.find((a) => a.id === targetId);
        if (
          open &&
          targetId &&
          targetAccount &&
          !targetAccount.account.inviteRequired &&
          cloudBridge?.listAgents
        ) {
          void cloudBridge
            .listAgents(undefined, targetId)
            .then((data) => {
              setAgentList({ accountId: targetId, data });
            })
            .catch(() => {});
        }
      }}
      content={(close) => (
        <div ref={panelRef} className="desktop-cloud-panel">
          {state?.loginFlow ? (
            <>
              <div className="desktop-cloud-intro">
                <div className="desktop-cloud-title">
                  {hasAnyAccount
                    ? t("shell.desktopCloud.addingAccount")
                    : t("shell.desktopCloud.loggingIn")}
                </div>
                <p className="desktop-cloud-desc">
                  {hasAnyAccount
                    ? t("shell.desktopCloud.addingAccountDesc")
                    : t("shell.desktopCloud.loggingInDesc")}
                </p>
                {state.loginFlow.userCode && (
                  <div className="desktop-cloud-code-row">
                    {t("shell.desktopCloud.userCodePrefix")}
                    <code className="desktop-cloud-code">
                      {state.loginFlow.userCode}
                    </code>
                  </div>
                )}
              </div>
              {displayError && <FieldError>{displayError}</FieldError>}
              <div className="desktop-cloud-cta-wrap">
                <Button
                  variant="secondary"
                  size="sm"
                  className="flex-1 justify-center"
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      async () => {
                        const openExternal = window.morphzDesktop?.openExternal;
                        if (!openExternal) {
                          throw new Error(
                            t("shell.desktopCloud.openExternalUnsupported"),
                          );
                        }
                        await openExternal(state.loginFlow!.authorizeUrl);
                      },
                      t("shell.desktopCloud.openUrlFailed"),
                    )
                  }
                >
                  <ExternalLink size={13} aria-hidden="true" />
                  {t("shell.desktopCloud.reopenBrowser")}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void copyAuthorizeUrl(state.loginFlow!.authorizeUrl)}
                >
                  {copiedUrl ? (
                    <Check size={13} aria-hidden="true" />
                  ) : (
                    <Copy size={13} aria-hidden="true" />
                  )}
                  {copiedUrl
                    ? t("shell.desktopCloud.copied")
                    : t("shell.desktopCloud.copy")}
                </Button>
              </div>
              <div className="desktop-cloud-divider" role="separator" />
              <Button
                unstyled
                className="desktop-cloud-action desktop-cloud-action-subtle"
                disabled={busy}
                onClick={() =>
                  void runAction(
                    () => cloudBridge.cancelLogin(),
                    t("shell.desktopCloud.cancelLoginFailed"),
                  )
                }
              >
                {t("shell.desktopCloud.cancel")}
              </Button>
            </>
          ) : !hasAnyAccount ? (
            <>
              <div className="desktop-cloud-intro">
                <div className="desktop-cloud-title">
                  {t("shell.desktopCloud.brand")}
                </div>
                <p className="desktop-cloud-desc">
                  {t("shell.desktopCloud.introDesc")}
                </p>
              </div>
              {displayError && <FieldError>{displayError}</FieldError>}
              <div className="desktop-cloud-cta-wrap">
                <Button
                  variant="primary"
                  size="sm"
                  className="w-full justify-center"
                  disabled={busy}
                  onClick={() =>
                    void runAction(async () => {
                      clearStartupScopeHint();
                      writeDesktopCloudModeHint("cloud");
                      await cloudBridge.startLogin();
                    }, t("shell.desktopCloud.startLoginFailed"))
                  }
                >
                  <CloudWorkspaceIcon size={15} />
                  {t("shell.desktopCloud.loginWithGithub")}
                </Button>
              </div>
              <div className="desktop-cloud-divider" role="separator" />
              <Button
                unstyled
                className="desktop-cloud-action desktop-cloud-action-subtle"
                disabled={busy}
                onClick={() => {
                  close();
                  onHide();
                }}
              >
                {t("shell.desktopCloud.hideEntry")}
              </Button>
            </>
          ) : singleAccount && singleAccount.account.inviteRequired ? (
            <>
              <div className="desktop-cloud-header">
                <span className="desktop-cloud-identity">
                  <span
                    className="desktop-cloud-status-dot"
                    aria-hidden="true"
                  />
                  <span className="desktop-cloud-account">
                    {formatCloudAccountLabel(singleAccount.account)}
                  </span>
                </span>
                <Badge variant="outline">
                  {t("shell.desktopCloud.pendingInvite")}
                </Badge>
              </div>
              <div className="desktop-cloud-intro">
                <p className="desktop-cloud-desc">
                  {t("shell.desktopCloud.inviteRequiredDesc")}
                </p>
              </div>
              {displayError && <FieldError>{displayError}</FieldError>}
              <div className="desktop-cloud-cta-wrap">
                <Button
                  variant="primary"
                  size="sm"
                  className="w-full justify-center"
                  onClick={() => {
                    close();
                    onOpenSettings();
                  }}
                >
                  {t("shell.desktopCloud.goEnterInvite")}
                </Button>
              </div>
              <div className="desktop-cloud-divider" role="separator" />
              <Button
                unstyled
                className="desktop-cloud-action"
                disabled={busy}
                onClick={() =>
                  void runAction(async () => {
                    clearStartupScopeHint();
                    writeDesktopCloudModeHint("cloud");
                    await cloudBridge.startLogin({ prompt: "select_account" });
                  }, t("shell.desktopCloud.startLoginFailed"))
                }
              >
                <Plus
                  size={14}
                  strokeWidth={1.85}
                  className="desktop-cloud-action-icon"
                  aria-hidden="true"
                />
                <span className="desktop-cloud-action-label">
                  {t("shell.desktopCloud.addAccount")}
                </span>
              </Button>
            </>
          ) : (
            <>
              <div
                className="desktop-cloud-modes"
                role="radiogroup"
                aria-label={t("shell.desktopCloud.workspacesAndAccounts")}
              >
                {normalizedAccounts.map((item) => {
                  const checked = isCloudMode && activeId === item.id;
                  const needsInvite = item.account.inviteRequired;
                  const confirming = confirmLogoutId === item.id;
                  return (
                    <div
                      key={item.id}
                      className="desktop-cloud-mode-row"
                      data-checked={checked ? "true" : undefined}
                      data-confirming={confirming ? "true" : undefined}
                      onMouseLeave={() => {
                        if (confirming && !busy) setConfirmLogoutId(null);
                      }}
                    >
                      <Button
                        unstyled
                        role="radio"
                        aria-checked={checked}
                        className="desktop-cloud-mode-option"
                        disabled={busy}
                        onClick={() => {
                          setConfirmLogoutId(null);
                          if (needsInvite) {
                            close();
                            onOpenSettings();
                            return;
                          }
                          if (checked) {
                            close();
                            return;
                          }
                          void switchToAccount(item.id, close);
                        }}
                      >
                        <CloudWorkspaceIcon
                          size={16}
                          className="desktop-cloud-mode-icon shrink-0"
                        />
                        <span className="desktop-cloud-mode-copy">
                          <strong>{formatCloudAccountLabel(item.account)}</strong>
                          <small>
                            {needsInvite
                              ? t("shell.desktopCloud.pendingInviteRow")
                              : t("shell.desktopCloud.cloudSyncRow")}
                          </small>
                        </span>
                        {checked && !confirming && (
                          <Check
                            size={14}
                            strokeWidth={2.2}
                            className="desktop-cloud-mode-check shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </Button>
                      <div className="desktop-cloud-row-trailing">
                        {confirming ? (
                          <Button
                            unstyled
                            className="desktop-cloud-logout-confirm"
                            aria-label={t("shell.desktopCloud.confirmLogoutAria", {
                              login: item.account.githubLogin ?? formatCloudAccountLabel(item.account),
                            })}
                            disabled={busy}
                            onClick={() => {
                              void logoutAccount(item.id);
                            }}
                          >
                            {t("shell.desktopCloud.confirmLogout")}
                          </Button>
                        ) : (
                          <Button
                            unstyled
                            className="desktop-cloud-logout-trigger"
                            aria-label={t("shell.desktopCloud.logoutAria", {
                              login: item.account.githubLogin ?? formatCloudAccountLabel(item.account),
                            })}
                            title={t("shell.desktopCloud.logoutAria", {
                              login: item.account.githubLogin ?? formatCloudAccountLabel(item.account),
                            })}
                            disabled={busy}
                            onClick={() => {
                              setActionError("");
                              setConfirmLogoutId(item.id);
                            }}
                          >
                            <LogOut
                              size={13}
                              strokeWidth={1.85}
                              aria-hidden="true"
                            />
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}

                <Button
                  unstyled
                  role="radio"
                  aria-checked={!isCloudMode}
                  className="desktop-cloud-mode-option"
                  disabled={busy}
                  onClick={() => {
                    setConfirmLogoutId(null);
                    if (!isCloudMode) {
                      close();
                      return;
                    }
                    clearStartupScopeHint();
                    writeDesktopCloudModeHint("local");
                    void runAction(async () => {
                      await cloudBridge.switchMode("local");
                      close();
                    }, t("shell.desktopCloud.switchLocalFailed"));
                  }}
                >
                  <Monitor
                    size={16}
                    strokeWidth={1.85}
                    className="desktop-cloud-mode-icon shrink-0"
                    aria-hidden="true"
                  />
                  <span className="desktop-cloud-mode-copy">
                    <strong>{t("shell.desktopCloud.local")}</strong>
                    <small>{t("shell.desktopCloud.localOnly")}</small>
                  </span>
                  {!isCloudMode && (
                    <Check
                      size={14}
                      strokeWidth={2.2}
                      className="desktop-cloud-mode-check shrink-0"
                      aria-hidden="true"
                    />
                  )}
                </Button>
              </div>
              {displayError && <FieldError>{displayError}</FieldError>}
              {activeId &&
                agentList?.accountId === activeId &&
                agentList.data.agents.length >= 2 && (
                  <>
                    <div className="desktop-cloud-divider" role="separator" />
                    <div className="px-2 pt-1 pb-1 text-[11px] font-medium text-muted-foreground">
                      {t("shell.desktopCloud.cloudAgentsCount", {
                        count: agentList.data.agents.length,
                      })}
                    </div>
                    <div
                      className="desktop-cloud-modes"
                      role="radiogroup"
                      aria-label={t("shell.desktopCloud.switchCloudAgent")}
                    >
                      {agentList.data.agents.map((agent) => {
                        const activeAgentId =
                          state?.activeAgentId ??
                          agentList.data.activeAgentId ??
                          agentList.data.defaultAgentId;
                        const checked =
                          isCloudMode && activeAgentId === agent.agentId;
                        return (
                          <Button
                            key={agent.agentId}
                            unstyled
                            role="radio"
                            aria-checked={checked}
                            className="desktop-cloud-mode-option"
                            disabled={busy || !cloudBridge.switchAgent}
                            onClick={() => {
                              if (checked) {
                                close();
                                return;
                              }
                              clearStartupScopeHint();
                              writeDesktopCloudModeHint("cloud");
                              void runAction(async () => {
                                await cloudBridge.switchAgent?.(
                                  agent.agentId,
                                  activeId,
                                  { enterCloud: true },
                                );
                                close();
                              }, t("shell.desktopCloud.switchCloudAgentFailed"));
                            }}
                          >
                            <Bot
                              size={15}
                              strokeWidth={1.85}
                              className="desktop-cloud-mode-icon shrink-0"
                              aria-hidden="true"
                            />
                            <span className="desktop-cloud-mode-copy">
                              <strong>{agent.title || agent.agentId}</strong>
                              <small>
                                {agent.sourceKind === "local_imported"
                                  ? t("shell.desktopCloud.sourceLocalImported")
                                  : t("shell.desktopCloud.sourceCloud")}
                                {agent.isDefault
                                  ? t("shell.desktopCloud.defaultSuffix")
                                  : ""}
                              </small>
                            </span>
                            {checked && (
                              <Check
                                size={14}
                                strokeWidth={2.2}
                                className="desktop-cloud-mode-check shrink-0"
                                aria-hidden="true"
                              />
                            )}
                          </Button>
                        );
                      })}
                    </div>
                  </>
                )}
              <div className="desktop-cloud-divider" role="separator" />
              {onOpenLocalUpload &&
                cloudBridge.uploadPreflight &&
                activeId &&
                !inviteRequired && (
                  <Button
                    unstyled
                    className="desktop-cloud-action"
                    disabled={busy}
                    onClick={() => {
                      close();
                      onOpenLocalUpload();
                    }}
                  >
                    <Upload
                      size={14}
                      strokeWidth={1.85}
                      className="desktop-cloud-action-icon"
                      aria-hidden="true"
                    />
                    <span className="desktop-cloud-action-label">
                      {t("shell.desktopCloud.uploadLocalAgent")}
                    </span>
                  </Button>
                )}
              <Button
                unstyled
                className="desktop-cloud-action"
                disabled={busy}
                onClick={() => {
                  setConfirmLogoutId(null);
                  void runAction(async () => {
                    clearStartupScopeHint();
                    writeDesktopCloudModeHint("cloud");
                    await cloudBridge.startLogin({ prompt: "select_account" });
                  }, t("shell.desktopCloud.startLoginFailed"));
                }}
              >
                <Plus
                  size={14}
                  strokeWidth={1.85}
                  className="desktop-cloud-action-icon"
                  aria-hidden="true"
                />
                <span className="desktop-cloud-action-label">
                  {t("shell.desktopCloud.addAccount")}
                </span>
              </Button>
            </>
          )}
        </div>
      )}
    />
  );
}
