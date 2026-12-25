import { startTransition, useCallback, useEffect, useRef, useState } from "react";
import { isStartupSplashFlying } from "./StartupButterflyStage.js";
import type { CollaboratorView } from "../../../packages/core/src/collaborators.js";
import { interactiveRowEdits } from "../../../packages/core/src/interactive.js";
import { migrateContentLocalState } from "./content-local-migration.js";
import { z } from "zod";
import type { WorkRelationKind } from "../../../packages/core/src/work-relations.js";
import { scriptOutputSchema } from "../../../packages/core/src/script-delivery.js";
import {
  speechStreamStateSchema,
  type SpeechStreamCommand,
} from "../../../packages/core/src/speech-stream.js";
import {
  connectionDetailsSchema,
  type ConfigureConnection,
} from "../../../packages/core/src/connection.js";
import { taskRuntimeSchema } from "../../../packages/core/src/task-runtime.js";
import { retainTaskRuntimeProjections } from "./task-runtime-projection.js";
import { t, translate } from "./i18n/index.js";
import {
  migrateLegacyLocalState,
  migrateApplicationLocalState,
  migrateReadingLocalState,
} from "./legacy-storage.js";
import {
  draftOwner,
  scopedStorage,
  storageScope,
} from "./local-preferences.js";
export {
  draftKey,
  readLocal,
  scopedStorage,
  storageScope,
  writeLocal,
} from "./local-preferences.js";
import { applicationStoragePrefix } from "../../../packages/core/src/application-names.js";
import {
  withSavedInputs,
  withoutSavedInputs,
  inputSubmissionSchema,
} from "./local-saved-inputs.js";
import {
  applicationCall,
  applicationIdentity,
  RequestError,
  subscribeRuntimeStatus,
  subscribeWorkspaceChanges,
  subscribeWorkspaceDomainChanges,
} from "./application-transport.js";
import { createRefreshDrain } from "./refresh-drain.js";
import {
  applyLiveRuntimeProjection,
  retainRuntimeAfterNavigationConflict,
} from "./data/runtime-status-projection.js";
import {
  PlatformClient,
  scriptLibraryEntrySchema,
  type HistoryCursor,
  type PlatformContentCount,
  type ScriptOverview,
  type TaskCursor,
} from "./platform-client.js";
import type { LiveScriptDraft } from "../../../packages/script-studio/src/store.js";
import type { ScriptDraft } from "../../../packages/core/src/script-studio.js";
import type { ScriptEditorProduction } from "./script-editor-reader.js";
import { createScriptEditorReads } from "./data/script-editor-reads.js";
import { createContentReads } from "./data/content-reads.js";
import { readArtifactVersionPage } from "./data/artifact-version-reads.js";
import { createReaderReads } from "./data/reader-reads.js";
import { createReaderInteractions } from "./data/reader-interactions.js";
import { createBookmarkInteractions } from "./data/bookmark-interactions.js";
import { createCognitiveAppManagement } from "./data/cognitive-app-management.js";
import {
  createObjectInteractions,
  annotateObjectOperation,
  linkWorkOperation,
} from "./data/object-interactions.js";
import { createTaskInteractions } from "./data/task-interactions.js";
import { createLocalInputDelivery } from "./data/local-input-delivery.js";
import {
  discardLocalSavedInput,
  type DiscardSavedInputOutcome,
} from "./data/local-saved-input-recovery.js";
import {
  createOperationDelivery,
  UnsentOperationError,
} from "./data/operation-delivery.js";
export { operationMayCommitBeforeError } from "./data/operation-delivery.js";
import {
  createApplicationViewDelivery,
  type ApplicationViewWrite,
} from "./data/application-view-delivery.js";
import { createExecutionInteractions } from "./data/execution-interactions.js";
import {
  createApprovalReconciliationState,
  createExecutionApprovalReader,
} from "./data/execution-approval.js";
import { createTerminalInteractions } from "./data/terminal-interactions.js";
import {
  readPlatformWorkspace,
  reusableNavigationCatalog,
  navigationReadStillCurrent,
  readCachedScriptOverview,
  taskArtifactFromHead,
  type PlatformNavigationCache,
  contentVersionTitle,
  scriptLibraryEntryFromContent,
} from "./platform-workspace-view.js";
import {
  createConversationHistory,
  type ConversationHistory,
  type HistoryScope,
} from "./data/conversation-history.js";
import { contentVisits } from "./recent-content.js";
import {
  composerPopoverCache,
  modelCatalogCache,
  notificationsCacheState,
  profileStartupCache,
  sessionEvaluationStartupCache,
  syncWorkspaceCacheScope,
} from "./cache/workspace-caches.js";
import {
  clearStartupScopeHint,
  writeStartupScopeHint,
} from "./startup-preload-hint.js";
import type { CognitiveAppCatalogSnapshot } from "./cognitive-app-client.js";
import { runPendingFileImport } from "./pending-file-import.js";
export { RequestError } from "./application-transport.js";
import type {
  SearchRequest,
  SearchResult,
} from "../../../packages/core/src/retrieval.js";
import {
  conversationRuntimeSchema,
  artifactOutputSchema,
  disconnectedRuntime,
  type ConversationRuntime,
} from "../../../packages/core/src/conversation.js";
import {
  contentOrganizationChangesSchema,
  stateSchema,
  taskContentSchema,
  type Operation,
  type Receipt,
  type Workspace,
} from "../../../packages/core/src/model.js";
import {
  applicationStateSchema,
  type ApplicationInstance,
} from "../../../packages/core/src/applications.js";
import {
  closeLocalBuiltinAppView,
  isBuiltinViewApplication,
  isLocalBuiltinViewId,
  launchLocalBuiltinAppView,
  mergeWithLocalBuiltinAppViews,
  saveLocalBuiltinAppView,
} from "./data/local-builtin-app-views.js";
import { referencePageSchema } from "../../../packages/core/src/object-reference.js";
const bootSchema = z.object({
  centerId: z.string().uuid(),
  workspace: stateSchema,
  scriptLibrary: z.array(scriptLibraryEntrySchema).default([]),
  outputs: z.array(artifactOutputSchema).default([]),
  objectReferences: z.record(z.string(),referencePageSchema).optional(),
  scriptOutputs: z.array(scriptOutputSchema).default([]),
  csrfToken: z.string(),
  principalId: z.string(),
  actantId: z.string(),
  capabilities: z.object({
    runtime: z.boolean(),
    teamAuthentication: z.boolean(),
    conversationOnFirstInput: z.boolean().default(false),
    directedInput: z.boolean().default(false),
    commentDiscussions: z.boolean().default(false),
    browserEdge: z.boolean().optional(),
    localFiles: z.boolean().default(false),
    agentDirectories: z.boolean().default(false),
    modelSettings: z.boolean().default(false),
    keychain: z.boolean().optional(),
    sessionEvaluationSettings: z.boolean().optional(),
    webSearchSettings: z.literal(true).optional(),
    requestApprovalSettings: z.boolean().optional(),
    taskCompletion: z.boolean().default(false),
    browserBookmarks: z.boolean().default(false),
    cloudWorkspaceProjection: z.literal(true).optional(),
  }),
  runtime: conversationRuntimeSchema.default(disconnectedRuntime),
  activityByProject: z.record(z.string(), z.string().datetime()).default({}),
  taskRuns: z.record(z.string(), taskRuntimeSchema).default({}),
  localSavedInputIds: z.array(z.string()).default([]),
  localInputSubmissions: z
    .record(z.string(), inputSubmissionSchema)
    .default({}),
});
export type Boot = z.infer<typeof bootSchema>;
const savedInputScope = (identity: {
  centerId: string;
  principalId: string;
  actantId: string;
}) => `${identity.centerId}:${identity.principalId}:${identity.actantId}`;
export type SpeechScope = {
  projectId: string;
  artifactId?: string;
  revision?: number;
};

async function scriptDraftForDomain(
  source: PlatformClient,
  draft: ScriptDraft,
): Promise<LiveScriptDraft> {
  const sources: LiveScriptDraft["sources"] = [];
  for (const ref of draft.sources) {
    const entry = await source.getContent(ref.artifactId);
    if (entry.appId !== "morphz.objects" || entry.availability !== "available")
      throw new Error(t("common_a.client.invalidReferenceSource"));
    sources.push({
      appId: entry.appId,
      instanceId: entry.instanceId,
      objectId: entry.appObjectId,
      versionRef: String(ref.revision),
      quote: ref.quote,
    });
  }
  return { ...draft, sources };
}

function mutationIdentityKey(
  boot: Pick<Boot, "centerId" | "principalId" | "csrfToken">,
): string {
  return JSON.stringify([boot.centerId, boot.principalId, boot.csrfToken]);
}

type PendingMutationRefreshState = {
  localAppViews: ApplicationInstance[];
  appViews: ApplicationInstance[];
  otherPending: number;
};

const pendingMutationRefreshes = new Map<
  string,
  PendingMutationRefreshState
>();

function mutationRefreshState(
  identityKey: string,
): PendingMutationRefreshState {
  let state = pendingMutationRefreshes.get(identityKey);
  if (!state) {
    if (pendingMutationRefreshes.size >= 16) {
      const oldest = pendingMutationRefreshes.keys().next().value;
      if (oldest !== undefined) pendingMutationRefreshes.delete(oldest);
    }
    state = { localAppViews: [], appViews: [], otherPending: 0 };
    pendingMutationRefreshes.set(identityKey, state);
  }
  return state;
}

function recordLocalAppViewReceipt(
  identity: Boot,
  instance: ApplicationInstance,
) {
  mutationRefreshState(mutationIdentityKey(identity)).localAppViews.push(
    instance,
  );
}

function recordConfirmedAppViewReceipt(
  identity: Boot,
  instance: ApplicationInstance,
) {
  mutationRefreshState(mutationIdentityKey(identity)).appViews.push(
    instance,
  );
}

function recordOtherMutationRefresh(identity: Boot) {
  mutationRefreshState(mutationIdentityKey(identity)).otherPending += 1;
}

