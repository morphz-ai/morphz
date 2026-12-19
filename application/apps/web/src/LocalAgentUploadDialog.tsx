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
import { t, useLocale } from "./i18n/index.js";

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
  if (seconds < 60) {
    return t("settings.localUpload.etaSeconds", {
      seconds: Math.max(1, Math.round(seconds)),
    });
  }
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return t("settings.localUpload.etaMinutes", { mins, secs });
}

function getChannelName(channel: string): string {
  switch (channel) {
    case "wechat":
      return t("settings.localUpload.channel.wechat");
    case "wecom":
      return t("settings.localUpload.channel.wecom");
    case "feishu":
      return t("settings.localUpload.channel.feishu");
    case "dingtalk":
      return t("settings.localUpload.channel.dingtalk");
    case "telegram":
      return "Telegram";
    case "discord":
      return "Discord";
    default:
      return channel;
  }
}

function formatChannelList(channels: string[]): string {
  return channels.map(getChannelName).join(t("settings.listSeparator"));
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
      return t("settings.localUpload.stage.snapshotting");
    case "compressing":
      return t("settings.localUpload.stage.compressing");
    case "preparing":
      return t("settings.localUpload.stage.preparing");
    case "uploading_parts":
      return t("settings.localUpload.stage.uploadingParts");
    case "committing":
      return t("settings.localUpload.stage.committing");
    case "restoring":
      return t("settings.localUpload.stage.restoring");
    case "booting":
      return t("settings.localUpload.stage.booting");
    case "ready":
      return t("settings.localUpload.stage.ready");
    case "aborted":
      return t("settings.localUpload.stage.aborted");
    case "failed":
      return t("settings.localUpload.stage.failed");
    default:
      return t("settings.localUpload.stage.idle");
  }
}

