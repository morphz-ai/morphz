import { z } from "zod";
import {
  CHANNEL_ATTACH_REPLY_INTENT,
  MAX_OUTBOUND_ATTACHMENTS_PER_REPLY,
  MAX_OUTBOUND_ATTACHMENTS_TOTAL_BYTES,
  channelDeliveryUncertainty,
  classifyOutboundReceiptState,
  computeChannelReceiptTimeoutMs,
  isAttachmentDeliveryErrorClass,
  unsafeChannelReplay,
} from "./channel-delivery-policy.js";

export {
  CHANNEL_ATTACH_REPLY_INTENT,
  MAX_OUTBOUND_ATTACHMENTS_PER_REPLY,
  MAX_OUTBOUND_ATTACHMENTS_TOTAL_BYTES,
  channelDeliveryUncertainty,
  classifyOutboundReceiptState,
  computeChannelReceiptTimeoutMs,
  isAttachmentDeliveryErrorClass,
  unsafeChannelReplay,
};

export const channelKindSchema = z.enum([
  "wechat",
  "wecom",
  "feishu",
  "dingtalk",
  "telegram",
  "discord",
]);
export type ChannelKind = z.infer<typeof channelKindSchema>;

export const channelAccountStatusSchema = z.enum([
  "connecting",
  "online",
  "reconnecting",
  "paused",
  "auth_expired",
  "error",
  "stopped",
]);
export type ChannelAccountStatus = z.infer<typeof channelAccountStatusSchema>;

export const channelDeliveryDirectionSchema = z.enum(["inbound", "outbound"]);
export type ChannelDeliveryDirection = z.infer<
  typeof channelDeliveryDirectionSchema
>;

export const channelDeliveryOriginSchema = z.enum(["im", "morphz_ui"]);
export type ChannelDeliveryOrigin = z.infer<typeof channelDeliveryOriginSchema>;

export const channelDeliveryStateSchema = z.enum([
  "pending",
  "streaming",
  "delivered",
  "quarantined",
  "failed",
]);
export type ChannelDeliveryState = z.infer<typeof channelDeliveryStateSchema>;

export const channelOutboundModeSchema = z.enum([
  "typing",
  "progress_chunk",
  "final_reply",
  "error_notice",
  "proactive_text",
]);
export type ChannelOutboundMode = z.infer<typeof channelOutboundModeSchema>;

export const channelLoginModeSchema = z.enum(["qr", "credentials"]);
export type ChannelLoginMode = z.infer<typeof channelLoginModeSchema>;

export const channelProgressDeliverySchema = z.enum([
  "native_streaming",
  "edit_in_place",
  "typing_then_final",
  "final_only",
]);
export type ChannelProgressDelivery = z.infer<
  typeof channelProgressDeliverySchema
>;

export const channelCapabilitiesSchema = z.object({
  direct_messages: z.boolean(),
  group_messages: z.boolean(),
  threads: z.boolean(),
  typing: z.boolean(),
  message_edit: z.boolean(),
  native_streaming: z.boolean(),
  attachments: z.boolean(),
  rich_interactions: z.boolean(),
});
export type ChannelCapabilities = z.infer<typeof channelCapabilitiesSchema>;

export const channelCatalogEntrySchema = z.object({
  name: z.string().min(1),
  display_name: z.string().min(1),
  availability: z.enum(["implemented", "planned"]),
  support_tier: z.enum(["official_api", "community_protocol"]),
  capabilities: channelCapabilitiesSchema,
  progress_delivery: channelProgressDeliverySchema,
  login_modes: z.array(channelLoginModeSchema),
  requires_owner_claim: z.boolean().optional(),
});
export type ChannelCatalogEntry = z.infer<typeof channelCatalogEntrySchema>;

