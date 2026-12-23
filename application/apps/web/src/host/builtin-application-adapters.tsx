import { Suspense, lazy, type ReactNode } from "react";
import type { CollaboratorView } from "../../../../packages/core/src/collaborators.js";
import type { ScriptGeneration } from "../../../../packages/core/src/script-studio.js";
import type { ScriptLocation } from "../../../../packages/core/src/script-delivery.js";
import type { InputIntent } from "../../../../packages/core/src/input-intent.js";
import type { ReaderTarget } from "../../../../packages/core/src/reader.js";
import { readerViewStateSchema } from "../../../../packages/core/src/applications.js";
import type { InProcessAppHostContext } from "../../../../packages/cognitive-app-sdk/src/in-process.js";
import {
  BuiltinAppHostProvider,
  createBuiltinAppHostContext,
} from "./builtin-sdk-context.js";
import type { WorkspaceClient } from "../client.js";
import type { BuiltinApplicationSurface } from "../ApplicationHost.js";
import type { ScriptComposeResult } from "../ScriptStudio.js";
import type {
  WritingTarget,
  WritingWorkspace as WritingWorkspaceType,
} from "../features/writing/WritingWorkspace.js";
import type {
  CodeStream,
  CodeSupplementTarget,
} from "../features/code/CodeView.js";
import type { CodeWorkspaceController } from "../features/code/useCodeWorkspaceController.js";
import type { TerminalContext } from "../features/terminal/terminal-context.js";
import type { ReadingCompose } from "../Reader.js";
import type { ReadingContextChange } from "../ReadingContext.js";
import type { BrowserView } from "../desktop.js";
import {
  listingKind,
  type CatalogContentEntry,
} from "../catalog-content-entries.js";

const ScriptStudio = lazy(() =>
  import("../ScriptStudio.js").then((m) => ({ default: m.ScriptStudio })),
);
const BrowserHost = lazy(() =>
  import("../BrowserHost.js").then((m) => ({ default: m.BrowserHost })),
);
const WritingWorkspace = lazy(() =>
  import("../features/writing/WritingWorkspace.js").then((m) => ({
    default: m.WritingWorkspace,
  })),
);
const Terminal = lazy(() =>
  import("../features/terminal/Terminal.js").then((m) => ({
    default: m.Terminal,
  })),
);
const ActivityMonitor = lazy(() =>
  import("../features/monitor/ActivityMonitor.js").then((m) => ({
    default: m.ActivityMonitor,
  })),
);
const CodeView = lazy(() =>
  import("../features/code/CodeView.js").then((m) => ({ default: m.CodeView })),
);
const RoutinesWorkspace = lazy(() =>
  import("../features/routines/Routines.js").then((m) => ({
    default: m.RoutinesWorkspace,
  })),
);
const CognitionView = lazy(() =>
  import("../features/cognition/CognitionView.js").then((m) => ({
    default: m.CognitionView,
  })),
);
const CollaboratorsWorkspace = lazy(() =>
  import("../features/collaborators/CollaboratorsWorkspace.js").then((m) => ({
    default: m.CollaboratorsWorkspace,
  })),
);
const KeychainWorkspace = lazy(() =>
  import("../features/keychain/KeychainWorkspace.js").then((m) => ({
    default: m.KeychainWorkspace,
  })),
);
const Reader = lazy(() =>
  import("../Reader.js").then((m) => ({ default: m.Reader })),
);

