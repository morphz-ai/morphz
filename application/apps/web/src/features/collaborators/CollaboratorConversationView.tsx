import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Bot,
  ChevronDown,
  Copy,
  Folder,
  Loader2,
  LoaderCircle,
  MessageSquare,
  Plus,
  RefreshCw,
  Shield,
  UserRound,
  X,
} from "lucide-react";
import type {
  CollaboratorBridgeStatus,
  CollaboratorExternalSession,
  CollaboratorInvocationPermissionMode,
  CollaboratorInvocationView,
  CollaboratorView,
} from "../../../../../packages/core/src/collaborators.js";
import { collaboratorsApplication } from "../../../../../packages/core/src/applications.js";
import type { ConversationRuntime } from "../../../../../packages/core/src/conversation.js";
import { morphzAgentAccess, type Workspace } from "../../../../../packages/core/src/model.js";
import type { WorkspaceClient } from "../../client.js";
import {
  cancelCollaboratorInvocation,
  getCollaboratorBridgeStatus,
  invokeCollaborator,
  listCollaboratorInvocations,
  listCollaboratorSessions,
  listCollaboratorWorkspaceDirs,
  type CollaboratorWorkspaceDirOption,
} from "../../collaborators/collaborator-client.js";
import { buildAntigravityBridgeEnablePrompt } from "../../collaborators/collaborator-helpers.js";
import {
  buildExternalPrompt,
  buildMentionCandidates,
  collaboratorDriverLabel,
  detectActiveMentionQuery,
  filterMentionCandidates,
  insertMention,
  parseMentionRouting,
  type MentionCandidate,
} from "../../collaborators/collaborator-mentions.js";
import { copyText } from "../../clipboard-text.js";
import { BrandMark } from "../../BrandMark.js";
import { ComposerOptions, type ComposerOption } from "../../ComposerOptions.js";
import { mergePlatformHistories } from "../../data/conversation-history.js";
import type { PlatformHistory } from "../../platform-client.js";
import { Conversation, type ExchangePosition } from "../../Conversation.js";
import {
  conversationMessages,
  type ReadReplies,
} from "../../conversation-read.js";
import { SafeMarkdown } from "../../SafeMarkdown.js";
import { useConversationStream } from "../../useConversationStream.js";
import {
  Badge,
  Button,
  EmptyState,
  PopoverSurface,
  Textarea,
} from "../../components/ui/index.js";

const EMPTY_SEEN_REPLIES: ReadReplies = {};
const NOOP_READ = () => {};
const NOOP_RETRY = async () => {};

function historiesOverlap(left: PlatformHistory, right: PlatformHistory): boolean {
  const known = new Set<string>([
    ...right.inputs.map((item) => item.id),
    ...right.runtime.messages.map((item) => item.id),
  ]);
  return (
    left.inputs.some((item) => known.has(item.id)) ||
    left.runtime.messages.some((item) => known.has(item.id))
  );
}

function formatInvocationTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function isCollaboratorCallable(collab: CollaboratorView): boolean {
  return Boolean(
    collab.status === "active" &&
      collab.outboundEnabled &&
      collab.outboundDriver,
  );
}

