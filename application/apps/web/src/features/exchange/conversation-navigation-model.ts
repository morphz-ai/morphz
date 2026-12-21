import type { Workspace } from "../../../../../packages/core/src/model.js";
import type { LiveMessage } from "../../../../../packages/core/src/live-conversation.js";
import { stripAppInlineBlocks } from "../../components/AppInlineBlocks.js";
import { extractLeadingLibraryRefs } from "../content/library-reference-format.js";
import { messageSourceSummary } from "../../conversation-presentation.js";
import {
  hasUnreadReplies,
  replyReceipts,
  type ReadReplies,
} from "../../conversation-read.js";

export type ConversationNavAnchorKind = "input" | "delayed-reply";

export type ConversationNavAnchor = {
  id: string;
  messageId: string;
  inputId: string | null;
  kind: ConversationNavAnchorKind;
  index: number;
  title: string;
  preview: string;
  createdAt: string;
  unread: boolean;
  active: boolean;
  barWidth: number;
  hasDelayedReply: boolean;
  delayedReplyCount: number;
  linkedTargetMessageId: string | null;
  delayedReplyCreatedAt: string | null;
};

/** Map plain-text length to a restrained 4-step resting bar width (px). */
export function computeNavBarWidth(charLength: number): number {
  if (charLength <= 40) return 6;
  if (charLength <= 160) return 8;
  if (charLength <= 420) return 10;
  return 13;
}

export type DelayedReplySummary = {
  inputId: string;
  count: number;
  firstMessageId: string;
  latestMessageId: string;
  createdAt: string;
};

export type NavReplyMessage = LiveMessage & {
  representedMessages?: readonly LiveMessage[];
};

export type NavTimelineEntry = {
  id: string;
  createdAt: string;
  input?: Workspace["inputs"][number] | null;
  reply?: (NavReplyMessage & { inputId?: string | null; inputPreview?: string }) | null;
  references?: { inputId: string } | null;
  scriptOutput?: { inputId?: string | null } | null;
  extraItem?: unknown;
};

