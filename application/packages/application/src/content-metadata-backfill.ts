import type { ObjectsStore } from "../../objects/src/store.js";
import type { PlatformStore } from "../../platform/src/store.js";
import type { ReaderStore } from "../../reader/src/store.js";
import { buildPreviewExcerpt } from "./document-service.js";

/** One-shot bounded startup backfill for historical content_entries metadata
 * (author_kind, preview_excerpt, byte_length) using keyset pagination on the
 * partial content_metadata_backfill index. Stops immediately on abort or when
 * the indexed slice is exhausted; never polls on a timer.
 */
export async function backfillHistoricalContentMetadata(request: {
  tenantId: string;
  platform: PlatformStore;
  objects: ObjectsStore;
  reader: ReaderStore;
  signal?: AbortSignal;
}): Promise<{ examined: number; updated: number }> {
  const { tenantId, platform, objects, reader, signal } = request;
  let afterContentId = "";
  let examined = 0;
  let updated = 0;

  while (!signal?.aborted) {
    const batch = await platform.listContentMetadataBackfillBatch(
      tenantId,
      afterContentId,
      50,
    );
    if (!batch.length || signal?.aborted) break;
    examined += batch.length;
    afterContentId = batch[batch.length - 1]!.contentId;

    const objectIds = batch
      .filter((row) => row.appId === "morphz.objects")
      .map((row) => row.appObjectId);
    const bookIds = batch
      .filter((row) => row.appId === "morphz.reader")
      .map((row) => row.appObjectId);

    const [objectsMeta, booksMeta] = await Promise.all([
      objectIds.length
        ? objects.readObjectsMetadataBatch(tenantId, objectIds)
        : Promise.resolve(new Map()),
      bookIds.length
        ? reader.readBooksMetadataBatch(tenantId, bookIds)
        : Promise.resolve(new Map()),
    ]);
    if (signal?.aborted) break;

    const actantIds = [...objectsMeta.values()].map(
      (meta) => meta.createdByActantId,
    );
    const actantKinds = actantIds.length
      ? await platform.resolveActantKinds(tenantId, actantIds)
      : new Map<string, "human" | "agent">();
    if (signal?.aborted) break;

    const patches: Array<{
      contentId: string;
      authorKind?: "human" | "agent" | "imported";
      previewExcerpt?: string | null;
      byteLength?: number;
    }> = [];

    for (const row of batch) {
      if (row.appId === "morphz.objects") {
        const meta = objectsMeta.get(row.appObjectId);
        if (!meta) continue;
        const nextAuthorKind: "human" | "agent" | "imported" = meta.hasSource
          ? "imported"
          : actantKinds.get(meta.createdByActantId) === "agent"
            ? "agent"
            : "human";
        const nextExcerpt = buildPreviewExcerpt(meta.previewText) ?? "";
        const nextBytes = meta.byteLength;
        if (
          nextAuthorKind !== row.authorKind ||
          nextExcerpt !== (row.previewExcerpt ?? null) ||
          nextBytes !== row.byteLength
        ) {
          patches.push({
            contentId: row.contentId,
            ...(nextAuthorKind !== row.authorKind
              ? { authorKind: nextAuthorKind }
              : {}),
            ...(nextExcerpt !== (row.previewExcerpt ?? null)
              ? { previewExcerpt: nextExcerpt }
              : {}),
            ...(nextBytes !== row.byteLength
              ? { byteLength: nextBytes }
              : {}),
          });
        }
      } else if (row.appId === "morphz.reader") {
        const meta = booksMeta.get(row.appObjectId);
        if (!meta) continue;
        const nextAuthorKind = "imported" as const;
        const nextExcerpt = buildPreviewExcerpt(meta.previewText) ?? "";
        const nextBytes = meta.byteLength;
        if (
          nextAuthorKind !== row.authorKind ||
          nextExcerpt !== (row.previewExcerpt ?? null) ||
          nextBytes !== row.byteLength
        ) {
          patches.push({
            contentId: row.contentId,
            ...(nextAuthorKind !== row.authorKind
              ? { authorKind: nextAuthorKind }
              : {}),
            ...(nextExcerpt !== (row.previewExcerpt ?? null)
              ? { previewExcerpt: nextExcerpt }
              : {}),
            ...(nextBytes !== row.byteLength
              ? { byteLength: nextBytes }
              : {}),
          });
        }
      }
    }

    if (patches.length && !signal?.aborted) {
      updated += await platform.patchContentMetadataBatch(tenantId, patches);
    }

    if (batch.length < 50) break;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  return { examined, updated };
}
