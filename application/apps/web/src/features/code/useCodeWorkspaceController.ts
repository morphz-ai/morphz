import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import type {
  AppInvalidationBus,
  AppPrivateStore,
  WorkspaceCodeCapability,
  WorkspaceGitDiffMode,
  WorkspaceGitEntry,
  WorkspaceGitStatus,
  WorkspaceWorktreeInfo,
} from "../../../../../packages/cognitive-app-sdk/src/in-process.js";
import { codeApplication } from "../../../../../packages/core/src/applications.js";
import type { LiveMessage } from "../../../../../packages/core/src/live-conversation.js";
import {
  directoryGrantSchema,
  type DirectoryGrant,
} from "../../../../../packages/core/src/local-files.js";
import { applicationCall } from "../../application-transport.js";
import { directoriesListCache } from "../../cache/workspace-caches.js";
import type { WorkspaceClient } from "../../client.js";
import {
  createAppInvalidationBus,
  createCodeAppPrivateStore,
  createWorkspaceCodeCapability,
} from "../../host/code-sdk-host.js";
import { isFileOperation } from "./code-timeline.js";

const selectedGrantStoreSchema = z.object({ grantId: z.string().min(1).max(128) }).strict();
const reviewedPathsStoreSchema = z.array(z.string().min(1).max(1024)).max(200);

export type CodePaneTarget = {
  kind: "diff" | "file";
  path: string;
  diffMode: WorkspaceGitDiffMode;
  revision: number;
};

export type CodeWorkspaceController = {
  projectId: string;
  conversationId?: string;
  capability: WorkspaceCodeCapability;
  invalidationBus: AppInvalidationBus;
  privateStore: AppPrivateStore;
  supported: boolean;
  canChooseDirectory: boolean;
  choosingDirectory: boolean;
  grants: DirectoryGrant[];
  selectedGrantId: string | null;
  selectedGrant: DirectoryGrant | null;
  selectGrant: (grantId: string | null) => void;
  chooseDirectory: () => Promise<void>;
  refreshDirectories: () => Promise<DirectoryGrant[]>;
  gitStatus: WorkspaceGitStatus | null;
  gitLoading: boolean;
  gitError: string;
  loadingMoreChanges: boolean;
  worktrees: WorkspaceWorktreeInfo[];
  refreshWorkspaceStatus: () => Promise<void>;
  loadMoreChanges: () => Promise<void>;
  focusedThreadId: string | null;
  setFocusedThreadId: (threadId: string | null) => void;
  touchedPathsForFocusedThread: ReadonlySet<string>;
  reviewedPaths: ReadonlySet<string>;
  toggleReviewed: (path: string) => void;
  openedPane: CodePaneTarget | null;
  openDiff: (path: string, mode?: WorkspaceGitDiffMode) => void;
  openFile: (path: string) => void;
  closePane: () => void;
  markFileWritten: (path: string) => void;
  codeHarnessReady: boolean;
  inspectorOpen: boolean;
  openInspectorWorkspace: () => void;
};

function normalizePathRelativeToGrant(
  rawPath: string,
  grantPath: string,
): string | null {
  const cleaned = rawPath.trim().replaceAll("\\", "/");
  if (!cleaned) return null;
  const grantNorm = grantPath.replaceAll("\\", "/").replace(/\/+$/, "");
  if (cleaned === grantNorm) return null;
  if (cleaned.startsWith(grantNorm + "/")) {
    return cleaned.slice(grantNorm.length + 1);
  }
  if (cleaned.startsWith("./")) return cleaned.slice(2);
  if (cleaned.startsWith("/")) return null;
  return cleaned;
}

