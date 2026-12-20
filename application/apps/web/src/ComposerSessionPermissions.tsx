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
import { t, useLocale } from "./i18n/index.js";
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
  isMobile?: boolean;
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
  selectedIsMobile?: boolean;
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
    return browserControl
      ? {
          browserControl,
          label: t("conversation.permissions.capExternalBrowser"),
        }
      : undefined;
  if (browserControl)
    return { browserControl, label: t("conversation.permissions.capWebpage") };
  if (tools.includes("run_program"))
    return {
      browserControl,
      label: t("conversation.permissions.capSandboxOnly"),
    };
  if (tools.includes("read"))
    return {
      browserControl,
      label: t("conversation.permissions.capFileWorkspace"),
    };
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
const getPermissionLabels = (): Record<NonNullable<PermissionMode>, string> => ({
  request_approval: t("conversation.approval.requestApproval"),
  auto_review: t("conversation.approval.autoReview"),
  full_access: t("conversation.approval.fullAccess"),
});
const getDirectoryDescription = () =>
  t("conversation.permissions.directoryDescription");
const getWorkspaceReasons = (): Record<string, string> => ({
  not_started: t("conversation.permissions.workspaceNotStarted"),
  workspace_root_unavailable: t(
    "conversation.permissions.workspaceRootUnavailable",
  ),
  selected_target_offline: t(
    "conversation.permissions.workspaceTargetOffline",
  ),
  selected_target_unavailable: t(
    "conversation.permissions.workspaceTargetUnavailable",
  ),
  selected_target_missing: t(
    "conversation.permissions.workspaceTargetMissing",
  ),
  no_targets: t("conversation.permissions.workspaceNoTargets"),
  no_ready_targets: t("conversation.permissions.workspaceNoReadyTargets"),
  explicit_selection_required: t(
    "conversation.permissions.workspaceSelectRequired",
  ),
  target_selection_required: t(
    "conversation.permissions.workspaceSelectRequired",
  ),
  target_unavailable: t("conversation.permissions.workspaceTargetUnavailable"),
  target_not_selected: t("conversation.permissions.workspaceSelectRequired"),
  execution_target_required: t(
    "conversation.permissions.workspaceSelectRequired",
  ),
});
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
  const locale = useLocale();
  const labels = getPermissionLabels();
  const directoryDescription = getDirectoryDescription();
  const workspaceReasons = getWorkspaceReasons();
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
            error instanceof Error
              ? error.message
              : t("conversation.permissions.readError"),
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
      ? t("conversation.permissions.loadingApproval")
      : current?.saving
        ? t("conversation.permissions.savingApproval")
        : "";
  const staticNote =
    !approvalEditable && (!scope || snapshot?.readOnlyReason === "not_started")
      ? t("conversation.permissions.afterFirstSend")
      : snapshot?.readOnlyReason === "team_managed"
        ? t("conversation.permissions.teamManaged")
        : snapshot?.readOnlyReason === "local_only"
          ? t("conversation.permissions.localOnly")
          : "";
  const note = transientNote || staticNote;
  const workspace = snapshot?.workspace;
  const directoryLabel = !directoryReady
    ? t("conversation.permissions.pendingCheck")
    : directoryCount
      ? t("conversation.permissions.authorizedDirs", { count: directoryCount })
      : workspace?.ready && workspace.workspaceRoot
        ? t("conversation.permissions.defaultDir")
        : t("conversation.permissions.pendingCheck");
  const scopeNote = t("conversation.permissions.scopeNote");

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
      <span className="visually-hidden">
        {t("conversation.permissions.approvalShort")}
      </span>
      <ComposerOptions
        triggerRef={approvalTrigger}
        label={t("conversation.permissions.approvalLabel")}
        menuLabel={t("conversation.permissions.approvalMenuLabel")}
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
            ? t("conversation.permissions.autoReviewNote")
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
                  ? t("conversation.permissions.reading")
                  : t("conversation.permissions.approvalPendingCheck")}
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
      return t("conversation.permissions.localDevice");
    if (target.id.startsWith("browser-edge-"))
      return browserTargetPresentation(target.name).name;
    if (isCloudSandboxTarget(target))
      return t("conversation.permissions.cloudSandbox");
    if (target.id === localEdgeTargetId)
      return t("conversation.permissions.localDevice");
    if (
      !target.name ||
      target.name === target.id ||
      target.name === target.providerNodeId ||
      target.name === "Edge Workspace" ||
      /^[a-f0-9]{12,}$/iu.test(target.name)
    )
      return target.kind === "edge_node"
        ? t("conversation.permissions.computer")
        : t("conversation.permissions.executionNode");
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
        ? t("conversation.execution.currentBrowser")
        : defaultTargetName(target));
    const online = target.status === "online" || target.status === "ready";
    return online
      ? base
      : t("conversation.permissions.offlineSuffix", { name: base });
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
      ? t("conversation.permissions.browserUnavailable")
      : currentTargetIsCloud
        ? t("conversation.permissions.cloudSandbox")
        : snapshot?.workspace.targetId &&
            snapshot.workspace.targetId === localEdgeTargetId
          ? t("conversation.permissions.localDevice")
          : (snapshot?.workspace.targetName
              ? stripLegacyLocalPrefix(snapshot.workspace.targetName)
              : "") || t("conversation.permissions.defaultNode");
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
    locale,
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
            label: t("conversation.permissions.localDevice"),
            hostName: null,
            isCloud: false,
            isBrowser: false,
            defaultName: t("conversation.permissions.localDevice"),
            nickname: "",
            displayName: null,
            canRename: false,
            isLocalEdge: false,
            online: true,
            workspaceRoot: snapshot?.workspace.workspaceRoot ?? null,
            selected: true,
          },
        ]
      : selectableTargets.map((target) => {
      const online = target.status === "online" || target.status === "ready";
      const cloud = isCloudSandboxTarget(target);
      const isBrowser = target.id.startsWith("browser-edge-");
      const isMobile =
        target.id.startsWith("mobile-ios-") ||
        target.id.startsWith("mobile-android-") ||
        Boolean(target.providerNodeId?.startsWith("mobile-"));
      const ownBrowser = target.id === currentBrowserTargetId;
      const browser = isBrowser ? browserTargetPresentation(target.name) : undefined;
      const nickname = targetNickname(target);
      const defaultName = defaultTargetName(target);
      const capability = current?.error ? undefined : browserCapability(target);
      const device = ownBrowser && nickname
        ? t("conversation.permissions.currentBrowserDetail", {
            name: defaultName,
          })
        : ownBrowser || (nickname && nickname !== defaultName)
          ? defaultName
          : undefined;
      return {
        id: target.id,
        label: formatTargetLabel(target),
        hostName:
          !cloud &&
          target.name &&
          target.name !== "Edge Workspace" &&
          target.name !== target.id &&
          target.name !== target.providerNodeId &&
          !/^[a-f0-9]{12,}$/iu.test(target.name)
            ? stripLegacyLocalPrefix(target.name)
            : null,
        isCloud: cloud,
        isBrowser,
        isMobile,
        browserBrand: browser?.brand,
        defaultName,
        nickname,
        displayName: target.displayName ?? null,
        canRename: snapshot?.canUpdate === true && target.canRename === true && !targetDisabled,
        browserControl: capability?.browserControl,
        detail: [capability?.label, device].filter(Boolean).join(" · ") || undefined,
        isLocalEdge: target.id === localEdgeTargetId,
        online,
        workspaceRoot: target.workspaceRoot ?? null,
        selected: snapshot?.workspace.targetId === target.id,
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
        ? t("conversation.permissions.addNode")
        : useLocalPlaceholder
          ? t("conversation.permissions.localDevice")
          : targetDisplayLabel,
      selectedIsCloud: selectedOption
        ? selectedOption.isCloud
        : currentTargetIsCloud,
      selectedIsBrowser: selectedOption?.isBrowser ?? missingBrowser,
      selectedIsMobile: selectedOption?.isMobile ?? false,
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
          throw new Error(t("conversation.permissions.sessionChanged"));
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
          <span className="visually-hidden">
            {t("conversation.permissions.executionNode")}
          </span>
          <ComposerOptions
            label={t("conversation.permissions.currentNodeLabel")}
            menuLabel={t("conversation.permissions.nodeOptionsLabel")}
            triggerClassName="composer-approval-select"
            menuClassName="composer-approval-menu"
            triggerDisabled={!!unavailable || !open}
            singleChoice
            align="start"
            description={t("conversation.permissions.nodePreferenceDesc")}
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
            {t("conversation.permissions.reload")}
          </Button>
        </div>
      )}
      {confirmFull && (
        <div
          ref={confirmation}
          className="composer-permission-confirm"
          role="group"
          aria-label={t("conversation.permissions.confirmFullAccessLabel")}
        >
          <p>{t("conversation.permissions.confirmFullAccessBody")}</p>
          <div className="composer-permission-actions">
            <Button
              variant="secondary"
              size="sm"
              ref={cancel}
              disabled={current?.saving}
              onClick={cancelFullAccess}
            >
              {t("conversation.permissions.cancel")}
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={unavailable}
              onClick={() => void update("full_access", true)}
            >
              {t("conversation.permissions.confirmFullAccessAction")}
            </Button>
          </div>
        </div>
      )}
      <details className="composer-directory-settings">
        <summary>
          <FolderKey aria-hidden="true" />
          <span className="visually-hidden">
            {t("conversation.permissions.workspaceDir")}
          </span>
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
                    ? t("conversation.permissions.nodeAriaCloud")
                    : workspace.targetName
                      ? t("conversation.permissions.nodeAriaName", {
                          name: workspace.targetName,
                        })
                      : undefined
                }
              >
                {workspace.workspaceRoot}
              </code>
            </div>
          ) : (
            <p role="status" title={workspace?.reason || undefined}>
              {workspace?.reason
                ? workspaceReasons[workspace.reason] ||
                  t("conversation.permissions.workspaceDefaultUnavailable")
                : t("conversation.permissions.workspaceDefaultPending")}
            </p>
          )}
          {directoryControls || (
            <p>{t("conversation.permissions.noExtraDirsHint")}</p>
          )}
        </div>
      </details>
    </section>
  );
}
