import type { ComposerPreferences } from "./useComposerPreferences.js";
import { useCallback, useRef, useState, type ReactNode } from "react";
import {
  AlertCircle,
  ChevronDown,
  Cloud,
  Monitor,
  Plus,
  Puzzle,
} from "lucide-react";
import type { BrowserBrand } from "../../../packages/browser-edge/src/presentation.js";
import { ComposerBrowserIcon } from "./ComposerBrowserIcon.js";
import { ExecutionNodeRenameDialog } from "./ExecutionNodeRenameDialog.js";
import { ExecutionNodeRows } from "./ExecutionNodeRows.js";
import type { SessionPermissionsSnapshot } from "../../../packages/core/src/session-permissions.js";
import { approvalLabel, ComposerApprovalIcon } from "./ComposerApprovalIcon.js";
import type { ReasoningEffort } from "../../../packages/core/src/inference.js";
import { ComposerOptions } from "./ComposerOptions.js";
import { ModelPicker } from "./ModelPicker.js";
import { composerSettingsSummary } from "./composer-settings-summary.js";
import {
  ComposerSessionPermissions,
  type ComposerTargetControls,
  type ComposerTargetOption,
} from "./ComposerSessionPermissions.js";
import { Button, Switch } from "./components/ui/index.js";

export type ComposerExecutionSettingsProps = {
  model?: string;
  current?: string;
  reasoning?: ReasoningEffort;
  onModelChange(value: string): void;
  onReasoningChange(value?: ReasoningEffort): void;
  onResolvedReasoningChange?(value?: ReasoningEffort): void;
  disabled?: boolean;
  continuation?: boolean;
  cloudWorkspace?: boolean;
  runtimeConnected?: boolean;
  browserAvailable?: boolean;
  currentBrowser?: {
    brand?: BrowserBrand;
    name: string;
    nickname: string;
    rename(name: string, rememberOnly?: boolean): Promise<void>;
  };
  currentBrowserTargetId?: string;
  onConfigureModels?(): void;
  onOpenConnection?(): void;
  onAddExecutionNode?(): void;
  /** Existing input scope only; an unsent named draft passes no scope. */
  sessionScope?: { projectId: string; conversationId: string };
  sessionIdentity?: string;
  /** Only actual authorized directory grants, never an implied sandbox mode. */
  directoryCount?: number;
  directoryReady?: boolean;
  permissionControls?: ReactNode;
  preferences?: ComposerPreferences;
  canChooseRequestApproval?: boolean;
  onExecutionSelection?(snapshot: SessionPermissionsSnapshot | null): void;
  evaluation?: {
    loading: boolean;
    saving: boolean;
    pending: boolean;
    editable: boolean;
    error: string;
    needsRead: boolean;
    scopeKind: "global" | "conversation" | "not_started";
    once: boolean;
    setOnce(value: boolean): void;
    defaults: { model: string | null; reasoningEffort: ReasoningEffort | null };
    refresh(): Promise<void>;
    reconcile(): Promise<void>;
  };
};

