import { createHash, randomInt, randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { maxBytesForAttachment } from "../../core/src/message-attachment-policy.js";
import { sessionPermissionPresetSchema } from "../../core/src/session-permissions.js";
import type { DirectoryGrant } from "../../core/src/local-files.js";
import type { z } from "zod";
import { ApplicationUnavailable } from "../../core/src/application-api.js";
import {
  STATIC_CHANNEL_CATALOG,
  channelAccountDeleteRequestSchema,
  channelAccountGetRequestSchema,
  channelAccountUpdateRequestSchema,
  channelAccountsListRequestSchema,
  channelClaimRegenerateRequestSchema,
  channelDeliveriesListRequestSchema,
  channelDeliveryRetryRequestSchema,
  channelKindSchema,
  channelLoginIdRequestSchema,
  channelLoginStartRequestSchema,
  channelManualClaimRequestSchema,
  channelVerifyCodeRequestSchema,
  channelDeliveryUncertainty,
  classifyOutboundReceiptState,
  computeChannelReceiptTimeoutMs,
  isAttachmentDeliveryErrorClass,
  unsafeChannelReplay,
  type ChannelAccountView,
  type ChannelCatalogEntry,
  type ChannelDeliveryView,
  type ChannelKind,
  type ChannelLiveEvent,
  type ChannelLoginMode,
  type ChannelLoginSnapshot,
} from "../../core/src/channels.js";
import {
  ChannelOutboundAttachmentManager,
  OutboundAttachmentError,
  resolveWechatOutboundTarget,
  type ChannelOutboundAttachmentBridge,
  type OutboundAttachmentDiagnostics,
  type VerifiedDispatchAttachments,
} from "./channel-outbound-attachments.js";
import {
  DomainError,
  localAccess,
  morphzAgentAccess,
  type AccessContext,
  type InputAttachment,
  type Workspace,
} from "../../core/src/model.js";
import { extractSharedInviteCode } from "../../core/src/sharing.js";
import type { PlatformStore } from "../../platform/src/store.js";
import {
  GatewayHttpError,
  type ChannelGatewaySupervisor,
  type GatewayInboundAttachment,
  type GatewayLoginStatePayload,
  type GatewaySseEvent,
} from "./channel-gateway-supervisor.js";
import type { HumanPlatformAuthority } from "./human-platform-authority.js";
import type { MessageAttachmentService } from "./message-attachment-service.js";
import type {
  ChannelActiveInputItem,
  ChannelCancelInputResult,
  ChannelSessionApprovalView,
  RuntimeBridge,
} from "./runtime.js";
import type {
  ChannelApprovalChallengeItem,
  ChannelApprovalChallengeStore,
} from "./store.js";

const MAX_ACTIVE_LOGINS = 64;
const CLAIM_TTL_MS = 15 * 60 * 1000;
const MAX_INBOUND_ATTACHMENTS = 9;
const DEFAULT_INBOUND_MEDIA_COALESCE_MS = 2000;
const DEFAULT_INBOUND_MEDIA_MAX_WAIT_MS = 12000;
const DEFAULT_RETRY_DELAYS_MS = [2000, 6000, 15000] as const;

function isGenericMediaPlaceholder(text: string): boolean {
  return /^\[(?:image|图片|file|文件|video|视频|voice|语音)\]$/i.test(
    text.trim(),
  );
}

function disambiguateAttachmentName(
  name: string,
  existingNames: Set<string>,
): string {
  if (!existingNames.has(name)) {
    existingNames.add(name);
    return name;
  }
  const dot = name.lastIndexOf(".");
  const hasExt = dot > 0 && dot < name.length - 1;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : "";
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const suffixStr = `_${suffix}`;
    const maxStemLen = Math.max(1, 180 - suffixStr.length - ext.length);
    const candidate = `${stem.slice(0, maxStemLen)}${suffixStr}${ext}`;
    if (!existingNames.has(candidate)) {
      existingNames.add(candidate);
      return candidate;
    }
  }
  const fallback = `${stem.slice(0, Math.max(1, 180 - 9 - ext.length))}_${randomUUID().slice(0, 8)}${ext}`;
  existingNames.add(fallback);
  return fallback;
}

function buildCoalescedInboundBody(
  entries: ReadonlyArray<{ quotedPreview: string; rawText: string }>,
  rejectedCount: number,
): string {
  const parts: string[] = [];
  const seenQuotes = new Set<string>();
  for (const entry of entries) {
    const quoted = entry.quotedPreview.trim();
    if (!quoted || seenQuotes.has(quoted)) continue;
    seenQuotes.add(quoted);
    parts.push(`> ${quoted.replace(/\n+/g, "\n> ")}`);
  }
  const nonEmptyTexts = entries
    .map((entry) => entry.rawText.trim())
    .filter(Boolean);
  const hasMeaningfulText = nonEmptyTexts.some(
    (text) => !isGenericMediaPlaceholder(text),
  );
  const seenTexts = new Set<string>();
  for (const text of nonEmptyTexts) {
    if (hasMeaningfulText && isGenericMediaPlaceholder(text)) continue;
    if (seenTexts.has(text)) continue;
    seenTexts.add(text);
    parts.push(text);
  }
  if (rejectedCount > 0) {
    parts.push(`[通道有 ${rejectedCount} 个附件未能接收]`);
  }
  return parts.join("\n\n").slice(0, 30000);
}

// The gateway's size hint can be absent or stale. Even if a staged file
// grows while being read, never allocate or read beyond the verified size.
async function readStagedAttachment(
  path: string,
  maxBytes: number,
): Promise<Buffer | null> {
  const file = await open(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const before = await file.stat();
    if (!before.isFile() || !before.size || before.size > maxBytes) return null;
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    const after = await file.stat();
    return before.size === after.size && before.mtimeMs === after.mtimeMs
      ? bytes
      : null;
  } finally {
    await file.close();
  }
}

async function readGatewayAttachment(
  att: GatewayInboundAttachment,
  dataDir: string,
) {
  if ("data_base64" in att) {
    const maxBytes = maxBytesForAttachment(att.media_type, att.name);
    const maxEncodedBytes = Math.ceil(maxBytes / 3) * 4;
    const encoded = att.data_base64;
    if (
      "path" in att ||
      typeof encoded !== "string" ||
      encoded.length === 0 ||
      encoded.length > maxEncodedBytes ||
      encoded.length % 4 !== 0
    )
      return null;
    // Node's decoder ignores unknown characters. Require the exact standard
    // encoding emitted by MorphLink so truncated/corrupt bytes never get stored.
    const bytes = Buffer.from(encoded, "base64");
    if (
      !bytes.length ||
      bytes.length > maxBytes ||
      bytes.toString("base64") !== encoded
    )
      return null;
    return { name: att.name, mime: att.media_type, bytes };
  }

  const maxBytes = maxBytesForAttachment(att.mime, att.filename || att.path);
  const root = realpathSync(dataDir);
  const path = realpathSync(att.path);
  if (!path.startsWith(root + sep)) return null;
  const inboundStagingPrefix = join(root, "inbound-staging") + sep;
  const shouldCleanup = path.startsWith(inboundStagingPrefix);
  try {
    if (att.size_bytes !== undefined && att.size_bytes > maxBytes) return null;
    const bytes = await readStagedAttachment(path, maxBytes);
    return bytes ? { name: att.filename || path, mime: att.mime, bytes } : null;
  } finally {
    if (shouldCleanup) {
      await unlink(path).catch(() => {});
    }
  }
}

const STREAMING_CHANNELS = new Set<ChannelKind>([
  "feishu",
  "wecom",
  "dingtalk",
]);
const TYPING_CHANNELS = new Set<ChannelKind>(["wechat", "telegram", "discord"]);

const CHANNEL_DISPLAY_TITLES: Record<ChannelKind, string> = {
  wechat: "微信",
  wecom: "企业微信",
  feishu: "飞书",
  dingtalk: "钉钉",
  telegram: "Telegram",
  discord: "Discord",
};

type ActiveLoginEntry = {
  loginId: string;
  ownerPrincipalId: string;
  ownerAccess: AccessContext;
  channel: ChannelKind;
  mode: ChannelLoginMode;
  purpose: "owner" | "shared_invitee";
  memberId?: string;
  snapshot: ChannelLoginSnapshot;
  finalizing?: Promise<void>;
  accountId?: string;
  createdAt: number;
};

type ClaimCacheEntry = {
  ownerPrincipalId: string;
  code: string;
  expiresAtMs: number;
  expiresAtIso: string;
};

type StreamThrottleEntry = {
  origin: ChannelDeliveryView["origin"];
  lastSentAt: number;
  lastLen: number;
  latestText: string;
  account: ChannelAccountView;
  targetPeerId: string | null;
  rootId: string;
  replyToMessageId: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: Promise<void>;
};

const DEFAULT_APPROVAL_COALESCE_MS = 250;
const DEFAULT_APPROVAL_CHALLENGE_TTL_MS = 15 * 60 * 1000;
const MAX_APPROVAL_BATCH_ITEMS = 16;

const APPROVAL_FILE_TOOL_LABELS: Record<string, string> = {
  read: "读取文件",
  read_file: "读取文件",
  write: "写入文件",
  write_file: "写入文件",
  edit: "编辑文件",
  edit_file: "编辑文件",
  search: "搜索文件",
};

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalJsonValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function singleLineTruncated(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? `${clean.slice(0, Math.max(1, maxLen - 1))}…` : clean;
}

const APP_INTERACTION_VERBS = new Set([
  "observe_control",
  "focus",
  "click",
  "double_click",
  "right_click",
  "hover",
  "scroll",
  "horizontal_scroll",
  "press",
  "show_menu",
  "set_scroll",
]);

function isEmptyApprovalDelta(requested: Record<string, unknown>): boolean {
  if (requested.network === true) return false;
  for (const key of ["read_roots", "write_roots", "secret_env"]) {
    const val = requested[key];
    if (Array.isArray(val) && val.length > 0) return false;
  }
  return true;
}

export function isComputerUseAppInteractionApproval(
  view: ChannelSessionApprovalView,
): boolean {
  if (
    view.action.kind !== "tool_operation" ||
    view.action.tool !== "computer_use" ||
    typeof view.action.operation !== "string"
  ) {
    return false;
  }
  const colonIdx = view.action.operation.indexOf(":");
  const verb = colonIdx >= 0 ? view.action.operation.slice(0, colonIdx) : view.action.operation;
  return APP_INTERACTION_VERBS.has(verb) && isEmptyApprovalDelta(view.requested);
}

export function parseWeChatApprovalCommand(
  text: string,
): { decision: "allow_once" | "allow_principal" | "deny"; code: string } | null {
  const normalized = text
    .replace(/\u3000/g, " ")
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .trim();
  const principalMatch =
    /^(全局同意|总是同意|永久同意|全局允许|总是允许|永久允许)\s*([0-9]{4})$/u.exec(
      normalized,
    );
  if (principalMatch) {
    return {
      decision: "allow_principal",
      code: principalMatch[2]!,
    };
  }
  const match = /^(同意|允许|批准|拒绝|不同意|取消)\s*([0-9]{4})$/u.exec(
    normalized,
  );
  if (!match) return null;
  const [, verb, code] = match;
  return {
    decision:
      verb === "同意" || verb === "允许" || verb === "批准"
        ? "allow_once"
        : "deny",
    code: code!,
  };
}

export type WeChatOwnerPolicyCommand =
  | "status"
  | "full_access"
  | "request_approval"
  | "revoke_all";

export function parseWeChatOwnerPolicyCommand(
  text: string,
): WeChatOwnerPolicyCommand | null {
  const normalized = text.replace(/\u3000/g, " ").trim();
  switch (normalized) {
    case "/权限":
    case "查看权限":
    case "当前权限":
      return "status";
    case "/完全访问":
    case "开启完全访问":
    case "打开完全访问":
    case "切换完全访问":
      return "full_access";
    case "/普通审批":
    case "关闭完全访问":
    case "开启普通审批":
    case "切换普通审批":
    case "切换逐次确认":
      return "request_approval";
    case "/撤销全部权限":
    case "撤销全部权限":
    case "撤销全部授权":
    case "清空全局授权":
      return "revoke_all";
    default:
      return null;
  }
}

export type WeChatStopCommand = {
  targetCode: string | null;
};

function normalizeWeChatCommandText(text: string): string {
  return text
    .replace(/\u3000/g, " ")
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    );
}

/**
 * Strict slash-prefixed stop command for WeChat DM.
 * Never hijacks bare words ("停止", "取消") or approval codes ("取消 1234").
 */
export function parseWeChatStopCommand(text: string): WeChatStopCommand | null {
  const normalized = normalizeWeChatCommandText(text).trim();
  const match =
    /^\/(?:停止|取消|stop|cancel)(?:\s+([A-Za-z0-9_-]{4,40}))?$/iu.exec(
      normalized,
    );
  if (!match) return null;
  return {
    targetCode: match[1] ? match[1].toLowerCase() : null,
  };
}

export type WeChatDispatchPrefix = {
  mode: "parallel" | "follow_up";
  body: string;
};

/**
 * Strict slash-prefixed dispatch mode override for WeChat DM
 * (`/并行 <text>` / `/parallel <text>` / `/跟进 <text>` / `/follow <text>`).
 * Never hijacks ordinary Chinese prose containing "并行" or "跟进".
 */
export function parseWeChatDispatchPrefix(
  text: string,
): WeChatDispatchPrefix | null {
  const trimmed = normalizeWeChatCommandText(text).trimStart();
  const match =
    /^\/(并行|parallel|跟进|follow_up|followup|follow)(?:$|\s+([\s\S]*))$/iu.exec(
      trimmed,
    );
  if (!match) return null;
  const verb = match[1]!.toLowerCase();
  return {
    mode: verb === "并行" || verb === "parallel" ? "parallel" : "follow_up",
    body: (match[2] ?? "").trim(),
  };
}

function stripLeadingQuoteLines(text: string): string {
  const lines = text.split("\n");
  let idx = 0;
  while (idx < lines.length && lines[idx]!.trimStart().startsWith(">")) {
    idx += 1;
  }
  while (idx < lines.length && lines[idx]!.trim() === "") {
    idx += 1;
  }
  return lines.slice(idx).join("\n").trim();
}

function normalizeQuoteMatchText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function matchesSingleQuoteForm(candidate: string, quote: string): boolean {
  if (!candidate || !quote) return false;
  if (candidate === quote) return true;
  if (/(?:\.\.\.|…)+$/.test(quote)) {
    const stem = quote.replace(/(?:\.\.\.|…)+$/, "").trim();
    if (stem.length >= 10 && candidate.startsWith(stem)) return true;
  }
  return false;
}

function matchesQuotedPreview(
  candidateText: string,
  quotedPreview: string,
): boolean {
  const candidateVariants = new Set<string>();
  const rawCandidate = normalizeQuoteMatchText(candidateText);
  if (rawCandidate) candidateVariants.add(rawCandidate);
  const unquotedCandidate = normalizeQuoteMatchText(
    stripLeadingQuoteLines(candidateText),
  );
  if (unquotedCandidate) candidateVariants.add(unquotedCandidate);

  const quoteVariants = new Set<string>();
  const rawQuote = normalizeQuoteMatchText(quotedPreview);
  if (rawQuote) quoteVariants.add(rawQuote);
  const dispatchStripped = parseWeChatDispatchPrefix(quotedPreview);
  if (dispatchStripped?.body) {
    const strippedQuote = normalizeQuoteMatchText(dispatchStripped.body);
    if (strippedQuote) quoteVariants.add(strippedQuote);
  }

  for (const c of candidateVariants) {
    for (const q of quoteVariants) {
      if (matchesSingleQuoteForm(c, q)) return true;
    }
  }
  return false;
}

function formatActiveStopCandidates(
  items: readonly ChannelActiveInputItem[],
  hasBufferedMedia: boolean,
): string {
  const lines = items.map((item) => {
    const strippedBody = stripLeadingQuoteLines(item.body);
    const preview = singleLineTruncated(
      strippedBody || item.body || "（附件消息）",
      36,
    );
    const suffix =
      item.status === "uncertain"
        ? "（状态待确认）"
        : item.status === "queued"
          ? "（排队中）"
          : "";
    return `• [${item.shortCode}] ${preview}${suffix}`;
  });
  if (hasBufferedMedia) {
    lines.push("• [待发送] 刚刚上传、尚未发出的图片/附件");
  }
  return lines.join("\n");
}

function formatWeChatCancelOutcome(
  result: ChannelCancelInputResult,
  shortCode?: string,
): string {
  const prefix = shortCode ? `编号 ${shortCode} 对应的` : "";
  switch (result.outcome) {
    case "cancelled_before_dispatch":
      return `已取消${prefix}尚未提交执行的排队请求。`;
    case "cancelled_running":
      return `已停止${prefix}正在进行的请求（仅中止后续处理，已生效的操作不会自动撤销）。`;
    case "already_ended":
      return `${prefix ? `${prefix}请求` : "该请求"}在停止确认前已结束，未执行中止；已生效的操作不会撤销。`;
    case "merged":
      return `${prefix ? `${prefix}原请求` : "原请求"}已合并到后续消息中处理，未单独取消；如需停止当前处理，请重新发送「/停止」。`;
    case "unsupported":
      return "当前 Runtime 尚不支持按输入停止，请升级后使用或在 Morphz 客户端处理。";
    case "forbidden":
      return "只能停止你自己当前对话中发出的请求，未执行中止。";
    case "not_found":
      return "未找到对应的进行中请求，未执行中止；已生效的操作不会撤销。";
    case "unconfirmed":
    default:
      return "停止请求暂未获得 Runtime 确认，请稍后查看最新回复；已生效的操作不会撤销。";
  }
}

export function computeChannelApprovalFingerprint(
  view: ChannelSessionApprovalView,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        canonicalJsonValue({
          id: view.id,
          action: view.action,
          requested: view.requested,
          justification: view.justification,
          thread_id: view.thread_id,
          target_id: view.target_id,
        }),
      ),
    )
    .digest("hex");
}

export function formatChannelApprovalItemSummary(
  view: ChannelSessionApprovalView,
): string {
  const action = view.action;
  const requested = view.requested;
  if (action.kind === "shell" && typeof action.command === "string") {
    return `执行命令：${singleLineTruncated(action.command, 72)}`;
  }
  if (action.kind === "tool_operation" && typeof action.tool === "string") {
    const tool = action.tool;
    if (tool === "computer_use") {
      const op = typeof action.operation === "string" ? action.operation : "";
      return op ? `操作电脑（${singleLineTruncated(op, 40)}）` : "操作电脑";
    }
    if (tool === "browser_use") {
      const op = typeof action.operation === "string" ? action.operation : "";
      return op ? `操作浏览器（${singleLineTruncated(op, 40)}）` : "操作浏览器";
    }
    const label = APPROVAL_FILE_TOOL_LABELS[tool];
    if (label) {
      const writeRoots = Array.isArray(requested.write_roots)
        ? requested.write_roots.filter((p): p is string => typeof p === "string" && !!p.trim())
        : [];
      const readRoots = Array.isArray(requested.read_roots)
        ? requested.read_roots.filter((p): p is string => typeof p === "string" && !!p.trim())
        : [];
      const paths = [...writeRoots, ...readRoots];
      if (paths.length > 0) {
        const shown = paths
          .slice(0, 2)
          .map((p) => singleLineTruncated(p, 72))
          .join("、");
        const suffix = paths.length > 2 ? ` 等 ${paths.length} 项` : "";
        return `${label}：${shown}${suffix}`;
      }
      return label;
    }
    return `操作：${singleLineTruncated(tool, 40)}`;
  }
  const fallback = singleLineTruncated(view.justification || "", 80);
  return fallback || "请求操作授权";
}

export function formatWeChatApprovalPrompt(
  items: readonly { summary: string; canAllowPrincipal?: boolean }[],
  code: string,
): string {
  const header =
    items.length === 1
      ? "Morphz 需要你确认以下操作授权："
      : `Morphz 需要你确认以下 ${items.length} 项操作授权：`;
  const lines = items.slice(0, 5).map((item) => `• ${item.summary}`);
  if (items.length > 5) {
    lines.push(`• 等共 ${items.length} 项`);
  }
  const allPrincipal =
    items.length > 0 && items.every((item) => item.canAllowPrincipal === true);
  const footer = allPrincipal
    ? items.length === 1
      ? `回复「同意 ${code}」（仅本次）、「全局同意 ${code}」（本人持久允许）或「拒绝 ${code}」（15 分钟内有效，仅本人私聊可用，也可在客户端处理）。`
      : `回复「同意 ${code}」（仅本次全部允许）、「全局同意 ${code}」（本人持久全部允许）或「拒绝 ${code}」（全部拒绝，15 分钟内有效，仅本人私聊可用，也可在客户端处理）。`
    : items.length === 1
      ? `回复「同意 ${code}」仅本次允许，回复「拒绝 ${code}」拒绝（15 分钟内有效，仅本人私聊可用，也可在客户端处理）。`
      : `回复「同意 ${code}」仅本次全部允许，回复「拒绝 ${code}」全部拒绝（15 分钟内有效，仅本人私聊可用，也可在客户端处理）。`;
  return [header, ...lines, footer].join("\n");
}

type PendingApprovalBatch = {
  accountId: string;
  conversationId: string;
  sessionId: string;
  ownerAccess: AccessContext;
  replyTurnId: string | null;
  items: ChannelApprovalChallengeItem[];
  timer: ReturnType<typeof setTimeout> | null;
};

type PendingInboundMediaBatch = {
  batchKey: string;
  account: ChannelAccountView & {
    ownerPrincipalId: string;
    accountRole?: "owner" | "shared_invitee";
    boundMemberId?: string | null;
  };
  ownerAccess: AccessContext;
  routeAccess: AccessContext;
  routeProjectId: string;
  routeConversationId: string;
  routeMemberId: string | null;
  isSharedMemberRoute: boolean;
  chatKind: "dm" | "group";
  peerId: string;
  latestPeerName: string | null;
  latestExternalMessageId: string | null;
  latestReplyTurnId: string;
  deliveryIds: string[];
  textEntries: Array<{ quotedPreview: string; rawText: string }>;
  attachments: InputAttachment[];
  attachmentNames: Set<string>;
  rejectedCount: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  maxWaitTimer: ReturnType<typeof setTimeout> | null;
  typingPromise: Promise<void> | null;
  dispatchMode?: "parallel" | "follow_up";
};

type InboundTurnSubmission = {
  account: ChannelAccountView & {
    ownerPrincipalId: string;
    accountRole?: "owner" | "shared_invitee";
    boundMemberId?: string | null;
  };
  ownerAccess: AccessContext;
  routeAccess: AccessContext;
  routeProjectId: string;
  routeConversationId: string;
  routeMemberId: string | null;
  isSharedMemberRoute: boolean;
  chatKind: "dm" | "group";
  peerId: string;
  latestPeerName: string | null;
  latestExternalMessageId: string | null;
  latestReplyTurnId: string;
  deliveryIds: string[];
  textEntries: Array<{ quotedPreview: string; rawText: string }>;
  attachments: InputAttachment[];
  rejectedCount: number;
  dispatchMode?: "parallel" | "follow_up";
};

