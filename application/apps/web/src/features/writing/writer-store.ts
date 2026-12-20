import { z } from "zod";
import type {
  WritingDraft,
  WritingStore,
} from "../../../../writing/public/app.mjs";
import { applicationCall, RequestError } from "../../application-transport.js";
import { scopedStorage } from "../../local-preferences.js";
import { contentCursorFor, platformContentSchema } from "../../platform-client.js";
import { t } from "../../i18n/index.js";

const original = z.object({
  contentId: z.string(),
  projectId: z.string(),
  revision: z.number().int().positive(),
  title: z.string(),
  markdown: z.string(),
  createdAt: z.string(),
  sourceAppId: z.string().nullable().optional(),
});
const receipt = z.object({
  contentId: z.string(),
  versionRef: z.string().regex(/^[1-9][0-9]*$/u),
  receiptId: z.string(),
});

export type PlatformWritingStoreOptions = {
  globalLibrary?: () => boolean;
  projectTitles?: () => ReadonlyMap<string, string>;
  allowedDocumentIds?: () => ReadonlySet<string>;
  onSaved?: () => void;
};

export function platformWritingStore(
  projectId: string,
  scope: string,
  viewId: string,
  options: PlatformWritingStoreOptions = {},
): WritingStore {
  const preferences = scopedStorage(scope + ":writing:" + projectId);
  const draftKey = "unconfirmed:" + viewId;
  const stagedKey = "unsubmitted:" + viewId;
  const stagedRecord = () =>
    preferences.readLocal<WritingDraft | null>(stagedKey, null);
  const draftRecord = () =>
    preferences.readLocal<{ draft: WritingDraft; conflict?: boolean } | null>(
      draftKey,
      null,
    );
  const clear = (draft: WritingDraft) => {
    const current = draftRecord();
    if (current?.draft.command === draft.command)
      preferences.removeLocal(draftKey);
  };
  const clearStaged = (draft: WritingDraft, originalId = draft.id) => {
    const latest = stagedRecord();
    if (
      latest?.id === originalId &&
      latest.title === draft.title &&
      latest.text === draft.text
    )
      preferences.removeLocal(stagedKey);
  };
  async function write(draft: WritingDraft) {
    const title = draft.title.trim() || t("script.writing.untitled");
    const parameters = {
      commandId: draft.command,
      title,
      markdown: draft.text,
    };
    const result = receipt.parse(
      draft.revision === 0
        ? await applicationCall("documents.create", {
            ...parameters,
            projectId,
            objectId: draft.id,
            sourceAppId: "morphz.writing",
          })
        : await applicationCall("documents.revise", {
            ...parameters,
            contentId: draft.id,
            expectedRevision: draft.revision,
          }),
    );
    return {
      id: result.contentId,
      revision: Number(result.versionRef),
      title,
      ...(draft.revision === 0 ? { projectId } : {}),
    };
  }
  return {
    close() {},
    stage(draft) {
      preferences.writeLocal(stagedKey, draft);
    },
    async pendingDraft() {
      return stagedRecord() ?? draftRecord()?.draft ?? null;
    },
    titleSearch: true,
    async list(after, count = 20, query = "") {
      const isGlobal = options.globalLibrary?.() ?? false;
      const titles = options.projectTitles?.();
      const page = z.array(platformContentSchema).parse(
        await applicationCall("content.list", {
          ...(!isGlobal ? { projectId } : {}),
          kind: "document",
          appId: "morphz.objects",
          sourceAppId: "morphz.writing",
          availability: "available",
          archived: "exclude",
          sort: "updated",
          ...(query ? { query } : {}),
          limit: count + 1,
          ...(after ? { before: after } : {}),
        }),
      );
      const rows = page.slice(0, count);
      const edge = rows.at(-1);
      return {
        entries: rows.map((row) => {
          const projectTitle = titles?.get(row.projectId);
          return {
            id: row.id,
            revision: row.revision,
            title: row.title,
            updatedAt: Date.parse(row.createdAt),
            modifiedAt: Date.parse(row.updatedAt),
            projectId: row.projectId,
            ...(projectTitle ? { projectTitle } : {}),
            ...(row.pinnedAt ? { pinnedAt: row.pinnedAt } : {}),
            ...(row.previewExcerpt ? { previewExcerpt: row.previewExcerpt } : {}),
          };
        }),
        next:
          edge && page.length > count
            ? contentCursorFor(edge, { sort: "updated", archived: "exclude" })
            : null,
      };
    },
    async read(id) {
      try {
        const version = original.parse(
          await applicationCall("documents.read", { contentId: id }),
        );
        const isGlobal = options.globalLibrary?.() ?? false;
        const allowed = options.allowedDocumentIds?.().has(id) ?? false;
        if (
          version.contentId !== id ||
          (!allowed && version.sourceAppId !== "morphz.writing") ||
          (!isGlobal && !allowed && version.projectId !== projectId)
        )
          return null;
        const projectTitle = options.projectTitles?.().get(version.projectId);
        return {
          id,
          revision: version.revision,
          title: version.title,
          text: version.markdown,
          projectId: version.projectId,
          ...(projectTitle ? { projectTitle } : {}),
        };
      } catch (error) {
        if (error instanceof RequestError && error.status === 404) return null;
        throw error;
      }
    },
    async save(draft) {
      const originalId = draft.id;
      const prior = draftRecord();
      if (prior?.draft.id === draft.id && !prior.conflict) {
        // Recover the previous exact command before editing its confirmed
        // revision. No new ID is used for an uncertain result.
        let published;
        try {
          published = await write(prior.draft);
        } catch (error) {
          if (error instanceof RequestError && error.status === 409) {
            preferences.writeLocal(draftKey, { draft: prior.draft, conflict: true });
            return { status: "conflict" };
          }
          throw error;
        }
        if (
          prior.draft.text === draft.text &&
          prior.draft.title === draft.title
        ) {
          clear(prior.draft);
          clearStaged(draft);
          options.onSaved?.();
          return { status: "saved", record: published };
        }
        draft = { ...draft, id: published.id, revision: published.revision };
      }
      preferences.writeLocal(draftKey, { draft });
      try {
        const record = await write(draft);
        clear(draft);
        clearStaged(draft, originalId);
        options.onSaved?.();
        return { status: "saved", record };
      } catch (error) {
        if (error instanceof RequestError && error.status === 409) {
          preferences.writeLocal(draftKey, { draft, conflict: true });
          return { status: "conflict" };
        }
        throw error;
      }
    },
    async recovery(id) {
      const staged = stagedRecord();
      if (staged?.id === id) return staged;
      const prior = draftRecord();
      return prior?.draft.id === id ? prior.draft : null;
    },
    async removeRecovery(draft) {
      clear(draft);
      clearStaged(draft);
    },
    async preference(key, value) {
      if (value === undefined) return preferences.readLocal(key, undefined);
      preferences.writeLocal(key, value);
    },
  };
}
