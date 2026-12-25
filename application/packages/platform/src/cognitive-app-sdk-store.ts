import {
  isPortableText,
  type ConversationReadTier,
  type TrustTier,
} from "../../cognitive-app-sdk/src/protocol.js";
import { safeInteger, type SqlQuery } from "../../storage/src/sql.js";

export type SdkStoreFail = (
  code: "invalid" | "forbidden" | "not_found" | "conflict",
  message: string,
) => never;

export const v26MigrationSql = `
CREATE TABLE app_private_store (
  tenant_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  scope_key TEXT NOT NULL CHECK (length(scope_key) BETWEEN 1 AND 200),
  store_key TEXT NOT NULL CHECK (length(store_key) BETWEEN 1 AND 200),
  value_json TEXT NOT NULL CHECK (length(value_json) BETWEEN 2 AND 262144),
  revision BIGINT NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, app_id, principal_id, scope_key, store_key),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);
CREATE INDEX idx_app_private_store_scope
  ON app_private_store(tenant_id, principal_id, app_id, scope_key, store_key);

CREATE TABLE cognitive_app_trust_policies (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  trust_tier TEXT NOT NULL CHECK (trust_tier IN ('air-gapped','connected')),
  conversation_read_tier TEXT NOT NULL CHECK (conversation_read_tier IN ('none','app-scoped','project','all')),
  allow_memory_read BIGINT NOT NULL DEFAULT 0 CHECK (allow_memory_read IN (0,1)),
  allow_network_egress BIGINT NOT NULL DEFAULT 0 CHECK (allow_network_egress IN (0,1)),
  allowed_egress_hosts_json TEXT NOT NULL DEFAULT '[]' CHECK (length(allowed_egress_hosts_json) BETWEEN 2 AND 16384),
  allow_workspace_files BIGINT NOT NULL DEFAULT 0 CHECK (allow_workspace_files IN (0,1)),
  revision BIGINT NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, principal_id, app_id),
  CHECK (trust_tier = 'air-gapped' OR conversation_read_tier <> 'all'),
  CHECK (trust_tier = 'air-gapped' OR allow_memory_read = 0),
  CHECK (trust_tier = 'connected' OR (allow_network_egress = 0 AND allowed_egress_hosts_json = '[]')),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);
CREATE INDEX idx_cognitive_app_trust_policies_tier
  ON cognitive_app_trust_policies(tenant_id, trust_tier, principal_id, app_id);

CREATE TABLE app_ui_package_assets (
  tenant_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  package_version TEXT NOT NULL,
  asset_path TEXT NOT NULL CHECK (length(asset_path) BETWEEN 1 AND 300),
  content_type TEXT NOT NULL CHECK (length(content_type) BETWEEN 1 AND 120),
  store_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_revision BIGINT NOT NULL CHECK (artifact_revision > 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  byte_length BIGINT NOT NULL CHECK (byte_length BETWEEN 1 AND 10000000),
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, app_id, package_version, asset_path),
  FOREIGN KEY (tenant_id, app_id, package_version)
    REFERENCES app_ui_packages(tenant_id, app_id, package_version)
);
CREATE INDEX idx_app_ui_package_assets_pkg
  ON app_ui_package_assets(tenant_id, app_id, package_version, asset_path);

CREATE TABLE cognitive_app_async_jobs (
  tenant_id TEXT NOT NULL,
  job_id TEXT NOT NULL CHECK (length(job_id) BETWEEN 1 AND 100),
  command_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled')),
  progress_percent BIGINT CHECK (progress_percent IS NULL OR progress_percent BETWEEN 0 AND 100),
  progress_message TEXT CHECK (progress_message IS NULL OR length(progress_message) <= 500),
  cancel_requested BIGINT NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0,1)),
  result_summary_json TEXT CHECK (result_summary_json IS NULL OR length(result_summary_json) BETWEEN 2 AND 65536),
  error_message TEXT CHECK (error_message IS NULL OR length(error_message) <= 1000),
  revision BIGINT NOT NULL CHECK (revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, job_id),
  FOREIGN KEY (tenant_id, command_id)
    REFERENCES cognitive_app_commands(tenant_id, command_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id)
);
CREATE INDEX idx_cognitive_app_async_jobs_cursor
  ON cognitive_app_async_jobs(tenant_id, owner_principal_id, app_id, updated_at DESC, job_id DESC);

CREATE TABLE cognitive_app_transport_configs (
  tenant_id TEXT NOT NULL,
  host_binding_id TEXT NOT NULL CHECK (length(host_binding_id) BETWEEN 1 AND 200),
  transport_mode TEXT NOT NULL CHECK (transport_mode IN ('in-process','local-ipc','remote-http')),
  transport_kind TEXT NOT NULL CHECK (transport_kind IN ('builtin','unix-socket','named-pipe','stdio','https','http-loopback')),
  endpoint_ref TEXT CHECK (endpoint_ref IS NULL OR length(endpoint_ref) BETWEEN 1 AND 500),
  command_json TEXT CHECK (command_json IS NULL OR length(command_json) BETWEEN 2 AND 16384),
  revision BIGINT NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, host_binding_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);
CREATE INDEX idx_cognitive_app_transport_configs_mode
  ON cognitive_app_transport_configs(tenant_id, transport_mode, host_binding_id);
`;

export type AppPrivateStoreEntry = Readonly<{
  appId: string;
  scopeKey: string;
  storeKey: string;
  valueJson: string;
  revision: number;
  updatedAt: string;
}>;

export type AppPrivateStorePage = Readonly<{
  entries: readonly AppPrivateStoreEntry[];
  nextAfterKey: string | null;
}>;

export type CognitiveAppTrustPolicy = Readonly<{
  appId: string;
  trustTier: TrustTier;
  conversationReadTier: ConversationReadTier;
  allowMemoryRead: boolean;
  allowNetworkEgress: boolean;
  allowedEgressHosts: readonly string[];
  allowWorkspaceFiles: boolean;
  revision: number;
  updatedAt: string;
}>;

