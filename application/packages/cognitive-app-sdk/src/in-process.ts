import { z } from "zod";

/**
 * Pure SDK v1 contracts for Layer 2 Morphz cognitive apps.
 * Contains only schema-validated data types and bounded helpers; holds no
 * Host, Runtime, storage or UI authority.
 */

export const inProcessSdkLimits = {
  maxPrivateStoreBytes: 65_536,
  maxDirEntriesPerPage: 100,
  maxFileLinesPerRead: 500,
  maxFileBytesPerRead: 262_144,
  maxEditableFileBytes: 524_288,
  maxGitStatusEntriesPerPage: 100,
  maxDiffBytesPerRead: 262_144,
  maxWorktreesPerRepo: 32,
} as const;

export const appInvalidationReasonSchema = z.enum([
  "command-committed",
  "workspace-changed",
  "access-changed",
  "project-switched",
]);
export type AppInvalidationReason = z.infer<typeof appInvalidationReasonSchema>;

export const appInvalidationEventSchema = z
  .object({
    reason: appInvalidationReasonSchema,
    domains: z.array(z.string().min(1).max(64)).min(1).max(16),
    projectId: z.string().min(1).max(128).optional(),
    grantId: z.string().min(1).max(128).optional(),
    paths: z.array(z.string().min(1).max(1024)).max(64).optional(),
    accessChanged: z.boolean().default(false),
    at: z.string().min(1).max(64),
  })
  .strict();
export type AppInvalidationEvent = z.infer<typeof appInvalidationEventSchema>;

export type AppInvalidationListener = (event: AppInvalidationEvent) => void;

export interface AppInvalidationBus {
  publish(event: AppInvalidationEvent): void;
  subscribe(listener: AppInvalidationListener): () => void;
}

export interface AppPrivateStore {
  get<T>(key: string, schema: z.ZodType<T>): T | null;
  set<T>(key: string, value: T, schema: z.ZodType<T>): void;
  remove(key: string): void;
  clear(): void;
}

export const workspaceDirEntryKindSchema = z.enum(["file", "directory"]);
export type WorkspaceDirEntryKind = z.infer<typeof workspaceDirEntryKindSchema>;

