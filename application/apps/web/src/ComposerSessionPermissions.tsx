import type { ComposerPreferences } from "./useComposerPreferences.js";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { ChevronDown, Cloud, Cpu, FolderKey, Laptop } from "lucide-react";
import type { DesktopCloudState } from "./desktop.js";
import { approvalLabel, ComposerApprovalIcon } from "./ComposerApprovalIcon.js";
import { ComposerBrowserIcon } from "./ComposerBrowserIcon.js";
import { ComposerOptions } from "./ComposerOptions.js";
import {
  browserTargetPresentation,
  type BrowserBrand,
} from "../../../packages/browser-edge/src/presentation.js";
import {
  renameSessionTargetReceiptSchema,
  sessionPermissionsSnapshotSchema,
  type SessionExecutionTarget,
  type SessionPermissionsSnapshot,
  type SessionPermissionsUpdate,
} from "../../../packages/core/src/session-permissions.js";
import {
  applicationCall,
  applicationIdentity,
} from "./application-transport.js";
import { composerPopoverCache } from "./cache/workspace-caches.js";
import { Button } from "./components/ui/index.js";
import { Tooltip } from "./ui/Tooltip.js";
import {
  autoEnableCloudSandboxIfCurrent,
  isCloudSandboxAutoEnableSuppressed,
  isCloudSandboxTarget,
  resolveAutoSandboxDecision,
} from "./auto-sandbox-policy.js";

type Scope = { projectId: string; conversationId: string };
type PermissionMode = SessionPermissionsUpdate["permissionMode"];

export type ComposerTargetOption = {
  id: string;
  label: string;
  hostName?: string | null;
  isCloud: boolean;
  isBrowser?: boolean;
  browserBrand?: BrowserBrand;
  browserControl?: boolean;
  detail?: string;
  defaultName: string;
  nickname: string;
  displayName: string | null;
  canRename: boolean;
  isLocalEdge: boolean;
  online: boolean;
  workspaceRoot: string | null;
  selected: boolean;
};

export type ComposerTargetControls = {
  displayLabel: string;
  selectedIsCloud: boolean;
  selectedIsBrowser?: boolean;
  selectedBrowserBrand?: BrowserBrand;
  selectedOnline: boolean;
  disabled: boolean;
  targets: ComposerTargetOption[];
  onSelect(targetId: string): void;
  onRename?(
    targetId: string,
    expectedName: string | null,
    name: string,
  ): Promise<void>;
};

export { isCloudSandboxTarget };

function browserCapability(target: SessionExecutionTarget) {
  if (target.status !== "online" && target.status !== "ready") return;
  const tools = target.capabilities;
  if (!tools) return;
  const browserControl = tools.includes("browser_use");
  if (!target.id.startsWith("browser-edge-"))
    return browserControl ? { browserControl, label: "可控制外置浏览器" } : undefined;
  if (browserControl) return { browserControl, label: "可控制网页" };
  if (tools.includes("run_program")) return { browserControl, label: "仅沙盒" };
  if (tools.includes("read")) return { browserControl, label: "文件工作区" };
}

const attemptedSandboxAutoEnable = new Set<string>();

const stripLegacyLocalPrefix = (value: string) =>
  value.replace(/^本机\s*·\s*/u, "").trim() || value;

const MANUAL_CLOUD_TARGETS_STORAGE_KEY = "morphz:manual-cloud-targets";

function loadManualCloudTargetScopes(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.sessionStorage.getItem(MANUAL_CLOUD_TARGETS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(
          parsed.filter((item): item is string => typeof item === "string"),
        )
      : new Set();
  } catch {
    return new Set();
  }
}

const manualCloudTargetScopes = loadManualCloudTargetScopes();

function persistManualCloudTargetScopes(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(
      MANUAL_CLOUD_TARGETS_STORAGE_KEY,
      JSON.stringify(Array.from(manualCloudTargetScopes).slice(-50)),
    );
  } catch {}
}

function setManualCloudTargetScope(scopeKey: string, manual: boolean): void {
  if (manual) manualCloudTargetScopes.add(scopeKey);
  else manualCloudTargetScopes.delete(scopeKey);
  persistManualCloudTargetScopes();
}

/**
 * Invalidates cached session execution targets and asks mounted composer pickers
 * to reconcile on demand after a node is bound or revoked.
 */
export function invalidateExecutionTargetsCache(): void {
  composerPopoverCache.deleteByPrefix("perms:");
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("morphz:execution-targets-changed"));
  }
}
const labels: Record<NonNullable<PermissionMode>, string> = {
  request_approval: "询问批准",
  auto_review: "自动审批",
  full_access: "完全访问",
};
const directoryDescription =
  "额外目录仅当前对话与工作空间可读写，持续有效直到撤销。目录授权不含执行命令或删除文件；撤销会阻止进行中工作的后续目录访问。";
