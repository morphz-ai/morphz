import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, type Dirent } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  CHANNEL_ATTACH_REPLY_INTENT,
  MAX_OUTBOUND_ATTACHMENTS_PER_REPLY,
  MAX_OUTBOUND_ATTACHMENTS_TOTAL_BYTES,
} from "../../core/src/channel-delivery-policy.js";
import {
  maxMessageAttachmentBytes,
  messageAttachmentSizeIssue,
} from "../../core/src/message-attachment-policy.js";

export type OutboundAttachmentErrorCode =
  | "invalid"
  | "forbidden"
  | "conflict"
  | "not_found";

export class OutboundAttachmentError extends Error {
  constructor(
    public readonly code: OutboundAttachmentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OutboundAttachmentError";
  }
}

export type OutboundAttachmentSourceKind =
  | "workspace"
  | "directory"
  | "document"
  | "reader"
  | "attachment"
  | "generated";

export type OutboundAttachmentSourceSpec =
  | { kind: "workspace"; path: string; sha256?: string }
  | { kind: "directory"; grantId: string; path: string; sha256?: string }
  | { kind: "document"; artifactId: string; revision: number; sha256?: string }
  | { kind: "reader"; artifactId: string; revision: number; sha256?: string }
  | { kind: "attachment"; assetId: string; sha256?: string }
  | {
      kind: "generated";
      encoding?: "utf8" | "base64";
      content: string;
      mime?: string;
    };

export type OutboundAttachmentTurnBinding = {
  tenantId: string;
  accountId: string;
  channel: "wechat";
  conversationId: string;
  projectId: string;
  peerId: string;
  principalId: string;
  actorActantId: string;
  inputId: string;
  origin: "im" | "morphz_ui";
  accountRole: "owner" | "shared_invitee";
  memberId?: string;
};

export type StageOutboundAttachmentInput = {
  commandId: string;
  sourceKind: OutboundAttachmentSourceKind;
  sourceRef: string;
  name: string;
  explicitFilename?: string;
  requiredExtension?: string;
  mime?: string;
  bytes: Uint8Array;
  expectedSha256?: string;
  versionRef?: string;
  assertSource?: () => void | Promise<void>;
};

export type StagedOutboundAttachment = {
  index: number;
  commandId: string;
  sourceKind: OutboundAttachmentSourceKind;
  sourceRef: string;
  name: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
  versionRef: string;
  stagedPath: string;
  itemDir: string;
  ino: bigint | number;
  dev: bigint | number;
  stagedAt: string;
};

export type StageOutboundAttachmentResult = {
  ticketId: string;
  commandId: string;
  deduplicated: boolean;
  binding: OutboundAttachmentTurnBinding;
  attachment: {
    name: string;
    mime: string;
    sizeBytes: number;
    sha256: string;
    sourceKind: OutboundAttachmentSourceKind;
    versionRef: string;
  };
  countInTurn: number;
  maxPerTurn: number;
  totalBytesInTurn: number;
};

export type VerifiedDispatchAttachments = {
  ticketId: string;
  deliveryId: string;
  binding: OutboundAttachmentTurnBinding;
  paths: string[];
  totalBytes: number;
  count: number;
  items: ReadonlyArray<{
    name: string;
    mime: string;
    sizeBytes: number;
    sha256: string;
    stagedPath: string;
    sourceKind: OutboundAttachmentSourceKind;
    versionRef: string;
  }>;
};

export type OutboundAttachmentDiagnostics = {
  stagedAttachments: number;
  deduplicatedAttachments: number;
  claimedDeliveries: number;
  rejectedAttachments: number;
  integrityFailures: number;
  cleanedStagingDirs: number;
  sweptOrphanDirs: number;
  activeTickets: number;
};

export type ChannelOutboundAttachmentBridge = {
  resolveTarget: (request: {
    tenantId: string;
    principalId: string;
    actorActantId: string;
    projectId: string;
    conversationId: string;
    inputId: string;
    channelOrigin?: {
      channel: string;
      accountId: string;
      peerName?: string;
    };
  }) => Promise<OutboundAttachmentTurnBinding>;
  stageAttachment: (
    binding: OutboundAttachmentTurnBinding,
    input: StageOutboundAttachmentInput,
  ) => Promise<StageOutboundAttachmentResult>;
};

const MAX_ACTIVE_TICKETS = 128;
const DEFAULT_TICKET_TTL_MS = 30 * 60 * 1000;
const MAX_FILENAME_BYTES = 120;
const TURN_DIR_PREFIX = "turn_";
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

const MAX_INLINE_GENERATED_BYTES = 700 * 1024;
const BLOCKED_GENERATED_EXTENSIONS = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".com",
  ".msi",
  ".scr",
  ".dmg",
  ".pkg",
  ".app",
  ".sh",
  ".bash",
  ".zsh",
  ".command",
  ".ps1",
  ".vbs",
  ".jar",
  ".apk",
  ".ipa",
  ".dll",
  ".so",
  ".dylib",
]);
const BINARY_ONLY_GENERATED_EXTENSIONS = new Set([
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".zip",
  ".docx",
  ".xlsx",
  ".pptx",
]);
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const MIME_BY_EXTENSION: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".ts": "text/typescript",
  ".js": "text/javascript",
  ".py": "text/plain",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx":
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".zip": "application/zip",
};

function toBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(toBuffer(bytes)).digest("hex");
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const len = Buffer.byteLength(ch, "utf8");
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return out;
}

function assertNormalizedRelativePosixPath(relPath: string): void {
  if (
    !relPath ||
    relPath.includes("\\") ||
    relPath.startsWith("/") ||
    relPath
      .split("/")
      .some((seg) => seg.length === 0 || seg === "." || seg === "..")
  ) {
    throw new OutboundAttachmentError(
      "invalid",
      "文件路径必须是规范的相对路径（不能以 ./ 开头、不能包含反斜杠或空路径段）。",
    );
  }
}

export function assertSafeScopedPath(
  rawPath: string,
  rootPath?: string,
): string {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new OutboundAttachmentError("invalid", "文件路径不能为空。");
  }
  if (rawPath.length > 4096) {
    throw new OutboundAttachmentError("invalid", "文件路径过长。");
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    throw new OutboundAttachmentError("invalid", "文件路径包含非法控制字符。");
  }
  if (rawPath.startsWith("~") && (rawPath === "~" || rawPath[1] === "/" || rawPath[1] === "\\")) {
    throw new OutboundAttachmentError(
      "forbidden",
      "不允许通过主目录缩写路径访问未授权文件。",
    );
  }
  const segments = rawPath.split(/[\\/]+/);
  if (segments.some((seg) => seg === "..")) {
    throw new OutboundAttachmentError(
      "forbidden",
      "文件路径不能包含上级目录跳转（..）。",
    );
  }
  if (rootPath !== undefined) {
    if (!rootPath || CONTROL_CHAR_RE.test(rootPath) || !isAbsolute(rootPath)) {
      throw new OutboundAttachmentError("forbidden", "授权目录路径无效。");
    }
    const resolvedRoot = resolve(rootPath);
    if (!isAbsolute(rawPath)) {
      assertNormalizedRelativePosixPath(rawPath);
    }
    const candidate = isAbsolute(rawPath)
      ? resolve(rawPath)
      : resolve(resolvedRoot, rawPath);
    const rel = relative(resolvedRoot, candidate);
    if (!rel || rel === "." || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
      throw new OutboundAttachmentError(
        "forbidden",
        "目标文件路径超出本次输入的授权目录范围。",
      );
    }
    const normalizedRel = rel.split(sep).join("/");
    assertNormalizedRelativePosixPath(normalizedRel);
    return normalizedRel;
  }
  if (isAbsolute(rawPath)) {
    throw new OutboundAttachmentError(
      "forbidden",
      "workspace 来源仅允许当前工作区内的相对路径，不允许绝对路径。",
    );
  }
  assertNormalizedRelativePosixPath(rawPath);
  return rawPath;
}

