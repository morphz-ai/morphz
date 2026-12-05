import { z } from "zod";
import { readerOcrRequestSchema, type ReadingOcr } from "./reader-ocr.js";

const id = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9_-]+$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const maxReadingFileBytes = 32 * 1024 * 1024;
export const maxReadingCharacters = 8_000_000;
export const readerFileAccept =
  ".epub,.pdf,.md,.markdown,.txt,.docx,.html,.htm,.rtf,.doc";

/** Discovered operation parameters, not another model tool definition. Bytes
 * are read by the Host from this execution's accepted, authorized sources. */
export const readerImportSchema = z
  .object({
    source: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("attachment"), assetId: hash }).strict(),
      z
        .object({
          kind: z.literal("workspace"),
          path: z.string().min(1).max(4096),
          sha256: hash.optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal("directory"),
          grantId: z.uuid(),
          path: z.string().min(1).max(4096),
          sha256: hash.optional(),
        })
        .strict(),
    ]),
  })
  .strict();
export type ReaderImport = z.infer<typeof readerImportSchema>;

/** Catalog metadata only. Whole books and images never ride every workspace refresh. */
export const publicationSchema = z
  .object({
    kind: z.literal("publication"),
    assetId: hash,
    format: z.enum([
      "epub",
      "pdf",
      "docx",
      "doc",
      "rtf",
      "html",
      "markdown",
      "text",
    ]),
    author: z.string().max(1000),
    language: z.string().max(80),
    edition: z.string().max(500),
    sections: z
      .array(
        z
          .object({
            id,
            title: z.string().max(180),
            characters: z.number().int().min(0).max(1_000_000),
          })
          .strict(),
      )
      .min(1)
      .max(2000),
  })
  .strict()
  .refine(
    (p) =>
      p.sections.reduce((sum, s) => sum + s.characters, 0) <=
      maxReadingCharacters,
    "读物文字超过 800 万字，请拆分后导入。",
  );
export type Publication = z.infer<typeof publicationSchema>;
export type ReaderSection = {
  id: string;
  title: string;
  html: string;
  text: string;
};
export type ParsedPublication = {
  title: string;
  content: Publication;
  sections: ReaderSection[];
};

export const readingPreferencesSchema = z
  .object({
    fontSize: z.number().int().min(14).max(32).default(20),
    font: z.enum(["serif", "sans"]).default("serif"),
    theme: z.enum(["system", "paper", "night"]).default("system"),
  })
  .strict();
export type ReadingPreferences = z.infer<typeof readingPreferencesSchema>;
export const readingLocationSchema = z
  .object({
    sourceId: z.string().min(1).max(220),
    sectionId: id,
    start: z.number().int().min(0).max(1_000_000),
    end: z.number().int().min(0).max(1_000_000),
  })
  .strict()
  .refine(
    (r) => r.end >= r.start && r.end - r.start <= 8000,
    "请选择不超过 8000 字的连续原文。",
  );
export type ReadingLocation = z.infer<typeof readingLocationSchema>;
export const readingBookSchema = z
  .object({
    title: z.string().max(180),
    author: z.string().max(1000),
    edition: z.string().max(500),
    format: z.string().max(30),
  })
  .strict();
export type ReadingSection = ReaderSection & {
  sourceId: string;
  book: z.infer<typeof readingBookSchema>;
  ocr?: ReadingOcr;
};
/** Awareness of the reading surface, without sending any source text. */
export const readingPositionSchema = z
  .object({
    book: readingBookSchema,
    location: readingLocationSchema,
    chapter: z.string().max(180),
  })
  .strict();
export type ReadingPosition = z.infer<typeof readingPositionSchema>;
export const readingReferenceSchema = readingPositionSchema.extend({
  quote: z.string().max(8000),
  before: z.string().max(600),
  after: z.string().max(300),
});
export type ReadingReference = z.infer<typeof readingReferenceSchema>;
export const readingInputSchema = z.union([
  readingReferenceSchema,
  readingPositionSchema,
]);
export type ReadingInput = z.infer<typeof readingInputSchema>;
export type ReaderTarget = {
  artifactId: string;
  revision: number;
  location: ReadingLocation;
  requestId?: string;
};

export function readingPosition(
  section: ReadingSection,
  location: ReadingLocation,
): ReadingPosition {
  const checked = readingLocationSchema.parse(location);
  if (section.id !== checked.sectionId || checked.end > section.text.length)
    throw new Error("阅读位置与原文不匹配，请重新选择。");
  return {
    book: structuredClone(section.book),
    location: checked,
    chapter: section.title,
  };
}

export function readingReference(
  section: ReadingSection,
  location: ReadingLocation,
): ReadingReference {
  const position = readingPosition(section, location);
  const checked = position.location;
  return {
    ...position,
    quote: section.text.slice(checked.start, checked.end),
    before: section.text.slice(Math.max(0, checked.start - 600), checked.start),
    after: section.text.slice(checked.end, checked.end + 300),
  };
}

