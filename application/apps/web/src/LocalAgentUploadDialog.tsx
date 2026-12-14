import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Cloud,
  HardDrive,
  Loader2,
  Upload,
} from "lucide-react";
import type {
  CloudAgentListResponse,
  CloudAgentSummary,
  LocalAgentUploadPreflight,
  LocalAgentUploadState,
} from "./desktop.js";
import { writeDesktopCloudModeHint } from "./StartupButterflyStage.js";
import { clearStartupScopeHint } from "./startup-preload-hint.js";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FieldError,
  Input,
  Radio,
  Select,
  Separator,
  Switch,
} from "./components/ui/index.js";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "-- MB/s";
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 60) return `剩余约 ${Math.max(1, Math.round(seconds))} 秒`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `剩余约 ${mins} 分 ${secs} 秒`;
}

const CHANNEL_NAMES: Record<string, string> = {
  wechat: "微信",
  wecom: "企业微信",
  feishu: "飞书",
  dingtalk: "钉钉",
  telegram: "Telegram",
  discord: "Discord",
};

function formatChannelList(channels: string[]): string {
  return channels.map((c) => CHANNEL_NAMES[c] ?? c).join("、");
}

function stageStepIndex(stage: string): number {
  if (stage === "snapshotting" || stage === "compressing") return 1;
  if (stage === "preparing" || stage === "uploading_parts" || stage === "committing") return 2;
  if (stage === "restoring" || stage === "booting" || stage === "ready") return 3;
  return 0;
}

function stageDescription(stage: string): string {
  switch (stage) {
    case "snapshotting":
      return "正在制作一致性的数据库与文件副本…";
    case "compressing":
      return "正在流式压缩打包…";
    case "preparing":
      return "正在向云端申请分片直传通道…";
    case "uploading_parts":
      return "正在并发分片直传到云端存储…";
    case "committing":
      return "正在提交校验分片清单…";
    case "restoring":
      return "正在云端节点恢复数据并生成加密快照…";
    case "booting":
      return "正在启动云端容器并验证健康状态…";
    case "ready":
      return "云端 Agent 已部署就绪！";
    case "aborted":
      return "已取消上传。";
    case "failed":
      return "上传或恢复失败。";
    default:
      return "准备就绪。";
  }
}