export function validateExplicitFilename(filename: string): string {
  const trimmed = filename.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith(".") ||
    CONTROL_CHAR_RE.test(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    WINDOWS_RESERVED_NAME_RE.test(trimmed)
  ) {
    throw new OutboundAttachmentError(
      "invalid",
      "文件名必须是安全的普通文件名，不能包含路径分隔符、控制字符或隐藏前缀。",
    );
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_FILENAME_BYTES) {
    throw new OutboundAttachmentError("invalid", "文件名过长。");
  }
  return trimmed;
}

export function deriveSafeAttachmentFilename(
  sourceName: string,
  explicitFilename?: string,
  requiredExtension?: string,
): string {
  const normalizedRequiredExt = requiredExtension
    ? (requiredExtension.startsWith(".") ? requiredExtension : `.${requiredExtension}`).toLowerCase()
    : undefined;

  if (explicitFilename !== undefined) {
    const checked = validateExplicitFilename(explicitFilename);
    const currentExt = extname(checked).toLowerCase();
    if (!currentExt && normalizedRequiredExt) {
      const stem = truncateUtf8(
        checked,
        MAX_FILENAME_BYTES - Buffer.byteLength(normalizedRequiredExt, "utf8"),
      );
      return `${stem || "attachment"}${normalizedRequiredExt}`;
    }
    if (
      normalizedRequiredExt &&
      currentExt &&
      currentExt !== normalizedRequiredExt
    ) {
      throw new OutboundAttachmentError(
        "invalid",
        `文件名扩展名（${currentExt}）与源产物格式（${normalizedRequiredExt}）不一致。`,
      );
    }
    return checked;
  }

  const rawBase = basename(sourceName.replaceAll("\\", "/"))
    .replace(CONTROL_CHAR_RE, "")
    .replace(/[:*?"<>|]/g, "_")
    .trim()
    .replace(/^\.+/, "");
  const fallbackStem = rawBase || "attachment";
  let ext = extname(fallbackStem).toLowerCase();
  let stem = ext ? fallbackStem.slice(0, -ext.length) : fallbackStem;
  if (!stem || WINDOWS_RESERVED_NAME_RE.test(stem)) {
    stem = `file_${stem || "attachment"}`;
  }
  if (!ext && normalizedRequiredExt) {
    ext = normalizedRequiredExt;
  }
  const safeExt = ext && ext.length <= 16 && /^\.[a-z0-9]+$/.test(ext) ? ext : "";
  const maxStemBytes = Math.max(
    1,
    MAX_FILENAME_BYTES - Buffer.byteLength(safeExt, "utf8"),
  );
  const finalStem = truncateUtf8(stem, maxStemBytes).trim() || "attachment";
  return `${finalStem}${safeExt}`;
}

export function validateOutboundAttachmentBytes(options: {
  name: string;
  bytes: Uint8Array;
  mime?: string;
  expectedSha256?: string;
}): {
  bytes: Buffer;
  sizeBytes: number;
  sha256: string;
  mime: string;
} {
  const buf = toBuffer(options.bytes);
  const sizeBytes = buf.byteLength;
  const sizeIssue = messageAttachmentSizeIssue({
    name: options.name,
    size: sizeBytes,
  });
  if (sizeIssue) {
    throw new OutboundAttachmentError("invalid", sizeIssue);
  }

  if (options.expectedSha256 !== undefined) {
    if (!SHA256_HEX_RE.test(options.expectedSha256)) {
      throw new OutboundAttachmentError(
        "invalid",
        "期望的文件 sha256 格式无效。",
      );
    }
  }

  const actualSha256 = sha256Hex(buf);
  if (options.expectedSha256 && actualSha256 !== options.expectedSha256) {
    throw new OutboundAttachmentError(
      "conflict",
      "文件版本摘要不匹配，可能已被修改，未加入微信回复附件。",
    );
  }

  const ext = extname(options.name).toLowerCase();
  if (ext === ".pdf") {
    if (sizeBytes < 5 || !buf.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
      throw new OutboundAttachmentError(
        "invalid",
        "PDF 文件头无效，拒绝发送损坏或伪装的 PDF 文件。",
      );
    }
  } else if (ext === ".png") {
    if (
      sizeBytes < 8 ||
      !buf.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    ) {
      throw new OutboundAttachmentError(
        "invalid",
        "PNG 图片文件头无效，拒绝发送损坏或伪装的图片。",
      );
    }
  } else if (ext === ".jpg" || ext === ".jpeg") {
    if (
      sizeBytes < 3 ||
      !buf.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))
    ) {
      throw new OutboundAttachmentError(
        "invalid",
        "JPEG 图片文件头无效，拒绝发送损坏或伪装的图片。",
      );
    }
  } else if (ext === ".webp") {
    if (
      sizeBytes < 12 ||
      buf.subarray(0, 4).toString("ascii") !== "RIFF" ||
      buf.subarray(8, 12).toString("ascii") !== "WEBP"
    ) {
      throw new OutboundAttachmentError(
        "invalid",
        "WebP 图片文件头无效，拒绝发送损坏或伪装的图片。",
      );
    }
  } else if (ext === ".gif") {
    const header = sizeBytes >= 6 ? buf.subarray(0, 6).toString("ascii") : "";
    if (header !== "GIF87a" && header !== "GIF89a") {
      throw new OutboundAttachmentError(
        "invalid",
        "GIF 图片文件头无效，拒绝发送损坏或伪装的图片。",
      );
    }
  }

  const inferredMime =
    (options.mime && options.mime.trim()) ||
    MIME_BY_EXTENSION[ext] ||
    "application/octet-stream";

  return {
    bytes: buf,
    sizeBytes,
    sha256: actualSha256,
    mime: inferredMime,
  };
}

export function assertValidSendIntent(intent: unknown): void {
  if (intent !== CHANNEL_ATTACH_REPLY_INTENT) {
    throw new OutboundAttachmentError(
      "forbidden",
      "发送意图无效：仅允许明确附着到当前微信回复。",
    );
  }
}