export const workspaceDirEntrySchema = z
  .object({
    name: z.string().min(1).max(255),
    path: z.string().min(1).max(4096),
    kind: workspaceDirEntryKindSchema,
    sizeBytes: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();
export type WorkspaceDirEntry = z.infer<typeof workspaceDirEntrySchema>;

export const workspaceDirPageSchema = z
  .object({
    grantId: z.string().min(1).max(128),
    relativePath: z.string().max(4096),
    entries: z.array(workspaceDirEntrySchema).max(inProcessSdkLimits.maxDirEntriesPerPage),
    hasMore: z.boolean(),
    nextCursor: z.string().min(1).max(1024).nullable(),
  })
  .strict();
export type WorkspaceDirPage = z.infer<typeof workspaceDirPageSchema>;

export const workspaceFileSliceSchema = z
  .object({
    grantId: z.string().min(1).max(128),
    path: z.string().min(1).max(4096),
    content: z.string().nullable(),
    startLine: z.number().int().positive(),
    endLine: z.number().int().nonnegative(),
    totalLines: z.number().int().nonnegative().nullable(),
    byteLength: z.number().int().nonnegative(),
    binary: z.boolean(),
    truncated: z.boolean(),
    hasMoreLines: z.boolean(),
    editable: z.boolean(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  })
  .strict();
export type WorkspaceFileSlice = z.infer<typeof workspaceFileSliceSchema>;

export const workspaceWriteResultSchema = z
  .object({
    grantId: z.string().min(1).max(128),
    path: z.string().min(1).max(4096),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    byteLength: z.number().int().nonnegative(),
  })
  .strict();
export type WorkspaceWriteResult = z.infer<typeof workspaceWriteResultSchema>;

export const workspaceGitChangeKindSchema = z.enum(["M", "A", "D", "R", "?"]);
export type WorkspaceGitChangeKind = z.infer<typeof workspaceGitChangeKindSchema>;

export const workspaceGitEntrySchema = z
  .object({
    path: z.string().min(1).max(4096),
    previousPath: z.string().min(1).max(4096).nullable().optional(),
    status: workspaceGitChangeKindSchema,
    staged: z.boolean(),
    unstaged: z.boolean(),
  })
  .strict();
export type WorkspaceGitEntry = z.infer<typeof workspaceGitEntrySchema>;

export const workspaceGitStatusSchema = z
  .object({
    grantId: z.string().min(1).max(128),
    isGitRepo: z.boolean(),
    branch: z.string().max(255).nullable(),
    ahead: z.number().int().nonnegative(),
    behind: z.number().int().nonnegative(),
    isLinkedWorktree: z.boolean(),
    entries: z
      .array(workspaceGitEntrySchema)
      .max(inProcessSdkLimits.maxGitStatusEntriesPerPage),
    hasMore: z.boolean(),
    nextCursor: z.string().min(1).max(4096).nullable(),
    truncated: z.boolean(),
  })
  .strict();
export type WorkspaceGitStatus = z.infer<typeof workspaceGitStatusSchema>;

export const workspaceGitDiffModeSchema = z.enum(["uncommitted", "branch"]);
export type WorkspaceGitDiffMode = z.infer<typeof workspaceGitDiffModeSchema>;

export const workspaceGitDiffSchema = z
  .object({
    grantId: z.string().min(1).max(128),
    path: z.string().min(1).max(4096),
    mode: workspaceGitDiffModeSchema,
    baseBranch: z.string().max(255).nullable().optional(),
    patch: z.string(),
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    binary: z.boolean(),
    truncated: z.boolean(),
  })
  .strict();
export type WorkspaceGitDiff = z.infer<typeof workspaceGitDiffSchema>;

export const workspaceWorktreeInfoSchema = z
  .object({
    path: z.string().min(1).max(4096),
    head: z.string().max(64).nullable(),
    branch: z.string().max(255).nullable(),
    detached: z.boolean(),
    isCurrent: z.boolean(),
  })
  .strict();
export type WorkspaceWorktreeInfo = z.infer<typeof workspaceWorktreeInfoSchema>;

export const workspaceWorktreeListSchema = z
  .object({
    grantId: z.string().min(1).max(128),
    isGitRepo: z.boolean(),
    worktrees: z
      .array(workspaceWorktreeInfoSchema)
      .max(inProcessSdkLimits.maxWorktreesPerRepo),
  })
  .strict();
export type WorkspaceWorktreeList = z.infer<typeof workspaceWorktreeListSchema>;

export interface WorkspaceCodeCapability {
  listDir(params: {
    grantId: string;
    relativePath?: string;
    cursor?: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<WorkspaceDirPage>;
  readFile(params: {
    grantId: string;
    relativePath: string;
    startLine?: number;
    maxLines?: number;
    maxBytes?: number;
    signal?: AbortSignal;
  }): Promise<WorkspaceFileSlice>;
  writeFile(params: {
    grantId: string;
    relativePath: string;
    content: string;
    expectedSha256: string;
    signal?: AbortSignal;
  }): Promise<WorkspaceWriteResult>;
  gitStatus(params: {
    grantId: string;
    cursor?: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<WorkspaceGitStatus>;
  gitDiff(params: {
    grantId: string;
    relativePath: string;
    mode: WorkspaceGitDiffMode;
    baseBranch?: string;
    maxBytes?: number;
    signal?: AbortSignal;
  }): Promise<WorkspaceGitDiff>;
  listWorktrees(params: {
    grantId: string;
    signal?: AbortSignal;
  }): Promise<WorkspaceWorktreeList>;
}

export const codeAppViewStateSchema = z
  .object({
    grantId: z.string().min(1).max(128).optional(),
    selectedPath: z.string().min(1).max(1024).optional(),
    paneMode: z.enum(["diff", "file"]).nullable().optional(),
  })
  .strict();
export type CodeAppViewState = z.infer<typeof codeAppViewStateSchema>;

export function measurePrivateStoreJsonBytes(value: unknown): number {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return 0;
  return new TextEncoder().encode(serialized).byteLength;
}
