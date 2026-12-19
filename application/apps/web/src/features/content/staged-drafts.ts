import { draftKey, scopedStorage } from "../../local-preferences.js";
import { t } from "../../i18n/index.js";

type StoragePort = ReturnType<typeof scopedStorage>;

export const STAGED_DRAFT_CHANGED_EVENT = "morphz:staged-draft-changed";
export const STAGED_DRAFT_EXTERNAL_EVENT = "morphz:staged-draft-external";

export type StagedDocumentDraft = {
  draftId: string;
  scopeProjectId: string;
  targetProjectId: string;
  title: string;
  markdown: string;
  preview: string;
};

export type StagedDraftExternalDetail = {
  draftId: string;
  scopeProjectId: string;
  title: string;
  markdown: string;
};

type RawDocumentDraft = {
  title?: unknown;
  markdown?: unknown;
  projectId?: unknown;
};

export function stagedDraftStorageId(scopeProjectId: string): string {
  return draftKey("create-document:" + scopeProjectId);
}

export function stagedDraftPreview(markdown: string): string {
  const collapsed = markdown
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[`*_~>-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return "";
  return collapsed.length > 96 ? collapsed.slice(0, 96) + "…" : collapsed;
}

export function readStagedDocumentDraft(
  storage: StoragePort,
  scopeProjectId: string,
): StagedDocumentDraft | null {
  if (!scopeProjectId) return null;
  const draftId = stagedDraftStorageId(scopeProjectId);
  const raw = storage.readLocal<RawDocumentDraft>(draftId, {});
  const title = typeof raw?.title === "string" ? raw.title : "";
  const markdown = typeof raw?.markdown === "string" ? raw.markdown : "";
  if (!title.trim() && !markdown.trim()) return null;
  const targetProjectId =
    typeof raw?.projectId === "string" && raw.projectId.trim()
      ? raw.projectId
      : scopeProjectId;
  return {
    draftId,
    scopeProjectId,
    targetProjectId,
    title,
    markdown,
    preview: stagedDraftPreview(markdown),
  };
}

export function readStagedDocumentDrafts(
  storage: StoragePort,
  candidateProjectIds: readonly string[],
): StagedDocumentDraft[] {
  const seen = new Set<string>();
  const drafts: StagedDocumentDraft[] = [];
  for (const id of candidateProjectIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const draft = readStagedDocumentDraft(storage, id);
    if (draft) drafts.push(draft);
  }
  return drafts;
}

export function emitStagedDraftChanged(scopeProjectId: string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(STAGED_DRAFT_CHANGED_EVENT, {
      detail: { scopeProjectId },
    }),
  );
}

export function emitStagedDraftExternalUpdate(detail: StagedDraftExternalDetail) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(STAGED_DRAFT_EXTERNAL_EVENT, { detail }),
  );
}

export function discardStagedDocumentDraft(
  storage: StoragePort,
  scopeProjectId: string,
) {
  if (!scopeProjectId) return;
  const draftId = stagedDraftStorageId(scopeProjectId);
  storage.writeLocal(draftId, { title: "", markdown: "" });
  emitStagedDraftChanged(scopeProjectId);
}

export function stagedDraftFilename(title: string): string {
  const clean = title
    .replace(/[/\\:*?"<>|\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 48);
  return `${clean || t("library.common.defaultDraftTitle")}.md`;
}

export function stagedDraftDisplayTitle(fileName: string): string {
  const stripped = fileName.replace(/\.md$/i, "").trim();
  return stripped || t("library.common.defaultDraftTitle");
}

export function isStagedDraftExecutionFile(
  file: import("../../../../../packages/core/src/execution-files.js").ExecutionFile,
): boolean {
  if (file.kind === "machine") {
    return /[/\\]staged-drafts[/\\][a-f0-9]{32}\.md$/i.test(file.path);
  }
  if (file.kind === "browser-workspace") {
    return /^\/workspace\/drafts\/[^/]+\.md$/i.test(file.path);
  }
  return false;
}

export function stagedDraftOpfsPath(scopeProjectId: string): string {
  const safeId =
    scopeProjectId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "default";
  return `/workspace/drafts/${safeId}.md`;
}

export function serializeStagedDraftMarkdown(
  title: string,
  markdown: string,
): string {
  const singleLineTitle = title.replace(/[\r\n]+/g, " ").replace(/-->/g, "").trim();
  return `<!-- title: ${singleLineTitle} -->\n${markdown}`;
}

export function parseStagedDraftMarkdown(
  content: string,
  fallbackTitle: string,
): { title: string; markdown: string } {
  const matched = content.match(/^<!-- title: ([^\r\n]*) -->\r?\n([\s\S]*)$/);
  if (matched) {
    return {
      title: matched[1] ?? "",
      markdown: matched[2] ?? "",
    };
  }
  return {
    title: fallbackTitle,
    markdown: content,
  };
}

export type StagedDraftAttachment =
  | {
      mode: "desktop";
      file: import("../../../../../packages/core/src/execution-files.js").ExecutionFile;
    }
  | {
      mode: "browser";
      selection: import("../../../../../packages/core/src/execution-files.js").BrowserWorkspaceSelection;
    };

export function mergeStagedDraftIntoComposerDraft<
  T extends {
    executionFiles?: import("../../../../../packages/core/src/execution-files.js").ExecutionFile[];
    browserFiles?: import("../../../../../packages/core/src/execution-files.js").BrowserWorkspaceFile[];
    browserWorkspace?:
      | import("../../../../../packages/core/src/execution-files.js").BrowserWorkspaceSelection
      | import("../../../../../packages/core/src/execution-files.js").BrowserWorkspaceSelection[];
  },
>(
  draft: T,
  attachment: StagedDraftAttachment | null,
  explicitTargetId: string | undefined,
  fileLimit: number,
): T {
  if (!attachment) return draft;
  const workspaceList = Array.isArray(draft.browserWorkspace)
    ? draft.browserWorkspace
    : draft.browserWorkspace
      ? [draft.browserWorkspace]
      : [];
  const totalCount =
    (draft.executionFiles?.length ?? 0) +
    (draft.browserFiles?.length ?? 0) +
    workspaceList.length;
  if (totalCount >= fileLimit) return draft;
  if (attachment.mode === "desktop") {
    if (draft.browserFiles?.length || workspaceList.length) return draft;
    const existing = draft.executionFiles ?? [];
    if (existing.some((f) => f.targetId !== attachment.file.targetId))
      return draft;
    if (explicitTargetId && explicitTargetId !== attachment.file.targetId)
      return draft;
    if (
      existing.some(
        (f) =>
          f.kind === "machine" &&
          attachment.file.kind === "machine" &&
          f.path === attachment.file.path,
      )
    )
      return draft;
    return {
      ...draft,
      executionFiles: [...existing, attachment.file],
    };
  }
  if (draft.executionFiles?.some((f) => f.kind === "machine")) return draft;
  if (explicitTargetId && !explicitTargetId.startsWith("browser-edge-"))
    return draft;
  if (workspaceList.some((w) => w.path === attachment.selection.path))
    return draft;
  return {
    ...draft,
    browserWorkspace: [...workspaceList, attachment.selection],
  };
}
