import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ParsedBook } from "./parsers.js";

export type ReaderScope = Readonly<{
  tenantId: string;
  principalId: string;
}>;

export type ReaderBookSummary = {
  bookId: string;
  projectId: string | null;
  blobId: string | null;
  title: string;
  author: string;
  language: string;
  edition: string;
  format: string;
  coverDataUrl: string | null;
  pageCount: number;
  sectionCount: number;
  totalChars: number;
  hasTextLayer: boolean;
  archived: boolean;
  versionRef: string;
  createdAt: string;
  updatedAt: string;
  lastReadAt: string;
  progress: ReaderProgress | null;
};

export type ReaderJumpEntry = {
  sectionId: string;
  sectionIndex: number;
  charOffset: number;
  label: string;
  at: string;
};

export type ReaderProgress = {
  sectionId: string;
  sectionIndex: number;
  charOffset: number;
  pageNumber: number | null;
  scrollRatio: number;
  jumpHistory: ReaderJumpEntry[];
  updatedAt: string;
};

export type ReaderTocItem = {
  tocIndex: number;
  title: string;
  level: number;
  sectionId: string;
  anchor: string | null;
  pageNumber: number | null;
};

export type ReaderSectionMeta = {
  sectionIndex: number;
  sectionId: string;
  parentSectionId: string | null;
  level: number;
  title: string;
  pageNumber: number | null;
  charCount: number;
};

export type ReaderMark = {
  markId: string;
  bookId: string;
  sectionId: string;
  sectionIndex: number;
  kind: "highlight" | "note" | "bookmark" | "agent_note";
  color: string;
  startOffset: number;
  endOffset: number;
  quote: string;
  note: string;
  createdBy: "human" | "agent";
  createdAt: string;
  updatedAt: string;
};

export type ReaderSearchMatch = {
  bookId: string;
  bookTitle: string;
  versionRef: string;
  sectionId: string;
  sectionIndex: number;
  sectionTitle: string;
  charOffset: number;
  snippet: string;
  score: number;
};

const READER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS reader_books (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  project_id TEXT,
  blob_id TEXT,
  file_sha256 TEXT,
  file_name TEXT,
  title TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL DEFAULT '',
  edition TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL,
  cover_data_url TEXT,
  page_count INTEGER NOT NULL DEFAULT 0,
  section_count INTEGER NOT NULL DEFAULT 0,
  total_chars INTEGER NOT NULL DEFAULT 0,
  has_text_layer INTEGER NOT NULL DEFAULT 1,
  archived INTEGER NOT NULL DEFAULT 0,
  version_ref TEXT NOT NULL DEFAULT '1',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_read_at TEXT NOT NULL,
  deleted_at TEXT,
  PRIMARY KEY (tenant_id, principal_id, book_id)
);

CREATE INDEX IF NOT EXISTS idx_reader_books_cursor
  ON reader_books (tenant_id, principal_id, deleted_at, archived, last_read_at DESC, book_id DESC);

CREATE TABLE IF NOT EXISTS reader_sections (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  section_index INTEGER NOT NULL,
  section_id TEXT NOT NULL,
  parent_section_id TEXT,
  level INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  page_number INTEGER,
  html TEXT NOT NULL,
  plain_text TEXT NOT NULL,
  char_count INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, principal_id, book_id, section_index),
  FOREIGN KEY (tenant_id, principal_id, book_id)
    REFERENCES reader_books(tenant_id, principal_id, book_id)
    ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_reader_sections_id
  ON reader_sections (tenant_id, principal_id, book_id, section_id);

CREATE VIRTUAL TABLE IF NOT EXISTS reader_sections_fts
  USING fts5(title, plain_text, tokenize='trigram');

