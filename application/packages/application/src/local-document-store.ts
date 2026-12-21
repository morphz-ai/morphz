import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  LocalDocumentMark,
  LocalDocumentMarksCursor,
  LocalDocumentMarksPage,
  LocalDocumentRecord,
  LocalDocumentsListCursor,
  LocalDocumentsPage,
  LocalEntryKind,
  LocalFileKind,
  LocalMarkColor,
} from "../../core/src/local-documents.js";

export type LocalDocumentScope = Readonly<{
  centerId: string;
  principalId: string;
}>;

export type LocalDocumentRowInternal = LocalDocumentRecord & {
  centerId: string;
  principalId: string;
  normalizedPath: string;
  fsIdentityKey: string | null;
  fingerprint: number[] | null;
};

const MAX_HISTORY_HASHES = 16;

function parseFingerprint(raw: unknown): number[] | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.length === 64 &&
      parsed.every((v) => typeof v === "number" && Number.isFinite(v))
    ) {
      return parsed;
    }
  } catch {
    // Ignore malformed legacy fingerprints.
  }
  return null;
}

function decodeDocRow(
  row: Record<string, unknown>,
  tags: string[],
): LocalDocumentRowInternal {
  return {
    localDocId: String(row.local_doc_id),
    centerId: String(row.center_id),
    principalId: String(row.principal_id),
    projectId: String(row.project_id),
    entryKind: String(row.entry_kind) as LocalEntryKind,
    fileKind: String(row.file_kind) as LocalFileKind,
    title: String(row.title),
    lastKnownPath: String(row.last_known_path),
    normalizedPath: String(row.normalized_path),
    fsIdentityKey:
      row.fs_identity_key == null ? null : String(row.fs_identity_key),
    lastSha256: row.last_sha256 == null ? null : String(row.last_sha256),
    fingerprint: parseFingerprint(row.fingerprint_json),
    sizeBytes: Number(row.size_bytes ?? 0),
    mtimeMs: Number(row.mtime_ms ?? 0),
    mimeType: String(row.mime_type),
    inLibrary: Number(row.in_library) === 1,
    starred: Number(row.starred) === 1,
    pinned: Number(row.pinned) === 1,
    archived: Number(row.archived) === 1,
    detached: Number(row.detached) === 1,
    markCount: Number(row.mark_count ?? 0),
    discussionCount: Number(row.discussion_count ?? 0),
    tags,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    lastOpenedAt: String(row.last_opened_at),
  };
}

function toPublicRecord(row: LocalDocumentRowInternal): LocalDocumentRecord {
  return {
    localDocId: row.localDocId,
    projectId: row.projectId,
    entryKind: row.entryKind,
    fileKind: row.fileKind,
    title: row.title,
    lastKnownPath: row.lastKnownPath,
    lastSha256: row.lastSha256,
    sizeBytes: row.sizeBytes,
    mtimeMs: row.mtimeMs,
    mimeType: row.mimeType,
    inLibrary: row.inLibrary,
    starred: row.starred,
    pinned: row.pinned,
    archived: row.archived,
    detached: row.detached,
    markCount: row.markCount,
    discussionCount: row.discussionCount,
    tags: row.tags,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastOpenedAt: row.lastOpenedAt,
  };
}

