import { useCallback, useEffect, useRef, useState } from "react";
import { Laptop, Plus, RefreshCw, Trash2 } from "lucide-react";
import { invalidateExecutionTargetsCache } from "./ComposerSessionPermissions.js";
import type {
  DesktopLocalEdgeState,
  LocalEdgeNodeSummary,
} from "./desktop.js";
import { buildLocalServerUrlPreview } from "./edge-pairing-commands.js";
import {
  Badge,
  Button,
  FieldError,
  Input,
  Separator,
  Switch,
} from "./components/ui/index.js";

function localEdgeErrorMessage(cause: unknown, fallback: string) {
  if (cause instanceof Error && cause.message) {
    if (cause.message.includes("No handler registered for 'local-edge:")) {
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

export function LocalExecutionNodesSettings({
  active = true,
  onBusy,
  onAddExecutionNode,
}: {
  active?: boolean;
  onBusy?: (busy: boolean) => void;
  onAddExecutionNode?: () => void;
}) {
  const localEdge = window.morphzDesktop?.localEdge;
  const [relayState, setRelayState] = useState<DesktopLocalEdgeState | null>(
    null,
  );
  const [hostInput, setHostInput] = useState("");
  const [hostDirty, setHostDirty] = useState(false);
  const [hostError, setHostError] = useState("");
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayError, setRelayError] = useState("");

  const [nodes, setNodes] = useState<LocalEdgeNodeSummary[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [nodesLoading, setNodesLoading] = useState(false);
  const [nodesError, setNodesError] = useState("");
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const hostDirtyRef = useRef(hostDirty);
  hostDirtyRef.current = hostDirty;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onBusy?.(false);
    };
  }, [onBusy]);

  useEffect(() => {
    onBusy?.(relayBusy || Boolean(removingId));
  }, [relayBusy, removingId, onBusy]);

  const fetchNodes = useCallback(
    async (cursor?: string) => {
      if (!localEdge) return;
      setNodesLoading(true);
      setNodesError("");
      try {
        const page = await localEdge.listNodes(cursor);
        if (!mountedRef.current) return;
        const activeList = (
          Array.isArray(page.nodes) ? page.nodes : []
        ).filter(
          (node) => node && node.status !== "revoked" && !node.revoked_at,
        );
        setNextCursor(page.nextCursor ?? null);
        setNodes((prev) => {
          if (!cursor || !prev) return activeList;
          const seen = new Set(prev.map((item) => item.id));
          return [
            ...prev,
            ...activeList.filter((item) => !seen.has(item.id)),
          ];
        });
      } catch (cause) {
        if (!mountedRef.current) return;
        setNodesError(
          localEdgeErrorMessage(cause, "读取已接入执行节点失败，请稍后重试。"),
        );
      } finally {
        if (mountedRef.current) {
          setNodesLoading(false);
        }
      }
    },
    [localEdge],
  );

  useEffect(() => {
    if (!localEdge || !active) return;
    let alive = true;
    void localEdge
      .state()
      .then((next) => {
        if (!alive) return;
        setRelayState(next);
        if (!hostDirtyRef.current) {
          setHostInput(next.selectedHost ?? "");
        }
      })
      .catch((cause) => {
        if (!alive) return;
        setRelayError(
          localEdgeErrorMessage(cause, "未能读取本机执行节点接入状态。"),
        );
      });
    const unsubscribe = localEdge.onState((next) => {
      if (!alive) return;
      setRelayState(next);
      if (!hostDirtyRef.current) {
        setHostInput(next.selectedHost ?? "");
      }
    });
    void fetchNodes();
    const onTargetsChanged = () => {
      void fetchNodes();
    };
    window.addEventListener("morphz:execution-targets-changed", onTargetsChanged);
    return () => {
      alive = false;
      unsubscribe();
      window.removeEventListener(
        "morphz:execution-targets-changed",
        onTargetsChanged,
      );
    };
  }, [localEdge, active, fetchNodes]);

  if (!localEdge) {
    return (
      <section aria-label="执行节点设置面板">
        <header>
          <h2>执行节点</h2>
        </header>
        <p className="settings-note">当前环境不支持在本机管理远程执行节点。</p>
      </section>
    );
  }

  async function toggleRelay(enabled: boolean) {
    if (!localEdge) return;
    setRelayBusy(true);
    setRelayError("");
    try {
      const next = await localEdge.setEnabled(enabled);
      if (mountedRef.current) setRelayState(next);
    } catch (cause) {
      if (mountedRef.current) {
        setRelayError(
          localEdgeErrorMessage(
            cause,
            enabled ? "开启本机接入服务失败。" : "关闭本机接入服务失败。",
          ),
        );
      }
    } finally {
      if (mountedRef.current) setRelayBusy(false);
    }
  }

  async function applyPreferredHost(value: string) {
    if (!localEdge) return;
    const trimmed = value.trim();
    const port = relayState?.listeningPort ?? relayState?.port ?? 48220;
    if (trimmed && !buildLocalServerUrlPreview(trimmed, port)) {
      setHostError("请输入有效的局域网 IP、域名或完整 http(s):// 地址");
      return;
    }
    setHostError("");
    setRelayBusy(true);
    setRelayError("");
    try {
      const next = await localEdge.setPreferredHost(trimmed || null);
      if (mountedRef.current) {
        setRelayState(next);
        setHostDirty(false);
        setHostInput(next.selectedHost ?? trimmed);
      }
    } catch (cause) {
      if (mountedRef.current) {
        setRelayError(localEdgeErrorMessage(cause, "保存本机接入地址失败。"));
      }
    } finally {
      if (mountedRef.current) setRelayBusy(false);
    }
  }

  async function refreshHosts() {
    if (!localEdge) return;
    setRelayBusy(true);
    setRelayError("");
    try {
      const next = await localEdge.refreshHosts();
      if (mountedRef.current) {
        setRelayState(next);
        if (!hostDirtyRef.current) {
          setHostInput(next.selectedHost ?? "");
        }
      }
    } catch (cause) {
      if (mountedRef.current) {
        setRelayError(localEdgeErrorMessage(cause, "刷新网卡地址失败。"));
      }
    } finally {
      if (mountedRef.current) setRelayBusy(false);
    }
  }

  async function removeNode(node: LocalEdgeNodeSummary) {
    if (!localEdge) return;
    if (typeof node.revision !== "number") {
      setNodesError("缺少节点版本信息，请刷新节点列表后重试。");
      return;
    }
    setRemovingId(node.id);
    setNodesError("");
    try {
      await localEdge.revokeNode(node.id, node.revision);
      if (!mountedRef.current) return;
      setNodes((prev) =>
        prev ? prev.filter((item) => item.id !== node.id) : prev,
      );
      setConfirmRemoveId((curr) => (curr === node.id ? null : curr));
      invalidateExecutionTargetsCache();
    } catch (cause) {
      if (mountedRef.current) {
        setNodesError(
          localEdgeErrorMessage(cause, "移除执行节点失败，请稍后重试。"),
        );
      }
    } finally {
      if (mountedRef.current) setRemovingId(null);
    }
  }

  const runningBadge = relayState?.running && relayState.listeningPort
    ? {
        label: `已开启 · 端口 ${relayState.listeningPort}`,
        variant: "accent" as const,
      }
    : relayState?.enabled
      ? { label: "待机中", variant: "outline" as const }
      : { label: "未开启", variant: "outline" as const };

  return (
    <section aria-label="执行节点设置面板">
      <header className="flex items-center justify-between gap-2">
        <h2>执行节点</h2>
        <Badge variant={runningBadge.variant}>
          <Laptop size={12} className="mr-1" aria-hidden="true" />
          {runningBadge.label}
        </Badge>
      </header>

      <p className="settings-note">
        即使未登录云端账号，也可以让局域网、Tailscale 或 VPN 中网络互通的其他电脑直接连接到当前电脑并作为执行节点。
      </p>

      {relayError && <FieldError className="mt-2">{relayError}</FieldError>}
      {relayState?.error && !relayError && (
        <FieldError className="mt-2">{relayState.error}</FieldError>
      )}

      <Separator className="my-3" />

      <div className="space-y-3">
        <div className="settings-row">
          <span>
            允许远程节点连接本机
            <small>
              仅在本机监听执行节点接入协议，不会对外开放其他管理接口。
            </small>
          </span>
          <Switch
            checked={Boolean(relayState?.enabled)}
            disabled={relayBusy || !relayState?.available}
            aria-label="允许远程节点连接本机"
            onChange={(e) => void toggleRelay(e.target.checked)}
          />
        </div>

        <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">
              本机可达地址
            </span>
            <Button
              size="xs"
              variant="ghost"
              disabled={relayBusy}
              onClick={() => void refreshHosts()}
            >
              <RefreshCw
                size={12}
                className={relayBusy ? "animate-spin mr-1" : "mr-1"}
                aria-hidden="true"
              />
              刷新地址
            </Button>
          </div>

          {relayState && relayState.hosts.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {relayState.hosts.map((host) => {
                const selected = hostInput.trim() === host.address;
                return (
                  <Button
                    key={host.address}
                    type="button"
                    size="xs"
                    variant={selected ? "secondary" : "outline"}
                    disabled={relayBusy}
                    onClick={() => {
                      setHostInput(host.address);
                      setHostDirty(true);
                      void applyPreferredHost(host.address);
                    }}
                  >
                    {host.label} ({host.address})
                  </Button>
                );
              })}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label="自定义本机接入地址"
              className="flex-1 min-w-[200px]"
              value={hostInput}
              maxLength={256}
              disabled={relayBusy}
              placeholder="输入局域网 IP、Tailscale IP 或完整 http(s):// 地址"
              onChange={(e) => {
                setHostInput(e.target.value);
                setHostDirty(true);
                setHostError("");
              }}
              onBlur={() => {
                if (hostDirty && hostInput.trim()) {
                  void applyPreferredHost(hostInput);
                }
              }}
            />
            {hostDirty && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={relayBusy}
                onClick={() => void applyPreferredHost(hostInput)}
              >
                应用地址
              </Button>
            )}
          </div>
          {hostError && <FieldError>{hostError}</FieldError>}
          {relayState?.serverUrl && !hostError && (
            <div className="font-mono text-[11px] text-muted-foreground break-all">
              当前配对目标：{relayState.serverUrl}
            </div>
          )}
        </div>
      </div>

      <Separator className="my-3" />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="settings-subheading m-0">已接入的执行节点</h3>
        <div className="flex flex-wrap items-center gap-1.5">
          {onAddExecutionNode && (
            <Button
              size="sm"
              variant="outline"
              disabled={relayBusy || Boolean(removingId)}
              onClick={onAddExecutionNode}
            >
              <Plus size={14} className="mr-1" aria-hidden="true" />
              添加节点
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={relayBusy || nodesLoading || Boolean(removingId)}
            onClick={() => void fetchNodes()}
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
        管理直接连接到本机的其他电脑，可查看在线状态或移除不再使用的节点。
      </p>

      {nodesError && <FieldError className="mt-2">{nodesError}</FieldError>}
      {nodesLoading && !nodes ? (
        <p className="settings-note">正在加载执行节点…</p>
      ) : !nodes?.length ? (
        <p className="settings-note">暂无已接入的远程执行节点。</p>
      ) : (
        <ul className="mt-2 space-y-2">
          {nodes.map((node) => {
            const isOnline = node.status === "online";
            const lastSeen = formatNodeTimestamp(node.last_seen_at);
            const confirming = confirmRemoveId === node.id;
            const removing = removingId === node.id;
            return (
              <li
                key={node.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground truncate">
                      {node.name || node.id}
                    </span>
                    <Badge variant={isOnline ? "accent" : "outline"}>
                      {isOnline ? "在线" : "离线"}
                    </Badge>
                  </div>
                  <div className="font-mono text-[11px] text-muted-foreground break-all">
                    {node.id}
                    {node.platform ? ` · ${node.platform}` : ""}
                    {lastSeen ? ` · 最后活跃：${lastSeen}` : ""}
                  </div>
                </div>
                {!confirming ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={relayBusy || Boolean(removingId)}
                    onClick={() => setConfirmRemoveId(node.id)}
                  >
                    <Trash2 size={14} className="mr-1" aria-hidden="true" />
                    移除
                  </Button>
                ) : (
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={removing}
                      onClick={() => setConfirmRemoveId(null)}
                    >
                      取消
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={removing}
                      onClick={() => void removeNode(node)}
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
            disabled={relayBusy || nodesLoading || Boolean(removingId)}
            onClick={() => void fetchNodes(nextCursor)}
          >
            加载更多节点
          </Button>
        </div>
      )}
    </section>
  );
}
