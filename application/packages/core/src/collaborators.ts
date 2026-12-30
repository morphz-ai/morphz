import { z } from "zod";

export const collaboratorKindSchema = z.enum(["human", "agent"]);
export type CollaboratorKind = z.infer<typeof collaboratorKindSchema>;

export const collaboratorStatusSchema = z.enum(["active", "disabled", "revoked"]);
export type CollaboratorStatus = z.infer<typeof collaboratorStatusSchema>;

export const collaboratorScopeSchema = z.enum([
  "tasks:read",
  "tasks:write",
  "tasks:comment",
  "tasks:deliver",
  "docs:read",
  "docs:write",
  "chat:send",
  "chat:read",
  "projects:read",
]);
export type CollaboratorScope = z.infer<typeof collaboratorScopeSchema>;

export const ownerTokenScopeSchema = z.enum([
  ...collaboratorScopeSchema.options,
  "tasks:admin",
  "collaborators:admin",
  "tokens:admin",
]);
export type OwnerTokenScope = z.infer<typeof ownerTokenScopeSchema>;

export const LEGACY_FOCUSED_COLLABORATOR_SCOPES: readonly CollaboratorScope[] = [
  "tasks:read",
  "tasks:comment",
  "tasks:deliver",
  "docs:read",
  "chat:send",
  "chat:read",
];

export const defaultCollaboratorScopes: readonly CollaboratorScope[] = [
  ...collaboratorScopeSchema.options,
];

export const defaultOwnerTokenScopes: readonly OwnerTokenScope[] = [
  ...ownerTokenScopeSchema.options,
];

export const collaboratorProjectAccessSchema = z.enum([
  "none",
  "selected",
  "all",
]);
export type CollaboratorProjectAccess = z.infer<
  typeof collaboratorProjectAccessSchema
>;

export const collaboratorUnfiledTaskAccessSchema = z.enum([
  "assigned",
  "all",
  "none",
]);
export type CollaboratorUnfiledTaskAccess = z.infer<
  typeof collaboratorUnfiledTaskAccessSchema
>;

export const collaboratorUnfiledDocAccessSchema = z.enum([
  "linked",
  "read",
  "write",
  "none",
]);
export type CollaboratorUnfiledDocAccess = z.infer<
  typeof collaboratorUnfiledDocAccessSchema
>;

export const collaboratorContextSharingSchema = z.enum(["shared", "isolated"]);
export type CollaboratorContextSharing = z.infer<
  typeof collaboratorContextSharingSchema
>;

export const collaboratorOutboundDriverSchema = z.enum([
  "codex",
  "claude-code",
  "agy",
  "gemini-cli",
  "cursor-cli",
  "acp",
  "a2a",
  "custom",
]);
export type CollaboratorOutboundDriver = z.infer<
  typeof collaboratorOutboundDriverSchema
>;

export const collaboratorOutboundPermissionPolicySchema = z.enum([
  "inherit",
  "readonly",
  "workspace-write",
]);
export type CollaboratorOutboundPermissionPolicy = z.infer<
  typeof collaboratorOutboundPermissionPolicySchema
>;

export const collaboratorDeliveryStateSchema = z.enum([
  "queued",
  "dispatched",
  "failed",
]);
export type CollaboratorDeliveryState = z.infer<
  typeof collaboratorDeliveryStateSchema
>;

export const collaboratorWatchCheckpointSchema = z
  .object({
    baselineByteOffset: z.number().int().min(0).nullable().optional(),
    baselineStepIndex: z.number().int().min(0).nullable().optional(),
    baselineUpdateTime: z.string().trim().min(1).max(120).nullable().optional(),
    baselineSummary: z.string().max(4000).nullable().optional(),
    runState: z.string().trim().min(1).max(120).nullable().optional(),
    lastActivityAt: z.string().trim().min(1).max(120).nullable().optional(),
  })
  .strict();
export type CollaboratorWatchCheckpoint = z.infer<
  typeof collaboratorWatchCheckpointSchema
>;

