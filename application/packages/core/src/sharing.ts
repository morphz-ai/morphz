import { z } from "zod";
import { channelKindSchema } from "./channels.js";

export const sharedMemberStatusSchema = z.enum(["active", "paused", "revoked"]);
export type SharedMemberStatus = z.infer<typeof sharedMemberStatusSchema>;

export const sharedInvitationChannelSchema = z.enum([
  "wechat",
  "wecom",
  "feishu",
  "dingtalk",
  "telegram",
  "discord",
  "any",
]);
export type SharedInvitationChannel = z.infer<
  typeof sharedInvitationChannelSchema
>;

export const sharedInvitationStatusSchema = z.enum([
  "pending",
  "claimed",
  "expired",
  "revoked",
]);
export type SharedInvitationStatus = z.infer<
  typeof sharedInvitationStatusSchema
>;

export const sharedMemberPermissionsSchema = z
  .object({
    allowWebSearch: z.boolean().default(true),
    allowWorkspaceTools: z.boolean().default(false),
    allowDocuments: z.boolean().default(false),
    allowCognitionUi: z.boolean().default(false),
  })
  .strict();
export type SharedMemberPermissions = z.infer<
  typeof sharedMemberPermissionsSchema
>;

export const defaultSharedMemberPermissions: SharedMemberPermissions =
  Object.freeze({
    allowWebSearch: true,
    allowWorkspaceTools: false,
    allowDocuments: false,
    allowCognitionUi: false,
  });

export const sharedMemberQuotaSchema = z
  .object({
    dailyMessages: z.number().int().min(1).max(100_000).nullable().optional(),
    monthlyMessages: z
      .number()
      .int()
      .min(1)
      .max(1_000_000)
      .nullable()
      .optional(),
  })
  .strict();
export type SharedMemberQuota = z.infer<typeof sharedMemberQuotaSchema>;

export const sharedMemberChannelBindingSummarySchema = z
  .object({
    bindingId: z.string().min(1).max(128),
    channel: channelKindSchema,
    accountId: z.string().min(1).max(128),
    accountRole: z.enum(["owner", "shared_invitee"]),
    displayName: z.string().min(1).max(180),
    peerName: z.string().max(180).nullable(),
    state: z.enum(["active", "muted", "blocked"]),
    lastInboundAt: z.string().nullable(),
  })
  .strict();
export type SharedMemberChannelBindingSummary = z.infer<
  typeof sharedMemberChannelBindingSummarySchema
>;

export const sharedMemberUsageSummarySchema = z
  .object({
    dailyMessages: z.number().int().min(0),
    monthlyMessages: z.number().int().min(0),
    dailyLimit: z.number().int().min(1).nullable(),
    monthlyLimit: z.number().int().min(1).nullable(),
  })
  .strict();
export type SharedMemberUsageSummary = z.infer<
  typeof sharedMemberUsageSummarySchema
>;

export const sharedMemberViewSchema = z
  .object({
    memberId: z.string().min(1).max(128),
    displayName: z.string().min(1).max(120),
    relationshipLabel: z.string().max(60).nullable(),
    status: sharedMemberStatusSchema,
    permissions: sharedMemberPermissionsSchema,
    quota: sharedMemberQuotaSchema.nullable(),
    usage: sharedMemberUsageSummarySchema,
    channels: z.array(sharedMemberChannelBindingSummarySchema),
    pendingInvitationCount: z.number().int().min(0),
    revision: z.number().int().min(1),
    createdAt: z.string(),
    updatedAt: z.string(),
    revokedAt: z.string().nullable(),
  })
  .strict();
export type SharedMemberView = z.infer<typeof sharedMemberViewSchema>;