/** Mirrors `morphlink/src/channels/registry.rs` so catalog reads do not need to spawn `morphlink`. */
export const STATIC_CHANNEL_CATALOG: readonly ChannelCatalogEntry[] =
  Object.freeze([
    {
      name: "wechat",
      display_name: "微信",
      availability: "implemented",
      support_tier: "community_protocol",
      capabilities: {
        direct_messages: true,
        group_messages: true,
        threads: false,
        typing: true,
        message_edit: false,
        native_streaming: false,
        attachments: true,
        rich_interactions: false,
      },
      progress_delivery: "typing_then_final",
      login_modes: ["qr"],
      requires_owner_claim: false,
    },
    {
      name: "feishu",
      display_name: "飞书",
      availability: "implemented",
      support_tier: "official_api",
      capabilities: {
        direct_messages: true,
        group_messages: true,
        threads: false,
        typing: false,
        message_edit: false,
        native_streaming: true,
        attachments: false,
        rich_interactions: true,
      },
      progress_delivery: "native_streaming",
      login_modes: ["qr", "credentials"],
      requires_owner_claim: true,
    },
    {
      name: "wecom",
      display_name: "企业微信",
      availability: "implemented",
      support_tier: "official_api",
      capabilities: {
        direct_messages: true,
        group_messages: true,
        threads: false,
        typing: false,
        message_edit: false,
        native_streaming: true,
        attachments: true,
        rich_interactions: true,
      },
      progress_delivery: "native_streaming",
      login_modes: ["qr", "credentials"],
      requires_owner_claim: true,
    },
    {
      name: "dingtalk",
      display_name: "钉钉",
      availability: "implemented",
      support_tier: "official_api",
      capabilities: {
        direct_messages: true,
        group_messages: true,
        threads: false,
        typing: false,
        message_edit: false,
        native_streaming: true,
        attachments: false,
        rich_interactions: true,
      },
      progress_delivery: "native_streaming",
      login_modes: ["qr", "credentials"],
      requires_owner_claim: true,
    },
    {
      name: "telegram",
      display_name: "Telegram",
      availability: "implemented",
      support_tier: "official_api",
      capabilities: {
        direct_messages: true,
        group_messages: true,
        threads: false,
        typing: true,
        message_edit: false,
        native_streaming: false,
        attachments: false,
        rich_interactions: false,
      },
      progress_delivery: "typing_then_final",
      login_modes: ["credentials"],
      requires_owner_claim: true,
    },
    {
      name: "discord",
      display_name: "Discord",
      availability: "implemented",
      support_tier: "official_api",
      capabilities: {
        direct_messages: true,
        group_messages: true,
        threads: false,
        typing: true,
        message_edit: false,
        native_streaming: false,
        attachments: false,
        rich_interactions: false,
      },
      progress_delivery: "typing_then_final",
      login_modes: ["credentials"],
      requires_owner_claim: true,
    },
  ]);

export const channelOriginSchema = z
  .object({
    channel: channelKindSchema,
    accountId: z.string().min(1).max(128),
    peerName: z.string().max(180).optional(),
  })
  .strict();
export type ChannelOrigin = z.infer<typeof channelOriginSchema>;

const safeId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9._:@-]+$/);
const commandIdSchema = z.uuid();
const isoTimestamp = z.iso.datetime();

export const channelAccountViewSchema = z
  .object({
    accountId: safeId,
    channel: channelKindSchema,
    externalAccountId: z.string().min(1).max(256),
    displayName: z.string().min(1).max(180),
    ownerPeerId: z.string().min(1).max(256).nullable(),
    ownerClaimPending: z.boolean(),
    claimCode: z.string().length(6).nullable().optional(),
    claimExpiresAt: isoTimestamp.nullable(),
    status: channelAccountStatusSchema,
    autoReply: z.boolean(),
    syncUiReplies: z.boolean(),
    allowExternalPeers: z.boolean(),
    allowGroups: z.boolean(),
    conversationId: safeId,
    projectId: safeId,
    revision: z.number().int().positive(),
    lastError: z.string().max(500).nullable(),
    createdAt: isoTimestamp,
    updatedAt: isoTimestamp,
  })
  .strict();
export type ChannelAccountView = z.infer<typeof channelAccountViewSchema>;

export const channelLoginSnapshotSchema = z.object({
  loginId: z.string().min(1).max(128),
  channel: channelKindSchema,
  mode: channelLoginModeSchema,
  status: z.enum([
    "starting",
    "qr_ready",
    "scanned",
    "verify_code_required",
    "confirmed",
    "expired",
    "cancelled",
    "failed",
  ]),
  qrUrl: z.string().max(4000).optional(),
  pageUrl: z.string().max(4000).optional(),
  expiresInSecs: z.number().int().nonnegative().optional(),
  hint: z.string().max(500).optional(),
  retry: z.boolean().optional(),
  externalAccountId: z.string().max(256).optional(),
  displayName: z.string().max(180).optional(),
  ownerPeerId: z.string().max(256).optional(),
  accountId: safeId.optional(),
  conversationId: safeId.optional(),
  projectId: safeId.optional(),
  claimCode: z.string().length(6).nullable().optional(),
  claimExpiresAt: isoTimestamp.nullable().optional(),
  message: z.string().max(1000).optional(),
});
export type ChannelLoginSnapshot = z.infer<typeof channelLoginSnapshotSchema>;

