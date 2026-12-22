import { CopyResourceButton } from "../../resource-actions.js";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Unplug,
  UserRound,
  Zap,
} from "lucide-react";
import {
  collaboratorScopeSchema,
  defaultCollaboratorScopes,
  defaultOwnerTokenScopes,
  ownerTokenScopeSchema,
  type ApiTokenView,
  type CollaboratorContextSharing,
  type CollaboratorOutboundDriver,
  type CollaboratorOutboundPermissionPolicy,
  type CollaboratorProjectAccess,
  type CollaboratorScope,
  type CollaboratorUnfiledDocAccess,
  type CollaboratorUnfiledTaskAccess,
  type CollaboratorView,
  type OwnerTokenScope,
} from "../../../../../packages/core/src/collaborators.js";
import type { WorkspaceClient } from "../../client.js";
import type { LocalAgentToolId, LocalAgentToolInfo } from "../../desktop.js";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Field,
  FieldError,
  FieldGroup,
  Input,
  Select,
  TabsList,
  TabsTrigger,
} from "../../components/ui/index.js";
import {
  assignTaskToCollaborator,
  createApiToken,
  createCollaborator,
  listApiTokens,
  listCollaborators,
  listCollaboratorTasks,
  revokeApiToken,
  revokeCollaborator,
  updateCollaborator,
  type CollaboratorTaskSummary,
} from "../../collaborators/collaborator-client.js";
import {
  buildAgentOnboardingPrompt,
  buildAntigravityBridgeEnablePrompt,
  detectCollaboratorPreset,
  getCollaboratorPresets,
  getCollaboratorScopeLabels,
  getContextSharingLabels,
  getOwnerTokenScopeLabels,
  getProjectAccessLabels,
  getUnfiledDocAccessLabels,
  getUnfiledTaskAccessLabels,
  isCollaboratorAssignableToProject,
  resolveNextCollaboratorTab,
  selectPartnerLocalTools,
  summarizeCollaboratorAccess,
  type CollaboratorPresetId,
} from "../../collaborators/collaborator-helpers.js";
import { copyText } from "../../clipboard-text.js";
import { CollaboratorConversationView } from "./CollaboratorConversationView.js";
import { t, useLocale, type AppLocale } from "../../i18n/index.js";
import { formatDateTime, formatShortDate } from "../../i18n/format.js";

export type CollaboratorWorkbenchTab = "chat" | "tasks" | "settings";

function tokenPrefixMatches(
  storedPrefix: string,
  configuredPrefix: string | null | undefined,
): boolean {
  if (!configuredPrefix) return false;
  return (
    storedPrefix === configuredPrefix ||
    (configuredPrefix.length >= 11 && storedPrefix.startsWith(configuredPrefix))
  );
}

function getExecutionStatusLabels(): Record<string, string> {
  return {
    planned: t("collaborators.taskStatus.planned"),
    active: t("collaborators.taskStatus.active"),
    waiting: t("collaborators.taskStatus.waiting"),
    completed: t("collaborators.taskStatus.completed"),
    cancelled: t("collaborators.taskStatus.cancelled"),
  };
}

function getOutboundDriverOptions(): Array<{
  value: "" | CollaboratorOutboundDriver;
  label: string;
}> {
  return [
    { value: "", label: t("collaborators.outbound.driver.none") },
    { value: "codex", label: "Codex" },
    { value: "claude-code", label: "Claude Code" },
    { value: "agy", label: "Antigravity" },
    { value: "gemini-cli", label: "Gemini CLI" },
    { value: "cursor-cli", label: "Cursor CLI" },
    { value: "custom", label: t("collaborators.outbound.driver.custom") },
  ];
}

function getOutboundPermissionPolicyOptions(): Array<{
  value: CollaboratorOutboundPermissionPolicy;
  label: string;
}> {
  return [
    { value: "inherit", label: t("collaborators.outbound.policy.inherit") },
    { value: "readonly", label: t("collaborators.outbound.policy.readonly") },
    {
      value: "workspace-write",
      label: t("collaborators.outbound.policy.workspaceWrite"),
    },
  ];
}

function toolMonogram(id: LocalAgentToolId): string {
  switch (id) {
    case "codex":
      return "Cx";
    case "claude-code":
      return "Cc";
    case "cursor":
      return "Cu";
    case "antigravity":
      return "Ag";
    case "claude-desktop":
      return "Cd";
    case "gemini-cli":
      return "Gm";
  }
}

function formatExpiryDate(iso: string | null, locale: AppLocale): string {
  if (!iso) return t("collaborators.token.neverExpires");
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return formatShortDate(
    d,
    {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    },
    locale,
  );
}

function formatRelativeOrTime(iso: string | null, locale: AppLocale): string {
  if (!iso) return t("collaborators.status.notConnectedYet");
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (diffSec < 60) return t("collaborators.status.activeJustNow");
  if (diffSec < 3600) {
    return t("collaborators.chat.time.minutesAgo", {
      count: Math.floor(diffSec / 60),
    });
  }
  if (diffSec < 86400) {
    return t("collaborators.chat.time.hoursAgo", {
      count: Math.floor(diffSec / 3600),
    });
  }
  return formatDateTime(
    d,
    {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    },
    locale,
  );
}

function expiryDaysOptionValue(days: number | null): string {
  return days === null ? "never" : String(days);
}

function parseExpiryDaysOption(value: string): number | null {
  if (value === "never") return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((item) => setA.has(item));
}

function buildConnectionSnippets(params: {
  token: string;
  isDesktop: boolean;
  remoteOrigin: string;
}): { cli: string; mcp: string } {
  const { token, isDesktop, remoteOrigin } = params;
  const cli =
    isDesktop || !remoteOrigin
      ? `morphz login --token "${token}"\nmorphz whoami`
      : `morphz login --url "${remoteOrigin}" --token "${token}"\nmorphz whoami`;
  const mcp = JSON.stringify(
    {
      mcpServers: {
        morphz: {
          command: "morphz",
          args: ["mcp"],
          env: {
            ...(isDesktop || !remoteOrigin ? {} : { MORPHZ_URL: remoteOrigin }),
            MORPHZ_TOKEN: token,
          },
        },
      },
    },
    null,
    2,
  );
  return { cli, mcp };
}