export type AppUiPackageAssetRecord = Readonly<{
  appId: string;
  packageVersion: string;
  assetPath: string;
  contentType: string;
  storeId: string;
  artifactId: string;
  artifactRevision: number;
  sha256: string;
  byteLength: number;
  createdAt: string;
}>;

export type CognitiveAppAsyncJobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type CognitiveAppAsyncJobRecord = Readonly<{
  jobId: string;
  commandId: string;
  appId: string;
  projectId: string;
  ownerPrincipalId: string;
  status: CognitiveAppAsyncJobStatus;
  progressPercent: number | null;
  progressMessage: string | null;
  cancelRequested: boolean;
  resultSummaryJson: string | null;
  errorMessage: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}>;

export type CognitiveAppTransportMode = "in-process" | "local-ipc" | "remote-http";
export type CognitiveAppTransportKind =
  | "builtin"
  | "unix-socket"
  | "named-pipe"
  | "stdio"
  | "https"
  | "http-loopback";

export type CognitiveAppTransportConfigRecord = Readonly<{
  hostBindingId: string;
  transportMode: CognitiveAppTransportMode;
  transportKind: CognitiveAppTransportKind;
  endpointRef: string | null;
  commandJson: string | null;
  revision: number;
  updatedAt: string;
}>;

export type BoundedPrivacyConversationItem = Readonly<{
  conversationId: string;
  projectId: string;
  kind: string;
  title: string;
  updatedAt: string;
}>;

export type BoundedPrivacyProjectionPage = Readonly<{
  appId: string;
  trustTier: TrustTier;
  conversationReadTier: ConversationReadTier;
  items: readonly BoundedPrivacyConversationItem[];
  nextCursor: { readonly updatedAt: string; readonly conversationId: string } | null;
}>;

const APP_PRIVATE_STORE_MAX_BYTES = 262_144;
const CONVERSATION_TIER_ORDER: Record<ConversationReadTier, number> = {
  none: 0,
  "app-scoped": 1,
  project: 2,
  all: 3,
};

function assertBoundedKey(
  value: string,
  label: string,
  fail: SdkStoreFail,
  maxLength = 200,
): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > maxLength ||
    !isPortableText(value)
  ) {
    fail("invalid", `${label}无效。`);
  }
  return value;
}

function clampLimit(raw: number | undefined, defaultLimit: number, maxLimit: number): number {
  if (raw === undefined) return defaultLimit;
  if (!Number.isFinite(raw)) return defaultLimit;
  return Math.max(1, Math.min(maxLimit, Math.trunc(raw)));
}

export async function getAppPrivateStoreEntry(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  principalId: string,
  appId: string,
  scopeKey: string,
  storeKey: string,
): Promise<AppPrivateStoreEntry | null> {
  assertBoundedKey(appId, "应用标识", fail);
  assertBoundedKey(scopeKey, "私有存储作用域", fail);
  assertBoundedKey(storeKey, "私有存储键", fail);
  const rows = await q.all<{
    app_id: string;
    scope_key: string;
    store_key: string;
    value_json: string;
    revision: number | string;
    updated_at: string;
  }>(
    `SELECT app_id, scope_key, store_key, value_json, revision, updated_at
     FROM app_private_store
     WHERE tenant_id = ? AND principal_id = ? AND app_id = ? AND scope_key = ? AND store_key = ?
     LIMIT 1`,
    [tenantId, principalId, appId, scopeKey, storeKey],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    appId: row.app_id,
    scopeKey: row.scope_key,
    storeKey: row.store_key,
    valueJson: row.value_json,
    revision: safeInteger(row.revision, "私有存储修订"),
    updatedAt: row.updated_at,
  };
}

export async function setAppPrivateStoreEntry(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  principalId: string,
  appId: string,
  scopeKey: string,
  storeKey: string,
  valueJson: string,
  now: string,
  options?: { readonly expectedRevision?: number },
): Promise<AppPrivateStoreEntry> {
  assertBoundedKey(appId, "应用标识", fail);
  assertBoundedKey(scopeKey, "私有存储作用域", fail);
  assertBoundedKey(storeKey, "私有存储键", fail);
  if (typeof valueJson !== "string") {
    fail("invalid", "私有存储值必须是 JSON 字符串。");
  }
  const bytes = Buffer.byteLength(valueJson, "utf8");
  if (bytes < 2 || bytes > APP_PRIVATE_STORE_MAX_BYTES) {
    fail("invalid", "私有存储值超出有界大小限制。");
  }
  try {
    JSON.parse(valueJson);
  } catch {
    fail("invalid", "私有存储值必须是有效 JSON。");
  }
  if (options?.expectedRevision !== undefined) {
    const expected = options.expectedRevision;
    if (!Number.isSafeInteger(expected) || expected < 0) {
      fail("invalid", "私有存储期望修订无效。");
    }
    if (expected === 0) {
      const changed = await q.change(
        `INSERT INTO app_private_store(
          tenant_id, app_id, principal_id, scope_key, store_key, value_json, revision, updated_at
        ) VALUES(?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(tenant_id, app_id, principal_id, scope_key, store_key) DO NOTHING`,
        [tenantId, appId, principalId, scopeKey, storeKey, valueJson, now],
      );
      if (changed !== 1) {
        fail("conflict", "私有存储键已存在，请刷新后重试。");
      }
    } else {
      const changed = await q.change(
        `UPDATE app_private_store
         SET value_json = ?, revision = revision + 1, updated_at = ?
         WHERE tenant_id = ? AND app_id = ? AND principal_id = ?
           AND scope_key = ? AND store_key = ? AND revision = ?`,
        [valueJson, now, tenantId, appId, principalId, scopeKey, storeKey, expected],
      );
      if (changed !== 1) {
        fail("conflict", "私有存储修订已变更，请刷新后重试。");
      }
    }
  } else {
    await q.change(
      `INSERT INTO app_private_store(
        tenant_id, app_id, principal_id, scope_key, store_key, value_json, revision, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(tenant_id, app_id, principal_id, scope_key, store_key) DO UPDATE SET
        value_json = excluded.value_json,
        revision = app_private_store.revision + 1,
        updated_at = excluded.updated_at`,
      [tenantId, appId, principalId, scopeKey, storeKey, valueJson, now],
    );
  }
  const saved = await getAppPrivateStoreEntry(
    q,
    fail,
    tenantId,
    principalId,
    appId,
    scopeKey,
    storeKey,
  );
  if (!saved) fail("conflict", "私有存储写入未能读取结果。");
  return saved;
}

