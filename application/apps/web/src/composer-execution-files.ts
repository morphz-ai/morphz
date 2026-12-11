import { useEffect, useRef } from "react";
import {
  BrowserEdgeClient,
  browserWorkspaceScope,
  type BrowserConversation,
} from "../../../packages/browser-edge/src/client.js";
import { supportsBrowserEdgeStorage } from "../../../packages/browser-edge/src/identity.js";
import { openBrowserWorkspace } from "../../../packages/browser-edge/src/workspace.js";
import {
  browserWorkspaceSelection,
  type BrowserWorkspaceFile,
  type BrowserWorkspaceSelection,
  type ExecutionFile,
} from "../../../packages/core/src/execution-files.js";
import { executionFilesSchema } from "../../../packages/core/src/execution-files.js";
import { sessionPermissionsSnapshotSchema } from "../../../packages/core/src/session-permissions.js";
import type { Boot } from "./client.js";
import type { DesktopCloudState } from "./desktop.js";
import type { ComposerFileDrop } from "./MessageAttachments.js";
import type { InputDraft } from "./host/exchange-drafts.js";
import { applicationCall } from "./application-transport.js";

export function useComposerExecutionFiles(
  boot: Boot | undefined | null,
  conversation: BrowserConversation | undefined,
  draft: InputDraft,
  cloudState: DesktopCloudState | null,
  update: (change: (draft: InputDraft) => InputDraft) => void,
) {
  const generation = boot?.csrfToken;
  const enabled = Boolean(
    conversation && boot?.capabilities.browserEdge && generation,
  );
  const browserAvailable =
    enabled &&
    supportsBrowserEdgeStorage() &&
    !window.morphzDesktop?.application;
  const service = useRef<{
    generation: string;
    client: BrowserEdgeClient;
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
  const { centerId, principalId, projectId, conversationId } =
    conversation ?? {};
  useEffect(() => {
    if (
      !browserAvailable ||
      !generation ||
      !centerId ||
      !principalId ||
      !projectId ||
      !conversationId
    )
      return;
    void service.current?.client
      .restore({ centerId, principalId, projectId, conversationId }, generation)
      .catch(() => {});
  }, [
    browserAvailable,
    generation,
    centerId,
    principalId,
    projectId,
    conversationId,
  ]);
  const probePath = window.morphzDesktop?.pathForDroppedFile;
  const localEdge =
    cloudState?.mode === "cloud" &&
    cloudState.edge.targetId &&
    (cloudState.edge.state === "managed_online" ||
      cloudState.edge.state === "attached_external")
      ? cloudState.edge.targetId
      : undefined;
  const fileDrop: ComposerFileDrop = {
    references: [
      ...(draft.browserWorkspace
        ? [
            {
              key: draft.browserWorkspace.path,
              name: draft.browserWorkspace.name,
              label:
                draft.browserWorkspace.path === "/workspace"
                  ? "当前浏览器"
                  : "本机文件夹",
              remove: () =>
                update((current) => ({
                  ...current,
                  browserWorkspace: undefined,
                })),
            },
          ]
        : []),
      ...(draft.browserFiles ?? []).map((file) => ({
        key: file.id,
        name: file.name,
        label: "当前浏览器",
        remove: () =>
          update((current) => ({
            ...current,
            browserFiles: current.browserFiles?.filter(
              (entry) => entry.id !== file.id,
            ),
          })),
      })),
      ...(draft.executionFiles ?? []).map((file, index) => ({
        key: file.targetId + "/" + index,
        name: file.name,
        label: file.kind === "machine" ? "本机路径" : "当前浏览器",
        remove: () =>
          update((current) => ({
            ...current,
            executionFiles: current.executionFiles?.filter(
              (_, entry) => entry !== index,
            ),
          })),
      })),
    ],
  };

  if (browserAvailable && conversation) {
    const scope = browserWorkspaceScope(conversation);
    fileDrop.selectBrowserWorkspace = () =>
      update((current) => ({
        ...current,
        browserWorkspace: { path: "/workspace", name: "浏览器工作区" },
      }));
    const directoryPicker = (
      window as Window & {
        showDirectoryPicker?: (options: {
          mode: "readwrite";
        }) => Promise<FileSystemDirectoryHandle>;
      }
    ).showDirectoryPicker;
    if (directoryPicker)
      fileDrop.mountBrowserDirectory = async () => {
        const directory = await directoryPicker.call(window, {
          mode: "readwrite",
        });
        const mountId = crypto.randomUUID();
        const active = service.current;
        if (!active || active.generation !== generation)
          throw new Error("当前登录已变化。请重新选择本机文件夹。");
        await active.client.mount(scope, mountId, directory);
        const selected = browserWorkspaceSelection.parse({
          path: `/workspace/local/${mountId}`,
          name: directory.name.slice(0, 180),
        });
        update((current) => ({ ...current, browserWorkspace: selected }));
      };
    fileDrop.browser = async (files) => {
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
  if (
    enabled &&
    conversation &&
    !conversation.firstInputId &&
    localEdge &&
    probePath
  ) {
    fileDrop.machine = async () => {
      const policy = sessionPermissionsSnapshotSchema.parse(
        await applicationCall(
          "session-permissions.read",
          {
            projectId: conversation.projectId,
            conversationId: conversation.conversationId,
          },
          { identityGeneration: generation },
        ),
      );
      if (!policy.workspace.ready || policy.workspace.targetId !== localEdge)
        return undefined;
      return (files) => {
        const refs = executionFilesSchema.parse(
          files.map((file) => ({
            kind: "machine",
            targetId: localEdge,
            name: file.name.slice(0, 180),
            path: probePath(file),
          })),
        );
        update((current) => ({
          ...current,
          executionFiles: [...(current.executionFiles ?? []), ...refs],
        }));
      };
    };
  }
  const prepareBrowserFiles =
    browserAvailable && conversation && generation
      ? (
          files: BrowserWorkspaceFile[],
          workspace?: BrowserWorkspaceSelection,
        ): Promise<ExecutionFile[]> => {
          const active = service.current;
          if (active?.generation !== generation)
            throw new Error("当前登录已变化。文件已保留。");
          return active.client.bind(conversation, files, generation, workspace);
        }
      : undefined;
  return { fileDrop, prepareBrowserFiles };
}
