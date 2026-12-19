import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  Check,
  Cloud,
  Copy,
  ExternalLink,
  FolderOpen,
  Laptop,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Star,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { WorkspaceClient } from "./client.js";
import { copyText } from "./clipboard-text.js";
import { CloudSandboxPanel } from "./AddExecutionNodeDialog.js";
import {
  buildWorkspaceAgentHref,
  readWorkspaceAgentMeta,
  scopeCloudFetch,
} from "./cloud-workspace-agent.js";
import { invalidateExecutionTargetsCache } from "./ComposerSessionPermissions.js";
import { writeDesktopCloudModeHint } from "./StartupButterflyStage.js";
import { clearStartupScopeHint } from "./startup-preload-hint.js";
import { useShowDesktopCloudEntry } from "./desktop-cloud-entry.js";
import type {
  CloudAgentListResponse,
  CloudAgentSummary,
  CloudEdgeNodeSummary,
  DesktopCloudAccountSummary,
  DesktopCloudState,
  DesktopEdgeLocalLease,
  DesktopEdgeStateKind,
} from "./desktop.js";
import {
  Badge,
  Button,
  FieldError,
  Input,
  Separator,
  Switch,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import { intlLocale } from "./i18n/format.js";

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

export function CloudWorkspaceSettings({
  client,
  onBusy,
  onAddExecutionNode,
  onOpenLocalUpload,
}: {
  client?: WorkspaceClient;
  onBusy?: (busy: boolean) => void;
  onAddExecutionNode?: () => void;
  onOpenLocalUpload?: () => void;
}) {
  useLocale();
  const cloudBridge = window.morphzDesktop?.cloud;
  const isWebCloudWorkspace =
    !cloudBridge && Boolean(client?.boot?.capabilities.cloudWorkspaceProjection);
  const [state, setState] = useState<DesktopCloudState | null>(null);
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const [inviteCode, setInviteCode] = useState("");
  const [leases, setLeases] = useState<DesktopEdgeLocalLease[] | null>(null);
  const [leasesLoaded, setLeasesLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [actionError, setActionError] = useState("");
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [cloudNodes, setCloudNodes] = useState<CloudEdgeNodeSummary[] | null>(null);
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
  const [webAccount, setWebAccount] = useState<{
    githubLogin: string;
    workspaceAgentId?: string;
  } | null>(null);
  const [showSidebarCloudEntry, setShowSidebarCloudEntry] =
    useShowDesktopCloudEntry();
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
  const [confirmDeleteAgentId, setConfirmDeleteAgentId] = useState<string | null>(
    null,
  );

  useEffect(() => {
    onBusy?.(
      busy ||
        Boolean(removingNodeId) ||
        Boolean(renamingNodeId) ||
        Boolean(agentActingId),
    );
  }, [busy, removingNodeId, renamingNodeId, agentActingId, onBusy]);

  useEffect(() => {
    if (!isWebCloudWorkspace) return;
    const controller = new AbortController();
    void scopeCloudFetch("/api/cloud/account", {
      method: "GET",
      credentials: "same-origin",
      redirect: "error",
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (controller.signal.aborted || !data?.user?.githubLogin) return;
        setWebAccount({
          githubLogin: String(data.user.githubLogin),
          workspaceAgentId:
            typeof data.workspaceAgentId === "string"
              ? data.workspaceAgentId
              : undefined,
        });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [isWebCloudWorkspace]);

  useEffect(() => () => onBusy?.(false), [onBusy]);

  useEffect(() => {
    if (!cloudBridge) return;
    let active = true;
    void cloudBridge
      .state()
      .then((initial) => {
        if (active) setState(initial);
      })
      .catch((cause) => {
        if (active) {
          setActionError(
            errorMessage(cause, t("settings.cloud.error.readState")),
          );
        }
      });
    const unsubscribe = cloudBridge.onState((next) => {
      if (active) setState(next);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [cloudBridge]);

  const accounts = useMemo<DesktopCloudAccountSummary[]>(() => {
    if (Array.isArray(state?.accounts) && state.accounts.length > 0) {
      return state.accounts;
    }
    if (state?.hasSession && state.account) {
      return [
        {
          id:
            state.activeAccountId ||
            state.account.workspaceAgentId ||
            `u-${state.account.githubId}`,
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
    if (selectedAccountId && accounts.some((item) => item.id === selectedAccountId)) {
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
    setCloudNodes(null);
    setSandboxNodeId(null);
    setNextCursor(null);
    setNodesError("");
    setConfirmRemoveNodeId(null);
    setEditingNodeId(null);
    setEditingNodeName("");
    setLeases(null);
    setLeasesLoaded(false);
    setConfirmRevoke(false);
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
  const isSelectedActive = Boolean(
    selectedEntry && selectedEntry.id === activeAccountId,
  );
  const isSelectedActiveCloud = Boolean(isCloudMode && isSelectedActive);
  const selectedAccount = selectedEntry?.account ?? null;

  const canListCloudNodes = Boolean(
    (cloudBridge && selectedEntry && !selectedAccount?.inviteRequired) ||
      isWebCloudWorkspace,
  );

  const fetchCloudNodes = useCallback(
    async (cursor?: string) => {
      const requestAccountId = effectiveSelectedIdRef.current;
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
        if (cloudBridge && effectiveSelectedIdRef.current !== requestAccountId) {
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
        if (cloudBridge && effectiveSelectedIdRef.current !== requestAccountId) {
          return;
        }
        setNodesError(
          errorMessage(cause, t("settings.cloud.error.listNodes")),
        );
      } finally {
        if (!cloudBridge || effectiveSelectedIdRef.current === requestAccountId) {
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
  }, [canListCloudNodes, effectiveSelectedId, fetchCloudNodes]);

  async function removeCloudNode(node: CloudEdgeNodeSummary) {
    const requestAccountId = effectiveSelectedIdRef.current;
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
              t("settings.cloud.error.removeNodeHttp", {
                status: res.status,
              }),
          );
        }
      }
      if (cloudBridge && effectiveSelectedIdRef.current !== requestAccountId) {
        return;
      }
      setCloudNodes((prev) =>
        prev ? prev.filter((item) => item.id !== node.id) : prev,
      );
      setConfirmRemoveNodeId((curr) => (curr === node.id ? null : curr));
      if (cloudBridge && isSelectedActive && state?.edge.nodeId === node.id) {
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
    const requestAccountId = effectiveSelectedIdRef.current;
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
              t("settings.cloud.error.renameNodeHttp", {
                status: res.status,
              }),
          );
        }
        updated = { nodeId: payload.nodeId || node.id, name: payload.name ?? null };
      }
      if (cloudBridge && effectiveSelectedIdRef.current !== requestAccountId) {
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

  const fetchAgents = useCallback(async () => {
    const requestAccountId = effectiveSelectedIdRef.current;
    if (!canListCloudNodes) return;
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
              t("settings.cloud.error.listAgentsHttp", {
                status: res.status,
              }),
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
  }, [canListCloudNodes, cloudBridge]);

  useEffect(() => {
    if (!canListCloudNodes) {
      setAgentsData(null);
      return;
    }
    void fetchAgents();
  }, [canListCloudNodes, effectiveSelectedId, fetchAgents]);

  async function handleCreateBlankAgent() {
    const requestAccountId = effectiveSelectedIdRef.current;
    const title = newAgentTitle.trim();
    if (!title) return;
    setAgentActingId("create");
    setAgentsError("");
    try {
      if (cloudBridge?.createAgent) {
        await cloudBridge.createAgent({ title }, requestAccountId ?? undefined);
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
      await cloudBridge.switchAgent(agent.agentId, requestAccountId ?? undefined, {
        enterCloud: true,
      });
    } catch (cause) {
      setAgentsError(
        errorMessage(cause, t("settings.cloud.error.switchAgent")),
      );
    } finally {
      setAgentActingId(null);
    }
  }

  function renderAgentsSection() {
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
        <Separator className="my-3" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="settings-subheading m-0">
            {t("settings.cloud.agents.heading")}
          </h3>
          <div className="flex flex-wrap items-center gap-1.5">
            {cloudBridge && onOpenLocalUpload && !hasFreeImportSlot && (
              <Button
                size="sm"
                variant="secondary"
                disabled={busy || Boolean(agentActingId)}
                onClick={onOpenLocalUpload}
              >
                <Upload size={13} className="mr-1" aria-hidden="true" />
                {t("settings.cloud.agents.updateLocal")}
              </Button>
            )}
            {canCreateBlankAgent && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || Boolean(agentActingId)}
                title={t("settings.cloud.agents.createBlankTitle")}
                onClick={() => {
                  setAgentsError("");
                  setCreatingAgentOpen((prev) => !prev);
                }}
              >
                <Plus size={13} className="mr-1" aria-hidden="true" />
                {t("settings.cloud.agents.createBlank")}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={busy || agentsLoading}
              onClick={() => void fetchAgents()}
            >
              <RefreshCw
                size={13}
                className={agentsLoading ? "mr-1 animate-spin" : "mr-1"}
                aria-hidden="true"
              />
              {t("settings.cloud.agents.refresh")}
            </Button>
          </div>
        </div>

        {creatingAgentOpen && canCreateBlankAgent && (
          <form
            className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 p-2.5"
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

        {agentsError && <FieldError className="mt-2">{agentsError}</FieldError>}

        {agentsLoading && !agentsData ? (
          <p className="settings-note">{t("settings.cloud.agents.loading")}</p>
        ) : agents.length === 0 ? (
          <p className="settings-note">{t("settings.cloud.agents.empty")}</p>
        ) : (
          <ul
            className="mt-2 space-y-2"
            aria-label={t("settings.cloud.agents.listAria")}
          >
            {agents.map((agent) => {
              const isCurrent = agent.agentId === activeAgentId;
              const isDefault = Boolean(
                agent.isDefault || agent.agentId === agentsData?.defaultAgentId,
              );
              const isEditing = editingAgentId === agent.agentId;
              const isConfirmingDelete = confirmDeleteAgentId === agent.agentId;
              const acting = agentActingId === agent.agentId;
              const webHref = buildWorkspaceAgentHref(agent.agentId, basePath);
              const canDelete = agents.length > 1;
              return (
                <li
                  key={agent.agentId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-1">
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
                          size="sm"
                          variant="primary"
                          disabled={acting || !editingAgentTitle.trim()}
                        >
                          {t("settings.cloud.agents.save")}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={acting}
                          onClick={() => {
                            setEditingAgentId(null);
                            setEditingAgentTitle("");
                          }}
                        >
                          <X size={13} aria-hidden="true" />
                        </Button>
                      </form>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Bot
                          size={14}
                          className="text-muted-foreground shrink-0"
                          aria-hidden="true"
                        />
                        <strong className="text-sm text-foreground">
                          {agent.title || agent.agentId}
                        </strong>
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
                    <div className="font-mono text-[11px] text-muted-foreground break-all">
                      {agent.agentId}
                      {agent.region ? ` · ${agent.region}` : ""}
                      {agent.status ? ` · ${agent.status}` : ""}
                    </div>
                  </div>

                  {!isConfirmingDelete ? (
                    <div className="flex flex-wrap items-center gap-1 shrink-0">
                      {!isCurrent && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy || Boolean(agentActingId)}
                          onClick={() => void handleSwitchAgent(agent)}
                        >
                          {t("settings.cloud.agents.switchUse")}
                        </Button>
                      )}
                      {isWebCloudWorkspace && (
                        <Button
                          size="sm"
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
                          <ExternalLink
                            size={13}
                            className="mr-1"
                            aria-hidden="true"
                          />
                          {t("settings.cloud.agents.openInNewTab")}
                        </Button>
                      )}
                      {!isDefault && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy || Boolean(agentActingId)}
                          onClick={() => void handleSetDefaultAgent(agent)}
                        >
                          <Star
                            size={13}
                            className="mr-1"
                            aria-hidden="true"
                          />
                          {t("settings.cloud.agents.setDefault")}
                        </Button>
                      )}
                      {!isEditing && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy || Boolean(agentActingId)}
                          onClick={() => {
                            setEditingAgentId(agent.agentId);
                            setEditingAgentTitle(agent.title || "");
                          }}
                        >
                          <Pencil
                            size={13}
                            className="mr-1"
                            aria-hidden="true"
                          />
                          {t("settings.cloud.agents.rename")}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy || Boolean(agentActingId) || !canDelete}
                        title={
                          canDelete
                            ? t("settings.cloud.agents.deleteTitle")
                            : t("settings.cloud.agents.deleteDisabledTitle")
                        }
                        onClick={() => setConfirmDeleteAgentId(agent.agentId)}
                      >
                        <Trash2
                          size={13}
                          className="mr-1"
                          aria-hidden="true"
                        />
                        {t("settings.cloud.agents.delete")}
                      </Button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={acting}
                        onClick={() => setConfirmDeleteAgentId(null)}
                      >
                        {t("settings.cloud.agents.cancel")}
                      </Button>
                      <Button
                        size="sm"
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
                </li>
              );
            })}
          </ul>
        )}

        {cloudBridge && onOpenLocalUpload && hasFreeImportSlot && agentsData && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-border bg-muted/20 px-3.5 py-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <Laptop
                size={16}
                className="shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <div className="min-w-0 space-y-0.5 text-xs">
                <div className="font-medium text-foreground">
                  {t("settings.cloud.agents.uploadBannerTitle")}
                </div>
                <p className="text-muted-foreground">
                  {t("settings.cloud.agents.uploadBannerDesc")}
                </p>
              </div>
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || Boolean(agentActingId)}
              onClick={onOpenLocalUpload}
            >
              <Upload size={13} className="mr-1" aria-hidden="true" />
              {t("settings.cloud.agents.uploadLocal")}
            </Button>
          </div>
        )}
      </>
    );
  }

  function renderCloudNodesSection() {
    const canManageLiveSandbox = isWebCloudWorkspace || isSelectedActiveCloud;
    return (
      <>
        <Separator className="my-3" />
        {canManageLiveSandbox ? (
          <CloudSandboxPanel
            compact
            onChanged={() => {
              void fetchCloudNodes();
            }}
          />
        ) : (
          selectedAccount && (
            <p className="settings-note">
              {t("settings.cloud.nodes.switchToManageSandbox", {
                login: selectedAccount.githubLogin,
              })}
            </p>
          )
        )}
        <Separator className="my-3" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="settings-subheading m-0">
            {t("settings.cloud.nodes.heading")}
          </h3>
          <div className="flex flex-wrap items-center gap-1.5">
            {onAddExecutionNode && canManageLiveSandbox && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || Boolean(removingNodeId) || Boolean(renamingNodeId)}
                onClick={onAddExecutionNode}
              >
                <Plus size={14} className="mr-1" aria-hidden="true" />
                {t("settings.cloud.nodes.add")}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || nodesLoading || Boolean(removingNodeId) || Boolean(renamingNodeId)}
              onClick={() => void fetchCloudNodes()}
            >
              <RefreshCw
                size={14}
                className={`mr-1 ${nodesLoading ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              {t("settings.cloud.agents.refresh")}
            </Button>
          </div>
        </div>
        <p className="settings-note">{t("settings.cloud.nodes.desc")}</p>
        {nodesError && <FieldError className="mt-2">{nodesError}</FieldError>}
        {nodesLoading && !cloudNodes ? (
          <p className="settings-note">{t("settings.cloud.nodes.loading")}</p>
        ) : !cloudNodes?.length ? (
          <p className="settings-note">{t("settings.cloud.nodes.empty")}</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {cloudNodes.map((node) => {
              const isOnline = node.status === "online";
              const isCurrentLocal = Boolean(
                cloudBridge &&
                  isSelectedActive &&
                  state?.edge.nodeId &&
                  state.edge.nodeId === node.id,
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
                <li
                  key={node.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-1">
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
                          size="sm"
                          variant="secondary"
                          disabled={renaming}
                        >
                          <Check size={13} className="mr-1" aria-hidden="true" />
                          {t("settings.cloud.agents.save")}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={renaming}
                          onClick={() => {
                            setEditingNodeId(null);
                            setEditingNodeName("");
                          }}
                        >
                          <X size={13} aria-hidden="true" />
                        </Button>
                      </form>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-foreground truncate">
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
                    <div className="font-mono text-[11px] text-muted-foreground break-all">
                      {node.id}
                      {node.platform ? ` · ${node.platform}` : ""}
                      {lastSeen
                        ? t("settings.cloud.nodes.lastSeen", { time: lastSeen })
                        : ""}
                    </div>
                  </div>
                  {isManagedSandbox ? null : !confirming ? (
                    <div className="flex items-center gap-1 shrink-0">
                      {!editing && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy || Boolean(removingNodeId) || Boolean(renamingNodeId)}
                          onClick={() => {
                            setEditingNodeId(node.id);
                            setEditingNodeName(node.name || "");
                          }}
                        >
                          <Pencil size={13} className="mr-1" aria-hidden="true" />
                          {t("settings.cloud.agents.rename")}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy || Boolean(removingNodeId) || Boolean(renamingNodeId)}
                        onClick={() => setConfirmRemoveNodeId(node.id)}
                      >
                        <Trash2 size={14} className="mr-1" aria-hidden="true" />
                        {t("settings.cloud.nodes.remove")}
                      </Button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={removing}
                        onClick={() => setConfirmRemoveNodeId(null)}
                      >
                        {t("settings.cloud.agents.cancel")}
                      </Button>
                      <Button
                        size="sm"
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
                </li>
              );
            })}
          </ul>
        )}
        {nextCursor && (
          <div className="mt-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy || nodesLoading || Boolean(removingNodeId)}
              onClick={() => void fetchCloudNodes(nextCursor)}
            >
              {t("settings.cloud.nodes.loadMore")}
            </Button>
          </div>
        )}
      </>
    );
  }

  if (!cloudBridge) {
    if (isWebCloudWorkspace) {
      return (
        <section aria-label={t("settings.cloud.nodes.panelAria")}>
          <header className="flex items-center justify-between gap-2">
            <h2>{t("settings.cloud.nodes.heading")}</h2>
            <Badge variant="accent">
              <Cloud size={12} className="mr-1" aria-hidden="true" />
              {webAccount
                ? `@${webAccount.githubLogin}`
                : t("settings.cloud.agents.badgeCloud")}
            </Badge>
          </header>
          {webAccount && (
            <div className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-sm">
              <div className="flex flex-col gap-0.5">
                <strong>@{webAccount.githubLogin}</strong>
                {webAccount.workspaceAgentId && (
                  <small className="text-xs text-muted-foreground">
                    {t("settings.cloud.nodes.workspaceId", {
                      id: webAccount.workspaceAgentId,
                    })}
                  </small>
                )}
              </div>
            </div>
          )}
          <p className="settings-note">{t("settings.cloud.nodes.webDesc")}</p>
          {renderAgentsSection()}
          {renderCloudNodesSection()}
        </section>
      );
    }
    return (
      <section aria-label={t("settings.cloud.panelAria")}>
        <header>
          <h2>{t("settings.cloud.title")}</h2>
        </header>
        <p className="settings-note">{t("settings.cloud.desktopOnly")}</p>
      </section>
    );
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

  async function loadLeases() {
    if (!cloudBridge) return;
    await runAction(async () => {
      const next = await cloudBridge.listEdgeLocalLeases();
      setLeases(next);
      setLeasesLoaded(true);
    }, t("settings.cloud.error.readLeases"));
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

  const displayError = actionError || state?.error || "";
  const edge = state?.edge;
  const selectedEdgeConfig =
    isSelectedActive && edge
      ? {
          enabled: edge.enabled,
          workspaceDir: edge.workspaceDir,
          lockWorkspace: edge.lockWorkspace,
          credentialPath: edge.credentialPath,
        }
      : selectedEntry?.edge ?? null;

  return (
    <section aria-label={t("settings.cloud.panelAria")}>
      <header className="flex items-center justify-between gap-2">
        <h2>{t("settings.cloud.title")}</h2>
        {state && (
          <Badge variant={isCloudMode ? "accent" : "outline"}>
            {isCloudMode ? (
              <>
                <Cloud size={12} className="mr-1" aria-hidden="true" />
                {state.account
                  ? `@${state.account.githubLogin}`
                  : t("settings.cloud.agents.badgeCloud")}
              </>
            ) : (
              <>
                <Laptop size={12} className="mr-1" aria-hidden="true" />
                {t("settings.cloud.badgeLocal")}
              </>
            )}
          </Badge>
        )}
      </header>

      <p className="settings-note">{t("settings.cloud.desc")}</p>

      {displayError && (
        <FieldError className="mt-2">{displayError}</FieldError>
      )}

      <Separator className="my-3" />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="settings-subheading m-0">
          {t("settings.cloud.accountsHeading")}
        </h3>
        {accounts.length > 0 && !state?.loginFlow && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy || accounts.length >= 20}
            onClick={() =>
              void runAction(
                () => cloudBridge.startLogin({ prompt: "select_account" }),
                t("settings.cloud.error.startLogin"),
              )
            }
          >
            <Plus size={14} className="mr-1" aria-hidden="true" />
            {t("settings.cloud.addAccount")}
          </Button>
        )}
      </div>

      {state?.loginFlow && (
        <div className="mt-2 rounded-lg border border-border bg-muted/40 p-3 text-xs space-y-2">
          <div className="font-medium text-foreground">
            {accounts.length > 0
              ? t("settings.cloud.loginFlowAdding")
              : t("settings.cloud.loginFlowInitial")}
          </div>
          {state.loginFlow.userCode && (
            <div className="text-muted-foreground">
              {t("settings.cloud.userCodeLabel")}
              <code className="ml-1 rounded bg-background px-1.5 py-0.5 font-mono text-foreground">
                {state.loginFlow.userCode}
              </code>
            </div>
          )}
          <div className="flex flex-wrap gap-2 pt-1">
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void runAction(
                  () => window.morphzDesktop!.openExternal!(state.loginFlow!.authorizeUrl),
                  t("settings.cloud.error.openAuthorizeUrl"),
                )
              }
            >
              <ExternalLink size={14} className="mr-1.5" aria-hidden="true" />
              {t("settings.cloud.reopenBrowser")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void copyAuthorizeUrl(state.loginFlow!.authorizeUrl)}
            >
              {copiedUrl ? (
                <Check size={14} className="mr-1" aria-hidden="true" />
              ) : (
                <Copy size={14} className="mr-1" aria-hidden="true" />
              )}
              {copiedUrl
                ? t("settings.cloud.copiedLink")
                : t("settings.cloud.copyLink")}
            </Button>
            <Button
              size="sm"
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
        </div>
      )}

      {accounts.length === 0 ? (
        !state?.loginFlow && (
          <div className="mt-2 settings-row">
            <span>
              {t("settings.cloud.personalAccount")}
              <small>{t("settings.cloud.personalAccountDesc")}</small>
            </span>
            <Button
              variant="default"
              size="sm"
              disabled={busy}
              onClick={() =>
                void runAction(
                  () => cloudBridge.startLogin(),
                  t("settings.cloud.error.startLogin"),
                )
              }
            >
              <Cloud size={14} className="mr-1.5" aria-hidden="true" />
              {t("settings.cloud.signInGithub")}
            </Button>
          </div>
        )
      ) : (
        <ul
          className="cloud-account-list"
          aria-label={t("settings.cloud.accountsListAria")}
        >
          {accounts.map((item) => {
            const isViewing = item.id === effectiveSelectedId;
            const isActive = item.id === activeAccountId;
            const isActiveCloudItem = Boolean(isCloudMode && isActive);
            const needsInvite = item.account.inviteRequired;
            return (
              <li
                key={item.id}
                className="cloud-account-item"
                data-selected={isViewing ? "true" : undefined}
                data-active={isActiveCloudItem ? "true" : undefined}
              >
                <Button
                  unstyled
                  className="cloud-account-select"
                  aria-pressed={isViewing}
                  onClick={() => setSelectedAccountId(item.id)}
                >
                  <span
                    className="desktop-cloud-status-dot"
                    data-mode={isActiveCloudItem ? "cloud" : "local"}
                    aria-hidden="true"
                  />
                  <span className="cloud-account-meta">
                    <strong>@{item.account.githubLogin}</strong>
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
                    <Badge variant="outline">
                      {t("settings.cloud.badgePendingInvite")}
                    </Badge>
                  )}
                </Button>
                <div className="cloud-account-actions">
                  {isActiveCloudItem ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy || state?.lockedToArgs}
                      onClick={() => void switchToLocalMode()}
                    >
                      {t("settings.cloud.switchToLocal")}
                    </Button>
                  ) : (
                    !needsInvite && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || state?.lockedToArgs}
                        onClick={() => void switchToCloudAccount(item.id)}
                      >
                        {t("settings.cloud.useAccount")}
                      </Button>
                    )
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t("settings.cloud.logoutAria", {
                      login: item.account.githubLogin,
                    })}
                    disabled={busy}
                    onClick={() =>
                      void runAction(
                        () => cloudBridge.logout(item.id),
                        t("settings.cloud.error.logout"),
                      )
                    }
                  >
                    <LogOut size={14} className="mr-1" aria-hidden="true" />
                    {t("settings.cloud.logout")}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {!state?.lockedToArgs && (
        <div className="settings-row mt-2">
          <span>
            {t("settings.cloud.showSidebarEntry")}
            <small>{t("settings.cloud.showSidebarEntryDesc")}</small>
          </span>
          <Switch
            aria-label={t("settings.cloud.showSidebarEntry")}
            checked={showSidebarCloudEntry}
            onChange={(event) =>
              setShowSidebarCloudEntry(event.target.checked)
            }
          />
        </div>
      )}

      {selectedEntry && selectedAccount && (
        <>
          <Separator className="my-3" />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="settings-subheading m-0">
              {t("settings.cloud.accountConfigHeading", {
                login: selectedAccount.githubLogin,
              })}
            </h3>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void runAction(
                  () => cloudBridge.refreshState(selectedEntry.id),
                  t("settings.cloud.error.refreshState"),
                )
              }
            >
              <RefreshCw size={14} className="mr-1" aria-hidden="true" />
              {t("settings.cloud.agents.refresh")}
            </Button>
          </div>

          {selectedAccount.inviteRequired ? (
            <div className="mt-2 space-y-3 rounded-lg border border-border bg-muted/30 p-3">
              <div className="text-xs text-muted-foreground">
                {t("settings.cloud.invitePrefix")}
                <strong className="text-foreground">
                  @{selectedAccount.githubLogin}
                </strong>
                {t("settings.cloud.inviteSuffix")}
              </div>
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void runAction(async () => {
                    await cloudBridge.redeemInvite(inviteCode, selectedEntry.id);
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
                  className="max-w-[220px] font-mono uppercase"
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
            </div>
          ) : (
            selectedEdgeConfig && (
              <>
                <h4 className="settings-subheading mt-3">
                  {t("settings.cloud.currentComputerNode")}
                </h4>

                <div className="settings-row">
                  <span>
                    {t("settings.cloud.autoConnectTitle")}
                    <small>
                      {isSelectedActiveCloud && edge
                        ? t("settings.cloud.autoConnectStatus", {
                            status: getEdgeStatusLabel(edge.state),
                            nodeSuffix: edge.nodeId
                              ? t("settings.cloud.autoConnectNodeSuffix", {
                                  nodeId: edge.nodeId,
                                })
                              : "",
                          })
                        : t("settings.cloud.autoConnectInactive")}
                    </small>
                  </span>
                  <Switch
                    aria-label={t("settings.cloud.autoConnectTitle")}
                    checked={selectedEdgeConfig.enabled}
                    disabled={busy}
                    onChange={(event) =>
                      void runAction(
                        () =>
                          cloudBridge.setEdgeEnabled(
                            event.target.checked,
                            selectedEntry.id,
                          ),
                        t("settings.cloud.error.setEdgeEnabled"),
                      )
                    }
                  />
                </div>

                {isSelectedActiveCloud && edge?.state === "attached_external" && (
                  <div className="mt-2 rounded-lg border border-border bg-muted/40 p-3 text-xs space-y-2">
                    <div className="text-foreground">
                      {t("settings.cloud.externalPrefix")}
                      {edge.holderPid
                        ? t("settings.cloud.externalPid", {
                            pid: edge.holderPid,
                          })
                        : ""}
                      {t("settings.cloud.externalSuffix")}
                    </div>
                    {edge.holderWorkspace && (
                      <div className="text-muted-foreground break-all">
                        {t("settings.cloud.externalWorkspace", {
                          dir: edge.holderWorkspace,
                        })}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button
                        size="sm"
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
                      <span className="text-muted-foreground">
                        {t("settings.cloud.takeOverDesc")}
                      </span>
                    </div>
                  </div>
                )}

                {isSelectedActiveCloud && edge?.error && (
                  <FieldError className="mt-2">{edge.error}</FieldError>
                )}

                <div className="settings-row">
                  <span>
                    {t("settings.cloud.defaultWorkspaceDir")}
                    <small className="break-all">
                      {selectedEdgeConfig.workspaceDir}
                    </small>
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void runAction(
                        () => cloudBridge.chooseEdgeWorkspace(selectedEntry.id),
                        t("settings.cloud.error.chooseEdgeWorkspace"),
                      )
                    }
                  >
                    <FolderOpen size={14} className="mr-1.5" aria-hidden="true" />
                    {t("settings.cloud.changeDir")}
                  </Button>
                </div>

                <div className="settings-row">
                  <span>
                    {t("settings.cloud.lockWorkspace")}
                    <small>{t("settings.cloud.lockWorkspaceDesc")}</small>
                  </span>
                  <Switch
                    aria-label={t("settings.cloud.lockWorkspace")}
                    checked={selectedEdgeConfig.lockWorkspace}
                    disabled={busy}
                    onChange={(event) =>
                      void runAction(
                        () =>
                          cloudBridge.setEdgeLockWorkspace(
                            event.target.checked,
                            selectedEntry.id,
                          ),
                        t("settings.cloud.error.setEdgeLockWorkspace"),
                      )
                    }
                  />
                </div>

                {isSelectedActiveCloud && edge?.nodeId && (
                  <div className="settings-row">
                    <span>
                      {t("settings.cloud.removeCurrentComputer")}
                      <small>
                        {t("settings.cloud.removeCurrentComputerDesc")}
                      </small>
                    </span>
                    {!confirmRevoke ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => setConfirmRevoke(true)}
                      >
                        <Trash2 size={14} className="mr-1" aria-hidden="true" />
                        {t("settings.cloud.removeThisDevice")}
                      </Button>
                    ) : (
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busy}
                          onClick={() => setConfirmRevoke(false)}
                        >
                          {t("settings.cloud.agents.cancel")}
                        </Button>
                        <Button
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
                                selectedEntry.id,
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
                    )}
                  </div>
                )}

                {isSelectedActiveCloud && (
                  <>
                    <Separator className="my-3" />
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="settings-subheading m-0">
                        {t("settings.cloud.leasesHeading")}
                      </h3>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy || !selectedEdgeConfig.credentialPath}
                        onClick={() => void loadLeases()}
                      >
                        <ShieldCheck size={14} className="mr-1" aria-hidden="true" />
                        {leasesLoaded
                          ? t("settings.cloud.agents.refresh")
                          : t("settings.cloud.viewLeases")}
                      </Button>
                    </div>
                    {!leasesLoaded ? (
                      <p className="settings-note">
                        {t("settings.cloud.leasesDesc")}
                      </p>
                    ) : !leases?.length ? (
                      <p className="settings-note">
                        {t("settings.cloud.leasesEmpty")}
                      </p>
                    ) : (
                      <ul className="mt-2 space-y-2">
                        {leases.map((lease) => (
                          <li
                            key={lease.id}
                            className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="font-medium text-foreground truncate">
                                {lease.capabilities.join(", ") || lease.capability} ·{" "}
                                {lease.scope_id}
                              </div>
                              <div className="text-muted-foreground">
                                {t("settings.cloud.leaseExpires", {
                                  time: new Date(
                                    lease.expires_at,
                                  ).toLocaleString(intlLocale()),
                                })}
                                {lease.revoked_at
                                  ? t("settings.cloud.leaseRevoked")
                                  : ""}
                              </div>
                            </div>
                            {!lease.revoked_at && (
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={busy}
                                onClick={() =>
                                  void runAction(async () => {
                                    const updated =
                                      await cloudBridge.revokeEdgeLocalLease(
                                        lease.id,
                                      );
                                    setLeases(updated);
                                  }, t("settings.cloud.error.revokeLease"))
                                }
                              >
                                {t("settings.cloud.revoke")}
                              </Button>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                )}

                {renderAgentsSection()}

                {renderCloudNodesSection()}
              </>
            )
          )}
        </>
      )}
    </section>
  );
}
