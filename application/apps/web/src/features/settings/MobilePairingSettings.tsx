import { useCallback, useEffect, useState } from "react";
import { Check, Copy, QrCode, RefreshCw, ShieldCheck, Smartphone, Trash2 } from "lucide-react";
import type {
  DesktopLocalMobileState,
  LocalMobileDeviceSummary,
  LocalMobilePairingResult,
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
  const [pairing, setPairing] = useState<LocalMobilePairingResult | null>(null);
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
        if (alive) setState(initial);
      })
      .catch((cause) => {
        if (alive) setError(cause instanceof Error ? cause.message : "无法读取手机连接状态。");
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

  useEffect(() => {
    if (!pairing) {
      setRemainingSeconds(0);
      return;
    }
    const update = () => {
      const left = Math.max(0, Math.ceil((Date.parse(pairing.expiresAt) - Date.now()) / 1000));
      setRemainingSeconds(left);
      if (left <= 0) {
        setPairing(null);
        void loadDevices();
      }
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [pairing, loadDevices]);

  if (!bridge) return null;

  async function toggleEnabled(nextEnabled: boolean) {
    if (!bridge) return;
    setBusy(true);
    setError("");
    try {
      const next = await bridge.setEnabled(nextEnabled);
      setState(next);
      if (!nextEnabled) setPairing(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "切换手机连接开关失败。");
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
      setPairing(null);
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

  async function handleCreatePairing() {
    if (!bridge) return;
    setBusy(true);
    setError("");
    setCopied(false);
    try {
      const chosen = collaborators.find((c) => c.id === selectedCollaboratorId) ?? null;
      const result = await bridge.createPairing({
        collaboratorId: chosen?.id ?? null,
        collaboratorName: chosen?.name ?? null,
      });
      setPairing(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "生成配对二维码失败。");
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyUri() {
    if (!pairing) return;
    try {
      await navigator.clipboard.writeText(pairing.pairingUri);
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

  const activeDevices = devices.filter((d) => d.status === "active" && !d.revokedAt);

  return (
    <SettingsGroup
      id="settings-card-mobile-pairing"
      title="连接手机（局域网扫码）"
      description="在同一 Wi-Fi 或 Tailscale 内网下，通过自签 HTTPS 证书指纹校验直连本机；无需互联网，默认关闭。"
      scope="device"
    >
      <SettingsRow
        as="label"
        label="允许手机扫码连接"
        description={
          state?.running && state.serverUrl
            ? `监听中 · ${state.serverUrl}`
            : "关闭时仅允许本机回环访问"
        }
        control={
          <Switch
            aria-label="允许手机扫码连接"
            checked={Boolean(state?.enabled)}
            disabled={busy || state?.available === false}
            onChange={(event) => void toggleEnabled(event.target.checked)}
          />
        }
      />

      {state?.enabled && (
        <>
          <SettingsRow
            label="接入地址"
            description="选择手机可达的局域网或 Tailscale IP"
            control={
              <div className="flex items-center gap-2">
                <Select
                  aria-label="接入地址"
                  value={state.preferredHost ?? ""}
                  disabled={busy}
                  onChange={(event) => void handleHostChange(event.target.value)}
                >
                  <option value="">自动推荐</option>
                  {state.hosts.map((host) => (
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

          <SettingsRow
            label="证书指纹（SHA-256）"
            description="二维码内嵌该指纹，手机严格校验后才建立 HTTPS 连接"
            control={
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground font-mono">
                <ShieldCheck className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>{formatShortFingerprint(state.certFingerprint)}</span>
              </div>
            }
          />

          {collaborators.length > 0 && (
            <SettingsRow
              label="配对身份（Principal）"
              description="身份决定权限；团队与协作者模式按所选身份授权"
              control={
                <Select
                  aria-label="配对身份"
                  value={selectedCollaboratorId}
                  disabled={busy}
                  onChange={(event) => {
                    setSelectedCollaboratorId(event.target.value);
                    setPairing(null);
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
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() => void handleCreatePairing()}
              >
                <QrCode className="size-4 mr-1.5" />
                {pairing ? "重新生成二维码" : "生成配对二维码"}
              </Button>
              {pairing && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => void handleCopyUri()}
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

            {pairing && (
              <div className="flex flex-col sm:flex-row items-center gap-4 rounded-xl border border-border p-4 bg-muted/30">
                <div className="rounded-lg overflow-hidden bg-white p-2 shadow-sm shrink-0">
                  <QrCodeSvg value={pairing.pairingUri} size={188} label="Morphz 手机配对二维码" />
                </div>
                <div className="flex flex-col gap-1.5 text-xs text-muted-foreground min-w-0">
                  <div className="text-sm font-medium text-foreground">
                    用 Morphz 手机端扫码连接
                  </div>
                  <div>地址：<span className="font-mono">{pairing.serverUrl}</span></div>
                  <div>指纹：<span className="font-mono">{formatShortFingerprint(pairing.certFingerprint)}</span></div>
                  <div>二维码不含长期令牌；扫码交换成功后本机才会签发可独立吊销的设备令牌。</div>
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
          <Button type="button" size="xs" variant="ghost" onClick={() => void loadDevices()}>
            刷新
          </Button>
        </div>
        {activeDevices.length === 0 ? (
          <div className="text-xs text-muted-foreground py-2">
            暂无已配对手机设备。
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-border rounded-lg border border-border">
            {activeDevices.map((dev) => (
              <div
                key={dev.tokenId}
                className="flex items-center justify-between gap-3 px-3 py-2.5"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <Smartphone className="size-4 text-muted-foreground shrink-0" />
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-foreground truncate">
                      {dev.name}
                    </div>
                    <div className="text-xs text-muted-foreground font-mono truncate">
                      {dev.tokenPrefix}…
                      {dev.collaboratorName ? ` · 协作者 ${dev.collaboratorName}` : ""}
                      {dev.lastUsedAt ? ` · 最近活跃 ${formatTime(dev.lastUsedAt)}` : ""}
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
            ))}
          </div>
        )}
      </div>
    </SettingsGroup>
  );
}
