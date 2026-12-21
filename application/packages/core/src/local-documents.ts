import { z } from "zod";
import type { ReadingMark } from "./reader.js";

export const localEntryKindSchema = z.enum(["file", "directory"]);
export type LocalEntryKind = z.infer<typeof localEntryKindSchema>;

export const localFileKindSchema = z.enum([
  "markdown",
  "text",
  "code",
  "html",
  "pdf",
  "image",
  "directory",
  "binary",
]);
export type LocalFileKind = z.infer<typeof localFileKindSchema>;

export const localRebindMethodSchema = z.enum([
  "fs-id",
  "path",
  "sha256",
  "manual",
]);
export type LocalRebindMethod = z.infer<typeof localRebindMethodSchema>;

export const localMarkColorSchema = z.enum(["yellow", "green", "blue", "pink"]);
export type LocalMarkColor = z.infer<typeof localMarkColorSchema>;

export const localDocumentIdSchema = z.uuid();
export const localSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
export const localDocumentTagSchema = z.string().trim().min(1).max(64);
export const localDocumentTagsSchema = z.array(localDocumentTagSchema).max(32);

export const localDocumentRecordSchema = z
  .object({
    localDocId: localDocumentIdSchema,
    projectId: z.string().min(1).max(100),
    entryKind: localEntryKindSchema,
    fileKind: localFileKindSchema,
    title: z.string().min(1).max(500),
    lastKnownPath: z.string().min(1).max(4096),
    lastSha256: localSha256Schema.nullable(),
    sizeBytes: z.number().int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    mimeType: z.string().min(1).max(200),
    inLibrary: z.boolean(),
    starred: z.boolean(),
    pinned: z.boolean(),
    archived: z.boolean(),
    detached: z.boolean(),
    markCount: z.number().int().nonnegative(),
    discussionCount: z.number().int().nonnegative(),
    tags: z.array(localDocumentTagSchema).max(32),
    createdAt: z.string(),
    updatedAt: z.string(),
    lastOpenedAt: z.string(),
  })
  .strict();
export type LocalDocumentRecord = z.infer<typeof localDocumentRecordSchema>;

export const localDocumentRebindCandidateSchema = z
  .object({
    localDocId: localDocumentIdSchema,
    title: z.string().min(1).max(500),
    lastKnownPath: z.string().min(1).max(4096),
    markCount: z.number().int().nonnegative(),
    discussionCount: z.number().int().nonnegative(),
    similarity: z.number().min(0).max(1),
  })
  .strict();
export type LocalDocumentRebindCandidate = z.infer<
  typeof localDocumentRebindCandidateSchema
>;

export const localDocumentContentSchema = z
  .object({
    text: z.string().optional(),
    dataBase64: z.string().optional(),
    mimeType: z.string().min(1).max(200),
    truncated: z.boolean(),
    editable: z.boolean(),
    sha256: localSha256Schema.nullable(),
    sizeBytes: z.number().int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    detached: z.boolean(),
    language: z.string().max(64).optional(),
  })
  .strict();
export type LocalDocumentContent = z.infer<typeof localDocumentContentSchema>;

export const localDocumentOpenResultSchema = z
  .object({
    document: localDocumentRecordSchema,
    reboundVia: localRebindMethodSchema.optional(),
    rebindCandidate: localDocumentRebindCandidateSchema.optional(),
    content: localDocumentContentSchema.optional(),
  })
  .strict();
export type LocalDocumentOpenResult = z.infer<
  typeof localDocumentOpenResultSchema
>;

export const localDirectoryEntrySchema = z
  .object({
    name: z.string().min(1).max(500),
    path: z.string().min(1).max(4096),
    entryKind: localEntryKindSchema,
    fileKind: localFileKindSchema,
    sizeBytes: z.number().int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    localDocId: localDocumentIdSchema.optional(),
    markCount: z.number().int().nonnegative().optional(),
    discussionCount: z.number().int().nonnegative().optional(),
  })
  .strict();
export type LocalDirectoryEntry = z.infer<typeof localDirectoryEntrySchema>;

export const localDirectoryCursorSchema = z
  .object({
    offset: z.number().int().nonnegative(),
  })
  .strict();
export type LocalDirectoryCursor = z.infer<typeof localDirectoryCursorSchema>;

export const localDirectoryPageSchema = z
  .object({
    directoryPath: z.string().min(1).max(4096),
    directoryName: z.string().min(1).max(500),
    parentPath: z.string().min(1).max(4096).nullable(),
    localDocId: localDocumentIdSchema.optional(),
    entries: z.array(localDirectoryEntrySchema),
    nextCursor: localDirectoryCursorSchema.nullable(),
    hasMore: z.boolean(),
    totalHint: z.number().int().nonnegative().optional(),
  })
  .strict();
