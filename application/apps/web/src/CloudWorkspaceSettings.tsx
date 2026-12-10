import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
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
  Trash2,
  X,
} from "lucide-react";
import type { WorkspaceClient } from "./client.js";
import { CloudSandboxPanel } from "./AddExecutionNodeDialog.js";
import { invalidateExecutionTargetsCache } from "./ComposerSessionPermissions.js";
import { writeDesktopCloudModeHint } from "./StartupButterflyStage.js";
import { clearStartupScopeHint } from "./startup-preload-hint.js";
import { useShowDesktopCloudEntry } from "./desktop-cloud-entry.js";
import type {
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

const edgeStatusLabel: Record<DesktopEdgeStateKind, string> = {
  off: "未开启",
  paired_stopped: "未运行",
  managed_online: "运行中",
  attached_external: "运行中（后台服务）",
  pairing: "连接中…",
  downloading: "正在下载执行组件…",
  error: "连接异常",
};

function errorMessage(cause: unknown, fallback: string) {
  if (cause instanceof Error && cause.message) {
    if (cause.message.includes("No handler registered for 'cloud:")) {
      return "桌面端主进程尚未更新，请完全退出 Morphz（⌘Q）并重新打开后再试。";
    }
    return cause.message;
  }
  return fallback;
}

function formatNodeTimestamp(value?: string | null): string {
  if (!value) return "";
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "";
  return new Date(time).toLocaleString();
}

export function CloudWorkspaceSettings({
  client,
  onBusy,
  onAddExecutionNode,
}: {
  client?: WorkspaceClient;
  onBusy?: (busy: boolean) => void;
  onAddExecutionNode?: () => void;
}) {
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

  useEffect(() => {
    onBusy?.(busy || Boolean(removingNodeId) || Boolean(renamingNodeId));
  }, [busy, removingNodeId, renamingNodeId, onBusy]);

  useEffect(() => {
    if (!isWebCloudWorkspace) return;
    const controller = new AbortController();
    void fetch("/api/cloud/account", {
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
          setActionError(errorMessage(cause, "未能读取云端状态。"));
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
          const res = await fetch(`/api/cloud/edge/nodes${qs}`, {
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
                `读取云端执行节点列表失败（HTTP ${res.status}）`,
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
          errorMessage(cause, "未能读取云端已绑定执行节点列表。"),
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
        const res = await fetch(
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
              `移除执行节点失败（HTTP ${res.status}）`,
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
      setNodesError(errorMessage(cause, "移除云端执行节点失败。"));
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
        const res = await fetch(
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
              `重命名执行节点失败（HTTP ${res.status}）`,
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
      setNodesError(errorMessage(cause, "重命名云端执行节点失败。"));
    } finally {
      setRenamingNodeId(null);
    }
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
              切换到 @{selectedAccount.githubLogin} 并开启云端模式后，可管理其云端沙盒与添加新设备。
            </p>
          )
        )}
        <Separator className="my-3" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="settings-subheading m-0">执行节点</h3>
          <div className="flex flex-wrap items-center gap-1.5">
            {onAddExecutionNode && canManageLiveSandbox && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || Boolean(removingNodeId) || Boolean(renamingNodeId)}
                onClick={onAddExecutionNode}
              >
                <Plus size={14} className="mr-1" aria-hidden="true" />
                添加节点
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
              刷新
            </Button>
          </div>
        </div>
        <p className="settings-note">
          管理已接入的电脑与云端沙盒，可重命名或移除不再使用的设备。
        </p>
        {nodesError && <FieldError className="mt-2">{nodesError}</FieldError>}
        {nodesLoading && !cloudNodes ? (
          <p className="settings-note">正在加载执行节点…</p>
        ) : !cloudNodes?.length ? (
          <p className="settings-note">暂无已接入的执行节点。</p>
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
                          aria-label="节点名称"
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
                          保存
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
                          {isOnline ? "在线" : "离线"}
                        </Badge>
                        {isCurrentLocal && <Badge variant="default">当前电脑</Badge>}
                        {isManagedSandbox && <Badge variant="outline">云端沙盒</Badge>}
                        {isLegacySandbox && <Badge variant="outline">旧云端沙盒</Badge>}
                      </div>
                    )}
                    <div className="font-mono text-[11px] text-muted-foreground break-all">
                      {node.id}
                      {node.platform ? ` · ${node.platform}` : ""}
                      {lastSeen ? ` · 最后活跃：${lastSeen}` : ""}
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
                          重命名
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy || Boolean(removingNodeId) || Boolean(renamingNodeId)}
                        onClick={() => setConfirmRemoveNodeId(node.id)}
                      >
                        <Trash2 size={14} className="mr-1" aria-hidden="true" />
                        移除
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
                        取消
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={removing}
                        onClick={() => void removeCloudNode(node)}
                      >
                        {removing ? "移除中…" : "确认移除"}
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
              加载更多节点
            </Button>
          </div>
        )}
      </>
    );
  }

  if (!cloudBridge) {
    if (isWebCloudWorkspace) {
      return (
        <section aria-label="执行节点设置面板">
          <header className="flex items-center justify-between gap-2">
            <h2>执行节点</h2>
            <Badge variant="accent">
              <Cloud size={12} className="mr-1" aria-hidden="true" />
              {webAccount ? `@${webAccount.githubLogin}` : "云端"}
            </Badge>
          </header>
          {webAccount && (
            <div className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-sm">
              <div className="flex flex-col gap-0.5">
                <strong>@{webAccount.githubLogin}</strong>
                {webAccount.workspaceAgentId && (
                  <small className="text-xs text-muted-foreground">
                    工作空间 ID：{webAccount.workspaceAgentId}
                  </small>
                )}
              </div>
            </div>
          )}
          <p className="settings-note">
            查看当前账号下的云端沙盒和已接入设备。
          </p>
          {renderCloudNodesSection()}
        </section>
      );
    }
    return (
      <section aria-label="云端账号设置面板">
        <header>
          <h2>云端账号</h2>
        </header>
        <p className="settings-note">当前仅支持在桌面端应用中配置云端账号。</p>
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
      if (!navigator.clipboard?.writeText) {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText(url);
      setCopiedUrl(true);
    } catch {
      setActionError("无法复制授权链接，请手动点击「重新打开浏览器」。");
    }
  }

  async function loadLeases() {
    if (!cloudBridge) return;
    await runAction(async () => {
      const next = await cloudBridge.listEdgeLocalLeases();
      setLeases(next);
      setLeasesLoaded(true);
    }, "未能读取本机临时能力授权列表。");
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
    }, "切换云端账号失败。");
  }

  async function switchToLocalMode() {
    if (!cloudBridge) return;
    await runAction(async () => {
      clearStartupScopeHint();
      writeDesktopCloudModeHint("local");
      await cloudBridge.switchMode("local");
    }, "切换到本地模式失败。");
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
    <section aria-label="云端账号设置面板">
      <header className="flex items-center justify-between gap-2">
        <h2>云端账号</h2>
        {state && (
          <Badge variant={isCloudMode ? "accent" : "outline"}>
            {isCloudMode ? (
              <>
                <Cloud size={12} className="mr-1" aria-hidden="true" />
                {state.account ? `@${state.account.githubLogin}` : "云端"}
              </>
            ) : (
              <>
                <Laptop size={12} className="mr-1" aria-hidden="true" />
                本地
              </>
            )}
          </Badge>
        )}
      </header>

      <p className="settings-note">
        桌面端保留截屏、语音、内置浏览器和打开本机文件等能力。支持登录多个云端账号并按账号分别配置本机执行节点。
      </p>

      {displayError && (
        <FieldError className="mt-2">{displayError}</FieldError>
      )}

      <Separator className="my-3" />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="settings-subheading m-0">已登录账号</h3>
        {accounts.length > 0 && !state?.loginFlow && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy || accounts.length >= 20}
            onClick={() =>
              void runAction(
                () => cloudBridge.startLogin({ prompt: "select_account" }),
                "未能发起云端登录。",
              )
            }
          >
            <Plus size={14} className="mr-1" aria-hidden="true" />
            添加账号
          </Button>
        )}
      </div>

      {state?.loginFlow && (
        <div className="mt-2 rounded-lg border border-border bg-muted/40 p-3 text-xs space-y-2">
          <div className="font-medium text-foreground">
            {accounts.length > 0
              ? "正在添加新的云端账号，请在浏览器中选择或登录要添加的 GitHub 账号"
              : "请在浏览器中完成 GitHub 授权登录"}
          </div>
          {state.loginFlow.userCode && (
            <div className="text-muted-foreground">
              授权确认码：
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
                  "无法打开授权链接。",
                )
              }
            >
              <ExternalLink size={14} className="mr-1.5" aria-hidden="true" />
              重新打开浏览器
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
              {copiedUrl ? "已复制链接" : "复制链接"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void runAction(
                  () => cloudBridge.cancelLogin(),
                  "取消登录失败。",
                )
              }
            >
              取消登录
            </Button>
          </div>
        </div>
      )}

      {accounts.length === 0 ? (
        !state?.loginFlow && (
          <div className="mt-2 settings-row">
            <span>
              个人云端账号
              <small>登录后可随时在「本地」与「云端」之间切换。</small>
            </span>
            <Button
              variant="default"
              size="sm"
              disabled={busy}
              onClick={() =>
                void runAction(
                  () => cloudBridge.startLogin(),
                  "未能发起云端登录。",
                )
              }
            >
              <Cloud size={14} className="mr-1.5" aria-hidden="true" />
              使用 GitHub 登录云端
            </Button>
          </div>
        )
      ) : (
        <ul className="cloud-account-list" aria-label="已登录云端账号">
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
                  {isActiveCloudItem && <Badge variant="accent">当前使用</Badge>}
                  {!isActiveCloudItem && isActive && !isCloudMode && (
                    <Badge variant="outline">已备选</Badge>
                  )}
                  {needsInvite && <Badge variant="outline">待激活</Badge>}
                </Button>
                <div className="cloud-account-actions">
                  {isActiveCloudItem ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy || state?.lockedToArgs}
                      onClick={() => void switchToLocalMode()}
                    >
                      切回本地
                    </Button>
                  ) : (
                    !needsInvite && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || state?.lockedToArgs}
                        onClick={() => void switchToCloudAccount(item.id)}
                      >
                        使用此账号
                      </Button>
                    )
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`退出 @${item.account.githubLogin}`}
                    disabled={busy}
                    onClick={() =>
                      void runAction(
                        () => cloudBridge.logout(item.id),
                        "退出云端账号失败。",
                      )
                    }
                  >
                    <LogOut size={14} className="mr-1" aria-hidden="true" />
                    退出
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
            在侧边栏顶部显示云端入口
            <small>
              关闭后隐藏左上角的云端登录与切换按钮，随时可在此重新开启。
            </small>
          </span>
          <Switch
            aria-label="在侧边栏顶部显示云端入口"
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
              账号配置 · @{selectedAccount.githubLogin}
            </h3>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void runAction(
                  () => cloudBridge.refreshState(selectedEntry.id),
                  "刷新云端状态失败。",
                )
              }
            >
              <RefreshCw size={14} className="mr-1" aria-hidden="true" />
              刷新
            </Button>
          </div>

          {selectedAccount.inviteRequired ? (
            <div className="mt-2 space-y-3 rounded-lg border border-border bg-muted/30 p-3">
              <div className="text-xs text-muted-foreground">
                账号 <strong className="text-foreground">@{selectedAccount.githubLogin}</strong>
                输入邀请码即可启用云端。
              </div>
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void runAction(async () => {
                    await cloudBridge.redeemInvite(inviteCode, selectedEntry.id);
                    setInviteCode("");
                  }, "邀请码激活失败，请检查后重试。");
                }}
              >
                <Input
                  aria-label="内测邀请码"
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
                  启用云端
                </Button>
              </form>
            </div>
          ) : (
            selectedEdgeConfig && (
              <>
                <h4 className="settings-subheading mt-3">当前电脑节点</h4>

                <div className="settings-row">
                  <span>
                    自动连接当前电脑
                    <small>
                      {isSelectedActiveCloud && edge
                        ? `状态：${edgeStatusLabel[edge.state]}${edge.nodeId ? ` · 节点 ${edge.nodeId}` : ""}`
                        : "切换至此账号并开启云端模式后生效"}
                    </small>
                  </span>
                  <Switch
                    aria-label="自动连接当前电脑"
                    checked={selectedEdgeConfig.enabled}
                    disabled={busy}
                    onChange={(event) =>
                      void runAction(
                        () =>
                          cloudBridge.setEdgeEnabled(
                            event.target.checked,
                            selectedEntry.id,
                          ),
                        "更新本机执行节点开关失败。",
                      )
                    }
                  />
                </div>

                {isSelectedActiveCloud && edge?.state === "attached_external" && (
                  <div className="mt-2 rounded-lg border border-border bg-muted/40 p-3 text-xs space-y-2">
                    <div className="text-foreground">
                      当前电脑已有后台服务在运行
                      {edge.holderPid ? `（PID ${edge.holderPid}）` : ""}
                      ，桌面端已直接复用该连接。
                    </div>
                    {edge.holderWorkspace && (
                      <div className="text-muted-foreground break-all">
                        后台服务工作目录：{edge.holderWorkspace}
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
                            "接管本机执行节点失败。",
                          )
                        }
                      >
                        改由桌面端接管
                      </Button>
                      <span className="text-muted-foreground">
                        停止当前后台服务，改由桌面端直接管理连接。
                      </span>
                    </div>
                  </div>
                )}

                {isSelectedActiveCloud && edge?.error && (
                  <FieldError className="mt-2">{edge.error}</FieldError>
                )}

                <div className="settings-row">
                  <span>
                    默认工作目录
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
                        "更改本机工作目录失败。",
                      )
                    }
                  >
                    <FolderOpen size={14} className="mr-1.5" aria-hidden="true" />
                    更改目录
                  </Button>
                </div>

                <div className="settings-row">
                  <span>
                    限制在工作目录内
                    <small>
                      开启后，任务只能读写指定工作目录内的文件，无法访问目录外的内容。
                    </small>
                  </span>
                  <Switch
                    aria-label="限制在工作目录内"
                    checked={selectedEdgeConfig.lockWorkspace}
                    disabled={busy}
                    onChange={(event) =>
                      void runAction(
                        () =>
                          cloudBridge.setEdgeLockWorkspace(
                            event.target.checked,
                            selectedEntry.id,
                          ),
                        "更新工作目录锁定设置失败。",
                      )
                    }
                  />
                </div>

                {isSelectedActiveCloud && edge?.nodeId && (
                  <div className="settings-row">
                    <span>
                      移除当前电脑
                      <small>
                        移除后将断开当前电脑的连接，后续可随时再次开启。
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
                        移除此设备
                      </Button>
                    ) : (
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busy}
                          onClick={() => setConfirmRevoke(false)}
                        >
                          取消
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
                            }, "移除当前设备失败。")
                          }
                        >
                          确认移除
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                {isSelectedActiveCloud && (
                  <>
                    <Separator className="my-3" />
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="settings-subheading m-0">本机临时授权</h3>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy || !selectedEdgeConfig.credentialPath}
                        onClick={() => void loadLeases()}
                      >
                        <ShieldCheck size={14} className="mr-1" aria-hidden="true" />
                        {leasesLoaded ? "刷新" : "查看授权记录"}
                      </Button>
                    </div>
                    {!leasesLoaded ? (
                      <p className="settings-note">
                        查看和管理已授予当前电脑的临时目录及操作权限。
                      </p>
                    ) : !leases?.length ? (
                      <p className="settings-note">暂无本机临时授权。</p>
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
                                到期：{new Date(lease.expires_at).toLocaleString()}
                                {lease.revoked_at ? "（已撤销）" : ""}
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
                                  }, "撤销本机临时授权失败。")
                                }
                              >
                                撤销
                              </Button>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                )}

                {renderCloudNodesSection()}
              </>
            )
          )}
        </>
      )}
    </section>
  );
}
