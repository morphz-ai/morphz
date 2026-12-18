import { z } from "zod";
import { applicationCall } from "../application-transport.js";
import {
  apiTokenViewSchema,
  collaboratorBridgeStatusSchema,
  collaboratorDirectInvokeInputSchema,
  collaboratorExternalSessionSchema,
  collaboratorInvocationViewSchema,
  collaboratorViewSchema,
  whoamiViewSchema,
  type ApiTokenCreateInput,
  type ApiTokenView,
  type CollaboratorBridgeStatus,
  type CollaboratorCreateInput,
  type CollaboratorDirectInvokeInput,
  type CollaboratorExternalSession,
  type CollaboratorInvocationView,
  type CollaboratorUpdateInput,
  type CollaboratorView,
  type WhoamiView,
} from "../../../../packages/core/src/collaborators.js";

const collaboratorCreatedSchema = z.object({
  collaborator: collaboratorViewSchema,
  token: apiTokenViewSchema,
  plaintext: z.string(),
});

const apiTokenCreatedSchema = z.object({
  token: apiTokenViewSchema,
  plaintext: z.string(),
});

export type CollaboratorCreatedResult = z.infer<typeof collaboratorCreatedSchema>;
export type ApiTokenCreatedResult = z.infer<typeof apiTokenCreatedSchema>;

export async function fetchWhoami(signal?: AbortSignal): Promise<WhoamiView> {
  const raw = await applicationCall("platform.whoami", undefined, { signal });
  return whoamiViewSchema.parse(raw);
}

export async function listCollaborators(
  params: {
    status?: "active" | "disabled" | "revoked";
    limit?: number;
  } = {},
  signal?: AbortSignal,
): Promise<CollaboratorView[]> {
  const raw = await applicationCall("collaborators.list", params, { signal });
  return z.array(collaboratorViewSchema).parse(raw);
}

export async function createCollaborator(
  input: CollaboratorCreateInput,
): Promise<CollaboratorCreatedResult> {
  const raw = await applicationCall("collaborators.create", input);
  return collaboratorCreatedSchema.parse(raw);
}

export async function updateCollaborator(
  collaboratorId: string,
  patch: CollaboratorUpdateInput,
): Promise<CollaboratorView> {
  const raw = await applicationCall("collaborators.update", {
    collaboratorId,
    ...patch,
  });
  return collaboratorViewSchema.parse(raw);
}

export async function revokeCollaborator(
  collaboratorId: string,
): Promise<CollaboratorView> {
  const raw = await applicationCall("collaborators.revoke", {
    collaboratorId,
  });
  return collaboratorViewSchema.parse(raw);
}

export async function listApiTokens(
  params: { collaboratorId?: string; limit?: number } = {},
  signal?: AbortSignal,
): Promise<ApiTokenView[]> {
  const raw = await applicationCall("api-tokens.list", params, { signal });
  return z.array(apiTokenViewSchema).parse(raw);
}

export async function createApiToken(
  input: ApiTokenCreateInput,
): Promise<ApiTokenCreatedResult> {
  const raw = await applicationCall("api-tokens.create", input);
  return apiTokenCreatedSchema.parse(raw);
}

export async function revokeApiToken(tokenId: string): Promise<ApiTokenView> {
  const raw = await applicationCall("api-tokens.revoke", { tokenId });
  return apiTokenViewSchema.parse(raw);
}

export async function listCollaboratorInvocations(
  collaboratorIdOrQuery:
    | string
    | { collaboratorId?: string; conversationId?: string; limit?: number },
  limitOrSignal?: number | AbortSignal,
  maybeSignal?: AbortSignal,
): Promise<CollaboratorInvocationView[]> {
  const payload =
    typeof collaboratorIdOrQuery === "string"
      ? {
          collaboratorId: collaboratorIdOrQuery,
          limit: typeof limitOrSignal === "number" ? limitOrSignal : 20,
        }
      : {
          ...(collaboratorIdOrQuery.collaboratorId
            ? { collaboratorId: collaboratorIdOrQuery.collaboratorId }
            : {}),
          ...(collaboratorIdOrQuery.conversationId
            ? { conversationId: collaboratorIdOrQuery.conversationId }
            : {}),
          limit: collaboratorIdOrQuery.limit ?? 20,
        };
  const signal =
    typeof collaboratorIdOrQuery === "string"
      ? maybeSignal
      : limitOrSignal instanceof AbortSignal
        ? limitOrSignal
        : maybeSignal;
  const raw = await applicationCall(
    "collaborators.invocations.list",
    payload,
    { signal },
  );
  return z.array(collaboratorInvocationViewSchema).parse(raw);
}

export async function cancelCollaboratorInvocation(
  invocationId: string,
): Promise<CollaboratorInvocationView> {
  const raw = await applicationCall("collaborators.invocations.cancel", {
    invocationId,
  });
  return collaboratorInvocationViewSchema.parse(raw);
}

export async function invokeCollaborator(
  input: CollaboratorDirectInvokeInput,
): Promise<CollaboratorInvocationView> {
  const parsed = collaboratorDirectInvokeInputSchema.parse(input);
  const raw = await applicationCall("collaborators.invoke", parsed);
  return collaboratorInvocationViewSchema.parse(raw);
}

