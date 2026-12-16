import type { z } from "zod";
import {
  inProcessSdkLimits,
  measurePrivateStoreJsonBytes,
  type AppInvalidationBus,
  type AppInvalidationEvent,
  type AppInvalidationListener,
  type AppPrivateStore,
  type CodeCreateWorktreeResult,
  type CodePromoteToProjectResult,
  type CodeRemoveWorktreeResult,
  type CodeRewindTurnResult,
  type CodeTurnCheckpointPage,
  type CodeTurnDiffFilesPage,
  type CodeUndoRewindResult,
  type CodeWorkspaceList,
  type WorkspaceCodeCapability,
  type WorkspaceDirPage,
  type WorkspaceFileSlice,
  type WorkspaceGitDiff,
  type WorkspaceGitStatus,
  type WorkspaceWorktreeList,
  type WorkspaceWriteResult,
} from "../../../../packages/cognitive-app-sdk/src/in-process.js";
import type {
  ApplicationCallOptions,
  ApplicationMethod,
} from "../../../../packages/core/src/application-api.js";
import { applicationCall } from "../application-transport.js";

export type ApplicationCallFn = (
  method: ApplicationMethod,
  params?: unknown,
  options?: ApplicationCallOptions,
) => Promise<unknown>;

export function createCodeAppPrivateStore(
  centerId: string,
  principalId: string,
): AppPrivateStore {
  const prefix = `morphz:code-app:${centerId}:${principalId}:`;

  function fullKey(key: string) {
    return `${prefix}${key}`;
  }

  return {
    get<T>(key: string, schema: z.ZodType<T>): T | null {
      if (typeof window === "undefined") return null;
      try {
        const raw = window.localStorage.getItem(fullKey(key));
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        const result = schema.safeParse(parsed);
        return result.success ? result.data : null;
      } catch {
        return null;
      }
    },
    set<T>(key: string, value: T, schema: z.ZodType<T>): void {
      if (typeof window === "undefined") return;
      const checked = schema.parse(value);
      const bytes = measurePrivateStoreJsonBytes(checked);
      if (bytes > inProcessSdkLimits.maxPrivateStoreBytes) {
        throw new Error(
          `Code private store entry exceeds ${inProcessSdkLimits.maxPrivateStoreBytes} bytes.`,
        );
      }
      try {
        window.localStorage.setItem(fullKey(key), JSON.stringify(checked));
      } catch {
        // Quota failures never crash the foreground surface.
      }
    },
    remove(key: string): void {
      if (typeof window === "undefined") return;
      try {
        window.localStorage.removeItem(fullKey(key));
      } catch {
        // Ignore storage errors.
      }
    },
    clear(): void {
      if (typeof window === "undefined") return;
      try {
        const toDelete: string[] = [];
        for (let i = 0; i < window.localStorage.length; i++) {
          const item = window.localStorage.key(i);
          if (item && item.startsWith(prefix)) toDelete.push(item);
        }
        for (const item of toDelete) window.localStorage.removeItem(item);
      } catch {
        // Ignore storage errors.
      }
    },
  };
}

