import { dirname, join } from "node:path";
import type {
  CognitiveAppManifestV1,
  JsonValue,
} from "../../../packages/cognitive-app-sdk/src/protocol.js";
import {
  CognitiveOperationRejection,
  createSqliteIdempotentLedger,
  defineCognitiveApp,
  withProjectedObjects,
  type DefinedCognitiveApp,
} from "../../../packages/cognitive-app-sdk/src/server.js";
import { parseBookBytes } from "./parsers.js";
import { ReaderSdkStore, type ReaderJumpEntry, type ReaderMark } from "./store.js";

function actorScope(context: {
  invocation: {
    delegation: {
      authority: { instanceId: string };
      actor: {
        principalId: string;
        actantId: string;
        source: { kind: string; humanActantId?: string };
      };
    };
  };
}) {
  const actor = context.invocation.delegation.actor;
  return {
    tenantId: "default",
    principalId: actor.principalId,
    actantId:
      actor.source.kind === "human"
        ? actor.actantId
        : (actor.source.humanActantId ?? actor.actantId),
    sourceKind: actor.source.kind,
  };
}

function asObj(value: JsonValue): Record<string, JsonValue> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : {};
}

export async function createReaderSdkAppServer(options: {
  readonly manifest: CognitiveAppManifestV1;
  readonly tenantId?: string;
  readonly dbPath: string;
  readonly legacyReaderDbPath?: string;
  readonly readOwnedBlobBytes: (scope: {
    principalId: string;
    actantId: string;
    blobId: string;
  }) => Promise<{
    metadata: {
      fileName: string;
      mimeType: string;
      sha256: string;
      byteLength: number;
    };
    bytes: Buffer;
  }>;
  readonly deleteOwnedBlob?: (scope: {
    principalId: string;
    actantId: string;
    blobId: string;
  }) => Promise<void>;
}): Promise<DefinedCognitiveApp & { close(): void; store: ReaderSdkStore }> {
  const tenantId = options.tenantId ?? "default";
  const store = new ReaderSdkStore(options.dbPath);
  if (options.legacyReaderDbPath) {
    try {
      store.migrateFromLegacySqlite(options.legacyReaderDbPath, tenantId);
    } catch (err) {
      console.error("[reader-sdk-app] legacy migration failed:", err);
    }
  }
  let closed = false;
  let backfillTimer: NodeJS.Immediate | null = null;
  const scheduleFtsBackfill = () => {
    if (closed || backfillTimer) return;
    backfillTimer = setImmediate(() => {
      backfillTimer = null;
      if (closed) return;
      try {
        const indexed = store.backfillMissingFtsBatch(25);
        if (indexed > 0 && !closed) {
          scheduleFtsBackfill();
        }
      } catch (err) {
        console.error("[reader-sdk-app] FTS5 backfill batch failed:", err);
      }
    });
    backfillTimer.unref?.();
  };
  if (store.hasPendingFtsBackfill()) {
    scheduleFtsBackfill();
  }
  const ledger = await createSqliteIdempotentLedger(
    join(dirname(options.dbPath), "reader-sdk-app-ledger.sqlite"),
  );
  const opById = new Map(options.manifest.operations.map((op) => [op.id, op]));
  const needOp = (id: string) => {
    const op = opById.get(id);
    if (!op) throw new Error(`Missing reader-sdk-app operation: ${id}`);
    return op;
  };
  const scopeFor = (ctx: Parameters<typeof actorScope>[0]) => {
    const s = actorScope(ctx);
    return { ...s, tenantId };
  };

  const app = await defineCognitiveApp({
    manifest: options.manifest,
    ledger,
    operations: [
      {
        definition: needOp("books.list"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const page = store.listBooks(s, {
            archived: p.archived === true,
            afterLastReadAt:
              typeof p.afterLastReadAt === "string"
                ? p.afterLastReadAt
                : undefined,
            afterBookId:
              typeof p.afterBookId === "string" ? p.afterBookId : undefined,
            limit: typeof p.limit === "number" ? p.limit : 20,
          });
          return page as unknown as JsonValue;
        },
      },
      {
        definition: needOp("books.import"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const blobId = String(p.blobId);
          const loaded = await options.readOwnedBlobBytes({
            principalId: s.principalId,
            actantId: s.actantId,
            blobId,
          });
          const fileName =
            typeof p.fileName === "string" && p.fileName.trim()
              ? p.fileName.trim()
              : loaded.metadata.fileName;
          const parsed = await parseBookBytes(fileName, loaded.bytes);
          const summary = store.importBook(s, {
            projectId: ctx.invocation.delegation.projectId,
            blobId,
            fileName,
            fileSha256: loaded.metadata.sha256,
            parsed,
          });
          return withProjectedObjects(summary as unknown as JsonValue, [
            {
              objectId: summary.bookId,
              versionRef: summary.versionRef,
              kind: "book",
              title: summary.title.slice(0, 180),
            },
          ]);
        },
      },
      {
        definition: needOp("books.get"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const bookId = String(p.bookId);
          const book = store.getBook(s, bookId);
          if (!book) {
            throw new CognitiveOperationRejection({ code: "not_found", detail: "书籍不存在。" });
          }
          const toc = store.listToc(s, bookId, {
            afterTocIndex:
              typeof p.afterTocIndex === "number" ? p.afterTocIndex : undefined,
            limit: typeof p.tocLimit === "number" ? p.tocLimit : 100,
          });
          const sections = store.listSectionsMeta(s, bookId, {
            afterSectionIndex:
              typeof p.afterSectionIndex === "number"
                ? p.afterSectionIndex
                : undefined,
            limit: typeof p.sectionLimit === "number" ? p.sectionLimit : 100,
          });
          return { book, toc, sections } as unknown as JsonValue;
        },
      },
      {
        definition: needOp("books.read-section"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const res = store.readSection(s, {
            bookId: String(p.bookId),
            sectionId: typeof p.sectionId === "string" ? p.sectionId : undefined,
            sectionIndex:
              typeof p.sectionIndex === "number" ? p.sectionIndex : undefined,
            offset: typeof p.offset === "number" ? p.offset : undefined,
            limit: typeof p.limit === "number" ? p.limit : undefined,
          });
          if (!res) {
            throw new CognitiveOperationRejection({ code: "not_found", detail: "章节不存在。" });
          }
          return res as unknown as JsonValue;
        },
      },
      {
        definition: needOp("books.search"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const res = store.search(s, {
            query: String(p.query ?? ""),
            bookId: typeof p.bookId === "string" ? p.bookId : undefined,
            projectId: typeof p.projectId === "string" ? p.projectId : undefined,
            includeArchived: p.includeArchived === true,
            afterBookId:
              typeof p.afterBookId === "string" ? p.afterBookId : undefined,
            afterSectionIndex:
              typeof p.afterSectionIndex === "number"
                ? p.afterSectionIndex
                : undefined,
            limit: typeof p.limit === "number" ? p.limit : 20,
          });
          const hits = res.matches.map((m) => ({
            objectId: m.bookId,
            versionRef: m.versionRef,
            title: `${m.bookTitle} · ${m.sectionTitle}`.slice(0, 180),
            snippet: m.snippet.slice(0, 500),
            excerpt: m.snippet.slice(0, 500),
            score: m.score,
          }));
          return {
            hits,
            matches: res.matches,
            nextCursor: res.nextCursor,
          } as unknown as JsonValue;
        },
      },
      {
        definition: needOp("books.save-progress"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const progress = store.saveProgress(s, {
            bookId: String(p.bookId),
            sectionId: String(p.sectionId),
            charOffset: typeof p.charOffset === "number" ? p.charOffset : 0,
            pageNumber:
              p.pageNumber === null || typeof p.pageNumber === "number"
                ? (p.pageNumber as number | null)
                : undefined,
            scrollRatio:
              typeof p.scrollRatio === "number" ? p.scrollRatio : undefined,
            pushJump:
              p.pushJump && typeof p.pushJump === "object"
                ? (p.pushJump as unknown as ReaderJumpEntry)
                : undefined,
          });
          if (!progress) {
            throw new CognitiveOperationRejection({ code: "not_found", detail: "书籍或章节不存在。" });
          }
          if (s.sourceKind !== "human") {
            store.recordExternalProgressDirective(s, String(p.bookId), progress);
          }
          return progress as unknown as JsonValue;
        },
      },
      {
        definition: needOp("books.marks.list"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          return store.listMarks(s, String(p.bookId), {
            afterCreatedAt:
              typeof p.afterCreatedAt === "string"
                ? p.afterCreatedAt
                : undefined,
            afterMarkId:
              typeof p.afterMarkId === "string" ? p.afterMarkId : undefined,
            limit: typeof p.limit === "number" ? p.limit : 50,
          }) as unknown as JsonValue;
        },
      },
      {
        definition: needOp("books.marks.create"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const mark = store.createMark(s, {
            bookId: String(p.bookId),
            sectionId: String(p.sectionId),
            kind: (typeof p.kind === "string"
              ? p.kind
              : "highlight") as ReaderMark["kind"],
            color: typeof p.color === "string" ? p.color : undefined,
            startOffset: typeof p.startOffset === "number" ? p.startOffset : undefined,
            endOffset: typeof p.endOffset === "number" ? p.endOffset : undefined,
            quote: typeof p.quote === "string" ? p.quote : "",
            note: typeof p.note === "string" ? p.note : "",
            createdBy: s.sourceKind === "human" ? "human" : "agent",
          });
          if (!mark) {
            throw new CognitiveOperationRejection({ code: "not_found", detail: "书籍或章节不存在。" });
          }
          return mark as unknown as JsonValue;
        },
      },
      {
        definition: needOp("books.marks.update"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const mark = store.updateMark(s, {
            bookId: String(p.bookId),
            markId: String(p.markId),
            note: typeof p.note === "string" ? p.note : undefined,
            color: typeof p.color === "string" ? p.color : undefined,
          });
          if (!mark) {
            throw new CognitiveOperationRejection({ code: "not_found", detail: "笔记不存在。" });
          }
          return mark as unknown as JsonValue;
        },
      },
      {
        definition: needOp("books.marks.delete"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          return {
            deleted: store.deleteMark(s, {
              bookId: String(p.bookId),
              markId: String(p.markId),
            }),
          };
        },
      },
      {
        definition: needOp("books.delete"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const removed = store.deleteBook(s, String(p.bookId));
          if (removed.deleted && removed.blobId && options.deleteOwnedBlob) {
            await options
              .deleteOwnedBlob({
                principalId: s.principalId,
                actantId: s.actantId,
                blobId: removed.blobId,
              })
              .catch(() => undefined);
          }
          return { deleted: removed.deleted };
        },
      },
      {
        definition: needOp("books.sync-state"),
        handler: async (_params, ctx) => {
          const s = scopeFor(ctx);
          return store.getSyncState(s) as unknown as JsonValue;
        },
      },
      {
        definition: needOp("books.navigate"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const nav = store.navigate(s, {
            action:
              p.action === "back" || p.action === "shelf" || p.action === "open"
                ? p.action
                : undefined,
            bookId: typeof p.bookId === "string" ? p.bookId : undefined,
            sectionId: typeof p.sectionId === "string" ? p.sectionId : undefined,
            sectionIndex:
              typeof p.sectionIndex === "number" ? p.sectionIndex : undefined,
            sectionDelta:
              typeof p.sectionDelta === "number" ? p.sectionDelta : undefined,
            percent: typeof p.percent === "number" ? p.percent : undefined,
            query: typeof p.query === "string" ? p.query : undefined,
            charOffset:
              typeof p.charOffset === "number" ? p.charOffset : undefined,
            scrollRatio:
              typeof p.scrollRatio === "number" ? p.scrollRatio : undefined,
            pageDelta:
              typeof p.pageDelta === "number" ? p.pageDelta : undefined,
            highlightText:
              typeof p.highlightText === "string" ? p.highlightText : undefined,
            reason: typeof p.reason === "string" ? p.reason : undefined,
          });
          if (!nav.ok) {
            throw new CognitiveOperationRejection({
              code: "not_found",
              detail: nav.detail,
            });
          }
          const { ok: _ok, ...result } = nav;
          return result as unknown as JsonValue;
        },
      },
      {
        definition: needOp("books.set-preferences"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          return store.setPreferences(s, {
            layout: typeof p.layout === "string" ? p.layout : undefined,
            font: typeof p.font === "string" ? p.font : undefined,
            fontSize: typeof p.fontSize === "number" ? p.fontSize : undefined,
            lineHeight:
              typeof p.lineHeight === "number" ? p.lineHeight : undefined,
            width: typeof p.width === "string" ? p.width : undefined,
            paper: typeof p.paper === "string" ? p.paper : undefined,
            indent: typeof p.indent === "boolean" ? p.indent : undefined,
          }) as unknown as JsonValue;
        },
      },
      {
        definition: needOp("books.update-meta"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const updated = store.updateBookMeta(s, {
            bookId: String(p.bookId),
            title: typeof p.title === "string" ? p.title : undefined,
            author: typeof p.author === "string" ? p.author : undefined,
            language: typeof p.language === "string" ? p.language : undefined,
            edition: typeof p.edition === "string" ? p.edition : undefined,
          });
          if (!updated) {
            throw new CognitiveOperationRejection({
              code: "not_found",
              detail: "书籍不存在。",
            });
          }
          return {
            bookId: updated.bookId,
            title: updated.title,
            author: updated.author,
            language: updated.language,
            edition: updated.edition,
            updatedAt: updated.updatedAt,
          } as unknown as JsonValue;
        },
      },
      {
        definition: needOp("books.set-archived"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const ok = store.setBookArchived(
            s,
            String(p.bookId),
            p.archived === true,
          );
          if (!ok) {
            throw new CognitiveOperationRejection({
              code: "not_found",
              detail: "书籍不存在。",
            });
          }
          return { bookId: String(p.bookId), archived: p.archived === true };
        },
      },
      {
        definition: needOp("books.on-archive"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const bookId = String(p.objectId);
          store.setBookArchived(s, bookId, true);
          return { ok: true };
        },
      },
      {
        definition: needOp("books.on-unarchive"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const bookId = String(p.objectId);
          store.setBookArchived(s, bookId, false);
          return { ok: true };
        },
      },
      {
        definition: needOp("books.on-delete"),
        handler: async (params, ctx) => {
          const p = asObj(params);
          const s = scopeFor(ctx);
          const bookId = String(p.objectId);
          const removed = store.deleteBook(s, bookId);
          if (removed.deleted && removed.blobId && options.deleteOwnedBlob) {
            await options
              .deleteOwnedBlob({
                principalId: s.principalId,
                actantId: s.actantId,
                blobId: removed.blobId,
              })
              .catch(() => undefined);
          }
          return { ok: true };
        },
      },
    ],
    readObject: async (req) => {
      const actor = req.delegation.actor;
      const scope = { tenantId, principalId: actor.principalId };
      const book = store.getBook(scope, req.object.objectId);
      if (!book) {
        throw new CognitiveOperationRejection({ code: "not_found", detail: "书籍不存在。" });
      }
      const view = req.view ?? "auto";
      if (view === "entries") {
        const offset = Math.max(0, req.offset ?? 0);
        const afterIndex = offset > 0 ? offset - 1 : -1;
        const limit = Math.min(200, Math.max(1, req.limit ?? 100));
        const page = store.listSectionsMeta(scope, book.bookId, {
          afterSectionIndex: afterIndex,
          limit,
        });
        const entries: JsonValue[] = [];
        let usedBytes = 0;
        const encoder = new TextEncoder();
        for (const item of page.items) {
          const entry = {
            id: item.sectionId,
            title: item.title,
            level: item.level,
            characters: item.charCount,
            ...(item.pageNumber !== null ? { pageNumber: item.pageNumber } : {}),
          };
          const b = encoder.encode(JSON.stringify(entry)).byteLength + 2;
          if (entries.length > 0 && usedBytes + b > req.maxBytes) {
            break;
          }
          entries.push(entry);
          usedBytes += b;
        }
        const hasMore =
          entries.length < page.items.length || page.nextCursor !== null;
        return {
          protocol: "morphz-domain/v1",
          authority: req.delegation.authority,
          object: req.object,
          kind: "book",
          title: book.title.slice(0, 180),
          content: {
            format: "entries",
            entries,
            offset,
            hasMore,
            totalEntries: page.total,
          },
        };
      }
      const section = store.readSection(scope, {
        bookId: book.bookId,
        sectionId: req.entry,
      });
      if (!section) {
        throw new CognitiveOperationRejection({ code: "not_found", detail: "章节不存在。" });
      }
      const fullSection = store.readSection(scope, {
        bookId: book.bookId,
        sectionId: section.sectionId,
        offset: 0,
        limit: 120_000,
      })!;
      const charStart = Math.max(0, Math.min(req.offset ?? 0, fullSection.totalChars));
      const requestedChars = Math.max(1, Math.min(req.limit ?? req.maxBytes, req.maxBytes));
      let slice = fullSection.plainText.slice(charStart, charStart + requestedChars);
      // Enforce exact UTF-8 byte ceiling against req.maxBytes.
      const encoder = new TextEncoder();
      while (slice.length > 0 && encoder.encode(slice).byteLength > req.maxBytes) {
        slice = slice.slice(0, Math.max(0, Math.floor(slice.length * 0.85)));
      }
      const end = charStart + slice.length;
      const hasMore = end < fullSection.totalChars;
      return {
        protocol: "morphz-domain/v1",
        authority: req.delegation.authority,
        object: req.object,
        kind: "book",
        title: `${book.title} · ${section.title}`.slice(0, 180),
        content: {
          format: "text",
          text: slice,
          offset: charStart,
          end,
          totalCharacters: fullSection.totalChars,
          hasMore,
          location: {
            sectionId: section.sectionId,
            sectionIndex: section.sectionIndex,
            title: section.title,
          },
        },
      };
    },
  });

  return {
    ...app,
    store,
    close() {
      closed = true;
      if (backfillTimer) {
        clearImmediate(backfillTimer);
        backfillTimer = null;
      }
      ledger.close?.();
      store.close();
    },
  };
}
