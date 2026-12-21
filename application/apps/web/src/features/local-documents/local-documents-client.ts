import type {
  LocalDirectoryPage,
  LocalDocumentMark,
  LocalDocumentMarksCursor,
  LocalDocumentMarksPage,
  LocalDocumentOpenResult,
  LocalDocumentPromoteResult,
  LocalDocumentRecord,
  LocalDocumentsListCursor,
  LocalDocumentsPage,
  LocalDocumentWatchEvent,
  LocalDocumentWriteResult,
  LocalFileKind,
  LocalMarkColor,
} from "../../../../../packages/core/src/local-documents.js";
import type { ApplicationMethod } from "../../../../../packages/core/src/application-api.js";
import { t } from "../../i18n/index.js";

async function invokeLocalDocRpc<T>(
  method: ApplicationMethod,
  params: unknown,
  generation?: string,
): Promise<T> {
  const bridge = window.morphzDesktop?.application;
  if (!bridge) {
    throw new Error(t("localDocs.errors.desktopOnly"));
  }
  const reply = await bridge.invoke({
    id: crypto.randomUUID(),
    method,
    params,
    ...(generation ? { identityGeneration: generation } : {}),
  });
  if (!reply.ok) {
    throw new Error(reply.error.message || t("localDocs.errors.requestFailed"));
  }
  return reply.value as T;
}

export function isLocalDocumentsAvailable(): boolean {
  return Boolean(
    typeof window !== "undefined" &&
      window.morphzDesktop?.localDocuments &&
      window.morphzDesktop?.application,
  );
}

export function createLocalDocumentsClient(getGeneration: () => string | undefined) {
  const call = <T,>(method: ApplicationMethod, params?: unknown) =>
    invokeLocalDocRpc<T>(method, params, getGeneration());

  return {
    openById: (localDocId: string) =>
      call<LocalDocumentOpenResult>("local-documents.open-by-id", { localDocId }),
    openAuthorizedPath: (input: {
      path: string;
      projectId: string;
      dirLocalDocId?: string;
    }) =>
      call<LocalDocumentOpenResult>("local-documents.open-authorized-path", input),
    listDirectory: (input: {
      localDocId?: string;
      path?: string;
      offset?: number;
      limit?: number;
    }) =>
      call<LocalDirectoryPage>("local-documents.list-directory", input),
    write: (input: {
      localDocId: string;
      content: string;
      expectedSha256: string;
      force?: boolean;
    }) =>
      call<LocalDocumentWriteResult>("local-documents.write", input),
    rebindConfirm: (input: {
      targetLocalDocId: string;
      ephemeralLocalDocId: string;
    }) =>
      call<LocalDocumentOpenResult>("local-documents.rebind-confirm", input),
    listLibrary: (
      input: {
        projectId?: string;
        fileKind?: LocalFileKind;
        query?: string;
        starred?: boolean;
        archived?: boolean;
        tag?: string;
        cursor?: LocalDocumentsListCursor;
        limit?: number;
      } = {},
    ) => call<LocalDocumentsPage>("local-documents.list-library", input),
    listRecent: (
      input: {
        projectId?: string;
        cursor?: LocalDocumentsListCursor;
        limit?: number;
      } = {},
    ) => call<LocalDocumentsPage>("local-documents.list-recent", input),
    update: (input: {
      localDocId: string;
      inLibrary?: boolean;
      starred?: boolean;
      pinned?: boolean;
      archived?: boolean;
      title?: string;
      projectId?: string;
    }) => call<LocalDocumentRecord>("local-documents.update", input),
    removeFromLibrary: (localDocId: string) =>
      call<LocalDocumentRecord>("local-documents.remove-from-library", {
        localDocId,
      }),
    listTags: () => call<{ tags: string[] }>("local-documents.tags.list", {}),
    setTags: (localDocId: string, tags: string[]) =>
      call<LocalDocumentRecord>("local-documents.tags.set", {
        localDocId,
        tags,
      }),
    listMarks: (input: {
      localDocId: string;
      includeDeleted?: boolean;
      cursor?: LocalDocumentMarksCursor;
      limit?: number;
    }) => call<LocalDocumentMarksPage>("local-documents.marks.list", input),
    addMark: (input: {
      localDocId: string;
      color: LocalMarkColor;
      quote: string;
      note?: string;
      anchorStart: number;
      anchorEnd: number;
      anchorPrefix?: string;
      anchorSuffix?: string;
      anchorPage?: number | null;
      baseSha256?: string | null;
    }) => call<LocalDocumentMark>("local-documents.marks.add", input),
    updateMark: (input: {
      markId: string;
      color?: LocalMarkColor;
      note?: string;
    }) => call<LocalDocumentMark>("local-documents.marks.update", input),
    deleteMark: (markId: string) =>
      call<LocalDocumentMark>("local-documents.marks.delete", { markId }),
    restoreMark: (markId: string) =>
      call<LocalDocumentMark>("local-documents.marks.restore", { markId }),
    promote: (input: {
      localDocId: string;
      projectId: string;
      title?: string;
      copyMarks?: boolean;
    }) => call<LocalDocumentPromoteResult>("local-documents.promote", input),
    watch: (subscriptionId: string, localDocId: string) =>
      call<{ watching: boolean }>("local-documents.watch", {
        subscriptionId,
        localDocId,
      }),
    unwatch: (subscriptionId: string) =>
      call<{ watching: boolean }>("local-documents.unwatch", {
        subscriptionId,
      }),
    events: (afterSeq = 0) =>
      call<{
        latestSeq: number;
        truncated: boolean;
        events: LocalDocumentWatchEvent[];
      }>("local-documents.events", { afterSeq }),
  };
}

export type LocalDocumentsClient = ReturnType<typeof createLocalDocumentsClient>;
