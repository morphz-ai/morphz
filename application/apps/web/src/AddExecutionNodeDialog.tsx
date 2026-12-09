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
  Badge,
  Button,
  Dialog,
  DialogClose,
  DialogHeader,
  DialogTitle,
  FieldError,
  Input,
  Separator,
} from "./components/ui/index.js";

export type { CloudSandboxQuota, CloudSandboxStatus } from "./desktop.js";

type EdgePairingResult = {
  code: string;
  expiresAt: string;
  serverUrl: string;
  agentId: string;
  installScriptUrl?: string;
  installCommand?: string;
  foregroundCommand?: string;
  cliCommand?: string;
};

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
  node_name?: string;
  workspace?: string;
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

function formatCountdown(expiresAt: string, nowMs: number): {
  expired: boolean;
  text: string;
} {
  const target = Date.parse(expiresAt);
  if (!Number.isFinite(target)) {
    return { expired: false, text: "有效期 10 分钟" };
  }
  const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  if (diffSec <= 0) {
    return { expired: true, text: "配对码已过期，请点击重新生成" };
  }
  const min = Math.floor(diffSec / 60);
  const sec = diffSec % 60;
  return {
    expired: false,
    text: `剩余有效时间 ${min}:${String(sec).padStart(2, "0")}`,
  };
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
    ? { label: loading ? "读取中…" : "未知", variant: "outline" as const }
    : !status.available
      ? { label: "环境未启用", variant: "outline" as const }
      : quotaDisabled && !status.enabled
        ? { label: "配额未开通", variant: "outline" as const }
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
            云端托管沙盒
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
          刷新状态
        </Button>
      </div>

      {!compact && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          云端沙盒无需在本地安装软件即可直接执行命令、读写{" "}
          <code>/workspace</code> 与处理文件，空闲后会自动休眠以节省资源。
        </p>
      )}

      {error && <FieldError>{error}</FieldError>}
      {status?.lastError && !error && (
        <FieldError>{status.lastError}</FieldError>
      )}

      {status && !status.available ? (
        <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          当前云端部署暂未开放托管沙盒容器，请接入本地执行节点后继续使用。
        </p>
      ) : status && quotaDisabled && !status.enabled ? (
        <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          当前账号内测配额暂未包含云端沙盒；你仍可无限接入自己的电脑节点。
        </p>
      ) : status ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2.5 text-xs">
          <div className="min-w-0 space-y-0.5">
            <div className="font-medium text-foreground">
              {status.enabled
                ? status.running
                  ? "沙盒当前在线，可直接用于对话工具执行"
                  : "沙盒已开启（当前处于休眠快照状态）"
                : "尚未启用云端沙盒"}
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
                {acting ? "正在开启…" : "开启云端沙盒"}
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
                    {acting ? "唤醒中…" : "立即唤醒"}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={acting || loading}
                    onClick={() =>
                      void runSandboxAction(
                        "checkpoint",
                        "保存沙盒快照失败。",
                      )
                    }
                  >
                    <Save size={13} className="mr-1" aria-hidden="true" />
                    {acting ? "保存中…" : "保存快照"}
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
  onCopy,
}: {
  label: string;
  command: string;
  copiedKey: string | null;
  copyId: string;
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
      <pre className="overflow-x-auto rounded-md border border-border bg-muted/50 px-3 py-2 font-mono text-[11px] leading-relaxed text-foreground select-all whitespace-pre-wrap break-all">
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

  const generatePairing = useCallback(
    async (overrideName?: string, overrideWorkspace?: string) => {
      setPairingLoading(true);
      setPairingError("");
      try {
        const body: {
          expires_in_seconds: number;
          node_name?: string;
          workspace?: string;
        } = { expires_in_seconds: 600 };
        const cleanName = (overrideName ?? nodeName).trim();
        const cleanWorkspace = (overrideWorkspace ?? workspace).trim();
        if (cleanName) body.node_name = cleanName;
        if (cleanWorkspace) body.workspace = cleanWorkspace;
        const result = await requestCloudEdgePairing(body);
        setPairing(result);
        setNowMs(Date.now());
      } catch (cause) {
        setPairingError(friendlyCloudError(cause, "生成配对命令失败。"));
      } finally {
        setPairingLoading(false);
      }
    },
    [nodeName, workspace],
  );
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
      const current = pairingRef.current;
      const expired =
        current?.expiresAt && Date.parse(current.expiresAt) <= Date.now();
      if (
        initialTab === "device" &&
        !pairingLoadingRef.current &&
        (!current || expired)
      ) {
        void generatePairingRef.current();
      }
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (!open || !pairing?.expiresAt) return;
    // Presentation-only countdown clock; performs no network or DB I/O.
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, pairing?.expiresAt]);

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

  const countdown = pairing
    ? formatCountdown(pairing.expiresAt, nowMs)
    : null;
  const primaryCommand = pairing?.installCommand || pairing?.cliCommand || "";

  return (
    <Dialog
      className="settings-dialog"
      aria-labelledby={titleId}
      onClose={onClose}
      size="lg"
    >
      <DialogHeader>
        <DialogTitle id={titleId}>添加执行节点</DialogTitle>
        <DialogClose aria-label="关闭添加执行节点" onClick={onClose} />
      </DialogHeader>

      <div className="space-y-4 px-5 pb-5 pt-2">
        <div
          className="inline-flex rounded-lg border border-border bg-muted/40 p-1"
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
              const expired =
                pairing?.expiresAt &&
                Date.parse(pairing.expiresAt) <= Date.now();
              if (!pairingLoading && (!pairing || expired)) {
                void generatePairing();
              }
            }}
          >
            <Laptop size={14} aria-hidden="true" />
            添加我的电脑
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
              在你自己的 Mac 或 Linux 电脑终端执行下方一键安装命令，即可把该电脑绑定为当前云端工作空间的执行节点。默认注册为开机自启的用户级后台服务。
            </p>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <label className="space-y-1 text-xs">
                <span className="font-medium text-foreground">
                  节点名称（可选）
                </span>
                <Input
                  value={nodeName}
                  maxLength={100}
                  placeholder="默认使用电脑主机名"
                  disabled={pairingLoading}
                  onChange={(e) => setNodeName(e.target.value)}
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="font-medium text-foreground">
                  默认工作目录（可选）
                </span>
                <Input
                  value={workspace}
                  maxLength={512}
                  placeholder="默认 ~/.morphz/workspace"
                  disabled={pairingLoading}
                  onChange={(e) => setWorkspace(e.target.value)}
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={pairingLoading}
                onClick={() => void generatePairing()}
              >
                <RefreshCw
                  size={13}
                  className={`mr-1 ${pairingLoading ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                {pairing ? "重新生成配对命令" : "生成配对命令"}
              </Button>
              {countdown && (
                <span
                  className={`text-xs ${
                    countdown.expired
                      ? "font-medium text-destructive"
                      : "text-muted-foreground"
                  }`}
                >
                  {countdown.text}
                </span>
              )}
            </div>

            {pairingError && <FieldError>{pairingError}</FieldError>}

            {primaryCommand && (
              <CommandCopyBox
                label="终端一键安装并启动（推荐）"
                command={primaryCommand}
                copyId="install"
                copiedKey={copiedKey}
                onCopy={(k, t) => void handleCopy(k, t)}
              />
            )}

            {(pairing?.foregroundCommand || pairing?.cliCommand) && (
              <details className="rounded-md border border-border px-3 py-2 text-xs">
                <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
                  <Terminal
                    size={13}
                    className="mr-1.5 inline-block"
                    aria-hidden="true"
                  />
                  查看前台调试或手动 CLI 命令
                </summary>
                <div className="mt-2.5 space-y-2.5">
                  {pairing.foregroundCommand && (
                    <CommandCopyBox
                      label="仅本次前台运行（不注册后台服务）"
                      command={pairing.foregroundCommand}
                      copyId="foreground"
                      copiedKey={copiedKey}
                      onCopy={(k, t) => void handleCopy(k, t)}
                    />
                  )}
                  {pairing.cliCommand && (
                    <CommandCopyBox
                      label="已安装 morphz-edge 时的手动命令"
                      command={pairing.cliCommand}
                      copyId="cli"
                      copiedKey={copiedKey}
                      onCopy={(k, t) => void handleCopy(k, t)}
                    />
                  )}
                </div>
              </details>
            )}

            <Separator />

            <div className="space-y-1 text-[11px] leading-relaxed text-muted-foreground">
              <div>
                • 同一台电脑若此前已配对过，重复运行一键安装命令时会自动跳过过期配对码并直接重启后台服务。
              </div>
              <div>
                • 日常管理可执行{" "}
                <code>morphz-edge service status --online</code>、
                <code>morphz-edge service restart</code> 或{" "}
                <code>morphz-edge service stop</code>。
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <Button size="sm" variant="ghost" onClick={onClose}>
                关闭
              </Button>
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
                我已运行，刷新节点列表
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <CloudSandboxPanel
              onChanged={() => {
                onNodeChanged?.();
              }}
            />
            <div className="flex justify-end pt-1">
              <Button size="sm" variant="ghost" onClick={onClose}>
                关闭
              </Button>
            </div>
          </div>
        )}
      </div>
    </Dialog>
  );
}
