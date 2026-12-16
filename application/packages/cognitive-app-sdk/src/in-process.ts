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

export const workspaceGitDiffModeSchema = z.enum(["turn", "uncommitted", "branch"]);
export type WorkspaceGitDiffMode = z.infer<typeof workspaceGitDiffModeSchema>;

export const workspaceGitDiffSchema = z
  .object({
    grantId: z.string().min(1).max(128),
    path: z.string().min(1).max(4096),
    mode: workspaceGitDiffModeSchema,
    baseBranch: z.string().max(255).nullable().optional(),
    checkpointId: z.string().min(1).max(128).nullable().optional(),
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
    worktreeId: z.string().min(1).max(64),
    path: z.string().min(1).max(4096),
    name: z.string().min(1).max(255),
    head: z.string().max(64).nullable(),
    branch: z.string().max(255).nullable(),
    detached: z.boolean(),
    isCurrent: z.boolean(),
    isMain: z.boolean(),
    dirtyCount: z.number().int().nonnegative().optional(),
    ahead: z.number().int().nonnegative().optional(),
    behind: z.number().int().nonnegative().optional(),
    locked: z.boolean().optional(),
    prunable: z.boolean().optional(),
    grantId: z.string().min(1).max(128).nullable().optional(),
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

export const codeWorkspaceGrantSummarySchema = z
  .object({
    grantId: z.string().min(1).max(128),
    name: z.string().min(1).max(255),
    path: z.string().min(1).max(4096),
    scope: z.enum(["project", "conversation"]),
    projectId: z.string().min(1).max(128),
    conversationId: z.string().min(1).max(128).nullable().optional(),
  })
  .strict();
export type CodeWorkspaceGrantSummary = z.infer<typeof codeWorkspaceGrantSummarySchema>;

export const codeWorkspaceEntrySchema = z
  .object({
    kind: z.enum(["project", "quick"]),
    projectId: z.string().min(1).max(128),
    projectTitle: z.string().min(1).max(255),
    contextMode: z.enum(["shared", "isolated"]),
    conversationId: z.string().min(1).max(128),
    grants: z.array(codeWorkspaceGrantSummarySchema).max(32),
  })
  .strict();
export type CodeWorkspaceEntry = z.infer<typeof codeWorkspaceEntrySchema>;

export const codeWorkspaceListSchema = z
  .object({
    workspaces: z.array(codeWorkspaceEntrySchema).max(64),
  })
  .strict();
export type CodeWorkspaceList = z.infer<typeof codeWorkspaceListSchema>;

export const codePromoteToProjectResultSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectTitle: z.string().min(1).max(255),
    contextMode: z.enum(["shared", "isolated"]),
    conversationId: z.string().min(1).max(128),
    grantId: z.string().min(1).max(128),
  })
  .strict();
export type CodePromoteToProjectResult = z.infer<typeof codePromoteToProjectResultSchema>;

export const codeCreateWorktreeResultSchema = z
  .object({
    grantId: z.string().min(1).max(128),
    projectId: z.string().min(1).max(128),
    conversationId: z.string().min(1).max(128).nullable().optional(),
    worktree: workspaceWorktreeInfoSchema,
  })
  .strict();
export type CodeCreateWorktreeResult = z.infer<typeof codeCreateWorktreeResultSchema>;

export const codeRemoveWorktreeResultSchema = z
  .object({
    removed: z.boolean(),
    worktreeId: z.string().min(1).max(64),
    revokedGrantId: z.string().min(1).max(128).nullable().optional(),
  })
  .strict();
export type CodeRemoveWorktreeResult = z.infer<typeof codeRemoveWorktreeResultSchema>;

export const codeConflictingThreadSchema = z
  .object({
    inputId: z.string().min(1).max(128),
    threadId: z.string().min(1).max(128).nullable().optional(),
    title: z.string().min(1).max(255),
    status: z.enum(["running", "completed"]),
  })
  .strict();
export type CodeConflictingThread = z.infer<typeof codeConflictingThreadSchema>;

export const codeTurnCheckpointSchema = z
  .object({
    checkpointId: z.string().min(1).max(128),
    projectId: z.string().min(1).max(128),
    conversationId: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(128),
    contextId: z.string().min(1).max(128),
    inputId: z.string().min(1).max(128),
    rootId: z.string().min(1).max(128),
    grantId: z.string().min(1).max(128),
    isGitRepo: z.boolean(),
    hasChanges: z.boolean(),
    filesChanged: z.number().int().nonnegative(),
    addedLines: z.number().int().nonnegative(),
    removedLines: z.number().int().nonnegative(),
    cognitiveAvailable: z.boolean(),
    cognitiveReason: z.string().max(512).nullable().optional(),
    concurrentConflict: z.boolean(),
    conflictingThreads: z.array(codeConflictingThreadSchema).max(16),
    createdAt: z.string().min(1).max(64),
    updatedAt: z.string().min(1).max(64),
  })
  .strict();
export type CodeTurnCheckpoint = z.infer<typeof codeTurnCheckpointSchema>;

export const codeTurnCheckpointPageSchema = z
  .object({
    items: z.array(codeTurnCheckpointSchema).max(50),
    hasMore: z.boolean(),
    nextCursor: z.string().min(1).max(256).nullable(),
  })
  .strict();
export type CodeTurnCheckpointPage = z.infer<typeof codeTurnCheckpointPageSchema>;

export const codeTurnDiffFileSchema = z
  .object({
    path: z.string().min(1).max(4096),
    previousPath: z.string().min(1).max(4096).nullable().optional(),
    status: workspaceGitChangeKindSchema,
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
  })
  .strict();
export type CodeTurnDiffFile = z.infer<typeof codeTurnDiffFileSchema>;

