import { renderSVG } from "uqr";
import { deriveSharedPrincipalId } from "./runtime-principal.js";

function toQrSvgDataUrl(qrUrl?: string | null): string | undefined {
  if (!qrUrl) return undefined;
  if (qrUrl.startsWith("data:image/")) return qrUrl;
  try {
    const svg = renderSVG(qrUrl, { ecc: "M", border: 4 });
    return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
  } catch {
    return undefined;
  }
}
import {
  installCognitiveAppPackage,
  prepareCognitiveAppPackage,
} from "./cognitive-app-package-installer.js";
import {
  sharedInvitationChannelSchema,
  sharedMemberPermissionsSchema,
  sharedMemberQuotaSchema,
  sharedMemberStatusSchema,
} from "../../core/src/sharing.js";
import { RoutineService } from "./routine-service.js";
import { sourceRequestSchema, moreReferencesSchema } from "../../core/src/object-reference.js";
import {
  STATIC_CHANNEL_CATALOG,
  channelLiveEventSchema,
  type ChannelAccountView,
  type ChannelCatalogEntry,
  type ChannelDeliveryView,
  type ChannelKind,
  type ChannelLiveEvent,
  type ChannelLoginSnapshot,
} from "../../core/src/channels.js";
import {
  composerPreferencesPatchSchema,
  defaultSharedComposerPreferences,
  sharedComposerPreferencesSchema,
} from "../../core/src/composer-preferences.js";
import { z, ZodError } from "zod";
import { computerRequest } from "../../core/src/computer-use.js";
import { browserNodeId } from "../../core/src/execution-files.js";
import { isDeepStrictEqual } from "node:util";
import {
  commentDiscussionsRequestSchema,
  commentDiscussionReadSchema,
  commentDiscussionHistoryRequestSchema,
  commentDiscussionContentRequestSchema,
  type DiscussionReplyNoticeScope,
  type DiscussionReplyNotices,
} from "../../core/src/comment-discussions.js";

import {
  terminalReadSchema,
  terminalCatalogRequestSchema,
  terminalChangeScopeSchema,
  type TerminalChange,
  terminalCommandSchema,
  terminalOpenSchema,
} from "../../core/src/terminal.js";
import {
  documentRevisionShape,
  refineDocumentRevision,
} from "../../core/src/document-edits.js";
import type { MonitorLiveEvent } from "../../core/src/monitor.js";
import type { MonitorEventsScope } from "../../core/src/workspace-changes.js";
import { createHash, randomUUID } from "node:crypto";
import { dirname, extname, join } from "node:path";
import {
  browserApplication,
  monitorApplication,
  routineApplication,
  cognitionApplication,
  codeApplication,
  collaboratorsApplication,
  keychainApplication,
  terminalApplication,
  objectsApplication,
  readerApplication,
  scriptStudioApplication,
  writingApplication,
} from "../../../packages/core/src/applications.js";
import { OAuthSessionManager } from "./cognitive-app-oauth-session.js";
import { isSecretInputApproval, secretInputAlias } from "../../core/src/execution.js";
import {
  keychainFulfillSecretRequestInputSchema,
  keychainFulfillSecretRequestResponseSchema,
} from "../../core/src/keychain.js";
import {
  DomainError,
  commandSchema,
  type AccessContext,
  type RecordedInput,
  localAccess,
  morphzAgentAccess,
  quotedText,
} from "../../../packages/core/src/model.js";
import {
  collaboratorBridgeReportInputSchema,
  collaboratorBridgeSessionsInputSchema,
  collaboratorDirectInvokeInputSchema,
  collaboratorOutboundDriverSchema,
  defaultOwnerTokenScopes,
  whoamiViewSchema,
  type OwnerTokenScope,
  type WhoamiView,
} from "../../core/src/collaborators.js";
import type {
  AuthenticatedApiToken,
  CollaboratorGrant,
} from "../../platform/src/store.js";
import { unconfiguredConnection } from "../../core/src/connection.js";
import {
  sessionEvaluationScopeSchema,
  sessionEvaluationUpdateSchema,
} from "../../core/src/session-evaluation.js";
import type { WorkspaceChangeDomain } from "../../core/src/workspace-changes.js";
import type { RuntimeStatusFrame } from "../../core/src/runtime-status-stream.js";
import {
  sessionContextBudgetReadSchema,
  sessionContextBudgetUpdateSchema,
} from "../../core/src/session-context-budget.js";
import {
  renameSessionTargetSchema,
  sessionPermissionsReadSchema,
  sessionPermissionsUpdateSchema,
} from "../../core/src/session-permissions.js";
import { maxMessageAttachmentBytes } from "../../core/src/message-attachment-policy.js";
import type { CollaboratorInvoker } from "./collaborator-invoker.js";
import { formatCollaboratorRoomContextForMorphz } from "./collaborator-room-context.js";
import type { LocalRuntimeConnection } from "./runtime-connection.js";
import { disconnectedRuntime, type ConversationRuntime } from "../../../packages/core/src/conversation.js";
import { conversationSearchRequestSchema } from "../../../packages/core/src/conversation-search.js";
import {
  BACKUP_REF_PREFIX,
  WorkspaceCodeService,
  cleanupCheckpointsRequestSchema,
  createWorktreeRequestSchema,
  detectVerifyCommandsRequestSchema,
  gitDiffRequestSchema,
  gitStatusRequestSchema,
  listDirRequestSchema,
  listTurnCheckpointsRequestSchema,
  listWorktreesRequestSchema,
  promoteToProjectRequestSchema,
  readFileRequestSchema,
  removeWorktreeRequestSchema,
  revertFileRequestSchema,
  revertHunkRequestSchema,
  rewindTurnRequestSchema,
  runVerifyCommandRequestSchema,
  turnDiffFilesRequestSchema,
  undoRewindRequestSchema,
  writeFileRequestSchema,
} from "./workspace-code-service.js";
import { CodeCheckpointStore } from "./code-checkpoint-store.js";
import type {
  CodeCreateWorktreeResult,
  CodePromoteToProjectResult,
  CodeRemoveWorktreeResult,
  CodeRewindTurnResult,
  CodeConflictingThread,
  CodeTurnCheckpoint,
  CodeTurnCheckpointPage,
  CodeUndoRewindResult,
  CodeWorkspaceEntry,
  CodeWorkspaceList,
} from "../../cognitive-app-sdk/src/in-process.js";
import {
  executionScopeSchema,
  executionReadScopeSchema,
  executionControlSchema,
} from "../../../packages/core/src/execution.js";
import { pdfImportIssue, maxPdfBytes } from "../../../packages/core/src/pdf.js";
import {
  documentImportIssue,
  documentTextIssue,
  maxDocumentCharacters,
} from "../../../packages/core/src/sources.js";
import {
  maxSpeechSegmentBytes,
  maxSpeechSegmentSeconds,
} from "../../../packages/core/src/audio.js";
import {
  runtimeNavigationRequestSchema,
  cognitiveAppApplicationRoute,
  ApplicationUnavailable,
  type ApplicationMethod,
  type ApplicationFailure,
} from "../../../packages/core/src/application-api.js";
import type { ConversationStream } from "../../../packages/core/src/live-conversation.js";
import {
  updateOwnerComposerApprovalPreference,
  type WorkspaceStore,
} from "./store.js";
import {
  RuntimeConversationHistoryUnavailable,
  RuntimeInputAdmissionUnconfirmed,
  SessionTargetFileError,
  type RuntimeBridge,
} from "./runtime.js";
import type { BrowserBroker } from "./browser.js";
import { type SpeechProvider, ttsRequestSchema } from "./speech.js";
import { IdentityCenter, requiresIdentity } from "./identity.js";
import { Notifications } from "./notifications.js";
import {
  maxReadingFileBytes,
  readerReadSchema,
} from "../../core/src/reader.js";
import type { LocalFiles } from "./local-files.js";
import { LocalDocumentStore } from "./local-document-store.js";
import { LocalDocumentService } from "./local-document-service.js";
import {
  localDocumentsListCursorSchema,
  localDocumentMarksCursorSchema,
  localDocumentTagsSchema,
  localFileKindSchema,
  localMarkColorSchema,
  type LocalDocumentWatchEvent,
} from "../../core/src/local-documents.js";
import {
  speechScopeSchema as speechScope,
  speechStreamCommandSchema,
} from "../../core/src/speech-stream.js";
import { SpeechStreams } from "./speech-stream.js";
import { ContinuationConflict, SupplementUnconfirmed } from "./continuation.js";
import { isDirectedContinuation } from "../../core/src/continuation.js";
import { PlatformStorageError } from "../../platform/src/store.js";
import type { BrowserBookmarkService } from "./browser-bookmark-service.js";
import type { HumanPlatformAuthority } from "./human-platform-authority.js";
import type { PlatformWorkService } from "./platform-work-service.js";
import { BrowserStorageError } from "../../browser/src/store.js";
import type {
  ApplicationProviderRoute,
  PlatformActor,
  PlatformStore,
} from "../../platform/src/store.js";
import type { SearchResult } from "../../core/src/retrieval.js";
import { searchContent } from "./content-search-service.js";
import {
  ObjectsConflictError,
  type ObjectsStore,
} from "../../objects/src/store.js";
import {
  createDocument,
  createImage,
  createInteractive,
  listObjectVersions,
  patchInteractiveRows,
  readDocument,
  renameObject,
  reviseDocument,
  reviseImage,
  reviseInteractive,
} from "./document-service.js";
import {
  interactiveSchema,
  interactiveRowsQuerySchema,
  interactiveRowOperationSchema,
} from "../../core/src/interactive.js";
import type { ImageService } from "./image-service.js";
import {
  changeScriptReview,
  createScriptItem,
  createScriptProduction,
  decideScriptCandidate,
  recordScriptExport,
  renameScriptProduction,
  restoreScriptItem,
  reviseScriptItem,
  transitionScriptWorkflow,
  updateScriptProduction,
} from "./script-production-service.js";
import {
  scriptBriefSchema,
  scriptExportTemplateSchema,
  type ScriptDraft,
} from "../../core/src/script-studio.js";
import {
  scriptEditorPageRequestSchema,
  scriptEditorDetailRequestSchema,
} from "../../core/src/script-editor.js";
import {
  liveScriptDraftSchema,
  type ScriptStudioStore,
} from "../../script-studio/src/store.js";
import {
  RuntimeTaskRunStatusError,
  type RuntimeTaskRunStatusReader,
} from "./runtime-task-run-status.js";
import { taskRuntimeSchema } from "../../core/src/task-runtime.js";
import {
  summarizeTaskRunIntent,
  taskRunTraceSchema,
} from "../../core/src/task-run-trace.js";
import { sourceContainsSelection } from "./platform-message-source.js";
import { quoteSourceKey } from "../../core/src/text-quotes.js";
import type { ReaderService } from "./reader-service.js";
import {
  readerCommandSchema,
  readerMarksReadSchema,
} from "../../core/src/reader.js";
import { ReaderStorageError } from "../../reader/src/store.js";
import type { MessageAttachmentService } from "./message-attachment-service.js";
import type { UiPackageService } from "./ui-package-service.js";
import type { ProfileService } from "./profile-service.js";
import { profileAvatarCommandSchema } from "../../core/src/profile.js";
import {
  observeSqlChanges,
  type SqlChangeSource,
} from "../../storage/src/commit-notifications.js";
import type { WorkspaceChange } from "../../core/src/workspace-changes.js";
import {
  parseCognitiveAppRequest,
  type CognitiveAppMethod,
} from "../../core/src/cognitive-app-api.js";
import {
  CognitiveAppServiceError,
  type CognitiveAppService,
} from "./cognitive-app-service.js";
import {
  parseCognitiveAppViewRequest,
  parseCognitiveAppViewResponse,
  type CognitiveAppViewMethod,
} from "../../core/src/cognitive-app-view-api.js";
import { cognitiveAppViewApplicationRoute } from "../../core/src/cognitive-app-view-methods.js";
import {
  authorizeCognitiveAppInputObject,
  authorizeCognitiveAppInputTarget,
} from "./cognitive-app-input-source.js";
import { guardCognitiveAppInputCommand } from "../../core/src/cognitive-app-object-locator.js";
import { guardCognitiveAppApplicationCommand } from "../../core/src/cognitive-app-application-target.js";
import { guardCognitiveSurfaceCommand } from "../../core/src/cognitive-app-surface-context.js";
import type { CognitiveAppViewService } from "./cognitive-app-view-service.js";
import {
  cognitiveAppDocumentResourceMime,
  parseCognitiveAppDocumentResourceRequest,
  parseCognitiveAppDocumentHtmlBytes,
  type CognitiveAppDocumentResource,
} from "../../core/src/cognitive-app-document-resource.js";

export type ApplicationOptions = {
  webSearch?: {
    authority: HumanPlatformAuthority;
    service: import("./web-search.js").WebSearch;
  };
  cognitiveApps?: {
    authority: HumanPlatformAuthority;
    service: CognitiveAppService;
    views?: CognitiveAppViewService;
    managedBindings?: import("./cognitive-app-bindings.js").CognitiveAppManagedBindings;
    blobs?: import("./cognitive-app-blob-service.js").CognitiveAppBlobService;
    ensureBundledForActor?: (
      actor: PlatformActor,
      principalId: string,
    ) => Promise<void>;
  };
  /** Trusted Host capabilities, never accepted from a Client/Agent request. */
  workspaceChanges?: {
    sources: readonly SqlChangeSource[];
    sourceDomains?: ReadonlyMap<string, WorkspaceChangeDomain>;
    readVersion: (
      access: AccessContext,
      assertActive: () => void,
      dirtySources?: ReadonlySet<WorkspaceChangeDomain>,
    ) => Promise<{
      version: string;
      accessVersion: string;
      projectIds: string[];
      domainVersions?: Partial<Record<WorkspaceChangeDomain, string>>;
    }>;
    readAccessVersion?: (
      access: AccessContext,
      assertActive: () => void,
    ) => Promise<string>;
  };
  profiles?: { authority: HumanPlatformAuthority; service: ProfileService };
  readerOcr?: import("./reader-ocr.js").ReaderOcr;
  runtime?: RuntimeBridge;
  identity?: IdentityCenter;
  browser?: BrowserBroker;
  speech?: SpeechProvider;
  localFiles?: LocalFiles;
  localDocuments?: LocalDocumentStore;
  codeCheckpoints?: CodeCheckpointStore;
  connectionSetup?: LocalRuntimeConnection;
  allowCloudOwnerModelSettings?: boolean;
  /** Hosted workspace opt-in; plain Web and embedded Desktop keep their
   * existing startup, status authority and durable application views. */
  cloudWorkspaceProjection?: boolean;
  bookmarkDomain?: {
    authority: HumanPlatformAuthority;
    service: BrowserBookmarkService;
  };
  platformWork?: {
    authority: HumanPlatformAuthority;
    service: PlatformWorkService;
    authenticateApiToken?: (
      plaintext: string,
    ) => Promise<AuthenticatedApiToken | null>;
    getActiveCollaboratorByPrincipal?: (
      principalId: string,
    ) => Promise<CollaboratorGrant | null>;
  };
  collaboratorInvoker?: CollaboratorInvoker;
  platformDocuments?: {
    authority: HumanPlatformAuthority;
    platform: PlatformStore;
    objects: ObjectsStore;
    images: ImageService;
    provider: () => ApplicationProviderRoute;
    instanceIds: {
      objects: string;
      browser: string;
      reader: string;
      scriptStudio: string;
      terminal?: string;
    };
  };
  platformScripts?: {
    authority: HumanPlatformAuthority;
    platform: PlatformStore;
    studio: ScriptStudioStore;
    instanceIds: { scriptStudio: string };
  };
  platformReader?: {
    authority: HumanPlatformAuthority;
    service: ReaderService;
  };
  messageAttachments?: {
    authority: HumanPlatformAuthority;
    service: MessageAttachmentService;
  };
  images?: {
    authority: HumanPlatformAuthority;
    service: ImageService;
  };
  uiPackages?: {
    authority: HumanPlatformAuthority;
    service: UiPackageService;
  };
  notifications?: Notifications;
  channels?: {
    catalog(): Promise<{
      available: boolean;
      unavailableReason?: string;
      channels: ChannelCatalogEntry[];
    }>;
    listAccounts(
      access: AccessContext,
      raw: unknown,
      assertActive: () => void,
    ): Promise<{
      accounts: ChannelAccountView[];
      hasMore: boolean;
      nextCursor: { updatedAt: string; accountId: string } | null;
    }>;
    getAccount(
      access: AccessContext,
      raw: unknown,
      assertActive: () => void,
    ): Promise<ChannelAccountView | null>;
    updateAccount(
      access: AccessContext,
      raw: unknown,
      assertActive: () => void,
    ): Promise<ChannelAccountView>;
    deleteAccount(
      access: AccessContext,
      raw: unknown,
      assertActive: () => void,
    ): Promise<{
      accountId: string;
      channel: string;
      externalAccountId: string;
      deleted: boolean;
    }>;
    startSharedInviteeWechatLogin?(
      access: AccessContext,
      memberId: string,
      assertActive: () => void,
    ): Promise<ChannelLoginSnapshot>;
    getSharedInviteeWechatLogin?(
      access: AccessContext,
      loginId: string,
      assertActive: () => void,
    ): Promise<{ memberId: string; snapshot: ChannelLoginSnapshot } | null>;
    getSharedInviteeLoginSnapshot?(
      ownerPrincipalId: string,
      loginId: string,
    ): { memberId: string; snapshot: ChannelLoginSnapshot } | null;
    submitSharedInviteeWechatVerifyCode?(
      access: AccessContext,
      loginId: string,
      code: string,
      assertActive: () => void,
    ): Promise<{ memberId: string; snapshot: ChannelLoginSnapshot }>;
    cancelSharedInviteeWechatLogin?(
      access: AccessContext,
      loginId: string,
      assertActive: () => void,
    ): Promise<ChannelLoginSnapshot>;
    stopSharedAccounts?(
      accounts: ReadonlyArray<{
        accountId: string;
        channel: ChannelKind;
        externalAccountId: string;
      }>,
    ): Promise<void>;
    claimManual(
      access: AccessContext,
      raw: unknown,
      assertActive: () => void,
    ): Promise<ChannelAccountView>;
    regenerateClaimCode(
      access: AccessContext,
      raw: unknown,
      assertActive: () => void,
    ): Promise<ChannelAccountView>;
    startLogin(
      access: AccessContext,
      raw: unknown,
      assertActive: () => void,
    ): Promise<ChannelLoginSnapshot>;
    getLogin(
      access: AccessContext,
      raw: unknown,
      assertActive: () => void,
    ): Promise<ChannelLoginSnapshot>;
    submitVerifyCode(
      access: AccessContext,
      raw: unknown,
      assertActive: () => void,
    ): Promise<ChannelLoginSnapshot>;
    cancelLogin(
      access: AccessContext,
      raw: unknown,
      assertActive: () => void,
    ): Promise<ChannelLoginSnapshot>;
    listDeliveries(
      access: AccessContext,
      raw: unknown,
      assertActive: () => void,
    ): Promise<{
      deliveries: ChannelDeliveryView[];
      hasMore: boolean;
      nextCursor: { createdAt: string; deliveryId: string } | null;
    }>;
    retryDelivery(
      access: AccessContext,
      raw: unknown,
      assertActive: () => void,
    ): Promise<ChannelDeliveryView>;
    observeEvents(
      access: AccessContext,
      scope: { loginId?: string },
      emit: (event: ChannelLiveEvent) => void,
      onClose: () => void,
      signal?: AbortSignal,
    ): () => void;
    activeChannelCount?(): number;
  };
  platformTaskRuns?: {
    authority: HumanPlatformAuthority;
    store: PlatformStore;
    runtimeStatus?: RuntimeTaskRunStatusReader;
  };
};
export { ApplicationUnavailable };
function isPostgresPoolCapacityError(error: unknown): boolean {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === "53300"
  ) {
    return true;
  }
  return (
    error instanceof Error &&
    /MaxClientsInSessionMode|too many clients already|timeout exceeded when trying to connect/i.test(
      error.message,
    )
  );
}
export function applicationFailure(error: unknown): ApplicationFailure {
  if (error instanceof RuntimeInputAdmissionUnconfirmed)
    return {
      status: 503,
      code: "runtime_input_unconfirmed",
      message: error.message,
    };
  if (error instanceof RuntimeConversationHistoryUnavailable)
    return {
      status: 503,
      code: "runtime_history_unavailable",
      message: error.message,
    };
  if (error instanceof SessionTargetFileError)
    return {
      status: error.status,
      code: error.code,
      message: error.message,
    };
  if (error instanceof CognitiveAppServiceError)
    return {
      status: {
        invalid: 400,
        forbidden: 403,
        not_found: 404,
        conflict: 409,
        busy: 429,
        unavailable: 503,
        contract: 502,
      }[error.reason],
      code: error.reason,
      message: error.message,
      ...(error.commandId === undefined ? {} : { commandId: error.commandId }),
    };
  if (error instanceof ContinuationConflict)
    return {
      status: 409,
      code: `work_${error.reason}`,
      message: error.message,
    };
  if (error instanceof SupplementUnconfirmed)
    return {
      status: 503,
      code: "supplement_unconfirmed",
      message: error.message,
    };
  if (error instanceof ObjectsConflictError)
    return { status: 409, code: "conflict", message: error.message };
  if (
    error instanceof DomainError ||
    error instanceof PlatformStorageError ||
    error instanceof BrowserStorageError ||
    error instanceof ReaderStorageError
  )
    return {
      status: { not_found: 404, forbidden: 403, conflict: 409, invalid: 400 }[
        error.code
      ],
      code:
        error instanceof PlatformStorageError && error.wireCode
          ? error.wireCode
          : error.code,
      message: error.message,
      ...(error instanceof PlatformStorageError && error.details !== undefined
        ? { details: error.details }
        : {}),
    };
  if (error instanceof ApplicationUnavailable)
    return { status: 503, code: "unavailable", message: error.message };
  if (error instanceof RuntimeTaskRunStatusError)
    return {
      status: { unavailable: 503, forbidden: 403, mismatch: 409 }[error.reason],
      code: `runtime_${error.reason}`,
      message: error.message,
    };
  if (
    error instanceof ZodError ||
    error instanceof SyntaxError ||
    error instanceof URIError
  )
    return { status: 400, code: "invalid", message: "请求格式无效。" };
  if (isPostgresPoolCapacityError(error))
    return {
      status: 503,
      code: "storage_busy",
      message: "云端存储连接繁忙，请保留草稿后重试。",
    };
  return {
    status: 500,
    code: "storage_error",
    message: "保存失败。内容尚未确认写入，请保留草稿后重试。",
  };
}
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/);
const scriptQuoteFields = (
  draft: Pick<
    ScriptDraft,
    | "title"
    | "text"
    | "location"
    | "storyTime"
    | "audienceKnowledge"
    | "characterKnowledge"
    | "setupPayoff"
    | "productionNotes"
  >,
) =>
  [
    draft.title,
    draft.text,
    draft.location,
    draft.storyTime,
    draft.audienceKnowledge,
    draft.characterKnowledge,
    draft.setupPayoff,
    draft.productionNotes,
  ].join("\n");
const documentLookup = z
  .object({
    contentId: identifier,
    revision: z.number().int().positive().optional(),
  })
  .strict();
const objectLookup = documentLookup;
const objectRename = z
  .object({
    commandId: z.uuid(),
    contentId: identifier,
    expectedCatalogRevision: z.number().int().positive(),
    title: z.string().trim().min(1).max(180),
  })
  .strict();
const objectAnnotations = z
  .object({
    contentId: identifier,
    limit: z.number().int().min(1).max(100).optional(),
    afterOrdinal: z.number().int().nonnegative().optional(),
  })
  .strict();
const objectAnnotationCreate = z
  .object({
    commandId: z.uuid(),
    contentId: identifier,
    revision: z.number().int().positive(),
    quote: z.string().min(1).max(10000),
    page: z.number().int().positive().optional(),
    body: z.string().trim().min(1).max(10000),
  })
  .strict();
const objectHistory = z
  .object({
    contentId: identifier,
    limit: z.number().int().min(1).max(100).optional(),
    beforeRevision: z.number().int().positive().optional(),
  })
  .strict();
const documentCreate = z
  .object({
    commandId: z.uuid(),
    objectId: identifier,
    projectId: identifier,
    title: z.string().trim().min(1).max(180),
    markdown: z.string().max(500_000),
    sourceAppId: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/).optional(),
  })
  .strict();
const documentImport = z
  .object({
    commandId: z.uuid(),
    objectId: identifier,
    projectId: identifier,
    relativePath: z.string().min(1).max(1000),
    text: z.string().max(maxDocumentCharacters),
    sourceAppId: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/).optional(),
  })
  .strict();
const documentRevise = z
  .object({
    commandId: z.uuid(),
    contentId: identifier,
    expectedRevision: z.number().int().positive(),
    ...documentRevisionShape,
  })
  .strict()
  .superRefine(refineDocumentRevision);
const imageCreate = z
  .object({
    commandId: z.uuid(),
    objectId: identifier,
    projectId: identifier,
    title: z.string().trim().min(1).max(180),
    assetId: z.string().regex(/^[a-f0-9]{64}$/),
    alt: z.string().max(2000),
  })
  .strict();
const imageRevise = z
  .object({
    commandId: z.uuid(),
    contentId: identifier,
    expectedRevision: z.number().int().positive(),
    title: z.string().trim().min(1).max(180),
    assetId: z.string().regex(/^[a-f0-9]{64}$/),
    alt: z.string().max(2000),
  })
  .strict();
const interactiveCreate = z
  .object({
    commandId: z.uuid(),
    objectId: identifier,
    projectId: identifier,
    title: z.string().trim().min(1).max(180),
    content: interactiveSchema,
  })
  .strict();
const interactiveRevise = z
  .object({
    commandId: z.uuid(),
    contentId: identifier,
    expectedRevision: z.number().int().positive(),
    title: z.string().trim().min(1).max(180),
    content: interactiveSchema,
  })
  .strict();
const interactiveRows = interactiveRowsQuerySchema.extend({
  contentId: identifier,
});
const interactivePatch = z
  .object({
    commandId: z.uuid(),
    contentId: identifier,
    expectedRevision: z.number().int().positive(),
    operations: z.array(interactiveRowOperationSchema).min(1).max(100),
  })
  .strict();
const contentLookup = z
  .object({
    contentId: identifier,
    includeDeleted: z.boolean().optional(),
  })
  .strict();
const scriptLookup = contentLookup;
const scriptItems = scriptLookup
  .extend({
    parentId: identifier.nullable(),
    kind: z
      .enum(["source", "setting", "character", "outline", "episode", "scene"])
      .optional(),
    limit: z.number().int().min(1).max(100).optional(),
    after: z
      .object({ ordinal: z.number().int().nonnegative(), itemId: identifier })
      .strict()
      .optional(),
    expectedActivityRevision: z.number().int().positive().optional(),
  })
  .strict();
const scriptItem = scriptLookup
  .extend({
    itemId: identifier,
    revision: z.number().int().positive().optional(),
  })
  .strict();
const scriptCreate = z
  .object({
    commandId: z.uuid(),
    productionId: identifier,
    projectId: identifier,
    title: z.string().trim().min(1).max(180),
  })
  .strict();
const scriptUpdate = z
  .object({
    commandId: z.uuid(),
    contentId: identifier,
    expectedRevision: z.number().int().positive(),
    title: z.string().trim().min(1).max(180),
    brief: scriptBriefSchema,
    reviewerPrincipalIds: z.array(identifier).min(1).max(50),
    template: scriptExportTemplateSchema,
  })
  .strict();
const scriptItemCreate = z
  .object({
    commandId: z.uuid(),
    contentId: identifier,
    itemId: identifier,
    expectedActivityRevision: z.number().int().positive(),
    kind: z.enum([
      "source",
      "setting",
      "character",
      "outline",
      "episode",
      "scene",
    ]),
    draft: liveScriptDraftSchema,
  })
  .strict();
const scriptItemRevise = z
  .object({
    commandId: z.uuid(),
    contentId: identifier,
    itemId: identifier,
    expectedRevision: z.number().int().positive(),
    draft: liveScriptDraftSchema,
  })
  .strict();
const scriptItemRestore = z
  .object({
    commandId: z.uuid(),
    contentId: identifier,
    itemId: identifier,
    expectedRevision: z.number().int().positive(),
    restoreRevision: z.number().int().positive(),
  })
  .strict();
const scriptItemWorkflow = z
  .object({
    commandId: z.uuid(),
    contentId: identifier,
    itemId: identifier,
    expectedRevision: z.number().int().positive(),
    expectedWorkflowRevision: z.number().int().positive(),
    action: z.enum([
      "submit-review",
      "review-decision",
      "lock-item",
      "unlock-item",
    ]),
    decision: z.enum(["approve", "request-changes"]).optional(),
    note: z.string().max(5000).optional(),
  })
  .strict();
const scriptReviewChange = z.discriminatedUnion("action", [
  z
    .object({
      commandId: z.uuid(),
      contentId: identifier,
      action: z.literal("add-review"),
      itemId: identifier,
      itemRevision: z.number().int().positive(),
      quote: z.string().max(10_000),
      body: z.string().trim().min(1).max(10_000),
      severity: z.enum(["note", "warning", "blocking"]),
    })
    .strict(),
  z
    .object({
      commandId: z.uuid(),
      contentId: identifier,
      action: z.literal("resolve-review"),
      reviewId: identifier,
      expectedRevision: z.number().int().positive(),
      resolution: z.string().trim().min(1).max(5000),
    })
    .strict(),
]);
const scriptCandidateDecide = z
  .object({
    commandId: z.uuid(),
    contentId: identifier,
    candidateId: identifier,
    expectedRevision: z.number().int().positive(),
    decision: z.enum(["accept", "reject"]),
  })
  .strict();
const scriptExportRecord = z
  .object({
    commandId: z.uuid(),
    contentId: identifier,
    expectedRevision: z.number().int().positive(),
    items: z
      .array(
        z
          .object({ itemId: identifier, revision: z.number().int().positive() })
          .strict(),
      )
      .min(1)
      .max(5000),
    template: scriptExportTemplateSchema,
    workingCopy: z.literal(true).optional(),
  })
  .strict();
export const conversationScope = z
  .object({ projectId: z.string().min(1), conversationId: z.string().min(1) })
  .strict();
const conversationHistoryRequest = conversationScope.extend({
  before: z
    .object({ createdAt: z.iso.datetime(), id: z.string().min(1) })
    .strict()
    .optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
function bytes(value: unknown, limit: number): Buffer {
  if (!(value instanceof Uint8Array) && !(value instanceof ArrayBuffer))
    throw new DomainError("invalid", "需要二进制文件内容。");
  if (value.byteLength > limit)
    throw new DomainError("invalid", "请求内容超过大小限制。");
  return value instanceof ArrayBuffer
    ? Buffer.from(value)
    : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

export type SessionAuthContext = {
  authMode: "session" | "bearer";
  collaborator?: CollaboratorGrant;
  scopes?: OwnerTokenScope[];
  tokenId?: string;
  tokenPrefix?: string;
};

/** Plain application logic. No listener, URL router, Electron or transport state. */
export class Application {
  readonly speechStreams: SpeechStreams;
  readonly workspaceCodeService = new WorkspaceCodeService();
  readonly codeCheckpoints: CodeCheckpointStore;
  readonly localDocuments: LocalDocumentStore;
  readonly localDocumentService: LocalDocumentService;
  readonly oauthSessions = new OAuthSessionManager();
  private composerPreferenceObservers = new Map<string, Set<() => void>>();
  private localDocumentObservers = new Map<string, Set<() => void>>();
  private localDocumentWatchEvents = new Map<
    string,
    { seq: number; events: Array<{ seq: number; event: LocalDocumentWatchEvent }> }
  >();
  private localDocScopeKey(centerId: string, principalId: string) {
    return `${centerId}\0${principalId}`;
  }
  observeComposerPreferences(principal: string, observer: () => void) {
    const existing = this.composerPreferenceObservers.get(principal);
    const observers = existing ?? new Set<() => void>();
    if (!existing) this.composerPreferenceObservers.set(principal, observers);
    observers.add(observer);
    return () => {
      observers.delete(observer);
      if (!observers.size) this.composerPreferenceObservers.delete(principal);
    };
  }
  notifyComposerPreferences(principal: string) {
    for (const observer of this.composerPreferenceObservers.get(principal) ?? [])
      queueMicrotask(observer);
  }
  observeLocalDocuments(
    centerId: string,
    principalId: string,
    observer: () => void,
  ) {
    const key = this.localDocScopeKey(centerId, principalId);
    const existing = this.localDocumentObservers.get(key);
    const observers = existing ?? new Set<() => void>();
    if (!existing) this.localDocumentObservers.set(key, observers);
    observers.add(observer);
    return () => {
      observers.delete(observer);
      if (!observers.size) this.localDocumentObservers.delete(key);
    };
  }
  notifyLocalDocuments(
    centerId: string,
    principalId: string,
    event?: LocalDocumentWatchEvent,
  ) {
    const key = this.localDocScopeKey(centerId, principalId);
    if (event) {
      let bucket = this.localDocumentWatchEvents.get(key);
      if (!bucket) {
        bucket = { seq: 0, events: [] };
        this.localDocumentWatchEvents.set(key, bucket);
      }
      const seq = ++bucket.seq;
      bucket.events.push({ seq, event });
      if (bucket.events.length > 64) {
        bucket.events.splice(0, bucket.events.length - 64);
      }
    }
    for (const observer of this.localDocumentObservers.get(key) ?? []) {
      queueMicrotask(observer);
    }
  }
  readLocalDocumentEvents(
    centerId: string,
    principalId: string,
    afterSeq = 0,
  ) {
    const key = this.localDocScopeKey(centerId, principalId);
    const bucket = this.localDocumentWatchEvents.get(key);
    if (!bucket) {
      return {
        latestSeq: 0,
        truncated: false,
        events: [] as LocalDocumentWatchEvent[],
      };
    }
    const oldestSeq = bucket.events[0]?.seq ?? bucket.seq + 1;
    const truncated = afterSeq > 0 && oldestSeq > afterSeq + 1;
    const matched = bucket.events
      .filter((entry) => entry.seq > afterSeq)
      .map((entry) => entry.event);
    return { latestSeq: bucket.seq, truncated, events: matched };
  }
  revokeLocalDocumentSession(centerId: string, principalId: string) {
    this.localDocumentService.revokePrincipalWatchers(centerId, principalId);
    this.localDocumentWatchEvents.delete(
      this.localDocScopeKey(centerId, principalId),
    );
  }

  constructor(
    readonly store: WorkspaceStore,
    readonly options: ApplicationOptions = {},
  ) {
    if (!options.identity && requiresIdentity(store))
      throw new Error("当前应用数据已启用身份认证，不能在缺失身份配置时启动。");
    if (
      options.identity &&
      options.runtime &&
      !(options.runtime.usesTrustedGateway ?? options.runtime.teamIdentity)
    )
      throw new Error(
        "多人工作空间需要 trusted_gateway Runtime 连接，不能使用单用户管理令牌。",
      );
    this.speechStreams = new SpeechStreams(options.speech);
    this.codeCheckpoints =
      options.codeCheckpoints ??
      new CodeCheckpointStore(
        options.localFiles?.storagePath
          ? join(dirname(options.localFiles.storagePath), "code-checkpoints.sqlite")
          : ":memory:",
      );
    this.localDocuments =
      options.localDocuments ??
      new LocalDocumentStore(
        options.localFiles?.storagePath
          ? join(dirname(options.localFiles.storagePath), "local-documents.sqlite")
          : ":memory:",
      );
    this.localDocumentService = new LocalDocumentService(this.localDocuments);
    options.runtime?.attachCodeCheckpoints?.(
      this.codeCheckpoints,
      this.workspaceCodeService,
    );
  }
  authenticateApiToken(plaintext: string) {
    return this.options.platformWork?.authenticateApiToken?.(plaintext) ?? null;
  }
  /** Host-level opaque-origin multi-asset read bound to a previously issued broker token. */
  async readCognitiveAppAsset(
    token: string,
    assetPath: string,
    signal?: AbortSignal,
    options?: { assetBaseUrl?: string; frameAncestors?: string },
  ): Promise<{ mime: string; bytes: Uint8Array; headers: Record<string, string> }> {
    try {
      if (signal?.aborted) throw new CognitiveAppServiceError("forbidden");
      const domain = this.options.cognitiveApps;
      if (!domain?.views) throw new CognitiveAppServiceError("unavailable");
      return await domain.views.assetResource(token, assetPath, signal, options);
    } catch (error) {
      if (error instanceof CognitiveAppServiceError)
        throw new CognitiveAppServiceError(error.reason);
      if (error instanceof DomainError || error instanceof PlatformStorageError)
        throw new CognitiveAppServiceError(error.code);
      throw new CognitiveAppServiceError("unavailable");
    }
  }
  /** Host-level opaque-origin streaming upload completion bound to a single-use token. */
  async completeCognitiveAppBlobUpload(
    uploadToken: string,
    stream: AsyncIterable<Uint8Array>,
    contentType?: string,
    signal?: AbortSignal,
  ) {
    const blobs = this.options.cognitiveApps?.blobs;
    if (!blobs) throw new ApplicationUnavailable("应用二进制存储不可用。");
    return blobs.completeUploadStream(uploadToken, stream, contentType, signal);
  }
  /** Host-level opaque-origin Range reader bound to a live read token. */
  async openCognitiveAppBlobReader(readToken: string, signal?: AbortSignal) {
    const blobs = this.options.cognitiveApps?.blobs;
    if (!blobs) throw new ApplicationUnavailable("应用二进制存储不可用。");
    return blobs.openBlobReaderByToken(readToken, signal);
  }
  session(
    access: AccessContext,
    assertActive: () => void = () => {},
    authContext?: SessionAuthContext,
  ) {
    return new ApplicationSession(this, access, assertActive, authContext);
  }
}

/** The trusted host supplies identity; caller data can never choose Principal. */
const appPrivateStoreKeyArgsSchema = z
  .object({
    appId: z.string().min(1).max(200),
    scopeKey: z.string().min(1).max(200),
    storeKey: z.string().min(1).max(200),
  })
  .strict();
const appPrivateStoreSetArgsSchema = appPrivateStoreKeyArgsSchema
  .extend({
    valueJson: z.string().min(2).max(262_144),
    expectedRevision: z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER)
      .optional(),
  })
  .strict();
const appPrivateStoreListArgsSchema = z
  .object({
    appId: z.string().min(1).max(200),
    scopeKey: z.string().min(1).max(200),
    afterKey: z.string().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
const cognitiveAppSdkTrustPolicyGetArgsSchema = z
  .object({
    appId: z.string().min(1).max(200),
  })
  .strict();
const cognitiveAppSdkTrustPolicySetArgsSchema = z
  .object({
    appId: z.string().min(1).max(200),
    trustTier: z.enum(["air-gapped", "connected"]),
    conversationReadTier: z.enum(["none", "app-scoped", "project", "all"]),
    allowMemoryRead: z.boolean().optional(),
    allowNetworkEgress: z.boolean().optional(),
    allowedEgressHosts: z.array(z.string().min(1).max(255)).max(64).optional(),
    allowWorkspaceFiles: z.boolean().optional(),
  })
  .strict();
const cognitiveAppSdkPrivacyProjectionReadArgsSchema = z
  .object({
    appId: z.string().min(1).max(200),
    projectId: z.string().min(1).max(200).optional(),
    requestedTier: z.enum(["none", "app-scoped", "project", "all"]).optional(),
    afterUpdatedAt: z.string().min(1).max(100).optional(),
    afterConversationId: z.string().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
const cognitiveAppSdkAsyncJobsListArgsSchema = z
  .object({
    appId: z.string().min(1).max(200),
    afterUpdatedAt: z.string().min(1).max(100).optional(),
    afterJobId: z.string().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
const cognitiveAppSdkAsyncJobGetArgsSchema = z
  .object({
    jobId: z.string().min(1).max(200),
  })
  .strict();
const cognitiveAppSdkAsyncJobCancelArgsSchema = z
  .object({
    jobId: z.string().min(1).max(200),
  })
  .strict();
const cognitiveAppBlobBeginUploadArgsSchema = z
  .object({
    appId: z.string().min(1).max(200),
    fileName: z.string().min(1).max(255),
    mimeType: z.string().min(1).max(120),
    byteLength: z.number().int().min(1).max(536_870_912),
    expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })
  .strict();
const cognitiveAppBlobKeyArgsSchema = z
  .object({
    appId: z.string().min(1).max(200),
    blobId: z.string().min(1).max(100),
  })
  .strict();
const cognitiveAppBlobListArgsSchema = z
  .object({
    appId: z.string().min(1).max(200),
    afterCreatedAt: z.string().min(1).max(100).optional(),
    afterBlobId: z.string().min(1).max(100).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
const cognitiveAppSdkTransportConfigGetArgsSchema = z
  .object({
    hostBindingId: z.string().min(1).max(200),
  })
  .strict();
const cognitiveAppSdkTransportConfigSetArgsSchema = z
  .object({
    hostBindingId: z.string().min(1).max(200),
    transportMode: z.enum(["in-process", "local-ipc", "remote-http"]),
    transportKind: z.enum([
      "builtin",
      "unix-socket",
      "named-pipe",
      "stdio",
      "https",
      "http-loopback",
    ]),
    endpointRef: z.string().min(1).max(2048).nullable().optional(),
    commandJson: z.string().min(1).max(16_384).nullable().optional(),
  })
  .strict();
const cognitiveAppSdkOAuthStartArgsSchema = z
  .object({
    appId: z.string().min(1).max(200),
    authorizeEndpoint: z.string().min(1).max(2048),
    tokenEndpoint: z.string().min(1).max(2048),
    clientId: z.string().min(1).max(300),
    scope: z.string().max(500).optional(),
    allowLoopbackHttp: z.boolean().optional(),
  })
  .strict();
const cognitiveAppSdkOAuthCompleteArgsSchema = z
  .object({
    appId: z.string().min(1).max(200),
    sessionId: z.string().min(1).max(200),
    callbackInput: z.string().max(4096).optional(),
  })
  .strict();
const cognitiveAppSdkOAuthStatusArgsSchema = z
  .object({
    appId: z.string().min(1).max(200),
  })
  .strict();

export class ApplicationSession {
  constructor(
    private application: Application,
    private access: AccessContext,
    private assertActive: () => void,
    private authContext?: SessionAuthContext,
  ) {}
  private get store() {
    return this.application.store;
  }
  private get options() {
    return this.application.options;
  }
  private active() {
    this.assertActive();
    if (
      !this.authContext?.collaborator &&
      this.options.identity &&
      !this.options.identity.allows(this.access)
    )
      throw new DomainError("forbidden", "身份已失效，操作未执行。");
  }
  /** Parse an independent public request before any asynchronous identity work.
   * The same facade serves both local and HTTP ingress; no caller authority. */
  async cognitiveApp(method: CognitiveAppMethod, raw: unknown) {
    let commandId: string | undefined;
    try {
      let request;
      try {
        request = parseCognitiveAppRequest(method, raw);
      } catch {
        throw new CognitiveAppServiceError("invalid");
      }
      if ("commandId" in request && typeof request.commandId === "string")
        commandId = request.commandId;
      this.active();
      const domain = this.options.cognitiveApps;
      if (!domain) throw new CognitiveAppServiceError("unavailable", commandId);
      const result = await domain.authority.withSession<unknown>(
        this.access,
        () => this.active(),
        (actor) => {
          this.active();
          return domain.service[method](actor, request);
        },
      );
      this.active();
      return result;
    } catch (error) {
      if (error instanceof CognitiveAppServiceError)
        throw new CognitiveAppServiceError(
          error.reason,
          commandId ?? error.commandId,
        );
      if (error instanceof DomainError || error instanceof PlatformStorageError)
        throw new CognitiveAppServiceError(error.code, commandId);
      throw new CognitiveAppServiceError("unavailable", commandId);
    }
  }
  async cognitiveAppView(method: CognitiveAppViewMethod, raw: unknown) {
    let commandId: string | undefined;
    try {
      let request;
      try {
        request = parseCognitiveAppViewRequest(method, raw);
      } catch {
        throw new CognitiveAppServiceError("invalid");
      }
      if ("commandId" in request) commandId = request.commandId;
      this.active();
      const domain = this.options.cognitiveApps;
      if (!domain?.views)
        throw new CognitiveAppServiceError("unavailable", commandId);
      const views = domain.views;
      const result = await domain.authority.withSession<unknown>(
        this.access,
        () => this.active(),
        (actor) => {
          this.active();
          return views[method](actor, request);
        },
      );
      this.active();
      try {
        return parseCognitiveAppViewResponse(method, result);
      } catch {
        throw new CognitiveAppServiceError("contract", commandId);
      }
    } catch (error) {
      if (error instanceof CognitiveAppServiceError)
        throw new CognitiveAppServiceError(
          error.reason,
          commandId ?? error.commandId,
        );
      if (error instanceof DomainError || error instanceof PlatformStorageError)
        throw new CognitiveAppServiceError(error.code, commandId);
      throw new CognitiveAppServiceError("unavailable", commandId);
    }
  }
  /** Host-only fixed carrier. Keep its entire byte/digest/permission pipeline
   * under one HPA credential; no public method, fresh authority or GUI callback. */
  async cognitiveAppDocumentResource(
    raw: unknown,
    signal?: AbortSignal,
    options?: { origin?: string },
  ): Promise<CognitiveAppDocumentResource> {
    try {
      let request;
      try {
        request = parseCognitiveAppDocumentResourceRequest(raw);
      } catch {
        throw new CognitiveAppServiceError("invalid");
      }
      const active = () => {
        this.active();
        if (signal?.aborted) throw new CognitiveAppServiceError("forbidden");
      };
      active();
      const domain = this.options.cognitiveApps;
      if (!domain?.views) throw new CognitiveAppServiceError("unavailable");
      const views = domain.views;
      const result = await domain.authority.withSession(
        this.access,
        active,
        (actor) => {
          active();
          return views.documentResource(actor, request, signal, {
            withActor: (work) =>
              domain.authority.withSession(
                this.access,
                () => {},
                work,
                this.authContext?.collaborator,
              ),
            ...(options?.origin ? { origin: options.origin } : {}),
          });
        },
        this.authContext?.collaborator,
      );
      active();
      let bytes;
      try {
        if (result.mime !== cognitiveAppDocumentResourceMime) throw new Error();
        bytes = parseCognitiveAppDocumentHtmlBytes(result.bytes);
      } catch {
        throw new CognitiveAppServiceError("contract");
      }
      active();
      return {
        mime: cognitiveAppDocumentResourceMime,
        bytes,
        ...(result.contentSecurityPolicy
          ? { contentSecurityPolicy: result.contentSecurityPolicy }
          : {}),
      };
    } catch (error) {
      if (error instanceof CognitiveAppServiceError)
        throw new CognitiveAppServiceError(error.reason);
      if (error instanceof DomainError || error instanceof PlatformStorageError)
        throw new CognitiveAppServiceError(error.code);
      throw new CognitiveAppServiceError("unavailable");
    }
  }
  /** Serves a token-bound multi-asset cognitive app file after rechecking CAS. */
  async cognitiveAppAssetResource(
    token: string,
    assetPath: string,
    signal?: AbortSignal,
    options?: { assetBaseUrl?: string; frameAncestors?: string },
  ): Promise<{ mime: string; bytes: Uint8Array; headers: Record<string, string> }> {
    try {
      this.active();
      if (signal?.aborted) throw new CognitiveAppServiceError("forbidden");
      const domain = this.options.cognitiveApps;
      if (!domain?.views) throw new CognitiveAppServiceError("unavailable");
      return await domain.views.assetResource(token, assetPath, signal, options);
    } catch (error) {
      if (error instanceof CognitiveAppServiceError)
        throw new CognitiveAppServiceError(error.reason);
      if (error instanceof DomainError || error instanceof PlatformStorageError)
        throw new CognitiveAppServiceError(error.code);
      throw new CognitiveAppServiceError("unavailable");
    }
  }
  private runtime() {
    this.active();
    if (!this.options.runtime)
      throw new ApplicationUnavailable("尚未连接 Morphz Runtime。");
    return this.options.runtime;
  }
  private canManageModelSettings() {
    return (
      !!this.options.runtime &&
      (!!this.options.connectionSetup ||
        !!this.options.allowCloudOwnerModelSettings) &&
      !this.options.identity &&
      this.access.principalId === localAccess.principalId &&
      this.access.actantId === localAccess.actantId
    );
  }
  private canManageKeychain() {
    return this.canManageModelSettings();
  }
  private canChooseRequestApproval() {
    const runtime = this.options.runtime;
    return (
      !!runtime &&
      runtime.canAuthorizeRequestApproval &&
      !runtime.teamIdentity &&
      !this.options.identity &&
      this.access.principalId === localAccess.principalId &&
      this.access.actantId === localAccess.actantId
    );
  }
  /** Client identity without serializing the legacy workspace, app objects,
   * inputs or Runtime event history. Domain pages query their own authorities.
   */
  platformBootstrap(identityGeneration: string) {
    this.active();
    return {
      centerId: this.store.identity(),
      csrfToken: identityGeneration,
      principalId: this.access.principalId,
      actantId: this.access.actantId,
      displayName: this.options.identity?.displayName(this.access) ?? "我",
      capabilities: {
        runtime: this.options.runtime?.isConnected ?? false,
        teamAuthentication: !!this.options.identity,
        directedInput: this.options.runtime?.supportsDirectedInput ?? false,
        commentDiscussions:
          this.options.runtime?.supportsCommentDiscussions ?? false,
        browserEdge: this.options.runtime?.supportsBrowserEdge ?? false,
        localFiles: !!this.options.localFiles,
        browserBookmarks: !!this.options.bookmarkDomain,
        modelSettings: this.canManageModelSettings(),
        keychain: this.canManageKeychain(),
        sessionEvaluationSettings: this.canManageModelSettings() && !this.runtime().teamIdentity,
        ...(this.options.webSearch ? { webSearchSettings: true } : {}),
        requestApprovalSettings: this.canChooseRequestApproval(),
        ...(this.options.cloudWorkspaceProjection ? { cloudWorkspaceProjection: true } : {}),
      },
    };
  }
  async platformBootstrapWithStartup(
    identityGeneration: string,
    rawScopeHint?: unknown,
  ) {
    const boot = this.platformBootstrap(identityGeneration);
    if (
      !this.options.cloudWorkspaceProjection ||
      !this.options.platformWork ||
      !this.options.uiPackages
    )
      return boot;
    const parsedHint =
      rawScopeHint &&
      typeof rawScopeHint === "object" &&
      !Array.isArray(rawScopeHint)
        ? conversationScope.safeParse({
            projectId: (rawScopeHint as { projectId?: unknown }).projectId,
            conversationId: (rawScopeHint as { conversationId?: unknown })
              .conversationId,
          })
        : { success: false as const };
    const scopeHint = parsedHint.success ? parsedHint.data : null;

    const [
      personal,
      uiPackages,
      cognitiveApps,
      profile,
      models,
      notifications,
    ] = await Promise.all([
      this.ensurePlatformSpaces(),
      this.listUiPackages(),
      this.options.cognitiveApps
        ? this.cognitiveApp("list", { limit: 100 })
        : Promise.resolve(undefined),
      this.options.profiles
        ? this.readProfile().catch(() => undefined)
        : Promise.resolve(undefined),
      this.options.runtime
        ? this.models().catch(() => undefined)
        : Promise.resolve(undefined),
      this.options.notifications
        ? this.notifications().catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    const defaultId = this.options.identity
      ? personal.deskId
      : personal.dialogueId;
    const defaultScope = { projectId: defaultId, conversationId: defaultId };
    const canReadDefaultConcurrently =
      Boolean(this.options.runtime) &&
      (!scopeHint ||
        (scopeHint.projectId === defaultScope.projectId &&
          scopeHint.conversationId === defaultScope.conversationId));

    const readScopedStartup = async (scope: {
      projectId: string;
      conversationId: string;
    }) => {
      const runtime = this.options.runtime!;
      const headBefore = await runtime
        .platformConversationHead(scope, this.access)
        .catch(() => undefined);
      const [history, sessionPermissions, sessionEvaluation] =
        await Promise.all([
          this.platformConversationHistory({
            projectId: scope.projectId,
            conversationId: scope.conversationId,
          }).catch(() => undefined),
          this.readSessionPermissions(scope).catch(() => undefined),
          this.canManageModelSettings()
            ? this.readSessionEvaluation(scope).catch(() => undefined)
            : Promise.resolve(undefined),
        ]);
      if (headBefore && history?.runtime?.messages) {
        runtime.rememberHeadHistory(
          scope,
          this.access,
          headBefore.sessionId,
          headBefore.latestSequence ?? 0,
          history.runtime.messages,
        );
      }
      return {
        scope,
        headBefore,
        history,
        sessionPermissions,
        sessionEvaluation,
      };
    };

    const navigation = await this.platformRuntimeNavigation({});
    const [
      appViews,
      projects,
      conversations,
      tasks,
      taskCounts,
      headContents,
      contentCounts,
      taskOrder,
      collaborators,
      concurrentScoped,
    ] = await Promise.all([
      this.listPlatformAppViews(),
      this.listPlatformProjects({ status: "all", limit: 100 }),
      this.listAccessiblePlatformConversations({ limit: 100 }),
      this.listPlatformTasks({ owner: "all", limit: 100 }),
      this.platformTaskCounts(),
      this.listPlatformContent({ limit: 50 }),
      this.listPlatformContentCounts({}),
      this.getPlatformTaskOrder({}),
      this.listCollaborators({ status: "active", limit: 100 }).catch(
        () => undefined,
      ),
      canReadDefaultConcurrently
        ? readScopedStartup(defaultScope)
        : Promise.resolve(undefined),
    ]);

    const isAuthorizedScope = (scope: {
      projectId: string;
      conversationId: string;
    }) =>
      projects.some((project) => project.id === scope.projectId) &&
      conversations.some(
        (conversation) =>
          conversation.id === scope.conversationId &&
          conversation.projectId === scope.projectId,
      );

    let resolvedScope: { projectId: string; conversationId: string } | null =
      null;
    let scopedStartup = concurrentScoped;
    if (canReadDefaultConcurrently) {
      if (isAuthorizedScope(defaultScope)) {
        resolvedScope = defaultScope;
      } else {
        scopedStartup = undefined;
      }
    } else if (scopeHint && isAuthorizedScope(scopeHint)) {
      resolvedScope = scopeHint;
      if (this.options.runtime) scopedStartup = await readScopedStartup(scopeHint);
    } else if (isAuthorizedScope(defaultScope)) {
      resolvedScope = defaultScope;
      if (this.options.runtime)
        scopedStartup = await readScopedStartup(defaultScope);
    }

    this.active();
    const [after, headAfter] = await Promise.all([
      this.work((service, actor) => service.conversationNavigation(actor)),
      resolvedScope && scopedStartup?.history && this.options.runtime
        ? this.options.runtime
            .platformConversationHead(resolvedScope, this.access)
            .catch(() => undefined)
        : Promise.resolve(undefined),
    ]);
    if (
      after.catalogVersion !== navigation.catalogVersion ||
      after.revisions.projects !== navigation.revisions.projects ||
      after.revisions.conversations !== navigation.revisions.conversations ||
      after.revisions.tasks !== navigation.revisions.tasks ||
      after.revisions.access !== navigation.revisions.access
    ) {
      return boot;
    }
    const historyConsistent = Boolean(
      resolvedScope &&
        after.projectIds.includes(resolvedScope.projectId) &&
        scopedStartup?.history &&
        scopedStartup.headBefore &&
        headAfter &&
        scopedStartup.headBefore.sessionId === headAfter.sessionId &&
        scopedStartup.headBefore.latestSequence === headAfter.latestSequence,
    );
    const historyVersion =
      historyConsistent && resolvedScope && headAfter && this.options.runtime
        ? headAfter.latestSequence === null
          ? undefined
          : createHash("sha256")
              .update(
                JSON.stringify([
                  this.options.runtime.platformNavigationSnapshot(
                    this.access,
                    after.projectIds,
                    headAfter,
                  ).historyVersion,
                  headAfter,
                ]),
              )
              .digest("hex")
        : undefined;
    const hasScopedControls = Boolean(
      resolvedScope &&
        after.projectIds.includes(resolvedScope.projectId) &&
        (scopedStartup?.sessionPermissions || scopedStartup?.sessionEvaluation),
    );
    return {
      ...boot,
      startup: {
        personal,
        appViews,
        navigation,
        projects,
        conversations,
        tasks,
        taskCounts,
        headContents,
        contentCounts,
        taskOrder,
        uiPackages,
        ...(collaborators !== undefined ? { collaborators } : {}),
        ...(cognitiveApps !== undefined ? { cognitiveApps } : {}),
        ...(models !== undefined ? { models } : {}),
        ...(profile !== undefined ? { profile } : {}),
        ...(notifications !== undefined ? { notifications } : {}),
        ...(historyConsistent && resolvedScope && scopedStartup?.history
          ? {
              historyScope: resolvedScope,
              history: scopedStartup.history,
              ...(historyVersion !== undefined ? { historyVersion } : {}),
              verified: true,
            }
          : hasScopedControls && resolvedScope
            ? { historyScope: resolvedScope }
            : {}),
        ...(resolvedScope &&
        after.projectIds.includes(resolvedScope.projectId) &&
        scopedStartup?.sessionPermissions
          ? { sessionPermissions: scopedStartup.sessionPermissions }
          : {}),
        ...(resolvedScope &&
        after.projectIds.includes(resolvedScope.projectId) &&
        scopedStartup?.sessionEvaluation
          ? { sessionEvaluation: scopedStartup.sessionEvaluation }
          : {}),
      },
    };
  }
  private webSearchDomain() {
    this.active();
    const domain = this.options.webSearch;
    if (!domain)
      throw new ApplicationUnavailable("此中心不提供网页搜索设置。");
    return domain;
  }
  readWebSearchSettings() {
    const domain = this.webSearchDomain();
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => domain.service.read(actor),
    );
  }
  monitorRead(raw: unknown, signal?: AbortSignal) {
    return this.runtime().readMonitorSnapshot(
      raw,
      this.access,
      () => this.active(),
      signal,
    );
  }
  monitorControl(raw: unknown, signal?: AbortSignal) {
    return this.runtime().controlMonitorTarget(
      raw,
      this.access,
      () => this.active(),
      signal,
    );
  }
  observeMonitorEvents(
    scope: MonitorEventsScope,
    emit: (event: MonitorLiveEvent) => void,
    close: () => void,
    signal: AbortSignal,
  ) {
    return this.runtime().observeMonitorEvents(
      scope,
      this.access,
      () => this.active(),
      emit,
      close,
      signal,
    );
  }
  cognitionRead(raw: unknown, signal?: AbortSignal) {
    return this.runtime().readCognitionGraph(
      raw,
      this.access,
      () => this.active(),
      signal,
    );
  }
  cognitionFrame(raw: unknown, signal?: AbortSignal) {
    return this.runtime().readCognitionFrame(
      raw,
      this.access,
      () => this.active(),
      signal,
    );
  }
  cognitionSearch(raw: unknown, signal?: AbortSignal) {
    return this.runtime().searchCognitionRecall(
      raw,
      this.access,
      () => this.active(),
      signal,
    );
  }
  cognitionMutate(raw: unknown, signal?: AbortSignal) {
    return this.runtime().mutateCognitionFrame(
      raw,
      this.access,
      () => this.active(),
      signal,
    );
  }
  async updateWebSearchSettings(raw: unknown) {
    const domain = this.webSearchDomain();
    // Normalize credential-ingress failures so DB/provider diagnostics never
    // include a submitted secret or a sealed database parameter.
    try {
      return await domain.authority.withSession(
        this.access,
        () => this.active(),
        (actor) => domain.service.control(actor, raw, () => this.active()),
      );
    } catch (error) {
      if (
        error instanceof DomainError ||
        error instanceof PlatformStorageError ||
        error instanceof ZodError
      )
        throw error;
      throw new ApplicationUnavailable(
        "网页搜索设置保存未确认。可重试原操作；如果持续失败，请检查中心存储及凭据配置。",
      );
    }
  }
  private profileDomain() {
    this.active();
    const domain = this.options.profiles;
    if (!domain) throw new ApplicationUnavailable("Profile 服务暂不可用。");
    return domain;
  }
  readProfile() {
    const domain = this.profileDomain();
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => domain.service.read(actor, () => this.active()),
    );
  }
  updateProfile(raw: unknown) {
    const domain = this.profileDomain();
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => domain.service.update(actor, raw, () => this.active()),
    );
  }
  setProfileAvatar(raw: unknown) {
    const domain = this.profileDomain();
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new DomainError("invalid", "头像参数无效。");
    const { data, ...metadata } = raw as Record<string, unknown>;
    const request = profileAvatarCommandSchema.parse(metadata);
    if (!(data instanceof Uint8Array) && !(data instanceof ArrayBuffer))
      throw new DomainError("invalid", "请上传头像文件。");
    if (!domain.service.avatars)
      throw new ApplicationUnavailable("当前部署尚未配置头像存储。");
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) =>
        domain.service.avatars!.set(
          actor,
          request,
          data instanceof Uint8Array ? data : new Uint8Array(data),
        ),
    );
  }
  clearProfileAvatar(raw: unknown) {
    const domain = this.profileDomain();
    if (!domain.service.avatars)
      throw new ApplicationUnavailable("当前部署尚未配置头像存储。");
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => domain.service.avatars!.clear(actor, raw),
    );
  }
  readProfileAvatar(raw: unknown) {
    const domain = this.profileDomain();
    if (!domain.service.avatars)
      throw new ApplicationUnavailable("当前部署尚未配置头像存储。");
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => domain.service.avatars!.read(actor, raw),
    );
  }
  readProfileAvatarConditional(
    raw: unknown,
    ifNoneMatch?: string | string[],
  ) {
    const domain = this.profileDomain();
    if (!domain.service.avatars)
      throw new ApplicationUnavailable("当前部署尚未配置头像存储。");
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => domain.service.avatars!.readConditional(actor, raw, ifNoneMatch),
    );
  }
  /** Runtime-owned conversation status for the unchanged exchange chrome.
   * Project and application data are not read from the old workspace here. */
  platformRuntimeSnapshot() {
    this.active();
    return this.options.runtime?.platformStatus() ?? disconnectedRuntime;
  }
  async platformRuntimeNavigation(raw?: unknown) {
    const request = runtimeNavigationRequestSchema.parse(raw ?? {});
    const scope =
      request.projectId && request.conversationId
        ? {
            projectId: request.projectId,
            conversationId: request.conversationId,
          }
        : undefined;
    let projectIds: string[];
    let catalogVersion: number;
    let revisions: {
      projects: number;
      conversations: number;
      tasks: number;
      access: number;
    };
    let activityPage:
      Awaited<ReturnType<RuntimeBridge["refreshPlatformActivity"]>> | undefined;
    let head:
      | Awaited<ReturnType<RuntimeBridge["platformConversationHead"]>>
      | undefined;
    const readHead = () =>
      this.options.runtime!.platformConversationHead(scope!, this.access).catch(
        (error) => {
          if (
            error instanceof DomainError &&
            ["forbidden", "not_found"].includes(error.code)
          ) {
            return undefined;
          }
          throw error;
        },
      );
    if (
      !request.refreshActivity &&
      !request.loadMoreApprovals &&
      scope &&
      this.options.runtime
    ) {
      [{ projectIds, catalogVersion, revisions }, head] = await Promise.all([
        this.work((service, actor) => service.conversationNavigation(actor)),
        readHead(),
      ]);
      if (!projectIds.includes(scope.projectId)) head = undefined;
    } else {
      ({ projectIds, catalogVersion, revisions } = await this.work(
        (service, actor) => service.conversationNavigation(actor),
      ));
      if (
        (request.refreshActivity || request.loadMoreApprovals) &&
        this.options.runtime
      ) {
        if (request.loadMoreApprovals)
          await this.options.runtime.loadMorePlatformApprovals();
        if (request.refreshActivity)
          activityPage = await this.options.runtime.refreshPlatformActivity(
            this.access,
            projectIds,
            request.activityCursor,
          );
        // A read may finish after membership/identity changes. Re-read the
        // current Human's project grant before publishing the new inventory.
        ({ projectIds, catalogVersion, revisions } = await this.work(
          (service, actor) => service.conversationNavigation(actor),
        ));
      }
      if (scope && projectIds.includes(scope.projectId) && this.options.runtime) {
        head = await readHead();
      }
    }
    // Read the connection projection after the Runtime head. A Runtime-only
    // transport failure must appear in this response without declaring the
    // independently authorized Platform catalog inaccessible.
    const value = this.options.runtime?.platformNavigationSnapshot(
      this.access,
      projectIds,
      head,
    ) ?? {
      runtime: disconnectedRuntime,
      activityByProject: {} as Record<string, string>,
      historyVersion: undefined as string | undefined,
    };
    if (head)
      value.historyVersion =
        head.latestSequence === null
          ? undefined
          : createHash("sha256")
              .update(JSON.stringify([value.historyVersion, head]))
              .digest("hex");
    this.active();
    return {
      ...value,
      catalogVersion,
      revisions,
      ...(activityPage ? { activityPage } : {}),
    };
  }
  async connectionDetails(signal: AbortSignal) {
    this.active();
    const details = this.options.runtime
      ? await this.options.runtime.inspectConnection(signal)
      : { ...unconfiguredConnection };
    this.active();
    const owner =
      !this.options.identity &&
      this.access.principalId === localAccess.principalId &&
      this.access.actantId === localAccess.actantId;
    return {
      ...details,
      ...(owner ? this.options.connectionSetup?.details() : {}),
    };
  }
  async configureConnection(raw: unknown, signal: AbortSignal) {
    this.active();
    if (
      this.options.identity ||
      this.access.principalId !== localAccess.principalId ||
      this.access.actantId !== localAccess.actantId ||
      !this.options.connectionSetup
    )
      throw new DomainError(
        "forbidden",
        "只有本机工作区的本人可以设置连接；远端或多人工作空间请联系管理员。",
      );
    return this.options.connectionSetup.configure(
      raw,
      () => this.active(),
      signal,
    );
  }
  async modelSettings(raw: unknown, signal: AbortSignal, write = false) {
    this.active();
    if (!this.canManageModelSettings())
      throw new DomainError(
        "forbidden",
        "请在本机 Morphz 中管理模型；远端或多人工作空间请联系管理员。",
      );
    const settings = this.runtime().modelSettings;
    return write
      ? settings.apply(raw, signal, () => this.active())
      : settings.read(signal, () => this.active());
  }
  private requireKeychainAccess() {
    this.active();
    if (!this.canManageKeychain()) {
      throw new DomainError(
        "forbidden",
        "仅工作空间所有者可管理钥匙串。",
      );
    }
    return this.runtime().keychain;
  }
  async keychainRead(raw: unknown, signal: AbortSignal) {
    return this.requireKeychainAccess().read(raw, signal, () => this.active());
  }
  async keychainScopeOptions(raw: unknown, signal: AbortSignal) {
    return this.requireKeychainAccess().scopeOptions(raw, signal, () => this.active());
  }
  async keychainInspect(raw: unknown, signal: AbortSignal) {
    return this.requireKeychainAccess().inspect(raw, signal, () => this.active());
  }
  async keychainPut(raw: unknown, signal: AbortSignal) {
    return this.requireKeychainAccess().put(raw, signal, () => this.active());
  }
  async keychainImport(raw: unknown, signal: AbortSignal) {
    return this.requireKeychainAccess().importSecret(raw, signal, () => this.active());
  }
  async keychainDelete(raw: unknown, signal: AbortSignal) {
    return this.requireKeychainAccess().deleteSecret(raw, signal, () => this.active());
  }
  async keychainFulfillSecretRequest(raw: unknown, signal: AbortSignal) {
    const keychain = this.requireKeychainAccess();
    const input = keychainFulfillSecretRequestInputSchema.parse(raw);
    const check = await this.executionApproval({
      scope: input.scope,
      approvalId: input.approvalId,
    });
    if (check.status !== "pending" || !check.approval) {
      throw new DomainError("conflict", "该密钥输入请求已处理或已过期，请刷新后核对。");
    }
    const approval = check.approval;
    if (approval.fingerprint !== input.fingerprint) {
      throw new DomainError("conflict", "该密钥输入请求内容已变化，请重新查看后再确认。");
    }
    if (!isSecretInputApproval(approval)) {
      throw new DomainError("invalid", "该审批请求不是受信任的密钥输入请求。");
    }
    const expectedAlias = secretInputAlias(approval);
    if (!expectedAlias || expectedAlias !== input.name) {
      throw new DomainError("forbidden", "提交的密钥别名与智能体请求的别名不一致。");
    }

    let secret;
    if (input.mode === "provide") {
      const scopeKind = input.scopeKind!;
      let scopeId: string | undefined;
      if (scopeKind === "runtime") {
        scopeId = undefined;
      } else if (scopeKind === "session") {
        scopeId = input.scopeId ?? approval.request.session_id;
      } else if (scopeKind === "context") {
        scopeId = input.scopeId ?? approval.request.context_id;
      } else if (scopeKind === "execution_target") {
        scopeId = input.scopeId ?? approval.request.secret_request?.target_id;
        if (!scopeId) {
          throw new DomainError("invalid", "请选择要绑定的执行节点。");
        }
      } else if (scopeKind === "objective") {
        scopeId = input.scopeId;
        if (!scopeId) {
          throw new DomainError("invalid", "请选择要绑定的目标。");
        }
      }
      secret = await keychain.put(
        {
          name: input.name,
          value: input.value!,
          scopeKind,
          ...(scopeId !== undefined ? { scopeId } : {}),
          ...(input.valueBackend !== undefined
            ? { valueBackend: input.valueBackend }
            : {}),
        },
        signal,
        () => this.active(),
      );
    } else {
      const inspected = await keychain.inspect(
        { name: input.name },
        signal,
        () => this.active(),
      );
      if (!inspected.exists || !inspected.secret) {
        throw new DomainError("invalid", "钥匙串中未找到该密钥，请先输入密钥值。");
      }
      const existing = inspected.secret;
      const scopeMatches =
        existing.scope_kind === "runtime" ||
        (existing.scope_kind === "context" &&
          existing.scope_id === approval.request.context_id) ||
        (existing.scope_kind === "session" &&
          existing.scope_id === approval.request.session_id) ||
        (existing.scope_kind === "execution_target" &&
          !!approval.request.secret_request?.target_id &&
          existing.scope_id === approval.request.secret_request.target_id);
      if (!scopeMatches) {
        throw new DomainError(
          "invalid",
          "钥匙串中已有同名密钥，但其作用域未覆盖当前会话或项目；请改选「输入新值并覆盖保存」并选择合适范围。",
        );
      }
      secret = existing;
    }

    await this.executionControl({
      scope: input.scope,
      action: {
        type: "allow-once",
        approvalId: input.approvalId,
        fingerprint: input.fingerprint,
      },
    });
    return keychainFulfillSecretRequestResponseSchema.parse({
      status: "fulfilled",
      approvalId: input.approvalId,
      secret,
    });
  }
  async listBookmarks(raw: unknown) {
    this.active();
    const domain = this.options.bookmarkDomain;
    if (!domain)
      throw new ApplicationUnavailable("浏览器收藏尚未接入独立存储。");
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => domain.service.list(actor, raw),
    );
  }
  async commandBookmark(raw: unknown) {
    this.active();
    const domain = this.options.bookmarkDomain;
    if (!domain)
      throw new ApplicationUnavailable("浏览器收藏尚未接入独立存储。");
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => domain.service.command(actor, raw),
    );
  }
  private async work<T>(
    operation: (
      service: PlatformWorkService,
      actor: PlatformActor,
    ) => Promise<T>,
  ) {
    this.active();
    const domain = this.options.platformWork;
    if (!domain)
      throw new ApplicationUnavailable(
        "项目、事项和内容目录尚未接入 Platform。",
      );
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => operation(domain.service, actor),
      this.authContext?.collaborator,
    );
  }
  whoami(): WhoamiView {
    this.active();
    const collab = this.authContext?.collaborator;
    if (collab) {
      return whoamiViewSchema.parse({
        authMode: this.authContext?.authMode ?? "bearer",
        actorType: "collaborator",
        tenantId: collab.tenantId,
        ownerPrincipalId: collab.ownerPrincipalId,
        principalId: collab.principalId,
        actantId: collab.actantId,
        actantKind: collab.kind,
        name: collab.name,
        role: collab.role,
        scopes: this.authContext?.scopes ?? collab.scopes,
        conversationId: collab.conversationId,
        projectAccess: collab.projectAccess,
        projectIds: collab.projectIds,
        unfiledTaskAccess: collab.unfiledTaskAccess,
        unfiledDocAccess: collab.unfiledDocAccess,
        contextSharing: collab.contextSharing,
        tokenId: this.authContext?.tokenId ?? null,
        tokenPrefix: this.authContext?.tokenPrefix ?? null,
      });
    }
    const tenantId =
      this.options.platformWork?.authority.tenantId ?? this.store.identity();
    return whoamiViewSchema.parse({
      authMode: this.authContext?.authMode ?? "session",
      actorType: "owner",
      tenantId,
      ownerPrincipalId: this.access.principalId,
      principalId: this.access.principalId,
      actantId: this.access.actantId,
      actantKind: "human",
      name: this.options.identity?.displayName(this.access) ?? "我",
      role: null,
      scopes: this.authContext?.scopes ?? [...defaultOwnerTokenScopes],
      conversationId: null,
      projectAccess: "all",
      projectIds: [],
      unfiledTaskAccess: "all",
      unfiledDocAccess: "write",
      contextSharing: null,
      tokenId: this.authContext?.tokenId ?? null,
      tokenPrefix: this.authContext?.tokenPrefix ?? null,
    });
  }
  listCollaborators(raw: unknown = {}) {
    return this.work((service, actor) => service.listCollaborators(actor, raw));
  }
  getCollaborator(collaboratorId: string) {
    return this.work((service, actor) =>
      service.getCollaborator(actor, collaboratorId),
    );
  }
  createCollaborator(raw: unknown) {
    return this.work((service, actor) =>
      service.createCollaborator(actor, raw),
    );
  }
  updateCollaborator(collaboratorId: string, raw: unknown) {
    return this.work((service, actor) =>
      service.updateCollaborator(actor, collaboratorId, raw),
    );
  }
  revokeCollaborator(collaboratorId: string) {
    return this.work((service, actor) =>
      service.revokeCollaborator(actor, collaboratorId),
    );
  }
  listCollaboratorInvocations(raw: unknown = {}) {
    return this.work((service, actor) =>
      service.listCollaboratorInvocations(actor, raw),
    );
  }
  cancelCollaboratorInvocation(invocationId: string) {
    return this.work((_service, actor) => {
      if (!this.options.collaboratorInvoker)
        throw new DomainError("invalid", "当前宿主尚未启用协作者主动调用。");
      return this.options.collaboratorInvoker.cancelInvocation(
        actor,
        invocationId,
      );
    });
  }
  invokeCollaborator(raw: unknown) {
    if (this.authContext?.collaborator)
      throw new DomainError("forbidden", "外部协作者无权发起直接调用。");
    const parsed = collaboratorDirectInvokeInputSchema.parse(raw);
    const allowedRoots = (
      this.options.localFiles?.allDirectoriesForPrincipal(this.access) ?? []
    ).map((g) => g.root);
    return this.work((_service, actor) => {
      if (!this.options.collaboratorInvoker)
        throw new DomainError("invalid", "当前宿主尚未启用协作者主动调用。");
      return this.options.collaboratorInvoker.startDirectInvocation(actor, {
        collaboratorId: parsed.collaboratorId,
        conversationId: parsed.conversationId,
        prompt: parsed.prompt,
        workingDirectory: parsed.workingDirectory,
        permissionMode: parsed.permissionMode,
        resumeSessionId: parsed.resumeSessionId,
        allowedRoots,
      });
    });
  }
  getCollaboratorBridgeStatus(collaboratorId: string) {
    if (this.authContext?.collaborator)
      throw new DomainError("forbidden", "外部协作者无权查看宿主桥接状态。");
    const id = identifier.parse(collaboratorId);
    return this.work(async (service, actor) => {
      if (!this.options.collaboratorInvoker) {
        const collaborator = await service.getCollaborator(actor, id);
        return {
          driver: collaborator.outboundDriver,
          supported: false,
          connected: false,
          mode: "unsupported" as const,
          lastHeartbeatAt: null,
        };
      }
      return this.options.collaboratorInvoker.getBridgeStatusForCollaborator(
        actor,
        id,
      );
    });
  }
  listCollaboratorSessions(collaboratorId: string, raw: unknown = {}) {
    if (this.authContext?.collaborator)
      throw new DomainError("forbidden", "外部协作者无权查看已有会话列表。");
    const id = identifier.parse(collaboratorId);
    const parsed = z
      .object({
        cwd: z.string().trim().min(1).max(1000).optional(),
        limit: z.number().int().min(1).max(40).optional(),
      })
      .strict()
      .parse(raw ?? {});
    return this.work(async (_service, actor) => {
      if (!this.options.collaboratorInvoker) return [];
      return this.options.collaboratorInvoker.listExternalSessions(
        actor,
        id,
        parsed,
      );
    });
  }
  reportCollaboratorBridgeSessions(
    raw: unknown = {},
    meta: { instanceId?: string; startedAtMs?: number } = {},
  ) {
    const parsed = collaboratorBridgeSessionsInputSchema.parse(raw ?? {});
    const parsedMeta = z
      .object({
        instanceId: z.string().trim().min(1).max(128).optional(),
        startedAtMs: z.number().int().positive().optional(),
      })
      .strict()
      .parse(meta ?? {});
    return this.work((_service, actor) => {
      if (!this.options.collaboratorInvoker)
        throw new DomainError("invalid", "当前宿主尚未启用协作者桌面桥接。");
      return this.options.collaboratorInvoker.reportBridgeSessions(
        actor,
        parsed,
        parsedMeta,
      );
    });
  }
  pollCollaboratorBridgeResult(raw: unknown = {}) {
    const parsed = z
      .object({
        driver: collaboratorOutboundDriverSchema.optional(),
        waitSeconds: z.number().int().min(0).max(30).optional(),
        instanceId: z.string().trim().min(1).max(128).optional(),
        startedAtMs: z.number().int().positive().optional(),
      })
      .strict()
      .parse(raw ?? {});
    return this.work((_service, actor) => {
      if (!this.options.collaboratorInvoker)
        throw new DomainError("invalid", "当前宿主尚未启用协作者桌面桥接。");
      return this.options.collaboratorInvoker.pollBridgeResult(actor, parsed);
    });
  }
  pollCollaboratorBridge(raw: unknown = {}) {
    const parsed = z
      .object({
        driver: collaboratorOutboundDriverSchema.optional(),
        waitSeconds: z.number().int().min(0).max(30).optional(),
        instanceId: z.string().trim().min(1).max(128).optional(),
        startedAtMs: z.number().int().positive().optional(),
      })
      .strict()
      .parse(raw ?? {});
    return this.work((_service, actor) => {
      if (!this.options.collaboratorInvoker)
        throw new DomainError("invalid", "当前宿主尚未启用协作者桌面桥接。");
      return this.options.collaboratorInvoker.pollBridge(actor, parsed);
    });
  }
  reportCollaboratorBridgeInvocation(invocationId: string, raw: unknown) {
    const id = identifier.parse(invocationId);
    const parsed = collaboratorBridgeReportInputSchema.parse(raw);
    return this.work((_service, actor) => {
      if (!this.options.collaboratorInvoker)
        throw new DomainError("invalid", "当前宿主尚未启用协作者桌面桥接。");
      return this.options.collaboratorInvoker.reportBridgeInvocation(
        actor,
        id,
        parsed,
      );
    });
  }
  listApiTokens(raw: unknown = {}) {
    return this.work((service, actor) => service.listApiTokens(actor, raw));
  }
  createApiToken(raw: unknown) {
    return this.work((service, actor) => service.createApiToken(actor, raw));
  }
  revokeApiToken(tokenId: string) {
    return this.work((service, actor) => service.revokeApiToken(actor, tokenId));
  }
  deliverPlatformTask(raw: unknown) {
    return this.work((service, actor) => service.deliverTask(actor, raw));
  }
  async ensurePlatformSpaces() {
    const spaces = await this.work((service, actor) =>
      service.ensurePersonalSpaces(actor),
    );
    const ensureBundled = this.options.cognitiveApps?.ensureBundledForActor;
    if (
      ensureBundled &&
      !this.authContext?.collaborator &&
      this.authContext?.authMode !== "bearer" &&
      !this.access.principalId.startsWith("collab_") &&
      !this.access.principalId.startsWith("shmem_")
    ) {
      try {
        await this.options.cognitiveApps!.authority.withSession(
          this.access,
          () => this.active(),
          (actor) => ensureBundled(actor, this.access.principalId),
        );
      } catch (error) {
        console.warn(
          "[bundled-cognitive-apps] Deferred provisioning failed:",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    return spaces;
  }
  async listPlatformProjects(raw: unknown) {
    const projects = await this.work((service, actor) =>
      service.listProjects(actor, raw),
    );
    this.options.runtime?.syncProjectContextModes(
      projects.map((item) => [item.id, item.contextMode ?? "shared"] as const),
    );
    return projects;
  }
  async getPlatformProject(raw: unknown) {
    const project = await this.work((service, actor) =>
      service.getProject(actor, raw),
    );
    this.options.runtime?.setProjectContextMode(
      project.id,
      project.contextMode ?? "shared",
    );
    return project;
  }
  getPlatformProjectUnderstanding(raw: unknown) {
    return this.work((service, actor) =>
      service.getProjectUnderstanding(actor, raw),
    );
  }
  async createPlatformProject(raw: unknown) {
    const id = await this.work((service, actor) =>
      service.createProject(actor, raw),
    );
    const parsed =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as { contextMode?: unknown })
        : {};
    if (parsed.contextMode === "isolated")
      this.options.runtime?.setProjectContextMode(id, "isolated");
    return id;
  }
  listPlatformAppViews() {
    return this.work((service, actor) => service.listAppViews(actor));
  }
  launchPlatformAppView(raw: unknown) {
    return this.work((service, actor) => service.launchAppView(actor, raw));
  }
  savePlatformAppView(raw: unknown) {
    return this.work((service, actor) => service.saveAppView(actor, raw));
  }
  closePlatformAppView(raw: unknown) {
    return this.work((service, actor) => service.closeAppView(actor, raw));
  }
  renamePlatformProject(raw: unknown) {
    return this.work((service, actor) => service.renameProject(actor, raw));
  }
  async updatePlatformProject(raw: unknown) {
    const project = await this.work((service, actor) =>
      service.updateProject(actor, raw),
    );
    this.options.runtime?.setProjectContextMode(
      project.id,
      project.contextMode ?? "shared",
    );
    return project;
  }
  async getPlatformProjectOverview(raw: unknown) {
    const overview = await this.work((service, actor) =>
      service.getProjectOverview(actor, raw),
    );
    this.options.runtime?.setProjectContextMode(
      overview.project.id,
      overview.project.contextMode ?? "shared",
    );
    return overview;
  }
  listPlatformProjectAppLinks(raw: unknown) {
    return this.work((service, actor) =>
      service.listProjectAppLinks(actor, raw),
    );
  }
  upsertPlatformProjectAppLink(raw: unknown) {
    return this.work((service, actor) =>
      service.upsertProjectAppLink(actor, raw),
    );
  }
  removePlatformProjectAppLink(raw: unknown) {
    return this.work((service, actor) =>
      service.removeProjectAppLink(actor, raw),
    );
  }
  changePlatformProjectState(raw: unknown) {
    return this.work((service, actor) =>
      service.changeProjectState(actor, raw),
    );
  }
  listPlatformConversations(raw: unknown) {
    return this.work((service, actor) => service.listConversations(actor, raw));
  }
  listAccessiblePlatformConversations(raw: unknown) {
    return this.work((service, actor) =>
      service.listAccessibleConversations(actor, raw),
    );
  }
  updatePlatformConversation(raw: unknown) {
    return this.work((service, actor) =>
      service.updateConversation(actor, raw),
    );
  }
  listPlatformTasks(raw: unknown) {
    return this.work((service, actor) => service.listTasks(actor, raw));
  }
  platformTaskCounts() {
    return this.work((service, actor) => service.taskCounts(actor));
  }
  platformTaskHead(raw: unknown) {
    return this.work((service, actor) => service.taskHead(actor, raw));
  }
  createPlatformTask(raw: unknown) {
    return this.work((service, actor) => service.createTask(actor, raw));
  }
  getPlatformTaskVersion(raw: unknown) {
    return this.work((service, actor) => service.taskVersion(actor, raw));
  }
  listPlatformTaskVersions(raw: unknown) {
    return this.work((service, actor) => service.listTaskVersions(actor, raw));
  }
  revisePlatformTask(raw: unknown) {
    const reader = this.options.platformTaskRuns?.runtimeStatus;
    return this.work((service, actor) =>
      service.reviseTask(
        actor,
        raw,
        reader ? (runtime) => reader.inspect(runtime, this.access) : undefined,
      ),
    );
  }
  private isRuntimeConnected() {
    const runtime = this.options.runtime;
    if (!runtime) return false;
    return typeof runtime.platformStatus === "function"
      ? runtime.platformStatus().connected
      : Boolean((runtime as { isConnected?: boolean }).isConnected);
  }
  private async prepareTaskWakeupRuntime(
    service: PlatformWorkService,
    actor: PlatformActor,
    task: {
      id: string;
      projectId: string | null;
      headVersion: { runRequested: number };
    },
    inspectPriorRun: boolean,
  ) {
    const runtime = this.options.runtime;
    if (!runtime || !this.isRuntimeConnected() || !task.projectId) {
      return { wakeupSessionId: undefined, priorRuntime: undefined };
    }
    let priorRuntime;
    if (
      inspectPriorRun &&
      task.headVersion.runRequested > 0 &&
      !(await service.taskRunWasWithdrawn(
        actor,
        task.id,
        task.headVersion.runRequested,
      ))
    ) {
      const statusReader = this.options.platformTaskRuns?.runtimeStatus;
      if (!statusReader)
        throw new ApplicationUnavailable(
          "无法核对上一轮执行状态，未提交新执行。",
        );
      const previous = await service.taskRunRuntimeRef(actor, {
        taskId: task.id,
        runNumber: task.headVersion.runRequested,
      });
      priorRuntime = await statusReader.inspect(previous, this.access);
    }
    const wakeupSessionId = await runtime.preparePlatformTaskSession(
      task.projectId,
    );
    return { wakeupSessionId, priorRuntime };
  }
  respondPlatformTask(raw: unknown) {
    const request = z
      .object({
        commandId: identifier,
        taskId: identifier,
        expectedRevision: z.number().int().positive(),
        body: z.string(),
        mode: z.enum(["complete", "decline_redirect"]).optional(),
      })
      .strict()
      .parse(raw);
    return this.work(async (service, actor) => {
      let wakeupSessionId: string | undefined;
      let priorRuntime;
      if (this.isRuntimeConnected()) {
        const task = await service.taskHead(actor, { taskId: request.taskId });
        if (request.mode === "decline_redirect") {
          const prepared = await this.prepareTaskWakeupRuntime(
            service,
            actor,
            task,
            true,
          );
          wakeupSessionId = prepared.wakeupSessionId;
          priorRuntime = prepared.priorRuntime;
        } else if (
          task.createdByActantId !== this.access.actantId &&
          task.projectId
        ) {
          try {
            wakeupSessionId = await this.options.runtime!.preparePlatformTaskSession(
              task.projectId,
            );
          } catch {
            // Optional agent wakeup failure must not block human completion.
          }
        }
      }
      return service.respondTask(
        actor,
        {
          ...request,
          ...(wakeupSessionId ? { wakeupSessionId } : {}),
        },
        priorRuntime,
      );
    });
  }
  commentPlatformTask(raw: unknown) {
    const request = z
      .object({
        commandId: identifier,
        taskId: identifier,
        body: z.string(),
      })
      .strict()
      .parse(raw);
    return this.work(async (service, actor) => {
      let wakeupSessionId: string | undefined;
      let priorRuntime;
      if (this.isRuntimeConnected()) {
        const task = await service.taskHead(actor, { taskId: request.taskId });
        if (
          task.assigneeId !== null &&
          task.assigneeId !== this.access.actantId &&
          !["completed", "cancelled"].includes(task.execution) &&
          task.projectId
        ) {
          try {
            const prepared = await this.prepareTaskWakeupRuntime(
              service,
              actor,
              task,
              true,
            );
            const prior = prepared.priorRuntime;
            const priorSettled =
              !prior ||
              (["completed", "failed", "cancelled"].includes(
                prior.thread.lifecycle,
              ) &&
                (["completed", "cancelled"].includes(prior.schedule.status) ||
                  (prior.schedule.status === "dispatched" &&
                    prior.schedule.intervalSeconds === null)));
            if (priorSettled) {
              wakeupSessionId = prepared.wakeupSessionId;
              priorRuntime = prepared.priorRuntime;
            }
          } catch {
            // Optional agent wakeup failure must not block saving the comment.
          }
        }
      }
      return service.commentTask(
        actor,
        {
          ...request,
          ...(wakeupSessionId ? { wakeupSessionId } : {}),
        },
        priorRuntime,
      );
    });
  }
  reviewPlatformTask(raw: unknown) {
    const request = z
      .object({
        commandId: identifier,
        taskId: identifier,
        expectedRevision: z.number().int().positive(),
        action: z.enum(["accept", "request_changes"]),
        body: z.string().optional(),
      })
      .strict()
      .parse(raw);
    return this.work(async (service, actor) => {
      let wakeupSessionId: string | undefined;
      let priorRuntime;
      if (request.action === "request_changes" && this.isRuntimeConnected()) {
        const task = await service.taskHead(actor, { taskId: request.taskId });
        const prepared = await this.prepareTaskWakeupRuntime(
          service,
          actor,
          task,
          true,
        );
        wakeupSessionId = prepared.wakeupSessionId;
        priorRuntime = prepared.priorRuntime;
      }
      return service.reviewTask(
        actor,
        {
          ...request,
          ...(wakeupSessionId ? { wakeupSessionId } : {}),
        },
        priorRuntime,
      );
    });
  }
  listPlatformTaskResponses(raw: unknown) {
    return this.work((service, actor) => service.listTaskResponses(actor, raw));
  }
  async platformTaskRunTrace(raw: unknown) {
    const request = z
      .object({
        taskId: identifier,
        runNumber: z.number().int().positive().optional(),
        beforeSequence: z.number().int().nonnegative().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict()
      .parse(raw);
    const domain = this.options.platformTaskRuns;
    if (!domain)
      throw new ApplicationUnavailable("事项执行过程读取尚未接入存储。");
    const scope = await domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) =>
        domain.store.taskRunTraceScope(
          actor,
          request.taskId,
          request.runNumber,
        ),
    );
    const selected = scope.selected;
    if (!selected) {
      this.active();
      return taskRunTraceSchema.parse({
        taskId: request.taskId,
        runNumber: 0,
        threadId: "",
        title: null,
        runs: [],
        steps: [],
        nextBeforeSequence: null,
        truncated: false,
      });
    }
    const trace = this.isRuntimeConnected()
      ? await this.runtime().platformTaskRunTrace(
          scope.projectId,
          selected.runtime,
          this.access,
          {
            beforeSequence: request.beforeSequence,
            limit: request.limit,
            fallbackIntent: selected.request.intent,
            runRefs: scope.runs.map((link) => link.runtime),
          },
        )
      : {
          title: null,
          steps: [],
          nextBeforeSequence: null,
          truncated: false,
          lifecycles: {} as Record<
            string,
            "open" | "completed" | "failed" | "cancelled"
          >,
        };
    const runs = scope.runs.map((link) => {
      const liveLifecycle = trace.lifecycles[link.runtime.threadId];
      const threadStatus =
        liveLifecycle ??
        (link.observed.threadStatus === "completed" ||
        link.observed.threadStatus === "failed" ||
        link.observed.threadStatus === "cancelled"
          ? link.observed.threadStatus
          : null);
      let scheduleStatus = link.observed.scheduleStatus;
      if (
        scheduleStatus === "queued" &&
        link.request.intervalSeconds === null
      ) {
        if (threadStatus === "completed" || threadStatus === "failed") {
          scheduleStatus = "completed";
        } else if (threadStatus === "cancelled") {
          scheduleStatus = "cancelled";
        }
      }
      return {
        runNumber: link.runNumber,
        taskRevision: link.taskRevision,
        threadId: link.runtime.threadId,
        scheduleId: link.runtime.scheduleId,
        modelAlias: link.request.modelAlias,
        reasoningEffort: link.request.reasoningEffort,
        scheduleStatus,
        threadStatus,
        notBefore: link.request.notBefore,
        intentPreview: summarizeTaskRunIntent(link.request.intent).summary,
      };
    });
    await domain.authority.withSession(
      this.access,
      () => this.active(),
      async (actor) => {
        await domain.store.taskHead(actor, request.taskId);
      },
    );
    this.active();
    return taskRunTraceSchema.parse({
      taskId: request.taskId,
      runNumber: selected.runNumber,
      threadId: selected.runtime.threadId,
      title: trace.title,
      runs,
      steps: trace.steps,
      nextBeforeSequence: trace.nextBeforeSequence,
      truncated: trace.truncated,
    });
  }
  completePlatformTask(raw: unknown) {
    return this.work((service, actor) => service.completeTask(actor, raw));
  }
  requestPlatformTaskRun(raw: unknown) {
    const request = z
      .object({
        commandId: identifier,
        taskId: identifier,
        expectedRevision: z.number().int().positive(),
      })
      .strict()
      .parse(raw);
    const runtime = this.runtime();
    const statusReader = this.options.platformTaskRuns?.runtimeStatus;
    return this.work(async (service, actor) => {
      const task = await service.taskVersion(actor, {
        taskId: request.taskId,
        revision: request.expectedRevision,
      });
      if (!task.projectId)
        throw new PlatformStorageError(
          "invalid",
          "事项没有有效项目，不能执行。",
        );
      let priorRuntime;
      if (
        task.runRequested > 0 &&
        !(await service.taskRunWasWithdrawn(
          actor,
          task.taskId,
          task.runRequested,
        ))
      ) {
        if (!statusReader)
          throw new ApplicationUnavailable(
            "无法核对上一轮执行状态，未提交新执行。",
          );
        const previous = await service.taskRunRuntimeRef(actor, {
          taskId: request.taskId,
          runNumber: task.runRequested,
        });
        priorRuntime = await statusReader.inspect(previous, this.access);
      }
      if (task.modelId || task.reasoningEffort)
        await runtime.as(this.access, () =>
          runtime.validateInference(
            task.modelId ?? undefined,
            task.reasoningEffort ?? undefined,
          ),
        );
      const sessionId = await runtime.preparePlatformTaskSession(
        task.projectId,
      );
      const admission = await service.requestTaskRun(
        actor,
        {
          ...request,
          sessionId,
          intent: [task.title, task.description].filter(Boolean).join("\n\n"),
          modelAlias: task.modelId,
          reasoningEffort: task.reasoningEffort,
          notBefore: task.notBefore ?? task.createdAt,
          intervalSeconds: task.everySeconds,
        },
        priorRuntime,
      );
      this.active();
      return {
        taskId: admission.taskId,
        runNumber: admission.runNumber,
        eventId: admission.eventId,
      };
    });
  }
  getPlatformTaskOrder(raw: unknown) {
    return this.work((service, actor) => service.taskOrder(actor, raw));
  }
  reorderPlatformTask(raw: unknown) {
    return this.work((service, actor) => service.reorderTask(actor, raw));
  }
  reorderPlatformTaskSelection(raw: unknown) {
    return this.work((service, actor) =>
      service.reorderTaskSelection(actor, raw),
    );
  }
  listPlatformContent(raw: unknown) {
    return this.work((service, actor) => service.listContent(actor, raw));
  }
  async platformReferenceSource(raw: unknown) {
    const { kind, id, commandId, inputId } = sourceRequestSchema.parse(raw);
    if (this.authContext?.collaborator) return null;
    const runtime = this.runtime();
    if (kind === "schedule") {
      const match = await runtime.referenceScheduleInput(
        id,
        inputId,
        this.access,
      );
      this.active();
      return match;
    }
    const destination = () =>
      this.work((service, actor) =>
        service.creationInput(actor, { kind, id, commandId }),
      );
    const original = await destination();
    if (!original) return null;
    const origin = await runtime.referenceOrigin(original, this.access);
    this.active();
    if (!origin || (await destination()) !== original) return null;
    this.active();
    return { source: origin };
  }
  async platformMoreReferences(raw: unknown) {
    const { inputId, projectId, conversationId, after } =
      moreReferencesSchema.parse(raw);
    const locate = () =>
      this.runtime().platformMessageSource(
        { projectId, conversationId },
        this.access,
        inputId,
        inputId,
      );
    if (this.authContext?.collaborator || !(await locate()))
      throw new DomainError("forbidden", "原消息不可用。");
    const pages = await this.work((service, actor) =>
      service.objectReferences(actor, [inputId], after),
    );
    if (!(await locate())) throw new DomainError("forbidden", "原消息不可用。");
    this.active();
    return pages[inputId] ?? { items: [], next: null };
  }
  listPlatformContentDeliveries(raw: unknown) {
    return this.work((service, actor) => service.contentDeliveries(actor, raw));
  }
  listPlatformContentCounts(raw: unknown) {
    return this.work((service, actor) => service.contentCounts(actor, raw));
  }
  getPlatformContent(raw: unknown) {
    const { contentId, includeDeleted } = contentLookup.parse(raw);
    return this.work((service, actor) =>
      service.content(actor, contentId, includeDeleted ? { includeDeleted } : {}),
    );
  }
  resolvePlatformContent(raw: unknown) {
    return this.work((service, actor) => service.resolveContent(actor, raw));
  }
  movePlatformContent(raw: unknown) {
    return this.work((service, actor) => service.moveContent(actor, raw));
  }
  createPlatformProjectForContent(raw: unknown) {
    return this.work((service, actor) =>
      service.createProjectForContent(actor, raw),
    );
  }
  private async invokeCognitiveAppLifecycleHook(
    hook: "onArchive" | "onUnarchive" | "onDelete",
    entry: {
      appId: string;
      appObjectId: string;
      projectId: string;
      observedVersionRef?: string | null;
      archivedAt?: string | null;
    },
    parentCommandId?: string,
  ): Promise<void> {
    if (!entry.appId || entry.appId.startsWith("morphz.")) return;
    const domain = this.options.cognitiveApps;
    if (!domain) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      await domain.authority.withSession(
        this.access,
        () => this.active(),
        async (actor) => {
          const platform = this.options.platformWork?.service;
          if (!platform) return;
          const target = await this.options.platformDocuments?.platform.findActiveCognitiveAppLifecycleHook(
            actor,
            entry.appId,
            hook,
          );
          if (!target) return;
          const cmdId = `hook_${createHash("sha256")
            .update(`${hook}\0${entry.appId}\0${entry.appObjectId}\0${parentCommandId ?? Date.now()}`)
            .digest("hex")
            .slice(0, 32)}`;
          await domain.service.invoke(actor, {
            projectId: entry.projectId,
            appId: target.appId,
            version: target.version,
            connectionId: target.connectionId,
            expectedDefinitionHash: target.definitionHash,
            expectedGrantRevision: target.grantRevision,
            expectedConnectionRevision: target.connectionRevision,
            operationId: target.operationId,
            commandId: cmdId,
            parameters: {
              objectId: entry.appObjectId,
              ...(entry.observedVersionRef
                ? { versionRef: entry.observedVersionRef }
                : {}),
              ...(entry.archivedAt !== undefined
                ? { archivedAt: entry.archivedAt }
                : {}),
            },
            resources: [],
          });
        },
        this.authContext?.collaborator,
      );
    } catch {
      /* Lifecycle hooks are best-effort and must not block Platform library mutations. */
    } finally {
      clearTimeout(timer);
    }
  }
  async archivePlatformContent(raw: unknown) {
    const result = await this.work((service, actor) =>
      service.archiveContent(actor, raw),
    );
    const entry = await this.work((service, actor) =>
      service.content(actor, result.contentId),
    );
    if (entry.appId === "morphz.objects" && this.options.platformDocuments) {
      await this.options.platformDocuments.objects.setObjectArchived(
        this.options.platformDocuments.authority.tenantId,
        entry.appObjectId,
        result.archivedAt,
      );
    } else if (entry.appId === "morphz.reader" && this.options.platformReader) {
      await this.options.platformReader.service.setBookArchived(
        this.options.platformReader.authority.tenantId,
        entry.appObjectId,
        result.archivedAt,
      );
    } else if (!entry.appId.startsWith("morphz.")) {
      await this.invokeCognitiveAppLifecycleHook("onArchive", {
        appId: entry.appId,
        appObjectId: entry.appObjectId,
        projectId: entry.projectId,
        observedVersionRef: entry.observedVersionRef,
        archivedAt: result.archivedAt,
      });
    }
    this.active();
    return result;
  }
  async unarchivePlatformContent(raw: unknown) {
    const result = await this.work((service, actor) =>
      service.unarchiveContent(actor, raw),
    );
    const entry = await this.work((service, actor) =>
      service.content(actor, result.contentId),
    );
    if (entry.appId === "morphz.objects" && this.options.platformDocuments) {
      await this.options.platformDocuments.objects.setObjectArchived(
        this.options.platformDocuments.authority.tenantId,
        entry.appObjectId,
        null,
      );
    } else if (entry.appId === "morphz.reader" && this.options.platformReader) {
      await this.options.platformReader.service.setBookArchived(
        this.options.platformReader.authority.tenantId,
        entry.appObjectId,
        null,
      );
    } else if (!entry.appId.startsWith("morphz.")) {
      await this.invokeCognitiveAppLifecycleHook("onUnarchive", {
        appId: entry.appId,
        appObjectId: entry.appObjectId,
        projectId: entry.projectId,
        observedVersionRef: entry.observedVersionRef,
        archivedAt: null,
      });
    }
    this.active();
    return result;
  }
  pinPlatformContent(raw: unknown) {
    return this.work((service, actor) => service.pinContent(actor, raw));
  }
  starPlatformContent(raw: unknown) {
    return this.work((service, actor) => service.starContent(actor, raw));
  }
  listPlatformContentTags(raw: unknown) {
    return this.work((service, actor) => service.listContentTags(actor, raw));
  }
  updatePlatformContentTags(raw: unknown) {
    return this.work((service, actor) => service.updateContentTags(actor, raw));
  }
  async purgePlatformContent(raw: unknown) {
    const { commandId, contentId } = z
      .object({
        commandId: identifier,
        contentId: identifier,
        expectedRevision: z.number().int().positive(),
      })
      .strict()
      .parse(raw);
    const priorEntry = await this.work((service, actor) =>
      service.content(actor, contentId).catch(() => null),
    );
    const result = await this.work((service, actor) =>
      service.purgeContent(actor, raw),
    );
    let storeFreedBytes = 0;
    if (result.appId === "morphz.objects" && this.options.platformDocuments) {
      storeFreedBytes = await this.document(async (domain, docActor) => {
        const refs = await domain.objects.purgeObject(
          domain.authority.tenantId,
          result.appObjectId,
        );
        if (!refs.length) return 0;
        return (await domain.images.purgeArtifacts(docActor, refs, commandId))
          .freedBytes;
      });
      if (this.options.platformReader) {
        await this.options.platformReader.service.purgeExternalObject(
          this.options.platformReader.authority.tenantId,
          result.instanceId,
          result.appObjectId,
        );
      }
    } else if (
      result.appId === "morphz.reader" &&
      this.options.platformReader
    ) {
      storeFreedBytes = await this.reader(
        async (readerService, readerActor) => {
          const tenantId = this.options.platformReader!.authority.tenantId;
          return (
            await readerService.purgeBook(
              readerActor,
              tenantId,
              result.appObjectId,
              commandId,
            )
          ).freedBytes;
        },
      );
    } else if (!result.appId.startsWith("morphz.") && priorEntry) {
      await this.invokeCognitiveAppLifecycleHook(
        "onDelete",
        {
          appId: result.appId,
          appObjectId: result.appObjectId,
          projectId: priorEntry.projectId,
          observedVersionRef: priorEntry.observedVersionRef,
        },
        commandId,
      );
    }
    this.active();
    return {
      contentId: result.contentId,
      revision: result.revision,
      freedBytes: Math.max(result.freedBytes, storeFreedBytes),
      tombstoneRetained: result.tombstoneRetained,
    };
  }
  listPlatformContentStorageCandidates(raw: unknown) {
    return this.work((service, actor) =>
      service.listArchivedStorageCandidates(actor, raw),
    );
  }
  async importPlatformContentAttachment(raw: unknown) {
    this.active();
    const request = z
      .object({
        commandId: z.uuid(),
        projectId: identifier,
        conversationId: z.string().min(1).max(200),
        inputId: z.string().min(1).max(200),
        assetId: z.string().regex(/^[a-f0-9]{64}$/),
        title: z.string().trim().min(1).max(180).optional(),
      })
      .strict()
      .parse(raw);
    const attachment = await this.runtime().platformAcceptedAttachment(
      { projectId: request.projectId, conversationId: request.conversationId },
      this.access,
      request.inputId,
      request.assetId,
    );
    if (!attachment)
      throw new DomainError("not_found", "消息附件不存在或无权访问。");
    const rawName =
      (attachment.name || "")
        .split("/")
        .at(-1)
        ?.replace(/[\u0000-\u001f\\/]/g, "")
        .trim() || "导入资料";
    const ext = rawName.includes(".")
      ? rawName.split(".").at(-1)!.toLowerCase()
      : "";
    const mime = attachment.mime.toLowerCase().split(";")[0]!.trim();
    const derivedTitle =
      request.title ??
      (rawName.replace(/\.[^.]{1,12}$/, "").slice(0, 180) || "导入资料");
    const sourceProject = await this.work((service, actor) =>
      service.getProject(actor, { projectId: request.projectId }),
    );
    const targetProjectId =
      sourceProject.kind === "dialogue" || sourceProject.kind === "inbox"
        ? (
            await this.work((service, actor) =>
              service.ensurePersonalSpaces(actor),
            )
          ).deskId
        : request.projectId;
    if (
      mime === "text/markdown" ||
      mime === "text/plain" ||
      ["md", "markdown", "txt"].includes(ext)
    ) {
      const text = attachment.bytes.toString("utf8");
      const textIssue = documentTextIssue(text);
      if (textIssue) throw new DomainError("invalid", textIssue);
      const safeRelPath = /\.(md|markdown|txt)$/i.test(rawName)
        ? rawName.slice(0, 180)
        : `${derivedTitle.slice(0, 160)}.md`;
      return this.document(async (domain, actor) => {
        const objectId = `doc_${createHash("sha256")
          .update(request.commandId)
          .digest("hex")
          .slice(0, 40)}`;
        const result = await createDocument({
          platform: domain.platform,
          objects: domain.objects,
          actor,
          instanceId: domain.instanceIds.objects,
          commandId: request.commandId,
          objectId,
          projectId: targetProjectId,
          title: derivedTitle,
          markdown: text,
          relativePath: safeRelPath,
        });
        return {
          contentId: result.contentId,
          appId: "morphz.objects",
          kind: "document",
          projectId: result.original.projectId,
          versionRef: result.original.versionRef,
          title: derivedTitle,
        };
      });
    }
    if (["image/png", "image/jpeg", "image/webp"].includes(mime)) {
      return this.document(async (domain, actor) => {
        const uploaded = await domain.images.upload(actor, attachment.bytes);
        const reference = await domain.images.uploadedReference(
          actor,
          uploaded.assetId,
        );
        const objectId = `img_${createHash("sha256")
          .update(request.commandId)
          .digest("hex")
          .slice(0, 40)}`;
        const result = await createImage({
          platform: domain.platform,
          objects: domain.objects,
          actor,
          instanceId: domain.instanceIds.objects,
          commandId: request.commandId,
          objectId,
          projectId: targetProjectId,
          title: derivedTitle,
          assetId: uploaded.assetId,
          alt: derivedTitle,
          reference,
          authorKind: "imported",
        });
        return {
          contentId: result.contentId,
          appId: "morphz.objects",
          kind: "image",
          projectId: result.original.projectId,
          versionRef: result.original.versionRef,
          title: derivedTitle,
        };
      });
    }
    const readerExts = ["pdf", "epub", "docx", "rtf", "html", "htm"];
    const readerMimes = [
      "application/pdf",
      "application/epub+zip",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/rtf",
      "text/rtf",
      "text/html",
    ];
    if (readerMimes.includes(mime) || readerExts.includes(ext)) {
      const fallbackExt = mime.includes("pdf")
        ? "pdf"
        : mime.includes("epub")
          ? "epub"
          : mime.includes("wordprocessingml")
            ? "docx"
            : mime.includes("rtf")
              ? "rtf"
              : "html";
      const safeReaderName = (
        readerExts.includes(ext)
          ? rawName
          : `${derivedTitle}.${fallbackExt}`
      ).slice(0, 180);
      return this.reader(async (service, actor) => {
        const imported = await service.import(actor, {
          commandId: request.commandId,
          projectId: targetProjectId,
          name: safeReaderName,
          bytes: attachment.bytes,
        });
        return {
          contentId: imported.entityId,
          appId: "morphz.reader",
          kind: "publication",
          projectId: targetProjectId,
          versionRef: String(imported.revision),
          title: derivedTitle,
        };
      });
    }
    throw new DomainError(
      "invalid",
      `暂不支持将该附件类型（${attachment.mime}）直接保存到资料。`,
    );
  }
  linkPlatformWork(raw: unknown) {
    return this.work((service, actor) => service.linkWork(actor, raw));
  }
  updatePlatformWorkRelation(raw: unknown) {
    return this.work((service, actor) =>
      service.updateWorkRelation(actor, raw),
    );
  }
  unlinkPlatformWork(raw: unknown) {
    return this.work((service, actor) => service.unlinkWork(actor, raw));
  }
  listPlatformWorkRelations(raw: unknown) {
    return this.work((service, actor) => service.listWorkRelations(actor, raw));
  }
  readPlatformContentGraph(raw: unknown) {
    return this.work((service, actor) => service.contentGraph(actor, raw));
  }
  private async document<T>(
    operation: (
      domain: NonNullable<ApplicationOptions["platformDocuments"]>,
      actor: PlatformActor,
    ) => Promise<T>,
  ) {
    this.active();
    const domain = this.options.platformDocuments;
    if (!domain) throw new ApplicationUnavailable("文档应用尚未接入独立存储。");
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => operation(domain, actor),
      this.authContext?.collaborator,
    );
  }
  private async documentOriginal(
    domain: NonNullable<ApplicationOptions["platformDocuments"]>,
    actor: PlatformActor,
    contentId: string,
  ) {
    const entry = await domain.platform.content(actor, contentId);
    if (
      entry.instance_id !== domain.instanceIds.objects ||
      entry.kind !== "document"
    )
      throw new DomainError("invalid", "所选内容不是此文档应用的原件。");
    return entry;
  }
  readPlatformObject(raw: unknown) {
    const request = objectLookup.parse(raw);
    return this.document(async (domain, actor) => {
      const entry = await domain.platform.content(actor, request.contentId);
      if (entry.instance_id !== domain.instanceIds.objects)
        throw new DomainError("invalid", "所选内容不是此应用的原件。");
      return domain.objects.readObject({
        credential: actor.credential,
        objectId: entry.app_object_id,
        ...(request.revision ? { revision: request.revision } : {}),
      });
    });
  }
  renamePlatformObject(raw: unknown) {
    const request = objectRename.parse(raw);
    return this.document(async (domain, actor) => {
      const entry = await domain.platform.content(actor, request.contentId);
      if (entry.instance_id !== domain.instanceIds.objects)
        throw new DomainError("invalid", "所选内容不是此应用的原件。");
      return renameObject({
        platform: domain.platform,
        objects: domain.objects,
        actor,
        instanceId: domain.instanceIds.objects,
        commandId: request.commandId,
        objectId: entry.app_object_id,
        expectedCatalogRevision: request.expectedCatalogRevision,
        title: request.title,
      });
    });
  }
  listPlatformObjectAnnotations(raw: unknown) {
    const request = objectAnnotations.parse(raw);
    return this.document(async (domain, actor) => {
      const entry = await domain.platform.content(actor, request.contentId);
      if (entry.instance_id !== domain.instanceIds.objects)
        throw new DomainError("invalid", "所选内容不是此应用的原件。");
      return domain.objects.listObjectAnnotations({
        credential: actor.credential,
        objectId: entry.app_object_id,
        ...(request.limit === undefined ? {} : { limit: request.limit }),
        ...(request.afterOrdinal === undefined
          ? {}
          : { afterOrdinal: request.afterOrdinal }),
      });
    });
  }
  annotatePlatformObject(raw: unknown) {
    const request = objectAnnotationCreate.parse(raw);
    return this.document(async (domain, actor) => {
      const entry = await domain.platform.content(actor, request.contentId);
      if (entry.instance_id !== domain.instanceIds.objects)
        throw new DomainError("invalid", "所选内容不是此应用的原件。");
      return domain.objects.annotateObject({
        credential: actor.credential,
        commandId: request.commandId,
        objectId: entry.app_object_id,
        revision: request.revision,
        quote: request.quote,
        ...(request.page === undefined ? {} : { page: request.page }),
        body: request.body,
      });
    });
  }
  readPlatformDocument(raw: unknown) {
    const request = documentLookup.parse(raw);
    return this.document(async (domain, actor) => {
      const entry = await this.documentOriginal(
        domain,
        actor,
        request.contentId,
      );
      const version = await readDocument({
        objects: domain.objects,
        actor,
        objectId: entry.app_object_id,
        ...(request.revision ? { revision: request.revision } : {}),
      });
      return {
        contentId: request.contentId,
        objectId: version.objectId,
        projectId: version.projectId,
        revision: version.revision,
        headRevision: version.headRevision,
        title: version.title,
        markdown: version.content.markdown,
        author: version.author,
        createdAt: version.createdAt,
        sourceAppId: entry.source_app_id ?? null,
      };
    });
  }
  listPlatformObjectVersions(raw: unknown) {
    const request = objectHistory.parse(raw);
    return this.document(async (domain, actor) => {
      const entry = await domain.platform.content(actor, request.contentId);
      if (entry.instance_id !== domain.instanceIds.objects)
        throw new DomainError("invalid", "所选内容不是此应用的原件。");
      return listObjectVersions({
        objects: domain.objects,
        actor,
        objectId: entry.app_object_id,
        ...(request.limit ? { limit: request.limit } : {}),
        ...(request.beforeRevision
          ? { beforeRevision: request.beforeRevision }
          : {}),
      });
    });
  }
  createPlatformDocument(raw: unknown) {
    const request = documentCreate.parse(raw);
    return this.document(async (domain, actor) => {
      const result = await createDocument({
        platform: domain.platform,
        objects: domain.objects,
        actor,
        instanceId: domain.instanceIds.objects,
        ...request,
      });
      return {
        contentId: result.contentId,
        objectId: result.original.objectId,
        projectId: result.original.projectId,
        versionRef: result.original.versionRef,
        receiptId: result.original.receiptId,
      };
    });
  }
  importPlatformDocument(raw: unknown) {
    const request = documentImport.parse(raw);
    const issue =
      documentImportIssue(request.relativePath) ??
      documentTextIssue(request.text);
    if (issue) throw new DomainError("invalid", issue);
    const title =
      request.relativePath
        .split("/")
        .at(-1)!
        .replace(/\.(md|markdown|txt)$/i, "")
        .slice(0, 180) || "导入的文档";
    return this.document(async (domain, actor) => {
      const result = await createDocument({
        platform: domain.platform,
        objects: domain.objects,
        actor,
        instanceId: domain.instanceIds.objects,
        commandId: request.commandId,
        objectId: request.objectId,
        projectId: request.projectId,
        title,
        markdown: request.text,
        relativePath: request.relativePath,
        ...(request.sourceAppId ? { sourceAppId: request.sourceAppId } : {}),
      });
      return {
        contentId: result.contentId,
        objectId: result.original.objectId,
        projectId: result.original.projectId,
        versionRef: result.original.versionRef,
        receiptId: result.original.receiptId,
      };
    });
  }
  revisePlatformDocument(raw: unknown) {
    const request = documentRevise.parse(raw);
    return this.document(async (domain, actor) => {
      const entry = await this.documentOriginal(
        domain,
        actor,
        request.contentId,
      );
      const result = await reviseDocument({
        platform: domain.platform,
        objects: domain.objects,
        actor,
        instanceId: domain.instanceIds.objects,
        commandId: request.commandId,
        objectId: entry.app_object_id,
        expectedRevision: request.expectedRevision,
        title: request.title,
        markdown: request.markdown,
        edits: request.edits,
      });
      return {
        contentId: result.contentId,
        objectId: result.original.objectId,
        projectId: result.original.projectId,
        versionRef: result.original.versionRef,
        receiptId: result.original.receiptId,
      };
    });
  }
  createPlatformImage(raw: unknown) {
    const request = imageCreate.parse(raw);
    return this.document(async (domain, actor) => {
      const reference = await domain.images.uploadedReference(
        actor,
        request.assetId,
      );
      const result = await createImage({
        platform: domain.platform,
        objects: domain.objects,
        actor,
        instanceId: domain.instanceIds.objects,
        ...request,
        reference,
      });
      return {
        contentId: result.contentId,
        objectId: result.original.objectId,
        projectId: result.original.projectId,
        versionRef: result.original.versionRef,
        receiptId: result.original.receiptId,
      };
    });
  }
  revisePlatformImage(raw: unknown) {
    const request = imageRevise.parse(raw);
    return this.document(async (domain, actor) => {
      const entry = await domain.platform.content(actor, request.contentId);
      if (
        entry.instance_id !== domain.instanceIds.objects ||
        entry.kind !== "image"
      )
        throw new DomainError("invalid", "所选内容不是图片原件。");
      const reference = await domain.images.revisionReference(
        actor,
        entry.app_object_id,
        request.expectedRevision,
        request.assetId,
      );
      const result = await reviseImage({
        platform: domain.platform,
        objects: domain.objects,
        actor,
        instanceId: domain.instanceIds.objects,
        commandId: request.commandId,
        objectId: entry.app_object_id,
        expectedRevision: request.expectedRevision,
        title: request.title,
        assetId: request.assetId,
        alt: request.alt,
        reference,
      });
      return {
        contentId: result.contentId,
        objectId: result.original.objectId,
        projectId: result.original.projectId,
        versionRef: result.original.versionRef,
        receiptId: result.original.receiptId,
      };
    });
  }
  createPlatformInteractive(raw: unknown) {
    const request = interactiveCreate.parse(raw);
    return this.document(async (domain, actor) => {
      const result = await createInteractive({
        platform: domain.platform,
        objects: domain.objects,
        actor,
        instanceId: domain.instanceIds.objects,
        ...request,
      });
      return {
        contentId: result.contentId,
        objectId: result.original.objectId,
        projectId: result.original.projectId,
        versionRef: result.original.versionRef,
        receiptId: result.original.receiptId,
      };
    });
  }
  revisePlatformInteractive(raw: unknown) {
    const request = interactiveRevise.parse(raw);
    return this.document(async (domain, actor) => {
      const entry = await domain.platform.content(actor, request.contentId);
      if (
        entry.instance_id !== domain.instanceIds.objects ||
        entry.kind !== "interactive"
      )
        throw new DomainError("invalid", "所选内容不是交互表格原件。");
      const result = await reviseInteractive({
        platform: domain.platform,
        objects: domain.objects,
        actor,
        instanceId: domain.instanceIds.objects,
        commandId: request.commandId,
        objectId: entry.app_object_id,
        expectedRevision: request.expectedRevision,
        title: request.title,
        content: request.content,
      });
      return {
        contentId: result.contentId,
        objectId: result.original.objectId,
        projectId: result.original.projectId,
        versionRef: result.original.versionRef,
        receiptId: result.original.receiptId,
      };
    });
  }
  queryPlatformInteractiveRows(raw: unknown) {
    const request = interactiveRows.parse(raw);
    return this.document(async (domain, actor) => {
      const entry = await domain.platform.content(actor, request.contentId);
      if (
        entry.instance_id !== domain.instanceIds.objects ||
        entry.kind !== "interactive"
      )
        throw new DomainError("invalid", "所选内容不是交互表格原件。");
      const { contentId: _contentId, ...query } = request;
      return domain.objects.queryInteractiveRows({
        credential: actor.credential,
        objectId: entry.app_object_id,
        ...query,
      });
    });
  }
  patchPlatformInteractiveRows(raw: unknown) {
    const request = interactivePatch.parse(raw);
    return this.document(async (domain, actor) => {
      const entry = await domain.platform.content(actor, request.contentId);
      if (
        entry.instance_id !== domain.instanceIds.objects ||
        entry.kind !== "interactive"
      )
        throw new DomainError("invalid", "所选内容不是交互表格原件。");
      const result = await patchInteractiveRows({
        platform: domain.platform,
        objects: domain.objects,
        actor,
        instanceId: domain.instanceIds.objects,
        commandId: request.commandId,
        objectId: entry.app_object_id,
        expectedRevision: request.expectedRevision,
        operations: request.operations,
      });
      return {
        contentId: result.contentId,
        objectId: result.original.objectId,
        projectId: result.original.projectId,
        versionRef: result.original.versionRef,
        receiptId: result.original.receiptId,
      };
    });
  }
  private reader<T>(
    operation: (service: ReaderService, actor: PlatformActor) => Promise<T>,
  ) {
    this.active();
    const domain = this.options.platformReader;
    if (!domain) throw new ApplicationUnavailable("阅读器尚未接入独立存储。");
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => operation(domain.service, actor),
    );
  }
  readPlatformReaderContents(raw: unknown) {
    const request = z
      .object({ artifactId: identifier, revision: z.number().int().positive() })
      .strict()
      .parse(raw);
    return this.reader((service, actor) =>
      service.contents(actor, request.artifactId, request.revision),
    );
  }
  readPlatformReaderBook(raw: unknown) {
    const request = z
      .object({ artifactId: identifier, revision: z.number().int().positive() })
      .strict()
      .parse(raw);
    return this.reader((service, actor) =>
      service.bookOverview(actor, request.artifactId, request.revision),
    );
  }
  readPlatformReaderOriginalMetadata(raw: unknown) {
    const request = z
      .object({ artifactId: identifier, revision: z.number().int().positive() })
      .strict()
      .parse(raw);
    return this.reader((service, actor) =>
      service.originalMetadata(actor, request.artifactId, request.revision),
    );
  }
  readPlatformReaderOriginalRange(raw: unknown) {
    const request = z
      .object({
        artifactId: identifier,
        revision: z.number().int().positive(),
        start: z.number().int().nonnegative(),
        endExclusive: z.number().int().positive(),
      })
      .strict()
      .parse(raw);
    return this.reader((service, actor) =>
      service.originalRange(
        actor,
        request.artifactId,
        request.revision,
        request.start,
        request.endExclusive,
      ),
    );
  }
  readPlatformReaderSection(raw: unknown) {
    const request = readerReadSchema.parse(raw);
    return this.reader((service, actor) =>
      service.read(
        actor,
        request.artifactId,
        request.revision,
        request.sectionId,
      ),
    );
  }
  readPlatformReaderState(raw: unknown) {
    const request = z
      .object({ artifactId: identifier, revision: z.number().int().positive() })
      .strict()
      .parse(raw);
    return this.reader((service, actor) =>
      service.state(actor, request.artifactId, request.revision),
    );
  }
  readPlatformReaderMarks(raw: unknown) {
    const request = readerMarksReadSchema.parse(raw);
    return this.reader((service, actor) =>
      service.marks(
        actor,
        request.artifactId,
        request.revision,
        request.deleted,
        request.offset,
        request.limit,
        {
          sectionId: request.sectionId,
          start: request.start,
          end: request.end,
          after: request.after,
        },
      ),
    );
  }
  commandPlatformReader(raw: unknown) {
    const request = z
      .object({
        commandId: identifier,
        artifactId: identifier,
        revision: z.number().int().positive(),
        command: readerCommandSchema,
      })
      .strict()
      .parse(raw);
    return this.reader((service, actor) =>
      service.command(actor, {
        commandId: request.commandId,
        contentId: request.artifactId,
        revision: request.revision,
        command: request.command,
      }),
    );
  }
  private script<T>(
    operation: (
      domain: NonNullable<ApplicationOptions["platformScripts"]>,
      actor: PlatformActor,
    ) => Promise<T>,
  ) {
    this.active();
    const domain = this.options.platformScripts;
    if (!domain)
      throw new ApplicationUnavailable("剧本工作室尚未接入独立存储。");
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => operation(domain, actor),
    );
  }
  private async scriptOriginal(
    domain: NonNullable<ApplicationOptions["platformScripts"]>,
    actor: PlatformActor,
    contentId: string,
  ) {
    const entry = await domain.platform.content(actor, contentId);
    if (
      entry.app_id !== "morphz.script-studio" ||
      entry.instance_id !== domain.instanceIds.scriptStudio ||
      entry.kind !== "script" ||
      entry.availability !== "available"
    )
      throw new DomainError("invalid", "所选内容不是此剧本工作室的原件。");
    return entry;
  }
  readPlatformScript(raw: unknown) {
    const request = scriptLookup.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      return {
        contentId: request.contentId,
        ...(await domain.studio.readProductionOverview({
          credential: actor.credential,
          productionId: entry.app_object_id,
        })),
      };
    });
  }
  readPlatformScriptEditorHead(raw: unknown) {
    const request = scriptLookup.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      return domain.studio.readEditorHead({
        credential: actor.credential,
        productionId: entry.app_object_id,
      });
    });
  }
  readPlatformScriptEditorPage(raw: unknown) {
    const { contentId, ...request } = scriptEditorPageRequestSchema.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, contentId);
      return domain.studio.readEditorPage({
        credential: actor.credential,
        productionId: entry.app_object_id,
        ...request,
      });
    });
  }
  readPlatformScriptEditorDetail(raw: unknown) {
    const request = scriptEditorDetailRequestSchema.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      const scope = {
        credential: actor.credential,
        productionId: entry.app_object_id,
      };
      switch (request.kind) {
        case "candidate":
          return domain.studio.readCandidate({
            ...scope,
            candidateId: request.objectId!,
          });
        case "review":
          return domain.studio.readReview({
            ...scope,
            reviewId: request.objectId!,
          });
        case "export":
          return domain.studio.readExport({
            ...scope,
            exportId: request.objectId!,
          });
        case "context":
          return domain.studio.readEditorContext({
            ...scope,
            revision: request.revision!,
          });
        case "item-version-title":
          return domain.studio.readVersionTitle({
            ...scope,
            itemId: request.objectId!,
            revision: request.revision!,
          });
      }
    });
  }
  readPlatformScriptSnapshot(raw: unknown) {
    const request = scriptLookup.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      return domain.studio.readProduction({
        credential: actor.credential,
        productionId: entry.app_object_id,
      });
    });
  }
  listPlatformScriptItems(raw: unknown) {
    const request = scriptItems.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      return domain.studio.listItems({
        credential: actor.credential,
        productionId: entry.app_object_id,
        parentId: request.parentId,
        ...(request.kind ? { kind: request.kind } : {}),
        ...(request.limit ? { limit: request.limit } : {}),
        ...(request.after ? { after: request.after } : {}),
        ...(request.expectedActivityRevision
          ? { expectedActivityRevision: request.expectedActivityRevision }
          : {}),
      });
    });
  }
  readPlatformScriptItem(raw: unknown) {
    const request = scriptItem.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      return domain.studio.readItemVersion({
        credential: actor.credential,
        productionId: entry.app_object_id,
        itemId: request.itemId,
        ...(request.revision ? { revision: request.revision } : {}),
      });
    });
  }
  createPlatformScript(raw: unknown) {
    const request = scriptCreate.parse(raw);
    return this.script(async (domain, actor) => {
      const result = await createScriptProduction({
        platform: domain.platform,
        studio: domain.studio,
        actor,
        instanceId: domain.instanceIds.scriptStudio,
        ...request,
      });
      return {
        contentId: result.contentId,
        productionId: result.original.productionId,
        projectId: result.original.requestedProjectId,
        versionRef: result.original.versionRef,
        receiptId: result.original.receiptId,
      };
    });
  }
  updatePlatformScript(raw: unknown) {
    const request = scriptUpdate.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      const result = await updateScriptProduction({
        platform: domain.platform,
        studio: domain.studio,
        actor,
        instanceId: domain.instanceIds.scriptStudio,
        commandId: request.commandId,
        productionId: entry.app_object_id,
        expectedRevision: request.expectedRevision,
        title: request.title,
        brief: request.brief,
        reviewerPrincipalIds: request.reviewerPrincipalIds,
        template: request.template,
      });
      return {
        contentId: result.contentId,
        productionId: result.original.productionId,
        metadataRevision: result.original.metadataRevision,
        activityRevision: result.original.activityRevision,
        receiptId: result.original.receiptId,
      };
    });
  }
  renamePlatformScript(raw: unknown) {
    const request = objectRename.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      const observed = Number(entry.observed_version_ref);
      if (!Number.isSafeInteger(observed) || observed < 1)
        throw new DomainError("invalid", "剧本目录版本无效。");
      return renameScriptProduction({
        platform: domain.platform,
        studio: domain.studio,
        actor,
        instanceId: domain.instanceIds.scriptStudio,
        commandId: request.commandId,
        productionId: entry.app_object_id,
        expectedCatalogRevision: request.expectedCatalogRevision,
        currentCatalogRevision: entry.revision,
        expectedActivityRevision: observed,
        title: request.title,
      });
    });
  }
  createPlatformScriptItem(raw: unknown) {
    const request = scriptItemCreate.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      const result = await createScriptItem({
        platform: domain.platform,
        studio: domain.studio,
        actor,
        instanceId: domain.instanceIds.scriptStudio,
        commandId: request.commandId,
        productionId: entry.app_object_id,
        itemId: request.itemId,
        expectedActivityRevision: request.expectedActivityRevision,
        kind: request.kind,
        draft: request.draft,
      });
      return {
        contentId: result.contentId,
        itemId: result.original.itemId,
        revision: result.original.itemRevision,
        activityRevision: result.original.activityRevision,
        receiptId: result.original.receiptId,
      };
    });
  }
  revisePlatformScriptItem(raw: unknown) {
    const request = scriptItemRevise.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      const result = await reviseScriptItem({
        platform: domain.platform,
        studio: domain.studio,
        actor,
        instanceId: domain.instanceIds.scriptStudio,
        commandId: request.commandId,
        productionId: entry.app_object_id,
        itemId: request.itemId,
        expectedRevision: request.expectedRevision,
        draft: request.draft,
      });
      return {
        contentId: result.contentId,
        itemId: result.original.itemId,
        revision: result.original.itemRevision,
        activityRevision: result.original.activityRevision,
        receiptId: result.original.receiptId,
      };
    });
  }
  restorePlatformScriptItem(raw: unknown) {
    const request = scriptItemRestore.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      const result = await restoreScriptItem({
        platform: domain.platform,
        studio: domain.studio,
        actor,
        instanceId: domain.instanceIds.scriptStudio,
        commandId: request.commandId,
        productionId: entry.app_object_id,
        itemId: request.itemId,
        expectedRevision: request.expectedRevision,
        restoreRevision: request.restoreRevision,
      });
      return {
        contentId: result.contentId,
        itemId: result.original.itemId,
        revision: result.original.itemRevision,
        activityRevision: result.original.activityRevision,
        receiptId: result.original.receiptId,
      };
    });
  }
  transitionPlatformScriptWorkflow(raw: unknown) {
    const request = scriptItemWorkflow.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      const result = await transitionScriptWorkflow({
        platform: domain.platform,
        studio: domain.studio,
        actor,
        instanceId: domain.instanceIds.scriptStudio,
        commandId: request.commandId,
        productionId: entry.app_object_id,
        itemId: request.itemId,
        expectedRevision: request.expectedRevision,
        expectedWorkflowRevision: request.expectedWorkflowRevision,
        action: request.action,
        ...(request.decision ? { decision: request.decision } : {}),
        ...(request.note !== undefined ? { note: request.note } : {}),
      });
      return {
        contentId: result.contentId,
        itemId: result.original.itemId,
        activityRevision: result.original.activityRevision,
        receiptId: result.original.receiptId,
      };
    });
  }
  changePlatformScriptReview(raw: unknown) {
    const request = scriptReviewChange.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      const result = await changeScriptReview({
        platform: domain.platform,
        studio: domain.studio,
        actor,
        instanceId: domain.instanceIds.scriptStudio,
        productionId: entry.app_object_id,
        ...request,
      });
      return {
        contentId: result.contentId,
        reviewId: result.original.reviewId,
        activityRevision: result.original.activityRevision,
        receiptId: result.original.receiptId,
      };
    });
  }
  decidePlatformScriptCandidate(raw: unknown) {
    const request = scriptCandidateDecide.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      const result = await decideScriptCandidate({
        platform: domain.platform,
        studio: domain.studio,
        actor,
        instanceId: domain.instanceIds.scriptStudio,
        commandId: request.commandId,
        productionId: entry.app_object_id,
        candidateId: request.candidateId,
        expectedRevision: request.expectedRevision,
        decision: request.decision,
      });
      return {
        contentId: result.contentId,
        candidateId: result.original.candidateId,
        candidateRevision: result.original.candidateRevision,
        adoptedItemId: result.original.adoptedItemId,
        adoptedItemRevision: result.original.adoptedItemRevision,
        activityRevision: result.original.activityRevision,
        receiptId: result.original.receiptId,
      };
    });
  }
  recordPlatformScriptExport(raw: unknown) {
    const request = scriptExportRecord.parse(raw);
    return this.script(async (domain, actor) => {
      const entry = await this.scriptOriginal(domain, actor, request.contentId);
      const result = await recordScriptExport({
        platform: domain.platform,
        studio: domain.studio,
        actor,
        instanceId: domain.instanceIds.scriptStudio,
        commandId: request.commandId,
        productionId: entry.app_object_id,
        expectedRevision: request.expectedRevision,
        items: request.items,
        template: request.template,
        ...(request.workingCopy ? { workingCopy: true as const } : {}),
      });
      return {
        contentId: result.contentId,
        exportId: result.original.exportId,
        activityRevision: result.original.activityRevision,
        receiptId: result.original.receiptId,
      };
    });
  }
  /** Platform-scoped message ingress. It never creates a legacy project,
   * conversation or input merely to make the Runtime route work.
   */
  async platformMessage(raw: unknown) {
    const runtime = this.runtime();
    const bearerSimpleSchema = z
      .object({
        commandId: identifier.optional(),
        body: z.string().trim().min(1).max(30_000),
        projectId: identifier.optional(),
        conversationId: identifier.optional(),
        targetActantId: identifier.optional(),
      })
      .strict();
    if (this.authContext?.collaborator) {
      const collab = this.authContext.collaborator;
      if (raw && typeof raw === "object" && !("operation" in raw)) {
        const simple = bearerSimpleSchema.parse(raw);
        if (simple.conversationId && simple.conversationId !== collab.conversationId)
          throw new DomainError("forbidden", "协作者只能发送到自己的专属对话。");
        const convs = await this.work((service, actor) =>
          service.listAccessibleConversations(actor, { limit: 1 }),
        );
        const dialogueProjectId = simple.projectId ?? convs[0]?.projectId;
        if (!dialogueProjectId)
          throw new DomainError("not_found", "协作者专属对话不可用。");
        raw = {
          commandId: simple.commandId ?? randomUUID(),
          operation: {
            type: "record-input",
            projectId: dialogueProjectId,
            conversationId: collab.conversationId,
            targetActantId: simple.targetActantId ?? morphzAgentAccess.actantId,
            artifactId: null,
            artifactRevision: null,
            selection: "",
            body: simple.body,
          },
        };
      }
    } else if (
      this.authContext?.authMode === "bearer" &&
      raw &&
      typeof raw === "object" &&
      !("operation" in raw)
    ) {
      const simple = bearerSimpleSchema.parse(raw);
      let projectId = simple.projectId;
      let conversationId = simple.conversationId;
      if (!projectId || !conversationId) {
        const spaces = await this.ensurePlatformSpaces();
        projectId = projectId ?? spaces.dialogueId;
        conversationId = conversationId ?? projectId;
      }
      raw = {
        commandId: simple.commandId ?? randomUUID(),
        operation: {
          type: "record-input",
          projectId,
          conversationId,
          targetActantId: simple.targetActantId ?? morphzAgentAccess.actantId,
          artifactId: null,
          artifactRevision: null,
          selection: "",
          body: simple.body,
        },
      };
    }
    // Snapshot only the new reference; old carriers retain their original
    // optional-field and quote budgets. No accessor may supply the new slot.
    guardCognitiveAppInputCommand(raw);
    guardCognitiveAppApplicationCommand(raw);
    guardCognitiveSurfaceCommand(raw);
    const command = commandSchema.parse(raw);
    const op = command.operation;
    if (op.type !== "record-input" || command.applicationInstanceId)
      throw new DomainError("invalid", "消息入口只接受输入。");
    if (
      (op.executionFiles?.length || op.taskDirectoryProofs) &&
      (op.continuation ||
        op.commentDiscussion ||
        op.application ||
        op.cognitiveApplication ||
        op.cognitiveObject ||
        op.cognitiveSurface ||
        op.scriptGeneration ||
        op.reading)
    ) {
      throw new DomainError(
        "invalid",
        "请在普通对话输入中使用执行节点文件。草稿已保留。",
      );
    }
    let savedDiscussion:
      | Awaited<ReturnType<RuntimeBridge["platformCommentDiscussion"]>>
      | undefined;
    if (op.commentDiscussion) {
      if (
        op.dispatchMode !== "parallel" ||
        op.newConversation ||
        !op.textQuotes?.length ||
        op.textQuotes.some((quote) => quote.discussionReply)
      )
        throw new DomainError(
          "invalid",
          "讨论需要原文引用，并以并行方式提交。",
        );
      if (
        op.commentDiscussion.id === command.commandId &&
        op.textQuotes.length !== 1
      )
        throw new DomainError("invalid", "请从一处选文开始讨论。");
      if (
        op.commentDiscussion.id !== command.commandId &&
        op.commentDiscussion.publishToConversation !== undefined
      )
        throw new DomainError(
          "conflict",
          "已开始讨论的显示范围不能被后续消息替换。",
        );
      if (!runtime.supportsCommentDiscussions)
        throw new DomainError(
          "invalid",
          "请更新 Runtime 后开始讨论；原文和输入已保留。",
        );
    }
    if (op.commentDiscussion && op.commentDiscussion.id !== command.commandId) {
      savedDiscussion = await runtime.platformCommentDiscussion(
        {
          projectId: op.projectId,
          conversationId: op.conversationId ?? op.projectId,
        },
        this.access,
        op.commentDiscussion.id,
      );
      const quote = op.textQuotes![0]!;
      if (
        op.textQuotes!.length !== 1 ||
        quote.text !== savedDiscussion.quote.text ||
        !isDeepStrictEqual(quote.source, savedDiscussion.quote.source) ||
        !isDeepStrictEqual(quote.anchor, savedDiscussion.quote.anchor) ||
        !!quote.draft !== !!savedDiscussion.quote.draft
      )
        throw new DomainError(
          "conflict",
          "讨论的原文引用已固定，请保留原引用后重试。",
        );
    }
    if (op.applicationInstanceId && !op.application)
      throw new DomainError(
        "invalid",
        "应用消息缺少应用类型，请刷新工作台后重试；草稿已保留。",
      );
    if (
      op.continuation &&
      (!isDirectedContinuation(op.continuation) ||
        !!op.newConversation ||
        !!op.application ||
        !!op.browser ||
        !!op.reading ||
        !!op.scriptGeneration ||
        !!op.localFile ||
        !!op.directories?.length ||
        !!op.selection ||
        !!op.cognitiveObject ||
        !!op.cognitiveApplication ||
        !!op.cognitiveSurface ||
        (op.dispatchMode !== undefined && op.dispatchMode !== "parallel") ||
        !!op.model ||
        !!op.reasoningEffort ||
        !!op.executionTargetId ||
        !!op.permissionMode ||
        !!op.interruptIfPending)
    )
      throw new DomainError(
        "invalid",
        "补充只能向原工作添加消息或附件，不能更换执行范围。",
      );
    if (
      op.newConversation &&
      (!op.conversationId || op.conversationId === op.projectId)
    )
      throw new DomainError(
        "invalid",
        "新对话需要独立标识，并与第一条消息一起提交。",
      );
    if (op.permissionMode && !this.canChooseRequestApproval())
      throw new DomainError("forbidden", "当前身份不能设置本次发送的审批方式。");
    if (
      op.executionFiles?.some(
        (file) => file.targetId !== (op.executionTargetId ?? op.executionFiles?.[0]?.targetId),
      )
    )
      throw new DomainError("invalid", "文件和执行节点不在同一处，请选用文件所在的节点。");
    if (op.interruptIfPending && op.dispatchMode !== "interrupt")
      throw new DomainError("invalid", "前序消息只用于本次请求的条件打断。");
    if (op.model || op.reasoningEffort)
      await runtime.as(this.access, () =>
        runtime.validateInference(op.model, op.reasoningEffort),
      );
    if (op.initialSessionEvaluation) {
      if (
        this.options.identity ||
        runtime.teamIdentity ||
        this.access.principalId !== localAccess.principalId ||
        this.access.actantId !== localAccess.actantId
      )
        throw new DomainError("forbidden", "首建会话模型只能由本机本人选择。");
      await runtime.as(this.access, () =>
        runtime.validateInference(
          op.initialSessionEvaluation!.model ?? undefined,
          op.initialSessionEvaluation!.reasoningEffort ?? undefined,
        ),
      );
    }
    // A Client window ID is presentation state, not a Platform app-data
    // instance or an execution grant. Resolve the requested built-in app to
    // the Host's registered data authority before pinning its Harness.
    const explicitCognitiveTarget = op.cognitiveApplication
      ? await this.document((domain, actor) =>
          authorizeCognitiveAppInputTarget(
            domain.platform,
            actor,
            op.projectId,
            op.cognitiveApplication!,
          ),
        )
      : undefined;
    if (
      op.cognitiveSurface &&
      (!explicitCognitiveTarget ||
        op.cognitiveSurface.appId !== explicitCognitiveTarget.appId)
    )
      throw new DomainError(
        "conflict",
        "认知应用视图上下文与当前应用目标不一致，草稿已保留。",
      );
    const cognitiveTarget = op.cognitiveObject
      ? await this.document((domain, actor) =>
          authorizeCognitiveAppInputObject(
            domain.platform,
            actor,
            op.cognitiveObject!,
          ),
        )
      : undefined;
    if (
      cognitiveTarget &&
      op.application &&
      (op.application.id !== cognitiveTarget.appId ||
        op.application.version !== cognitiveTarget.version ||
        (op.applicationInstanceId &&
          op.applicationInstanceId !== cognitiveTarget.instanceId))
    )
      throw new DomainError(
        "conflict",
        "应用与认知原件保存方不一致，草稿已保留。",
      );
    const application = explicitCognitiveTarget
      ? {
          instanceId: explicitCognitiveTarget.instanceId,
          id: explicitCognitiveTarget.appId,
          version: explicitCognitiveTarget.version,
          harness: explicitCognitiveTarget.definition.harness,
        }
      : op.application && cognitiveTarget
        ? {
            instanceId: cognitiveTarget.instanceId,
            id: cognitiveTarget.appId,
            version: cognitiveTarget.version,
            harness: cognitiveTarget.definition.harness,
          }
        : op.application &&
            op.application.id === collaboratorsApplication.id &&
            op.application.version === collaboratorsApplication.version
          ? await (async () => {
              if (!op.application!.collaboratorId) return undefined;
              const collab = await this.work((service, actor) =>
                service.getCollaborator(actor, op.application!.collaboratorId!),
              );
              if (collab.status !== "active")
                throw new DomainError(
                  "invalid",
                  "关联的协作者已停用，请先移除关联后再发送；草稿已保留。",
                );
              return {
                instanceId: "morphz_collaborators",
                id: collaboratorsApplication.id,
                version: collaboratorsApplication.version,
                harness: collaboratorsApplication.harness,
                collaborator: {
                  id: collab.id,
                  name: collab.name,
                  kind: collab.kind,
                  ...(collab.role ? { role: collab.role } : {}),
                  ...(collab.outboundDriver
                    ? { outboundDriver: collab.outboundDriver }
                    : {}),
                  outboundEnabled: collab.outboundEnabled,
                },
              };
            })()
          : op.application &&
              op.application.id === codeApplication.id &&
              op.application.version === codeApplication.version
            ? {
                instanceId: "morphz_code",
                id: codeApplication.id,
                version: codeApplication.version,
                harness: codeApplication.harness,
              }
            : op.application &&
                !(
                  (op.application.id === monitorApplication.id &&
                    op.application.version === monitorApplication.version) ||
                  (op.application.id === routineApplication.id && op.application.version === routineApplication.version) ||
                  (op.application.id === cognitionApplication.id &&
                    op.application.version === cognitionApplication.version) ||
                  (op.application.id === keychainApplication.id &&
                    op.application.version === keychainApplication.version)
                )
          ? await this.document(async (domain, actor) => {
              const manifest = [
                objectsApplication,
                browserApplication,
                terminalApplication,
                readerApplication,
                scriptStudioApplication,
                writingApplication,
              ].find(
                (item) =>
                  item.id === op.application!.id &&
                  item.version === op.application!.version,
              );
              if (!manifest)
                throw new DomainError(
                  "invalid",
                  "当前应用版本不可用，请刷新工作台后重试；草稿已保留。",
                );
              const instanceId =
                manifest.id === objectsApplication.id || manifest.id === writingApplication.id
                  ? domain.instanceIds.objects
                  : manifest.id === browserApplication.id
                    ? domain.instanceIds.browser
                    : manifest.id === terminalApplication.id
                      ? domain.instanceIds.terminal
                      : manifest.id === readerApplication.id
                        ? domain.instanceIds.reader
                        : domain.instanceIds.scriptStudio;
              if (!instanceId)
                throw new DomainError(
                  "invalid",
                  "Terminal 应用实例尚未就绪，请更新宿主。",
                );
              await domain.platform.authorizeApplicationProject(
                actor,
                instanceId,
                manifest.id === writingApplication.id ? objectsApplication.id : manifest.id,
                op.projectId,
              );
              return {
                instanceId,
                id: manifest.id,
                version: manifest.version,
                harness: manifest.harness,
                ...(manifest.id === terminalApplication.id
                  ? { terminalId: op.application!.terminalId ?? null }
                  : {}),
              };
            })
          : undefined;
    // Verify each distinct message once per command. A textQuotes entry is
    // the user's selection, independent of the stored Markdown or its layout.
    const quotedSources = new Set<string>();
    for (const quote of op.textQuotes ?? []) {
      // A continuation reuses the exact already accepted, owner-authorized
      // snapshot. It grants no new access to the current source object.
      if (savedDiscussion) continue;
      if (quote.discussionReply) {
        if (op.newConversation)
          throw new DomainError(
            "invalid",
            "请在讨论所属的对话中发送这条引用。",
          );
        const scope = {
          projectId: op.projectId,
          conversationId: op.conversationId ?? op.projectId,
        };
        const reply = quote.discussionReply;
        const { quote: original } = await runtime.platformCommentDiscussion(
          scope,
          this.access,
          reply.discussionId,
        );
        if (
          original.text !== quote.text ||
          !isDeepStrictEqual(original.source, quote.source) ||
          !isDeepStrictEqual(original.anchor, quote.anchor) ||
          !!original.draft !== !!quote.draft
        )
          throw new DomainError("conflict", "讨论的原文已变化，请重新加入。");
        const message = await runtime.platformCommentDiscussionContent(
          scope,
          this.access,
          reply.discussionId,
          reply.messageId,
          reply.eventId,
          0,
        );
        this.active();
        if (
          message.kind !== "reply" ||
          message.id !== reply.messageId ||
          message.event_id !== reply.eventId ||
          message.text !== reply.text ||
          message.next_offset !== null
        )
          throw new DomainError("conflict", "这条讨论回复已变化，请重新加入。");
      }
      const source = quote.source;
      if (source.kind === "script") {
        const entryId = source.entryId;
        if (!entryId)
          throw new DomainError("invalid", "请从具体剧本文稿中选择原文。");
        await this.script(async (domain, actor) => {
          const identity = await domain.platform.authorizeApplicationObject(
            actor,
            domain.instanceIds.scriptStudio,
            "morphz.script-studio",
            source.productionId,
            "read",
          );
          const entry = await this.scriptOriginal(
            domain,
            actor,
            identity.contentId,
          );
          if (
            entry.app_object_id !== source.productionId ||
            (identity.projectId !== source.projectId &&
              !(await domain.platform.projectAudiencesEqual(actor, [
                identity.projectId,
                source.projectId,
              ])))
          )
            throw new DomainError("invalid", "引用的剧本归属已变化。");
          if (source.candidateId) {
            if (quote.draft)
              throw new DomainError("invalid", "候选稿不能标记为编辑中草稿。");
            const candidate = await domain.studio.readCandidateQuoteSource({
              credential: actor.credential,
              productionId: source.productionId,
              candidateId: source.candidateId,
            });
            if (
              candidate.targetItemId !== entryId ||
              candidate.baseRevision !== source.revision ||
              source.title !==
                `${candidate.productionTitle} · ${candidate.draft.title} · 候选 ${candidate.ordinal}` ||
              !sourceContainsSelection(
                `${scriptQuoteFields(candidate.draft)}\n${candidate.explanation}`,
                quote.text,
              )
            )
              throw new DomainError("invalid", "引用文字不属于选定的候选稿。");
            return;
          }
          const item = await domain.studio.readItemVersion({
            credential: actor.credential,
            productionId: source.productionId,
            itemId: entryId,
            revision: source.revision,
          });
          const overview = await domain.studio.readProductionOverview({
            credential: actor.credential,
            productionId: source.productionId,
          });
          if (
            item.revision !== source.revision ||
            (quote.draft
              ? !quote.anchor?.field
              : source.title !== `${overview.title} · ${item.draft.title}` ||
                !sourceContainsSelection(
                  scriptQuoteFields(item.draft),
                  quote.text,
                ))
          )
            throw new DomainError("invalid", "引用文字不属于选定的剧本版本。");
        });
        continue;
      }
      if (source.kind === "reading") {
        if (quote.draft)
          throw new DomainError(
            "invalid",
            "阅读原文引用不能标记为未保存草稿。",
          );
        const location = source.location;
        const start =
          location.end > location.start
            ? location.start
            : (quote.anchor?.start ?? -1);
        const end =
          location.end > location.start
            ? location.end
            : (quote.anchor?.end ?? -1);
        const slice = await this.reader((service, actor) =>
          service.quoteSlice(actor, {
            contentId: source.artifactId,
            revision: source.revision,
            sourceProjectId: source.projectId,
            sectionId: location.sectionId,
            start,
            end,
          }),
        );
        if (
          slice.sourceLocatorId !== location.sourceId ||
          slice.title !== source.chapter ||
          !sourceContainsSelection(slice.text, quote.text)
        )
          throw new DomainError("invalid", "引用文字不属于选定的阅读位置。");
        continue;
      }
      if (source.kind === "artifact") {
        await this.document(async (domain, actor) => {
          const entry = await domain.platform.content(actor, source.artifactId);
          if (
            entry.app_id !== "morphz.objects" ||
            entry.instance_id !== domain.instanceIds.objects ||
            entry.availability !== "available" ||
            (entry.project_id !== source.projectId &&
              !(await domain.platform.projectAudiencesEqual(actor, [
                entry.project_id,
                source.projectId,
              ])))
          )
            throw new DomainError(
              "invalid",
              "引用的内容已不可用，请重新选择原文。",
            );
          const version = await domain.objects.readObject({
            credential: actor.credential,
            objectId: entry.app_object_id,
            revision: source.revision,
          });
          if (
            version.contentId !== source.artifactId ||
            version.revision !== source.revision ||
            (!quote.draft && version.title !== source.title) ||
            (source.page !== undefined &&
              (version.content.kind !== "pdf" ||
                !version.content.pages[source.page - 1]))
          )
            throw new DomainError(
              "invalid",
              "引用的内容版本已变化，请重新选择原文。",
            );
          const original =
            source.page === undefined
              ? quotedText(version.content)
              : version.content.kind === "pdf"
                ? version.content.pages[source.page - 1]!
                : "";
          if (
            (quote.draft && !quote.anchor?.field) ||
            (!quote.draft && !sourceContainsSelection(original, quote.text))
          )
            throw new DomainError("invalid", "引用文字不属于选定的内容版本。");
        });
        continue;
      }
      if (source.kind === "local-file") {
        // Local file quotes belong strictly to the human's local principal scope.
        // Only record discussion counts for documents owned by this (centerId, principalId).
        if (this.options.localFiles && this.access.principalId &&
          !this.access.principalId.startsWith("collab_") &&
          !this.access.principalId.startsWith("shmem_")) {
          const scope = {
            centerId: this.store.identity(),
            principalId: this.access.principalId,
          };
          const owned = this.application.localDocuments.findById(
            scope,
            source.localDocId,
          );
          if (!owned) {
            throw new DomainError(
              "forbidden",
              "无权引用此本机文件。",
            );
          }
          if (owned.projectId !== op.projectId) {
            await this.work((service, actor) =>
              service.authorizeLocalFileProject(actor, owned.projectId, false),
            );
          }
          if (op.commentDiscussion) {
            this.application.localDocuments.bumpDiscussionCount(
              scope,
              source.localDocId,
            );
            this.application.notifyLocalDocuments(
              scope.centerId,
              scope.principalId,
            );
          }
        }
        continue;
      }
      if (source.kind === "cognitive-object") {
        await this.document(async (domain, actor) => {
          if (
            !(await domain.platform.projectAudiencesEqual(actor, [
              op.projectId,
              source.projectId,
            ]))
          )
            throw new DomainError(
              "forbidden",
              "引用来源与当前对话的访问范围不同，请在原项目讨论。",
            );
          if (source.contentId) {
            const entry = await domain.platform.content(actor, source.contentId);
            if (
              entry.app_id !== source.appId ||
              entry.app_object_id !== source.objectId ||
              entry.availability !== "available" ||
              (entry.project_id !== source.projectId &&
                !(await domain.platform.projectAudiencesEqual(actor, [
                  entry.project_id,
                  source.projectId,
                ])))
            )
              throw new DomainError(
                "invalid",
                "引用的认知应用内容已不可用，请重新选择原文。",
              );
          }
        });
        continue;
      }
      if (source.kind === "web" || source.kind === "surface") {
        // These selections are supplied by the user's Client. The Host has no
        // saved page/surface original to compare against, so they remain
        // explicitly unverified discussion material, not an App read grant.
        // Never carry a selection into a conversation with a wider audience.
        if (
          !(await this.work((service, actor) =>
            service.projectAudiencesEqual(actor, [
              op.projectId,
              source.projectId,
            ]),
          ))
        )
          throw new DomainError(
            "forbidden",
            "引用来源与当前对话的访问范围不同，请在原项目讨论。",
          );
        continue;
      }
      if (source.kind !== "message")
        throw new DomainError(
          "invalid",
          "这个引用的来源尚未接入新消息路径，请重新选择原文。",
        );
      const key = quoteSourceKey(source);
      if (quotedSources.has(key)) continue;
      if (!(await runtime.canReferencePlatformMessage(source, this.access)))
        throw new DomainError(
          "invalid",
          "引用的原消息已不可用，请检查引用后重试。",
        );
      quotedSources.add(key);
    }
    this.active();
    const input: RecordedInput = {
      id: command.commandId,
      projectId: op.projectId,
      conversationId: op.conversationId ?? op.projectId,
      artifactId: op.artifactId,
      artifactRevision: op.artifactRevision,
      ...(op.cognitiveObject ? { cognitiveObject: op.cognitiveObject } : {}),
      ...(op.cognitiveApplication
        ? { cognitiveApplication: op.cognitiveApplication }
        : {}),
      ...(op.cognitiveSurface ? { cognitiveSurface: op.cognitiveSurface } : {}),
      selection: op.selection,
      body: op.body,
      author: { ...this.access },
      targetActantId: op.targetActantId,
      status: "recorded",
      ...(op.intent ? { intent: op.intent } : {}),
      ...(op.dispatchMode ? { dispatchMode: op.dispatchMode } : {}),
      ...(op.executionTargetId ? { executionTargetId: op.executionTargetId } : {}),
      ...(op.permissionMode ? { permissionMode: op.permissionMode } : {}),
      ...(op.interruptIfPending ? { interruptIfPending: op.interruptIfPending } : {}),
      ...(op.model ? { model: op.model } : {}),
      ...(op.reasoningEffort ? { reasoningEffort: op.reasoningEffort } : {}),
      ...(op.textQuotes?.length ? { textQuotes: op.textQuotes } : {}),
      ...(op.commentDiscussion
        ? {
            commentDiscussion: {
              ...op.commentDiscussion,
              ...(savedDiscussion
                ? {
                    publishToConversation:
                      savedDiscussion.descriptor.publish_to_session,
                  }
                : {}),
            },
          }
        : {}),
      ...(op.attachments?.length ? { attachments: op.attachments } : {}),
      ...(op.executionFiles ? { executionFiles: op.executionFiles } : {}),
      ...(op.continuation ? { continuation: op.continuation } : {}),
      ...(op.reading ? { reading: op.reading } : {}),
      ...(application ? { application } : {}),
      ...(op.scriptGeneration ? { scriptGeneration: op.scriptGeneration } : {}),
      ...(op.browser ? { browser: op.browser } : {}),
      ...(op.localFile ? { localFile: op.localFile } : {}),
      ...(() => {
        const explicit = op.directories ?? [];
        const canAttach =
          !op.continuation &&
          !!this.options.localFiles &&
          (typeof runtime.canAttachLocalDirectories === "function"
            ? runtime.canAttachLocalDirectories(
                this.access,
                op.executionTargetId,
              )
            : false);
        if (!canAttach) {
          return explicit.length ? { directories: explicit } : {};
        }
        const principal = this.options.localFiles!.principalDirectories(
          this.access,
        );
        if (!principal.length) {
          return explicit.length ? { directories: explicit } : {};
        }
        const merged: typeof explicit = [];
        const seen = new Set<string>();
        for (const grant of [...principal, ...explicit]) {
          if (seen.has(grant.path)) continue;
          seen.add(grant.path);
          merged.push(grant);
          if (merged.length >= 8) break;
        }
        return merged.length ? { directories: merged } : {};
      })(),
      createdAt: new Date().toISOString(),
    };
    if (op.scriptGeneration) {
      await this.script(async (domain, actor) => {
        const overview = await domain.studio.readProductionOverview({
          credential: actor.credential,
          productionId: op.scriptGeneration!.productionId,
        });
        if (overview.projectId !== op.projectId)
          throw new DomainError("forbidden", "剧本不属于本次输入的项目。");
        const prepared = await domain.studio.prepareGeneration({
          credential: actor.credential,
          commandId: command.commandId,
          productionId: op.scriptGeneration!.productionId,
          inputId: input.id,
          generation: op.scriptGeneration!,
          // New built-in inputs pin result-first execution. Old immutable
          // inputs and legacy Client carriers keep their original semantics.
          submissionMode:
            application?.id === scriptStudioApplication.id &&
            ["2.0.0", "2.1.0", "2.2.0", "2.3.0"].includes(
              application.harness?.version ?? "",
            )
              ? "current"
              : "candidate",
        });
        if (
          JSON.stringify(prepared.generation) !==
          JSON.stringify(op.scriptGeneration)
        )
          throw new DomainError(
            "conflict",
            "生成范围缺少上游依赖，请重新准备。",
          );
      });
    }
    const resolveRuntimeBodyContext =
      !this.authContext?.collaborator &&
      application?.id === collaboratorsApplication.id &&
      Boolean(input.conversationId?.startsWith("conv_collab_"))
        ? async () => {
            try {
              const [invocations, allCollaborators] = await this.work(
                async (service, actor) =>
                  Promise.all([
                    service.listCollaboratorInvocations(actor, {
                      conversationId: input.conversationId,
                      limit: 5,
                    }),
                    service.listCollaborators(actor, { limit: 100 }),
                  ]),
              );
              const nameById = new Map(
                allCollaborators.map((c) => [c.id, c.name] as const),
              );
              return formatCollaboratorRoomContextForMorphz(invocations, nameById);
            } catch {
              return null;
            }
          }
        : undefined;
    const entityId = await runtime.as(this.access, () =>
      runtime.enqueuePlatformInput(
        input,
        op.newConversation,
        op.initialSessionEvaluation,
        op.taskDirectoryProofs,
        resolveRuntimeBodyContext,
      ),
    );
    if (op.newConversation) {
      await this.work((service, actor) =>
        service.startConversation(actor, {
          commandId: command.commandId,
          conversationId: op.conversationId!,
          projectId: op.projectId,
          title: op.newConversation!.title,
          inputFingerprint: runtime.as(this.access, () =>
            runtime.platformInputFingerprint(entityId),
          ),
        }),
      );
      await runtime.as(this.access, () =>
        runtime.releasePlatformInput(entityId),
      );
    }
    if (isDirectedContinuation(op.continuation))
      await runtime.as(this.access, () => runtime.confirmSupplement(entityId));
    if (op.commentDiscussion)
      await runtime.as(this.access, () =>
        runtime.confirmPlatformDiscussion(entityId),
      );
    this.active();
    return { commandId: command.commandId, entityId };
  }
  async platformCommentDiscussions(raw: unknown) {
    const { source, before, limit, ...scope } =
      commentDiscussionsRequestSchema.parse(raw);
    const page = await this.runtime().platformCommentDiscussions(
      scope,
      this.access,
      source,
      before,
      limit,
    );
    this.active();
    return page;
  }
  async platformCommentDiscussion(raw: unknown) {
    const { id, ...scope } = commentDiscussionReadSchema.parse(raw);
    const value = await this.runtime().platformCommentDiscussion(
      scope,
      this.access,
      id,
    );
    this.active();
    return value;
  }
  async platformCommentDiscussionHistory(raw: unknown) {
    const { id, before, limit, ...scope } =
      commentDiscussionHistoryRequestSchema.parse(raw);
    const page = await this.runtime().platformCommentDiscussionHistory(
      scope,
      this.access,
      id,
      before,
      limit,
    );
    this.active();
    return page;
  }
  async platformCommentDiscussionContent(raw: unknown) {
    const { id, messageId, eventId, offset, ...scope } =
      commentDiscussionContentRequestSchema.parse(raw);
    const value = await this.runtime().platformCommentDiscussionContent(
      scope,
      this.access,
      id,
      messageId,
      eventId,
      offset,
    );
    this.active();
    return value;
  }
  async searchPlatformConversation(raw: unknown) {
    const request = conversationSearchRequestSchema.parse(raw);
    this.active();
    return this.runtime().searchPlatformConversation(request, this.access, () =>
      this.active(),
    );
  }
  async platformConversationHistory(raw: unknown) {
    const { before, limit, ...scope } = conversationHistoryRequest.parse(raw);
    const referencesEnabled =
      !!this.options.platformWork && !this.authContext?.collaborator;
    const { timerLinks, ...history } =
      await this.runtime().platformConversationHistory(scope, this.access, {
        before,
        limit,
        requireAvailable: true,
        includeTimerLinks: referencesEnabled,
      });
    this.active();
    const readContentDeliveries = async () => {
      if (!this.options.platformWork) return undefined;
      if (!history.inputs.length) return [];
      const uniqueInputIds = [
        ...new Set(history.inputs.map((input) => input.id)),
      ];
      const chunks: string[][] = [];
      for (let offset = 0; offset < uniqueInputIds.length; offset += 50) {
        chunks.push(uniqueInputIds.slice(offset, offset + 50));
      }
      const pages = await Promise.all(
        chunks.map((batch) =>
          this.work((service, actor) =>
            service.contentDeliveries(actor, { inputIds: batch, limit: 100 }),
          ),
        ),
      );
      const deliveries: Awaited<
        ReturnType<PlatformWorkService["contentDeliveries"]>
      > = [];
      for (const page of pages) {
        if (page.length >= 100) return undefined;
        deliveries.push(...page);
      }
      return deliveries.sort(
        (a, b) =>
          a.committedAt.localeCompare(b.committedAt) ||
          a.commandId.localeCompare(b.commandId),
      );
    };
    const readScriptOutputs = async () => {
      if (!this.options.platformScripts || !history.inputs.length) return [];
      return this.script(async (domain, actor) => {
        const inputIds = history.inputs.map((input) => input.id);
        const productionIds = await domain.studio.inputDeliveryProductions(
          domain.authority.tenantId,
          inputIds,
        );
        const visibleIds: string[] = [];
        for (let start = 0; start < productionIds.length; start += 50) {
          const batch = productionIds.slice(start, start + 50);
          const entries = await domain.platform.listContent(actor, {
            appId: "morphz.script-studio",
            appObjectIds: batch,
            availability: "available",
            limit: batch.length,
          });
          visibleIds.push(
            ...entries
              .filter(
                (entry) =>
                  entry.instance_id === domain.instanceIds.scriptStudio &&
                  entry.kind === "script",
              )
              .map((entry) => entry.app_object_id),
          );
        }
        if (!visibleIds.length) return [];
        return domain.studio.listInputDeliveries({
          credential: actor.credential,
          inputIds,
          productionIds: visibleIds,
        });
      });
    };
    const referenceInputs = [
      ...new Set(history.inputs.map((input) => input.id)),
    ];
    const [scriptOutputs, contentDeliveries, objectReferences] =
      await Promise.all([
        readScriptOutputs(),
        readContentDeliveries(),
        referencesEnabled && referenceInputs.length
          ? this.work((service, actor) =>
              service.objectReferences(actor, referenceInputs),
            )
          : undefined,
      ]);
    if (objectReferences && timerLinks)
      for (const [inputId, ids] of timerLinks) {
        const page = (objectReferences[inputId] ??= { items: [], next: null });
        page.timerIds = ids;
      }
    this.active();
    return {
      ...history,
      scriptOutputs,
      ...(objectReferences ? { objectReferences } : {}),
      ...(contentDeliveries !== undefined ? { contentDeliveries } : {}),
    };
  }
  async sendInput(inputId: unknown) {
    this.active();
    const runtime = this.runtime(),
      id = identifier.parse(inputId);
    if (!this.options.platformWork)
      throw new ApplicationUnavailable("消息投递尚未接入 Platform。");
    await runtime.as(this.access, () => runtime.retryPlatformInput(id));
    this.active();
    return { accepted: true };
  }
  async cancelInput(inputId: unknown) {
    const runtime = this.runtime(),
      id = identifier.parse(inputId);
    if (!this.options.platformWork)
      throw new ApplicationUnavailable("消息投递尚未接入 Platform。");
    await runtime.cancelPlatformInput(id, this.access);
    this.active();
    return { accepted: true };
  }
  search(raw: unknown): Promise<SearchResult> {
    return this.document(async (domain, actor) => {
      const work = this.options.platformWork?.service;
      if (!work) throw new ApplicationUnavailable("内容目录尚未接入独立存储。");
      return searchContent(
        {
          platform: domain.platform,
          objects: domain.objects,
          work,
          objectsInstanceId: domain.instanceIds.objects,
          provider: domain.provider,
          ...(this.options.platformReader
            ? {
                reader: this.options.platformReader.service,
                readerInstanceId: domain.instanceIds.reader,
              }
            : {}),
          ...(this.options.cognitiveApps
            ? {
                cognitiveApps: {
                  listSearchableApps: (searchActor, options) =>
                    domain.platform.listActiveSearchableCognitiveApps(
                      searchActor,
                      options,
                    ),
                  searchApp: async (searchActor, app, input, _signal) => {
                    const cog = this.options.cognitiveApps!;
                    let projectId = input.projectId;
                    if (!projectId) {
                      const projects = await domain.platform.listProjects(
                        searchActor,
                        { limit: 1 },
                      );
                      projectId = projects[0]?.project_id;
                      if (!projectId) return [];
                    }
                    const response = await cog.service.invoke(searchActor, {
                      projectId,
                      appId: app.appId,
                      version: app.version,
                      connectionId: app.connectionId,
                      expectedDefinitionHash: app.definitionHash,
                      expectedGrantRevision: app.grantRevision,
                      expectedConnectionRevision: app.connectionRevision,
                      operationId: app.searchOperationId,
                      commandId: null,
                      parameters: {
                        query: input.query,
                        limit: input.limit,
                        ...(input.projectId
                          ? { projectId: input.projectId }
                          : {}),
                      },
                      resources: [],
                    });
                    if (
                      response &&
                      typeof response === "object" &&
                      "result" in response &&
                      response.result !== null &&
                      typeof response.result === "object" &&
                      "hits" in response.result &&
                      Array.isArray(response.result.hits)
                    ) {
                      return response.result.hits
                        .filter(
                          (
                            item: unknown,
                          ): item is {
                            objectId: string;
                            versionRef: string;
                            snippet?: string;
                            excerpt?: string;
                          } =>
                            Boolean(
                              item &&
                                typeof item === "object" &&
                                typeof (item as { objectId?: unknown })
                                  .objectId === "string" &&
                                typeof (item as { versionRef?: unknown })
                                  .versionRef === "string",
                            ),
                        )
                        .map((item) => ({
                          objectId: item.objectId,
                          versionRef: item.versionRef,
                          snippet:
                            typeof item.snippet === "string"
                              ? item.snippet
                              : typeof item.excerpt === "string"
                                ? item.excerpt
                                : "",
                        }));
                    }
                    return [];
                  },
                },
              }
            : {}),
        },
        actor,
        raw,
      );
    });
  }
  async directoryScope(raw: unknown) {
    this.active();
    const request = z
      .object({
        projectId: identifier,
        conversationId: identifier.optional(),
      })
      .strict()
      .parse(raw);
    if (!this.options.localFiles)
      throw new DomainError("invalid", "目录授权仅在本机桌面应用可用。");
    await this.work((service, actor) =>
      request.conversationId
        ? service.authorizeLocalDirectory(
            actor,
            request.projectId,
            request.conversationId,
            true,
          )
        : service.authorizeLocalFileProject(actor, request.projectId, true),
    );
    this.active();
    return { authorized: true };
  }
  async directories(raw: unknown, revoke = false) {
    this.active();
    const request = z
      .object({
        projectId: identifier,
        conversationId: identifier.optional(),
        grantId: z.uuid().optional(),
      })
      .strict()
      .parse(raw);
    const files = this.options.localFiles;
    if (!files)
      throw new DomainError("invalid", "目录授权仅在本机桌面应用可用。");
    await this.work((service, actor) =>
      request.conversationId
        ? service.authorizeLocalDirectory(
            actor,
            request.projectId,
            request.conversationId,
            false,
          )
        : service.authorizeLocalFileProject(actor, request.projectId, false),
    );
    this.active();
    if (revoke) {
      if (!request.grantId)
        throw new DomainError("forbidden", "目录不属于此范围。");
      if (request.conversationId) {
        const match = files
          .directories(request.projectId, request.conversationId, this.access)
          .find((g) => g.grantId === request.grantId);
        if (!match) throw new DomainError("forbidden", "目录不属于此对话。");
        if (match.scope === "principal")
          throw new DomainError(
            "forbidden",
            "这是全局读写目录，请在「设置 → 权限」中移除。",
          );
        if (match.scope === "project")
          throw new DomainError(
            "forbidden",
            "这是项目默认目录，请在「项目概览」中移除。",
          );
      } else {
        if (
          files
            .principalDirectories(this.access)
            .some((g) => g.grantId === request.grantId)
        ) {
          throw new DomainError(
            "forbidden",
            "这是全局读写目录，请在「设置 → 权限」中移除。",
          );
        }
        const match = files
          .projectDirectories(request.projectId, this.access)
          .find((g) => g.grantId === request.grantId);
        if (!match)
          throw new DomainError("forbidden", "目录不属于此项目默认授权。");
      }
      const grantId = request.grantId;
      await this.runtime().removeDirectorySelection(
        grantId,
        this.access,
        () => {
          this.active();
          files.revoke(grantId, request.projectId, this.access, true);
        },
      );
    }
    return files.directories(
      request.projectId,
      request.conversationId,
      this.access,
    );
  }
  private get workspaceCodeService() {
    return this.application.workspaceCodeService;
  }
  private get codeCheckpoints() {
    return this.application.codeCheckpoints;
  }
  private assertForegroundHuman() {
    this.active();
    if (
      this.authContext?.collaborator ||
      this.authContext?.authMode === "bearer"
    ) {
      throw new DomainError(
        "forbidden",
        "仅本机前台人类成员可执行该工作区或认知回滚操作。",
      );
    }
  }
  private async revokeGrantInScope(
    grantId: string,
    projectId: string,
    files: LocalFiles,
  ) {
    if (this.options.runtime) {
      await this.options.runtime.removeDirectorySelection(
        grantId,
        this.access,
        () => {
          this.active();
          files.revoke(grantId, projectId, this.access, true);
        },
      );
    } else {
      files.revoke(grantId, projectId, this.access, true);
    }
  }
  private async withPlatformPrivateStore<T>(
    run: (
      platform: PlatformStore,
      actor: Parameters<PlatformStore["getAppPrivateStoreEntry"]>[0],
      tenantId: string,
    ) => Promise<T>,
    options?: { allowOwnerBearer?: boolean },
  ): Promise<T> {
    this.active();
    if (options?.allowOwnerBearer) {
      if (this.authContext?.collaborator) {
        throw new DomainError("forbidden", "外部协作者无权访问此日常安排。");
      }
    } else {
      this.assertForegroundHuman();
    }
    const platform =
      this.options.platformDocuments?.platform ??
      this.options.platformScripts?.platform ??
      this.options.platformTaskRuns?.store;
    const authority =
      this.options.cognitiveApps?.authority ??
      this.options.platformDocuments?.authority ??
      this.options.platformWork?.authority ??
      this.options.platformTaskRuns?.authority;
    if (!platform || !authority) {
      throw new ApplicationUnavailable("当前环境未配置应用私有存储服务。");
    }
    return authority.withSession(
      this.access,
      () => this.active(),
      (actor) => {
        this.active();
        return run(platform, actor, authority.tenantId);
      },
    );
  }
  async routine(raw:unknown) {
    const result=await this.withPlatformPrivateStore((platform, actor)=>
      new RoutineService(platform,this.runtime().routineRuntime()).call(actor,raw),
      { allowOwnerBearer: true },
    );
    this.active();
    return result;
  }
  async appPrivateStoreGet(raw: unknown) {
    const req = appPrivateStoreKeyArgsSchema.parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.getAppPrivateStoreEntry(actor, req),
    );
  }
  async appPrivateStoreSet(raw: unknown) {
    const req = appPrivateStoreSetArgsSchema.parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.setAppPrivateStoreEntry(actor, req),
    );
  }
  async appPrivateStoreRemove(raw: unknown) {
    const req = appPrivateStoreKeyArgsSchema.parse(raw);
    const removed = await this.withPlatformPrivateStore((platform, actor) =>
      platform.deleteAppPrivateStoreEntry(actor, req),
    );
    return { removed };
  }
  async appPrivateStoreList(raw: unknown) {
    const req = appPrivateStoreListArgsSchema.parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.listAppPrivateStoreEntries(actor, req),
    );
  }
  async cognitiveAppSdkTrustPolicyGet(raw: unknown) {
    const req = cognitiveAppSdkTrustPolicyGetArgsSchema.parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.getCognitiveAppTrustPolicy(actor, req.appId),
    );
  }
  async cognitiveAppSdkTrustPolicySet(raw: unknown) {
    const req = cognitiveAppSdkTrustPolicySetArgsSchema.parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.setCognitiveAppTrustPolicy(actor, req),
    );
  }
  async cognitiveAppSdkPrivacyProjectionRead(raw: unknown) {
    const req = cognitiveAppSdkPrivacyProjectionReadArgsSchema.parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.readCognitiveAppPrivacyProjection(actor, req),
    );
  }
  async cognitiveAppSdkAsyncJobsList(raw: unknown) {
    const req = cognitiveAppSdkAsyncJobsListArgsSchema.parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.listCognitiveAppAsyncJobs(actor, req),
    );
  }
  async cognitiveAppSdkAsyncJobsGet(raw: unknown) {
    const req = cognitiveAppSdkAsyncJobGetArgsSchema.parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.getCognitiveAppAsyncJob(actor, req.jobId),
    );
  }
  async cognitiveAppSdkAsyncJobsCancel(raw: unknown) {
    const req = cognitiveAppSdkAsyncJobCancelArgsSchema.parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.requestCancelCognitiveAppAsyncJob(actor, req.jobId),
    );
  }
  async cognitiveAppBlobBeginUpload(raw: unknown) {
    const req = cognitiveAppBlobBeginUploadArgsSchema.parse(raw);
    const domain = this.options.cognitiveApps;
    if (!domain?.blobs) throw new ApplicationUnavailable("应用二进制存储不可用。");
    const blobs = domain.blobs;
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) =>
        blobs.beginUpload(actor, req, (work) =>
          domain.authority.withSession(
            this.access,
            () => {},
            work,
            this.authContext?.collaborator,
          ),
        ),
      this.authContext?.collaborator,
    );
  }
  async cognitiveAppBlobOpenReadUrl(raw: unknown) {
    const req = cognitiveAppBlobKeyArgsSchema.parse(raw);
    const domain = this.options.cognitiveApps;
    if (!domain?.blobs) throw new ApplicationUnavailable("应用二进制存储不可用。");
    const blobs = domain.blobs;
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) =>
        blobs.openReadToken(actor, req, (work) =>
          domain.authority.withSession(
            this.access,
            () => {},
            work,
            this.authContext?.collaborator,
          ),
        ),
      this.authContext?.collaborator,
    );
  }
  async cognitiveAppBlobList(raw: unknown) {
    const req = cognitiveAppBlobListArgsSchema.parse(raw);
    const domain = this.options.cognitiveApps;
    if (!domain?.blobs) throw new ApplicationUnavailable("应用二进制存储不可用。");
    const blobs = domain.blobs;
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => blobs.listBlobs(actor, req),
      this.authContext?.collaborator,
    );
  }
  async cognitiveAppBlobStat(raw: unknown) {
    const req = cognitiveAppBlobKeyArgsSchema.parse(raw);
    const domain = this.options.cognitiveApps;
    if (!domain?.blobs) throw new ApplicationUnavailable("应用二进制存储不可用。");
    const blobs = domain.blobs;
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => blobs.statBlob(actor, req),
      this.authContext?.collaborator,
    );
  }
  async cognitiveAppBlobDelete(raw: unknown) {
    const req = cognitiveAppBlobKeyArgsSchema.parse(raw);
    const domain = this.options.cognitiveApps;
    if (!domain?.blobs) throw new ApplicationUnavailable("应用二进制存储不可用。");
    const blobs = domain.blobs;
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => blobs.deleteBlob(actor, req),
      this.authContext?.collaborator,
    );
  }
  async cognitiveAppSdkTransportConfigGet(raw: unknown) {
    const req = cognitiveAppSdkTransportConfigGetArgsSchema.parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.getCognitiveAppTransportConfig(actor, req.hostBindingId),
    );
  }
  async cognitiveAppSdkTransportConfigSet(raw: unknown) {
    const req = cognitiveAppSdkTransportConfigSetArgsSchema.parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.setCognitiveAppTransportConfig(actor, req),
    );
  }
  async cognitiveAppSdkPackageInstall(raw: unknown) {
    const prepared = prepareCognitiveAppPackage(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      installCognitiveAppPackage({
        platform,
        cognitiveAppsService: this.options.cognitiveApps?.service,
        ...(this.options.uiPackages?.service
          ? { uiPackages: this.options.uiPackages.service }
          : {}),
        actor,
        prepared,
        mode: "install",
      }),
    );
  }
  private oauthOwnerKey(tenantId: string): string {
    return createHash("sha256")
      .update(
        `${tenantId}\0${this.access.principalId}\0${this.access.actantId}`,
        "utf8",
      )
      .digest("hex");
  }
  async cognitiveAppSdkOAuthStart(raw: unknown) {
    const req = cognitiveAppSdkOAuthStartArgsSchema.parse(raw);
    return this.withPlatformPrivateStore(async (_platform, _actor, tenantId) => {
      const ownerKey = this.oauthOwnerKey(tenantId);
      return this.application.oauthSessions.start({
        ...req,
        ownerKey,
      });
    });
  }
  async cognitiveAppSdkOAuthComplete(raw: unknown) {
    const req = cognitiveAppSdkOAuthCompleteArgsSchema.parse(raw);
    return this.withPlatformPrivateStore(async (platform, actor, tenantId) => {
      const ownerKey = this.oauthOwnerKey(tenantId);
      const { summary } = await this.application.oauthSessions.complete({
        appId: req.appId,
        sessionId: req.sessionId,
        ownerKey,
        callbackInput: req.callbackInput,
      });
      await platform.setAppPrivateStoreEntry(actor, {
        appId: req.appId,
        scopeKey: "__host_oauth__",
        storeKey: "connection",
        allowHostReserved: true,
        valueJson: JSON.stringify(summary),
      });
      return summary;
    });
  }
  async cognitiveAppSdkOAuthStatus(raw: unknown) {
    const req = cognitiveAppSdkOAuthStatusArgsSchema.parse(raw);
    return this.withPlatformPrivateStore(async (platform, actor) => {
      const entry = await platform.getAppPrivateStoreEntry(actor, {
        appId: req.appId,
        scopeKey: "__host_oauth__",
        storeKey: "connection",
        allowHostReserved: true,
      });
      if (!entry) return { connected: false as const };
      try {
        const parsed = JSON.parse(entry.valueJson) as {
          clientId?: string;
          tokenType?: string;
          scope?: string | null;
          expiresIn?: number | null;
          connectedAt?: string;
        };
        return {
          connected: true as const,
          clientId: parsed.clientId ?? "",
          tokenType: parsed.tokenType ?? "Bearer",
          scope: parsed.scope ?? null,
          expiresIn: parsed.expiresIn ?? null,
          connectedAt: parsed.connectedAt ?? entry.updatedAt,
        };
      } catch {
        return { connected: false as const };
      }
    });
  }
  private async resolveWorkspaceCodeGrant(request: {
    projectId: string;
    conversationId?: string;
    grantId: string;
    targetId?: string;
  }) {
    this.active();
    if (request.targetId && this.options.runtime) {
      const bootTarget = await this.options.runtime
        .localFileExecutionNode?.(this.access)
        .catch(() => null);
      if (bootTarget && bootTarget !== request.targetId) {
        throw new DomainError(
          "invalid",
          "远端节点目录操作需要切换到对应连接节点后重试。",
        );
      }
    }
    const files = this.options.localFiles;
    if (!files)
      throw new DomainError("invalid", "工作区文件访问仅在本机桌面应用可用。");
    await this.work((service, actor) =>
      request.conversationId
        ? service.authorizeLocalDirectory(
            actor,
            request.projectId,
            request.conversationId,
            false,
          )
        : service.authorizeLocalFileProject(actor, request.projectId, false),
    );
    this.active();
    return files.resolveWorkspaceDirectoryGrant(
      request.grantId,
      request.projectId,
      request.conversationId,
      this.access,
    );
  }
  async workspaceCodeListDir(raw: unknown) {
    const request = listDirRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    return this.workspaceCodeService.listDir(grant, {
      relativePath: request.relativePath,
      cursor: request.cursor,
      limit: request.limit,
    });
  }
  async workspaceCodeReadFile(raw: unknown) {
    const request = readFileRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    return this.workspaceCodeService.readFile(grant, {
      relativePath: request.relativePath,
      startLine: request.startLine,
      maxLines: request.maxLines,
      maxBytes: request.maxBytes,
    });
  }
  async workspaceCodeWriteFile(raw: unknown) {
    const request = writeFileRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    return this.workspaceCodeService.writeFile(grant, {
      relativePath: request.relativePath,
      content: request.content,
      expectedSha256: request.expectedSha256,
    });
  }
  async workspaceCodeGitStatus(raw: unknown) {
    const request = gitStatusRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    return this.workspaceCodeService.gitStatus(grant, {
      cursor: request.cursor,
      limit: request.limit,
    });
  }
  async workspaceCodeGitDiff(raw: unknown) {
    const request = gitDiffRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    if (request.mode === "turn") {
      if (!request.checkpointId) {
        throw new DomainError("invalid", "查看本轮 Diff 需要提供检查点标识。");
      }
      const checkpoint = this.codeCheckpoints.getById(request.checkpointId);
      if (
        !checkpoint ||
        checkpoint.projectId !== request.projectId ||
        checkpoint.grantId !== request.grantId
      ) {
        throw new DomainError("not_found", "未找到对应的轮次检查点。");
      }
      if (!checkpoint.isGitRepo || !checkpoint.preRef || !checkpoint.postRef) {
        throw new DomainError("invalid", "该轮次没有可用的文件快照 Diff。");
      }
      return this.workspaceCodeService.diffSnapshots(grant, {
        checkpointId: checkpoint.checkpointId,
        preRef: checkpoint.preRef,
        postRef: checkpoint.postRef,
        relativePath: request.relativePath,
        maxBytes: request.maxBytes,
      });
    }
    return this.workspaceCodeService.gitDiff(grant, {
      relativePath: request.relativePath,
      mode: request.mode,
      baseBranch: request.baseBranch,
      maxBytes: request.maxBytes,
    });
  }
  async workspaceCodeListWorktrees(raw: unknown) {
    const request = listWorktreesRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    const authorizedGrants = this.options.localFiles!.allDirectoriesForPrincipal(
      this.access,
    );
    return this.workspaceCodeService.listWorktrees(grant, authorizedGrants);
  }
  async workspaceCodeListWorkspaces(): Promise<CodeWorkspaceList> {
    this.active();
    const files = this.options.localFiles;
    if (!files) return { workspaces: [] };
    const [spaces, projects] = await Promise.all([
      this.work((service, actor) => service.ensurePersonalSpaces(actor)),
      this.work((service, actor) => service.listProjects(actor, { limit: 64 })),
    ]);
    this.active();
    const allGrants = files.allDirectoriesForPrincipal(this.access);
    type ScopedGrant = (typeof allGrants)[number] & {
      scope: "project" | "conversation";
    };
    const byProject = new Map<string, ScopedGrant[]>();
    for (const grant of allGrants) {
      if (grant.scope === "principal") continue;
      const scoped: ScopedGrant = { ...grant, scope: grant.scope };
      const list = byProject.get(scoped.projectId) ?? [];
      list.push(scoped);
      byProject.set(scoped.projectId, list);
    }

    const knownIds = new Set(projects.map((p) => p.id));
    const missingIds = [...byProject.keys()]
      .filter((id) => id !== spaces.deskId && !knownIds.has(id))
      .slice(0, 32);
    const extraProjects: (typeof projects)[number][] = [];
    if (missingIds.length > 0) {
      const lookups = await Promise.allSettled(
        missingIds.map((projectId) =>
          this.work((service, actor) =>
            service.getProject(actor, { projectId }),
          ),
        ),
      );
      this.active();
      for (const result of lookups) {
        if (result.status !== "fulfilled") continue;
        const p = result.value;
        if (p.kind !== "project" || p.archivedAt || p.deletedAt) continue;
        extraProjects.push(p);
      }
    }
    const allProjects = [...projects, ...extraProjects];
    this.options.runtime?.syncProjectContextModes(
      allProjects.map((item) => [item.id, item.contextMode ?? "shared"] as const),
    );

    const workspaces: CodeWorkspaceEntry[] = [];
    for (const p of allProjects) {
      if (p.kind !== "project" || p.archivedAt || p.deletedAt) continue;
      const grants = (byProject.get(p.id) ?? []).slice(0, 32);
      if (grants.length === 0) continue;
      workspaces.push({
        kind: "project",
        projectId: p.id,
        projectTitle: p.title,
        contextMode: p.contextMode ?? "shared",
        conversationId: p.id,
        grants: grants.map((g) => ({
          grantId: g.grantId,
          name: g.name,
          path: g.root,
          scope: g.scope,
          projectId: g.projectId,
          conversationId: g.conversationId ?? p.id,
        })),
      });
    }

    const quickGrants = byProject.get(spaces.deskId) ?? [];
    for (const g of quickGrants) {
      if (workspaces.length >= 64) break;
      workspaces.push({
        kind: "quick",
        projectId: spaces.deskId,
        projectTitle: g.name,
        contextMode: "shared",
        conversationId: g.conversationId ?? spaces.dialogueId,
        grants: [
          {
            grantId: g.grantId,
            name: g.name,
            path: g.root,
            scope: g.scope,
            projectId: g.projectId,
            conversationId: g.conversationId ?? spaces.dialogueId,
          },
        ],
      });
    }

    return { workspaces: workspaces.slice(0, 64) };
  }
  async workspaceCodePromoteToProject(
    raw: unknown,
  ): Promise<CodePromoteToProjectResult> {
    this.assertForegroundHuman();
    const request = promoteToProjectRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    const files = this.options.localFiles!;

    let targetProjectId: string;
    let projectTitle: string;
    let contextMode: "shared" | "isolated" = request.contextMode ?? "shared";

    if (request.mode === "create") {
      targetProjectId = `proj-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      projectTitle = request.title?.trim() || grant.name;
      await this.work((service, actor) =>
        service.createProject(actor, {
          commandId: randomUUID(),
          projectId: targetProjectId,
          title: projectTitle,
          contextMode,
        }),
      );
      this.options.runtime?.setProjectContextMode(targetProjectId, contextMode);
    } else {
      if (!request.targetProjectId) {
        throw new DomainError("invalid", "请选择要关联的目标项目。");
      }
      const target = await this.work((service, actor) =>
        service.getProject(actor, { projectId: request.targetProjectId }),
      );
      if (target.kind !== "project" || target.archivedAt || target.deletedAt) {
        throw new DomainError("invalid", "目标项目不可用，无法关联目录。");
      }
      targetProjectId = target.id;
      projectTitle = target.title;
      contextMode = target.contextMode ?? "shared";
      this.options.runtime?.setProjectContextMode(targetProjectId, contextMode);
    }

    const granted = files.authorizeProjectDirectory(
      grant.root,
      targetProjectId,
      this.access,
    );
    if (grant.projectId !== targetProjectId && grant.scope === "conversation") {
      await this.revokeGrantInScope(grant.grantId, grant.projectId, files).catch(
        () => {},
      );
    }
    this.options.runtime?.notifyCodeWorkspaceChange?.();
    return {
      projectId: targetProjectId,
      projectTitle,
      contextMode,
      conversationId: targetProjectId,
      grantId: granted.grantId,
    };
  }
  async workspaceCodeCreateWorktree(
    raw: unknown,
  ): Promise<CodeCreateWorktreeResult> {
    this.assertForegroundHuman();
    const request = createWorktreeRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    const files = this.options.localFiles!;
    const created = await this.workspaceCodeService.createWorktree(grant, {
      branch: request.branch,
      baseRef: request.baseRef,
      destinationPath: request.destinationPath,
      fromCommitRef: request.fromCommitRef,
    });
    const granted =
      request.conversationId && grant.scope === "conversation"
        ? files.authorizeDirectory(
            created.worktreePath,
            request.projectId,
            request.conversationId,
            this.access,
          )
        : files.authorizeProjectDirectory(
            created.worktreePath,
            request.projectId,
            this.access,
          );
    this.options.runtime?.notifyCodeWorkspaceChange?.();
    return {
      grantId: granted.grantId,
      projectId: request.projectId,
      conversationId:
        request.conversationId && grant.scope === "conversation"
          ? request.conversationId
          : null,
      worktree: {
        ...created.worktree,
        grantId: granted.grantId,
      },
    };
  }
  async workspaceCodeRemoveWorktree(
    raw: unknown,
  ): Promise<CodeRemoveWorktreeResult> {
    this.assertForegroundHuman();
    const request = removeWorktreeRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    const files = this.options.localFiles!;
    const authorizedGrants = files.allDirectoriesForPrincipal(this.access);
    const currentList = await this.workspaceCodeService.listWorktrees(
      grant,
      authorizedGrants,
    );
    const target = currentList.worktrees.find(
      (w) => w.worktreeId === request.worktreeId,
    );
    const hasActiveThreads = target
      ? (this.options.runtime?.hasActiveThreadsOnRoot(target.path) ?? false)
      : false;
    const removed = await this.workspaceCodeService.removeWorktree(grant, {
      worktreeId: request.worktreeId,
      force: request.force,
      hasActiveThreads,
    });
    let revokedGrantId: string | null = null;
    for (const candidate of authorizedGrants) {
      if (
        candidate.root === removed.removedPath &&
        candidate.projectId === request.projectId
      ) {
        await this.revokeGrantInScope(
          candidate.grantId,
          candidate.projectId,
          files,
        ).catch(() => {});
        revokedGrantId = candidate.grantId;
      }
    }
    this.options.runtime?.notifyCodeWorkspaceChange?.();
    return {
      removed: removed.removed,
      worktreeId: removed.worktreeId,
      revokedGrantId,
    };
  }
  private detectWorkspaceConflicts(
    grantRoot: string,
    target: {
      checkpointId: string;
      projectId: string;
      conversationId: string;
      inputId: string;
      createdAt: string;
    },
  ): CodeConflictingThread[] {
    if (this.options.runtime) {
      return this.options.runtime.detectConcurrentWorkspaceWriters(grantRoot, target);
    }
    return this.codeCheckpoints
      .listLaterChangesOnGrantRoot({
        grantRoot,
        afterCreatedAt: target.createdAt,
        targetCheckpointId: target.checkpointId,
        excludingInputId: target.inputId,
      })
      .map((row) => ({
        inputId: row.inputId,
        threadId: null,
        title: "后续改动轮次",
        status: "completed" as const,
      }));
  }
  async workspaceCodeListTurnCheckpoints(
    raw: unknown,
  ): Promise<CodeTurnCheckpointPage> {
    this.active();
    const request = listTurnCheckpointsRequestSchema.parse(raw);
    if (!this.options.localFiles) {
      return { items: [], hasMore: false, nextCursor: null };
    }
    await this.work((service, actor) =>
      request.conversationId
        ? service.authorizeLocalDirectory(
            actor,
            request.projectId,
            request.conversationId,
            false,
          )
        : service.authorizeLocalFileProject(actor, request.projectId, false),
    );
    this.active();
    const page = this.codeCheckpoints.listByScope({
      projectId: request.projectId,
      conversationId: request.conversationId,
      grantId: request.grantId,
      cursor: request.cursor,
      limit: request.limit,
    });

    const versionCache = new Map<
      string,
      Map<string, { available: boolean; reason: string | null }>
    >();
    const runtime = this.options.runtime;
    if (runtime) {
      const uniqueSessions = [...new Set(page.items.map((item) => item.sessionId))];
      await Promise.all(
        uniqueSessions.map(async (sessionId) => {
          try {
            const listed = await runtime.listSessionCognitiveVersions(
              sessionId,
              this.access,
              { limit: 64 },
            );
            const map = new Map<
              string,
              { available: boolean; reason: string | null }
            >();
            for (const entry of listed.items) {
              map.set(entry.event_id, {
                available: entry.available,
                reason: entry.unavailable_reason ?? null,
              });
            }
            versionCache.set(sessionId, map);
          } catch {
            // Leave missing when runtime is offline or session has no versions yet
          }
        }),
      );
    }

    const items: CodeTurnCheckpoint[] = [];
    for (const row of page.items) {
      let cognitiveAvailable = false;
      let cognitiveReason: string | null = null;
      if (!runtime) {
        cognitiveReason = "当前环境未连接智能体，仅支持文件快照回滚。";
      } else {
        const sessionMap = versionCache.get(row.sessionId);
        const match = sessionMap?.get(row.rootId);
        if (match) {
          cognitiveAvailable = match.available;
          cognitiveReason = match.reason;
        } else if (sessionMap) {
          try {
            const point = await runtime.inspectSessionCognitiveVersion(
              row.sessionId,
              this.access,
              row.inputId,
              row.rootId,
            );
            cognitiveAvailable = point.available;
            cognitiveReason = point.unavailable_reason ?? null;
          } catch {
            cognitiveReason = "该轮次已超过最近 256 步或 30 天认知版本保留窗口。";
          }
        } else {
          cognitiveReason = "暂无法读取该轮次的认知版本状态（可仅回滚文件）。";
        }
      }

      const conflicts = this.detectWorkspaceConflicts(row.grantRoot, row);
      items.push({
        checkpointId: row.checkpointId,
        projectId: row.projectId,
        conversationId: row.conversationId,
        sessionId: row.sessionId,
        contextId: row.contextId,
        inputId: row.inputId,
        rootId: row.rootId,
        grantId: row.grantId,
        isGitRepo: row.isGitRepo,
        hasChanges:
          Boolean(row.postTreeOid) && row.preTreeOid !== row.postTreeOid,
        filesChanged: row.filesChanged,
        addedLines: row.addedLines,
        removedLines: row.removedLines,
        cognitiveAvailable,
        cognitiveReason,
        concurrentConflict: conflicts.length > 0,
        conflictingThreads: conflicts,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      });
    }

    return {
      items,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    };
  }
  async workspaceCodeTurnDiffFiles(raw: unknown) {
    const request = turnDiffFilesRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    const checkpoint = this.codeCheckpoints.getById(request.checkpointId);
    if (
      !checkpoint ||
      checkpoint.projectId !== request.projectId ||
      checkpoint.grantId !== request.grantId
    ) {
      throw new DomainError("not_found", "未找到对应的轮次检查点。");
    }
    if (!checkpoint.isGitRepo || !checkpoint.preRef || !checkpoint.postRef) {
      return {
        grantId: grant.grantId,
        checkpointId: checkpoint.checkpointId,
        isGitRepo: checkpoint.isGitRepo,
        entries: [],
        hasMore: false,
        nextCursor: null,
      };
    }
    return this.workspaceCodeService.listSnapshotChangedFiles(grant, {
      checkpointId: checkpoint.checkpointId,
      preRef: checkpoint.preRef,
      postRef: checkpoint.postRef,
      cursor: request.cursor,
      limit: request.limit,
    });
  }
  async workspaceCodeRewindTurn(raw: unknown): Promise<CodeRewindTurnResult> {
    this.assertForegroundHuman();
    const request = rewindTurnRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    const files = this.options.localFiles!;
    const checkpoint = this.codeCheckpoints.getById(request.checkpointId);
    if (
      !checkpoint ||
      checkpoint.projectId !== request.projectId ||
      checkpoint.grantId !== request.grantId
    ) {
      throw new DomainError("not_found", "未找到指定的轮次检查点。");
    }

    const existingBackup = this.codeCheckpoints.getBackupByCommandId(
      request.commandId,
    );
    if (existingBackup) {
      return {
        ok: true,
        mode: existingBackup.mode,
        backupId: existingBackup.backupId,
        rewoundSessionId: existingBackup.rewoundSessionId,
        message: "已完成回滚（幂等重放）。",
      };
    }

    const runtime = this.options.runtime;
    const conflicts = this.detectWorkspaceConflicts(grant.root, checkpoint);
    if (
      (request.mode === "dual" || request.mode === "files-only") &&
      conflicts.length > 0
    ) {
      return {
        ok: false,
        mode: request.mode,
        conflictForkRequired: true,
        conflictingThreads: conflicts,
        message:
          "检测到当前工作区存在其他并发线程或后续修改，原地回滚已被安全拦截，请改用「从此步分叉」。",
      };
    }

    const backupId = `bkp-${randomUUID()}`;
    const backupRefName = `${BACKUP_REF_PREFIX}${backupId}`;
    const now = new Date().toISOString();

    if (request.mode === "files-only") {
      if (!checkpoint.isGitRepo || !checkpoint.preRef) {
        throw new DomainError("invalid", "该目录不是 Git 仓库，没有文件快照可供回滚。");
      }
      const backup = await this.workspaceCodeService.restoreSnapshot(
        grant.root,
        checkpoint.preRef,
        backupRefName,
      );
      this.codeCheckpoints.insertBackup({
        backupId,
        commandId: request.commandId,
        projectId: request.projectId,
        conversationId: checkpoint.conversationId,
        sourceSessionId: checkpoint.sessionId,
        rewoundSessionId: null,
        grantId: grant.grantId,
        grantRoot: grant.root,
        backupRef: backup.backupRef,
        backupTreeOid: backup.backupTreeOid,
        targetCheckpointId: checkpoint.checkpointId,
        mode: "files-only",
        createdAt: now,
        undoneAt: null,
      });
      runtime?.notifyCodeWorkspaceChange?.();
      return {
        ok: true,
        mode: "files-only",
        backupId,
        message: "已将工作区文件恢复到此轮开始前，并保留安全备份。",
      };
    }

    if (request.mode === "dual") {
      if (!runtime) {
        throw new DomainError("invalid", "智能体尚未连接，无法执行双轨认知回滚。");
      }
      // Atomic order: rewind Runtime cognitive line first so file system stays untouched on rejection.
      const receipt = await runtime.rewindSessionCognitiveVersion(
        checkpoint.sessionId,
        this.access,
        {
          clientMessageId: checkpoint.inputId,
          eventId: checkpoint.rootId,
          commandId: request.commandId,
          summarizeExternalMaterial: true,
        },
      );
      let backupRef = "none";
      let backupTreeOid = "none";
      if (checkpoint.isGitRepo && checkpoint.preRef) {
        const backup = await this.workspaceCodeService.restoreSnapshot(
          grant.root,
          checkpoint.preRef,
          backupRefName,
        );
        backupRef = backup.backupRef;
        backupTreeOid = backup.backupTreeOid;
      }
      this.codeCheckpoints.insertBackup({
        backupId,
        commandId: request.commandId,
        projectId: request.projectId,
        conversationId: checkpoint.conversationId,
        sourceSessionId: checkpoint.sessionId,
        rewoundSessionId: receipt.session_id,
        grantId: grant.grantId,
        grantRoot: grant.root,
        backupRef,
        backupTreeOid,
        targetCheckpointId: checkpoint.checkpointId,
        mode: "dual",
        createdAt: now,
        undoneAt: null,
      });
      const sharedDefault =
        request.conversationId !== undefined &&
        request.projectId !== request.conversationId;
      runtime.adoptRewoundSession({
        projectId: request.projectId,
        conversationId: checkpoint.conversationId,
        sharedDefault,
        sessionId: receipt.session_id,
        contextId: receipt.context_id,
      });
      return {
        ok: true,
        mode: "dual",
        backupId,
        rewoundSessionId: receipt.session_id,
        rewoundContextId: receipt.context_id,
        message: checkpoint.isGitRepo
          ? "已将认知记忆与工作区文件一并回滚到此步前。"
          : "已回滚认知记忆（当前非 Git 目录，文件保持原样）。",
      };
    }

    // mode === "fork": isolate into a new Worktree + isolated project without touching original files or conversation
    if (!checkpoint.isGitRepo || !checkpoint.preRef) {
      throw new DomainError("invalid", "当前目录不是 Git 仓库，无法创建 Worktree 分叉。");
    }
    const branchName =
      request.forkBranch?.trim() ||
      `fork-${checkpoint.inputId.slice(0, 8)}-${randomUUID().slice(0, 4)}`;
    const createdWt = await this.workspaceCodeService.createWorktree(grant, {
      branch: branchName,
      destinationPath: request.forkDestinationPath,
      fromCommitRef: checkpoint.preRef,
    });
    const newProjectId = `proj-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    await this.work((service, actor) =>
      service.createProject(actor, {
        commandId: request.commandId,
        projectId: newProjectId,
        title: branchName,
        contextMode: "isolated",
      }),
    );
    runtime?.setProjectContextMode(newProjectId, "isolated");
    const newGrant = files.authorizeProjectDirectory(
      createdWt.worktreePath,
      newProjectId,
      this.access,
    );

    let rewoundSessionId: string | null = null;
    let rewoundContextId: string | null = null;
    if (runtime) {
      try {
        const receipt = await runtime.rewindSessionCognitiveVersion(
          checkpoint.sessionId,
          this.access,
          {
            clientMessageId: checkpoint.inputId,
            eventId: checkpoint.rootId,
            commandId: request.commandId,
            title: branchName,
            summarizeExternalMaterial: true,
          },
        );
        rewoundSessionId = receipt.session_id;
        rewoundContextId = receipt.context_id;
        runtime.adoptRewoundSession({
          projectId: newProjectId,
          conversationId: newProjectId,
          sharedDefault: false,
          sessionId: receipt.session_id,
          contextId: receipt.context_id,
        });
      } catch {
        // Degrade gracefully when cognitive point is expired or Runtime unavailable
      }
    }
    runtime?.notifyCodeWorkspaceChange?.();
    return {
      ok: true,
      mode: "fork",
      rewoundSessionId,
      rewoundContextId,
      newProjectId,
      newConversationId: newProjectId,
      newGrantId: newGrant.grantId,
      forkBranch: branchName,
      message: rewoundSessionId
        ? `已分叉至独立项目与 Worktree（${branchName}），原工作区与对话保持不变。`
        : `已在 Worktree（${branchName}）分叉代码状态（认知版本暂不可用）。`,
    };
  }
  async workspaceCodeUndoRewind(raw: unknown): Promise<CodeUndoRewindResult> {
    this.assertForegroundHuman();
    const request = undoRewindRequestSchema.parse(raw);
    const backup = this.codeCheckpoints.getBackup(request.backupId);
    if (!backup) {
      throw new DomainError("not_found", "未找到对应的回滚备份。");
    }
    if (backup.undoneAt) {
      throw new DomainError("conflict", "该安全备份已经撤销过了。");
    }
    const grant = await this.resolveWorkspaceCodeGrant({
      projectId: backup.projectId,
      conversationId:
        backup.conversationId && backup.conversationId !== backup.projectId
          ? backup.conversationId
          : undefined,
      grantId: backup.grantId,
    });
    if (grant.root !== backup.grantRoot) {
      throw new DomainError("conflict", "原目录授权路径已变更，无法撤销回滚。");
    }

    if (backup.backupRef !== "none") {
      const undoRef = `${BACKUP_REF_PREFIX}undo-${randomUUID()}`;
      await this.workspaceCodeService.restoreSnapshot(
        grant.root,
        backup.backupRef,
        undoRef,
      );
    }
    if (backup.mode === "dual" && this.options.runtime) {
      const sharedDefault = backup.projectId !== backup.conversationId;
      this.options.runtime.restoreRewoundRoute({
        projectId: backup.projectId,
        conversationId: backup.conversationId,
        sharedDefault,
        previousSessionId: backup.sourceSessionId,
        previousContextId:
          this.options.runtime.resolveSessionRoute(
            backup.projectId,
            backup.conversationId,
            sharedDefault,
          ).contextId,
      });
    }
    this.codeCheckpoints.markBackupUndone(
      backup.backupId,
      new Date().toISOString(),
    );
    this.options.runtime?.notifyCodeWorkspaceChange?.();
    return {
      restored: true,
      backupId: backup.backupId,
      grantId: backup.grantId,
    };
  }
  async workspaceCodeRevertFile(raw: unknown) {
    this.assertForegroundHuman();
    const request = revertFileRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    const res = await this.workspaceCodeService.revertFile(grant, {
      relativePath: request.relativePath,
      commandId: request.commandId,
    });
    this.options.runtime?.notifyCodeWorkspaceChange?.();
    return res;
  }
  async workspaceCodeRevertHunk(raw: unknown) {
    this.assertForegroundHuman();
    const request = revertHunkRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    const res = await this.workspaceCodeService.revertHunk(grant, {
      relativePath: request.relativePath,
      hunkIndex: request.hunkIndex,
      expectedSha256: request.expectedSha256,
    });
    this.options.runtime?.notifyCodeWorkspaceChange?.();
    return res;
  }
  async workspaceCodeDetectVerifyCommands(raw: unknown) {
    const request = detectVerifyCommandsRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    return this.workspaceCodeService.detectVerifyCommands(grant);
  }
  async workspaceCodeRunVerifyCommand(raw: unknown) {
    this.assertForegroundHuman();
    const request = runVerifyCommandRequestSchema.parse(raw);
    const grant = await this.resolveWorkspaceCodeGrant(request);
    return this.workspaceCodeService.runVerifyCommand(grant, {
      command: request.command,
      timeoutMs: request.timeoutMs,
    });
  }
  async workspaceCodeCleanupCheckpoints(raw: unknown) {
    this.assertForegroundHuman();
    const request = cleanupCheckpointsRequestSchema.parse(raw);
    let grantRoot: string | undefined;
    if (request.grantId) {
      const grant = await this.resolveWorkspaceCodeGrant({
        projectId: request.projectId,
        conversationId: request.conversationId,
        grantId: request.grantId,
      });
      grantRoot = grant.root;
    } else {
      await this.work((service, actor) =>
        service.authorizeLocalFileProject(actor, request.projectId, false),
      );
    }
    return this.workspaceCodeService.cleanupCheckpoints(this.codeCheckpoints, {
      grantRoot,
      maxKeepRefs: request.maxKeepRefs,
      maxAgeDays: request.maxAgeDays,
    });
  }
  async localFiles(raw: unknown, revoke = false) {
    this.active();
    const request = z
      .object({
        projectId: identifier,
        grantId: z.uuid(),
        path: z.string().max(4096).default(""),
      })
      .strict()
      .parse(raw);
    if (!this.options.localFiles)
      throw new DomainError("invalid", "本机文件访问仅在本机桌面应用可用。");
    await this.work((service, actor) =>
      service.authorizeLocalFileProject(actor, request.projectId),
    );
    this.active();
    try {
      return revoke
        ? this.options.localFiles.revoke(
            request.grantId,
            request.projectId,
            this.access,
          )
        : this.options.localFiles.read(
            request.grantId,
            request.path,
            request.projectId,
            this.access,
          );
    } catch (e) {
      if (e instanceof DomainError) throw e;
      throw new DomainError(
        "invalid",
        (e as NodeJS.ErrnoException).code === "ENOENT"
          ? "原文件已移动或删除，请重新打开。"
          : e instanceof Error
            ? e.message
            : "读取原文件失败。",
      );
    }
  }
  private async assertLocalDocumentAccess(options?: {
    projectId?: string;
    writeProject?: boolean;
  }) {
    this.active();
    if (!this.options.localFiles) {
      throw new DomainError("invalid", "本机文件访问仅在本机桌面应用可用。");
    }
    const principalId = this.access.principalId;
    if (
      !principalId ||
      principalId.startsWith("collab_") ||
      principalId.startsWith("shmem_")
    ) {
      throw new DomainError("forbidden", "当前身份无权访问本机文件。");
    }
    if (options?.projectId) {
      await this.work((service, actor) =>
        service.authorizeLocalFileProject(
          actor,
          options.projectId!,
          Boolean(options.writeProject),
        ),
      );
      this.active();
    }
    return {
      centerId: this.store.identity(),
      principalId,
    };
  }
  async localDocumentOpenById(raw: unknown) {
    const request = z
      .object({ localDocId: z.uuid() })
      .strict()
      .parse(raw);
    const scope = await this.assertLocalDocumentAccess();
    const existing = this.application.localDocuments.findById(
      scope,
      request.localDocId,
    );
    if (!existing) {
      throw new DomainError("not_found", "未找到该本机文件记录。");
    }
    await this.assertLocalDocumentAccess({ projectId: existing.projectId });
    return this.application.localDocumentService.openById(
      scope,
      request.localDocId,
    );
  }
  async localDocumentOpenAuthorizedPath(raw: unknown) {
    const request = z
      .object({
        path: z.string().min(1).max(4096),
        projectId: identifier,
        dirLocalDocId: z.uuid().optional(),
      })
      .strict()
      .parse(raw);
    const scope = await this.assertLocalDocumentAccess({
      projectId: request.projectId,
    });
    const grantRoots = this.options
      .localFiles!.allDirectoriesForPrincipal(this.access)
      .map((g) => g.root);
    const allowed = this.application.localDocumentService.isAuthorizedByExistingDir(
      scope,
      request.path,
      {
        dirLocalDocId: request.dirLocalDocId,
        grantRoots,
      },
    );
    if (!allowed) {
      throw new DomainError(
        "forbidden",
        "该本机路径尚未授权，请通过打开文件或目录对话框选择。",
      );
    }
    try {
      return this.application.localDocumentService.openPath(scope, {
        path: request.path,
        projectId: request.projectId,
      });
    } catch (e) {
      if (e instanceof DomainError) throw e;
      throw new DomainError(
        "invalid",
        e instanceof Error ? e.message : "读取本机文件失败。",
      );
    }
  }
  async localDocumentListDirectory(raw: unknown) {
    const request = z
      .object({
        localDocId: z.uuid().optional(),
        path: z.string().min(1).max(4096).optional(),
        offset: z.number().int().nonnegative().default(0),
        limit: z.number().int().min(1).max(200).default(100),
      })
      .strict()
      .parse(raw);
    const scope = await this.assertLocalDocumentAccess();
    let dirPath: string | undefined;
    let dirLocalDocId = request.localDocId;
    if (request.localDocId) {
      const existing = this.application.localDocuments.findById(
        scope,
        request.localDocId,
      );
      if (!existing) {
        throw new DomainError("not_found", "未找到该本机目录记录。");
      }
      await this.assertLocalDocumentAccess({ projectId: existing.projectId });
      if (existing.entryKind !== "directory") {
        throw new DomainError("invalid", "目标记录不是目录。");
      }
      dirPath = request.path ?? existing.lastKnownPath;
      if (
        request.path &&
        !this.application.localDocumentService.isAuthorizedByExistingDir(
          scope,
          request.path,
          { dirLocalDocId: request.localDocId },
        )
      ) {
        throw new DomainError("forbidden", "目标子目录超出已打开目录范围。");
      }
    } else if (request.path) {
      const grantRoots = this.options
        .localFiles!.allDirectoriesForPrincipal(this.access)
        .map((g) => g.root);
      if (
        !this.application.localDocumentService.isAuthorizedByExistingDir(
          scope,
          request.path,
          { grantRoots },
        )
      ) {
        throw new DomainError("forbidden", "该本机目录尚未授权。");
      }
      dirPath = request.path;
    }
    if (!dirPath) {
      throw new DomainError("invalid", "请指定要浏览的本机目录。");
    }
    try {
      return this.application.localDocumentService.listDirectory(scope, {
        dirPath,
        localDocId: dirLocalDocId,
        offset: request.offset,
        limit: request.limit,
      });
    } catch (e) {
      if (e instanceof DomainError) throw e;
      throw new DomainError(
        "invalid",
        e instanceof Error ? e.message : "读取本机目录失败。",
      );
    }
  }
  async localDocumentWrite(raw: unknown) {
    const request = z
      .object({
        localDocId: z.uuid(),
        content: z.string(),
        expectedSha256: z.string().regex(/^[a-f0-9]{64}$/),
        force: z.boolean().optional(),
      })
      .strict()
      .parse(raw);
    const scope = await this.assertLocalDocumentAccess();
    const existing = this.application.localDocuments.findById(
      scope,
      request.localDocId,
    );
    if (!existing) {
      throw new DomainError("not_found", "未找到该本机文件记录。");
    }
    await this.assertLocalDocumentAccess({ projectId: existing.projectId });
    try {
      const result = this.application.localDocumentService.writeFile(scope, request);
      if (result.status === "written") {
        this.application.notifyLocalDocuments(scope.centerId, scope.principalId);
      }
      return result;
    } catch (e) {
      if (e instanceof DomainError) throw e;
      throw new DomainError(
        "invalid",
        e instanceof Error ? e.message : "保存本机文件失败。",
      );
    }
  }
  async localDocumentRebindConfirm(raw: unknown) {
    const request = z
      .object({
        targetLocalDocId: z.uuid(),
        ephemeralLocalDocId: z.uuid(),
      })
      .strict()
      .parse(raw);
    const scope = await this.assertLocalDocumentAccess();
    const target = this.application.localDocuments.findById(
      scope,
      request.targetLocalDocId,
    );
    const ephemeral = this.application.localDocuments.findById(
      scope,
      request.ephemeralLocalDocId,
    );
    if (!target || !ephemeral) {
      throw new DomainError("not_found", "未找到要关联的本机文件记录。");
    }
    await this.assertLocalDocumentAccess({ projectId: target.projectId });
    if (ephemeral.projectId !== target.projectId) {
      await this.assertLocalDocumentAccess({ projectId: ephemeral.projectId });
    }
    const result = this.application.localDocumentService.rebindDocument(scope, {
      targetLocalDocId: target.localDocId,
      newPath: ephemeral.lastKnownPath,
      ephemeralLocalDocId: ephemeral.localDocId,
    });
    this.application.notifyLocalDocuments(scope.centerId, scope.principalId);
    return result;
  }
  async localDocumentListLibrary(raw: unknown) {
    const request = z
      .object({
        projectId: identifier.optional(),
        fileKind: localFileKindSchema.optional(),
        query: z.string().max(200).optional(),
        starred: z.boolean().optional(),
        archived: z.boolean().optional(),
        tag: z.string().trim().min(1).max(64).optional(),
        cursor: localDocumentsListCursorSchema.optional(),
        limit: z.number().int().min(1).max(100).default(40),
      })
      .strict()
      .parse(raw ?? {});
    const scope = await this.assertLocalDocumentAccess(
      request.projectId ? { projectId: request.projectId } : undefined,
    );
    return this.application.localDocuments.listLibraryPage(scope, request);
  }
  async localDocumentListRecent(raw: unknown) {
    const request = z
      .object({
        projectId: identifier.optional(),
        cursor: localDocumentsListCursorSchema.optional(),
        limit: z.number().int().min(1).max(50).default(20),
      })
      .strict()
      .parse(raw ?? {});
    const scope = await this.assertLocalDocumentAccess(
      request.projectId ? { projectId: request.projectId } : undefined,
    );
    return this.application.localDocuments.listRecentPage(scope, request);
  }
  async localDocumentUpdate(raw: unknown) {
    const request = z
      .object({
        localDocId: z.uuid(),
        inLibrary: z.boolean().optional(),
        starred: z.boolean().optional(),
        pinned: z.boolean().optional(),
        archived: z.boolean().optional(),
        title: z.string().trim().min(1).max(500).optional(),
        projectId: identifier.optional(),
      })
      .strict()
      .parse(raw);
    const scope = await this.assertLocalDocumentAccess();
    const existing = this.application.localDocuments.findById(
      scope,
      request.localDocId,
    );
    if (!existing) {
      throw new DomainError("not_found", "未找到该本机文件记录。");
    }
    await this.assertLocalDocumentAccess({ projectId: existing.projectId });
    if (request.projectId && request.projectId !== existing.projectId) {
      await this.assertLocalDocumentAccess({ projectId: request.projectId });
    }
    const updated = this.application.localDocuments.updateFlags(
      scope,
      request.localDocId,
      request,
    );
    if (!updated) throw new DomainError("not_found", "未找到该本机文件记录。");
    this.application.notifyLocalDocuments(scope.centerId, scope.principalId);
    return updated;
  }
  async localDocumentRemoveFromLibrary(raw: unknown) {
    const request = z
      .object({ localDocId: z.uuid() })
      .strict()
      .parse(raw);
    const scope = await this.assertLocalDocumentAccess();
    const existing = this.application.localDocuments.findById(
      scope,
      request.localDocId,
    );
    if (!existing) throw new DomainError("not_found", "未找到该本机文件记录。");
    await this.assertLocalDocumentAccess({ projectId: existing.projectId });
    const updated = this.application.localDocuments.removeFromLibrary(
      scope,
      request.localDocId,
    );
    if (!updated) throw new DomainError("not_found", "未找到该本机文件记录。");
    this.application.notifyLocalDocuments(scope.centerId, scope.principalId);
    return updated;
  }
  async localDocumentListTags() {
    const scope = await this.assertLocalDocumentAccess();
    return { tags: this.application.localDocuments.listTags(scope) };
  }
  async localDocumentSetTags(raw: unknown) {
    const request = z
      .object({
        localDocId: z.uuid(),
        tags: localDocumentTagsSchema,
      })
      .strict()
      .parse(raw);
    const scope = await this.assertLocalDocumentAccess();
    const existing = this.application.localDocuments.findById(
      scope,
      request.localDocId,
    );
    if (!existing) throw new DomainError("not_found", "未找到该本机文件记录。");
    await this.assertLocalDocumentAccess({ projectId: existing.projectId });
    const updated = this.application.localDocuments.setDocumentTags(
      scope,
      request.localDocId,
      request.tags,
    );
    if (!updated) throw new DomainError("not_found", "未找到该本机文件记录。");
    this.application.notifyLocalDocuments(scope.centerId, scope.principalId);
    return updated;
  }
  async localDocumentListMarks(raw: unknown) {
    const request = z
      .object({
        localDocId: z.uuid(),
        includeDeleted: z.boolean().optional(),
        cursor: localDocumentMarksCursorSchema.optional(),
        limit: z.number().int().min(1).max(100).default(50),
      })
      .strict()
      .parse(raw);
    const scope = await this.assertLocalDocumentAccess();
    const existing = this.application.localDocuments.findById(
      scope,
      request.localDocId,
    );
    if (!existing) {
      throw new DomainError("not_found", "未找到该本机文件记录。");
    }
    await this.assertLocalDocumentAccess({ projectId: existing.projectId });
    return this.application.localDocuments.listMarksPage(
      scope,
      request.localDocId,
      request,
    );
  }
  async localDocumentAddMark(raw: unknown) {
    const request = z
      .object({
        localDocId: z.uuid(),
        color: localMarkColorSchema,
        quote: z.string().trim().min(1).max(30000),
        note: z.string().max(10000).default(""),
        anchorStart: z.number().int().nonnegative(),
        anchorEnd: z.number().int().nonnegative(),
        anchorPrefix: z.string().max(80).default(""),
        anchorSuffix: z.string().max(80).default(""),
        anchorPage: z.number().int().positive().nullable().optional(),
        baseSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
      })
      .strict()
      .parse(raw);
    const scope = await this.assertLocalDocumentAccess();
    const existing = this.application.localDocuments.findById(
      scope,
      request.localDocId,
    );
    if (!existing) throw new DomainError("not_found", "未找到该本机文件记录。");
    await this.assertLocalDocumentAccess({ projectId: existing.projectId });
    const mark = this.application.localDocuments.addMark(
      scope,
      request.localDocId,
      request,
    );
    if (!mark) throw new DomainError("not_found", "未找到该本机文件记录。");
    this.application.notifyLocalDocuments(scope.centerId, scope.principalId);
    return mark;
  }
  async localDocumentUpdateMark(raw: unknown) {
    const request = z
      .object({
        markId: z.uuid(),
        color: localMarkColorSchema.optional(),
        note: z.string().max(10000).optional(),
      })
      .strict()
      .parse(raw);
    const scope = await this.assertLocalDocumentAccess();
    const found = this.application.localDocuments.findMarkById(
      scope,
      request.markId,
    );
    if (!found) throw new DomainError("not_found", "未找到该划线批注。");
    const doc = this.application.localDocuments.findById(
      scope,
      found.localDocId,
    );
    if (!doc) throw new DomainError("not_found", "未找到该本机文件记录。");
    await this.assertLocalDocumentAccess({ projectId: doc.projectId });
    const mark = this.application.localDocuments.updateMark(
      scope,
      request.markId,
      request,
    );
    if (!mark) throw new DomainError("not_found", "未找到该划线批注。");
    this.application.notifyLocalDocuments(scope.centerId, scope.principalId);
    return mark;
  }
  async localDocumentDeleteMark(raw: unknown) {
    const request = z.object({ markId: z.uuid() }).strict().parse(raw);
    const scope = await this.assertLocalDocumentAccess();
    const found = this.application.localDocuments.findMarkById(
      scope,
      request.markId,
    );
    if (!found) throw new DomainError("not_found", "未找到该划线批注。");
    const doc = this.application.localDocuments.findById(
      scope,
      found.localDocId,
    );
    if (!doc) throw new DomainError("not_found", "未找到该本机文件记录。");
    await this.assertLocalDocumentAccess({ projectId: doc.projectId });
    const mark = this.application.localDocuments.deleteMark(
      scope,
      request.markId,
    );
    if (!mark) throw new DomainError("not_found", "未找到该划线批注。");
    this.application.notifyLocalDocuments(scope.centerId, scope.principalId);
    return mark;
  }
  async localDocumentRestoreMark(raw: unknown) {
    const request = z.object({ markId: z.uuid() }).strict().parse(raw);
    const scope = await this.assertLocalDocumentAccess();
    const found = this.application.localDocuments.findMarkById(
      scope,
      request.markId,
    );
    if (!found) throw new DomainError("not_found", "未找到该划线批注。");
    const doc = this.application.localDocuments.findById(
      scope,
      found.localDocId,
    );
    if (!doc) throw new DomainError("not_found", "未找到该本机文件记录。");
    await this.assertLocalDocumentAccess({ projectId: doc.projectId });
    const mark = this.application.localDocuments.restoreMark(
      scope,
      request.markId,
    );
    if (!mark) throw new DomainError("not_found", "未找到该划线批注。");
    this.application.notifyLocalDocuments(scope.centerId, scope.principalId);
    return mark;
  }
  async localDocumentPromote(raw: unknown) {
    const request = z
      .object({
        localDocId: z.uuid(),
        projectId: identifier,
        title: z.string().trim().min(1).max(500).optional(),
        copyMarks: z.boolean().default(true),
      })
      .strict()
      .parse(raw);
    const scope = await this.assertLocalDocumentAccess({
      projectId: request.projectId,
      writeProject: true,
    });
    const sourceDoc = this.application.localDocuments.findById(
      scope,
      request.localDocId,
    );
    if (!sourceDoc) {
      throw new DomainError("not_found", "未找到该本机文件记录。");
    }
    if (sourceDoc.projectId !== request.projectId) {
      await this.assertLocalDocumentAccess({ projectId: sourceDoc.projectId });
    }
    return this.application.localDocumentService.promoteToLibrary(
      scope,
      request,
      async (payload) => {
        if (payload.fileKind === "pdf" && payload.dataBase64) {
          const pdfBytes = Buffer.from(payload.dataBase64, "base64");
          const created = await this.reader((service, actor) =>
            service.import(actor, {
              commandId: randomUUID(),
              projectId: payload.projectId,
              name: payload.title.toLowerCase().endsWith(".pdf")
                ? payload.title
                : `${payload.title}.pdf`,
              bytes: pdfBytes,
            }),
          );
          return {
            artifactId: created.entityId,
            projectId: payload.projectId,
            title: payload.title,
            copiedMarks: 0,
          };
        }
        if (
          payload.fileKind === "markdown" ||
          payload.fileKind === "text" ||
          payload.fileKind === "code" ||
          payload.fileKind === "html"
        ) {
          const rawText = payload.text ?? "";
          let fencePrefixLen = 0;
          let markdown = rawText;
          if (payload.fileKind === "code" || payload.fileKind === "html") {
            let maxTicks = 2;
            const matches = rawText.match(/`+/g);
            if (matches) {
              for (const m of matches) {
                if (m.length > maxTicks) maxTicks = m.length;
              }
            }
            const fence = "`".repeat(maxTicks + 1);
            const lang =
              payload.fileKind === "html"
                ? "html"
                : extname(sourceDoc.lastKnownPath).slice(1).toLowerCase();
            const prefix = `${fence}${lang}\n`;
            fencePrefixLen = prefix.length;
            markdown = `${prefix}${rawText}\n${fence}`;
          }
          const created = await this.document(async (domain, actor) => {
            const result = await createDocument({
              platform: domain.platform,
              objects: domain.objects,
              actor,
              instanceId: domain.instanceIds.objects,
              commandId: randomUUID(),
              objectId: randomUUID(),
              projectId: payload.projectId,
              title: payload.title,
              markdown,
            });
            return {
              contentId: result.contentId,
              revision: 1,
            };
          });
          let copiedMarks = 0;
          if (request.copyMarks && payload.marks.length > 0 && this.options.platformReader) {
            for (const mark of payload.marks) {
              try {
                await this.reader((service, actor) =>
                  service.command(actor, {
                    kind: "add_mark",
                    commandId: randomUUID(),
                    artifactId: created.contentId,
                    revision: created.revision,
                    markKind: mark.note.trim() ? "note" : "highlight",
                    color: mark.color,
                    quote: mark.quote,
                    note: mark.note,
                    location: {
                      sourceId: "body",
                      sectionId: "body",
                      start: mark.anchorStart + fencePrefixLen,
                      end: mark.anchorEnd + fencePrefixLen,
                    },
                  } as never),
                );
                copiedMarks++;
              } catch {
                // Skip individual marks incompatible with target reader format.
              }
            }
          }
          return {
            artifactId: created.contentId,
            projectId: payload.projectId,
            title: payload.title,
            copiedMarks,
          };
        }
        throw new DomainError(
          "invalid",
          "此文件类型暂不支持直接收入资料库，请使用「导入资料」。",
        );
      },
    );
  }
  async localDocumentWatch(raw: unknown) {
    const request = z
      .object({
        subscriptionId: z.string().min(1).max(128),
        localDocId: z.uuid(),
      })
      .strict()
      .parse(raw);
    const scope = await this.assertLocalDocumentAccess();
    const existing = this.application.localDocuments.findById(
      scope,
      request.localDocId,
    );
    if (!existing) throw new DomainError("not_found", "未找到该本机文件记录。");
    await this.assertLocalDocumentAccess({ projectId: existing.projectId });
    const key = `${scope.centerId}:${scope.principalId}:${request.subscriptionId}`;
    this.application.localDocumentService.watchDocument(
      scope,
      key,
      request.localDocId,
      (event) => {
        this.application.notifyLocalDocuments(
          scope.centerId,
          scope.principalId,
          event,
        );
      },
    );
    return { watching: true };
  }
  async localDocumentUnwatch(raw: unknown) {
    const request = z
      .object({ subscriptionId: z.string().min(1).max(128) })
      .strict()
      .parse(raw);
    const scope = await this.assertLocalDocumentAccess();
    const key = `${scope.centerId}:${scope.principalId}:${request.subscriptionId}`;
    this.application.localDocumentService.unwatch(key);
    return { watching: false };
  }
  async localDocumentEvents(raw: unknown) {
    const request = z
      .object({ afterSeq: z.number().int().nonnegative().default(0) })
      .strict()
      .parse(raw ?? {});
    const scope = await this.assertLocalDocumentAccess();
    return this.application.readLocalDocumentEvents(
      scope.centerId,
      scope.principalId,
      request.afterSeq,
    );
  }
  private uiPackages() {
    this.active();
    const domain = this.options.uiPackages;
    if (!domain) throw new ApplicationUnavailable("应用包 Store 尚未配置。");
    return domain;
  }
  listUiPackages() {
    const domain = this.uiPackages();
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      async (actor) =>
        (await domain.service.list(actor)).map((entry) => ({
          header: entry.header,
          installedAt: entry.installedAt,
          ...(entry.cognitive
            ? { cognitive: { definitionHash: entry.cognitive.definitionHash } }
            : {}),
        })),
    );
  }
  installUiPackage(raw: unknown) {
    const request = z
      .object({
        commandId: identifier,
        manifest: z.unknown(),
      })
      .strict()
      .parse(raw);
    const domain = this.uiPackages();
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) =>
        domain.service.install(actor, request.commandId, request.manifest),
    );
  }
  uninstallUiPackage(raw: unknown) {
    const request = z
      .object({
        commandId: identifier,
        appId: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/),
        version: z.string().max(100).regex(/^\d+\.\d+\.\d+$/),
      })
      .strict()
      .parse(raw);
    const domain = this.uiPackages();
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) =>
        domain.service.uninstall(
          actor,
          request.commandId,
          request.appId,
          request.version,
        ),
    );
  }
  applicationView(raw: unknown) {
    const value = z
      .string()
      .regex(/^[a-z][a-z0-9.-]{2,80}@\d+\.\d+\.\d+$/)
      .parse(raw);
    const at = value.lastIndexOf("@");
    const domain = this.uiPackages();
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      async (actor) => {
        const manifest = await domain.service.read(
          actor,
          value.slice(0, at),
          value.slice(at + 1),
        );
        if (manifest.ui.type !== "sandbox")
          throw new DomainError("invalid", "不是独立应用界面。");
        return manifest.ui.html;
      },
    );
  }
  async models() {
    this.active();
    if (!this.options.runtime)
      throw new DomainError(
        "invalid",
        "Agent 尚未连接，暂时无法读取可用模型。",
      );
    const result = await this.options.runtime.as(this.access, () =>
      this.options.runtime!.models(),
    );
    this.active();
    return result;
  }
  readComposerPreferences() {
    this.active();
    const stored = this.store.serviceState(
      `composer-preferences:${this.access.principalId}`,
    );
    if (stored != null) return sharedComposerPreferencesSchema.parse(stored);
    return sharedComposerPreferencesSchema.parse({
      ...defaultSharedComposerPreferences,
      sync: {
        ...defaultSharedComposerPreferences.sync,
        approval: this.canChooseRequestApproval(),
      },
    });
  }
  updateComposerPreferences(raw: unknown) {
    const request = composerPreferencesPatchSchema.parse(raw);
    if (request.field === "approval" && !this.canChooseRequestApproval())
      throw new DomainError("forbidden", "当前身份不能同步审批方式。");
    const current = this.readComposerPreferences();
    if (current.revision !== request.expectedRevision)
      throw new DomainError("conflict", "同步偏好已在另一端更新，请重试。");
    const { field, enabled, values } = request;
    if (enabled === undefined && !current.sync[field])
      throw new DomainError("conflict", "这项偏好已关闭同步。");
    const next = sharedComposerPreferencesSchema.parse({
      revision: current.revision + 1,
      sync: enabled === undefined ? current.sync : { ...current.sync, [field]: enabled },
      values: { ...current.values, ...values },
    });
    if (!this.store.replaceComposerPreferences(
      `composer-preferences:${this.access.principalId}`,
      current.revision,
      next,
    ))
      throw new DomainError("conflict", "同步偏好已在另一端更新，请重试。");
    this.application.notifyComposerPreferences(this.access.principalId);
    if (field === "approval" && this.canChooseRequestApproval()) {
      try {
        const runtime = this.runtime();
        void runtime
          .syncPrincipalPolicy(
            this.access,
            next.sync.approval ? (next.values.approval ?? null) : null,
          )
          .catch(() => {});
      } catch {
        // Runtime may not be configured in offline/isolated workspaces.
      }
    }
    return next;
  }
  async readPrincipalAuthority() {
    this.active();
    const prefs = this.readComposerPreferences();
    const canManage =
      !this.authContext?.collaborator &&
      this.authContext?.authMode !== "bearer" &&
      this.canChooseRequestApproval();
    const files = this.options.localFiles;
    const directories = files ? files.principalDirectories(this.access) : [];
    let runtime: RuntimeBridge | undefined;
    try {
      runtime = this.runtime();
    } catch {
      runtime = undefined;
    }
    const [principalPolicy, leasesPage] = await Promise.all([
      runtime && typeof runtime.readPrincipalPolicy === "function"
        ? runtime.readPrincipalPolicy(this.access).catch(() => null)
        : Promise.resolve(null),
      runtime && typeof runtime.listPrincipalCapabilityLeases === "function"
        ? runtime
            .listPrincipalCapabilityLeases(this.access, {
              activeOnly: true,
              limit: 20,
            })
            .catch(() => null)
        : Promise.resolve(null),
    ]);
    this.active();
    return {
      canManage,
      approvalMode: prefs.values.approval ?? "request_approval",
      syncApproval: prefs.sync.approval,
      preferencesRevision: prefs.revision,
      principalPolicy,
      directories,
      desktopDirectoryPickerSupported: Boolean(files),
      leasesSupported: Boolean(leasesPage?.supported),
      activeLeasesPreview: leasesPage?.supported ? leasesPage.leases : [],
      hasMoreLeases: Boolean(leasesPage?.supported && leasesPage.hasMore),
      nextLeaseCursor: leasesPage?.supported ? leasesPage.nextCursor : null,
    };
  }
  async updatePrincipalAuthorityPolicy(raw: unknown) {
    this.assertForegroundHuman();
    if (!this.canChooseRequestApproval())
      throw new DomainError("forbidden", "当前身份不能修改默认审批策略。");
    const request = z
      .object({
        mode: z.enum(["request_approval", "auto_review", "full_access"]),
        expectedRevision: z.number().int().nonnegative().optional(),
        revokePrincipalLeases: z.boolean().optional(),
      })
      .strict()
      .parse(raw);
    let runtime: RuntimeBridge | undefined;
    try {
      runtime = this.runtime();
    } catch {
      runtime = undefined;
    }
    const updated = await updateOwnerComposerApprovalPreference({
      store: this.store,
      principalId: this.access.principalId,
      approval: request.mode,
      expectedRevision: request.expectedRevision,
      notify: (principalId) =>
        this.application.notifyComposerPreferences(principalId),
      syncRuntime: runtime
        ? async (approval) => {
            await runtime!
              .syncPrincipalPolicy(this.access, approval, {
                revokePrincipalLeases: request.revokePrincipalLeases,
              })
              .catch(() => {});
          }
        : undefined,
    });
    return {
      approvalMode: updated.approval,
      syncApproval: true,
      preferencesRevision: updated.revision,
    };
  }
  async listPrincipalAuthorityLeases(raw: unknown) {
    this.active();
    const request = z
      .object({
        activeOnly: z.boolean().optional(),
        cursor: z.string().min(1).max(2048).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      })
      .strict()
      .parse(raw ?? {});
    const runtime = this.runtime();
    return runtime.listPrincipalCapabilityLeases(this.access, {
      activeOnly: request.activeOnly ?? true,
      cursor: request.cursor,
      limit: request.limit ?? 20,
    });
  }
  async revokePrincipalAuthorityLease(raw: unknown) {
    this.assertForegroundHuman();
    const request = z
      .object({
        leaseId: z.string().min(1).max(200),
        expectedRevision: z.number().int().nonnegative(),
        reason: z.string().min(1).max(200).optional(),
      })
      .strict()
      .parse(raw);
    const runtime = this.runtime();
    return runtime.revokePrincipalCapabilityLease(
      request.leaseId,
      request.expectedRevision,
      this.access,
      request.reason ?? "revoked_by_principal_settings",
    );
  }
  async revokeAllPrincipalAuthorityLeases(raw: unknown) {
    this.assertForegroundHuman();
    const request = z
      .object({
        reason: z.string().min(1).max(200).optional(),
      })
      .strict()
      .parse(raw ?? {});
    const runtime = this.runtime();
    return runtime.revokePrincipalCapabilityLeases(
      this.access,
      request.reason ?? "revoked_all_by_principal_settings",
    );
  }
  async revokePrincipalAuthorityDirectory(raw: unknown) {
    this.assertForegroundHuman();
    const files = this.options.localFiles;
    if (!files)
      throw new DomainError("invalid", "全局读写目录仅在本机桌面应用可用。");
    const request = z
      .object({
        grantId: z.string().uuid(),
      })
      .strict()
      .parse(raw);
    await this.runtime().removeDirectorySelection(
      request.grantId,
      this.access,
      () => {
        this.active();
        files.revokePrincipalDirectory(request.grantId, this.access);
      },
    );
    return files.principalDirectories(this.access);
  }
  async readSessionPermissions(raw: unknown) {
    this.active();
    const scope = sessionPermissionsReadSchema.parse(raw);
    const runtime = this.runtime();
    const result = await runtime.as(this.access, () =>
      runtime.readSessionPermissions(scope, this.access, () => this.active()),
    );
    this.active();
    return result;
  }
  async updateSessionPermissions(raw: unknown) {
    this.active();
    const request = sessionPermissionsUpdateSchema.parse(raw);
    const runtime = this.runtime();
    if (
      this.options.identity ||
      runtime.teamIdentity ||
      this.access.principalId !== localAccess.principalId ||
      this.access.actantId !== localAccess.actantId
    )
      throw new DomainError(
        "forbidden",
        "审批方式只能由本机本人调整；团队与远端会话暂为只读。",
      );
    // Use the exact current Human message route authority, not possession of
    // a Runtime operator token or a read grant, before changing this Session.
    const authorizeWrite = async () => {
      this.active();
      await this.work((service, actor) =>
        service.authorizeLocalDirectory(
          actor,
          request.projectId,
          request.conversationId,
          true,
        ),
      );
      this.active();
    };
    const result = await runtime.as(this.access, () =>
      runtime.updateSessionPermissions(request, this.access, authorizeWrite),
    );
    this.active();
    return result;
  }
  async readSessionEvaluation(raw: unknown) {
    this.active();
    const scope = sessionEvaluationScopeSchema.parse(raw);
    const runtime = this.runtime();
    const result = await runtime.as(this.access, () =>
      runtime.readSessionEvaluation(scope, this.access, () => this.active()),
    );
    this.active();
    return result;
  }
  async renameSessionTarget(raw: unknown) {
    const request = renameSessionTargetSchema.parse(raw);
    const runtime = this.runtime();
    if (
      this.options.identity ||
      runtime.teamIdentity ||
      this.access.principalId !== localAccess.principalId ||
      this.access.actantId !== localAccess.actantId
    ) {
      throw new DomainError("forbidden", "当前身份不能重命名执行节点。");
    }
    const authorizeWrite = async () => {
      this.active();
      await this.work((service, actor) =>
        service.authorizeLocalDirectory(
          actor,
          request.projectId,
          request.conversationId,
          true,
        ),
      );
      this.active();
    };
    return runtime.as(this.access, () =>
      runtime.renameSessionTarget(request, this.access, authorizeWrite),
    );
  }
  async readSessionContextBudget(raw: unknown) {
    this.active();
    const request = sessionContextBudgetReadSchema.parse(raw);
    const runtime = this.runtime();
    const result = await runtime.as(this.access, () =>
      runtime.readSessionContextBudget(request, this.access, () => this.active()),
    );
    this.active();
    return result;
  }
  async updateSessionContextBudget(raw: unknown) {
    this.active();
    const request = sessionContextBudgetUpdateSchema.parse(raw);
    const runtime = this.runtime();
    if (
      this.options.identity ||
      runtime.teamIdentity ||
      this.access.principalId !== localAccess.principalId ||
      this.access.actantId !== localAccess.actantId
    )
      throw new DomainError(
        "forbidden",
        "共享上下文容量只能由本机本人调整；团队与远端为只读。",
      );
    const authorizeWrite = async () => {
      this.active();
      await this.work((service, actor) =>
        service.authorizeLocalDirectory(
          actor,
          request.projectId,
          request.conversationId,
          true,
        ),
      );
      this.active();
    };
    const result = await runtime.as(this.access, () =>
      runtime.updateSessionContextBudget(
        request,
        this.access,
        authorizeWrite,
        () => this.active(),
      ),
    );
    this.active();
    return result;
  }
  async updateSessionEvaluation(raw: unknown) {
    this.active();
    const request = sessionEvaluationUpdateSchema.parse(raw);
    const runtime = this.runtime();
    if (
      this.options.identity ||
      runtime.teamIdentity ||
      this.access.principalId !== localAccess.principalId ||
      this.access.actantId !== localAccess.actantId
    )
      throw new DomainError(
        "forbidden",
        "会话模型只能由本机本人调整；团队与远端暂为只读。",
      );
    const authorizeWrite = async () => {
      this.active();
      await this.work((service, actor) =>
        service.authorizeLocalDirectory(
          actor,
          request.projectId,
          request.conversationId,
          true,
        ),
      );
      this.active();
    };
    const result = await runtime.as(this.access, () =>
      runtime.updateSessionEvaluation(request, this.access, authorizeWrite),
    );
    this.active();
    return result;
  }
  async asset(raw: unknown, attachment = false, rawSource?: unknown) {
    this.active();
    const id = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(raw);
    const source =
      rawSource === undefined
        ? undefined
        : z
            .object({
              projectId: z.string().min(1).max(200),
              conversationId: z.string().min(1).max(200),
              inputId: z.string().min(1).max(200),
            })
            .strict()
            .parse(rawSource);
    if (source && !attachment)
      throw new DomainError("invalid", "图片资源不接受消息来源参数。");
    const readAccepted = async () => {
      if (!source) return null;
      if (!this.options.runtime)
        throw new DomainError("not_found", "附件不存在或无权访问。");
      return this.options.runtime.platformAcceptedAttachment(
        source,
        this.access,
        source.inputId,
        id,
      );
    };
    if (attachment && this.options.messageAttachments) {
      const domain = this.options.messageAttachments;
      try {
        return await domain.authority.withSession(
          this.access,
          () => this.active(),
          (actor) => domain.service.readOwned(actor, id),
        );
      } catch (error) {
        if (!(error instanceof DomainError) || error.code !== "not_found")
          throw error;
        const accepted = await readAccepted();
        if (accepted) return accepted;
        if (source)
          throw new DomainError("not_found", "附件不存在或无权访问。");
        const owner = this.options.runtime
          ? await this.options.runtime.platformAttachmentOwner(id, this.access)
          : null;
        if (!owner)
          throw new DomainError("not_found", "附件不存在或无权访问。");
        return domain.service.readForOwner(owner, id, undefined, async () => {
          this.active();
          if (
            (await this.runtime().platformAttachmentOwner(id, this.access)) !==
            owner
          )
            throw new DomainError("forbidden", "消息附件授权已变化。");
        });
      }
    }
    if (source) {
      const accepted = await readAccepted();
      if (accepted) return accepted;
      throw new DomainError("not_found", "附件不存在或无权访问。");
    }
    if (!attachment && this.options.images) {
      const domain = this.options.images;
      return domain.authority.withSession(
        this.access,
        () => this.active(),
        (actor) => domain.service.read(actor, id),
      );
    }
    throw new ApplicationUnavailable("当前图片或附件存储不可用。");
  }
  async assetConditional(
    raw: unknown,
    attachment = false,
    rawSource?: unknown,
    ifNoneMatch?: string | string[],
  ): Promise<
    | { notModified: true; mime: string; sha256: string }
    | { notModified: false; mime: string; bytes: Uint8Array; sha256: string }
  > {
    this.active();
    const id = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(raw);
    if (!attachment && rawSource === undefined && this.options.images) {
      const domain = this.options.images;
      return domain.authority.withSession(
        this.access,
        () => this.active(),
        (actor) => domain.service.readConditional(actor, id, ifNoneMatch),
      );
    }
    const file = await this.asset(raw, attachment, rawSource);
    return { notModified: false, mime: file.mime, bytes: file.bytes, sha256: id };
  }
  async addAsset(raw: unknown) {
    this.active();
    if (this.options.images) {
      const domain = this.options.images;
      return domain.authority.withSession(
        this.access,
        () => this.active(),
        (actor) => domain.service.upload(actor, bytes(raw, 6 * 1024 * 1024)),
      );
    }
    throw new ApplicationUnavailable("图片 Store 不可用；文件未保存。");
  }
  async addAttachment(raw: unknown) {
    this.active();
    const { name, mime, data } = z
      .object({
        name: z.string().min(1).max(180),
        mime: z.string().max(128).optional(),
        data: z.unknown(),
      })
      .strict()
      .parse(raw);
    if (this.options.messageAttachments) {
      const domain = this.options.messageAttachments;
      return domain.authority.withSession(
        this.access,
        () => this.active(),
        (actor) =>
          domain.service.upload(
            actor,
            name,
            bytes(data, maxMessageAttachmentBytes),
            mime,
          ),
      );
    }
    throw new ApplicationUnavailable("附件 Store 不可用；文件未保存。");
  }
  async importPdf(raw: unknown) {
    const { commandId, projectId, relativePath, data } = z
      .object({
        commandId: z.uuid(),
        projectId: z.string().min(1).max(100),
        relativePath: z.string().min(1).max(4000),
        data: z.unknown(),
      })
      .strict()
      .parse(raw);
    const issue = pdfImportIssue(relativePath);
    if (issue) throw new DomainError("invalid", issue);
    return this.reader((service, actor) =>
      service.import(actor, {
        commandId,
        projectId,
        name: relativePath.split("/").at(-1)!,
        bytes: bytes(data, maxPdfBytes),
      }),
    );
  }
  async importReading(raw: unknown) {
    const { commandId, projectId, relativePath, data } = z
      .object({
        commandId: z.uuid(),
        projectId: z.string().min(1).max(100),
        relativePath: z.string().min(1).max(4000),
        data: z.unknown(),
      })
      .strict()
      .parse(raw);
    return this.reader((service, actor) =>
      service.import(actor, {
        commandId,
        projectId,
        name: relativePath,
        bytes: bytes(data, maxReadingFileBytes),
      }),
    );
  }
  async readingOcr(raw: unknown) {
    this.active();
    if (!this.options.readerOcr)
      throw new DomainError(
        "invalid",
        "当前连接未提供本地 OCR，请在本机 Morphz Desktop 中使用。",
      );
    return this.reader((service, actor) =>
      this.options.readerOcr!.callPlatform(raw, actor, service, (operation) =>
        this.reader((_reader, current) => operation(current)),
      ),
    );
  }
  async terminalCatalog(raw: unknown) {
    this.active();
    const { cursor, ...scope } = terminalCatalogRequestSchema.parse(raw);
    if (scope.taskRun || !this.options.platformWork)
      throw new ApplicationUnavailable("终端尚未接入当前工作范围。");
    const controls = await this.runtime().platformTerminalResources(
      scope,
      this.access,
      () => this.active(),
    );
    const result = await controls.catalog(cursor);
    this.active();
    return result;
  }
  async terminalRead(raw: unknown) {
    this.active();
    const { scope, terminalId, scrollback } = terminalReadSchema.parse(raw);
    if (scope.taskRun || !this.options.platformWork)
      throw new ApplicationUnavailable("终端尚未接入当前工作范围。");
    const controls = await this.runtime().platformTerminalResources(
      scope,
      this.access,
      () => this.active(),
    );
    const result = await controls.read(terminalId, scrollback);
    this.active();
    return result;
  }
  async terminalCommand(raw: unknown) {
    this.active();
    const { scope, terminalId, command } = terminalCommandSchema.parse(raw);
    if (scope.taskRun || !this.options.platformWork)
      throw new ApplicationUnavailable("终端尚未接入当前工作范围。");
    const controls = await this.runtime().platformTerminalResources(
      scope,
      this.access,
      () => this.active(),
    );
    const result = await controls.command(terminalId, command);
    this.active();
    return result;
  }
  async terminalOpen(raw: unknown) {
    this.active();
    const { scope, commandId } = terminalOpenSchema.parse(raw);
    if (!this.options.platformWork)
      throw new ApplicationUnavailable("终端尚未接入当前工作范围。");
    return (
      await this.runtime().platformTerminalResources(scope, this.access, () =>
        this.active(),
      )
    ).open(commandId);
  }
  async readUserInputTarget(raw: unknown) {
    this.active();
    if (!this.options.platformWork)
      throw new ApplicationUnavailable("追问尚未接入 Platform。");
    const runtime = this.runtime();
    const value = await runtime.as(this.access, () =>
      runtime.readPlatformUserInputTarget(raw),
    );
    this.active();
    return value;
  }
  async readSessionTargetFile(raw: unknown, signal?: AbortSignal) {
    this.active();
    const runtime = this.runtime();
    const value = await runtime.as(this.access, () =>
      runtime.readSessionTargetFile(raw, this.access, () => this.active(), signal),
    );
    this.active();
    return value;
  }
  async bindBrowserEdge(raw: unknown) {
    this.active();
    const runtime = this.runtime();
    const value = await runtime.as(this.access, () =>
      runtime.bindBrowserEdge(raw, this.access, () => this.active()),
    );
    this.active();
    return value;
  }
  async executionSnapshot(raw: unknown) {
    const runtime = this.runtime(),
      scope = executionReadScopeSchema.parse(raw);
    if ("runtime" in scope) {
      if (!this.options.platformWork)
        throw new ApplicationUnavailable("执行记录尚未接入 Platform。");
      return (
        await runtime.platformExecutionRead(scope, this.access, () =>
          this.active(),
        )
      ).snapshot();
    }
    if (scope.taskRun) {
      const { controls, recheck } = await this.platformTaskExecution(scope);
      const result = await controls.snapshot(scope);
      await recheck();
      this.active();
      return result;
    }
    if (!this.options.platformWork)
      throw new ApplicationUnavailable("执行记录尚未接入 Platform。");
    const controls = await runtime.platformExecutionControls(
      scope,
      this.access,
    );
    const result = await controls.snapshot();
    this.active();
    return result;
  }
  async executionResult(raw: unknown) {
    const runtime = this.runtime();
    const { scope, jobId } = z
      .object({ scope: executionReadScopeSchema, jobId: identifier })
      .strict()
      .parse(raw);
    if ("runtime" in scope) {
      if (!this.options.platformWork)
        throw new ApplicationUnavailable("执行记录尚未接入 Platform。");
      return (
        await runtime.platformExecutionRead(scope, this.access, () =>
          this.active(),
        )
      ).result(jobId);
    }
    if (scope.taskRun) {
      const { controls, recheck } = await this.platformTaskExecution(scope);
      const result = await controls.result(scope, jobId);
      await recheck();
      this.active();
      return result;
    }
    if (!this.options.platformWork)
      throw new ApplicationUnavailable("执行记录尚未接入 Platform。");
    const controls = await runtime.platformExecutionControls(
      scope,
      this.access,
    );
    const result = await controls.result(jobId);
    this.active();
    return result;
  }
  async executionComputer(raw: unknown) {
    this.active();
    if (!this.options.platformWork)
      throw new ApplicationUnavailable("当前工作区无法连接电脑。");
    const value = computerRequest.parse(raw);
    const runtime = this.runtime();
    let viewingTab = false;
    if (value.action === "open") {
      if ("runtime" in value.scope && value.scope.runtime.delegation)
        throw new DomainError("forbidden", "委派记录无法接管电脑。");
      const job = await this.executionRequest({
        scope: value.scope,
        jobId: value.jobId,
      });
      this.active();
      const browserOnly = job.target_id.startsWith("browser-edge-");
      const window =
        !browserOnly &&
        job.tool_name === "computer_use" &&
        z.object({ action: z.literal("observe") }).safeParse(job.request)
          .success;
      const tab =
        job.tool_name === "browser_use" &&
        (!browserOnly || browserNodeId.safeParse(job.target_id).success) &&
        z.object({
          pageId: z.uuid(),
          frame: z.undefined().optional(),
          command: z.object({ type: z.literal("snapshot"), cursor: z.undefined().optional() }),
        }).safeParse(job.request).success;
      if (
        job.status !== "succeeded" ||
        job.cancel_requested_at ||
        (!window && !tab)
      )
        throw new DomainError("invalid", "这条执行记录没有可用的窗口。");
      viewingTab = tab;
    }
    const result = await runtime.computerOperation(value, this.access, viewingTab);
    this.active();
    return result;
  }
  async executionRequest(raw: unknown) {
    const runtime = this.runtime();
    const { scope, jobId } = z
      .object({ scope: executionReadScopeSchema, jobId: identifier })
      .strict()
      .parse(raw);
    if ("runtime" in scope) {
      if (!this.options.platformWork)
        throw new ApplicationUnavailable("执行记录尚未接入 Platform。");
      return (
        await runtime.platformExecutionRead(scope, this.access, () =>
          this.active(),
        )
      ).requestDetail(jobId);
    }
    if (scope.taskRun) {
      const { controls, recheck } = await this.platformTaskExecution(scope);
      const result = await controls.requestDetail(scope, jobId);
      await recheck();
      this.active();
      return result;
    }
    if (!this.options.platformWork)
      throw new ApplicationUnavailable("执行记录尚未接入 Platform。");
    const controls = await runtime.platformExecutionControls(
      scope,
      this.access,
    );
    const result = await controls.requestDetail(jobId);
    this.active();
    return result;
  }
  async executionApproval(raw: unknown) {
    const runtime = this.runtime();
    const { scope, approvalId } = z
      .object({ scope: executionScopeSchema, approvalId: identifier })
      .strict()
      .parse(raw);
    if (scope.taskRun) {
      const read = runtime.beginApprovalRead(approvalId);
      try {
        const { controls, recheck } = await this.platformTaskExecution(scope);
        const result = await controls.approval(scope, approvalId);
        await recheck();
        this.active();
        if (result.status === "pending" && read.isResolvedEvicted()) {
          runtime.removeFromCachedAttention(approvalId);
          return { status: "resolved" as const, approval: null };
        }
        if (result.status === "pending" && read.isInvalidated()) {
          throw new DomainError("conflict", "审批状态已变化，请稍后重试。");
        }
        const reconciled = runtime.reconcileCachedApproval(
          approvalId,
          result.status === "pending" ? result.approval : null,
          read.seq,
          read.endpointKey,
        );
        return reconciled === null
          ? { status: "resolved" as const, approval: null }
          : { status: "pending" as const, approval: reconciled };
      } finally {
        read.finish();
      }
    }
    if (!scope.inputId && !scope.threadId)
      throw new DomainError(
        "invalid",
        "核对单条审批需要指定具体的输入或线程。",
      );
    if (!this.options.platformWork)
      throw new ApplicationUnavailable("执行记录尚未接入 Platform。");
    const result = await runtime.platformExecutionApproval(
      scope,
      approvalId,
      this.access,
      () => this.active(),
    );
    this.active();
    return result;
  }
  async objectiveRead(raw: unknown) {
    this.active();
    if (!this.options.platformWork)
      throw new ApplicationUnavailable("目标尚未接入 Platform。");
    return this.runtime().platformObjectiveRead(raw, this.access, () =>
      this.active(),
    );
  }
  async objectiveControl(raw: unknown) {
    this.active();
    if (!this.options.platformWork)
      throw new ApplicationUnavailable("目标控制尚未接入 Platform。");
    return this.runtime().platformObjectiveControl(raw, this.access, () =>
      this.active(),
    );
  }
  async scheduleControl(raw: unknown) {
    this.active();
    if (!this.options.platformWork)
      throw new ApplicationUnavailable("定时任务控制尚未接入 Platform。");
    return this.runtime().platformScheduleControl(raw, this.access, () =>
      this.active(),
    );
  }
  async executionControl(raw: unknown) {
    const runtime = this.runtime(),
      control = executionControlSchema.parse(raw);
    if ("runtime" in control.scope) {
      if (!this.options.platformWork)
        throw new ApplicationUnavailable("执行控制尚未接入 Platform。");
      return runtime.platformRuntimeExecutionControl(control, this.access, () =>
        this.active(),
      );
    }
    if (control.scope.taskRun) {
      const { controls, recheck } = await this.platformTaskExecution(
        control.scope,
      );
      const result = await controls.control(control);
      await recheck();
      this.active();
      return result;
    }
    if (!this.options.platformWork)
      throw new ApplicationUnavailable("执行控制尚未接入 Platform。");
    const controls = await runtime.platformExecutionControls(
      control.scope,
      this.access,
    );
    const result = await controls.control(control);
    this.active();
    return result;
  }
  private async platformTaskExecution(
    scope: z.infer<typeof executionScopeSchema>,
  ) {
    if (!scope.artifactId || !scope.threadId)
      throw new DomainError("invalid", "请选择一次具体的事项执行。");
    const domain = this.options.platformTaskRuns;
    if (!domain)
      throw new ApplicationUnavailable("事项执行记录尚未接入新存储。");
    const ref = await domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) =>
        domain.store.taskRunExecutionRef(
          actor,
          scope.artifactId!,
          scope.projectId,
          scope.threadId!,
        ),
    );
    const controls = await this.runtime().platformTaskExecutionControls(
      ref.projectId,
      {
        sessionId: ref.sessionId,
        scheduleId: ref.scheduleId,
        threadId: ref.threadId,
      },
      this.access,
      (eventId) =>
        domain.authority.withSession(
          this.access,
          () => this.active(),
          (actor) =>
            domain.store.taskRunSourceEventForExecution(
              actor,
              scope.artifactId!,
              scope.projectId,
              ref,
              eventId,
            ),
        ),
      (afterEventId) =>
        domain.authority.withSession(
          this.access,
          () => this.active(),
          (actor) =>
            domain.store.taskRunSourceExecutionEvents(
              actor,
              scope.artifactId!,
              scope.projectId,
              ref,
              afterEventId,
            ),
        ),
    );
    const recheck = async () => {
      const current = await domain.authority.withSession(
        this.access,
        () => this.active(),
        (actor) =>
          domain.store.taskRunExecutionRef(
            actor,
            scope.artifactId!,
            scope.projectId,
            scope.threadId!,
          ),
      );
      if (
        current.sessionId !== ref.sessionId ||
        current.scheduleId !== ref.scheduleId ||
        current.threadId !== ref.threadId ||
        current.projectId !== ref.projectId
      )
        throw new PlatformStorageError(
          "conflict",
          "执行引用已变化，请刷新后查看。",
        );
    };
    return { controls, recheck };
  }
  async taskSnapshot(raw: unknown) {
    const taskId = identifier.parse(raw);
    const domain = this.options.platformTaskRuns;
    if (!domain) throw new ApplicationUnavailable("事项执行尚未接入新存储。");
    const { task, links, preparation, pendingStop } =
      await domain.authority.withSession(this.access, () => this.active(), (actor) =>
        domain.store.taskSnapshotBundle(actor, taskId),
      );
    const runNumber = task.head_version.run_requested;
    const latest = links.find((link) => link.runNumber === runNumber);
    let live:
      Awaited<ReturnType<ApplicationSession["taskRunStatus"]>> | undefined;
    let readError = "";
    if (latest) {
      if (!this.options.platformTaskRuns?.runtimeStatus)
        readError = "Runtime 执行状态暂不可用。";
      else
        try {
          live = await this.taskRunStatus({
            taskId,
            runNumber: latest.runNumber,
          });
        } catch (error) {
          if (!(error instanceof RuntimeTaskRunStatusError)) throw error;
          readError = error.message;
        }
    }
    const blockers: NonNullable<z.infer<typeof taskRuntimeSchema>["blockers"]> =
      [];
    if (
      preparation &&
      !preparation.withdrawn &&
      (!latest || (live && ["queued", "paused"].includes(live.schedule.status)))
    ) {
      let cursor = 0;
      const reasons = new Map<string, (typeof blockers)[number]["reason"]>();
      const dependencies = preparation.prerequisites;
      await Promise.all(
        Array.from({ length: Math.min(4, dependencies.length) }, async () => {
          while (cursor < dependencies.length) {
            const item = dependencies[cursor++]!;
            if (!preparation.prepared && item.execution === "cancelled")
              reasons.set(item.taskId, "cancelled");
            else if (item.kind === "human") {
              if (!item.response) reasons.set(item.taskId, "response");
            } else if (!item.runtime) reasons.set(item.taskId, "not-started");
            else if (!domain.runtimeStatus)
              readError ||= "暂时无法确认前置事项的执行状态。";
            else
              try {
                const observed = await domain.runtimeStatus.inspect(
                  item.runtime,
                  this.access,
                );
                if (observed.thread.lifecycle === "failed")
                  reasons.set(item.taskId, "failed");
                else if (
                  observed.thread.lifecycle === "cancelled" ||
                  observed.schedule.status === "cancelled"
                )
                  reasons.set(item.taskId, "cancelled");
                else if (observed.thread.lifecycle !== "completed")
                  reasons.set(item.taskId, "running");
              } catch (error) {
                if (!(error instanceof RuntimeTaskRunStatusError)) throw error;
                readError ||= "暂时无法确认前置事项的执行状态。";
              }
          }
        }),
      );
      for (const item of dependencies) {
        const reason = reasons.get(item.taskId);
        if (reason)
          blockers.push({
            taskId: item.taskId,
            title: item.title,
            assigneeName:
              item.assigneeId === null
                ? "未指派"
                : item.assigneeId === this.access.actantId
                  ? "你"
                  : item.kind === "human"
                    ? "负责人"
                    : "Morphz",
            reason,
          });
      }
    }
    let approvalCount: number | undefined =
      !runNumber ||
      preparation?.withdrawn ||
      !preparation?.prepared ||
      (live && live.thread.lifecycle !== "open")
        ? 0
        : undefined;
    if (latest && live?.thread.lifecycle === "open") {
      const scope = {
        projectId: task.project_id,
        artifactId: taskId,
        threadId: latest.runtime.threadId,
        taskRun: true as const,
      };
      try {
        const { controls, recheck } = await this.platformTaskExecution(scope);
        approvalCount = await controls.pendingApprovalCount(scope);
        await recheck();
      } catch (error) {
        // Revocation and a changed binding must fail closed. An unavailable
        // Runtime remains an unknown count, never a fabricated zero.
        if (
          error instanceof PlatformStorageError ||
          error instanceof DomainError
        )
          throw error;
        readError ||= "暂时无法确认这次执行的待确认操作。";
      }
    }
    await domain.authority.withSession(this.access, () => this.active(), async (actor) => {
      const current = await domain.store.taskHead(actor, taskId);
      if (
        current.project_id !== task.project_id ||
        current.revision !== task.revision
      )
        throw new PlatformStorageError(
          "conflict",
          "事项已变化，请重新读取执行状态。",
        );
      if (preparation) {
        const currentPreparation = await domain.store.taskRunPrerequisites(
          actor,
          taskId,
          runNumber,
        );
        if (JSON.stringify(currentPreparation) !== JSON.stringify(preparation))
          throw new PlatformStorageError(
            "conflict",
            "前置事项已变化，请重新读取执行状态。",
          );
      }
    });
    this.active();
    return taskRuntimeSchema.parse({
      error: readError,
      approvalCount,
      blockers,
      runs: [
        ...(!latest && preparation
          ? [
              {
                run: runNumber,
                artifactRevision: preparation.admission.taskRevision,
                record: null,
                error: readError,
                paused: false,
                sourceStopped: preparation.withdrawn,
                controlRevision: 1,
                hasSourceWatch: false,
                controlPending: null,
                stopRequested: !!pendingStop,
                threadState: null,
              },
            ]
          : []),
        ...links.map((link) => {
          const current = link.runNumber === latest?.runNumber;
          return {
            run: link.runNumber,
            artifactRevision: link.taskRevision,
            record: {
              id: link.runtime.scheduleId,
              revision:
                current && live
                  ? live.schedule.revision
                  : link.observed.scheduleRevision,
              thread_id: link.runtime.threadId,
              status:
                current && live
                  ? live.schedule.status
                  : link.observed.scheduleStatus,
              interval_seconds:
                current && live
                  ? live.schedule.intervalSeconds
                  : link.observed.scheduleIntervalSeconds,
              ...(current && live
                ? { not_before: live.schedule.notBefore }
                : {}),
            },
            error: link.bridge.error || (current ? readError : ""),
            paused: link.bridge.paused,
            sourceStopped: link.bridge.sourceStopped,
            controlRevision: link.bridge.controlRevision,
            hasSourceWatch: link.bridge.watchSourceIds.length > 0,
            controlPending:
              link.bridge.controlPending ||
              (current && readError ? "unverified" : null),
            stopRequested: link.bridge.stopRequested,
            threadState:
              current && live
                ? live.thread.lifecycle
                : link.observed.threadStatus,
          };
        }),
      ],
    });
  }
  async taskRunHistory(raw: unknown) {
    this.active();
    const request = z
      .object({
        taskId: identifier,
        limit: z.number().int().min(1).max(50).optional(),
        beforeRun: z.number().int().positive().optional(),
      })
      .strict()
      .parse(raw);
    const domain = this.options.platformTaskRuns;
    if (!domain)
      throw new ApplicationUnavailable("事项执行历史尚未接入新存储。");
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) => domain.store.listTaskRunLinks(actor, request.taskId, request),
    );
  }
  async taskRunStatus(raw: unknown) {
    this.active();
    const request = z
      .object({ taskId: identifier, runNumber: z.number().int().positive() })
      .strict()
      .parse(raw);
    const domain = this.options.platformTaskRuns;
    if (!domain?.runtimeStatus)
      throw new ApplicationUnavailable("事项执行当前状态尚未接入 Runtime。");
    const runtimeStatus = domain.runtimeStatus;
    return domain.authority.withSession(
      this.access,
      () => this.active(),
      async (actor) => {
        const runtime = await domain.store.taskRunRuntimeRef(
          actor,
          request.taskId,
          request.runNumber,
        );
        const status = await runtimeStatus.inspect(runtime, this.access);
        // The external reads are not in Platform's transaction. Recheck both
        // membership and the exact link before releasing a potentially stale
        // result to a Human whose project access changed during the await.
        const current = await domain.store.taskRunRuntimeRef(
          actor,
          request.taskId,
          request.runNumber,
        );
        if (
          current.sessionId !== runtime.sessionId ||
          current.scheduleId !== runtime.scheduleId ||
          current.threadId !== runtime.threadId
        )
          throw new PlatformStorageError(
            "conflict",
            "事项执行引用已变化，请重新读取。",
          );
        this.active();
        return status;
      },
    );
  }
  async taskControl(raw: unknown) {
    const { id, run, revision, action } = z
      .object({
        id: identifier,
        run: z.number().int().positive(),
        revision: z.number().int().positive(),
        action: z.enum(["pause", "resume", "cancel", "stop"]),
      })
      .strict()
      .parse(raw);
    const domain = this.options.platformTaskRuns;
    if (!domain)
      throw new ApplicationUnavailable("事项执行控制尚未接入新存储。");
    if (action === "cancel")
      throw new ApplicationUnavailable("此项执行控制尚未接入新存储。");
    await domain.authority.withSession(
      this.access,
      () => this.active(),
      (actor) =>
        domain.store.requestTaskRunControl(actor, id, run, revision, action),
    );
    this.active();
    return this.taskSnapshot(id);
  }
  speechStatus() {
    this.active();
    return {
      configured: this.options.speech?.configured() ?? false,
      provider: this.options.speech?.provider.id ?? null,
      providerLabel: this.options.speech?.provider.label ?? null,
      segmentSeconds: maxSpeechSegmentSeconds,
      streaming: !!this.options.speech?.openStream,
    };
  }
  private async checkSpeech(raw: unknown) {
    const scope = speechScope.parse(raw);
    if (!!scope.artifactId !== !!scope.revision)
      throw new DomainError("invalid", "内容与版本必须一起指定。");
    await this.work(async (service, actor) => {
      if (scope.artifactId) {
        const content = await service.content(actor, scope.artifactId);
        if (content.projectId !== scope.projectId)
          throw new DomainError("forbidden", "内容不属于当前项目。");
      } else {
        const project = await service.getProject(actor, {
          projectId: scope.projectId,
        });
        if (project.deletedAt)
          throw new DomainError("forbidden", "项目已删除，不能使用语音服务。");
      }
    });
    this.active();
    return scope;
  }
  speechStream(raw: unknown, signal: AbortSignal) {
    const command = speechStreamCommandSchema.parse(raw);
    return this.application.speechStreams.call(
      command,
      this.access.principalId,
      async () => {
        await this.checkSpeech(command.scope);
      },
      signal,
    );
  }
  async transcribe(raw: unknown, signal: AbortSignal) {
    const { scope, data } = z
      .object({ scope: speechScope, data: z.unknown() })
      .strict()
      .parse(raw);
    await this.checkSpeech(scope);
    if (!this.options.speech)
      throw new DomainError("invalid", "语音服务尚未配置。");
    const result = await this.options.speech.transcribe(
      this.access.principalId,
      bytes(data, maxSpeechSegmentBytes),
      signal,
    );
    await this.checkSpeech(scope);
    signal.throwIfAborted();
    return { text: result };
  }
  async synthesize(raw: unknown, signal: AbortSignal) {
    const { scope, text } = z
      .object({ scope: speechScope, text: ttsRequestSchema.shape.text })
      .strict()
      .parse(raw);
    await this.checkSpeech(scope);
    if (!this.options.speech)
      throw new DomainError("invalid", "语音服务尚未配置。");
    const result = await this.options.speech.synthesize(
      this.access.principalId,
      text,
      signal,
    );
    await this.checkSpeech(scope);
    signal.throwIfAborted();
    return result;
  }
  async notifications() {
    this.active();
    if (!this.options.notifications)
      throw new ApplicationUnavailable("通知状态尚未接入 Platform 存储。");
    return this.options.notifications.snapshot(this.access, () =>
      this.active(),
    );
  }
  async controlNotifications(raw: unknown) {
    this.active();
    if (!this.options.notifications)
      throw new ApplicationUnavailable("通知状态尚未接入 Platform 存储。");
    return this.options.notifications.control(this.access, raw, () =>
      this.active(),
    );
  }
  browserRegister(raw: unknown, exchange = false) {
    this.active();
    if (!this.options.browser)
      throw new DomainError("invalid", "浏览器通道尚未启用。");
    const { key, data } = z
      .object({ key: z.string().regex(/^[a-f0-9]{64}$/), data: z.unknown() })
      .strict()
      .parse(raw);
    return exchange
      ? this.options.browser.exchange(data, key, this.access)
      : this.options.browser.register(data, key, this.access);
  }
  async observeBrowserDesktop(
    raw: unknown,
    emit: (hint: import("../../core/src/browser.js").BrowserWake) => void,
    onClose: () => void,
    signal?: AbortSignal,
  ): Promise<() => void> {
    this.active();
    signal?.throwIfAborted();
    if (!this.options.browser)
      throw new DomainError("invalid", "浏览器通道尚未启用。");
    let closed = false;
    let watcher:
      Awaited<ReturnType<BrowserBroker["observeDesktop"]>> | undefined;
    let disposeAccess: (() => void) | undefined;
    const close = () => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", close);
      watcher?.close();
      disposeAccess?.();
      onClose();
    };
    signal?.addEventListener("abort", close, { once: true });
    try {
      watcher = await this.options.browser.observeDesktop(
        raw,
        this.access,
        () => this.active(),
        (hint) => {
          if (!closed) emit(hint);
        },
        close,
      );
      if (closed) {
        watcher.close();
        return close;
      }
      // Workspace events are permission invalidations, never page/control data.
      if (this.options.workspaceChanges)
        disposeAccess = await this.observeWorkspaceChanges(
          () => void watcher?.check(),
          close,
          signal,
          { accessOnly: true },
        );
      if (closed) disposeAccess?.();
      return close;
    } catch (error) {
      close();
      throw error;
    }
  }
  async observeTerminalChanges(
    raw: unknown,
    emit: (value: TerminalChange) => void,
    onClose: () => void,
    signal?: AbortSignal,
  ): Promise<() => void> {
    const request = terminalChangeScopeSchema.parse(raw);
    this.active();
    signal?.throwIfAborted();
    if (!this.options.runtime)
      throw new ApplicationUnavailable("终端变化通知尚未接入。");
    let closed = false,
      queued = false,
      sequence = 0,
      catalog = false,
      screen = false,
      resync = false;
    let frameTimer: ReturnType<typeof setTimeout> | undefined;
    let disposeNative: (() => void) | undefined,
      disposeAccess: (() => void) | undefined;
    const close = () => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", close);
      clearTimeout(frameTimer);
      disposeNative?.();
      disposeAccess?.();
      onClose();
    };
    const wake = (nextCatalog: boolean, nextScreen: boolean, gap: boolean) => {
      if (closed) return;
      catalog ||= nextCatalog;
      screen ||= nextScreen;
      resync ||= gap;
      if (queued) return;
      queued = true;
      frameTimer = setTimeout(
        () => {
          frameTimer = undefined;
          queued = false;
          if (closed) return;
          try {
            this.active();
            const value: TerminalChange = {
              kind: "terminal",
              sequence: ++sequence,
              reason: resync ? "resync" : "changed",
              catalog,
              screen,
            };
            catalog = false;
            screen = false;
            resync = false;
            emit(value);
          } catch {
            close();
          }
        },
        gap ? 0 : 32,
      );
    };
    signal?.addEventListener("abort", close, { once: true });
    try {
      // Membership/access changes retire this observation. PTY output never
      // wakes the workspace/catalog observer or queries Platform state.
      disposeAccess = await this.observeWorkspaceChanges(
        (change) => {
          if (change.accessChanged) close();
        },
        close,
        signal,
        { accessOnly: true },
      );
      if (closed) {
        disposeAccess();
        return close;
      }
      const resource = await this.options.runtime.platformTerminalResources(
        request.scope,
        this.access,
        () => this.active(),
      );
      if (closed) return close;
      disposeNative = await resource.observe(request.terminalId, wake);
      if (closed) disposeNative();
      return close;
    } catch (error) {
      close();
      throw error;
    }
  }

  async observeWorkspaceChanges(
    emit: (value: WorkspaceChange) => void,
    onClose: () => void,
    signal?: AbortSignal,
    options?: { accessOnly?: boolean; includeDomains?: boolean },
  ): Promise<() => void> {
    this.active();
    signal?.throwIfAborted();
    const domain = this.options.workspaceChanges;
    if (!domain) throw new ApplicationUnavailable("工作区变化通知尚未接入。");
    const accessOnly = Boolean(options?.accessOnly && domain.readAccessVersion);
    const includeDomains = Boolean(options?.includeDomains);
    let closed = false,
      ready = false,
      draining = false,
      dirty = false,
      forceResync = true,
      sequence = 0,
      version: string | undefined,
      accessVersion: string | undefined;
    let previousDomains: Record<string, string> | undefined;
    const dirtySources = new Set<WorkspaceChangeDomain>();
    const subscriptions: ReturnType<typeof observeSqlChanges>[] = [];
    let disposeRuntime: (() => void) | undefined;
    let disposeOcr: (() => void) | undefined;
    let disposeComposerPreferences: (() => void) | undefined;
    let disposeLocalDocuments: (() => void) | undefined;
    const close = () => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", close);
      disposeRuntime?.();
      disposeOcr?.();
      disposeComposerPreferences?.();
      disposeLocalDocuments?.();
      for (const subscription of subscriptions)
        void subscription.close().catch(() => {});
      onClose();
    };
    // Register before awaiting listener readiness: a disconnected PostgreSQL
    // listener must remain cancellable even before a disposer can be returned.
    signal?.addEventListener("abort", close, { once: true });
    const drain = async () => {
      if (!ready || closed || draining) return;
      draining = true;
      try {
        while (dirty && !closed) {
          dirty = false;
          const resync = forceResync;
          forceResync = false;
          const batchDirty =
            resync || !dirtySources.size
              ? undefined
              : new Set(dirtySources);
          dirtySources.clear();
          this.active();
          if (accessOnly && domain.readAccessVersion) {
            const nextAccessVersion = await domain.readAccessVersion(
              this.access,
              () => this.active(),
            );
            if (closed) break;
            this.active();
            const accessChanged =
              accessVersion !== undefined &&
              accessVersion !== nextAccessVersion;
            if (resync || accessChanged) {
              accessVersion = nextAccessVersion;
              emit({
                kind: "workspace",
                sequence: ++sequence,
                reason: resync ? "resync" : "changed",
                accessChanged,
              });
            }
            continue;
          }
          const current = await domain.readVersion(
            this.access,
            () => this.active(),
            batchDirty,
          );
          if (closed) break;
          this.active();
          const runtime = this.options.runtime?.platformNavigationSnapshot(
            this.access,
            current.projectIds,
          );
          const ocr =
            this.options.readerOcr && this.options.platformReader
              ? await this.reader(async () =>
                  this.options.readerOcr!.workspaceChangeVersion(
                    `${this.options.platformReader!.authority.tenantId}:${this.access.principalId}`,
                  ),
                )
              : undefined;
          // checkedAt is freshness bookkeeping, not a visible domain change.
          const runtimeSig = JSON.stringify(
            {
              runtime,
              execution: this.options.runtime?.platformExecutionChangeVersion(
                this.access,
                current.projectIds,
              ),
            },
            (key, value) => (key === "checkedAt" ? undefined : value),
          );
          const ocrSig = JSON.stringify(ocr ?? "");
          const next = createHash("sha256")
            .update(`${current.version}|${runtimeSig}|${ocrSig}`)
            .digest("hex");
          const currentDomains: Record<string, string> = {
            ...(current.domainVersions ?? {}),
            runtime: runtimeSig,
            ocr: ocrSig,
          };
          const accessChanged =
            accessVersion !== undefined &&
            accessVersion !== current.accessVersion;
          if (resync || version !== next || accessChanged) {
            const changedDomains =
              includeDomains && !resync && !accessChanged && previousDomains
                ? (Object.keys(currentDomains).filter(
                    (k) =>
                      currentDomains[k] !== previousDomains![k] &&
                      k !== undefined,
                  ) as WorkspaceChangeDomain[])
                : undefined;
            version = next;
            accessVersion = current.accessVersion;
            previousDomains = currentDomains;
            emit({
              kind: "workspace",
              sequence: ++sequence,
              reason: resync ? "resync" : "changed",
              accessChanged,
              ...(changedDomains?.length ? { domains: changedDomains } : {}),
            });
          } else {
            previousDomains = currentDomains;
          }
        }
      } catch {
        close();
      } finally {
        draining = false;
        if (dirty && !closed) void drain();
      }
    };
    const wake = (resync = false, sourceDomain?: WorkspaceChangeDomain) => {
      if (closed) return;
      dirty = true;
      forceResync ||= resync;
      if (sourceDomain) dirtySources.add(sourceDomain);
      void drain();
    };
    try {
      const scopedAccess = accessOnly && this.options.platformWork;
      const targetSources = scopedAccess
        ? [scopedAccess.service.changeSource()]
        : accessOnly && domain.sources.length
          ? [domain.sources[0]!]
          : domain.sources;
      const sources = new Map(
        targetSources.map((source) => [
          source.driver + source.identity,
          source,
        ]),
      );
      for (const source of sources.values()) {
        const mappedDomain = domain.sourceDomains?.get(source.identity);
        subscriptions.push(
          observeSqlChanges(source, (hint) => {
            if (hint.reason === "disconnected") {
              // A conversation may cache its latest accepted grants. Stop
              // that owner on transport loss rather than vouch for it while
              // the source cannot announce a revoke.
              close();
              return;
            }
            wake(hint.reason === "resync", mappedDomain);
          }, scopedAccess ? "access" : "data"),
        );
      }
      if (!accessOnly) {
        if (includeDomains) {
          disposeComposerPreferences = this.application.observeComposerPreferences(this.access.principalId, () => {
            if (closed || !ready) return;
            try {
              this.active();
              emit({
                kind: "workspace", sequence: ++sequence, reason: "changed",
                accessChanged: false, domains: ["composer-preferences"],
              });
            } catch {
              close();
            }
          });
          if (this.options.localFiles) {
            disposeLocalDocuments = this.application.observeLocalDocuments(
              this.store.identity(),
              this.access.principalId,
              () => {
                if (closed || !ready) return;
                try {
                  this.active();
                  emit({
                    kind: "workspace",
                    sequence: ++sequence,
                    reason: "changed",
                    accessChanged: false,
                    domains: ["local-documents"],
                  });
                } catch {
                  close();
                }
              },
            );
          }
        }
        disposeRuntime = this.options.runtime?.observeWorkspaceChanges(() =>
          wake(false, "runtime"),
        );
        disposeOcr = this.options.readerOcr?.observeChanges(() =>
          wake(false, "ocr"),
        );
      }
      await Promise.all(
        subscriptions.map((subscription) => subscription.ready),
      );
      if (closed) return close;
      this.active();
      ready = true;
      wake(true);
      return close;
    } catch (error) {
      close();
      throw error;
    }
  }

  async observeRuntimeStatus(
    emit: (value: RuntimeStatusFrame) => void,
    onClose: () => void,
    signal?: AbortSignal,
    verifySharedSession?: () => Promise<void>,
  ): Promise<() => void> {
    this.active();
    signal?.throwIfAborted();
    let closed = false,
      ready = false,
      draining = false,
      dirty = false,
      accessPending = true,
      runtimePending = true,
      sequence = 0,
      lastFingerprint = "";
    let accessRevision: string | undefined;
    let candidateKey: string | undefined;
    let authorized = new Set<string>();
    const publishedProjectGrants = new Set<string>();
    let activeDeliveryKeys: string[] = [];
    let recheckCandidates = false;
    let pausedForAccessGap = false;
    let disposeRuntime: (() => void) | undefined;
    let accessSubscription: ReturnType<typeof observeSqlChanges> | undefined;
    const close = () => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", close);
      disposeRuntime?.();
      void accessSubscription?.close().catch(() => {});
      onClose();
    };
    signal?.addEventListener("abort", close, { once: true });
    const drain = async () => {
      if (!ready || closed || draining) return;
      draining = true;
      try {
        while (dirty && !closed) {
          dirty = false;
          if (pausedForAccessGap) break;
          this.active();
          if (accessPending && this.options.platformWork) {
            accessPending = false;
            await verifySharedSession?.();
            if (closed) break;
            if (pausedForAccessGap) break;
            if (accessPending) continue;
            const revision = await this.work((service, actor) =>
              service.runtimeStatusAccessRevision(actor),
            );
            if (closed) break;
            if (accessPending) continue;
            if (accessRevision !== undefined && (accessRevision !== revision || recheckCandidates)) {
              // A commit head is only a hint. Unrelated grants need not
              // invalidate this stream; losing an exposed grant must do so.
              const exposed = [...publishedProjectGrants];
              if (exposed.length) {
                const stillReadable = await this.work((service, actor) =>
                  service.runtimeStatusReadableProjects(actor, exposed),
                );
                if (closed) break;
                if (accessPending) continue;
                if (stillReadable.length !== exposed.length) {
                  close();
                  break;
                }
              }
              candidateKey = undefined;
            }
            recheckCandidates = false;
            if (accessRevision === revision && !runtimePending) continue;
            accessRevision = revision;
          }
          runtimePending = false;
          const snapshot = this.options.runtime?.capturePlatformRuntimeStatus(this.access, activeDeliveryKeys);
          const key = JSON.stringify(snapshot?.projects ?? []);
          let checkedGrants = false;
          if (candidateKey !== key && snapshot?.projects.length) {
            const readable = await this.work((service, actor) =>
              service.runtimeStatusReadableProjects(actor, snapshot.projects),
            );
            if (closed) break;
            if (pausedForAccessGap || accessPending) {
              runtimePending = true;
              continue;
            }
            authorized = new Set(readable);
            checkedGrants = true;
            candidateKey = key;
            if (runtimePending) continue;
          } else if (!snapshot?.projects.length) authorized = new Set();
          candidateKey = key;
          this.active();
          let projection = snapshot?.project(authorized);
          let runtime = projection?.runtime ?? disconnectedRuntime;
          const fingerprintOf = (value: ConversationRuntime) => createHash("sha256")
            .update(JSON.stringify(value, (key, field) => key === "checkedAt" ? undefined : field)).digest("hex");
          let fingerprint = fingerprintOf(runtime);
          if (!checkedGrants && snapshot?.projects.length &&
            (sequence === 0 || fingerprint !== lastFingerprint)) {
            // Cached grants can suppress duplicate frames, never authorize new
            // protected facts. A cross-Host revoke may have committed while its
            // LISTEN notification was still in transit.
            const readable = await this.work((service, actor) =>
              service.runtimeStatusReadableProjects(actor, snapshot.projects),
            );
            if (closed) break;
            if (accessPending || runtimePending || pausedForAccessGap) {
              runtimePending = true;
              continue;
            }
            this.active();
            const verified = new Set(readable);
            if ([...authorized].some((id) => !verified.has(id))) {
              close();
              break;
            }
            authorized = verified;
            projection = snapshot.project(authorized);
            runtime = projection.runtime;
            fingerprint = fingerprintOf(runtime);
          }
          activeDeliveryKeys = projection?.active ?? [];
          if (sequence === 0 || fingerprint !== lastFingerprint) {
            for (const projectId of snapshot?.projects ?? [])
              if (authorized.has(projectId)) publishedProjectGrants.add(projectId);
            // A stream never stores an unbounded lifetime set of disclosures.
            // The next connection starts from its current authorized window.
            if (publishedProjectGrants.size > 256) {
              close();
              break;
            }
            lastFingerprint = fingerprint;
            emit({
              kind: "runtime-status",
              sequence: ++sequence,
              runtime,
            });
          }
        }
      } catch {
        close();
      } finally {
        draining = false;
        if (dirty && !closed && !pausedForAccessGap) void drain();
      }
    };
    const wake = (scope: "runtime" | "access" | "reconnect") => {
      if (closed) return;
      if (scope === "reconnect") pausedForAccessGap = false;
      if (scope !== "runtime") accessPending = true;
      if (scope !== "access") runtimePending = true;
      if (scope === "reconnect") recheckCandidates = true;
      dirty = true;
      void drain();
    };
    try {
      disposeRuntime = this.options.runtime?.observeRuntimeStatusChanges(() =>
        wake("runtime"),
      );
      const source = this.options.platformWork?.service.changeSource();
      if (source) {
        accessSubscription = observeSqlChanges(source, (hint) => {
          if (hint.reason === "disconnected") {
            pausedForAccessGap = true;
            return;
          }
          wake(hint.reason === "resync" ? "reconnect" : "access");
        }, "access");
        await accessSubscription.ready;
      }
      if (closed) return close;
      this.active();
      ready = true;
      wake("reconnect");
      return close;
    } catch (error) {
      close();
      throw error;
    }
  }

  observeDiscussionReplies(
    { projectId, conversationId }: DiscussionReplyNoticeScope,
    emit: (value: DiscussionReplyNotices) => void,
    onClose: () => void,
    signal: AbortSignal,
  ) {
    this.active();
    return this.runtime().observeDiscussionReplies(
      { projectId, conversationId },
      this.access,
      (value) => {
        this.active();
        emit(value);
      },
      onClose,
      signal,
    );
  }

  async observePlatformConversation(
    raw: unknown,
    emit: (value: ConversationStream) => void,
    onClose: () => void,
    signal?: AbortSignal,
  ): Promise<() => void> {
    const scope = conversationScope
      .extend({ discussionId: z.string().min(1).max(128).optional() })
      .parse(raw);
    this.active();
    signal?.throwIfAborted();
    let closed = false;
    let dispose: (() => void) | undefined;
    const close = () => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", close);
      dispose?.();
      onClose();
    };
    signal?.addEventListener("abort", close, { once: true });
    try {
      dispose = await this.runtime().observePlatformConversation(
        scope,
        this.access,
        (value) => {
          if (closed) return;
          try {
            this.active();
            emit(value);
          } catch {
            close();
          }
        },
        close,
        this.options.workspaceChanges
          ? (wake) =>
              this.observeWorkspaceChanges(
                (change) => {
                  if (
                    change.accessChanged ||
                    change.reason === "resync"
                  )
                    wake();
                },
                close,
                signal,
                { accessOnly: true },
              )
          : undefined,
      );
      if (closed) dispose();
      return close;
    } catch (error) {
      close();
      throw error;
    }
  }

  async channelCatalog() {
    this.active();
    if (!this.options.channels) {
      return {
        available: false,
        unavailableReason: "channels_unconfigured",
        channels: [...STATIC_CHANNEL_CATALOG],
      };
    }
    return this.options.channels.catalog();
  }

  async listChannelAccounts(raw: unknown) {
    this.active();
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    return this.options.channels.listAccounts(
      this.access,
      raw,
      () => this.active(),
    );
  }

  async getChannelAccount(raw: unknown) {
    this.active();
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    return this.options.channels.getAccount(
      this.access,
      raw,
      () => this.active(),
    );
  }

  async updateChannelAccount(raw: unknown) {
    this.active();
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    return this.options.channels.updateAccount(
      this.access,
      raw,
      () => this.active(),
    );
  }

  async deleteChannelAccount(raw: unknown) {
    this.active();
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    return this.options.channels.deleteAccount(
      this.access,
      raw,
      () => this.active(),
    );
  }

  private assertSharingOwner() {
    this.active();
    const isTeam = Boolean(this.options.runtime?.isTeamWorkspace);
    if (!isTeam && this.access.principalId !== localAccess.principalId) {
      throw new DomainError("forbidden", "只有工作区主人可以管理共享成员。");
    }
    if (this.access.principalId.startsWith("collab_") || this.access.principalId.startsWith("shmem_")) {
      throw new DomainError("forbidden", "只有工作区主人可以管理共享成员。");
    }
  }

  async sharingMembersList(raw: unknown) {
    this.assertSharingOwner();
    const schema = z
      .object({
        status: sharedMemberStatusSchema.optional(),
        limit: z.number().int().min(1).max(50).optional(),
        after: z
          .object({ updatedAt: z.string().min(1), memberId: z.string().min(1) })
          .strict()
          .optional(),
      })
      .strict();
    const req = schema.parse(raw ?? {});
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.listSharedMembers(actor, req),
    );
  }

  async sharingMembersCreate(raw: unknown) {
    this.assertSharingOwner();
    const schema = z
      .object({
        displayName: z.string().min(1).max(120),
        relationshipLabel: z.string().max(60).nullable().optional(),
        permissions: sharedMemberPermissionsSchema.partial().optional(),
        quota: sharedMemberQuotaSchema.nullable().optional(),
      })
      .strict();
    const req = schema.parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.createSharedMember(actor, {
        ...req,
        deriveRuntimePrincipalId: (memberPrincipalId) =>
          this.options.runtime?.usesTrustedGateway
            ? this.options.runtime.principalId(memberPrincipalId)
            : deriveSharedPrincipalId("local", memberPrincipalId),
      }),
    );
  }

  async sharingMembersUpdate(raw: unknown) {
    this.assertSharingOwner();
    const schema = z
      .object({
        memberId: z.string().min(1).max(128),
        displayName: z.string().min(1).max(120).optional(),
        relationshipLabel: z.string().max(60).nullable().optional(),
        permissions: sharedMemberPermissionsSchema.partial().optional(),
        quota: sharedMemberQuotaSchema.nullable().optional(),
        expectedRevision: z.number().int().min(1).optional(),
      })
      .strict();
    const req = schema.parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.updateSharedMember(actor, req),
    );
  }

  async sharingMembersPause(raw: unknown) {
    this.assertSharingOwner();
    const req = z.object({ memberId: z.string().min(1).max(128) }).strict().parse(raw);
    return this.withPlatformPrivateStore(async (platform, actor) => {
      const result = await platform.setSharedMemberStatus(actor, {
        memberId: req.memberId,
        status: "paused",
      });
      return result.member;
    });
  }

  async sharingMembersResume(raw: unknown) {
    this.assertSharingOwner();
    const req = z.object({ memberId: z.string().min(1).max(128) }).strict().parse(raw);
    return this.withPlatformPrivateStore(async (platform, actor) => {
      const result = await platform.setSharedMemberStatus(actor, {
        memberId: req.memberId,
        status: "active",
      });
      return result.member;
    });
  }

  async sharingMembersRevoke(raw: unknown) {
    this.assertSharingOwner();
    const req = z.object({ memberId: z.string().min(1).max(128) }).strict().parse(raw);
    return this.withPlatformPrivateStore(async (platform, actor) => {
      const result = await platform.setSharedMemberStatus(actor, {
        memberId: req.memberId,
        status: "revoked",
      });
      if (result.stoppedAccounts.length && this.options.channels?.stopSharedAccounts) {
        await this.options.channels.stopSharedAccounts(result.stoppedAccounts);
      }
      return result.member;
    });
  }

  async sharingMembersDelete(raw: unknown) {
    this.assertSharingOwner();
    const req = z.object({ memberId: z.string().min(1).max(128) }).strict().parse(raw);
    return this.withPlatformPrivateStore(async (platform, actor) => {
      const result = await platform.deleteSharedMember(actor, {
        memberId: req.memberId,
      });
      if (result.stoppedAccounts.length && this.options.channels?.stopSharedAccounts) {
        await this.options.channels.stopSharedAccounts(result.stoppedAccounts);
      }
      return { deleted: true, memberId: result.memberId };
    });
  }

  async sharingInvitationsList(raw: unknown) {
    this.assertSharingOwner();
    const req = z
      .object({
        memberId: z.string().min(1).max(128).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      })
      .strict()
      .parse(raw ?? {});
    return this.withPlatformPrivateStore(async (platform, actor) => ({
      invitations: await platform.listSharedInvitations(actor, req),
    }));
  }

  async sharingInvitationsCreate(raw: unknown) {
    this.assertSharingOwner();
    const req = z
      .object({
        memberId: z.string().min(1).max(128),
        channel: sharedInvitationChannelSchema,
        accountId: z.string().min(1).max(128).nullable().optional(),
        ttlMinutes: z.number().int().min(10).max(7 * 24 * 60).optional(),
      })
      .strict()
      .parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.createSharedInvitation(actor, req),
    );
  }

  async sharingInvitationsRevoke(raw: unknown) {
    this.assertSharingOwner();
    const req = z
      .object({ invitationId: z.string().min(1).max(128) })
      .strict()
      .parse(raw);
    return this.withPlatformPrivateStore((platform, actor) =>
      platform.revokeSharedInvitation(actor, req),
    );
  }

  async sharingChannelsAvailable(_raw: unknown) {
    this.assertSharingOwner();
    return this.withPlatformPrivateStore(async (platform, actor) => ({
      channels: await platform.listAvailableSharedChannels(actor),
    }));
  }

  private formatSharedWechatLogin(memberId: string, snap: ChannelLoginSnapshot) {
    const qrSvgDataUrl = toQrSvgDataUrl(snap.qrUrl);
    return {
      loginId: snap.loginId,
      memberId,
      status: snap.status,
      qrUrl: snap.qrUrl ?? null,
      ...(qrSvgDataUrl ? { qrSvgDataUrl } : {}),
      expiresInSecs: snap.expiresInSecs ?? null,
      message: snap.message ?? null,
      ...(snap.hint ? { hint: snap.hint } : {}),
      ...(snap.retry !== undefined ? { retry: snap.retry } : {}),
    };
  }

  async sharingChannelsWechatStart(raw: unknown) {
    this.assertSharingOwner();
    const req = z
      .object({ memberId: z.string().min(1).max(128) })
      .strict()
      .parse(raw);
    if (!this.options.channels?.startSharedInviteeWechatLogin)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    const snap = await this.options.channels.startSharedInviteeWechatLogin(
      this.access,
      req.memberId,
      () => this.active(),
    );
    return this.formatSharedWechatLogin(req.memberId, snap);
  }

  async sharingChannelsWechatGet(raw: unknown) {
    this.assertSharingOwner();
    const req = z
      .object({ loginId: z.string().min(1).max(128) })
      .strict()
      .parse(raw);
    if (
      !this.options.channels?.getSharedInviteeWechatLogin &&
      !this.options.channels?.getSharedInviteeLoginSnapshot
    )
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    const info = this.options.channels.getSharedInviteeWechatLogin
      ? await this.options.channels.getSharedInviteeWechatLogin(
          this.access,
          req.loginId,
          () => this.active(),
        )
      : this.options.channels.getSharedInviteeLoginSnapshot!(
          this.access.principalId,
          req.loginId,
        );
    if (!info) throw new DomainError("not_found", "未找到该扫码登录会话。");
    return this.formatSharedWechatLogin(info.memberId, info.snapshot);
  }

  async sharingChannelsWechatVerify(raw: unknown) {
    this.assertSharingOwner();
    const req = z
      .object({
        loginId: z.string().min(1).max(128),
        code: z.string().trim().min(1).max(32),
      })
      .strict()
      .parse(raw);
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    if (this.options.channels.submitSharedInviteeWechatVerifyCode) {
      const info =
        await this.options.channels.submitSharedInviteeWechatVerifyCode(
          this.access,
          req.loginId,
          req.code,
          () => this.active(),
        );
      return this.formatSharedWechatLogin(info.memberId, info.snapshot);
    }
    const existing = this.options.channels.getSharedInviteeLoginSnapshot?.(
      this.access.principalId,
      req.loginId,
    );
    if (!existing) throw new DomainError("not_found", "未找到该扫码登录会话。");
    const snapshot = await this.options.channels.submitVerifyCode(
      this.access,
      { loginId: req.loginId, code: req.code },
      () => this.active(),
    );
    return this.formatSharedWechatLogin(existing.memberId, snapshot);
  }

  async sharingChannelsWechatCancel(raw: unknown) {
    this.assertSharingOwner();
    const req = z
      .object({ loginId: z.string().min(1).max(128) })
      .strict()
      .parse(raw);
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    if (this.options.channels.cancelSharedInviteeWechatLogin) {
      return this.options.channels.cancelSharedInviteeWechatLogin(
        this.access,
        req.loginId,
        () => this.active(),
      );
    }
    return this.options.channels.cancelLogin(
      this.access,
      { loginId: req.loginId },
      () => this.active(),
    );
  }

  async sharingChannelsUnbind(raw: unknown) {
    this.assertSharingOwner();
    const req = z
      .object({
        memberId: z.string().min(1).max(128),
        bindingId: z.string().min(1).max(128),
      })
      .strict()
      .parse(raw);
    return this.withPlatformPrivateStore(async (platform, actor) => {
      const result = await platform.unbindSharedMemberChannel(actor, req);
      if (result.stoppedAccounts.length && this.options.channels?.stopSharedAccounts) {
        await this.options.channels.stopSharedAccounts(result.stoppedAccounts);
      }
      return { unbound: true };
    });
  }

  async sharingUsageSummary(_raw: unknown) {
    this.assertSharingOwner();
    return this.withPlatformPrivateStore(async (platform, actor) => {
      const page = await platform.listSharedMembers(actor, { limit: 50 });
      const activeMembers = page.members.filter((m) => m.status === "active").length;
      const totalChannels = page.members.reduce(
        (sum, m) => sum + m.channels.filter((c) => c.state === "active").length,
        0,
      );
      const todayMessages = page.members.reduce(
        (sum, m) => sum + m.usage.dailyMessages,
        0,
      );
      return {
        totalMembers: page.members.length,
        activeMembers,
        totalChannels,
        todayMessages,
      };
    });
  }

  async claimChannelAccountManual(raw: unknown) {
    this.active();
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    return this.options.channels.claimManual(
      this.access,
      raw,
      () => this.active(),
    );
  }

  async regenerateChannelClaimCode(raw: unknown) {
    this.active();
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    return this.options.channels.regenerateClaimCode(
      this.access,
      raw,
      () => this.active(),
    );
  }

  async startChannelLogin(raw: unknown) {
    this.active();
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    return this.options.channels.startLogin(
      this.access,
      raw,
      () => this.active(),
    );
  }

  async getChannelLogin(raw: unknown) {
    this.active();
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    return this.options.channels.getLogin(
      this.access,
      raw,
      () => this.active(),
    );
  }

  async submitChannelVerifyCode(raw: unknown) {
    this.active();
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    return this.options.channels.submitVerifyCode(
      this.access,
      raw,
      () => this.active(),
    );
  }

  async cancelChannelLogin(raw: unknown) {
    this.active();
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    return this.options.channels.cancelLogin(
      this.access,
      raw,
      () => this.active(),
    );
  }

  async listChannelDeliveries(raw: unknown) {
    this.active();
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    return this.options.channels.listDeliveries(
      this.access,
      raw,
      () => this.active(),
    );
  }

  async retryChannelDelivery(raw: unknown) {
    this.active();
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    return this.options.channels.retryDelivery(
      this.access,
      raw,
      () => this.active(),
    );
  }

  async observeChannelEvents(
    raw: unknown,
    emit: (value: ChannelLiveEvent) => void,
    onClose: () => void,
    signal?: AbortSignal,
  ): Promise<() => void> {
    const scope = z
      .object({
        kind: z.literal("channels").optional(),
        loginId: z.string().min(1).max(128).optional(),
      })
      .strict()
      .parse(raw ?? {});
    this.active();
    signal?.throwIfAborted();
    if (!this.options.channels)
      throw new ApplicationUnavailable("消息通道服务尚未启用。");
    return this.options.channels.observeEvents(
      this.access,
      { ...(scope.loginId ? { loginId: scope.loginId } : {}) },
      (value) => {
        try {
          this.active();
          emit(channelLiveEventSchema.parse(value));
        } catch {
          onClose();
        }
      },
      onClose,
      signal,
    );
  }
}

/** Narrow adapter dispatch. Business methods remain callable directly by hosts. */
export function invokeApplication(
  session: ApplicationSession,
  method: ApplicationMethod,
  params: unknown,
  identityGeneration: string,
  signal: AbortSignal,
) {
  const cognitive = cognitiveAppApplicationRoute(method);
  if (cognitive) return session.cognitiveApp(cognitive.method, params);
  const view = cognitiveAppViewApplicationRoute(method);
  if (view) return session.cognitiveAppView(view.method, params);
  switch (method) {
    case "platform.bootstrap":
      return params &&
        typeof params === "object" &&
        (params as { includeStartup?: unknown }).includeStartup === true
        ? session.platformBootstrapWithStartup(identityGeneration, params)
        : session.platformBootstrap(identityGeneration);
    case "profile.read":
      return session.readProfile();
    case "web-search-settings.read":
      return session.readWebSearchSettings();
    case "web-search-settings.update":
      return session.updateWebSearchSettings(params);
    case "profile.update":
      return session.updateProfile(params);
    case "profile.avatar.set":
      return session.setProfileAvatar(params);
    case "profile.avatar.clear":
      return session.clearProfileAvatar(params);
    case "profile.avatar.read":
      return session.readProfileAvatar(params);
    case "runtime.snapshot":
      return session.platformRuntimeSnapshot();
    case "runtime.navigation":
      return session.platformRuntimeNavigation(params);
    case "connection.check":
      return session.connectionDetails(signal);
    case "connection.configure":
      return session.configureConnection(params, signal);
    case "bookmarks.list":
      return session.listBookmarks(params);
    case "bookmarks.command":
      return session.commandBookmark(params);
    case "apps.list":
      return session.listUiPackages();
    case "apps.install":
      return session.installUiPackage(params);
    case "apps.uninstall":
      return session.uninstallUiPackage(params);
    case "app-views.list":
      return session.listPlatformAppViews();
    case "app-views.launch":
      return session.launchPlatformAppView(params);
    case "app-views.save":
      return session.savePlatformAppView(params);
    case "app-views.close":
      return session.closePlatformAppView(params);
    case "spaces.ensure":
      return session.ensurePlatformSpaces();
    case "platform.whoami":
      return session.whoami();
    case "collaborators.list":
      return session.listCollaborators(params ?? {});
    case "collaborators.create":
      return session.createCollaborator(params);
    case "collaborators.update": {
      const { collaboratorId, ...patch } = z
        .object({ collaboratorId: identifier })
        .passthrough()
        .parse(params);
      return session.updateCollaborator(collaboratorId, patch);
    }
    case "collaborators.revoke": {
      const { collaboratorId } = z
        .object({ collaboratorId: identifier })
        .strict()
        .parse(params);
      return session.revokeCollaborator(collaboratorId);
    }
    case "collaborators.invocations.list": {
      const parsed = z
        .object({
          collaboratorId: identifier.optional(),
          conversationId: identifier.optional(),
          status: z
            .enum(["running", "completed", "failed", "cancelled"])
            .optional(),
          limit: z.number().int().min(1).max(100).optional(),
          after: z
            .object({
              createdAt: z.string(),
              invocationId: identifier,
            })
            .strict()
            .optional(),
        })
        .strict()
        .parse(params ?? {});
      return session.listCollaboratorInvocations(parsed);
    }
    case "collaborators.invocations.cancel": {
      const { invocationId } = z
        .object({ invocationId: identifier })
        .strict()
        .parse(params);
      return session.cancelCollaboratorInvocation(invocationId);
    }
    case "collaborators.invoke":
      return session.invokeCollaborator(params);
    case "collaborators.sessions.list": {
      const { collaboratorId, ...options } = z
        .object({
          collaboratorId: identifier,
          cwd: z.string().trim().min(1).max(1000).optional(),
          limit: z.number().int().min(1).max(40).optional(),
        })
        .strict()
        .parse(params ?? {});
      return session.listCollaboratorSessions(collaboratorId, options);
    }
    case "collaborators.bridge.status": {
      const { collaboratorId } = z
        .object({ collaboratorId: identifier })
        .strict()
        .parse(params);
      return session.getCollaboratorBridgeStatus(collaboratorId);
    }
    case "api-tokens.list":
      return session.listApiTokens(params ?? {});
    case "api-tokens.create":
      return session.createApiToken(params);
    case "api-tokens.revoke": {
      const { tokenId } = z
        .object({ tokenId: identifier })
        .strict()
        .parse(params);
      return session.revokeApiToken(tokenId);
    }
    case "projects.list":
      return session.listPlatformProjects(params);
    case "projects.get":
      return session.getPlatformProject(params);
    case "projects.overview":
      return session.getPlatformProjectOverview(params);
    case "projects.understanding":
      return session.getPlatformProjectUnderstanding(params);
    case "projects.create":
      return session.createPlatformProject(params);
    case "projects.rename":
      return session.renamePlatformProject(params);
    case "projects.update":
      return session.updatePlatformProject(params);
    case "projects.state":
      return session.changePlatformProjectState(params);
    case "projects.app-links.list":
      return session.listPlatformProjectAppLinks(params);
    case "projects.app-links.upsert":
      return session.upsertPlatformProjectAppLink(params);
    case "projects.app-links.remove":
      return session.removePlatformProjectAppLink(params);
    case "conversations.list":
      return session.listPlatformConversations(params);
    case "conversations.navigation":
      return session.listAccessiblePlatformConversations(params);
    case "conversations.update":
      return session.updatePlatformConversation(params);
    case "conversations.history":
      return session.platformConversationHistory(params);
    case "conversations.search":
      return session.searchPlatformConversation(params);
    case "discussions.list":
      return session.platformCommentDiscussions(params);
    case "discussions.read":
      return session.platformCommentDiscussion(params);
    case "discussions.history":
      return session.platformCommentDiscussionHistory(params);
    case "discussions.message":
      return session.platformCommentDiscussionContent(params);
    case "tasks.list":
      return session.listPlatformTasks(params);
    case "tasks.counts":
      return session.platformTaskCounts();
    case "tasks.get":
      return session.platformTaskHead(params);
    case "tasks.create":
      return session.createPlatformTask(params);
    case "tasks.version":
      return session.getPlatformTaskVersion(params);
    case "tasks.versions":
      return session.listPlatformTaskVersions(params);
    case "tasks.revise":
      return session.revisePlatformTask(params);
    case "tasks.respond":
      return session.respondPlatformTask(params);
    case "tasks.comment":
      return session.commentPlatformTask(params);
    case "tasks.deliver":
      return session.deliverPlatformTask(params);
    case "tasks.review":
      return session.reviewPlatformTask(params);
    case "tasks.responses":
      return session.listPlatformTaskResponses(params);
    case "tasks.run-trace":
      return session.platformTaskRunTrace(params);
    case "tasks.complete":
      return session.completePlatformTask(params);
    case "tasks.run-request":
      return session.requestPlatformTaskRun(params);
    case "tasks.order":
      return session.getPlatformTaskOrder(params);
    case "tasks.reorder":
      return session.reorderPlatformTask(params);
    case "tasks.reorder-selection":
      return session.reorderPlatformTaskSelection(params);
    case "content.list":
      return session.listPlatformContent(params);
    case "references.source":
      return session.platformReferenceSource(params);
    case "references.more":
      return session.platformMoreReferences(params);
    case "content.deliveries":
      return session.listPlatformContentDeliveries(params);
    case "content.counts":
      return session.listPlatformContentCounts(params);
    case "content.get":
      return session.getPlatformContent(params);
    case "content.resolve":
      return session.resolvePlatformContent(params);
    case "content.move":
      return session.movePlatformContent(params);
    case "content.move-new-project":
      return session.createPlatformProjectForContent(params);
    case "content.archive":
      return session.archivePlatformContent(params);
    case "content.unarchive":
      return session.unarchivePlatformContent(params);
    case "content.pin":
      return session.pinPlatformContent(params);
    case "content.star":
      return session.starPlatformContent(params);
    case "content.tags.list":
      return session.listPlatformContentTags(params);
    case "content.tags.update":
      return session.updatePlatformContentTags(params);
    case "content.purge":
      return session.purgePlatformContent(params);
    case "content.storage-candidates":
      return session.listPlatformContentStorageCandidates(params);
    case "content.import-attachment":
      return session.importPlatformContentAttachment(params);
    case "content.graph":
      return session.readPlatformContentGraph(params);
    case "work.link":
      return session.linkPlatformWork(params);
    case "work.update-relation":
      return session.updatePlatformWorkRelation(params);
    case "work.unlink":
      return session.unlinkPlatformWork(params);
    case "work.relations":
      return session.listPlatformWorkRelations(params);
    case "documents.read":
      return session.readPlatformDocument(params);
    case "objects.read":
      return session.readPlatformObject(params);
    case "objects.rename":
      return session.renamePlatformObject(params);
    case "objects.annotations":
      return session.listPlatformObjectAnnotations(params);
    case "objects.annotate":
      return session.annotatePlatformObject(params);
    case "objects.versions":
      return session.listPlatformObjectVersions(params);
    case "documents.create":
      return session.createPlatformDocument(params);
    case "documents.import":
      return session.importPlatformDocument(params);
    case "documents.revise":
      return session.revisePlatformDocument(params);
    case "images.create":
      return session.createPlatformImage(params);
    case "images.revise":
      return session.revisePlatformImage(params);
    case "interactive.create":
      return session.createPlatformInteractive(params);
    case "interactive.revise":
      return session.revisePlatformInteractive(params);
    case "interactive.rows":
      return session.queryPlatformInteractiveRows(params);
    case "interactive.patch":
      return session.patchPlatformInteractiveRows(params);
    case "scripts.read":
      return session.readPlatformScript(params);
    case "scripts.editor.head":
      return session.readPlatformScriptEditorHead(params);
    case "scripts.editor.page":
      return session.readPlatformScriptEditorPage(params);
    case "scripts.editor.detail":
      return session.readPlatformScriptEditorDetail(params);
    case "scripts.snapshot":
      return session.readPlatformScriptSnapshot(params);
    case "scripts.items":
      return session.listPlatformScriptItems(params);
    case "scripts.item":
      return session.readPlatformScriptItem(params);
    case "scripts.create":
      return session.createPlatformScript(params);
    case "scripts.update":
      return session.updatePlatformScript(params);
    case "scripts.rename":
      return session.renamePlatformScript(params);
    case "scripts.item.create":
      return session.createPlatformScriptItem(params);
    case "scripts.item.revise":
      return session.revisePlatformScriptItem(params);
    case "scripts.item.restore":
      return session.restorePlatformScriptItem(params);
    case "scripts.item.workflow":
      return session.transitionPlatformScriptWorkflow(params);
    case "scripts.review.change":
      return session.changePlatformScriptReview(params);
    case "scripts.candidate.decide":
      return session.decidePlatformScriptCandidate(params);
    case "scripts.export.record":
      return session.recordPlatformScriptExport(params);
    case "platform.message":
      return session.platformMessage(params);
    case "input.send":
      return session.sendInput(params);
    case "input.cancel":
      return session.cancelInput(params);
    case "search":
      return session.search(params);
    case "local-files.read":
      return session.localFiles(params);
    case "directories.scope":
      return session.directoryScope(params);
    case "directories.list":
      return session.directories(params);
    case "directories.revoke":
      return session.directories(params, true);
    case "local-files.revoke":
      return session.localFiles(params, true);
    case "local-documents.open-by-id":
      return session.localDocumentOpenById(params);
    case "local-documents.open-authorized-path":
      return session.localDocumentOpenAuthorizedPath(params);
    case "local-documents.list-directory":
      return session.localDocumentListDirectory(params);
    case "local-documents.write":
      return session.localDocumentWrite(params);
    case "local-documents.rebind-confirm":
      return session.localDocumentRebindConfirm(params);
    case "local-documents.list-library":
      return session.localDocumentListLibrary(params);
    case "local-documents.list-recent":
      return session.localDocumentListRecent(params);
    case "local-documents.update":
      return session.localDocumentUpdate(params);
    case "local-documents.remove-from-library":
      return session.localDocumentRemoveFromLibrary(params);
    case "local-documents.tags.list":
      return session.localDocumentListTags();
    case "local-documents.tags.set":
      return session.localDocumentSetTags(params);
    case "local-documents.marks.list":
      return session.localDocumentListMarks(params);
    case "local-documents.marks.add":
      return session.localDocumentAddMark(params);
    case "local-documents.marks.update":
      return session.localDocumentUpdateMark(params);
    case "local-documents.marks.delete":
      return session.localDocumentDeleteMark(params);
    case "local-documents.marks.restore":
      return session.localDocumentRestoreMark(params);
    case "local-documents.promote":
      return session.localDocumentPromote(params);
    case "local-documents.watch":
      return session.localDocumentWatch(params);
    case "local-documents.unwatch":
      return session.localDocumentUnwatch(params);
    case "local-documents.events":
      return session.localDocumentEvents(params);
    case "workspace-code.list-dir":
      return session.workspaceCodeListDir(params);
    case "workspace-code.read-file":
      return session.workspaceCodeReadFile(params);
    case "workspace-code.write-file":
      return session.workspaceCodeWriteFile(params);
    case "workspace-code.git-status":
      return session.workspaceCodeGitStatus(params);
    case "workspace-code.git-diff":
      return session.workspaceCodeGitDiff(params);
    case "workspace-code.list-worktrees":
      return session.workspaceCodeListWorktrees(params);
    case "workspace-code.list-workspaces":
      return session.workspaceCodeListWorkspaces();
    case "workspace-code.promote-to-project":
      return session.workspaceCodePromoteToProject(params);
    case "workspace-code.create-worktree":
      return session.workspaceCodeCreateWorktree(params);
    case "workspace-code.remove-worktree":
      return session.workspaceCodeRemoveWorktree(params);
    case "workspace-code.list-turn-checkpoints":
      return session.workspaceCodeListTurnCheckpoints(params);
    case "workspace-code.turn-diff-files":
      return session.workspaceCodeTurnDiffFiles(params);
    case "workspace-code.rewind-turn":
      return session.workspaceCodeRewindTurn(params);
    case "workspace-code.undo-rewind":
      return session.workspaceCodeUndoRewind(params);
    case "workspace-code.revert-file":
      return session.workspaceCodeRevertFile(params);
    case "workspace-code.revert-hunk":
      return session.workspaceCodeRevertHunk(params);
    case "workspace-code.detect-verify-commands":
      return session.workspaceCodeDetectVerifyCommands(params);
    case "workspace-code.run-verify-command":
      return session.workspaceCodeRunVerifyCommand(params);
    case "workspace-code.cleanup-checkpoints":
      return session.workspaceCodeCleanupCheckpoints(params);
    case "app-private-store.get":
      return session.appPrivateStoreGet(params);
    case "app-private-store.set":
      return session.appPrivateStoreSet(params);
    case "app-private-store.remove":
      return session.appPrivateStoreRemove(params);
    case "app-private-store.list":
      return session.appPrivateStoreList(params);
    case "cognitive-app-sdk.trust-policy.get":
      return session.cognitiveAppSdkTrustPolicyGet(params);
    case "cognitive-app-sdk.trust-policy.set":
      return session.cognitiveAppSdkTrustPolicySet(params);
    case "cognitive-app-sdk.privacy-projection.read":
      return session.cognitiveAppSdkPrivacyProjectionRead(params);
    case "cognitive-app-sdk.async-jobs.list":
      return session.cognitiveAppSdkAsyncJobsList(params);
    case "cognitive-app-sdk.async-jobs.get":
      return session.cognitiveAppSdkAsyncJobsGet(params);
    case "cognitive-app-sdk.async-jobs.cancel":
      return session.cognitiveAppSdkAsyncJobsCancel(params);
    case "cognitive-app-sdk.blobs.begin-upload":
      return session.cognitiveAppBlobBeginUpload(params);
    case "cognitive-app-sdk.blobs.open-read-url":
      return session.cognitiveAppBlobOpenReadUrl(params);
    case "cognitive-app-sdk.blobs.list":
      return session.cognitiveAppBlobList(params);
    case "cognitive-app-sdk.blobs.stat":
      return session.cognitiveAppBlobStat(params);
    case "cognitive-app-sdk.blobs.delete":
      return session.cognitiveAppBlobDelete(params);
    case "cognitive-app-sdk.transport-config.get":
      return session.cognitiveAppSdkTransportConfigGet(params);
    case "cognitive-app-sdk.transport-config.set":
      return session.cognitiveAppSdkTransportConfigSet(params);
    case "cognitive-app-sdk.package.install":
      return session.cognitiveAppSdkPackageInstall(params);
    case "cognitive-app-sdk.oauth.start":
      return session.cognitiveAppSdkOAuthStart(params);
    case "cognitive-app-sdk.oauth.complete":
      return session.cognitiveAppSdkOAuthComplete(params);
    case "cognitive-app-sdk.oauth.status":
      return session.cognitiveAppSdkOAuthStatus(params);
    case "sharing.members.list":
      return session.sharingMembersList(params);
    case "sharing.members.create":
      return session.sharingMembersCreate(params);
    case "sharing.members.update":
      return session.sharingMembersUpdate(params);
    case "sharing.members.pause":
      return session.sharingMembersPause(params);
    case "sharing.members.resume":
      return session.sharingMembersResume(params);
    case "sharing.members.revoke":
      return session.sharingMembersRevoke(params);
    case "sharing.members.delete":
      return session.sharingMembersDelete(params);
    case "sharing.invitations.list":
      return session.sharingInvitationsList(params);
    case "sharing.invitations.create":
      return session.sharingInvitationsCreate(params);
    case "sharing.invitations.revoke":
      return session.sharingInvitationsRevoke(params);
    case "sharing.channels.available":
      return session.sharingChannelsAvailable(params);
    case "sharing.channels.wechat.start":
      return session.sharingChannelsWechatStart(params);
    case "sharing.channels.wechat.get":
      return session.sharingChannelsWechatGet(params);
    case "sharing.channels.wechat.cancel":
      return session.sharingChannelsWechatCancel(params);
    case "sharing.channels.wechat.verify":
      return session.sharingChannelsWechatVerify(params);
    case "sharing.channels.unbind":
      return session.sharingChannelsUnbind(params);
    case "sharing.usage.summary":
      return session.sharingUsageSummary(params);
    case "models":
      return session.models();
    case "model-settings.read":
      return session.modelSettings(undefined, signal);
    case "model-settings.update":
      return session.modelSettings(params, signal, true);
    case "keychain.read":
      return session.keychainRead(params, signal);
    case "keychain.scope-options":
      return session.keychainScopeOptions(params, signal);
    case "keychain.inspect":
      return session.keychainInspect(params, signal);
    case "keychain.put":
      return session.keychainPut(params, signal);
    case "keychain.import":
      return session.keychainImport(params, signal);
    case "keychain.delete":
      return session.keychainDelete(params, signal);
    case "keychain.fulfill-secret-request":
      return session.keychainFulfillSecretRequest(params, signal);
    case "composer-preferences.read":
      return session.readComposerPreferences();
    case "composer-preferences.update":
      return session.updateComposerPreferences(params);
    case "principal-authority.read":
      return session.readPrincipalAuthority();
    case "principal-authority.update-policy":
      return session.updatePrincipalAuthorityPolicy(params);
    case "principal-authority.leases.list":
      return session.listPrincipalAuthorityLeases(params);
    case "principal-authority.leases.revoke":
      return session.revokePrincipalAuthorityLease(params);
    case "principal-authority.leases.revoke-all":
      return session.revokeAllPrincipalAuthorityLeases(params);
    case "principal-authority.directories.revoke":
      return session.revokePrincipalAuthorityDirectory(params);
    case "session-permissions.read":
      return session.readSessionPermissions(params);
    case "session-permissions.update":
      return session.updateSessionPermissions(params);
    case "session-execution-target.rename":
      return session.renameSessionTarget(params);
    case "session-evaluation.read":
      return session.readSessionEvaluation(params);
    case "session-context-budget.read":
      return session.readSessionContextBudget(params);
    case "session-context-budget.update":
      return session.updateSessionContextBudget(params);
    case "session-evaluation.update":
      return session.updateSessionEvaluation(params);
    case "asset.add":
      return session.addAsset(params);
    case "attachment.add":
      return session.addAttachment(params);
    case "pdf.import":
      return session.importPdf(params);
    case "reader.import":
      return session.importReading(params);
    case "reader.read":
      return session.readPlatformReaderSection(params);
    case "reader.book":
      return session.readPlatformReaderBook(params);
    case "reader.contents":
      return session.readPlatformReaderContents(params);
    case "reader.state":
      return session.readPlatformReaderState(params);
    case "reader.marks":
      return session.readPlatformReaderMarks(params);
    case "reader.command":
      return session.commandPlatformReader(params);
    case "reader.ocr":
      return session.readingOcr(params);
    case "execution.snapshot":
      return session.executionSnapshot(params);
    case "user-input.read":
      return session.readUserInputTarget(params);
    case "session-files.read":
      return session.readSessionTargetFile(params, signal);
    case "terminal.catalog":
      return session.terminalCatalog(params);
    case "terminal.read":
      return session.terminalRead(params);
    case "terminal.command":
      return session.terminalCommand(params);
    case "terminal.open":
      return session.terminalOpen(params);
    case "execution.computer":
      return session.executionComputer(params);
    case "execution.request":
      return session.executionRequest(params);
    case "execution.approval":
      return session.executionApproval(params);
    case "execution.result":
      return session.executionResult(params);
    case "execution.control":
      return session.executionControl(params);
    case "objective.read":
      return session.objectiveRead(params);
    case "objective.control":
      return session.objectiveControl(params);
    case "routines.invoke":
      return session.routine(params);
    case "schedule.control":
      return session.scheduleControl(params);
    case "task.snapshot":
      return session.taskSnapshot(params);
    case "task.run-history":
      return session.taskRunHistory(params);
    case "task.run-status":
      return session.taskRunStatus(params);
    case "task.control":
      return session.taskControl(params);
    case "speech.status":
      return session.speechStatus();
    case "speech.transcribe":
      return session.transcribe(params, signal);
    case "speech.stream":
      return session.speechStream(params, signal);
    case "speech.synthesize":
      return session.synthesize(params, signal);
    case "notifications.read":
      return session.notifications();
    case "notifications.control":
      return session.controlNotifications(params);
    case "browser.register":
      return session.browserRegister(params);
    case "browser.exchange":
      return session.browserRegister(params, true);
    case "channels.catalog":
      return session.channelCatalog();
    case "channels.list":
      return session.listChannelAccounts(params);
    case "channels.get":
      return session.getChannelAccount(params);
    case "channels.update":
      return session.updateChannelAccount(params);
    case "channels.delete":
      return session.deleteChannelAccount(params);
    case "channels.claim.manual":
      return session.claimChannelAccountManual(params);
    case "channels.claim.regenerate":
      return session.regenerateChannelClaimCode(params);
    case "channels.login.start":
      return session.startChannelLogin(params);
    case "channels.login.get":
      return session.getChannelLogin(params);
    case "channels.login.verify-code":
      return session.submitChannelVerifyCode(params);
    case "channels.login.cancel":
      return session.cancelChannelLogin(params);
    case "channels.deliveries.list":
      return session.listChannelDeliveries(params);
    case "channels.deliveries.retry":
      return session.retryChannelDelivery(params);
    case "monitor.read":
      return session.monitorRead(params, signal);
    case "monitor.control":
      return session.monitorControl(params, signal);
    case "cognition.read":
      return session.cognitionRead(params, signal);
    case "cognition.frame":
      return session.cognitionFrame(params, signal);
    case "cognition.search":
      return session.cognitionSearch(params, signal);
    case "cognition.mutate":
      return session.cognitionMutate(params, signal);
    default:
      throw new DomainError("invalid", "不支持这个应用操作。");
  }
}
