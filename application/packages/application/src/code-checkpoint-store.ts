import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type CodeTurnCheckpointRow = {
  checkpointId: string;
  projectId: string;
  conversationId: string;
  sessionId: string;
  contextId: string;
  inputId: string;
  rootId: string;
  grantId: string;
  grantRoot: string;
  isGitRepo: boolean;
  preRef: string | null;
  preTreeOid: string | null;
  postRef: string | null;
  postTreeOid: string | null;
  filesChanged: number;
  addedLines: number;
  removedLines: number;
  createdAt: string;
  updatedAt: string;
};

export type CodeRewindBackupRow = {
  backupId: string;
  commandId: string;
  projectId: string;
  conversationId: string;
  sourceSessionId: string;
  rewoundSessionId: string | null;
  grantId: string;
  grantRoot: string;
  backupRef: string;
  backupTreeOid: string;
  targetCheckpointId: string;
  mode: "dual" | "files-only" | "fork";
  createdAt: string;
  undoneAt: string | null;
};

function decodeCheckpointRow(row: Record<string, unknown>): CodeTurnCheckpointRow {
  return {
    checkpointId: String(row.checkpoint_id),
    projectId: String(row.project_id),
    conversationId: String(row.conversation_id),
    sessionId: String(row.session_id),
    contextId: String(row.context_id),
    inputId: String(row.input_id),
    rootId: String(row.root_id),
    grantId: String(row.grant_id),
    grantRoot: String(row.grant_root),
    isGitRepo: Number(row.is_git_repo) === 1,
    preRef: row.pre_ref == null ? null : String(row.pre_ref),
    preTreeOid: row.pre_tree_oid == null ? null : String(row.pre_tree_oid),
    postRef: row.post_ref == null ? null : String(row.post_ref),
    postTreeOid: row.post_tree_oid == null ? null : String(row.post_tree_oid),
    filesChanged: Number(row.files_changed ?? 0),
    addedLines: Number(row.added_lines ?? 0),
    removedLines: Number(row.removed_lines ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function decodeBackupRow(row: Record<string, unknown>): CodeRewindBackupRow {
  return {
    backupId: String(row.backup_id),
    commandId: String(row.command_id),
    projectId: String(row.project_id),
    conversationId: String(row.conversation_id),
    sourceSessionId: String(row.source_session_id),
    rewoundSessionId: row.rewound_session_id == null ? null : String(row.rewound_session_id),
    grantId: String(row.grant_id),
    grantRoot: String(row.grant_root),
    backupRef: String(row.backup_ref),
    backupTreeOid: String(row.backup_tree_oid),
    targetCheckpointId: String(row.target_checkpoint_id),
    mode: String(row.mode) as "dual" | "files-only" | "fork",
    createdAt: String(row.created_at),
    undoneAt: row.undone_at == null ? null : String(row.undone_at),
  };
}

/**
 * Bounded, indexed SQLite store for Code Turn Checkpoints (Shadow Git refs
 * paired with Runtime turn IDs) and pre-rewind safety backups.
 * Kept isolated from WorkspaceStore to preserve WorkspaceStore schema invariants.
 */
export class CodeCheckpointStore {
  private readonly db: DatabaseSync;

  constructor(filename: string) {
    if (filename !== ":memory:") {
      mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(filename);
    if (filename !== ":memory:") {
      try {
        chmodSync(filename, 0o600);
      } catch {
        // Best-effort permission lock on platforms supporting POSIX chmod
      }
      this.db.exec("PRAGMA journal_mode=WAL;");
    }
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS code_turn_checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        context_id TEXT NOT NULL,
        input_id TEXT NOT NULL,
        root_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        grant_root TEXT NOT NULL,
        is_git_repo INTEGER NOT NULL,
        pre_ref TEXT,
        pre_tree_oid TEXT,
        post_ref TEXT,
        post_tree_oid TEXT,
        files_changed INTEGER NOT NULL DEFAULT 0,
        added_lines INTEGER NOT NULL DEFAULT 0,
        removed_lines INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_code_cp_scope
        ON code_turn_checkpoints(project_id, conversation_id, created_at DESC, checkpoint_id DESC);
      CREATE INDEX IF NOT EXISTS idx_code_cp_grant
        ON code_turn_checkpoints(grant_root, created_at DESC, checkpoint_id DESC);
      CREATE INDEX IF NOT EXISTS idx_code_cp_created
        ON code_turn_checkpoints(created_at ASC, checkpoint_id ASC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_code_cp_input_grant
        ON code_turn_checkpoints(input_id, grant_id);

      CREATE TABLE IF NOT EXISTS code_rewind_backups (
        backup_id TEXT PRIMARY KEY,
        command_id TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        rewound_session_id TEXT,
        grant_id TEXT NOT NULL,
        grant_root TEXT NOT NULL,
        backup_ref TEXT NOT NULL,
        backup_tree_oid TEXT NOT NULL,
        target_checkpoint_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        created_at TEXT NOT NULL,
        undone_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_code_backup_grant
        ON code_rewind_backups(grant_root, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_code_backup_created
        ON code_rewind_backups(created_at ASC, backup_id ASC);
    `);
  }

  close() {
    this.db.close();
  }

  recordPreTurn(entry: {
    checkpointId: string;
    projectId: string;
    conversationId: string;
    sessionId: string;
    contextId: string;
    inputId: string;
    rootId: string;
    grantId: string;
    grantRoot: string;
    isGitRepo: boolean;
    preRef: string | null;
    preTreeOid: string | null;
    createdAt: string;
  }) {
    this.db
      .prepare(
        `INSERT INTO code_turn_checkpoints(
          checkpoint_id, project_id, conversation_id, session_id, context_id,
          input_id, root_id, grant_id, grant_root, is_git_repo,
          pre_ref, pre_tree_oid, post_ref, post_tree_oid,
          files_changed, added_lines, removed_lines, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 0, 0, ?, ?)
        ON CONFLICT(input_id, grant_id) DO NOTHING`,
      )
      .run(
        entry.checkpointId,
        entry.projectId,
        entry.conversationId,
        entry.sessionId,
        entry.contextId,
        entry.inputId,
        entry.rootId,
        entry.grantId,
        entry.grantRoot,
        entry.isGitRepo ? 1 : 0,
        entry.preRef,
        entry.preTreeOid,
        entry.createdAt,
        entry.createdAt,
      );
  }

  recordPostTurn(update: {
    inputId: string;
    grantId: string;
    postRef: string | null;
    postTreeOid: string | null;
    filesChanged: number;
    addedLines: number;
    removedLines: number;
    updatedAt: string;
  }) {
    this.db
      .prepare(
        `UPDATE code_turn_checkpoints
         SET post_ref = ?, post_tree_oid = ?, files_changed = ?, added_lines = ?, removed_lines = ?, updated_at = ?
         WHERE input_id = ? AND grant_id = ?`,
      )
      .run(
        update.postRef,
        update.postTreeOid,
        Math.max(0, Math.trunc(update.filesChanged)),
        Math.max(0, Math.trunc(update.addedLines)),
        Math.max(0, Math.trunc(update.removedLines)),
        update.updatedAt,
        update.inputId,
        update.grantId,
      );
  }

  getById(checkpointId: string): CodeTurnCheckpointRow | null {
    const row = this.db
      .prepare("SELECT * FROM code_turn_checkpoints WHERE checkpoint_id = ?")
      .get(checkpointId) as Record<string, unknown> | undefined;
    return row ? decodeCheckpointRow(row) : null;
  }

  listByInput(inputId: string, limit = 16): CodeTurnCheckpointRow[] {
    const capped = Math.max(1, Math.min(50, limit));
    const rows = this.db
      .prepare(
        "SELECT * FROM code_turn_checkpoints WHERE input_id = ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(inputId, capped) as Record<string, unknown>[];
    return rows.map(decodeCheckpointRow);
  }

  listByScope(options: {
    projectId: string;
    conversationId?: string;
    grantId?: string;
    cursor?: string;
    limit?: number;
  }): { items: CodeTurnCheckpointRow[]; hasMore: boolean; nextCursor: string | null } {
    const limit = Math.max(1, Math.min(50, options.limit ?? 20));
    const parsedCursor = parseCursor(options.cursor);
    const clauses: string[] = ["project_id = ?"];
    const args: Array<string | number> = [options.projectId];
    if (options.conversationId) {
      clauses.push("conversation_id = ?");
      args.push(options.conversationId);
    }
    if (options.grantId) {
      clauses.push("grant_id = ?");
      args.push(options.grantId);
    }
    if (parsedCursor) {
      clauses.push("(created_at < ? OR (created_at = ? AND checkpoint_id < ?))");
      args.push(parsedCursor.createdAt, parsedCursor.createdAt, parsedCursor.checkpointId);
    }
    const sql = `SELECT * FROM code_turn_checkpoints WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, checkpoint_id DESC LIMIT ?`;
    args.push(limit + 1);
    const rows = this.db.prepare(sql).all(...args) as Record<string, unknown>[];
    const hasMore = rows.length > limit;
    const sliced = rows.slice(0, limit).map(decodeCheckpointRow);
    const last = sliced.at(-1);
    return {
      items: sliced,
      hasMore,
      nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.checkpointId) : null,
    };
  }

  /**
   * Checks bounded recent turns on the same grant root after `afterCreatedAt` that mutated files
   * from a different input than `targetInputId`.
   */
  listLaterChangesOnGrantRoot(options: {
    grantRoot: string;
    afterCreatedAt: string;
    targetCheckpointId: string;
    excludingInputId: string;
    limit?: number;
  }): CodeTurnCheckpointRow[] {
    const limit = Math.max(1, Math.min(32, options.limit ?? 16));
    const rows = this.db
      .prepare(
        `SELECT * FROM code_turn_checkpoints
         WHERE grant_root = ?
           AND (created_at > ? OR (created_at = ? AND checkpoint_id > ?))
           AND input_id <> ?
           AND files_changed > 0
         ORDER BY created_at DESC, checkpoint_id DESC
         LIMIT ?`,
      )
      .all(
        options.grantRoot,
        options.afterCreatedAt,
        options.afterCreatedAt,
        options.targetCheckpointId,
        options.excludingInputId,
        limit,
      ) as Record<string, unknown>[];
    return rows.map(decodeCheckpointRow);
  }

  insertBackup(backup: CodeRewindBackupRow): CodeRewindBackupRow {
    const existing = this.getBackupByCommandId(backup.commandId);
    if (existing) return existing;
    this.db
      .prepare(
        `INSERT INTO code_rewind_backups(
          backup_id, command_id, project_id, conversation_id, source_session_id, rewound_session_id,
          grant_id, grant_root, backup_ref, backup_tree_oid, target_checkpoint_id, mode, created_at, undone_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        backup.backupId,
        backup.commandId,
        backup.projectId,
        backup.conversationId,
        backup.sourceSessionId,
        backup.rewoundSessionId,
        backup.grantId,
        backup.grantRoot,
        backup.backupRef,
        backup.backupTreeOid,
        backup.targetCheckpointId,
        backup.mode,
        backup.createdAt,
        backup.undoneAt,
      );
    return backup;
  }

  getBackup(backupId: string): CodeRewindBackupRow | null {
    const row = this.db
      .prepare("SELECT * FROM code_rewind_backups WHERE backup_id = ?")
      .get(backupId) as Record<string, unknown> | undefined;
    return row ? decodeBackupRow(row) : null;
  }

  getBackupByCommandId(commandId: string): CodeRewindBackupRow | null {
    const row = this.db
      .prepare("SELECT * FROM code_rewind_backups WHERE command_id = ?")
      .get(commandId) as Record<string, unknown> | undefined;
    return row ? decodeBackupRow(row) : null;
  }

  markBackupUndone(backupId: string, undoneAt: string) {
    this.db
      .prepare("UPDATE code_rewind_backups SET undone_at = ? WHERE backup_id = ? AND undone_at IS NULL")
      .run(undoneAt, backupId);
  }

  pruneOldEntries(options?: {
    grantRoot?: string;
    maxKeepRefs?: number;
    maxAgeDays?: number;
    now?: string;
  }): {
    prunedCheckpoints: CodeTurnCheckpointRow[];
    prunedBackups: CodeRewindBackupRow[];
  } {
    const maxKeepRefs = Math.min(Math.max(Math.trunc(options?.maxKeepRefs ?? 50), 1), 500);
    const maxAgeDays = Math.min(Math.max(Math.trunc(options?.maxAgeDays ?? 14), 1), 365);
    const nowMs = Date.parse(options?.now ?? new Date().toISOString());
    const cutoffIso = new Date(
      (Number.isFinite(nowMs) ? nowMs : Date.now()) - maxAgeDays * 86_400_000,
    ).toISOString();
    const batchCap = 200;

    const cpToDelete = new Map<string, CodeTurnCheckpointRow>();
    const backupToDelete = new Map<string, CodeRewindBackupRow>();

    if (options?.grantRoot) {
      const excessCps = this.db
        .prepare(
          `SELECT * FROM code_turn_checkpoints
           WHERE grant_root = ?
           ORDER BY created_at DESC, checkpoint_id DESC
           LIMIT ? OFFSET ?`,
        )
        .all(options.grantRoot, batchCap, maxKeepRefs) as Record<string, unknown>[];
      for (const row of excessCps) {
        const decoded = decodeCheckpointRow(row);
        cpToDelete.set(decoded.checkpointId, decoded);
      }

      const expiredCps = this.db
        .prepare(
          `SELECT * FROM code_turn_checkpoints
           WHERE grant_root = ? AND created_at < ?
           ORDER BY created_at ASC, checkpoint_id ASC
           LIMIT ?`,
        )
        .all(options.grantRoot, cutoffIso, batchCap) as Record<string, unknown>[];
      for (const row of expiredCps) {
        const decoded = decodeCheckpointRow(row);
        cpToDelete.set(decoded.checkpointId, decoded);
      }

      const excessBackups = this.db
        .prepare(
          `SELECT * FROM code_rewind_backups
           WHERE grant_root = ?
           ORDER BY created_at DESC, backup_id DESC
           LIMIT ? OFFSET ?`,
        )
        .all(options.grantRoot, batchCap, maxKeepRefs) as Record<string, unknown>[];
      for (const row of excessBackups) {
        const decoded = decodeBackupRow(row);
        backupToDelete.set(decoded.backupId, decoded);
      }

      const expiredBackups = this.db
        .prepare(
          `SELECT * FROM code_rewind_backups
           WHERE grant_root = ? AND created_at < ?
           ORDER BY created_at ASC, backup_id ASC
           LIMIT ?`,
        )
        .all(options.grantRoot, cutoffIso, batchCap) as Record<string, unknown>[];
      for (const row of expiredBackups) {
        const decoded = decodeBackupRow(row);
        backupToDelete.set(decoded.backupId, decoded);
      }
    } else {
      const excessCps = this.db
        .prepare(
          `SELECT * FROM code_turn_checkpoints
           ORDER BY created_at DESC, checkpoint_id DESC
           LIMIT ? OFFSET ?`,
        )
        .all(batchCap, maxKeepRefs) as Record<string, unknown>[];
      for (const row of excessCps) {
        const decoded = decodeCheckpointRow(row);
        cpToDelete.set(decoded.checkpointId, decoded);
      }

      const expiredCps = this.db
        .prepare(
          `SELECT * FROM code_turn_checkpoints
           WHERE created_at < ?
           ORDER BY created_at ASC, checkpoint_id ASC
           LIMIT ?`,
        )
        .all(cutoffIso, batchCap) as Record<string, unknown>[];
      for (const row of expiredCps) {
        const decoded = decodeCheckpointRow(row);
        cpToDelete.set(decoded.checkpointId, decoded);
      }

      const excessBackups = this.db
        .prepare(
          `SELECT * FROM code_rewind_backups
           ORDER BY created_at DESC, backup_id DESC
           LIMIT ? OFFSET ?`,
        )
        .all(batchCap, maxKeepRefs) as Record<string, unknown>[];
      for (const row of excessBackups) {
        const decoded = decodeBackupRow(row);
        backupToDelete.set(decoded.backupId, decoded);
      }

      const expiredBackups = this.db
        .prepare(
          `SELECT * FROM code_rewind_backups
           WHERE created_at < ?
           ORDER BY created_at ASC, backup_id ASC
           LIMIT ?`,
        )
        .all(cutoffIso, batchCap) as Record<string, unknown>[];
      for (const row of expiredBackups) {
        const decoded = decodeBackupRow(row);
        backupToDelete.set(decoded.backupId, decoded);
      }
    }

    const prunedCheckpoints = Array.from(cpToDelete.values()).slice(0, batchCap);
    const prunedBackups = Array.from(backupToDelete.values()).slice(0, batchCap);

    if (prunedCheckpoints.length > 0 || prunedBackups.length > 0) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const delCp = this.db.prepare("DELETE FROM code_turn_checkpoints WHERE checkpoint_id = ?");
        for (const cp of prunedCheckpoints) {
          delCp.run(cp.checkpointId);
        }
        const delBackup = this.db.prepare("DELETE FROM code_rewind_backups WHERE backup_id = ?");
        for (const bk of prunedBackups) {
          delBackup.run(bk.backupId);
        }
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }

    return { prunedCheckpoints, prunedBackups };
  }

  explainScopeQuery(projectId: string, conversationId: string): string {
    const rows = this.db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT * FROM code_turn_checkpoints WHERE project_id = ? AND conversation_id = ? ORDER BY created_at DESC, checkpoint_id DESC LIMIT 21",
      )
      .all(projectId, conversationId) as Array<{ detail?: string }>;
    return rows.map((r) => String(r.detail ?? "")).join("\n");
  }
}

function encodeCursor(createdAt: string, checkpointId: string): string {
  return Buffer.from(JSON.stringify({ createdAt, checkpointId }), "utf8").toString("base64url");
}

function parseCursor(cursor?: string): { createdAt: string; checkpointId: string } | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      createdAt?: unknown;
      checkpointId?: unknown;
    };
    if (
      typeof parsed.createdAt === "string" &&
      parsed.createdAt.length > 0 &&
      typeof parsed.checkpointId === "string" &&
      parsed.checkpointId.length > 0
    ) {
      return { createdAt: parsed.createdAt, checkpointId: parsed.checkpointId };
    }
  } catch {
    // Ignore malformed cursor and fall back safely
  }
  return null;
}
