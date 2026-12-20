import { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  Globe,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
} from "lucide-react";
import type {
  DesktopLocalMobileState,
  LocalMobileDeviceSummary,
  LocalMobilePairingResult,
  LocalMobileWebPairingResult,
} from "../../desktop.js";
import { QrCodeSvg } from "../../channels/QrCodeSvg.js";
import { Badge, Button, Select, Switch } from "../../components/ui/index.js";
import {
  SettingsGroup,
  SettingsInlineBanner,
  SettingsRow,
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
  const [remainingSeconds, setRemainingSeconds] = useState<number>(0);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    onBusy?.(busy);
  }, [busy, onBusy]);

  const loadDevices = useCallback(async () => {
    if (!bridge) return;
    try {
      const snap = await bridge.listDevices();
      setDevices(snap.devices);
      setCollaborators(snap.collaborators);
      setCurrentDisplayName(snap.currentDisplayName || "我");
    } catch {
      // Keep UI usable when local host is still warming up.
    }
  }, [bridge]);

  useEffect(() => {
    if (!bridge || !active) return;
    let alive = true;
    void bridge
      .state()
      .then((initial) => {
        if (!alive) return;
        setState(initial);
        if (initial.webEnabled) {
          setPairingMode("web");
        } else if (initial.enabled) {
          setPairingMode("native");
        }
      })
      .catch((cause) => {
        if (alive) {
          setError(cause instanceof Error ? cause.message : "无法读取手机连接状态。");
        }
      });
    void loadDevices();
    const unsub = bridge.onState((next) => {
      if (alive) setState(next);
    });
    return () => {
      alive = false;
      unsub();
    };
  }, [bridge, active, loadDevices]);

  const activePairing = pairingMode === "web" ? webPairing : nativePairing;

  useEffect(() => {
    if (!activePairing) {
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
        if (pairingMode === "web") {
          setWebPairing(null);
        } else {
          setNativePairing(null);
        }
        void loadDevices();
      }
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [activePairing, pairingMode, loadDevices]);

  if (!bridge) return null;

  async function toggleWebEnabled(nextEnabled: boolean) {
    if (!bridge) return;
    setBusy(true);
    setError("");
    try {
      const next = await bridge.setWebEnabled(nextEnabled);
      setState(next);
      if (!nextEnabled) {
        setWebPairing(null);
        if (next.enabled) setPairingMode("native");
      } else {
        setPairingMode("web");
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "切换局域网浏览器访问失败。",
      );
    } finally {
      setBusy(false);
    }
  }

  async function toggleEnabled(nextEnabled: boolean) {
    if (!bridge) return;
    setBusy(true);
    setError("");
    try {
      const next = await bridge.setEnabled(nextEnabled);
      setState(next);
      if (!nextEnabled) {
        setNativePairing(null);
        if (next.webEnabled) setPairingMode("web");
      } else if (!next.webEnabled) {
        setPairingMode("native");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "切换手机 App 连接失败。");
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
      setWebPairing(null);
      setNativePairing(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "更新监听地址失败。");
    } finally {
      setBusy(false);
    }
  }

  async function handleRefreshHosts() {
    if (!bridge) return;
    setBusy(true);
    setError("");
    try {
      setState(await bridge.refreshHosts());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "刷新局域网地址失败。");
    } finally {
      setBusy(false);
    }
  }

  async function handleCreatePairing(mode: PairingMode = pairingMode) {
    if (!bridge) return;
    setBusy(true);
    setError("");
    setCopied(false);
    try {
      const chosen =
        collaborators.find((c) => c.id === selectedCollaboratorId) ?? null;
      const options = {
        collaboratorId: chosen?.id ?? null,
        collaboratorName: chosen?.name ?? null,
      };
      if (mode === "web") {
        const result = await bridge.createWebPairing(options);
        setWebPairing(result);
        setPairingMode("web");
      } else {
        const result = await bridge.createPairing(options);
        setNativePairing(result);
        setPairingMode("native");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "生成配对二维码失败。");
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyValue() {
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
      setError(cause instanceof Error ? cause.message : "吊销设备失败。");
    } finally {
      setBusy(false);
    }
  }

  const webEnabled = Boolean(state?.webEnabled);
  const nativeEnabled = Boolean(state?.enabled);
  const anyEnabled = webEnabled || nativeEnabled;
  const activeDevices = devices.filter(
    (d) => d.status === "active" && !d.revokedAt,
  );
  const qrValue =
    pairingMode === "web" ? webPairing?.pairingUrl : nativePairing?.pairingUri;
  const effectiveModeEnabled =
    pairingMode === "web" ? webEnabled : nativeEnabled;

  return (
    <SettingsGroup
      id="settings-card-mobile-pairing"
      title="连接手机（局域网扫码）"
      description="在同一 Wi-Fi 下开箱即用，无需安装额外软件或配置证书；默认关闭，开启后仅面向所选身份授权。"
      scope="device"
    >
      <SettingsRow
        as="label"
        label="允许局域网浏览器访问（HTTP）"
        description={
          state?.webRunning && state.webUrl
            ? `监听中 · ${state.webUrl}（手机相机扫码免装 App 直连）`
            : "关闭时仅允许本机回环访问；仅限受信任的家庭或办公内网"
        }
        control={
          <Switch
            aria-label="允许局域网浏览器访问（HTTP）"
            checked={webEnabled}
            disabled={busy || state?.webAvailable === false}
            onChange={(event) => void toggleWebEnabled(event.target.checked)}
          />
        }
      />

      <SettingsRow
        as="label"
        label="允许手机 App 扫码连接（HTTPS）"
        description={
          state?.running && state.serverUrl
            ? `监听中 · ${state.serverUrl}`
            : "供 Morphz 原生手机端使用，基于自签证书 SHA-256 指纹校验"
        }
        control={
          <Switch
            aria-label="允许手机 App 扫码连接（HTTPS）"
            checked={nativeEnabled}
            disabled={busy || state?.available === false}
            onChange={(event) => void toggleEnabled(event.target.checked)}
          />
        }
      />

      {anyEnabled && (
        <>
          <SettingsRow
            label="接入地址"
            description="选择手机在同一局域网下可达的本机 IP"
            control={
              <div className="flex items-center gap-2">
                <Select
                  aria-label="接入地址"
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
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void handleRefreshHosts()}
                  aria-label="刷新局域网地址"
                >
                  <RefreshCw className="size-3.5" />
                </Button>
              </div>
            }
          />

          {nativeEnabled && (
            <SettingsRow
              label="App 证书指纹（SHA-256）"
              description="原生 App 二维码内嵌该指纹，校验通过后才建立 HTTPS 连接"
              control={
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground font-mono">
                  <ShieldCheck className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                  <span>{formatShortFingerprint(state?.certFingerprint)}</span>
                </div>
              }
            />
          )}

          {collaborators.length > 0 && (
            <SettingsRow
              label="配对身份（Principal）"
              description="身份决定权限；本人与协作者按所选身份授权"
              control={
                <Select
                  aria-label="配对身份"
                  value={selectedCollaboratorId}
                  disabled={busy}
                  onChange={(event) => {
                    setSelectedCollaboratorId(event.target.value);
                    setWebPairing(null);
                    setNativePairing(null);
                  }}
                >
                  <option value="">当前本人（{currentDisplayName}）</option>
                  {collaborators.map((c) => (
                    <option key={c.id} value={c.id}>
                      协作者 · {c.name}
                    </option>
                  ))}
                </Select>
              }
            />
          )}

          <div className="settings-row-embed flex flex-col gap-3">
            {webEnabled && nativeEnabled && (
              <div className="inline-flex w-fit items-center gap-1 rounded-lg border border-border bg-muted/40 p-1">
                <Button
                  type="button"
                  size="xs"
                  variant={pairingMode === "web" ? "primary" : "ghost"}
                  onClick={() => {
                    setPairingMode("web");
                    setCopied(false);
                  }}
                >
                  <Globe className="size-3.5 mr-1" />
                  手机浏览器（HTTP）
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={pairingMode === "native" ? "primary" : "ghost"}
                  onClick={() => {
                    setPairingMode("native");
                    setCopied(false);
                  }}
                >
                  <Smartphone className="size-3.5 mr-1" />
                  手机 App（HTTPS）
                </Button>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={busy || !effectiveModeEnabled}
                onClick={() => void handleCreatePairing(pairingMode)}
              >
                <QrCode className="size-4 mr-1.5" />
                {qrValue
                  ? "重新生成二维码"
                  : pairingMode === "web"
                    ? "生成浏览器二维码"
                    : "生成 App 二维码"}
              </Button>
              {qrValue && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => void handleCopyValue()}
                  >
                    {copied ? (
                      <Check className="size-3.5 mr-1" />
                    ) : (
                      <Copy className="size-3.5 mr-1" />
                    )}
                    {copied ? "已复制" : "复制配对链接"}
                  </Button>
                  <Badge variant="default">
                    {remainingSeconds}s 后过期 · 仅限一次
                  </Badge>
                </>
              )}
            </div>

            {qrValue && (
              <div className="flex flex-col sm:flex-row items-center gap-4 rounded-xl border border-border p-4 bg-muted/30">
                <div className="rounded-lg overflow-hidden bg-white p-2 shadow-sm shrink-0">
                  <QrCodeSvg
                    value={qrValue}
                    size={188}
                    label={
                      pairingMode === "web"
                        ? "Morphz 手机浏览器二维码"
                        : "Morphz 手机 App 配对二维码"
                    }
                  />
                </div>
                <div className="flex flex-col gap-1.5 text-xs text-muted-foreground min-w-0">
                  <div className="text-sm font-medium text-foreground">
                    {pairingMode === "web"
                      ? "用手机系统相机扫码直接打开网页版"
                      : "用 Morphz 手机端扫码连接"}
                  </div>
                  <div>
                    地址：
                    <span className="font-mono break-all">
                      {pairingMode === "web"
                        ? webPairing?.webUrl
                        : nativePairing?.serverUrl}
                    </span>
                  </div>
                  {pairingMode === "native" && nativePairing && (
                    <div>
                      指纹：
                      <span className="font-mono">
                        {formatShortFingerprint(nativePairing.certFingerprint)}
                      </span>
                    </div>
                  )}
                  <div>
                    {pairingMode === "web"
                      ? "二维码不含长期令牌；扫码后一次性票据立即失效，浏览器自动换取加密 HttpOnly 会话 Cookie，可随时在下方吊销。"
                      : "二维码不含长期令牌；扫码交换成功后本机才会签发可独立吊销的设备令牌。"}
                  </div>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {(error || state?.error) && (
        <div className="settings-row-embed">
          <SettingsInlineBanner tone="error">
            {error || state?.error}
          </SettingsInlineBanner>
        </div>
      )}

      <div className="settings-row-embed flex flex-col gap-2">
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>已配对的手机设备（{activeDevices.length}）</span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => void loadDevices()}
          >
            刷新
          </Button>
        </div>
        {activeDevices.length === 0 ? (
          <div className="text-xs text-muted-foreground py-2">
            暂无已配对手机设备。
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-border rounded-lg border border-border">
            {activeDevices.map((dev) => {
              const isWeb =
                dev.kind === "web" || dev.name.startsWith("手机网页 · ");
              return (
                <div
                  key={dev.tokenId}
                  className="flex items-center justify-between gap-3 px-3 py-2.5"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    {isWeb ? (
                      <Globe className="size-4 text-muted-foreground shrink-0" />
                    ) : (
                      <Smartphone className="size-4 text-muted-foreground shrink-0" />
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-sm font-medium text-foreground truncate">
                          {dev.name}
                        </span>
                        <Badge variant="default">
                          {isWeb ? "浏览器" : "App"}
                        </Badge>
                      </div>
                      <div className="text-xs text-muted-foreground font-mono truncate">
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
                    aria-label={`吊销 ${dev.name}`}
                  >
                    <Trash2 className="size-3.5 text-destructive mr-1" />
                    吊销
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </SettingsGroup>
  );
}
