import { z } from "zod";
import type { ReferenceCursor, ReferencePage } from "../../core/src/object-reference.js";
import { reasoningEffortSchema } from "../../core/src/inference.js";
import { applicationStateSchema } from "../../core/src/applications.js";
import {
  PlatformStore,
  PlatformStorageError,
  type ApiTokenRow,
  type CollaboratorRow,
  type ContentDeliveryRow,
  type ContentRow,
  type ConversationRow,
  type PlatformActor,
  type ProjectAppLinkRow,
  type ProjectRow,
  type TaskListRow,
  type TaskResponseRow,
  type TaskVersionRow,
  type PriorRuntimeObservation,
  type TaskWatchSourceReader,
} from "../../platform/src/store.js";
import {
  collaboratorInvocationStatusSchema,
  collaboratorStatusSchema,
  type ApiTokenView,
  type CollaboratorView,
} from "../../core/src/collaborators.js";
import { toInvocationView } from "./collaborator-invoker.js";
import type { RuntimeBridge } from "./runtime.js";
import { morphzAgentAccess } from "../../core/src/model.js";
import {
  describeProjectRetirementBlocker,
  formatProjectRetirementBlockedMessage,
  isProjectRetirementRunBlocking,
  type ProjectRetirementBlocker,
  type ProjectRetirementConflictDetails,
} from "../../core/src/projects.js";
import {
  WORK_RELATION_REASON_MAX,
  workRelationKindSchema,
} from "../../core/src/work-relations.js";
import {
  searchSchema,
  type SearchHit,
  type SearchResult,
} from "../../core/src/retrieval.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/);
const pageSize = z.number().int().min(1).max(100);
const timestamp = z.string().datetime({ offset: false });
const isoDateTimeInput = z.iso.datetime({ offset: true });
const dueDateInput = z.union([
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  isoDateTimeInput,
]);

function normalizeIsoTimestamp(value: string): string {
  return new Date(value).toISOString();
}

function normalizeDueDate(value: string): string {
  return value.includes("T") ? new Date(value).toISOString() : value;
}

const projectPage = z
  .object({
    status: z.enum(["active", "archived", "deleted", "all"]).optional(),
    query: z.string().max(200).optional(),
    offset: z.number().int().min(0).max(1_000_000).optional(),
    limit: pageSize.optional(),
    after: z
      .object({ updatedAt: timestamp, projectId: id })
      .strict()
      .optional(),
  })
  .strict();
const projectCreate = z
  .object({
    commandId: id,
    projectId: id,
    title: z.string(),
    description: z.string().max(500).nullable().optional(),
    instructions: z.string().max(12000).nullable().optional(),
    contextMode: z.enum(["shared", "isolated"]).optional(),
  })
  .strict();
const projectRename = z
  .object({
    commandId: id,
    projectId: id,
    expectedRevision: z.number().int().positive(),
    title: z.string(),
  })
  .strict();
const projectUpdate = z
  .object({
    commandId: id,
    projectId: id,
    expectedRevision: z.number().int().positive(),
    description: z.string().max(500).nullable().optional(),
    instructions: z.string().max(12000).nullable().optional(),
  })
  .strict();
const projectState = z
  .object({
    commandId: id,
    projectId: id,
    expectedRevision: z.number().int().positive(),
    state: z.enum(["active", "archived", "deleted"]),
  })
  .strict();
const projectLookup = z.object({ projectId: id }).strict();
const projectAppLinksLookup = z
  .object({
    projectId: id,
    appId: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    after: z
      .object({ updatedAt: timestamp, linkId: id })
      .strict()
      .optional(),
  })
  .strict();
const projectAppLinkUpsert = z
  .object({
    commandId: id,
    linkId: id,
    projectId: id,
    appId: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/),
    instanceId: id.optional(),
    resourceId: z.string().min(1).max(200),
    resourceKind: z.string().min(1).max(80),
    title: z.string().min(1).max(180),
    summary: z.string().max(500).nullable().optional(),
  })
  .strict();
const projectAppLinkRemove = z
  .object({
    commandId: id,
    linkId: id.optional(),
    projectId: id.optional(),
    appId: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/).optional(),
    instanceId: id.optional(),
    resourceId: z.string().min(1).max(200).optional(),
  })
  .strict();
const projectUnderstandingLookup = z
  .object({
    projectId: id,
    revision: z.number().int().positive().optional(),
  })
  .strict();
const appViewLaunch = z
  .object({
    commandId: id,
    projectId: id,
    appId: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/),
    packageVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    state: applicationStateSchema,
  })
  .strict();
const appViewChange = z
  .object({
    commandId: id,
    viewId: id,
    expectedRevision: z.number().int().positive(),
  })
  .strict();
const appViewSave = appViewChange
  .extend({ state: applicationStateSchema })
  .strict();
const conversationPage = z
  .object({
    projectId: id,
    archived: z.boolean().optional(),
    limit: pageSize.optional(),
    after: z
      .object({ updatedAt: timestamp, conversationId: id })
      .strict()
      .optional(),
  })
  .strict();
const conversationNavigationPage = z
  .object({
    limit: pageSize.optional(),
    after: z
      .object({ updatedAt: timestamp, conversationId: id })
      .strict()
      .optional(),
  })
  .strict();
