import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bot, Loader2, UserRound, X } from "lucide-react";
import type {
  CollaboratorInvocationView,
  CollaboratorView,
} from "../../../../../packages/core/src/collaborators.js";
import type { ConversationRuntime } from "../../../../../packages/core/src/conversation.js";
import type { Workspace } from "../../../../../packages/core/src/model.js";
import type { WorkspaceClient } from "../../client.js";
import {
  cancelCollaboratorInvocation,
  listCollaboratorInvocations,
} from "../../collaborators/collaborator-client.js";
import { mergePlatformHistories } from "../../data/conversation-history.js";
import type { PlatformHistory } from "../../platform-client.js";
import { Conversation, type ExchangePosition } from "../../Conversation.js";
import {
  conversationMessages,
  type ReadReplies,
} from "../../conversation-read.js";
import { SafeMarkdown } from "../../SafeMarkdown.js";
import { useConversationStream } from "../../useConversationStream.js";
import { Badge, Button, EmptyState } from "../../components/ui/index.js";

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
}: {
  client: WorkspaceClient;
  collaborator: CollaboratorView;
  agentName?: string;
  active: boolean;
  onOpen?: (id: string) => void;
  onNotice?: (message: string) => void;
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
  }, [collaborator.conversationId, collaborator.id]);

  const currentInvocations = useMemo(() => {
    if (invocationsState.collaboratorId !== collaborator.id) return [];
    return [...invocationsState.items].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
  }, [invocationsState, collaborator.id]);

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
                  {resolvedAgentName} 主动调用 · {driverLabel(inv.driver)}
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
            description={`${collaborator.name} 接入后发送的消息和 ${resolvedAgentName} 的回复会实时显示在这里。`}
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
    </div>
  );
}
