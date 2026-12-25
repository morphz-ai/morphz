import { z } from "zod";
import { referencePageSchema } from "../../../packages/core/src/object-reference.js";
import {
  collaboratorViewSchema,
  type CollaboratorView,
} from "../../../packages/core/src/collaborators.js";
import {
  WORK_RELATION_REASON_MAX,
  workRelationKindSchema,
  type WorkRelationKind,
} from "../../../packages/core/src/work-relations.js";
import { executionFilesSchema } from "../../../packages/core/src/execution-files.js";
import type { DocumentRevisionBody } from "../../../packages/core/src/document-edits.js";
import {
  applicationInstanceSchema,
  uiPackageHeaderSchema,
} from "../../../packages/core/src/applications.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ApplicationCaller,
  ApplicationMethod,
} from "../../../packages/core/src/application-api.js";
import { navigationRevisionsSchema } from "../../../packages/core/src/application-api.js";
import { applicationCall, RequestError } from "./application-transport.js";
import { createCognitiveAppClient } from "./cognitive-app-client.js";
import { parseCognitiveAppCatalog } from "../../../packages/core/src/cognitive-app-api.js";
import { storageScope } from "./local-preferences.js";
import { t, useLocale } from "./i18n/index.js";
import {
  morphzAgentAccess,
  browserReferenceSchema,
  inputApplicationSchema,
  inputAttachmentSchema,
  type InputDispatchMode,
} from "../../../packages/core/src/model.js";
import { continuationSchema } from "../../../packages/core/src/continuation.js";
import { cognitiveAppObjectLocatorSchema } from "../../../packages/core/src/cognitive-app-object-locator.js";
import { cognitiveAppApplicationTargetSchema } from "../../../packages/core/src/cognitive-app-application-target.js";
import { conversationRuntimeSchema } from "../../../packages/core/src/conversation.js";
import {
  conversationSearchPageSchema,
  type ConversationSearchRequest,
} from "../../../packages/core/src/conversation-search.js";
import {
  modelCatalogSchema,
  reasoningEffortSchema,
  type ModelCatalog,
  type ReasoningEffort,
} from "../../../packages/core/src/inference.js";
import {
  profileSnapshotSchema,
  type ProfileSnapshot,
} from "../../../packages/core/src/profile.js";
import {
  sessionPermissionsSnapshotSchema,
  type SessionPermissionsSnapshot,
} from "../../../packages/core/src/session-permissions.js";
import {
  sessionEvaluationSnapshotSchema,
  type SessionEvaluationSnapshot,
} from "../../../packages/core/src/session-evaluation.js";
import { readStartupScopeHint } from "./startup-preload-hint.js";
import type { LiveScriptDraft } from "../../../packages/script-studio/src/store.js";
import { scriptOutputSchema } from "../../../packages/core/src/script-delivery.js";
import {
  scriptBriefSchema,
  scriptProductionSchema,
  type ScriptProduction,
} from "../../../packages/core/src/script-studio.js";
import {
  textQuotesSchema,
  type TextQuote,
} from "../../../packages/core/src/text-quotes.js";
import { channelOriginSchema } from "../../../packages/core/src/channels.js";
import {
  directoryGrantSchema,
  localFileReferenceSchema,
} from "../../../packages/core/src/local-files.js";
import { readingInputSchema } from "../../../packages/core/src/reader.js";
import {
  interactiveRowsPageSchema,
  type InteractiveContent,
  type InteractiveRowsQuery,
  type InteractiveRowOperation,
} from "../../../packages/core/src/interactive.js";
import { understandingSourceSchema } from "../../../packages/core/src/understanding.js";
import {
  taskRunTraceSchema,
  type TaskRunTrace,
} from "../../../packages/core/src/task-run-trace.js";

const id = z.string().min(1);
const isoTime = z.string().datetime();
const pageSize = z.number().int().min(1).max(100);
const uiPackageSummarySchema = z.object({
  header: uiPackageHeaderSchema,
  installedAt: isoTime,
  cognitive: z
    .object({ definitionHash: z.string().regex(/^[a-f0-9]{64}$/) })
    .strict()
    .optional(),
});
export type UiPackageSummary = z.infer<typeof uiPackageSummarySchema>;

export const platformBootSchema = z.object({
  centerId: z.uuid(),
  csrfToken: z.string().min(1),
  principalId: id,
  actantId: id,
  displayName: z.string().trim().min(1).max(100),
  capabilities: z.object({
    runtime: z.boolean(),
    teamAuthentication: z.boolean(),
    directedInput: z.boolean(),
    commentDiscussions: z.boolean().default(false),
    browserEdge: z.boolean().optional(),
    localFiles: z.boolean(),
    browserBookmarks: z.boolean(),
    modelSettings: z.boolean(),
    keychain: z.boolean().optional(),
    sessionEvaluationSettings: z.boolean().optional(),
    webSearchSettings: z.literal(true).optional(),
    requestApprovalSettings: z.boolean().optional(),
    cloudWorkspaceProjection: z.literal(true).optional(),
  }),
});
export type PlatformBoot = z.infer<typeof platformBootSchema>;

export const platformProjectSchema = z.object({
  id,
  kind: z.enum(["project", "desk", "inbox", "dialogue"]),
  ownerPrincipalId: id.nullable(),
  memberPrincipalIds: z.array(id),
  title: z.string(),
  description: z.string().nullable().optional(),
  instructions: z.string().nullable().optional(),
  contextMode: z.enum(["shared", "isolated"]).optional(),
  revision: z.number().int().positive(),
  createdAt: isoTime,
  updatedAt: isoTime,
  archivedAt: isoTime.nullable(),
  deletedAt: isoTime.nullable(),
});
export type PlatformProject = z.infer<typeof platformProjectSchema>;
export const platformProjectAppLinkSchema = z.object({
  id,
  projectId: id,
  appId: z.string().min(1).max(100),
  instanceId: id,
  resourceId: z.string().min(1).max(200),
  resourceKind: z.string().min(1).max(80),
  title: z.string(),
  summary: z.string().nullable(),
  revision: z.number().int().positive(),
  createdByPrincipalId: id,
  createdByActantId: id,
  createdAt: isoTime,
  updatedAt: isoTime,
});
export type PlatformProjectAppLink = z.infer<
  typeof platformProjectAppLinkSchema
>;
export const platformProjectUnderstandingSchema = z.object({
  projectId: id,
  revision: z.number().int().positive(),
  frameId: id,
  frameRevision: z.number().int().positive(),
  mindVersion: z.number().int().positive(),
  body: z.string().min(1).max(30000),
  sources: z.array(
    understandingSourceSchema.extend({
      title: z.string().nullable(),
      appId: id.nullable(),
    }),
  ),
  publishedByPrincipalId: id,
  publishedByActantId: id,
  publishedAt: isoTime,
});
export type PlatformProjectUnderstanding = z.infer<
  typeof platformProjectUnderstandingSchema
>;

export const platformTaskVersionSchema = z.object({
  taskId: id,
  revision: z.number().int().positive(),
  projectId: id.nullable(),
  title: z.string(),
  description: z.string(),
  assigneeId: id.nullable(),
  modelId: z.string().nullable(),
  reasoningEffort: z.string().nullable(),
  dueDate: z.string().nullable(),
  scheduledFor: z.string().nullable().optional(),
  snoozeUntil: z.string().nullable().optional(),
  assignment: z.string(),
  execution: z.string(),
  delivery: z.string(),
  runRequested: z.number().int().nonnegative(),
  notBefore: z.string().nullable(),
  everySeconds: z.number().nullable(),
  authorPrincipalId: id,
  authorActantId: id,
  createdAt: isoTime,
  resultIds: z.array(id),
  dependsOnIds: z.array(id),
  watchSourceIds: z.array(id),
});
export type PlatformTaskVersion = z.infer<typeof platformTaskVersionSchema>;

export const platformTaskLatestRunSchema = z.object({
  runNumber: z.number().int().positive(),
  taskRevision: z.number().int().positive(),
  scheduleStatus: z.enum([
    "queued",
    "paused",
    "dispatched",
    "completed",
    "cancelled",
  ]),
  threadStatus: z.enum(["open", "completed", "failed", "cancelled"]).nullable(),
  intervalSeconds: z.number().int().positive().nullable(),
  paused: z.boolean(),
  stopRequested: z.boolean(),
  sourceStopped: z.boolean(),
  controlPending: z.enum(["pause", "resume", "cancel"]).nullable(),
  bridgeError: z.string(),
});

export const platformTaskSchema = z.object({
  id,
  projectId: id,
  title: z.string(),
  description: z.string(),
  assigneeId: id.nullable(),
  assignment: z.enum(["proposed", "accepted", "declined"]).optional(),
  execution: z.enum(["planned", "active", "waiting", "completed", "cancelled"]),
  delivery: z.enum(["none", "ready", "accepted"]).optional(),
  dueDate: z.string().nullable(),
  scheduledFor: z.string().nullable().optional(),
  snoozeUntil: z.string().nullable().optional(),
  orderRank: z.number().int(),
  revision: z.number().int().positive(),
  updatedAt: isoTime,
  createdAt: isoTime,
  createdByPrincipalId: id,
  createdByActantId: id,
  originConversationId: id.nullable().optional(),
  originProjectId: id.nullable().optional(),
  originThreadId: id.nullable().optional(),
  sourceBody: z.string().nullable().optional(),
  latestRun: platformTaskLatestRunSchema.nullable().optional(),
  downstreamBlockingCount: z.number().int().nonnegative().optional(),
  responseCount: z.number().int().nonnegative().optional(),
  headVersion: platformTaskVersionSchema,
});
export type PlatformTask = z.infer<typeof platformTaskSchema>;

