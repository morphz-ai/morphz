import {
  applicationFor,
  spaceKind,
  type Workspace,
} from "../../../../packages/core/src/model.js";
import {
  objectsApplication,
  readerApplication,
} from "../../../../packages/core/src/applications.js";
import { projectStatus } from "../../../../packages/core/src/projects.js";
import type { TextQuote } from "../../../../packages/core/src/text-quotes.js";
import type { CognitiveAppObjectLocator } from "../../../../packages/core/src/cognitive-app-object-locator.js";

/** Trusted current owner facts, not a guest state or a restored preference.
 * Human services still authorize every read/write; this only identifies the
 * work surface and keeps its local draft separate from builtin applications. */
export type CognitiveWorkSurface =
  | Readonly<{
      kind: "view";
      projectId: string;
      viewId: string;
      connectionId: string;
      authority: CognitiveAppObjectLocator["authority"];
    }>
  | Readonly<{ kind: "original"; locator: CognitiveAppObjectLocator }>;

/** JSON tuple encoding preserves opaque identifiers without delimiter
 * collisions. Mutable view/binding revisions and object versions are not
 * local draft identities; their validity belongs to the live owner gate. */
export function cognitiveWorkSurfaceKey(surface: CognitiveWorkSurface) {
  const source = surface.kind === "original" ? surface.locator : surface;
  const a = source.authority;
  return JSON.stringify([
    surface.kind,
    source.projectId,
    source.connectionId,
    [
      a.appId,
      a.version,
      a.definitionHash,
      a.instanceId,
      a.serviceId,
      a.dataAuthorityId,
    ],
    ...(surface.kind === "original"
      ? [surface.locator.contentId, surface.locator.object.objectId]
      : [surface.viewId]),
  ]);
}

export type WorkSurfaceView =
  "dialogue" | "inbox" | "content" | "desk" | "projects";

export type WorkSurfacePreferences = {
  view: WorkSurfaceView;
  projectId: string;
  projectOpen: boolean;
  artifactId: string | null;
  applications?: Record<string, string | null>;
  selectedConversations?: Record<string, string>;
  scriptLocation?: { productionId: string } | null;
};

type ConversationDraft = { id: string; projectId: string };
type ScriptEntry = { id: string; projectId: string; title: string };

export type WorkSurfaceInput<
  Draft extends ConversationDraft,
  Script extends ScriptEntry,
> = {
  state: Workspace | undefined;
  prefs: WorkSurfacePreferences;
  principalId: string;
  teamAuthentication: boolean;
  scriptLibrary: readonly Script[];
  contentScope: string;
  conversationDrafts: Readonly<Record<string, Draft>>;
  restoredPlace: { artifactId: string | null } | null;
  cognitiveSurface?: CognitiveWorkSurface | null;
  activeChannelConversation?: Workspace["conversations"][number] | null;
  activeCollaboratorId?: string | null;
  activeCodeProjectId?: string | null;
  activeLocalDocumentId?: string | null;
};

/** Derive the visible work surface without changing its objects or routing.
 * The work owner, conversation, and local view keys are distinct identities. */
export function deriveWorkSurface<
  Draft extends ConversationDraft,
  Script extends ScriptEntry,
