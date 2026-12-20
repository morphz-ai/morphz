import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, chmodSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { RuntimeLedger, type BridgeDeliveryChanges } from "./runtime-ledger.js";
import { BrowserControlJournal } from "./browser-control-journal.js";
import {
  defaultSharedComposerPreferences,
  sharedComposerPreferencesSchema,
  type SharedComposerPreferences,
} from "../../core/src/composer-preferences.js";
import { DomainError } from "../../core/src/model.js";
import type { sessionPermissionPresetSchema } from "../../core/src/session-permissions.js";

export type ChannelApprovalChallengeItem = {
  approvalId: string;
  expectedRevision: number;
  fingerprint: string;
  summary: string;
  canAllowPrincipal?: boolean;
  isAppInteraction?: boolean;
};

export type OwnerApprovalPreset = z.infer<typeof sessionPermissionPresetSchema>;

export async function updateOwnerComposerApprovalPreference(params: {
  store: Pick<WorkspaceStore, "serviceState" | "replaceComposerPreferences">;
  principalId: string;
  approval: OwnerApprovalPreset;
  expectedRevision?: number;
  notify?: (principalId: string) => void;
  syncRuntime?: (approval: OwnerApprovalPreset) => Promise<void>;
}): Promise<{
  preferences: SharedComposerPreferences;
  revision: number;
  approval: OwnerApprovalPreset;
}> {
  const key = `composer-preferences:${params.principalId}`;
  const stored = params.store.serviceState(key);
  const current =
    stored != null
      ? sharedComposerPreferencesSchema.parse(stored)
      : sharedComposerPreferencesSchema.parse({
          ...defaultSharedComposerPreferences,
          sync: {
            ...defaultSharedComposerPreferences.sync,
            approval: true,
          },
        });
  if (
    params.expectedRevision !== undefined &&
    current.revision !== params.expectedRevision
  ) {
    throw new DomainError("conflict", "同步偏好已在另一端更新，请重试。");
  }
  const next = sharedComposerPreferencesSchema.parse({
    revision: current.revision + 1,
    sync: { ...current.sync, approval: true },
    values: { ...current.values, approval: params.approval },
  });
  if (!params.store.replaceComposerPreferences(key, current.revision, next)) {
    throw new DomainError("conflict", "同步偏好已在另一端更新，请重试。");
  }
  params.notify?.(params.principalId);
  if (params.syncRuntime) {
    await params.syncRuntime(params.approval);
  }
  return {
    preferences: next,
    revision: next.revision,
    approval: params.approval,
  };
}

export type ChannelApprovalChallengeRecord = {
  challengeId: string;
  accountId: string;
  ownerPeerId: string;
  principalId: string;
  sessionId: string;
  items: ChannelApprovalChallengeItem[];
  status: "pending" | "consumed" | "expired" | "locked" | "cancelled";
  failedAttempts: number;
  createdAtMs: number;
  expiresAtMs: number;
  consumedAtMs: number | null;
};

export type ClaimChannelApprovalChallengeResult =
  | { status: "claimed"; challenge: ChannelApprovalChallengeRecord }
  | { status: "already_used" }
  | { status: "expired" }
  | { status: "locked" }
  | { status: "invalid_code"; remainingAttempts: number }
  | { status: "not_found" };

export interface ChannelApprovalChallengeStore {
  hasActiveChannelApprovalChallengeForApproval(
    accountId: string,
    approvalId: string,
    nowMs?: number,
  ): boolean;
  isActiveChannelApprovalCodeInUse(
    accountId: string,
    ownerPeerId: string,
    code: string,
    nowMs?: number,
  ): boolean;
  createChannelApprovalChallenge(input: {
    challengeId?: string;
    accountId: string;
    ownerPeerId: string;
    principalId: string;
    sessionId: string;
    code: string;
    items: ChannelApprovalChallengeItem[];
    ttlMs?: number;
    nowMs?: number;
  }): ChannelApprovalChallengeRecord;
  cancelChannelApprovalChallenge(challengeId: string): void;
  claimChannelApprovalChallenge(input: {
    accountId: string;
    ownerPeerId: string;
    principalId: string;
    code: string;
    nowMs?: number;
    maxFailedAttempts?: number;
  }): ClaimChannelApprovalChallengeResult;
}