export const channelDeliveryViewSchema = z
  .object({
    deliveryId: safeId,
    accountId: safeId,
    direction: channelDeliveryDirectionSchema,
    externalMessageId: z.string().max(256).nullable(),
    runtimeSessionId: z.string().max(128).nullable(),
    runtimeInputId: z.string().max(128).nullable(),
    runtimeEventSeq: z.number().int().nonnegative().nullable(),
    origin: channelDeliveryOriginSchema,
    state: channelDeliveryStateSchema,
    peerId: z.string().max(256).nullable(),
    deliveryMode: channelOutboundModeSchema.nullable(),
    replyToMessageId: z.string().max(256).nullable(),
    errorClass: z.string().max(200).nullable(),
    attemptCount: z.number().int().nonnegative(),
    createdAt: isoTimestamp,
    updatedAt: isoTimestamp,
  })
  .strict();
export type ChannelDeliveryView = z.infer<typeof channelDeliveryViewSchema>;

export const channelLiveEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("connected"),
    channelsRevision: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("login_update"),
    snapshot: channelLoginSnapshotSchema,
  }),
  z.object({
    type: z.literal("account_status"),
    accountId: safeId,
    channel: channelKindSchema,
    status: channelAccountStatusSchema,
    lastError: z.string().max(500).nullable(),
  }),
  z.object({
    type: z.literal("owner_claimed"),
    accountId: safeId,
    channel: channelKindSchema,
    ownerPeerId: z.string().min(1).max(256),
    conversationId: safeId,
    projectId: safeId,
  }),
  z.object({
    type: z.literal("delivery_receipt"),
    accountId: safeId,
    deliveryId: safeId,
    runtimeInputId: z.string().max(128).nullable(),
    runtimeEventSeq: z.number().int().nonnegative().nullable(),
    state: channelDeliveryStateSchema,
    errorClass: z.string().max(200).nullable(),
  }),
]);
export type ChannelLiveEvent = z.infer<typeof channelLiveEventSchema>;

export const channelAccountsListRequestSchema = z
  .object({
    limit: z.number().int().min(1).max(50).default(20),
    afterUpdatedAt: isoTimestamp.optional(),
    afterAccountId: safeId.optional(),
  })
  .strict()
  .refine(
    (value) =>
      (value.afterUpdatedAt === undefined) === (value.afterAccountId === undefined),
    "通道分页游标不完整。",
  );

export const channelAccountGetRequestSchema = z
  .object({
    accountId: safeId.optional(),
    conversationId: safeId.optional(),
  })
  .strict()
  .refine(
    (value) => Boolean(value.accountId) !== Boolean(value.conversationId),
    "请指定 accountId 或 conversationId。",
  );