const conversationStart = z
  .object({
    commandId: id,
    conversationId: id,
    projectId: id,
    title: z.string(),
    inputFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const conversationUpdate = z
  .object({
    commandId: id,
    conversationId: id,
    expectedRevision: z.number().int().positive(),
    title: z.string().optional(),
    archived: z.boolean().optional(),
  })
  .strict();
// null explicitly means unassigned; omission preserves the current selection.
const taskAssigneeId = id.nullable();
const taskPage = z
  .object({
    projectId: id.optional(),
    owner: z.enum(["mine", "human", "agent", "all"]).optional(),
    assigneeId: taskAssigneeId.optional(),
    view: z.enum(["actionable", "delegated", "all"]).optional(),
    execution: z
      .enum([
        "open",
        "planned",
        "active",
        "waiting",
        "completed",
        "cancelled",
        "all",
      ])
      .optional(),
    includeSnoozed: z.boolean().optional(),
    query: z.string().max(200).optional(),
    limit: pageSize.optional(),
    after: z
      .object({ orderRank: z.number().int(), taskId: id })
      .strict()
      .optional(),
  })
  .strict();
const taskCreate = z
  .object({
    commandId: id,
    taskId: id,
    projectId: id,
    title: z.string(),
    description: z.string().optional(),
    assigneeId: taskAssigneeId,
    modelId: z.string().trim().min(1).max(100).nullable().optional(),
    reasoningEffort: reasoningEffortSchema.nullable().optional(),
    notBefore: isoDateTimeInput.nullable().optional(),
    everySeconds: z.number().int().min(60).max(31536000).nullable().optional(),
    dueDate: dueDateInput.optional(),
    scheduledFor: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    snoozeUntil: isoDateTimeInput.nullable().optional(),
    originConversationId: id.nullable().optional(),
    originProjectId: id.nullable().optional(),
    originThreadId: id.nullable().optional(),
    sourceBody: z.string().max(30_000).nullable().optional(),
    resultIds: z.array(id).max(100).optional(),
    dependsOnIds: z.array(id).max(100).optional(),
    watchSourceIds: z.array(id).max(100).optional(),
  })
  .strict();
const taskVersionLookup = z
  .object({ taskId: id, revision: z.number().int().positive().optional() })
  .strict();
const taskVersionPage = z
  .object({
    taskId: id,
    limit: pageSize.optional(),
    beforeRevision: z.number().int().positive().optional(),
  })
  .strict();
const taskRevise = z
  .object({
    commandId: id,
    taskId: id,
    expectedRevision: z.number().int().positive(),
    title: z.string().optional(),
    description: z.string().optional(),
    projectId: id.optional(),
    assigneeId: taskAssigneeId.optional(),
    assignment: z.enum(["proposed", "accepted", "declined"]).optional(),
    modelId: z.string().trim().min(1).max(100).nullable().optional(),
    reasoningEffort: reasoningEffortSchema.nullable().optional(),
    notBefore: isoDateTimeInput.nullable().optional(),
    everySeconds: z.number().int().min(60).max(31536000).nullable().optional(),
    execution: z
      .enum(["planned", "active", "waiting", "completed", "cancelled"])
      .optional(),
    dueDate: dueDateInput.nullable().optional(),
    scheduledFor: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    snoozeUntil: isoDateTimeInput.nullable().optional(),
    resultIds: z.array(id).max(100).optional(),
    dependsOnIds: z.array(id).max(100).optional(),
    watchSourceIds: z.array(id).max(100).optional(),
  })
  .strict();
const taskRespond = z
  .object({
    commandId: id,
    taskId: id,
    expectedRevision: z.number().int().positive(),
    body: z.string(),
    mode: z.enum(["complete", "decline_redirect"]).optional(),
    wakeupSessionId: id.optional(),
  })
  .strict();
const taskComment = z
  .object({
    commandId: id,
    taskId: id,
    body: z.string(),
    wakeupSessionId: id.optional(),
  })
  .strict();
const taskDeliver = z
  .object({
    commandId: id,
    taskId: id,
    expectedRevision: z.number().int().positive(),
    summary: z.string(),
    resultIds: z.array(id).max(100).optional(),
  })
  .strict();
const taskReview = z
  .object({
    commandId: id,
    taskId: id,
    expectedRevision: z.number().int().positive(),
    action: z.enum(["accept", "request_changes"]),
    body: z.string().optional(),
    wakeupSessionId: id.optional(),
  })
  .strict();
const taskResponsePage = z
  .object({
    taskId: id,
    responseId: id.optional(),
    limit: pageSize.optional(),
    after: z
      .object({ createdAt: timestamp, responseId: id })
      .strict()
      .optional(),
  })
  .strict();
const taskComplete = z
  .object({
    commandId: id,
    taskId: id,
    expectedRevision: z.number().int().positive(),
    completed: z.boolean(),
  })
  .strict();
const taskRunRequest = z
  .object({
    commandId: id,
    taskId: id,
    expectedRevision: z.number().int().positive(),
    sessionId: id,
    intent: z.string().trim().min(1).max(30000),
    modelAlias: z.string().trim().min(1).max(100).nullable().optional(),
    reasoningEffort: reasoningEffortSchema.nullable().optional(),
    notBefore: z.iso.datetime(),
    intervalSeconds: z
      .number()
      .int()
      .min(60)
      .max(31536000)
      .nullable()
      .optional(),
  })
  .strict();
const taskRunControl = z
  .object({
    taskId: id,
    runNumber: z.number().int().positive(),
    controlRevision: z.number().int().positive(),
    action: z.enum(["stop", "pause", "resume"]),
  })
  .strict();
const taskRunPage = z
  .object({
    taskId: id,
    limit: z.number().int().min(1).max(50).optional(),
    beforeRun: z.number().int().positive().optional(),
  })
  .strict();
const taskRunLookup = z
  .object({ taskId: id, runNumber: z.number().int().positive() })
  .strict();
const taskOrderLookup = z.object({ projectId: id.optional() }).strict();
const taskReorder = z
  .object({
    commandId: id,
    projectId: id.optional(),
    taskId: id,
    beforeTaskId: id.nullable(),
    expectedOrderRevision: z.number().int().nonnegative(),
  })
  .strict();
const taskSelectionReorder = z
  .object({
    commandId: id,
    projectId: id.optional(),
    taskIds: z.array(id).min(1).max(500),
    expectedOrderRevision: z.number().int().nonnegative(),
    move: z
      .object({
        taskId: id,
        expectedRevision: z.number().int().positive(),
        execution: z.enum([
          "planned",
          "active",
          "waiting",
          "completed",
          "cancelled",
        ]),
      })
      .strict()
      .optional(),
  })
  .strict();
const contentPage = z
  .object({
    projectId: id.optional(),
    contentIds: z
      .array(id)
      .min(1)
      .max(50)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    appObjectIds: z
      .array(id)
      .min(1)
      .max(50)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    appId: z
      .string()
      .regex(/^[a-z][a-z0-9.-]{2,80}$/)
      .optional(),
    appIds: z
      .array(z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/))
      .min(1)
      .max(16)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    sourceAppId: z
      .string()
      .regex(/^[a-z][a-z0-9.-]{2,80}$/)
      .optional(),
    kind: z.string().min(1).max(80).optional(),
    kinds: z
      .array(z.string().min(1).max(80))
      .min(1)
      .max(16)
      .refine((kinds) => new Set(kinds).size === kinds.length)
      .optional(),
    availability: z.string().min(1).max(80).optional(),
    archived: z.enum(["exclude", "only", "all"]).optional(),
    includeDeleted: z.boolean().optional(),
    pinnedOnly: z.boolean().optional(),
    starredOnly: z.boolean().optional(),
    tag: z.string().min(1).max(64).optional(),
    tags: z.array(z.string().min(1).max(64)).min(1).max(5).optional(),
    query: z.string().max(200).optional(),
    sort: z.enum(["updated", "created", "title", "archived", "size"]).optional(),
    limit: pageSize.optional(),
    before: z
      .object({ key: z.string().min(1).max(180), contentId: id })
      .strict()
      .optional(),
  })
  .strict();
const contentCountFilter = contentPage.omit({
  sort: true,
  limit: true,
  before: true,
});
const contentDeliveryPage = z
  .object({
    inputIds: z
      .array(id)
      .min(1)
      .max(50)
      .refine((ids) => new Set(ids).size === ids.length),
    limit: pageSize.optional(),
    after: z
      .object({ committedAt: timestamp, commandId: id })
      .strict()
      .optional(),
  })
  .strict();
const contentByAppObject = z
  .object({
    appId: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/),
    appObjectId: id,
    instanceId: id.optional(),
  })
  .strict();