export function ComposerExecutionSettings({
  model,
  current,
  reasoning,
  onModelChange,
  onReasoningChange,
  onResolvedReasoningChange,
  disabled = false,
  continuation = false,
  cloudWorkspace = false,
  runtimeConnected = true,
  browserAvailable = false,
  currentBrowser,
  currentBrowserTargetId,
  onConfigureModels,
  onOpenConnection,
  onAddExecutionNode,
  sessionScope,
  sessionIdentity,
  directoryCount = 0,
  directoryReady = true,
  permissionControls,
  preferences,
  canChooseRequestApproval,
  onExecutionSelection,
  evaluation,
}: ComposerExecutionSettingsProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [targetOpen, setTargetOpen] = useState(false);
  const [editing, setEditing] = useState<{
    scope: string;
    target: ComposerTargetOption;
    save(name: string): Promise<void>;
  }>();
  const [loadedTargetControls, setTargetControls] =
    useState<ComposerTargetControls | null>(null);
  const showingBrowserBeforeSelection =
    browserAvailable &&
    (!loadedTargetControls ||
      (loadedTargetControls.targets.length === 0 &&
        !loadedTargetControls.selectedIsBrowser));
  const targetControls: ComposerTargetControls | null =
    showingBrowserBeforeSelection
      ? {
          displayLabel: currentBrowser?.nickname || "当前浏览器",
          selectedIsCloud: false,
          selectedIsBrowser: true,
          selectedBrowserBrand: currentBrowser?.brand,
          selectedOnline: Boolean(currentBrowserTargetId),
          disabled: false,
          targets: currentBrowser
            ? [
                {
                  id: "current-browser",
                  label: currentBrowser.nickname || "当前浏览器",
                  detail: currentBrowser.nickname
                    ? `当前浏览器 · ${currentBrowser.name}`
                    : currentBrowser.name,
                  defaultName: currentBrowser.name,
                  nickname: currentBrowser.nickname,
                  displayName: null,
                  canRename: true,
                  isCloud: false,
                  isBrowser: true,
                  browserBrand: currentBrowser.brand,
                  isLocalEdge: false,
                  online: Boolean(currentBrowserTargetId),
                  workspaceRoot: null,
                  selected: true,
                },
              ]
            : [],
          onSelect() {},
        }
      : loadedTargetControls;
  const evaluationRef = useRef(evaluation);
  evaluationRef.current = evaluation;
  const onSettingsOpen = useCallback(
    (open: boolean) => {
      setSettingsOpen(open);
      const current = evaluationRef.current;
      if (open && !continuation && !current?.needsRead)
        void current?.refresh().catch(() => {});
    },
    [continuation],
  );
  const permissionKey = JSON.stringify([
    sessionIdentity,
    sessionScope?.projectId,
    sessionScope?.conversationId,
  ]);
  const isCurrentBrowser = (target: ComposerTargetOption) =>
    target.isBrowser &&
    (target.id === currentBrowserTargetId || target.id === "current-browser");
  const selectedTarget = targetControls?.targets.find((target) => target.selected);
  const targetTitle = [targetControls?.displayLabel, selectedTarget?.detail]
    .filter(Boolean)
    .join(" · ");
  const showExtensionGuide =
    browserAvailable &&
    (currentBrowser?.brand === "Edge" || currentBrowser?.brand === "Chrome") &&
    !/iPhone|iPad|Android/u.test(currentBrowser.name) &&
    !targetControls?.targets.find(isCurrentBrowser)?.browserControl;
  const editTarget = (target: ComposerTargetOption) => {
    const rename = target.canRename ? targetControls?.onRename : undefined;
    const own = isCurrentBrowser(target) ? currentBrowser : undefined;
    if (!rename && !own) return;
    setEditing({
      scope: permissionKey,
      target,
      async save(value) {
        if (rename) {
          await rename(target.id, target.displayName, value);
          // Seed future bindings in this browser. The bound node's committed
          // name stays authoritative even when browser storage is unavailable.
          await own?.rename(value, true).catch(() => {});
        } else {
          await own?.rename(value);
        }
      },
    });
  };
  const [permissionPreview, setPermissionPreview] = useState<{
    key: string;
    snapshot: SessionPermissionsSnapshot | null;
  } | null>(null);
  const onPermissionSnapshot = useCallback(
    (snapshot: SessionPermissionsSnapshot | null) => {
      onExecutionSelection?.(snapshot);
      setPermissionPreview({ key: permissionKey, snapshot });
    },
    [permissionKey, onExecutionSelection],
  );
  const permission =
    permissionPreview?.key === permissionKey
      ? permissionPreview.snapshot
      : null;
  const nextApproval = permission?.permissionMode ??
    (canChooseRequestApproval && !sessionScope
      ? preferences?.values.approval ?? "request_approval"
      : null);
  const [summary, setSummary] = useState(() =>
    composerSettingsSummary({ model, current, reasoning }),
  );
  const handleSummaryChange = useCallback(
    (next: ReturnType<typeof composerSettingsSummary>) => {
      setSummary(next);
      onResolvedReasoningChange?.(next.resolvedReasoning);
    },
    [onResolvedReasoningChange],
  );
  const permissionLabel = !directoryReady
    ? "正在核对授权目录"
    : directoryCount
      ? `已授权 ${directoryCount} 个目录`
      : "未添加授权目录";
  const sessionDefault = evaluation && !evaluation.once;
  const modelDescription = evaluation?.once
    ? "仅用于本次发送，不修改会话默认设置。"
    : evaluation
    ? evaluation.scopeKind === "not_started"
      ? "首次发送时保存为会话默认；后续未单独指定的执行跟随此选择。"
      : `模型与推理在${evaluation.scopeKind === "global" ? "当前全局会话持续生效，跨项目" : "当前会话持续生效"}；进行中请求不打断，后续调用跟随选择，显式任务设置优先。`
    : "模型与推理用于后续新输入，不改变已提交工作";
  const modelState = evaluation?.error
    ? `；${evaluation.error}`
    : evaluation?.saving || evaluation?.pending
      ? "；正在保存模型设置"
      : evaluation?.loading
        ? "；正在读取模型设置"
        : "";
  const description = continuation
    ? "补充沿用原工作模型与权限；此处不改变正在执行的工作"
    : `${summary.model}${summary.configured && summary.reasoning ? ` · ${summary.reasoning}` : ""} · ${approvalLabel(nextApproval)} · ${permissionLabel}；${modelDescription}${modelState}${nextApproval ? "；审批方式随每次发送提交" : ""}`;
  const modelUnconfigured =
    !continuation &&
    !summary.configured &&
    !(evaluation?.loading && !evaluation.editable);
  return (
    <>
      {!continuation && targetControls && (
        <ComposerOptions
          label="默认执行节点"
          menuLabel="执行节点选项"
          mobileSheet
          triggerClassName="composer-target-trigger"
          menuClassName="composer-approval-menu composer-target-menu"
          triggerTitle={targetTitle}
          triggerDisabled={
            targetControls.disabled &&
            !(targetControls.targets.length === 0 && onAddExecutionNode)
          }
          singleChoice
          align="end"
          onOpenChange={setTargetOpen}
          description={`${targetTitle}。选择后续工作使用的执行节点。进行中的工作继续使用原节点。`}
          triggerIcon={
            <>
              {targetControls.selectedIsBrowser ? (
                <ComposerBrowserIcon
                  brand={targetControls.selectedBrowserBrand}
                  online={
                    showingBrowserBeforeSelection && !currentBrowserTargetId
                      ? undefined
                      : targetControls.selectedOnline
                  }
                />
              ) : targetControls.selectedIsCloud ? (
                <Cloud
                  className="composer-target-icon"
                  data-online={targetControls.selectedOnline}
                  aria-hidden="true"
                />
              ) : (
                <Monitor
                  className="composer-target-icon"
                  data-online={targetControls.selectedOnline}
                  aria-hidden="true"
                />
              )}
              <span className="composer-target-value">
                {targetControls.displayLabel}
              </span>
              <ChevronDown
                className="composer-settings-chevron"
                aria-hidden="true"
              />
            </>
          }
          content={(close) => (
            <ExecutionNodeRows
              targets={targetControls.targets}
              disabled={targetControls.disabled}
              canEdit={(target) =>
                target.canRename ||
                Boolean(currentBrowser && isCurrentBrowser(target))
              }
              select={(target) => {
                close();
                if (!target.selected) targetControls.onSelect(target.id);
              }}
              edit={(target) => {
                close();
                editTarget(target);
              }}
            />
          )}
          options={[
            ...(showExtensionGuide
              ? [{
                  label: "安装或连接浏览器扩展…",
                  icon: <Puzzle size={14} aria-hidden="true" />,
                  action: true,
                  onSelect: () =>
                    window.open("/browser-extension.html", "_blank", "noopener,noreferrer"),
                }]
              : []),
            ...(onAddExecutionNode
              ? [{
                  label: "添加执行节点…",
                  icon: <Plus size={14} aria-hidden="true" />,
                  action: true,
                  onSelect: onAddExecutionNode,
                }]
              : []),
          ]}
        />
      )}
      {!continuation && editing?.scope === permissionKey && (
        <ExecutionNodeRenameDialog
          key={editing.target.id}
          defaultName={editing.target.defaultName}
          initialName={editing.target.nickname || editing.target.defaultName}
          save={editing.save}
          close={() => setEditing(undefined)}
        />
      )}
      <ComposerOptions
        label="执行设置"
      description={description}
      menuLabel="执行设置"
      mobileSheet
      triggerClassName="composer-settings-trigger"
      menuClassName="composer-settings-menu"
      initialFocus="panel"
      onOpenChange={onSettingsOpen}
      triggerIcon={
        <>
          <span
            className="composer-settings-summary"
            data-unconfigured={modelUnconfigured ? "true" : undefined}
          >
            {modelUnconfigured && (
              <AlertCircle
                size={13}
                className="composer-settings-alert-icon"
                aria-hidden="true"
              />
            )}
            {continuation
              ? "沿用原工作"
              : evaluation?.error
                ? "模型设置未确认"
              : evaluation?.saving || evaluation?.pending
                ? "保存中…"
              : evaluation?.loading && !evaluation.editable
                ? "读取模型…"
                : evaluation?.once ? `本次 · ${summary.model}` : summary.model}
          </span>
          {!continuation && !evaluation?.error && !evaluation?.pending &&
            !evaluation?.saving && (!evaluation?.loading || evaluation.editable) &&
            summary.configured && summary.reasoning && (
            <span className="composer-settings-effort">
              {summary.reasoning}
            </span>
          )}
          <span
            className="composer-permission-summary"
            aria-label={
              continuation
                ? "沿用原工作权限"
                : approvalLabel(nextApproval)
            }
          >
            <ComposerApprovalIcon
              mode={continuation ? null : nextApproval}
            />
          </span>
          <ChevronDown className="composer-settings-chevron" />
        </>
      }
      options={[]}
      persistentContent={(close) => (
        <>
          <section
            className="composer-settings-section"
            aria-busy={
              evaluation?.saving ||
              evaluation?.pending ||
              evaluation?.loading ||
              undefined
            }
          >
            {!continuation && evaluation && (
              <div className="composer-evaluation-scope">
                <span>{evaluation.error ? "未确认" : evaluation.saving || evaluation.pending
                  ? "保存中…"
                  : evaluation.once ? "本次输入" : "会话默认"}</span>
                <label className="flex items-center gap-2">
                  仅本次
                  <Switch
                    aria-label="仅本次发送"
                    checked={evaluation.once}
                    disabled={disabled || !evaluation.editable || !!evaluation.error || evaluation.pending || evaluation.saving}
                    onChange={(event) => evaluation.setOnce(event.target.checked)}
                  />
                </label>
              </div>
            )}
            {continuation ? (
              <p className="composer-continuation-settings">
                补充沿用原工作的模型、推理与授权，不改变在途工作。
              </p>
            ) : (
              <ModelPicker
                menu
                value={model}
                current={current}
                runtimeConnected={runtimeConnected}
                onConfigureModels={
                  onConfigureModels
                    ? () => {
                        close();
                        onConfigureModels();
                      }
                    : undefined
                }
                onOpenConnection={
                  onOpenConnection
                    ? () => {
                        close();
                        onOpenConnection();
                      }
                    : undefined
                }
                label={sessionDefault ? "会话模型" : undefined}
                inheritedModel={evaluation?.once ? evaluation.defaults.model ?? undefined : undefined}
                description={evaluation ? modelDescription : undefined}
                disabled={disabled || (evaluation && !evaluation.editable)}
                onChange={onModelChange}
                reasoning={{
                  value: reasoning,
                  onChange: onReasoningChange,
                  label: sessionDefault ? "会话推理强度" : undefined,
                  inherit: !!evaluation,
                  inherited: evaluation?.once ? evaluation.defaults.reasoningEffort ?? undefined : undefined,
                }}
                onSummaryChange={handleSummaryChange}
              />
            )}
            {!continuation && evaluation?.error && (
              <div className="composer-permission-error" role="alert">
                <span>{evaluation.error}</span>
                <Button
                  unstyled
                  disabled={evaluation.loading || disabled}
                  onClick={() => void evaluation.reconcile().catch(() => {})}
                >
                  重新读取
                </Button>
              </div>
            )}
          </section>
          {/* The mounted controller reads the visible scope's preview once,
              then reconciles on open, never creating an empty Session. */}
          <ComposerSessionPermissions
            scope={sessionScope}
            identityGeneration={sessionIdentity}
            open={settingsOpen || targetOpen}
            disabled={disabled}
            continuation={continuation}
            cloudWorkspace={cloudWorkspace}
            browserAvailable={browserAvailable}
            currentBrowserTargetId={currentBrowserTargetId}
            directoryCount={directoryCount}
            directoryReady={directoryReady}
            directoryControls={permissionControls}
            onSnapshotChange={onPermissionSnapshot}
            preferences={preferences}
            canChooseRequestApproval={canChooseRequestApproval}
            onTargetControlsChange={setTargetControls}
            onAddExecutionNode={onAddExecutionNode}
          />
        </>
      )}
    />
    </>
  );
}
