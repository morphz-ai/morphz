import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import type {
  AppInvalidationBus,
  AppPrivateStore,
  CodeCreateWorktreeResult,
  CodePromoteToProjectResult,
  CodeRemoveWorktreeResult,
  CodeRewindMode,
  CodeRewindTurnResult,
  CodeTurnCheckpoint,
  CodeTurnDiffFile,
  CodeWorkspaceEntry,
  CodeWorkspaceList,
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
const reviewedHunksStoreSchema = z.array(z.string().min(1).max(1200)).max(500);
const reviewAnnotationsStoreSchema = z
  .array(
    z
      .object({
        id: z.string().min(1).max(128),
        path: z.string().min(1).max(1024),
        startLine: z.number().int().min(1),
        endLine: z.number().int().min(1),
        excerpt: z.string().max(1000),
        comment: z.string().min(1).max(2000),
        createdAt: z.string().min(1).max(64),
      })
      .strict(),
  )
  .max(50);
const codingOnlyFilterStoreSchema = z.object({ enabled: z.boolean() }).strict();
const pinnedCodeProjectsSchema = z.array(z.string().min(1).max(128)).max(64);

export type CodeReviewAnnotation = z.infer<typeof reviewAnnotationsStoreSchema>[number];
export type CodeVerifyCommand = {
  id: string;
  label: string;
  command: string;
  source: string;
};
export type CodeVerifyResult = {
  command: string;
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  outputTail: string;
  truncated: boolean;
  ranAt: string;
};

export type CodePaneTarget = {
  kind: "diff" | "file";
  path: string;
  diffMode: WorkspaceGitDiffMode;
  checkpointId?: string;
  revision: number;
};

export type CodeLastRewindBackup = {
  backupId: string;
  mode: CodeRewindMode;
  checkpointId: string;
  label: string;
};

export type CodeWorkspaceController = {
  projectId: string;
  conversationId?: string;
  capability: WorkspaceCodeCapability;
  invalidationBus: AppInvalidationBus;
  privateStore: AppPrivateStore;
  isProjectWorkspace: boolean;
  supported: boolean;
  canChooseDirectory: boolean;
  choosingDirectory: boolean;
  addProjectDialogOpen: boolean;
  addProjectDialogTab: "create" | "existing";
  openAddProjectDialog: (tab?: "create" | "existing") => void;
  closeAddProjectDialog: () => void;
  pinnedProjectIds: readonly string[];
  activeProjectTitle: string | null;
  removeCodeProject: (targetProjectId: string, projectTitle?: string) => void;
  addProjectDirectory: (targetProjectId: string) => Promise<DirectoryGrant[]>;
  addProjectToCode: (
    params:
      | {
          mode: "create";
          title: string;
          contextMode: "isolated" | "shared";
          selections?: { selectionId: string; itemIds: string[] }[];
        }
      | {
          mode: "existing";
          projectId: string;
          projectTitle: string;
          selections?: { selectionId: string; itemIds: string[] }[];
        },
  ) => Promise<{ projectId: string; grantId: string | null }>;
  grants: DirectoryGrant[];
  workspaces: CodeWorkspaceEntry[];
  workspacesLoading: boolean;
  refreshWorkspaces: () => Promise<CodeWorkspaceEntry[]>;
  selectWorkspace: (entry: CodeWorkspaceEntry, grantId?: string) => void;
  promoteToProject: (params: {
    grantId: string;
    mode: "create" | "bind";
    title?: string;
    projectId?: string;
    contextMode?: "shared" | "isolated";
  }) => Promise<CodePromoteToProjectResult>;
  createWorktree: (params: {
    grantId: string;
    branch: string;
    baseRef?: string;
    destinationPath?: string;
  }) => Promise<CodeCreateWorktreeResult>;
  removeWorktree: (params: {
    grantId: string;
    worktreeId: string;
    force?: boolean;
  }) => Promise<CodeRemoveWorktreeResult>;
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
  turnCheckpoints: CodeTurnCheckpoint[];
  checkpointsByInputId: ReadonlyMap<string, CodeTurnCheckpoint>;
  refreshTurnCheckpoints: () => Promise<void>;
  selectedCheckpointId: string | null;
  selectedCheckpoint: CodeTurnCheckpoint | null;
  turnDiffFiles: CodeTurnDiffFile[];
  turnDiffLoading: boolean;
  openTurnChanges: (checkpointId: string) => Promise<void>;
  clearTurnChanges: () => void;
  rewindTurn: (params: {
    grantId: string;
    checkpointId: string;
    mode: CodeRewindMode;
    forkBranch?: string;
    forkDestinationPath?: string;
  }) => Promise<CodeRewindTurnResult>;
  lastRewindBackup: CodeLastRewindBackup | null;
  undoRewind: () => Promise<void>;
  focusedThreadId: string | null;
  setFocusedThreadId: (threadId: string | null) => void;
  touchedPathsForFocusedThread: ReadonlySet<string>;
  reviewedPaths: ReadonlySet<string>;
  toggleReviewed: (path: string) => void;
  reviewedHunks: ReadonlySet<string>;
  toggleReviewedHunk: (path: string, hunkIndex: number) => void;
  reviewAnnotations: readonly CodeReviewAnnotation[];
  addReviewAnnotation: (item: Omit<CodeReviewAnnotation, "id" | "createdAt">) => void;
  removeReviewAnnotation: (id: string) => void;
  clearReviewAnnotations: () => void;
  codingOnlyFilter: boolean;
  toggleCodingOnlyFilter: () => void;
  verifyCommands: readonly CodeVerifyCommand[];
  verifyLoading: boolean;
  verifyRunning: boolean;
  lastVerifyResult: CodeVerifyResult | null;
  detectVerifyCommands: () => Promise<void>;
  runVerifyCommand: (command: string) => Promise<void>;
  revertFile: (path: string) => Promise<void>;
  revertHunk: (path: string, hunkIndex: number, expectedSha256?: string) => Promise<void>;
  openedPane: CodePaneTarget | null;
  openDiff: (path: string, mode?: WorkspaceGitDiffMode, checkpointId?: string) => void;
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
  activeProjectTitle?: string | null;
  conversationId?: string;
  isProjectWorkspace?: boolean;
  messages: readonly LiveMessage[];
  knownGrants?: readonly DirectoryGrant[];
  canAuthorizeDirectories: boolean;
  codeActive: boolean;
  sidebarExpanded: boolean;
  inspectorCodeVisible: boolean;
  onNotice?: (message: string) => void;
  onOpenCodeApp?: () => void;
  onOpenInspectorWorkspace?: () => void;
  onSwitchWorkspace?: (target: {
    kind: "project" | "quick";
    projectId: string;
    conversationId: string;
  }) => void | Promise<void>;
  onDirectoriesChanged?: () => void;
  onProjectAdded?: (projectId: string) => void;
  onCodeProjectRemoved?: (removedProjectId: string, nextProjectId: string | null) => void;
}): CodeWorkspaceController {
  const {
    client,
    projectId,
    activeProjectTitle = null,
    conversationId,
    isProjectWorkspace = false,
    messages,
    knownGrants,
    canAuthorizeDirectories,
    codeActive,
    sidebarExpanded,
    inspectorCodeVisible,
    onNotice,
    onOpenCodeApp,
    onOpenInspectorWorkspace,
    onSwitchWorkspace,
    onDirectoriesChanged,
    onProjectAdded,
    onCodeProjectRemoved,
  } = options;

  const [addProjectDialogOpen, setAddProjectDialogOpen] = useState(false);
  const [addProjectDialogTab, setAddProjectDialogTab] = useState<
    "create" | "existing"
  >("create");
  const openAddProjectDialog = useCallback(
    (tab: "create" | "existing" = "create") => {
      setAddProjectDialogTab(tab);
      setAddProjectDialogOpen(true);
    },
    [],
  );
  const closeAddProjectDialog = useCallback(() => {
    setAddProjectDialogOpen(false);
  }, []);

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
  const [pinnedProjectIds, setPinnedProjectIds] = useState<string[]>(() => {
    return (
      privateStore.get("pinned-code-projects", pinnedCodeProjectsSchema) ?? []
    );
  });
  useEffect(() => {
    setPinnedProjectIds(
      privateStore.get("pinned-code-projects", pinnedCodeProjectsSchema) ?? [],
    );
  }, [privateStore]);
  const pinCodeProject = useCallback(
    (targetProjectId: string) => {
      setPinnedProjectIds((prev) => {
        if (prev.includes(targetProjectId)) return prev;
        const next = [targetProjectId, ...prev].slice(0, 64);
        privateStore.set("pinned-code-projects", next, pinnedCodeProjectsSchema);
        return next;
      });
    },
    [privateStore],
  );
  const removeCodeProject = useCallback(
    (targetProjectId: string, targetTitle?: string) => {
      const remaining = pinnedProjectIds.filter((id) => id !== targetProjectId);
      setPinnedProjectIds(remaining);
      privateStore.set("pinned-code-projects", remaining, pinnedCodeProjectsSchema);
      if (targetProjectId === projectId) {
        onCodeProjectRemoved?.(targetProjectId, remaining[0] ?? null);
      }
      onNotice?.(
        targetTitle
          ? `已将项目「${targetTitle}」从 Code 移除（原项目与目录保留）。`
          : "已将项目从 Code 移除（原项目与目录保留）。",
      );
    },
    [pinnedProjectIds, privateStore, projectId, onCodeProjectRemoved, onNotice],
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

  const [workspaces, setWorkspaces] = useState<CodeWorkspaceEntry[]>([]);
  const workspacesRef = useRef<CodeWorkspaceEntry[]>([]);
  workspacesRef.current = workspaces;
  const [workspacesLoading, setWorkspacesLoading] = useState(false);
  const wsAbortRef = useRef<AbortController | null>(null);
  const wsLoadedRef = useRef(false);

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
    const matchingWorkspace = workspacesRef.current.find(
      (w) =>
        w.projectId === projectId &&
        (w.kind === "project" || !conversationId || w.conversationId === conversationId),
    );
    setGrants(
      matchingWorkspace
        ? matchingWorkspace.grants.map((g) => ({
            grantId: g.grantId,
            name: g.name,
            path: g.path,
            access: "read-write" as const,
            ...(g.scope === "project" ? { scope: "project" as const } : {}),
          }))
        : [],
    );
    void refreshDirectories().catch(() => {
      dirLoadedRef.current = "";
    });
  }, [hasVisibleConsumer, supported, cacheKey, projectId, conversationId, refreshDirectories]);

  const refreshWorkspaces = useCallback(async (): Promise<CodeWorkspaceEntry[]> => {
    if (!supported) {
      setWorkspaces([]);
      return [];
    }
    wsAbortRef.current?.abort();
    const ac = new AbortController();
    wsAbortRef.current = ac;
    setWorkspacesLoading(true);
    try {
      const list = (await applicationCall(
        "workspace-code.list-workspaces",
        undefined,
        { signal: ac.signal },
      )) as CodeWorkspaceList;
      if (ac.signal.aborted) return [];
      setWorkspaces(list.workspaces);
      wsLoadedRef.current = true;
      return list.workspaces;
    } catch {
      return [];
    } finally {
      if (!ac.signal.aborted) setWorkspacesLoading(false);
    }
  }, [supported]);

  useEffect(() => () => wsAbortRef.current?.abort(), []);

  useEffect(() => {
    if (addProjectDialogOpen && supported && !wsLoadedRef.current) {
      void refreshWorkspaces();
    }
  }, [addProjectDialogOpen, supported, refreshWorkspaces]);

  const prevVisibleRef = useRef(false);
  useEffect(() => {
    if (!hasVisibleConsumer || !supported) {
      prevVisibleRef.current = false;
      wsAbortRef.current?.abort();
      wsAbortRef.current = null;
      return;
    }
    const becameVisible = !prevVisibleRef.current;
    prevVisibleRef.current = true;
    if (!wsLoadedRef.current || becameVisible) {
      void refreshWorkspaces();
    }
  }, [hasVisibleConsumer, supported, refreshWorkspaces]);

  const knownGrantsKey =
    knownGrants === undefined
      ? null
      : knownGrants.map((g) => g.grantId).join(",");
  const prevKnownGrantsKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (knownGrantsKey === null) return;
    const prev = prevKnownGrantsKeyRef.current;
    prevKnownGrantsKeyRef.current = knownGrantsKey;
    if (
      hasVisibleConsumer &&
      supported &&
      prev !== null &&
      knownGrantsKey !== prev
    ) {
      void refreshWorkspaces();
    }
  }, [hasVisibleConsumer, supported, knownGrantsKey, refreshWorkspaces]);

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
    setSelectedGrantId(saved);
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

  const selectWorkspace = useCallback(
    (entry: CodeWorkspaceEntry, grantId?: string) => {
      const nextGrantId = grantId ?? entry.grants[0]?.grantId ?? null;
      const targetScopeKey =
        entry.kind === "quick"
          ? `${entry.projectId}:${entry.conversationId}`
          : `${entry.projectId}:${entry.conversationId || entry.projectId}`;
      if (nextGrantId) {
        privateStore.set(
          `selected-grant:${targetScopeKey}`,
          { grantId: nextGrantId },
          selectedGrantStoreSchema,
        );
      }
      if (
        entry.projectId !== projectId ||
        entry.conversationId !== conversationId ||
        !codeActive
      ) {
        onSwitchWorkspace?.({
          kind: entry.kind,
          projectId: entry.projectId,
          conversationId: entry.conversationId,
        });
      }
      selectGrant(nextGrantId);
    },
    [
      privateStore,
      projectId,
      conversationId,
      codeActive,
      onSwitchWorkspace,
      selectGrant,
    ],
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

  const [reviewedHunkList, setReviewedHunkList] = useState<string[]>([]);
  useEffect(() => {
    if (!selectedGrantId) {
      setReviewedHunkList([]);
      return;
    }
    setReviewedHunkList(
      privateStore.get(`reviewed-hunks:${selectedGrantId}`, reviewedHunksStoreSchema) ?? [],
    );
  }, [privateStore, selectedGrantId]);

  const reviewedHunks = useMemo(() => new Set(reviewedHunkList), [reviewedHunkList]);

  const toggleReviewedHunk = useCallback(
    (path: string, hunkIndex: number) => {
      if (!selectedGrantId) return;
      const key = `${path}::${hunkIndex}`;
      setReviewedHunkList((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        const bounded = [...next].slice(0, 500);
        privateStore.set(
          `reviewed-hunks:${selectedGrantId}`,
          bounded,
          reviewedHunksStoreSchema,
        );
        return bounded;
      });
    },
    [privateStore, selectedGrantId],
  );

  const [reviewAnnotations, setReviewAnnotations] = useState<CodeReviewAnnotation[]>([]);
  useEffect(() => {
    if (!selectedGrantId) {
      setReviewAnnotations([]);
      return;
    }
    setReviewAnnotations(
      privateStore.get(`review-annotations:${selectedGrantId}`, reviewAnnotationsStoreSchema) ?? [],
    );
  }, [privateStore, selectedGrantId]);

  const addReviewAnnotation = useCallback(
    (item: Omit<CodeReviewAnnotation, "id" | "createdAt">) => {
      if (!selectedGrantId) return;
      const entry: CodeReviewAnnotation = {
        ...item,
        id: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
      };
      setReviewAnnotations((prev) => {
        const next = [...prev, entry].slice(-50);
        privateStore.set(
          `review-annotations:${selectedGrantId}`,
          next,
          reviewAnnotationsStoreSchema,
        );
        return next;
      });
    },
    [privateStore, selectedGrantId],
  );

  const removeReviewAnnotation = useCallback(
    (id: string) => {
      if (!selectedGrantId) return;
      setReviewAnnotations((prev) => {
        const next = prev.filter((item) => item.id !== id);
        privateStore.set(
          `review-annotations:${selectedGrantId}`,
          next,
          reviewAnnotationsStoreSchema,
        );
        return next;
      });
    },
    [privateStore, selectedGrantId],
  );

  const clearReviewAnnotations = useCallback(() => {
    if (!selectedGrantId) return;
    setReviewAnnotations([]);
    privateStore.remove(`review-annotations:${selectedGrantId}`);
  }, [privateStore, selectedGrantId]);

  // Scheme A filter defaults OFF so general debugging remains effortless; user may enable anytime.
  const [codingOnlyFilter, setCodingOnlyFilter] = useState<boolean>(() => {
    return (
      privateStore.get("coding-only-filter", codingOnlyFilterStoreSchema)?.enabled ??
      false
    );
  });
  const toggleCodingOnlyFilter = useCallback(() => {
    setCodingOnlyFilter((prev) => {
      const next = !prev;
      privateStore.set(
        "coding-only-filter",
        { enabled: next },
        codingOnlyFilterStoreSchema,
      );
      return next;
    });
  }, [privateStore]);

  const [verifyCommands, setVerifyCommands] = useState<readonly CodeVerifyCommand[]>([]);
  const [verifyLoading, setVerifyLoading] = useState(false);
  const [verifyRunning, setVerifyRunning] = useState(false);
  const [lastVerifyResult, setLastVerifyResult] = useState<CodeVerifyResult | null>(null);
  const verifyLoadedGrantRef = useRef<string>("");

  const detectVerifyCommands = useCallback(async () => {
    if (!supported || !selectedGrantId || !capability.detectVerifyCommands) {
      setVerifyCommands([]);
      return;
    }
    setVerifyLoading(true);
    try {
      const detected = await capability.detectVerifyCommands({ grantId: selectedGrantId });
      setVerifyCommands(detected);
      verifyLoadedGrantRef.current = selectedGrantId;
    } catch {
      setVerifyCommands([]);
    } finally {
      setVerifyLoading(false);
    }
  }, [supported, selectedGrantId, capability]);

  useEffect(() => {
    if (!codeActive || !selectedGrantId || !supported) return;
    if (verifyLoadedGrantRef.current !== selectedGrantId) {
      void detectVerifyCommands();
    }
  }, [codeActive, selectedGrantId, supported, detectVerifyCommands]);

  useEffect(() => {
    if (typeof window === "undefined" || !codeActive) return;
    try {
      if (selectedGrant?.path) {
        window.sessionStorage.setItem("morphz:code-active-cwd", selectedGrant.path);
      } else {
        window.sessionStorage.removeItem("morphz:code-active-cwd");
      }
    } catch {
      // Ignore storage errors
    }
  }, [codeActive, selectedGrant?.path]);

  const runVerifyCommand = useCallback(
    async (command: string) => {
      if (!supported || !selectedGrantId || !capability.runVerifyCommand) return;
      setVerifyRunning(true);
      try {
        const res = await capability.runVerifyCommand({
          grantId: selectedGrantId,
          command,
        });
        setLastVerifyResult({ command, ...res });
        if (!res.ok) {
          onNotice?.(`验证命令失败（退出码 ${res.exitCode ?? 1}）：${command}`);
        }
      } catch (err) {
        onNotice?.(err instanceof Error ? err.message : "运行验证命令失败。");
      } finally {
        setVerifyRunning(false);
      }
    },
    [supported, selectedGrantId, capability, onNotice],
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

  // Turn Checkpoints: strictly loaded when Code foreground or Inspector is visible (zero hidden I/O).
  const [turnCheckpoints, setTurnCheckpoints] = useState<CodeTurnCheckpoint[]>([]);
  const [selectedCheckpointId, setSelectedCheckpointId] = useState<string | null>(null);
  const [turnDiffFiles, setTurnDiffFiles] = useState<CodeTurnDiffFile[]>([]);
  const [turnDiffLoading, setTurnDiffLoading] = useState(false);
  const [lastRewindBackup, setLastRewindBackup] = useState<CodeLastRewindBackup | null>(null);
  const checkpointsAbortRef = useRef<AbortController | null>(null);
  const checkpointsLoadedScopeRef = useRef("");

  const checkpointsVisible = (codeActive || inspectorCodeVisible) && supported;

  const refreshTurnCheckpoints = useCallback(async () => {
    if (!checkpointsVisible) return;
    checkpointsAbortRef.current?.abort();
    const ac = new AbortController();
    checkpointsAbortRef.current = ac;
    try {
      const page = await capability.listTurnCheckpoints({
        limit: 30,
        signal: ac.signal,
      });
      if (ac.signal.aborted) return;
      setTurnCheckpoints(page.items);
      checkpointsLoadedScopeRef.current = scopeKey;
    } catch {
      // Non-fatal: turn checkpoint inspection failure never breaks main stream
    }
  }, [checkpointsVisible, capability, scopeKey]);

  useEffect(() => {
    setTurnCheckpoints([]);
    setSelectedCheckpointId(null);
    setTurnDiffFiles([]);
    checkpointsLoadedScopeRef.current = "";
  }, [scopeKey]);

  useEffect(() => {
    if (!checkpointsVisible) {
      checkpointsAbortRef.current?.abort();
      checkpointsAbortRef.current = null;
      return;
    }
    if (checkpointsLoadedScopeRef.current !== scopeKey) {
      void refreshTurnCheckpoints();
    }
    return () => {
      checkpointsAbortRef.current?.abort();
      checkpointsAbortRef.current = null;
    };
  }, [checkpointsVisible, scopeKey, refreshTurnCheckpoints]);

  const checkpointsByInputId = useMemo(() => {
    const map = new Map<string, CodeTurnCheckpoint>();
    for (const cp of turnCheckpoints) {
      if (cp.grantId === selectedGrantId || !map.has(cp.inputId)) {
        map.set(cp.inputId, cp);
      }
    }
    return map;
  }, [turnCheckpoints, selectedGrantId]);

  const selectedCheckpoint = useMemo(
    () =>
      selectedCheckpointId
        ? turnCheckpoints.find((c) => c.checkpointId === selectedCheckpointId) ?? null
        : null,
    [turnCheckpoints, selectedCheckpointId],
  );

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
    if (checkpointsVisible) {
      void refreshTurnCheckpoints();
    } else {
      checkpointsLoadedScopeRef.current = "";
    }
  }, [
    completedWriteCount,
    invalidationBus,
    projectId,
    selectedGrantId,
    statusVisible,
    checkpointsVisible,
    supported,
    refreshWorkspaceStatus,
    refreshTurnCheckpoints,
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

  const addProjectDirectory = useCallback(
    async (targetProjectId: string): Promise<DirectoryGrant[]> => {
      const dirs = window.morphzDesktop?.directories;
      if (!dirs) {
        onNotice?.("当前环境不支持本机目录选择，请在桌面端打开。");
        return [];
      }
      setChoosingDirectory(true);
      try {
        const before =
          targetProjectId === projectId
            ? new Set(grants.map((g) => g.grantId))
            : new Set<string>();
        const picked = await dirs.choose(targetProjectId, null);
        if (!picked || picked.length === 0) return [];
        directoriesListCache.lists.clear();
        await client.refresh?.();
        await refreshWorkspaces();
        let addedGrantId = picked[0]?.grantId ?? null;
        if (targetProjectId === projectId) {
          const updated = await refreshDirectories();
          const newlyAdded = updated.find((g) => !before.has(g.grantId));
          addedGrantId = newlyAdded?.grantId ?? addedGrantId;
        }
        onDirectoriesChanged?.();
        if (addedGrantId) {
          privateStore.set(
            `selected-grant:${targetProjectId}:${targetProjectId}`,
            { grantId: addedGrantId },
            selectedGrantStoreSchema,
          );
          if (targetProjectId === projectId && !conversationId) {
            selectGrant(addedGrantId);
          }
        }
        if (
          onSwitchWorkspace &&
          (targetProjectId !== projectId || conversationId !== targetProjectId || !codeActive)
        ) {
          await onSwitchWorkspace({
            kind: "project",
            projectId: targetProjectId,
            conversationId: targetProjectId,
          });
        }
        invalidationBus.publish({
          reason: "access-changed",
          domains: ["workspace-code"],
          projectId: targetProjectId,
          ...(addedGrantId ? { grantId: addedGrantId } : {}),
          accessChanged: true,
          at: new Date().toISOString(),
        });
        onNotice?.("已为项目添加工作目录。");
        return picked;
      } catch (error) {
        onNotice?.(error instanceof Error ? error.message : "添加项目目录失败。");
        return [];
      } finally {
        setChoosingDirectory(false);
      }
    },
    [
      projectId,
      conversationId,
      grants,
      client,
      privateStore,
      refreshWorkspaces,
      refreshDirectories,
      onDirectoriesChanged,
      selectGrant,
      onSwitchWorkspace,
      codeActive,
      invalidationBus,
      onNotice,
    ],
  );

  const addProjectToCode = useCallback(
    async (
      params:
        | {
            mode: "create";
            title: string;
            contextMode: "isolated" | "shared";
            selections?: { selectionId: string; itemIds: string[] }[];
          }
        | {
            mode: "existing";
            projectId: string;
            projectTitle: string;
            selections?: { selectionId: string; itemIds: string[] }[];
          },
    ): Promise<{ projectId: string; grantId: string | null }> => {
      let targetProjectId: string;
      let targetTitle: string;
      if (params.mode === "create") {
        const trimmedTitle = params.title.trim();
        if (!trimmedTitle) {
          throw new Error("请输入项目名称。");
        }
        const created = await client.execute({
          type: "create-project",
          title: trimmedTitle,
          contextMode: params.contextMode,
        });
        targetProjectId = created.entityId;
        targetTitle = trimmedTitle;
      } else {
        targetProjectId = params.projectId;
        targetTitle = params.projectTitle;
      }

      const dirs = window.morphzDesktop?.directories;
      let granted: DirectoryGrant[] = [];
      if (params.selections && params.selections.length > 0 && dirs?.commitSelection) {
        granted = await dirs.commitSelection(params.selections, targetProjectId, null);
      }

      directoriesListCache.lists.clear();
      await client.refresh?.();
      const updatedWorkspaces = await refreshWorkspaces();
      pinCodeProject(targetProjectId);
      onDirectoriesChanged?.();

      const existingProjectEntry = updatedWorkspaces.find(
        (w) => w.kind === "project" && w.projectId === targetProjectId,
      );
      const alreadyInCode = pinnedProjectIds.includes(targetProjectId);
      const firstGrantId =
        granted[0]?.grantId ?? existingProjectEntry?.grants[0]?.grantId ?? null;
      if (firstGrantId) {
        privateStore.set(
          `selected-grant:${targetProjectId}:${targetProjectId}`,
          { grantId: firstGrantId },
          selectedGrantStoreSchema,
        );
      }
      if (onSwitchWorkspace) {
        await onSwitchWorkspace({
          kind: "project",
          projectId: targetProjectId,
          conversationId: targetProjectId,
        });
      } else if (firstGrantId) {
        selectGrant(firstGrantId);
      }
      onProjectAdded?.(targetProjectId);
      invalidationBus.publish({
        reason: "access-changed",
        domains: ["workspace-code"],
        projectId: targetProjectId,
        ...(firstGrantId ? { grantId: firstGrantId } : {}),
        accessChanged: true,
        at: new Date().toISOString(),
      });
      onNotice?.(
        params.mode === "create"
          ? `已创建项目「${targetTitle}」并加入 Code。`
          : alreadyInCode
            ? `已在 Code 中打开项目「${targetTitle}」。`
            : `已将项目「${targetTitle}」添加到 Code。`,
      );
      return { projectId: targetProjectId, grantId: firstGrantId };
    },
    [
      client,
      privateStore,
      pinnedProjectIds,
      pinCodeProject,
      refreshWorkspaces,
      onDirectoriesChanged,
      onSwitchWorkspace,
      selectGrant,
      onProjectAdded,
      invalidationBus,
      onNotice,
    ],
  );

  const chooseDirectory = useCallback(async () => {
    if (isProjectWorkspace) {
      await addProjectDirectory(projectId);
      return;
    }
    openAddProjectDialog("create");
  }, [isProjectWorkspace, addProjectDirectory, projectId, openAddProjectDialog]);

  const promoteToProject = useCallback(
    async (params: {
      grantId: string;
      mode: "create" | "bind";
      title?: string;
      projectId?: string;
      contextMode?: "shared" | "isolated";
    }) => {
      const res = await capability.promoteToProject(params);
      directoriesListCache.lists.clear();
      await client.refresh?.();
      await refreshWorkspaces();
      pinCodeProject(res.projectId);
      onDirectoriesChanged?.();
      privateStore.set(
        `selected-grant:${res.projectId}:${res.conversationId}`,
        { grantId: res.grantId },
        selectedGrantStoreSchema,
      );
      if (onSwitchWorkspace) {
        await onSwitchWorkspace({
          kind: "project",
          projectId: res.projectId,
          conversationId: res.conversationId,
        });
      } else {
        selectGrant(res.grantId);
      }
      onNotice?.(`已将目录关联到项目「${res.projectTitle}」。`);
      return res;
    },
    [
      capability,
      client,
      privateStore,
      pinCodeProject,
      refreshWorkspaces,
      onDirectoriesChanged,
      onSwitchWorkspace,
      selectGrant,
      onNotice,
    ],
  );

  const createWorktree = useCallback(
    async (params: {
      grantId: string;
      branch: string;
      baseRef?: string;
      destinationPath?: string;
    }) => {
      const res = await capability.createWorktree(params);
      directoriesListCache.lists.clear();
      await refreshDirectories();
      await refreshWorkspaces();
      selectGrant(res.grantId);
      onDirectoriesChanged?.();
      invalidationBus.publish({
        reason: "access-changed",
        domains: ["workspace-code"],
        projectId,
        grantId: res.grantId,
        accessChanged: true,
        at: new Date().toISOString(),
      });
      onNotice?.(`已创建 Worktree 分支 ${res.worktree.branch ?? params.branch}。`);
      if (!codeActive) {
        onOpenCodeApp?.();
      }
      return res;
    },
    [
      capability,
      refreshDirectories,
      refreshWorkspaces,
      selectGrant,
      onDirectoriesChanged,
      invalidationBus,
      projectId,
      onNotice,
      codeActive,
      onOpenCodeApp,
    ],
  );

  const removeWorktree = useCallback(
    async (params: { grantId: string; worktreeId: string; force?: boolean }) => {
      const res = await capability.removeWorktree(params);
      directoriesListCache.lists.clear();
      const updatedGrants = await refreshDirectories();
      await refreshWorkspaces();
      if (selectedGrantId && res.revokedGrantId === selectedGrantId) {
        selectGrant(updatedGrants[0]?.grantId ?? null);
      } else {
        await refreshWorkspaceStatus();
      }
      onDirectoriesChanged?.();
      invalidationBus.publish({
        reason: "access-changed",
        domains: ["workspace-code"],
        projectId,
        accessChanged: true,
        at: new Date().toISOString(),
      });
      onNotice?.("已删除指定 Worktree。");
      return res;
    },
    [
      capability,
      refreshDirectories,
      refreshWorkspaces,
      selectedGrantId,
      selectGrant,
      refreshWorkspaceStatus,
      onDirectoriesChanged,
      invalidationBus,
      projectId,
      onNotice,
    ],
  );

  const openDiff = useCallback(
    (path: string, mode?: WorkspaceGitDiffMode, checkpointId?: string) => {
      setOpenedPane((prev) => ({
        kind: "diff",
        path,
        diffMode: mode ?? (prev?.kind === "diff" ? prev.diffMode : "uncommitted"),
        ...(checkpointId !== undefined
          ? { checkpointId }
          : (mode ?? prev?.diffMode) === "turn" && selectedCheckpointId
            ? { checkpointId: selectedCheckpointId }
            : {}),
        revision: (prev?.revision ?? 0) + 1,
      }));
    },
    [selectedCheckpointId],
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

  const openTurnChanges = useCallback(
    async (checkpointId: string) => {
      const cp = turnCheckpoints.find((c) => c.checkpointId === checkpointId);
      const targetGrantId = cp?.grantId ?? selectedGrantId;
      if (!targetGrantId) return;
      if (cp?.grantId && cp.grantId !== selectedGrantId) {
        selectGrant(cp.grantId);
      }
      setSelectedCheckpointId(checkpointId);
      setTurnDiffLoading(true);
      onOpenInspectorWorkspace?.();
      try {
        const page = await capability.turnDiffFiles({
          grantId: targetGrantId,
          checkpointId,
          limit: 100,
        });
        setTurnDiffFiles(page.entries);
        if (page.entries[0]) {
          openDiff(page.entries[0].path, "turn", checkpointId);
        }
      } catch (err) {
        onNotice?.(err instanceof Error ? err.message : "读取本轮文件变更失败。");
      } finally {
        setTurnDiffLoading(false);
      }
    },
    [
      turnCheckpoints,
      selectedGrantId,
      selectGrant,
      capability,
      onOpenInspectorWorkspace,
      openDiff,
      onNotice,
    ],
  );

  const clearTurnChanges = useCallback(() => {
    setSelectedCheckpointId(null);
    setTurnDiffFiles([]);
  }, []);

  const rewindTurn = useCallback(
    async (params: {
      grantId: string;
      checkpointId: string;
      mode: CodeRewindMode;
      forkBranch?: string;
      forkDestinationPath?: string;
    }) => {
      const res = await capability.rewindTurn({
        grantId: params.grantId,
        checkpointId: params.checkpointId,
        mode: params.mode,
        commandId: crypto.randomUUID(),
        forkBranch: params.forkBranch,
        forkDestinationPath: params.forkDestinationPath,
      });
      if (!res.ok) return res;

      if (res.backupId) {
        setLastRewindBackup({
          backupId: res.backupId,
          mode: params.mode,
          checkpointId: params.checkpointId,
          label:
            params.mode === "dual"
              ? "认知与文件已回滚"
              : "工作区文件已回滚",
        });
      }
      directoriesListCache.lists.clear();
      if (params.mode === "fork" && res.newProjectId && res.newConversationId) {
        await client.refresh?.();
      }
      await refreshWorkspaces();
      if (params.mode === "fork" && res.newProjectId && res.newConversationId) {
        pinCodeProject(res.newProjectId);
        if (res.newGrantId) {
          privateStore.set(
            `selected-grant:${res.newProjectId}:${res.newConversationId}`,
            { grantId: res.newGrantId },
            selectedGrantStoreSchema,
          );
        }
        if (onSwitchWorkspace) {
          await onSwitchWorkspace({
            kind: "project",
            projectId: res.newProjectId,
            conversationId: res.newConversationId,
          });
        } else if (res.newGrantId) {
          selectGrant(res.newGrantId);
        }
      } else {
        await refreshWorkspaceStatus();
        await refreshTurnCheckpoints();
      }
      onDirectoriesChanged?.();
      invalidationBus.publish({
        reason: "workspace-changed",
        domains: ["workspace-code"],
        projectId,
        grantId: params.grantId,
        accessChanged: params.mode === "fork",
        at: new Date().toISOString(),
      });
      if (res.message) onNotice?.(res.message);
      return res;
    },
    [
      capability,
      client,
      privateStore,
      pinCodeProject,
      refreshWorkspaces,
      onSwitchWorkspace,
      selectGrant,
      refreshWorkspaceStatus,
      refreshTurnCheckpoints,
      onDirectoriesChanged,
      invalidationBus,
      projectId,
      onNotice,
    ],
  );

  const undoRewind = useCallback(async () => {
    if (!lastRewindBackup) return;
    await capability.undoRewind({
      backupId: lastRewindBackup.backupId,
      commandId: crypto.randomUUID(),
    });
    setLastRewindBackup(null);
    await refreshWorkspaceStatus();
    await refreshTurnCheckpoints();
    invalidationBus.publish({
      reason: "workspace-changed",
      domains: ["workspace-code"],
      projectId,
      ...(selectedGrantId ? { grantId: selectedGrantId } : {}),
      accessChanged: false,
      at: new Date().toISOString(),
    });
    onNotice?.("已撤销回滚，工作区与对话已恢复到回滚前状态。");
  }, [
    lastRewindBackup,
    capability,
    refreshWorkspaceStatus,
    refreshTurnCheckpoints,
    invalidationBus,
    projectId,
    selectedGrantId,
    onNotice,
  ]);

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

  const revertFile = useCallback(
    async (path: string) => {
      if (!selectedGrantId || !capability.revertFile) return;
      await capability.revertFile({
        grantId: selectedGrantId,
        relativePath: path,
        commandId: crypto.randomUUID(),
      });
      invalidationBus.publish({
        reason: "workspace-changed",
        domains: ["workspace-code"],
        projectId,
        grantId: selectedGrantId,
        paths: [path],
        accessChanged: false,
        at: new Date().toISOString(),
      });
      await refreshWorkspaceStatus();
      setOpenedPane((prev) =>
        prev && prev.path === path
          ? { ...prev, revision: prev.revision + 1 }
          : prev,
      );
      onNotice?.(`已还原文件 ${path} 的未提交改动。`);
    },
    [selectedGrantId, capability, invalidationBus, projectId, refreshWorkspaceStatus, onNotice],
  );

  const revertHunk = useCallback(
    async (path: string, hunkIndex: number, expectedSha256?: string) => {
      if (!selectedGrantId || !capability.revertHunk) return;
      await capability.revertHunk({
        grantId: selectedGrantId,
        relativePath: path,
        hunkIndex,
        ...(expectedSha256 ? { expectedSha256 } : {}),
        commandId: crypto.randomUUID(),
      });
      invalidationBus.publish({
        reason: "workspace-changed",
        domains: ["workspace-code"],
        projectId,
        grantId: selectedGrantId,
        paths: [path],
        accessChanged: false,
        at: new Date().toISOString(),
      });
      await refreshWorkspaceStatus();
      setOpenedPane((prev) =>
        prev && prev.path === path
          ? { ...prev, revision: prev.revision + 1 }
          : prev,
      );
      onNotice?.(`已撤销 ${path} 第 #${hunkIndex + 1} 处代码块改动。`);
    },
    [selectedGrantId, capability, invalidationBus, projectId, refreshWorkspaceStatus, onNotice],
  );

  return {
    projectId,
    conversationId,
    capability,
    invalidationBus,
    privateStore,
    supported,
    isProjectWorkspace,
    canChooseDirectory,
    choosingDirectory,
    addProjectDialogOpen,
    addProjectDialogTab,
    openAddProjectDialog,
    closeAddProjectDialog,
    pinnedProjectIds,
    activeProjectTitle,
    removeCodeProject,
    addProjectDirectory,
    addProjectToCode,
    grants,
    workspaces,
    workspacesLoading,
    refreshWorkspaces,
    selectWorkspace,
    promoteToProject,
    createWorktree,
    removeWorktree,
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
    turnCheckpoints,
    checkpointsByInputId,
    refreshTurnCheckpoints,
    selectedCheckpointId,
    selectedCheckpoint,
    turnDiffFiles,
    turnDiffLoading,
    openTurnChanges,
    clearTurnChanges,
    rewindTurn,
    lastRewindBackup,
    undoRewind,
    focusedThreadId,
    setFocusedThreadId,
    touchedPathsForFocusedThread,
    reviewedPaths,
    toggleReviewed,
    reviewedHunks,
    toggleReviewedHunk,
    reviewAnnotations,
    addReviewAnnotation,
    removeReviewAnnotation,
    clearReviewAnnotations,
    codingOnlyFilter,
    toggleCodingOnlyFilter,
    verifyCommands,
    verifyLoading,
    verifyRunning,
    lastVerifyResult,
    detectVerifyCommands,
    runVerifyCommand,
    revertFile,
    revertHunk,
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