export function LocalAgentUploadDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const cloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [preflight, setPreflight] = useState<LocalAgentUploadPreflight | null>(null);
  const [agentList, setAgentList] = useState<CloudAgentListResponse | null>(null);

  const [mode, setMode] = useState<"create" | "overwrite">("create");
  const [title, setTitle] = useState("");
  const [targetAgentId, setTargetAgentId] = useState("");
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [includeModelConfig, setIncludeModelConfig] = useState(true);
  const [includeChannels, setIncludeChannels] = useState(false);

  const [uploadState, setUploadState] = useState<LocalAgentUploadState | null>(null);
  const [actionError, setActionError] = useState("");
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    if (!open || !cloudBridge) return;
    let cancelled = false;
    setActionError("");
    setLoadError("");
    setConfirmOverwrite(false);

    const unsubscribe = cloudBridge.onUploadState?.((next) => {
      if (!cancelled) setUploadState(next);
    });

    void (async () => {
      setLoading(true);
      try {
        const currentState = await cloudBridge.uploadState?.().catch(() => null);
        if (cancelled) return;
        if (currentState) setUploadState(currentState);
        if (currentState?.uploading) {
          setStep(4);
        } else {
          setStep(1);
        }

        const [pre, list] = await Promise.all([
          cloudBridge.uploadPreflight?.() ?? Promise.resolve(null),
          cloudBridge.listAgents?.().catch(() => null) ?? Promise.resolve(null),
        ]);
        if (cancelled) return;
        if (pre) {
          setPreflight(pre);
          setTitle(pre.defaultTitle || "本机迁移");
          setIncludeModelConfig(pre.hasModelConfig);
          setIncludeChannels(false);
        }
        if (list) {
          setAgentList(list);
          const importedTarget = list.agents.find(
            (item) => item.sourceKind === "local_imported",
          );
          const preferredTarget =
            importedTarget?.agentId ?? list.agents[0]?.agentId ?? "";
          setTargetAgentId(preferredTarget);
          const maxCreated = list.quota?.maxAgents ?? 1;
          const maxImported =
            list.quota?.maxImportedAgents ?? (maxCreated > 0 ? 1 : 0);
          const usedImported =
            list.quota?.usedImportedAgents ??
            list.agents.filter((a) => a.sourceKind === "local_imported").length;
          const importSlotAvailable =
            maxImported > 0 && usedImported < maxImported;
          if (!importSlotAvailable && preferredTarget) {
            setMode("overwrite");
          } else {
            setMode("create");
          }
        }
      } catch (cause) {
        if (!cancelled) {
          setLoadError(
            cause instanceof Error && cause.message
              ? cause.message
              : "读取本机数据或云端配额失败。",
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [open, cloudBridge]);

  if (!open || !cloudBridge) return null;

  const agents: CloudAgentSummary[] = agentList?.agents ?? [];
  const quota = agentList?.quota ?? null;
  const maxCreatedAgents = quota?.maxAgents ?? 1;
  const maxImportedAgents =
    quota?.maxImportedAgents ?? (maxCreatedAgents > 0 ? 1 : 0);
  const usedImportedAgents =
    quota?.usedImportedAgents ??
    agents.filter((a) => a.sourceKind === "local_imported").length;
  const importSlotAvailable =
    maxImportedAgents > 0 && usedImportedAgents < maxImportedAgents;
  const isUploading = Boolean(uploadState?.uploading);
  const effectiveStage = uploadState?.stage ?? "idle";

  const canProceedStep1 = Boolean(!loading && preflight?.available);
  const canProceedStep2 =
    mode === "create"
      ? importSlotAvailable && title.trim().length > 0
      : Boolean(targetAgentId && confirmOverwrite);

  async function beginUpload() {
    if (!cloudBridge?.startLocalUpload) return;
    setActionError("");
    setStep(4);
    try {
      const result = await cloudBridge.startLocalUpload({
        mode,
        targetAgentId: mode === "overwrite" ? targetAgentId : null,
        title: title.trim() || preflight?.defaultTitle || "本机迁移",
        includeModelConfig,
        includeChannels,
      });
      setUploadState(result);
    } catch (cause) {
      setActionError(
        cause instanceof Error && cause.message
          ? cause.message
          : "发起本机上传失败。",
      );
    }
  }

  async function handleCancelUpload() {
    if (!cloudBridge?.cancelLocalUpload) return;
    setActionError("");
    try {
      const next = await cloudBridge.cancelLocalUpload();
      setUploadState(next);
    } catch (cause) {
      setActionError(
        cause instanceof Error && cause.message
          ? cause.message
          : "取消上传失败。",
      );
    }
  }

  async function handleSwitchToUploadedAgent() {
    const newId = uploadState?.agent?.agentId ?? uploadState?.agentId;
    if (!newId || !cloudBridge?.switchAgent) return;
    setSwitching(true);
    setActionError("");
    try {
      clearStartupScopeHint();
      writeDesktopCloudModeHint("cloud");
      await cloudBridge.switchAgent(newId, undefined, { enterCloud: true });
      onClose();
    } catch (cause) {
      setActionError(
        cause instanceof Error && cause.message
          ? cause.message
          : "切换到云端 Agent 失败。",
      );
    } finally {
      setSwitching(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={isUploading || switching ? undefined : onClose}
      busy={isUploading || switching}
      size="lg"
      aria-label="上传本机 Agent 到云端"
    >
      <DialogHeader>
        <div className="flex items-center justify-between gap-2">
          <DialogTitle>上传本机 Agent 到云端</DialogTitle>
          <Badge variant="outline">步骤 {step} / 4</Badge>
        </div>
      </DialogHeader>

      <DialogBody className="space-y-4">
        {loadError && <FieldError>{loadError}</FieldError>}
        {actionError && <FieldError>{actionError}</FieldError>}

        {step === 1 && (
          <div className="space-y-3">
            <div className="text-sm font-medium text-foreground">
              1. 本机数据预检
            </div>
            {loading ? (
              <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 p-4 text-xs text-muted-foreground">
                <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                正在扫描本机对话记忆、资料库与附件体积…
              </div>
            ) : preflight ? (
              <>
                {!preflight.available ? (
                  <FieldError>
                    {preflight.unavailableReason || "本机 Agent 数据不可用。"}
                  </FieldError>
                ) : (
                  <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">对话历史与记忆</span>
                      <span className="font-mono font-medium text-foreground">
                        {formatBytes(preflight.breakdown.conversationsAndMemoryBytes)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">文档资料与工作台</span>
                      <span className="font-mono font-medium text-foreground">
                        {formatBytes(preflight.breakdown.documentsAndWorkspaceBytes)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">消息附件与原文件</span>
                      <span className="font-mono font-medium text-foreground">
                        {formatBytes(preflight.breakdown.attachmentsBytes)}
                      </span>
                    </div>
                    <Separator />
                    <div className="flex items-center justify-between text-sm">
                      <span className="font-medium text-foreground">预计压缩上传体积</span>
                      <span className="font-mono font-semibold text-foreground">
                        约 {formatBytes(preflight.breakdown.estimatedArchiveBytes)}
                      </span>
                    </div>
                  </div>
                )}
                <p className="text-xs text-muted-foreground">
                  打包过程仅读取只读副本，不会修改本机当前对话与配置。
                </p>
              </>
            ) : null}
          </div>
        )}

        {step === 2 && (
          <div className="space-y-3">
            <div className="text-sm font-medium text-foreground">
              2. 选择云端目标位置
            </div>

            <label
              className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border p-3 text-xs transition-colors hover:bg-muted/30"
              data-disabled={!importSlotAvailable ? "true" : undefined}
            >
              <Radio
                name="upload-mode"
                checked={mode === "create"}
                disabled={!importSlotAvailable}
                onChange={() => setMode("create")}
                className="mt-0.5"
              />
              <div className="flex-1 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium text-foreground">
                    作为独立云端 Agent 上传（推荐）
                  </span>
                  {importSlotAvailable ? (
                    <Badge variant="accent">专属席位 · 免费</Badge>
                  ) : (
                    <Badge variant="outline">专属席位已使用</Badge>
                  )}
                </div>
                <p className="text-muted-foreground">
                  {importSlotAvailable
                    ? "保留你现有的云端 Agent，使用免费保留的独立迁云席位并存运行。"
                    : "本机上云专属席位已使用。可在下方免费更新已迁入的本机 Agent，或联系管理员扩容。"}
                </p>
                {mode === "create" && importSlotAvailable && (
                  <Input
                    aria-label="新云端 Agent 名称"
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    placeholder="本机迁移"
                    maxLength={80}
                  />
                )}
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border p-3 text-xs transition-colors hover:bg-muted/30">
              <Radio
                name="upload-mode"
                checked={mode === "overwrite"}
                disabled={agents.length === 0}
                onChange={() => setMode("overwrite")}
                className="mt-0.5"
              />
              <div className="flex-1 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium text-foreground">
                    更新 / 覆盖现有云端 Agent
                  </span>
                  <Badge variant="outline">免费</Badge>
                </div>
                {agents.length === 0 ? (
                  <p className="text-muted-foreground">当前账号下暂无可覆盖的云端 Agent。</p>
                ) : (
                  mode === "overwrite" && (
                    <div className="space-y-2 pt-1">
                      <Select
                        aria-label="选择要覆盖的云端 Agent"
                        value={targetAgentId}
                        onChange={(event) => setTargetAgentId(event.target.value)}
                        className="w-full"
                      >
                        {agents.map((ag) => (
                          <option key={ag.agentId} value={ag.agentId}>
                            {ag.title || ag.agentId}（
                            {ag.sourceKind === "local_imported"
                              ? "本机迁入"
                              : "云端"}
                            ）
                          </option>
                        ))}
                      </Select>
                      <label className="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-2 text-xs text-foreground">
                        <Checkbox
                          checked={confirmOverwrite}
                          onChange={(event) => setConfirmOverwrite(event.target.checked)}
                          className="mt-0.5"
                        />
                        <span>
                          我确认替换该云端 Agent 的当前数据（系统会在覆盖前自动保留一份加密备份以防误操作）。
                        </span>
                      </label>
                    </div>
                  )
                )}
              </div>
            </label>
          </div>
        )}

        {step === 3 && (
          <div className="space-y-3">
            <div className="text-sm font-medium text-foreground">
              3. 安全与迁移选项
            </div>

            <div className="settings-row rounded-lg border border-border px-3 py-2.5">
              <span>
                同时迁移本机模型配置与 API Key
                <small>
                  {preflight?.hasModelConfig
                    ? "迁移后无需在云端重新配置模型（仅支持无本机路径依赖的供应商配置）。"
                    : "当前本机未检测到模型配置。"}
                </small>
              </span>
              <Switch
                aria-label="同时迁移本机模型配置"
                checked={includeModelConfig}
                disabled={!preflight?.hasModelConfig}
                onChange={(event) => setIncludeModelConfig(event.target.checked)}
              />
            </div>

            <div className="settings-row rounded-lg border border-border px-3 py-2.5">
              <span>
                同时迁移第三方消息渠道
                <small>
                  {preflight?.hasChannels
                    ? `本机有 ${preflight.activeChannelCount} 个在线渠道（${formatChannelList(preflight.activeChannels)}）。`
                    : "当前本机未检测到在线第三方渠道。"}
                </small>
              </span>
              <Switch
                aria-label="同时迁移第三方消息渠道"
                checked={includeChannels}
                disabled={!preflight?.hasChannels}
                onChange={(event) => setIncludeChannels(event.target.checked)}
              />
            </div>

            {includeChannels && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-foreground">
                <AlertTriangle
                  size={16}
                  className="mt-0.5 shrink-0 text-amber-500"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <div className="font-medium">防抢连提示</div>
                  <p className="text-muted-foreground">
                    同一个机器人凭证若同时在本机与云端在线，会互相顶掉长连接。迁完若在云端启用渠道，请停用本机对应渠道。
                  </p>
                </div>
              </div>
            )}
          </div>
        )}

        {step === 4 && (
          <div className="space-y-4">
            <div className="grid grid-cols-3 gap-2 text-xs">
              {[
                { idx: 1, label: "制作快照压缩" },
                { idx: 2, label: "分片直传云端" },
                { idx: 3, label: "云端恢复验证" },
              ].map((item) => {
                const currentStepIdx = stageStepIndex(effectiveStage);
                const done =
                  effectiveStage === "ready" || currentStepIdx > item.idx;
                const active =
                  isUploading && currentStepIdx === item.idx;
                return (
                  <div
                    key={item.idx}
                    className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-2"
                  >
                    {done ? (
                      <Check size={13} className="text-emerald-500 shrink-0" aria-hidden="true" />
                    ) : active ? (
                      <Loader2 size={13} className="animate-spin text-foreground shrink-0" aria-hidden="true" />
                    ) : (
                      <span className="h-2 w-2 rounded-full bg-muted-foreground/40 shrink-0" />
                    )}
                    <span className={done || active ? "font-medium text-foreground" : "text-muted-foreground"}>
                      {item.label}
                    </span>
                  </div>
                );
              })}
            </div>

            <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-foreground">
                  {stageDescription(effectiveStage)}
                </span>
                <span className="font-mono font-semibold text-foreground">
                  {uploadState?.progressPct ?? 0}%
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full bg-primary transition-all duration-300"
                  style={{ width: `${Math.max(0, Math.min(100, uploadState?.progressPct ?? 0))}%` }}
                />
              </div>
              {uploadState && uploadState.totalBytes > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground font-mono">
                  <span>
                    {formatBytes(uploadState.uploadedBytes)} / {formatBytes(uploadState.totalBytes)}
                  </span>
                  <span>
                    {formatSpeed(uploadState.speedBytesPerSec)}
                    {uploadState.etaSeconds !== null
                      ? ` · ${formatEta(uploadState.etaSeconds)}`
                      : ""}
                  </span>
                </div>
              )}
            </div>

            {effectiveStage === "ready" && (
              <div className="flex items-start gap-2.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs">
                <CheckCircle2
                  size={16}
                  className="mt-0.5 shrink-0 text-emerald-500"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <div className="font-medium text-foreground">
                    已上线！本机与云端即日起各自独立运行
                  </div>
                  <p className="text-muted-foreground">
                    你的本机历史对话、资料文档和附件已就绪，后续本机与云端对话互不影响、不会自动同步。
                  </p>
                </div>
              </div>
            )}

            {(effectiveStage === "failed" || effectiveStage === "aborted") && (
              <div className="space-y-1">
                {uploadState?.errorMessage && (
                  <FieldError>{uploadState.errorMessage}</FieldError>
                )}
                {uploadState?.rolledBack && (
                  <p className="text-xs text-muted-foreground">
                    云端已自动回滚至覆盖前的快照版本，原有云端数据完好。
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </DialogBody>

      <DialogFooter className="flex items-center justify-between gap-2">
        {step === 1 && (
          <>
            <Button variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={!canProceedStep1}
              onClick={() => setStep(2)}
            >
              下一步
            </Button>
          </>
        )}

        {step === 2 && (
          <>
            <Button variant="ghost" onClick={() => setStep(1)}>
              上一步
            </Button>
            <Button
              variant="primary"
              disabled={!canProceedStep2}
              onClick={() => setStep(3)}
            >
              下一步
            </Button>
          </>
        )}

        {step === 3 && (
          <>
            <Button variant="ghost" onClick={() => setStep(2)}>
              上一步
            </Button>
            <Button variant="primary" onClick={() => void beginUpload()}>
              <Upload size={14} className="mr-1.5" aria-hidden="true" />
              开始上传
            </Button>
          </>
        )}

        {step === 4 && (
          <>
            {isUploading ? (
              <div className="ml-auto flex items-center gap-2">
                <Button
                  variant="destructive"
                  onClick={() => void handleCancelUpload()}
                >
                  取消上传
                </Button>
              </div>
            ) : effectiveStage === "ready" ? (
              <>
                <Button variant="ghost" disabled={switching} onClick={onClose}>
                  <HardDrive size={14} className="mr-1" aria-hidden="true" />
                  留在当前
                </Button>
                <Button
                  variant="primary"
                  disabled={switching}
                  onClick={() => void handleSwitchToUploadedAgent()}
                >
                  <Cloud size={14} className="mr-1.5" aria-hidden="true" />
                  {switching ? "切换中…" : "立即切换到这个云端 Agent"}
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" onClick={() => setStep(2)}>
                  返回修改设置
                </Button>
                <Button variant="secondary" onClick={onClose}>
                  关闭
                </Button>
              </>
            )}
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
}
