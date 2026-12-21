import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Bot,
  Check,
  Cloud,
  Copy,
  ExternalLink,
  Laptop,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  Star,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { WorkspaceClient } from "./client.js";
import { CloudIdentitiesGroup } from "./CloudIdentitiesGroup.js";
import { formatCloudAccountLabel, resolveCloudAccountId } from "./cloud-account-label.js";
import { copyText } from "./clipboard-text.js";
import {
  buildWorkspaceAgentHref,
  readWorkspaceAgentMeta,
  scopeCloudFetch,
} from "./cloud-workspace-agent.js";
import { writeDesktopCloudModeHint } from "./StartupButterflyStage.js";
import { clearStartupScopeHint } from "./startup-preload-hint.js";
import type {
  CloudAgentListResponse,
  CloudAgentSummary,
  DesktopCloudAccountSummary,
  DesktopCloudState,
} from "./desktop.js";
import { Badge, Button, Input } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import {
  SettingsGroup,
  SettingsInlineBanner,
  SettingsPageHeader,
  SettingsRow,
} from "./features/settings/SettingsPrimitives.js";

function errorMessage(cause: unknown, fallback: string) {
  if (cause instanceof Error && cause.message) {
    if (cause.message.includes("No handler registered for 'cloud:")) {
      return t("settings.cloud.error.desktopOutdated");
    }
    return cause.message;
  }
  return fallback;
}

