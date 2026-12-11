import { z } from "zod";
import { applicationCall } from "../application-transport.js";
import {
  channelAccountViewSchema,
  channelCatalogEntrySchema,
  channelDeliveryViewSchema,
  channelKindSchema,
  channelLoginSnapshotSchema,
  type ChannelAccountView,
  type ChannelCatalogEntry,
  type ChannelDeliveryView,
  type ChannelKind,
  type ChannelLoginMode,
  type ChannelLoginSnapshot,
} from "../../../../packages/core/src/channels.js";

const channelCatalogResponseSchema = z.object({
  available: z.boolean(),
  unavailableReason: z.string().optional(),
  channels: z.array(channelCatalogEntrySchema),
});

const channelAccountsPageSchema = z.object({
  accounts: z.array(channelAccountViewSchema),
  hasMore: z.boolean(),
  nextCursor: z
    .object({
      updatedAt: z.string(),
      accountId: z.string(),
    })
    .nullable(),
});

const channelDeleteResultSchema = z.object({
  accountId: z.string(),
  channel: channelKindSchema,
  externalAccountId: z.string(),
  deleted: z.boolean(),
});

const channelDeliveriesPageSchema = z.object({
  deliveries: z.array(channelDeliveryViewSchema),
  hasMore: z.boolean(),
  nextCursor: z
    .object({
      createdAt: z.string(),
      deliveryId: z.string(),
    })
    .nullable(),
});

export type ChannelCatalogResponse = {
  available: boolean;
  unavailableReason?: string;
  channels: ChannelCatalogEntry[];
};

export type ChannelAccountsPage = z.infer<typeof channelAccountsPageSchema>;
export type ChannelDeliveriesPage = z.infer<typeof channelDeliveriesPageSchema>;

export async function fetchChannelCatalog(
  signal?: AbortSignal,
): Promise<ChannelCatalogResponse> {
  const raw = await applicationCall("channels.catalog", undefined, { signal });
  return channelCatalogResponseSchema.parse(raw);
}

export async function listChannelAccounts(
  params: {
    limit?: number;
    afterUpdatedAt?: string;
    afterAccountId?: string;
  } = {},
  signal?: AbortSignal,
): Promise<ChannelAccountsPage> {
  const raw = await applicationCall("channels.list", params, { signal });
  return channelAccountsPageSchema.parse(raw);
}

export async function getChannelAccount(
  params: { accountId: string } | { conversationId: string },
  signal?: AbortSignal,
): Promise<ChannelAccountView | null> {
  const raw = await applicationCall("channels.get", params, { signal });
  if (raw === null) return null;
  return channelAccountViewSchema.parse(raw);
}

export async function updateChannelAccount(params: {
  commandId: string;
  accountId: string;
  expectedRevision: number;
  displayName?: string;
  autoReply?: boolean;
  syncUiReplies?: boolean;
  paused?: boolean;
}): Promise<ChannelAccountView> {
  const raw = await applicationCall("channels.update", params);
  return channelAccountViewSchema.parse(raw);
}

export async function deleteChannelAccount(params: {
  commandId: string;
  accountId: string;
  expectedRevision: number;
}): Promise<z.infer<typeof channelDeleteResultSchema>> {
  const raw = await applicationCall("channels.delete", params);
  return channelDeleteResultSchema.parse(raw);
}

export async function claimChannelManual(params: {
  commandId: string;
  accountId: string;
  expectedRevision: number;
  peerId: string;
  peerName?: string;
}): Promise<ChannelAccountView> {
  const raw = await applicationCall("channels.claim.manual", params);
  return channelAccountViewSchema.parse(raw);
}

export async function regenerateChannelClaimCode(params: {
  commandId: string;
  accountId: string;
  expectedRevision: number;
}): Promise<ChannelAccountView> {
  const raw = await applicationCall("channels.claim.regenerate", params);
  return channelAccountViewSchema.parse(raw);
}

export async function startChannelLogin(params: {
  channel: ChannelKind;
  mode: ChannelLoginMode;
  credentials?: {
    bot_token?: string;
    app_id?: string;
    app_secret?: string;
    client_id?: string;
    client_secret?: string;
    bot_id?: string;
    secret?: string;
  };
}): Promise<ChannelLoginSnapshot> {
  const raw = await applicationCall("channels.login.start", params);
  return channelLoginSnapshotSchema.parse(raw);
}

export async function getChannelLogin(
  loginId: string,
  signal?: AbortSignal,
): Promise<ChannelLoginSnapshot> {
  const raw = await applicationCall("channels.login.get", { loginId }, { signal });
  return channelLoginSnapshotSchema.parse(raw);
}

export async function submitChannelVerifyCode(params: {
  loginId: string;
  code: string;
}): Promise<ChannelLoginSnapshot> {
  const raw = await applicationCall("channels.login.verify-code", params);
  return channelLoginSnapshotSchema.parse(raw);
}

export async function cancelChannelLogin(
  loginId: string,
): Promise<ChannelLoginSnapshot> {
  const raw = await applicationCall("channels.login.cancel", { loginId });
  return channelLoginSnapshotSchema.parse(raw);
}

export async function listChannelDeliveries(
  params: {
    accountId: string;
    runtimeInputId?: string;
    limit?: number;
    afterCreatedAt?: string;
    afterDeliveryId?: string;
  },
  signal?: AbortSignal,
): Promise<ChannelDeliveriesPage> {
  const raw = await applicationCall("channels.deliveries.list", params, {
    signal,
  });
  return channelDeliveriesPageSchema.parse(raw);
}

export async function retryChannelDelivery(params: {
  commandId: string;
  accountId: string;
  deliveryId: string;
}): Promise<ChannelDeliveryView> {
  const raw = await applicationCall("channels.deliveries.retry", params);
  return channelDeliveryViewSchema.parse(raw);
}
