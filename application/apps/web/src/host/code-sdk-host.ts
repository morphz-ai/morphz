import type { z } from "zod";
import {
  inProcessSdkLimits,
  measurePrivateStoreJsonBytes,
  type AppInvalidationBus,
  type AppInvalidationEvent,
  type AppInvalidationListener,
  type AppPrivateStore,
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
    gitDiff({ grantId, relativePath, mode, baseBranch, maxBytes, signal }) {
      return call(
        "workspace-code.git-diff",
        {
          ...baseScope,
          grantId,
          relativePath,
          mode,
          ...(baseBranch !== undefined ? { baseBranch } : {}),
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
  };
}