export function createAppInvalidationBus(): AppInvalidationBus {
  const listeners = new Set<AppInvalidationListener>();
  return {
    publish(event: AppInvalidationEvent) {
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          // Subscriber failures do not break other listeners.
        }
      }
    },
    subscribe(listener: AppInvalidationListener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function createWorkspaceCodeCapability(options: {
  projectId: string;
  conversationId?: string;
  call?: ApplicationCallFn;
}): WorkspaceCodeCapability {
  const call = options.call ?? applicationCall;
  const baseScope = {
    projectId: options.projectId,
    ...(options.conversationId
      ? { conversationId: options.conversationId }
      : {}),
  };

  return {
    listDir({ grantId, relativePath, cursor, limit, signal }) {
      return call(
        "workspace-code.list-dir",
        {
          ...baseScope,
          grantId,
          ...(relativePath !== undefined ? { relativePath } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        { signal },
      ) as Promise<WorkspaceDirPage>;
    },
    readFile({ grantId, relativePath, startLine, maxLines, maxBytes, signal }) {
      return call(
        "workspace-code.read-file",
        {
          ...baseScope,
          grantId,
          relativePath,
          ...(startLine !== undefined ? { startLine } : {}),
          ...(maxLines !== undefined ? { maxLines } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
        },
        { signal },
      ) as Promise<WorkspaceFileSlice>;
    },
    writeFile({ grantId, relativePath, content, expectedSha256, signal }) {
      return call(
        "workspace-code.write-file",
        {
          ...baseScope,
          grantId,
          relativePath,
          content,
          expectedSha256,
        },
        { signal },
      ) as Promise<WorkspaceWriteResult>;
    },
    gitStatus({ grantId, cursor, limit, signal }) {
      return call(
        "workspace-code.git-status",
        {
          ...baseScope,
          grantId,
          ...(cursor !== undefined ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        { signal },
      ) as Promise<WorkspaceGitStatus>;
    },
    gitDiff({ grantId, relativePath, mode, baseBranch, checkpointId, maxBytes, signal }) {
      return call(
        "workspace-code.git-diff",
        {
          ...baseScope,
          grantId,
          relativePath,
          mode,
          ...(baseBranch !== undefined ? { baseBranch } : {}),
          ...(checkpointId !== undefined ? { checkpointId } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
        },
        { signal },
      ) as Promise<WorkspaceGitDiff>;
    },
    listWorktrees({ grantId, signal }) {
      return call(
        "workspace-code.list-worktrees",
        {
          ...baseScope,
          grantId,
        },
        { signal },
      ) as Promise<WorkspaceWorktreeList>;
    },
    listWorkspaces(params) {
      return call(
        "workspace-code.list-workspaces",
        undefined,
        { signal: params?.signal },
      ) as Promise<CodeWorkspaceList>;
    },
    promoteToProject({ grantId, mode, title, projectId, contextMode, signal }) {
      return call(
        "workspace-code.promote-to-project",
        {
          ...baseScope,
          grantId,
          mode,
          ...(title !== undefined ? { title } : {}),
          ...(projectId !== undefined ? { targetProjectId: projectId } : {}),
          ...(contextMode !== undefined ? { contextMode } : {}),
        },
        { signal },
      ) as Promise<CodePromoteToProjectResult>;
    },
    createWorktree({ grantId, branch, baseRef, destinationPath, fromCommitRef, signal }) {
      return call(
        "workspace-code.create-worktree",
        {
          ...baseScope,
          grantId,
          branch,
          ...(baseRef !== undefined ? { baseRef } : {}),
          ...(destinationPath !== undefined ? { destinationPath } : {}),
          ...(fromCommitRef !== undefined ? { fromCommitRef } : {}),
        },
        { signal },
      ) as Promise<CodeCreateWorktreeResult>;
    },
    removeWorktree({ grantId, worktreeId, force, signal }) {
      return call(
        "workspace-code.remove-worktree",
        {
          ...baseScope,
          grantId,
          worktreeId,
          ...(force !== undefined ? { force } : {}),
        },
        { signal },
      ) as Promise<CodeRemoveWorktreeResult>;
    },
    listTurnCheckpoints(params) {
      return call(
        "workspace-code.list-turn-checkpoints",
        {
          ...baseScope,
          ...(params?.grantId !== undefined ? { grantId: params.grantId } : {}),
          ...(params?.cursor !== undefined ? { cursor: params.cursor } : {}),
          ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        },
        { signal: params?.signal },
      ) as Promise<CodeTurnCheckpointPage>;
    },
    turnDiffFiles({ grantId, checkpointId, cursor, limit, signal }) {
      return call(
        "workspace-code.turn-diff-files",
        {
          ...baseScope,
          grantId,
          checkpointId,
          ...(cursor !== undefined ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        { signal },
      ) as Promise<CodeTurnDiffFilesPage>;
    },
    rewindTurn({
      grantId,
      checkpointId,
      mode,
      commandId,
      forkBranch,
      forkDestinationPath,
      signal,
    }) {
      return call(
        "workspace-code.rewind-turn",
        {
          ...baseScope,
          grantId,
          checkpointId,
          mode,
          commandId,
          ...(forkBranch !== undefined ? { forkBranch } : {}),
          ...(forkDestinationPath !== undefined ? { forkDestinationPath } : {}),
        },
        { signal },
      ) as Promise<CodeRewindTurnResult>;
    },
    undoRewind({ backupId, commandId, signal }) {
      return call(
        "workspace-code.undo-rewind",
        {
          backupId,
          commandId,
        },
        { signal },
      ) as Promise<CodeUndoRewindResult>;
    },
    revertFile({ grantId, relativePath, targetId, commandId, signal }) {
      return call(
        "workspace-code.revert-file",
        {
          ...baseScope,
          grantId,
          relativePath,
          commandId,
          ...(targetId !== undefined ? { targetId } : {}),
        },
        { signal },
      ) as Promise<{ reverted: boolean; backupId: string }>;
    },
    revertHunk({ grantId, relativePath, hunkIndex, expectedSha256, targetId, commandId, signal }) {
      return call(
        "workspace-code.revert-hunk",
        {
          ...baseScope,
          grantId,
          relativePath,
          hunkIndex,
          commandId,
          ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
          ...(targetId !== undefined ? { targetId } : {}),
        },
        { signal },
      ) as Promise<{ reverted: boolean; afterSha256: string }>;
    },
    detectVerifyCommands({ grantId, targetId, signal }) {
      return call(
        "workspace-code.detect-verify-commands",
        {
          ...baseScope,
          grantId,
          ...(targetId !== undefined ? { targetId } : {}),
        },
        { signal },
      ) as Promise<readonly { id: string; label: string; command: string; source: string }[]>;
    },
    runVerifyCommand({ grantId, command, targetId, timeoutMs, signal }) {
      return call(
        "workspace-code.run-verify-command",
        {
          ...baseScope,
          grantId,
          command,
          ...(targetId !== undefined ? { targetId } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        },
        { signal },
      ) as Promise<{
        ok: boolean;
        exitCode: number | null;
        durationMs: number;
        outputTail: string;
        truncated: boolean;
        ranAt: string;
      }>;
    },
    cleanupCheckpoints(params) {
      return call(
        "workspace-code.cleanup-checkpoints",
        {
          ...baseScope,
          ...(params?.grantId !== undefined ? { grantId: params.grantId } : {}),
          ...(params?.maxKeepRefs !== undefined ? { maxKeepRefs: params.maxKeepRefs } : {}),
          ...(params?.maxAgeDays !== undefined ? { maxAgeDays: params.maxAgeDays } : {}),
        },
        { signal: params?.signal },
      ) as Promise<{ prunedRefs: number; prunedBackups: number; prunedRows: number }>;
    },
  };
}

export function createPlatformAppPrivateStore(options: {
  readonly appId: string;
  readonly scopeKey?: string;
  readonly call?: ApplicationCallFn;
}) {
  const call = options.call ?? applicationCall;
  const scopeKey = options.scopeKey ?? "default";
  return {
    async get<T>(key: string, schema: z.ZodType<T>): Promise<T | null> {
      const entry = (await call("app-private-store.get", {
        appId: options.appId,
        scopeKey,
        storeKey: key,
      })) as { valueJson?: string } | null;
      if (!entry || typeof entry.valueJson !== "string") return null;
      try {
        const parsed = schema.safeParse(JSON.parse(entry.valueJson));
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },
    async set<T>(key: string, value: T, schema: z.ZodType<T>): Promise<void> {
      const checked = schema.parse(value);
      const valueJson = JSON.stringify(checked);
      if (new TextEncoder().encode(valueJson).byteLength > inProcessSdkLimits.maxPrivateStoreBytes) {
        throw new Error(
          `Private store entry exceeds ${inProcessSdkLimits.maxPrivateStoreBytes} bytes.`,
        );
      }
      await call("app-private-store.set", {
        appId: options.appId,
        scopeKey,
        storeKey: key,
        valueJson,
      });
    },
    async remove(key: string): Promise<void> {
      await call("app-private-store.remove", {
        appId: options.appId,
        scopeKey,
        storeKey: key,
      });
    },
    list(params?: { readonly afterKey?: string; readonly limit?: number }) {
      return call("app-private-store.list", {
        appId: options.appId,
        scopeKey,
        ...(params?.afterKey !== undefined ? { afterKey: params.afterKey } : {}),
        ...(params?.limit !== undefined ? { limit: params.limit } : {}),
      });
    },
  };
}
