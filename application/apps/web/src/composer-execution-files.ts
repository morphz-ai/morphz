import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  BrowserEdgeClient,
  browserWorkspaceScope,
  type BrowserConversation,
} from "../../../packages/browser-edge/src/client.js";
import { supportsBrowserEdgeStorage } from "../../../packages/browser-edge/src/identity.js";
import {
  browserNicknameKey,
  detectBrowser,
  readBrowserNickname,
} from "../../../packages/browser-edge/src/presentation.js";
import { openBrowserWorkspace } from "../../../packages/browser-edge/src/workspace.js";
import { OFFICIAL_BROWSER_EXTENSION_IDS } from "../../../packages/core/src/browser-extension.js";
import {
  browserWorkspaceSelection,
  browserWorkspaceEntries,
  isMachineDirectory,
  machineKey,
  importedFilePath,
  type BrowserWorkspaceFile,
  type BrowserWorkspaceSelection,
  type ExecutionFile,
} from "../../../packages/core/src/execution-files.js";
import { executionFilesSchema } from "../../../packages/core/src/execution-files.js";
import { t } from "./i18n/index.js";
import { messageAttachmentSizeIssue } from "../../../packages/core/src/message-attachment-policy.js";
import type { InputAttachment } from "../../../packages/core/src/model.js";
import type { SessionEvaluationDefaults } from "../../../packages/core/src/session-evaluation.js";
import type { WorkspaceClient } from "./client.js";
import type { ComposerFileDrop } from "./MessageAttachments.js";
import type { InputDraft } from "./host/exchange-drafts.js";

