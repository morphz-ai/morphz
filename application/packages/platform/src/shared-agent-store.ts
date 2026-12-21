import { createHash, randomInt, randomUUID } from "node:crypto";
import {
  defaultSharedMemberPermissions,
  formatUtcDayPeriod,
  formatUtcMonthPeriod,
  sharedInvitationChannelSchema,
  sharedMemberPermissionsSchema,
  sharedMemberQuotaSchema,
  sharedMemberStatusSchema,
  type SharedAvailableChannel,
  type SharedInvitationChannel,
  type SharedInvitationStatus,
  type SharedInvitationView,
  type SharedMemberChannelBindingSummary,
  type SharedMemberPermissions,
  type SharedMemberQuota,
  type SharedMemberStatus,
  type SharedMemberView,
} from "../../core/src/sharing.js";
import type { ChannelKind } from "../../core/src/channels.js";
import { morphzAgentAccess } from "../../core/src/model.js";
import type { SqlQuery as Query } from "../../storage/src/sql.js";
import { safeInteger } from "../../storage/src/sql.js";

export type SharedMemberInternalRecord = {
  tenantId: string;
  memberId: string;
  ownerPrincipalId: string;
  memberPrincipalId: string;
  runtimePrincipalId: string;
  dialogueProjectId: string;
  dialogueConversationId: string;
  displayName: string;
  relationshipLabel: string | null;
  status: SharedMemberStatus;
  permissions: SharedMemberPermissions;
  quota: SharedMemberQuota | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
};

type SharedMemberRow = {
  tenant_id: string;
  member_id: string;
  owner_principal_id: string;
  member_principal_id: string;
  runtime_principal_id: string;
  dialogue_project_id: string;
  dialogue_conversation_id: string;
  display_name: string;
  relationship_label: string | null;
  status: SharedMemberStatus;
  permissions_json: string;
  quota_json: string | null;
  revision: number | string | bigint;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
};

type SharedInvitationRow = {
  invitation_id: string;
  member_id: string;
  channel: SharedInvitationChannel;
  account_id: string | null;
  code_hint: string;
  status: SharedInvitationStatus;
  expires_at: string;
  claimed_at: string | null;
  created_at: string;
  updated_at: string;
};

type BindingSummaryRow = {
  binding_id: string;
  account_id: string;
  channel: ChannelKind;
  account_role: "owner" | "shared_invitee";
  display_name: string;
  peer_name: string | null;
  state: "active" | "muted" | "blocked";
  last_inbound_at: string | null;
  conversation_id: string;
};

type QuotaUsageRow = {
  member_id: string;
  period_key: string;
  message_count: number | string | bigint;
};

