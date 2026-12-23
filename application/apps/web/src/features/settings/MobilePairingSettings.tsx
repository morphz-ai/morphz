import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Globe,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
} from "lucide-react";
import type {
  DesktopLocalMobileState,
  LocalMobileDeviceSummary,
  LocalMobilePairedEvent,
  LocalMobilePairingResult,
  LocalMobileWebPairingResult,
} from "../../desktop.js";
import { QrCodeSvg } from "../../channels/QrCodeSvg.js";
import { Badge, Button, Select, Switch } from "../../components/ui/index.js";
import { t, translate } from "../../i18n/index.js";
import {
  SettingsGroup,
  SettingsInlineBanner,
  SettingsPageHeader,
  SettingsRow,
  SettingsSegmented,
} from "./SettingsPrimitives.js";

function formatShortFingerprint(fp: string | null | undefined): string {
  if (!fp || fp.length < 16) return "—";
  return `${fp.slice(0, 8)}…${fp.slice(-8)}`;
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleString();
}

type PairingMode = "web" | "native";

export function MobilePairingSettings({
  active,
  onBusy,
}: {
  active: boolean;
  onBusy?: (busy: boolean) => void;
}) {
  const bridge =
    typeof window !== "undefined" ? window.morphzDesktop?.localMobile : undefined;

  const [state, setState] = useState<DesktopLocalMobileState | null>(null);
  const [devices, setDevices] = useState<LocalMobileDeviceSummary[]>([]);
  const [collaborators, setCollaborators] = useState<
    { id: string; name: string; kind: string }[]
  >([]);
  const [currentDisplayName, setCurrentDisplayName] = useState<string>(
    () => t("settings.mobile.defaultSelfName"),
  );
  const [selectedCollaboratorId, setSelectedCollaboratorId] = useState<string>("");
  const [pairingMode, setPairingMode] = useState<PairingMode>("web");
  const [nativePairing, setNativePairing] =
    useState<LocalMobilePairingResult | null>(null);
  const [webPairing, setWebPairing] =
    useState<LocalMobileWebPairingResult | null>(null);
  const [pairedNotice, setPairedNotice] = useState<LocalMobilePairedEvent | null>(
    null,
  );
  const [expiredMode, setExpiredMode] = useState<{
    web: boolean;
    native: boolean;
  }>({ web: false, native: false });
  const [remainingSeconds, setRemainingSeconds] = useState<number>(0);
  const [qrLoading, setQrLoading] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const requestSeqRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const collaboratorsRef = useRef(collaborators);
  collaboratorsRef.current = collaborators;
  const selectedCollaboratorIdRef = useRef(selectedCollaboratorId);
  selectedCollaboratorIdRef.current = selectedCollaboratorId;
  const autoStartedRef = useRef(false);

  useEffect(() => {
    onBusy?.(busy);
  }, [busy, onBusy]);

  useEffect(() => () => onBusy?.(false), [onBusy]);

  const loadDevices = useCallback(async () => {
    if (!bridge) return;
    try {
      const snap = await bridge.listDevices();
      setDevices(snap.devices);
      setCollaborators(snap.collaborators);
      setCurrentDisplayName(
        snap.currentDisplayName || t("settings.mobile.defaultSelfName"),
      );
    } catch {
      // Keep UI usable while local host warms up.
    }
  }, [bridge]);

  const generatePairing = useCallback(
    async (mode: PairingMode, collaboratorIdOverride?: string) => {
      if (!bridge) return;
      const seq = ++requestSeqRef.current;
      const targetCollabId =
        collaboratorIdOverride !== undefined
          ? collaboratorIdOverride
          : selectedCollaboratorIdRef.current;
      const chosen =
        collaboratorsRef.current.find((c) => c.id === targetCollabId) ?? null;

      setQrLoading(true);
      setError("");
      setCopied(false);
      setPairedNotice(null);
      setExpiredMode((prev) => ({ ...prev, [mode]: false }));

      try {
        const options = {
          collaboratorId: chosen?.id ?? null,
          collaboratorName: chosen?.name ?? null,
        };
        if (mode === "web") {
          const result = await bridge.createWebPairing(options);
          if (seq !== requestSeqRef.current) return;
          setWebPairing(result);
        } else {
          const result = await bridge.createPairing(options);
          if (seq !== requestSeqRef.current) return;
          setNativePairing(result);
        }
        if (seq === requestSeqRef.current) {
          const latest = await bridge.state().catch(() => null);
          if (latest && seq === requestSeqRef.current) setState(latest);
        }
      } catch (cause) {
        if (seq !== requestSeqRef.current) return;
        setError(
          cause instanceof Error
            ? cause.message
            : t("settings.mobile.generateQrFailed"),
        );
      } finally {
        if (seq === requestSeqRef.current) {
          setQrLoading(false);
        }
      }
    },
    [bridge],
  );

  // Initial load + subscriptions when visible.
  useEffect(() => {
    if (!bridge || !active) return;
    let alive = true;
    autoStartedRef.current = false;

    void bridge
      .state()
      .then((initial) => {
        if (!alive) return;
        setState(initial);
        const preferred: PairingMode = initial.webEnabled
          ? "web"
          : initial.enabled
            ? "native"
            : "web";
        setPairingMode(preferred);
        if (!autoStartedRef.current && (initial.webEnabled || initial.enabled)) {
          autoStartedRef.current = true;
          void generatePairing(preferred);
        }
      })
      .catch((cause) => {
        if (alive) {
          setError(
            cause instanceof Error
              ? cause.message
              : t("settings.mobile.readStateFailed"),
          );
        }
      });
    void loadDevices();

    const unsubState = bridge.onState((next) => {
      if (alive) setState(next);
    });
    const unsubPaired = bridge.onPaired?.((event) => {
      if (!alive) return;
      requestSeqRef.current += 1;
      setQrLoading(false);
      setPairedNotice(event);
      if (event.kind === "web") {
        setWebPairing(null);
      } else {
        setNativePairing(null);
      }
      setExpiredMode({ web: false, native: false });
      void loadDevices();
    });

    return () => {
      alive = false;
      requestSeqRef.current += 1;
      unsubState();
      unsubPaired?.();
    };
  }, [bridge, active, loadDevices, generatePairing]);

  const activePairing = pairingMode === "web" ? webPairing : nativePairing;
  const isExpired = expiredMode[pairingMode];

  // Countdown timer: keeps expired QR softly visible for one-tap refresh.
  useEffect(() => {
    if (!activePairing || pairedNotice) {
      setRemainingSeconds(0);
      return;
    }
    const update = () => {
      const left = Math.max(
        0,
        Math.ceil((Date.parse(activePairing.expiresAt) - Date.now()) / 1000),
      );
      setRemainingSeconds(left);
      if (left <= 0) {
        setExpiredMode((prev) =>
          prev[pairingMode] ? prev : { ...prev, [pairingMode]: true },
        );
      }
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [activePairing, pairingMode, pairedNotice]);

  if (!bridge) return null;

  const webEnabled = Boolean(state?.webEnabled);
  const nativeEnabled = Boolean(state?.enabled);
  const anyEnabled = webEnabled || nativeEnabled;
  const activeDevices = devices.filter(
    (d) => d.status === "active" && !d.revokedAt,
  );
  const qrValue =
    pairingMode === "web" ? webPairing?.pairingUrl : nativePairing?.pairingUri;
  const qrDisplayUrl =
    pairingMode === "web"
      ? webPairing?.webUrl ?? state?.webUrl ?? null
      : nativePairing?.serverUrl ?? state?.serverUrl ?? null;

  async function handleQuickEnable() {
    if (!bridge) return;
    setBusy(true);
    setError("");
    try {
      const targetMode: PairingMode =
        state?.webAvailable === false ? "native" : "web";
      setPairingMode(targetMode);
      autoStartedRef.current = true;
      await generatePairing(targetMode);
    } finally {
      setBusy(false);
    }
  }

  async function handleDisableAll() {
    if (!bridge) return;
    setBusy(true);
    setError("");
    requestSeqRef.current += 1;
    try {
      if (state?.webEnabled) {
        await bridge.setWebEnabled(false);
      }
      if (state?.enabled) {
        await bridge.setEnabled(false);
      }
      setWebPairing(null);
      setNativePairing(null);
      setPairedNotice(null);
      setExpiredMode({ web: false, native: false });
      const latest = await bridge.state();
      setState(latest);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("settings.mobile.disableLanFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleModeSwitch(nextMode: PairingMode) {
    if (!bridge || nextMode === pairingMode) return;
    setPairingMode(nextMode);
    setCopied(false);
    setPairedNotice(null);
    if (anyEnabled) {
      await generatePairing(nextMode);
    }
  }

  async function handleToggleWeb(nextEnabled: boolean) {
    if (!bridge) return;
    setBusy(true);
    setError("");
    try {
      const next = await bridge.setWebEnabled(nextEnabled);
      setState(next);
      if (!nextEnabled) {
        setWebPairing(null);
        setExpiredMode((prev) => ({ ...prev, web: false }));
        if (pairingMode === "web" && next.enabled) {
          setPairingMode("native");
          await generatePairing("native");
        }
      } else if (pairingMode === "web" || !next.enabled) {
        setPairingMode("web");
        await generatePairing("web");
      }
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("settings.mobile.toggleWebFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleNative(nextEnabled: boolean) {
    if (!bridge) return;
    setBusy(true);
    setError("");
    try {
      const next = await bridge.setEnabled(nextEnabled);
      setState(next);
      if (!nextEnabled) {
        setNativePairing(null);
        setExpiredMode((prev) => ({ ...prev, native: false }));
        if (pairingMode === "native" && next.webEnabled) {
          setPairingMode("web");
          await generatePairing("web");
        }
      } else if (pairingMode === "native" || !next.webEnabled) {
        setPairingMode("native");
        await generatePairing("native");
      }
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("settings.mobile.toggleNativeFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleHostChange(host: string) {
    if (!bridge) return;
    setBusy(true);
    setError("");
    try {
      const next = await bridge.setPreferredHost(host || null);
      setState(next);
      if (anyEnabled) {
        await generatePairing(pairingMode);
      }
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("settings.mobile.updateHostFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRefreshHosts() {
    if (!bridge) return;
    setBusy(true);
    setError("");
    try {
      const next = await bridge.refreshHosts();
      setState(next);
      if (anyEnabled) {
        await generatePairing(pairingMode);
      }
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("settings.mobile.refreshHostsFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleCollaboratorChange(collabId: string) {
    setSelectedCollaboratorId(collabId);
    if (anyEnabled) {
      await generatePairing(pairingMode, collabId);
    }
  }

  async function handleCopyLink() {
    const value =
      pairingMode === "web" ? webPairing?.pairingUrl : nativePairing?.pairingUri;
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError(t("settings.mobile.copyLinkFailed"));
    }
  }

  async function handleRevoke(tokenId: string) {
    if (!bridge) return;
    setBusy(true);
    setError("");
    try {
      await bridge.revokeDevice(tokenId);
      await loadDevices();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("settings.mobile.revokeFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="settings-stack"
      aria-label={t("settings.dialog.panelAria.mobile")}
    >
      <SettingsPageHeader
        title={t("settings.mobile.title")}
        description={t("settings.mobile.desc")}
        scope="device"
        actions={
          anyEnabled ? (
            <div className="flex items-center gap-2">
              <Badge variant="success">
                <span className="inline-block size-1.5 rounded-full bg-current mr-1.5" />
                {t("settings.mobile.lanEnabled")}
              </Badge>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => void handleDisableAll()}
              >
                {t("settings.mobile.disableAccess")}
              </Button>
            </div>
          ) : undefined
        }
      />

      <SettingsGroup
        id="settings-card-mobile-pairing"
        title={t("settings.mobile.cardTitle")}
        scope="device"
      >
        {!anyEnabled ? (
          <div className="settings-row-embed flex flex-col items-center justify-center text-center gap-4 py-10 px-6">
            <div className="flex size-12 items-center justify-center rounded-2xl bg-[var(--studio-surface-muted)] border border-[var(--studio-border)] text-[var(--studio-ink)]">
              <Smartphone className="size-6" aria-hidden="true" />
            </div>
            <div className="flex flex-col gap-1.5 max-w-sm">
              <div className="text-base font-semibold text-[var(--studio-ink)]">
                {t("settings.mobile.emptyTitle")}
              </div>
              <p className="text-xs leading-relaxed text-[var(--studio-ink-secondary)]">
                {t("settings.mobile.emptyDesc")}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={busy || qrLoading}
              onClick={() => void handleQuickEnable()}
            >
              {busy || qrLoading ? (
                <Loader2 className="size-4 mr-1.5 animate-spin" />
              ) : (
                <Smartphone className="size-4 mr-1.5" />
              )}
              {t("settings.mobile.enableAndShowQr")}
            </Button>
          </div>
        ) : (
          <div className="settings-row-embed flex flex-col gap-5 py-2">
            {/* Mode Switcher */}
            <div className="flex justify-center">
              <SettingsSegmented<PairingMode>
                ariaLabel={t("settings.mobile.modeAria")}
                value={pairingMode}
                disabled={busy}
                onChange={(next) => void handleModeSwitch(next)}
                options={[
                  {
                    value: "web",
                    label: (
                      <span className="inline-flex items-center gap-1.5">
                        <Globe className="size-3.5" aria-hidden="true" />
                        {t("settings.mobile.modeWeb")}
                      </span>
                    ),
                    disabled: state?.webAvailable === false,
                  },
                  {
                    value: "native",
                    label: (
                      <span className="inline-flex items-center gap-1.5">
                        <Smartphone className="size-3.5" aria-hidden="true" />
                        {t("settings.mobile.modeNative")}
                      </span>
                    ),
                  },
                ]}
              />
            </div>

            {/* Live QR Hero */}
            <div className="flex flex-col items-center gap-3.5">
              {pairedNotice ? (
                <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-emerald-500/30 bg-emerald-500/8 px-8 py-10 w-full max-w-[300px] text-center">
                  <CheckCircle2
                    className="size-10 text-emerald-600 dark:text-emerald-400"
                    aria-hidden="true"
                  />
                  <div className="flex flex-col gap-1">
                    <div className="text-sm font-semibold text-[var(--studio-ink)]">
                      {t("settings.mobile.connected")}
                    </div>
                    <div className="text-xs text-[var(--studio-ink-secondary)] break-all">
                      {pairedNotice.deviceName}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    disabled={qrLoading}
                    onClick={() => void generatePairing(pairingMode)}
                  >
                    {t("settings.mobile.pairAnother")}
                  </Button>
                </div>
              ) : (
                <div className="relative flex items-center justify-center rounded-2xl bg-white p-3.5 shadow-sm border border-black/8 size-[228px]">
                  {qrValue ? (
                    <div
                      className={`transition-opacity duration-200 ${
                        isExpired ? "opacity-25 blur-[2px]" : qrLoading ? "opacity-45" : "opacity-100"
                      }`}
                    >
                      <QrCodeSvg
                        value={qrValue}
                        size={200}
                        label={
                          pairingMode === "web"
                            ? t("settings.mobile.webQrLabel")
                            : t("settings.mobile.nativeQrLabel")
                        }
                      />
                    </div>
                  ) : (
                    <div className="flex flex-col items-center gap-2 text-xs text-neutral-500">
                      <Loader2 className="size-5 animate-spin" />
                      <span>{t("settings.mobile.generatingQr")}</span>
                    </div>
                  )}

                  {qrLoading && qrValue && !isExpired && (
                    <div className="absolute inset-0 flex items-center justify-center rounded-2xl bg-white/40">
                      <Loader2 className="size-5 animate-spin text-neutral-700" />
                    </div>
                  )}

                  {isExpired && (
                    <div className="absolute inset-0 flex items-center justify-center rounded-2xl">
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        className="shadow-md"
                        disabled={qrLoading}
                        onClick={() => void generatePairing(pairingMode)}
                      >
                        <RefreshCw className="size-3.5 mr-1.5" />
                        {t("settings.mobile.qrExpiredRefresh")}
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* Compact helper + link toolbar */}
              {!pairedNotice && (
                <div className="flex flex-col items-center gap-2 text-center">
                  <div className="text-sm font-medium text-[var(--studio-ink)]">
                    {pairingMode === "web"
                      ? t("settings.mobile.webScanHint")
                      : t("settings.mobile.nativeScanHint")}
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-1.5">
                    {qrDisplayUrl && (
                      <code className="rounded-md bg-[var(--studio-surface-muted)] border border-[var(--studio-border)] px-2 py-0.5 text-[11px] font-mono text-[var(--studio-ink-secondary)]">
                        {qrDisplayUrl}
                      </code>
                    )}
                    {qrValue && !isExpired && (
                      <>
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          onClick={() => void handleCopyLink()}
                        >
                          {copied ? (
                            <Check className="size-3 mr-1" />
                          ) : (
                            <Copy className="size-3 mr-1" />
                          )}
                          {copied
                            ? t("settings.mobile.copied")
                            : t("settings.mobile.copyLink")}
                        </Button>
                        <span className="text-[11px] tabular-nums text-[var(--studio-ink-tertiary)] px-1">
                          {remainingSeconds}s
                        </span>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          disabled={qrLoading}
                          aria-label={t("settings.mobile.refreshQr")}
                          title={t("settings.mobile.refreshQr")}
                          onClick={() => void generatePairing(pairingMode)}
                        >
                          <RefreshCw
                            className={`size-3.5 ${qrLoading ? "animate-spin" : ""}`}
                          />
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Subtle inline controls */}
            <div className="border-t border-[var(--studio-border)] pt-3.5 flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-[var(--studio-ink-secondary)]">
                      {t("settings.mobile.lanAddress")}
                    </span>
                    <Select
                      aria-label={t("settings.mobile.lanAddress")}
                      value={state?.preferredHost ?? ""}
                      disabled={busy}
                      onChange={(event) => void handleHostChange(event.target.value)}
                    >
                      <option value="">
                        {t("settings.mobile.autoRecommended")}
                      </option>
                      {(state?.hosts ?? []).map((host) => (
                        <option key={host.address} value={host.address}>
                          {host.label} ({host.address})
                        </option>
                      ))}
                    </Select>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void handleRefreshHosts()}
                      aria-label={t("settings.mobile.refreshLanAddresses")}
                      title={t("settings.mobile.refreshLanAddresses")}
                    >
                      <RefreshCw className="size-3.5" />
                    </Button>
                  </div>

                  {collaborators.length > 0 && (
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-[var(--studio-ink-secondary)]">
                        {t("settings.mobile.connectIdentity")}
                      </span>
                      <Select
                        aria-label={t("settings.mobile.connectIdentity")}
                        value={selectedCollaboratorId}
                        disabled={busy}
                        onChange={(event) =>
                          void handleCollaboratorChange(event.target.value)
                        }
                      >
                        <option value="">
                          {t("settings.mobile.currentSelfOption", {
                            name: currentDisplayName,
                          })}
                        </option>
                        {collaborators.map((c) => (
                          <option key={c.id} value={c.id}>
                            {t("settings.mobile.collaboratorOption", {
                              name: c.name,
                            })}
                          </option>
                        ))}
                      </Select>
                    </div>
                  )}
                </div>

                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen((prev) => !prev)}
                >
                  {t("settings.mobile.advancedOptions")}
                  <ChevronDown
                    className={`size-3.5 ml-1 transition-transform ${
                      advancedOpen ? "rotate-180" : ""
                    }`}
                  />
                </Button>
              </div>

              {advancedOpen && (
                <div className="rounded-xl border border-[var(--studio-border)] bg-[var(--studio-surface-muted)]/40 divide-y divide-[var(--studio-border)]">
                  <SettingsRow
                    as="label"
                    label={t("settings.mobile.webSwitchLabel")}
                    description={
                      state?.webRunning && state.webUrl
                        ? t("settings.mobile.listeningOn", {
                            url: state.webUrl,
                          })
                        : t("settings.mobile.webSwitchDesc")
                    }
                    control={
                      <Switch
                        aria-label={t("settings.mobile.webSwitchLabel")}
                        checked={webEnabled}
                        disabled={busy || state?.webAvailable === false}
                        onChange={(event) =>
                          void handleToggleWeb(event.target.checked)
                        }
                      />
                    }
                  />
                  <SettingsRow
                    as="label"
                    label={t("settings.mobile.nativeSwitchLabel")}
                    description={
                      state?.running && state.serverUrl
                        ? t("settings.mobile.listeningOn", {
                            url: state.serverUrl,
                          })
                        : t("settings.mobile.nativeSwitchDesc")
                    }
                    control={
                      <Switch
                        aria-label={t("settings.mobile.nativeSwitchLabel")}
                        checked={nativeEnabled}
                        disabled={busy || state?.available === false}
                        onChange={(event) =>
                          void handleToggleNative(event.target.checked)
                        }
                      />
                    }
                  />
                  {nativeEnabled && (
                    <SettingsRow
                      label={t("settings.mobile.certFingerprintLabel")}
                      description={t("settings.mobile.certFingerprintDesc")}
                      control={
                        <div className="flex items-center gap-1.5 text-xs text-[var(--studio-ink-secondary)] font-mono">
                          <ShieldCheck className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                          <span>
                            {formatShortFingerprint(state?.certFingerprint)}
                          </span>
                        </div>
                      }
                    />
                  )}
                  <div className="px-4 py-3 text-[11px] leading-relaxed text-[var(--studio-ink-tertiary)]">
                    {t("settings.mobile.securityFootnote")}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {(error || state?.error) && (
          <div className="settings-row-embed pt-2">
            <SettingsInlineBanner tone="error">
              {error || state?.error}
            </SettingsInlineBanner>
          </div>
        )}
      </SettingsGroup>

      <SettingsGroup
        title={t("settings.mobile.connectedDevicesTitle", {
          count: activeDevices.length,
        })}
        actions={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => void loadDevices()}
          >
            <RefreshCw className="size-3.5 mr-1" />
            {t("settings.mobile.refresh")}
          </Button>
        }
      >
        {activeDevices.length === 0 ? (
          <div className="settings-row-embed py-4 text-xs text-[var(--studio-ink-tertiary)]">
            {t("settings.mobile.noDevices")}
          </div>
        ) : (
          <div className="divide-y divide-[var(--studio-border)]">
            {activeDevices.map((dev) => {
              const isWeb =
                dev.kind === "web" ||
                dev.name.startsWith(
                  translate("zh-CN", "settings.mobile.webDevicePrefix"),
                );
              return (
                <div
                  key={dev.tokenId}
                  className="flex items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="flex size-8 items-center justify-center rounded-lg bg-[var(--studio-surface-muted)] text-[var(--studio-ink-secondary)] shrink-0">
                      {isWeb ? (
                        <Globe className="size-4" aria-hidden="true" />
                      ) : (
                        <Smartphone className="size-4" aria-hidden="true" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-sm font-medium text-[var(--studio-ink)] truncate">
                          {dev.name}
                        </span>
                        <Badge variant="default">
                          {isWeb
                            ? t("settings.mobile.badgeWeb")
                            : t("settings.mobile.badgeNative")}
                        </Badge>
                      </div>
                      <div className="text-xs text-[var(--studio-ink-tertiary)] font-mono truncate">
                        {dev.tokenPrefix}…
                        {dev.collaboratorName
                          ? t("settings.mobile.metaCollaborator", {
                              name: dev.collaboratorName,
                            })
                          : ""}
                        {dev.lastUsedAt
                          ? t("settings.mobile.metaLastUsed", {
                              time: formatTime(dev.lastUsedAt),
                            })
                          : ""}
                      </div>
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void handleRevoke(dev.tokenId)}
                    aria-label={t("settings.mobile.disconnectAria", {
                      name: dev.name,
                    })}
                  >
                    <Trash2 className="size-3.5 text-destructive mr-1" />
                    {t("settings.mobile.disconnect")}
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </SettingsGroup>
    </section>
  );
}
