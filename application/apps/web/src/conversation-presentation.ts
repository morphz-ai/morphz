import type { ConversationRuntime } from "../../../packages/core/src/conversation.js";
import type { LiveMessage } from "../../../packages/core/src/live-conversation.js";
import { isRuntimeMessageDiagnostic } from "../../../packages/core/src/runtime-message-failure.js";
import { isPhysicalWorkToolMessage } from "./execution-activity.js";
import { t } from "./i18n/index.js";
import { formatElapsedDuration, intlLocale } from "./i18n/format.js";
export { messageSourceSummary } from "../../../packages/core/src/message-source.js";

export const modelActivityLabels = {
  get queued() {
    return t("conversation.activity.queued");
  },
  get streaming() {
    return t("conversation.activity.streaming");
  },
  get reasoning() {
    return t("conversation.activity.reasoning");
  },
  get waiting_final_output() {
    return t("conversation.activity.waitingFinalOutput");
  },
  get streaming_text() {
    return t("conversation.activity.streamingText");
  },
  get generating_tool_call() {
    return t("conversation.activity.generatingToolCall");
  },
  get settling() {
    return t("conversation.activity.settling");
  },
};

export function cognitiveToolWaitingLabel(
  toolName: string | undefined,
): string | null {
  if (toolName === "recall") return t("conversation.waiting.recalling");
  if (toolName === "context_tx")
    return t("conversation.waiting.organizingCognition");
  if (toolName === "morph") return modelActivityLabels.reasoning;
  return null;
}

export function cognitiveToolCollapsedLabel(
  toolName: string | undefined,
): string | null {
  if (toolName === "recall") return t("conversation.collapsed.recalling");
  if (toolName === "context_tx")
    return t("conversation.collapsed.organizingCognition");
  if (toolName === "morph") return t("conversation.collapsed.thinking");
  return null;
}

/** Only actual input-bound receipts may name a stage. Silence is not proof
 * of model reasoning, retrieval, tool execution, or percentage progress. */