export const channelAccountUpdateRequestSchema = z
  .object({
    commandId: commandIdSchema,
    accountId: safeId,
    expectedRevision: z.number().int().positive(),
    displayName: z.string().trim().min(1).max(180).optional(),
    autoReply: z.boolean().optional(),
    syncUiReplies: z.boolean().optional(),
    paused: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.displayName !== undefined ||
      value.autoReply !== undefined ||
      value.syncUiReplies !== undefined ||
      value.paused !== undefined,
    "至少修改一项通道设置。",
  );

export const channelAccountDeleteRequestSchema = z
  .object({
    commandId: commandIdSchema,
    accountId: safeId,
    expectedRevision: z.number().int().positive(),
  })
  .strict();

export const channelManualClaimRequestSchema = z
  .object({
    commandId: commandIdSchema,
    accountId: safeId,
    expectedRevision: z.number().int().positive(),
    peerId: z.string().trim().min(1).max(256),
    peerName: z.string().trim().min(1).max(180).optional(),
  })
  .strict();

export const channelClaimRegenerateRequestSchema = z
  .object({
    commandId: commandIdSchema,
    accountId: safeId,
    expectedRevision: z.number().int().positive(),
  })
  .strict();

export const channelLoginCredentialsInputSchema = z
  .object({
    bot_token: z.string().trim().min(1).max(512).optional(),
    app_id: z.string().trim().min(1).max(256).optional(),
    app_secret: z.string().trim().min(1).max(512).optional(),
    client_id: z.string().trim().min(1).max(256).optional(),
    client_secret: z.string().trim().min(1).max(512).optional(),
    bot_id: z.string().trim().min(1).max(256).optional(),
    secret: z.string().trim().min(1).max(512).optional(),
  })
  .strict();

export const channelLoginStartRequestSchema = z
  .object({
    channel: channelKindSchema,
    mode: channelLoginModeSchema,
    credentials: channelLoginCredentialsInputSchema.optional(),
  })
  .strict();

export const channelLoginIdRequestSchema = z
  .object({
    loginId: z.string().min(1).max(128),
  })
  .strict();

export const channelVerifyCodeRequestSchema = z
  .object({
    loginId: z.string().min(1).max(128),
    code: z.string().trim().min(1).max(32),
  })
  .strict();

export const channelDeliveriesListRequestSchema = z
  .object({
    accountId: safeId,
    runtimeInputId: safeId.optional(),
    limit: z.number().int().min(1).max(50).default(20),
    afterCreatedAt: isoTimestamp.optional(),
    afterDeliveryId: safeId.optional(),
  })
  .strict()
  .refine(
    (value) =>
      (value.afterCreatedAt === undefined) === (value.afterDeliveryId === undefined),
    "投递记录分页游标不完整。",
  );

export const channelDeliveryRetryRequestSchema = z
  .object({
    commandId: commandIdSchema,
    accountId: safeId,
    deliveryId: safeId,
  })
  .strict();

const outboundSha256Hex = z
  .string()
  .regex(/^[a-f0-9]{64}$/, "sha256 必须是 64 位小写十六进制摘要。");

const outboundRelativeOrScopedPath = z
  .string()
  .min(1, "文件路径不能为空。")
  .max(4096, "文件路径过长。")
  .refine(
    (value) => !/[\x00-\x1f\x7f]/.test(value),
    "文件路径包含非法控制字符。",
  );

export const channelAttachReplySourceSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("workspace"),
      path: outboundRelativeOrScopedPath,
      sha256: outboundSha256Hex.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("directory"),
      grantId: safeId,
      path: outboundRelativeOrScopedPath,
      sha256: outboundSha256Hex.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("document"),
      artifactId: safeId,
      revision: z.number().int().positive(),
      sha256: outboundSha256Hex.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("reader"),
      artifactId: safeId,
      revision: z.number().int().positive(),
      sha256: outboundSha256Hex.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("attachment"),
      assetId: z.string().min(1).max(128),
      sha256: outboundSha256Hex.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("generated"),
      encoding: z.enum(["utf8", "base64"]).default("utf8"),
      content: z.string().min(1).max(900_000),
      mime: z.string().trim().min(1).max(128).optional(),
    })
    .strict(),
]);

export const channelAttachReplyRequestSchema = z
  .object({
    intent: z
      .literal(CHANNEL_ATTACH_REPLY_INTENT)
      .default(CHANNEL_ATTACH_REPLY_INTENT),
    source: channelAttachReplySourceSchema,
    filename: z
      .string()
      .trim()
      .min(1, "文件名不能为空。")
      .max(180, "文件名过长。")
      .refine(
        (value) =>
          !/[\x00-\x1f\x7f/\\]/.test(value) &&
          value !== "." &&
          value !== ".." &&
          !value.startsWith("."),
        "文件名必须是安全的普通文件名，不能包含路径或隐藏前缀。",
      )
      .optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.source.kind === "generated") {
      if (!val.filename) {
        ctx.addIssue({
          code: "custom",
          path: ["filename"],
          message: "发送 generated 附件时必须提供带扩展名的 filename。",
        });
      } else if (!/\.([a-z0-9]{1,12})$/i.test(val.filename)) {
        ctx.addIssue({
          code: "custom",
          path: ["filename"],
          message: "generated 附件的 filename 必须包含有效文件扩展名（如 .md、.txt、.csv、.png）。",
        });
      }
    }
  });

export type ChannelAttachReplySource = z.infer<
  typeof channelAttachReplySourceSchema
>;
export type ChannelAttachReplyRequest = z.infer<
  typeof channelAttachReplyRequestSchema
>;