/** Collapse markdown formatting and inline app blocks into a clean single-paragraph preview. */
export function plainTextPreview(raw: string, maxLength = 140): string {
  const stripped = stripAppInlineBlocks(raw)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`\r\n]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return "";
  if (stripped.length <= maxLength) return stripped;
  return `${stripped.slice(0, maxLength).trimEnd()}…`;
}

function summarizeInputTitle(
  input: Workspace["inputs"][number],
  fallbackUntitled: string,
): string {
  const { displayBody, refs } = input.body
    ? extractLeadingLibraryRefs(input.body)
    : { displayBody: "", refs: [] };
  const bodyPreview = plainTextPreview(displayBody, 90);
  if (bodyPreview) return bodyPreview;
  if (refs.length) return refs[0]!.title;
  const source = messageSourceSummary(input);
  if (source) return plainTextPreview(source, 90);
  if (input.attachments?.length) return input.attachments[0]!.name || fallbackUntitled;
  if (input.executionFiles?.length) return input.executionFiles[0]!.name || fallbackUntitled;
  return fallbackUntitled;
}

function entryInputId(entry: NavTimelineEntry | undefined): string | null {
  if (!entry) return null;
  return (
    entry.input?.id ??
    entry.reply?.inputId ??
    entry.references?.inputId ??
    entry.scriptOutput?.inputId ??
    null
  );
}

function isReplyUnread(
  reply: NavReplyMessage,
  seenReplies: ReadReplies,
): boolean {
  const represented = reply.representedMessages ? [...reply.representedMessages] : [reply];
  const receipts = replyReceipts(represented, []);
  if (!receipts.length) return false;
  return hasUnreadReplies(seenReplies, receipts);
}

/**
 * Derive minimal navigation anchors directly from the in-memory conversation timeline.
 * Adjacent prompt+reply pairs stay merged into one tick; late interleaved replies get
 * their own linked tick at their true physical position.
 */
export function deriveConversationNavAnchors({
  timeline,
  groupMessagesByInputId,
  stateInputById,
  seenReplies,
  waitingInputIds,
  streamingInputIds,
  fallbackSourceLabel,
  fallbackUntitledLabel,
  runningHintLabel,
}: {
  timeline: readonly NavTimelineEntry[];
  groupMessagesByInputId: ReadonlyMap<string, readonly LiveMessage[]>;
  stateInputById: ReadonlyMap<string, Workspace["inputs"][number]>;
  seenReplies: ReadReplies;
  waitingInputIds: ReadonlySet<string>;
  streamingInputIds: ReadonlySet<string>;
  fallbackSourceLabel: string;
  fallbackUntitledLabel: string;
  runningHintLabel: string;
}): {
  anchors: ConversationNavAnchor[];
  delayedRepliesByInputId: ReadonlyMap<string, DelayedReplySummary>;
} {
  const anchors: ConversationNavAnchor[] = [];
  const inputAnchorById = new Map<string, ConversationNavAnchor>();
  const delayedMetaByInputId = new Map<
    string,
    { count: number; firstMessageId: string; latestMessageId: string; createdAt: string }
  >();
  // Track which replies belong to a non-adjacent (interleaved) block so we don't mark
  // the original prompt anchor as unread for a reply that already has its own delayed tick.
  const delayedReplyIds = new Set<string>();
  const delayedCharCountByAnchorId = new Map<string, number>();

  let lastAnchorKind: ConversationNavAnchorKind | null = null;
  let lastAnchorInputId: string | null = null;

  for (let i = 0; i < timeline.length; i++) {
    const entry = timeline[i]!;
    if (entry.extraItem) continue;

    if (entry.input) {
      const input = entry.input;
      const inputId = input.id;
      const title = summarizeInputTitle(input, fallbackUntitledLabel);
      const isActive =
        waitingInputIds.has(inputId) || streamingInputIds.has(inputId);
      const promptLen = input.body ? plainTextPreview(input.body, 2000).length : 0;

      const anchor: ConversationNavAnchor = {
        id: entry.id,
        messageId: entry.id,
        inputId,
        kind: "input",
        index: anchors.length + 1,
        title,
        preview: "",
        createdAt: entry.createdAt,
        unread: false,
        active: isActive,
        barWidth: computeNavBarWidth(promptLen),
        hasDelayedReply: false,
        delayedReplyCount: 0,
        linkedTargetMessageId: null,
        delayedReplyCreatedAt: null,
      };
      anchors.push(anchor);
      inputAnchorById.set(inputId, anchor);
      lastAnchorKind = "input";
      lastAnchorInputId = inputId;
      continue;
    }

    const reply = entry.reply;
    if (
      !reply ||
      reply.kind === "tool" ||
      !reply.text.trim()
    ) {
      continue;
    }
    const replyInputId = reply.inputId ?? null;
    if (!replyInputId) continue;

    const prevEntryInputId = entryInputId(timeline[i - 1]);
    const isAdjacent = prevEntryInputId === replyInputId;

    if (isAdjacent) {
      // If we are still continuing an interleaved delayed-reply block, fold into that anchor.
      if (lastAnchorKind === "delayed-reply" && lastAnchorInputId === replyInputId) {
        const currentDelayed = anchors[anchors.length - 1]!;
        delayedReplyIds.add(reply.id);
        const replyLen = plainTextPreview(reply.text, 2000).length;
        const nextTotalLen = (delayedCharCountByAnchorId.get(currentDelayed.id) ?? 0) + replyLen;
        delayedCharCountByAnchorId.set(currentDelayed.id, nextTotalLen);
        currentDelayed.barWidth = computeNavBarWidth(nextTotalLen);
        const textPreview = plainTextPreview(reply.text, 150);
        if (textPreview && (reply.kind === "reply" || !currentDelayed.preview)) {
          currentDelayed.preview = textPreview;
        }
        currentDelayed.createdAt = entry.createdAt;
        if (isReplyUnread(reply, seenReplies)) currentDelayed.unread = true;
        if (reply.streaming) currentDelayed.active = true;
        const meta = delayedMetaByInputId.get(replyInputId);
        if (meta) {
          meta.latestMessageId = entry.id;
          meta.createdAt = entry.createdAt;
        }
      }
      continue;
    }

    // Non-adjacent (interleaved / late) reply: emit a linked delayed-reply tick.
    delayedReplyIds.add(reply.id);
    const meta = delayedMetaByInputId.get(replyInputId);
    if (!meta) {
      delayedMetaByInputId.set(replyInputId, {
        count: 1,
        firstMessageId: entry.id,
        latestMessageId: entry.id,
        createdAt: entry.createdAt,
      });
    } else {
      meta.count += 1;
      meta.latestMessageId = entry.id;
      meta.createdAt = entry.createdAt;
    }

    const sourceInput = stateInputById.get(replyInputId);
    const titleSource =
      messageSourceSummary(sourceInput) ??
      reply.inputPreview ??
      fallbackSourceLabel;
    const hasPromptInTimeline = inputAnchorById.has(replyInputId);
    const replyLen = plainTextPreview(reply.text, 2000).length;
    delayedCharCountByAnchorId.set(entry.id, replyLen);

    anchors.push({
      id: entry.id,
      messageId: entry.id,
      inputId: replyInputId,
      kind: "delayed-reply",
      index: anchors.length + 1,
      title: plainTextPreview(titleSource, 90) || fallbackSourceLabel,
      preview: plainTextPreview(reply.text, 150),
      createdAt: entry.createdAt,
      unread: isReplyUnread(reply, seenReplies),
      active: Boolean(reply.streaming),
      barWidth: computeNavBarWidth(replyLen),
      hasDelayedReply: false,
      delayedReplyCount: 0,
      linkedTargetMessageId: hasPromptInTimeline ? replyInputId : null,
      delayedReplyCreatedAt: null,
    });
    lastAnchorKind = "delayed-reply";
    lastAnchorInputId = replyInputId;
  }

  // Backfill prompt previews, unread state for adjacent replies, bar weights, and bidirectional delayed links.
  for (const anchor of anchors) {
    if (anchor.kind !== "input" || !anchor.inputId) continue;
    const input = stateInputById.get(anchor.inputId);
    let turnChars = input?.body ? plainTextPreview(input.body, 2000).length : 0;
    const msgs = groupMessagesByInputId.get(anchor.inputId) ?? [];
    let latestPreview = "";
    let adjacentUnread = false;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.kind === "tool" || !m.text.trim()) continue;
      if (!latestPreview && (m.kind === "reply" || m.kind === "error" || m.kind === "evaluation")) {
        latestPreview = plainTextPreview(m.text, 150);
      }
      if (!delayedReplyIds.has(m.id)) {
        turnChars += plainTextPreview(m.text, 2000).length;
        if (isReplyUnread(m, seenReplies)) {
          adjacentUnread = true;
        }
      }
    }
    anchor.barWidth = computeNavBarWidth(turnChars);
    anchor.preview = latestPreview || (anchor.active ? runningHintLabel : "");
    anchor.unread = adjacentUnread;

    const delayed = delayedMetaByInputId.get(anchor.inputId);
    if (delayed) {
      anchor.hasDelayedReply = true;
      anchor.delayedReplyCount = delayed.count;
      anchor.linkedTargetMessageId = delayed.latestMessageId;
      anchor.delayedReplyCreatedAt = delayed.createdAt;
    }
  }

  const delayedRepliesByInputId = new Map<string, DelayedReplySummary>();
  for (const [inputId, meta] of delayedMetaByInputId) {
    delayedRepliesByInputId.set(inputId, { inputId, ...meta });
  }

  return { anchors, delayedRepliesByInputId };
}

export function computeVisibleNavWindow(
  total: number,
  focusIndex: number,
  maxTicks = 22,
): {
  start: number;
  end: number;
  hasMoreAbove: boolean;
  hasMoreBelow: boolean;
} {
  if (total <= maxTicks) {
    return { start: 0, end: total, hasMoreAbove: false, hasMoreBelow: false };
  }
  const safeFocus = Math.max(0, Math.min(total - 1, focusIndex));
  const half = Math.floor(maxTicks / 2);
  let start = safeFocus - half;
  if (start < 0) start = 0;
  let end = start + maxTicks;
  if (end > total) {
    end = total;
    start = end - maxTicks;
  }
  return {
    start,
    end,
    hasMoreAbove: start > 0,
    hasMoreBelow: end < total,
  };
}

/** Pick the anchor index aligned with the upper reading band of the conversation viewport. */
export function findActiveAnchorIndex(
  positions: readonly { top: number; bottom: number }[],
  viewportTop: number,
  viewportHeight: number,
): number {
  if (!positions.length) return -1;
  const readingLine = viewportTop + Math.min(96, Math.max(28, viewportHeight * 0.22));
  let best = 0;
  for (let i = 0; i < positions.length; i++) {
    if (positions[i]!.top <= readingLine) {
      best = i;
    } else {
      break;
    }
  }
  return best;
}
