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
import { t } from "../../i18n/index.js";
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
  const [currentDisplayName, setCurrentDisplayName] = useState<string>("我");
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
      setCurrentDisplayName(snap.currentDisplayName || "我");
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
          cause instanceof Error ? cause.message : "生成配对二维码失败。",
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
            cause instanceof Error ? cause.message : "无法读取手机连接状态。",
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
        cause instanceof Error ? cause.message : "关闭局域网访问失败。",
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
        cause instanceof Error ? cause.message : "切换局域网浏览器访问失败。",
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
        cause instanceof Error ? cause.message : "切换手机 App 连接失败。",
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
        cause instanceof Error ? cause.message : "更新监听地址失败。",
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
        cause instanceof Error ? cause.message : "刷新局域网地址失败。",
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
      setError("复制配对链接失败，请直接扫码。");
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
      setError(cause instanceof Error ? cause.message : "断开设备失败。");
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
        title="手机访问"
        description="在同一 Wi-Fi 下用手机扫码连接本机智能体，无需额外软件。"
        scope="device"
        actions={
          anyEnabled ? (
            <div className="flex items-center gap-2">
              <Badge variant="success">
                <span className="inline-block size-1.5 rounded-full bg-current mr-1.5" />
                局域网访问已开启
              </Badge>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => void handleDisableAll()}
              >
                关闭访问
              </Button>
            </div>
          ) : undefined
        }
      />

      <SettingsGroup
        id="settings-card-mobile-pairing"
        title="扫码连接"
        scope="device"
      >
        {!anyEnabled ? (
          <div className="settings-row-embed flex flex-col items-center justify-center text-center gap-4 py-10 px-6">
            <div className="flex size-12 items-center justify-center rounded-2xl bg-[var(--studio-surface-muted)] border border-[var(--studio-border)] text-[var(--studio-ink)]">
              <Smartphone className="size-6" aria-hidden="true" />
            </div>
            <div className="flex flex-col gap-1.5 max-w-sm">
              <div className="text-base font-semibold text-[var(--studio-ink)]">
                在手机上使用 Morphz
              </div>
              <p className="text-xs leading-relaxed text-[var(--studio-ink-secondary)]">
                默认关闭以保持本机回环安全。开启后即可用手机浏览器免装 App 扫码直连，或使用 Morphz App 加密配对。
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
              开启并显示二维码
            </Button>
          </div>
        ) : (
          <div className="settings-row-embed flex flex-col gap-5 py-2">
            {/* Mode Switcher */}
            <div className="flex justify-center">
              <SettingsSegmented<PairingMode>
                ariaLabel="扫码连接方式"
                value={pairingMode}
                disabled={busy}
                onChange={(next) => void handleModeSwitch(next)}
                options={[
                  {
                    value: "web",
                    label: (
                      <span className="inline-flex items-center gap-1.5">
                        <Globe className="size-3.5" aria-hidden="true" />
                        手机浏览器（免装 App）
                      </span>
                    ),
                    disabled: state?.webAvailable === false,
                  },
                  {
                    value: "native",
                    label: (
                      <span className="inline-flex items-center gap-1.5">
                        <Smartphone className="size-3.5" aria-hidden="true" />
                        Morphz App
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
                      已连接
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
                    再连一台设备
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
                            ? "Morphz 手机浏览器二维码"
                            : "Morphz 手机 App 配对二维码"
                        }
                      />
                    </div>
                  ) : (
                    <div className="flex flex-col items-center gap-2 text-xs text-neutral-500">
                      <Loader2 className="size-5 animate-spin" />
                      <span>正在生成二维码…</span>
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
                        二维码已过期 · 点击刷新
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
                      ? "用手机系统相机扫码直接打开"
                      : "打开 Morphz App 扫一扫连接"}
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
                          {copied ? "已复制" : "复制链接"}
                        </Button>
                        <span className="text-[11px] tabular-nums text-[var(--studio-ink-tertiary)] px-1">
                          {remainingSeconds}s
                        </span>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          disabled={qrLoading}
                          aria-label="刷新二维码"
                          title="刷新二维码"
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
                      局域网地址
                    </span>
                    <Select
                      aria-label="局域网地址"
                      value={state?.preferredHost ?? ""}
                      disabled={busy}
                      onChange={(event) => void handleHostChange(event.target.value)}
                    >
                      <option value="">自动推荐</option>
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
                      aria-label="刷新局域网地址"
                      title="刷新局域网地址"
                    >
                      <RefreshCw className="size-3.5" />
                    </Button>
                  </div>

                  {collaborators.length > 0 && (
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-[var(--studio-ink-secondary)]">
                        连接身份
                      </span>
                      <Select
                        aria-label="连接身份"
                        value={selectedCollaboratorId}
                        disabled={busy}
                        onChange={(event) =>
                          void handleCollaboratorChange(event.target.value)
                        }
                      >
                        <option value="">当前本人（{currentDisplayName}）</option>
                        {collaborators.map((c) => (
                          <option key={c.id} value={c.id}>
                            协作者 · {c.name}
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
                  高级选项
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
                    label="局域网浏览器（HTTP）"
                    description={
                      state?.webRunning && state.webUrl
                        ? `监听中 · ${state.webUrl}`
                        : "免装 App，仅限受信任的家庭或办公内网"
                    }
                    control={
                      <Switch
                        aria-label="局域网浏览器（HTTP）"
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
                    label="手机 App（HTTPS）"
                    description={
                      state?.running && state.serverUrl
                        ? `监听中 · ${state.serverUrl}`
                        : "供 Morphz 原生手机端使用，自签证书指纹校验"
                    }
                    control={
                      <Switch
                        aria-label="手机 App（HTTPS）"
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
                      label="SHA-256 证书指纹"
                      description="App 二维码内嵌指纹，严格校验后建立加密连接"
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
                    二维码不含长期令牌，120 秒内仅限单次兑换。浏览器兑换后自动换取 AES-256-GCM 加密的 HttpOnly 会话 Cookie，App 兑换后签发独立设备令牌；任一设备均可在下方随时断开。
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
        title={`已连接的手机（${activeDevices.length}）`}
        actions={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => void loadDevices()}
          >
            <RefreshCw className="size-3.5 mr-1" />
            刷新
          </Button>
        }
      >
        {activeDevices.length === 0 ? (
          <div className="settings-row-embed py-4 text-xs text-[var(--studio-ink-tertiary)]">
            暂无已连接的手机设备。
          </div>
        ) : (
          <div className="divide-y divide-[var(--studio-border)]">
            {activeDevices.map((dev) => {
              const isWeb =
                dev.kind === "web" || dev.name.startsWith("手机网页 · ");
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
                          {isWeb ? "浏览器" : "App"}
                        </Badge>
                      </div>
                      <div className="text-xs text-[var(--studio-ink-tertiary)] font-mono truncate">
                        {dev.tokenPrefix}…
                        {dev.collaboratorName
                          ? ` · 协作者 ${dev.collaboratorName}`
                          : ""}
                        {dev.lastUsedAt
                          ? ` · 最近活跃 ${formatTime(dev.lastUsedAt)}`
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
                    aria-label={`断开 ${dev.name}`}
                  >
                    <Trash2 className="size-3.5 text-destructive mr-1" />
                    断开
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