export async function deleteAppPrivateStoreEntry(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  principalId: string,
  appId: string,
  scopeKey: string,
  storeKey: string,
): Promise<boolean> {
  assertBoundedKey(appId, "应用标识", fail);
  assertBoundedKey(scopeKey, "私有存储作用域", fail);
  assertBoundedKey(storeKey, "私有存储键", fail);
  const changed = await q.change(
    `DELETE FROM app_private_store
     WHERE tenant_id = ? AND principal_id = ? AND app_id = ? AND scope_key = ? AND store_key = ?`,
    [tenantId, principalId, appId, scopeKey, storeKey],
  );
  return changed > 0;
}

export async function listAppPrivateStoreEntries(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  principalId: string,
  appId: string,
  scopeKey: string,
  options?: { readonly afterKey?: string; readonly limit?: number },
): Promise<AppPrivateStorePage> {
  assertBoundedKey(appId, "应用标识", fail);
  assertBoundedKey(scopeKey, "私有存储作用域", fail);
  const limit = clampLimit(options?.limit, 50, 100);
  const afterKey = options?.afterKey;
  if (afterKey !== undefined) {
    assertBoundedKey(afterKey, "私有存储游标", fail);
  }
  const rows = await q.all<{
    app_id: string;
    scope_key: string;
    store_key: string;
    value_json: string;
    revision: number | string;
    updated_at: string;
  }>(
    afterKey !== undefined
      ? `SELECT app_id, scope_key, store_key, value_json, revision, updated_at
         FROM app_private_store
         WHERE tenant_id = ? AND principal_id = ? AND app_id = ? AND scope_key = ? AND store_key > ?
         ORDER BY store_key ASC
         LIMIT ?`
      : `SELECT app_id, scope_key, store_key, value_json, revision, updated_at
         FROM app_private_store
         WHERE tenant_id = ? AND principal_id = ? AND app_id = ? AND scope_key = ?
         ORDER BY store_key ASC
         LIMIT ?`,
    afterKey !== undefined
      ? [tenantId, principalId, appId, scopeKey, afterKey, limit + 1]
      : [tenantId, principalId, appId, scopeKey, limit + 1],
  );
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const entries: AppPrivateStoreEntry[] = pageRows.map((row) => ({
    appId: row.app_id,
    scopeKey: row.scope_key,
    storeKey: row.store_key,
    valueJson: row.value_json,
    revision: safeInteger(row.revision, "私有存储修订"),
    updatedAt: row.updated_at,
  }));
  return {
    entries,
    nextAfterKey: hasMore ? (entries[entries.length - 1]?.storeKey ?? null) : null,
  };
}

export async function getCognitiveAppTrustPolicy(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  principalId: string,
  appId: string,
): Promise<CognitiveAppTrustPolicy> {
  assertBoundedKey(appId, "应用标识", fail);
  const rows = await q.all<{
    app_id: string;
    trust_tier: TrustTier;
    conversation_read_tier: ConversationReadTier;
    allow_memory_read: number | string;
    allow_network_egress: number | string;
    allowed_egress_hosts_json: string;
    allow_workspace_files: number | string;
    revision: number | string;
    updated_at: string;
  }>(
    `SELECT app_id, trust_tier, conversation_read_tier, allow_memory_read,
            allow_network_egress, allowed_egress_hosts_json, allow_workspace_files,
            revision, updated_at
     FROM cognitive_app_trust_policies
     WHERE tenant_id = ? AND principal_id = ? AND app_id = ?
     LIMIT 1`,
    [tenantId, principalId, appId],
  );
  const row = rows[0];
  if (!row) {
    return {
      appId,
      trustTier: "connected",
      conversationReadTier: "none",
      allowMemoryRead: false,
      allowNetworkEgress: false,
      allowedEgressHosts: [],
      allowWorkspaceFiles: false,
      revision: 0,
      updatedAt: "",
    };
  }
  let hosts: string[] = [];
  try {
    const parsed = JSON.parse(row.allowed_egress_hosts_json);
    if (Array.isArray(parsed)) {
      hosts = parsed.filter((h): h is string => typeof h === "string");
    }
  } catch {
    hosts = [];
  }
  return {
    appId: row.app_id,
    trustTier: row.trust_tier,
    conversationReadTier: row.conversation_read_tier,
    allowMemoryRead: Number(row.allow_memory_read) === 1,
    allowNetworkEgress: Number(row.allow_network_egress) === 1,
    allowedEgressHosts: hosts,
    allowWorkspaceFiles: Number(row.allow_workspace_files) === 1,
    revision: safeInteger(row.revision, "信任策略修订"),
    updatedAt: row.updated_at,
  };
}