export function CollaboratorConversationView({
  client,
  collaborator,
  collaborators,
  agentName = "Morphz",
  active,
  onOpen,
  onNotice,
  onOpenSettings,
}: {
  client: WorkspaceClient;
  collaborator: CollaboratorView;
  collaborators?: readonly CollaboratorView[];
  agentName?: string;
  active: boolean;
  onOpen?: (id: string) => void;
  onNotice?: (message: string) => void;
  onOpenSettings?: () => void;
}) {
  const dialogueSpaceId = useMemo(
    () =>
      client.boot?.workspace.projects.find(
        (p) =>
          p.kind === "dialogue" &&
          p.ownerPrincipalId === client.boot?.principalId &&
          !p.deletedAt,
      )?.id ?? null,
    [client.boot?.workspace.projects, client.boot?.principalId],
  );

  const [historyState, setHistoryState] = useState<{
    conversationId: string;
    data: PlatformHistory | null;
  }>({ conversationId: collaborator.conversationId, data: null });
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [manualRefreshRev, setManualRefreshRev] = useState(0);
  const [invocationsState, setInvocationsState] = useState<{
    conversationId: string;
    items: CollaboratorInvocationView[];
  }>({ conversationId: collaborator.conversationId, items: [] });
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [bridgeStatus, setBridgeStatus] =
    useState<CollaboratorBridgeStatus | null>(null);
  const [workspaceDirs, setWorkspaceDirs] = useState<
    CollaboratorWorkspaceDirOption[]
  >([]);
  const [selectedCwd, setSelectedCwd] = useState(
    collaborator.outboundDefaultCwd ?? "",
  );
  const [externalSessionsState, setExternalSessionsState] = useState<{
    collaboratorId: string;
    items: CollaboratorExternalSession[];
    loading: boolean;
  }>({ collaboratorId: collaborator.id, items: [], loading: false });
  const [sessionsRefreshRev, setSessionsRefreshRev] = useState(0);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const sessionTouchedRef = useRef(false);
  const pendingAutoAttachInvocationRef = useRef<string | null>(null);
  const [permissionMode, setPermissionMode] = useState<
    "inherit" | CollaboratorInvocationPermissionMode
  >("inherit");
  const [promptDraft, setPromptDraft] = useState("");
  const [caretPos, setCaretPos] = useState(0);
  const [dismissedMentionStart, setDismissedMentionStart] = useState<number | null>(
    null,
  );
  const [mentionActiveIndex, setMentionActiveIndex] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isComposingRef = useRef(false);
  const positionsRef = useRef<Map<string, ExchangePosition>>(new Map());
  const headAbortRef = useRef<AbortController | null>(null);
  const earlierAbortRef = useRef<AbortController | null>(null);
  const invocationsAbortRef = useRef<AbortController | null>(null);

  const invalidationRev =
    (client.domainChangeRevisions?.platform ??
      client.workspaceChangeRevision ??
      0) + (client.domainChangeRevisions?.runtime ?? 0);

  const currentHistory =
    historyState.conversationId === collaborator.conversationId
      ? historyState.data
      : null;

  useEffect(() => {
    positionsRef.current.clear();
    earlierAbortRef.current?.abort();
    invocationsAbortRef.current?.abort();
    setLoadError("");
    setHistoryState((prev) =>
      prev.conversationId === collaborator.conversationId
        ? prev
        : { conversationId: collaborator.conversationId, data: null },
    );
    setInvocationsState((prev) =>
      prev.conversationId === collaborator.conversationId
        ? prev
        : { conversationId: collaborator.conversationId, items: [] },
    );
    setExternalSessionsState((prev) =>
      prev.collaboratorId === collaborator.id
        ? prev
        : { collaboratorId: collaborator.id, items: [], loading: false },
    );
    sessionTouchedRef.current = false;
    pendingAutoAttachInvocationRef.current = null;
    setSelectedSessionId(null);
    setBridgeStatus(null);
    setSelectedCwd(collaborator.outboundDefaultCwd ?? "");
    setPermissionMode("inherit");
    setSubmitError("");
    setDismissedMentionStart(null);
    setMentionActiveIndex(0);
  }, [collaborator.conversationId, collaborator.id, collaborator.outboundDefaultCwd]);

  const canDirectInvoke = isCollaboratorCallable(collaborator);
  const anyCallableCollaborator = useMemo(
    () =>
      canDirectInvoke ||
      (collaborators ?? []).some((item) => isCollaboratorCallable(item)),
    [canDirectInvoke, collaborators],
  );

  useEffect(() => {
    if (!active || !client.online || !anyCallableCollaborator) return;
    const controller = new AbortController();
    if (canDirectInvoke) {
      void getCollaboratorBridgeStatus(collaborator.id, controller.signal)
        .then((status) => {
          if (!controller.signal.aborted) setBridgeStatus(status);
        })
        .catch(() => {
          if (!controller.signal.aborted) setBridgeStatus(null);
        });
    } else {
      setBridgeStatus(null);
    }
    void listCollaboratorWorkspaceDirs(controller.signal)
      .then((dirs) => {
        if (controller.signal.aborted) return;
        setWorkspaceDirs(dirs);
      })
      .catch(() => {
        if (!controller.signal.aborted) setWorkspaceDirs([]);
      });
    return () => controller.abort();
  }, [
    active,
    anyCallableCollaborator,
    client.online,
    canDirectInvoke,
    collaborator.id,
    collaborator.outboundDriver,
    invalidationRev,
    manualRefreshRev,
  ]);

  useEffect(() => {
    if (!active || !client.online || !canDirectInvoke) return;
    const controller = new AbortController();
    const targetId = collaborator.id;
    setExternalSessionsState((prev) => ({
      collaboratorId: targetId,
      items: prev.collaboratorId === targetId ? prev.items : [],
      loading: true,
    }));
    void listCollaboratorSessions(
      targetId,
      { cwd: selectedCwd || undefined, limit: 30 },
      controller.signal,
    )
      .then((items) => {
        if (controller.signal.aborted) return;
        setExternalSessionsState({
          collaboratorId: targetId,
          items,
          loading: false,
        });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setExternalSessionsState((prev) => ({
          collaboratorId: targetId,
          items: prev.collaboratorId === targetId ? prev.items : [],
          loading: false,
        }));
      });
    return () => controller.abort();
  }, [
    active,
    client.online,
    canDirectInvoke,
    collaborator.id,
    selectedCwd,
    invalidationRev,
    manualRefreshRev,
    sessionsRefreshRev,
  ]);

  const directoryOptions = useMemo(() => {
    const options: CollaboratorWorkspaceDirOption[] = [];
    const seen = new Set<string>();
    if (collaborator.outboundDefaultCwd) {
      seen.add(collaborator.outboundDefaultCwd);
      options.push({
        path: collaborator.outboundDefaultCwd,
        label:
          collaborator.outboundDefaultCwd.split(/[\\/]+/).filter(Boolean).at(-1) ??
          collaborator.outboundDefaultCwd,
      });
    }
    for (const dir of workspaceDirs) {
      if (seen.has(dir.path)) continue;
      seen.add(dir.path);
      options.push(dir);
    }
    return options;
  }, [collaborator.outboundDefaultCwd, workspaceDirs]);

  useEffect(() => {
    if (directoryOptions.length === 0) return;
    setSelectedCwd((prev) =>
      prev && directoryOptions.some((opt) => opt.path === prev)
        ? prev
        : directoryOptions[0]!.path,
    );
  }, [directoryOptions]);

  const currentInvocations = useMemo(() => {
    if (invocationsState.conversationId !== collaborator.conversationId) {
      return [];
    }
    return [...invocationsState.items].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
  }, [invocationsState, collaborator.conversationId]);

  const externalSessions = useMemo(() => {
    const base =
      externalSessionsState.collaboratorId === collaborator.id
        ? externalSessionsState.items
        : [];
    const seen = new Set(base.map((s) => s.id));
    const extras: CollaboratorExternalSession[] = [];
    for (let i = currentInvocations.length - 1; i >= 0; i -= 1) {
      const inv = currentInvocations[i];
      if (!inv || inv.collaboratorId !== collaborator.id) continue;
      const sid = inv.externalSessionId;
      if (!sid || seen.has(sid)) continue;
      seen.add(sid);
      const firstLine = inv.prompt
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      extras.push({
        id: sid,
        title: (firstLine || sid.slice(0, 8)).slice(0, 120),
        cwd: inv.cwd,
        updatedAt: inv.updatedAt || inv.createdAt,
        source: "invocation",
      });
    }
    return [...base, ...extras];
  }, [externalSessionsState, collaborator.id, currentInvocations]);

  useEffect(() => {
    const pendingInvId = pendingAutoAttachInvocationRef.current;
    if (pendingInvId) {
      const pending = currentInvocations.find(
        (item) => item.id === pendingInvId && item.collaboratorId === collaborator.id,
      );
      if (pending?.externalSessionId) {
        pendingAutoAttachInvocationRef.current = null;
        sessionTouchedRef.current = true;
        setSelectedSessionId(pending.externalSessionId);
        return;
      }
    }
    if (!sessionTouchedRef.current && externalSessions.length > 0) {
      setSelectedSessionId(externalSessions[0]!.id);
    }
  }, [collaborator.id, currentInvocations, externalSessions]);

  const permissionOptions = useMemo(() => {
    const items: Array<{
      value: "inherit" | CollaboratorInvocationPermissionMode;
      label: string;
    }> = [{ value: "inherit", label: "默认权限" }];
    if (collaborator.outboundPermissionPolicy === "readonly") {
      items.push({ value: "readonly", label: "只读分析" });
    } else if (collaborator.outboundPermissionPolicy === "workspace-write") {
      items.push({ value: "readonly", label: "只读分析" });
      items.push({ value: "workspace-write", label: "工作区读写" });
    } else {
      items.push({ value: "readonly", label: "只读分析" });
      items.push({ value: "workspace-write", label: "工作区读写" });
      items.push({ value: "full-access", label: "完全访问" });
    }
    return items;
  }, [collaborator.outboundPermissionPolicy]);

  const hasRunningInvocation = currentInvocations.some(
    (item) => item.status === "running",
  );

  const loadInvocations = useCallback(() => {
    if (!active || !client.online || !collaborator.conversationId) return;
    invocationsAbortRef.current?.abort();
    const controller = new AbortController();
    invocationsAbortRef.current = controller;
    const targetConversationId = collaborator.conversationId;
    void listCollaboratorInvocations(
      { conversationId: targetConversationId, limit: 30 },
      controller.signal,
    )
      .then((items) => {
        if (controller.signal.aborted) return;
        setInvocationsState({ conversationId: targetConversationId, items });
      })
      .catch(() => {
        // Non-blocking: inbound dialogue still remains readable.
      });
  }, [active, client.online, collaborator.conversationId]);

  useEffect(() => {
    if (!active || !client.online) return;
    loadInvocations();
    return () => invocationsAbortRef.current?.abort();
  }, [active, client.online, loadInvocations, invalidationRev, manualRefreshRev]);

  useEffect(() => {
    if (!active || !client.online || !hasRunningInvocation) return;
    const timer = window.setInterval(loadInvocations, 2000);
    return () => window.clearInterval(timer);
  }, [active, client.online, hasRunningInvocation, loadInvocations]);

  const handleCancelInvocation = useCallback(
    async (invocationId: string) => {
      if (cancellingId) return;
      setCancellingId(invocationId);
      try {
        const updated = await cancelCollaboratorInvocation(invocationId);
        setInvocationsState((prev) => ({
          ...prev,
          items: prev.items.map((item) =>
            item.id === updated.id ? updated : item,
          ),
        }));
        onNotice?.("已取消调用");
      } catch (err) {
        onNotice?.(
          err instanceof Error && err.message ? err.message : "取消调用失败",
        );
      } finally {
        setCancellingId(null);
      }
    },
    [cancellingId, onNotice],
  );

  useEffect(() => {
    if (
      !active ||
      !client.online ||
      !dialogueSpaceId ||
      !collaborator.conversationId
    ) {
      return;
    }
    headAbortRef.current?.abort();
    const controller = new AbortController();
    headAbortRef.current = controller;
    const targetConversationId = collaborator.conversationId;
    const isInitialForScope =
      historyState.conversationId !== targetConversationId ||
      historyState.data === null;
    if (isInitialForScope) setLoading(true);

    void client
      .readConversationHistoryPage(
        dialogueSpaceId,
        targetConversationId,
        undefined,
        controller.signal,
      )
      .then((latest) => {
        if (controller.signal.aborted) return;
        setLoadError("");
        setHistoryState((prev) => {
          if (
            prev.conversationId === targetConversationId &&
            prev.data &&
            historiesOverlap(latest, prev.data)
          ) {
            return {
              conversationId: targetConversationId,
              data: mergePlatformHistories(
                latest,
                prev.data,
                prev.data.nextCursor,
              ),
            };
          }
          return { conversationId: targetConversationId, data: latest };
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const message =
          error instanceof Error && error.message
            ? error.message
            : "交流记录读取失败，请稍后重试。";
        setLoadError(message);
      })
      .finally(() => {
        if (controller.signal.aborted) return;
        setLoading(false);
      });

    return () => controller.abort();
  }, [
    active,
    client.online,
    dialogueSpaceId,
    collaborator.conversationId,
    invalidationRev,
    manualRefreshRev,
  ]);

  useEffect(
    () => () => {
      headAbortRef.current?.abort();
      earlierAbortRef.current?.abort();
    },
    [],
  );

  const loadEarlierHistory = useCallback(async () => {
    const cursor = currentHistory?.nextCursor;
    if (!dialogueSpaceId || !cursor || !client.online) return;
    earlierAbortRef.current?.abort();
    const controller = new AbortController();
    earlierAbortRef.current = controller;
    const targetConversationId = collaborator.conversationId;
    const older = await client.readConversationHistoryPage(
      dialogueSpaceId,
      targetConversationId,
      cursor,
      controller.signal,
    );
    if (controller.signal.aborted) return;
    setHistoryState((prev) => {
      if (prev.conversationId !== targetConversationId || !prev.data) {
        return { conversationId: targetConversationId, data: older };
      }
      return {
        conversationId: targetConversationId,
        data: mergePlatformHistories(prev.data, older, older.nextCursor),
      };
    });
  }, [client, collaborator.conversationId, currentHistory?.nextCursor, dialogueSpaceId]);

  const streamEnabled = Boolean(
    active &&
      client.online &&
      dialogueSpaceId &&
      collaborator.conversationId &&
      client.boot?.runtime.configured,
  );
  const stream = useConversationStream(
    dialogueSpaceId ?? "",
    collaborator.conversationId,
    streamEnabled,
  );

  const collaboratorsById = useMemo(() => {
    const map = new Map<string, CollaboratorView>();
    for (const item of collaborators ?? []) {
      map.set(item.id, item);
    }
    map.set(collaborator.id, collaborator);
    return map;
  }, [collaborator, collaborators]);

  const scopedWorkspace = useMemo<Workspace | null>(() => {
    const workspace = client.boot?.workspace;
    if (!workspace) return null;
    const existingActants = workspace.actants ?? [];
    const knownActantIds = new Set(existingActants.map((a) => a.id));
    const extraActants = [...collaboratorsById.values()]
      .filter((item) => !knownActantIds.has(item.actantId))
      .map((item) => ({
        id: item.actantId,
        kind: (item.kind === "agent" ? "agent" : "human") as "agent" | "human",
        name: item.name,
        principalId: item.principalId,
      }));
    const actants =
      extraActants.length > 0
        ? [...existingActants, ...extraActants]
        : existingActants;
    return {
      ...workspace,
      actants,
      inputs: (currentHistory?.inputs ?? []).map((input) => ({
        ...input,
        artifactId: input.artifactId ?? null,
        artifactRevision: input.artifactRevision ?? null,
        selection: input.selection ?? "",
        targetActantId: input.targetActantId,
        status: "recorded" as const,
      })),
    };
  }, [client.boot?.workspace, collaboratorsById, currentHistory]);

  const scopedRuntime = useMemo<ConversationRuntime | null>(() => {
    if (!client.boot) return null;
    const base = client.boot.runtime;
    if (!currentHistory) {
      return {
        ...base,
        deliveries: [],
        messages: [],
      };
    }
    return {
      ...base,
      ...currentHistory.runtime,
    };
  }, [client.boot, currentHistory]);

  const replies = useMemo(() => {
    if (!scopedWorkspace || !scopedRuntime) return [];
    return conversationMessages(
      scopedWorkspace,
      collaborator.conversationId,
      scopedRuntime,
      stream.messages,
      false,
    );
  }, [
    scopedWorkspace,
    scopedRuntime,
    collaborator.conversationId,
    stream.messages,
  ]);

  const hasConversationMessages = Boolean(
    (scopedWorkspace && scopedWorkspace.inputs.length > 0) ||
      replies.length > 0,
  );
  const hasContent = hasConversationMessages || currentInvocations.length > 0;
  const resolvedAgentName = agentName.trim() || "Morphz";
  const PartnerIcon = collaborator.kind === "agent" ? Bot : UserRound;

  const mentionCandidates = useMemo(
    () =>
      buildMentionCandidates({
        agentName: resolvedAgentName,
        currentCollaborator: collaborator,
        collaborators,
      }),
    [collaborator, collaborators, resolvedAgentName],
  );

  const defaultMentionCandidate = useMemo(
    () =>
      mentionCandidates.find(
        (candidate) =>
          candidate.kind === "collaborator" && candidate.id === collaborator.id,
      ) ?? null,
    [collaborator.id, mentionCandidates],
  );

  const activeMention = useMemo(
    () => detectActiveMentionQuery(promptDraft, caretPos, mentionCandidates),
    [caretPos, mentionCandidates, promptDraft],
  );

  const mentionFiltered = useMemo(() => {
    if (!activeMention || dismissedMentionStart === activeMention.start) {
      return [];
    }
    return filterMentionCandidates(mentionCandidates, activeMention.query);
  }, [activeMention, dismissedMentionStart, mentionCandidates]);

  const mentionMenuOpen = Boolean(
    activeMention &&
      dismissedMentionStart !== activeMention.start &&
      mentionFiltered.length > 0,
  );
  const boundedMentionIndex = Math.min(
    mentionActiveIndex,
    Math.max(0, mentionFiltered.length - 1),
  );

  const routingPreview = useMemo(
    () =>
      parseMentionRouting(
        promptDraft,
        mentionCandidates,
        defaultMentionCandidate,
      ),
    [defaultMentionCandidate, mentionCandidates, promptDraft],
  );

  const composerVisible =
    canDirectInvoke ||
    (collaborator.status === "active" && Boolean(dialogueSpaceId));

  const permissionLabel = (mode: CollaboratorInvocationPermissionMode) =>
    mode === "readonly"
      ? "只读分析"
      : mode === "full-access"
        ? "完全访问"
        : "工作区读写";

  const formatCwdLeaf = (cwd: string) => {
    const parts = cwd.split(/[\\/]+/).filter(Boolean);
    return parts.at(-1) ?? cwd;
  };

  const formatSessionTime = (iso: string | null) => {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
    if (diffSec < 60) return "刚刚";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
    return d.toLocaleDateString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
    });
  };

  const selectedSession = useMemo(
    () => externalSessions.find((s) => s.id === selectedSessionId) ?? null,
    [externalSessions, selectedSessionId],
  );
  const selectedSessionLabel = selectedSession ? selectedSession.title : "新建会话";
  const currentDirectoryLabel = useMemo(() => {
    const hit = directoryOptions.find((d) => d.path === selectedCwd);
    if (hit) return formatCwdLeaf(hit.path);
    return selectedCwd ? formatCwdLeaf(selectedCwd) : "工作目录";
  }, [directoryOptions, selectedCwd]);
  const currentPermissionLabel =
    permissionOptions.find((opt) => opt.value === permissionMode)?.label ??
    "默认权限";
  const connectionModeLabel = bridgeStatus
    ? bridgeStatus.mode === "ui-bridge"
      ? "桌面端已桥接"
      : bridgeStatus.mode === "cli-only"
        ? "命令行模式"
        : collaborator.outboundDriver === "agy"
          ? "桌面端未就绪"
          : "未检测到命令行"
    : "正在检查连接";

  const resolveCollaboratorCwd = useCallback(
    (targetId: string) => {
      if (targetId === collaborator.id) {
        return selectedCwd || collaborator.outboundDefaultCwd || "";
      }
      const target = collaboratorsById.get(targetId);
      return target?.outboundDefaultCwd || selectedCwd || directoryOptions[0]?.path || "";
    },
    [
      collaborator.id,
      collaborator.outboundDefaultCwd,
      collaboratorsById,
      directoryOptions,
      selectedCwd,
    ],
  );

  const externalTargets = useMemo(
    () =>
      routingPreview.targets.filter(
        (target): target is Extract<MentionCandidate, { kind: "collaborator" }> =>
          target.kind === "collaborator",
      ),
    [routingPreview.targets],
  );

  const allExternalTargetsHaveCwd = useMemo(
    () => externalTargets.every((target) => Boolean(resolveCollaboratorCwd(target.id))),
    [externalTargets, resolveCollaboratorCwd],
  );

  const handleSessionMenuOpenChange = useCallback((isOpen: boolean) => {
    if (isOpen) setSessionsRefreshRev((n) => n + 1);
  }, []);

  const handleSelectMention = useCallback(
    (candidate: MentionCandidate) => {
      if (!activeMention) return;
      const { nextText, nextCaret } = insertMention(
        promptDraft,
        activeMention,
        candidate.name,
      );
      setPromptDraft(nextText);
      setCaretPos(nextCaret);
      setDismissedMentionStart(null);
      setMentionActiveIndex(0);
      if (submitError) setSubmitError("");
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      });
    },
    [activeMention, promptDraft, submitError],
  );

  const handleForwardMorphzReply = useCallback(
    (replyText: string) => {
      const cleaned = replyText.trim();
      if (!cleaned) return;
      const block = `参考 ${resolvedAgentName} 的意见：\n${cleaned}`;
      setPromptDraft((prev) => {
        const next = prev.trim()
          ? `${prev.trimEnd()}\n\n${block}\n\n`
          : `${block}\n\n`;
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (!el) return;
          el.focus();
          el.setSelectionRange(next.length, next.length);
          setCaretPos(next.length);
        });
        return next;
      });
      setSubmitError("");
      setDismissedMentionStart(null);
      onNotice?.("已填入输入框，确认后即可发送");
    },
    [onNotice, resolvedAgentName],
  );

  const handleSendPrompt = useCallback(async () => {
    const trimmed = promptDraft.trim();
    if (!trimmed || submitting || !client.online) return;

    const { targets } = parseMentionRouting(
      trimmed,
      mentionCandidates,
      defaultMentionCandidate,
    );
    if (targets.length === 0) {
      setSubmitError(
        `当前暂无法直接发消息，可输入 @${resolvedAgentName} 在此对话协作，或前往设置开启主动调用。`,
      );
      return;
    }

    const wantsMorphz = targets.some((target) => target.kind === "morphz");
    if (wantsMorphz && (!dialogueSpaceId || !client.boot?.runtime.configured)) {
      setSubmitError("尚未连接本机智能体运行服务，暂无法 @Morphz。");
      return;
    }

    const missingCwdTarget = targets.find(
      (target) =>
        target.kind === "collaborator" && !resolveCollaboratorCwd(target.id),
    );
    if (missingCwdTarget) {
      setSubmitError(
        missingCwdTarget.id === collaborator.id
          ? "请先在左下角选择工作目录。"
          : `请先在右下角或伙伴设置中为 ${missingCwdTarget.name} 配置工作目录。`,
      );
      return;
    }

    setSubmitting(true);
    setSubmitError("");

    const externalPrompt = buildExternalPrompt(trimmed, mentionCandidates);

    try {
      const results = await Promise.allSettled(
        targets.map(async (target) => {
          if (target.kind === "morphz") {
            await client.execute(
              {
                type: "record-input",
                projectId: dialogueSpaceId!,
                conversationId: collaborator.conversationId,
                artifactId: null,
                artifactRevision: null,
                selection: "",
                body: trimmed,
                application: {
                  id: collaboratorsApplication.id,
                  version: collaboratorsApplication.version,
                  collaboratorId: collaborator.id,
                },
                targetActantId: morphzAgentAccess.actantId,
              },
              true,
              undefined,
              crypto.randomUUID(),
            );
            setManualRefreshRev((n) => n + 1);
            return { kind: "morphz" as const, target };
          }

          const targetCwd = resolveCollaboratorCwd(target.id);
          const isCurrentPartner = target.id === collaborator.id;
          const created = await invokeCollaborator({
            collaboratorId: target.id,
            conversationId: collaborator.conversationId,
            prompt: externalPrompt,
            workingDirectory: targetCwd,
            permissionMode: isCurrentPartner ? permissionMode : "inherit",
            ...(isCurrentPartner && selectedSessionId
              ? { resumeSessionId: selectedSessionId }
              : {}),
          });
          if (isCurrentPartner && !selectedSessionId) {
            pendingAutoAttachInvocationRef.current = created.id;
          }
          setInvocationsState((prev) => ({
            conversationId: collaborator.conversationId,
            items:
              prev.conversationId === collaborator.conversationId
                ? [...prev.items, created]
                : [created],
          }));
          return { kind: "collaborator" as const, target };
        }),
      );

      const failures: string[] = [];
      results.forEach((result, index) => {
        if (result.status === "rejected") {
          const targetName = targets[index]?.name ?? "目标对象";
          const reason =
            result.reason instanceof Error && result.reason.message
              ? result.reason.message
              : "发送失败";
          failures.push(`${targetName}：${reason}`);
        }
      });

      if (failures.length === 0) {
        setPromptDraft("");
        setCaretPos(0);
        setDismissedMentionStart(null);
      } else {
        setSubmitError(failures.join("；"));
      }
    } finally {
      setSubmitting(false);
    }
  }, [
    client,
    collaborator.conversationId,
    collaborator.id,
    defaultMentionCandidate,
    dialogueSpaceId,
    mentionCandidates,
    permissionMode,
    promptDraft,
    resolveCollaboratorCwd,
    resolvedAgentName,
    selectedSessionId,
    submitting,
  ]);

  const sessionMenuOptions = useMemo<ComposerOption[]>(() => {
    const items: ComposerOption[] = [
      {
        id: "__new__",
        label: "新建会话",
        text: "新建会话",
        detail: "开启一段新的独立上下文",
        icon: <Plus size={14} aria-hidden="true" />,
        pressed: selectedSessionId === null,
        onSelect: () => {
          sessionTouchedRef.current = true;
          setSelectedSessionId(null);
        },
      },
    ];
    for (const session of externalSessions) {
      const detailParts = [
        session.cwd ? formatCwdLeaf(session.cwd) : null,
        formatSessionTime(session.updatedAt),
      ].filter(Boolean);
      items.push({
        id: session.id,
        label: session.title,
        text: session.title,
        detail: detailParts.join(" · ") || session.id.slice(0, 8),
        title: [session.title, session.cwd, session.id].filter(Boolean).join("\n"),
        icon: <MessageSquare size={14} aria-hidden="true" />,
        pressed: selectedSessionId === session.id,
        onSelect: () => {
          sessionTouchedRef.current = true;
          setSelectedSessionId(session.id);
        },
      });
    }
    return items;
  }, [externalSessions, selectedSessionId]);

  const directoryMenuOptions = useMemo<ComposerOption[]>(() => {
    if (directoryOptions.length === 0) {
      return [
        {
          id: "__empty_dir__",
          label: "暂无已授权工作目录",
          text: "暂无已授权工作目录",
          detail: "请先在项目或伙伴设置中授权目录",
          icon: <Folder size={14} aria-hidden="true" />,
          disabled: true,
          onSelect: () => {},
        },
      ];
    }
    return directoryOptions.map((dir) => ({
      id: dir.path,
      label: dir.label,
      text: dir.label,
      detail: dir.path,
      title: dir.path,
      icon: <Folder size={14} aria-hidden="true" />,
      pressed: selectedCwd === dir.path,
      onSelect: () => setSelectedCwd(dir.path),
    }));
  }, [directoryOptions, selectedCwd]);

  const permissionMenuOptions = useMemo<ComposerOption[]>(() => {
    const items: ComposerOption[] = permissionOptions.map((opt) => ({
      id: opt.value,
      label: opt.label,
      text: opt.label,
      icon: <Shield size={14} aria-hidden="true" />,
      pressed: permissionMode === opt.value,
      onSelect: () => setPermissionMode(opt.value),
    }));
    if (
      collaborator.outboundDriver === "agy" &&
      bridgeStatus &&
      bridgeStatus.mode !== "ui-bridge"
    ) {
      items.push({
        id: "__copy_bridge_prompt__",
        label: "复制反重力启用提示词",
        text: "复制反重力启用提示词",
        detail: "粘贴给 Antigravity 即可启用桌面端桥接",
        action: true,
        icon: <Copy size={14} aria-hidden="true" />,
        onSelect: () => {
          void copyText(buildAntigravityBridgeEnablePrompt())
            .then(() => {
              onNotice?.(
                "已复制启用提示词，直接粘贴给 Antigravity 即可自动完成配置",
              );
            })
            .catch(() => {
              onNotice?.("复制失败，请前往伙伴设置页重试");
            });
        },
      });
    }
    return items;
  }, [
    bridgeStatus,
    collaborator.outboundDriver,
    onNotice,
    permissionMode,
    permissionOptions,
  ]);

  const invocationTimelineItems = useMemo(() => {
    if (!scopedWorkspace) return [];
    return currentInvocations.map((inv) => {
      const targetCollab = collaboratorsById.get(inv.collaboratorId) ?? collaborator;
      const TargetIcon = targetCollab.kind === "agent" ? Bot : UserRound;
      const driverName = collaboratorDriverLabel(inv.driver);
      const showDriverTag =
        driverName.toLowerCase() !== targetCollab.name.trim().toLowerCase();
      const timeLabel = formatInvocationTime(inv.createdAt);
      const routeText =
        inv.initiatedByInputId === null
          ? `我 → ${targetCollab.name}`
          : `${resolvedAgentName} → ${targetCollab.name}`;

      return {
        id: `inv:${inv.id}`,
        createdAt: inv.createdAt,
        versionKey: `${inv.status}:${inv.updatedAt}:${inv.outputText?.length ?? 0}:${inv.progressText ?? ""}`,
        render: () => (
          <div className="collab-invocation-pair" data-invocation-id={inv.id}>
            <article className="message conversation-message human-message collab-invocation-prompt">
              <div className="message-body">
                <p>{inv.prompt}</p>
              </div>
              <div className="collab-invocation-prompt-meta">
                <span>
                  {routeText}
                  {showDriverTag ? ` · ${driverName}` : ""}
                </span>
                <Badge variant="outline">
                  {permissionLabel(inv.permissionMode)}
                </Badge>
                {inv.resumedSessionId && <Badge variant="accent">续聊</Badge>}
                <span className="collab-invocation-cwd" title={inv.cwd}>
                  {formatCwdLeaf(inv.cwd)}
                </span>
                {timeLabel && <time dateTime={inv.createdAt}>{timeLabel}</time>}
              </div>
            </article>

            <article className="message conversation-message agent-reply reply collab-invocation-reply">
              <div className="collab-invocation-speaker">
                <TargetIcon size={13} aria-hidden="true" />
                <span>{targetCollab.name}</span>
                {inv.status === "running" && <Badge variant="accent">执行中</Badge>}
                {inv.status === "failed" && <Badge variant="outline">失败</Badge>}
                {inv.status === "cancelled" && (
                  <Badge variant="outline">已取消</Badge>
                )}
                {inv.externalSessionId && (
                  <code
                    className="collab-invocation-session"
                    title={inv.externalSessionId}
                  >
                    {inv.externalSessionId.slice(0, 8)}
                  </code>
                )}
              </div>

              {inv.status === "running" ? (
                <div className="collab-invocation-running">
                  <Loader2
                    size={13}
                    className="animate-spin"
                    aria-hidden="true"
                  />
                  <span className="collab-invocation-progress">
                    {inv.progressText || "正在执行中…"}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={cancellingId === inv.id}
                    onClick={() => void handleCancelInvocation(inv.id)}
                  >
                    <X size={12} aria-hidden="true" />
                    {cancellingId === inv.id ? "取消中…" : "取消"}
                  </Button>
                </div>
              ) : inv.status === "completed" ? (
                <div className="reply-content">
                  <SafeMarkdown
                    state={scopedWorkspace}
                    onOpen={(id) => onOpen?.(id)}
                  >
                    {inv.outputText || "已完成，无文本输出。"}
                  </SafeMarkdown>
                </div>
              ) : (
                <p className="collab-invocation-error">
                  {inv.errorMessage ||
                    (inv.status === "cancelled" ? "调用已取消。" : "执行未完成。")}
                </p>
              )}
            </article>
          </div>
        ),
      };
    });
  }, [
    cancellingId,
    collaborator,
    collaboratorsById,
    currentInvocations,
    handleCancelInvocation,
    onOpen,
    resolvedAgentName,
    scopedWorkspace,
  ]);

  const mentionRouteSummary = useMemo(() => {
    if (!routingPreview.explicitMention || routingPreview.targets.length === 0) {
      return null;
    }
    const names = routingPreview.targets.map((target) => target.name);
    return names.length > 1
      ? `同时发给 ${names.join(" · ")}`
      : `发给 ${names[0]}`;
  }, [routingPreview]);

  const placeholderText = canDirectInvoke
    ? `向 ${collaborator.name} 发消息，输入 @ 可呼叫 ${resolvedAgentName} 或其他伙伴…`
    : `输入 @${resolvedAgentName} 或其他伙伴发起协作…`;

  return (
    <div className="collab-conversation-shell">
      {loading && !hasContent ? (
        <div className="collab-center-state" role="status">
          正在读取交流记录…
        </div>
      ) : loadError && !hasContent ? (
        <div className="collab-center-state">
          <div className="collab-conversation-error">
            <p>{loadError}</p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={!client.online}
              onClick={() => setManualRefreshRev((n) => n + 1)}
            >
              重试
            </Button>
          </div>
        </div>
      ) : !hasContent || !scopedWorkspace || !scopedRuntime || !client.boot ? (
        <div className="collab-center-state">
          <EmptyState
            icon={<PartnerIcon size={22} aria-hidden="true" />}
            title="还没有交流记录"
            description={
              canDirectInvoke
                ? `可在下方直接向 ${collaborator.name} 发消息，或输入 @ 呼叫 ${resolvedAgentName} 及其他伙伴协同。`
                : composerVisible
                  ? `输入 @${resolvedAgentName} 可在此与本机智能体协作；前往设置开启主动调用后可直接向 ${collaborator.name} 发消息。`
                  : `${collaborator.name} 接入后发送的消息和 ${resolvedAgentName} 的回复会实时显示在这里。`
            }
          />
        </div>
      ) : (
        <Conversation
          key={collaborator.conversationId}
          unwindowedInputs
          extraItems={invocationTimelineItems}
          showAgentSpeaker
          observationAgentName={resolvedAgentName}
          onForwardReply={canDirectInvoke ? handleForwardMorphzReply : undefined}
          forwardReplyLabel={`转给 ${collaborator.name}`}
          inputs={scopedWorkspace.inputs}
          state={scopedWorkspace}
          runtime={scopedRuntime}
          messages={replies}
          streamConnected={stream.connected}
          seenReplies={EMPTY_SEEN_REPLIES}
          onRead={NOOP_READ}
          conversationId={collaborator.conversationId}
          onRetry={NOOP_RETRY}
          client={client}
          onOpen={(id) => onOpen?.(id)}
          onNotice={onNotice}
          positions={positionsRef.current}
          revealInputId={null}
          hasEarlierHistory={Boolean(currentHistory?.nextCursor)}
          onLoadEarlierHistory={loadEarlierHistory}
        />
      )}

      {composerVisible ? (
        <div className="collab-direct-composer-dock">
          {mentionMenuOpen && (
            <PopoverSurface
              className="collab-mention-popover"
              role="listbox"
              aria-label="选择对话对象"
            >
              {mentionFiltered.map((candidate, index) => {
                const isSelected = index === boundedMentionIndex;
                const CandidateIcon =
                  candidate.kind === "collaborator" &&
                  candidate.collaborator.kind === "human"
                    ? UserRound
                    : Bot;
                return (
                  <button
                    key={`${candidate.kind}:${candidate.id}`}
                    id={`collab-mention-opt-${candidate.id}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className="collab-mention-item"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      handleSelectMention(candidate);
                    }}
                    onMouseEnter={() => setMentionActiveIndex(index)}
                  >
                    <span className="collab-mention-item-icon" aria-hidden="true">
                      {candidate.kind === "morphz" ? (
                        <BrandMark />
                      ) : (
                        <CandidateIcon size={14} />
                      )}
                    </span>
                    <span className="collab-mention-item-label">
                      <span className="collab-mention-item-name">
                        @{candidate.name}
                      </span>
                      <span className="collab-mention-item-sub">
                        {candidate.subtitle}
                      </span>
                    </span>
                  </button>
                );
              })}
            </PopoverSurface>
          )}

          <form
            className="composer collab-direct-composer"
            aria-label={`向 ${collaborator.name} 发消息`}
            onSubmit={(e) => {
              e.preventDefault();
              void handleSendPrompt();
            }}
          >
            {mentionRouteSummary && (
              <div className="collab-mention-route-hint" aria-live="polite">
                <span>{mentionRouteSummary}</span>
              </div>
            )}

            <div className="collab-direct-writing">
              <Textarea
                ref={textareaRef}
                unstyled
                aria-label={`输入发送给 ${collaborator.name} 的消息`}
                aria-expanded={mentionMenuOpen}
                aria-activedescendant={
                  mentionMenuOpen && mentionFiltered[boundedMentionIndex]
                    ? `collab-mention-opt-${mentionFiltered[boundedMentionIndex]!.id}`
                    : undefined
                }
                rows={2}
                placeholder={placeholderText}
                value={promptDraft}
                disabled={!client.online || submitting}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  isComposingRef.current = false;
                  setCaretPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
                }}
                onChange={(e) => {
                  const nextValue = e.target.value;
                  const nextPos = e.target.selectionStart ?? nextValue.length;
                  setPromptDraft(nextValue);
                  setCaretPos(nextPos);
                  setDismissedMentionStart(null);
                  setMentionActiveIndex(0);
                  if (submitError) setSubmitError("");
                }}
                onSelect={(e) => {
                  setCaretPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
                }}
                onClick={(e) => {
                  setCaretPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
                }}
                onKeyUp={(e) => {
                  if (
                    e.key === "ArrowUp" ||
                    e.key === "ArrowDown" ||
                    e.key === "Enter" ||
                    e.key === "Tab" ||
                    e.key === "Escape"
                  ) {
                    return;
                  }
                  setCaretPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
                }}
                onKeyDown={(e) => {
                  if (isComposingRef.current || e.nativeEvent.isComposing) {
                    return;
                  }
                  if (mentionMenuOpen) {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setMentionActiveIndex((prev) =>
                        (prev + 1) % mentionFiltered.length,
                      );
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setMentionActiveIndex((prev) =>
                        (prev - 1 + mentionFiltered.length) %
                        mentionFiltered.length,
                      );
                      return;
                    }
                    if (e.key === "Enter" || e.key === "Tab") {
                      e.preventDefault();
                      const chosen = mentionFiltered[boundedMentionIndex];
                      if (chosen) handleSelectMention(chosen);
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      if (activeMention) {
                        setDismissedMentionStart(activeMention.start);
                      }
                      return;
                    }
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSendPrompt();
                  }
                }}
              />
            </div>

            {submitError && (
              <p className="collab-direct-composer-error" role="alert">
                {submitError}
              </p>
            )}

            <div className="composer-actions composer-action-bar">
              <div className="composer-action-leading">
                {canDirectInvoke ? (
                  <>
                    <ComposerOptions
                      align="start"
                      singleChoice
                      label={`目标会话 · ${selectedSessionLabel}`}
                      menuLabel="选择目标会话"
                      triggerClassName="composer-scope-trigger collab-direct-trigger"
                      menuClassName="composer-target-menu collab-direct-menu"
                      triggerDisabled={submitting}
                      onOpenChange={handleSessionMenuOpenChange}
                      triggerIcon={
                        <>
                          <MessageSquare aria-hidden="true" />
                          <span className="collab-direct-trigger-text">
                            {selectedSessionLabel}
                          </span>
                          <ChevronDown
                            className="collab-direct-trigger-chevron"
                            aria-hidden="true"
                          />
                        </>
                      }
                      header={
                        <div className="collab-direct-menu-head">
                          <span>目标会话</span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label="刷新会话列表"
                            title="刷新会话列表"
                            disabled={externalSessionsState.loading}
                            onClick={() => setSessionsRefreshRev((n) => n + 1)}
                          >
                            <RefreshCw
                              size={12}
                              className={
                                externalSessionsState.loading ? "spin" : undefined
                              }
                              aria-hidden="true"
                            />
                          </Button>
                        </div>
                      }
                      options={sessionMenuOptions}
                    />

                    <ComposerOptions
                      align="start"
                      singleChoice
                      label={`工作目录 · ${currentDirectoryLabel}`}
                      menuLabel="选择工作目录"
                      triggerClassName="composer-scope-trigger collab-direct-trigger"
                      menuClassName="composer-target-menu collab-direct-menu"
                      triggerDisabled={submitting}
                      triggerIcon={
                        <>
                          <Folder aria-hidden="true" />
                          <span className="collab-direct-trigger-text">
                            {currentDirectoryLabel}
                          </span>
                          <ChevronDown
                            className="collab-direct-trigger-chevron"
                            aria-hidden="true"
                          />
                        </>
                      }
                      options={directoryMenuOptions}
                    />

                    <ComposerOptions
                      align="start"
                      singleChoice
                      label={`执行权限 · ${currentPermissionLabel} · ${connectionModeLabel}`}
                      menuLabel="执行权限与连接状态"
                      triggerClassName="composer-scope-trigger collab-direct-trigger"
                      menuClassName="composer-target-menu collab-direct-menu"
                      triggerDisabled={submitting}
                      triggerIcon={
                        <>
                          <Shield aria-hidden="true" />
                          <span className="collab-direct-trigger-text">
                            {currentPermissionLabel}
                          </span>
                          {bridgeStatus && (
                            <span
                              className="collab-connection-dot"
                              data-mode={bridgeStatus.mode}
                              aria-hidden="true"
                            />
                          )}
                          <ChevronDown
                            className="collab-direct-trigger-chevron"
                            aria-hidden="true"
                          />
                        </>
                      }
                      header={
                        <div className="collab-direct-menu-head">
                          <span>执行与连接</span>
                          <span className="collab-direct-menu-status">
                            {connectionModeLabel}
                          </span>
                        </div>
                      }
                      options={permissionMenuOptions}
                    />
                  </>
                ) : (
                  <div className="collab-direct-passive-hint">
                    <span>
                      {collaborator.outboundDriver
                        ? `未开启主动调用 · 可输入 @${resolvedAgentName} 协同`
                        : `仅支持对方连入 · 可输入 @${resolvedAgentName} 协同`}
                    </span>
                    {onOpenSettings && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={onOpenSettings}
                      >
                        前往设置
                      </Button>
                    )}
                  </div>
                )}
              </div>

              <div className="composer-action-trailing">
                <Button
                  unstyled
                  type="submit"
                  className="send"
                  aria-label={submitting ? "正在发送" : "发送消息"}
                  title="发送"
                  disabled={
                    !client.online ||
                    submitting ||
                    !promptDraft.trim() ||
                    routingPreview.targets.length === 0 ||
                    !allExternalTargetsHaveCwd
                  }
                >
                  {submitting ? (
                    <LoaderCircle className="spin" aria-hidden="true" />
                  ) : (
                    <ArrowUp aria-hidden="true" />
                  )}
                </Button>
              </div>
            </div>
          </form>
        </div>
      ) : collaborator.status === "active" ? (
        <div className="collab-direct-composer-hint">
          <span>
            {collaborator.outboundDriver
              ? "已关闭主动调用，暂无法从此对话直接发消息。"
              : "未配置主动调用驱动，当前仅支持对方连入 Morphz。"}
          </span>
          {onOpenSettings && (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={onOpenSettings}
            >
              前往设置开启
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}
