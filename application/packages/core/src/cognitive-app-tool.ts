import { z } from "zod";
import {
  isPortableText,
  parseOperationResources,
  parseProtocolValue,
  parseWireJson,
  type JsonValue,
  type OperationDefinition,
  type OperationResourceReference,
} from "../../cognitive-app-sdk/src/protocol.js";
import type {
  CognitiveAppCatalogDto,
  CognitiveAppDescriptionDto,
} from "./cognitive-app-api.js";

const appId = z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/);
const version = z
  .string()
  .max(100)
  .regex(/^\d+\.\d+\.\d+$/);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const opaque = z.string().min(1).max(200).refine(isPortableText);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z
  .number()
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER - 1);
const cursor = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[A-Za-z0-9_-]+$/);
const consent = {
  appId,
  version,
  expectedDefinitionHash: hash.optional(),
  expectedGrantRevision: revision.optional(),
};
const target = {
  ...consent,
  connectionId: id,
  expectedConnectionRevision: revision.optional(),
};
const object = z.object({ objectId: opaque, versionRef: opaque }).strict();

/** A third-party ID includes its owner and opaque version. JSON keeps slashes,
 * Unicode and embedded line breaks lossless in the native string ref.id. */
export const cognitiveReadIdSchema = z.object({...target,object}).strict();

/** A bounded adapter over the existing shared Service, never an author
 * registry or authority source. New command IDs and project are Host facts.
 * mode only routes read/null versus a Host-derived command; Service verifies
 * the exact immutable operation's real effect, including historical replay.
 */
export const cognitiveAppToolSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("list"),
      limit: z.number().int().min(1).max(50).default(20),
      appId: appId.optional(),
      versionsAfter: cursor.optional(),
      connectionsAfter: cursor.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("describe"),
      ...consent,
      operationId: opaque.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("invoke"),
      ...target,
      mode: z.enum(["read", "command"]),
      operationId: opaque,
      parameters: z.unknown(),
      resources: z.array(object).max(32),
    })
    .strict(),
  z
    .object({
      action: z.literal("status"),
      appId,
      version,
      connectionId: id,
      commandId: id,
      expectedDefinitionHash: hash.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("recover"),
      appId,
      version,
      connectionId: id,
      commandId: id,
      expectedDefinitionHash: hash.optional(),
    })
    .strict(),
]);
export type CognitiveAppToolRequest =
  | Exclude<z.infer<typeof cognitiveAppToolSchema>, { action: "invoke" }>
  | (Omit<
      Extract<z.infer<typeof cognitiveAppToolSchema>, { action: "invoke" }>,
      "parameters" | "resources"
    > & {
      parameters: JsonValue;
      resources: readonly OperationResourceReference[];
    });

/** Snapshot before any await; accessors, prototype objects and toJSON are not
 * evaluated. Keep the SDK's fixed wire/value/resource budgets, not UI limits.
 */
export function parseCognitiveAppToolRequest(
  input: unknown,
): CognitiveAppToolRequest {
  const parsed = cognitiveAppToolSchema.parse(
    JSON.parse(JSON.stringify(parseWireJson(input))),
  );
  return parsed.action === "invoke"
    ? {
        ...parsed,
        parameters: parseProtocolValue(parsed.parameters),
        resources: parseOperationResources("project", parsed.resources),
      }
    : parsed;
}

export type AgentCognitiveOperationSummary = Pick<
  OperationDefinition,
  "id" | "title" | "description" | "effect" | "scope" | "authority" | "compose"
>;
export type AgentCognitiveOperationDetail = AgentCognitiveOperationSummary &
  Pick<OperationDefinition, "inputSchema">;
export type AgentCognitiveAppDescriptionSummary = {
  disclosure: "summary";
  definitionHash: string;
  grantRevision: number;
  hint: string;
  definition: Omit<
    CognitiveAppDescriptionDto["definition"],
    "iconImage" | "operations"
  > & {
    operations: AgentCognitiveOperationSummary[];
  };
};
export type AgentCognitiveAppOperationDetail = {
  disclosure: "operation";
  appId: string;
  version: string;
  definitionHash: string;
  grantRevision: number;
  operation: AgentCognitiveOperationDetail;
};
export type AgentCognitiveAppDescriptionResult =
  | AgentCognitiveAppDescriptionSummary
  | AgentCognitiveAppOperationDetail;

function summarizeCognitiveOperation(
  operation: OperationDefinition,
): AgentCognitiveOperationSummary {
  return {
    id: operation.id,
    title: operation.title,
    description: operation.description,
    effect: operation.effect,
    scope: operation.scope,
    ...(operation.authority !== undefined
      ? { authority: operation.authority }
      : {}),
    ...(operation.compose !== undefined ? { compose: operation.compose } : {}),
  };
}

/** Strip UI-only icon bytes from Agent catalog responses without changing the
 * shared Service contract used by Web/Desktop UI. */
export function projectCognitiveCatalogForAgent(
  catalog: CognitiveAppCatalogDto,
): CognitiveAppCatalogDto {
  return {
    ...catalog,
    versions: catalog.versions.map(({ iconImage: _iconImage, ...version }) =>
      version,
    ),
  };
}

/** Two-stage progressive disclosure for Agent cognitive.describe calls:
 * - without operationId: compact metadata + operation directory (no icons,
 *   inputSchema, outputSchema, or host-invoked lifecycle hook entries).
 * - with operationId: exact single operation detail + inputSchema (no icons
 *   or bulky outputSchema). */
export function projectCognitiveDescriptionForAgent(
  description: CognitiveAppDescriptionDto,
  operationId?: string,
): AgentCognitiveAppDescriptionResult | null {
  const { iconImage: _iconImage, operations, ...meta } = description.definition;
  if (operationId !== undefined) {
    const operation = operations.find((op) => op.id === operationId);
    if (!operation) return null;
    return {
      disclosure: "operation",
      appId: description.definition.id,
      version: description.definition.version,
      definitionHash: description.definitionHash,
      grantRevision: description.grantRevision,
      operation: {
        ...summarizeCognitiveOperation(operation),
        inputSchema: operation.inputSchema,
      },
    };
  }
  const lifecycleHooks = (
    meta as {
      lifecycleHooks?: {
        onArchive?: string;
        onUnarchive?: string;
        onDelete?: string;
      };
    }
  ).lifecycleHooks;
  const hookIds = new Set<string>();
  for (const id of [
    lifecycleHooks?.onArchive,
    lifecycleHooks?.onUnarchive,
    lifecycleHooks?.onDelete,
  ]) {
    if (typeof id === "string" && id.length > 0) hookIds.add(id);
  }
  const listed = operations.filter((op) => !hookIds.has(op.id));
  return {
    disclosure: "summary",
    definitionHash: description.definitionHash,
    grantRevision: description.grantRevision,
    hint: "Pass operationId to cognitive.describe to inspect one operation's inputSchema before invoking.",
    definition: {
      ...meta,
      operations: listed.map(summarizeCognitiveOperation),
    },
  };
}