export type ChannelRouterOptions = {
  platform: PlatformStore;
  tenantId: string;
  human: HumanPlatformAuthority;
  messageAttachments: MessageAttachmentService;
  runtime: RuntimeBridge;
  supervisor: ChannelGatewaySupervisor;
  approvalChallenges?: ChannelApprovalChallengeStore;
  approvalCoalesceMs?: number;
  approvalChallengeTtlMs?: number;
  inboundMediaCoalesceMs?: number;
  inboundMediaMaxWaitMs?: number;
  ownerApproval?: (principalId: string) => Promise<unknown>;
  ownerDirectories?: (access: AccessContext) => DirectoryGrant[];
  updateOwnerApproval?: (
    access: AccessContext,
    preset: z.infer<typeof sessionPermissionPresetSchema>,
  ) => Promise<{ revision: number; approval: z.infer<typeof sessionPermissionPresetSchema> }>;
  resolveOwnerAccess: (principalId: string) => AccessContext | null;
  humanIsCurrent: (access: AccessContext) => boolean | Promise<boolean>;
  retryDelaysMs?: readonly number[];
  receiptTimeoutMs?: number;
  outboundAttachmentTtlMs?: number;
  onSharingChanged?: (ownerPrincipalId: string, reason: string) => void;
  onError?: (error: unknown, context?: string) => void;
};

export class ChannelRouter {
  private readonly outboundAttachments: ChannelOutboundAttachmentManager;
  private readonly receiptTimers = new Map<string, {
    handle: ReturnType<typeof setTimeout>;
    attempt: number;
  }>();
  private stopped = false;
  private stayRunning = false;
  private sseDispose: (() => void) | null = null;
  private sseConnecting: Promise<void> | null = null;
  private sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSseEventId: string | null = null;
  private readonly retryDelays: readonly number[];

  private readonly activeLogins = new Map<string, ActiveLoginEntry>();
  private readonly earlyLoginSnapshots = new Map<string, GatewayLoginStatePayload>();
  private readonly pendingClaimCodes = new Map<string, ClaimCacheEntry>();
  private readonly claimHintSentAt = new Map<string, number>();
  private readonly runtimeListeners = new Map<string, () => void>();
  private readonly attachingListeners = new Map<string, Promise<void>>();
  private readonly accountListenerGeneration = new Map<string, number>();
  private readonly activeAccountIds = new Set<string>();
  private readonly inFlightDispatches = new Set<string>();
  private readonly activeTypingThreads = new Map<
    string,
    {
      accountId: string;
      channel: ChannelKind;
      externalAccountId: string;
      peerId: string;
      threadId: string;
      started: boolean;
      lastSentAt: number;
      chain: Promise<void>;
    }
  >();
  private stopGeneration = 0;
  private readonly inputReplyMeta = new Map<
    string,
    {
      accountId: string;
      peerId: string;
      replyToMessageId: string | null;
      replyTurnId: string;
    }
  >();
  private readonly approvalNotifiedKeys = new Set<string>();
  private readonly pendingApprovalBatches = new Map<
    string,
    PendingApprovalBatch
  >();
  private readonly pendingInboundBatches = new Map<
    string,
    PendingInboundMediaBatch
  >();
  private readonly inFlightInboundFlushes = new Map<string, Promise<void>>();
  private readonly lastOrdinaryInputByRoute = new Map<
    string,
    {
      inputId: string;
      accountId: string;
      conversationId: string;
      createdAt: number;
    }
  >();
  private readonly recentOrdinaryInputsByRoute = new Map<
    string,
    Array<{
      inputId: string;
      accountId: string;
      conversationId: string;
      rawText: string;
      createdAt: number;
    }>
  >();
  private readonly streamThrottles = new Map<string, StreamThrottleEntry>();
  private readonly completedStreamRoots = new Set<string>();
  private readonly deliveryTextCache = new Map<
    string,
    {
      text: string;
      hasAttachments: boolean;
      conversationId: string;
      account: ChannelAccountView;
      replyToMessageId: string | null;
    }
  >();
  private readonly retryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly subscribers = new Set<{
    ownerPrincipalId: string;
    loginId?: string;
    emit: (event: ChannelLiveEvent) => void;
    close: () => void;
  }>();

  readonly diagnostics = {
    ignoredUnclaimed: 0,
    ignoredNonOwner: 0,
    ignoredGroupV1: 0,
    deduplicatedInbound: 0,
    deduplicatedOutbound: 0,
    rejectedAttachments: 0,
    approvalsNotified: 0,
    coalescedInboundMessages: 0,
    stopCommandsHandled: 0,
    conditionalInterruptsAttached: 0,
  };

  constructor(private readonly options: ChannelRouterOptions) {
    this.retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.outboundAttachments = new ChannelOutboundAttachmentManager({
      stagingRoot: join(options.supervisor.dataDir, "outbound-staging"),
      ticketTtlMs: options.outboundAttachmentTtlMs,
    });
  }

  outboundAttachmentDiagnostics(): OutboundAttachmentDiagnostics {
    return this.outboundAttachments.diagnostics();
  }

  outboundAttachmentBridge(): ChannelOutboundAttachmentBridge {
    return {
      resolveTarget: (request) =>
        resolveWechatOutboundTarget(request, {
          findActiveAccountByConversation: (conversationId) =>
            this.options.platform.findActiveChannelAccountByConversationInternal(
              this.options.tenantId,
              conversationId,
            ),
          getAccountById: (accountId) => this.findAccountByIdInternal(accountId),
          findInboundDeliveryByInput: (accountId, inputId) =>
            this.options.platform.findInboundDeliveryByInputInternal(
              this.options.tenantId,
              accountId,
              inputId,
            ),
          getCachedInputReplyMeta: (inputId) => this.inputReplyMeta.get(inputId),
          findSharedMemberByConversation: (conversationId) =>
            this.options.platform.findSharedMemberByConversationInternal(
              this.options.tenantId,
              conversationId,
            ),
          findChannelPeerBinding: (accountId, peerId) =>
            this.options.platform.findChannelPeerBindingInternal(
              this.options.tenantId,
              accountId,
              peerId,
            ),
        }),
      stageAttachment: (binding, input) =>
        this.outboundAttachments.stageForTurn(binding, input),
    };
  }

  shouldStayRunning(): boolean {
    return (
      !this.stopped &&
      (this.stayRunning || this.activeLogins.size > 0)
    );
  }

  /** Pure in-memory count of active channel accounts/listeners (zero DB I/O). */
  activeChannelCount(): number {
    if (this.stopped) return 0;
    return Math.max(this.activeAccountIds.size, this.runtimeListeners.size);
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    await this.outboundAttachments.sweepOrphanedOnStart();
    if (
      this.options.runtime.usesTrustedGateway &&
      !this.options.runtime.teamIdentity
    ) {
      await this.options.platform.syncOwnerRuntimePrincipalInternal(
        this.options.tenantId,
        localAccess.principalId,
        this.options.runtime.principalId(localAccess.principalId),
      );
    }
    const hasAccounts = await this.options.platform.hasActiveChannelAccounts(
      this.options.tenantId,
    );
    if (!hasAccounts) {
      this.stayRunning = false;
      return;
    }
    this.stayRunning = true;
    const recoveryCutoff = new Date().toISOString();
    await this.ensureGatewayAndEvents();
    await this.startRunnableAccountsAndListeners();
    await this.recoverPendingDeliveries(recoveryCutoff);
  }