>({
  state,
  prefs,
  principalId,
  teamAuthentication,
  scriptLibrary,
  contentScope,
  conversationDrafts,
  restoredPlace,
  cognitiveSurface,
  activeChannelConversation,
  activeCollaboratorId,
  activeCodeProjectId,
  activeLocalDocumentId,
}: WorkSurfaceInput<Draft, Script>) {
  const personalSpace = (kind: "desk" | "inbox" | "dialogue") =>
    state?.projects.find(
      (p) => p.kind === kind && p.ownerPrincipalId === principalId,
    );
  const navigationProject =
    prefs.view === "dialogue"
      ? personalSpace("dialogue")
      : prefs.view === "content"
        ? (state?.projects.find((p) => p.id === contentScope) ??
          personalSpace("desk"))
        : prefs.view === "desk" ||
            (prefs.view === "projects" && !prefs.projectOpen)
          ? personalSpace("desk")
          : prefs.view === "inbox"
            ? personalSpace("inbox")
            : (state?.projects.find(
                (p) => p.id === prefs.projectId && spaceKind(p) === "project",
              ) ??
              state?.projects.find((p) => spaceKind(p) === "project") ??
              personalSpace("desk"));
  const selectedDialogueChannelId =
    prefs.view === "dialogue" &&
    navigationProject?.kind === "dialogue" &&
    !prefs.selectedConversations?.[navigationProject.id]?.startsWith(
      "conv_collab_",
    )
      ? prefs.selectedConversations?.[navigationProject.id]
      : undefined;
  const selectedDialogueChannel =
    selectedDialogueChannelId &&
    navigationProject?.kind === "dialogue" &&
    selectedDialogueChannelId !== navigationProject.id
      ? (state?.conversations.find(
          (c) =>
            c.projectId === navigationProject.id &&
            c.id === selectedDialogueChannelId,
        ) ??
        (activeChannelConversation &&
        activeChannelConversation.projectId === navigationProject.id &&
        activeChannelConversation.id === selectedDialogueChannelId
          ? activeChannelConversation
          : undefined))
      : undefined;
  // An open object owns the next input; it does not retarget the shared
  // conversation or any already admitted activation.
  const deliveredProduction =
    !cognitiveSurface && prefs.scriptLocation
      ? scriptLibrary.find(
          (entry) => entry.id === prefs.scriptLocation!.productionId,
        )
      : undefined;
  const deliveredScript = deliveredProduction
    ? { production: deliveredProduction }
    : null;
  const project = cognitiveSurface
    ? state?.projects.find(
        (p) =>
          p.id ===
          (cognitiveSurface.kind === "original"
            ? cognitiveSurface.locator.projectId
            : cognitiveSurface.projectId),
      )
    : (state?.projects.find(
        (p) => p.id === deliveredScript?.production?.projectId,
      ) ??
      state?.projects.find(
        (p) =>
          p.id ===
          state.artifacts.find((a) => a.id === prefs.artifactId)?.projectId,
      ) ??
      (selectedDialogueChannel
        ? navigationProject
        : navigationProject &&
            ["dialogue", "inbox"].includes(navigationProject.kind ?? "")
          ? personalSpace("desk")
          : navigationProject));
  const isViewEligibleInstance = (
    i: Workspace["applicationInstances"][number],
  ) =>
    i.status === "open" &&
    !(prefs.view === "projects" && i.applicationId === "morphz.code");
  const applicationWorkspaceOpen =
    !cognitiveSurface &&
    !activeLocalDocumentId &&
    (!!deliveredScript ||
      prefs.view === "desk" ||
      (prefs.view === "projects" && prefs.projectOpen)) &&
    !!project &&
    projectStatus(project) === "active";
  const activeId =
    project && applicationWorkspaceOpen
      ? prefs.applications?.[project.id] === null
        ? null
        : (state?.applicationInstances.find(
            (i) =>
              i.id === prefs.applications?.[project.id] &&
              i.workspaceId === project.id &&
              isViewEligibleInstance(i),
          )?.id ??
          state?.applicationInstances.find(
            (i) => i.workspaceId === project.id && isViewEligibleInstance(i),
          )?.id ??
          null)
      : null;
  const rawActiveInstance = state?.applicationInstances.find(
    (i) =>
      i.id === activeId && i.workspaceId === project?.id && isViewEligibleInstance(i),
  );
  const codeTargetProject =
    rawActiveInstance?.applicationId === "morphz.code" && activeCodeProjectId
      ? state?.projects.find(
          (p) =>
            p.id === activeCodeProjectId &&
            spaceKind(p) === "project" &&
            projectStatus(p) === "active",
        )
      : undefined;
  const effectiveConversationProject = codeTargetProject ?? navigationProject;
  const projectIsolated =
    !teamAuthentication &&
    !!effectiveConversationProject &&
    spaceKind(effectiveConversationProject) === "project" &&
    effectiveConversationProject.contextMode === "isolated";
  const sharedDefault = !teamAuthentication && !projectIsolated;
  const defaultConversation = sharedDefault
    ? personalSpace("dialogue")?.id
    : effectiveConversationProject?.id;
  const collaboratorScopeId =
    rawActiveInstance?.applicationId === "morphz.collaborators" &&
    activeCollaboratorId
      ? activeCollaboratorId
      : null;
  const activeInstance =
    collaboratorScopeId && rawActiveInstance
      ? {
          ...rawActiveInstance,
          state: {
            ...rawActiveInstance.state,
            collaboratorId: collaboratorScopeId,
          },
        }
      : rawActiveInstance;
  const immersiveApplication = !!(
    state &&
    activeInstance &&
    applicationFor(
      state,
      activeInstance.applicationId,
      activeInstance.applicationVersion,
    ).ui.presentation === "immersive"
  );
  const artifact =
    !cognitiveSurface && !activeLocalDocumentId
      ? state?.artifacts.find(
        (a) =>
          activeInstance?.applicationId !== "morphz.script-studio" &&
          a.projectId === project?.id &&
          a.id ===
            (activeInstance?.applicationId === readerApplication.id
              ? activeInstance.state.artifactId
              : restoredPlace
                ? restoredPlace.artifactId
                : (prefs.artifactId ??
                  (prefs.view !== "inbox" &&
                  activeInstance?.applicationId === objectsApplication.id
                    ? activeInstance.state.artifactId
                    : null))),
      )
    : undefined;
  const activeProjectScope =
    codeTargetProject ??
    (prefs.view === "projects" && prefs.projectOpen
      ? navigationProject
      : undefined);
  const selectedConversation =
    selectedDialogueChannel ??
    state?.conversations.find(
      (c) =>
        !!activeProjectScope &&
        c.projectId === activeProjectScope?.id &&
        c.id === prefs.selectedConversations?.[activeProjectScope?.id ?? ""] &&
        (!sharedDefault || c.id !== activeProjectScope?.id),
    ) ??
    state?.conversations.find((c) => c.id === defaultConversation);
  const pendingConversation = activeProjectScope
    ? conversationDrafts[activeProjectScope.id]
    : undefined;
  const selectedDraft =
    activeProjectScope &&
    pendingConversation?.id ===
      prefs.selectedConversations?.[activeProjectScope.id]
      ? pendingConversation
      : undefined;
  const conversationId =
    selectedDraft?.id ??
    selectedConversation?.id ??
    (codeTargetProject ? defaultConversation : undefined) ??
    project?.id ??
    "";
  const conversationProjectId =
    selectedDraft?.projectId ??
    selectedConversation?.projectId ??
    codeTargetProject?.id ??
    project?.id ??
    "";
  const directoryProject = codeTargetProject ?? project;
  const directoryScope = `${directoryProject?.id}:${conversationId}`;
  const contextKey =
    conversationId +
    ":" +
    (cognitiveSurface
      ? "cognitive:" + cognitiveWorkSurfaceKey(cognitiveSurface)
      : activeLocalDocumentId
        ? "local-doc:" + activeLocalDocumentId
        : (artifact?.id ??
        (collaboratorScopeId && rawActiveInstance
          ? `${rawActiveInstance.id}:collab:${collaboratorScopeId}`
          : codeTargetProject && rawActiveInstance
            ? `${rawActiveInstance.id}:code:${codeTargetProject.id}`
            : activeInstance?.id) ??
        (navigationProject?.id ?? "") + ":" + prefs.view));
  const collaboratorSurface =
    rawActiveInstance?.applicationId === "morphz.collaborators" &&
    !!collaboratorScopeId;
  const baseExchangeKey =
    conversationId === defaultConversation
      ? prefs.view === "content"
        ? `${navigationProject?.id ?? conversationId}:content`
        : (navigationProject?.id ?? conversationId)
      : conversationId;
  const exchangeKey = collaboratorSurface
    ? `${baseExchangeKey}:collaborators`
    : baseExchangeKey;
  const legacyContextKey =
    (navigationProject?.id ?? "") +
    ":" +
    (artifact?.id ?? activeInstance?.id ?? prefs.view);
  const quoteKey = conversationId + ":quotes";
  const dialogueCanvas =
    prefs.view === "dialogue" &&
    !cognitiveSurface &&
    !activeLocalDocumentId &&
    !artifact &&
    !applicationWorkspaceOpen;

  return {
    navigationProject,
    deliveredScript,
    project,
    codeProject: codeTargetProject ?? null,
    sharedDefault,
    defaultConversation,
    applicationWorkspaceOpen,
    activeId,
    activeInstance,
    immersiveApplication,
    artifact,
    selectedConversation,
    selectedDraft,
    conversationId,
    conversationProjectId,
    directoryScope,
    contextKey,
    exchangeKey,
    defaultExchangeCollapsed: collaboratorSurface,
    legacyContextKey,
    quoteKey,
    dialogueCanvas,
    cognitiveSurface,
    legacyDraftAllowed: !cognitiveSurface,
  };
}

