import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Cloud,
  FolderOpen,
  Laptop,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import type { WorkspaceClient } from "../../client.js";
import { CloudSandboxPanel } from "../../AddExecutionNodeDialog.js";
import { scopeCloudFetch } from "../../cloud-workspace-agent.js";
import { invalidateExecutionTargetsCache } from "../../ComposerSessionPermissions.js";
import { LocalExecutionNodesSettings } from "../../LocalExecutionNodesSettings.js";
import { MobilePairingSettings } from "./MobilePairingSettings.js";
import type {
  CloudEdgeNodeSummary,
  DesktopCloudAccountSummary,
  DesktopCloudState,
  DesktopEdgeLocalLease,
  DesktopEdgeStateKind,
} from "../../desktop.js";
import { Badge, Button, Input, Switch } from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";
import { intlLocale } from "../../i18n/format.js";
import {
  SettingsGroup,
  SettingsInlineBanner,
  SettingsPageHeader,
  SettingsRow,
} from "./SettingsPrimitives.js";

function getEdgeStatusLabel(state: DesktopEdgeStateKind): string {
  switch (state) {
    case "off":
      return t("settings.cloud.edgeStatus.off");
    case "paired_stopped":
      return t("settings.cloud.edgeStatus.pairedStopped");
    case "managed_online":
      return t("settings.cloud.edgeStatus.managedOnline");
    case "attached_external":
      return t("settings.cloud.edgeStatus.attachedExternal");
    case "pairing":
      return t("settings.cloud.edgeStatus.pairing");
    case "downloading":
      return t("settings.cloud.edgeStatus.downloading");
    case "error":
      return t("settings.cloud.edgeStatus.error");
  }
}

function errorMessage(cause: unknown, fallback: string) {
  if (cause instanceof Error && cause.message) {
    if (cause.message.includes("No handler registered for 'cloud:")) {
      return t("settings.cloud.error.desktopOutdated");
    }
    return cause.message;
  }
  return fallback;
}

function formatNodeTimestamp(value?: string | null): string {
  if (!value) return "";
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "";
  return new Date(time).toLocaleString(intlLocale());
}

/**
 * Unified Execution Nodes settings panel across all runtime modes:
 * - Local desktop mode: LAN/Tailscale/VPN listener + paired remote nodes
 * - Desktop cloud mode: this computer node, cloud sandbox, all cloud nodes, local leases
 * - Web cloud workspace: cloud sandbox + all cloud nodes
 */