export function CollaboratorsWorkspace({
  client,
  active,
  toolbarTarget = null,
  selectedCollaboratorId,
  activeTab,
  createTrigger = 0,
  agentName,
  onSelectCollaborator,
  onChangeTab,
  onLocalToolsChanged,
  onOpenConversation,
  onOpenTask,
  onOpenTasks,
  onNotice,
}: {
  client: WorkspaceClient;
  active: boolean;
  toolbarTarget?: HTMLElement | null;
  selectedCollaboratorId?: string | null;
  activeTab?: CollaboratorWorkbenchTab;
  createTrigger?: number;
  agentName?: string;
  onSelectCollaborator?: (
    collaboratorId: string | null,
    tab?: CollaboratorWorkbenchTab,
  ) => void;
  onChangeTab?: (tab: CollaboratorWorkbenchTab) => void;
  onLocalToolsChanged?: (discoverableCount: number) => void;
  onOpenConversation?: (collaborator: CollaboratorView) => void;
  onOpenTask?: (taskId: string) => void;
  onOpenTasks?: () => void;
  onNotice?: (message: string) => void;
}) {
  const locale = useLocale();
  const collaboratorPresets = getCollaboratorPresets();
  const collaboratorScopeLabels = getCollaboratorScopeLabels();
  const ownerTokenScopeLabels = getOwnerTokenScopeLabels();
  const unfiledTaskAccessLabels = getUnfiledTaskAccessLabels();
  const unfiledDocAccessLabels = getUnfiledDocAccessLabels();
  const projectAccessLabels = getProjectAccessLabels();
  const contextSharingLabels = getContextSharingLabels();
  const executionStatusLabels = getExecutionStatusLabels();
  const outboundDriverOptions = getOutboundDriverOptions();
  const outboundPermissionPolicyOptions = getOutboundPermissionPolicyOptions();

  const [collaborators, setCollaborators] = useState<CollaboratorView[]>(
    () => client.collaborators ?? [],
  );
  const [tokens, setTokens] = useState<ApiTokenView[]>([]);
  const [localTools, setLocalTools] = useState<LocalAgentToolInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");

  const [uncontrolledSelectedId, setUncontrolledSelectedId] = useState<
    string | null
  >(null);
  const [uncontrolledTab, setUncontrolledTab] =
    useState<CollaboratorWorkbenchTab>("chat");

  const effectiveSelectedId =
    selectedCollaboratorId !== undefined
      ? selectedCollaboratorId
      : uncontrolledSelectedId;
  const effectiveTab = activeTab ?? uncontrolledTab;

  const selectPartner = useCallback(
    (id: string | null, tab?: CollaboratorWorkbenchTab) => {
      const nextTab = resolveNextCollaboratorTab({
        nextCollaboratorId: id,
        currentCollaboratorId: effectiveSelectedId,
        currentTab: effectiveTab,
        explicitTab: tab,
      });
      if (selectedCollaboratorId === undefined) setUncontrolledSelectedId(id);
      if (activeTab === undefined) setUncontrolledTab(nextTab);
      onSelectCollaborator?.(id, tab);
    },
    [
      selectedCollaboratorId,
      activeTab,
      effectiveSelectedId,
      effectiveTab,
      onSelectCollaborator,
    ],
  );

  const switchTab = useCallback(
    (tab: CollaboratorWorkbenchTab) => {
      if (activeTab === undefined) setUncontrolledTab(tab);
      onChangeTab?.(tab);
    },
    [activeTab, onChangeTab],
  );

  // Observation data for selected collaborator tasks (strictly on-demand in `tasks` tab)
  const [tasksState, setTasksState] = useState<{
    collaboratorId: string | null;
    items: CollaboratorTaskSummary[];
    loading: boolean;
  }>({ collaboratorId: null, items: [], loading: false });
  const [observationRev, setObservationRev] = useState(0);

  // Quick assign task state
  const [assignOpen, setAssignOpen] = useState(false);
  const [assignTitle, setAssignTitle] = useState("");
  const [assignProjectId, setAssignProjectId] = useState("");
  const [assigningPartnerId, setAssigningPartnerId] = useState<string | null>(null);
  const assignInputRef = useRef<HTMLInputElement>(null);

  // One-click local tool connect banner / busy state
  const [connectingToolId, setConnectingToolId] =
    useState<LocalAgentToolId | null>(null);
  const [disconnectingToolId, setDisconnectingToolId] =
    useState<LocalAgentToolId | null>(null);
  const [connectSuccessBanner, setConnectSuccessBanner] = useState<{
    collaboratorId: string;
    toolName: string;
    configPath: string;
    plaintext: string;
  } | null>(null);

  // Inline boundary editor state
  const [editName, setEditName] = useState("");
  const [editRole, setEditRole] = useState("");
  const [editUnfiledTask, setEditUnfiledTask] =
    useState<CollaboratorUnfiledTaskAccess>("assigned");
  const [editUnfiledDoc, setEditUnfiledDoc] =
    useState<CollaboratorUnfiledDocAccess>("linked");
  const [editProjectAccess, setEditProjectAccess] =
    useState<CollaboratorProjectAccess>("none");
  const [editProjectIds, setEditProjectIds] = useState<string[]>([]);
  const [editScopes, setEditScopes] = useState<CollaboratorScope[]>([]);
  const [editContextSharing, setEditContextSharing] =
    useState<CollaboratorContextSharing>("shared");
  const [editOutboundDriver, setEditOutboundDriver] =
    useState<CollaboratorOutboundDriver | null>(null);
  const [editOutboundEnabled, setEditOutboundEnabled] = useState(true);
  const [editOutboundPermissionPolicy, setEditOutboundPermissionPolicy] =
    useState<CollaboratorOutboundPermissionPolicy>("inherit");
  const [editOutboundAllowBackground, setEditOutboundAllowBackground] =
    useState(false);
  const [editOutboundWakeupOnComplete, setEditOutboundWakeupOnComplete] =
    useState(true);
  const [editOutboundDefaultCwd, setEditOutboundDefaultCwd] = useState("");
  const [advancedEditOpen, setAdvancedEditOpen] = useState(false);
  const [editError, setEditError] = useState("");
  const [savingPartnerId, setSavingPartnerId] = useState<string | null>(null);
  const [manualSnippetsOpen, setManualSnippetsOpen] = useState(false);
  const [hydratedPartnerState, setHydratedPartnerState] = useState<{
    id: string | null;
    updatedAt: string;
  }>({ id: null, updatedAt: "" });
  const activeSelectedIdRef = useRef<string | null>(null);

  const [mutatingId, setMutatingId] = useState<string | null>(null);
  const [confirmRevokeCollabId, setConfirmRevokeCollabId] = useState<
    string | null
  >(null);
  const [confirmRevokeTokenId, setConfirmRevokeTokenId] = useState<
    string | null
  >(null);

  // Create collaborator modal
  const [createOpen, setCreateOpen] = useState(false);
  const [cName, setCName] = useState("");
  const [cRole, setCRole] = useState("");
  const [cUnfiledTask, setCUnfiledTask] =
    useState<CollaboratorUnfiledTaskAccess>("all");
  const [cUnfiledDoc, setCUnfiledDoc] =
    useState<CollaboratorUnfiledDocAccess>("write");
  const [cProjectAccess, setCProjectAccess] =
    useState<CollaboratorProjectAccess>("all");
  const [cProjectIds, setCProjectIds] = useState<string[]>([]);
  const [cScopes, setCScopes] = useState<CollaboratorScope[]>([
    ...defaultCollaboratorScopes,
  ]);
  const [cContextSharing, setCContextSharing] =
    useState<CollaboratorContextSharing>("shared");
  const [cExpiryDays, setCExpiryDays] = useState<number | null>(null);
  const [cAdvancedOpen, setCAdvancedOpen] = useState(false);
  const [cSubmitting, setCSubmitting] = useState(false);
  const [cFormError, setCFormError] = useState("");
  const collabNameRef = useRef<HTMLInputElement>(null);

  // Personal Token management dialog
  const [patDialogOpen, setPatDialogOpen] = useState(false);

  // Mint token modal
  const [tokenModal, setTokenModal] = useState<{
    collaborator: CollaboratorView | null;
  } | null>(null);
  const [tName, setTName] = useState("");
  const [tScopes, setTScopes] = useState<OwnerTokenScope[]>([
    ...defaultOwnerTokenScopes,
  ]);
  const [tExpiryDays, setTExpiryDays] = useState<number | null>(null);
  const [tSubmitting, setTSubmitting] = useState(false);
  const [tFormError, setTFormError] = useState("");
  const tokenNameRef = useRef<HTMLInputElement>(null);

  // One-time plaintext reveal fallback / manual token modal
  const [revealedSecret, setRevealedSecret] = useState<{
    title: string;
    subtitle?: string;
    partnerName?: string;
    plaintext: string;
    tokenPrefix: string;
    openChatIdAfterClose?: string;
  } | null>(null);
  const [secretAdvancedOpen, setSecretAdvancedOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");

  const createModalTitleId = useId();
  const patModalTitleId = useId();
  const tokenModalTitleId = useId();
  const secretModalTitleId = useId();
  const loadedIdentityRef = useRef("");
  const requestAbortRef = useRef<AbortController | null>(null);
  const taskAbortRef = useRef<AbortController | null>(null);
  const seenCreateTriggerRef = useRef(0);

  const projects = client.boot?.workspace.projects ?? [];
  const inboxProjectId = useMemo(
    () => projects.find((p) => p.kind === "inbox")?.id ?? "",
    [projects],
  );
  const activeProjects = useMemo(
    () =>
      projects.filter(
        (p) => (!p.kind || p.kind === "project") && !p.archivedAt && !p.deletedAt,
      ),
    [projects],
  );
  const projectTitleById = useMemo(
    () => new Map(projects.map((p) => [p.id, p.title])),
    [projects],
  );

  const identityKey = `${client.boot?.centerId ?? ""}:${client.boot?.principalId ?? ""}`;
  const desktopBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.collaborators : undefined;

  const refreshLocalTools = useCallback(async () => {
    if (!desktopBridge?.discoverTools) return;
    try {
      const discovered = await desktopBridge.discoverTools();
      setLocalTools(discovered);
    } catch {
      // Desktop discovery failure stays non-blocking.
    }
  }, [desktopBridge]);

  const fetchAll = useCallback(
    async (explicit = false) => {
      if (!client.online) return;
      requestAbortRef.current?.abort();
      const controller = new AbortController();
      requestAbortRef.current = controller;
      if (explicit) setRefreshing(true);
      else setLoading(true);
      setLoadError("");
      try {
        const [collabs, toks] = await Promise.all([
          listCollaborators({ limit: 100 }, controller.signal),
          listApiTokens({ limit: 100 }, controller.signal),
          refreshLocalTools(),
        ]);
        if (controller.signal.aborted) return;
        setCollaborators(collabs);
        setTokens(toks);
        loadedIdentityRef.current = identityKey;
      } catch (err) {
        if (controller.signal.aborted) return;
        setLoadError(
          err instanceof Error && err.message
            ? err.message
            : t("collaborators.error.loadFailed"),
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [client.online, identityKey, refreshLocalTools],
  );

  useEffect(() => {
    if (!active || !client.online) return;
    if (loadedIdentityRef.current === identityKey) return;
    void fetchAll(false);
  }, [active, client.online, identityKey, fetchAll]);

  useEffect(
    () => () => {
      requestAbortRef.current?.abort();
      taskAbortRef.current?.abort();
    },
    [],
  );

  const orderedCollaborators = useMemo(() => {
    const rank = { active: 0, disabled: 1, revoked: 2 } as const;
    return [...collaborators]
      .filter((c) => c.status !== "revoked")
      .sort((a, b) => rank[a.status] - rank[b.status]);
  }, [collaborators]);

  const activeCollaborators = useMemo(
    () => orderedCollaborators.filter((c) => c.status === "active"),
    [orderedCollaborators],
  );

  const activeCollabByName = useMemo(() => {
    const map = new Map<string, CollaboratorView>();
    for (const c of activeCollaborators) {
      const key = c.name.trim().toLowerCase();
      if (!map.has(key)) map.set(key, c);
    }
    return map;
  }, [activeCollaborators]);

  const selected = useMemo(
    () =>
      effectiveSelectedId
        ? (orderedCollaborators.find((c) => c.id === effectiveSelectedId) ??
          (client.collaborators ?? []).find(
            (c) => c.id === effectiveSelectedId,
          ) ??
          null)
        : null,
    [orderedCollaborators, client.collaborators, effectiveSelectedId],
  );

  const tasks =
    selected && tasksState.collaboratorId === selected.id
      ? tasksState.items
      : [];
  const tasksLoading = Boolean(
    active &&
      client.online &&
      selected &&
      effectiveTab === "tasks" &&
      (tasksState.collaboratorId !== selected.id || tasksState.loading),
  );
  const assigning = Boolean(selected && assigningPartnerId === selected.id);
  const savingEdit = Boolean(selected && savingPartnerId === selected.id);

  useLayoutEffect(() => {
    activeSelectedIdRef.current = selected?.id ?? null;
  }, [selected?.id]);

  const tokensByCollaborator = useMemo(() => {
    const map = new Map<string, ApiTokenView[]>();
    for (const tok of tokens) {
      if (!tok.collaboratorId) continue;
      const list = map.get(tok.collaboratorId);
      if (list) list.push(tok);
      else map.set(tok.collaboratorId, [tok]);
    }
    return map;
  }, [tokens]);

  const latestActivityByCollabId = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const [cid, list] of tokensByCollaborator) {
      let latest: string | null = null;
      for (const tok of list) {
        if (tok.lastUsedAt && (!latest || tok.lastUsedAt > latest)) {
          latest = tok.lastUsedAt;
        }
      }
      map.set(cid, latest);
    }
    return map;
  }, [tokensByCollaborator]);

  const installedLocalTools = useMemo(
    () => localTools.filter((t) => t.installed),
    [localTools],
  );

  const configuredToolsByCollabId = useMemo(() => {
    const map = new Map<string, LocalAgentToolInfo[]>();
    for (const tool of installedLocalTools) {
      if (!tool.configured) continue;
      for (const collab of activeCollaborators) {
        const cTokens = tokensByCollaborator.get(collab.id) ?? [];
        const matched = tool.configuredTokenPrefix
          ? cTokens.some(
              (t) =>
                t.status === "active" &&
                tokenPrefixMatches(t.tokenPrefix, tool.configuredTokenPrefix),
            )
          : false;
        if (matched) {
          const list = map.get(collab.id);
          if (list) list.push(tool);
          else map.set(collab.id, [tool]);
        }
      }
    }
    return map;
  }, [installedLocalTools, activeCollaborators, tokensByCollaborator]);

  // Tools that are installed on this machine and not yet wired to an active collaborator token.
  const discoverableToolsForOverview = useMemo(() => {
    const connectedToolIds = new Set<LocalAgentToolId>();
    for (const list of configuredToolsByCollabId.values()) {
      for (const t of list) connectedToolIds.add(t.id);
    }
    return installedLocalTools.filter(
      (tool) => !connectedToolIds.has(tool.id) && !tool.configured,
    );
  }, [installedLocalTools, configuredToolsByCollabId]);

  const genuinelyNewToolsCount = useMemo(
    () =>
      discoverableToolsForOverview.filter(
        (tool) => !activeCollabByName.has(tool.name.trim().toLowerCase()),
      ).length,
    [discoverableToolsForOverview, activeCollabByName],
  );

  useEffect(() => {
    onLocalToolsChanged?.(genuinelyNewToolsCount);
  }, [genuinelyNewToolsCount, onLocalToolsChanged]);

  // Load bounded assigned tasks strictly on-demand when the `tasks` tab is open.
  useEffect(() => {
    if (!active || !client.online || !selected || effectiveTab !== "tasks") {
      taskAbortRef.current?.abort();
      setTasksState({
        collaboratorId: selected?.id ?? null,
        items: [],
        loading: false,
      });
      return;
    }
    taskAbortRef.current?.abort();
    const controller = new AbortController();
    taskAbortRef.current = controller;
    const targetId = selected.id;
    setTasksState({ collaboratorId: targetId, items: [], loading: true });

    void listCollaboratorTasks(selected.actantId, controller.signal)
      .then((rows) => {
        if (!controller.signal.aborted && activeSelectedIdRef.current === targetId) {
          setTasksState({ collaboratorId: targetId, items: rows, loading: false });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted && activeSelectedIdRef.current === targetId) {
          setTasksState({ collaboratorId: targetId, items: [], loading: false });
        }
      });

    return () => controller.abort();
  }, [
    active,
    client.online,
    selected?.id,
    selected?.actantId,
    effectiveTab,
    observationRev,
  ]);

  const hydrateDraft = useCallback((item: CollaboratorView | null) => {
    setEditError("");
    setActionError("");
    setConfirmRevokeCollabId(null);
    setConfirmRevokeTokenId(null);
    setAssignOpen(false);
    setAssignTitle("");
    setManualSnippetsOpen(false);
    setCopiedKey("");
    if (!item) return;
    setEditName(item.name);
    setEditRole(item.role ?? "");
    setEditUnfiledTask(item.unfiledTaskAccess);
    setEditUnfiledDoc(item.unfiledDocAccess);
    setEditProjectAccess(item.projectAccess);
    setEditProjectIds([...item.projectIds]);
    setEditScopes([...item.scopes]);
    setEditContextSharing(item.contextSharing);
    setEditOutboundDriver(item.outboundDriver ?? null);
    setEditOutboundEnabled(item.outboundEnabled ?? true);
    setEditOutboundPermissionPolicy(
      item.outboundPermissionPolicy ?? "inherit",
    );
    setEditOutboundAllowBackground(item.outboundAllowBackground ?? false);
    setEditOutboundWakeupOnComplete(item.outboundWakeupOnComplete ?? true);
    setEditOutboundDefaultCwd(item.outboundDefaultCwd ?? "");
    setAdvancedEditOpen(
      detectCollaboratorPreset({
        unfiledTaskAccess: item.unfiledTaskAccess,
        unfiledDocAccess: item.unfiledDocAccess,
        projectAccess: item.projectAccess,
        contextSharing: item.contextSharing,
        scopes: item.scopes,
      }) === "custom",
    );
  }, []);

  const selectedIdForDraft = selected?.id ?? null;
  const selectedUpdatedAtForDraft = selected?.updatedAt ?? "";
  if (
    hydratedPartnerState.id !== selectedIdForDraft ||
    hydratedPartnerState.updatedAt !== selectedUpdatedAtForDraft
  ) {
    setHydratedPartnerState({
      id: selectedIdForDraft,
      updatedAt: selectedUpdatedAtForDraft,
    });
    hydrateDraft(selected);
    setAssignProjectId(inboxProjectId);
  }

  useEffect(() => {
    setAssignProjectId((prev) => prev || inboxProjectId);
  }, [inboxProjectId]);

  const selectedTokens = useMemo(
    () => (selected ? (tokensByCollaborator.get(selected.id) ?? []) : []),
    [selected, tokensByCollaborator],
  );

  const selectedLatestActivity = useMemo(
    () => (selected ? (latestActivityByCollabId.get(selected.id) ?? null) : null),
    [selected, latestActivityByCollabId],
  );

  const selectedConnectedTools = useMemo(
    () => (selected ? (configuredToolsByCollabId.get(selected.id) ?? []) : []),
    [selected, configuredToolsByCollabId],
  );

  const selectedMatchingLocalTools = useMemo(
    () =>
      selectPartnerLocalTools(
        selected,
        installedLocalTools,
        selectedConnectedTools,
      ),
    [selected, installedLocalTools, selectedConnectedTools],
  );

  const ownerTokens = useMemo(
    () => tokens.filter((t) => t.collaboratorId === null),
    [tokens],
  );

  const editDirty = useMemo(() => {
    if (!selected) return false;
    return (
      editName.trim() !== selected.name ||
      (editRole.trim() || null) !== selected.role ||
      editUnfiledTask !== selected.unfiledTaskAccess ||
      editUnfiledDoc !== selected.unfiledDocAccess ||
      editProjectAccess !== selected.projectAccess ||
      !sameStringSet(editScopes, selected.scopes) ||
      (editProjectAccess === "selected" &&
        !sameStringSet(editProjectIds, selected.projectIds)) ||
      editContextSharing !== selected.contextSharing ||
      editOutboundDriver !== (selected.outboundDriver ?? null) ||
      editOutboundEnabled !== (selected.outboundEnabled ?? true) ||
      editOutboundPermissionPolicy !==
        (selected.outboundPermissionPolicy ?? "inherit") ||
      editOutboundAllowBackground !==
        (selected.outboundAllowBackground ?? false) ||
      editOutboundWakeupOnComplete !==
        (selected.outboundWakeupOnComplete ?? true) ||
      (editOutboundDefaultCwd.trim() || null) !==
        (selected.outboundDefaultCwd ?? null)
    );
  }, [
    selected,
    editName,
    editRole,
    editUnfiledTask,
    editUnfiledDoc,
    editProjectAccess,
    editProjectIds,
    editScopes,
    editContextSharing,
    editOutboundDriver,
    editOutboundEnabled,
    editOutboundPermissionPolicy,
    editOutboundAllowBackground,
    editOutboundWakeupOnComplete,
    editOutboundDefaultCwd,
  ]);

  const currentPreset = useMemo(
    () =>
      detectCollaboratorPreset({
        unfiledTaskAccess: editUnfiledTask,
        unfiledDocAccess: editUnfiledDoc,
        projectAccess: editProjectAccess,
        contextSharing: editContextSharing,
        scopes: editScopes,
      }),
    [
      editUnfiledTask,
      editUnfiledDoc,
      editProjectAccess,
      editContextSharing,
      editScopes,
    ],
  );

  const createPreset = useMemo(
    () =>
      detectCollaboratorPreset({
        unfiledTaskAccess: cUnfiledTask,
        unfiledDocAccess: cUnfiledDoc,
        projectAccess: cProjectAccess,
        contextSharing: cContextSharing,
        scopes: cScopes,
      }),
    [cUnfiledTask, cUnfiledDoc, cProjectAccess, cContextSharing, cScopes],
  );

  async function applyEditPreset(presetId: CollaboratorPresetId) {
    const preset = collaboratorPresets.find((p) => p.id === presetId);
    if (!preset) return;
    const nextProjectAccess =
      presetId === "project-partner" && activeProjects.length === 0
        ? "all"
        : preset.boundary.projectAccess;
    const nextProjectIds =
      nextProjectAccess === "selected" ? editProjectIds : [];
    const nextScopes = [...preset.boundary.scopes];

    setEditError("");
    setEditUnfiledTask(preset.boundary.unfiledTaskAccess);
    setEditUnfiledDoc(preset.boundary.unfiledDocAccess);
    setEditProjectAccess(nextProjectAccess);
    setEditContextSharing(preset.boundary.contextSharing);
    setEditScopes(nextScopes);

    if (
      !selected ||
      selected.status === "revoked" ||
      savingEdit ||
      !client.online
    ) {
      return;
    }
    if (nextProjectAccess === "selected" && nextProjectIds.length === 0) {
      return;
    }
    const nonBoundaryDirty =
      editName.trim() !== selected.name ||
      (editRole.trim() || null) !== selected.role ||
      editOutboundDriver !== (selected.outboundDriver ?? null) ||
      editOutboundEnabled !== (selected.outboundEnabled ?? true) ||
      editOutboundPermissionPolicy !==
        (selected.outboundPermissionPolicy ?? "inherit") ||
      editOutboundAllowBackground !==
        (selected.outboundAllowBackground ?? false) ||
      editOutboundWakeupOnComplete !==
        (selected.outboundWakeupOnComplete ?? true) ||
      (editOutboundDefaultCwd.trim() || null) !==
        (selected.outboundDefaultCwd ?? null);
    if (nonBoundaryDirty) {
      return;
    }
    const boundaryChanged =
      preset.boundary.unfiledTaskAccess !== selected.unfiledTaskAccess ||
      preset.boundary.unfiledDocAccess !== selected.unfiledDocAccess ||
      nextProjectAccess !== selected.projectAccess ||
      !sameStringSet(nextScopes, selected.scopes) ||
      (nextProjectAccess === "selected" &&
        !sameStringSet(nextProjectIds, selected.projectIds)) ||
      preset.boundary.contextSharing !== selected.contextSharing;
    if (!boundaryChanged) {
      return;
    }

    const targetId = selected.id;
    setSavingPartnerId(targetId);
    setActionError("");
    try {
      const updated = await updateCollaborator(targetId, {
        unfiledTaskAccess: preset.boundary.unfiledTaskAccess,
        unfiledDocAccess: preset.boundary.unfiledDocAccess,
        projectAccess: nextProjectAccess,
        projectIds: nextProjectIds,
        scopes: nextScopes,
        contextSharing: preset.boundary.contextSharing,
      });
      setCollaborators((prev) =>
        prev.map((c) => (c.id === updated.id ? updated : c)),
      );
      void client.refreshCollaborators();
      void listApiTokens({ limit: 100 })
        .then((toks) => setTokens(toks))
        .catch(() => {});
      onNotice?.(
        t("collaborators.notice.presetSwitched", { title: preset.title }),
      );
    } catch (err) {
      if (activeSelectedIdRef.current === targetId) {
        setEditError(
          err instanceof Error && err.message
            ? err.message
            : t("collaborators.error.saveFailed"),
        );
      }
    } finally {
      setSavingPartnerId((prev) => (prev === targetId ? null : prev));
    }
  }

  function applyCreatePreset(presetId: CollaboratorPresetId) {
    const preset = collaboratorPresets.find((p) => p.id === presetId);
    if (!preset) return;
    setCFormError("");
    setCUnfiledTask(preset.boundary.unfiledTaskAccess);
    setCUnfiledDoc(preset.boundary.unfiledDocAccess);
    setCProjectAccess(
      presetId === "project-partner" && activeProjects.length === 0
        ? "all"
        : preset.boundary.projectAccess,
    );
    setCContextSharing(preset.boundary.contextSharing);
    setCScopes([...preset.boundary.scopes]);
  }

  async function copyValue(key: string, text: string, feedback?: string) {
    try {
      await copyText(text);
      setCopiedKey(key);
      if (feedback) onNotice?.(feedback);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? "" : prev)), 2000);
    } catch {
      // Fallback: selectable text remains in DOM.
    }
  }

  const openCreateCollaborator = useCallback(() => {
    setActionError("");
    setCFormError("");
    setCName("");
    setCRole("");
    applyCreatePreset("full-collab");
    setCProjectIds([]);
    setCExpiryDays(null);
    setCAdvancedOpen(false);
    setCreateOpen(true);
  }, []);

  useEffect(() => {
    if (createTrigger > seenCreateTriggerRef.current) {
      seenCreateTriggerRef.current = createTrigger;
      openCreateCollaborator();
    }
  }, [createTrigger, openCreateCollaborator]);

  async function handleQuickConnectTool(tool: LocalAgentToolInfo) {
    if (!client.online || connectingToolId) return;
    setConnectingToolId(tool.id);
    setActionError("");
    const defaultPreset = (
      collaboratorPresets.find((preset) => preset.id === "full-collab") ??
      collaboratorPresets[0]!
    ).boundary;
    try {
      const created = await createCollaborator({
        name: tool.name,
        kind: tool.kind,
        role: tool.defaultRole,
        unfiledTaskAccess: defaultPreset.unfiledTaskAccess,
        unfiledDocAccess: defaultPreset.unfiledDocAccess,
        projectAccess: defaultPreset.projectAccess,
        projectIds: [],
        scopes: [...defaultPreset.scopes],
        contextSharing: defaultPreset.contextSharing,
        outboundDriver: tool.outboundSupported ? tool.outboundDriver : null,
        tokenName: tool.name,
        expiresInDays: null,
      });
      setCollaborators((prev) => [created.collaborator, ...prev]);
      setTokens((prev) => [created.token, ...prev]);
      void client.refreshCollaborators();

      if (desktopBridge?.connectTool) {
        try {
          const result = await desktopBridge.connectTool({
            toolId: tool.id,
            token: created.plaintext,
          });
          await refreshLocalTools();
          setConnectSuccessBanner({
            collaboratorId: created.collaborator.id,
            toolName: tool.name,
            configPath: result.configPath,
            plaintext: created.plaintext,
          });
          selectPartner(created.collaborator.id, "chat");
          onNotice?.(
            t("collaborators.notice.connectedTool", {
              name: tool.name,
              path: result.configPath,
            }),
          );
          return;
        } catch (err) {
          setSecretAdvancedOpen(false);
          setRevealedSecret({
            title: t("collaborators.secret.titleAdded", {
              name: created.collaborator.name,
            }),
            partnerName: created.collaborator.name,
            subtitle:
              err instanceof Error && err.message
                ? err.message
                : t("collaborators.secret.subtitleWriteFailed", {
                    name: tool.name,
                  }),
            plaintext: created.plaintext,
            tokenPrefix: created.token.tokenPrefix,
            openChatIdAfterClose: created.collaborator.id,
          });
          return;
        }
      }

      setSecretAdvancedOpen(false);
      setRevealedSecret({
        title: t("collaborators.secret.titleAdded", {
          name: created.collaborator.name,
        }),
        partnerName: created.collaborator.name,
        plaintext: created.plaintext,
        tokenPrefix: created.token.tokenPrefix,
        openChatIdAfterClose: created.collaborator.id,
      });
    } catch (err) {
      setActionError(
        err instanceof Error && err.message
          ? err.message
          : t("collaborators.error.connectToolFailed", { name: tool.name }),
      );
    } finally {
      setConnectingToolId(null);
    }
  }

  async function handleBindToolToCollaborator(
    tool: LocalAgentToolInfo,
    target: CollaboratorView,
    openChatOnSuccess = false,
  ) {
    if (!desktopBridge?.connectTool || connectingToolId) return;
    setConnectingToolId(tool.id);
    setActionError("");
    try {
      const targetTokens = tokensByCollaborator.get(target.id) ?? [];
      const existingActiveToken = tool.configuredTokenPrefix
        ? (targetTokens.find(
            (t) =>
              t.status === "active" &&
              tokenPrefixMatches(t.tokenPrefix, tool.configuredTokenPrefix),
          ) ?? null)
        : null;
      if (existingActiveToken) {
        const result = await desktopBridge.connectTool({
          toolId: tool.id,
          reuseExistingToken: true,
          expectedTokenPrefix: existingActiveToken.tokenPrefix,
        });
        if (!target.outboundDriver && tool.outboundSupported && tool.outboundDriver) {
          const synced = await updateCollaborator(target.id, {
            outboundDriver: tool.outboundDriver,
          });
          setCollaborators((prev) =>
            prev.map((c) => (c.id === synced.id ? synced : c)),
          );
          void client.refreshCollaborators();
        }
        await refreshLocalTools();
        setConnectSuccessBanner({
          collaboratorId: target.id,
          toolName: tool.name,
          configPath: result.configPath,
          plaintext: "",
        });
        if (openChatOnSuccess) {
          selectPartner(target.id, "chat");
        }
        onNotice?.(
          t("collaborators.notice.resyncedTool", {
            name: tool.name,
            path: result.configPath,
          }),
        );
        return;
      }

      const minted = await createApiToken({
        collaboratorId: target.id,
        name: tool.name,
        scopes: [...target.scopes],
        expiresInDays: null,
      });
      setTokens((prev) => [minted.token, ...prev]);
      try {
        const result = await desktopBridge.connectTool({
          toolId: tool.id,
          token: minted.plaintext,
        });
        if (!target.outboundDriver && tool.outboundSupported && tool.outboundDriver) {
          const synced = await updateCollaborator(target.id, {
            outboundDriver: tool.outboundDriver,
          });
          setCollaborators((prev) =>
            prev.map((c) => (c.id === synced.id ? synced : c)),
          );
          void client.refreshCollaborators();
        }
        await refreshLocalTools();
        setConnectSuccessBanner({
          collaboratorId: target.id,
          toolName: tool.name,
          configPath: result.configPath,
          plaintext: minted.plaintext,
        });
        if (openChatOnSuccess) {
          selectPartner(target.id, "chat");
        }
        onNotice?.(
          t("collaborators.notice.boundTool", {
            name: tool.name,
            path: result.configPath,
          }),
        );
      } catch (err) {
        setSecretAdvancedOpen(false);
        setRevealedSecret({
          title: t("collaborators.secret.titleManualBind", { name: tool.name }),
          partnerName: target.name,
          subtitle: err instanceof Error ? err.message : undefined,
          plaintext: minted.plaintext,
          tokenPrefix: minted.token.tokenPrefix,
          openChatIdAfterClose: openChatOnSuccess ? target.id : undefined,
        });
      }
    } catch (err) {
      setActionError(
        err instanceof Error && err.message
          ? err.message
          : t("collaborators.error.bindToolFailed", { name: tool.name }),
      );
    } finally {
      setConnectingToolId(null);
    }
  }

  async function handleDisconnectTool(tool: LocalAgentToolInfo) {
    if (!desktopBridge?.disconnectTool || disconnectingToolId) return;
    setDisconnectingToolId(tool.id);
    setActionError("");
    try {
      await desktopBridge.disconnectTool({ toolId: tool.id });
      await refreshLocalTools();
      onNotice?.(t("collaborators.notice.disconnectedTool", { name: tool.name }));
    } catch (err) {
      setActionError(
        err instanceof Error && err.message
          ? err.message
          : t("collaborators.error.disconnectToolFailed", { name: tool.name }),
      );
    } finally {
      setDisconnectingToolId(null);
    }
  }

  async function handleQuickAssignTask(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || assigning) return;
    const title = assignTitle.trim();
    const targetProject = assignProjectId || inboxProjectId;
    if (!title || !targetProject) return;
    const targetId = selected.id;
    const targetName = selected.name;
    setAssigningPartnerId(targetId);
    setActionError("");
    try {
      await assignTaskToCollaborator({
        projectId: targetProject,
        title,
        assigneeId: selected.actantId,
      });
      if (activeSelectedIdRef.current === targetId) {
        setAssignTitle("");
        setAssignOpen(false);
        setObservationRev((v) => v + 1);
      }
      onNotice?.(t("collaborators.notice.assigned", { name: targetName }));
    } catch (err) {
      if (activeSelectedIdRef.current === targetId) {
        setActionError(
          err instanceof Error && err.message
            ? err.message
            : t("collaborators.error.assignFailed"),
        );
      }
    } finally {
      setAssigningPartnerId((prev) => (prev === targetId ? null : prev));
    }
  }

  function openCreateTokenModal(collaborator: CollaboratorView | null) {
    setActionError("");
    setTFormError("");
    setTName(
      collaborator
        ? collaborator.name
        : t("collaborators.token.defaultPersonalName"),
    );
    setTScopes(
      collaborator ? [...collaborator.scopes] : [...defaultOwnerTokenScopes],
    );
    setTExpiryDays(null);
    setTokenModal({ collaborator });
  }

  async function saveInlineEdits(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || savingEdit || selected.status === "revoked") return;
    const trimmedName = editName.trim();
    if (!trimmedName) {
      setEditError(t("collaborators.error.nameRequired"));
      return;
    }
    if (editScopes.length === 0) {
      setEditError(t("collaborators.error.scopeRequired"));
      return;
    }
    if (editProjectAccess === "selected" && editProjectIds.length === 0) {
      setEditError(t("collaborators.error.projectRequired"));
      return;
    }
    const targetId = selected.id;
    setSavingPartnerId(targetId);
    setEditError("");
    setActionError("");
    try {
      const updated = await updateCollaborator(targetId, {
        name: trimmedName,
        role: editRole.trim() ? editRole.trim() : null,
        unfiledTaskAccess: editUnfiledTask,
        unfiledDocAccess: editUnfiledDoc,
        projectAccess: editProjectAccess,
        projectIds: editProjectAccess === "selected" ? editProjectIds : [],
        scopes: editScopes,
        contextSharing: editContextSharing,
        outboundDriver: editOutboundDriver,
        outboundEnabled: editOutboundEnabled,
        outboundPermissionPolicy: editOutboundPermissionPolicy,
        outboundAllowBackground: editOutboundAllowBackground,
        outboundWakeupOnComplete: editOutboundWakeupOnComplete,
        outboundDefaultCwd: editOutboundDefaultCwd.trim() || null,
      });
      setCollaborators((prev) =>
        prev.map((c) => (c.id === updated.id ? updated : c)),
      );
      void client.refreshCollaborators();
      void listApiTokens({ limit: 100 })
        .then((toks) => setTokens(toks))
        .catch(() => {});
      onNotice?.(t("collaborators.notice.permissionsSaved"));
    } catch (err) {
      if (activeSelectedIdRef.current === targetId) {
        setEditError(
          err instanceof Error && err.message
            ? err.message
            : t("collaborators.error.saveFailed"),
        );
      }
    } finally {
      setSavingPartnerId((prev) => (prev === targetId ? null : prev));
    }
  }

  async function toggleCollaboratorStatus(item: CollaboratorView) {
    if (mutatingId || item.status === "revoked") return;
    const nextStatus = item.status === "active" ? "disabled" : "active";
    setMutatingId(item.id);
    setActionError("");
    try {
      const updated = await updateCollaborator(item.id, { status: nextStatus });
      setCollaborators((prev) =>
        prev.map((c) => (c.id === updated.id ? updated : c)),
      );
      void client.refreshCollaborators();
      onNotice?.(
        nextStatus === "active"
          ? t("collaborators.notice.resumed", { name: updated.name })
          : t("collaborators.notice.paused", { name: updated.name }),
      );
    } catch (err) {
      setActionError(
        err instanceof Error && err.message
          ? err.message
          : t("collaborators.error.updateStatusFailed"),
      );
    } finally {
      setMutatingId(null);
    }
  }

  async function submitCreateCollaborator(event: React.FormEvent) {
    event.preventDefault();
    if (cSubmitting) return;
    const trimmedName = cName.trim();
    if (!trimmedName) {
      setCFormError(t("collaborators.error.nameRequired"));
      collabNameRef.current?.focus();
      return;
    }
    if (cScopes.length === 0) {
      setCFormError(t("collaborators.error.scopeRequired"));
      return;
    }
    if (cProjectAccess === "selected" && cProjectIds.length === 0) {
      setCFormError(t("collaborators.error.projectRequired"));
      return;
    }
    setCSubmitting(true);
    setCFormError("");
    try {
      const res = await createCollaborator({
        name: trimmedName,
        kind: "agent",
        role: cRole.trim() || undefined,
        unfiledTaskAccess: cUnfiledTask,
        unfiledDocAccess: cUnfiledDoc,
        projectAccess: cProjectAccess,
        projectIds: cProjectAccess === "selected" ? cProjectIds : [],
        scopes: cScopes,
        contextSharing: cContextSharing,
        expiresInDays: cExpiryDays,
      });
      setCollaborators((prev) => [res.collaborator, ...prev]);
      setTokens((prev) => [res.token, ...prev]);
      setCreateOpen(false);
      setCopiedKey("");
      setSecretAdvancedOpen(false);
      // Defer entering chat tab until user closes the one-time token modal so
      // native chat <main hidden> does not conceal the modal dialog.
      setRevealedSecret({
        title: t("collaborators.secret.titleAdded", {
          name: res.collaborator.name,
        }),
        partnerName: res.collaborator.name,
        plaintext: res.plaintext,
        tokenPrefix: res.token.tokenPrefix,
        openChatIdAfterClose: res.collaborator.id,
      });
      void client.refreshCollaborators();
    } catch (err) {
      setCFormError(
        err instanceof Error && err.message
          ? err.message
          : t("collaborators.error.addFailed"),
      );
    } finally {
      setCSubmitting(false);
    }
  }

  async function submitTokenForm(event: React.FormEvent) {
    event.preventDefault();
    if (!tokenModal || tSubmitting) return;
    const trimmedName = tName.trim();
    if (!trimmedName) {
      setTFormError(t("collaborators.error.tokenNameRequired"));
      tokenNameRef.current?.focus();
      return;
    }
    if (tScopes.length === 0) {
      setTFormError(t("collaborators.error.tokenScopeRequired"));
      return;
    }
    setTSubmitting(true);
    setTFormError("");
    try {
      const res = await createApiToken({
        collaboratorId: tokenModal.collaborator?.id ?? null,
        name: trimmedName,
        scopes: tScopes,
        expiresInDays: tExpiryDays,
      });
      setTokens((prev) => [res.token, ...prev]);
      const label = tokenModal.collaborator
        ? t("collaborators.secret.titleMintedForPartner", {
            name: tokenModal.collaborator.name,
          })
        : t("collaborators.secret.titleMintedPersonal");
      setTokenModal(null);
      setCopiedKey("");
      setSecretAdvancedOpen(false);
      setRevealedSecret({
        title: label,
        ...(tokenModal.collaborator
          ? { partnerName: tokenModal.collaborator.name }
          : {}),
        plaintext: res.plaintext,
        tokenPrefix: res.token.tokenPrefix,
      });
    } catch (err) {
      setTFormError(
        err instanceof Error && err.message
          ? err.message
          : t("collaborators.error.createTokenFailed"),
      );
    } finally {
      setTSubmitting(false);
    }
  }

  async function handleRevokeCollaborator(item: CollaboratorView) {
    if (mutatingId) return;
    setMutatingId(item.id);
    setActionError("");
    try {
      const revoked = await revokeCollaborator(item.id);
      setCollaborators((prev) => prev.filter((c) => c.id !== revoked.id));
      setTokens((prev) =>
        prev.map((t) =>
          t.collaboratorId === revoked.id && t.status === "active"
            ? { ...t, status: "revoked", revokedAt: revoked.revokedAt }
            : t,
        ),
      );
      setConfirmRevokeCollabId(null);
      if (effectiveSelectedId === revoked.id) {
        selectPartner(null, "chat");
      }
      void client.refreshCollaborators();
      onNotice?.(t("collaborators.notice.removed", { name: revoked.name }));
    } catch (err) {
      setActionError(
        err instanceof Error && err.message
          ? err.message
          : t("collaborators.error.removeFailed"),
      );
    } finally {
      setMutatingId(null);
    }
  }

  async function handleRevokeToken(item: ApiTokenView) {
    if (mutatingId) return;
    setMutatingId(item.id);
    setActionError("");
    try {
      const revoked = await revokeApiToken(item.id);
      setTokens((prev) => prev.map((t) => (t.id === revoked.id ? revoked : t)));
      setConfirmRevokeTokenId(null);
      onNotice?.(t("collaborators.notice.revoked", { name: revoked.name }));
    } catch (err) {
      setActionError(
        err instanceof Error && err.message
          ? err.message
          : t("collaborators.error.revokeFailed"),
      );
    } finally {
      setMutatingId(null);
    }
  }

  function closeRevealedSecret() {
    const nextChatId = revealedSecret?.openChatIdAfterClose;
    setRevealedSecret(null);
    setSecretAdvancedOpen(false);
    if (nextChatId) {
      selectPartner(nextChatId, "chat");
    }
  }

  const isDesktop =
    typeof window !== "undefined" && Boolean(window.morphzDesktop);
  const remoteOrigin =
    typeof window !== "undefined" && window.location.protocol.startsWith("http")
      ? window.location.origin
      : "";

  const placeholderSnippets = buildConnectionSnippets({
    token: "<YOUR_TOKEN>",
    isDesktop,
    remoteOrigin,
  });
  const revealedSnippets = revealedSecret
    ? buildConnectionSnippets({
        token: revealedSecret.plaintext,
        isDesktop,
        remoteOrigin,
      })
    : null;
  const revealedOnboardingPrompt =
    revealedSecret?.partnerName
      ? buildAgentOnboardingPrompt({
          partnerName: revealedSecret.partnerName,
          token: revealedSecret.plaintext,
          isDesktop,
          remoteOrigin,
        })
      : null;

  const SelectedPartnerIcon = selected?.kind === "agent" ? Bot : UserRound;

  const dialogue = client.boot?.workspace.projects.find(
    (p) => p.kind === "dialogue" && p.ownerPrincipalId === client.boot?.principalId && !p.deletedAt,
  );
  const hud = selected ? (
    <div className="collab-toolbar">
      <div className="collab-toolbar-partner">
        <ChevronRight size={14} className="collab-topbar-sep" aria-hidden="true" />
        <span className="collab-topbar-icon" aria-hidden="true">
          <SelectedPartnerIcon size={15} />
        </span>
        <span className="collab-topbar-name">{selected.name}</span>
        {selected.role && <Badge variant="accent">{selected.role}</Badge>}
        {selected.status === "disabled" && (
          <Badge variant="warning">{t("collaborators.status.paused")}</Badge>
        )}
      </div>
      <div className="collab-toolbar-actions">
        {effectiveTab === "chat" && dialogue && selected.conversationId && (
          <CopyResourceButton resource={{
            kind: "conversation", projectId: dialogue.id, id: selected.conversationId,
          }} />
        )}
        <TabsList aria-label={t("collaborators.toolbar.tabsAria")}>
          <TabsTrigger
            value="chat"
            active={effectiveTab === "chat"}
            onClick={() => {
              if (onOpenConversation && selectedCollaboratorId === undefined) {
                onOpenConversation(selected);
              }
              switchTab("chat");
            }}
          >
            {t("collaborators.toolbar.tabChat")}
          </TabsTrigger>
          <TabsTrigger
            value="tasks"
            active={effectiveTab === "tasks"}
            onClick={() => switchTab("tasks")}
          >
            {t("collaborators.toolbar.tabTasks")}
          </TabsTrigger>
          <TabsTrigger
            value="settings"
            active={effectiveTab === "settings"}
            onClick={() => switchTab("settings")}
          >
            {t("collaborators.toolbar.tabSettings")}
          </TabsTrigger>
        </TabsList>
      </div>
    </div>
  ) : (
    <div className="collab-toolbar">
      <div className="collab-toolbar-summary">
        <span>
          {t(
            activeCollaborators.length === 1
              ? "collaborators.toolbar.partnerCountOne"
              : "collaborators.toolbar.partnerCount",
            { count: activeCollaborators.length },
          )}
        </span>
        {discoverableToolsForOverview.length > 0 && (
          <span className="collab-toolbar-discovery-hint">
            {t(
              discoverableToolsForOverview.length === 1
                ? "collaborators.toolbar.discoverHintOne"
                : "collaborators.toolbar.discoverHint",
              { count: discoverableToolsForOverview.length },
            )}
          </span>
        )}
      </div>
      <div className="collab-toolbar-actions">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => setPatDialogOpen(true)}
        >
          <KeyRound size={13} aria-hidden="true" />
          {t("collaborators.toolbar.personalTokens")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("collaborators.action.refresh")}
          title={t("collaborators.action.refresh")}
          disabled={!client.online || refreshing || loading}
          onClick={() => {
            void fetchAll(true);
            setObservationRev((v) => v + 1);
          }}
        >
          <RefreshCw
            size={14}
            className={refreshing || loading ? "spin" : undefined}
            aria-hidden="true"
          />
        </Button>
        <Button
          type="button"
          variant="primary"
          size="xs"
          disabled={!client.online}
          onClick={openCreateCollaborator}
        >
          <Plus size={14} aria-hidden="true" />
          {t("collaborators.action.addPartner")}
        </Button>
      </div>
    </div>
  );

  const isChatView = Boolean(selected && effectiveTab === "chat");

  return (
    <section
      className="collab-workspace"
      aria-label={t("collaborators.workspace.ariaLabel")}
    >
      {toolbarTarget ? (
        createPortal(hud, toolbarTarget)
      ) : (
        <div className="collab-inline-topbar">{hud}</div>
      )}

      {!isChatView && (loadError || actionError) && (
        <div className="collab-banner-error" role="alert">
          {actionError || loadError}
        </div>
      )}

      {!isChatView && loading && orderedCollaborators.length === 0 ? (
        <div className="collab-center-state" role="status">
          {t("collaborators.workspace.loading")}
        </div>
      ) : !selected ? (
        orderedCollaborators.length === 0 ? (
          <div className="collab-welcome-wrap">
            {installedLocalTools.length > 0 ? (
              <div className="collab-welcome">
                <div className="collab-welcome-head">
                  <span className="collab-welcome-icon" aria-hidden="true">
                    <Sparkles size={20} />
                  </span>
                  <div>
                    <h2>{t("collaborators.welcome.title")}</h2>
                    <p>{t("collaborators.welcome.description")}</p>
                  </div>
                </div>

                <div
                  className="collab-discovery-list"
                  aria-label={t("collaborators.welcome.toolsAria")}
                >
                  {installedLocalTools.map((tool) => {
                    const busy = connectingToolId === tool.id;
                    return (
                      <div key={tool.id} className="collab-discovery-row">
                        <span className="collab-tool-monogram" aria-hidden="true">
                          {toolMonogram(tool.id)}
                        </span>
                        <div className="collab-discovery-meta">
                          <div className="collab-discovery-title">
                            <strong>{tool.name}</strong>
                            <Badge
                              variant={
                                tool.outboundSupported ? "accent" : "outline"
                              }
                            >
                              {tool.outboundCapabilityLabel}
                            </Badge>
                            <span className="collab-discovery-path">
                              <code>{tool.configPath}</code>
                            </span>
                          </div>
                          <p>
                            {tool.description} · {tool.outboundNote}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          disabled={!client.online || Boolean(connectingToolId)}
                          onClick={() => void handleQuickConnectTool(tool)}
                        >
                          <Zap size={13} aria-hidden="true" />
                          {busy
                            ? t("collaborators.welcome.connecting")
                            : t("collaborators.welcome.connect")}
                        </Button>
                      </div>
                    );
                  })}
                </div>

                <div className="collab-welcome-footer">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={!client.online}
                    onClick={openCreateCollaborator}
                  >
                    <Plus size={14} aria-hidden="true" />
                    {t("collaborators.welcome.addManually")}
                  </Button>
                </div>
              </div>
            ) : (
              <EmptyState
                icon={<Bot size={22} aria-hidden="true" />}
                title={t("collaborators.empty.title")}
                description={t("collaborators.empty.description")}
                action={
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={!client.online}
                    onClick={openCreateCollaborator}
                  >
                    <Plus size={14} aria-hidden="true" />
                    {t("collaborators.action.addPartner")}
                  </Button>
                }
              />
            )}
          </div>
        ) : (
          <div className="collab-overview-scroll">
            <div className="collab-overview">
              {connectSuccessBanner && (
                <div className="collab-connect-banner" role="status">
                  <div className="collab-connect-banner-text">
                    <strong>
                      {t("collaborators.banner.connectedTitle", {
                        name: connectSuccessBanner.toolName,
                      })}
                    </strong>
                    <span>
                      {t("collaborators.banner.configWrittenPrefix")}
                      <code>{connectSuccessBanner.configPath}</code>
                      {t("collaborators.banner.configWrittenSuffix", {
                        name: connectSuccessBanner.toolName,
                      })}
                      {connectSuccessBanner.toolName === "Antigravity"
                        ? t("collaborators.banner.antigravitySidecarNote")
                        : ""}
                    </span>
                  </div>
                  <div className="collab-connect-banner-actions">
                    {connectSuccessBanner.toolName === "Antigravity" && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        onClick={() =>
                          void copyValue(
                            "banner-agy-bridge",
                            buildAntigravityBridgeEnablePrompt(),
                            t("collaborators.notice.copiedBridgePrompt"),
                          )
                        }
                      >
                        {copiedKey === "banner-agy-bridge" ? (
                          <>
                            <Check size={13} aria-hidden="true" />
                            {t("collaborators.banner.copiedBridgePrompt")}
                          </>
                        ) : (
                          <>
                            <Copy size={13} aria-hidden="true" />
                            {t("collaborators.banner.copyBridgePrompt")}
                          </>
                        )}
                      </Button>
                    )}
                    {connectSuccessBanner.plaintext && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          void copyValue(
                            "banner-token",
                            connectSuccessBanner.plaintext,
                            t("collaborators.notice.copiedToken"),
                          )
                        }
                      >
                        {copiedKey === "banner-token" ? (
                          <>
                            <Check size={13} aria-hidden="true" />
                            {t("collaborators.action.copied")}
                          </>
                        ) : (
                          <>
                            <Copy size={13} aria-hidden="true" />
                            {t("collaborators.banner.copyToken")}
                          </>
                        )}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setConnectSuccessBanner(null)}
                    >
                      {t("collaborators.banner.dismiss")}
                    </Button>
                  </div>
                </div>
              )}

              <section
                className="collab-overview-section"
                aria-label={t("collaborators.overview.partners")}
              >
                <div className="collab-overview-head">
                  <h2>{t("collaborators.overview.partners")}</h2>
                </div>
                <div className="collab-partner-grid">
                  {orderedCollaborators.map((collab) => {
                    const Icon = collab.kind === "agent" ? Bot : UserRound;
                    const boundTools =
                      configuredToolsByCollabId.get(collab.id) ?? [];
                    const latestUse =
                      latestActivityByCollabId.get(collab.id) ?? null;
                    const liveOnline =
                      collab.status === "active" &&
                      (boundTools.length > 0 || latestUse !== null);
                    const statusText =
                      collab.status === "disabled"
                        ? t("collaborators.status.paused")
                        : boundTools.length > 0
                          ? t("collaborators.status.connected")
                          : formatRelativeOrTime(latestUse, locale);
                    return (
                      <Button
                        key={collab.id}
                        type="button"
                        variant="ghost"
                        className="collab-partner-card h-auto w-full flex-col items-start justify-start whitespace-normal text-left"
                        onClick={() => selectPartner(collab.id, "chat")}
                      >
                        <div className="collab-partner-card-top">
                          <span
                            className="collab-partner-card-icon"
                            aria-hidden="true"
                          >
                            {boundTools.length > 0 ? (
                              <span className="collab-partner-card-monogram">
                                {toolMonogram(boundTools[0]!.id)}
                              </span>
                            ) : (
                              <Icon size={16} />
                            )}
                          </span>
                          <div className="collab-partner-card-title">
                            <strong>{collab.name}</strong>
                            {collab.role && (
                              <Badge variant="default">{collab.role}</Badge>
                            )}
                          </div>
                        </div>
                        <p className="collab-partner-card-summary">
                          {summarizeCollaboratorAccess(collab)}
                        </p>
                        <div className="collab-partner-card-meta">
                          <span className="collab-partner-card-status">
                            <span
                              className="collab-status-dot"
                              data-state={
                                collab.status === "active"
                                  ? liveOnline
                                    ? "live"
                                    : "idle"
                                  : "off"
                              }
                              aria-hidden="true"
                            />
                            <span>{statusText}</span>
                          </span>
                          <span className="collab-partner-card-cta">
                            {t("collaborators.overview.openChat")}
                          </span>
                        </div>
                      </Button>
                    );
                  })}
                </div>
              </section>

              {discoverableToolsForOverview.length > 0 && (
                <section
                  className="collab-overview-section"
                  aria-label={t("collaborators.overview.discovery")}
                >
                  <div className="collab-overview-head">
                    <h2>{t("collaborators.overview.discovery")}</h2>
                  </div>
                  <div className="collab-discovery-list">
                    {discoverableToolsForOverview.map((tool) => {
                      const sameNamePartner =
                        activeCollabByName.get(tool.name.trim().toLowerCase()) ??
                        null;
                      const busy = connectingToolId === tool.id;
                      return (
                        <div key={tool.id} className="collab-discovery-row">
                          <span
                            className="collab-tool-monogram"
                            aria-hidden="true"
                          >
                            {toolMonogram(tool.id)}
                          </span>
                          <div className="collab-discovery-meta">
                            <div className="collab-discovery-title">
                              <strong>{tool.name}</strong>
                              <Badge
                                variant={
                                  tool.outboundSupported ? "accent" : "outline"
                                }
                              >
                                {tool.outboundCapabilityLabel}
                              </Badge>
                              <span className="collab-discovery-path">
                                <code>{tool.configPath}</code>
                              </span>
                            </div>
                            <p>
                              {tool.description} · {tool.outboundNote}
                            </p>
                          </div>
                          {sameNamePartner ? (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={
                                !client.online || Boolean(connectingToolId)
                              }
                              onClick={() =>
                                void handleBindToolToCollaborator(
                                  tool,
                                  sameNamePartner,
                                  true,
                                )
                              }
                            >
                              {busy
                                ? t("collaborators.overview.syncing")
                                : t("collaborators.overview.syncConfig")}
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              variant="primary"
                              size="sm"
                              disabled={
                                !client.online || Boolean(connectingToolId)
                              }
                              onClick={() => void handleQuickConnectTool(tool)}
                            >
                              <Zap size={13} aria-hidden="true" />
                              {busy
                                ? t("collaborators.welcome.connecting")
                                : t("collaborators.welcome.connect")}
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
          </div>
        )
      ) : effectiveTab === "tasks" ? (
        <div className="collab-single-scroll">
          <div className="collab-single-canvas">
            <section
              className="collab-block"
              aria-label={t("collaborators.tasks.heading")}
            >
              <div className="collab-block-head">
                <h3>
                  {t("collaborators.tasks.heading")}
                  {tasks.length > 0 ? ` · ${tasks.length}` : ""}
                </h3>
                <div className="collab-block-head-actions">
                  {selected.status === "active" && inboxProjectId && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        setAssignOpen((v) => !v);
                        if (!assignOpen) {
                          setTimeout(() => assignInputRef.current?.focus(), 0);
                        }
                      }}
                    >
                      <Plus size={13} aria-hidden="true" />
                      {t("collaborators.tasks.newAssign")}
                    </Button>
                  )}
                  {onOpenTasks && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={onOpenTasks}
                    >
                      {t("collaborators.tasks.viewAll")}
                    </Button>
                  )}
                </div>
              </div>

              {assignOpen && (
                <form
                  className="collab-task-quick"
                  onSubmit={(e) => void handleQuickAssignTask(e)}
                >
                  <Input
                    ref={assignInputRef}
                    placeholder={t("collaborators.tasks.assignPlaceholder", {
                      name: selected.name,
                    })}
                    maxLength={180}
                    value={assignTitle}
                    onChange={(e) => setAssignTitle(e.target.value)}
                  />
                  {(() => {
                    const quickAssignProjects = activeProjects.filter((p) =>
                      isCollaboratorAssignableToProject(selected, p),
                    );
                    if (quickAssignProjects.length === 0) return null;
                    return (
                      <Select
                        aria-label={t("collaborators.tasks.projectAria")}
                        className="collab-task-quick-project"
                        value={assignProjectId}
                        onChange={(e) => setAssignProjectId(e.target.value)}
                      >
                        <option value={inboxProjectId}>
                          {t("collaborators.tasks.unfiled")}
                        </option>
                        {quickAssignProjects.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.title}
                          </option>
                        ))}
                      </Select>
                    );
                  })()}
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    disabled={!assignTitle.trim() || assigning}
                  >
                    {assigning
                      ? t("collaborators.tasks.assigning")
                      : t("collaborators.tasks.assign")}
                  </Button>
                </form>
              )}

              {tasksLoading ? (
                <p className="collab-muted-note">
                  {t("collaborators.tasks.loading")}
                </p>
              ) : tasks.length === 0 ? (
                <div className="collab-quiet-empty">
                  <span>
                    {t("collaborators.tasks.empty", { name: selected.name })}
                  </span>
                  {selected.status === "active" &&
                    inboxProjectId &&
                    !assignOpen && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        onClick={() => {
                          setAssignOpen(true);
                          setTimeout(() => assignInputRef.current?.focus(), 0);
                        }}
                      >
                        {t("collaborators.tasks.assignAction")}
                      </Button>
                    )}
                </div>
              ) : (
                <div className="collab-task-list">
                  {tasks.map((task) => {
                    const projTitle =
                      task.projectId === inboxProjectId
                        ? t("collaborators.tasks.unfiled")
                        : (projectTitleById.get(task.projectId) ??
                          t("collaborators.tasks.projectFallback"));
                    const statusText =
                      task.delivery === "ready"
                        ? t("collaborators.taskStatus.awaitingReview")
                        : (executionStatusLabels[task.execution] ??
                          task.execution);
                    return (
                      <Button
                        key={task.id}
                        type="button"
                        variant="ghost"
                        className="collab-task-row h-auto w-full justify-between whitespace-normal text-left"
                        onClick={() =>
                          onOpenTask ? onOpenTask(task.id) : onOpenTasks?.()
                        }
                      >
                        <span className="collab-task-row-main">
                          <span
                            className="collab-task-dot"
                            data-delivery={task.delivery}
                            data-execution={task.execution}
                            aria-hidden="true"
                          />
                          <span className="collab-task-title">
                            {task.title}
                          </span>
                        </span>
                        <span className="collab-task-row-meta">
                          <Badge
                            variant={
                              task.delivery === "ready"
                                ? "warning"
                                : task.execution === "completed"
                                  ? "success"
                                  : "default"
                            }
                          >
                            {statusText}
                          </Badge>
                          <span className="collab-task-space">{projTitle}</span>
                        </span>
                      </Button>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </div>
      ) : effectiveTab === "settings" ? (
        <div className="collab-single-scroll">
          <div className="collab-single-canvas">
            {connectSuccessBanner &&
              connectSuccessBanner.collaboratorId === selected.id && (
                <div className="collab-connect-banner" role="status">
                  <div className="collab-connect-banner-text">
                    <strong>
                      {t("collaborators.banner.connectedTitle", {
                        name: connectSuccessBanner.toolName,
                      })}
                    </strong>
                    <span>
                      {t("collaborators.banner.configWrittenPrefix")}
                      <code>{connectSuccessBanner.configPath}</code>
                      {t("collaborators.banner.configWrittenSuffix", {
                        name: connectSuccessBanner.toolName,
                      })}
                      {connectSuccessBanner.toolName === "Antigravity"
                        ? t("collaborators.banner.antigravitySidecarNote")
                        : ""}
                    </span>
                  </div>
                  <div className="collab-connect-banner-actions">
                    {connectSuccessBanner.toolName === "Antigravity" && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        onClick={() =>
                          void copyValue(
                            "banner-agy-bridge",
                            buildAntigravityBridgeEnablePrompt(),
                            t("collaborators.notice.copiedBridgePrompt"),
                          )
                        }
                      >
                        {copiedKey === "banner-agy-bridge" ? (
                          <>
                            <Check size={13} aria-hidden="true" />
                            {t("collaborators.banner.copiedBridgePrompt")}
                          </>
                        ) : (
                          <>
                            <Copy size={13} aria-hidden="true" />
                            {t("collaborators.banner.copyBridgePrompt")}
                          </>
                        )}
                      </Button>
                    )}
                    {connectSuccessBanner.plaintext && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          void copyValue(
                            "banner-token",
                            connectSuccessBanner.plaintext,
                            t("collaborators.notice.copiedToken"),
                          )
                        }
                      >
                        {copiedKey === "banner-token" ? (
                          <>
                            <Check size={13} aria-hidden="true" />
                            {t("collaborators.action.copied")}
                          </>
                        ) : (
                          <>
                            <Copy size={13} aria-hidden="true" />
                            {t("collaborators.banner.copyToken")}
                          </>
                        )}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setConnectSuccessBanner(null)}
                    >
                      {t("collaborators.banner.dismiss")}
                    </Button>
                  </div>
                </div>
              )}

            <form
              className="collab-workbench-panel"
              onSubmit={(e) => void saveInlineEdits(e)}
              noValidate
            >
              <section
                className="collab-block"
                aria-label={t("collaborators.settings.presets")}
              >
                <div className="collab-block-head">
                  <h3>{t("collaborators.settings.presets")}</h3>
                  {editDirty && selected.status !== "revoked" && (
                    <div className="collab-save-actions">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={savingEdit}
                        onClick={() => hydrateDraft(selected)}
                      >
                        {t("collaborators.action.reset")}
                      </Button>
                      <Button
                        type="submit"
                        variant="primary"
                        size="xs"
                        disabled={!client.online || savingEdit}
                      >
                        {savingEdit
                          ? t("collaborators.action.saving")
                          : t("collaborators.action.save")}
                      </Button>
                    </div>
                  )}
                </div>

                <div
                  className="collab-preset-grid"
                  role="radiogroup"
                  aria-label={t("collaborators.settings.presets")}
                >
                  {collaboratorPresets.map((preset) => {
                    const isCurrent = currentPreset === preset.id;
                    return (
                      <Button
                        key={preset.id}
                        type="button"
                        variant="ghost"
                        disabled={selected.status === "revoked" || savingEdit}
                        aria-pressed={isCurrent}
                        data-selected={isCurrent ? "true" : undefined}
                        className="collab-preset-card h-auto w-full flex-col items-start justify-start whitespace-normal text-left"
                        onClick={() => void applyEditPreset(preset.id)}
                      >
                        <div className="collab-preset-card-top">
                          <strong>{preset.title}</strong>
                          {preset.badge && (
                            <Badge variant="accent">{preset.badge}</Badge>
                          )}
                          {isCurrent && (
                            <Check
                              size={14}
                              className="collab-preset-check"
                              aria-hidden="true"
                            />
                          )}
                        </div>
                        <p>{preset.description}</p>
                      </Button>
                    );
                  })}
                </div>

                {editProjectAccess === "selected" && (
                  <FieldGroup
                    aria-label={t("collaborators.settings.allowedProjects")}
                  >
                    <span>{t("collaborators.settings.allowedProjects")}</span>
                    {activeProjects.length === 0 ? (
                      <p className="collab-muted-note">
                        {t("collaborators.settings.noProjectsForEdit")}
                      </p>
                    ) : (
                      <div className="collab-check-grid">
                        {activeProjects.map((proj) => {
                          const checked = editProjectIds.includes(proj.id);
                          return (
                            <label key={proj.id} className="collab-check-item">
                              <Checkbox
                                checked={checked}
                                disabled={selected.status === "revoked"}
                                onChange={(e) =>
                                  setEditProjectIds((prev) =>
                                    e.target.checked
                                      ? [...prev, proj.id]
                                      : prev.filter((id) => id !== proj.id),
                                  )
                                }
                              />
                              <span>{proj.title}</span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </FieldGroup>
                )}
              </section>

              <section
                className="collab-block"
                aria-label={t("collaborators.settings.advanced")}
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="collab-collapse-toggle"
                  aria-expanded={advancedEditOpen}
                  onClick={() => setAdvancedEditOpen((v) => !v)}
                >
                  {advancedEditOpen ? (
                    <ChevronDown size={14} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={14} aria-hidden="true" />
                  )}
                  <span>{t("collaborators.settings.advanced")}</span>
                  {currentPreset === "custom" && (
                    <Badge variant="outline">
                      {t("collaborators.settings.customBadge")}
                    </Badge>
                  )}
                </Button>

                {advancedEditOpen && (
                  <div className="collab-advanced-pane">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <Field>
                        <span>{t("collaborators.settings.field.name")}</span>
                        <Input
                          required
                          maxLength={80}
                          disabled={selected.status === "revoked"}
                          value={editName}
                          onChange={(e) => {
                            setEditName(e.target.value);
                            if (editError) setEditError("");
                          }}
                        />
                      </Field>
                      <Field>
                        <span>{t("collaborators.settings.field.role")}</span>
                        <Input
                          maxLength={60}
                          placeholder={t(
                            "collaborators.settings.field.rolePlaceholder",
                          )}
                          disabled={selected.status === "revoked"}
                          value={editRole}
                          onChange={(e) => setEditRole(e.target.value)}
                        />
                      </Field>
                      <Field>
                        <span>
                          {t("collaborators.settings.field.unfiledTask")}
                        </span>
                        <Select
                          disabled={selected.status === "revoked"}
                          value={editUnfiledTask}
                          onChange={(e) =>
                            setEditUnfiledTask(
                              e.target.value as CollaboratorUnfiledTaskAccess,
                            )
                          }
                        >
                          {(
                            Object.keys(
                              unfiledTaskAccessLabels,
                            ) as CollaboratorUnfiledTaskAccess[]
                          ).map((k) => (
                            <option key={k} value={k}>
                              {unfiledTaskAccessLabels[k]}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field>
                        <span>
                          {t("collaborators.settings.field.unfiledDoc")}
                        </span>
                        <Select
                          disabled={selected.status === "revoked"}
                          value={editUnfiledDoc}
                          onChange={(e) =>
                            setEditUnfiledDoc(
                              e.target.value as CollaboratorUnfiledDocAccess,
                            )
                          }
                        >
                          {(
                            Object.keys(
                              unfiledDocAccessLabels,
                            ) as CollaboratorUnfiledDocAccess[]
                          ).map((k) => (
                            <option key={k} value={k}>
                              {unfiledDocAccessLabels[k]}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field>
                        <span>
                          {t("collaborators.settings.field.projectAccess")}
                        </span>
                        <Select
                          disabled={selected.status === "revoked"}
                          value={editProjectAccess}
                          onChange={(e) =>
                            setEditProjectAccess(
                              e.target.value as CollaboratorProjectAccess,
                            )
                          }
                        >
                          {(
                            Object.keys(
                              projectAccessLabels,
                            ) as CollaboratorProjectAccess[]
                          ).map((k) => (
                            <option key={k} value={k}>
                              {projectAccessLabels[k]}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field>
                        <span>
                          {t("collaborators.settings.field.contextSharing")}
                        </span>
                        <Select
                          disabled={selected.status === "revoked"}
                          value={editContextSharing}
                          onChange={(e) =>
                            setEditContextSharing(
                              e.target.value as CollaboratorContextSharing,
                            )
                          }
                        >
                          {(
                            Object.keys(
                              contextSharingLabels,
                            ) as CollaboratorContextSharing[]
                          ).map((k) => (
                            <option key={k} value={k}>
                              {contextSharingLabels[k]}
                            </option>
                          ))}
                        </Select>
                      </Field>
                    </div>

                    <FieldGroup
                      aria-label={t("collaborators.settings.field.scopes")}
                    >
                      <span>{t("collaborators.settings.field.scopes")}</span>
                      <div className="collab-check-grid">
                        {collaboratorScopeSchema.options.map((scope) => {
                          const checked = editScopes.includes(scope);
                          return (
                            <label key={scope} className="collab-check-item">
                              <Checkbox
                                checked={checked}
                                disabled={selected.status === "revoked"}
                                onChange={(e) => {
                                  setEditError("");
                                  setEditScopes((prev) =>
                                    e.target.checked
                                      ? [...prev, scope]
                                      : prev.filter((s) => s !== scope),
                                  );
                                }}
                              />
                              <span>{collaboratorScopeLabels[scope]}</span>
                            </label>
                          );
                        })}
                      </div>
                    </FieldGroup>
                  </div>
                )}

                {editError && <FieldError>{editError}</FieldError>}
              </section>

              {selected.kind === "agent" && (
                <section
                  className="collab-block"
                  aria-label={t("collaborators.settings.outbound")}
                >
                  <div className="collab-block-head">
                    <h3>{t("collaborators.settings.outbound")}</h3>
                    {editDirty && selected.status !== "revoked" && (
                      <div className="collab-save-actions">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={savingEdit}
                          onClick={() => hydrateDraft(selected)}
                        >
                          {t("collaborators.action.reset")}
                        </Button>
                        <Button
                          type="submit"
                          variant="primary"
                          size="xs"
                          disabled={!client.online || savingEdit}
                        >
                          {savingEdit
                            ? t("collaborators.action.saving")
                            : t("collaborators.action.save")}
                        </Button>
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Field>
                      <span>
                        {t("collaborators.settings.outbound.driver")}
                      </span>
                      <Select
                        disabled={selected.status === "revoked"}
                        value={editOutboundDriver ?? ""}
                        onChange={(e) =>
                          setEditOutboundDriver(
                            e.target.value
                              ? (e.target.value as CollaboratorOutboundDriver)
                              : null,
                          )
                        }
                      >
                        {outboundDriverOptions.map((opt) => (
                          <option key={opt.value || "none"} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </Select>
                    </Field>

                    <Field>
                      <span>
                        {t("collaborators.settings.outbound.permissionPolicy")}
                      </span>
                      <Select
                        disabled={
                          selected.status === "revoked" || !editOutboundDriver
                        }
                        value={editOutboundPermissionPolicy}
                        onChange={(e) =>
                          setEditOutboundPermissionPolicy(
                            e.target
                              .value as CollaboratorOutboundPermissionPolicy,
                          )
                        }
                      >
                        {outboundPermissionPolicyOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  </div>

                  <Field>
                    <span>
                      {t("collaborators.settings.outbound.defaultCwd")}
                    </span>
                    <Input
                      maxLength={1000}
                      placeholder={t(
                        "collaborators.settings.outbound.defaultCwdPlaceholder",
                      )}
                      disabled={
                        selected.status === "revoked" || !editOutboundDriver
                      }
                      value={editOutboundDefaultCwd}
                      onChange={(e) => setEditOutboundDefaultCwd(e.target.value)}
                    />
                  </Field>

                  <div className="collab-check-grid">
                    <label className="collab-check-item">
                      <Checkbox
                        checked={editOutboundEnabled}
                        disabled={
                          selected.status === "revoked" || !editOutboundDriver
                        }
                        onChange={(e) =>
                          setEditOutboundEnabled(e.target.checked)
                        }
                      />
                      <span>
                        {t("collaborators.settings.outbound.enable")}
                      </span>
                    </label>
                    <label className="collab-check-item">
                      <Checkbox
                        checked={editOutboundAllowBackground}
                        disabled={
                          selected.status === "revoked" || !editOutboundDriver
                        }
                        onChange={(e) =>
                          setEditOutboundAllowBackground(e.target.checked)
                        }
                      />
                      <span>
                        {t("collaborators.settings.outbound.allowBackground")}
                      </span>
                    </label>
                    <label className="collab-check-item">
                      <Checkbox
                        checked={editOutboundWakeupOnComplete}
                        disabled={
                          selected.status === "revoked" ||
                          !editOutboundDriver ||
                          !editOutboundEnabled
                        }
                        onChange={(e) =>
                          setEditOutboundWakeupOnComplete(e.target.checked)
                        }
                      />
                      <span>
                        {t("collaborators.settings.outbound.wakeupOnComplete")}
                      </span>
                    </label>
                  </div>
                  {editOutboundDriver === "agy" && (
                    <div className="collab-connect-banner-actions">
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        onClick={() =>
                          void copyValue(
                            "settings-agy-bridge",
                            buildAntigravityBridgeEnablePrompt(),
                            t("collaborators.notice.copiedBridgePrompt"),
                          )
                        }
                      >
                        {copiedKey === "settings-agy-bridge" ? (
                          <>
                            <Check size={13} aria-hidden="true" />
                            {t("collaborators.banner.copiedBridgePrompt")}
                          </>
                        ) : (
                          <>
                            <Copy size={13} aria-hidden="true" />
                            {t("collaborators.chat.bridge.copyPrompt")}
                          </>
                        )}
                      </Button>
                    </div>
                  )}
                </section>
              )}
            </form>

            {selectedMatchingLocalTools.length > 0 && selected.status === "active" && (
              <section
                className="collab-block"
                aria-label={t("collaborators.settings.localTools")}
              >
                <div className="collab-block-head">
                  <h3>{t("collaborators.settings.localTools")}</h3>
                  <span className="collab-muted-note">
                    {t("collaborators.settings.localToolsHint")}
                  </span>
                </div>
                <div className="collab-token-list">
                  {selectedMatchingLocalTools.map((tool) => {
                    const boundHere = selectedConnectedTools.some(
                      (t) => t.id === tool.id,
                    );
                    const busyConnect = connectingToolId === tool.id;
                    const busyDisconnect = disconnectingToolId === tool.id;
                    return (
                      <div key={tool.id} className="collab-token-row">
                        <div className="collab-token-info">
                          <div className="collab-token-title-row">
                            <span
                              className="collab-tool-monogram is-sm"
                              aria-hidden="true"
                            >
                              {toolMonogram(tool.id)}
                            </span>
                            <span className="collab-token-name">{tool.name}</span>
                            {boundHere ? (
                              <Badge variant="success">
                                {t("collaborators.status.connected")}
                              </Badge>
                            ) : tool.configured ? (
                              <Badge variant="outline">
                                {t("collaborators.settings.toolBoundOther")}
                              </Badge>
                            ) : (
                              <Badge variant="default">
                                {t("collaborators.settings.toolDisconnected")}
                              </Badge>
                            )}
                          </div>
                          <p className="collab-token-meta">
                            <code>{tool.configPath}</code>
                          </p>
                        </div>
                        <div className="collab-token-actions">
                          <Button
                            type="button"
                            variant={boundHere ? "ghost" : "secondary"}
                            size="xs"
                            disabled={
                              !client.online ||
                              Boolean(connectingToolId) ||
                              busyDisconnect
                            }
                            onClick={() =>
                              void handleBindToolToCollaborator(tool, selected)
                            }
                          >
                            {busyConnect
                              ? t("collaborators.action.connecting")
                              : boundHere
                                ? t("collaborators.settings.toolResync")
                                : t("collaborators.action.connect")}
                          </Button>
                          {tool.configured && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              disabled={busyConnect || busyDisconnect}
                              onClick={() => void handleDisconnectTool(tool)}
                            >
                              <Unplug size={12} aria-hidden="true" />
                              {busyDisconnect
                                ? t("collaborators.settings.toolDisconnecting")
                                : t("collaborators.settings.toolDisconnect")}
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            <section
              className="collab-block"
              aria-label={t("collaborators.settings.tokens")}
            >
              <div className="collab-block-head">
                <h3>
                  {t("collaborators.settings.tokens")}
                  {selectedTokens.length > 0 ? ` · ${selectedTokens.length}` : ""}
                </h3>
                {selected.status === "active" && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={!client.online}
                    onClick={() => openCreateTokenModal(selected)}
                  >
                    <Plus size={13} aria-hidden="true" />
                    {t("collaborators.settings.newToken")}
                  </Button>
                )}
              </div>
              {selectedTokens.length === 0 ? (
                <p className="collab-muted-note">
                  {t("collaborators.settings.noTokens")}
                </p>
              ) : (
                <div className="collab-token-list">
                  {selectedTokens.map((tok) => {
                    const confirming = confirmRevokeTokenId === tok.id;
                    const busy = mutatingId === tok.id;
                    const statusBadge =
                      tok.status === "active"
                        ? ({
                            variant: "success",
                            label: t("collaborators.token.status.active"),
                          } as const)
                        : tok.status === "expired"
                          ? ({
                              variant: "warning",
                              label: t("collaborators.token.status.expired"),
                            } as const)
                          : ({
                              variant: "default",
                              label: t("collaborators.token.status.revoked"),
                            } as const);
                    return (
                      <article key={tok.id} className="collab-token-row">
                        <div className="collab-token-info">
                          <div className="collab-token-title-row">
                            <KeyRound size={14} aria-hidden="true" />
                            <span className="collab-token-name">{tok.name}</span>
                            <Badge variant={statusBadge.variant}>
                              {statusBadge.label}
                            </Badge>
                          </div>
                          <p className="collab-token-meta">
                            <code>{tok.tokenPrefix}…</code> ·{" "}
                            {tok.expiresAt
                              ? t("collaborators.token.expiresAt", {
                                  date: formatExpiryDate(tok.expiresAt, locale),
                                })
                              : t("collaborators.token.neverExpires")}{" "}
                            · {formatRelativeOrTime(tok.lastUsedAt, locale)}
                          </p>
                        </div>
                        {tok.status === "active" && (
                          <div className="collab-token-actions">
                            {confirming ? (
                              <span className="collab-confirm-inline">
                                <Button
                                  type="button"
                                  variant="destructive"
                                  size="xs"
                                  disabled={busy}
                                  onClick={() => void handleRevokeToken(tok)}
                                >
                                  {t("collaborators.token.confirmRevoke")}
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  disabled={busy}
                                  onClick={() => setConfirmRevokeTokenId(null)}
                                >
                                  {t("collaborators.action.cancel")}
                                </Button>
                              </span>
                            ) : (
                              <Button
                                type="button"
                                variant="destructive-ghost"
                                size="xs"
                                disabled={busy}
                                onClick={() => setConfirmRevokeTokenId(tok.id)}
                              >
                                <Trash2 size={13} aria-hidden="true" />
                                {t("collaborators.token.revoke")}
                              </Button>
                            )}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </section>

            <section
              className="collab-block"
              aria-label={t("collaborators.settings.manualSetup")}
            >
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="collab-collapse-toggle"
                aria-expanded={manualSnippetsOpen}
                onClick={() => setManualSnippetsOpen((v) => !v)}
              >
                {manualSnippetsOpen ? (
                  <ChevronDown size={14} aria-hidden="true" />
                ) : (
                  <ChevronRight size={14} aria-hidden="true" />
                )}
                <span>{t("collaborators.settings.manualSetup")}</span>
              </Button>

              {manualSnippetsOpen && (
                <div className="collab-snippet-grid">
                  <div className="collab-secret-box">
                    <div className="collab-secret-box-head">
                      <span>{t("collaborators.snippet.cliLogin")}</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          void copyValue("tpl-cli", placeholderSnippets.cli)
                        }
                      >
                        {copiedKey === "tpl-cli" ? (
                          <>
                            <Check size={13} aria-hidden="true" />
                            {t("collaborators.action.copied")}
                          </>
                        ) : (
                          <>
                            <Copy size={13} aria-hidden="true" />
                            {t("collaborators.action.copy")}
                          </>
                        )}
                      </Button>
                    </div>
                    <pre className="collab-secret-code">
                      {placeholderSnippets.cli}
                    </pre>
                  </div>
                  <div className="collab-secret-box">
                    <div className="collab-secret-box-head">
                      <span>{t("collaborators.snippet.mcpConfig")}</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          void copyValue("tpl-mcp", placeholderSnippets.mcp)
                        }
                      >
                        {copiedKey === "tpl-mcp" ? (
                          <>
                            <Check size={13} aria-hidden="true" />
                            {t("collaborators.action.copied")}
                          </>
                        ) : (
                          <>
                            <Copy size={13} aria-hidden="true" />
                            {t("collaborators.action.copy")}
                          </>
                        )}
                      </Button>
                    </div>
                    <pre className="collab-secret-code">
                      {placeholderSnippets.mcp}
                    </pre>
                  </div>
                </div>
              )}
            </section>

            {selected.status !== "revoked" && (
              <section
                className="collab-block"
                aria-label={t("collaborators.settings.lifecycle")}
              >
                <div className="collab-lifecycle-row">
                  <div>
                    <strong>{t("collaborators.settings.lifecycle")}</strong>
                    <p className="collab-muted-note">
                      {t("collaborators.settings.lifecycleHint")}
                      {selectedLatestActivity
                        ? ` · ${formatRelativeOrTime(selectedLatestActivity, locale)}`
                        : ""}
                    </p>
                  </div>
                  <div className="collab-lifecycle-actions">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={!client.online || mutatingId === selected.id}
                      onClick={() => void toggleCollaboratorStatus(selected)}
                    >
                      {selected.status === "active"
                        ? t("collaborators.settings.pause")
                        : t("collaborators.settings.resume")}
                    </Button>
                    {confirmRevokeCollabId === selected.id ? (
                      <span className="collab-confirm-inline">
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          disabled={
                            !client.online || mutatingId === selected.id
                          }
                          onClick={() => void handleRevokeCollaborator(selected)}
                        >
                          {t("collaborators.settings.confirmRemove")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={mutatingId === selected.id}
                          onClick={() => setConfirmRevokeCollabId(null)}
                        >
                          {t("collaborators.action.cancel")}
                        </Button>
                      </span>
                    ) : (
                      <Button
                        type="button"
                        variant="destructive-ghost"
                        size="sm"
                        disabled={!client.online || mutatingId === selected.id}
                        onClick={() => setConfirmRevokeCollabId(selected.id)}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                        {t("collaborators.settings.removePartner")}
                      </Button>
                    )}
                  </div>
                </div>
              </section>
            )}
          </div>
        </div>
      ) : (
        <CollaboratorConversationView
          key={selected.id}
          client={client}
          collaborator={selected}
          collaborators={collaborators}
          agentName={agentName}
          active={active && effectiveTab === "chat"}
          onOpen={onOpenTask}
          onNotice={onNotice}
          onOpenSettings={() => switchTab("settings")}
        />
      )}

      {/* Manual collaborator creation dialog */}
      {createOpen && (
        <Dialog
          open
          size="lg"
          busy={cSubmitting}
          initialFocus={collabNameRef}
          aria-labelledby={createModalTitleId}
          onClose={() => {
            if (!cSubmitting) setCreateOpen(false);
          }}
        >
          <DialogHeader>
            <DialogTitle id={createModalTitleId}>
              {t("collaborators.action.addPartner")}
            </DialogTitle>
            <DialogClose
              aria-label={t("collaborators.action.closeDialog")}
              disabled={cSubmitting}
              onClick={() => setCreateOpen(false)}
            />
          </DialogHeader>
          <form onSubmit={(e) => void submitCreateCollaborator(e)} noValidate>
            <DialogBody className="collab-dialog-form">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field>
                  <span>{t("collaborators.settings.field.name")}</span>
                  <Input
                    ref={collabNameRef}
                    required
                    maxLength={80}
                    placeholder={t("collaborators.settings.field.namePlaceholder")}
                    value={cName}
                    onChange={(e) => {
                      setCName(e.target.value);
                      if (cFormError) setCFormError("");
                    }}
                  />
                </Field>
                <Field>
                  <span>{t("collaborators.settings.field.role")}</span>
                  <Input
                    maxLength={60}
                    placeholder={t("collaborators.settings.field.rolePlaceholder")}
                    value={cRole}
                    onChange={(e) => setCRole(e.target.value)}
                  />
                </Field>
              </div>

              <FieldGroup aria-label={t("collaborators.settings.presets")}>
                <span>{t("collaborators.settings.presets")}</span>
                <div className="collab-preset-grid is-compact">
                  {collaboratorPresets.map((preset) => {
                    const selectedPreset = createPreset === preset.id;
                    return (
                      <Button
                        key={preset.id}
                        type="button"
                        variant="ghost"
                        aria-pressed={selectedPreset}
                        data-selected={selectedPreset ? "true" : undefined}
                        className="collab-preset-card h-auto w-full flex-col items-start justify-start whitespace-normal text-left"
                        onClick={() => applyCreatePreset(preset.id)}
                      >
                        <div className="collab-preset-card-top">
                          <strong>{preset.title}</strong>
                          {preset.badge && (
                            <Badge variant="accent">{preset.badge}</Badge>
                          )}
                          {selectedPreset && (
                            <Check
                              size={14}
                              className="collab-preset-check"
                              aria-hidden="true"
                            />
                          )}
                        </div>
                        <p>{preset.description}</p>
                      </Button>
                    );
                  })}
                </div>
              </FieldGroup>

              {cProjectAccess === "selected" && (
                <FieldGroup
                  aria-label={t("collaborators.settings.allowedProjects")}
                >
                  <span>{t("collaborators.settings.allowedProjects")}</span>
                  {activeProjects.length === 0 ? (
                    <p className="collab-muted-note">
                      {t("collaborators.settings.noProjects")}
                    </p>
                  ) : (
                    <div className="collab-check-grid">
                      {activeProjects.map((proj) => {
                        const checked = cProjectIds.includes(proj.id);
                        return (
                          <label key={proj.id} className="collab-check-item">
                            <Checkbox
                              checked={checked}
                              onChange={(e) =>
                                setCProjectIds((prev) =>
                                  e.target.checked
                                    ? [...prev, proj.id]
                                    : prev.filter((id) => id !== proj.id),
                                )
                              }
                            />
                            <span>{proj.title}</span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </FieldGroup>
              )}

              <div>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="collab-collapse-toggle"
                  aria-expanded={cAdvancedOpen}
                  onClick={() => setCAdvancedOpen((v) => !v)}
                >
                  {cAdvancedOpen ? (
                    <ChevronDown size={14} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={14} aria-hidden="true" />
                  )}
                  <span>{t("collaborators.settings.advanced")}</span>
                </Button>

                {cAdvancedOpen && (
                  <div className="collab-advanced-pane">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <Field>
                        <span>
                          {t("collaborators.settings.field.unfiledTask")}
                        </span>
                        <Select
                          value={cUnfiledTask}
                          onChange={(e) =>
                            setCUnfiledTask(
                              e.target.value as CollaboratorUnfiledTaskAccess,
                            )
                          }
                        >
                          {(
                            Object.keys(
                              unfiledTaskAccessLabels,
                            ) as CollaboratorUnfiledTaskAccess[]
                          ).map((k) => (
                            <option key={k} value={k}>
                              {unfiledTaskAccessLabels[k]}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field>
                        <span>
                          {t("collaborators.settings.field.unfiledDoc")}
                        </span>
                        <Select
                          value={cUnfiledDoc}
                          onChange={(e) =>
                            setCUnfiledDoc(
                              e.target.value as CollaboratorUnfiledDocAccess,
                            )
                          }
                        >
                          {(
                            Object.keys(
                              unfiledDocAccessLabels,
                            ) as CollaboratorUnfiledDocAccess[]
                          ).map((k) => (
                            <option key={k} value={k}>
                              {unfiledDocAccessLabels[k]}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field>
                        <span>
                          {t("collaborators.settings.field.projectAccess")}
                        </span>
                        <Select
                          value={cProjectAccess}
                          onChange={(e) =>
                            setCProjectAccess(
                              e.target.value as CollaboratorProjectAccess,
                            )
                          }
                        >
                          {(
                            Object.keys(
                              projectAccessLabels,
                            ) as CollaboratorProjectAccess[]
                          ).map((k) => (
                            <option key={k} value={k}>
                              {projectAccessLabels[k]}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field>
                        <span>
                          {t("collaborators.settings.field.contextSharing")}
                        </span>
                        <Select
                          value={cContextSharing}
                          onChange={(e) =>
                            setCContextSharing(
                              e.target.value as CollaboratorContextSharing,
                            )
                          }
                        >
                          {(
                            Object.keys(
                              contextSharingLabels,
                            ) as CollaboratorContextSharing[]
                          ).map((k) => (
                            <option key={k} value={k}>
                              {contextSharingLabels[k]}
                            </option>
                          ))}
                        </Select>
                      </Field>
                    </div>

                    <FieldGroup
                      aria-label={t("collaborators.settings.field.scopes")}
                    >
                      <span>{t("collaborators.settings.field.scopes")}</span>
                      <div className="collab-check-grid">
                        {collaboratorScopeSchema.options.map((scope) => {
                          const checked = cScopes.includes(scope);
                          return (
                            <label key={scope} className="collab-check-item">
                              <Checkbox
                                checked={checked}
                                onChange={(e) => {
                                  setCFormError("");
                                  setCScopes((prev) =>
                                    e.target.checked
                                      ? [...prev, scope]
                                      : prev.filter((s) => s !== scope),
                                  );
                                }}
                              />
                              <span>{collaboratorScopeLabels[scope]}</span>
                            </label>
                          );
                        })}
                      </div>
                    </FieldGroup>

                    <Field>
                      <span>{t("collaborators.dialog.create.expiryLabel")}</span>
                      <Select
                        value={expiryDaysOptionValue(cExpiryDays)}
                        onChange={(e) =>
                          setCExpiryDays(parseExpiryDaysOption(e.target.value))
                        }
                      >
                        <option value="never">
                          {t("collaborators.token.neverExpires")}
                        </option>
                        <option value="30">
                          {t("collaborators.dialog.expiry.days", { count: 30 })}
                        </option>
                        <option value="90">
                          {t("collaborators.dialog.expiry.days", { count: 90 })}
                        </option>
                        <option value="365">
                          {t("collaborators.dialog.expiry.days", { count: 365 })}
                        </option>
                      </Select>
                    </Field>
                  </div>
                )}
              </div>

              {cFormError && <FieldError>{cFormError}</FieldError>}
            </DialogBody>
            <DialogFooter>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={cSubmitting}
                onClick={() => setCreateOpen(false)}
              >
                {t("collaborators.action.cancel")}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={cSubmitting}
              >
                {cSubmitting
                  ? t("collaborators.dialog.create.submitting")
                  : t("collaborators.dialog.create.submit")}
              </Button>
            </DialogFooter>
          </form>
        </Dialog>
      )}

      {/* Owner Personal Token & CLI Dialog */}
      {patDialogOpen && (
        <Dialog
          open
          size="lg"
          aria-labelledby={patModalTitleId}
          onClose={() => setPatDialogOpen(false)}
        >
          <DialogHeader>
            <DialogTitle id={patModalTitleId}>
              {t("collaborators.pat.title")}
            </DialogTitle>
            <DialogClose
              aria-label={t("collaborators.action.closeDialog")}
              onClick={() => setPatDialogOpen(false)}
            />
          </DialogHeader>
          <DialogBody className="collab-dialog-form">
            <DialogDescription>
              {t("collaborators.pat.description")}
            </DialogDescription>

            <div className="collab-block-head">
              <strong>
                {t("collaborators.pat.listHeading")}
                {ownerTokens.length > 0 ? ` · ${ownerTokens.length}` : ""}
              </strong>
              <Button
                type="button"
                variant="primary"
                size="xs"
                disabled={!client.online}
                onClick={() => {
                  setPatDialogOpen(false);
                  openCreateTokenModal(null);
                }}
              >
                <Plus size={13} aria-hidden="true" />
                {t("collaborators.settings.newToken")}
              </Button>
            </div>

            {ownerTokens.length === 0 ? (
              <p className="collab-muted-note">
                {t("collaborators.pat.empty")}
              </p>
            ) : (
              <div className="collab-token-list">
                {ownerTokens.map((tok) => {
                  const confirming = confirmRevokeTokenId === tok.id;
                  const busy = mutatingId === tok.id;
                  const statusBadge =
                    tok.status === "active"
                      ? ({
                          variant: "success",
                          label: t("collaborators.token.status.active"),
                        } as const)
                      : tok.status === "expired"
                        ? ({
                            variant: "warning",
                            label: t("collaborators.token.status.expired"),
                          } as const)
                        : ({
                            variant: "default",
                            label: t("collaborators.token.status.revoked"),
                          } as const);
                  return (
                    <div key={tok.id} className="collab-token-row">
                      <div className="collab-token-info">
                        <div className="collab-token-title-row">
                          <KeyRound size={14} aria-hidden="true" />
                          <span className="collab-token-name">{tok.name}</span>
                          <Badge variant={statusBadge.variant}>
                            {statusBadge.label}
                          </Badge>
                        </div>
                        <p className="collab-token-meta">
                          <code>{tok.tokenPrefix}…</code> ·{" "}
                          {tok.expiresAt
                            ? t("collaborators.token.expiresAt", {
                                date: formatExpiryDate(tok.expiresAt, locale),
                              })
                            : t("collaborators.token.neverExpires")}{" "}
                          · {formatRelativeOrTime(tok.lastUsedAt, locale)}
                        </p>
                      </div>
                      {tok.status === "active" && (
                        <div className="collab-token-actions">
                          {confirming ? (
                            <span className="collab-confirm-inline">
                              <Button
                                type="button"
                                variant="destructive"
                                size="xs"
                                disabled={busy}
                                onClick={() => void handleRevokeToken(tok)}
                              >
                                {t("collaborators.token.confirmRevoke")}
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                disabled={busy}
                                onClick={() => setConfirmRevokeTokenId(null)}
                              >
                                {t("collaborators.action.cancel")}
                              </Button>
                            </span>
                          ) : (
                            <Button
                              type="button"
                              variant="destructive-ghost"
                              size="xs"
                              disabled={busy}
                              onClick={() => setConfirmRevokeTokenId(tok.id)}
                            >
                              <Trash2 size={13} aria-hidden="true" />
                              {t("collaborators.token.revoke")}
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="collab-secret-box">
              <div className="collab-secret-box-head">
                <span>{t("collaborators.snippet.cliLogin")}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => void copyValue("pat-cli", placeholderSnippets.cli)}
                >
                  {copiedKey === "pat-cli" ? (
                    <>
                      <Check size={13} aria-hidden="true" />
                      {t("collaborators.action.copied")}
                    </>
                  ) : (
                    <>
                      <Copy size={13} aria-hidden="true" />
                      {t("collaborators.action.copy")}
                    </>
                  )}
                </Button>
              </div>
              <pre className="collab-secret-code">{placeholderSnippets.cli}</pre>
            </div>
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setPatDialogOpen(false)}
            >
              {t("collaborators.action.close")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}

      {/* Mint token dialog */}
      {tokenModal && (
        <Dialog
          open
          size="md"
          busy={tSubmitting}
          initialFocus={tokenNameRef}
          aria-labelledby={tokenModalTitleId}
          onClose={() => {
            if (!tSubmitting) setTokenModal(null);
          }}
        >
          <DialogHeader>
            <DialogTitle id={tokenModalTitleId}>
              {tokenModal.collaborator
                ? t("collaborators.dialog.token.titleForPartner", {
                    name: tokenModal.collaborator.name,
                  })
                : t("collaborators.dialog.token.titlePersonal")}
            </DialogTitle>
            <DialogClose
              aria-label={t("collaborators.action.closeDialog")}
              disabled={tSubmitting}
              onClick={() => setTokenModal(null)}
            />
          </DialogHeader>
          <form onSubmit={(e) => void submitTokenForm(e)} noValidate>
            <DialogBody className="collab-dialog-form">
              <Field>
                <span>{t("collaborators.settings.field.name")}</span>
                <Input
                  ref={tokenNameRef}
                  required
                  maxLength={80}
                  value={tName}
                  onChange={(e) => {
                    setTName(e.target.value);
                    if (tFormError) setTFormError("");
                  }}
                />
              </Field>
              <Field>
                <span>{t("collaborators.dialog.token.expiryLabel")}</span>
                <Select
                  value={expiryDaysOptionValue(tExpiryDays)}
                  onChange={(e) =>
                    setTExpiryDays(parseExpiryDaysOption(e.target.value))
                  }
                >
                  <option value="never">
                    {t("collaborators.token.neverExpires")}
                  </option>
                  <option value="30">
                    {t("collaborators.dialog.expiry.days", { count: 30 })}
                  </option>
                  <option value="90">
                    {t("collaborators.dialog.expiry.days", { count: 90 })}
                  </option>
                  <option value="365">
                    {t("collaborators.dialog.expiry.days", { count: 365 })}
                  </option>
                </Select>
              </Field>
              <FieldGroup
                aria-label={t("collaborators.dialog.token.scopesLabel")}
              >
                <span>{t("collaborators.dialog.token.scopesLabel")}</span>
                <div className="collab-check-grid">
                  {(tokenModal.collaborator
                    ? collaboratorScopeSchema.options
                    : ownerTokenScopeSchema.options
                  ).map((scope) => {
                    const checked = tScopes.includes(scope);
                    return (
                      <label key={scope} className="collab-check-item">
                        <Checkbox
                          checked={checked}
                          onChange={(e) => {
                            setTFormError("");
                            setTScopes((prev) =>
                              e.target.checked
                                ? [...prev, scope]
                                : prev.filter((s) => s !== scope),
                            );
                          }}
                        />
                        <span>{ownerTokenScopeLabels[scope]}</span>
                      </label>
                    );
                  })}
                </div>
              </FieldGroup>
              {tFormError && <FieldError>{tFormError}</FieldError>}
            </DialogBody>
            <DialogFooter>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={tSubmitting}
                onClick={() => setTokenModal(null)}
              >
                {t("collaborators.action.cancel")}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={tSubmitting}
              >
                {tSubmitting
                  ? t("collaborators.dialog.token.submitting")
                  : t("collaborators.dialog.token.submit")}
              </Button>
            </DialogFooter>
          </form>
        </Dialog>
      )}

      {/* One-time secret reveal modal */}
      {revealedSecret && revealedSnippets && (
        <Dialog
          open
          size="lg"
          aria-labelledby={secretModalTitleId}
          onClose={closeRevealedSecret}
        >
          <DialogHeader>
            <DialogTitle id={secretModalTitleId}>
              {revealedSecret.title}
            </DialogTitle>
            <DialogClose
              aria-label={t("collaborators.action.closeDialog")}
              onClick={closeRevealedSecret}
            />
          </DialogHeader>
          <DialogBody className="collab-dialog-form">
            {revealedSecret.subtitle && (
              <p className="collab-muted-note">{revealedSecret.subtitle}</p>
            )}
            <DialogDescription className="collab-secret-warning">
              <ShieldAlert size={15} aria-hidden="true" />
              <span>{t("collaborators.secret.warning")}</span>
            </DialogDescription>

            {revealedOnboardingPrompt && (
              <div className="collab-secret-box">
                <div className="collab-secret-box-head">
                  <span>{t("collaborators.secret.promptHeading")}</span>
                  <Button
                    type="button"
                    variant="primary"
                    size="xs"
                    onClick={() =>
                      void copyValue(
                        "secret-prompt",
                        revealedOnboardingPrompt,
                        t("collaborators.notice.copiedPrompt"),
                      )
                    }
                  >
                    {copiedKey === "secret-prompt" ? (
                      <>
                        <Check size={13} aria-hidden="true" />
                        {t("collaborators.action.copied")}
                      </>
                    ) : (
                      <>
                        <Copy size={13} aria-hidden="true" />
                        {t("collaborators.secret.copyPrompt")}
                      </>
                    )}
                  </Button>
                </div>
                <pre className="collab-secret-code collab-secret-prompt">
                  {revealedOnboardingPrompt}
                </pre>
              </div>
            )}

            {revealedOnboardingPrompt && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="collab-collapse-toggle"
                aria-expanded={secretAdvancedOpen}
                onClick={() => setSecretAdvancedOpen((v) => !v)}
              >
                {secretAdvancedOpen ? (
                  <ChevronDown size={14} aria-hidden="true" />
                ) : (
                  <ChevronRight size={14} aria-hidden="true" />
                )}
                <span>{t("collaborators.secret.advancedOptions")}</span>
              </Button>
            )}

            {(!revealedOnboardingPrompt || secretAdvancedOpen) && (
              <>
                <div className="collab-secret-box">
                  <div className="collab-secret-box-head">
                    <span>{t("collaborators.settings.tokens")}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        void copyValue("secret-token", revealedSecret.plaintext)
                      }
                    >
                      {copiedKey === "secret-token" ? (
                        <>
                          <Check size={13} aria-hidden="true" />
                          {t("collaborators.action.copied")}
                        </>
                      ) : (
                        <>
                          <Copy size={13} aria-hidden="true" />
                          {t("collaborators.action.copy")}
                        </>
                      )}
                    </Button>
                  </div>
                  <pre className="collab-secret-code">
                    {revealedSecret.plaintext}
                  </pre>
                </div>

                <div className="collab-secret-box">
                  <div className="collab-secret-box-head">
                    <span>{t("collaborators.snippet.cliLogin")}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        void copyValue("secret-cli", revealedSnippets.cli)
                      }
                    >
                      {copiedKey === "secret-cli" ? (
                        <>
                          <Check size={13} aria-hidden="true" />
                          {t("collaborators.action.copied")}
                        </>
                      ) : (
                        <>
                          <Copy size={13} aria-hidden="true" />
                          {t("collaborators.action.copy")}
                        </>
                      )}
                    </Button>
                  </div>
                  <pre className="collab-secret-code">{revealedSnippets.cli}</pre>
                </div>

                <div className="collab-secret-box">
                  <div className="collab-secret-box-head">
                    <span>{t("collaborators.snippet.mcpConfig")}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        void copyValue("secret-mcp", revealedSnippets.mcp)
                      }
                    >
                      {copiedKey === "secret-mcp" ? (
                        <>
                          <Check size={13} aria-hidden="true" />
                          {t("collaborators.action.copied")}
                        </>
                      ) : (
                        <>
                          <Copy size={13} aria-hidden="true" />
                          {t("collaborators.action.copy")}
                        </>
                      )}
                    </Button>
                  </div>
                  <pre className="collab-secret-code">{revealedSnippets.mcp}</pre>
                </div>
              </>
            )}
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={closeRevealedSecret}
            >
              {t("collaborators.action.done")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </section>
  );
}