export const codeTurnDiffFilesPageSchema = z
  .object({
    grantId: z.string().min(1).max(128),
    checkpointId: z.string().min(1).max(128),
    isGitRepo: z.boolean(),
    entries: z.array(codeTurnDiffFileSchema).max(inProcessSdkLimits.maxGitStatusEntriesPerPage),
    hasMore: z.boolean(),
    nextCursor: z.string().min(1).max(1024).nullable(),
  })
  .strict();
export type CodeTurnDiffFilesPage = z.infer<typeof codeTurnDiffFilesPageSchema>;

export const codeRewindModeSchema = z.enum(["dual", "files-only", "fork"]);
export type CodeRewindMode = z.infer<typeof codeRewindModeSchema>;

export const codeRewindTurnResultSchema = z
  .object({
    ok: z.boolean(),
    mode: codeRewindModeSchema,
    backupId: z.string().min(1).max(128).nullable().optional(),
    rewoundSessionId: z.string().min(1).max(128).nullable().optional(),
    rewoundContextId: z.string().min(1).max(128).nullable().optional(),
    newProjectId: z.string().min(1).max(128).nullable().optional(),
    newConversationId: z.string().min(1).max(128).nullable().optional(),
    newGrantId: z.string().min(1).max(128).nullable().optional(),
    forkBranch: z.string().max(255).nullable().optional(),
    conflictForkRequired: z.boolean().optional(),
    conflictingThreads: z.array(codeConflictingThreadSchema).max(16).optional(),
    message: z.string().max(512).nullable().optional(),
  })
  .strict();
export type CodeRewindTurnResult = z.infer<typeof codeRewindTurnResultSchema>;

export const codeUndoRewindResultSchema = z
  .object({
    restored: z.boolean(),
    backupId: z.string().min(1).max(128),
    grantId: z.string().min(1).max(128),
  })
  .strict();
export type CodeUndoRewindResult = z.infer<typeof codeUndoRewindResultSchema>;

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
    checkpointId?: string;
    maxBytes?: number;
    signal?: AbortSignal;
  }): Promise<WorkspaceGitDiff>;
  listWorktrees(params: {
    grantId: string;
    signal?: AbortSignal;
  }): Promise<WorkspaceWorktreeList>;
  listWorkspaces(params?: {
    signal?: AbortSignal;
  }): Promise<CodeWorkspaceList>;
  promoteToProject(params: {
    grantId: string;
    mode: "create" | "bind";
    title?: string;
    projectId?: string;
    contextMode?: "shared" | "isolated";
    signal?: AbortSignal;
  }): Promise<CodePromoteToProjectResult>;
  createWorktree(params: {
    grantId: string;
    branch: string;
    baseRef?: string;
    destinationPath?: string;
    fromCommitRef?: string;
    signal?: AbortSignal;
  }): Promise<CodeCreateWorktreeResult>;
  removeWorktree(params: {
    grantId: string;
    worktreeId: string;
    force?: boolean;
    signal?: AbortSignal;
  }): Promise<CodeRemoveWorktreeResult>;
  listTurnCheckpoints(params?: {
    grantId?: string;
    cursor?: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<CodeTurnCheckpointPage>;
  turnDiffFiles(params: {
    grantId: string;
    checkpointId: string;
    cursor?: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<CodeTurnDiffFilesPage>;
  rewindTurn(params: {
    grantId: string;
    checkpointId: string;
    mode: CodeRewindMode;
    commandId: string;
    forkBranch?: string;
    forkDestinationPath?: string;
    signal?: AbortSignal;
  }): Promise<CodeRewindTurnResult>;
  undoRewind(params: {
    backupId: string;
    commandId: string;
    signal?: AbortSignal;
  }): Promise<CodeUndoRewindResult>;
  revertFile?(params: {
    grantId: string;
    relativePath: string;
    targetId?: string;
    commandId: string;
    signal?: AbortSignal;
  }): Promise<{ reverted: boolean; backupId: string }>;
  revertHunk?(params: {
    grantId: string;
    relativePath: string;
    hunkIndex: number;
    expectedSha256?: string;
    targetId?: string;
    commandId: string;
    signal?: AbortSignal;
  }): Promise<{ reverted: boolean; afterSha256: string }>;
  detectVerifyCommands?(params: {
    grantId: string;
    targetId?: string;
    signal?: AbortSignal;
  }): Promise<readonly { id: string; label: string; command: string; source: string }[]>;
  runVerifyCommand?(params: {
    grantId: string;
    command: string;
    targetId?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{
    ok: boolean;
    exitCode: number | null;
    durationMs: number;
    outputTail: string;
    truncated: boolean;
    ranAt: string;
  }>;
  cleanupCheckpoints?(params: {
    grantId?: string;
    maxKeepRefs?: number;
    maxAgeDays?: number;
    signal?: AbortSignal;
  }): Promise<{ prunedRefs: number; prunedBackups: number; prunedRows: number }>;
}

export interface ConversationProjectionStream {
  listItems(params?: {
    cursor?: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<{
    items: readonly {
      id: string;
      role: "user" | "assistant" | "system" | "tool";
      timestamp: string;
      text: string;
      projectId: string | null;
    }[];
    nextCursor: string | null;
  }>;
  subscribe(
    onItem: (item: {
      id: string;
      role: "user" | "assistant" | "system" | "tool";
      timestamp: string;
      text: string;
      projectId: string | null;
    }) => void,
  ): () => void;
}

export interface InProcessAppHostContext {
  readonly appId: string;
  readonly version: string;
  readonly privateStore: AppPrivateStore;
  readonly invalidation: AppInvalidationBus;
  readonly conversationStream?: ConversationProjectionStream;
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