export type BuiltinApplicationOptions = {
  conversationId?: string;
  codeStream?: CodeStream;
  codeWorkspace?: CodeWorkspaceController;
  onCodeSupplement?: (target: CodeSupplementTarget) => void;
  onOpenTerminal?: () => void;
  client: WorkspaceClient;
  scriptLocation?: ScriptLocation & {
    requestId: string;
    view?: "library" | "editor";
  };
  onScriptNavigate?: (
    productionId: string,
    itemId: string,
    view: "library" | "editor",
  ) => void;
  globalLibrary?: boolean;
  onOpenScript: (id: string, itemId?: string) => void;
  onScriptLibrary: () => void;
  onBrowserPage?: (page: BrowserView | null) => void;
  onTerminalContext?: (context: TerminalContext) => void;
  onInput?: () => void;
  onNativeDialog?: (open: boolean) => void;
  readingTarget?: ReaderTarget | null;
  readingRevision?: number | null;
  onReadingOpen: (id: string) => void;
  onReadingCompose: ReadingCompose;
  onReadingContext: ReadingContextChange;
  onReadingLibrary: () => void;
  onReadingJump: (target: ReaderTarget) => void;
  onReadingTargetConsumed: (requestId: string) => void;
  onCompose: (
    text: string,
    artifactId?: string,
    scriptGeneration?: ScriptGeneration,
  ) => ScriptComposeResult;
  onComposeIntent: (intent: InputIntent) => void;
  onOpen: (id: string) => void;
  collaboratorId?: string | null;
  collaboratorTab?: "chat" | "tasks" | "settings";
  collaboratorCreateTrigger?: number;
  agentName?: string;
  onSelectCollaborator?: (collaboratorId: string | null, tab?: "chat" | "tasks" | "settings") => void;
  onChangeCollaboratorTab?: (tab: "chat" | "tasks" | "settings") => void;
  onLocalToolsCountChange?: (count: number) => void;
  onOpenCollaboratorConversation?: (collaborator: CollaboratorView) => void;
  onOpenTask?: (taskId: string) => void;
  onOpenTasks?: () => void;
  onNotice: (message: string) => void;
  onAssociateProject?: Parameters<typeof WritingWorkspaceType>[0]["onAssociateProject"];
  writingTarget?: WritingTarget | null;
  onWritingTargetConsumed?: (requestId: string) => void;
  onWritingOpenInLibrary?: (id: string) => void;
  onWritingOpenReader?: (id: string) => void;
  projectTitles?: ReadonlyMap<string, string>;
};

/** Trusted, render-captured builtin UI integration; not a sandbox capability.
 * Construction borrows ports only. Child components own their lifecycles. */
