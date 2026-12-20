export const MAX_OUTBOUND_ATTACHMENTS_PER_REPLY = 8;
export const MAX_OUTBOUND_ATTACHMENTS_TOTAL_BYTES = 40 * 1024 * 1024;
export const CHANNEL_ATTACH_REPLY_INTENT =
  "deliver_in_current_wechat_reply" as const;

export type ChannelDeliveryPolicyKind =
  | "wechat"
  | "wecom"
  | "feishu"
  | "dingtalk"
  | "telegram"
  | "discord";

export type ChannelDeliveryPolicyState =
  | "pending"
  | "streaming"
  | "delivered"
  | "quarantined"
  | "failed";

export type ChannelDeliveryReplayCheck = {
  state: ChannelDeliveryPolicyState;
  errorClass: string | null;
};

const CHANNEL_LABELS: Record<ChannelDeliveryPolicyKind, string> = {
  wechat: "微信",
  wecom: "企业微信",
  feishu: "飞书",
  dingtalk: "钉钉",
  telegram: "Telegram",
  discord: "Discord",
};

const PART_PROGRESS_PATTERN = /:part=(\d+)(?:\/(\d+))?(?:$|:)/;
const ATTACHMENT_PROGRESS_PATTERN = /:attachment=(\d+)(?:\/(\d+))?(?:$|:)/;

function isUncertainOutcomeReason(reason: string): boolean {
  return (
    reason.startsWith("send-outcome-uncertain") ||
    reason.startsWith("media-send-outcome-uncertain") ||
    reason.startsWith("wechat-outcome-unknown") ||
    reason.startsWith("channel-outcome-unknown") ||
    reason.startsWith("wechat-attachment-outcome-unknown") ||
    reason.startsWith("channel-attachment-outcome-unknown") ||
    reason.startsWith("attachment-outcome-unknown") ||
    reason.includes(":outcome-unknown")
  );
}

/** Whether the persisted error class indicates the delivery carried outbound attachments. */
export function isAttachmentDeliveryErrorClass(
  errorClass: string | null | undefined,
): boolean {
  const reason = errorClass ?? "";
  if (!reason) return false;
  return (
    reason.includes(":with-attachments") ||
    reason.includes(":attachment=") ||
    reason.startsWith("media-") ||
    reason.startsWith("attachment-") ||
    reason.startsWith("wechat-attachment-") ||
    reason.startsWith("channel-attachment-") ||
    reason.startsWith("partial-attachment") ||
    reason.startsWith("partial_attachment")
  );
}

function isExplicitPartialReason(reason: string): boolean {
  return (
    reason.startsWith("wechat-attachment-partial") ||
    reason.startsWith("channel-attachment-partial") ||
    reason.startsWith("attachment-partial") ||
    reason.startsWith("partial-attachment") ||
    reason.startsWith("partial_attachment") ||
    reason.startsWith("partial_delivery") ||
    reason.startsWith("partial-delivery") ||
    reason.includes(":text-sent") ||
    reason.includes(":after-text")
  );
}

/** A whole-message replay could duplicate an accepted message, text, or attachment prefix. */
export function unsafeChannelReplay(
  delivery: ChannelDeliveryReplayCheck,
): boolean {
  if (delivery.state !== "quarantined" && delivery.state !== "failed") {
    return false;
  }
  const reason = delivery.errorClass ?? "";
  if (!reason) return false;
  if (isUncertainOutcomeReason(reason) || isExplicitPartialReason(reason)) {
    return true;
  }
  const part = PART_PROGRESS_PATTERN.exec(reason);
  if (part && Number(part[1]) > 1) return true;
  const attachment = ATTACHMENT_PROGRESS_PATTERN.exec(reason);
  if (attachment && Number(attachment[1]) > 1) return true;
  return false;
}