export function useComposerExecutionFiles(
  client: WorkspaceClient,
  conversation: BrowserConversation | undefined,
  draft: InputDraft,
  update: (change: (draft: InputDraft) => InputDraft) => void,
  workspaceTitle: string,
) {
  const boot = client.boot;
  const generation = boot?.csrfToken;
  const hasDraftScope = Boolean(conversation && generation);
  const desktop = window.morphzDesktop;
  const browserAvailable =
    hasDraftScope && supportsBrowserEdgeStorage() && !desktop?.application;
  const canBindBrowser =
    browserAvailable && Boolean(boot?.capabilities.browserEdge);
  const service = useRef<{
    generation: string;
    client: BrowserEdgeClient;
  } | null>(null);
  const [boundBrowser, setBoundBrowser] = useState<{
    scope: string;
    generation: string;
    targetId: string;
    profileId?: string;
  } | null>(null);
  useEffect(() => {
    if (!generation) return;
    const client = new BrowserEdgeClient();
    service.current = { generation, client };
    return () => {
      service.current = null;
      client.close();
    };
  }, [generation]);
  const { centerId, principalId, projectId, conversationId, firstInputId } =
    conversation ?? {};
  const browserScope =
    browserAvailable && conversation
      ? browserWorkspaceScope(conversation)
      : undefined;
  useEffect(() => {
    service.current?.client.activateWorkspace(browserScope);
  }, [generation, browserScope]);
  useEffect(() => {
    if (
      !canBindBrowser ||
      !generation ||
      !centerId ||
      !principalId ||
      !projectId ||
      !conversationId ||
      firstInputId
    )
      return;
    const subject = { centerId, principalId, projectId, conversationId };
    let active = true;
    void service.current?.client
      .connect(subject, generation, false)
      .then((targetId) => {
        if (!active) return;
        setBoundBrowser({
          scope: browserWorkspaceScope(subject),
          generation,
          targetId,
          profileId: service.current?.client.bindingFor(targetId)?.profile_id,
        });
        window.dispatchEvent(new Event("morphz:execution-targets-changed"));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [
    canBindBrowser,
    generation,
    centerId,
    principalId,
    projectId,
    conversationId,
    firstInputId,
  ]);
  const nativeFiles = desktop?.composerFiles;
  const desktopScope =
    conversation && generation && nativeFiles
      ? {
          projectId: conversation.projectId,
          conversationId: conversation.conversationId,
        }
      : undefined;
  // Read by the installed extension only at the user's pairing gesture.
  // No API credential, model data or messages leave the web application.
  useEffect(() => {
    if (
      !boundBrowser ||
      boundBrowser.generation !== generation ||
      boundBrowser.scope !== browserScope
    )
      return;
    const key = "morphz:active-browser-workspace";
    // A display suggestion only. Keep it out of the binding and worker wire.
    const titleKey = key + ":title";
    const title = JSON.stringify({
      scope: boundBrowser.scope,
      title: workspaceTitle.slice(0, 60),
    });
    const route = {
      scope: boundBrowser.scope,
      binding: {
        target_id: boundBrowser.targetId,
        node_id: boundBrowser.targetId,
        profile_id: boundBrowser.profileId,
      },
    };
    const value = JSON.stringify(route);
    try {
      sessionStorage.setItem(key, value);
    } catch {
      return;
    }
    try {
      sessionStorage.setItem(titleKey, title);
    } catch {}
    return () => {
      try {
        if (sessionStorage.getItem(key) === value)
          sessionStorage.removeItem(key);
        if (sessionStorage.getItem(titleKey) === title)
          sessionStorage.removeItem(titleKey);
      } catch {}
    };
  }, [boundBrowser, generation, browserScope, workspaceTitle]);

  // Ask only the official extension in the current profile. The extension
  // requires a prior user-confirmed enrollment and rechecks the local binding.
  // A missing / disabled extension must never block sandbox-only operation.
  const latestTitle = useRef(workspaceTitle);
  latestTitle.current = workspaceTitle;
  useEffect(() => {
    if (
      !boundBrowser?.profileId ||
      boundBrowser.generation !== generation ||
      boundBrowser.scope !== browserScope ||
      window.top !== window
    )
      return;
    const { profileId, targetId, scope } = boundBrowser;
    const runtime = (
      window as Window & {
        chrome?: {
          runtime?: {
            sendMessage?: (id: string, message: unknown) => Promise<unknown>;
          };
        };
      }
    ).chrome?.runtime;
    if (!runtime?.sendMessage) return;
    const payload = {
      type: "workspace-state",
      scope,
      name: latestTitle.current.slice(0, 60),
      binding: {
        node_id: targetId,
        target_id: targetId,
        profile_id: profileId,
      },
    };
    for (const extensionId of OFFICIAL_BROWSER_EXTENSION_IDS) {
      try {
        void runtime.sendMessage(extensionId, payload).catch(() => {});
      } catch {
        // Chromium also throws synchronously while the extension is reloaded.
      }
    }
  }, [boundBrowser, generation, browserScope]);

  function replaceBrowserFile(
    file: BrowserWorkspaceFile,
    attachment?: InputAttachment,
  ) {
    update((current) => {
      if (!current.browserFiles?.some((entry) => entry.id === file.id))
        return current;
      return {
        ...current,
        browserFiles: current.browserFiles.filter(
          (entry) => entry.id !== file.id,
        ),
        ...(attachment
          ? { attachments: [...(current.attachments ?? []), attachment] }
          : {}),
      };
    });
  }

  function replaceMachineFile(
    file: ExecutionFile,
    index: number,
    source?: string,
    attachment?: InputAttachment,
  ) {
    update((current) => {
      const key = file.kind === "machine" ? machineKey(file) : undefined;
      const entries = current.executionFiles ?? [];
      if (
        attachment &&
        (!key ||
          current.desktopFileSources?.[key] !== source ||
          !entries.some(
            (entry) => entry.kind === "machine" && machineKey(entry) === key,
          ))
      )
        return current;
      const remaining = entries.filter((entry, entryIndex) =>
        key && entry.kind === "machine"
          ? machineKey(entry) !== key
          : entryIndex !== index,
      );
      const sources = { ...current.desktopFileSources };
      if (key) delete sources[key];
      return {
        ...current,
        desktopFileSources: sources,
        executionFiles: remaining,
        ...(attachment
          ? { attachments: [...(current.attachments ?? []), attachment] }
          : {}),
      };
    });
  }

  const fileDrop: ComposerFileDrop = {
    localSource: desktop?.application ? "desktop" : "browser",
    references: [
      ...browserWorkspaceEntries(draft.browserWorkspace).map((workspace) => ({
        key: workspace.path,
        name: workspace.name,
        directory: true,
        remove: () =>
          update((current) => {
            const remaining = browserWorkspaceEntries(
              current.browserWorkspace,
            ).filter((entry) => entry.path !== workspace.path);
            return {
              ...current,
              browserWorkspace: remaining.length ? remaining : undefined,
            };
          }),
      })),
      ...(draft.browserFiles ?? []).map((file) => ({
        key: file.id,
        name: file.name,
        remove: () => replaceBrowserFile(file),
        ...(browserScope && generation
          ? {
              upload: async () => {
                const workspace = await openBrowserWorkspace(browserScope);
                const stored = await workspace.file(importedFilePath(file));
                const sizeIssue = messageAttachmentSizeIssue({
                  name: file.name,
                  size: stored.size,
                });
                if (sizeIssue) throw new Error(sizeIssue);
                const { assetId, mime } = await client.uploadAttachment(
                  new File([stored], file.name, { type: file.mime }),
                  generation,
                );
                replaceBrowserFile(file, { assetId, mime, name: file.name });
              },
            }
          : {}),
      })),
      ...(draft.executionFiles ?? []).map((file, index) => {
        const directory = isMachineDirectory(file);
        const source =
          file.kind === "machine" && !directory
            ? draft.desktopFileSources?.[machineKey(file)]
            : undefined;
        return {
          key:
            file.kind === "machine" && source
              ? source
              : file.targetId + "/" + index,
          name: file.name,
          directory,
          remove: () => replaceMachineFile(file, index),
          ...(nativeFiles && desktopScope && generation && source
            ? {
                upload: async () => {
                  const attachment = await nativeFiles.upload(
                    desktopScope,
                    generation,
                    source,
                  );
                  replaceMachineFile(file, index, source, attachment);
                },
              }
            : {}),
        };
      }),
    ],
  };

  if (browserScope) {
    const scope = browserScope;
    const addWorkspace = (directories: BrowserWorkspaceSelection[]) =>
      update((current) => {
        const existing = browserWorkspaceEntries(current.browserWorkspace);
        return {
          ...current,
          browserWorkspace: [
            ...existing,
            ...directories.filter(
              (next) => !existing.some((old) => old.path === next.path),
            ),
          ],
        };
      });
    const mount = async (directory: FileSystemDirectoryHandle) => {
      const active = service.current;
      if (!active || active.generation !== generation)
        throw new Error(t("common_a.executionFiles.loginChangedRepickFolder"));
      const mountId = crypto.randomUUID();
      const selected = browserWorkspaceSelection.parse({
        path: `/workspace/local/${mountId}`,
        name: directory.name.slice(0, 180),
      });
      await active.client.mount(scope, mountId, directory);
      return selected;
    };
    if (canBindBrowser) {
      fileDrop.selectBrowserWorkspace = () =>
        addWorkspace([
          {
            path: "/workspace",
            name: t("common_a.executionFiles.browserWorkspace"),
          },
        ]);
      fileDrop.acceptsDirectories =
        typeof DataTransferItem !== "undefined" &&
        "getAsFileSystemHandle" in DataTransferItem.prototype;
    }
    const directoryPicker = (
      window as Window & {
        showDirectoryPicker?: (options: {
          mode: "readwrite";
        }) => Promise<FileSystemDirectoryHandle>;
      }
    ).showDirectoryPicker;
    if (directoryPicker && canBindBrowser)
      fileDrop.mountBrowserDirectory = async () => {
        const directory = await directoryPicker.call(window, {
          mode: "readwrite",
        });
        addWorkspace([await mount(directory)]);
      };
    fileDrop.addLocal = async (files, directories) => {
      if (directories.length) {
        // Start all handle requests before yielding. Never flatten directory
        // contents into browser imports or request extra write access.
        const handles = await Promise.all(
          directories.map((item) => {
            const entry = item as DataTransferItem & {
              getAsFileSystemHandle(): Promise<FileSystemHandle | null>;
            };
            return entry.getAsFileSystemHandle();
          }),
        );
        const folders = handles.filter(
          (handle): handle is FileSystemDirectoryHandle =>
            handle?.kind === "directory",
        );
        if (folders.length !== directories.length)
          throw new Error(
            t("common_a.executionFiles.unreadableDroppedFolder"),
          );
        addWorkspace(await Promise.all(folders.map(mount)));
      }
      if (!files.length) return;
      const workspace = await openBrowserWorkspace(scope);
      const staged: BrowserWorkspaceFile[] = [];
      try {
        for (const file of files) staged.push(await workspace.importFile(file));
      } finally {
        if (staged.length)
          update((current) => ({
            ...current,
            browserFiles: [...(current.browserFiles ?? []), ...staged],
          }));
      }
    };
  }
  if (nativeFiles && desktopScope && generation) {
    fileDrop.acceptsDirectories = true;
    if (nativeFiles.isTransientFile) {
      fileDrop.isTransientLocalFile = nativeFiles.isTransientFile;
    }
    fileDrop.addLocal = async (files) => {
      const selected = await nativeFiles.stage(desktopScope, generation, files);
      const references = executionFilesSchema.parse(
        selected.map(({ source: _, ...file }) => file),
      );
      update((current) => {
        const entries = [...(current.executionFiles ?? [])];
        const sources = { ...current.desktopFileSources };
        for (const [index, file] of references.entries()) {
          if (file.kind !== "machine") continue;
          const key = machineKey(file);
          if (
            !entries.some(
              (entry) => entry.kind === "machine" && machineKey(entry) === key,
            )
          )
            entries.push(file);
          const source = selected[index]!.source;
          if (source) sources[key] = source;
          else delete sources[key];
        }
        return {
          ...current,
          executionFiles: entries,
          desktopFileSources: sources,
        };
      });
    };
  } else if (hasDraftScope && !browserScope) {
    fileDrop.addLocal = async () => {
      throw new Error(
        desktop?.application
          ? t("common_a.executionFiles.desktopFileUnavailable")
          : t("common_a.executionFiles.browserCannotStage"),
      );
    };
  }

  const prepareBrowserFiles =
    canBindBrowser && conversation && generation
      ? (
          files: BrowserWorkspaceFile[],
          workspace?: InputDraft["browserWorkspace"],
          initialSessionEvaluation?: SessionEvaluationDefaults,
        ): Promise<ExecutionFile[]> => {
          const active = service.current;
          if (active?.generation !== generation)
            throw new Error(t("common_a.executionFiles.loginChangedFilesKept"));
          return active.client.bind(
            conversation,
            files,
            generation,
            workspace,
            initialSessionEvaluation,
          );
        }
      : undefined;
  const prepareBrowserDefault =
    canBindBrowser && conversation && generation
      ? async (initialSessionEvaluation?: SessionEvaluationDefaults) => {
          const active = service.current;
          if (!active || active.generation !== generation) return;
          return active.client.connect(
            conversation,
            generation,
            false,
            initialSessionEvaluation,
          );
        }
      : undefined;
  const currentBrowserTargetId =
    boundBrowser?.scope === browserScope &&
    boundBrowser?.generation === generation
      ? boundBrowser?.targetId
      : undefined;
  const nicknameKey =
    canBindBrowser && conversation
      ? browserNicknameKey(conversation)
      : undefined;
  const subscribeNickname = useCallback(
    (notify: () => void) => {
      if (!nicknameKey) return () => {};
      const changed = (event: StorageEvent) => {
        if (event.key === nicknameKey || event.key === null) notify();
      };
      window.addEventListener("storage", changed);
      return () => window.removeEventListener("storage", changed);
    },
    [nicknameKey],
  );
  const nickname = useSyncExternalStore(
    subscribeNickname,
    () => (nicknameKey ? readBrowserNickname(nicknameKey) : ""),
    () => "",
  );
  const currentBrowser =
    nicknameKey && conversation && generation
      ? {
          ...detectBrowser(),
          nickname,
          async rename(value: string, rememberOnly = false) {
            const active = service.current;
            if (active?.generation !== generation)
              throw new Error(t("common_a.executionFiles.loginChangedRetry"));
            await active.client.setNickname(
              conversation,
              generation,
              value,
              Boolean(currentBrowserTargetId) && !rememberOnly,
            );
            if (currentBrowserTargetId && !rememberOnly)
              window.dispatchEvent(
                new Event("morphz:execution-targets-changed"),
              );
          },
        }
      : undefined;
  return {
    fileDrop,
    prepareBrowserFiles,
    prepareBrowserDefault,
    currentBrowserTargetId,
    currentBrowser,
    canBindBrowser,
  };
}