export async function upsertCognitiveAppTrustPolicy(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  principalId: string,
  input: {
    readonly appId: string;
    readonly trustTier: TrustTier;
    readonly conversationReadTier: ConversationReadTier;
    readonly allowMemoryRead?: boolean;
    readonly allowNetworkEgress?: boolean;
    readonly allowedEgressHosts?: readonly string[];
    readonly allowWorkspaceFiles?: boolean;
  },
  now: string,
): Promise<CognitiveAppTrustPolicy> {
  assertBoundedKey(input.appId, "应用标识", fail);
  if (input.trustTier !== "air-gapped" && input.trustTier !== "connected") {
    fail("invalid", "应用信任级别无效。");
  }
  if (!(input.conversationReadTier in CONVERSATION_TIER_ORDER)) {
    fail("invalid", "对话读取级别无效。");
  }
  const allowMemoryRead = Boolean(input.allowMemoryRead);
  const allowNetworkEgress = Boolean(input.allowNetworkEgress);
  const allowWorkspaceFiles = Boolean(input.allowWorkspaceFiles);
  const allowedEgressHosts = [...(input.allowedEgressHosts ?? [])];

  if (input.trustTier === "connected") {
    if (allowMemoryRead) {
      fail("forbidden", "联网信任档应用禁止读取用户全量记忆。");
    }
    if (input.conversationReadTier === "all") {
      fail("forbidden", "联网信任档应用禁止读取全部对话历史。");
    }
  } else {
    if (allowNetworkEgress || allowedEgressHosts.length > 0) {
      fail("forbidden", "本地断网（Air-Gapped）应用严禁任何网络出站访问。");
    }
  }

  const hostsJson = JSON.stringify(allowedEgressHosts);
  if (Buffer.byteLength(hostsJson, "utf8") > 16_384) {
    fail("invalid", "允许的网络主机清单过大。");
  }

  await q.change(
    `INSERT INTO cognitive_app_trust_policies(
      tenant_id, principal_id, app_id, trust_tier, conversation_read_tier,
      allow_memory_read, allow_network_egress, allowed_egress_hosts_json,
      allow_workspace_files, revision, updated_at
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(tenant_id, principal_id, app_id) DO UPDATE SET
      trust_tier = excluded.trust_tier,
      conversation_read_tier = excluded.conversation_read_tier,
      allow_memory_read = excluded.allow_memory_read,
      allow_network_egress = excluded.allow_network_egress,
      allowed_egress_hosts_json = excluded.allowed_egress_hosts_json,
      allow_workspace_files = excluded.allow_workspace_files,
      revision = cognitive_app_trust_policies.revision + 1,
      updated_at = excluded.updated_at`,
    [
      tenantId,
      principalId,
      input.appId,
      input.trustTier,
      input.conversationReadTier,
      allowMemoryRead ? 1 : 0,
      allowNetworkEgress ? 1 : 0,
      hostsJson,
      allowWorkspaceFiles ? 1 : 0,
      now,
    ],
  );
  return getCognitiveAppTrustPolicy(q, fail, tenantId, principalId, input.appId);
}

export function assertPrivacyReadAllowed(
  policy: CognitiveAppTrustPolicy,
  fail: SdkStoreFail,
  request: {
    readonly kind: "memory" | "conversation";
    readonly requestedTier?: ConversationReadTier;
  },
): void {
  if (request.kind === "memory") {
    if (policy.trustTier !== "air-gapped" || !policy.allowMemoryRead) {
      fail("forbidden", "当前应用未获本地断网记忆读取授权。");
    }
    return;
  }
  const requested = request.requestedTier ?? policy.conversationReadTier;
  if (policy.conversationReadTier === "none" || requested === "none") {
    fail("forbidden", "当前应用未获对话上下文读取授权。");
  }
  if (
    requested === "all" &&
    (policy.trustTier !== "air-gapped" || policy.conversationReadTier !== "all")
  ) {
    fail("forbidden", "仅授权的本地断网应用可读取全量对话历史。");
  }
  if (
    CONVERSATION_TIER_ORDER[requested] >
    CONVERSATION_TIER_ORDER[policy.conversationReadTier]
  ) {
    fail("forbidden", "请求的对话读取范围超出当前应用信任策略。");
  }
}

export async function readBoundedPrivacyProjection(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  principalId: string,
  appId: string,
  options?: {
    readonly projectId?: string;
    readonly requestedTier?: ConversationReadTier;
    readonly afterUpdatedAt?: string;
    readonly afterConversationId?: string;
    readonly limit?: number;
  },
): Promise<BoundedPrivacyProjectionPage> {
  const policy = await getCognitiveAppTrustPolicy(
    q,
    fail,
    tenantId,
    principalId,
    appId,
  );
  assertPrivacyReadAllowed(policy, fail, {
    kind: "conversation",
    requestedTier: options?.requestedTier,
  });
  const limit = clampLimit(options?.limit, 25, 50);
  const effectiveTier = options?.requestedTier ?? policy.conversationReadTier;
  const projectId = options?.projectId;
  if (projectId !== undefined) {
    assertBoundedKey(projectId, "项目标识", fail);
  } else if (effectiveTier === "project") {
    fail("invalid", "project 级对话隐私投影读取必须指定项目标识。");
  }
  const hasCursor =
    options?.afterUpdatedAt !== undefined &&
    options?.afterConversationId !== undefined;

  const params: Array<string | number> = [tenantId, principalId, principalId];
  let sql = `
    SELECT c.conversation_id, c.project_id, c.kind, c.title, c.updated_at
    FROM conversations c
    INNER JOIN projects p
      ON p.tenant_id = c.tenant_id AND p.project_id = c.project_id
    WHERE c.tenant_id = ?
      AND c.archived_at IS NULL
      AND p.deleted_at IS NULL
      AND (
        p.owner_principal_id = ?
        OR EXISTS (
          SELECT 1 FROM project_members pm
          WHERE pm.tenant_id = p.tenant_id
            AND pm.project_id = p.project_id
            AND pm.principal_id = ?
        )
      )`;

  if (projectId !== undefined) {
    sql += " AND c.project_id = ?";
    params.push(projectId);
  }
  if (hasCursor) {
    sql +=
      " AND (c.updated_at < ? OR (c.updated_at = ? AND c.conversation_id < ?))";
    params.push(
      options!.afterUpdatedAt!,
      options!.afterUpdatedAt!,
      options!.afterConversationId!,
    );
  }
  sql += " ORDER BY c.updated_at DESC, c.conversation_id DESC LIMIT ?";
  params.push(limit + 1);

  const rows = await q.all<{
    conversation_id: string;
    project_id: string;
    kind: string;
    title: string;
    updated_at: string;
  }>(sql, params);
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items: BoundedPrivacyConversationItem[] = pageRows.map((row) => ({
    conversationId: row.conversation_id,
    projectId: row.project_id,
    kind: row.kind,
    title: row.title,
    updatedAt: row.updated_at,
  }));
  const tail = items[items.length - 1];
  return {
    appId,
    trustTier: policy.trustTier,
    conversationReadTier: options?.requestedTier ?? policy.conversationReadTier,
    items,
    nextCursor:
      hasMore && tail
        ? { updatedAt: tail.updatedAt, conversationId: tail.conversationId }
        : null,
  };
}