const contentMove = z
  .object({
    commandId: id,
    contentId: id,
    targetProjectId: id,
    expectedRevision: z.number().int().positive(),
  })
  .strict();
const contentMoveToNewProject = z
  .object({
    commandId: id,
    projectId: id,
    title: z.string(),
    contentId: id,
    expectedRevision: z.number().int().positive(),
  })
  .strict();
const contentArchive = z
  .object({
    commandId: id,
    contentId: id,
    expectedRevision: z.number().int().positive(),
    confirmProtected: z.boolean().optional(),
  })
  .strict();
const contentPin = z
  .object({
    commandId: id,
    contentId: id,
    expectedRevision: z.number().int().positive(),
    pinned: z.boolean(),
  })
  .strict();
const contentStar = z
  .object({
    commandId: id,
    contentId: id,
    expectedRevision: z.number().int().positive(),
    starred: z.boolean(),
  })
  .strict();
const contentTagsList = z
  .object({
    projectId: id.optional(),
    appId: z
      .string()
      .regex(/^[a-z][a-z0-9.-]{2,80}$/)
      .optional(),
    appIds: z
      .array(z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/))
      .min(1)
      .max(16)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    sourceAppId: z
      .string()
      .regex(/^[a-z][a-z0-9.-]{2,80}$/)
      .optional(),
    kind: z.string().min(1).max(80).optional(),
    kinds: z
      .array(z.string().min(1).max(80))
      .min(1)
      .max(16)
      .refine((kinds) => new Set(kinds).size === kinds.length)
      .optional(),
    availability: z.string().min(1).max(80).optional(),
    archived: z.enum(["exclude", "only", "all"]).optional(),
    pinnedOnly: z.boolean().optional(),
    starredOnly: z.boolean().optional(),
    query: z.string().max(64).optional(),
    limit: pageSize.optional(),
    after: z
      .object({ tagKey: z.string().min(1).max(64) })
      .strict()
      .optional(),
  })
  .strict();
const contentTagsUpdate = z
  .object({
    commandId: id,
    contentId: id,
    expectedRevision: z.number().int().positive(),
    tags: z.array(z.string().min(1).max(64)).max(20),
  })
  .strict();
const contentStorageCandidatesPage = z
  .object({
    projectId: id.optional(),
    minBytes: z.number().int().min(0).optional(),
    olderThanIso: timestamp.optional(),
    maxExcerptChars: z.number().int().min(0).max(240).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    before: z
      .object({ key: z.string().min(1).max(180), contentId: id })
      .strict()
      .optional(),
  })
  .strict();
const workLink = z
  .object({
    commandId: id,
    fromId: id,
    toId: id,
    kind: workRelationKindSchema,
    reason: z.string().max(WORK_RELATION_REASON_MAX).nullable().optional(),
    expectedProjectId: id.optional(),
  })
  .strict();
const workRelationUpdate = z
  .object({
    commandId: id,
    relationId: id,
    kind: workRelationKindSchema.optional(),
    reason: z.string().max(WORK_RELATION_REASON_MAX).nullable().optional(),
    expectedProjectId: id.optional(),
  })
  .strict()
  .refine(
    (input) => input.kind !== undefined || input.reason !== undefined,
    "请提供要修改的关联类型或原因。",
  );
const workUnlink = z
  .object({
    commandId: id,
    relationId: id,
    expectedProjectId: id.optional(),
  })
  .strict();
const workRelationsPage = z
  .object({
    objectId: id,
    limit: pageSize.optional(),
    after: id.optional(),
    expectedProjectId: id.optional(),
  })
  .strict();
const contentGraphQuery = z
  .object({
    projectId: id.optional(),
    kinds: z.array(workRelationKindSchema).max(7).optional(),
    includeIsolated: z.boolean().optional(),
    includeArchived: z.boolean().optional(),
    focusContentId: id.optional(),
    limit: z.number().int().min(1).max(300).optional(),
  })
  .strict();

function projectView(row: ProjectRow) {
  return {
    id: row.project_id,
    kind: row.kind,
    ownerPrincipalId: row.owner_principal_id,
    memberPrincipalIds: row.member_principal_ids,
    title: row.title,
    description: row.description,
    instructions: row.instructions,
    contextMode: row.context_mode,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at,
  };
}