export function LocalAgentUploadDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  useLocale();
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
          setTitle(pre.defaultTitle || t("settings.localUpload.defaultTitle"));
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
              : t("settings.localUpload.error.load"),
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
        title:
          title.trim() ||
          preflight?.defaultTitle ||
          t("settings.localUpload.defaultTitle"),
        includeModelConfig,
        includeChannels,
      });
      setUploadState(result);
    } catch (cause) {
      setActionError(
        cause instanceof Error && cause.message
          ? cause.message
          : t("settings.localUpload.error.start"),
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
          : t("settings.localUpload.error.cancel"),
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
          : t("settings.localUpload.error.switch"),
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
      aria-label={t("settings.localUpload.title")}
    >
      <DialogHeader>
        <div className="flex items-center justify-between gap-2">
          <DialogTitle>{t("settings.localUpload.title")}</DialogTitle>
          <Badge variant="outline">
            {t("settings.localUpload.stepBadge", { step })}
          </Badge>
        </div>
      </DialogHeader>

      <DialogBody className="space-y-4">
        {loadError && <FieldError>{loadError}</FieldError>}
        {actionError && <FieldError>{actionError}</FieldError>}

        {step === 1 && (
          <div className="space-y-3">
            <div className="text-sm font-medium text-foreground">
              {t("settings.localUpload.step1.title")}
            </div>
            {loading ? (
              <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 p-4 text-xs text-muted-foreground">
                <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                {t("settings.localUpload.step1.scanning")}
              </div>
            ) : preflight ? (
              <>
                {!preflight.available ? (
                  <FieldError>
                    {preflight.unavailableReason ||
                      t("settings.localUpload.step1.unavailable")}
                  </FieldError>
                ) : (
                  <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">
                        {t("settings.localUpload.step1.conversations")}
                      </span>
                      <span className="font-mono font-medium text-foreground">
                        {formatBytes(preflight.breakdown.conversationsAndMemoryBytes)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">
                        {t("settings.localUpload.step1.documents")}
                      </span>
                      <span className="font-mono font-medium text-foreground">
                        {formatBytes(preflight.breakdown.documentsAndWorkspaceBytes)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">
                        {t("settings.localUpload.step1.attachments")}
                      </span>
                      <span className="font-mono font-medium text-foreground">
                        {formatBytes(preflight.breakdown.attachmentsBytes)}
                      </span>
                    </div>
                    <Separator />
                    <div className="flex items-center justify-between text-sm">
                      <span className="font-medium text-foreground">
                        {t("settings.localUpload.step1.estimated")}
                      </span>
                      <span className="font-mono font-semibold text-foreground">
                        {t("settings.localUpload.step1.approxSize", {
                          size: formatBytes(
                            preflight.breakdown.estimatedArchiveBytes,
                          ),
                        })}
                      </span>
                    </div>
                  </div>
                )}
                <p className="text-xs text-muted-foreground">
                  {t("settings.localUpload.step1.note")}
                </p>
              </>
            ) : null}
          </div>
        )}

        {step === 2 && (
          <div className="space-y-3">
            <div className="text-sm font-medium text-foreground">
              {t("settings.localUpload.step2.title")}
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
                    {t("settings.localUpload.step2.createTitle")}
                  </span>
                  {importSlotAvailable ? (
                    <Badge variant="accent">
                      {t("settings.localUpload.step2.slotFree")}
                    </Badge>
                  ) : (
                    <Badge variant="outline">
                      {t("settings.localUpload.step2.slotUsed")}
                    </Badge>
                  )}
                </div>
                <p className="text-muted-foreground">
                  {importSlotAvailable
                    ? t("settings.localUpload.step2.createDescFree")
                    : t("settings.localUpload.step2.createDescUsed")}
                </p>
                {mode === "create" && importSlotAvailable && (
                  <Input
                    aria-label={t("settings.localUpload.step2.newNameAria")}
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    placeholder={t("settings.localUpload.defaultTitle")}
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
                    {t("settings.localUpload.step2.overwriteTitle")}
                  </span>
                  <Badge variant="outline">
                    {t("settings.localUpload.step2.freeBadge")}
                  </Badge>
                </div>
                {agents.length === 0 ? (
                  <p className="text-muted-foreground">
                    {t("settings.localUpload.step2.noAgents")}
                  </p>
                ) : (
                  mode === "overwrite" && (
                    <div className="space-y-2 pt-1">
                      <Select
                        aria-label={t("settings.localUpload.step2.targetAria")}
                        value={targetAgentId}
                        onChange={(event) => setTargetAgentId(event.target.value)}
                        className="w-full"
                      >
                        {agents.map((ag) => (
                          <option key={ag.agentId} value={ag.agentId}>
                            {t("settings.localUpload.step2.agentOption", {
                              name: ag.title || ag.agentId,
                              source:
                                ag.sourceKind === "local_imported"
                                  ? t("settings.cloud.agents.badgeImported")
                                  : t("settings.cloud.agents.badgeCloud"),
                            })}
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
                          {t("settings.localUpload.step2.confirmOverwrite")}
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
              {t("settings.localUpload.step3.title")}
            </div>

            <div className="settings-row rounded-lg border border-border px-3 py-2.5">
              <span>
                {t("settings.localUpload.step3.includeModels")}
                <small>
                  {preflight?.hasModelConfig
                    ? t("settings.localUpload.step3.includeModelsDesc")
                    : t("settings.localUpload.step3.noModels")}
                </small>
              </span>
              <Switch
                aria-label={t("settings.localUpload.step3.includeModelsAria")}
                checked={includeModelConfig}
                disabled={!preflight?.hasModelConfig}
                onChange={(event) => setIncludeModelConfig(event.target.checked)}
              />
            </div>

            <div className="settings-row rounded-lg border border-border px-3 py-2.5">
              <span>
                {t("settings.localUpload.step3.includeChannels")}
                <small>
                  {preflight?.hasChannels
                    ? t("settings.localUpload.step3.channelsDesc", {
                        count: preflight.activeChannelCount,
                        channels: formatChannelList(preflight.activeChannels),
                      })
                    : t("settings.localUpload.step3.noChannels")}
                </small>
              </span>
              <Switch
                aria-label={t("settings.localUpload.step3.includeChannelsAria")}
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
                  <div className="font-medium">
                    {t("settings.localUpload.step3.channelWarnTitle")}
                  </div>
                  <p className="text-muted-foreground">
                    {t("settings.localUpload.step3.channelWarnDesc")}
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
                { idx: 1, label: t("settings.localUpload.step4.phase1") },
                { idx: 2, label: t("settings.localUpload.step4.phase2") },
                { idx: 3, label: t("settings.localUpload.step4.phase3") },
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
                    {t("settings.localUpload.step4.readyTitle")}
                  </div>
                  <p className="text-muted-foreground">
                    {t("settings.localUpload.step4.readyDesc")}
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
                    {t("settings.localUpload.step4.rolledBack")}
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
              {t("settings.localUpload.action.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={!canProceedStep1}
              onClick={() => setStep(2)}
            >
              {t("settings.localUpload.action.next")}
            </Button>
          </>
        )}

        {step === 2 && (
          <>
            <Button variant="ghost" onClick={() => setStep(1)}>
              {t("settings.localUpload.action.back")}
            </Button>
            <Button
              variant="primary"
              disabled={!canProceedStep2}
              onClick={() => setStep(3)}
            >
              {t("settings.localUpload.action.next")}
            </Button>
          </>
        )}

        {step === 3 && (
          <>
            <Button variant="ghost" onClick={() => setStep(2)}>
              {t("settings.localUpload.action.back")}
            </Button>
            <Button variant="primary" onClick={() => void beginUpload()}>
              <Upload size={14} className="mr-1.5" aria-hidden="true" />
              {t("settings.localUpload.action.start")}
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
                  {t("settings.localUpload.action.cancelUpload")}
                </Button>
              </div>
            ) : effectiveStage === "ready" ? (
              <>
                <Button variant="ghost" disabled={switching} onClick={onClose}>
                  <HardDrive size={14} className="mr-1" aria-hidden="true" />
                  {t("settings.localUpload.action.stay")}
                </Button>
                <Button
                  variant="primary"
                  disabled={switching}
                  onClick={() => void handleSwitchToUploadedAgent()}
                >
                  <Cloud size={14} className="mr-1.5" aria-hidden="true" />
                  {switching
                    ? t("settings.localUpload.action.switching")
                    : t("settings.localUpload.action.switchNow")}
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" onClick={() => setStep(2)}>
                  {t("settings.localUpload.action.backToSettings")}
                </Button>
                <Button variant="secondary" onClick={onClose}>
                  {t("settings.localUpload.action.close")}
                </Button>
              </>
            )}
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
}