const DEFAULT_APPROVAL_CHALLENGE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_APPROVAL_CHALLENGE_MAX_ATTEMPTS = 5;
const APPROVAL_CHALLENGE_RETENTION_MS = 24 * 60 * 60 * 1000;

export function hashApprovalChallengeCode(
  accountId: string,
  ownerPeerId: string,
  code: string,
): string {
  return createHash("sha256")
    .update(`${accountId}\0${ownerPeerId}\0${code}`)
    .digest("hex");
}

type ChannelApprovalChallengeRow = {
  challenge_id: string;
  account_id: string;
  owner_peer_id: string;
  principal_id: string;
  session_id: string;
  code_hash: string;
  items_json: string;
  status: ChannelApprovalChallengeRecord["status"];
  failed_attempts: number;
  created_at_ms: number;
  expires_at_ms: number;
  consumed_at_ms: number | null;
};

function mapChallengeRow(
  row: ChannelApprovalChallengeRow,
): ChannelApprovalChallengeRecord {
  return {
    challengeId: row.challenge_id,
    accountId: row.account_id,
    ownerPeerId: row.owner_peer_id,
    principalId: row.principal_id,
    sessionId: row.session_id,
    items: JSON.parse(row.items_json) as ChannelApprovalChallengeItem[],
    status: row.status,
    failedAttempts: row.failed_attempts,
    createdAtMs: row.created_at_ms,
    expiresAtMs: row.expires_at_ms,
    consumedAtMs: row.consumed_at_ms,
  };
}

/** Host-local identity, reliable Runtime delivery and page-control journal.
 * Platform and Cognitive Apps own their business data; this store has no
 * workspace snapshot, business commands, content index or original byte table.
 * The existing filename remains stable so a Host keeps its identity and queue.
 */
export class WorkspaceStore implements ChannelApprovalChallengeStore {
  private db: DatabaseSync;
  private runtimeLedger: RuntimeLedger;
  private browserJournal: BrowserControlJournal;