function projectAppLinkView(row: ProjectAppLinkRow) {
  return {
    id: row.link_id,
    projectId: row.project_id,
    appId: row.app_id,
    instanceId: row.instance_id,
    resourceId: row.resource_id,
    resourceKind: row.resource_kind,
    title: row.title,
    summary: row.summary,
    revision: row.revision,
    createdByPrincipalId: row.created_by_principal_id,
    createdByActantId: row.created_by_actant_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function conversationView(row: ConversationRow) {
  return {
    id: row.conversation_id,
    projectId: row.project_id,
    kind: row.kind,
    title: row.title,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  };
}

function taskView(row: TaskListRow) {
  return {
    id: row.task_id,
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    assigneeId: row.assignee_id,
    assignment: row.assignment,
    execution: row.execution,
    delivery: row.delivery,
    dueDate: row.due_date,
    scheduledFor: row.scheduled_for,
    snoozeUntil: row.snooze_until,
    orderRank: row.order_rank,
    revision: row.revision,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
    createdByPrincipalId: row.created_by_principal_id,
    createdByActantId: row.created_by_actant_id,
    originConversationId: row.origin_conversation_id,
    originProjectId: row.origin_project_id,
    originThreadId: row.origin_thread_id,
    sourceBody: row.source_body,
    latestRun: row.latest_run,
    downstreamBlockingCount: row.downstream_blocking_count,
    responseCount: row.response_count,
    headVersion: taskVersionView(row.head_version),
  };
}

function taskVersionView(row: TaskVersionRow) {
  return {
    taskId: row.task_id,
    revision: row.revision,
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    assigneeId: row.assignee_id,
    modelId: row.model_id,
    reasoningEffort: reasoningEffortSchema
      .nullable()
      .parse(row.reasoning_effort),
    dueDate: row.due_date,
    scheduledFor: row.scheduled_for,
    snoozeUntil: row.snooze_until,
    assignment: row.assignment,
    execution: row.execution,
    delivery: row.delivery,
    runRequested: row.run_requested,
    notBefore: row.not_before,
    everySeconds: row.every_seconds,
    authorPrincipalId: row.author_principal_id,
    authorActantId: row.author_actant_id,
    createdAt: row.created_at,
    resultIds: row.result_ids,
    dependsOnIds: row.depends_on_ids,
    watchSourceIds: row.watch_source_ids,
  };
}

function taskResponseView(row: TaskResponseRow) {
  return {
    id: row.response_id,
    taskId: row.task_id,
    taskRevision: row.task_revision,
    kind: row.kind,
    body: row.body,
    authorPrincipalId: row.author_principal_id,
    authorActantId: row.author_actant_id,
    createdAt: row.created_at,
  };
}

function collaboratorView(row: CollaboratorRow): CollaboratorView {
  return {
    id: row.collaborator_id,
    tenantId: row.tenant_id,
    ownerPrincipalId: row.owner_principal_id,
    principalId: row.principal_id,
    actantId: row.actant_id,
    conversationId: row.conversation_id,
    name: row.name,
    kind: row.kind,
    role: row.role,
    status: row.status,
    scopes: row.scopes,
    projectAccess: row.project_access,
    projectIds: row.project_ids,
    unfiledTaskAccess: row.unfiled_task_access,
    unfiledDocAccess: row.unfiled_doc_access,
    contextSharing: row.context_sharing,
    outboundDriver: row.outbound_driver,
    outboundEnabled: row.outbound_enabled,
    outboundPermissionPolicy: row.outbound_permission_policy,
    outboundAllowBackground: row.outbound_allow_background,
    outboundWakeupOnComplete: row.outbound_wakeup_on_complete,
    outboundDefaultCwd: row.outbound_default_cwd,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revokedAt: row.revoked_at,
  };
}

function apiTokenView(row: ApiTokenRow): ApiTokenView {
  return {
    id: row.token_id,
    tenantId: row.tenant_id,
    ownerPrincipalId: row.owner_principal_id,
    collaboratorId: row.collaborator_id,
    collaboratorName: row.collaborator_name,
    collaboratorKind: row.collaborator_kind,
    name: row.name,
    tokenPrefix: row.token_prefix,
    scopes: row.scopes,
    status: row.status,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

function contentView(row: ContentRow) {
  return {
    id: row.content_id,
    appId: row.app_id,
    instanceId: row.instance_id,
    providerRevision: row.provider_revision,
    appObjectId: row.app_object_id,
    projectId: row.project_id,
    kind: row.kind,
    title: row.title,
    observedVersionRef: row.observed_version_ref,
    availability: row.availability,
    revision: row.revision,
    archivedAt: row.archived_at,
    pinnedAt: row.pinned_at,
    starredAt: row.starred_at,
    authorKind: row.author_kind,
    sourceTaskId: row.source_task_id,
    sourceAppId: row.source_app_id,
    previewExcerpt: row.preview_excerpt,
    byteLength: row.byte_length,
    tags: row.tags,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function contentDeliveryView(row: ContentDeliveryRow) {
  return {
    commandId: row.command_id,
    operation: row.operation,
    inputId: row.runtime_input_id,
    sourceProjectId: row.source_project_id,
    contentId: row.content_id,
    projectId: row.project_id,
    appId: row.app_id,
    appObjectId: row.app_object_id,
    kind: row.kind,
    title: row.title,
    availability: row.availability,
    versionRef: row.version_ref,
    committedAt: row.committed_at,
  };
}

/** Domain operations shared by Human and Agent Host routes. No workspace
 * snapshot, database credential or renderer-selected identity crosses here.
 */
export class PlatformWorkService {
  private retirementRuntime: RuntimeBridge | undefined;
  constructor(
    private readonly platform: PlatformStore,
    private readonly retirementInputCoverage:
      "single-host" | "cross-host-unverified",
    readonly readWatchSource?: TaskWatchSourceReader,
  ) {}

  bindRetirementRuntime(runtime?: RuntimeBridge) {
    this.retirementRuntime = runtime;
  }

  /** Explicit Human onboarding. Listing never mutates a tenant. */
  ensurePersonalSpaces(actor: PlatformActor) {
    return this.platform.ensurePersonalSpaces(actor);
  }

  async listProjects(actor: PlatformActor, raw: unknown = {}) {
    return (
      await this.platform.listProjects(actor, projectPage.parse(raw))
    ).map(projectView);
  }

  async getProject(actor: PlatformActor, raw: unknown) {
    const { projectId } = projectLookup.parse(raw);
    return projectView(await this.platform.getProject(actor, projectId));
  }

  async getProjectOverview(actor: PlatformActor, raw: unknown) {
    const { projectId } = projectLookup.parse(raw);
    const snapshot = await this.platform.getProjectOverview(actor, projectId);
    return {
      project: projectView(snapshot.project),
      understanding: snapshot.understanding,
      taskCounts: snapshot.taskCounts,
      focusTasks: snapshot.focusTasks.map(taskView),
      recentConversations: snapshot.recentConversations.map(conversationView),
      appLinks: snapshot.appLinks.map(projectAppLinkView),
      recentContent: snapshot.recentContent.map(contentView),
      contentTotal: snapshot.contentTotal,
      appLinkTotal: snapshot.appLinkTotal,
    };
  }

  async listProjectAppLinks(actor: PlatformActor, raw: unknown) {
    const parsed = projectAppLinksLookup.parse(raw);
    return (
      await this.platform.listProjectAppLinks(actor, parsed)
    ).map(projectAppLinkView);
  }

  async upsertProjectAppLink(actor: PlatformActor, raw: unknown) {
    const parsed = projectAppLinkUpsert.parse(raw);
    return projectAppLinkView(
      await this.platform.upsertProjectAppLink(actor, parsed),
    );
  }

  async removeProjectAppLink(actor: PlatformActor, raw: unknown) {
    return this.platform.removeProjectAppLink(
      actor,
      projectAppLinkRemove.parse(raw),
    );
  }

  getProjectUnderstanding(actor: PlatformActor, raw: unknown) {
    const { projectId, revision } = projectUnderstandingLookup.parse(raw);
    return this.platform.getProjectUnderstanding(actor, projectId, revision);
  }

  listAppViews(actor: PlatformActor) {
    return this.platform.listAppViews(actor);
  }

  launchAppView(actor: PlatformActor, raw: unknown) {
    return this.platform.launchAppView(actor, appViewLaunch.parse(raw));
  }

  saveAppView(actor: PlatformActor, raw: unknown) {
    return this.platform.changeAppView(actor, appViewSave.parse(raw));
  }

  closeAppView(actor: PlatformActor, raw: unknown) {
    return this.platform.changeAppView(actor, {
      ...appViewChange.parse(raw),
      close: true,
    });
  }

  async authorizeLocalFileProject(
    actor: PlatformActor,
    projectId: string,
    write = false,
  ) {
    const project = await this.platform.getProject(actor, projectId);
    if (project.deleted_at)
      throw new PlatformStorageError(
        "forbidden",
        "项目已删除，不能访问本机文件授权。",
      );
    if (write && project.archived_at)
      throw new PlatformStorageError(
        "forbidden",
        "项目已归档，不能新增默认目录授权。",
      );
  }

  async authorizeLocalDirectory(
    actor: PlatformActor,
    projectId: string,
    conversationId: string,
    write: boolean,
  ) {
    if (write)
      await this.platform.authorizeMessageRoute(actor, {
        projectId,
        conversationId,
        targetActantId: morphzAgentAccess.actantId,
      });
    else
      await this.platform.authorizeConversationRead(actor, {
        projectId,
        conversationId,
      });
  }

  projectAudiencesEqual(actor: PlatformActor, projectIds: string[]) {
    return this.platform.projectAudiencesEqual(actor, projectIds);
  }

  createProject(actor: PlatformActor, raw: unknown) {
    return this.platform.createProject(actor, projectCreate.parse(raw));
  }

  async renameProject(actor: PlatformActor, raw: unknown) {
    const parsed = projectRename.parse(raw);
    const id = await this.platform.renameProject(actor, parsed);
    await this.retirementRuntime
      ?.syncProjectSessionTitles(parsed.projectId)
      .catch(() => {});
    return id;
  }

  async updateProject(actor: PlatformActor, raw: unknown) {
    return projectView(
      await this.platform.updateProject(actor, projectUpdate.parse(raw)),
    );
  }

  async changeProjectState(actor: PlatformActor, raw: unknown) {
    const request = projectState.parse(raw);
    if (request.state === "active")
      return this.platform.changeProjectState(actor, request);
    // A Host-local delivery list cannot prove that another Host has no
    // admitted-but-unsent input for this project. Do not start a retirement
    // fence until a deployment can make that global claim.
    if (this.retirementInputCoverage === "cross-host-unverified")
      throw new PlatformStorageError(
        "conflict",
        "跨 Host 的在途消息尚无法核验，项目没有归档或删除。",
      );
    const retirement = { ...request, state: request.state };
    const runtime = this.retirementRuntime;
    if (!runtime)
      throw new PlatformStorageError(
        "conflict",
        "Runtime 暂不可用，项目没有归档或删除。",
      );
    const fence = await this.platform.beginProjectRetirement(actor, retirement);
    if (fence === "completed") return request.projectId;
    try {
      await runtime.assertProjectInputsSettled(request.projectId);
      // Do not archive a routine out from under its owner. The existing
      // project fence serializes new admissions; status still comes from Runtime.
      let cursor: {principalId:string;key:string}|undefined;
      for (;;) {
        const rules=await this.platform.projectRetirementRoutines(actor,request.projectId,request.commandId,cursor);
        for(const rule of rules){
          if(!rule.runtime)throw new PlatformStorageError("conflict","项目中有待确认的安排，请先打开「日常」核对。");
          const observed=await runtime.taskRunStatusReader().inspect(rule.runtime,{principalId:rule.principalId,actantId:rule.actantId});
          if(observed.thread.lifecycle==="open"||["queued","paused"].includes(observed.schedule.status))
            throw new PlatformStorageError("conflict","项目中还有日常安排，请先取消后续安排并等待运行结束。");
        }
        if(rules.length<16)break;
        cursor=rules.at(-1)!;
      }
      const MAX_RETIREMENT_BLOCKERS = 10;
      const blockers: ProjectRetirementBlocker[] = [];
      let hasMoreBlockers = false;
      let afterSequence = 0;
      scanRuns: for (;;) {
        const runs = await this.platform.projectRetirementRuns(
          actor,
          request.projectId,
          request.commandId,
          afterSequence,
        );
        for (const run of runs) {
          const status = await runtime
            .taskRunStatusReader()
            .inspect(run.runtime, run.access);
          const linkState = {
            requestIntervalSeconds: run.requestIntervalSeconds,
            sourceWatchOpen: run.sourceWatchOpen,
            bridgeStopRequested: run.bridgeStopRequested,
            bridgeControlPending: run.bridgeControlPending,
          };
          if (isProjectRetirementRunBlocking(status, linkState)) {
            if (blockers.length >= MAX_RETIREMENT_BLOCKERS) {
              hasMoreBlockers = true;
              break scanRuns;
            }
            blockers.push({
              kind: "task_run",
              taskId: run.taskId,
              taskTitle: run.taskTitle,
              runNumber: run.runNumber,
              scheduleId: run.runtime.scheduleId,
              scheduleStatus: status.schedule.status,
              threadLifecycle: status.thread.lifecycle,
              intervalSeconds:
                status.schedule.intervalSeconds ?? run.requestIntervalSeconds,
              notBefore: status.schedule.notBefore,
              reason: describeProjectRetirementBlocker(status, linkState),
            });
          }
        }
        if (runs.length < 50) break;
        afterSequence = runs.at(-1)!.sequence;
      }
      if (blockers.length > 0) {
        const details: ProjectRetirementConflictDetails = {
          kind: "project_retirement_blocked",
          blockers,
          hasMore: hasMoreBlockers,
        };
        throw new PlatformStorageError(
          "conflict",
          formatProjectRetirementBlockedMessage(blockers, hasMoreBlockers),
          "project_retirement_blocked",
          details,
        );
      }
      await runtime.assertProjectInputsSettled(request.projectId);
      return await this.platform.completeProjectRetirement(actor, retirement);
    } catch (error) {
      try {
        await this.platform.abortProjectRetirement(actor, retirement);
      } catch {
        throw new PlatformStorageError(
          "conflict",
          "项目核验未完成，准入栅栏仍在；请用同一次操作重试。",
        );
      }
      throw error;
    }
  }

  async listConversations(actor: PlatformActor, raw: unknown) {
    const { projectId, ...page } = conversationPage.parse(raw);
    return (await this.platform.listConversations(actor, projectId, page)).map(
      conversationView,
    );
  }

  async listAccessibleConversations(actor: PlatformActor, raw: unknown = {}) {
    return (
      await this.platform.listAccessibleConversations(
        actor,
        conversationNavigationPage.parse(raw),
      )
    ).map(conversationView);
  }

  conversationNavigation(actor: PlatformActor) {
    return this.platform.conversationNavigation(actor);
  }
  runtimeStatusAccessRevision(actor: PlatformActor) {
    return this.platform.runtimeStatusAccessRevision(actor);
  }
  changeSource() {
    return this.platform.changeSource();
  }
  runtimeStatusReadableProjects(actor: PlatformActor, candidates: readonly string[]) {
    return this.platform.runtimeStatusReadableProjects(actor, candidates);
  }

  startConversation(actor: PlatformActor, raw: unknown) {
    return this.platform.startConversation(actor, conversationStart.parse(raw));
  }

  async updateConversation(actor: PlatformActor, raw: unknown) {
    const parsed = conversationUpdate.parse(raw);
    const id = await this.platform.updateConversation(actor, parsed);
    if (parsed.title !== undefined || parsed.archived !== undefined) {
      await this.retirementRuntime
        ?.syncConversationSessionTitle(parsed.conversationId)
        .catch(() => {});
    }
    return id;
  }

  async listTasks(actor: PlatformActor, raw: unknown = {}) {
    const request = taskPage.parse(raw);
    const { projectId, ...page } = request;
    return (
      projectId
        ? await this.platform.listTasks(actor, projectId, page)
        : await this.platform.listAccessibleTasks(actor, page)
    ).map(taskView);
  }

  taskCounts(actor: PlatformActor) {
    return this.platform.taskCounts(actor);
  }

  async taskHead(actor: PlatformActor, raw: unknown) {
    const { taskId } = taskVersionLookup.pick({ taskId: true }).parse(raw);
    return taskView(await this.platform.taskHead(actor, taskId));
  }

  createTask(actor: PlatformActor, raw: unknown) {
    const parsed = taskCreate.parse(raw);
    return this.platform.createTask(actor, {
      ...parsed,
      ...(parsed.dueDate !== undefined
        ? { dueDate: normalizeDueDate(parsed.dueDate) }
        : {}),
      ...(parsed.notBefore !== undefined && parsed.notBefore !== null
        ? { notBefore: normalizeIsoTimestamp(parsed.notBefore) }
        : {}),
      ...(parsed.snoozeUntil !== undefined && parsed.snoozeUntil !== null
        ? { snoozeUntil: normalizeIsoTimestamp(parsed.snoozeUntil) }
        : {}),
    });
  }

  async taskVersion(actor: PlatformActor, raw: unknown) {
    const { taskId, revision } = taskVersionLookup.parse(raw);
    return taskVersionView(
      await this.platform.taskVersion(actor, taskId, revision),
    );
  }

  async listTaskVersions(actor: PlatformActor, raw: unknown) {
    const { taskId, ...options } = taskVersionPage.parse(raw);
    return (await this.platform.listTaskVersions(actor, taskId, options)).map(
      taskVersionView,
    );
  }

  reviseTask(
    actor: PlatformActor,
    raw: unknown,
    inspectRuntime?: Parameters<PlatformStore["reviseTask"]>[2],
  ) {
    const parsed = taskRevise.parse(raw);
    return this.platform.reviseTask(
      actor,
      {
        ...parsed,
        ...(parsed.dueDate !== undefined && parsed.dueDate !== null
          ? { dueDate: normalizeDueDate(parsed.dueDate) }
          : {}),
        ...(parsed.notBefore !== undefined && parsed.notBefore !== null
          ? { notBefore: normalizeIsoTimestamp(parsed.notBefore) }
          : {}),
        ...(parsed.snoozeUntil !== undefined && parsed.snoozeUntil !== null
          ? { snoozeUntil: normalizeIsoTimestamp(parsed.snoozeUntil) }
          : {}),
      },
      inspectRuntime,
    );
  }

  respondTask(
    actor: PlatformActor,
    raw: unknown,
    priorRuntime?: PriorRuntimeObservation,
  ) {
    return this.platform.respondTask(
      actor,
      taskRespond.parse(raw),
      priorRuntime,
      this.readWatchSource,
    );
  }

  commentTask(
    actor: PlatformActor,
    raw: unknown,
    priorRuntime?: PriorRuntimeObservation,
  ) {
    return this.platform.commentTask(
      actor,
      taskComment.parse(raw),
      priorRuntime,
      this.readWatchSource,
    );
  }

  deliverTask(actor: PlatformActor, raw: unknown) {
    return this.platform.deliverTask(actor, taskDeliver.parse(raw));
  }

  reviewTask(
    actor: PlatformActor,
    raw: unknown,
    priorRuntime?: PriorRuntimeObservation,
  ) {
    return this.platform.reviewTask(
      actor,
      taskReview.parse(raw),
      priorRuntime,
      this.readWatchSource,
    );
  }

  async listTaskResponses(actor: PlatformActor, raw: unknown) {
    const { taskId, ...page } = taskResponsePage.parse(raw);
    return (await this.platform.listTaskResponses(actor, taskId, page)).map(
      taskResponseView,
    );
  }

  completeTask(actor: PlatformActor, raw: unknown) {
    return this.platform.setTaskCompleted(actor, taskComplete.parse(raw));
  }

  requestTaskRun(
    actor: PlatformActor,
    raw: unknown,
    priorRuntime?: PriorRuntimeObservation,
  ) {
    return this.platform.requestTaskRun(
      actor,
      taskRunRequest.parse(raw),
      priorRuntime,
      this.readWatchSource,
    );
  }

  controlTaskRun(actor: PlatformActor, raw: unknown) {
    const request = taskRunControl.parse(raw);
    return this.platform.requestTaskRunControl(
      actor,
      request.taskId,
      request.runNumber,
      request.controlRevision,
      request.action,
    );
  }

  async taskRunWasWithdrawn(
    actor: PlatformActor,
    taskId: string,
    runNumber: number,
  ) {
    return (await this.platform.taskRunPrerequisites(actor, taskId, runNumber))
      .withdrawn;
  }

  listTaskRuns(actor: PlatformActor, raw: unknown) {
    const { taskId, ...page } = taskRunPage.parse(raw);
    return this.platform.listTaskRunLinks(actor, taskId, page);
  }

  taskRunRuntimeRef(actor: PlatformActor, raw: unknown) {
    const { taskId, runNumber } = taskRunLookup.parse(raw);
    return this.platform.taskRunRuntimeRef(actor, taskId, runNumber);
  }

  async taskOrder(actor: PlatformActor, raw: unknown = {}) {
    const { projectId } = taskOrderLookup.parse(raw);
    return {
      ...(projectId === undefined ? {} : { projectId }),
      revision: await this.platform.taskOrderRevision(actor, projectId),
    };
  }

  reorderTask(actor: PlatformActor, raw: unknown) {
    return this.platform.reorderTask(actor, taskReorder.parse(raw));
  }

  reorderTaskSelection(actor: PlatformActor, raw: unknown) {
    return this.platform.reorderTaskSelection(
      actor,
      taskSelectionReorder.parse(raw),
    );
  }

  async listContent(actor: PlatformActor, raw: unknown = {}) {
    return (await this.platform.listContent(actor, contentPage.parse(raw))).map(
      contentView,
    );
  }

  async creationInput(
    actor: PlatformActor,
    locator: {
      kind: "content" | "task" | "project" | "routine";
      id: string;
      commandId?: string;
    },
  ) {
    const { kind, id, commandId } = locator;
    if(kind==="routine")return this.platform.withRoutines(actor,"read",async repo=>(await repo.get(id)).inputId);
    if (kind === "task") await this.platform.taskHead(actor, id);
    else if (kind === "project") {
      const project = await this.platform.getProject(actor, id);
      if (project.deleted_at || project.kind !== "project") return null;
    } else {
      const content = await this.platform.content(actor, id);
      if (content.availability !== "available") return null;
    }
    return this.platform.objectCreationInput(actor, kind, id, commandId);
  }

  /** Called only for sources whose visibility has been proved by Runtime. */
  async objectReferences(
    actor: PlatformActor,
    inputIds: string[],
    after?: ReferenceCursor,
  ) {
    const pages: Record<string, ReferencePage> = Object.create(null);
    for (let start = 0; start < inputIds.length; start += 50) {
      const rows = await this.platform.objectReceipts(
        actor,
        inputIds.slice(start, start + 50),
        after,
      );
      const offsets = new Map<string, ReferenceCursor>();
      const counts = new Map<string, number>();
      for (const row of rows) {
        const inputId = row.runtime_input_id;
        const page = (pages[inputId] ??= { items: [], next: null });
        const count = counts.get(inputId) ?? 0;
        if (count === 16) {
          page.next = offsets.get(inputId)!;
          continue;
        }
        const base = {
          inputId,
          commandId: row.command_id,
          committedAt: row.committed_at,
        };
        counts.set(inputId, count + 1);
        offsets.set(inputId, {
          commandId: base.commandId,
          committedAt: base.committedAt,
        });
        if (row.title === null || row.result_ref === null) {
          page.items.push({ ...base, kind: "unavailable" });
          continue;
        }
        // Content has a dedicated versioned authority and delivery projection.
        if (row.operation === "record-content") continue;
        const head = {
          ...base,
          id: row.result_ref,
          title: row.title,
          revision: Number(row.revision),
        };
        if(row.operation==="create-routine"){
          page.items.push({...head,kind:"routine"});
        }else if (row.operation === "create-task") {
          page.items.push({
            ...head,
            kind: "task",
            assigneeId: row.assignee_id,
            execution: row.execution!,
            delivery: row.delivery!,
          });
        } else {
          page.items.push({
            ...head,
            kind: "project",
            archived: !!row.archived_at,
          });
        }
      }
    }
    return pages;
  }

  async contentDeliveries(actor: PlatformActor, raw: unknown) {
    return (
      await this.platform.contentDeliveries(
        actor,
        contentDeliveryPage.parse(raw),
      )
    ).map(contentDeliveryView);
  }

  /** Platform-owned title lookup; app-owned original text is searched
   * separately and only joined after checking current catalog authority.
   */
  async searchContentTitles(
    actor: PlatformActor,
    raw: unknown,
  ): Promise<SearchResult> {
    const request = searchSchema.parse(raw);
    const searchableApps = ["morphz.objects", "morphz.reader"];
    const requestedApps = request.appIds?.filter((appId) =>
      searchableApps.includes(appId),
    );
    const noApps = requestedApps?.length === 0;
    const result = await this.platform.searchContentTitles(actor, {
      ...request,
      // Even an excluded app filter still checks the requested project scope
      // and reads the authorized catalog head; no title or count escapes it.
      appIds: noApps ? searchableApps : (requestedApps ?? searchableApps),
      ...(request.kind
        ? { kind: request.kind }
        : {
            kinds: request.kinds ?? [
              "document",
              "image",
              "pdf",
              "publication",
              "website",
              "interactive",
            ],
          }),
      availability: "available",
      ...(request.archived ? { archived: request.archived } : {}),
    });
    const hits: SearchHit[] = (noApps ? [] : result.rows).map((row) => {
      const revision = Number(row.observed_version_ref);
      if (!Number.isSafeInteger(revision) || revision < 1)
        throw new PlatformStorageError(
          "invalid",
          "目录引用缺少可打开的原件版本。",
        );
      return {
        artifactId: row.content_id,
        projectId: row.project_id,
        projectTitle: row.project_title,
        title: row.title,
        kind: row.kind as SearchHit["kind"],
        revision,
        excerpt: "",
        matchedIn: "title",
        quote: "",
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        archivedAt: row.archived_at ?? null,
        source: null,
      };
    });
    return {
      hits,
      total: noApps ? 0 : result.total,
      hasMore: !noApps && request.offset + hits.length < result.total,
      workspaceRevision: result.catalogVersion,
    };
  }

  contentCounts(actor: PlatformActor, raw: unknown = {}) {
    return this.platform.contentCounts(actor, contentCountFilter.parse(raw));
  }

  async content(
    actor: PlatformActor,
    contentId: string,
    options: { includeDeleted?: boolean } = {},
  ) {
    return contentView(
      await this.platform.content(actor, contentId, options),
    );
  }

  async resolveContent(actor: PlatformActor, raw: unknown) {
    return contentView(
      await this.platform.contentByAppObject(
        actor,
        contentByAppObject.parse(raw),
      ),
    );
  }

  moveContent(actor: PlatformActor, raw: unknown) {
    return this.platform.moveContent(actor, contentMove.parse(raw));
  }

  createProjectForContent(actor: PlatformActor, raw: unknown) {
    return this.platform.createProjectForContent(
      actor,
      contentMoveToNewProject.parse(raw),
    );
  }

  archiveContent(actor: PlatformActor, raw: unknown) {
    return this.platform.archiveContent(actor, contentArchive.parse(raw));
  }

  unarchiveContent(actor: PlatformActor, raw: unknown) {
    return this.platform.unarchiveContent(actor, contentArchive.parse(raw));
  }

  pinContent(actor: PlatformActor, raw: unknown) {
    return this.platform.pinContent(actor, contentPin.parse(raw));
  }

  starContent(actor: PlatformActor, raw: unknown) {
    return this.platform.starContent(actor, contentStar.parse(raw));
  }

  listContentTags(actor: PlatformActor, raw: unknown = {}) {
    return this.platform.listContentTags(actor, contentTagsList.parse(raw));
  }

  updateContentTags(actor: PlatformActor, raw: unknown) {
    return this.platform.updateContentTags(actor, contentTagsUpdate.parse(raw));
  }

  purgeContent(actor: PlatformActor, raw: unknown) {
    return this.platform.purgeContent(actor, contentArchive.parse(raw));
  }

  async listArchivedStorageCandidates(actor: PlatformActor, raw: unknown = {}) {
    const result = await this.platform.listArchivedStorageCandidates(
      actor,
      contentStorageCandidatesPage.parse(raw),
    );
    return {
      items: result.items.map(contentView),
      totalBytes: result.totalBytes,
    };
  }

  linkWork(actor: PlatformActor, raw: unknown) {
    return this.platform.linkWork(actor, workLink.parse(raw));
  }

  updateWorkRelation(actor: PlatformActor, raw: unknown) {
    return this.platform.updateWorkRelation(
      actor,
      workRelationUpdate.parse(raw),
    );
  }

  unlinkWork(actor: PlatformActor, raw: unknown) {
    return this.platform.unlinkWork(actor, workUnlink.parse(raw));
  }

  listWorkRelations(actor: PlatformActor, raw: unknown) {
    const { objectId, ...page } = workRelationsPage.parse(raw);
    return this.platform.listWorkRelations(actor, objectId, page);
  }

  contentGraph(actor: PlatformActor, raw: unknown) {
    return this.platform.contentGraph(actor, contentGraphQuery.parse(raw ?? {}));
  }

  async listCollaborators(actor: PlatformActor, raw: unknown = {}) {
    const query = z
      .object({
        status: collaboratorStatusSchema.optional(),
        limit: pageSize.optional(),
        after: z
          .object({ createdAt: timestamp, collaboratorId: id })
          .strict()
          .optional(),
      })
      .strict()
      .parse(raw ?? {});
    return (await this.platform.listCollaborators(actor, query)).map(
      collaboratorView,
    );
  }

  async getCollaborator(actor: PlatformActor, collaboratorId: string) {
    return collaboratorView(
      await this.platform.getCollaborator(actor, id.parse(collaboratorId)),
    );
  }

  async createCollaborator(actor: PlatformActor, raw: unknown) {
    const result = await this.platform.createCollaborator(actor, raw);
    return {
      collaborator: collaboratorView(result.collaborator),
      token: apiTokenView(result.token),
      plaintext: result.plaintext,
    };
  }

  async updateCollaborator(
    actor: PlatformActor,
    collaboratorId: string,
    raw: unknown,
  ) {
    return collaboratorView(
      await this.platform.updateCollaborator(
        actor,
        id.parse(collaboratorId),
        raw,
      ),
    );
  }

  async revokeCollaborator(actor: PlatformActor, collaboratorId: string) {
    return collaboratorView(
      await this.platform.revokeCollaborator(actor, id.parse(collaboratorId)),
    );
  }

  async listApiTokens(actor: PlatformActor, raw: unknown = {}) {
    const query = z
      .object({
        collaboratorId: id.optional(),
        limit: pageSize.optional(),
        after: z
          .object({ createdAt: timestamp, tokenId: id })
          .strict()
          .optional(),
      })
      .strict()
      .parse(raw ?? {});
    return (await this.platform.listApiTokens(actor, query)).map(apiTokenView);
  }

  async createApiToken(actor: PlatformActor, raw: unknown) {
    const result = await this.platform.createApiToken(actor, raw);
    return {
      token: apiTokenView(result.token),
      plaintext: result.plaintext,
    };
  }

  async revokeApiToken(actor: PlatformActor, tokenId: string) {
    return apiTokenView(
      await this.platform.revokeApiToken(actor, id.parse(tokenId)),
    );
  }

  async listCollaboratorInvocations(actor: PlatformActor, raw: unknown = {}) {
    const query = z
      .object({
        collaboratorId: id.optional(),
        conversationId: id.optional(),
        status: collaboratorInvocationStatusSchema.optional(),
        limit: pageSize.optional(),
        after: z
          .object({ createdAt: timestamp, invocationId: id })
          .strict()
          .optional(),
      })
      .strict()
      .parse(raw ?? {});
    const rows = await this.platform.listCollaboratorInvocations(actor, query);
    if (rows.length === 0) return [];
    const byTenant = new Map<string, string[]>();
    for (const row of rows) {
      const ids = byTenant.get(row.tenant_id) ?? [];
      ids.push(row.invocation_id);
      byTenant.set(row.tenant_id, ids);
    }
    const watches = new Map<
      string,
      Awaited<
        ReturnType<PlatformStore["getCollaboratorInvocationWatchInternal"]>
      >
    >();
    if (typeof this.platform.getCollaboratorInvocationWatchesInternal === "function") {
      for (const [tid, ids] of byTenant) {
        const fetched =
          await this.platform.getCollaboratorInvocationWatchesInternal(tid, ids);
        for (const [invId, watch] of fetched) {
          watches.set(`${tid}:${invId}`, watch);
        }
      }
    }
    return rows.map((row) =>
      toInvocationView(row, watches.get(`${row.tenant_id}:${row.invocation_id}`)),
    );
  }

  async getCollaboratorInvocation(actor: PlatformActor, invocationId: string) {
    const row = await this.platform.getCollaboratorInvocation(
      actor,
      id.parse(invocationId),
    );
    const watch =
      typeof this.platform.getCollaboratorInvocationWatchInternal === "function"
        ? await this.platform.getCollaboratorInvocationWatchInternal(
            row.tenant_id,
            row.invocation_id,
          )
        : null;
    return toInvocationView(row, watch);
  }
}