export const sharedInvitationViewSchema = z
  .object({
    invitationId: z.string().min(1).max(128),
    memberId: z.string().min(1).max(128),
    channel: sharedInvitationChannelSchema,
    accountId: z.string().max(128).nullable(),
    codeHint: z.string().min(1).max(16),
    status: sharedInvitationStatusSchema,
    expiresAt: z.string(),
    claimedAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type SharedInvitationView = z.infer<typeof sharedInvitationViewSchema>;

export const sharedAvailableChannelSchema = z
  .object({
    accountId: z.string().min(1).max(128),
    channel: channelKindSchema,
    displayName: z.string().min(1).max(180),
    status: z.string().min(1).max(40),
    supportsInviteCode: z.boolean(),
  })
  .strict();
export type SharedAvailableChannel = z.infer<
  typeof sharedAvailableChannelSchema
>;

export const sharedWechatLoginStateSchema = z
  .object({
    loginId: z.string().min(1).max(128),
    memberId: z.string().min(1).max(128),
    status: z.enum([
      "starting",
      "qr_ready",
      "scanned",
      "verify_code_required",
      "confirmed",
      "expired",
      "cancelled",
      "failed",
      "error",
    ]),
    qrUrl: z.string().max(4096).nullable(),
    qrSvgDataUrl: z.string().max(131072).optional(),
    expiresInSecs: z.number().int().min(0).nullable(),
    message: z.string().max(500).nullable(),
    hint: z.string().max(500).nullable().optional(),
    retry: z.boolean().optional(),
  })
  .strict();
export type SharedWechatLoginState = z.infer<
  typeof sharedWechatLoginStateSchema
>;

export const sharingApplicationRoutes = Object.freeze({
  "sharing.members.list": {
    method: "POST",
    path: "/api/platform/sharing/members/list",
  },
  "sharing.members.create": {
    method: "POST",
    path: "/api/platform/sharing/members/create",
  },
  "sharing.members.update": {
    method: "POST",
    path: "/api/platform/sharing/members/update",
  },
  "sharing.members.pause": {
    method: "POST",
    path: "/api/platform/sharing/members/pause",
  },
  "sharing.members.resume": {
    method: "POST",
    path: "/api/platform/sharing/members/resume",
  },
  "sharing.members.revoke": {
    method: "POST",
    path: "/api/platform/sharing/members/revoke",
  },
  "sharing.members.delete": {
    method: "POST",
    path: "/api/platform/sharing/members/delete",
  },
  "sharing.invitations.list": {
    method: "POST",
    path: "/api/platform/sharing/invitations/list",
  },
  "sharing.invitations.create": {
    method: "POST",
    path: "/api/platform/sharing/invitations/create",
  },
  "sharing.invitations.revoke": {
    method: "POST",
    path: "/api/platform/sharing/invitations/revoke",
  },
  "sharing.channels.available": {
    method: "POST",
    path: "/api/platform/sharing/channels/available",
  },
  "sharing.channels.wechat.start": {
    method: "POST",
    path: "/api/platform/sharing/channels/wechat/start",
  },
  "sharing.channels.wechat.get": {
    method: "POST",
    path: "/api/platform/sharing/channels/wechat/get",
  },
  "sharing.channels.wechat.cancel": {
    method: "POST",
    path: "/api/platform/sharing/channels/wechat/cancel",
  },
  "sharing.channels.wechat.verify": {
    method: "POST",
    path: "/api/platform/sharing/channels/wechat/verify",
  },
  "sharing.channels.unbind": {
    method: "POST",
    path: "/api/platform/sharing/channels/unbind",
  },
  "sharing.usage.summary": {
    method: "POST",
    path: "/api/platform/sharing/usage/summary",
  },
} as const);

export const appPrivateStoreApplicationRoutes = Object.freeze({
  "app-private-store.get": {
    method: "POST",
    path: "/api/platform/app-private-store/get",
  },
  "app-private-store.set": {
    method: "POST",
    path: "/api/platform/app-private-store/set",
  },
  "app-private-store.remove": {
    method: "POST",
    path: "/api/platform/app-private-store/remove",
  },
  "app-private-store.list": {
    method: "POST",
    path: "/api/platform/app-private-store/list",
  },
} as const);

export const cognitiveAppSdkApplicationRoutes = Object.freeze({
  "cognitive-app-sdk.trust-policy.get": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/trust-policy/get",
  },
  "cognitive-app-sdk.trust-policy.set": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/trust-policy/set",
  },
  "cognitive-app-sdk.privacy-projection.read": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/privacy-projection/read",
  },
  "cognitive-app-sdk.async-jobs.list": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/async-jobs/list",
  },
  "cognitive-app-sdk.async-jobs.get": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/async-jobs/get",
  },
  "cognitive-app-sdk.async-jobs.cancel": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/async-jobs/cancel",
  },
  "cognitive-app-sdk.blobs.begin-upload": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/blobs/begin-upload",
  },
  "cognitive-app-sdk.blobs.open-read-url": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/blobs/open-read-url",
  },
  "cognitive-app-sdk.blobs.list": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/blobs/list",
  },
  "cognitive-app-sdk.blobs.stat": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/blobs/stat",
  },
  "cognitive-app-sdk.blobs.delete": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/blobs/delete",
  },
  "cognitive-app-sdk.transport-config.get": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/transport-config/get",
  },
  "cognitive-app-sdk.transport-config.set": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/transport-config/set",
  },
  "cognitive-app-sdk.package.install": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/package/install",
  },
  "cognitive-app-sdk.oauth.start": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/oauth/start",
  },
  "cognitive-app-sdk.oauth.complete": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/oauth/complete",
  },
  "cognitive-app-sdk.oauth.status": {
    method: "POST",
    path: "/api/platform/cognitive-app-sdk/oauth/status",
  },
} as const);

export type SharingMethod = keyof typeof sharingApplicationRoutes;
export const sharingMethods = Object.freeze(
  Object.keys(sharingApplicationRoutes) as SharingMethod[],
);

export const sharedInviteCodeMatchRegex =
  /^\s*(?:\/join\s+|绑定\s*)?(\d{6})\s*$/;

export function extractSharedInviteCode(text: string): string | null {
  const match = sharedInviteCodeMatchRegex.exec(text);
  return match ? match[1]! : null;
}

export function formatUtcDayPeriod(iso: string): string {
  return `day:${iso.slice(0, 10)}`;
}

export function formatUtcMonthPeriod(iso: string): string {
  return `month:${iso.slice(0, 7)}`;
}