const binding = {
  artifactId: id,
  artifactRevision: z.number().int().positive(),
};
export const readingMarkSchema = z
  .object({
    id,
    ownerPrincipalId: id,
    ...binding,
    location: readingLocationSchema,
    quote: z.string().max(8000),
    kind: z.enum(["bookmark", "highlight", "note"]),
    color: z.enum(["yellow", "green", "blue", "pink"]),
    note: z.string().max(8000),
    revision: z.number().int().positive(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    deletedAt: z.iso.datetime().nullable(),
  })
  .strict();
export type ReadingMark = z.infer<typeof readingMarkSchema>;
/** All pages remain bound to one exact original and the authenticated owner.
 * A visible range uses absolute offsets in the exact native/OCR section. */
export const readerMarksReadSchema = z
  .object({
    artifactId: id,
    revision: z.number().int().positive(),
    deleted: z.boolean().default(false),
    sectionId: id.optional(),
    start: z.number().int().nonnegative().optional(),
    end: z.number().int().nonnegative().optional(),
    after: z.string().min(1).max(4096).optional(),
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(50).default(50),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      (value.start === undefined) !== (value.end === undefined) ||
      (value.start !== undefined &&
        (!value.sectionId || value.end! < value.start)) ||
      (value.after !== undefined && value.offset !== 0)
    )
      ctx.addIssue({ code: "custom", message: "标注读取范围无效。" });
  });
export type ReaderMarksRead = z.input<typeof readerMarksReadSchema>;
export type ReadingMarksPage = {
  marks: ReadingMark[];
  nextCursor: string | null;
  hasMore: boolean;
};
export const readingStateSchema = z
  .object({
    ownerPrincipalId: id,
    ...binding,
    location: readingLocationSchema,
    preferences: readingPreferencesSchema,
    revision: z.number().int().positive(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export const readerCommandSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("mark-add"),
      ...binding,
      location: readingLocationSchema,
      quote: z.string().max(8000),
      kind: z.enum(["bookmark", "highlight", "note"]),
      color: z.enum(["yellow", "green", "blue", "pink"]).default("yellow"),
      note: z.string().max(8000).default(""),
    })
    .strict(),
  z
    .object({
      action: z.literal("mark-update"),
      markId: id,
      expectedRevision: z.number().int().positive(),
      note: z.string().max(8000),
      color: z.enum(["yellow", "green", "blue", "pink"]),
    })
    .strict(),
  z
    .object({
      action: z.literal("mark-remove"),
      markId: id,
      expectedRevision: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      action: z.literal("mark-restore"),
      markId: id,
      expectedRevision: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      action: z.literal("save-position"),
      ...binding,
      location: readingLocationSchema,
      preferences: readingPreferencesSchema,
      expectedRevision: z.number().int().nonnegative(),
    })
    .strict(),
]);
export type ReaderCommand = z.infer<typeof readerCommandSchema>;

export const readerReadSchema = z
  .object({
    artifactId: id,
    revision: z.number().int().positive(),
    sectionId: id,
  })
  .strict();

export function isReaderReadAction(action: string) {
  return action === "catalog" || action === "contents" || action === "read";
}

export const readerToolSchema = z.discriminatedUnion("action", [
  z
    .object({ action: z.literal("ocr"), request: readerOcrRequestSchema })
    .strict(),
  z
    .object({
      action: z.literal("catalog"),
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().min(1).max(50).default(20),
      after: z
        .object({ key: z.iso.datetime(), contentId: id })
        .strict()
        .optional()
        .describe("如有 nextCursor，原样传给 after 读取下一页。"),
    })
    .strict(),
  z
    .object({
      action: z.literal("contents"),
      artifactId: id,
      revision: z.number().int().positive(),
      afterOrdinal: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(99).default(50),
    })
    .strict(),
  z
    .object({
      action: z.literal("read"),
      ...readerReadSchema.shape,
      offset: z
        .number()
        .int()
        .nonnegative()
        .default(0)
        .describe(
          "章节内的原文字偏移；不是 location.start/end，也不是页面编号。",
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(8000)
        .default(4000)
        .describe(
          "本次读取的最多字符数，范围 1–8000；hasMore 时以返回的 location.end 作为下一次 offset。",
        ),
    })
    .strict(),
  z
    .object({
      action: z.literal("marks"),
      artifactId: id,
      revision: z.number().int().positive().optional(),
      deleted: z.boolean().default(false),
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().min(1).max(50).default(20),
      after: z.string().min(1).max(4096).optional(),
      sectionId: id.optional(),
      start: z.number().int().nonnegative().optional(),
      end: z.number().int().nonnegative().optional(),
    })
    .strict(),
  readerCommandSchema.options[0],
  readerCommandSchema.options[1].extend(binding),
  readerCommandSchema.options[2].extend(binding),
  readerCommandSchema.options[3].extend(binding),
  readerCommandSchema.options[4],
]);

export function readable(content: { kind: string; understanding?: unknown }) {
  return (
    content.kind === "publication" ||
    content.kind === "pdf" ||
    (content.kind === "document" && !content.understanding)
  );
}
export function readingSourceId(
  artifactId: string,
  revision: number,
  content: { kind: string; assetId?: string },
) {
  return content.assetId ?? `${artifactId}@${revision}`;
}
