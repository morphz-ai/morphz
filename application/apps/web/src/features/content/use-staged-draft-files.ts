import { useCallback, useState } from "react";
import { scopedStorage } from "../../local-preferences.js";
import { browserWorkspaceScope } from "../../../../../packages/browser-edge/src/client.js";
import { supportsBrowserEdgeStorage } from "../../../../../packages/browser-edge/src/identity.js";
import { openBrowserWorkspace } from "../../../../../packages/browser-edge/src/workspace.js";
import {
  browserWorkspaceSelection,
  executionFilesSchema,
} from "../../../../../packages/core/src/execution-files.js";
import type { WorkspaceClient } from "../../client.js";
import {
  stagedDraftOpfsPath,
  type StagedDraftAttachment,
} from "./staged-drafts.js";

/** Returns the stable per-session storage handle for staged document drafts. */
export function useStagedDraftStorage() {
  const [storage] = useState(() => scopedStorage());
  return storage;
}

/** Independent staged-draft file channel for new-document creation; works even
 * while another artifact or application instance is still referenced behind it. */
export function useStagedDraftFiles(
  client: WorkspaceClient,
  projectId: string | undefined,
  conversationId: string | undefined,
) {
  const boot = client.boot;
  const generation = boot?.csrfToken;
  const centerId = boot?.centerId;
  const principalId = boot?.principalId;
  const desktop = typeof window !== "undefined" ? window.morphzDesktop : undefined;
  const nativeFiles = desktop?.composerFiles;
  const desktopScope =
    projectId && conversationId && generation && nativeFiles
      ? { projectId, conversationId }
      : undefined;
  const browserAvailable =
    Boolean(centerId && principalId && projectId && conversationId && generation) &&
    Boolean(boot?.capabilities.browserEdge) &&
    supportsBrowserEdgeStorage() &&
    !desktop?.application;
  const browserScope =
    browserAvailable && centerId && principalId && projectId && conversationId
      ? browserWorkspaceScope({
          centerId,
          principalId,
          projectId,
          conversationId,
        })
      : undefined;

  const stageStagedDraftFile = useCallback(
    async (draftInput: {
      draftId: string;
      scopeProjectId: string;
      fileName: string;
      content: string;
    }): Promise<StagedDraftAttachment | null> => {
      if (!generation) return null;
      if (nativeFiles && desktopScope) {
        try {
          const staged = await nativeFiles.stageDraft(
            desktopScope,
            generation,
            draftInput.draftId,
            draftInput.fileName,
            draftInput.content,
          );
          const parsed = executionFilesSchema.parse([staged])[0];
          return parsed ? { mode: "desktop", file: parsed } : null;
        } catch {
          return null;
        }
      }
      if (browserScope) {
        try {
          const opfsPath = stagedDraftOpfsPath(draftInput.scopeProjectId);
          const workspace = await openBrowserWorkspace(browserScope);
          await workspace.write(
            opfsPath,
            new Blob([draftInput.content], {
              type: "text/markdown;charset=utf-8",
            }).stream() as ReadableStream<Uint8Array<ArrayBuffer>>,
            { replace: true },
          );
          const selection = browserWorkspaceSelection.parse({
            path: opfsPath,
            name: draftInput.fileName.slice(0, 180),
          });
          return { mode: "browser", selection };
        } catch {
          return null;
        }
      }
      return null;
    },
    [
      generation,
      nativeFiles,
      desktopScope?.projectId,
      desktopScope?.conversationId,
      browserScope,
    ],
  );

  const readStagedDraftFile = useCallback(
    async (draftInput: {
      draftId: string;
      scopeProjectId: string;
    }): Promise<{ content: string } | null> => {
      if (!generation) return null;
      if (nativeFiles && desktopScope) {
        try {
          const result = await nativeFiles.readDraft(
            desktopScope,
            generation,
            draftInput.draftId,
          );
          return result ? { content: result.content } : null;
        } catch {
          return null;
        }
      }
      if (browserScope) {
        try {
          const workspace = await openBrowserWorkspace(browserScope);
          const file = await workspace.file(
            stagedDraftOpfsPath(draftInput.scopeProjectId),
          );
          return { content: await file.text() };
        } catch {
          return null;
        }
      }
      return null;
    },
    [
      generation,
      nativeFiles,
      desktopScope?.projectId,
      desktopScope?.conversationId,
      browserScope,
    ],
  );

  const clearStagedDraftFile = useCallback(
    async (draftInput: {
      draftId: string;
      scopeProjectId: string;
    }): Promise<void> => {
      if (!generation) return;
      if (nativeFiles && desktopScope) {
        await nativeFiles
          .clearDraft(desktopScope, generation, draftInput.draftId)
          .catch(() => {});
        return;
      }
      if (browserScope) {
        try {
          const workspace = await openBrowserWorkspace(browserScope);
          await workspace.remove(
            stagedDraftOpfsPath(draftInput.scopeProjectId),
          );
        } catch {}
      }
    },
    [
      generation,
      nativeFiles,
      desktopScope?.projectId,
      desktopScope?.conversationId,
      browserScope,
    ],
  );

  return {
    stageStagedDraftFile,
    readStagedDraftFile,
    clearStagedDraftFile,
  };
}