export type WechatAccountSnapshot = {
  accountId: string;
  channel: string;
  projectId: string;
  conversationId: string;
  status: string;
  autoReply: boolean;
  syncUiReplies: boolean;
  ownerPeerId: string | null;
  ownerPrincipalId: string;
  accountRole?: "owner" | "shared_invitee";
  boundMemberId?: string | null;
};

export type WechatTargetLookupDeps = {
  findActiveAccountByConversation: (
    conversationId: string,
  ) => Promise<WechatAccountSnapshot | null>;
  getAccountById: (accountId: string) => Promise<WechatAccountSnapshot | null>;
  findInboundDeliveryByInput: (
    accountId: string,
    inputId: string,
  ) => Promise<{
    externalMessageId: string | null;
    replyToMessageId: string | null;
    peerId?: string | null;
  } | null>;
  getCachedInputReplyMeta?: (inputId: string) =>
    | {
        accountId?: string;
        peerId?: string;
        replyToMessageId: string | null;
        replyTurnId: string;
      }
    | undefined;
  findSharedMemberByConversation?: (conversationId: string) => Promise<{
    memberId: string;
    ownerPrincipalId: string;
    memberPrincipalId: string;
    dialogueProjectId: string;
    dialogueConversationId: string;
    status: string;
  } | null>;
  findChannelPeerBinding?: (
    accountId: string,
    peerId: string,
  ) => Promise<{
    conversationId: string;
    state: string;
  } | null>;
};

export async function resolveWechatOutboundTarget(
  request: {
    tenantId: string;
    principalId: string;
    actorActantId: string;
    projectId: string;
    conversationId: string;
    inputId: string;
    channelOrigin?: {
      channel: string;
      accountId: string;
      peerName?: string;
    };
  },
  deps: WechatTargetLookupDeps,
): Promise<OutboundAttachmentTurnBinding> {
  if (request.channelOrigin && request.channelOrigin.channel !== "wechat") {
    throw new OutboundAttachmentError(
      "forbidden",
      "当前输入来自非微信通道，不支持微信附件交付。",
    );
  }

  const cachedMeta = deps.getCachedInputReplyMeta?.(request.inputId);

  // Path 1: Owner's direct channel conversation.
  const ownerAccount = await deps.findActiveAccountByConversation(
    request.conversationId,
  );
  if (ownerAccount && ownerAccount.accountRole !== "shared_invitee") {
    if (ownerAccount.channel !== "wechat") {
      throw new OutboundAttachmentError(
        "forbidden",
        "当前通道不是微信，暂不支持在回复中附带文件。",
      );
    }
    if (
      request.channelOrigin &&
      request.channelOrigin.accountId !== ownerAccount.accountId
    ) {
      throw new OutboundAttachmentError(
        "forbidden",
        "当前输入的通道来源与目标微信账号不一致。",
      );
    }
    if (ownerAccount.projectId !== request.projectId) {
      throw new OutboundAttachmentError(
        "forbidden",
        "当前项目与微信通道绑定项目不一致。",
      );
    }
    if (ownerAccount.ownerPrincipalId !== request.principalId) {
      throw new OutboundAttachmentError(
        "forbidden",
        "当前主体无权代表该微信通道账号向接收者发送附件。",
      );
    }
    if (ownerAccount.status === "paused") {
      throw new OutboundAttachmentError(
        "forbidden",
        "微信通道已暂停，不能发送附件。",
      );
    }
    if (!ownerAccount.autoReply) {
      throw new OutboundAttachmentError(
        "forbidden",
        "微信通道已关闭自动回复（人工接管中），不能自动外发附件。",
      );
    }
    if (!ownerAccount.ownerPeerId) {
      throw new OutboundAttachmentError(
        "forbidden",
        "微信通道尚未完成本人绑定，无法确定当前接收者。",
      );
    }

    const inbound = await deps.findInboundDeliveryByInput(
      ownerAccount.accountId,
      request.inputId,
    );
    const hasInboundEvidence =
      Boolean(inbound) ||
      (cachedMeta?.accountId === ownerAccount.accountId &&
        Boolean(cachedMeta.peerId)) ||
      request.channelOrigin?.accountId === ownerAccount.accountId;

    if (hasInboundEvidence) {
      const inboundPeer = inbound?.peerId ?? cachedMeta?.peerId ?? null;
      if (inboundPeer && inboundPeer !== ownerAccount.ownerPeerId) {
        throw new OutboundAttachmentError(
          "forbidden",
          "入站消息发送者与该微信账号绑定接收者不一致。",
        );
      }
      return {
        tenantId: request.tenantId,
        accountId: ownerAccount.accountId,
        channel: "wechat",
        conversationId: request.conversationId,
        projectId: request.projectId,
        peerId: ownerAccount.ownerPeerId,
        principalId: request.principalId,
        actorActantId: request.actorActantId,
        inputId: request.inputId,
        origin: "im",
        accountRole: "owner",
      };
    }

    if (!ownerAccount.syncUiReplies) {
      throw new OutboundAttachmentError(
        "forbidden",
        "当前微信通道未开启端内回复同步，不能从此端内输入向微信发送附件。",
      );
    }
    return {
      tenantId: request.tenantId,
      accountId: ownerAccount.accountId,
      channel: "wechat",
      conversationId: request.conversationId,
      projectId: request.projectId,
      peerId: ownerAccount.ownerPeerId,
      principalId: request.principalId,
      actorActantId: request.actorActantId,
      inputId: request.inputId,
      origin: "morphz_ui",
      accountRole: "owner",
    };
  }

  // Path 2: Shared member's WeChat DM conversation (strictly scoped to the active inbound peer).
  const member = deps.findSharedMemberByConversation
    ? await deps.findSharedMemberByConversation(request.conversationId)
    : null;
  if (member) {
    if (member.status !== "active") {
      throw new OutboundAttachmentError(
        "forbidden",
        "共享成员访问已停用或失效，不能发送微信附件。",
      );
    }
    if (
      member.memberPrincipalId !== request.principalId ||
      member.dialogueProjectId !== request.projectId ||
      member.dialogueConversationId !== request.conversationId
    ) {
      throw new OutboundAttachmentError(
        "forbidden",
        "当前主体与共享会话归属不匹配，拒绝发送微信附件。",
      );
    }
    const accountId =
      request.channelOrigin?.accountId ?? cachedMeta?.accountId ?? null;
    if (!accountId) {
      throw new OutboundAttachmentError(
        "forbidden",
        "当前共享对话不是来自微信消息，无法向微信发送附件。",
      );
    }
    const account = await deps.getAccountById(accountId);
    if (!account || account.channel !== "wechat") {
      throw new OutboundAttachmentError(
        "forbidden",
        "未找到可用的微信通道账号。",
      );
    }
    if (account.status === "paused" || !account.autoReply) {
      throw new OutboundAttachmentError(
        "forbidden",
        "微信通道已暂停或关闭自动回复，不能发送附件。",
      );
    }
    const inbound = await deps.findInboundDeliveryByInput(
      account.accountId,
      request.inputId,
    );
    const peerId = inbound?.peerId ?? cachedMeta?.peerId ?? null;
    if (!peerId) {
      throw new OutboundAttachmentError(
        "forbidden",
        "无法确认当前共享会话对应的微信接收者，拒绝发送附件。",
      );
    }
    if (account.accountRole === "shared_invitee") {
      if (
        account.boundMemberId !== member.memberId ||
        (account.ownerPeerId && account.ownerPeerId !== peerId)
      ) {
        throw new OutboundAttachmentError(
          "forbidden",
          "共享成员与微信接收者绑定关系不匹配。",
        );
      }
    } else {
      const binding = deps.findChannelPeerBinding
        ? await deps.findChannelPeerBinding(account.accountId, peerId)
        : null;
      if (
        !binding ||
        binding.state !== "active" ||
        binding.conversationId !== member.dialogueConversationId
      ) {
        throw new OutboundAttachmentError(
          "forbidden",
          "当前微信接收者未有效绑定到此共享会话。",
        );
      }
    }
    return {
      tenantId: request.tenantId,
      accountId: account.accountId,
      channel: "wechat",
      conversationId: request.conversationId,
      projectId: request.projectId,
      peerId,
      principalId: request.principalId,
      actorActantId: request.actorActantId,
      inputId: request.inputId,
      origin: "im",
      accountRole: "shared_invitee",
      memberId: member.memberId,
    };
  }

  throw new OutboundAttachmentError(
    "forbidden",
    "当前会话未绑定微信通道，不能在回复中附带微信文件。",
  );
}