/** Default conversation drafts alone can read their old surface key. */
export function readWorkSurfaceDraft<T extends { textQuotes?: TextQuote[] }>(
  surface: {
    contextKey: string;
    legacyContextKey: string;
    quoteKey: string;
    conversationId: string;
    defaultConversation: string | undefined;
    legacyDraftAllowed?: boolean;
  },
  drafts: Readonly<Record<string, T>>,
  empty: T,
) {
  const surfaceDraft =
    drafts[surface.contextKey] ??
    (surface.legacyDraftAllowed !== false &&
    surface.conversationId === surface.defaultConversation
      ? drafts[surface.legacyContextKey]
      : undefined) ??
    empty;
  return {
    surfaceDraft,
    // Only selections cross surfaces within the same conversation.
    draft: {
      ...surfaceDraft,
      textQuotes: drafts[surface.quoteKey]?.textQuotes ?? [],
    },
  };
}

export function workSurfaceConversationId(
  surface: {
    project: { id: string } | undefined;
    conversationId: string;
    defaultConversation: string | undefined;
  },
  selectedConversations: Readonly<Record<string, string>> | undefined,
  workspaceId: string,
) {
  return workspaceId === surface.project?.id
    ? surface.conversationId
    : (selectedConversations?.[workspaceId] ??
        surface.defaultConversation ??
        workspaceId);
}
