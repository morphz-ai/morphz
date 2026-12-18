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
import type { ConversationRuntime } from "../../../../../packages/core/src/conversation.js";
import type { Workspace } from "../../../../../packages/core/src/model.js";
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
import { copyText } from "../../clipboard-text.js";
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

export function CollaboratorConversationView({
  client,
  collaborator,
  agentName = "Morphz",
  active,
  onOpen,
  onNotice,
  onOpenSettings,
}: {
  client: WorkspaceClient;
  collaborator: CollaboratorView;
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
    collaboratorId: string;
    items: CollaboratorInvocationView[];
  }>({ collaboratorId: collaborator.id, items: [] });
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
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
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
      prev.collaboratorId === collaborator.id
        ? prev
        : { collaboratorId: collaborator.id, items: [] },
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
  }, [collaborator.conversationId, collaborator.id, collaborator.outboundDefaultCwd]);

  const canDirectInvoke = Boolean(
    collaborator.status === "active" &&
      collaborator.outboundEnabled &&
      collaborator.outboundDriver,
  );

  useEffect(() => {
    if (!active || !client.online || !canDirectInvoke) return;
    const controller = new AbortController();
    void getCollaboratorBridgeStatus(collaborator.id, controller.signal)
      .then((status) => {
        if (!controller.signal.aborted) setBridgeStatus(status);
      })
      .catch(() => {
        if (!controller.signal.aborted) setBridgeStatus(null);
      });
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
        label: collaborator.outboundDefaultCwd.split(/[\\/]+/).filter(Boolean).at(-1) ?? collaborator.outboundDefaultCwd,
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
    if (invocationsState.collaboratorId !== collaborator.id) return [];
    return [...invocationsState.items].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
  }, [invocationsState, collaborator.id]);

  const externalSessions = useMemo(() => {
    const base =
      externalSessionsState.collaboratorId === collaborator.id
        ? externalSessionsState.items
        : [];
    const seen = new Set(base.map((s) => s.id));
    const extras: CollaboratorExternalSession[] = [];
    for (let i = currentInvocations.length - 1; i >= 0; i -= 1) {
      const inv = currentInvocations[i];
      const sid = inv?.externalSessionId;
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
      const pending = currentInvocations.find((item) => item.id === pendingInvId);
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
  }, [currentInvocations, externalSessions]);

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
    if (!active || !client.online) return;
    invocationsAbortRef.current?.abort();
    const controller = new AbortController();
    invocationsAbortRef.current = controller;
    const targetId = collaborator.id;
    void listCollaboratorInvocations(targetId, 20, controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        setInvocationsState({ collaboratorId: targetId, items });
      })
      .catch(() => {
        // Non-blocking: inbound dialogue still remains readable.
      });
  }, [active, client.online, collaborator.id]);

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

  const scopedWorkspace = useMemo<Workspace | null>(() => {
    const workspace = client.boot?.workspace;
    if (!workspace) return null;
    const existingActants = workspace.actants ?? [];
    const hasCollaboratorActant = existingActants.some(
      (a) => a.id === collaborator.actantId,
    );
    const actants = hasCollaboratorActant
      ? existingActants
      : [
          ...existingActants,
          {
            id: collaborator.actantId,
            kind: (collaborator.kind === "agent" ? "agent" : "human") as
              | "agent"
              | "human",
            name: collaborator.name,
            principalId: collaborator.principalId,
          },
        ];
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
  }, [
    client.boot?.workspace,
    collaborator.actantId,
    collaborator.kind,
    collaborator.name,
    collaborator.principalId,
    currentHistory,
  ]);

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

  const permissionLabel = (mode: CollaboratorInvocationView["permissionMode"]) =>
    mode === "readonly"
      ? "只读分析"
      : mode === "full-access"
        ? "完全访问"
        : "工作区读写";

  const driverLabel = (driver: CollaboratorInvocationView["driver"]) => {
    switch (driver) {
      case "codex":
        return "Codex";
      case "claude-code":
        return "Claude Code";
      case "agy":
        return "Antigravity";
      case "gemini-cli":
        return "Gemini CLI";
      case "cursor-cli":
        return "Cursor CLI";
      default:
        return driver;
    }
  };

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

  const handleSessionMenuOpenChange = useCallback((isOpen: boolean) => {
    if (isOpen) setSessionsRefreshRev((n) => n + 1);
  }, []);

  const handleSendDirectPrompt = useCallback(async () => {
    const trimmed = promptDraft.trim();
    if (!trimmed || submitting || !client.online || !canDirectInvoke) return;
    if (!selectedCwd) {
      setSubmitError("请先在左下角选择工作目录。");
      return;
    }
    setSubmitting(true);
    setSubmitError("");
    try {
      const created = await invokeCollaborator({
        collaboratorId: collaborator.id,
        prompt: trimmed,
        workingDirectory: selectedCwd,
        permissionMode,
        ...(selectedSessionId ? { resumeSessionId: selectedSessionId } : {}),
      });
      if (!selectedSessionId) {
        pendingAutoAttachInvocationRef.current = created.id;
      }
      setPromptDraft("");
      setInvocationsState((prev) => ({
        collaboratorId: collaborator.id,
        items:
          prev.collaboratorId === collaborator.id
            ? [...prev.items, created]
            : [created],
      }));
    } catch (err) {
      const message =
        err instanceof Error && err.message ? err.message : "发送消息失败。";
      setSubmitError(message);
    } finally {
      setSubmitting(false);
    }
  }, [
    canDirectInvoke,
    client.online,
    collaborator.id,
    permissionMode,
    promptDraft,
    selectedCwd,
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

  const outboundMessages =
    currentInvocations.length > 0 && scopedWorkspace ? (
      <div className="collab-invocations-feed" aria-label="主动调用记录">
        {currentInvocations.map((inv) => (
          <div key={inv.id} className="collab-invocation-pair">
            <article className="message conversation-message human-message collab-invocation-prompt">
              <div className="message-body">
                <p>{inv.prompt}</p>
              </div>
              <div className="collab-invocation-prompt-meta">
                <span>
                  {inv.initiatedByInputId === null
                    ? `我 · ${driverLabel(inv.driver)}`
                    : `${resolvedAgentName} 主动调用 · ${driverLabel(inv.driver)}`}
                </span>
                <Badge variant="outline">
                  {permissionLabel(inv.permissionMode)}
                </Badge>
                {inv.resumedSessionId && (
                  <Badge variant="accent">续聊</Badge>
                )}
                <span className="collab-invocation-cwd" title={inv.cwd}>
                  {formatCwdLeaf(inv.cwd)}
                </span>
              </div>
            </article>

            <article className="message conversation-message agent-reply reply collab-invocation-reply">
              <div className="collab-invocation-speaker">
                <PartnerIcon size={13} aria-hidden="true" />
                <span>{collaborator.name}</span>
                {inv.status === "running" && (
                  <Badge variant="accent">执行中</Badge>
                )}
                {inv.status === "failed" && (
                  <Badge variant="outline">失败</Badge>
                )}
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
                    (inv.status === "cancelled"
                      ? "调用已取消。"
                      : "执行未完成。")}
                </p>
              )}
            </article>
          </div>
        ))}
      </div>
    ) : undefined;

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
                ? `可在下方直接向 ${collaborator.name} 发消息，或等待对方在会话中主动连接。`
                : `${collaborator.name} 接入后发送的消息和 ${resolvedAgentName} 的回复会实时显示在这里。`
            }
          />
        </div>
      ) : (
        <Conversation
          key={collaborator.conversationId}
          unwindowedInputs
          afterMessages={outboundMessages}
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

      {canDirectInvoke ? (
        <div className="collab-direct-composer-dock">
          <form
            className="composer collab-direct-composer"
            aria-label={`向 ${collaborator.name} 发消息`}
            onSubmit={(e) => {
              e.preventDefault();
              void handleSendDirectPrompt();
            }}
          >
            <div className="collab-direct-writing">
              <Textarea
                unstyled
                aria-label={`输入发送给 ${collaborator.name} 的消息`}
                rows={2}
                placeholder={`向 ${collaborator.name} 发消息…`}
                value={promptDraft}
                disabled={!client.online || submitting}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
                onChange={(e) => {
                  setPromptDraft(e.target.value);
                  if (submitError) setSubmitError("");
                }}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    !e.shiftKey &&
                    !isComposingRef.current &&
                    !e.nativeEvent.isComposing
                  ) {
                    e.preventDefault();
                    void handleSendDirectPrompt();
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
              </div>

              <div className="composer-action-trailing">
                <Button
                  unstyled
                  type="submit"
                  className="send"
                  aria-label={submitting ? "正在发送" : "发送消息"}
                  title={!selectedCwd ? "请先选择工作目录" : "发送"}
                  disabled={
                    !client.online ||
                    submitting ||
                    !promptDraft.trim() ||
                    !selectedCwd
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