const workspaceReasons: Record<string, string> = {
  not_started: "首次发送后可查看默认工作目录。",
  workspace_root_unavailable: "执行节点尚未配置默认工作目录。",
  selected_target_offline: "执行节点离线，默认工作目录暂不可用。",
  selected_target_unavailable: "执行节点不可访问。",
  selected_target_missing: "所选执行节点不可访问。",
  no_targets: "请先配置执行节点。",
  no_ready_targets: "执行节点暂不可用。",
  explicit_selection_required: "请先选择执行节点。",
  target_selection_required: "请先选择执行节点。",
  target_unavailable: "执行节点不可访问。",
  target_not_selected: "请先选择执行节点。",
  execution_target_required: "请先选择执行节点。",
};
type View = {
  key: string;
  snapshot: SessionPermissionsSnapshot | null;
  loading: boolean;
  saving: boolean;
  error: string;
};

/** Runtime exposes the authorized routes and inherited policy. Choosing
 * values here changes the composer; sends carry their own overrides. */
export function ComposerSessionPermissions({
  scope,
  identityGeneration,
  open,
  disabled = false,
  continuation = false,
  cloudWorkspace = false,
  directoryCount = 0,
  directoryReady = true,
  directoryControls,
  onSnapshotChange,
  onTargetControlsChange,
  currentBrowserTargetId,
  browserAvailable = false,
  onAddExecutionNode,
  preferences,
  canChooseRequestApproval = false,
}: {
  scope?: Scope;
  identityGeneration?: string;
  open: boolean;
  disabled?: boolean;
  continuation?: boolean;
  cloudWorkspace?: boolean;
  directoryCount?: number;
  directoryReady?: boolean;
  directoryControls?: ReactNode;
  onSnapshotChange?(snapshot: SessionPermissionsSnapshot | null): void;
  onTargetControlsChange?(controls: ComposerTargetControls | null): void;
  currentBrowserTargetId?: string;
  browserAvailable?: boolean;
  onAddExecutionNode?(): void;
  preferences?: ComposerPreferences;
  canChooseRequestApproval?: boolean;
}) {
  const identity = applicationIdentity();
  const key = JSON.stringify([
    identity,
    identityGeneration,
    scope?.projectId,
    scope?.conversationId,
  ]);
  const currentKey = useRef(key);
  currentKey.current = key;
  const cacheKey = `perms:${key}`;
  const [view, setView] = useState<View>(() => {
    const cached = composerPopoverCache.get(cacheKey) as
      SessionPermissionsSnapshot | undefined;
    return {
      key,
      snapshot: cached ?? null,
      loading: false,
      saving: false,
      error: "",
    };
  });
  const [refresh, setRefresh] = useState(0);
  const [confirmFull, setConfirmFull] = useState(false);
  const [cloudState, setCloudState] = useState<DesktopCloudState | null>(null);
  const previousManagedEdgeRef = useRef<string | null>(null);
  const approvalTrigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const confirmation = useRef<HTMLDivElement>(null);
  const mutation = useRef(false);
  const readSequence = useRef(0);
  const reconcileTargetsRef = useRef(false);
  const lastBrowserBinding = useRef(currentBrowserTargetId);
  const mounted = useRef(false);
  const current = view.key === key ? view : null;
  const rawSnapshot = current?.snapshot;
  const localEdgeTargetId =
    cloudState?.mode === "cloud" &&
    (cloudState.edge.state === "managed_online" || cloudState.edge.state === "attached_external")
    ? cloudState.edge.targetId
    : null;
  const preferredRoute = preferences?.values.target;
  const browserRoutes = preferences?.browserRoutes;
  const preferredTarget =
    preferredRoute?.startsWith("browser-edge-") && rawSnapshot && browserRoutes
      ? browserRoutes.resolve(preferredRoute, rawSnapshot.targets)
      : preferredRoute;
  useEffect(() => {
    if (!preferredRoute?.startsWith("browser-edge-") || !browserRoutes || current?.error)
      return;
    const known = rawSnapshot?.targets.find((t) => t.id === preferredRoute);
    if (known) browserRoutes.remember(known);
  }, [browserRoutes, preferredRoute, rawSnapshot, current?.error]);
  const effectiveTargetId =
    preferredTarget === "@device" ? localEdgeTargetId ?? (cloudState?.mode === "cloud" ? null : "target-default")
    : preferredTarget === "@browser" ? currentBrowserTargetId ?? null
    : preferredTarget ?? localEdgeTargetId ?? rawSnapshot?.workspace.targetId ??
      rawSnapshot?.suggestedTargetId ?? currentBrowserTargetId ?? null;
  const snapshot = useMemo(() => {
    if (!rawSnapshot || !preferences) return rawSnapshot;
    const target = rawSnapshot.targets.find((entry) => entry.id === effectiveTargetId);
    const ready = target?.status === "online" || target?.status === "ready";
    return {
      ...rawSnapshot,
      permissionMode: rawSnapshot.canUpdate && canChooseRequestApproval
        ? preferences.values.approval ?? rawSnapshot.permissionMode
        : rawSnapshot.permissionMode,
      workspace: effectiveTargetId !== rawSnapshot.workspace.targetId ? {
        targetId: effectiveTargetId,
        targetName: target?.name ?? null,
        workspaceRoot: target?.workspaceRoot ?? null,
        ready,
        reason: !target ? "selected_target_unavailable"
          : !ready ? "selected_target_offline"
          : !target.workspaceRoot ? "workspace_root_unavailable" : null,
      } : rawSnapshot.workspace,
    };
  }, [rawSnapshot, effectiveTargetId, preferences?.values.approval, Boolean(preferences), canChooseRequestApproval]);
  useEffect(() => {
    onSnapshotChange?.(current?.error ? null : (snapshot ?? null));
  }, [key, snapshot, current?.error, onSnapshotChange]);

  useEffect(() => {
    mounted.current = true;
    const onTargetsChanged = () => {
      if (!mounted.current) return;
      ++readSequence.current;
      composerPopoverCache.deleteByPrefix("perms:");
      reconcileTargetsRef.current = true;
      setRefresh((n) => n + 1);
    };
    window.addEventListener(
      "morphz:execution-targets-changed",
      onTargetsChanged,
    );
    const cloudBridge = window.morphzDesktop?.cloud;
    if (cloudBridge) {
      void cloudBridge
        .state()
        .then((next) => {
          if (mounted.current) setCloudState(next);
        })
        .catch(() => {});
      const off = cloudBridge.onState((next) => {
        if (!mounted.current) return;
        setCloudState(next);
        const managedSignature =
          next.mode === "cloud" && next.edge.state === "managed_online"
            ? `${next.edge.state}:${next.edge.targetId ?? ""}`
            : null;
        if (
          managedSignature &&
          managedSignature !== previousManagedEdgeRef.current
        ) {
          previousManagedEdgeRef.current = managedSignature;
          composerPopoverCache.deleteByPrefix("perms:");
          reconcileTargetsRef.current = true;
          setRefresh((n) => n + 1);
        } else if (!managedSignature) {
          previousManagedEdgeRef.current = null;
        }
      });
      return () => {
        mounted.current = false;
        window.removeEventListener(
          "morphz:execution-targets-changed",
          onTargetsChanged,
        );
        off();
      };
    }
    return () => {
      mounted.current = false;
      window.removeEventListener(
        "morphz:execution-targets-changed",
        onTargetsChanged,
      );
    };
  }, []);

  useEffect(() => {
    setConfirmFull(false);
  }, [key, open, continuation]);
  useLayoutEffect(() => {
    if (!confirmFull) return;
    cancel.current?.focus({ preventScroll: true });
    const panel = confirmation.current;
    // ComposerOptions owns a native bubbling Escape listener. React's
    // delegated handler runs after it, so handle the nested confirmation
    // locally before the enclosing settings popover can dismiss.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (!current?.saving) cancelFullAccess();
    };
    panel?.addEventListener("keydown", escape);
    return () => panel?.removeEventListener("keydown", escape);
  }, [confirmFull, current?.saving]);

  useEffect(() => {
    // Read once for the visible composer even before its menu opens. Otherwise
    // the mode icon stays an unread empty shield until the first click.
    // Opening still reconciles external changes; closing a confirmed preview
    // neither polls nor prepares a write. Continuations remain untouched.
    if (
      !scope ||
      !identityGeneration ||
      disabled ||
      continuation ||
      mutation.current
    )
      return;
    const cached = composerPopoverCache.get(cacheKey) as
      SessionPermissionsSnapshot | undefined;
    // A binding can arrive after the first preview, even while an open-menu
    // read is pending. Keep that invalidation through aborts/menu dismissal.
    if (lastBrowserBinding.current !== currentBrowserTargetId) {
      lastBrowserBinding.current = currentBrowserTargetId;
      reconcileTargetsRef.current = true;
    }
    const forceReconcile = reconcileTargetsRef.current;
    if (
      !forceReconcile &&
      !open &&
      ((current?.snapshot && !current.error) || (cached && refresh === 0))
    ) {
      if (cached && !current?.snapshot) {
        setView({
          key,
          snapshot: cached,
          loading: false,
          saving: false,
          error: "",
        });
      }
      return;
    }
    const sequence = ++readSequence.current;
    const controller = new AbortController();
    setView((old) => ({
      key,
      snapshot: old.key === key ? old.snapshot : (cached ?? null),
      loading: true,
      saving: false,
      error: "",
    }));
    void applicationCall("session-permissions.read", scope, {
      signal: controller.signal,
      identityGeneration,
    })
      .then((value) => {
        const next = sessionPermissionsSnapshotSchema.parse(value);
        if (
          controller.signal.aborted ||
          sequence !== readSequence.current ||
          currentKey.current !== key
        )
          return;
        reconcileTargetsRef.current = false;
        composerPopoverCache.set(cacheKey, next);
        setView({
          key,
          snapshot: next,
          loading: false,
          saving: false,
          error: "",
        });
      })
      .catch((error) => {
        if (
          controller.signal.aborted ||
          sequence !== readSequence.current ||
          currentKey.current !== key
        )
          return;
        setView((old) => ({
          key,
          snapshot: old.key === key ? old.snapshot : null,
          loading: false,
          saving: false,
          error:
            error instanceof Error ? error.message : "暂无法读取会话审批方式。",
        }));
      });
    return () => controller.abort();
  }, [open, key, disabled, continuation, refresh, currentBrowserTargetId]);

  const desktopEdgeBusy = Boolean(
    cloudState?.mode === "cloud" &&
    cloudState.edge.enabled &&
    (cloudState.edge.state === "pairing" ||
      cloudState.edge.state === "downloading"),
  );
  const sandboxEnableKey = useRef<string | null>(null);
  sandboxEnableKey.current =
    cloudWorkspace &&
    !browserAvailable &&
    !disabled &&
    !continuation &&
    !desktopEdgeBusy &&
    snapshot?.fingerprint &&
    snapshot.canUpdate &&
    !current?.loading &&
    !current?.saving &&
    !current?.error &&
    resolveAutoSandboxDecision({
      cloudWorkspace,
      canUpdate: snapshot.canUpdate,
      currentTargetId: snapshot.workspace.targetId,
      targets: snapshot.targets,
      localEdgeTargetId,
    }).kind === "enable_sandbox"
      ? key
      : null;

  useEffect(() => {
    if (
      !cloudWorkspace ||
      browserAvailable ||
      !scope ||
      !identityGeneration ||
      continuation ||
      disabled ||
      mutation.current ||
      current?.loading ||
      current?.saving ||
      current?.error ||
      !snapshot?.canUpdate ||
      !snapshot.fingerprint
    ) {
      return;
    }
    const scopeKey = `${scope.projectId}:${scope.conversationId}`;
    const enableKey = identityGeneration;
    const decision = resolveAutoSandboxDecision({
      cloudWorkspace,
      canUpdate: snapshot.canUpdate,
      currentTargetId: snapshot.workspace.targetId,
      targets: snapshot.targets,
      manualOverride: manualCloudTargetScopes.has(scopeKey),
      localEdgeTargetId,
      desktopEdgeBusy,
      suppressedByUser: isCloudSandboxAutoEnableSuppressed(),
      alreadyAttemptedEnable: attemptedSandboxAutoEnable.has(enableKey),
    });
    if (decision.kind !== "enable_sandbox") return;
    attemptedSandboxAutoEnable.add(enableKey);
    const isCurrent = () =>
      mounted.current &&
      sandboxEnableKey.current === key &&
      applicationIdentity() === identity &&
      !mutation.current &&
      !manualCloudTargetScopes.has(scopeKey) &&
      !isCloudSandboxAutoEnableSuppressed();
    void autoEnableCloudSandboxIfCurrent(isCurrent)
      .then((result) => {
        if (result === "stale") {
          return;
        }
        if (
          !mounted.current ||
          currentKey.current !== key ||
          applicationIdentity() !== identity
        )
          return;
        if (result === "enabled") {
          invalidateExecutionTargetsCache();
          window.dispatchEvent(new CustomEvent("morphz:sandbox-changed"));
        } else if (result === "already_enabled") {
          setTimeout(() => {
            if (isCurrent()) {
              invalidateExecutionTargetsCache();
            }
          }, 1500);
        }
      })
      .catch(() => {});
  }, [
    cloudWorkspace,
    identity,
    scope,
    identityGeneration,
    continuation,
    disabled,
    current?.loading,
    current?.saving,
    current?.error,
    snapshot,
    localEdgeTargetId,
    desktopEdgeBusy,
    key,
  ]);

  function update(permissionMode: NonNullable<PermissionMode>, confirmed = false) {
    if (!approvalEditable || disabled || continuation || !preferences) return;
    if (permissionMode === "full_access" && !confirmed) return;
    preferences.edit("approval", permissionMode);
    flushSync(() => setConfirmFull(false));
    approvalTrigger.current?.focus({ preventScroll: true });
  }

  function updateTarget(targetId: string) {
    if (!snapshot || disabled || continuation || !preferences) return;
    const chosen = snapshot.targets.find((target) => target.id === targetId);
    if (chosen && targetId !== currentBrowserTargetId) browserRoutes?.remember(chosen);
    preferences.edit("target",
      targetId === currentBrowserTargetId ? "@browser"
      : targetId === localEdgeTargetId || targetId === "target-default" ? "@device"
      : targetId,
    );
  }

  const approvalEditable = canChooseRequestApproval &&
    (snapshot?.canUpdate === true || !scope || snapshot?.readOnlyReason === "not_started");
  const chosenApproval = (approvalEditable ? preferences?.values.approval : null) ?? snapshot?.permissionMode ??
    (approvalEditable ? "request_approval" : null);
  const unavailable =

    !identityGeneration ||
    disabled ||
    continuation ||
    !approvalEditable ||
    !chosenApproval ||
    (current?.loading && !snapshot) ||
    current?.saving ||
    !!current?.error;
  const transientNote =
    current?.loading && !snapshot
      ? "正在读取审批方式…"
      : current?.saving
        ? "正在确认审批方式…"
        : "";
  const staticNote =
    !approvalEditable && (!scope || snapshot?.readOnlyReason === "not_started")
      ? "首次发送后可调整"
      : snapshot?.readOnlyReason === "team_managed"
        ? "此会话由团队管理"
        : snapshot?.readOnlyReason === "local_only"
          ? "请在本机 Morphz 调整"
          : "";
  const note = transientNote || staticNote;
  const workspace = snapshot?.workspace;
  const directoryLabel = !directoryReady
    ? "待核对"
    : directoryCount
      ? `授权目录 (${directoryCount})`
      : workspace?.ready && workspace.workspaceRoot
        ? "默认目录"
        : "待核对";
  const scopeNote = "发送时采用当前选择，进行中的任务和待审批请求沿用原设置。";

  function cancelFullAccess() {
    setConfirmFull(false);
    approvalTrigger.current?.focus({ preventScroll: true });
  }

  const approvalRow = (
    <div
      className="composer-setting-row composer-approval-choice"
      data-approval-mode={chosenApproval ?? "unread"}
    >
      <ComposerApprovalIcon mode={chosenApproval} />
      <span className="visually-hidden">审批</span>
      <ComposerOptions
        triggerRef={approvalTrigger}
        label="审批方式"
        menuLabel="审批方式选项"
        triggerClassName="composer-approval-select"
        menuClassName="composer-approval-menu"
        header={<small className="composer-approval-scope">{scopeNote}</small>}
        triggerDisabled={!!unavailable || !open}
        singleChoice
        align="start"
        description={[
          note,
          scopeNote,
          chosenApproval === "auto_review"
            ? "自动安全评审，可能拒绝或交由你批准"
            : "",
        ]
          .filter(Boolean)
          .join(" ")}
        triggerIcon={
          <>
            <span className="composer-approval-value">
              {chosenApproval
                ? approvalLabel(chosenApproval)
                : current?.loading
                  ? "读取中…"
                  : "审批方式待核对"}
            </span>
            <ChevronDown aria-hidden="true" />
          </>
        }
        options={(Object.keys(labels) as NonNullable<PermissionMode>[]).map(
          (mode) => ({
            label: labels[mode],
            icon: <ComposerApprovalIcon mode={mode} />,
            pressed: chosenApproval === mode,
            disabled: !!unavailable,
            onSelect: () => {
              if (
                currentKey.current !== key ||
                !open ||
                unavailable ||
                mode === chosenApproval
              )
                return;
              if (mode === "full_access") setConfirmFull(true);
              else void update(mode);
            },
          }),
        )}
      />
      {/* Read/save feedback must not add a grid row and move the anchored
          popover. The disabled control and its title retain visible context;
          announce the operation without changing the canvas geometry. */}
      <small className="visually-hidden" role="status">
        {note}
      </small>
    </div>
  );

  const canAddExecutionNode = Boolean(onAddExecutionNode);
  const nonLocalTargets = (snapshot?.targets ?? []).filter(
    (target) => target.kind !== "in_process_local" && target.id !== "local",
  );
  const keepDefaultLocalTarget =
    !cloudWorkspace && (canAddExecutionNode || nonLocalTargets.length > 0 ||
      snapshot?.targets.some((target) =>
        target.id === "target-default" && target.capabilities?.includes("browser_use"),
      ));
  const selectableTargets = (snapshot?.targets ?? [])
    .filter((target) => {
      if (target.id === "local") return false;
      if (target.kind === "in_process_local") {
        return keepDefaultLocalTarget && target.id === "target-default";
      }
      return true;
    })
    .sort((a, b) => {
      if (a.id === "target-default" && b.id !== "target-default") return -1;
      if (b.id === "target-default" && a.id !== "target-default") return 1;
      return 0;
    });
  const defaultTargetName = (target: SessionExecutionTarget) => {
    if (target.kind === "in_process_local" || target.id === "target-default")
      return "本机";
    if (target.id.startsWith("browser-edge-"))
      return browserTargetPresentation(target.name).name;
    if (isCloudSandboxTarget(target)) return "云端沙盒";
    if (target.id === localEdgeTargetId) return "本机";
    if (
      !target.name ||
      target.name === target.id ||
      target.name === target.providerNodeId ||
      target.name === "Edge Workspace" ||
      /^[a-f0-9]{12,}$/iu.test(target.name)
    )
      return target.kind === "edge_node" ? "电脑" : "执行节点";
    return stripLegacyLocalPrefix(target.name);
  };
  const targetNickname = (target: SessionExecutionTarget) =>
    target.displayName ??
    (target.id.startsWith("browser-edge-")
      ? browserTargetPresentation(target.name).nickname
      : "");
  const formatTargetLabel = (target: SessionExecutionTarget) => {
    const base =
      targetNickname(target) ||
      (target.id === currentBrowserTargetId
        ? "当前浏览器"
        : defaultTargetName(target));
    const online = target.status === "online" || target.status === "ready";
    return online ? base : `${base}（离线）`;
  };
  const currentTarget = selectableTargets.find(
    (target) => target.id === snapshot?.workspace.targetId,
  );
  const missingBrowser =
    !currentTarget && !!snapshot?.workspace.targetId?.startsWith("browser-edge-");
  const currentTargetIsCloud = currentTarget
    ? isCloudSandboxTarget(currentTarget)
    : isCloudSandboxTarget({
        name: snapshot?.workspace.targetName,
        workspaceRoot: snapshot?.workspace.workspaceRoot,
      });
  const targetDisplayLabel = currentTarget
    ? formatTargetLabel(currentTarget)
    : missingBrowser
      ? "浏览器不可用"
      : currentTargetIsCloud
        ? "云端沙盒"
        : snapshot?.workspace.targetId &&
            snapshot.workspace.targetId === localEdgeTargetId
          ? "本机"
          : (snapshot?.workspace.targetName
              ? stripLegacyLocalPrefix(snapshot.workspace.targetName)
              : "") || "默认执行节点";
  const targetDisabled =
    !scope ||
    !identityGeneration ||
    disabled ||
    continuation ||
    !snapshot ||
    (current?.loading && !snapshot) ||
    current?.saving ||
    !!current?.error;
  const showTargetSelector =
    !onTargetControlsChange &&
    (selectableTargets.length > 1 ||
      (Boolean(localEdgeTargetId) && selectableTargets.length >= 1));

  const onTargetControlsRef = useRef(onTargetControlsChange);
  onTargetControlsRef.current = onTargetControlsChange;
  const updateTargetRef = useRef(updateTarget);
  updateTargetRef.current = updateTarget;
  const targetControlSignature = JSON.stringify([
    Boolean(onTargetControlsChange),
    continuation,
    cloudWorkspace,
    canAddExecutionNode,
    targetDisabled,
    Boolean(current?.error),
    localEdgeTargetId,
    currentBrowserTargetId,
    snapshot?.workspace.targetId ?? null,
    snapshot?.workspace.targetName ?? null,
    snapshot?.workspace.workspaceRoot ?? null,
    selectableTargets,
  ]);

  const useLocalPlaceholder =
    !missingBrowser && selectableTargets.length === 0 && !cloudWorkspace && canAddExecutionNode;
  useEffect(() => {
    const publish = onTargetControlsRef.current;
    if (!publish) return;
    if (
      continuation ||
      (selectableTargets.length === 0 && !canAddExecutionNode && !missingBrowser)
    ) {
      publish(null);
      return;
    }
    const targetOptions: ComposerTargetOption[] = useLocalPlaceholder
      ? [
          {
            id: "target-default",
            label: "本机",
            hostName: null,
            isCloud: false,
            isBrowser: false,
            defaultName: "本机",
            nickname: "",
            displayName: null,
            canRename: false,
            isLocalEdge: false,
            online: true,
            workspaceRoot: snapshot?.workspace.workspaceRoot ?? null,
            selected: true,
          },
        ]
      : selectableTargets.map((t) => {
      const online = t.status === "online" || t.status === "ready";
      const cloud = isCloudSandboxTarget(t);
      const isBrowser = t.id.startsWith("browser-edge-");
      const ownBrowser = t.id === currentBrowserTargetId;
      const browser = isBrowser ? browserTargetPresentation(t.name) : undefined;
      const nickname = targetNickname(t);
      const defaultName = defaultTargetName(t);
      const capability = current?.error ? undefined : browserCapability(t);
      const device = ownBrowser && nickname
        ? `当前浏览器 · ${defaultName}`
        : ownBrowser || (nickname && nickname !== defaultName)
          ? defaultName
          : undefined;
      return {
        id: t.id,
        label: formatTargetLabel(t),
        hostName:
          !cloud &&
          t.name &&
          t.name !== "Edge Workspace" &&
          t.name !== t.id &&
          t.name !== t.providerNodeId &&
          !/^[a-f0-9]{12,}$/iu.test(t.name)
            ? stripLegacyLocalPrefix(t.name)
            : null,
        isCloud: cloud,
        isBrowser,
        browserBrand: browser?.brand,
        defaultName,
        nickname,
        displayName: t.displayName ?? null,
        canRename: snapshot?.canUpdate === true && t.canRename === true && !targetDisabled,
        browserControl: capability?.browserControl,
        detail: [capability?.label, device].filter(Boolean).join(" · ") || undefined,
        isLocalEdge: t.id === localEdgeTargetId,
        online,
        workspaceRoot: t.workspaceRoot ?? null,
        selected: snapshot?.workspace.targetId === t.id,
      };
    });
    const ownBrowserIndex = targetOptions.findIndex(
      (t) => t.id === currentBrowserTargetId,
    );
    if (ownBrowserIndex > 0)
      targetOptions.unshift(...targetOptions.splice(ownBrowserIndex, 1));
    const selectedOption = targetOptions.find((t) => t.selected);
    const emptyCloudEntry = targetOptions.length === 0;
    publish({
      displayLabel: emptyCloudEntry && !missingBrowser
        ? "添加执行节点"
        : useLocalPlaceholder
          ? "本机"
          : targetDisplayLabel,
      selectedIsCloud: selectedOption
        ? selectedOption.isCloud
        : currentTargetIsCloud,
      selectedIsBrowser: selectedOption?.isBrowser ?? missingBrowser,
      selectedBrowserBrand: selectedOption?.browserBrand,
      selectedOnline: emptyCloudEntry || missingBrowser
        ? false
        : selectedOption
          ? selectedOption.online
          : Boolean(snapshot?.workspace.ready),
      disabled: useLocalPlaceholder
        ? disabled
        : emptyCloudEntry
          ? !canAddExecutionNode
          : targetDisabled,
      targets: targetOptions,
      onRename: async (targetId, expectedName, name) => {
        if (
          currentKey.current !== key ||
          !scope ||
          !identityGeneration ||
          !targetOptions.some(
            (target) => target.id === targetId && target.canRename,
          )
        ) {
          throw new Error("当前会话已变化，请重新打开执行节点列表。");
        }
        const renamed = renameSessionTargetReceiptSchema.parse(
          await applicationCall(
            "session-execution-target.rename",
            { ...scope, targetId, expectedName, name },
            { identityGeneration },
          ),
        );
        if (currentKey.current !== key) return;
        // Publish only the confirmed display value and retire an older read.
        ++readSequence.current;
        setView((old) =>
          old.key === key && old.snapshot
            ? {
                ...old,
                snapshot: {
                  ...old.snapshot,
                  targets: old.snapshot.targets.map((target) =>
                    target.id === renamed.targetId
                      ? { ...target, displayName: renamed.name }
                      : target,
                  ),
                },
              }
            : old,
        );
        invalidateExecutionTargetsCache();
      },
      onSelect: (targetId: string) => {
        if (currentKey.current !== key || targetDisabled || !scope) return;
        const chosen = selectableTargets.find((t) => t.id === targetId);
        if (!chosen || chosen.id === snapshot?.workspace.targetId) return;
        const scopeKey = `${scope.projectId}:${scope.conversationId}`;
        if (chosen.id === localEdgeTargetId) {
          setManualCloudTargetScope(scopeKey, false);
        } else {
          setManualCloudTargetScope(scopeKey, true);
        }
        void updateTargetRef.current(chosen.id);
      },
    });
  }, [key, targetControlSignature]);

  useEffect(
    () => () => {
      onTargetControlsRef.current?.(null);
    },
    [],
  );

  return (
    <section
      className="composer-session-permissions"
      hidden={continuation}
      aria-busy={current?.loading || current?.saving || undefined}
    >
      {staticNote && !transientNote ? (
        <Tooltip label={staticNote}>{approvalRow}</Tooltip>
      ) : (
        approvalRow
      )}
      {showTargetSelector && (
        <div className="composer-setting-row">
          <Cpu size={14} aria-hidden="true" />
          <span className="visually-hidden">执行节点</span>
          <ComposerOptions
            label="当前会话执行节点"
            menuLabel="执行节点选项"
            triggerClassName="composer-approval-select"
            menuClassName="composer-approval-menu"
            triggerDisabled={!!unavailable || !open}
            singleChoice
            align="start"
            description="本机节点在线时优先在本机执行；也可随时切换为云端沙盒。"
            triggerIcon={
              <>
                <span className="composer-approval-value">
                  {targetDisplayLabel}
                </span>
                <ChevronDown aria-hidden="true" />
              </>
            }
            options={selectableTargets.map((target) => ({
              label: formatTargetLabel(target),
              detail: current?.error ? undefined : browserCapability(target)?.label,
              icon: target.id.startsWith("browser-edge-") ? (
                <ComposerBrowserIcon
                  brand={browserTargetPresentation(target.name).brand}
                  online={
                    target.status === "online" || target.status === "ready"
                  }
                />
              ) : isCloudSandboxTarget(target) ? (
                <Cloud size={14} aria-hidden="true" />
              ) : target.kind === "edge_node" ||
                target.id === "target-default" ? (
                <Laptop size={14} aria-hidden="true" />
              ) : (
                <Cpu size={14} aria-hidden="true" />
              ),
              pressed: snapshot?.workspace.targetId === target.id,
              disabled: !!unavailable,
              onSelect: () => {
                if (
                  currentKey.current !== key ||
                  !open ||
                  unavailable ||
                  target.id === snapshot?.workspace.targetId ||
                  !scope
                )
                  return;
                const scopeKey = `${scope.projectId}:${scope.conversationId}`;
                if (target.id === localEdgeTargetId) {
                  setManualCloudTargetScope(scopeKey, false);
                } else if (isCloudSandboxTarget(target)) {
                  setManualCloudTargetScope(scopeKey, true);
                }
                void updateTarget(target.id);
              },
            }))}
          />
        </div>
      )}
      {current?.error && (
        <div className="composer-permission-error" role="alert">
          <span>{current.error}</span>
          <Button
            variant="secondary"
            size="sm"
            disabled={!scope || disabled || current.saving}
            onClick={() => setRefresh((value) => value + 1)}
          >
            重新读取
          </Button>
        </div>
      )}
      {confirmFull && (
        <div
          ref={confirmation}
          className="composer-permission-confirm"
          role="group"
          aria-label="确认完全访问"
        >
          <p>
            之后以「完全访问」发送的请求在执行工具时无需确认，仍受系统和项目权限约束。进行中的任务和待审批请求沿用原设置。
          </p>
          <div className="composer-permission-actions">
            <Button
              variant="secondary"
              size="sm"
              ref={cancel}
              disabled={current?.saving}
              onClick={cancelFullAccess}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={unavailable}
              onClick={() => void update("full_access", true)}
            >
              确认完全访问
            </Button>
          </div>
        </div>
      )}
      <details className="composer-directory-settings">
        <summary>
          <FolderKey aria-hidden="true" />
          <span className="visually-hidden">工作目录</span>
          <span className="composer-directory-value">
            <span>{directoryLabel}</span>
            <ChevronDown aria-hidden="true" />
          </span>
        </summary>
        <div
          className="composer-directory-details"
          title={directoryDescription}
          aria-description={directoryDescription}
        >
          {workspace?.ready && workspace.workspaceRoot ? (
            <div className="composer-default-workspace">
              <code
                title={workspace.workspaceRoot}
                aria-description={
                  currentTargetIsCloud
                    ? "执行节点：云端沙盒"
                    : workspace.targetName
                      ? `执行节点：${workspace.targetName}`
                      : undefined
                }
              >
                {workspace.workspaceRoot}
              </code>
            </div>
          ) : (
            <p role="status" title={workspace?.reason || undefined}>
              {workspace?.reason
                ? workspaceReasons[workspace.reason] || "默认工作目录暂不可用。"
                : "默认工作目录待核对。"}
            </p>
          )}
          {directoryControls || <p>当前环境不提供额外本机目录授权。</p>}
        </div>
      </details>
    </section>
  );
}