export async function executePlatformOperation(
  source: PlatformClient,
  identity: Boot,
  command: {
    commandId: string;
    operation: Operation;
    applicationInstanceId?: string;
  },
  dispatch: boolean,
): Promise<Receipt> {
  const { commandId, operation: op } = command;
  const done = (entityId: string): Receipt => ({
    commandId,
    entityId,
    workspaceRevision: identity.workspace.revision + 1,
  });
  const finishOther = (entityId: string): Receipt => {
    recordOtherMutationRefresh(identity);
    return done(entityId);
  };
  if (op.type === "record-input") {
    if (!dispatch)
      throw new Error(t("common_a.client.requireUnifiedSession"));
    const result = (await applicationCall("platform.message", command, {
      identityGeneration: identity.csrfToken,
      signal: AbortSignal.timeout(op.continuation ? 35000 : 25000),
    })) as { entityId: string };
    return finishOther(result.entityId);
  }
  if (op.type === "install-application") {
    await source.installUiPackage(commandId, op.manifest);
    return finishOther(`${op.manifest.id}@${op.manifest.version}`);
  }
  if (op.type === "uninstall-application") {
    await source.uninstallUiPackage(
      commandId,
      op.applicationId,
      op.applicationVersion,
    );
    return finishOther(`${op.applicationId}@${op.applicationVersion}`);
  }
  if (op.type === "create-project") {
    // The command identity is also the new object identity. A lost response
    // must never create a second object when the saved command is retried.
    const projectId = commandId;
    await source.createProject(op.title, commandId, projectId, {
      ...(op.description !== undefined ? { description: op.description } : {}),
      ...(op.instructions !== undefined
        ? { instructions: op.instructions }
        : {}),
      ...(op.contextMode !== undefined ? { contextMode: op.contextMode } : {}),
    });
    return finishOther(projectId);
  }
  if (op.type === "organize-content") {
    const changes = contentOrganizationChangesSchema.safeParse(op.changes);
    if (!changes.success)
      throw new UnsentOperationError(
        changes.error.issues[0]?.message ??
          t("common_a.client.invalidOrganizeParams"),
      );
    const entry =
      op.target.kind === "script"
        ? await source.resolveContent({
            appId: "morphz.script-studio",
            appObjectId: op.target.id,
          })
        : await source.getContent(op.target.id);
    if (
      entry.availability !== "available" ||
      (op.target.kind === "script"
        ? entry.appId !== "morphz.script-studio" ||
          entry.appObjectId !== op.target.id
        : entry.appId === "morphz.script-studio")
    )
      throw new UnsentOperationError(
        t("common_a.client.contentNotOrganizable"),
      );
    const contentId = entry.id;
    if (op.changes.title !== undefined) {
      const input = {
        commandId,
        contentId,
        expectedCatalogRevision: op.expectedRevision,
        title: op.changes.title,
      };
      if (op.target.kind === "script") await source.renameScript(input);
      else await source.renameObject(input);
      return finishOther(op.target.id);
    }
    if (op.changes.newProjectTitle !== undefined) {
      await source.createProjectForContent({
        commandId,
        projectId: commandId,
        title: op.changes.newProjectTitle,
        contentId,
        expectedRevision: op.expectedRevision,
      });
    } else {
      if (!op.changes.projectId)
        throw new UnsentOperationError(
          t("common_a.client.selectTargetProject"),
        );
      await source.moveContent({
        commandId,
        contentId,
        targetProjectId: op.changes.projectId,
        expectedRevision: op.expectedRevision,
      });
    }
    return finishOther(op.target.id);
  }
  if (op.type === "annotate")
    return annotateObjectOperation(
      source,
      op,
      commandId,
      done,
      UnsentOperationError,
    );
  if (op.type === "link-artifacts")
    return linkWorkOperation(source, op, commandId, done);
  if (
    op.type === "update-project" &&
    (op.description !== undefined || op.instructions !== undefined) &&
    !op.title &&
    !op.state
  ) {
    await source.updateProject({
      projectId: op.projectId,
      expectedRevision: op.expectedRevision,
      ...(op.description !== undefined ? { description: op.description } : {}),
      ...(op.instructions !== undefined
        ? { instructions: op.instructions }
        : {}),
      commandId,
    });
    return finishOther(op.projectId);
  }
  if (op.type === "update-project" && op.title && !op.state) {
    await source.renameProject(
      op.projectId,
      op.title,
      op.expectedRevision,
      commandId,
    );
    return finishOther(op.projectId);
  }
  if (op.type === "update-project" && op.state && !op.title) {
    await source.changeProjectState(
      op.projectId,
      op.state,
      op.expectedRevision,
      commandId,
    );
    return finishOther(op.projectId);
  }
  if (op.type === "update-conversation") {
    await source.updateConversation({
      commandId,
      conversationId: op.conversationId,
      expectedRevision: op.expectedRevision,
      ...(op.title !== undefined ? { title: op.title } : {}),
      ...(op.archived !== undefined ? { archived: op.archived } : {}),
    });
    return finishOther(op.conversationId);
  }
  if (op.type === "create-artifact" && op.content.kind === "document") {
    const result = (await source.createDocument({
      commandId,
      objectId: commandId,
      projectId: op.projectId,
      title: op.title,
      markdown: op.content.markdown,
    })) as { contentId: string };
    return finishOther(result.contentId);
  }
  if (op.type === "import-document") {
    const result = (await source.importDocument({
      commandId,
      objectId: commandId,
      projectId: op.projectId,
      relativePath: op.relativePath,
      text: op.text,
    })) as { contentId: string };
    return finishOther(result.contentId);
  }
  if (op.type === "create-artifact" && op.content.kind === "image") {
    const result = (await source.createImage({
      commandId,
      objectId: commandId,
      projectId: op.projectId,
      title: op.title,
      assetId: op.content.assetId,
      alt: op.content.alt,
    })) as { contentId: string };
    return finishOther(result.contentId);
  }
  if (op.type === "create-artifact" && op.content.kind === "interactive") {
    const result = (await source.createInteractive({
      commandId,
      objectId: commandId,
      projectId: op.projectId,
      title: op.title,
      content: op.content,
    })) as { contentId: string };
    return finishOther(result.contentId);
  }
  if (op.type === "create-artifact" && op.content.kind === "task") {
    if (
      op.content.priority !== "normal" ||
      op.content.assignment !== "proposed" ||
      op.content.execution !== "planned" ||
      op.content.delivery !== "none" ||
      op.content.runRequested !== 0
    )
      throw new UnsentOperationError(
        t("common_a.client.unsupportedTaskInitialState"),
      );
    const taskId = commandId;
    await source.createTask({
      commandId,
      taskId,
      projectId: op.projectId,
      title: op.title,
      description: op.content.description,
      assigneeId: op.content.assigneeId,
      modelId: op.content.model,
      reasoningEffort: op.content.reasoningEffort ?? null,
      notBefore: op.content.notBefore,
      everySeconds: op.content.everySeconds,
      resultIds: op.content.resultIds,
      dependsOnIds: op.content.dependsOnIds,
      watchSourceIds: op.content.watchSourceIds,
      ...(op.content.dueDate ? { dueDate: op.content.dueDate } : {}),
      ...(op.content.scheduledFor !== undefined
        ? { scheduledFor: op.content.scheduledFor }
        : {}),
      ...(op.content.snoozeUntil !== undefined
        ? { snoozeUntil: op.content.snoozeUntil }
        : {}),
    });
    return finishOther(taskId);
  }
  if (op.type === "revise-artifact" && op.content.kind === "document") {
    await source.reviseDocument({
      commandId,
      contentId: op.artifactId,
      expectedRevision: op.expectedRevision,
      title: op.title,
      markdown: op.content.markdown,
    });
    return finishOther(op.artifactId);
  }
  if (op.type === "revise-artifact" && op.content.kind === "image") {
    await source.reviseImage({
      commandId,
      contentId: op.artifactId,
      expectedRevision: op.expectedRevision,
      title: op.title,
      assetId: op.content.assetId,
      alt: op.content.alt,
    });
    return finishOther(op.artifactId);
  }
  if (op.type === "revise-artifact" && op.content.kind === "interactive") {
    const previous = identity.workspace.artifacts?.find(
      (artifact) => artifact.id === op.artifactId,
    );
    const baseline =
      previous?.revision === op.expectedRevision
        ? previous
        : previous?.versions.find(
            (version) => version.revision === op.expectedRevision,
          );
    const rowEdits =
      baseline?.content.kind === "interactive" && baseline.title === op.title
        ? interactiveRowEdits(baseline.content, op.content)
        : null;
    if (rowEdits?.length) {
      await source.patchInteractiveRows({
        commandId,
        contentId: op.artifactId,
        expectedRevision: op.expectedRevision,
        operations: rowEdits,
      });
      return finishOther(op.artifactId);
    }
    await source.reviseInteractive({
      commandId,
      contentId: op.artifactId,
      expectedRevision: op.expectedRevision,
      title: op.title,
      content: op.content,
    });
    return finishOther(op.artifactId);
  }
  if (op.type === "revise-artifact" && op.content.kind === "task") {
    const previous = await source.taskVersion(op.artifactId);
    if (previous.revision !== op.expectedRevision)
      throw new Error(t("common_a.client.taskVersionChanged"));
    const previousContent = taskContentSchema.parse({
      kind: "task",
      description: previous.description,
      assigneeId: previous.assigneeId || null,
      model: previous.modelId,
      ...(previous.reasoningEffort
        ? { reasoningEffort: previous.reasoningEffort }
        : {}),
      priority: "normal",
      dueDate: previous.dueDate,
      scheduledFor: previous.scheduledFor,
      snoozeUntil: previous.snoozeUntil,
      assignment: previous.assignment,
      execution: previous.execution,
      delivery: previous.delivery,
      resultIds: previous.resultIds,
      runRequested: previous.runRequested,
      notBefore: previous.notBefore,
      everySeconds: previous.everySeconds,
      dependsOnIds: previous.dependsOnIds,
      watchSourceIds: previous.watchSourceIds,
    });
    const arrangement = (content: typeof op.content) =>
      Object.fromEntries(
        Object.entries(content).filter(
          ([key]) =>
            ![
              "description",
              "dueDate",
              "scheduledFor",
              "snoozeUntil",
              "assigneeId",
              "assignment",
              "execution",
              "model",
              "reasoningEffort",
              "notBefore",
              "everySeconds",
              "resultIds",
              "dependsOnIds",
              "watchSourceIds",
              "runRequested",
              "originConversationId",
              "originProjectId",
              "originThreadId",
              "sourceBody",
              "latestRun",
              "downstreamBlockingCount",
              "responseCount",
            ].includes(key),
        ),
      );
    const {
      description,
      dueDate,
      scheduledFor,
      snoozeUntil,
      assigneeId,
      execution,
      model,
      reasoningEffort,
      notBefore,
      everySeconds,
    } = op.content;
    const assigneeChanged = assigneeId !== previousContent.assigneeId;
    if (
      op.content.runRequested !==
      (assigneeChanged ? 0 : previousContent.runRequested)
    )
      throw new Error(t("common_a.client.useTaskExecutionAction"));
    if (
      JSON.stringify(arrangement(op.content)) !==
      JSON.stringify(arrangement(previousContent))
    )
      throw new Error(t("common_a.client.unsupportedTaskSchedule"));
    await source.reviseTask({
      commandId,
      taskId: op.artifactId,
      expectedRevision: op.expectedRevision,
      title: op.title,
      description,
      dueDate,
      ...(scheduledFor !== undefined ? { scheduledFor } : {}),
      ...(snoozeUntil !== undefined ? { snoozeUntil } : {}),
      assigneeId,
      ...(assigneeChanged ||
      op.content.assignment !== previousContent.assignment
        ? { assignment: op.content.assignment }
        : {}),
      modelId: model,
      reasoningEffort: reasoningEffort ?? null,
      notBefore,
      everySeconds,
      execution,
      ...(JSON.stringify(op.content.resultIds) !==
      JSON.stringify(previousContent.resultIds)
        ? { resultIds: op.content.resultIds }
        : {}),
      ...(JSON.stringify(op.content.dependsOnIds) !==
      JSON.stringify(previousContent.dependsOnIds)
        ? { dependsOnIds: op.content.dependsOnIds }
        : {}),
      ...(JSON.stringify(op.content.watchSourceIds) !==
      JSON.stringify(previousContent.watchSourceIds)
        ? { watchSourceIds: op.content.watchSourceIds }
        : {}),
    });
    return finishOther(op.artifactId);
  }
  if (op.type === "arrange-task") {
    if (op.changes.priority !== undefined)
      throw new UnsentOperationError(t("common_a.client.taskPriorityByOrder"));
    await source.reviseTask({
      commandId,
      taskId: op.taskId,
      expectedRevision: op.expectedRevision,
      ...op.changes,
    });
    return finishOther(op.taskId);
  }
  if (op.type === "request-task-run") {
    await source.requestTaskRun({
      commandId,
      taskId: op.taskId,
      expectedRevision: op.expectedRevision,
    });
    return finishOther(op.taskId);
  }
  if (op.type === "cancel-task") {
    await source.reviseTask({
      commandId,
      taskId: op.taskId,
      expectedRevision: op.expectedRevision,
      execution: "cancelled",
    });
    return finishOther(op.taskId);
  }
  if (op.type === "set-task-completed") {
    await source.completeTask({
      commandId,
      taskId: op.taskId,
      expectedRevision: op.expectedRevision,
      completed: op.completed,
    });
    return finishOther(op.taskId);
  }
  if (op.type === "respond-task") {
    await source.respondTask({
      commandId,
      taskId: op.taskId,
      expectedRevision: op.expectedRevision,
      body: op.body,
      ...(op.mode ? { mode: op.mode } : {}),
    });
    return finishOther(op.taskId);
  }
  if (op.type === "comment-task") {
    await source.commentTask({
      commandId,
      taskId: op.taskId,
      body: op.body,
    });
    return finishOther(op.taskId);
  }
  if (op.type === "review-task") {
    await source.reviewTask({
      commandId,
      taskId: op.taskId,
      expectedRevision: op.expectedRevision,
      action: op.action,
      ...(op.body !== undefined ? { body: op.body } : {}),
    });
    return finishOther(op.taskId);
  }
  if (op.type === "reorder-tasks") {
    await source.reorderTaskSelection({
      commandId,
      taskIds: op.taskIds,
      expectedOrderRevision: op.expectedOrderRevision,
      ...(op.move ? { move: op.move } : {}),
    });
    return finishOther(op.move?.taskId ?? op.taskIds[0]!);
  }
  if (op.type === "script-command") {
    const script = op.command;
    if (script.action === "create-production") {
      await source.createScript({
        commandId,
        productionId: commandId,
        projectId: script.projectId,
        title: script.title,
      });
      return finishOther(commandId);
    }
    if (script.action === "submit-candidate")
      throw new UnsentOperationError(
        t("common_a.client.candidateRequiresAgent"),
      );
    const production = scriptLibraryEntryFromContent(
      await source.resolveContent({
        appId: "morphz.script-studio",
        appObjectId: script.productionId,
      }),
    );
    if (production.id !== script.productionId)
      throw new UnsentOperationError(
        t("common_a.client.scriptCatalogMismatch"),
      );
    if (script.action === "update-production") {
      await source.updateScript({
        commandId,
        contentId: production.contentId,
        expectedRevision: script.expectedRevision,
        title: script.title,
        brief: script.brief,
        reviewerPrincipalIds: script.reviewerPrincipalIds,
        template: script.template,
      });
      return finishOther(script.productionId);
    }
    if (script.action === "create-item") {
      await source.createScriptItem({
        commandId,
        contentId: production.contentId,
        itemId: commandId,
        expectedActivityRevision: production.activityRevision,
        kind: script.kind,
        draft: await scriptDraftForDomain(source, script.draft),
      });
      return finishOther(commandId);
    }
    if (script.action === "revise-item") {
      await source.reviseScriptItem({
        commandId,
        contentId: production.contentId,
        itemId: script.itemId,
        expectedRevision: script.expectedRevision,
        draft: await scriptDraftForDomain(source, script.draft),
      });
      return finishOther(script.itemId);
    }
    if (script.action === "restore-item") {
      await source.restoreScriptItem({
        commandId,
        contentId: production.contentId,
        itemId: script.itemId,
        expectedRevision: script.expectedRevision,
        restoreRevision: script.restoreRevision,
      });
      return finishOther(script.itemId);
    }
    if (
      script.action === "submit-review" ||
      script.action === "review-decision" ||
      script.action === "lock-item" ||
      script.action === "unlock-item"
    ) {
      await source.transitionScriptWorkflow({
        commandId,
        contentId: production.contentId,
        itemId: script.itemId,
        expectedRevision: script.expectedRevision,
        expectedWorkflowRevision: script.expectedWorkflowRevision,
        action: script.action,
        ...(script.action === "review-decision"
          ? { decision: script.decision, note: script.note }
          : script.action === "unlock-item"
            ? { note: script.reason }
            : {}),
      });
      return finishOther(script.itemId);
    }
    if (script.action === "add-review" || script.action === "resolve-review") {
      await source.changeScriptReview({
        commandId,
        contentId: production.contentId,
        action: script.action,
        ...(script.action === "add-review"
          ? {
              itemId: script.itemId,
              itemRevision: script.itemRevision,
              quote: script.quote,
              body: script.body,
              severity: script.severity,
            }
          : {
              reviewId: script.reviewId,
              expectedRevision: script.expectedRevision,
              resolution: script.resolution,
            }),
      });
      return finishOther(
        script.action === "add-review" ? commandId : script.reviewId,
      );
    }
    if (script.action === "decide-candidate") {
      await source.decideScriptCandidate({
        commandId,
        contentId: production.contentId,
        candidateId: script.candidateId,
        expectedRevision: script.expectedRevision,
        decision: script.decision,
      });
      return finishOther(script.candidateId);
    }
    if (script.action === "record-export") {
      await source.recordScriptExport({
        commandId,
        contentId: production.contentId,
        expectedRevision: script.expectedRevision,
        items: script.items,
        template: script.template,
        ...(script.workingCopy ? { workingCopy: true as const } : {}),
      });
      return finishOther(commandId);
    }
  }
  if (
    op.type === "launch-application" ||
    op.type === "set-application-state" ||
    op.type === "close-application"
  ) {
    const scope = `${identity.centerId}:${identity.principalId}`;
    if (op.type === "launch-application") {
      const scriptState =
        op.scriptTarget === undefined
          ? {}
          : op.scriptTarget === null
            ? { view: "library", scriptTarget: null, navigationId: commandId }
            : {
                view: "editor",
                productionId: op.scriptTarget.productionId,
                itemId: op.scriptTarget.itemId ?? "",
                scriptTarget: op.scriptTarget,
                navigationId: commandId,
              };
      const nextState = applicationStateSchema.parse({
        ...(op.artifactId !== undefined ? { artifactId: op.artifactId } : {}),
        ...scriptState,
      });
      if (
        identity.capabilities.cloudWorkspaceProjection &&
        isBuiltinViewApplication(op.applicationId, op.applicationVersion)
      ) {
        if (
          !identity.workspace.projects.some(
            (project) =>
              project.id === op.workspaceId &&
              !project.archivedAt &&
              !project.deletedAt,
          )
        )
          throw new UnsentOperationError(
          t("common_a.client.workspaceUnavailable"),
        );
        const instance = launchLocalBuiltinAppView({
          scope,
          currentInstances: identity.workspace.applicationInstances,
          workspaceId: op.workspaceId,
          applicationId: op.applicationId,
          applicationVersion: op.applicationVersion,
          state: nextState,
        });
        recordLocalAppViewReceipt(identity, instance);
        return done(instance.id);
      }
      const instance = await source.launchAppView({
        commandId,
        projectId: op.workspaceId,
        appId: op.applicationId,
        packageVersion: op.applicationVersion,
        state: nextState,
      });
      if (
        identity.capabilities.cloudWorkspaceProjection ||
        !isBuiltinViewApplication(op.applicationId, op.applicationVersion)
      )
        recordConfirmedAppViewReceipt(identity, instance);
      else recordOtherMutationRefresh(identity);
      return done(instance.id);
    }
    const existingBuiltin = identity.workspace.applicationInstances.find(
      (item) =>
        item.id === op.instanceId &&
        isBuiltinViewApplication(item.applicationId, item.applicationVersion),
    );
    if (existingBuiltin && identity.capabilities.cloudWorkspaceProjection) {
      if (
        !identity.workspace.projects.some(
          (project) =>
            project.id === existingBuiltin.workspaceId &&
            !project.archivedAt &&
            !project.deletedAt,
        )
      )
        throw new UnsentOperationError(
          t("common_a.client.workspaceUnavailable"),
        );
      const instance =
        op.type === "close-application"
          ? closeLocalBuiltinAppView({
              scope,
              instance: existingBuiltin,
              expectedRevision: op.expectedRevision,
            })
          : saveLocalBuiltinAppView({
              scope,
              instance: existingBuiltin,
              expectedRevision: op.expectedRevision,
              state: op.state,
            });
      recordLocalAppViewReceipt(identity, instance);
      return done(instance.id);
    }
    const instance =
      op.type === "close-application"
        ? await source.closeAppView({
            commandId,
            viewId: op.instanceId,
            expectedRevision: op.expectedRevision,
          })
        : await source.saveAppView({
            commandId,
            viewId: op.instanceId,
            expectedRevision: op.expectedRevision,
            state: op.state,
          });
    recordConfirmedAppViewReceipt(identity, instance);
    return done(instance.id);
  }
  throw new UnsentOperationError(
    t("common_a.client.opNotSupported", { op: op.type }),
  );
}

