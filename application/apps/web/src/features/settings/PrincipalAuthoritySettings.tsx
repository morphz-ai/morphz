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
import { t } from "../../i18n/index.js";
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
    if (cap === "filesystem.read") return t("settings.authority.cap.read");
    if (cap === "filesystem.write") return t("settings.authority.cap.write");
    if (cap === "network") return t("settings.authority.cap.network");
    if (cap === "secret_env") return t("settings.authority.cap.secretEnv");
    if (cap === "exec") return t("settings.authority.cap.exec");
    if (cap.startsWith("computer_use:app_interaction:"))
      return t("settings.authority.cap.computerApp");
    if (cap.startsWith("computer_use:observe:"))
      return t("settings.authority.cap.computerObserve");
    if (cap.startsWith("computer_use:"))
      return t("settings.authority.cap.computer");
    return cap;
  });
  return (
    Array.from(new Set(labels)).join(t("settings.authority.cap.separator")) ||
    t("settings.authority.cap.general")
  );
}

function formatExpiry(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return t("settings.authority.expiry.limited");
  const remaining = ms - Date.now();
  if (remaining <= 0) return t("settings.authority.expiry.expired");
  const mins = Math.round(remaining / 60000);
  if (mins < 60) {
    return t("settings.authority.expiry.minutes", { count: mins });
  }
  const hours = Math.round(mins / 60);
  if (hours < 48) {
    return t("settings.authority.expiry.hours", { count: hours });
  }
  return t("settings.authority.expiry.days", {
    count: Math.round(hours / 24),
  });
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
        setError(
          err instanceof Error
            ? err.message
            : t("settings.authority.loadFailed"),
        );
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
      setNotice(t("settings.authority.policyUpdated"));
    } catch (err) {
      if (aliveRef.current) {
        setError(
          err instanceof Error
            ? err.message
            : t("settings.authority.policyUpdateFailed"),
        );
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
      if (!picker) throw new Error(t("settings.authority.pickerUnsupported"));
      const added = await picker();
      if (!added || added.length === 0) return;
      invalidateDirectoriesListCache();
      setNotice(
        t("settings.authority.dirAdded", { count: added.length }),
      );
      await load();
    } catch (err) {
      if (aliveRef.current) {
        setError(
          err instanceof Error
            ? err.message
            : t("settings.authority.dirAddFailed"),
        );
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
      setNotice(
        t("settings.authority.dirRemoved", { name: grant.name }),
      );
    } catch (err) {
      if (aliveRef.current) {
        setError(
          err instanceof Error
            ? err.message
            : t("settings.authority.dirRemoveFailed"),
        );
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
        setError(
          err instanceof Error
            ? err.message
            : t("settings.authority.loadMoreFailed"),
        );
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
      setNotice(t("settings.authority.leaseRevoked"));
    } catch (err) {
      if (aliveRef.current) {
        setError(
          err instanceof Error
            ? err.message
            : t("settings.authority.leaseRevokeFailed"),
        );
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
        t("settings.authority.leasesRevokedAll", {
          count: res.revokedCount ?? 0,
          suffix: res.hasMore
            ? t("settings.authority.leasesRevokedAllMore")
            : t("settings.authority.leasesRevokedAllDone"),
        }),
      );
      await load();
    } catch (err) {
      if (aliveRef.current) {
        setError(
          err instanceof Error
            ? err.message
            : t("settings.authority.leasesRevokeAllFailed"),
        );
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
        title={t("settings.authority.title")}
        description={t("settings.authority.desc")}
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
            <span>{t("settings.authority.refresh")}</span>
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
        title={t("settings.authority.policyGroupTitle")}
        description={t("settings.authority.policyGroupDesc")}
      >
        <SettingsRow
          label={
            <span className="inline-flex items-center gap-2">
              <span>{t("settings.authority.policyLabel")}</span>
              <Badge variant="outline">
                {t("settings.authority.policySyncBadge")}
              </Badge>
            </span>
          }
          description={t("settings.authority.policyDesc")}
          control={
            <SettingsSegmented<ApprovalMode>
              ariaLabel={t("settings.authority.policyAria")}
              value={snapshot?.approvalMode ?? "request_approval"}
              disabled={!snapshot?.canManage || busyKey !== null}
              options={[
                {
                  value: "request_approval",
                  label: t("settings.authority.mode.requestApproval"),
                },
                {
                  value: "auto_review",
                  label: t("settings.authority.mode.autoReview"),
                },
                {
                  value: "full_access",
                  label: t("settings.authority.mode.fullAccess"),
                },
              ]}
              onChange={(next) => void updatePolicy(next)}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup
        id="settings-card-authority-directories"
        title={t("settings.authority.dirGroupTitle")}
        description={t("settings.authority.dirGroupDesc")}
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
              <span>{t("settings.authority.addDir")}</span>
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
                    <span>{t("settings.authority.removeDir")}</span>
                  </Button>
                ) : (
                  <Badge variant="outline">
                    {t("settings.authority.readWriteBadge")}
                  </Badge>
                )
              }
            />
          ))
        ) : (
          <SettingsRow
            label={
              loading
                ? t("settings.authority.loading")
                : t("settings.authority.noDirsTitle")
            }
            description={
              desktopPickerAvailable
                ? t("settings.authority.noDirsDescDesktop")
                : t("settings.authority.noDirsDescWeb")
            }
          />
        )}
      </SettingsGroup>

      <SettingsGroup
        id="settings-card-authority-leases"
        title={t("settings.authority.leaseGroupTitle")}
        description={t("settings.authority.leaseGroupDesc")}
        actions={
          snapshot?.canManage && leases.length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busyKey !== null}
              onClick={() => void revokeAllLeases()}
            >
              <span>{t("settings.authority.revokeAll")}</span>
            </Button>
          ) : undefined
        }
      >
        {snapshot && !snapshot.leasesSupported ? (
          <SettingsRow
            label={t("settings.authority.leasesUnsupportedTitle")}
            description={t("settings.authority.leasesUnsupportedDesc")}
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
                description={t("settings.authority.leaseMeta", {
                  targetId: lease.targetId,
                  expiry: formatExpiry(lease.expiresAt),
                })}
                control={
                  snapshot?.canManage ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busyKey !== null}
                      onClick={() => void revokeLease(lease)}
                    >
                      {t("settings.authority.revoke")}
                    </Button>
                  ) : null
                }
              />
            ))}
            {hasMoreLeases && (
              <SettingsRow
                label={t("settings.authority.moreLeasesTitle")}
                control={
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={loadingMore}
                    onClick={() => void loadMoreLeases()}
                  >
                    {loadingMore
                      ? t("settings.authority.loadingMore")
                      : t("settings.authority.loadMore")}
                  </Button>
                }
              />
            )}
          </>
        ) : (
          <SettingsRow
            label={
              loading
                ? t("settings.authority.loading")
                : t("settings.authority.noLeasesTitle")
            }
            description={t("settings.authority.noLeasesDesc")}
          />
        )}
      </SettingsGroup>
    </div>
  );
}