  async handleSupervisorReady(): Promise<void> {
    if (this.stopped || !this.shouldStayRunning()) return;
    try {
      await this.ensureGatewayAndEvents();
      await this.startRunnableAccountsAndListeners();
    } catch (error) {
      this.options.onError?.(error, "handleSupervisorReady");
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopGeneration += 1;
    this.stayRunning = false;
    this.activeAccountIds.clear();
    if (this.sseReconnectTimer) {
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
    if (this.sseDispose) {
      this.sseDispose();
      this.sseDispose = null;
    }
    for (const dispose of this.runtimeListeners.values()) {
      dispose();
    }
    this.runtimeListeners.clear();
    this.clearAllActiveTypingThreads();
    this.attachingListeners.clear();
    this.accountListenerGeneration.clear();
    for (const batch of this.pendingApprovalBatches.values()) {
      if (batch.timer) clearTimeout(batch.timer);
    }
    this.pendingApprovalBatches.clear();
    for (const batch of this.pendingInboundBatches.values()) {
      if (batch.idleTimer) clearTimeout(batch.idleTimer);
      if (batch.maxWaitTimer) clearTimeout(batch.maxWaitTimer);
    }
    this.pendingInboundBatches.clear();
    this.inFlightInboundFlushes.clear();
    this.lastOrdinaryInputByRoute.clear();
    this.recentOrdinaryInputsByRoute.clear();
    for (const entry of this.streamThrottles.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.streamThrottles.clear();
    this.completedStreamRoots.clear();
    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    for (const timer of this.receiptTimers.values()) clearTimeout(timer.handle);
    this.receiptTimers.clear();
    this.pendingClaimCodes.clear();
    this.claimHintSentAt.clear();
    for (const sub of [...this.subscribers]) {
      sub.close();
    }
    this.subscribers.clear();
    await this.outboundAttachments.dispose();
    await this.options.supervisor.stop();
  }

  /** Static capability catalog safe to query when 0 accounts exist (no spawn). */
  async catalog(): Promise<{
    available: boolean;
    unavailableReason?: string;
    channels: ChannelCatalogEntry[];
  }> {
    const availability = this.options.supervisor.availability();
    if (!availability.available) {
      return {
        available: false,
        unavailableReason: availability.reason,
        channels: [...STATIC_CHANNEL_CATALOG],
      };
    }
    if (this.options.supervisor.isRunning()) {
      try {
        const live = await this.options.supervisor.listSupportedChannels();
        const filtered = live
          .filter((entry) => channelKindSchema.safeParse(entry.name).success)
          .map((entry) => ({
            ...entry,
            requires_owner_claim: entry.name !== "wechat",
          }));
        if (filtered.length > 0) {
          return {
            available: true,
            channels: filtered,
          };
        }
      } catch {
        // Fall back to static registry when gateway is restarting.
      }
    }
    return {
      available: true,
      channels: [...STATIC_CHANNEL_CATALOG],
    };
  }

  async listAccounts(
    access: AccessContext,
    raw: unknown,
    assertActive: () => void = () => {},
  ) {
    const req = channelAccountsListRequestSchema.parse(raw ?? {});
    return this.options.human.withSession(access, assertActive, async (actor) => {
      const page = await this.options.platform.listChannelAccounts(actor, {
        limit: req.limit,
        ...(req.afterUpdatedAt && req.afterAccountId
          ? {
              after: {
                updatedAt: req.afterUpdatedAt,
                accountId: req.afterAccountId,
              },
            }
          : {}),
      });
      return {
        accounts: page.accounts.map((acc) => this.enrichClaimCode(acc)),
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      };
    });
  }

  async getAccount(
    access: AccessContext,
    raw: unknown,
    assertActive: () => void = () => {},
  ): Promise<ChannelAccountView | null> {
    const req = channelAccountGetRequestSchema.parse(raw);
    return this.options.human.withSession(access, assertActive, async (actor) => {
      const account = await this.options.platform.getChannelAccount(actor, req);
      return account ? this.enrichClaimCode(account) : null;
    });
  }

  async updateAccount(
    access: AccessContext,
    raw: unknown,
    assertActive: () => void = () => {},
  ): Promise<ChannelAccountView> {
    const req = channelAccountUpdateRequestSchema.parse(raw);
    const { replayed, ...updated } = await this.options.human.withSession(
      access,
      assertActive,
      (actor) =>
        this.options.platform.updateChannelAccountSettings(actor, req),
    );
    if (!replayed && req.displayName !== undefined) {
      await this.options.runtime
        .syncConversationSessionTitle(updated.conversationId, updated.projectId)
        .catch(() => {});
    }
    if (!replayed && req.paused !== undefined) {
      if (req.paused) {
        this.activeAccountIds.delete(updated.accountId);
        this.disposeRuntimeListener(updated.accountId);
        await this.outboundAttachments.cleanupAccount(updated.accountId);
        if (this.options.supervisor.isRunning()) {
          await this.options.supervisor
            .stopAccount(updated.channel, updated.externalAccountId)
            .catch(() => {});
        }
        const stillHasActive =
          await this.options.platform.hasActiveChannelAccounts(
            this.options.tenantId,
          );
        if (!stillHasActive) {
          this.stayRunning = false;
        }
      } else {
        this.activeAccountIds.add(updated.accountId);
        this.stayRunning = true;
        await this.ensureGatewayAndEvents();
        await this.options.supervisor
          .startAccount(updated.channel, updated.externalAccountId)
          .catch(async (err) => {
            await this.handleStatusUpdate(
              updated.channel,
              updated.externalAccountId,
              "error",
              err instanceof Error ? err.message : "启动失败",
            );
          });
        await this.attachRuntimeOutboundListener({
          ...updated,
          ownerPrincipalId: access.principalId,
        });
      }
    }
    return this.enrichClaimCode(updated);
  }

  async deleteAccount(
    access: AccessContext,
    raw: unknown,
    assertActive: () => void = () => {},
  ) {
    const req = channelAccountDeleteRequestSchema.parse(raw);
    const { replayed, conversationId, ...result } = await this.options.human.withSession(
      access,
      assertActive,
      (actor) => this.options.platform.deleteChannelAccount(actor, req),
    );
    if (replayed) return result;
    await this.options.runtime
      .syncConversationSessionTitle(conversationId)
      .catch(() => {});
    this.pendingClaimCodes.delete(result.accountId);
    this.clearClaimHintsForAccount(result.accountId);
    this.activeAccountIds.delete(result.accountId);
    this.disposeRuntimeListener(result.accountId);
    await this.outboundAttachments.cleanupAccount(result.accountId);
    if (this.options.supervisor.isRunning()) {
      await this.options.supervisor
        .deleteAccount(result.channel, result.externalAccountId)
        .catch(() => {});
    }
    const stillHasActive = await this.options.platform.hasActiveChannelAccounts(
      this.options.tenantId,
    );
    if (!stillHasActive && this.activeLogins.size === 0) {
      this.stayRunning = false;
      if (this.sseDispose) {
        this.sseDispose();
        this.sseDispose = null;
      }
      await this.options.supervisor.stop();
    }
    return result;
  }

  async claimManual(
    access: AccessContext,
    raw: unknown,
    assertActive: () => void = () => {},
  ): Promise<ChannelAccountView> {
    const req = channelManualClaimRequestSchema.parse(raw);
    const runtimePrincipalId = this.options.runtime.usesTrustedGateway
      ? this.options.runtime.principalId(access.principalId)
      : access.principalId;
    const claimed = await this.options.human.withSession(
      access,
      assertActive,
      (actor) =>
        this.options.platform.claimChannelAccountManual(actor, {
          ...req,
          runtimePrincipalId,
        }),
    );
    this.pendingClaimCodes.delete(claimed.accountId);
    if (claimed.status !== "paused") {
      this.activeAccountIds.add(claimed.accountId);
    }
    this.broadcastToOwner(access.principalId, {
      type: "owner_claimed",
      accountId: claimed.accountId,
      channel: claimed.channel,
      ownerPeerId: claimed.ownerPeerId!,
      conversationId: claimed.conversationId,
      projectId: claimed.projectId,
    });
    return this.enrichClaimCode(claimed);
  }

  async regenerateClaimCode(
    access: AccessContext,
    raw: unknown,
    assertActive: () => void = () => {},
  ): Promise<ChannelAccountView> {
    const req = channelClaimRegenerateRequestSchema.parse(raw);
    const code = String(randomInt(100000, 1000000));
    const expiresAtMs = Date.now() + CLAIM_TTL_MS;
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    const { account: updated, rotated } = await this.options.human.withSession(
      access,
      assertActive,
      (actor) =>
        this.options.platform.regenerateChannelClaimCode(actor, {
          ...req,
          claimCode: code,
          claimExpiresAt: expiresAtIso,
        }),
    );
    if (!rotated) return this.enrichClaimCode(updated);
    this.pendingClaimCodes.set(updated.accountId, {
      ownerPrincipalId: access.principalId,
      code,
      expiresAtMs,
      expiresAtIso,
    });
    return this.enrichClaimCode(updated);
  }

  async startSharedInviteeWechatLogin(
    access: AccessContext,
    memberId: string,
    assertActive: () => void = () => {},
  ): Promise<ChannelLoginSnapshot> {
    return this.options.human.withSession(access, assertActive, async () => {
      const member = await this.options.platform.getSharedMemberInternal(
        this.options.tenantId,
        memberId,
      );
      if (!member || member.ownerPrincipalId !== access.principalId || member.status === "revoked") {
        throw new DomainError("not_found", "未找到有效的共享成员。");
      }
      this.stayRunning = true;
      await this.ensureGatewayAndEvents();
      const rawSnap = await this.options.supervisor.startLogin({
        channel: "wechat",
        mode: "qr",
      });
      const earlyRaw = this.earlyLoginSnapshots.get(rawSnap.login_id);
      this.earlyLoginSnapshots.delete(rawSnap.login_id);
      const chosenRaw =
        earlyRaw && rawSnap.status === "starting" ? earlyRaw : rawSnap;
      const snapshot = this.mapGatewayLoginSnapshot(chosenRaw);
      while (this.activeLogins.size >= MAX_ACTIVE_LOGINS) {
        const oldestKey = this.activeLogins.keys().next().value;
        if (!oldestKey) break;
        this.activeLogins.delete(oldestKey);
      }
      const entry: ActiveLoginEntry = {
        loginId: snapshot.loginId,
        ownerPrincipalId: access.principalId,
        ownerAccess: { ...access },
        channel: "wechat",
        mode: "qr",
        purpose: "shared_invitee",
        memberId,
        snapshot,
        createdAt: Date.now(),
      };
      this.activeLogins.set(snapshot.loginId, entry);
      if (chosenRaw.status === "confirmed") {
        await this.finalizeConfirmedLogin(entry, chosenRaw);
      } else if (earlyRaw) {
        this.broadcastToOwner(
          entry.ownerPrincipalId,
          { type: "login_update", snapshot: entry.snapshot },
          entry.loginId,
        );
      }
      return entry.snapshot;
    });
  }

  async getSharedInviteeWechatLogin(
    access: AccessContext,
    loginId: string,
    assertActive: () => void = () => {},
  ): Promise<{ memberId: string; snapshot: ChannelLoginSnapshot } | null> {
    return this.options.human.withSession(access, assertActive, async () => {
      const entry = this.activeLogins.get(loginId);
      if (
        !entry ||
        entry.ownerPrincipalId !== access.principalId ||
        entry.purpose !== "shared_invitee" ||
        !entry.memberId
      ) {
        return null;
      }
      if (
        ["confirmed", "expired", "cancelled", "failed"].includes(
          entry.snapshot.status,
        ) &&
        (!entry.finalizing || entry.accountId)
      ) {
        return {
          memberId: entry.memberId,
          snapshot: this.mergeConfirmedFields(entry.snapshot, entry),
        };
      }
      const rawSnap = await this.options.supervisor.getLogin(loginId);
      entry.snapshot = this.mergeConfirmedFields(
        this.mapGatewayLoginSnapshot(rawSnap),
        entry,
      );
      if (rawSnap.status === "confirmed") {
        await this.finalizeConfirmedLogin(entry, rawSnap);
      }
      return { memberId: entry.memberId, snapshot: entry.snapshot };
    });
  }

  getSharedInviteeLoginSnapshot(
    ownerPrincipalId: string,
    loginId: string,
  ): { memberId: string; snapshot: ChannelLoginSnapshot } | null {
    const entry = this.activeLogins.get(loginId);
    if (
      !entry ||
      entry.ownerPrincipalId !== ownerPrincipalId ||
      entry.purpose !== "shared_invitee" ||
      !entry.memberId
    ) {
      return null;
    }
    return { memberId: entry.memberId, snapshot: entry.snapshot };
  }

  async submitSharedInviteeWechatVerifyCode(
    access: AccessContext,
    loginId: string,
    code: string,
    assertActive: () => void = () => {},
  ): Promise<{ memberId: string; snapshot: ChannelLoginSnapshot }> {
    const entry = this.activeLogins.get(loginId);
    if (
      !entry ||
      entry.ownerPrincipalId !== access.principalId ||
      entry.purpose !== "shared_invitee" ||
      !entry.memberId
    ) {
      throw new DomainError("not_found", "未找到该扫码登录会话。");
    }
    const snapshot = await this.submitVerifyCode(
      access,
      { loginId, code },
      assertActive,
    );
    return { memberId: entry.memberId, snapshot };
  }

  async cancelSharedInviteeWechatLogin(
    access: AccessContext,
    loginId: string,
    assertActive: () => void = () => {},
  ): Promise<ChannelLoginSnapshot> {
    const entry = this.activeLogins.get(loginId);
    if (
      !entry ||
      entry.ownerPrincipalId !== access.principalId ||
      entry.purpose !== "shared_invitee"
    ) {
      throw new DomainError("not_found", "未找到该扫码登录会话。");
    }
    return this.cancelLogin(access, { loginId }, assertActive);
  }

  async stopSharedAccounts(
    accounts: ReadonlyArray<{
      accountId: string;
      channel: ChannelKind;
      externalAccountId: string;
    }>,
  ): Promise<void> {
    for (const acc of accounts) {
      this.activeAccountIds.delete(acc.accountId);
      this.disposeRuntimeListener(acc.accountId);
      await this.outboundAttachments.cleanupAccount(acc.accountId);
      await this.options.supervisor
        .stopAccount(acc.channel, acc.externalAccountId)
        .catch(() => {});
    }
  }

  async startLogin(
    access: AccessContext,
    raw: unknown,
    assertActive: () => void = () => {},
  ): Promise<ChannelLoginSnapshot> {
    const req = channelLoginStartRequestSchema.parse(raw);
    return this.options.human.withSession(access, assertActive, async () => {
      this.stayRunning = true;
      await this.ensureGatewayAndEvents();
      const rawSnap = await this.options.supervisor.startLogin({
        channel: req.channel,
        mode: req.mode,
        ...(req.credentials ? { credentials: req.credentials } : {}),
      });
      const earlyRaw = this.earlyLoginSnapshots.get(rawSnap.login_id);
      this.earlyLoginSnapshots.delete(rawSnap.login_id);
      const chosenRaw =
        earlyRaw && rawSnap.status === "starting" ? earlyRaw : rawSnap;
      const snapshot = this.mapGatewayLoginSnapshot(chosenRaw);
      while (this.activeLogins.size >= MAX_ACTIVE_LOGINS) {
        const oldestKey = this.activeLogins.keys().next().value;
        if (!oldestKey) break;
        this.activeLogins.delete(oldestKey);
      }
      const entry: ActiveLoginEntry = {
        loginId: snapshot.loginId,
        ownerPrincipalId: access.principalId,
        ownerAccess: { ...access },
        channel: req.channel,
        mode: req.mode,
        purpose: "owner",
        snapshot,
        createdAt: Date.now(),
      };
      this.activeLogins.set(snapshot.loginId, entry);
      if (chosenRaw.status === "confirmed") {
        await this.finalizeConfirmedLogin(entry, chosenRaw);
      } else if (earlyRaw) {
        this.broadcastToOwner(
          entry.ownerPrincipalId,
          { type: "login_update", snapshot: entry.snapshot },
          entry.loginId,
        );
      }
      return entry.snapshot;
    });
  }

  async getLogin(
    access: AccessContext,
    raw: unknown,
    assertActive: () => void = () => {},
  ): Promise<ChannelLoginSnapshot> {
    const req = channelLoginIdRequestSchema.parse(raw);
    return this.options.human.withSession(access, assertActive, async () => {
      const entry = this.requireOwnedLogin(access, req.loginId);
      if (
        ["confirmed", "expired", "cancelled", "failed"].includes(
          entry.snapshot.status,
        ) &&
        (!entry.finalizing || entry.accountId)
      ) {
        return this.mergeConfirmedFields(entry.snapshot, entry);
      }
      const rawSnap = await this.options.supervisor.getLogin(req.loginId);
      entry.snapshot = this.mergeConfirmedFields(
        this.mapGatewayLoginSnapshot(rawSnap),
        entry,
      );
      if (rawSnap.status === "confirmed") {
        await this.finalizeConfirmedLogin(entry, rawSnap);
      }
      return entry.snapshot;
    });
  }

  async submitVerifyCode(
    access: AccessContext,
    raw: unknown,
    assertActive: () => void = () => {},
  ): Promise<ChannelLoginSnapshot> {
    const req = channelVerifyCodeRequestSchema.parse(raw);
    return this.options.human.withSession(access, assertActive, async () => {
      const entry = this.requireOwnedLogin(access, req.loginId);
      const rawSnap = await this.options.supervisor.submitVerifyCode(
        req.loginId,
        req.code,
      );
      entry.snapshot = this.mergeConfirmedFields(
        this.mapGatewayLoginSnapshot(rawSnap),
        entry,
      );
      if (rawSnap.status === "confirmed") {
        await this.finalizeConfirmedLogin(entry, rawSnap);
      }
      return entry.snapshot;
    });
  }

  async cancelLogin(
    access: AccessContext,
    raw: unknown,
    assertActive: () => void = () => {},
  ): Promise<ChannelLoginSnapshot> {
    const req = channelLoginIdRequestSchema.parse(raw);
    return this.options.human.withSession(access, assertActive, async () => {
      const entry = this.requireOwnedLogin(access, req.loginId);
      try {
        const rawSnap = await this.options.supervisor.cancelLogin(req.loginId);
        entry.snapshot = this.mapGatewayLoginSnapshot(rawSnap);
      } catch (err) {
        if (err instanceof GatewayHttpError && err.status === 404) {
          entry.snapshot = {
            ...entry.snapshot,
            status: "cancelled",
          };
        } else {
          throw err;
        }
      }
      this.activeLogins.delete(req.loginId);
      return entry.snapshot;
    });
  }

  async listDeliveries(
    access: AccessContext,
    raw: unknown,
    assertActive: () => void = () => {},
  ): Promise<{
    deliveries: ChannelDeliveryView[];
    hasMore: boolean;
    nextCursor: { createdAt: string; deliveryId: string } | null;
  }> {
    const req = channelDeliveriesListRequestSchema.parse(raw);
    return this.options.human.withSession(access, assertActive, (actor) =>
      this.options.platform.listChannelDeliveries(actor, {
        accountId: req.accountId,
        runtimeInputId: req.runtimeInputId,
        limit: req.limit,
        ...(req.afterCreatedAt && req.afterDeliveryId
          ? {
              after: {
                createdAt: req.afterCreatedAt,
                deliveryId: req.afterDeliveryId,
              },
            }
          : {}),
      }),
    );
  }

  async retryDelivery(
    access: AccessContext,
    raw: unknown,
    assertActive: () => void = () => {},
  ): Promise<ChannelDeliveryView> {
    const req = channelDeliveryRetryRequestSchema.parse(raw);
    return this.options.human.withSession(access, assertActive, async (actor) => {
      const account = await this.options.platform.getChannelAccount(actor, {
        accountId: req.accountId,
      });
      if (!account) throw new DomainError("not_found", "消息通道不存在。");
      if (!account.ownerPeerId)
        throw new DomainError("conflict", "通道尚未完成本人认领。");
      if (account.status === "paused")
        throw new DomainError("conflict", "通道处于暂停状态，请先恢复连接。");

      const delivery = await this.options.platform.findChannelDeliveryInternal(
        this.options.tenantId,
        req.deliveryId,
      );
      if (!delivery || delivery.accountId !== account.accountId)
        throw new DomainError("not_found", "投递记录不存在。");
      if (delivery.direction !== "outbound")
        throw new DomainError("invalid", "仅支持重推出站消息。");
      if (!this.belongsToSession(account, delivery))
        throw new DomainError("not_found", "投递记录不存在。");
      if (delivery.state !== "failed" && delivery.state !== "quarantined")
        return delivery;
      const uncertainty = channelDeliveryUncertainty(delivery, account.channel);
      if (uncertainty)
        throw new DomainError("conflict", uncertainty);

      const cached = this.deliveryTextCache.get(delivery.deliveryId);
      const hasClaimedAttachments = this.outboundAttachments.hasClaimedDelivery(
        delivery.deliveryId,
      );
      const hadAttachments = Boolean(
        cached?.hasAttachments ||
          hasClaimedAttachments ||
          isAttachmentDeliveryErrorClass(delivery.errorClass),
      );
      if (hadAttachments && !hasClaimedAttachments) {
        throw new DomainError(
          "conflict",
          "原微信回复包含的暂存附件已过期或已清理，无法重推，请让智能体重新发送。",
        );
      }

      let text: string = cached?.text ?? "";
      let retryReplyToMessageId: string | null = delivery.replyToMessageId;
      const shouldCheckDeliveryKind =
        account.channel === "wechat" &&
        Boolean(delivery.replyToMessageId) &&
        delivery.runtimeEventSeq !== null &&
        delivery.errorClass === "reply-context-unavailable";
      if (
        (!text && !hadAttachments && delivery.runtimeEventSeq !== null) ||
        shouldCheckDeliveryKind
      ) {
        let retryAccess = access;
        const internalAccount = await this.findAccountByIdInternal(
          account.accountId,
        );
        if (internalAccount?.accountRole === "shared_invitee") {
          const member = internalAccount.boundMemberId
            ? await this.options.platform.getSharedMemberInternal(
                this.options.tenantId,
                internalAccount.boundMemberId,
              )
            : null;
          if (!member || member.status !== "active") {
            throw new DomainError("forbidden", "共享成员访问已暂停或已撤销。");
          }
          retryAccess = {
            principalId: member.memberPrincipalId,
            actantId: member.memberPrincipalId,
          };
        }
        const fetched = await this.options.runtime.readChannelEventForRetry(
          account.projectId,
          account.conversationId,
          delivery.runtimeEventSeq!,
          retryAccess,
        );
        if (!text && !hadAttachments) {
          text = fetched?.text ?? "";
        }
        if (
          account.channel === "wechat" &&
          fetched?.deliveryKind === "thread_delivery"
        ) {
          retryReplyToMessageId = null;
        }
      }
      if (!text.trim() && !hadAttachments)
        throw new ApplicationUnavailable(
          "未能从 Runtime 读取原回复内容。",
        );

      const claimed = await this.options.platform.claimChannelRetryInternal(
        this.options.tenantId,
        delivery,
        { actor, commandId: req.commandId },
      );
      if (claimed) await this.dispatchOutboundToGateway(
        account,
        delivery.deliveryId,
        delivery.peerId ?? account.ownerPeerId,
        delivery.deliveryMode ?? "final_reply",
        text,
        retryReplyToMessageId,
        null,
        true,
        undefined,
        delivery.attemptCount + (delivery.state === "quarantined" ? 1 : 0),
        undefined,
        {
          hasAttachments: hadAttachments,
          conversationId: cached?.conversationId ?? account.conversationId,
        },
      );

      return (await this.options.platform.findChannelDeliveryInternal(
        this.options.tenantId,
        delivery.deliveryId,
      ))!;
    });
  }

  observeEvents(
    access: AccessContext,
    scope: { loginId?: string },
    emit: (event: ChannelLiveEvent) => void,
    onClose: () => void,
    signal?: AbortSignal,
  ): () => void {
    const entry = {
      ownerPrincipalId: access.principalId,
      loginId: scope.loginId,
      emit,
      close: () => {
        if (!this.subscribers.has(entry)) return;
        this.subscribers.delete(entry);
        signal?.removeEventListener("abort", onAbort);
        onClose();
      },
    };
    const onAbort = () => entry.close();
    if (signal?.aborted) {
      onClose();
      return () => {};
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    this.subscribers.add(entry);
    emit({ type: "connected" });
    return () => entry.close();
  }

  private enrichClaimCode(account: ChannelAccountView): ChannelAccountView {
    if (account.ownerPeerId) return { ...account, claimCode: null };
    const cached = this.pendingClaimCodes.get(account.accountId);
    if (!cached || Date.now() >= cached.expiresAtMs) {
      if (cached) this.pendingClaimCodes.delete(account.accountId);
      return { ...account, claimCode: null };
    }
    if (cached.expiresAtIso !== account.claimExpiresAt)
      return { ...account, claimCode: null };
    return {
      ...account,
      claimCode: cached.code,
      claimExpiresAt: cached.expiresAtIso,
    };
  }

  private requireOwnedLogin(
    access: AccessContext,
    loginId: string,
  ): ActiveLoginEntry {
    const entry = this.activeLogins.get(loginId);
    if (!entry) throw new DomainError("not_found", "登录会话不存在或已过期。");
    if (entry.ownerPrincipalId !== access.principalId)
      throw new DomainError("forbidden", "无权访问该通道登录会话。");
    return entry;
  }

  private mapGatewayLoginSnapshot(
    raw: GatewayLoginStatePayload,
  ): ChannelLoginSnapshot {
    switch (raw.status) {
      case "qr_ready":
        return {
          loginId: raw.login_id,
          channel: raw.channel,
          mode: raw.mode,
          status: raw.status,
          qrUrl: raw.qr_url,
          ...(raw.page_url ? { pageUrl: raw.page_url } : {}),
          expiresInSecs: raw.expires_in_secs,
        };
      case "scanned":
        return {
          loginId: raw.login_id,
          channel: raw.channel,
          mode: raw.mode,
          status: raw.status,
          ...(raw.hint ? { hint: raw.hint } : {}),
        };
      case "verify_code_required":
        return {
          loginId: raw.login_id,
          channel: raw.channel,
          mode: raw.mode,
          status: raw.status,
          retry: raw.retry,
        };
      case "confirmed":
        return {
          loginId: raw.login_id,
          channel: raw.channel,
          mode: raw.mode,
          status: raw.status,
          externalAccountId: raw.external_account_id,
          ...(raw.display_name ? { displayName: raw.display_name } : {}),
          ...(raw.owner_peer_id ? { ownerPeerId: raw.owner_peer_id } : {}),
        };
      case "failed":
        return {
          loginId: raw.login_id,
          channel: raw.channel,
          mode: raw.mode,
          status: raw.status,
          message: raw.message,
        };
      default:
        return {
          loginId: raw.login_id,
          channel: raw.channel,
          mode: raw.mode,
          status: raw.status,
        };
    }
  }

  private mergeConfirmedFields(
    next: ChannelLoginSnapshot,
    entry: ActiveLoginEntry,
  ): ChannelLoginSnapshot {
    if (next.status !== "confirmed" || !entry.accountId) return next;
    const pending = this.pendingClaimCodes.get(entry.accountId);
    const current =
      pending &&
      pending.ownerPrincipalId === entry.ownerPrincipalId &&
      pending.expiresAtMs > Date.now()
        ? pending
        : null;
    return {
      ...next,
      accountId: entry.accountId,
      conversationId: entry.snapshot.conversationId,
      projectId: entry.snapshot.projectId,
      claimCode: current?.code ?? null,
      claimExpiresAt: current?.expiresAtIso ?? null,
    };
  }

  private broadcastToOwner(
    ownerPrincipalId: string,
    event: ChannelLiveEvent,
    loginId?: string,
  ) {
    for (const sub of [...this.subscribers]) {
      if (sub.ownerPrincipalId !== ownerPrincipalId) continue;
      if (sub.loginId && loginId && sub.loginId !== loginId) continue;
      try {
        sub.emit(event);
      } catch {
        sub.close();
      }
    }
  }

  private scheduleGatewayReconnect(): void {
    if (!this.shouldStayRunning() || this.sseReconnectTimer || this.sseDispose)
      return;
    this.sseReconnectTimer = setTimeout(() => {
      this.sseReconnectTimer = null;
      void this.ensureGatewayAndEvents().catch((err) => {
        this.options.onError?.(err, "sseReconnect");
        this.scheduleGatewayReconnect();
      });
    }, 1500);
    this.sseReconnectTimer.unref?.();
  }

  private async ensureGatewayAndEvents(): Promise<void> {
    if (this.stopped) return;
    await this.options.supervisor.ensureRunning();
    if (this.sseDispose || this.stopped) return;
    if (this.sseConnecting) return this.sseConnecting;
    let disconnected = false;
    this.sseConnecting = this.options.supervisor
      .subscribeEvents({
        lastEventId: this.lastSseEventId,
        onEvent: async (id, event) => {
          if (id) this.lastSseEventId = id;
          try {
            await this.handleGatewayEvent(event);
          } catch (err) {
            this.options.onError?.(err, `gatewayEvent:${event.type}`);
          }
        },
        onDisconnect: () => {
          disconnected = true;
          this.sseDispose = null;
          this.scheduleGatewayReconnect();
        },
      })
      .then((dispose) => {
        if (this.stopped || disconnected) {
          dispose();
          return;
        }
        this.sseDispose = dispose;
      })
      .finally(() => {
        this.sseConnecting = null;
      });
    return this.sseConnecting;
  }

  private async startRunnableAccountsAndListeners(): Promise<void> {
    let cursor: string | undefined;
    const seenActive = new Set<string>();
    while (!this.stopped) {
      const page = await this.options.platform.listRunnableChannelAccounts(
        this.options.tenantId,
        { limit: 50, afterAccountId: cursor },
      );
      for (const account of page.accounts) {
        if (this.stopped) return;
        seenActive.add(account.accountId);
        this.activeAccountIds.add(account.accountId);
        try {
          await this.options.supervisor.startAccount(
            account.channel,
            account.externalAccountId,
          );
        } catch (error) {
          await this.handleStatusUpdate(
            account.channel,
            account.externalAccountId,
            "error",
            error instanceof Error ? error.message : "通道启动失败",
          );
        }
        await this.attachRuntimeOutboundListener(account);
      }
      if (!page.hasMore || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
    if (!this.stopped) {
      for (const id of this.activeAccountIds) {
        if (!seenActive.has(id) && !this.runtimeListeners.has(id)) {
          let hasKey = false;
          for (const key of this.runtimeListeners.keys()) {
            if (key.startsWith(`${id}:`)) {
              hasKey = true;
              break;
            }
          }
          if (!hasKey) this.activeAccountIds.delete(id);
        }
      }
    }
  }

  private async recoverPendingDeliveries(startedAt: string): Promise<void> {
    let after: { updatedAt: string; deliveryId: string } | undefined;
    while (!this.stopped) {
      const page = await this.options.platform.listPendingChannelDeliveries(
        this.options.tenantId,
        { limit: 50, after, through: startedAt },
      );
      for (const item of page.deliveries) {
        if (this.stopped) return;
        if (
          item.direction !== "outbound" ||
          item.runtimeEventSeq === null ||
          !item.peerId
        ) {
          continue;
        }
        // Lookup owning account safely via internal account lookup.
        const accounts = await this.findAccountByIdInternal(item.accountId);
        if (accounts && (accounts.channel === "wechat" ||
          item.state !== "pending" || !item.deliveryId.startsWith("deliv_v2_"))) {
          // Even a legacy pending row may already have left the gateway.
          // A lost final receipt isn't evidence that nothing was sent.
          try {
            await this.settleUnconfirmedDelivery(accounts, item.deliveryId, "restart", item.attemptCount);
          } catch (err) {
            this.options.onError?.(err, "recoverChannelReceipt");
          }
          continue;
        }
        if (
          !accounts ||
          !this.belongsToSession(accounts, item) ||
          !this.canAutoSend(accounts, item.origin)
        ) {
          continue;
        }
        const ownerAccess = this.options.resolveOwnerAccess(
          accounts.ownerPrincipalId,
        );
        if (!ownerAccess || !(await this.options.humanIsCurrent(ownerAccess))) {
          continue;
        }
        let readerAccess: AccessContext = ownerAccess;
        if (accounts.accountRole === "shared_invitee") {
          const member = accounts.boundMemberId
            ? await this.options.platform.getSharedMemberInternal(
                this.options.tenantId,
                accounts.boundMemberId,
              )
            : null;
          if (!member || member.status !== "active") {
            continue;
          }
          readerAccess = {
            principalId: member.memberPrincipalId,
            actantId: member.memberPrincipalId,
          };
        }
        try {
          const eventData = await this.options.runtime.readChannelEventForRetry(
            accounts.projectId,
            accounts.conversationId,
            item.runtimeEventSeq,
            readerAccess,
          );
          if (!eventData) {
            await this.options.platform.updateChannelDeliveryStateInternal(
              this.options.tenantId,
              item.deliveryId,
              { state: "failed", errorClass: "runtime_event_missing" },
            );
            continue;
          }
          await this.dispatchOutboundToGateway(
            accounts,
            item.deliveryId,
            item.peerId,
            item.deliveryMode ??
              (eventData.kind === "error" ? "error_notice" : "final_reply"),
            eventData.text,
            accounts.channel === "wechat" &&
              eventData.deliveryKind === "thread_delivery"
              ? null
              : item.replyToMessageId,
            null,
            false,
            item.origin,
            item.attemptCount,
            item,
          );
        } catch (err) {
          this.options.onError?.(err, `recoverPendingDeliveries:${item.deliveryId}`);
        }
      }
      if (!page.hasMore || !page.nextCursor) break;
      after = page.nextCursor;
    }
  }

  private async findAccountByIdInternal(accountId: string) {
    return this.options.platform.getChannelAccountInternal(
      this.options.tenantId,
      accountId,
    );
  }

  private belongsToSession(
    account: ChannelAccountView & { accountRole?: "owner" | "shared_invitee" },
    delivery: ChannelDeliveryView,
  ) {
    if (delivery.accountId !== account.accountId) return false;
    if (account.accountRole === "shared_invitee") {
      return (
        delivery.peerId === account.ownerPeerId &&
        delivery.runtimeSessionId ===
          this.options.runtime.channelSessionId(
            account.projectId,
            account.conversationId,
          )
      );
    }
    return (
      delivery.peerId === account.ownerPeerId &&
      delivery.runtimeSessionId ===
        this.options.runtime.channelSessionId(
          account.projectId,
          account.conversationId,
        )
    );
  }

  private canAutoSend(
    account: ChannelAccountView,
    origin: ChannelDeliveryView["origin"],
  ): boolean {
    return (
      !this.stopped &&
      account.status !== "paused" &&
      !!account.ownerPeerId &&
      account.autoReply &&
      (origin === "im" || account.syncUiReplies)
    );
  }

  private async stillAllowed(
    account: ChannelAccountView,
    origin: ChannelDeliveryView["origin"],
    sharedMemberId?: string,
  ) {
    const live = await this.findAccountByIdInternal(account.accountId);
    if (sharedMemberId) {
      if (!live || live.status === "paused" || !live.autoReply) return false;
      const member = await this.options.platform.getSharedMemberInternal(
        this.options.tenantId,
        sharedMemberId,
      );
      if (!member || member.status !== "active") return false;
      const access = this.options.resolveOwnerAccess(live.ownerPrincipalId);
      return (
        !!access && (await this.options.humanIsCurrent(access)) && !this.stopped
      );
    }
    if (
      !live ||
      live.ownerPeerId !== account.ownerPeerId ||
      !this.canAutoSend(live, origin)
    )
      return false;
    const access = this.options.resolveOwnerAccess(live.ownerPrincipalId);
    return (
      !!access && (await this.options.humanIsCurrent(access)) && !this.stopped
    );
  }

  private async handleGatewayEvent(event: GatewaySseEvent): Promise<void> {
    if (this.stopped) return;
    switch (event.type) {
      case "login_update": {
        const entry = this.activeLogins.get(event.login_id);
        if (!entry) {
          this.earlyLoginSnapshots.set(event.login_id, event);
          while (this.earlyLoginSnapshots.size > 32) {
            this.earlyLoginSnapshots.delete(
              this.earlyLoginSnapshots.keys().next().value!,
            );
          }
          return;
        }
        entry.snapshot = this.mergeConfirmedFields(
          this.mapGatewayLoginSnapshot(event),
          entry,
        );
        if (event.status === "confirmed") {
          await this.finalizeConfirmedLogin(entry, event);
        } else {
          this.broadcastToOwner(
            entry.ownerPrincipalId,
            { type: "login_update", snapshot: entry.snapshot },
            entry.loginId,
          );
        }
        return;
      }
      case "account_status": {
        await this.handleStatusUpdate(
          event.channel,
          event.external_account_id,
          event.status,
          event.last_error ?? null,
        );
        return;
      }
      case "inbound_message": {
        await this.handleInboundMessage(event);
        return;
      }
      case "delivery_receipt": {
        await this.handleDeliveryReceipt(event);
        return;
      }
    }
  }

  private async finalizeConfirmedLogin(
    entry: ActiveLoginEntry,
    confirmed: Extract<GatewayLoginStatePayload, { status: "confirmed" }>,
  ): Promise<void> {
    if (entry.accountId) return;
    if (entry.finalizing) return entry.finalizing;

    entry.finalizing = (async () => {
      if (!(await this.options.humanIsCurrent(entry.ownerAccess))) {
        throw new DomainError("forbidden", "登录用户身份已失效。");
      }

      if (entry.purpose === "shared_invitee" && entry.memberId) {
        const peerId = confirmed.owner_peer_id ?? confirmed.external_account_id;
        const bound =
          await this.options.platform.bindSharedInviteeWechatAccountInternal({
            tenantId: this.options.tenantId,
            ownerPrincipalId: entry.ownerPrincipalId,
            memberId: entry.memberId,
            externalAccountId: confirmed.external_account_id,
            peerId,
            peerName: confirmed.display_name ?? null,
            credentialRef: confirmed.credential_file,
          });
        await this.stopSharedAccounts(bound.stoppedAccounts);
        entry.accountId = bound.account.accountId;
        entry.snapshot = {
          ...entry.snapshot,
          status: "confirmed",
          accountId: bound.account.accountId,
          conversationId: bound.account.conversationId,
          projectId: bound.account.projectId,
          ownerPeerId: peerId,
        };
        this.activeAccountIds.add(bound.account.accountId);
        this.stayRunning = true;
        try {
          await this.options.supervisor.startAccount(
            bound.account.channel,
            bound.account.externalAccountId,
          );
        } catch (err) {
          await this.handleStatusUpdate(
            bound.account.channel,
            bound.account.externalAccountId,
            "error",
            err instanceof Error ? err.message : "启动受邀人微信通道失败",
          );
        }
        await this.attachRuntimeOutboundListener(bound.account, {
          conversationId: bound.member.dialogueConversationId,
          projectId: bound.member.dialogueProjectId,
          targetPeerId: peerId,
          listenerAccess: {
            principalId: bound.member.memberPrincipalId,
            actantId: bound.member.memberPrincipalId,
          },
          memberId: bound.member.memberId,
        });
        this.options.onSharingChanged?.(
          entry.ownerPrincipalId,
          `wechat_bound:${bound.member.memberId}`,
        );
        this.broadcastToOwner(
          entry.ownerPrincipalId,
          { type: "login_update", snapshot: entry.snapshot },
          entry.loginId,
        );
        return;
      }

      const runtimePrincipalId = this.options.runtime.usesTrustedGateway
        ? this.options.runtime.principalId(entry.ownerAccess.principalId)
        : entry.ownerAccess.principalId;

      await this.options.human.withSession(
        entry.ownerAccess,
        () => {},
        async (actor) => {
          await this.options.platform.ensureOwnerBootstrapIdentity(actor, {
            runtimePrincipalId,
            providerKind: this.options.runtime.isTeamWorkspace
              ? "team"
              : "local",
          });
        },
      );

      let ownerPeerId: string | null = confirmed.owner_peer_id ?? null;
      if (!ownerPeerId && confirmed.channel === "wechat") {
        // Personal iLink WeChat bot is owned by the scanned user ID itself.
        ownerPeerId = confirmed.external_account_id;
      }
      let claimCode: string | null = null;
      let claimExpiresAt: string | null = null;
      let expiresAtMs = 0;
      if (!ownerPeerId) {
        claimCode = String(randomInt(100000, 1000000));
        expiresAtMs = Date.now() + CLAIM_TTL_MS;
        claimExpiresAt = new Date(expiresAtMs).toISOString();
      }

      const trimmedDisplayName = confirmed.display_name?.trim();

      const account = await this.options.human.withSession(
        entry.ownerAccess,
        () => {},
        async (actor) => {
          let displayLabel = trimmedDisplayName || "";
          if (!displayLabel) {
            const page = await this.options.platform.listChannelAccounts(actor, {
              limit: 50,
            });
            const existing = page.accounts.find(
              (acc) =>
                acc.channel === confirmed.channel &&
                acc.externalAccountId === confirmed.external_account_id,
            );
            if (existing?.displayName.trim()) {
              displayLabel = existing.displayName;
            } else {
              const baseTitle = CHANNEL_DISPLAY_TITLES[confirmed.channel];
              const usedNames = new Set(
                page.accounts.map((acc) => acc.displayName.trim()),
              );
              if (!usedNames.has(baseTitle)) {
                displayLabel = baseTitle;
              } else {
                let index = 2;
                while (usedNames.has(`${baseTitle} ${index}`)) {
                  index += 1;
                }
                displayLabel = `${baseTitle} ${index}`;
              }
            }
          }
          return this.options.platform.ensureChannelAccount(actor, {
            channel: confirmed.channel,
            externalAccountId: confirmed.external_account_id,
            displayName: displayLabel,
            credentialRef: confirmed.credential_file,
            runtimePrincipalId,
            ownerPeerId,
            ownerPeerName: confirmed.display_name ?? null,
            claimCode,
            claimExpiresAt,
          });
        },
      );

      if (account.ownerPeerId) {
        ownerPeerId = account.ownerPeerId;
        claimCode = null;
        claimExpiresAt = null;
      }
      if (claimCode && claimExpiresAt) {
        this.pendingClaimCodes.set(account.accountId, {
          ownerPrincipalId: entry.ownerPrincipalId,
          code: claimCode,
          expiresAtMs,
          expiresAtIso: claimExpiresAt,
        });
      } else {
        this.pendingClaimCodes.delete(account.accountId);
      }

      entry.accountId = account.accountId;
      entry.snapshot = {
        ...entry.snapshot,
        status: "confirmed",
        accountId: account.accountId,
        conversationId: account.conversationId,
        projectId: account.projectId,
        ...(ownerPeerId ? { ownerPeerId } : {}),
        claimCode,
        claimExpiresAt,
      };
      this.activeAccountIds.add(account.accountId);
      this.stayRunning = true;

      try {
        await this.options.supervisor.startAccount(
          account.channel,
          account.externalAccountId,
        );
      } catch (err) {
        await this.handleStatusUpdate(
          account.channel,
          account.externalAccountId,
          "error",
          err instanceof Error ? err.message : "启动通道失败",
        );
      }

      await this.attachRuntimeOutboundListener({
        ...account,
        ownerPrincipalId: entry.ownerPrincipalId,
      });

      this.broadcastToOwner(
        entry.ownerPrincipalId,
        { type: "login_update", snapshot: entry.snapshot },
        entry.loginId,
      );
      this.broadcastToOwner(entry.ownerPrincipalId, {
        type: "account_status",
        accountId: account.accountId,
        channel: account.channel,
        status: account.status,
        lastError: account.lastError,
      });
    })().catch((err) => {
      this.options.onError?.(err, `finalizeConfirmedLogin:${entry.loginId}`);
      entry.snapshot = {
        ...entry.snapshot,
        status: "failed",
        message: err instanceof Error ? err.message : "完成通道绑定失败。",
      };
      if (entry.purpose === "shared_invitee" && entry.memberId) {
        this.options.onSharingChanged?.(
          entry.ownerPrincipalId,
          `wechat_failed:${entry.memberId}`,
        );
      }
      this.broadcastToOwner(
        entry.ownerPrincipalId,
        { type: "login_update", snapshot: entry.snapshot },
        entry.loginId,
      );
    });

    return entry.finalizing;
  }

  private async handleStatusUpdate(
    channel: ChannelKind,
    externalAccountId: string,
    status: Exclude<ChannelAccountView["status"], "paused">,
    lastError: string | null,
  ): Promise<void> {
    const account =
      await this.options.platform.findActiveChannelAccountByExternal(
        this.options.tenantId,
        channel,
        externalAccountId,
      );
    if (!account) return;
    const result =
      await this.options.platform.updateChannelAccountStatusInternal(
        this.options.tenantId,
        account.accountId,
        status,
        lastError,
      );
    if (result?.changed) {
      this.broadcastToOwner(result.ownerPrincipalId, {
        type: "account_status",
        accountId: account.accountId,
        channel: result.channel,
        status: result.status,
        lastError: result.lastError,
      });
    }
  }

  private async handleInboundMessage(
    msg: Extract<GatewaySseEvent, { type: "inbound_message" }>,
  ): Promise<void> {
    const account =
      await this.options.platform.findActiveChannelAccountByExternal(
        this.options.tenantId,
        msg.channel,
        msg.external_account_id,
      );
    if (!account || account.status === "paused") return;

    const ownerAccess = this.options.resolveOwnerAccess(
      account.ownerPrincipalId,
    );
    if (!ownerAccess || !(await this.options.humanIsCurrent(ownerAccess))) {
      return;
    }

    // Step A: Owner claim handling when waiting for first 6-digit claim DM.
    if (account.accountRole === "owner" && !account.ownerPeerId) {
      if (msg.chat_kind !== "dm") {
        this.diagnostics.ignoredUnclaimed += 1;
        return;
      }
      const match = /^(?:\/bind\s+)?(\d{6})$/i.exec(msg.text.trim());
      if (!match) {
        this.diagnostics.ignoredUnclaimed += 1;
        await this.sendUnclaimedClaimHint(
          account,
          msg,
          "尚未完成本人验证，请直接发送 Morphz 客户端中显示的 6 位数字验证码（支持直接发送 6 位数字或 /bind 验证码）。",
          15_000,
        );
        return;
      }
      const runtimePrincipalId = this.options.runtime.usesTrustedGateway
        ? this.options.runtime.principalId(ownerAccess.principalId)
        : ownerAccess.principalId;
      const claimResult =
        await this.options.platform.claimChannelAccountOwner(
          this.options.tenantId,
          {
            accountId: account.accountId,
            peerId: msg.peer_id,
            peerName: msg.peer_name ?? null,
            runtimePrincipalId,
            verifiedBy: "claim_code",
            claimCode: match[1]!,
          },
        );
      if (!claimResult.claimed) {
        this.diagnostics.ignoredUnclaimed += 1;
        const hintText =
          claimResult.reason === "expired" ||
          claimResult.reason === "no_claim_pending"
            ? "验证码已失效，请在 Morphz 客户端点击「刷新验证码」后重新发送给我。"
            : "验证码不正确，请核对 Morphz 客户端中最新的 6 位数字验证码后重试。";
        await this.sendUnclaimedClaimHint(account, msg, hintText, 3_000);
        return;
      }
      this.pendingClaimCodes.delete(account.accountId);
      this.clearClaimHintsForAccount(account.accountId);
      this.broadcastToOwner(account.ownerPrincipalId, {
        type: "owner_claimed",
        accountId: account.accountId,
        channel: account.channel,
        ownerPeerId: msg.peer_id,
        conversationId: account.conversationId,
        projectId: account.projectId,
      });
      await this.options.supervisor
        .deliverOutbound({
          delivery_id: `claim_ack_${randomUUID().slice(0, 12)}`,
          channel: account.channel,
          external_account_id: account.externalAccountId,
          peer_id: msg.peer_id,
          chat_kind: "dm",
          mode: "proactive_text",
          text: "已绑定 Morphz 个人对话，现在可以直接在这里向我发消息了。",
          ...(msg.reply_turn_id
            ? { reply_to_message_id: msg.reply_turn_id }
            : {}),
        })
        .catch(() => {});
      return;
    }

    // Step B: Route shared invitees (dedicated WeChat or claimed Bot peer) vs Owner.
    if (!account.allowGroups && msg.chat_kind !== "dm") {
      this.diagnostics.ignoredGroupV1 += 1;
      return;
    }

    let routeProjectId = account.projectId;
    let routeConversationId = account.conversationId;
    let routeAccess: AccessContext = ownerAccess;
    let routeMemberId: string | null = null;
    let isSharedMemberRoute = false;

    if (account.accountRole === "shared_invitee") {
      isSharedMemberRoute = true;
      if (!account.boundMemberId || msg.chat_kind !== "dm") {
        this.diagnostics.ignoredNonOwner += 1;
        return;
      }
      const member = await this.options.platform.getSharedMemberInternal(
        this.options.tenantId,
        account.boundMemberId,
      );
      if (!member || member.status !== "active") {
        this.diagnostics.ignoredNonOwner += 1;
        await this.options.supervisor
          .deliverOutbound({
            delivery_id: `shblk_${randomUUID().slice(0, 12)}`,
            channel: account.channel,
            external_account_id: account.externalAccountId,
            peer_id: msg.peer_id,
            chat_kind: "dm",
            mode: "proactive_text",
            text:
              member?.status === "paused"
                ? "你的共享访问已暂时停用，请联系主人恢复。"
                : "当前共享访问已失效。",
            ...(msg.reply_turn_id
              ? { reply_to_message_id: msg.reply_turn_id }
              : {}),
          })
          .catch(() => {});
        return;
      }
      const quota =
        await this.options.platform.checkAndConsumeSharedQuotaInternal({
          tenantId: this.options.tenantId,
          memberId: member.memberId,
          consume: false,
        });
      if (!quota.allowed) {
        await this.options.supervisor
          .deliverOutbound({
            delivery_id: `shqta_${randomUUID().slice(0, 12)}`,
            channel: account.channel,
            external_account_id: account.externalAccountId,
            peer_id: msg.peer_id,
            chat_kind: "dm",
            mode: "proactive_text",
            text:
              quota.reason === "daily_limit"
                ? "今日使用次数已达上限，请明天再试。"
                : quota.reason === "monthly_limit"
                  ? "本月使用次数已达上限，请联系主人调整。"
                  : "当前共享访问暂不可用。",
            ...(msg.reply_turn_id
              ? { reply_to_message_id: msg.reply_turn_id }
              : {}),
          })
          .catch(() => {});
        return;
      }
      routeProjectId = member.dialogueProjectId;
      routeConversationId = member.dialogueConversationId;
      routeAccess = {
        principalId: member.memberPrincipalId,
        actantId: member.memberPrincipalId,
      };
      routeMemberId = member.memberId;
    } else if (msg.peer_id !== account.ownerPeerId) {
      // Check if this non-owner peer is a claimed shared member on a shared Bot.
      const existingBinding =
        msg.chat_kind === "dm"
          ? await this.options.platform.findChannelPeerBindingInternal(
              this.options.tenantId,
              account.accountId,
              msg.peer_id,
            )
          : null;
      if (existingBinding) {
        if (existingBinding.state !== "active") {
          this.diagnostics.ignoredNonOwner += 1;
          return;
        }
        const member =
          await this.options.platform.findSharedMemberByConversationInternal(
            this.options.tenantId,
            existingBinding.conversationId,
          );
        if (!member || member.status !== "active") {
          this.diagnostics.ignoredNonOwner += 1;
          await this.options.supervisor
            .deliverOutbound({
              delivery_id: `shblk_${randomUUID().slice(0, 12)}`,
              channel: account.channel,
              external_account_id: account.externalAccountId,
              peer_id: msg.peer_id,
              chat_kind: "dm",
              mode: "proactive_text",
              text:
                member?.status === "paused"
                  ? "你的共享访问已暂时停用，请联系主人恢复。"
                  : "当前共享访问已失效。",
              ...(msg.reply_turn_id
                ? { reply_to_message_id: msg.reply_turn_id }
                : {}),
            })
            .catch(() => {});
          return;
        }
        const quota =
          await this.options.platform.checkAndConsumeSharedQuotaInternal({
            tenantId: this.options.tenantId,
            memberId: member.memberId,
            consume: false,
          });
        if (!quota.allowed) {
          await this.options.supervisor
            .deliverOutbound({
              delivery_id: `shqta_${randomUUID().slice(0, 12)}`,
              channel: account.channel,
              external_account_id: account.externalAccountId,
              peer_id: msg.peer_id,
              chat_kind: "dm",
              mode: "proactive_text",
              text:
                quota.reason === "daily_limit"
                  ? "今日使用次数已达上限，请明天再试。"
                  : quota.reason === "monthly_limit"
                    ? "本月使用次数已达上限，请联系主人调整。"
                    : "当前共享访问暂不可用。",
              ...(msg.reply_turn_id
                ? { reply_to_message_id: msg.reply_turn_id }
                : {}),
            })
            .catch(() => {});
          return;
        }
        isSharedMemberRoute = true;
        routeProjectId = member.dialogueProjectId;
        routeConversationId = member.dialogueConversationId;
        routeAccess = {
          principalId: member.memberPrincipalId,
          actantId: member.memberPrincipalId,
        };
        routeMemberId = member.memberId;
      } else {
        // Attempt 6-digit shared invitation code redemption for DM senders.
        const inviteCode =
          msg.chat_kind === "dm" ? extractSharedInviteCode(msg.text) : null;
        if (inviteCode) {
          const claimed =
            await this.options.platform.claimSharedInvitationByCodeInternal({
              tenantId: this.options.tenantId,
              accountId: account.accountId,
              channel: account.channel,
              externalAccountId: account.externalAccountId,
              peerId: msg.peer_id,
              peerName: msg.peer_name ?? null,
              claimCode: inviteCode,
            });
          if (claimed) {
            await this.attachRuntimeOutboundListener(account, {
              conversationId: claimed.member.dialogueConversationId,
              projectId: claimed.member.dialogueProjectId,
              targetPeerId: msg.peer_id,
              listenerAccess: {
                principalId: claimed.member.memberPrincipalId,
                actantId: claimed.member.memberPrincipalId,
              },
              memberId: claimed.member.memberId,
            });
            this.options.onSharingChanged?.(
              account.ownerPrincipalId,
              `invite_claimed:${claimed.member.memberId}`,
            );
            await this.options.supervisor
              .deliverOutbound({
                delivery_id: `shack_${randomUUID().slice(0, 12)}`,
                channel: account.channel,
                external_account_id: account.externalAccountId,
                peer_id: msg.peer_id,
                chat_kind: "dm",
                mode: "proactive_text",
                text: "已成功接入共享智能体，现在可以直接向我发消息了。",
                ...(msg.reply_turn_id
                  ? { reply_to_message_id: msg.reply_turn_id }
                  : {}),
              })
              .catch(() => {});
            return;
          }
        }
        if (!account.allowExternalPeers) {
          this.diagnostics.ignoredNonOwner += 1;
          return;
        }
      }
    }

    // Step B.5: Intercept strict owner-DM WeChat one-time approval short-code commands
    // BEFORE runtime listener attachment, typing indicators, or enqueuePlatformInput.
    if (
      this.options.approvalChallenges &&
      msg.attachments.length === 0 &&
      this.isPersonalOwnerWeChatDm(
        account,
        ownerAccess,
        msg.peer_id,
        msg.chat_kind,
        isSharedMemberRoute,
      )
    ) {
      const approvalCmd = parseWeChatApprovalCommand(msg.text);
      if (approvalCmd) {
        const inbound = await this.options.platform.recordInboundChannelDelivery(
          this.options.tenantId,
          {
            accountId: account.accountId,
            conversationId: account.conversationId,
            peerId: msg.peer_id,
            externalMessageId: msg.external_message_id ?? null,
            replyToMessageId: msg.reply_turn_id || null,
          },
        );
        if (!inbound.inserted) {
          this.diagnostics.deduplicatedInbound += 1;
          return;
        }
        if (!(await this.options.humanIsCurrent(ownerAccess))) return;
        const replyOpts = {
          ...(account.channel === "wechat" ? { keep_reply_context: true } : {}),
          ...(msg.reply_turn_id
            ? { reply_to_message_id: msg.reply_turn_id }
            : {}),
        };
        const claim =
          this.options.approvalChallenges.claimChannelApprovalChallenge({
            accountId: account.accountId,
            ownerPeerId: msg.peer_id,
            principalId: ownerAccess.principalId,
            code: approvalCmd.code,
          });
        if (claim.status !== "claimed") {
          const text =
            claim.status === "already_used"
              ? `审批码 ${approvalCmd.code} 已使用，无需重复操作。`
              : claim.status === "expired"
                ? `审批码 ${approvalCmd.code} 已过期，请在 Morphz 客户端处理或等待新的审批提示。`
                : claim.status === "locked"
                  ? "连续输入错误次数过多，当前审批码已锁定，请在 Morphz 客户端处理。"
                  : claim.status === "invalid_code"
                    ? `审批码 ${approvalCmd.code} 不正确，请核对最新审批提示（还可尝试 ${claim.remainingAttempts} 次）。`
                    : `未找到有效的审批码 ${approvalCmd.code}，请确认最新审批提示或在 Morphz 客户端处理。`;
          await this.options.supervisor
            .deliverOutbound({
              delivery_id: `aprr_${randomUUID().slice(0, 12)}`,
              channel: account.channel,
              external_account_id: account.externalAccountId,
              peer_id: msg.peer_id,
              chat_kind: "dm",
              mode: "proactive_text",
              text,
              ...replyOpts,
            })
            .catch(() => {});
          return;
        }

        const liveAccount =
          await this.options.platform.findActiveChannelAccountByConversationInternal(
            this.options.tenantId,
            account.conversationId,
          );
        if (
          !liveAccount ||
          liveAccount.accountId !== account.accountId ||
          liveAccount.ownerPeerId !== msg.peer_id ||
          !(await this.options.humanIsCurrent(ownerAccess))
        ) {
          return;
        }

        let decided = 0;
        let alreadyResolved = 0;
        let changed = 0;
        let unsupportedPrincipal = 0;
        let failed = 0;
        for (const item of claim.challenge.items) {
          try {
            const live = await this.options.runtime.readChannelSessionApproval(
              claim.challenge.sessionId,
              item.approvalId,
              ownerAccess,
            );
            if (!live || live.status !== "pending_human") {
              alreadyResolved += 1;
              continue;
            }
            if (
              live.action.kind === "tool_operation" &&
              live.action.tool === "request_secret"
            ) {
              changed += 1;
              continue;
            }
            if (
              live.revision !== item.expectedRevision ||
              computeChannelApprovalFingerprint(live) !== item.fingerprint
            ) {
              changed += 1;
              continue;
            }
            if (
              approvalCmd.decision === "allow_principal" &&
              !live.available_scopes.includes("principal")
            ) {
              unsupportedPrincipal += 1;
              continue;
            }
            await this.options.runtime.decideChannelSessionApproval(
              claim.challenge.sessionId,
              item.approvalId,
              live.revision,
              approvalCmd.decision,
              ownerAccess,
              approvalCmd.decision === "allow_principal"
                ? item.isAppInteraction === true
                : undefined,
            );
            decided += 1;
          } catch {
            const recheck = await this.options.runtime
              .readChannelSessionApproval(
                claim.challenge.sessionId,
                item.approvalId,
                ownerAccess,
              )
              .catch(() => null);
            if (!recheck || recheck.status !== "pending_human") {
              alreadyResolved += 1;
            } else {
              failed += 1;
            }
          }
        }
        const total = claim.challenge.items.length;
        const actionText =
          approvalCmd.decision === "allow_principal"
            ? "已全局允许"
            : approvalCmd.decision === "allow_once"
              ? "已允许一次"
              : "已拒绝";
        let receiptText: string;
        if (decided === total) {
          receiptText =
            total === 1
              ? `${actionText}，任务将继续处理。`
              : `${actionText}全部 ${total} 项授权请求，任务将继续处理。`;
          if (approvalCmd.decision === "deny") {
            receiptText =
              total === 1 ? "已拒绝此次授权请求。" : `已拒绝全部 ${total} 项授权请求。`;
          }
        } else {
          const parts: string[] = [];
          if (decided > 0) parts.push(`${actionText} ${decided} 项`);
          if (alreadyResolved > 0) parts.push(`已提前处理 ${alreadyResolved} 项`);
          if (unsupportedPrincipal > 0)
            parts.push(`不支持全局允许 ${unsupportedPrincipal} 项`);
          if (changed > 0) parts.push(`请求内容已变更未提交 ${changed} 项`);
          if (failed > 0) parts.push(`提交失败 ${failed} 项`);
          receiptText = `审批处理结果：${parts.join("，")}。${
            unsupportedPrincipal > 0 || changed > 0 || failed > 0
              ? "未完成的项请在 Morphz 客户端核对处理。"
              : ""
          }`;
        }
        await this.options.supervisor
          .deliverOutbound({
            delivery_id: `aprc_${randomUUID().slice(0, 12)}`,
            channel: liveAccount.channel,
            external_account_id: liveAccount.externalAccountId,
            peer_id: msg.peer_id,
            chat_kind: "dm",
            mode: "proactive_text",
            text: receiptText,
            ...replyOpts,
          })
          .catch(() => {});
        return;
      }
    }

    // Step B2: Owner DM explicit policy management commands (strict exact phrases only).
    if (
      msg.attachments.length === 0 &&
      this.isPersonalOwnerWeChatDm(
        account,
        ownerAccess,
        msg.peer_id,
        msg.chat_kind,
        isSharedMemberRoute,
      )
    ) {
      const policyCmd = parseWeChatOwnerPolicyCommand(msg.text);
      if (policyCmd) {
        const inbound = await this.options.platform.recordInboundChannelDelivery(
          this.options.tenantId,
          {
            accountId: account.accountId,
            conversationId: account.conversationId,
            peerId: msg.peer_id,
            externalMessageId: msg.external_message_id ?? null,
            replyToMessageId: msg.reply_turn_id || null,
          },
        );
        if (!inbound.inserted) {
          this.diagnostics.deduplicatedInbound += 1;
          return;
        }
        if (!(await this.options.humanIsCurrent(ownerAccess))) return;
        const replyOpts = {
          ...(account.channel === "wechat" ? { keep_reply_context: true } : {}),
          ...(msg.reply_turn_id
            ? { reply_to_message_id: msg.reply_turn_id }
            : {}),
        };
        const modeLabel = (mode: string | null | undefined) =>
          mode === "full_access"
            ? "完全访问"
            : mode === "auto_review"
              ? "自动审查"
              : mode === "request_approval"
                ? "普通审批"
                : mode === "custom"
                  ? "自定义"
                  : "未设置";
        let text: string | undefined;
        try {
          if (policyCmd === "status") {
            const [pref, policy, leasesPage] = await Promise.all([
              this.options.ownerApproval?.(ownerAccess.principalId).catch(() => undefined),
              typeof this.options.runtime.readPrincipalPolicy === "function"
                ? this.options.runtime.readPrincipalPolicy(ownerAccess).catch(() => null)
                : Promise.resolve(null),
              typeof this.options.runtime.listPrincipalCapabilityLeases === "function"
                ? this.options.runtime
                    .listPrincipalCapabilityLeases(ownerAccess, {
                      activeOnly: true,
                      limit: 50,
                    })
                    .catch(() => null)
                : Promise.resolve(null),
            ]);
            const dirs = this.options.ownerDirectories?.(ownerAccess) ?? [];
            const effectiveMode =
              policy?.effective_permission_mode ??
              (typeof pref === "string" ? pref : undefined);
            const leaseText =
              leasesPage && leasesPage.supported
                ? `${leasesPage.leases.length}${leasesPage.hasMore ? "+" : ""} 条有效`
                : "暂不可用";
            const dirText =
              dirs.length > 0
                ? `${dirs.length} 个（${dirs.slice(0, 3).map((d) => d.name).join("、")}${dirs.length > 3 ? " 等" : ""}）`
                : "0 个";
            text = [
              `当前权限：${modeLabel(effectiveMode)}（桌面端与微信本人私聊统一生效）`,
              `持久授权：${leaseText}`,
              `全局目录：${dirText}`,
              "常用指令：开启完全访问、关闭完全访问、撤销全部权限",
            ].join("\n");
          } else if (policyCmd === "full_access" || policyCmd === "request_approval") {
            if (!this.options.updateOwnerApproval) {
              text = "当前运行环境不支持从微信修改默认审批策略，请在 Morphz 桌面端「设置 → 权限」调整。";
            } else {
              await this.options.updateOwnerApproval(ownerAccess, policyCmd);
              text =
                policyCmd === "full_access"
                  ? "已开启「完全访问」，桌面端与微信本人私聊已同步生效。"
                  : "已切换为「普通审批」，桌面端与微信本人私聊已同步生效。";
            }
          } else {
            let totalRevoked = 0;
            let hasMore = false;
            if (typeof this.options.runtime.revokePrincipalCapabilityLeases === "function") {
              for (let page = 0; page < 5; page++) {
                const res = await this.options.runtime.revokePrincipalCapabilityLeases(
                  ownerAccess,
                  "revoked_from_wechat_owner_dm",
                );
                if (!res.supported) {
                  text = "当前 Runtime 不支持撤销全局租约，请升级或在桌面端操作。";
                  break;
                }
                totalRevoked += res.revokedCount ?? 0;
                hasMore = res.hasMore === true;
                if (!hasMore) break;
              }
            }
            text ??= `已撤销 ${totalRevoked} 条持久授权${
              hasMore ? "（仍有剩余，可再次发送「撤销全部权限」继续清理）" : ""
            }。全局读写目录仍可在桌面端「设置 → 权限」管理。`;
          }
        } catch (error) {
          text = `权限操作未完成：${error instanceof Error ? error.message : "请稍后在 Morphz 桌面端重试。"}`;
        }
        await this.options.supervisor
          .deliverOutbound({
            delivery_id: `polc_${randomUUID().slice(0, 12)}`,
            channel: account.channel,
            external_account_id: account.externalAccountId,
            peer_id: msg.peer_id,
            chat_kind: "dm",
            mode: "proactive_text",
            text: text!,
            ...replyOpts,
          })
          .catch(() => {});
        return;
      }
    }

    // Step B3: Verified WeChat DM explicit stop command (`/停止`, `/取消`, `/stop`, `/cancel`).
    const isVerifiedWeChatDm =
      account.channel === "wechat" &&
      msg.chat_kind === "dm" &&
      (isSharedMemberRoute ||
        (Boolean(account.ownerPeerId) && msg.peer_id === account.ownerPeerId));
    const batchKey = `${account.accountId}:${routeConversationId}:${msg.peer_id}`;
    if (isVerifiedWeChatDm && msg.attachments.length === 0) {
      const stopCmd = parseWeChatStopCommand(msg.text);
      if (stopCmd) {
        const inbound = await this.options.platform.recordInboundChannelDelivery(
          this.options.tenantId,
          {
            accountId: account.accountId,
            conversationId: routeConversationId,
            peerId: msg.peer_id,
            externalMessageId: msg.external_message_id ?? null,
            replyToMessageId: msg.reply_turn_id || null,
          },
        );
        if (!inbound.inserted) {
          this.diagnostics.deduplicatedInbound += 1;
          return;
        }
        if (!(await this.options.humanIsCurrent(ownerAccess))) return;
        await this.enqueueRouteSubmission(batchKey, () =>
          this.handleWeChatStopCommand({
            account,
            ownerAccess,
            routeAccess,
            routeProjectId,
            routeConversationId,
            routeMemberId,
            isSharedMemberRoute,
            peerId: msg.peer_id,
            replyTurnId: msg.reply_turn_id,
            quotedPreview: msg.quoted_preview?.trim() ?? "",
            batchKey,
            stopCmd,
          }),
        );
        return;
      }
    }

    // Step B4: Verified WeChat DM explicit dispatch-mode prefix (`/并行`, `/跟进`).
    const dispatchPrefix = isVerifiedWeChatDm
      ? parseWeChatDispatchPrefix(msg.text)
      : null;
    if (
      dispatchPrefix &&
      !dispatchPrefix.body &&
      msg.attachments.length === 0 &&
      !this.pendingInboundBatches.has(batchKey)
    ) {
      const inbound = await this.options.platform.recordInboundChannelDelivery(
        this.options.tenantId,
        {
          accountId: account.accountId,
          conversationId: routeConversationId,
          peerId: msg.peer_id,
          externalMessageId: msg.external_message_id ?? null,
          replyToMessageId: msg.reply_turn_id || null,
        },
      );
      if (!inbound.inserted) {
        this.diagnostics.deduplicatedInbound += 1;
        return;
      }
      if (!(await this.options.humanIsCurrent(ownerAccess))) return;
      const hint =
        dispatchPrefix.mode === "parallel"
          ? "请在「/并行」后面附上消息内容，例如：/并行 顺便查一下明天天气"
          : "请在「/跟进」后面附上消息内容，例如：/跟进 等上一条完成后再整理总结";
      await this.options.supervisor
        .deliverOutbound({
          delivery_id: `disp_${randomUUID().slice(0, 12)}`,
          channel: account.channel,
          external_account_id: account.externalAccountId,
          peer_id: msg.peer_id,
          chat_kind: "dm",
          mode: "proactive_text",
          text: hint,
          ...(msg.reply_turn_id
            ? { reply_to_message_id: msg.reply_turn_id }
            : {}),
        })
        .catch(() => {});
      return;
    }

    // Step C: Ensure background Runtime listener is attached before submitting input.
    await this.attachRuntimeOutboundListener(
      account,
      isSharedMemberRoute
        ? {
            conversationId: routeConversationId,
            projectId: routeProjectId,
            targetPeerId: msg.peer_id,
            listenerAccess: routeAccess,
            memberId: routeMemberId ?? undefined,
          }
        : undefined,
    );

    // Step D: Inbound idempotency check in Platform ledger.
    const inbound = await this.options.platform.recordInboundChannelDelivery(
      this.options.tenantId,
      {
        accountId: account.accountId,
        conversationId: routeConversationId,
        peerId: msg.peer_id,
        externalMessageId: msg.external_message_id ?? null,
        replyToMessageId: msg.reply_turn_id || null,
      },
    );
    if (!inbound.inserted) {
      this.diagnostics.deduplicatedInbound += 1;
      return;
    }

    // Step E: Both gateway transports enter the same owner-scoped attachment
    // store. RuntimeBridge stages the bytes in this Session, even on a remote Runtime.
    const attachments: InputAttachment[] = [];
    const incoming = msg.attachments;
    for (const att of incoming.slice(0, MAX_INBOUND_ATTACHMENTS)) {
      try {
        const file = await readGatewayAttachment(
          att,
          this.options.supervisor.dataDir,
        );
        if (!file) continue;
        const name = basename(file.name.replaceAll("\\", "/"))
          .trim()
          .slice(0, 180);
        if (
          !name ||
          name === "." ||
          name === ".." ||
          /[\x00-\x1f\x7f]/.test(name)
        )
          continue;
        const stored = await this.options.human.withSession(
          routeAccess,
          () => {},
          (actor) =>
            this.options.messageAttachments.upload(
              actor,
              name,
              file.bytes,
              file.mime,
            ),
        );
        attachments.push({ assetId: stored.assetId, name, mime: stored.mime });
      } catch {
        // Reject this item only. Never expose an upstream path or payload.
      }
    }
    const rejected = incoming.length - attachments.length;
    this.diagnostics.rejectedAttachments += rejected;

    const quotedPreview = msg.quoted_preview?.trim() ?? "";
    const rawText = dispatchPrefix ? dispatchPrefix.body : msg.text.trim();
    const explicitDispatchMode = dispatchPrefix?.mode;
    if (
      incoming.length === 0 &&
      !quotedPreview &&
      !rawText &&
      rejected === 0 &&
      !(explicitDispatchMode && this.pendingInboundBatches.has(batchKey))
    ) {
      return;
    }

    const coalesceMs =
      this.options.inboundMediaCoalesceMs ?? DEFAULT_INBOUND_MEDIA_COALESCE_MS;
    const maxWaitMs =
      this.options.inboundMediaMaxWaitMs ?? DEFAULT_INBOUND_MEDIA_MAX_WAIT_MS;
    const existingBatch = this.pendingInboundBatches.get(batchKey);

    // Step F: Fast-path for plain text when no media burst buffer is active (or coalescing disabled).
    if (coalesceMs <= 0 || (incoming.length === 0 && !existingBatch)) {
      if (
        account.autoReply &&
        (TYPING_CHANNELS.has(account.channel) ||
          STREAMING_CHANNELS.has(account.channel))
      ) {
        await this.options.supervisor
          .deliverOutbound({
            delivery_id: `typing_${randomUUID().slice(0, 12)}`,
            channel: account.channel,
            external_account_id: account.externalAccountId,
            peer_id: msg.peer_id,
            chat_kind: "dm",
            mode: "typing",
            ...(msg.reply_turn_id
              ? { reply_to_message_id: msg.reply_turn_id }
              : {}),
          })
          .catch(() => {});
      }
      await this.enqueueRouteSubmission(batchKey, () =>
        this.submitInboundTurn({
          account,
          ownerAccess,
          routeAccess,
          routeProjectId,
          routeConversationId,
          routeMemberId,
          isSharedMemberRoute,
          chatKind: msg.chat_kind,
          peerId: msg.peer_id,
          latestPeerName: msg.peer_name ?? null,
          latestExternalMessageId: msg.external_message_id ?? null,
          latestReplyTurnId: msg.reply_turn_id,
          deliveryIds: [inbound.deliveryId],
          textEntries: [{ quotedPreview, rawText }],
          attachments,
          rejectedCount: rejected,
          ...(explicitDispatchMode ? { dispatchMode: explicitDispatchMode } : {}),
        }),
      );
      return;
    }

    // Trailing text message while a media burst is buffered:
    // - An explicit `/并行 <text>` or `/跟进 <text>` flushes the earlier media burst
    //   first so the new parallel/follow-up turn stays independent.
    // - Bare `/并行` or `/跟进` without body applies to the buffered media burst.
    if (incoming.length === 0 && existingBatch) {
      if (explicitDispatchMode && rawText) {
        await this.flushPendingInboundBatch(batchKey);
        if (
          account.autoReply &&
          (TYPING_CHANNELS.has(account.channel) ||
            STREAMING_CHANNELS.has(account.channel))
        ) {
          await this.options.supervisor
            .deliverOutbound({
              delivery_id: `typing_${randomUUID().slice(0, 12)}`,
              channel: account.channel,
              external_account_id: account.externalAccountId,
              peer_id: msg.peer_id,
              chat_kind: "dm",
              mode: "typing",
              ...(msg.reply_turn_id
                ? { reply_to_message_id: msg.reply_turn_id }
                : {}),
            })
            .catch(() => {});
        }
        await this.enqueueRouteSubmission(batchKey, () =>
          this.submitInboundTurn({
            account,
            ownerAccess,
            routeAccess,
            routeProjectId,
            routeConversationId,
            routeMemberId,
            isSharedMemberRoute,
            chatKind: msg.chat_kind,
            peerId: msg.peer_id,
            latestPeerName: msg.peer_name ?? null,
            latestExternalMessageId: msg.external_message_id ?? null,
            latestReplyTurnId: msg.reply_turn_id,
            deliveryIds: [inbound.deliveryId],
            textEntries: [{ quotedPreview, rawText }],
            attachments,
            rejectedCount: rejected,
            dispatchMode: explicitDispatchMode,
          }),
        );
        return;
      }
      if (explicitDispatchMode) {
        existingBatch.dispatchMode = explicitDispatchMode;
      }
      existingBatch.deliveryIds.push(inbound.deliveryId);
      existingBatch.textEntries.push({ quotedPreview, rawText });
      if (msg.external_message_id) {
        existingBatch.latestExternalMessageId = msg.external_message_id;
      }
      if (msg.reply_turn_id) {
        existingBatch.latestReplyTurnId = msg.reply_turn_id;
      }
      if (msg.peer_name) {
        existingBatch.latestPeerName = msg.peer_name;
      }
      this.diagnostics.coalescedInboundMessages += 1;
      await this.flushPendingInboundBatch(batchKey);
      return;
    }

    // Attachment message with coalescing enabled: flush existing batch first on overflow
    // or when an explicit dispatch mode differs from the buffered batch.
    if (
      existingBatch &&
      ((existingBatch.attachments.length > 0 &&
        existingBatch.attachments.length + attachments.length >
          MAX_INBOUND_ATTACHMENTS) ||
        (explicitDispatchMode &&
          existingBatch.dispatchMode !== explicitDispatchMode))
    ) {
      await this.flushPendingInboundBatch(batchKey);
    }

    let batch = this.pendingInboundBatches.get(batchKey);
    if (!batch) {
      const attachmentNames = new Set<string>();
      const disambiguated = attachments.map((att) => ({
        ...att,
        name: disambiguateAttachmentName(att.name, attachmentNames),
      }));
      batch = {
        batchKey,
        account,
        ownerAccess,
        routeAccess,
        routeProjectId,
        routeConversationId,
        routeMemberId,
        isSharedMemberRoute,
        chatKind: msg.chat_kind,
        peerId: msg.peer_id,
        latestPeerName: msg.peer_name ?? null,
        latestExternalMessageId: msg.external_message_id ?? null,
        latestReplyTurnId: msg.reply_turn_id,
        deliveryIds: [inbound.deliveryId],
        textEntries: [{ quotedPreview, rawText }],
        attachments: disambiguated,
        attachmentNames,
        rejectedCount: rejected,
        idleTimer: null,
        maxWaitTimer: null,
        typingPromise: null,
        ...(explicitDispatchMode ? { dispatchMode: explicitDispatchMode } : {}),
      };
      this.scheduleInboundBatchIdleTimer(batch, coalesceMs);
      if (maxWaitMs > coalesceMs) {
        batch.maxWaitTimer = setTimeout(() => {
          void this.flushPendingInboundBatch(batchKey).catch((err) => {
            this.options.onError?.(err, "flushPendingInboundBatch:maxWait");
          });
        }, maxWaitMs);
        batch.maxWaitTimer.unref?.();
      }
      this.pendingInboundBatches.set(batchKey, batch);
      if (
        account.autoReply &&
        (TYPING_CHANNELS.has(account.channel) ||
          STREAMING_CHANNELS.has(account.channel))
      ) {
        batch.typingPromise = this.options.supervisor
          .deliverOutbound({
            delivery_id: `typing_${randomUUID().slice(0, 12)}`,
            channel: account.channel,
            external_account_id: account.externalAccountId,
            peer_id: msg.peer_id,
            chat_kind: "dm",
            mode: "typing",
            ...(msg.reply_turn_id
              ? { reply_to_message_id: msg.reply_turn_id }
              : {}),
          })
          .then(() => {})
          .catch(() => {});
      }
      return;
    }

    // Merge into existing pending media burst and reset the sliding idle timer.
    for (const att of attachments) {
      batch.attachments.push({
        ...att,
        name: disambiguateAttachmentName(att.name, batch.attachmentNames),
      });
    }
    batch.deliveryIds.push(inbound.deliveryId);
    batch.textEntries.push({ quotedPreview, rawText });
    batch.rejectedCount += rejected;
    if (msg.external_message_id) {
      batch.latestExternalMessageId = msg.external_message_id;
    }
    if (msg.reply_turn_id) {
      batch.latestReplyTurnId = msg.reply_turn_id;
    }
    if (msg.peer_name) {
      batch.latestPeerName = msg.peer_name;
    }
    this.diagnostics.coalescedInboundMessages += 1;
    this.scheduleInboundBatchIdleTimer(batch, coalesceMs);
  }

  private scheduleInboundBatchIdleTimer(
    batch: PendingInboundMediaBatch,
    coalesceMs: number,
  ): void {
    if (batch.idleTimer) clearTimeout(batch.idleTimer);
    batch.idleTimer = setTimeout(() => {
      void this.flushPendingInboundBatch(batch.batchKey).catch((err) => {
        this.options.onError?.(err, "flushPendingInboundBatch:idle");
      });
    }, coalesceMs);
    batch.idleTimer.unref?.();
  }

  private enqueueRouteSubmission(
    batchKey: string,
    task: () => Promise<void>,
  ): Promise<void> {
    const previous = this.inFlightInboundFlushes.get(batchKey) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    this.inFlightInboundFlushes.set(batchKey, next);
    const cleanup = () => {
      if (this.inFlightInboundFlushes.get(batchKey) === next) {
        this.inFlightInboundFlushes.delete(batchKey);
      }
    };
    next.then(cleanup, cleanup);
    return next;
  }

  private async flushPendingInboundBatch(batchKey: string): Promise<void> {
    const batch = this.pendingInboundBatches.get(batchKey);
    if (!batch) return;
    if (batch.idleTimer) {
      clearTimeout(batch.idleTimer);
      batch.idleTimer = null;
    }
    if (batch.maxWaitTimer) {
      clearTimeout(batch.maxWaitTimer);
      batch.maxWaitTimer = null;
    }
    this.pendingInboundBatches.delete(batchKey);
    if (this.stopped) return;

    return this.enqueueRouteSubmission(batchKey, async () => {
      if (batch.typingPromise) {
        await batch.typingPromise;
      }
      if (this.stopped) return;
      const liveAccount =
        await this.options.platform.findActiveChannelAccountByExternal(
          this.options.tenantId,
          batch.account.channel,
          batch.account.externalAccountId,
        );
      if (!liveAccount || liveAccount.status === "paused") return;
      if (!(await this.options.humanIsCurrent(batch.ownerAccess))) return;
      if (batch.isSharedMemberRoute && batch.routeMemberId) {
        const member = await this.options.platform.getSharedMemberInternal(
          this.options.tenantId,
          batch.routeMemberId,
        );
        if (!member || member.status !== "active") return;
      }
      await this.submitInboundTurn({
        account: liveAccount,
        ownerAccess: batch.ownerAccess,
        routeAccess: batch.routeAccess,
        routeProjectId: batch.routeProjectId,
        routeConversationId: batch.routeConversationId,
        routeMemberId: batch.routeMemberId,
        isSharedMemberRoute: batch.isSharedMemberRoute,
        chatKind: batch.chatKind,
        peerId: batch.peerId,
        latestPeerName: batch.latestPeerName,
        latestExternalMessageId: batch.latestExternalMessageId,
        latestReplyTurnId: batch.latestReplyTurnId,
        deliveryIds: batch.deliveryIds,
        textEntries: batch.textEntries,
        attachments: batch.attachments,
        rejectedCount: batch.rejectedCount,
        ...(batch.dispatchMode ? { dispatchMode: batch.dispatchMode } : {}),
      });
    });
  }

  private ordinaryRouteKey(
    accountId: string,
    conversationId: string,
    peerId: string,
    principalId: string,
  ): string {
    return `${accountId}:${conversationId}:${peerId}:${principalId}`;
  }

  private isChannelInputSettledInRuntime(inputId: string): boolean {
    return typeof this.options.runtime.isChannelInputSettled === "function"
      ? this.options.runtime.isChannelInputSettled(inputId)
      : false;
  }

  private recordOrdinaryRouteInput(
    routeKey: string,
    entry: {
      inputId: string;
      accountId: string;
      conversationId: string;
      rawText: string;
      createdAt: number;
    },
    setAsLatestInterruptible: boolean,
  ): void {
    if (setAsLatestInterruptible) {
      this.lastOrdinaryInputByRoute.delete(routeKey);
      this.lastOrdinaryInputByRoute.set(routeKey, {
        inputId: entry.inputId,
        accountId: entry.accountId,
        conversationId: entry.conversationId,
        createdAt: entry.createdAt,
      });
      while (this.lastOrdinaryInputByRoute.size > 512) {
        const oldest = this.lastOrdinaryInputByRoute.keys().next().value;
        if (!oldest) break;
        this.lastOrdinaryInputByRoute.delete(oldest);
      }
    } else {
      this.lastOrdinaryInputByRoute.delete(routeKey);
    }
    const existing = this.recentOrdinaryInputsByRoute.get(routeKey) ?? [];
    const next = [
      ...existing.filter((item) => item.inputId !== entry.inputId),
      entry,
    ].slice(-16);
    this.recentOrdinaryInputsByRoute.delete(routeKey);
    this.recentOrdinaryInputsByRoute.set(routeKey, next);
    while (this.recentOrdinaryInputsByRoute.size > 512) {
      const oldest = this.recentOrdinaryInputsByRoute.keys().next().value;
      if (!oldest) break;
      this.recentOrdinaryInputsByRoute.delete(oldest);
    }
  }

  private markChannelInputSettled(
    accountId: string,
    conversationId: string,
    inputId: string | null,
  ): void {
    if (!inputId) return;
    for (const [key, val] of this.lastOrdinaryInputByRoute) {
      if (
        val.accountId === accountId &&
        val.conversationId === conversationId &&
        val.inputId === inputId
      ) {
        this.lastOrdinaryInputByRoute.delete(key);
      }
    }
    for (const [key, list] of this.recentOrdinaryInputsByRoute) {
      if (!key.startsWith(`${accountId}:${conversationId}:`)) continue;
      const filtered = list.filter((item) => item.inputId !== inputId);
      if (filtered.length === 0) {
        this.recentOrdinaryInputsByRoute.delete(key);
      } else if (filtered.length !== list.length) {
        this.recentOrdinaryInputsByRoute.set(key, filtered);
      }
    }
  }

  private discardPendingInboundBatch(batchKey: string): boolean {
    const batch = this.pendingInboundBatches.get(batchKey);
    if (!batch) return false;
    if (batch.idleTimer) {
      clearTimeout(batch.idleTimer);
      batch.idleTimer = null;
    }
    if (batch.maxWaitTimer) {
      clearTimeout(batch.maxWaitTimer);
      batch.maxWaitTimer = null;
    }
    this.pendingInboundBatches.delete(batchKey);
    return true;
  }

  private async handleWeChatStopCommand(params: {
    account: ChannelAccountView & {
      ownerPrincipalId: string;
      accountRole?: "owner" | "shared_invitee";
      boundMemberId?: string | null;
    };
    ownerAccess: AccessContext;
    routeAccess: AccessContext;
    routeProjectId: string;
    routeConversationId: string;
    routeMemberId: string | null;
    isSharedMemberRoute: boolean;
    peerId: string;
    replyTurnId: string;
    quotedPreview: string;
    batchKey: string;
    stopCmd: WeChatStopCommand;
  }): Promise<void> {
    if (this.stopped) return;
    const {
      account,
      ownerAccess,
      routeAccess,
      routeProjectId,
      routeConversationId,
      routeMemberId,
      isSharedMemberRoute,
      peerId,
      replyTurnId,
      quotedPreview,
      batchKey,
      stopCmd,
    } = params;
    const liveAccount =
      await this.options.platform.findActiveChannelAccountByExternal(
        this.options.tenantId,
        account.channel,
        account.externalAccountId,
      );
    if (!liveAccount || liveAccount.status === "paused") return;
    if (!(await this.options.humanIsCurrent(ownerAccess))) return;
    if (isSharedMemberRoute && routeMemberId) {
      const member = await this.options.platform.getSharedMemberInternal(
        this.options.tenantId,
        routeMemberId,
      );
      if (!member || member.status !== "active") return;
    }

    this.diagnostics.stopCommandsHandled += 1;
    const scope = {
      projectId: routeProjectId,
      conversationId: routeConversationId,
      accountId: liveAccount.accountId,
      channel: liveAccount.channel,
    };
    const bufferedBatch = this.pendingInboundBatches.get(batchKey);
    const inspectFn =
      typeof this.options.runtime.inspectChannelActiveInputs === "function"
        ? this.options.runtime.inspectChannelActiveInputs.bind(this.options.runtime)
        : null;
    const cancelFn =
      typeof this.options.runtime.cancelChannelInputNow === "function"
        ? this.options.runtime.cancelChannelInputNow.bind(this.options.runtime)
        : null;
    const findStatusFn =
      typeof this.options.runtime.findChannelInputStatus === "function"
        ? this.options.runtime.findChannelInputStatus.bind(this.options.runtime)
        : null;

    let replyText: string;
    if (!inspectFn || !cancelFn) {
      if (bufferedBatch && !stopCmd.targetCode && !quotedPreview) {
        this.discardPendingInboundBatch(batchKey);
        replyText = "已取消尚未发送的待合并消息。";
      } else {
        replyText =
          "当前运行环境暂不支持从微信直接停止进行中的请求，请在 Morphz 客户端处理。";
      }
    } else {
      const activeItems = await inspectFn(scope, routeAccess, { limit: 8 });
      const settleCancelled = (
        targetInputId: string,
        res: ChannelCancelInputResult,
      ) => {
        if (
          res.outcome === "cancelled_before_dispatch" ||
          res.outcome === "cancelled_running" ||
          res.outcome === "already_ended" ||
          res.outcome === "merged"
        ) {
          this.markChannelInputSettled(
            liveAccount.accountId,
            routeConversationId,
            targetInputId,
          );
        }
      };

      if (stopCmd.targetCode) {
        const code = stopCmd.targetCode;
        const matchedActive = activeItems.filter(
          (item) =>
            item.shortCode === code ||
            item.shortCode.startsWith(code) ||
            item.inputId.toLowerCase() === code,
        );
        if (matchedActive.length === 1) {
          const target = matchedActive[0]!;
          if (target.status === "unsupported") {
            replyText = formatWeChatCancelOutcome(
              { outcome: "unsupported" },
              target.shortCode,
            );
          } else if (target.status === "uncertain") {
            replyText = `编号 ${target.shortCode} 对应的请求状态暂未确认，为避免误操作未强制中止，请稍后重试；已生效的操作不会撤销。`;
          } else {
            const res = await cancelFn(scope, target.inputId, routeAccess);
            settleCancelled(target.inputId, res);
            replyText = formatWeChatCancelOutcome(res, target.shortCode);
          }
        } else if (matchedActive.length > 1) {
          replyText = [
            `编号 ${code} 匹配到 ${matchedActive.length} 条进行中的请求，未执行中止：`,
            formatActiveStopCandidates(matchedActive, false),
            "请提供更完整的 6 位编号，例如「/停止 编号」。",
          ].join("\n");
        } else {
          const recentMatches = findStatusFn
            ? findStatusFn(scope, code, routeAccess)
            : [];
          if (recentMatches.length === 1) {
            const m = recentMatches[0]!;
            if (m.state === "merged") {
              replyText = `编号 ${m.shortCode} 对应的原请求已合并到后续消息中处理，未单独取消；如需停止当前处理，请发送「/停止」。`;
            } else if (
              m.state === "completed" ||
              m.state === "failed" ||
              m.state === "cancelled"
            ) {
              replyText = `编号 ${m.shortCode} 对应的请求已结束，未执行中止；已生效的操作不会撤销。`;
            } else {
              const res = await cancelFn(scope, m.inputId, routeAccess);
              settleCancelled(m.inputId, res);
              replyText = formatWeChatCancelOutcome(res, m.shortCode);
            }
          } else if (recentMatches.length > 1) {
            replyText = `编号 ${code} 匹配到多条记录，未执行中止。请发送「/停止」查看当前进行中的请求编号。`;
          } else if (activeItems.length > 0 || bufferedBatch) {
            replyText = [
              `未找到编号 ${code} 对应的进行中请求，未执行中止。`,
              "当前进行中的请求：",
              formatActiveStopCandidates(activeItems, Boolean(bufferedBatch)),
              "请发送「/停止 编号」指定停止其中一条，或引用对应消息回复「/停止」。",
            ].join("\n");
          } else {
            replyText = `未找到编号 ${code} 对应的进行中请求，当前没有正在进行的请求可停止；已生效的操作不会撤销。`;
          }
        }
      } else if (quotedPreview) {
        const matchedActive = activeItems.filter((item) =>
          matchesQuotedPreview(item.body, quotedPreview),
        );
        const bufferedBody = bufferedBatch
          ? buildCoalescedInboundBody(
              bufferedBatch.textEntries,
              bufferedBatch.rejectedCount,
            )
          : "";
        const bufferedMatches = Boolean(
          bufferedBatch && matchesQuotedPreview(bufferedBody, quotedPreview),
        );
        const totalMatches = matchedActive.length + (bufferedMatches ? 1 : 0);
        if (totalMatches === 1) {
          if (bufferedMatches) {
            this.discardPendingInboundBatch(batchKey);
            replyText = "已取消尚未发送的待合并消息。";
          } else {
            const target = matchedActive[0]!;
            if (target.status === "unsupported") {
              replyText = formatWeChatCancelOutcome(
                { outcome: "unsupported" },
                target.shortCode,
              );
            } else if (target.status === "uncertain") {
              replyText = `编号 ${target.shortCode} 对应的请求状态暂未确认，为避免误操作未强制中止，请稍后重试；已生效的操作不会撤销。`;
            } else {
              const res = await cancelFn(scope, target.inputId, routeAccess);
              settleCancelled(target.inputId, res);
              replyText = formatWeChatCancelOutcome(res, target.shortCode);
            }
          }
        } else if (totalMatches > 1) {
          replyText = [
            `该引用匹配到 ${totalMatches} 条进行中的请求，为避免误停，未自动中止：`,
            formatActiveStopCandidates(matchedActive, bufferedMatches),
            "请发送「/停止 编号」指定停止其中一条。",
          ].join("\n");
        } else if (activeItems.length > 0 || bufferedBatch) {
          replyText = [
            "未在当前进行中的请求里找到与该引用匹配的项，未执行中止；已生效的操作不会撤销。",
            "当前进行中的请求：",
            formatActiveStopCandidates(activeItems, Boolean(bufferedBatch)),
            "请发送「/停止 编号」指定停止其中一条。",
          ].join("\n");
        } else {
          replyText =
            "该引用对应的请求已结束或不在进行中，未执行中止；已生效的操作不会撤销。";
        }
      } else if (activeItems.length === 0 && !bufferedBatch) {
        replyText =
          "当前没有正在进行中的请求可停止。已完成的回复或已生效的操作不会撤销。";
      } else if (activeItems.length === 0 && bufferedBatch) {
        this.discardPendingInboundBatch(batchKey);
        replyText = "已取消尚未发送的待合并消息。";
      } else if (activeItems.length === 1 && !bufferedBatch) {
        const target = activeItems[0]!;
        if (target.status === "unsupported") {
          replyText = formatWeChatCancelOutcome({ outcome: "unsupported" });
        } else if (target.status === "uncertain") {
          replyText =
            "当前请求状态暂未确认，为避免误操作未强制中止，请稍后重试或查看最新回复；已生效的操作不会撤销。";
        } else {
          const res = await cancelFn(scope, target.inputId, routeAccess);
          settleCancelled(target.inputId, res);
          replyText = formatWeChatCancelOutcome(res);
        }
      } else {
        const total = activeItems.length + (bufferedBatch ? 1 : 0);
        replyText = [
          `当前有 ${total} 条进行中的请求，为避免误停其他任务，未自动中止：`,
          formatActiveStopCandidates(activeItems, Boolean(bufferedBatch)),
          "请发送「/停止 编号」指定停止其中一条，或直接引用对应消息回复「/停止」。",
        ].join("\n");
      }
    }

    await this.options.supervisor
      .deliverOutbound({
        delivery_id: `stop_${randomUUID().slice(0, 12)}`,
        channel: liveAccount.channel,
        external_account_id: liveAccount.externalAccountId,
        peer_id: peerId,
        chat_kind: "dm",
        mode: "proactive_text",
        text: replyText,
        ...(replyTurnId ? { reply_to_message_id: replyTurnId } : {}),
      })
      .catch(() => {});
  }

  private async submitInboundTurn(turn: InboundTurnSubmission): Promise<void> {
    const {
      account,
      ownerAccess,
      routeAccess,
      routeProjectId,
      routeConversationId,
      routeMemberId,
      isSharedMemberRoute,
      chatKind,
      peerId,
      latestPeerName,
      latestExternalMessageId,
      latestReplyTurnId,
      deliveryIds,
      textEntries,
      attachments,
      rejectedCount,
    } = turn;

    const body = buildCoalescedInboundBody(textEntries, rejectedCount);
    if (!body && attachments.length === 0) return;

    if (isSharedMemberRoute && routeMemberId) {
      const quota =
        await this.options.platform.checkAndConsumeSharedQuotaInternal({
          tenantId: this.options.tenantId,
          memberId: routeMemberId,
          consume: true,
        });
      if (!quota.allowed) {
        await this.options.supervisor
          .deliverOutbound({
            delivery_id: `shqta_${randomUUID().slice(0, 12)}`,
            channel: account.channel,
            external_account_id: account.externalAccountId,
            peer_id: peerId,
            chat_kind: "dm",
            mode: "proactive_text",
            text:
              quota.reason === "daily_limit"
                ? "今日使用次数已达上限，请明天再试。"
                : quota.reason === "monthly_limit"
                  ? "本月使用次数已达上限，请联系主人调整。"
                  : "当前共享访问暂不可用。",
            ...(latestReplyTurnId
              ? { reply_to_message_id: latestReplyTurnId }
              : {}),
          })
          .catch(() => {});
        return;
      }
    }

    // Step G: Submit input into the account's or shared member's dedicated conversation in Runtime.
    // Only a verified, bound owner DM may use this Desktop's explicit setting.
    // No permission field is accepted from the gateway or the message itself.
    const ownerDM =
      !isSharedMemberRoute &&
      account.accountRole === "owner" &&
      account.channel === "wechat" &&
      chatKind === "dm" &&
      peerId === account.ownerPeerId &&
      ownerAccess.principalId === localAccess.principalId &&
      ownerAccess.actantId === localAccess.actantId &&
      this.options.runtime.canAuthorizeRequestApproval &&
      !this.options.runtime.teamIdentity;
    const approval = ownerDM
      ? sessionPermissionPresetSchema.safeParse(
          await this.options.ownerApproval?.(ownerAccess.principalId),
        )
      : undefined;
    const ownerDirectories =
      ownerDM &&
      typeof this.options.runtime.canAttachLocalDirectories === "function" &&
      this.options.runtime.canAttachLocalDirectories(ownerAccess, undefined)
        ? (this.options.ownerDirectories?.(ownerAccess) ?? []).slice(0, 8)
        : [];
    const inputId = `chin_${randomUUID().replace(/-/g, "")}`;
    const isVerifiedWeChatDm =
      account.channel === "wechat" &&
      chatKind === "dm" &&
      (isSharedMemberRoute ||
        (Boolean(account.ownerPeerId) && peerId === account.ownerPeerId));
    const routeKey = this.ordinaryRouteKey(
      account.accountId,
      routeConversationId,
      peerId,
      routeAccess.principalId,
    );
    let resolvedDispatchMode: Workspace["inputs"][number]["dispatchMode"] =
      undefined;
    let resolvedInterruptIfPending: Workspace["inputs"][number]["interruptIfPending"] =
      undefined;
    if (isVerifiedWeChatDm) {
      if (turn.dispatchMode === "parallel" || turn.dispatchMode === "follow_up") {
        resolvedDispatchMode = turn.dispatchMode;
      } else {
        resolvedDispatchMode = "interrupt";
        const latestQuote =
          [...textEntries]
            .reverse()
            .find((entry) => entry.quotedPreview.trim().length > 0)
            ?.quotedPreview.trim() ?? "";
        if (latestQuote) {
          const candidates = (
            this.recentOrdinaryInputsByRoute.get(routeKey) ?? []
          ).filter(
            (item) =>
              !this.isChannelInputSettledInRuntime(item.inputId) &&
              matchesQuotedPreview(item.rawText, latestQuote),
          );
          if (candidates.length === 1) {
            resolvedInterruptIfPending = {
              clientMessageId: candidates[0]!.inputId,
            };
          }
        } else {
          const previous = this.lastOrdinaryInputByRoute.get(routeKey);
          if (
            previous &&
            !this.isChannelInputSettledInRuntime(previous.inputId)
          ) {
            resolvedInterruptIfPending = {
              clientMessageId: previous.inputId,
            };
          }
        }
      }
    }
    const inputRecord: Workspace["inputs"][number] = {
      id: inputId,
      projectId: routeProjectId,
      conversationId: routeConversationId,
      artifactId: null,
      artifactRevision: null,
      selection: "",
      body,
      ...(resolvedDispatchMode ? { dispatchMode: resolvedDispatchMode } : {}),
      ...(resolvedInterruptIfPending
        ? { interruptIfPending: resolvedInterruptIfPending }
        : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(ownerDirectories.length ? { directories: ownerDirectories } : {}),
      ...(approval?.success ? { permissionMode: approval.data } : {}),
      author: routeAccess,
      targetActantId: morphzAgentAccess.actantId,
      status: "recorded",
      channelOrigin: {
        channel: account.channel,
        accountId: account.accountId,
        ...(latestPeerName ? { peerName: latestPeerName.slice(0, 180) } : {}),
      },
      createdAt: new Date().toISOString(),
    };

    const sessionId = this.options.runtime.channelSessionId(
      routeProjectId,
      routeConversationId,
    );
    this.inputReplyMeta.set(inputId, {
      accountId: account.accountId,
      peerId,
      replyToMessageId: latestExternalMessageId,
      replyTurnId: latestReplyTurnId,
    });
    while (this.inputReplyMeta.size > 512) {
      const oldest = this.inputReplyMeta.keys().next().value;
      if (!oldest) break;
      this.inputReplyMeta.delete(oldest);
    }

    for (const deliveryId of deliveryIds) {
      await this.options.platform.attachInboundDeliveryInputId(
        this.options.tenantId,
        deliveryId,
        sessionId,
        inputId,
      );
    }

    try {
      await this.options.runtime.as(routeAccess, () =>
        this.options.runtime.enqueuePlatformInput(inputRecord),
      );
      if (isVerifiedWeChatDm) {
        if (resolvedInterruptIfPending) {
          this.diagnostics.conditionalInterruptsAttached += 1;
        }
        const rawEntries = textEntries
          .map((entry) => entry.rawText.trim())
          .filter(Boolean);
        const hasRealText = rawEntries.some(
          (text) => !isGenericMediaPlaceholder(text),
        );
        const rawTextForQuote =
          rawEntries
            .filter((text) => !hasRealText || !isGenericMediaPlaceholder(text))
            .join("\n\n") || body;
        this.recordOrdinaryRouteInput(
          routeKey,
          {
            inputId,
            accountId: account.accountId,
            conversationId: routeConversationId,
            rawText: rawTextForQuote,
            createdAt: Date.now(),
          },
          resolvedDispatchMode === "interrupt",
        );
      }
    } catch (err) {
      if (account.autoReply) {
        await this.options.supervisor
          .deliverOutbound({
            delivery_id: `enqerr_${randomUUID().slice(0, 12)}`,
            channel: account.channel,
            external_account_id: account.externalAccountId,
            peer_id: peerId,
            chat_kind: "dm",
            mode: "error_notice",
            text: "抱歉，这条消息暂时未能提交处理，请稍后重试。",
            ...(latestReplyTurnId
              ? { reply_to_message_id: latestReplyTurnId }
              : {}),
          })
          .catch(() => {});
      }
      throw err;
    }
  }

  private async attachRuntimeOutboundListener(
    account: ChannelAccountView & {
      ownerPrincipalId: string;
      accountRole?: "owner" | "shared_invitee";
      boundMemberId?: string | null;
    },
    target?: {
      conversationId: string;
      projectId: string;
      targetPeerId: string;
      listenerAccess: AccessContext;
      memberId?: string;
    },
  ): Promise<void> {
    if (this.stopped || account.status === "paused") return;
    if (!target) {
      const resolvedAccount =
        account.accountRole !== undefined
          ? account
          : await this.findAccountByIdInternal(account.accountId);
      if (resolvedAccount?.accountRole === "shared_invitee") {
        if (!resolvedAccount.boundMemberId || !resolvedAccount.ownerPeerId) {
          return;
        }
        const member = await this.options.platform.getSharedMemberInternal(
          this.options.tenantId,
          resolvedAccount.boundMemberId,
        );
        if (!member || member.status !== "active") {
          return;
        }
        target = {
          conversationId: member.dialogueConversationId,
          projectId: member.dialogueProjectId,
          targetPeerId: resolvedAccount.ownerPeerId,
          listenerAccess: {
            principalId: member.memberPrincipalId,
            actantId: member.memberPrincipalId,
          },
          memberId: member.memberId,
        };
      }
    }
    const convId = target?.conversationId ?? account.conversationId;
    const projId = target?.projectId ?? account.projectId;
    const listenerKey = `${account.accountId}:${convId}`;
    if (this.runtimeListeners.has(listenerKey)) return;
    const inflight = this.attachingListeners.get(listenerKey);
    if (inflight) return inflight;
    const stopGeneration = this.stopGeneration;
    const accountGeneration =
      this.accountListenerGeneration.get(account.accountId) ?? 0;

    const promise = (async () => {
      const ownerAccess = this.options.resolveOwnerAccess(
        account.ownerPrincipalId,
      );
      if (!ownerAccess || !(await this.options.humanIsCurrent(ownerAccess))) {
        return;
      }
      const isStale = () =>
        this.stopped ||
        this.stopGeneration !== stopGeneration ||
        (this.accountListenerGeneration.get(account.accountId) ?? 0) !==
          accountGeneration;
      if (isStale()) return;
      const listenerAccess = target?.listenerAccess ?? ownerAccess;
      const isSharedListener = Boolean(target?.memberId);
      const sessionId = this.options.runtime.channelSessionId(projId, convId);
      const latestSeq =
        await this.options.platform.getLatestOutboundSequenceInternal(
          this.options.tenantId,
          account.accountId,
          sessionId,
        );
      if (isStale()) return;

      const dispose = await this.options.runtime.observeChannelSession(
        {
          accountId: account.accountId,
          channel: account.channel,
          projectId: projId,
          conversationId: convId,
          ...(latestSeq !== null ? { initialCursor: latestSeq } : {}),
        },
        listenerAccess,
        {
          onStreamDelta: STREAMING_CHANNELS.has(account.channel)
            ? (delta) => {
                if (this.stopped) return;
                const meta = delta.inputId
                  ? this.inputReplyMeta.get(delta.inputId)
                  : undefined;
                this.scheduleStreamProgressChunk(
                  account,
                  delta.origin,
                  delta.rootId,
                  delta.text,
                  meta?.replyTurnId ?? null,
                  target?.targetPeerId ?? null,
                );
              }
            : undefined,
          onFinalOutput: async (output) => {
            if (this.stopped) return;
            this.markChannelInputSettled(
              account.accountId,
              convId,
              output.inputId,
            );
            await this.finishStreamThrottle(account.accountId, output.rootId);
            const mode =
              output.kind === "error" ? "error_notice" : "final_reply";
            if (mode === "error_notice") {
              if (output.inputId) {
                await this.outboundAttachments.releaseTurn(output.inputId);
              }
              if (!output.text.trim()) return;
            }
            const hasText = output.text.trim().length > 0;
            const hasStagedAttachments =
              mode === "final_reply" &&
              Boolean(
                output.inputId &&
                  this.outboundAttachments.hasStagedForTurn(output.inputId),
              );
            if (!hasText && !hasStagedAttachments) {
              return;
            }
            const liveAccount = isSharedListener
              ? await this.findAccountByIdInternal(account.accountId)
              : await this.options.platform.findActiveChannelAccountByConversationInternal(
                  this.options.tenantId,
                  account.conversationId,
                );
            const targetPeerId =
              target?.targetPeerId ?? liveAccount?.ownerPeerId ?? null;
            if (
              !liveAccount ||
              liveAccount.accountId !== account.accountId ||
              !targetPeerId ||
              liveAccount.status === "paused" ||
              !liveAccount.autoReply
            ) {
              if (output.inputId) {
                await this.outboundAttachments.releaseTurn(output.inputId);
              }
              return;
            }
            if (target?.memberId) {
              const member = await this.options.platform.getSharedMemberInternal(
                this.options.tenantId,
                target.memberId,
              );
              if (!member || member.status !== "active") {
                if (output.inputId) {
                  await this.outboundAttachments.releaseTurn(output.inputId);
                }
                return;
              }
            } else if (!this.canAutoSend(liveAccount, output.origin)) {
              if (output.inputId) {
                await this.outboundAttachments.releaseTurn(output.inputId);
              }
              return;
            }
            let replyToMessageId: string | null = null;
            const useLatestWeChatContext =
              liveAccount.channel === "wechat" &&
              output.deliveryKind === "thread_delivery";
            if (output.inputId && !useLatestWeChatContext) {
              const cached = this.inputReplyMeta.get(output.inputId);
              if (cached) {
                replyToMessageId = cached.replyTurnId || null;
              } else {
                const inboundRec =
                  await this.options.platform.findInboundDeliveryByInputInternal(
                    this.options.tenantId,
                    liveAccount.accountId,
                    output.inputId,
                  );
                replyToMessageId = inboundRec?.replyToMessageId ?? null;
              }
            }
            const reserved =
              await this.options.platform.beginOutboundChannelDelivery(
                this.options.tenantId,
                {
                  accountId: liveAccount.accountId,
                  runtimeSessionId: output.sessionId,
                  runtimeInputId: output.inputId,
                  runtimeEventSeq: output.sequence,
                  origin: output.origin,
                  peerId: targetPeerId,
                  deliveryMode: mode,
                  replyToMessageId,
                },
              );
            if (!reserved.inserted) {
              this.diagnostics.deduplicatedOutbound += 1;
              return;
            }
            let claimedAttachments = false;
            if (hasStagedAttachments && output.inputId) {
              try {
                const claimed = await this.outboundAttachments.claimForDelivery(
                  {
                    tenantId: this.options.tenantId,
                    accountId: liveAccount.accountId,
                    channel: liveAccount.channel,
                    conversationId: convId,
                    peerId: targetPeerId,
                    principalId: listenerAccess.principalId,
                    inputId: output.inputId,
                  },
                  reserved.deliveryId,
                );
                claimedAttachments = Boolean(claimed);
              } catch (error) {
                const updated =
                  await this.options.platform.updateChannelDeliveryStateInternal(
                    this.options.tenantId,
                    reserved.deliveryId,
                    {
                      state: "quarantined",
                      onlyUnsettled: true,
                      expectedAttempt: 0,
                      gateway: {
                        channel: liveAccount.channel,
                        externalAccountId: liveAccount.externalAccountId,
                      },
                      errorClass: "attachment-binding-mismatch",
                    },
                  );
                if (updated) {
                  this.broadcastToOwner(
                    await this.ownerOfAccount(updated.accountId),
                    {
                      type: "delivery_receipt",
                      accountId: updated.accountId,
                      deliveryId: reserved.deliveryId,
                      runtimeInputId: updated.runtimeInputId,
                      runtimeEventSeq: updated.runtimeEventSeq,
                      state: updated.state,
                      errorClass: updated.errorClass,
                    },
                  );
                }
                this.options.onError?.(error, "claimOutboundAttachments");
                return;
              }
            }
            if (!hasText && !claimedAttachments) {
              await this.options.platform
                .updateChannelDeliveryStateInternal(
                  this.options.tenantId,
                  reserved.deliveryId,
                  {
                    state: "failed",
                    onlyUnsettled: true,
                    expectedAttempt: 0,
                    gateway: {
                      channel: liveAccount.channel,
                      externalAccountId: liveAccount.externalAccountId,
                    },
                    errorClass: "empty_reply_without_attachments",
                  },
                )
                .catch(() => {});
              return;
            }
            await this.dispatchOutboundToGateway(
              liveAccount,
              reserved.deliveryId,
              targetPeerId,
              mode,
              output.text,
              replyToMessageId,
              STREAMING_CHANNELS.has(liveAccount.channel) ? output.rootId : null,
              false,
              output.origin,
              0,
              undefined,
              {
                hasAttachments: claimedAttachments,
                conversationId: convId,
                ...(target?.memberId ? { sharedMemberId: target.memberId } : {}),
              },
            );
          },
          onTurnAborted: async (aborted) => {
            this.markChannelInputSettled(
              account.accountId,
              convId,
              aborted.inputId,
            );
            if (aborted.inputId) {
              await this.outboundAttachments.releaseTurn(aborted.inputId);
            }
          },
          onThreadActivity: TYPING_CHANNELS.has(account.channel)
            ? async (activity) => {
                if (this.stopped || isStale()) return;
                const key = `${account.accountId}:${convId}:${activity.threadId}`;
                if (!activity.active) {
                  const existing = this.activeTypingThreads.get(key);
                  if (!existing) return;
                  this.activeTypingThreads.delete(key);
                  if (!existing.started || !existing.peerId) return;
                  existing.chain = existing.chain
                    .then(() =>
                      this.options.supervisor.deliverOutbound({
                        delivery_id: `typing_${randomUUID().slice(0, 12)}`,
                        channel: existing.channel,
                        external_account_id: existing.externalAccountId,
                        peer_id: existing.peerId,
                        chat_kind: "dm",
                        mode: "typing",
                        thread_key: existing.threadId,
                        typing_active: false,
                      }),
                    )
                    .then(() => {})
                    .catch(() => {});
                  await existing.chain;
                  return;
                }
                const now = Date.now();
                const existing = this.activeTypingThreads.get(key);
                if (existing) {
                  if (activity.isRefresh && now - existing.lastSentAt < 120_000) {
                    return;
                  }
                  if (now - existing.lastSentAt < 10_000) {
                    return;
                  }
                  existing.lastSentAt = now;
                  existing.chain = existing.chain
                    .then(() => {
                      if (
                        this.stopped ||
                        isStale() ||
                        this.activeTypingThreads.get(key) !== existing
                      ) {
                        return;
                      }
                      return this.options.supervisor.deliverOutbound({
                        delivery_id: `typing_${randomUUID().slice(0, 12)}`,
                        channel: existing.channel,
                        external_account_id: existing.externalAccountId,
                        peer_id: existing.peerId,
                        chat_kind: "dm",
                        mode: "typing",
                        thread_key: existing.threadId,
                        typing_active: true,
                      });
                    })
                    .then(() => {})
                    .catch(() => {});
                  await existing.chain;
                  return;
                }
                const placeholder = {
                  accountId: account.accountId,
                  channel: account.channel,
                  externalAccountId: account.externalAccountId,
                  peerId: target?.targetPeerId ?? account.ownerPeerId ?? "",
                  threadId: activity.threadId,
                  started: false,
                  lastSentAt: now,
                  chain: Promise.resolve(),
                };
                this.activeTypingThreads.set(key, placeholder);
                const liveAccount = isSharedListener
                  ? await this.findAccountByIdInternal(account.accountId)
                  : await this.options.platform.findActiveChannelAccountByConversationInternal(
                      this.options.tenantId,
                      account.conversationId,
                    );
                if (
                  this.stopped ||
                  isStale() ||
                  this.activeTypingThreads.get(key) !== placeholder
                ) {
                  return;
                }
                const targetPeerId =
                  target?.targetPeerId ?? liveAccount?.ownerPeerId ?? null;
                if (
                  !liveAccount ||
                  liveAccount.accountId !== account.accountId ||
                  !targetPeerId ||
                  liveAccount.status === "paused" ||
                  !liveAccount.autoReply
                ) {
                  this.activeTypingThreads.delete(key);
                  return;
                }
                if (target?.memberId) {
                  const member =
                    await this.options.platform.getSharedMemberInternal(
                      this.options.tenantId,
                      target.memberId,
                    );
                  if (
                    this.stopped ||
                    isStale() ||
                    this.activeTypingThreads.get(key) !== placeholder
                  ) {
                    return;
                  }
                  if (!member || member.status !== "active") {
                    this.activeTypingThreads.delete(key);
                    return;
                  }
                }
                placeholder.peerId = targetPeerId;
                placeholder.externalAccountId = liveAccount.externalAccountId;
                placeholder.started = true;
                placeholder.chain = placeholder.chain
                  .then(() => {
                    if (
                      this.stopped ||
                      isStale() ||
                      this.activeTypingThreads.get(key) !== placeholder
                    ) {
                      return;
                    }
                    return this.options.supervisor.deliverOutbound({
                      delivery_id: `typing_${randomUUID().slice(0, 12)}`,
                      channel: placeholder.channel,
                      external_account_id: placeholder.externalAccountId,
                      peer_id: placeholder.peerId,
                      chat_kind: "dm",
                      mode: "typing",
                      thread_key: placeholder.threadId,
                      typing_active: true,
                    });
                  })
                  .then(() => {})
                  .catch(() => {});
                await placeholder.chain;
              }
            : undefined,
          onApprovalRequired: async (approval) => {
            if (this.stopped || isSharedListener) return;
            const dedupKey = `${account.accountId}:${approval.eventId}`;
            if (this.approvalNotifiedKeys.has(dedupKey)) return;
            const liveAccount =
              await this.options.platform.findActiveChannelAccountByConversationInternal(
                this.options.tenantId,
                account.conversationId,
              );
            if (
              !liveAccount ||
              liveAccount.accountId !== account.accountId ||
              !liveAccount.ownerPeerId ||
              !this.canAutoSend(liveAccount, approval.origin) ||
              !(await this.options.humanIsCurrent(ownerAccess))
            ) {
              return;
            }
            this.approvalNotifiedKeys.add(dedupKey);
            while (this.approvalNotifiedKeys.size > 512) {
              this.approvalNotifiedKeys.delete(
                this.approvalNotifiedKeys.values().next().value!,
              );
            }
            this.diagnostics.approvalsNotified += 1;
            const cachedMeta = approval.inputId
              ? this.inputReplyMeta.get(approval.inputId)
              : undefined;
            if (
              approval.approvalId &&
              typeof this.options.runtime.readChannelSessionApproval === "function"
            ) {
              const view = await this.options.runtime
                .readChannelSessionApproval(
                  approval.sessionId,
                  approval.approvalId,
                  ownerAccess,
                )
                .catch(() => null);
              if (view) {
                if (view.status !== "pending_human") return;
                if (
                  view.action.kind === "tool_operation" &&
                  view.action.tool === "request_secret" &&
                  view.action.operation === "provide_secret"
                ) {
                  const alias =
                    typeof view.action.target === "string" && view.action.target.trim()
                      ? view.action.target.trim()
                      : "";
                  const warningText = alias
                    ? `智能体正在请求安全输入密钥「${alias}」。请勿在聊天窗口发送明文密钥，请前往 Morphz 桌面端或网页端的审批卡片或「钥匙串」中安全填写。`
                    : "智能体正在请求安全输入密钥。请勿在聊天窗口发送明文密钥，请前往 Morphz 桌面端或网页端的审批卡片或「钥匙串」中安全填写。";
                  await this.options.supervisor
                    .deliverOutbound({
                      delivery_id: `appr_${randomUUID().slice(0, 12)}`,
                      channel: liveAccount.channel,
                      external_account_id: liveAccount.externalAccountId,
                      peer_id: liveAccount.ownerPeerId,
                      chat_kind: "dm",
                      mode: "proactive_text",
                      text: warningText,
                      ...(liveAccount.channel === "wechat"
                        ? { keep_reply_context: true }
                        : {}),
                      ...(cachedMeta?.replyTurnId
                        ? { reply_to_message_id: cachedMeta.replyTurnId }
                        : {}),
                    })
                    .catch(() => {});
                  return;
                }
                if (
                  this.options.approvalChallenges &&
                  this.isPersonalOwnerWeChatDm(
                    liveAccount,
                    ownerAccess,
                    liveAccount.ownerPeerId,
                    "dm",
                    false,
                  )
                ) {
                  if (
                    this.options.approvalChallenges.hasActiveChannelApprovalChallengeForApproval(
                      liveAccount.accountId,
                      view.id,
                    )
                  ) {
                    return;
                  }
                  const batchKey = `${liveAccount.accountId}:${approval.sessionId}`;
                  const item: ChannelApprovalChallengeItem = {
                    approvalId: view.id,
                    expectedRevision: view.revision,
                    fingerprint: computeChannelApprovalFingerprint(view),
                    summary: formatChannelApprovalItemSummary(view),
                    canAllowPrincipal: view.available_scopes.includes("principal"),
                    isAppInteraction: isComputerUseAppInteractionApproval(view),
                  };
                  let batch = this.pendingApprovalBatches.get(batchKey);
                  if (!batch) {
                    batch = {
                      accountId: liveAccount.accountId,
                      conversationId: liveAccount.conversationId,
                      sessionId: approval.sessionId,
                      ownerAccess,
                      replyTurnId: cachedMeta?.replyTurnId ?? null,
                      items: [],
                      timer: null,
                    };
                    this.pendingApprovalBatches.set(batchKey, batch);
                  }
                  if (
                    !batch.items.some((existing) => existing.approvalId === item.approvalId)
                  ) {
                    batch.items.push(item);
                  }
                  if (cachedMeta?.replyTurnId && !batch.replyTurnId) {
                    batch.replyTurnId = cachedMeta.replyTurnId;
                  }
                  if (batch.items.length >= MAX_APPROVAL_BATCH_ITEMS) {
                    if (batch.timer) clearTimeout(batch.timer);
                    batch.timer = null;
                    void this.flushPendingApprovalBatch(batchKey);
                  } else if (!batch.timer) {
                    const delayMs =
                      this.options.approvalCoalesceMs ?? DEFAULT_APPROVAL_COALESCE_MS;
                    batch.timer = setTimeout(() => {
                      void this.flushPendingApprovalBatch(batchKey);
                    }, delayMs);
                  }
                  return;
                }
              }
            }
            const effectiveApproval = await this.options.ownerApproval?.(
              ownerAccess.principalId,
            ).catch(() => undefined);
            const promptText =
              effectiveApproval === "full_access"
                ? "Morphz 需要你在客户端确认一项操作授权后继续。"
                : "Morphz 需要你在客户端确认一项操作授权后继续。当前对话未开启完全访问，确认后任务会自动继续。";
            await this.options.supervisor
              .deliverOutbound({
                delivery_id: `appr_${randomUUID().slice(0, 12)}`,
                channel: liveAccount.channel,
                external_account_id: liveAccount.externalAccountId,
                peer_id: liveAccount.ownerPeerId,
                chat_kind: "dm",
                mode: "proactive_text",
                text: promptText,
                ...(liveAccount.channel === "wechat"
                  ? { keep_reply_context: true }
                  : {}),
                ...(cachedMeta?.replyTurnId
                  ? { reply_to_message_id: cachedMeta.replyTurnId }
                  : {}),
              })
              .catch(() => {});
          },
        },
        (error) =>
          this.options.onError?.(
            error,
            `observeChannelSession:${listenerKey}`,
          ),
      );

      if (
        this.stopped ||
        this.stopGeneration !== stopGeneration ||
        (this.accountListenerGeneration.get(account.accountId) ?? 0) !==
          accountGeneration
      ) {
        dispose();
        return;
      }
      const previous = this.runtimeListeners.get(listenerKey);
      if (previous && previous !== dispose) {
        previous();
      }
      this.runtimeListeners.set(listenerKey, dispose);
    })().finally(() => {
      if (this.attachingListeners.get(listenerKey) === promise) {
        this.attachingListeners.delete(listenerKey);
      }
    });

    this.attachingListeners.set(listenerKey, promise);
    return promise;
  }

  private isPersonalOwnerWeChatDm(
    account: ChannelAccountView & { accountRole?: "owner" | "shared_invitee" },
    ownerAccess: AccessContext,
    peerId: string | null | undefined,
    chatKind: string,
    isSharedMemberRoute: boolean,
  ): boolean {
    return (
      !isSharedMemberRoute &&
      account.accountRole === "owner" &&
      account.channel === "wechat" &&
      chatKind === "dm" &&
      Boolean(account.ownerPeerId) &&
      peerId === account.ownerPeerId &&
      ownerAccess.principalId === localAccess.principalId &&
      ownerAccess.actantId === localAccess.actantId &&
      !this.options.runtime.teamIdentity
    );
  }

  private async flushPendingApprovalBatch(batchKey: string): Promise<void> {
    const batch = this.pendingApprovalBatches.get(batchKey);
    if (!batch) return;
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    this.pendingApprovalBatches.delete(batchKey);
    const store = this.options.approvalChallenges;
    if (this.stopped || !store || batch.items.length === 0) return;
    const liveAccount =
      await this.options.platform.findActiveChannelAccountByConversationInternal(
        this.options.tenantId,
        batch.conversationId,
      );
    if (
      !liveAccount ||
      liveAccount.accountId !== batch.accountId ||
      !liveAccount.ownerPeerId ||
      !this.isPersonalOwnerWeChatDm(
        liveAccount,
        batch.ownerAccess,
        liveAccount.ownerPeerId,
        "dm",
        false,
      ) ||
      !(await this.options.humanIsCurrent(batch.ownerAccess))
    ) {
      return;
    }
    const items = batch.items.filter(
      (item) =>
        !store.hasActiveChannelApprovalChallengeForApproval(
          liveAccount.accountId,
          item.approvalId,
        ),
    );
    if (items.length === 0) return;
    let code = randomInt(0, 10000).toString().padStart(4, "0");
    for (let attempt = 0; attempt < 16; attempt++) {
      if (
        !store.isActiveChannelApprovalCodeInUse(
          liveAccount.accountId,
          liveAccount.ownerPeerId,
          code,
        )
      ) {
        break;
      }
      code = randomInt(0, 10000).toString().padStart(4, "0");
    }
    const challenge = store.createChannelApprovalChallenge({
      accountId: liveAccount.accountId,
      ownerPeerId: liveAccount.ownerPeerId,
      principalId: batch.ownerAccess.principalId,
      sessionId: batch.sessionId,
      code,
      items,
      ttlMs: this.options.approvalChallengeTtlMs ?? DEFAULT_APPROVAL_CHALLENGE_TTL_MS,
    });
    const promptText = formatWeChatApprovalPrompt(items, code);
    try {
      await this.options.supervisor.deliverOutbound({
        delivery_id: `appr_${randomUUID().slice(0, 12)}`,
        channel: liveAccount.channel,
        external_account_id: liveAccount.externalAccountId,
        peer_id: liveAccount.ownerPeerId,
        chat_kind: "dm",
        mode: "proactive_text",
        text: promptText,
        ...(liveAccount.channel === "wechat"
          ? { keep_reply_context: true }
          : {}),
        ...(batch.replyTurnId
          ? { reply_to_message_id: batch.replyTurnId }
          : {}),
      });
    } catch (error) {
      store.cancelChannelApprovalChallenge(challenge.challengeId);
      this.options.onError?.(error, `flushPendingApprovalBatch:${batchKey}`);
    }
  }

  private clearActiveTypingThreadsForAccount(accountId: string) {
    const prefix = `${accountId}:`;
    for (const [key, entry] of this.activeTypingThreads) {
      if (entry.accountId === accountId || key.startsWith(prefix)) {
        this.activeTypingThreads.delete(key);
        if (!this.stopped && entry.started && entry.peerId) {
          void this.options.supervisor
            .deliverOutbound({
              delivery_id: `typing_${randomUUID().slice(0, 12)}`,
              channel: entry.channel,
              external_account_id: entry.externalAccountId,
              peer_id: entry.peerId,
              chat_kind: "dm",
              mode: "typing",
              thread_key: entry.threadId,
              typing_active: false,
            })
            .catch(() => {});
        }
      }
    }
  }

  private clearAllActiveTypingThreads() {
    for (const entry of this.activeTypingThreads.values()) {
      if (entry.started && entry.peerId) {
        void this.options.supervisor
          .deliverOutbound({
            delivery_id: `typing_${randomUUID().slice(0, 12)}`,
            channel: entry.channel,
            external_account_id: entry.externalAccountId,
            peer_id: entry.peerId,
            chat_kind: "dm",
            mode: "typing",
            thread_key: entry.threadId,
            typing_active: false,
          })
          .catch(() => {});
      }
    }
    this.activeTypingThreads.clear();
  }

  private disposeRuntimeListener(accountId: string) {
    this.accountListenerGeneration.set(
      accountId,
      (this.accountListenerGeneration.get(accountId) ?? 0) + 1,
    );
    const exact = this.runtimeListeners.get(accountId);
    if (exact) {
      this.runtimeListeners.delete(accountId);
      exact();
    }
    const prefix = `${accountId}:`;
    for (const key of this.attachingListeners.keys()) {
      if (key === accountId || key.startsWith(prefix)) {
        this.attachingListeners.delete(key);
      }
    }
    for (const [key, batch] of this.pendingApprovalBatches) {
      if (key.startsWith(prefix)) {
        if (batch.timer) clearTimeout(batch.timer);
        this.pendingApprovalBatches.delete(key);
      }
    }
    for (const [key, batch] of this.pendingInboundBatches) {
      if (key.startsWith(prefix)) {
        if (batch.idleTimer) clearTimeout(batch.idleTimer);
        if (batch.maxWaitTimer) clearTimeout(batch.maxWaitTimer);
        this.pendingInboundBatches.delete(key);
      }
    }
    for (const key of this.lastOrdinaryInputByRoute.keys()) {
      if (key.startsWith(prefix)) {
        this.lastOrdinaryInputByRoute.delete(key);
      }
    }
    for (const key of this.recentOrdinaryInputsByRoute.keys()) {
      if (key.startsWith(prefix)) {
        this.recentOrdinaryInputsByRoute.delete(key);
      }
    }
    for (const [key, dispose] of this.runtimeListeners) {
      if (key.startsWith(prefix)) {
        this.runtimeListeners.delete(key);
        dispose();
      }
    }
    for (const [key, entry] of this.streamThrottles) {
      if (key.startsWith(prefix)) {
        if (entry.timer) clearTimeout(entry.timer);
        this.streamThrottles.delete(key);
      }
    }
    for (const key of this.completedStreamRoots) {
      if (key.startsWith(prefix)) {
        this.completedStreamRoots.delete(key);
      }
    }
    this.clearActiveTypingThreadsForAccount(accountId);
  }

  private async finishStreamThrottle(accountId: string, rootId: string) {
    const key = `${accountId}:${rootId}`;
    this.completedStreamRoots.add(key);
    while (this.completedStreamRoots.size > 256) {
      const oldest = this.completedStreamRoots.values().next().value;
      if (!oldest) break;
      this.completedStreamRoots.delete(oldest);
    }
    const entry = this.streamThrottles.get(key);
    if (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      this.streamThrottles.delete(key);
      await entry.inFlight.catch(() => {});
    }
  }

  private scheduleStreamProgressChunk(
    account: ChannelAccountView,
    origin: ChannelDeliveryView["origin"],
    rootId: string,
    text: string,
    replyToMessageId: string | null,
    targetPeerId: string | null = null,
  ) {
    const key = `${account.accountId}:${rootId}`;
    if (this.completedStreamRoots.has(key)) return;
    let entry = this.streamThrottles.get(key);
    const now = Date.now();
    if (!entry) {
      while (this.streamThrottles.size >= 200) {
        const oldestKey = this.streamThrottles.keys().next().value!;
        const oldest = this.streamThrottles.get(oldestKey);
        if (oldest?.timer) clearTimeout(oldest.timer);
        this.streamThrottles.delete(oldestKey);
      }
      entry = {
        origin,
        lastSentAt: 0,
        lastLen: 0,
        latestText: text,
        account,
        targetPeerId,
        rootId,
        replyToMessageId,
        timer: null,
        inFlight: Promise.resolve(),
      };
      this.streamThrottles.set(key, entry);
    }
    entry.latestText = text;
    entry.account = account;
    entry.targetPeerId = targetPeerId;
    entry.replyToMessageId = replyToMessageId;

    const flush = () => {
      const cur = this.streamThrottles.get(key);
      if (!cur || this.stopped || this.completedStreamRoots.has(key)) return;
      cur.timer = null;
      if (cur.latestText.length === cur.lastLen) {
        return;
      }
      cur.lastSentAt = Date.now();
      cur.lastLen = cur.latestText.length;
      const chunkText = cur.latestText;
      const accountSnapshot = cur.account;
      const rootIdSnapshot = cur.rootId;
      const replyToSnapshot = cur.replyToMessageId;
      const peerSnapshot = cur.targetPeerId;
      cur.inFlight = cur.inFlight
        .catch(() => {})
        .then(async () => {
          const live = await this.findAccountByIdInternal(
            accountSnapshot.accountId,
          );
          const peerId = peerSnapshot ?? live?.ownerPeerId ?? null;
          if (!live || !peerId || live.status === "paused" || !live.autoReply) return;
          if (!peerSnapshot && !this.canAutoSend(live, cur.origin)) return;
          const access = this.options.resolveOwnerAccess(live.ownerPrincipalId);
          if (
            !access ||
            !(await this.options.humanIsCurrent(access)) ||
            this.stopped ||
            this.streamThrottles.get(key) !== cur
          )
            return;
          await this.options.supervisor.deliverOutbound({
            delivery_id: `prog_${randomUUID().slice(0, 12)}`,
            channel: accountSnapshot.channel,
            external_account_id: accountSnapshot.externalAccountId,
            peer_id: peerId,
            chat_kind: "dm",
            mode: "progress_chunk",
            text: chunkText,
            thread_key: rootIdSnapshot,
            ...(replyToSnapshot
              ? { reply_to_message_id: replyToSnapshot }
              : {}),
          });
        })
        .catch(() => {});
    };

    const elapsed = now - entry.lastSentAt;
    const deltaChars = text.length - entry.lastLen;
    if (
      entry.lastSentAt === 0 ||
      (elapsed >= 500 && deltaChars >= 40) ||
      deltaChars >= 160
    ) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      flush();
    } else if (!entry.timer) {
      entry.timer = setTimeout(flush, Math.max(50, 500 - elapsed));
      entry.timer.unref?.();
    }
  }

  private clearReceiptTimer(id: string, attempt?: number) {
    const timer = this.receiptTimers.get(id);
    if (!timer || (attempt !== undefined && timer.attempt !== attempt)) return;
    clearTimeout(timer.handle);
    this.receiptTimers.delete(id);
  }

  private async settleUnconfirmedDelivery(
    account: ChannelAccountView,
    deliveryId: string,
    reason: "timeout" | "restart" | "dispatch" | "disabled",
    attempt?: number,
  ) {
    const updated =
      await this.options.platform.updateChannelDeliveryStateInternal(
        this.options.tenantId,
        deliveryId,
        {
          state: reason === "disabled" ? "failed" : "quarantined",
          onlyUnsettled: true,
          expectedAttempt: attempt,
          gateway: {
            channel: account.channel,
            externalAccountId: account.externalAccountId,
          },
          errorClass:
            reason === "disabled"
              ? "dispatch-disabled"
              : `${account.channel === "wechat" ? "wechat" : "channel"}-outcome-unknown:${reason}`,
        },
      );
    if (!updated) {
      await this.outboundAttachments.cleanupDelivery(deliveryId);
      return;
    }
    this.deliveryTextCache.delete(deliveryId);
    await this.outboundAttachments.cleanupDelivery(deliveryId);
    this.broadcastToOwner(await this.ownerOfAccount(updated.accountId), {
      type: "delivery_receipt",
      accountId: updated.accountId,
      deliveryId,
      runtimeInputId: updated.runtimeInputId,
      runtimeEventSeq: updated.runtimeEventSeq,
      state: updated.state,
      errorClass: updated.errorClass,
    });
  }

  private watchReceipt(
    account: ChannelAccountView,
    deliveryId: string,
    text: string,
    attempt: number,
    attachmentStats?: { count: number; totalBytes: number },
  ) {
    // iLink delivers sequential 3500-byte chunks and uploads attachments sequentially.
    // Allow a UTF-8 boundary, attachment upload budget, and connection retry.
    // No polling and no replay on timeout.
    const wait = computeChannelReceiptTimeoutMs(
      account.channel,
      text,
      attachmentStats,
      this.options.receiptTimeoutMs,
    );
    this.clearReceiptTimer(deliveryId);
    const timer = setTimeout(() => {
      if (this.receiptTimers.get(deliveryId)?.handle !== timer) return;
      this.receiptTimers.delete(deliveryId);
      if (!this.stopped)
        void this.settleUnconfirmedDelivery(account, deliveryId, "timeout", attempt).catch(
          (err) => this.options.onError?.(err, "channelReceiptTimeout"),
        );
    }, wait);
    timer.unref?.();
    this.receiptTimers.set(deliveryId, { handle: timer, attempt });
  }

  private async dispatchOutboundToGateway(
    account: ChannelAccountView,
    deliveryId: string,
    peerId: string,
    mode: ChannelDeliveryView["deliveryMode"],
    text: string,
    replyToMessageId: string | null,
    threadKey: string | null,
    rethrowOnFailure: boolean,
    autoOrigin?: ChannelDeliveryView["origin"],
    attempt = 0,
    recovery?: ChannelDeliveryView,
    attachmentOptions?: {
      hasAttachments?: boolean;
      conversationId?: string;
      sharedMemberId?: string;
    },
  ): Promise<void> {
    if (this.stopped) return;
    const dispatchKey = `${deliveryId}:${attempt}`;
    if (this.inFlightDispatches.has(dispatchKey)) return;
    this.inFlightDispatches.add(dispatchKey);
    try {
    const expectsAttachments = Boolean(
      attachmentOptions?.hasAttachments ||
        this.outboundAttachments.hasClaimedDelivery(deliveryId),
    );
    if (
      autoOrigin &&
      !(await this.stillAllowed(
        account,
        autoOrigin,
        attachmentOptions?.sharedMemberId,
      ))
    ) {
      if (!this.stopped)
        await this.settleUnconfirmedDelivery(account, deliveryId, "disabled", attempt);
      return;
    }
    if (recovery) {
      // Runtime may have been slow enough for an earlier send to settle.
      const live = await this.options.platform.findChannelDeliveryInternal(
        this.options.tenantId,
        deliveryId,
      );
      if (
        this.stopped ||
        !live ||
        live.state !== recovery.state ||
        live.attemptCount !== recovery.attemptCount ||
        live.updatedAt !== recovery.updatedAt
      )
        return;
    }
    if (account.channel !== "wechat" && !(await this.options.platform.claimChannelDispatchInternal(
      this.options.tenantId, deliveryId, account.accountId, attempt,
    ))) return;
    if (this.stopped) return;

    let verifiedAttachments: VerifiedDispatchAttachments | null = null;
    if (expectsAttachments) {
      try {
        verifiedAttachments =
          await this.outboundAttachments.verifyStagedForDispatch(deliveryId, {
            tenantId: this.options.tenantId,
            accountId: account.accountId,
            channel: account.channel,
            ...(attachmentOptions?.conversationId
              ? { conversationId: attachmentOptions.conversationId }
              : {}),
            peerId,
          });
      } catch (error) {
        const message =
          error instanceof OutboundAttachmentError
            ? error.message
            : "待发送附件校验失败，已中止发送。";
        const updated =
          await this.options.platform.updateChannelDeliveryStateInternal(
            this.options.tenantId,
            deliveryId,
            {
              state: "quarantined",
              onlyUnsettled: true,
              expectedAttempt: attempt,
              gateway: {
                channel: account.channel,
                externalAccountId: account.externalAccountId,
              },
              errorClass: "attachment-integrity-failed",
            },
          );
        this.deliveryTextCache.delete(deliveryId);
        if (updated) {
          this.broadcastToOwner(await this.ownerOfAccount(updated.accountId), {
            type: "delivery_receipt",
            accountId: updated.accountId,
            deliveryId,
            runtimeInputId: updated.runtimeInputId,
            runtimeEventSeq: updated.runtimeEventSeq,
            state: updated.state,
            errorClass: updated.errorClass,
          });
        }
        if (rethrowOnFailure) {
          throw new DomainError("conflict", message);
        }
        return;
      }
      if (!verifiedAttachments) {
        const updated =
          await this.options.platform.updateChannelDeliveryStateInternal(
            this.options.tenantId,
            deliveryId,
            {
              state: "quarantined",
              onlyUnsettled: true,
              expectedAttempt: attempt,
              gateway: {
                channel: account.channel,
                externalAccountId: account.externalAccountId,
              },
              errorClass: "attachment-staging-missing",
            },
          );
        this.deliveryTextCache.delete(deliveryId);
        if (updated) {
          this.broadcastToOwner(await this.ownerOfAccount(updated.accountId), {
            type: "delivery_receipt",
            accountId: updated.accountId,
            deliveryId,
            runtimeInputId: updated.runtimeInputId,
            runtimeEventSeq: updated.runtimeEventSeq,
            state: updated.state,
            errorClass: updated.errorClass,
          });
        }
        if (rethrowOnFailure) {
          throw new DomainError(
            "conflict",
            "暂存附件已失效，未发送不完整的回复，请让智能体重新发送。",
          );
        }
        return;
      }
    }

    const hasText = text.trim().length > 0;
    if (!hasText && !verifiedAttachments) {
      return;
    }

    this.deliveryTextCache.set(deliveryId, {
      text,
      hasAttachments: Boolean(verifiedAttachments),
      conversationId: attachmentOptions?.conversationId ?? account.conversationId,
      account,
      replyToMessageId,
    });
    while (this.deliveryTextCache.size > 256) {
      this.deliveryTextCache.delete(
        this.deliveryTextCache.keys().next().value!,
      );
    }

    // A terminal event can arrive before the HTTP 202.
    this.watchReceipt(
      account,
      deliveryId,
      text,
      attempt,
      verifiedAttachments
        ? {
            count: verifiedAttachments.count,
            totalBytes: verifiedAttachments.totalBytes,
          }
        : undefined,
    );
    try {
      await this.options.supervisor.deliverOutbound({
        delivery_id: deliveryId,
        attempt,
        channel: account.channel,
        external_account_id: account.externalAccountId,
        peer_id: peerId,
        chat_kind: "dm",
        mode: mode ?? "final_reply",
        ...(hasText ? { text } : {}),
        ...(verifiedAttachments ? { attachments: verifiedAttachments.paths } : {}),
        ...(threadKey ? { thread_key: threadKey } : {}),
        ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      });
    } catch (error) {
      this.clearReceiptTimer(deliveryId, attempt);
      if (!(error instanceof GatewayHttpError && [400, 401, 409].includes(error.status))) {
        await this.settleUnconfirmedDelivery(account, deliveryId, "dispatch", attempt);
        if (rethrowOnFailure)
          throw new ApplicationUnavailable("发送结果未知，请先核对相应通道中的消息。");
        return;
      }
      if (error.status !== 409) {
        await this.outboundAttachments.cleanupDelivery(deliveryId);
      }
      const baseErrorClass =
        error instanceof GatewayHttpError && error.status === 409
          ? "account_not_running"
          : "gateway_dispatch_failed";
      const errorClass = verifiedAttachments
        ? `${baseErrorClass}:with-attachments`
        : baseErrorClass;
      const updated =
        await this.options.platform.updateChannelDeliveryStateInternal(
          this.options.tenantId,
          deliveryId,
          {
            state: "failed",
            onlyUnsettled: true,
            expectedAttempt: attempt,
            errorClass,
            incrementAttempt: true,
          },
        );
      if (updated) {
        this.broadcastToOwner(
          await this.ownerOfAccount(account.accountId),
          {
            type: "delivery_receipt",
            accountId: updated.accountId,
            deliveryId,
            runtimeInputId: updated.runtimeInputId,
            runtimeEventSeq: updated.runtimeEventSeq,
            state: "failed",
            errorClass: updated.errorClass,
          },
        );
      }
      if (rethrowOnFailure) {
        if (error instanceof GatewayHttpError && error.status === 409) {
          throw new DomainError("conflict", error.message);
        }
        throw new ApplicationUnavailable(
          error instanceof Error ? error.message : "投递到消息网关失败。",
        );
      }
    }
    } finally {
      this.inFlightDispatches.delete(dispatchKey);
    }
  }

  private clearClaimHintsForAccount(accountId: string): void {
    const prefix = `${accountId}:`;
    for (const key of this.claimHintSentAt.keys()) {
      if (key.startsWith(prefix)) {
        this.claimHintSentAt.delete(key);
      }
    }
  }

  private async sendUnclaimedClaimHint(
    account: ChannelAccountView,
    msg: Extract<GatewaySseEvent, { type: "inbound_message" }>,
    text: string,
    cooldownMs: number,
  ): Promise<void> {
    const key = `${account.accountId}:${msg.peer_id}`;
    const now = Date.now();
    const lastSent = this.claimHintSentAt.get(key);
    if (lastSent !== undefined && now - lastSent < cooldownMs) {
      return;
    }
    if (this.claimHintSentAt.has(key)) {
      this.claimHintSentAt.delete(key);
    }
    this.claimHintSentAt.set(key, now);
    while (this.claimHintSentAt.size > 256) {
      const oldest = this.claimHintSentAt.keys().next().value;
      if (!oldest) break;
      this.claimHintSentAt.delete(oldest);
    }
    await this.options.supervisor
      .deliverOutbound({
        delivery_id: `claim_hint_${randomUUID().slice(0, 12)}`,
        channel: account.channel,
        external_account_id: account.externalAccountId,
        peer_id: msg.peer_id,
        chat_kind: "dm",
        mode: "proactive_text",
        text,
        ...(msg.reply_turn_id
          ? { reply_to_message_id: msg.reply_turn_id }
          : {}),
      })
      .catch(() => {});
  }

  private async ownerOfAccount(accountId: string): Promise<string> {
    const found = await this.findAccountByIdInternal(accountId);
    return found?.ownerPrincipalId ?? "";
  }

  private async handleDeliveryReceipt(
    receipt: Extract<GatewaySseEvent, { type: "delivery_receipt" }>,
  ): Promise<void> {
    if (
      !receipt.delivery_id ||
      !receipt.external_account_id ||
      (receipt.attempt !== undefined && (!Number.isSafeInteger(receipt.attempt) || receipt.attempt < 0)) ||
      (receipt.reason_class != null && typeof receipt.reason_class !== "string") ||
      !channelKindSchema.safeParse(receipt.channel).success ||
      !["delivered", "quarantined", "retryable_failed"].includes(receipt.status)
    )
      return;
    const state = classifyOutboundReceiptState(
      receipt.status,
      receipt.reason_class ?? null,
    );
    const hasStagedForReceipt = this.outboundAttachments.hasClaimedDelivery(
      receipt.delivery_id,
    );
    const rawReasonClass = receipt.reason_class ?? null;
    const errorClassForReceipt =
      (state === "failed" || state === "quarantined") && hasStagedForReceipt
        ? rawReasonClass
          ? isAttachmentDeliveryErrorClass(rawReasonClass)
            ? rawReasonClass
            : `${rawReasonClass}:with-attachments`.slice(0, 200)
          : `${state === "failed" ? "retryable_failed" : "quarantined"}:with-attachments`
        : rawReasonClass;
    const updated =
      await this.options.platform.updateChannelDeliveryStateInternal(
        this.options.tenantId,
        receipt.delivery_id,
        {
          state,
          gateway: {
            channel: receipt.channel,
            externalAccountId: receipt.external_account_id,
          },
          expectedAttempt: receipt.attempt ?? 0,
          errorClass: errorClassForReceipt,
          incrementAttempt: state === "failed",
        },
      );
    if (!updated) return;

    this.clearReceiptTimer(receipt.delivery_id, receipt.attempt ?? 0);
    const ownerPrincipalId = await this.ownerOfAccount(updated.accountId);

    if (ownerPrincipalId) {
      this.broadcastToOwner(ownerPrincipalId, {
        type: "delivery_receipt",
        accountId: updated.accountId,
        deliveryId: receipt.delivery_id,
        runtimeInputId: updated.runtimeInputId,
        runtimeEventSeq: updated.runtimeEventSeq,
        state: updated.state,
        errorClass: updated.errorClass,
      });
    }

    if (updated.state === "delivered" || updated.state === "quarantined") {
      // Delivered or quarantined (permanent/partial/unknown error): clear retry timer,
      // clean up any staged temporary attachment files, and never auto-retry.
      const pendingTimer = this.retryTimers.get(receipt.delivery_id);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        this.retryTimers.delete(receipt.delivery_id);
      }
      await this.outboundAttachments.cleanupDelivery(receipt.delivery_id);
      if (updated.state === "delivered" || unsafeChannelReplay(updated)) {
        this.deliveryTextCache.delete(receipt.delivery_id);
      }
      return;
    }

    // Retryable failure: bounded backoff up to `retryDelays.length` attempts.
    if (
      !this.stopped &&
      updated.attemptCount <= this.retryDelays.length &&
      !this.retryTimers.has(receipt.delivery_id)
    ) {
      const delayMs =
        this.retryDelays[
          Math.min(
            Math.max(0, updated.attemptCount - 1),
            this.retryDelays.length - 1,
          )
        ] ?? 2000;
      const timer = setTimeout(async () => {
        this.retryTimers.delete(receipt.delivery_id);
        if (this.stopped) return;
        try {
          const delivery =
            await this.options.platform.findChannelDeliveryInternal(
              this.options.tenantId,
              receipt.delivery_id,
            );
          if (
            !delivery ||
            delivery.state !== "failed" ||
            delivery.attemptCount !== updated.attemptCount
          )
            return;
          if (unsafeChannelReplay(delivery)) {
            await this.outboundAttachments.cleanupDelivery(delivery.deliveryId);
            return;
          }
          const account = await this.findAccountByIdInternal(
            delivery.accountId,
          );
          if (
            !account ||
            account.status === "paused" ||
            !account.ownerPeerId ||
            !this.belongsToSession(account, delivery) ||
            !this.canAutoSend(account, delivery.origin)
          ) {
            await this.outboundAttachments.cleanupDelivery(delivery.deliveryId);
            return;
          }
          const cached = this.deliveryTextCache.get(delivery.deliveryId);
          const hasClaimedAttachments =
            this.outboundAttachments.hasClaimedDelivery(delivery.deliveryId);
          const hadAttachments = Boolean(
            cached?.hasAttachments ||
              hasClaimedAttachments ||
              delivery.errorClass?.includes(":with-attachments"),
          );
          if (hadAttachments && !hasClaimedAttachments) {
            return;
          }
          let text = cached?.text ?? "";
          let retryReplyToMessageId: string | null = delivery.replyToMessageId;
          if (!text && !hadAttachments && delivery.runtimeEventSeq !== null) {
            const ownerAccess = this.options.resolveOwnerAccess(
              account.ownerPrincipalId,
            );
            if (ownerAccess) {
              const evt = await this.options.runtime.readChannelEventForRetry(
                account.projectId,
                account.conversationId,
                delivery.runtimeEventSeq,
                ownerAccess,
              );
              text = evt?.text ?? "";
              if (
                account.channel === "wechat" &&
                evt?.deliveryKind === "thread_delivery"
              ) {
                retryReplyToMessageId = null;
              }
            }
          }
          if (!text.trim() && !hadAttachments) return;
          if (
            this.stopped ||
            !(await this.options.platform.claimChannelRetryInternal(
              this.options.tenantId,
              delivery,
            ))
          )
            return;
          await this.dispatchOutboundToGateway(
            account,
            delivery.deliveryId,
            delivery.peerId ?? account.ownerPeerId,
            delivery.deliveryMode ?? "final_reply",
            text,
            retryReplyToMessageId,
            null,
            false,
            delivery.origin,
            delivery.attemptCount,
            undefined,
            {
              hasAttachments: hadAttachments,
              conversationId: cached?.conversationId ?? account.conversationId,
            },
          );
        } catch (err) {
          this.options.onError?.(err, `retryTimer:${receipt.delivery_id}`);
        }
      }, delayMs);
      timer.unref?.();
      this.retryTimers.set(receipt.delivery_id, timer);
    }
  }
}