export function channelDeliveryUncertainty(
  delivery: ChannelDeliveryReplayCheck,
  channel: ChannelDeliveryPolicyKind,
): string | null {
  if (!unsafeChannelReplay(delivery)) return null;
  const label = CHANNEL_LABELS[channel] ?? "通道";
  const reason = delivery.errorClass ?? "";
  const uncertain = isUncertainOutcomeReason(reason);
  const textAlreadySent =
    reason.includes(":text-sent") || reason.includes(":after-text");
  const attachmentPart = ATTACHMENT_PROGRESS_PATTERN.exec(reason);
  const part = PART_PROGRESS_PATTERN.exec(reason);
  const attachmentContext =
    attachmentPart !== null ||
    isAttachmentDeliveryErrorClass(reason) ||
    textAlreadySent;

  if (textAlreadySent) {
    if (attachmentPart) {
      const totalSuffix = attachmentPart[2] ? `（共 ${attachmentPart[2]} 个）` : "";
      return `${label}已发出回复正文，第 ${attachmentPart[1]} 个附件${totalSuffix}${uncertain ? "发送结果未知" : "未能发送"}。未重复发送整条消息。`;
    }
    return `${label}已发出回复正文，但附件${uncertain ? "发送结果未知" : "未能完整发送"}。未重复发送整条消息。`;
  }

  if (attachmentPart && Number(attachmentPart[1]) > 1) {
    const confirmed = Number(attachmentPart[1]) - 1;
    const totalSuffix = attachmentPart[2] ? `（共 ${attachmentPart[2]} 个）` : "";
    return `${label}已确认前 ${confirmed} 个附件，第 ${attachmentPart[1]} 个附件${totalSuffix}${uncertain ? "发送结果未知" : "未能发送"}。未重复发送整条消息。`;
  }

  if (part && Number(part[1]) > 1) {
    const confirmed = Number(part[1]) - 1;
    if (attachmentContext) {
      const totalSuffix = part[2] ? `（共 ${part[2]} 项）` : "";
      return `${label}已确认前 ${confirmed} 项内容，第 ${part[1]} 项${totalSuffix}${uncertain ? "发送结果未知" : "未能发送"}。未重复发送整条消息。`;
    }
    return `${label}已确认前 ${confirmed} 段，第 ${part[1]} 段${uncertain ? "发送结果未知" : "未能发送"}。未重复发送全文。`;
  }

  if (isExplicitPartialReason(reason)) {
    return `${label}回复仅有部分内容或附件发出，其余项${uncertain ? "发送结果未知" : "未能发送"}。请先核对${label}中的消息，未重复发送。`;
  }

  if (uncertain) {
    return attachmentContext
      ? `${label}附件发送结果未知。请先核对${label}中的消息与文件，避免重复发送。`
      : `${label}发送结果未知。请先核对${label}中的消息，避免重复发送。`;
  }

  return `${label}投递状态不允许自动重发，请先核对${label}中的消息。`;
}

export function classifyOutboundReceiptState(
  status: "delivered" | "quarantined" | "retryable_failed",
  reasonClass?: string | null,
): "delivered" | "quarantined" | "failed" {
  if (status === "delivered") return "delivered";
  if (
    status === "quarantined" ||
    unsafeChannelReplay({
      state: "failed",
      errorClass: reasonClass ?? null,
    })
  ) {
    return "quarantined";
  }
  return "failed";
}

export function computeChannelReceiptTimeoutMs(
  channel: ChannelDeliveryPolicyKind,
  text: string,
  attachmentStats?: { count: number; totalBytes: number },
  overrideMs?: number,
): number {
  if (overrideMs !== undefined) {
    return Math.min(2_147_483_647, Math.max(1, overrideMs));
  }
  const trimmedText = text.trim();
  const textParts = trimmedText
    ? Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 3497))
    : 0;
  const attachmentCount = attachmentStats?.count ?? 0;
  const attachmentBytes = attachmentStats?.totalBytes ?? 0;
  const effectiveParts = Math.max(1, textParts);
  const baseMs =
    channel === "wechat"
      ? 30_000 + 31_000 * effectiveParts
      : 120_000 + 60_000 * effectiveParts;
  const attachmentExtraMs =
    attachmentCount > 0
      ? attachmentCount * 35_000 +
        Math.ceil(attachmentBytes / (4 * 1024 * 1024)) * 15_000
      : 0;
  return Math.min(2_147_483_647, baseMs + attachmentExtraMs);
}