export async function putUiPackageAsset(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  asset: AppUiPackageAssetRecord,
): Promise<AppUiPackageAssetRecord> {
  assertBoundedKey(asset.appId, "应用标识", fail);
  assertBoundedKey(asset.packageVersion, "UI 包版本", fail);
  assertBoundedKey(asset.assetPath, "UI 资源路径", fail, 300);
  await q.change(
    `INSERT INTO app_ui_package_assets(
      tenant_id, app_id, package_version, asset_path, content_type,
      store_id, artifact_id, artifact_revision, sha256, byte_length, created_at
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(tenant_id, app_id, package_version, asset_path) DO UPDATE SET
      content_type = excluded.content_type,
      store_id = excluded.store_id,
      artifact_id = excluded.artifact_id,
      artifact_revision = excluded.artifact_revision,
      sha256 = excluded.sha256,
      byte_length = excluded.byte_length`,
    [
      tenantId,
      asset.appId,
      asset.packageVersion,
      asset.assetPath,
      asset.contentType,
      asset.storeId,
      asset.artifactId,
      asset.artifactRevision,
      asset.sha256,
      asset.byteLength,
      asset.createdAt,
    ],
  );
  return asset;
}

export async function getUiPackageAsset(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  appId: string,
  packageVersion: string,
  assetPath: string,
): Promise<AppUiPackageAssetRecord | null> {
  assertBoundedKey(appId, "应用标识", fail);
  assertBoundedKey(packageVersion, "UI 包版本", fail);
  assertBoundedKey(assetPath, "UI 资源路径", fail, 300);
  const rows = await q.all<{
    app_id: string;
    package_version: string;
    asset_path: string;
    content_type: string;
    store_id: string;
    artifact_id: string;
    artifact_revision: number | string;
    sha256: string;
    byte_length: number | string;
    created_at: string;
  }>(
    `SELECT app_id, package_version, asset_path, content_type, store_id,
            artifact_id, artifact_revision, sha256, byte_length, created_at
     FROM app_ui_package_assets
     WHERE tenant_id = ? AND app_id = ? AND package_version = ? AND asset_path = ?
     LIMIT 1`,
    [tenantId, appId, packageVersion, assetPath],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    appId: row.app_id,
    packageVersion: row.package_version,
    assetPath: row.asset_path,
    contentType: row.content_type,
    storeId: row.store_id,
    artifactId: row.artifact_id,
    artifactRevision: safeInteger(row.artifact_revision, "资源修订"),
    sha256: row.sha256,
    byteLength: safeInteger(row.byte_length, "资源字节长度"),
    createdAt: row.created_at,
  };
}

export async function listUiPackageAssets(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  appId: string,
  packageVersion: string,
  options?: { readonly afterPath?: string; readonly limit?: number },
): Promise<{
  readonly assets: readonly AppUiPackageAssetRecord[];
  readonly nextAfterPath: string | null;
}> {
  assertBoundedKey(appId, "应用标识", fail);
  assertBoundedKey(packageVersion, "UI 包版本", fail);
  const limit = clampLimit(options?.limit, 50, 100);
  const afterPath = options?.afterPath;
  const rows = await q.all<{
    app_id: string;
    package_version: string;
    asset_path: string;
    content_type: string;
    store_id: string;
    artifact_id: string;
    artifact_revision: number | string;
    sha256: string;
    byte_length: number | string;
    created_at: string;
  }>(
    afterPath !== undefined
      ? `SELECT app_id, package_version, asset_path, content_type, store_id,
                artifact_id, artifact_revision, sha256, byte_length, created_at
         FROM app_ui_package_assets
         WHERE tenant_id = ? AND app_id = ? AND package_version = ? AND asset_path > ?
         ORDER BY asset_path ASC
         LIMIT ?`
      : `SELECT app_id, package_version, asset_path, content_type, store_id,
                artifact_id, artifact_revision, sha256, byte_length, created_at
         FROM app_ui_package_assets
         WHERE tenant_id = ? AND app_id = ? AND package_version = ?
         ORDER BY asset_path ASC
         LIMIT ?`,
    afterPath !== undefined
      ? [tenantId, appId, packageVersion, afterPath, limit + 1]
      : [tenantId, appId, packageVersion, limit + 1],
  );
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const assets: AppUiPackageAssetRecord[] = pageRows.map((row) => ({
    appId: row.app_id,
    packageVersion: row.package_version,
    assetPath: row.asset_path,
    contentType: row.content_type,
    storeId: row.store_id,
    artifactId: row.artifact_id,
    artifactRevision: safeInteger(row.artifact_revision, "资源修订"),
    sha256: row.sha256,
    byteLength: safeInteger(row.byte_length, "资源字节长度"),
    createdAt: row.created_at,
  }));
  return {
    assets,
    nextAfterPath: hasMore ? (assets[assets.length - 1]?.assetPath ?? null) : null,
  };
}

