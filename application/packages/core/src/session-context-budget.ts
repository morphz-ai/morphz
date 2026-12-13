import { contextTokenAccuracies } from "./context-usage.js";
import { z } from "zod";
import { sessionEvaluationScopeSchema } from "./session-evaluation.js";

const tokens = z.number().int().positive().safe();
export const sessionContextUsageSchema = z.object({
  contextId: z.string().min(1),
  sessionId: z.string().min(1),
  model: z.string().min(1),
  physicalModel: z.string().min(1),
  inputTokens: z.number().int().nonnegative().safe(),
  accuracy: z.enum(contextTokenAccuracies),
  attemptId: z.string().min(1).optional(),
  providerReported: z.boolean().optional(),
  receiptOnly: z.boolean().optional(),
  measuredAt: z.string().refine((value) => Number.isFinite(Date.parse(value))),
  sequence: z.number().int().positive().safe().optional(),
});
export type SessionContextUsage = z.infer<typeof sessionContextUsageSchema>;
export const sessionContextBudgetSnapshotSchema = z.object({
  scope: sessionEvaluationScopeSchema.extend({
    kind: z.enum(["global", "conversation"]),
  }),
  source: z.enum(["runtime", "not_started"]),
  inputTokens: tokens.nullable(),
  windowTokens: tokens.nullable(),
  outputTokens: tokens.nullable(),
  model: z.string().nullable(),
  capacitySource: z.string().nullable(),
  contextId: z.string().nullable(),
  runtimeSessionId: z.string().nullable(),
  requestedTokens: tokens.nullable(),
  physicalInputTokens: tokens.nullable(),
  revision: z.number().int().nonnegative().safe().nullable(),
  canUpdate: z.boolean(),
  usage: sessionContextUsageSchema.nullable(),
});
export const sessionContextBudgetReadSchema = sessionEvaluationScopeSchema
  .extend({
    model: z.string().trim().min(1).max(256).nullish(),
  })
  .strict();
export type SessionContextBudgetRead = z.infer<
  typeof sessionContextBudgetReadSchema
>;
export const sessionContextBudgetUpdateSchema = sessionEvaluationScopeSchema
  .extend({
    requestedTokens: tokens.nullable(),
    expectedRevision: z.number().int().nonnegative().safe(),
    expectedModel: z.string().min(1).max(256),
    model: z.string().trim().min(1).max(256).nullish(),
  })
  .strict();
export type SessionContextBudgetUpdate = z.infer<
  typeof sessionContextBudgetUpdateSchema
>;
export type SessionContextBudgetSnapshot = z.infer<
  typeof sessionContextBudgetSnapshotSchema
>;

export {
  contextCapacityPresentation,
  contextUsageFromEvent,
  formatContextCapacity,
  latestContextUsage,
} from "./context-usage.js";