const taskCountSchema = z.object({
  projectId: id,
  total: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  mineOpen: z.number().int().nonnegative(),
  actionableOpen: z.number().int().nonnegative().optional(),
  reviewReady: z.number().int().nonnegative().optional(),
  delegatedOpen: z.number().int().nonnegative().optional(),
  latestActivityAt: z.string().datetime(),
});
export type PlatformTaskCount = z.infer<typeof taskCountSchema>;

export const platformTaskResponseSchema = z.object({
  id,
  taskId: id,
  taskRevision: z.number().int().positive(),
  kind: z
    .enum([
      "result",
      "comment",
      "decline_redirect",
      "review_accept",
      "review_reject",
      "agent_update",
    ])
    .default("result"),
  body: z.string(),
  authorPrincipalId: id,
  authorActantId: id,
  createdAt: isoTime,
});
export type PlatformTaskResponse = z.infer<typeof platformTaskResponseSchema>;

export const platformContentSchema = z.object({
  id,
  appId: id,
  instanceId: id,
  providerRevision: z.number().int().positive(),
  appObjectId: id,
  projectId: id,
  kind: z.string(),
  title: z.string(),
  observedVersionRef: z.string().nullable(),
  availability: z.string(),
  revision: z.number().int().positive(),
  archivedAt: isoTime.nullable().optional(),
  pinnedAt: isoTime.nullable().optional(),
  starredAt: isoTime.nullable().optional(),
  authorKind: z.enum(["human", "agent", "imported"]).optional(),
  sourceTaskId: id.nullable().optional(),
  sourceAppId: z
    .string()
    .regex(/^[a-z][a-z0-9.-]{2,80}$/)
    .nullable()
    .optional(),
  previewExcerpt: z.string().nullable().optional(),
  byteLength: z.number().int().nonnegative().optional(),
  tags: z.array(z.string()).optional(),
  createdAt: isoTime,
  updatedAt: isoTime,
});
export type PlatformContent = z.infer<typeof platformContentSchema>;
export const platformContentTagSchema = z.object({
  tagKey: z.string(),
  label: z.string(),
  count: z.number().int().nonnegative(),
});
export type PlatformContentTag = z.infer<typeof platformContentTagSchema>;
export const platformContentTagPageSchema = z.object({
  items: z.array(platformContentTagSchema),
  nextCursor: z.object({ tagKey: z.string() }).nullable(),
});
export const platformContentDeliverySchema = z.object({
  commandId: id,
  operation: z.enum(["record-content", "refresh-content"]),
  inputId: id,
  sourceProjectId: id,
  contentId: id,
  projectId: id,
  appId: id,
  appObjectId: id,
  kind: z.string(),
  title: z.string(),
  availability: z.string().optional(),
  versionRef: z.string().min(1),
  committedAt: isoTime,
});
export type PlatformContentDelivery = z.infer<
  typeof platformContentDeliverySchema
>;

const scriptOverviewSchema = z.object({
  contentId: id,
  productionId: id,
  projectId: id,
  title: z.string(),
  metadataRevision: z.number().int().positive(),
  activityRevision: z.number().int().positive(),
  updatedAt: isoTime,
  brief: scriptBriefSchema,
  progress: z.object({
    episodes: z.number().int().nonnegative(),
    scenes: z.number().int().nonnegative(),
    pendingCandidates: z.number().int().nonnegative(),
  }),
});
export type ScriptOverview = z.infer<typeof scriptOverviewSchema>;
export const scriptLibraryEntrySchema = z.object({
  id,
  contentId: id,
  projectId: id,
  title: z.string(),
  updatedAt: isoTime,
  catalogRevision: z.number().int().positive(),
  activityRevision: z.number().int().positive(),
});
export type ScriptLibraryEntry = z.infer<typeof scriptLibraryEntrySchema>;

export const platformConversationSchema = z.object({
  id,
  projectId: id,
  kind: z.enum(["default", "named"]),
  title: z.string(),
  revision: z.number().int().positive(),
  createdAt: isoTime,
  updatedAt: isoTime,
  archivedAt: isoTime.nullable(),
});
export type PlatformConversation = z.infer<typeof platformConversationSchema>;

export const platformProjectOverviewSchema = z.object({
  project: platformProjectSchema,
  understanding: platformProjectUnderstandingSchema.nullable(),
  taskCounts: z.object({
    total: z.number().int().nonnegative(),
    open: z.number().int().nonnegative(),
    active: z.number().int().nonnegative(),
    waiting: z.number().int().nonnegative(),
    reviewReady: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
  }),
  focusTasks: z.array(platformTaskSchema),
  recentConversations: z.array(platformConversationSchema),
  appLinks: z.array(platformProjectAppLinkSchema),
  recentContent: z.array(platformContentSchema),
  contentTotal: z.number().int().nonnegative(),
  appLinkTotal: z.number().int().nonnegative(),
});
export type PlatformProjectOverview = z.infer<
  typeof platformProjectOverviewSchema
>;

export const platformHistorySchema = z.object({
  inputs: z.array(
    z.object({
      id,
      projectId: id,
      conversationId: id,
      author: z.object({ principalId: id, actantId: id }),
      targetActantId: id,
      body: z.string(),
      artifactId: id.optional(),
      artifactRevision: z.number().int().positive().optional(),
      selection: z.string().optional(),
      reading: readingInputSchema.optional(),
      continuation: continuationSchema.optional(),
      cognitiveObject: cognitiveAppObjectLocatorSchema.optional(),
      cognitiveApplication: cognitiveAppApplicationTargetSchema.optional(),
      application: inputApplicationSchema.optional(),
      browser: browserReferenceSchema.optional(),
      textQuotes: textQuotesSchema.optional(),
      attachments: z.array(inputAttachmentSchema).optional(),
      executionFiles: executionFilesSchema.optional(),
      localFile: localFileReferenceSchema.optional(),
      directories: z.array(directoryGrantSchema).max(8).optional(),
      model: z.string().trim().min(1).max(256).optional(),
      reasoningEffort: reasoningEffortSchema.optional(),
      channelOrigin: channelOriginSchema.optional(),
      createdAt: isoTime,
    }),
  ),
  runtime: conversationRuntimeSchema,
  scriptOutputs: z.array(scriptOutputSchema).default([]),
  contentDeliveries: z.array(platformContentDeliverySchema).optional(),
  objectReferences: z.record(z.string(), referencePageSchema).optional(),
  nextCursor: z.object({ createdAt: isoTime, id }).nullable(),
});
export type PlatformHistory = z.infer<typeof platformHistorySchema>;
export type HistoryCursor = NonNullable<PlatformHistory["nextCursor"]>;

export type Page<T, C> = { items: T[]; nextCursor: C | null };
export type ProjectCursor = { updatedAt: string; projectId: string };
export type TaskCursor = { orderRank: number; taskId: string };
type TaskResponseCursor = { createdAt: string; responseId: string };
export type ContentCursor = { key: string; contentId: string };
type ContentDeliveryCursor = { committedAt: string; commandId: string };
export type ContentSort =
  | "updated"
  | "created"
  | "title"
  | "archived"
  | "size";

/** Matches PlatformStore.listContent v18 keyset seek cursors exactly. */
export function contentCursorFor(
  entry: PlatformContent,
  options: {
    sort?: ContentSort;
    archived?: "exclude" | "only" | "all";
    pinnedOnly?: boolean;
    starredOnly?: boolean;
  } = {},
): ContentCursor {
  const sort = options.sort ?? "updated";
  const archived = options.archived ?? "exclude";
  const pinnedOnly = !!options.pinnedOnly;
  const starredOnly = !!options.starredOnly;
  let key: string;
  if (sort === "updated" && archived === "exclude" && !pinnedOnly && !starredOnly) {
    key = entry.pinnedAt
      ? `pinned:${entry.pinnedAt}|${entry.updatedAt}`
      : entry.updatedAt;
  } else if (sort === "size") {
    const timeKey =
      archived === "only"
        ? (entry.archivedAt ?? entry.updatedAt)
        : entry.updatedAt;
    key = `${entry.byteLength ?? 0}|${timeKey}`;
  } else if (sort === "archived") {
    key = entry.archivedAt ?? entry.updatedAt;
  } else if (sort === "updated" && starredOnly) {
    key = entry.starredAt
      ? `starred:${entry.starredAt}|${entry.updatedAt}`
      : `starred:${entry.updatedAt}|${entry.updatedAt}`;
  } else if (sort === "updated" && pinnedOnly) {
    key = entry.pinnedAt ?? entry.updatedAt;
  } else if (sort === "title") {
    key = entry.title;
  } else if (sort === "created") {
    key = entry.createdAt;
  } else {
    key = entry.updatedAt;
  }
  return { key, contentId: entry.id };
}
export const platformContentCountSchema = z.object({
  projectId: id,
  count: z.number().int().nonnegative(),
  latestActivityAt: z.string().datetime(),
});
export type PlatformContentCount = z.infer<typeof platformContentCountSchema>;
export const platformWorkRelationSchema = z.object({
  id,
  fromId: id,
  toId: id,
  type: workRelationKindSchema,
  reason: z.string().nullable().optional(),
});
export type PlatformWorkRelation = z.infer<typeof platformWorkRelationSchema>;
export const platformContentGraphNodeSchema = z.object({
  id,
  projectId: id,
  kind: z.string().min(1).max(80),
  appId: z.string().min(1).max(200),
  sourceAppId: z.string().min(1).max(200).optional(),
  title: z.string(),
  previewExcerpt: z.string().optional(),
  revision: z.number().int().positive(),
  updatedAt: z.string(),
  archived: z.boolean(),
  starred: z.boolean(),
  pinned: z.boolean(),
  inScope: z.boolean(),
  degree: z.number().int().nonnegative(),
});
export type PlatformContentGraphNode = z.infer<
  typeof platformContentGraphNodeSchema
