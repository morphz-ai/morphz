import { z } from "zod";
import type { PlatformClient } from "../platform-client.js";
import type { ContentReadProjection } from "./content-reads.js";
import { t } from "../i18n/index.js";

const versionMetadataSchema = z.object({
  revision: z.number().int().positive(),
  title: z.string(),
  author: z.object({ principalId: z.string(), actantId: z.string() }),
  createdAt: z.string(),
});
const versionPageSchema = z.object({
  objectId: z.string(),
  contentId: z.string(),
  projectId: z.string(),
  versions: z.array(versionMetadataSchema).max(50),
  nextCursor: z.number().int().positive().nullable(),
});
export type ArtifactVersionMetadata = z.infer<typeof versionMetadataSchema>;
export type ArtifactVersionPage = z.infer<typeof versionPageSchema>;

/** History is a bounded, authorized metadata directory, not fabricated bodies.
 * Exact version payloads remain owned by resolveArtifact's existing cold read.
 */
export async function readArtifactVersionPage(
  ports: {
    platform: { readonly current: PlatformClient | null };
    current: { readonly current: ContentReadProjection | null };
    protectedReadGeneration: { readonly current: number };
  },
  contentId: string,
  beforeRevision?: number,
  signal?: AbortSignal,
): Promise<ArtifactVersionPage> {
  const source = ports.platform.current;
  const identity = ports.current.current?.csrfToken;
  const generation = ports.protectedReadGeneration.current;
  if (!source || !identity || source.boot.csrfToken !== identity)
    throw new Error(t("library.data.versionIdentityChanged"));
  if (
    beforeRevision !== undefined &&
    (!Number.isSafeInteger(beforeRevision) || beforeRevision < 1)
  )
    throw new Error(t("library.data.versionCursorInvalid"));
  const checkRead = () => {
    if (
      signal?.aborted ||
      ports.current.current?.csrfToken !== identity ||
      ports.protectedReadGeneration.current !== generation
    )
      throw new Error(t("library.data.versionScopeChanged"));
  };
  try {
    const entry = await source.getContent(contentId, signal);
    checkRead();
    if (entry.appId !== "morphz.objects" || entry.availability !== "available")
      throw new Error(t("library.data.versionOriginalUnavailable"));
    const page = versionPageSchema.parse(
      await source.objectVersions(
        contentId,
        { limit: 50, beforeRevision },
        signal,
      ),
    );
    checkRead();
    let previous = beforeRevision ?? Infinity;
    if (
      page.contentId !== contentId ||
      page.objectId !== entry.appObjectId ||
      page.projectId !== entry.projectId ||
      page.versions.some((version) => {
        const invalid = version.revision >= previous;
        previous = version.revision;
        return invalid;
      }) ||
      (page.nextCursor !== null &&
        page.nextCursor !== page.versions.at(-1)?.revision)
    )
      throw new Error(t("library.data.versionDirectoryChanged"));
    return page;
  } catch (error) {
    checkRead();
    throw error;
  }
}
