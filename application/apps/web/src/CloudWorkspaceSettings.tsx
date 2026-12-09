import { useCallback, useEffect, useState } from "react";
import {
  Check,
  Cloud,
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
import type {
  CloudEdgeNodeSummary,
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
  off: "未启用",
  paired_stopped: "已配对，未运行",
  managed_online: "桌面端托管在线",
  attached_external: "已接入本机 CLI / 后台服务",
  pairing: "正在配对…",
  downloading: "正在下载本机执行组件…",
  error: "节点状态异常",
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

function workspaceDisplayHost(origin?: string) {
  if (!origin) return "morphz.ai";
  try {
    return new URL(origin).host || "morphz.ai";
  } catch {
    return "morphz.ai";
  }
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
  const [inviteCode, setInviteCode] = useState("");
  const [leases, setLeases] = useState<DesktopEdgeLocalLease[] | null>(null);
  const [leasesLoaded, setLeasesLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [actionError, setActionError] = useState("");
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
          setActionError(errorMessage(cause, "未能读取云端工作空间状态。"));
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

  const canListCloudNodes = Boolean(
    (cloudBridge &&
      state?.mode === "cloud" &&
      state?.hasSession &&
      !state?.account?.inviteRequired) ||
      isWebCloudWorkspace,
  );

  const fetchCloudNodes = useCallback(
    async (cursor?: string) => {
      setNodesLoading(true);
      setNodesError("");
      try {
        let pageData: {
          sandboxNodeId?: string | null;
          nextCursor?: string | null;
          nodes: CloudEdgeNodeSummary[];
        };
        if (cloudBridge) {
          pageData = await cloudBridge.listEdgeNodes(cursor);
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
        setNodesError(
          errorMessage(cause, "未能读取云端已绑定执行节点列表。"),
        );
      } finally {
        setNodesLoading(false);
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
  }, [canListCloudNodes, fetchCloudNodes]);

  async function removeCloudNode(node: CloudEdgeNodeSummary) {
    setRemovingNodeId(node.id);
    setNodesError("");
    try {
      if (cloudBridge) {
        await cloudBridge.revokeEdgeNode(node.id, node.revision);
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
      setCloudNodes((prev) =>
        prev ? prev.filter((item) => item.id !== node.id) : prev,
      );
      setConfirmRemoveNodeId((curr) => (curr === node.id ? null : curr));
      if (cloudBridge && state?.edge.nodeId === node.id) {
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
    const trimmed = editingNodeName.trim();
    const nextName = trimmed.length > 0 ? trimmed : null;
    setRenamingNodeId(node.id);
    setNodesError("");
    try {
      let updated: { nodeId: string; name: string | null };
      if (cloudBridge?.renameEdgeNode) {
        updated = await cloudBridge.renameEdgeNode(node.id, nextName);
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
    return (
      <>
        <Separator className="my-3" />
        <CloudSandboxPanel
          compact
          onChanged={() => {
            void fetchCloudNodes();
          }}
        />
        <Separator className="my-3" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="settings-subheading m-0">云端已绑定执行节点</h3>
          <div className="flex flex-wrap items-center gap-1.5">
            {onAddExecutionNode && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || Boolean(removingNodeId) || Boolean(renamingNodeId)}
                onClick={onAddExecutionNode}
              >
                <Plus size={14} className="mr-1" aria-hidden="true" />
                {!cloudNodes?.length ? "添加执行节点" : "添加其他电脑"}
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
          查看当前云端工作空间绑定的所有执行设备；可重命名或移除重复及长期离线的旧节点（同步更新可用执行节点列表）。
        </p>
        {nodesError && <FieldError className="mt-2">{nodesError}</FieldError>}
        {nodesLoading && !cloudNodes ? (
          <p className="settings-note">正在加载云端执行节点…</p>
        ) : !cloudNodes?.length ? (
          <p className="settings-note">暂无已绑定的云端执行节点。</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {cloudNodes.map((node) => {
              const isOnline = node.status === "online";
              const isCurrentLocal = Boolean(
                cloudBridge && state?.edge.nodeId && state.edge.nodeId === node.id,
              );
              const isManagedSandbox =
                (sandboxNodeId !== null && sandboxNodeId === node.id) ||
                node.name === "Cloud Sandbox";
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
                        {isManagedSandbox && <Badge variant="outline">托管沙箱</Badge>}
                      </div>
                    )}
                    <div className="font-mono text-[11px] text-muted-foreground break-all">
                      {node.id}
                      {node.platform ? ` · ${node.platform}` : ""}
                      {lastSeen ? ` · 最后活跃：${lastSeen}` : ""}
                    </div>
                  </div>
                  {isManagedSandbox ? (
                    <span className="text-muted-foreground shrink-0">云端托管</span>
                  ) : !confirming ? (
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
        <section aria-label="云端执行节点设置面板">
          <header className="flex items-center justify-between gap-2">
            <h2>云端执行节点</h2>
            <Badge variant="accent">
              <Cloud size={12} className="mr-1" aria-hidden="true" />
              {webAccount ? `@${webAccount.githubLogin}` : "云端工作空间"}
            </Badge>
          </header>
          {webAccount && (
            <div className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-sm">
              <div className="flex flex-col gap-0.5">
                <strong>@{webAccount.githubLogin}</strong>
                {webAccount.workspaceAgentId && (
                  <small className="text-xs text-muted-foreground">
                    空间标识：{webAccount.workspaceAgentId}
                  </small>
                )}
              </div>
            </div>
          )}
          <p className="settings-note">
            查看并管理当前云端个人空间下的所有执行设备，可直接移除重复、换机或长期离线的旧节点。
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

  async function loadLeases() {
    if (!cloudBridge) return;
    await runAction(async () => {
      const next = await cloudBridge.listEdgeLocalLeases();
      setLeases(next);
      setLeasesLoaded(true);
    }, "未能读取本机临时能力授权列表。");
  }

  const displayError = actionError || state?.error || "";
  const isCloudMode = state?.mode === "cloud";
  const workspaceHost = workspaceDisplayHost(state?.workspaceOrigin);
  const account = state?.account;
  const edge = state?.edge;

  return (
    <section aria-label="云端账号设置面板">
      <header className="flex items-center justify-between gap-2">
        <h2>云端账号</h2>
        {state && (
          <Badge variant={isCloudMode ? "accent" : "outline"}>
            {isCloudMode ? (
              <>
                <Cloud size={12} className="mr-1" aria-hidden="true" />
                云端 · {workspaceHost}
              </>
            ) : (
              <>
                <Laptop size={12} className="mr-1" aria-hidden="true" />
                本机工作空间
              </>
            )}
          </Badge>
        )}
      </header>

      <p className="settings-note">
        桌面端始终保留全部原生功能（截屏、语音、内嵌浏览器与本机文件打开）。切换到云端时直接通过
        API 连接个人工作空间，并优先使用当前电脑作为默认执行节点。
      </p>

      {displayError && (
        <FieldError className="mt-2">{displayError}</FieldError>
      )}

      <Separator className="my-3" />

      <h3 className="settings-subheading">工作空间模式与账号</h3>

      {!state?.hasSession ? (
        <div className="mt-2 space-y-2.5">
          {state?.loginFlow ? (
            <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs space-y-2">
              <div className="font-medium text-foreground">
                请在浏览器中完成 GitHub 授权登录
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
          ) : (
            <div className="settings-row">
              <span>
                个人云端账号
                <small>登录后可随时在「本机」与「{workspaceHost}」之间切换。</small>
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
          )}
        </div>
      ) : account?.inviteRequired ? (
        <div className="mt-2 space-y-3 rounded-lg border border-border bg-muted/30 p-3">
          <div className="text-xs text-muted-foreground">
            已登录为 <strong className="text-foreground">@{account.githubLogin}</strong>
            ，请输入内测邀请码以激活个人云端工作空间。
          </div>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void runAction(async () => {
                await cloudBridge.redeemInvite(inviteCode);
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
              激活工作空间
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void runAction(() => cloudBridge.logout(), "退出云端账号失败。")
              }
            >
              <LogOut size={14} className="mr-1" aria-hidden="true" />
              退出云端账号
            </Button>
          </form>
        </div>
      ) : (
        <div className="mt-2 space-y-2">
          <div className="settings-row">
            <span>
              当前云端账号
              <small>
                {account
                  ? `@${account.githubLogin}（工作空间 ${account.workspaceAgentId}）`
                  : state.workspaceOrigin}
              </small>
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void runAction(
                    () => cloudBridge.refreshState(),
                    "刷新云端状态失败。",
                  )
                }
              >
                <RefreshCw size={14} className="mr-1" aria-hidden="true" />
                刷新
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void runAction(
                    () => cloudBridge.logout(),
                    "退出云端账号失败。",
                  )
                }
              >
                <LogOut size={14} className="mr-1" aria-hidden="true" />
                退出云端账号
              </Button>
            </div>
          </div>

          <div className="settings-row">
            <span>
              工作空间切换
              <small>
                {state.lockedToArgs
                  ? "当前通过命令行参数锁定了启动地址，不可切换模式。"
                  : isCloudMode
                    ? "当前正连接个人云端工作空间，可随时切回本机 SQLite。"
                    : "当前使用本机工作空间；切换到云端不会丢失本机数据。"}
              </small>
            </span>
            <Button
              size="sm"
              variant={isCloudMode ? "secondary" : "default"}
              disabled={busy || state.lockedToArgs}
              onClick={() =>
                void runAction(
                  () => cloudBridge.switchMode(isCloudMode ? "local" : "cloud"),
                  "切换工作空间模式失败。",
                )
              }
            >
              {isCloudMode ? "切换回本机工作空间" : "切换到云端工作空间"}
            </Button>
          </div>
        </div>
      )}

      {state?.hasSession && !account?.inviteRequired && edge && (
        <>
          <Separator className="my-3" />
          <h3 className="settings-subheading">本机执行节点（morphz-edge）</h3>

          <div className="settings-row">
            <span>
              自动连接当前电脑
              <small>
                状态：{edgeStatusLabel[edge.state]}
                {edge.nodeId ? ` · 节点 ${edge.nodeId}` : ""}
              </small>
            </span>
            <Switch
              aria-label="自动连接当前电脑"
              checked={edge.enabled}
              disabled={busy}
              onChange={(event) =>
                void runAction(
                  () => cloudBridge.setEdgeEnabled(event.target.checked),
                  "更新本机执行节点开关失败。",
                )
              }
            />
          </div>

          {edge.state === "attached_external" && (
            <div className="mt-2 rounded-lg border border-border bg-muted/40 p-3 text-xs space-y-2">
              <div className="text-foreground">
                检测到已有 <strong>{edge.holderOwner || "cli"}</strong> 进程正在托管此节点
                {edge.holderPid ? `（PID ${edge.holderPid}）` : ""}
                ，桌面端已自动复用同一节点凭据，不会重复配对授权。
              </div>
              {edge.holderWorkspace && (
                <div className="text-muted-foreground break-all">
                  外部进程工作目录：{edge.holderWorkspace}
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
                  由桌面端接管
                </Button>
                <span className="text-muted-foreground">
                  优雅停止原进程并沿用同一份凭据启动桌面端托管。
                </span>
              </div>
            </div>
          )}

          {edge.error && (
            <FieldError className="mt-2">{edge.error}</FieldError>
          )}

          <div className="settings-row">
            <span>
              默认工作目录
              <small className="break-all">{edge.workspaceDir}</small>
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void runAction(
                  () => cloudBridge.chooseEdgeWorkspace(),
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
              锁定工作目录沙箱
              <small>
                开启后将强制执行节点仅可读写工作目录内文件，禁止跨目录访问。
              </small>
            </span>
            <Switch
              aria-label="锁定工作目录沙箱"
              checked={edge.lockWorkspace}
              disabled={busy}
              onChange={(event) =>
                void runAction(
                  () => cloudBridge.setEdgeLockWorkspace(event.target.checked),
                  "更新工作目录锁定设置失败。",
                )
              }
            />
          </div>

          {edge.nodeId && (
            <div className="settings-row">
              <span>
                设备绑定管理
                <small>解绑将吊销当前设备节点凭证并清理本机托管配置。</small>
              </span>
              {!confirmRevoke ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirmRevoke(true)}
                >
                  <Trash2 size={14} className="mr-1" aria-hidden="true" />
                  解绑此设备节点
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
                        );
                        setConfirmRevoke(false);
                        setLeases(null);
                        setLeasesLoaded(false);
                        if (revokedId) {
                          setCloudNodes((prev) =>
                            prev ? prev.filter((item) => item.id !== revokedId) : prev,
                          );
                        }
                        invalidateExecutionTargetsCache();
                      }, "解绑执行节点失败。")
                    }
                  >
                    确认解绑
                  </Button>
                </div>
              )}
            </div>
          )}

          <Separator className="my-3" />
          <div className="flex items-center justify-between gap-2">
            <h3 className="settings-subheading m-0">本机临时能力授权</h3>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || !edge.credentialPath}
              onClick={() => void loadLeases()}
            >
              <ShieldCheck size={14} className="mr-1" aria-hidden="true" />
              {leasesLoaded ? "刷新列表" : "查看授权记录"}
            </Button>
          </div>
          {!leasesLoaded ? (
            <p className="settings-note">
              所有云端发起的本机目录或工具能力授权均集中由本机 morphz-edge 签发与管控。
            </p>
          ) : !leases?.length ? (
            <p className="settings-note">暂无活跃的本机临时授权。</p>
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
                          const updated = await cloudBridge.revokeEdgeLocalLease(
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
          {isCloudMode && renderCloudNodesSection()}
        </>
      )}
    </section>
  );
}