export const collaboratorInvocationStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type CollaboratorInvocationStatus = z.infer<
  typeof collaboratorInvocationStatusSchema
>;

export const collaboratorInvocationPermissionModeSchema = z.enum([
  "readonly",
  "workspace-write",
  "full-access",
]);
export type CollaboratorInvocationPermissionMode = z.infer<
  typeof collaboratorInvocationPermissionModeSchema
>;

export const collaboratorCreateInputSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    kind: collaboratorKindSchema.default("agent"),
    role: z.string().trim().min(1).max(60).optional(),
    scopes: z.array(collaboratorScopeSchema).min(1).max(32).optional(),
    projectAccess: collaboratorProjectAccessSchema.default("all"),
    projectIds: z.array(z.string().trim().min(1).max(120)).max(200).default([]),
    unfiledTaskAccess: collaboratorUnfiledTaskAccessSchema.default("all"),
    unfiledDocAccess: collaboratorUnfiledDocAccessSchema.default("write"),
    contextSharing: collaboratorContextSharingSchema.default("shared"),
    outboundDriver: collaboratorOutboundDriverSchema.nullable().optional(),
    outboundEnabled: z.boolean().optional(),
    outboundPermissionPolicy:
      collaboratorOutboundPermissionPolicySchema.optional(),
    outboundAllowBackground: z.boolean().optional(),
    outboundWakeupOnComplete: z.boolean().optional(),
    outboundDefaultCwd: z.string().trim().min(1).max(1000).nullable().optional(),
    tokenName: z.string().trim().min(1).max(80).optional(),
    expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
  })
  .strict();
export type CollaboratorCreateInput = z.infer<
  typeof collaboratorCreateInputSchema
>;

export const collaboratorUpdateInputSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    role: z.string().trim().min(1).max(60).nullable().optional(),
    status: collaboratorStatusSchema.optional(),
    scopes: z.array(collaboratorScopeSchema).min(1).max(32).optional(),
    projectAccess: collaboratorProjectAccessSchema.optional(),
    projectIds: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
    unfiledTaskAccess: collaboratorUnfiledTaskAccessSchema.optional(),
    unfiledDocAccess: collaboratorUnfiledDocAccessSchema.optional(),
    contextSharing: collaboratorContextSharingSchema.optional(),
    outboundDriver: collaboratorOutboundDriverSchema.nullable().optional(),
    outboundEnabled: z.boolean().optional(),
    outboundPermissionPolicy:
      collaboratorOutboundPermissionPolicySchema.optional(),
    outboundAllowBackground: z.boolean().optional(),
    outboundWakeupOnComplete: z.boolean().optional(),
    outboundDefaultCwd: z.string().trim().min(1).max(1000).nullable().optional(),
  })
  .strict();
export type CollaboratorUpdateInput = z.infer<
  typeof collaboratorUpdateInputSchema
>;

export const apiTokenCreateInputSchema = z
  .object({
    collaboratorId: z.string().trim().min(1).max(120).nullable().optional(),
    name: z.string().trim().min(1).max(80),
    scopes: z.array(ownerTokenScopeSchema).min(1).max(32).optional(),
    expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
  })
  .strict();
export type ApiTokenCreateInput = z.infer<typeof apiTokenCreateInputSchema>;

export const collaboratorViewSchema = z
  .object({
    id: z.string().min(1),
    tenantId: z.string().min(1),
    ownerPrincipalId: z.string().min(1),
    principalId: z.string().min(1),
    actantId: z.string().min(1),
    conversationId: z.string().min(1),
    name: z.string().min(1),
    kind: collaboratorKindSchema,
    role: z.string().nullable(),
    status: collaboratorStatusSchema,
    scopes: z.array(collaboratorScopeSchema),
    projectAccess: collaboratorProjectAccessSchema,
    projectIds: z.array(z.string()),
    unfiledTaskAccess: collaboratorUnfiledTaskAccessSchema,
    unfiledDocAccess: collaboratorUnfiledDocAccessSchema,
    contextSharing: collaboratorContextSharingSchema,
    outboundDriver: collaboratorOutboundDriverSchema.nullable().default(null),
    outboundEnabled: z.boolean().default(true),
    outboundPermissionPolicy:
      collaboratorOutboundPermissionPolicySchema.default("inherit"),
    outboundAllowBackground: z.boolean().default(false),
    outboundWakeupOnComplete: z.boolean().default(true),
    outboundDefaultCwd: z.string().nullable().default(null),
    createdAt: z.string(),
    updatedAt: z.string(),
    revokedAt: z.string().nullable(),
  })
  .strict();
