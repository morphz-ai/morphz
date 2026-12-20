import { useCallback, useEffect, useRef, useState } from "react";
import { FolderPlus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import type { DirectoryGrant } from "../../../../../packages/core/src/local-files.js";
import type { WorkspaceClient } from "../../client.js";
import {
  applicationCall,
  subscribeWorkspaceDomainChanges,
} from "../../application-transport.js";
import { invalidateDirectoriesListCache } from "../../AgentDirectories.js";
import { Badge, Button } from "../../components/ui/index.js";
import {
  SettingsGroup,
  SettingsInlineBanner,
  SettingsPageHeader,
  SettingsRow,
  SettingsSegmented,
} from "./SettingsPrimitives.js";

type ApprovalMode = "request_approval" | "auto_review" | "full_access";

type CapabilityLeaseItem = {
  id: string;
  revision: number;
  agentId: string;
  scope: string;
  scopeId: string;
  targetId: string;
  capabilities: string[];
  requested: Record<string, unknown>;
  status: string;
  issuedAt: string;
  expiresAt: string;
  revokedAt?: string | null;
  revokeReason?: string | null;
};

type PrincipalAuthoritySnapshot = {
  canManage: boolean;
  approvalMode: ApprovalMode;
  syncApproval: boolean;
  preferencesRevision: number;
  principalPolicy: {
    effective_permission_mode: string;
    effective_sandbox_mode: string;
    effective_reviewer: string;
    revision: number;
  } | null;
  directories: DirectoryGrant[];
  desktopDirectoryPickerSupported: boolean;
  leasesSupported: boolean;
  activeLeasesPreview: CapabilityLeaseItem[];
  hasMoreLeases: boolean;
  nextLeaseCursor: string | null;
};

function formatCapabilities(lease: CapabilityLeaseItem): string {
  const labels = lease.capabilities.map((cap) => {
    if (cap === "filesystem.read") return "读取文件";
    if (cap === "filesystem.write") return "写入文件";
    if (cap === "network") return "联网访问";
    if (cap === "secret_env") return "环境变量";
    if (cap === "exec") return "执行命令";
    if (cap.startsWith("computer_use:app_interaction:")) return "桌面应用操作";
    if (cap.startsWith("computer_use:observe:")) return "屏幕查看";
    if (cap.startsWith("computer_use:")) return "电脑操作";
    return cap;
  });
  return Array.from(new Set(labels)).join("、") || "通用能力";
}

function formatExpiry(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "限时有效";
  const remaining = ms - Date.now();
  if (remaining <= 0) return "已到期";
  const mins = Math.round(remaining / 60000);
  if (mins < 60) return `约 ${mins} 分钟后到期`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `约 ${hours} 小时后到期`;
  return `约 ${Math.round(hours / 24)} 天后到期`;
}

export function PrincipalAuthoritySettings({
  client,
  active,
}: {
  client: WorkspaceClient;
  active: boolean;
}) {
  const identityGeneration = client.boot?.csrfToken ?? "";
  const aliveRef = useRef(true);
  const [snapshot, setSnapshot] = useState<PrincipalAuthoritySnapshot | null>(null);
  const [leases, setLeases] = useState<CapabilityLeaseItem[]>([]);
  const [hasMoreLeases, setHasMoreLeases] = useState(false);
  const [nextLeaseCursor, setNextLeaseCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (!identityGeneration) return;
    setLoading(true);
    setError("");
    try {
      const next = (await applicationCall(
        "principal-authority.read",
        undefined,
        { identityGeneration },
      )) as PrincipalAuthoritySnapshot;
      if (!aliveRef.current) return;
      setSnapshot(next);
      setLeases(next.activeLeasesPreview);
      setHasMoreLeases(next.hasMoreLeases);
      setNextLeaseCursor(next.nextLeaseCursor);
    } catch (err) {
      if (aliveRef.current) {
        setError(err instanceof Error ? err.message : "读取身份权限失败，请重试。");
      }
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [identityGeneration]);

  // Demand-driven: fetch only when this section is actively visible.
  useEffect(() => {
    if (!active || !identityGeneration) return;
    void load();
  }, [active, identityGeneration, load]);

  // Live sync when composer-preferences change from WeChat or composer popover.
  useEffect(() => {
    if (!active || !identityGeneration) return;
    return subscribeWorkspaceDomainChanges((change) => {
      if (change.domains?.includes("composer-preferences")) {
        void load();
      }
    });
  }, [active, identityGeneration, load]);

  async function updatePolicy(mode: ApprovalMode) {
    if (!snapshot || !snapshot.canManage) return;
    setBusyKey("policy");
    setError("");
    setNotice("");
    try {
      const res = (await applicationCall(
        "principal-authority.update-policy",
        {
          mode,
          expectedRevision: snapshot.preferencesRevision,
        },
        { identityGeneration },
      )) as {
        approvalMode: ApprovalMode;
        syncApproval: boolean;
        preferencesRevision: number;
      };
      if (!aliveRef.current) return;
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              approvalMode: res.approvalMode,
              syncApproval: res.syncApproval,
              preferencesRevision: res.preferencesRevision,
            }
          : prev,
      );
      setNotice("默认审批策略已更新，桌面端与微信本人私聊将统一生效。");
    } catch (err) {
      if (aliveRef.current) {
        setError(err instanceof Error ? err.message : "更新审批策略失败，请重试。");
      }
      void load();
    } finally {
      if (aliveRef.current) setBusyKey(null);
    }
  }

  async function addPrincipalDirectory() {
    setBusyKey("dir-add");
    setError("");
    setNotice("");
    try {
      const picker = window.morphzDesktop?.directories?.choosePrincipal;
      if (!picker) throw new Error("当前环境不支持添加本机目录，请在 Morphz 桌面端操作。");
      const added = await picker();
      if (!added || added.length === 0) return;
      invalidateDirectoriesListCache();
      setNotice(`已添加 ${added.length} 个身份全局目录。`);
      await load();
    } catch (err) {
      if (aliveRef.current) {
        setError(err instanceof Error ? err.message : "添加身份全局目录失败。");
      }
    } finally {
      if (aliveRef.current) setBusyKey(null);
    }
  }

  async function revokeDirectory(grant: DirectoryGrant) {
    setBusyKey(`dir:${grant.grantId}`);
    setError("");
    setNotice("");
    try {
      const updated = (await applicationCall(
        "principal-authority.directories.revoke",
        { grantId: grant.grantId },
        { identityGeneration },
      )) as DirectoryGrant[];
      invalidateDirectoriesListCache();
      if (!aliveRef.current) return;
      setSnapshot((prev) => (prev ? { ...prev, directories: updated } : prev));
      setNotice(`已移除身份全局目录「${grant.name}」，并撤销相关活跃写入权限。`);
    } catch (err) {
      if (aliveRef.current) {
        setError(err instanceof Error ? err.message : "移除目录失败，请重试。");
      }
    } finally {
      if (aliveRef.current) setBusyKey(null);
    }
  }

  async function loadMoreLeases() {
    if (!nextLeaseCursor || loadingMore) return;
    setLoadingMore(true);
    setError("");
    try {
      const page = (await applicationCall(
        "principal-authority.leases.list",
        { activeOnly: true, cursor: nextLeaseCursor, limit: 20 },
        { identityGeneration },
      )) as {
        leases: CapabilityLeaseItem[];
        hasMore: boolean;
        nextCursor: string | null;
      };
      if (!aliveRef.current) return;
      setLeases((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...page.leases.filter((item) => !seen.has(item.id))];
      });
      setHasMoreLeases(page.hasMore);
      setNextLeaseCursor(page.nextCursor);
    } catch (err) {
      if (aliveRef.current) {
        setError(err instanceof Error ? err.message : "加载更多租约失败。");
      }
    } finally {
      if (aliveRef.current) setLoadingMore(false);
    }
  }

  async function revokeLease(lease: CapabilityLeaseItem) {
    setBusyKey(`lease:${lease.id}`);
    setError("");
    setNotice("");
    try {
      await applicationCall(
        "principal-authority.leases.revoke",
        { leaseId: lease.id, expectedRevision: lease.revision },
        { identityGeneration },
      );
      if (!aliveRef.current) return;
      setLeases((prev) => prev.filter((item) => item.id !== lease.id));
      setNotice("已撤销该项持久授权。");
    } catch (err) {
      if (aliveRef.current) {
        setError(err instanceof Error ? err.message : "撤销租约失败，请重试。");
      }
    } finally {
      if (aliveRef.current) setBusyKey(null);
    }
  }

  async function revokeAllLeases() {
    setBusyKey("lease-all");
    setError("");
    setNotice("");
    try {
      const res = (await applicationCall(
        "principal-authority.leases.revoke-all",
        {},
        { identityGeneration },
      )) as { revokedCount?: number; hasMore?: boolean };
      if (!aliveRef.current) return;
      setNotice(
        `已撤销 ${res.revokedCount ?? 0} 条活跃授权租约${
          res.hasMore ? "，仍有剩余可再次点击清理。" : "。"
        }`,
      );
      await load();
    } catch (err) {
      if (aliveRef.current) {
        setError(err instanceof Error ? err.message : "批量撤销失败，请重试。");
      }
    } finally {
      if (aliveRef.current) setBusyKey(null);
    }
  }

  const desktopPickerAvailable =
    Boolean(snapshot?.desktopDirectoryPickerSupported) &&
    Boolean(window.morphzDesktop?.directories?.choosePrincipal);

  return (
    <div className="settings-stack">
      <SettingsPageHeader
        title="身份权限"
        description="权限绑定到你的本人身份，而不是某个单独会话。桌面端与微信本人私聊共享以下默认策略、全局目录与持久授权。"
        scope="account"
        actions={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={loading || busyKey !== null}
            onClick={() => void load()}
          >
            <RefreshCw size={14} className={loading ? "animate-spin" : ""} aria-hidden="true" />
            <span>刷新</span>
          </Button>
        }
      />

      {error && (
        <SettingsInlineBanner tone="error" role="alert">
          {error}
        </SettingsInlineBanner>
      )}
      {notice && (
        <SettingsInlineBanner tone="success" role="status">
          {notice}
        </SettingsInlineBanner>
      )}

      <SettingsGroup
        id="settings-card-authority-policy"
        title="默认审批策略"
        description="修改后，你在桌面端与微信本人私聊发起的对话统一按此策略执行，不影响他人协作成员或受邀访客。"
      >
        <SettingsRow
          label={
            <span className="inline-flex items-center gap-2">
              <span>审批方式</span>
              <Badge variant="outline">桌面与微信同步</Badge>
            </span>
          }
          description="普通审批在需要时发起确认；完全访问直接执行本人已授权范围内的操作。"
          control={
            <SettingsSegmented<ApprovalMode>
              ariaLabel="默认审批方式"
              value={snapshot?.approvalMode ?? "request_approval"}
              disabled={!snapshot?.canManage || busyKey !== null}
              options={[
                { value: "request_approval", label: "普通审批" },
                { value: "auto_review", label: "自动审查" },
                { value: "full_access", label: "完全访问" },
              ]}
              onChange={(next) => void updatePolicy(next)}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup
        id="settings-card-authority-directories"
        title="身份全局目录"
        description="授权后，你本人从桌面端或微信发起的本机对话都可直接读写这些目录（最多 8 个），无需在每个对话里重复添加。"
        actions={
          desktopPickerAvailable && snapshot?.canManage ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busyKey !== null || (snapshot?.directories.length ?? 0) >= 8}
              onClick={() => void addPrincipalDirectory()}
            >
              <FolderPlus size={14} aria-hidden="true" />
              <span>添加目录</span>
            </Button>
          ) : undefined
        }
      >
        {snapshot && snapshot.directories.length > 0 ? (
          snapshot.directories.map((dir) => (
            <SettingsRow
              key={dir.grantId}
              label={dir.name}
              description={dir.path}
              control={
                snapshot.canManage ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busyKey !== null}
                    onClick={() => void revokeDirectory(dir)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>移除</span>
                  </Button>
                ) : (
                  <Badge variant="outline">读写</Badge>
                )
              }
            />
          ))
        ) : (
          <SettingsRow
            label={loading ? "正在读取…" : "尚未添加身份全局目录"}
            description={
              desktopPickerAvailable
                ? "点击右上角「添加目录」授权常用工作目录，微信与桌面端都可直接使用。"
                : "请在 Morphz 桌面端添加或管理本机全局目录。"
            }
          />
        )}
      </SettingsGroup>

      <SettingsGroup
        id="settings-card-authority-leases"
        title="已授权能力租约"
        description="通过「本人全局允许」或微信「全局同意」授出的跨会话持久授权，可在此随时查看或撤销。"
        actions={
          snapshot?.canManage && leases.length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busyKey !== null}
              onClick={() => void revokeAllLeases()}
            >
              <span>撤销全部</span>
            </Button>
          ) : undefined
        }
      >
        {snapshot && !snapshot.leasesSupported ? (
          <SettingsRow
            label="当前 Runtime 暂不支持列出身份租约"
            description="升级本机 Runtime 后可在此查看并逐项撤销持久授权。"
          />
        ) : leases.length > 0 ? (
          <>
            {leases.map((lease) => (
              <SettingsRow
                key={lease.id}
                label={
                  <span className="inline-flex items-center gap-2">
                    <ShieldCheck size={14} aria-hidden="true" />
                    <span>{formatCapabilities(lease)}</span>
                  </span>
                }
                description={`执行节点：${lease.targetId} · ${formatExpiry(lease.expiresAt)}`}
                control={
                  snapshot?.canManage ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busyKey !== null}
                      onClick={() => void revokeLease(lease)}
                    >
                      撤销
                    </Button>
                  ) : null
                }
              />
            ))}
            {hasMoreLeases && (
              <SettingsRow
                label="还有更多有效授权租约"
                control={
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={loadingMore}
                    onClick={() => void loadMoreLeases()}
                  >
                    {loadingMore ? "加载中…" : "加载更多"}
                  </Button>
                }
              />
            )}
          </>
        ) : (
          <SettingsRow
            label={loading ? "正在读取…" : "暂无活跃的身份全局租约"}
            description="当你在审批提示中选择「本人全局允许」或微信回复「全局同意」后，会显示在这里。"
          />
        )}
      </SettingsGroup>
    </div>
  );
}