export type ApprovedSourceResolverDeps = {
  explicitFilename?: string;
  readWorkspaceFile?: (
    path: string,
    sha256?: string,
    writeRoot?: string,
  ) => Promise<{
    name: string;
    bytes: Uint8Array;
    sha256: string;
    assertSource: () => Promise<void>;
  }>;
  directories?: ReadonlyArray<{ grantId: string; path: string }>;
  attachments?: ReadonlyArray<{ assetId: string; name: string; mime?: string }>;
  readAcceptedAttachment?: (
    assetId: string,
  ) => Promise<{ mime: string; bytes: Uint8Array } | null>;
  readDocument?: (
    artifactId: string,
    revision: number,
  ) => Promise<{
    title: string;
    revision: number;
    markdown: string;
  }>;
  readReaderPdf?: (
    artifactId: string,
    revision: number,
  ) => Promise<{
    title: string;
    revision: number;
    byteLength: number;
    sha256: string;
    readAllBytes: () => Promise<Uint8Array>;
  }>;
};

export async function resolveApprovedOutboundAttachmentSource(
  source: OutboundAttachmentSourceSpec,
  deps: ApprovedSourceResolverDeps,
): Promise<{
  sourceKind: OutboundAttachmentSourceKind;
  sourceRef: string;
  name: string;
  requiredExtension?: string;
  mime?: string;
  bytes: Uint8Array;
  expectedSha256?: string;
  versionRef: string;
  assertSource?: () => void | Promise<void>;
}> {
  switch (source.kind) {
    case "workspace": {
      const normalizedPath = assertSafeScopedPath(source.path);
      if (!deps.readWorkspaceFile) {
        throw new OutboundAttachmentError(
          "forbidden",
          "当前执行节点未提供工作区文件读取权限。",
        );
      }
      const file = await deps.readWorkspaceFile(normalizedPath, source.sha256);
      return {
        sourceKind: "workspace",
        sourceRef: normalizedPath,
        name: file.name,
        bytes: file.bytes,
        expectedSha256: source.sha256 ?? file.sha256,
        versionRef: `sha256:${file.sha256.slice(0, 16)}`,
        assertSource: file.assertSource,
      };
    }
    case "directory": {
      const grant = deps.directories?.find((g) => g.grantId === source.grantId);
      if (!grant) {
        throw new OutboundAttachmentError(
          "forbidden",
          "本次输入未授权访问此目录。",
        );
      }
      const normalizedPath = assertSafeScopedPath(source.path, grant.path);
      if (!deps.readWorkspaceFile) {
        throw new OutboundAttachmentError(
          "forbidden",
          "当前执行节点未提供授权目录文件读取权限。",
        );
      }
      const file = await deps.readWorkspaceFile(
        normalizedPath,
        source.sha256,
        grant.path,
      );
      return {
        sourceKind: "directory",
        sourceRef: `${source.grantId}:${normalizedPath}`,
        name: file.name,
        bytes: file.bytes,
        expectedSha256: source.sha256 ?? file.sha256,
        versionRef: `sha256:${file.sha256.slice(0, 16)}`,
        assertSource: file.assertSource,
      };
    }
    case "document": {
      if (!deps.readDocument) {
        throw new OutboundAttachmentError(
          "forbidden",
          "当前环境不支持读取项目文档原件。",
        );
      }
      const doc = await deps.readDocument(source.artifactId, source.revision);
      if (doc.revision !== source.revision) {
        throw new OutboundAttachmentError(
          "conflict",
          "文档版本与请求版本不一致，未加入微信回复附件。",
        );
      }
      const bytes = Buffer.from(doc.markdown, "utf8");
      if (bytes.byteLength === 0) {
        throw new OutboundAttachmentError("invalid", "文档正文为空，不能作为附件发送。");
      }
      return {
        sourceKind: "document",
        sourceRef: `${source.artifactId}@r${doc.revision}`,
        name: `${doc.title || "文档"}.md`,
        requiredExtension: ".md",
        mime: "text/markdown",
        bytes,
        expectedSha256: source.sha256,
        versionRef: `r${doc.revision}`,
      };
    }
    case "reader": {
      if (!deps.readReaderPdf) {
        throw new OutboundAttachmentError(
          "forbidden",
          "当前环境不支持读取阅读器 PDF 原件。",
        );
      }
      const meta = await deps.readReaderPdf(source.artifactId, source.revision);
      if (meta.revision !== source.revision) {
        throw new OutboundAttachmentError(
          "conflict",
          "阅读器原件版本与请求版本不一致，未加入微信回复附件。",
        );
      }
      if (meta.byteLength <= 0 || meta.byteLength > maxMessageAttachmentBytes) {
        throw new OutboundAttachmentError(
          "invalid",
          meta.byteLength <= 0 ? "不能添加空文件。" : "附件不能超过 20 MB。",
        );
      }
      if (source.sha256 && source.sha256 !== meta.sha256) {
        throw new OutboundAttachmentError(
          "conflict",
          "阅读器 PDF 原件摘要不匹配，未加入微信回复附件。",
        );
      }
      const bytes = await meta.readAllBytes();
      if (bytes.byteLength !== meta.byteLength) {
        throw new OutboundAttachmentError(
          "conflict",
          "阅读器 PDF 原件长度与元数据不一致，已中止。",
        );
      }
      return {
        sourceKind: "reader",
        sourceRef: `${source.artifactId}@r${meta.revision}`,
        name: meta.title.toLowerCase().endsWith(".pdf")
          ? meta.title
          : `${meta.title || "document"}.pdf`,
        requiredExtension: ".pdf",
        mime: "application/pdf",
        bytes,
        expectedSha256: meta.sha256,
        versionRef: `r${meta.revision}`,
      };
    }
    case "attachment": {
      const declaration = deps.attachments?.find(
        (item) => item.assetId === source.assetId,
      );
      if (!declaration || !deps.readAcceptedAttachment) {
        throw new OutboundAttachmentError(
          "forbidden",
          "所选附件不属于本次已提交的输入，不能转发。",
        );
      }
      const accepted = await deps.readAcceptedAttachment(source.assetId);
      if (
        !accepted ||
        (declaration.mime && accepted.mime && declaration.mime !== accepted.mime)
      ) {
        throw new OutboundAttachmentError(
          "forbidden",
          "附件不存在或当前无权读取。",
        );
      }
      return {
        sourceKind: "attachment",
        sourceRef: source.assetId,
        name: declaration.name,
        mime: accepted.mime || declaration.mime,
        bytes: accepted.bytes,
        expectedSha256: source.sha256,
        versionRef: `asset:${source.assetId.slice(0, 16)}`,
      };
    }
    case "generated": {
      if (!deps.explicitFilename) {
        throw new OutboundAttachmentError(
          "invalid",
          "发送 generated 附件时必须提供带扩展名的 filename。",
        );
      }
      const checkedFilename = validateExplicitFilename(deps.explicitFilename);
      const ext = extname(checkedFilename).toLowerCase();
      if (!ext || !/^\.[a-z0-9]{1,12}$/.test(ext)) {
        throw new OutboundAttachmentError(
          "invalid",
          "generated 附件的 filename 必须包含有效文件扩展名（如 .md、.txt、.csv、.png）。",
        );
      }
      if (BLOCKED_GENERATED_EXTENSIONS.has(ext)) {
        throw new OutboundAttachmentError(
          "invalid",
          `出于安全考虑，不允许直接生成并发送可执行或脚本文件（${ext}）。`,
        );
      }
      const encoding = source.encoding ?? "utf8";
      let bytes: Buffer;
      if (encoding === "utf8") {
        if (BINARY_ONLY_GENERATED_EXTENSIONS.has(ext)) {
          throw new OutboundAttachmentError(
            "invalid",
            `${ext} 为二进制格式，请使用 encoding: "base64" 提供内容。`,
          );
        }
        bytes = Buffer.from(source.content, "utf8");
        if (bytes.includes(0)) {
          throw new OutboundAttachmentError(
            "invalid",
            "utf8 文本内容包含非法 NUL 字节，请检查编码或改用 base64。",
          );
        }
      } else {
        const cleaned = source.content.replace(/\s+/g, "");
        if (
          !cleaned ||
          cleaned.length % 4 !== 0 ||
          !STRICT_BASE64_RE.test(cleaned)
        ) {
          throw new OutboundAttachmentError(
            "invalid",
            "base64 内容格式无效。",
          );
        }
        bytes = Buffer.from(cleaned, "base64");
        if (bytes.byteLength === 0) {
          throw new OutboundAttachmentError("invalid", "解码后的附件内容为空。");
        }
      }
      if (bytes.byteLength > MAX_INLINE_GENERATED_BYTES) {
        throw new OutboundAttachmentError(
          "invalid",
          "单次内联生成的附件大小不能超过 700 KB。",
        );
      }
      const sha256 = sha256Hex(bytes);
      return {
        sourceKind: "generated",
        sourceRef: `generated:${sha256.slice(0, 16)}`,
        name: checkedFilename,
        ...(source.mime ? { mime: source.mime } : {}),
        bytes,
        expectedSha256: sha256,
        versionRef: `sha256:${sha256.slice(0, 16)}`,
      };
    }
  }
}

