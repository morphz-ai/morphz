import { RoutineRepository, routineColumn, routineRetirementPage } from "./routine-store.js";
import { routineAppId } from "../../core/src/routine.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Pool } from "pg";
import { z } from "zod";
import {
  channelAccountStatusSchema,
  channelDeliveryStateSchema,
  unsafeChannelReplay,
  channelKindSchema,
  channelOutboundModeSchema,
  type ChannelAccountStatus,
  type ChannelAccountView,
  type ChannelDeliveryDirection,
  type ChannelDeliveryOrigin,
  type ChannelDeliveryState,
  type ChannelDeliveryView,
  type ChannelKind,
  type ChannelOutboundMode,
} from "../../core/src/channels.js";
import {
  reasoningEffortSchema,
  type ReasoningEffort,
} from "../../core/src/inference.js";
import {
  applicationInstanceSchema,
  parseApplicationViewState,
  browserApplication,
  terminalApplication,
  monitorApplication,
  routineApplication,
  cognitionApplication,
  codeApplication,
  collaboratorsApplication,
  objectsApplication,
  readerApplication,
  scriptStudioApplication,
  writingApplication,
  uiPackageHeaderSchema,
  type ApplicationInstance,
  type UiPackageHeader,
} from "../../core/src/applications.js";
import { morphzAgentAccess } from "../../core/src/model.js";
import {
  formatProjectRetirementBlockedMessage,
  type ProjectRetirementBlocker,
  type ProjectRetirementConflictDetails,
} from "../../core/src/projects.js";
import {
  WORK_RELATION_KINDS,
  WORK_RELATION_PAIR_MAX_REASONS,
  WORK_RELATION_REASON_MAX,
  normalizeWorkRelationReason,
  type WorkRelationKind,
} from "../../core/src/work-relations.js";
import {
  apiTokenCreateInputSchema,
  collaboratorContextSharingSchema,
  collaboratorCreateInputSchema,
  collaboratorInvocationPermissionModeSchema,
  collaboratorInvocationStatusSchema,
  collaboratorKindSchema,
  collaboratorOutboundDriverSchema,
  collaboratorOutboundPermissionPolicySchema,
  collaboratorProjectAccessSchema,
  collaboratorScopeSchema,
  collaboratorStatusSchema,
  collaboratorUnfiledDocAccessSchema,
  collaboratorUnfiledTaskAccessSchema,
  collaboratorUpdateInputSchema,
  defaultCollaboratorScopes,
  defaultOwnerTokenScopes,
  ownerTokenScopeSchema,
  type CollaboratorContextSharing,
  type CollaboratorInvocationPermissionMode,
  type CollaboratorInvocationStatus,
  type CollaboratorKind,
  type CollaboratorOutboundDriver,
  type CollaboratorOutboundPermissionPolicy,
  type CollaboratorProjectAccess,
  type CollaboratorScope,
  type CollaboratorStatus,
  type CollaboratorUnfiledDocAccess,
  type CollaboratorUnfiledTaskAccess,
  type OwnerTokenScope,
} from "../../core/src/collaborators.js";
import {
  parseCognitiveAppApplicationTarget,
  type CognitiveAppApplicationTarget,
} from "../../core/src/cognitive-app-application-target.js";
import {
  parseCognitiveAppRequest,
  type CognitiveAppRequestMap,
} from "../../core/src/cognitive-app-api.js";
import {
  parseCognitiveAppViewRequest,
  type CognitiveAppViewRequestMap,
  type CognitiveAppViewLocation,
} from "../../core/src/cognitive-app-view-api.js";
import {
  notificationStateSchema,
  notificationIdSchema,
  type NotificationState,
} from "../../core/src/notification-state.js";
import {
  webSearchProviders,
  webSearchSettingsCommandSchema,
  webSearchSettingsStateSchema,
  type WebSearchProvider,
  type WebSearchSettingsState,
} from "../../core/src/web-search-settings.js";
import type { WebSearchCredentials } from "./web-search-credentials.js";
import { platformSchemaSql } from "./schema.js";
import { ensureApplicationInstallation } from "./application-installation.js";
import {
  createCognitiveAppRegistry,
  type CognitiveAppConsentRequest,
  type CognitiveAppGrantChange,
  type CognitiveAppRegistryCatalogRequest,
  type CognitiveAppHostConnectionRequest,
  type CognitiveAppTargetRequest,
  type CognitiveAppTargetSnapshot,
  type CognitiveAppVersion,
  type CognitiveAppConnection,
  type CognitiveAppViewBinding,
  type CognitiveAppViewMetadata,
} from "./cognitive-app-registry.js";
import {
  createCognitiveAppCommands,
  type CognitiveAppCommandSnapshot,
  type CognitiveAppCommandPage,
} from "./cognitive-app-commands.js";
import {
  createCognitiveAppProjection,
  type CognitiveAppProjectionResult,
} from "./cognitive-app-projection.js";
import { readCognitiveAppUiByteProof } from "./cognitive-app-ui-proof.js";
import {
  parseBrowserNavigationState,
  type BrowserNavigationState,
} from "../../cognitive-app-sdk/src/browser-wire.js";
import {
  domainProtocol,
  parseCognitiveAppDefinition,
  validateOperationValue,
  parseOperationResources,
  parseProtocolValue,
  parseWireJson,
  type CognitiveAppDefinition,
  type ConversationReadTier,
  type JsonValue,
  type OperationAuthority,
  type OperationDefinition,
  type OperationResourceReference,
  type TrustTier,
} from "../../cognitive-app-sdk/src/protocol.js";
import {
  createAsyncJob,
  deleteAppPrivateStoreEntry,
  getAppPrivateStoreEntry,
  getAsyncJob,
  getCognitiveAppTrustPolicy,
  getTransportConfig,
  listAppPrivateStoreEntries,
  listAsyncJobs,
  listUiPackageAssets,
  putUiPackageAsset,
  readBoundedPrivacyProjection,
  requestCancelAsyncJob,
  setAppPrivateStoreEntry,
  updateAsyncJob,
  upsertCognitiveAppTrustPolicy,
  upsertTransportConfig,
  v26MigrationSql,
  type AppPrivateStoreEntry,
  type AppPrivateStorePage,
  type AppUiPackageAssetRecord,
  type BoundedPrivacyProjectionPage,
  type CognitiveAppAsyncJobRecord,
  type CognitiveAppAsyncJobStatus,
  type CognitiveAppTransportConfigRecord,
  type CognitiveAppTransportKind,
  type CognitiveAppTransportMode,
  type CognitiveAppTrustPolicy,
} from "./cognitive-app-sdk-store.js";
import {
  canonicalJsonBytes,
  domainWireLimits,
  parseDomainActor,
  type DomainActor,
} from "../../cognitive-app-sdk/src/domain-wire.js";
import {
  profileAvatarMediaSchema, profileAvatarSnapshotSchema,
  type ProfileAvatarMedia, type ProfileAvatarSnapshot, type ProfileSubject,
} from "../../core/src/profile.js";
import type { NavigationRevisions } from "../../core/src/application-api.js";
import {
  understandingSourcesSchema,
  type UnderstandingSource,
} from "../../core/src/understanding.js";
import {
  taskRunAdmissionSchema,
  taskRunRuntimeReceiptSchema,
  preparedTaskRunSchema,
  prepareTaskAdmission,
  taskPreparationEventId,
  type TaskRunAdmission,
  type TaskRunRuntimeReceipt,
  type TaskRunPrerequisite,
  type PreparedTaskRun,
} from "./task-run-admission.js";
import { taskSourceEventSchema, taskSourceReceiptSchema, taskSourceRequest, type TaskSourceEvent, type TaskSourceDestination, type TaskSourceReceipt } from "./task-run-source.js";
import {
  acquireSharedPostgresPool,
  postgresQuery,
  postgresSql,
  safeInteger,
  schemaHash,
  verifySchemaObjects,
  sqliteQuery,
  withSqliteWriteGate,
  markSqlAccessChanged,
  prepareSqlCommit,
  publishSqlCommit,
  hasSqlChanges,
  markSqlCommitNotified,
  postgresSqlCommitToken,
  type SqlQuery as Query,
  type SqlRow as Row,
  type SqlScalar as Scalar,
} from "../../storage/src/sql.js";
import {
  sqliteChangeSource,
  postgresChangeSource,
  postgresCommitChannel,
  type SqlChangeSource,
} from "../../storage/src/commit-notifications.js";

type Backend =
  | { kind: "sqlite"; database: DatabaseSync; writeGateKey: string | null }
  | {
      kind: "postgres";
      pool: Pool;
      releasePool: () => Promise<void>;
      schema: string;
    };
type ContentFilter = {
  projectId?: string;
  contentIds?: string[];
  appObjectIds?: string[];
  appId?: string;
  appIds?: string[];
  sourceAppId?: string;
  kind?: string;
  kinds?: string[];
  availability?: string;
  archived?: "exclude" | "only" | "all";
  includeDeleted?: boolean;
  pinnedOnly?: boolean;
  starredOnly?: boolean;
  query?: string;
};
type ContentOrder = "updated" | "created" | "title" | "archived" | "size";
export type ApplicationProviderRoute = {
  routeKind: "service" | "node";
  routeRef: string;
  nodeId?: string;
};

function matchesApplicationProviderRoute(
  actual: {
    route_kind: string;
    route_ref: string;
    node_id: string | null;
  },
  expected: ApplicationProviderRoute,
) {
  return (
    actual.route_kind === expected.routeKind &&
    actual.route_ref === expected.routeRef &&
    actual.node_id === (expected.nodeId ?? null)
  );
}
type TeamCredentialBinding = {
  principalId: string;
  actantId: string;
  credentialHash: string;
};
export type CollaboratorGrant = {
  collaboratorId: string;
  tenantId: string;
  ownerPrincipalId: string;
  principalId: string;
  actantId: string;
  conversationId: string;
  name: string;
  kind: CollaboratorKind;
  role: string | null;
  status: CollaboratorStatus;
  scopes: CollaboratorScope[];
  projectAccess: CollaboratorProjectAccess;
  projectIds: string[];
  unfiledTaskAccess: CollaboratorUnfiledTaskAccess;
  unfiledDocAccess: CollaboratorUnfiledDocAccess;
  contextSharing: CollaboratorContextSharing;
};
export type CollaboratorRow = {
  collaborator_id: string;
  tenant_id: string;
  owner_principal_id: string;
  principal_id: string;
  actant_id: string;
  conversation_id: string;
  name: string;
  kind: CollaboratorKind;
  role: string | null;
  status: CollaboratorStatus;
  scopes: CollaboratorScope[];
  project_access: CollaboratorProjectAccess;
  project_ids: string[];
  unfiled_task_access: CollaboratorUnfiledTaskAccess;
  unfiled_doc_access: CollaboratorUnfiledDocAccess;
  context_sharing: CollaboratorContextSharing;
  outbound_driver: CollaboratorOutboundDriver | null;
  outbound_enabled: boolean;
  outbound_permission_policy: CollaboratorOutboundPermissionPolicy;
  outbound_allow_background: boolean;
  outbound_default_cwd: string | null;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
};
export type CollaboratorInvocationRow = {
  invocation_id: string;
  tenant_id: string;
  owner_principal_id: string;
  collaborator_id: string;
  conversation_id: string;
  task_id: string | null;
  initiated_by_input_id: string | null;
  driver: CollaboratorOutboundDriver;
  status: CollaboratorInvocationStatus;
  prompt: string;
  cwd: string;
  permission_mode: CollaboratorInvocationPermissionMode;
  external_session_id: string | null;
  resumed_session_id: string | null;
  output_text: string | null;
  progress_text: string | null;
  error_message: string | null;
  exit_code: number | null;
  started_at: string;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
};
export type ApiTokenRow = {
  token_id: string;
  tenant_id: string;
  owner_principal_id: string;
  collaborator_id: string | null;
  collaborator_name: string | null;
  collaborator_kind: CollaboratorKind | null;
  name: string;
  token_prefix: string;
  scopes: OwnerTokenScope[];
  status: "active" | "revoked" | "expired";
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
};
export type AuthenticatedApiToken = {
  tokenId: string;
  tokenPrefix: string;
  tenantId: string;
  ownerPrincipalId: string;
  scopes: OwnerTokenScope[];
  collaborator: CollaboratorGrant | null;
};
export type PlatformAuthorityVerifier = {
  /** Resolve a host-only credential to the current authenticated identity.
   * For an Agent, the adapter must resolve the persisted Runtime input or
   * admitted task run and its Human; model parameters are never identity.
   */
  resolveActor(request: PlatformActor): Promise<{
    tenantId: string;
    principalId: string;
    actantId: string;
    kind: "human" | "agent" | "collaborator";
    runtimeInputId: string | null;
    collaborator?: CollaboratorGrant;
    /** Only a verified, non-delegated Runtime input may carry this evidence. */
    readerInput?: ReaderInput;
    /** For Agent invocations, the persisted input's authenticated Human. */
    initiatingHumanActantId?: string;
    /** A trusted Runtime ingress may bind Agent authority to one input project. */
    scopeProjectId?: string;
    /** Exact Platform admission for a Runtime-scheduled task with no chat
     * input. Only a trusted Host verifier may assert this provenance. */
    runtimeTaskRun?: {
      sessionId: string;
      scheduleId: string;
      eventId: string;
    };
  } | null>;
  resolveActant(request: {
    tenantId: string;
    actantId: string;
  }): Promise<{ principalId: string; kind: "human" | "agent" } | null>;
  /** The tenant's current Morphz Agent, resolved by trusted identity state.
   * A project-creation request must not name its own privileged member. */
  resolveProjectAgent(request: {
    tenantId: string;
  }): Promise<{ principalId: string; actantId: string } | null>;
  /** Profile presentation uses the kernel Agent ID, not the display Actant ID.
   * Only the trusted Host can bind this ID and its current edit policy. */
  resolveProfileAgent?(request: { tenantId: string; principalId: string }): Promise<{ agentId: string; editable: boolean } | null>;
  verifyProfileAvatar?(request: { actor: PlatformActor; subject: ProfileSubject; subjectId: string; media: ProfileAvatarMedia }): Promise<boolean>;
  verifyApplicationObject(request: {
    tenantId: string;
    principalId: string;
    actantId: string;
    runtimeInputId: string | null;
    /** Distinct from a chat input: the admitted Runtime task-run event. */
    runtimeTaskRunEventId: string | null;
    instanceId: string;
    objectId: string;
    versionRef: string;
    kind: string;
    title: string;
    projectId: string;
    receiptId: string;
    proof: string;
  }): Promise<boolean>;
};
export type PlatformActor = {
  /** Supplied by the trusted Client/Runtime ingress, never model arguments. */
  credential: string;
};
/** A Host-owned login credential. Only hashes and a CSRF nonce are persisted;
 * Runtime Sessions and Agent messages are never stored in this table. */
export type TeamLoginSession = {
  sessionHash: string;
  csrf: string;
  principalId: string;
  actantId: string;
  credentialHash: string;
  expiresAt: number;
};
export type UiPackageVersion = {
  appId: string;
  version: string;
  installedByPrincipalId: string;
  header: UiPackageHeader;
  storeId: string;
  artifactId: string;
  artifactRevision: number;
  sha256: string;
  byteLength: number;
  installedAt: string;
  /** Exact immutable declaration classification, never a consent grant. */
  cognitive?: { definitionHash: string };
};
/** Host-internal evidence from an owning App's committed outbox. This is not
 * a Client credential: every projection is checked against the exact App
 * receipt through verifyApplicationObject before Platform changes its catalog.
 */
export type CommittedAppOrigin = {
  tenantId: string;
  principalId: string;
  actantId: string;
  runtimeInputId: string | null;
  runtimeTaskRunEventId?: string | null;
  instanceId: string;
  receiptId: string;
};
export type ReaderInput =
  | { kind: "direct" }
  | {
      kind: "channel";
      accountId: string;
      channel: string;
      conversationId: string;
      sessionId: string;
      runtimePrincipalId: string;
    };

type ResolvedActor = {
  tenantId: string;
  principalId: string;
  actantId: string;
  kind: "human" | "agent" | "provider" | "collaborator";
  runtimeInputId: string | null;
  collaborator?: CollaboratorGrant;
  readerInput?: ReaderInput;
  initiatingHumanActantId?: string;
  scopeProjectId?: string;
  runtimeTaskRun?: {
    sessionId: string;
    scheduleId: string;
    eventId: string;
  };
  /** Outbox recovery retains the committed source without a live credential. */
  committedTaskRunEventId?: string;
};
/** Only created privately after the real capabilities resolver succeeds,
 * before SQL. The optional legacy guard argument is never a caller port. */
type PreparedExecutor = {
  tenantId: string;
  actantId: string;
  principalId: string;
  kind: "agent";
};
type PreparedCognitiveActor = {
  actor: ResolvedActor;
  domainActor: DomainActor;
  executor?: PreparedExecutor;
};
/** Host-internal describe/alias proof. Not part of SDK, Client, Agent or iframe
 * requests. The Gateway must authenticate describe before supplying it; this
 * Store boundary checks exact installation/consent and never verifies network. */
export type HostVerifiedCognitiveConnectionProof = {
  purpose: "connection-setup";
  appId: string;
  version: string;
  definitionHash: string;
  serviceId: string;
  dataAuthorityId: string;
  hostBindingId: string;
};
export type HostVerifiedCognitiveConnectionCreate = {
  /** Original public request, including its original optional CAS premises. */
  request: CognitiveAppRequestMap["connect"];
  proof: HostVerifiedCognitiveConnectionProof;
  /** The actual handshake snapshot is separate from durable request identity. */
  verifiedGrantRevision: number;
  verifiedActor: DomainActor;
  now?: string;
};
export type HostVerifiedCognitiveConnectionChange = {
  proof: HostVerifiedCognitiveConnectionProof;
  connectionId: string;
  expectedRevision: number;
  expectedGrantRevision?: number;
  state: "active" | "disabled" | "unavailable";
  now?: string;
};
export type CognitiveAppOperationResolutionRequest =
  CognitiveAppTargetRequest & {
    projectId: string;
    operationId: string;
    parameters: unknown;
    resources: unknown;
  };
/** A current policy snapshot, NOT permission to dispatch later. Command
 * admission/first dispatch must recheck this same authority in their own q. */
export type ResolvedCognitiveAppOperation = {
  actor: DomainActor;
  target: CognitiveAppTargetSnapshot;
  operation: OperationDefinition;
  parameters: JsonValue;
  resources: readonly OperationResourceReference[];
};
export type CognitiveAppObjectReadRequest = CognitiveAppTargetRequest & {
  projectId: string;
  object: OperationResourceReference;
  maxBytes: number;
  /** Internal exact-directory constraint; not part of author/browser wire. */
  contentId?: string;
};
/** Current read-policy snapshot only. The owning App must still prove the
 * exact requested historical version and bounded original response. */
export type ResolvedCognitiveAppObjectRead = {
  actor: DomainActor;
  target: CognitiveAppTargetSnapshot;
  object: OperationResourceReference;
  maxBytes: number;
};
export type CognitiveAppViewReceipt = {
  viewId: string;
  viewRevision: number;
  bindingRevision: number;
};
export type CognitiveAppViewMutationResult = {
  receipt: CognitiveAppViewReceipt;
  replayed: boolean;
};
export type CognitiveAppViewLaunchRequest = CognitiveAppTargetRequest & {
  commandId: string;
  projectId: string;
  expectedViewRevision: number;
  expectedBindingRevision: number;
  now?: string;
};
export type CognitiveAppViewReadRequest = {
  viewId: string;
  expectedViewRevision: number;
  expectedBindingRevision: number;
};
/** Host-only gate snapshot. installedBy is retained private ownership metadata,
 * not a public caller-supplied byte owner or lasting frame authority. */
export type PreparedCognitiveAppUiRead = {
  actor: DomainActor;
  view: ApplicationInstance;
  binding: CognitiveAppViewBinding;
  target: CognitiveAppTargetSnapshot;
  uiPackage: UiPackageVersion;
};

export type CognitiveAppCommandRequest =
  CognitiveAppOperationResolutionRequest & { commandId: string };
export type PreparedCognitiveAppCommand = {
  command: CognitiveAppCommandSnapshot;
  operation: OperationDefinition;
  parameters: JsonValue;
};
/** Host-private disclosure gate: original admission and this actual reader are
 * different facts. The old command's actor cannot prove a current caller. */
export type CognitiveAppCommandDisclosure = {
  command: CognitiveAppCommandSnapshot;
  actor: DomainActor;
};
export type PreparedCognitiveAppReceiptRecovery = {
  command: CognitiveAppCommandSnapshot;
  definition: CognitiveAppDefinition;
  connection: CognitiveAppConnection & { hostBindingId: string };
};
export type CognitiveAppConnectionStateRequest = {
  appId: string;
  version: string;
  connectionId: string;
  expectedRevision: number;
  state: "active" | "disabled" | "unavailable";
  expectedDefinitionHash?: string;
  expectedGrantRevision?: number;
  now?: string;
};
/** Fixed Host authority, never registered on Client/Agent/iframe transports. */
export type CognitiveAppHostCommandRequest = {
  tenantId: string;
  commandId: string;
};
type CognitiveAppOperationDeclaration = {
  version: CognitiveAppVersion;
  operation: OperationDefinition;
  parameters: JsonValue;
  resources: readonly OperationResourceReference[];
};
export type ContentRow = {
  content_id: string;
  app_id: string;
  instance_id: string;
  provider_revision: number;
  app_object_id: string;
  project_id: string;
  kind: string;
  title: string;
  observed_version_ref: string | null;
  availability: string;
  revision: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  pinned_at: string | null;
  starred_at: string | null;
  author_kind: "human" | "agent" | "imported";
  source_task_id: string | null;
  preview_excerpt: string | null;
  byte_length: number;
  source_app_id: string | null;
};
/** A Platform reference used to ask the owning app for an exact version.
 * observedVersionRef is only a catalog CAS premise, never the app head. */
export type TaskWatchSource =
  | { kind: "task"; sourceId: string; projectId: string; revision: number }
  | {
      kind: "content";
      sourceId: string;
      projectId: string;
      appId: string;
      instanceId: string;
      objectId: string;
      catalogRevision: number;
      providerRevision: number;
      observedVersionRef: string | null;
    };
export type TaskWatchSourceReader = (
  actor: PlatformActor,
  source: Extract<TaskWatchSource, { kind: "content" }>,
) => Promise<string>;
export type TaskSourceRun = {
  admission: TaskRunAdmission;
  sequence: number;
  controlRevision: number;
  sourceSignature: string;
  runtime: TaskRunLink["runtime"];
};
export function objectOriginSql(kind: "content" | "task" | "project") {
  const operation =
    kind === "content"
      ? "operation='record-content'"
      : kind === "task"
        ? "operation='create-task'"
        : "operation IN ('create-project','create-project-for-content')";
  return `SELECT runtime_input_id,operation FROM command_receipts
    WHERE tenant_id=? AND result_ref=? AND runtime_input_id IS NOT NULL AND operation IN ('create-task','create-project','create-project-for-content','record-content')
    AND ${operation} ORDER BY committed_at,command_id LIMIT 1`;
}

export type ObjectReceiptRow = {
  command_id: string;
  runtime_input_id: string;
  committed_at: string;
  operation:
    | "create-routine"
    | "create-task"
    | "create-project"
    | "create-project-for-content"
    | "record-content";
  result_ref: string | null;
  title: string | null;
  revision: number | null;
  archived_at: string | null;
  assignee_id: string | null;
  execution: string | null;
  delivery: string | null;
};

export type ContentDeliveryRow = {
  command_id: string;
  operation: "record-content" | "refresh-content";
  runtime_input_id: string;
  source_project_id: string;
  content_id: string;
  project_id: string;
  app_id: string;
  app_object_id: string;
  kind: string;
  title: string;
  availability: string;
  version_ref: string;
  committed_at: string;
};
type AppViewRow = {
  view_id: string;
  project_id: string;
  app_id: string;
  package_version: string;
  state_json: string;
  revision: number | string;
  status: "open" | "closed";
  created_at: string;
  updated_at: string;
};
const builtinViewApps = [
  terminalApplication,
  monitorApplication,
  routineApplication,
  cognitionApplication,
  codeApplication,
  collaboratorsApplication,
  objectsApplication,
  browserApplication,
  readerApplication,
  scriptStudioApplication,
  writingApplication,
];
function appView(row: AppViewRow): ApplicationInstance {
  return applicationInstanceSchema.parse({
    id: row.view_id,
    workspaceId: row.project_id,
    applicationId: row.app_id,
    applicationVersion: row.package_version,
    state: JSON.parse(row.state_json),
    revision: safeInteger(row.revision, "应用窗口修订"),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}
export type TaskRunSummary = {
  runNumber: number;
  taskRevision: number;
  scheduleStatus:
    | "queued"
    | "paused"
    | "dispatched"
    | "completed"
    | "cancelled";
  threadStatus: "open" | "completed" | "failed" | "cancelled" | null;
  intervalSeconds: number | null;
  paused: boolean;
  stopRequested: boolean;
  sourceStopped: boolean;
  controlPending: "pause" | "resume" | "cancel" | null;
  bridgeError: string;
};
export type TaskRow = {
  task_id: string;
  project_id: string;
  title: string;
  description: string;
  assignee_id: string | null;
  assignment: "proposed" | "accepted" | "declined";
  execution: string;
  delivery: "none" | "ready" | "accepted";
  due_date: string | null;
  scheduled_for: string | null;
  snooze_until: string | null;
  order_rank: number;
  revision: number;
  updated_at: string;
};
/** One authorized list row carries the current immutable version. A Client
 * must not issue one version request per task just to render the list. */
export type TaskListRow = TaskRow & {
  created_by_principal_id: string;
  created_by_actant_id: string;
  origin_conversation_id: string | null;
  origin_project_id: string | null;
  origin_thread_id: string | null;
  source_body: string | null;
  created_at: string;
  head_version: TaskVersionRow;
  latest_run: TaskRunSummary | null;
  downstream_blocking_count: number;
  response_count: number;
};
export type TaskCountSummary = {
  projectId: string;
  total: number;
  pending: number;
  mineOpen: number;
  actionableOpen: number;
  reviewReady: number;
  delegatedOpen: number;
  latestActivityAt: string;
};
export type TaskListFilter = {
  /** Resolved from the trusted actor, never a caller-supplied principal ID. */
  owner?: "mine" | "human" | "agent" | "all";
  assigneeId?: string | null;
  view?: "actionable" | "delegated" | "all";
  execution?:
    | "open"
    | "planned"
    | "active"
    | "waiting"
    | "completed"
    | "cancelled"
    | "all";
  includeSnoozed?: boolean;
  query?: string;
};
export type ConversationRow = {
  conversation_id: string;
  project_id: string;
  kind: "default" | "named";
  title: string;
  revision: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
};
export type ProjectRow = {
  project_id: string;
  kind: "project" | "desk" | "inbox" | "dialogue";
  owner_principal_id: string | null;
  member_principal_ids: string[];
  title: string;
  description: string | null;
  instructions: string | null;
  context_mode: "shared" | "isolated";
  revision: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  deleted_at: string | null;
};
export type ProjectAppLinkRow = {
  link_id: string;
  project_id: string;
  app_id: string;
  instance_id: string;
  resource_id: string;
  resource_kind: string;
  title: string;
  summary: string | null;
  revision: number;
  created_by_principal_id: string;
  created_by_actant_id: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};
export type ProjectOverviewSnapshot = {
  project: ProjectRow;
  understanding: ProjectUnderstandingVersion | null;
  taskCounts: {
    total: number;
    open: number;
    active: number;
    waiting: number;
    reviewReady: number;
    completed: number;
  };
  focusTasks: TaskListRow[];
  recentConversations: ConversationRow[];
  appLinks: ProjectAppLinkRow[];
  recentContent: ContentRow[];
  contentTotal: number;
  appLinkTotal: number;
};
export type ProjectUnderstandingVersion = {
  projectId: string;
  revision: number;
  frameId: string;
  frameRevision: number;
  mindVersion: number;
  body: string;
  sources: Array<
    UnderstandingSource & { title: string | null; appId: string | null }
  >;
  publishedByPrincipalId: string;
  publishedByActantId: string;
  publishedAt: string;
};
type ProjectUnderstandingRow = {
  project_id: string;
  revision: number | string;
  frame_id: string;
  frame_revision: number | string;
  mind_version: number | string;
  body: string;
  sources_json: string;
  published_by_principal_id: string;
  published_by_actant_id: string;
  published_at: string;
};
type ProjectRetirementRequest = {
  commandId: string;
  projectId: string;
  expectedRevision: number;
  state: "archived" | "deleted";
  now?: string;
};
export type PersonalSpaces = {
  deskId: string;
  inboxId: string;
  dialogueId: string;
};
export type TaskVersionRow = {
  task_id: string;
  revision: number;
  /** NULL means the old immutable version did not record its project. */
  project_id: string | null;
  title: string;
  description: string;
  assignee_id: string | null;
  model_id: string | null;
  reasoning_effort: string | null;
  legacy_priority: "low" | "normal" | "high";
  due_date: string | null;
  scheduled_for: string | null;
  snooze_until: string | null;
  assignment: "proposed" | "accepted" | "declined";
  execution: "planned" | "active" | "waiting" | "completed" | "cancelled";
  delivery: "none" | "ready" | "accepted";
  run_requested: number;
  not_before: string | null;
  every_seconds: number | null;
  author_principal_id: string;
  author_actant_id: string;
  created_at: string;
  result_ids: string[];
  depends_on_ids: string[];
  watch_source_ids: string[];
};
export type TaskResponseKind =
  | "result"
  | "comment"
  | "decline_redirect"
  | "review_accept"
  | "review_reject"
  | "agent_update";
export type NotificationCandidateRow = {
  task_id: string;
  title: string;
  revision: number;
  entered_revision: number;
  entered_at: string;
  assignment: TaskVersionRow["assignment"];
  execution: TaskVersionRow["execution"];
  assignee_id: string | null;
  delivery: TaskVersionRow["delivery"];
  run_requested: number;
  result_ids: string[];
  phase_kind: "human" | "delivery";
};
export type TaskResponseRow = {
  response_id: string;
  task_id: string;
  task_revision: number;
  kind: TaskResponseKind;
  body: string;
  author_principal_id: string;
  author_actant_id: string;
  created_at: string;
};
/** A persisted link, not an authoritative Runtime execution status. */
export type TaskRunLink = {
  taskId: string;
  runNumber: number;
  taskRevision: number;
  sequence: number;
  runtime: {
    sessionId: string;
    scheduleId: string;
    threadId: string;
  };
  request: {
    intent: string;
    modelAlias: string | null;
    reasoningEffort: string | null;
    notBefore: string;
    intervalSeconds: number | null;
    dependencyThreadIds: string[];
  };
  observed: {
    scheduleRevision: number;
    scheduleStatus: string;
    scheduleNotBefore: string | null;
    scheduleIntervalSeconds: number | null;
    threadStatus: string | null;
  };
  bridge: {
    sourceSignature: string;
    watchSourceIds: string[];
    sourceCommandIds: string[];
    paused: boolean;
    sourceStopped: boolean;
    stopRequested: boolean;
    controlRevision: number;
    controlPending: string | null;
    error: string;
  };
};
export type ProjectRetirementRun = {
  sequence: number;
  taskId: string;
  taskTitle: string;
  runNumber: number;
  requestIntervalSeconds: number | null;
  sourceWatchOpen: boolean;
  bridgeStopRequested: boolean;
  bridgeControlPending: string | null;
  runtime: TaskRunLink["runtime"];
  access: { principalId: string; actantId: string };
};
/** A trusted Host reads this from Runtime immediately before requesting the
 * next run. Terminal Schedule and Thread states are immutable in Runtime. */
export type PriorRuntimeObservation = {
  source: "runtime";
  runtime: { sessionId: string; scheduleId: string; threadId: string };
  schedule: { status: string; intervalSeconds?: number | null };
  thread: { lifecycle: string };
};
export type PendingTaskRunStop = {
  taskId: string;
  runNumber: number;
  sequence: number;
  controlRevision: number;
  runtime: TaskRunLink["runtime"];
};
export type PendingTaskRunScheduleControl = PendingTaskRunStop & {
  action: "pause" | "resume";
};
export type TaskRunStopObservation = {
  source: "runtime";
  runtime: TaskRunLink["runtime"];
  schedule: {
    revision: number;
    status: "queued" | "paused" | "dispatched" | "completed" | "cancelled";
    notBefore: string | null;
    intervalSeconds: number | null;
  };
  thread: { lifecycle: "open" | "completed" | "failed" | "cancelled" };
};
type TaskRunLinkRow = {
  task_id: string;
  run_number: number | string;
  task_revision: number | string;
  sequence: number | string;
  runtime_session_id: string;
  runtime_schedule_id: string;
  runtime_thread_id: string;
  request_intent: string;
  request_model_alias: string | null;
  request_reasoning_effort: string | null;
  request_not_before: string;
  request_interval_seconds: number | string | null;
  observed_schedule_revision: number | string;
  observed_schedule_status: string;
  observed_schedule_not_before: string | null;
  observed_schedule_interval_seconds: number | string | null;
  observed_thread_status: string | null;
  source_signature: string;
  bridge_paused: number | string;
  bridge_source_stopped: number | string;
  bridge_stop_requested: number | string;
  bridge_control_revision: number | string;
  bridge_control_pending: string | null;
  bridge_error: string;
};
export class PlatformStorageError extends Error {
  constructor(
    readonly code: "invalid" | "forbidden" | "conflict" | "not_found",
    message: string,
    readonly wireCode?: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

function viewNavigationState(appId: string, value: unknown) {
  try {
    return parseApplicationViewState(appId, value);
  } catch {
    throw new PlatformStorageError(
      "invalid",
      "应用窗口只能保存导航位置；正文和草稿请由所属应用保存。",
    );
  }
}

const identifier = /^[a-zA-Z0-9_-]{1,100}$/;
function requireId(value: string, label: string) {
  if (typeof value !== "string" || !identifier.test(value))
    throw new PlatformStorageError("invalid", `${label}无效。`);
}
function requireAppId(value: string) {
  if (typeof value !== "string" || !/^[a-z][a-z0-9.-]{2,80}$/.test(value))
    throw new PlatformStorageError("invalid", "应用标识无效。");
}
function requireTitle(value: string) {
  if (typeof value !== "string" || !value.trim() || value.length > 180)
    throw new PlatformStorageError("invalid", "标题无效。");
}
function requireBoundedText(
  value: string,
  label: string,
  maxLength = 256,
) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > maxLength
  )
    throw new PlatformStorageError("invalid", `${label}无效。`);
}
function normalizeOptionalProjectText(
  value: string | null | undefined,
  label: string,
  maxLength: number,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string")
    throw new PlatformStorageError("invalid", `${label}无效。`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLength)
    throw new PlatformStorageError("invalid", `${label}过长。`);
  return trimmed;
}
function requireIsoTimestamp(value: string, label: string) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value) ||
    value.length > 64 ||
    Number.isNaN(Date.parse(value))
  )
    throw new PlatformStorageError("invalid", `${label}无效。`);
}
function sha256Hex(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
function constantTimeSha256Matches(plain: string, expectedHex: string) {
  const actual = createHash("sha256").update(plain).digest();
  const expected = Buffer.from(expectedHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function validTaskAgentSettings(request: {
  modelId?: string | null;
  reasoningEffort?: string | null;
  notBefore?: string | null;
  everySeconds?: number | null;
}) {
  return (
    (request.modelId == null ||
      (request.modelId.length >= 1 &&
        request.modelId.length <= 100 &&
        request.modelId.trim() === request.modelId)) &&
    (request.reasoningEffort == null ||
      reasoningEffortSchema.safeParse(request.reasoningEffort).success) &&
    (request.notBefore == null ||
      (!Number.isNaN(Date.parse(request.notBefore)) &&
        new Date(request.notBefore).toISOString() === request.notBefore)) &&
    (request.everySeconds == null ||
      (Number.isSafeInteger(request.everySeconds) &&
        request.everySeconds >= 60 &&
        request.everySeconds <= 31536000))
  );
}
function validIsoDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m! - 1 &&
    dt.getUTCDate() === d
  );
}
function validIsoTimestamp(value: string) {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}
function validTaskScheduleDates(request: {
  dueDate?: string | null;
  scheduledFor?: string | null;
  snoozeUntil?: string | null;
}) {
  return (
    (request.dueDate == null ||
      validIsoDay(request.dueDate) ||
      validIsoTimestamp(request.dueDate)) &&
    (request.scheduledFor == null || validIsoDay(request.scheduledFor)) &&
    (request.snoozeUntil == null || validIsoTimestamp(request.snoozeUntil))
  );
}
function taskSelectColumns(prefix = "") {
  const p = prefix ? `${prefix}.` : "";
  return [
    `${p}task_id`,
    `${p}project_id`,
    `${p}title`,
    `${p}description`,
    `${p}assignee_id`,
    `${p}assignment`,
    `${p}execution`,
    `${p}delivery`,
    `${p}due_date`,
    `${p}scheduled_for`,
    `${p}snooze_until`,
    `${p}order_rank`,
    `${p}revision`,
    `${p}updated_at`,
    `${p}created_by_principal_id`,
    `${p}created_by_actant_id`,
    `${p}origin_conversation_id`,
    `${p}origin_project_id`,
    `${p}origin_thread_id`,
    `${p}source_body`,
    `${p}created_at`,
  ].join(",");
}
function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
type WebSearchSettingsRow = {
  provider: WebSearchProvider;
  enabled: number;
  revision: number | string;
  has_api_key: number;
};
function webSearchState(
  provider: WebSearchProvider,
  row?: WebSearchSettingsRow,
): WebSearchSettingsState {
  return {
    provider,
    enabled: row?.enabled === 1,
    hasApiKey: row?.has_api_key === 1,
    revision: row ? safeInteger(row.revision, "网页搜索设置修订") : 0,
  };
}
function nullableSafeInteger(value: number | string | null, label: string) {
  return value === null ? null : safeInteger(value, label);
}
function personalSpaceId(
  tenantId: string,
  principalId: string,
  kind: "desk" | "inbox" | "dialogue",
) {
  return `${kind}-${fingerprint([tenantId, principalId, kind]).slice(0, 32)}`;
}

/** An explicit candidate set drives two composite point reads per id. Scalar
 * bounded lookups prevent the PostgreSQL planner from hashing all memberships. */
export function runtimeStatusProjectPointQuery(count: number) {
  if (!Number.isInteger(count) || count < 1 || count > 256)
    throw new Error("Invalid Runtime status candidate count");
  return `WITH candidates(project_id) AS (VALUES ${Array.from({ length: count }, () => "(CAST(? AS TEXT))").join(",")})
    SELECT c.project_id FROM candidates c
    WHERE (SELECT 1 FROM project_members m
      WHERE m.tenant_id=? AND m.project_id=c.project_id AND m.principal_id=? LIMIT 1)=1
    AND (SELECT 1 FROM projects p WHERE p.tenant_id=?
      AND p.project_id=c.project_id AND p.deleted_at IS NULL LIMIT 1)=1`;
}
function normalizePreviewExcerpt(value?: string | null): string | null {
  if (typeof value !== "string") return null;
  const collapsed = value.replace(/\s+/gu, " ").trim();
  return collapsed ? collapsed.slice(0, 240) : null;
}

function normalizeByteLength(value?: number): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0)
    throw new PlatformStorageError("invalid", "内容字节大小无效。");
  return value;
}

const CONTENT_ROW_COLUMNS =
  "c.content_id,c.app_id,c.instance_id,i.revision AS provider_revision,c.app_object_id,c.project_id,c.kind,c.title,c.observed_version_ref,c.availability,c.revision,c.created_at,c.updated_at,c.archived_at,c.pinned_at,c.starred_at,c.author_kind,c.source_task_id,c.preview_excerpt,c.byte_length,c.source_app_id";

function normalizeContentRow(
  row: Omit<
    ContentRow,
    "revision" | "provider_revision" | "byte_length" | "author_kind"
  > & {
    revision: number | string;
    provider_revision: number | string;
    byte_length?: number | string | null;
    author_kind?: string | null;
  },
): ContentRow {
  return {
    content_id: row.content_id,
    app_id: row.app_id,
    instance_id: row.instance_id,
    provider_revision: safeInteger(row.provider_revision, "应用保存方修订"),
    app_object_id: row.app_object_id,
    project_id: row.project_id,
    kind: row.kind,
    title: row.title,
    observed_version_ref: row.observed_version_ref,
    availability: row.availability,
    revision: safeInteger(row.revision, "内容修订"),
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at ?? null,
    pinned_at: row.pinned_at ?? null,
    starred_at: row.starred_at ?? null,
    author_kind:
      row.author_kind === "agent"
        ? "agent"
        : row.author_kind === "imported"
          ? "imported"
          : "human",
    source_task_id: row.source_task_id ?? null,
    preview_excerpt: row.preview_excerpt ?? null,
    byte_length: safeInteger(row.byte_length ?? 0, "内容字节大小"),
    source_app_id: row.source_app_id ?? null,
  };
}

/** Platform-owned relations only. No App body, user file bytes or Runtime Session. */
export class PlatformStore {
  private gate: Promise<unknown> = Promise.resolve();
  private readonly activeTransaction = new AsyncLocalStorage<{
    q: Query;
    mode: "read" | "write";
    closed: boolean;
  }>();
  private readonly sqlChanges: SqlChangeSource;
  private constructor(
    private readonly backend: Backend,
    private readonly capabilities: PlatformAuthorityVerifier,
  ) {
    this.sqlChanges =
      backend.kind === "sqlite"
        ? sqliteChangeSource(backend.database)
        : postgresChangeSource(backend.pool.options, backend.schema);
  }

  changeSource(): SqlChangeSource {
    return this.sqlChanges;
  }

  private async authorize(access: PlatformActor): Promise<ResolvedActor> {
    if (!access.credential || access.credential.length > 4096)
      throw new PlatformStorageError("forbidden", "缺少已认证的操作身份。");
    const actor = await this.capabilities.resolveActor(access);
    if (!actor) throw new PlatformStorageError("forbidden", "操作身份已失效。");
    requireId(actor.tenantId, "租户标识");
    requireId(actor.principalId, "发起者标识");
    requireId(actor.actantId, "执行者标识");
    if (actor.runtimeInputId !== null)
      requireId(actor.runtimeInputId, "Runtime 输入标识");
    if (
      actor.kind === "agent" &&
      actor.runtimeInputId === null &&
      !actor.runtimeTaskRun
    )
      throw new PlatformStorageError(
        "forbidden",
        "Agent 操作缺少已持久化的发起来源。",
      );
    if (actor.kind === "agent" && actor.scopeProjectId === undefined)
      throw new PlatformStorageError(
        "forbidden",
        "Agent 操作缺少原始输入的项目范围。",
      );
    if (actor.scopeProjectId !== undefined)
      requireId(actor.scopeProjectId, "输入项目标识");
    if (actor.kind === "collaborator" && !actor.collaborator)
      throw new PlatformStorageError("forbidden", "协作者授权上下文缺失。");
    if (actor.runtimeTaskRun) {
      if (actor.kind !== "agent" || !actor.initiatingHumanActantId)
        throw new PlatformStorageError("forbidden", "事项执行来源身份无效。");
      const admission = await this.taskRunAdmissionForRuntime(
        actor.tenantId,
        actor.runtimeTaskRun.sessionId,
        actor.runtimeTaskRun.scheduleId,
      );
      if (
        admission.eventId !== actor.runtimeTaskRun.eventId ||
        admission.principalId !== actor.principalId ||
        admission.humanActantId !== actor.initiatingHumanActantId ||
        admission.sourceInputId !== actor.runtimeInputId ||
        admission.projectId !== actor.scopeProjectId
      )
        throw new PlatformStorageError("forbidden", "事项执行来源已变化。");
    }
    return actor;
  }

  /** Human decision operations (such as completion/reopen or accepting/reviewing
   * delivered work) are permitted either directly by the Human or by an Agent
   * acting on a verified foreground Human input (`runtimeInputId && !runtimeTaskRun`).
   * Autonomous background runs (`runtimeTaskRun`) can never self-approve or
   * self-complete. */
  private async resolveForegroundHumanDecisionActant(
    actor: ResolvedActor,
  ): Promise<string> {
    if (actor.kind === "collaborator" || actor.collaborator)
      throw new PlatformStorageError(
        "forbidden",
        "外部协作者不能代替主人验收、完成或决策事项。",
      );
    if (actor.kind === "human") {
      await this.assertHumanTaskActor(actor);
      return actor.actantId;
    }
    if (
      actor.kind === "agent" &&
      actor.runtimeInputId !== null &&
      !actor.runtimeTaskRun &&
      actor.initiatingHumanActantId
    ) {
      const human = await this.capabilities.resolveActant({
        tenantId: actor.tenantId,
        actantId: actor.initiatingHumanActantId,
      });
      if (!human || human.kind !== "human" || human.principalId !== actor.principalId)
        throw new PlatformStorageError("forbidden", "当前发起人身份已失效。");
      return actor.initiatingHumanActantId;
    }
    throw new PlatformStorageError(
      "forbidden",
      "后台自动执行不能自行确认完成或验收，需要用户在对话或界面中明确确认。",
    );
  }

  private async assertHumanTaskActor(actor: ResolvedActor) {
    if (actor.kind !== "human")
      throw new PlatformStorageError(
        "forbidden",
        "只有当前负责人可以操作这件事项。",
      );
    const actant = await this.capabilities.resolveActant({
      tenantId: actor.tenantId,
      actantId: actor.actantId,
    });
    if (
      !actant ||
      actant.kind !== "human" ||
      actant.principalId !== actor.principalId
    )
      throw new PlatformStorageError("forbidden", "当前负责人身份已失效。");
  }

  private async prepareCognitiveActor(
    access: PlatformActor,
    humanOnly = false,
  ): Promise<PreparedCognitiveActor> {
    const resolved = await this.authorize(access);
    const actor: ResolvedActor = {
      ...resolved,
      ...(resolved.runtimeTaskRun
        ? { runtimeTaskRun: { ...resolved.runtimeTaskRun } }
        : {}),
    };
    if (actor.kind === "provider" || (humanOnly && actor.kind !== "human"))
      throw new PlatformStorageError(
        "forbidden",
        "只有已认证 Human 可以管理本人应用许可与连接。",
      );
    const humanActantId =
      actor.kind === "human" ? actor.actantId : actor.initiatingHumanActantId;
    if (!humanActantId)
      throw new PlatformStorageError(
        "forbidden",
        "应用调用缺少实际发起 Human。",
      );
    requireId(humanActantId, "发起 Human 标识");
    const human = await this.capabilities.resolveActant({
      tenantId: actor.tenantId,
      actantId: humanActantId,
    });
    if (human?.kind !== "human" || human.principalId !== actor.principalId)
      throw new PlatformStorageError(
        "forbidden",
        "应用调用的实际发起 Human 已失效或不匹配。",
      );
    let executor: PreparedExecutor | undefined;
    if (actor.kind === "agent") {
      const actual = await this.capabilities.resolveActant({
        tenantId: actor.tenantId,
        actantId: actor.actantId,
      });
      if (actual?.kind !== "agent")
        throw new PlatformStorageError("forbidden", "Agent 执行身份已失效。");
      requireId(actual.principalId, "Agent 成员标识");
      executor = {
        tenantId: actor.tenantId,
        actantId: actor.actantId,
        principalId: actual.principalId,
        kind: "agent",
      };
    }
    // A scheduled source remains a task-run even if it retained an original
    // input. authorize() has checked the actual prepared Platform admission.
    const source =
      actor.kind === "human"
        ? { kind: "human" }
        : actor.runtimeTaskRun
          ? {
              kind: "task-run",
              ...actor.runtimeTaskRun,
              sourceInputId: actor.runtimeInputId,
              humanActantId,
            }
          : { kind: "input", inputId: actor.runtimeInputId, humanActantId };
    return {
      actor,
      executor,
      domainActor: parseDomainActor({
        tenantId: actor.tenantId,
        principalId: actor.principalId,
        actantId: actor.actantId,
        kind: actor.kind,
        source,
      }),
    };
  }

  private cognitiveRegistry(
    q: Query,
    actor: Pick<ResolvedActor, "tenantId" | "principalId">,
  ) {
    return createCognitiveAppRegistry({
      q,
      backend: this.backend.kind,
      tenantId: actor.tenantId,
      principalId: actor.principalId,
      fail: (code, message) => {
        throw new PlatformStorageError(code, message);
      },
    });
  }

  private cognitiveCommands(q: Query, tenantId: string) {
    return createCognitiveAppCommands({
      q,
      backend: this.backend.kind,
      tenantId,
      fail: (code, message) => {
        throw new PlatformStorageError(code, message);
      },
    });
  }

  /** Actual Human installation only. No grant is silently created. GUI bytes
   * require a genuine Host proof and current exact UI row in the same q. */
  async installCognitiveApp(
    access: PlatformActor,
    request: { definition: unknown; now?: string; verifiedUi?: unknown },
  ) {
    const now = request.now ?? new Date().toISOString();
    const proof = readCognitiveAppUiByteProof(request.verifiedUi);
    let definition: CognitiveAppDefinition;
    try {
      // Independent bounded snapshot before identity I/O yields to the caller;
      // retain the genuine frozen proof reference, never clone its capability.
      // Schema parsers validate their JSON subtrees but may retain references.
      // Detach the entire bounded declaration, including nested Schema enum,
      // properties and required arrays, before the first identity await.
      definition = parseCognitiveAppDefinition(
        JSON.parse(
          Buffer.from(
            canonicalJsonBytes(parseCognitiveAppDefinition(request.definition)),
          ).toString("utf8"),
        ),
      );
    } catch {
      throw new PlatformStorageError("invalid", "应用定义不符合有界声明协议。");
    }
    if (definition.ui !== null && !proof)
      throw new PlatformStorageError(
        "invalid",
        "界面字节缺少实际 Host 核验的安装证明。",
      );
    const { actor } = await this.prepareCognitiveActor(access, true);
    return this.transaction(async (q) => {
      const result = await this.cognitiveRegistry(q, actor).installVersion(
        definition,
        now,
        proof,
      );
      if (hasSqlChanges(q))
        await this.advanceNavigation(q, actor.tenantId, ["access"]);
      return result;
    });
  }

  /** Human explicitly records an already-known immutable declaration. No UI
   * byte proof/read, author request, grant, connection or activation is made. */
  async registerCognitiveApp(
    access: PlatformActor,
    request: {
      commandId: string;
      appId: string;
      version: string;
      definitionHash: string;
      now?: string;
    },
  ) {
    let input: typeof request;
    try {
      input = z
        .object({
          commandId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
          appId: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/),
          version: z.string().max(100).regex(/^\d+\.\d+\.\d+$/),
          definitionHash: z.string().regex(/^[a-f0-9]{64}$/),
          now: z.iso.datetime().optional(),
        })
        .strict()
        .parse(JSON.parse(JSON.stringify(parseWireJson(request))));
    } catch {
      throw new PlatformStorageError("invalid", "本人应用登记请求无效。");
    }
    const { actor } = await this.prepareCognitiveActor(access, true);
    const hash = fingerprint({
      actor,
      operation: "register-cognitive-app",
      commandId: input.commandId,
      appId: input.appId,
      version: input.version,
      definitionHash: input.definitionHash,
    });
    return this.transaction(async (q) => {
      const replay = await this.replay(q, actor, input.commandId, hash);
      const registry = this.cognitiveRegistry(q, actor);
      if (replay) {
        if (replay !== `${input.appId}@${input.version}`)
          throw new PlatformStorageError(
            "conflict",
            "本人登记原回执与精确定义不一致。",
          );
        return registry.readRegisteredDefinition({
          appId: input.appId,
          version: input.version,
          expectedDefinitionHash: input.definitionHash,
        });
      }
      const now = input.now ?? new Date().toISOString();
      const registered = await registry.registerInstalled({ ...input, now });
      await this.receipt(
        q,
        actor,
        input.commandId,
        hash,
        "register-cognitive-app",
        `${input.appId}@${input.version}`,
        now,
        null,
        false,
      );
      if (registered.changed)
        await this.advanceNavigation(q, actor.tenantId, ["access"]);
      return registered.version;
    });
  }

  /** Uninstall a cognitive application registration for the authenticated Human. */
  async uninstallCognitiveApp(
    access: PlatformActor,
    request: {
      commandId: string;
      appId: string;
      version: string;
      expectedDefinitionHash: string;
      now?: string;
    },
  ): Promise<{
    uninstalled: true;
    appId: string;
    version: string;
    definitionHash: string;
  }> {
    let input: typeof request;
    try {
      input = z
        .object({
          commandId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
          appId: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/),
          version: z.string().max(100).regex(/^\d+\.\d+\.\d+$/),
          expectedDefinitionHash: z.string().regex(/^[a-f0-9]{64}$/),
          now: z.iso.datetime().optional(),
        })
        .strict()
        .parse(JSON.parse(JSON.stringify(parseWireJson(request))));
    } catch {
      throw new PlatformStorageError("invalid", "认知应用卸载请求无效。");
    }
    const { actor } = await this.prepareCognitiveActor(access, true);
    const hash = fingerprint({
      actor,
      operation: "uninstall-cognitive-app",
      commandId: input.commandId,
      appId: input.appId,
      version: input.version,
      expectedDefinitionHash: input.expectedDefinitionHash,
    });
    const entity = `${input.appId}@${input.version}`;
    const prior = await this.priorReceipt(actor, input.commandId, hash);
    if (prior) {
      if (prior !== entity)
        throw new PlatformStorageError(
          "conflict",
          "应用卸载原回执与精确版本不一致。",
        );
      return {
        uninstalled: true,
        appId: input.appId,
        version: input.version,
        definitionHash: input.expectedDefinitionHash,
      };
    }
    return this.transaction(async (q) => {
      const replay = await this.replay(q, actor, input.commandId, hash);
      if (replay) {
        if (replay !== entity)
          throw new PlatformStorageError(
            "conflict",
            "应用卸载原回执与精确版本不一致。",
          );
        return {
          uninstalled: true as const,
          appId: input.appId,
          version: input.version,
          definitionHash: input.expectedDefinitionHash,
        };
      }
      const now = input.now ?? new Date().toISOString();
      const result = await this.cognitiveRegistry(
        q,
        actor,
      ).uninstallOwnRegistration({
        appId: input.appId,
        version: input.version,
        expectedDefinitionHash: input.expectedDefinitionHash,
        now,
      });
      await this.receipt(
        q,
        actor,
        input.commandId,
        hash,
        "uninstall-cognitive-app",
        entity,
        now,
        null,
        false,
      );
      await this.advanceNavigation(q, actor.tenantId, ["access"]);
      return result;
    });
  }

  /** Own registered immutable declaration only; not operational consent. */
  async describeRegisteredCognitiveApp(
    access: PlatformActor,
    request: { appId: string; version: string; expectedDefinitionHash: string },
  ) {
    let input: typeof request;
    try {
      input = z
        .object({
          appId: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/),
          version: z.string().max(100).regex(/^\d+\.\d+\.\d+$/),
          expectedDefinitionHash: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .strict()
        .parse(JSON.parse(JSON.stringify(parseWireJson(request))));
    } catch {
      throw new PlatformStorageError("invalid", "本人应用定义预览请求无效。");
    }
    const { actor } = await this.prepareCognitiveActor(access, true);
    return this.transaction(
      (q) => this.cognitiveRegistry(q, actor).readRegisteredDefinition(input),
      "read",
    );
  }

  async changeCognitiveAppGrant(
    access: PlatformActor,
    request: Omit<CognitiveAppGrantChange, "now"> & { now?: string },
  ) {
    const { actor } = await this.prepareCognitiveActor(access, true);
    return this.transaction(async (q) => {
      const result = await this.cognitiveRegistry(q, actor).changeOwnGrant({
        ...request,
        now: request.now ?? new Date().toISOString(),
      });
      if (hasSqlChanges(q))
        await this.advanceNavigation(q, actor.tenantId, ["access"]);
      return result;
    });
  }

  async listCognitiveApps(
    access: PlatformActor,
    request: CognitiveAppRegistryCatalogRequest,
  ) {
    const { actor, executor } = await this.prepareCognitiveActor(access);
    return this.transaction(async (q) => {
      if (actor.kind === "agent")
        await this.assertProjectReader(
          q,
          actor,
          actor.scopeProjectId!,
          executor,
        );
      return this.cognitiveRegistry(q, actor).readOwnRegistry(request, {
        mode: actor.kind === "human" ? "registered" : "granted",
        ...(actor.kind === "agent" ? { projectId: actor.scopeProjectId! } : {}),
      });
    }, "read");
  }

  /** Host-only pre-describe consent snapshot. Not registered on transports. */
  async prepareCognitiveAppConnection(
    access: PlatformActor,
    request: CognitiveAppConsentRequest,
  ) {
    const prepared = await this.prepareCognitiveActor(access, true);
    return this.transaction(async (q) => ({
      actor: prepared.domainActor,
      ...(await this.cognitiveRegistry(q, prepared.actor).lockOwnConsent(
        request,
      )),
    }));
  }

  private assertCognitiveConnectionProof(
    proof: HostVerifiedCognitiveConnectionProof,
  ) {
    if (
      !proof ||
      proof.purpose !== "connection-setup" ||
      typeof proof.definitionHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(proof.definitionHash)
    )
      throw new PlatformStorageError("invalid", "Host 连接设置证明无效。");
  }

  private captureCognitiveConnectionCreation(
    request: HostVerifiedCognitiveConnectionCreate,
  ): HostVerifiedCognitiveConnectionCreate {
    try {
      // Validate own data before serialization. All Host evidence and the
      // original public premises are detached before any identity I/O.
      const value = z
        .object({
          request: z.unknown(),
          proof: z
            .object({
              purpose: z.literal("connection-setup"),
              appId: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/),
              version: z
                .string()
                .max(100)
                .regex(/^\d+\.\d+\.\d+$/),
              definitionHash: z.string().regex(/^[a-f0-9]{64}$/),
              serviceId: z.string().min(1).max(200),
              dataAuthorityId: z.string().min(1).max(200),
              hostBindingId: z
                .string()
                .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/),
            })
            .strict(),
          verifiedGrantRevision: z
            .number()
            .int()
            .min(1)
            .max(Number.MAX_SAFE_INTEGER - 1),
          verifiedActor: z.unknown(),
          now: z.iso.datetime().optional(),
        })
        .strict()
        .parse(JSON.parse(JSON.stringify(parseWireJson(request))));
      return {
        ...value,
        request: parseCognitiveAppRequest("connect", value.request),
        verifiedActor: parseDomainActor(value.verifiedActor),
      };
    } catch {
      throw new PlatformStorageError("invalid", "Host 连接创建请求无效。");
    }
  }

  private cognitiveConnectionCreationIdentity(
    actor: ResolvedActor,
    request: CognitiveAppRequestMap["connect"],
  ) {
    const operation = "cognitive-app-connect-create/v1";
    const digest = (value: unknown) =>
      createHash("sha256").update(canonicalJsonBytes(value)).digest("hex");
    return {
      operation,
      // This Host-only domain cannot be supplied as a public commandId.
      commandId: `cognitive.connect.v1:${digest([
        operation,
        actor.tenantId,
        actor.principalId,
        request.connectionId,
      ])}`,
      hash: digest({
        operation,
        owner: {
          tenantId: actor.tenantId,
          principalId: actor.principalId,
          kind: "human",
        },
        request,
      }),
    };
  }

  private async readCognitiveConnectionCreationReceipt(
    q: Query,
    actor: ResolvedActor,
    request: CognitiveAppRequestMap["connect"],
    identity: ReturnType<PlatformStore["cognitiveConnectionCreationIdentity"]>,
  ): Promise<CognitiveAppConnection | null> {
    const row = (
      await q.all<{
        request_hash: string;
        actor_principal_id: string;
        operation: string;
        result_ref: string;
      }>(
        "SELECT request_hash,actor_principal_id,operation,result_ref FROM command_receipts WHERE tenant_id=? AND command_id=?",
        [actor.tenantId, identity.commandId],
      )
    )[0];
    if (!row) return null;
    if (
      row.request_hash !== identity.hash ||
      row.actor_principal_id !== actor.principalId ||
      row.operation !== identity.operation ||
      row.result_ref !== request.connectionId
    )
      throw new PlatformStorageError(
        "conflict",
        "连接创建的原请求与已提交回执不一致。",
      );
    const registry = this.cognitiveRegistry(q, actor);
    // A retained declaration and current owned metadata are not dispatch
    // permission. Revocation cannot turn a replay into a new activation.
    await registry.lockRetainedVersion(request);
    const { hostBindingId: _privateBinding, ...connection } =
      await registry.readOwnConnectionForManagement(request);
    if (
      connection.appId !== request.appId ||
      connection.serviceId !== request.serviceId ||
      connection.dataAuthorityId !== request.dataAuthorityId
    )
      throw new PlatformStorageError(
        "conflict",
        "连接创建回执与原保存方不一致。",
      );
    return connection;
  }

  /** Host-only committed creation lookup. No network, active consent or route
   * resolution is required to inspect the actual Human's retained metadata. */
  async readCognitiveAppConnectionCreation(
    access: PlatformActor,
    request: CognitiveAppRequestMap["connect"],
  ): Promise<CognitiveAppConnection | null> {
    let input: CognitiveAppRequestMap["connect"];
    try {
      input = parseCognitiveAppRequest("connect", request);
    } catch {
      throw new PlatformStorageError("invalid", "连接创建原请求无效。");
    }
    const { actor } = await this.prepareCognitiveActor(access, true);
    const identity = this.cognitiveConnectionCreationIdentity(actor, input);
    // The existing retained-version reader takes a shared installation lock;
    // PostgreSQL READ ONLY forbids that lock. This transaction makes no writes.
    return this.transaction((q) =>
      this.readCognitiveConnectionCreationReceipt(q, actor, input, identity),
    );
  }

  /** Host-internal only: a trusted Gateway's authenticated describe result.
   * No URL or credential is accepted or published by this relational port. */
  async createVerifiedCognitiveAppConnection(
    access: PlatformActor,
    request: HostVerifiedCognitiveConnectionCreate,
  ) {
    const input = this.captureCognitiveConnectionCreation(request);
    const { actor, domainActor } = await this.prepareCognitiveActor(
      access,
      true,
    );
    if (
      input.verifiedActor.kind !== "human" ||
      input.verifiedActor.tenantId !== actor.tenantId ||
      input.verifiedActor.principalId !== actor.principalId
    )
      throw new PlatformStorageError(
        "forbidden",
        "连接握手不属于本次实际 Human。",
      );
    const identity = this.cognitiveConnectionCreationIdentity(
      actor,
      input.request,
    );
    return this.transaction(async (q) => {
      // Pre-describe lookups can race. Serialize the actual creation identity
      // and replay BEFORE active-consent checks, even after later revocation.
      await this.replay(q, actor, identity.commandId, identity.hash);
      const replay = await this.readCognitiveConnectionCreationReceipt(
        q,
        actor,
        input.request,
        identity,
      );
      if (replay) return replay;
      // Only a new creation consumes this specific handshake. Reauthenticated
      // Human actants may inspect their old principal-owned committed result,
      // but cannot use a different actant's still-uncommitted Host evidence.
      if (
        !Buffer.from(canonicalJsonBytes(domainActor)).equals(
          Buffer.from(canonicalJsonBytes(input.verifiedActor)),
        )
      )
        throw new PlatformStorageError(
          "forbidden",
          "连接握手不属于本次实际 Human。",
        );
      const { proof } = input;
      if (
        proof.appId !== input.request.appId ||
        proof.version !== input.request.version ||
        proof.serviceId !== input.request.serviceId ||
        proof.dataAuthorityId !== input.request.dataAuthorityId ||
        (input.request.expectedDefinitionHash !== undefined &&
          proof.definitionHash !== input.request.expectedDefinitionHash)
      )
        throw new PlatformStorageError(
          "conflict",
          "Host 握手与原连接请求不一致。",
        );
      const registry = this.cognitiveRegistry(q, actor);
      const { grant } = await registry.lockOwnConsent({
        ...input.request,
        expectedDefinitionHash: proof.definitionHash,
      });
      if (grant.revision !== input.verifiedGrantRevision)
        throw new PlatformStorageError(
          "conflict",
          "连接握手后的本人许可修订已变化。",
        );
      const now = input.now ?? new Date().toISOString();
      const result = await registry.createOwnConnection({
        ...proof,
        connectionId: input.request.connectionId,
        expectedRevision: input.request.expectedRevision,
        now,
      });
      await this.receipt(
        q,
        actor,
        identity.commandId,
        identity.hash,
        identity.operation,
        input.request.connectionId,
        now,
        null,
        false,
      );
      await this.advanceNavigation(q, actor.tenantId, ["access"]);
      return result;
    });
  }

  async changeVerifiedCognitiveAppConnection(
    access: PlatformActor,
    request: HostVerifiedCognitiveConnectionChange,
  ) {
    const { actor } = await this.prepareCognitiveActor(access, true);
    this.assertCognitiveConnectionProof(request.proof);
    return this.transaction(async (q) => {
      const registry = this.cognitiveRegistry(q, actor);
      // Exact versions are immutable. Do not let disabling a connection depend
      // on a still-active consent, but never admit a new active target revoked.
      await registry.lockRetainedVersion({
        appId: request.proof.appId,
        version: request.proof.version,
        expectedDefinitionHash: request.proof.definitionHash,
      });
      if (request.state === "active")
        await registry.lockOwnConsent({
          appId: request.proof.appId,
          version: request.proof.version,
          expectedDefinitionHash: request.proof.definitionHash,
          expectedGrantRevision: request.expectedGrantRevision,
        });
      const result = await registry.changeOwnConnection({
        ...request.proof,
        expectedAppId: request.proof.appId,
        connectionId: request.connectionId,
        expectedRevision: request.expectedRevision,
        state: request.state,
        now: request.now ?? new Date().toISOString(),
      });
      if (hasSqlChanges(q))
        await this.advanceNavigation(q, actor.tenantId, ["access"]);
      return result;
    });
  }

  /** Actual Human state management derives the immutable private route from
   * its owned relation. Disabling needs no secret, network, or active consent.
   */
  async changeCognitiveAppConnectionState(
    access: PlatformActor,
    request: CognitiveAppConnectionStateRequest,
  ): Promise<CognitiveAppConnection> {
    const { actor } = await this.prepareCognitiveActor(access, true);
    return this.transaction(async (q) => {
      const registry = this.cognitiveRegistry(q, actor);
      await registry.lockRetainedVersion({
        appId: request.appId,
        version: request.version,
        expectedDefinitionHash: request.expectedDefinitionHash,
      });
      if (request.state === "active")
        await registry.lockOwnConsent({
          appId: request.appId,
          version: request.version,
          expectedDefinitionHash: request.expectedDefinitionHash,
          expectedGrantRevision: request.expectedGrantRevision,
        });
      const connection = await registry.readOwnConnectionForManagement({
        appId: request.appId,
        connectionId: request.connectionId,
      });
      const result = await registry.changeOwnConnection({
        expectedAppId: request.appId,
        connectionId: connection.connectionId,
        serviceId: connection.serviceId,
        dataAuthorityId: connection.dataAuthorityId,
        hostBindingId: connection.hostBindingId,
        expectedRevision: request.expectedRevision,
        state: request.state,
        now: request.now ?? new Date().toISOString(),
      });
      if (hasSqlChanges(q))
        await this.advanceNavigation(q, actor.tenantId, ["access"]);
      return result;
    });
  }

  /** Private alias read is purpose-neutral; later Gateway dispatch/recovery
   * must prove its own durable command purpose. This is not send authority. */
  async getCognitiveAppHostConnection(
    access: PlatformActor,
    request: CognitiveAppHostConnectionRequest & { projectId: string },
  ) {
    const { actor, executor } = await this.prepareCognitiveActor(access);
    requireId(request.projectId, "项目标识");
    return this.transaction(async (q) => {
      await this.assertProjectReader(q, actor, request.projectId, executor);
      return this.cognitiveRegistry(q, actor).readHostConnection(request);
    });
  }

  private snapshotCognitiveOperationRequest(
    input: CognitiveAppOperationResolutionRequest,
  ): CognitiveAppOperationResolutionRequest {
    // Capture known tuple scalars before the first asynchronous identity/SQL
    // read. Do not canonicalize the whole request: optional undefined premises
    // are legitimate, and caller-added identity/effect/hash fields are ignored.
    const {
      projectId,
      appId,
      version,
      connectionId,
      operationId,
      expectedDefinitionHash,
      expectedGrantRevision,
      expectedConnectionRevision,
    } = input;
    try {
      // A detached JSON carrier, not persisted business data. The JSON budget
      // allows legal NUL/surrogate body text; raw identity guards do not apply.
      const parameters = JSON.parse(
        Buffer.from(
          canonicalJsonBytes(parseProtocolValue(input.parameters)),
        ).toString("utf8"),
      ) as JsonValue;
      // Zod's array/object parser returns new references. Project is only the
      // framing shape here; the fixed declaration's scope is checked below.
      const resources = parseOperationResources("project", input.resources);
      return {
        projectId,
        appId,
        version,
        connectionId,
        operationId,
        expectedDefinitionHash,
        expectedGrantRevision,
        expectedConnectionRevision,
        parameters,
        resources,
      };
    } catch {
      throw new PlatformStorageError(
        "invalid",
        "应用参数或资源不是有界 JSON。",
      );
    }
  }

  private async cognitiveOperationDeclaration(
    q: Query,
    actor: Pick<ResolvedActor, "tenantId" | "principalId">,
    request: CognitiveAppOperationResolutionRequest,
  ): Promise<CognitiveAppOperationDeclaration> {
    requireId(request.projectId, "项目标识");
    const version = await this.cognitiveRegistry(q, actor).readExactVersion(
      request.appId,
      request.version,
    );
    const operation = version.definition.operations.find(
      (op) => op.id === request.operationId,
    );
    if (!operation)
      throw new PlatformStorageError("not_found", "应用未声明这项操作。");
    try {
      return {
        version,
        operation,
        parameters: validateOperationValue(
          operation.inputSchema,
          request.parameters,
        ),
        resources: parseOperationResources(operation.scope, request.resources),
      };
    } catch {
      throw new PlatformStorageError(
        "invalid",
        "应用参数或精确资源引用不符合固定声明。",
      );
    }
  }

  private async assertCognitiveOperationPolicy(
    q: Query,
    prepared: PreparedCognitiveActor,
    projectId: string,
    operation: OperationDefinition & { readonly authority?: OperationAuthority },
  ) {
    const sourceKind = prepared.domainActor.source.kind;
    if (operation.authority === "human-only" && sourceKind !== "human") {
      throw new PlatformStorageError(
        "forbidden",
        "该操作仅允许前台人类直接执行。",
      );
    }
    if (
      operation.authority === "foreground-delegable" &&
      sourceKind === "task-run"
    ) {
      throw new PlatformStorageError(
        "forbidden",
        "后台自主任务禁止执行需前台授权的操作。",
      );
    }
    if (operation.effect === "read")
      await this.assertProjectReader(
        q,
        prepared.actor,
        projectId,
        prepared.executor,
      );
    else
      await this.assertMember(
        q,
        prepared.actor,
        projectId,
        true,
        true,
        prepared.executor,
      );
  }

  private async resolveCognitiveOperationTarget(
    q: Query,
    prepared: PreparedCognitiveActor,
    request: CognitiveAppOperationResolutionRequest,
    declaration: CognitiveAppOperationDeclaration,
  ): Promise<ResolvedCognitiveAppOperation> {
    const { version, operation, parameters, resources } = declaration;
    const target = await this.cognitiveRegistry(
      q,
      prepared.actor,
    ).lockCurrentTarget({
      appId: request.appId,
      version: request.version,
      connectionId: request.connectionId,
      expectedDefinitionHash:
        request.expectedDefinitionHash ?? version.definitionHash,
      expectedGrantRevision: request.expectedGrantRevision,
      expectedConnectionRevision: request.expectedConnectionRevision,
    });
    if (target.definitionHash !== version.definitionHash)
      throw new PlatformStorageError(
        "conflict",
        "应用固定声明在权限核验时已变化。",
      );
    // Lock a sorted COPY; semantic resources and the request hash retain order.
    const authorizationResources = [...resources].sort((a, b) =>
      a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0,
    );
    for (const resource of authorizationResources) {
      const row = await this.authorizeApplicationObjectRow(
        q,
        prepared.actor,
        target.instanceId,
        target.appId,
        resource.objectId,
        operation.effect === "read" ? "read" : "write",
        undefined,
        prepared.executor,
        operation.effect !== "read",
      );
      if (row.project_id !== request.projectId)
        throw new PlatformStorageError(
          "forbidden",
          "应用资源不属于本次实际项目。",
        );
      if (row.availability !== "available")
        throw new PlatformStorageError("not_found", "应用资源当前不可用。");
      if (
        operation.effect !== "read" &&
        row.observed_version_ref !== resource.versionRef
      )
        throw new PlatformStorageError(
          "conflict",
          "写入或执行的目录基线已变化。",
        );
    }
    return {
      actor: prepared.domainActor,
      target,
      operation,
      parameters,
      resources,
    };
  }

  async resolveCognitiveAppOperation(
    access: PlatformActor,
    input: CognitiveAppOperationResolutionRequest,
  ): Promise<ResolvedCognitiveAppOperation> {
    const request = this.snapshotCognitiveOperationRequest(input);
    const prepared = await this.prepareCognitiveActor(access);
    return this.transaction(async (q) => {
      const declaration = await this.cognitiveOperationDeclaration(
        q,
        prepared.actor,
        request,
      );
      await this.assertCognitiveOperationPolicy(
        q,
        prepared,
        request.projectId,
        declaration.operation,
      );
      return this.resolveCognitiveOperationTarget(
        q,
        prepared,
        request,
        declaration,
      );
    });
  }

  /** Immutable schema discovery, not connection, UI or dispatch authority. */
  async resolveCognitiveAppDescription(
    access: PlatformActor,
    input: CognitiveAppConsentRequest & { projectId: string },
  ) {
    const {
      projectId,
      appId,
      version,
      expectedDefinitionHash,
      expectedGrantRevision,
    } = input;
    requireId(projectId, "项目标识");
    const prepared = await this.prepareCognitiveActor(access);
    return this.transaction(async (q) => {
      await this.assertProjectReader(
        q,
        prepared.actor,
        projectId,
        prepared.executor,
      );
      const consent = await this.cognitiveRegistry(
        q,
        prepared.actor,
      ).lockOwnConsent({
        appId,
        version,
        expectedDefinitionHash,
        expectedGrantRevision,
      });
      return {
        actor: prepared.domainActor,
        definition: consent.version.definition,
        definitionHash: consent.version.definitionHash,
        grantRevision: consent.grant.revision,
      };
    });
  }

  private cognitiveViewRequest(input: CognitiveAppViewLaunchRequest) {
    const {
      commandId,
      projectId,
      appId,
      version,
      connectionId,
      expectedViewRevision,
      expectedBindingRevision,
      expectedDefinitionHash,
      expectedGrantRevision,
      expectedConnectionRevision,
    } = input;
    const now = input.now ?? new Date().toISOString();
    requireId(commandId, "操作标识");
    requireId(projectId, "项目标识");
    if (
      ![expectedViewRevision, expectedBindingRevision].every(
        (r) => Number.isSafeInteger(r) && r >= 0 && r < Number.MAX_SAFE_INTEGER,
      ) ||
      typeof now !== "string" ||
      now.length > 40 ||
      !Number.isFinite(Date.parse(now))
    )
      throw new PlatformStorageError("invalid", "应用窗口修订或时间无效。");
    return {
      commandId,
      projectId,
      appId,
      version,
      connectionId,
      expectedViewRevision,
      expectedBindingRevision,
      expectedDefinitionHash,
      expectedGrantRevision,
      expectedConnectionRevision,
      now,
    };
  }
  private cognitiveViewHash(
    actor: DomainActor,
    action: string,
    request: unknown,
  ) {
    // Only known scalar fields and independently parsed bounded state enter.
    return createHash("sha256")
      .update(
        canonicalJsonBytes({
          actor,
          action,
          request: JSON.parse(JSON.stringify(request)),
        }),
      )
      .digest("hex");
  }
  private parseCognitiveViewReceipt(value: string): CognitiveAppViewReceipt {
    try {
      const r = JSON.parse(value) as CognitiveAppViewReceipt;
      requireId(r.viewId, "回执窗口标识");
      if (
        Object.keys(r).sort().join(",") !==
          "bindingRevision,viewId,viewRevision" ||
        ![r.viewRevision, r.bindingRevision].every(
          (v) => Number.isSafeInteger(v) && v > 0,
        )
      )
        throw new Error("receipt");
      return r;
    } catch {
      throw new PlatformStorageError("conflict", "应用窗口的已提交回执无效。");
    }
  }
  private async cognitiveViewReceipt(
    q: Query,
    actor: ResolvedActor,
    commandId: string,
    hash: string,
    action: string,
    view: ApplicationInstance,
    binding: CognitiveAppViewBinding,
    now: string,
  ): Promise<CognitiveAppViewMutationResult> {
    const receipt = {
      viewId: view.id,
      viewRevision: view.revision,
      bindingRevision: binding.revision,
    };
    // No body/state in durable acknowledgment and no layout/read permission.
    await this.receipt(
      q,
      actor,
      commandId,
      hash,
      action,
      new TextDecoder().decode(canonicalJsonBytes(receipt)),
      now,
      actor.runtimeInputId,
      false,
    );
    return { receipt, replayed: false };
  }
  private async assertCognitiveNavigationObject(
    q: Query,
    prepared: PreparedCognitiveActor,
    projectId: string,
    target: CognitiveAppTargetSnapshot,
    state: BrowserNavigationState,
  ) {
    if (!state.object) return;
    const row = await this.authorizeApplicationObjectRow(
      q,
      prepared.actor,
      target.instanceId,
      target.appId,
      state.object.objectId,
      "read",
      undefined,
      prepared.executor,
      true,
    );
    if (row.project_id !== projectId)
      throw new PlatformStorageError(
        "forbidden",
        "导航原件不属于这个实际项目。",
      );
    if (row.availability !== "available")
      throw new PlatformStorageError("not_found", "导航原件当前不可用。");
    // Historical versionRef is carried exactly; only the App can prove existence.
  }
  async launchCognitiveAppView(
    access: PlatformActor,
    input: CognitiveAppViewLaunchRequest,
  ): Promise<CognitiveAppViewMutationResult> {
    const request = this.cognitiveViewRequest(input);
    const prepared = await this.prepareCognitiveActor(access, true);
    const hash = this.cognitiveViewHash(
      prepared.domainActor,
      "launch-cognitive-view",
      { ...request, now: undefined },
    );
    return this.transaction(async (q) => {
      await this.assertProjectReader(q, prepared.actor, request.projectId);
      const earlier = await this.replay(
        q,
        prepared.actor,
        request.commandId,
        hash,
      );
      if (earlier !== null)
        return {
          receipt: this.parseCognitiveViewReceipt(earlier),
          replayed: true,
        };
      await this.assertMember(q, prepared.actor, request.projectId);
      const result = await this.cognitiveRegistry(
        q,
        prepared.actor,
      ).launchOwnView({ ...request, viewId: request.commandId });
      const state = parseBrowserNavigationState(result.view.state);
      await this.assertCognitiveNavigationObject(
        q,
        prepared,
        request.projectId,
        result.target,
        state,
      );
      return this.cognitiveViewReceipt(
        q,
        prepared.actor,
        request.commandId,
        hash,
        "launch-cognitive-view",
        result.view,
        result.binding,
        request.now,
      );
    });
  }
  async bindCognitiveAppView(
    access: PlatformActor,
    input: CognitiveAppViewLaunchRequest & { viewId: string },
  ): Promise<CognitiveAppViewMutationResult> {
    const request = {
      ...this.cognitiveViewRequest(input),
      viewId: input.viewId,
    };
    requireId(request.viewId, "窗口标识");
    const prepared = await this.prepareCognitiveActor(access, true);
    const hash = this.cognitiveViewHash(
      prepared.domainActor,
      "bind-cognitive-view",
      { ...request, now: undefined },
    );
    return this.transaction(async (q) => {
      const registry = this.cognitiveRegistry(q, prepared.actor),
        before = await registry.readOwnView(request.viewId);
      if (
        before.view.workspaceId !== request.projectId ||
        before.view.applicationId !== request.appId ||
        before.view.applicationVersion !== request.version
      )
        throw new PlatformStorageError(
          "conflict",
          "窗口的项目或应用精确版本不一致。",
        );
      await this.assertProjectReader(q, prepared.actor, request.projectId);
      const earlier = await this.replay(
        q,
        prepared.actor,
        request.commandId,
        hash,
      );
      if (earlier !== null)
        return {
          receipt: this.parseCognitiveViewReceipt(earlier),
          replayed: true,
        };
      await this.assertMember(q, prepared.actor, request.projectId);
      const target = await registry.lockCurrentTarget(request);
      const binding = await registry.bindOwnView(request);
      const view = (await registry.readOwnView(request.viewId)).view;
      await this.assertCognitiveNavigationObject(
        q,
        prepared,
        request.projectId,
        target,
        parseBrowserNavigationState(view.state),
      );
      return this.cognitiveViewReceipt(
        q,
        prepared.actor,
        request.commandId,
        hash,
        "bind-cognitive-view",
        view,
        binding,
        request.now,
      );
    });
  }
  async readCognitiveAppView(
    access: PlatformActor,
    input: { viewId: string },
  ): Promise<CognitiveAppViewMetadata> {
    const viewId = input.viewId;
    requireId(viewId, "窗口标识");
    const prepared = await this.prepareCognitiveActor(access, true);
    return this.transaction(async (q) => {
      const metadata = await this.cognitiveRegistry(
        q,
        prepared.actor,
      ).readOwnView(viewId);
      await this.assertProjectReader(
        q,
        prepared.actor,
        metadata.view.workspaceId,
      );
      return metadata;
    }, "read");
  }
  /** Read-only exact own slot discovery. Capture before identity I/O; neither
   * locating a closed row nor an absent row opens or changes an application. */
  async locateCognitiveAppView(
    access: PlatformActor,
    input: CognitiveAppViewRequestMap["locate"],
  ): Promise<CognitiveAppViewLocation> {
    let request: CognitiveAppViewRequestMap["locate"];
    try {
      request = parseCognitiveAppViewRequest("locate", input);
    } catch {
      throw new PlatformStorageError("invalid", "本人窗口定位请求无效。");
    }
    const prepared = await this.prepareCognitiveActor(access, true);
    return this.transaction(async (q) => {
      await this.assertProjectReader(q, prepared.actor, request.projectId);
      return this.cognitiveRegistry(q, prepared.actor).locateOwnView(request);
    }, "read");
  }
  async changeCognitiveAppView(
    access: PlatformActor,
    input: CognitiveAppViewReadRequest & {
      commandId: string;
      state?: BrowserNavigationState;
      close?: true;
      now?: string;
    },
  ): Promise<CognitiveAppViewMutationResult> {
    const {
      commandId,
      viewId,
      expectedViewRevision,
      expectedBindingRevision,
      close,
    } = input;
    const now = input.now ?? new Date().toISOString();
    requireId(commandId, "操作标识");
    requireId(viewId, "窗口标识");
    if (
      (close !== undefined && close !== true) ||
      !!close === (input.state !== undefined) ||
      ![expectedViewRevision, expectedBindingRevision].every(
        (r) => Number.isSafeInteger(r) && r > 0 && r < Number.MAX_SAFE_INTEGER,
      ) ||
      typeof now !== "string" ||
      now.length > 40 ||
      !Number.isFinite(Date.parse(now))
    )
      throw new PlatformStorageError("invalid", "领域窗口操作无效。");
    let state: BrowserNavigationState | undefined;
    try {
      state =
        input.state === undefined
          ? undefined
          : parseBrowserNavigationState(input.state);
    } catch {
      throw new PlatformStorageError(
        "invalid",
        "窗口只能保存有界导航，不得保存正文或草稿。",
      );
    }
    const request = {
      commandId,
      viewId,
      expectedViewRevision,
      expectedBindingRevision,
      close,
      state,
      now,
    };
    const prepared = await this.prepareCognitiveActor(access, true),
      action = close ? "close-cognitive-view" : "save-cognitive-view";
    const hash = this.cognitiveViewHash(prepared.domainActor, action, {
      ...request,
      now: undefined,
    });
    return this.transaction(async (q) => {
      const registry = this.cognitiveRegistry(q, prepared.actor),
        before = await registry.readOwnView(viewId);
      await this.assertProjectReader(
        q,
        prepared.actor,
        before.view.workspaceId,
      );
      const earlier = await this.replay(q, prepared.actor, commandId, hash);
      if (earlier !== null)
        return {
          receipt: this.parseCognitiveViewReceipt(earlier),
          replayed: true,
        };
      let target: CognitiveAppTargetSnapshot | undefined;
      if (state !== undefined) {
        await this.assertMember(q, prepared.actor, before.view.workspaceId);
        if (!before.binding)
          throw new PlatformStorageError("conflict", "领域窗口尚未绑定。");
        target = await registry.lockCurrentTarget(before.binding);
      }
      const result = await registry.changeOwnView(request, target);
      if (state !== undefined)
        await this.assertCognitiveNavigationObject(
          q,
          prepared,
          before.view.workspaceId,
          target!,
          state,
        );
      return this.cognitiveViewReceipt(
        q,
        prepared.actor,
        commandId,
        hash,
        action,
        result.view,
        result.binding,
        now,
      );
    });
  }
  async prepareCognitiveAppUiRead(
    access: PlatformActor,
    input: CognitiveAppViewReadRequest,
  ): Promise<PreparedCognitiveAppUiRead> {
    const { viewId, expectedViewRevision, expectedBindingRevision } = input;
    requireId(viewId, "窗口标识");
    if (
      ![expectedViewRevision, expectedBindingRevision].every(
        (r) => Number.isSafeInteger(r) && r > 0 && r < Number.MAX_SAFE_INTEGER,
      )
    )
      throw new PlatformStorageError("invalid", "领域窗口读取修订无效。");
    const prepared = await this.prepareCognitiveActor(access, true);
    return this.transaction(async (q) => {
      const registry = this.cognitiveRegistry(q, prepared.actor),
        before = await registry.readOwnView(viewId);
      await this.assertMember(q, prepared.actor, before.view.workspaceId);
      if (!before.binding)
        throw new PlatformStorageError("conflict", "领域窗口尚未绑定。");
      const target = await registry.lockCurrentTarget(before.binding);
      const frame = await registry.readOwnViewForFrame(
        { viewId, expectedViewRevision, expectedBindingRevision },
        target,
      );
      await this.assertCognitiveNavigationObject(
        q,
        prepared,
        before.view.workspaceId,
        target,
        parseBrowserNavigationState(frame.view.state),
      );
      return { actor: prepared.domainActor, target, ...frame };
    });
  }

  /** Actual source/member/catalog policy without inventing an invoke operation
   * or treating the observed catalog head as an authority on App history. */
  async resolveCognitiveAppInputTarget(
    access: PlatformActor,
    input: {
      projectId: string;
      cognitiveApplication: CognitiveAppApplicationTarget;
    },
  ): Promise<{ actor: DomainActor; target: CognitiveAppTargetSnapshot }> {
    const projectId = input.projectId;
    let reference: CognitiveAppApplicationTarget;
    try {
      reference = parseCognitiveAppApplicationTarget(input.cognitiveApplication);
    } catch {
      throw new PlatformStorageError("invalid", "认知应用目标无效。");
    }
    requireId(projectId, "项目标识");
    const prepared = await this.prepareCognitiveActor(access);
    return this.transaction(async (q) => {
      await this.assertProjectReader(
        q, prepared.actor, projectId, prepared.executor,
      );
      const expected = reference.authority;
      const target = await this.cognitiveRegistry(q, prepared.actor).lockCurrentTarget({
        appId: expected.appId,
        version: expected.version,
        connectionId: reference.connectionId,
        expectedDefinitionHash: expected.definitionHash,
      });
      if (
        expected.appId !== target.appId ||
        expected.version !== target.version ||
        expected.definitionHash !== target.definitionHash ||
        expected.instanceId !== target.instanceId ||
        expected.serviceId !== target.serviceId ||
        expected.dataAuthorityId !== target.dataAuthorityId
      )
        throw new PlatformStorageError(
          "conflict", "认知应用目标的保存方已变化，未发送。",
        );
      return { actor: prepared.domainActor, target };
    });
  }

  async resolveCognitiveAppObjectRead(
    access: PlatformActor,
    input: CognitiveAppObjectReadRequest,
  ): Promise<ResolvedCognitiveAppObjectRead> {
    // Snapshot known identity scalars and independently parsed references
    // before asynchronous identity/SQL work can yield to the caller.
    const {
      projectId,
      appId,
      version,
      connectionId,
      expectedDefinitionHash,
      expectedGrantRevision,
      expectedConnectionRevision,
      maxBytes,
      contentId,
    } = input;
    let object: OperationResourceReference;
    try {
      object = parseOperationResources("objects", [input.object])[0]!;
    } catch {
      throw new PlatformStorageError("invalid", "精确原件引用无效。");
    }
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 ||
      maxBytes > domainWireLimits.objectReadBytes
    )
      throw new PlatformStorageError("invalid", "原件读取字节上限无效。");
    requireId(projectId, "项目标识");
    if (contentId !== undefined) requireId(contentId, "内容标识");
    const prepared = await this.prepareCognitiveActor(access);
    return this.transaction(async (q) => {
      await this.assertProjectReader(
        q,
        prepared.actor,
        projectId,
        prepared.executor,
      );
      const target = await this.cognitiveRegistry(
        q,
        prepared.actor,
      ).lockCurrentTarget({
        appId,
        version,
        connectionId,
        expectedDefinitionHash,
        expectedGrantRevision,
        expectedConnectionRevision,
      });
      const row = await this.authorizeApplicationObjectRow(
        q,
        prepared.actor,
        target.instanceId,
        target.appId,
        object.objectId,
        "read",
        undefined,
        prepared.executor,
      );
      if (
        row.project_id !== projectId ||
        (contentId !== undefined && row.content_id !== contentId)
      )
        throw new PlatformStorageError(
          "forbidden",
          "应用原件不属于本次实际项目。",
        );
      if (row.availability !== "available")
        throw new PlatformStorageError("not_found", "应用原件当前不可用。");
      return { actor: prepared.domainActor, target, object, maxBytes };
    });
  }

  /** Host-only committed-fact projection. Never a caller-supplied business
   * result or a public permission/dispatch port. All bookkeeping and its one
   * navigation notification commit or roll back in the same transaction. */
  async projectCognitiveAppCommand(
    input: CognitiveAppHostCommandRequest & {
      expectedCommandRevision: number;
    },
  ): Promise<CognitiveAppProjectionResult | null> {
    const { tenantId, commandId, expectedCommandRevision } = input;
    requireId(tenantId, "租户标识");
    return this.transaction(async (q) => {
      const result = await createCognitiveAppProjection({
        q,
        backend: this.backend.kind,
        tenantId,
        fail: (code, message) => {
          throw new PlatformStorageError(code, message);
        },
      }).projectCommitted({
        commandId,
        expectedRevision: expectedCommandRevision,
      });
      // A same-head or empty summary is still a first committed delivery.
      // A replay returns null and must not notify navigation again.
      if (result !== null) await this.advanceNavigation(q, tenantId, []);
      return result;
    });
  }

  private cognitiveRequestHash(
    authority: CognitiveAppCommandSnapshot["authority"],
    actor: DomainActor,
    projectId: string,
    operationId: string,
    parameters: JsonValue,
    resources: readonly OperationResourceReference[],
  ) {
    // Exactly the SDK's normative semantic object, without inventing a transport
    // issuer/expiry. Neither a caller hash nor a current mutable revision is input.
    return createHash("sha256")
      .update(
        canonicalJsonBytes({
          protocol: domainProtocol,
          authority,
          actor,
          projectId,
          operationId,
          parameters,
          resources,
        }),
      )
      .digest("hex");
  }

  private assertCognitiveCommandOwner(
    current: CognitiveAppCommandSnapshot,
    actual: DomainActor,
  ) {
    if (
      !Buffer.from(canonicalJsonBytes(current.actor)).equals(
        Buffer.from(canonicalJsonBytes(actual)),
      )
    )
      throw new PlatformStorageError(
        "forbidden",
        "命令不属于本次实际参与者与持久来源。",
      );
  }

  private cognitiveCommandAdmission(current: CognitiveAppCommandSnapshot) {
    const {
      commandId,
      requestHash,
      authority,
      actor,
      projectId,
      operationId,
      effect,
      operationScope,
      resources,
      connectionId,
      connectionRevision,
      grantRevision,
    } = current;
    return {
      commandId,
      requestHash,
      authority,
      actor,
      projectId,
      operationId,
      effect,
      operationScope,
      resources,
      connectionId,
      connectionRevision,
      grantRevision,
    };
  }

  private assertCognitiveCommandReplay(
    current: CognitiveAppCommandSnapshot,
    request: CognitiveAppCommandRequest,
    declaration: CognitiveAppOperationDeclaration,
  ) {
    if (
      request.projectId !== current.projectId ||
      request.appId !== current.authority.appId ||
      request.version !== current.authority.version ||
      request.connectionId !== current.connectionId ||
      request.operationId !== current.operationId ||
      declaration.version.definitionHash !== current.authority.definitionHash ||
      declaration.operation.effect !== current.effect ||
      declaration.operation.scope !== current.operationScope ||
      (request.expectedDefinitionHash !== undefined &&
        request.expectedDefinitionHash !== current.authority.definitionHash) ||
      (request.expectedGrantRevision !== undefined &&
        request.expectedGrantRevision !== current.grantRevision) ||
      (request.expectedConnectionRevision !== undefined &&
        request.expectedConnectionRevision !== current.connectionRevision) ||
      !Buffer.from(canonicalJsonBytes(declaration.resources)).equals(
        Buffer.from(canonicalJsonBytes(current.resources)),
      ) ||
      this.cognitiveRequestHash(
        current.authority,
        current.actor,
        current.projectId,
        current.operationId,
        declaration.parameters,
        current.resources,
      ) !== current.requestHash
    )
      throw new PlatformStorageError(
        "conflict",
        "原命令的固定目标、资源或参数身份不一致。",
      );
  }

  async admitCognitiveAppCommand(
    access: PlatformActor,
    input: CognitiveAppCommandRequest,
  ): Promise<PreparedCognitiveAppCommand> {
    const commandId = input.commandId;
    const request = {
      ...this.snapshotCognitiveOperationRequest(input),
      commandId,
    };
    const prepared = await this.prepareCognitiveActor(access);
    requireId(request.commandId, "命令标识");
    return this.transaction(async (q) => {
      const commands = this.cognitiveCommands(q, prepared.actor.tenantId);
      const declaration = await this.cognitiveOperationDeclaration(
        q,
        prepared.actor,
        request,
      );
      if (declaration.operation.effect === "read")
        throw new PlatformStorageError(
          "invalid",
          "只读操作不能受理副作用命令。",
        );
      const prior = await commands.read(request.commandId);
      if (prior) {
        await this.assertProjectReader(
          q,
          prepared.actor,
          prior.projectId,
          prepared.executor,
        );
        this.assertCognitiveCommandOwner(prior, prepared.domainActor);
        this.assertCognitiveCommandReplay(prior, request, declaration);
        // The ledger re-locks and compares its complete immutable admission.
        // Revoked current consent cannot rewrite or hide original facts.
        const command = await commands.admit(
          this.cognitiveCommandAdmission(prior),
        );
        return {
          command,
          operation: declaration.operation,
          parameters: declaration.parameters,
        };
      }
      await this.assertCognitiveOperationPolicy(
        q,
        prepared,
        request.projectId,
        declaration.operation,
      );
      const raced = await commands.lockForAdmission(request.commandId);
      if (raced) {
        this.assertCognitiveCommandOwner(raced, prepared.domainActor);
        this.assertCognitiveCommandReplay(raced, request, declaration);
        return {
          command: await commands.admit(this.cognitiveCommandAdmission(raced)),
          operation: declaration.operation,
          parameters: declaration.parameters,
        };
      }
      const resolved = await this.resolveCognitiveOperationTarget(
        q,
        prepared,
        request,
        declaration,
      );
      const {
        appId,
        version,
        definitionHash,
        instanceId,
        serviceId,
        dataAuthorityId,
      } = resolved.target;
      const authority = {
        appId,
        version,
        definitionHash,
        instanceId,
        serviceId,
        dataAuthorityId,
      };
      const command = await commands.admit({
        commandId: request.commandId,
        requestHash: this.cognitiveRequestHash(
          authority,
          resolved.actor,
          request.projectId,
          request.operationId,
          resolved.parameters,
          resolved.resources,
        ),
        authority,
        actor: resolved.actor,
        projectId: request.projectId,
        operationId: resolved.operation.id,
        effect: resolved.operation.effect as "write" | "execute",
        operationScope: resolved.operation.scope,
        resources: resolved.resources,
        connectionId: resolved.target.connectionId,
        connectionRevision: resolved.target.connectionRevision,
        grantRevision: resolved.target.grantRevision,
      });
      return {
        command,
        operation: resolved.operation,
        parameters: resolved.parameters,
      };
    });
  }

  async dispatchCognitiveAppCommand(
    access: PlatformActor,
    input: CognitiveAppCommandRequest & { expectedCommandRevision: number },
  ): Promise<PreparedCognitiveAppCommand | null> {
    const { commandId, expectedCommandRevision } = input;
    const request = {
      ...this.snapshotCognitiveOperationRequest(input),
      commandId,
      expectedCommandRevision,
    };
    const prepared = await this.prepareCognitiveActor(access);
    requireId(request.commandId, "命令标识");
    if (
      !Number.isSafeInteger(request.expectedCommandRevision) ||
      request.expectedCommandRevision < 1 ||
      request.expectedCommandRevision >= Number.MAX_SAFE_INTEGER
    )
      throw new PlatformStorageError("invalid", "命令发送修订前提无效。");
    return this.transaction(async (q) => {
      const commands = this.cognitiveCommands(q, prepared.actor.tenantId);
      const prior = await commands.read(request.commandId);
      if (!prior) throw new PlatformStorageError("not_found", "命令尚未受理。");
      this.assertCognitiveCommandOwner(prior, prepared.domainActor);
      const declaration = await this.cognitiveOperationDeclaration(
        q,
        prepared.actor,
        request,
      );
      this.assertCognitiveCommandReplay(prior, request, declaration);
      // Policy/project locks precede the command lock. Known terminal/unknown
      // results are inspection, never permission to resend or to change target.
      if (
        prior.state !== "admitted" ||
        prior.revision !== request.expectedCommandRevision
      ) {
        await this.assertProjectReader(
          q,
          prepared.actor,
          prior.projectId,
          prepared.executor,
        );
        return null;
      }
      await this.assertCognitiveOperationPolicy(
        q,
        prepared,
        prior.projectId,
        declaration.operation,
      );
      const current = await commands.lockForAdmission(request.commandId);
      if (
        !current ||
        current.state !== "admitted" ||
        current.revision !== request.expectedCommandRevision
      )
        return null;
      this.assertCognitiveCommandOwner(current, prepared.domainActor);
      this.assertCognitiveCommandReplay(current, request, declaration);
      await this.resolveCognitiveOperationTarget(
        q,
        prepared,
        {
          ...request,
          expectedDefinitionHash: current.authority.definitionHash,
          expectedGrantRevision: current.grantRevision,
          expectedConnectionRevision: current.connectionRevision,
        },
        declaration,
      );
      const command = await commands.dispatch(
        request.commandId,
        request.expectedCommandRevision,
      );
      return command
        ? {
            command,
            operation: declaration.operation,
            parameters: declaration.parameters,
          }
        : null;
    });
  }

  async inspectCognitiveAppCommand(
    access: PlatformActor,
    request: { projectId: string; commandId: string },
  ): Promise<CognitiveAppCommandSnapshot> {
    const { projectId, commandId } = request;
    const credential = access.credential;
    const prepared = await this.prepareCognitiveActor({ credential });
    return this.inspectCognitiveCommandForActor(prepared, {
      projectId,
      commandId,
    });
  }

  /** Read an old admitted fact with the same policy as inspect, while retaining
   * the actual actor for post-await disclosure checks. Not current grant,
   * describe, dispatch or receipt-network authority. */
  async inspectCognitiveAppCommandDisclosure(
    access: PlatformActor,
    request: { projectId: string; commandId: string },
  ): Promise<CognitiveAppCommandDisclosure> {
    const { projectId, commandId } = request;
    const credential = access.credential;
    const prepared = await this.prepareCognitiveActor({ credential });
    const command = await this.inspectCognitiveCommandForActor(prepared, {
      projectId,
      commandId,
    });
    return { command, actor: prepared.domainActor };
  }

  private async inspectCognitiveCommandForActor(
    prepared: PreparedCognitiveActor,
    request: { projectId: string; commandId: string },
  ): Promise<CognitiveAppCommandSnapshot> {
    requireId(request.projectId, "项目标识");
    return this.transaction(async (q) => {
      await this.assertProjectReader(
        q,
        prepared.actor,
        request.projectId,
        prepared.executor,
      );
      const command = await this.cognitiveCommands(
        q,
        prepared.actor.tenantId,
      ).read(request.commandId);
      if (!command || command.projectId !== request.projectId)
        throw new PlatformStorageError("not_found", "命令不存在于这个项目。");
      if (command.actor.principalId !== prepared.actor.principalId)
        throw new PlatformStorageError(
          "forbidden",
          "不能查看另一位参与者的本人命令。",
        );
      if (prepared.actor.kind === "agent")
        this.assertCognitiveCommandOwner(command, prepared.domainActor);
      return command;
    }, "read");
  }

  /** Receipt-only Host recovery derives ALL authority/source from a durable old
   * admission. No live Runtime credential or generic disabled-target flag exists.
   * The exact original personal connection must still be active for network use.
   */
  async prepareCognitiveAppReceiptRecovery(
    request: CognitiveAppHostCommandRequest,
  ): Promise<PreparedCognitiveAppReceiptRecovery> {
    requireId(request.tenantId, "租户标识");
    return this.transaction(async (q) => {
      const command = await this.cognitiveCommands(q, request.tenantId).read(
        request.commandId,
      );
      if (!command)
        throw new PlatformStorageError("not_found", "命令尚未受理。");
      if (command.state === "admitted" || command.state === "cancelled")
        throw new PlatformStorageError(
          "conflict",
          "确知未发送的命令不能读取服务回执。",
        );
      const registry = this.cognitiveRegistry(q, {
        tenantId: request.tenantId,
        principalId: command.actor.principalId,
      });
      const version = await registry.readExactVersion(
        command.authority.appId,
        command.authority.version,
      );
      if (version.definitionHash !== command.authority.definitionHash)
        throw new PlatformStorageError(
          "conflict",
          "原命令的不可变应用定义不一致。",
        );
      const connection = await registry.readHostConnection({
        ...command.authority,
        connectionId: command.connectionId,
      });
      return { command, definition: version.definition, connection };
    });
  }

  /** Only the Gateway's authenticated fixed-route response may enter this port.
   * Full expected binding is revalidated by the ledger, even after revocation.
   */
  async recordCognitiveAppCommandReceipt(
    request: CognitiveAppHostCommandRequest & { receipt: unknown },
  ): Promise<CognitiveAppCommandSnapshot> {
    requireId(request.tenantId, "租户标识");
    return this.transaction((q) =>
      this.cognitiveCommands(q, request.tenantId).recordReceipt(
        request.commandId,
        request.receipt,
      ),
    );
  }

  async markCognitiveAppCommandUnknown(
    request: CognitiveAppHostCommandRequest & {
      expectedCommandRevision: number;
    },
  ): Promise<CognitiveAppCommandSnapshot | null> {
    requireId(request.tenantId, "租户标识");
    return this.transaction((q) =>
      this.cognitiveCommands(q, request.tenantId).markUnknown(
        request.commandId,
        request.expectedCommandRevision,
      ),
    );
  }

  /** Explicit known-unsent cancellation only, never a timeout workaround. */
  async cancelAdmittedCognitiveAppCommand(
    request: CognitiveAppHostCommandRequest & {
      expectedCommandRevision: number;
    },
  ): Promise<CognitiveAppCommandSnapshot | null> {
    requireId(request.tenantId, "租户标识");
    return this.transaction((q) =>
      this.cognitiveCommands(q, request.tenantId).cancelAdmitted(
        request.commandId,
        request.expectedCommandRevision,
      ),
    );
  }

  async listRecoverableCognitiveAppCommands(
    request: { tenantId: string } & CognitiveAppCommandPage,
  ): Promise<CognitiveAppCommandSnapshot[]> {
    requireId(request.tenantId, "租户标识");
    return this.transaction(
      (q) =>
        this.cognitiveCommands(q, request.tenantId).listRecoverable({
          afterCommandId: request.afterCommandId,
          limit: request.limit,
        }),
      "read",
    );
  }

  async listPendingCognitiveAppCommandProjections(
    request: { tenantId: string } & CognitiveAppCommandPage,
  ): Promise<CognitiveAppCommandSnapshot[]> {
    requireId(request.tenantId, "租户标识");
    return this.transaction(
      (q) =>
        this.cognitiveCommands(q, request.tenantId).listPendingProjection({
          afterCommandId: request.afterCommandId,
          limit: request.limit,
        }),
      "read",
    );
  }

  static async sqlite(
    filename: string,
    capabilities: PlatformAuthorityVerifier,
  ): Promise<PlatformStore> {
    if (filename !== ":memory:")
      mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    if (filename !== ":memory:" && existsSync(filename)) {
      const existing = new DatabaseSync(filename, { readOnly: true });
      try {
        const tables = existing
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1",
          )
          .all();
        const platform = existing
          .prepare(
            "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='platform_schema_version'",
          )
          .get();
        if (tables.length && !platform)
          throw new PlatformStorageError(
            "conflict",
            "目标文件已有非 Platform 数据，拒绝在旧库中创建新表。",
          );
      } finally {
        existing.close();
      }
    }
    const database = new DatabaseSync(filename);
    try {
      if (filename !== ":memory:") chmodSync(filename, 0o600);
      database.exec(
        "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;",
      );
      const store = new PlatformStore(
        {
          kind: "sqlite",
          database,
          writeGateKey: filename === ":memory:" ? null : realpathSync(filename),
        },
        capabilities,
      );
      await store.initialize();
      return store;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  /** The schema and its database role are provisioned by deployment, not a model tool. */
  static async postgres(
    options: {
      connectionString: string;
      schema: string;
    },
    capabilities: PlatformAuthorityVerifier,
  ): Promise<PlatformStore> {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(options.schema))
      throw new PlatformStorageError("invalid", "数据库 schema 名称无效。");
    const { pool, release } = acquireSharedPostgresPool(
      options.connectionString,
      10,
    );
    try {
      const store = new PlatformStore(
        {
          kind: "postgres",
          pool,
          releasePool: release,
          schema: options.schema,
        },
        capabilities,
      );
      await store.initialize();
      return store;
    } catch (error) {
      await release();
      throw error;
    }
  }

  private async transaction<T>(
    work: (q: Query) => Promise<T>,
    mode: "read" | "write" = "write",
  ): Promise<T> {
    const active = this.activeTransaction.getStore();
    if (active && !active.closed) {
      if (mode === "read") {
        return work(active.q);
      }
      throw new Error("禁止在已有事务内重入写事务。");
    }
    if (this.backend.kind === "sqlite") {
      const database = this.backend.database;
      const writeGateKey = this.backend.writeGateKey;
      const run = async () => {
        if (mode === "read") database.exec("PRAGMA query_only=ON");
        try {
          database.exec(mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE");
          try {
            const q = sqliteQuery(database);
            const frame = { q, mode, closed: false };
            let result: T;
            try {
              result = await this.activeTransaction.run(frame, () => work(q));
            } finally {
              frame.closed = true;
            }
            database.exec("COMMIT");
            publishSqlCommit(q, this.sqlChanges);
            return result;
          } catch (error) {
            database.exec("ROLLBACK");
            throw error;
          }
        } finally {
          if (mode === "read") database.exec("PRAGMA query_only=OFF");
        }
      };
      const scheduled = () =>
        mode === "write" && writeGateKey !== null
          ? withSqliteWriteGate(writeGateKey, run)
          : run();
      const pending = this.gate.then(scheduled, scheduled);
      this.gate = pending.catch(() => undefined);
      return pending;
    }
    const client = await this.backend.pool.connect();
    let rollbackFailed = false;
    try {
      // A read can join authorization, project metadata and membership in
      // several statements. Keep them on one snapshot so a concurrent
      // membership change cannot produce a mixed project view.
      const beginSql =
        mode === "read"
          ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
          : "BEGIN";
      await client.query(
        `${beginSql}; SET LOCAL search_path TO "${this.backend.schema}", pg_catalog`,
      );
      const q = postgresQuery(client);
      const frame = { q, mode, closed: false };
      let result: T;
      try {
        result = await this.activeTransaction.run(frame, () => work(q));
      } finally {
        frame.closed = true;
      }
      await prepareSqlCommit(q, this.sqlChanges);
      await client.query("COMMIT");
      publishSqlCommit(q, this.sqlChanges);
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        rollbackFailed = true;
      }
      throw error;
    } finally {
      client.release(rollbackFailed);
    }
  }

  private async directRead<T extends Row>(
    buildSql: (tbl: (name: string) => string) => string,
    values: Scalar[] = [],
  ): Promise<T[]> {
    if (this.backend.kind === "sqlite") {
      return this.transaction(
        (q) => q.all<T>(buildSql((name) => name), values),
        "read",
      );
    }
    const active = this.activeTransaction.getStore();
    if (active && !active.closed) {
      return active.q.all<T>(buildSql((name) => name), values);
    }
    const schema = this.backend.schema;
    const sql = buildSql((name) => `"${schema}"."${name}"`);
    const result = await this.backend.pool.query<T>(
      postgresSql(sql, values.length),
      values,
    );
    return result.rows;
  }

  private async migrateNullableTaskAssignees(q: Query) {
    if (this.backend.kind === "postgres") {
      await q.exec(
        "ALTER TABLE tasks ALTER COLUMN assignee_id DROP NOT NULL; ALTER TABLE task_versions ALTER COLUMN assignee_id DROP NOT NULL",
      );
      return;
    }
    // Rebuild under BEGIN IMMEDIATE. Defer incoming references while restoring
    // the parent rows; do not disable foreign keys on the shared connection.
    const objects = await q.all<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE tbl_name IN ('tasks','task_versions') AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type",
    );
    const sourceColumns = new Map<string, Set<string>>();
    await q.exec("PRAGMA defer_foreign_keys=ON");
    for (const table of ["task_versions", "tasks"]) {
      const fields = await q.all<{ name: string }>(`PRAGMA table_xinfo(${table})`);
      sourceColumns.set(table, new Set(fields.map(({ name }) => name)));
      await q.exec(
        `CREATE TEMP TABLE saved_${table} AS SELECT * FROM ${table}; DROP TABLE ${table}`,
      );
    }
    for (const table of ["tasks", "task_versions"]) {
      const start = platformSchemaSql.indexOf(`CREATE TABLE ${table} (`);
      const end = platformSchemaSql.indexOf(";", start);
      if (start < 0 || end < 0) throw new Error("缺少事项表结构。");
      await q.exec(platformSchemaSql.slice(start, end + 1));
      // Earlier ADD COLUMN migrations may have changed physical column order.
      const fields = await q.all<{ name: string }>(`PRAGMA table_info(${table})`);
      const source = sourceColumns.get(table)!;
      if (source.size !== fields.length || fields.some(({ name }) => !source.has(name)))
        throw new PlatformStorageError(
          "conflict",
          `旧库 ${table} 的列与预期不符，已拒绝升级。`,
        );
      const columns = fields.map(({ name }) => `"${name}"`).join(",");
      await q.exec(
        `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM saved_${table}; DROP TABLE saved_${table}`,
      );
    }
    for (const { sql } of objects) await q.exec(sql);
    if ((await q.all("PRAGMA foreign_key_check")).length)
      throw new PlatformStorageError("conflict", "事项负责人迁移未通过外键检查。");
  }

  private async initialize() {
    await this.transaction(async (q) => {
      if (this.backend.kind === "postgres")
        await q.all(
          "SELECT pg_advisory_xact_lock(hashtextextended(current_database() || ':' || current_schema(), 0)) AS locked",
        );
      const tables =
        this.backend.kind === "postgres"
          ? await q.all<{ name: string }>(
              "SELECT tablename AS name FROM pg_catalog.pg_tables WHERE schemaname=current_schema()",
            )
          : await q.all<{ name: string }>(
              "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
            );
      if (
        tables.length &&
        !tables.some((table) => table.name === "platform_schema_version")
      )
        throw new PlatformStorageError(
          "conflict",
          "目标数据库含有非 Platform 表，拒绝自动混用。",
        );
      await q.exec(
        "CREATE TABLE IF NOT EXISTS platform_schema_version (version BIGINT PRIMARY KEY CHECK(version > 0), schema_sha256 TEXT NOT NULL)",
      );
      let versions: { version: number | string; schema_sha256: string }[];
      try {
        versions = await q.all<{
          version: number | string;
          schema_sha256: string;
        }>("SELECT version,schema_sha256 FROM platform_schema_version");
      } catch {
        throw new PlatformStorageError(
          "conflict",
          "Platform 数据库版本标记不完整，拒绝打开。",
        );
      }
      const schemaSha256 = schemaHash(platformSchemaSql);
      const previousSchemaSha256 =
        "8cf6082fe757e99cef6f09989e38e03751ac4f70ae950ecb4d8c1158a6c79f58";
      const v3SchemaSha256 =
        "c327f57f68bfa092ef74995cf6a7040342b192380e20d61d6a94412ff94579a8";
      const v4SchemaSha256 =
        "3032316482d0ef73300ee1446cf9d8024914259152d11d95e13202cfd61be355";
      const v5SchemaSha256 =
        "72a2a96f229c98978a8b0c212be9fe7770cc0508e09649432ddf0699d2195b20";
      const v6SchemaSha256 =
        "fd1904013e8eeee7c3226d46b51d82dca409a19b2aea845f1268b72949ac16b4";
      const v7SchemaSha256 =
        "8f534910c59705175b876c85902d5d60e277d7f0c5a7cc88ac5f0eedd021bb02";
      const v8SchemaSha256 =
        "eb0eb5d3dd4dea09b39b5b9c2ec317973225eff0f0dd953931d0255cef378780";
      const v9SchemaSha256 =
        "95bd108425eacc274efd75837ea7f47e5dcea853d4c23128171efe87e18f0161";
      const v10SchemaSha256 =
        "57b923d57efc09d0e722246916e083237f988836d82042029039c45ffd704cdd";
      const v11SchemaSha256 =
        "d4b180364680faffd2956dc079b3f0838ef31c9252e2aa975df8d4d05455837d";
      const v12SchemaSha256 =
        "88a8e0c6d44ebca9b1b0789ad108c00cb008d51e3fa4e188ded7f1110fb6c7ab";
      const v13SchemaSha256 =
        "56d23dce974a4ed831b424985a87014ad98113d4cc42262b808f4d9061ab269a";
      const v14SchemaSha256 =
        "69621c9d8c9478f2337f974146cc8e6ccfb86ecc31296d95b579ecf878f9cb02";
      const v15SchemaSha256 =
        "f5f66d000d44b700ec504d13421928d487d783170a0852e52224fae7f9aebba7";
      const v16SchemaSha256 =
        "15599c5182701ae89ba9983f56892d74be453816148c3c7db3f4c39d3d356c91";
      const v17SchemaSha256 =
        "704904bf2c4861c6a32f4799dd5998f16fd13e64e0e8dc86524ec4f751131782";
      const v18SchemaSha256 =
        "6291620342bd9f843ea75abbc3ac325d6f2337cb4f918075c479f490368b42a2";
      const v19SchemaSha256 =
        "add995a87ce34d1e0b25861d6c7950f2c3c5524816ae8a93b6da5a2c61aa3bda";
      const v20SchemaSha256 =
        "d9f8e72d1e8361c0f321d62809a336f46fd02119de085a7b6b62103136479bee";
      const v21SchemaSha256 =
        "5c5aa4f852e4940c2e641d24c4f351d1dbd0ef4f5dcd035a255a257119ce2efb";
      const v22SchemaSha256 =
        "aeb02f54e98efd75fbf535e10659e0e46c8f4d4e12e04d3869c61ed8e4023879";
      const v24SchemaSha256 =
        "9df30a905686c17d8f64a676171d09790b71bed03cbd118f6b97c3da25648c91";
      const v26SchemaSha256 = "ebb2662a4a13409f26c8e8b9cca2e70734bffbfdca2e88c963d2312f06548d70";
      const v25SchemaSha256 =
        "a89e1cf1ee74728fd688636658b95b1b68bb400206737edf4dc255880ea81043";
      const v23SchemaSha256 =
        "1640f92831e9016488ce209c0070d8e62b3c6dabaf00d53ff93325ad8ecda4d9";
      if (versions.length > 1)
        throw new PlatformStorageError(
          "conflict",
          "Platform 数据库结构与当前程序不一致，拒绝打开。",
        );
      if (versions.length) {
        const version = Number(versions[0]!.version);
        const installedHash = versions[0]!.schema_sha256;
        if (
          version === 1 &&
          installedHash ===
            "f30dd70e0e46c6c61921657b96d896649161ce0fe441f0fb0d704100c23cd414"
        ) {
          await q.exec(
            "CREATE TABLE project_retirements (tenant_id TEXT NOT NULL,project_id TEXT NOT NULL,command_id TEXT NOT NULL,request_hash TEXT NOT NULL CHECK(length(request_hash)=64),target_state TEXT NOT NULL CHECK(target_state IN ('archived','deleted')),expected_revision BIGINT NOT NULL CHECK(expected_revision>0),begun_at TEXT NOT NULL,PRIMARY KEY(tenant_id,project_id),UNIQUE(tenant_id,command_id),FOREIGN KEY(tenant_id,project_id) REFERENCES projects(tenant_id,project_id))",
          );
          await q.change(
            "UPDATE platform_schema_version SET version=2,schema_sha256=? WHERE version=1 AND schema_sha256=?",
            [previousSchemaSha256, installedHash],
          );
        } else if (
          version !== 2 &&
          version !== 3 &&
          version !== 4 &&
          version !== 5 &&
          version !== 6 &&
          version !== 7 &&
          version !== 8 &&
          version !== 9 &&
          version !== 10 &&
          version !== 11 &&
          version !== 12 &&
          version !== 13 &&
          version !== 14 &&
          version !== 15 &&
          version !== 16 &&
          version !== 17 &&
          version !== 18 &&
          version !== 19 &&
          version !== 20 &&
          version !== 21 &&
          version !== 22 &&
          version !== 23 &&
          version !== 24 &&
          version !== 25 &&
          version !== 26 &&
          version !== 27 &&
          version !== 28
        )
          throw new PlatformStorageError(
            "conflict",
            "Platform 数据库结构与当前程序不一致，拒绝打开。",
          );
        if (
          (version === 1 &&
            installedHash ===
              "f30dd70e0e46c6c61921657b96d896649161ce0fe441f0fb0d704100c23cd414") ||
          (version === 2 && installedHash === previousSchemaSha256)
        ) {
          await q.exec(
            "CREATE TABLE navigation_heads (tenant_id TEXT PRIMARY KEY,revision BIGINT NOT NULL CHECK(revision >= 0),FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id))",
          );
          await q.change(
            "INSERT INTO navigation_heads(tenant_id,revision) SELECT tenant_id,0 FROM tenants",
          );
          await q.change(
            "UPDATE platform_schema_version SET version=3,schema_sha256=? WHERE version=2 AND schema_sha256=?",
            [v3SchemaSha256, previousSchemaSha256],
          );
        } else if (
          (version === 3 && installedHash !== v3SchemaSha256) ||
          (version === 4 && installedHash !== v4SchemaSha256) ||
          (version === 5 && installedHash !== v5SchemaSha256) ||
          (version === 6 && installedHash !== v6SchemaSha256) ||
          (version === 7 && installedHash !== v7SchemaSha256) ||
          (version === 8 && installedHash !== v8SchemaSha256) ||
          (version === 9 && installedHash !== v9SchemaSha256) ||
          (version === 10 && installedHash !== v10SchemaSha256) ||
          (version === 11 && installedHash !== v11SchemaSha256) ||
          (version === 12 && installedHash !== v12SchemaSha256) ||
          (version === 13 && installedHash !== v13SchemaSha256) ||
          (version === 14 && installedHash !== v14SchemaSha256) ||
          (version === 15 && installedHash !== v15SchemaSha256) ||
          (version === 16 && installedHash !== v16SchemaSha256) ||
          (version === 17 && installedHash !== v17SchemaSha256) ||
          (version === 18 && installedHash !== v18SchemaSha256) ||
          (version === 19 && installedHash !== v19SchemaSha256) ||
          (version === 20 && installedHash !== v20SchemaSha256) ||
          (version === 21 && installedHash !== v21SchemaSha256) ||
          (version === 22 && installedHash !== v22SchemaSha256) ||
          (version === 23 && installedHash !== v23SchemaSha256) ||
          (version === 24 && installedHash !== v24SchemaSha256) ||
          (version === 25 && installedHash !== v25SchemaSha256) ||
          (version === 26 && installedHash !== v26SchemaSha256) ||
          ((version === 27 || version === 28) && installedHash !== schemaSha256)
        )
          throw new PlatformStorageError(
            "conflict",
            "Platform 数据库结构与当前程序不一致，拒绝打开。",
          );
        if (version < 4) {
          await q.exec(
            "CREATE INDEX content_by_app_object ON content_entries(tenant_id, app_id, app_object_id, deleted_at, content_id)",
          );
          await q.change(
            "UPDATE platform_schema_version SET version=4,schema_sha256=? WHERE version=3 AND schema_sha256=?",
            [v4SchemaSha256, v3SchemaSha256],
          );
        }
        if (version < 5) {
          await q.exec(`
            CREATE TABLE app_ui_packages (
              tenant_id TEXT NOT NULL, app_id TEXT NOT NULL,
              package_version TEXT NOT NULL, installed_by_principal_id TEXT NOT NULL,
              manifest_header TEXT NOT NULL CHECK (length(manifest_header) BETWEEN 2 AND 200000),
              store_id TEXT NOT NULL, artifact_id TEXT NOT NULL,
              artifact_revision BIGINT NOT NULL CHECK (artifact_revision > 0),
              sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
              byte_length BIGINT NOT NULL CHECK (byte_length BETWEEN 1 AND 1000000),
              installed_at TEXT NOT NULL,
              PRIMARY KEY (tenant_id, app_id, package_version),
              UNIQUE (tenant_id, store_id, artifact_id, artifact_revision),
              FOREIGN KEY (tenant_id, app_id) REFERENCES app_installations(tenant_id, app_id)
            );
            CREATE INDEX app_ui_packages_by_installer
              ON app_ui_packages(tenant_id, installed_by_principal_id, installed_at DESC, app_id);
          `);
          await q.change(
            "UPDATE platform_schema_version SET version=5,schema_sha256=? WHERE version=4 AND schema_sha256=?",
            [v5SchemaSha256, v4SchemaSha256],
          );
        }
        if (version < 6) {
          await q.exec(`
            CREATE TABLE team_identity_config (
              tenant_id TEXT PRIMARY KEY,
              config_sha256 TEXT NOT NULL CHECK (length(config_sha256) = 64),
              revision BIGINT NOT NULL CHECK (revision > 0),
              updated_at TEXT NOT NULL,
              FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
            );
            CREATE TABLE team_login_sessions (
              tenant_id TEXT NOT NULL,
              session_hash TEXT NOT NULL CHECK (length(session_hash) = 64),
              csrf TEXT NOT NULL CHECK (length(csrf) = 64),
              principal_id TEXT NOT NULL,
              actant_id TEXT NOT NULL,
              credential_hash TEXT NOT NULL CHECK (length(credential_hash) = 64),
              expires_at BIGINT NOT NULL,
              PRIMARY KEY (tenant_id, session_hash),
              FOREIGN KEY (tenant_id) REFERENCES team_identity_config(tenant_id)
            );
            CREATE INDEX team_login_sessions_by_expiry
              ON team_login_sessions(tenant_id, expires_at);
          `);
          await q.change(
            "UPDATE platform_schema_version SET version=6,schema_sha256=? WHERE version=5 AND schema_sha256=?",
            [v6SchemaSha256, v5SchemaSha256],
          );
        }
        if (version < 7) {
          await q.exec(`
            CREATE TABLE app_view_instances (
              tenant_id TEXT NOT NULL, view_id TEXT NOT NULL,
              owner_principal_id TEXT NOT NULL, project_id TEXT NOT NULL,
              app_id TEXT NOT NULL, package_version TEXT NOT NULL,
              state_json TEXT NOT NULL CHECK (length(state_json) BETWEEN 2 AND 65536),
              revision BIGINT NOT NULL CHECK (revision > 0),
              status TEXT NOT NULL CHECK (status IN ('open','closed')),
              created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
              PRIMARY KEY (tenant_id, view_id),
              UNIQUE (tenant_id, owner_principal_id, project_id, app_id, package_version),
              FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id)
            );
            CREATE INDEX app_view_instances_by_owner
              ON app_view_instances(tenant_id, owner_principal_id, status, created_at, view_id);
          `);
          await q.change(
            "UPDATE platform_schema_version SET version=7,schema_sha256=? WHERE version=6 AND schema_sha256=?",
            [v7SchemaSha256, v6SchemaSha256],
          );
        }
        if (version < 8) {
          await q.exec(`
            CREATE TABLE project_understanding_versions (
              tenant_id TEXT NOT NULL, project_id TEXT NOT NULL,
              revision BIGINT NOT NULL CHECK (revision > 0),
              frame_id TEXT NOT NULL CHECK (length(frame_id) BETWEEN 1 AND 200),
              frame_revision BIGINT NOT NULL CHECK (frame_revision > 0),
              mind_version BIGINT NOT NULL CHECK (mind_version > 0),
              body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 30000),
              sources_json TEXT NOT NULL CHECK (length(sources_json) BETWEEN 2 AND 40000),
              published_by_principal_id TEXT NOT NULL,
              published_by_actant_id TEXT NOT NULL,
              published_at TEXT NOT NULL,
              PRIMARY KEY (tenant_id, project_id, revision),
              UNIQUE (tenant_id, project_id, frame_id, frame_revision),
              FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id)
            );
          `);
          await q.change(
            "UPDATE platform_schema_version SET version=8,schema_sha256=? WHERE version=7 AND schema_sha256=?",
            [v8SchemaSha256, v7SchemaSha256],
          );
        }
        if (version < 9) {
          await q.exec(`
            ALTER TABLE navigation_heads ADD COLUMN projects_revision BIGINT NOT NULL DEFAULT 0 CHECK (projects_revision >= 0);
            ALTER TABLE navigation_heads ADD COLUMN conversations_revision BIGINT NOT NULL DEFAULT 0 CHECK (conversations_revision >= 0);
            ALTER TABLE navigation_heads ADD COLUMN tasks_revision BIGINT NOT NULL DEFAULT 0 CHECK (tasks_revision >= 0);
            ALTER TABLE navigation_heads ADD COLUMN access_revision BIGINT NOT NULL DEFAULT 0 CHECK (access_revision >= 0);
          `);
          await q.change(
            "UPDATE platform_schema_version SET version=9,schema_sha256=? WHERE version=8 AND schema_sha256=?",
            [v9SchemaSha256, v8SchemaSha256],
          );
        }
        if (version < 10) {
          // The named, immutable migration section is generated from the same
          // SQL source as fresh creation; unrelated later DDL is not included.
          const begin = platformSchemaSql.indexOf("-- BEGIN profile-avatar-v1");
          const end = platformSchemaSql.indexOf("-- END profile-avatar-v1", begin);
          if (begin < 0 || end < begin) throw new PlatformStorageError("conflict", "头像存储迁移定义不完整。");
          await q.exec(platformSchemaSql.slice(begin, end));
          await q.change(
            "UPDATE platform_schema_version SET version=10,schema_sha256=? WHERE version=9 AND schema_sha256=?",
            [v10SchemaSha256, v9SchemaSha256],
          );
        }
        if (version < 11) {
          const begin = platformSchemaSql.indexOf("-- BEGIN cognitive-app-v1");
          const end = platformSchemaSql.indexOf("-- END cognitive-app-v1", begin);
          if (begin < 0 || end < begin)
            throw new PlatformStorageError(
              "conflict",
              "认知应用存储迁移定义不完整。",
            );
          await q.exec(platformSchemaSql.slice(begin, end));
          await q.change(
            "UPDATE platform_schema_version SET version=11,schema_sha256=? WHERE version=10 AND schema_sha256=?",
            [v11SchemaSha256, v10SchemaSha256],
          );
        }
        if (version < 12) {
          const begin = platformSchemaSql.indexOf(
            "-- BEGIN cognitive-app-registration-v1",
          );
          const end = platformSchemaSql.indexOf(
            "-- END cognitive-app-registration-v1",
            begin,
          );
          if (begin < 0 || end < begin)
            throw new PlatformStorageError(
              "conflict",
              "本人应用登记迁移定义不完整。",
            );
          await q.exec(platformSchemaSql.slice(begin, end));
          // Only durable explicit facts can seed personal metadata visibility.
          // A past unrecorded Bob import cannot be inferred from UI or projects.
          await q.change(
            "INSERT INTO cognitive_app_registrations(tenant_id,principal_id,app_id,version,definition_hash,registered_at) SELECT tenant_id,installed_by_principal_id,app_id,version,definition_hash,installed_at FROM cognitive_app_versions",
          );
          await q.change(
            "INSERT INTO cognitive_app_registrations(tenant_id,principal_id,app_id,version,definition_hash,registered_at) SELECT g.tenant_id,g.principal_id,g.app_id,g.version,v.definition_hash,g.consented_at FROM cognitive_app_grants g JOIN cognitive_app_versions v ON v.tenant_id=g.tenant_id AND v.app_id=g.app_id AND v.version=g.version WHERE NOT EXISTS(SELECT 1 FROM cognitive_app_registrations r WHERE r.tenant_id=g.tenant_id AND r.principal_id=g.principal_id AND r.app_id=g.app_id AND r.version=g.version)",
          );
          await q.change(
            "UPDATE platform_schema_version SET version=12,schema_sha256=? WHERE version=11 AND schema_sha256=?",
            [v12SchemaSha256, v11SchemaSha256],
          );
        }
        if (version < 13) {
          const begin = platformSchemaSql.indexOf(
            "-- BEGIN performance-indexes-v13",
          );
          const end = platformSchemaSql.indexOf(
            "-- END performance-indexes-v13",
            begin,
          );
          if (begin < 0 || end < begin)
            throw new PlatformStorageError(
              "conflict",
              "Platform 性能索引迁移定义不完整。",
            );
          await q.exec(platformSchemaSql.slice(begin, end));
          await q.change(
            "UPDATE platform_schema_version SET version=13,schema_sha256=? WHERE version=12 AND schema_sha256=?",
            [v13SchemaSha256, v12SchemaSha256],
          );
        }
        if (version < 14) {
          const begin = platformSchemaSql.indexOf(
            "-- BEGIN dialogue-channels-v14",
          );
          const end = platformSchemaSql.indexOf(
            "-- END dialogue-channels-v14",
            begin,
          );
          if (begin < 0 || end < begin)
            throw new PlatformStorageError(
              "conflict",
              "多通道对话存储迁移定义不完整。",
            );
          await q.exec(
            "ALTER TABLE navigation_heads ADD COLUMN channels_revision BIGINT NOT NULL DEFAULT 0 CHECK (channels_revision >= 0);",
          );
          await q.exec(platformSchemaSql.slice(begin, end));
          await q.change(
            "UPDATE platform_schema_version SET version=14,schema_sha256=? WHERE version=13 AND schema_sha256=?",
            [v14SchemaSha256, v13SchemaSha256],
          );
        }
        if (version < 15) {
          const begin = platformSchemaSql.indexOf("-- BEGIN web-search-settings-v15");
          const end = platformSchemaSql.indexOf("-- END web-search-settings-v15", begin);
          if (begin < 0 || end < begin)
            throw new PlatformStorageError(
              "conflict",
              "网页搜索设置迁移定义不完整。",
            );
          await q.exec(platformSchemaSql.slice(begin, end));
          await q.change(
            "UPDATE platform_schema_version SET version=15,schema_sha256=? WHERE version=14 AND schema_sha256=?",
            [v15SchemaSha256, v14SchemaSha256],
          );
        }
        if (version < 16) {
          const begin = platformSchemaSql.indexOf(
            "-- BEGIN tasks-collaboration-v16",
          );
          const end = platformSchemaSql.indexOf(
            "-- END tasks-collaboration-v16",
            begin,
          );
          if (begin < 0 || end < begin)
            throw new PlatformStorageError(
              "conflict",
              "事项协作存储迁移定义不完整。",
            );
          await q.exec(`
            ALTER TABLE tasks ADD COLUMN assignment TEXT NOT NULL DEFAULT 'proposed' CHECK (assignment IN ('proposed','accepted','declined'));
            ALTER TABLE tasks ADD COLUMN delivery TEXT NOT NULL DEFAULT 'none' CHECK (delivery IN ('none','ready','accepted'));
            ALTER TABLE tasks ADD COLUMN scheduled_for TEXT;
            ALTER TABLE tasks ADD COLUMN snooze_until TEXT;
            ALTER TABLE tasks ADD COLUMN origin_thread_id TEXT;
            ALTER TABLE task_versions ADD COLUMN scheduled_for TEXT;
            ALTER TABLE task_versions ADD COLUMN snooze_until TEXT;
            ALTER TABLE task_responses ADD COLUMN kind TEXT NOT NULL DEFAULT 'result' CHECK (kind IN ('result','comment','decline_redirect','review_accept','review_reject','agent_update'));
          `);
          await q.change(
            "UPDATE tasks SET assignment=COALESCE((SELECT v.assignment FROM task_versions v WHERE v.tenant_id=tasks.tenant_id AND v.task_id=tasks.task_id AND v.revision=tasks.revision),'proposed'),delivery=COALESCE((SELECT v.delivery FROM task_versions v WHERE v.tenant_id=tasks.tenant_id AND v.task_id=tasks.task_id AND v.revision=tasks.revision),'none')",
          );
          await q.exec(platformSchemaSql.slice(begin, end));
          await q.change(
            "UPDATE platform_schema_version SET version=16,schema_sha256=? WHERE version=15 AND schema_sha256=?",
            [v16SchemaSha256, v15SchemaSha256],
          );
        }
        if (version < 17) {
          const begin = platformSchemaSql.indexOf("-- BEGIN projects-hub-v17");
          const end = platformSchemaSql.indexOf(
            "-- END projects-hub-v17",
            begin,
          );
          if (begin < 0 || end < begin)
            throw new PlatformStorageError(
              "conflict",
              "项目工作台存储迁移定义不完整。",
            );
          await q.exec(`
            ALTER TABLE projects ADD COLUMN description TEXT CHECK (description IS NULL OR length(description) BETWEEN 1 AND 500);
            ALTER TABLE projects ADD COLUMN instructions TEXT CHECK (instructions IS NULL OR length(instructions) BETWEEN 1 AND 12000);
            ALTER TABLE projects ADD COLUMN context_mode TEXT NOT NULL DEFAULT 'shared' CHECK (context_mode IN ('shared', 'isolated'));
          `);
          await q.exec(platformSchemaSql.slice(begin, end));
          await q.change(
            "UPDATE platform_schema_version SET version=17,schema_sha256=? WHERE version=16 AND schema_sha256=?",
            [v17SchemaSha256, v16SchemaSha256],
          );
        }
        if (version < 18) {
          const begin = platformSchemaSql.indexOf("-- BEGIN library-lifecycle-v18");
          const end = platformSchemaSql.indexOf(
            "-- END library-lifecycle-v18",
            begin,
          );
          if (begin < 0 || end < begin)
            throw new PlatformStorageError(
              "conflict",
              "资料目录生命周期存储迁移定义不完整。",
            );
          await q.exec(`
            ALTER TABLE navigation_heads ADD COLUMN content_revision BIGINT NOT NULL DEFAULT 0 CHECK (content_revision >= 0);
            ALTER TABLE content_entries ADD COLUMN archived_at TEXT;
            ALTER TABLE content_entries ADD COLUMN pinned_at TEXT;
            ALTER TABLE content_entries ADD COLUMN author_kind TEXT NOT NULL DEFAULT 'human' CHECK (author_kind IN ('human','agent','imported'));
            ALTER TABLE content_entries ADD COLUMN source_task_id TEXT;
            ALTER TABLE content_entries ADD COLUMN preview_excerpt TEXT CHECK (preview_excerpt IS NULL OR length(preview_excerpt) <= 240);
            ALTER TABLE content_entries ADD COLUMN byte_length BIGINT NOT NULL DEFAULT 0 CHECK (byte_length >= 0);
          `);
          await q.exec(platformSchemaSql.slice(begin, end));
          // Backfill source_task_id for existing task->content 'produces' links in bounded batches.
          while (true) {
            const batch = await q.all<{
              tenant_id: string;
              target_content_id: string;
              source_task_id: string;
            }>(
              `SELECT r.tenant_id, r.target_content_id, r.source_task_id
               FROM work_relations r
               JOIN content_entries c ON c.tenant_id=r.tenant_id AND c.content_id=r.target_content_id
               WHERE r.kind='produces' AND r.source_task_id IS NOT NULL AND r.target_content_id IS NOT NULL
                 AND c.source_task_id IS NULL
               LIMIT 200`,
            );
            if (!batch.length) break;
            for (const link of batch) {
              await q.change(
                "UPDATE content_entries SET source_task_id=? WHERE tenant_id=? AND content_id=? AND source_task_id IS NULL",
                [link.source_task_id, link.tenant_id, link.target_content_id],
              );
            }
          }
          await q.change(
            "UPDATE platform_schema_version SET version=18,schema_sha256=? WHERE version=17 AND schema_sha256=?",
            [v18SchemaSha256, v17SchemaSha256],
          );
        }
        if (version < 19) {
          const begin = platformSchemaSql.indexOf("-- BEGIN library-star-v19");
          const end = platformSchemaSql.indexOf(
            "-- END library-star-v19",
            begin,
          );
          if (begin < 0 || end < begin)
            throw new PlatformStorageError(
              "conflict",
              "资料目录收藏存储迁移定义不完整。",
            );
          await q.exec(
            "ALTER TABLE content_entries ADD COLUMN starred_at TEXT;",
          );
          await q.exec(platformSchemaSql.slice(begin, end));
          await q.change(
            "UPDATE platform_schema_version SET version=19,schema_sha256=? WHERE version=18 AND schema_sha256=?",
            [v19SchemaSha256, v18SchemaSha256],
          );
        }
        if (version < 20) {
          const begin = platformSchemaSql.indexOf(
            "-- BEGIN library-hardening-v20",
          );
          const end = platformSchemaSql.indexOf(
            "-- END library-hardening-v20",
            begin,
          );
          if (begin < 0 || end < begin)
            throw new PlatformStorageError(
              "conflict",
              "资料目录索引与保护存储迁移定义不完整。",
            );
          await q.exec(platformSchemaSql.slice(begin, end));
          await q.change(
            "UPDATE platform_schema_version SET version=20,schema_sha256=? WHERE version=19 AND schema_sha256=?",
            [v20SchemaSha256, v19SchemaSha256],
          );
        }
        if (version < 21) {
          const begin = platformSchemaSql.indexOf(
            "-- BEGIN writing-source-app-v21",
          );
          const end = platformSchemaSql.indexOf(
            "-- END writing-source-app-v21",
            begin,
          );
          if (begin < 0 || end < begin)
            throw new PlatformStorageError(
              "conflict",
              "资料目录来源应用存储迁移定义不完整。",
            );
          await q.exec(
            `ALTER TABLE content_entries ADD COLUMN source_app_id TEXT;\n${platformSchemaSql.slice(begin, end)}`,
          );
          while (true) {
            const batch = await q.all<{
              tenant_id: string;
              content_id: string;
            }>(
              `SELECT c.tenant_id, c.content_id
               FROM content_entries c
               JOIN project_app_links l
                 ON l.tenant_id = c.tenant_id
                AND l.resource_id = c.content_id
               WHERE l.app_id = 'morphz.writing'
                 AND l.deleted_at IS NULL
                 AND c.source_app_id IS NULL
               LIMIT 200`,
            );
            if (!batch.length) break;
            for (const row of batch) {
              await q.change(
                "UPDATE content_entries SET source_app_id='morphz.writing' WHERE tenant_id=? AND content_id=? AND source_app_id IS NULL",
                [row.tenant_id, row.content_id],
              );
            }
          }
          await q.change(
            "UPDATE platform_schema_version SET version=21,schema_sha256=? WHERE version=20 AND schema_sha256=?",
            [v21SchemaSha256, v20SchemaSha256],
          );
        }
        if (version < 22) {
          const begin = platformSchemaSql.indexOf(
            "-- BEGIN work-relations-graph-v22",
          );
          const end = platformSchemaSql.indexOf(
            "-- END work-relations-graph-v22",
            begin,
          );
          if (begin < 0 || end < begin)
            throw new PlatformStorageError(
              "conflict",
              "资料关联图谱存储迁移定义不完整。",
            );
          if (this.backend.kind === "postgres") {
            const checks = await q.all<{ conname: string; def: string }>(
              `SELECT c.conname, pg_get_constraintdef(c.oid) AS def
               FROM pg_catalog.pg_constraint c
               JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
               JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
               WHERE n.nspname = current_schema()
                 AND t.relname = 'work_relations'
                 AND c.contype = 'c'`,
            );
            for (const row of checks) {
              if (/\bkind\b/i.test(row.def)) {
                const quoted = `"${row.conname.replaceAll('"', '""')}"`;
                await q.exec(
                  `ALTER TABLE work_relations DROP CONSTRAINT ${quoted}`,
                );
              }
            }
            await q.exec(`
              ALTER TABLE work_relations ADD COLUMN reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 500);
              ALTER TABLE work_relations ADD COLUMN updated_at TEXT;
              ALTER TABLE work_relations ADD CONSTRAINT work_relations_kind_check CHECK (kind IN ('references','supports','contradicts','extends','derives_from','uses','produces'));
            `);
            await q.change(
              "UPDATE work_relations SET updated_at = created_at WHERE updated_at IS NULL",
            );
            await q.exec(`
              ALTER TABLE work_relations ALTER COLUMN updated_at SET NOT NULL;
              ${platformSchemaSql.slice(begin, end)}
            `);
          } else {
            await q.exec(`
              CREATE TABLE work_relations_v22 (
                tenant_id TEXT NOT NULL,
                relation_id TEXT NOT NULL,
                source_task_id TEXT,
                source_content_id TEXT,
                source_version_ref TEXT,
                target_task_id TEXT,
                target_content_id TEXT,
                target_version_ref TEXT,
                kind TEXT NOT NULL CHECK (kind IN ('references','supports','contradicts','extends','derives_from','uses','produces')),
                reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 500),
                created_by_principal_id TEXT NOT NULL,
                created_by_actant_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (tenant_id, relation_id),
                FOREIGN KEY (tenant_id, source_task_id) REFERENCES tasks(tenant_id, task_id),
                FOREIGN KEY (tenant_id, source_content_id) REFERENCES content_entries(tenant_id, content_id),
                FOREIGN KEY (tenant_id, target_task_id) REFERENCES tasks(tenant_id, task_id),
                FOREIGN KEY (tenant_id, target_content_id) REFERENCES content_entries(tenant_id, content_id),
                CHECK ((source_task_id IS NOT NULL AND source_content_id IS NULL)
                    OR (source_task_id IS NULL AND source_content_id IS NOT NULL)),
                CHECK ((target_task_id IS NOT NULL AND target_content_id IS NULL)
                    OR (target_task_id IS NULL AND target_content_id IS NOT NULL))
              );
              INSERT INTO work_relations_v22
                (tenant_id,relation_id,source_task_id,source_content_id,source_version_ref,
                 target_task_id,target_content_id,target_version_ref,kind,reason,
                 created_by_principal_id,created_by_actant_id,created_at,updated_at)
              SELECT tenant_id,relation_id,source_task_id,source_content_id,source_version_ref,
                     target_task_id,target_content_id,target_version_ref,kind,NULL,
                     created_by_principal_id,created_by_actant_id,created_at,created_at
              FROM work_relations;
              DROP TABLE work_relations;
              ALTER TABLE work_relations_v22 RENAME TO work_relations;
              CREATE INDEX relations_by_source_task ON work_relations(tenant_id, source_task_id, relation_id);
              CREATE INDEX relations_by_source_content ON work_relations(tenant_id, source_content_id, relation_id);
              CREATE INDEX relations_by_target_task ON work_relations(tenant_id, target_task_id, relation_id);
              CREATE INDEX relations_by_target_content ON work_relations(tenant_id, target_content_id, relation_id);
              ${platformSchemaSql.slice(begin, end)}
            `);
          }
          await q.change(
            "UPDATE platform_schema_version SET version=22,schema_sha256=? WHERE version=21 AND schema_sha256=?",
            [v22SchemaSha256, v21SchemaSha256],
          );
        }
        if (version < 23) {
          const begin = platformSchemaSql.indexOf(
            "-- BEGIN collaborators-and-api-tokens-v23",
          );
          const end = platformSchemaSql.indexOf(
            "-- END collaborators-and-api-tokens-v23",
            begin,
          );
          if (begin < 0 || end < begin)
            throw new PlatformStorageError(
              "conflict",
              "协作者与令牌存储迁移定义不完整。",
            );
          await q.exec(platformSchemaSql.slice(begin, end));
          await q.change(
            "UPDATE platform_schema_version SET version=23,schema_sha256=? WHERE version=22 AND schema_sha256=?",
            [v23SchemaSha256, v22SchemaSha256],
          );
        }
        if (version < 24) {
          const begin = platformSchemaSql.indexOf(
            "-- BEGIN collaborator-outbound-invocations-v24",
          );
          const end = platformSchemaSql.indexOf(
            "-- END collaborator-outbound-invocations-v24",
            begin,
          );
          if (begin < 0 || end < begin)
            throw new PlatformStorageError(
              "conflict",
              "协作者出站调用存储迁移定义不完整。",
            );
          const existingCols =
            this.backend.kind === "postgres"
              ? new Set(
                  (
                    await q.all<{ name: string }>(
                      "SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='collaborators'",
                    )
                  ).map((row) => row.name),
                )
              : new Set(
                  (
                    await q.all<{ name: string }>(
                      "PRAGMA table_info(collaborators)",
                    )
                  ).map((row) => row.name),
                );
          const alterStatements: Array<[string, string]> = [
            [
              "outbound_driver",
              "ALTER TABLE collaborators ADD COLUMN outbound_driver TEXT CHECK (outbound_driver IS NULL OR outbound_driver IN ('codex','claude-code','agy','gemini-cli','cursor-cli','acp','a2a','custom'))",
            ],
            [
              "outbound_enabled",
              "ALTER TABLE collaborators ADD COLUMN outbound_enabled INTEGER NOT NULL DEFAULT 1 CHECK (outbound_enabled IN (0, 1))",
            ],
            [
              "outbound_permission_policy",
              "ALTER TABLE collaborators ADD COLUMN outbound_permission_policy TEXT NOT NULL DEFAULT 'inherit' CHECK (outbound_permission_policy IN ('inherit','readonly','workspace-write'))",
            ],
            [
              "outbound_allow_background",
              "ALTER TABLE collaborators ADD COLUMN outbound_allow_background INTEGER NOT NULL DEFAULT 0 CHECK (outbound_allow_background IN (0, 1))",
            ],
            [
              "outbound_default_cwd",
              "ALTER TABLE collaborators ADD COLUMN outbound_default_cwd TEXT",
            ],
            [
              "outbound_config_json",
              "ALTER TABLE collaborators ADD COLUMN outbound_config_json TEXT",
            ],
          ];
          for (const [colName, ddl] of alterStatements) {
            if (!existingCols.has(colName)) {
              await q.exec(ddl);
            }
          }
          await q.exec(platformSchemaSql.slice(begin, end));
          await q.change(
            `UPDATE collaborators
               SET outbound_driver = CASE
                 WHEN lower(trim(name)) = 'codex' THEN 'codex'
                 WHEN lower(trim(name)) IN ('claude code', 'claude-code') THEN 'claude-code'
                 WHEN lower(trim(name)) IN ('antigravity', 'agy') THEN 'agy'
                 WHEN lower(trim(name)) IN ('gemini cli', 'gemini-cli') THEN 'gemini-cli'
                 ELSE outbound_driver
               END
             WHERE kind = 'agent' AND outbound_driver IS NULL`,
          );
          await q.change(
            "UPDATE platform_schema_version SET version=24,schema_sha256=? WHERE version=23 AND schema_sha256=?",
            [v24SchemaSha256, v23SchemaSha256],
          );
        }
        if (version < 25) {
          await this.migrateNullableTaskAssignees(q);
          const advanced = await q.change(
            "UPDATE platform_schema_version SET version=25,schema_sha256=? WHERE version=24 AND schema_sha256=?",
            [v25SchemaSha256, v24SchemaSha256],
          );
          if (advanced !== 1)
            throw new PlatformStorageError("conflict", "事项负责人迁移未能确认旧版本。");
        }
        if (version < 26) {
          await q.exec(v26MigrationSql);
          const advanced = await q.change(
            "UPDATE platform_schema_version SET version=26,schema_sha256=? WHERE version=25 AND schema_sha256=?",
            [v26SchemaSha256, v25SchemaSha256],
          );
          if (advanced !== 1)
            throw new PlatformStorageError("conflict", "认知应用 SDK v1 结构迁移未能确认旧版本。");
        }
        if (version < 27) {
          const start = platformSchemaSql.indexOf("-- BEGIN object-origin-v27");
          const end = platformSchemaSql.indexOf("-- END object-origin-v27", start);
          if (start < 0 || end < 0) throw new Error("缺少对象来源索引定义。");
          await q.exec(platformSchemaSql.slice(start, end));
          const advanced = await q.change(
            "UPDATE platform_schema_version SET version=27,schema_sha256=? WHERE version=26 AND schema_sha256=?",
            [schemaSha256, v26SchemaSha256],
          );
          if (advanced !== 1)
            throw new PlatformStorageError("conflict", "对象来源索引迁移未能确认旧版本。");
        }
        if (version < 28) {
          // Data-only migration. Keep keys, revision, actor, scheduling bindings,
          // and command hashes intact. No payload is loaded or rewritten.
          // A collision must abort the whole transaction, never overwrite a view.
          const oldId = "morphz.automations";
          // Seek by the receipt PK, not one pass over the full command history
          // for each action. A user's text or an unrelated receipt is never a key.
          await q.change(
            `UPDATE command_receipts SET operation=replace(operation,'-automation','-routine')
             WHERE (tenant_id,command_id) IN (
               SELECT tenant_id,store_key FROM app_private_store
               WHERE app_id=? AND scope_key='commands')
             AND operation IN ('create-automation','update-automation','pause-automation',
                               'resume-automation','cancel-automation','run-automation')
             AND EXISTS (SELECT 1 FROM app_private_store a
              WHERE a.tenant_id=command_receipts.tenant_id AND a.app_id=?
                AND a.principal_id=command_receipts.actor_principal_id
                AND a.scope_key='commands' AND a.store_key=command_receipts.command_id)`,
            [oldId, oldId],
          );
          await q.change("UPDATE app_private_store SET app_id=? WHERE app_id=?", [routineAppId, oldId]);
          await q.change("UPDATE app_view_instances SET app_id=? WHERE app_id=?", [routineAppId, oldId]);
          const advanced = await q.change(
            "UPDATE platform_schema_version SET version=28 WHERE version=27 AND schema_sha256=?",
            [schemaSha256],
          );
          if (advanced !== 1)
            throw new PlatformStorageError("conflict", "日常应用标识迁移未能确认旧版本。");
        }
        try {
          await verifySchemaObjects(q, this.backend.kind, platformSchemaSql, [
            "platform_schema_version",
          ]);
        } catch (error) {
          throw new PlatformStorageError("conflict", (error as Error).message);
        }
        return;
      }
      if (tables.length > 1)
        throw new PlatformStorageError(
          "conflict",
          "Platform 初始化未完成；需要核验后恢复，不能重复建表。",
        );
      await q.exec(platformSchemaSql);
      await q.change(
        "INSERT INTO platform_schema_version(version,schema_sha256) VALUES(28,?)",
        [schemaSha256],
      );
    });
  }

  /** Provisioning operation; never exposed as a Cognitive App or Agent tool. */
  async provisionTenant(
    tenantId: string,
    createdAt = new Date().toISOString(),
  ) {
    requireId(tenantId, "租户标识");
    await this.transaction(async (q) => {
      await q.change(
        "INSERT INTO tenants(tenant_id,created_at) VALUES(?,?) ON CONFLICT(tenant_id) DO NOTHING",
        [tenantId, createdAt],
      );
      await q.change(
        "INSERT INTO navigation_heads(tenant_id,revision) VALUES(?,0) ON CONFLICT(tenant_id) DO NOTHING",
        [tenantId],
      );
      await q.change(
        "INSERT INTO task_order_heads(tenant_id,revision) VALUES(?,0) ON CONFLICT(tenant_id) DO NOTHING",
        [tenantId],
      );
    });
  }

  /** Host-only authentication state. A team center can be served by several
   * Hosts; none may silently fall back to a private session list or a
   * different operator configuration. */
  async teamIdentityConfigured(tenantId: string): Promise<boolean> {
    requireId(tenantId, "租户标识");
    return this.transaction(
      async (q) =>
        !!(
          await q.all(
            "SELECT 1 AS present FROM team_identity_config WHERE tenant_id=?",
            [tenantId],
          )
        )[0],
      "read",
    );
  }

  async bindTeamIdentityConfig(tenantId: string, configSha256: string) {
    requireId(tenantId, "租户标识");
    if (!/^[a-f0-9]{64}$/.test(configSha256))
      throw new PlatformStorageError("invalid", "团队身份配置摘要无效。");
    return this.transaction(async (q) => {
      await q.change(
        "INSERT INTO team_identity_config(tenant_id,config_sha256,revision,updated_at) VALUES(?,?,1,?) ON CONFLICT(tenant_id) DO NOTHING",
        [tenantId, configSha256, new Date().toISOString()],
      );
      const row = (
        await q.all<{ config_sha256: string }>(
          `SELECT config_sha256 FROM team_identity_config WHERE tenant_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [tenantId],
        )
      )[0];
      if (row?.config_sha256 !== configSha256)
        throw new PlatformStorageError(
          "conflict",
          "此 Host 的团队身份配置与 Platform 当前配置不一致。",
        );
    });
  }

  async teamIdentityConfigMatches(tenantId: string, configSha256: string) {
    requireId(tenantId, "租户标识");
    if (!/^[a-f0-9]{64}$/.test(configSha256)) return false;
    return this.transaction(
      async (q) =>
        !!(
          await q.all(
            "SELECT 1 AS present FROM team_identity_config WHERE tenant_id=? AND config_sha256=?",
            [tenantId, configSha256],
          )
        )[0],
      "read",
    );
  }

  async replaceTeamIdentityConfig(
    tenantId: string,
    previousSha256: string,
    nextSha256: string,
    activeBindings: TeamCredentialBinding[],
  ) {
    requireId(tenantId, "租户标识");
    if (
      !/^[a-f0-9]{64}$/.test(previousSha256) ||
      !/^[a-f0-9]{64}$/.test(nextSha256)
    )
      throw new PlatformStorageError("invalid", "团队身份配置摘要无效。");
    this.validateTeamCredentialBindings(activeBindings);
    await this.transaction(async (q) => {
      const changed = await q.change(
        "UPDATE team_identity_config SET config_sha256=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND config_sha256=?",
        [nextSha256, new Date().toISOString(), tenantId, previousSha256],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "团队身份配置已被其他 Host 更新，请重新加载。",
        );
      await this.pruneTeamLoginSessions(q, tenantId, activeBindings);
      await this.advanceNavigation(q, tenantId, ["access"]);
    });
  }

  private validateTeamCredentialBindings(bindings: TeamCredentialBinding[]) {
    if (bindings.length > 200)
      throw new PlatformStorageError("invalid", "团队身份配置成员过多。");
    const principals = new Set<string>();
    const actants = new Set<string>();
    const credentials = new Set<string>();
    for (const binding of bindings) {
      requireId(binding.principalId, "主体标识");
      requireId(binding.actantId, "参与者标识");
      if (
        !/^[a-f0-9]{64}$/.test(binding.credentialHash) ||
        principals.has(binding.principalId) ||
        actants.has(binding.actantId) ||
        credentials.has(binding.credentialHash)
      )
        throw new PlatformStorageError("invalid", "团队身份绑定无效或重复。");
      principals.add(binding.principalId);
      actants.add(binding.actantId);
      credentials.add(binding.credentialHash);
    }
  }

  private async pruneTeamLoginSessions(
    q: Query,
    tenantId: string,
    bindings: TeamCredentialBinding[],
  ) {
    const eligible = bindings
      .map(() => "(principal_id=? AND actant_id=? AND credential_hash=?)")
      .join(" OR ");
    await q.change(
      `DELETE FROM team_login_sessions WHERE tenant_id=?${eligible ? ` AND NOT (${eligible})` : ""}`,
      [
        tenantId,
        ...bindings.flatMap((binding) => [
          binding.principalId,
          binding.actantId,
          binding.credentialHash,
        ]),
      ],
    );
  }

  async issueTeamLoginSession(
    tenantId: string,
    configSha256: string,
    session: TeamLoginSession,
    now: number,
  ) {
    requireId(tenantId, "租户标识");
    if (
      !/^[a-f0-9]{64}$/.test(configSha256) ||
      ![session.sessionHash, session.csrf, session.credentialHash].every(
        (value) => /^[a-f0-9]{64}$/.test(value),
      ) ||
      !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(session.expiresAt) ||
      session.expiresAt <= now
    )
      throw new PlatformStorageError("invalid", "登录会话参数无效。");
    requireId(session.principalId, "主体标识");
    requireId(session.actantId, "参与者标识");
    await this.transaction(async (q) => {
      const config = (
        await q.all<{ config_sha256: string }>(
          `SELECT config_sha256 FROM team_identity_config WHERE tenant_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [tenantId],
        )
      )[0];
      if (config?.config_sha256 !== configSha256)
        throw new PlatformStorageError("forbidden", "团队身份配置已变化。");
      await q.change(
        "DELETE FROM team_login_sessions WHERE tenant_id=? AND expires_at<=?",
        [tenantId, now],
      );
      const existing = (
        await q.all<{
          csrf: string;
          principal_id: string;
          actant_id: string;
          credential_hash: string;
          expires_at: number | string;
        }>(
          "SELECT csrf,principal_id,actant_id,credential_hash,expires_at FROM team_login_sessions WHERE tenant_id=? AND session_hash=?",
          [tenantId, session.sessionHash],
        )
      )[0];
      if (existing) {
        if (
          existing.csrf !== session.csrf ||
          existing.principal_id !== session.principalId ||
          existing.actant_id !== session.actantId ||
          existing.credential_hash !== session.credentialHash ||
          safeInteger(existing.expires_at, "登录会话到期时间") !==
            session.expiresAt
        )
          throw new PlatformStorageError("conflict", "登录会话标识已被占用。");
        return;
      }
      const count = (
        await q.all<{ amount: number | string }>(
          "SELECT COUNT(*) AS amount FROM team_login_sessions WHERE tenant_id=?",
          [tenantId],
        )
      )[0];
      if (safeInteger(count?.amount ?? 0, "登录会话数量") >= 4000)
        throw new PlatformStorageError(
          "invalid",
          "登录会话数量已达上限，请稍后重试或联系管理员。",
        );
      await q.change(
        "INSERT INTO team_login_sessions(tenant_id,session_hash,csrf,principal_id,actant_id,credential_hash,expires_at) VALUES(?,?,?,?,?,?,?)",
        [
          tenantId,
          session.sessionHash,
          session.csrf,
          session.principalId,
          session.actantId,
          session.credentialHash,
          session.expiresAt,
        ],
      );
    });
  }

  async teamLoginSession(
    tenantId: string,
    configSha256: string,
    sessionHash: string,
    now: number,
  ): Promise<TeamLoginSession | null> {
    requireId(tenantId, "租户标识");
    if (
      !/^[a-f0-9]{64}$/.test(configSha256) ||
      !/^[a-f0-9]{64}$/.test(sessionHash) ||
      !Number.isSafeInteger(now)
    )
      return null;
    return this.transaction(async (q) => {
      const row = (
        await q.all<{
          session_hash: string;
          csrf: string;
          principal_id: string;
          actant_id: string;
          credential_hash: string;
          expires_at: number | string;
        }>(
          "SELECT s.session_hash,s.csrf,s.principal_id,s.actant_id,s.credential_hash,s.expires_at FROM team_login_sessions s JOIN team_identity_config c ON c.tenant_id=s.tenant_id WHERE s.tenant_id=? AND c.config_sha256=? AND s.session_hash=? AND s.expires_at>?",
          [tenantId, configSha256, sessionHash, now],
        )
      )[0];
      return row
        ? {
            sessionHash: row.session_hash,
            csrf: row.csrf,
            principalId: row.principal_id,
            actantId: row.actant_id,
            credentialHash: row.credential_hash,
            expiresAt: safeInteger(row.expires_at, "登录会话到期时间"),
          }
        : null;
    }, "read");
  }

  async revokeTeamLoginSession(tenantId: string, sessionHash: string) {
    requireId(tenantId, "租户标识");
    if (!/^[a-f0-9]{64}$/.test(sessionHash))
      throw new PlatformStorageError("invalid", "登录会话标识无效。");
    await this.transaction(async (q) => {
      const changed = await q.change(
        "DELETE FROM team_login_sessions WHERE tenant_id=? AND session_hash=?",
        [tenantId, sessionHash],
      );
      if (changed) markSqlAccessChanged(q);
    });
  }

  /** Apply the operator's existing team membership configuration to the
   * Platform authority. This is a Host-only control-plane operation, never a
   * Client or Agent command. A missing or invalid project aborts the whole
   * change; no membership is inferred from the old workspace snapshot. */
  async reconcileOperatorMembers(
    tenantId: string,
    members: {
      principalId: string;
      actantId: string;
      projectIds: string[];
      enabled: boolean;
    }[],
    identityAuthority?: {
      expectedSha256: string;
      replacement?: {
        sha256: string;
        activeBindings: TeamCredentialBinding[];
        retiredPrincipalIds: string[];
      };
    },
  ): Promise<void> {
    requireId(tenantId, "租户标识");
    if (
      identityAuthority &&
      (!/^[a-f0-9]{64}$/.test(identityAuthority.expectedSha256) ||
        (identityAuthority.replacement !== undefined &&
          (!/^[a-f0-9]{64}$/.test(identityAuthority.replacement.sha256) ||
            identityAuthority.replacement.retiredPrincipalIds.length > 200 ||
            identityAuthority.replacement.activeBindings.length > 200)))
    )
      throw new PlatformStorageError("invalid", "团队身份配置摘要无效。");
    if (identityAuthority?.replacement)
      this.validateTeamCredentialBindings(
        identityAuthority.replacement.activeBindings,
      );
    if (members.length < 1 || members.length > 200)
      throw new PlatformStorageError("invalid", "成员数量无效。");
    const principals = new Set<string>();
    const actants = new Set<string>();
    const retiredPrincipalIds =
      identityAuthority?.replacement?.retiredPrincipalIds ?? [];
    if (new Set(retiredPrincipalIds).size !== retiredPrincipalIds.length)
      throw new PlatformStorageError("invalid", "撤销成员列表包含重复身份。");
    for (const principalId of retiredPrincipalIds)
      requireId(principalId, "撤销成员主体标识");
    for (const member of members) {
      requireId(member.principalId, "成员主体标识");
      requireId(member.actantId, "成员参与者标识");
      if (
        member.principalId === morphzAgentAccess.principalId ||
        member.actantId === morphzAgentAccess.actantId ||
        principals.has(member.principalId) ||
        actants.has(member.actantId) ||
        member.projectIds.length > 1000 ||
        new Set(member.projectIds).size !== member.projectIds.length
      )
        throw new PlatformStorageError("invalid", "成员身份或项目配置无效。");
      principals.add(member.principalId);
      actants.add(member.actantId);
      for (const projectId of member.projectIds)
        requireId(projectId, "成员项目标识");
      if (member.enabled && !identityAuthority?.replacement) {
        const actor = await this.capabilities.resolveActant({
          tenantId,
          actantId: member.actantId,
        });
        if (
          !actor ||
          actor.kind !== "human" ||
          actor.principalId !== member.principalId
        )
          throw new PlatformStorageError("forbidden", "成员身份未获确认。");
      }
    }
    if (retiredPrincipalIds.some((principalId) => principals.has(principalId)))
      throw new PlatformStorageError("invalid", "在用成员不能同时被撤销。");
    await this.transaction(async (q) => {
      if (this.backend.kind === "postgres")
        await q.all(
          "SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0)) AS locked",
          [`platform:${tenantId}:operator-members`],
        );
      if (identityAuthority) {
        const current = (
          await q.all<{ config_sha256: string }>(
            `SELECT config_sha256 FROM team_identity_config WHERE tenant_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
            [tenantId],
          )
        )[0];
        if (current?.config_sha256 !== identityAuthority.expectedSha256)
          throw new PlatformStorageError(
            "conflict",
            "团队身份配置已被其他 Host 更新，请重新加载。",
          );
      }
      // Operator reload is not a tenant-wide catalog read. Resolve only
      // explicitly named IDs through the project PK, in bounded SQL batches.
      const configuredIds = [
        ...new Set(members.flatMap((member) => member.projectIds)),
      ];
      for (let start = 0; start < configuredIds.length; start += 500) {
        const batch = configuredIds.slice(start, start + 500);
        const found = await q.all<{ project_id: string }>(
          `SELECT project_id FROM projects WHERE tenant_id=? AND project_id IN (${batch.map(() => "?").join(",")})`,
          [tenantId, ...batch],
        );
        if (found.length !== batch.length)
          throw new PlatformStorageError(
            "not_found",
            "成员配置引用了不存在的项目。",
          );
      }
      const changes = new Map<
        string,
        { additions: string[]; removals: string[] }
      >();
      const change = (projectId: string) => {
        let entry = changes.get(projectId);
        if (!entry) {
          entry = { additions: [], removals: [] };
          changes.set(projectId, entry);
        }
        return entry;
      };
      for (const member of members) {
        const wanted = new Set(member.enabled ? member.projectIds : []);
        // Creating a project already grants its owner membership in the same
        // Platform transaction. Reloading an older operator file must not
        // revoke that grant just because its projectIds list predates creation.
        if (member.enabled) {
          const owned = await q.all<{ project_id: string }>(
            "SELECT project_id FROM projects WHERE tenant_id=? AND owner_principal_id=?",
            [tenantId, member.principalId],
          );
          for (const project of owned) wanted.add(project.project_id);
        }
        const existing = await q.all<{ project_id: string }>(
          "SELECT project_id FROM project_members WHERE tenant_id=? AND principal_id=?",
          [tenantId, member.principalId],
        );
        const current = new Set(existing.map((row) => row.project_id));
        for (const projectId of wanted)
          if (!current.has(projectId))
            change(projectId).additions.push(member.principalId);
        for (const projectId of current)
          if (!wanted.has(projectId))
            change(projectId).removals.push(member.principalId);
      }
      for (const principalId of retiredPrincipalIds) {
        const existing = await q.all<{ project_id: string }>(
          "SELECT project_id FROM project_members WHERE tenant_id=? AND principal_id=?",
          [tenantId, principalId],
        );
        for (const project of existing)
          change(project.project_id).removals.push(principalId);
      }
      const now = new Date().toISOString();
      if (changes.size) {
        await this.lockProjectAudiences(q, tenantId, [...changes.keys()]);
        for (const [projectId, entry] of [...changes].sort(([a], [b]) =>
          a.localeCompare(b),
        )) {
          for (const principalId of entry.removals)
            await q.change(
              "DELETE FROM project_members WHERE tenant_id=? AND project_id=? AND principal_id=?",
              [tenantId, projectId, principalId],
            );
          for (const principalId of entry.additions)
            await q.change(
              "INSERT INTO project_members(tenant_id,project_id,principal_id,joined_at) VALUES(?,?,?,?)",
              [tenantId, projectId, principalId, now],
            );
          await q.change(
            "UPDATE projects SET revision=revision+1,updated_at=? WHERE tenant_id=? AND project_id=?",
            [now, tenantId, projectId],
          );
        }
      }
      if (identityAuthority?.replacement) {
        await q.change(
          "UPDATE team_identity_config SET config_sha256=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND config_sha256=?",
          [
            identityAuthority.replacement.sha256,
            now,
            tenantId,
            identityAuthority.expectedSha256,
          ],
        );
        await this.pruneTeamLoginSessions(
          q,
          tenantId,
          identityAuthority.replacement.activeBindings,
        );
      }
      if (changes.size || identityAuthority?.replacement)
        await this.advanceNavigation(q, tenantId, [
          "access",
          ...(changes.size ? (["projects"] as const) : []),
        ]);
    });
  }

  /** Trusted Human onboarding, not an Agent tool. Existing imported spaces
   * retain their IDs; a partial or foreign-owned set is never repaired by
   * silently minting a second personal workspace. */
  async ensurePersonalSpaces(access: PlatformActor): Promise<PersonalSpaces> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError(
        "forbidden",
        "只有已认证用户可以初始化个人空间。",
      );
    const agent = await this.capabilities.resolveProjectAgent({
      tenantId: actor.tenantId,
    });
    if (!agent)
      throw new PlatformStorageError(
        "forbidden",
        "Morphz Agent 身份未获确认。",
      );
    requireId(agent.principalId, "Agent 主体标识");
    requireId(agent.actantId, "Agent 参与者标识");
    if (agent.principalId === actor.principalId)
      throw new PlatformStorageError("invalid", "Agent 与用户不能共用主体。");
    const specs = [
      { kind: "desk", title: "未归项目", key: "deskId" },
      { kind: "inbox", title: "事项", key: "inboxId" },
      { kind: "dialogue", title: "对话", key: "dialogueId" },
    ] as const;
    const validateExistingSpaces = async (
      q: Query,
      existing: Array<{
        project_id: string;
        kind: "desk" | "inbox" | "dialogue";
        archived_at: string | null;
        deleted_at: string | null;
      }>,
    ): Promise<PersonalSpaces> => {
      if (existing.length !== specs.length)
        throw new PlatformStorageError(
          "conflict",
          "个人空间不完整，须先核验原数据，不能自动补建。",
        );
      const ids = existing.map((row) => row.project_id);
      const members = await q.all<{ project_id: string; principal_id: string }>(
        "SELECT project_id,principal_id FROM project_members WHERE tenant_id=? AND project_id IN (?,?,?)",
        [actor.tenantId, ...ids],
      );
      const conversations = await q.all<{
        conversation_id: string;
        project_id: string;
        kind: string;
        archived_at: string | null;
      }>(
        "SELECT conversation_id,project_id,kind,archived_at FROM conversations WHERE tenant_id=? AND conversation_id IN (?,?,?)",
        [actor.tenantId, ...ids],
      );
      const expectedPrincipals = JSON.stringify(
        [actor.principalId, agent.principalId].sort(),
      );
      const result = {} as PersonalSpaces;
      for (const spec of specs) {
        const row = existing.find((value) => value.kind === spec.kind);
        const principals = members
          .filter((member) => member.project_id === row?.project_id)
          .map((member) => member.principal_id)
          .sort();
        const conversation = conversations.find(
          (value) => value.conversation_id === row?.project_id,
        );
        if (
          !row ||
          row.archived_at !== null ||
          row.deleted_at !== null ||
          JSON.stringify(principals) !== expectedPrincipals ||
          conversation?.project_id !== row.project_id ||
          conversation.kind !== "default" ||
          conversation.archived_at !== null
        )
          throw new PlatformStorageError(
            "conflict",
            "个人空间的成员或默认对话不完整，须先核验原数据。",
          );
        result[spec.key] = row.project_id;
      }
      return result;
    };
    const fastExisting = await this.transaction(async (q) => {
      const tenant = await q.all(
        "SELECT 1 AS present FROM tenants WHERE tenant_id=?",
        [actor.tenantId],
      );
      if (!tenant.length)
        throw new PlatformStorageError("not_found", "租户尚未建立。");
      const existing = await q.all<{
        project_id: string;
        kind: "desk" | "inbox" | "dialogue";
        archived_at: string | null;
        deleted_at: string | null;
      }>(
        "SELECT project_id,kind,archived_at,deleted_at FROM projects WHERE tenant_id=? AND owner_principal_id=? AND kind IN ('desk','inbox','dialogue')",
        [actor.tenantId, actor.principalId],
      );
      if (!existing.length) return null;
      return validateExistingSpaces(q, existing);
    }, "read");
    if (fastExisting) return fastExisting;
    return this.transaction(async (q) => {
      if (this.backend.kind === "postgres")
        await q.all(
          "SELECT pg_advisory_xact_lock(hashtextextended(?, 0)) AS locked",
          [`${actor.tenantId}:${actor.principalId}:personal-spaces`],
        );
      const tenant = await q.all(
        "SELECT 1 AS present FROM tenants WHERE tenant_id=?",
        [actor.tenantId],
      );
      if (!tenant.length)
        throw new PlatformStorageError("not_found", "租户尚未建立。");
      const existing = await q.all<{
        project_id: string;
        kind: "desk" | "inbox" | "dialogue";
        archived_at: string | null;
        deleted_at: string | null;
      }>(
        "SELECT project_id,kind,archived_at,deleted_at FROM projects WHERE tenant_id=? AND owner_principal_id=? AND kind IN ('desk','inbox','dialogue')",
        [actor.tenantId, actor.principalId],
      );
      if (existing.length) {
        return validateExistingSpaces(q, existing);
      }
      const now = new Date().toISOString();
      const result = {} as PersonalSpaces;
      for (const spec of specs) {
        const projectId = personalSpaceId(
          actor.tenantId,
          actor.principalId,
          spec.kind,
        );
        await q.change(
          "INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,revision,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)",
          [
            actor.tenantId,
            projectId,
            spec.kind,
            actor.principalId,
            spec.title,
            now,
            now,
          ],
        );
        for (const principalId of [actor.principalId, agent.principalId])
          await q.change(
            "INSERT INTO project_members(tenant_id,project_id,principal_id,joined_at) VALUES(?,?,?,?)",
            [actor.tenantId, projectId, principalId, now],
          );
        await q.change(
          "INSERT INTO conversations(tenant_id,conversation_id,project_id,kind,title,revision,created_at,updated_at) VALUES(?,?,?,'default',?,1,?,?)",
          [actor.tenantId, projectId, projectId, "默认对话", now, now],
        );
        result[spec.key] = projectId;
      }
      await this.advanceNavigation(q, actor.tenantId, [
        "projects",
        "conversations",
        "access",
      ]);
      return result;
    });
  }

  /** Shared Host entry for personal Cognitive App data. This resolves only
   * identity; the app still owns its records and performs its own authorization.
   */
  async authorizePersonalApplication(access: PlatformActor) {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError(
        "forbidden",
        "资源提供方不能操作个人应用数据。",
      );
    if (actor.kind === "collaborator" || actor.collaborator)
      throw new PlatformStorageError(
        "forbidden",
        "外部协作者不能访问主人的个人应用数据。",
      );
    // A personal app is owned by the initiating Human, not by the project in
    // which the input happened. The trusted Runtime ingress rechecks that
    // input's current project access when resolving the Agent credential.
    return {
      tenantId: actor.tenantId,
      principalId: actor.principalId,
      actantId: actor.actantId,
      kind: actor.kind,
      runtimeInputId: actor.runtimeInputId,
    };
  }

  /** App-private reads and writes must be served by the currently registered
   * provider, not merely by a process holding an old private database handle.
   */
  async authorizePersonalApplicationAtRoute(
    access: PlatformActor,
    instanceId: string,
    appId: string,
    provider: ApplicationProviderRoute,
  ) {
    const actor = await this.authorizePersonalApplication(access);
    requireId(instanceId, "应用实例标识");
    requireAppId(appId);
    const instances = await this.transaction(
      (q) =>
        q.all<{
          route_kind: string;
          route_ref: string;
          node_id: string | null;
        }>(
          "SELECT route_kind,route_ref,node_id FROM app_instances WHERE tenant_id=? AND instance_id=? AND app_id=? AND state='active'",
          [actor.tenantId, instanceId, appId],
        ),
      "read",
    );
    if (!instances[0])
      throw new PlatformStorageError("not_found", "应用实例不可用。");
    if (!matchesApplicationProviderRoute(instances[0], provider))
      throw new PlatformStorageError(
        "conflict",
        "应用原件已不由当前保存方提供。",
      );
    return actor;
  }

  /** Notification choices and acknowledgements follow the person across
   * Clients. Candidate notifications remain a projection of current tasks.
   */
  async readNotificationState(access: PlatformActor) {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError(
        "forbidden",
        "资源提供方不能读取用户通知。",
      );
    return this.transaction(async (q) => {
      if (actor.kind === "agent")
        await this.assertMember(q, actor, actor.scopeProjectId!, false);
      return this.notificationState(q, actor.tenantId, actor.principalId);
    }, "read");
  }

  /** Current task phases are derived from the Platform authority. The query
   * finds the first revision of the uninterrupted current phase in SQL, so a
   * title edit keeps the same notification while leaving and re-entering a
   * phase creates a new one. Only the final 200 candidates cross the Host
   * boundary; neither the legacy workspace nor full task histories do.
   */
  async notificationCandidates(
    access: PlatformActor,
  ): Promise<NotificationCandidateRow[]> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError(
        "forbidden",
        "只有当前用户可以读取自己的通知。",
      );
    return this.transaction(
      (q) => this.notificationCandidatesQuery(q, actor),
      "read",
    );
  }

  /** Single read transaction returning both preference/read state and candidate items. */
  async readNotificationsSnapshot(access: PlatformActor) {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError(
        "forbidden",
        "只有当前用户可以读取自己的通知。",
      );
    return this.transaction(async (q) => {
      const saved = await this.notificationState(
        q,
        actor.tenantId,
        actor.principalId,
      );
      const candidates = await this.notificationCandidatesQuery(q, actor);
      return { saved, candidates };
    }, "read");
  }

  private async notificationCandidatesQuery(
    q: Query,
    actor: ResolvedActor,
  ): Promise<NotificationCandidateRow[]> {
    const refs = (version: string) =>
      this.backend.kind === "postgres"
        ? `(SELECT string_agg(r.ref_id, '|' ORDER BY r.ordinal) FROM task_version_refs r WHERE r.tenant_id=${version}.tenant_id AND r.task_id=${version}.task_id AND r.revision=${version}.revision AND r.ref_kind='result')`
        : `(SELECT group_concat(ref_id, '|') FROM (SELECT r.ref_id FROM task_version_refs r WHERE r.tenant_id=${version}.tenant_id AND r.task_id=${version}.task_id AND r.revision=${version}.revision AND r.ref_kind='result' ORDER BY r.ordinal))`;
    const phase = (version: string, task: string) => `CASE
      WHEN ${version}.assignee_id=s.actant_id AND ${version}.execution NOT IN ('completed','cancelled') AND ${version}.assignment<>'declined'
        THEN 'human|' || ${version}.assignment || '|' || CASE WHEN ${version}.execution='waiting' THEN 'waiting' ELSE 'ready' END || '|' || ${version}.assignee_id || '|' || CAST(${version}.run_requested AS TEXT)
      WHEN ${version}.delivery='ready' AND ${task}.created_by_principal_id=s.principal_id
        THEN 'delivery|' || CAST(${version}.run_requested AS TEXT) || '|' || COALESCE(${refs(version)}, '')
      ELSE NULL END`;
    const scopeExpr =
      this.backend.kind === "postgres"
        ? "SELECT CAST(? AS TEXT) AS tenant_id, CAST(? AS TEXT) AS principal_id, CAST(? AS TEXT) AS actant_id"
        : "SELECT ? AS tenant_id, ? AS principal_id, ? AS actant_id";
    const rows = await q.all<{
      task_id: string;
      title: string;
      revision: number | string;
      entered_revision: number | string;
      entered_at: string;
      assignment: TaskVersionRow["assignment"];
      execution: TaskVersionRow["execution"];
      assignee_id: string | null;
      delivery: TaskVersionRow["delivery"];
      run_requested: number | string;
      result_ids: string | null;
      phase_kind: "human" | "delivery";
    }>(
      `WITH scope AS (${scopeExpr}),
      matched_tasks AS (
        SELECT t.tenant_id, t.task_id
        FROM tasks t
        JOIN scope s ON s.tenant_id=t.tenant_id
        WHERE t.deleted_at IS NULL AND t.assignee_id=s.actant_id AND t.execution NOT IN ('completed','cancelled')
        UNION
        SELECT t.tenant_id, t.task_id
        FROM tasks t
        JOIN scope s ON s.tenant_id=t.tenant_id
        WHERE t.deleted_at IS NULL AND t.delivery='ready' AND t.created_by_principal_id=s.principal_id
      ),
      candidates AS (
        SELECT t.tenant_id,t.task_id,t.title,t.created_by_principal_id,
               v.revision,v.assignment,v.execution,v.assignee_id,v.delivery,v.run_requested,
               ${phase("v", "t")} AS phase,
               CASE WHEN v.assignee_id=s.actant_id AND v.execution NOT IN ('completed','cancelled') AND v.assignment<>'declined' THEN 'human' ELSE 'delivery' END AS phase_kind
        FROM matched_tasks mt
        JOIN tasks t ON t.tenant_id=mt.tenant_id AND t.task_id=mt.task_id
        JOIN task_versions v ON v.tenant_id=t.tenant_id AND v.task_id=t.task_id AND v.revision=t.revision
        JOIN project_members m ON m.tenant_id=t.tenant_id AND m.project_id=t.project_id
        JOIN projects p ON p.tenant_id=t.tenant_id AND p.project_id=t.project_id
        JOIN scope s ON s.tenant_id=t.tenant_id AND s.principal_id=m.principal_id
        WHERE t.deleted_at IS NULL AND p.deleted_at IS NULL AND
          ((v.assignee_id=s.actant_id AND v.execution NOT IN ('completed','cancelled') AND v.assignment<>'declined')
            OR (v.delivery='ready' AND t.created_by_principal_id=s.principal_id))
      ),
      entered AS (
        SELECT c.*,
               CASE WHEN c.revision <= 1 THEN 1
               ELSE COALESCE((SELECT MAX(old.revision) FROM task_versions old
                         WHERE old.tenant_id=c.tenant_id AND old.task_id=c.task_id
                           AND old.revision<c.revision
                           AND COALESCE(${phase("old", "c")}, '')<>c.phase),0)+1
               END AS entered_revision
        FROM candidates c CROSS JOIN scope s
      )
      SELECT e.task_id,e.title,e.revision,e.entered_revision,first.created_at AS entered_at,
             e.assignment,e.execution,e.assignee_id,e.delivery,e.run_requested,
             ${refs("e")} AS result_ids,e.phase_kind
      FROM entered e
      JOIN task_versions first ON first.tenant_id=e.tenant_id AND first.task_id=e.task_id AND first.revision=e.entered_revision
      ORDER BY first.created_at DESC,e.task_id
      LIMIT 200`,
      [actor.tenantId, actor.principalId, actor.actantId],
    );
    return rows.map((row) => ({
      ...row,
      revision: safeInteger(row.revision, "事项修订"),
      entered_revision: safeInteger(row.entered_revision, "通知起始修订"),
      run_requested: safeInteger(row.run_requested, "事项执行次数"),
      result_ids: row.result_ids ? row.result_ids.split("|") : [],
    }));
  }

  /** Personal presentation only; Runtime Custom remains the sole name/persona authority. */
  async profileAvatarSubject(access: PlatformActor, subject: ProfileSubject, write = false) {
    const actor = await this.authorize(access);
    if (subject !== "human" && subject !== "agent") throw new PlatformStorageError("invalid", "头像主体无效。");
    if (write && actor.kind !== "human") throw new PlatformStorageError("forbidden", "修改头像需要用户确认。");
    if (actor.kind === "agent") await this.transaction(q => this.assertMember(q, actor, actor.scopeProjectId!, false), "read");
    if (subject === "human") return { actor, subjectId: actor.principalId };
    const agent = await this.capabilities.resolveProfileAgent?.({ tenantId: actor.tenantId, principalId: actor.principalId });
    if (!agent || !agent.agentId || agent.agentId.length > 512 || /[\x00-\x1f\x7f]/.test(agent.agentId)) throw new PlatformStorageError("forbidden", "智能体身份尚未可靠连接。");
    if (write && !agent.editable) throw new PlatformStorageError("forbidden", "当前智能体资料只读。");
    return { actor, subjectId: agent.agentId, editable: agent.editable };
  }

  private parseProfileAvatarRow(row: Record<string, unknown> | undefined): ProfileAvatarSnapshot {
    if (!row) return { revision: 0, media: null };
    if (row.revision === null || row.revision === undefined)
      throw new PlatformStorageError("conflict", "头像版本关系不完整，请先恢复存储。");
    const ref = (prefix: string) => ({
      storeId: row[prefix + "_store_id"], artifactId: row[prefix + "_artifact_id"],
      revision: safeInteger(row[prefix + "_revision"] as number | string, "头像字节修订"),
      sha256: row[prefix + "_sha256"], byteLength: safeInteger(row[prefix + "_byte_length"] as number | string, "头像字节大小"), mime: row[prefix + "_mime"],
    });
    return profileAvatarSnapshotSchema.parse({ revision: safeInteger(row.revision as number | string, "头像修订"), media: row.original_store_id === null ? null : {
      original: ref("original"), poster: ref("poster"), width: safeInteger(row.width as number | string, "头像宽度"), height: safeInteger(row.height as number | string, "头像高度"),
      frames: safeInteger(row.frames as number | string, "头像帧数"), durationMs: safeInteger(row.duration_ms as number | string, "头像时长"),
    } });
  }

  private async profileAvatarState(q: Query, tenantId: string, subject: ProfileSubject, subjectId: string): Promise<ProfileAvatarSnapshot> {
    const row = (await q.all<Record<string, unknown>>(
      "SELECT v.*,h.revision AS head_revision FROM profile_avatar_heads h LEFT JOIN profile_avatar_versions v ON v.tenant_id=h.tenant_id AND v.subject_kind=h.subject_kind AND v.subject_id=h.subject_id AND v.revision=h.revision WHERE h.tenant_id=? AND h.subject_kind=? AND h.subject_id=?",
      [tenantId, subject, subjectId],
    ))[0];
    return this.parseProfileAvatarRow(row);
  }

  async readProfileAvatar(access: PlatformActor, subject: ProfileSubject) {
    const { actor, subjectId } = await this.profileAvatarSubject(access, subject);
    const rows = await this.directRead<Record<string, unknown>>(
      (tbl) =>
        `SELECT v.*,h.revision AS head_revision FROM ${tbl("profile_avatar_heads")} h LEFT JOIN ${tbl("profile_avatar_versions")} v ON v.tenant_id=h.tenant_id AND v.subject_kind=h.subject_kind AND v.subject_id=h.subject_id AND v.revision=h.revision WHERE h.tenant_id=? AND h.subject_kind=? AND h.subject_id=?`,
      [actor.tenantId, subject, subjectId],
    );
    return this.parseProfileAvatarRow(rows[0]);
  }

  /** Read human and optional agent avatars in one transaction without re-calling Runtime when agentId is known. */
  async readProfileAvatars(
    access: PlatformActor,
    agentId: string | null,
  ): Promise<{ human: ProfileAvatarSnapshot; agent: ProfileAvatarSnapshot }> {
    const actor = await this.authorize(access);
    if (
      agentId !== null &&
      (!agentId || agentId.length > 512 || /[\x00-\x1f\x7f]/.test(agentId))
    )
      throw new PlatformStorageError("forbidden", "智能体身份尚未可靠连接。");
    const buildSql = (tbl: (name: string) => string) =>
      `SELECT v.*,h.revision AS head_revision,h.subject_kind AS head_subject_kind,h.subject_id AS head_subject_id FROM ${tbl("profile_avatar_heads")} h LEFT JOIN ${tbl("profile_avatar_versions")} v ON v.tenant_id=h.tenant_id AND v.subject_kind=h.subject_kind AND v.subject_id=h.subject_id AND v.revision=h.revision WHERE h.tenant_id=? AND ((h.subject_kind='human' AND h.subject_id=?)${
        agentId ? " OR (h.subject_kind='agent' AND h.subject_id=?)" : ""
      })`;
    const values: Scalar[] = agentId
      ? [actor.tenantId, actor.principalId, agentId]
      : [actor.tenantId, actor.principalId];
    const rows =
      actor.kind === "human"
        ? await this.directRead<Record<string, unknown>>(buildSql, values)
        : await this.transaction(async (q) => {
            await this.assertMember(q, actor, actor.scopeProjectId!, false);
            return q.all<Record<string, unknown>>(
              buildSql((name) => name),
              values,
            );
          }, "read");
    const humanRow = rows.find((row) => row.head_subject_kind === "human");
    const agentRow = agentId
      ? rows.find((row) => row.head_subject_kind === "agent")
      : undefined;
    return {
      human: this.parseProfileAvatarRow(humanRow),
      agent: this.parseProfileAvatarRow(agentRow),
    };
  }

  /** Host startup recovery guard; never creates an empty Store for live refs. */
  async hasProfileAvatarReferences(tenantId: string) {
    requireId(tenantId, "租户标识");
    return this.transaction(async q => (await q.all("SELECT 1 FROM profile_avatar_versions WHERE tenant_id=? AND original_store_id IS NOT NULL LIMIT 1", [tenantId])).length > 0, "read");
  }

  async updateProfileAvatar(access: PlatformActor, request: { subject: ProfileSubject; commandId: string; expectedRevision: number; media: ProfileAvatarMedia | null }) {
    const { actor, subjectId } = await this.profileAvatarSubject(access, request.subject, true);
    requireId(request.commandId, "操作标识");
    if (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0) throw new PlatformStorageError("invalid", "头像修订无效。");
    const media = request.media === null ? null : profileAvatarMediaSchema.parse(request.media);
    if (media && (media.poster.mime !== "image/png" || !await this.capabilities.verifyProfileAvatar?.({ actor: access, subject: request.subject, subjectId, media }))) throw new PlatformStorageError("forbidden", "头像字节版本未经核验。");
    const hash = fingerprint({ actor, subject: request.subject, subjectId, expectedRevision: request.expectedRevision, media });
    const now = new Date().toISOString();
    return this.transaction(async q => {
      const prior = await this.replay(q, actor, request.commandId, hash);
      if (prior !== null) return profileAvatarSnapshotSchema.parse(JSON.parse(prior));
      const current = await this.profileAvatarState(q, actor.tenantId, request.subject, subjectId);
      if (current.revision !== request.expectedRevision) throw new PlatformStorageError("conflict", "头像已更新，请重新读取。");
      const revision = current.revision + 1;
      if (!Number.isSafeInteger(revision)) throw new PlatformStorageError("conflict", "头像修订超出范围。");
      const changed = current.revision === 0
        ? await q.change("INSERT INTO profile_avatar_heads(tenant_id,subject_kind,subject_id,revision) VALUES(?,?,?,?) ON CONFLICT(tenant_id,subject_kind,subject_id) DO NOTHING", [actor.tenantId, request.subject, subjectId, revision])
        : await q.change("UPDATE profile_avatar_heads SET revision=? WHERE tenant_id=? AND subject_kind=? AND subject_id=? AND revision=?", [revision, actor.tenantId, request.subject, subjectId, current.revision]);
      if (changed !== 1) throw new PlatformStorageError("conflict", "头像已更新，请重新读取。");
      const values = media ? [...[media.original, media.poster].flatMap(v => [v.storeId, v.artifactId, v.revision, v.sha256, v.byteLength, v.mime]), media.width, media.height, media.frames, media.durationMs] : Array(16).fill(null);
      await q.change("INSERT INTO profile_avatar_versions(tenant_id,subject_kind,subject_id,revision,original_store_id,original_artifact_id,original_revision,original_sha256,original_byte_length,original_mime,poster_store_id,poster_artifact_id,poster_revision,poster_sha256,poster_byte_length,poster_mime,width,height,frames,duration_ms,changed_by_principal_id,changed_by_actant_id,changed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [actor.tenantId, request.subject, subjectId, revision, ...values, actor.principalId, actor.actantId, now]);
      const result = { revision, media };
      await this.receipt(q, actor, request.commandId, hash, "profile-avatar", JSON.stringify(result), now, actor.runtimeInputId, false);
      return result;
    });
  }

  async readWebSearchSettings(access: PlatformActor) {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "网页搜索设置仅供本人查看。");
    const settings = await this.transaction(async (q) => {
      const rows = await q.all<WebSearchSettingsRow>(
        "SELECT provider,enabled,revision,CASE WHEN sealed_key IS NULL THEN 0 ELSE 1 END AS has_api_key FROM web_search_settings WHERE tenant_id=? AND principal_id=? AND provider IN (?,?,?) LIMIT 3",
        [actor.tenantId, actor.principalId, ...webSearchProviders],
      );
      return webSearchProviders.map((provider) =>
        webSearchState(provider, rows.find((row) => row.provider === provider)),
      );
    }, "read");
    await this.authorize(access);
    return settings;
  }

  async updateWebSearchSettings(
    access: PlatformActor,
    raw: unknown,
    credentials: WebSearchCredentials,
    assertActive: () => void,
  ): Promise<WebSearchSettingsState> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "网页搜索凭据和开关仅由本人管理。");
    const request = webSearchSettingsCommandSchema.parse(raw);
    const { provider, commandId, expectedRevision } = request;
    const owner = { tenantId: actor.tenantId, principalId: actor.principalId, provider };
    const identity = [owner, actor.actantId, "web-search-settings", request];
    const hash = request.action === "save-key"
      ? credentials.commandHash(owner, identity)
      : fingerprint(identity);
    return this.transaction(async (q) => {
      const previous = await this.replay(q, actor, commandId, hash);
      assertActive();
      if (previous !== null)
        return webSearchSettingsStateSchema.parse(JSON.parse(previous));
      const current = (
        await q.all<{ enabled: number; revision: number | string; sealed_key: string | null }>(
          "SELECT enabled,revision,sealed_key FROM web_search_settings WHERE tenant_id=? AND principal_id=? AND provider=?",
          [owner.tenantId, owner.principalId, provider],
        )
      )[0];
      const currentRevision = current ? safeInteger(current.revision, "网页搜索设置修订") : 0;
      if (expectedRevision !== currentRevision || !Number.isSafeInteger(currentRevision + 1))
        throw new PlatformStorageError("conflict", "网页搜索设置已变化，请重新读取。");
      let sealed = current?.sealed_key ?? null;
      let enabled = current?.enabled === 1;
      switch (request.action) {
        case "save-key":
          sealed = credentials.seal(owner, request.apiKey);
          break;
        case "remove-key":
          sealed = null;
          enabled = false;
          break;
        case "toggle":
          enabled = request.enabled;
          if (enabled) {
            if (sealed === null)
              throw new PlatformStorageError("invalid", "请先保存此来源的 API Key。");
            credentials.open(owner, sealed);
          }
          break;
      }
      // The authenticated session may have closed while this command was
      // waiting. The callback never starts a second SQL transaction.
      assertActive();
      const revision = currentRevision + 1;
      const changed = current
        ? await q.change(
            "UPDATE web_search_settings SET enabled=?,sealed_key=?,revision=? WHERE tenant_id=? AND principal_id=? AND provider=? AND revision=?",
            [Number(enabled), sealed, revision, owner.tenantId, owner.principalId, provider, currentRevision],
          )
        : await q.change(
            "INSERT INTO web_search_settings(tenant_id,principal_id,provider,enabled,sealed_key,revision) VALUES(?,?,?,?,?,?) ON CONFLICT(tenant_id,principal_id,provider) DO NOTHING",
            [owner.tenantId, owner.principalId, provider, Number(enabled), sealed, revision],
          );
      if (changed !== 1)
        throw new PlatformStorageError("conflict", "网页搜索设置已变化，请重新读取。");
      assertActive();
      const receipt = { provider, enabled, hasApiKey: sealed !== null, revision };
      await this.receipt(
        q, actor, commandId, hash, "web-search-settings", JSON.stringify(receipt),
        new Date().toISOString(), null, false,
      );
      return receipt;
    });
  }

  /** Trusted Host only. Never serialize the credential into a tool response. */
  async webSearchKeyForInvocation(
    access: PlatformActor,
    provider: WebSearchProvider,
    credentials: WebSearchCredentials,
  ) {
    const actor = await this.authorize(access);
    if (actor.kind !== "agent" || !actor.initiatingHumanActantId)
      throw new PlatformStorageError("forbidden", "网页搜索缺少已验证的发起人。");
    const owner = { tenantId: actor.tenantId, principalId: actor.principalId, provider };
    const saved = await this.transaction(async (q) => {
      await this.assertMember(q, actor, actor.scopeProjectId!, false);
      return (await q.all<{ sealed_key: string }>(
        "SELECT sealed_key FROM web_search_settings WHERE tenant_id=? AND principal_id=? AND provider=? AND enabled=1",
        [owner.tenantId, owner.principalId, provider],
      ))[0];
    }, "read");
    if (!saved) return null;
    await this.authorize(access);
    return credentials.open(owner, saved.sealed_key);
  }

  /** Prove the two required memberships without materializing the roster. */
  async allowsRuntimeProject(
    access: PlatformActor,
    projectId: string,
    agentPrincipalId: string,
  ) {
    const actor = await this.authorize(access);
    requireId(projectId, "项目标识");
    requireId(agentPrincipalId, "Agent 标识");
    if (actor.kind === "collaborator" && actor.collaborator) {
      const grant = actor.collaborator;
      return this.transaction(
        async (q) =>
          !!(await q.all(
            "SELECT 1 AS allowed FROM projects p JOIN conversations c ON c.tenant_id=p.tenant_id AND c.project_id=p.project_id WHERE p.tenant_id=? AND p.project_id=? AND p.kind='dialogue' AND p.owner_principal_id=? AND p.deleted_at IS NULL AND c.conversation_id=? AND c.archived_at IS NULL AND EXISTS (SELECT 1 FROM project_members m WHERE m.tenant_id=p.tenant_id AND m.project_id=p.project_id AND m.principal_id=?) AND EXISTS (SELECT 1 FROM project_members m WHERE m.tenant_id=p.tenant_id AND m.project_id=p.project_id AND m.principal_id=?)",
            [
              actor.tenantId,
              projectId,
              grant.ownerPrincipalId,
              grant.conversationId,
              grant.ownerPrincipalId,
              agentPrincipalId,
            ],
          ))[0],
        "read",
      );
    }
    if (actor.kind !== "human") return false;
    return this.transaction(
      async (q) =>
        !!(await q.all(
          "SELECT 1 AS allowed FROM projects p WHERE p.tenant_id=? AND p.project_id=? AND p.deleted_at IS NULL AND EXISTS (SELECT 1 FROM project_members m WHERE m.tenant_id=p.tenant_id AND m.project_id=p.project_id AND m.principal_id=?) AND EXISTS (SELECT 1 FROM project_members m WHERE m.tenant_id=p.tenant_id AND m.project_id=p.project_id AND m.principal_id=?)",
          [actor.tenantId, projectId, actor.principalId, agentPrincipalId],
        ))[0],
      "read",
    );
  }

  private async notificationState(
    q: Query,
    tenantId: string,
    principalId: string,
  ): Promise<NotificationState & { revision: number }> {
    const preference = (
      await q.all<{
        mode: NotificationState["mode"];
        revision: number | string;
      }>(
        "SELECT mode,revision FROM notification_preferences WHERE tenant_id=? AND principal_id=?",
        [tenantId, principalId],
      )
    )[0];
    if (!preference) return { mode: "all", read: [], revision: 0 };
    const read = await q.all<{ notification_id: string }>(
      "SELECT notification_id FROM notification_reads WHERE tenant_id=? AND principal_id=? ORDER BY read_order",
      [tenantId, principalId],
    );
    const state = notificationStateSchema.parse({
      mode: preference.mode,
      read: read.map((row) => row.notification_id),
    });
    return { ...state, revision: safeInteger(preference.revision, "通知修订") };
  }

  /** Idempotent personal notification command. */
  async updateNotificationState(
    access: PlatformActor,
    request: {
      commandId: string;
      expectedRevision: number;
      action: "settings" | "read";
      mode?: "all" | "off";
      ids?: string[];
      now?: string;
    },
  ) {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError(
        "forbidden",
        "资源提供方不能修改用户通知。",
      );
    requireId(request.commandId, "操作标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 0
    )
      throw new PlatformStorageError("invalid", "通知修订无效。");
    if (
      (request.action === "settings" &&
        ((request.mode !== "all" && request.mode !== "off") ||
          request.ids !== undefined)) ||
      (request.action === "read" &&
        (request.mode !== undefined ||
          !Array.isArray(request.ids) ||
          request.ids.length > 200 ||
          request.ids.some(
            (id) => !notificationIdSchema.safeParse(id).success,
          ))) ||
      (request.action !== "settings" && request.action !== "read")
    )
      throw new PlatformStorageError("invalid", "通知操作无效。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      if (actor.kind === "agent")
        await this.assertMember(q, actor, actor.scopeProjectId!);
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier !== null) return safeInteger(Number(earlier), "通知回执修订");
      let currentMode: NotificationState["mode"] = "all";
      let currentRevision = 0;
      let currentRead: string[] = [];
      if (request.action === "settings") {
        const pref = (
          await q.all<{
            mode: NotificationState["mode"];
            revision: number | string;
          }>(
            "SELECT mode,revision FROM notification_preferences WHERE tenant_id=? AND principal_id=?",
            [actor.tenantId, actor.principalId],
          )
        )[0];
        if (pref) {
          currentMode = notificationStateSchema.shape.mode.parse(pref.mode);
          currentRevision = safeInteger(pref.revision, "通知修订");
        }
      } else {
        const current = await this.notificationState(
          q,
          actor.tenantId,
          actor.principalId,
        );
        currentMode = current.mode;
        currentRevision = current.revision;
        currentRead = current.read;
      }
      if (currentRevision !== request.expectedRevision)
        throw new PlatformStorageError(
          "conflict",
          "通知状态已更新，请重新读取。",
        );
      const revision = currentRevision + 1;
      if (!Number.isSafeInteger(revision))
        throw new PlatformStorageError("conflict", "通知修订超出范围。");
      const mode = request.action === "settings" ? request.mode! : currentMode;
      const changed =
        currentRevision === 0
          ? await q.change(
              "INSERT INTO notification_preferences(tenant_id,principal_id,mode,revision,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(tenant_id,principal_id) DO NOTHING",
              [actor.tenantId, actor.principalId, mode, revision, now],
            )
          : await q.change(
              "UPDATE notification_preferences SET mode=?,revision=?,updated_at=? WHERE tenant_id=? AND principal_id=? AND revision=?",
              [
                mode,
                revision,
                now,
                actor.tenantId,
                actor.principalId,
                currentRevision,
              ],
            );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "通知状态已更新，请重新读取。",
        );
      if (request.action === "read") {
        const seen = new Set(currentRead);
        const append = [...new Set(request.ids)].filter((id) => !seen.has(id));
        if (append.length) {
          const rows = await q.all<{ maximum: number | string | null }>(
            "SELECT MAX(read_order) AS maximum FROM notification_reads WHERE tenant_id=? AND principal_id=?",
            [actor.tenantId, actor.principalId],
          );
          const start =
            rows[0]?.maximum === null
              ? 0
              : safeInteger(rows[0]!.maximum!, "通知顺序");
          if (!Number.isSafeInteger(start + append.length))
            throw new PlatformStorageError("conflict", "通知顺序超出范围。");
          const values: Scalar[] = [];
          const placeholders: string[] = [];
          for (const [index, id] of append.entries()) {
            placeholders.push("(?,?,?,?)");
            values.push(actor.tenantId, actor.principalId, id, start + index + 1);
          }
          await q.change(
            `INSERT INTO notification_reads(tenant_id,principal_id,notification_id,read_order) VALUES${placeholders.join(",")} ON CONFLICT(tenant_id,principal_id,notification_id) DO NOTHING`,
            values,
          );
        }
        const excess = currentRead.length + append.length - 2000;
        if (excess > 0)
          await q.change(
            "DELETE FROM notification_reads WHERE tenant_id=? AND principal_id=? AND notification_id IN (SELECT notification_id FROM notification_reads WHERE tenant_id=? AND principal_id=? ORDER BY read_order LIMIT ?)",
            [
              actor.tenantId,
              actor.principalId,
              actor.tenantId,
              actor.principalId,
              excess,
            ],
          );
      }
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        `notifications-${request.action}`,
        String(revision),
        now,
      );
      return revision;
    });
  }

  private async requestedTaskRun(
    q: Query,
    tenantId: string,
    eventId: string,
  ): Promise<TaskRunAdmission> {
    const row = (
      await q.all<{
        aggregate_kind: string;
        aggregate_id: string;
        aggregate_revision: number | string;
        event_kind: string;
        payload: string;
      }>(
        "SELECT aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload FROM outbox WHERE tenant_id=? AND event_id=?",
        [tenantId, eventId],
      )
    )[0];
    if (
      !row ||
      row.aggregate_kind !== "task" ||
      row.event_kind !== "task.run_requested"
    )
      throw new PlatformStorageError("not_found", "事项执行请求不存在。");
    const admission = taskRunAdmissionSchema.parse(JSON.parse(row.payload));
    if (
      admission.tenantId !== tenantId ||
      admission.eventId !== eventId ||
      admission.taskId !== row.aggregate_id ||
      admission.taskRevision !==
        safeInteger(row.aggregate_revision, "事项执行版本")
    )
      throw new Error("事项执行请求与持久事件不一致。");
    return admission;
  }

  private async preparedTaskRun(
    q: Query,
    admission: TaskRunAdmission,
  ): Promise<PreparedTaskRun | null> {
    const row = (
      await q.all<{
        aggregate_kind: string;
        aggregate_id: string;
        aggregate_revision: number | string;
        event_kind: string;
        payload: string;
      }>(
        "SELECT aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload FROM outbox WHERE tenant_id=? AND event_id=?",
        [admission.tenantId, taskPreparationEventId(admission.eventId)],
      )
    )[0];
    if (!row) return null;
    const prepared = preparedTaskRunSchema.parse(JSON.parse(row.payload));
    if (
      row.aggregate_kind !== "task" ||
      row.event_kind !== "task.run_prepared" ||
      row.aggregate_id !== admission.taskId ||
      safeInteger(row.aggregate_revision, "固定执行版本") !==
        admission.taskRevision ||
      fingerprint(prepared.admission) !==
        fingerprint(prepareTaskAdmission(admission, prepared.prerequisites))
    )
      throw new Error("固定的事项执行请求与原始准入不一致。");
    const version = await this.loadTaskVersion(
      q,
      admission.tenantId,
      admission.taskId,
      admission.taskRevision,
    );
    if (
      !version ||
      fingerprint(version.depends_on_ids) !==
        fingerprint(prepared.prerequisites.map((item) => item.taskId))
    )
      throw new Error("固定的前置引用与事项原始版本不一致。");
    return prepared;
  }

  private async taskRunAdmission(q: Query, tenantId: string, eventId: string) {
    const admission = await this.requestedTaskRun(q, tenantId, eventId);
    return (await this.preparedTaskRun(q, admission))?.admission ?? admission;
  }

  private async taskRunAdmissionsBatch(
    q: Query,
    tenantId: string,
    eventIds: string[],
  ): Promise<TaskRunAdmission[]> {
    if (!eventIds.length) return [];
    const uniqueEventIds = [...new Set(eventIds)];
    const requestedById = new Map<string, TaskRunAdmission>();
    for (let i = 0; i < uniqueEventIds.length; i += 200) {
      const slice = uniqueEventIds.slice(i, i + 200);
      const rows = await q.all<{
        event_id: string;
        aggregate_kind: string;
        aggregate_id: string;
        aggregate_revision: number | string;
        event_kind: string;
        payload: string;
      }>(
        `SELECT event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload FROM outbox WHERE tenant_id=? AND event_id IN (${slice.map(() => "?").join(",")})`,
        [tenantId, ...slice],
      );
      for (const row of rows) {
        if (
          row.aggregate_kind !== "task" ||
          row.event_kind !== "task.run_requested"
        )
          throw new PlatformStorageError("not_found", "事项执行请求不存在。");
        const admission = taskRunAdmissionSchema.parse(JSON.parse(row.payload));
        if (
          admission.tenantId !== tenantId ||
          admission.eventId !== row.event_id ||
          admission.taskId !== row.aggregate_id ||
          admission.taskRevision !==
            safeInteger(row.aggregate_revision, "事项执行版本")
        )
          throw new Error("事项执行请求与持久事件不一致。");
        requestedById.set(row.event_id, admission);
      }
    }
    if (requestedById.size !== uniqueEventIds.length)
      throw new PlatformStorageError("not_found", "事项执行请求不存在。");
    const prepRowsById = new Map<
      string,
      {
        event_id: string;
        aggregate_kind: string;
        aggregate_id: string;
        aggregate_revision: number | string;
        event_kind: string;
        payload: string;
      }
    >();
    const prepIds = uniqueEventIds.map((eventId) => taskPreparationEventId(eventId));
    for (let i = 0; i < prepIds.length; i += 200) {
      const slice = prepIds.slice(i, i + 200);
      const rows = await q.all<{
        event_id: string;
        aggregate_kind: string;
        aggregate_id: string;
        aggregate_revision: number | string;
        event_kind: string;
        payload: string;
      }>(
        `SELECT event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload FROM outbox WHERE tenant_id=? AND event_id IN (${slice.map(() => "?").join(",")})`,
        [tenantId, ...slice],
      );
      for (const row of rows) prepRowsById.set(row.event_id, row);
    }
    const preparedList: Array<{
      eventId: string;
      admission: TaskRunAdmission;
      prepared: PreparedTaskRun;
    }> = [];
    for (const eventId of uniqueEventIds) {
      const admission = requestedById.get(eventId)!;
      const row = prepRowsById.get(taskPreparationEventId(eventId));
      if (!row) continue;
      const prepared = preparedTaskRunSchema.parse(JSON.parse(row.payload));
      if (
        row.aggregate_kind !== "task" ||
        row.event_kind !== "task.run_prepared" ||
        row.aggregate_id !== admission.taskId ||
        safeInteger(row.aggregate_revision, "固定执行版本") !==
          admission.taskRevision ||
        fingerprint(prepared.admission) !==
          fingerprint(prepareTaskAdmission(admission, prepared.prerequisites))
      )
        throw new Error("固定的事项执行请求与原始准入不一致。");
      preparedList.push({ eventId, admission, prepared });
    }
    const preparedByEvent = new Map<string, PreparedTaskRun>();
    if (preparedList.length) {
      const pairKey = (taskId: string, revision: number) =>
        `${taskId}\u0000${revision}`;
      const depByPair = new Map<string, string[]>();
      const seenPairs = new Map<string, { taskId: string; revision: number }>();
      for (const item of preparedList) {
        const k = pairKey(item.admission.taskId, item.admission.taskRevision);
        if (!seenPairs.has(k))
          seenPairs.set(k, {
            taskId: item.admission.taskId,
            revision: item.admission.taskRevision,
          });
      }
      const pairs = [...seenPairs.values()];
      for (let i = 0; i < pairs.length; i += 200) {
        const slice = pairs.slice(i, i + 200);
        const selected = `WITH selected(task_id,revision) AS (VALUES ${slice.map(() => "(?,CAST(? AS BIGINT))").join(",")})`;
        const params: Scalar[] = slice.flatMap((p) => [p.taskId, p.revision]);
        const vRows = await q.all<{ task_id: string; revision: number | string }>(
          `${selected} SELECT v.task_id,v.revision FROM selected s JOIN task_versions v ON v.tenant_id=? AND v.task_id=s.task_id AND v.revision=s.revision`,
          [...params, tenantId],
        );
        const found = new Set(
          vRows.map((v) => pairKey(v.task_id, safeInteger(v.revision, "事项修订"))),
        );
        for (const p of slice) {
          if (!found.has(pairKey(p.taskId, p.revision)))
            throw new Error("固定的前置引用与事项原始版本不一致。");
          depByPair.set(pairKey(p.taskId, p.revision), []);
        }
        const refRows = await q.all<{
          task_id: string;
          revision: number | string;
          ref_id: string;
        }>(
          `${selected} SELECT r.task_id,r.revision,r.ref_id FROM selected s JOIN task_version_refs r ON r.tenant_id=? AND r.task_id=s.task_id AND r.revision=s.revision AND r.ref_kind='dependency' ORDER BY r.task_id,r.revision,r.ordinal`,
          [...params, tenantId],
        );
        for (const ref of refRows) {
          depByPair
            .get(pairKey(ref.task_id, safeInteger(ref.revision, "事项修订")))!
            .push(ref.ref_id);
        }
      }
      for (const item of preparedList) {
        const deps = depByPair.get(
          pairKey(item.admission.taskId, item.admission.taskRevision),
        );
        if (
          !deps ||
          fingerprint(deps) !==
            fingerprint(item.prepared.prerequisites.map((p) => p.taskId))
        )
          throw new Error("固定的前置引用与事项原始版本不一致。");
        preparedByEvent.set(item.eventId, item.prepared);
      }
    }
    return eventIds.map(
      (eventId) =>
        preparedByEvent.get(eventId)?.admission ?? requestedById.get(eventId)!,
    );
  }

  /** The declared graph comes from the admitted immutable version. Reads
   * select at most 100 current dependencies, not a workspace or response log. */
  private async loadTaskPrerequisites(
    q: Query,
    admission: TaskRunAdmission,
  ): Promise<TaskRunPrerequisite[]> {
    const version = await this.loadTaskVersion(
      q,
      admission.tenantId,
      admission.taskId,
      admission.taskRevision,
    );
    if (!version || version.project_id !== admission.projectId)
      throw new Error("事项执行的原始版本不存在或归属不一致。");
    const ids = version.depends_on_ids;
    if (!ids.length) return [];
    if (ids.length > 100) throw new Error("事项执行依赖超过上限。");
    const rows = await q.all<{
      task_id: string;
      project_id: string;
      title: string;
      revision: number | string;
      assignee_id: string | null;
      execution: TaskRunPrerequisite["execution"];
      response_id: string | null;
      response_revision: number | string | null;
      runtime_session_id: string | null;
      runtime_schedule_id: string | null;
      runtime_thread_id: string | null;
    }>(
      `SELECT t.task_id,t.project_id,t.title,t.revision,t.assignee_id,t.execution,r.response_id,r.task_revision AS response_revision,l.runtime_session_id,l.runtime_schedule_id,l.runtime_thread_id
       FROM tasks t JOIN task_versions v ON v.tenant_id=t.tenant_id AND v.task_id=t.task_id AND v.revision=t.revision
       LEFT JOIN task_responses r ON r.tenant_id=t.tenant_id AND r.task_id=t.task_id AND r.response_id=(
         SELECT candidate.response_id FROM task_responses candidate JOIN task_versions source ON source.tenant_id=candidate.tenant_id AND source.task_id=candidate.task_id AND source.revision=candidate.task_revision
         WHERE candidate.tenant_id=t.tenant_id AND candidate.task_id=t.task_id AND candidate.kind='result' AND candidate.author_actant_id=t.assignee_id AND t.execution='completed' AND source.description=t.description
           AND NOT EXISTS(SELECT 1 FROM task_versions changed WHERE changed.tenant_id=t.tenant_id AND changed.task_id=t.task_id AND changed.revision>candidate.task_revision AND changed.revision<=t.revision AND (changed.execution<>'completed' OR changed.assignee_id<>t.assignee_id OR changed.description<>source.description))
         ORDER BY candidate.created_at DESC,candidate.response_id DESC LIMIT 1)
       LEFT JOIN task_run_links l ON l.tenant_id=t.tenant_id AND l.task_id=t.task_id AND l.run_number=v.run_requested
       WHERE t.tenant_id=? AND t.deleted_at IS NULL AND t.task_id IN (${ids.map(() => "?").join(",")}) ORDER BY t.task_id`,
      [admission.tenantId, ...ids],
    );
    if (
      rows.length !== ids.length ||
      rows.some((row) => row.project_id !== admission.projectId)
    )
      throw new PlatformStorageError(
        "conflict",
        "前置事项已删除或移出原项目，未投递执行。",
      );
    const identities = new Map<
      string,
      Awaited<ReturnType<PlatformAuthorityVerifier["resolveActant"]>>
    >();
    for (const assigneeId of new Set(rows.map((row) => row.assignee_id))) {
      if (assigneeId === null)
        throw new PlatformStorageError("conflict", "前置事项尚未指派，不能执行。");
      identities.set(
        assigneeId,
        await this.capabilities.resolveActant({
          tenantId: admission.tenantId,
          actantId: assigneeId,
        }),
      );
    }
    const selected = new Map(rows.map((row) => [row.task_id, row]));
    return ids.map((id) => {
      const row = selected.get(id)!;
      if (row.assignee_id === null)
        throw new PlatformStorageError("conflict", "前置事项尚未指派，不能执行。");
      const identity = identities.get(row.assignee_id);
      if (!identity)
        throw new PlatformStorageError(
          "forbidden",
          "前置事项的负责人身份已失效。",
        );
      return {
        taskId: id,
        taskRevision: safeInteger(row.revision, "前置事项修订"),
        title: row.title,
        assigneeId: row.assignee_id,
        kind: identity.kind,
        execution: row.execution,
        response:
          identity.kind === "human" && row.response_id
            ? {
                responseId: row.response_id,
                taskRevision: safeInteger(
                  row.response_revision!,
                  "前置答复版本",
                ),
              }
            : null,
        runtime:
          identity.kind === "agent" && row.runtime_thread_id
            ? {
                sessionId: row.runtime_session_id!,
                scheduleId: row.runtime_schedule_id!,
                threadId: row.runtime_thread_id,
              }
            : null,
      };
    });
  }

  private async assertTaskRunPreparer(
    q: Query,
    actor: ResolvedActor,
    admission: TaskRunAdmission,
    forWrite = false,
  ) {
    if (
      actor.kind !== "human" ||
      actor.principalId !== admission.principalId ||
      actor.actantId !== admission.humanActantId
    )
      throw new PlatformStorageError(
        "forbidden",
        "执行准备必须使用原始 Human 身份。",
      );
    await this.assertMember(q, actor, admission.projectId, forWrite);
    if (!forWrite)
      await this.assertProjectNotRetiring(q, actor, admission.projectId);
  }

  /** Compile exactly once before POST. External Runtime reads never hold a
   * database write lock; a fresh authorization and dependency fingerprint are
   * checked in the commit transaction. Normal waiting is not a retry error. */
  async prepareTaskRun(
    access: PlatformActor,
    eventId: string,
    inspect: (
      runtime: TaskRunLink["runtime"],
    ) => Promise<PriorRuntimeObservation>,
  ): Promise<TaskRunAdmission | null> {
    const actor = await this.authorize(access);
    requireId(eventId, "执行事件标识");
    const selected = await this.transaction(async (q) => {
      const admission = await this.requestedTaskRun(q, actor.tenantId, eventId);
      await this.assertTaskRunPreparer(q, actor, admission);
      const prepared = await this.preparedTaskRun(q, admission);
      const withdrawn = await q.all(
        "SELECT 1 FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='task.run_withdrawn'",
        [actor.tenantId, `task_stop_${eventId.slice("task_run_".length)}`],
      );
      return {
        admission,
        prepared,
        withdrawn: !!withdrawn.length,
        prerequisites:
          prepared?.prerequisites ??
          (withdrawn.length
            ? []
            : await this.loadTaskPrerequisites(q, admission)),
      };
    }, "read");
    if (selected.withdrawn) return null;
    if (selected.prepared) return selected.prepared.admission;
    if (
      selected.prerequisites.some(
        (item) =>
          item.execution === "cancelled" ||
          (item.kind === "human" ? !item.response : !item.runtime),
      )
    )
      return null;
    let cursor = 0;
    let ready = true;
    const agentDependencies = selected.prerequisites.filter(
      (item) => item.kind === "agent",
    );
    await Promise.all(
      Array.from(
        { length: Math.min(4, agentDependencies.length) },
        async () => {
          while (cursor < agentDependencies.length) {
            const item = agentDependencies[cursor++]!;
            const status = await inspect(item.runtime!);
            if (
              status.source !== "runtime" ||
              fingerprint(status.runtime) !== fingerprint(item.runtime)
            )
              throw new PlatformStorageError(
                "conflict",
                "前置执行的 Runtime 引用不一致。",
              );
            if (
              status.schedule.status === "cancelled" ||
              ["failed", "cancelled"].includes(status.thread.lifecycle)
            )
              ready = false;
          }
        },
      ),
    );
    if (!ready) return null;
    const currentActor = await this.authorize(access);
    return this.transaction(async (q) => {
      const admission = await this.requestedTaskRun(
        q,
        currentActor.tenantId,
        eventId,
      );
      await this.assertTaskRunPreparer(q, currentActor, admission, true);
      const task = (
        await q.all<{ project_id: string; revision: number | string }>(
          `SELECT project_id,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [currentActor.tenantId, admission.taskId],
        )
      )[0];
      if (!task || task.project_id !== admission.projectId)
        throw new PlatformStorageError("conflict", "事项所属项目已变化。");
      const earlier = await this.preparedTaskRun(q, admission);
      if (earlier) return earlier.admission;
      const stop = await q.all(
        "SELECT 1 AS withdrawn FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='task.run_withdrawn'",
        [
          currentActor.tenantId,
          `task_stop_${eventId.slice("task_run_".length)}`,
        ],
      );
      if (stop.length) return null;
      const latest = await this.loadTaskVersion(
        q,
        currentActor.tenantId,
        admission.taskId,
        safeInteger(task.revision, "事项修订"),
      );
      if (!latest || latest.run_requested !== admission.runNumber) return null;
      // A share lock prevents a concurrent dependency edit between the CAS
      // check and the compiled event commit, without blocking Runtime reads.
      if (this.backend.kind === "postgres" && selected.prerequisites.length)
        await q.all(
          `SELECT task_id FROM tasks WHERE tenant_id=? AND task_id IN (${selected.prerequisites.map(() => "?").join(",")}) ORDER BY task_id FOR SHARE`,
          [
            currentActor.tenantId,
            ...selected.prerequisites.map((item) => item.taskId),
          ],
        );
      const prerequisites = await this.loadTaskPrerequisites(q, admission);
      if (fingerprint(prerequisites) !== fingerprint(selected.prerequisites))
        return null;
      const prepared = preparedTaskRunSchema.parse({
        admission: prepareTaskAdmission(admission, prerequisites),
        prerequisites,
      });
      await q.change(
        "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'task',?,?,'task.run_prepared',?,?)",
        [
          currentActor.tenantId,
          taskPreparationEventId(eventId),
          admission.taskId,
          admission.taskRevision,
          JSON.stringify(prepared),
          new Date().toISOString(),
        ],
      );
      return prepared.admission;
    });
  }

  /** Authorized presentation and retry lookup; frozen references win after
   * preparation, so a later dependency rerun cannot retarget an old Schedule. */
  async taskRunPrerequisites(
    access: PlatformActor,
    taskId: string,
    runNumber: number,
  ) {
    const actor = await this.authorize(access);
    requireId(taskId, "事项标识");
    if (!Number.isSafeInteger(runNumber) || runNumber < 1)
      throw new PlatformStorageError("invalid", "执行序号无效。");
    return this.transaction(
      (q) => this.taskRunPrerequisitesQuery(q, actor, taskId, runNumber, true),
      "read",
    );
  }

  private async taskRunPrerequisitesQuery(
    q: Query,
    actor: ResolvedActor,
    taskId: string,
    runNumber: number,
    verifyTaskProject: boolean,
  ) {
    const eventId = `task_run_${fingerprint([actor.tenantId, taskId, runNumber]).slice(0, 40)}`;
    const admission = await this.requestedTaskRun(q, actor.tenantId, eventId);
    if (verifyTaskProject) {
      await this.assertProjectReader(q, actor, admission.projectId);
      const task = (
        await q.all<{ project_id: string }>(
          "SELECT project_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, taskId],
        )
      )[0];
      if (!task || task.project_id !== admission.projectId)
        throw new PlatformStorageError("conflict", "事项所属项目已变化。");
    }
    const prepared = await this.preparedTaskRun(q, admission);
    const withdrawn = await q.all(
      "SELECT 1 AS withdrawn FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='task.run_withdrawn'",
      [actor.tenantId, `task_stop_${eventId.slice("task_run_".length)}`],
    );
    return {
      admission: prepared?.admission ?? admission,
      prepared: !!prepared,
      withdrawn: !!withdrawn.length,
      prerequisites:
        prepared?.prerequisites ??
        (withdrawn.length
          ? []
          : await this.loadTaskPrerequisites(q, admission)),
    };
  }

  private async assertPriorTaskRunSettledInTransaction(
    q: Query,
    tenantId: string,
    taskId: string,
    previousRunRequested: number,
    priorRuntime?: PriorRuntimeObservation,
  ) {
    if (previousRunRequested === 0) {
      if (priorRuntime)
        throw new PlatformStorageError("invalid", "该事项没有上一轮执行。");
      return;
    }
    const withdrawn = await q.all(
      "SELECT 1 AS withdrawn FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='task.run_withdrawn'",
      [
        tenantId,
        `task_stop_${fingerprint([tenantId, taskId, previousRunRequested]).slice(0, 40)}`,
      ],
    );
    const prior = (
      await q.all<{
        runtime_session_id: string;
        runtime_schedule_id: string;
        runtime_thread_id: string;
        request_interval_seconds: number | string | null;
        bridge_source_stopped: number | string;
        bridge_stop_requested: number | string;
      }>(
        "SELECT runtime_session_id,runtime_schedule_id,runtime_thread_id,request_interval_seconds,bridge_source_stopped,bridge_stop_requested FROM task_run_links WHERE tenant_id=? AND task_id=? AND run_number=?",
        [tenantId, taskId, previousRunRequested],
      )
    )[0];
    const observed = priorRuntime;
    const sourceWatchOpen = prior
      ? await this.taskRunSourceWatchOpen(
          q,
          tenantId,
          taskId,
          previousRunRequested,
          Number(prior.bridge_source_stopped) === 1,
        )
      : false;
    if (
      !withdrawn.length &&
      (!prior ||
        sourceWatchOpen ||
        observed?.source !== "runtime" ||
        prior.runtime_session_id !== observed.runtime.sessionId ||
        prior.runtime_schedule_id !== observed.runtime.scheduleId ||
        prior.runtime_thread_id !== observed.runtime.threadId ||
        Number(prior.bridge_stop_requested) === 1 ||
        (!["completed", "cancelled"].includes(observed.schedule.status) &&
          !(
            observed.schedule.status === "dispatched" &&
            prior.request_interval_seconds === null &&
            observed.schedule.intervalSeconds === null
          )) ||
        !["completed", "failed", "cancelled"].includes(
          observed.thread.lifecycle,
        ))
    )
      throw new PlatformStorageError(
        "conflict",
        "上一轮执行尚未由 Runtime 确认结束。",
      );
  }

  /** Shared atomic task-run admission writer used by requestTaskRun,
   * decline_redirect, and review request_changes while holding the task lock. */
  private async admitTaskRunInTransaction(
    q: Query,
    actor: ResolvedActor,
    params: {
      taskId: string;
      projectId: string;
      expectedRevision: number;
      previous: TaskVersionRow;
      humanActantId: string;
      sessionId: string;
      intent: string;
      modelAlias: string | null;
      reasoningEffort: string | null;
      notBefore: string;
      intervalSeconds: number | null;
      watchSourceSignature: string;
      now: string;
      assigneeId?: string;
      snoozeUntil?: string | null;
      expectedAssigneeId?: string;
    },
  ): Promise<TaskRunAdmission> {
    const historicalRun = (
      await q.all<{ run_number: number | string | null }>(
        "SELECT MAX(run_requested) AS run_number FROM task_versions WHERE tenant_id=? AND task_id=?",
        [actor.tenantId, params.taskId],
      )
    )[0]?.run_number;
    const runNumber =
      Math.max(
        params.previous.run_requested,
        historicalRun === null || historicalRun === undefined
          ? 0
          : safeInteger(historicalRun, "历史执行序号"),
      ) + 1;
    const taskRevision = params.expectedRevision + 1;
    const runKey = fingerprint([
      actor.tenantId,
      params.taskId,
      runNumber,
    ]).slice(0, 40);
    const eventId = `task_run_${runKey}`;
    const scheduleId = `task_${runKey}`;
    const admission = taskRunAdmissionSchema.parse({
      eventId,
      tenantId: actor.tenantId,
      taskId: params.taskId,
      projectId: params.projectId,
      runNumber,
      taskRevision,
      principalId: actor.principalId,
      humanActantId: params.humanActantId,
      sourceInputId: actor.runtimeInputId,
      sessionId: params.sessionId,
      request: {
        id: scheduleId,
        intent: params.intent,
        model_alias: params.modelAlias ?? null,
        reasoning_effort: params.reasoningEffort ?? null,
        not_before: params.notBefore,
        interval_seconds: params.intervalSeconds ?? null,
        dependency_thread_ids: [],
      },
      sourceSignature: params.watchSourceSignature,
      watchSourceIds: params.previous.watch_source_ids,
    });
    if (
      new Set(admission.request.dependency_thread_ids).size !==
      admission.request.dependency_thread_ids.length
    )
      throw new PlatformStorageError(
        "invalid",
        "执行依赖或关注来源基线无效。",
      );
    const nextAssigneeId = params.assigneeId ?? params.previous.assignee_id;
    if (nextAssigneeId === null)
      throw new PlatformStorageError("conflict", "未指派的事项不能执行。");
    const nextSnoozeUntil =
      params.snoozeUntil === undefined
        ? params.previous.snooze_until
        : params.snoozeUntil;
    const assigneeClause = params.expectedAssigneeId
      ? " AND assignee_id=?"
      : "";
    const changed = await q.change(
      `UPDATE tasks SET assignee_id=?,assignment='accepted',execution='waiting',delivery='none',snooze_until=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND task_id=? AND revision=? AND project_id=?${assigneeClause}`,
      [
        nextAssigneeId,
        nextSnoozeUntil,
        params.now,
        actor.tenantId,
        params.taskId,
        params.expectedRevision,
        params.projectId,
        ...(params.expectedAssigneeId ? [params.expectedAssigneeId] : []),
      ],
    );
    if (changed !== 1)
      throw new PlatformStorageError("conflict", "事项已变化，请重新读取。");
    await this.insertTaskVersion(q, actor.tenantId, {
      ...params.previous,
      assignee_id: nextAssigneeId,
      revision: taskRevision,
      assignment: "accepted",
      execution: "waiting",
      delivery: "none",
      snooze_until: nextSnoozeUntil,
      run_requested: runNumber,
      model_id: admission.request.model_alias,
      reasoning_effort: admission.request.reasoning_effort,
      not_before: admission.request.not_before,
      every_seconds: admission.request.interval_seconds,
      author_principal_id: actor.principalId,
      author_actant_id: actor.actantId,
      created_at: params.now,
    });
    await q.change(
      "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'task',?,?,'task.run_requested',?,?)",
      [
        actor.tenantId,
        eventId,
        params.taskId,
        taskRevision,
        JSON.stringify(admission),
        params.now,
      ],
    );
    if (!params.previous.depends_on_ids.length)
      await q.change(
        "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'task',?,?,'task.run_prepared',?,?)",
        [
          actor.tenantId,
          taskPreparationEventId(eventId),
          params.taskId,
          taskRevision,
          JSON.stringify({ admission, prerequisites: [] }),
          params.now,
        ],
      );
    return admission;
  }

  /** A new Runtime Schedule cannot be POSTed before this transaction commits.
   * The outbox event is the durable admission, including the exact request to
   * retry after a lost acknowledgement. The trusted Host supplies a Session
   * already resolved for this Human and project; Clients never call this
   * store method with a model-selected Session. */
  async requestTaskRun(
    access: PlatformActor,
    request: {
      commandId: string;
      taskId: string;
      expectedRevision: number;
      sessionId: string;
      intent: string;
      modelAlias?: string | null;
      reasoningEffort?: string | null;
      notBefore: string;
      intervalSeconds?: number | null;
      now?: string;
    },
    priorRuntime?: PriorRuntimeObservation,
    readWatchSource?: TaskWatchSourceReader,
  ): Promise<TaskRunAdmission> {
    const actor = await this.authorize(access);
    if (actor.kind === "collaborator" || actor.collaborator)
      throw new PlatformStorageError(
        "forbidden",
        "外部协作者不能触发或调度 Agent 后台运行。",
      );
    requireId(request.commandId, "操作标识");
    requireId(request.taskId, "事项标识");
    const humanActantId =
      actor.kind === "human" ? actor.actantId : actor.initiatingHumanActantId;
    if (!humanActantId)
      throw new PlatformStorageError(
        "forbidden",
        "执行请求缺少原始 Human 身份。",
      );
    requireId(humanActantId, "原始 Human 标识");
    const human = await this.capabilities.resolveActant({
      tenantId: actor.tenantId,
      actantId: humanActantId,
    });
    if (human?.kind !== "human" || human.principalId !== actor.principalId)
      throw new PlatformStorageError(
        "forbidden",
        "执行请求的原始 Human 身份已变化。",
      );
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1
    )
      throw new PlatformStorageError("invalid", "事项修订无效。");
    // Resolve receipts before app I/O. A retry must keep the original baseline,
    // even if the watched app acquired a newer version after the first commit.
    const { earlier, sources } = await this.transaction(async (q) => {
      const result = await this.replay(q, actor, request.commandId, hash);
      if (result) {
        const admission = await this.taskRunAdmission(
          q,
          actor.tenantId,
          result,
        );
        await this.assertProjectReader(q, actor, admission.projectId);
        return { earlier: admission, sources: [] };
      }
      const current = (
        await q.all<{ revision: number | string }>(
          "SELECT revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, request.taskId],
        )
      )[0];
      if (!current) throw new PlatformStorageError("not_found", "事项不存在。");
      if (
        safeInteger(current.revision, "事项修订") !== request.expectedRevision
      )
        throw new PlatformStorageError("conflict", "事项已变化，请重新读取。");
      const task = await this.loadTaskVersion(
        q,
        actor.tenantId,
        request.taskId,
        request.expectedRevision,
      );
      if (!task)
        throw new PlatformStorageError("not_found", "事项版本不存在。");
      if (!task.project_id)
        throw new PlatformStorageError("invalid", "事项没有有效项目。");
      await this.assertProjectReader(q, actor, task.project_id);
      return {
        earlier: null,
        sources: await this.taskWatchSources(
          q,
          actor,
          task.project_id,
          task.watch_source_ids,
        ),
      };
    }, "read");
    if (earlier) return earlier;
    const versions: Array<TaskWatchSource & { versionRef: string }> = [];
    for (const source of sources) {
      const versionRef =
        source.kind === "task"
          ? String(source.revision)
          : readWatchSource
            ? await readWatchSource(access, source)
            : null;
      if (!versionRef || versionRef.length > 200)
        throw new PlatformStorageError(
          "invalid",
          "关注来源的应用精确版本尚不可读取。",
        );
      versions.push({ ...source, versionRef });
    }
    // App reads can await another process. Revoke/identity changes during that
    // await must invalidate admission as well as the source read itself.
    const currentActor = await this.authorize(access);
    if (fingerprint(currentActor) !== fingerprint(actor))
      throw new PlatformStorageError(
        "forbidden",
        "读取期间执行请求的身份已变化。",
      );
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return this.taskRunAdmission(q, actor.tenantId, earlier);
      const scope = (
        await q.all<{ project_id: string }>(
          "SELECT project_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, request.taskId],
        )
      )[0];
      if (!scope) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertMember(q, actor, scope.project_id);
      const current = (
        await q.all<{
          project_id: string;
          assignee_id: string | null;
          execution: string;
          revision: number | string;
        }>(
          `SELECT project_id,assignee_id,execution,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, request.taskId],
        )
      )[0];
      if (!current) throw new PlatformStorageError("not_found", "事项不存在。");
      if (current.project_id !== scope.project_id)
        throw new PlatformStorageError("conflict", "事项所属项目已变化。");
      // A concurrent retry can arrive before the first transaction commits.
      // Read its durable receipt again after serializing on this task row.
      const committed = await this.replay(q, actor, request.commandId, hash);
      if (committed) return this.taskRunAdmission(q, actor.tenantId, committed);
      if (
        safeInteger(current.revision, "事项修订") !== request.expectedRevision
      )
        throw new PlatformStorageError("conflict", "事项已变化，请重新读取。");
      if (current.assignee_id === null)
        throw new PlatformStorageError("conflict", "请先指派负责人再启动执行。");
      const assignee = await this.capabilities.resolveActant({
        tenantId: actor.tenantId,
        actantId: current.assignee_id,
      });
      if (!assignee || assignee.kind !== "agent")
        throw new PlatformStorageError(
          "invalid",
          "只有 Agent 事项可以请求 Runtime 执行。",
        );
      const assignedMember = await q.all(
        "SELECT 1 AS allowed FROM project_members WHERE tenant_id=? AND project_id=? AND principal_id=?",
        [actor.tenantId, current.project_id, assignee.principalId],
      );
      if (!assignedMember.length)
        throw new PlatformStorageError("forbidden", "负责人已不在这个项目中。");
      const previous = await this.loadTaskVersion(
        q,
        actor.tenantId,
        request.taskId,
        request.expectedRevision,
      );
      if (!previous) throw new Error("事项当前版本缺失，拒绝请求执行。");
      const currentSources = await this.taskWatchSources(
        q,
        actor,
        current.project_id,
        previous.watch_source_ids,
        true,
      );
      if (JSON.stringify(currentSources) !== JSON.stringify(sources))
        throw new PlatformStorageError(
          "conflict",
          "读取期间关注来源的身份、权限或目录版本已变化。",
        );
      if (previous.run_requested === 0) {
        if (["active", "waiting"].includes(current.execution))
          throw new PlatformStorageError("conflict", "事项已有执行在途。");
        if (priorRuntime)
          throw new PlatformStorageError("invalid", "该事项没有上一轮执行。");
      } else {
        await this.assertPriorTaskRunSettledInTransaction(
          q,
          actor.tenantId,
          request.taskId,
          previous.run_requested,
          priorRuntime,
        );
      }
      const admission = await this.admitTaskRunInTransaction(q, actor, {
        taskId: request.taskId,
        projectId: current.project_id,
        expectedRevision: request.expectedRevision,
        previous,
        humanActantId,
        sessionId: request.sessionId,
        intent: request.intent,
        modelAlias: request.modelAlias ?? null,
        reasoningEffort: request.reasoningEffort ?? null,
        notBefore: request.notBefore ?? previous.not_before ?? now,
        intervalSeconds: request.intervalSeconds ?? null,
        watchSourceSignature: JSON.stringify(versions),
        now,
      });
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "request-task-run",
        admission.eventId,
        now,
      );
      return admission;
    });
  }

  /** Host-only drain source. Undelivered admissions block project retirement;
   * retrying an event must reuse its Schedule ID and immutable request. */
  async pendingTaskRuns(
    tenantId: string,
    limit = 50,
    afterEventId?: string,
  ): Promise<TaskRunAdmission[]> {
    requireId(tenantId, "租户标识");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new PlatformStorageError("invalid", "执行请求分页大小无效。");
    if (afterEventId !== undefined) requireId(afterEventId, "执行请求游标");
    return this.transaction(async (q) => {
      const cursor = afterEventId
        ? (
            await q.all<{ created_at: string }>(
              "SELECT created_at FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='task.run_requested'",
              [tenantId, afterEventId],
            )
          )[0]
        : undefined;
      if (afterEventId && !cursor)
        throw new PlatformStorageError("invalid", "执行请求游标不存在。");
      const rows = await q.all<{ event_id: string }>(
        `SELECT event_id FROM outbox WHERE tenant_id=? AND event_kind='task.run_requested' AND delivered_at IS NULL${cursor ? " AND (created_at>? OR (created_at=? AND event_id>?))" : ""} ORDER BY created_at,event_id LIMIT ?`,
        cursor
          ? [
              tenantId,
              cursor.created_at,
              cursor.created_at,
              afterEventId!,
              limit,
            ]
          : [tenantId, limit],
      );
      return this.taskRunAdmissionsBatch(
        q,
        tenantId,
        rows.map((row) => row.event_id),
      );
    }, "read");
  }

  async pendingTaskFeedbackWakeups(
    tenantId: string,
    limit = 50,
    afterEventId?: string,
  ): Promise<TaskRunAdmission[]> {
    requireId(tenantId, "租户标识");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new PlatformStorageError("invalid", "唤醒队列分页大小无效。");
    if (afterEventId !== undefined) requireId(afterEventId, "唤醒队列游标");
    return this.transaction(async (q) => {
      const cursor = afterEventId
        ? (
            await q.all<{ created_at: string }>(
              "SELECT created_at FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='task.feedback_wakeup'",
              [tenantId, afterEventId],
            )
          )[0]
        : undefined;
      if (afterEventId && !cursor)
        throw new PlatformStorageError("invalid", "唤醒队列游标不存在。");
      const rows = await q.all<{ payload: string }>(
        `SELECT payload FROM outbox WHERE tenant_id=? AND event_kind='task.feedback_wakeup' AND delivered_at IS NULL${cursor ? " AND (created_at>? OR (created_at=? AND event_id>?))" : ""} ORDER BY created_at,event_id LIMIT ?`,
        cursor
          ? [
              tenantId,
              cursor.created_at,
              cursor.created_at,
              afterEventId!,
              limit,
            ]
          : [tenantId, limit],
      );
      return rows.map((row) =>
        taskRunAdmissionSchema.parse(JSON.parse(row.payload)),
      );
    }, "read");
  }

  async confirmTaskFeedbackWakeup(
    tenantId: string,
    eventId: string,
    now = new Date().toISOString(),
  ): Promise<void> {
    requireId(tenantId, "租户标识");
    requireId(eventId, "唤醒事件标识");
    await this.transaction(async (q) => {
      await q.change(
        "UPDATE outbox SET delivered_at=? WHERE tenant_id=? AND event_id=? AND event_kind='task.feedback_wakeup' AND delivered_at IS NULL",
        [now, tenantId, eventId],
      );
    });
  }

  /** Host-only lookup for a Runtime-verified Schedule root. This also works
   * while the Schedule POST is in flight: the admission was committed first,
   * and no scan or second provenance table is needed. It grants no authority
   * by itself; the caller must verify the exact Runtime Thread lineage and
   * current Human/project identity before issuing an Agent credential. */
  async taskRunAdmissionForRuntime(
    tenantId: string,
    sessionId: string,
    scheduleId: string,
  ): Promise<TaskRunAdmission> {
    requireId(tenantId, "租户标识");
    requireId(sessionId, "Runtime 会话标识");
    if (!/^task_[a-f0-9]{40}$/.test(scheduleId))
      throw new PlatformStorageError("not_found", "事项执行请求不存在。");
    const eventId = `task_run_${scheduleId.slice(5)}`;
    return this.transaction(async (q) => {
      const wakeupRow = (
        await q.all<{
          aggregate_kind: string;
          aggregate_id: string;
          aggregate_revision: number | string;
          event_kind: string;
          payload: string;
        }>(
          "SELECT aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='task.feedback_wakeup'",
          [tenantId, eventId],
        )
      )[0];
      if (wakeupRow) {
        const admission = taskRunAdmissionSchema.parse(
          JSON.parse(wakeupRow.payload),
        );
        if (
          wakeupRow.aggregate_kind !== "task" ||
          admission.tenantId !== tenantId ||
          admission.eventId !== eventId ||
          admission.taskId !== wakeupRow.aggregate_id ||
          admission.taskRevision !==
            safeInteger(wakeupRow.aggregate_revision, "事项唤醒版本") ||
          admission.sessionId !== sessionId ||
          admission.request.id !== scheduleId
        )
          throw new PlatformStorageError("not_found", "事项执行请求不存在。");
        return admission;
      }
      const admission = await this.taskRunAdmission(q, tenantId, eventId);
      if (
        !(await this.preparedTaskRun(
          q,
          await this.requestedTaskRun(q, tenantId, eventId),
        ))
      )
        throw new PlatformStorageError(
          "conflict",
          "执行依赖尚未固定，不能证明 Runtime 来源。",
        );
      if (
        admission.sessionId !== sessionId ||
        admission.request.id !== scheduleId
      )
        throw new PlatformStorageError("not_found", "事项执行请求不存在。");
      return admission;
    }, "read");
  }

  /** Called only after the trusted Host has replayed the exact Runtime POST
   * and inspected its Schedule and Thread using the original Human identity.
   * Confirmation and link insertion share one Platform transaction. */
  async confirmTaskRun(
    tenantId: string,
    eventId: string,
    rawReceipt: TaskRunRuntimeReceipt,
  ): Promise<{ taskId: string; runNumber: number }> {
    requireId(tenantId, "租户标识");
    requireId(eventId, "执行事件标识");
    const receipt = taskRunRuntimeReceiptSchema.parse(rawReceipt);
    return this.transaction(async (q) => {
      const admission = await this.taskRunAdmission(q, tenantId, eventId);
      if (
        !(await this.preparedTaskRun(
          q,
          await this.requestedTaskRun(q, tenantId, eventId),
        ))
      )
        throw new PlatformStorageError(
          "conflict",
          "执行依赖尚未固定，不能确认 Runtime 回执。",
        );
      if (
        receipt.schedule.id !== admission.request.id ||
        receipt.schedule.thread_id !== receipt.thread.thread_id ||
        receipt.thread.session_id !== admission.sessionId ||
        receipt.thread.root_turn_id !==
          `client-schedule-${admission.request.id}`
      )
        throw new PlatformStorageError(
          "conflict",
          "Runtime 回执与事项执行请求不一致。",
        );
      const event = (
        await q.all<{ delivered_at: string | null }>(
          `SELECT delivered_at FROM outbox WHERE tenant_id=? AND event_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [tenantId, eventId],
        )
      )[0];
      if (!event) throw new Error("事项执行事件在确认期间消失。");
      if (event.delivered_at !== null) {
        const linked = await q.all<{ runtime_thread_id: string }>(
          "SELECT runtime_thread_id FROM task_run_links WHERE tenant_id=? AND task_id=? AND run_number=? AND runtime_schedule_id=?",
          [
            tenantId,
            admission.taskId,
            admission.runNumber,
            admission.request.id,
          ],
        );
        if (
          linked.length !== 1 ||
          linked[0]!.runtime_thread_id !== receipt.thread.thread_id
        )
          throw new Error("事项执行确认与持久关联不一致。");
        return { taskId: admission.taskId, runNumber: admission.runNumber };
      }
      // Serialize a stop requested before the Runtime receipt with link
      // insertion. A concurrent control call will then observe either the
      // pending admission or the confirmed link, never a gap between them.
      const task = await q.all(
        `SELECT task_id FROM tasks WHERE tenant_id=? AND task_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
        [tenantId, admission.taskId],
      );
      if (task.length !== 1) throw new Error("事项在执行确认期间消失。");
      const stopEventId = `task_stop_${eventId.slice("task_run_".length)}`;
      const pendingStop = await q.all(
        "SELECT 1 AS requested FROM outbox WHERE tenant_id=? AND event_id=? AND aggregate_kind='task' AND aggregate_id=? AND aggregate_revision=? AND event_kind='task.run_stop_requested' AND delivered_at IS NULL",
        [tenantId, stopEventId, admission.taskId, admission.taskRevision],
      );
      if (this.backend.kind === "postgres")
        await q.all(
          "SELECT tenant_id FROM tenants WHERE tenant_id=? FOR UPDATE",
          [tenantId],
        );
      const maximum = (
        await q.all<{ sequence: number | string | null }>(
          "SELECT MAX(sequence) AS sequence FROM task_run_links WHERE tenant_id=?",
          [tenantId],
        )
      )[0]?.sequence;
      const sequence =
        (maximum === null ? 0 : safeInteger(maximum!, "执行顺序")) + 1;
      if (!Number.isSafeInteger(sequence))
        throw new PlatformStorageError("conflict", "事项执行顺序超出范围。");
      await q.change(
        "INSERT INTO task_run_links(tenant_id,task_id,run_number,task_revision,sequence,runtime_session_id,runtime_schedule_id,runtime_thread_id,request_intent,request_model_alias,request_reasoning_effort,request_not_before,request_interval_seconds,observed_schedule_revision,observed_schedule_status,observed_schedule_not_before,observed_schedule_interval_seconds,observed_thread_status,source_signature,bridge_paused,bridge_source_stopped,bridge_stop_requested,bridge_control_revision,bridge_control_pending,bridge_error) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
          tenantId,
          admission.taskId,
          admission.runNumber,
          admission.taskRevision,
          sequence,
          admission.sessionId,
          admission.request.id,
          receipt.thread.thread_id,
          admission.request.intent,
          admission.request.model_alias,
          admission.request.reasoning_effort,
          admission.request.not_before,
          admission.request.interval_seconds,
          receipt.schedule.revision,
          receipt.schedule.status,
          receipt.schedule.not_before,
          receipt.schedule.interval_seconds,
          receipt.thread.lifecycle,
          admission.sourceSignature,
          pendingStop.length ? 1 : 0,
          0,
          pendingStop.length ? 1 : 0,
          pendingStop.length ? 2 : 1,
          null,
          pendingStop.length ? "正在停止执行。" : "",
        ],
      );
      if (pendingStop.length)
        await q.change(
          "UPDATE outbox SET delivered_at=? WHERE tenant_id=? AND event_id=? AND delivered_at IS NULL",
          [new Date().toISOString(), tenantId, stopEventId],
        );
      if (admission.request.dependency_thread_ids.length) {
        const values: Scalar[] = [];
        const placeholders: string[] = [];
        for (const [
          ordinal,
          threadId,
        ] of admission.request.dependency_thread_ids.entries()) {
          placeholders.push("(?,?,?,?,?)");
          values.push(
            tenantId,
            admission.taskId,
            admission.runNumber,
            ordinal,
            threadId,
          );
        }
        await q.change(
          `INSERT INTO task_run_dependencies(tenant_id,task_id,run_number,ordinal,runtime_thread_id) VALUES${placeholders.join(",")}`,
          values,
        );
      }
      if (admission.watchSourceIds.length) {
        const values: Scalar[] = [];
        const placeholders: string[] = [];
        for (const [ordinal, objectId] of admission.watchSourceIds.entries()) {
          placeholders.push("(?,?,?,?,?)");
          values.push(
            tenantId,
            admission.taskId,
            admission.runNumber,
            ordinal,
            objectId,
          );
        }
        await q.change(
          `INSERT INTO task_run_watch_sources(tenant_id,task_id,run_number,ordinal,source_object_id) VALUES${placeholders.join(",")}`,
          values,
        );
      }
      const changed = await q.change(
        "UPDATE outbox SET delivered_at=? WHERE tenant_id=? AND event_id=? AND delivered_at IS NULL",
        [new Date().toISOString(), tenantId, eventId],
      );
      if (changed !== 1) throw new Error("事项执行确认状态发生并发变化。");
      await q.change(
        "UPDATE outbox SET delivered_at=? WHERE tenant_id=? AND event_id=? AND delivered_at IS NULL",
        [new Date().toISOString(), tenantId, taskPreparationEventId(eventId)],
      );
      return { taskId: admission.taskId, runNumber: admission.runNumber };
    });
  }

  /** The producer inspects only explicitly watched, current runs, in bounded
   * pages. This is not a file scanner or a scheduling authority. */
  async watchedTaskRuns(
    tenantId: string,
    limit = 50,
    afterSequence?: number,
  ): Promise<TaskSourceRun[]> {
    requireId(tenantId, "租户标识");
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (afterSequence !== undefined &&
        (!Number.isSafeInteger(afterSequence) || afterSequence < 1))
    )
      throw new PlatformStorageError("invalid", "来源执行分页无效。");
    return this.transaction(async (q) => {
      const rows = await q.all<{
        task_id: string;
        run_number: number | string;
        sequence: number | string;
        bridge_control_revision: number | string;
        source_signature: string;
        runtime_session_id: string;
        runtime_schedule_id: string;
        runtime_thread_id: string;
      }>(
        `SELECT l.task_id,l.run_number,l.sequence,l.bridge_control_revision,l.source_signature,l.runtime_session_id,l.runtime_schedule_id,l.runtime_thread_id FROM task_run_links l JOIN tasks t ON t.tenant_id=l.tenant_id AND t.task_id=l.task_id JOIN task_versions v ON v.tenant_id=t.tenant_id AND v.task_id=t.task_id AND v.revision=t.revision JOIN projects p ON p.tenant_id=t.tenant_id AND p.project_id=t.project_id WHERE l.tenant_id=? AND l.run_number=v.run_requested AND t.deleted_at IS NULL AND t.execution NOT IN ('completed','cancelled') AND p.deleted_at IS NULL AND p.archived_at IS NULL AND l.bridge_paused=0 AND l.bridge_source_stopped=0 AND l.bridge_stop_requested=0 AND l.bridge_control_pending IS NULL AND EXISTS(SELECT 1 FROM task_run_watch_sources w WHERE w.tenant_id=l.tenant_id AND w.task_id=l.task_id AND w.run_number=l.run_number)${afterSequence === undefined ? "" : " AND l.sequence>?"} ORDER BY l.sequence LIMIT ?`,
        [
          tenantId,
          ...(afterSequence === undefined ? [] : [afterSequence]),
          limit,
        ],
      );
      if (!rows.length) return [];
      const admissions = await this.taskRunAdmissionsBatch(
        q,
        tenantId,
        rows.map((row) => `task_run_${row.runtime_schedule_id.slice(5)}`),
      );
      return rows.map((row, index) => ({
        admission: admissions[index]!,
        sequence: safeInteger(row.sequence, "来源执行顺序"),
        controlRevision: safeInteger(
          row.bridge_control_revision,
          "来源控制修订",
        ),
        sourceSignature: row.source_signature,
        runtime: {
          sessionId: row.runtime_session_id,
          scheduleId: row.runtime_schedule_id,
          threadId: row.runtime_thread_id,
        },
      }));
    }, "read");
  }

  private async currentTaskSourceRun(
    q: Query,
    actor: ResolvedActor,
    run: TaskSourceRun,
    pausedAllowed = false,
  ) {
    const { admission } = run;
    if (
      actor.tenantId !== admission.tenantId ||
      actor.principalId !== admission.principalId ||
      actor.actantId !== admission.humanActantId ||
      actor.kind !== "human"
    )
      throw new PlatformStorageError(
        "forbidden",
        "来源关注的原发起身份不一致。",
      );
    await this.assertProjectReader(q, actor, admission.projectId);
    // Explicitly take the same task → run-link → outbox order as controls,
    // reassignment and new-run admission. A JOIN lock list is not a row-lock
    // ordering guarantee across PostgreSQL query plans.
    if (this.backend.kind === "postgres")
      await q.all(
        "SELECT task_id FROM tasks WHERE tenant_id=? AND task_id=? FOR UPDATE",
        [actor.tenantId, admission.taskId],
      );
    const rows = await q.all<{
      source_signature: string;
      bridge_control_revision: number | string;
      bridge_paused: number | string;
      bridge_source_stopped: number | string;
      bridge_stop_requested: number | string;
      bridge_control_pending: string | null;
      project_id: string;
      assignee_id: string | null;
      execution: string;
      run_requested: number | string;
    }>(
      `SELECT l.source_signature,l.bridge_control_revision,l.bridge_paused,l.bridge_source_stopped,l.bridge_stop_requested,l.bridge_control_pending,t.project_id,t.assignee_id,t.execution,v.run_requested FROM task_run_links l JOIN tasks t ON t.tenant_id=l.tenant_id AND t.task_id=l.task_id JOIN task_versions v ON v.tenant_id=t.tenant_id AND v.task_id=t.task_id AND v.revision=t.revision WHERE l.tenant_id=? AND l.task_id=? AND l.run_number=? AND l.runtime_session_id=? AND l.runtime_schedule_id=? AND l.runtime_thread_id=? AND t.deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE OF l" : ""}`,
      [
        actor.tenantId,
        admission.taskId,
        admission.runNumber,
        run.runtime.sessionId,
        run.runtime.scheduleId,
        run.runtime.threadId,
      ],
    );
    const row = rows[0];
    if (
      !row ||
      row.project_id !== admission.projectId ||
      row.assignee_id === null ||
      Number(row.run_requested) !== admission.runNumber ||
      ["completed", "cancelled"].includes(row.execution) ||
      Number(row.bridge_source_stopped) ||
      Number(row.bridge_stop_requested) ||
      (!pausedAllowed &&
        (Number(row.bridge_paused) || row.bridge_control_pending)) ||
      Number(row.bridge_control_revision) !== run.controlRevision
    )
      throw new PlatformStorageError(
        "conflict",
        "来源关注已暂停、停止或改派。",
      );
    const assignee = await this.capabilities.resolveActant({
      tenantId: actor.tenantId,
      actantId: row.assignee_id,
    });
    if (
      !assignee ||
      assignee.kind !== "agent" ||
      !(
        await q.all(
          "SELECT 1 FROM project_members WHERE tenant_id=? AND project_id=? AND principal_id=?",
          [actor.tenantId, admission.projectId, assignee.principalId],
        )
      ).length
    )
      throw new PlatformStorageError("forbidden", "关注事项负责人授权已失效。");
    return row;
  }

  /** Freeze one exact observation before IO; an uncertain POST must replay
   * this request, not today's source or a freshly chosen destination. */
  async prepareTaskSourceEvent(
    access: PlatformActor,
    run: TaskSourceRun,
    destination: TaskSourceDestination,
    readSource: TaskWatchSourceReader,
  ): Promise<TaskSourceEvent | null> {
    const actor = await this.authorize(access);
    const initial = await this.transaction(async (q) => {
      const row = await this.currentTaskSourceRun(q, actor, run);
      const pending = await q.all<{ payload: string }>(
        "SELECT payload FROM outbox WHERE tenant_id=? AND aggregate_kind='task' AND aggregate_id=? AND event_kind='task.source_changed' AND delivered_at IS NULL ORDER BY created_at,event_id LIMIT 1",
        [actor.tenantId, run.admission.taskId],
      );
      if (pending.length) {
        const event = taskSourceEventSchema.parse(
          JSON.parse(pending[0]!.payload).event,
        );
        if (event.runNumber !== run.admission.runNumber)
          throw new PlatformStorageError("conflict", "旧来源事件尚未核对。");
        return {
          pending: event,
          sources: [] as TaskWatchSource[],
          signature: row.source_signature,
        };
      }
      return {
        pending: null,
        sources: await this.taskWatchSources(
          q,
          actor,
          run.admission.projectId,
          run.admission.watchSourceIds,
        ),
        signature: row.source_signature,
      };
    });
    if (initial.pending) return initial.pending;
    const versions: Array<TaskWatchSource & { versionRef: string }> = [];
    for (const source of initial.sources) {
      const versionRef =
        source.kind === "task"
          ? String(source.revision)
          : await readSource(access, source);
      if (!versionRef || versionRef.length > 200)
        throw new PlatformStorageError("invalid", "关注来源精确版本无效。");
      versions.push({ ...source, versionRef });
    }
    const signature = JSON.stringify(versions);
    if (signature === initial.signature) return null;
    const currentActor = await this.authorize(access);
    if (fingerprint(currentActor) !== fingerprint(actor))
      throw new PlatformStorageError("forbidden", "来源读取期间身份已变化。");
    return this.transaction(async (q) => {
      const current = await this.currentTaskSourceRun(q, actor, run);
      if (current.source_signature !== initial.signature)
        throw new PlatformStorageError("conflict", "来源基线已变化。");
      const sources = await this.taskWatchSources(
        q,
        actor,
        run.admission.projectId,
        run.admission.watchSourceIds,
        true,
      );
      if (JSON.stringify(sources) !== JSON.stringify(initial.sources))
        throw new PlatformStorageError(
          "conflict",
          "来源读取期间目录或权限已变化。",
        );
      const pending = await q.all<{ payload: string }>(
        "SELECT payload FROM outbox WHERE tenant_id=? AND aggregate_id=? AND event_kind='task.source_changed' AND delivered_at IS NULL ORDER BY created_at,event_id LIMIT 1",
        [actor.tenantId, run.admission.taskId],
      );
      if (pending.length)
        return taskSourceEventSchema.parse(
          JSON.parse(pending[0]!.payload).event,
        );
      const previous = new Map(
        (
          JSON.parse(initial.signature) as Array<
            TaskWatchSource & { versionRef: string }
          >
        ).map((source) => [source.sourceId, source.versionRef]),
      );
      if (
        versions.every(
          (source) => previous.get(source.sourceId) === source.versionRef,
        )
      ) {
        // Catalog/provider authorization premises can change while the exact
        // app versions do not. Refresh that premise, not the Agent's work.
        await q.change(
          "UPDATE task_run_links SET source_signature=? WHERE tenant_id=? AND task_id=? AND run_number=? AND source_signature=?",
          [
            signature,
            actor.tenantId,
            run.admission.taskId,
            run.admission.runNumber,
            initial.signature,
          ],
        );
        return null;
      }
      const commands: string[] = [];
      for (const source of versions) {
        if (previous.get(source.sourceId) === source.versionRef) continue;
        const rows = await q.all<{ event_id: string; payload: string }>(
          `SELECT event_id,payload FROM outbox WHERE tenant_id=? AND aggregate_id=? AND aggregate_kind=? ${source.kind === "content" ? "AND event_kind='content.refreshed'" : "AND aggregate_revision=?"} ORDER BY aggregate_revision DESC,event_id LIMIT 1`,
          [
            actor.tenantId,
            source.sourceId,
            source.kind,
            ...(source.kind === "task" ? [source.revision] : []),
          ],
        );
        const observed =
          rows[0] && (JSON.parse(rows[0].payload) as Record<string, unknown>);
        if (source.kind === "content") {
          if (
            !observed ||
            observed.observedVersionRef !== source.versionRef ||
            typeof observed.appReceiptId !== "string"
          )
            throw new PlatformStorageError(
              "conflict",
              "来源目录尚未确认应用精确修订回执。",
            );
          commands.push(observed.appReceiptId);
        } else {
          if (!rows[0])
            throw new PlatformStorageError(
              "conflict",
              "来源事项精确修订缺少已提交回执。",
            );
          commands.push(rows[0].event_id);
        }
      }
      const data = {
        eventId: `task_source_${fingerprint([run.admission.eventId, run.controlRevision, initial.signature, signature, destination]).slice(0, 40)}`,
        admissionEventId: run.admission.eventId,
        tenantId: actor.tenantId,
        taskId: run.admission.taskId,
        runNumber: run.admission.runNumber,
        controlRevision: run.controlRevision,
        previousSignature: initial.signature,
        sourceSignature: signature,
        sourceCommandIds: [...new Set(commands)],
        sources: versions.map((source) => ({
          kind: source.kind,
          sourceId: source.sourceId,
          projectId: source.projectId,
          versionRef: source.versionRef,
          ...(source.kind === "content"
            ? {
                appId: source.appId,
                instanceId: source.instanceId,
                objectId: source.objectId,
              }
            : {}),
        })),
        destination,
        admission: run.admission,
      };
      const event = taskSourceEventSchema.parse({
        ...data,
        request: taskSourceRequest(data),
      });
      await q.change(
        "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'task',?,?,'task.source_changed',?,?) ON CONFLICT(tenant_id,event_id) DO NOTHING",
        [
          actor.tenantId,
          event.eventId,
          event.taskId,
          run.admission.taskRevision,
          JSON.stringify({ event, receipt: null }),
          new Date().toISOString(),
        ],
      );
      return event;
    });
  }

  async assertTaskSourceDelivery(access: PlatformActor, run: TaskSourceRun) {
    const actor = await this.authorize(access);
    await this.transaction((q) => this.currentTaskSourceRun(q, actor, run));
  }

  /** A 404 lookup is not proof that an in-flight POST cannot still commit.
   * Persist its uncertainty under the same task/control lock before IO. */
  async markTaskSourceDeliveryAttempt(
    access: PlatformActor,
    run: TaskSourceRun,
    event: TaskSourceEvent,
  ) {
    const actor = await this.authorize(access);
    return this.transaction(async (q) => {
      await this.currentTaskSourceRun(q, actor, run);
      const currentSources = await this.taskWatchSources(
        q,
        actor,
        run.admission.projectId,
        run.admission.watchSourceIds,
        true,
      );
      if (
        currentSources.length !== event.sources.length ||
        currentSources.some((source, index) => {
          const frozen = event.sources[index]!;
          return (
            source.kind !== frozen.kind ||
            source.sourceId !== frozen.sourceId ||
            source.projectId !== frozen.projectId ||
            (source.kind === "content" &&
              (source.appId !== frozen.appId ||
                source.instanceId !== frozen.instanceId ||
                source.objectId !== frozen.objectId))
          );
        })
      )
        throw new PlatformStorageError(
          "forbidden",
          "冻结来源的归属、应用或可见性已变化。",
        );
      const rows = await q.all<{ payload: string }>(
        `SELECT payload FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='task.source_changed' AND delivered_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
        [actor.tenantId, event.eventId],
      );
      if (rows.length !== 1)
        throw new PlatformStorageError("conflict", "来源投递状态已变化。");
      const payload = JSON.parse(rows[0]!.payload);
      if (
        payload.discarded ||
        payload.receipt ||
        JSON.stringify(payload.event) !== JSON.stringify(event) ||
        event.taskId !== run.admission.taskId ||
        event.runNumber !== run.admission.runNumber
      )
        throw new PlatformStorageError(
          "conflict",
          "来源投递与冻结执行不一致。",
        );
      const attempts = z
        .array(z.string().uuid())
        .max(100)
        .parse(payload.deliveryAttempts ?? []);
      // A retry replays the same frozen request and token, never grows the
      // unknown set. Mark it so another Host's rejection cannot clear an
      // earlier in-flight POST. Only an accepted Runtime receipt settles it.
      if (attempts.length) {
        await q.change(
          "UPDATE outbox SET payload=? WHERE tenant_id=? AND event_id=? AND delivered_at IS NULL",
          [
            JSON.stringify({ ...payload, deliveryReplayed: true }),
            actor.tenantId,
            event.eventId,
          ],
        );
        return attempts[0]!;
      }
      const attemptId = randomUUID();
      await q.change(
        "UPDATE outbox SET payload=? WHERE tenant_id=? AND event_id=? AND delivered_at IS NULL",
        [
          JSON.stringify({
            ...payload,
            deliveryAttempts: [attemptId],
            deliveryReplayed: false,
          }),
          actor.tenantId,
          event.eventId,
        ],
      );
      return attemptId;
    });
  }

  /** Runtime returned a definitive non-acceptance response and an exact
   * lookup still found no event. Transport failure never reaches this path. */
  async clearRejectedTaskSourceAttempt(
    tenantId: string,
    event: TaskSourceEvent,
    attemptId: string,
  ) {
    z.string().uuid().parse(attemptId);
    await this.transaction(async (q) => {
      const rows = await q.all<{ payload: string }>(
        `SELECT payload FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='task.source_changed' AND delivered_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
        [tenantId, event.eventId],
      );
      if (!rows.length) return;
      const payload = JSON.parse(rows[0]!.payload);
      if (JSON.stringify(payload.event) !== JSON.stringify(event))
        throw new PlatformStorageError(
          "conflict",
          "来源拒绝回执与冻结事件不一致。",
        );
      const attempts = z
        .array(z.string().uuid())
        .max(100)
        .parse(payload.deliveryAttempts ?? []);
      if (payload.deliveryReplayed) return;
      await q.change(
        "UPDATE outbox SET payload=? WHERE tenant_id=? AND event_id=? AND delivered_at IS NULL",
        [
          JSON.stringify({
            ...payload,
            deliveryAttempts: attempts.filter((id) => id !== attemptId),
          }),
          tenantId,
          event.eventId,
        ],
      );
    });
  }

  async taskRunSourceEventForRuntime(
    tenantId: string,
    sessionId: string,
    eventId: string,
  ) {
    requireId(tenantId, "租户标识");
    requireId(sessionId, "Session 标识");
    requireId(eventId, "来源事件标识");
    return this.transaction(async (q) => {
      const rows = await q.all<{ payload: string }>(
        "SELECT payload FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='task.source_changed'",
        [tenantId, eventId],
      );
      if (rows.length !== 1)
        throw new PlatformStorageError("not_found", "来源事件不存在。");
      const payload = JSON.parse(rows[0]!.payload);
      const event = taskSourceEventSchema.parse(payload.event);
      if (event.admission.sessionId !== sessionId || payload.discarded)
        throw new PlatformStorageError(
          "forbidden",
          "来源事件不属于这个 Session。",
        );
      const current = await q.all(
        "SELECT 1 FROM task_run_links l JOIN tasks t ON t.tenant_id=l.tenant_id AND t.task_id=l.task_id JOIN task_versions v ON v.tenant_id=t.tenant_id AND v.task_id=t.task_id AND v.revision=t.revision WHERE l.tenant_id=? AND l.task_id=? AND l.run_number=? AND v.run_requested=l.run_number AND t.project_id=? AND t.deleted_at IS NULL AND t.execution NOT IN ('completed','cancelled') AND l.bridge_stop_requested=0 AND l.bridge_source_stopped=0",
        [tenantId, event.taskId, event.runNumber, event.admission.projectId],
      );
      if (!current.length)
        throw new PlatformStorageError(
          "forbidden",
          "来源事项已停止、完成或改派。",
        );
      const admission = await this.taskRunAdmission(
        q,
        tenantId,
        event.admissionEventId,
      );
      if (JSON.stringify(admission) !== JSON.stringify(event.admission))
        throw new PlatformStorageError("conflict", "来源事件原准入已变化。");
      return {
        event,
        receipt: taskSourceReceiptSchema.nullable().parse(payload.receipt),
      };
    }, "read");
  }

  async taskRunSourceEvents(
    tenantId: string,
    taskId: string,
    runNumber: number,
    afterEventId?: string,
  ) {
    requireId(tenantId, "租户标识");
    requireId(taskId, "事项标识");
    if (!Number.isSafeInteger(runNumber) || runNumber < 1)
      throw new PlatformStorageError("invalid", "执行序号无效。");
    if (afterEventId !== undefined) requireId(afterEventId, "来源事件游标");
    return this.transaction(async (q) => {
      const rows = await q.all<{ payload: string }>(
        `SELECT o.payload FROM outbox o JOIN task_run_links l ON l.tenant_id=o.tenant_id AND l.task_id=o.aggregate_id AND l.task_revision=o.aggregate_revision WHERE o.tenant_id=? AND o.aggregate_kind='task' AND o.aggregate_id=? AND l.run_number=? AND o.event_kind='task.source_changed'${afterEventId ? " AND o.event_id>?" : ""} ORDER BY o.event_id LIMIT 100`,
        [tenantId, taskId, runNumber, ...(afterEventId ? [afterEventId] : [])],
      );
      return rows.map((row) => {
        const payload = JSON.parse(row.payload);
        const event = taskSourceEventSchema.parse(payload.event);
        if (event.runNumber !== runNumber)
          throw new PlatformStorageError("conflict", "来源事件执行归属损坏。");
        return {
          event,
          receipt: taskSourceReceiptSchema.nullable().parse(payload.receipt),
          discarded: payload.discarded === true,
          deliveryAttempted:
            z
              .array(z.string().uuid())
              .max(100)
              .parse(payload.deliveryAttempts ?? []).length > 0,
        };
      });
    }, "read");
  }

  /** Read-only provenance for the existing execution inspector. Unlike new
   * Agent work, completed/stopped runs remain readable by current project
   * readers. The event must belong to this exact original run, not merely a
   * model-supplied task ID or a shared Session. */
  async taskRunSourceEventForExecution(
    access: PlatformActor,
    taskId: string,
    projectId: string,
    ref: TaskRunLink["runtime"] & { projectId: string },
    eventId: string,
  ): Promise<{
    event: TaskSourceEvent;
    receipt: TaskSourceReceipt | null;
  } | null> {
    const actor = await this.authorize(access);
    requireId(taskId, "事项标识");
    requireId(projectId, "项目标识");
    requireId(eventId, "来源事件标识");
    return this.transaction(async (q) => {
      const task = (
        await q.all<{ project_id: string }>(
          "SELECT project_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, taskId],
        )
      )[0];
      if (!task) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertProjectReader(q, actor, task.project_id);
      const linked = (
        await q.all<{ project_id: string }>(
          "SELECT v.project_id FROM task_run_links l JOIN task_versions v ON v.tenant_id=l.tenant_id AND v.task_id=l.task_id AND v.revision=l.task_revision WHERE l.tenant_id=? AND l.task_id=? AND l.runtime_session_id=? AND l.runtime_schedule_id=? AND l.runtime_thread_id=?",
          [actor.tenantId, taskId, ref.sessionId, ref.scheduleId, ref.threadId],
        )
      )[0];
      if (!linked || linked.project_id !== ref.projectId)
        throw new PlatformStorageError("conflict", "执行引用与原准入不一致。");
      if (projectId !== task.project_id && projectId !== linked.project_id)
        throw new PlatformStorageError("forbidden", "执行不属于这个项目。");
      await this.assertProjectReader(q, actor, linked.project_id);
      const rows = await q.all<{
        payload: string;
        run_number: number | string;
        task_revision: number | string;
      }>(
        "SELECT o.payload,l.run_number,l.task_revision FROM outbox o JOIN task_run_links l ON l.tenant_id=o.tenant_id AND l.task_id=o.aggregate_id AND l.task_revision=o.aggregate_revision WHERE o.tenant_id=? AND o.aggregate_kind='task' AND o.aggregate_id=? AND o.event_id=? AND o.event_kind='task.source_changed' AND l.runtime_session_id=? AND l.runtime_schedule_id=? AND l.runtime_thread_id=?",
        [
          actor.tenantId,
          taskId,
          eventId,
          ref.sessionId,
          ref.scheduleId,
          ref.threadId,
        ],
      );
      if (!rows.length) return null;
      const payload = JSON.parse(rows[0]!.payload);
      if (payload.discarded === true) return null;
      const event = taskSourceEventSchema.parse(payload.event);
      const admission = await this.taskRunAdmission(
        q,
        actor.tenantId,
        event.admissionEventId,
      );
      if (
        event.tenantId !== actor.tenantId ||
        event.taskId !== taskId ||
        event.runNumber !== safeInteger(rows[0]!.run_number, "执行序号") ||
        event.admission.taskRevision !==
          safeInteger(rows[0]!.task_revision, "执行版本") ||
        event.admission.projectId !== ref.projectId ||
        event.admission.sessionId !== ref.sessionId ||
        event.admission.request.id !== ref.scheduleId ||
        JSON.stringify(event.admission) !== JSON.stringify(admission)
      )
        throw new PlatformStorageError(
          "conflict",
          "来源事件与原执行准入不一致。",
        );
      await this.assertProjectReader(q, actor, admission.projectId);
      return {
        event,
        receipt: taskSourceReceiptSchema.nullable().parse(payload.receipt),
      };
    }, "read");
  }

  async taskRunSourceExecutionEvents(
    access: PlatformActor,
    taskId: string,
    projectId: string,
    ref: TaskRunLink["runtime"] & { projectId: string },
    afterEventId?: string,
  ) {
    const current = await this.taskRunExecutionRef(
      access,
      taskId,
      projectId,
      ref.threadId,
    );
    if (
      current.sessionId !== ref.sessionId ||
      current.scheduleId !== ref.scheduleId ||
      current.projectId !== ref.projectId
    )
      throw new PlatformStorageError("conflict", "执行引用已变化。");
    const actor = await this.authorize(access);
    const runNumber = await this.transaction(async (q) => {
      const row = (
        await q.all<{ run_number: number | string }>(
          "SELECT run_number FROM task_run_links WHERE tenant_id=? AND task_id=? AND runtime_session_id=? AND runtime_schedule_id=? AND runtime_thread_id=?",
          [actor.tenantId, taskId, ref.sessionId, ref.scheduleId, ref.threadId],
        )
      )[0];
      if (!row) throw new PlatformStorageError("not_found", "执行记录不存在。");
      return safeInteger(row.run_number, "执行序号");
    }, "read");
    return this.taskRunSourceEvents(
      actor.tenantId,
      taskId,
      runNumber,
      afterEventId,
    );
  }

  async confirmTaskSourceEvent(
    tenantId: string,
    event: TaskSourceEvent,
    receipt: TaskSourceReceipt,
  ) {
    receipt = taskSourceReceiptSchema.parse(receipt);
    if (
      (event.destination.kind === "thread" &&
        (receipt.rootId !== `client-schedule-${event.admission.request.id}` ||
          receipt.threadId !== event.destination.threadId)) ||
      (event.destination.kind === "follow-up" &&
        receipt.rootId !== receipt.eventId)
    )
      throw new PlatformStorageError("conflict", "来源回执执行归属不一致。");
    return this.transaction(async (q) => {
      if (
        !(
          await q.all(
            `SELECT 1 FROM task_run_links WHERE tenant_id=? AND task_id=? AND run_number=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
            [tenantId, event.taskId, event.runNumber],
          )
        ).length
      )
        throw new PlatformStorageError("conflict", "来源执行关联不存在。");
      const rows = await q.all<{
        payload: string;
        delivered_at: string | null;
      }>(
        `SELECT payload,delivered_at FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='task.source_changed'${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
        [tenantId, event.eventId],
      );
      if (
        rows.length !== 1 ||
        JSON.stringify(JSON.parse(rows[0]!.payload).event) !==
          JSON.stringify(event)
      )
        throw new PlatformStorageError(
          "conflict",
          "来源回执与冻结事件不一致。",
        );
      const payload = JSON.parse(rows[0]!.payload);
      if (rows[0]!.delivered_at) {
        if (JSON.stringify(payload.receipt) !== JSON.stringify(receipt))
          throw new PlatformStorageError("conflict", "来源事件已有另一回执。");
        return;
      }
      await q.change(
        "UPDATE outbox SET payload=?,delivered_at=? WHERE tenant_id=? AND event_id=? AND delivered_at IS NULL",
        [
          JSON.stringify({ ...payload, receipt }),
          new Date().toISOString(),
          tenantId,
          event.eventId,
        ],
      );
      await q.change(
        "UPDATE task_run_links SET source_signature=? WHERE tenant_id=? AND task_id=? AND run_number=? AND source_signature=?",
        [
          event.sourceSignature,
          tenantId,
          event.taskId,
          event.runNumber,
          event.previousSignature,
        ],
      );
      const maximum = (
        await q.all<{ ordinal: number | string | null }>(
          "SELECT MAX(ordinal) AS ordinal FROM task_run_source_events WHERE tenant_id=? AND task_id=? AND run_number=?",
          [tenantId, event.taskId, event.runNumber],
        )
      )[0]!.ordinal;
      let ordinal =
        maximum === null ? 0 : safeInteger(maximum, "来源事件顺序") + 1;
      for (const commandId of event.sourceCommandIds) {
        if (
          !(
            await q.all(
              "SELECT 1 FROM task_run_source_events WHERE tenant_id=? AND task_id=? AND run_number=? AND command_id=?",
              [tenantId, event.taskId, event.runNumber, commandId],
            )
          ).length
        )
          await q.change(
            "INSERT INTO task_run_source_events(tenant_id,task_id,run_number,ordinal,command_id) VALUES(?,?,?,?,?)",
            [tenantId, event.taskId, event.runNumber, ordinal++, commandId],
          );
      }
    });
  }

  /** Only after Runtime proved this stable ID was never accepted. */
  async discardUnacceptedTaskSourceEvent(
    tenantId: string,
    event: TaskSourceEvent,
  ) {
    await this.transaction(async (q) => {
      const rows = await q.all<{ payload: string }>(
        `SELECT payload FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='task.source_changed' AND delivered_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
        [tenantId, event.eventId],
      );
      if (!rows.length) return;
      const payload = JSON.parse(rows[0]!.payload);
      if (
        payload.receipt ||
        z
          .array(z.string().uuid())
          .max(100)
          .parse(payload.deliveryAttempts ?? []).length
      )
        throw new PlatformStorageError(
          "conflict",
          "来源投递尚未核对，不能丢弃或确认停止。",
        );
      if (JSON.stringify(payload.event) !== JSON.stringify(event))
        throw new PlatformStorageError(
          "conflict",
          "来源事件与冻结请求不一致。",
        );
      await q.change(
        "UPDATE outbox SET payload=?,delivered_at=? WHERE tenant_id=? AND event_id=? AND delivered_at IS NULL",
        [
          JSON.stringify({ ...payload, discarded: true }),
          new Date().toISOString(),
          tenantId,
          event.eventId,
        ],
      );
    });
  }

  /** Resolve one task's run history for a trusted Host. Runtime remains the
   * authority for current Schedule/Thread state; these observations cannot
   * authorize a new run, retry or control action. */
  async listTaskRunLinks(
    access: PlatformActor,
    taskId: string,
    options: { limit?: number; beforeRun?: number } = {},
  ): Promise<TaskRunLink[]> {
    const actor = await this.authorize(access);
    requireId(taskId, "事项标识");
    const limit = options.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      throw new PlatformStorageError("invalid", "分页大小无效。");
    if (
      options.beforeRun !== undefined &&
      (!Number.isSafeInteger(options.beforeRun) || options.beforeRun < 1)
    )
      throw new PlatformStorageError("invalid", "执行游标无效。");
    return this.transaction(async (q) => {
      const task = (
        await q.all<{ project_id: string }>(
          "SELECT project_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, taskId],
        )
      )[0];
      if (!task) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertProjectReader(q, actor, task.project_id);
      return this.listTaskRunLinksQuery(q, actor.tenantId, taskId, {
        limit,
        beforeRun: options.beforeRun,
      });
    }, "read");
  }

  private async listTaskRunLinksQuery(
    q: Query,
    tenantId: string,
    taskId: string,
    options: { limit: number; beforeRun?: number },
  ): Promise<TaskRunLink[]> {
    const rows = await q.all<TaskRunLinkRow>(
      `SELECT task_id,run_number,task_revision,sequence,runtime_session_id,runtime_schedule_id,runtime_thread_id,request_intent,request_model_alias,request_reasoning_effort,request_not_before,request_interval_seconds,observed_schedule_revision,observed_schedule_status,observed_schedule_not_before,observed_schedule_interval_seconds,observed_thread_status,source_signature,bridge_paused,bridge_source_stopped,bridge_stop_requested,bridge_control_revision,bridge_control_pending,bridge_error FROM task_run_links WHERE tenant_id=? AND task_id=?${options.beforeRun === undefined ? "" : " AND run_number<?"} ORDER BY run_number DESC LIMIT ?`,
      [
        tenantId,
        taskId,
        ...(options.beforeRun === undefined ? [] : [options.beforeRun]),
        options.limit,
      ],
    );
    if (!rows.length) return [];
    const numbers = rows.map((row) =>
      safeInteger(row.run_number, "事项执行序号"),
    );
    const placeholders = numbers.map(() => "?").join(",");
    const references = async (
      table:
        | "task_run_dependencies"
        | "task_run_watch_sources"
        | "task_run_source_events",
      column: "runtime_thread_id" | "source_object_id" | "command_id",
    ) => {
      const refs = await q.all<{
        run_number: number | string;
        ordinal: number | string;
        value: string;
      }>(
        `SELECT run_number,ordinal,${column} AS value FROM ${table} WHERE tenant_id=? AND task_id=? AND run_number IN (${placeholders}) ORDER BY run_number DESC,ordinal`,
        [tenantId, taskId, ...numbers],
      );
      const grouped = new Map<number, string[]>();
      for (const ref of refs) {
        const runNumber = safeInteger(ref.run_number, "事项执行序号");
        const values = grouped.get(runNumber) ?? [];
        if (safeInteger(ref.ordinal, "引用顺序") !== values.length)
          throw new Error("事项执行引用顺序损坏。");
        values.push(ref.value);
        grouped.set(runNumber, values);
      }
      return grouped;
    };
    // All three reads share one transaction connection. Querying it
    // concurrently is unsupported by newer PostgreSQL drivers.
    const dependencies = await references(
      "task_run_dependencies",
      "runtime_thread_id",
    );
    const watched = await references(
      "task_run_watch_sources",
      "source_object_id",
    );
    const events = await references("task_run_source_events", "command_id");
    return rows.map((row) => {
      const runNumber = safeInteger(row.run_number, "事项执行序号");
      return {
        taskId: row.task_id,
        runNumber,
        taskRevision: safeInteger(row.task_revision, "事项版本"),
        sequence: safeInteger(row.sequence, "执行顺序"),
        runtime: {
          sessionId: row.runtime_session_id,
          scheduleId: row.runtime_schedule_id,
          threadId: row.runtime_thread_id,
        },
        request: {
          intent: row.request_intent,
          modelAlias: row.request_model_alias,
          reasoningEffort: row.request_reasoning_effort,
          notBefore: row.request_not_before,
          intervalSeconds: nullableSafeInteger(
            row.request_interval_seconds,
            "周期秒数",
          ),
          dependencyThreadIds: dependencies.get(runNumber) ?? [],
        },
        observed: {
          scheduleRevision: safeInteger(
            row.observed_schedule_revision,
            "已观察安排版本",
          ),
          scheduleStatus: row.observed_schedule_status,
          scheduleNotBefore: row.observed_schedule_not_before,
          scheduleIntervalSeconds: nullableSafeInteger(
            row.observed_schedule_interval_seconds,
            "已观察周期秒数",
          ),
          threadStatus: row.observed_thread_status,
        },
        bridge: {
          sourceSignature: row.source_signature,
          watchSourceIds: watched.get(runNumber) ?? [],
          sourceCommandIds: events.get(runNumber) ?? [],
          paused: row.bridge_paused === 1 || row.bridge_paused === "1",
          sourceStopped:
            row.bridge_source_stopped === 1 ||
            row.bridge_source_stopped === "1",
          stopRequested:
            row.bridge_stop_requested === 1 ||
            row.bridge_stop_requested === "1",
          controlRevision: safeInteger(
            row.bridge_control_revision,
            "执行控制版本",
          ),
          controlPending: row.bridge_control_pending,
          error: row.bridge_error,
        },
      };
    });
  }

  /** Single-transaction bundle replacing 4 sequential Platform calls in ApplicationSession.taskSnapshot. */
  async taskSnapshotBundle(access: PlatformActor, taskId: string) {
    const actor = await this.authorize(access);
    requireId(taskId, "事项标识");
    return this.transaction(async (q) => {
      const row = (
        await q.all<
          Omit<
            TaskListRow,
            | "head_version"
            | "latest_run"
            | "downstream_blocking_count"
            | "response_count"
          > &
            Row
        >(
          `SELECT ${taskSelectColumns()} FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL`,
          [actor.tenantId, taskId],
        )
      )[0];
      if (!row) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertProjectReader(q, actor, row.project_id);
      const [task] = await this.attachTaskHeads(q, actor.tenantId, [
        {
          ...row,
          order_rank: safeInteger(row.order_rank, "事项顺序"),
          revision: safeInteger(row.revision, "事项修订"),
        },
      ]);
      if (!task) throw new PlatformStorageError("not_found", "事项不存在。");
      const runNumber = task.head_version.run_requested;
      const links = await this.listTaskRunLinksQuery(q, actor.tenantId, taskId, {
        limit: 50,
      });
      const latest = links.find((link) => link.runNumber === runNumber);
      const preparation = runNumber
        ? await this.taskRunPrerequisitesQuery(
            q,
            actor,
            taskId,
            runNumber,
            false,
          )
        : null;
      let pendingStop: { runNumber: number; taskRevision: number } | null = null;
      if (!latest && runNumber) {
        const stopEventId = `task_stop_${fingerprint([
          actor.tenantId,
          taskId,
          runNumber,
        ]).slice(0, 40)}`;
        const pending = (
          await q.all<{ aggregate_revision: number | string }>(
            "SELECT aggregate_revision FROM outbox WHERE tenant_id=? AND event_id=? AND aggregate_kind='task' AND aggregate_id=? AND event_kind='task.run_stop_requested' AND delivered_at IS NULL",
            [actor.tenantId, stopEventId, taskId],
          )
        )[0];
        if (pending) {
          pendingStop = {
            runNumber,
            taskRevision: safeInteger(
              pending.aggregate_revision,
              "事项执行修订",
            ),
          };
        }
      }
      return { task, links, preparation, pendingStop };
    }, "read");
  }

  /** Only an exact, authorized Runtime reference leaves Platform for a live
   * status read. The persisted observation is deliberately not returned here. */
  async taskRunRuntimeRef(
    access: PlatformActor,
    taskId: string,
    runNumber: number,
  ): Promise<TaskRunLink["runtime"]> {
    const actor = await this.authorize(access);
    requireId(taskId, "事项标识");
    if (!Number.isSafeInteger(runNumber) || runNumber < 1)
      throw new PlatformStorageError("invalid", "执行序号无效。");
    return this.transaction(async (q) => {
      const task = (
        await q.all<{ project_id: string }>(
          "SELECT project_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, taskId],
        )
      )[0];
      if (!task) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertProjectReader(q, actor, task.project_id);
      const link = (
        await q.all<{
          runtime_session_id: string;
          runtime_schedule_id: string;
          runtime_thread_id: string;
        }>(
          "SELECT runtime_session_id,runtime_schedule_id,runtime_thread_id FROM task_run_links WHERE tenant_id=? AND task_id=? AND run_number=?",
          [actor.tenantId, taskId, runNumber],
        )
      )[0];
      if (!link)
        throw new PlatformStorageError("not_found", "事项执行记录不存在。");
      return {
        sessionId: link.runtime_session_id,
        scheduleId: link.runtime_schedule_id,
        threadId: link.runtime_thread_id,
      };
    }, "read");
  }

  /** Authorize and return bounded task run links plus the selected run for trace reads. */
  async taskRunTraceScope(
    access: PlatformActor,
    taskId: string,
    runNumber?: number,
  ): Promise<{
    projectId: string;
    taskRevision: number;
    runs: TaskRunLink[];
    selected: TaskRunLink | null;
  }> {
    const actor = await this.authorize(access);
    requireId(taskId, "事项标识");
    if (
      runNumber !== undefined &&
      (!Number.isSafeInteger(runNumber) || runNumber < 1)
    )
      throw new PlatformStorageError("invalid", "执行序号无效。");
    return this.transaction(async (q) => {
      const task = (
        await q.all<{ project_id: string; revision: number | string }>(
          "SELECT project_id,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, taskId],
        )
      )[0];
      if (!task) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertProjectReader(q, actor, task.project_id);
      const runs = await this.listTaskRunLinksQuery(q, actor.tenantId, taskId, {
        limit: 20,
      });
      let selected: TaskRunLink | null = null;
      if (runNumber !== undefined) {
        selected = runs.find((link) => link.runNumber === runNumber) ?? null;
        if (!selected)
          throw new PlatformStorageError("not_found", "事项执行记录不存在。");
      } else {
        selected = runs[0] ?? null;
      }
      return {
        projectId: task.project_id,
        taskRevision: safeInteger(task.revision, "事项修订"),
        runs,
        selected,
      };
    }, "read");
  }

  /** Resolve an execution panel's Thread through the exact Platform link.
   * The Client's project and Thread IDs are selectors, never authority. */
  async taskRunExecutionRef(
    access: PlatformActor,
    taskId: string,
    projectId: string,
    threadId: string,
  ): Promise<TaskRunLink["runtime"] & { projectId: string }> {
    const actor = await this.authorize(access);
    requireId(taskId, "事项标识");
    requireId(projectId, "项目标识");
    requireId(threadId, "执行分支标识");
    return this.transaction(async (q) => {
      const task = (
        await q.all<{ project_id: string }>(
          "SELECT project_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, taskId],
        )
      )[0];
      if (!task) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertProjectReader(q, actor, task.project_id);
      const link = (
        await q.all<{
          project_id: string;
          runtime_session_id: string;
          runtime_schedule_id: string;
          runtime_thread_id: string;
        }>(
          "SELECT v.project_id,l.runtime_session_id,l.runtime_schedule_id,l.runtime_thread_id FROM task_run_links l JOIN task_versions v ON v.tenant_id=l.tenant_id AND v.task_id=l.task_id AND v.revision=l.task_revision WHERE l.tenant_id=? AND l.task_id=? AND l.runtime_thread_id=?",
          [actor.tenantId, taskId, threadId],
        )
      )[0];
      if (!link)
        throw new PlatformStorageError("not_found", "执行记录不存在。");
      if (projectId !== task.project_id && projectId !== link.project_id)
        throw new PlatformStorageError("forbidden", "执行不属于这个项目。");
      await this.assertProjectReader(q, actor, link.project_id);
      return {
        projectId: link.project_id,
        sessionId: link.runtime_session_id,
        scheduleId: link.runtime_schedule_id,
        threadId: link.runtime_thread_id,
      };
    }, "read");
  }

  /** A stop request is durable before the Runtime side effect. Repeated
   * requests while stopping are safe; stale controls cannot target a new run. */
  async requestTaskRunControl(
    access: PlatformActor,
    taskId: string,
    runNumber: number,
    expectedControlRevision: number,
    action: "stop" | "pause" | "resume",
  ): Promise<void> {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError(
        "forbidden",
        "资源提供方不能控制事项执行。",
      );
    requireId(taskId, "事项标识");
    if (
      !Number.isSafeInteger(runNumber) ||
      runNumber < 1 ||
      !Number.isSafeInteger(expectedControlRevision) ||
      expectedControlRevision < 1
    )
      throw new PlatformStorageError("invalid", "执行控制版本无效。");
    await this.transaction(async (q) => {
      const task = (
        await q.all<{ project_id: string; revision: number | string }>(
          `SELECT project_id,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, taskId],
        )
      )[0];
      if (!task) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertMember(q, actor, task.project_id);
      const current = await this.loadTaskVersion(
        q,
        actor.tenantId,
        taskId,
        safeInteger(task.revision, "事项修订"),
      );
      if (!current || current.run_requested !== runNumber)
        throw new PlatformStorageError(
          "conflict",
          "执行已变化，请刷新后操作。",
        );
      const link = (
        await q.all<{
          runtime_schedule_id: string;
          bridge_stop_requested: number | string;
          bridge_source_stopped: number | string;
          bridge_control_pending: string | null;
          bridge_control_revision: number | string;
        }>(
          `SELECT runtime_schedule_id,bridge_stop_requested,bridge_source_stopped,bridge_control_pending,bridge_control_revision FROM task_run_links WHERE tenant_id=? AND task_id=? AND run_number=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, taskId, runNumber],
        )
      )[0];
      if (!link) {
        if (action !== "stop")
          throw new PlatformStorageError(
            "conflict",
            "执行安排尚未确认，请稍后重试。",
          );
        if (expectedControlRevision !== 1)
          throw new PlatformStorageError(
            "conflict",
            "执行控制已变化，请刷新后操作。",
          );
        const admissionEventId = `task_run_${fingerprint([
          actor.tenantId,
          taskId,
          runNumber,
        ]).slice(0, 40)}`;
        const stopEventId = `task_stop_${admissionEventId.slice("task_run_".length)}`;
        const withdrawn = await q.all(
          "SELECT 1 FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='task.run_withdrawn'",
          [actor.tenantId, stopEventId],
        );
        if (withdrawn.length) return;
        const admission = (
          await q.all<{
            event_id: string;
            aggregate_revision: number | string;
            delivered_at: string | null;
          }>(
            "SELECT event_id,aggregate_revision,delivered_at FROM outbox WHERE tenant_id=? AND event_id=? AND aggregate_kind='task' AND aggregate_id=? AND event_kind='task.run_requested'",
            [actor.tenantId, admissionEventId, taskId],
          )
        )[0];
        if (!admission || admission.delivered_at)
          throw new PlatformStorageError(
            "conflict",
            "执行安排状态已变化，请刷新后操作。",
          );
        const original = await this.requestedTaskRun(
          q,
          actor.tenantId,
          admission.event_id,
        );
        if (!(await this.preparedTaskRun(q, original))) {
          // No POST may precede preparation. This transaction locks the same
          // task row as the preparer, so local withdrawal cannot race delivery.
          const now = new Date().toISOString();
          await q.change(
            "UPDATE outbox SET delivered_at=? WHERE tenant_id=? AND event_id=? AND delivered_at IS NULL",
            [now, actor.tenantId, admission.event_id],
          );
          await q.change(
            "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at,delivered_at) VALUES(?,?,'task',?,?,'task.run_withdrawn',?,?,?)",
            [
              actor.tenantId,
              stopEventId,
              taskId,
              original.taskRevision,
              JSON.stringify({ runNumber }),
              now,
              now,
            ],
          );
          const changed = await q.change(
            "UPDATE tasks SET execution='planned',revision=revision+1,updated_at=? WHERE tenant_id=? AND task_id=? AND revision=?",
            [now, actor.tenantId, taskId, current.revision],
          );
          if (changed !== 1)
            throw new PlatformStorageError(
              "conflict",
              "事项已变化，请刷新后操作。",
            );
          await this.insertTaskVersion(q, actor.tenantId, {
            ...current,
            revision: current.revision + 1,
            execution: "planned",
            author_principal_id: actor.principalId,
            author_actant_id: actor.actantId,
            created_at: now,
          });
          await this.advanceNavigation(q, actor.tenantId, ["tasks"]);
          return;
        }
        await q.change(
          "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'task',?,?,'task.run_stop_requested',?,?) ON CONFLICT(tenant_id,event_id) DO NOTHING",
          [
            actor.tenantId,
            stopEventId,
            taskId,
            safeInteger(admission.aggregate_revision, "事项执行修订"),
            JSON.stringify({ runNumber }),
            new Date().toISOString(),
          ],
        );
        return;
      }
      if (!/^task_[a-f0-9]{40}$/.test(link.runtime_schedule_id))
        throw new PlatformStorageError(
          "conflict",
          "执行安排没有可核对的 Platform 准入记录。",
        );
      if (action === "stop" && Number(link.bridge_stop_requested) === 1) return;
      if (Number(link.bridge_source_stopped) === 1)
        throw new PlatformStorageError("conflict", "这次执行已经停止。");
      if (action !== "stop" && link.bridge_control_pending === action) return;
      if (
        Number(link.bridge_stop_requested) === 1 ||
        link.bridge_control_pending
      )
        throw new PlatformStorageError(
          "conflict",
          "执行控制正在确认，请稍后重试。",
        );
      if (
        safeInteger(link.bridge_control_revision, "执行控制版本") !==
        expectedControlRevision
      )
        throw new PlatformStorageError(
          "conflict",
          "执行控制已变化，请刷新后操作。",
        );
      const changed =
        action === "stop"
          ? await q.change(
              "UPDATE task_run_links SET bridge_stop_requested=1,bridge_paused=1,bridge_control_revision=bridge_control_revision+1,bridge_error='正在停止执行。' WHERE tenant_id=? AND task_id=? AND run_number=? AND bridge_control_revision=? AND bridge_stop_requested=0",
              [actor.tenantId, taskId, runNumber, expectedControlRevision],
            )
          : await q.change(
              "UPDATE task_run_links SET bridge_control_pending=?,bridge_paused=?,bridge_control_revision=bridge_control_revision+1,bridge_error='正在确认执行控制。' WHERE tenant_id=? AND task_id=? AND run_number=? AND bridge_control_revision=? AND bridge_control_pending IS NULL AND bridge_stop_requested=0",
              [
                action,
                action === "pause" ? 1 : 0,
                actor.tenantId,
                taskId,
                runNumber,
                expectedControlRevision,
              ],
            );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "执行控制已变化，请刷新后操作。",
        );
    });
  }

  requestTaskRunStop(
    access: PlatformActor,
    taskId: string,
    runNumber: number,
    expectedControlRevision: number,
  ) {
    return this.requestTaskRunControl(
      access,
      taskId,
      runNumber,
      expectedControlRevision,
      "stop",
    );
  }

  /** Pending-only presentation state; a confirmed run uses its link instead. */
  async taskRunPendingStop(
    access: PlatformActor,
    taskId: string,
  ): Promise<{
    runNumber: number;
    taskRevision: number;
  } | null> {
    const actor = await this.authorize(access);
    requireId(taskId, "事项标识");
    return this.transaction(async (q) => {
      const task = (
        await q.all<{ project_id: string; revision: number | string }>(
          "SELECT project_id,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, taskId],
        )
      )[0];
      if (!task) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertProjectReader(q, actor, task.project_id);
      const taskRevision = safeInteger(task.revision, "事项修订");
      const current = await this.loadTaskVersion(
        q,
        actor.tenantId,
        taskId,
        taskRevision,
      );
      if (!current?.run_requested) return null;
      const stopEventId = `task_stop_${fingerprint([
        actor.tenantId,
        taskId,
        current.run_requested,
      ]).slice(0, 40)}`;
      const pending = (
        await q.all<{ aggregate_revision: number | string }>(
          "SELECT aggregate_revision FROM outbox WHERE tenant_id=? AND event_id=? AND aggregate_kind='task' AND aggregate_id=? AND event_kind='task.run_stop_requested' AND delivered_at IS NULL",
          [actor.tenantId, stopEventId, taskId],
        )
      )[0];
      return pending
        ? {
            runNumber: current.run_requested,
            taskRevision: safeInteger(
              pending.aggregate_revision,
              "事项执行修订",
            ),
          }
        : null;
    }, "read");
  }

  /** Host-only recovery source. The link itself is the durable stop intent. */
  async pendingTaskRunStops(
    tenantId: string,
    limit = 50,
    afterSequence?: number,
  ): Promise<PendingTaskRunStop[]> {
    requireId(tenantId, "租户标识");
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (afterSequence !== undefined &&
        (!Number.isSafeInteger(afterSequence) || afterSequence < 1))
    )
      throw new PlatformStorageError("invalid", "停止请求分页大小无效。");
    return this.transaction(async (q) => {
      const rows = await q.all<{
        task_id: string;
        run_number: number | string;
        sequence: number | string;
        bridge_control_revision: number | string;
        runtime_session_id: string;
        runtime_schedule_id: string;
        runtime_thread_id: string;
      }>(
        `SELECT task_id,run_number,sequence,bridge_control_revision,runtime_session_id,runtime_schedule_id,runtime_thread_id FROM task_run_links WHERE tenant_id=? AND bridge_stop_requested=1${afterSequence === undefined ? "" : " AND sequence>?"} ORDER BY sequence LIMIT ?`,
        [
          tenantId,
          ...(afterSequence === undefined ? [] : [afterSequence]),
          limit,
        ],
      );
      return rows.map((row) => ({
        taskId: row.task_id,
        runNumber: safeInteger(row.run_number, "执行序号"),
        sequence: safeInteger(row.sequence, "执行顺序"),
        controlRevision: safeInteger(
          row.bridge_control_revision,
          "执行控制版本",
        ),
        runtime: {
          sessionId: row.runtime_session_id,
          scheduleId: row.runtime_schedule_id,
          threadId: row.runtime_thread_id,
        },
      }));
    }, "read");
  }

  async pendingTaskRunScheduleControls(
    tenantId: string,
    limit = 50,
    afterSequence?: number,
  ): Promise<PendingTaskRunScheduleControl[]> {
    requireId(tenantId, "租户标识");
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (afterSequence !== undefined &&
        (!Number.isSafeInteger(afterSequence) || afterSequence < 1))
    )
      throw new PlatformStorageError("invalid", "控制请求分页大小无效。");
    return this.transaction(async (q) => {
      const rows = await q.all<{
        task_id: string;
        run_number: number | string;
        sequence: number | string;
        bridge_control_revision: number | string;
        bridge_control_pending: string;
        runtime_session_id: string;
        runtime_schedule_id: string;
        runtime_thread_id: string;
      }>(
        `SELECT task_id,run_number,sequence,bridge_control_revision,bridge_control_pending,runtime_session_id,runtime_schedule_id,runtime_thread_id FROM task_run_links WHERE tenant_id=? AND bridge_control_pending IS NOT NULL${afterSequence === undefined ? "" : " AND sequence>?"} ORDER BY sequence LIMIT ?`,
        [
          tenantId,
          ...(afterSequence === undefined ? [] : [afterSequence]),
          limit,
        ],
      );
      return rows.map((row) => {
        if (
          row.bridge_control_pending !== "pause" &&
          row.bridge_control_pending !== "resume"
        )
          throw new Error("不支持的执行控制待处理状态。");
        return {
          taskId: row.task_id,
          runNumber: safeInteger(row.run_number, "执行序号"),
          sequence: safeInteger(row.sequence, "执行顺序"),
          controlRevision: safeInteger(
            row.bridge_control_revision,
            "执行控制版本",
          ),
          action: row.bridge_control_pending,
          runtime: {
            sessionId: row.runtime_session_id,
            scheduleId: row.runtime_schedule_id,
            threadId: row.runtime_thread_id,
          },
        };
      });
    }, "read");
  }

  async confirmTaskRunScheduleControl(
    tenantId: string,
    request: PendingTaskRunScheduleControl,
    observed: TaskRunStopObservation,
    error = "",
  ): Promise<void> {
    requireId(tenantId, "租户标识");
    const sourceOnly =
      observed.schedule.intervalSeconds === null &&
      ["dispatched", "completed"].includes(observed.schedule.status);
    if (
      observed.source !== "runtime" ||
      JSON.stringify(observed.runtime) !== JSON.stringify(request.runtime) ||
      (request.action === "pause" &&
        !error &&
        observed.schedule.status !== "paused" &&
        !sourceOnly) ||
      (request.action === "resume" &&
        !error &&
        observed.schedule.status !== "queued" &&
        !sourceOnly)
    )
      throw new PlatformStorageError("conflict", "Runtime 尚未确认执行控制。");
    await this.transaction(async (q) => {
      if (
        sourceOnly &&
        !(
          await q.all(
            "SELECT 1 FROM task_run_watch_sources WHERE tenant_id=? AND task_id=? AND run_number=? LIMIT 1",
            [tenantId, request.taskId, request.runNumber],
          )
        ).length
      )
        throw new PlatformStorageError(
          "conflict",
          "已结束安排没有可控制的来源关注。",
        );
      const changed = await q.change(
        "UPDATE task_run_links SET bridge_control_pending=NULL,bridge_paused=?,bridge_control_revision=bridge_control_revision+1,bridge_error=?,observed_schedule_revision=?,observed_schedule_status=?,observed_schedule_not_before=?,observed_schedule_interval_seconds=?,observed_thread_status=? WHERE tenant_id=? AND task_id=? AND run_number=? AND bridge_control_revision=? AND bridge_control_pending=? AND bridge_stop_requested=0 AND runtime_session_id=? AND runtime_schedule_id=? AND runtime_thread_id=?",
        [
          sourceOnly
            ? request.action === "pause"
              ? 1
              : 0
            : observed.schedule.status === "paused"
              ? 1
              : 0,
          error,
          observed.schedule.revision,
          observed.schedule.status,
          observed.schedule.notBefore,
          observed.schedule.intervalSeconds,
          observed.thread.lifecycle,
          tenantId,
          request.taskId,
          request.runNumber,
          request.controlRevision,
          request.action,
          request.runtime.sessionId,
          request.runtime.scheduleId,
          request.runtime.threadId,
        ],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "执行控制已变化，请刷新后操作。",
        );
    });
  }

  /** A stale worker can only confirm the exact Runtime link and stop revision. */
  async confirmTaskRunStop(
    tenantId: string,
    request: PendingTaskRunStop,
    observed: TaskRunStopObservation,
  ): Promise<void> {
    requireId(tenantId, "租户标识");
    if (
      observed.source !== "runtime" ||
      JSON.stringify(observed.runtime) !== JSON.stringify(request.runtime) ||
      observed.thread.lifecycle === "open" ||
      ["queued", "paused"].includes(observed.schedule.status) ||
      (observed.schedule.status === "dispatched" &&
        observed.schedule.intervalSeconds !== null)
    )
      throw new PlatformStorageError(
        "conflict",
        "Runtime 尚未确认执行已停止。",
      );
    await this.transaction(async (q) => {
      const changed = await q.change(
        "UPDATE task_run_links SET bridge_stop_requested=0,bridge_source_stopped=1,bridge_paused=1,bridge_control_revision=bridge_control_revision+1,bridge_error='',observed_schedule_revision=?,observed_schedule_status=?,observed_schedule_not_before=?,observed_schedule_interval_seconds=?,observed_thread_status=? WHERE tenant_id=? AND task_id=? AND run_number=? AND bridge_control_revision=? AND bridge_stop_requested=1 AND runtime_session_id=? AND runtime_schedule_id=? AND runtime_thread_id=?",
        [
          observed.schedule.revision,
          observed.schedule.status,
          observed.schedule.notBefore,
          observed.schedule.intervalSeconds,
          observed.thread.lifecycle,
          tenantId,
          request.taskId,
          request.runNumber,
          request.controlRevision,
          request.runtime.sessionId,
          request.runtime.scheduleId,
          request.runtime.threadId,
        ],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "执行控制已变化，请刷新后操作。",
        );
    });
  }

  private async replay(
    q: Query,
    actor: ResolvedActor,
    commandId: string,
    hash: string,
  ): Promise<string | null> {
    // Concurrent PostgreSQL retries must serialize before either checks the
    // receipt. SQLite already serializes writers with BEGIN IMMEDIATE.
    if (this.backend.kind === "postgres")
      await q.all(
        "SELECT pg_advisory_xact_lock(hashtextextended(?, 0)) AS locked",
        [`${actor.tenantId}:${commandId}`],
      );
    const row = (
      await q.all<{ request_hash: string; result_ref: string }>(
        "SELECT request_hash,result_ref FROM command_receipts WHERE tenant_id=? AND command_id=?",
        [actor.tenantId, commandId],
      )
    )[0];
    if (!row) return null;
    if (row.request_hash !== hash)
      throw new PlatformStorageError(
        "conflict",
        "这个操作标识已经用于另一项请求。",
      );
    return row.result_ref;
  }

  /** Check a committed result before consulting an external authority again. */
  private async priorReceipt(
    actor: ResolvedActor,
    commandId: string,
    hash: string,
  ): Promise<string | null> {
    return this.transaction(async (q) => {
      const row = (
        await q.all<{ request_hash: string; result_ref: string }>(
          "SELECT request_hash,result_ref FROM command_receipts WHERE tenant_id=? AND command_id=?",
          [actor.tenantId, commandId],
        )
      )[0];
      if (!row) return null;
      if (row.request_hash !== hash)
        throw new PlatformStorageError(
          "conflict",
          "这个操作标识已经用于另一项请求。",
        );
      return row.result_ref;
    }, "read");
  }

  private async receipt(
    q: Query,
    actor: ResolvedActor,
    commandId: string,
    hash: string,
    operation: string,
    resultRef: string,
    now: string,
    runtimeInputId = actor.runtimeInputId,
    bumpNavigation = true,
    navigationEffectsOverride?: readonly (keyof NavigationRevisions)[],
  ) {
    await q.change(
      "INSERT INTO command_receipts(tenant_id,command_id,request_hash,actor_principal_id,actor_actant_id,runtime_input_id,operation,result_ref,committed_at) VALUES(?,?,?,?,?,?,?,?,?)",
      [
        actor.tenantId,
        commandId,
        hash,
        actor.principalId,
        actor.actantId,
        runtimeInputId,
        operation,
        resultRef,
        now,
      ],
    );
    if (!bumpNavigation) return;
    await this.advanceNavigation(
      q,
      actor.tenantId,
      navigationEffectsOverride ?? this.navigationEffects(operation),
    );
    // Creation can make a previously inaccessible candidate readable without
    // invalidating every existing navigation cache, which retains its scope.
    if (operation === "create-project" || operation === "create-project-for-content")
      markSqlAccessChanged(q);
  }

  /** Archiving/restoring a project retains member read access and must not
   * advance `access_revision` or wipe active client projections. Only
   * deletion transitions (into or out of `deleted`) affect readable access. */
  private projectStateNavigationEffects(
    previousState: "active" | "archived" | "deleted",
    nextState: "active" | "archived" | "deleted",
  ): (keyof NavigationRevisions)[] {
    if (previousState !== "deleted" && nextState !== "deleted") {
      return ["projects", "conversations", "tasks", "content"];
    }
    return ["projects", "conversations", "tasks", "content", "access"];
  }

  /** Enumerate business effects, not event-name prefixes or outbox delivery.
   * The list is coupled to the committed write, so replay and rollback cannot
   * create a new invalidation revision. Runtime observations are independent. */
  private navigationEffects(operation: string): (keyof NavigationRevisions)[] {
    switch (operation) {
      case "create-project":
        return ["projects", "conversations"];
      case "create-project-for-content":
        return ["projects", "conversations", "content"];
      case "rename-project":
      case "update-project":
      case "upsert-project-app-link":
      case "remove-project-app-link":
        return ["projects"];
      case "change-project-state":
        return ["projects", "conversations", "tasks", "access"];
      case "start-conversation":
      case "update-conversation":
        return ["conversations"];
      case "ensure-channel-account":
      case "update-channel-account":
      case "delete-channel-account":
        return ["conversations", "channels"];
      case "claim-channel-account":
      case "regenerate-channel-claim":
        return ["channels"];
      case "create-task":
      case "revise-task":
      case "respond-task":
      case "comment-task":
      case "deliver-task":
      case "review-task":
      case "set-task-completed":
      case "reorder-task":
      case "reorder-task-selection":
      case "request-task-run":
        return ["tasks"];
      case "create-collaborator":
      case "update-collaborator":
        return ["conversations", "access"];
      case "revoke-collaborator":
      case "create-api-token":
      case "revoke-api-token":
      case "uninstall-ui-package":
      case "uninstall-cognitive-app":
        return ["access"];
      case "record-content":
      case "refresh-content":
      case "move-content":
      case "archive-content":
      case "unarchive-content":
      case "pin-content":
      case "unpin-content":
      case "star-content":
      case "unstar-content":
      case "purge-content":
      case "link-work":
      case "unlink-work":
      case "update-work-relation":
        return ["content"];
      case "publish-project-understanding":
      case "notifications-settings":
      case "notifications-read":
      case "install-ui-package":
      case "update-application-route":
        return [];
      default:
        throw new Error(`Platform 导航修订未定义操作影响：${operation}`);
    }
  }

  private async advanceNavigation(
    q: Query,
    tenantId: string,
    effects: readonly (keyof NavigationRevisions)[],
  ) {
    const columns = {
      projects: "projects_revision",
      conversations: "conversations_revision",
      tasks: "tasks_revision",
      access: "access_revision",
      channels: "channels_revision",
      content: "content_revision",
    } as const;
    const assignments = [
      "revision=revision+1",
      ...[...new Set(effects)].map(
        (effect) => `${columns[effect]}=${columns[effect]}+1`,
      ),
    ];
    const changed = await q.change(
      `UPDATE navigation_heads SET ${assignments.join(",")} WHERE tenant_id=?`,
      [tenantId],
    );
    if (changed !== 1)
      throw new PlatformStorageError(
        "conflict",
        "租户目录修订缺失，操作未提交。",
      );
    if (effects.includes("access")) markSqlAccessChanged(q);
  }

  private async agentHasPersonalCrossProjectScope(
    q: Query,
    actor: ResolvedActor,
  ): Promise<boolean> {
    if (
      actor.kind !== "agent" ||
      actor.runtimeTaskRun ||
      !actor.scopeProjectId
    )
      return false;
    const source = (
      await q.all<{
        kind: string;
        archived_at: string | null;
        deleted_at: string | null;
      }>(
        "SELECT kind,archived_at,deleted_at FROM projects WHERE tenant_id=? AND project_id=?",
        [actor.tenantId, actor.scopeProjectId],
      )
    )[0];
    return Boolean(
      source &&
        ["desk", "inbox", "dialogue"].includes(source.kind) &&
        !source.archived_at &&
        !source.deleted_at,
    );
  }

  private equalAudienceConditions(tableAlias: string): [string, string] {
    return [
      `NOT EXISTS (SELECT 1 FROM project_members sm WHERE sm.tenant_id=${tableAlias}.tenant_id AND sm.project_id=? AND NOT EXISTS (SELECT 1 FROM project_members tm WHERE tm.tenant_id=${tableAlias}.tenant_id AND tm.project_id=${tableAlias}.project_id AND tm.principal_id=sm.principal_id))`,
      `NOT EXISTS (SELECT 1 FROM project_members tm WHERE tm.tenant_id=${tableAlias}.tenant_id AND tm.project_id=${tableAlias}.project_id AND NOT EXISTS (SELECT 1 FROM project_members sm WHERE sm.tenant_id=${tableAlias}.tenant_id AND sm.project_id=? AND sm.principal_id=tm.principal_id))`,
    ];
  }

  /** A personal conversation may address another project only when it has
   * exactly the same live audience. A project-scoped input and a scheduled
   * task remain confined to their original project. Both memberships are
   * checked again by the caller for the requested read or write. */
  private async assertAgentInputScope(
    q: Query,
    actor: ResolvedActor,
    projectId: string,
    forWrite: boolean,
    executor?: PreparedExecutor,
  ) {
    if (
      actor.kind !== "agent" ||
      actor.scopeProjectId === undefined ||
      actor.scopeProjectId === projectId
    )
      return;
    const denied = () =>
      new PlatformStorageError(
        "forbidden",
        "Agent 操作超出原始输入的项目范围。",
      );
    if (actor.runtimeTaskRun) throw denied();
    const source = (
      await q.all<{
        kind: string;
        archived_at: string | null;
        deleted_at: string | null;
      }>(
        "SELECT kind,archived_at,deleted_at FROM projects WHERE tenant_id=? AND project_id=?",
        [actor.tenantId, actor.scopeProjectId],
      )
    )[0];
    if (
      !source ||
      !["desk", "inbox", "dialogue"].includes(source.kind) ||
      source.archived_at ||
      source.deleted_at
    )
      throw denied();
    if (forWrite)
      await this.lockProjectAudiences(q, actor.tenantId, [
        actor.scopeProjectId,
        projectId,
      ]);
    await this.assertProjectReader(q, actor, actor.scopeProjectId, executor);
    const [equal] = await q.all(
      `SELECT 1 AS allowed FROM projects p WHERE p.tenant_id=? AND p.project_id=?
       AND ${this.equalAudienceConditions("p").join(" AND ")}`,
      [actor.tenantId, projectId, actor.scopeProjectId, actor.scopeProjectId],
    );
    if (!equal)
      throw denied();
  }

  private async assertMember(
    q: Query,
    actor: ResolvedActor,
    projectId: string,
    forWrite = true,
    enforceInputScope = true,
    executor?: PreparedExecutor,
  ) {
    if (enforceInputScope)
      await this.assertAgentInputScope(q, actor, projectId, forWrite, executor);
    // A write must hold the project and membership rows until commit. A
    // concurrent archive or revocation must serialize after this command,
    // not slip between authorization and its business mutation. SQLite's
    // BEGIN IMMEDIATE provides the corresponding writer exclusion.
    const rows = await q.all(
      `SELECT 1 AS allowed FROM project_members m JOIN projects p ON p.tenant_id=m.tenant_id AND p.project_id=m.project_id WHERE m.tenant_id=? AND m.project_id=? AND m.principal_id=? AND p.deleted_at IS NULL AND p.archived_at IS NULL${forWrite && this.backend.kind === "postgres" ? " FOR SHARE OF m,p" : ""}`,
      [actor.tenantId, projectId, actor.principalId],
    );
    if (!rows.length)
      throw new PlatformStorageError("forbidden", "无权访问这个项目。");
    if (forWrite) await this.assertProjectNotRetiring(q, actor, projectId);
    await this.assertAgentExecutorMember(
      q,
      actor,
      projectId,
      forWrite,
      executor,
    );
  }

  private async assertProjectNotRetiring(
    q: Query,
    actor: ResolvedActor,
    projectId: string,
  ) {
    const rows = await q.all(
      "SELECT 1 AS pending FROM project_retirements WHERE tenant_id=? AND project_id=?",
      [actor.tenantId, projectId],
    );
    if (rows.length)
      throw new PlatformStorageError(
        "conflict",
        "项目正在归档或删除，暂不能继续写入。",
      );
  }

  /** Audience equality must not race a member insert or revocation. Lock
   * parent rows in stable order before reading either membership set; FK
   * checks on membership writes then wait for this transaction to finish. */
  private async lockProjectAudiences(
    q: Query,
    tenantId: string,
    projectIds: string[],
  ) {
    if (this.backend.kind !== "postgres") return;
    for (const projectId of [...new Set(projectIds)].sort()) {
      const rows = await q.all(
        "SELECT project_id FROM projects WHERE tenant_id=? AND project_id=? FOR UPDATE",
        [tenantId, projectId],
      );
      if (!rows.length)
        throw new PlatformStorageError("not_found", "目标项目不存在。");
    }
  }

  private async assertAgentExecutorMember(
    q: Query,
    actor: ResolvedActor,
    projectId: string,
    forWrite = false,
    preparedExecutor?: PreparedExecutor,
  ) {
    if (actor.kind !== "agent") return;
    if (
      preparedExecutor &&
      (preparedExecutor.tenantId !== actor.tenantId ||
        preparedExecutor.actantId !== actor.actantId)
    )
      throw new PlatformStorageError(
        "forbidden",
        "预检 Agent 身份与当前操作不符。",
      );
    const executor =
      preparedExecutor ??
      (await this.capabilities.resolveActant({
        tenantId: actor.tenantId,
        actantId: actor.actantId,
      }));
    if (!executor || executor.kind !== "agent")
      throw new PlatformStorageError("forbidden", "Agent 执行身份已失效。");
    const membership = await q.all(
      `SELECT 1 AS allowed FROM project_members WHERE tenant_id=? AND project_id=? AND principal_id=?${forWrite && this.backend.kind === "postgres" ? " FOR SHARE" : ""}`,
      [actor.tenantId, projectId, executor.principalId],
    );
    if (!membership.length)
      throw new PlatformStorageError(
        "forbidden",
        "Agent 已不在原始输入所属项目中。",
      );
  }

  private async isPersonalForegroundScope(
    q: Query,
    actor: ResolvedActor,
    projectId?: string,
  ): Promise<boolean> {
    if (
      actor.kind !== "agent" ||
      actor.runtimeTaskRun ||
      !actor.scopeProjectId ||
      (projectId !== undefined && projectId !== actor.scopeProjectId)
    )
      return false;
    const source = (
      await q.all<{
        kind: string;
        archived_at: string | null;
        deleted_at: string | null;
      }>(
        "SELECT kind,archived_at,deleted_at FROM projects WHERE tenant_id=? AND project_id=?",
        [actor.tenantId, actor.scopeProjectId],
      )
    )[0];
    return (
      !!source &&
      ["desk", "inbox", "dialogue"].includes(source.kind) &&
      !source.archived_at &&
      !source.deleted_at
    );
  }

  private collaboratorOf(actor: ResolvedActor): CollaboratorGrant | null {
    return actor.collaborator ?? null;
  }

  private assertCollaboratorScope(
    grant: CollaboratorGrant,
    scope: CollaboratorScope,
  ) {
    if (!grant.scopes.includes(scope))
      throw new PlatformStorageError("forbidden", `协作者缺少 ${scope} 权限。`);
  }

  private collaboratorProjectAllowed(
    grant: CollaboratorGrant,
    projectId: string,
  ): boolean {
    if (grant.projectAccess === "all") return true;
    if (grant.projectAccess === "selected")
      return grant.projectIds.includes(projectId);
    return false;
  }

  private async assertCollaboratorAgentExecutor(
    q: Query,
    actor: ResolvedActor,
    grant: CollaboratorGrant,
    executor?: PreparedExecutor,
  ) {
    if (actor.kind !== "agent") return;
    if (!actor.scopeProjectId)
      throw new PlatformStorageError(
        "forbidden",
        "Agent 缺少原始输入的对话空间范围。",
      );
    if (
      executor &&
      (executor.tenantId !== actor.tenantId || executor.actantId !== actor.actantId)
    )
      throw new PlatformStorageError("forbidden", "预检 Agent 身份与当前操作不符。");
    const resolved =
      executor ??
      (await this.capabilities.resolveActant({
        tenantId: actor.tenantId,
        actantId: actor.actantId,
      }));
    if (!resolved || resolved.kind !== "agent")
      throw new PlatformStorageError("forbidden", "Agent 执行身份已失效。");
    const scopeMembers = await q.all<{ principal_id: string }>(
      "SELECT principal_id FROM project_members WHERE tenant_id=? AND project_id=?",
      [actor.tenantId, actor.scopeProjectId],
    );
    const memberSet = new Set(scopeMembers.map((row) => row.principal_id));
    if (!memberSet.has(resolved.principalId) || !memberSet.has(grant.ownerPrincipalId))
      throw new PlatformStorageError(
        "forbidden",
        "Agent 已不在协作者主人的对话空间内。",
      );
  }

  private async assertCollaboratorProjectReader(
    q: Query,
    actor: ResolvedActor,
    grant: CollaboratorGrant,
    projectId: string,
    executor?: PreparedExecutor,
  ) {
    this.assertCollaboratorScope(grant, "projects:read");
    await this.assertCollaboratorAgentExecutor(q, actor, grant, executor);
    const proj = (
      await q.all<{ kind: string; deleted_at: string | null }>(
        "SELECT kind,deleted_at FROM projects WHERE tenant_id=? AND project_id=?",
        [actor.tenantId, projectId],
      )
    )[0];
    if (!proj || proj.deleted_at !== null)
      throw new PlatformStorageError("not_found", "项目不存在。");
    if (proj.kind !== "project" || !this.collaboratorProjectAllowed(grant, projectId))
      throw new PlatformStorageError("forbidden", "协作者无权访问这个项目。");
    const membership = await q.all(
      "SELECT 1 AS allowed FROM project_members WHERE tenant_id=? AND project_id=? AND principal_id=?",
      [actor.tenantId, projectId, grant.ownerPrincipalId],
    );
    if (!membership.length)
      throw new PlatformStorageError("forbidden", "无权访问这个项目。");
  }

  private collaboratorLinkedContentSql(contentAlias = "c"): string {
    return `(EXISTS (SELECT 1 FROM tasks tk JOIN task_version_refs r ON r.tenant_id=tk.tenant_id AND r.task_id=tk.task_id AND r.revision=tk.revision WHERE tk.tenant_id=${contentAlias}.tenant_id AND tk.deleted_at IS NULL AND tk.assignee_id=? AND r.ref_id=${contentAlias}.content_id) OR EXISTS (SELECT 1 FROM work_relations wr JOIN tasks tk ON tk.tenant_id=wr.tenant_id AND tk.deleted_at IS NULL AND tk.assignee_id=? AND (tk.task_id=wr.source_task_id OR tk.task_id=wr.target_task_id) WHERE wr.tenant_id=${contentAlias}.tenant_id AND (wr.source_content_id=${contentAlias}.content_id OR wr.target_content_id=${contentAlias}.content_id)))`;
  }

  private async isContentLinkedToCollaboratorTask(
    q: Query,
    tenantId: string,
    actantId: string,
    contentId: string,
  ): Promise<boolean> {
    const linked = await q.all(
      "SELECT 1 AS allowed FROM tasks tk JOIN task_version_refs r ON r.tenant_id=tk.tenant_id AND r.task_id=tk.task_id AND r.revision=tk.revision WHERE tk.tenant_id=? AND tk.deleted_at IS NULL AND tk.assignee_id=? AND r.ref_id=? LIMIT 1",
      [tenantId, actantId, contentId],
    );
    if (linked.length) return true;
    const related = await q.all(
      "SELECT 1 AS allowed FROM work_relations wr JOIN tasks tk ON tk.tenant_id=wr.tenant_id AND tk.deleted_at IS NULL AND tk.assignee_id=? AND (tk.task_id=wr.source_task_id OR tk.task_id=wr.target_task_id) WHERE wr.tenant_id=? AND (wr.source_content_id=? OR wr.target_content_id=?) LIMIT 1",
      [actantId, tenantId, contentId, contentId],
    );
    return related.length > 0;
  }

  private collaboratorTaskWhere(
    grant: CollaboratorGrant,
    projectAlias = "p",
    taskAlias = "t",
  ): { sql: string; values: Scalar[] } | null {
    const branches: string[] = [];
    const values: Scalar[] = [];
    if (grant.projectAccess === "all") {
      branches.push(`${projectAlias}.kind='project'`);
    } else if (
      grant.projectAccess === "selected" &&
      grant.projectIds.length > 0
    ) {
      branches.push(
        `(${projectAlias}.kind='project' AND ${projectAlias}.project_id IN (${grant.projectIds.map(() => "?").join(",")}))`,
      );
      values.push(...grant.projectIds);
    }
    if (grant.unfiledTaskAccess !== "none" && grant.projectAccess !== "all") {
      branches.push(
        `(${projectAlias}.kind='project' AND (${taskAlias}.assignee_id=? OR ${taskAlias}.created_by_actant_id=?))`,
      );
      values.push(grant.actantId, grant.actantId);
    }
    if (grant.unfiledTaskAccess === "all") {
      branches.push(
        `(${projectAlias}.kind IN ('inbox','desk') AND ${projectAlias}.owner_principal_id=?)`,
      );
      values.push(grant.ownerPrincipalId);
    } else if (grant.unfiledTaskAccess === "assigned") {
      branches.push(
        `(${projectAlias}.kind IN ('inbox','desk') AND ${projectAlias}.owner_principal_id=? AND (${taskAlias}.assignee_id=? OR ${taskAlias}.created_by_actant_id=?))`,
      );
      values.push(grant.ownerPrincipalId, grant.actantId, grant.actantId);
    }
    if (!branches.length) return null;
    return { sql: `(${branches.join(" OR ")})`, values };
  }

  private collaboratorContentWhere(
    grant: CollaboratorGrant,
    projectAlias = "p",
    contentAlias = "c",
  ): { sql: string; values: Scalar[] } | null {
    const branches: string[] = [];
    const values: Scalar[] = [];
    if (grant.projectAccess === "all") {
      branches.push(`${projectAlias}.kind='project'`);
    } else if (
      grant.projectAccess === "selected" &&
      grant.projectIds.length > 0
    ) {
      branches.push(
        `(${projectAlias}.kind='project' AND ${projectAlias}.project_id IN (${grant.projectIds.map(() => "?").join(",")}))`,
      );
      values.push(...grant.projectIds);
    }
    if (grant.unfiledDocAccess !== "none" && grant.projectAccess !== "all") {
      branches.push(
        `(${projectAlias}.kind='project' AND ${this.collaboratorLinkedContentSql(contentAlias)})`,
      );
      values.push(grant.actantId, grant.actantId);
    }
    if (grant.unfiledDocAccess === "read" || grant.unfiledDocAccess === "write") {
      branches.push(
        `(${projectAlias}.kind='desk' AND ${projectAlias}.owner_principal_id=?)`,
      );
      values.push(grant.ownerPrincipalId);
    } else if (grant.unfiledDocAccess === "linked") {
      branches.push(
        `(${projectAlias}.kind='desk' AND ${projectAlias}.owner_principal_id=? AND ${this.collaboratorLinkedContentSql(contentAlias)})`,
      );
      values.push(grant.ownerPrincipalId, grant.actantId, grant.actantId);
    }
    if (!branches.length) return null;
    return { sql: `(${branches.join(" OR ")})`, values };
  }

  private async assertTaskReader(
    q: Query,
    actor: ResolvedActor,
    task: {
      project_id: string;
      assignee_id: string | null;
      created_by_actant_id?: string | null;
    },
  ) {
    const grant = this.collaboratorOf(actor);
    if (!grant) {
      await this.assertProjectReader(q, actor, task.project_id);
      return;
    }
    this.assertCollaboratorScope(grant, "tasks:read");
    await this.assertCollaboratorAgentExecutor(q, actor, grant);
    const proj = (
      await q.all<{
        kind: string;
        owner_principal_id: string | null;
        deleted_at: string | null;
      }>(
        "SELECT kind,owner_principal_id,deleted_at FROM projects WHERE tenant_id=? AND project_id=?",
        [actor.tenantId, task.project_id],
      )
    )[0];
    if (!proj || proj.deleted_at !== null)
      throw new PlatformStorageError("not_found", "项目不存在。");
    const membership = await q.all(
      "SELECT 1 AS allowed FROM project_members WHERE tenant_id=? AND project_id=? AND principal_id=?",
      [actor.tenantId, task.project_id, grant.ownerPrincipalId],
    );
    if (!membership.length)
      throw new PlatformStorageError("forbidden", "无权访问这件事项。");
    const matchesOwner =
      task.assignee_id === grant.actantId ||
      task.created_by_actant_id === grant.actantId;
    if (proj.kind === "project") {
      if (
        this.collaboratorProjectAllowed(grant, task.project_id) ||
        (grant.unfiledTaskAccess !== "none" && matchesOwner)
      )
        return;
      throw new PlatformStorageError("forbidden", "协作者无权访问这个项目。");
    }
    if (
      (proj.kind === "inbox" || proj.kind === "desk") &&
      proj.owner_principal_id === grant.ownerPrincipalId
    ) {
      if (
        grant.unfiledTaskAccess === "all" ||
        (grant.unfiledTaskAccess === "assigned" && matchesOwner)
      )
        return;
    }
    throw new PlatformStorageError("forbidden", "协作者无权查看这件事项。");
  }

  private async assertCollaboratorTaskWrite(
    q: Query,
    actor: ResolvedActor,
    grant: CollaboratorGrant,
    projectId: string,
    mode: "create" | "revise" | "comment" | "deliver",
    existingAssigneeId?: string | null,
    forWrite = true,
    existingCreatedByActantId?: string | null,
  ) {
    this.assertCollaboratorScope(
      grant,
      mode === "comment"
        ? "tasks:comment"
        : mode === "deliver"
          ? "tasks:deliver"
          : "tasks:write",
    );
    await this.assertCollaboratorAgentExecutor(q, actor, grant);
    const rows = await q.all<{
      kind: string;
      owner_principal_id: string | null;
    }>(
      `SELECT p.kind,p.owner_principal_id FROM project_members m JOIN projects p ON p.tenant_id=m.tenant_id AND p.project_id=m.project_id WHERE m.tenant_id=? AND m.project_id=? AND m.principal_id=? AND p.deleted_at IS NULL AND p.archived_at IS NULL${forWrite && this.backend.kind === "postgres" ? " FOR SHARE OF m,p" : ""}`,
      [actor.tenantId, projectId, grant.ownerPrincipalId],
    );
    const proj = rows[0];
    if (!proj) throw new PlatformStorageError("forbidden", "无权访问这个项目。");
    if (forWrite) await this.assertProjectNotRetiring(q, actor, projectId);
    const matchesOwner =
      existingAssigneeId === grant.actantId ||
      (mode !== "deliver" && existingCreatedByActantId === grant.actantId);
    if (proj.kind === "project") {
      if (this.collaboratorProjectAllowed(grant, projectId)) return;
      if (grant.unfiledTaskAccess !== "none" && mode !== "create" && matchesOwner)
        return;
      throw new PlatformStorageError("forbidden", "协作者无权访问这个项目。");
    }
    if (
      (proj.kind === "inbox" || proj.kind === "desk") &&
      proj.owner_principal_id === grant.ownerPrincipalId
    ) {
      if (mode === "create" || mode === "revise") {
        if (grant.unfiledTaskAccess === "none")
          throw new PlatformStorageError("forbidden", "协作者无权操作无项目事项。");
        if (
          mode === "revise" &&
          grant.unfiledTaskAccess === "assigned" &&
          !matchesOwner
        )
          throw new PlatformStorageError(
            "forbidden",
            "协作者只能修改指派给自己或由自己创建的无项目事项。",
          );
        return;
      }
      if (
        grant.unfiledTaskAccess === "all" ||
        (grant.unfiledTaskAccess === "assigned" && matchesOwner)
      )
        return;
    }
    throw new PlatformStorageError("forbidden", "协作者无权操作这件事项。");
  }

  private async assertCollaboratorContentProjectAllowed(
    q: Query,
    actor: ResolvedActor,
    grant: CollaboratorGrant,
    projectId: string,
    forWrite: boolean,
  ) {
    this.assertCollaboratorScope(grant, forWrite ? "docs:write" : "docs:read");
    await this.assertCollaboratorAgentExecutor(q, actor, grant);
    const rows = await q.all<{
      kind: string;
      owner_principal_id: string | null;
      archived_at: string | null;
    }>(
      `SELECT p.kind,p.owner_principal_id,p.archived_at FROM project_members m JOIN projects p ON p.tenant_id=m.tenant_id AND p.project_id=m.project_id WHERE m.tenant_id=? AND m.project_id=? AND m.principal_id=? AND p.deleted_at IS NULL`,
      [actor.tenantId, projectId, grant.ownerPrincipalId],
    );
    const proj = rows[0];
    if (!proj) throw new PlatformStorageError("forbidden", "无权访问这个项目。");
    if (forWrite) {
      if (proj.archived_at !== null)
        throw new PlatformStorageError("forbidden", "已归档项目不能写入资料。");
      await this.assertProjectNotRetiring(q, actor, projectId);
    }
    if (proj.kind === "project") {
      if (!this.collaboratorProjectAllowed(grant, projectId))
        throw new PlatformStorageError("forbidden", "协作者无权访问这个项目。");
      return proj;
    }
    if (proj.kind === "desk" && proj.owner_principal_id === grant.ownerPrincipalId) {
      if (forWrite && grant.unfiledDocAccess !== "write")
        throw new PlatformStorageError("forbidden", "协作者无权写入未归项目资料。");
      if (!forWrite && grant.unfiledDocAccess === "none")
        throw new PlatformStorageError("forbidden", "协作者无权读取未归项目资料。");
      return proj;
    }
    throw new PlatformStorageError("forbidden", "协作者无权访问该空间资料。");
  }

  private async assertCollaboratorContentAccess(
    q: Query,
    actor: ResolvedActor,
    grant: CollaboratorGrant,
    contentId: string,
    projectId: string,
    operation: "read" | "write",
    executor?: PreparedExecutor,
  ) {
    if (operation === "write") {
      if (executor)
        await this.assertCollaboratorAgentExecutor(q, actor, grant, executor);
      await this.assertCollaboratorContentProjectAllowed(
        q,
        actor,
        grant,
        projectId,
        true,
      );
      return;
    }
    this.assertCollaboratorScope(grant, "docs:read");
    await this.assertCollaboratorAgentExecutor(q, actor, grant, executor);
    const rows = await q.all<{
      kind: string;
      owner_principal_id: string | null;
    }>(
      "SELECT p.kind,p.owner_principal_id FROM project_members m JOIN projects p ON p.tenant_id=m.tenant_id AND p.project_id=m.project_id WHERE m.tenant_id=? AND m.project_id=? AND m.principal_id=? AND p.deleted_at IS NULL",
      [actor.tenantId, projectId, grant.ownerPrincipalId],
    );
    const proj = rows[0];
    if (!proj) throw new PlatformStorageError("forbidden", "无权访问这个项目。");
    if (proj.kind === "project") {
      if (this.collaboratorProjectAllowed(grant, projectId)) return;
      if (
        grant.unfiledDocAccess !== "none" &&
        (await this.isContentLinkedToCollaboratorTask(
          q,
          actor.tenantId,
          grant.actantId,
          contentId,
        ))
      )
        return;
      throw new PlatformStorageError("forbidden", "协作者无权访问这个项目。");
    }
    if (proj.kind === "desk" && proj.owner_principal_id === grant.ownerPrincipalId) {
      if (grant.unfiledDocAccess === "none")
        throw new PlatformStorageError("forbidden", "协作者无权读取未归项目资料。");
      if (grant.unfiledDocAccess === "linked") {
        const isLinked = await this.isContentLinkedToCollaboratorTask(
          q,
          actor.tenantId,
          grant.actantId,
          contentId,
        );
        if (!isLinked)
          throw new PlatformStorageError("forbidden", "协作者只能访问与指派事项关联的未归项目资料。");
      }
      return;
    }
    throw new PlatformStorageError("forbidden", "协作者无权访问该空间资料。");
  }

  private async assertTaskAssigneeAllowed(
    q: Query,
    actor: ResolvedActor,
    projectId: string,
    assignee: { principalId: string; kind: "human" | "agent" },
  ) {
    if (assignee.principalId.startsWith("collab_")) {
      const ownerPrincipalId =
        this.collaboratorOf(actor)?.ownerPrincipalId ?? actor.principalId;
      const rows = await q.all(
        "SELECT 1 AS allowed FROM collaborators WHERE tenant_id=? AND principal_id=? AND owner_principal_id=? AND status='active' AND revoked_at IS NULL LIMIT 1",
        [actor.tenantId, assignee.principalId, ownerPrincipalId],
      );
      if (!rows.length)
        throw new PlatformStorageError("forbidden", "协作者不可用或不属于当前工作区。");
      return;
    }
    const membership = await q.all(
      "SELECT 1 AS assigned FROM project_members WHERE tenant_id=? AND project_id=? AND principal_id=?",
      [actor.tenantId, projectId, assignee.principalId],
    );
    if (!membership.length)
      throw new PlatformStorageError("forbidden", "负责人不在这个项目中。");
  }

  /** Retired projects remain visible to members for recovery, but never
   * satisfy assertMember's active-work authorization. */
  private async assertProjectReader(
    q: Query,
    actor: ResolvedActor,
    projectId: string,
    executor?: PreparedExecutor,
  ) {
    const grant = this.collaboratorOf(actor);
    if (grant) {
      await this.assertCollaboratorProjectReader(q, actor, grant, projectId, executor);
      return;
    }
    await this.assertAgentInputScope(q, actor, projectId, false, executor);
    const membership = await q.all(
      "SELECT 1 AS allowed FROM project_members WHERE tenant_id=? AND project_id=? AND principal_id=?",
      [actor.tenantId, projectId, actor.principalId],
    );
    if (!membership.length)
      throw new PlatformStorageError("forbidden", "无权访问这个项目。");
    await this.assertAgentExecutorMember(q, actor, projectId, false, executor);
  }

  /** Before the first input is committed, only the project and recipient can
   * be checked. The Runtime outbox holds the input but must not dispatch it
   * until startConversation has committed the matching receipt.
   */
  async authorizeConversationStart(
    access: PlatformActor,
    request: {
      projectId: string;
      conversationId: string;
      targetActantId: string;
      firstInputId: string;
    },
  ): Promise<{ sharedDefault: false; contextMode: "shared" | "isolated" }> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有用户可以开始项目对话。");
    for (const value of [
      request.projectId,
      request.conversationId,
      request.targetActantId,
      request.firstInputId,
    ])
      requireId(value, "对话标识");
    if (request.conversationId === request.projectId)
      throw new PlatformStorageError("invalid", "新对话需要独立标识。");
    const target = await this.capabilities.resolveActant({
      tenantId: actor.tenantId,
      actantId: request.targetActantId,
    });
    if (!target)
      throw new PlatformStorageError("forbidden", "接收者身份已失效。");
    return this.transaction(async (q) => {
      await this.assertMember(q, actor, request.projectId, false);
      await this.assertProjectNotRetiring(q, actor, request.projectId);
      const project = (
        await q.all<{ kind: string; context_mode: string | null }>(
          "SELECT kind,context_mode FROM projects WHERE tenant_id=? AND project_id=?",
          [actor.tenantId, request.projectId],
        )
      )[0];
      if (project?.kind !== "project")
        throw new PlatformStorageError(
          "forbidden",
          "只能在项目内开始命名对话。",
        );
      const contextMode =
        project.context_mode === "isolated" ? "isolated" : "shared";
      const membership = await q.all(
        "SELECT 1 AS allowed FROM project_members WHERE tenant_id=? AND project_id=? AND principal_id=?",
        [actor.tenantId, request.projectId, target.principalId],
      );
      if (!membership.length)
        throw new PlatformStorageError("forbidden", "接收者不在项目范围内。");
      const existing = (
        await q.all<{ project_id: string; kind: string }>(
          "SELECT project_id,kind FROM conversations WHERE tenant_id=? AND conversation_id=?",
          [actor.tenantId, request.conversationId],
        )
      )[0];
      if (existing) {
        const receipt = (
          await q.all<{
            operation: string;
            result_ref: string;
            runtime_input_id: string | null;
            actor_principal_id: string;
            actor_actant_id: string;
          }>(
            "SELECT operation,result_ref,runtime_input_id,actor_principal_id,actor_actant_id FROM command_receipts WHERE tenant_id=? AND command_id=?",
            [actor.tenantId, request.firstInputId],
          )
        )[0];
        if (
          existing.project_id !== request.projectId ||
          existing.kind !== "named" ||
          receipt?.operation !== "start-conversation" ||
          receipt.result_ref !== request.conversationId ||
          receipt.runtime_input_id !== request.firstInputId ||
          receipt.actor_principal_id !== actor.principalId ||
          receipt.actor_actant_id !== actor.actantId
        )
          throw new PlatformStorageError("conflict", "对话标识已经被使用。");
      }
      return { sharedDefault: false as const, contextMode };
    }, "read");
  }

  /** Authorize the work scope and conversation route of a Human input. The
   * Runtime owns the message itself; Platform never stores its body. Recheck
   * this route immediately before a queued message is sent to Runtime.
   */
  async authorizeMessageRoute(
    access: PlatformActor,
    request: {
      projectId: string;
      conversationId: string;
      targetActantId: string;
      firstInputId?: string;
    },
  ): Promise<{ sharedDefault: boolean; contextMode: "shared" | "isolated" }> {
    const actor = await this.authorize(access);
    const grant = actor.kind === "collaborator" ? actor.collaborator : undefined;
    if (actor.kind !== "human" && !grant)
      throw new PlatformStorageError("forbidden", "只有用户可以发送这条消息。");
    requireId(request.projectId, "项目标识");
    requireId(request.conversationId, "对话标识");
    requireId(request.targetActantId, "接收者标识");
    const target = await this.capabilities.resolveActant({
      tenantId: actor.tenantId,
      actantId: request.targetActantId,
    });
    if (!target)
      throw new PlatformStorageError("forbidden", "接收者身份已失效。");
    if (grant) {
      this.assertCollaboratorScope(grant, "chat:send");
      if (request.conversationId !== grant.conversationId)
        throw new PlatformStorageError("forbidden", "协作者只能发送到自己的专属对话。");
      if (request.firstInputId)
        throw new PlatformStorageError("forbidden", "协作者不能新建命名对话。");
      if (target.kind !== "agent")
        throw new PlatformStorageError("forbidden", "协作者专属对话只能发送给智能体。");
      return this.transaction(async (q) => {
        const rows = await q.all<{
          project_id: string;
          kind: string;
          conversation_kind: string;
          owner_principal_id: string;
          archived_at: string | null;
          deleted_at: string | null;
        }>(
          "SELECT c.project_id,c.kind AS conversation_kind,p.kind,p.owner_principal_id,c.archived_at,p.deleted_at FROM conversations c JOIN projects p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id WHERE c.tenant_id=? AND c.conversation_id=?",
          [actor.tenantId, request.conversationId],
        );
        const conversation = rows[0];
        if (
          !conversation ||
          conversation.archived_at !== null ||
          conversation.deleted_at !== null ||
          conversation.project_id !== request.projectId ||
          conversation.owner_principal_id !== grant.ownerPrincipalId
        )
          throw new PlatformStorageError("forbidden", "协作者专属对话不可用。");
        await this.assertProjectNotRetiring(q, actor, request.projectId);
        const memberships = await q.all<{ principal_id: string }>(
          "SELECT principal_id FROM project_members WHERE tenant_id=? AND project_id=? AND principal_id IN (?,?)",
          [actor.tenantId, request.projectId, grant.ownerPrincipalId, target.principalId],
        );
        const memberSet = new Set(memberships.map((r) => r.principal_id));
        if (!memberSet.has(grant.ownerPrincipalId) || !memberSet.has(target.principalId))
          throw new PlatformStorageError("forbidden", "接收者不在对话范围内。");
        return { sharedDefault: false, contextMode: grant.contextSharing };
      }, "read");
    }
    return this.transaction(async (q) => {
      await this.assertMember(q, actor, request.projectId, false);
      await this.assertProjectNotRetiring(q, actor, request.projectId);
      const rows = await q.all<{
        project_id: string;
        kind: string;
        context_mode: string | null;
        conversation_kind: string;
        owner_principal_id: string;
        archived_at: string | null;
        deleted_at: string | null;
      }>(
        "SELECT c.project_id,c.kind AS conversation_kind,p.kind,p.context_mode,p.owner_principal_id,c.archived_at,p.deleted_at FROM conversations c JOIN projects p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id WHERE c.tenant_id=? AND c.conversation_id=?",
        [actor.tenantId, request.conversationId],
      );
      const conversation = rows[0];
      if (
        !conversation ||
        conversation.archived_at !== null ||
        conversation.deleted_at !== null
      )
        throw new PlatformStorageError(
          "conflict",
          "对话不可发送，请刷新后重试。",
        );
      const sharedDefault =
        conversation.kind === "dialogue" &&
        conversation.owner_principal_id === actor.principalId &&
        request.conversationId === conversation.project_id;
      if (conversation.project_id !== request.projectId && !sharedDefault)
        throw new PlatformStorageError("forbidden", "对话不属于这个项目。");
      let targetContextMode: "shared" | "isolated" =
        conversation.context_mode === "isolated" ? "isolated" : "shared";
      if (conversation.project_id !== request.projectId) {
        const targetProject = (
          await q.all<{ context_mode: string | null }>(
            "SELECT context_mode FROM projects WHERE tenant_id=? AND project_id=?",
            [actor.tenantId, request.projectId],
          )
        )[0];
        targetContextMode =
          targetProject?.context_mode === "isolated" ? "isolated" : "shared";
        if (sharedDefault && targetContextMode === "isolated")
          throw new PlatformStorageError(
            "forbidden",
            "此项目已启用独立上下文，请使用项目内对话。",
          );
      }
      if (
        conversation.kind === "dialogue" &&
        conversation.conversation_kind === "named" &&
        conversation.owner_principal_id !== actor.principalId
      )
        throw new PlatformStorageError("forbidden", "无权发送到这个通道对话。");
      if (
        conversation.kind === "dialogue" &&
        conversation.conversation_kind === "named"
      ) {
        const collabRow = (
          await q.all<{ context_sharing: string }>(
            "SELECT context_sharing FROM collaborators WHERE tenant_id=? AND conversation_id=? AND status='active' AND revoked_at IS NULL LIMIT 1",
            [actor.tenantId, request.conversationId],
          )
        )[0];
        if (collabRow) {
          targetContextMode =
            collabRow.context_sharing === "isolated" ? "isolated" : "shared";
        }
      }
      if (request.firstInputId) {
        const first = (
          await q.all<{
            operation: string;
            result_ref: string;
            runtime_input_id: string | null;
            actor_principal_id: string;
            actor_actant_id: string;
          }>(
            "SELECT operation,result_ref,runtime_input_id,actor_principal_id,actor_actant_id FROM command_receipts WHERE tenant_id=? AND command_id=?",
            [actor.tenantId, request.firstInputId],
          )
        )[0];
        if (
          conversation.kind !== "project" ||
          conversation.conversation_kind !== "named" ||
          sharedDefault ||
          first?.operation !== "start-conversation" ||
          first.result_ref !== request.conversationId ||
          first.runtime_input_id !== request.firstInputId ||
          first.actor_principal_id !== actor.principalId ||
          first.actor_actant_id !== actor.actantId
        )
          throw new PlatformStorageError(
            "conflict",
            "首条消息尚未绑定到这个对话。",
          );
      }
      if (sharedDefault)
        await this.assertMember(q, actor, conversation.project_id, false);
      const memberships = await q.all(
        "SELECT project_id FROM project_members WHERE tenant_id=? AND principal_id=? AND project_id IN (?,?)",
        [
          actor.tenantId,
          target.principalId,
          request.projectId,
          conversation.project_id,
        ],
      );
      if (
        !memberships.some((row) => row.project_id === request.projectId) ||
        (sharedDefault &&
          !memberships.some(
            (row) => row.project_id === conversation.project_id,
          ))
      )
        throw new PlatformStorageError("forbidden", "接收者不在对话范围内。");
      return { sharedDefault, contextMode: targetContextMode };
    }, "read");
  }

  /** Read authorization is independent of write admission: archived projects
   * and conversations remain readable to their current members. A personal
   * default conversation may span projects, but only for its Human owner.
   */
  async authorizeConversationRead(
    access: PlatformActor,
    request: { projectId: string; conversationId: string },
  ): Promise<{
    personalDefault: boolean;
    projectIds: string[];
    contextMode: "shared" | "isolated";
  }> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human" && actor.kind !== "collaborator")
      throw new PlatformStorageError("forbidden", "只有用户可以读取这段对话。");
    return this.conversationReadGrant(actor, request);
  }

  /** Host-only: the conversation must come from the verified Runtime input,
   * never a model-selected target. Agent and initiating Human memberships are
   * both rechecked, including equal-audience cross-space read boundaries. */
  async authorizeAgentConversationRead(
    access: PlatformActor,
    request: { projectId: string; conversationId: string },
  ): Promise<{
    personalDefault: boolean;
    projectIds: string[];
    contextMode: "shared" | "isolated";
  }> {
    const actor = await this.authorize(access);
    if (
      actor.kind !== "agent" ||
      !actor.runtimeInputId ||
      actor.runtimeTaskRun ||
      actor.scopeProjectId !== request.projectId
    )
      throw new PlatformStorageError(
        "forbidden",
        "查找对话需要本次原始输入的 Agent 身份。",
      );
    return this.conversationReadGrant(actor, request);
  }

  private async conversationReadGrant(
    actor: ResolvedActor,
    request: { projectId: string; conversationId: string },
  ): Promise<{
    personalDefault: boolean;
    projectIds: string[];
    contextMode: "shared" | "isolated";
  }> {
    requireId(request.projectId, "项目标识");
    requireId(request.conversationId, "对话标识");
    const grant = this.collaboratorOf(actor);
    if (grant && actor.kind === "collaborator") {
      this.assertCollaboratorScope(grant, "chat:read");
      if (request.conversationId !== grant.conversationId)
        throw new PlatformStorageError("forbidden", "协作者只能读取自己的专属对话。");
      return this.transaction(async (q) => {
        const rows = await q.all<{
          project_id: string;
          owner_principal_id: string | null;
          deleted_at: string | null;
        }>(
          "SELECT c.project_id,p.owner_principal_id,p.deleted_at FROM conversations c JOIN projects p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id WHERE c.tenant_id=? AND c.conversation_id=?",
          [actor.tenantId, request.conversationId],
        );
        const conv = rows[0];
        if (!conv || conv.deleted_at !== null)
          throw new PlatformStorageError("not_found", "对话不存在。");
        if (
          conv.project_id !== request.projectId ||
          conv.owner_principal_id !== grant.ownerPrincipalId
        )
          throw new PlatformStorageError("forbidden", "无权读取这个专属对话。");
        return {
          personalDefault: false,
          projectIds: [request.projectId],
          contextMode: grant.contextSharing,
        };
      }, "read");
    }
    return this.transaction(async (q) => {
      await this.assertProjectReader(q, actor, request.projectId);
      const rows = await q.all<{
        project_id: string;
        kind: string;
        context_mode: string | null;
        conversation_kind: string;
        owner_principal_id: string | null;
      }>(
        "SELECT c.project_id,c.kind AS conversation_kind,p.kind,p.context_mode,p.owner_principal_id FROM conversations c JOIN projects p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id WHERE c.tenant_id=? AND c.conversation_id=?",
        [actor.tenantId, request.conversationId],
      );
      const conversation = rows[0];
      if (!conversation)
        throw new PlatformStorageError("not_found", "对话不存在。");
      let targetContextMode: "shared" | "isolated" =
        conversation.context_mode === "isolated" ? "isolated" : "shared";
      if (conversation.project_id !== request.projectId) {
        const targetProject = (
          await q.all<{ context_mode: string | null }>(
            "SELECT context_mode FROM projects WHERE tenant_id=? AND project_id=?",
            [actor.tenantId, request.projectId],
          )
        )[0];
        targetContextMode =
          targetProject?.context_mode === "isolated" ? "isolated" : "shared";
      }
      if (
        conversation.kind === "dialogue" &&
        conversation.conversation_kind === "named"
      ) {
        if (
          actor.kind === "human" &&
          conversation.owner_principal_id !== actor.principalId
        )
          throw new PlatformStorageError("forbidden", "无权读取这个通道对话。");
        const binding = (
          await q.all<{ scope: string; state: string }>(
            "SELECT scope,state FROM channel_peer_bindings WHERE tenant_id=? AND conversation_id=? LIMIT 1",
            [actor.tenantId, request.conversationId],
          )
        )[0];
        if (binding && binding.scope !== "owner_dm") {
          if (conversation.project_id !== request.projectId)
            throw new PlatformStorageError("forbidden", "对话不属于这个项目。");
          return {
            personalDefault: false,
            projectIds: [request.projectId],
            contextMode: targetContextMode,
          };
        }
        const collabRow = (
          await q.all<{ context_sharing: string }>(
            "SELECT context_sharing FROM collaborators WHERE tenant_id=? AND conversation_id=? AND status='active' AND revoked_at IS NULL LIMIT 1",
            [actor.tenantId, request.conversationId],
          )
        )[0];
        if (collabRow) {
          if (conversation.project_id !== request.projectId)
            throw new PlatformStorageError("forbidden", "对话不属于这个项目。");
          return {
            personalDefault: false,
            projectIds: [request.projectId],
            contextMode:
              collabRow.context_sharing === "isolated" ? "isolated" : "shared",
          };
        }
      }
      const personalDefault =
        conversation.kind === "dialogue" &&
        conversation.owner_principal_id === actor.principalId &&
        conversation.project_id === request.conversationId;
      if (conversation.project_id !== request.projectId) {
        if (!personalDefault)
          throw new PlatformStorageError("forbidden", "对话不属于这个项目。");
        if (targetContextMode === "isolated")
          throw new PlatformStorageError(
            "forbidden",
            "此项目已启用独立上下文，请使用项目内对话。",
          );
        if (actor.kind === "human")
          await this.assertProjectReader(q, actor, conversation.project_id);
      }
      if (!personalDefault)
        return {
          personalDefault: false,
          projectIds: [request.projectId],
          contextMode: targetContextMode,
        };
      const memberships = await q.all<{
        project_id: string;
        context_mode: string | null;
      }>(
        "SELECT m.project_id,p.context_mode FROM project_members m JOIN projects p ON p.tenant_id=m.tenant_id AND p.project_id=m.project_id WHERE m.tenant_id=? AND m.principal_id=?",
        [actor.tenantId, actor.principalId],
      );
      const projectIds: string[] = [];
      for (const row of memberships) {
        if (
          row.context_mode === "isolated" &&
          row.project_id !== conversation.project_id
        )
          continue;
        if (actor.kind === "agent") {
          try {
            await this.assertProjectReader(q, actor, row.project_id);
          } catch (error) {
            if (
              error instanceof PlatformStorageError &&
              error.code === "forbidden"
            )
              continue;
            throw error;
          }
        }
        projectIds.push(row.project_id);
      }
      return {
        personalDefault: true,
        projectIds,
        contextMode: targetContextMode,
      };
    }, "read");
  }

  /** Host-only invalidation proof. Hash only currently readable metadata, not
   * tenant-wide counters: a private project's commit is not a visible change.
   * No object body, credential or hash is published by the workspace stream. */
  async workspaceChangeVersion(
    access: PlatformActor,
    options?: { cachedAgentId?: string | null },
  ) {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "工作区通知需要用户身份。");
    // Optional Runtime presentation must not close the entire workspace while
    // Runtime is offline. An unresolved Agent avatar is not readable metadata.
    let agentId: string | null = options?.cachedAgentId ?? null;
    if (options?.cachedAgentId === undefined) {
      try {
        const agent = await this.capabilities.resolveProfileAgent?.({
          tenantId: actor.tenantId,
          principalId: actor.principalId,
        });
        agentId = agent?.agentId ?? null;
      } catch {
        agentId = null;
      }
    }
    const args = [actor.tenantId, actor.principalId];
    const avatarAgentId = agentId ?? "";
    const digest = (value: unknown) =>
      createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const buildVersionResult = (
      projects: Array<{
        project_id: string;
        revision: number | string;
        archived_at: string | null;
        deleted_at: string | null;
        joined_at: string | null;
      }>,
      contentRefs: Array<{
        app_id: string;
        instance_id: string;
        app_object_id: string;
      }>,
      agg: Record<string, unknown> | undefined,
    ) => {
      const platformCoreVersion = digest({
        projects,
        conversations: agg?.conversations_agg ?? "",
        tasks: agg?.tasks_agg ?? "",
        content: agg?.content_agg ?? "",
        runs: agg?.runs_agg ?? "",
        views: agg?.views_agg ?? "",
        installations: agg?.installations_agg ?? "",
        routes: agg?.routes_agg ?? "",
        packages: agg?.packages_agg ?? "",
        cognitiveVersions: agg?.cognitive_versions_agg ?? "",
        cognitiveConnections: agg?.cognitive_connections_agg ?? "",
        understanding: agg?.understanding_agg ?? "",
      });
      // Notification candidates are derived from authorized task heads, not
      // only from the user's preference and read-acknowledgement tables.
      const notificationsVersion = digest([
        agg?.notifications_agg ?? "",
        agg?.tasks_agg ?? "",
      ]);
      const avatarsVersion = digest(agg?.avatars_agg ?? "");
      const channelsVersion = digest(agg?.channels_agg ?? "");
      return {
        tenantId: actor.tenantId,
        principalId: actor.principalId,
        agentId,
        version: digest({
          platformCoreVersion,
          notificationsVersion,
          avatarsVersion,
          channelsVersion,
        }),
        domainVersions: {
          platform: platformCoreVersion,
          notifications: notificationsVersion,
          profile: avatarsVersion,
          channels: channelsVersion,
        },
        accessVersion: digest({
          actor: [actor.tenantId, actor.principalId, actor.actantId],
          projects: projects.map((p) => [p.project_id, p.deleted_at]),
          members: agg?.members_sig ?? "",
          routes: agg?.routes_agg ?? "",
          cognitiveVersions: agg?.cognitive_versions_agg ?? "",
          cognitiveConnections: agg?.cognitive_connections_agg ?? "",
        }),
        projectIds: projects
          .filter((p) => p.deleted_at === null)
          .map((p) => p.project_id),
        contentRefs: contentRefs.map((c) => ({
          appId: c.app_id,
          instanceId: String(c.instance_id),
          objectId: c.app_object_id,
        })),
      };
    };
    const memberJoin =
      " JOIN my_projects mp ON mp.project_id=x.project_id WHERE x.tenant_id=?";
    if (this.backend.kind === "postgres") {
      const parseJsonArray = <T>(raw: unknown): T[] =>
        typeof raw === "string"
          ? (JSON.parse(raw) as T[])
          : Array.isArray(raw)
            ? (raw as T[])
            : [];
      const rows = await this.directRead<Record<string, unknown>>(
        (tbl) => `WITH my_projects AS (
          SELECT project_id FROM ${tbl("project_members")} WHERE tenant_id=? AND principal_id=?
        )
        SELECT
          COALESCE((SELECT json_agg(json_build_object('project_id', p.project_id, 'revision', p.revision, 'archived_at', p.archived_at, 'deleted_at', p.deleted_at, 'joined_at', m.joined_at) ORDER BY p.project_id) FROM ${tbl("projects")} p JOIN ${tbl("project_members")} m ON m.tenant_id=p.tenant_id AND m.project_id=p.project_id WHERE p.tenant_id=? AND m.principal_id=?), '[]'::json) AS projects_json,
          COALESCE((SELECT json_agg(json_build_object('app_id', x.app_id, 'instance_id', x.instance_id, 'app_object_id', x.app_object_id) ORDER BY x.content_id) FROM ${tbl("content_entries")} x JOIN my_projects mp ON mp.project_id=x.project_id WHERE x.tenant_id=? AND x.deleted_at IS NULL AND x.availability='available'), '[]'::json) AS content_refs_json,
          COALESCE((SELECT string_agg(x.project_id || ':' || x.principal_id, ',' ORDER BY x.project_id, x.principal_id) FROM ${tbl("project_members")} x JOIN my_projects mine ON mine.project_id=x.project_id WHERE x.tenant_id=?), '') AS members_sig,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(x.revision),0) || ':' || COUNT(x.archived_at) || ':' || COALESCE(MAX(x.archived_at),'') || ':' || COALESCE(MAX(x.updated_at),'') FROM ${tbl("conversations")} x${memberJoin}) AS conversations_agg,
          COALESCE((SELECT md5(string_agg(x.task_id || ':' || x.revision || ':' || x.order_rank || ':' || COALESCE(x.deleted_at,''), ',' ORDER BY x.task_id)) FROM ${tbl("tasks")} x${memberJoin}), '') AS tasks_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(x.revision),0) || ':' || COUNT(x.deleted_at) || ':' || COALESCE(MAX(x.updated_at),'') || ':' || COALESCE(MAX(x.observed_at),'') || ':' || COALESCE(MAX(x.observed_version_ref),'') || ':' || COALESCE(SUM(CASE x.availability WHEN 'available' THEN 1 WHEN 'deleted' THEN 2 WHEN 'unavailable' THEN 4 ELSE 8 END),0) FROM ${tbl("content_entries")} x${memberJoin}) AS content_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(r.observed_schedule_revision),0) || ':' || COALESCE(SUM(r.bridge_control_revision),0) || ':' || COALESCE(SUM(CASE r.observed_schedule_status WHEN 'queued' THEN 1 WHEN 'paused' THEN 2 WHEN 'dispatched' THEN 4 WHEN 'completed' THEN 8 ELSE 16 END),0) || ':' || COALESCE(SUM(CASE WHEN r.observed_thread_status IS NULL THEN 0 WHEN r.observed_thread_status='open' THEN 1 WHEN r.observed_thread_status='completed' THEN 2 WHEN r.observed_thread_status='failed' THEN 4 ELSE 8 END),0) || ':' || COALESCE(MAX(r.bridge_error),'') FROM ${tbl("task_run_links")} r JOIN ${tbl("tasks")} x ON x.tenant_id=r.tenant_id AND x.task_id=r.task_id${memberJoin}) AS runs_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(x.revision),0) || ':' || COALESCE(SUM(CASE WHEN x.status='open' THEN 1 ELSE 0 END),0) || ':' || COALESCE(MAX(x.updated_at),'') FROM ${tbl("app_view_instances")} x${memberJoin} AND x.owner_principal_id=?) AS views_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(CASE state WHEN 'active' THEN 1 WHEN 'disabled' THEN 2 ELSE 4 END),0) || ':' || COALESCE(MAX(installed_at),'') FROM ${tbl("app_installations")} WHERE tenant_id=?) AS installations_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(revision),0) || ':' || COALESCE(SUM(CASE state WHEN 'active' THEN 1 WHEN 'disabled' THEN 2 ELSE 4 END),0) FROM ${tbl("app_instances")} WHERE tenant_id=?) AS routes_agg,
          (SELECT COUNT(*) || ':' || COALESCE(MAX(installed_at),'') || ':' || COALESCE(MAX(sha256),'') FROM ${tbl("app_ui_packages")} WHERE tenant_id=? AND installed_by_principal_id=?) AS packages_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(COALESCE(g.revision,0)),0) || ':' || COALESCE(SUM(CASE i.state WHEN 'active' THEN 1 WHEN 'disabled' THEN 2 ELSE 4 END),0) || ':' || COALESCE(SUM(CASE WHEN g.state='active' THEN 1 WHEN g.state='disabled' THEN 2 ELSE 0 END),0) FROM ${tbl("cognitive_app_registrations")} r JOIN ${tbl("cognitive_app_versions")} v ON v.tenant_id=r.tenant_id AND v.app_id=r.app_id AND v.version=r.version AND v.definition_hash=r.definition_hash JOIN ${tbl("app_installations")} i ON i.tenant_id=v.tenant_id AND i.app_id=v.app_id AND i.installation_id=v.installation_id LEFT JOIN ${tbl("cognitive_app_grants")} g ON g.tenant_id=r.tenant_id AND g.principal_id=r.principal_id AND g.app_id=r.app_id AND g.version=r.version WHERE r.tenant_id=? AND r.principal_id=?) AS cognitive_versions_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(revision),0) || ':' || COALESCE(SUM(CASE state WHEN 'active' THEN 1 WHEN 'disabled' THEN 2 ELSE 4 END),0) || ':' || COALESCE(MAX(updated_at),'') FROM ${tbl("cognitive_app_connections")} WHERE tenant_id=? AND owner_principal_id=?) AS cognitive_connections_agg,
          (SELECT COALESCE((SELECT mode || ':' || revision FROM ${tbl("notification_preferences")} WHERE tenant_id=? AND principal_id=?),'none:0') || '|' || COALESCE((SELECT COUNT(*) || ':' || COALESCE(MAX(read_order),0) FROM ${tbl("notification_reads")} WHERE tenant_id=? AND principal_id=?),'0:0')) AS notifications_agg,
          (SELECT COALESCE((SELECT revision FROM ${tbl("profile_avatar_heads")} WHERE tenant_id=? AND subject_kind='human' AND subject_id=?),0) || ':' || COALESCE((SELECT revision FROM ${tbl("profile_avatar_heads")} WHERE tenant_id=? AND subject_kind='agent' AND subject_id=?),0)) AS avatars_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(x.revision),0) || ':' || COALESCE(MAX(x.updated_at),'') || ':' || COALESCE(SUM(CASE x.status WHEN 'online' THEN 1 WHEN 'connecting' THEN 2 WHEN 'reconnecting' THEN 4 WHEN 'paused' THEN 8 WHEN 'auth_expired' THEN 16 WHEN 'error' THEN 32 ELSE 64 END),0) || ':' || COUNT(x.owner_peer_id) FROM ${tbl("channel_accounts")} x WHERE x.tenant_id=? AND x.owner_principal_id=? AND x.deleted_at IS NULL) AS channels_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(x.revision),0) || ':' || COALESCE(MAX(x.published_at),'') FROM ${tbl("project_understanding_versions")} x${memberJoin}) AS understanding_agg`,
        [
          ...args,
          ...args,
          actor.tenantId,
          actor.tenantId,
          actor.tenantId,
          actor.tenantId,
          actor.tenantId,
          actor.tenantId,
          ...args,
          actor.tenantId,
          actor.tenantId,
          ...args,
          ...args,
          ...args,
          ...args,
          ...args,
          actor.tenantId,
          actor.principalId,
          actor.tenantId,
          avatarAgentId,
          ...args,
          actor.tenantId,
        ],
      );
      const agg = rows[0];
      return buildVersionResult(
        parseJsonArray(agg?.projects_json),
        parseJsonArray(agg?.content_refs_json),
        agg,
      );
    }
    return this.transaction(async (q) => {
      const membersAggSql =
        "(SELECT COALESCE(group_concat(k, ','), '') FROM (SELECT x.project_id || ':' || x.principal_id AS k FROM project_members x JOIN my_projects mine ON mine.project_id=x.project_id WHERE x.tenant_id=? ORDER BY x.project_id, x.principal_id))";
      const tasksAggSql = `(SELECT COALESCE(group_concat(k, ','), '') FROM (SELECT x.task_id || ':' || x.revision || ':' || x.order_rank || ':' || COALESCE(x.deleted_at,'') AS k FROM tasks x${memberJoin} ORDER BY x.task_id))`;
      const projects = await q.all<{
        project_id: string;
        revision: number | string;
        archived_at: string | null;
        deleted_at: string | null;
        joined_at: string | null;
      }>(
        "SELECT p.project_id,p.revision,p.archived_at,p.deleted_at,m.joined_at FROM projects p JOIN project_members m ON m.tenant_id=p.tenant_id AND m.project_id=p.project_id WHERE p.tenant_id=? AND m.principal_id=? ORDER BY p.project_id",
        args,
      );
      const contentRefs = await q.all<{
        app_id: string;
        instance_id: string;
        app_object_id: string;
      }>(
        "SELECT x.app_id,x.instance_id,x.app_object_id FROM content_entries x JOIN project_members m ON m.tenant_id=x.tenant_id AND m.project_id=x.project_id WHERE x.tenant_id=? AND m.principal_id=? AND x.deleted_at IS NULL AND x.availability='available' ORDER BY x.content_id",
        args,
      );
      const aggRows = await q.all<Record<string, unknown>>(
        `WITH my_projects AS (
          SELECT project_id FROM project_members WHERE tenant_id=? AND principal_id=?
        )
        SELECT
          ${membersAggSql} AS members_sig,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(x.revision),0) || ':' || COUNT(x.archived_at) || ':' || COALESCE(MAX(x.archived_at),'') || ':' || COALESCE(MAX(x.updated_at),'') FROM conversations x${memberJoin}) AS conversations_agg,
          ${tasksAggSql} AS tasks_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(x.revision),0) || ':' || COUNT(x.deleted_at) || ':' || COALESCE(MAX(x.updated_at),'') || ':' || COALESCE(MAX(x.observed_at),'') || ':' || COALESCE(MAX(x.observed_version_ref),'') || ':' || COALESCE(SUM(CASE x.availability WHEN 'available' THEN 1 WHEN 'deleted' THEN 2 WHEN 'unavailable' THEN 4 ELSE 8 END),0) FROM content_entries x${memberJoin}) AS content_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(r.observed_schedule_revision),0) || ':' || COALESCE(SUM(r.bridge_control_revision),0) || ':' || COALESCE(SUM(CASE r.observed_schedule_status WHEN 'queued' THEN 1 WHEN 'paused' THEN 2 WHEN 'dispatched' THEN 4 WHEN 'completed' THEN 8 ELSE 16 END),0) || ':' || COALESCE(SUM(CASE WHEN r.observed_thread_status IS NULL THEN 0 WHEN r.observed_thread_status='open' THEN 1 WHEN r.observed_thread_status='completed' THEN 2 WHEN r.observed_thread_status='failed' THEN 4 ELSE 8 END),0) || ':' || COALESCE(MAX(r.bridge_error),'') FROM task_run_links r JOIN tasks x ON x.tenant_id=r.tenant_id AND x.task_id=r.task_id${memberJoin}) AS runs_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(x.revision),0) || ':' || COALESCE(SUM(CASE WHEN x.status='open' THEN 1 ELSE 0 END),0) || ':' || COALESCE(MAX(x.updated_at),'') FROM app_view_instances x${memberJoin} AND x.owner_principal_id=?) AS views_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(CASE state WHEN 'active' THEN 1 WHEN 'disabled' THEN 2 ELSE 4 END),0) || ':' || COALESCE(MAX(installed_at),'') FROM app_installations WHERE tenant_id=?) AS installations_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(revision),0) || ':' || COALESCE(SUM(CASE state WHEN 'active' THEN 1 WHEN 'disabled' THEN 2 ELSE 4 END),0) FROM app_instances WHERE tenant_id=?) AS routes_agg,
          (SELECT COUNT(*) || ':' || COALESCE(MAX(installed_at),'') || ':' || COALESCE(MAX(sha256),'') FROM app_ui_packages WHERE tenant_id=? AND installed_by_principal_id=?) AS packages_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(COALESCE(g.revision,0)),0) || ':' || COALESCE(SUM(CASE i.state WHEN 'active' THEN 1 WHEN 'disabled' THEN 2 ELSE 4 END),0) || ':' || COALESCE(SUM(CASE WHEN g.state='active' THEN 1 WHEN g.state='disabled' THEN 2 ELSE 0 END),0) FROM cognitive_app_registrations r JOIN cognitive_app_versions v ON v.tenant_id=r.tenant_id AND v.app_id=r.app_id AND v.version=r.version AND v.definition_hash=r.definition_hash JOIN app_installations i ON i.tenant_id=v.tenant_id AND i.app_id=v.app_id AND i.installation_id=v.installation_id LEFT JOIN cognitive_app_grants g ON g.tenant_id=r.tenant_id AND g.principal_id=r.principal_id AND g.app_id=r.app_id AND g.version=r.version WHERE r.tenant_id=? AND r.principal_id=?) AS cognitive_versions_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(revision),0) || ':' || COALESCE(SUM(CASE state WHEN 'active' THEN 1 WHEN 'disabled' THEN 2 ELSE 4 END),0) || ':' || COALESCE(MAX(updated_at),'') FROM cognitive_app_connections WHERE tenant_id=? AND owner_principal_id=?) AS cognitive_connections_agg,
          (SELECT COALESCE((SELECT mode || ':' || revision FROM notification_preferences WHERE tenant_id=? AND principal_id=?),'none:0') || '|' || COALESCE((SELECT COUNT(*) || ':' || COALESCE(MAX(read_order),0) FROM notification_reads WHERE tenant_id=? AND principal_id=?),'0:0')) AS notifications_agg,
          (SELECT COALESCE((SELECT revision FROM profile_avatar_heads WHERE tenant_id=? AND subject_kind='human' AND subject_id=?),0) || ':' || COALESCE((SELECT revision FROM profile_avatar_heads WHERE tenant_id=? AND subject_kind='agent' AND subject_id=?),0)) AS avatars_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(x.revision),0) || ':' || COALESCE(MAX(x.updated_at),'') || ':' || COALESCE(SUM(CASE x.status WHEN 'online' THEN 1 WHEN 'connecting' THEN 2 WHEN 'reconnecting' THEN 4 WHEN 'paused' THEN 8 WHEN 'auth_expired' THEN 16 WHEN 'error' THEN 32 ELSE 64 END),0) || ':' || COUNT(x.owner_peer_id) FROM channel_accounts x WHERE x.tenant_id=? AND x.owner_principal_id=? AND x.deleted_at IS NULL) AS channels_agg,
          (SELECT COUNT(*) || ':' || COALESCE(SUM(x.revision),0) || ':' || COALESCE(MAX(x.published_at),'') FROM project_understanding_versions x${memberJoin}) AS understanding_agg`,
        [
          ...args,
          actor.tenantId,
          actor.tenantId,
          actor.tenantId,
          actor.tenantId,
          actor.tenantId,
          ...args,
          actor.tenantId,
          actor.tenantId,
          ...args,
          ...args,
          ...args,
          ...args,
          ...args,
          actor.tenantId,
          actor.principalId,
          actor.tenantId,
          avatarAgentId,
          ...args,
          actor.tenantId,
        ],
      );
      return buildVersionResult(projects, contentRefs, aggRows[0]);
    }, "read");
  }

  /** Global commit generation is only a private wake-up fence. It is not the
   * caller's grant and must never be sent to a renderer. */
  async runtimeStatusAccessRevision(access: PlatformActor) {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "运行状态通知需要用户身份。");
    return this.transaction(async (q) => {
      const [head] = await q.all<{ access_revision: number | string; projects_revision: number | string }>(
        "SELECT access_revision,projects_revision FROM navigation_heads WHERE tenant_id=?",
        [actor.tenantId],
      );
      if (!head)
        throw new PlatformStorageError("not_found", "租户目录尚未建立。");
      return `${safeInteger(head.access_revision, "访问范围修订")}:${safeInteger(head.projects_revision, "项目导航修订")}`;
    }, "read");
  }

  /** Authorize only projects that the bounded live projection actually needs.
   * Candidate ids and the result stay in Host memory; no directory read. */
  async runtimeStatusReadableProjects(access: PlatformActor, candidates: readonly string[]) {
    const actor = await this.authorize(access);
    if (actor.kind !== "human" || candidates.length > 256)
      throw new PlatformStorageError("forbidden", "运行状态通知的访问范围无效。");
    if (!candidates.length) return [];
    return this.transaction(async (q) => {
      const rows = await q.all<{ project_id: string }>(
        runtimeStatusProjectPointQuery(candidates.length),
        [...candidates, actor.tenantId, actor.principalId, actor.tenantId],
      );
      return rows.map((row) => row.project_id);
    }, "read");
  }

  /** Trusted Host read for a compact Runtime navigation projection. It does
   * not expose project membership to the renderer or copy Runtime messages
   * into Platform. Revocation takes effect on the next read. */
  async conversationNavigation(access: PlatformActor): Promise<{
    projectIds: string[];
    catalogVersion: number;
    revisions: NavigationRevisions;
  }> {
    const actor = await this.authorize(access);
    const grant = this.collaboratorOf(actor);
    if (actor.kind !== "human" && !grant)
      throw new PlatformStorageError("forbidden", "只有用户可以读取对话导航。");
    return this.transaction(async (q) => {
      if (grant) {
        const head = (
          await q.all<{
            revision: number | string;
            projects_revision: number | string;
            conversations_revision: number | string;
            tasks_revision: number | string;
            access_revision: number | string;
            channels_revision: number | string;
            content_revision: number | string;
          }>(
            "SELECT revision,projects_revision,conversations_revision,tasks_revision,access_revision,channels_revision,content_revision FROM navigation_heads WHERE tenant_id=?",
            [actor.tenantId],
          )
        )[0];
        if (!head)
          throw new PlatformStorageError("not_found", "租户目录尚未建立。");
        let projectIds: string[] = [];
        if (grant.projectAccess === "all") {
          const rows = await q.all<{ project_id: string }>(
            "SELECT m.project_id FROM project_members m JOIN projects p ON p.tenant_id=m.tenant_id AND p.project_id=m.project_id WHERE m.tenant_id=? AND m.principal_id=? AND p.kind='project' AND p.deleted_at IS NULL ORDER BY m.project_id",
            [actor.tenantId, grant.ownerPrincipalId],
          );
          projectIds = rows.map((row) => row.project_id);
        } else if (
          grant.projectAccess === "selected" &&
          grant.projectIds.length > 0
        ) {
          const rows = await q.all<{ project_id: string }>(
            `SELECT m.project_id FROM project_members m JOIN projects p ON p.tenant_id=m.tenant_id AND p.project_id=m.project_id WHERE m.tenant_id=? AND m.principal_id=? AND p.kind='project' AND p.deleted_at IS NULL AND p.project_id IN (${grant.projectIds.map(() => "?").join(",")}) ORDER BY m.project_id`,
            [actor.tenantId, grant.ownerPrincipalId, ...grant.projectIds],
          );
          projectIds = rows.map((row) => row.project_id);
        }
        return {
          projectIds,
          catalogVersion: safeInteger(head.revision, "目录修订"),
          revisions: {
            projects: safeInteger(head.projects_revision, "项目导航修订"),
            conversations: safeInteger(
              head.conversations_revision,
              "对话导航修订",
            ),
            tasks: safeInteger(head.tasks_revision, "事项导航修订"),
            access: safeInteger(head.access_revision, "访问范围修订"),
            channels: safeInteger(head.channels_revision, "通道导航修订"),
            content: safeInteger(head.content_revision, "资料导航修订"),
          },
        };
      }
      if (this.backend.kind === "postgres") {
        const rows = await q.all<{
          revision: number | string;
          projects_revision: number | string;
          conversations_revision: number | string;
          tasks_revision: number | string;
          access_revision: number | string;
          channels_revision: number | string;
          content_revision: number | string;
          project_ids: string[] | string;
        }>(
          `SELECT h.revision,h.projects_revision,h.conversations_revision,h.tasks_revision,h.access_revision,h.channels_revision,h.content_revision,
             COALESCE((SELECT json_agg(m.project_id ORDER BY m.project_id)
               FROM project_members m
               JOIN projects p ON p.tenant_id=m.tenant_id AND p.project_id=m.project_id
               WHERE m.tenant_id=? AND m.principal_id=? AND p.deleted_at IS NULL), '[]'::json) AS project_ids
           FROM navigation_heads h
           WHERE h.tenant_id=?`,
          [actor.tenantId, actor.principalId, actor.tenantId],
        );
        const head = rows[0];
        if (!head)
          throw new PlatformStorageError("not_found", "租户目录尚未建立。");
        const projectIds =
          typeof head.project_ids === "string"
            ? (JSON.parse(head.project_ids) as string[])
            : (head.project_ids ?? []);
        return {
          projectIds,
          catalogVersion: safeInteger(head.revision, "目录修订"),
          revisions: {
            projects: safeInteger(head.projects_revision, "项目导航修订"),
            conversations: safeInteger(
              head.conversations_revision,
              "对话导航修订",
            ),
            tasks: safeInteger(head.tasks_revision, "事项导航修订"),
            access: safeInteger(head.access_revision, "访问范围修订"),
            channels: safeInteger(head.channels_revision, "通道导航修订"),
            content: safeInteger(head.content_revision, "资料导航修订"),
          },
        };
      }
      const rows = await q.all<{ project_id: string }>(
        "SELECT m.project_id FROM project_members m JOIN projects p ON p.tenant_id=m.tenant_id AND p.project_id=m.project_id WHERE m.tenant_id=? AND m.principal_id=? AND p.deleted_at IS NULL ORDER BY m.project_id",
        [actor.tenantId, actor.principalId],
      );
      const head = (
        await q.all<{
          revision: number | string;
          projects_revision: number | string;
          conversations_revision: number | string;
          tasks_revision: number | string;
          access_revision: number | string;
          channels_revision: number | string;
          content_revision: number | string;
        }>(
          "SELECT revision,projects_revision,conversations_revision,tasks_revision,access_revision,channels_revision,content_revision FROM navigation_heads WHERE tenant_id=?",
          [actor.tenantId],
        )
      )[0];
      if (!head)
        throw new PlatformStorageError("not_found", "租户目录尚未建立。");
      return {
        projectIds: rows.map((row) => row.project_id),
        catalogVersion: safeInteger(head.revision, "目录修订"),
        revisions: {
          projects: safeInteger(head.projects_revision, "项目导航修订"),
          conversations: safeInteger(
            head.conversations_revision,
            "对话导航修订",
          ),
          tasks: safeInteger(head.tasks_revision, "事项导航修订"),
          access: safeInteger(head.access_revision, "访问范围修订"),
          channels: safeInteger(head.channels_revision, "通道导航修订"),
          content: safeInteger(head.content_revision, "资料导航修订"),
        },
      };
    }, "read");
  }

  /** Authorized project metadata only; no App objects or Runtime Sessions. */
  async listProjects(
    access: PlatformActor,
    options: {
      status?: "active" | "archived" | "deleted" | "all";
      query?: string;
      offset?: number;
      limit?: number;
      after?: { updatedAt: string; projectId: string };
    } = {},
  ): Promise<ProjectRow[]> {
    const actor = await this.authorize(access);
    const status = options.status ?? "active";
    const limit = options.limit ?? 50;
    if (
      !["active", "archived", "deleted", "all"].includes(status) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new PlatformStorageError("invalid", "项目查询参数无效。");
    if (
      (options.query !== undefined &&
        (typeof options.query !== "string" || options.query.length > 200)) ||
      (options.offset !== undefined &&
        (!Number.isSafeInteger(options.offset) ||
          options.offset < 0 ||
          options.offset > 1_000_000)) ||
      (options.offset !== undefined && options.after !== undefined)
    )
      throw new PlatformStorageError("invalid", "项目查询参数无效。");
    if (options.after) {
      if (
        typeof options.after.updatedAt !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(
          options.after.updatedAt,
        ) ||
        options.after.updatedAt.length > 64 ||
        Number.isNaN(Date.parse(options.after.updatedAt))
      )
        throw new PlatformStorageError("invalid", "游标时间无效。");
      requireId(options.after.projectId, "游标项目标识");
    }
    return this.transaction(async (q) => {
      const grant = this.collaboratorOf(actor);
      if (grant) {
        this.assertCollaboratorScope(grant, "projects:read");
        await this.assertCollaboratorAgentExecutor(q, actor, grant);
        if (grant.projectAccess === "none") return [];
        if (grant.projectAccess === "selected" && grant.projectIds.length === 0)
          return [];
      }
      const values: Scalar[] = [
        actor.tenantId,
        grant ? grant.ownerPrincipalId : actor.principalId,
      ];
      const conditions = ["p.tenant_id=?", "m.principal_id=?"];
      if (grant) {
        conditions.push("p.kind='project'");
        if (grant.projectAccess === "selected") {
          conditions.push(
            `p.project_id IN (${grant.projectIds.map(() => "?").join(",")})`,
          );
          values.push(...grant.projectIds);
        }
      } else if (actor.kind === "agent") {
        await this.assertProjectReader(q, actor, actor.scopeProjectId!);
        if (await this.agentHasPersonalCrossProjectScope(q, actor)) {
          // Both set differences must be empty. This filters before LIMIT so
          // pagination cannot hide a matching project behind other audiences.
          conditions.push(...this.equalAudienceConditions("p"));
          values.push(actor.scopeProjectId!, actor.scopeProjectId!);
        } else {
          conditions.push("p.project_id=?");
          values.push(actor.scopeProjectId!);
        }
      }
      if (status === "active")
        conditions.push("p.archived_at IS NULL", "p.deleted_at IS NULL");
      else if (status === "archived")
        conditions.push("p.archived_at IS NOT NULL", "p.deleted_at IS NULL");
      else if (status === "deleted")
        conditions.push("p.deleted_at IS NOT NULL");
      if (options.query?.trim()) {
        conditions.push("LOWER(p.title) LIKE ? ESCAPE '\\'");
        values.push(
          `%${options.query
            .trim()
            .toLocaleLowerCase()
            .replace(/[\\%_]/g, "\\$&")}%`,
        );
      }
      if (options.after) {
        conditions.push(
          "(p.updated_at<? OR (p.updated_at=? AND p.project_id>?))",
        );
        values.push(
          options.after.updatedAt,
          options.after.updatedAt,
          options.after.projectId,
        );
      }
      values.push(limit, options.offset ?? 0);
      const rows = await q.all<
        Omit<ProjectRow, "member_principal_ids" | "description" | "instructions" | "context_mode"> & {
          description: string | null;
          instructions: string | null;
          context_mode: string | null;
        } & Row
      >(
        `SELECT p.project_id,p.kind,p.owner_principal_id,p.title,p.description,p.instructions,p.context_mode,p.revision,p.created_at,p.updated_at,p.archived_at,p.deleted_at FROM projects p JOIN project_members m ON m.tenant_id=p.tenant_id AND m.project_id=p.project_id WHERE ${conditions.join(" AND ")} ORDER BY p.updated_at DESC,p.project_id LIMIT ? OFFSET ?`,
        values,
      );
      if (!rows.length) return [];
      const memberships = await q.all<{
        project_id: string;
        principal_id: string;
      }>(
        `SELECT project_id,principal_id FROM project_members WHERE tenant_id=? AND project_id IN (${rows.map(() => "?").join(",")}) ORDER BY project_id,principal_id`,
        [actor.tenantId, ...rows.map((row) => row.project_id)],
      );
      const members = new Map<string, string[]>();
      for (const membership of memberships) {
        const principals = members.get(membership.project_id) ?? [];
        principals.push(membership.principal_id);
        members.set(membership.project_id, principals);
      }
      return rows.map((row) => ({
        ...row,
        description: row.description ?? null,
        instructions: row.instructions ?? null,
        context_mode: row.context_mode === "isolated" ? "isolated" : "shared",
        member_principal_ids: members.get(row.project_id) ?? [],
        revision: safeInteger(row.revision, "项目修订"),
      }));
    }, "read");
  }

  async getProject(
    access: PlatformActor,
    projectId: string,
  ): Promise<ProjectRow> {
    const actor = await this.authorize(access);
    requireId(projectId, "项目标识");
    return this.transaction(async (q) => {
      const row = (
        await q.all<
          Omit<ProjectRow, "member_principal_ids" | "description" | "instructions" | "context_mode"> & {
            description: string | null;
            instructions: string | null;
            context_mode: string | null;
          } & Row
        >(
          "SELECT project_id,kind,owner_principal_id,title,description,instructions,context_mode,revision,created_at,updated_at,archived_at,deleted_at FROM projects WHERE tenant_id=? AND project_id=?",
          [actor.tenantId, projectId],
        )
      )[0];
      if (!row) throw new PlatformStorageError("not_found", "项目不存在。");
      await this.assertProjectReader(q, actor, projectId);
      const memberships = await q.all<{ principal_id: string }>(
        "SELECT principal_id FROM project_members WHERE tenant_id=? AND project_id=? ORDER BY principal_id",
        [actor.tenantId, projectId],
      );
      return {
        ...row,
        description: row.description ?? null,
        instructions: row.instructions ?? null,
        context_mode: row.context_mode === "isolated" ? "isolated" : "shared",
        member_principal_ids: memberships.map((member) => member.principal_id),
        revision: safeInteger(row.revision, "项目修订"),
      };
    }, "read");
  }

  private async understandingVersion(
    q: Query,
    tenantId: string,
    projectId: string,
    revision?: number,
  ): Promise<ProjectUnderstandingVersion | null> {
    const row = (
      await q.all<ProjectUnderstandingRow & Row>(
        `SELECT project_id,revision,frame_id,frame_revision,mind_version,body,sources_json,published_by_principal_id,published_by_actant_id,published_at
         FROM project_understanding_versions WHERE tenant_id=? AND project_id=?${revision === undefined ? " ORDER BY revision DESC LIMIT 1" : " AND revision=?"}`,
        revision === undefined
          ? [tenantId, projectId]
          : [tenantId, projectId, revision],
      )
    )[0];
    if (!row) return null;
    let sources: UnderstandingSource[];
    try {
      sources = understandingSourcesSchema.parse(JSON.parse(row.sources_json));
    } catch {
      throw new PlatformStorageError(
        "conflict",
        "项目公开理解的来源记录已损坏，拒绝展示。",
      );
    }
    const currentSources = sources.length
      ? await q.all<{
          content_id: string;
          title: string;
          app_id: string;
        }>(
          `SELECT content_id,title,app_id FROM content_entries WHERE tenant_id=? AND project_id=? AND availability='available' AND deleted_at IS NULL AND content_id IN (${sources.map(() => "?").join(",")})`,
          [tenantId, projectId, ...sources.map((source) => source.contentId)],
        )
      : [];
    const sourceById = new Map(
      currentSources.map((source) => [source.content_id, source]),
    );
    return {
      projectId: row.project_id,
      revision: safeInteger(row.revision, "公开理解修订"),
      frameId: row.frame_id,
      frameRevision: safeInteger(row.frame_revision, "公开认知帧修订"),
      mindVersion: safeInteger(row.mind_version, "认知版本"),
      body: row.body,
      sources: sources.map((source) => ({
        ...source,
        title: sourceById.get(source.contentId)?.title ?? null,
        appId: sourceById.get(source.contentId)?.app_id ?? null,
      })),
      publishedByPrincipalId: row.published_by_principal_id,
      publishedByActantId: row.published_by_actant_id,
      publishedAt: row.published_at,
    };
  }

  /** Project-visible publication, not a content catalog entry. A removed
   * member cannot read either the latest view or an older exact version. */
  async getProjectUnderstanding(
    access: PlatformActor,
    projectId: string,
    revision?: number,
  ): Promise<ProjectUnderstandingVersion | null> {
    const actor = await this.authorize(access);
    requireId(projectId, "项目标识");
    if (
      revision !== undefined &&
      (!Number.isSafeInteger(revision) || revision < 1)
    )
      throw new PlatformStorageError("invalid", "公开理解修订无效。");
    return this.transaction(async (q) => {
      await this.assertProjectReader(q, actor, projectId);
      return this.understandingVersion(q, actor.tenantId, projectId, revision);
    }, "read");
  }

  /** A lost tool result can be recovered even if Runtime's public frame has
   * since advanced. This is a receipt lookup, never a second publication. */
  async replayProjectUnderstanding(
    access: PlatformActor,
    request: {
      commandId: string;
      projectId: string;
      expectedRevision: number;
      frameRevision: number;
      sources: UnderstandingSource[];
    },
  ): Promise<ProjectUnderstandingVersion | null> {
    const actor = await this.authorize(access);
    requireId(request.commandId, "操作标识");
    requireId(request.projectId, "项目标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 0 ||
      !Number.isSafeInteger(request.frameRevision) ||
      request.frameRevision < 1 ||
      !understandingSourcesSchema.safeParse(request.sources).success
    )
      throw new PlatformStorageError("invalid", "公开理解重试参数无效。");
    if (actor.kind !== "agent" || !actor.runtimeInputId)
      throw new PlatformStorageError(
        "forbidden",
        "当前操作没有 Agent 输入来源。",
      );
    return this.transaction(async (q) => {
      await this.assertProjectReader(q, actor, request.projectId);
      const receipt = (
        await q.all<{
          operation: string;
          result_ref: string;
          actor_principal_id: string;
          actor_actant_id: string;
          runtime_input_id: string | null;
        }>(
          "SELECT operation,result_ref,actor_principal_id,actor_actant_id,runtime_input_id FROM command_receipts WHERE tenant_id=? AND command_id=?",
          [actor.tenantId, request.commandId],
        )
      )[0];
      if (!receipt) return null;
      if (
        receipt.operation !== "publish-project-understanding" ||
        receipt.actor_principal_id !== actor.principalId ||
        receipt.actor_actant_id !== actor.actantId ||
        receipt.runtime_input_id !== actor.runtimeInputId
      )
        throw new PlatformStorageError(
          "conflict",
          "这个操作标识已经用于另一项请求。",
        );
      const revision = Number(receipt.result_ref);
      const published = Number.isSafeInteger(revision)
        ? await this.understandingVersion(
            q,
            actor.tenantId,
            request.projectId,
            revision,
          )
        : null;
      if (!published)
        throw new PlatformStorageError(
          "conflict",
          "公开理解回执缺少对应版本。",
        );
      if (
        published.revision - 1 !== request.expectedRevision ||
        published.frameRevision !== request.frameRevision ||
        JSON.stringify(
          published.sources.map(({ contentId, versionRef }) => ({
            contentId,
            versionRef,
          })),
        ) !== JSON.stringify(request.sources)
      )
        throw new PlatformStorageError(
          "conflict",
          "这个操作标识已经用于另一项请求。",
        );
      return published;
    }, "read");
  }

  /** The Host has already fetched this exact committed Runtime public frame.
   * Platform serializes the project-visible projection and checks all source
   * catalog references in the same transaction as the durable receipt. */
  async publishProjectUnderstanding(
    access: PlatformActor,
    request: {
      commandId: string;
      projectId: string;
      expectedRevision: number;
      frameId: string;
      frameRevision: number;
      mindVersion: number;
      body: string;
      sources: UnderstandingSource[];
      now?: string;
    },
  ): Promise<ProjectUnderstandingVersion> {
    const actor = await this.authorize(access);
    if (actor.kind !== "agent" || !actor.runtimeInputId)
      throw new PlatformStorageError(
        "forbidden",
        "只有绑定到已保存输入的 Agent 可以发布当前理解。",
      );
    requireId(request.commandId, "操作标识");
    requireId(request.projectId, "项目标识");
    if (
      request.frameId !== `morphz-public-${request.projectId}` &&
      request.frameId !== `mw-public-${request.projectId}`
    )
      throw new PlatformStorageError("invalid", "公开认知帧范围不正确。");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 0 ||
      !Number.isSafeInteger(request.frameRevision) ||
      request.frameRevision < 1 ||
      !Number.isSafeInteger(request.mindVersion) ||
      request.mindVersion < 1 ||
      typeof request.body !== "string" ||
      !request.body.trim() ||
      request.body.length > 30000
    )
      throw new PlatformStorageError("invalid", "公开理解版本或正文无效。");
    const parsed = understandingSourcesSchema.safeParse(request.sources);
    if (!parsed.success)
      throw new PlatformStorageError("invalid", "公开理解的来源格式无效。");
    const sources = parsed.data;
    if (
      new Set(sources.map((source) => JSON.stringify(source))).size !==
      sources.length
    )
      throw new PlatformStorageError("invalid", "公开理解的来源重复。");
    const sourcesJson = JSON.stringify(sources);
    if (sourcesJson.length > 40000)
      throw new PlatformStorageError("invalid", "公开理解的来源过长。");
    const hash = fingerprint({
      actor,
      commandId: request.commandId,
      projectId: request.projectId,
      expectedRevision: request.expectedRevision,
      frameId: request.frameId,
      frameRevision: request.frameRevision,
      mindVersion: request.mindVersion,
      body: request.body,
      sources,
    });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const project = await q.all(
        `SELECT project_id FROM projects WHERE tenant_id=? AND project_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
        [actor.tenantId, request.projectId],
      );
      if (!project.length)
        throw new PlatformStorageError("not_found", "项目不存在。");
      await this.assertMember(q, actor, request.projectId);
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) {
        const published = await this.understandingVersion(
          q,
          actor.tenantId,
          request.projectId,
          Number(earlier),
        );
        if (!published)
          throw new PlatformStorageError(
            "conflict",
            "公开理解回执缺少对应版本。",
          );
        return published;
      }
      const current = await this.understandingVersion(
        q,
        actor.tenantId,
        request.projectId,
      );
      if (
        request.expectedRevision !== (current?.revision ?? 0) ||
        (current && request.frameRevision <= current.frameRevision)
      )
        throw new PlatformStorageError(
          "conflict",
          "当前理解已更新，请读取最新版本后重新发布。",
        );
      if (sources.length) {
        const refs = await q.all<{
          content_id: string;
          project_id: string;
          availability: string;
          app_id: string;
          kind: string;
        }>(
          `SELECT content_id,project_id,availability,app_id,kind FROM content_entries WHERE tenant_id=? AND deleted_at IS NULL AND content_id IN (${sources.map(() => "?").join(",")})`,
          [actor.tenantId, ...sources.map((source) => source.contentId)],
        );
        const available = new Map(refs.map((ref) => [ref.content_id, ref]));
        for (const source of sources) {
          const ref = available.get(source.contentId);
          if (
            !ref ||
            ref.project_id !== request.projectId ||
            ref.availability !== "available" ||
            ref.app_id !== "morphz.objects" ||
            ref.kind !== "document" ||
            !/^[1-9][0-9]*$/.test(source.versionRef) ||
            !Number.isSafeInteger(Number(source.versionRef))
          )
            throw new PlatformStorageError(
              "forbidden",
              "公开理解引用了当前项目不可用的内容。",
            );
        }
      }
      const revision = (current?.revision ?? 0) + 1;
      await q.change(
        `INSERT INTO project_understanding_versions(tenant_id,project_id,revision,frame_id,frame_revision,mind_version,body,sources_json,published_by_principal_id,published_by_actant_id,published_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        [
          actor.tenantId,
          request.projectId,
          revision,
          request.frameId,
          request.frameRevision,
          request.mindVersion,
          request.body,
          sourcesJson,
          actor.principalId,
          actor.actantId,
          now,
        ],
      );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "publish-project-understanding",
        String(revision),
        now,
      );
      const published = await this.understandingVersion(
        q,
        actor.tenantId,
        request.projectId,
        revision,
      );
      if (!published)
        throw new PlatformStorageError(
          "conflict",
          "公开理解发布后未能读取版本。",
        );
      return published;
    });
  }

  async renameProject(
    access: PlatformActor,
    request: {
      commandId: string;
      projectId: string;
      expectedRevision: number;
      title: string;
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    requireId(request.commandId, "操作标识");
    requireId(request.projectId, "项目标识");
    requireTitle(request.title);
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1
    )
      throw new PlatformStorageError("invalid", "项目修订无效。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      const current = (
        await q.all<ProjectRow & Row>(
          `SELECT project_id,kind,revision,archived_at,deleted_at FROM projects WHERE tenant_id=? AND project_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, request.projectId],
        )
      )[0];
      if (!current) throw new PlatformStorageError("not_found", "项目不存在。");
      await this.assertProjectReader(q, actor, request.projectId);
      if (earlier) return earlier;
      await this.assertProjectNotRetiring(q, actor, request.projectId);
      if (current.kind !== "project")
        throw new PlatformStorageError("forbidden", "默认空间不能重命名。");
      if (current.deleted_at !== null)
        throw new PlatformStorageError("conflict", "请先恢复项目。");
      if (
        safeInteger(current.revision, "项目修订") !== request.expectedRevision
      )
        throw new PlatformStorageError("conflict", "项目已更新，请重新读取。");
      const changed = await q.change(
        "UPDATE projects SET title=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND project_id=? AND revision=? AND deleted_at IS NULL",
        [
          request.title,
          now,
          actor.tenantId,
          request.projectId,
          request.expectedRevision,
        ],
      );
      if (changed !== 1)
        throw new PlatformStorageError("conflict", "项目已更新，请重新读取。");
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "rename-project",
        request.projectId,
        now,
      );
      return request.projectId;
    });
  }

  async updateProject(
    access: PlatformActor,
    request: {
      commandId: string;
      projectId: string;
      expectedRevision: number;
      description?: string | null;
      instructions?: string | null;
      now?: string;
    },
  ): Promise<ProjectRow> {
    const actor = await this.authorize(access);
    if (actor.kind === "agent" && (actor.runtimeTaskRun || !actor.runtimeInputId))
      throw new PlatformStorageError(
        "forbidden",
        "后台自主执行不能修改项目设定。",
      );
    requireId(request.commandId, "操作标识");
    requireId(request.projectId, "项目标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1
    )
      throw new PlatformStorageError("invalid", "项目修订无效。");
    if (request.description === undefined && request.instructions === undefined)
      throw new PlatformStorageError("invalid", "至少提供一项项目设定更新。");
    const nextDescription = normalizeOptionalProjectText(
      request.description,
      "项目简介",
      500,
    );
    const nextInstructions = normalizeOptionalProjectText(
      request.instructions,
      "项目约定",
      12000,
    );
    const hash = fingerprint({
      actor,
      commandId: request.commandId,
      projectId: request.projectId,
      expectedRevision: request.expectedRevision,
      description: nextDescription,
      instructions: nextInstructions,
    });
    const now = request.now ?? new Date().toISOString();
    await this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      const current = (
        await q.all<{
          project_id: string;
          kind: string;
          revision: number | string;
          description: string | null;
          instructions: string | null;
          archived_at: string | null;
          deleted_at: string | null;
        }>(
          `SELECT project_id,kind,revision,description,instructions,archived_at,deleted_at FROM projects WHERE tenant_id=? AND project_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, request.projectId],
        )
      )[0];
      if (!current) throw new PlatformStorageError("not_found", "项目不存在。");
      await this.assertProjectReader(q, actor, request.projectId);
      if (earlier) return;
      await this.assertMember(q, actor, request.projectId);
      if (current.kind !== "project")
        throw new PlatformStorageError("forbidden", "默认空间不能修改项目设定。");
      if (
        safeInteger(current.revision, "项目修订") !== request.expectedRevision
      )
        throw new PlatformStorageError("conflict", "项目已更新，请重新读取。");
      const finalDescription =
        nextDescription !== undefined ? nextDescription : current.description;
      const finalInstructions =
        nextInstructions !== undefined
          ? nextInstructions
          : current.instructions;
      const changed = await q.change(
        "UPDATE projects SET description=?,instructions=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND project_id=? AND revision=? AND archived_at IS NULL AND deleted_at IS NULL",
        [
          finalDescription,
          finalInstructions,
          now,
          actor.tenantId,
          request.projectId,
          request.expectedRevision,
        ],
      );
      if (changed !== 1)
        throw new PlatformStorageError("conflict", "项目已更新，请重新读取。");
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "update-project",
        request.projectId,
        now,
      );
    });
    return this.getProject(access, request.projectId);
  }

  async listProjectAppLinks(
    access: PlatformActor,
    options: {
      projectId: string;
      appId?: string;
      after?: { updatedAt: string; linkId: string };
      limit?: number;
    },
  ): Promise<ProjectAppLinkRow[]> {
    const actor = await this.authorize(access);
    requireId(options.projectId, "项目标识");
    if (options.appId !== undefined) requireAppId(options.appId);
    const limit = options.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      throw new PlatformStorageError("invalid", "分页大小无效。");
    if (options.after) {
      requireIsoTimestamp(options.after.updatedAt, "游标时间");
      requireId(options.after.linkId, "游标标识");
    }
    return this.transaction(async (q) => {
      await this.assertProjectReader(q, actor, options.projectId);
      const conditions = [
        "tenant_id=?",
        "project_id=?",
        "deleted_at IS NULL",
      ];
      const values: Scalar[] = [actor.tenantId, options.projectId];
      if (options.appId !== undefined) {
        conditions.push("app_id=?");
        values.push(options.appId);
      }
      if (options.after) {
        conditions.push("(updated_at<? OR (updated_at=? AND link_id>?))");
        values.push(
          options.after.updatedAt,
          options.after.updatedAt,
          options.after.linkId,
        );
      }
      values.push(limit);
      const rows = await q.all<ProjectAppLinkRow & Row>(
        `SELECT link_id,project_id,app_id,instance_id,resource_id,resource_kind,title,summary,revision,created_by_principal_id,created_by_actant_id,created_at,updated_at,deleted_at FROM project_app_links WHERE ${conditions.join(" AND ")} ORDER BY updated_at DESC,link_id ASC LIMIT ?`,
        values,
      );
      return rows.map((row) => ({
        ...row,
        summary: row.summary ?? null,
        revision: safeInteger(row.revision, "关联修订"),
      }));
    }, "read");
  }

  async upsertProjectAppLink(
    access: PlatformActor,
    request: {
      commandId: string;
      linkId: string;
      projectId: string;
      appId: string;
      instanceId?: string;
      resourceId: string;
      resourceKind: string;
      title: string;
      summary?: string | null;
      now?: string;
    },
  ): Promise<ProjectAppLinkRow> {
    const actor = await this.authorize(access);
    if (actor.kind === "agent" && (actor.runtimeTaskRun || !actor.runtimeInputId))
      throw new PlatformStorageError(
        "forbidden",
        "后台自主执行不能建立或变更项目应用关联。",
      );
    requireId(request.commandId, "操作标识");
    requireId(request.linkId, "关联标识");
    requireId(request.projectId, "项目标识");
    requireAppId(request.appId);
    if (request.instanceId !== undefined)
      requireId(request.instanceId, "应用实例标识");
    requireBoundedText(request.resourceId, "应用工程标识", 200);
    requireBoundedText(request.resourceKind, "应用工程类型", 80);
    requireTitle(request.title);
    const summary =
      normalizeOptionalProjectText(request.summary, "工程摘要", 500) ?? null;
    const hash = fingerprint({
      actor,
      commandId: request.commandId,
      linkId: request.linkId,
      projectId: request.projectId,
      appId: request.appId,
      instanceId: request.instanceId ?? null,
      resourceId: request.resourceId,
      resourceKind: request.resourceKind,
      title: request.title,
      summary,
    });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) {
        const replayed = (
          await q.all<ProjectAppLinkRow & Row>(
            "SELECT link_id,project_id,app_id,instance_id,resource_id,resource_kind,title,summary,revision,created_by_principal_id,created_by_actant_id,created_at,updated_at,deleted_at FROM project_app_links WHERE tenant_id=? AND link_id=?",
            [actor.tenantId, earlier],
          )
        )[0];
        if (!replayed)
          throw new PlatformStorageError("not_found", "项目应用关联不存在。");
        return {
          ...replayed,
          summary: replayed.summary ?? null,
          revision: safeInteger(replayed.revision, "关联修订"),
        };
      }
      const targetProject = (
        await q.all<{ kind: string }>(
          "SELECT kind FROM projects WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL",
          [actor.tenantId, request.projectId],
        )
      )[0];
      if (!targetProject)
        throw new PlatformStorageError("not_found", "目标项目不存在。");
      if (targetProject.kind !== "project")
        throw new PlatformStorageError("forbidden", "仅支持关联到普通项目。");
      await this.assertMember(q, actor, request.projectId);
      const instanceRow = request.instanceId
        ? (
            await q.all<{ instance_id: string; state: string }>(
              "SELECT instance_id,state FROM app_instances WHERE tenant_id=? AND app_id=? AND instance_id=?",
              [actor.tenantId, request.appId, request.instanceId],
            )
          )[0]
        : (
            await q.all<{ instance_id: string; state: string }>(
              "SELECT instance_id,state FROM app_instances WHERE tenant_id=? AND app_id=? AND state='active' ORDER BY created_at ASC,instance_id ASC LIMIT 1",
              [actor.tenantId, request.appId],
            )
          )[0];
      if (!instanceRow || instanceRow.state === "disabled")
        throw new PlatformStorageError("not_found", "关联应用实例不可用。");
      const existing = (
        await q.all<{
          link_id: string;
          project_id: string;
          deleted_at: string | null;
        }>(
          `SELECT link_id,project_id,deleted_at FROM project_app_links WHERE tenant_id=? AND app_id=? AND instance_id=? AND resource_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [
            actor.tenantId,
            request.appId,
            instanceRow.instance_id,
            request.resourceId,
          ],
        )
      )[0];
      let savedLinkId = request.linkId;
      if (existing) {
        if (
          existing.deleted_at === null &&
          existing.project_id !== request.projectId
        ) {
          await this.assertMember(q, actor, existing.project_id);
        }
        savedLinkId = existing.link_id;
        await q.change(
          "UPDATE project_app_links SET project_id=?,resource_kind=?,title=?,summary=?,revision=revision+1,updated_at=?,deleted_at=NULL WHERE tenant_id=? AND link_id=?",
          [
            request.projectId,
            request.resourceKind,
            request.title.trim(),
            summary,
            now,
            actor.tenantId,
            savedLinkId,
          ],
        );
      } else {
        await q.change(
          "INSERT INTO project_app_links(tenant_id,link_id,project_id,app_id,instance_id,resource_id,resource_kind,title,summary,revision,created_by_principal_id,created_by_actant_id,created_at,updated_at,deleted_at) VALUES(?,?,?,?,?,?,?,?,?,1,?,?,?,?,NULL)",
          [
            actor.tenantId,
            savedLinkId,
            request.projectId,
            request.appId,
            instanceRow.instance_id,
            request.resourceId,
            request.resourceKind,
            request.title.trim(),
            summary,
            actor.principalId,
            actor.actantId,
            now,
            now,
          ],
        );
      }
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "upsert-project-app-link",
        savedLinkId,
        now,
      );
      const saved = (
        await q.all<ProjectAppLinkRow & Row>(
          "SELECT link_id,project_id,app_id,instance_id,resource_id,resource_kind,title,summary,revision,created_by_principal_id,created_by_actant_id,created_at,updated_at,deleted_at FROM project_app_links WHERE tenant_id=? AND link_id=?",
          [actor.tenantId, savedLinkId],
        )
      )[0]!;
      return {
        ...saved,
        summary: saved.summary ?? null,
        revision: safeInteger(saved.revision, "关联修订"),
      };
    });
  }

  async removeProjectAppLink(
    access: PlatformActor,
    request: {
      commandId: string;
      linkId?: string;
      projectId?: string;
      appId?: string;
      instanceId?: string;
      resourceId?: string;
      now?: string;
    },
  ): Promise<{ linkId: string; projectId: string; deletedAt: string }> {
    const actor = await this.authorize(access);
    if (actor.kind === "agent" && (actor.runtimeTaskRun || !actor.runtimeInputId))
      throw new PlatformStorageError(
        "forbidden",
        "后台自主执行不能移除项目应用关联。",
      );
    requireId(request.commandId, "操作标识");
    if (request.linkId !== undefined) requireId(request.linkId, "关联标识");
    if (request.projectId !== undefined)
      requireId(request.projectId, "项目标识");
    if (request.appId !== undefined) requireAppId(request.appId);
    if (request.instanceId !== undefined)
      requireId(request.instanceId, "应用实例标识");
    if (request.resourceId !== undefined)
      requireBoundedText(request.resourceId, "应用工程标识", 200);
    if (
      !request.linkId &&
      !(request.appId && request.resourceId)
    )
      throw new PlatformStorageError("invalid", "请提供关联标识或应用工程标识。");
    const hash = fingerprint({
      actor,
      commandId: request.commandId,
      linkId: request.linkId ?? null,
      projectId: request.projectId ?? null,
      appId: request.appId ?? null,
      instanceId: request.instanceId ?? null,
      resourceId: request.resourceId ?? null,
    });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      const row = request.linkId
        ? (
            await q.all<{
              link_id: string;
              project_id: string;
              deleted_at: string | null;
            }>(
              `SELECT link_id,project_id,deleted_at FROM project_app_links WHERE tenant_id=? AND link_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
              [actor.tenantId, request.linkId],
            )
          )[0]
        : (
            await q.all<{
              link_id: string;
              project_id: string;
              deleted_at: string | null;
            }>(
              `SELECT link_id,project_id,deleted_at FROM project_app_links WHERE tenant_id=? AND app_id=? AND resource_id=?${request.instanceId ? " AND instance_id=?" : ""} ORDER BY updated_at DESC LIMIT 1${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
              request.instanceId
                ? [
                    actor.tenantId,
                    request.appId!,
                    request.resourceId!,
                    request.instanceId,
                  ]
                : [actor.tenantId, request.appId!, request.resourceId!],
            )
          )[0];
      if (!row)
        throw new PlatformStorageError("not_found", "项目应用关联不存在。");
      if (request.projectId && row.project_id !== request.projectId)
        throw new PlatformStorageError("forbidden", "关联不属于指定项目。");
      if (earlier && row.deleted_at) {
        return {
          linkId: row.link_id,
          projectId: row.project_id,
          deletedAt: row.deleted_at,
        };
      }
      await this.assertMember(q, actor, row.project_id);
      if (!row.deleted_at) {
        await q.change(
          "UPDATE project_app_links SET deleted_at=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND link_id=?",
          [now, now, actor.tenantId, row.link_id],
        );
      }
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "remove-project-app-link",
        row.link_id,
        now,
      );
      return {
        linkId: row.link_id,
        projectId: row.project_id,
        deletedAt: row.deleted_at ?? now,
      };
    });
  }

  async getProjectOverview(
    access: PlatformActor,
    projectId: string,
  ): Promise<ProjectOverviewSnapshot> {
    const actor = await this.authorize(access);
    requireId(projectId, "项目标识");
    type OverviewProjectRaw = Omit<
      ProjectRow,
      "member_principal_ids" | "description" | "instructions" | "context_mode"
    > & {
      description: string | null;
      instructions: string | null;
      context_mode: string | null;
    } & Row;
    type OverviewTaskRaw = Omit<
      TaskListRow,
      | "head_version"
      | "latest_run"
      | "downstream_blocking_count"
      | "response_count"
    > &
      Row;
    type OverviewCountsRaw = {
      total: number | string;
      open: number | string | null;
      active: number | string | null;
      waiting: number | string | null;
      review_ready: number | string | null;
      completed: number | string | null;
    };
    const buildOverviewResult = (
      projectRaw: OverviewProjectRaw,
      memberships: Array<{ principal_id: string }>,
      understanding: ProjectUnderstandingVersion | null,
      countsRow: OverviewCountsRaw,
      focusTasks: TaskListRow[],
      conversationRows: Array<ConversationRow & Row>,
      appLinkTotal: number | string,
      appLinkRows: Array<ProjectAppLinkRow & Row>,
      contentTotal: number | string,
      contentRows: Array<ContentRow & Row>,
    ): ProjectOverviewSnapshot => ({
      project: {
        ...projectRaw,
        description: projectRaw.description ?? null,
        instructions: projectRaw.instructions ?? null,
        context_mode:
          projectRaw.context_mode === "isolated" ? "isolated" : "shared",
        member_principal_ids: memberships.map((member) => member.principal_id),
        revision: safeInteger(projectRaw.revision, "项目修订"),
      },
      understanding,
      taskCounts: {
        total: safeInteger(countsRow.total, "事项总数"),
        open: safeInteger(countsRow.open ?? 0, "待推进数"),
        active: safeInteger(countsRow.active ?? 0, "执行中数"),
        waiting: safeInteger(countsRow.waiting ?? 0, "等待中数"),
        reviewReady: safeInteger(countsRow.review_ready ?? 0, "待验收数"),
        completed: safeInteger(countsRow.completed ?? 0, "已完成数"),
      },
      focusTasks,
      recentConversations: conversationRows.map((row) => ({
        ...row,
        revision: safeInteger(row.revision, "对话修订"),
      })),
      appLinks: appLinkRows.map((row) => ({
        ...row,
        summary: row.summary ?? null,
        revision: safeInteger(row.revision, "关联修订"),
      })),
      recentContent: contentRows.map(normalizeContentRow),
      contentTotal: safeInteger(contentTotal, "资料总数"),
      appLinkTotal: safeInteger(appLinkTotal, "关联工程总数"),
    });
    if (this.backend.kind === "postgres" && actor.kind === "human") {
      const [projectRows, memberships] = await Promise.all([
        this.directRead<OverviewProjectRaw>(
          (tbl) =>
            `SELECT project_id,kind,owner_principal_id,title,description,instructions,context_mode,revision,created_at,updated_at,archived_at,deleted_at FROM ${tbl("projects")} WHERE tenant_id=? AND project_id=?`,
          [actor.tenantId, projectId],
        ),
        this.directRead<{ principal_id: string }>(
          (tbl) =>
            `SELECT principal_id FROM ${tbl("project_members")} WHERE tenant_id=? AND project_id=? ORDER BY principal_id`,
          [actor.tenantId, projectId],
        ),
      ]);
      const projectRaw = projectRows[0];
      if (!projectRaw)
        throw new PlatformStorageError("not_found", "项目不存在。");
      if (!memberships.some((member) => member.principal_id === actor.principalId))
        throw new PlatformStorageError("forbidden", "无权访问这个项目。");
      const contentFromWhere = (tbl: (name: string) => string) =>
        `FROM ${tbl("content_entries")} c JOIN ${tbl("app_instances")} i ON i.tenant_id=c.tenant_id AND i.instance_id=c.instance_id AND i.app_id=c.app_id JOIN ${tbl("project_members")} m ON m.tenant_id=c.tenant_id AND m.project_id=c.project_id JOIN ${tbl("projects")} p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id WHERE c.tenant_id=? AND m.principal_id=? AND c.deleted_at IS NULL AND p.deleted_at IS NULL AND c.project_id=? AND c.archived_at IS NULL`;
      const [
        understandingRows,
        combinedCountsRows,
        focusTaskRows,
        conversationRows,
        appLinkRows,
        contentRows,
      ] = await Promise.all([
        this.directRead<ProjectUnderstandingRow & Row>(
          (tbl) =>
            `SELECT project_id,revision,frame_id,frame_revision,mind_version,body,sources_json,published_by_principal_id,published_by_actant_id,published_at FROM ${tbl("project_understanding_versions")} WHERE tenant_id=? AND project_id=? ORDER BY revision DESC LIMIT 1`,
          [actor.tenantId, projectId],
        ),
        this.directRead<
          OverviewCountsRaw & {
            app_link_total: number | string;
            content_total: number | string;
          }
        >(
          (tbl) =>
            `SELECT t.total, t.open, t.active, t.waiting, t.review_ready, t.completed,
                    (SELECT COUNT(*) FROM ${tbl("project_app_links")} WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL) AS app_link_total,
                    (SELECT COUNT(*) ${contentFromWhere(tbl)}) AS content_total
             FROM (
               SELECT COUNT(*) AS total,
                      COALESCE(SUM(CASE WHEN execution NOT IN ('completed','cancelled') THEN 1 ELSE 0 END),0) AS open,
                      COALESCE(SUM(CASE WHEN execution='active' THEN 1 ELSE 0 END),0) AS active,
                      COALESCE(SUM(CASE WHEN execution='waiting' THEN 1 ELSE 0 END),0) AS waiting,
                      COALESCE(SUM(CASE WHEN execution NOT IN ('completed','cancelled') AND delivery='ready' THEN 1 ELSE 0 END),0) AS review_ready,
                      COALESCE(SUM(CASE WHEN execution='completed' THEN 1 ELSE 0 END),0) AS completed
               FROM ${tbl("tasks")} WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL
             ) t`,
          [
            actor.tenantId,
            projectId,
            actor.tenantId,
            actor.principalId,
            projectId,
            actor.tenantId,
            projectId,
          ],
        ),
        this.directRead<OverviewTaskRaw>(
          (tbl) =>
            `SELECT ${taskSelectColumns("t")} FROM ${tbl("tasks")} t WHERE t.tenant_id=? AND t.project_id=? AND t.deleted_at IS NULL AND t.execution NOT IN ('completed','cancelled') ORDER BY CASE WHEN t.delivery='ready' THEN 0 WHEN t.execution='active' THEN 1 WHEN t.execution='waiting' THEN 2 ELSE 3 END ASC, t.order_rank ASC, t.task_id ASC LIMIT 5`,
          [actor.tenantId, projectId],
        ),
        this.directRead<ConversationRow & Row>(
          (tbl) =>
            `SELECT conversation_id,project_id,kind,title,revision,created_at,updated_at,archived_at FROM ${tbl("conversations")} WHERE tenant_id=? AND project_id=? AND kind='named' ORDER BY CASE WHEN archived_at IS NULL THEN 0 ELSE 1 END ASC, updated_at DESC, conversation_id ASC LIMIT 5`,
          [actor.tenantId, projectId],
        ),
        this.directRead<ProjectAppLinkRow & Row>(
          (tbl) =>
            `SELECT link_id,project_id,app_id,instance_id,resource_id,resource_kind,title,summary,revision,created_by_principal_id,created_by_actant_id,created_at,updated_at,deleted_at FROM ${tbl("project_app_links")} WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL ORDER BY updated_at DESC, link_id ASC LIMIT 6`,
          [actor.tenantId, projectId],
        ),
        this.directRead<ContentRow & Row>(
          (tbl) =>
            `SELECT ${CONTENT_ROW_COLUMNS} ${contentFromWhere(tbl)} ORDER BY c.updated_at DESC,c.content_id DESC LIMIT 6`,
          [actor.tenantId, actor.principalId, projectId],
        ),
      ]);
      const understandingRow = understandingRows[0];
      let understandingSourcesParsed: UnderstandingSource[] = [];
      if (understandingRow) {
        try {
          understandingSourcesParsed = understandingSourcesSchema.parse(
            JSON.parse(understandingRow.sources_json),
          );
        } catch {
          throw new PlatformStorageError(
            "conflict",
            "项目公开理解的来源记录已损坏，拒绝展示。",
          );
        }
      }
      const normalizedTaskHeads = focusTaskRows.map((row) => ({
        ...row,
        order_rank: safeInteger(row.order_rank, "事项顺序"),
        revision: safeInteger(row.revision, "事项修订"),
      }));
      const [currentSources, focusTasks] = await Promise.all([
        understandingRow && understandingSourcesParsed.length
          ? this.directRead<{
              content_id: string;
              title: string;
              app_id: string;
            }>(
              (tbl) =>
                `SELECT content_id,title,app_id FROM ${tbl("content_entries")} WHERE tenant_id=? AND project_id=? AND availability='available' AND deleted_at IS NULL AND content_id IN (${understandingSourcesParsed.map(() => "?").join(",")})`,
              [
                actor.tenantId,
                projectId,
                ...understandingSourcesParsed.map((source) => source.contentId),
              ],
            )
          : Promise.resolve([]),
        normalizedTaskHeads.length
          ? this.transaction(
              (q) => this.attachTaskHeads(q, actor.tenantId, normalizedTaskHeads),
              "read",
            )
          : Promise.resolve([] as TaskListRow[]),
      ]);
      const sourceById = new Map(
        currentSources.map((source) => [source.content_id, source]),
      );
      const understanding: ProjectUnderstandingVersion | null = understandingRow
        ? {
            projectId: understandingRow.project_id,
            revision: safeInteger(understandingRow.revision, "公开理解修订"),
            frameId: understandingRow.frame_id,
            frameRevision: safeInteger(
              understandingRow.frame_revision,
              "公开认知帧修订",
            ),
            mindVersion: safeInteger(understandingRow.mind_version, "认知版本"),
            body: understandingRow.body,
            sources: understandingSourcesParsed.map((source) => ({
              ...source,
              title: sourceById.get(source.contentId)?.title ?? null,
              appId: sourceById.get(source.contentId)?.app_id ?? null,
            })),
            publishedByPrincipalId: understandingRow.published_by_principal_id,
            publishedByActantId: understandingRow.published_by_actant_id,
            publishedAt: understandingRow.published_at,
          }
        : null;
      const countsRow = combinedCountsRows[0]!;
      return buildOverviewResult(
        projectRaw,
        memberships,
        understanding,
        countsRow,
        focusTasks,
        conversationRows,
        countsRow.app_link_total,
        appLinkRows,
        countsRow.content_total,
        contentRows,
      );
    }
    return this.transaction(async (q) => {
      const projectRows = await q.all<OverviewProjectRaw>(
        "SELECT project_id,kind,owner_principal_id,title,description,instructions,context_mode,revision,created_at,updated_at,archived_at,deleted_at FROM projects WHERE tenant_id=? AND project_id=?",
        [actor.tenantId, projectId],
      );
      const projectRaw = projectRows[0];
      if (!projectRaw)
        throw new PlatformStorageError("not_found", "项目不存在。");
      await this.assertProjectReader(q, actor, projectId);
      const memberships = await q.all<{ principal_id: string }>(
        "SELECT principal_id FROM project_members WHERE tenant_id=? AND project_id=? ORDER BY principal_id",
        [actor.tenantId, projectId],
      );
      const contentFilterResult = await this.contentFilter(q, actor, {
        projectId,
      });
      const understanding = await this.understandingVersion(
        q,
        actor.tenantId,
        projectId,
      );
      const countsRows = await q.all<OverviewCountsRaw>(
        "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN execution NOT IN ('completed','cancelled') THEN 1 ELSE 0 END),0) AS open, COALESCE(SUM(CASE WHEN execution='active' THEN 1 ELSE 0 END),0) AS active, COALESCE(SUM(CASE WHEN execution='waiting' THEN 1 ELSE 0 END),0) AS waiting, COALESCE(SUM(CASE WHEN execution NOT IN ('completed','cancelled') AND delivery='ready' THEN 1 ELSE 0 END),0) AS review_ready, COALESCE(SUM(CASE WHEN execution='completed' THEN 1 ELSE 0 END),0) AS completed FROM tasks WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL",
        [actor.tenantId, projectId],
      );
      const taskRows = await q.all<OverviewTaskRaw>(
        `SELECT ${taskSelectColumns("t")} FROM tasks t WHERE t.tenant_id=? AND t.project_id=? AND t.deleted_at IS NULL AND t.execution NOT IN ('completed','cancelled') ORDER BY CASE WHEN t.delivery='ready' THEN 0 WHEN t.execution='active' THEN 1 WHEN t.execution='waiting' THEN 2 ELSE 3 END ASC, t.order_rank ASC, t.task_id ASC LIMIT 5`,
        [actor.tenantId, projectId],
      );
      const focusTasks = await this.attachTaskHeads(
        q,
        actor.tenantId,
        taskRows.map((row) => ({
          ...row,
          order_rank: safeInteger(row.order_rank, "事项顺序"),
          revision: safeInteger(row.revision, "事项修订"),
        })),
      );
      const conversationRows = await q.all<ConversationRow & Row>(
        "SELECT conversation_id,project_id,kind,title,revision,created_at,updated_at,archived_at FROM conversations WHERE tenant_id=? AND project_id=? AND kind='named' ORDER BY CASE WHEN archived_at IS NULL THEN 0 ELSE 1 END ASC, updated_at DESC, conversation_id ASC LIMIT 5",
        [actor.tenantId, projectId],
      );
      const appLinkTotalRows = await q.all<{ total: number | string }>(
        "SELECT COUNT(*) AS total FROM project_app_links WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL",
        [actor.tenantId, projectId],
      );
      const appLinkRows = await q.all<ProjectAppLinkRow & Row>(
        "SELECT link_id,project_id,app_id,instance_id,resource_id,resource_kind,title,summary,revision,created_by_principal_id,created_by_actant_id,created_at,updated_at,deleted_at FROM project_app_links WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL ORDER BY updated_at DESC, link_id ASC LIMIT 6",
        [actor.tenantId, projectId],
      );
      const contentTotalRows = await q.all<{ total: number | string }>(
        `SELECT COUNT(*) AS total ${contentFilterResult.fromWhere}`,
        contentFilterResult.values,
      );
      const contentRows = await q.all<ContentRow & Row>(
        `SELECT ${CONTENT_ROW_COLUMNS} ${contentFilterResult.fromWhere} ORDER BY c.updated_at DESC,c.content_id DESC LIMIT 6`,
        contentFilterResult.values,
      );
      return buildOverviewResult(
        projectRaw,
        memberships,
        understanding,
        countsRows[0]!,
        focusTasks,
        conversationRows,
        appLinkTotalRows[0]!.total,
        appLinkRows,
        contentTotalRows[0]!.total,
        contentRows,
      );
    }, "read");
  }

  private async assertCognitiveRetirementQuiescent(
    q: Query,
    tenantId: string,
    projectId: string,
  ) {
    const commands = this.cognitiveCommands(q, tenantId);
    if (await commands.hasOpenCommands(projectId))
      throw new PlatformStorageError(
        "conflict",
        "项目仍有尚未确定结果的应用命令，不能归档或删除。",
      );
    if (await commands.hasPendingProjection(projectId))
      throw new PlatformStorageError(
        "conflict",
        "应用命令已提交，但原件目录尚未补齐，不能归档或删除。",
      );
  }

  /** Hold new work out while the trusted Host checks exact Runtime work.
   * A retry of the same command resumes the fence; another command cannot
   * replace it. No visible project state or revision changes here. */
  async beginProjectRetirement(
    access: PlatformActor,
    request: ProjectRetirementRequest,
  ): Promise<"fenced" | "completed"> {
    const actor = await this.authorize(access);
    requireId(request.commandId, "操作标识");
    requireId(request.projectId, "项目标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1 ||
      !["archived", "deleted"].includes(request.state)
    )
      throw new PlatformStorageError("invalid", "项目退役请求无效。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) {
        if (earlier !== request.projectId)
          throw new PlatformStorageError("conflict", "操作回执与项目不一致。");
        return "completed" as const;
      }
      const current = (
        await q.all<ProjectRow & Row>(
          `SELECT project_id,kind,revision,archived_at,deleted_at FROM projects WHERE tenant_id=? AND project_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, request.projectId],
        )
      )[0];
      if (!current) throw new PlatformStorageError("not_found", "项目不存在。");
      await this.assertProjectReader(q, actor, request.projectId);
      if (current.kind !== "project")
        throw new PlatformStorageError("forbidden", "默认空间不能归档或删除。");
      if (
        safeInteger(current.revision, "项目修订") !== request.expectedRevision
      )
        throw new PlatformStorageError("conflict", "项目已更新，请重新读取。");
      if (
        (request.state === "archived" && current.archived_at !== null) ||
        current.deleted_at !== null
      )
        throw new PlatformStorageError("conflict", "项目状态未变化。");
      await this.assertCognitiveRetirementQuiescent(
        q,
        actor.tenantId,
        request.projectId,
      );
      const pending = (
        await q.all<{ command_id: string; request_hash: string }>(
          "SELECT command_id,request_hash FROM project_retirements WHERE tenant_id=? AND project_id=?",
          [actor.tenantId, request.projectId],
        )
      )[0];
      if (pending) {
        if (
          pending.command_id !== request.commandId ||
          pending.request_hash !== hash
        )
          throw new PlatformStorageError(
            "conflict",
            "项目正在处理另一次归档或删除。",
          );
        return "fenced" as const;
      }
      await q.change(
        "INSERT INTO project_retirements(tenant_id,project_id,command_id,request_hash,target_state,expected_revision,begun_at) VALUES(?,?,?,?,?,?,?)",
        [
          actor.tenantId,
          request.projectId,
          request.commandId,
          hash,
          request.state,
          request.expectedRevision,
          request.now ?? new Date().toISOString(),
        ],
      );
      return "fenced" as const;
    });
  }

  /** An inconclusive or blocked Runtime check restores admission without
   * changing project state. Retrying the abort is harmless. */
  async abortProjectRetirement(
    access: PlatformActor,
    request: ProjectRetirementRequest,
  ): Promise<void> {
    const actor = await this.authorize(access);
    requireId(request.commandId, "操作标识");
    requireId(request.projectId, "项目标识");
    const hash = fingerprint({ actor, ...request, now: undefined });
    await this.transaction(async (q) => {
      const pending = (
        await q.all<{ command_id: string; request_hash: string }>(
          "SELECT command_id,request_hash FROM project_retirements WHERE tenant_id=? AND project_id=?",
          [actor.tenantId, request.projectId],
        )
      )[0];
      if (!pending) return;
      await this.assertProjectReader(q, actor, request.projectId);
      if (
        pending.command_id !== request.commandId ||
        pending.request_hash !== hash
      )
        throw new PlatformStorageError("conflict", "项目退役请求已变化。");
      await q.change(
        "DELETE FROM project_retirements WHERE tenant_id=? AND project_id=? AND command_id=?",
        [actor.tenantId, request.projectId, request.commandId],
      );
    });
  }

  /** Host-only, paged provenance for a fenced project. A missing source or
   * unconfirmed admission is uncertainty, never evidence of quiescence. */
  async projectRetirementRoutines(access:PlatformActor,projectId:string,commandId:string,after?:{principalId:string;key:string}){
    const actor=await this.authorize(access);
    return this.transaction(async q=>{
      await this.assertProjectReader(q,actor,projectId);
      const fence=await q.all("SELECT 1 FROM project_retirements WHERE tenant_id=? AND project_id=? AND command_id=?",[actor.tenantId,projectId,commandId]);
      if(!fence.length)throw new PlatformStorageError("conflict","项目状态已变化。");
      return routineRetirementPage(q,actor.tenantId,projectId,after);
    },"read");
  }

  async projectRetirementRuns(
    access: PlatformActor,
    projectId: string,
    commandId: string,
    afterSequence = 0,
  ): Promise<ProjectRetirementRun[]> {
    const actor = await this.authorize(access);
    requireId(projectId, "项目标识");
    requireId(commandId, "操作标识");
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0)
      throw new PlatformStorageError("invalid", "执行游标无效。");
    return this.transaction(async (q) => {
      await this.assertProjectReader(q, actor, projectId);
      const fence = await q.all(
        "SELECT 1 AS pending FROM project_retirements WHERE tenant_id=? AND project_id=? AND command_id=?",
        [actor.tenantId, projectId, commandId],
      );
      if (!fence.length)
        throw new PlatformStorageError("conflict", "项目退役栅栏不存在。");
      const pending = await q.all<{
        task_id: string;
        project_id: string | null;
        task_title: string | null;
      }>(
        "SELECT o.aggregate_id AS task_id,v.project_id,CASE WHEN v.project_id=? THEN COALESCE(t.title,v.title) ELSE NULL END AS task_title FROM outbox o LEFT JOIN task_versions v ON v.tenant_id=o.tenant_id AND v.task_id=o.aggregate_id AND v.revision=o.aggregate_revision LEFT JOIN tasks t ON t.tenant_id=o.tenant_id AND t.task_id=o.aggregate_id WHERE o.tenant_id=? AND o.event_kind='task.run_requested' AND o.delivered_at IS NULL AND (v.project_id=? OR v.project_id IS NULL) ORDER BY o.created_at,o.event_id LIMIT 11",
        [projectId, actor.tenantId, projectId],
      );
      if (pending.length) {
        const hasMore = pending.length > 10;
        const blockers: ProjectRetirementBlocker[] = pending
          .slice(0, 10)
          .map((row) => ({
            kind: "pending_request",
            taskId: row.project_id === projectId ? row.task_id : null,
            taskTitle: row.project_id === projectId ? (row.task_title ?? row.task_id) : null,
            reason:
              row.project_id === projectId
                ? "存在尚未确认投递到 Runtime 的执行请求"
                : "存在尚未确认投递且来源项目待核验的执行请求",
          }));
        const details: ProjectRetirementConflictDetails = {
          kind: "project_retirement_blocked",
          blockers,
          hasMore,
        };
        throw new PlatformStorageError(
          "conflict",
          formatProjectRetirementBlockedMessage(blockers, hasMore),
          "project_retirement_blocked",
          details,
        );
      }
      const rows = await q.all<{
        sequence: number | string;
        task_id: string;
        run_number: number | string;
        project_id: string | null;
        task_title: string | null;
        request_interval_seconds: number | string | null;
        bridge_source_stopped: number | string;
        bridge_stop_requested: number | string;
        bridge_control_pending: string | null;
        has_watch_sources: number | string;
        runtime_session_id: string;
        runtime_schedule_id: string;
        runtime_thread_id: string;
      }>(
        "SELECT l.sequence,l.task_id,l.run_number,v.project_id,COALESCE(t.title,v.title) AS task_title,l.request_interval_seconds,l.bridge_source_stopped,l.bridge_stop_requested,l.bridge_control_pending,CASE WHEN EXISTS(SELECT 1 FROM task_run_watch_sources w WHERE w.tenant_id=l.tenant_id AND w.task_id=l.task_id AND w.run_number=l.run_number) THEN 1 ELSE 0 END AS has_watch_sources,l.runtime_session_id,l.runtime_schedule_id,l.runtime_thread_id FROM task_run_links l LEFT JOIN task_versions v ON v.tenant_id=l.tenant_id AND v.task_id=l.task_id AND v.revision=l.task_revision LEFT JOIN tasks t ON t.tenant_id=l.tenant_id AND t.task_id=l.task_id WHERE l.tenant_id=? AND (v.project_id=? OR v.project_id IS NULL) AND l.sequence>? ORDER BY l.sequence LIMIT 50",
        [actor.tenantId, projectId, afterSequence],
      );
      const result: ProjectRetirementRun[] = [];
      for (const row of rows) {
        if (row.project_id !== projectId)
          throw new PlatformStorageError(
            "conflict",
            "事项执行缺少确切的项目来源，不能归档或删除。",
          );
        const scheduleId = row.runtime_schedule_id;
        if (!/^task_[a-f0-9]{40}$/.test(scheduleId))
          throw new PlatformStorageError("conflict", "事项执行引用不完整。");
        const admission = await this.taskRunAdmission(
          q,
          actor.tenantId,
          `task_run_${scheduleId.slice(5)}`,
        );
        if (
          admission.projectId !== projectId ||
          admission.sessionId !== row.runtime_session_id ||
          admission.request.id !== scheduleId
        )
          throw new PlatformStorageError(
            "conflict",
            "事项执行来源与项目不一致。",
          );
        result.push({
          sequence: safeInteger(row.sequence, "事项执行顺序"),
          taskId: row.task_id,
          taskTitle: row.task_title ?? row.task_id,
          runNumber: safeInteger(row.run_number, "事项执行次数"),
          requestIntervalSeconds: nullableSafeInteger(
            row.request_interval_seconds,
            "周期秒数",
          ),
          sourceWatchOpen:
            Number(row.bridge_source_stopped) !== 1 &&
            Number(row.has_watch_sources) === 1,
          bridgeStopRequested: Number(row.bridge_stop_requested) === 1,
          bridgeControlPending: row.bridge_control_pending,
          runtime: {
            sessionId: row.runtime_session_id,
            scheduleId,
            threadId: row.runtime_thread_id,
          },
          access: {
            principalId: admission.principalId,
            actantId: admission.humanActantId,
          },
        });
      }
      return result;
    }, "read");
  }

  /** Only the trusted Host calls this after checking the fenced project's
   * exact Runtime input and Schedule/Thread references. */
  async completeProjectRetirement(
    access: PlatformActor,
    request: ProjectRetirementRequest,
  ): Promise<string> {
    const actor = await this.authorize(access);
    requireId(request.commandId, "操作标识");
    requireId(request.projectId, "项目标识");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const current = (
        await q.all<ProjectRow & Row>(
          `SELECT revision,archived_at,deleted_at FROM projects WHERE tenant_id=? AND project_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, request.projectId],
        )
      )[0];
      if (!current) throw new PlatformStorageError("not_found", "项目不存在。");
      await this.assertProjectReader(q, actor, request.projectId);
      const pending = (
        await q.all<{
          command_id: string;
          request_hash: string;
          target_state: string;
          expected_revision: number | string;
        }>(
          "SELECT command_id,request_hash,target_state,expected_revision FROM project_retirements WHERE tenant_id=? AND project_id=?",
          [actor.tenantId, request.projectId],
        )
      )[0];
      if (
        !pending ||
        pending.command_id !== request.commandId ||
        pending.request_hash !== hash ||
        pending.target_state !== request.state ||
        safeInteger(pending.expected_revision, "项目退役修订") !==
          request.expectedRevision ||
        safeInteger(current.revision, "项目修订") !== request.expectedRevision
      )
        throw new PlatformStorageError("conflict", "项目退役状态已变化。");
      await this.assertCognitiveRetirementQuiescent(
        q,
        actor.tenantId,
        request.projectId,
      );
      const previousState =
        current.deleted_at !== null
          ? "deleted"
          : current.archived_at !== null
            ? "archived"
            : "active";
      const changed = await q.change(
        "UPDATE projects SET archived_at=?,deleted_at=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND project_id=? AND revision=?",
        [
          request.state === "archived" ? now : current.archived_at,
          request.state === "deleted" ? now : null,
          now,
          actor.tenantId,
          request.projectId,
          request.expectedRevision,
        ],
      );
      if (changed !== 1)
        throw new PlatformStorageError("conflict", "项目已更新，请重新读取。");
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "change-project-state",
        request.projectId,
        now,
        actor.runtimeInputId,
        true,
        this.projectStateNavigationEffects(previousState, request.state),
      );
      await q.change(
        "DELETE FROM project_retirements WHERE tenant_id=? AND project_id=? AND command_id=?",
        [actor.tenantId, request.projectId, request.commandId],
      );
      return request.projectId;
    });
  }

  /** Recovery is safe with the current authority boundary. Retirement goes
   * through the Host's fence and Runtime check, never this direct mutation. */
  async changeProjectState(
    access: PlatformActor,
    request: {
      commandId: string;
      projectId: string;
      expectedRevision: number;
      state: "active" | "archived" | "deleted";
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    requireId(request.commandId, "操作标识");
    requireId(request.projectId, "项目标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1
    )
      throw new PlatformStorageError("invalid", "项目修订无效。");
    if (!["active", "archived", "deleted"].includes(request.state))
      throw new PlatformStorageError("invalid", "项目状态无效。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      const current = (
        await q.all<ProjectRow & Row>(
          `SELECT project_id,kind,revision,archived_at,deleted_at FROM projects WHERE tenant_id=? AND project_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, request.projectId],
        )
      )[0];
      if (!current) throw new PlatformStorageError("not_found", "项目不存在。");
      await this.assertProjectReader(q, actor, request.projectId);
      if (earlier) return earlier;
      await this.assertProjectNotRetiring(q, actor, request.projectId);
      if (current.kind !== "project")
        throw new PlatformStorageError("forbidden", "默认空间不能归档或删除。");
      if (
        safeInteger(current.revision, "项目修订") !== request.expectedRevision
      )
        throw new PlatformStorageError("conflict", "项目已更新，请重新读取。");
      const currentState =
        current.deleted_at !== null
          ? "deleted"
          : current.archived_at !== null
            ? "archived"
            : "active";
      if (currentState === request.state)
        throw new PlatformStorageError("conflict", "项目状态未变化。");
      if (request.state !== "active")
        throw new PlatformStorageError(
          "conflict",
          "项目归档与删除尚未完成运行中工作校验；项目未改变。",
        );
      const changed = await q.change(
        "UPDATE projects SET archived_at=NULL,deleted_at=NULL,revision=revision+1,updated_at=? WHERE tenant_id=? AND project_id=? AND revision=?",
        [now, actor.tenantId, request.projectId, request.expectedRevision],
      );
      if (changed !== 1)
        throw new PlatformStorageError("conflict", "项目已更新，请重新读取。");
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "change-project-state",
        request.projectId,
        now,
        actor.runtimeInputId,
        true,
        this.projectStateNavigationEffects(currentState, request.state),
      );
      return request.projectId;
    });
  }

  /** General app/Session permission at a live project and provider route.
   * Creating a catalog original uses the narrower authorizeContentProject. */
  async authorizeApplicationProject(
    access: PlatformActor,
    instanceId: string,
    appId: string,
    projectId: string,
    provider?: ApplicationProviderRoute,
  ) {
    return this.authorizeAppProject(
      access,
      instanceId,
      appId,
      projectId,
      provider,
      false,
    );
  }

  /** New originals belong to a project or personal content desk. This is
   * deliberately narrower than app/Session access in a dialogue or inbox. */
  async authorizeContentProject(
    access: PlatformActor,
    instanceId: string,
    appId: string,
    projectId: string,
    provider?: ApplicationProviderRoute,
  ) {
    return this.authorizeAppProject(
      access,
      instanceId,
      appId,
      projectId,
      provider,
      true,
    );
  }

  /** Resolve a foreground conversation's default catalog without changing the
   * executor's scope. The actual operation still checks the destination ACL. */
  async agentContentProject(
    access: PlatformActor,
    requested?: string,
    purpose: "read" | "create" | "reference" = "read",
  ): Promise<{ projectId: string; title: string }> {
    const actor = await this.authorize(access);
    const sourceId = actor.scopeProjectId;
    if (actor.kind !== "agent" || !sourceId)
      throw new PlatformStorageError("forbidden", "缺少原始输入的项目范围。");
    if (requested !== undefined) requireId(requested, "项目标识");
    return this.transaction(async (q) => {
      const grant = this.collaboratorOf(actor);
      const owner = grant?.ownerPrincipalId ?? actor.principalId;
      const source = (
        await q.all<{
          kind: string;
          owner_principal_id: string | null;
          title: string;
        }>(
          "SELECT kind,owner_principal_id,title FROM projects WHERE tenant_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL",
          [actor.tenantId, sourceId],
        )
      )[0];
      if (!source)
        throw new PlatformStorageError("forbidden", "原始对话空间不可用。");
      if (actor.runtimeTaskRun || source.kind !== "dialogue") {
        if (requested !== undefined && requested !== sourceId)
          throw new PlatformStorageError(
            "forbidden",
            "不能超出原始输入的项目范围。",
          );
        return { projectId: sourceId, title: source.title };
      }
      if (source.owner_principal_id !== owner)
        throw new PlatformStorageError("forbidden", "无权访问这个对话空间。");
      if (grant) await this.assertCollaboratorAgentExecutor(q, actor, grant);
      else await this.assertMember(q, actor, sourceId, false);
      if (requested !== undefined) {
        // An explicit but unavailable destination must never become unfiled.
        if (grant)
          await this.assertCollaboratorContentProjectAllowed(
            q,
            actor,
            grant,
            requested,
            purpose === "create",
          );
        else await this.assertMember(q, actor, requested, false);
        const [project] = await q.all<{
          kind: string;
          owner_principal_id: string | null;
          title: string;
        }>(
          "SELECT kind,owner_principal_id,title FROM projects WHERE tenant_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL",
          [actor.tenantId, requested],
        );
        // A native read carries a catalog reference, which can point at the
        // owner's unfiled desk as well as an explicitly authorized project.
        if (
          project?.kind !== "project" &&
          !(
            purpose === "reference" &&
            project?.kind === "desk" &&
            project.owner_principal_id === owner
          )
        )
          throw new PlatformStorageError(
            "invalid",
            "请指定有效且可访问的项目。",
          );
        return { projectId: requested, title: project.title };
      }
      const desks = await q.all<{ project_id: string; title: string }>(
        "SELECT project_id,title FROM projects WHERE tenant_id=? AND owner_principal_id=? AND kind='desk' AND archived_at IS NULL AND deleted_at IS NULL LIMIT 2",
        [actor.tenantId, owner],
      );
      if (desks.length !== 1)
        throw new PlatformStorageError("conflict", "未归项目资料空间不可用。");
      return { projectId: desks[0]!.project_id, title: desks[0]!.title };
    }, "read");
  }

  private async assertContentDestination(
    q: Query,
    tenantId: string,
    projectId: string,
  ) {
    const project = (
      await q.all<{ kind: string }>(
        "SELECT kind FROM projects WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL",
        [tenantId, projectId],
      )
    )[0];
    if (!project || !["project", "desk"].includes(project.kind))
      throw new PlatformStorageError("invalid", "内容只能归入项目或无项目。");
  }

  private async authorizeAppProject(
    access: PlatformActor,
    instanceId: string,
    appId: string,
    projectId: string,
    provider: ApplicationProviderRoute | undefined,
    contentDestination: boolean,
  ) {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError(
        "forbidden",
        "资源提供方不能创建项目内容。",
      );
    requireId(projectId, "项目标识");
    requireId(instanceId, "应用实例标识");
    requireAppId(appId);
    await this.transaction(async (q) => {
      const grant = this.collaboratorOf(actor);
      if (grant) {
        await this.assertCollaboratorContentProjectAllowed(
          q,
          actor,
          grant,
          projectId,
          contentDestination,
        );
      } else {
        await this.assertMember(q, actor, projectId, false);
      }
      if (contentDestination)
        await this.assertContentDestination(q, actor.tenantId, projectId);
      const instances = await q.all<{
        app_id: string;
        route_kind: string;
        route_ref: string;
        node_id: string | null;
      }>(
        "SELECT app_id,route_kind,route_ref,node_id FROM app_instances WHERE tenant_id=? AND instance_id=? AND state='active'",
        [actor.tenantId, instanceId],
      );
      if (!instances.length)
        throw new PlatformStorageError("not_found", "应用实例不可用。");
      if (instances[0]!.app_id !== appId)
        throw new PlatformStorageError("invalid", "应用实例与应用类型不符。");
      if (provider && !matchesApplicationProviderRoute(instances[0]!, provider))
        throw new PlatformStorageError(
          "conflict",
          "应用原件已不由当前保存方提供。",
        );
    }, "read");
    return {
      tenantId: actor.tenantId,
      principalId: actor.principalId,
      actantId: actor.actantId,
      kind: actor.kind === "collaborator" ? "human" : actor.kind,
      runtimeInputId: actor.runtimeInputId,
      runtimeTaskRunEventId: actor.runtimeTaskRun?.eventId ?? null,
    };
  }

  /** Resolve a live app-owned original through the Platform directory. This
   * grants access to the current project, not to a model-supplied object ID.
   * A read can inspect a retired project for recovery; a write requires an
   * active one.
   * The app still owns and checks its exact version before committing.
   */
  async authorizeApplicationObject(
    access: PlatformActor,
    instanceId: string,
    appId: string,
    objectId: string,
    operation: "read" | "write" = "write",
    provider?: ApplicationProviderRoute,
  ) {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "资源提供方不能修改内容。");
    requireId(instanceId, "应用实例标识");
    requireAppId(appId);
    requireId(objectId, "应用原件标识");
    const entry = await this.transaction(
      (q) =>
        this.authorizeApplicationObjectRow(
          q,
          actor,
          instanceId,
          appId,
          objectId,
          operation,
          provider,
        ),
      "read",
    );
    return {
      tenantId: actor.tenantId,
      principalId: actor.principalId,
      actantId: actor.actantId,
      kind: actor.kind === "collaborator" ? "human" : actor.kind,
      runtimeInputId: actor.runtimeInputId,
      runtimeTaskRunEventId: actor.runtimeTaskRun?.eventId ?? null,
      contentId: entry.content_id,
      projectId: entry.project_id,
      objectKind: entry.kind,
      observedVersionRef: entry.observed_version_ref,
      catalogRevision: safeInteger(entry.revision, "目录修订"),
    };
  }

  /** A channel is evidence of origin, not a capability. Recheck the exact
   * inbound delivery and the current owner DM on every page, including cursors. */
  private async assertReaderChannel(
    q: Query,
    actor: ResolvedActor,
    input: Extract<ReaderInput, { kind: "channel" }>,
  ) {
    const [bound] = await q.all(
      `SELECT 1 AS allowed FROM channel_accounts a
       JOIN channel_deliveries d ON d.tenant_id=a.tenant_id AND d.account_id=a.account_id
         AND d.direction='inbound' AND d.origin='im' AND d.state='delivered'
         AND d.peer_id=a.owner_peer_id
       JOIN channel_peer_bindings b ON b.tenant_id=a.tenant_id AND b.account_id=a.account_id
         AND b.scope='owner_dm' AND b.peer_id=a.owner_peer_id AND b.state='active'
         AND b.identity_id=a.owner_identity_id AND b.conversation_id=a.conversation_id
       JOIN conversations v ON v.tenant_id=b.tenant_id AND v.conversation_id=b.conversation_id
         AND v.project_id=b.project_id AND v.archived_at IS NULL
       JOIN principal_identities i ON i.tenant_id=b.tenant_id AND i.identity_id=b.identity_id
         AND i.platform_principal_id=a.owner_principal_id AND i.runtime_principal_id=b.runtime_principal_id
         AND i.subject_kind='owner' AND i.revoked_at IS NULL AND i.provider_kind=a.channel
         AND i.provider_account_id=a.external_account_id AND i.external_subject_id=b.peer_id
       WHERE a.tenant_id=? AND a.account_id=? AND a.owner_principal_id=? AND a.channel=?
         AND a.conversation_id=? AND a.deleted_at IS NULL AND a.status NOT IN ('paused','auth_expired')
         AND b.project_id=? AND b.runtime_principal_id=? AND d.runtime_session_id=? AND d.runtime_input_id=?
         AND d.created_at>=i.created_at AND d.created_at>=b.created_at LIMIT 1`,
      [
        actor.tenantId, input.accountId, actor.principalId, input.channel,
        input.conversationId, actor.scopeProjectId!, input.runtimePrincipalId,
        input.sessionId, actor.runtimeInputId,
      ],
    );
    if (!bound)
      throw new PlatformStorageError("forbidden", "阅读请求的通道绑定已失效。");
  }

  /** Reader discovery and cross-project publication references share one
   * live predicate. Neither the locator nor the cursor specifies authority. */
  async agentReaderEntries(
    access: PlatformActor,
    instances: { objects: string; reader?: string },
    request:
      | { publication: string; projectId: string }
      | { limit: number; before?: { key: string; contentId: string } },
  ) {
    const actor = await this.authorize(access);
    const sourceId = actor.scopeProjectId;
    if (actor.kind !== "agent" || !sourceId)
      throw new PlatformStorageError("forbidden", "缺少阅读请求的项目范围。");
    const exact = "publication" in request;
    if (exact) {
      requireId(request.publication, "内容标识");
      requireId(request.projectId, "项目标识");
    } else {
      if (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 100)
        throw new PlatformStorageError("invalid", "阅读目录分页大小无效。");
      if (request.before) {
        this.assertValidTimestamp(request.before.key, "目录游标");
        requireId(request.before.contentId, "内容标识");
      }
    }
    return this.transaction(async (q) => {
      const input = actor.readerInput;
      const [source] = await q.all<{ kind: string; owner_principal_id: string | null }>(
        "SELECT kind,owner_principal_id FROM projects WHERE tenant_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL",
        [actor.tenantId, sourceId],
      );
      if (!source)
        throw new PlatformStorageError("forbidden", "原始对话空间不可用。");
      const personal = input && actor.runtimeInputId && actor.initiatingHumanActantId &&
        !actor.runtimeTaskRun && !actor.collaborator &&
        source.owner_principal_id === actor.principalId &&
        (source.kind === "dialogue" || source.kind === "desk");
      if (exact && !personal)
        throw new PlatformStorageError("forbidden", "读物不属于本次输入的项目。");
      if (personal && input.kind === "channel")
        await this.assertReaderChannel(q, actor, input);
      const { fromWhere, values } = await this.contentFilter(
        q, actor,
        {
          projectId: personal ? undefined : sourceId,
          availability: "available",
          ...(exact ? { contentIds: [request.publication] } : {}),
        },
        exact ? undefined : "live-updated",
      );
      // Documents retain the existing project catalog. Only publications
      // can additionally appear from a personal desk / equal-audience project.
      let where = " AND i.state='active' AND p.archived_at IS NULL AND (";
      if (!exact) {
        where += "(c.app_id='morphz.objects' AND c.kind='document' AND c.instance_id=? AND c.project_id=?) OR ";
        values.push(instances.objects, sourceId);
      }
      where += "(c.app_id='morphz.reader' AND c.kind='publication' AND c.instance_id=?))";
      values.push(instances.reader ?? null);
      if (personal) {
        where += " AND (p.project_id=? OR p.kind='project' OR (p.kind='desk' AND p.owner_principal_id=?))";
        values.push(sourceId, actor.principalId);
      }
      if (exact) {
        where += " AND c.project_id=?";
        values.push(request.projectId);
      } else if (request.before) {
        where += " AND (c.updated_at,c.content_id)<(?,?)";
        values.push(request.before.key, request.before.contentId);
      }
      values.push(exact ? 1 : request.limit);
      return q.all<{
        content_id: string;
        kind: string;
        title: string;
        observed_version_ref: string;
        updated_at: string;
      }>(
        `SELECT c.content_id,c.kind,c.title,c.observed_version_ref,c.updated_at
         ${fromWhere}${where} ORDER BY c.updated_at DESC,c.content_id DESC LIMIT ?`,
        values,
      );
    }, "read");
  }

  /** Single-transaction fused catalog read + application object authorization for ReaderService. */
  async authorizeReaderContent(
    access: PlatformActor,
    contentId: string,
    request: {
      objectsInstanceId: string;
      readerInstanceId: string;
      objectsProvider: ApplicationProviderRoute;
      readerProvider: ApplicationProviderRoute;
      operation?: "read" | "write";
    },
  ) {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "资源提供方不能修改内容。");
    requireId(contentId, "内容标识");
    const operation = request.operation ?? "read";
    const grant = this.collaboratorOf(actor);
    const row = await this.transaction(async (q) => {
      const found = (
        await q.all<
          ContentRow &
            Row & {
              instance_state: string;
              route_kind: string;
              route_ref: string;
              node_id: string | null;
            }
        >(
          `SELECT ${CONTENT_ROW_COLUMNS},i.state AS instance_state,i.route_kind,i.route_ref,i.node_id
           FROM content_entries c
           JOIN app_instances i ON i.tenant_id=c.tenant_id AND i.instance_id=c.instance_id AND i.app_id=c.app_id
           JOIN project_members m ON m.tenant_id=c.tenant_id AND m.project_id=c.project_id
           JOIN projects p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id
           WHERE c.tenant_id=? AND c.content_id=? AND m.principal_id=? AND c.deleted_at IS NULL AND p.deleted_at IS NULL`,
          [actor.tenantId, contentId, grant ? grant.ownerPrincipalId : actor.principalId],
        )
      )[0];
      if (!found)
        throw new PlatformStorageError("not_found", "内容不存在或无权访问。");
      if (grant) {
        await this.assertCollaboratorContentAccess(
          q,
          actor,
          grant,
          found.content_id,
          found.project_id,
          operation,
        );
      } else {
        await this.assertProjectReader(q, actor, found.project_id);
      }
      if (
        !(
          (found.app_id === "morphz.objects" &&
            found.instance_id === request.objectsInstanceId &&
            found.kind === "document") ||
          (found.app_id === "morphz.reader" &&
            found.instance_id === request.readerInstanceId &&
            found.kind === "publication")
        ) ||
        found.availability !== "available"
      )
        throw new Error("所选内容不是可阅读的文档原件。");
      if (found.instance_state !== "active")
        throw new PlatformStorageError("not_found", "内容或应用实例不可用。");
      const provider =
        found.app_id === "morphz.reader"
          ? request.readerProvider
          : request.objectsProvider;
      if (!matchesApplicationProviderRoute(found, provider))
        throw new PlatformStorageError(
          "conflict",
          "应用原件已不由当前保存方提供。",
        );
      if (operation === "write" && !grant)
        await this.assertMember(q, actor, found.project_id, false, true);
      return found;
    }, "read");
    return {
      entry: normalizeContentRow(row),
      identity: {
        tenantId: actor.tenantId,
        principalId: actor.principalId,
        actantId: actor.actantId,
        kind: actor.kind,
        runtimeInputId: actor.runtimeInputId,
        runtimeTaskRunEventId: actor.runtimeTaskRun?.eventId ?? null,
        contentId: row.content_id,
        projectId: row.project_id,
        objectKind: row.kind,
        observedVersionRef: row.observed_version_ref,
        catalogRevision: safeInteger(row.revision, "目录修订"),
      },
    };
  }

  /** Shared exact catalog guard. Legacy callers retain their existing policy;
   * new operation resolution also holds the live row and supplies its already
   * capabilities-verified executor, without identity I/O inside this q. */
  private async authorizeApplicationObjectRow(
    q: Query,
    actor: ResolvedActor,
    instanceId: string,
    appId: string,
    objectId: string,
    operation: "read" | "write",
    provider?: ApplicationProviderRoute,
    executor?: PreparedExecutor,
    forWrite = false,
  ) {
    const row = (
      await q.all<{
        content_id: string;
        project_id: string;
        kind: string;
        observed_version_ref: string | null;
        availability: string;
        revision: number | string;
        route_kind: string;
        route_ref: string;
        node_id: string | null;
      }>(
        `SELECT c.content_id,c.project_id,c.kind,c.observed_version_ref,c.availability,c.revision,i.route_kind,i.route_ref,i.node_id FROM content_entries c JOIN app_instances i ON i.tenant_id=c.tenant_id AND i.instance_id=c.instance_id AND i.app_id=c.app_id WHERE c.tenant_id=? AND c.instance_id=? AND c.app_id=? AND c.app_object_id=? AND c.deleted_at IS NULL AND i.state='active'${forWrite && this.backend.kind === "postgres" ? " FOR SHARE OF c,i" : ""}`,
        [actor.tenantId, instanceId, appId, objectId],
      )
    )[0];
    if (!row)
      throw new PlatformStorageError("not_found", "内容或应用实例不可用。");
    if (provider && !matchesApplicationProviderRoute(row, provider))
      throw new PlatformStorageError(
        "conflict",
        "应用原件已不由当前保存方提供。",
      );
    const grant = this.collaboratorOf(actor);
    if (grant) {
      await this.assertCollaboratorContentAccess(
        q,
        actor,
        grant,
        row.content_id,
        row.project_id,
        operation,
        executor,
      );
      return row;
    }
    if (operation === "read")
      await this.assertProjectReader(q, actor, row.project_id, executor);
    else
      await this.assertMember(
        q,
        actor,
        row.project_id,
        forWrite,
        true,
        executor,
      );
    return row;
  }

  /** A previously pinned App citation may survive moving its source only
   * while every involved project still has the same live audience. A shared
   * database instance is never itself permission to cross project boundaries.
   */
  async projectAudiencesEqual(
    access: PlatformActor,
    projectIds: string[],
  ): Promise<boolean> {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError(
        "forbidden",
        "资源提供方不能引用项目内容。",
      );
    if (projectIds.length < 1 || projectIds.length > 3)
      throw new PlatformStorageError("invalid", "引用项目范围无效。");
    for (const id of projectIds) requireId(id, "项目 ID");
    const ids = [...new Set(projectIds)];
    return this.transaction(async (q) => {
      let audience: string | null = null;
      for (const id of ids) {
        await this.assertProjectReader(q, actor, id);
        const project = await q.all<{ deleted_at: string | null }>(
          "SELECT deleted_at FROM projects WHERE tenant_id=? AND project_id=?",
          [actor.tenantId, id],
        );
        if (project.length !== 1 || project[0]!.deleted_at) return false;
        const members = await q.all<{ principal_id: string }>(
          "SELECT principal_id FROM project_members WHERE tenant_id=? AND project_id=? ORDER BY principal_id",
          [actor.tenantId, id],
        );
        const signature = JSON.stringify(
          members.map((row) => row.principal_id),
        );
        if (audience !== null && signature !== audience) return false;
        audience = signature;
      }
      return true;
    }, "read");
  }

  private async insertTaskVersion(
    q: Query,
    tenantId: string,
    version: Omit<
      TaskVersionRow,
      "result_ids" | "depends_on_ids" | "watch_source_ids"
    > & {
      result_ids: string[];
      depends_on_ids: string[];
      watch_source_ids: string[];
    },
  ) {
    await q.change(
      "INSERT INTO task_versions(tenant_id,task_id,revision,project_id,title,description,assignee_id,model_id,reasoning_effort,legacy_priority,due_date,scheduled_for,snooze_until,assignment,execution,delivery,run_requested,not_before,every_seconds,author_principal_id,author_actant_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [
        tenantId,
        version.task_id,
        version.revision,
        version.project_id,
        version.title,
        version.description,
        version.assignee_id,
        version.model_id,
        version.reasoning_effort,
        version.legacy_priority,
        version.due_date,
        version.scheduled_for,
        version.snooze_until,
        version.assignment,
        version.execution,
        version.delivery,
        version.run_requested,
        version.not_before,
        version.every_seconds,
        version.author_principal_id,
        version.author_actant_id,
        version.created_at,
      ],
    );
    const refValues: Scalar[] = [];
    const refPlaceholders: string[] = [];
    for (const [kind, refs] of [
      ["result", version.result_ids],
      ["dependency", version.depends_on_ids],
      ["watch_source", version.watch_source_ids],
    ] as const) {
      for (const [ordinal, refId] of refs.entries()) {
        refPlaceholders.push("(?,?,?,?,?,?)");
        refValues.push(
          tenantId,
          version.task_id,
          version.revision,
          kind,
          ordinal,
          refId,
        );
      }
    }
    for (let i = 0; i < refPlaceholders.length; i += 200) {
      const pSlice = refPlaceholders.slice(i, i + 200);
      const vSlice = refValues.slice(i * 6, (i + 200) * 6);
      await q.change(
        `INSERT INTO task_version_refs(tenant_id,task_id,revision,ref_kind,ordinal,ref_id) VALUES${pSlice.join(",")}`,
        vSlice,
      );
    }
  }

  /** Resolve only explicitly watched IDs. The initial read captures directory
   * premises; admission locks and validates those premises after app I/O. App
   * version authority stays with the app, not observed_version_ref. */
  private async taskWatchSources(
    q: Query,
    actor: ResolvedActor,
    projectId: string,
    ids: string[],
    lock = false,
  ): Promise<TaskWatchSource[]> {
    if (!ids.length) return [];
    const uniqueIds = [...new Set(ids)];
    const locking =
      lock && this.backend.kind === "postgres" ? " FOR SHARE" : "";
    const tasksById = new Map<
      string,
      { task_id: string; project_id: string; revision: number | string }
    >();
    const contentById = new Map<
      string,
      {
        content_id: string;
        project_id: string;
        app_id: string;
        instance_id: string;
        app_object_id: string;
        revision: number | string;
        provider_revision: number | string;
        observed_version_ref: string | null;
      }
    >();
    for (let i = 0; i < uniqueIds.length; i += 200) {
      const slice = uniqueIds.slice(i, i + 200);
      const ph = slice.map(() => "?").join(",");
      const taskRows = await q.all<{
        task_id: string;
        project_id: string;
        revision: number | string;
      }>(
        `SELECT task_id,project_id,revision FROM tasks WHERE tenant_id=? AND task_id IN (${ph}) AND deleted_at IS NULL${locking}`,
        [actor.tenantId, ...slice],
      );
      for (const row of taskRows) tasksById.set(row.task_id, row);
      const contentRows = await q.all<{
        content_id: string;
        project_id: string;
        app_id: string;
        instance_id: string;
        app_object_id: string;
        revision: number | string;
        provider_revision: number | string;
        observed_version_ref: string | null;
      }>(
        `SELECT c.content_id,c.project_id,c.app_id,c.instance_id,c.app_object_id,c.revision,i.revision AS provider_revision,c.observed_version_ref FROM content_entries c JOIN app_instances i ON i.tenant_id=c.tenant_id AND i.instance_id=c.instance_id AND i.app_id=c.app_id WHERE c.tenant_id=? AND c.content_id IN (${ph}) AND c.deleted_at IS NULL AND c.availability='available' AND i.state='active'${locking}`,
        [actor.tenantId, ...slice],
      );
      for (const row of contentRows) contentById.set(row.content_id, row);
    }
    let verifiedProjectReader = false;
    const sources: TaskWatchSource[] = [];
    for (const sourceId of ids) {
      const task = tasksById.get(sourceId);
      const content = contentById.get(sourceId);
      if ((task ? 1 : 0) + (content ? 1 : 0) !== 1)
        throw new PlatformStorageError(
          "not_found",
          "关注来源不存在或应用不可用。",
        );
      const sourceProjectId = task?.project_id ?? content!.project_id;
      if (sourceProjectId !== projectId)
        throw new PlatformStorageError(
          "forbidden",
          "关注来源已不在事项所属项目中。",
        );
      if (!verifiedProjectReader) {
        await this.assertProjectReader(q, actor, sourceProjectId);
        verifiedProjectReader = true;
      }
      if (task)
        sources.push({
          kind: "task",
          sourceId,
          projectId,
          revision: safeInteger(task.revision, "来源事项修订"),
        });
      else {
        const row = content!;
        sources.push({
          kind: "content",
          sourceId,
          projectId,
          appId: row.app_id,
          instanceId: row.instance_id,
          objectId: row.app_object_id,
          catalogRevision: safeInteger(row.revision, "来源目录修订"),
          providerRevision: safeInteger(
            row.provider_revision,
            "来源保存方修订",
          ),
          observedVersionRef: row.observed_version_ref,
        });
      }
    }
    return sources;
  }

  private async validateTaskReferences(
    q: Query,
    tenantId: string,
    projectId: string,
    taskId: string,
    refs: {
      resultIds: string[];
      dependsOnIds: string[];
      watchSourceIds: string[];
    },
  ) {
    const groups = [
      ["result", refs.resultIds],
      ["dependency", refs.dependsOnIds],
      ["watch_source", refs.watchSourceIds],
    ] as const;
    for (const [, ids] of groups) {
      if (
        !Array.isArray(ids) ||
        ids.length > 100 ||
        new Set(ids).size !== ids.length
      )
        throw new PlatformStorageError("invalid", "事项关联对象无效或重复。");
      for (const id of ids) requireId(id, "事项关联对象标识");
    }
    if (
      refs.resultIds.length === 0 &&
      refs.dependsOnIds.length === 0 &&
      refs.watchSourceIds.length === 0
    )
      return;
    if (this.backend.kind === "postgres")
      await q.all(
        "SELECT pg_advisory_xact_lock(hashtextextended(?, 0)) AS locked",
        [`${tenantId}:task-graph:${projectId}`],
      );
    const uniqueIds = [
      ...new Set([
        ...refs.resultIds,
        ...refs.dependsOnIds,
        ...refs.watchSourceIds,
      ]),
    ];
    const matchesById = new Map<
      string,
      Array<{ project_id: string; kind: string }>
    >();
    for (let i = 0; i < uniqueIds.length; i += 200) {
      const slice = uniqueIds.slice(i, i + 200);
      const ph = slice.map(() => "?").join(",");
      const rows = await q.all<{ id: string; project_id: string; kind: string }>(
        `SELECT task_id AS id,project_id,'task' AS kind FROM tasks WHERE tenant_id=? AND task_id IN (${ph}) AND deleted_at IS NULL UNION ALL SELECT content_id AS id,project_id,'content' AS kind FROM content_entries WHERE tenant_id=? AND content_id IN (${ph}) AND deleted_at IS NULL`,
        [tenantId, ...slice, tenantId, ...slice],
      );
      for (const row of rows) {
        let list = matchesById.get(row.id);
        if (!list) {
          list = [];
          matchesById.set(row.id, list);
        }
        list.push({ project_id: row.project_id, kind: row.kind });
      }
    }
    for (const [kind, ids] of groups) {
      for (const id of ids) {
        if (id === taskId && kind !== "watch_source")
          throw new PlatformStorageError("invalid", "事项不能依赖或交付自身。");
        const matches = matchesById.get(id) ?? [];
        if (matches.length !== 1 || matches[0]!.project_id !== projectId)
          throw new PlatformStorageError(
            "invalid",
            "事项关联对象必须是当前项目中的唯一有效对象。",
          );
        if (kind === "dependency" && matches[0]!.kind !== "task")
          throw new PlatformStorageError("invalid", "事项只能依赖另一个事项。");
      }
    }
    if (refs.dependsOnIds.length) {
      const seeds = refs.dependsOnIds
        .map((_, index) => (index ? "UNION SELECT ?" : "SELECT ? AS task_id"))
        .join(" ");
      const cycle = await q.all(
        `WITH RECURSIVE reachable(task_id) AS (${seeds} UNION SELECT r.ref_id FROM reachable d JOIN tasks t ON t.tenant_id=? AND t.task_id=d.task_id AND t.deleted_at IS NULL JOIN task_version_refs r ON r.tenant_id=t.tenant_id AND r.task_id=t.task_id AND r.revision=t.revision AND r.ref_kind='dependency') SELECT 1 AS cycle FROM reachable WHERE task_id=? LIMIT 1`,
        [...refs.dependsOnIds, tenantId, taskId],
      );
      if (cycle.length)
        throw new PlatformStorageError("invalid", "事项依赖不能形成循环。");
    }
  }

  private async loadTaskVersion(
    q: Query,
    tenantId: string,
    taskId: string,
    revision: number,
  ): Promise<TaskVersionRow | null> {
    const row = (
      await q.all<
        Omit<
          TaskVersionRow,
          "result_ids" | "depends_on_ids" | "watch_source_ids"
        > &
          Row
      >(
        "SELECT * FROM task_versions WHERE tenant_id=? AND task_id=? AND revision=?",
        [tenantId, taskId, revision],
      )
    )[0];
    if (!row) return null;
    const refs = await q.all<{ ref_kind: string; ref_id: string }>(
      "SELECT ref_kind,ref_id FROM task_version_refs WHERE tenant_id=? AND task_id=? AND revision=? ORDER BY ref_kind,ordinal",
      [tenantId, taskId, revision],
    );
    return {
      ...row,
      revision: safeInteger(row.revision, "事项修订"),
      run_requested: safeInteger(row.run_requested, "执行轮次"),
      every_seconds:
        row.every_seconds === null
          ? null
          : safeInteger(row.every_seconds, "执行周期"),
      result_ids: refs
        .filter((ref) => ref.ref_kind === "result")
        .map((ref) => ref.ref_id),
      depends_on_ids: refs
        .filter((ref) => ref.ref_kind === "dependency")
        .map((ref) => ref.ref_id),
      watch_source_ids: refs
        .filter((ref) => ref.ref_kind === "watch_source")
        .map((ref) => ref.ref_id),
    };
  }

  /** Read the exact heads selected by one task page in bounded queries.
   * The page, versions, and summaries share one read snapshot on both backends. */
  private async attachTaskHeads(
    q: Query,
    tenantId: string,
    rows: Array<
      Omit<
        TaskListRow,
        | "head_version"
        | "latest_run"
        | "downstream_blocking_count"
        | "response_count"
      >
    >,
  ): Promise<TaskListRow[]> {
    if (!rows.length) return [];
    const selected = `WITH selected(task_id,revision) AS (VALUES ${rows.map(() => "(?,CAST(? AS BIGINT))").join(",")})`;
    const parameters: Scalar[] = rows.flatMap((row) => [
      row.task_id,
      row.revision,
    ]);
    const versions = await q.all<
      Omit<
        TaskVersionRow,
        "result_ids" | "depends_on_ids" | "watch_source_ids"
      > &
        Row
    >(
      `${selected} SELECT v.* FROM selected s JOIN task_versions v ON v.tenant_id=? AND v.task_id=s.task_id AND v.revision=s.revision`,
      [...parameters, tenantId],
    );
    if (versions.length !== rows.length)
      throw new Error("事项目录与当前版本不一致，请重试。");
    const references = await q.all<{
      task_id: string;
      revision: number | string;
      ref_kind: string;
      ref_id: string;
    }>(
      `${selected} SELECT r.task_id,r.revision,r.ref_kind,r.ref_id FROM selected s JOIN task_version_refs r ON r.tenant_id=? AND r.task_id=s.task_id AND r.revision=s.revision ORDER BY r.task_id,r.revision,r.ref_kind,r.ordinal`,
      [...parameters, tenantId],
    );
    const blockingRows = await q.all<{
      task_id: string;
      cnt: number | string;
    }>(
      `${selected} SELECT r.ref_id AS task_id,COUNT(*) AS cnt FROM selected s JOIN task_version_refs r ON r.tenant_id=? AND r.ref_kind='dependency' AND r.ref_id=s.task_id JOIN tasks dep ON dep.tenant_id=r.tenant_id AND dep.task_id=r.task_id AND dep.revision=r.revision WHERE dep.deleted_at IS NULL AND dep.execution NOT IN ('completed','cancelled') GROUP BY r.ref_id`,
      [...parameters, tenantId],
    );
    const responseRows = await q.all<{
      task_id: string;
      cnt: number | string;
    }>(
      `${selected} SELECT tr.task_id,COUNT(*) AS cnt FROM selected s JOIN task_responses tr ON tr.tenant_id=? AND tr.task_id=s.task_id GROUP BY tr.task_id`,
      [...parameters, tenantId],
    );
    const key = (taskId: string, revision: number) =>
      `${taskId}\u0000${revision}`;
    const refs = new Map<
      string,
      Pick<TaskVersionRow, "result_ids" | "depends_on_ids" | "watch_source_ids">
    >();
    for (const ref of references) {
      const id = key(ref.task_id, safeInteger(ref.revision, "事项修订"));
      let entry = refs.get(id);
      if (!entry) {
        entry = { result_ids: [], depends_on_ids: [], watch_source_ids: [] };
        refs.set(id, entry);
      }
      if (ref.ref_kind === "result") entry.result_ids.push(ref.ref_id);
      else if (ref.ref_kind === "dependency")
        entry.depends_on_ids.push(ref.ref_id);
      else if (ref.ref_kind === "watch_source")
        entry.watch_source_ids.push(ref.ref_id);
      else throw new Error("事项版本引用类型无效。");
    }
    const heads = new Map<string, TaskVersionRow>();
    const activeRuns: Array<{ taskId: string; runNumber: number }> = [];
    for (const version of versions) {
      const revision = safeInteger(version.revision, "事项修订");
      const id = key(version.task_id, revision);
      if (heads.has(id)) throw new Error("事项目录包含重复版本。");
      const runRequested = safeInteger(version.run_requested, "执行轮次");
      if (runRequested > 0)
        activeRuns.push({ taskId: version.task_id, runNumber: runRequested });
      heads.set(id, {
        ...version,
        revision,
        run_requested: runRequested,
        every_seconds:
          version.every_seconds === null
            ? null
            : safeInteger(version.every_seconds, "执行周期"),
        ...(refs.get(id) ?? {
          result_ids: [],
          depends_on_ids: [],
          watch_source_ids: [],
        }),
      });
    }
    const latestRunByTask = new Map<string, TaskRunSummary>();
    if (activeRuns.length) {
      const runValues = `WITH active_runs(task_id,run_number) AS (VALUES ${activeRuns.map(() => "(?,CAST(? AS BIGINT))").join(",")})`;
      const runParams: Scalar[] = activeRuns.flatMap((r) => [
        r.taskId,
        r.runNumber,
      ]);
      const links = await q.all<{
        task_id: string;
        run_number: number | string;
        task_revision: number | string;
        observed_schedule_status: TaskRunSummary["scheduleStatus"];
        observed_thread_status: TaskRunSummary["threadStatus"];
        observed_schedule_interval_seconds: number | string | null;
        bridge_paused: number | string;
        bridge_stop_requested: number | string;
        bridge_source_stopped: number | string;
        bridge_control_pending: TaskRunSummary["controlPending"];
        bridge_error: string;
      }>(
        `${runValues} SELECT l.task_id,l.run_number,l.task_revision,l.observed_schedule_status,l.observed_thread_status,l.observed_schedule_interval_seconds,l.bridge_paused,l.bridge_stop_requested,l.bridge_source_stopped,l.bridge_control_pending,l.bridge_error FROM active_runs a JOIN task_run_links l ON l.tenant_id=? AND l.task_id=a.task_id AND l.run_number=a.run_number`,
        [...runParams, tenantId],
      );
      for (const link of links) {
        latestRunByTask.set(link.task_id, {
          runNumber: safeInteger(link.run_number, "执行轮次"),
          taskRevision: safeInteger(link.task_revision, "执行修订"),
          scheduleStatus: link.observed_schedule_status,
          threadStatus: link.observed_thread_status,
          intervalSeconds:
            link.observed_schedule_interval_seconds === null
              ? null
              : safeInteger(
                  link.observed_schedule_interval_seconds,
                  "执行周期",
                ),
          paused: Number(link.bridge_paused) === 1,
          stopRequested: Number(link.bridge_stop_requested) === 1,
          sourceStopped: Number(link.bridge_source_stopped) === 1,
          controlPending: link.bridge_control_pending,
          bridgeError: link.bridge_error,
        });
      }
    }
    const blockingMap = new Map(
      blockingRows.map((r) => [r.task_id, safeInteger(r.cnt, "阻塞下游数量")]),
    );
    const responseMap = new Map(
      responseRows.map((r) => [r.task_id, safeInteger(r.cnt, "回应数量")]),
    );
    return rows.map((row) => {
      const head = heads.get(key(row.task_id, row.revision));
      if (
        !head ||
        head.title !== row.title ||
        (head.project_id !== null && head.project_id !== row.project_id)
      )
        throw new Error("事项目录与当前版本不一致，请重试。");
      return {
        ...row,
        head_version: head,
        latest_run: latestRunByTask.get(row.task_id) ?? null,
        downstream_blocking_count: blockingMap.get(row.task_id) ?? 0,
        response_count: responseMap.get(row.task_id) ?? 0,
      };
    });
  }

  async createProject(
    access: PlatformActor,
    request: {
      commandId: string;
      projectId: string;
      title: string;
      description?: string | null;
      instructions?: string | null;
      contextMode?: "shared" | "isolated";
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    if (actor.kind === "agent" && (actor.runtimeTaskRun || !actor.runtimeInputId))
      throw new PlatformStorageError(
        "forbidden",
        "后台自主执行不能新建项目。",
      );
    requireId(actor.tenantId, "租户标识");
    requireId(actor.principalId, "身份标识");
    requireId(request.commandId, "操作标识");
    requireId(request.projectId, "项目标识");
    requireTitle(request.title);
    if ("kind" in request)
      throw new PlatformStorageError(
        "invalid",
        "内置空间不能通过创建项目命令建立。",
      );
    if (
      request.contextMode !== undefined &&
      request.contextMode !== "shared" &&
      request.contextMode !== "isolated"
    )
      throw new PlatformStorageError("invalid", "项目上下文模式无效。");
    const description =
      normalizeOptionalProjectText(request.description, "项目简介", 500) ??
      null;
    const instructions =
      normalizeOptionalProjectText(request.instructions, "项目约定", 12000) ??
      null;
    const contextMode = request.contextMode ?? "shared";
    const hash = fingerprint({
      actor,
      commandId: request.commandId,
      projectId: request.projectId,
      title: request.title,
      description,
      instructions,
      contextMode,
    });
    const now = request.now ?? new Date().toISOString();
    if (actor.kind === "human") {
      const prior = await this.priorReceipt(actor, request.commandId, hash);
      if (prior) return prior;
    }
    const agent = await this.capabilities.resolveProjectAgent({
      tenantId: actor.tenantId,
    });
    if (!agent)
      throw new PlatformStorageError(
        "forbidden",
        "Morphz Agent 身份未获确认。",
      );
    requireId(agent.principalId, "Agent 主体标识");
    requireId(agent.actantId, "Agent 参与者标识");
    if (agent.principalId === actor.principalId)
      throw new PlatformStorageError(
        "invalid",
        "Agent 与发起用户不能共用主体。",
      );
    if (actor.kind === "agent" && actor.actantId !== agent.actantId)
      throw new PlatformStorageError(
        "forbidden",
        "只有当前 Morphz Agent 可代表用户创建项目。",
      );
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (actor.kind === "agent")
        await this.assertMember(q, actor, actor.scopeProjectId!);
      if (earlier) return earlier;
      await q.change(
        "INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,description,instructions,context_mode,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,1,?,?)",
        [
          actor.tenantId,
          request.projectId,
          "project",
          actor.principalId,
          request.title,
          description,
          instructions,
          contextMode,
          now,
          now,
        ],
      );
      for (const principalId of [actor.principalId, agent.principalId])
        await q.change(
          "INSERT INTO project_members(tenant_id,project_id,principal_id,joined_at) VALUES(?,?,?,?)",
          [actor.tenantId, request.projectId, principalId, now],
        );
      await q.change(
        "INSERT INTO conversations(tenant_id,conversation_id,project_id,kind,title,revision,created_at,updated_at) VALUES(?,?,?,'default',?,1,?,?)",
        [
          actor.tenantId,
          request.projectId,
          request.projectId,
          "默认对话",
          now,
          now,
        ],
      );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "create-project",
        request.projectId,
        now,
      );
      return request.projectId;
    });
  }

  async createTask(
    access: PlatformActor,
    request: {
      commandId: string;
      taskId: string;
      projectId: string;
      title: string;
      description?: string;
      assigneeId: string | null;
      modelId?: string | null;
      reasoningEffort?: ReasoningEffort | null;
      notBefore?: string | null;
      everySeconds?: number | null;
      dueDate?: string;
      scheduledFor?: string | null;
      snoozeUntil?: string | null;
      originConversationId?: string | null;
      originProjectId?: string | null;
      originThreadId?: string | null;
      sourceBody?: string | null;
      resultIds?: string[];
      dependsOnIds?: string[];
      watchSourceIds?: string[];
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    for (const value of [
      actor.tenantId,
      actor.principalId,
      request.commandId,
      request.taskId,
      request.projectId,
      ...(request.assigneeId === null ? [] : [request.assigneeId]),
    ])
      requireId(value, "事项标识");
    if (request.originConversationId != null)
      requireId(request.originConversationId, "来源对话标识");
    if (request.originProjectId != null)
      requireId(request.originProjectId, "来源项目标识");
    if (request.originThreadId != null)
      requireId(request.originThreadId, "来源线程标识");
    requireTitle(request.title);
    if (
      (request.description?.length ?? 0) > 30_000 ||
      (request.sourceBody?.length ?? 0) > 30_000 ||
      !validTaskAgentSettings(request) ||
      !validTaskScheduleDates(request)
    )
      throw new PlatformStorageError("invalid", "事项描述或日期无效。");
    const now = request.now ?? new Date().toISOString();
    const hash = fingerprint({ actor, ...request, now: undefined });
    const prior = await this.priorReceipt(actor, request.commandId, hash);
    if (prior) return prior;
    const assignee = request.assigneeId === null ? null : await this.capabilities.resolveActant({
      tenantId: actor.tenantId,
      actantId: request.assigneeId,
    });
    if (request.assigneeId !== null && !assignee)
      throw new PlatformStorageError("forbidden", "负责人身份未获确认。");
    if (
      assignee?.kind !== "agent" &&
      (request.modelId != null ||
        request.reasoningEffort != null ||
        request.notBefore != null ||
        request.everySeconds != null)
    )
      throw new PlatformStorageError(
        "invalid",
        assignee === null
          ? "未指派的事项不能设置 Agent 执行模型或时间。"
          : "人工事项不能设置 Agent 执行模型或时间。",
      );
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const grant = this.collaboratorOf(actor);
      if (grant) {
        await this.assertCollaboratorTaskWrite(
          q,
          actor,
          grant,
          request.projectId,
          "create",
        );
      } else {
        await this.assertMember(q, actor, request.projectId);
      }
      if (assignee) await this.assertTaskAssigneeAllowed(q, actor, request.projectId, assignee);
      const refs = {
        resultIds: request.resultIds ?? [],
        dependsOnIds: request.dependsOnIds ?? [],
        watchSourceIds: request.watchSourceIds ?? [],
      };
      await this.validateTaskReferences(
        q,
        actor.tenantId,
        request.projectId,
        request.taskId,
        refs,
      );
      const orderHead = (
        await q.all<{ revision: number | string }>(
          `SELECT revision FROM task_order_heads WHERE tenant_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId],
        )
      )[0];
      if (!orderHead)
        throw new PlatformStorageError("not_found", "事项列表不存在。");
      const rank = (
        await q.all<{ max_rank: number | string | null }>(
          "SELECT MAX(order_rank) AS max_rank FROM tasks WHERE tenant_id=?",
          [actor.tenantId],
        )
      )[0]?.max_rank;
      const nextRank = Number(rank ?? 0) + 1024;
      if (!Number.isSafeInteger(nextRank))
        throw new PlatformStorageError("conflict", "事项顺序已达到范围上限。");
      const scheduledFor = request.scheduledFor ?? null;
      const snoozeUntil = request.snoozeUntil ?? null;
      await q.change(
        "INSERT INTO tasks(tenant_id,task_id,project_id,title,description,assignee_id,assignment,execution,delivery,due_date,scheduled_for,snooze_until,order_rank,revision,created_by_principal_id,created_by_actant_id,origin_conversation_id,origin_project_id,origin_thread_id,source_body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
          actor.tenantId,
          request.taskId,
          request.projectId,
          request.title,
          request.description ?? "",
          request.assigneeId,
          "proposed",
          "planned",
          "none",
          request.dueDate ?? null,
          scheduledFor,
          snoozeUntil,
          nextRank,
          1,
          actor.principalId,
          actor.actantId,
          request.originConversationId ?? null,
          request.originProjectId ?? null,
          request.originThreadId ?? null,
          request.sourceBody ?? null,
          now,
          now,
        ],
      );
      await this.insertTaskVersion(q, actor.tenantId, {
        task_id: request.taskId,
        revision: 1,
        project_id: request.projectId,
        title: request.title,
        description: request.description ?? "",
        assignee_id: request.assigneeId,
        model_id: request.modelId ?? null,
        reasoning_effort: request.reasoningEffort ?? null,
        legacy_priority: "normal",
        due_date: request.dueDate ?? null,
        scheduled_for: scheduledFor,
        snooze_until: snoozeUntil,
        assignment: "proposed",
        execution: "planned",
        delivery: "none",
        run_requested: 0,
        not_before: request.notBefore ?? null,
        every_seconds: request.everySeconds ?? null,
        author_principal_id: actor.principalId,
        author_actant_id: actor.actantId,
        created_at: now,
        result_ids: refs.resultIds,
        depends_on_ids: refs.dependsOnIds,
        watch_source_ids: refs.watchSourceIds,
      });
      await q.change(
        "UPDATE task_order_heads SET revision=revision+1 WHERE tenant_id=?",
        [actor.tenantId],
      );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "create-task",
        request.taskId,
        now,
      );
      return request.taskId;
    });
  }

  /** Only the trusted Host calls this after persisting the exact first input
   * in Runtime's outbox. The receipt binds the navigation record to that input;
   * Platform owns no copy of the message body or Runtime Session.
   */
  async startConversation(
    access: PlatformActor,
    request: {
      commandId: string;
      conversationId: string;
      projectId: string;
      title: string;
      inputFingerprint: string;
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有用户可以开始项目对话。");
    for (const value of [
      request.commandId,
      request.conversationId,
      request.projectId,
    ])
      requireId(value, "对话标识");
    requireTitle(request.title);
    if (!/^[a-f0-9]{64}$/.test(request.inputFingerprint))
      throw new PlatformStorageError("invalid", "首条消息摘要无效。");
    if (request.conversationId === request.projectId)
      throw new PlatformStorageError("invalid", "新对话需要独立标识。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      await this.assertMember(q, actor, request.projectId);
      if (earlier) return earlier;
      const project = (
        await q.all<{ kind: string }>(
          "SELECT kind FROM projects WHERE tenant_id=? AND project_id=?",
          [actor.tenantId, request.projectId],
        )
      )[0];
      if (project?.kind !== "project")
        throw new PlatformStorageError(
          "forbidden",
          "只能在项目内开始命名对话。",
        );
      if (this.backend.kind === "postgres")
        await q.all(
          "SELECT pg_advisory_xact_lock(hashtextextended(?, 0)) AS locked",
          [`${actor.tenantId}:conversation:${request.conversationId}`],
        );
      const used = await q.all(
        "SELECT 1 AS used FROM projects WHERE tenant_id=? AND project_id=? UNION ALL SELECT 1 AS used FROM conversations WHERE tenant_id=? AND conversation_id=?",
        [
          actor.tenantId,
          request.conversationId,
          actor.tenantId,
          request.conversationId,
        ],
      );
      if (used.length)
        throw new PlatformStorageError("conflict", "对话标识已经被使用。");
      await q.change(
        "INSERT INTO conversations(tenant_id,conversation_id,project_id,kind,title,revision,created_at,updated_at) VALUES(?,?,?,'named',?,1,?,?)",
        [
          actor.tenantId,
          request.conversationId,
          request.projectId,
          request.title,
          now,
          now,
        ],
      );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "start-conversation",
        request.conversationId,
        now,
        request.commandId,
      );
      return request.conversationId;
    });
  }

  /** Rename/archive an existing navigation record; Runtime messages remain untouched. */
  async updateConversation(
    access: PlatformActor,
    request: {
      commandId: string;
      conversationId: string;
      expectedRevision: number;
      title?: string;
      archived?: boolean;
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    requireId(request.commandId, "操作标识");
    requireId(request.conversationId, "对话标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1 ||
      (request.title === undefined && request.archived === undefined) ||
      (request.title !== undefined && typeof request.title !== "string") ||
      (request.archived !== undefined && typeof request.archived !== "boolean")
    )
      throw new PlatformStorageError("invalid", "对话修改参数无效。");
    if (request.title !== undefined) requireTitle(request.title);
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const current = (
        await q.all<ConversationRow & Row>(
          "SELECT conversation_id,project_id,kind,title,revision,archived_at FROM conversations WHERE tenant_id=? AND conversation_id=?",
          [actor.tenantId, request.conversationId],
        )
      )[0];
      if (!current) throw new PlatformStorageError("not_found", "对话不存在。");
      await this.assertMember(q, actor, current.project_id);
      if (
        safeInteger(current.revision, "对话修订") !== request.expectedRevision
      )
        throw new PlatformStorageError(
          "conflict",
          "对话已经更新，请重新读取。",
        );
      if (current.kind === "default" && request.archived === true)
        throw new PlatformStorageError("forbidden", "默认对话不能归档。");
      const changed = await q.change(
        "UPDATE conversations SET title=?,archived_at=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND conversation_id=? AND revision=?",
        [
          request.title ?? current.title,
          request.archived === undefined
            ? current.archived_at
            : request.archived
              ? now
              : null,
          now,
          actor.tenantId,
          request.conversationId,
          request.expectedRevision,
        ],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "对话已经更新，请重新读取。",
        );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "update-conversation",
        request.conversationId,
        now,
      );
      return request.conversationId;
    });
  }

  /** Project-scoped navigation metadata, not Runtime messages or Sessions. */
  async listConversations(
    access: PlatformActor,
    projectId: string,
    options: {
      archived?: boolean;
      limit?: number;
      after?: { updatedAt: string; conversationId: string };
    } = {},
  ): Promise<ConversationRow[]> {
    const actor = await this.authorize(access);
    requireId(projectId, "项目标识");
    const limit = options.limit ?? 50;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (options.archived !== undefined && typeof options.archived !== "boolean")
    )
      throw new PlatformStorageError("invalid", "分页大小无效。");
    return this.transaction(async (q) => {
      const grant = this.collaboratorOf(actor);
      if (grant) {
        this.assertCollaboratorScope(grant, "chat:read");
        await this.assertCollaboratorAgentExecutor(q, actor, grant);
        const rows = await q.all<ConversationRow & Row>(
          `SELECT c.conversation_id,c.project_id,c.kind,c.title,c.revision,c.created_at,c.updated_at,c.archived_at FROM conversations c JOIN projects p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id WHERE c.tenant_id=? AND c.conversation_id=? AND c.project_id=? AND p.deleted_at IS NULL AND c.archived_at IS ${options.archived ? "NOT NULL" : "NULL"}`,
          [actor.tenantId, grant.conversationId, projectId],
        );
        if (!rows.length) {
          const conv = await q.all<{ project_id: string }>(
            "SELECT project_id FROM conversations WHERE tenant_id=? AND conversation_id=?",
            [actor.tenantId, grant.conversationId],
          );
          if (conv[0] && conv[0].project_id !== projectId)
            throw new PlatformStorageError("forbidden", "协作者无权访问这个项目的对话。");
        }
        return rows.map((row) => ({
          ...row,
          revision: safeInteger(row.revision, "对话修订"),
        }));
      }
      await this.assertProjectReader(q, actor, projectId);
      const values: Scalar[] = [actor.tenantId, projectId];
      let cursor = "";
      if (options.after) {
        if (
          typeof options.after.updatedAt !== "string" ||
          typeof options.after.conversationId !== "string" ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(
            options.after.updatedAt,
          ) ||
          options.after.updatedAt.length > 64 ||
          Number.isNaN(Date.parse(options.after.updatedAt))
        )
          throw new PlatformStorageError("invalid", "游标时间无效。");
        requireId(options.after.conversationId, "游标标识");
        cursor = " AND (updated_at<? OR (updated_at=? AND conversation_id>?))";
        values.push(
          options.after.updatedAt,
          options.after.updatedAt,
          options.after.conversationId,
        );
      }
      values.push(limit);
      const rows = await q.all<ConversationRow & Row>(
        `SELECT conversation_id,project_id,kind,title,revision,created_at,updated_at,archived_at FROM conversations WHERE tenant_id=? AND project_id=? AND archived_at IS ${options.archived ? "NOT NULL" : "NULL"}${cursor} ORDER BY updated_at DESC,conversation_id LIMIT ?`,
        values,
      );
      return rows.map((row) => ({
        ...row,
        revision: safeInteger(row.revision, "对话修订"),
      }));
    }, "read");
  }

  /** One authorized navigation page across projects. This avoids a request
   * per project when the existing sidebar renders all named conversations. */
  async listAccessibleConversations(
    access: PlatformActor,
    options: {
      limit?: number;
      after?: { updatedAt: string; conversationId: string };
    } = {},
  ): Promise<ConversationRow[]> {
    const actor = await this.authorize(access);
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new PlatformStorageError("invalid", "分页大小无效。");
    const grant = this.collaboratorOf(actor);
    if (grant) {
      this.assertCollaboratorScope(grant, "chat:read");
      return this.transaction(async (q) => {
        await this.assertCollaboratorAgentExecutor(q, actor, grant);
        const rows = await q.all<ConversationRow & Row>(
          "SELECT c.conversation_id,c.project_id,c.kind,c.title,c.revision,c.created_at,c.updated_at,c.archived_at FROM conversations c JOIN projects p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id WHERE c.tenant_id=? AND c.conversation_id=? AND p.deleted_at IS NULL",
          [actor.tenantId, grant.conversationId],
        );
        return rows.map((row) => ({
          ...row,
          revision: safeInteger(row.revision, "对话修订"),
        }));
      }, "read");
    }
    const values: Scalar[] = [actor.tenantId, actor.principalId];
    const conditions = [
      "c.tenant_id=?",
      "m.principal_id=?",
      "p.deleted_at IS NULL",
    ];
    if (actor.kind === "agent") {
      conditions.push("c.project_id=?");
      values.push(actor.scopeProjectId!);
    }
    if (options.after) {
      if (
        typeof options.after.updatedAt !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(
          options.after.updatedAt,
        ) ||
        options.after.updatedAt.length > 64 ||
        Number.isNaN(Date.parse(options.after.updatedAt))
      )
        throw new PlatformStorageError("invalid", "游标时间无效。");
      requireId(options.after.conversationId, "游标对话标识");
      conditions.push(
        "(c.updated_at<? OR (c.updated_at=? AND c.conversation_id>?))",
      );
      values.push(
        options.after.updatedAt,
        options.after.updatedAt,
        options.after.conversationId,
      );
    }
    values.push(limit);
    return this.transaction(async (q) => {
      if (actor.kind === "agent")
        await this.assertProjectReader(q, actor, actor.scopeProjectId!);
      const rows = await q.all<ConversationRow & Row>(
        `SELECT c.conversation_id,c.project_id,c.kind,c.title,c.revision,c.created_at,c.updated_at,c.archived_at FROM conversations c JOIN projects p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id JOIN project_members m ON m.tenant_id=c.tenant_id AND m.project_id=c.project_id WHERE ${conditions.join(" AND ")} ORDER BY c.updated_at DESC,c.conversation_id LIMIT ?`,
        values,
      );
      return rows.map((row) => ({
        ...row,
        revision: safeInteger(row.revision, "对话修订"),
      }));
    }, "read");
  }

  /** Bounded, indexed conversation candidates owned/readable by the Human actor,
   * used to rehydrate Runtime session registrations after container cold start. */
  async listRuntimeSessionCandidates(
    access: PlatformActor,
    options: {
      projectIds?: readonly string[];
      limit?: number;
    } = {},
  ): Promise<
    Array<{
      projectId: string;
      conversationId: string;
      sharedDefault: boolean;
      contextMode: "shared" | "isolated";
    }>
  > {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有用户可以读取会话列表。");
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new PlatformStorageError("invalid", "分页大小无效。");
    const scopedProjects = options.projectIds
      ? [...new Set(options.projectIds)].slice(0, 200)
      : null;
    return this.transaction(async (q) => {
      const conditions = [
        "c.tenant_id=?",
        "m.principal_id=?",
        "p.deleted_at IS NULL",
      ];
      const params: Array<string | number> = [actor.tenantId, actor.principalId];
      if (scopedProjects) {
        if (scopedProjects.length > 0) {
          const placeholders = scopedProjects.map(() => "?").join(",");
          conditions.push(
            `(c.project_id IN (${placeholders}) OR (p.kind='dialogue' AND p.owner_principal_id=? AND c.project_id=c.conversation_id))`,
          );
          params.push(...scopedProjects, actor.principalId);
        } else {
          conditions.push(
            "(p.kind='dialogue' AND p.owner_principal_id=? AND c.project_id=c.conversation_id)",
          );
          params.push(actor.principalId);
        }
      }
      params.push(limit);
      const rows = await q.all<{
        conversation_id: string;
        project_id: string;
        kind: string;
        context_mode: string | null;
        owner_principal_id: string | null;
      }>(
        `SELECT c.conversation_id,c.project_id,p.kind,p.context_mode,p.owner_principal_id FROM conversations c JOIN projects p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id JOIN project_members m ON m.tenant_id=c.tenant_id AND m.project_id=c.project_id WHERE ${conditions.join(" AND ")} ORDER BY c.updated_at DESC,c.conversation_id LIMIT ?`,
        params,
      );
      return rows.map((row) => ({
        projectId: row.project_id,
        conversationId: row.conversation_id,
        sharedDefault:
          row.kind === "dialogue" &&
          row.owner_principal_id === actor.principalId &&
          row.project_id === row.conversation_id,
        contextMode:
          row.context_mode === "isolated" ? "isolated" : "shared",
      }));
    }, "read");
  }

  /** Bounded host-only prewarm list of isolated-context project IDs. */
  async listIsolatedProjectIds(tenantId: string): Promise<string[]> {
    return this.transaction(async (q) => {
      const rows = await q.all<{ project_id: string }>(
        "SELECT project_id FROM projects WHERE tenant_id=? AND context_mode='isolated' AND deleted_at IS NULL ORDER BY project_id LIMIT 500",
        [tenantId],
      );
      return rows.map((row) => row.project_id);
    }, "read");
  }

  /** Counts for navigation and project cards. Aggregate under the same live
   * membership and active-project scope as listAccessibleTasks; no task body
   * or arbitrary caller-supplied principal is returned. */
  async taskCounts(access: PlatformActor): Promise<TaskCountSummary[]> {
    const actor = await this.authorize(access);
    const grant = this.collaboratorOf(actor);
    return this.transaction(async (q) => {
      let grantWhere: { sql: string; values: Scalar[] } | null = null;
      if (grant) {
        this.assertCollaboratorScope(grant, "tasks:read");
        await this.assertCollaboratorAgentExecutor(q, actor, grant);
        grantWhere = this.collaboratorTaskWhere(grant, "p", "t");
        if (!grantWhere) return [];
      } else if (actor.kind === "agent") {
        if (!actor.scopeProjectId)
          throw new PlatformStorageError(
            "forbidden",
            "Agent 缺少原始输入的项目范围。",
          );
        await this.assertMember(q, actor, actor.scopeProjectId, false);
      }
      const now = new Date().toISOString();
      const agent =
        actor.kind === "human"
          ? await this.capabilities.resolveProjectAgent({
              tenantId: actor.tenantId,
            })
          : null;
      const reviewCreatorSql = agent
        ? "t.created_by_principal_id IN (?,?)"
        : "t.created_by_principal_id=?";
      const selfPrincipal = grant ? grant.ownerPrincipalId : actor.principalId;
      const selfActant = grant ? grant.actantId : actor.actantId;
      const reviewCreatorParams: Scalar[] = agent
        ? [actor.principalId, agent.principalId]
        : [actor.principalId];
      const scoped = grant
        ? ` AND ${grantWhere!.sql}`
        : actor.kind === "agent"
          ? " AND t.project_id=?"
          : "";
      const rows = await q.all<
        {
          project_id: string;
          total_count: number | string;
          pending_count: number | string;
          mine_open_count: number | string;
          actionable_open_count: number | string;
          review_ready_count: number | string;
          delegated_open_count: number | string;
          latest_activity_at: string;
        } & Row
      >(
        `SELECT t.project_id,COUNT(*) AS total_count,
          SUM(CASE WHEN t.execution NOT IN ('completed','cancelled') THEN 1 ELSE 0 END) AS pending_count,
          SUM(CASE WHEN t.assignee_id=? AND t.execution NOT IN ('completed','cancelled') THEN 1 ELSE 0 END) AS mine_open_count,
          SUM(CASE WHEN t.execution NOT IN ('completed','cancelled') AND ((t.assignee_id=? AND (t.snooze_until IS NULL OR t.snooze_until<=?)) OR (t.delivery='ready' AND t.assignee_id<>? AND ${reviewCreatorSql})) THEN 1 ELSE 0 END) AS actionable_open_count,
          SUM(CASE WHEN t.execution NOT IN ('completed','cancelled') AND t.delivery='ready' AND t.assignee_id<>? AND ${reviewCreatorSql} THEN 1 ELSE 0 END) AS review_ready_count,
          SUM(CASE WHEN t.assignee_id<>? AND t.execution NOT IN ('completed','cancelled') THEN 1 ELSE 0 END) AS delegated_open_count,
          MAX(t.updated_at) AS latest_activity_at
        FROM tasks t JOIN project_members m ON m.tenant_id=t.tenant_id AND m.project_id=t.project_id
          JOIN projects p ON p.tenant_id=t.tenant_id AND p.project_id=t.project_id
        WHERE t.tenant_id=? AND m.principal_id=? AND t.deleted_at IS NULL
          AND p.archived_at IS NULL AND p.deleted_at IS NULL${scoped}
        GROUP BY t.project_id ORDER BY t.project_id`,
        [
          selfActant,
          selfActant,
          now,
          selfActant,
          ...reviewCreatorParams,
          selfActant,
          ...reviewCreatorParams,
          selfActant,
          actor.tenantId,
          selfPrincipal,
          ...(grant
            ? grantWhere!.values
            : actor.kind === "agent"
              ? [actor.scopeProjectId!]
              : []),
        ],
      );
      return rows.map((row) => ({
        projectId: row.project_id,
        total: safeInteger(row.total_count, "事项总数"),
        pending: safeInteger(row.pending_count, "待推进事项数"),
        mineOpen: safeInteger(row.mine_open_count, "本人未完成事项数"),
        actionableOpen: safeInteger(row.actionable_open_count, "待我处理事项数"),
        reviewReady: safeInteger(row.review_ready_count, "待验收事项数"),
        delegatedOpen: safeInteger(row.delegated_open_count, "交办进行中事项数"),
        latestActivityAt: row.latest_activity_at,
      }));
    }, "read");
  }

  /** Resolve a single current task after navigation or from a message link,
   * without enumerating the entire task directory. */
  async taskHead(access: PlatformActor, taskId: string): Promise<TaskListRow> {
    const actor = await this.authorize(access);
    requireId(taskId, "事项标识");
    return this.transaction(async (q) => {
      const row = (
        await q.all<
          Omit<
            TaskListRow,
            | "head_version"
            | "latest_run"
            | "downstream_blocking_count"
            | "response_count"
          > &
            Row
        >(
          `SELECT ${taskSelectColumns()} FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL`,
          [actor.tenantId, taskId],
        )
      )[0];
      if (!row) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertTaskReader(q, actor, row);
      const [head] = await this.attachTaskHeads(q, actor.tenantId, [
        {
          ...row,
          order_rank: safeInteger(row.order_rank, "事项顺序"),
          revision: safeInteger(row.revision, "事项修订"),
        },
      ]);
      if (!head) throw new PlatformStorageError("not_found", "事项不存在。");
      return head;
    }, "read");
  }

  async listTasks(
    access: PlatformActor,
    projectId: string,
    options: {
      limit?: number;
      after?: { orderRank: number; taskId: string };
    } & TaskListFilter = {},
  ): Promise<TaskListRow[]> {
    const actor = await this.authorize(access);
    requireId(projectId, "项目标识");
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new PlatformStorageError("invalid", "分页大小无效。");
    const filter = await this.taskListFilter(actor, options);
    const grant = this.collaboratorOf(actor);
    return this.transaction(async (q) => {
      let extraSql = "";
      const extraValues: Scalar[] = [];
      if (grant) {
        this.assertCollaboratorScope(grant, "tasks:read");
        await this.assertCollaboratorAgentExecutor(q, actor, grant);
        const proj = (
          await q.all<{
            kind: string;
            owner_principal_id: string | null;
            deleted_at: string | null;
          }>(
            "SELECT kind,owner_principal_id,deleted_at FROM projects WHERE tenant_id=? AND project_id=?",
            [actor.tenantId, projectId],
          )
        )[0];
        if (!proj || proj.deleted_at !== null)
          throw new PlatformStorageError("not_found", "项目不存在。");
        const membership = await q.all(
          "SELECT 1 AS allowed FROM project_members WHERE tenant_id=? AND project_id=? AND principal_id=?",
          [actor.tenantId, projectId, grant.ownerPrincipalId],
        );
        if (!membership.length)
          throw new PlatformStorageError("forbidden", "无权访问这个项目。");
        if (proj.kind === "project") {
          if (!this.collaboratorProjectAllowed(grant, projectId)) {
            if (grant.unfiledTaskAccess === "none")
              throw new PlatformStorageError("forbidden", "协作者无权访问这个项目。");
            extraSql = " AND t.assignee_id=?";
            extraValues.push(grant.actantId);
          }
        } else if (
          (proj.kind === "inbox" || proj.kind === "desk") &&
          proj.owner_principal_id === grant.ownerPrincipalId
        ) {
          if (grant.unfiledTaskAccess === "none")
            throw new PlatformStorageError("forbidden", "协作者无权查看无项目事项。");
          if (grant.unfiledTaskAccess === "assigned") {
            extraSql = " AND t.assignee_id=?";
            extraValues.push(grant.actantId);
          }
        } else {
          throw new PlatformStorageError("forbidden", "协作者无权查看该空间事项。");
        }
      } else {
        await this.assertProjectReader(q, actor, projectId);
      }
      const values: Scalar[] = [
        actor.tenantId,
        projectId,
        ...filter.values,
        ...extraValues,
      ];
      let cursor = "";
      if (options.after) {
        requireId(options.after.taskId, "游标标识");
        if (!Number.isSafeInteger(options.after.orderRank))
          throw new PlatformStorageError("invalid", "游标顺序无效。");
        cursor = " AND (t.order_rank>? OR (t.order_rank=? AND t.task_id>?))";
        values.push(
          options.after.orderRank,
          options.after.orderRank,
          options.after.taskId,
        );
      }
      values.push(limit);
      const rows = await q.all<
        Omit<
          TaskListRow,
          | "head_version"
          | "latest_run"
          | "downstream_blocking_count"
          | "response_count"
        > &
          Row
      >(
        `SELECT ${taskSelectColumns("t")} FROM tasks t JOIN projects p ON p.tenant_id=t.tenant_id AND p.project_id=t.project_id WHERE t.tenant_id=? AND t.project_id=? AND t.deleted_at IS NULL${filter.sql}${extraSql}${cursor} ORDER BY t.order_rank,t.task_id LIMIT ?`,
        values,
      );
      const page = rows.map((row) => ({
        ...row,
        order_rank: safeInteger(row.order_rank, "事项顺序"),
        revision: safeInteger(row.revision, "事项修订"),
      }));
      return this.attachTaskHeads(q, actor.tenantId, page);
    }, "read");
  }

  /** The daily task view spans every active project the Human or a personal-
   * space Agent (with equal audience) can currently access. Project-scoped and
   * scheduled Agent reads stay bound to the persisted input's one project.
   * This uses the same tenant-wide order as project-scoped task views rather
   * than grouping results by project or loading a workspace snapshot.
   */
  async listAccessibleTasks(
    access: PlatformActor,
    options: {
      limit?: number;
      after?: { orderRank: number; taskId: string };
    } & TaskListFilter = {},
  ): Promise<TaskListRow[]> {
    const actor = await this.authorize(access);
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new PlatformStorageError("invalid", "分页大小无效。");
    if (options.after) {
      requireId(options.after.taskId, "游标标识");
      if (!Number.isSafeInteger(options.after.orderRank))
        throw new PlatformStorageError("invalid", "游标顺序无效。");
    }
    const filter = await this.taskListFilter(actor, options);
    const grant = this.collaboratorOf(actor);
    const values: Scalar[] = [
      actor.tenantId,
      grant ? grant.ownerPrincipalId : actor.principalId,
      ...filter.values,
    ];
    const conditions = [
      "t.tenant_id=?",
      "m.principal_id=?",
      "t.deleted_at IS NULL",
      "p.archived_at IS NULL",
      "p.deleted_at IS NULL",
      ...filter.conditions,
    ];
    return this.transaction(async (q) => {
      if (grant) {
        this.assertCollaboratorScope(grant, "tasks:read");
        await this.assertCollaboratorAgentExecutor(q, actor, grant);
        const grantWhere = this.collaboratorTaskWhere(grant, "p", "t");
        if (!grantWhere) return [];
        conditions.push(grantWhere.sql);
        values.push(...grantWhere.values);
      } else if (actor.kind === "agent") {
        if (!actor.scopeProjectId)
          throw new PlatformStorageError(
            "forbidden",
            "Agent 缺少原始输入的项目范围。",
          );
        await this.assertMember(q, actor, actor.scopeProjectId, false);
        if (await this.agentHasPersonalCrossProjectScope(q, actor)) {
          conditions.push(...this.equalAudienceConditions("p"));
          values.push(actor.scopeProjectId, actor.scopeProjectId);
        } else {
          conditions.push("t.project_id=?");
          values.push(actor.scopeProjectId);
        }
      }
      if (options.after) {
        conditions.push("(t.order_rank>? OR (t.order_rank=? AND t.task_id>?))");
        values.push(
          options.after.orderRank,
          options.after.orderRank,
          options.after.taskId,
        );
      }
      values.push(limit);
      const rows = await q.all<
        Omit<
          TaskListRow,
          | "head_version"
          | "latest_run"
          | "downstream_blocking_count"
          | "response_count"
        > &
          Row
      >(
        `SELECT ${taskSelectColumns("t")} FROM tasks t JOIN project_members m ON m.tenant_id=t.tenant_id AND m.project_id=t.project_id JOIN projects p ON p.tenant_id=t.tenant_id AND p.project_id=t.project_id WHERE ${conditions.join(" AND ")} ORDER BY t.order_rank,t.task_id LIMIT ?`,
        values,
      );
      const page = rows.map((row) => ({
        ...row,
        order_rank: safeInteger(row.order_rank, "事项顺序"),
        revision: safeInteger(row.revision, "事项修订"),
      }));
      return this.attachTaskHeads(q, actor.tenantId, page);
    }, "read");
  }

  private async taskListFilter(
    actor: ResolvedActor,
    options: TaskListFilter,
  ): Promise<{ sql: string; conditions: string[]; values: Scalar[] }> {
    const owner = options.owner ?? "all";
    if (!["mine", "human", "agent", "all"].includes(owner))
      throw new PlatformStorageError("invalid", "负责人筛选无效。");
    if (
      options.view !== undefined &&
      !["actionable", "delegated", "all"].includes(options.view)
    )
      throw new PlatformStorageError("invalid", "事项视角无效。");
    if (
      options.execution !== undefined &&
      ![
        "open",
        "planned",
        "active",
        "waiting",
        "completed",
        "cancelled",
        "all",
      ].includes(options.execution)
    )
      throw new PlatformStorageError("invalid", "事项执行状态筛选无效。");
    if (
      options.query !== undefined &&
      (typeof options.query !== "string" || options.query.length > 200)
    )
      throw new PlatformStorageError("invalid", "事项搜索词无效。");
    if (options.assigneeId != null) {
      requireId(options.assigneeId, "负责人标识");
    }
    const conditions: string[] = [];
    const values: Scalar[] = [];
    if (options.assigneeId === null) {
      conditions.push("t.assignee_id IS NULL");
    } else if (options.assigneeId !== undefined) {
      conditions.push("t.assignee_id=?");
      values.push(options.assigneeId);
    }
    const now = new Date().toISOString();
    if (options.view === "actionable") {
      if (actor.kind === "human") {
        const agent = await this.capabilities.resolveProjectAgent({
          tenantId: actor.tenantId,
        });
        const snoozeCond = options.includeSnoozed
          ? ""
          : " AND (t.snooze_until IS NULL OR t.snooze_until<=?)";
        const creatorCond = agent
          ? "t.created_by_principal_id IN (?,?)"
          : "t.created_by_principal_id=?";
        conditions.push(
          `t.execution NOT IN ('completed','cancelled') AND ((t.assignee_id=?${snoozeCond}) OR (t.delivery='ready' AND t.assignee_id<>? AND ${creatorCond}))`,
        );
        values.push(actor.actantId);
        if (!options.includeSnoozed) values.push(now);
        values.push(actor.actantId, actor.principalId);
        if (agent) values.push(agent.principalId);
      } else {
        conditions.push(
          "t.assignee_id=? AND t.execution NOT IN ('completed','cancelled')",
        );
        values.push(actor.actantId);
      }
    } else if (options.view === "delegated") {
      const humanActantId =
        actor.kind === "agent"
          ? actor.initiatingHumanActantId ?? actor.actantId
          : actor.actantId;
      conditions.push("t.assignee_id<>?");
      values.push(humanActantId);
      if (options.execution === undefined) {
        conditions.push("t.execution NOT IN ('completed','cancelled')");
      }
    }
    if (options.view === undefined && options.includeSnoozed === false) {
      conditions.push("(t.snooze_until IS NULL OR t.snooze_until<=?)");
      values.push(now);
    }
    if (options.execution && options.execution !== "all") {
      if (options.execution === "open") {
        conditions.push("t.execution NOT IN ('completed','cancelled')");
      } else {
        conditions.push("t.execution=?");
        values.push(options.execution);
      }
    }
    if (owner === "mine") {
      conditions.push("t.assignee_id=?");
      values.push(actor.actantId);
    } else if (owner === "human") {
      const humanActantId =
        actor.kind === "agent" ? actor.initiatingHumanActantId : actor.actantId;
      if (!humanActantId)
        throw new PlatformStorageError("forbidden", "原始 Human 身份不可用。");
      conditions.push("t.assignee_id=?");
      values.push(humanActantId);
    } else if (owner === "agent") {
      const agent = await this.capabilities.resolveProjectAgent({
        tenantId: actor.tenantId,
      });
      if (agent) {
        conditions.push("t.assignee_id=?");
        values.push(agent.actantId);
      } else {
        conditions.push("1=0");
      }
    }
    for (const word of (options.query ?? "")
      .trim()
      .toLocaleLowerCase()
      .split(/\s+/)
      .filter(Boolean)) {
      conditions.push(
        "LOWER(t.title || ' ' || t.description || ' ' || p.title) LIKE ? ESCAPE '\\'",
      );
      values.push(`%${word.replace(/[\\%_]/g, "\\$&")}%`);
    }
    return {
      sql: conditions.length ? ` AND ${conditions.join(" AND ")}` : "",
      conditions,
      values,
    };
  }

  async taskVersion(
    access: PlatformActor,
    taskId: string,
    revision?: number,
  ): Promise<TaskVersionRow> {
    const actor = await this.authorize(access);
    requireId(taskId, "事项标识");
    if (
      revision !== undefined &&
      (!Number.isSafeInteger(revision) || revision < 1)
    )
      throw new PlatformStorageError("invalid", "事项修订号无效。");
    return this.transaction(async (q) => {
      const task = (
        await q.all<{
          project_id: string;
          assignee_id: string | null;
          created_by_actant_id: string | null;
          revision: number | string;
        }>(
          "SELECT project_id,assignee_id,created_by_actant_id,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, taskId],
        )
      )[0];
      if (!task) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertTaskReader(q, actor, task);
      const selected = revision ?? safeInteger(task.revision, "事项修订");
      const row = await this.loadTaskVersion(
        q,
        actor.tenantId,
        taskId,
        selected,
      );
      if (!row) throw new PlatformStorageError("not_found", "事项版本不存在。");
      return row;
    }, "read");
  }

  /** Bounded immutable history for one authorized task. The Client must not
   * reconstruct it with one request per revision or read the old workspace. */
  async listTaskVersions(
    access: PlatformActor,
    taskId: string,
    options: { limit?: number; beforeRevision?: number } = {},
  ): Promise<TaskVersionRow[]> {
    const actor = await this.authorize(access);
    requireId(taskId, "事项标识");
    const limit = options.limit ?? 50;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (options.beforeRevision !== undefined &&
        (!Number.isSafeInteger(options.beforeRevision) ||
          options.beforeRevision < 1))
    )
      throw new PlatformStorageError("invalid", "事项版本查询参数无效。");
    return this.transaction(async (q) => {
      const task = (
        await q.all<{
          project_id: string;
          assignee_id: string | null;
          created_by_actant_id: string | null;
        }>(
          "SELECT project_id,assignee_id,created_by_actant_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, taskId],
        )
      )[0];
      if (!task) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertTaskReader(q, actor, task);
      const rows = await q.all<
        Omit<
          TaskVersionRow,
          "result_ids" | "depends_on_ids" | "watch_source_ids"
        > &
          Row
      >(
        `SELECT * FROM task_versions WHERE tenant_id=? AND task_id=?${options.beforeRevision === undefined ? "" : " AND revision<?"} ORDER BY revision DESC LIMIT ?`,
        [
          actor.tenantId,
          taskId,
          ...(options.beforeRevision === undefined
            ? []
            : [options.beforeRevision]),
          limit,
        ],
      );
      if (!rows.length) return [];
      const revs = rows.map((row) => safeInteger(row.revision, "事项修订"));
      const refs = await q.all<{
        revision: number | string;
        ref_kind: string;
        ref_id: string;
      }>(
        `SELECT revision,ref_kind,ref_id FROM task_version_refs WHERE tenant_id=? AND task_id=? AND revision IN (${revs.map(() => "?").join(",")}) ORDER BY revision DESC,ref_kind,ordinal`,
        [actor.tenantId, taskId, ...revs],
      );
      const refsByRev = new Map<
        number,
        {
          result_ids: string[];
          depends_on_ids: string[];
          watch_source_ids: string[];
        }
      >();
      for (const ref of refs) {
        const rev = safeInteger(ref.revision, "事项修订");
        let bucket = refsByRev.get(rev);
        if (!bucket) {
          bucket = { result_ids: [], depends_on_ids: [], watch_source_ids: [] };
          refsByRev.set(rev, bucket);
        }
        if (ref.ref_kind === "result") bucket.result_ids.push(ref.ref_id);
        else if (ref.ref_kind === "dependency")
          bucket.depends_on_ids.push(ref.ref_id);
        else if (ref.ref_kind === "watch_source")
          bucket.watch_source_ids.push(ref.ref_id);
      }
      return rows.map((row) => {
        const rev = safeInteger(row.revision, "事项修订");
        const bucket = refsByRev.get(rev) ?? {
          result_ids: [],
          depends_on_ids: [],
          watch_source_ids: [],
        };
        return {
          ...row,
          revision: rev,
          run_requested: safeInteger(row.run_requested, "执行轮次"),
          every_seconds:
            row.every_seconds === null
              ? null
              : safeInteger(row.every_seconds, "执行周期"),
          ...bucket,
        };
      });
    }, "read");
  }

  private async resolveWatchSourceVersions(
    access: PlatformActor,
    actor: ResolvedActor,
    projectId: string,
    watchSourceIds: string[],
    readWatchSource?: TaskWatchSourceReader,
  ): Promise<{
    sources: TaskWatchSource[];
    versions: Array<TaskWatchSource & { versionRef: string }>;
  }> {
    if (!watchSourceIds.length) return { sources: [], versions: [] };
    const sources = await this.transaction(async (q) => {
      await this.assertProjectReader(q, actor, projectId);
      return this.taskWatchSources(q, actor, projectId, watchSourceIds);
    }, "read");
    const versions: Array<TaskWatchSource & { versionRef: string }> = [];
    for (const source of sources) {
      const versionRef =
        source.kind === "task"
          ? String(source.revision)
          : readWatchSource
            ? await readWatchSource(access, source)
            : null;
      if (!versionRef || versionRef.length > 200)
        throw new PlatformStorageError(
          "invalid",
          "关注来源的应用精确版本尚不可读取。",
        );
      versions.push({ ...source, versionRef });
    }
    const currentActor = await this.authorize(access);
    if (fingerprint(currentActor) !== fingerprint(actor))
      throw new PlatformStorageError(
        "forbidden",
        "读取期间执行请求的身份已变化。",
      );
    return { sources, versions };
  }

  async reviseTask(
    access: PlatformActor,
    request: {
      commandId: string;
      taskId: string;
      expectedRevision: number;
      title?: string;
      description?: string;
      dueDate?: string | null;
      scheduledFor?: string | null;
      snoozeUntil?: string | null;
      projectId?: string;
      assigneeId?: string | null;
      assignment?: "proposed" | "accepted" | "declined";
      modelId?: string | null;
      reasoningEffort?: ReasoningEffort | null;
      notBefore?: string | null;
      everySeconds?: number | null;
      execution?: "planned" | "active" | "waiting" | "completed" | "cancelled";
      resultIds?: string[];
      dependsOnIds?: string[];
      watchSourceIds?: string[];
      now?: string;
    },
    inspectRuntime?: (
      runtime: TaskRunLink["runtime"],
    ) => Promise<PriorRuntimeObservation>,
  ): Promise<string> {
    const actor = await this.authorize(access);
    requireId(request.commandId, "操作标识");
    requireId(request.taskId, "事项标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1 ||
      (request.title === undefined &&
        request.description === undefined &&
        request.dueDate === undefined &&
        request.scheduledFor === undefined &&
        request.snoozeUntil === undefined &&
        request.projectId === undefined &&
        request.assigneeId === undefined &&
        request.assignment === undefined &&
        request.modelId === undefined &&
        request.reasoningEffort === undefined &&
        request.notBefore === undefined &&
        request.everySeconds === undefined &&
        request.execution === undefined &&
        request.resultIds === undefined &&
        request.dependsOnIds === undefined &&
        request.watchSourceIds === undefined)
    )
      throw new PlatformStorageError("invalid", "事项修改无效。");
    if (request.title !== undefined) requireTitle(request.title);
    if (
      (request.description?.length ?? 0) > 30_000 ||
      !validTaskAgentSettings(request) ||
      !validTaskScheduleDates(request) ||
      (request.assignment !== undefined &&
        !["proposed", "accepted", "declined"].includes(request.assignment)) ||
      (request.execution !== undefined &&
        !["planned", "active", "waiting", "completed", "cancelled"].includes(
          request.execution,
        ))
    )
      throw new PlatformStorageError("invalid", "事项描述或日期无效。");
    if (request.projectId !== undefined)
      requireId(request.projectId, "目标项目标识");
    if (request.assigneeId != null)
      requireId(request.assigneeId, "负责人标识");
    const assignee =
      request.assigneeId == null
        ? null
        : await this.capabilities.resolveActant({
            tenantId: actor.tenantId,
            actantId: request.assigneeId,
          });
    if (request.assigneeId != null && !assignee)
      throw new PlatformStorageError("forbidden", "负责人身份未获确认。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    // Runtime is authoritative for execution, not the task's board column.
    // Read outside the write lock; the exact admission/control binding is
    // checked again in the mutation transaction before changing its owner or
    // cancelling an Agent task. A historical run request is not live work.
    const selected =
      request.assigneeId !== undefined ||
      request.projectId !== undefined ||
      request.execution === "cancelled"
        ? await this.transaction(async (q) => {
            const earlier = await this.replay(
              q,
              actor,
              request.commandId,
              hash,
            );
            if (earlier) return { earlier, execution: null };
            const task = (
              await q.all<{
                project_id: string;
                assignee_id: string | null;
                created_by_actant_id: string | null;
                execution: string;
                revision: number | string;
              }>(
                "SELECT project_id,assignee_id,created_by_actant_id,execution,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
                [actor.tenantId, request.taskId],
              )
            )[0];
            if (!task)
              throw new PlatformStorageError("not_found", "事项不存在。");
            const grantPre = this.collaboratorOf(actor);
            if (grantPre) {
              await this.assertCollaboratorTaskWrite(
                q,
                actor,
                grantPre,
                task.project_id,
                "revise",
                task.assignee_id,
                false,
                task.created_by_actant_id,
              );
            } else {
              await this.assertMember(q, actor, task.project_id, false);
            }
            if (Number(task.revision) !== request.expectedRevision)
              throw new PlatformStorageError(
                "conflict",
                "事项已变化，请查看最新版本。",
              );
            const currentAssignee =
              request.execution === "cancelled" &&
              task.execution !== "cancelled" && task.assignee_id !== null
                ? await this.capabilities.resolveActant({
                    tenantId: actor.tenantId,
                    actantId: task.assignee_id,
                  })
                : null;
            return {
              earlier: null,
              execution:
                (request.assigneeId !== undefined &&
                  request.assigneeId !== task.assignee_id) ||
                (request.projectId !== undefined &&
                  request.projectId !== task.project_id) ||
                (request.execution === "cancelled" &&
                  task.execution !== "cancelled" &&
                  currentAssignee?.kind === "agent")
                  ? await this.taskReassignmentExecution(
                      q,
                      actor,
                      request.taskId,
                      request.expectedRevision,
                    )
                  : null,
            };
          }, "read")
        : null;
    if (selected?.earlier) return selected.earlier;
    const observed =
      selected?.execution?.runtime && !selected.execution.confirmedStopped
        ? inspectRuntime
          ? await inspectRuntime(selected.execution.runtime)
          : null
        : null;
    const currentActor = selected?.execution
      ? await this.authorize(access)
      : actor;
    if (fingerprint(currentActor) !== fingerprint(actor))
      throw new PlatformStorageError(
        "forbidden",
        "核对执行期间操作身份已变化。",
      );
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const current = (
        await q.all<TaskRow & { created_by_actant_id: string | null } & Row>(
          `SELECT task_id,project_id,title,description,assignee_id,created_by_actant_id,assignment,execution,delivery,due_date,scheduled_for,snooze_until,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, request.taskId],
        )
      )[0];
      if (!current) throw new PlatformStorageError("not_found", "事项不存在。");
      const targetProjectId = request.projectId ?? current.project_id;
      const grantRevise = this.collaboratorOf(actor);
      if (targetProjectId !== current.project_id)
        await this.lockProjectAudiences(q, actor.tenantId, [
          current.project_id,
          targetProjectId,
        ]);
      if (grantRevise) {
        await this.assertCollaboratorTaskWrite(
          q,
          actor,
          grantRevise,
          current.project_id,
          "revise",
          current.assignee_id,
          true,
          current.created_by_actant_id,
        );
      } else {
        await this.assertMember(q, actor, current.project_id);
      }
      if (targetProjectId !== current.project_id) {
        if (this.backend.kind === "postgres")
          await q.all(
            "SELECT pg_advisory_xact_lock(hashtextextended(?, 0)) AS locked",
            [`${actor.tenantId}:task-graph:${current.project_id}`],
          );
        if (grantRevise) {
          await this.assertCollaboratorTaskWrite(
            q,
            actor,
            grantRevise,
            targetProjectId,
            "create",
            undefined,
            true,
          );
        } else {
          await this.assertMember(q, actor, targetProjectId, true, false);
        }
        const target = (
          await q.all<{ kind: string }>(
            "SELECT kind FROM projects WHERE tenant_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL",
            [actor.tenantId, targetProjectId],
          )
        )[0];
        if (!target || !["project", "inbox"].includes(target.kind))
          throw new PlatformStorageError("invalid", "请选择项目或无项目。");
        const members = await q.all<{
          project_id: string;
          principal_id: string;
        }>(
          `SELECT project_id,principal_id FROM project_members WHERE tenant_id=? AND project_id IN (?,?) ORDER BY project_id,principal_id${this.backend.kind === "postgres" ? " FOR SHARE" : ""}`,
          [actor.tenantId, current.project_id, targetProjectId],
        );
        const audience = (projectId: string) =>
          members
            .filter((row) => row.project_id === projectId)
            .map((row) => row.principal_id);
        if (
          JSON.stringify(audience(current.project_id)) !==
          JSON.stringify(audience(targetProjectId))
        )
          throw new PlatformStorageError(
            "forbidden",
            "两个项目的访问成员不同，不能直接移动事项及其历史。",
          );
        const linked = await q.all(
          "SELECT 1 AS linked FROM task_version_refs WHERE tenant_id=? AND ((task_id=? AND revision=?) OR ref_id=?) LIMIT 1",
          [
            actor.tenantId,
            request.taskId,
            request.expectedRevision,
            request.taskId,
          ],
        );
        if (linked.length)
          throw new PlatformStorageError(
            "conflict",
            "此事项已有项目内关联或执行记录，请先处理关联再移动。",
          );
      }
      if (assignee) {
        await this.assertTaskAssigneeAllowed(
          q,
          actor,
          targetProjectId,
          assignee,
        );
      }
      if (Number(current.revision) !== request.expectedRevision)
        throw new PlatformStorageError(
          "conflict",
          "事项已变化，请查看最新版本。",
        );
      const previous = await this.loadTaskVersion(
        q,
        actor.tenantId,
        request.taskId,
        request.expectedRevision,
      );
      if (!previous) throw new Error("事项当前版本缺失，拒绝覆盖。");
      const assigneeChanged =
        request.assigneeId !== undefined &&
        request.assigneeId !== current.assignee_id;
      const nextAssigneeId = request.assigneeId === undefined ? current.assignee_id : request.assigneeId;
      const currentAssignee = current.assignee_id === null ? null : await this.capabilities.resolveActant({
        tenantId: actor.tenantId,
        actantId: current.assignee_id,
      });
      const nextAssignee = assigneeChanged ? assignee : currentAssignee;
      if (nextAssigneeId !== null && !nextAssignee)
        throw new PlatformStorageError("forbidden", "负责人身份未获确认。");
      if (assigneeChanged && actor.runtimeTaskRun && nextAssigneeId === null)
        throw new PlatformStorageError("forbidden", "后台执行不能取消指派。");
      const cancellingAgentTask =
        request.execution === "cancelled" &&
        previous.execution !== "cancelled" &&
        currentAssignee?.kind === "agent";
      if (
        assigneeChanged ||
        targetProjectId !== current.project_id ||
        cancellingAgentTask
      ) {
        const execution = await this.taskReassignmentExecution(
          q,
          actor,
          request.taskId,
          request.expectedRevision,
          true,
        );
        if (fingerprint(execution) !== fingerprint(selected?.execution))
          throw new PlatformStorageError(
            "conflict",
            "核对期间执行状态已变化，请刷新后操作。",
          );
        const terminal =
          observed?.source === "runtime" &&
          fingerprint(observed.runtime) === fingerprint(execution.runtime) &&
          ["completed", "failed", "cancelled"].includes(
            observed.thread.lifecycle,
          ) &&
          (["completed", "cancelled"].includes(observed.schedule.status) ||
            (observed.schedule.status === "dispatched" &&
              observed.schedule.intervalSeconds === null));
        if (
          execution.pendingControl ||
          execution.sourceWatchOpen ||
          execution.pendingAdmission ||
          (execution.requested &&
            !execution.withdrawn &&
            !execution.confirmedStopped &&
            !terminal) ||
          (execution.runtime && !execution.confirmedStopped && !terminal) ||
          (!execution.requested &&
            !execution.runtime &&
            ["active", "waiting"].includes(current.execution))
        )
          throw new PlatformStorageError(
            "conflict",
            cancellingAgentTask
              ? "事项执行尚未确认结束，不能取消；请查看执行记录，或先停止执行。"
              : "事项执行尚未确认结束，请先停止执行再更换负责人或项目。",
          );
      }
      if (
        previous.execution !== current.execution ||
        previous.assignee_id !== current.assignee_id
      )
        throw new Error("事项当前版本与索引不一致，拒绝覆盖。");
      const nextExecution =
        request.execution ?? (assigneeChanged ? "planned" : previous.execution);
      const nextModelId =
        request.modelId === undefined
          ? assigneeChanged
            ? null
            : previous.model_id
          : request.modelId;
      const nextReasoningEffort =
        request.reasoningEffort === undefined
          ? assigneeChanged
            ? null
            : previous.reasoning_effort
          : request.reasoningEffort;
      const nextNotBefore =
        request.notBefore === undefined
          ? assigneeChanged
            ? null
            : previous.not_before
          : request.notBefore;
      const nextEverySeconds =
        request.everySeconds === undefined
          ? assigneeChanged
            ? null
            : previous.every_seconds
          : request.everySeconds;
      const refs = {
        resultIds: request.resultIds ?? previous.result_ids,
        dependsOnIds: request.dependsOnIds ?? previous.depends_on_ids,
        watchSourceIds: request.watchSourceIds ?? previous.watch_source_ids,
      };
      if (
        request.resultIds !== undefined ||
        request.dependsOnIds !== undefined ||
        request.watchSourceIds !== undefined
      )
        await this.validateTaskReferences(
          q,
          actor.tenantId,
          targetProjectId,
          request.taskId,
          refs,
        );
      if (
        nextAssignee?.kind !== "agent" &&
        (nextModelId !== null ||
          nextReasoningEffort !== null ||
          nextNotBefore !== null ||
          nextEverySeconds !== null)
      )
        throw new PlatformStorageError(
          "invalid",
          nextAssigneeId === null
            ? "未指派的事项不能设置 Agent 执行模型或时间。"
            : "人工事项不能设置 Agent 执行模型或时间。",
        );
      if (
        !assigneeChanged &&
        targetProjectId === current.project_id &&
        ["active", "waiting"].includes(current.execution) &&
        (nextModelId !== previous.model_id ||
          nextReasoningEffort !== previous.reasoning_effort ||
          nextNotBefore !== previous.not_before ||
          nextEverySeconds !== previous.every_seconds)
      )
        throw new PlatformStorageError(
          "conflict",
          "事项已有执行在途，请先停止执行再修改安排。",
        );
      const executionChanged =
        request.execution !== undefined &&
        request.execution !==
          (assigneeChanged ? "planned" : previous.execution);
      if (executionChanged) {
        await this.assertTaskExecutionTransition(
          q,
          actor,
          previous,
          nextAssigneeId,
          nextExecution,
          cancellingAgentTask,
        );
      }
      const nextAssignment = nextAssigneeId === null ? "proposed" :
        request.assignment ??
        (assigneeChanged || executionChanged
          ? "accepted"
          : previous.assignment);
      if (
        request.assignment !== undefined &&
        nextAssignment !== previous.assignment &&
        !assigneeChanged &&
        (previous.run_requested > 0 ||
          ["active", "waiting"].includes(previous.execution))
      )
        throw new PlatformStorageError(
          "conflict",
          "事项已有执行在途，不能修改分派状态。",
        );
      if (
        nextAssignment !== "accepted" &&
        ["active", "waiting", "completed"].includes(nextExecution)
      )
        throw new PlatformStorageError(
          "invalid",
          "进行中或已完成的事项必须是已接受状态。",
        );
      const nextScheduledFor =
        request.scheduledFor === undefined
          ? current.scheduled_for
          : request.scheduledFor;
      const nextSnoozeUntil =
        request.snoozeUntil === undefined
          ? current.snooze_until
          : request.snoozeUntil;
      const nextDelivery =
        assigneeChanged || nextExecution === "cancelled"
          ? "none"
          : previous.delivery;
      const changed = await q.change(
        "UPDATE tasks SET project_id=?,title=?,description=?,assignee_id=?,assignment=?,execution=?,delivery=?,due_date=?,scheduled_for=?,snooze_until=?,origin_project_id=CASE WHEN project_id<>? THEN COALESCE(origin_project_id,project_id) ELSE origin_project_id END,revision=revision+1,updated_at=? WHERE tenant_id=? AND task_id=? AND revision=?",
        [
          targetProjectId,
          request.title ?? current.title,
          request.description ?? current.description,
          nextAssigneeId,
          nextAssignment,
          nextExecution,
          nextDelivery,
          request.dueDate === undefined ? current.due_date : request.dueDate,
          nextScheduledFor,
          nextSnoozeUntil,
          targetProjectId,
          now,
          actor.tenantId,
          request.taskId,
          request.expectedRevision,
        ],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "事项已变化，请查看最新版本。",
        );
      await this.insertTaskVersion(q, actor.tenantId, {
        ...previous,
        revision: request.expectedRevision + 1,
        project_id: targetProjectId,
        title: request.title ?? previous.title,
        description: request.description ?? previous.description,
        assignee_id: nextAssigneeId,
        model_id: nextModelId,
        reasoning_effort: nextReasoningEffort,
        due_date:
          request.dueDate === undefined ? previous.due_date : request.dueDate,
        scheduled_for:
          request.scheduledFor === undefined
            ? previous.scheduled_for
            : request.scheduledFor,
        snooze_until:
          request.snoozeUntil === undefined
            ? previous.snooze_until
            : request.snoozeUntil,
        assignment: nextAssignment,
        execution: nextExecution,
        delivery: nextDelivery,
        run_requested: assigneeChanged ? 0 : previous.run_requested,
        not_before: nextNotBefore,
        every_seconds: nextEverySeconds,
        result_ids: refs.resultIds,
        depends_on_ids: refs.dependsOnIds,
        watch_source_ids: refs.watchSourceIds,
        author_principal_id: actor.principalId,
        author_actant_id: actor.actantId,
        created_at: now,
      });
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "revise-task",
        request.taskId,
        now,
      );
      return request.taskId;
    });
  }

  /** Host-local stop flags are not Runtime terminal evidence. Only a committed
   * stop confirmation or a fresh terminal Runtime read permits reassignment.
   * The task row is already locked by the caller before this write-side read. */
  private async taskReassignmentExecution(
    q: Query,
    actor: ResolvedActor,
    taskId: string,
    revision: number,
    forWrite = false,
  ) {
    const version = await this.loadTaskVersion(
      q,
      actor.tenantId,
      taskId,
      revision,
    );
    if (!version) throw new Error("事项当前版本缺失，拒绝改派。");
    const run = version.run_requested;
    const withdrawn =
      run > 0 &&
      (
        await q.all(
          "SELECT 1 AS withdrawn FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='task.run_withdrawn'",
          [
            actor.tenantId,
            `task_stop_${fingerprint([actor.tenantId, taskId, run]).slice(0, 40)}`,
          ],
        )
      ).length > 0;
    const link = (
      await q.all<{
        run_number: number | string;
        runtime_session_id: string;
        runtime_schedule_id: string;
        runtime_thread_id: string;
        bridge_source_stopped: number | string;
        bridge_stop_requested: number | string;
        bridge_control_revision: number | string;
        bridge_control_pending: string | null;
        observed_schedule_status: string;
        observed_schedule_interval_seconds: number | string | null;
        observed_thread_status: string | null;
      }>(
        `SELECT run_number,runtime_session_id,runtime_schedule_id,runtime_thread_id,bridge_source_stopped,bridge_stop_requested,bridge_control_revision,bridge_control_pending,observed_schedule_status,observed_schedule_interval_seconds,observed_thread_status FROM task_run_links WHERE tenant_id=? AND task_id=? ORDER BY run_number DESC LIMIT 1${forWrite && this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
        [actor.tenantId, taskId],
      )
    )[0];
    const pendingControl =
      !!link &&
      (Number(link.bridge_stop_requested) === 1 ||
        link.bridge_control_pending !== null);
    const confirmedStopped =
      !!link &&
      !pendingControl &&
      Number(link.bridge_source_stopped) === 1 &&
      ["completed", "failed", "cancelled"].includes(
        link.observed_thread_status ?? "",
      ) &&
      (["completed", "cancelled"].includes(link.observed_schedule_status) ||
        (link.observed_schedule_status === "dispatched" &&
          link.observed_schedule_interval_seconds === null));
    const sourceWatchOpen =
      !!link &&
      (await this.taskRunSourceWatchOpen(
        q,
        actor.tenantId,
        taskId,
        Number(link.run_number),
        Number(link.bridge_source_stopped) === 1,
      ));
    return {
      requested: run > 0,
      withdrawn,
      pendingAdmission:
        run > 0 && !withdrawn && (!link || Number(link.run_number) !== run),
      runtime: link
        ? {
            sessionId: link.runtime_session_id,
            scheduleId: link.runtime_schedule_id,
            threadId: link.runtime_thread_id,
          }
        : null,
      runNumber: link ? Number(link.run_number) : run,
      controlRevision: link ? Number(link.bridge_control_revision) : 0,
      pendingControl,
      sourceWatchOpen,
      confirmedStopped,
    };
  }

  /** The immutable admitted watch survives terminal original Threads and
   * edits to the task's current reference list. The existing stop channel
   * confirms all accepted/unknown source roots before releasing this fence. */
  private async taskRunSourceWatchOpen(
    q: Query,
    tenantId: string,
    taskId: string,
    runNumber: number,
    sourceStopped: boolean,
  ) {
    return (
      !sourceStopped &&
      (
        await q.all(
          "SELECT 1 AS watched FROM task_run_watch_sources WHERE tenant_id=? AND task_id=? AND run_number=? LIMIT 1",
          [tenantId, taskId, runNumber],
        )
      ).length > 0
    );
  }

  private async assertAgentTaskCancellationSettled(
    q: Query,
    actor: ResolvedActor,
    previous: TaskVersionRow,
  ) {
    // Board moves and direct status checks use an already committed
    // stop/withdrawal receipt when no asynchronous Runtime observation ran.
    const boundary = await this.taskReassignmentExecution(
      q,
      actor,
      previous.task_id,
      previous.revision,
      true,
    );
    if (
      boundary.pendingAdmission ||
      boundary.pendingControl ||
      boundary.sourceWatchOpen ||
      (!boundary.confirmedStopped &&
        !(boundary.withdrawn && !boundary.runtime))
    )
      throw new PlatformStorageError(
        "conflict",
        "事项执行尚未确认结束，不能取消；请查看执行记录，或先停止执行。",
      );
  }

  private async assertTaskExecutionTransition(
    q: Query,
    actor: ResolvedActor,
    previous: TaskVersionRow,
    assigneeId: string | null,
    execution: string,
    executionEnded = false,
  ) {
    if (actor.kind === "collaborator" || actor.collaborator)
      throw new PlatformStorageError(
        "forbidden",
        "外部协作者不能直接取消、完成或变更事项执行状态。",
      );
    if (assigneeId === null) {
      if (!actor.runtimeTaskRun && (actor.kind === "human" || actor.kind === "agent") &&
          (execution === "cancelled" || (previous.execution === "cancelled" && execution === "planned"))) return;
      throw new PlatformStorageError("forbidden", "请先指派负责人，再变更执行进度。");
    }
    if (actor.kind === "agent") {
      if (actor.runtimeTaskRun)
        throw new PlatformStorageError(
          "forbidden",
          "只能直接移动自己的事项；Morphz 的进度由实际执行更新。",
        );
      if (
        execution !== "cancelled" &&
        !(previous.execution === "cancelled" && execution === "planned")
      )
        throw new PlatformStorageError(
          "forbidden",
          "只能直接移动自己的事项；Morphz 的进度由实际执行更新。",
        );
      if (
        assigneeId !== actor.actantId &&
        assigneeId !== actor.initiatingHumanActantId
      )
        throw new PlatformStorageError(
          "forbidden",
          "只能取消或恢复本人或 Morphz 的事项。",
        );
      if (execution === "cancelled") {
        const assigned = await this.capabilities.resolveActant({
          tenantId: actor.tenantId,
          actantId: assigneeId,
        });
        if (
          assigned?.kind === "agent" &&
          !executionEnded &&
          (previous.execution !== "planned" || previous.run_requested !== 0)
        )
          await this.assertAgentTaskCancellationSettled(q, actor, previous);
      }
      return;
    }
    if (actor.kind !== "human")
      throw new PlatformStorageError(
        "forbidden",
        "只能直接移动自己的事项；Morphz 的进度由实际执行更新。",
      );
    if (assigneeId !== actor.actantId) {
      if (execution !== "cancelled")
        throw new PlatformStorageError(
          "forbidden",
          "只能直接移动自己的事项；Morphz 的进度由实际执行更新。",
        );
      const assigned = await this.capabilities.resolveActant({
        tenantId: actor.tenantId,
        actantId: assigneeId,
      });
      if (assigned?.kind !== "agent")
        throw new PlatformStorageError(
          "forbidden",
          "只能直接取消自己的事项或 Morphz 事项。",
        );
      if (
        !executionEnded &&
        (previous.execution !== "planned" || previous.run_requested !== 0)
      )
        await this.assertAgentTaskCancellationSettled(q, actor, previous);
    }
    if (execution === "completed") {
      const downstream = await q.all(
        "SELECT 1 AS linked FROM tasks t JOIN task_version_refs r ON r.tenant_id=t.tenant_id AND r.task_id=t.task_id AND r.revision=t.revision WHERE t.tenant_id=? AND t.deleted_at IS NULL AND t.execution NOT IN ('completed','cancelled') AND r.ref_kind='dependency' AND r.ref_id=? LIMIT 1",
        [actor.tenantId, previous.task_id],
      );
      if (downstream.length)
        throw new PlatformStorageError(
          "invalid",
          "此事项关联后续工作，请提交结果并完成。",
        );
    }
  }

  /** A Human assignee's response either completes this task revision (and
   * notifies an initiating Agent when no downstream work supersedes it) or
   * declines & redirects it back to the Agent with adaptation instructions. */
  async respondTask(
    access: PlatformActor,
    request: {
      commandId: string;
      taskId: string;
      expectedRevision: number;
      body: string;
      mode?: "complete" | "decline_redirect";
      wakeupSessionId?: string;
      now?: string;
    },
    priorRuntime?: PriorRuntimeObservation,
    readWatchSource?: TaskWatchSourceReader,
  ): Promise<string> {
    const actor = await this.authorize(access);
    requireId(request.commandId, "操作标识");
    requireId(request.taskId, "事项标识");
    const mode = request.mode ?? "complete";
    if (!["complete", "decline_redirect"].includes(mode))
      throw new PlatformStorageError("invalid", "事项回应方式无效。");
    if (request.wakeupSessionId !== undefined)
      requireId(request.wakeupSessionId, "执行会话标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1 ||
      typeof request.body !== "string" ||
      !request.body.trim() ||
      request.body.trim().length > 30_000
    )
      throw new PlatformStorageError("invalid", "事项回应无效。");
    await this.assertHumanTaskActor(actor);
    const body = request.body.trim();
    const hash = fingerprint({
      actor,
      commandId: request.commandId,
      taskId: request.taskId,
      expectedRevision: request.expectedRevision,
      body,
      mode,
      wakeupSessionId: request.wakeupSessionId,
    });
    const now = request.now ?? new Date().toISOString();
    const watchBaseline =
      mode === "decline_redirect" && request.wakeupSessionId
        ? await (async () => {
            const pre = await this.transaction(async (q) => {
              const earlier = await this.replay(
                q,
                actor,
                request.commandId,
                hash,
              );
              if (earlier) return { earlier, task: null };
              const head = (
                await q.all<{ project_id: string; revision: number | string }>(
                  "SELECT project_id,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
                  [actor.tenantId, request.taskId],
                )
              )[0];
              if (!head)
                throw new PlatformStorageError("not_found", "事项不存在。");
              await this.assertProjectReader(q, actor, head.project_id);
              const ver = await this.loadTaskVersion(
                q,
                actor.tenantId,
                request.taskId,
                request.expectedRevision,
              );
              return { earlier: null, task: ver };
            }, "read");
            if (pre.earlier || !pre.task || !pre.task.watch_source_ids.length)
              return null;
            if (!pre.task.project_id)
              throw new PlatformStorageError("invalid", "事项没有有效项目。");
            return {
              projectId: pre.task.project_id,
              ...(await this.resolveWatchSourceVersions(
                access,
                actor,
                pre.task.project_id,
                pre.task.watch_source_ids,
                readWatchSource,
              )),
            };
          })()
        : null;
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const scope = (
        await q.all<{ project_id: string; assignee_id: string | null }>(
          "SELECT project_id,assignee_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, request.taskId],
        )
      )[0];
      if (!scope) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertMember(q, actor, scope.project_id);
      const current = (
        await q.all<{
          project_id: string;
          assignee_id: string | null;
          execution: string;
          revision: number | string;
          created_by_actant_id: string;
        }>(
          `SELECT project_id,assignee_id,execution,revision,created_by_actant_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, request.taskId],
        )
      )[0];
      if (!current) throw new PlatformStorageError("not_found", "事项不存在。");
      if (current.project_id !== scope.project_id)
        throw new PlatformStorageError("conflict", "事项所属项目已变化。");
      if (current.assignee_id !== actor.actantId)
        throw new PlatformStorageError(
          "forbidden",
          "只有当前负责人可以回应这件事项。",
        );
      if (
        safeInteger(current.revision, "事项修订") !== request.expectedRevision
      )
        throw new PlatformStorageError(
          "conflict",
          "事项已变化，请查看当前版本后操作。",
        );
      if (["completed", "cancelled"].includes(current.execution))
        throw new PlatformStorageError("conflict", "该事项已结束。");
      const previous = await this.loadTaskVersion(
        q,
        actor.tenantId,
        request.taskId,
        request.expectedRevision,
      );
      if (!previous) throw new Error("事项当前版本缺失，拒绝回应。");
      const nextRevision = request.expectedRevision + 1;
      if (mode === "decline_redirect") {
        const agent = await this.capabilities.resolveProjectAgent({
          tenantId: actor.tenantId,
        });
        if (!agent)
          throw new PlatformStorageError(
            "forbidden",
            "当前工作空间尚未连接智能体，无法改道回推。",
          );
        const agentMember = await q.all(
          "SELECT 1 AS allowed FROM project_members WHERE tenant_id=? AND project_id=? AND principal_id=?",
          [actor.tenantId, current.project_id, agent.principalId],
        );
        if (!agentMember.length)
          throw new PlatformStorageError(
            "forbidden",
            "智能体不在当前事项所属项目中。",
          );
        if (request.wakeupSessionId) {
          if (previous.run_requested > 0) {
            await this.assertPriorTaskRunSettledInTransaction(
              q,
              actor.tenantId,
              request.taskId,
              previous.run_requested,
              priorRuntime,
            );
          }
          if (previous.watch_source_ids.length) {
            const liveSources = await this.taskWatchSources(
              q,
              actor,
              current.project_id,
              previous.watch_source_ids,
              true,
            );
            if (
              !watchBaseline ||
              watchBaseline.projectId !== current.project_id ||
              JSON.stringify(liveSources) !==
                JSON.stringify(watchBaseline.sources)
            )
              throw new PlatformStorageError(
                "conflict",
                "读取期间关注来源的身份、权限或目录版本已变化。",
              );
          }
          const isSelfCreated = current.created_by_actant_id === actor.actantId;
          const intent = (
            isSelfCreated
              ? [
                  `【人类转交智能体】人类将以下事项转交给智能体推进，并给出了补充要求：`,
                  `事项标题：${previous.title}`,
                  previous.description ? `原说明：${previous.description}` : "",
                  `转交说明：${body}`,
                  `请根据以上要求推进处理，并在事项动态中用 work-tasks.comment 同步进展或提问；完成后用 work-tasks.deliver 提交交付。请勿向主对话发送重复通知。`,
                ]
              : [
                  `【人类驳回并改道】人类未接受此前指派，并给出了新的方向要求：`,
                  `事项标题：${previous.title}`,
                  previous.description ? `原说明：${previous.description}` : "",
                  `改道指令：${body}`,
                  `请根据以上要求调整方案、修改或拆分事项并在事项动态中用 work-tasks.comment 同步进展或提问；完成后用 work-tasks.deliver 提交交付。请勿向主对话发送重复通知。`,
                ]
          )
            .filter(Boolean)
            .join("\n\n");
          await this.admitTaskRunInTransaction(q, actor, {
            taskId: request.taskId,
            projectId: current.project_id,
            expectedRevision: request.expectedRevision,
            previous,
            humanActantId: actor.actantId,
            sessionId: request.wakeupSessionId,
            intent,
            modelAlias: previous.model_id,
            reasoningEffort: previous.reasoning_effort,
            notBefore: now,
            intervalSeconds: previous.every_seconds,
            watchSourceSignature: JSON.stringify(
              watchBaseline?.versions ?? [],
            ),
            now,
            assigneeId: agent.actantId,
            snoozeUntil: null,
            expectedAssigneeId: actor.actantId,
          });
        } else {
          const changed = await q.change(
            "UPDATE tasks SET assignee_id=?,assignment='accepted',execution='planned',delivery='none',snooze_until=NULL,revision=revision+1,updated_at=? WHERE tenant_id=? AND task_id=? AND revision=? AND assignee_id=? AND execution NOT IN ('completed','cancelled')",
            [
              agent.actantId,
              now,
              actor.tenantId,
              request.taskId,
              request.expectedRevision,
              actor.actantId,
            ],
          );
          if (changed !== 1)
            throw new PlatformStorageError(
              "conflict",
              "事项已变化，请查看当前版本后操作。",
            );
          await this.insertTaskVersion(q, actor.tenantId, {
            ...previous,
            revision: nextRevision,
            assignee_id: agent.actantId,
            assignment: "accepted",
            execution: "planned",
            delivery: "none",
            snooze_until: null,
            author_principal_id: actor.principalId,
            author_actant_id: actor.actantId,
            created_at: now,
          });
        }
        await q.change(
          "INSERT INTO task_responses(tenant_id,response_id,task_id,task_revision,kind,body,author_principal_id,author_actant_id,created_at) VALUES(?,?,?,?,'decline_redirect',?,?,?,?)",
          [
            actor.tenantId,
            request.commandId,
            request.taskId,
            nextRevision,
            body,
            actor.principalId,
            actor.actantId,
            now,
          ],
        );
      } else {
        const changed = await q.change(
          "UPDATE tasks SET assignment='accepted',execution='completed',delivery='none',snooze_until=NULL,revision=revision+1,updated_at=? WHERE tenant_id=? AND task_id=? AND revision=? AND assignee_id=? AND execution NOT IN ('completed','cancelled')",
          [
            now,
            actor.tenantId,
            request.taskId,
            request.expectedRevision,
            actor.actantId,
          ],
        );
        if (changed !== 1)
          throw new PlatformStorageError(
            "conflict",
            "事项已变化，请查看当前版本后操作。",
          );
        await this.insertTaskVersion(q, actor.tenantId, {
          ...previous,
          revision: nextRevision,
          assignment: "accepted",
          execution: "completed",
          delivery: "none",
          snooze_until: null,
          author_principal_id: actor.principalId,
          author_actant_id: actor.actantId,
          created_at: now,
        });
        await q.change(
          "INSERT INTO task_responses(tenant_id,response_id,task_id,task_revision,kind,body,author_principal_id,author_actant_id,created_at) VALUES(?,?,?,?,'result',?,?,?,?)",
          [
            actor.tenantId,
            request.commandId,
            request.taskId,
            request.expectedRevision,
            body,
            actor.principalId,
            actor.actantId,
            now,
          ],
        );
        if (
          request.wakeupSessionId &&
          current.created_by_actant_id !== actor.actantId
        ) {
          const agent = await this.capabilities.resolveProjectAgent({
            tenantId: actor.tenantId,
          });
          const agentMember = agent
            ? await q.all(
                "SELECT 1 AS allowed FROM project_members WHERE tenant_id=? AND project_id=? AND principal_id=?",
                [actor.tenantId, current.project_id, agent.principalId],
              )
            : [];
          const activeDownstream = await q.all(
            "SELECT 1 AS waiting FROM tasks t JOIN task_version_refs r ON r.tenant_id=t.tenant_id AND r.task_id=t.task_id AND r.revision=t.revision JOIN task_versions v ON v.tenant_id=t.tenant_id AND v.task_id=t.task_id AND v.revision=t.revision WHERE t.tenant_id=? AND t.deleted_at IS NULL AND t.execution NOT IN ('completed','cancelled') AND r.ref_kind='dependency' AND r.ref_id=? AND v.run_requested>0 LIMIT 1",
            [actor.tenantId, request.taskId],
          );
          if (agentMember.length && !activeDownstream.length) {
            const wakeKey = fingerprint([
              actor.tenantId,
              "feedback-wakeup",
              request.taskId,
              nextRevision,
            ]).slice(0, 40);
            const wakeEventId = `task_run_${wakeKey}`;
            const wakeScheduleId = `task_${wakeKey}`;
            const intent = [
              `【事项协作回推】人类已完成你发起的协同事项并提交结果：`,
              `事项标题：${previous.title}`,
              `事项ID：${request.taskId}（当前修订 v${nextRevision}）`,
              `人类回传内容：${body}`,
              `请评估下一步：若需给人类补充说明、总结或开启后续任务，请优先使用 work-tasks.comment / work-tasks.create 在事项内推进；无需向主对话重复发送信息。`,
            ].join("\n\n");
            const wakeupAdmission = taskRunAdmissionSchema.parse({
              eventId: wakeEventId,
              tenantId: actor.tenantId,
              taskId: request.taskId,
              projectId: current.project_id,
              runNumber: nextRevision,
              taskRevision: nextRevision,
              principalId: actor.principalId,
              humanActantId: actor.actantId,
              sourceInputId: null,
              sessionId: request.wakeupSessionId,
              request: {
                id: wakeScheduleId,
                intent,
                model_alias: null,
                reasoning_effort: null,
                not_before: now,
                interval_seconds: null,
                dependency_thread_ids: [],
              },
              sourceSignature: "[]",
              watchSourceIds: [],
            });
            await q.change(
              "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'task',?,?,'task.feedback_wakeup',?,?) ON CONFLICT(tenant_id,event_id) DO NOTHING",
              [
                actor.tenantId,
                wakeEventId,
                request.taskId,
                nextRevision,
                JSON.stringify(wakeupAdmission),
                now,
              ],
            );
          }
        }
      }
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "respond-task",
        request.taskId,
        now,
      );
      return request.taskId;
    });
  }

  /** Appends a non-terminal comment into the matter's own stream without
   * polluting main chat, and optionally wakes the assigned Agent to continue. */
  async commentTask(
    access: PlatformActor,
    request: {
      commandId: string;
      taskId: string;
      body: string;
      wakeupSessionId?: string;
      now?: string;
    },
    priorRuntime?: PriorRuntimeObservation,
    readWatchSource?: TaskWatchSourceReader,
  ): Promise<string> {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "资源提供方不能评论事项。");
    requireId(request.commandId, "操作标识");
    requireId(request.taskId, "事项标识");
    if (request.wakeupSessionId !== undefined)
      requireId(request.wakeupSessionId, "执行会话标识");
    if (
      typeof request.body !== "string" ||
      !request.body.trim() ||
      request.body.trim().length > 30_000
    )
      throw new PlatformStorageError("invalid", "事项留言内容无效。");
    const body = request.body.trim();
    const kind: TaskResponseKind = "comment";
    const hash = fingerprint({
      actor,
      commandId: request.commandId,
      taskId: request.taskId,
      body,
      kind,
      ...(request.wakeupSessionId
        ? { wakeupSessionId: request.wakeupSessionId }
        : {}),
    });
    const now = request.now ?? new Date().toISOString();
    const watchBaseline =
      actor.kind === "human" && request.wakeupSessionId
        ? await (async () => {
            const pre = await this.transaction(async (q) => {
              const earlier = await this.replay(
                q,
                actor,
                request.commandId,
                hash,
              );
              if (earlier) return { earlier, task: null };
              const head = (
                await q.all<{
                  project_id: string;
                  assignee_id: string | null;
                  execution: string;
                  revision: number | string;
                }>(
                  "SELECT project_id,assignee_id,execution,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
                  [actor.tenantId, request.taskId],
                )
              )[0];
              if (!head)
                throw new PlatformStorageError("not_found", "事项不存在。");
              await this.assertMember(q, actor, head.project_id);
              if (head.assignee_id === null || ["completed", "cancelled"].includes(head.execution))
                return { earlier: null, task: null };
              const assignee = await this.capabilities.resolveActant({
                tenantId: actor.tenantId,
                actantId: head.assignee_id,
              });
              if (!assignee || assignee.kind !== "agent")
                return { earlier: null, task: null };
              const ver = await this.loadTaskVersion(
                q,
                actor.tenantId,
                request.taskId,
                safeInteger(head.revision, "事项修订"),
              );
              return { earlier: null, task: ver };
            }, "read");
            if (pre.earlier || !pre.task || !pre.task.watch_source_ids.length)
              return null;
            if (!pre.task.project_id)
              throw new PlatformStorageError("invalid", "事项没有有效项目。");
            return {
              projectId: pre.task.project_id,
              ...(await this.resolveWatchSourceVersions(
                access,
                actor,
                pre.task.project_id,
                pre.task.watch_source_ids,
                readWatchSource,
              )),
            };
          })()
        : null;
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const task = (
        await q.all<{
          project_id: string;
          assignee_id: string | null;
          created_by_actant_id: string | null;
          execution: string;
          revision: number | string;
        }>(
          `SELECT project_id,assignee_id,created_by_actant_id,execution,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, request.taskId],
        )
      )[0];
      if (!task) throw new PlatformStorageError("not_found", "事项不存在。");
      const grantComment = this.collaboratorOf(actor);
      if (grantComment) {
        await this.assertCollaboratorTaskWrite(
          q,
          actor,
          grantComment,
          task.project_id,
          "comment",
          task.assignee_id,
          true,
          task.created_by_actant_id,
        );
      } else {
        await this.assertMember(q, actor, task.project_id);
      }
      const taskRevision = safeInteger(task.revision, "事项修订");
      let responseRevision = taskRevision;
      let admittedWakeup = false;

      if (
        actor.kind === "human" &&
        request.wakeupSessionId &&
        task.assignee_id !== null &&
        !["completed", "cancelled"].includes(task.execution)
      ) {
        const assignee = await this.capabilities.resolveActant({
          tenantId: actor.tenantId,
          actantId: task.assignee_id,
        });
        if (assignee?.kind === "agent") {
          const previous = await this.loadTaskVersion(
            q,
            actor.tenantId,
            request.taskId,
            taskRevision,
          );
          if (!previous) throw new Error("事项当前版本缺失，拒绝留言。");
          if (previous.run_requested > 0) {
            await this.assertPriorTaskRunSettledInTransaction(
              q,
              actor.tenantId,
              request.taskId,
              previous.run_requested,
              priorRuntime,
            );
          }
          if (previous.watch_source_ids.length) {
            const liveSources = await this.taskWatchSources(
              q,
              actor,
              task.project_id,
              previous.watch_source_ids,
              true,
            );
            if (
              !watchBaseline ||
              watchBaseline.projectId !== task.project_id ||
              JSON.stringify(liveSources) !==
                JSON.stringify(watchBaseline.sources)
            )
              throw new PlatformStorageError(
                "conflict",
                "读取期间关注来源的身份、权限或目录版本已变化。",
              );
          }
          const intent = [
            `【人类在事项动态中回复】人类针对以下事项发来了新消息：`,
            `事项标题：${previous.title}`,
            previous.description ? `事项说明：${previous.description}` : "",
            `最新消息：${body}`,
            `请结合事项动态上下文响应人类的消息：如需继续推进或回复，请用 work-tasks.comment 回复；如已完成交付，请用 work-tasks.deliver 提交交付；如果人类明确表示取消或不再需要该事项，请在动态中确认回复或按需更新事项状态。请勿向主对话发送重复通知。`,
          ]
            .filter(Boolean)
            .join("\n\n");
          await this.admitTaskRunInTransaction(q, actor, {
            taskId: request.taskId,
            projectId: task.project_id,
            expectedRevision: taskRevision,
            previous,
            humanActantId: actor.actantId,
            sessionId: request.wakeupSessionId,
            intent,
            modelAlias: previous.model_id,
            reasoningEffort: previous.reasoning_effort,
            notBefore: now,
            intervalSeconds: previous.every_seconds,
            watchSourceSignature: JSON.stringify(
              watchBaseline?.versions ?? [],
            ),
            now,
            snoozeUntil: null,
          });
          responseRevision = taskRevision + 1;
          admittedWakeup = true;
        }
      }

      await q.change(
        "INSERT INTO task_responses(tenant_id,response_id,task_id,task_revision,kind,body,author_principal_id,author_actant_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
        [
          actor.tenantId,
          request.commandId,
          request.taskId,
          responseRevision,
          kind,
          body,
          actor.principalId,
          actor.actantId,
          now,
        ],
      );
      if (!admittedWakeup) {
        await q.change(
          "UPDATE tasks SET updated_at=? WHERE tenant_id=? AND task_id=?",
          [now, actor.tenantId, request.taskId],
        );
      }
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "comment-task",
        request.commandId,
        now,
      );
      return request.commandId;
    });
  }

  /** Marks an Agent (or delegated) task as delivered & awaiting Human review,
   * recording an update in the matter stream without polluting main chat. */
  async deliverTask(
    access: PlatformActor,
    request: {
      commandId: string;
      taskId: string;
      expectedRevision: number;
      summary: string;
      resultIds?: string[];
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "资源提供方不能交付事项。");
    requireId(request.commandId, "操作标识");
    requireId(request.taskId, "事项标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1 ||
      typeof request.summary !== "string" ||
      !request.summary.trim() ||
      request.summary.trim().length > 30_000
    )
      throw new PlatformStorageError("invalid", "事项交付说明无效。");
    const summary = request.summary.trim();
    const hash = fingerprint({
      actor,
      commandId: request.commandId,
      taskId: request.taskId,
      expectedRevision: request.expectedRevision,
      summary,
      resultIds: request.resultIds,
    });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const scope = (
        await q.all<{ project_id: string; assignee_id: string | null }>(
          "SELECT project_id,assignee_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, request.taskId],
        )
      )[0];
      if (!scope) throw new PlatformStorageError("not_found", "事项不存在。");
      const grantDeliver = this.collaboratorOf(actor);
      if (grantDeliver) {
        await this.assertCollaboratorTaskWrite(
          q,
          actor,
          grantDeliver,
          scope.project_id,
          "deliver",
          scope.assignee_id,
          true,
        );
      } else {
        await this.assertMember(q, actor, scope.project_id);
      }
      const current = (
        await q.all<{
          project_id: string;
          assignee_id: string | null;
          execution: string;
          revision: number | string;
        }>(
          `SELECT project_id,assignee_id,execution,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, request.taskId],
        )
      )[0];
      if (!current) throw new PlatformStorageError("not_found", "事项不存在。");
      if (current.project_id !== scope.project_id)
        throw new PlatformStorageError("conflict", "事项所属项目已变化。");
      if (current.assignee_id !== actor.actantId)
        throw new PlatformStorageError(
          "forbidden",
          "只有当前负责人可以提交该事项交付。",
        );
      if (
        safeInteger(current.revision, "事项修订") !== request.expectedRevision
      )
        throw new PlatformStorageError(
          "conflict",
          "事项已变化，请查看当前版本后操作。",
        );
      if (["completed", "cancelled"].includes(current.execution))
        throw new PlatformStorageError("conflict", "该事项已结束。");
      const previous = await this.loadTaskVersion(
        q,
        actor.tenantId,
        request.taskId,
        request.expectedRevision,
      );
      if (!previous) throw new Error("事项当前版本缺失，拒绝交付。");
      const resultIds = request.resultIds ?? previous.result_ids;
      if (request.resultIds !== undefined) {
        await this.validateTaskReferences(
          q,
          actor.tenantId,
          current.project_id,
          request.taskId,
          {
            resultIds,
            dependsOnIds: previous.depends_on_ids,
            watchSourceIds: previous.watch_source_ids,
          },
        );
      }
      const nextRevision = request.expectedRevision + 1;
      const changed = await q.change(
        "UPDATE tasks SET assignment='accepted',execution='planned',delivery='ready',revision=revision+1,updated_at=? WHERE tenant_id=? AND task_id=? AND revision=? AND assignee_id=?",
        [
          now,
          actor.tenantId,
          request.taskId,
          request.expectedRevision,
          actor.actantId,
        ],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "事项已变化，请查看当前版本后操作。",
        );
      await this.insertTaskVersion(q, actor.tenantId, {
        ...previous,
        revision: nextRevision,
        assignment: "accepted",
        execution: "planned",
        delivery: "ready",
        result_ids: resultIds,
        author_principal_id: actor.principalId,
        author_actant_id: actor.actantId,
        created_at: now,
      });
      await q.change(
        "INSERT INTO task_responses(tenant_id,response_id,task_id,task_revision,kind,body,author_principal_id,author_actant_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
        [
          actor.tenantId,
          request.commandId,
          request.taskId,
          nextRevision,
          actor.kind === "agent" || grantDeliver?.kind === "agent"
            ? "agent_update"
            : "result",
          summary,
          actor.principalId,
          actor.actantId,
          now,
        ],
      );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "deliver-task",
        request.taskId,
        now,
      );
      return request.taskId;
    });
  }

  /** Human review of a delegated/delivered task: accept completes it;
   * request_changes records critique and optionally schedules Agent rework. */
  async reviewTask(
    access: PlatformActor,
    request: {
      commandId: string;
      taskId: string;
      expectedRevision: number;
      action: "accept" | "request_changes";
      body?: string;
      wakeupSessionId?: string;
      now?: string;
    },
    priorRuntime?: PriorRuntimeObservation,
    readWatchSource?: TaskWatchSourceReader,
  ): Promise<string> {
    const actor = await this.authorize(access);
    const decisionHumanActantId =
      await this.resolveForegroundHumanDecisionActant(actor);
    requireId(request.commandId, "操作标识");
    requireId(request.taskId, "事项标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1 ||
      !["accept", "request_changes"].includes(request.action)
    )
      throw new PlatformStorageError("invalid", "事项验收参数无效。");
    if (request.wakeupSessionId !== undefined)
      requireId(request.wakeupSessionId, "执行会话标识");
    const body = typeof request.body === "string" ? request.body.trim() : "";
    if (
      (request.action === "request_changes" && !body) ||
      body.length > 30_000
    )
      throw new PlatformStorageError("invalid", "请填写具体修改意见。");
    const hash = fingerprint({
      actor,
      commandId: request.commandId,
      taskId: request.taskId,
      expectedRevision: request.expectedRevision,
      action: request.action,
      body,
      wakeupSessionId: request.wakeupSessionId,
    });
    const now = request.now ?? new Date().toISOString();
    const watchBaseline =
      request.action === "request_changes" && request.wakeupSessionId
        ? await (async () => {
            const pre = await this.transaction(async (q) => {
              const earlier = await this.replay(
                q,
                actor,
                request.commandId,
                hash,
              );
              if (earlier) return { earlier, task: null };
              const head = (
                await q.all<{ project_id: string }>(
                  "SELECT project_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
                  [actor.tenantId, request.taskId],
                )
              )[0];
              if (!head)
                throw new PlatformStorageError("not_found", "事项不存在。");
              await this.assertProjectReader(q, actor, head.project_id);
              const ver = await this.loadTaskVersion(
                q,
                actor.tenantId,
                request.taskId,
                request.expectedRevision,
              );
              return { earlier: null, task: ver };
            }, "read");
            if (pre.earlier || !pre.task || !pre.task.watch_source_ids.length)
              return null;
            if (!pre.task.project_id)
              throw new PlatformStorageError("invalid", "事项没有有效项目。");
            return {
              projectId: pre.task.project_id,
              ...(await this.resolveWatchSourceVersions(
                access,
                actor,
                pre.task.project_id,
                pre.task.watch_source_ids,
                readWatchSource,
              )),
            };
          })()
        : null;
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const scope = (
        await q.all<{ project_id: string }>(
          "SELECT project_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, request.taskId],
        )
      )[0];
      if (!scope) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertMember(q, actor, scope.project_id);
      const current = (
        await q.all<{
          project_id: string;
          assignee_id: string | null;
          execution: string;
          revision: number | string;
        }>(
          `SELECT project_id,assignee_id,execution,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, request.taskId],
        )
      )[0];
      if (!current) throw new PlatformStorageError("not_found", "事项不存在。");
      if (current.project_id !== scope.project_id)
        throw new PlatformStorageError("conflict", "事项所属项目已变化。");
      if (current.assignee_id === null)
        throw new PlatformStorageError("conflict", "未指派的事项无需验收。");
      if (current.assignee_id === decisionHumanActantId)
        throw new PlatformStorageError(
          "forbidden",
          "自己负责的事项无需验收，可直接标记完成。",
        );
      if (actor.kind === "agent" && request.action === "accept") {
        const assignee = await this.capabilities.resolveActant({
          tenantId: actor.tenantId,
          actantId: current.assignee_id,
        });
        if (!assignee || assignee.kind !== "agent")
          throw new PlatformStorageError(
            "forbidden",
            "前台对话中的智能体只能验收智能体负责的事项。",
          );
      }
      if (
        safeInteger(current.revision, "事项修订") !== request.expectedRevision
      )
        throw new PlatformStorageError(
          "conflict",
          "事项已变化，请查看当前版本后操作。",
        );
      if (["completed", "cancelled"].includes(current.execution))
        throw new PlatformStorageError("conflict", "该事项已结束。");
      const previous = await this.loadTaskVersion(
        q,
        actor.tenantId,
        request.taskId,
        request.expectedRevision,
      );
      if (!previous) throw new Error("事项当前版本缺失，拒绝验收。");
      const nextRevision = request.expectedRevision + 1;
      if (request.action === "accept") {
        const changed = await q.change(
          "UPDATE tasks SET assignment='accepted',execution='completed',delivery='accepted',snooze_until=NULL,revision=revision+1,updated_at=? WHERE tenant_id=? AND task_id=? AND revision=?",
          [now, actor.tenantId, request.taskId, request.expectedRevision],
        );
        if (changed !== 1)
          throw new PlatformStorageError(
            "conflict",
            "事项已变化，请查看当前版本后操作。",
          );
        await this.insertTaskVersion(q, actor.tenantId, {
          ...previous,
          revision: nextRevision,
          assignment: "accepted",
          execution: "completed",
          delivery: "accepted",
          snooze_until: null,
          author_principal_id: actor.principalId,
          author_actant_id: actor.actantId,
          created_at: now,
        });
        if (body) {
          await q.change(
            "INSERT INTO task_responses(tenant_id,response_id,task_id,task_revision,kind,body,author_principal_id,author_actant_id,created_at) VALUES(?,?,?,?,'review_accept',?,?,?,?)",
            [
              actor.tenantId,
              request.commandId,
              request.taskId,
              nextRevision,
              body,
              actor.principalId,
              actor.actantId,
              now,
            ],
          );
        }
      } else {
        const assignee = await this.capabilities.resolveActant({
          tenantId: actor.tenantId,
          actantId: current.assignee_id,
        });
        if (!assignee || assignee.kind !== "agent")
          throw new PlatformStorageError(
            "forbidden",
            "只能向智能体负责的事项发起打回重做。",
          );
        if (request.wakeupSessionId) {
          if (previous.run_requested > 0) {
            await this.assertPriorTaskRunSettledInTransaction(
              q,
              actor.tenantId,
              request.taskId,
              previous.run_requested,
              priorRuntime,
            );
          }
          if (previous.watch_source_ids.length) {
            const liveSources = await this.taskWatchSources(
              q,
              actor,
              current.project_id,
              previous.watch_source_ids,
              true,
            );
            if (
              !watchBaseline ||
              watchBaseline.projectId !== current.project_id ||
              JSON.stringify(liveSources) !==
                JSON.stringify(watchBaseline.sources)
            )
              throw new PlatformStorageError(
                "conflict",
                "读取期间关注来源的身份、权限或目录版本已变化。",
              );
          }
          const intent = [
            `【人类打回修改】人类审阅了你的交付并要求调整修改：`,
            `事项标题：${previous.title}`,
            previous.description ? `原要求：${previous.description}` : "",
            `修改意见：${body}`,
            `请按修改意见调整产出；完成后用 work-tasks.deliver 更新交付总结和结果产物（或用 work-tasks.comment 回复说明）。请勿向主对话发送重复通知。`,
          ]
            .filter(Boolean)
            .join("\n\n");
          await this.admitTaskRunInTransaction(q, actor, {
            taskId: request.taskId,
            projectId: current.project_id,
            expectedRevision: request.expectedRevision,
            previous,
            humanActantId: decisionHumanActantId,
            sessionId: request.wakeupSessionId,
            intent,
            modelAlias: previous.model_id,
            reasoningEffort: previous.reasoning_effort,
            notBefore: now,
            intervalSeconds: previous.every_seconds,
            watchSourceSignature: JSON.stringify(
              watchBaseline?.versions ?? [],
            ),
            now,
            snoozeUntil: null,
          });
        } else {
          const changed = await q.change(
            "UPDATE tasks SET assignment='accepted',execution='planned',delivery='none',snooze_until=NULL,revision=revision+1,updated_at=? WHERE tenant_id=? AND task_id=? AND revision=?",
            [now, actor.tenantId, request.taskId, request.expectedRevision],
          );
          if (changed !== 1)
            throw new PlatformStorageError(
              "conflict",
              "事项已变化，请查看当前版本后操作。",
            );
          await this.insertTaskVersion(q, actor.tenantId, {
            ...previous,
            revision: nextRevision,
            assignment: "accepted",
            execution: "planned",
            delivery: "none",
            snooze_until: null,
            author_principal_id: actor.principalId,
            author_actant_id: actor.actantId,
            created_at: now,
          });
        }
        await q.change(
          "INSERT INTO task_responses(tenant_id,response_id,task_id,task_revision,kind,body,author_principal_id,author_actant_id,created_at) VALUES(?,?,?,?,'review_reject',?,?,?,?)",
          [
            actor.tenantId,
            request.commandId,
            request.taskId,
            nextRevision,
            body,
            actor.principalId,
            actor.actantId,
            now,
          ],
        );
      }
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "review-task",
        request.taskId,
        now,
      );
      return request.taskId;
    });
  }

  /** Explicit Human completion/reopen keeps existing responses as history.
   * It does not create a response or claim an Agent run has finished.
   */
  async setTaskCompleted(
    access: PlatformActor,
    request: {
      commandId: string;
      taskId: string;
      expectedRevision: number;
      completed: boolean;
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    requireId(request.commandId, "操作标识");
    requireId(request.taskId, "事项标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1 ||
      typeof request.completed !== "boolean"
    )
      throw new PlatformStorageError("invalid", "事项完成状态无效。");
    const decisionHumanActantId =
      await this.resolveForegroundHumanDecisionActant(actor);
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const scope = (
        await q.all<{ project_id: string }>(
          "SELECT project_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, request.taskId],
        )
      )[0];
      if (!scope) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertMember(q, actor, scope.project_id);
      const current = (
        await q.all<{
          project_id: string;
          assignee_id: string | null;
          execution: string;
          revision: number | string;
        }>(
          `SELECT project_id,assignee_id,execution,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, request.taskId],
        )
      )[0];
      if (!current) throw new PlatformStorageError("not_found", "事项不存在。");
      if (current.project_id !== scope.project_id)
        throw new PlatformStorageError("conflict", "事项所属项目已变化。");
      if (current.assignee_id !== decisionHumanActantId)
        throw new PlatformStorageError(
          "forbidden",
          "只有当前负责人可以操作这件事项。",
        );
      if (
        safeInteger(current.revision, "事项修订") !== request.expectedRevision
      )
        throw new PlatformStorageError(
          "conflict",
          "事项已变化，请查看当前版本后操作。",
        );
      if (current.execution === "cancelled")
        throw new PlatformStorageError(
          "conflict",
          "该事项已取消，请先重新安排。",
        );
      if ((current.execution === "completed") === request.completed)
        throw new PlatformStorageError(
          "conflict",
          "事项状态已变化，请查看当前版本后操作。",
        );
      if (request.completed) {
        const dependent = await q.all(
          "SELECT 1 AS present FROM tasks t JOIN task_version_refs r ON r.tenant_id=t.tenant_id AND r.task_id=t.task_id AND r.revision=t.revision WHERE t.tenant_id=? AND t.deleted_at IS NULL AND t.execution NOT IN ('completed','cancelled') AND r.ref_kind='dependency' AND r.ref_id=? LIMIT 1",
          [actor.tenantId, request.taskId],
        );
        if (dependent.length)
          throw new PlatformStorageError(
            "invalid",
            "此事项关联后续工作，请提交结果并完成。",
          );
      }
      const previous = await this.loadTaskVersion(
        q,
        actor.tenantId,
        request.taskId,
        request.expectedRevision,
      );
      if (!previous) throw new Error("事项当前版本缺失，拒绝更改状态。");
      const nextExecution = request.completed ? "completed" : "planned";
      const nextAssignment = request.completed ? "accepted" : previous.assignment;
      const nextSnoozeUntil = request.completed ? null : previous.snooze_until;
      const changed = await q.change(
        "UPDATE tasks SET assignment=?,execution=?,snooze_until=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND task_id=? AND revision=? AND assignee_id=?",
        [
          nextAssignment,
          nextExecution,
          nextSnoozeUntil,
          now,
          actor.tenantId,
          request.taskId,
          request.expectedRevision,
          decisionHumanActantId,
        ],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "事项已变化，请查看当前版本后操作。",
        );
      await this.insertTaskVersion(q, actor.tenantId, {
        ...previous,
        revision: request.expectedRevision + 1,
        assignment: nextAssignment,
        execution: nextExecution,
        snooze_until: nextSnoozeUntil,
        author_principal_id: actor.principalId,
        author_actant_id: actor.actantId,
        created_at: now,
      });
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "set-task-completed",
        request.taskId,
        now,
      );
      return request.taskId;
    });
  }

  async listTaskResponses(
    access: PlatformActor,
    taskId: string,
    options: {
      limit?: number;
      after?: { createdAt: string; responseId: string };
      responseId?: string;
    } = {},
  ): Promise<TaskResponseRow[]> {
    const actor = await this.authorize(access);
    requireId(taskId, "事项标识");
    const limit = options.limit ?? 50;
    if (options.responseId !== undefined)
      requireId(options.responseId, "答复标识");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new PlatformStorageError("invalid", "分页大小无效。");
    return this.transaction(async (q) => {
      const task = (
        await q.all<{
          project_id: string;
          assignee_id: string | null;
          created_by_actant_id: string | null;
        }>(
          "SELECT project_id,assignee_id,created_by_actant_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
          [actor.tenantId, taskId],
        )
      )[0];
      if (!task) throw new PlatformStorageError("not_found", "事项不存在。");
      await this.assertTaskReader(q, actor, task);
      const values: Scalar[] = [actor.tenantId, taskId];
      let exact = "";
      if (options.responseId) {
        exact = " AND response_id=?";
        values.push(options.responseId);
      }
      let cursor = "";
      if (options.after) {
        if (
          typeof options.after.createdAt !== "string" ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(
            options.after.createdAt,
          ) ||
          options.after.createdAt.length > 64 ||
          Number.isNaN(Date.parse(options.after.createdAt))
        )
          throw new PlatformStorageError("invalid", "游标时间无效。");
        requireId(options.after.responseId, "游标标识");
        cursor = " AND (created_at>? OR (created_at=? AND response_id>?))";
        values.push(
          options.after.createdAt,
          options.after.createdAt,
          options.after.responseId,
        );
      }
      values.push(limit);
      const rows = await q.all<TaskResponseRow & Row>(
        `SELECT response_id,task_id,task_revision,kind,body,author_principal_id,author_actant_id,created_at FROM task_responses WHERE tenant_id=? AND task_id=?${exact}${cursor} ORDER BY created_at,response_id LIMIT ?`,
        values,
      );
      return rows.map((row) => ({
        ...row,
        task_revision: safeInteger(row.task_revision, "回应的事项修订"),
      }));
    }, "read");
  }

  async taskOrderRevision(
    access: PlatformActor,
    projectId?: string,
  ): Promise<number> {
    const actor = await this.authorize(access);
    if (projectId !== undefined) requireId(projectId, "项目标识");
    const grant = this.collaboratorOf(actor);
    return this.transaction(async (q) => {
      if (grant) {
        this.assertCollaboratorScope(grant, "tasks:read");
        await this.assertCollaboratorAgentExecutor(q, actor, grant);
        if (projectId !== undefined) {
          await this.assertCollaboratorTaskWrite(
            q,
            actor,
            grant,
            projectId,
            "create",
            undefined,
            false,
          ).catch(async () => {
            const proj = (
              await q.all<{
                kind: string;
                owner_principal_id: string | null;
                deleted_at: string | null;
              }>(
                "SELECT kind,owner_principal_id,deleted_at FROM projects WHERE tenant_id=? AND project_id=?",
                [actor.tenantId, projectId],
              )
            )[0];
            if (!proj || proj.deleted_at !== null)
              throw new PlatformStorageError("not_found", "项目不存在。");
            if (proj.kind === "project") {
              await this.assertCollaboratorProjectReader(q, actor, grant, projectId);
              return;
            }
            if (
              (proj.kind === "inbox" || proj.kind === "desk") &&
              proj.owner_principal_id === grant.ownerPrincipalId &&
              grant.unfiledTaskAccess !== "none"
            )
              return;
            throw new PlatformStorageError("forbidden", "协作者无权查看该事项顺序。");
          });
        }
      } else if (projectId !== undefined) {
        await this.assertProjectReader(q, actor, projectId);
      } else if (actor.kind === "agent") {
        if (!(await this.agentHasPersonalCrossProjectScope(q, actor)))
          throw new PlatformStorageError(
            "forbidden",
            "全局事项顺序只供当前用户读取。",
          );
        await this.assertProjectReader(q, actor, actor.scopeProjectId!);
      } else if (actor.kind !== "human") {
        throw new PlatformStorageError(
          "forbidden",
          "全局事项顺序只供当前用户读取。",
        );
      } else {
        const membership = await q.all(
          "SELECT 1 AS allowed FROM project_members m JOIN projects p ON p.tenant_id=m.tenant_id AND p.project_id=m.project_id WHERE m.tenant_id=? AND m.principal_id=? AND p.archived_at IS NULL AND p.deleted_at IS NULL LIMIT 1",
          [actor.tenantId, actor.principalId],
        );
        if (!membership.length)
          throw new PlatformStorageError("forbidden", "没有可访问的事项空间。");
      }
      const row = (
        await q.all<{ revision: number | string }>(
          "SELECT revision FROM task_order_heads WHERE tenant_id=?",
          [actor.tenantId],
        )
      )[0];
      if (!row) throw new PlatformStorageError("not_found", "事项顺序不存在。");
      return safeInteger(row.revision, "事项顺序修订");
    }, "read");
  }

  private async assertTaskOrderWriteScope(
    q: Query,
    actor: ResolvedActor,
    projectId?: string,
  ): Promise<"project" | "agent-global" | "human-global"> {
    if (projectId !== undefined) {
      await this.assertMember(q, actor, projectId);
      return "project";
    }
    if (actor.kind === "agent") {
      if (!(await this.agentHasPersonalCrossProjectScope(q, actor)))
        throw new PlatformStorageError(
          "forbidden",
          "Agent 只能调整原始输入所属项目的事项。",
        );
      await this.assertMember(q, actor, actor.scopeProjectId!, true);
      return "agent-global";
    }
    if (actor.kind !== "human")
      throw new PlatformStorageError(
        "forbidden",
        "Agent 只能调整原始输入所属项目的事项。",
      );
    return "human-global";
  }

  private async loadVisibleOrderSlots(
    q: Query,
    actor: ResolvedActor,
    mode: "project" | "agent-global" | "human-global",
    projectId?: string,
  ) {
    if (mode === "project") {
      return q.all<{ task_id: string; order_rank: number | string }>(
        "SELECT task_id,order_rank FROM tasks WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL ORDER BY order_rank,task_id",
        [actor.tenantId, projectId!],
      );
    }
    if (mode === "agent-global") {
      const audience = this.equalAudienceConditions("p").join(" AND ");
      return q.all<{ task_id: string; order_rank: number | string }>(
        `SELECT t.task_id,t.order_rank FROM tasks t JOIN project_members m ON m.tenant_id=t.tenant_id AND m.project_id=t.project_id JOIN projects p ON p.tenant_id=t.tenant_id AND p.project_id=t.project_id WHERE t.tenant_id=? AND m.principal_id=? AND t.deleted_at IS NULL AND p.archived_at IS NULL AND p.deleted_at IS NULL AND ${audience} ORDER BY t.order_rank,t.task_id`,
        [
          actor.tenantId,
          actor.principalId,
          actor.scopeProjectId!,
          actor.scopeProjectId!,
        ],
      );
    }
    return q.all<{ task_id: string; order_rank: number | string }>(
      "SELECT t.task_id,t.order_rank FROM tasks t JOIN project_members m ON m.tenant_id=t.tenant_id AND m.project_id=t.project_id JOIN projects p ON p.tenant_id=t.tenant_id AND p.project_id=t.project_id WHERE t.tenant_id=? AND m.principal_id=? AND t.deleted_at IS NULL AND p.archived_at IS NULL AND p.deleted_at IS NULL ORDER BY t.order_rank,t.task_id",
      [actor.tenantId, actor.principalId],
    );
  }

  /** Changes priority order only. It never starts or reschedules a task. */
  async reorderTask(
    access: PlatformActor,
    request: {
      commandId: string;
      /** Omit for cross-project task views (Human or personal-space Agent). */
      projectId?: string;
      taskId: string;
      beforeTaskId: string | null;
      expectedOrderRevision: number;
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    for (const value of [
      actor.tenantId,
      actor.principalId,
      request.commandId,
      request.taskId,
    ])
      requireId(value, "事项顺序标识");
    if (request.projectId !== undefined)
      requireId(request.projectId, "项目标识");
    if (request.beforeTaskId) requireId(request.beforeTaskId, "目标事项标识");
    if (request.beforeTaskId === request.taskId)
      throw new PlatformStorageError("invalid", "不能将事项移动到自身之前。");
    if (
      !Number.isSafeInteger(request.expectedOrderRevision) ||
      request.expectedOrderRevision < 0
    )
      throw new PlatformStorageError("invalid", "事项顺序修订号无效。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const mode = await this.assertTaskOrderWriteScope(
        q,
        actor,
        request.projectId,
      );
      const head = (
        await q.all<{ revision: number | string }>(
          `SELECT revision FROM task_order_heads WHERE tenant_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId],
        )
      )[0];
      if (!head || Number(head.revision) !== request.expectedOrderRevision)
        throw new PlatformStorageError(
          "conflict",
          "事项顺序已变化，请刷新后重试。",
        );
      const tasks = await this.loadVisibleOrderSlots(
        q,
        actor,
        mode,
        request.projectId,
      );
      const item = tasks.find((task) => task.task_id === request.taskId);
      if (
        !item ||
        (request.beforeTaskId &&
          !tasks.some((task) => task.task_id === request.beforeTaskId))
      )
        throw new PlatformStorageError(
          "not_found",
          request.projectId === undefined
            ? "事项不在当前可访问的列表中。"
            : "事项不在这个项目中。",
        );
      const ordered = tasks.filter((task) => task.task_id !== request.taskId);
      const index =
        request.beforeTaskId === null
          ? ordered.length
          : ordered.findIndex((task) => task.task_id === request.beforeTaskId);
      ordered.splice(index, 0, item);
      // Permute only visible slots. A project filter cannot move other
      // projects; the Human's global view cannot change inaccessible tasks.
      const slots = tasks.map((task) =>
        safeInteger(task.order_rank, "事项顺序"),
      );
      const rankUpdates: Array<{ taskId: string; rank: number }> = [];
      for (const [position, task] of ordered.entries()) {
        const rank = slots[position]!;
        if (safeInteger(task.order_rank, "事项顺序") !== rank)
          rankUpdates.push({ taskId: task.task_id, rank });
      }
      for (let i = 0; i < rankUpdates.length; i += 200) {
        const slice = rankUpdates.slice(i, i + 200);
        const whenClauses = slice
          .map(() => "WHEN ? THEN CAST(? AS BIGINT)")
          .join(" ");
        const inPlaceholders = slice.map(() => "?").join(",");
        const params: Scalar[] = [];
        for (const item of slice) params.push(item.taskId, item.rank);
        params.push(actor.tenantId);
        for (const item of slice) params.push(item.taskId);
        await q.change(
          `UPDATE tasks SET order_rank = CASE task_id ${whenClauses} ELSE order_rank END WHERE tenant_id=? AND task_id IN (${inPlaceholders})`,
          params,
        );
      }
      await q.change(
        "UPDATE task_order_heads SET revision=revision+1 WHERE tenant_id=? AND revision=?",
        [actor.tenantId, request.expectedOrderRevision],
      );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "reorder-task",
        request.taskId,
        now,
      );
      return request.taskId;
    });
  }

  /** Reorders exactly the selected visible slots; filtered-out tasks retain
   * both their rank and their relative position. Used by the existing list
   * and board drag operation, which sends the selected ordered IDs.
   */
  async reorderTaskSelection(
    access: PlatformActor,
    request: {
      commandId: string;
      projectId?: string;
      taskIds: string[];
      expectedOrderRevision: number;
      move?: {
        taskId: string;
        expectedRevision: number;
        execution: "planned" | "active" | "waiting" | "completed" | "cancelled";
      };
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    requireId(request.commandId, "事项顺序命令");
    if (request.projectId !== undefined)
      requireId(request.projectId, "项目标识");
    if (
      request.taskIds.length < 1 ||
      request.taskIds.length > 500 ||
      new Set(request.taskIds).size !== request.taskIds.length
    )
      throw new PlatformStorageError(
        "invalid",
        "事项顺序不能为空、重复或超过 500 项。",
      );
    for (const taskId of request.taskIds) requireId(taskId, "事项标识");
    if (
      !Number.isSafeInteger(request.expectedOrderRevision) ||
      request.expectedOrderRevision < 0
    )
      throw new PlatformStorageError("invalid", "事项顺序修订号无效。");
    if (
      request.move &&
      (!request.taskIds.includes(request.move.taskId) ||
        !Number.isSafeInteger(request.move.expectedRevision) ||
        request.move.expectedRevision < 1 ||
        !["planned", "active", "waiting", "completed", "cancelled"].includes(
          request.move.execution,
        ))
    )
      throw new PlatformStorageError("invalid", "移动的事项、版本或状态无效。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const mode = await this.assertTaskOrderWriteScope(
        q,
        actor,
        request.projectId,
      );
      const head = (
        await q.all<{ revision: number | string }>(
          `SELECT revision FROM task_order_heads WHERE tenant_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId],
        )
      )[0];
      if (!head || Number(head.revision) !== request.expectedOrderRevision)
        throw new PlatformStorageError(
          "conflict",
          "事项顺序已变化，请刷新后重试。",
        );
      const tasks = await this.loadVisibleOrderSlots(
        q,
        actor,
        mode,
        request.projectId,
      );
      const visible = new Map(tasks.map((task) => [task.task_id, task]));
      if (request.taskIds.some((taskId) => !visible.has(taskId)))
        throw new PlatformStorageError(
          "not_found",
          "排序包含当前不可访问的事项。",
        );
      // A board drag is one command: status and visible-slot order either both
      // commit or both roll back. It cannot be split into two independent
      // receipts without leaving the UI in a partially moved state.
      if (request.move) {
        const move = request.move;
        const current = (
          await q.all<TaskRow & Row>(
            `SELECT task_id,project_id,title,description,assignee_id,execution,due_date,revision FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
            [actor.tenantId, move.taskId],
          )
        )[0];
        if (!current || !visible.has(move.taskId))
          throw new PlatformStorageError(
            "not_found",
            "移动的事项不在当前可访问的列表中。",
          );
        await this.assertMember(q, actor, current.project_id);
        if (safeInteger(current.revision, "事项修订") !== move.expectedRevision)
          throw new PlatformStorageError(
            "conflict",
            "事项已变化，请查看最新版本。",
          );
        const previous = await this.loadTaskVersion(
          q,
          actor.tenantId,
          move.taskId,
          move.expectedRevision,
        );
        if (
          !previous ||
          previous.execution !== current.execution ||
          previous.assignee_id !== current.assignee_id
        )
          throw new Error("事项当前版本与索引不一致，拒绝覆盖。");
        if (move.execution !== previous.execution) {
          await this.assertTaskExecutionTransition(
            q,
            actor,
            previous,
            current.assignee_id,
            move.execution,
          );
          const assignment = current.assignee_id === null ? "proposed" : "accepted";
          const changed = await q.change(
            "UPDATE tasks SET assignment=?,execution=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND task_id=? AND revision=?",
            [
              assignment,
              move.execution,
              now,
              actor.tenantId,
              move.taskId,
              move.expectedRevision,
            ],
          );
          if (changed !== 1)
            throw new PlatformStorageError(
              "conflict",
              "事项已变化，请查看最新版本。",
            );
          await this.insertTaskVersion(q, actor.tenantId, {
            ...previous,
            revision: move.expectedRevision + 1,
            assignment,
            execution: move.execution,
            author_principal_id: actor.principalId,
            author_actant_id: actor.actantId,
            created_at: now,
          });
        }
      }
      const selected = new Set(request.taskIds);
      const slots = tasks.map((task) =>
        safeInteger(task.order_rank, "事项顺序"),
      );
      let nextSelected = 0;
      const reordered = tasks.map((task) =>
        selected.has(task.task_id)
          ? visible.get(request.taskIds[nextSelected++]!)!
          : task,
      );
      const rankUpdates: Array<{ taskId: string; rank: number }> = [];
      for (const [position, task] of reordered.entries()) {
        if (safeInteger(task.order_rank, "事项顺序") !== slots[position])
          rankUpdates.push({ taskId: task.task_id, rank: slots[position]! });
      }
      for (let i = 0; i < rankUpdates.length; i += 200) {
        const slice = rankUpdates.slice(i, i + 200);
        const whenClauses = slice
          .map(() => "WHEN ? THEN CAST(? AS BIGINT)")
          .join(" ");
        const inPlaceholders = slice.map(() => "?").join(",");
        const params: Scalar[] = [];
        for (const item of slice) params.push(item.taskId, item.rank);
        params.push(actor.tenantId);
        for (const item of slice) params.push(item.taskId);
        await q.change(
          `UPDATE tasks SET order_rank = CASE task_id ${whenClauses} ELSE order_rank END WHERE tenant_id=? AND task_id IN (${inPlaceholders})`,
          params,
        );
      }
      await q.change(
        "UPDATE task_order_heads SET revision=revision+1 WHERE tenant_id=? AND revision=?",
        [actor.tenantId, request.expectedOrderRevision],
      );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "reorder-task-selection",
        request.move?.taskId ?? request.taskIds[0]!,
        now,
      );
      return request.move?.taskId ?? request.taskIds[0]!;
    });
  }

  /** This Host only knows its configured embedded instances. Refuse a
   * deployment-ID change that would leave active originals without a route.
   */
  async assertEmbeddedInstanceCoverage(
    tenantId: string,
    expected: { objects: string; scriptStudio: string; reader: string },
  ) {
    requireId(tenantId, "租户标识");
    for (const value of Object.values(expected))
      requireId(value, "应用实例标识");
    return this.transaction(async (q) => {
      const unexpected = await q.all<{ app_id: string; instance_id: string }>(
        `SELECT app_id,instance_id FROM content_entries
         WHERE tenant_id=? AND deleted_at IS NULL AND (
           (app_id='morphz.objects' AND instance_id<>?) OR
           (app_id='morphz.script-studio' AND instance_id<>?) OR
           (app_id='morphz.reader' AND instance_id<>?)
         ) LIMIT 1`,
        [tenantId, expected.objects, expected.scriptStudio, expected.reader],
      );
      if (unexpected.length)
        throw new PlatformStorageError(
          "conflict",
          "目录中已有另一认知应用实例的原件；当前宿主没有该实例的路由，拒绝隐藏内容。",
        );
    }, "read");
  }

  /** Commit an executable UI package only after the trusted Host has published
   * and verified its immutable Store bytes. App professional data stays with
   * the App, and Platform keeps no executable body in a relational row.
   */
  async installUiPackage(
    access: PlatformActor,
    request: {
      commandId: string;
      header: UiPackageHeader;
      storeVersion: {
        storeId: string;
        artifactId: string;
        revision: number;
        sha256: string;
        byteLength: number;
      };
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError(
        "forbidden",
        "仅本人可以安装可执行界面包。",
      );
    requireId(request.commandId, "操作标识");
    const header = uiPackageHeaderSchema.parse(request.header);
    requireAppId(header.id);
    if (header.id.startsWith("morphz."))
      throw new PlatformStorageError("forbidden", "内置应用不可替换。");
    const version = request.storeVersion;
    requireId(version.storeId, "Store 标识");
    requireId(version.artifactId, "包字节标识");
    if (
      !Number.isSafeInteger(version.revision) ||
      version.revision !== 1 ||
      !/^[a-f0-9]{64}$/.test(version.sha256) ||
      !Number.isSafeInteger(version.byteLength) ||
      version.byteLength < 1 ||
      version.byteLength > 1_000_000
    )
      throw new PlatformStorageError("invalid", "安装包字节版本无效。");
    const manifestHeader = JSON.stringify(header);
    if (manifestHeader.length > 200_000)
      throw new PlatformStorageError("invalid", "安装包声明过大。");
    const hash = fingerprint({
      actor,
      commandId: request.commandId,
      header,
      storeVersion: version,
    });
    const result = `${header.id}@${header.version}`;
    const prior = await this.priorReceipt(actor, request.commandId, hash);
    if (prior) return prior;
    const installedAt = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const replay = await this.replay(q, actor, request.commandId, hash);
      if (replay) return replay;
      const installationId = `install_ui_${fingerprint([actor.tenantId, header.id]).slice(0, 32)}`;
      const installation = await ensureApplicationInstallation(q, {
        tenantId: actor.tenantId,
        appId: header.id,
        proposedInstallationId: installationId,
        installedAt,
      });
      if (installation.state !== "active")
        throw new PlatformStorageError(
          "conflict",
          "应用安装状态已变化，不能覆盖。",
        );
      const existing = await q.all(
        "SELECT 1 AS present FROM app_ui_packages WHERE tenant_id=? AND app_id=? AND package_version=? LIMIT 1",
        [actor.tenantId, header.id, header.version],
      );
      if (existing.length)
        throw new PlatformStorageError(
          "conflict",
          "此应用版本已安装；修改后请使用新版本号。",
        );
      await q.change(
        "INSERT INTO app_ui_packages(tenant_id,app_id,package_version,installed_by_principal_id,manifest_header,store_id,artifact_id,artifact_revision,sha256,byte_length,installed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        [
          actor.tenantId,
          header.id,
          header.version,
          actor.principalId,
          manifestHeader,
          version.storeId,
          version.artifactId,
          version.revision,
          version.sha256,
          version.byteLength,
          installedAt,
        ],
      );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "install-ui-package",
        result,
        installedAt,
      );
      return result;
    });
  }

  /** Uninstall a legacy UI-only package owned by the authenticated Human and
   * close its open legacy windows. Bundled morphz.* apps and cognitive apps
   * cannot be uninstalled via this endpoint. */
  async uninstallUiPackage(
    access: PlatformActor,
    request: {
      commandId: string;
      appId: string;
      version: string;
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError(
        "forbidden",
        "仅本人可以卸载第三方应用包。",
      );
    requireId(request.commandId, "操作标识");
    requireAppId(request.appId);
    if (!/^\d+\.\d+\.\d+$/.test(request.version))
      throw new PlatformStorageError("invalid", "应用版本无效。");
    if (request.appId.startsWith("morphz."))
      throw new PlatformStorageError(
        "forbidden",
        "内置应用不可通过此接口卸载。",
      );
    const hash = fingerprint({
      actor,
      operation: "uninstall-ui-package",
      commandId: request.commandId,
      appId: request.appId,
      version: request.version,
    });
    const result = `${request.appId}@${request.version}`;
    const prior = await this.priorReceipt(actor, request.commandId, hash);
    if (prior) return prior;
    const updatedAt = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const replay = await this.replay(q, actor, request.commandId, hash);
      if (replay) return replay;
      const existing = await q.all(
        "SELECT 1 AS present FROM app_ui_packages WHERE tenant_id=? AND app_id=? AND package_version=? AND installed_by_principal_id=? LIMIT 1",
        [actor.tenantId, request.appId, request.version, actor.principalId],
      );
      if (!existing.length)
        throw new PlatformStorageError(
          "not_found",
          "未找到已安装的该应用版本。",
        );
      const cognitive = await q.all(
        "SELECT 1 AS present FROM cognitive_app_versions WHERE tenant_id=? AND app_id=? AND version=? LIMIT 1",
        [actor.tenantId, request.appId, request.version],
      );
      if (cognitive.length)
        throw new PlatformStorageError(
          "conflict",
          "此应用属于认知应用，请通过认知应用卸载。",
        );
      await q.change(
        `UPDATE app_view_instances
            SET status='closed',revision=revision+1,updated_at=?
          WHERE tenant_id=? AND owner_principal_id=? AND status='open'
            AND app_id=? AND package_version=?
            AND NOT EXISTS (
              SELECT 1 FROM cognitive_app_view_bindings b
               WHERE b.tenant_id=app_view_instances.tenant_id AND b.view_id=app_view_instances.view_id
            )`,
        [
          updatedAt,
          actor.tenantId,
          actor.principalId,
          request.appId,
          request.version,
        ],
      );
      await q.change(
        "DELETE FROM app_ui_packages WHERE tenant_id=? AND app_id=? AND package_version=? AND installed_by_principal_id=?",
        [actor.tenantId, request.appId, request.version, actor.principalId],
      );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "uninstall-ui-package",
        result,
        updatedAt,
      );
      return result;
    });
  }

  /** Installation headers are scoped to the actual installer. A project tab
   * or a locally remembered window is never evidence of package authority.
   */
  async listUiPackages(access: PlatformActor): Promise<UiPackageVersion[]> {
    const actor = await this.authorize(access);
    return this.transaction(async (q) => {
      const rows = await q.all<{
        app_id: string;
        package_version: string;
        installed_by_principal_id: string;
        manifest_header: string;
        store_id: string;
        artifact_id: string;
        artifact_revision: number | string;
        sha256: string;
        byte_length: number | string;
        installed_at: string;
        cognitive_definition_hash: string | null;
      }>(
        `SELECT p.app_id,p.package_version,p.installed_by_principal_id,p.manifest_header,
                p.store_id,p.artifact_id,p.artifact_revision,p.sha256,p.byte_length,p.installed_at,
                cv.definition_hash AS cognitive_definition_hash
           FROM app_ui_packages p JOIN app_installations i
             ON i.tenant_id=p.tenant_id AND i.app_id=p.app_id
           LEFT JOIN cognitive_app_versions cv
             ON cv.tenant_id=p.tenant_id AND cv.app_id=p.app_id AND cv.version=p.package_version
          WHERE p.tenant_id=? AND p.installed_by_principal_id=? AND i.state='active'
          ORDER BY p.installed_at,p.app_id,p.package_version LIMIT 101`,
        [actor.tenantId, actor.principalId],
      );
      if (rows.length > 100)
        throw new PlatformStorageError(
          "invalid",
          "已安装的界面包超过单页容量，需要分页读取。",
        );
      return rows.map((row) => ({
        appId: row.app_id,
        version: row.package_version,
        installedByPrincipalId: row.installed_by_principal_id,
        header: uiPackageHeaderSchema.parse(JSON.parse(row.manifest_header)),
        storeId: row.store_id,
        artifactId: row.artifact_id,
        artifactRevision: safeInteger(row.artifact_revision, "界面包版本"),
        sha256: row.sha256,
        byteLength: safeInteger(row.byte_length, "界面包字节数"),
        installedAt: row.installed_at,
        ...(row.cognitive_definition_hash === null
          ? {}
          : { cognitive: { definitionHash: row.cognitive_definition_hash } }),
      }));
    }, "read");
  }

  async uiPackage(
    access: PlatformActor,
    appId: string,
    version: string,
  ): Promise<UiPackageVersion> {
    requireAppId(appId);
    if (!/^\d+\.\d+\.\d+$/.test(version))
      throw new PlatformStorageError("invalid", "应用版本无效。");
    const actor = await this.authorize(access);
    const rows = await this.transaction(
      (q) =>
        q.all<{
          app_id: string;
          package_version: string;
          installed_by_principal_id: string;
          manifest_header: string;
          store_id: string;
          artifact_id: string;
          artifact_revision: number | string;
          sha256: string;
          byte_length: number | string;
          installed_at: string;
          cognitive_definition_hash: string | null;
        }>(
          `SELECT p.app_id,p.package_version,p.installed_by_principal_id,p.manifest_header,
                  p.store_id,p.artifact_id,p.artifact_revision,p.sha256,p.byte_length,p.installed_at,
                  cv.definition_hash AS cognitive_definition_hash
             FROM app_ui_packages p JOIN app_installations i
               ON i.tenant_id=p.tenant_id AND i.app_id=p.app_id
             LEFT JOIN cognitive_app_versions cv
               ON cv.tenant_id=p.tenant_id AND cv.app_id=p.app_id AND cv.version=p.package_version
            WHERE p.tenant_id=? AND p.installed_by_principal_id=?
              AND p.app_id=? AND p.package_version=? AND i.state='active'`,
          [actor.tenantId, actor.principalId, appId, version],
        ),
      "read",
    );
    const row = rows[0];
    if (!row)
      throw new PlatformStorageError("not_found", "应用包不存在或无权读取。");
    return {
      appId: row.app_id,
      version: row.package_version,
      installedByPrincipalId: row.installed_by_principal_id,
      header: uiPackageHeaderSchema.parse(JSON.parse(row.manifest_header)),
      storeId: row.store_id,
      artifactId: row.artifact_id,
      artifactRevision: safeInteger(row.artifact_revision, "界面包版本"),
      sha256: row.sha256,
      byteLength: safeInteger(row.byte_length, "界面包字节数"),
      installedAt: row.installed_at,
      ...(row.cognitive_definition_hash === null
        ? {}
        : { cognitive: { definitionHash: row.cognitive_definition_hash } }),
    };
  }

  /** Startup safety gate for a Host without the configured package Store. */
  async hasUiPackages(tenantId: string): Promise<boolean> {
    requireId(tenantId, "租户标识");
    return this.transaction(
      async (q) =>
        (
          await q.all(
            "SELECT 1 AS present FROM app_ui_packages WHERE tenant_id=? LIMIT 1",
            [tenantId],
          )
        ).length > 0,
      "read",
    );
  }

  /** Provisioning of an authenticated application service, not its data storage. */
  async registerApplication(
    tenantId: string,
    request: {
      appId: string;
      installationId: string;
      instanceId: string;
      routeRef: string;
      routeKind: "service" | "node";
      nodeId?: string;
      now?: string;
    },
  ) {
    await this.registerApplications(tenantId, [request]);
  }

  /** Batched single-transaction provisioning of authenticated application services. */
  async registerApplications(
    tenantId: string,
    requests: ReadonlyArray<{
      appId: string;
      installationId: string;
      instanceId: string;
      routeRef: string;
      routeKind: "service" | "node";
      nodeId?: string;
      now?: string;
    }>,
  ) {
    requireId(tenantId, "租户标识");
    if (!requests.length) return;
    for (const request of requests) {
      requireAppId(request.appId);
      for (const [label, value] of [
        ["安装标识", request.installationId],
        ["实例标识", request.instanceId],
      ])
        requireId(value!, label!);
      if (!request.routeRef || request.routeRef.length > 1024)
        throw new PlatformStorageError("invalid", "应用路由无效。");
      if ((request.routeKind === "node") !== !!request.nodeId)
        throw new PlatformStorageError("invalid", "节点应用实例缺少节点标识。");
      if (request.nodeId) requireId(request.nodeId, "节点标识");
    }
    await this.transaction(async (q) => {
      for (const request of requests) {
        const now = request.now ?? new Date().toISOString();
        const installation = await ensureApplicationInstallation(q, {
          tenantId,
          appId: request.appId,
          proposedInstallationId: request.installationId,
          installedAt: now,
        });
        // Reserved builtins retain their exact Host provisioning identity. An
        // external application's UI and service reuse its first installation.
        if (
          installation.state !== "active" ||
          (request.appId.startsWith("morphz.") &&
            installation.installationId !== request.installationId)
        )
          throw new PlatformStorageError(
            "conflict",
            "应用安装记录与当前实例不一致。",
          );
        await q.change(
          "INSERT INTO app_instances(tenant_id,app_id,instance_id,route_kind,node_id,route_ref,revision,state,created_at) VALUES(?,?,?,?,?,?,1,'active',?) ON CONFLICT(tenant_id,instance_id) DO NOTHING",
          [
            tenantId,
            request.appId,
            request.instanceId,
            request.routeKind,
            request.nodeId ?? null,
            request.routeRef,
            now,
          ],
        );
        const instance = (
          await q.all<{
            app_id: string;
            route_kind: string;
            node_id: string | null;
            route_ref: string;
            state: string;
          }>(
            "SELECT app_id,route_kind,node_id,route_ref,state FROM app_instances WHERE tenant_id=? AND instance_id=?",
            [tenantId, request.instanceId],
          )
        )[0];
        if (
          instance?.app_id !== request.appId ||
          instance.route_kind !== request.routeKind ||
          instance.node_id !== (request.nodeId ?? null) ||
          instance.route_ref !== request.routeRef ||
          instance.state !== "active"
        )
          throw new PlatformStorageError(
            "conflict",
            "应用实例身份或路由与既有记录冲突。",
          );
      }
    });
  }

  /** Reconnects a stable application data authority without reusing its identity. */
  async updateApplicationRoute(
    tenantId: string,
    request: {
      commandId: string;
      appId: string;
      instanceId: string;
      expectedRevision: number;
      routeRef: string;
      routeKind: "service" | "node";
      nodeId?: string;
    },
  ): Promise<number> {
    requireId(tenantId, "租户标识");
    requireId(request.commandId, "操作标识");
    requireAppId(request.appId);
    requireId(request.instanceId, "实例标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1
    )
      throw new PlatformStorageError("invalid", "应用实例修订无效。");
    if (
      !request.routeRef ||
      request.routeRef.length > 1024 ||
      (request.routeKind === "node") !== !!request.nodeId
    )
      throw new PlatformStorageError("invalid", "应用路由无效。");
    if (request.nodeId) requireId(request.nodeId, "节点标识");
    const actor: ResolvedActor = {
      tenantId,
      principalId: "platform-provisioner",
      actantId: "platform-provisioner",
      kind: "provider",
      runtimeInputId: null,
    };
    const hash = fingerprint({ actor, request });
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return safeInteger(earlier, "应用实例路由修订");
      const changed = await q.change(
        "UPDATE app_instances SET route_ref=?,route_kind=?,node_id=?,revision=revision+1 WHERE tenant_id=? AND app_id=? AND instance_id=? AND revision=? AND state='active'",
        [
          request.routeRef,
          request.routeKind,
          request.nodeId ?? null,
          tenantId,
          request.appId,
          request.instanceId,
          request.expectedRevision,
        ],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "应用实例路由已变化或不可用。",
        );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "update-application-route",
        String(request.expectedRevision + 1),
        new Date().toISOString(),
      );
      return request.expectedRevision + 1;
    });
  }

  async recordContent(
    access: PlatformActor,
    app: { instanceId: string; proof: string },
    request: {
      commandId: string;
      appReceiptId: string;
      contentId: string;
      objectId: string;
      projectId: string;
      kind: string;
      title: string;
      observedVersionRef: string;
      authorKind?: "human" | "agent" | "imported";
      sourceTaskId?: string | null;
      previewExcerpt?: string | null;
      byteLength?: number;
      sourceAppId?: string | null;
      now?: string;
    },
  ): Promise<string> {
    return this.recordContentForActor(
      await this.authorize(access),
      true,
      app,
      request,
    );
  }

  /** Project only an already-committed App original. Membership was checked
   * by the App at its commit; revocation afterwards must not strand its
   * durable outbox. Reads still check current membership independently.
   */
  async recordCommittedContent(
    origin: CommittedAppOrigin,
    request: {
      objectId: string;
      projectId: string;
      kind: string;
      title: string;
      observedVersionRef: string;
      authorKind?: "human" | "agent" | "imported";
      sourceTaskId?: string | null;
      previewExcerpt?: string | null;
      byteLength?: number;
      sourceAppId?: string | null;
      now?: string;
    },
  ): Promise<string> {
    const actor = this.committedAppActor(origin);
    return this.recordContentForActor(
      actor,
      false,
      { instanceId: origin.instanceId, proof: origin.receiptId },
      {
        commandId: `catalog_${fingerprint([
          origin.tenantId,
          origin.instanceId,
          origin.receiptId,
        ]).slice(0, 40)}`,
        appReceiptId: origin.receiptId,
        contentId: `content_${fingerprint([
          origin.tenantId,
          origin.instanceId,
          request.objectId,
        ]).slice(0, 40)}`,
        ...request,
      },
    );
  }

  private committedAppActor(origin: CommittedAppOrigin): ResolvedActor {
    for (const value of [
      origin.tenantId,
      origin.principalId,
      origin.actantId,
      origin.instanceId,
      origin.receiptId,
    ])
      requireId(value, "应用提交回执标识");
    if (origin.runtimeInputId !== null)
      requireId(origin.runtimeInputId, "应用提交输入标识");
    if (origin.runtimeTaskRunEventId)
      requireId(origin.runtimeTaskRunEventId, "应用提交事项执行标识");
    return {
      tenantId: origin.tenantId,
      principalId: origin.principalId,
      actantId: origin.actantId,
      runtimeInputId: origin.runtimeInputId,
      ...(origin.runtimeTaskRunEventId
        ? { committedTaskRunEventId: origin.runtimeTaskRunEventId }
        : {}),
      kind: "provider",
    };
  }

  private appTaskRunEventId(actor: ResolvedActor) {
    return (
      actor.runtimeTaskRun?.eventId ?? actor.committedTaskRunEventId ?? null
    );
  }

  private async recordContentForActor(
    actor: ResolvedActor,
    requireCurrentMember: boolean,
    app: { instanceId: string; proof: string },
    request: {
      commandId: string;
      appReceiptId: string;
      contentId: string;
      objectId: string;
      projectId: string;
      kind: string;
      title: string;
      observedVersionRef: string;
      authorKind?: "human" | "agent" | "imported";
      sourceTaskId?: string | null;
      previewExcerpt?: string | null;
      byteLength?: number;
      sourceAppId?: string | null;
      now?: string;
    },
  ): Promise<string> {
    for (const value of [
      actor.tenantId,
      actor.principalId,
      app.instanceId,
      request.commandId,
      request.appReceiptId,
      request.contentId,
      request.objectId,
      request.projectId,
    ])
      requireId(value, "对象标识");
    requireTitle(request.title);
    if (request.sourceTaskId) requireId(request.sourceTaskId, "来源事项标识");
    if (
      request.authorKind !== undefined &&
      request.authorKind !== "human" &&
      request.authorKind !== "agent" &&
      request.authorKind !== "imported"
    )
      throw new PlatformStorageError("invalid", "内容作者类型无效。");
    const authorKind: "human" | "agent" | "imported" =
      request.authorKind ??
      (actor.kind === "agent" ||
      (actor.kind === "provider" &&
        (actor.runtimeInputId !== null ||
          Boolean(actor.committedTaskRunEventId)))
        ? "agent"
        : "human");
    const previewExcerpt = normalizePreviewExcerpt(request.previewExcerpt);
    const byteLength = normalizeByteLength(request.byteLength);
    if (
      !request.kind ||
      request.kind.length > 100 ||
      !request.observedVersionRef ||
      request.observedVersionRef.length > 200
    )
      throw new PlatformStorageError("invalid", "内容类型或版本无效。");
    const hash = fingerprint({
      origin: {
        tenantId: actor.tenantId,
        principalId: actor.principalId,
        actantId: actor.actantId,
        runtimeInputId: actor.runtimeInputId,
        ...(this.appTaskRunEventId(actor)
          ? { runtimeTaskRunEventId: this.appTaskRunEventId(actor) }
          : {}),
      },
      instanceId: app.instanceId,
      ...request,
      authorKind: undefined,
      sourceTaskId: undefined,
      previewExcerpt: undefined,
      byteLength: undefined,
      sourceAppId: undefined,
      now: undefined,
      preserveUpdatedAt: undefined,
    });
    if (request.sourceAppId) requireAppId(request.sourceAppId);
    const sourceAppId = request.sourceAppId ?? null;
    const now = request.now ?? new Date().toISOString();
    const prior = await this.priorReceipt(actor, request.commandId, hash);
    if (prior) return prior;
    await this.transaction(async (q) => {
      if (requireCurrentMember) {
        const grant = this.collaboratorOf(actor);
        if (grant) {
          await this.assertCollaboratorContentProjectAllowed(
            q,
            actor,
            grant,
            request.projectId,
            true,
          );
        } else {
          await this.assertMember(q, actor, request.projectId, false);
        }
      }
      await this.assertContentDestination(q, actor.tenantId, request.projectId);
      const instance = await q.all(
        "SELECT 1 AS active FROM app_instances WHERE tenant_id=? AND instance_id=? AND state='active'",
        [actor.tenantId, app.instanceId],
      );
      if (!instance.length)
        throw new PlatformStorageError("not_found", "应用实例不可用。");
    }, "read");
    if (
      !(await this.capabilities.verifyApplicationObject({
        tenantId: actor.tenantId,
        principalId: actor.principalId,
        actantId: actor.actantId,
        runtimeInputId: actor.runtimeInputId ?? null,
        runtimeTaskRunEventId: this.appTaskRunEventId(actor),
        instanceId: app.instanceId,
        objectId: request.objectId,
        versionRef: request.observedVersionRef,
        kind: request.kind,
        title: request.title,
        projectId: request.projectId,
        receiptId: request.appReceiptId,
        proof: app.proof,
      }))
    )
      throw new PlatformStorageError(
        "forbidden",
        "应用未确认此对象的提交回执。",
      );
    return this.transaction(async (q) => {
      if (this.backend.kind === "postgres")
        await q.all(
          "SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0)) AS locked",
          [`platform:${actor.tenantId}:${request.commandId}`],
        );
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      if (requireCurrentMember) {
        const grant = this.collaboratorOf(actor);
        if (grant) {
          await this.assertCollaboratorContentProjectAllowed(
            q,
            actor,
            grant,
            request.projectId,
            true,
          );
        } else {
          await this.assertMember(q, actor, request.projectId);
        }
      }
      await this.assertContentDestination(q, actor.tenantId, request.projectId);
      const instance = (
        await q.all<{ app_id: string }>(
          "SELECT app_id FROM app_instances WHERE tenant_id=? AND instance_id=? AND state='active'",
          [actor.tenantId, app.instanceId],
        )
      )[0];
      if (!instance)
        throw new PlatformStorageError("not_found", "应用实例不可用。");
      await q.change(
        "INSERT INTO content_entries(tenant_id,content_id,app_id,instance_id,app_object_id,project_id,kind,title,observed_version_ref,observed_at,availability,revision,created_at,updated_at,author_kind,source_task_id,preview_excerpt,byte_length,source_app_id) VALUES(?,?,?,?,?,?,?,?,?,?,'available',1,?,?,?,?,?,?,?)",
        [
          actor.tenantId,
          request.contentId,
          instance.app_id,
          app.instanceId,
          request.objectId,
          request.projectId,
          request.kind,
          request.title,
          request.observedVersionRef,
          now,
          now,
          now,
          authorKind,
          request.sourceTaskId ?? null,
          previewExcerpt,
          byteLength,
          sourceAppId,
        ],
      );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "record-content",
        request.contentId,
        now,
      );
      await q.change(
        "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'content',?,1,'content.recorded',?,?)",
        [
          actor.tenantId,
          request.commandId,
          request.contentId,
          JSON.stringify({
            instanceId: app.instanceId,
            objectId: request.objectId,
            projectId: request.projectId,
            observedVersionRef: request.observedVersionRef,
          }),
          now,
        ],
      );
      return request.contentId;
    });
  }

  /** Refresh only the catalog projection after the owning App has committed
   * an exact version. The App, not Platform, remains the version authority.
   * The catalog revision fences concurrent project moves and later updates.
   */
  async refreshContent(
    access: PlatformActor,
    app: { instanceId: string; proof: string },
    request: {
      commandId: string;
      appReceiptId: string;
      contentId: string;
      expectedCatalogRevision: number;
      title: string;
      observedVersionRef: string;
      previewExcerpt?: string | null;
      byteLength?: number;
      now?: string;
      preserveUpdatedAt?: boolean;
    },
  ): Promise<string> {
    return this.refreshContentForActor(
      await this.authorize(access),
      true,
      app,
      request,
    );
  }

  /** The only recovery input is an App outbox receipt. A project move may
   * advance the catalog revision while the App's previous version is still
   * observed; rebase that projection without rewriting the App original.
   */
  async refreshCommittedContent(
    origin: CommittedAppOrigin,
    request: {
      contentId?: string;
      objectId: string;
      previousVersionRef: string;
      title: string;
      observedVersionRef: string;
      previewExcerpt?: string | null;
      byteLength?: number;
      now?: string;
    },
  ): Promise<string> {
    const actor = this.committedAppActor(origin);
    requireId(request.objectId, "应用原件标识");
    if (!request.previousVersionRef || request.previousVersionRef.length > 200)
      throw new PlatformStorageError("invalid", "应用原件基准版本无效。");
    const contentId =
      request.contentId ??
      (await this.transaction(async (q) => {
        const row = (
          await q.all<{ content_id: string }>(
            "SELECT content_id FROM content_entries WHERE tenant_id=? AND instance_id=? AND app_object_id=? AND deleted_at IS NULL",
            [origin.tenantId, origin.instanceId, request.objectId],
          )
        )[0];
        if (!row)
          throw new PlatformStorageError(
            "not_found",
            "应用原件尚未登记到内容目录。",
          );
        return row.content_id;
      }, "read"));
    return this.refreshContentForActor(
      actor,
      false,
      { instanceId: origin.instanceId, proof: origin.receiptId },
      {
        commandId: `catalog_${fingerprint([
          origin.tenantId,
          origin.instanceId,
          origin.receiptId,
        ]).slice(0, 40)}`,
        appReceiptId: origin.receiptId,
        contentId,
        title: request.title,
        observedVersionRef: request.observedVersionRef,
        ...(request.previewExcerpt !== undefined
          ? { previewExcerpt: request.previewExcerpt }
          : {}),
        ...(request.byteLength !== undefined
          ? { byteLength: request.byteLength }
          : {}),
        now: request.now,
      },
      {
        objectId: request.objectId,
        previousVersionRef: request.previousVersionRef,
      },
    );
  }

  private async refreshContentForActor(
    actor: ResolvedActor,
    requireCurrentMember: boolean,
    app: { instanceId: string; proof: string },
    request: {
      commandId: string;
      appReceiptId: string;
      contentId: string;
      expectedCatalogRevision?: number;
      title: string;
      observedVersionRef: string;
      previewExcerpt?: string | null;
      byteLength?: number;
      now?: string;
      preserveUpdatedAt?: boolean;
    },
    committed?: { objectId: string; previousVersionRef: string },
  ): Promise<string> {
    for (const value of [
      actor.tenantId,
      actor.principalId,
      app.instanceId,
      request.commandId,
      request.appReceiptId,
      request.contentId,
    ])
      requireId(value, "对象标识");
    requireTitle(request.title);
    const hasExcerpt = request.previewExcerpt !== undefined;
    const previewExcerpt = hasExcerpt
      ? normalizePreviewExcerpt(request.previewExcerpt)
      : undefined;
    const hasByteLength = request.byteLength !== undefined;
    const byteLength = hasByteLength
      ? normalizeByteLength(request.byteLength)
      : undefined;
    if (
      (!committed &&
        (!Number.isSafeInteger(request.expectedCatalogRevision) ||
          request.expectedCatalogRevision! < 1)) ||
      !request.observedVersionRef ||
      request.observedVersionRef.length > 200
    )
      throw new PlatformStorageError("invalid", "目录修订或应用版本无效。");
    const hash = fingerprint({
      origin: {
        tenantId: actor.tenantId,
        principalId: actor.principalId,
        actantId: actor.actantId,
        runtimeInputId: actor.runtimeInputId,
        ...(this.appTaskRunEventId(actor)
          ? { runtimeTaskRunEventId: this.appTaskRunEventId(actor) }
          : {}),
      },
      instanceId: app.instanceId,
      ...request,
      expectedCatalogRevision: undefined,
      previewExcerpt: undefined,
      byteLength: undefined,
      now: undefined,
      preserveUpdatedAt: undefined,
    });
    const prior = await this.priorReceipt(actor, request.commandId, hash);
    if (prior) return prior;
    const source = await this.transaction(async (q) => {
      const row = (
        await q.all<{
          app_id: string;
          instance_id: string;
          app_object_id: string;
          project_id: string;
          kind: string;
          revision: number | string;
          observed_version_ref: string | null;
        }>(
          "SELECT c.app_id,c.instance_id,c.app_object_id,c.project_id,c.kind,c.revision,c.observed_version_ref FROM content_entries c JOIN app_instances i ON i.tenant_id=c.tenant_id AND i.instance_id=c.instance_id WHERE c.tenant_id=? AND c.content_id=? AND c.deleted_at IS NULL AND i.state='active'",
          [actor.tenantId, request.contentId],
        )
      )[0];
      if (
        !row ||
        row.instance_id !== app.instanceId ||
        (committed && row.app_object_id !== committed.objectId)
      )
        throw new PlatformStorageError("not_found", "内容或应用实例不可用。");
      if (requireCurrentMember) {
        const grant = this.collaboratorOf(actor);
        if (grant) {
          await this.assertCollaboratorContentAccess(
            q,
            actor,
            grant,
            request.contentId,
            row.project_id,
            "write",
          );
        } else {
          await this.assertMember(q, actor, row.project_id, false);
        }
      }
      if (
        committed
          ? row.observed_version_ref !== committed.previousVersionRef
          : Number(row.revision) !== request.expectedCatalogRevision
      )
        throw new PlatformStorageError("conflict", "目录已变化，请重新读取。");
      return row;
    }, "read");
    if (
      !(await this.capabilities.verifyApplicationObject({
        tenantId: actor.tenantId,
        principalId: actor.principalId,
        actantId: actor.actantId,
        runtimeInputId: actor.runtimeInputId ?? null,
        runtimeTaskRunEventId: this.appTaskRunEventId(actor),
        instanceId: app.instanceId,
        objectId: source.app_object_id,
        versionRef: request.observedVersionRef,
        kind: source.kind,
        title: request.title,
        projectId: source.project_id,
        receiptId: request.appReceiptId,
        proof: app.proof,
      }))
    )
      throw new PlatformStorageError(
        "forbidden",
        "应用未确认此版本的提交回执。",
      );
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      if (this.backend.kind === "postgres")
        await q.all(
          "SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0)) AS locked",
          [`platform:${actor.tenantId}:${request.commandId}`],
        );
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      if (requireCurrentMember) {
        const grant = this.collaboratorOf(actor);
        if (grant) {
          await this.assertCollaboratorContentAccess(
            q,
            actor,
            grant,
            request.contentId,
            source.project_id,
            "write",
          );
        } else {
          await this.assertMember(q, actor, source.project_id);
        }
      }
      const setClauses = [
        "title=?",
        "observed_version_ref=?",
        "observed_at=?",
        "availability='available'",
        "revision=revision+1",
        ...(request.preserveUpdatedAt ? [] : ["updated_at=?"]),
      ];
      const updateValues: Scalar[] = [
        request.title,
        request.observedVersionRef,
        now,
        ...(request.preserveUpdatedAt ? [] : [now]),
      ];
      if (hasExcerpt) {
        setClauses.push("preview_excerpt=?");
        updateValues.push(previewExcerpt ?? null);
      }
      if (hasByteLength) {
        setClauses.push("byte_length=?");
        updateValues.push(byteLength!);
      }
      updateValues.push(
        actor.tenantId,
        request.contentId,
        app.instanceId,
        source.app_object_id,
        source.project_id,
        Number(source.revision),
      );
      const changed = await q.change(
        `UPDATE content_entries SET ${setClauses.join(",")} WHERE tenant_id=? AND content_id=? AND instance_id=? AND app_object_id=? AND project_id=? AND revision=? AND deleted_at IS NULL AND EXISTS(SELECT 1 FROM app_instances i WHERE i.tenant_id=content_entries.tenant_id AND i.instance_id=content_entries.instance_id AND i.state='active')`,
        updateValues,
      );
      if (changed !== 1)
        throw new PlatformStorageError("conflict", "目录已变化，请重新读取。");
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "refresh-content",
        request.contentId,
        now,
      );
      await q.change(
        "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'content',?,?,'content.refreshed',?,?)",
        [
          actor.tenantId,
          request.commandId,
          request.contentId,
          Number(source.revision) + 1,
          JSON.stringify({
            instanceId: app.instanceId,
            objectId: source.app_object_id,
            projectId: source.project_id,
            observedVersionRef: request.observedVersionRef,
            appReceiptId: request.appReceiptId,
          }),
          now,
        ],
      );
      return request.contentId;
    });
  }

  async moveContent(
    access: PlatformActor,
    request: {
      commandId: string;
      contentId: string;
      targetProjectId: string;
      expectedRevision: number;
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    if (actor.kind === "agent" && (actor.runtimeTaskRun || !actor.runtimeInputId))
      throw new PlatformStorageError(
        "forbidden",
        "后台自主任务不能整理、重命名或移动用户资料。",
      );
    for (const value of [
      actor.tenantId,
      actor.principalId,
      request.commandId,
      request.contentId,
      request.targetProjectId,
    ])
      requireId(value, "对象标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1
    )
      throw new PlatformStorageError("invalid", "内容修订号无效。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const source = (
        await q.all<{
          project_id: string;
          app_object_id: string;
          revision: number | string;
          archived_at: string | null;
        }>(
          "SELECT project_id,app_object_id,revision,archived_at FROM content_entries WHERE tenant_id=? AND content_id=? AND deleted_at IS NULL",
          [actor.tenantId, request.contentId],
        )
      )[0];
      if (!source) throw new PlatformStorageError("not_found", "内容不存在。");
      await this.lockProjectAudiences(q, actor.tenantId, [
        source.project_id,
        request.targetProjectId,
      ]);
      await this.assertMember(q, actor, source.project_id);
      await this.assertMember(q, actor, request.targetProjectId, true, false);
      const destination = (
        await q.all<{ kind: string }>(
          "SELECT kind FROM projects WHERE tenant_id=? AND project_id=?",
          [actor.tenantId, request.targetProjectId],
        )
      )[0];
      if (!destination || !["project", "desk"].includes(destination.kind))
        throw new PlatformStorageError(
          "invalid",
          "内容只能归入项目或无项目。",
        );
      if (Number(source.revision) !== request.expectedRevision)
        throw new PlatformStorageError(
          "conflict",
          "内容已变化，请查看最新版本。",
        );
      if (source.archived_at !== null)
        throw new PlatformStorageError(
          "conflict",
          "已归档资料请先恢复后再移动。",
        );
      const sourceMembers = await q.all<{ principal_id: string }>(
        `SELECT principal_id FROM project_members WHERE tenant_id=? AND project_id=? ORDER BY principal_id${this.backend.kind === "postgres" ? " FOR SHARE" : ""}`,
        [actor.tenantId, source.project_id],
      );
      const targetMembers = await q.all<{ principal_id: string }>(
        `SELECT principal_id FROM project_members WHERE tenant_id=? AND project_id=? ORDER BY principal_id${this.backend.kind === "postgres" ? " FOR SHARE" : ""}`,
        [actor.tenantId, request.targetProjectId],
      );
      if (JSON.stringify(sourceMembers) !== JSON.stringify(targetMembers))
        throw new PlatformStorageError(
          "forbidden",
          "两个项目的访问成员不同，不能直接移动内容。",
        );
      await this.assertContentRelationsStayInProject(
        q,
        actor.tenantId,
        request.contentId,
        request.targetProjectId,
        source.app_object_id,
      );
      const changed = await q.change(
        "UPDATE content_entries SET project_id=?,revision=revision+1 WHERE tenant_id=? AND content_id=? AND revision=? AND archived_at IS NULL AND deleted_at IS NULL",
        [
          request.targetProjectId,
          actor.tenantId,
          request.contentId,
          request.expectedRevision,
        ],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "内容已变化，请查看最新版本。",
        );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "move-content",
        request.contentId,
        now,
      );
      await q.change(
        "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'content',?,?,'content.moved',?,?)",
        [
          actor.tenantId,
          request.commandId,
          request.contentId,
          request.expectedRevision + 1,
          JSON.stringify({ projectId: request.targetProjectId }),
          now,
        ],
      );
      return request.contentId;
    });
  }

  /** Create the destination and move exactly one catalog entry in one Platform
   * transaction. No App original or other content is copied or rewritten. */
  async createProjectForContent(
    access: PlatformActor,
    request: {
      commandId: string;
      projectId: string;
      title: string;
      contentId: string;
      expectedRevision: number;
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    if (actor.kind === "agent" && (actor.runtimeTaskRun || !actor.runtimeInputId))
      throw new PlatformStorageError(
        "forbidden",
        "后台自主任务不能整理、重命名或移动用户资料。",
      );
    for (const value of [
      actor.tenantId,
      actor.principalId,
      request.commandId,
      request.projectId,
      request.contentId,
    ])
      requireId(value, "对象标识");
    requireTitle(request.title);
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1
    )
      throw new PlatformStorageError("invalid", "内容修订号无效。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const source = (
        await q.all<{
          project_id: string;
          app_object_id: string;
          revision: number | string;
          archived_at: string | null;
        }>(
          "SELECT project_id,app_object_id,revision,archived_at FROM content_entries WHERE tenant_id=? AND content_id=? AND deleted_at IS NULL",
          [actor.tenantId, request.contentId],
        )
      )[0];
      if (!source) throw new PlatformStorageError("not_found", "内容不存在。");
      await this.lockProjectAudiences(q, actor.tenantId, [source.project_id]);
      await this.assertMember(q, actor, source.project_id);
      if (Number(source.revision) !== request.expectedRevision)
        throw new PlatformStorageError(
          "conflict",
          "内容已变化，请查看最新版本。",
        );
      if (source.archived_at !== null)
        throw new PlatformStorageError(
          "conflict",
          "已归档资料请先恢复后再移动。",
        );
      await this.assertContentRelationsStayInProject(
        q,
        actor.tenantId,
        request.contentId,
        request.projectId,
        source.app_object_id,
      );
      const members = await q.all<{ principal_id: string }>(
        `SELECT principal_id FROM project_members WHERE tenant_id=? AND project_id=? ORDER BY principal_id${this.backend.kind === "postgres" ? " FOR SHARE" : ""}`,
        [actor.tenantId, source.project_id],
      );
      if (!members.length)
        throw new PlatformStorageError("forbidden", "原项目没有有效成员。");
      await q.change(
        "INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,revision,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)",
        [
          actor.tenantId,
          request.projectId,
          "project",
          actor.principalId,
          request.title,
          now,
          now,
        ],
      );
      for (const member of members)
        await q.change(
          "INSERT INTO project_members(tenant_id,project_id,principal_id,joined_at) VALUES(?,?,?,?)",
          [actor.tenantId, request.projectId, member.principal_id, now],
        );
      await q.change(
        "INSERT INTO conversations(tenant_id,conversation_id,project_id,kind,title,revision,created_at,updated_at) VALUES(?,?,?,'default',?,1,?,?)",
        [
          actor.tenantId,
          request.projectId,
          request.projectId,
          "默认对话",
          now,
          now,
        ],
      );
      const changed = await q.change(
        "UPDATE content_entries SET project_id=?,revision=revision+1 WHERE tenant_id=? AND content_id=? AND revision=? AND archived_at IS NULL AND deleted_at IS NULL",
        [
          request.projectId,
          actor.tenantId,
          request.contentId,
          request.expectedRevision,
        ],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "内容已变化，请查看最新版本。",
        );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "create-project-for-content",
        request.projectId,
        now,
      );
      await q.change(
        "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'content',?,?,'content.moved',?,?)",
        [
          actor.tenantId,
          request.commandId,
          request.contentId,
          request.expectedRevision + 1,
          JSON.stringify({ projectId: request.projectId }),
          now,
        ],
      );
      return request.projectId;
    });
  }

  /** App-bound cognitive links (such as Writing/Script Studio) remain bound to
   * one project; Platform work_relations may span projects with dual-endpoint
   * project authorization. */
  private async assertContentRelationsStayInProject(
    q: Query,
    tenantId: string,
    contentId: string,
    targetProjectId: string,
    appObjectId?: string,
  ) {
    const linkIds = appObjectId && appObjectId !== contentId ? [contentId, appObjectId] : [contentId];
    const linkPh = linkIds.map(() => "?").join(",");
    const appLink = await q.all<{ link_id: string }>(
      `SELECT link_id FROM project_app_links WHERE tenant_id=? AND resource_id IN (${linkPh}) AND project_id<>? AND deleted_at IS NULL LIMIT 1`,
      [tenantId, ...linkIds, targetProjectId],
    );
    if (appLink.length)
      throw new PlatformStorageError(
        "conflict",
        "此内容已通过认知应用关联到当前项目，请先解除应用关联后再移动。",
      );
  }

  async content(
    access: PlatformActor,
    contentId: string,
    options: { includeDeleted?: boolean } = {},
  ): Promise<ContentRow> {
    const actor = await this.authorize(access);
    requireId(contentId, "内容标识");
    const deletedClause = options.includeDeleted
      ? "(c.deleted_at IS NULL OR c.availability='deleted')"
      : "c.deleted_at IS NULL";
    const grant = this.collaboratorOf(actor);
    if (actor.kind === "human") {
      const rows = await this.directRead<ContentRow & Row>(
        (tbl) =>
          `SELECT ${CONTENT_ROW_COLUMNS} FROM ${tbl("content_entries")} c JOIN ${tbl("app_instances")} i ON i.tenant_id=c.tenant_id AND i.instance_id=c.instance_id AND i.app_id=c.app_id JOIN ${tbl("project_members")} m ON m.tenant_id=c.tenant_id AND m.project_id=c.project_id JOIN ${tbl("projects")} p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id WHERE c.tenant_id=? AND c.content_id=? AND m.principal_id=? AND ${deletedClause} AND p.deleted_at IS NULL`,
        [actor.tenantId, contentId, actor.principalId],
      );
      if (!rows[0])
        throw new PlatformStorageError("not_found", "内容不存在或无权访问。");
      return normalizeContentRow(rows[0]);
    }
    return this.transaction(async (q) => {
      const row = (
        await q.all<ContentRow & Row>(
          `SELECT ${CONTENT_ROW_COLUMNS} FROM content_entries c JOIN app_instances i ON i.tenant_id=c.tenant_id AND i.instance_id=c.instance_id AND i.app_id=c.app_id JOIN project_members m ON m.tenant_id=c.tenant_id AND m.project_id=c.project_id JOIN projects p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id WHERE c.tenant_id=? AND c.content_id=? AND m.principal_id=? AND ${deletedClause} AND p.deleted_at IS NULL`,
          [actor.tenantId, contentId, grant ? grant.ownerPrincipalId : actor.principalId],
        )
      )[0];
      if (!row)
        throw new PlatformStorageError("not_found", "内容不存在或无权访问。");
      if (grant) {
        await this.assertCollaboratorContentAccess(
          q,
          actor,
          grant,
          row.content_id,
          row.project_id,
          "read",
        );
      } else {
        await this.assertProjectReader(q, actor, row.project_id);
      }
      return normalizeContentRow(row);
    }, "read");
  }

  /** Resolve an App-owned object without scanning the catalog. App object IDs
   * are unique only within an instance; omit instanceId only when the visible
   * result is unambiguous. Never reveal objects outside the caller's projects. */
  async contentByAppObject(
    access: PlatformActor,
    request: { appId: string; appObjectId: string; instanceId?: string },
  ): Promise<ContentRow> {
    const actor = await this.authorize(access);
    requireAppId(request.appId);
    requireId(request.appObjectId, "应用对象标识");
    if (request.instanceId !== undefined)
      requireId(request.instanceId, "应用实例标识");
    if (actor.kind === "human") {
      const values: Scalar[] = [
        actor.tenantId,
        request.appId,
        request.appObjectId,
        actor.principalId,
      ];
      let conditions = "";
      if (request.instanceId !== undefined) {
        conditions += " AND c.instance_id=?";
        values.push(request.instanceId);
      }
      const rows = await this.directRead<ContentRow & Row>(
        (tbl) =>
          `SELECT ${CONTENT_ROW_COLUMNS} FROM ${tbl("content_entries")} c JOIN ${tbl("app_instances")} i ON i.tenant_id=c.tenant_id AND i.instance_id=c.instance_id AND i.app_id=c.app_id JOIN ${tbl("project_members")} m ON m.tenant_id=c.tenant_id AND m.project_id=c.project_id JOIN ${tbl("projects")} p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id WHERE c.tenant_id=? AND c.app_id=? AND c.app_object_id=? AND m.principal_id=? AND c.deleted_at IS NULL AND p.deleted_at IS NULL` +
          conditions +
          " ORDER BY c.content_id LIMIT 2",
        values,
      );
      if (!rows.length)
        throw new PlatformStorageError("not_found", "内容不存在或无权访问。");
      if (rows.length > 1)
        throw new PlatformStorageError(
          "conflict",
          "多个应用实例有同名对象，请指定应用实例。",
        );
      return normalizeContentRow(rows[0]!);
    }
    return this.transaction(async (q) => {
      const grant = this.collaboratorOf(actor);
      if (grant) {
        this.assertCollaboratorScope(grant, "docs:read");
        await this.assertCollaboratorAgentExecutor(q, actor, grant);
      }
      const values: Scalar[] = [
        actor.tenantId,
        request.appId,
        request.appObjectId,
        grant ? grant.ownerPrincipalId : actor.principalId,
      ];
      let conditions = "";
      if (request.instanceId !== undefined) {
        conditions += " AND c.instance_id=?";
        values.push(request.instanceId);
      }
      if (grant) {
        const whereClause = this.collaboratorContentWhere(grant, "p", "c");
        if (!whereClause)
          throw new PlatformStorageError("not_found", "内容不存在或无权访问。");
        conditions += ` AND ${whereClause.sql}`;
        values.push(...whereClause.values);
      } else if (actor.scopeProjectId !== undefined) {
        conditions += " AND c.project_id=?";
        values.push(actor.scopeProjectId);
      }
      const rows = await q.all<ContentRow & Row>(
        `SELECT ${CONTENT_ROW_COLUMNS} FROM content_entries c JOIN app_instances i ON i.tenant_id=c.tenant_id AND i.instance_id=c.instance_id AND i.app_id=c.app_id JOIN project_members m ON m.tenant_id=c.tenant_id AND m.project_id=c.project_id JOIN projects p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id WHERE c.tenant_id=? AND c.app_id=? AND c.app_object_id=? AND m.principal_id=? AND c.deleted_at IS NULL AND p.deleted_at IS NULL` +
          conditions +
          " ORDER BY c.content_id LIMIT 2",
        values,
      );
      if (!rows.length)
        throw new PlatformStorageError("not_found", "内容不存在或无权访问。");
      if (rows.length > 1)
        throw new PlatformStorageError(
          "conflict",
          "多个应用实例有同名对象，请指定应用实例。",
        );
      const row = rows[0]!;
      if (grant) {
        await this.assertCollaboratorContentAccess(
          q,
          actor,
          grant,
          row.content_id,
          row.project_id,
          "read",
        );
      } else {
        await this.assertProjectReader(q, actor, row.project_id);
      }
      return normalizeContentRow(row);
    }, "read");
  }

  private async inspectArchiveProtection(
    q: Query,
    tenantId: string,
    contentId: string,
    appObjectId: string,
  ): Promise<{ appLinks: string[]; activeTasks: string[] }> {
    const appLinkRows = await q.all<{ title: string }>(
      "SELECT title FROM project_app_links WHERE tenant_id=? AND deleted_at IS NULL AND resource_id IN (?,?) LIMIT 5",
      [tenantId, contentId, appObjectId],
    );
    const activeRunTaskRows = await q.all<{ title: string }>(
      `SELECT DISTINCT t.title
       FROM task_run_watch_sources w
       JOIN task_run_links l ON l.tenant_id=w.tenant_id AND l.task_id=w.task_id AND l.run_number=w.run_number
       JOIN tasks t ON t.tenant_id=l.tenant_id AND t.task_id=l.task_id AND t.deleted_at IS NULL
       WHERE w.tenant_id=? AND w.source_object_id IN (?,?)
         AND NOT (
           l.bridge_source_stopped=1 AND l.bridge_stop_requested=0 AND l.bridge_control_pending IS NULL
           AND l.observed_thread_status IN ('completed','failed','cancelled')
           AND (l.observed_schedule_status IN ('completed','cancelled')
             OR (l.observed_schedule_status='dispatched' AND l.observed_schedule_interval_seconds IS NULL))
         )
       LIMIT 5`,
      [tenantId, contentId, appObjectId],
    );
    const activeRefTaskRows = await q.all<{ title: string }>(
      `SELECT DISTINCT t.title
       FROM task_version_refs r
       JOIN tasks t ON t.tenant_id=r.tenant_id AND t.task_id=r.task_id AND t.revision=r.revision
       WHERE r.tenant_id=? AND r.ref_kind IN ('watch_source','result') AND r.ref_id=?
         AND t.deleted_at IS NULL AND t.execution IN ('active','waiting')
       LIMIT 5`,
      [tenantId, contentId],
    );
    const activeRelationTaskRows = await q.all<{ title: string }>(
      `SELECT DISTINCT t.title
       FROM work_relations r
       JOIN tasks t ON t.tenant_id=r.tenant_id
         AND ((r.source_task_id=t.task_id AND r.target_content_id=?)
           OR (r.target_task_id=t.task_id AND r.source_content_id=?))
       WHERE r.tenant_id=? AND t.deleted_at IS NULL AND t.execution IN ('active','waiting')
       LIMIT 5`,
      [contentId, contentId, tenantId],
    );
    const activeTasks = [
      ...new Set(
        [
          ...activeRunTaskRows,
          ...activeRefTaskRows,
          ...activeRelationTaskRows,
        ].map((row) => row.title),
      ),
    ].slice(0, 5);
    return {
      appLinks: [...new Set(appLinkRows.map((row) => row.title))].slice(0, 5),
      activeTasks,
    };
  }

  async archiveContent(
    access: PlatformActor,
    request: {
      commandId: string;
      contentId: string;
      expectedRevision: number;
      confirmProtected?: boolean;
      now?: string;
    },
  ): Promise<{ contentId: string; revision: number; archivedAt: string }> {
    const actor = await this.authorize(access);
    if (actor.kind === "agent" && actor.runtimeTaskRun)
      throw new PlatformStorageError(
        "forbidden",
        "后台自主任务不能归档用户资料。",
      );
    requireId(request.commandId, "命令标识");
    requireId(request.contentId, "内容标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1
    )
      throw new PlatformStorageError("invalid", "内容修订号无效。");
    const hash = fingerprint({
      actor,
      commandId: request.commandId,
      contentId: request.contentId,
      expectedRevision: request.expectedRevision,
      ...(request.confirmProtected ? { confirmProtected: true } : {}),
    });
    const now = request.now ?? new Date().toISOString();
    const resultId = await this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const source = (
        await q.all<{
          project_id: string;
          app_object_id: string;
          revision: number | string;
          archived_at: string | null;
        }>(
          "SELECT project_id,app_object_id,revision,archived_at FROM content_entries WHERE tenant_id=? AND content_id=? AND deleted_at IS NULL",
          [actor.tenantId, request.contentId],
        )
      )[0];
      if (!source) throw new PlatformStorageError("not_found", "资料不存在。");
      await this.assertMember(q, actor, source.project_id);
      if (Number(source.revision) !== request.expectedRevision)
        throw new PlatformStorageError(
          "conflict",
          "资料已变化，请查看最新版本。",
        );
      if (source.archived_at !== null)
        throw new PlatformStorageError("conflict", "资料已处于归档状态。");
      if (!request.confirmProtected) {
        const protection = await this.inspectArchiveProtection(
          q,
          actor.tenantId,
          request.contentId,
          source.app_object_id,
        );
        if (protection.appLinks.length || protection.activeTasks.length) {
          const reasons: string[] = [];
          if (protection.appLinks.length) {
            reasons.push(
              `正被认知应用工程关联（${protection.appLinks.map((t) => `《${t}》`).join("、")}）`,
            );
          }
          if (protection.activeTasks.length) {
            reasons.push(
              `正被进行中事项引用或监听（${protection.activeTasks.map((t) => `「${t}」`).join("、")}）`,
            );
          }
          throw new PlatformStorageError(
            "conflict",
            `此资料${reasons.join("，且")}。归档后会从默认列表隐藏，但正在运行的任务与历史关联不会中断。请确认是否继续归档。`,
            "archive_protected",
          );
        }
      }
      const changed = await q.change(
        "UPDATE content_entries SET archived_at=?,pinned_at=NULL,revision=revision+1 WHERE tenant_id=? AND content_id=? AND revision=? AND archived_at IS NULL AND deleted_at IS NULL",
        [now, actor.tenantId, request.contentId, request.expectedRevision],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "资料已变化，请查看最新版本。",
        );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "archive-content",
        request.contentId,
        now,
      );
      await q.change(
        "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'content',?,?,'content.archived',?,?)",
        [
          actor.tenantId,
          request.commandId,
          request.contentId,
          request.expectedRevision + 1,
          JSON.stringify({ archivedAt: now }),
          now,
        ],
      );
      return request.contentId;
    });
    const row = await this.content(access, resultId);
    return {
      contentId: row.content_id,
      revision: row.revision,
      archivedAt: row.archived_at ?? now,
    };
  }

  async unarchiveContent(
    access: PlatformActor,
    request: {
      commandId: string;
      contentId: string;
      expectedRevision: number;
      now?: string;
    },
  ): Promise<{ contentId: string; revision: number }> {
    const actor = await this.authorize(access);
    if (actor.kind === "agent" && actor.runtimeTaskRun)
      throw new PlatformStorageError(
        "forbidden",
        "后台自主任务不能恢复已归档的用户资料。",
      );
    requireId(request.commandId, "命令标识");
    requireId(request.contentId, "内容标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1
    )
      throw new PlatformStorageError("invalid", "内容修订号无效。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    const resultId = await this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const source = (
        await q.all<{
          project_id: string;
          revision: number | string;
          archived_at: string | null;
        }>(
          "SELECT project_id,revision,archived_at FROM content_entries WHERE tenant_id=? AND content_id=? AND deleted_at IS NULL",
          [actor.tenantId, request.contentId],
        )
      )[0];
      if (!source) throw new PlatformStorageError("not_found", "资料不存在。");
      await this.assertMember(q, actor, source.project_id);
      if (Number(source.revision) !== request.expectedRevision)
        throw new PlatformStorageError(
          "conflict",
          "资料已变化，请查看最新版本。",
        );
      if (source.archived_at === null)
        throw new PlatformStorageError("conflict", "资料未归档，无需恢复。");
      const changed = await q.change(
        "UPDATE content_entries SET archived_at=NULL,revision=revision+1 WHERE tenant_id=? AND content_id=? AND revision=? AND archived_at IS NOT NULL AND deleted_at IS NULL",
        [actor.tenantId, request.contentId, request.expectedRevision],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "资料已变化，请查看最新版本。",
        );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "unarchive-content",
        request.contentId,
        now,
      );
      await q.change(
        "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'content',?,?,'content.unarchived',?,?)",
        [
          actor.tenantId,
          request.commandId,
          request.contentId,
          request.expectedRevision + 1,
          JSON.stringify({ archivedAt: null }),
          now,
        ],
      );
      return request.contentId;
    });
    const row = await this.content(access, resultId);
    return { contentId: row.content_id, revision: row.revision };
  }

  async pinContent(
    access: PlatformActor,
    request: {
      commandId: string;
      contentId: string;
      expectedRevision: number;
      pinned: boolean;
      now?: string;
    },
  ): Promise<{ contentId: string; revision: number; pinnedAt: string | null }> {
    const actor = await this.authorize(access);
    if (actor.kind === "agent" && actor.runtimeTaskRun)
      throw new PlatformStorageError(
        "forbidden",
        "后台自主任务不能修改用户资料置顶状态。",
      );
    requireId(request.commandId, "命令标识");
    requireId(request.contentId, "内容标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1
    )
      throw new PlatformStorageError("invalid", "内容修订号无效。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    const resultId = await this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const source = (
        await q.all<{
          project_id: string;
          revision: number | string;
          archived_at: string | null;
        }>(
          "SELECT project_id,revision,archived_at FROM content_entries WHERE tenant_id=? AND content_id=? AND deleted_at IS NULL",
          [actor.tenantId, request.contentId],
        )
      )[0];
      if (!source) throw new PlatformStorageError("not_found", "资料不存在。");
      await this.assertMember(q, actor, source.project_id);
      if (Number(source.revision) !== request.expectedRevision)
        throw new PlatformStorageError(
          "conflict",
          "资料已变化，请查看最新版本。",
        );
      if (source.archived_at !== null)
        throw new PlatformStorageError("conflict", "已归档资料不能置顶。");
      const nextPinnedAt = request.pinned ? now : null;
      const changed = await q.change(
        "UPDATE content_entries SET pinned_at=?,revision=revision+1 WHERE tenant_id=? AND content_id=? AND revision=? AND archived_at IS NULL AND deleted_at IS NULL",
        [nextPinnedAt, actor.tenantId, request.contentId, request.expectedRevision],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "资料已变化，请查看最新版本。",
        );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        request.pinned ? "pin-content" : "unpin-content",
        request.contentId,
        now,
      );
      await q.change(
        "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'content',?,?,'content.pinned',?,?)",
        [
          actor.tenantId,
          request.commandId,
          request.contentId,
          request.expectedRevision + 1,
          JSON.stringify({ pinnedAt: nextPinnedAt }),
          now,
        ],
      );
      return request.contentId;
    });
    const row = await this.content(access, resultId);
    return {
      contentId: row.content_id,
      revision: row.revision,
      pinnedAt: row.pinned_at,
    };
  }

  async starContent(
    access: PlatformActor,
    request: {
      commandId: string;
      contentId: string;
      expectedRevision: number;
      starred: boolean;
      now?: string;
    },
  ): Promise<{ contentId: string; revision: number; starredAt: string | null }> {
    const actor = await this.authorize(access);
    if (actor.kind === "agent" && actor.runtimeTaskRun)
      throw new PlatformStorageError(
        "forbidden",
        "后台自主任务不能修改用户资料收藏状态。",
      );
    requireId(request.commandId, "命令标识");
    requireId(request.contentId, "内容标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1
    )
      throw new PlatformStorageError("invalid", "内容修订号无效。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    const resultId = await this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      const source = (
        await q.all<{
          project_id: string;
          revision: number | string;
          archived_at: string | null;
        }>(
          "SELECT project_id,revision,archived_at FROM content_entries WHERE tenant_id=? AND content_id=? AND deleted_at IS NULL",
          [actor.tenantId, request.contentId],
        )
      )[0];
      if (!source) throw new PlatformStorageError("not_found", "资料不存在。");
      await this.assertMember(q, actor, source.project_id);
      if (Number(source.revision) !== request.expectedRevision)
        throw new PlatformStorageError(
          "conflict",
          "资料已变化，请查看最新版本。",
        );
      if (source.archived_at !== null)
        throw new PlatformStorageError("conflict", "已归档资料不能收藏。");
      const nextStarredAt = request.starred ? now : null;
      const changed = await q.change(
        "UPDATE content_entries SET starred_at=?,revision=revision+1 WHERE tenant_id=? AND content_id=? AND revision=? AND archived_at IS NULL AND deleted_at IS NULL",
        [
          nextStarredAt,
          actor.tenantId,
          request.contentId,
          request.expectedRevision,
        ],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "资料已变化，请查看最新版本。",
        );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        request.starred ? "star-content" : "unstar-content",
        request.contentId,
        now,
      );
      await q.change(
        "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'content',?,?,'content.starred',?,?)",
        [
          actor.tenantId,
          request.commandId,
          request.contentId,
          request.expectedRevision + 1,
          JSON.stringify({ starredAt: nextStarredAt }),
          now,
        ],
      );
      return request.contentId;
    });
    const row = await this.content(access, resultId);
    return {
      contentId: row.content_id,
      revision: row.revision,
      starredAt: row.starred_at,
    };
  }

  async purgeContent(
    access: PlatformActor,
    request: {
      commandId: string;
      contentId: string;
      expectedRevision: number;
      now?: string;
    },
  ): Promise<{
    contentId: string;
    appId: string;
    instanceId: string;
    appObjectId: string;
    revision: number;
    freedBytes: number;
    tombstoneRetained: boolean;
  }> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError(
        "forbidden",
        "彻底清理资料必须由用户在界面中明确确认。",
      );
    requireId(request.commandId, "命令标识");
    requireId(request.contentId, "内容标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1
    )
      throw new PlatformStorageError("invalid", "内容修订号无效。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      const source = (
        await q.all<{
          app_id: string;
          instance_id: string;
          app_object_id: string;
          project_id: string;
          revision: number | string;
          archived_at: string | null;
          deleted_at: string | null;
          byte_length: number | string;
        }>(
          "SELECT app_id,instance_id,app_object_id,project_id,revision,archived_at,deleted_at,byte_length FROM content_entries WHERE tenant_id=? AND content_id=?",
          [actor.tenantId, request.contentId],
        )
      )[0];
      if (earlier) {
        const outboxRows = await q.all<{ payload: string }>(
          "SELECT payload FROM outbox WHERE tenant_id=? AND event_id=? AND aggregate_kind='content' AND aggregate_id=? AND event_kind='content.purged'",
          [actor.tenantId, request.commandId, request.contentId],
        );
        let parsed: {
          contentId?: string;
          appId?: string;
          instanceId?: string;
          appObjectId?: string;
          revision?: number;
          freedBytes?: number;
          tombstoneRetained?: boolean;
        } = {};
        if (outboxRows[0]?.payload) {
          try {
            parsed = JSON.parse(outboxRows[0].payload) as typeof parsed;
          } catch {
            // Fall back to safe defaults if payload is malformed.
          }
        }
        return {
          contentId:
            parsed.contentId ?? (source?.app_object_id ? request.contentId : earlier),
          appId: parsed.appId ?? source?.app_id ?? "",
          instanceId: parsed.instanceId ?? source?.instance_id ?? "",
          appObjectId: parsed.appObjectId ?? source?.app_object_id ?? "",
          revision:
            typeof parsed.revision === "number"
              ? parsed.revision
              : source
                ? safeInteger(source.revision, "内容修订")
                : request.expectedRevision + 1,
          freedBytes: typeof parsed.freedBytes === "number" ? parsed.freedBytes : 0,
          tombstoneRetained:
            typeof parsed.tombstoneRetained === "boolean"
              ? parsed.tombstoneRetained
              : Boolean(source && source.deleted_at !== null),
        };
      }
      if (!source) throw new PlatformStorageError("not_found", "资料不存在。");
      if (source.deleted_at !== null)
        throw new PlatformStorageError("not_found", "资料已被彻底清理。");
      await this.assertMember(q, actor, source.project_id);
      if (Number(source.revision) !== request.expectedRevision)
        throw new PlatformStorageError(
          "conflict",
          "资料已变化，请查看最新版本。",
        );
      if (source.archived_at === null)
        throw new PlatformStorageError(
          "conflict",
          "请先将资料归档，再在已归档视图中彻底删除。",
        );
      const refCheck = await q.all<{ has_ref: number | string }>(
        `SELECT CASE WHEN
           EXISTS(SELECT 1 FROM work_relations WHERE tenant_id=? AND (source_content_id=? OR target_content_id=?))
           OR EXISTS(SELECT 1 FROM task_version_refs WHERE tenant_id=? AND ref_id IN (?,?))
           OR EXISTS(SELECT 1 FROM task_run_watch_sources WHERE tenant_id=? AND source_object_id IN (?,?))
           OR EXISTS(SELECT 1 FROM project_app_links WHERE tenant_id=? AND deleted_at IS NULL AND resource_id IN (?,?))
           OR EXISTS(
             SELECT 1 FROM outbox o
             JOIN command_receipts r ON r.tenant_id=o.tenant_id AND r.command_id=o.event_id
             WHERE o.tenant_id=? AND o.aggregate_kind='content' AND o.aggregate_id=? AND r.runtime_input_id IS NOT NULL
           )
         THEN 1 ELSE 0 END AS has_ref`,
        [
          actor.tenantId,
          request.contentId,
          request.contentId,
          actor.tenantId,
          request.contentId,
          source.app_object_id,
          actor.tenantId,
          request.contentId,
          source.app_object_id,
          actor.tenantId,
          request.contentId,
          source.app_object_id,
          actor.tenantId,
          request.contentId,
        ],
      );
      const tombstoneRetained = Number(refCheck[0]?.has_ref ?? 0) === 1;
      const freedBytes = safeInteger(source.byte_length ?? 0, "内容字节大小");
      const changed = tombstoneRetained
        ? await q.change(
            "UPDATE content_entries SET availability='deleted',deleted_at=?,pinned_at=NULL,starred_at=NULL,preview_excerpt=NULL,byte_length=0,revision=revision+1,updated_at=? WHERE tenant_id=? AND content_id=? AND revision=? AND archived_at IS NOT NULL AND deleted_at IS NULL",
            [now, now, actor.tenantId, request.contentId, request.expectedRevision],
          )
        : await q.change(
            "DELETE FROM content_entries WHERE tenant_id=? AND content_id=? AND revision=? AND archived_at IS NOT NULL AND deleted_at IS NULL",
            [actor.tenantId, request.contentId, request.expectedRevision],
          );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "资料已变化，请查看最新版本。",
        );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "purge-content",
        request.contentId,
        now,
      );
      await q.change(
        "INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at) VALUES(?,?,'content',?,?,'content.purged',?,?)",
        [
          actor.tenantId,
          request.commandId,
          request.contentId,
          request.expectedRevision + 1,
          JSON.stringify({
            contentId: request.contentId,
            appId: source.app_id,
            instanceId: source.instance_id,
            appObjectId: source.app_object_id,
            revision: request.expectedRevision + 1,
            freedBytes,
            tombstoneRetained,
          }),
          now,
        ],
      );
      return {
        contentId: request.contentId,
        appId: source.app_id,
        instanceId: source.instance_id,
        appObjectId: source.app_object_id,
        revision: request.expectedRevision + 1,
        freedBytes,
        tombstoneRetained,
      };
    });
  }

  async listArchivedStorageCandidates(
    access: PlatformActor,
    options: {
      projectId?: string;
      minBytes?: number;
      olderThanIso?: string;
      maxExcerptChars?: number;
      limit?: number;
      before?: { key: string; contentId: string };
    } = {},
  ): Promise<{ items: ContentRow[]; totalBytes: number }> {
    const actor = await this.authorize(access);
    if (actor.kind === "agent" && actor.runtimeTaskRun)
      throw new PlatformStorageError(
        "forbidden",
        "后台自主任务不能盘点清理候选资料。",
      );
    const limit = options.limit ?? 30;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      throw new PlatformStorageError("invalid", "候选清单分页大小无效。");
    if (
      options.minBytes !== undefined &&
      (!Number.isSafeInteger(options.minBytes) || options.minBytes < 0)
    )
      throw new PlatformStorageError("invalid", "最小字节筛选无效。");
    if (
      options.olderThanIso !== undefined &&
      (!Number.isFinite(Date.parse(options.olderThanIso)) ||
        new Date(options.olderThanIso).toISOString() !== options.olderThanIso)
    )
      throw new PlatformStorageError("invalid", "归档截止时间无效。");
    if (
      options.maxExcerptChars !== undefined &&
      (!Number.isSafeInteger(options.maxExcerptChars) ||
        options.maxExcerptChars < 0 ||
        options.maxExcerptChars > 240)
    )
      throw new PlatformStorageError("invalid", "摘要字数上限无效。");
    return this.transaction(async (q) => {
      const { fromWhere, values } = await this.contentFilter(q, actor, {
        ...(options.projectId ? { projectId: options.projectId } : {}),
        archived: "only",
      });
      let extraWhere = "";
      const filterValues = [...values];
      if (options.minBytes !== undefined) {
        extraWhere += " AND c.byte_length>=?";
        filterValues.push(options.minBytes);
      }
      if (options.olderThanIso !== undefined) {
        extraWhere += " AND c.archived_at<=?";
        filterValues.push(options.olderThanIso);
      }
      if (options.maxExcerptChars !== undefined) {
        extraWhere +=
          " AND COALESCE(length(c.preview_excerpt), 0)<=?";
        filterValues.push(options.maxExcerptChars);
      }
      const sumRows = await q.all<{ total_bytes: number | string | null }>(
        `SELECT COALESCE(SUM(c.byte_length), 0) AS total_bytes ${fromWhere}${extraWhere}`,
        filterValues,
      );
      let pageWhere = extraWhere;
      const pageValues = [...filterValues];
      if (options.before) {
        requireId(options.before.contentId, "游标标识");
        const parts = options.before.key.split("|");
        const cursorBytes = Number(parts[0]);
        const cursorArchivedAt = parts[1] ?? "";
        if (
          parts.length !== 2 ||
          !Number.isSafeInteger(cursorBytes) ||
          cursorBytes < 0 ||
          !cursorArchivedAt ||
          !Number.isFinite(Date.parse(cursorArchivedAt)) ||
          new Date(cursorArchivedAt).toISOString() !== cursorArchivedAt
        )
          throw new PlatformStorageError("invalid", "候选游标无效。");
        pageWhere +=
          " AND (c.byte_length<? OR (c.byte_length=? AND (c.archived_at<? OR (c.archived_at=? AND c.content_id<?))))";
        pageValues.push(
          cursorBytes,
          cursorBytes,
          cursorArchivedAt,
          cursorArchivedAt,
          options.before.contentId,
        );
      }
      pageValues.push(limit);
      const rows = await q.all<ContentRow & Row>(
        `SELECT ${CONTENT_ROW_COLUMNS} ${fromWhere}${pageWhere} ORDER BY c.byte_length DESC,c.archived_at DESC,c.content_id DESC LIMIT ?`,
        pageValues,
      );
      return {
        items: rows.map(normalizeContentRow),
        totalBytes: safeInteger(sumRows[0]?.total_bytes ?? 0, "总字节数"),
      };
    }, "read");
  }

  /** Host-internal bounded keyset read using content_metadata_backfill index. */
  async listContentMetadataBackfillBatch(
    tenantId: string,
    afterContentId = "",
    limit = 50,
  ): Promise<
    Array<{
      contentId: string;
      appId: string;
      appObjectId: string;
      kind: string;
      authorKind: "human" | "agent" | "imported";
      previewExcerpt: string | null;
      byteLength: number;
    }>
  > {
    requireId(tenantId, "租户标识");
    const bounded = Math.min(Math.max(1, Math.trunc(limit)), 50);
    return this.transaction(async (q) => {
      const rows = await q.all<{
        content_id: string;
        app_id: string;
        app_object_id: string;
        kind: string;
        author_kind: "human" | "agent" | "imported";
        preview_excerpt: string | null;
        byte_length: number | string;
      }>(
        `SELECT content_id,app_id,app_object_id,kind,author_kind,preview_excerpt,byte_length
         FROM content_entries
         WHERE tenant_id=? AND deleted_at IS NULL
           AND (preview_excerpt IS NULL OR byte_length = 0)
           ${afterContentId ? "AND content_id>?" : ""}
         ORDER BY content_id ASC
         LIMIT ?`,
        afterContentId
          ? [tenantId, afterContentId, bounded]
          : [tenantId, bounded],
      );
      return rows.map((row) => ({
        contentId: row.content_id,
        appId: row.app_id,
        appObjectId: row.app_object_id,
        kind: row.kind,
        authorKind: row.author_kind,
        previewExcerpt: row.preview_excerpt ?? null,
        byteLength: safeInteger(row.byte_length ?? 0, "内容字节大小"),
      }));
    }, "read");
  }

  /** Host-internal bounded actant kind lookup via capabilities (never SQL table scan). */
  async resolveActantKinds(
    tenantId: string,
    actantIds: readonly string[],
  ): Promise<Map<string, "human" | "agent">> {
    requireId(tenantId, "租户标识");
    const unique = [...new Set(actantIds.filter(Boolean))].slice(0, 50);
    const result = new Map<string, "human" | "agent">();
    for (const actantId of unique) {
      if (actantId === morphzAgentAccess.actantId) {
        result.set(actantId, "agent");
        continue;
      }
      const resolved = await this.capabilities.resolveActant({
        tenantId,
        actantId,
      });
      result.set(actantId, resolved?.kind === "agent" ? "agent" : "human");
    }
    return result;
  }

  /** Host-internal metadata backfill write; preserves revision, updated_at,
   * and navigation_heads so background metadata hydration never invalidates
   * live startup snapshots or triggers whole-workspace resyncs. */
  async patchContentMetadataBatch(
    tenantId: string,
    patches: ReadonlyArray<{
      contentId: string;
      authorKind?: "human" | "agent" | "imported";
      previewExcerpt?: string | null;
      byteLength?: number;
    }>,
  ): Promise<number> {
    requireId(tenantId, "租户标识");
    if (!patches.length) return 0;
    const bounded = patches.slice(0, 50).filter(
      (p) =>
        p.authorKind !== undefined ||
        p.previewExcerpt !== undefined ||
        p.byteLength !== undefined,
    );
    if (!bounded.length) return 0;
    return this.transaction(async (q) => {
      const tuples: string[] = [];
      const values: Scalar[] = [];
      for (const patch of bounded) {
        requireId(patch.contentId, "内容标识");
        tuples.push(
          "(CAST(? AS TEXT),CAST(? AS INTEGER),CAST(? AS TEXT),CAST(? AS INTEGER),CAST(? AS TEXT),CAST(? AS INTEGER),CAST(? AS BIGINT))",
        );
        values.push(
          patch.contentId,
          patch.authorKind !== undefined ? 1 : 0,
          patch.authorKind ?? "human",
          patch.previewExcerpt !== undefined ? 1 : 0,
          patch.previewExcerpt ?? "",
          patch.byteLength !== undefined ? 1 : 0,
          patch.byteLength !== undefined
            ? Math.max(0, Math.trunc(patch.byteLength))
            : 0,
        );
      }
      values.push(tenantId);
      return q.change(
        `WITH batch(content_id,has_author,author_kind,has_excerpt,preview_excerpt,has_bytes,byte_length) AS (VALUES ${tuples.join(",")})
         UPDATE content_entries
         SET author_kind=CASE WHEN batch.has_author=1 THEN batch.author_kind ELSE content_entries.author_kind END,
             preview_excerpt=CASE WHEN batch.has_excerpt=1 THEN batch.preview_excerpt ELSE content_entries.preview_excerpt END,
             byte_length=CASE WHEN batch.has_bytes=1 THEN batch.byte_length ELSE content_entries.byte_length END
         FROM batch
         WHERE content_entries.tenant_id=? AND content_entries.content_id=batch.content_id AND content_entries.deleted_at IS NULL`,
        values,
      );
    });
  }

  private async workEndpoint(
    q: Query,
    actor: ResolvedActor,
    objectId: string,
    forWrite: boolean,
  ): Promise<{ kind: "task" | "content"; projectId: string }> {
    const [task, content] = await Promise.all([
      q.all<{ project_id: string }>(
        "SELECT project_id FROM tasks WHERE tenant_id=? AND task_id=? AND deleted_at IS NULL",
        [actor.tenantId, objectId],
      ),
      q.all<{ project_id: string }>(
        "SELECT project_id FROM content_entries WHERE tenant_id=? AND content_id=? AND deleted_at IS NULL",
        [actor.tenantId, objectId],
      ),
    ]);
    if (task.length + content.length !== 1)
      throw new PlatformStorageError(
        "not_found",
        "关联对象不存在或标识不唯一。",
      );
    const endpoint = task.length
      ? { kind: "task" as const, projectId: task[0]!.project_id }
      : { kind: "content" as const, projectId: content[0]!.project_id };
    if (forWrite) await this.assertMember(q, actor, endpoint.projectId);
    else await this.assertProjectReader(q, actor, endpoint.projectId);
    return endpoint;
  }

  private normalizeCheckedRelationReason(
    raw?: string | null,
  ): string | null {
    const normalized = normalizeWorkRelationReason(raw);
    if (normalized && normalized.length > WORK_RELATION_REASON_MAX) {
      throw new PlatformStorageError(
        "invalid",
        `关联原因不能超过 ${WORK_RELATION_REASON_MAX} 个字符。`,
      );
    }
    return normalized;
  }

  private async authorizeExistingRelationMutation(
    q: Query,
    actor: ResolvedActor,
    relationId: string,
    expectedProjectId?: string,
  ): Promise<{
    relation_id: string;
    kind: WorkRelationKind;
    reason: string | null;
    fromKind: "task" | "content";
    toKind: "task" | "content";
    fromId: string;
    toId: string;
  }> {
    const row = (
      await q.all<{
        relation_id: string;
        kind: string;
        reason: string | null;
        source_task_id: string | null;
        source_content_id: string | null;
        target_task_id: string | null;
        target_content_id: string | null;
        source_project_id: string | null;
        target_project_id: string | null;
      }>(
        `SELECT r.relation_id,
                r.kind,
                r.reason,
                r.source_task_id,
                r.source_content_id,
                r.target_task_id,
                r.target_content_id,
                COALESCE(st.project_id, sc.project_id) AS source_project_id,
                COALESCE(tt.project_id, tc.project_id) AS target_project_id
         FROM work_relations r
         LEFT JOIN tasks st ON st.tenant_id=r.tenant_id AND st.task_id=r.source_task_id
         LEFT JOIN content_entries sc ON sc.tenant_id=r.tenant_id AND sc.content_id=r.source_content_id
         LEFT JOIN tasks tt ON tt.tenant_id=r.tenant_id AND tt.task_id=r.target_task_id
         LEFT JOIN content_entries tc ON tc.tenant_id=r.tenant_id AND tc.content_id=r.target_content_id
         WHERE r.tenant_id=? AND r.relation_id=?`,
        [actor.tenantId, relationId],
      )
    )[0];
    if (!row) throw new PlatformStorageError("not_found", "关联不存在。");
    const endpointProjects = [
      ...new Set(
        [row.source_project_id, row.target_project_id].filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        ),
      ),
    ].sort();
    if (!endpointProjects.length)
      throw new PlatformStorageError("forbidden", "无权修改此关联。");
    let hasActiveWriteEndpoint = false;
    for (const pid of endpointProjects) {
      const project = (
        await q.all<{
          archived_at: string | null;
          deleted_at: string | null;
        }>(
          "SELECT archived_at,deleted_at FROM projects WHERE tenant_id=? AND project_id=?",
          [actor.tenantId, pid],
        )
      )[0];
      if (!project)
        throw new PlatformStorageError("forbidden", "无权访问这个项目。");
      if (!project.deleted_at && !project.archived_at) {
        await this.assertMember(q, actor, pid, true);
        hasActiveWriteEndpoint = true;
      } else {
        await this.assertProjectReader(q, actor, pid);
      }
    }
    if (!hasActiveWriteEndpoint)
      throw new PlatformStorageError(
        "forbidden",
        "已归档或已删除项目中的关联不可修改。",
      );
    if (
      expectedProjectId &&
      !(await this.isPersonalForegroundScope(q, actor, expectedProjectId)) &&
      row.source_project_id !== expectedProjectId &&
      row.target_project_id !== expectedProjectId
    )
      throw new PlatformStorageError(
        "forbidden",
        "关联不属于本次输入的项目。",
      );
    const fromKind = row.source_task_id ? "task" : "content";
    const toKind = row.target_task_id ? "task" : "content";
    return {
      relation_id: row.relation_id,
      kind: row.kind as WorkRelationKind,
      reason: row.reason ?? null,
      fromKind,
      toKind,
      fromId: row.source_task_id ?? row.source_content_id!,
      toId: row.target_task_id ?? row.target_content_id!,
    };
  }

  /** A relation is Platform-owned; neither endpoint's application original is
   * copied. Supports semantic kinds and multiple reason-bearing edges per pair. */
  async linkWork(
    access: PlatformActor,
    request: {
      commandId: string;
      fromId: string;
      toId: string;
      kind: WorkRelationKind;
      reason?: string | null;
      expectedProjectId?: string;
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    for (const value of [request.commandId, request.fromId, request.toId])
      requireId(value, "关联标识");
    if (
      request.fromId === request.toId ||
      !WORK_RELATION_KINDS.includes(request.kind)
    )
      throw new PlatformStorageError(
        "invalid",
        "请选择另一对象和有效关联类型。",
      );
    const normalizedReason = this.normalizeCheckedRelationReason(request.reason);
    const hash = fingerprint({
      actor,
      commandId: request.commandId,
      fromId: request.fromId,
      toId: request.toId,
      kind: request.kind,
      reason: normalizedReason,
      expectedProjectId: request.expectedProjectId,
      now: undefined,
    });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const checkOrdered = async () => {
        const pairs = [
          { role: "from" as const, id: request.fromId },
          { role: "to" as const, id: request.toId },
        ].sort((a, b) => a.id.localeCompare(b.id));
        const first = await this.workEndpoint(q, actor, pairs[0]!.id, true);
        const second = await this.workEndpoint(q, actor, pairs[1]!.id, true);
        return pairs[0]!.role === "from"
          ? { from: first, to: second }
          : { from: second, to: first };
      };
      await checkOrdered();
      // Either membership check may have waited on a concurrent move's
      // project lock. Re-read both endpoints in stable order after the shared
      // locks are held; a previously read project is not authority for the
      // new relation.
      const { from, to } = await checkOrdered();
      if (
        request.expectedProjectId &&
        !(await this.isPersonalForegroundScope(
          q,
          actor,
          request.expectedProjectId,
        )) &&
        from.projectId !== request.expectedProjectId &&
        to.projectId !== request.expectedProjectId
      )
        throw new PlatformStorageError(
          "forbidden",
          "对象不属于本次输入的项目。",
        );
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      if (this.backend.kind === "postgres") {
        const pairLock = [request.fromId, request.toId].sort().join(":");
        await q.all(
          "SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0)) AS locked",
          [`relation:${actor.tenantId}:${pairLock}`],
        );
      }
      const sameDirectionRows = await q.all<{
        relation_id: string;
        kind: string;
        reason: string | null;
      }>(
        `SELECT relation_id, kind, reason FROM work_relations
         WHERE tenant_id=? AND source_${from.kind}_id=? AND target_${to.kind}_id=?
         ORDER BY relation_id LIMIT 20`,
        [actor.tenantId, request.fromId, request.toId],
      );
      const exactMatch = sameDirectionRows.find(
        (row) =>
          row.kind === request.kind &&
          (row.reason ?? null) === normalizedReason,
      );
      let relationId: string;
      if (exactMatch) {
        relationId = exactMatch.relation_id;
      } else {
        const emptyReasonRow =
          normalizedReason !== null
            ? sameDirectionRows.find(
                (row) => row.kind === request.kind && row.reason === null,
              )
            : undefined;
        if (emptyReasonRow) {
          relationId = emptyReasonRow.relation_id;
          await q.change(
            "UPDATE work_relations SET reason=?, updated_at=? WHERE tenant_id=? AND relation_id=?",
            [normalizedReason, now, actor.tenantId, relationId],
          );
        } else {
          const pairCount = (
            await q.all<{ count: number | string }>(
              `SELECT COUNT(*) AS count FROM work_relations
               WHERE tenant_id=?
                 AND ((source_${from.kind}_id=? AND target_${to.kind}_id=?)
                   OR (source_${to.kind}_id=? AND target_${from.kind}_id=?))`,
              [
                actor.tenantId,
                request.fromId,
                request.toId,
                request.toId,
                request.fromId,
              ],
            )
          )[0];
          if (
            safeInteger(pairCount?.count ?? 0, "关联数量") >=
            WORK_RELATION_PAIR_MAX_REASONS
          ) {
            throw new PlatformStorageError(
              "conflict",
              `这两个对象之间的关联原因已达上限（最多 ${WORK_RELATION_PAIR_MAX_REASONS} 条），请修改或精简已有原因。`,
            );
          }
          relationId = request.commandId;
          await q.change(
            `INSERT INTO work_relations
             (tenant_id,relation_id,source_task_id,source_content_id,source_version_ref,
              target_task_id,target_content_id,target_version_ref,kind,reason,
              created_by_principal_id,created_by_actant_id,created_at,updated_at)
             VALUES(?,?,?,?,NULL,?,?,NULL,?,?,?,?,?,?)`,
            [
              actor.tenantId,
              relationId,
              from.kind === "task" ? request.fromId : null,
              from.kind === "content" ? request.fromId : null,
              to.kind === "task" ? request.toId : null,
              to.kind === "content" ? request.toId : null,
              request.kind,
              normalizedReason,
              actor.principalId,
              actor.actantId,
              now,
              now,
            ],
          );
        }
      }
      if (
        from.kind === "task" &&
        to.kind === "content" &&
        request.kind === "produces"
      ) {
        await q.change(
          "UPDATE content_entries SET source_task_id=? WHERE tenant_id=? AND content_id=? AND source_task_id IS NULL",
          [request.fromId, actor.tenantId, request.toId],
        );
      }
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "link-work",
        relationId,
        now,
      );
      return relationId;
    });
  }

  /** Update an existing Platform relation's semantic kind and/or reason. */
  async updateWorkRelation(
    access: PlatformActor,
    request: {
      commandId: string;
      relationId: string;
      kind?: WorkRelationKind;
      reason?: string | null;
      expectedProjectId?: string;
      now?: string;
    },
  ): Promise<{
    id: string;
    fromId: string;
    toId: string;
    type: WorkRelationKind;
    reason?: string;
    updatedAt: string;
  }> {
    const actor = await this.authorize(access);
    if (actor.kind === "agent" && actor.runtimeTaskRun)
      throw new PlatformStorageError("forbidden", "后台自主任务不能修改已有关联。");
    requireId(request.commandId, "命令标识");
    requireId(request.relationId, "关联标识");
    if (request.kind === undefined && request.reason === undefined)
      throw new PlatformStorageError("invalid", "请提供要修改的关联类型或原因。");
    if (request.kind !== undefined && !WORK_RELATION_KINDS.includes(request.kind))
      throw new PlatformStorageError("invalid", "关联类型无效。");
    const nextReasonProvided = request.reason !== undefined;
    const normalizedNextReason = nextReasonProvided
      ? this.normalizeCheckedRelationReason(request.reason)
      : undefined;
    const hash = fingerprint({
      actor,
      commandId: request.commandId,
      relationId: request.relationId,
      kind: request.kind,
      reason: normalizedNextReason,
      expectedProjectId: request.expectedProjectId,
      now: undefined,
    });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      const current = await this.authorizeExistingRelationMutation(
        q,
        actor,
        request.relationId,
        request.expectedProjectId,
      );
      if (earlier) {
        return {
          id: current.relation_id,
          fromId: current.fromId,
          toId: current.toId,
          type: current.kind,
          ...(current.reason ? { reason: current.reason } : {}),
          updatedAt: now,
        };
      }
      const nextKind = request.kind ?? current.kind;
      const nextReason = nextReasonProvided
        ? (normalizedNextReason ?? null)
        : current.reason;
      const siblings = await q.all<{ relation_id: string; reason: string | null }>(
        `SELECT relation_id, reason FROM work_relations
         WHERE tenant_id=? AND relation_id<>?
           AND source_${current.fromKind}_id=? AND target_${current.toKind}_id=? AND kind=?
         ORDER BY relation_id LIMIT 20`,
        [
          actor.tenantId,
          request.relationId,
          current.fromId,
          current.toId,
          nextKind,
        ],
      );
      if (siblings.some((row) => (row.reason ?? null) === nextReason)) {
        throw new PlatformStorageError("conflict", "已存在相同类型与原因的关联。");
      }
      await q.change(
        "UPDATE work_relations SET kind=?, reason=?, updated_at=? WHERE tenant_id=? AND relation_id=?",
        [nextKind, nextReason, now, actor.tenantId, request.relationId],
      );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "update-work-relation",
        request.relationId,
        now,
      );
      return {
        id: current.relation_id,
        fromId: current.fromId,
        toId: current.toId,
        type: nextKind,
        ...(nextReason ? { reason: nextReason } : {}),
        updatedAt: now,
      };
    });
  }

  /** Remove an existing Platform relation when the actor is authorized across
   * its participating projects. Supports cleaning up edges to purged tombstones. */
  async unlinkWork(
    access: PlatformActor,
    request: {
      commandId: string;
      relationId: string;
      expectedProjectId?: string;
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    if (actor.kind === "agent" && actor.runtimeTaskRun)
      throw new PlatformStorageError("forbidden", "后台自主任务不能解除关联。");
    requireId(request.commandId, "命令标识");
    requireId(request.relationId, "关联标识");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (earlier) return earlier;
      await this.authorizeExistingRelationMutation(
        q,
        actor,
        request.relationId,
        request.expectedProjectId,
      );
      await q.change(
        "DELETE FROM work_relations WHERE tenant_id=? AND relation_id=?",
        [actor.tenantId, request.relationId],
      );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "unlink-work",
        request.relationId,
        now,
      );
      return request.relationId;
    });
  }

  /** Read only one object's authorized edges, bounded by an indexed ID page. */
  async listWorkRelations(
    access: PlatformActor,
    objectId: string,
    options: {
      limit?: number;
      after?: string;
      expectedProjectId?: string;
    } = {},
  ) {
    const actor = await this.authorize(access);
    requireId(objectId, "对象标识");
    if (options.after) requireId(options.after, "关联游标");
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new PlatformStorageError("invalid", "关联分页大小无效。");
    return this.transaction(async (q) => {
      const endpoint = await this.workEndpoint(q, actor, objectId, false);
      if (
        options.expectedProjectId &&
        !(await this.isPersonalForegroundScope(
          q,
          actor,
          options.expectedProjectId,
        )) &&
        endpoint.projectId !== options.expectedProjectId
      )
        throw new PlatformStorageError(
          "forbidden",
          "对象不属于本次输入的项目。",
        );
      const column = endpoint.kind === "task" ? "task" : "content";
      const params: Scalar[] = [
        actor.tenantId,
        objectId,
        objectId,
        actor.principalId,
        actor.principalId,
      ];
      let scopeClause = "";
      if (actor.kind === "agent") {
        if (await this.isPersonalForegroundScope(q, actor)) {
          const sameAudience = (col: string) =>
            `NOT EXISTS (SELECT 1 FROM project_members sm WHERE sm.tenant_id=r.tenant_id AND sm.project_id=? AND NOT EXISTS (SELECT 1 FROM project_members tm WHERE tm.tenant_id=r.tenant_id AND tm.project_id=${col} AND tm.principal_id=sm.principal_id)) AND NOT EXISTS (SELECT 1 FROM project_members tm WHERE tm.tenant_id=r.tenant_id AND tm.project_id=${col} AND NOT EXISTS (SELECT 1 FROM project_members sm WHERE sm.tenant_id=r.tenant_id AND sm.project_id=? AND sm.principal_id=tm.principal_id))`;
          scopeClause = ` AND ${sameAudience("sp.project_id")} AND ${sameAudience("tp.project_id")}`;
          params.push(
            actor.scopeProjectId!,
            actor.scopeProjectId!,
            actor.scopeProjectId!,
            actor.scopeProjectId!,
          );
        } else {
          scopeClause = " AND sp.project_id=? AND tp.project_id=?";
          params.push(actor.scopeProjectId!, actor.scopeProjectId!);
        }
      }
      if (options.after) params.push(options.after);
      params.push(limit);
      const rows = await q.all<{
        relation_id: string;
        kind: string;
        reason: string | null;
        source_task_id: string | null;
        source_content_id: string | null;
        target_task_id: string | null;
        target_content_id: string | null;
        source_project_id: string | null;
        target_project_id: string | null;
      }>(
        `SELECT r.relation_id,r.kind,r.reason,r.source_task_id,r.source_content_id,
                r.target_task_id,r.target_content_id,
                sp.project_id AS source_project_id,
                tp.project_id AS target_project_id
         FROM work_relations r
         LEFT JOIN tasks st ON st.tenant_id=r.tenant_id AND st.task_id=r.source_task_id AND st.deleted_at IS NULL
         LEFT JOIN content_entries sc ON sc.tenant_id=r.tenant_id AND sc.content_id=r.source_content_id AND (sc.deleted_at IS NULL OR sc.availability='deleted')
         LEFT JOIN tasks tt ON tt.tenant_id=r.tenant_id AND tt.task_id=r.target_task_id AND tt.deleted_at IS NULL
         LEFT JOIN content_entries tc ON tc.tenant_id=r.tenant_id AND tc.content_id=r.target_content_id AND (tc.deleted_at IS NULL OR tc.availability='deleted')
         JOIN projects sp ON sp.tenant_id=r.tenant_id AND sp.project_id=COALESCE(st.project_id,sc.project_id) AND sp.deleted_at IS NULL
         JOIN projects tp ON tp.tenant_id=r.tenant_id AND tp.project_id=COALESCE(tt.project_id,tc.project_id) AND tp.deleted_at IS NULL
         WHERE r.tenant_id=? AND (r.source_${column}_id=? OR r.target_${column}_id=?)
           AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.tenant_id=r.tenant_id AND pm.project_id=sp.project_id AND pm.principal_id=?)
           AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.tenant_id=r.tenant_id AND pm.project_id=tp.project_id AND pm.principal_id=?)
           ${scopeClause}
           ${options.after ? "AND r.relation_id>?" : ""}
         ORDER BY r.relation_id LIMIT ?`,
        params,
      );
      return rows.map((row) => ({
        id: row.relation_id,
        fromId: row.source_task_id ?? row.source_content_id!,
        toId: row.target_task_id ?? row.target_content_id!,
        type: row.kind as WorkRelationKind,
        ...(row.reason ? { reason: row.reason } : {}),
      }));
    }, "read");
  }

  /** Bounded, indexed projection of content-to-content relation graph. */
  async contentGraph(
    access: PlatformActor,
    options: {
      projectId?: string;
      kinds?: WorkRelationKind[];
      includeIsolated?: boolean;
      includeArchived?: boolean;
      focusContentId?: string;
      limit?: number;
    } = {},
  ) {
    const actor = await this.authorize(access);
    if (options.projectId) requireId(options.projectId, "项目标识");
    if (options.focusContentId) requireId(options.focusContentId, "内容标识");
    if (options.kinds) {
      if (
        !Array.isArray(options.kinds) ||
        options.kinds.length > WORK_RELATION_KINDS.length ||
        options.kinds.some((k) => !WORK_RELATION_KINDS.includes(k))
      ) {
        throw new PlatformStorageError("invalid", "关联类型过滤无效。");
      }
    }
    const limit = options.limit ?? 120;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 300) {
      throw new PlatformStorageError("invalid", "图谱节点数量上限必须在 1 到 300 之间。");
    }
    const edgeLimit = Math.min(limit * 4, 1000);
    const includeArchived = Boolean(options.includeArchived);
    const includeIsolated = Boolean(options.includeIsolated);
    const uniqueKinds = options.kinds?.length
      ? [...new Set(options.kinds)]
      : null;

    return this.transaction(async (q) => {
      if (options.projectId) {
        await this.assertProjectReader(q, actor, options.projectId);
      }
      if (options.focusContentId) {
        const focusEp = await this.workEndpoint(
          q,
          actor,
          options.focusContentId,
          false,
        );
        if (focusEp.kind !== "content") {
          throw new PlatformStorageError("invalid", "图谱聚焦目标必须是资料对象。");
        }
      }

      const personalForeground =
        actor.kind === "agent"
          ? await this.isPersonalForegroundScope(q, actor)
          : false;
      const sameAudience = (col: string) =>
        `NOT EXISTS (SELECT 1 FROM project_members sm WHERE sm.tenant_id=r.tenant_id AND sm.project_id=? AND NOT EXISTS (SELECT 1 FROM project_members tm WHERE tm.tenant_id=r.tenant_id AND tm.project_id=${col} AND tm.principal_id=sm.principal_id)) AND NOT EXISTS (SELECT 1 FROM project_members tm WHERE tm.tenant_id=r.tenant_id AND tm.project_id=${col} AND NOT EXISTS (SELECT 1 FROM project_members sm WHERE sm.tenant_id=r.tenant_id AND sm.project_id=? AND sm.principal_id=tm.principal_id))`;

      const buildEdgeQuery = (
        focusDirection: "all" | "out" | "in",
      ): { sql: string; params: Scalar[] } => {
        const params: Scalar[] = [actor.tenantId];
        let edgeWhere =
          "r.tenant_id=? AND r.source_content_id IS NOT NULL AND r.target_content_id IS NOT NULL";
        if (focusDirection === "out" && options.focusContentId) {
          edgeWhere = "r.tenant_id=? AND r.source_content_id=? AND r.target_content_id IS NOT NULL";
          params.push(options.focusContentId);
        } else if (focusDirection === "in" && options.focusContentId) {
          edgeWhere = "r.tenant_id=? AND r.target_content_id=? AND r.source_content_id IS NOT NULL";
          params.push(options.focusContentId);
        }
        edgeWhere +=
          " AND sc.deleted_at IS NULL AND sc.availability='available' AND tc.deleted_at IS NULL AND tc.availability='available'";
        if (!includeArchived) {
          edgeWhere += " AND sc.archived_at IS NULL AND tc.archived_at IS NULL";
        }
        if (options.projectId) {
          edgeWhere += " AND (sc.project_id=? OR tc.project_id=?)";
          params.push(options.projectId, options.projectId);
        }
        if (uniqueKinds) {
          edgeWhere += ` AND r.kind IN (${uniqueKinds.map(() => "?").join(",")})`;
          params.push(...uniqueKinds);
        }
        edgeWhere +=
          " AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.tenant_id=r.tenant_id AND pm.project_id=sc.project_id AND pm.principal_id=?) AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.tenant_id=r.tenant_id AND pm.project_id=tc.project_id AND pm.principal_id=?)";
        params.push(actor.principalId, actor.principalId);
        if (actor.kind === "agent") {
          if (personalForeground) {
            edgeWhere += ` AND ${sameAudience("sc.project_id")} AND ${sameAudience("tc.project_id")}`;
            params.push(
              actor.scopeProjectId!,
              actor.scopeProjectId!,
              actor.scopeProjectId!,
              actor.scopeProjectId!,
            );
          } else {
            edgeWhere += " AND sc.project_id=? AND tc.project_id=?";
            params.push(actor.scopeProjectId!, actor.scopeProjectId!);
          }
        }
        const orderClause =
          focusDirection === "all"
            ? "ORDER BY r.updated_at DESC, r.relation_id DESC"
            : "ORDER BY r.relation_id DESC";
        params.push(edgeLimit + 1);
        return {
          sql: `SELECT r.relation_id,r.source_content_id,r.target_content_id,r.kind,r.reason,
                       r.created_by_actant_id,r.created_at,r.updated_at,
                       sc.project_id AS source_project_id,tc.project_id AS target_project_id
                FROM work_relations r
                JOIN content_entries sc ON sc.tenant_id=r.tenant_id AND sc.content_id=r.source_content_id
                JOIN content_entries tc ON tc.tenant_id=r.tenant_id AND tc.content_id=r.target_content_id
                JOIN projects sp ON sp.tenant_id=r.tenant_id AND sp.project_id=sc.project_id AND sp.deleted_at IS NULL
                JOIN projects tp ON tp.tenant_id=r.tenant_id AND tp.project_id=tc.project_id AND tp.deleted_at IS NULL
                WHERE ${edgeWhere}
                ${orderClause} LIMIT ?`,
          params,
        };
      };

      type GraphEdgeRow = {
        relation_id: string;
        source_content_id: string;
        target_content_id: string;
        kind: string;
        reason: string | null;
        created_by_actant_id: string;
        created_at: string;
        updated_at: string;
        source_project_id: string;
        target_project_id: string;
      };

      let fetchedEdges: GraphEdgeRow[];
      let edgeOverflow = false;
      if (options.focusContentId) {
        const outQuery = buildEdgeQuery("out");
        const inQuery = buildEdgeQuery("in");
        const [outRows, inRows] = await Promise.all([
          q.all<GraphEdgeRow>(outQuery.sql, outQuery.params),
          q.all<GraphEdgeRow>(inQuery.sql, inQuery.params),
        ]);
        const byId = new Map<string, GraphEdgeRow>();
        for (const row of [...outRows, ...inRows]) byId.set(row.relation_id, row);
        const merged = [...byId.values()].sort(
          (a, b) =>
            b.updated_at.localeCompare(a.updated_at) ||
            b.relation_id.localeCompare(a.relation_id),
        );
        edgeOverflow =
          outRows.length > edgeLimit ||
          inRows.length > edgeLimit ||
          merged.length > edgeLimit;
        fetchedEdges = merged.slice(0, edgeLimit);
      } else {
        const allQuery = buildEdgeQuery("all");
        const rawEdges = await q.all<GraphEdgeRow>(allQuery.sql, allQuery.params);
        edgeOverflow = rawEdges.length > edgeLimit;
        fetchedEdges = rawEdges.slice(0, edgeLimit);
      }

      let truncated = edgeOverflow;
      const selectedIds: string[] = [];
      const selectedSet = new Set<string>();
      const trySelectNode = (contentId: string): boolean => {
        if (selectedSet.has(contentId)) return true;
        if (selectedIds.length >= limit) {
          truncated = true;
          return false;
        }
        selectedSet.add(contentId);
        selectedIds.push(contentId);
        return true;
      };
      if (options.focusContentId) {
        trySelectNode(options.focusContentId);
      }
      for (const edge of fetchedEdges) {
        const sourceIncluded = trySelectNode(edge.source_content_id);
        const targetIncluded = trySelectNode(edge.target_content_id);
        if (!sourceIncluded || !targetIncluded) {
          truncated = true;
        }
      }

      const edges = fetchedEdges
        .filter(
          (edge) =>
            selectedSet.has(edge.source_content_id) &&
            selectedSet.has(edge.target_content_id),
        )
        .map((edge) => ({
          id: edge.relation_id,
          fromId: edge.source_content_id,
          toId: edge.target_content_id,
          type: edge.kind as WorkRelationKind,
          ...(edge.reason ? { reason: edge.reason } : {}),
          createdByActantId: edge.created_by_actant_id,
          createdAt: edge.created_at,
          updatedAt: edge.updated_at,
        }));

      if (includeIsolated && selectedIds.length < limit) {
        const { fromWhere, values } = await this.contentFilter(q, actor, {
          ...(options.projectId ? { projectId: options.projectId } : {}),
          availability: "available",
          archived: includeArchived ? "all" : "exclude",
        });
        const extraLimit = Math.min(301, limit + 1);
        const candidateRows = await q.all<{ content_id: string }>(
          `SELECT c.content_id ${fromWhere} ORDER BY c.updated_at DESC, c.content_id DESC LIMIT ?`,
          [...values, extraLimit],
        );
        for (const row of candidateRows) {
          if (selectedSet.has(row.content_id)) continue;
          if (selectedIds.length >= limit) {
            truncated = true;
            break;
          }
          selectedSet.add(row.content_id);
          selectedIds.push(row.content_id);
        }
        if (candidateRows.length >= extraLimit && selectedIds.length >= limit) {
          truncated = true;
        }
      }

      const degreeById = new Map<string, number>();
      const pairKeys = new Set<string>();
      for (const edge of edges) {
        degreeById.set(edge.fromId, (degreeById.get(edge.fromId) ?? 0) + 1);
        degreeById.set(edge.toId, (degreeById.get(edge.toId) ?? 0) + 1);
        const pair =
          edge.fromId < edge.toId
            ? `${edge.fromId}:${edge.toId}`
            : `${edge.toId}:${edge.fromId}`;
        pairKeys.add(pair);
      }

      const fetchedNodes = new Map<string, ContentRow>();
      for (let i = 0; i < selectedIds.length; i += 200) {
        const chunk = selectedIds.slice(i, i + 200);
        const rows = await q.all<ContentRow & Row>(
          `SELECT ${CONTENT_ROW_COLUMNS}
           FROM content_entries c
           JOIN app_instances i ON i.tenant_id=c.tenant_id AND i.app_id=c.app_id AND i.instance_id=c.instance_id
           WHERE c.tenant_id=? AND c.content_id IN (${chunk.map(() => "?").join(",")}) AND c.deleted_at IS NULL`,
          [actor.tenantId, ...chunk],
        );
        for (const row of rows) {
          const normalized = normalizeContentRow(row);
          fetchedNodes.set(normalized.content_id, normalized);
        }
      }

      const nodes = selectedIds.flatMap((id) => {
        const row = fetchedNodes.get(id);
        if (!row) return [];
        return [
          {
            id: row.content_id,
            projectId: row.project_id,
            kind: row.kind,
            appId: row.app_id,
            ...(row.source_app_id ? { sourceAppId: row.source_app_id } : {}),
            title: row.title,
            ...(row.preview_excerpt ? { previewExcerpt: row.preview_excerpt } : {}),
            revision: row.revision,
            updatedAt: row.updated_at,
            archived: Boolean(row.archived_at),
            starred: Boolean(row.starred_at),
            pinned: Boolean(row.pinned_at),
            inScope: !options.projectId || row.project_id === options.projectId,
            degree: degreeById.get(row.content_id) ?? 0,
          },
        ];
      });

      return {
        nodes,
        edges,
        stats: {
          displayedNodes: nodes.length,
          displayedEdges: edges.length,
          displayedPairs: pairKeys.size,
          truncated,
          scopeProjectId: options.projectId ?? null,
        },
      };
    }, "read");
  }

  private async contentFilter(
    q: Query,
    actor: ResolvedActor,
    options: ContentFilter,
    order?: "live-updated",
  ): Promise<{ fromWhere: string; values: Scalar[] }> {
    if (options.projectId) requireId(options.projectId, "项目标识");
    if (options.contentIds !== undefined) {
      if (
        !Array.isArray(options.contentIds) ||
        options.contentIds.length < 1 ||
        options.contentIds.length > 50 ||
        new Set(options.contentIds).size !== options.contentIds.length
      )
        throw new PlatformStorageError("invalid", "内容标识筛选无效。");
      for (const id of options.contentIds) requireId(id, "内容标识");
    }
    if (options.appObjectIds !== undefined) {
      if (
        !options.appId ||
        !Array.isArray(options.appObjectIds) ||
        options.appObjectIds.length < 1 ||
        options.appObjectIds.length > 50 ||
        new Set(options.appObjectIds).size !== options.appObjectIds.length
      )
        throw new PlatformStorageError("invalid", "应用对象标识筛选无效。");
      for (const id of options.appObjectIds) requireId(id, "应用对象标识");
    }
    if (options.appId) requireAppId(options.appId);
    if (options.appIds !== undefined) {
      if (
        options.appId !== undefined ||
        !Array.isArray(options.appIds) ||
        options.appIds.length < 1 ||
        options.appIds.length > 16 ||
        new Set(options.appIds).size !== options.appIds.length
      )
        throw new PlatformStorageError("invalid", "应用筛选无效。");
      for (const appId of options.appIds) requireAppId(appId);
    }
    if (
      options.kind !== undefined &&
      (typeof options.kind !== "string" ||
        options.kind.length < 1 ||
        options.kind.length > 80)
    )
      throw new PlatformStorageError("invalid", "内容类型无效。");
    if (options.kinds !== undefined) {
      if (
        options.kind !== undefined ||
        !Array.isArray(options.kinds) ||
        options.kinds.length < 1 ||
        options.kinds.length > 16 ||
        new Set(options.kinds).size !== options.kinds.length ||
        options.kinds.some(
          (kind) => typeof kind !== "string" || !kind || kind.length > 80,
        )
      )
        throw new PlatformStorageError("invalid", "内容类型筛选无效。");
    }
    if (
      options.availability !== undefined &&
      (typeof options.availability !== "string" ||
        options.availability.length < 1 ||
        options.availability.length > 80)
    )
      throw new PlatformStorageError("invalid", "内容可用性筛选无效。");
    if (
      options.query !== undefined &&
      (typeof options.query !== "string" || options.query.length > 200)
    )
      throw new PlatformStorageError("invalid", "目录搜索内容无效。");
    const grant = this.collaboratorOf(actor);
    if (grant) {
      this.assertCollaboratorScope(grant, "docs:read");
      await this.assertCollaboratorAgentExecutor(q, actor, grant);
      if (options.projectId !== undefined) {
        const rows = await q.all<{
          kind: string;
          owner_principal_id: string | null;
        }>(
          "SELECT p.kind,p.owner_principal_id FROM project_members m JOIN projects p ON p.tenant_id=m.tenant_id AND p.project_id=m.project_id WHERE m.tenant_id=? AND m.project_id=? AND m.principal_id=? AND p.deleted_at IS NULL",
          [actor.tenantId, options.projectId, grant.ownerPrincipalId],
        );
        const proj = rows[0];
        if (!proj) throw new PlatformStorageError("forbidden", "无权访问这个项目。");
        if (proj.kind === "project") {
          if (
            !this.collaboratorProjectAllowed(grant, options.projectId) &&
            grant.unfiledDocAccess === "none"
          )
            throw new PlatformStorageError("forbidden", "协作者无权访问这个项目。");
        } else if (
          proj.kind === "desk" &&
          proj.owner_principal_id === grant.ownerPrincipalId
        ) {
          if (grant.unfiledDocAccess === "none")
            throw new PlatformStorageError("forbidden", "协作者无权读取未归项目资料。");
        } else {
          throw new PlatformStorageError("forbidden", "协作者无权访问该空间资料。");
        }
      }
    } else if (actor.kind === "agent") {
      await this.assertProjectReader(q, actor, actor.scopeProjectId!);
      if (options.projectId !== undefined)
        await this.assertAgentInputScope(q, actor, options.projectId, false);
    }
    if (options.includeDeleted && !options.contentIds)
      throw new PlatformStorageError(
        "invalid",
        "仅按指定标识读取时可包含已清理资料。",
      );
    const values: Scalar[] = [
      actor.tenantId,
      grant ? grant.ownerPrincipalId : actor.principalId,
    ];
    const deletedClause = options.includeDeleted
      ? "(c.deleted_at IS NULL OR c.availability='deleted')"
      : "c.deleted_at IS NULL";
    let where = `c.tenant_id=? AND m.principal_id=? AND ${deletedClause} AND p.deleted_at IS NULL`;
    if (grant) {
      const grantWhere = this.collaboratorContentWhere(grant, "p", "c");
      if (!grantWhere) {
        where += " AND 1=0";
      } else {
        where += ` AND ${grantWhere.sql}`;
        values.push(...grantWhere.values);
      }
    } else if (actor.kind === "agent") {
      const source = (
        await q.all<{
          kind: string;
          archived_at: string | null;
          deleted_at: string | null;
        }>(
          "SELECT kind,archived_at,deleted_at FROM projects WHERE tenant_id=? AND project_id=?",
          [actor.tenantId, actor.scopeProjectId!],
        )
      )[0];
      if (
        !actor.runtimeTaskRun &&
        source &&
        ["desk", "inbox", "dialogue"].includes(source.kind) &&
        !source.archived_at &&
        !source.deleted_at
      ) {
        // Match the already established personal-input object authorization.
        // Filter both audience set differences before pagination and counts;
        // project inputs and scheduled work still remain project-bound.
        where += " AND " + this.equalAudienceConditions("p").join(" AND ");
        values.push(actor.scopeProjectId!, actor.scopeProjectId!);
      } else {
        where += " AND c.project_id=?";
        values.push(actor.scopeProjectId!);
      }
    }
    if (options.projectId) {
      where += " AND c.project_id=?";
      values.push(options.projectId);
    }
    if (options.contentIds) {
      where += ` AND c.content_id IN (${options.contentIds.map(() => "?").join(",")})`;
      values.push(...options.contentIds);
    }
    if (options.appObjectIds) {
      where += ` AND c.app_object_id IN (${options.appObjectIds.map(() => "?").join(",")})`;
      values.push(...options.appObjectIds);
    }
    if (options.appId) {
      where += " AND c.app_id=?";
      values.push(options.appId);
    }
    if (options.appIds) {
      where += ` AND c.app_id IN (${options.appIds.map(() => "?").join(",")})`;
      values.push(...options.appIds);
    }
    if (options.sourceAppId) {
      requireAppId(options.sourceAppId);
      where += " AND c.source_app_id=?";
      values.push(options.sourceAppId);
    }
    if (options.kind) {
      where += " AND c.kind=?";
      values.push(options.kind);
    }
    if (options.kinds) {
      where += ` AND c.kind IN (${options.kinds.map(() => "?").join(",")})`;
      values.push(...options.kinds);
    }
    if (options.availability) {
      where += " AND c.availability=?";
      values.push(options.availability);
    }
    const archivedMode = options.archived ?? "exclude";
    if (
      archivedMode !== "exclude" &&
      archivedMode !== "only" &&
      archivedMode !== "all"
    )
      throw new PlatformStorageError("invalid", "归档筛选参数无效。");
    if (archivedMode === "exclude") {
      where += options.includeDeleted
        ? " AND (c.archived_at IS NULL OR c.availability='deleted')"
        : " AND c.archived_at IS NULL";
    } else if (archivedMode === "only") {
      where += " AND c.archived_at IS NOT NULL";
    }
    if (options.pinnedOnly) where += " AND c.pinned_at IS NOT NULL";
    if (options.starredOnly) where += " AND c.starred_at IS NOT NULL";
    for (const word of options.query?.trim().split(/\s+/u).filter(Boolean) ??
      []) {
      where +=
        this.backend.kind === "postgres"
          ? " AND POSITION(LOWER(?) IN LOWER(c.title))>0"
          : " AND instr(lower(c.title),lower(?))>0";
      values.push(word);
    }
    // A mixed app/kind OR can otherwise choose a multi-index scan and sort
    // the entire result. Drive this specific live keyset page from its index.
    const index = order === "live-updated" && this.backend.kind === "sqlite"
      ? " INDEXED BY " + (options.projectId ? "content_project_live_by_updated" : "content_live_by_updated")
      : "";
    const join = index ? "CROSS JOIN" : "JOIN";
    return {
      fromWhere: `FROM content_entries c${index} ${join} app_instances i ON i.tenant_id=c.tenant_id AND i.instance_id=c.instance_id AND i.app_id=c.app_id ${join} project_members m ON m.tenant_id=c.tenant_id AND m.project_id=c.project_id ${join} projects p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id WHERE ${where}`,
      values,
    };
  }

  private assertValidTimestamp(value: string, label: string) {
    if (!Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value)
      throw new PlatformStorageError("invalid", `${label}无效。`);
  }

  async listContent(
    access: PlatformActor,
    options: ContentFilter & {
      sort?: ContentOrder;
      limit?: number;
      before?: { key: string; contentId: string };
    } = {},
  ): Promise<ContentRow[]> {
    const actor = await this.authorize(access);
    const limit = options.limit ?? 50;
    const sort = options.sort ?? "updated";
    const archivedMode = options.archived ?? "exclude";
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new PlatformStorageError("invalid", "分页大小无效。");
    if (!["updated", "created", "title", "archived", "size"].includes(sort))
      throw new PlatformStorageError("invalid", "内容排序无效。");
    return this.transaction(async (q) => {
      const { fromWhere, values } = await this.contentFilter(q, actor, options);
      if (options.before) requireId(options.before.contentId, "游标标识");

      // Default live updated view shows pinned items first via two separate
      // indexed keyset seeks, avoiding temporary B-Tree sorts on NULLs.
      if (
        sort === "updated" &&
        archivedMode === "exclude" &&
        !options.pinnedOnly &&
        !options.starredOnly
      ) {
        const beforeKey = options.before?.key;
        const rows: Array<ContentRow & Row> = [];
        if (beforeKey === undefined || beforeKey.startsWith("pinned:")) {
          let pinnedWhere = `${fromWhere} AND c.pinned_at IS NOT NULL`;
          const pinnedValues = [...values];
          if (beforeKey !== undefined) {
            const parts = beforeKey.slice("pinned:".length).split("|");
            if (parts.length !== 2)
              throw new PlatformStorageError("invalid", "内容游标无效。");
            const [pinnedAt, updatedAt] = parts as [string, string];
            this.assertValidTimestamp(pinnedAt, "内容游标");
            this.assertValidTimestamp(updatedAt, "内容游标");
            pinnedWhere +=
              " AND (c.pinned_at<? OR (c.pinned_at=? AND (c.updated_at<? OR (c.updated_at=? AND c.content_id<?))))";
            pinnedValues.push(
              pinnedAt,
              pinnedAt,
              updatedAt,
              updatedAt,
              options.before!.contentId,
            );
          }
          pinnedValues.push(limit);
          const pinned = await q.all<ContentRow & Row>(
            `SELECT ${CONTENT_ROW_COLUMNS} ${pinnedWhere} ORDER BY c.pinned_at DESC,c.updated_at DESC,c.content_id DESC LIMIT ?`,
            pinnedValues,
          );
          rows.push(...pinned);
        }
        if (rows.length < limit) {
          let unpinnedWhere = `${fromWhere} AND c.pinned_at IS NULL`;
          const unpinnedValues = [...values];
          if (beforeKey !== undefined && !beforeKey.startsWith("pinned:")) {
            this.assertValidTimestamp(beforeKey, "内容游标");
            unpinnedWhere +=
              " AND (c.updated_at<? OR (c.updated_at=? AND c.content_id<?))";
            unpinnedValues.push(beforeKey, beforeKey, options.before!.contentId);
          }
          unpinnedValues.push(limit - rows.length);
          const unpinned = await q.all<ContentRow & Row>(
            `SELECT ${CONTENT_ROW_COLUMNS} ${unpinnedWhere} ORDER BY c.updated_at DESC,c.content_id DESC LIMIT ?`,
            unpinnedValues,
          );
          rows.push(...unpinned);
        }
        return rows.map(normalizeContentRow);
      }

      if (
        sort === "updated" &&
        archivedMode === "exclude" &&
        options.starredOnly
      ) {
        let starredWhere = `${fromWhere} AND c.starred_at IS NOT NULL`;
        const starredValues = [...values];
        if (options.before) {
          const beforeKey = options.before.key.startsWith("starred:")
            ? options.before.key.slice("starred:".length)
            : options.before.key;
          const parts = beforeKey.split("|");
          if (parts.length !== 2)
            throw new PlatformStorageError("invalid", "内容游标无效。");
          const [starredAt, updatedAt] = parts as [string, string];
          this.assertValidTimestamp(starredAt, "内容游标");
          this.assertValidTimestamp(updatedAt, "内容游标");
          starredWhere +=
            " AND (c.starred_at<? OR (c.starred_at=? AND (c.updated_at<? OR (c.updated_at=? AND c.content_id<?))))";
          starredValues.push(
            starredAt,
            starredAt,
            updatedAt,
            updatedAt,
            options.before.contentId,
          );
        }
        starredValues.push(limit);
        const rows = await q.all<ContentRow & Row>(
          `SELECT ${CONTENT_ROW_COLUMNS} ${starredWhere} ORDER BY c.starred_at DESC,c.updated_at DESC,c.content_id DESC LIMIT ?`,
          starredValues,
        );
        return rows.map(normalizeContentRow);
      }

      if (sort === "size") {
        let sizeWhere = fromWhere;
        const sizeValues = [...values];
        if (options.before) {
          const parts = options.before.key.split("|");
          const byteLength = Number(parts[0]);
          const timeKey = parts[1] ?? "";
          if (
            parts.length !== 2 ||
            !Number.isSafeInteger(byteLength) ||
            byteLength < 0
          )
            throw new PlatformStorageError("invalid", "内容游标无效。");
          this.assertValidTimestamp(timeKey, "内容游标");
          const timeField =
            archivedMode === "only" ? "c.archived_at" : "c.updated_at";
          sizeWhere += ` AND (c.byte_length<? OR (c.byte_length=? AND (${timeField}<? OR (${timeField}=? AND c.content_id<?))))`;
          sizeValues.push(
            byteLength,
            byteLength,
            timeKey,
            timeKey,
            options.before.contentId,
          );
        }
        const timeField =
          archivedMode === "only" ? "c.archived_at" : "c.updated_at";
        sizeValues.push(limit);
        const rows = await q.all<ContentRow & Row>(
          `SELECT ${CONTENT_ROW_COLUMNS} ${sizeWhere} ORDER BY c.byte_length DESC,${timeField} DESC,c.content_id DESC LIMIT ?`,
          sizeValues,
        );
        return rows.map(normalizeContentRow);
      }

      const field =
        sort === "title"
          ? this.backend.kind === "postgres"
            ? 'c.title COLLATE "C"'
            : "c.title COLLATE BINARY"
          : sort === "created"
            ? "c.created_at"
            : sort === "archived"
              ? "c.archived_at"
              : options.pinnedOnly
                ? "c.pinned_at"
                : "c.updated_at";
      const direction = sort === "title" ? "ASC" : "DESC";
      const comparison = sort === "title" ? ">" : "<";
      let pageWhere =
        sort === "archived"
          ? `${fromWhere} AND c.archived_at IS NOT NULL`
          : fromWhere;
      const pageValues = [...values];
      if (options.before) {
        if (
          typeof options.before.key !== "string" ||
          !options.before.key ||
          options.before.key.length > 180
        )
          throw new PlatformStorageError("invalid", "内容游标无效。");
        if (sort !== "title")
          this.assertValidTimestamp(options.before.key, "内容游标");
        pageWhere += ` AND (${field}${comparison}? OR (${field}=? AND c.content_id${comparison}?))`;
        pageValues.push(
          options.before.key,
          options.before.key,
          options.before.contentId,
        );
      }
      pageValues.push(limit);
      const rows = await q.all<ContentRow & Row>(
        `SELECT ${CONTENT_ROW_COLUMNS} ${pageWhere} ORDER BY ${field} ${direction},c.content_id ${direction} LIMIT ?`,
        pageValues,
      );
      return rows.map(normalizeContentRow);
    }, "read");
  }

  /** Exact delivered versions are the intersection of a committed Platform
   * receipt and its immutable content event. Neither the current catalog head
   * nor model-authored reply text can reconstruct the version delivered then.
   * Content events paired with receipts are durable history, not a disposable
   * delivery queue; only outbox delivery metadata may change.
   */
  /** Resolve a locator only after the current destination grant has been
   * checked by the owning service. Never trust a client-provided input ID. */
  async objectCreationInput(
    access: PlatformActor,
    kind: "content" | "project" | "task",
    objectId: string,
    commandId?: string,
  ) {
    const actor = await this.authorize(access);
    if (actor.kind !== "human" || this.collaboratorOf(actor)) return null;
    const operations =
      kind === "task"
        ? ["create-task"]
        : kind === "project"
          ? ["create-project", "create-project-for-content"]
          : ["record-content", "refresh-content"];
    return this.transaction(async (q) => {
      const row = (
        await q.all<{ runtime_input_id: string; operation: string }>(
          commandId
            ? "SELECT runtime_input_id,operation FROM command_receipts WHERE tenant_id=? AND command_id=? AND result_ref=? AND runtime_input_id IS NOT NULL"
            : objectOriginSql(kind),
          commandId
            ? [actor.tenantId, commandId, objectId]
            : [actor.tenantId, objectId],
        )
      )[0];
      return row && operations.includes(row.operation)
        ? row.runtime_input_id
        : null;
    }, "read");
  }

  /** Host-only join on an already authorized input window. Cap every seek
   * before joining destination heads, including inputs with many receipts.
   * No bodies, membership lists, task histories or inferred text links. */
  async objectReceipts(
    access: PlatformActor,
    inputs: readonly string[],
    after?: { committedAt: string; commandId: string },
  ): Promise<ObjectReceiptRow[]> {
    const actor = await this.authorize(access);
    if (
      !inputs.length ||
      inputs.length > 50 ||
      new Set(inputs).size !== inputs.length ||
      (after && inputs.length !== 1)
    )
      throw new PlatformStorageError("invalid", "对象来源范围无效。");
    // Collaborators use their own per-resource grants. A chat-only bearer
    // cannot inherit the owner's task/project membership from this projection.
    if (actor.kind !== "human" || this.collaboratorOf(actor)) return [];
    const values: Scalar[] = [];
    const seeks = inputs.map((input) => {
      requireId(input, "输入标识");
      values.push(actor.tenantId, input);
      if (after) values.push(after.committedAt, after.commandId);
      return `SELECT * FROM (SELECT tenant_id,runtime_input_id,command_id,committed_at,operation,result_ref
        FROM command_receipts WHERE tenant_id=? AND runtime_input_id=?
          ${after ? "AND (committed_at,command_id)>(?,?)" : ""}
          AND operation IN ('create-project','create-project-for-content','create-task','record-content','create-routine')
        ORDER BY committed_at,command_id LIMIT 17) receipt_page`;
    });
    values.push(actor.principalId,actor.principalId);
    return this.transaction(
      async (q) =>
        q.all<ObjectReceiptRow & Row>(
          `SELECT r.command_id,r.runtime_input_id,r.committed_at,r.operation,
        CASE WHEN m.principal_id IS NOT NULL THEN r.result_ref END AS result_ref,
        CASE WHEN m.principal_id IS NOT NULL THEN COALESCE(t.title,c.title,${routineColumn(this.backend.kind==="postgres","a","title")},p.title) END AS title,
        CASE WHEN m.principal_id IS NOT NULL THEN COALESCE(t.revision,a.revision,p.revision) END AS revision,
        CASE WHEN m.principal_id IS NOT NULL THEN p.archived_at END AS archived_at,
        CASE WHEN m.principal_id IS NOT NULL THEN t.assignee_id END AS assignee_id,
        CASE WHEN m.principal_id IS NOT NULL THEN t.execution END AS execution,
        CASE WHEN m.principal_id IS NOT NULL THEN t.delivery END AS delivery
       FROM (${seeks.join(" UNION ALL ")}) r
       LEFT JOIN tasks t ON r.operation='create-task' AND t.tenant_id=r.tenant_id
          AND t.task_id=r.result_ref AND t.deleted_at IS NULL
       LEFT JOIN content_entries c ON r.operation='record-content' AND c.tenant_id=r.tenant_id
          AND c.content_id=r.result_ref AND c.deleted_at IS NULL AND c.availability='available'
       LEFT JOIN app_private_store a ON r.operation='create-routine' AND a.tenant_id=r.tenant_id
          AND a.principal_id=? AND a.app_id='morphz.routines' AND a.scope_key='rules' AND a.store_key=r.result_ref
       LEFT JOIN projects p ON p.tenant_id=r.tenant_id AND p.deleted_at IS NULL
          AND p.project_id=CASE WHEN r.operation IN ('create-project','create-project-for-content')
            THEN r.result_ref WHEN r.operation='create-routine' AND p.archived_at IS NULL
            THEN ${routineColumn(this.backend.kind==="postgres","a","projectId")} ELSE COALESCE(t.project_id,c.project_id) END
       LEFT JOIN project_members m ON m.tenant_id=p.tenant_id AND m.project_id=p.project_id AND m.principal_id=?
       ORDER BY r.runtime_input_id,r.committed_at,r.command_id`,
          values,
        ),
      "read",
    );
  }

  async contentDeliveries(
    access: PlatformActor,
    options: {
      inputIds: string[];
      limit?: number;
      after?: { committedAt: string; commandId: string };
    },
  ): Promise<ContentDeliveryRow[]> {
    const actor = await this.authorize(access);
    if (
      !Array.isArray(options.inputIds) ||
      options.inputIds.length < 1 ||
      options.inputIds.length > 50 ||
      new Set(options.inputIds).size !== options.inputIds.length
    )
      throw new PlatformStorageError("invalid", "交付输入范围无效。");
    for (const inputId of options.inputIds) requireId(inputId, "输入标识");
    const limit = options.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new PlatformStorageError("invalid", "交付分页大小无效。");
    if (options.after) {
      requireId(options.after.commandId, "交付游标标识");
      if (
        !Number.isFinite(Date.parse(options.after.committedAt)) ||
        new Date(options.after.committedAt).toISOString() !==
          options.after.committedAt
      )
        throw new PlatformStorageError("invalid", "交付游标无效。");
    }
    const eventValue = (key: string) =>
      this.backend.kind === "postgres"
        ? `(o.payload::jsonb ->> '${key}')`
        : `json_extract(o.payload,'$.${key}')`;
    return this.transaction(async (q) => {
      if (actor.kind === "agent")
        await this.assertProjectReader(q, actor, actor.scopeProjectId!);
      const values: Scalar[] = [
        actor.principalId,
        actor.principalId,
        actor.tenantId,
        ...options.inputIds,
      ];
      let after = "";
      if (options.after) {
        after =
          " AND (r.committed_at>? OR (r.committed_at=? AND r.command_id>?))";
        values.push(
          options.after.committedAt,
          options.after.committedAt,
          options.after.commandId,
        );
      }
      const scoped =
        actor.kind === "agent" ? " AND c.project_id=? AND sp.project_id=?" : "";
      if (actor.kind === "agent")
        values.push(actor.scopeProjectId!, actor.scopeProjectId!);
      values.push(limit);
      return q.all<ContentDeliveryRow & Row>(
        `SELECT r.command_id,r.operation,r.runtime_input_id,
           ${eventValue("projectId")} AS source_project_id,
           c.content_id,c.project_id,c.app_id,c.app_object_id,c.kind,c.title,c.availability,
           ${eventValue("observedVersionRef")} AS version_ref,
           r.committed_at
         FROM command_receipts r
         JOIN outbox o ON o.tenant_id=r.tenant_id AND o.event_id=r.command_id
           AND o.aggregate_kind='content' AND o.aggregate_id=r.result_ref
         JOIN content_entries c ON c.tenant_id=r.tenant_id AND c.content_id=r.result_ref
           AND (c.deleted_at IS NULL OR c.availability='deleted')
         JOIN app_instances i ON i.tenant_id=c.tenant_id AND i.instance_id=c.instance_id
           AND i.app_id=c.app_id AND i.state='active'
         JOIN project_members cm ON cm.tenant_id=c.tenant_id
           AND cm.project_id=c.project_id AND cm.principal_id=?
         JOIN projects cp ON cp.tenant_id=c.tenant_id AND cp.project_id=c.project_id
           AND cp.deleted_at IS NULL
         JOIN project_members sm ON sm.tenant_id=r.tenant_id
           AND sm.project_id=${eventValue("projectId")} AND sm.principal_id=?
         JOIN projects sp ON sp.tenant_id=sm.tenant_id AND sp.project_id=sm.project_id
           AND sp.deleted_at IS NULL
         WHERE r.tenant_id=? AND r.runtime_input_id IN (${options.inputIds.map(() => "?").join(",")})
           AND ((r.operation='record-content' AND o.event_kind='content.recorded')
             OR (r.operation='refresh-content' AND o.event_kind='content.refreshed'))
           AND c.instance_id=${eventValue("instanceId")}
           AND c.app_object_id=${eventValue("objectId")}
           ${after}${scoped}
         ORDER BY r.committed_at,r.command_id LIMIT ?`,
        values,
      );
    }, "read");
  }

  async contentCounts(
    access: PlatformActor,
    options: ContentFilter = {},
  ): Promise<
    Array<{ projectId: string; count: number; latestActivityAt: string }>
  > {
    const actor = await this.authorize(access);
    return this.transaction(async (q) => {
      const { fromWhere, values } = await this.contentFilter(q, actor, options);
      const rows = await q.all<
        {
          project_id: string;
          item_count: number | string;
          latest_activity_at: string;
        } & Row
      >(
        `SELECT c.project_id,COUNT(*) AS item_count,MAX(c.updated_at) AS latest_activity_at ${fromWhere} GROUP BY c.project_id ORDER BY c.project_id`,
        values,
      );
      return rows.map((row) => ({
        projectId: row.project_id,
        count: safeInteger(row.item_count, "内容数量"),
        latestActivityAt: row.latest_activity_at,
      }));
    }, "read");
  }

  /** Search the authorized catalog's titles, not app-owned original bodies.
   * Count, page and catalog revision come from one database snapshot so a
   * Client never sees a count for content it is not allowed to list.
   */
  async searchContentTitles(
    access: PlatformActor,
    options: ContentFilter & { limit: number; offset: number },
  ): Promise<{
    rows: Array<ContentRow & { project_title: string }>;
    total: number;
    catalogVersion: number;
  }> {
    const actor = await this.authorize(access);
    if (
      !Number.isSafeInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > 50 ||
      !Number.isSafeInteger(options.offset) ||
      options.offset < 0 ||
      options.offset > 10000 ||
      !options.query?.trim()
    )
      throw new PlatformStorageError("invalid", "搜索分页或关键词无效。");
    return this.transaction(async (q) => {
      if (options.projectId) {
        const grant = this.collaboratorOf(actor);
        if (actor.kind === "agent" && grant)
          await this.assertCollaboratorContentProjectAllowed(q, actor, grant, options.projectId, false);
        else await this.assertProjectReader(q, actor, options.projectId);
      }
      const { fromWhere, values } = await this.contentFilter(q, actor, options);
      const count = await q.all<{ count: number | string } & Row>(
        `SELECT COUNT(*) AS count ${fromWhere}`,
        values,
      );
      const rows = await q.all<ContentRow & { project_title: string } & Row>(
        `SELECT ${CONTENT_ROW_COLUMNS},p.title AS project_title ${fromWhere} ORDER BY c.updated_at DESC,c.content_id DESC LIMIT ? OFFSET ?`,
        [...values, options.limit, options.offset],
      );
      const head = await q.all<{ revision: number | string } & Row>(
        "SELECT revision FROM navigation_heads WHERE tenant_id=?",
        [actor.tenantId],
      );
      return {
        rows: rows.map((row) => ({
          ...normalizeContentRow(row),
          project_title: row.project_title,
        })),
        total: safeInteger(count[0]?.count ?? 0, "内容数量"),
        catalogVersion: safeInteger(head[0]?.revision ?? 0, "目录修订"),
      };
    }, "read");
  }

  private async assertViewApplication(
    q: Query,
    actor: ResolvedActor,
    projectId: string,
    appId: string,
    packageVersion: string,
  ) {
    requireAppId(appId);
    if (!/^\d+\.\d+\.\d+$/.test(packageVersion))
      throw new PlatformStorageError("invalid", "应用版本无效。");
    if (
      (
        await q.all(
          "SELECT 1 AS present FROM cognitive_app_versions WHERE tenant_id=? AND app_id=? AND version=?",
          [actor.tenantId, appId, packageVersion],
        )
      ).length
    )
      throw new PlatformStorageError(
        "forbidden",
        "认知应用必须通过精确绑定的领域窗口入口打开。",
      );
    if (
      builtinViewApps.some(
        (app) => app.id === appId && app.version === packageVersion,
      )
    )
      return;
    const installed = await q.all(
      `SELECT 1 AS present FROM app_ui_packages p
       JOIN app_installations i ON i.tenant_id=p.tenant_id AND i.app_id=p.app_id
       JOIN project_members m ON m.tenant_id=p.tenant_id AND m.project_id=? AND m.principal_id=p.installed_by_principal_id
       WHERE p.tenant_id=? AND p.app_id=? AND p.package_version=? AND i.state='active'`,
      [projectId, actor.tenantId, appId, packageVersion],
    );
    if (!installed.length)
      throw new PlatformStorageError("not_found", "应用版本未在这个项目安装。");
  }

  private async viewRow(
    q: Query,
    actor: ResolvedActor,
    viewId: string,
    forUpdate = false,
  ): Promise<AppViewRow> {
    const lock =
      forUpdate && this.backend.kind === "postgres" ? " FOR UPDATE" : "";
    const row = (
      await q.all<AppViewRow & Row>(
        `SELECT view_id,project_id,app_id,package_version,state_json,revision,status,created_at,updated_at FROM app_view_instances WHERE tenant_id=? AND owner_principal_id=? AND view_id=?${lock}`,
        [actor.tenantId, actor.principalId, viewId],
      )
    )[0];
    if (!row)
      throw new PlatformStorageError("not_found", "应用窗口不存在或无权访问。");
    await this.assertMember(q, actor, row.project_id, false);
    return row;
  }

  /** UI windows belong to a Human and project, never to an App data route.
   * A real Agent acting on an accepted Human chat may discover that Human's
   * windows only in its original project. A background run has no UI mandate.
   */
  async listAppViews(access: PlatformActor): Promise<ApplicationInstance[]> {
    const actor = await this.authorize(access);
    if (
      actor.kind !== "human" &&
      (actor.kind !== "agent" ||
        !actor.runtimeInputId ||
        !actor.initiatingHumanActantId ||
        actor.runtimeTaskRun)
    )
      throw new PlatformStorageError("forbidden", "只有本人可以恢复应用窗口。");
    return this.transaction(async (q) => {
      if (actor.kind === "agent")
        await this.assertMember(q, actor, actor.scopeProjectId!, false);
      const builtin = builtinViewApps
        .map(() => "(v.app_id=? AND v.package_version=?)")
        .join(" OR ");
      const rows = await q.all<AppViewRow & Row>(
        `SELECT v.view_id,v.project_id,v.app_id,v.package_version,v.state_json,v.revision,v.status,v.created_at,v.updated_at
         FROM app_view_instances v
         JOIN project_members m ON m.tenant_id=v.tenant_id AND m.project_id=v.project_id AND m.principal_id=?
         JOIN projects pr ON pr.tenant_id=v.tenant_id AND pr.project_id=v.project_id
         WHERE v.tenant_id=? AND v.owner_principal_id=? AND v.status='open'
           ${actor.kind === "agent" ? "AND v.project_id=?" : ""}
           AND pr.archived_at IS NULL AND pr.deleted_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM cognitive_app_view_bindings b
             WHERE b.tenant_id=v.tenant_id AND b.view_id=v.view_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM cognitive_app_versions cv
             WHERE cv.tenant_id=v.tenant_id AND cv.app_id=v.app_id AND cv.version=v.package_version
           )
           AND (${builtin} OR EXISTS (
             SELECT 1 FROM app_ui_packages p
             JOIN app_installations i ON i.tenant_id=p.tenant_id AND i.app_id=p.app_id
             JOIN project_members installer ON installer.tenant_id=p.tenant_id AND installer.project_id=v.project_id AND installer.principal_id=p.installed_by_principal_id
             WHERE p.tenant_id=v.tenant_id AND p.app_id=v.app_id AND p.package_version=v.package_version AND i.state='active'
           ))
         ORDER BY v.created_at,v.view_id LIMIT 101`,
        [
          actor.principalId,
          actor.tenantId,
          actor.principalId,
          ...(actor.kind === "agent" ? [actor.scopeProjectId!] : []),
          ...builtinViewApps.flatMap((app) => [app.id, app.version]),
        ],
      );
      if (rows.length > 100)
        throw new PlatformStorageError(
          "conflict",
          "打开的应用窗口超过 100 个，请先关闭部分窗口。",
        );
      return rows.map(appView);
    }, "read");
  }

  /** Callers hold the target row FOR UPDATE (or rely on transaction locks) so a
   * concurrent cognitive bind cannot slip between this check and a legacy mutation. */
  private async assertNoCognitiveViewBinding(
    q: Query,
    actor: ResolvedActor,
    viewId: string,
  ) {
    if (
      (
        await q.all(
          "SELECT 1 AS present FROM cognitive_app_view_bindings WHERE tenant_id=? AND view_id=?",
          [actor.tenantId, viewId],
        )
      ).length
    )
      throw new PlatformStorageError(
        "forbidden",
        "领域窗口必须通过精确绑定修订的认知应用接口修改。",
      );
  }

  async launchAppView(
    access: PlatformActor,
    request: {
      commandId: string;
      projectId: string;
      appId: string;
      packageVersion: string;
      state: Record<string, unknown>;
      now?: string;
    },
  ): Promise<ApplicationInstance> {
    const actor = await this.authorize(access);
    if (
      actor.kind !== "human" &&
      (actor.kind !== "agent" ||
        !actor.runtimeInputId ||
        !actor.initiatingHumanActantId ||
        actor.runtimeTaskRun ||
        actor.scopeProjectId !== request.projectId)
    )
      throw new PlatformStorageError("forbidden", "只有本人可以打开应用窗口。");
    requireId(request.commandId, "操作标识");
    requireId(request.projectId, "项目标识");
    const state = viewNavigationState(request.appId, request.state);
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      if (this.backend.kind === "postgres" && actor.kind === "human") {
        const lockRows = await q.all<{ allowed: number }>(
          `SELECT 1 AS allowed,
             pg_advisory_xact_lock(hashtextextended(?, 0)) AS cmd_locked,
             pg_advisory_xact_lock(hashtextextended(?, 0)) AS owner_locked,
             pg_advisory_xact_lock(hashtextextended(?, 0)) AS slot_locked
           FROM project_members m
           JOIN projects p ON p.tenant_id=m.tenant_id AND p.project_id=m.project_id
           WHERE m.tenant_id=? AND m.project_id=? AND m.principal_id=?
             AND p.deleted_at IS NULL AND p.archived_at IS NULL
           FOR SHARE OF m,p`,
          [
            `${actor.tenantId}:${request.commandId}`,
            JSON.stringify([
              "cognitive-registry/v1",
              "view-owner",
              actor.tenantId,
              actor.principalId,
            ]),
            `${actor.tenantId}:${actor.principalId}:${request.projectId}:${request.appId}:${request.packageVersion}`,
            actor.tenantId,
            request.projectId,
            actor.principalId,
          ],
        );
        if (!lockRows.length)
          throw new PlatformStorageError("forbidden", "无权访问这个项目。");
        requireAppId(request.appId);
        if (!/^\d+\.\d+\.\d+$/.test(request.packageVersion))
          throw new PlatformStorageError("invalid", "应用版本无效。");
        const isBuiltin = builtinViewApps.some(
          (app) =>
            app.id === request.appId && app.version === request.packageVersion,
        );
        type LaunchSnap = {
          retiring: boolean;
          is_cognitive_version: boolean;
          app_available: boolean;
          receipt_hash: string | null;
          receipt_ref: string | null;
          existing_row: AppViewRow | string | null;
          has_cognitive_binding: boolean;
          open_count: number | string;
        };
        const snap = (
          await q.all<LaunchSnap & Row>(
            `WITH locked AS (
               SELECT view_id,project_id,app_id,package_version,state_json,revision,status,created_at,updated_at
               FROM app_view_instances
               WHERE tenant_id=? AND owner_principal_id=? AND project_id=? AND app_id=? AND package_version=?
               FOR UPDATE
             )
             SELECT
               EXISTS(SELECT 1 FROM project_retirements WHERE tenant_id=? AND project_id=?) AS retiring,
               EXISTS(SELECT 1 FROM cognitive_app_versions WHERE tenant_id=? AND app_id=? AND version=?) AS is_cognitive_version,
               (? = 1 OR EXISTS(
                 SELECT 1 FROM app_ui_packages p
                 JOIN app_installations i ON i.tenant_id=p.tenant_id AND i.app_id=p.app_id
                 JOIN project_members m ON m.tenant_id=p.tenant_id AND m.project_id=? AND m.principal_id=p.installed_by_principal_id
                 WHERE p.tenant_id=? AND p.app_id=? AND p.package_version=? AND i.state='active'
               )) AS app_available,
               (SELECT request_hash FROM command_receipts WHERE tenant_id=? AND command_id=?) AS receipt_hash,
               (SELECT result_ref FROM command_receipts WHERE tenant_id=? AND command_id=?) AS receipt_ref,
               (SELECT row_to_json(locked) FROM locked LIMIT 1) AS existing_row,
               EXISTS(
                 SELECT 1 FROM cognitive_app_view_bindings b
                 JOIN locked v ON b.tenant_id=? AND b.view_id=v.view_id
               ) AS has_cognitive_binding,
               (SELECT COUNT(*) FROM app_view_instances WHERE tenant_id=? AND owner_principal_id=? AND status='open') AS open_count`,
            [
              actor.tenantId,
              actor.principalId,
              request.projectId,
              request.appId,
              request.packageVersion,
              actor.tenantId,
              request.projectId,
              actor.tenantId,
              request.appId,
              request.packageVersion,
              isBuiltin ? 1 : 0,
              request.projectId,
              actor.tenantId,
              request.appId,
              request.packageVersion,
              actor.tenantId,
              request.commandId,
              actor.tenantId,
              request.commandId,
              actor.tenantId,
              actor.tenantId,
              actor.principalId,
            ],
          )
        )[0]!;
        if (snap.retiring)
          throw new PlatformStorageError(
            "conflict",
            "项目正在归档或删除，暂不能继续写入。",
          );
        if (snap.is_cognitive_version)
          throw new PlatformStorageError(
            "forbidden",
            "认知应用必须通过精确绑定的领域窗口入口打开。",
          );
        if (!snap.app_available)
          throw new PlatformStorageError(
            "not_found",
            "应用版本未在这个项目安装。",
          );
        if (snap.receipt_hash !== null && snap.receipt_hash !== hash)
          throw new PlatformStorageError(
            "conflict",
            "这个操作标识已经用于另一项请求。",
          );
        const existing =
          typeof snap.existing_row === "string"
            ? (JSON.parse(snap.existing_row) as AppViewRow)
            : (snap.existing_row ?? undefined);
        if (existing && snap.has_cognitive_binding)
          throw new PlatformStorageError(
            "forbidden",
            "领域窗口必须通过精确绑定修订的认知应用接口修改。",
          );
        if (snap.receipt_ref !== null) {
          return appView(
            existing && snap.receipt_ref === existing.view_id
              ? existing
              : await this.viewRow(q, actor, snap.receipt_ref),
          );
        }
        if (
          (!existing || existing.status === "closed") &&
          safeInteger(snap.open_count, "应用窗口数量") >= 100
        )
          throw new PlatformStorageError(
            "conflict",
            "打开的应用窗口已达上限，请先关闭部分窗口。",
          );
        let committedRow: AppViewRow;
        const channel = postgresCommitChannel(this.backend.schema);
        if (existing) {
          const nextCreatedAt =
            existing.status === "closed" ? now : existing.created_at;
          const merged = viewNavigationState(request.appId, {
            ...(request.appId === "morphz.reader" &&
            Object.hasOwn(state, "artifactId")
              ? {}
              : JSON.parse(existing.state_json)),
            ...state,
          });
          const mergedJson = JSON.stringify(merged);
          await q.all(
            `WITH updated AS (
               UPDATE app_view_instances
               SET status='open',state_json=?,revision=revision+1,created_at=?,updated_at=?
               WHERE tenant_id=? AND view_id=?
               RETURNING view_id
             ),
             logged AS (
               INSERT INTO command_receipts(tenant_id,command_id,request_hash,actor_principal_id,actor_actant_id,runtime_input_id,operation,result_ref,committed_at)
               SELECT ?,?,?,?,?,?,?,?,?
               FROM updated
               RETURNING 1
             ),
             notify AS (
               SELECT pg_notify(?, ?) FROM logged
             )
             SELECT (SELECT COUNT(*) FROM updated) AS changed, (SELECT COUNT(*) FROM notify) AS notified`,
            [
              mergedJson,
              nextCreatedAt,
              now,
              actor.tenantId,
              existing.view_id,
              actor.tenantId,
              request.commandId,
              hash,
              actor.principalId,
              actor.actantId,
              actor.runtimeInputId,
              "launch-app-view",
              existing.view_id,
              now,
              channel,
              postgresSqlCommitToken(q, this.sqlChanges),
            ],
          );
          committedRow = {
            view_id: existing.view_id,
            project_id: existing.project_id,
            app_id: existing.app_id,
            package_version: existing.package_version,
            state_json: mergedJson,
            revision: safeInteger(existing.revision, "应用窗口修订") + 1,
            status: "open",
            created_at: nextCreatedAt,
            updated_at: now,
          };
        } else {
          const viewId = request.commandId;
          const stateJson = JSON.stringify(state);
          await q.all(
            `WITH inserted AS (
               INSERT INTO app_view_instances(tenant_id,view_id,owner_principal_id,project_id,app_id,package_version,state_json,revision,status,created_at,updated_at)
               VALUES(?,?,?,?,?,?,?,1,?,?,?)
               RETURNING view_id
             ),
             logged AS (
               INSERT INTO command_receipts(tenant_id,command_id,request_hash,actor_principal_id,actor_actant_id,runtime_input_id,operation,result_ref,committed_at)
               SELECT ?,?,?,?,?,?,?,?,?
               FROM inserted
               RETURNING 1
             ),
             notify AS (
               SELECT pg_notify(?, ?) FROM logged
             )
             SELECT (SELECT COUNT(*) FROM inserted) AS changed, (SELECT COUNT(*) FROM notify) AS notified`,
            [
              actor.tenantId,
              viewId,
              actor.principalId,
              request.projectId,
              request.appId,
              request.packageVersion,
              stateJson,
              "open",
              now,
              now,
              actor.tenantId,
              request.commandId,
              hash,
              actor.principalId,
              actor.actantId,
              actor.runtimeInputId,
              "launch-app-view",
              viewId,
              now,
              channel,
              postgresSqlCommitToken(q, this.sqlChanges),
            ],
          );
          committedRow = {
            view_id: viewId,
            project_id: request.projectId,
            app_id: request.appId,
            package_version: request.packageVersion,
            state_json: stateJson,
            revision: 1,
            status: "open",
            created_at: now,
            updated_at: now,
          };
        }
        markSqlCommitNotified(q);
        return appView(committedRow);
      }
      await this.assertMember(q, actor, request.projectId);
      await this.assertViewApplication(
        q,
        actor,
        request.projectId,
        request.appId,
        request.packageVersion,
      );
      const earlier = await this.replay(q, actor, request.commandId, hash);
      if (this.backend.kind === "postgres") {
        await q.all(
          "SELECT pg_advisory_xact_lock(hashtextextended(?, 0)), pg_advisory_xact_lock(hashtextextended(?, 0))",
          [
            JSON.stringify([
              "cognitive-registry/v1",
              "view-owner",
              actor.tenantId,
              actor.principalId,
            ]),
            `${actor.tenantId}:${actor.principalId}:${request.projectId}:${request.appId}:${request.packageVersion}`,
          ],
        );
      } else {
        await this.cognitiveRegistry(q, actor).lockOwnViewCapacity();
      }
      const existing = (
        await q.all<AppViewRow & Row>(
          `SELECT view_id,project_id,app_id,package_version,state_json,revision,status,created_at,updated_at FROM app_view_instances WHERE tenant_id=? AND owner_principal_id=? AND project_id=? AND app_id=? AND package_version=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [
            actor.tenantId,
            actor.principalId,
            request.projectId,
            request.appId,
            request.packageVersion,
          ],
        )
      )[0];
      if (existing)
        await this.assertNoCognitiveViewBinding(q, actor, existing.view_id);
      if (earlier) return appView(await this.viewRow(q, actor, earlier));
      let viewId: string;
      let committedRow: AppViewRow;
      if (existing) {
        viewId = existing.view_id;
        if (existing.status === "closed") {
          const count = (
            await q.all<{ count: number | string }>(
              "SELECT COUNT(*) AS count FROM app_view_instances WHERE tenant_id=? AND owner_principal_id=? AND status='open'",
              [actor.tenantId, actor.principalId],
            )
          )[0];
          if (safeInteger(count?.count ?? 0, "应用窗口数量") >= 100)
            throw new PlatformStorageError(
              "conflict",
              "打开的应用窗口已达上限，请先关闭部分窗口。",
            );
        }
        const nextCreatedAt =
          existing.status === "closed" ? now : existing.created_at;
        const merged = viewNavigationState(request.appId, {
          // Opening a Reader original is a new location, not a partial edit
          // of the previously opened book's chapter or immutable version.
          ...(request.appId === "morphz.reader" && Object.hasOwn(state, "artifactId")
            ? {}
            : JSON.parse(existing.state_json)),
          ...state,
        });
        const mergedJson = JSON.stringify(merged);
        await q.change(
          "UPDATE app_view_instances SET status='open',state_json=?,revision=revision+1,created_at=?,updated_at=? WHERE tenant_id=? AND view_id=?",
          [mergedJson, nextCreatedAt, now, actor.tenantId, viewId],
        );
        committedRow = {
          view_id: viewId,
          project_id: existing.project_id,
          app_id: existing.app_id,
          package_version: existing.package_version,
          state_json: mergedJson,
          revision: safeInteger(existing.revision, "应用窗口修订") + 1,
          status: "open",
          created_at: nextCreatedAt,
          updated_at: now,
        };
      } else {
        viewId = request.commandId;
        const count = (
          await q.all<{ count: number | string }>(
            "SELECT COUNT(*) AS count FROM app_view_instances WHERE tenant_id=? AND owner_principal_id=? AND status='open'",
            [actor.tenantId, actor.principalId],
          )
        )[0];
        if (safeInteger(count?.count ?? 0, "应用窗口数量") >= 100)
          throw new PlatformStorageError(
            "conflict",
            "打开的应用窗口已达上限，请先关闭部分窗口。",
          );
        const stateJson = JSON.stringify(state);
        await q.change(
          "INSERT INTO app_view_instances(tenant_id,view_id,owner_principal_id,project_id,app_id,package_version,state_json,revision,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?,?)",
          [
            actor.tenantId,
            viewId,
            actor.principalId,
            request.projectId,
            request.appId,
            request.packageVersion,
            stateJson,
            "open",
            now,
            now,
          ],
        );
        committedRow = {
          view_id: viewId,
          project_id: request.projectId,
          app_id: request.appId,
          package_version: request.packageVersion,
          state_json: stateJson,
          revision: 1,
          status: "open",
          created_at: now,
          updated_at: now,
        };
      }
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "launch-app-view",
        viewId,
        now,
        actor.runtimeInputId,
        false,
      );
      return appView(committedRow);
    });
  }

  async changeAppView(
    access: PlatformActor,
    request: {
      commandId: string;
      viewId: string;
      expectedRevision: number;
      state?: Record<string, unknown>;
      close?: true;
      now?: string;
    },
  ): Promise<ApplicationInstance> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有本人可以修改应用窗口。");
    requireId(request.commandId, "操作标识");
    requireId(request.viewId, "应用窗口标识");
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1 ||
      !!request.close === (request.state !== undefined)
    )
      throw new PlatformStorageError("invalid", "应用窗口操作无效。");
    const hash = fingerprint({ actor, ...request, now: undefined });
    const now = request.now ?? new Date().toISOString();
    return this.transaction(async (q) => {
      if (this.backend.kind === "postgres") {
        const row = (
          await q.all<AppViewRow & Row>(
            `SELECT v.view_id,v.project_id,v.app_id,v.package_version,v.state_json,v.revision,v.status,v.created_at,v.updated_at,
               pg_advisory_xact_lock(hashtextextended(?, 0)) AS cmd_locked
             FROM app_view_instances v
             WHERE v.tenant_id=? AND v.owner_principal_id=? AND v.view_id=?
             FOR UPDATE`,
            [
              `${actor.tenantId}:${request.commandId}`,
              actor.tenantId,
              actor.principalId,
              request.viewId,
            ],
          )
        )[0];
        if (!row)
          throw new PlatformStorageError("not_found", "应用窗口不存在或无权访问。");
        const snap = (
          await q.all<
            {
              member_allowed: boolean;
              receipt_hash: string | null;
              receipt_ref: string | null;
              has_cognitive_binding: boolean;
            } & Row
          >(
            `SELECT
               EXISTS(
                 SELECT 1 FROM project_members m
                 JOIN projects p ON p.tenant_id=m.tenant_id AND p.project_id=m.project_id
                 WHERE m.tenant_id=? AND m.project_id=? AND m.principal_id=?
                   AND p.deleted_at IS NULL AND p.archived_at IS NULL
               ) AS member_allowed,
               (SELECT request_hash FROM command_receipts WHERE tenant_id=? AND command_id=?) AS receipt_hash,
               (SELECT result_ref FROM command_receipts WHERE tenant_id=? AND command_id=?) AS receipt_ref,
               EXISTS(
                 SELECT 1 FROM cognitive_app_view_bindings WHERE tenant_id=? AND view_id=?
               ) AS has_cognitive_binding`,
            [
              actor.tenantId,
              row.project_id,
              actor.principalId,
              actor.tenantId,
              request.commandId,
              actor.tenantId,
              request.commandId,
              actor.tenantId,
              request.viewId,
            ],
          )
        )[0]!;
        if (!snap.member_allowed)
          throw new PlatformStorageError("forbidden", "无权访问这个项目。");
        const state =
          request.state === undefined
            ? undefined
            : viewNavigationState(row.app_id, request.state);
        if (snap.receipt_hash !== null && snap.receipt_hash !== hash)
          throw new PlatformStorageError(
            "conflict",
            "这个操作标识已经用于另一项请求。",
          );
        if (snap.has_cognitive_binding)
          throw new PlatformStorageError(
            "forbidden",
            "领域窗口必须通过精确绑定修订的认知应用接口修改。",
          );
        if (snap.receipt_ref !== null)
          return appView(
            snap.receipt_ref === row.view_id
              ? row
              : await this.viewRow(q, actor, snap.receipt_ref),
          );
        if (
          row.status !== "open" ||
          safeInteger(row.revision, "应用窗口修订") !== request.expectedRevision
        )
          throw new PlatformStorageError(
            "conflict",
            "应用窗口已变化，请刷新后重试。",
          );
        const nextStateJson =
          state === undefined ? row.state_json : JSON.stringify(state);
        const nextStatus: "open" | "closed" = request.close ? "closed" : "open";
        const channel = postgresCommitChannel(this.backend.schema);
        const written = (
          await q.all<{ changed: number | string; notified: number | string }>(
            `WITH updated AS (
               UPDATE app_view_instances
               SET state_json=?,status=?,revision=revision+1,updated_at=?
               WHERE tenant_id=? AND owner_principal_id=? AND view_id=? AND revision=? AND status='open'
               RETURNING view_id
             ),
             logged AS (
               INSERT INTO command_receipts(tenant_id,command_id,request_hash,actor_principal_id,actor_actant_id,runtime_input_id,operation,result_ref,committed_at)
               SELECT ?,?,?,?,?,?,?,?,?
               FROM updated
               RETURNING 1
             ),
             notify AS (
               SELECT pg_notify(?, ?) FROM logged
             )
             SELECT (SELECT COUNT(*) FROM updated) AS changed, (SELECT COUNT(*) FROM notify) AS notified`,
            [
              nextStateJson,
              nextStatus,
              now,
              actor.tenantId,
              actor.principalId,
              request.viewId,
              request.expectedRevision,
              actor.tenantId,
              request.commandId,
              hash,
              actor.principalId,
              actor.actantId,
              actor.runtimeInputId,
              request.close ? "close-app-view" : "save-app-view",
              request.viewId,
              now,
              channel,
              postgresSqlCommitToken(q, this.sqlChanges),
            ],
          )
        )[0]!;
        if (Number(written.changed) !== 1)
          throw new PlatformStorageError(
            "conflict",
            "应用窗口已变化，请刷新后重试。",
          );
        markSqlCommitNotified(q);
        return appView({
          view_id: row.view_id,
          project_id: row.project_id,
          app_id: row.app_id,
          package_version: row.package_version,
          state_json: nextStateJson,
          revision: request.expectedRevision + 1,
          status: nextStatus,
          created_at: row.created_at,
          updated_at: now,
        });
      }
      const row = await this.viewRow(q, actor, request.viewId, true);
      const state =
        request.state === undefined
          ? undefined
          : viewNavigationState(row.app_id, request.state);
      const earlier = await this.replay(q, actor, request.commandId, hash);
      await this.assertNoCognitiveViewBinding(q, actor, request.viewId);
      if (earlier) return appView(await this.viewRow(q, actor, earlier));
      if (
        row.status !== "open" ||
        safeInteger(row.revision, "应用窗口修订") !== request.expectedRevision
      )
        throw new PlatformStorageError(
          "conflict",
          "应用窗口已变化，请刷新后重试。",
        );
      const nextStateJson =
        state === undefined ? row.state_json : JSON.stringify(state);
      const nextStatus: "open" | "closed" = request.close ? "closed" : "open";
      const changed = await q.change(
        "UPDATE app_view_instances SET state_json=?,status=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND owner_principal_id=? AND view_id=? AND revision=? AND status='open'",
        [
          nextStateJson,
          nextStatus,
          now,
          actor.tenantId,
          actor.principalId,
          request.viewId,
          request.expectedRevision,
        ],
      );
      if (changed !== 1)
        throw new PlatformStorageError(
          "conflict",
          "应用窗口已变化，请刷新后重试。",
        );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        request.close ? "close-app-view" : "save-app-view",
        request.viewId,
        now,
        actor.runtimeInputId,
        false,
      );
      return appView({
        view_id: row.view_id,
        project_id: row.project_id,
        app_id: row.app_id,
        package_version: row.package_version,
        state_json: nextStateJson,
        revision: request.expectedRevision + 1,
        status: nextStatus,
        created_at: row.created_at,
        updated_at: now,
      });
    });
  }

  private formatChannelAccountRow(row: {
    account_id: string;
    channel: string;
    external_account_id: string;
    display_name: string;
    owner_peer_id: string | null;
    claim_code_hash: string | null;
    claim_expires_at: string | null;
    status: string;
    auto_reply: number | string;
    sync_ui_replies: number | string;
    allow_external_peers: number | string;
    allow_groups: number | string;
    conversation_id: string;
    project_id: string;
    revision: number | string;
    last_error: string | null;
    created_at: string;
    updated_at: string;
  }): ChannelAccountView {
    return {
      accountId: row.account_id,
      channel: row.channel as ChannelKind,
      externalAccountId: row.external_account_id,
      displayName: row.display_name,
      ownerPeerId: row.owner_peer_id,
      ownerClaimPending: !row.owner_peer_id && Boolean(row.claim_code_hash),
      claimExpiresAt: row.claim_expires_at,
      status: row.status as ChannelAccountStatus,
      autoReply: safeInteger(row.auto_reply, "自动回复开关") === 1,
      syncUiReplies: safeInteger(row.sync_ui_replies, "端内回传开关") === 1,
      allowExternalPeers: safeInteger(row.allow_external_peers, "外部私聊开关") === 1,
      allowGroups: safeInteger(row.allow_groups, "群聊开关") === 1,
      conversationId: row.conversation_id,
      projectId: row.project_id,
      revision: safeInteger(row.revision, "通道修订"),
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private formatChannelDeliveryRow(row: {
    delivery_id: string;
    account_id: string;
    direction: string;
    external_message_id: string | null;
    runtime_session_id: string | null;
    runtime_input_id: string | null;
    runtime_event_seq: number | string | null;
    origin: string;
    state: string;
    peer_id: string | null;
    delivery_mode: string | null;
    reply_to_message_id: string | null;
    error_class: string | null;
    attempt_count: number | string;
    created_at: string;
    updated_at: string;
  }): ChannelDeliveryView {
    return {
      deliveryId: row.delivery_id,
      accountId: row.account_id,
      direction: row.direction as ChannelDeliveryDirection,
      externalMessageId: row.external_message_id,
      runtimeSessionId: row.runtime_session_id,
      runtimeInputId: row.runtime_input_id,
      runtimeEventSeq: nullableSafeInteger(row.runtime_event_seq, "投递序号"),
      origin: row.origin as ChannelDeliveryOrigin,
      state: row.state as ChannelDeliveryState,
      peerId: row.peer_id,
      deliveryMode: (row.delivery_mode as ChannelOutboundMode | null) ?? null,
      replyToMessageId: row.reply_to_message_id,
      errorClass: row.error_class,
      attemptCount: safeInteger(row.attempt_count, "投递次数"),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private async upsertPrincipalIdentityTx(
    q: Query,
    params: {
      tenantId: string;
      platformPrincipalId: string;
      runtimePrincipalId: string;
      subjectKind:
        | "owner"
        | "member"
        | "family_member"
        | "external_peer"
        | "channel_group";
      providerKind:
        | "local"
        | "team"
        | ChannelKind;
      providerAccountId: string;
      externalSubjectId: string;
      displayName: string | null;
      verifiedBy:
        | "host_bootstrap"
        | "qr_user_info"
        | "claim_code"
        | "manual_owner"
        | "team_operator";
      now: string;
    },
  ): Promise<string> {
    if (this.backend.kind === "postgres")
      await q.all(
        "SELECT pg_advisory_xact_lock(hashtextextended(?, 0)) AS locked",
        [
          `${params.tenantId}:ident:${params.providerKind}:${params.providerAccountId}:${params.externalSubjectId}`,
        ],
      );
    const existing = (
      await q.all<{
        identity_id: string;
        platform_principal_id: string;
        runtime_principal_id: string;
        display_name: string | null;
      }>(
        "SELECT identity_id,platform_principal_id,runtime_principal_id,display_name FROM principal_identities WHERE tenant_id=? AND provider_kind=? AND provider_account_id=? AND external_subject_id=? AND revoked_at IS NULL",
        [
          params.tenantId,
          params.providerKind,
          params.providerAccountId,
          params.externalSubjectId,
        ],
      )
    )[0];
    if (existing) {
      if (
        params.providerKind !== "local" &&
        params.providerKind !== "team" &&
        existing.platform_principal_id !== params.platformPrincipalId
      )
        throw new PlatformStorageError(
          "conflict",
          "该外部通道账号已经绑定到其他用户。",
        );
      if (existing.runtime_principal_id === params.runtimePrincipalId) {
        if (
          params.displayName !== null &&
          existing.display_name !== params.displayName
        ) {
          await q.change(
            "UPDATE principal_identities SET display_name=?,updated_at=? WHERE tenant_id=? AND identity_id=?",
            [params.displayName, params.now, params.tenantId, existing.identity_id],
          );
        }
        return existing.identity_id;
      }
      await q.change(
        "UPDATE principal_identities SET revoked_at=?,updated_at=? WHERE tenant_id=? AND identity_id=? AND revoked_at IS NULL",
        [params.now, params.now, params.tenantId, existing.identity_id],
      );
    }
    const identityId = `ident_${randomUUID().replace(/-/g, "")}`;
    await q.change(
      "INSERT INTO principal_identities(tenant_id,identity_id,platform_principal_id,runtime_principal_id,subject_kind,provider_kind,provider_account_id,external_subject_id,display_name,verified_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      [
        params.tenantId,
        identityId,
        params.platformPrincipalId,
        params.runtimePrincipalId,
        params.subjectKind,
        params.providerKind,
        params.providerAccountId,
        params.externalSubjectId,
        params.displayName,
        params.verifiedBy,
        params.now,
        params.now,
      ],
    );
    return identityId;
  }

  /** Record or update the authenticated Human user's host identity in the ledger. */
  async ensureOwnerBootstrapIdentity(
    access: PlatformActor,
    request: {
      runtimePrincipalId: string;
      providerKind: "local" | "team";
      displayName?: string | null;
      now?: string;
    },
  ): Promise<string> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有用户可以登记主体身份。");
    requireBoundedText(request.runtimePrincipalId, "Runtime 主体标识", 200);
    const now = request.now ?? new Date().toISOString();
    requireIsoTimestamp(now, "时间戳");
    return this.transaction((q) =>
      this.upsertPrincipalIdentityTx(q, {
        tenantId: actor.tenantId,
        platformPrincipalId: actor.principalId,
        runtimePrincipalId: request.runtimePrincipalId,
        subjectKind: "owner",
        providerKind: request.providerKind,
        providerAccountId: "self",
        externalSubjectId: actor.principalId,
        displayName: request.displayName?.slice(0, 180) ?? null,
        verifiedBy:
          request.providerKind === "team" ? "team_operator" : "host_bootstrap",
        now,
      }),
    );
  }

  /** Ensure an active channel account and its named conversation inside the owner's dialogue space. */
  async ensureChannelAccount(
    access: PlatformActor,
    request: {
      channel: ChannelKind;
      externalAccountId: string;
      displayName: string;
      credentialRef: string;
      runtimePrincipalId: string;
      ownerPeerId?: string | null;
      ownerPeerName?: string | null;
      claimCode?: string | null;
      claimExpiresAt?: string | null;
      now?: string;
    },
  ): Promise<ChannelAccountView> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有用户可以绑定消息通道。");
    const channel = channelKindSchema.parse(request.channel);
    requireBoundedText(request.externalAccountId, "外部通道账号标识");
    requireTitle(request.displayName);
    requireBoundedText(request.credentialRef, "凭据索引", 512);
    requireBoundedText(request.runtimePrincipalId, "Runtime 主体标识", 200);
    if (request.ownerPeerId !== undefined && request.ownerPeerId !== null)
      requireBoundedText(request.ownerPeerId, "本人对端标识");
    if (request.claimCode !== undefined && request.claimCode !== null) {
      if (!/^\d{6}$/.test(request.claimCode))
        throw new PlatformStorageError("invalid", "绑定码必须为 6 位数字。");
      if (!request.claimExpiresAt)
        throw new PlatformStorageError("invalid", "绑定码缺少过期时间。");
      requireIsoTimestamp(request.claimExpiresAt, "绑定码过期时间");
    }
    const now = request.now ?? new Date().toISOString();
    requireIsoTimestamp(now, "时间戳");
    const spaces = await this.ensurePersonalSpaces(access);
    const claimCodeHash = request.claimCode
      ? sha256Hex(request.claimCode)
      : null;
    const displayName = request.displayName.trim().slice(0, 180);

    return this.transaction(async (q) => {
      if (this.backend.kind === "postgres")
        await q.all(
          "SELECT pg_advisory_xact_lock(hashtextextended(?, 0)) AS locked",
          [`${actor.tenantId}:channel:${channel}:${request.externalAccountId}`],
        );
      // Inbound gateway frames carry no Platform owner. A shared external
      // account must not resolve to an arbitrary conversation in this tenant.
      const owners = await q.all<{ owner_principal_id: string }>(
        `SELECT owner_principal_id FROM channel_accounts WHERE tenant_id=? AND channel=? AND external_account_id=? AND deleted_at IS NULL LIMIT 2${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
        [actor.tenantId, channel, request.externalAccountId],
      );
      if (owners.some((row) => row.owner_principal_id !== actor.principalId))
        throw new PlatformStorageError(
          "conflict",
          "该外部通道账号已经绑定到其他用户。",
        );
      let ownerIdentityId: string | null = null;
      if (request.ownerPeerId) {
        ownerIdentityId = await this.upsertPrincipalIdentityTx(q, {
          tenantId: actor.tenantId,
          platformPrincipalId: actor.principalId,
          runtimePrincipalId: request.runtimePrincipalId,
          subjectKind: "owner",
          providerKind: channel,
          providerAccountId: request.externalAccountId,
          externalSubjectId: request.ownerPeerId,
          displayName: request.ownerPeerName?.slice(0, 180) ?? displayName,
          verifiedBy: "qr_user_info",
          now,
        });
      }
      const existing = (
        await q.all<{
          account_id: string;
          channel: string;
          external_account_id: string;
          display_name: string;
          owner_identity_id: string | null;
          owner_peer_id: string | null;
          claim_code_hash: string | null;
          claim_expires_at: string | null;
          status: string;
          auto_reply: number | string;
          sync_ui_replies: number | string;
          allow_external_peers: number | string;
          allow_groups: number | string;
          conversation_id: string;
          project_id: string;
          revision: number | string;
          last_error: string | null;
          created_at: string;
          updated_at: string;
        }>(
          "SELECT a.*, c.project_id FROM channel_accounts a JOIN conversations c ON c.tenant_id=a.tenant_id AND c.conversation_id=a.conversation_id WHERE a.tenant_id=? AND a.owner_principal_id=? AND a.channel=? AND a.external_account_id=? AND a.deleted_at IS NULL",
          [
            actor.tenantId,
            actor.principalId,
            channel,
            request.externalAccountId,
          ],
        )
      )[0];

      if (existing) {
        const nextOwnerPeerId = request.ownerPeerId ?? existing.owner_peer_id;
        const nextOwnerIdentityId =
          ownerIdentityId ?? existing.owner_identity_id;
        const nextClaimHash = nextOwnerPeerId
          ? null
          : (claimCodeHash ?? existing.claim_code_hash);
        const nextClaimExpires = nextOwnerPeerId
          ? null
          : (request.claimExpiresAt ?? existing.claim_expires_at);
        const nextRevision = safeInteger(existing.revision, "通道修订") + 1;
        await q.change(
          "UPDATE channel_accounts SET display_name=?,credential_ref=?,owner_identity_id=?,owner_peer_id=?,claim_code_hash=?,claim_expires_at=?,status='connecting',last_error=NULL,revision=?,updated_at=? WHERE tenant_id=? AND account_id=? AND deleted_at IS NULL",
          [
            displayName,
            request.credentialRef,
            nextOwnerIdentityId,
            nextOwnerPeerId,
            nextClaimHash,
            nextClaimExpires,
            nextRevision,
            now,
            actor.tenantId,
            existing.account_id,
          ],
        );
        await q.change(
          "UPDATE conversations SET title=?,revision=revision+1,updated_at=?,archived_at=NULL WHERE tenant_id=? AND conversation_id=?",
          [displayName, now, actor.tenantId, existing.conversation_id],
        );
        if (request.ownerPeerId && nextOwnerIdentityId) {
          const existingBinding = (
            await q.all<{ binding_id: string }>(
              "SELECT binding_id FROM channel_peer_bindings WHERE tenant_id=? AND account_id=? AND scope='owner_dm' AND peer_id=?",
              [actor.tenantId, existing.account_id, request.ownerPeerId],
            )
          )[0];
          if (existingBinding) {
            await q.change(
              "UPDATE channel_peer_bindings SET identity_id=?,runtime_principal_id=?,state='active',updated_at=? WHERE tenant_id=? AND binding_id=?",
              [
                nextOwnerIdentityId,
                request.runtimePrincipalId,
                now,
                actor.tenantId,
                existingBinding.binding_id,
              ],
            );
          } else {
            await q.change(
              "INSERT INTO channel_peer_bindings(tenant_id,binding_id,account_id,scope,peer_id,peer_name,identity_id,runtime_principal_id,conversation_id,project_id,state,created_at,updated_at) VALUES(?,?,?,'owner_dm',?,?,?,?,?,?,'active',?,?)",
              [
                actor.tenantId,
                `bind_${randomUUID().replace(/-/g, "")}`,
                existing.account_id,
                request.ownerPeerId,
                request.ownerPeerName?.slice(0, 180) ?? displayName,
                nextOwnerIdentityId,
                request.runtimePrincipalId,
                existing.conversation_id,
                existing.project_id,
                now,
                now,
              ],
            );
          }
        }
        await this.advanceNavigation(q, actor.tenantId, [
          "conversations",
          "channels",
        ]);
        return this.formatChannelAccountRow({
          ...existing,
          display_name: displayName,
          owner_peer_id: nextOwnerPeerId,
          claim_code_hash: nextClaimHash,
          claim_expires_at: nextClaimExpires,
          status: "connecting",
          last_error: null,
          revision: nextRevision,
          updated_at: now,
        });
      }

      const accountId = `chacc_${randomUUID().replace(/-/g, "")}`;
      const conversationId = `chconv_${randomUUID().replace(/-/g, "")}`;
      await q.change(
        "INSERT INTO conversations(tenant_id,conversation_id,project_id,kind,title,revision,created_at,updated_at) VALUES(?,?,?,'named',?,1,?,?)",
        [
          actor.tenantId,
          conversationId,
          spaces.dialogueId,
          displayName,
          now,
          now,
        ],
      );
      await q.change(
        "INSERT INTO channel_accounts(tenant_id,account_id,owner_principal_id,channel,external_account_id,display_name,credential_ref,owner_identity_id,owner_peer_id,claim_code_hash,claim_expires_at,status,auto_reply,sync_ui_replies,allow_external_peers,allow_groups,conversation_id,revision,last_error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,'connecting',1,1,0,0,?,1,NULL,?,?)",
        [
          actor.tenantId,
          accountId,
          actor.principalId,
          channel,
          request.externalAccountId,
          displayName,
          request.credentialRef,
          ownerIdentityId,
          request.ownerPeerId ?? null,
          request.ownerPeerId ? null : claimCodeHash,
          request.ownerPeerId ? null : (request.claimExpiresAt ?? null),
          conversationId,
          now,
          now,
        ],
      );
      if (request.ownerPeerId && ownerIdentityId) {
        await q.change(
          "INSERT INTO channel_peer_bindings(tenant_id,binding_id,account_id,scope,peer_id,peer_name,identity_id,runtime_principal_id,conversation_id,project_id,state,created_at,updated_at) VALUES(?,?,?,'owner_dm',?,?,?,?,?,?,'active',?,?)",
          [
            actor.tenantId,
            `bind_${randomUUID().replace(/-/g, "")}`,
            accountId,
            request.ownerPeerId,
            request.ownerPeerName?.slice(0, 180) ?? displayName,
            ownerIdentityId,
            request.runtimePrincipalId,
            conversationId,
            spaces.dialogueId,
            now,
            now,
          ],
        );
      }
      await this.advanceNavigation(q, actor.tenantId, [
        "conversations",
        "channels",
      ]);
      return this.formatChannelAccountRow({
        account_id: accountId,
        channel,
        external_account_id: request.externalAccountId,
        display_name: displayName,
        owner_peer_id: request.ownerPeerId ?? null,
        claim_code_hash: request.ownerPeerId ? null : claimCodeHash,
        claim_expires_at: request.ownerPeerId
          ? null
          : (request.claimExpiresAt ?? null),
        status: "connecting",
        auto_reply: 1,
        sync_ui_replies: 1,
        allow_external_peers: 0,
        allow_groups: 0,
        conversation_id: conversationId,
        project_id: spaces.dialogueId,
        revision: 1,
        last_error: null,
        created_at: now,
        updated_at: now,
      });
    });
  }

  /** Host-only atomic owner claim via 6-digit claim code or verified owner confirmation. */
  async claimChannelAccountOwner(
    tenantId: string,
    request: {
      accountId: string;
      peerId: string;
      peerName?: string | null;
      runtimePrincipalId: string;
      verifiedBy: "claim_code" | "manual_owner";
      claimCode?: string;
      expectedRevision?: number;
      now?: string;
    },
  ): Promise<
    | { claimed: true; account: ChannelAccountView }
    | {
        claimed: false;
        reason:
          | "not_found"
          | "already_claimed"
          | "no_claim_pending"
          | "expired"
          | "code_mismatch"
          | "revision_conflict";
      }
  > {
    requireId(tenantId, "租户标识");
    requireBoundedText(request.accountId, "通道账号标识", 128);
    requireBoundedText(request.peerId, "对端标识");
    requireBoundedText(request.runtimePrincipalId, "Runtime 主体标识", 200);
    const now = request.now ?? new Date().toISOString();
    requireIsoTimestamp(now, "时间戳");

    return this.transaction(async (q) => {
      if (this.backend.kind === "postgres")
        await q.all(
          "SELECT pg_advisory_xact_lock(hashtextextended(?, 0)) AS locked",
          [`${tenantId}:claim:${request.accountId}`],
        );
      const row = (
        await q.all<{
          account_id: string;
          owner_principal_id: string;
          channel: string;
          external_account_id: string;
          display_name: string;
          owner_identity_id: string | null;
          owner_peer_id: string | null;
          claim_code_hash: string | null;
          claim_expires_at: string | null;
          status: string;
          auto_reply: number | string;
          sync_ui_replies: number | string;
          allow_external_peers: number | string;
          allow_groups: number | string;
          conversation_id: string;
          project_id: string;
          revision: number | string;
          last_error: string | null;
          created_at: string;
          updated_at: string;
        }>(
          `SELECT a.*, c.project_id FROM channel_accounts a JOIN conversations c ON c.tenant_id=a.tenant_id AND c.conversation_id=a.conversation_id WHERE a.tenant_id=? AND a.account_id=? AND a.deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE OF a" : ""}`,
          [tenantId, request.accountId],
        )
      )[0];
      if (!row) return { claimed: false, reason: "not_found" };
      const currentRevision = safeInteger(row.revision, "通道修订");
      if (
        request.expectedRevision !== undefined &&
        currentRevision !== request.expectedRevision
      )
        return { claimed: false, reason: "revision_conflict" };
      if (row.owner_peer_id) {
        if (row.owner_peer_id === request.peerId) {
          return {
            claimed: true,
            account: this.formatChannelAccountRow(row),
          };
        }
        return { claimed: false, reason: "already_claimed" };
      }
      if (request.verifiedBy === "claim_code") {
        if (!row.claim_code_hash || !row.claim_expires_at)
          return { claimed: false, reason: "no_claim_pending" };
        if (now > row.claim_expires_at)
          return { claimed: false, reason: "expired" };
        if (
          !request.claimCode ||
          !constantTimeSha256Matches(request.claimCode, row.claim_code_hash)
        )
          return { claimed: false, reason: "code_mismatch" };
      }
      const identityId = await this.upsertPrincipalIdentityTx(q, {
        tenantId,
        platformPrincipalId: row.owner_principal_id,
        runtimePrincipalId: request.runtimePrincipalId,
        subjectKind: "owner",
        providerKind: row.channel as ChannelKind,
        providerAccountId: row.external_account_id,
        externalSubjectId: request.peerId,
        displayName: request.peerName?.slice(0, 180) ?? null,
        verifiedBy: request.verifiedBy,
        now,
      });
      const nextRevision = currentRevision + 1;
      await q.change(
        "UPDATE channel_accounts SET owner_identity_id=?,owner_peer_id=?,claim_code_hash=NULL,claim_expires_at=NULL,revision=?,updated_at=? WHERE tenant_id=? AND account_id=? AND deleted_at IS NULL",
        [identityId, request.peerId, nextRevision, now, tenantId, row.account_id],
      );
      const existingBinding = (
        await q.all<{ binding_id: string }>(
          "SELECT binding_id FROM channel_peer_bindings WHERE tenant_id=? AND account_id=? AND scope='owner_dm' AND peer_id=?",
          [tenantId, row.account_id, request.peerId],
        )
      )[0];
      if (existingBinding) {
        await q.change(
          "UPDATE channel_peer_bindings SET peer_name=?,identity_id=?,runtime_principal_id=?,state='active',updated_at=? WHERE tenant_id=? AND binding_id=?",
          [
            request.peerName?.slice(0, 180) ?? null,
            identityId,
            request.runtimePrincipalId,
            now,
            tenantId,
            existingBinding.binding_id,
          ],
        );
      } else {
        await q.change(
          "INSERT INTO channel_peer_bindings(tenant_id,binding_id,account_id,scope,peer_id,peer_name,identity_id,runtime_principal_id,conversation_id,project_id,state,created_at,updated_at) VALUES(?,?,?,'owner_dm',?,?,?,?,?,?,'active',?,?)",
          [
            tenantId,
            `bind_${randomUUID().replace(/-/g, "")}`,
            row.account_id,
            request.peerId,
            request.peerName?.slice(0, 180) ?? null,
            identityId,
            request.runtimePrincipalId,
            row.conversation_id,
            row.project_id,
            now,
            now,
          ],
        );
      }
      await this.advanceNavigation(q, tenantId, ["channels"]);
      return {
        claimed: true,
        account: this.formatChannelAccountRow({
          ...row,
          owner_peer_id: request.peerId,
          claim_code_hash: null,
          claim_expires_at: null,
          revision: nextRevision,
          updated_at: now,
        }),
      };
    });
  }

  /** Authorized owner manual claim with CAS and durable command idempotency. */
  async claimChannelAccountManual(
    access: PlatformActor,
    request: {
      commandId: string;
      accountId: string;
      expectedRevision: number;
      peerId: string;
      peerName?: string;
      runtimePrincipalId: string;
      now?: string;
    },
  ): Promise<ChannelAccountView> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有用户可以绑定通道本人身份。");
    requireId(request.commandId, "操作标识");
    requireBoundedText(request.accountId, "通道账号标识", 128);
    requireBoundedText(request.peerId, "对端标识");
    requireBoundedText(request.runtimePrincipalId, "Runtime 主体标识", 200);
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1
    )
      throw new PlatformStorageError("invalid", "预期修订无效。");
    const now = request.now ?? new Date().toISOString();
    requireIsoTimestamp(now, "时间戳");
    const hash = fingerprint({
      actor: actor.principalId,
      op: "claim-channel-account",
      accountId: request.accountId,
      expectedRevision: request.expectedRevision,
      peerId: request.peerId,
      peerName: request.peerName ?? null,
    });

    const outcome = await this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      const row = (
        await q.all<{
          account_id: string;
          owner_principal_id: string;
          channel: string;
          external_account_id: string;
          display_name: string;
          owner_identity_id: string | null;
          owner_peer_id: string | null;
          claim_code_hash: string | null;
          claim_expires_at: string | null;
          status: string;
          auto_reply: number | string;
          sync_ui_replies: number | string;
          allow_external_peers: number | string;
          allow_groups: number | string;
          conversation_id: string;
          project_id: string;
          revision: number | string;
          last_error: string | null;
          created_at: string;
          updated_at: string;
        }>(
          `SELECT a.*, c.project_id FROM channel_accounts a JOIN conversations c ON c.tenant_id=a.tenant_id AND c.conversation_id=a.conversation_id WHERE a.tenant_id=? AND a.account_id=? AND a.deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE OF a" : ""}`,
          [actor.tenantId, request.accountId],
        )
      )[0];
      if (!row || row.owner_principal_id !== actor.principalId)
        throw new PlatformStorageError("forbidden", "无权操作这个消息通道。");
      if (earlier) return this.formatChannelAccountRow(row);
      const currentRevision = safeInteger(row.revision, "通道修订");
      if (currentRevision !== request.expectedRevision)
        throw new PlatformStorageError(
          "conflict",
          "通道状态已变化，请刷新后重试。",
        );
      if (row.owner_peer_id && row.owner_peer_id !== request.peerId)
        throw new PlatformStorageError("conflict", "通道账号已绑定其他对端账号。");
      const identityId = await this.upsertPrincipalIdentityTx(q, {
        tenantId: actor.tenantId,
        platformPrincipalId: actor.principalId,
        runtimePrincipalId: request.runtimePrincipalId,
        subjectKind: "owner",
        providerKind: row.channel as ChannelKind,
        providerAccountId: row.external_account_id,
        externalSubjectId: request.peerId,
        displayName: request.peerName?.slice(0, 180) ?? null,
        verifiedBy: "manual_owner",
        now,
      });
      const nextRevision = currentRevision + 1;
      await q.change(
        "UPDATE channel_accounts SET owner_identity_id=?,owner_peer_id=?,claim_code_hash=NULL,claim_expires_at=NULL,revision=?,updated_at=? WHERE tenant_id=? AND account_id=? AND revision=? AND deleted_at IS NULL",
        [
          identityId,
          request.peerId,
          nextRevision,
          now,
          actor.tenantId,
          row.account_id,
          currentRevision,
        ],
      );
      const existingBinding = (
        await q.all<{ binding_id: string }>(
          "SELECT binding_id FROM channel_peer_bindings WHERE tenant_id=? AND account_id=? AND scope='owner_dm' AND peer_id=?",
          [actor.tenantId, row.account_id, request.peerId],
        )
      )[0];
      if (existingBinding) {
        await q.change(
          "UPDATE channel_peer_bindings SET peer_name=?,identity_id=?,runtime_principal_id=?,state='active',updated_at=? WHERE tenant_id=? AND binding_id=?",
          [
            request.peerName?.slice(0, 180) ?? null,
            identityId,
            request.runtimePrincipalId,
            now,
            actor.tenantId,
            existingBinding.binding_id,
          ],
        );
      } else {
        await q.change(
          "INSERT INTO channel_peer_bindings(tenant_id,binding_id,account_id,scope,peer_id,peer_name,identity_id,runtime_principal_id,conversation_id,project_id,state,created_at,updated_at) VALUES(?,?,?,'owner_dm',?,?,?,?,?,?,'active',?,?)",
          [
            actor.tenantId,
            `bind_${randomUUID().replace(/-/g, "")}`,
            row.account_id,
            request.peerId,
            request.peerName?.slice(0, 180) ?? null,
            identityId,
            request.runtimePrincipalId,
            row.conversation_id,
            row.project_id,
            now,
            now,
          ],
        );
      }
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "claim-channel-account",
        row.account_id,
        now,
      );
      return this.formatChannelAccountRow({
        ...row,
        owner_peer_id: request.peerId,
        claim_code_hash: null,
        claim_expires_at: null,
        revision: nextRevision,
        updated_at: now,
      });
    });
    return outcome;
  }

  /** Rotate a 6-digit claim code while an account awaits owner binding. */
  async regenerateChannelClaimCode(
    access: PlatformActor,
    request: {
      commandId: string;
      accountId: string;
      expectedRevision: number;
      claimCode: string;
      claimExpiresAt: string;
      now?: string;
    },
  ): Promise<{ account: ChannelAccountView; rotated: boolean }> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有用户可以刷新认领码。");
    requireId(request.commandId, "操作标识");
    requireBoundedText(request.accountId, "通道账号标识", 128);
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1 ||
      !/^\d{6}$/.test(request.claimCode)
    )
      throw new PlatformStorageError("invalid", "认领码参数无效。");
    requireIsoTimestamp(request.claimExpiresAt, "过期时间");
    const now = request.now ?? new Date().toISOString();
    requireIsoTimestamp(now, "时间戳");
    const hash = fingerprint({
      actor: actor.principalId,
      op: "regenerate-channel-claim",
      accountId: request.accountId,
      expectedRevision: request.expectedRevision,
    });
    const claimCodeHash = sha256Hex(request.claimCode);

    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      const row = (
        await q.all<{
          account_id: string;
          owner_principal_id: string;
          channel: string;
          external_account_id: string;
          display_name: string;
          owner_peer_id: string | null;
          claim_code_hash: string | null;
          claim_expires_at: string | null;
          status: string;
          auto_reply: number | string;
          sync_ui_replies: number | string;
          allow_external_peers: number | string;
          allow_groups: number | string;
          conversation_id: string;
          project_id: string;
          revision: number | string;
          last_error: string | null;
          created_at: string;
          updated_at: string;
        }>(
          `SELECT a.*, c.project_id FROM channel_accounts a JOIN conversations c ON c.tenant_id=a.tenant_id AND c.conversation_id=a.conversation_id WHERE a.tenant_id=? AND a.account_id=? AND a.deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE OF a" : ""}`,
          [actor.tenantId, request.accountId],
        )
      )[0];
      if (!row || row.owner_principal_id !== actor.principalId)
        throw new PlatformStorageError("forbidden", "无权操作这个消息通道。");
      if (earlier)
        return { account: this.formatChannelAccountRow(row), rotated: false };
      if (row.owner_peer_id)
        throw new PlatformStorageError(
          "conflict",
          "该通道账号已完成本人认领。",
        );
      const currentRevision = safeInteger(row.revision, "通道修订");
      if (currentRevision !== request.expectedRevision)
        throw new PlatformStorageError(
          "conflict",
          "通道状态已变化，请刷新后重试。",
        );
      const nextRevision = currentRevision + 1;
      await q.change(
        "UPDATE channel_accounts SET claim_code_hash=?,claim_expires_at=?,revision=?,updated_at=? WHERE tenant_id=? AND account_id=? AND revision=? AND deleted_at IS NULL",
        [
          claimCodeHash,
          request.claimExpiresAt,
          nextRevision,
          now,
          actor.tenantId,
          row.account_id,
          currentRevision,
        ],
      );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "regenerate-channel-claim",
        row.account_id,
        now,
      );
      return {
        account: this.formatChannelAccountRow({
          ...row,
          claim_code_hash: claimCodeHash,
          claim_expires_at: request.claimExpiresAt,
          revision: nextRevision,
          updated_at: now,
        }),
        rotated: true,
      };
    });
  }

  /** Bounded keyset-seek list of the authenticated owner's active channel accounts. */
  async listChannelAccounts(
    access: PlatformActor,
    options: {
      limit?: number;
      after?: { updatedAt: string; accountId: string };
    } = {},
  ): Promise<{
    accounts: ChannelAccountView[];
    hasMore: boolean;
    nextCursor: { updatedAt: string; accountId: string } | null;
  }> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有用户可以查看消息通道。");
    const limit = options.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      throw new PlatformStorageError("invalid", "通道分页大小无效。");
    const values: Scalar[] = [actor.tenantId, actor.principalId];
    let cursor = "";
    if (options.after) {
      requireIsoTimestamp(options.after.updatedAt, "游标时间");
      requireBoundedText(options.after.accountId, "游标账号标识", 128);
      cursor =
        " AND (a.updated_at<? OR (a.updated_at=? AND a.account_id<?))";
      values.push(
        options.after.updatedAt,
        options.after.updatedAt,
        options.after.accountId,
      );
    }
    values.push(limit + 1);
    return this.transaction(async (q) => {
      const rows = await q.all<{
        account_id: string;
        channel: string;
        external_account_id: string;
        display_name: string;
        owner_peer_id: string | null;
        claim_code_hash: string | null;
        claim_expires_at: string | null;
        status: string;
        auto_reply: number | string;
        sync_ui_replies: number | string;
        allow_external_peers: number | string;
        allow_groups: number | string;
        conversation_id: string;
        project_id: string;
        revision: number | string;
        last_error: string | null;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT a.*, c.project_id FROM channel_accounts a JOIN conversations c ON c.tenant_id=a.tenant_id AND c.conversation_id=a.conversation_id WHERE a.tenant_id=? AND a.owner_principal_id=? AND a.deleted_at IS NULL${cursor} ORDER BY a.updated_at DESC, a.account_id DESC LIMIT ?`,
        values,
      );
      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      const accounts = slice.map((row) => this.formatChannelAccountRow(row));
      const tail = accounts[accounts.length - 1];
      return {
        accounts,
        hasMore,
        nextCursor:
          hasMore && tail
            ? { updatedAt: tail.updatedAt, accountId: tail.accountId }
            : null,
      };
    }, "read");
  }

  /** Authorized single-account point lookup by accountId or conversationId. */
  async getChannelAccount(
    access: PlatformActor,
    request: { accountId?: string; conversationId?: string },
  ): Promise<ChannelAccountView | null> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有用户可以查看消息通道。");
    if (Boolean(request.accountId) === Boolean(request.conversationId))
      throw new PlatformStorageError("invalid", "请指定唯一的通道查询标识。");
    return this.transaction(async (q) => {
      const rows = request.accountId
        ? await q.all<Record<string, unknown>>(
            "SELECT a.*, c.project_id FROM channel_accounts a JOIN conversations c ON c.tenant_id=a.tenant_id AND c.conversation_id=a.conversation_id WHERE a.tenant_id=? AND a.account_id=? AND a.deleted_at IS NULL",
            [actor.tenantId, request.accountId],
          )
        : await q.all<Record<string, unknown>>(
            "SELECT a.*, c.project_id FROM channel_accounts a JOIN conversations c ON c.tenant_id=a.tenant_id AND c.conversation_id=a.conversation_id WHERE a.tenant_id=? AND a.conversation_id=? AND a.deleted_at IS NULL",
            [actor.tenantId, request.conversationId!],
          );
      const row = rows[0] as
        | (Parameters<PlatformStore["formatChannelAccountRow"]>[0] & {
            owner_principal_id: string;
          })
        | undefined;
      if (!row) return null;
      if (row.owner_principal_id !== actor.principalId)
        throw new PlatformStorageError("forbidden", "无权查看这个消息通道。");
      return this.formatChannelAccountRow(row);
    }, "read");
  }

  /** Update channel settings (displayName, autoReply, syncUiReplies, paused) with CAS. */
  async updateChannelAccountSettings(
    access: PlatformActor,
    request: {
      commandId: string;
      accountId: string;
      expectedRevision: number;
      displayName?: string;
      autoReply?: boolean;
      syncUiReplies?: boolean;
      paused?: boolean;
      now?: string;
    },
  ): Promise<ChannelAccountView & { replayed: boolean }> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有用户可以修改通道设置。");
    requireId(request.commandId, "操作标识");
    requireBoundedText(request.accountId, "通道账号标识", 128);
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1 ||
      (request.displayName === undefined &&
        request.autoReply === undefined &&
        request.syncUiReplies === undefined &&
        request.paused === undefined)
    )
      throw new PlatformStorageError("invalid", "通道更新参数无效。");
    if (request.displayName !== undefined) requireTitle(request.displayName);
    const now = request.now ?? new Date().toISOString();
    requireIsoTimestamp(now, "时间戳");
    const hash = fingerprint({
      actor: actor.principalId,
      op: "update-channel-account",
      accountId: request.accountId,
      expectedRevision: request.expectedRevision,
      displayName: request.displayName ?? null,
      autoReply: request.autoReply ?? null,
      syncUiReplies: request.syncUiReplies ?? null,
      paused: request.paused ?? null,
    });

    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      const row = (
        await q.all<
          Parameters<PlatformStore["formatChannelAccountRow"]>[0] & {
            owner_principal_id: string;
          }
        >(
          `SELECT a.*, c.project_id FROM channel_accounts a JOIN conversations c ON c.tenant_id=a.tenant_id AND c.conversation_id=a.conversation_id WHERE a.tenant_id=? AND a.account_id=? AND a.deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE OF a" : ""}`,
          [actor.tenantId, request.accountId],
        )
      )[0];
      if (!row || row.owner_principal_id !== actor.principalId)
        throw new PlatformStorageError("forbidden", "无权修改这个消息通道。");
      if (earlier)
        return { ...this.formatChannelAccountRow(row), replayed: true };
      const currentRevision = safeInteger(row.revision, "通道修订");
      if (currentRevision !== request.expectedRevision)
        throw new PlatformStorageError(
          "conflict",
          "通道设置已变化，请刷新后重试。",
        );
      const nextDisplayName =
        request.displayName !== undefined
          ? request.displayName.trim().slice(0, 180)
          : row.display_name;
      const nextAutoReply =
        request.autoReply !== undefined
          ? request.autoReply
            ? 1
            : 0
          : safeInteger(row.auto_reply, "自动回复开关");
      const nextSyncUi =
        request.syncUiReplies !== undefined
          ? request.syncUiReplies
            ? 1
            : 0
          : safeInteger(row.sync_ui_replies, "端内回传开关");
      const nextStatus: ChannelAccountStatus =
        request.paused === undefined
          ? (row.status as ChannelAccountStatus)
          : request.paused
            ? "paused"
            : "connecting";
      const nextRevision = currentRevision + 1;
      await q.change(
        "UPDATE channel_accounts SET display_name=?,auto_reply=?,sync_ui_replies=?,status=?,revision=?,updated_at=? WHERE tenant_id=? AND account_id=? AND revision=? AND deleted_at IS NULL",
        [
          nextDisplayName,
          nextAutoReply,
          nextSyncUi,
          nextStatus,
          nextRevision,
          now,
          actor.tenantId,
          row.account_id,
          currentRevision,
        ],
      );
      if (request.displayName !== undefined) {
        await q.change(
          "UPDATE conversations SET title=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND conversation_id=?",
          [nextDisplayName, now, actor.tenantId, row.conversation_id],
        );
      }
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "update-channel-account",
        row.account_id,
        now,
      );
      return {
        ...this.formatChannelAccountRow({
          ...row,
          display_name: nextDisplayName,
          auto_reply: nextAutoReply,
          sync_ui_replies: nextSyncUi,
          status: nextStatus,
          revision: nextRevision,
          updated_at: now,
        }),
        replayed: false,
      };
    });
  }

  /** Soft-delete a channel account, archive its conversation, and revoke its channel identities. */
  async deleteChannelAccount(
    access: PlatformActor,
    request: {
      commandId: string;
      accountId: string;
      expectedRevision: number;
      now?: string;
    },
  ): Promise<{
    accountId: string;
    channel: ChannelKind;
    externalAccountId: string;
    conversationId: string;
    deleted: boolean;
    replayed: boolean;
  }> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有用户可以删除消息通道。");
    requireId(request.commandId, "操作标识");
    requireBoundedText(request.accountId, "通道账号标识", 128);
    if (
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 1
    )
      throw new PlatformStorageError("invalid", "预期修订无效。");
    const now = request.now ?? new Date().toISOString();
    requireIsoTimestamp(now, "时间戳");
    const hash = fingerprint({
      actor: actor.principalId,
      op: "delete-channel-account",
      accountId: request.accountId,
      expectedRevision: request.expectedRevision,
    });

    return this.transaction(async (q) => {
      const earlier = await this.replay(q, actor, request.commandId, hash);
      const row = (
        await q.all<{
          account_id: string;
          owner_principal_id: string;
          channel: string;
          external_account_id: string;
          conversation_id: string;
          revision: number | string;
          deleted_at: string | null;
        }>(
          `SELECT account_id,owner_principal_id,channel,external_account_id,conversation_id,revision,deleted_at FROM channel_accounts WHERE tenant_id=? AND account_id=?${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [actor.tenantId, request.accountId],
        )
      )[0];
      if (!row || row.owner_principal_id !== actor.principalId)
        throw new PlatformStorageError("forbidden", "无权删除这个消息通道。");
      if (earlier) {
        return {
          accountId: row.account_id,
          channel: row.channel as ChannelKind,
          externalAccountId: row.external_account_id,
          conversationId: row.conversation_id,
          deleted: true,
          replayed: true,
        };
      }
      if (row.deleted_at !== null)
        throw new PlatformStorageError("not_found", "消息通道已删除。");
      const currentRevision = safeInteger(row.revision, "通道修订");
      if (currentRevision !== request.expectedRevision)
        throw new PlatformStorageError(
          "conflict",
          "通道状态已变化，请刷新后重试。",
        );
      await q.change(
        "UPDATE channel_accounts SET status='stopped',claim_code_hash=NULL,claim_expires_at=NULL,deleted_at=?,revision=?,updated_at=? WHERE tenant_id=? AND account_id=? AND revision=? AND deleted_at IS NULL",
        [now, currentRevision + 1, now, actor.tenantId, row.account_id, currentRevision],
      );
      await q.change(
        "UPDATE conversations SET archived_at=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND conversation_id=? AND archived_at IS NULL",
        [now, now, actor.tenantId, row.conversation_id],
      );
      await q.change(
        "UPDATE channel_peer_bindings SET state='blocked',updated_at=? WHERE tenant_id=? AND account_id=?",
        [now, actor.tenantId, row.account_id],
      );
      await q.change(
        "UPDATE principal_identities SET revoked_at=?,updated_at=? WHERE tenant_id=? AND platform_principal_id=? AND provider_kind=? AND provider_account_id=? AND revoked_at IS NULL",
        [
          now,
          now,
          actor.tenantId,
          actor.principalId,
          row.channel,
          row.external_account_id,
        ],
      );
      await this.receipt(
        q,
        actor,
        request.commandId,
        hash,
        "delete-channel-account",
        row.account_id,
        now,
      );
      return {
        accountId: row.account_id,
        channel: row.channel as ChannelKind,
        externalAccountId: row.external_account_id,
        conversationId: row.conversation_id,
        deleted: true,
        replayed: false,
      };
    });
  }

  /** Bounded keyset-seek list of channel deliveries for one authorized account. */
  async listChannelDeliveries(
    access: PlatformActor,
    request: {
      accountId: string;
      runtimeInputId?: string;
      limit?: number;
      after?: { createdAt: string; deliveryId: string };
    },
  ): Promise<{
    deliveries: ChannelDeliveryView[];
    hasMore: boolean;
    nextCursor: { createdAt: string; deliveryId: string } | null;
  }> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有用户可以查看投递状态。");
    requireBoundedText(request.accountId, "通道账号标识", 128);
    const limit = request.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      throw new PlatformStorageError("invalid", "投递记录分页大小无效。");
    if (request.runtimeInputId !== undefined)
      requireId(request.runtimeInputId, "输入标识");
    return this.transaction(async (q) => {
      const account = (
        await q.all<{ owner_principal_id: string }>(
          "SELECT owner_principal_id FROM channel_accounts WHERE tenant_id=? AND account_id=? AND deleted_at IS NULL",
          [actor.tenantId, request.accountId],
        )
      )[0];
      if (!account || account.owner_principal_id !== actor.principalId)
        throw new PlatformStorageError("forbidden", "无权查看这个通道的投递状态。");
      const values: Scalar[] = [actor.tenantId, request.accountId];
      let filter = "";
      if (request.runtimeInputId) {
        filter += " AND direction='outbound' AND runtime_input_id=?";
        values.push(request.runtimeInputId);
      }
      if (request.after) {
        requireIsoTimestamp(request.after.createdAt, "游标时间");
        requireBoundedText(request.after.deliveryId, "游标投递标识", 128);
        filter += " AND (created_at<? OR (created_at=? AND delivery_id<?))";
        values.push(
          request.after.createdAt,
          request.after.createdAt,
          request.after.deliveryId,
        );
      }
      values.push(limit + 1);
      const rows = await q.all<Parameters<PlatformStore["formatChannelDeliveryRow"]>[0]>(
        `SELECT delivery_id,account_id,direction,external_message_id,runtime_session_id,runtime_input_id,runtime_event_seq,origin,state,peer_id,delivery_mode,reply_to_message_id,error_class,attempt_count,created_at,updated_at FROM channel_deliveries WHERE tenant_id=? AND account_id=?${filter} ORDER BY created_at DESC, delivery_id DESC LIMIT ?`,
        values,
      );
      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      const deliveries = slice.map((row) =>
        this.formatChannelDeliveryRow(row),
      );
      const tail = deliveries[deliveries.length - 1];
      return {
        deliveries,
        hasMore,
        nextCursor:
          hasMore && tail
            ? { createdAt: tail.createdAt, deliveryId: tail.deliveryId }
            : null,
      };
    }, "read");
  }

  /** Bounded keyset-seek list of active identity ledger entries for the owner. */
  async listPrincipalIdentities(
    access: PlatformActor,
    options: { limit?: number; afterIdentityId?: string } = {},
  ): Promise<{
    identities: Array<{
      identityId: string;
      platformPrincipalId: string;
      runtimePrincipalId: string;
      subjectKind: string;
      providerKind: string;
      providerAccountId: string;
      externalSubjectId: string;
      displayName: string | null;
      verifiedBy: string;
      createdAt: string;
      updatedAt: string;
    }>;
    hasMore: boolean;
    nextCursor: string | null;
  }> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有用户可以查看绑定身份。");
    const limit = options.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      throw new PlatformStorageError("invalid", "身份分页大小无效。");
    const values: Scalar[] = [actor.tenantId, actor.principalId];
    let cursor = "";
    if (options.afterIdentityId) {
      requireBoundedText(options.afterIdentityId, "身份游标标识", 128);
      cursor = " AND identity_id>?";
      values.push(options.afterIdentityId);
    }
    values.push(limit + 1);
    return this.transaction(async (q) => {
      const rows = await q.all<{
        identity_id: string;
        platform_principal_id: string;
        runtime_principal_id: string;
        subject_kind: string;
        provider_kind: string;
        provider_account_id: string;
        external_subject_id: string;
        display_name: string | null;
        verified_by: string;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT identity_id,platform_principal_id,runtime_principal_id,subject_kind,provider_kind,provider_account_id,external_subject_id,display_name,verified_by,created_at,updated_at FROM principal_identities WHERE tenant_id=? AND platform_principal_id=? AND revoked_at IS NULL${cursor} ORDER BY identity_id LIMIT ?`,
        values,
      );
      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      return {
        identities: slice.map((r) => ({
          identityId: r.identity_id,
          platformPrincipalId: r.platform_principal_id,
          runtimePrincipalId: r.runtime_principal_id,
          subjectKind: r.subject_kind,
          providerKind: r.provider_kind,
          providerAccountId: r.provider_account_id,
          externalSubjectId: r.external_subject_id,
          displayName: r.display_name,
          verifiedBy: r.verified_by,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        })),
        hasMore,
        nextCursor: hasMore ? slice[slice.length - 1]!.identity_id : null,
      };
    }, "read");
  }

  /**
   * Host-only bounded reconciliation: converge owner principal_identities and
   * owner_dm channel_peer_bindings to the canonical Runtime Principal ID in
   * bounded 50-row keyset batches. Steady state performs only indexed checks.
   */
  async syncOwnerRuntimePrincipalInternal(
    tenantId: string,
    platformPrincipalId: string,
    runtimePrincipalId: string,
    now = new Date().toISOString(),
  ): Promise<{ identitiesUpdated: number; bindingsUpdated: number }> {
    requireId(tenantId, "租户标识");
    requireBoundedText(platformPrincipalId, "宿主主体标识", 128);
    requireBoundedText(runtimePrincipalId, "Runtime 主体标识", 200);
    let identitiesUpdated = 0;
    let bindingsUpdated = 0;

    while (true) {
      const updated = await this.transaction(async (q) => {
        const rows = await q.all<{ identity_id: string }>(
          "SELECT identity_id FROM principal_identities WHERE tenant_id=? AND platform_principal_id=? AND revoked_at IS NULL AND runtime_principal_id<>? ORDER BY identity_id LIMIT 50",
          [tenantId, platformPrincipalId, runtimePrincipalId],
        );
        if (rows.length === 0) return 0;
        const placeholders = rows.map(() => "?").join(",");
        const ids = rows.map((r) => r.identity_id);
        await q.change(
          `UPDATE principal_identities SET runtime_principal_id=?,updated_at=? WHERE tenant_id=? AND identity_id IN (${placeholders})`,
          [runtimePrincipalId, now, tenantId, ...ids],
        );
        return rows.length;
      }, "write");
      identitiesUpdated += updated;
      if (updated < 50) break;
    }

    let afterAccountUpdatedAt: string | null = null;
    let afterAccountId: string | null = null;
    while (true) {
      const page = await this.transaction(async (q) => {
        const rows = await q.all<{
          account_id: string;
          updated_at: string;
        }>(
          afterAccountId !== null && afterAccountUpdatedAt !== null
            ? "SELECT account_id,updated_at FROM channel_accounts WHERE tenant_id=? AND owner_principal_id=? AND deleted_at IS NULL AND (updated_at<? OR (updated_at=? AND account_id<?)) ORDER BY updated_at DESC, account_id DESC LIMIT 50"
            : "SELECT account_id,updated_at FROM channel_accounts WHERE tenant_id=? AND owner_principal_id=? AND deleted_at IS NULL ORDER BY updated_at DESC, account_id DESC LIMIT 50",
          afterAccountId !== null && afterAccountUpdatedAt !== null
            ? [
                tenantId,
                platformPrincipalId,
                afterAccountUpdatedAt,
                afterAccountUpdatedAt,
                afterAccountId,
              ]
            : [tenantId, platformPrincipalId],
        );
        if (rows.length === 0) return { count: 0, updatedBindings: 0, last: null };
        let updatedBindings = 0;
        for (const row of rows) {
          updatedBindings += await q.change(
            "UPDATE channel_peer_bindings SET runtime_principal_id=?,updated_at=? WHERE tenant_id=? AND account_id=? AND scope='owner_dm' AND runtime_principal_id<>?",
            [runtimePrincipalId, now, tenantId, row.account_id, runtimePrincipalId],
          );
        }
        const last = rows[rows.length - 1]!;
        return {
          count: rows.length,
          updatedBindings,
          last: { accountId: last.account_id, updatedAt: last.updated_at },
        };
      }, "write");
      bindingsUpdated += page.updatedBindings;
      if (!page.last || page.count < 50) break;
      afterAccountId = page.last.accountId;
      afterAccountUpdatedAt = page.last.updatedAt;
    }

    return { identitiesUpdated, bindingsUpdated };
  }

  /** Host-only: O(1) indexed check whether morphlink gateway should be started on boot. */
  async hasActiveChannelAccounts(tenantId: string): Promise<boolean> {
    requireId(tenantId, "租户标识");
    return this.transaction(
      async (q) =>
        Boolean(
          (
            await q.all(
              "SELECT 1 AS present FROM channel_accounts WHERE tenant_id=? AND deleted_at IS NULL AND status<>'paused' ORDER BY account_id LIMIT 1",
              [tenantId],
            )
          )[0],
        ),
      "read",
    );
  }

  /** Host-only: bounded keyset page of runnable (non-paused) accounts for startup/recovery. */
  async listRunnableChannelAccounts(
    tenantId: string,
    options: { limit?: number; afterAccountId?: string } = {},
  ): Promise<{
    accounts: Array<ChannelAccountView & { ownerPrincipalId: string }>;
    hasMore: boolean;
    nextCursor: string | null;
  }> {
    requireId(tenantId, "租户标识");
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      throw new PlatformStorageError("invalid", "恢复分页大小无效。");
    const values: Scalar[] = [tenantId];
    let cursor = "";
    if (options.afterAccountId) {
      requireBoundedText(options.afterAccountId, "账号游标", 128);
      cursor = " AND a.account_id>?";
      values.push(options.afterAccountId);
    }
    values.push(limit + 1);
    return this.transaction(async (q) => {
      const rows = await q.all<
        Parameters<PlatformStore["formatChannelAccountRow"]>[0] & {
          owner_principal_id: string;
        }
      >(
        `SELECT a.*, c.project_id FROM channel_accounts a JOIN conversations c ON c.tenant_id=a.tenant_id AND c.conversation_id=a.conversation_id WHERE a.tenant_id=? AND a.deleted_at IS NULL AND a.status<>'paused'${cursor} ORDER BY a.account_id LIMIT ?`,
        values,
      );
      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      return {
        accounts: slice.map((row) => ({
          ...this.formatChannelAccountRow(row),
          ownerPrincipalId: row.owner_principal_id,
        })),
        hasMore,
        nextCursor: hasMore ? slice[slice.length - 1]!.account_id : null,
      };
    }, "read");
  }

  /** Host-only: indexed lookup for an inbound message's target channel account. */
  async findActiveChannelAccountByExternal(
    tenantId: string,
    channel: ChannelKind,
    externalAccountId: string,
  ): Promise<
    | (ChannelAccountView & {
        ownerPrincipalId: string;
        claimCodeHash: string | null;
      })
    | null
  > {
    requireId(tenantId, "租户标识");
    channelKindSchema.parse(channel);
    requireBoundedText(externalAccountId, "外部通道账号标识");
    return this.transaction(async (q) => {
      const rows = await q.all<
        Parameters<PlatformStore["formatChannelAccountRow"]>[0] & {
          owner_principal_id: string;
        }
      >(
        "SELECT a.*, c.project_id FROM channel_accounts a JOIN conversations c ON c.tenant_id=a.tenant_id AND c.conversation_id=a.conversation_id WHERE a.tenant_id=? AND a.channel=? AND a.external_account_id=? AND a.deleted_at IS NULL LIMIT 2",
        [tenantId, channel, externalAccountId],
      );
      if (rows.length > 1)
        throw new PlatformStorageError(
          "conflict",
          "该外部通道账号已经绑定到其他用户。",
        );
      const row = rows[0];
      if (!row) return null;
      return {
        ...this.formatChannelAccountRow(row),
        ownerPrincipalId: row.owner_principal_id,
        claimCodeHash: row.claim_code_hash,
      };
    }, "read");
  }

  /** Host-only: O(1) indexed primary-key lookup of an active channel account. */
  async getChannelAccountInternal(
    tenantId: string,
    accountId: string,
  ): Promise<(ChannelAccountView & { ownerPrincipalId: string }) | null> {
    requireId(tenantId, "租户标识");
    requireBoundedText(accountId, "通道账号标识", 128);
    return this.transaction(async (q) => {
      const row = (
        await q.all<
          Parameters<PlatformStore["formatChannelAccountRow"]>[0] & {
            owner_principal_id: string;
          }
        >(
          "SELECT a.*, c.project_id FROM channel_accounts a JOIN conversations c ON c.tenant_id=a.tenant_id AND c.conversation_id=a.conversation_id WHERE a.tenant_id=? AND a.account_id=? AND a.deleted_at IS NULL",
          [tenantId, accountId],
        )
      )[0];
      if (!row) return null;
      return {
        ...this.formatChannelAccountRow(row),
        ownerPrincipalId: row.owner_principal_id,
      };
    }, "read");
  }

  /** Host-only: indexed point lookup by conversationId for routing decisions. */
  async findActiveChannelAccountByConversationInternal(
    tenantId: string,
    conversationId: string,
  ): Promise<(ChannelAccountView & { ownerPrincipalId: string }) | null> {
    requireId(tenantId, "租户标识");
    requireId(conversationId, "对话标识");
    return this.transaction(async (q) => {
      const row = (
        await q.all<
          Parameters<PlatformStore["formatChannelAccountRow"]>[0] & {
            owner_principal_id: string;
          }
        >(
          "SELECT a.*, c.project_id FROM channel_accounts a JOIN conversations c ON c.tenant_id=a.tenant_id AND c.conversation_id=a.conversation_id WHERE a.tenant_id=? AND a.conversation_id=? AND a.deleted_at IS NULL LIMIT 1",
          [tenantId, conversationId],
        )
      )[0];
      if (!row) return null;
      return {
        ...this.formatChannelAccountRow(row),
        ownerPrincipalId: row.owner_principal_id,
      };
    }, "read");
  }

  /** Host-only: update account runtime connection status when changed. */
  async updateChannelAccountStatusInternal(
    tenantId: string,
    accountId: string,
    status: Exclude<ChannelAccountStatus, "paused">,
    lastError: string | null = null,
    now = new Date().toISOString(),
  ): Promise<{
    changed: boolean;
    ownerPrincipalId: string;
    channel: ChannelKind;
    status: ChannelAccountStatus;
    lastError: string | null;
  } | null> {
    requireId(tenantId, "租户标识");
    requireBoundedText(accountId, "通道账号标识", 128);
    channelAccountStatusSchema.parse(status);
    requireIsoTimestamp(now, "时间戳");
    const cleanError =
      lastError === null ? null : lastError.trim().slice(0, 500) || null;
    return this.transaction(async (q) => {
      const current = (
        await q.all<{
          owner_principal_id: string;
          channel: string;
          status: string;
          last_error: string | null;
        }>(
          `SELECT owner_principal_id,channel,status,last_error FROM channel_accounts WHERE tenant_id=? AND account_id=? AND deleted_at IS NULL${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [tenantId, accountId],
        )
      )[0];
      if (!current) return null;
      if (current.status === "paused") {
        return {
          changed: false,
          ownerPrincipalId: current.owner_principal_id,
          channel: current.channel as ChannelKind,
          status: "paused",
          lastError: current.last_error,
        };
      }
      if (current.status === status && current.last_error === cleanError) {
        return {
          changed: false,
          ownerPrincipalId: current.owner_principal_id,
          channel: current.channel as ChannelKind,
          status: current.status as ChannelAccountStatus,
          lastError: current.last_error,
        };
      }
      await q.change(
        "UPDATE channel_accounts SET status=?,last_error=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND account_id=? AND deleted_at IS NULL",
        [status, cleanError, now, tenantId, accountId],
      );
      await this.advanceNavigation(q, tenantId, ["channels"]);
      return {
        changed: true,
        ownerPrincipalId: current.owner_principal_id,
        channel: current.channel as ChannelKind,
        status,
        lastError: cleanError,
      };
    });
  }

  /** Host-only: deduplicate inbound IM messages using channel_deliveries_inbound_dedup. */
  async recordInboundChannelDelivery(
    tenantId: string,
    request: {
      accountId: string;
      conversationId: string;
      peerId: string;
      externalMessageId: string | null;
      replyToMessageId?: string | null;
      now?: string;
    },
  ): Promise<{ inserted: boolean; deliveryId: string }> {
    requireId(tenantId, "租户标识");
    requireBoundedText(request.accountId, "通道账号标识", 128);
    requireId(request.conversationId, "对话标识");
    requireBoundedText(request.peerId, "对端标识");
    const replyToMessageId = request.replyToMessageId?.trim() || null;
    if (replyToMessageId) {
      requireBoundedText(replyToMessageId, "回复关联标识", 200);
    }
    const now = request.now ?? new Date().toISOString();
    requireIsoTimestamp(now, "时间戳");
    const deliveryId = `deliv_${randomUUID().replace(/-/g, "")}`;

    return this.transaction(async (q) => {
      if (request.externalMessageId) {
        requireBoundedText(request.externalMessageId, "外部消息标识");
        const inserted = await q.change(
          "INSERT INTO channel_deliveries(tenant_id,delivery_id,account_id,direction,external_message_id,origin,state,peer_id,reply_to_message_id,created_at,updated_at) VALUES(?,?,?,'inbound',?,'im','delivered',?,?,?,?) ON CONFLICT(tenant_id,account_id,direction,external_message_id) WHERE direction='inbound' AND external_message_id IS NOT NULL DO NOTHING",
          [
            tenantId,
            deliveryId,
            request.accountId,
            request.externalMessageId,
            request.peerId,
            replyToMessageId,
            now,
            now,
          ],
        );
        if (inserted === 0) {
          const existing = (
            await q.all<{ delivery_id: string }>(
              "SELECT delivery_id FROM channel_deliveries WHERE tenant_id=? AND account_id=? AND direction='inbound' AND external_message_id=?",
              [tenantId, request.accountId, request.externalMessageId],
            )
          )[0];
          return {
            inserted: false,
            deliveryId: existing?.delivery_id ?? deliveryId,
          };
        }
      } else {
        await q.change(
          "INSERT INTO channel_deliveries(tenant_id,delivery_id,account_id,direction,external_message_id,origin,state,peer_id,reply_to_message_id,created_at,updated_at) VALUES(?,?,?,'inbound',NULL,'im','delivered',?,?,?,?)",
          [
            tenantId,
            deliveryId,
            request.accountId,
            request.peerId,
            replyToMessageId,
            now,
            now,
          ],
        );
      }
      await q.change(
        "UPDATE channel_peer_bindings SET last_inbound_at=?,updated_at=? WHERE tenant_id=? AND account_id=? AND scope='owner_dm' AND peer_id=?",
        [now, now, tenantId, request.accountId, request.peerId],
      );
      await q.change(
        "UPDATE conversations SET updated_at=? WHERE tenant_id=? AND conversation_id=?",
        [now, tenantId, request.conversationId],
      );
      await this.advanceNavigation(q, tenantId, ["conversations", "channels"]);
      return { inserted: true, deliveryId };
    });
  }

  /** Host-only: bind a recorded inbound delivery to its submitted Runtime session and inputId. */
  async attachInboundDeliveryInputId(
    tenantId: string,
    deliveryId: string,
    runtimeSessionId: string,
    runtimeInputId: string,
    now = new Date().toISOString(),
  ): Promise<void> {
    requireId(tenantId, "租户标识");
    requireBoundedText(deliveryId, "投递标识", 128);
    requireId(runtimeSessionId, "会话标识");
    requireId(runtimeInputId, "输入标识");
    await this.transaction((q) =>
      q.change(
        "UPDATE channel_deliveries SET runtime_session_id=?,runtime_input_id=?,updated_at=? WHERE tenant_id=? AND delivery_id=? AND direction='inbound'",
        [runtimeSessionId, runtimeInputId, now, tenantId, deliveryId],
      ),
    );
  }

  /** Host-only: find inbound external message ID and gateway reply token associated with a Runtime inputId. */
  async findInboundDeliveryByInputInternal(
    tenantId: string,
    accountId: string,
    runtimeInputId: string,
  ): Promise<{
    externalMessageId: string | null;
    replyToMessageId: string | null;
  } | null> {
    requireId(tenantId, "租户标识");
    requireBoundedText(accountId, "通道账号标识", 128);
    requireId(runtimeInputId, "输入标识");
    return this.transaction(async (q) => {
      const row = (
        await q.all<{
          external_message_id: string | null;
          reply_to_message_id: string | null;
        }>(
          "SELECT external_message_id, reply_to_message_id FROM channel_deliveries WHERE tenant_id=? AND account_id=? AND direction='inbound' AND runtime_input_id=? LIMIT 1",
          [tenantId, accountId, runtimeInputId],
        )
      )[0];
      return row
        ? {
            externalMessageId: row.external_message_id,
            replyToMessageId: row.reply_to_message_id,
          }
        : null;
    }, "read");
  }

  /** Host-only: idempotent outbound delivery reservation keyed by (account, session, sequence). */
  async beginOutboundChannelDelivery(
    tenantId: string,
    request: {
      accountId: string;
      runtimeSessionId: string;
      runtimeInputId: string | null;
      runtimeEventSeq: number;
      origin: ChannelDeliveryOrigin;
      peerId: string;
      deliveryMode: ChannelOutboundMode;
      replyToMessageId: string | null;
      now?: string;
    },
  ): Promise<{
    inserted: boolean;
    deliveryId: string;
    state: ChannelDeliveryState;
  }> {
    requireId(tenantId, "租户标识");
    requireBoundedText(request.accountId, "通道账号标识", 128);
    requireId(request.runtimeSessionId, "会话标识");
    if (request.runtimeInputId !== null)
      requireId(request.runtimeInputId, "输入标识");
    if (
      !Number.isSafeInteger(request.runtimeEventSeq) ||
      request.runtimeEventSeq < 0
    )
      throw new PlatformStorageError("invalid", "出站事件序号无效。");
    channelOutboundModeSchema.parse(request.deliveryMode);
    requireBoundedText(request.peerId, "对端标识");
    const now = request.now ?? new Date().toISOString();
    requireIsoTimestamp(now, "时间戳");
    const deliveryId = `deliv_v2_${randomUUID().replace(/-/g, "")}`;

    return this.transaction(async (q) => {
      const inserted = await q.change(
        "INSERT INTO channel_deliveries(tenant_id,delivery_id,account_id,direction,runtime_session_id,runtime_input_id,runtime_event_seq,origin,state,peer_id,delivery_mode,reply_to_message_id,attempt_count,created_at,updated_at) VALUES(?,?,?,'outbound',?,?,?,?,'pending',?,?,?,0,?,?) ON CONFLICT(tenant_id,account_id,runtime_session_id,runtime_event_seq) WHERE direction='outbound' AND runtime_session_id IS NOT NULL AND runtime_event_seq IS NOT NULL DO NOTHING",
        [
          tenantId,
          deliveryId,
          request.accountId,
          request.runtimeSessionId,
          request.runtimeInputId,
          request.runtimeEventSeq,
          request.origin,
          request.peerId,
          request.deliveryMode,
          request.replyToMessageId,
          now,
          now,
        ],
      );
      if (inserted === 0) {
        const existing = (
          await q.all<{ delivery_id: string; state: string }>(
            "SELECT delivery_id,state FROM channel_deliveries WHERE tenant_id=? AND account_id=? AND direction='outbound' AND runtime_session_id=? AND runtime_event_seq=?",
            [
              tenantId,
              request.accountId,
              request.runtimeSessionId,
              request.runtimeEventSeq,
            ],
          )
        )[0]!;
        return {
          inserted: false,
          deliveryId: existing.delivery_id,
          state: existing.state as ChannelDeliveryState,
        };
      }
      return { inserted: true, deliveryId, state: "pending" };
    });
  }

  /** Persist the point of no safe replay before crossing into the gateway.
   * A fresh v2 pending row hasn't been dispatched. An old pending row has
   * no such guarantee. Only a CAS winner can hand this attempt to the wire. */
  async claimChannelDispatchInternal(
    tenantId: string,
    deliveryId: string,
    accountId: string,
    attempt: number,
  ): Promise<boolean> {
    requireId(tenantId, "租户标识");
    requireBoundedText(deliveryId, "投递标识", 128);
    requireId(accountId, "通道标识");
    return this.transaction(async (q) =>
      (await q.change(
        "UPDATE channel_deliveries SET state='streaming',updated_at=? WHERE tenant_id=? AND delivery_id=? AND account_id=? AND direction='outbound' AND state='pending' AND attempt_count=?",
        [new Date().toISOString(), tenantId, deliveryId, accountId, attempt],
      )) === 1,
    );
  }

  /** Claim one failed delivery before dispatch so the timer and a manual retry
   * cannot both send it. A replayed Human command never starts another attempt. */
  async claimChannelRetryInternal(
    tenantId: string,
    delivery: ChannelDeliveryView,
    manual?: { actor: PlatformActor; commandId: string },
  ): Promise<boolean> {
    const actor = manual ? await this.authorize(manual.actor) : null;
    if (manual && (actor?.kind !== "human" || actor.tenantId !== tenantId))
      throw new PlatformStorageError("forbidden", "无权操作这个消息通道。");
    const { accountId, deliveryId, peerId, attemptCount } = delivery;
    if (unsafeChannelReplay(delivery) ||
        (delivery.state !== "failed" && delivery.state !== "quarantined")) return false;
    const op = "retry-channel-delivery";
    const hash = fingerprint({
      actor: actor?.principalId ?? null,
      op,
      accountId,
      deliveryId,
    });
    return this.transaction(async (q) => {
      if (
        manual &&
        actor &&
        (await this.replay(q, actor, manual.commandId, hash))
      )
        return false;
      const current = (
        await q.all<{
          owner_principal_id: string;
          owner_peer_id: string | null;
          auto_reply: number | string;
          sync_ui_replies: number | string;
        }>(
          `SELECT owner_principal_id,owner_peer_id,auto_reply,sync_ui_replies FROM channel_accounts WHERE tenant_id=? AND account_id=? AND deleted_at IS NULL AND status<>'paused'${this.backend.kind === "postgres" ? " FOR UPDATE" : ""}`,
          [tenantId, accountId],
        )
      )[0];
      if (
        !current ||
        !peerId ||
        current.owner_peer_id !== peerId ||
        (actor && current.owner_principal_id !== actor.principalId) ||
        (!manual &&
          (!Number(current.auto_reply) ||
            (delivery.origin !== "im" && !Number(current.sync_ui_replies))))
      )
        return false;
      const now = new Date().toISOString();
      const changed = await q.change(
        `UPDATE channel_deliveries SET state='pending',error_class=NULL,updated_at=?,attempt_count=attempt_count+CASE WHEN state='quarantined' THEN 1 ELSE 0 END WHERE tenant_id=? AND account_id=? AND delivery_id=? AND direction='outbound' AND peer_id=? AND attempt_count=? AND updated_at=? AND state=${manual ? "?" : "'failed'"}`,
        [now, tenantId, accountId, deliveryId, peerId, attemptCount, delivery.updatedAt, ...(manual ? [delivery.state] : [])],
      );
      if (changed !== 1) return false;
      if (manual && actor)
        await this.receipt(
          q,
          actor,
          manual.commandId,
          hash,
          op,
          deliveryId,
          now,
          null,
          false,
        );
      return true;
    });
  }

  /** Host-only: update outbound delivery settlement from gateway receipts. */
  async updateChannelDeliveryStateInternal(
    tenantId: string,
    deliveryId: string,
    update: {
      state: ChannelDeliveryState;
      gateway?: { channel: ChannelKind; externalAccountId: string };
      onlyUnsettled?: boolean;
      expectedAttempt?: number;
      errorClass?: string | null;
      incrementAttempt?: boolean;
      now?: string;
    },
  ): Promise<{
    accountId: string;
    runtimeInputId: string | null;
    runtimeEventSeq: number | null;
    attemptCount: number;
    state: ChannelDeliveryState;
    errorClass: string | null;
  } | null> {
    requireId(tenantId, "租户标识");
    requireBoundedText(deliveryId, "投递标识", 128);
    channelDeliveryStateSchema.parse(update.state);
    const now = update.now ?? new Date().toISOString();
    requireIsoTimestamp(now, "时间戳");
    const cleanError =
      update.errorClass === undefined
        ? undefined
        : update.errorClass === null
          ? null
          : update.errorClass.trim().slice(0, 200) || null;
    return this.transaction(async (q) => {
      const current = (
        await q.all<{
          account_id: string;
          runtime_input_id: string | null;
          runtime_event_seq: number | string | null;
          attempt_count: number | string;
          error_class: string | null;
          state: ChannelDeliveryState;
        }>(
          `SELECT d.account_id,d.runtime_input_id,d.runtime_event_seq,d.attempt_count,d.error_class,d.state
           FROM channel_deliveries d WHERE d.tenant_id=? AND d.delivery_id=? AND d.direction='outbound'
           ${update.gateway ? "AND EXISTS (SELECT 1 FROM channel_accounts a WHERE a.tenant_id=d.tenant_id AND a.account_id=d.account_id AND a.channel=? AND a.external_account_id=?)" : ""}
           ${this.backend.kind === "postgres" ? "FOR UPDATE OF d" : ""}`,
          [
            tenantId,
            deliveryId,
            ...(update.gateway
              ? [update.gateway.channel, update.gateway.externalAccountId]
              : []),
          ],
        )
      )[0];
      // Only a matching gateway receipt can refine a local timeout. A replay
      // must not override a confirmed outcome or trigger another send.
      const detailAfterTimeout =
        !update.onlyUnsettled &&
        !!update.gateway &&
        current?.state === "quarantined" &&
        /^(wechat|channel)-outcome-unknown:/.test(current.error_class ?? "") &&
        update.state === "quarantined" &&
        !!cleanError && !/^(wechat|channel)-outcome-unknown:/.test(cleanError);
      if (
        !current ||
        (update.expectedAttempt !== undefined && Number(current.attempt_count) !== update.expectedAttempt) ||
        (update.onlyUnsettled && current.state !== "pending" && current.state !== "streaming") ||
        current.state === "delivered" ||
        update.state === "pending" ||
        (!detailAfterTimeout && (current.state === update.state ||
          (current.state === "quarantined" && update.state !== "delivered")))
      )
        return null;
      const nextAttempts =
        safeInteger(current.attempt_count, "投递次数") +
        (update.incrementAttempt ? 1 : 0);
      const nextError =
        cleanError === undefined ? current.error_class : cleanError;
      await q.change(
        "UPDATE channel_deliveries SET state=?,error_class=?,attempt_count=?,updated_at=? WHERE tenant_id=? AND delivery_id=?",
        [update.state, nextError, nextAttempts, now, tenantId, deliveryId],
      );
      return {
        accountId: current.account_id,
        runtimeInputId: current.runtime_input_id,
        runtimeEventSeq: nullableSafeInteger(
          current.runtime_event_seq,
          "投递序号",
        ),
        attemptCount: nextAttempts,
        state: update.state,
        errorClass: nextError,
      };
    });
  }

  /** Host-only: exact primary-key lookup of a channel delivery for retry/recovery. */
  async findChannelDeliveryInternal(
    tenantId: string,
    deliveryId: string,
  ): Promise<ChannelDeliveryView | null> {
    requireId(tenantId, "租户标识");
    requireBoundedText(deliveryId, "投递标识", 128);
    return this.transaction(async (q) => {
      const row = (
        await q.all<Parameters<PlatformStore["formatChannelDeliveryRow"]>[0]>(
          "SELECT delivery_id,account_id,direction,external_message_id,runtime_session_id,runtime_input_id,runtime_event_seq,origin,state,peer_id,delivery_mode,reply_to_message_id,error_class,attempt_count,created_at,updated_at FROM channel_deliveries WHERE tenant_id=? AND delivery_id=?",
          [tenantId, deliveryId],
        )
      )[0];
      return row ? this.formatChannelDeliveryRow(row) : null;
    }, "read");
  }

  /** Host-only: indexed MAX(runtime_event_seq) for gap catch-up on listener attach. */
  async getLatestOutboundSequenceInternal(
    tenantId: string,
    accountId: string,
    runtimeSessionId: string,
  ): Promise<number | null> {
    requireId(tenantId, "租户标识");
    requireBoundedText(accountId, "通道账号标识", 128);
    requireId(runtimeSessionId, "会话标识");
    return this.transaction(async (q) => {
      const row = (
        await q.all<{ max_seq: number | string | null }>(
          "SELECT MAX(runtime_event_seq) AS max_seq FROM channel_deliveries WHERE tenant_id=? AND account_id=? AND direction='outbound' AND runtime_session_id=? AND runtime_event_seq IS NOT NULL",
          [tenantId, accountId, runtimeSessionId],
        )
      )[0];
      return row?.max_seq === undefined || row?.max_seq === null
        ? null
        : safeInteger(row.max_seq, "最大出站序号");
    }, "read");
  }

  /** Host-only: bounded keyset page of pending/streaming outbound deliveries for startup recovery. */
  async listPendingChannelDeliveries(
    tenantId: string,
    options: {
      limit?: number;
      after?: { updatedAt: string; deliveryId: string };
      through?: string;
    } = {},
  ): Promise<{
    deliveries: ChannelDeliveryView[];
    hasMore: boolean;
    nextCursor: { updatedAt: string; deliveryId: string } | null;
  }> {
    requireId(tenantId, "租户标识");
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      throw new PlatformStorageError("invalid", "未决投递分页大小无效。");
    const values: Scalar[] = [tenantId];
    let cursor = "";
    if (options.after) {
      requireIsoTimestamp(options.after.updatedAt, "游标时间");
      requireBoundedText(options.after.deliveryId, "游标投递标识", 128);
      cursor = " AND (updated_at,delivery_id)>(?,?)";
      values.push(options.after.updatedAt, options.after.deliveryId);
    }
    if (options.through) {
      requireIsoTimestamp(options.through, "时间戳");
      cursor += " AND updated_at<=?";
      values.push(options.through);
    }
    values.push(limit + 1);
    return this.transaction(async (q) => {
      const rows = await q.all<Parameters<PlatformStore["formatChannelDeliveryRow"]>[0]>(
        `SELECT delivery_id,account_id,direction,external_message_id,runtime_session_id,runtime_input_id,runtime_event_seq,origin,state,peer_id,delivery_mode,reply_to_message_id,error_class,attempt_count,created_at,updated_at FROM channel_deliveries WHERE tenant_id=? AND state IN ('pending','streaming')${cursor} ORDER BY updated_at ASC, delivery_id ASC LIMIT ?`,
        values,
      );
      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      const deliveries = slice.map((row) =>
        this.formatChannelDeliveryRow(row),
      );
      const tail = deliveries[deliveries.length - 1];
      return {
        deliveries,
        hasMore,
        nextCursor:
          hasMore && tail
            ? { updatedAt: tail.updatedAt, deliveryId: tail.deliveryId }
            : null,
      };
    }, "read");
  }

  /** Host-only: resolve human-readable Runtime session titles for bounded targets using PK/unique lookups. */
  async resolveSessionDisplayTitles(
    tenantId: string,
    targets: ReadonlyArray<{ projectId: string; conversationId?: string }>,
  ): Promise<Map<string, string>> {
    requireId(tenantId, "租户标识");
    const bounded = targets.slice(0, 50);
    const out = new Map<string, string>();
    if (bounded.length === 0) return out;
    const projectIds = [
      ...new Set(bounded.map((t) => t.projectId).filter((v) => v.length > 0)),
    ];
    const conversationIds = [
      ...new Set(
        bounded
          .map((t) => t.conversationId ?? t.projectId)
          .filter((v) => v.length > 0),
      ),
    ];
    if (projectIds.length === 0 && conversationIds.length === 0) return out;

    return this.transaction(async (q) => {
      const projectRows =
        projectIds.length > 0
          ? await q.all<{
              project_id: string;
              kind: string;
              title: string;
              archived_at: string | null;
              deleted_at: string | null;
            }>(
              `SELECT project_id,kind,title,archived_at,deleted_at FROM projects WHERE tenant_id=? AND project_id IN (${projectIds.map(() => "?").join(",")})`,
              [tenantId, ...projectIds],
            )
          : [];
      const convRows =
        conversationIds.length > 0
          ? await q.all<{
              conversation_id: string;
              project_id: string;
              kind: string;
              title: string;
              archived_at: string | null;
            }>(
              `SELECT conversation_id,project_id,kind,title,archived_at FROM conversations WHERE tenant_id=? AND conversation_id IN (${conversationIds.map(() => "?").join(",")})`,
              [tenantId, ...conversationIds],
            )
          : [];
      const channelRows =
        conversationIds.length > 0
          ? await q.all<{
              conversation_id: string;
              channel: string;
              display_name: string;
            }>(
              `SELECT conversation_id,channel,display_name FROM channel_accounts WHERE tenant_id=? AND conversation_id IN (${conversationIds.map(() => "?").join(",")}) AND deleted_at IS NULL`,
              [tenantId, ...conversationIds],
            )
          : [];

      const projectsById = new Map(projectRows.map((r) => [r.project_id, r]));
      const convsById = new Map(convRows.map((r) => [r.conversation_id, r]));
      const channelsByConv = new Map(
        channelRows.map((r) => [r.conversation_id, r]),
      );

      for (const target of bounded) {
        const convId = target.conversationId ?? target.projectId;
        const conv = convsById.get(convId);
        const project =
          projectsById.get(target.projectId) ??
          (conv ? projectsById.get(conv.project_id) : undefined);
        const channel = channelsByConv.get(convId);
        if (!project && !conv && !channel) continue;
        const title = formatRuntimeSessionTitle({
          channel: channel?.channel ?? null,
          channelDisplayName: channel?.display_name ?? null,
          projectKind: project?.kind ?? null,
          projectTitle: project?.title ?? null,
          conversationKind: conv?.kind ?? null,
          conversationTitle: conv?.title ?? null,
          archived: Boolean(
            conv?.archived_at || project?.archived_at || project?.deleted_at,
          ),
        });
        if (title) {
          out.set(`${target.projectId}:${convId}`, title);
        }
      }
      return out;
    }, "read");
  }

  private parseCollaboratorRow(raw: {
    collaborator_id: string;
    tenant_id: string;
    owner_principal_id: string;
    principal_id: string;
    actant_id: string;
    conversation_id: string;
    name: string;
    kind: string;
    role: string | null;
    status: string;
    scopes_json: string;
    project_access: string;
    project_ids_json: string;
    unfiled_task_access: string;
    unfiled_doc_access: string;
    context_sharing: string;
    outbound_driver?: string | null;
    outbound_enabled?: number | bigint | boolean | null;
    outbound_permission_policy?: string | null;
    outbound_allow_background?: number | bigint | boolean | null;
    outbound_default_cwd?: string | null;
    created_at: string;
    updated_at: string;
    revoked_at: string | null;
  }): CollaboratorRow {
    const scopes = z
      .array(collaboratorScopeSchema)
      .parse(JSON.parse(raw.scopes_json));
    const projectIds = z
      .array(z.string().min(1))
      .parse(JSON.parse(raw.project_ids_json));
    return {
      collaborator_id: raw.collaborator_id,
      tenant_id: raw.tenant_id,
      owner_principal_id: raw.owner_principal_id,
      principal_id: raw.principal_id,
      actant_id: raw.actant_id,
      conversation_id: raw.conversation_id,
      name: raw.name,
      kind: collaboratorKindSchema.parse(raw.kind),
      role: raw.role ?? null,
      status: collaboratorStatusSchema.parse(raw.status),
      scopes,
      project_access: collaboratorProjectAccessSchema.parse(raw.project_access),
      project_ids: projectIds,
      unfiled_task_access: collaboratorUnfiledTaskAccessSchema.parse(
        raw.unfiled_task_access,
      ),
      unfiled_doc_access: collaboratorUnfiledDocAccessSchema.parse(
        raw.unfiled_doc_access,
      ),
      context_sharing: collaboratorContextSharingSchema.parse(
        raw.context_sharing,
      ),
      outbound_driver: raw.outbound_driver
        ? collaboratorOutboundDriverSchema.parse(raw.outbound_driver)
        : null,
      outbound_enabled:
        raw.outbound_enabled === undefined || raw.outbound_enabled === null
          ? true
          : Boolean(Number(raw.outbound_enabled)),
      outbound_permission_policy: raw.outbound_permission_policy
        ? collaboratorOutboundPermissionPolicySchema.parse(
            raw.outbound_permission_policy,
          )
        : "inherit",
      outbound_allow_background: Boolean(
        Number(raw.outbound_allow_background ?? 0),
      ),
      outbound_default_cwd: raw.outbound_default_cwd ?? null,
      created_at: raw.created_at,
      updated_at: raw.updated_at,
      revoked_at: raw.revoked_at ?? null,
    };
  }

  private parseCollaboratorInvocationRow(raw: {
    invocation_id: string;
    tenant_id: string;
    owner_principal_id: string;
    collaborator_id: string;
    conversation_id: string;
    task_id: string | null;
    initiated_by_input_id: string | null;
    driver: string;
    status: string;
    prompt: string;
    cwd: string;
    permission_mode: string;
    external_session_id: string | null;
    resumed_session_id: string | null;
    output_text: string | null;
    progress_text: string | null;
    error_message: string | null;
    exit_code: number | bigint | null;
    started_at: string;
    finished_at: string | null;
    created_at: string;
    updated_at: string;
  }): CollaboratorInvocationRow {
    return {
      invocation_id: raw.invocation_id,
      tenant_id: raw.tenant_id,
      owner_principal_id: raw.owner_principal_id,
      collaborator_id: raw.collaborator_id,
      conversation_id: raw.conversation_id,
      task_id: raw.task_id ?? null,
      initiated_by_input_id: raw.initiated_by_input_id ?? null,
      driver: collaboratorOutboundDriverSchema.parse(raw.driver),
      status: collaboratorInvocationStatusSchema.parse(raw.status),
      prompt: raw.prompt,
      cwd: raw.cwd,
      permission_mode: collaboratorInvocationPermissionModeSchema.parse(
        raw.permission_mode,
      ),
      external_session_id: raw.external_session_id ?? null,
      resumed_session_id: raw.resumed_session_id ?? null,
      output_text: raw.output_text ?? null,
      progress_text: raw.progress_text ?? null,
      error_message: raw.error_message ?? null,
      exit_code:
        raw.exit_code === null || raw.exit_code === undefined
          ? null
          : Number(raw.exit_code),
      started_at: raw.started_at,
      finished_at: raw.finished_at ?? null,
      created_at: raw.created_at,
      updated_at: raw.updated_at,
    };
  }

  private toCollaboratorGrant(row: CollaboratorRow): CollaboratorGrant {
    return {
      collaboratorId: row.collaborator_id,
      tenantId: row.tenant_id,
      ownerPrincipalId: row.owner_principal_id,
      principalId: row.principal_id,
      actantId: row.actant_id,
      conversationId: row.conversation_id,
      name: row.name,
      kind: row.kind,
      role: row.role,
      status: row.status,
      scopes: [...row.scopes],
      projectAccess: row.project_access,
      projectIds: [...row.project_ids],
      unfiledTaskAccess: row.unfiled_task_access,
      unfiledDocAccess: row.unfiled_doc_access,
      contextSharing: row.context_sharing,
    };
  }

  private formatApiTokenRow(raw: {
    token_id: string;
    tenant_id: string;
    owner_principal_id: string;
    collaborator_id: string | null;
    collaborator_name?: string | null;
    collaborator_kind?: string | null;
    name: string;
    token_prefix: string;
    scopes_json: string;
    expires_at: string | null;
    last_used_at: string | null;
    created_at: string;
    revoked_at: string | null;
  }): ApiTokenRow {
    const scopes = z
      .array(ownerTokenScopeSchema)
      .parse(JSON.parse(raw.scopes_json));
    const nowMs = Date.now();
    const expired =
      raw.expires_at !== null &&
      !Number.isNaN(Date.parse(raw.expires_at)) &&
      Date.parse(raw.expires_at) <= nowMs;
    const status: ApiTokenRow["status"] = raw.revoked_at
      ? "revoked"
      : expired
        ? "expired"
        : "active";
    return {
      token_id: raw.token_id,
      tenant_id: raw.tenant_id,
      owner_principal_id: raw.owner_principal_id,
      collaborator_id: raw.collaborator_id ?? null,
      collaborator_name: raw.collaborator_name ?? null,
      collaborator_kind: raw.collaborator_kind
        ? collaboratorKindSchema.parse(raw.collaborator_kind)
        : null,
      name: raw.name,
      token_prefix: raw.token_prefix,
      scopes,
      status,
      expires_at: raw.expires_at ?? null,
      last_used_at: raw.last_used_at ?? null,
      created_at: raw.created_at,
      revoked_at: raw.revoked_at ?? null,
    };
  }

  private async validateCollaboratorProjectIds(
    q: Query,
    tenantId: string,
    ownerPrincipalId: string,
    projectIds: readonly string[],
  ): Promise<string[]> {
    const unique = [...new Set(projectIds.map((id) => id.trim()).filter(Boolean))];
    if (!unique.length) return [];
    for (const id of unique) requireId(id, "授权项目标识");
    const rows = await q.all<{ project_id: string; kind: string }>(
      `SELECT p.project_id,p.kind FROM projects p JOIN project_members m ON m.tenant_id=p.tenant_id AND m.project_id=p.project_id WHERE p.tenant_id=? AND m.principal_id=? AND p.deleted_at IS NULL AND p.project_id IN (${unique.map(() => "?").join(",")})`,
      [tenantId, ownerPrincipalId, ...unique],
    );
    const valid = new Set(
      rows.filter((r) => r.kind === "project").map((r) => r.project_id),
    );
    for (const id of unique) {
      if (!valid.has(id))
        throw new PlatformStorageError("invalid", `授权项目不存在或不可用：${id}`);
    }
    return unique;
  }

  async createCollaborator(
    access: PlatformActor,
    rawInput: unknown,
  ): Promise<{
    collaborator: CollaboratorRow;
    token: ApiTokenRow;
    plaintext: string;
  }> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有工作区主人可以创建协作者。");
    const input = collaboratorCreateInputSchema.parse(rawInput);
    const scopes = [
      ...new Set(input.scopes ?? [...defaultCollaboratorScopes]),
    ];
    let dialogueId = (
      await this.transaction(
        (q) =>
          q.all<{ project_id: string }>(
            "SELECT project_id FROM projects WHERE tenant_id=? AND owner_principal_id=? AND kind='dialogue' AND deleted_at IS NULL LIMIT 1",
            [actor.tenantId, actor.principalId],
          ),
        "read",
      )
    )[0]?.project_id;
    if (!dialogueId) {
      const spaces = await this.ensurePersonalSpaces(access);
      dialogueId = spaces.dialogueId;
    }
    const now = new Date().toISOString();
    const collaboratorId = `col_${randomBytes(8).toString("hex")}`;
    const principalId = `collab_${randomBytes(8).toString("hex")}`;
    const actantId = `act_collab_${randomBytes(8).toString("hex")}`;
    const conversationId = `conv_collab_${randomBytes(8).toString("hex")}`;
    const tokenId = `tok_${randomBytes(8).toString("hex")}`;
    const plaintext = `mz_col_${randomBytes(24).toString("hex")}`;
    const tokenPrefix = plaintext.slice(0, 14);
    const tokenHash = createHash("sha256").update(plaintext, "utf8").digest("hex");
    const expiresAt =
      input.expiresInDays != null
        ? new Date(Date.now() + input.expiresInDays * 86_400_000).toISOString()
        : null;
    const tokenName = input.tokenName ?? `${input.name} 默认令牌`;
    const outboundDriver = input.outboundDriver ?? null;
    const outboundEnabled = input.outboundEnabled ?? true;
    const outboundPermissionPolicy =
      input.outboundPermissionPolicy ?? "inherit";
    const outboundAllowBackground = input.outboundAllowBackground ?? false;
    const outboundDefaultCwd = input.outboundDefaultCwd ?? null;
    return this.transaction(async (q) => {
      const projectIds =
        input.projectAccess === "selected"
          ? await this.validateCollaboratorProjectIds(
              q,
              actor.tenantId,
              actor.principalId,
              input.projectIds,
            )
          : [];
      await q.change(
        "INSERT INTO conversations(tenant_id,conversation_id,project_id,kind,title,revision,created_at,updated_at,archived_at) VALUES(?,?,?,?,?,?,?,?,NULL)",
        [
          actor.tenantId,
          conversationId,
          dialogueId,
          "named",
          input.name,
          1,
          now,
          now,
        ],
      );
      await q.change(
        "INSERT INTO collaborators(collaborator_id,tenant_id,owner_principal_id,principal_id,actant_id,conversation_id,name,kind,role,status,scopes_json,project_access,project_ids_json,unfiled_task_access,unfiled_doc_access,context_sharing,outbound_driver,outbound_enabled,outbound_permission_policy,outbound_allow_background,outbound_default_cwd,outbound_config_json,created_at,updated_at,revoked_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,NULL)",
        [
          collaboratorId,
          actor.tenantId,
          actor.principalId,
          principalId,
          actantId,
          conversationId,
          input.name,
          input.kind,
          input.role ?? null,
          "active",
          JSON.stringify(scopes),
          input.projectAccess,
          JSON.stringify(projectIds),
          input.unfiledTaskAccess,
          input.unfiledDocAccess,
          input.contextSharing,
          outboundDriver,
          outboundEnabled ? 1 : 0,
          outboundPermissionPolicy,
          outboundAllowBackground ? 1 : 0,
          outboundDefaultCwd,
          now,
          now,
        ],
      );
      await q.change(
        "INSERT INTO api_tokens(token_id,tenant_id,owner_principal_id,collaborator_id,name,token_prefix,token_hash,scopes_json,expires_at,last_used_at,created_at,revoked_at) VALUES(?,?,?,?,?,?,?,?,?,NULL,?,NULL)",
        [
          tokenId,
          actor.tenantId,
          actor.principalId,
          collaboratorId,
          tokenName,
          tokenPrefix,
          tokenHash,
          JSON.stringify(scopes),
          expiresAt,
          now,
        ],
      );
      await this.advanceNavigation(q, actor.tenantId, ["conversations", "access"]);
      markSqlAccessChanged(q);
      const collaborator: CollaboratorRow = {
        collaborator_id: collaboratorId,
        tenant_id: actor.tenantId,
        owner_principal_id: actor.principalId,
        principal_id: principalId,
        actant_id: actantId,
        conversation_id: conversationId,
        name: input.name,
        kind: input.kind,
        role: input.role ?? null,
        status: "active",
        scopes,
        project_access: input.projectAccess,
        project_ids: projectIds,
        unfiled_task_access: input.unfiledTaskAccess,
        unfiled_doc_access: input.unfiledDocAccess,
        context_sharing: input.contextSharing,
        outbound_driver: outboundDriver,
        outbound_enabled: outboundEnabled,
        outbound_permission_policy: outboundPermissionPolicy,
        outbound_allow_background: outboundAllowBackground,
        outbound_default_cwd: outboundDefaultCwd,
        created_at: now,
        updated_at: now,
        revoked_at: null,
      };
      const token: ApiTokenRow = {
        token_id: tokenId,
        tenant_id: actor.tenantId,
        owner_principal_id: actor.principalId,
        collaborator_id: collaboratorId,
        collaborator_name: input.name,
        collaborator_kind: input.kind,
        name: tokenName,
        token_prefix: tokenPrefix,
        scopes,
        status: "active",
        expires_at: expiresAt,
        last_used_at: null,
        created_at: now,
        revoked_at: null,
      };
      return { collaborator, token, plaintext };
    });
  }

  private assertOwnerOrOwnerAgent(actor: ResolvedActor, message: string) {
    if (
      actor.collaborator ||
      actor.principalId.startsWith("collab_") ||
      (actor.kind !== "human" && actor.kind !== "agent")
    ) {
      throw new PlatformStorageError("forbidden", message);
    }
  }

  async listCollaborators(
    access: PlatformActor,
    options: {
      status?: CollaboratorStatus;
      limit?: number;
      after?: { createdAt: string; collaboratorId: string };
    } = {},
  ): Promise<CollaboratorRow[]> {
    const actor = await this.authorize(access);
    this.assertOwnerOrOwnerAgent(actor, "只有工作区主人或内置智能体可以查看协作者列表。");
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new PlatformStorageError("invalid", "分页大小无效。");
    if (options.status !== undefined)
      collaboratorStatusSchema.parse(options.status);
    return this.transaction(async (q) => {
      const conditions = ["tenant_id=?", "owner_principal_id=?"];
      const values: Scalar[] = [actor.tenantId, actor.principalId];
      if (options.status !== undefined) {
        conditions.push("status=?");
        values.push(options.status);
      }
      if (options.after) {
        this.assertValidTimestamp(options.after.createdAt, "协作者游标时间");
        requireId(options.after.collaboratorId, "协作者游标标识");
        conditions.push(
          "(created_at<? OR (created_at=? AND collaborator_id<?))",
        );
        values.push(
          options.after.createdAt,
          options.after.createdAt,
          options.after.collaboratorId,
        );
      }
      values.push(limit);
      const rows = await q.all<Parameters<PlatformStore["parseCollaboratorRow"]>[0] & Row>(
        `SELECT * FROM collaborators WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC, collaborator_id DESC LIMIT ?`,
        values,
      );
      return rows.map((row) => this.parseCollaboratorRow(row));
    }, "read");
  }

  async getCollaborator(
    access: PlatformActor,
    collaboratorId: string,
  ): Promise<CollaboratorRow> {
    const actor = await this.authorize(access);
    this.assertOwnerOrOwnerAgent(actor, "只有工作区主人或内置智能体可以查看协作者详情。");
    requireId(collaboratorId, "协作者标识");
    return this.transaction(async (q) => {
      const rows = await q.all<Parameters<PlatformStore["parseCollaboratorRow"]>[0] & Row>(
        "SELECT * FROM collaborators WHERE tenant_id=? AND owner_principal_id=? AND collaborator_id=? LIMIT 1",
        [actor.tenantId, actor.principalId, collaboratorId],
      );
      if (!rows[0])
        throw new PlatformStorageError("not_found", "协作者不存在。");
      return this.parseCollaboratorRow(rows[0]);
    }, "read");
  }

  async updateCollaborator(
    access: PlatformActor,
    collaboratorId: string,
    rawPatch: unknown,
  ): Promise<CollaboratorRow> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有工作区主人可以修改协作者。");
    requireId(collaboratorId, "协作者标识");
    const patch = collaboratorUpdateInputSchema.parse(rawPatch);
    const now = new Date().toISOString();
    return this.transaction(async (q) => {
      const existing = (
        await q.all<Parameters<PlatformStore["parseCollaboratorRow"]>[0] & Row>(
          "SELECT * FROM collaborators WHERE tenant_id=? AND owner_principal_id=? AND collaborator_id=? LIMIT 1",
          [actor.tenantId, actor.principalId, collaboratorId],
        )
      )[0];
      if (!existing)
        throw new PlatformStorageError("not_found", "协作者不存在。");
      const current = this.parseCollaboratorRow(existing);
      if (current.status === "revoked" && patch.status && patch.status !== "revoked")
        throw new PlatformStorageError("conflict", "已吊销的协作者不能重新启用。");
      const nextName = patch.name ?? current.name;
      const nextRole = patch.role !== undefined ? patch.role : current.role;
      const nextStatus = patch.status ?? current.status;
      const nextScopes = patch.scopes ? [...new Set(patch.scopes)] : current.scopes;
      const nextProjectAccess = patch.projectAccess ?? current.project_access;
      const nextProjectIds =
        nextProjectAccess === "selected"
          ? await this.validateCollaboratorProjectIds(
              q,
              actor.tenantId,
              actor.principalId,
              patch.projectIds ?? current.project_ids,
            )
          : [];
      const nextUnfiledTaskAccess =
        patch.unfiledTaskAccess ?? current.unfiled_task_access;
      const nextUnfiledDocAccess =
        patch.unfiledDocAccess ?? current.unfiled_doc_access;
      const nextContextSharing =
        patch.contextSharing ?? current.context_sharing;
      const nextOutboundDriver =
        patch.outboundDriver !== undefined
          ? patch.outboundDriver
          : current.outbound_driver;
      const nextOutboundEnabled =
        patch.outboundEnabled ?? current.outbound_enabled;
      const nextOutboundPermissionPolicy =
        patch.outboundPermissionPolicy ?? current.outbound_permission_policy;
      const nextOutboundAllowBackground =
        patch.outboundAllowBackground ?? current.outbound_allow_background;
      const nextOutboundDefaultCwd =
        patch.outboundDefaultCwd !== undefined
          ? patch.outboundDefaultCwd
          : current.outbound_default_cwd;
      const nextRevokedAt =
        nextStatus === "revoked" ? (current.revoked_at ?? now) : null;
      await q.change(
        "UPDATE collaborators SET name=?,role=?,status=?,scopes_json=?,project_access=?,project_ids_json=?,unfiled_task_access=?,unfiled_doc_access=?,context_sharing=?,outbound_driver=?,outbound_enabled=?,outbound_permission_policy=?,outbound_allow_background=?,outbound_default_cwd=?,updated_at=?,revoked_at=? WHERE tenant_id=? AND collaborator_id=?",
        [
          nextName,
          nextRole,
          nextStatus,
          JSON.stringify(nextScopes),
          nextProjectAccess,
          JSON.stringify(nextProjectIds),
          nextUnfiledTaskAccess,
          nextUnfiledDocAccess,
          nextContextSharing,
          nextOutboundDriver,
          nextOutboundEnabled ? 1 : 0,
          nextOutboundPermissionPolicy,
          nextOutboundAllowBackground ? 1 : 0,
          nextOutboundDefaultCwd,
          now,
          nextRevokedAt,
          actor.tenantId,
          collaboratorId,
        ],
      );
      if (nextName !== current.name) {
        await q.change(
          "UPDATE conversations SET title=?,revision=revision+1,updated_at=? WHERE tenant_id=? AND conversation_id=?",
          [nextName, now, actor.tenantId, current.conversation_id],
        );
      }
      if (nextStatus === "revoked") {
        await q.change(
          "UPDATE api_tokens SET revoked_at=? WHERE tenant_id=? AND collaborator_id=? AND revoked_at IS NULL",
          [now, actor.tenantId, collaboratorId],
        );
      }
      await this.advanceNavigation(
        q,
        actor.tenantId,
        nextName !== current.name ? ["conversations", "access"] : ["access"],
      );
      markSqlAccessChanged(q);
      return {
        ...current,
        name: nextName,
        role: nextRole,
        status: nextStatus,
        scopes: nextScopes,
        project_access: nextProjectAccess,
        project_ids: nextProjectIds,
        unfiled_task_access: nextUnfiledTaskAccess,
        unfiled_doc_access: nextUnfiledDocAccess,
        context_sharing: nextContextSharing,
        outbound_driver: nextOutboundDriver,
        outbound_enabled: nextOutboundEnabled,
        outbound_permission_policy: nextOutboundPermissionPolicy,
        outbound_allow_background: nextOutboundAllowBackground,
        outbound_default_cwd: nextOutboundDefaultCwd,
        updated_at: now,
        revoked_at: nextRevokedAt,
      };
    });
  }

  async revokeCollaborator(
    access: PlatformActor,
    collaboratorId: string,
  ): Promise<CollaboratorRow> {
    return this.updateCollaborator(access, collaboratorId, { status: "revoked" });
  }

  async createApiToken(
    access: PlatformActor,
    rawInput: unknown,
  ): Promise<{ token: ApiTokenRow; plaintext: string }> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有工作区主人可以签发 API 令牌。");
    const input = apiTokenCreateInputSchema.parse(rawInput);
    const collaboratorId = input.collaboratorId ?? null;
    if (collaboratorId !== null) requireId(collaboratorId, "协作者标识");
    const now = new Date().toISOString();
    const tokenId = `tok_${randomBytes(8).toString("hex")}`;
    const plaintext = `${collaboratorId ? "mz_col_" : "mz_pat_"}${randomBytes(24).toString("hex")}`;
    const tokenPrefix = plaintext.slice(0, 14);
    const tokenHash = createHash("sha256").update(plaintext, "utf8").digest("hex");
    const expiresAt =
      input.expiresInDays != null
        ? new Date(Date.now() + input.expiresInDays * 86_400_000).toISOString()
        : null;
    return this.transaction(async (q) => {
      let collabRow: CollaboratorRow | null = null;
      let scopes: OwnerTokenScope[];
      if (collaboratorId) {
        const rows = await q.all<Parameters<PlatformStore["parseCollaboratorRow"]>[0] & Row>(
          "SELECT * FROM collaborators WHERE tenant_id=? AND owner_principal_id=? AND collaborator_id=? LIMIT 1",
          [actor.tenantId, actor.principalId, collaboratorId],
        );
        if (!rows[0])
          throw new PlatformStorageError("not_found", "协作者不存在。");
        collabRow = this.parseCollaboratorRow(rows[0]);
        if (collabRow.status !== "active" || collabRow.revoked_at !== null)
          throw new PlatformStorageError("conflict", "协作者未启用，不能签发令牌。");
        const requested = input.scopes ?? collabRow.scopes;
        const parsedScopes = z.array(collaboratorScopeSchema).parse(requested);
        for (const s of parsedScopes) {
          if (!collabRow.scopes.includes(s))
            throw new PlatformStorageError(
              "invalid",
              `令牌权限 ${s} 超出协作者授权范围。`,
            );
        }
        scopes = [...new Set(parsedScopes)];
      } else {
        scopes = [...new Set(input.scopes ?? [...defaultOwnerTokenScopes])];
      }
      await q.change(
        "INSERT INTO api_tokens(token_id,tenant_id,owner_principal_id,collaborator_id,name,token_prefix,token_hash,scopes_json,expires_at,last_used_at,created_at,revoked_at) VALUES(?,?,?,?,?,?,?,?,?,NULL,?,NULL)",
        [
          tokenId,
          actor.tenantId,
          actor.principalId,
          collaboratorId,
          input.name,
          tokenPrefix,
          tokenHash,
          JSON.stringify(scopes),
          expiresAt,
          now,
        ],
      );
      await this.advanceNavigation(q, actor.tenantId, ["access"]);
      return {
        token: {
          token_id: tokenId,
          tenant_id: actor.tenantId,
          owner_principal_id: actor.principalId,
          collaborator_id: collaboratorId,
          collaborator_name: collabRow?.name ?? null,
          collaborator_kind: collabRow?.kind ?? null,
          name: input.name,
          token_prefix: tokenPrefix,
          scopes,
          status: "active",
          expires_at: expiresAt,
          last_used_at: null,
          created_at: now,
          revoked_at: null,
        },
        plaintext,
      };
    });
  }

  async listApiTokens(
    access: PlatformActor,
    options: {
      collaboratorId?: string;
      limit?: number;
      after?: { createdAt: string; tokenId: string };
    } = {},
  ): Promise<ApiTokenRow[]> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有工作区主人可以查看 API 令牌。");
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new PlatformStorageError("invalid", "分页大小无效。");
    if (options.collaboratorId !== undefined)
      requireId(options.collaboratorId, "协作者标识");
    return this.transaction(async (q) => {
      const conditions = ["t.tenant_id=?", "t.owner_principal_id=?"];
      const values: Scalar[] = [actor.tenantId, actor.principalId];
      if (options.collaboratorId !== undefined) {
        conditions.push("t.collaborator_id=?");
        values.push(options.collaboratorId);
      }
      if (options.after) {
        this.assertValidTimestamp(options.after.createdAt, "令牌游标时间");
        requireId(options.after.tokenId, "令牌游标标识");
        conditions.push("(t.created_at<? OR (t.created_at=? AND t.token_id<?))");
        values.push(
          options.after.createdAt,
          options.after.createdAt,
          options.after.tokenId,
        );
      }
      values.push(limit);
      const rows = await q.all<Parameters<PlatformStore["formatApiTokenRow"]>[0] & Row>(
        `SELECT t.token_id,t.tenant_id,t.owner_principal_id,t.collaborator_id,c.name AS collaborator_name,c.kind AS collaborator_kind,t.name,t.token_prefix,t.scopes_json,t.expires_at,t.last_used_at,t.created_at,t.revoked_at FROM api_tokens t LEFT JOIN collaborators c ON c.tenant_id=t.tenant_id AND c.collaborator_id=t.collaborator_id WHERE ${conditions.join(" AND ")} ORDER BY t.created_at DESC, t.token_id DESC LIMIT ?`,
        values,
      );
      return rows.map((row) => this.formatApiTokenRow(row));
    }, "read");
  }

  async revokeApiToken(
    access: PlatformActor,
    tokenId: string,
  ): Promise<ApiTokenRow> {
    const actor = await this.authorize(access);
    if (actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "只有工作区主人可以吊销 API 令牌。");
    requireId(tokenId, "令牌标识");
    const now = new Date().toISOString();
    return this.transaction(async (q) => {
      const existing = (
        await q.all<Parameters<PlatformStore["formatApiTokenRow"]>[0] & Row>(
          "SELECT t.token_id,t.tenant_id,t.owner_principal_id,t.collaborator_id,c.name AS collaborator_name,c.kind AS collaborator_kind,t.name,t.token_prefix,t.scopes_json,t.expires_at,t.last_used_at,t.created_at,t.revoked_at FROM api_tokens t LEFT JOIN collaborators c ON c.tenant_id=t.tenant_id AND c.collaborator_id=t.collaborator_id WHERE t.tenant_id=? AND t.owner_principal_id=? AND t.token_id=? LIMIT 1",
          [actor.tenantId, actor.principalId, tokenId],
        )
      )[0];
      if (!existing)
        throw new PlatformStorageError("not_found", "API 令牌不存在。");
      const nextRevokedAt = existing.revoked_at ?? now;
      if (!existing.revoked_at) {
        await q.change(
          "UPDATE api_tokens SET revoked_at=? WHERE tenant_id=? AND token_id=?",
          [nextRevokedAt, actor.tenantId, tokenId],
        );
        await this.advanceNavigation(q, actor.tenantId, ["access"]);
        markSqlAccessChanged(q);
      }
      return this.formatApiTokenRow({ ...existing, revoked_at: nextRevokedAt });
    });
  }

  /** Host-internal token verification using indexed sha256(plaintext) point lookup. */
  async authenticateApiToken(
    tenantId: string,
    plaintext: string,
  ): Promise<AuthenticatedApiToken | null> {
    requireId(tenantId, "租户标识");
    if (
      typeof plaintext !== "string" ||
      plaintext.length < 16 ||
      plaintext.length > 256 ||
      (!plaintext.startsWith("mz_col_") && !plaintext.startsWith("mz_pat_"))
    )
      return null;
    const tokenHash = createHash("sha256").update(plaintext, "utf8").digest("hex");
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    return this.transaction(async (q) => {
      const tokenRow = (
        await q.all<{
          token_id: string;
          tenant_id: string;
          owner_principal_id: string;
          collaborator_id: string | null;
          token_prefix: string;
          scopes_json: string;
          expires_at: string | null;
          last_used_at: string | null;
          revoked_at: string | null;
        }>(
          "SELECT token_id,tenant_id,owner_principal_id,collaborator_id,token_prefix,scopes_json,expires_at,last_used_at,revoked_at FROM api_tokens WHERE token_hash=? AND tenant_id=? LIMIT 1",
          [tokenHash, tenantId],
        )
      )[0];
      if (!tokenRow || tokenRow.revoked_at !== null) return null;
      if (
        tokenRow.expires_at !== null &&
        (Number.isNaN(Date.parse(tokenRow.expires_at)) ||
          Date.parse(tokenRow.expires_at) <= nowMs)
      )
        return null;
      const rawScopes = z
        .array(ownerTokenScopeSchema)
        .safeParse(JSON.parse(tokenRow.scopes_json));
      if (!rawScopes.success) return null;
      let grant: CollaboratorGrant | null = null;
      let effectiveScopes: OwnerTokenScope[] = rawScopes.data;
      if (tokenRow.collaborator_id) {
        const collabRaw = (
          await q.all<Parameters<PlatformStore["parseCollaboratorRow"]>[0] & Row>(
            "SELECT * FROM collaborators WHERE tenant_id=? AND collaborator_id=? AND owner_principal_id=? LIMIT 1",
            [tenantId, tokenRow.collaborator_id, tokenRow.owner_principal_id],
          )
        )[0];
        if (!collabRaw) return null;
        const parsedCollab = this.parseCollaboratorRow(collabRaw);
        if (parsedCollab.status !== "active" || parsedCollab.revoked_at !== null)
          return null;
        const tokenScopeSet = new Set(rawScopes.data);
        const narrowedScopes = parsedCollab.scopes.filter((s) =>
          tokenScopeSet.has(s),
        );
        grant = {
          ...this.toCollaboratorGrant(parsedCollab),
          scopes: narrowedScopes,
        };
        effectiveScopes = narrowedScopes;
      }
      const lastUsedMs = tokenRow.last_used_at ? Date.parse(tokenRow.last_used_at) : 0;
      if (!lastUsedMs || nowMs - lastUsedMs >= 60_000) {
        await q.change(
          "UPDATE api_tokens SET last_used_at=? WHERE tenant_id=? AND token_id=?",
          [now, tenantId, tokenRow.token_id],
        );
      }
      return {
        tokenId: tokenRow.token_id,
        tokenPrefix: tokenRow.token_prefix,
        tenantId: tokenRow.tenant_id,
        ownerPrincipalId: tokenRow.owner_principal_id,
        scopes: effectiveScopes,
        collaborator: grant,
      };
    });
  }

  /** Host-internal active collaborator lookup by platform principalId. */
  async getActiveCollaboratorByPrincipal(
    tenantId: string,
    principalId: string,
  ): Promise<CollaboratorGrant | null> {
    requireId(tenantId, "租户标识");
    if (!principalId || !principalId.startsWith("collab_")) return null;
    const rows = await this.transaction(
      (q) =>
        q.all<Parameters<PlatformStore["parseCollaboratorRow"]>[0] & Row>(
          "SELECT * FROM collaborators WHERE tenant_id=? AND principal_id=? AND status='active' AND revoked_at IS NULL LIMIT 1",
          [tenantId, principalId],
        ),
      "read",
    );
    return rows[0] ? this.toCollaboratorGrant(this.parseCollaboratorRow(rows[0])) : null;
  }

  /** Host-internal active collaborator lookup by platform actantId. */
  async getActiveCollaboratorByActant(
    tenantId: string,
    actantId: string,
  ): Promise<CollaboratorGrant | null> {
    requireId(tenantId, "租户标识");
    if (!actantId || !actantId.startsWith("act_collab_")) return null;
    const rows = await this.transaction(
      (q) =>
        q.all<Parameters<PlatformStore["parseCollaboratorRow"]>[0] & Row>(
          "SELECT * FROM collaborators WHERE tenant_id=? AND actant_id=? AND status='active' AND revoked_at IS NULL LIMIT 1",
          [tenantId, actantId],
        ),
      "read",
    );
    return rows[0] ? this.toCollaboratorGrant(this.parseCollaboratorRow(rows[0])) : null;
  }

  /** Host-internal active collaborator lookup by dedicated conversationId. */
  async getActiveCollaboratorByConversation(
    tenantId: string,
    conversationId: string,
  ): Promise<CollaboratorGrant | null> {
    requireId(tenantId, "租户标识");
    if (!conversationId) return null;
    const rows = await this.transaction(
      (q) =>
        q.all<Parameters<PlatformStore["parseCollaboratorRow"]>[0] & Row>(
          "SELECT * FROM collaborators WHERE tenant_id=? AND conversation_id=? AND status='active' AND revoked_at IS NULL LIMIT 1",
          [tenantId, conversationId],
        ),
      "read",
    );
    return rows[0] ? this.toCollaboratorGrant(this.parseCollaboratorRow(rows[0])) : null;
  }

  /** Host-internal bounded active collaborator list for an owner. */
  async listActiveCollaboratorsForOwner(
    tenantId: string,
    ownerPrincipalId: string,
    limit = 100,
  ): Promise<CollaboratorRow[]> {
    requireId(tenantId, "租户标识");
    requireId(ownerPrincipalId, "主人主体标识");
    const bounded = Math.max(1, Math.min(200, limit));
    const rows = await this.transaction(
      (q) =>
        q.all<Parameters<PlatformStore["parseCollaboratorRow"]>[0] & Row>(
          "SELECT * FROM collaborators WHERE tenant_id=? AND owner_principal_id=? AND status='active' AND revoked_at IS NULL ORDER BY created_at DESC, collaborator_id DESC LIMIT ?",
          [tenantId, ownerPrincipalId, bounded],
        ),
      "read",
    );
    return rows.map((row) => this.parseCollaboratorRow(row));
  }

  /** Host-internal bounded active collaborator list for runtime principal matching. */
  async listActiveCollaboratorsForTenant(
    tenantId: string,
    limit = 200,
  ): Promise<CollaboratorGrant[]> {
    requireId(tenantId, "租户标识");
    const bounded = Math.max(1, Math.min(500, limit));
    const rows = await this.transaction(
      (q) =>
        q.all<Parameters<PlatformStore["parseCollaboratorRow"]>[0] & Row>(
          "SELECT * FROM collaborators WHERE tenant_id=? AND status='active' AND revoked_at IS NULL ORDER BY created_at DESC, collaborator_id DESC LIMIT ?",
          [tenantId, bounded],
        ),
      "read",
    );
    return rows.map((row) => this.toCollaboratorGrant(this.parseCollaboratorRow(row)));
  }

  async createCollaboratorInvocation(
    access: PlatformActor,
    input: {
      invocationId: string;
      collaboratorId: string;
      conversationId: string;
      taskId?: string | null;
      initiatedByInputId?: string | null;
      driver: CollaboratorOutboundDriver;
      prompt: string;
      cwd: string;
      permissionMode: CollaboratorInvocationPermissionMode;
      resumedSessionId?: string | null;
      startedAt?: string;
    },
  ): Promise<CollaboratorInvocationRow> {
    const actor = await this.authorize(access);
    this.assertOwnerOrOwnerAgent(actor, "只有工作区主人或内置智能体可以发起协作者调用。");
    requireId(input.invocationId, "调用标识");
    requireId(input.collaboratorId, "协作者标识");
    requireId(input.conversationId, "对话标识");
    collaboratorOutboundDriverSchema.parse(input.driver);
    collaboratorInvocationPermissionModeSchema.parse(input.permissionMode);
    const now = input.startedAt ?? new Date().toISOString();
    this.assertValidTimestamp(now, "调用开始时间");
    return this.transaction(async (q) => {
      await q.change(
        "INSERT INTO collaborator_invocations(invocation_id,tenant_id,owner_principal_id,collaborator_id,conversation_id,task_id,initiated_by_input_id,driver,status,prompt,cwd,permission_mode,external_session_id,resumed_session_id,output_text,progress_text,error_message,exit_code,started_at,finished_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'running',?,?,?,NULL,?,NULL,NULL,NULL,NULL,?,NULL,?,?)",
        [
          input.invocationId,
          actor.tenantId,
          actor.principalId,
          input.collaboratorId,
          input.conversationId,
          input.taskId ?? null,
          input.initiatedByInputId ?? null,
          input.driver,
          input.prompt,
          input.cwd,
          input.permissionMode,
          input.resumedSessionId ?? null,
          now,
          now,
          now,
        ],
      );
      await q.change(
        "UPDATE conversations SET updated_at=? WHERE tenant_id=? AND conversation_id=?",
        [now, actor.tenantId, input.conversationId],
      );
      await this.advanceNavigation(q, actor.tenantId, ["conversations"]);
      return {
        invocation_id: input.invocationId,
        tenant_id: actor.tenantId,
        owner_principal_id: actor.principalId,
        collaborator_id: input.collaboratorId,
        conversation_id: input.conversationId,
        task_id: input.taskId ?? null,
        initiated_by_input_id: input.initiatedByInputId ?? null,
        driver: input.driver,
        status: "running",
        prompt: input.prompt,
        cwd: input.cwd,
        permission_mode: input.permissionMode,
        external_session_id: null,
        resumed_session_id: input.resumedSessionId ?? null,
        output_text: null,
        progress_text: null,
        error_message: null,
        exit_code: null,
        started_at: now,
        finished_at: null,
        created_at: now,
        updated_at: now,
      };
    });
  }

  async updateCollaboratorInvocation(
    access: PlatformActor,
    invocationId: string,
    patch: {
      status?: CollaboratorInvocationStatus;
      externalSessionId?: string | null;
      outputText?: string | null;
      progressText?: string | null;
      errorMessage?: string | null;
      exitCode?: number | null;
      finishedAt?: string | null;
    },
  ): Promise<CollaboratorInvocationRow> {
    const actor = await this.authorize(access);
    this.assertOwnerOrOwnerAgent(actor, "只有工作区主人或内置智能体可以更新协作者调用状态。");
    requireId(invocationId, "调用标识");
    if (patch.status !== undefined)
      collaboratorInvocationStatusSchema.parse(patch.status);
    const now = new Date().toISOString();
    return this.transaction(async (q) => {
      const existing = (
        await q.all<Parameters<PlatformStore["parseCollaboratorInvocationRow"]>[0] & Row>(
          "SELECT * FROM collaborator_invocations WHERE tenant_id=? AND owner_principal_id=? AND invocation_id=? LIMIT 1",
          [actor.tenantId, actor.principalId, invocationId],
        )
      )[0];
      if (!existing)
        throw new PlatformStorageError("not_found", "协作者调用记录不存在。");
      const current = this.parseCollaboratorInvocationRow(existing);
      const nextStatus = patch.status ?? current.status;
      const nextExternalSessionId =
        patch.externalSessionId !== undefined
          ? patch.externalSessionId
          : current.external_session_id;
      const nextOutputText =
        patch.outputText !== undefined ? patch.outputText : current.output_text;
      const nextProgressText =
        patch.progressText !== undefined
          ? patch.progressText
          : current.progress_text;
      const nextErrorMessage =
        patch.errorMessage !== undefined
          ? patch.errorMessage
          : current.error_message;
      const nextExitCode =
        patch.exitCode !== undefined ? patch.exitCode : current.exit_code;
      const nextFinishedAt =
        patch.finishedAt !== undefined
          ? patch.finishedAt
          : nextStatus !== "running"
            ? (current.finished_at ?? now)
            : null;
      await q.change(
        "UPDATE collaborator_invocations SET status=?,external_session_id=?,output_text=?,progress_text=?,error_message=?,exit_code=?,finished_at=?,updated_at=? WHERE tenant_id=? AND invocation_id=?",
        [
          nextStatus,
          nextExternalSessionId,
          nextOutputText,
          nextProgressText,
          nextErrorMessage,
          nextExitCode,
          nextFinishedAt,
          now,
          actor.tenantId,
          invocationId,
        ],
      );
      if (nextStatus !== current.status) {
        await q.change(
          "UPDATE conversations SET updated_at=? WHERE tenant_id=? AND conversation_id=?",
          [now, actor.tenantId, current.conversation_id],
        );
        await this.advanceNavigation(q, actor.tenantId, ["conversations"]);
      }
      return {
        ...current,
        status: nextStatus,
        external_session_id: nextExternalSessionId,
        output_text: nextOutputText,
        progress_text: nextProgressText,
        error_message: nextErrorMessage,
        exit_code: nextExitCode,
        finished_at: nextFinishedAt,
        updated_at: now,
      };
    });
  }

  async getCollaboratorInvocation(
    access: PlatformActor,
    invocationId: string,
  ): Promise<CollaboratorInvocationRow> {
    const actor = await this.authorize(access);
    this.assertOwnerOrOwnerAgent(actor, "只有工作区主人或内置智能体可以查看协作者调用记录。");
    requireId(invocationId, "调用标识");
    return this.transaction(async (q) => {
      const rows = await q.all<
        Parameters<PlatformStore["parseCollaboratorInvocationRow"]>[0] & Row
      >(
        "SELECT * FROM collaborator_invocations WHERE tenant_id=? AND owner_principal_id=? AND invocation_id=? LIMIT 1",
        [actor.tenantId, actor.principalId, invocationId],
      );
      if (!rows[0])
        throw new PlatformStorageError("not_found", "协作者调用记录不存在。");
      return this.parseCollaboratorInvocationRow(rows[0]);
    }, "read");
  }

  async listCollaboratorInvocations(
    access: PlatformActor,
    options: {
      collaboratorId?: string;
      conversationId?: string;
      status?: CollaboratorInvocationStatus;
      limit?: number;
      after?: { createdAt: string; invocationId: string };
    } = {},
  ): Promise<CollaboratorInvocationRow[]> {
    const actor = await this.authorize(access);
    this.assertOwnerOrOwnerAgent(actor, "只有工作区主人或内置智能体可以查看协作者调用记录。");
    const limit = options.limit ?? 30;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new PlatformStorageError("invalid", "分页大小无效。");
    const conditions = ["tenant_id=?", "owner_principal_id=?"];
    const values: Scalar[] = [actor.tenantId, actor.principalId];
    if (options.collaboratorId !== undefined) {
      requireId(options.collaboratorId, "协作者标识");
      conditions.push("collaborator_id=?");
      values.push(options.collaboratorId);
    }
    if (options.conversationId !== undefined) {
      requireId(options.conversationId, "对话标识");
      conditions.push("conversation_id=?");
      values.push(options.conversationId);
    }
    if (options.status !== undefined) {
      collaboratorInvocationStatusSchema.parse(options.status);
      conditions.push("status=?");
      values.push(options.status);
    }
    if (options.after) {
      this.assertValidTimestamp(options.after.createdAt, "调用游标时间");
      requireId(options.after.invocationId, "调用游标标识");
      conditions.push("(created_at<? OR (created_at=? AND invocation_id<?))");
      values.push(
        options.after.createdAt,
        options.after.createdAt,
        options.after.invocationId,
      );
    }
    values.push(limit);
    return this.transaction(async (q) => {
      const rows = await q.all<
        Parameters<PlatformStore["parseCollaboratorInvocationRow"]>[0] & Row
      >(
        `SELECT * FROM collaborator_invocations WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC, invocation_id DESC LIMIT ?`,
        values,
      );
      return rows.map((row) => this.parseCollaboratorInvocationRow(row));
    }, "read");
  }

  /** Host startup cleanup for invocations left in running state across restarts. */
  async failOrphanedRunningInvocations(tenantId?: string): Promise<number> {
    const now = new Date().toISOString();
    return this.transaction(async (q) => {
      const where = tenantId
        ? "WHERE tenant_id=? AND status='running'"
        : "WHERE status='running'";
      const args: Scalar[] = tenantId
        ? ["服务重启，执行已中断。", now, now, tenantId]
        : ["服务重启，执行已中断。", now, now];
      return q.change(
        `UPDATE collaborator_invocations SET status='failed', error_message=?, finished_at=?, updated_at=? ${where}`,
        args,
      );
    });
  }

  /** Host-internal background lifecycle update (bypasses short-lived invocation actor TTL). */
  async updateCollaboratorInvocationInternal(
    tenantId: string,
    invocationId: string,
    patch: {
      status?: CollaboratorInvocationStatus;
      externalSessionId?: string | null;
      outputText?: string | null;
      progressText?: string | null;
      errorMessage?: string | null;
      exitCode?: number | null;
      finishedAt?: string | null;
    },
  ): Promise<CollaboratorInvocationRow> {
    requireId(tenantId, "租户标识");
    requireId(invocationId, "调用标识");
    if (patch.status !== undefined)
      collaboratorInvocationStatusSchema.parse(patch.status);
    const now = new Date().toISOString();
    return this.transaction(async (q) => {
      const existing = (
        await q.all<Parameters<PlatformStore["parseCollaboratorInvocationRow"]>[0] & Row>(
          "SELECT * FROM collaborator_invocations WHERE tenant_id=? AND invocation_id=? LIMIT 1",
          [tenantId, invocationId],
        )
      )[0];
      if (!existing)
        throw new PlatformStorageError("not_found", "协作者调用记录不存在。");
      const current = this.parseCollaboratorInvocationRow(existing);
      const nextStatus = patch.status ?? current.status;
      const nextExternalSessionId =
        patch.externalSessionId !== undefined
          ? patch.externalSessionId
          : current.external_session_id;
      const nextOutputText =
        patch.outputText !== undefined ? patch.outputText : current.output_text;
      const nextProgressText =
        patch.progressText !== undefined
          ? patch.progressText
          : current.progress_text;
      const nextErrorMessage =
        patch.errorMessage !== undefined
          ? patch.errorMessage
          : current.error_message;
      const nextExitCode =
        patch.exitCode !== undefined ? patch.exitCode : current.exit_code;
      const nextFinishedAt =
        patch.finishedAt !== undefined
          ? patch.finishedAt
          : nextStatus !== "running"
            ? (current.finished_at ?? now)
            : null;
      await q.change(
        "UPDATE collaborator_invocations SET status=?,external_session_id=?,output_text=?,progress_text=?,error_message=?,exit_code=?,finished_at=?,updated_at=? WHERE tenant_id=? AND invocation_id=?",
        [
          nextStatus,
          nextExternalSessionId,
          nextOutputText,
          nextProgressText,
          nextErrorMessage,
          nextExitCode,
          nextFinishedAt,
          now,
          tenantId,
          invocationId,
        ],
      );
      if (nextStatus !== current.status) {
        await q.change(
          "UPDATE conversations SET updated_at=? WHERE tenant_id=? AND conversation_id=?",
          [now, tenantId, current.conversation_id],
        );
        await this.advanceNavigation(q, tenantId, ["conversations"]);
      }
      return {
        ...current,
        status: nextStatus,
        external_session_id: nextExternalSessionId,
        output_text: nextOutputText,
        progress_text: nextProgressText,
        error_message: nextErrorMessage,
        exit_code: nextExitCode,
        finished_at: nextFinishedAt,
        updated_at: now,
      };
    });
  }

  /** Host-internal point read for background wait/completion loops. */
  async getCollaboratorInvocationInternal(
    tenantId: string,
    invocationId: string,
  ): Promise<CollaboratorInvocationRow> {
    requireId(tenantId, "租户标识");
    requireId(invocationId, "调用标识");
    return this.transaction(async (q) => {
      const rows = await q.all<
        Parameters<PlatformStore["parseCollaboratorInvocationRow"]>[0] & Row
      >(
        "SELECT * FROM collaborator_invocations WHERE tenant_id=? AND invocation_id=? LIMIT 1",
        [tenantId, invocationId],
      );
      if (!rows[0])
        throw new PlatformStorageError("not_found", "协作者调用记录不存在。");
      return this.parseCollaboratorInvocationRow(rows[0]);
    }, "read");
  }

  /** Resolves tenant/owner/collaborator scope for external UI bridge requests. */
  async resolveCollaboratorBridgeScope(
    access: PlatformActor,
    driver?: CollaboratorOutboundDriver,
  ): Promise<{
    tenantId: string;
    ownerPrincipalId: string;
    collaboratorId: string | null;
    outboundDriver: CollaboratorOutboundDriver | null;
  }> {
    if (driver !== undefined) {
      collaboratorOutboundDriverSchema.parse(driver);
    }
    const actor = await this.authorize(access);
    const grant = this.collaboratorOf(actor);
    if (grant) {
      const row = (
        await this.transaction(
          (q) =>
            q.all<{
              outbound_driver: string | null;
              outbound_enabled: number | boolean;
            }>(
              "SELECT outbound_driver, outbound_enabled FROM collaborators WHERE tenant_id=? AND collaborator_id=? LIMIT 1",
              [actor.tenantId, grant.collaboratorId],
            ),
          "read",
        )
      )[0];
      if (
        !row ||
        !row.outbound_enabled ||
        (driver && row.outbound_driver !== driver)
      ) {
        throw new PlatformStorageError("forbidden", "当前协作者未启用对应的桌面桥接驱动。");
      }
      return {
        tenantId: actor.tenantId,
        ownerPrincipalId: grant.ownerPrincipalId,
        collaboratorId: grant.collaboratorId,
        outboundDriver: row.outbound_driver
          ? collaboratorOutboundDriverSchema.parse(row.outbound_driver)
          : null,
      };
    }
    if (actor.kind === "human") {
      return {
        tenantId: actor.tenantId,
        ownerPrincipalId: actor.principalId,
        collaboratorId: null,
        outboundDriver: null,
      };
    }
    throw new PlatformStorageError("forbidden", "当前身份无权连接协作者桌面桥接。");
  }

  /** Lists pending running invocations eligible for an external UI bridge belonging to the caller. */
  async listCollaboratorBridgeInvocations(
    access: PlatformActor,
    options: { driver?: CollaboratorOutboundDriver; limit?: number } = {},
  ): Promise<CollaboratorInvocationRow[]> {
    const actor = await this.authorize(access);
    if (options.driver !== undefined) {
      collaboratorOutboundDriverSchema.parse(options.driver);
    }
    const limit = options.limit ?? 10;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      throw new PlatformStorageError("invalid", "分页大小无效。");
    const grant = this.collaboratorOf(actor);
    const conditions = ["tenant_id=?", "status='running'"];
    const values: Scalar[] = [actor.tenantId];
    if (grant) {
      conditions.push("collaborator_id=?");
      values.push(grant.collaboratorId);
    } else if (actor.kind === "human") {
      conditions.push("owner_principal_id=?");
      values.push(actor.principalId);
    } else {
      throw new PlatformStorageError("forbidden", "当前身份无权轮询协作者桥接队列。");
    }
    if (options.driver !== undefined) {
      conditions.push("driver=?");
      values.push(options.driver);
    }
    values.push(limit);
    return this.transaction(async (q) => {
      const rows = await q.all<
        Parameters<PlatformStore["parseCollaboratorInvocationRow"]>[0] & Row
      >(
        `SELECT * FROM collaborator_invocations WHERE ${conditions.join(" AND ")} ORDER BY created_at ASC, invocation_id ASC LIMIT ?`,
        values,
      );
      return rows.map((row) => this.parseCollaboratorInvocationRow(row));
    }, "read");
  }

  /** Reports progress or completion from a connected external UI bridge (scoped to owner or matching collaborator). */
  async reportCollaboratorBridgeInvocation(
    access: PlatformActor,
    invocationId: string,
    patch: {
      status?: CollaboratorInvocationStatus;
      externalSessionId?: string | null;
      outputText?: string | null;
      progressText?: string | null;
      errorMessage?: string | null;
      exitCode?: number | null;
    },
  ): Promise<CollaboratorInvocationRow> {
    const actor = await this.authorize(access);
    requireId(invocationId, "调用标识");
    if (patch.status !== undefined)
      collaboratorInvocationStatusSchema.parse(patch.status);
    const grant = this.collaboratorOf(actor);
    if (!grant && actor.kind !== "human")
      throw new PlatformStorageError("forbidden", "当前身份无权回传协作者桥接状态。");
    const now = new Date().toISOString();
    return this.transaction(async (q) => {
      const existing = (
        await q.all<
          Parameters<PlatformStore["parseCollaboratorInvocationRow"]>[0] & Row
        >(
          "SELECT * FROM collaborator_invocations WHERE tenant_id=? AND invocation_id=? LIMIT 1",
          [actor.tenantId, invocationId],
        )
      )[0];
      if (!existing)
        throw new PlatformStorageError("not_found", "协作者调用记录不存在。");
      const current = this.parseCollaboratorInvocationRow(existing);
      if (grant) {
        if (current.collaborator_id !== grant.collaboratorId)
          throw new PlatformStorageError("forbidden", "协作者只能回传自己的调用状态。");
      } else if (current.owner_principal_id !== actor.principalId) {
        throw new PlatformStorageError("forbidden", "无权回传其他成员的协作者调用状态。");
      }
      // Preserve terminal states (e.g. cancelled in Morphz while bridge finishes concurrently).
      if (current.status !== "running") return current;
      const nextStatus = patch.status ?? current.status;
      const nextExternalSessionId =
        patch.externalSessionId !== undefined
          ? patch.externalSessionId
          : current.external_session_id;
      const nextOutputText =
        patch.outputText !== undefined ? patch.outputText : current.output_text;
      const nextProgressText =
        patch.progressText !== undefined
          ? patch.progressText
          : current.progress_text;
      const nextErrorMessage =
        patch.errorMessage !== undefined
          ? patch.errorMessage
          : current.error_message;
      const nextExitCode =
        patch.exitCode !== undefined ? patch.exitCode : current.exit_code;
      const nextFinishedAt = nextStatus !== "running" ? now : null;
      await q.change(
        "UPDATE collaborator_invocations SET status=?,external_session_id=?,output_text=?,progress_text=?,error_message=?,exit_code=?,finished_at=?,updated_at=? WHERE tenant_id=? AND invocation_id=?",
        [
          nextStatus,
          nextExternalSessionId,
          nextOutputText,
          nextProgressText,
          nextErrorMessage,
          nextExitCode,
          nextFinishedAt,
          now,
          actor.tenantId,
          invocationId,
        ],
      );
      if (nextStatus !== current.status) {
        await q.change(
          "UPDATE conversations SET updated_at=? WHERE tenant_id=? AND conversation_id=?",
          [now, actor.tenantId, current.conversation_id],
        );
        await this.advanceNavigation(q, actor.tenantId, ["conversations"]);
      }
      return {
        ...current,
        status: nextStatus,
        external_session_id: nextExternalSessionId,
        output_text: nextOutputText,
        progress_text: nextProgressText,
        error_message: nextErrorMessage,
        exit_code: nextExitCode,
        finished_at: nextFinishedAt,
        updated_at: now,
      };
    });
  }

  private sdkFail: (
    code: "invalid" | "forbidden" | "not_found" | "conflict",
    message: string,
  ) => never = (code, message) => {
    throw new PlatformStorageError(code, message);
  };

  async verifyCognitiveOperationAuthority(
    access: PlatformActor,
    input: {
      readonly projectId: string;
      readonly effect: "read" | "write" | "execute";
      readonly authority: OperationAuthority;
    },
  ): Promise<void> {
    const prepared = await this.prepareCognitiveActor(access);
    await this.transaction(async (q) => {
      await this.assertCognitiveOperationPolicy(q, prepared, input.projectId, {
        id: "authority-check",
        title: "Authority check",
        description: "Authority check",
        scope: "project",
        effect: input.effect,
        authority: input.authority,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        outputSchema: { type: "object", properties: {}, additionalProperties: false },
      });
    }, "read");
  }

  async withRoutines<T>(access: PlatformActor,mode:"read"|"write",run:(repo:RoutineRepository, owner:{tenantId:string;principalId:string;actantId:string})=>Promise<T>): Promise<T> {
    const actor=await this.authorize(access);
    if(this.collaboratorOf(actor)||actor.runtimeTaskRun||
       (actor.kind!=="human"&&(actor.kind!=="agent"||!actor.runtimeInputId||!actor.initiatingHumanActantId)))
      throw new PlatformStorageError("forbidden","只有你和你当前对话中的智能体可以管理日常安排。");
    return this.transaction(q=>run(
      new RoutineRepository(q,actor,this.backend.kind==="postgres",projectId=>this.assertMember(q,actor,projectId,mode==="write")),
      {tenantId:actor.tenantId,principalId:actor.principalId,actantId:actor.initiatingHumanActantId??actor.actantId}),mode);
  }

  async getAppPrivateStoreEntry(
    access: PlatformActor,
    input: {
      readonly appId: string;
      readonly scopeKey: string;
      readonly storeKey: string;
    },
  ): Promise<AppPrivateStoreEntry | null> {
    if(input.appId===routineAppId) throw new PlatformStorageError("forbidden","请通过「日常」访问。");
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "外部提供方无权访问应用私有存储。");
    return this.transaction(
      (q) =>
        getAppPrivateStoreEntry(
          q,
          this.sdkFail,
          actor.tenantId,
          actor.principalId,
          input.appId,
          input.scopeKey,
          input.storeKey,
        ),
      "read",
    );
  }

  async setAppPrivateStoreEntry(
    access: PlatformActor,
    input: {
      readonly appId: string;
      readonly scopeKey: string;
      readonly storeKey: string;
      readonly valueJson: string;
    },
  ): Promise<AppPrivateStoreEntry> {
    if(input.appId===routineAppId) throw new PlatformStorageError("forbidden","请通过「日常」访问。");
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "外部提供方无权写入应用私有存储。");
    const now = new Date().toISOString();
    return this.transaction((q) =>
      setAppPrivateStoreEntry(
        q,
        this.sdkFail,
        actor.tenantId,
        actor.principalId,
        input.appId,
        input.scopeKey,
        input.storeKey,
        input.valueJson,
        now,
      ),
    );
  }

  async deleteAppPrivateStoreEntry(
    access: PlatformActor,
    input: {
      readonly appId: string;
      readonly scopeKey: string;
      readonly storeKey: string;
    },
  ): Promise<boolean> {
    if(input.appId===routineAppId) throw new PlatformStorageError("forbidden","请通过「日常」访问。");
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "外部提供方无权删除应用私有存储。");
    return this.transaction((q) =>
      deleteAppPrivateStoreEntry(
        q,
        this.sdkFail,
        actor.tenantId,
        actor.principalId,
        input.appId,
        input.scopeKey,
        input.storeKey,
      ),
    );
  }

  async listAppPrivateStoreEntries(
    access: PlatformActor,
    input: {
      readonly appId: string;
      readonly scopeKey: string;
      readonly afterKey?: string;
      readonly limit?: number;
    },
  ): Promise<AppPrivateStorePage> {
    if(input.appId===routineAppId) throw new PlatformStorageError("forbidden","请通过「日常」访问。");
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "外部提供方无权列举应用私有存储。");
    return this.transaction(
      (q) =>
        listAppPrivateStoreEntries(
          q,
          this.sdkFail,
          actor.tenantId,
          actor.principalId,
          input.appId,
          input.scopeKey,
          { afterKey: input.afterKey, limit: input.limit },
        ),
      "read",
    );
  }

  async getCognitiveAppTrustPolicy(
    access: PlatformActor,
    appId: string,
  ): Promise<CognitiveAppTrustPolicy> {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "外部提供方无权读取信任策略。");
    return this.transaction(
      (q) =>
        getCognitiveAppTrustPolicy(
          q,
          this.sdkFail,
          actor.tenantId,
          actor.principalId,
          appId,
        ),
      "read",
    );
  }

  async setCognitiveAppTrustPolicy(
    access: PlatformActor,
    input: {
      readonly appId: string;
      readonly trustTier: TrustTier;
      readonly conversationReadTier: ConversationReadTier;
      readonly allowMemoryRead?: boolean;
      readonly allowNetworkEgress?: boolean;
      readonly allowedEgressHosts?: readonly string[];
      readonly allowWorkspaceFiles?: boolean;
    },
  ): Promise<CognitiveAppTrustPolicy> {
    const prepared = await this.prepareCognitiveActor(access, true);
    const now = new Date().toISOString();
    return this.transaction((q) =>
      upsertCognitiveAppTrustPolicy(
        q,
        this.sdkFail,
        prepared.actor.tenantId,
        prepared.actor.principalId,
        input,
        now,
      ),
    );
  }

  async readCognitiveAppPrivacyProjection(
    access: PlatformActor,
    input: {
      readonly appId: string;
      readonly projectId?: string;
      readonly requestedTier?: ConversationReadTier;
      readonly afterUpdatedAt?: string;
      readonly afterConversationId?: string;
      readonly limit?: number;
    },
  ): Promise<BoundedPrivacyProjectionPage> {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "外部提供方无权读取受保护投影。");
    return this.transaction(
      (q) =>
        readBoundedPrivacyProjection(
          q,
          this.sdkFail,
          actor.tenantId,
          actor.principalId,
          input.appId,
          input,
        ),
      "read",
    );
  }

  async putUiPackageAsset(
    access: PlatformActor,
    asset: AppUiPackageAssetRecord,
  ): Promise<AppUiPackageAssetRecord> {
    const prepared = await this.prepareCognitiveActor(access, true);
    return this.transaction((q) =>
      putUiPackageAsset(q, this.sdkFail, prepared.actor.tenantId, asset),
    );
  }

  async listUiPackageAssets(
    access: PlatformActor,
    input: {
      readonly appId: string;
      readonly packageVersion: string;
      readonly afterPath?: string;
      readonly limit?: number;
    },
  ) {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "外部提供方无权读取安装包资源。");
    return this.transaction(
      (q) =>
        listUiPackageAssets(
          q,
          this.sdkFail,
          actor.tenantId,
          input.appId,
          input.packageVersion,
          { afterPath: input.afterPath, limit: input.limit },
        ),
      "read",
    );
  }

  async createCognitiveAppAsyncJob(
    access: PlatformActor,
    input: {
      readonly jobId: string;
      readonly commandId: string;
      readonly appId: string;
      readonly projectId: string;
      readonly progressMessage?: string;
    },
  ): Promise<CognitiveAppAsyncJobRecord> {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "外部提供方无权创建异步任务。");
    const now = new Date().toISOString();
    return this.transaction((q) =>
      createAsyncJob(
        q,
        this.sdkFail,
        actor.tenantId,
        { ...input, ownerPrincipalId: actor.principalId },
        now,
      ),
    );
  }

  async updateCognitiveAppAsyncJob(
    access: PlatformActor,
    input: {
      readonly jobId: string;
      readonly expectedRevision: number;
      readonly status: CognitiveAppAsyncJobStatus;
      readonly progressPercent?: number | null;
      readonly progressMessage?: string | null;
      readonly resultSummaryJson?: string | null;
      readonly errorMessage?: string | null;
    },
  ): Promise<CognitiveAppAsyncJobRecord> {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "外部提供方无权更新异步任务。");
    const now = new Date().toISOString();
    return this.transaction((q) =>
      updateAsyncJob(
        q,
        this.sdkFail,
        actor.tenantId,
        actor.principalId,
        input,
        now,
      ),
    );
  }

  async requestCancelCognitiveAppAsyncJob(
    access: PlatformActor,
    jobId: string,
  ): Promise<CognitiveAppAsyncJobRecord> {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "外部提供方无权取消异步任务。");
    const now = new Date().toISOString();
    return this.transaction((q) =>
      requestCancelAsyncJob(
        q,
        this.sdkFail,
        actor.tenantId,
        actor.principalId,
        jobId,
        now,
      ),
    );
  }

  async getCognitiveAppAsyncJob(
    access: PlatformActor,
    jobId: string,
  ): Promise<CognitiveAppAsyncJobRecord | null> {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "外部提供方无权读取异步任务。");
    return this.transaction(
      (q) =>
        getAsyncJob(q, this.sdkFail, actor.tenantId, actor.principalId, jobId),
      "read",
    );
  }

  async listCognitiveAppAsyncJobs(
    access: PlatformActor,
    input: {
      readonly appId: string;
      readonly afterUpdatedAt?: string;
      readonly afterJobId?: string;
      readonly limit?: number;
    },
  ) {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "外部提供方无权列举异步任务。");
    return this.transaction(
      (q) =>
        listAsyncJobs(
          q,
          this.sdkFail,
          actor.tenantId,
          actor.principalId,
          input.appId,
          input,
        ),
      "read",
    );
  }

  async getCognitiveAppTransportConfig(
    access: PlatformActor,
    hostBindingId: string,
  ): Promise<CognitiveAppTransportConfigRecord | null> {
    const actor = await this.authorize(access);
    if (actor.kind === "provider")
      throw new PlatformStorageError("forbidden", "外部提供方无权读取传输配置。");
    return this.transaction(
      (q) =>
        getTransportConfig(q, this.sdkFail, actor.tenantId, hostBindingId),
      "read",
    );
  }

  async setCognitiveAppTransportConfig(
    access: PlatformActor,
    input: {
      readonly hostBindingId: string;
      readonly transportMode: CognitiveAppTransportMode;
      readonly transportKind: CognitiveAppTransportKind;
      readonly endpointRef?: string | null;
      readonly commandJson?: string | null;
    },
  ): Promise<CognitiveAppTransportConfigRecord> {
    const prepared = await this.prepareCognitiveActor(access, true);
    const now = new Date().toISOString();
    return this.transaction((q) =>
      upsertTransportConfig(
        q,
        this.sdkFail,
        prepared.actor.tenantId,
        input,
        now,
      ),
    );
  }

  async close() {
    await this.gate;
    if (this.backend.kind === "sqlite") this.backend.database.close();
    else await this.backend.releasePool();
  }
}

const CHANNEL_SESSION_PREFIXES: Record<string, string> = {
  wechat: "微信",
  wecom: "企业微信",
  feishu: "飞书",
  dingtalk: "钉钉",
  telegram: "Telegram",
  discord: "Discord",
};

export function formatRuntimeSessionTitle(input: {
  channel?: string | null;
  channelDisplayName?: string | null;
  channelDeleted?: boolean;
  projectKind?: string | null;
  projectTitle?: string | null;
  conversationKind?: string | null;
  conversationTitle?: string | null;
  archived?: boolean;
}): string | null {
  const suffix = input.archived || input.channelDeleted ? "（已归档）" : "";
  if (input.channel) {
    const prefix = CHANNEL_SESSION_PREFIXES[input.channel] ?? input.channel;
    const name = (input.channelDisplayName ?? input.conversationTitle ?? "").trim();
    const base =
      !name || name === prefix
        ? prefix
        : name.startsWith(`${prefix} `) ||
            name.startsWith(`${prefix}·`) ||
            name.startsWith(`${prefix} ·`)
          ? name
          : `${prefix} · ${name}`;
    return `${base}${suffix}`.slice(0, 180);
  }
  const kind = input.projectKind;
  const convTitle = input.conversationTitle?.trim() ?? "";
  if (kind === "dialogue") {
    if (
      input.conversationKind === "default" ||
      !convTitle ||
      convTitle === "默认对话"
    ) {
      return `主对话${suffix}`.slice(0, 180);
    }
    return `${convTitle}${suffix}`.slice(0, 180);
  }
  if (kind === "desk") return "工作台";
  if (kind === "inbox") return "事项";
  if (kind === "project") {
    const projectTitle = input.projectTitle?.trim() ?? "";
    if (input.conversationKind === "default" || !convTitle) {
      return `${projectTitle || "项目对话"}${suffix}`.slice(0, 180);
    }
    return `${projectTitle ? `${projectTitle} · ` : ""}${convTitle}${suffix}`.slice(
      0,
      180,
    );
  }
  if (convTitle) return `${convTitle}${suffix}`.slice(0, 180);
  return null;
}