export type LocalDirectoryPage = z.infer<typeof localDirectoryPageSchema>;

export const localDocumentMarkSchema = z
  .object({
    id: z.uuid(),
    localDocId: localDocumentIdSchema,
    color: localMarkColorSchema,
    quote: z.string().min(1).max(30000),
    note: z.string().max(10000),
    anchorStart: z.number().int().nonnegative(),
    anchorEnd: z.number().int().nonnegative(),
    anchorPrefix: z.string().max(80),
    anchorSuffix: z.string().max(80),
    anchorPage: z.number().int().positive().nullable(),
    baseSha256: localSha256Schema.nullable(),
    revision: z.number().int().positive(),
    deleted: z.boolean(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type LocalDocumentMark = z.infer<typeof localDocumentMarkSchema>;

export const localDocumentMarksCursorSchema = z
  .object({
    createdAt: z.string(),
    id: z.uuid(),
  })
  .strict();
export type LocalDocumentMarksCursor = z.infer<
  typeof localDocumentMarksCursorSchema
>;

export const localDocumentMarksPageSchema = z
  .object({
    marks: z.array(localDocumentMarkSchema),
    nextCursor: localDocumentMarksCursorSchema.nullable(),
    hasMore: z.boolean(),
  })
  .strict();
export type LocalDocumentMarksPage = z.infer<
  typeof localDocumentMarksPageSchema
>;

export const localDocumentsListCursorSchema = z
  .object({
    pinned: z.boolean().optional(),
    timestamp: z.string(),
    localDocId: localDocumentIdSchema,
  })
  .strict();
export type LocalDocumentsListCursor = z.infer<
  typeof localDocumentsListCursorSchema
>;

export const localDocumentsPageSchema = z
  .object({
    documents: z.array(localDocumentRecordSchema),
    nextCursor: localDocumentsListCursorSchema.nullable(),
    hasMore: z.boolean(),
  })
  .strict();
export type LocalDocumentsPage = z.infer<typeof localDocumentsPageSchema>;

export const localDocumentWriteResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("written"),
      document: localDocumentRecordSchema,
      sha256: localSha256Schema,
      mtimeMs: z.number().nonnegative(),
    })
    .strict(),
  z
    .object({
      status: z.literal("conflict"),
      currentText: z.string(),
      currentSha256: localSha256Schema,
      currentMtimeMs: z.number().nonnegative(),
    })
    .strict(),
]);
export type LocalDocumentWriteResult = z.infer<
  typeof localDocumentWriteResultSchema
>;

export const localDocumentWatchEventSchema = z
  .object({
    localDocId: localDocumentIdSchema,
    detached: z.boolean(),
    sha256: localSha256Schema.nullable(),
    mtimeMs: z.number().nonnegative(),
    sizeBytes: z.number().int().nonnegative(),
    observedAt: z.string(),
  })
  .strict();
export type LocalDocumentWatchEvent = z.infer<
  typeof localDocumentWatchEventSchema
>;

/** Adapt a local document mark to the shared ReadingMark shape used by DocumentMarksBar. */
export function localMarkToReadingMark(
  mark: LocalDocumentMark,
  ownerPrincipalId = "local",
): ReadingMark {
  return {
    id: mark.id,
    ownerPrincipalId,
    artifactId: mark.localDocId,
    artifactRevision: mark.revision,
    revision: mark.revision,
    kind: mark.note.trim() ? "note" : "highlight",
    color: mark.color,
    quote: mark.quote,
    note: mark.note,
    location: {
      sourceId: mark.anchorPage ? `page-${mark.anchorPage}` : "body",
      sectionId: mark.anchorPage ? `page-${mark.anchorPage}` : "body",
      start: mark.anchorStart,
      end: mark.anchorEnd,
    },
    createdAt: mark.createdAt,
    updatedAt: mark.updatedAt,
    deletedAt: mark.deleted ? mark.updatedAt : null,
  };
}

export const localDocumentPromoteResultSchema = z
  .object({
    artifactId: z.string().min(1).max(100),
    projectId: z.string().min(1).max(100),
    title: z.string().min(1).max(500),
    copiedMarks: z.number().int().nonnegative(),
  })
  .strict();
export type LocalDocumentPromoteResult = z.infer<
  typeof localDocumentPromoteResultSchema
>;