type TurnTicket = {
  ticketId: string;
  binding: OutboundAttachmentTurnBinding;
  state: "open" | "claimed" | "cleaned";
  deliveryId: string | null;
  turnDir: string;
  items: StagedOutboundAttachment[];
  totalBytes: number;
  createdAtMs: number;
  expiryTimer: ReturnType<typeof setTimeout> | null;
};

function bindingsMatch(
  stored: OutboundAttachmentTurnBinding,
  expected: {
    tenantId: string;
    accountId: string;
    channel: string;
    conversationId: string;
    peerId: string;
    principalId?: string;
    inputId: string;
  },
): boolean {
  if (stored.tenantId !== expected.tenantId) return false;
  if (stored.accountId !== expected.accountId) return false;
  if (stored.channel !== expected.channel) return false;
  if (stored.conversationId !== expected.conversationId) return false;
  if (stored.peerId !== expected.peerId) return false;
  if (stored.inputId !== expected.inputId) return false;
  if (
    expected.principalId !== undefined &&
    stored.principalId !== expected.principalId
  ) {
    return false;
  }
  return true;
}

async function assertNoSymlinkComponents(
  canonicalRoot: string,
  targetPath: string,
): Promise<void> {
  const rel = relative(canonicalRoot, targetPath);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new OutboundAttachmentError(
      "forbidden",
      "暂存文件路径超出受控暂存目录。",
    );
  }
  let current = canonicalRoot;
  const parts = rel.split(sep).filter(Boolean);
  for (const part of parts) {
    current = join(current, part);
    let statResult: Awaited<ReturnType<typeof lstat>>;
    try {
      statResult = await lstat(current);
    } catch {
      throw new OutboundAttachmentError(
        "conflict",
        "暂存附件已不存在或不可读取，已中止发送。",
      );
    }
    if (statResult.isSymbolicLink()) {
      throw new OutboundAttachmentError(
        "forbidden",
        "检测到暂存路径存在符号链接替换，已拒绝发送。",
      );
    }
  }
}

export class ChannelOutboundAttachmentManager {
  private readonly ticketsByInputId = new Map<string, TurnTicket>();
  private readonly ticketsByDeliveryId = new Map<string, TurnTicket>();
  private readonly turnLocks = new Map<string, Promise<void>>();
  private readonly stagingDirRaw: string;
  private canonicalStagingRoot: string | null = null;
  private readonly ticketTtlMs: number;
  private readonly maxActiveTickets: number;

  private readonly stats = {
    stagedAttachments: 0,
    deduplicatedAttachments: 0,
    claimedDeliveries: 0,
    rejectedAttachments: 0,
    integrityFailures: 0,
    cleanedStagingDirs: 0,
    sweptOrphanDirs: 0,
  };

  constructor(options: {
    stagingRoot: string;
    ticketTtlMs?: number;
    maxActiveTickets?: number;
  }) {
    this.stagingDirRaw = resolve(options.stagingRoot);
    this.ticketTtlMs = options.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS;
    this.maxActiveTickets = options.maxActiveTickets ?? MAX_ACTIVE_TICKETS;
  }