function extractFilePathsFromTool(
  tool: NonNullable<LiveMessage["tool"]>,
  grantPath: string | null,
): string[] {
  if (!isFileOperation(tool) || !tool.arguments) return [];
  try {
    const parsed = JSON.parse(tool.arguments) as Record<string, unknown>;
    const rawPath =
      typeof parsed?.path === "string"
        ? parsed.path
        : typeof parsed?.file_path === "string"
          ? parsed.file_path
          : "";
    if (!rawPath) return [];
    const rel = grantPath
      ? normalizePathRelativeToGrant(rawPath, grantPath)
      : rawPath.replace(/^\.\//, "");
    return rel ? [rel] : [];
  } catch {
    return [];
  }
}

export function useCodeWorkspaceController(options: {
  client: WorkspaceClient;
  projectId: string;
  conversationId?: string;
  messages: readonly LiveMessage[];
  knownGrants?: readonly DirectoryGrant[];
  canAuthorizeDirectories: boolean;
  codeActive: boolean;
  sidebarExpanded: boolean;
  inspectorCodeVisible: boolean;
  onNotice?: (message: string) => void;
  onOpenCodeApp?: () => void;
  onOpenInspectorWorkspace?: () => void;
}): CodeWorkspaceController {
  const {
    client,
    projectId,
    conversationId,
    messages,
    knownGrants,
    canAuthorizeDirectories,
    codeActive,
    sidebarExpanded,
    inspectorCodeVisible,
    onNotice,
    onOpenCodeApp,
    onOpenInspectorWorkspace,
  } = options;

  const boot = client.boot;
  const supported = Boolean(boot?.capabilities.localFiles);
  const canChooseDirectory = Boolean(
    canAuthorizeDirectories &&
      typeof window !== "undefined" &&
      window.morphzDesktop?.directories,
  );
  const centerId = boot?.centerId ?? "default";
  const principalId = boot?.principalId ?? "default";
  const scopeKey = conversationId ? `${projectId}:${conversationId}` : `${projectId}:project`;
  const cacheKey = `${boot?.csrfToken ?? "anon"}:${scopeKey}`;

  const privateStore = useMemo(
    () => createCodeAppPrivateStore(centerId, principalId),
    [centerId, principalId],
  );
  const invalidationBus = useMemo(() => createAppInvalidationBus(), []);
  const capability = useMemo(
    () =>
      createWorkspaceCodeCapability({
        projectId,
        conversationId,
      }),
    [projectId, conversationId],
  );

  const codeHarnessReady = useMemo(() => {
    const req = codeApplication.harness;
    if (!req) return true;
    const loaded = boot?.runtime.harnesses ?? [];
    return loaded.some((h) => h.id === req.id && h.version === req.version);
  }, [boot?.runtime.harnesses]);

  const [grants, setGrants] = useState<DirectoryGrant[]>(() => {
    if (knownGrants?.length) return [...knownGrants];
    return directoriesListCache.lists.get(cacheKey) ?? [];
  });
  const [choosingDirectory, setChoosingDirectory] = useState(false);

  useEffect(() => {
    if (knownGrants !== undefined) {
      setGrants([...knownGrants]);
    }
  }, [knownGrants]);

  const refreshDirectories = useCallback(async (): Promise<DirectoryGrant[]> => {
    if (!supported) {
      setGrants([]);
      return [];
    }
    const payload = conversationId
      ? { projectId, conversationId }
      : { projectId };
    const list = z
      .array(directoryGrantSchema)
      .parse(await applicationCall("directories.list", payload));
    directoriesListCache.lists.set(cacheKey, list);
    setGrants(list);
    return list;
  }, [supported, projectId, conversationId, cacheKey]);

  const hasVisibleConsumer = codeActive || sidebarExpanded || inspectorCodeVisible;
  const dirLoadedRef = useRef<string>("");

  useEffect(() => {
    if (!hasVisibleConsumer || !supported) return;
    if (dirLoadedRef.current === cacheKey) return;
    dirLoadedRef.current = cacheKey;
    const cached = directoriesListCache.lists.get(cacheKey);
    if (cached) {
      setGrants(cached);
      return;
    }
    void refreshDirectories().catch(() => {
      dirLoadedRef.current = "";
    });
  }, [hasVisibleConsumer, supported, cacheKey, refreshDirectories]);

  const [selectedGrantId, setSelectedGrantId] = useState<string | null>(() => {
    return (
      privateStore.get(`selected-grant:${scopeKey}`, selectedGrantStoreSchema)
        ?.grantId ?? null
    );
  });

  useEffect(() => {
    const saved =
      privateStore.get(`selected-grant:${scopeKey}`, selectedGrantStoreSchema)
        ?.grantId ?? null;
    setSelectedGrantId((prev) => prev ?? saved);
  }, [privateStore, scopeKey]);

  useEffect(() => {
    if (!grants.length) {
      if (selectedGrantId !== null) setSelectedGrantId(null);
      return;
    }
    if (!selectedGrantId || !grants.some((g) => g.grantId === selectedGrantId)) {
      const nextId = grants[0]!.grantId;
      setSelectedGrantId(nextId);
      privateStore.set(
        `selected-grant:${scopeKey}`,
        { grantId: nextId },
        selectedGrantStoreSchema,
      );
    }
  }, [grants, selectedGrantId, privateStore, scopeKey]);

  const selectedGrant = useMemo(
    () => grants.find((g) => g.grantId === selectedGrantId) ?? null,
    [grants, selectedGrantId],
  );

  const selectGrant = useCallback(
    (grantId: string | null) => {
      setSelectedGrantId(grantId);
      if (grantId) {
        privateStore.set(
          `selected-grant:${scopeKey}`,
          { grantId },
          selectedGrantStoreSchema,
        );
      } else {
        privateStore.remove(`selected-grant:${scopeKey}`);
      }
      setOpenedPane(null);
    },
    [privateStore, scopeKey],
  );

  const [focusedThreadId, setFocusedThreadId] = useState<string | null>(null);
  const [openedPane, setOpenedPane] = useState<CodePaneTarget | null>(null);

  const [reviewedList, setReviewedList] = useState<string[]>([]);
  useEffect(() => {
    if (!selectedGrantId) {
      setReviewedList([]);
      return;
    }
    setReviewedList(
      privateStore.get(`reviewed:${selectedGrantId}`, reviewedPathsStoreSchema) ??
        [],
    );
  }, [privateStore, selectedGrantId]);

  const reviewedPaths = useMemo(() => new Set(reviewedList), [reviewedList]);

  const toggleReviewed = useCallback(
    (path: string) => {
      if (!selectedGrantId) return;
      setReviewedList((prev) => {
        const next = new Set(prev);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        const bounded = [...next].slice(0, 200);
        privateStore.set(
          `reviewed:${selectedGrantId}`,
          bounded,
          reviewedPathsStoreSchema,
        );
        return bounded;
      });
    },
    [privateStore, selectedGrantId],
  );

  const [gitStatus, setGitStatus] = useState<WorkspaceGitStatus | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState("");
  const [loadingMoreChanges, setLoadingMoreChanges] = useState(false);
  const [worktrees, setWorktrees] = useState<WorkspaceWorktreeInfo[]>([]);

  const statusVisible = codeActive || sidebarExpanded || inspectorCodeVisible;
  const staleStatusRef = useRef(true);
  const statusAbortRef = useRef<AbortController | null>(null);

  const refreshWorkspaceStatus = useCallback(async () => {
    if (!supported || !selectedGrantId || !statusVisible) return;
    statusAbortRef.current?.abort();
    const ac = new AbortController();
    statusAbortRef.current = ac;
    setGitLoading(true);
    setGitError("");
    try {
      const [status, wtList] = await Promise.all([
        capability.gitStatus({ grantId: selectedGrantId, signal: ac.signal }),
        capability
          .listWorktrees({ grantId: selectedGrantId, signal: ac.signal })
          .catch(() => null),
      ]);
      if (ac.signal.aborted) return;
      setGitStatus(status);
      if (wtList) setWorktrees(wtList.worktrees);
      staleStatusRef.current = false;
    } catch (error) {
      if (ac.signal.aborted) return;
      setGitError(error instanceof Error ? error.message : "读取工作区状态失败。");
    } finally {
      if (!ac.signal.aborted) setGitLoading(false);
    }
  }, [supported, selectedGrantId, statusVisible, capability]);

  useEffect(() => {
    staleStatusRef.current = true;
    setGitStatus(null);
    setWorktrees([]);
    setGitError("");
  }, [selectedGrantId, projectId, conversationId]);

  useEffect(() => {
    if (!statusVisible) {
      statusAbortRef.current?.abort();
      statusAbortRef.current = null;
      return;
    }
    if (!supported || !selectedGrantId) return;
    if (staleStatusRef.current) {
      void refreshWorkspaceStatus();
    }
    return () => {
      statusAbortRef.current?.abort();
      statusAbortRef.current = null;
    };
  }, [statusVisible, supported, selectedGrantId, refreshWorkspaceStatus]);

  const loadMoreChanges = useCallback(async () => {
    if (!supported || !selectedGrantId || !gitStatus?.hasMore || !gitStatus.nextCursor) {
      return;
    }
    setLoadingMoreChanges(true);
    try {
      const next = await capability.gitStatus({
        grantId: selectedGrantId,
        cursor: gitStatus.nextCursor,
      });
      setGitStatus((prev: WorkspaceGitStatus | null) => {
        if (!prev || prev.grantId !== next.grantId) return next;
        const merged = new Map<string, WorkspaceGitEntry>();
        for (const item of prev.entries) merged.set(item.path, item);
        for (const item of next.entries) merged.set(item.path, item);
        return {
          ...next,
          entries: [...merged.values()],
        };
      });
    } catch (error) {
      setGitError(error instanceof Error ? error.message : "加载更多变更失败。");
    } finally {
      setLoadingMoreChanges(false);
    }
  }, [supported, selectedGrantId, gitStatus, capability]);

  // Publish bounded invalidation only when a file-mutating tool finishes cleanly.
  const completedWriteCount = useMemo(
    () =>
      messages.filter(
        (m) =>
          m.tool &&
          isFileOperation(m.tool) &&
          (m.tool.status === "success" ||
            m.tool.status === "succeeded" ||
            m.tool.status === "completed"),
      ).length,
    [messages],
  );
  const prevWriteCountRef = useRef(completedWriteCount);

  useEffect(() => {
    if (completedWriteCount === prevWriteCountRef.current) return;
    prevWriteCountRef.current = completedWriteCount;
    invalidationBus.publish({
      reason: "workspace-changed",
      domains: ["workspace-code"],
      projectId,
      ...(selectedGrantId ? { grantId: selectedGrantId } : {}),
      accessChanged: false,
      at: new Date().toISOString(),
    });
    if (statusVisible && selectedGrantId && supported) {
      void refreshWorkspaceStatus();
    } else {
      staleStatusRef.current = true;
    }
  }, [
    completedWriteCount,
    invalidationBus,
    projectId,
    selectedGrantId,
    statusVisible,
    supported,
    refreshWorkspaceStatus,
  ]);

  const touchedPathsForFocusedThread = useMemo(() => {
    const touched = new Set<string>();
    if (!focusedThreadId) return touched;
    for (const msg of messages) {
      if (!msg.tool || msg.threadId !== focusedThreadId) continue;
      for (const path of extractFilePathsFromTool(msg.tool, selectedGrant?.path ?? null)) {
        touched.add(path);
      }
    }
    return touched;
  }, [messages, focusedThreadId, selectedGrant?.path]);

  const chooseDirectory = useCallback(async () => {
    if (!window.morphzDesktop?.directories) {
      onNotice?.("当前环境不支持本机目录选择，请在桌面端打开。");
      return;
    }
    setChoosingDirectory(true);
    try {
      const before = new Set(grants.map((g) => g.grantId));
      await window.morphzDesktop.directories.choose(
        projectId,
        conversationId ?? null,
      );
      directoriesListCache.lists.deleteByPrefix(
        `${boot?.csrfToken ?? "anon"}:${projectId}:`,
      );
      const updated = await refreshDirectories();
      const added = updated.find((g) => !before.has(g.grantId));
      if (added) selectGrant(added.grantId);
      onOpenCodeApp?.();
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : "选择工作区目录失败。");
    } finally {
      setChoosingDirectory(false);
    }
  }, [
    grants,
    projectId,
    conversationId,
    boot?.csrfToken,
    refreshDirectories,
    selectGrant,
    onOpenCodeApp,
    onNotice,
  ]);

  const openDiff = useCallback(
    (path: string, mode?: WorkspaceGitDiffMode) => {
      setOpenedPane((prev) => ({
        kind: "diff",
        path,
        diffMode: mode ?? (prev?.kind === "diff" ? prev.diffMode : "uncommitted"),
        revision: (prev?.revision ?? 0) + 1,
      }));
    },
    [],
  );

  const openFile = useCallback((path: string) => {
    setOpenedPane((prev) => ({
      kind: "file",
      path,
      diffMode: prev?.diffMode ?? "uncommitted",
      revision: (prev?.revision ?? 0) + 1,
    }));
  }, []);

  const closePane = useCallback(() => {
    setOpenedPane(null);
  }, []);

  const markFileWritten = useCallback(
    (path: string) => {
      invalidationBus.publish({
        reason: "command-committed",
        domains: ["workspace-code"],
        projectId,
        ...(selectedGrantId ? { grantId: selectedGrantId } : {}),
        paths: [path],
        accessChanged: false,
        at: new Date().toISOString(),
      });
      void refreshWorkspaceStatus();
    },
    [invalidationBus, projectId, selectedGrantId, refreshWorkspaceStatus],
  );

  return {
    projectId,
    conversationId,
    capability,
    invalidationBus,
    privateStore,
    supported,
    canChooseDirectory,
    choosingDirectory,
    grants,
    selectedGrantId,
    selectedGrant,
    selectGrant,
    chooseDirectory,
    refreshDirectories,
    gitStatus,
    gitLoading,
    gitError,
    loadingMoreChanges,
    worktrees,
    refreshWorkspaceStatus,
    loadMoreChanges,
    focusedThreadId,
    setFocusedThreadId,
    touchedPathsForFocusedThread,
    reviewedPaths,
    toggleReviewed,
    openedPane,
    openDiff,
    openFile,
    closePane,
    markFileWritten,
    codeHarnessReady,
    inspectorOpen: inspectorCodeVisible,
    openInspectorWorkspace: () => onOpenInspectorWorkspace?.(),
  };
}
