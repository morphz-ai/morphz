import { useCallback, useEffect, useRef, useState } from "react";
import { Laptop, Plus, RefreshCw, Smartphone, Trash2 } from "lucide-react";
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
  Switch,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import { intlLocale } from "./i18n/format.js";
import {
  SettingsGroup,
  SettingsInlineBanner,
  SettingsPageHeader,
  SettingsRow,
} from "./features/settings/SettingsPrimitives.js";

function localEdgeErrorMessage(cause: unknown, fallback: string) {
  if (cause instanceof Error && cause.message) {
    if (cause.message.includes("No handler registered for 'local-edge:")) {
      return t("settings.localNodes.error.desktopOutdated");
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

export function LocalExecutionNodesSettings({
  active = true,
  onBusy,
  onAddExecutionNode,
}: {
  active?: boolean;
  onBusy?: (busy: boolean) => void;
  onAddExecutionNode?: () => void;
}) {
  useLocale();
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
          localEdgeErrorMessage(cause, t("settings.localNodes.error.listNodes")),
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
          localEdgeErrorMessage(cause, t("settings.localNodes.error.readState")),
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
            enabled
              ? t("settings.localNodes.error.enable")
              : t("settings.localNodes.error.disable"),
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
      setHostError(t("settings.localNodes.error.invalidHost"));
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
        setRelayError(
          localEdgeErrorMessage(cause, t("settings.localNodes.error.saveHost")),
        );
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
        setRelayError(
          localEdgeErrorMessage(
            cause,
            t("settings.localNodes.error.refreshHosts"),
          ),
        );
      }
    } finally {
      if (mountedRef.current) setRelayBusy(false);
    }
  }

  async function removeNode(node: LocalEdgeNodeSummary) {
    if (!localEdge) return;
    if (typeof node.revision !== "number") {
      setNodesError(t("settings.localNodes.error.missingRevision"));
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
          localEdgeErrorMessage(cause, t("settings.localNodes.error.remove")),
        );
      }
    } finally {
      if (mountedRef.current) setRemovingId(null);
    }
  }

  const runningBadge = relayState?.running && relayState.listeningPort
    ? {
        label: t("settings.localNodes.badgeRunning", {
          port: relayState.listeningPort,
        }),
        variant: "accent" as const,
      }
    : relayState?.enabled
      ? {
          label: t("settings.localNodes.badgeStandby"),
          variant: "outline" as const,
        }
      : {
          label: t("settings.localNodes.badgeOff"),
          variant: "outline" as const,
        };

  return (
    <section
      className="settings-stack"
      aria-label={t("settings.localNodes.panelAria")}
    >
      <SettingsPageHeader
        title={t("settings.localNodes.title")}
        description={t("settings.dialog.devices.localDesc")}
        scope="device"
        actions={
          <Badge variant={runningBadge.variant}>
            <Laptop size={12} aria-hidden="true" />
            {runningBadge.label}
          </Badge>
        }
      />

      {relayError && (
        <SettingsInlineBanner tone="error">{relayError}</SettingsInlineBanner>
      )}
      {relayState?.error && !relayError && (
        <SettingsInlineBanner tone="error">
          {relayState.error}
        </SettingsInlineBanner>
      )}

      <SettingsGroup title={t("settings.localNodes.allowRemote")} scope="device">
        <SettingsRow
          label={t("settings.localNodes.allowRemote")}
          description={t("settings.localNodes.allowRemoteDesc")}
          control={
            <Switch
              checked={Boolean(relayState?.enabled)}
              disabled={relayBusy || !relayState?.available}
              aria-label={t("settings.localNodes.allowRemote")}
              onChange={(e) => void toggleRelay(e.target.checked)}
            />
          }
        />

        <div className="settings-row-embed space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="settings-row-label">
              {t("settings.localNodes.reachableAddresses")}
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={relayBusy}
              onClick={() => void refreshHosts()}
            >
              <RefreshCw
                size={12}
                className={relayBusy ? "animate-spin" : undefined}
                aria-hidden="true"
              />
              {t("settings.localNodes.refreshAddresses")}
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
              aria-label={t("settings.localNodes.customHostAria")}
              className="flex-1 min-w-[200px]"
              value={hostInput}
              maxLength={256}
              disabled={relayBusy}
              placeholder={t("settings.localNodes.customHostPlaceholder")}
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
                {t("settings.localNodes.applyAddress")}
              </Button>
            )}
          </div>
          {hostError && <FieldError>{hostError}</FieldError>}
          {relayState?.serverUrl && !hostError && (
            <div className="font-mono text-[11px] text-muted-foreground break-all">
              {t("settings.localNodes.pairingTarget", {
                url: relayState.serverUrl,
              })}
            </div>
          )}
        </div>
      </SettingsGroup>

      <SettingsGroup
        title={t("settings.localNodes.listHeading")}
        description={t("settings.localNodes.listDesc")}
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            {onAddExecutionNode && (
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={relayBusy || Boolean(removingId)}
                onClick={onAddExecutionNode}
              >
                <Plus size={13} aria-hidden="true" />
                {t("settings.localNodes.addNode")}
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={relayBusy || nodesLoading || Boolean(removingId)}
              onClick={() => void fetchNodes()}
            >
              <RefreshCw
                size={13}
                className={nodesLoading ? "animate-spin" : undefined}
                aria-hidden="true"
              />
              {t("settings.localNodes.refresh")}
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
        {nodesLoading && !nodes ? (
          <div className="settings-row-empty">
            {t("settings.localNodes.loading")}
          </div>
        ) : !nodes?.length ? (
          <div className="settings-row-empty">
            {t("settings.localNodes.empty")}
          </div>
        ) : (
          nodes.map((node) => {
            const isOnline = node.status === "online";
            const isMobileNode =
              node.platform === "ios" ||
              node.platform === "android" ||
              node.id.startsWith("mobile-ios-") ||
              node.id.startsWith("mobile-android-");
            const NodeIcon = isMobileNode ? Smartphone : Laptop;
            const lastSeen = formatNodeTimestamp(node.last_seen_at);
            const confirming = confirmRemoveId === node.id;
            const removing = removingId === node.id;
            return (
              <div key={node.id} className="settings-row-item">
                <div className="settings-row-text">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <NodeIcon
                      size={14}
                      className="shrink-0 text-ink-secondary"
                      aria-hidden="true"
                    />
                    <span className="settings-row-label truncate">
                      {node.name || node.id}
                    </span>
                    <Badge variant={isOnline ? "accent" : "outline"}>
                      {isOnline
                        ? t("settings.localNodes.online")
                        : t("settings.localNodes.offline")}
                    </Badge>
                  </div>
                  <div className="settings-row-desc font-mono break-all">
                    {node.id}
                    {node.platform ? ` · ${node.platform}` : ""}
                    {lastSeen
                      ? t("settings.localNodes.lastSeen", { time: lastSeen })
                      : ""}
                  </div>
                </div>
                <div className="settings-row-control">
                  {!confirming ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="destructive-ghost"
                      disabled={relayBusy || Boolean(removingId)}
                      onClick={() => setConfirmRemoveId(node.id)}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                      {t("settings.localNodes.remove")}
                    </Button>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        disabled={removing}
                        onClick={() => setConfirmRemoveId(null)}
                      >
                        {t("settings.localNodes.cancel")}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive"
                        disabled={removing}
                        onClick={() => void removeNode(node)}
                      >
                        {removing
                          ? t("settings.localNodes.removing")
                          : t("settings.localNodes.confirmRemove")}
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
              disabled={relayBusy || nodesLoading || Boolean(removingId)}
              onClick={() => void fetchNodes(nextCursor)}
            >
              {t("settings.localNodes.loadMore")}
            </Button>
          </div>
        )}
      </SettingsGroup>
    </section>
  );
}
