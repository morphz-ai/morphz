import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  Check,
  Cloud,
  Copy,
  Laptop,
  Power,
  RefreshCw,
  Save,
  Terminal,
} from "lucide-react";
import { invalidateExecutionTargetsCache } from "./ComposerSessionPermissions.js";
import type { CloudSandboxStatus } from "./desktop.js";
import {
  type EdgePairingResult,
  formatPairingCountdown,
  resolveEdgePairingCommands,
} from "./edge-pairing-commands.js";
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FieldError,
  Input,
  Separator,
} from "./components/ui/index.js";

export type { CloudSandboxQuota, CloudSandboxStatus } from "./desktop.js";

function friendlyCloudError(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message) {
    if (cause.message.includes("No handler registered for 'cloud:")) {
      return "桌面端主进程尚未更新，请完全退出 Morphz（⌘Q）并重新打开后再试。";
    }
    return cause.message;
  }
  return fallback;
}

async function readCloudJson<T>(
  url: string,
  init?: RequestInit,
  fallback = "请求失败，请稍后重试。",
): Promise<T> {
  const res = await fetch(url, {
    credentials: "same-origin",
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const payload = (await res.json().catch(() => ({}))) as {
    error?: { message?: string };
    message?: string;
  } & T;
  if (!res.ok) {
    throw new Error(payload?.error?.message || payload?.message || fallback);
  }
  return payload;
}

async function fetchCloudSandboxStatus(): Promise<CloudSandboxStatus> {
  const cloudBridge = window.morphzDesktop?.cloud;
  if (cloudBridge?.getSandboxStatus) {
    return cloudBridge.getSandboxStatus();
  }
  return readCloudJson<CloudSandboxStatus>(
    "/api/cloud/sandbox",
    { method: "GET" },
    "读取云端沙盒状态失败。",
  );
}

async function triggerCloudSandboxAction(
  action: "enable" | "wake" | "checkpoint" | "disable",
  fallbackError: string,
): Promise<CloudSandboxStatus> {
  const cloudBridge = window.morphzDesktop?.cloud;
  if (cloudBridge?.sandboxAction) {
    return cloudBridge.sandboxAction(action, {});
  }
  return readCloudJson<CloudSandboxStatus>(
    `/api/cloud/sandbox/${action}`,
    { method: "POST", body: "{}" },
    fallbackError,
  );
}

async function requestCloudEdgePairing(options: {
  expires_in_seconds: number;
}): Promise<EdgePairingResult> {
  const cloudBridge = window.morphzDesktop?.cloud;
  if (cloudBridge?.createEdgePairing) {
    return cloudBridge.createEdgePairing(options);
  }
  return readCloudJson<EdgePairingResult>(
    "/api/cloud/edge-pairing",
    { method: "POST", body: JSON.stringify(options) },
    "生成配对命令失败，请稍后重试。",
  );
}

export function CloudSandboxPanel({
  onChanged,
  compact = false,
}: {
  onChanged?: () => void;
  compact?: boolean;
}) {
  const panelId = useId();
  const [status, setStatus] = useState<CloudSandboxStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [acting, setActing] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const next = await fetchCloudSandboxStatus();
      setStatus(next);
    } catch (cause) {
      setError(friendlyCloudError(cause, "读取云端沙盒状态失败。"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onSandboxChanged = (event: Event) => {
      const sourceId = (event as CustomEvent<string | undefined>).detail;
      if (sourceId && sourceId === panelId) return;
      void refresh();
    };
    window.addEventListener("morphz:sandbox-changed", onSandboxChanged);
    return () => {
      window.removeEventListener("morphz:sandbox-changed", onSandboxChanged);
    };
  }, [refresh, panelId]);

  async function runSandboxAction(
    action: "enable" | "wake" | "checkpoint" | "disable",
    fallbackError: string,
  ) {
    setActing(true);
    setError("");
    try {
      const next = await triggerCloudSandboxAction(action, fallbackError);
      setStatus((prev) => ({
        ...next,
        quota: prev?.quota ?? next.quota,
      }));
      invalidateExecutionTargetsCache();
      window.dispatchEvent(
        new CustomEvent("morphz:sandbox-changed", { detail: panelId }),
      );
      onChanged?.();
    } catch (cause) {
      setError(friendlyCloudError(cause, fallbackError));
    } finally {
      setActing(false);
    }
  }

  const quotaDisabled = Boolean(
    status?.quota &&
      (!status.quota.sandboxEnabled || status.quota.maxSandboxes <= 0),
  );
  const badge = !status
    ? { label: loading ? "加载中…" : "未知", variant: "outline" as const }
    : !status.available
      ? { label: "暂不可用", variant: "outline" as const }
      : quotaDisabled && !status.enabled
        ? { label: "未开通", variant: "outline" as const }
        : status.enabled && status.running
          ? { label: "运行中", variant: "accent" as const }
          : status.enabled
            ? { label: "休眠中", variant: "default" as const }
            : { label: "未开启", variant: "outline" as const };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Cloud size={15} aria-hidden="true" />
          <span className="text-sm font-medium text-foreground">
            云端沙盒
          </span>
          <Badge variant={badge.variant}>{badge.label}</Badge>
        </div>
        <Button
          size="sm"
          variant="ghost"
          disabled={loading || acting}
          onClick={() => void refresh()}
        >
          <RefreshCw
            size={13}
            className={`mr-1 ${loading ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          刷新
        </Button>
      </div>

      {!compact && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          无需在本地安装软件，开启后即可在云端运行命令和处理文件，闲置一段时间后会自动休眠。
        </p>
      )}

      {error && <FieldError>{error}</FieldError>}
      {status?.lastError && !error && (
        <FieldError>{status.lastError}</FieldError>
      )}

      {status && !status.available ? (
        <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          当前暂未开放云端沙盒，你可以接入自己的电脑作为执行节点。
        </p>
      ) : status && quotaDisabled && !status.enabled ? (
        <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          当前账号暂未开通云端沙盒，你可以接入自己的电脑作为执行节点。
        </p>
      ) : status ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2.5 text-xs">
          <div className="min-w-0 space-y-0.5">
            <div className="font-medium text-foreground">
              {status.enabled
                ? status.running
                  ? "已就绪，可在对话中直接使用"
                  : "当前处于休眠状态，有任务时会自动唤醒"
                : "开启后可直接在云端运行命令和处理文件"}
            </div>
            {status.nodeId && (
              <div className="font-mono text-[11px] text-muted-foreground break-all">
                {status.nodeId}
                {status.instanceType ? ` · ${status.instanceType}` : ""}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {!status.enabled ? (
              <Button
                size="sm"
                variant="primary"
                disabled={acting || loading}
                onClick={() =>
                  void runSandboxAction("enable", "开启云端沙盒失败。")
                }
              >
                <Power size={13} className="mr-1" aria-hidden="true" />
                {acting ? "开启中…" : "开启"}
              </Button>
            ) : (
              <>
                {!status.running ? (
                  <Button
                    size="sm"
                    variant="default"
                    disabled={acting || loading}
                    onClick={() =>
                      void runSandboxAction("wake", "唤醒云端沙盒失败。")
                    }
                  >
                    <Power size={13} className="mr-1" aria-hidden="true" />
                    {acting ? "唤醒中…" : "唤醒"}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={acting || loading}
                    onClick={() =>
                      void runSandboxAction(
                        "checkpoint",
                        "保存沙盒状态失败。",
                      )
                    }
                  >
                    <Save size={13} className="mr-1" aria-hidden="true" />
                    {acting ? "保存中…" : "保存状态"}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={acting || loading}
                  onClick={() =>
                    void runSandboxAction("disable", "停用云端沙盒失败。")
                  }
                >
                  停用
                </Button>
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function CommandCopyBox({
  label,
  command,
  copiedKey,
  copyId,
  disabled = false,
  disabledTitle,
  dimmed = false,
  onCopy,
}: {
  label: string;
  command: string;
  copiedKey: string | null;
  copyId: string;
  disabled?: boolean;
  disabledTitle?: string;
  dimmed?: boolean;
  onCopy(key: string, text: string): void;
}) {
  const copied = copiedKey === copyId;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">{label}</span>
        <Button
          size="sm"
          variant={copied ? "secondary" : "outline"}
          disabled={disabled}
          title={disabled ? disabledTitle : undefined}
          onClick={() => onCopy(copyId, command)}
        >
          {copied ? (
            <>
              <Check size={13} className="mr-1" aria-hidden="true" />
              已复制
            </>
          ) : (
            <>
              <Copy size={13} className="mr-1" aria-hidden="true" />
              复制命令
            </>
          )}
        </Button>
      </div>
      <pre
        className={`overflow-x-hidden rounded-md border border-border bg-muted/50 px-3 py-2 font-mono text-[11px] leading-relaxed text-foreground whitespace-pre-wrap break-all ${
          dimmed ? "opacity-50 select-none" : "select-all"
        }`}
      >
        {command}
      </pre>
    </div>
  );
}

export function AddExecutionNodeDialog({
  open,
  initialTab = "device",
  onClose,
  onNodeChanged,
}: {
  open: boolean;
  initialTab?: "device" | "sandbox";
  onClose(): void;
  onNodeChanged?(): void;
}) {
  const titleId = useId();
  const [tab, setTab] = useState<"device" | "sandbox">(initialTab);
  const [nodeName, setNodeName] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [pairing, setPairing] = useState<EdgePairingResult | null>(null);
  const [pairingLoading, setPairingLoading] = useState(false);
  const [pairingError, setPairingError] = useState("");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const wasOpenRef = useRef(false);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const generatePairing = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setPairingLoading(true);
    setPairingError("");
    try {
      const result = await requestCloudEdgePairing({
        expires_in_seconds: 600,
      });
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setPairing(result);
      setNowMs(Date.now());
      setCopiedKey(null);
    } catch (cause) {
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setPairingError(friendlyCloudError(cause, "生成配对命令失败。"));
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setPairingLoading(false);
      }
    }
  }, []);
  const generatePairingRef = useRef(generatePairing);
  generatePairingRef.current = generatePairing;
  const pairingRef = useRef(pairing);
  pairingRef.current = pairing;
  const pairingLoadingRef = useRef(pairingLoading);
  pairingLoadingRef.current = pairingLoading;

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      setTab(initialTab);
      const now = Date.now();
      setNowMs(now);
      const current = pairingRef.current;
      const expired =
        current?.expiresAt && Date.parse(current.expiresAt) <= now;
      if (
        initialTab === "device" &&
        !pairingLoadingRef.current &&
        (!current || expired)
      ) {
        void generatePairingRef.current();
      }
    }
  }, [open, initialTab]);

  const countdown = pairing
    ? formatPairingCountdown(pairing.expiresAt, nowMs)
    : null;
  const isExpired = Boolean(countdown?.expired);

  useEffect(() => {
    if (!open || !pairing?.expiresAt || isExpired) return;
    // Presentation-only countdown clock; performs no network or DB I/O.
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, pairing?.expiresAt, isExpired]);

  async function handleCopy(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 2000);
    } catch {
      setPairingError("未能访问剪贴板，请手动选中命令复制。");
    }
  }

  if (!open) return null;

  const { installCommand, foregroundCommand, cliCommand } =
    resolveEdgePairingCommands(pairing, { nodeName, workspace });
  const primaryCommand = installCommand || cliCommand;
  const disabledTitle = isExpired ? "配对码已过期，请重新生成" : undefined;

  return (
    <Dialog
      className="add-node-dialog"
      aria-labelledby={titleId}
      onClose={onClose}
      size="lg"
    >
      <DialogHeader>
        <DialogTitle id={titleId}>添加执行节点</DialogTitle>
        <DialogClose aria-label="关闭添加执行节点" onClick={onClose} />
      </DialogHeader>

      <DialogBody className="space-y-4">
        <div
          className="inline-flex w-fit rounded-lg border border-border bg-muted/40 p-1"
          role="tablist"
          aria-label="执行节点类型"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "device"}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              tab === "device"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => {
              setTab("device");
              const now = Date.now();
              setNowMs(now);
              const expired =
                pairing?.expiresAt && Date.parse(pairing.expiresAt) <= now;
              if (!pairingLoading && (!pairing || expired)) {
                void generatePairing();
              }
            }}
          >
            <Laptop size={14} aria-hidden="true" />
            我的电脑
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "sandbox"}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              tab === "sandbox"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => setTab("sandbox")}
          >
            <Cloud size={14} aria-hidden="true" />
            云端沙盒
          </button>
        </div>

        {tab === "device" ? (
          <div className="space-y-3">
            <p className="text-xs leading-relaxed text-muted-foreground">
              在 Mac 或 Linux 电脑的终端运行下方命令，即可将这台电脑接入 Morphz。安装后默认在后台运行并随开机启动。
            </p>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <label className="space-y-1 text-xs">
                <span className="font-medium text-foreground">
                  设备名称（可选）
                </span>
                <Input
                  value={nodeName}
                  maxLength={100}
                  placeholder="默认使用电脑名称"
                  onChange={(e) => {
                    setNodeName(e.target.value);
                    setCopiedKey(null);
                  }}
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="font-medium text-foreground">
                  工作目录（可选）
                </span>
                <Input
                  value={workspace}
                  maxLength={512}
                  placeholder="默认 ~/.morphz/workspace"
                  onChange={(e) => {
                    setWorkspace(e.target.value);
                    setCopiedKey(null);
                  }}
                />
              </label>
            </div>

            {pairingError && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <FieldError>{pairingError}</FieldError>
                {!pairing && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={pairingLoading}
                    onClick={() => void generatePairing()}
                  >
                    <RefreshCw
                      size={13}
                      className={pairingLoading ? "animate-spin" : undefined}
                      aria-hidden="true"
                    />
                    {pairingLoading ? "生成中…" : "重新生成"}
                  </Button>
                )}
              </div>
            )}

            {pairingLoading && !pairing && (
              <div className="flex items-center gap-2 rounded-md border border-border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground">
                <RefreshCw
                  size={13}
                  className="animate-spin shrink-0"
                  aria-hidden="true"
                />
                <span>正在生成配对命令…</span>
              </div>
            )}

            {primaryCommand && (
              <div className="space-y-1.5">
                <CommandCopyBox
                  label="终端安装命令"
                  command={primaryCommand}
                  copyId="install"
                  copiedKey={copiedKey}
                  disabled={pairingLoading || isExpired}
                  disabledTitle={disabledTitle}
                  dimmed={isExpired}
                  onCopy={(k, t) => void handleCopy(k, t)}
                />
                {countdown && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <span
                      className={`text-xs tabular-nums ${
                        countdown.expired
                          ? "font-medium text-destructive"
                          : "text-muted-foreground"
                      }`}
                    >
                      {countdown.text}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant={countdown.expired ? "primary" : "ghost"}
                      disabled={pairingLoading}
                      onClick={() => void generatePairing()}
                    >
                      <RefreshCw
                        size={12}
                        className={pairingLoading ? "animate-spin" : undefined}
                        aria-hidden="true"
                      />
                      {pairingLoading ? "生成中…" : "重新生成"}
                    </Button>
                  </div>
                )}
              </div>
            )}

            {(foregroundCommand || cliCommand) && (
              <details className="rounded-md border border-border px-3 py-2 text-xs">
                <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
                  <Terminal
                    size={13}
                    className="mr-1.5 inline-block"
                    aria-hidden="true"
                  />
                  其他运行方式
                </summary>
                <div className="mt-2.5 space-y-2.5">
                  {foregroundCommand && (
                    <CommandCopyBox
                      label="仅前台运行（不安装为后台服务）"
                      command={foregroundCommand}
                      copyId="foreground"
                      copiedKey={copiedKey}
                      disabled={pairingLoading || isExpired}
                      disabledTitle={disabledTitle}
                      dimmed={isExpired}
                      onCopy={(k, t) => void handleCopy(k, t)}
                    />
                  )}
                  {cliCommand && (
                    <CommandCopyBox
                      label="已安装 morphz-edge 时直接运行"
                      command={cliCommand}
                      copyId="cli"
                      copiedKey={copiedKey}
                      disabled={pairingLoading || isExpired}
                      disabledTitle={disabledTitle}
                      dimmed={isExpired}
                      onCopy={(k, t) => void handleCopy(k, t)}
                    />
                  )}
                </div>
              </details>
            )}

            <Separator />

            <div className="space-y-1 text-[11px] leading-relaxed text-muted-foreground">
              <div>
                • 同一台电脑若已接入过，再次运行安装命令会自动直接重启，无需再次配对。
              </div>
              <div>
                • 常用命令：<code>morphz-edge service status</code> /{" "}
                <code>restart</code> / <code>stop</code>
              </div>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <CloudSandboxPanel
              onChanged={() => {
                onNodeChanged?.();
              }}
            />
          </div>
        )}
      </DialogBody>

      <DialogFooter>
        <Button size="sm" variant="ghost" onClick={onClose}>
          关闭
        </Button>
        {tab === "device" && (
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              invalidateExecutionTargetsCache();
              onNodeChanged?.();
              onClose();
            }}
          >
            <RefreshCw size={13} className="mr-1" aria-hidden="true" />
            完成并刷新
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}