export function ExecutionNodesSettings({
  client,
  active,
  onBusy,
  onAddExecutionNode,
  onOpenCloud,
}: {
  client: WorkspaceClient;
  active: boolean;
  onBusy?: (busy: boolean) => void;
  onAddExecutionNode?: () => void;
  onOpenCloud?: () => void;
}) {
  useLocale();
  const cloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  const localEdge =
    typeof window !== "undefined" ? window.morphzDesktop?.localEdge : undefined;
  const isWebCloudWorkspace =
    !cloudBridge && Boolean(client.boot?.capabilities.cloudWorkspaceProjection);

  const [cloudState, setCloudState] = useState<DesktopCloudState | null>(null);
  const [cloudNodes, setCloudNodes] = useState<CloudEdgeNodeSummary[] | null>(
    null,
  );
  const [sandboxNodeId, setSandboxNodeId] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [nodesLoading, setNodesLoading] = useState(false);
  const [nodesError, setNodesError] = useState("");
  const [confirmRemoveNodeId, setConfirmRemoveNodeId] = useState<string | null>(
    null,
  );
  const [removingNodeId, setRemovingNodeId] = useState<string | null>(null);
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [editingNodeName, setEditingNodeName] = useState("");
  const [renamingNodeId, setRenamingNodeId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [leases, setLeases] = useState<DesktopEdgeLocalLease[] | null>(null);
  const [leasesLoaded, setLeasesLoaded] = useState(false);

  useEffect(() => {
    onBusy?.(busy || Boolean(removingNodeId) || Boolean(renamingNodeId));
  }, [busy, removingNodeId, renamingNodeId, onBusy]);

  useEffect(() => () => onBusy?.(false), [onBusy]);

  useEffect(() => {
    if (!cloudBridge || !active) return;
    let alive = true;
    void cloudBridge
      .state()
      .then((initial) => {
        if (alive) setCloudState(initial);
      })
      .catch((cause) => {
        if (alive) {
          setActionError(
            errorMessage(cause, t("settings.cloud.error.readState")),
          );
        }
      });
    const unsubscribe = cloudBridge.onState((next) => {
      if (alive) setCloudState(next);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [cloudBridge, active]);

  const accounts = useMemo<DesktopCloudAccountSummary[]>(() => {
    if (Array.isArray(cloudState?.accounts) && cloudState.accounts.length > 0) {
      return cloudState.accounts;
    }
    if (cloudState?.hasSession && cloudState.account) {
      return [
        {
          id:
            cloudState.activeAccountId ||
            cloudState.account.workspaceAgentId ||
            `u-${cloudState.account.githubId}`,
          account: cloudState.account,
          expiresAt: null,
          edge: {
            enabled: cloudState.edge?.enabled ?? true,
            workspaceDir: cloudState.edge?.workspaceDir ?? "",
            lockWorkspace: cloudState.edge?.lockWorkspace ?? false,
            credentialPath: cloudState.edge?.credentialPath ?? null,
          },
        },
      ];
    }
    return [];
  }, [cloudState]);

  const activeAccountId =
    cloudState?.activeAccountId ??
    (cloudState?.hasSession ? accounts[0]?.id ?? null : null);
  const activeEntry =
    accounts.find((item) => item.id === activeAccountId) ?? null;
  const activeAccount = activeEntry?.account ?? null;
  const isDesktopCloudActive = Boolean(
    cloudBridge && cloudState?.mode === "cloud" && activeEntry,
  );
  const isCloudNodesMode = isWebCloudWorkspace || isDesktopCloudActive;
  const activeAccountIdRef = useRef<string | null>(activeAccountId);
  activeAccountIdRef.current = activeAccountId;

  const canListCloudNodes = Boolean(
    active &&
      (isWebCloudWorkspace ||
        (isDesktopCloudActive && activeAccount && !activeAccount.inviteRequired)),
  );

  const fetchCloudNodes = useCallback(
    async (cursor?: string) => {
      const requestAccountId = activeAccountIdRef.current;
      setNodesLoading(true);
      setNodesError("");
      try {
        let pageData: {
          sandboxNodeId?: string | null;
          nextCursor?: string | null;
          nodes: CloudEdgeNodeSummary[];
        };
        if (cloudBridge) {
          pageData = await cloudBridge.listEdgeNodes(
            cursor,
            requestAccountId ?? undefined,
          );
        } else {
          const qs = cursor
            ? `?limit=50&cursor=${encodeURIComponent(cursor)}`
            : "";
          const res = await scopeCloudFetch(`/api/cloud/edge/nodes${qs}`, {
            method: "GET",
            credentials: "same-origin",
          });
          if (!res.ok) {
            const payload = (await res.json().catch(() => ({}))) as {
              error?: { message?: string };
              message?: string;
            };
            throw new Error(
              payload?.error?.message ||
                payload?.message ||
                t("settings.cloud.error.listNodesHttp", { status: res.status }),
            );
          }
          pageData = (await res.json()) as {
            sandboxNodeId?: string | null;
            nextCursor?: string | null;
            nodes: CloudEdgeNodeSummary[];
          };
        }
        if (cloudBridge && activeAccountIdRef.current !== requestAccountId) {
          return;
        }
        const activeList = (
          Array.isArray(pageData.nodes) ? pageData.nodes : []
        ).filter((node) => node && node.status !== "revoked" && !node.revoked_at);
        setSandboxNodeId(pageData.sandboxNodeId ?? null);
        setNextCursor(pageData.nextCursor ?? null);
        setCloudNodes((prev) => {
          if (!cursor || !prev) return activeList;
          const seen = new Set(prev.map((item) => item.id));
          return [...prev, ...activeList.filter((item) => !seen.has(item.id))];
        });
      } catch (cause) {
        if (cloudBridge && activeAccountIdRef.current !== requestAccountId) {
          return;
        }
        setNodesError(
          errorMessage(cause, t("settings.cloud.error.listNodes")),
        );
      } finally {
        if (!cloudBridge || activeAccountIdRef.current === requestAccountId) {
          setNodesLoading(false);
        }
      }
    },
    [cloudBridge],
  );

  useEffect(() => {
    if (!canListCloudNodes) {
      setCloudNodes(null);
      setSandboxNodeId(null);
      setNextCursor(null);
      return;
    }
    void fetchCloudNodes();
    const onTargetsChanged = () => {
      void fetchCloudNodes();
    };
    window.addEventListener("morphz:execution-targets-changed", onTargetsChanged);
    return () => {
      window.removeEventListener(
        "morphz:execution-targets-changed",
        onTargetsChanged,
      );
    };
  }, [canListCloudNodes, activeAccountId, fetchCloudNodes]);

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

  async function loadLeases() {
    if (!cloudBridge) return;
    await runAction(async () => {
      const next = await cloudBridge.listEdgeLocalLeases();
      setLeases(next);
      setLeasesLoaded(true);
    }, t("settings.cloud.error.readLeases"));
  }

  async function removeCloudNode(node: CloudEdgeNodeSummary) {
    const requestAccountId = activeAccountIdRef.current;
    setRemovingNodeId(node.id);
    setNodesError("");
    try {
      if (cloudBridge) {
        await cloudBridge.revokeEdgeNode(
          node.id,
          node.revision,
          requestAccountId ?? undefined,
        );
      } else {
        const res = await scopeCloudFetch(
          `/api/cloud/edge/nodes/${encodeURIComponent(node.id)}`,
          {
            method: "DELETE",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(
              typeof node.revision === "number"
                ? { expected_revision: node.revision }
                : {},
            ),
          },
        );
        if (!res.ok && res.status !== 404) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: { message?: string };
            message?: string;
          };
          throw new Error(
            payload?.error?.message ||
              payload?.message ||
              t("settings.cloud.error.removeNodeHttp", { status: res.status }),
          );
        }
      }
      if (cloudBridge && activeAccountIdRef.current !== requestAccountId) {
        return;
      }
      setCloudNodes((prev) =>
        prev ? prev.filter((item) => item.id !== node.id) : prev,
      );
      setConfirmRemoveNodeId((curr) => (curr === node.id ? null : curr));
      if (cloudBridge && cloudState?.edge.nodeId === node.id) {
        setLeases(null);
        setLeasesLoaded(false);
      }
      invalidateExecutionTargetsCache();
    } catch (cause) {
      setNodesError(errorMessage(cause, t("settings.cloud.error.removeNode")));
    } finally {
      setRemovingNodeId(null);
    }
  }

  async function saveNodeRename(node: CloudEdgeNodeSummary) {
    const requestAccountId = activeAccountIdRef.current;
    const trimmed = editingNodeName.trim();
    const nextName = trimmed.length > 0 ? trimmed : null;
    setRenamingNodeId(node.id);
    setNodesError("");
    try {
      let updated: { nodeId: string; name: string | null };
      if (cloudBridge?.renameEdgeNode) {
        updated = await cloudBridge.renameEdgeNode(
          node.id,
          nextName,
          requestAccountId ?? undefined,
        );
      } else {
        const res = await scopeCloudFetch(
          `/api/cloud/edge/nodes/${encodeURIComponent(node.id)}`,
          {
            method: "PATCH",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: nextName }),
          },
        );
        const payload = (await res.json().catch(() => ({}))) as {
          nodeId?: string;
          name?: string | null;
          error?: { message?: string };
          message?: string;
        };
        if (!res.ok) {
          throw new Error(
            payload?.error?.message ||
              payload?.message ||
              t("settings.cloud.error.renameNodeHttp", { status: res.status }),
          );
        }
        updated = {
          nodeId: payload.nodeId || node.id,
          name: payload.name ?? null,
        };
      }
      if (cloudBridge && activeAccountIdRef.current !== requestAccountId) {
        return;
      }
      setCloudNodes((prev) =>
        prev
          ? prev.map((item) =>
              item.id === node.id
                ? { ...item, name: updated.name ?? item.id }
                : item,
            )
          : prev,
      );
      setEditingNodeId(null);
      setEditingNodeName("");
      invalidateExecutionTargetsCache();
    } catch (cause) {
      setNodesError(errorMessage(cause, t("settings.cloud.error.renameNode")));
    } finally {
      setRenamingNodeId(null);
    }
  }

  // Local mode (desktop with localEdge, not currently switched into cloud mode)
  if (!isCloudNodesMode) {
    if (!localEdge) {
      return (
        <section aria-label={t("settings.localNodes.panelAria")}>
          <SettingsPageHeader
            title={t("settings.localNodes.title")}
            description={t("settings.dialog.devices.localDesc")}
          />
          <SettingsInlineBanner tone="info">
            {t("settings.localNodes.unsupported")}
          </SettingsInlineBanner>
        </section>
      );
    }
    return (
      <div className="settings-stack">
        {cloudBridge && cloudState?.hasSession && (
          <SettingsInlineBanner
            tone="info"
            action={
              onOpenCloud && (
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  onClick={onOpenCloud}
                >
                  {t("settings.dialog.devices.switchToCloud")}
                </Button>
              )
            }
          >
            {t("settings.dialog.devices.localModeHint")}
          </SettingsInlineBanner>
        )}
        <LocalExecutionNodesSettings
          active={active}
          onBusy={onBusy}
          onAddExecutionNode={onAddExecutionNode}
        />
        <MobilePairingSettings active={active} onBusy={onBusy} />
      </div>
    );
  }

  const edge = cloudState?.edge;

  return (
    <section
      className="settings-stack"
      aria-label={t("settings.cloud.nodes.panelAria")}
    >
      <SettingsPageHeader
        title={t("settings.cloud.nodes.heading")}
        description={t("settings.dialog.devices.cloudDesc")}
        scope="workspace"
        actions={
          <Badge variant="accent">
            <Cloud size={12} aria-hidden="true" />
            {isDesktopCloudActive && activeAccount
              ? `@${activeAccount.githubLogin}`
              : t("settings.cloud.agents.badgeCloud")}
          </Badge>
        }
      />

      {actionError && (
        <SettingsInlineBanner tone="error">{actionError}</SettingsInlineBanner>
      )}

      {isDesktopCloudActive && activeEntry && edge && cloudBridge && (
        <SettingsGroup
          title={t("settings.cloud.currentComputerNode")}
          scope="device"
        >
          <SettingsRow
            label={t("settings.cloud.autoConnectTitle")}
            description={t("settings.cloud.autoConnectStatus", {
              status: getEdgeStatusLabel(edge.state),
              nodeSuffix: edge.nodeId
                ? t("settings.cloud.autoConnectNodeSuffix", {
                    nodeId: edge.nodeId,
                  })
                : "",
            })}
            control={
              <Switch
                aria-label={t("settings.cloud.autoConnectTitle")}
                checked={edge.enabled}
                disabled={busy}
                onChange={(event) =>
                  void runAction(
                    () =>
                      cloudBridge.setEdgeEnabled(
                        event.target.checked,
                        activeEntry.id,
                      ),
                    t("settings.cloud.error.setEdgeEnabled"),
                  )
                }
              />
            }
          />
          {edge.state === "attached_external" && (
            <div className="settings-row-embed">
              <SettingsInlineBanner
                tone="info"
                action={
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      void runAction(
                        () => cloudBridge.takeOverEdge(),
                        t("settings.cloud.error.takeOverEdge"),
                      )
                    }
                  >
                    {t("settings.cloud.takeOver")}
                  </Button>
                }
              >
                <div>
                  {t("settings.cloud.externalPrefix")}
                  {edge.holderPid
                    ? t("settings.cloud.externalPid", { pid: edge.holderPid })
                    : ""}
                  {t("settings.cloud.externalSuffix")}
                </div>
                {edge.holderWorkspace && (
                  <div className="break-all">
                    {t("settings.cloud.externalWorkspace", {
                      dir: edge.holderWorkspace,
                    })}
                  </div>
                )}
              </SettingsInlineBanner>
            </div>
          )}
          {edge.error && (
            <div className="settings-row-embed">
              <SettingsInlineBanner tone="error">
                {edge.error}
              </SettingsInlineBanner>
            </div>
          )}
          <SettingsRow
            label={t("settings.cloud.defaultWorkspaceDir")}
            description={
              <span className="font-mono break-all">{edge.workspaceDir}</span>
            }
            control={
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  void runAction(
                    () => cloudBridge.chooseEdgeWorkspace(activeEntry.id),
                    t("settings.cloud.error.chooseEdgeWorkspace"),
                  )
                }
              >
                <FolderOpen size={14} aria-hidden="true" />
                {t("settings.cloud.changeDir")}
              </Button>
            }
          />
          <SettingsRow
            label={t("settings.cloud.lockWorkspace")}
            description={t("settings.cloud.lockWorkspaceDesc")}
            control={
              <Switch
                aria-label={t("settings.cloud.lockWorkspace")}
                checked={edge.lockWorkspace}
                disabled={busy}
                onChange={(event) =>
                  void runAction(
                    () =>
                      cloudBridge.setEdgeLockWorkspace(
                        event.target.checked,
                        activeEntry.id,
                      ),
                    t("settings.cloud.error.setEdgeLockWorkspace"),
                  )
                }
              />
            }
          />
          {edge.nodeId && (
            <SettingsRow
              label={t("settings.cloud.removeCurrentComputer")}
              description={t("settings.cloud.removeCurrentComputerDesc")}
              control={
                !confirmRevoke ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive-ghost"
                    disabled={busy}
                    onClick={() => setConfirmRevoke(true)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    {t("settings.cloud.removeThisDevice")}
                  </Button>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      onClick={() => setConfirmRevoke(false)}
                    >
                      {t("settings.cloud.agents.cancel")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          const revokedId = edge.nodeId;
                          const currentRevision = cloudNodes?.find(
                            (item) => item.id === revokedId,
                          )?.revision;
                          await cloudBridge.revokeEdgeNode(
                            revokedId ?? undefined,
                            currentRevision,
                            activeEntry.id,
                          );
                          setConfirmRevoke(false);
                          setLeases(null);
                          setLeasesLoaded(false);
                          if (revokedId) {
                            setCloudNodes((prev) =>
                              prev
                                ? prev.filter((item) => item.id !== revokedId)
                                : prev,
                            );
                          }
                          invalidateExecutionTargetsCache();
                        }, t("settings.cloud.error.revokeCurrentDevice"))
                      }
                    >
                      {t("settings.cloud.nodes.confirmRemove")}
                    </Button>
                  </div>
                )
              }
            />
          )}
        </SettingsGroup>
      )}

      {canListCloudNodes && (
        <div className="settings-group">
          <CloudSandboxPanel
            compact
            onChanged={() => {
              void fetchCloudNodes();
            }}
          />
        </div>
      )}

      <SettingsGroup
        title={t("settings.cloud.nodes.heading")}
        description={t("settings.cloud.nodes.desc")}
        actions={
          <div className="flex items-center gap-1.5">
            {onAddExecutionNode && canListCloudNodes && (
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={
                  busy || Boolean(removingNodeId) || Boolean(renamingNodeId)
                }
                onClick={onAddExecutionNode}
              >
                <Plus size={13} aria-hidden="true" />
                {t("settings.cloud.nodes.add")}
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={
                busy ||
                nodesLoading ||
                Boolean(removingNodeId) ||
                Boolean(renamingNodeId)
              }
              onClick={() => void fetchCloudNodes()}
            >
              <RefreshCw
                size={13}
                className={nodesLoading ? "animate-spin" : undefined}
                aria-hidden="true"
              />
              {t("settings.cloud.agents.refresh")}
            </Button>
          </div>
        }
      >
        {nodesError && (
          <div className="settings-row-embed">
            <SettingsInlineBanner tone="error">
              {nodesError}
            </SettingsInlineBanner>
          </div>
        )}
        {nodesLoading && !cloudNodes ? (
          <div className="settings-row-empty">
            {t("settings.cloud.nodes.loading")}
          </div>
        ) : !cloudNodes?.length ? (
          <div className="settings-row-empty">
            {t("settings.cloud.nodes.empty")}
          </div>
        ) : (
          cloudNodes.map((node) => {
            const isOnline = node.status === "online";
            const isCurrentLocal = Boolean(
              cloudBridge &&
                isDesktopCloudActive &&
                edge?.nodeId &&
                edge.nodeId === node.id,
            );
            const isManagedSandbox =
              sandboxNodeId !== null && sandboxNodeId === node.id;
            const isLegacySandbox =
              !isManagedSandbox && node.name === "Cloud Sandbox";
            const lastSeen = formatNodeTimestamp(node.last_seen_at);
            const confirming = confirmRemoveNodeId === node.id;
            const removing = removingNodeId === node.id;
            const editing = editingNodeId === node.id;
            const renaming = renamingNodeId === node.id;
            return (
              <div key={node.id} className="settings-row-item">
                <div className="settings-row-text">
                  {editing ? (
                    <form
                      className="flex flex-wrap items-center gap-1.5"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void saveNodeRename(node);
                      }}
                    >
                      <Input
                        aria-label={t("settings.cloud.nodes.nameAria")}
                        value={editingNodeName}
                        maxLength={64}
                        disabled={renaming}
                        placeholder={node.id}
                        className="h-7 max-w-[220px] text-xs"
                        onChange={(e) => setEditingNodeName(e.target.value)}
                      />
                      <Button
                        type="submit"
                        size="xs"
                        variant="secondary"
                        disabled={renaming}
                      >
                        <Check size={12} aria-hidden="true" />
                        {t("settings.cloud.agents.save")}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        aria-label={t("settings.cloud.agents.cancel")}
                        disabled={renaming}
                        onClick={() => {
                          setEditingNodeId(null);
                          setEditingNodeName("");
                        }}
                      >
                        <X size={12} aria-hidden="true" />
                      </Button>
                    </form>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Laptop
                        size={14}
                        className="shrink-0 text-ink-secondary"
                        aria-hidden="true"
                      />
                      <span className="settings-row-label truncate">
                        {node.name || node.id}
                      </span>
                      <Badge variant={isOnline ? "accent" : "outline"}>
                        {isOnline
                          ? t("settings.cloud.nodes.online")
                          : t("settings.cloud.nodes.offline")}
                      </Badge>
                      {isCurrentLocal && (
                        <Badge variant="default">
                          {t("settings.cloud.nodes.thisComputer")}
                        </Badge>
                      )}
                      {isManagedSandbox && (
                        <Badge variant="outline">
                          {t("settings.cloud.nodes.cloudSandbox")}
                        </Badge>
                      )}
                      {isLegacySandbox && (
                        <Badge variant="outline">
                          {t("settings.cloud.nodes.legacyCloudSandbox")}
                        </Badge>
                      )}
                    </div>
                  )}
                  <div className="settings-row-desc font-mono break-all">
                    {node.id}
                    {node.platform ? ` · ${node.platform}` : ""}
                    {lastSeen
                      ? t("settings.cloud.nodes.lastSeen", { time: lastSeen })
                      : ""}
                  </div>
                </div>
                <div className="settings-row-control">
                  {isManagedSandbox ? null : !confirming ? (
                    <div className="flex items-center gap-1">
                      {!editing && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={
                            busy ||
                            Boolean(removingNodeId) ||
                            Boolean(renamingNodeId)
                          }
                          onClick={() => {
                            setEditingNodeId(node.id);
                            setEditingNodeName(node.name || "");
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
                          busy ||
                          Boolean(removingNodeId) ||
                          Boolean(renamingNodeId)
                        }
                        onClick={() => setConfirmRemoveNodeId(node.id)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        {t("settings.cloud.nodes.remove")}
                      </Button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        disabled={removing}
                        onClick={() => setConfirmRemoveNodeId(null)}
                      >
                        {t("settings.cloud.agents.cancel")}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive"
                        disabled={removing}
                        onClick={() => void removeCloudNode(node)}
                      >
                        {removing
                          ? t("settings.cloud.nodes.removing")
                          : t("settings.cloud.nodes.confirmRemove")}
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
        {nextCursor && (
          <div className="settings-row-embed flex justify-center">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={busy || nodesLoading || Boolean(removingNodeId)}
              onClick={() => void fetchCloudNodes(nextCursor)}
            >
              {t("settings.cloud.nodes.loadMore")}
            </Button>
          </div>
        )}
      </SettingsGroup>

      {isDesktopCloudActive && cloudBridge && edge && (
        <SettingsGroup
          title={t("settings.cloud.leasesHeading")}
          scope="device"
          actions={
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy || !edge.credentialPath}
              onClick={() => void loadLeases()}
            >
              <ShieldCheck size={13} aria-hidden="true" />
              {leasesLoaded
                ? t("settings.cloud.agents.refresh")
                : t("settings.cloud.viewLeases")}
            </Button>
          }
        >
          {!leasesLoaded ? (
            <div className="settings-row-empty">
              {t("settings.cloud.leasesDesc")}
            </div>
          ) : !leases?.length ? (
            <div className="settings-row-empty">
              {t("settings.cloud.leasesEmpty")}
            </div>
          ) : (
            leases.map((lease) => (
              <SettingsRow
                key={lease.id}
                label={
                  <span>
                    {lease.capabilities.join(", ") || lease.capability} ·{" "}
                    {lease.scope_id}
                  </span>
                }
                description={
                  <>
                    {t("settings.cloud.leaseExpires", {
                      time: new Date(lease.expires_at).toLocaleString(
                        intlLocale(),
                      ),
                    })}
                    {lease.revoked_at ? t("settings.cloud.leaseRevoked") : ""}
                  </>
                }
                control={
                  !lease.revoked_at && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          const updated =
                            await cloudBridge.revokeEdgeLocalLease(lease.id);
                          setLeases(updated);
                        }, t("settings.cloud.error.revokeLease"))
                      }
                    >
                      {t("settings.cloud.revoke")}
                    </Button>
                  )
                }
              />
            ))
          )}
        </SettingsGroup>
      )}
    </section>
  );
}
