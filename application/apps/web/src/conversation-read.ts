import type {
  ArtifactOutput,
  ConversationRuntime,
} from "../../../packages/core/src/conversation.js";
import type { LiveMessage } from "../../../packages/core/src/live-conversation.js";
import { isRuntimeMessageDiagnostic } from "../../../packages/core/src/runtime-message-failure.js";
import { reconcileConversationPublications } from "../../../packages/core/src/conversation-publications.js";
import { evaluationSourceKey } from "../../../packages/core/src/evaluation-result.js";
import {
  scriptOutputKey,
  type ScriptOutput,
} from "../../../packages/core/src/script-delivery.js";
import {
  inConversation,
  type Workspace,
} from "../../../packages/core/src/model.js";
import type { CognitiveAppObjectLocator } from "../../../packages/core/src/cognitive-app-object-locator.js";
import { cognitiveWorkSurfaceKey } from "./host/work-surface.js";

export type ConversationFocus = {
  artifactId?: string;
  applicationId?: string;
  cognitiveObject?: CognitiveAppObjectLocator;
};
export type ReplyReceipt = { keys: string[]; version: string };
export type ReadReplies = Record<string, string>;

/** Device-only failures have no server history row, but still belong to the
 * same loaded time window. Retain their bytes/retry identity in the outbox;
 * reveal them when upward paging reaches that time, not on every latest page.
 * In-flight/accepted overlays stay until authoritative same-ID confirmation. */
export function windowedConversationInputs(
  inputs: Workspace["inputs"],
  localIds: readonly string[],
  submissions: Readonly<
    Record<string, { state: "sending" | "accepted" | "failed" }>
  >,
  oldestLoadedAt?: string,
) {
  if (!oldestLoadedAt || !localIds.length) return inputs;
  const local = new Set(localIds);
  const boundary = Date.parse(oldestLoadedAt);
  return inputs.filter((input) => {
    const state = submissions[input.id]?.state;
    return (
      !local.has(input.id) ||
      state === "sending" ||
      state === "accepted" ||
      Date.parse(input.createdAt) >= boundary
    );
  });
}

/** The badge and the opened history must describe the same scope. */
export function focusedInputs(
  inputs: Workspace["inputs"],
  outputs: ArtifactOutput[],
  focus: ConversationFocus,
) {
  if (focus.cognitiveObject) {
    const key = cognitiveWorkSurfaceKey({
      kind: "original",
      locator: focus.cognitiveObject,
    });
    return inputs.filter(
      (input) =>
        input.cognitiveObject &&
        cognitiveWorkSurfaceKey({
          kind: "original",
          locator: input.cognitiveObject,
        }) === key,
    );
  }
  if (focus.artifactId) {
    const outputInputIds = new Set(
      outputs
        .filter((output) => output.artifactId === focus.artifactId)
        .map((output) => output.inputId),
    );
    return inputs.filter(
      (i) => i.artifactId === focus.artifactId || outputInputIds.has(i.id),
    );
  }
  if (focus.applicationId)
    return inputs.filter(
      (i) => i.application?.instanceId === focus.applicationId,
    );
  return inputs;
}

type ConversationReadSource = {
  inputs: Workspace["inputs"];
  messages: LiveMessage[];
  outputs: ArtifactOutput[];
  scriptOutputs: ScriptOutput[];
};

/** Both readers use the same input ownership. Their original message-array
 * contracts differ: the badge preserves an unfocused source array, while the
 * history always filters it. Neither policy chooses whether history is open. */
export function projectConversationReadScope({
  inputs: allInputs,
  messages,
  outputs,
  scriptOutputs,
  scope,
}: ConversationReadSource & {
  scope: {
    focus: ConversationFocus;
    messageArray: "preserve-unfocused" | "filter-always";
  };
}) {
  const inputs = focusedInputs(allInputs, outputs, scope.focus);
  const inputIds = new Set(inputs.map((input) => input.id));
  const focused = !!(
    scope.focus.artifactId ||
    scope.focus.applicationId ||
    scope.focus.cognitiveObject
  );
  return {
    inputs,
    messages:
      scope.messageArray === "filter-always" || focused
        ? messages.filter(
            (message) =>
              !focused || (!!message.inputId && inputIds.has(message.inputId)),
          )
        : messages,
    outputs: outputs.filter((output) => inputIds.has(output.inputId)),
    scriptOutputs: scriptOutputs.filter((output) =>
      inputIds.has(output.inputId),
    ),
  };
}