  get stagingRoot(): string {
    return this.canonicalStagingRoot ?? this.stagingDirRaw;
  }

  diagnostics(): OutboundAttachmentDiagnostics {
    return {
      ...this.stats,
      activeTickets: this.ticketsByInputId.size,
    };
  }

  private async ensureStagingRoot(): Promise<string> {
    if (this.canonicalStagingRoot) {
      try {
        const st = await lstat(this.canonicalStagingRoot);
        if (st.isDirectory() && !st.isSymbolicLink()) {
          return this.canonicalStagingRoot;
        }
      } catch {
        this.canonicalStagingRoot = null;
      }
    }
    await mkdir(this.stagingDirRaw, { recursive: true, mode: 0o700 });
    try {
      await chmod(this.stagingDirRaw, 0o700);
    } catch {
      // Ignore on platforms that do not support POSIX chmod.
    }
    const rawStat = await lstat(this.stagingDirRaw);
    if (!rawStat.isDirectory() || rawStat.isSymbolicLink()) {
      throw new OutboundAttachmentError(
        "forbidden",
        "出站附件暂存根目录必须是普通目录，不能是符号链接。",
      );
    }
    const canonical = await realpath(this.stagingDirRaw);
    this.canonicalStagingRoot = canonical;
    return canonical;
  }

  private async safeRemoveTurnDir(dirPath: string): Promise<boolean> {
    if (!dirPath) return false;
    const root = this.canonicalStagingRoot ?? (await this.ensureStagingRoot().catch(() => null));
    if (!root) return false;
    const resolvedDir = resolve(dirPath);
    if (!resolvedDir.startsWith(root + sep)) return false;
    const base = basename(resolvedDir);
    if (!base.startsWith(TURN_DIR_PREFIX)) return false;
    try {
      await rm(resolvedDir, { recursive: true, force: true });
      this.stats.cleanedStagingDirs += 1;
      return true;
    } catch {
      return false;
    }
  }

  private clearTicketTimer(ticket: TurnTicket): void {
    if (ticket.expiryTimer) {
      clearTimeout(ticket.expiryTimer);
      ticket.expiryTimer = null;
    }
  }

  private scheduleTicketExpiry(ticket: TurnTicket): void {
    this.clearTicketTimer(ticket);
    if (this.ticketTtlMs <= 0) return;
    const timer = setTimeout(() => {
      if (this.ticketsByInputId.get(ticket.binding.inputId) !== ticket) return;
      void this.destroyTicket(ticket);
    }, this.ticketTtlMs);
    timer.unref?.();
    ticket.expiryTimer = timer;
  }

  private async destroyTicket(ticket: TurnTicket): Promise<void> {
    if (ticket.state === "cleaned") return;
    ticket.state = "cleaned";
    this.clearTicketTimer(ticket);
    if (this.ticketsByInputId.get(ticket.binding.inputId) === ticket) {
      this.ticketsByInputId.delete(ticket.binding.inputId);
    }
    if (
      ticket.deliveryId &&
      this.ticketsByDeliveryId.get(ticket.deliveryId) === ticket
    ) {
      this.ticketsByDeliveryId.delete(ticket.deliveryId);
    }
    await this.safeRemoveTurnDir(ticket.turnDir);
  }

  private async evictOldestOpenIfFull(): Promise<void> {
    if (this.ticketsByInputId.size < this.maxActiveTickets) return;
    for (const candidate of this.ticketsByInputId.values()) {
      if (candidate.state === "open") {
        await this.destroyTicket(candidate);
        if (this.ticketsByInputId.size < this.maxActiveTickets) return;
      }
    }
    throw new OutboundAttachmentError(
      "conflict",
      "当前待发送微信附件队列已满，请等待已有回复发送完成后再试。",
    );
  }