export function CloudWorkspaceSettings({
  client,
  active = true,
  onBusy,
  onOpenLocalUpload,
  onOpenDevices,
}: {
  client?: WorkspaceClient;
  active?: boolean;
  onBusy?: (busy: boolean) => void;
  onOpenLocalUpload?: () => void;
  onOpenDevices?: () => void;
}) {
  useLocale();
  const cloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  const isWebCloudWorkspace =
    !cloudBridge && Boolean(client?.boot?.capabilities.cloudWorkspaceProjection);
  const [state, setState] = useState<DesktopCloudState | null>(null);
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(
    null,
  );
  const [inviteCode, setInviteCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [webAccount, setWebAccount] = useState<{
    label: string;
    workspaceAgentId?: string;
  } | null>(null);
  const [agentsData, setAgentsData] = useState<CloudAgentListResponse | null>(
    null,
  );
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsError, setAgentsError] = useState("");
  const [agentActingId, setAgentActingId] = useState<string | null>(null);
  const [creatingAgentOpen, setCreatingAgentOpen] = useState(false);
  const [newAgentTitle, setNewAgentTitle] = useState("");
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [editingAgentTitle, setEditingAgentTitle] = useState("");
  const [confirmDeleteAgentId, setConfirmDeleteAgentId] = useState<
    string | null
  >(null);

  useEffect(() => {
    onBusy?.(busy || Boolean(agentActingId));
  }, [busy, agentActingId, onBusy]);

  useEffect(() => () => onBusy?.(false), [onBusy]);

  useEffect(() => {
    if (!isWebCloudWorkspace || !active) return;
    const controller = new AbortController();
    void scopeCloudFetch("/api/cloud/account", {
      method: "GET",
      credentials: "same-origin",
      redirect: "error",
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (controller.signal.aborted || !data?.user) return;
        const label = formatCloudAccountLabel(data.user);
        if (!label) return;
        setWebAccount({
          label,
          workspaceAgentId:
            typeof data.workspaceAgentId === "string"
              ? data.workspaceAgentId
              : undefined,
        });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [isWebCloudWorkspace, active]);

  useEffect(() => {
    if (!cloudBridge || !active) return;
    let alive = true;
    void cloudBridge
      .state()
      .then((initial) => {
        if (alive) setState(initial);
      })
      .catch((cause) => {
        if (alive) {
          setActionError(
            errorMessage(cause, t("settings.cloud.error.readState")),
          );
        }
      });
    const unsubscribe = cloudBridge.onState((next) => {
      if (alive) setState(next);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [cloudBridge, active]);

  const accounts = useMemo<DesktopCloudAccountSummary[]>(() => {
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
            enabled: state.edge?.enabled ?? true,
            workspaceDir: state.edge?.workspaceDir ?? "",
            lockWorkspace: state.edge?.lockWorkspace ?? false,
            credentialPath: state.edge?.credentialPath ?? null,
          },
        },
      ];
    }
    return [];
  }, [state]);

  const activeAccountId =
    state?.activeAccountId ??
    (state?.hasSession ? accounts[0]?.id ?? null : null);

  const prevActiveIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (activeAccountId && activeAccountId !== prevActiveIdRef.current) {
      setSelectedAccountId(activeAccountId);
    }
    prevActiveIdRef.current = activeAccountId;
  }, [activeAccountId]);

  useEffect(() => {
    if (!state?.loginFlow) {
      setCopiedUrl(false);
    }
  }, [state?.loginFlow]);

  const effectiveSelectedId = useMemo(() => {
    if (
      selectedAccountId &&
      accounts.some((item) => item.id === selectedAccountId)
    ) {
      return selectedAccountId;
    }
    return activeAccountId ?? accounts[0]?.id ?? null;
  }, [selectedAccountId, accounts, activeAccountId]);

  const selectedEntry = useMemo(
    () => accounts.find((item) => item.id === effectiveSelectedId) ?? null,
    [accounts, effectiveSelectedId],
  );

  const effectiveSelectedIdRef = useRef<string | null>(effectiveSelectedId);
  effectiveSelectedIdRef.current = effectiveSelectedId;

  useEffect(() => {
    setInviteCode("");
    setAgentsData(null);
    setAgentsError("");
    setCreatingAgentOpen(false);
    setNewAgentTitle("");
    setEditingAgentId(null);
    setEditingAgentTitle("");
    setConfirmDeleteAgentId(null);
  }, [effectiveSelectedId]);

  const isCloudMode = state?.mode === "cloud";
  const selectedAccount = selectedEntry?.account ?? null;
  const canListAgents = Boolean(
    active &&
      ((cloudBridge && selectedEntry && !selectedAccount?.inviteRequired) ||
        isWebCloudWorkspace),
  );

  const fetchAgents = useCallback(async () => {
    const requestAccountId = effectiveSelectedIdRef.current;
    if (!canListAgents) return;
    setAgentsLoading(true);
    setAgentsError("");
    try {
      let data: CloudAgentListResponse;
      if (cloudBridge?.listAgents) {
        data = await cloudBridge.listAgents(
          undefined,
          requestAccountId ?? undefined,
        );
      } else {
        const res = await scopeCloudFetch("/api/cloud/agents", {
          method: "GET",
          credentials: "same-origin",
          redirect: "error",
        });
        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: { message?: string };
            message?: string;
          };
          throw new Error(
            payload?.error?.message ||
              payload?.message ||
              t("settings.cloud.error.listAgentsHttp", { status: res.status }),
          );
        }
        data = (await res.json()) as CloudAgentListResponse;
      }
      if (cloudBridge && effectiveSelectedIdRef.current !== requestAccountId) {
        return;
      }
      setAgentsData({
        agents: Array.isArray(data.agents) ? data.agents : [],
        defaultAgentId: data.defaultAgentId ?? null,
        activeAgentId: data.activeAgentId ?? null,
        quota: data.quota ?? null,
      });
    } catch (cause) {
      if (cloudBridge && effectiveSelectedIdRef.current !== requestAccountId) {
        return;
      }
      setAgentsError(errorMessage(cause, t("settings.cloud.error.listAgents")));
    } finally {
      setAgentsLoading(false);
    }
  }, [canListAgents, cloudBridge]);

  useEffect(() => {
    if (!canListAgents) {
      setAgentsData(null);
      return;
    }
    void fetchAgents();
  }, [canListAgents, effectiveSelectedId, fetchAgents]);

  async function handleCreateBlankAgent() {
    const requestAccountId = effectiveSelectedIdRef.current;
    const title = newAgentTitle.trim();
    if (!title) return;
    setAgentActingId("create");
    setAgentsError("");
    try {
      if (cloudBridge?.createAgent) {
        await cloudBridge.createAgent(
          { title },
          requestAccountId ?? undefined,
        );
      } else {
        const res = await scopeCloudFetch("/api/cloud/agents", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title }),
        });
        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: { message?: string };
            message?: string;
          };
          throw new Error(
            payload?.error?.message ||
              payload?.message ||
              t("settings.cloud.error.createAgentHttp", {
                status: res.status,
              }),
          );
        }
      }
      setCreatingAgentOpen(false);
      setNewAgentTitle("");
      await fetchAgents();
    } catch (cause) {
      setAgentsError(
        errorMessage(cause, t("settings.cloud.error.createAgent")),
      );
    } finally {
      setAgentActingId(null);
    }
  }

  async function handleRenameAgent(agent: CloudAgentSummary) {
    const requestAccountId = effectiveSelectedIdRef.current;
    const trimmed = editingAgentTitle.trim();
    if (!trimmed) return;
    setAgentActingId(agent.agentId);
    setAgentsError("");
    try {
      if (cloudBridge?.updateAgent) {
        await cloudBridge.updateAgent(
          agent.agentId,
          { title: trimmed },
          requestAccountId ?? undefined,
        );
      } else {
        const res = await scopeCloudFetch(
          `/api/cloud/agents/${encodeURIComponent(agent.agentId)}`,
          {
            method: "PATCH",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: trimmed }),
          },
        );
        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: { message?: string };
            message?: string;
          };
          throw new Error(
            payload?.error?.message ||
              payload?.message ||
              t("settings.cloud.error.renameAgentHttp", {
                status: res.status,
              }),
          );
        }
      }
      setEditingAgentId(null);
      setEditingAgentTitle("");
      await fetchAgents();
    } catch (cause) {
      setAgentsError(
        errorMessage(cause, t("settings.cloud.error.renameAgent")),
      );
    } finally {
      setAgentActingId(null);
    }
  }

  async function handleSetDefaultAgent(agent: CloudAgentSummary) {
    const requestAccountId = effectiveSelectedIdRef.current;
    setAgentActingId(agent.agentId);
    setAgentsError("");
    try {
      if (cloudBridge?.updateAgent) {
        await cloudBridge.updateAgent(
          agent.agentId,
          { setDefault: true },
          requestAccountId ?? undefined,
        );
      } else {
        const res = await scopeCloudFetch(
          `/api/cloud/agents/${encodeURIComponent(agent.agentId)}`,
          {
            method: "PATCH",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ setDefault: true }),
          },
        );
        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: { message?: string };
            message?: string;
          };
          throw new Error(
            payload?.error?.message ||
              payload?.message ||
              t("settings.cloud.error.setDefaultAgentHttp", {
                status: res.status,
              }),
          );
        }
      }
      await fetchAgents();
    } catch (cause) {
      setAgentsError(
        errorMessage(cause, t("settings.cloud.error.setDefaultAgent")),
      );
    } finally {
      setAgentActingId(null);
    }
  }

  async function handleDeleteAgent(agent: CloudAgentSummary) {
    const requestAccountId = effectiveSelectedIdRef.current;
    setAgentActingId(agent.agentId);
    setAgentsError("");
    try {
      if (cloudBridge?.deleteAgent) {
        await cloudBridge.deleteAgent(
          agent.agentId,
          requestAccountId ?? undefined,
        );
      } else {
        const res = await scopeCloudFetch(
          `/api/cloud/agents/${encodeURIComponent(agent.agentId)}`,
          {
            method: "DELETE",
            credentials: "same-origin",
          },
        );
        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: { message?: string };
            message?: string;
          };
          throw new Error(
            payload?.error?.message ||
              payload?.message ||
              t("settings.cloud.error.deleteAgentHttp", {
                status: res.status,
              }),
          );
        }
      }
      setConfirmDeleteAgentId(null);
      await fetchAgents();
    } catch (cause) {
      setAgentsError(
        errorMessage(cause, t("settings.cloud.error.deleteAgent")),
      );
    } finally {
      setAgentActingId(null);
    }
  }

  async function handleSwitchAgent(agent: CloudAgentSummary) {
    const requestAccountId = effectiveSelectedIdRef.current;
    if (!cloudBridge?.switchAgent) {
      const meta = readWorkspaceAgentMeta();
      window.location.assign(
        buildWorkspaceAgentHref(agent.agentId, meta?.basePath ?? "/"),
      );
      return;
    }
    setAgentActingId(agent.agentId);
    setAgentsError("");
    try {
      clearStartupScopeHint();
      writeDesktopCloudModeHint("cloud");
      await cloudBridge.switchAgent(
        agent.agentId,
        requestAccountId ?? undefined,
        { enterCloud: true },
      );
    } catch (cause) {
      setAgentsError(
        errorMessage(cause, t("settings.cloud.error.switchAgent")),
      );
    } finally {
      setAgentActingId(null);
    }
  }

  async function runAction(action: () => Promise<unknown>, fallbackError: string) {
    setBusy(true);
    setActionError("");
    try {
      await action();
    } catch (cause) {
      setActionError(errorMessage(cause, fallbackError));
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
      setActionError(t("settings.cloud.error.copyAuthorizeUrl"));
    }
  }

  async function switchToCloudAccount(accountId: string) {
    if (!cloudBridge) return;
    await runAction(async () => {
      clearStartupScopeHint();
      writeDesktopCloudModeHint("cloud");
      if (cloudBridge.switchAccount) {
        await cloudBridge.switchAccount(accountId);
      } else {
        await cloudBridge.switchMode("cloud", accountId);
      }
    }, t("settings.cloud.error.switchAccount"));
  }

  async function switchToLocalMode() {
    if (!cloudBridge) return;
    await runAction(async () => {
      clearStartupScopeHint();
      writeDesktopCloudModeHint("local");
      await cloudBridge.switchMode("local");
    }, t("settings.cloud.error.switchLocal"));
  }

  function renderDevicesPointer() {
    if (!onOpenDevices) return null;
    return (
      <div className="settings-inline-footer">
        <span>{t("settings.dialog.cloud.devicesLinkPrefix")}</span>
        <Button
          type="button"
          variant="link"
          size="xs"
          onClick={onOpenDevices}
        >
          {t("settings.dialog.cloud.devicesLinkAction")}
          <ArrowRight size={12} aria-hidden="true" />
        </Button>
      </div>
    );
  }

  function renderAgentsGroup() {
    const agents = agentsData?.agents ?? [];
    const quota = agentsData?.quota ?? null;
    const maxCreatedAgents = quota?.maxAgents ?? 1;
    const usedCreatedAgents =
      quota?.usedCreatedAgents ??
      agents.filter((a) => a.sourceKind !== "local_imported").length;
    const maxImportedAgents =
      quota?.maxImportedAgents ?? (maxCreatedAgents > 0 ? 1 : 0);
    const usedImportedAgents =
      quota?.usedImportedAgents ??
      agents.filter((a) => a.sourceKind === "local_imported").length;
    const canCreateBlankAgent = usedCreatedAgents < maxCreatedAgents;
    const hasFreeImportSlot =
      maxImportedAgents > 0 && usedImportedAgents < maxImportedAgents;
    const meta = readWorkspaceAgentMeta();
    const basePath = meta?.basePath ?? "/";
    const activeAgentId = cloudBridge
      ? (selectedEntry?.activeAgentId ??
          agentsData?.activeAgentId ??
          selectedEntry?.account.workspaceAgentId ??
          agentsData?.defaultAgentId ??
          null)
      : (meta?.agentId ??
          webAccount?.workspaceAgentId ??
          agentsData?.defaultAgentId ??
          null);

    return (
      <>
        <SettingsGroup
          title={t("settings.cloud.agents.heading")}
          scope="workspace"
          actions={
            <div className="flex flex-wrap items-center gap-1.5">
              {cloudBridge && onOpenLocalUpload && !hasFreeImportSlot && (
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={busy || Boolean(agentActingId)}
                  onClick={onOpenLocalUpload}
                >
                  <Upload size={12} aria-hidden="true" />
                  {t("settings.cloud.agents.updateLocal")}
                </Button>
              )}
              {canCreateBlankAgent && (
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={busy || Boolean(agentActingId)}
                  title={t("settings.cloud.agents.createBlankTitle")}
                  onClick={() => {
                    setAgentsError("");
                    setCreatingAgentOpen((prev) => !prev);
                  }}
                >
                  <Plus size={12} aria-hidden="true" />
                  {t("settings.cloud.agents.createBlank")}
                </Button>
              )}
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busy || agentsLoading}
                onClick={() => void fetchAgents()}
              >
                <RefreshCw
                  size={12}
                  className={agentsLoading ? "animate-spin" : undefined}
                  aria-hidden="true"
                />
                {t("settings.cloud.agents.refresh")}
              </Button>
            </div>
          }
        >
          {creatingAgentOpen && canCreateBlankAgent && (
            <form
              className="settings-row-embed flex flex-wrap items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void handleCreateBlankAgent();
              }}
            >
              <Input
                aria-label={t("settings.cloud.agents.newNameAria")}
                value={newAgentTitle}
                onChange={(event) => setNewAgentTitle(event.target.value)}
                placeholder={t("settings.cloud.agents.newNamePlaceholder")}
                disabled={agentActingId === "create"}
                className="h-8 max-w-[240px]"
              />
              <Button
                type="submit"
                size="sm"
                variant="primary"
                disabled={!newAgentTitle.trim() || agentActingId === "create"}
              >
                {agentActingId === "create"
                  ? t("settings.cloud.agents.creating")
                  : t("settings.cloud.agents.confirmCreate")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={agentActingId === "create"}
                onClick={() => {
                  setCreatingAgentOpen(false);
                  setNewAgentTitle("");
                }}
              >
                {t("settings.cloud.agents.cancel")}
              </Button>
            </form>
          )}

          {agentsError && (
            <div className="settings-row-embed">
              <SettingsInlineBanner tone="error">
                {agentsError}
              </SettingsInlineBanner>
            </div>
          )}

          {agentsLoading && !agentsData ? (
            <div className="settings-row-empty">
              {t("settings.cloud.agents.loading")}
            </div>
          ) : agents.length === 0 ? (
            <div className="settings-row-empty">
              {t("settings.cloud.agents.empty")}
            </div>
          ) : (
            <div aria-label={t("settings.cloud.agents.listAria")}>
              {agents.map((agent) => {
                const isCurrent = agent.agentId === activeAgentId;
                const isDefault = Boolean(
                  agent.isDefault ||
                    agent.agentId === agentsData?.defaultAgentId,
                );
                const isEditing = editingAgentId === agent.agentId;
                const isConfirmingDelete =
                  confirmDeleteAgentId === agent.agentId;
                const acting = agentActingId === agent.agentId;
                const webHref = buildWorkspaceAgentHref(
                  agent.agentId,
                  basePath,
                );
                const canDelete = agents.length > 1;
                return (
                  <div key={agent.agentId} className="settings-row-item">
                    <div className="settings-row-text">
                      {isEditing ? (
                        <form
                          className="flex flex-wrap items-center gap-1.5"
                          onSubmit={(event) => {
                            event.preventDefault();
                            void handleRenameAgent(agent);
                          }}
                        >
                          <Input
                            aria-label={t("settings.cloud.agents.renameAria", {
                              name: agent.title || agent.agentId,
                            })}
                            value={editingAgentTitle}
                            onChange={(event) =>
                              setEditingAgentTitle(event.target.value)
                            }
                            disabled={acting}
                            className="h-7 max-w-[200px] text-xs"
                          />
                          <Button
                            type="submit"
                            size="xs"
                            variant="primary"
                            disabled={acting || !editingAgentTitle.trim()}
                          >
                            {t("settings.cloud.agents.save")}
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            aria-label={t("settings.cloud.agents.cancel")}
                            disabled={acting}
                            onClick={() => {
                              setEditingAgentId(null);
                              setEditingAgentTitle("");
                            }}
                          >
                            <X size={12} aria-hidden="true" />
                          </Button>
                        </form>
                      ) : (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Bot
                            size={14}
                            className="shrink-0 text-ink-secondary"
                            aria-hidden="true"
                          />
                          <span className="settings-row-label">
                            {agent.title || agent.agentId}
                          </span>
                          {isCurrent && (
                            <Badge variant="accent">
                              {t("settings.cloud.agents.badgeCurrent")}
                            </Badge>
                          )}
                          {isDefault && (
                            <Badge variant="outline">
                              {t("settings.cloud.agents.badgeDefault")}
                            </Badge>
                          )}
                          <Badge variant="outline">
                            {agent.sourceKind === "local_imported"
                              ? t("settings.cloud.agents.badgeImported")
                              : t("settings.cloud.agents.badgeCloud")}
                          </Badge>
                        </div>
                      )}
                      <div className="settings-row-desc font-mono break-all">
                        {agent.agentId}
                        {agent.region ? ` · ${agent.region}` : ""}
                        {agent.status ? ` · ${agent.status}` : ""}
                      </div>
                    </div>

                    <div className="settings-row-control">
                      {!isConfirmingDelete ? (
                        <div className="flex flex-wrap items-center gap-1">
                          {!isCurrent && (
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              disabled={busy || Boolean(agentActingId)}
                              onClick={() => void handleSwitchAgent(agent)}
                            >
                              {t("settings.cloud.agents.switchUse")}
                            </Button>
                          )}
                          {isWebCloudWorkspace && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              title={t("settings.cloud.agents.openInNewTabTitle")}
                              onClick={() => {
                                window.open(
                                  webHref,
                                  "_blank",
                                  "noopener,noreferrer",
                                );
                              }}
                            >
                              <ExternalLink size={12} aria-hidden="true" />
                              {t("settings.cloud.agents.openInNewTab")}
                            </Button>
                          )}
                          {!isDefault && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={busy || Boolean(agentActingId)}
                              onClick={() => void handleSetDefaultAgent(agent)}
                            >
                              <Star size={12} aria-hidden="true" />
                              {t("settings.cloud.agents.setDefault")}
                            </Button>
                          )}
                          {!isEditing && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={busy || Boolean(agentActingId)}
                              onClick={() => {
                                setEditingAgentId(agent.agentId);
                                setEditingAgentTitle(agent.title || "");
                              }}
                            >
                              <Pencil size={12} aria-hidden="true" />
                              {t("settings.cloud.agents.rename")}
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="xs"
                            variant="destructive-ghost"
                            disabled={
                              busy || Boolean(agentActingId) || !canDelete
                            }
                            title={
                              canDelete
                                ? t("settings.cloud.agents.deleteTitle")
                                : t("settings.cloud.agents.deleteDisabledTitle")
                            }
                            onClick={() =>
                              setConfirmDeleteAgentId(agent.agentId)
                            }
                          >
                            <Trash2 size={12} aria-hidden="true" />
                            {t("settings.cloud.agents.delete")}
                          </Button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant="secondary"
                            disabled={acting}
                            onClick={() => setConfirmDeleteAgentId(null)}
                          >
                            {t("settings.cloud.agents.cancel")}
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="destructive"
                            disabled={acting}
                            onClick={() => void handleDeleteAgent(agent)}
                          >
                            {acting
                              ? t("settings.cloud.agents.deleting")
                              : t("settings.cloud.agents.confirmDelete")}
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </SettingsGroup>

        {cloudBridge && onOpenLocalUpload && hasFreeImportSlot && agentsData && (
          <div className="settings-dashed-callout">
            <div className="flex min-w-0 items-center gap-2.5">
              <Laptop
                size={16}
                className="shrink-0 text-ink-secondary"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <div className="settings-row-label">
                  {t("settings.cloud.agents.uploadBannerTitle")}
                </div>
                <div className="settings-row-desc">
                  {t("settings.cloud.agents.uploadBannerDesc")}
                </div>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy || Boolean(agentActingId)}
              onClick={onOpenLocalUpload}
            >
              <Upload size={13} aria-hidden="true" />
              {t("settings.cloud.agents.uploadLocal")}
            </Button>
          </div>
        )}
      </>
    );
  }

  if (!cloudBridge) {
    if (isWebCloudWorkspace) {
      return (
        <section
          className="settings-stack"
          aria-label={t("settings.cloud.panelAria")}
        >
          <SettingsPageHeader
            title={t("settings.dialog.nav.cloud")}
            description={t("settings.dialog.cloud.desc")}
            scope="account"
            actions={
              <Badge variant="accent">
                <Cloud size={12} aria-hidden="true" />
                {webAccount
                  ? webAccount.label
                  : t("settings.cloud.agents.badgeCloud")}
              </Badge>
            }
          />
          {webAccount && (
            <SettingsGroup title={t("settings.cloud.accountsHeading")}>
              <SettingsRow
                label={webAccount.label}
                description={
                  webAccount.workspaceAgentId
                    ? t("settings.cloud.nodes.workspaceId", {
                        id: webAccount.workspaceAgentId,
                      })
                    : undefined
                }
              />
            </SettingsGroup>
          )}
          <CloudIdentitiesGroup active={active} isWebMode />
          {renderAgentsGroup()}
          {renderDevicesPointer()}
        </section>
      );
    }
    return (
      <section
        className="settings-stack"
        aria-label={t("settings.cloud.panelAria")}
      >
        <SettingsPageHeader
          title={t("settings.dialog.nav.cloud")}
          description={t("settings.dialog.cloud.desc")}
        />
        <SettingsInlineBanner tone="info">
          {t("settings.cloud.desktopOnly")}
        </SettingsInlineBanner>
      </section>
    );
  }

  const displayError = actionError || state?.error || "";

  return (
    <section
      className="settings-stack"
      aria-label={t("settings.cloud.panelAria")}
    >
      <SettingsPageHeader
        title={t("settings.dialog.nav.cloud")}
        description={t("settings.dialog.cloud.desc")}
        actions={
          state && (
            <Badge variant={isCloudMode ? "accent" : "outline"}>
              {isCloudMode ? (
                <>
                  <Cloud size={12} aria-hidden="true" />
                  {state.account
                    ? formatCloudAccountLabel(state.account)
                    : t("settings.cloud.agents.badgeCloud")}
                </>
              ) : (
                <>
                  <Laptop size={12} aria-hidden="true" />
                  {t("settings.cloud.badgeLocal")}
                </>
              )}
            </Badge>
          )
        }
      />

      {displayError && (
        <SettingsInlineBanner tone="error">{displayError}</SettingsInlineBanner>
      )}

      <SettingsGroup
        title={t("settings.cloud.accountsHeading")}
        description={t("settings.cloud.desc")}
        actions={
          accounts.length > 0 &&
          !state?.loginFlow && (
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={busy || accounts.length >= 20}
              onClick={() =>
                void runAction(
                  () => cloudBridge.startLogin({ prompt: "select_account" }),
                  t("settings.cloud.error.startLogin"),
                )
              }
            >
              <Plus size={12} aria-hidden="true" />
              {t("settings.cloud.addAccount")}
            </Button>
          )
        }
      >
        {state?.loginFlow && (
          <div className="settings-row-embed space-y-2">
            <SettingsInlineBanner tone="info">
              <div className="font-medium text-ink">
                {accounts.length > 0
                  ? t("settings.cloud.loginFlowAdding")
                  : t("settings.cloud.loginFlowInitial")}
              </div>
              {state.loginFlow.userCode && (
                <div className="mt-1">
                  {t("settings.cloud.userCodeLabel")}
                  <code className="rounded bg-canvas px-1.5 py-0.5 font-mono text-ink">
                    {state.loginFlow.userCode}
                  </code>
                </div>
              )}
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      () =>
                        window.morphzDesktop!.openExternal!(
                          state.loginFlow!.authorizeUrl,
                        ),
                      t("settings.cloud.error.openAuthorizeUrl"),
                    )
                  }
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  {t("settings.cloud.reopenBrowser")}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void copyAuthorizeUrl(state.loginFlow!.authorizeUrl)
                  }
                >
                  {copiedUrl ? (
                    <Check size={12} aria-hidden="true" />
                  ) : (
                    <Copy size={12} aria-hidden="true" />
                  )}
                  {copiedUrl
                    ? t("settings.cloud.copiedLink")
                    : t("settings.cloud.copyLink")}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      () => cloudBridge.cancelLogin(),
                      t("settings.cloud.error.cancelLogin"),
                    )
                  }
                >
                  {t("settings.cloud.cancelLogin")}
                </Button>
              </div>
            </SettingsInlineBanner>
          </div>
        )}

        {accounts.length === 0
          ? !state?.loginFlow && (
              <SettingsRow
                label={t("settings.cloud.personalAccount")}
                description={t("settings.cloud.personalAccountDesc")}
                control={
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void runAction(
                        () => cloudBridge.startLogin(),
                        t("settings.cloud.error.startLogin"),
                      )
                    }
                  >
                    <Cloud size={14} aria-hidden="true" />
                    {t("settings.cloud.signInGithub")}
                  </Button>
                }
              />
            )
          : accounts.map((item) => {
              const isViewing = item.id === effectiveSelectedId;
              const isActive = item.id === activeAccountId;
              const isActiveCloudItem = Boolean(isCloudMode && isActive);
              const needsInvite = item.account.inviteRequired;
              return (
                <div
                  key={item.id}
                  className="settings-row-item"
                  data-selected={isViewing ? "true" : undefined}
                  data-active={isActiveCloudItem ? "true" : undefined}
                >
                  <Button
                    type="button"
                    variant="ghost"
                    className="settings-account-select"
                    aria-pressed={isViewing}
                    onClick={() => setSelectedAccountId(item.id)}
                  >
                    <span
                      className="desktop-cloud-status-dot"
                      data-mode={isActiveCloudItem ? "cloud" : "local"}
                      aria-hidden="true"
                    />
                    <span className="settings-account-meta">
                      <strong>{formatCloudAccountLabel(item.account)}</strong>
                      <small>{item.account.workspaceAgentId}</small>
                    </span>
                    {isActiveCloudItem && (
                      <Badge variant="accent">
                        {t("settings.cloud.agents.badgeCurrent")}
                      </Badge>
                    )}
                    {!isActiveCloudItem && isActive && !isCloudMode && (
                      <Badge variant="outline">
                        {t("settings.cloud.badgePrepared")}
                      </Badge>
                    )}
                    {needsInvite && (
                      <Badge variant="warning">
                        {t("settings.cloud.badgePendingInvite")}
                      </Badge>
                    )}
                  </Button>
                  <div className="settings-row-control">
                    {isActiveCloudItem ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        disabled={busy || state?.lockedToArgs}
                        onClick={() => void switchToLocalMode()}
                      >
                        {t("settings.cloud.switchToLocal")}
                      </Button>
                    ) : (
                      !needsInvite && (
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          disabled={busy || state?.lockedToArgs}
                          onClick={() => void switchToCloudAccount(item.id)}
                        >
                          {t("settings.cloud.useAccount")}
                        </Button>
                      )
                    )}
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      aria-label={t("settings.cloud.logoutAria", {
                        login: item.account.githubLogin ?? formatCloudAccountLabel(item.account),
                      })}
                      disabled={busy}
                      onClick={() =>
                        void runAction(
                          () => cloudBridge.logout(item.id),
                          t("settings.cloud.error.logout"),
                        )
                      }
                    >
                      <LogOut size={12} aria-hidden="true" />
                      {t("settings.cloud.logout")}
                    </Button>
                  </div>
                </div>
              );
            })}

        {selectedEntry && selectedAccount?.inviteRequired && (
          <div className="settings-row-embed">
            <SettingsInlineBanner tone="warning">
              <div>
                {t("settings.cloud.invitePrefix")}
                <strong className="text-ink">
                  {formatCloudAccountLabel(selectedAccount)}
                </strong>
                {t("settings.cloud.inviteSuffix")}
              </div>
              <form
                className="mt-2 flex flex-wrap items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void runAction(async () => {
                    await cloudBridge.redeemInvite(
                      inviteCode,
                      selectedEntry.id,
                    );
                    setInviteCode("");
                  }, t("settings.cloud.error.redeemInvite"));
                }}
              >
                <Input
                  aria-label={t("settings.cloud.inviteCodeAria")}
                  value={inviteCode}
                  onChange={(event) => setInviteCode(event.target.value)}
                  placeholder="AI-XXXX-XXXX"
                  disabled={busy}
                  className="h-8 max-w-[220px] font-mono uppercase"
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={busy || !inviteCode.trim()}
                >
                  {t("settings.cloud.enableCloud")}
                </Button>
              </form>
            </SettingsInlineBanner>
          </div>
        )}
      </SettingsGroup>

      {selectedEntry && selectedAccount && (
        <CloudIdentitiesGroup
          accountId={selectedEntry.id}
          active={active}
          isWebMode={false}
          onChanged={() => void cloudBridge.refreshState(selectedEntry.id)}
        />
      )}

      {selectedEntry &&
        selectedAccount &&
        !selectedAccount.inviteRequired &&
        renderAgentsGroup()}

      {renderDevicesPointer()}
    </section>
  );
}