export function responseWaitingPresentation(
  delivery: ConversationRuntime["deliveries"][number],
  messages: readonly LiveMessage[],
  connected: boolean,
  stopPending = false,
  activity?: ConversationRuntime["activity"],
) {
  const waiting = (
    label: string,
    animated = connected,
    showElapsed = true,
  ) => ({
    label,
    connected,
    animated,
    showElapsed,
  });
  if (!connected) return waiting(t("conversation.waiting.disconnected"), false);
  if (delivery.cancelRequested || stopPending)
    return waiting(t("conversation.waiting.cancelRequested"));
  const latestRecovery = messages
    .filter(
      (m) =>
        m.inputId === delivery.inputId &&
        m.kind === "progress" &&
        m.providerRecovery,
    )
    .sort((a, b) =>
      b.providerRecovery!.startedAt.localeCompare(
        a.providerRecovery!.startedAt,
      ),
    )[0];
  const recovery =
    latestRecovery?.providerRecovery?.phase === "waiting"
      ? latestRecovery
      : undefined;
  const activeTools = messages
    .filter(
      (m) =>
        m.inputId === delivery.inputId &&
        m.kind === "tool" &&
        ["running", "generating", "pending"].includes(m.tool?.status ?? ""),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const active = activeTools.find(isPhysicalWorkToolMessage) ?? activeTools[0];
  const activeCognitiveLabel = cognitiveToolWaitingLabel(active?.tool?.name);
  const model = messages
    .filter((m) => m.inputId === delivery.inputId && m.modelActivity)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const latest = [active, model]
    .filter((m) => m !== undefined)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const cognitiveGeneratingMatchesModel = Boolean(
    activeCognitiveLabel &&
      active &&
      ["generating", "pending"].includes(active.tool?.status ?? "") &&
      model?.modelActivity === "generating_tool_call" &&
      (!model.threadId ||
        !active.threadId ||
        model.threadId === active.threadId),
  );
  const recoveryLabel =
    recovery?.providerRecovery?.reason === "credentials"
      ? t("conversation.waiting.recoveryCredentials")
      : recovery?.providerRecovery?.reason === "configuration"
        ? t("conversation.waiting.recoveryConfig")
        : recovery?.providerRecovery?.reason === "capacity"
          ? t("conversation.waiting.recoveryCapacity")
          : recovery?.providerRecovery?.reason === "service"
            ? t("conversation.waiting.recoveryService")
            : t("conversation.waiting.recoveryUnavailable");
  // A credential/configuration/allowance repair is not active retrying.
  // Preserve the actual connection state; suppress only the activity clock
  // and animation, using the Runtime's structured cause rather than prose.
  const recoveryPresentation = () =>
    waiting(
      recoveryLabel,
      recovery?.providerRecovery?.reason === "service",
      recovery?.providerRecovery?.reason === "service",
    );
  if (
    recovery &&
    (!latest || latest.createdAt <= recovery.providerRecovery!.startedAt)
  )
    return recoveryPresentation();
  const modelPresentation = () =>
    waiting(modelActivityLabels[model!.modelActivity!]);
  if (cognitiveGeneratingMatchesModel) return waiting(activeCognitiveLabel!);
  if (model && latest === model) return modelPresentation();
  if (activeCognitiveLabel) return waiting(activeCognitiveLabel);
  if (active?.tool?.status === "running") {
    const progress = activity?.available
      ? activity.threads
          .find(
            (thread) =>
              thread.id === active.threadId &&
              thread.inputId === delivery.inputId &&
              thread.rootId === active.rootId &&
              thread.lifecycle === "open" &&
              thread.annotationProtocol === "on",
          )
          ?.summary?.trim()
      : undefined;
    return waiting(
      progress
        ? [...progress].slice(0, 96).join("") +
            ([...progress].length > 96 ? "…" : "")
        : t("conversation.waiting.toolRunning"),
    );
  }
  if (active?.tool?.status === "generating")
    return waiting(t("conversation.waiting.toolGenerating"));
  if (active?.tool?.status === "pending")
    return waiting(t("conversation.waiting.toolPending"));
  if (model) return modelPresentation();
  if (recovery) return recoveryPresentation();
  if (activity?.available) {
    const owned = activity.threads.filter(
      (t) => t.inputId === delivery.inputId && t.lifecycle === "open",
    );
    if (owned.some((t) => t.delegation && t.phase === "running"))
      return waiting(t("conversation.waiting.subagentRunning"));
    if (owned.some((t) => t.delegation || t.waitKinds?.includes("delegation")))
      return waiting(t("conversation.waiting.subagentWaiting"));
  }
  const hasRuntimeExecution =
    messages.some(
      (m) =>
        m.inputId === delivery.inputId &&
        (m.kind === "tool" ||
          Boolean(m.modelActivity) ||
          Boolean(m.providerRecovery)),
    ) ||
    Boolean(
      activity?.available &&
        activity.threads.some(
          (t) => t.inputId === delivery.inputId && t.lifecycle === "open",
        ),
    );
  if (!hasRuntimeExecution) {
    if (delivery.state === "sending")
      return waiting(t("conversation.waiting.sending"));
  }
  return waiting(t("conversation.waiting.reply"));
}

/** Recovery belongs to one accepted input, not another concurrent request.
 * An incomplete pre-failure prefix is readable, but not a finished answer. */
export function responseAnswered(
  messages: readonly LiveMessage[],
  inputId: string,
) {
  const owned = messages.filter((m) => m.inputId === inputId);
  const recoveryAt = owned
    .filter(
      (m) => m.kind === "progress" && m.providerRecovery?.phase === "waiting",
    )
    .map((m) => m.providerRecovery!.startedAt)
    .sort()
    .at(-1);
  return owned.some(
    (m) =>
      !isRuntimeMessageDiagnostic(m) &&
      (m.kind === "reply" || m.kind === "error") &&
      m.text.trim() &&
      (!recoveryAt ||
        m.kind === "error" ||
        (!m.incomplete && m.createdAt > recoveryAt)),
  );
}

export function unsentLocalInputAction({
  delivery,
  localInput,
  hasSubmission,
  configured,
}: Readonly<{
  delivery: ResponseDelivery | undefined;
  localInput: boolean;
  hasSubmission: boolean;
  configured: boolean;
}>): {
  statusLabel: string;
  actionLabel: string | null;
} {
  if (hasSubmission) return { statusLabel: "", actionLabel: null };
  if (!delivery) {
    if (!localInput) return { statusLabel: "", actionLabel: null };
    return {
      statusLabel: t("conversation.unsent.status"),
      actionLabel: configured ? t("conversation.unsent.send") : null,
    };
  }
  const retryable = Boolean(
    (delivery as { retryable?: boolean }).retryable,
  );
  return {
    statusLabel: "",
    actionLabel: configured && retryable ? t("conversation.unsent.retry") : null,
  };
}

export function responseElapsed(createdAt: string, now: number): string | null {
  const start = Date.parse(createdAt);
  if (!Number.isFinite(start) || start > now) return null;
  const seconds = Math.floor((now - start) / 1000);
  return formatElapsedDuration(seconds);
}

type ResponseDelivery = Readonly<
  Pick<
    ConversationRuntime["deliveries"][number],
    "state" | "error" | "supplement"
  >
>;

/** Observable waiting only: callers retain exact input/stream ownership and
 * their cancellation policy. This is neither a reply nor execution evidence. */
export function isPendingResponse({
  configured,
  delivery,
  answered,
  approvalPending,
}: Readonly<{
  configured: boolean;
  delivery: ResponseDelivery | undefined;
  answered: boolean;
  approvalPending: boolean;
}>): boolean {
  return (
    configured &&
    !!delivery &&
    !delivery.supplement &&
    !delivery.error &&
    ["queued", "sending", "running"].includes(delivery.state) &&
    !answered &&
    !approvalPending
  );
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>();
function getDateFormatter() {
  const loc = intlLocale();
  let formatter = dateFormatters.get(loc);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(loc, {
      year: "numeric",
      month: "long",
      day: "numeric",
      weekday: "short",
    });
    dateFormatters.set(loc, formatter);
  }
  return formatter;
}

const CONVERSATION_DATE_CACHE_LIMIT = 512;
const conversationDateCache = new Map<
  string,
  { key: string; label: string } | null
>();

/** Calendar boundaries follow the reader's local time, like message timestamps. */
export function conversationDate(createdAt: string) {
  if (!createdAt) return null;
  const loc = intlLocale();
  const cacheKey = `${loc}\0${createdAt}`;
  if (conversationDateCache.has(cacheKey)) {
    return conversationDateCache.get(cacheKey)!;
  }
  const date = new Date(createdAt);
  const value = !Number.isFinite(date.getTime())
    ? null
    : {
        key: [
          date.getFullYear(),
          String(date.getMonth() + 1).padStart(2, "0"),
          String(date.getDate()).padStart(2, "0"),
        ].join("-"),
        label: getDateFormatter().format(date),
      };
  if (conversationDateCache.size >= CONVERSATION_DATE_CACHE_LIMIT) {
    const oldestKey = conversationDateCache.keys().next().value;
    if (oldestKey !== undefined) conversationDateCache.delete(oldestKey);
  }
  conversationDateCache.set(cacheKey, value);
  return value;
}