  private async withTurnLock<T>(
    inputId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const previous = this.turnLocks.get(inputId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const tail = previous.catch(() => {}).then(() => current);
    this.turnLocks.set(inputId, tail);
    await previous.catch(() => {});
    try {
      return await work();
    } finally {
      release();
      if (this.turnLocks.get(inputId) === tail) {
        this.turnLocks.delete(inputId);
      }
    }
  }

  async stageForTurn(
    binding: OutboundAttachmentTurnBinding,
    input: StageOutboundAttachmentInput,
  ): Promise<StageOutboundAttachmentResult> {
    return this.withTurnLock(binding.inputId, () =>
      this.stageForTurnLocked(binding, input),
    );
  }

  private async stageForTurnLocked(
    binding: OutboundAttachmentTurnBinding,
    input: StageOutboundAttachmentInput,
  ): Promise<StageOutboundAttachmentResult> {
    try {
      const root = await this.ensureStagingRoot();
      const safeName = deriveSafeAttachmentFilename(
        input.name,
        input.explicitFilename,
        input.requiredExtension,
      );
      const validated = validateOutboundAttachmentBytes({
        name: safeName,
        bytes: input.bytes,
        mime: input.mime,
        expectedSha256: input.expectedSha256,
      });

      let ticket = this.ticketsByInputId.get(binding.inputId);
      if (ticket) {
        if (!bindingsMatch(ticket.binding, binding)) {
          throw new OutboundAttachmentError(
            "forbidden",
            "同轮票据与当前微信主体、会话或接收者不匹配。",
          );
        }
        // Idempotent replay by commandId (even if already claimed during retry of same tool call).
        const byCommand = ticket.items.find(
          (item) => item.commandId === input.commandId,
        );
        if (byCommand) {
          this.stats.deduplicatedAttachments += 1;
          return {
            ticketId: ticket.ticketId,
            commandId: input.commandId,
            deduplicated: true,
            binding: ticket.binding,
            attachment: {
              name: byCommand.name,
              mime: byCommand.mime,
              sizeBytes: byCommand.sizeBytes,
              sha256: byCommand.sha256,
              sourceKind: byCommand.sourceKind,
              versionRef: byCommand.versionRef,
            },
            countInTurn: ticket.items.length,
            maxPerTurn: MAX_OUTBOUND_ATTACHMENTS_PER_REPLY,
            totalBytesInTurn: ticket.totalBytes,
          };
        }
        if (ticket.state !== "open") {
          throw new OutboundAttachmentError(
            "conflict",
            "本轮微信回复已进入发送或终态，不能继续追加附件。",
          );
        }
        // Deduplicate identical source+digest in the same reply turn.
        const byContent = ticket.items.find(
          (item) =>
            item.sourceKind === input.sourceKind &&
            item.sourceRef === input.sourceRef &&
            item.sha256 === validated.sha256,
        );
        if (byContent) {
          this.stats.deduplicatedAttachments += 1;
          return {
            ticketId: ticket.ticketId,
            commandId: input.commandId,
            deduplicated: true,
            binding: ticket.binding,
            attachment: {
              name: byContent.name,
              mime: byContent.mime,
              sizeBytes: byContent.sizeBytes,
              sha256: byContent.sha256,
              sourceKind: byContent.sourceKind,
              versionRef: byContent.versionRef,
            },
            countInTurn: ticket.items.length,
            maxPerTurn: MAX_OUTBOUND_ATTACHMENTS_PER_REPLY,
            totalBytesInTurn: ticket.totalBytes,
          };
        }
      } else {
        await this.evictOldestOpenIfFull();
      }

      const currentCount = ticket?.items.length ?? 0;
      const currentTotal = ticket?.totalBytes ?? 0;
      if (currentCount >= MAX_OUTBOUND_ATTACHMENTS_PER_REPLY) {
        throw new OutboundAttachmentError(
          "invalid",
          `单条微信回复最多附带 ${MAX_OUTBOUND_ATTACHMENTS_PER_REPLY} 个文件。`,
        );
      }
      if (currentTotal + validated.sizeBytes > MAX_OUTBOUND_ATTACHMENTS_TOTAL_BYTES) {
        throw new OutboundAttachmentError(
          "invalid",
          "单条微信回复附件总大小不能超过 40 MB。",
        );
      }

      const createdTicket = !ticket;
      let turnDir: string;
      let ticketId: string;
      if (ticket) {
        turnDir = ticket.turnDir;
        ticketId = ticket.ticketId;
      } else {
        const hash = createHash("sha256")
          .update(`${binding.tenantId}:${binding.accountId}:${binding.inputId}`)
          .digest("hex")
          .slice(0, 24);
        const nonce = randomBytes(4).toString("hex");
        ticketId = `wxatt_${hash.slice(0, 12)}_${nonce}`;
        turnDir = join(root, `${TURN_DIR_PREFIX}${hash}_${nonce}`);
        await mkdir(turnDir, { mode: 0o700 });
      }

      const nextIndex = currentCount + 1;
      const itemDir = join(turnDir, String(nextIndex).padStart(2, "0"));
      const stagedPath = join(itemDir, safeName);
      try {
        await mkdir(itemDir, { mode: 0o700 });
        const flags =
          fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          (fsConstants.O_NOFOLLOW ?? 0);
        const fh = await open(stagedPath, flags, 0o600);
        try {
          let offset = 0;
          while (offset < validated.bytes.length) {
            const { bytesWritten } = await fh.write(
              validated.bytes,
              offset,
              validated.bytes.length - offset,
              offset,
            );
            if (bytesWritten <= 0) {
              throw new OutboundAttachmentError(
                "conflict",
                "写入微信附件暂存文件失败。",
              );
            }
            offset += bytesWritten;
          }
          await fh.datasync().catch(() => {});
          const st = await fh.stat({ bigint: true });
          if (Number(st.size) !== validated.sizeBytes) {
            throw new OutboundAttachmentError(
              "conflict",
              "暂存文件写入长度不匹配。",
            );
          }

          // Re-verify the authoritative source after staging bytes to block TOCTOU swaps.
          await input.assertSource?.();

          const versionRef =
            input.versionRef || `sha256:${validated.sha256.slice(0, 16)}`;
          const item: StagedOutboundAttachment = {
            index: nextIndex,
            commandId: input.commandId,
            sourceKind: input.sourceKind,
            sourceRef: input.sourceRef,
            name: safeName,
            mime: validated.mime,
            sizeBytes: validated.sizeBytes,
            sha256: validated.sha256,
            versionRef,
            stagedPath,
            itemDir,
            ino: st.ino,
            dev: st.dev,
            stagedAt: new Date().toISOString(),
          };

          if (!ticket) {
            ticket = {
              ticketId,
              binding: { ...binding },
              state: "open",
              deliveryId: null,
              turnDir,
              items: [item],
              totalBytes: item.sizeBytes,
              createdAtMs: Date.now(),
              expiryTimer: null,
            };
            this.ticketsByInputId.set(binding.inputId, ticket);
          } else {
            ticket.items.push(item);
            ticket.totalBytes += item.sizeBytes;
          }
          this.scheduleTicketExpiry(ticket);
          this.stats.stagedAttachments += 1;

          return {
            ticketId: ticket.ticketId,
            commandId: input.commandId,
            deduplicated: false,
            binding: ticket.binding,
            attachment: {
              name: item.name,
              mime: item.mime,
              sizeBytes: item.sizeBytes,
              sha256: item.sha256,
              sourceKind: item.sourceKind,
              versionRef: item.versionRef,
            },
            countInTurn: ticket.items.length,
            maxPerTurn: MAX_OUTBOUND_ATTACHMENTS_PER_REPLY,
            totalBytesInTurn: ticket.totalBytes,
          };
        } finally {
          await fh.close().catch(() => {});
        }
      } catch (error) {
        if (createdTicket) {
          await this.safeRemoveTurnDir(turnDir);
        } else {
          await rm(itemDir, { recursive: true, force: true }).catch(() => {});
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof OutboundAttachmentError) {
        this.stats.rejectedAttachments += 1;
      }
      throw error;
    }
  }

  hasStagedForTurn(inputId: string): boolean {
    const ticket = this.ticketsByInputId.get(inputId);
    return Boolean(ticket && ticket.state === "open" && ticket.items.length > 0);
  }

  hasClaimedDelivery(deliveryId: string): boolean {
    const ticket = this.ticketsByDeliveryId.get(deliveryId);
    return Boolean(
      ticket && ticket.state === "claimed" && ticket.items.length > 0,
    );
  }

  peekTurn(inputId: string): {
    ticketId: string;
    state: "open" | "claimed" | "cleaned";
    count: number;
    totalBytes: number;
    binding: OutboundAttachmentTurnBinding;
    items: ReadonlyArray<{
      name: string;
      mime: string;
      sizeBytes: number;
      sha256: string;
      sourceKind: OutboundAttachmentSourceKind;
      versionRef: string;
    }>;
  } | null {
    const ticket = this.ticketsByInputId.get(inputId);
    if (!ticket) return null;
    return {
      ticketId: ticket.ticketId,
      state: ticket.state,
      count: ticket.items.length,
      totalBytes: ticket.totalBytes,
      binding: ticket.binding,
      items: ticket.items.map((item) => ({
        name: item.name,
        mime: item.mime,
        sizeBytes: item.sizeBytes,
        sha256: item.sha256,
        sourceKind: item.sourceKind,
        versionRef: item.versionRef,
      })),
    };
  }

  async claimForDelivery(
    expected: {
      tenantId: string;
      accountId: string;
      channel: string;
      conversationId: string;
      peerId: string;
      principalId?: string;
      inputId: string;
    },
    deliveryId: string,
  ): Promise<{
    ticketId: string;
    count: number;
    totalBytes: number;
  } | null> {
    return this.withTurnLock(expected.inputId, async () => {
      const ticket = this.ticketsByInputId.get(expected.inputId);
      if (!ticket || ticket.state !== "open" || ticket.items.length === 0) {
        return null;
      }
      if (!bindingsMatch(ticket.binding, expected)) {
        this.stats.integrityFailures += 1;
        await this.destroyTicket(ticket);
        throw new OutboundAttachmentError(
          "forbidden",
          "待发送附件与当前微信账号、会话或接收者不匹配，已拦截并清理暂存文件。",
        );
      }
      ticket.state = "claimed";
      ticket.deliveryId = deliveryId;
      this.ticketsByDeliveryId.set(deliveryId, ticket);
      this.scheduleTicketExpiry(ticket);
      this.stats.claimedDeliveries += 1;
      return {
        ticketId: ticket.ticketId,
        count: ticket.items.length,
        totalBytes: ticket.totalBytes,
      };
    });
  }

  async verifyStagedForDispatch(
    deliveryId: string,
    expected?: {
      tenantId: string;
      accountId: string;
      channel: string;
      conversationId?: string;
      peerId: string;
    },
  ): Promise<VerifiedDispatchAttachments | null> {
    const ticket = this.ticketsByDeliveryId.get(deliveryId);
    if (!ticket || ticket.state !== "claimed" || ticket.items.length === 0) {
      return null;
    }
    if (expected) {
      if (
        ticket.binding.tenantId !== expected.tenantId ||
        ticket.binding.accountId !== expected.accountId ||
        ticket.binding.channel !== expected.channel ||
        ticket.binding.peerId !== expected.peerId ||
        (expected.conversationId !== undefined &&
          ticket.binding.conversationId !== expected.conversationId)
      ) {
        this.stats.integrityFailures += 1;
        await this.destroyTicket(ticket);
        throw new OutboundAttachmentError(
          "forbidden",
          "派发目标与附件票据绑定不一致，已中止发送并清理暂存文件。",
        );
      }
    }

    const root = await this.ensureStagingRoot();
    const verifiedPaths: string[] = [];
    let totalBytes = 0;

    try {
      for (const item of ticket.items) {
        await assertNoSymlinkComponents(root, item.stagedPath);
        const canonicalPath = await realpath(item.stagedPath);
        if (!canonicalPath.startsWith(root + sep)) {
          throw new OutboundAttachmentError(
            "forbidden",
            "暂存文件路径逃逸出受控目录，已拒绝发送。",
          );
        }
        const fh = await open(
          canonicalPath,
          fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
        );
        try {
          const st = await fh.stat({ bigint: true });
          if (!st.isFile()) {
            throw new OutboundAttachmentError(
              "forbidden",
              "暂存目标不是普通文件，已拒绝发送。",
            );
          }
          if (Number(st.size) !== item.sizeBytes) {
            throw new OutboundAttachmentError(
              "conflict",
              "暂存附件大小发生变化，已中止发送。",
            );
          }
          if (
            process.platform !== "win32" &&
            item.ino !== 0n &&
            item.ino !== 0 &&
            (st.ino !== item.ino || st.dev !== item.dev)
          ) {
            throw new OutboundAttachmentError(
              "conflict",
              "检测到暂存附件文件被替换，已中止发送。",
            );
          }
          // Read exact expected size + 1 sentinel byte to detect concurrent growth.
          const buf = Buffer.alloc(item.sizeBytes + 1);
          let offset = 0;
          while (offset < buf.length) {
            const { bytesRead } = await fh.read(
              buf,
              offset,
              buf.length - offset,
              offset,
            );
            if (bytesRead <= 0) break;
            offset += bytesRead;
          }
          if (offset !== item.sizeBytes) {
            throw new OutboundAttachmentError(
              "conflict",
              "暂存附件实际字节长度与记录不符，已中止发送。",
            );
          }
          const actualHash = sha256Hex(buf.subarray(0, item.sizeBytes));
          if (actualHash !== item.sha256) {
            throw new OutboundAttachmentError(
              "conflict",
              "暂存附件内容摘要校验失败，已中止发送。",
            );
          }
          verifiedPaths.push(canonicalPath);
          totalBytes += item.sizeBytes;
        } finally {
          await fh.close().catch(() => {});
        }
      }
    } catch (error) {
      this.stats.integrityFailures += 1;
      await this.destroyTicket(ticket);
      if (error instanceof OutboundAttachmentError) throw error;
      throw new OutboundAttachmentError(
        "conflict",
        "暂存附件不可读或已损坏，已中止发送并清理暂存目录。",
      );
    }

    return {
      ticketId: ticket.ticketId,
      deliveryId,
      binding: ticket.binding,
      paths: verifiedPaths,
      totalBytes,
      count: verifiedPaths.length,
      items: ticket.items.map((item, idx) => ({
        name: item.name,
        mime: item.mime,
        sizeBytes: item.sizeBytes,
        sha256: item.sha256,
        stagedPath: verifiedPaths[idx]!,
        sourceKind: item.sourceKind,
        versionRef: item.versionRef,
      })),
    };
  }

  async releaseTurn(inputId: string): Promise<void> {
    return this.withTurnLock(inputId, async () => {
      const ticket = this.ticketsByInputId.get(inputId);
      if (!ticket || ticket.state !== "open") return;
      await this.destroyTicket(ticket);
    });
  }

  async cleanupDelivery(deliveryId: string): Promise<void> {
    const ticket = this.ticketsByDeliveryId.get(deliveryId);
    if (!ticket) return;
    await this.destroyTicket(ticket);
  }

  async cleanupAccount(accountId: string): Promise<void> {
    const matching = [...this.ticketsByInputId.values()].filter(
      (ticket) => ticket.binding.accountId === accountId,
    );
    for (const ticket of matching) {
      await this.destroyTicket(ticket);
    }
  }

  async sweepOrphanedOnStart(): Promise<number> {
    let root: string;
    try {
      const st = await lstat(this.stagingDirRaw);
      if (!st.isDirectory() || st.isSymbolicLink()) return 0;
      root = await realpath(this.stagingDirRaw);
      this.canonicalStagingRoot = root;
    } catch {
      return 0;
    }
    const activeDirs = new Set(
      [...this.ticketsByInputId.values()].map((ticket) =>
        resolve(ticket.turnDir),
      ),
    );
    let swept = 0;
    let entries: Dirent[];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      if (!entry.name.startsWith(TURN_DIR_PREFIX)) continue;
      const fullPath = resolve(root, entry.name);
      if (activeDirs.has(fullPath)) continue;
      if (!fullPath.startsWith(root + sep)) continue;
      try {
        await rm(fullPath, { recursive: true, force: true });
        swept += 1;
        this.stats.sweptOrphanDirs += 1;
      } catch {
        // Ignore best-effort startup cleanup failures.
      }
    }
    return swept;
  }

  async dispose(): Promise<void> {
    const all = [...this.ticketsByInputId.values()];
    for (const ticket of all) {
      await this.destroyTicket(ticket);
    }
    this.ticketsByInputId.clear();
    this.ticketsByDeliveryId.clear();
  }
}