>;
export const platformContentGraphEdgeSchema = z.object({
  id,
  fromId: id,
  toId: id,
  type: workRelationKindSchema,
  reason: z.string().nullable().optional(),
  createdByActantId: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PlatformContentGraphEdge = z.infer<
  typeof platformContentGraphEdgeSchema
>;
export const platformContentGraphSchema = z.object({
  nodes: z.array(platformContentGraphNodeSchema),
  edges: z.array(platformContentGraphEdgeSchema),
  stats: z.object({
    displayedNodes: z.number().int().nonnegative(),
    displayedEdges: z.number().int().nonnegative(),
    displayedPairs: z.number().int().nonnegative(),
    truncated: z.boolean(),
    scopeProjectId: id.nullable(),
  }),
});
export type PlatformContentGraph = z.infer<typeof platformContentGraphSchema>;
export type ConversationCursor = { updatedAt: string; conversationId: string };

/** Drain a bounded directory query without silently hiding a later page.
 * The view may still choose a smaller per-page window; this helper is for
 * navigation data that must be complete before it is presented as complete.
 */
async function collectPages<T, C>(
  read: (after?: C) => Promise<Page<T, C>>,
  identity: (item: T) => string,
  maximum: number,
): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let after: C | undefined;
  for (;;) {
    const page = await read(after);
    for (const item of page.items) {
      const key = identity(item);
      if (seen.has(key)) throw new Error(t("common_b.platform.duplicatePageItem"));
      seen.add(key);
      items.push(item);
    }
    if (!page.nextCursor) return items;
    if (!page.items.length || items.length > maximum)
      throw new Error(t("common_b.platform.directoryLimitExceeded"));
    after = page.nextCursor;
  }
}

function page<T, C>(
  items: T[],
  limit: number,
  cursor: (last: T) => C,
): Page<T, C> {
  return {
    items,
    nextCursor:
      items.length === limit ? cursor(items[items.length - 1]!) : null,
  };
}

const personalSpacesSchema = z.object({
  deskId: id,
  inboxId: id,
  dialogueId: id,
});
const taskOrderSchema = z.object({
  projectId: id.optional(),
  revision: z.number().int().nonnegative(),
});
const navigationRuntimeSchema = z.object({
  runtime: conversationRuntimeSchema,
  activityPage: z
    .object({
      hasMore: z.boolean(),
      nextCursor: z.string().min(1).max(128).nullable(),
      retry: z.boolean().optional(),
    })
    .optional(),
  activityByProject: z.record(id, isoTime),
  catalogVersion: z.number().int().nonnegative(),
  revisions: navigationRevisionsSchema,
  historyVersion: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
const startupNotificationSnapshotSchema = z.object({
  mode: z.enum(["all", "off"]),
  revision: z.number().int().nonnegative(),
  unread: z.number(),
  items: z.array(
    z.object({
      id: z.string(),
      artifactId: z.string(),
      title: z.string(),
      reason: z.string(),
      read: z.boolean(),
    }),
  ),
});
export type StartupNotificationSnapshot = z.infer<
  typeof startupNotificationSnapshotSchema
>;

const platformStartupSchema = z.object({
  personal: personalSpacesSchema,
  appViews: z.array(applicationInstanceSchema).max(100),
  navigation: navigationRuntimeSchema,
  projects: z.array(platformProjectSchema).max(100),
  conversations: z.array(platformConversationSchema).max(100),
  tasks: z.array(platformTaskSchema).max(100).optional(),
  taskCounts: z.array(taskCountSchema),
  headContents: z.array(platformContentSchema).max(50),
  contentCounts: z.array(platformContentCountSchema),
  taskOrder: taskOrderSchema,
  uiPackages: z.array(uiPackageSummarySchema).max(100),
  collaborators: z.array(collaboratorViewSchema).max(100).optional(),
  cognitiveApps: z.unknown().optional(),
  historyScope: z.object({ projectId: id, conversationId: id }).optional(),
  history: z.unknown().optional(),
  historyVersion: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  verified: z.boolean().optional(),
  models: z.unknown().optional(),
  profile: z.unknown().optional(),
  notifications: z.unknown().optional(),
  sessionPermissions: z.unknown().optional(),
  sessionEvaluation: z.unknown().optional(),
});
type PlatformStartupPrefill = {
  personal?: z.infer<typeof personalSpacesSchema>;
  appViews?: z.infer<typeof applicationInstanceSchema>[];
  navigation?: z.infer<typeof navigationRuntimeSchema>;
  projects?: PlatformProject[];
  conversations?: PlatformConversation[];
  tasks?: PlatformTask[];
  taskCounts?: PlatformTaskCount[];
  headContents?: PlatformContent[];
  contentCounts?: PlatformContentCount[];
  taskOrder?: z.infer<typeof taskOrderSchema>;
  uiPackages?: UiPackageSummary[];
  collaborators?: CollaboratorView[];
  cognitiveApps?: unknown;
  historyScope?: { projectId: string; conversationId: string };
  history?: PlatformHistory;
  historyVersion?: string;
  verified?: boolean;
  models?: ModelCatalog;
  profile?: ProfileSnapshot;
  notifications?: StartupNotificationSnapshot;
  sessionPermissions?: SessionPermissionsSnapshot;
  sessionEvaluation?: SessionEvaluationSnapshot;
};

const READ_ONLY_PLATFORM_METHODS = new Set<string>([
  "platform.bootstrap",
  "platform.whoami",
  "collaborators.list",
  "api-tokens.list",
  "profile.read",
  "web-search-settings.read",
  "profile.avatar.read",
  "session-files.read",
  "runtime.snapshot",
  "runtime.navigation",
  "bookmarks.list",
  "apps.list",
  "app-views.list",
  "projects.list",
  "projects.get",
  "projects.overview",
  "projects.understanding",
  "projects.app-links.list",
  "conversations.list",
  "conversations.navigation",
  "conversations.history",
  "conversations.search",
  "discussions.list",
  "discussions.read",
  "discussions.history",
  "tasks.list",
  "tasks.counts",
  "tasks.get",
  "tasks.version",
  "tasks.versions",
  "tasks.responses",
  "tasks.run-trace",
  "tasks.order",
  "content.list",
  "references.more",
  "references.source",
  "content.deliveries",
  "content.counts",
  "content.storage-candidates",
  "content.get",
  "content.graph",
  "work.relations",
  "objects.read",
  "objects.annotations",
  "documents.read",
  "objects.versions",
  "scripts.read",
  "scripts.editor.head",
  "scripts.editor.page",
  "scripts.editor.detail",
  "scripts.snapshot",
  "scripts.items",
  "scripts.item",
  "search",
  "models",
  "composer-preferences.read",
  "session-permissions.read",
  "session-evaluation.read",
  "session-context-budget.read",
  "connection.check",
  "model-settings.read",
  "keychain.read",
  "keychain.scope-options",
  "keychain.inspect",
  "reader.read",
  "reader.book",
  "reader.contents",
  "reader.state",
  "reader.marks",
  "execution.snapshot",
  "user-input.read",
  "terminal.catalog",
  "terminal.read",
  "objective.read",
  "task.snapshot",
  "task.run-history",
  "task.run-status",
  "speech.status",
  "notifications.read",
  "channels.catalog",
  "channels.list",
  "channels.get",
  "channels.login.get",
  "channels.deliveries.list",
  "monitor.read",
  "cognition.read",
  "cognition.frame",
  "cognition.search",
  "cognitive-apps.list",
  "cognitive-apps.describe",
  "cognitive-apps.connection-state",
  "cognitive-apps.read-object",
  "cognitive-apps.command-status",
  "cognitive-app-views.locate",
  "cognitive-app-views.read",
  "cognitive-app-views.read-ui",
]);

/** A Client reads each owner through a bounded domain request. No central
 * Workspace JSON or renderer-owned database credential is involved.
 */
export class PlatformClient {
  private verifiedStartupNavigation: {
    navigation: z.infer<typeof navigationRuntimeSchema>;
    scope?: { projectId: string; conversationId: string };
    at: number;
  } | null = null;
  readonly cognitiveApps = createCognitiveAppClient((method, params, signal) => {
    if (
      method === "cognitive-apps.list" &&
      this.startupPrefill?.cognitiveApps !== undefined &&
      params &&
      typeof params === "object" &&
      !("appId" in params && params.appId !== undefined) &&
      !("versionsAfter" in params && params.versionsAfter !== undefined) &&
      !("connectionsAfter" in params && params.connectionsAfter !== undefined) &&
      (params as { limit?: number }).limit === 100
    ) {
      const prefilled = this.startupPrefill.cognitiveApps;
      this.startupPrefill.cognitiveApps = undefined;
      return Promise.resolve(prefilled);
    }
    return this.call(method, params, signal);
  });

  private constructor(
    private readonly caller: ApplicationCaller,
    readonly boot: PlatformBoot,
    private startupPrefill?: PlatformStartupPrefill,
  ) {}

  static async connect(
    caller: ApplicationCaller,
    signal?: AbortSignal,
    options?: { includeStartup?: boolean },
  ) {
    const scopeHint =
      options?.includeStartup && typeof window !== "undefined"
        ? readStartupScopeHint()
        : null;
    const bootstrapParams = options?.includeStartup
      ? scopeHint
        ? { includeStartup: true, ...scopeHint }
        : { includeStartup: true }
      : undefined;
    const raw = await caller
      .call("platform.bootstrap", bootstrapParams, { signal })
      .catch((error: unknown) => {
        if (error instanceof RequestError) throw error;
        throw new Error(
          `platform.bootstrap: ${error instanceof Error ? error.message : t("common_b.requestFailed")}`,
          { cause: error },
        );
      });
    const boot = platformBootSchema.parse(raw);
    let startupPrefill: PlatformStartupPrefill | undefined;
    if (
      options?.includeStartup &&
      raw &&
      typeof raw === "object" &&
      "startup" in raw &&
      raw.startup !== undefined
    ) {
      const parsed = platformStartupSchema.safeParse(raw.startup);
      if (parsed.success) {
        const data = parsed.data;
        let cognitiveValid = true;
        if (data.cognitiveApps !== undefined) {
          try {
            parseCognitiveAppCatalog(data.cognitiveApps);
          } catch {
            cognitiveValid = false;
          }
        }
        if (cognitiveValid) {
          const parsedHistory =
            data.history !== undefined
              ? platformHistorySchema.safeParse(data.history)
              : undefined;
          const parsedModels =
            data.models !== undefined
              ? modelCatalogSchema.safeParse(data.models)
              : undefined;
          const parsedProfile =
            data.profile !== undefined
              ? profileSnapshotSchema.safeParse(data.profile)
              : undefined;
          const parsedNotifications =
            data.notifications !== undefined
              ? startupNotificationSnapshotSchema.safeParse(data.notifications)
              : undefined;
          const parsedPermissions =
            data.sessionPermissions !== undefined
              ? sessionPermissionsSnapshotSchema.safeParse(
                  data.sessionPermissions,
                )
              : undefined;
          const parsedEvaluation =
            data.sessionEvaluation !== undefined
              ? sessionEvaluationSnapshotSchema.safeParse(data.sessionEvaluation)
              : undefined;
          const history = parsedHistory?.success ? parsedHistory.data : undefined;
          startupPrefill = {
            personal: data.personal,
            appViews: data.appViews,
            navigation: data.navigation,
            projects: data.projects,
            conversations: data.conversations,
            ...(data.tasks !== undefined ? { tasks: data.tasks } : {}),
            taskCounts: data.taskCounts,
            headContents: data.headContents,
            contentCounts: data.contentCounts,
            taskOrder: data.taskOrder,
            uiPackages: data.uiPackages,
            ...(data.collaborators !== undefined
              ? { collaborators: data.collaborators }
              : {}),
            ...(data.cognitiveApps !== undefined
              ? { cognitiveApps: data.cognitiveApps }
              : {}),
            ...(data.historyScope ? { historyScope: data.historyScope } : {}),
            ...(history ? { history } : {}),
            ...(history && data.historyVersion
              ? { historyVersion: data.historyVersion }
              : {}),
            ...(history && data.historyScope && data.verified === true
              ? { verified: true }
              : {}),
            ...(parsedModels?.success ? { models: parsedModels.data } : {}),
            ...(parsedProfile?.success ? { profile: parsedProfile.data } : {}),
            ...(parsedNotifications?.success
              ? { notifications: parsedNotifications.data }
              : {}),
            ...(parsedPermissions?.success
              ? { sessionPermissions: parsedPermissions.data }
              : {}),
            ...(parsedEvaluation?.success
              ? { sessionEvaluation: parsedEvaluation.data }
              : {}),
          };
        }
      }
    }
    return new PlatformClient(caller, boot, startupPrefill);
  }

  consumePrefilledTasks(): PlatformTask[] | null {
    const prefilled = this.startupPrefill?.tasks;
    if (!prefilled) return null;
    this.startupPrefill!.tasks = undefined;
    return prefilled;
  }

  consumePrefilledHistory(scope: {
    projectId: string;
    conversationId: string;
  }): { history: PlatformHistory; historyVersion?: string } | null {
    const prefilled = this.startupPrefill?.history;
    const prefilledScope = this.startupPrefill?.historyScope;
    if (
      !prefilled ||
      !prefilledScope ||
      prefilledScope.projectId !== scope.projectId ||
      prefilledScope.conversationId !== scope.conversationId
    ) {
      return null;
    }
    const historyVersion = this.startupPrefill!.historyVersion;
    this.startupPrefill!.history = undefined;
    this.startupPrefill!.historyVersion = undefined;
    return { history: prefilled, historyVersion };
  }

  consumeStartupCaches(): {
    models?: ModelCatalog;
    profile?: ProfileSnapshot;
    notifications?: StartupNotificationSnapshot;
    sessionPermissions?: SessionPermissionsSnapshot;
    sessionEvaluation?: SessionEvaluationSnapshot;
    historyScope?: { projectId: string; conversationId: string };
  } | null {
    const prefill = this.startupPrefill;
    if (!prefill) return null;
    const result = {
      models: prefill.models,
      profile: prefill.profile,
      notifications: prefill.notifications,
      sessionPermissions: prefill.sessionPermissions,
      sessionEvaluation: prefill.sessionEvaluation,
      historyScope: prefill.historyScope,
    };
    prefill.models = undefined;
    prefill.profile = undefined;
    prefill.notifications = undefined;
    prefill.sessionPermissions = undefined;
    prefill.sessionEvaluation = undefined;
    if (
      !result.models &&
      !result.profile &&
      !result.notifications &&
      !result.sessionPermissions &&
      !result.sessionEvaluation
    ) {
      return null;
    }
    return result;
  }

  private call(
    method: ApplicationMethod,
    params?: unknown,
    signal?: AbortSignal,
  ) {
    if (!READ_ONLY_PLATFORM_METHODS.has(method)) {
      this.verifiedStartupNavigation = null;
    }
    return this.caller
      .call(method, params, {
        identityGeneration: this.boot.csrfToken,
        signal,
      })
      .catch((error: unknown) => {
        if (error instanceof RequestError) throw error;
        throw new Error(
          `${method}: ${error instanceof Error ? error.message : t("common_b.requestFailed")}`,
          { cause: error },
        );
      });
  }

  async ensurePersonalSpaces(signal?: AbortSignal) {
    const prefilled = this.startupPrefill?.personal;
    if (prefilled) {
      this.startupPrefill!.personal = undefined;
      return prefilled;
    }
    return personalSpacesSchema.parse(
      await this.call("spaces.ensure", undefined, signal),
    );
  }

  async uiPackages(signal?: AbortSignal): Promise<UiPackageSummary[]> {
    const prefilled = this.startupPrefill?.uiPackages;
    if (prefilled) {
      this.startupPrefill!.uiPackages = undefined;
      return prefilled;
    }
    return z
      .array(uiPackageSummarySchema)
      .max(100)
      .parse(await this.call("apps.list", undefined, signal));
  }

  async installUiPackage(commandId: string, manifest: unknown) {
    return id.parse(await this.call("apps.install", { commandId, manifest }));
  }

  async uninstallUiPackage(commandId: string, appId: string, version: string) {
    return id.parse(
      await this.call("apps.uninstall", { commandId, appId, version }),
    );
  }

  async appViews(signal?: AbortSignal) {
    const prefilled = this.startupPrefill?.appViews;
    if (prefilled) {
      this.startupPrefill!.appViews = undefined;
      return prefilled;
    }
    return z
      .array(applicationInstanceSchema)
      .max(100)
      .parse(await this.call("app-views.list", undefined, signal));
  }

  async launchAppView(request: {
    commandId: string;
    projectId: string;
    appId: string;
    packageVersion: string;
    state: Record<string, unknown>;
  }) {
    return applicationInstanceSchema.parse(
      await this.call("app-views.launch", request),
    );
  }

  async saveAppView(request: {
    commandId: string;
    viewId: string;
    expectedRevision: number;
    state: Record<string, unknown>;
  }) {
    return applicationInstanceSchema.parse(
      await this.call("app-views.save", request),
    );
  }

  async closeAppView(request: {
    commandId: string;
    viewId: string;
    expectedRevision: number;
  }) {
    return applicationInstanceSchema.parse(
      await this.call("app-views.close", request),
    );
  }

  async runtimeSnapshot(signal?: AbortSignal) {
    return conversationRuntimeSchema.parse(
      await this.call("runtime.snapshot", undefined, signal),
    );
  }

  async navigationRuntime(
    signal?: AbortSignal,
    scope?: { projectId: string; conversationId: string } | null,
    options?: {
      refreshActivity?: boolean;
      activityCursor?: string;
      loadMoreApprovals?: boolean;
    },
  ) {
    const scopeMatchesStartup =
      !scope ||
      (this.startupPrefill?.historyScope &&
        this.startupPrefill.historyScope.projectId === scope.projectId &&
        this.startupPrefill.historyScope.conversationId ===
          scope.conversationId);
    if (
      scopeMatchesStartup &&
      !options?.refreshActivity &&
      !options?.loadMoreApprovals &&
      this.startupPrefill?.navigation
    ) {
      const prefilled = this.startupPrefill.navigation;
      this.startupPrefill.navigation = undefined;
      if (this.startupPrefill.verified === true) {
        this.verifiedStartupNavigation = {
          navigation: prefilled,
          ...(scope ? { scope } : {}),
          at: Date.now(),
        };
      }
      return prefilled;
    }
    const verified = this.verifiedStartupNavigation;
    if (
      verified &&
      !options?.refreshActivity &&
      !options?.loadMoreApprovals &&
      Date.now() - verified.at < 10_000 &&
      ((!scope && !verified.scope) ||
        (scope &&
          verified.scope &&
          verified.scope.projectId === scope.projectId &&
          verified.scope.conversationId === scope.conversationId))
    ) {
      this.verifiedStartupNavigation = null;
      return verified.navigation;
    }
    return navigationRuntimeSchema.parse(
      await this.call(
        "runtime.navigation",
        options?.refreshActivity || options?.loadMoreApprovals
          ? { ...scope, ...options }
          : (scope ?? undefined),
        signal,
      ),
    );
  }

  async projects(
    options: {
      status?: "active" | "archived" | "deleted" | "all";
      limit?: number;
      after?: ProjectCursor;
    } = {},
    signal?: AbortSignal,
  ): Promise<Page<PlatformProject, ProjectCursor>> {
    const limit = pageSize.parse(options.limit ?? 50);
    if (
      options.status === "all" &&
      limit === 100 &&
      !options.after &&
      this.startupPrefill?.projects
    ) {
      const prefilled = this.startupPrefill.projects;
      this.startupPrefill.projects = undefined;
      return page(prefilled, limit, ({ updatedAt, id: projectId }) => ({
        updatedAt,
        projectId,
      }));
    }
    const items = z
      .array(platformProjectSchema)
      .max(limit)
      .parse(await this.call("projects.list", { ...options, limit }, signal));
    return page(items, limit, ({ updatedAt, id: projectId }) => ({
      updatedAt,
      projectId,
    }));
  }

  /** The existing navigation presents every authorized project in one tree.
   * Read real Platform pages instead of reviving the Workspace JSON row.
   */
  allProjects(signal?: AbortSignal) {
    return collectPages<PlatformProject, ProjectCursor>(
      (after) => this.projects({ status: "all", limit: 100, after }, signal),
      (project) => project.id,
      10_000,
    );
  }

  async project(projectId: string, signal?: AbortSignal) {
    return platformProjectSchema.parse(
      await this.call("projects.get", { projectId }, signal),
    );
  }

  async projectOverview(
    projectId: string,
    signal?: AbortSignal,
  ): Promise<PlatformProjectOverview> {
    return platformProjectOverviewSchema.parse(
      await this.call("projects.overview", { projectId }, signal),
    );
  }

  async projectAppLinks(
    projectId: string,
    options: {
      appId?: string;
      limit?: number;
      after?: { updatedAt: string; linkId: string };
    } = {},
    signal?: AbortSignal,
  ): Promise<PlatformProjectAppLink[]> {
    return z
      .array(platformProjectAppLinkSchema)
      .parse(
        await this.call(
          "projects.app-links.list",
          { projectId, ...options },
          signal,
        ),
      );
  }

  async upsertProjectAppLink(request: {
    commandId: string;
    linkId: string;
    projectId: string;
    appId: string;
    instanceId?: string;
    resourceId: string;
    resourceKind: string;
    title: string;
    summary?: string | null;
  }): Promise<PlatformProjectAppLink> {
    return platformProjectAppLinkSchema.parse(
      await this.call("projects.app-links.upsert", request),
    );
  }

  async removeProjectAppLink(request: {
    commandId: string;
    linkId?: string;
    projectId?: string;
    appId?: string;
    instanceId?: string;
    resourceId?: string;
  }): Promise<{ linkId: string; projectId: string; deletedAt: string }> {
    return z
      .object({
        linkId: id,
        projectId: id,
        deletedAt: isoTime,
      })
      .parse(await this.call("projects.app-links.remove", request));
  }

  async projectUnderstanding(
    projectId: string,
    revision?: number,
    signal?: AbortSignal,
  ): Promise<PlatformProjectUnderstanding | null> {
    return platformProjectUnderstandingSchema
      .nullable()
      .parse(
        await this.call(
          "projects.understanding",
          { projectId, revision },
          signal,
        ),
      );
  }

  async createProject(
    title: string,
    commandId: string,
    projectId: string,
    options: {
      description?: string | null;
      instructions?: string | null;
      contextMode?: "shared" | "isolated";
    } = {},
  ) {
    return id.parse(
      await this.call("projects.create", {
        title,
        commandId,
        projectId,
        ...(options.description !== undefined
          ? { description: options.description }
          : {}),
        ...(options.instructions !== undefined
          ? { instructions: options.instructions }
          : {}),
        ...(options.contextMode !== undefined
          ? { contextMode: options.contextMode }
          : {}),
      }),
    );
  }

  async updateProject(request: {
    projectId: string;
    expectedRevision: number;
    description?: string | null;
    instructions?: string | null;
    commandId: string;
  }) {
    return platformProjectSchema.parse(
      await this.call("projects.update", request),
    );
  }

  async renameProject(
    projectId: string,
    title: string,
    expectedRevision: number,
    commandId: string,
  ) {
    return this.call("projects.rename", {
      projectId,
      title,
      expectedRevision,
      commandId,
    });
  }

  async listActiveCollaborators(signal?: AbortSignal): Promise<CollaboratorView[]> {
    if (this.startupPrefill?.collaborators) {
      const prefilled = this.startupPrefill.collaborators;
      this.startupPrefill.collaborators = undefined;
      return prefilled;
    }
    return z
      .array(collaboratorViewSchema)
      .parse(
        await this.call(
          "collaborators.list",
          { status: "active", limit: 100 },
          signal,
        ),
      );
  }

  async changeProjectState(
    projectId: string,
    state: "active" | "archived" | "deleted",
    expectedRevision: number,
    commandId: string,
  ) {
    return this.call("projects.state", {
      projectId,
      state,
      expectedRevision,
      commandId,
    });
  }

  async conversations(
    projectId: string,
    options: {
      archived?: boolean;
      limit?: number;
      after?: ConversationCursor;
    } = {},
    signal?: AbortSignal,
  ): Promise<Page<PlatformConversation, ConversationCursor>> {
    const limit = pageSize.parse(options.limit ?? 50);
    const items = z
      .array(platformConversationSchema)
      .max(limit)
      .parse(
        await this.call(
          "conversations.list",
          { projectId, ...options, limit },
          signal,
        ),
      );
    return page(items, limit, ({ updatedAt, id: conversationId }) => ({
      updatedAt,
      conversationId,
    }));
  }

  allConversations(projectId: string, signal?: AbortSignal) {
    return collectPages<PlatformConversation, ConversationCursor>(
      (after) => this.conversations(projectId, { limit: 100, after }, signal),
      (conversation) => conversation.id,
      10_000,
    );
  }

  async navigationConversations(
    options: { limit?: number; after?: ConversationCursor } = {},
    signal?: AbortSignal,
  ): Promise<Page<PlatformConversation, ConversationCursor>> {
    const limit = pageSize.parse(options.limit ?? 50);
    if (
      limit === 100 &&
      !options.after &&
      this.startupPrefill?.conversations
    ) {
      const prefilled = this.startupPrefill.conversations;
      this.startupPrefill.conversations = undefined;
      return page(prefilled, limit, ({ updatedAt, id: conversationId }) => ({
        updatedAt,
        conversationId,
      }));
    }
    const items = z
      .array(platformConversationSchema)
      .max(limit)
      .parse(
        await this.call(
          "conversations.navigation",
          { ...options, limit },
          signal,
        ),
      );
    return page(items, limit, ({ updatedAt, id: conversationId }) => ({
      updatedAt,
      conversationId,
    }));
  }

  allNavigationConversations(signal?: AbortSignal) {
    return collectPages<PlatformConversation, ConversationCursor>(
      (after) => this.navigationConversations({ limit: 100, after }, signal),
      (conversation) => conversation.id,
      10_000,
    );
  }

  updateConversation(input: {
    commandId: string;
    conversationId: string;
    expectedRevision: number;
    title?: string;
    archived?: boolean;
  }) {
    return this.call("conversations.update", input);
  }

  async searchConversation(
    request: ConversationSearchRequest,
    signal?: AbortSignal,
  ) {
    return conversationSearchPageSchema.parse(
      await this.call("conversations.search", request, signal),
    );
  }
  async history(
    projectId: string,
    conversationId: string,
    before?: HistoryCursor,
    signal?: AbortSignal,
  ) {
    return platformHistorySchema.parse(
      await this.call(
        "conversations.history",
        { projectId, conversationId, ...(before ? { before } : {}) },
        signal,
      ),
    );
  }

  /**
   * Fresh input defaults to interrupt. The command ID and selected mode must
   * survive retries; pre-upgrade saved inputs use their frozen operation instead.
   */
  async sendMessage(input: {
    commandId: string;
    projectId: string;
    conversationId?: string;
    newConversation?: { title: string };
    body: string;
    textQuotes?: TextQuote[];
    model?: string;
    reasoningEffort?: ReasoningEffort;
    dispatchMode?: InputDispatchMode;
  }) {
    const { commandId, ...scope } = input;
    return z.object({ commandId: id, entityId: id }).parse(
      await this.call("platform.message", {
        commandId,
        operation: {
          type: "record-input",
          ...scope,
          dispatchMode: input.dispatchMode ?? "interrupt",
          artifactId: null,
          artifactRevision: null,
          selection: "",
          targetActantId: morphzAgentAccess.actantId,
        },
      }),
    );
  }

  async tasks(
    options: {
      projectId?: string;
      assigneeId?: string | null;
      owner?: "mine" | "human" | "agent" | "all";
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
      limit?: number;
      after?: TaskCursor;
    } = {},
    signal?: AbortSignal,
  ): Promise<Page<PlatformTask, TaskCursor>> {
    const limit = pageSize.parse(options.limit ?? 50);
    const items = z
      .array(platformTaskSchema)
      .max(limit)
      .parse(await this.call("tasks.list", { ...options, limit }, signal));
    return page(items, limit, ({ orderRank, id: taskId }) => ({
      orderRank,
      taskId,
    }));
  }

  allTasks(
    options: {
      projectId?: string;
      owner?: "mine" | "human" | "agent" | "all";
    } = {},
    signal?: AbortSignal,
  ) {
    return collectPages<PlatformTask, TaskCursor>(
      (after) => this.tasks({ ...options, limit: 100, after }, signal),
      (task) => task.id,
      10_000,
    );
  }

  async taskCounts(signal?: AbortSignal): Promise<PlatformTaskCount[]> {
    const prefilled = this.startupPrefill?.taskCounts;
    if (prefilled) {
      this.startupPrefill!.taskCounts = undefined;
      return prefilled;
    }
    return z
      .array(taskCountSchema)
      .parse(await this.call("tasks.counts", undefined, signal));
  }

  async taskHead(taskId: string, signal?: AbortSignal): Promise<PlatformTask> {
    return platformTaskSchema.parse(
      await this.call("tasks.get", { taskId }, signal),
    );
  }

  async createTask(input: {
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
    resultIds?: string[];
    dependsOnIds?: string[];
    watchSourceIds?: string[];
  }) {
    return this.call("tasks.create", input);
  }

  async taskVersion(taskId: string, revision?: number, signal?: AbortSignal) {
    return platformTaskVersionSchema.parse(
      await this.call("tasks.version", { taskId, revision }, signal),
    );
  }

  async taskVersions(
    taskId: string,
    options: { limit?: number; beforeRevision?: number } = {},
    signal?: AbortSignal,
  ): Promise<Page<PlatformTaskVersion, number>> {
    const limit = pageSize.parse(options.limit ?? 50);
    const items = z
      .array(platformTaskVersionSchema)
      .max(limit)
      .parse(
        await this.call(
          "tasks.versions",
          { taskId, ...options, limit },
          signal,
        ),
      );
    return page(items, limit, (last) => last.revision);
  }

  allTaskVersions(taskId: string, signal?: AbortSignal) {
    return collectPages<PlatformTaskVersion, number>(
      (beforeRevision) =>
        this.taskVersions(taskId, { limit: 100, beforeRevision }, signal),
      (version) => String(version.revision),
      10_000,
    );
  }

  reviseTask(input: {
    commandId: string;
    taskId: string;
    expectedRevision: number;
    title?: string;
    description?: string;
    projectId?: string;
    assigneeId?: string | null;
    assignment?: "proposed" | "accepted" | "declined";
    modelId?: string | null;
    reasoningEffort?: ReasoningEffort | null;
    notBefore?: string | null;
    everySeconds?: number | null;
    execution?: "planned" | "active" | "waiting" | "completed" | "cancelled";
    dueDate?: string | null;
    scheduledFor?: string | null;
    snoozeUntil?: string | null;
    resultIds?: string[];
    dependsOnIds?: string[];
    watchSourceIds?: string[];
  }) {
    return this.call("tasks.revise", input);
  }

  requestTaskRun(input: {
    commandId: string;
    taskId: string;
    expectedRevision: number;
  }) {
    return this.call("tasks.run-request", input);
  }

  respondTask(input: {
    commandId: string;
    taskId: string;
    expectedRevision: number;
    body: string;
    mode?: "complete" | "decline_redirect";
  }) {
    return this.call("tasks.respond", input);
  }

  commentTask(input: {
    commandId: string;
    taskId: string;
    body: string;
  }) {
    return this.call("tasks.comment", input);
  }

  reviewTask(input: {
    commandId: string;
    taskId: string;
    expectedRevision: number;
    action: "accept" | "request_changes";
    body?: string;
  }) {
    return this.call("tasks.review", input);
  }

  async taskResponses(
    taskId: string,
    options: { limit?: number; after?: TaskResponseCursor } = {},
    signal?: AbortSignal,
  ): Promise<Page<PlatformTaskResponse, TaskResponseCursor>> {
    const limit = pageSize.parse(options.limit ?? 50);
    const items = z
      .array(platformTaskResponseSchema)
      .max(limit)
      .parse(
        await this.call(
          "tasks.responses",
          { taskId, ...options, limit },
          signal,
        ),
      );
    return page(items, limit, ({ createdAt, id: responseId }) => ({
      createdAt,
      responseId,
    }));
  }

  allTaskResponses(taskId: string, signal?: AbortSignal) {
    return collectPages<PlatformTaskResponse, TaskResponseCursor>(
      (after) => this.taskResponses(taskId, { limit: 100, after }, signal),
      (response) => response.id,
      10_000,
    );
  }

  async taskRunTrace(
    taskId: string,
    options: { runNumber?: number; beforeSequence?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<TaskRunTrace> {
    return taskRunTraceSchema.parse(
      await this.call(
        "tasks.run-trace",
        { taskId, ...options },
        signal,
      ),
    );
  }

  async taskOrder(projectId?: string, signal?: AbortSignal) {
    if (projectId === undefined && this.startupPrefill?.taskOrder) {
      const prefilled = this.startupPrefill.taskOrder;
      this.startupPrefill.taskOrder = undefined;
      return prefilled;
    }
    return taskOrderSchema.parse(
      await this.call("tasks.order", { projectId }, signal),
    );
  }

  reorderTask(input: {
    commandId: string;
    projectId?: string;
    taskId: string;
    beforeTaskId: string | null;
    expectedOrderRevision: number;
  }) {
    return this.call("tasks.reorder", input);
  }
  reorderTaskSelection(input: {
    commandId: string;
    taskIds: string[];
    expectedOrderRevision: number;
    move?: {
      taskId: string;
      expectedRevision: number;
      execution: "planned" | "active" | "waiting" | "completed" | "cancelled";
    };
  }) {
    return this.call("tasks.reorder-selection", input);
  }

  async completeTask(input: {
    commandId: string;
    taskId: string;
    expectedRevision: number;
    completed: boolean;
  }) {
    return this.call("tasks.complete", input);
  }

  async content(
    options: {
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
      tag?: string;
      tags?: string[];
      query?: string;
      sort?: ContentSort;
      limit?: number;
      before?: ContentCursor;
    } = {},
    signal?: AbortSignal,
  ): Promise<Page<PlatformContent, ContentCursor>> {
    const limit = pageSize.parse(options.limit ?? 50);
    if (
      limit === 50 &&
      options.projectId === undefined &&
      options.contentIds === undefined &&
      options.appObjectIds === undefined &&
      options.appId === undefined &&
      options.appIds === undefined &&
      options.sourceAppId === undefined &&
      options.kind === undefined &&
      options.kinds === undefined &&
      options.availability === undefined &&
      options.archived === undefined &&
      options.pinnedOnly === undefined &&
      options.starredOnly === undefined &&
      options.tag === undefined &&
      options.tags === undefined &&
      options.query === undefined &&
      options.sort === undefined &&
      options.before === undefined &&
      this.startupPrefill?.headContents
    ) {
      const prefilled = this.startupPrefill.headContents;
      this.startupPrefill.headContents = undefined;
      return page(prefilled, limit, (entry) =>
        contentCursorFor(entry, options),
      );
    }
    // Coalesce invalidations at the owning view, not independently authorized
    // reads here: a later request may follow a commit or access change.
    const items = z
      .array(platformContentSchema)
      .max(limit)
      .parse(await this.call("content.list", { ...options, limit }, signal));
    return page(items, limit, (entry) => contentCursorFor(entry, options));
  }

  /** Hydrate explicit references without scanning an unrelated directory.
   * The SQL filter retains the same live membership and tenant checks as
   * content.list. Unknown or revoked IDs are simply absent. */
  async contentByIds(
    contentIds: readonly string[],
    signal?: AbortSignal,
    options: { includeDeleted?: boolean; archived?: "exclude" | "only" | "all" } = {},
  ) {
    const unique = [...new Set(contentIds)];
    if (unique.length > 200)
      throw new Error(t("common_b.platform.tooManyContentRefs"));
    const chunks: string[][] = [];
    for (let offset = 0; offset < unique.length; offset += 50) {
      chunks.push(unique.slice(offset, offset + 50));
    }
    const pages = await Promise.all(
      chunks.map((ids) =>
        this.content(
          {
            contentIds: ids,
            limit: ids.length,
            ...(options.archived ? { archived: options.archived } : {}),
            ...(options.includeDeleted ? { includeDeleted: true } : {}),
          },
          signal,
        ),
      ),
    );
    const found = new Map<string, PlatformContent>();
    for (const chunkPage of pages) {
      for (const entry of chunkPage.items) found.set(entry.id, entry);
    }
    return unique.flatMap((id) => {
      const entry = found.get(id);
      return entry ? [entry] : [];
    });
  }

  /** Only the visible Runtime history supplies input IDs; Platform still
   * rechecks the source and current content projects for each delivery. */
  async contentDeliveries(inputIds: readonly string[], signal?: AbortSignal) {
    const unique = [...new Set(inputIds)];
    const delivered: PlatformContentDelivery[] = [];
    for (let offset = 0; offset < unique.length; offset += 50) {
      const ids = unique.slice(offset, offset + 50);
      delivered.push(
        ...(await collectPages<PlatformContentDelivery, ContentDeliveryCursor>(
          async (after) => {
            const limit = 100;
            const items = z
              .array(platformContentDeliverySchema)
              .max(limit)
              .parse(
                await this.call(
                  "content.deliveries",
                  { inputIds: ids, limit, after },
                  signal,
                ),
              );
            return page(items, limit, ({ committedAt, commandId }) => ({
              committedAt,
              commandId,
            }));
          },
          (item) => item.commandId,
          10_000,
        )),
      );
    }
    return delivered.sort(
      (a, b) =>
        a.committedAt.localeCompare(b.committedAt) ||
        a.commandId.localeCompare(b.commandId),
    );
  }

  /** Resolve app-local object IDs in bounded pages. A repeated app-local ID
   * across instances is ambiguous without an instance locator, so never
   * silently choose one of the originals. */
  async contentByAppObjectIds(
    appId: string,
    appObjectIds: readonly string[],
    signal?: AbortSignal,
  ) {
    const unique = [...new Set(appObjectIds)];
    const found = new Map<string, PlatformContent>();
    for (let offset = 0; offset < unique.length; offset += 50) {
      const ids = unique.slice(offset, offset + 50);
      let before: ContentCursor | undefined;
      let read = 0;
      do {
        const page = await this.content(
          { appId, appObjectIds: ids, limit: 100, before },
          signal,
        );
        for (const entry of page.items) {
          const prior = found.get(entry.appObjectId);
          if (prior && prior.id !== entry.id)
            throw new Error(t("common_b.platform.ambiguousAppObject"));
          found.set(entry.appObjectId, entry);
        }
        read += page.items.length;
        if (read > 500) throw new Error(t("common_b.platform.tooManyAppObjectRefs"));
        before = page.nextCursor ?? undefined;
      } while (before);
    }
    return found;
  }

  async getContent(
    contentId: string,
    signal?: AbortSignal,
    options: { includeDeleted?: boolean } = {},
  ) {
    // A point read is an authority check, including when we can reuse the
    // already hydrated body. Startup prefill belongs to the directory only.
    return platformContentSchema.parse(
      await this.call(
        "content.get",
        {
          contentId,
          ...(options.includeDeleted ? { includeDeleted: true } : {}),
        },
        signal,
      ),
    );
  }

  async contentCounts(
    options: {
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
      tag?: string;
      tags?: string[];
      query?: string;
    } = {},
    signal?: AbortSignal,
  ): Promise<PlatformContentCount[]> {
    if (
      options.projectId === undefined &&
      options.contentIds === undefined &&
      options.appObjectIds === undefined &&
      options.appId === undefined &&
      options.appIds === undefined &&
      options.sourceAppId === undefined &&
      options.kind === undefined &&
      options.kinds === undefined &&
      options.availability === undefined &&
      options.archived === undefined &&
      options.pinnedOnly === undefined &&
      options.starredOnly === undefined &&
      options.tag === undefined &&
      options.tags === undefined &&
      options.query === undefined &&
      this.startupPrefill?.contentCounts
    ) {
      const prefilled = this.startupPrefill.contentCounts;
      this.startupPrefill.contentCounts = undefined;
      return prefilled;
    }
    return z
      .array(platformContentCountSchema)
      .parse(await this.call("content.counts", options, signal));
  }

  async resolveContent(
    request: { appId: string; appObjectId: string; instanceId?: string },
    signal?: AbortSignal,
  ) {
    return platformContentSchema.parse(
      await this.call("content.resolve", request, signal),
    );
  }

  moveContent(input: {
    commandId: string;
    contentId: string;
    targetProjectId: string;
    expectedRevision: number;
  }) {
    return this.call("content.move", input);
  }

  createProjectForContent(input: {
    commandId: string;
    projectId: string;
    title: string;
    contentId: string;
    expectedRevision: number;
  }) {
    return this.call("content.move-new-project", input);
  }

  async archiveContent(input: {
    commandId: string;
    contentId: string;
    expectedRevision: number;
    confirmProtected?: boolean;
  }) {
    return z
      .object({
        contentId: id,
        revision: z.number().int().positive(),
        archivedAt: isoTime,
      })
      .parse(await this.call("content.archive", input));
  }

  async unarchiveContent(input: {
    commandId: string;
    contentId: string;
    expectedRevision: number;
  }) {
    return z
      .object({
        contentId: id,
        revision: z.number().int().positive(),
      })
      .parse(await this.call("content.unarchive", input));
  }

  async pinContent(input: {
    commandId: string;
    contentId: string;
    expectedRevision: number;
    pinned: boolean;
  }) {
    return z
      .object({
        contentId: id,
        revision: z.number().int().positive(),
        pinnedAt: isoTime.nullable(),
      })
      .parse(await this.call("content.pin", input));
  }

  async starContent(input: {
    commandId: string;
    contentId: string;
    expectedRevision: number;
    starred: boolean;
  }) {
    return z
      .object({
        contentId: id,
        revision: z.number().int().positive(),
        starredAt: isoTime.nullable(),
      })
      .parse(await this.call("content.star", input));
  }

  async listContentTags(
    options: {
      projectId?: string;
      appId?: string;
      appIds?: string[];
      sourceAppId?: string;
      kind?: string;
      kinds?: string[];
      availability?: string;
      archived?: "exclude" | "only" | "all";
      pinnedOnly?: boolean;
      starredOnly?: boolean;
      query?: string;
      limit?: number;
      after?: { tagKey: string };
    } = {},
    signal?: AbortSignal,
  ): Promise<{
    items: PlatformContentTag[];
    nextCursor: { tagKey: string } | null;
  }> {
    return platformContentTagPageSchema.parse(
      await this.call("content.tags.list", options, signal),
    );
  }

  async updateContentTags(input: {
    commandId: string;
    contentId: string;
    expectedRevision: number;
    tags: string[];
  }) {
    return z
      .object({
        contentId: id,
        revision: z.number().int().positive(),
        tags: z.array(z.string()),
      })
      .parse(await this.call("content.tags.update", input));
  }

  async purgeContent(input: {
    commandId: string;
    contentId: string;
    expectedRevision: number;
  }) {
    return z
      .object({
        contentId: id,
        revision: z.number().int().positive(),
        freedBytes: z.number().int().nonnegative(),
        tombstoneRetained: z.boolean(),
      })
      .parse(await this.call("content.purge", input));
  }

  async storageCandidates(
    options: {
      projectId?: string;
      minBytes?: number;
      olderThanIso?: string;
      maxExcerptChars?: number;
      limit?: number;
      before?: ContentCursor;
    } = {},
    signal?: AbortSignal,
  ) {
    return z
      .object({
        items: z.array(platformContentSchema),
        totalBytes: z.number().int().nonnegative(),
      })
      .parse(await this.call("content.storage-candidates", options, signal));
  }

  async importAttachment(input: {
    commandId: string;
    projectId: string;
    conversationId: string;
    inputId: string;
    assetId: string;
    title?: string;
  }) {
    return z
      .object({
        contentId: id,
        appId: id,
        kind: z.string(),
        projectId: id,
        versionRef: z.string(),
        title: z.string(),
      })
      .parse(await this.call("content.import-attachment", input));
  }

  async linkWork(input: {
    commandId: string;
    fromId: string;
    toId: string;
    kind: WorkRelationKind;
    reason?: string | null;
  }) {
    return id.parse(await this.call("work.link", input));
  }

  async updateWorkRelation(input: {
    commandId: string;
    relationId: string;
    kind?: WorkRelationKind;
    reason?: string | null;
  }) {
    return platformWorkRelationSchema
      .extend({ updatedAt: z.string() })
      .parse(await this.call("work.update-relation", input));
  }

  async unlinkWork(input: { commandId: string; relationId: string }) {
    return id.parse(await this.call("work.unlink", input));
  }

  async contentGraph(
    options: {
      projectId?: string;
      kinds?: WorkRelationKind[];
      includeIsolated?: boolean;
      includeArchived?: boolean;
      focusContentId?: string;
      limit?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<PlatformContentGraph> {
    const parsed = platformContentGraphSchema.parse(
      await this.call(
        "content.graph",
        {
          ...(options.projectId ? { projectId: options.projectId } : {}),
          ...(options.kinds?.length ? { kinds: options.kinds } : {}),
          ...(options.includeIsolated !== undefined
            ? { includeIsolated: options.includeIsolated }
            : {}),
          ...(options.includeArchived !== undefined
            ? { includeArchived: options.includeArchived }
            : {}),
          ...(options.focusContentId
            ? { focusContentId: options.focusContentId }
            : {}),
          ...(options.limit !== undefined ? { limit: options.limit } : {}),
        },
        signal,
      ),
    );
    for (const e of parsed.edges) {
      if (e.reason && e.reason.length > WORK_RELATION_REASON_MAX) {
        e.reason = e.reason.slice(0, WORK_RELATION_REASON_MAX);
      }
    }
    return parsed;
  }

  async workRelations(
    objectId: string,
    options: { limit?: number; after?: string } = {},
    signal?: AbortSignal,
  ): Promise<Page<PlatformWorkRelation, string>> {
    const limit = pageSize.parse(options.limit ?? 50);
    const items = z
      .array(platformWorkRelationSchema)
      .max(limit)
      .parse(
        await this.call(
          "work.relations",
          { objectId, ...options, limit },
          signal,
        ),
      );
    return page(items, limit, (relation) => relation.id);
  }

  allWorkRelations(objectId: string, signal?: AbortSignal) {
    return collectPages<PlatformWorkRelation, string>(
      (after) => this.workRelations(objectId, { limit: 100, after }, signal),
      (relation) => relation.id,
      10_000,
    );
  }

  readDocument(contentId: string, revision?: number, signal?: AbortSignal) {
    return this.call("documents.read", { contentId, revision }, signal);
  }

  readReaderBook(contentId: string, revision: number, signal?: AbortSignal) {
    return this.call(
      "reader.book",
      { artifactId: contentId, revision },
      signal,
    );
  }

  /** Open one authorized Objects original at one exact version, regardless of
   * whether its payload is Markdown, image, PDF, publication or a table. */
  readObject(contentId: string, revision?: number, signal?: AbortSignal) {
    return this.call("objects.read", { contentId, revision }, signal);
  }

  renameObject(input: {
    commandId: string;
    contentId: string;
    expectedCatalogRevision: number;
    title: string;
  }) {
    return this.call("objects.rename", input);
  }

  renameScript(input: {
    commandId: string;
    contentId: string;
    expectedCatalogRevision: number;
    title: string;
  }) {
    return this.call("scripts.rename", input);
  }

  listObjectAnnotations(
    contentId: string,
    options: { limit?: number; afterOrdinal?: number } = {},
    signal?: AbortSignal,
  ) {
    return this.call("objects.annotations", { contentId, ...options }, signal);
  }

  annotateObject(input: {
    commandId: string;
    contentId: string;
    revision: number;
    quote: string;
    page?: number;
    body: string;
  }) {
    return this.call("objects.annotate", input);
  }

  objectVersions(
    contentId: string,
    options: { limit?: number; beforeRevision?: number } = {},
    signal?: AbortSignal,
  ) {
    return this.call("objects.versions", { contentId, ...options }, signal);
  }

  createDocument(input: {
    commandId: string;
    objectId: string;
    projectId: string;
    title: string;
    markdown: string;
    sourceAppId?: string;
  }) {
    return this.call("documents.create", input);
  }

  importDocument(input: {
    commandId: string;
    objectId: string;
    projectId: string;
    relativePath: string;
    text: string;
    sourceAppId?: string;
  }) {
    return this.call("documents.import", input);
  }

  reviseDocument(
    input: {
      commandId: string;
      contentId: string;
      expectedRevision: number;
    } & DocumentRevisionBody,
  ) {
    return this.call("documents.revise", input);
  }

  createImage(input: {
    commandId: string;
    objectId: string;
    projectId: string;
    title: string;
    assetId: string;
    alt: string;
  }) {
    return this.call("images.create", input);
  }

  reviseImage(input: {
    commandId: string;
    contentId: string;
    expectedRevision: number;
    title: string;
    assetId: string;
    alt: string;
  }) {
    return this.call("images.revise", input);
  }

  createInteractive(input: {
    commandId: string;
    objectId: string;
    projectId: string;
    title: string;
    content: InteractiveContent;
  }) {
    return this.call("interactive.create", input);
  }

  reviseInteractive(input: {
    commandId: string;
    contentId: string;
    expectedRevision: number;
    title: string;
    content: InteractiveContent;
  }) {
    return this.call("interactive.revise", input);
  }

  async queryInteractiveRows(
    contentId: string,
    query: InteractiveRowsQuery = {},
    signal?: AbortSignal,
  ) {
    return interactiveRowsPageSchema.parse(
      await this.call("interactive.rows", { ...query, contentId }, signal),
    );
  }

  patchInteractiveRows(input: {
    commandId: string;
    contentId: string;
    expectedRevision: number;
    operations: InteractiveRowOperation[];
  }) {
    return this.call("interactive.patch", input);
  }

  async readScript(contentId: string, signal?: AbortSignal) {
    return scriptOverviewSchema.parse(
      await this.call("scripts.read", { contentId }, signal),
    );
  }

  async readScriptSnapshot(contentId: string, signal?: AbortSignal) {
    return scriptProductionSchema.parse(
      await this.call("scripts.snapshot", { contentId }, signal),
    );
  }

  readScriptItem(
    contentId: string,
    itemId: string,
    revision?: number,
    signal?: AbortSignal,
  ) {
    return this.call("scripts.item", { contentId, itemId, revision }, signal);
  }

  createScript(input: {
    commandId: string;
    productionId: string;
    projectId: string;
    title: string;
  }) {
    return this.call("scripts.create", input);
  }

  updateScript(input: {
    commandId: string;
    contentId: string;
    expectedRevision: number;
    title: string;
    brief: ScriptProduction["brief"];
    reviewerPrincipalIds: string[];
    template: ScriptProduction["template"];
  }) {
    return this.call("scripts.update", input);
  }

  createScriptItem(input: {
    commandId: string;
    contentId: string;
    itemId: string;
    expectedActivityRevision: number;
    kind: "source" | "setting" | "character" | "outline" | "episode" | "scene";
    draft: LiveScriptDraft;
  }) {
    return this.call("scripts.item.create", input);
  }

  reviseScriptItem(input: {
    commandId: string;
    contentId: string;
    itemId: string;
    expectedRevision: number;
    draft: LiveScriptDraft;
  }) {
    return this.call("scripts.item.revise", input);
  }

  restoreScriptItem(input: {
    commandId: string;
    contentId: string;
    itemId: string;
    expectedRevision: number;
    restoreRevision: number;
  }) {
    return this.call("scripts.item.restore", input);
  }

  transitionScriptWorkflow(input: {
    commandId: string;
    contentId: string;
    itemId: string;
    expectedRevision: number;
    expectedWorkflowRevision: number;
    action: "submit-review" | "review-decision" | "lock-item" | "unlock-item";
    decision?: "approve" | "request-changes";
    note?: string;
  }) {
    return this.call("scripts.item.workflow", input);
  }

  changeScriptReview(input: {
    commandId: string;
    contentId: string;
    action: "add-review" | "resolve-review";
    itemId?: string;
    itemRevision?: number;
    quote?: string;
    body?: string;
    severity?: "note" | "warning" | "blocking";
    reviewId?: string;
    expectedRevision?: number;
    resolution?: string;
  }) {
    return this.call("scripts.review.change", input);
  }

  decideScriptCandidate(input: {
    commandId: string;
    contentId: string;
    candidateId: string;
    expectedRevision: number;
    decision: "accept" | "reject";
  }) {
    return this.call("scripts.candidate.decide", input);
  }

  recordScriptExport(input: {
    commandId: string;
    contentId: string;
    expectedRevision: number;
    items: Array<{ itemId: string; revision: number }>;
    template: ScriptProduction["template"];
    workingCopy?: true;
  }) {
    return this.call("scripts.export.record", input);
  }

  readScriptItems(
    contentId: string,
    parentId: string | null,
    options: {
      kind?:
        "source" | "setting" | "character" | "outline" | "episode" | "scene";
      limit?: number;
      after?: { ordinal: number; itemId: string };
      expectedActivityRevision?: number;
    } = {},
    signal?: AbortSignal,
  ) {
    return this.call(
      "scripts.items",
      { contentId, parentId, ...options },
      signal,
    );
  }
}

/** Authentication and domain pages are separate. Refreshing the connection
 * never downloads project, app, Runtime or message history into one snapshot.
 */
export function usePlatformConnection() {
  useLocale();
  const [client, setClient] = useState<PlatformClient | null>(null);
  const [authenticationRequired, setAuthenticationRequired] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++generation.current;
    try {
      const next = await PlatformClient.connect(
        { call: applicationCall },
        AbortSignal.timeout(8000),
      );
      if (request !== generation.current) return;
      storageScope(next.boot.centerId, next.boot.principalId);
      setClient(next);
      setAuthenticationRequired(false);
      setError("");
    } catch (cause) {
      if (request !== generation.current) return;
      if (cause instanceof RequestError && cause.status === 401) {
        storageScope("disconnected", "anonymous");
        setClient(null);
        setAuthenticationRequired(true);
      }
      setError(
        cause instanceof Error ? cause.message : t("common_b.platform.connectionFailed"),
      );
    }
  }, []);

  useEffect(() => {
    void refresh();
    const wake = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      generation.current++;
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [refresh]);

  const login = useCallback(
    async (token: string) => {
      generation.current++;
      await applicationCall(
        "login",
        { token },
        { signal: AbortSignal.timeout(8000) },
      );
      await refresh();
    },
    [refresh],
  );

  const logout = useCallback(async () => {
    const current = client;
    if (!current) return;
    generation.current++;
    await applicationCall("logout", undefined, {
      identityGeneration: current.boot.csrfToken,
      signal: AbortSignal.timeout(8000),
    });
    storageScope("disconnected", "anonymous");
    setClient(null);
    setAuthenticationRequired(true);
  }, [client]);

  return { client, authenticationRequired, error, refresh, login, logout };
}