export type CollaboratorView = z.infer<typeof collaboratorViewSchema>;

export const collaboratorInvocationViewSchema = z
  .object({
    id: z.string().min(1),
    tenantId: z.string().min(1),
    ownerPrincipalId: z.string().min(1),
    collaboratorId: z.string().min(1),
    conversationId: z.string().min(1),
    taskId: z.string().nullable(),
    initiatedByInputId: z.string().nullable(),
    driver: collaboratorOutboundDriverSchema,
    status: collaboratorInvocationStatusSchema,
    prompt: z.string(),
    cwd: z.string(),
    permissionMode: collaboratorInvocationPermissionModeSchema,
    externalSessionId: z.string().nullable(),
    resumedSessionId: z.string().nullable(),
    outputText: z.string().nullable(),
    progressText: z.string().nullable(),
    errorMessage: z.string().nullable(),
    exitCode: z.number().int().nullable(),
    deliveryState: collaboratorDeliveryStateSchema.optional(),
    dispatchedAt: z.string().nullable().optional(),
    startedAt: z.string(),
    finishedAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type CollaboratorInvocationView = z.infer<
  typeof collaboratorInvocationViewSchema
>;

export const collaboratorToolSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("list"),
      status: z.enum(["active", "disabled", "all"]).default("active"),
      limit: z.number().int().min(1).max(50).default(30),
    })
    .strict(),
  z
    .object({
      action: z.literal("invoke"),
      collaboratorId: z.string().trim().min(1).max(120).optional(),
      collaboratorName: z.string().trim().min(1).max(80).optional(),
      prompt: z.string().trim().min(1).max(50000),
      workingDirectory: z.string().trim().min(1).max(1000).optional(),
      permissionMode: z
        .enum(["inherit", "readonly", "workspace-write", "full-access"])
        .default("inherit"),
      taskId: z.string().trim().min(1).max(120).optional(),
      resumeSessionId: z.string().trim().min(1).max(200).optional(),
      waitSeconds: z.number().int().min(0).max(150).optional(),
      notifyOnComplete: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("wait"),
      invocationId: z.string().trim().min(1).max(120),
      waitSeconds: z.number().int().min(1).max(150).default(120),
    })
    .strict(),
  z
    .object({
      action: z.literal("cancel"),
      invocationId: z.string().trim().min(1).max(120),
    })
    .strict(),
  z
    .object({
      action: z.literal("invocations"),
      collaboratorId: z.string().trim().min(1).max(120).optional(),
      collaboratorName: z.string().trim().min(1).max(80).optional(),
      status: collaboratorInvocationStatusSchema.optional(),
      limit: z.number().int().min(1).max(50).default(20),
      after: z
        .object({
          createdAt: z.iso.datetime(),
          invocationId: z.string().trim().min(1).max(120),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);
export type CollaboratorToolRequest = z.infer<typeof collaboratorToolSchema>;

export const apiTokenViewSchema = z
  .object({
    id: z.string().min(1),
    tenantId: z.string().min(1),
    ownerPrincipalId: z.string().min(1),
    collaboratorId: z.string().nullable(),
    collaboratorName: z.string().nullable().optional(),
    collaboratorKind: collaboratorKindSchema.nullable().optional(),
    name: z.string().min(1),
    tokenPrefix: z.string().min(1),
    scopes: z.array(ownerTokenScopeSchema),
    status: z.enum(["active", "revoked", "expired"]),
    expiresAt: z.string().nullable(),
    lastUsedAt: z.string().nullable(),
    createdAt: z.string(),
    revokedAt: z.string().nullable(),
  })
  .strict();
export type ApiTokenView = z.infer<typeof apiTokenViewSchema>;

export const whoamiViewSchema = z
  .object({
    authMode: z.enum(["bearer", "session"]),
    actorType: z.enum(["owner", "collaborator"]),
    tenantId: z.string().min(1),
    ownerPrincipalId: z.string().min(1),
    principalId: z.string().min(1),
    actantId: z.string().min(1),
    actantKind: collaboratorKindSchema,
    name: z.string().min(1),
    role: z.string().nullable(),
    scopes: z.array(ownerTokenScopeSchema),
    conversationId: z.string().nullable(),
    projectAccess: collaboratorProjectAccessSchema,
    projectIds: z.array(z.string()),
    unfiledTaskAccess: collaboratorUnfiledTaskAccessSchema,
    unfiledDocAccess: collaboratorUnfiledDocAccessSchema,
    contextSharing: collaboratorContextSharingSchema.nullable(),
    tokenId: z.string().nullable(),
    tokenPrefix: z.string().nullable(),
  })
  .strict();
export type WhoamiView = z.infer<typeof whoamiViewSchema>;

export const collaboratorDirectInvokeInputSchema = z
  .object({
    collaboratorId: z.string().trim().min(1).max(120),
    conversationId: z.string().trim().min(1).max(120).optional(),
    prompt: z.string().trim().min(1).max(50000),
    workingDirectory: z.string().trim().min(1).max(1000).optional(),
    permissionMode: z
      .enum(["inherit", "readonly", "workspace-write", "full-access"])
      .default("inherit"),
    resumeSessionId: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type CollaboratorDirectInvokeInput = z.infer<
  typeof collaboratorDirectInvokeInputSchema
>;

export const collaboratorBridgeStatusSchema = z
  .object({
    driver: collaboratorOutboundDriverSchema.nullable(),
    supported: z.boolean(),
    connected: z.boolean(),
    mode: z.enum(["ui-bridge", "cli-only", "unsupported"]),
    lastHeartbeatAt: z.string().nullable(),
  })
  .strict();
export type CollaboratorBridgeStatus = z.infer<
  typeof collaboratorBridgeStatusSchema
>;

export const collaboratorBridgeReportInputSchema = z
  .object({
    status: collaboratorInvocationStatusSchema.optional(),
    phase: z.enum(["dispatched", "progress", "terminal"]).optional(),
    watchCheckpoint: collaboratorWatchCheckpointSchema.optional(),
    externalSessionId: z.string().trim().min(1).max(200).nullable().optional(),
    outputText: z.string().max(200000).nullable().optional(),
    progressText: z.string().max(100000).nullable().optional(),
    errorMessage: z.string().max(20000).nullable().optional(),
    exitCode: z.number().int().min(-32768).max(32768).nullable().optional(),
  })
  .strict();
export type CollaboratorBridgeReportInput = z.infer<
  typeof collaboratorBridgeReportInputSchema
>;

export const collaboratorExternalSessionSchema = z
  .object({
    id: z.string().trim().min(1).max(200),
    title: z.string().trim().min(1).max(200),
    cwd: z.string().trim().max(1000).nullable(),
    updatedAt: z.string().nullable(),
    source: z.enum(["local", "bridge", "invocation"]),
    projectId: z.string().trim().max(200).nullable().optional(),
  })
  .strict();
export type CollaboratorExternalSession = z.infer<
  typeof collaboratorExternalSessionSchema
>;

export const collaboratorBridgeSessionsInputSchema = z
  .object({
    driver: collaboratorOutboundDriverSchema.default("agy"),
    sessions: z
      .array(
        z
          .object({
            id: z.string().trim().min(1).max(200),
            title: z.string().trim().min(1).max(200),
            projectId: z.string().trim().max(200).nullable().optional(),
            updatedAt: z.string().nullable().optional(),
          })
          .strict(),
      )
      .max(50),
  })
  .strict();
export type CollaboratorBridgeSessionsInput = z.infer<
  typeof collaboratorBridgeSessionsInputSchema
>;