CREATE TABLE IF NOT EXISTS reader_sections_fts_map (
  rowid INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  section_index INTEGER NOT NULL,
  section_id TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reader_fts_map_book
  ON reader_sections_fts_map (tenant_id, principal_id, book_id);

CREATE TABLE IF NOT EXISTS reader_toc_nodes (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  toc_index INTEGER NOT NULL,
  title TEXT NOT NULL,
  level INTEGER NOT NULL DEFAULT 1,
  section_id TEXT NOT NULL,
  anchor TEXT,
  page_number INTEGER,
  PRIMARY KEY (tenant_id, principal_id, book_id, toc_index),
  FOREIGN KEY (tenant_id, principal_id, book_id)
    REFERENCES reader_books(tenant_id, principal_id, book_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS reader_progress (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  section_id TEXT NOT NULL,
  section_index INTEGER NOT NULL,
  char_offset INTEGER NOT NULL DEFAULT 0,
  page_number INTEGER,
  scroll_ratio REAL NOT NULL DEFAULT 0,
  jump_history_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, principal_id, book_id),
  FOREIGN KEY (tenant_id, principal_id, book_id)
    REFERENCES reader_books(tenant_id, principal_id, book_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS reader_marks (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  mark_id TEXT NOT NULL,
  section_id TEXT NOT NULL,
  section_index INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('highlight', 'note', 'bookmark', 'agent_note')),
  color TEXT NOT NULL DEFAULT 'amber',
  start_offset INTEGER NOT NULL DEFAULT 0,
  end_offset INTEGER NOT NULL DEFAULT 0,
  quote TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL CHECK(created_by IN ('human', 'agent')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  PRIMARY KEY (tenant_id, principal_id, mark_id),
  FOREIGN KEY (tenant_id, principal_id, book_id)
    REFERENCES reader_books(tenant_id, principal_id, book_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_reader_marks_cursor
  ON reader_marks (tenant_id, principal_id, book_id, deleted_at, created_at DESC, mark_id DESC);

CREATE INDEX IF NOT EXISTS idx_reader_marks_section
  ON reader_marks (tenant_id, principal_id, book_id, section_id, deleted_at, start_offset);

CREATE TABLE IF NOT EXISTS reader_legacy_migrations (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  legacy_book_id TEXT NOT NULL,
  migrated_book_id TEXT NOT NULL,
  migrated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, principal_id, legacy_book_id)
);
`;

const LIST_COVER_MAX_CHARS = 16_000;
const SECTION_HTML_COMBINED_MAX_BYTES = 175_000;
const SECTION_PLAIN_SLICE_MAX_BYTES = 140_000;

function escapeHtmlText(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function buildFallbackParagraphHtml(plainText: string): string {
  const blocks = plainText
    .split(/\r?\n\s*\r?\n|\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (blocks.length === 0) return "";
  return blocks.map((line) => `<p>${escapeHtmlText(line)}</p>`).join("\n");
}

function mapLegacyFormat(format: string): string {
  if (format === "text" || format === "doc" || format === "rtf") return "txt";
  return format;
}

function mapLegacyMarkColor(color: string): string {
  switch (color) {
    case "yellow":
      return "amber";
    case "green":
      return "sage";
    case "blue":
      return "cyan";
    case "pink":
      return "rose";
    default:
      return "amber";
  }
}

function clampToUtf8Bytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  let lo = 0;
  let hi = input.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(input.slice(0, mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let end = lo;
  // Avoid splitting a UTF-16 surrogate pair.
  if (end > 0) {
    const code = input.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return input.slice(0, Math.max(0, end));
}

function buildSnippet(text: string, needle: string, fallbackOffset = 0): {
  charOffset: number;
  snippet: string;
} {
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  let idx = lowerNeedle ? lowerText.indexOf(lowerNeedle) : -1;
  if (idx < 0) idx = Math.max(0, Math.min(fallbackOffset, text.length));
  const start = Math.max(0, idx - 60);
  const end = Math.min(text.length, idx + Math.max(needle.length, 1) + 60);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return {
    charOffset: idx,
    snippet: `${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`,
  };
}

function escapeFts5Phrase(raw: string): string {
  return `"${raw.replaceAll('"', '""')}"`;
}

function parseJumpHistory(raw: string | null | undefined): ReaderJumpEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed.slice(0, 50) as ReaderJumpEntry[]) : [];
  } catch {
    return [];
  }
}

export class ReaderSdkStore {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(READER_SCHEMA_SQL);
  }

  private mapProgress(row: Record<string, unknown> | undefined): ReaderProgress | null {
    if (!row) return null;
    return {
      sectionId: String(row.section_id),
      sectionIndex: Number(row.section_index),
      charOffset: Number(row.char_offset),
      pageNumber: row.page_number === null || row.page_number === undefined ? null : Number(row.page_number),
      scrollRatio: Number(row.scroll_ratio),
      jumpHistory: parseJumpHistory(row.jump_history_json ? String(row.jump_history_json) : null),
      updatedAt: String(row.updated_at),
    };
  }

  private mapBook(
    row: Record<string, unknown>,
    progress: ReaderProgress | null,
  ): ReaderBookSummary {
    return {
      bookId: String(row.book_id),
      projectId: row.project_id === null ? null : String(row.project_id),
      blobId: row.blob_id === null ? null : String(row.blob_id),
      title: String(row.title),
      author: String(row.author),
      language: String(row.language),
      edition: String(row.edition),
      format: String(row.format),
      coverDataUrl: row.cover_data_url === null ? null : String(row.cover_data_url),
      pageCount: Number(row.page_count),
      sectionCount: Number(row.section_count),
      totalChars: Number(row.total_chars),
      hasTextLayer: Number(row.has_text_layer) === 1,
      archived: Number(row.archived) === 1,
      versionRef: String(row.version_ref),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      lastReadAt: String(row.last_read_at),
      progress,
    };
  }

  private mapMark(row: Record<string, unknown>): ReaderMark {
    return {
      markId: String(row.mark_id),
      bookId: String(row.book_id),
      sectionId: String(row.section_id),
      sectionIndex: Number(row.section_index),
      kind: String(row.kind) as ReaderMark["kind"],
      color: String(row.color),
      startOffset: Number(row.start_offset),
      endOffset: Number(row.end_offset),
      quote: String(row.quote),
      note: String(row.note),
      createdBy: String(row.created_by) as ReaderMark["createdBy"],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  importBook(
    scope: ReaderScope,
    input: {
      bookId?: string;
      projectId: string | null;
      blobId: string | null;
      fileName: string;
      fileSha256: string;
      parsed: ParsedBook;
    },
  ): ReaderBookSummary {
    const now = new Date().toISOString();
    const bookId =
      input.bookId ??
      `book_${createHash("sha256")
        .update(`${scope.tenantId}:${scope.principalId}:${input.fileSha256}:${randomUUID()}`)
        .digest("hex")
        .slice(0, 24)}`;
    const insertBook = this.db.prepare(
      `INSERT INTO reader_books (
        tenant_id, principal_id, book_id, project_id, blob_id, file_sha256, file_name,
        title, author, language, edition, format, cover_data_url,
        page_count, section_count, total_chars, has_text_layer,
        archived, version_ref, created_at, updated_at, last_read_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '1', ?, ?, ?, NULL)`,
    );
    const insertSection = this.db.prepare(
      `INSERT INTO reader_sections (
        tenant_id, principal_id, book_id, section_index, section_id,
        parent_section_id, level, title, page_number, html, plain_text, char_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertFts = this.db.prepare(
      `INSERT INTO reader_sections_fts (title, plain_text) VALUES (?, ?)`,
    );
    const insertFtsMap = this.db.prepare(
      `INSERT INTO reader_sections_fts_map (rowid, tenant_id, principal_id, book_id, section_index, section_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertToc = this.db.prepare(
      `INSERT INTO reader_toc_nodes (
        tenant_id, principal_id, book_id, toc_index, title, level, section_id, anchor, page_number
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertProgress = this.db.prepare(
      `INSERT INTO reader_progress (
        tenant_id, principal_id, book_id, section_id, section_index, char_offset, page_number, scroll_ratio, jump_history_json, updated_at
      ) VALUES (?, ?, ?, ?, 0, 0, ?, 0, '[]', ?)`,
    );

    this.db.exec("BEGIN");
    try {
      insertBook.run(
        scope.tenantId,
        scope.principalId,
        bookId,
        input.projectId,
        input.blobId,
        input.fileSha256,
        input.fileName,
        input.parsed.title,
        input.parsed.author,
        input.parsed.language,
        input.parsed.edition,
        input.parsed.format,
        input.parsed.coverDataUrl ?? null,
        input.parsed.pageCount,
        input.parsed.sections.length,
        input.parsed.totalChars,
        input.parsed.hasTextLayer ? 1 : 0,
        now,
        now,
        now,
      );
      for (let i = 0; i < input.parsed.sections.length; i++) {
        const sec = input.parsed.sections[i]!;
        insertSection.run(
          scope.tenantId,
          scope.principalId,
          bookId,
          i,
          sec.sectionId,
          sec.parentSectionId ?? null,
          sec.level,
          sec.title,
          sec.pageNumber ?? null,
          sec.html,
          sec.plainText,
          sec.charCount,
        );
        const ftsRes = insertFts.run(sec.title, sec.plainText) as {
          lastInsertRowid: number | bigint;
        };
        insertFtsMap.run(
          Number(ftsRes.lastInsertRowid),
          scope.tenantId,
          scope.principalId,
          bookId,
          i,
          sec.sectionId,
        );
      }
      for (let i = 0; i < input.parsed.toc.length; i++) {
        const node = input.parsed.toc[i]!;
        insertToc.run(
          scope.tenantId,
          scope.principalId,
          bookId,
          i,
          node.title,
          node.level,
          node.sectionId,
          node.anchor ?? null,
          node.pageNumber ?? null,
        );
      }
      const first = input.parsed.sections[0];
      if (first) {
        insertProgress.run(
          scope.tenantId,
          scope.principalId,
          bookId,
          first.sectionId,
          first.pageNumber ?? null,
          now,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return this.getBook(scope, bookId)!;
  }

  getBook(scope: ReaderScope, bookId: string): ReaderBookSummary | null {
    const row = this.db
      .prepare(
        `SELECT * FROM reader_books
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND deleted_at IS NULL`,
      )
      .get(scope.tenantId, scope.principalId, bookId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const progressRow = this.db
      .prepare(
        `SELECT * FROM reader_progress
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ?`,
      )
      .get(scope.tenantId, scope.principalId, bookId) as
      | Record<string, unknown>
      | undefined;
    return this.mapBook(row, this.mapProgress(progressRow));
  }

  listBooks(
    scope: ReaderScope,
    options?: {
      archived?: boolean;
      afterLastReadAt?: string;
      afterBookId?: string;
      limit?: number;
    },
  ): { books: ReaderBookSummary[]; nextCursor: { lastReadAt: string; bookId: string } | null } {
    const limit = Math.max(1, Math.min(50, options?.limit ?? 20));
    const archivedVal = options?.archived ? 1 : 0;
    const hasCursor =
      Boolean(options?.afterLastReadAt) && Boolean(options?.afterBookId);
    const rows = (
      hasCursor
        ? this.db
            .prepare(
              `SELECT * FROM reader_books
               WHERE tenant_id = ? AND principal_id = ? AND deleted_at IS NULL AND archived = ?
                 AND (last_read_at < ? OR (last_read_at = ? AND book_id < ?))
               ORDER BY last_read_at DESC, book_id DESC
               LIMIT ?`,
            )
            .all(
              scope.tenantId,
              scope.principalId,
              archivedVal,
              options!.afterLastReadAt!,
              options!.afterLastReadAt!,
              options!.afterBookId!,
              limit + 1,
            )
        : this.db
            .prepare(
              `SELECT * FROM reader_books
               WHERE tenant_id = ? AND principal_id = ? AND deleted_at IS NULL AND archived = ?
               ORDER BY last_read_at DESC, book_id DESC
               LIMIT ?`,
            )
            .all(scope.tenantId, scope.principalId, archivedVal, limit + 1)
    ) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const progressStmt = this.db.prepare(
      `SELECT * FROM reader_progress WHERE tenant_id = ? AND principal_id = ? AND book_id = ?`,
    );
    const books = pageRows.map((row) => {
      const book = this.mapBook(
        row,
        this.mapProgress(
          progressStmt.get(
            scope.tenantId,
            scope.principalId,
            String(row.book_id),
          ) as Record<string, unknown> | undefined,
        ),
      );
      // Keep books.list comfortably under the 256 KiB SDK wire ceiling.
      if (book.coverDataUrl && book.coverDataUrl.length > LIST_COVER_MAX_CHARS) {
        book.coverDataUrl = null;
      }
      return book;
    });
    const last = pageRows.at(-1);
    return {
      books,
      nextCursor:
        hasMore && last
          ? { lastReadAt: String(last.last_read_at), bookId: String(last.book_id) }
          : null,
    };
  }

  listToc(
    scope: ReaderScope,
    bookId: string,
    options?: { afterTocIndex?: number; limit?: number },
  ): { items: ReaderTocItem[]; nextCursor: number | null; total: number } {
    const limit = Math.max(1, Math.min(200, options?.limit ?? 100));
    const after = options?.afterTocIndex ?? -1;
    const totalRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM reader_toc_nodes
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ?`,
      )
      .get(scope.tenantId, scope.principalId, bookId) as { cnt: number };
    const rows = this.db
      .prepare(
        `SELECT toc_index, title, level, section_id, anchor, page_number
         FROM reader_toc_nodes
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND toc_index > ?
         ORDER BY toc_index ASC
         LIMIT ?`,
      )
      .all(scope.tenantId, scope.principalId, bookId, after, limit + 1) as Array<
      Record<string, unknown>
    >;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items: ReaderTocItem[] = pageRows.map((r) => ({
      tocIndex: Number(r.toc_index),
      title: String(r.title),
      level: Number(r.level),
      sectionId: String(r.section_id),
      anchor: r.anchor === null ? null : String(r.anchor),
      pageNumber: r.page_number === null ? null : Number(r.page_number),
    }));
    const last = items.at(-1);
    return {
      items,
      nextCursor: hasMore && last ? last.tocIndex : null,
      total: Number(totalRow.cnt),
    };
  }

  listSectionsMeta(
    scope: ReaderScope,
    bookId: string,
    options?: { afterSectionIndex?: number; limit?: number },
  ): { items: ReaderSectionMeta[]; nextCursor: number | null; total: number } {
    const limit = Math.max(1, Math.min(200, options?.limit ?? 100));
    const after = options?.afterSectionIndex ?? -1;
    const totalRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM reader_sections
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ?`,
      )
      .get(scope.tenantId, scope.principalId, bookId) as { cnt: number };
    const rows = this.db
      .prepare(
        `SELECT section_index, section_id, parent_section_id, level, title, page_number, char_count
         FROM reader_sections
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND section_index > ?
         ORDER BY section_index ASC
         LIMIT ?`,
      )
      .all(scope.tenantId, scope.principalId, bookId, after, limit + 1) as Array<
      Record<string, unknown>
    >;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items: ReaderSectionMeta[] = pageRows.map((r) => ({
      sectionIndex: Number(r.section_index),
      sectionId: String(r.section_id),
      parentSectionId: r.parent_section_id === null ? null : String(r.parent_section_id),
      level: Number(r.level),
      title: String(r.title),
      pageNumber: r.page_number === null ? null : Number(r.page_number),
      charCount: Number(r.char_count),
    }));
    const last = items.at(-1);
    return {
      items,
      nextCursor: hasMore && last ? last.sectionIndex : null,
      total: Number(totalRow.cnt),
    };
  }

  readSection(
    scope: ReaderScope,
    input: {
      bookId: string;
      sectionId?: string;
      sectionIndex?: number;
      offset?: number;
      limit?: number;
    },
  ) {
    const book = this.getBook(scope, input.bookId);
    if (!book) return null;
    const hasExplicitIndex =
      typeof input.sectionIndex === "number" &&
      Number.isInteger(input.sectionIndex) &&
      input.sectionIndex >= 0;
    const targetSectionId =
      input.sectionId ??
      (hasExplicitIndex ? undefined : (book.progress?.sectionId ?? undefined));
    const row = (
      targetSectionId
        ? this.db
            .prepare(
              `SELECT * FROM reader_sections
               WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND section_id = ?`,
            )
            .get(scope.tenantId, scope.principalId, input.bookId, targetSectionId)
        : hasExplicitIndex
          ? this.db
              .prepare(
                `SELECT * FROM reader_sections
                 WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND section_index = ?`,
              )
              .get(scope.tenantId, scope.principalId, input.bookId, input.sectionIndex!)
          : this.db
              .prepare(
                `SELECT * FROM reader_sections
                 WHERE tenant_id = ? AND principal_id = ? AND book_id = ?
                 ORDER BY section_index ASC LIMIT 1`,
              )
              .get(scope.tenantId, scope.principalId, input.bookId)
    ) as Record<string, unknown> | undefined;
    if (!row) return null;
    const sectionIndex = Number(row.section_index);
    const plainText = String(row.plain_text);
    const rawHtml = String(row.html);
    const offset = Math.max(0, Math.min(input.offset ?? 0, plainText.length));
    const maxChars = Math.max(1, Math.min(120_000, input.limit ?? 120_000));
    let slice = clampToUtf8Bytes(
      plainText.slice(offset, offset + maxChars),
      SECTION_PLAIN_SLICE_MAX_BYTES,
    );
    let nextOffset =
      offset + slice.length < plainText.length ? offset + slice.length : null;
    const includeHtml =
      offset === 0 &&
      nextOffset === null &&
      rawHtml.length > 0 &&
      Buffer.byteLength(rawHtml, "utf8") + Buffer.byteLength(slice, "utf8") <=
        SECTION_HTML_COMBINED_MAX_BYTES;
    const html = includeHtml ? rawHtml : "";
    if (!includeHtml && nextOffset === null && slice.length === 0 && plainText.length > 0) {
      // Defensive fallback if maxChars was tiny or multibyte boundary hit zero.
      slice = plainText.slice(offset, offset + 1);
      nextOffset =
        offset + slice.length < plainText.length ? offset + slice.length : null;
    }
    const prevRow = this.db
      .prepare(
        `SELECT section_id, title FROM reader_sections
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND section_index = ?`,
      )
      .get(scope.tenantId, scope.principalId, input.bookId, sectionIndex - 1) as
      | { section_id: string; title: string }
      | undefined;
    const nextRow = this.db
      .prepare(
        `SELECT section_id, title FROM reader_sections
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND section_index = ?`,
      )
      .get(scope.tenantId, scope.principalId, input.bookId, sectionIndex + 1) as
      | { section_id: string; title: string }
      | undefined;
    const markRows = this.db
      .prepare(
        `SELECT * FROM reader_marks
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND section_id = ? AND deleted_at IS NULL
         ORDER BY start_offset ASC, created_at ASC
         LIMIT 200`,
      )
      .all(
        scope.tenantId,
        scope.principalId,
        input.bookId,
        String(row.section_id),
      ) as Array<Record<string, unknown>>;
    return {
      bookId: input.bookId,
      sectionIndex,
      sectionId: String(row.section_id),
      title: String(row.title),
      level: Number(row.level),
      pageNumber: row.page_number === null ? null : Number(row.page_number),
      html,
      plainText: slice,
      totalChars: plainText.length,
      offset,
      nextOffset,
      prevSection: prevRow
        ? { sectionId: prevRow.section_id, title: prevRow.title }
        : null,
      nextSection: nextRow
        ? { sectionId: nextRow.section_id, title: nextRow.title }
        : null,
      marks: markRows.map((m) => this.mapMark(m)),
    };
  }

  saveProgress(
    scope: ReaderScope,
    input: {
      bookId: string;
      sectionId: string;
      charOffset: number;
      pageNumber?: number | null;
      scrollRatio?: number;
      pushJump?: ReaderJumpEntry;
    },
  ): ReaderProgress | null {
    const book = this.getBook(scope, input.bookId);
    if (!book) return null;
    const secRow = this.db
      .prepare(
        `SELECT section_index, page_number FROM reader_sections
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND section_id = ?`,
      )
      .get(scope.tenantId, scope.principalId, input.bookId, input.sectionId) as
      | { section_index: number; page_number: number | null }
      | undefined;
    if (!secRow) return null;
    const now = new Date().toISOString();
    const existingHistory = book.progress?.jumpHistory ?? [];
    const jumpHistory = input.pushJump
      ? [input.pushJump, ...existingHistory].slice(0, 50)
      : existingHistory;
    const pageNumber =
      input.pageNumber !== undefined ? input.pageNumber : secRow.page_number;
    const scrollRatio = Math.max(0, Math.min(1, input.scrollRatio ?? 0));
    this.db
      .prepare(
        `INSERT INTO reader_progress (
          tenant_id, principal_id, book_id, section_id, section_index,
          char_offset, page_number, scroll_ratio, jump_history_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant_id, principal_id, book_id) DO UPDATE SET
          section_id = excluded.section_id,
          section_index = excluded.section_index,
          char_offset = excluded.char_offset,
          page_number = excluded.page_number,
          scroll_ratio = excluded.scroll_ratio,
          jump_history_json = excluded.jump_history_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        scope.tenantId,
        scope.principalId,
        input.bookId,
        input.sectionId,
        Number(secRow.section_index),
        Math.max(0, Math.floor(input.charOffset)),
        pageNumber ?? null,
        scrollRatio,
        JSON.stringify(jumpHistory),
        now,
      );
    this.db
      .prepare(
        `UPDATE reader_books SET last_read_at = ?, updated_at = ?
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ?`,
      )
      .run(now, now, scope.tenantId, scope.principalId, input.bookId);
    return {
      sectionId: input.sectionId,
      sectionIndex: Number(secRow.section_index),
      charOffset: Math.max(0, Math.floor(input.charOffset)),
      pageNumber: pageNumber ?? null,
      scrollRatio,
      jumpHistory,
      updatedAt: now,
    };
  }

  search(
    scope: ReaderScope,
    input: {
      query: string;
      bookId?: string;
      projectId?: string;
      includeArchived?: boolean;
      afterBookId?: string;
      afterSectionIndex?: number;
      limit?: number;
    },
  ): {
    matches: ReaderSearchMatch[];
    nextCursor: { bookId: string; sectionIndex: number } | null;
  } {
    const query = input.query.trim();
    if (!query) return { matches: [], nextCursor: null };
    const limit = Math.max(1, Math.min(50, input.limit ?? 20));
    const hasCursor =
      Boolean(input.afterBookId) && input.afterSectionIndex !== undefined;
    const charLen = Array.from(query).length;

    let rows: Array<Record<string, unknown>> = [];
    if (charLen >= 3) {
      const ftsQuery = escapeFts5Phrase(query);
      const clauses = [
        "m.tenant_id = ?",
        "m.principal_id = ?",
        "b.deleted_at IS NULL",
      ];
      const params: Array<string | number> = [scope.tenantId, scope.principalId];
      if (!input.includeArchived) {
        clauses.push("b.archived = 0");
      }
      if (input.bookId) {
        clauses.push("m.book_id = ?");
        params.push(input.bookId);
      }
      if (input.projectId) {
        clauses.push("b.project_id = ?");
        params.push(input.projectId);
      }
      if (hasCursor) {
        clauses.push(
          "(m.book_id > ? OR (m.book_id = ? AND m.section_index > ?))",
        );
        params.push(
          input.afterBookId!,
          input.afterBookId!,
          input.afterSectionIndex!,
        );
      }
      rows = this.db
        .prepare(
          `SELECT m.book_id, m.section_index, m.section_id, b.title AS book_title,
                  b.version_ref, s.title AS section_title, s.plain_text,
                  bm25(reader_sections_fts) AS rank
           FROM reader_sections_fts
           JOIN reader_sections_fts_map m ON m.rowid = reader_sections_fts.rowid
           JOIN reader_books b
             ON b.tenant_id = m.tenant_id AND b.principal_id = m.principal_id AND b.book_id = m.book_id
           JOIN reader_sections s
             ON s.tenant_id = m.tenant_id AND s.principal_id = m.principal_id AND s.book_id = m.book_id AND s.section_index = m.section_index
           WHERE reader_sections_fts MATCH ? AND ${clauses.join(" AND ")}
           ORDER BY m.book_id ASC, m.section_index ASC
           LIMIT ?`,
        )
        .all(ftsQuery, ...params, limit + 1) as Array<Record<string, unknown>>;
    }
    if (charLen < 3 || (rows.length === 0 && this.hasPendingFtsBackfill())) {
      // Bounded INSTR scan for 1-2 character CJK queries or while legacy FTS5 backfill is still running.
      const clauses = [
        "s.tenant_id = ?",
        "s.principal_id = ?",
        "b.deleted_at IS NULL",
        "(INSTR(LOWER(s.plain_text), LOWER(?)) > 0 OR INSTR(LOWER(s.title), LOWER(?)) > 0)",
      ];
      const params: Array<string | number> = [
        scope.tenantId,
        scope.principalId,
        query,
        query,
      ];
      if (!input.includeArchived) {
        clauses.push("b.archived = 0");
      }
      if (input.bookId) {
        clauses.push("s.book_id = ?");
        params.push(input.bookId);
      }
      if (input.projectId) {
        clauses.push("b.project_id = ?");
        params.push(input.projectId);
      }
      if (hasCursor) {
        clauses.push(
          "(s.book_id > ? OR (s.book_id = ? AND s.section_index > ?))",
        );
        params.push(
          input.afterBookId!,
          input.afterBookId!,
          input.afterSectionIndex!,
        );
      }
      rows = this.db
        .prepare(
          `SELECT s.book_id, s.section_index, s.section_id, b.title AS book_title,
                  b.version_ref, s.title AS section_title, s.plain_text, 1.0 AS rank
           FROM reader_sections s
           JOIN reader_books b
             ON b.tenant_id = s.tenant_id AND b.principal_id = s.principal_id AND b.book_id = s.book_id
           WHERE ${clauses.join(" AND ")}
           ORDER BY s.book_id ASC, s.section_index ASC
           LIMIT ?`,
        )
        .all(...params, limit + 1) as Array<Record<string, unknown>>;
    }

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const matches: ReaderSearchMatch[] = pageRows.map((row) => {
      const text = String(row.plain_text);
      const { charOffset, snippet } = buildSnippet(text, query);
      const rawRank = Number(row.rank);
      return {
        bookId: String(row.book_id),
        bookTitle: String(row.book_title),
        versionRef: String(row.version_ref),
        sectionId: String(row.section_id),
        sectionIndex: Number(row.section_index),
        sectionTitle: String(row.section_title),
        charOffset,
        snippet,
        score: Number.isFinite(rawRank) ? Math.max(0.01, Math.abs(rawRank)) : 1,
      };
    });
    const last = matches.at(-1);
    return {
      matches,
      nextCursor:
        hasMore && last
          ? { bookId: last.bookId, sectionIndex: last.sectionIndex }
          : null,
    };
  }

  listMarks(
    scope: ReaderScope,
    bookId: string,
    options?: {
      afterCreatedAt?: string;
      afterMarkId?: string;
      limit?: number;
    },
  ): { marks: ReaderMark[]; nextCursor: { createdAt: string; markId: string } | null } {
    const limit = Math.max(1, Math.min(100, options?.limit ?? 50));
    const hasCursor =
      Boolean(options?.afterCreatedAt) && Boolean(options?.afterMarkId);
    const rows = (
      hasCursor
        ? this.db
            .prepare(
              `SELECT * FROM reader_marks
               WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND deleted_at IS NULL
                 AND (created_at < ? OR (created_at = ? AND mark_id < ?))
               ORDER BY created_at DESC, mark_id DESC
               LIMIT ?`,
            )
            .all(
              scope.tenantId,
              scope.principalId,
              bookId,
              options!.afterCreatedAt!,
              options!.afterCreatedAt!,
              options!.afterMarkId!,
              limit + 1,
            )
        : this.db
            .prepare(
              `SELECT * FROM reader_marks
               WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND deleted_at IS NULL
               ORDER BY created_at DESC, mark_id DESC
               LIMIT ?`,
            )
            .all(scope.tenantId, scope.principalId, bookId, limit + 1)
    ) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const marks = pageRows.map((r) => this.mapMark(r));
    const last = marks.at(-1);
    return {
      marks,
      nextCursor:
        hasMore && last
          ? { createdAt: last.createdAt, markId: last.markId }
          : null,
    };
  }

  createMark(
    scope: ReaderScope,
    input: {
      bookId: string;
      sectionId: string;
      kind: ReaderMark["kind"];
      color?: string;
      startOffset: number;
      endOffset: number;
      quote: string;
      note?: string;
      createdBy: "human" | "agent";
    },
  ): ReaderMark | null {
    const secRow = this.db
      .prepare(
        `SELECT section_index FROM reader_sections
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND section_id = ?`,
      )
      .get(scope.tenantId, scope.principalId, input.bookId, input.sectionId) as
      | { section_index: number }
      | undefined;
    if (!secRow) return null;
    const now = new Date().toISOString();
    const markId = `mark_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
    this.db
      .prepare(
        `INSERT INTO reader_marks (
          tenant_id, principal_id, book_id, mark_id, section_id, section_index,
          kind, color, start_offset, end_offset, quote, note, created_by, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        scope.tenantId,
        scope.principalId,
        input.bookId,
        markId,
        input.sectionId,
        Number(secRow.section_index),
        input.kind,
        input.color ?? (input.kind === "agent_note" ? "cyan" : "amber"),
        Math.max(0, Math.floor(input.startOffset)),
        Math.max(0, Math.floor(input.endOffset)),
        input.quote.slice(0, 4000),
        (input.note ?? "").slice(0, 10000),
        input.createdBy,
        now,
        now,
      );
    return {
      markId,
      bookId: input.bookId,
      sectionId: input.sectionId,
      sectionIndex: Number(secRow.section_index),
      kind: input.kind,
      color: input.color ?? (input.kind === "agent_note" ? "cyan" : "amber"),
      startOffset: Math.max(0, Math.floor(input.startOffset)),
      endOffset: Math.max(0, Math.floor(input.endOffset)),
      quote: input.quote.slice(0, 4000),
      note: (input.note ?? "").slice(0, 10000),
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
    };
  }

  updateMark(
    scope: ReaderScope,
    input: { bookId: string; markId: string; note?: string; color?: string },
  ): ReaderMark | null {
    const existing = this.db
      .prepare(
        `SELECT * FROM reader_marks
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND mark_id = ? AND deleted_at IS NULL`,
      )
      .get(scope.tenantId, scope.principalId, input.bookId, input.markId) as
      | Record<string, unknown>
      | undefined;
    if (!existing) return null;
    const now = new Date().toISOString();
    const note = input.note !== undefined ? input.note.slice(0, 10000) : String(existing.note);
    const color = input.color !== undefined ? input.color : String(existing.color);
    this.db
      .prepare(
        `UPDATE reader_marks SET note = ?, color = ?, updated_at = ?
         WHERE tenant_id = ? AND principal_id = ? AND mark_id = ?`,
      )
      .run(note, color, now, scope.tenantId, scope.principalId, input.markId);
    return this.mapMark({ ...existing, note, color, updated_at: now });
  }

  deleteMark(
    scope: ReaderScope,
    input: { bookId: string; markId: string },
  ): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE reader_marks SET deleted_at = ?, updated_at = ?
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND mark_id = ? AND deleted_at IS NULL`,
      )
      .run(now, now, scope.tenantId, scope.principalId, input.bookId, input.markId) as {
      changes: number;
    };
    return res.changes > 0;
  }

  setBookArchived(
    scope: ReaderScope,
    bookId: string,
    archived: boolean,
  ): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE reader_books SET archived = ?, updated_at = ?
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND deleted_at IS NULL`,
      )
      .run(archived ? 1 : 0, now, scope.tenantId, scope.principalId, bookId) as {
      changes: number;
    };
    return res.changes > 0;
  }

  deleteBook(
    scope: ReaderScope,
    bookId: string,
  ): { deleted: boolean; blobId: string | null } {
    const row = this.db
      .prepare(
        `SELECT blob_id FROM reader_books
         WHERE tenant_id = ? AND principal_id = ? AND book_id = ? AND deleted_at IS NULL`,
      )
      .get(scope.tenantId, scope.principalId, bookId) as
      | { blob_id: string | null }
      | undefined;
    if (!row) return { deleted: false, blobId: null };
    const now = new Date().toISOString();
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `DELETE FROM reader_sections_fts
           WHERE rowid IN (
             SELECT rowid FROM reader_sections_fts_map
             WHERE tenant_id = ? AND principal_id = ? AND book_id = ?
           )`,
        )
        .run(scope.tenantId, scope.principalId, bookId);
      this.db
        .prepare(
          `DELETE FROM reader_sections_fts_map
           WHERE tenant_id = ? AND principal_id = ? AND book_id = ?`,
        )
        .run(scope.tenantId, scope.principalId, bookId);
      this.db
        .prepare(
          `UPDATE reader_books SET deleted_at = ?, updated_at = ?
           WHERE tenant_id = ? AND principal_id = ? AND book_id = ?`,
        )
        .run(now, now, scope.tenantId, scope.principalId, bookId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return {
      deleted: true,
      blobId: row.blob_id === null ? null : String(row.blob_id),
    };
  }

  hasPendingFtsBackfill(): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS pending
         FROM reader_sections s
         JOIN reader_books b
           ON b.tenant_id = s.tenant_id AND b.principal_id = s.principal_id AND b.book_id = s.book_id
         LEFT JOIN reader_sections_fts_map m
           ON m.tenant_id = s.tenant_id AND m.principal_id = s.principal_id
          AND m.book_id = s.book_id AND m.section_index = s.section_index
         WHERE b.deleted_at IS NULL AND m.rowid IS NULL
         LIMIT 1`,
      )
      .get() as { pending: number } | undefined;
    return Boolean(row);
  }

  backfillMissingFtsBatch(batchSize = 25): number {
    const limit = Math.max(1, Math.min(200, Math.floor(batchSize)));
    const rows = this.db
      .prepare(
        `SELECT s.tenant_id, s.principal_id, s.book_id, s.section_index, s.section_id, s.title, s.plain_text
         FROM reader_sections s
         JOIN reader_books b
           ON b.tenant_id = s.tenant_id AND b.principal_id = s.principal_id AND b.book_id = s.book_id
         LEFT JOIN reader_sections_fts_map m
           ON m.tenant_id = s.tenant_id AND m.principal_id = s.principal_id
          AND m.book_id = s.book_id AND m.section_index = s.section_index
         WHERE b.deleted_at IS NULL AND m.rowid IS NULL
         ORDER BY s.book_id ASC, s.section_index ASC
         LIMIT ?`,
      )
      .all(limit) as Array<{
      tenant_id: string;
      principal_id: string;
      book_id: string;
      section_index: number;
      section_id: string;
      title: string;
      plain_text: string;
    }>;
    if (rows.length === 0) return 0;

    const insertFts = this.db.prepare(
      `INSERT INTO reader_sections_fts (title, plain_text) VALUES (?, ?)`,
    );
    const insertFtsMap = this.db.prepare(
      `INSERT INTO reader_sections_fts_map (rowid, tenant_id, principal_id, book_id, section_index, section_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.db.exec("BEGIN");
    try {
      for (const row of rows) {
        const res = insertFts.run(row.title, row.plain_text) as {
          lastInsertRowid: number | bigint;
        };
        insertFtsMap.run(
          Number(res.lastInsertRowid),
          row.tenant_id,
          row.principal_id,
          row.book_id,
          Number(row.section_index),
          row.section_id,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return rows.length;
  }

  /**
   * Read-only, idempotent, two-phase migration from legacy `center/reader.sqlite`.
   * Phase A copies books, sections, TOC, positions, and active marks in bounded
   * keyset batches without inline FTS5 insertion. Callers drain FTS5 indexing via
   * `backfillMissingFtsBatch()` so startup stays non-blocking.
   */
  migrateFromLegacySqlite(
    legacyDbPath: string,
    tenantId: string,
  ): { migratedBooks: number; skippedBooks: number } {
    if (!existsSync(legacyDbPath)) {
      return { migratedBooks: 0, skippedBooks: 0 };
    }
    const legacy = new DatabaseSync(legacyDbPath, { readOnly: true });
    let migratedBooks = 0;
    let skippedBooks = 0;
    try {
      const requiredTables = [
        "books",
        "reading_sources",
        "book_sections",
        "book_text_chunks",
      ];
      const existingRows = legacy
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all() as Array<{ name: string }>;
      const existingTables = new Set(existingRows.map((r) => r.name));
      if (!requiredTables.every((name) => existingTables.has(name))) {
        return { migratedBooks: 0, skippedBooks: 0 };
      }
      const hasPositions = existingTables.has("reading_positions");
      const hasMarks = existingTables.has("reading_marks");

      const checkMigrated = this.db.prepare(
        `SELECT 1 AS done FROM reader_legacy_migrations
         WHERE tenant_id = ? AND principal_id = ? AND legacy_book_id = ?`,
      );
      const recordMigrated = this.db.prepare(
        `INSERT OR IGNORE INTO reader_legacy_migrations (
          tenant_id, principal_id, legacy_book_id, migrated_book_id, migrated_at
        ) VALUES (?, ?, ?, ?, ?)`,
      );
      const insertBook = this.db.prepare(
        `INSERT OR IGNORE INTO reader_books (
          tenant_id, principal_id, book_id, project_id, blob_id, file_sha256, file_name,
          title, author, language, edition, format, cover_data_url,
          page_count, section_count, total_chars, has_text_layer,
          archived, version_ref, created_at, updated_at, last_read_at, deleted_at
        ) VALUES (?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 1, ?, '1', ?, ?, ?, NULL)`,
      );
      const insertSection = this.db.prepare(
        `INSERT INTO reader_sections (
          tenant_id, principal_id, book_id, section_index, section_id,
          parent_section_id, level, title, page_number, html, plain_text, char_count
        ) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?, ?, ?, ?)`,
      );
      const insertToc = this.db.prepare(
        `INSERT INTO reader_toc_nodes (
          tenant_id, principal_id, book_id, toc_index, title, level, section_id, anchor, page_number
        ) VALUES (?, ?, ?, ?, ?, 1, ?, NULL, ?)`,
      );
      const insertProgress = this.db.prepare(
        `INSERT INTO reader_progress (
          tenant_id, principal_id, book_id, section_id, section_index,
          char_offset, page_number, scroll_ratio, jump_history_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, '[]', ?)`,
      );
      const insertMark = this.db.prepare(
        `INSERT OR IGNORE INTO reader_marks (
          tenant_id, principal_id, book_id, mark_id, section_id, section_index,
          kind, color, start_offset, end_offset, quote, note, created_by, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'human', ?, ?, NULL)`,
      );

      const selectSource = legacy.prepare(
        `SELECT reading_source_id, language FROM reading_sources
         WHERE tenant_id = ? AND book_id = ? AND book_revision = ? AND source_kind = 'reader_book'
         LIMIT 1`,
      );
      const selectSectionsBatch = legacy.prepare(
        `SELECT ordinal, section_id, page_number, title, source_html
         FROM book_sections
         WHERE tenant_id = ? AND reading_source_id = ? AND ordinal > ?
         ORDER BY ordinal ASC
         LIMIT 50`,
      );
      const selectChunks = legacy.prepare(
        `SELECT body_text FROM book_text_chunks
         WHERE tenant_id = ? AND reading_source_id = ? AND section_id = ?
         ORDER BY chunk_index ASC`,
      );
      const selectPosition = hasPositions
        ? legacy.prepare(
            `SELECT section_id, start_offset, updated_at FROM reading_positions
             WHERE tenant_id = ? AND reading_source_id = ? AND principal_id = ?
             LIMIT 1`,
          )
        : null;
      const selectMarksBatch = hasMarks
        ? legacy.prepare(
            `SELECT mark_id, section_id, start_offset, end_offset, quote_text, kind, color, note_text, created_at, updated_at
             FROM reading_marks
             WHERE tenant_id = ? AND reading_source_id = ? AND principal_id = ?
               AND deleted_at IS NULL AND mark_id > ?
             ORDER BY mark_id ASC
             LIMIT 50`,
          )
        : null;

      let afterBookId = "";
      while (true) {
        const bookRows = legacy
          .prepare(
            `SELECT book_id, owner_principal_id, title, author, edition, format,
                    head_revision, created_at, updated_at, archived_at
             FROM books
             WHERE tenant_id = ? AND deleted_at IS NULL AND book_id > ?
             ORDER BY book_id ASC
             LIMIT 50`,
          )
          .all(tenantId, afterBookId) as Array<{
          book_id: string;
          owner_principal_id: string;
          title: string;
          author: string;
          edition: string;
          format: string;
          head_revision: number;
          created_at: string;
          updated_at: string;
          archived_at: string | null;
        }>;
        if (bookRows.length === 0) break;

        for (const b of bookRows) {
          afterBookId = b.book_id;
          const already = checkMigrated.get(
            tenantId,
            b.owner_principal_id,
            b.book_id,
          ) as { done: number } | undefined;
          if (already) {
            skippedBooks += 1;
            continue;
          }
          const src = selectSource.get(
            tenantId,
            b.book_id,
            b.head_revision,
          ) as { reading_source_id: string; language: string } | undefined;
          if (!src) {
            skippedBooks += 1;
            continue;
          }

          const legacyPos = selectPosition
            ? (selectPosition.get(
                tenantId,
                src.reading_source_id,
                b.owner_principal_id,
              ) as
                | { section_id: string; start_offset: number; updated_at: string }
                | undefined)
            : undefined;
          const lastReadAt =
            legacyPos && legacyPos.updated_at > b.updated_at
              ? legacyPos.updated_at
              : b.updated_at;
          const now = new Date().toISOString();
          const format = mapLegacyFormat(b.format);
          const bookId = b.book_id;

          this.db.exec("BEGIN");
          try {
            const bookRes = insertBook.run(
              tenantId,
              b.owner_principal_id,
              bookId,
              `${b.title}.${format}`,
              b.title,
              b.author ?? "",
              src.language ?? "",
              b.edition ?? "",
              format,
              0,
              0,
              0,
              b.archived_at ? 1 : 0,
              b.created_at,
              b.updated_at,
              lastReadAt,
            ) as { changes: number };

            if (bookRes.changes === 0) {
              // Book already existed with this ID (never overwrite or resurrect).
              recordMigrated.run(
                tenantId,
                b.owner_principal_id,
                b.book_id,
                bookId,
                now,
              );
              this.db.exec("COMMIT");
              skippedBooks += 1;
              continue;
            }

            const sectionMap = new Map<
              string,
              { sectionIndex: number; pageNumber: number | null }
            >();
            let firstSection: {
              sectionId: string;
              sectionIndex: number;
              pageNumber: number | null;
            } | null = null;
            let afterOrdinal = -1;
            let sectionCount = 0;
            let totalChars = 0;
            let maxPage = 0;

            while (true) {
              const secRows = selectSectionsBatch.all(
                tenantId,
                src.reading_source_id,
                afterOrdinal,
              ) as Array<{
                ordinal: number;
                section_id: string;
                page_number: number | null;
                title: string;
                source_html: string | null;
              }>;
              if (secRows.length === 0) break;

              for (const sec of secRows) {
                afterOrdinal = Number(sec.ordinal);
                const chunkRows = selectChunks.all(
                  tenantId,
                  src.reading_source_id,
                  sec.section_id,
                ) as Array<{ body_text: string }>;
                const plainText = chunkRows.map((c) => c.body_text).join("");
                const html =
                  sec.source_html && sec.source_html.trim().length > 0
                    ? sec.source_html
                    : buildFallbackParagraphHtml(plainText);
                const pageNumber =
                  sec.page_number === null || sec.page_number === undefined
                    ? null
                    : Number(sec.page_number);
                const sectionIndex = sectionCount;
                insertSection.run(
                  tenantId,
                  b.owner_principal_id,
                  bookId,
                  sectionIndex,
                  sec.section_id,
                  sec.title,
                  pageNumber,
                  html,
                  plainText,
                  plainText.length,
                );
                insertToc.run(
                  tenantId,
                  b.owner_principal_id,
                  bookId,
                  sectionIndex,
                  sec.title,
                  sec.section_id,
                  pageNumber,
                );
                sectionMap.set(sec.section_id, { sectionIndex, pageNumber });
                if (!firstSection) {
                  firstSection = {
                    sectionId: sec.section_id,
                    sectionIndex,
                    pageNumber,
                  };
                }
                sectionCount += 1;
                totalChars += plainText.length;
                if (pageNumber !== null && pageNumber > maxPage) {
                  maxPage = pageNumber;
                }
              }
            }

            this.db
              .prepare(
                `UPDATE reader_books SET page_count = ?, section_count = ?, total_chars = ?
                 WHERE tenant_id = ? AND principal_id = ? AND book_id = ?`,
              )
              .run(
                maxPage,
                sectionCount,
                totalChars,
                tenantId,
                b.owner_principal_id,
                bookId,
              );

            const posTarget =
              legacyPos && sectionMap.has(legacyPos.section_id)
                ? {
                    sectionId: legacyPos.section_id,
                    ...sectionMap.get(legacyPos.section_id)!,
                    charOffset: Math.max(0, Math.floor(Number(legacyPos.start_offset))),
                    updatedAt: legacyPos.updated_at,
                  }
                : firstSection
                  ? {
                      sectionId: firstSection.sectionId,
                      sectionIndex: firstSection.sectionIndex,
                      pageNumber: firstSection.pageNumber,
                      charOffset: 0,
                      updatedAt: lastReadAt,
                    }
                  : null;
            if (posTarget) {
              insertProgress.run(
                tenantId,
                b.owner_principal_id,
                bookId,
                posTarget.sectionId,
                posTarget.sectionIndex,
                posTarget.charOffset,
                posTarget.pageNumber,
                posTarget.updatedAt,
              );
            }

            if (selectMarksBatch) {
              let afterMarkId = "";
              while (true) {
                const markRows = selectMarksBatch.all(
                  tenantId,
                  src.reading_source_id,
                  b.owner_principal_id,
                  afterMarkId,
                ) as Array<{
                  mark_id: string;
                  section_id: string;
                  start_offset: number;
                  end_offset: number;
                  quote_text: string;
                  kind: string;
                  color: string;
                  note_text: string;
                  created_at: string;
                  updated_at: string;
                }>;
                if (markRows.length === 0) break;
                for (const m of markRows) {
                  afterMarkId = m.mark_id;
                  const target = sectionMap.get(m.section_id);
                  if (!target) continue;
                  const kind =
                    m.kind === "highlight" || m.kind === "note" || m.kind === "bookmark"
                      ? m.kind
                      : "highlight";
                  insertMark.run(
                    tenantId,
                    b.owner_principal_id,
                    bookId,
                    m.mark_id,
                    m.section_id,
                    target.sectionIndex,
                    kind,
                    mapLegacyMarkColor(m.color),
                    Math.max(0, Math.floor(Number(m.start_offset))),
                    Math.max(0, Math.floor(Number(m.end_offset))),
                    (m.quote_text ?? "").slice(0, 4000),
                    (m.note_text ?? "").slice(0, 10000),
                    m.created_at,
                    m.updated_at,
                  );
                }
              }
            }

            recordMigrated.run(
              tenantId,
              b.owner_principal_id,
              b.book_id,
              bookId,
              now,
            );
            this.db.exec("COMMIT");
            migratedBooks += 1;
          } catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
          }
        }
      }
      return { migratedBooks, skippedBooks };
    } finally {
      legacy.close();
    }
  }

  close(): void {
    this.db.close();
  }
}