export function createBuiltinApplicationAdapters({
  conversationId,
  codeStream,
  codeWorkspace,
  onCodeSupplement,
  onOpenTerminal,
  client,
  scriptLocation,
  onScriptNavigate,
  onOpenScript,
  onScriptLibrary,
  globalLibrary = false,
  onBrowserPage,
  onTerminalContext,
  onInput,
  onNativeDialog,
  readingTarget,
  readingRevision,
  onReadingOpen,
  onReadingCompose,
  onReadingContext,
  onReadingLibrary,
  onReadingJump,
  onReadingTargetConsumed,
  onCompose,
  onComposeIntent,
  onOpen,
  collaboratorId,
  collaboratorTab,
  collaboratorCreateTrigger,
  agentName,
  onSelectCollaborator,
  onChangeCollaboratorTab,
  onLocalToolsCountChange,
  onOpenCollaboratorConversation,
  onOpenTask,
  onOpenTasks,
  onNotice,
  onAssociateProject,
  writingTarget,
  onWritingTargetConsumed,
  onWritingOpenInLibrary,
  onWritingOpenReader,
  projectTitles,
}: BuiltinApplicationOptions) {
  const sdkContexts = new Map<string, InProcessAppHostContext>();
  function getBuiltinSdkContext(
    appId: string,
    version = "1.0.0",
  ): InProcessAppHostContext {
    const centerId = client.boot?.centerId ?? "local";
    const principalId = client.boot?.principalId ?? "local";
    const cacheKey = `${appId}:${centerId}:${principalId}`;
    let existing = sdkContexts.get(cacheKey);
    if (!existing) {
      existing = createBuiltinAppHostContext({
        appId,
        version,
        centerId,
        principalId,
      });
      sdkContexts.set(cacheKey, existing);
    }
    return existing;
  }

  function renderBuiltin({
    view,
    instance,
    workspaceId,
    selected,
    activeView,
    onReturn,
    onReturnDialogue,
    onClose,
    returnLabel,
    fallback,
    toolbarTarget,
  }: BuiltinApplicationSurface): ReactNode {
    const readingState =
      view === "reader"
        ? readerViewStateSchema.safeParse(instance.state)
        : null;
    const navigation = readingState?.success ? readingState.data : null;
    const windowTarget: ReaderTarget | null =
      navigation?.artifactId && navigation.revision && navigation.location
        ? {
            artifactId: navigation.artifactId,
            revision: navigation.revision,
            location: navigation.location,
            requestId:
              navigation.navigationId ?? `${instance.id}:${instance.revision}`,
          }
        : null;
    const content = view === "terminal" ? (
      <Terminal
        client={client}
        instance={instance}
        projectId={workspaceId}
        conversationId={conversationId}
        active={activeView}
        onNotice={onNotice}
        onContext={selected ? onTerminalContext : undefined}
      />
    ) : view === "monitor" ? (
      <ActivityMonitor
        key={JSON.stringify([client.boot?.centerId, client.boot?.principalId, workspaceId, conversationId])}
        client={client}
        projectId={workspaceId}
        conversationId={conversationId}
        active={activeView}
        onNotice={onNotice}
      />
    ) : view === "code" ? (
      <CodeView
        key={JSON.stringify([client.boot?.centerId, client.boot?.principalId, workspaceId, codeStream?.projectId, conversationId])}
        client={client}
        stream={codeStream}
        active={activeView}
        agentName={agentName}
        onOpen={onOpen}
        toolbarTarget={toolbarTarget}
        workspace={codeWorkspace}
        onSupplement={onCodeSupplement}
        onOpenTerminal={onOpenTerminal}
      />
    ) : view === "routines" ? (
      <RoutinesWorkspace client={client} projectId={workspaceId} active={activeView} toolbarTarget={toolbarTarget} />
    ) : view === "cognition" ? (
      <CognitionView
        client={client}
        projectId={workspaceId}
        active={activeView}
        onNotice={onNotice}
        toolbarTarget={toolbarTarget}
      />
    ) : view === "collaborators" ? (
      <CollaboratorsWorkspace
        client={client}
        active={activeView}
        toolbarTarget={toolbarTarget}
        selectedCollaboratorId={collaboratorId}
        activeTab={collaboratorTab}
        createTrigger={collaboratorCreateTrigger}
        agentName={agentName}
        onSelectCollaborator={(id, tab) => onSelectCollaborator?.(id, tab)}
        onChangeTab={(tab) => onChangeCollaboratorTab?.(tab)}
        onLocalToolsChanged={onLocalToolsCountChange}
        onOpenConversation={(collaborator) => {
          if (onSelectCollaborator) {
            onSelectCollaborator(collaborator.id, "chat");
          } else {
            onOpenCollaboratorConversation?.(collaborator);
          }
        }}
        onOpenTask={onOpenTask}
        onOpenTasks={onOpenTasks}
        onNotice={onNotice}
      />
    ) : view === "keychain" ? (
      <KeychainWorkspace
        key={JSON.stringify([client.boot?.centerId, client.boot?.principalId])}
        client={client}
        active={activeView}
        toolbarTarget={toolbarTarget}
        onNotice={onNotice}
      />
    ) : view === "writing" ? (
      <BuiltinAppHostProvider
        value={getBuiltinSdkContext(
          instance.applicationId ?? "writing",
          instance.applicationVersion ?? "1.0.0",
        )}
      >
        <WritingWorkspace
          client={client}
          projectId={workspaceId}
          viewId={instance.id}
          active={activeView}
          instance={instance}
          target={writingTarget}
          globalLibrary={globalLibrary}
          projectTitles={projectTitles}
          onOpenInLibrary={onWritingOpenInLibrary}
          onOpenReader={onWritingOpenReader}
          onAssociateProject={onAssociateProject}
          onTargetConsumed={onWritingTargetConsumed}
          onNotice={onNotice}
          toolbarTarget={toolbarTarget}
          sdkContext={getBuiltinSdkContext(
            instance.applicationId ?? "writing",
            instance.applicationVersion ?? "1.0.0",
          )}
        />
      </BuiltinAppHostProvider>
    ) : view === "browser" ? (
      <BrowserHost
        client={client}
        activeView={activeView}
        onReturn={onReturn}
        onReturnDialogue={onReturnDialogue}
        onClose={onClose}
        returnLabel={returnLabel}
        onInput={onInput}
        projectId={workspaceId}
        initialURL={
          typeof instance.state.url === "string" ? instance.state.url : ""
        }
        onPage={(page) => {
          onBrowserPage?.(page);
          if (page && page.url !== instance.state.url)
            void client
              .execute({
                type: "set-application-state",
                instanceId: instance.id,
                expectedRevision: instance.revision,
                state: { ...instance.state, url: page.url },
              })
              .catch((e) => onNotice(e.message));
        }}
        onResetHome={() => {
          onBrowserPage?.(null);
          if (instance.state.url) {
            void client
              .execute({
                type: "set-application-state",
                instanceId: instance.id,
                expectedRevision: instance.revision,
                state: { ...instance.state, url: "" },
              })
              .catch((e) => onNotice(e.message));
          }
        }}
      />
    ) : view === "reader" ? (
      <BuiltinAppHostProvider
        value={getBuiltinSdkContext(
          instance.applicationId ?? "reader",
          instance.applicationVersion ?? "1.0.0",
        )}
      >
        <Reader
          client={client}
          projectId={workspaceId}
          artifactId={
            typeof instance.state.artifactId === "string"
              ? instance.state.artifactId
              : undefined
          }
          revision={navigation?.revision ?? readingRevision}
          target={windowTarget ?? readingTarget}
          active={activeView}
          globalLibrary={globalLibrary}
          onOpen={onReadingOpen}
          onLibrary={onReadingLibrary}
          onJump={onReadingJump}
          onTargetConsumed={
            windowTarget
              ? (requestId) => {
                  if (requestId !== windowTarget.requestId) return;
                  if (readingTarget?.requestId)
                    onReadingTargetConsumed(readingTarget.requestId);
                  void client
                    .execute({
                      type: "set-application-state",
                      instanceId: instance.id,
                      expectedRevision: instance.revision,
                      state: {
                        artifactId: windowTarget.artifactId,
                        revision: windowTarget.revision,
                      },
                    })
                    .catch((error) => onNotice(error.message));
                }
              : onReadingTargetConsumed
          }
          onCompose={onReadingCompose}
          onContext={selected ? onReadingContext : undefined}
          onNotice={onNotice}
          onNativeDialog={onNativeDialog}
          toolbarTarget={toolbarTarget}
          sdkContext={getBuiltinSdkContext(
            instance.applicationId ?? "reader",
            instance.applicationVersion ?? "1.0.0",
          )}
        />
      </BuiltinAppHostProvider>
    ) : view === "script-studio" ? (
      <BuiltinAppHostProvider
        value={getBuiltinSdkContext(
          instance.applicationId ?? "script-studio",
          instance.applicationVersion ?? "1.0.0",
        )}
      >
        <ScriptStudio
          onNativeDialog={onNativeDialog}
          client={client}
          instance={instance}
          locationRequest={scriptLocation}
          onNavigate={onScriptNavigate}
          activeView={activeView}
          onCompose={(text, generation) => onCompose(text, undefined, generation)}
          onConceive={() => onComposeIntent("script")}
          globalLibrary={globalLibrary}
          onOpenScript={onOpenScript}
          onLibrary={onScriptLibrary}
          onNotice={onNotice}
          onAssociateProject={onAssociateProject}
          sdkContext={getBuiltinSdkContext(
            instance.applicationId ?? "script-studio",
            instance.applicationVersion ?? "1.0.0",
          )}
        />
      </BuiltinAppHostProvider>
    ) : (
      fallback
    );
    return <Suspense fallback={null}>{content}</Suspense>;
  }
  const openRecentContent = (entry: CatalogContentEntry) =>
    listingKind(entry) === "script"
      ? onOpenScript(
          entry.kind === "catalog" ? entry.value.appObjectId : entry.value.id,
        )
      : onOpen(entry.value.id);
  return { renderBuiltin, openRecentContent };
}