function decodeMarkRow(row: Record<string, unknown>): LocalDocumentMark {
  return {
    id: String(row.mark_id),
    localDocId: String(row.local_doc_id),
    color: String(row.color) as LocalMarkColor,
    quote: String(row.quote),
    note: String(row.note),
    anchorStart: Number(row.anchor_start),
    anchorEnd: Number(row.anchor_end),
    anchorPrefix: String(row.anchor_prefix),
    anchorSuffix: String(row.anchor_suffix),
    anchorPage: row.anchor_page == null ? null : Number(row.anchor_page),
    baseSha256: row.base_sha256 == null ? null : String(row.base_sha256),
    revision: Number(row.revision),
    deleted: Number(row.deleted) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/**
 * Isolated, bounded, indexed SQLite store for local document identities,
 * highlights/notes, tags, and historical SHA-256 fingerprints.
 * Every table and index is strictly partitioned by `(center_id, principal_id)`.
 */
export class LocalDocumentStore {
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
        // Best effort on POSIX-capable filesystems.
      }
      this.db.exec("PRAGMA journal_mode=WAL;");
    }
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS local_documents (
        local_doc_id TEXT PRIMARY KEY,
        center_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        entry_kind TEXT NOT NULL,
        file_kind TEXT NOT NULL,
        title TEXT NOT NULL,
        last_known_path TEXT NOT NULL,
        normalized_path TEXT NOT NULL,
        fs_identity_key TEXT,
        last_sha256 TEXT,
        fingerprint_json TEXT,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        mtime_ms REAL NOT NULL DEFAULT 0,
        mime_type TEXT NOT NULL,
        in_library INTEGER NOT NULL DEFAULT 0,
        starred INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        detached INTEGER NOT NULL DEFAULT 0,
        mark_count INTEGER NOT NULL DEFAULT 0,
        discussion_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_opened_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_local_docs_fs_id
        ON local_documents (center_id, principal_id, fs_identity_key)
        WHERE fs_identity_key IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_local_docs_norm_path
        ON local_documents (center_id, principal_id, normalized_path);

      CREATE INDEX IF NOT EXISTS idx_local_docs_sha256
        ON local_documents (center_id, principal_id, last_sha256)
        WHERE last_sha256 IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_local_docs_library_keyset
        ON local_documents (center_id, principal_id, in_library, archived, pinned DESC, updated_at DESC, local_doc_id DESC);

      CREATE INDEX IF NOT EXISTS idx_local_docs_recent_keyset
        ON local_documents (center_id, principal_id, last_opened_at DESC, local_doc_id DESC);

      CREATE INDEX IF NOT EXISTS idx_local_docs_detached
        ON local_documents (center_id, principal_id, detached, file_kind, updated_at DESC)
        WHERE detached = 1;

      CREATE TABLE IF NOT EXISTS local_document_hashes (
        center_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        local_doc_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        seen_at TEXT NOT NULL,
        PRIMARY KEY (center_id, principal_id, local_doc_id, sha256),
        FOREIGN KEY (local_doc_id) REFERENCES local_documents (local_doc_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_local_doc_hashes_lookup
        ON local_document_hashes (center_id, principal_id, sha256, seen_at DESC);

      CREATE TABLE IF NOT EXISTS local_document_marks (
        mark_id TEXT PRIMARY KEY,
        center_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        local_doc_id TEXT NOT NULL,
        color TEXT NOT NULL,
        quote TEXT NOT NULL,
        note TEXT NOT NULL,
        anchor_start INTEGER NOT NULL,
        anchor_end INTEGER NOT NULL,
        anchor_prefix TEXT NOT NULL,
        anchor_suffix TEXT NOT NULL,
        anchor_page INTEGER,
        base_sha256 TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        deleted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (local_doc_id) REFERENCES local_documents (local_doc_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_local_doc_marks_keyset
        ON local_document_marks (center_id, principal_id, local_doc_id, deleted, created_at DESC, mark_id DESC);

      CREATE TABLE IF NOT EXISTS local_document_tags (
        center_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        local_doc_id TEXT NOT NULL,
        tag TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (center_id, principal_id, local_doc_id, tag),
        FOREIGN KEY (local_doc_id) REFERENCES local_documents (local_doc_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_local_doc_tags_lookup
        ON local_document_tags (center_id, principal_id, tag, local_doc_id);
    `);
  }

  close(): void {
    this.db.close();
  }

  /** Expose EXPLAIN QUERY PLAN for behavioral query-plan tests. */
  explainQueryPlan(sql: string, params: readonly (string | number | null)[] = []) {
    return this.db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params) as Array<Record<string, unknown>>;
  }

  private getTagsBatch(
    scope: LocalDocumentScope,
    docIds: readonly string[],
  ): Map<string, string[]> {
    const map = new Map<string, string[]>();
    if (!docIds.length) return map;
    const placeholders = docIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT local_doc_id, tag FROM local_document_tags
         WHERE center_id = ? AND principal_id = ? AND local_doc_id IN (${placeholders})
         ORDER BY tag ASC`,
      )
      .all(scope.centerId, scope.principalId, ...docIds) as Array<{
      local_doc_id: string;
      tag: string;
    }>;
    for (const r of rows) {
      const list = map.get(r.local_doc_id);
      if (list) list.push(r.tag);
      else map.set(r.local_doc_id, [r.tag]);
    }
    return map;
  }

  private hydrateRows(
    scope: LocalDocumentScope,
    rows: Array<Record<string, unknown>>,
  ): LocalDocumentRowInternal[] {
    if (!rows.length) return [];
    const ids = rows.map((r) => String(r.local_doc_id));
    const tagsById = this.getTagsBatch(scope, ids);
    return rows.map((r) =>
      decodeDocRow(r, tagsById.get(String(r.local_doc_id)) ?? []),
    );
  }

  findById(
    scope: LocalDocumentScope,
    localDocId: string,
  ): LocalDocumentRowInternal | null {
    const row = this.db
      .prepare(
        `SELECT * FROM local_documents
         WHERE local_doc_id = ? AND center_id = ? AND principal_id = ?`,
      )
      .get(localDocId, scope.centerId, scope.principalId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return this.hydrateRows(scope, [row])[0] ?? null;
  }

  /** L1 lookup by cross-platform OS object identity (dev + ino). */
  findByFsIdentity(
    scope: LocalDocumentScope,
    fsIdentityKey: string,
  ): LocalDocumentRowInternal | null {
    const row = this.db
      .prepare(
        `SELECT * FROM local_documents
         WHERE center_id = ? AND principal_id = ? AND fs_identity_key = ?
         ORDER BY detached ASC, last_opened_at DESC
         LIMIT 1`,
      )
      .get(scope.centerId, scope.principalId, fsIdentityKey) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return this.hydrateRows(scope, [row])[0] ?? null;
  }

  /** L2 lookup by canonical normalized path. */
  findByNormalizedPath(
    scope: LocalDocumentScope,
    normalizedPath: string,
  ): LocalDocumentRowInternal | null {
    const row = this.db
      .prepare(
        `SELECT * FROM local_documents
         WHERE center_id = ? AND principal_id = ? AND normalized_path = ?
         ORDER BY detached ASC, last_opened_at DESC
         LIMIT 1`,
      )
      .get(scope.centerId, scope.principalId, normalizedPath) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return this.hydrateRows(scope, [row])[0] ?? null;
  }

  /** Batch metadata lookup for directory listings (zero N+1). */
  findByNormalizedPaths(
    scope: LocalDocumentScope,
    normalizedPaths: readonly string[],
  ): Map<string, LocalDocumentRowInternal> {
    const map = new Map<string, LocalDocumentRowInternal>();
    if (!normalizedPaths.length) return map;
    const placeholders = normalizedPaths.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT * FROM local_documents
         WHERE center_id = ? AND principal_id = ? AND normalized_path IN (${placeholders})`,
      )
      .all(scope.centerId, scope.principalId, ...normalizedPaths) as Array<
      Record<string, unknown>
    >;
    for (const row of this.hydrateRows(scope, rows)) {
      const existing = map.get(row.normalizedPath);
      if (!existing || (!row.detached && existing.detached)) {
        map.set(row.normalizedPath, row);
      }
    }
    return map;
  }

  /** L3 lookup by current or historical SHA-256 content hash. */
  findBySha256(
    scope: LocalDocumentScope,
    sha256: string,
  ): LocalDocumentRowInternal | null {
    const direct = this.db
      .prepare(
        `SELECT * FROM local_documents
         WHERE center_id = ? AND principal_id = ? AND last_sha256 = ?
         ORDER BY detached DESC, (mark_count + discussion_count) DESC, updated_at DESC
         LIMIT 1`,
      )
      .get(scope.centerId, scope.principalId, sha256) as
      | Record<string, unknown>
      | undefined;
    if (direct) return this.hydrateRows(scope, [direct])[0] ?? null;

    const historic = this.db
      .prepare(
        `SELECT d.* FROM local_document_hashes h
         JOIN local_documents d ON d.local_doc_id = h.local_doc_id
         WHERE h.center_id = ? AND h.principal_id = ? AND h.sha256 = ?
           AND d.center_id = ? AND d.principal_id = ?
         ORDER BY d.detached DESC, (d.mark_count + d.discussion_count) DESC, h.seen_at DESC
         LIMIT 1`,
      )
      .get(
        scope.centerId,
        scope.principalId,
        sha256,
        scope.centerId,
        scope.principalId,
      ) as Record<string, unknown> | undefined;
    if (!historic) return null;
    return this.hydrateRows(scope, [historic])[0] ?? null;
  }

  /** L4 bounded detached candidate pool for structural MinHash matching. */
  listDetachedCandidates(
    scope: LocalDocumentScope,
    fileKind: LocalFileKind,
    limit = 200,
  ): LocalDocumentRowInternal[] {
    const bounded = Math.max(1, Math.min(200, limit));
    const rows = this.db
      .prepare(
        `SELECT * FROM local_documents
         WHERE center_id = ? AND principal_id = ? AND detached = 1
           AND file_kind = ? AND fingerprint_json IS NOT NULL
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(scope.centerId, scope.principalId, fileKind, bounded) as Array<
      Record<string, unknown>
    >;
    return this.hydrateRows(scope, rows);
  }

  recordHashHistory(
    scope: LocalDocumentScope,
    localDocId: string,
    sha256: string,
    seenAt = new Date().toISOString(),
  ): void {
    this.db
      .prepare(
        `INSERT INTO local_document_hashes (center_id, principal_id, local_doc_id, sha256, seen_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (center_id, principal_id, local_doc_id, sha256)
         DO UPDATE SET seen_at = excluded.seen_at`,
      )
      .run(scope.centerId, scope.principalId, localDocId, sha256, seenAt);

    // Keep bounded history per document (newest 16 hashes).
    this.db
      .prepare(
        `DELETE FROM local_document_hashes
         WHERE center_id = ? AND principal_id = ? AND local_doc_id = ?
           AND sha256 NOT IN (
             SELECT sha256 FROM local_document_hashes
             WHERE center_id = ? AND principal_id = ? AND local_doc_id = ?
             ORDER BY seen_at DESC
             LIMIT ?
           )`,
      )
      .run(
        scope.centerId,
        scope.principalId,
        localDocId,
        scope.centerId,
        scope.principalId,
        localDocId,
        MAX_HISTORY_HASHES,
      );
  }

  createDocument(
    scope: LocalDocumentScope,
    input: {
      localDocId?: string;
      projectId: string;
      entryKind: LocalEntryKind;
      fileKind: LocalFileKind;
      title: string;
      lastKnownPath: string;
      normalizedPath: string;
      fsIdentityKey: string | null;
      lastSha256: string | null;
      fingerprint: number[] | null;
      sizeBytes: number;
      mtimeMs: number;
      mimeType: string;
      inLibrary?: boolean;
      now?: string;
    },
  ): LocalDocumentRowInternal {
    const localDocId = input.localDocId ?? randomUUID();
    const now = input.now ?? new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO local_documents (
            local_doc_id, center_id, principal_id, project_id, entry_kind, file_kind,
            title, last_known_path, normalized_path, fs_identity_key, last_sha256,
            fingerprint_json, size_bytes, mtime_ms, mime_type, in_library,
            starred, pinned, archived, detached, mark_count, discussion_count,
            created_at, updated_at, last_opened_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, ?, ?, ?)`,
        )
        .run(
          localDocId,
          scope.centerId,
          scope.principalId,
          input.projectId,
          input.entryKind,
          input.fileKind,
          input.title,
          input.lastKnownPath,
          input.normalizedPath,
          input.fsIdentityKey,
          input.lastSha256,
          input.fingerprint ? JSON.stringify(input.fingerprint) : null,
          input.sizeBytes,
          input.mtimeMs,
          input.mimeType,
          input.inLibrary ? 1 : 0,
          now,
          now,
          now,
        );
      if (input.lastSha256) {
        this.recordHashHistory(scope, localDocId, input.lastSha256, now);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.findById(scope, localDocId)!;
  }

  refreshBinding(
    scope: LocalDocumentScope,
    localDocId: string,
    patch: {
      title?: string;
      fileKind?: LocalFileKind;
      mimeType?: string;
      lastKnownPath: string;
      normalizedPath: string;
      fsIdentityKey: string | null;
      lastSha256: string | null;
      fingerprint: number[] | null;
      sizeBytes: number;
      mtimeMs: number;
      touchOpenedAt?: boolean;
      now?: string;
    },
  ): LocalDocumentRowInternal | null {
    const existing = this.findById(scope, localDocId);
    if (!existing) return null;
    const now = patch.now ?? new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `UPDATE local_documents
           SET title = ?, file_kind = ?, mime_type = ?,
               last_known_path = ?, normalized_path = ?,
               fs_identity_key = ?, last_sha256 = ?, fingerprint_json = ?,
               size_bytes = ?, mtime_ms = ?, detached = 0,
               updated_at = ?, last_opened_at = ?
           WHERE local_doc_id = ? AND center_id = ? AND principal_id = ?`,
        )
        .run(
          patch.title ?? existing.title,
          patch.fileKind ?? existing.fileKind,
          patch.mimeType ?? existing.mimeType,
          patch.lastKnownPath,
          patch.normalizedPath,
          patch.fsIdentityKey,
          patch.lastSha256,
          patch.fingerprint
            ? JSON.stringify(patch.fingerprint)
            : existing.fingerprint
              ? JSON.stringify(existing.fingerprint)
              : null,
          patch.sizeBytes,
          patch.mtimeMs,
          now,
          patch.touchOpenedAt === false ? existing.lastOpenedAt : now,
          localDocId,
          scope.centerId,
          scope.principalId,
        );
      if (patch.lastSha256) {
        this.recordHashHistory(scope, localDocId, patch.lastSha256, now);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.findById(scope, localDocId);
  }

  touchOpened(scope: LocalDocumentScope, localDocId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE local_documents
         SET last_opened_at = ?
         WHERE local_doc_id = ? AND center_id = ? AND principal_id = ?`,
      )
      .run(now, localDocId, scope.centerId, scope.principalId);
  }

  markDetached(
    scope: LocalDocumentScope,
    localDocId: string,
    detached: boolean,
  ): LocalDocumentRowInternal | null {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE local_documents
         SET detached = ?, updated_at = ?
         WHERE local_doc_id = ? AND center_id = ? AND principal_id = ?`,
      )
      .run(detached ? 1 : 0, now, localDocId, scope.centerId, scope.principalId);
    if (res.changes === 0) return null;
    return this.findById(scope, localDocId);
  }

  findMarkById(
    scope: LocalDocumentScope,
    markId: string,
  ): { mark: LocalDocumentMark; localDocId: string } | null {
    const row = this.db
      .prepare(
        `SELECT * FROM local_document_marks
         WHERE mark_id = ? AND center_id = ? AND principal_id = ?`,
      )
      .get(markId, scope.centerId, scope.principalId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const mark = decodeMarkRow(row);
    return { mark, localDocId: mark.localDocId };
  }

  deleteIfEmpty(scope: LocalDocumentScope, localDocId: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM local_documents
         WHERE local_doc_id = ? AND center_id = ? AND principal_id = ?
           AND in_library = 0 AND starred = 0 AND pinned = 0
           AND mark_count = 0 AND discussion_count = 0
           AND NOT EXISTS (
             SELECT 1 FROM local_document_marks m
             WHERE m.local_doc_id = local_documents.local_doc_id
               AND m.center_id = local_documents.center_id
               AND m.principal_id = local_documents.principal_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM local_document_tags t
             WHERE t.local_doc_id = local_documents.local_doc_id
               AND t.center_id = local_documents.center_id
               AND t.principal_id = local_documents.principal_id
           )`,
      )
      .run(localDocId, scope.centerId, scope.principalId);
    return Number(res.changes) > 0;
  }

  updateFlags(
    scope: LocalDocumentScope,
    localDocId: string,
    patch: {
      inLibrary?: boolean;
      starred?: boolean;
      pinned?: boolean;
      archived?: boolean;
      title?: string;
      projectId?: string;
    },
  ): LocalDocumentRecord | null {
    const existing = this.findById(scope, localDocId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const starred = patch.starred ?? existing.starred;
    const pinned = patch.pinned ?? existing.pinned;
    const archived = patch.archived ?? existing.archived;
    // Starring or pinning automatically surfaces the item inside Library.
    const inLibrary =
      patch.inLibrary !== undefined
        ? patch.inLibrary
        : patch.starred === true || patch.pinned === true
          ? true
          : existing.inLibrary;
    this.db
      .prepare(
        `UPDATE local_documents
         SET in_library = ?, starred = ?, pinned = ?, archived = ?,
             title = ?, project_id = ?, updated_at = ?
         WHERE local_doc_id = ? AND center_id = ? AND principal_id = ?`,
      )
      .run(
        inLibrary ? 1 : 0,
        starred ? 1 : 0,
        pinned ? 1 : 0,
        archived ? 1 : 0,
        patch.title ?? existing.title,
        patch.projectId ?? existing.projectId,
        now,
        localDocId,
        scope.centerId,
        scope.principalId,
      );
    const updated = this.findById(scope, localDocId);
    return updated ? toPublicRecord(updated) : null;
  }

  removeFromLibrary(
    scope: LocalDocumentScope,
    localDocId: string,
  ): LocalDocumentRecord | null {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE local_documents
         SET in_library = 0, pinned = 0, starred = 0, updated_at = ?
         WHERE local_doc_id = ? AND center_id = ? AND principal_id = ?`,
      )
      .run(now, localDocId, scope.centerId, scope.principalId);
    if (res.changes === 0) return null;
    const updated = this.findById(scope, localDocId);
    return updated ? toPublicRecord(updated) : null;
  }

  listLibraryPage(
    scope: LocalDocumentScope,
    options: {
      projectId?: string;
      fileKind?: LocalFileKind;
      query?: string;
      starred?: boolean;
      archived?: boolean;
      tag?: string;
      cursor?: LocalDocumentsListCursor;
      limit?: number;
    } = {},
  ): LocalDocumentsPage {
    const limit = Math.max(1, Math.min(100, options.limit ?? 40));
    const archived = options.archived ? 1 : 0;
    const params: Array<string | number> = [
      scope.centerId,
      scope.principalId,
      1,
      archived,
    ];
    let sql = `SELECT d.* FROM local_documents d`;
    if (options.tag) {
      sql += ` JOIN local_document_tags t
        ON t.local_doc_id = d.local_doc_id
        AND t.center_id = d.center_id
        AND t.principal_id = d.principal_id`;
    }
    sql += ` WHERE d.center_id = ? AND d.principal_id = ? AND d.in_library = ? AND d.archived = ?`;
    if (options.tag) {
      sql += ` AND t.tag = ?`;
      params.push(options.tag);
    }
    if (options.projectId) {
      sql += ` AND d.project_id = ?`;
      params.push(options.projectId);
    }
    if (options.fileKind) {
      sql += ` AND d.file_kind = ?`;
      params.push(options.fileKind);
    }
    if (options.starred) {
      sql += ` AND d.starred = 1`;
    }
    if (options.query?.trim()) {
      const pattern = `%${options.query.trim().toLowerCase()}%`;
      sql += ` AND (LOWER(d.title) LIKE ? OR LOWER(d.last_known_path) LIKE ?)`;
      params.push(pattern, pattern);
    }
    if (options.cursor) {
      const pinnedVal = options.cursor.pinned ? 1 : 0;
      sql += ` AND (d.pinned, d.updated_at, d.local_doc_id) < (?, ?, ?)`;
      params.push(
        pinnedVal,
        options.cursor.timestamp,
        options.cursor.localDocId,
      );
    }
    sql += ` ORDER BY d.pinned DESC, d.updated_at DESC, d.local_doc_id DESC LIMIT ?`;
    params.push(limit + 1);
    const rows = this.db.prepare(sql).all(...params) as Array<
      Record<string, unknown>
    >;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const hydrated = this.hydrateRows(scope, pageRows).map(toPublicRecord);
    const last = hydrated.at(-1);
    return {
      documents: hydrated,
      hasMore,
      nextCursor:
        hasMore && last
          ? {
              pinned: last.pinned,
              timestamp: last.updatedAt,
              localDocId: last.localDocId,
            }
          : null,
    };
  }

  listRecentPage(
    scope: LocalDocumentScope,
    options: {
      projectId?: string;
      cursor?: LocalDocumentsListCursor;
      limit?: number;
    } = {},
  ): LocalDocumentsPage {
    const limit = Math.max(1, Math.min(50, options.limit ?? 20));
    const params: Array<string | number> = [scope.centerId, scope.principalId];
    let sql = `SELECT * FROM local_documents
      WHERE center_id = ? AND principal_id = ?`;
    if (options.projectId) {
      sql += ` AND project_id = ?`;
      params.push(options.projectId);
    }
    if (options.cursor) {
      sql += ` AND (last_opened_at, local_doc_id) < (?, ?)`;
      params.push(options.cursor.timestamp, options.cursor.localDocId);
    }
    sql += ` ORDER BY last_opened_at DESC, local_doc_id DESC LIMIT ?`;
    params.push(limit + 1);
    const rows = this.db.prepare(sql).all(...params) as Array<
      Record<string, unknown>
    >;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const hydrated = this.hydrateRows(scope, pageRows).map(toPublicRecord);
    const last = hydrated.at(-1);
    return {
      documents: hydrated,
      hasMore,
      nextCursor:
        hasMore && last
          ? {
              timestamp: last.lastOpenedAt,
              localDocId: last.localDocId,
            }
          : null,
    };
  }

  listTags(scope: LocalDocumentScope, limit = 200): string[] {
    const bounded = Math.max(1, Math.min(500, limit));
    const rows = this.db
      .prepare(
        `SELECT DISTINCT tag FROM local_document_tags
         WHERE center_id = ? AND principal_id = ?
         ORDER BY tag ASC
         LIMIT ?`,
      )
      .all(scope.centerId, scope.principalId, bounded) as Array<{ tag: string }>;
    return rows.map((r) => r.tag);
  }

  setDocumentTags(
    scope: LocalDocumentScope,
    localDocId: string,
    tags: readonly string[],
  ): LocalDocumentRecord | null {
    const existing = this.findById(scope, localDocId);
    if (!existing) return null;
    const normalized = Array.from(
      new Set(tags.map((t) => t.trim()).filter(Boolean)),
    ).slice(0, 32);
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `DELETE FROM local_document_tags
           WHERE center_id = ? AND principal_id = ? AND local_doc_id = ?`,
        )
        .run(scope.centerId, scope.principalId, localDocId);
      const insert = this.db.prepare(
        `INSERT INTO local_document_tags (center_id, principal_id, local_doc_id, tag, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const tag of normalized) {
        insert.run(scope.centerId, scope.principalId, localDocId, tag, now);
      }
      if (normalized.length > 0) {
        this.db
          .prepare(
            `UPDATE local_documents SET in_library = 1, updated_at = ?
             WHERE local_doc_id = ? AND center_id = ? AND principal_id = ?`,
          )
          .run(now, localDocId, scope.centerId, scope.principalId);
      } else {
        this.db
          .prepare(
            `UPDATE local_documents SET updated_at = ?
             WHERE local_doc_id = ? AND center_id = ? AND principal_id = ?`,
          )
          .run(now, localDocId, scope.centerId, scope.principalId);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    const updated = this.findById(scope, localDocId);
    return updated ? toPublicRecord(updated) : null;
  }

  listMarksPage(
    scope: LocalDocumentScope,
    localDocId: string,
    options: {
      includeDeleted?: boolean;
      cursor?: LocalDocumentMarksCursor;
      limit?: number;
    } = {},
  ): LocalDocumentMarksPage {
    const doc = this.findById(scope, localDocId);
    if (!doc) {
      return { marks: [], nextCursor: null, hasMore: false };
    }
    const limit = Math.max(1, Math.min(100, options.limit ?? 50));
    const params: Array<string | number> = [
      scope.centerId,
      scope.principalId,
      localDocId,
    ];
    let sql = `SELECT * FROM local_document_marks
      WHERE center_id = ? AND principal_id = ? AND local_doc_id = ?`;
    if (!options.includeDeleted) {
      sql += ` AND deleted = 0`;
    }
    if (options.cursor) {
      sql += ` AND (created_at < ? OR (created_at = ? AND mark_id < ?))`;
      params.push(
        options.cursor.createdAt,
        options.cursor.createdAt,
        options.cursor.id,
      );
    }
    sql += ` ORDER BY created_at DESC, mark_id DESC LIMIT ?`;
    params.push(limit + 1);
    const rows = this.db.prepare(sql).all(...params) as Array<
      Record<string, unknown>
    >;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const marks = pageRows.map(decodeMarkRow);
    const last = marks.at(-1);
    return {
      marks,
      hasMore,
      nextCursor:
        hasMore && last ? { createdAt: last.createdAt, id: last.id } : null,
    };
  }

  addMark(
    scope: LocalDocumentScope,
    localDocId: string,
    input: {
      id?: string;
      color: LocalMarkColor;
      quote: string;
      note?: string;
      anchorStart: number;
      anchorEnd: number;
      anchorPrefix?: string;
      anchorSuffix?: string;
      anchorPage?: number | null;
      baseSha256?: string | null;
    },
  ): LocalDocumentMark | null {
    const doc = this.findById(scope, localDocId);
    if (!doc) return null;
    const markId = input.id ?? randomUUID();
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO local_document_marks (
            mark_id, center_id, principal_id, local_doc_id, color, quote, note,
            anchor_start, anchor_end, anchor_prefix, anchor_suffix, anchor_page,
            base_sha256, revision, deleted, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
        )
        .run(
          markId,
          scope.centerId,
          scope.principalId,
          localDocId,
          input.color,
          input.quote,
          input.note ?? "",
          input.anchorStart,
          input.anchorEnd,
          (input.anchorPrefix ?? "").slice(0, 80),
          (input.anchorSuffix ?? "").slice(0, 80),
          input.anchorPage ?? null,
          input.baseSha256 ?? doc.lastSha256 ?? null,
          now,
          now,
        );
      this.db
        .prepare(
          `UPDATE local_documents
           SET mark_count = mark_count + 1, in_library = 1, updated_at = ?
           WHERE local_doc_id = ? AND center_id = ? AND principal_id = ?`,
        )
        .run(now, localDocId, scope.centerId, scope.principalId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    const row = this.db
      .prepare(
        `SELECT * FROM local_document_marks
         WHERE mark_id = ? AND center_id = ? AND principal_id = ?`,
      )
      .get(markId, scope.centerId, scope.principalId) as Record<
      string,
      unknown
    >;
    return decodeMarkRow(row);
  }

  updateMark(
    scope: LocalDocumentScope,
    markId: string,
    patch: { color?: LocalMarkColor; note?: string },
  ): LocalDocumentMark | null {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare(
          `SELECT * FROM local_document_marks
           WHERE mark_id = ? AND center_id = ? AND principal_id = ? AND deleted = 0`,
        )
        .get(markId, scope.centerId, scope.principalId) as
        | Record<string, unknown>
        | undefined;
      if (!existing) {
        this.db.exec("ROLLBACK");
        return null;
      }
      this.db
        .prepare(
          `UPDATE local_document_marks
           SET color = ?, note = ?, revision = revision + 1, updated_at = ?
           WHERE mark_id = ? AND center_id = ? AND principal_id = ?`,
        )
        .run(
          patch.color ?? String(existing.color),
          patch.note ?? String(existing.note),
          now,
          markId,
          scope.centerId,
          scope.principalId,
        );
      const updated = this.db
        .prepare(
          `SELECT * FROM local_document_marks
           WHERE mark_id = ? AND center_id = ? AND principal_id = ?`,
        )
        .get(markId, scope.centerId, scope.principalId) as Record<
        string,
        unknown
      >;
      this.db.exec("COMMIT");
      return decodeMarkRow(updated);
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  deleteMark(scope: LocalDocumentScope, markId: string): LocalDocumentMark | null {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare(
          `SELECT * FROM local_document_marks
           WHERE mark_id = ? AND center_id = ? AND principal_id = ? AND deleted = 0`,
        )
        .get(markId, scope.centerId, scope.principalId) as
        | Record<string, unknown>
        | undefined;
      if (!existing) {
        this.db.exec("ROLLBACK");
        return null;
      }
      this.db
        .prepare(
          `UPDATE local_document_marks
           SET deleted = 1, revision = revision + 1, updated_at = ?
           WHERE mark_id = ? AND center_id = ? AND principal_id = ?`,
        )
        .run(now, markId, scope.centerId, scope.principalId);
      this.db
        .prepare(
          `UPDATE local_documents
           SET mark_count = MAX(0, mark_count - 1), updated_at = ?
           WHERE local_doc_id = ? AND center_id = ? AND principal_id = ?`,
        )
        .run(now, String(existing.local_doc_id), scope.centerId, scope.principalId);
      this.db.exec("COMMIT");
      const updated = this.db
        .prepare(
          `SELECT * FROM local_document_marks
           WHERE mark_id = ? AND center_id = ? AND principal_id = ?`,
        )
        .get(markId, scope.centerId, scope.principalId) as Record<
        string,
        unknown
      >;
      return decodeMarkRow(updated);
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  restoreMark(
    scope: LocalDocumentScope,
    markId: string,
  ): LocalDocumentMark | null {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare(
          `SELECT * FROM local_document_marks
           WHERE mark_id = ? AND center_id = ? AND principal_id = ? AND deleted = 1`,
        )
        .get(markId, scope.centerId, scope.principalId) as
        | Record<string, unknown>
        | undefined;
      if (!existing) {
        this.db.exec("ROLLBACK");
        return null;
      }
      this.db
        .prepare(
          `UPDATE local_document_marks
           SET deleted = 0, revision = revision + 1, updated_at = ?
           WHERE mark_id = ? AND center_id = ? AND principal_id = ?`,
        )
        .run(now, markId, scope.centerId, scope.principalId);
      this.db
        .prepare(
          `UPDATE local_documents
           SET mark_count = mark_count + 1, in_library = 1, updated_at = ?
           WHERE local_doc_id = ? AND center_id = ? AND principal_id = ?`,
        )
        .run(now, String(existing.local_doc_id), scope.centerId, scope.principalId);
      this.db.exec("COMMIT");
      const updated = this.db
        .prepare(
          `SELECT * FROM local_document_marks
           WHERE mark_id = ? AND center_id = ? AND principal_id = ?`,
        )
        .get(markId, scope.centerId, scope.principalId) as Record<
        string,
        unknown
      >;
      return decodeMarkRow(updated);
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  bumpDiscussionCount(scope: LocalDocumentScope, localDocId: string): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE local_documents
         SET discussion_count = discussion_count + 1, in_library = 1, updated_at = ?
         WHERE local_doc_id = ? AND center_id = ? AND principal_id = ?`,
      )
      .run(now, localDocId, scope.centerId, scope.principalId);
    return Number(res.changes) > 0;
  }

  toPublic(row: LocalDocumentRowInternal): LocalDocumentRecord {
    return toPublicRecord(row);
  }
}