function mapAsyncJobRow(row: {
  job_id: string;
  command_id: string;
  app_id: string;
  project_id: string;
  owner_principal_id: string;
  status: CognitiveAppAsyncJobStatus;
  progress_percent: number | string | null;
  progress_message: string | null;
  cancel_requested: number | string;
  result_summary_json: string | null;
  error_message: string | null;
  revision: number | string;
  created_at: string;
  updated_at: string;
}): CognitiveAppAsyncJobRecord {
  return {
    jobId: row.job_id,
    commandId: row.command_id,
    appId: row.app_id,
    projectId: row.project_id,
    ownerPrincipalId: row.owner_principal_id,
    status: row.status,
    progressPercent:
      row.progress_percent === null
        ? null
        : safeInteger(row.progress_percent, "异步任务进度"),
    progressMessage: row.progress_message,
    cancelRequested: Number(row.cancel_requested) === 1,
    resultSummaryJson: row.result_summary_json,
    errorMessage: row.error_message,
    revision: safeInteger(row.revision, "异步任务修订"),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function createAsyncJob(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  input: {
    readonly jobId: string;
    readonly commandId: string;
    readonly appId: string;
    readonly projectId: string;
    readonly ownerPrincipalId: string;
    readonly progressMessage?: string;
  },
  now: string,
): Promise<CognitiveAppAsyncJobRecord> {
  assertBoundedKey(input.jobId, "异步任务标识", fail, 100);
  assertBoundedKey(input.commandId, "命令标识", fail, 100);
  assertBoundedKey(input.appId, "应用标识", fail);
  assertBoundedKey(input.projectId, "项目标识", fail);
  await q.change(
    `INSERT INTO cognitive_app_async_jobs(
      tenant_id, job_id, command_id, app_id, project_id, owner_principal_id,
      status, progress_percent, progress_message, cancel_requested,
      result_summary_json, error_message, revision, created_at, updated_at
    ) VALUES(?, ?, ?, ?, ?, ?, 'queued', 0, ?, 0, NULL, NULL, 1, ?, ?)`,
    [
      tenantId,
      input.jobId,
      input.commandId,
      input.appId,
      input.projectId,
      input.ownerPrincipalId,
      input.progressMessage ?? null,
      now,
      now,
    ],
  );
  const created = await getAsyncJob(q, fail, tenantId, input.ownerPrincipalId, input.jobId);
  if (!created) fail("conflict", "创建异步任务后未能读取记录。");
  return created;
}

export async function getAsyncJob(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  ownerPrincipalId: string,
  jobId: string,
): Promise<CognitiveAppAsyncJobRecord | null> {
  assertBoundedKey(jobId, "异步任务标识", fail, 100);
  const rows = await q.all<{
    job_id: string;
    command_id: string;
    app_id: string;
    project_id: string;
    owner_principal_id: string;
    status: CognitiveAppAsyncJobStatus;
    progress_percent: number | string | null;
    progress_message: string | null;
    cancel_requested: number | string;
    result_summary_json: string | null;
    error_message: string | null;
    revision: number | string;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT job_id, command_id, app_id, project_id, owner_principal_id,
            status, progress_percent, progress_message, cancel_requested,
            result_summary_json, error_message, revision, created_at, updated_at
     FROM cognitive_app_async_jobs
     WHERE tenant_id = ? AND job_id = ? AND owner_principal_id = ?
     LIMIT 1`,
    [tenantId, jobId, ownerPrincipalId],
  );
  return rows[0] ? mapAsyncJobRow(rows[0]) : null;
}

export async function updateAsyncJob(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  ownerPrincipalId: string,
  input: {
    readonly jobId: string;
    readonly expectedRevision: number;
    readonly status: CognitiveAppAsyncJobStatus;
    readonly progressPercent?: number | null;
    readonly progressMessage?: string | null;
    readonly resultSummaryJson?: string | null;
    readonly errorMessage?: string | null;
  },
  now: string,
): Promise<CognitiveAppAsyncJobRecord> {
  assertBoundedKey(input.jobId, "异步任务标识", fail, 100);
  const changed = await q.change(
    `UPDATE cognitive_app_async_jobs
     SET status = ?,
         progress_percent = ?,
         progress_message = ?,
         result_summary_json = ?,
         error_message = ?,
         revision = revision + 1,
         updated_at = ?
     WHERE tenant_id = ? AND job_id = ? AND owner_principal_id = ? AND revision = ?`,
    [
      input.status,
      input.progressPercent ?? null,
      input.progressMessage ?? null,
      input.resultSummaryJson ?? null,
      input.errorMessage ?? null,
      now,
      tenantId,
      input.jobId,
      ownerPrincipalId,
      input.expectedRevision,
    ],
  );
  if (changed !== 1) fail("conflict", "异步任务修订冲突或无权更新。");
  const next = await getAsyncJob(q, fail, tenantId, ownerPrincipalId, input.jobId);
  if (!next) fail("not_found", "异步任务不存在。");
  return next;
}

export async function requestCancelAsyncJob(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  ownerPrincipalId: string,
  jobId: string,
  now: string,
): Promise<CognitiveAppAsyncJobRecord> {
  assertBoundedKey(jobId, "异步任务标识", fail, 100);
  const changed = await q.change(
    `UPDATE cognitive_app_async_jobs
     SET cancel_requested = 1,
         status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END,
         revision = revision + 1,
         updated_at = ?
     WHERE tenant_id = ? AND job_id = ? AND owner_principal_id = ?`,
    [now, tenantId, jobId, ownerPrincipalId],
  );
  if (changed !== 1) fail("not_found", "异步任务不存在或无权取消。");
  const next = await getAsyncJob(q, fail, tenantId, ownerPrincipalId, jobId);
  if (!next) fail("not_found", "异步任务不存在。");
  return next;
}

export async function listAsyncJobs(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  ownerPrincipalId: string,
  appId: string,
  options?: {
    readonly afterUpdatedAt?: string;
    readonly afterJobId?: string;
    readonly limit?: number;
  },
): Promise<{
  readonly jobs: readonly CognitiveAppAsyncJobRecord[];
  readonly nextCursor: { readonly updatedAt: string; readonly jobId: string } | null;
}> {
  assertBoundedKey(appId, "应用标识", fail);
  const limit = clampLimit(options?.limit, 25, 50);
  const hasCursor =
    options?.afterUpdatedAt !== undefined && options?.afterJobId !== undefined;
  const rows = await q.all<{
    job_id: string;
    command_id: string;
    app_id: string;
    project_id: string;
    owner_principal_id: string;
    status: CognitiveAppAsyncJobStatus;
    progress_percent: number | string | null;
    progress_message: string | null;
    cancel_requested: number | string;
    result_summary_json: string | null;
    error_message: string | null;
    revision: number | string;
    created_at: string;
    updated_at: string;
  }>(
    hasCursor
      ? `SELECT job_id, command_id, app_id, project_id, owner_principal_id,
                status, progress_percent, progress_message, cancel_requested,
                result_summary_json, error_message, revision, created_at, updated_at
         FROM cognitive_app_async_jobs
         WHERE tenant_id = ? AND owner_principal_id = ? AND app_id = ?
           AND (updated_at < ? OR (updated_at = ? AND job_id < ?))
         ORDER BY updated_at DESC, job_id DESC
         LIMIT ?`
      : `SELECT job_id, command_id, app_id, project_id, owner_principal_id,
                status, progress_percent, progress_message, cancel_requested,
                result_summary_json, error_message, revision, created_at, updated_at
         FROM cognitive_app_async_jobs
         WHERE tenant_id = ? AND owner_principal_id = ? AND app_id = ?
         ORDER BY updated_at DESC, job_id DESC
         LIMIT ?`,
    hasCursor
      ? [
          tenantId,
          ownerPrincipalId,
          appId,
          options!.afterUpdatedAt!,
          options!.afterUpdatedAt!,
          options!.afterJobId!,
          limit + 1,
        ]
      : [tenantId, ownerPrincipalId, appId, limit + 1],
  );
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const jobs = pageRows.map(mapAsyncJobRow);
  const tail = jobs[jobs.length - 1];
  return {
    jobs,
    nextCursor:
      hasMore && tail ? { updatedAt: tail.updatedAt, jobId: tail.jobId } : null,
  };
}

export async function getTransportConfig(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  hostBindingId: string,
): Promise<CognitiveAppTransportConfigRecord | null> {
  assertBoundedKey(hostBindingId, "传输绑定标识", fail);
  const rows = await q.all<{
    host_binding_id: string;
    transport_mode: CognitiveAppTransportMode;
    transport_kind: CognitiveAppTransportKind;
    endpoint_ref: string | null;
    command_json: string | null;
    revision: number | string;
    updated_at: string;
  }>(
    `SELECT host_binding_id, transport_mode, transport_kind, endpoint_ref,
            command_json, revision, updated_at
     FROM cognitive_app_transport_configs
     WHERE tenant_id = ? AND host_binding_id = ?
     LIMIT 1`,
    [tenantId, hostBindingId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    hostBindingId: row.host_binding_id,
    transportMode: row.transport_mode,
    transportKind: row.transport_kind,
    endpointRef: row.endpoint_ref,
    commandJson: row.command_json,
    revision: safeInteger(row.revision, "传输配置修订"),
    updatedAt: row.updated_at,
  };
}

export async function upsertTransportConfig(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  input: {
    readonly hostBindingId: string;
    readonly transportMode: CognitiveAppTransportMode;
    readonly transportKind: CognitiveAppTransportKind;
    readonly endpointRef?: string | null;
    readonly commandJson?: string | null;
  },
  now: string,
): Promise<CognitiveAppTransportConfigRecord> {
  assertBoundedKey(input.hostBindingId, "传输绑定标识", fail);
  await q.change(
    `INSERT INTO cognitive_app_transport_configs(
      tenant_id, host_binding_id, transport_mode, transport_kind,
      endpoint_ref, command_json, revision, updated_at
    ) VALUES(?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(tenant_id, host_binding_id) DO UPDATE SET
      transport_mode = excluded.transport_mode,
      transport_kind = excluded.transport_kind,
      endpoint_ref = excluded.endpoint_ref,
      command_json = excluded.command_json,
      revision = cognitive_app_transport_configs.revision + 1,
      updated_at = excluded.updated_at`,
    [
      tenantId,
      input.hostBindingId,
      input.transportMode,
      input.transportKind,
      input.endpointRef ?? null,
      input.commandJson ?? null,
      now,
    ],
  );
  const saved = await getTransportConfig(q, fail, tenantId, input.hostBindingId);
  if (!saved) fail("conflict", "写入传输配置后未能读取记录。");
  return saved;
}

export const v33AppBlobsMigrationSql = `
CREATE TABLE app_blobs (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  blob_id TEXT NOT NULL CHECK (length(blob_id) BETWEEN 1 AND 100),
  file_name TEXT NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
  mime_type TEXT NOT NULL CHECK (length(mime_type) BETWEEN 1 AND 120),
  store_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_revision BIGINT NOT NULL CHECK (artifact_revision > 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  byte_length BIGINT NOT NULL CHECK (byte_length BETWEEN 1 AND 536870912),
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  PRIMARY KEY (tenant_id, principal_id, app_id, blob_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);
CREATE INDEX idx_app_blobs_cursor
  ON app_blobs(tenant_id, principal_id, app_id, created_at DESC, blob_id DESC)
  WHERE deleted_at IS NULL;
`;

export type AppBlobRecord = Readonly<{
  blobId: string;
  appId: string;
  fileName: string;
  mimeType: string;
  storeId: string;
  artifactId: string;
  artifactRevision: number;
  sha256: string;
  byteLength: number;
  createdAt: string;
}>;

export type AppBlobPage = Readonly<{
  blobs: readonly AppBlobRecord[];
  nextCursor: { readonly createdAt: string; readonly blobId: string } | null;
}>;

function mapAppBlobRow(row: {
  app_id: string;
  blob_id: string;
  file_name: string;
  mime_type: string;
  store_id: string;
  artifact_id: string;
  artifact_revision: number | string;
  sha256: string;
  byte_length: number | string;
  created_at: string;
}): AppBlobRecord {
  return {
    blobId: row.blob_id,
    appId: row.app_id,
    fileName: row.file_name,
    mimeType: row.mime_type,
    storeId: row.store_id,
    artifactId: row.artifact_id,
    artifactRevision: safeInteger(row.artifact_revision, "二进制对象修订"),
    sha256: row.sha256,
    byteLength: safeInteger(row.byte_length, "二进制对象字节长度"),
    createdAt: row.created_at,
  };
}

export async function putAppBlob(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  principalId: string,
  record: {
    readonly appId: string;
    readonly blobId: string;
    readonly fileName: string;
    readonly mimeType: string;
    readonly storeId: string;
    readonly artifactId: string;
    readonly artifactRevision: number;
    readonly sha256: string;
    readonly byteLength: number;
    readonly createdAt: string;
  },
): Promise<AppBlobRecord> {
  assertBoundedKey(record.appId, "应用标识", fail);
  assertBoundedKey(record.blobId, "二进制对象标识", fail, 100);
  assertBoundedKey(record.fileName, "文件名", fail, 255);
  assertBoundedKey(record.mimeType, "媒体类型", fail, 120);
  if (!/^[a-f0-9]{64}$/.test(record.sha256)) fail("invalid", "二进制对象摘要无效。");
  if (
    !Number.isSafeInteger(record.byteLength) ||
    record.byteLength < 1 ||
    record.byteLength > 536_870_912
  )
    fail("invalid", "二进制对象大小超出限制。");
  if (!Number.isSafeInteger(record.artifactRevision) || record.artifactRevision < 1)
    fail("invalid", "二进制对象存储修订无效。");
  await q.change(
    `INSERT INTO app_blobs(
      tenant_id, principal_id, app_id, blob_id, file_name, mime_type,
      store_id, artifact_id, artifact_revision, sha256, byte_length, created_at, deleted_at
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    [
      tenantId,
      principalId,
      record.appId,
      record.blobId,
      record.fileName,
      record.mimeType,
      record.storeId,
      record.artifactId,
      record.artifactRevision,
      record.sha256,
      record.byteLength,
      record.createdAt,
    ],
  );
  const stored = await getAppBlob(q, fail, tenantId, principalId, record.appId, record.blobId);
  if (!stored) fail("conflict", "写入二进制对象元数据后未能读取记录。");
  return stored;
}

export async function getAppBlob(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  principalId: string,
  appId: string,
  blobId: string,
): Promise<AppBlobRecord | null> {
  assertBoundedKey(appId, "应用标识", fail);
  assertBoundedKey(blobId, "二进制对象标识", fail, 100);
  const rows = await q.all<{
    app_id: string;
    blob_id: string;
    file_name: string;
    mime_type: string;
    store_id: string;
    artifact_id: string;
    artifact_revision: number | string;
    sha256: string;
    byte_length: number | string;
    created_at: string;
  }>(
    `SELECT app_id, blob_id, file_name, mime_type, store_id,
            artifact_id, artifact_revision, sha256, byte_length, created_at
     FROM app_blobs
     WHERE tenant_id = ? AND principal_id = ? AND app_id = ? AND blob_id = ?
       AND deleted_at IS NULL
     LIMIT 1`,
    [tenantId, principalId, appId, blobId],
  );
  return rows[0] ? mapAppBlobRow(rows[0]) : null;
}

export async function listAppBlobs(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  principalId: string,
  appId: string,
  options?: {
    readonly afterCreatedAt?: string;
    readonly afterBlobId?: string;
    readonly limit?: number;
  },
): Promise<AppBlobPage> {
  assertBoundedKey(appId, "应用标识", fail);
  const limit = clampLimit(options?.limit, 50, 100);
  const hasCursor =
    options?.afterCreatedAt !== undefined && options?.afterBlobId !== undefined;
  const rows = await q.all<{
    app_id: string;
    blob_id: string;
    file_name: string;
    mime_type: string;
    store_id: string;
    artifact_id: string;
    artifact_revision: number | string;
    sha256: string;
    byte_length: number | string;
    created_at: string;
  }>(
    hasCursor
      ? `SELECT app_id, blob_id, file_name, mime_type, store_id,
                artifact_id, artifact_revision, sha256, byte_length, created_at
         FROM app_blobs
         WHERE tenant_id = ? AND principal_id = ? AND app_id = ? AND deleted_at IS NULL
           AND (created_at < ? OR (created_at = ? AND blob_id < ?))
         ORDER BY created_at DESC, blob_id DESC
         LIMIT ?`
      : `SELECT app_id, blob_id, file_name, mime_type, store_id,
                artifact_id, artifact_revision, sha256, byte_length, created_at
         FROM app_blobs
         WHERE tenant_id = ? AND principal_id = ? AND app_id = ? AND deleted_at IS NULL
         ORDER BY created_at DESC, blob_id DESC
         LIMIT ?`,
    hasCursor
      ? [
          tenantId,
          principalId,
          appId,
          options!.afterCreatedAt!,
          options!.afterCreatedAt!,
          options!.afterBlobId!,
          limit + 1,
        ]
      : [tenantId, principalId, appId, limit + 1],
  );
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const blobs = pageRows.map(mapAppBlobRow);
  const tail = blobs[blobs.length - 1];
  return {
    blobs,
    nextCursor:
      hasMore && tail ? { createdAt: tail.createdAt, blobId: tail.blobId } : null,
  };
}

export async function softDeleteAppBlob(
  q: SqlQuery,
  fail: SdkStoreFail,
  tenantId: string,
  principalId: string,
  appId: string,
  blobId: string,
  deletedAt: string,
): Promise<AppBlobRecord | null> {
  const existing = await getAppBlob(q, fail, tenantId, principalId, appId, blobId);
  if (!existing) return null;
  const changed = await q.change(
    `UPDATE app_blobs
     SET deleted_at = ?
     WHERE tenant_id = ? AND principal_id = ? AND app_id = ? AND blob_id = ? AND deleted_at IS NULL`,
    [deletedAt, tenantId, principalId, appId, blobId],
  );
  return changed === 1 ? existing : null;
}