export async function getCollaboratorBridgeStatus(
  collaboratorId: string,
  signal?: AbortSignal,
): Promise<CollaboratorBridgeStatus> {
  const raw = await applicationCall(
    "collaborators.bridge.status",
    { collaboratorId },
    { signal },
  );
  return collaboratorBridgeStatusSchema.parse(raw);
}

const collaboratorSessionsEnvelopeSchema = z.object({
  sessions: z.array(collaboratorExternalSessionSchema),
});

export async function listCollaboratorSessions(
  collaboratorId: string,
  options: { cwd?: string; limit?: number } = {},
  signal?: AbortSignal,
): Promise<CollaboratorExternalSession[]> {
  const raw = await applicationCall(
    "collaborators.sessions.list",
    {
      collaboratorId,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    },
    { signal },
  );
  if (Array.isArray(raw)) {
    return z.array(collaboratorExternalSessionSchema).parse(raw);
  }
  return collaboratorSessionsEnvelopeSchema.parse(raw).sessions;
}

const workspaceDirResponseSchema = z.object({
  workspaces: z
    .array(
      z.object({
        projectTitle: z.string(),
        grants: z.array(
          z.object({
            name: z.string(),
            path: z.string(),
          }),
        ),
      }),
    )
    .default([]),
});

export type CollaboratorWorkspaceDirOption = {
  path: string;
  label: string;
};

export async function listCollaboratorWorkspaceDirs(
  signal?: AbortSignal,
): Promise<CollaboratorWorkspaceDirOption[]> {
  const raw = await applicationCall("workspace-code.list-workspaces", undefined, {
    signal,
  });
  const parsed = workspaceDirResponseSchema.parse(raw);
  const seen = new Set<string>();
  const options: CollaboratorWorkspaceDirOption[] = [];
  for (const ws of parsed.workspaces) {
    for (const grant of ws.grants) {
      if (seen.has(grant.path)) continue;
      seen.add(grant.path);
      options.push({
        path: grant.path,
        label:
          ws.projectTitle && ws.projectTitle !== grant.name
            ? `${ws.projectTitle} · ${grant.name}`
            : grant.name,
      });
    }
  }
  return options;
}

const collaboratorTaskSummarySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  execution: z.string(),
  delivery: z.string(),
  dueDate: z.string().nullable().optional(),
  updatedAt: z.string(),
});

export type CollaboratorTaskSummary = z.infer<
  typeof collaboratorTaskSummarySchema
>;

export async function listCollaboratorTasks(
  assigneeId: string,
  signal?: AbortSignal,
): Promise<CollaboratorTaskSummary[]> {
  const raw = await applicationCall(
    "tasks.list",
    { assigneeId, limit: 20 },
    { signal },
  );
  return z.array(collaboratorTaskSummarySchema).parse(raw);
}

export type CollaboratorPreviewMessage = {
  id: string;
  authorKind: "owner" | "collaborator" | "morphz";
  text: string;
  createdAt: string;
};

const conversationPreviewResponseSchema = z.object({
  inputs: z
    .array(
      z.object({
        id: z.string(),
        author: z.object({ principalId: z.string(), actantId: z.string() }),
        body: z.string(),
        createdAt: z.string(),
      }),
    )
    .default([]),
  runtime: z
    .object({
      messages: z
        .array(
          z.object({
            id: z.string(),
            text: z.string(),
            kind: z.string().optional(),
            createdAt: z.string(),
          }),
        )
        .default([]),
    })
    .optional(),
});

export async function listCollaboratorConversationPreview(
  projectId: string,
  conversationId: string,
  collaboratorActantId: string,
  signal?: AbortSignal,
): Promise<CollaboratorPreviewMessage[]> {
  const raw = await applicationCall(
    "conversations.history",
    { projectId, conversationId, limit: 6 },
    { signal },
  );
  const parsed = conversationPreviewResponseSchema.parse(raw);
  const items: CollaboratorPreviewMessage[] = [];
  for (const input of parsed.inputs) {
    const trimmed = input.body.trim();
    if (!trimmed) continue;
    items.push({
      id: `in:${input.id}`,
      authorKind:
        input.author.actantId === collaboratorActantId
          ? "collaborator"
          : "owner",
      text: trimmed,
      createdAt: input.createdAt,
    });
  }
  for (const msg of parsed.runtime?.messages ?? []) {
    if (msg.kind === "progress") continue;
    const trimmed = msg.text.trim();
    if (!trimmed) continue;
    items.push({
      id: `msg:${msg.id}`,
      authorKind: "morphz",
      text: trimmed,
      createdAt: msg.createdAt,
    });
  }
  items.sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
  return items.slice(-4);
}

export async function assignTaskToCollaborator(input: {
  projectId: string;
  title: string;
  description?: string;
  assigneeId: string;
}): Promise<string> {
  const res = (await applicationCall("tasks.create", {
    commandId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    projectId: input.projectId,
    title: input.title.trim(),
    description: input.description?.trim() ?? "",
    assigneeId: input.assigneeId,
  })) as { entityId?: string };
  return typeof res?.entityId === "string" ? res.entityId : "";
}