export function conversationMessages(
  state: Workspace,
  conversationId: string,
  runtime: ConversationRuntime,
  live: LiveMessage[],
  sharedDefault: boolean,
) {
  const messages = new Map<string, LiveMessage>();
  for (const m of reconcileConversationPublications([
    ...runtime.messages,
    ...live,
  ]))
    if (
      (!m.commentDiscussion ||
        m.commentDiscussion.publishToConversation === true) &&
      inConversation(state, conversationId, m, sharedDefault)
    ) {
      // Only the Host-authorized initiating input attributes a live result.
      // Evaluation results remain distinct from a reply or execution status.
      // Unattributed durable history remains readable. The host can reconcile a
      // newly accepted root's captured identity when its POST receipt arrives.
      if ("streaming" in m && m.streaming !== undefined && !m.inputId) continue;
      const previous = messages.get(m.id);
      if (
        previous?.evaluation &&
        previous.evaluation.validation !== "pending" &&
        m.evaluation?.validation === "pending"
      )
        continue;
      // On reconnect the feed replays older phases of the same publication.
      // The snapshot already contains its terminal event; never roll it back.
      if (
        previous?.sequence !== undefined &&
        ((m.sequence !== undefined && previous.sequence > m.sequence) ||
          ("streaming" in m &&
            m.streaming !== undefined &&
            previous.streaming === undefined &&
            (previous.kind === "reply" || previous.kind === "error")))
      )
        continue;
      messages.set(m.id, {
        ...m,
        conversationId: m.conversationId ?? m.projectId,
        inputId: m.inputId ?? null,
        rootId: m.rootId ?? null,
      });
    }
  const result = [...messages.values()];
  const consumed = new Set(
    result.flatMap((message) => {
      const source = evaluationSourceKey(message.resultSource);
      return message.kind === "reply" && message.inputId && source
        ? [
            JSON.stringify([
              message.inputId,
              source,
              message.resultSource?.path ?? [],
            ]),
          ]
        : [];
    }),
  );
  return result.map((message) => {
    const source = evaluationSourceKey(message.evaluation?.source);
    return message.evaluation &&
      message.inputId &&
      source &&
      consumed.has(
        JSON.stringify([
          message.inputId,
          source,
          message.evaluation.textPath ?? [],
        ]),
      )
      ? { ...message, evaluation: { ...message.evaluation, consumed: true } }
      : message;
  });
}

const TEXT_VERSION_CACHE_LIMIT = 512;
const textVersionCache = new Map<string, string>();

// A local change fingerprint, not a security hash. Do not copy reply bodies into
// preferences, or mistake array order, progress and stream status for new prose.
function textVersion(text: string) {
  const cached = textVersionCache.get(text);
  if (cached !== undefined) return cached;
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++)
    hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  const result = `${text.length}:${hash >>> 0}`;
  if (textVersionCache.size >= TEXT_VERSION_CACHE_LIMIT) {
    const oldestKey = textVersionCache.keys().next().value;
    if (oldestKey !== undefined) textVersionCache.delete(oldestKey);
  }
  textVersionCache.set(text, result);
  return result;
}

export function replyReceipts(
  messages: Array<
    Pick<LiveMessage, "id" | "kind" | "text" | "publicationKey" | "failure">
  >,
  outputs: ArtifactOutput[],
  scriptOutputs: ScriptOutput[] = [],
): ReplyReceipt[] {
  return [
    ...messages
      .filter(
        (m) =>
          !isRuntimeMessageDiagnostic(m) &&
          (m.kind === "reply" || m.kind === "error") &&
          m.text.trim(),
      )
      .map((m) => ({
        keys: [
          `reply:${m.id}`,
          ...(m.publicationKey ? [`publication:${m.publicationKey}`] : []),
        ],
        version: `${m.kind}:${textVersion(m.text)}`,
      })),
    ...outputs.map((o) => ({
      keys: [`output:${o.commandId}`],
      version: `${o.artifactId}:${o.revision}`,
    })),
    ...scriptOutputs.map((o) => ({
      keys: [scriptOutputKey(o)],
      version: `${o.productionId}:${o.itemId ?? ""}:${o.candidateId ?? o.reviewId ?? ""}:${o.revision ?? ""}`,
    })),
  ];
}

export function hasUnreadReplies(seen: ReadReplies, receipts: ReplyReceipt[]) {
  return receipts.some((r) => !r.keys.some((key) => seen[key] === r.version));
}

export function acknowledgeReplies(
  seen: ReadReplies,
  receipts: ReplyReceipt[],
) {
  let next = seen;
  for (const receipt of receipts)
    for (const key of receipt.keys)
      if (next[key] !== receipt.version) {
        if (next === seen) next = { ...seen };
        next[key] = receipt.version;
      }
  return next;
}

/** A durable reply can replace an already read stream without becoming unread. */
export function reconcileReplyReceipts(
  seen: ReadReplies,
  receipts: ReplyReceipt[],
) {
  return acknowledgeReplies(
    seen,
    receipts.filter((r) => r.keys.some((key) => seen[key] === r.version)),
  );
}

export function readReplyReceipts(value: unknown): ReadReplies | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (
    !Object.entries(value).every(
      ([key, version]) =>
        /^(reply|publication|output):/.test(key) && typeof version === "string",
    )
  )
    return null;
  return value as ReadReplies;
}