export function useWorkspace() {
  const scriptEditorModels = useRef(
    new Map<string, { identity: string; value: ScriptEditorProduction }>(),
  );
  const scriptVersionTitles = useRef(new Map<string, string>());
  const approvalSubmissions = useRef(new Set<string>());
  const applicationViewWrites = useRef(new Map<string, ApplicationViewWrite>());
  const taskRuntimeReads = useRef(new Map<string, number>());
  const taskRuntimeReadGeneration = useRef(0);
  const approvalReconciliations = useRef(createApprovalReconciliationState());
  const [, updateApprovalSubmissions] = useState(0);
  const [boot, setBoot] = useState<Boot | null>(null),
    [contentCatalog, setContentCatalog] = useState<
      import("./platform-client.js").PlatformContent[]
    >([]),
    [contentCounts, setContentCounts] = useState<PlatformContentCount[]>([]),
    [cognitiveAppCatalog, setCognitiveAppCatalog] =
      useState<CognitiveAppCatalogSnapshot>({ versions: [], connections: [] }),
    [collaborators, setCollaborators] = useState<CollaboratorView[]>([]),
    [taskCounts, setTaskCounts] = useState<
      import("./platform-client.js").PlatformTaskCount[]
    >([]),
    [tasksLoaded, setTasksLoaded] = useState(false),
    [tasksHasMore, setTasksHasMore] = useState(false),
    tasksCursorRef = useRef<TaskCursor | null>(null),
    loadingMoreTasksRef = useRef(false),
    [contentCatalogVersion, setContentCatalogVersion] = useState(0),
    [workspaceChangeRevision, setWorkspaceChangeRevision] = useState(0),
    [domainChangeRevisions, setDomainChangeRevisions] = useState({
      platform: 0,
      reader: 0,
      objects: 0,
      notifications: 0,
      bookmarks: 0,
      profile: 0,
      scriptStudio: 0,
      runtime: 0,
      ocr: 0,
      channels: 0,
      localDocuments: 0,
    }),
    [workspaceConnection, setWorkspaceConnection] = useState<
      "connecting" | "connected" | "reconnecting"
    >("connecting"),
    [online, setOnline] = useState(false),
    [error, setError] = useState(""),
    [errorCode, setErrorCode] = useState(""),
    [historyError, setHistoryError] = useState<{
      projectId: string;
      conversationId: string;
      message: string;
    } | null>(null),
    [displayedHistoryScope, setDisplayedHistoryScope] =
      useState<HistoryScope | null>(null),
    [authenticationRequired, setAuthenticationRequired] = useState(false),
    [initialHistoryPending, setInitialHistoryPending] = useState(false);
  // Session metadata owns invalidation listening, never protected content or
  // permission. Clearing a private projection must not lose the hint that
  // requests its next complete, independently authorized read.
  type ChangeIdentity = Pick<Boot, "centerId" | "principalId" | "csrfToken">;
  const [changeIdentity, setChangeIdentity] = useState<ChangeIdentity | null>(
    null,
  );
  const [runtimeStreamEnabled, setRuntimeStreamEnabled] = useState(false);
  const bootedIdentityRef = useRef<string | null>(null);
  const changeOwner = useRef<ChangeIdentity | null>(null);
  const current = useRef<Boot | null>(null),
    inputSends = useRef(new Map<string, Promise<Receipt>>()),
    platform = useRef<PlatformClient | null>(null),
    history = useRef<ConversationHistory | null>(null),
    catalogCache = useRef<PlatformNavigationCache | null>(null),
    scriptOverviews = useRef(new Map<string, ScriptOverview>()),
    pendingScriptOverviews = useRef(new Map<string, Promise<ScriptOverview>>()),
    protectedReadGeneration = useRef(0),
    navigationCacheKey = useRef(""),
    pendingInitialHistoryScope = useRef<HistoryScope | null>(null),
    runtimePushEpoch = useRef(0),
    latestStreamRuntime = useRef<{
      identity: ChangeIdentity;
      accessGeneration: number;
      runtime: ConversationRuntime;
    } | null>(null),
    navigationReadController = useRef<AbortController | null>(null),
    projectionMounted = useRef(false),
    cognitiveManagementRef = useRef<ReturnType<
      typeof createCognitiveAppManagement
    > | null>(null),
    epoch = useRef(0),
    appViewReceiptEpoch = useRef(0),
    snapshotText = useRef(""),
    activityCursorRequested = useRef<string | undefined>(undefined),
    activityRefreshRequested = useRef(false),
    approvalPageRequested = useRef(false),
    refreshing = useRef<Promise<boolean> | null>(null),
    refreshDrain = useRef<ReturnType<typeof createRefreshDrain> | null>(null);
  history.current ??= createConversationHistory({
    connection: () => {
      const source = platform.current;
      return source
        ? {
            identityGeneration: source.boot.csrfToken,
            readPage: (scope, before, signal) =>
              source.history(
                scope.projectId,
                scope.conversationId,
                before,
                signal,
              ),
          }
        : undefined;
    },
    currentIdentity: () => current.current?.csrfToken,
    pendingRefresh: () => refreshing.current,
    refreshProjection: refresh,
    invalidateProjectionReuse: () => {
      navigationCacheKey.current = "";
    },
  });
  const conversationHistory = history.current;
  function publishHistoryScope(scope: HistoryScope | null) {
    setDisplayedHistoryScope((previous) =>
      previous?.projectId === scope?.projectId &&
      previous?.conversationId === scope?.conversationId
        ? previous
        : scope,
    );
  }
  const contentReads = createContentReads({
    platform,
    current,
    protectedReadGeneration,
    catalogCache,
    publishCatalog: setContentCatalog,
    publishScriptLibrary: (entries) => {
      const latest = current.current;
      if (!latest) return;
      if (
        latest.scriptLibrary.length === entries.length &&
        latest.scriptLibrary.every((existing, index) => {
          const entry = entries[index]!;
          return (
            existing.id === entry.id &&
            existing.contentId === entry.contentId &&
            existing.projectId === entry.projectId &&
            existing.title === entry.title &&
            existing.updatedAt === entry.updatedAt &&
            existing.catalogRevision === entry.catalogRevision &&
            existing.activityRevision === entry.activityRevision
          );
        })
      )
        return;
      const updated = { ...latest, scriptLibrary: entries };
      current.current = updated;
      setBoot(updated);
    },
    publishArtifact: (updated) => {
      current.current = updated;
      setBoot(updated);
    },
    refresh,
  });
  const rememberContent = contentReads.rememberContent;
  const scriptEditorReads = createScriptEditorReads({
    session: scriptReadSession,
    call: applicationCall,
    models: scriptEditorModels,
    titles: scriptVersionTitles,
    currentIdentity: () => current.current?.csrfToken,
    currentEntry: (productionId) =>
      current.current?.scriptLibrary.find((value) => value.id === productionId),
    rememberContent,
  });
  const readerReads = createReaderReads({
    current,
    protectedReadGeneration,
    call: applicationCall,
  });
  const readerInteractions = createReaderInteractions({
    current,
    call: applicationCall,
    refreshAfterMutation,
  });
  const bookmarkInteractions = createBookmarkInteractions({
    current,
    call: applicationCall,
    savedInputScope,
  });
  const objectInteractions = createObjectInteractions({ current, platform });
  const taskInteractions = createTaskInteractions({
    current,
    platform,
    taskRuntimeReads,
    taskRuntimeReadGeneration,
    call: applicationCall,
    publishBoot: setBoot,
  });
  const localInputDelivery = createLocalInputDelivery({
    inputSends,
    current,
    platform,
    snapshotText,
    storage: () => localStorage,
    savedInputScope,
    executePlatformOperation,
    setBoot,
    refreshAfterMutation,
    call: applicationCall,
  });
  const operationDelivery = createOperationDelivery({
    current,
    platform,
    localInputDelivery,
    executePlatformOperation,
    refreshAfterMutation,
  });
  const executionInteractions = createExecutionInteractions({
    current,
    approvalSubmissions,
    updateApprovalSubmissions,
    call: applicationCall,
    refreshAfterMutation,
  });
  const terminalInteractions = createTerminalInteractions(applicationCall);
  function clearProtectedProjection(keepRead?: AbortController) {
    protectedReadGeneration.current++;
    current.current = null;
    platform.current = null;
    conversationHistory.clear();
    catalogCache.current = null;
    latestStreamRuntime.current = null;
    if (navigationReadController.current !== keepRead)
      navigationReadController.current?.abort();
    scriptOverviews.current.clear();
    setActivityPage(undefined);
    activityCursorRequested.current = undefined;
    pendingScriptOverviews.current.clear();
    scriptEditorReads.clear();
    navigationCacheKey.current = "";
    snapshotText.current = "";
    setBoot(null);
    setHistoryError(null);
    setDisplayedHistoryScope(null);
    setContentCatalog([]);
    setContentCounts([]);
    setCognitiveAppCatalog({ versions: [], connections: [] });
    setCollaborators([]);
    setTaskCounts([]);
    setTasksLoaded(false);
    setContentCatalogVersion(0);
    cognitiveManagement.invalidateAccess();
  }
  function hydrateStartupCaches(
    source: PlatformClient,
    nextBoot: { centerId: string; principalId: string; csrfToken: string },
  ) {
    // Establish the next cache scope before hydrating any entry, otherwise the
    // post-render syncWorkspaceCacheScope effect sees null -> scope and clears it.
    syncWorkspaceCacheScope(
      `${nextBoot.centerId}:${nextBoot.principalId}:${nextBoot.csrfToken}:${protectedReadGeneration.current}`,
    );
    const transportId = `${nextBoot.centerId}:${nextBoot.principalId}:${nextBoot.csrfToken}`;
    const currentIdentity = applicationIdentity();
    const scopedTransportId =
      currentIdentity === "disconnected" ? transportId : currentIdentity;
    const caches = source.consumeStartupCaches();
    if (caches) {
      if (caches.models) {
        modelCatalogCache.set(`${scopedTransportId}:models`, caches.models);
      }
      if (caches.profile) {
        profileStartupCache.set(transportId, caches.profile);
      }
      if (caches.notifications) {
        notificationsCacheState.snapshot = caches.notifications;
        notificationsCacheState.lastFetchedAt = Date.now();
        notificationsCacheState.fromStartup = true;
      }
      if (caches.historyScope && caches.sessionPermissions) {
        composerPopoverCache.set(
          `perms:${JSON.stringify([
            scopedTransportId,
            nextBoot.csrfToken,
            caches.historyScope.projectId,
            caches.historyScope.conversationId,
          ])}`,
          caches.sessionPermissions,
        );
      }
      if (caches.historyScope && caches.sessionEvaluation) {
        sessionEvaluationStartupCache.set(
          JSON.stringify([
            scopedTransportId,
            nextBoot.csrfToken,
            caches.historyScope.projectId,
            caches.historyScope.conversationId,
          ]),
          caches.sessionEvaluation,
        );
      }
    }
  }
  const applicationViewDelivery = createApplicationViewDelivery({
    current,
    pending: applicationViewWrites.current,
    execute: operationDelivery.execute,
  });
  const executionApprovalReader = createExecutionApprovalReader({
    current,
    protectedReadGeneration,
    snapshotText,
    setBoot,
    reconciliations: approvalReconciliations,
    call: applicationCall,
  });
  const [activityPage, setActivityPage] = useState<
    { hasMore: boolean; nextCursor: string | null; retry?: boolean } | undefined
  >(undefined);
  function refresh(options?: {
    refreshActivity?: boolean;
    activityCursor?: string;
    loadMoreApprovals?: boolean;
  }) {
    if (options?.refreshActivity) {
      activityRefreshRequested.current = true;
      activityCursorRequested.current = options.activityCursor;
    }
    if (options?.loadMoreApprovals) approvalPageRequested.current = true;
    refreshDrain.current ??= createRefreshDrain(refreshOnce);
    const pending = refreshDrain.current.request();
    refreshing.current = pending;
    const settled = () => {
      if (refreshing.current === pending) refreshing.current = null;
    };
    void pending.then(settled, settled);
    return pending;
  }
  function retireChangeOwner() {
    changeOwner.current = null;
    latestStreamRuntime.current = null;
    setChangeIdentity(null);
  }
  async function refreshOnce() {
    // An invalidation already queued in the shared drain must not start a
    // fresh read after its React owner has unmounted.
    if (!projectionMounted.current) return false;
    const refreshActivity = activityRefreshRequested.current;
    activityRefreshRequested.current = false;
    const activityCursor = activityCursorRequested.current;
    activityCursorRequested.current = undefined;
    const loadMoreApprovals = approvalPageRequested.current;
    approvalPageRequested.current = false;
    const version = epoch.current;
    const accessGeneration = protectedReadGeneration.current;
    const readAppViewEpoch = appViewReceiptEpoch.current;
    const startedApprovalReconcileVersion = executionApprovalReader.version();
    const readRuntimePushEpoch = runtimePushEpoch.current;
    const controller = new AbortController();
    navigationReadController.current = controller;
    return (async () => {
      try {
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(!current.current ? 45000 : 30000),
        ]);
        const source = await PlatformClient.connect(
          { call: applicationCall },
          signal,
          !current.current ? { includeStartup: true } : undefined,
        );
        if (version !== epoch.current) return false;
        // Only PlatformClient's validated bootstrap establishes this owner.
        // Replace the synchronous guard before any new identity's later read;
        // React cleanup may follow, but old hints cannot cross this boundary.
        const nextIdentity: ChangeIdentity = {
          centerId: source.boot.centerId,
          principalId: source.boot.principalId,
          csrfToken: source.boot.csrfToken,
        };
        changeOwner.current = nextIdentity;
        setChangeIdentity((previous) =>
          previous?.centerId === nextIdentity.centerId &&
          previous.principalId === nextIdentity.principalId &&
          previous.csrfToken === nextIdentity.csrfToken
            ? previous
            : nextIdentity,
        );
        const cloudProjection = source.boot.capabilities.cloudWorkspaceProjection === true;
        setRuntimeStreamEnabled(cloudProjection && source.boot.capabilities.runtime);
        cognitiveManagement.observeIdentity(source.boot);
        if (
          current.current &&
          (current.current.centerId !== source.boot.centerId ||
            current.current.principalId !== source.boot.principalId ||
            current.current.csrfToken !== source.boot.csrfToken)
        ) {
          clearProtectedProjection(controller);
        }
        storageScope(source.boot.centerId, source.boot.principalId);
        const scope = `${source.boot.centerId}:${source.boot.principalId}`;
        const local = scopedStorage(scope);
        let requestedScope = conversationHistory.captureSelection();
        const sessionReads = catalogCache.current
          ? Promise.all([
              source.appViews(signal),
              source.navigationRuntime(signal, requestedScope, {
                refreshActivity,
                activityCursor,
                loadMoreApprovals,
              }),
            ] as const).then(([instances, navigation]) => ({
              instances,
              navigation,
              preparedPersonal: undefined,
            }))
          : Promise.all([source.appViews(signal), source.ensurePersonalSpaces(signal)] as const)
              .then(([instances, preparedPersonal]) => ({ instances, preparedPersonal, navigation: undefined }));
        // Own every concurrent read before awaiting a sibling. During a
        // committed revocation one rejection can retire the shared signal
        // without leaving a detached navigation rejection in the renderer.
        const { instances, preparedPersonal, navigation: prefetchedNavigation } = await sessionReads;
        const savedInputs = localInputDelivery.readSaved(source.boot);
        const preferences = local.readLocal<{
          view?: string;
          projectId?: string;
          projectOpen?: boolean;
          artifactId?: string | null;
          artifactRevision?: number | null;
          selectedConversations?: Record<string, string>;
          scriptLocation?: { productionId: string } | null;
        }>("preferences", {});
        const contentScope = local.readLocal<{ scope?: string }>(
          "library-view:all-content",
          {},
        ).scope;
        const recentContentIds = contentVisits(
          local.readLocal<unknown>("recent-content", []),
        ).flatMap((visit) =>
          visit.kind === "local-file" ? [] : [visit.artifactId],
        );
        let navigation = prefetchedNavigation ?? await
          source.navigationRuntime(signal, requestedScope, {
            refreshActivity,
            activityCursor,
            loadMoreApprovals,
          });
        if (
          catalogCache.current &&
          catalogCache.current.revisions.access !== navigation.revisions.access
        ) {
          // Permission loss must clear displayed projections even when a
          // later page request fails. Unsubmitted local drafts are untouched.
          clearProtectedProjection(controller);
          if (requestedScope !== null) {
            requestedScope = null;
            const unscopedNavigation = await source.navigationRuntime(
              signal,
              null,
            );
            navigation =
              navigation.activityPage &&
              !unscopedNavigation.activityPage &&
              unscopedNavigation.revisions.access === navigation.revisions.access
                ? {
                    ...unscopedNavigation,
                    activityPage: navigation.activityPage,
                  }
                : unscopedNavigation;
          }
        }
        const mergedInstances = cloudProjection
          ? mergeWithLocalBuiltinAppViews({ scope, serverInstances: instances })
          : instances;
        const navigationKey = JSON.stringify({
          boot: source.boot,
          navigation,
          instances: mergedInstances,
          preferences,
          contentScope,
          recentContentIds,
          requestedScope,
          savedInputIds: savedInputs.map((input) => input.commandId),
        });
        if (version !== epoch.current) return false;
        if (
          current.current &&
          catalogCache.current?.version === navigation.catalogVersion &&
          navigationCacheKey.current === navigationKey
        ) {
          platform.current = source;
          setAuthenticationRequired(false);
          setOnline(true);
          setError("");
          setErrorCode("");
          return true;
        }
        const readCatalogCache = catalogCache.current;
        const readCatalogValue = readCatalogCache?.value;
        const readArtifacts = current.current?.workspace.artifacts;
        const {
          workspace,
          runtime,
          historyScope: resolvedScope,
          history,
          historyUnavailable,
          historyVersion: resolvedHistoryVersion,
          catalog,
          contentDeliveries,
          scriptOutputs,
        } = await readPlatformWorkspace(
          source,
          mergedInstances,
          (current.current?.workspace.revision ?? 0) + 1,
          navigation.runtime,
          signal,
          current.current?.centerId === source.boot.centerId &&
            current.current.principalId === source.boot.principalId &&
            current.current.csrfToken === source.boot.csrfToken
            ? withoutSavedInputs(
                current.current.workspace,
                current.current.localSavedInputIds,
              )
            : undefined,
          {
            scope: requestedScope,
            preferences: { ...preferences, contentScope },
            recentContentIds,
            confirmedScriptContentIds: [
              ...new Set(
                (readCatalogValue?.contents ?? [])
                  .filter(
                    (entry) =>
                      entry.appId === "morphz.script-studio" &&
                      entry.kind === "script" &&
                      entry.availability === "available" &&
                      !readCatalogValue?.headContents.some(
                        (head) => head.id === entry.id,
                      ),
                  )
                  .map((entry) => entry.id),
              ),
            ].slice(0, 150),
          },
          conversationHistory.cachedForCatalog(navigation.catalogVersion),
          reusableNavigationCatalog(
            catalogCache.current,
            navigation.catalogVersion,
            navigation.revisions,
          ),
          preparedPersonal,
          navigation.historyVersion,
          conversationHistory.retainedForUnavailable(requestedScope),
          cloudProjection && !current.current
            ? (shell) => {
                if (
                  !projectionMounted.current ||
                  version !== epoch.current ||
                  protectedReadGeneration.current !== accessGeneration ||
                  controller.signal.aborted ||
                  current.current
                )
                  return;
                pendingInitialHistoryScope.current = shell.historyScope;
                const shellSaved = withSavedInputs(
                  shell.workspace,
                  savedInputs,
                  source.boot,
                  localInputDelivery.sendingInputIds(source.boot),
                );
                const shellActiveProjectIds = new Set(
                  shellSaved.workspace.projects
                    .filter(
                      (project) => !project.archivedAt && !project.deletedAt,
                    )
                    .map((project) => project.id),
                );
                shellSaved.workspace.applicationInstances =
                  mergeWithLocalBuiltinAppViews({
                    scope,
                    serverInstances: shell.workspace.applicationInstances.filter((instance) => !isLocalBuiltinViewId(instance.id)),
                    activeProjectIds: shellActiveProjectIds,
                  });
                const shellRuntime = shell.runtime.attention
                  ? {
                      ...shell.runtime,
                      attention: executionApprovalReader.applyToAttention(
                        shell.runtime.attention,
                        startedApprovalReconcileVersion,
                        source.boot.csrfToken,
                        accessGeneration,
                      ),
                    }
                  : shell.runtime;
                const shellSnapshot = bootSchema.parse({
                  ...source.boot,
                  workspace: shellSaved.workspace,
                  scriptLibrary: shell.catalog.scriptLibrary,
                  runtime: shellRuntime,
                  localSavedInputIds: shellSaved.localInputIds,
                  localInputSubmissions: shellSaved.submissions,
                  activityByProject: navigation.activityByProject,
                  outputs: [],
                  scriptOutputs: [],
                  taskRuns: {},
                  capabilities: {
                    ...source.boot.capabilities,
                    conversationOnFirstInput: true,
                    agentDirectories: source.boot.capabilities.localFiles,
                    taskCompletion: true,
                  },
                });
                current.current = shellSnapshot;
                platform.current = source;
                hydrateStartupCaches(source, shellSnapshot);
                const commitHydration = (fn: () => void) => {
                  if (isStartupSplashFlying()) {
                    startTransition(fn);
                  } else {
                    fn();
                  }
                };
                const sameBootedSession =
                  bootedIdentityRef.current ===
                  `${source.boot.centerId}:${source.boot.principalId}:${source.boot.csrfToken}`;
                commitHydration(() => {
                  setContentCatalog(shell.catalog.contents);
                  setContentCounts(shell.catalog.contentCounts);
                  setCognitiveAppCatalog(shell.catalog.cognitiveApps);
                  setCollaborators(shell.catalog.collaborators ?? []);
                  setTaskCounts(shell.catalog.taskCounts);
                  setTasksLoaded(shell.catalog.tasksLoaded);
                  setTasksHasMore(Boolean(shell.catalog.tasksHasMore));
                  tasksCursorRef.current = shell.catalog.tasksCursor ?? null;
                  setContentCatalogVersion(navigation.catalogVersion);
                  setBoot(shellSnapshot);
                  setAuthenticationRequired(false);
                  setOnline(true);
                  setError("");
                  setErrorCode("");
                  if (!sameBootedSession) {
                    setInitialHistoryPending(true);
                  }
                });
              }
            : undefined,
        );
        const finalNavigation = await source.navigationRuntime(
          signal,
          requestedScope,
        );
        if (finalNavigation.revisions.access !== navigation.revisions.access)
          clearProtectedProjection();
        if (!navigationReadStillCurrent(navigation, finalNavigation))
          throw new RequestError(
            409,
            t("common_a.client.directoryUpdatedRetry"),
            "navigation_changed",
          );
        if (
          version !== epoch.current ||
          !conversationHistory.isSelectionCurrent(requestedScope)
        )
          return false;
        if (
          (readCatalogCache &&
            catalogCache.current === readCatalogCache &&
            readCatalogCache.value !== readCatalogValue) ||
          (readArtifacts &&
            current.current?.workspace.artifacts !== readArtifacts)
        ) {
          // An explicit read may hydrate an original without changing catalog
          // metadata. Neither newer projection can be erased by this snapshot.
          // Re-read through the existing drain before any snapshot writes.
          void refresh();
          return false;
        }
        if (
          !historyUnavailable &&
          navigation.historyVersion !== finalNavigation.historyVersion
        )
          throw new RequestError(
            409,
            t("common_a.client.conversationUpdatedRetry"),
            "navigation_changed",
          );
        // Read at publication time: a refresh may have started before the user
        // clicked Send. Only an authoritative same-ID input removes its overlay.
        const savedProjection = historyUnavailable
          ? withSavedInputs(
              workspace,
              localInputDelivery.readSaved(source.boot),
              source.boot,
              localInputDelivery.sendingInputIds(source.boot),
            )
          : localInputDelivery.confirmAndProject(workspace, source);
        const activeProjectIds = new Set(
          savedProjection.workspace.projects
            .filter((project) => !project.archivedAt && !project.deletedAt)
            .map((project) => project.id),
        );
        if (cloudProjection) savedProjection.workspace.applicationInstances =
          mergeWithLocalBuiltinAppViews({
            scope,
            // Only the workspace projection has joined the exact authorized
            // package catalog and filtered registered cognitive views. Raw
            // app-views.list rows must not reopen a retired legacy sandbox.
            serverInstances: workspace.applicationInstances.filter((instance) => !isLocalBuiltinViewId(instance.id)),
            activeProjectIds,
          });
        if (
          current.current &&
          current.current.centerId === source.boot.centerId &&
          current.current.principalId === source.boot.principalId &&
          savedProjection.workspace.revision <=
            current.current.workspace.revision
        ) {
          savedProjection.workspace.revision =
            current.current.workspace.revision + 1;
        }
        const pushedStreamRuntime =
          !refreshActivity &&
          !loadMoreApprovals &&
          runtimePushEpoch.current !== readRuntimePushEpoch &&
          latestStreamRuntime.current &&
          latestStreamRuntime.current.accessGeneration ===
            protectedReadGeneration.current &&
          latestStreamRuntime.current.identity.centerId ===
            source.boot.centerId &&
          latestStreamRuntime.current.identity.principalId ===
            source.boot.principalId &&
          latestStreamRuntime.current.identity.csrfToken ===
            source.boot.csrfToken
            ? latestStreamRuntime.current.runtime
            : null;
        const authoritativeRuntime =
          pushedStreamRuntime ?? finalNavigation.runtime;
        const pushedProjection = pushedStreamRuntime
          ? applyLiveRuntimeProjection({ runtime }, pushedStreamRuntime).runtime
          : null;
        const nextRuntime =
          navigation.historyVersion === undefined && !pushedStreamRuntime
            ? runtime
            : {
                ...(pushedProjection ?? authoritativeRuntime),
                ...(historyUnavailable ? { error: runtime.error } : {}),
                messages: runtime.messages,
                deliveries: pushedProjection?.deliveries ?? runtime.deliveries,
              };
        const reconciledRuntime = nextRuntime.attention
          ? {
              ...nextRuntime,
              attention: executionApprovalReader.applyToAttention(
                nextRuntime.attention,
                startedApprovalReconcileVersion,
                source.boot.csrfToken,
                accessGeneration,
              ),
            }
          : nextRuntime;
        const snapshot = {
          ...source.boot,
          workspace: savedProjection.workspace,
          scriptLibrary: catalog.scriptLibrary,
          // Activity/connection can change without changing history. Adopt the
          // final authorized observation only after the history CAS, retaining
          // this same-version selected page's messages and delivery receipts.
          runtime: reconciledRuntime,
          localSavedInputIds: savedProjection.localInputIds,
          localInputSubmissions: savedProjection.submissions,
          activityByProject: navigation.activityByProject,
          objectReferences: history?.objectReferences,
          outputs: contentDeliveries.flatMap((delivery) => {
            if (
              delivery.appId !== "morphz.objects" &&
              delivery.appId !== "morphz.reader"
            )
              return [];
            const revision = Number(delivery.versionRef);
            if (!Number.isSafeInteger(revision) || revision < 1) return [];
            return [
              {
                commandId: delivery.commandId,
                inputId: delivery.inputId,
                projectId: delivery.projectId,
                artifactId: delivery.contentId,
                revision,
                createdAt: delivery.committedAt,
                availability: delivery.availability,
              },
            ];
          }),
          scriptOutputs: [
            ...contentDeliveries.flatMap((delivery) => {
              if (
                delivery.appId !== "morphz.script-studio" ||
                delivery.operation !== "record-content"
              )
                return [];
              const revision = Number(delivery.versionRef);
              if (!Number.isSafeInteger(revision) || revision < 1) return [];
              return [
                {
                  commandId: delivery.commandId,
                  inputId: delivery.inputId,
                  projectId: delivery.projectId,
                  productionId: delivery.appObjectId,
                  kind: "production" as const,
                  title: delivery.title,
                  productionTitle: delivery.title,
                  revision,
                  createdAt: delivery.committedAt,
                },
              ];
            }),
            ...scriptOutputs,
          ],
          taskRuns: retainTaskRuntimeProjections(current.current, {
            ...source.boot,
            workspace,
          }),
          capabilities: {
            ...source.boot.capabilities,
            conversationOnFirstInput: true,
            agentDirectories: source.boot.capabilities.localFiles,
            taskCompletion: true,
          },
        };
        if (!historyUnavailable)
          conversationHistory.commitProjection(
            resolvedScope,
            history,
            resolvedHistoryVersion ?? navigation.historyVersion,
            navigation.catalogVersion,
          );
        writeStartupScopeHint(resolvedScope);
        catalogCache.current = {
          version: navigation.catalogVersion,
          revisions: navigation.revisions,
          value: catalog,
        };
        pendingInitialHistoryScope.current = null;
        const wasBooted = Boolean(bootedIdentityRef.current);
        hydrateStartupCaches(source, source.boot);
        const commitCatalog = () => {
          setContentCatalog(catalog.contents);
          setContentCounts(catalog.contentCounts);
          setCognitiveAppCatalog(catalog.cognitiveApps);
          setCollaborators(catalog.collaborators ?? []);
          setTaskCounts(catalog.taskCounts);
          setTasksLoaded(catalog.tasksLoaded);
          setTasksHasMore(Boolean(catalog.tasksHasMore));
          tasksCursorRef.current = catalog.tasksCursor ?? null;
          setContentCatalogVersion(navigation.catalogVersion);
        };
        if (!wasBooted && isStartupSplashFlying()) {
          startTransition(commitCatalog);
        } else {
          commitCatalog();
        }
        if (readAppViewEpoch !== appViewReceiptEpoch.current) {
          void refresh();
          return false;
        }
        const serialized = JSON.stringify({
          ...snapshot,
          workspace: { ...snapshot.workspace, revision: 0 },
        });
        if (serialized !== snapshotText.current) {
          const value = bootSchema.parse(snapshot);
          if (version !== epoch.current) return false;
          // A slow snapshot must not replace newer state already rendered.
          if (
            !current.current ||
            value.centerId !== current.current.centerId ||
            value.principalId !== current.current.principalId ||
            value.workspace.revision >= current.current.workspace.revision
          ) {
            current.current = value;
            platform.current = source;
            snapshotText.current = serialized;
            navigationCacheKey.current = historyUnavailable ? "" : navigationKey;
            migrateLegacyLocalState(
              localStorage,
              value.centerId,
              value.principalId,
              value.capabilities.teamAuthentication,
              location.origin,
            );
            migrateApplicationLocalState(
              localStorage,
              value.centerId,
              value.principalId,
            );
            migrateContentLocalState(
              localStorage,
              value.centerId,
              value.principalId,
            );
            migrateReadingLocalState(
              localStorage,
              value.centerId,
              value.principalId,
            );
            // Main-process origin migration restores this window's exact draft owner.
            // Draft and pending-command keys are copied intact, never recreated/replayed.
            if (window.morphzDesktop)
              localStorage.setItem(
                `${applicationStoragePrefix}${value.centerId}:${value.principalId}:desktop:last-window`,
                draftOwner,
              );
            publishHistoryScope(resolvedScope);
            bootedIdentityRef.current = `${value.centerId}:${value.principalId}:${value.csrfToken}`;
            if (!wasBooted && isStartupSplashFlying()) {
              startTransition(() => setBoot(value));
            } else {
              setBoot(value);
            }
            executionApprovalReader.pruneCommitted(
              startedApprovalReconcileVersion,
              value.csrfToken,
              accessGeneration,
            );
          }
        } else {
          navigationCacheKey.current = historyUnavailable ? "" : navigationKey;
          publishHistoryScope(resolvedScope);
        }
        const commitFinalBoot = (fn: () => void) => {
          if (!wasBooted && isStartupSplashFlying()) {
            startTransition(fn);
          } else {
            fn();
          }
        };
        commitFinalBoot(() => {
          if (
            navigation.activityPage &&
            version === epoch.current &&
            !controller.signal.aborted
          )
            setActivityPage(navigation.activityPage);
          setHistoryError(
            historyUnavailable && resolvedScope
              ? { ...resolvedScope, message: runtime.error! }
              : null,
          );
          setAuthenticationRequired(false);
          setOnline(true);
          setError("");
          setErrorCode("");
          setInitialHistoryPending(false);
        });
        return true;
      } catch (e) {
        if (version !== epoch.current) return false;
        // A successful read raced a business change, not a transport failure.
        // A bounded retry may recover. Keep previously confirmed content, but
        // do not use an unproven navigation snapshot to authorize controls.
        if (
          e instanceof RequestError &&
          e.code === "navigation_changed" &&
          protectedReadGeneration.current === accessGeneration
        ) {
          if (refreshDrain.current?.retry()) {
            return false;
          }
          const previous = current.current;
          if (previous) {
            const frame = latestStreamRuntime.current;
            const hasLiveObservation =
              frame !== null &&
              frame.accessGeneration === accessGeneration &&
              frame.identity.centerId === previous.centerId &&
              frame.identity.principalId === previous.principalId &&
              frame.identity.csrfToken === previous.csrfToken;
            const value: Boot = {
              ...previous,
              runtime: retainRuntimeAfterNavigationConflict(
                previous.runtime,
                e.message,
                hasLiveObservation,
              ),
            };
            current.current = value;
            setBoot(value);
          }
          navigationCacheKey.current = "";
          snapshotText.current = "";
          setOnline(true);
          setError(e.message);
          setErrorCode(e.code ?? "");
          return false;
        }
        if (
          e instanceof RequestError &&
          (e.status === 401 || e.status === 403)
        ) {
          clearStartupScopeHint();
          clearProtectedProjection();
        }
        if (e instanceof RequestError && e.status === 401) {
          retireChangeOwner();
          cognitiveManagement.retireIdentity();
          clearStartupScopeHint();
          storageScope("disconnected", "anonymous");
          setAuthenticationRequired(true);
        }
        setOnline(false);
        const isStartupTimeout =
          !current.current &&
          !controller.signal.aborted &&
          e instanceof Error &&
          (e.name === "TimeoutError" || e.name === "AbortError");
        if (isStartupTimeout) {
          setErrorCode("startup_timeout");
          setError(t("common_a.client.cloudWakingRetry"));
        } else if (e instanceof RequestError) {
          const transientHttpCode =
            (!e.code || e.code === "remote_error") &&
            (e.status === 502 || e.status === 503 || e.status === 504)
              ? "workspace_unavailable"
              : (e.code ?? "");
          setErrorCode(transientHttpCode);
          setError(e.message);
        } else {
          setErrorCode("");
          setError(
            e instanceof Error
              ? e.message
              : t("common_a.client.appDataLoadFailed"),
          );
        }
        return false;
      } finally {
        setInitialHistoryPending(false);
        pendingInitialHistoryScope.current = null;
        // A parallel domain may have failed while another directory page is
        // still pending. Retire that read before dropping its cancel handle.
        controller.abort();
        if (navigationReadController.current === controller)
          navigationReadController.current = null;
      }
    })();
  }
  function applyConfirmedAppViewReceipts(
    identityKey: string,
    receipts: readonly ApplicationInstance[],
    origin: "local" | "server" = "server",
  ): boolean {
    if (!projectionMounted.current || !receipts.length) return false;
    const latest = current.current;
    if (!latest || mutationIdentityKey(latest) !== identityKey) return false;
    const nextInstances = [...latest.workspace.applicationInstances];
    for (const instance of receipts) {
      if (
        !latest.workspace.projects.some(
          (project) =>
            project.id === instance.workspaceId &&
            !project.archivedAt &&
            !project.deletedAt,
        )
      )
        return false;
      const allowedApplication =
        latest.workspace.applications.some(
          (app) =>
            app.id === instance.applicationId &&
            app.version === instance.applicationVersion,
        ) ||
        isBuiltinViewApplication(
          instance.applicationId,
          instance.applicationVersion,
        );
      if (!allowedApplication) return false;
      const index = nextInstances.findIndex((item) => item.id === instance.id);
      if (index >= 0 && nextInstances[index]!.revision > instance.revision)
        continue;
      if (instance.status === "closed") {
        if (index >= 0) nextInstances.splice(index, 1);
      } else if (index >= 0) {
        nextInstances[index] = instance;
      } else {
        nextInstances.push(instance);
      }
    }
    nextInstances.sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
    const next = bootSchema.parse({
      ...latest,
      workspace: {
        ...latest.workspace,
        revision: latest.workspace.revision + 1,
        applicationInstances: nextInstances,
      },
    });
    if (origin === "server") appViewReceiptEpoch.current += 1;
    navigationCacheKey.current = "";
    snapshotText.current = "";
    current.current = next;
    setBoot(next);
    return true;
  }
  async function refreshAfterMutation() {
    const latest = current.current;
    const identityKey = latest ? mutationIdentityKey(latest) : null;
    const state = identityKey
      ? pendingMutationRefreshes.get(identityKey)
      : undefined;
    const localAppViewReceipts = state?.localAppViews.length
      ? state.localAppViews.splice(0)
      : [];
    const appViewReceipts = state?.appViews.length
      ? state.appViews.splice(0)
      : [];
    const appliedLocal =
      identityKey && localAppViewReceipts.length > 0
        ? applyConfirmedAppViewReceipts(identityKey, localAppViewReceipts, "local")
        : false;
    const appliedServer =
      identityKey && appViewReceipts.length > 0
        ? applyConfirmedAppViewReceipts(identityKey, appViewReceipts, "server")
        : false;
    if ((appliedLocal || appliedServer) && (!state || state.otherPending === 0)) {
      if (
        state &&
        state.localAppViews.length === 0 &&
        state.appViews.length === 0 &&
        state.otherPending === 0
      )
        pendingMutationRefreshes.delete(identityKey!);
      if (appliedServer) void refresh();
      return true;
    }
    if (state && state.otherPending > 0) state.otherPending -= 1;
    if (
      identityKey &&
      state &&
      state.localAppViews.length === 0 &&
      state.appViews.length === 0 &&
      state.otherPending === 0
    )
      pendingMutationRefreshes.delete(identityKey);
    // A read started before a mutation or navigation can finish with an older
    // view. Let it settle, then read the latest state and local selection once.
    if (refreshing.current) await refreshing.current;
    return refresh();
  }
  function scriptReadSession() {
    const identity = current.current,
      source = platform.current;
    const generation = protectedReadGeneration.current;
    if (!identity || !source || source.boot.csrfToken !== identity.csrfToken)
      throw new Error(t("common_a.client.identityChangedScriptNotRead"));
    const check = () => {
      if (
        current.current?.csrfToken !== identity.csrfToken ||
        protectedReadGeneration.current !== generation
      )
        throw new Error(
          t("common_a.client.identityOrScopeChangedScriptNotRead"),
        );
    };
    return { identity, source, check };
  }
  async function readScriptOverview(
    entry: import("./platform-client.js").ScriptLibraryEntry,
  ): Promise<ScriptOverview> {
    const identity = current.current;
    const source = platform.current;
    if (!identity || !source || source.boot.csrfToken !== identity.csrfToken)
      throw new Error(t("common_a.client.identityChangedScriptNotRead"));
    const key = `${identity.csrfToken}:${entry.contentId}:${entry.catalogRevision}:${entry.activityRevision}`;
    // The visible card came from an authorized scoped page. The owning app
    // rechecks current access when it reads the original; a global startup
    // snapshot is neither necessary nor an authority for this operation.
    return readCachedScriptOverview(
      key,
      scriptOverviews.current,
      pendingScriptOverviews.current,
      protectedReadGeneration,
      () => source.readScript(entry.contentId),
      (overview) => {
        const latest = current.current;
        if (
          !latest ||
          latest.csrfToken !== identity.csrfToken ||
          overview.contentId !== entry.contentId ||
          overview.productionId !== entry.id ||
          overview.projectId !== entry.projectId ||
          overview.title !== entry.title ||
          overview.activityRevision !== entry.activityRevision
        )
          throw new Error(t("common_a.client.scriptCatalogOutOfSync"));
      },
    );
  }
  async function login(token: string) {
    retireChangeOwner();
    cognitiveManagement.retireIdentity();
    epoch.current++;
    navigationReadController.current?.abort();
    setCognitiveAppCatalog({ versions: [], connections: [] });
    await applicationCall(
      "login",
      { token },
      { signal: AbortSignal.timeout(8000) },
    );
    if (refreshing.current) await refreshing.current;
    clearStartupScopeHint();
    protectedReadGeneration.current++;
    scriptEditorReads.clear();
    current.current = null;
    platform.current = null;
    conversationHistory.clear();
    catalogCache.current = null;
    scriptOverviews.current.clear();
    pendingScriptOverviews.current.clear();
    navigationCacheKey.current = "";
    snapshotText.current = "";
    setBoot(null);
    setAuthenticationRequired(false);
    await refresh();
  }
  async function logout() {
    const identity = changeOwner.current;
    if (!identity) return;
    retireChangeOwner();
    cognitiveManagement.retireIdentity();
    const version = ++epoch.current;
    navigationReadController.current?.abort();
    try {
      await applicationCall("logout", undefined, {
        identityGeneration: identity.csrfToken,
        signal: AbortSignal.timeout(8000),
      });
    } catch (error) {
      // A failed/unknown logout is not permission to resurrect its old owner.
      // One fresh authorized read can restore an explicit retry; retain the
      // original failure, never retry logout or cross a later identity boundary.
      if (projectionMounted.current && version === epoch.current)
        void refresh();
      throw error;
    }
    // Drop the mounted workspace and all in-memory object state immediately.
    setCognitiveAppCatalog({ versions: [], connections: [] });
    protectedReadGeneration.current++;
    scriptEditorReads.clear();
    current.current = null;
    platform.current = null;
    conversationHistory.clear();
    catalogCache.current = null;
    scriptOverviews.current.clear();
    pendingScriptOverviews.current.clear();
    navigationCacheKey.current = "";
    snapshotText.current = "";
    setBoot(null);
    setAuthenticationRequired(true);
    clearStartupScopeHint();
    storageScope("disconnected", "anonymous");
  }
  useEffect(() => {
    if (authenticationRequired) {
      bootedIdentityRef.current = null;
    }
    syncWorkspaceCacheScope(
      boot && !authenticationRequired
        ? `${boot.centerId}:${boot.principalId}:${boot.csrfToken}:${protectedReadGeneration.current}`
        : null,
    );
  }, [
    boot?.centerId,
    boot?.principalId,
    boot?.csrfToken,
    authenticationRequired,
  ]);
  useEffect(() => {
    let hiddenAt = 0;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      if (document.visibilityState === "visible") {
        const slept = hiddenAt > 0 && Date.now() - hiddenAt >= 60_000;
        hiddenAt = 0;
        if (!slept) return;
        setDomainChangeRevisions((prev) => ({
          platform: prev.platform + 1,
          reader: prev.reader + 1,
          objects: prev.objects + 1,
          notifications: prev.notifications + 1,
          bookmarks: prev.bookmarks + 1,
          profile: prev.profile + 1,
          scriptStudio: prev.scriptStudio + 1,
          runtime: prev.runtime + 1,
          ocr: prev.ocr + 1,
          channels: prev.channels + 1,
          localDocuments: prev.localDocuments + 1,
        }));
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    const dispose = subscribeWorkspaceDomainChanges((change) => {
      const domains = change.domains;
      if (
        !change.accessChanged &&
        change.reason === "changed" &&
        domains &&
        domains.length > 0
      ) {
        if (domains.length === 1 && domains[0] === "composer-preferences") return;
        const domainSet = new Set(domains);
        setDomainChangeRevisions((prev) => ({
          platform: prev.platform + (domainSet.has("platform") ? 1 : 0),
          reader: prev.reader + (domainSet.has("reader") ? 1 : 0),
          objects: prev.objects + (domainSet.has("objects") ? 1 : 0),
          notifications:
            prev.notifications + (domainSet.has("notifications") ? 1 : 0),
          bookmarks: prev.bookmarks + (domainSet.has("bookmarks") ? 1 : 0),
          profile: prev.profile + (domainSet.has("profile") ? 1 : 0),
          scriptStudio:
            prev.scriptStudio + (domainSet.has("script-studio") ? 1 : 0),
          runtime: prev.runtime + (domainSet.has("runtime") ? 1 : 0),
          ocr: prev.ocr + (domainSet.has("ocr") ? 1 : 0),
          channels: prev.channels + (domainSet.has("channels") ? 1 : 0),
          localDocuments:
            prev.localDocuments + (domainSet.has("local-documents") ? 1 : 0),
        }));
        return;
      }
      setDomainChangeRevisions((prev) => ({
        platform: prev.platform + 1,
        reader: prev.reader + 1,
        objects: prev.objects + 1,
        notifications: prev.notifications + 1,
        bookmarks: prev.bookmarks + 1,
        profile: prev.profile + 1,
        scriptStudio: prev.scriptStudio + 1,
        runtime: prev.runtime + 1,
        ocr: prev.ocr + 1,
        channels: prev.channels + 1,
        localDocuments: prev.localDocuments + 1,
      }));
    });
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      dispose();
      syncWorkspaceCacheScope(null);
    };
  }, []);
  useEffect(() => {
    projectionMounted.current = true;
    void refresh();
    // Startup and foregrounding reconcile authoritative state after sleep or
    // best-effort filesystem hints. Healthy idle windows do no periodic reads.
    const wake = () => {
      if (document.visibilityState === "visible") {
        // Independent domains (Profile, reading marks, bookmarks, annotations)
        // also reconcile after best-effort SQLite hints were lost during sleep.
        setWorkspaceChangeRevision((value) => value + 1);
        void refresh();
      }
    };
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      projectionMounted.current = false;
      changeOwner.current = null;
      cognitiveManagement.retireIdentity();
      epoch.current++;
      navigationReadController.current?.abort();
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, []);
  useEffect(() => {
    const expected = changeIdentity;
    if (!expected || authenticationRequired) return;
    const owned = () => {
      const latest = changeOwner.current;
      return (
        latest?.centerId === expected.centerId &&
        latest.principalId === expected.principalId &&
        latest.csrfToken === expected.csrfToken
      );
    };
    setWorkspaceConnection("connecting");
    let reconciledDisconnection = false;
    return subscribeWorkspaceChanges(
      (change) => {
        if (!owned()) return;
        if (change.accessChanged) {
          // Invalidate in-flight publication as well as mounted private data.
          // Drafts and unsent input are deliberately not part of this clear.
          epoch.current++;
          clearProtectedProjection();
        }
        // This is only a local invalidation token, never a database revision
        // or authority. Profile/Reader projections have their own read APIs.
        setWorkspaceChangeRevision((value) => value + 1);
        void refresh();
      },
      {
        onConnected: () => {
          if (!owned()) return;
          reconciledDisconnection = false;
          setWorkspaceConnection("connected");
        },
        onClosed: () => {
          if (!owned()) return;
          // Losing change hints does not mean the authoritative RPC channel
          // is unavailable. Keep drafts and usable commands available while
          // the transport reconnects and requests its resync snapshot.
          setWorkspaceConnection("reconnecting");
          // EventSource hides the HTTP status of a revoked subscription. One
          // authoritative read distinguishes that from a lost hint channel,
          // so an idle revoked window cannot keep displaying protected data.
          // Repeated reconnect errors do not create a new polling loop.
          if (!reconciledDisconnection) {
            reconciledDisconnection = true;
            void refresh();
          }
        },
      },
    );
  }, [changeIdentity, authenticationRequired]);
  useEffect(() => {
    const expected = changeIdentity;
    if (!expected || !runtimeStreamEnabled || authenticationRequired) return;
    const owned = () => {
      const latest = changeOwner.current;
      return (
        latest?.centerId === expected.centerId &&
        latest.principalId === expected.principalId &&
        latest.csrfToken === expected.csrfToken
      );
    };
    const unsubscribe = subscribeRuntimeStatus((frame) => {
      if (!owned()) return;
      const accessGen = protectedReadGeneration.current;
      runtimePushEpoch.current += 1;
      latestStreamRuntime.current = {
        identity: expected,
        accessGeneration: accessGen,
        runtime: frame.runtime,
      };
      const previous = current.current;
      if (
        previous &&
        previous.centerId === expected.centerId &&
        previous.principalId === expected.principalId &&
        previous.csrfToken === expected.csrfToken
      ) {
        const updated = applyLiveRuntimeProjection(
          previous,
          frame.runtime,
          (attention) =>
            executionApprovalReader.applyToAttention(
              attention,
              executionApprovalReader.version(),
              expected.csrfToken,
              accessGen,
            ),
        );
        const serialized = JSON.stringify({
          ...updated,
          workspace: { ...updated.workspace, revision: 0 },
        });
        if (serialized !== snapshotText.current) {
          const value = bootSchema.parse(updated);
          current.current = value;
          snapshotText.current = serialized;
          setBoot(value);
        }
      }
    }, {
      onClosed: () => {
        if (owned()) latestStreamRuntime.current = null;
      },
    });
    return () => {
      unsubscribe();
      if (latestStreamRuntime.current?.identity === expected)
        latestStreamRuntime.current = null;
    };
  }, [changeIdentity, runtimeStreamEnabled, authenticationRequired]);
  async function upload(
    file: File,
  ): Promise<{ assetId: string; mime: string }> {
    const identity = current.current;
    if (!identity) throw new Error(t("common_a.client.appNotReady"));
    return applicationCall(
      "asset.add",
      new Uint8Array(await file.arrayBuffer()),
      { identityGeneration: identity.csrfToken },
    ) as Promise<{
      assetId: string;
      mime: string;
    }>;
  }
  async function uploadAttachment(
    file: File,
    expectedGeneration?: string,
  ): Promise<{
    assetId: string;
    mime: import("../../../packages/core/src/model.js").InputAttachment["mime"];
  }> {
    const identity = current.current;
    if (!identity) throw new Error(t("common_a.client.appNotReady"));
    if (expectedGeneration && identity.csrfToken !== expectedGeneration)
      throw new Error(t("common_a.client.loginChangedReaddFile"));
    return applicationCall(
      "attachment.add",
      {
        name: file.name,
        ...(file.type ? { mime: file.type.slice(0, 128) } : {}),
        data: new Uint8Array(await file.arrayBuffer()),
      },
      { identityGeneration: identity.csrfToken },
    ) as Promise<{
      assetId: string;
      mime: import("../../../packages/core/src/model.js").InputAttachment["mime"];
    }>;
  }
  async function importPdf(
    file: File,
    projectId: string,
    relativePath: string,
  ): Promise<{ entityId: string }> {
    const identity = current.current;
    if (!identity) throw new Error(t("common_a.client.appNotReady"));
    const data = new Uint8Array(await file.arrayBuffer());
    return runPendingFileImport(
      { method: "pdf.import", projectId, relativePath, bytes: data },
      scopedStorage(`${identity.centerId}:${identity.principalId}`),
      (commandId) => {
        if (current.current?.csrfToken !== identity.csrfToken)
          throw new Error(t("common_a.client.identitySwitchedFileNotSent"));
        return applicationCall(
          "pdf.import",
          { commandId, projectId, relativePath, data },
          {
            identityGeneration: identity.csrfToken,
            signal: AbortSignal.timeout(30000),
          },
        ) as Promise<{ entityId: string }>;
      },
      async () => {
        if (!(await refreshAfterMutation()))
          throw new Error(t("common_a.client.importCommittedRefreshFailed"));
        if (current.current?.csrfToken !== identity.csrfToken)
          throw new Error(
            t("common_a.client.identitySwitchedImportUnconfirmed"),
          );
      },
    );
  }
  async function search(
    request: SearchRequest,
    signal?: AbortSignal,
  ): Promise<SearchResult> {
    if (!current.current) throw new Error(t("common_a.client.appNotReady"));
    return applicationCall("search", request, {
      identityGeneration: current.current.csrfToken,
      signal: signal ?? AbortSignal.timeout(8000),
    }) as Promise<SearchResult>;
  }
  async function speechStatus(signal?: AbortSignal) {
    return z
      .object({
        configured: z.boolean(),
        provider: z.string().min(1).nullable(),
        providerLabel: z.string().min(1).nullable().optional(),
        segmentSeconds: z.number().optional(),
        streaming: z.boolean().optional(),
      })
      .parse(await applicationCall("speech.status", undefined, { signal }));
  }
  function createSpeechStream(scope: SpeechScope) {
    if (!current.current) throw new Error(t("common_a.client.appNotReady"));
    const identityGeneration = current.current.csrfToken,
      id = crypto.randomUUID();
    type Action = SpeechStreamCommand extends infer T
      ? T extends SpeechStreamCommand
        ? Omit<T, "scope" | "id">
        : never
      : never;
    return async (command: Action, signal: AbortSignal) =>
      speechStreamStateSchema.parse(
        await applicationCall(
          "speech.stream",
          { ...command, id, scope },
          { identityGeneration, signal },
        ),
      );
  }
  async function transcribe(
    scope: SpeechScope,
    wav: Blob,
    signal: AbortSignal,
  ) {
    if (!current.current) throw new Error(t("common_a.client.appNotReady"));
    const identityGeneration = current.current.csrfToken;
    return z
      .object({ text: z.string().max(30000) })
      .parse(
        await applicationCall(
          "speech.transcribe",
          { scope, data: await wav.arrayBuffer() },
          { identityGeneration, signal },
        ),
      ).text;
  }
  async function synthesize(
    scope: SpeechScope,
    text: string,
    signal: AbortSignal,
  ) {
    if (!current.current) throw new Error(t("common_a.client.appNotReady"));
    const data = await applicationCall(
      "speech.synthesize",
      { scope, text },
      { identityGeneration: current.current.csrfToken, signal },
    );
    if (!(data instanceof Uint8Array))
      throw new Error(t("common_a.client.invalidSpeechResponse"));
    return new Blob([new Uint8Array(data)], { type: "audio/wav" });
  }
  // Inert construction preserves the adjacent, already-governed delivery,
  // execution and clear owners. Effects run only after this render completes.
  const cognitiveManagement = (cognitiveManagementRef.current ??=
    createCognitiveAppManagement({
      current,
      platform,
      protectedReadGeneration,
      isMounted: () => projectionMounted.current,
      refreshAfterMutation,
    }));
  return {
    notifications: async (
      command?:
        | {
            action: "settings";
            mode: "all" | "off";
            commandId: string;
            expectedRevision: number;
          }
        | {
            action: "read";
            ids: string[];
            commandId: string;
            expectedRevision: number;
          },
    ) => {
      if (!current.current) throw new Error(t("common_a.client.appNotReady"));
      return applicationCall(
        command ? "notifications.control" : "notifications.read",
        command,
        {
          identityGeneration: current.current.csrfToken,
          signal: AbortSignal.timeout(6000),
        },
      );
    },
    checkConnection: async (signal: AbortSignal) =>
      connectionDetailsSchema.parse(
        await applicationCall("connection.check", undefined, { signal }),
      ),
    configureConnection: async (
      params: ConfigureConnection,
      signal: AbortSignal,
    ) =>
      connectionDetailsSchema.parse(
        await applicationCall("connection.configure", params, { signal }),
      ),
    authenticationRequired,
    historyError,
    displayedHistoryScope,
    login,
    logout,
    speechStatus,
    createSpeechStream,
    transcribe,
    synthesize,
    taskRuntime: taskInteractions.taskRuntime,
    taskResponses: taskInteractions.taskResponses,
    taskRunTrace: useCallback(
      async (
        taskId: string,
        options?: { runNumber?: number; beforeSequence?: number; limit?: number },
        signal?: AbortSignal,
      ) => {
        const identity = current.current;
        const source = platform.current;
        if (!identity || !source || source.boot.csrfToken !== identity.csrfToken)
          throw new Error(t("common_a.client.identityChangedTaskTrace"));
        return source.taskRunTrace(taskId, options, signal);
      },
      [],
    ),
    taskCollaborationResponses: useCallback(async (taskId: string) => {
      const identity = current.current;
      const source = platform.current;
      if (!identity || !source || source.boot.csrfToken !== identity.csrfToken)
        throw new Error(t("common_a.client.identityChangedTaskResponses"));
      const page = await source.taskResponses(
        taskId,
        { limit: 100 },
        AbortSignal.timeout(12000),
      );
      return page.items.map((response) => ({
        id: response.id,
        taskId: response.taskId,
        taskRevision: response.taskRevision,
        kind: response.kind,
        body: response.body,
        author: {
          principalId: response.authorPrincipalId,
          actantId: response.authorActantId,
        },
        createdAt: response.createdAt,
      }));
    }, []),
    boot,
    initialHistoryPending,
    contentCatalog,
    contentCounts,
    cognitiveAppCatalog,
    cognitiveManagement: cognitiveManagement.operations,
    taskCounts,
    tasksLoaded,
    tasksHasMore,
    loadMoreTasks: useCallback(async () => {
      const source = platform.current;
      const cursor = tasksCursorRef.current;
      if (!source || !cursor || loadingMoreTasksRef.current) return false;
      loadingMoreTasksRef.current = true;
      try {
        const page = await source.tasks({
          owner: "all",
          limit: 100,
          after: cursor,
        });
        const additions = page.items.map(taskArtifactFromHead);
        const pageHasMore = page.nextCursor !== null;
        setTasksHasMore(pageHasMore);
        tasksCursorRef.current = page.nextCursor ?? null;
        if (catalogCache.current) {
          const seen = new Set(
            catalogCache.current.value.tasks.map((t) => t.id),
          );
          catalogCache.current.value.tasks = [
            ...catalogCache.current.value.tasks,
            ...page.items.filter((t) => !seen.has(t.id)),
          ];
          catalogCache.current.value.tasksHasMore = pageHasMore;
          catalogCache.current.value.tasksCursor = page.nextCursor ?? null;
        }
        if (current.current) {
          const seenIds = new Set(
            current.current.workspace.artifacts.map((a) => a.id),
          );
          const merged = [
            ...current.current.workspace.artifacts,
            ...additions.filter((a) => !seenIds.has(a.id)),
          ];
          const updated = {
            ...current.current,
            workspace: { ...current.current.workspace, artifacts: merged },
          };
          current.current = updated;
          setBoot(updated);
        }
        return true;
      } finally {
        loadingMoreTasksRef.current = false;
      }
    }, []),
    contentCatalogVersion,
    contentAccessGeneration: protectedReadGeneration.current,
    contentVersionTitle: (contentId: string, revision?: number) =>
      contentVersionTitle(
        contentId,
        revision,
        current.current?.workspace.artifacts ?? [],
        catalogCache.current?.value.contents ?? [],
        catalogCache.current?.value.versionTitles,
      ),
    listContentPage: contentReads.listContentPage,
    readProjectUnderstanding: contentReads.readProjectUnderstanding,
    readProjectOverview: async (projectId: string, signal?: AbortSignal) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.projectOverviewUnavailable"));
      return source.projectOverview(projectId, signal);
    },
    listProjectAppLinks: async (
      projectId: string,
      options?: Parameters<PlatformClient["projectAppLinks"]>[1],
      signal?: AbortSignal,
    ) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.projectAppLinksUnavailable"));
      return source.projectAppLinks(projectId, options, signal);
    },
    upsertProjectAppLink: async (request: {
      commandId: string;
      linkId: string;
      projectId: string;
      appId: string;
      instanceId?: string;
      resourceId: string;
      resourceKind: string;
      title: string;
      summary?: string | null;
    }) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      const link = await source.upsertProjectAppLink(request);
      await refreshAfterMutation();
      return link;
    },
    removeProjectAppLink: async (request: {
      commandId: string;
      linkId?: string;
      projectId?: string;
      appId?: string;
      instanceId?: string;
      resourceId?: string;
    }) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      const receipt = await source.removeProjectAppLink(request);
      await refreshAfterMutation();
      return receipt;
    },
    archiveContent: async (request: {
      commandId: string;
      contentId: string;
      expectedRevision: number;
      confirmProtected?: boolean;
    }) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      const receipt = await source.archiveContent(request);
      await refreshAfterMutation();
      return receipt;
    },
    unarchiveContent: async (request: {
      commandId: string;
      contentId: string;
      expectedRevision: number;
    }) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      const receipt = await source.unarchiveContent(request);
      await refreshAfterMutation();
      return receipt;
    },
    pinContent: async (request: {
      commandId: string;
      contentId: string;
      expectedRevision: number;
      pinned: boolean;
    }) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      const receipt = await source.pinContent(request);
      await refreshAfterMutation();
      return receipt;
    },
    starContent: async (request: {
      commandId: string;
      contentId: string;
      expectedRevision: number;
      starred: boolean;
    }) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      const receipt = await source.starContent(request);
      await refreshAfterMutation();
      return receipt;
    },
    listContentTags: async (
      options?: Parameters<PlatformClient["listContentTags"]>[0],
      signal?: AbortSignal,
    ) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      return source.listContentTags(options, signal);
    },
    getContent: async (contentId: string, signal?: AbortSignal) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      return source.getContent(contentId, signal);
    },
    updateContentTags: async (request: {
      commandId: string;
      contentId: string;
      expectedRevision: number;
      tags: string[];
    }) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      const receipt = await source.updateContentTags(request);
      await refreshAfterMutation();
      return receipt;
    },
    purgeContent: async (request: {
      commandId: string;
      contentId: string;
      expectedRevision: number;
    }) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      const receipt = await source.purgeContent(request);
      await refreshAfterMutation();
      return receipt;
    },
    moveContent: async (
      request: {
        commandId: string;
        contentId: string;
        targetProjectId: string;
        expectedRevision: number;
      },
      options?: { skipRefresh?: boolean },
    ) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      const movedId = await source.moveContent(request);
      if (!options?.skipRefresh) {
        await refreshAfterMutation();
      }
      return movedId;
    },
    refreshAfterContentBatch: async () => {
      await refreshAfterMutation();
    },
    storageCandidates: async (
      options?: Parameters<PlatformClient["storageCandidates"]>[0],
      signal?: AbortSignal,
    ) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.contentCatalogUnavailable"));
      return source.storageCandidates(options, signal);
    },
    importAttachment: async (request: {
      commandId: string;
      projectId: string;
      conversationId: string;
      inputId: string;
      assetId: string;
      title?: string;
    }) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      const receipt = await source.importAttachment(request);
      await refreshAfterMutation();
      return receipt;
    },
    countContent: contentReads.countContent,
    // Read the refreshed identity-bound snapshot after an awaited command.
    // React's captured boot value may still refer to the previous render.
    getSnapshot: () => current.current,
    online,
    error,
    errorCode,
    workspaceConnection,
    workspaceChangeRevision,
    domainChangeRevisions,
    activityPage,
    refresh,
    refreshView: refreshAfterMutation,
    collaborators,
    refreshCollaborators: async () => {
      catalogCache.current = null;
      await refresh();
    },
    selectHistoryScope: async (scope: HistoryScope) => {
      const pending = pendingInitialHistoryScope.current;
      if (
        pending &&
        pending.projectId === scope.projectId &&
        pending.conversationId === scope.conversationId
      )
        return;
      pendingInitialHistoryScope.current = null;
      writeStartupScopeHint(scope);
      return conversationHistory.selectScope(scope);
    },
    loadEarlierHistory: conversationHistory.loadEarlier,
    loadHistoryUntil: conversationHistory.loadUntil,
    conversationSearchGeneration: protectedReadGeneration.current,
    searchConversation: async (
      request: import("../../../packages/core/src/conversation-search.js").ConversationSearchRequest,
      signal?: AbortSignal,
    ) => {
      const identity = current.current,
        source = platform.current;
      const generation = protectedReadGeneration.current;
      if (!identity || !source || source.boot.csrfToken !== identity.csrfToken)
        throw new Error(t("common_a.client.identityChangedResearch"));
      const result = await source.searchConversation(request, signal);
      if (
        current.current?.csrfToken !== identity.csrfToken ||
        protectedReadGeneration.current !== generation
      )
        throw new Error(t("common_a.client.identityOrScopeChangedResearch"));
      return result;
    },
    readConversationHistoryPage: async (
      projectId: string,
      conversationId: string,
      before?: HistoryCursor,
      signal?: AbortSignal,
    ) => {
      const identity = current.current,
        source = platform.current;
      const generation = protectedReadGeneration.current;
      if (!identity || !source || source.boot.csrfToken !== identity.csrfToken)
        throw new Error(t("common_a.client.identityChangedReload"));
      const result = await source.history(
        projectId,
        conversationId,
        before,
        signal,
      );
      if (
        current.current?.csrfToken !== identity.csrfToken ||
        protectedReadGeneration.current !== generation
      )
        throw new Error(t("common_a.client.identityOrScopeChangedReload"));
      return result;
    },
    olderHistoryCursor: conversationHistory.olderCursor,
    resolveTaskReference: contentReads.resolveTaskReference,
    resolveArtifact: contentReads.resolveArtifact,
    resolveProjectReference: contentReads.resolveProjectReference,
    readArtifactVersionPage: (
      contentId: string,
      beforeRevision?: number,
      signal?: AbortSignal,
    ) =>
      readArtifactVersionPage(
        { platform, current, protectedReadGeneration },
        contentId,
        beforeRevision,
        signal,
      ),
    resolveScriptLocation: scriptEditorReads.resolveScriptLocation,
    readScriptEditor: scriptEditorReads.readScriptEditor,
    getScriptEditor: scriptEditorReads.getScriptEditor,
    readScriptEditorPage: scriptEditorReads.readScriptEditorPage,
    readScriptVersion: scriptEditorReads.readScriptVersion,
    readScriptVersionTitle: scriptEditorReads.readScriptVersionTitle,
    readScriptCandidate: scriptEditorReads.readScriptCandidate,
    readScriptReview: scriptEditorReads.readScriptReview,
    readScriptExport: scriptEditorReads.readScriptExport,
    readScriptContext: scriptEditorReads.readScriptContext,
    readScriptExportManifest: scriptEditorReads.readScriptExportManifest,
    scriptVersionTitle: scriptEditorReads.scriptVersionTitle,
    resolveCatalogContent: contentReads.resolveCatalogContent,
    readScriptOverview,
    listObjectAnnotations: objectInteractions.listObjectAnnotations,
    workRelationsFor: objectInteractions.workRelationsFor,
    linkWorkRelation: async (input: {
      fromId: string;
      toId: string;
      kind: WorkRelationKind;
      reason?: string | null;
    }) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      return source.linkWork({
        commandId: crypto.randomUUID(),
        fromId: input.fromId,
        toId: input.toId,
        kind: input.kind,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      });
    },
    updateWorkRelation: async (input: {
      relationId: string;
      kind?: WorkRelationKind;
      reason?: string | null;
    }) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      return source.updateWorkRelation({
        commandId: crypto.randomUUID(),
        relationId: input.relationId,
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      });
    },
    readContentGraph: async (
      options: {
        projectId?: string;
        kinds?: WorkRelationKind[];
        includeIsolated?: boolean;
        includeArchived?: boolean;
        focusContentId?: string;
        limit?: number;
      } = {},
      signal?: AbortSignal,
    ) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      return source.contentGraph(options, signal);
    },
    unlinkWorkRelation: async (relationId: string) => {
      const source = platform.current;
      if (!source)
        throw new Error(t("common_a.client.connectionUnavailable"));
      return source.unlinkWork({
        commandId: crypto.randomUUID(),
        relationId,
      });
    },
    execute: applicationViewDelivery.execute,
    bookmarkList: bookmarkInteractions.bookmarkList,
    bookmarkCommand: bookmarkInteractions.bookmarkCommand,
    upload,
    uploadAttachment,
    importPdf,
    importReading: readerInteractions.importReading,
    readReading: readerReads.readReading,
    readingContents: readerReads.readingContents,
    readingState: readerReads.readingState,
    readingMarks: readerReads.readingMarks,
    readerCommand: readerInteractions.readerCommand,
    readingOcr: readerInteractions.readingOcr,
    dispatchInput: localInputDelivery.dispatchInput,
    discardSavedInput: (
      inputId: string,
    ): DiscardSavedInputOutcome => {
      const latest = current.current;
      if (!latest)
        return { ok: false, error: t("common_a.client.appNotReady") };
      const result = discardLocalSavedInput(
        localStorage,
        savedInputScope(latest),
        latest,
        inputId,
      );
      if (!result.ok) return result;
      current.current = result.boot;
      snapshotText.current = "";
      setBoot(result.boot);
      return { ok: true, entry: result.entry };
    },
    verifyArtifact: taskInteractions.verifyArtifact,
    cancelInput: executionInteractions.cancelInput,
    search,
    executionSnapshot: executionInteractions.executionSnapshot,
    executionApproval: executionApprovalReader.executionApproval,
    terminalCatalog: terminalInteractions.terminalCatalog,
    terminalRead: terminalInteractions.terminalRead,
    terminalCommand: terminalInteractions.terminalCommand,
    terminalOpen: terminalInteractions.terminalOpen,
    executionResult: executionInteractions.executionResult,
    executionRequest: executionInteractions.executionRequest,
    controlExecution: executionInteractions.controlExecution,
    fulfillSecretRequest: executionInteractions.fulfillSecretRequest,
    approvalSubmitted: executionInteractions.approvalSubmitted,
  };
}
export type WorkspaceClient = ReturnType<typeof useWorkspace>;
export function localizeActorDisplayName(name: string): string {
  return name === translate("zh-CN", "settings.profile.defaultHumanName")
    ? t("settings.profile.defaultHumanName")
    : name;
}
export function actorName(state: Workspace, id: string) {
  const name = state.actants.find((a) => a.id === id)?.name;
  return name
    ? localizeActorDisplayName(name)
    : t("common_a.client.unknownActor");
}