  constructor(
    filename: string,
    options: { tenantId?: string; mode?: "transport" } = {},
  ) {
    if (options.tenantId !== undefined) z.uuid().parse(options.tenantId);
    if (filename !== ":memory:") {
      mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
      const hasExistingAuthority = [
        "platform.sqlite",
        "application-instances.json",
        "objects.sqlite",
        "script-studio.sqlite",
        "reader.sqlite",
        "browser.sqlite",
        "ui-packages/manifest.sqlite",
        "reader-originals/manifest.sqlite",
        "objects-images/manifest.sqlite",
        "message-attachments/manifest.sqlite",
        "profile-avatars/manifest.sqlite",
      ].some((name) => existsSync(join(dirname(filename), name)));
      if (hasExistingAuthority) {
        if (!existsSync(filename) || statSync(filename).size === 0)
          throw new Error(
            "本机中心身份投递库缺失；已有 Platform 或应用原件，拒绝生成新中心身份。请恢复原投递库。",
          );
        const existing = new DatabaseSync(filename, { readOnly: true });
        try {
          const metadata = existing
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='center_metadata'",
            )
            .get();
          const row = metadata
            ? (existing
                .prepare("SELECT identity FROM center_metadata WHERE id=1")
                .get() as { identity: string } | undefined)
            : undefined;
          if (!row || !z.uuid().safeParse(row.identity).success)
            throw new Error(
              "本机中心身份记录缺失；已有 Platform 或应用原件，拒绝生成新中心身份。请恢复原投递库。",
            );
        } finally {
          existing.close();
        }
      }
    }
    this.db = new DatabaseSync(filename);
    if (filename !== ":memory:") chmodSync(filename, 0o600);
    this.db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;",
    );
    const version = this.db.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    if (version.user_version > 21) {
      this.db.close();
      throw new Error("数据库版本高于当前应用支持范围，请使用更新的 Morphz。");
    }
    if (options.tenantId) {
      const metadata = this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='center_metadata'",
        )
        .get();
      const existing = metadata
        ? (this.db
            .prepare("SELECT identity FROM center_metadata WHERE id=1")
            .get() as { identity: string } | undefined)
        : undefined;
      if (existing && existing.identity !== options.tenantId) {
        this.db.close();
        throw new Error(
          "本机 Host 投递库绑定了另一个中心，拒绝接入云端 Platform。",
        );
      }
    }
    try {
      this.db.exec(
        "BEGIN IMMEDIATE; " +
          "CREATE TABLE IF NOT EXISTS center_metadata (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL); " +
          "CREATE TABLE IF NOT EXISTS runtime_state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL); " +
          "CREATE TABLE IF NOT EXISTS service_state (name TEXT PRIMARY KEY, body TEXT NOT NULL); " +
          "CREATE TABLE IF NOT EXISTS channel_approval_challenges (" +
          "challenge_id TEXT PRIMARY KEY, " +
          "account_id TEXT NOT NULL, " +
          "owner_peer_id TEXT NOT NULL, " +
          "principal_id TEXT NOT NULL, " +
          "session_id TEXT NOT NULL, " +
          "code_hash TEXT NOT NULL, " +
          "items_json TEXT NOT NULL, " +
          "status TEXT NOT NULL CHECK(status IN ('pending','consumed','expired','locked','cancelled')), " +
          "failed_attempts INTEGER NOT NULL DEFAULT 0, " +
          "created_at_ms INTEGER NOT NULL, " +
          "expires_at_ms INTEGER NOT NULL, " +
          "consumed_at_ms INTEGER" +
          "); " +
          "CREATE INDEX IF NOT EXISTS idx_channel_approval_challenges_lookup " +
          "ON channel_approval_challenges(account_id, owner_peer_id, status, expires_at_ms);",
      );
      this.db
        .prepare(
          "INSERT OR IGNORE INTO center_metadata(id,identity) VALUES(1,?)",
        )
        .run(options.tenantId ?? randomUUID());
      this.runtimeLedger = new RuntimeLedger(this.db, version.user_version);
      this.browserJournal = new BrowserControlJournal(
        this.db,
        version.user_version,
      );
      // Semantic fence: old Hosts strip cognitive source fields while retaining
      // typed requests. Do not let them dispatch these immutable envelopes.
      // No existing request, ledger row or fingerprint is rewritten here.
      // Semantic downlevel fence: a Host20 reader strips explicit cognitive
      // targets while retaining executable IO requests. No delivery is rewritten.
      this.db.exec("PRAGMA user_version=21; COMMIT");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  identity(): string {
    return (
      this.db
        .prepare("SELECT identity FROM center_metadata WHERE id=1")
        .get() as { identity: string }
    ).identity;
  }
  runtimeState(): unknown {
    return this.runtimeLedger.read();
  }
  runtimeEnvelope(): unknown {
    return this.runtimeLedger.readEnvelope();
  }
  runtimeBridgeState(): unknown {
    return this.runtimeLedger.readBridge();
  }
  runtimeSessionEvents(sessionId: string): unknown[] {
    return this.runtimeLedger.sessionEvents(sessionId);
  }
  browserControlJournal(): BrowserControlJournal {
    return this.browserJournal;
  }
  adoptValidatedRuntimeEvents(
    source: unknown,
    validated: { sessions: Record<string, { events: unknown[] }> },
  ) {
    this.runtimeLedger.adoptValidatedEvents(source, validated);
  }
  serviceState(name: string): unknown {
    const row = this.db
      .prepare("SELECT body FROM service_state WHERE name=?")
      .get(name) as { body: string } | undefined;
    return row ? JSON.parse(row.body) : null;
  }
  saveServiceState(name: string, value: unknown) {
    this.db
      .prepare(
        "INSERT INTO service_state(name,body) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET body=excluded.body WHERE body<>excluded.body",
      )
      .run(name, JSON.stringify(value));
  }
  replaceComposerPreferences(name: string, expectedRevision: number, next: unknown) {
    const body = JSON.stringify(next);
    const row = expectedRevision === 0
      ? this.db.prepare("INSERT OR IGNORE INTO service_state(name,body) VALUES(?,?)").run(name, body)
      : this.db.prepare("UPDATE service_state SET body=? WHERE name=? AND json_extract(body,'$.revision')=?").run(body, name, expectedRevision);
    return row.changes === 1;
  }
  saveRuntimeState(value: unknown, appendOnlyEvents = false) {
    this.runtimeLedger.save(value, appendOnlyEvents);
  }
  saveRuntimeBridgeState(value: unknown, deliveries?: BridgeDeliveryChanges) {
    this.runtimeLedger.saveBridge(value, deliveries);
  }
  runtimeInputLocation(inputId: string) {
    return this.runtimeLedger.inputLocation(inputId);
  }
  runtimeInputAdmission(inputId: string) {
    return this.runtimeLedger.inputAdmission(inputId);
  }
  runtimeLiveDeliveryKeys(principalId: string | null, limit: number) {
    return this.runtimeLedger.liveDeliveryKeys(principalId, limit);
  }
  runtimeDeliveryProjectForRoot(sessionId: string, rootId: string) {
    return this.runtimeLedger.deliveryProjectForRoot(sessionId, rootId);
  }
  hasActiveChannelApprovalChallengeForApproval(
    accountId: string,
    approvalId: string,
    nowMs = Date.now(),
  ): boolean {
    const rows = this.db
      .prepare(
        "SELECT items_json FROM channel_approval_challenges " +
          "WHERE account_id = ? AND status = 'pending' AND expires_at_ms > ? " +
          "ORDER BY created_at_ms DESC LIMIT 32",
      )
      .all(accountId, nowMs) as { items_json: string }[];
    for (const row of rows) {
      try {
        const items = JSON.parse(row.items_json) as ChannelApprovalChallengeItem[];
        if (items.some((item) => item.approvalId === approvalId)) return true;
      } catch {
        // Ignore malformed row
      }
    }
    return false;
  }
  isActiveChannelApprovalCodeInUse(
    accountId: string,
    ownerPeerId: string,
    code: string,
    nowMs = Date.now(),
  ): boolean {
    const codeHash = hashApprovalChallengeCode(accountId, ownerPeerId, code);
    const row = this.db
      .prepare(
        "SELECT 1 FROM channel_approval_challenges " +
          "WHERE account_id = ? AND owner_peer_id = ? AND status = 'pending' " +
          "AND expires_at_ms > ? AND code_hash = ? LIMIT 1",
      )
      .get(accountId, ownerPeerId, nowMs, codeHash);
    return Boolean(row);
  }
  createChannelApprovalChallenge(input: {
    challengeId?: string;
    accountId: string;
    ownerPeerId: string;
    principalId: string;
    sessionId: string;
    code: string;
    items: ChannelApprovalChallengeItem[];
    ttlMs?: number;
    nowMs?: number;
  }): ChannelApprovalChallengeRecord {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = input.ttlMs ?? DEFAULT_APPROVAL_CHALLENGE_TTL_MS;
    const expiresAtMs = nowMs + ttlMs;
    const challengeId = input.challengeId ?? `apch_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const codeHash = hashApprovalChallengeCode(
      input.accountId,
      input.ownerPeerId,
      input.code,
    );
    const itemsJson = JSON.stringify(input.items);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "DELETE FROM channel_approval_challenges WHERE rowid IN (" +
            "SELECT rowid FROM channel_approval_challenges " +
            "WHERE status <> 'pending' AND created_at_ms < ? LIMIT 64)",
        )
        .run(nowMs - APPROVAL_CHALLENGE_RETENTION_MS);
      this.db
        .prepare(
          "UPDATE channel_approval_challenges SET status = 'expired' " +
            "WHERE account_id = ? AND owner_peer_id = ? AND status = 'pending' AND expires_at_ms <= ?",
        )
        .run(input.accountId, input.ownerPeerId, nowMs);
      this.db
        .prepare(
          "INSERT INTO channel_approval_challenges(" +
            "challenge_id, account_id, owner_peer_id, principal_id, session_id, " +
            "code_hash, items_json, status, failed_attempts, created_at_ms, expires_at_ms, consumed_at_ms" +
            ") VALUES(?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, NULL)",
        )
        .run(
          challengeId,
          input.accountId,
          input.ownerPeerId,
          input.principalId,
          input.sessionId,
          codeHash,
          itemsJson,
          nowMs,
          expiresAtMs,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return {
      challengeId,
      accountId: input.accountId,
      ownerPeerId: input.ownerPeerId,
      principalId: input.principalId,
      sessionId: input.sessionId,
      items: input.items,
      status: "pending",
      failedAttempts: 0,
      createdAtMs: nowMs,
      expiresAtMs,
      consumedAtMs: null,
    };
  }
  cancelChannelApprovalChallenge(challengeId: string): void {
    this.db
      .prepare(
        "UPDATE channel_approval_challenges SET status = 'cancelled' " +
          "WHERE challenge_id = ? AND status = 'pending'",
      )
      .run(challengeId);
  }
  claimChannelApprovalChallenge(input: {
    accountId: string;
    ownerPeerId: string;
    principalId: string;
    code: string;
    nowMs?: number;
    maxFailedAttempts?: number;
  }): ClaimChannelApprovalChallengeResult {
    const nowMs = input.nowMs ?? Date.now();
    const maxFailedAttempts =
      input.maxFailedAttempts ?? DEFAULT_APPROVAL_CHALLENGE_MAX_ATTEMPTS;
    const codeHash = hashApprovalChallengeCode(
      input.accountId,
      input.ownerPeerId,
      input.code,
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "UPDATE channel_approval_challenges SET status = 'expired' " +
            "WHERE account_id = ? AND owner_peer_id = ? AND status = 'pending' AND expires_at_ms <= ?",
        )
        .run(input.accountId, input.ownerPeerId, nowMs);

      const pendingRows = this.db
        .prepare(
          "SELECT * FROM channel_approval_challenges " +
            "WHERE account_id = ? AND owner_peer_id = ? AND principal_id = ? " +
            "AND status = 'pending' AND expires_at_ms > ? " +
            "ORDER BY created_at_ms DESC LIMIT 32",
        )
        .all(
          input.accountId,
          input.ownerPeerId,
          input.principalId,
          nowMs,
        ) as ChannelApprovalChallengeRow[];

      const match = pendingRows.find((row) => row.code_hash === codeHash);
      if (match) {
        const updated = this.db
          .prepare(
            "UPDATE channel_approval_challenges " +
              "SET status = 'consumed', consumed_at_ms = ? " +
              "WHERE challenge_id = ? AND status = 'pending'",
          )
          .run(nowMs, match.challenge_id);
        if (updated.changes !== 1) {
          this.db.exec("COMMIT");
          return { status: "already_used" };
        }
        this.db.exec("COMMIT");
        return {
          status: "claimed",
          challenge: {
            ...mapChallengeRow(match),
            status: "consumed",
            consumedAtMs: nowMs,
          },
        };
      }

      const previous = this.db
        .prepare(
          "SELECT status FROM channel_approval_challenges " +
            "WHERE account_id = ? AND owner_peer_id = ? AND principal_id = ? " +
            "AND code_hash = ? AND status <> 'pending' " +
            "ORDER BY created_at_ms DESC LIMIT 1",
        )
        .get(
          input.accountId,
          input.ownerPeerId,
          input.principalId,
          codeHash,
        ) as { status: ChannelApprovalChallengeRecord["status"] } | undefined;

      if (previous?.status === "consumed") {
        this.db.exec("COMMIT");
        return { status: "already_used" };
      }
      if (previous?.status === "expired") {
        this.db.exec("COMMIT");
        return { status: "expired" };
      }
      if (previous?.status === "locked") {
        this.db.exec("COMMIT");
        return { status: "locked" };
      }

      if (pendingRows.length > 0) {
        let lockedAny = false;
        let minRemaining = maxFailedAttempts;
        for (const row of pendingRows) {
          const nextAttempts = row.failed_attempts + 1;
          if (nextAttempts >= maxFailedAttempts) {
            lockedAny = true;
            minRemaining = 0;
            this.db
              .prepare(
                "UPDATE channel_approval_challenges " +
                  "SET failed_attempts = ?, status = 'locked' " +
                  "WHERE challenge_id = ? AND status = 'pending'",
              )
              .run(nextAttempts, row.challenge_id);
          } else {
            minRemaining = Math.min(
              minRemaining,
              maxFailedAttempts - nextAttempts,
            );
            this.db
              .prepare(
                "UPDATE channel_approval_challenges " +
                  "SET failed_attempts = ? " +
                  "WHERE challenge_id = ? AND status = 'pending'",
              )
              .run(nextAttempts, row.challenge_id);
          }
        }
        this.db.exec("COMMIT");
        return lockedAny
          ? { status: "locked" }
          : { status: "invalid_code", remainingAttempts: minRemaining };
      }

      this.db.exec("COMMIT");
      return { status: "not_found" };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  close() {
    this.db.close();
  }
}