function hashCode(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function parsePermissions(raw: string): SharedMemberPermissions {
  try {
    return sharedMemberPermissionsSchema.parse(JSON.parse(raw));
  } catch {
    return { ...defaultSharedMemberPermissions };
  }
}

function parseQuota(raw: string | null): SharedMemberQuota | null {
  if (!raw) return null;
  try {
    const parsed = sharedMemberQuotaSchema.parse(JSON.parse(raw));
    if (
      (parsed.dailyMessages === undefined || parsed.dailyMessages === null) &&
      (parsed.monthlyMessages === undefined || parsed.monthlyMessages === null)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function mapMemberRow(row: SharedMemberRow): SharedMemberInternalRecord {
  return {
    tenantId: row.tenant_id,
    memberId: row.member_id,
    ownerPrincipalId: row.owner_principal_id,
    memberPrincipalId: row.member_principal_id,
    runtimePrincipalId: row.runtime_principal_id,
    dialogueProjectId: row.dialogue_project_id,
    dialogueConversationId: row.dialogue_conversation_id,
    displayName: row.display_name,
    relationshipLabel: row.relationship_label,
    status: sharedMemberStatusSchema.parse(row.status),
    permissions: parsePermissions(row.permissions_json),
    quota: parseQuota(row.quota_json),
    revision: safeInteger(Number(row.revision), "共享成员修订"),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revokedAt: row.revoked_at,
  };
}

function mapInvitationRow(row: SharedInvitationRow): SharedInvitationView {
  return {
    invitationId: row.invitation_id,
    memberId: row.member_id,
    channel: sharedInvitationChannelSchema.parse(row.channel),
    accountId: row.account_id,
    codeHint: row.code_hint,
    status: row.status,
    expiresAt: row.expires_at,
    claimedAt: row.claimed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SharedAgentStoreError extends Error {
  constructor(
    readonly code: "invalid" | "forbidden" | "not_found" | "conflict",
    message: string,
  ) {
    super(message);
  }
}

function normalizeDisplayName(raw: string): string {
  const value = raw.trim();
  if (value.length < 1 || value.length > 120) {
    throw new SharedAgentStoreError("invalid", "成员称呼长度需在 1 到 120 字之间。");
  }
  return value;
}

function normalizeRelationshipLabel(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const value = raw.trim();
  if (!value) return null;
  if (value.length > 60) {
    throw new SharedAgentStoreError("invalid", "关系标签长度不能超过 60 字。");
  }
  return value;
}

export async function createSharedMemberTx(
  q: Query,
  params: {
    tenantId: string;
    ownerPrincipalId: string;
    displayName: string;
    relationshipLabel?: string | null;
    permissions?: Partial<SharedMemberPermissions>;
    quota?: SharedMemberQuota | null;
    deriveRuntimePrincipalId: (memberPrincipalId: string) => string;
    now: string;
  },
): Promise<SharedMemberInternalRecord> {
  const displayName = normalizeDisplayName(params.displayName);
  const relationshipLabel = normalizeRelationshipLabel(params.relationshipLabel);
  const permissions = sharedMemberPermissionsSchema.parse({
    ...defaultSharedMemberPermissions,
    ...(params.permissions ?? {}),
  });
  const quota = params.quota ? sharedMemberQuotaSchema.parse(params.quota) : null;
  const normalizedQuota =
    quota &&
    (quota.dailyMessages !== undefined && quota.dailyMessages !== null
      ? true
      : quota.monthlyMessages !== undefined && quota.monthlyMessages !== null)
      ? quota
      : null;

  const memberId = `shrm_${randomUUID()}`;
  const memberPrincipalId = `shmem_${randomUUID()}`;
  const runtimePrincipalId = params.deriveRuntimePrincipalId(memberPrincipalId);
  const dialogueProjectId = `shprj_${randomUUID()}`;
  const dialogueConversationId = dialogueProjectId;

  // Create isolated personal dialogue space for the invited member.
  // CRITICAL PRIVACY INVARIANT: project_members contains ONLY [memberPrincipalId, agent],
  // NEVER ownerPrincipalId. This guarantees symmetric 1v1 chat privacy.
  await q.change(
    `INSERT INTO projects(
       tenant_id, project_id, kind, owner_principal_id, title, description, instructions,
       context_mode, revision, created_at, updated_at
     ) VALUES (?, ?, 'dialogue', ?, ?, NULL, NULL, 'shared', 1, ?, ?)`,
    [
      params.tenantId,
      dialogueProjectId,
      memberPrincipalId,
      `对话`,
      params.now,
      params.now,
    ],
  );
  await q.change(
    `INSERT INTO project_members(tenant_id, project_id, principal_id, joined_at)
     VALUES (?, ?, ?, ?)`,
    [params.tenantId, dialogueProjectId, memberPrincipalId, params.now],
  );
  await q.change(
    `INSERT INTO project_members(tenant_id, project_id, principal_id, joined_at)
     VALUES (?, ?, ?, ?)`,
    [params.tenantId, dialogueProjectId, morphzAgentAccess.principalId, params.now],
  );
  await q.change(
    `INSERT INTO conversations(
       tenant_id, conversation_id, project_id, kind, title, revision, created_at, updated_at
     ) VALUES (?, ?, ?, 'default', '对话', 1, ?, ?)`,
    [
      params.tenantId,
      dialogueConversationId,
      dialogueProjectId,
      params.now,
      params.now,
    ],
  );
  await q.change(
    `INSERT INTO shared_members(
       tenant_id, member_id, owner_principal_id, member_principal_id, runtime_principal_id,
       dialogue_project_id, dialogue_conversation_id, display_name, relationship_label,
       status, permissions_json, quota_json, revision, created_at, updated_at, revoked_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, 1, ?, ?, NULL)`,
    [
      params.tenantId,
      memberId,
      params.ownerPrincipalId,
      memberPrincipalId,
      runtimePrincipalId,
      dialogueProjectId,
      dialogueConversationId,
      displayName,
      relationshipLabel,
      JSON.stringify(permissions),
      normalizedQuota ? JSON.stringify(normalizedQuota) : null,
      params.now,
      params.now,
    ],
  );

  return {
    tenantId: params.tenantId,
    memberId,
    ownerPrincipalId: params.ownerPrincipalId,
    memberPrincipalId,
    runtimePrincipalId,
    dialogueProjectId,
    dialogueConversationId,
    displayName,
    relationshipLabel,
    status: "active",
    permissions,
    quota: normalizedQuota,
    revision: 1,
    createdAt: params.now,
    updatedAt: params.now,
    revokedAt: null,
  };
}

export async function getSharedMemberRowTx(
  q: Query,
  tenantId: string,
  memberId: string,
  ownerPrincipalId?: string,
): Promise<SharedMemberInternalRecord | null> {
  const rows = ownerPrincipalId
    ? await q.all<SharedMemberRow>(
        `SELECT * FROM shared_members
         WHERE tenant_id = ? AND member_id = ? AND owner_principal_id = ?`,
        [tenantId, memberId, ownerPrincipalId],
      )
    : await q.all<SharedMemberRow>(
        `SELECT * FROM shared_members WHERE tenant_id = ? AND member_id = ?`,
        [tenantId, memberId],
      );
  return rows[0] ? mapMemberRow(rows[0]) : null;
}

export async function findSharedMemberByConversationTx(
  q: Query,
  tenantId: string,
  conversationId: string,
): Promise<SharedMemberInternalRecord | null> {
  const rows = await q.all<SharedMemberRow>(
    `SELECT * FROM shared_members
     WHERE tenant_id = ? AND dialogue_conversation_id = ?`,
    [tenantId, conversationId],
  );
  return rows[0] ? mapMemberRow(rows[0]) : null;
}

export async function findSharedMemberByPrincipalTx(
  q: Query,
  tenantId: string,
  principalId: string,
): Promise<SharedMemberInternalRecord | null> {
  const rows = await q.all<SharedMemberRow>(
    `SELECT * FROM shared_members
     WHERE tenant_id = ? AND (member_principal_id = ? OR runtime_principal_id = ?)`,
    [tenantId, principalId, principalId],
  );
  return rows[0] ? mapMemberRow(rows[0]) : null;
}

export async function hydrateSharedMemberViewsTx(
  q: Query,
  members: SharedMemberInternalRecord[],
  now: string,
): Promise<SharedMemberView[]> {
  if (!members.length) return [];
  const tenantId = members[0]!.tenantId;
  const memberIds = members.map((m) => m.memberId);
  const convIds = members.map((m) => m.dialogueConversationId);
  const dayKey = formatUtcDayPeriod(now);
  const monthKey = formatUtcMonthPeriod(now);

  const convPlaceholders = convIds.map(() => "?").join(",");
  const bindingRows = await q.all<BindingSummaryRow>(
    `SELECT b.binding_id, b.account_id, a.channel, a.account_role, a.display_name,
            b.peer_name, b.state, b.last_inbound_at, b.conversation_id
     FROM channel_peer_bindings b
     INNER JOIN channel_accounts a
       ON a.tenant_id = b.tenant_id AND a.account_id = b.account_id
     WHERE b.tenant_id = ?
       AND b.conversation_id IN (${convPlaceholders})
       AND a.deleted_at IS NULL
     ORDER BY b.updated_at DESC, b.binding_id DESC`,
    [tenantId, ...convIds],
  );

  const memberPlaceholders = memberIds.map(() => "?").join(",");
  const usageRows = await q.all<QuotaUsageRow>(
    `SELECT member_id, period_key, message_count
     FROM shared_quota_usage
     WHERE tenant_id = ?
       AND member_id IN (${memberPlaceholders})
       AND period_key IN (?, ?)`,
    [tenantId, ...memberIds, dayKey, monthKey],
  );

  const invRows = await q.all<{ member_id: string; cnt: number | string | bigint }>(
    `SELECT member_id, COUNT(*) AS cnt
     FROM shared_invitations
     WHERE tenant_id = ?
       AND member_id IN (${memberPlaceholders})
       AND status = 'pending'
       AND expires_at > ?
     GROUP BY member_id`,
    [tenantId, ...memberIds, now],
  );

  const bindingsByConv = new Map<string, SharedMemberChannelBindingSummary[]>();
  for (const row of bindingRows) {
    const list = bindingsByConv.get(row.conversation_id) ?? [];
    list.push({
      bindingId: row.binding_id,
      channel: row.channel,
      accountId: row.account_id,
      accountRole: row.account_role,
      displayName: row.display_name,
      peerName: row.peer_name,
      state: row.state,
      lastInboundAt: row.last_inbound_at,
    });
    bindingsByConv.set(row.conversation_id, list);
  }

  const usageMap = new Map<string, { day: number; month: number }>();
  for (const row of usageRows) {
    const current = usageMap.get(row.member_id) ?? { day: 0, month: 0 };
    const count = safeInteger(Number(row.message_count), "共享用量");
    if (row.period_key === dayKey) current.day = count;
    if (row.period_key === monthKey) current.month = count;
    usageMap.set(row.member_id, current);
  }

  const invCountMap = new Map<string, number>();
  for (const row of invRows) {
    invCountMap.set(row.member_id, safeInteger(Number(row.cnt), "待认领邀请数"));
  }

  return members.map((member) => {
    const usage = usageMap.get(member.memberId) ?? { day: 0, month: 0 };
    return {
      memberId: member.memberId,
      displayName: member.displayName,
      relationshipLabel: member.relationshipLabel,
      status: member.status,
      permissions: member.permissions,
      quota: member.quota,
      usage: {
        dailyMessages: usage.day,
        monthlyMessages: usage.month,
        dailyLimit: member.quota?.dailyMessages ?? null,
        monthlyLimit: member.quota?.monthlyMessages ?? null,
      },
      channels: bindingsByConv.get(member.dialogueConversationId) ?? [],
      pendingInvitationCount: invCountMap.get(member.memberId) ?? 0,
      revision: member.revision,
      createdAt: member.createdAt,
      updatedAt: member.updatedAt,
      revokedAt: member.revokedAt,
    };
  });
}

export async function listSharedMembersTx(
  q: Query,
  params: {
    tenantId: string;
    ownerPrincipalId: string;
    status?: SharedMemberStatus;
    limit?: number;
    after?: { updatedAt: string; memberId: string };
    now: string;
  },
): Promise<{
  members: SharedMemberView[];
  hasMore: boolean;
  nextCursor: { updatedAt: string; memberId: string } | null;
}> {
  const limit = Math.max(1, Math.min(50, Math.trunc(params.limit ?? 20)));
  const values: Array<string | number> = [
    params.tenantId,
    params.ownerPrincipalId,
  ];
  let where = "tenant_id = ? AND owner_principal_id = ?";
  if (params.status) {
    where += " AND status = ?";
    values.push(params.status);
  }
  if (params.after) {
    where += " AND (updated_at < ? OR (updated_at = ? AND member_id < ?))";
    values.push(params.after.updatedAt, params.after.updatedAt, params.after.memberId);
  }
  values.push(limit + 1);
  const rows = await q.all<SharedMemberRow>(
    `SELECT * FROM shared_members
     WHERE ${where}
     ORDER BY updated_at DESC, member_id DESC
     LIMIT ?`,
    values,
  );
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit).map(mapMemberRow);
  const hydrated = await hydrateSharedMemberViewsTx(q, page, params.now);
  const tail = page[page.length - 1];
  return {
    members: hydrated,
    hasMore,
    nextCursor: hasMore && tail ? { updatedAt: tail.updatedAt, memberId: tail.memberId } : null,
  };
}

export async function updateSharedMemberTx(
  q: Query,
  params: {
    tenantId: string;
    ownerPrincipalId: string;
    memberId: string;
    displayName?: string;
    relationshipLabel?: string | null;
    permissions?: Partial<SharedMemberPermissions>;
    quota?: SharedMemberQuota | null;
    expectedRevision?: number;
    now: string;
  },
): Promise<SharedMemberView> {
  const existing = await getSharedMemberRowTx(
    q,
    params.tenantId,
    params.memberId,
    params.ownerPrincipalId,
  );
  if (!existing) {
    throw new SharedAgentStoreError("not_found", "未找到该共享成员。");
  }
  if (
    params.expectedRevision !== undefined &&
    existing.revision !== params.expectedRevision
  ) {
    throw new SharedAgentStoreError("conflict", "成员信息已变更，请刷新后重试。");
  }
  const displayName =
    params.displayName !== undefined
      ? normalizeDisplayName(params.displayName)
      : existing.displayName;
  const relationshipLabel =
    params.relationshipLabel !== undefined
      ? normalizeRelationshipLabel(params.relationshipLabel)
      : existing.relationshipLabel;
  const permissions = params.permissions
    ? sharedMemberPermissionsSchema.parse({
        ...existing.permissions,
        ...params.permissions,
      })
    : existing.permissions;
  const rawQuota = params.quota === undefined ? existing.quota : params.quota;
  const quota = rawQuota ? sharedMemberQuotaSchema.parse(rawQuota) : null;
  const normalizedQuota =
    quota &&
    (quota.dailyMessages !== undefined && quota.dailyMessages !== null
      ? true
      : quota.monthlyMessages !== undefined && quota.monthlyMessages !== null)
      ? quota
      : null;

  const nextRevision = existing.revision + 1;
  await q.change(
    `UPDATE shared_members
     SET display_name = ?, relationship_label = ?, permissions_json = ?,
         quota_json = ?, revision = ?, updated_at = ?
     WHERE tenant_id = ? AND member_id = ? AND owner_principal_id = ? AND revision = ?`,
    [
      displayName,
      relationshipLabel,
      JSON.stringify(permissions),
      normalizedQuota ? JSON.stringify(normalizedQuota) : null,
      nextRevision,
      params.now,
      params.tenantId,
      params.memberId,
      params.ownerPrincipalId,
      existing.revision,
    ],
  );
  const updated: SharedMemberInternalRecord = {
    ...existing,
    displayName,
    relationshipLabel,
    permissions,
    quota: normalizedQuota,
    revision: nextRevision,
    updatedAt: params.now,
  };
  const [view] = await hydrateSharedMemberViewsTx(q, [updated], params.now);
  return view!;
}

export async function setSharedMemberStatusTx(
  q: Query,
  params: {
    tenantId: string;
    ownerPrincipalId: string;
    memberId: string;
    status: SharedMemberStatus;
    now: string;
  },
): Promise<{ member: SharedMemberView; stoppedAccountIds: Array<{ accountId: string; channel: ChannelKind; externalAccountId: string }> }> {
  const existing = await getSharedMemberRowTx(
    q,
    params.tenantId,
    params.memberId,
    params.ownerPrincipalId,
  );
  if (!existing) {
    throw new SharedAgentStoreError("not_found", "未找到该共享成员。");
  }
  if (existing.status === "revoked" && params.status !== "revoked") {
    throw new SharedAgentStoreError("conflict", "已撤销的成员不能直接恢复，请重新邀请。");
  }
  const stoppedAccountIds: Array<{ accountId: string; channel: ChannelKind; externalAccountId: string }> = [];
  const nextRevision = existing.revision + 1;
  const revokedAt =
    params.status === "revoked" ? existing.revokedAt ?? params.now : existing.revokedAt;

  await q.change(
    `UPDATE shared_members
     SET status = ?, revision = ?, updated_at = ?, revoked_at = ?
     WHERE tenant_id = ? AND member_id = ? AND owner_principal_id = ?`,
    [
      params.status,
      nextRevision,
      params.now,
      revokedAt,
      params.tenantId,
      params.memberId,
      params.ownerPrincipalId,
    ],
  );

  if (params.status === "revoked") {
    await q.change(
      `UPDATE shared_invitations
       SET status = 'revoked', updated_at = ?
       WHERE tenant_id = ? AND member_id = ? AND status = 'pending'`,
      [params.now, params.tenantId, params.memberId],
    );
    await q.change(
      `UPDATE channel_peer_bindings
       SET state = 'blocked', updated_at = ?
       WHERE tenant_id = ? AND conversation_id = ?`,
      [params.now, params.tenantId, existing.dialogueConversationId],
    );
    const inviteeAccounts = await q.all<{
      account_id: string;
      channel: ChannelKind;
      external_account_id: string;
    }>(
      `SELECT account_id, channel, external_account_id
       FROM channel_accounts
       WHERE tenant_id = ? AND owner_principal_id = ?
         AND account_role = 'shared_invitee'
         AND bound_member_id = ?
         AND deleted_at IS NULL`,
      [params.tenantId, params.ownerPrincipalId, params.memberId],
    );
    for (const acc of inviteeAccounts) {
      await q.change(
        `UPDATE channel_accounts
         SET status = 'stopped', deleted_at = ?, revision = revision + 1, updated_at = ?
         WHERE tenant_id = ? AND account_id = ?`,
        [params.now, params.now, params.tenantId, acc.account_id],
      );
      stoppedAccountIds.push({
        accountId: acc.account_id,
        channel: acc.channel,
        externalAccountId: acc.external_account_id,
      });
    }
    await q.change(
      `UPDATE principal_identities
       SET revoked_at = ?, updated_at = ?
       WHERE tenant_id = ? AND platform_principal_id = ? AND revoked_at IS NULL`,
      [params.now, params.now, params.tenantId, existing.memberPrincipalId],
    );
  }

  const updated: SharedMemberInternalRecord = {
    ...existing,
    status: params.status,
    revision: nextRevision,
    updatedAt: params.now,
    revokedAt,
  };
  const [view] = await hydrateSharedMemberViewsTx(q, [updated], params.now);
  return { member: view!, stoppedAccountIds };
}

export async function deleteSharedMemberTx(
  q: Query,
  params: {
    tenantId: string;
    ownerPrincipalId: string;
    memberId: string;
    now: string;
  },
): Promise<{
  memberId: string;
  deleted: true;
  stoppedAccountIds: Array<{
    accountId: string;
    channel: ChannelKind;
    externalAccountId: string;
  }>;
}> {
  const existing = await getSharedMemberRowTx(
    q,
    params.tenantId,
    params.memberId,
    params.ownerPrincipalId,
  );
  if (!existing) {
    throw new SharedAgentStoreError("not_found", "未找到该共享成员。");
  }

  await q.change(
    `UPDATE channel_peer_bindings
     SET state = 'blocked', updated_at = ?
     WHERE tenant_id = ? AND conversation_id = ?`,
    [params.now, params.tenantId, existing.dialogueConversationId],
  );

  const stoppedAccountIds: Array<{
    accountId: string;
    channel: ChannelKind;
    externalAccountId: string;
  }> = [];
  const inviteeAccounts = await q.all<{
    account_id: string;
    channel: ChannelKind;
    external_account_id: string;
  }>(
    `SELECT account_id, channel, external_account_id
     FROM channel_accounts
     WHERE tenant_id = ? AND owner_principal_id = ?
       AND account_role = 'shared_invitee'
       AND bound_member_id = ?
       AND deleted_at IS NULL`,
    [params.tenantId, params.ownerPrincipalId, params.memberId],
  );
  for (const acc of inviteeAccounts) {
    await q.change(
      `UPDATE channel_accounts
       SET status = 'stopped', deleted_at = ?, bound_member_id = NULL, revision = revision + 1, updated_at = ?
       WHERE tenant_id = ? AND account_id = ?`,
      [params.now, params.now, params.tenantId, acc.account_id],
    );
    stoppedAccountIds.push({
      accountId: acc.account_id,
      channel: acc.channel,
      externalAccountId: acc.external_account_id,
    });
  }
  await q.change(
    `UPDATE channel_accounts
     SET bound_member_id = NULL, updated_at = ?
     WHERE tenant_id = ? AND owner_principal_id = ? AND bound_member_id = ?`,
    [params.now, params.tenantId, params.ownerPrincipalId, params.memberId],
  );

  await q.change(
    `UPDATE principal_identities
     SET revoked_at = ?, updated_at = ?
     WHERE tenant_id = ? AND platform_principal_id = ? AND revoked_at IS NULL`,
    [params.now, params.now, params.tenantId, existing.memberPrincipalId],
  );

  // Do NOT touch conversations.archived_at (CHECK requires default conversation archived_at IS NULL).
  await q.change(
    `DELETE FROM project_members
     WHERE tenant_id = ? AND project_id = ? AND principal_id = ?`,
    [params.tenantId, existing.dialogueProjectId, existing.memberPrincipalId],
  );
  await q.change(
    `UPDATE projects
     SET deleted_at = ?, revision = revision + 1, updated_at = ?
     WHERE tenant_id = ? AND project_id = ? AND deleted_at IS NULL`,
    [params.now, params.now, params.tenantId, existing.dialogueProjectId],
  );

  await q.change(
    `DELETE FROM shared_invitations WHERE tenant_id = ? AND member_id = ?`,
    [params.tenantId, params.memberId],
  );
  await q.change(
    `DELETE FROM shared_quota_usage WHERE tenant_id = ? AND member_id = ?`,
    [params.tenantId, params.memberId],
  );
  await q.change(
    `DELETE FROM shared_members
     WHERE tenant_id = ? AND member_id = ? AND owner_principal_id = ?`,
    [params.tenantId, params.memberId, params.ownerPrincipalId],
  );

  return { memberId: existing.memberId, deleted: true, stoppedAccountIds };
}

export async function createSharedInvitationTx(
  q: Query,
  params: {
    tenantId: string;
    ownerPrincipalId: string;
    memberId: string;
    channel: SharedInvitationChannel;
    accountId?: string | null;
    ttlMinutes?: number;
    now: string;
  },
): Promise<{ invitation: SharedInvitationView; claimCode: string }> {
  const member = await getSharedMemberRowTx(
    q,
    params.tenantId,
    params.memberId,
    params.ownerPrincipalId,
  );
  if (!member) {
    throw new SharedAgentStoreError("not_found", "未找到该共享成员。");
  }
  if (member.status === "revoked") {
    throw new SharedAgentStoreError("conflict", "该成员已撤销，无法生成邀请码。");
  }
  const channel = sharedInvitationChannelSchema.parse(params.channel);
  const ttlMinutes = Math.max(10, Math.min(7 * 24 * 60, Math.trunc(params.ttlMinutes ?? 24 * 60)));
  const expiresAt = new Date(Date.parse(params.now) + ttlMinutes * 60_000).toISOString();

  if (params.accountId) {
    const accountRows = await q.all<{ account_id: string; channel: string; account_role: string }>(
      `SELECT account_id, channel, account_role
       FROM channel_accounts
       WHERE tenant_id = ? AND owner_principal_id = ? AND account_id = ? AND deleted_at IS NULL`,
      [params.tenantId, params.ownerPrincipalId, params.accountId],
    );
    const acc = accountRows[0];
    if (!acc || acc.account_role !== "owner") {
      throw new SharedAgentStoreError("not_found", "指定的通道机器人不可用。");
    }
    if (channel !== "any" && acc.channel !== channel) {
      throw new SharedAgentStoreError("invalid", "邀请码通道与所选机器人不匹配。");
    }
  }

  let claimCode = "";
  let codeHash = "";
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = String(randomInt(100_000, 1_000_000));
    const candidateHash = hashCode(candidate);
    const clash = await q.all<{ invitation_id: string }>(
      `SELECT invitation_id FROM shared_invitations
       WHERE tenant_id = ? AND code_hash = ? AND status = 'pending' LIMIT 1`,
      [params.tenantId, candidateHash],
    );
    if (clash.length === 0) {
      claimCode = candidate;
      codeHash = candidateHash;
      break;
    }
  }
  if (!claimCode) {
    throw new SharedAgentStoreError("conflict", "邀请码生成繁忙，请稍后重试。");
  }

  const invitationId = `shinv_${randomUUID()}`;
  const codeHint = `••••${claimCode.slice(-2)}`;
  await q.change(
    `INSERT INTO shared_invitations(
       tenant_id, invitation_id, owner_principal_id, member_id, channel, account_id,
       code_hash, code_hint, status, expires_at, claimed_at, claimed_peer_id, claimed_account_id,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, ?, ?)`,
    [
      params.tenantId,
      invitationId,
      params.ownerPrincipalId,
      params.memberId,
      channel,
      params.accountId ?? null,
      codeHash,
      codeHint,
      expiresAt,
      params.now,
      params.now,
    ],
  );
  return {
    invitation: {
      invitationId,
      memberId: params.memberId,
      channel,
      accountId: params.accountId ?? null,
      codeHint,
      status: "pending",
      expiresAt,
      claimedAt: null,
      createdAt: params.now,
      updatedAt: params.now,
    },
    claimCode,
  };
}

export async function listSharedInvitationsTx(
  q: Query,
  params: {
    tenantId: string;
    ownerPrincipalId: string;
    memberId?: string;
    limit?: number;
  },
): Promise<SharedInvitationView[]> {
  const limit = Math.max(1, Math.min(50, Math.trunc(params.limit ?? 20)));
  const values: Array<string | number> = [params.tenantId, params.ownerPrincipalId];
  let where = "tenant_id = ? AND owner_principal_id = ?";
  if (params.memberId) {
    where += " AND member_id = ?";
    values.push(params.memberId);
  }
  values.push(limit);
  const rows = await q.all<SharedInvitationRow>(
    `SELECT invitation_id, member_id, channel, account_id, code_hint, status,
            expires_at, claimed_at, created_at, updated_at
     FROM shared_invitations
     WHERE ${where}
     ORDER BY created_at DESC, invitation_id DESC
     LIMIT ?`,
    values,
  );
  return rows.map(mapInvitationRow);
}

export async function revokeSharedInvitationTx(
  q: Query,
  params: {
    tenantId: string;
    ownerPrincipalId: string;
    invitationId: string;
    now: string;
  },
): Promise<SharedInvitationView> {
  const rows = await q.all<SharedInvitationRow>(
    `SELECT invitation_id, member_id, channel, account_id, code_hint, status,
            expires_at, claimed_at, created_at, updated_at
     FROM shared_invitations
     WHERE tenant_id = ? AND owner_principal_id = ? AND invitation_id = ?`,
    [params.tenantId, params.ownerPrincipalId, params.invitationId],
  );
  const existing = rows[0];
  if (!existing) {
    throw new SharedAgentStoreError("not_found", "未找到该邀请码。");
  }
  if (existing.status === "pending") {
    const changed = await q.change(
      `UPDATE shared_invitations SET status = 'revoked', updated_at = ?
       WHERE tenant_id = ? AND owner_principal_id = ? AND invitation_id = ? AND status = 'pending'`,
      [params.now, params.tenantId, params.ownerPrincipalId, params.invitationId],
    );
    if (changed === 1) {
      return mapInvitationRow({ ...existing, status: "revoked", updated_at: params.now });
    }
    const refreshed = await q.all<SharedInvitationRow>(
      `SELECT invitation_id, member_id, channel, account_id, code_hint, status,
              expires_at, claimed_at, created_at, updated_at
       FROM shared_invitations
       WHERE tenant_id = ? AND owner_principal_id = ? AND invitation_id = ?`,
      [params.tenantId, params.ownerPrincipalId, params.invitationId],
    );
    if (refreshed[0]) {
      return mapInvitationRow(refreshed[0]);
    }
  }
  return mapInvitationRow(existing);
}

export async function listAvailableSharedChannelsTx(
  q: Query,
  tenantId: string,
  ownerPrincipalId: string,
): Promise<SharedAvailableChannel[]> {
  const rows = await q.all<{
    account_id: string;
    channel: ChannelKind;
    display_name: string;
    status: string;
  }>(
    `SELECT account_id, channel, display_name, status
     FROM channel_accounts
     WHERE tenant_id = ? AND owner_principal_id = ?
       AND account_role = 'owner'
       AND deleted_at IS NULL
     ORDER BY updated_at DESC, account_id DESC
     LIMIT 50`,
    [tenantId, ownerPrincipalId],
  );
  return rows.map((row: {
    account_id: string;
    channel: ChannelKind;
    display_name: string;
    status: string;
  }) => ({
    accountId: row.account_id,
    channel: row.channel,
    displayName: row.display_name,
    status: row.status,
    supportsInviteCode: row.channel !== "wechat",
  }));
}

export async function checkAndConsumeSharedQuotaTx(
  q: Query,
  params: {
    tenantId: string;
    memberId: string;
    now: string;
    consume?: boolean;
  },
): Promise<{
  allowed: boolean;
  reason: "daily_limit" | "monthly_limit" | "member_paused" | "member_revoked" | "not_found" | null;
  dailyMessages: number;
  monthlyMessages: number;
  dailyLimit: number | null;
  monthlyLimit: number | null;
}> {
  const member = await getSharedMemberRowTx(q, params.tenantId, params.memberId);
  if (!member) {
    return {
      allowed: false,
      reason: "not_found",
      dailyMessages: 0,
      monthlyMessages: 0,
      dailyLimit: null,
      monthlyLimit: null,
    };
  }
  if (member.status === "paused") {
    return {
      allowed: false,
      reason: "member_paused",
      dailyMessages: 0,
      monthlyMessages: 0,
      dailyLimit: member.quota?.dailyMessages ?? null,
      monthlyLimit: member.quota?.monthlyMessages ?? null,
    };
  }
  if (member.status === "revoked") {
    return {
      allowed: false,
      reason: "member_revoked",
      dailyMessages: 0,
      monthlyMessages: 0,
      dailyLimit: member.quota?.dailyMessages ?? null,
      monthlyLimit: member.quota?.monthlyMessages ?? null,
    };
  }
  const dayKey = formatUtcDayPeriod(params.now);
  const monthKey = formatUtcMonthPeriod(params.now);
  const usageRows = await q.all<QuotaUsageRow>(
    `SELECT member_id, period_key, message_count
     FROM shared_quota_usage
     WHERE tenant_id = ? AND member_id = ? AND period_key IN (?, ?)`,
    [params.tenantId, params.memberId, dayKey, monthKey],
  );
  let daily = 0;
  let monthly = 0;
  for (const row of usageRows) {
    const count = safeInteger(Number(row.message_count), "共享用量");
    if (row.period_key === dayKey) daily = count;
    if (row.period_key === monthKey) monthly = count;
  }
  const dailyLimit = member.quota?.dailyMessages ?? null;
  const monthlyLimit = member.quota?.monthlyMessages ?? null;
  if (dailyLimit !== null && daily >= dailyLimit) {
    return {
      allowed: false,
      reason: "daily_limit",
      dailyMessages: daily,
      monthlyMessages: monthly,
      dailyLimit,
      monthlyLimit,
    };
  }
  if (monthlyLimit !== null && monthly >= monthlyLimit) {
    return {
      allowed: false,
      reason: "monthly_limit",
      dailyMessages: daily,
      monthlyMessages: monthly,
      dailyLimit,
      monthlyLimit,
    };
  }
  if (params.consume !== false) {
    for (const periodKey of [dayKey, monthKey]) {
      await q.change(
        `INSERT INTO shared_quota_usage(tenant_id, member_id, period_key, message_count, input_tokens, output_tokens, updated_at)
         VALUES (?, ?, ?, 1, 0, 0, ?)
         ON CONFLICT (tenant_id, member_id, period_key)
         DO UPDATE SET message_count = shared_quota_usage.message_count + 1, updated_at = excluded.updated_at`,
        [params.tenantId, params.memberId, periodKey, params.now],
      );
    }
    daily += 1;
    monthly += 1;
  }
  return {
    allowed: true,
    reason: null,
    dailyMessages: daily,
    monthlyMessages: monthly,
    dailyLimit,
    monthlyLimit,
  };
}

export async function claimSharedInvitationByCodeTx(
  q: Query,
  params: {
    tenantId: string;
    accountId: string;
    channel: ChannelKind;
    externalAccountId: string;
    peerId: string;
    peerName?: string | null;
    claimCode: string;
    upsertIdentity: (args: {
      tenantId: string;
      platformPrincipalId: string;
      runtimePrincipalId: string;
      subjectKind: "shared_member";
      providerKind: ChannelKind;
      providerAccountId: string;
      externalSubjectId: string;
      displayName: string | null;
      verifiedBy: "claim_code";
      now: string;
    }) => Promise<string>;
    now: string;
  },
): Promise<{
  member: SharedMemberInternalRecord;
  bindingId: string;
  invitationId: string;
} | null> {
  if (!/^\d{6}$/.test(params.claimCode)) return null;
  const codeHash = hashCode(params.claimCode);
  const rows = await q.all<{
    invitation_id: string;
    owner_principal_id: string;
    member_id: string;
    channel: SharedInvitationChannel;
    account_id: string | null;
    expires_at: string;
  }>(
    `SELECT invitation_id, owner_principal_id, member_id, channel, account_id, expires_at
     FROM shared_invitations
     WHERE tenant_id = ? AND code_hash = ? AND status = 'pending'
     ORDER BY created_at DESC LIMIT 1`,
    [params.tenantId, codeHash],
  );
  const invite = rows[0];
  if (!invite) return null;
  if (invite.expires_at <= params.now) {
    await q.change(
      `UPDATE shared_invitations SET status = 'expired', updated_at = ?
       WHERE tenant_id = ? AND invitation_id = ? AND status = 'pending'`,
      [params.now, params.tenantId, invite.invitation_id],
    );
    return null;
  }
  if (invite.channel !== "any" && invite.channel !== params.channel) return null;
  if (invite.account_id && invite.account_id !== params.accountId) return null;

  const accountOwnerRows = await q.all<{ account_id: string }>(
    `SELECT account_id FROM channel_accounts
     WHERE tenant_id = ? AND account_id = ? AND owner_principal_id = ?
       AND deleted_at IS NULL
     LIMIT 1`,
    [params.tenantId, params.accountId, invite.owner_principal_id],
  );
  if (accountOwnerRows.length === 0) return null;

  const member = await getSharedMemberRowTx(q, params.tenantId, invite.member_id);
  if (!member || member.status !== "active") return null;

  // Atomically claim the pending invitation before creating identities or bindings.
  const claimed = await q.change(
    `UPDATE shared_invitations
     SET status = 'claimed', claimed_at = ?, claimed_peer_id = ?,
         claimed_account_id = ?, updated_at = ?
     WHERE tenant_id = ? AND invitation_id = ? AND status = 'pending'`,
    [
      params.now,
      params.peerId,
      params.accountId,
      params.now,
      params.tenantId,
      invite.invitation_id,
    ],
  );
  if (claimed !== 1) return null;

  const identityId = await params.upsertIdentity({
    tenantId: params.tenantId,
    platformPrincipalId: member.memberPrincipalId,
    runtimePrincipalId: member.runtimePrincipalId,
    subjectKind: "shared_member",
    providerKind: params.channel,
    providerAccountId: params.externalAccountId,
    externalSubjectId: params.peerId,
    displayName: params.peerName?.slice(0, 180) ?? member.displayName,
    verifiedBy: "claim_code",
    now: params.now,
  });

  const existingBinding = await q.all<{ binding_id: string }>(
    `SELECT binding_id FROM channel_peer_bindings
     WHERE tenant_id = ? AND account_id = ? AND scope = 'shared_dm' AND peer_id = ?`,
    [params.tenantId, params.accountId, params.peerId],
  );
  const bindingId = existingBinding[0]?.binding_id ?? `chbind_${randomUUID()}`;
  if (existingBinding[0]) {
    await q.change(
      `UPDATE channel_peer_bindings
       SET peer_name = ?, identity_id = ?, runtime_principal_id = ?,
           conversation_id = ?, project_id = ?, state = 'active', updated_at = ?
       WHERE tenant_id = ? AND binding_id = ?`,
      [
        params.peerName?.slice(0, 180) ?? member.displayName,
        identityId,
        member.runtimePrincipalId,
        member.dialogueConversationId,
        member.dialogueProjectId,
        params.now,
        params.tenantId,
        bindingId,
      ],
    );
  } else {
    await q.change(
      `INSERT INTO channel_peer_bindings(
         tenant_id, binding_id, account_id, scope, peer_id, peer_name,
         identity_id, runtime_principal_id, conversation_id, project_id,
         state, last_inbound_at, created_at, updated_at
       ) VALUES (?, ?, ?, 'shared_dm', ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      [
        params.tenantId,
        bindingId,
        params.accountId,
        params.peerId,
        params.peerName?.slice(0, 180) ?? member.displayName,
        identityId,
        member.runtimePrincipalId,
        member.dialogueConversationId,
        member.dialogueProjectId,
        params.now,
        params.now,
        params.now,
      ],
    );
  }

  return { member, bindingId, invitationId: invite.invitation_id };
}
