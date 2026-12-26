import { z } from "zod";
import { sealedForkActionSchema } from "../../core/src/execution.js";
import type {
  DelegationLink,
  ExecutionThread,
  SealedForkDetail,
  SealedForkSummary,
} from "../../core/src/execution.js";
import {
  reasoningEffortSchema,
  type ExecutionModel,
} from "../../core/src/inference.js";
import { DomainError } from "../../core/src/model.js";

export const sealedForkSummaryWireSchema = z.object({
  model: z.string().nullable().optional(),
  requested_model: z.string().nullable().optional(),
  reasoning_effort: z.string().nullable().optional(),
  max_rounds: z.number().int().nonnegative(),
  completed_rounds: z.number().int().nonnegative(),
  active_round: z.number().int().positive().nullable().optional(),
  frames: z.number().int().nonnegative(),
  observations: z.number().int().nonnegative(),
  historical: z.boolean(),
  execution_profile: z.string().nullable().optional(),
});
export type SealedForkSummaryWire = z.infer<typeof sealedForkSummaryWireSchema>;

export const sealedForkRoundUsageWireSchema = z.object({
  input_tokens: z.number().int().nonnegative().default(0),
  output_tokens: z.number().int().nonnegative().default(0),
  reasoning_tokens: z.number().int().nonnegative().default(0),
  total_tokens: z.number().int().nonnegative().default(0),
});

export const sealedForkRoundWireSchema = z.object({
  round: z.number().int().positive(),
  actions: z.array(sealedForkActionSchema).default([]),
  action_count: z.number().int().nonnegative().optional(),
  repeated: z.boolean().default(false),
  model: z.string().nullable().optional(),
  status: z.string(),
  elapsed_ms: z.number().int().nonnegative().default(0),
  usage: sealedForkRoundUsageWireSchema.nullable().optional(),
});

export const sealedForkDetailWireSchema = z.object({
  delegation_id: z.string().min(1),
  status: z.string(),
  available: z.boolean(),
  historical: z.boolean(),
  model: z.string().nullable().optional(),
  requested_model: z.string().nullable().optional(),
  reasoning_effort: z.string().nullable().optional(),
  max_rounds: z.number().int().nonnegative(),
  completed_rounds: z.number().int().nonnegative(),
  active_round: z.number().int().positive().nullable().optional(),
  frames: z.number().int().nonnegative(),
  observations: z.number().int().nonnegative(),
  execution_profile: z.string().nullable().optional(),
  rounds: z.array(sealedForkRoundWireSchema),
  result_preview: z.string().nullable().optional(),
  result_truncated: z.boolean().default(false),
  result_chars: z.number().int().nonnegative().nullable().optional(),
  failure_reason: z.string().nullable().optional(),
});
export type SealedForkDetailWire = z.infer<typeof sealedForkDetailWireSchema>;

export const delegationRecordSchema = z.object({
  id: z.string().min(1),
  parent_context_id: z.string().min(1),
  parent_session_id: z.string().min(1),
  child_context_id: z.string().min(1),
  child_session_id: z.string().min(1),
  initiating_principal_id: z.string().nullable(),
  task: z.string(),
  context_scope: z.string().optional(),
  status: z.enum(["queued", "running", "completed", "failed", "cancelled"]),
  result_event_id: z.string().nullable().optional(),
  sealed_summary: sealedForkSummaryWireSchema.nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type DelegationRecord = z.infer<typeof delegationRecordSchema>;

type RequestEvent = {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
};

/** Runtime's durable request, not a title, ID prefix or shared Session,
 * proves the cross-Context edge and the initiating parent Thread/root. */
export function delegationRequestLink(
  record: DelegationRecord,
  event: RequestEvent,
): (DelegationLink & { rootId: string }) | null {
  const p = event.payload;
  if (
    event.topic !== "chat/delegate" ||
    p.delegation_id !== record.id ||
    p.context_id !== record.parent_context_id ||
    p.session_id !== record.parent_session_id ||
    p.parent_context_id !== record.parent_context_id ||
    p.parent_session_id !== record.parent_session_id ||
    p.child_context_id !== record.child_context_id ||
    p.child_session_id !== record.child_session_id ||
    !record.initiating_principal_id ||
    p.principal_id !== record.initiating_principal_id ||
    typeof p.root_turn_id !== "string" ||
    !p.root_turn_id ||
    typeof p.thread_id !== "string" ||
    !p.thread_id
  )
    return null;
  return {
    id: record.id,
    requestEventId: event.id,
    parentSessionId: record.parent_session_id,
    parentContextId: record.parent_context_id,
    parentThreadId: p.thread_id,
    rootId: p.root_turn_id,
  };
}

export function requireDelegationLink(
  record: DelegationRecord,
  event: RequestEvent,
  reference: DelegationLink,
) {
  const link = delegationRequestLink(record, event);
  if (
    !link ||
    Object.entries(reference).some(
      ([key, value]) => link[key as keyof typeof link] !== value,
    )
  )
    throw new DomainError("forbidden", "无法核验子任务的原始委派关系。");
  return link;
}

export function isSealedCognitiveDelegation(record: DelegationRecord): boolean {
  return record.context_scope === "cognitive_sealed";
}

export function isDetachedDelegationRequest(event: {
  payload: Record<string, unknown>;
}): boolean {
  return event.payload.mode === "detached";
}

export function sealedDelegationThreadId(delegationId: string): string {
  return delegationId;
}

export function toCoreSealedForkSummary(
  summary: SealedForkSummaryWire,
): SealedForkSummary {
  return {
    model: summary.model ?? null,
    requestedModel: summary.requested_model ?? null,
    reasoningEffort: summary.reasoning_effort ?? null,
    maxRounds: summary.max_rounds,
    completedRounds: summary.completed_rounds,
    activeRound: summary.active_round ?? null,
    frames: summary.frames,
    observations: summary.observations,
    historical: summary.historical,
    executionProfile: summary.execution_profile ?? null,
  };
}

export function toCoreSealedForkDetail(
  detail: SealedForkDetailWire,
): SealedForkDetail {
  return {
    available: detail.available,
    historical: detail.historical,
    model: detail.model ?? null,
    requestedModel: detail.requested_model ?? null,
    reasoningEffort: detail.reasoning_effort ?? null,
    maxRounds: detail.max_rounds,
    completedRounds: detail.completed_rounds,
    activeRound: detail.active_round ?? null,
    frames: detail.frames,
    observations: detail.observations,
    executionProfile: detail.execution_profile ?? null,
    rounds: [...detail.rounds].sort((a, b) => b.round - a.round).map((r) => ({
      round: r.round,
      actions: r.actions,
      actionCount: r.action_count ?? r.actions.length,
      repeated: r.repeated,
      model: r.model ?? null,
      status: r.status,
      elapsedMs: r.elapsed_ms,
      ...(r.usage
        ? {
            usage: {
              inputTokens: r.usage.input_tokens,
              outputTokens: r.usage.output_tokens,
              reasoningTokens: r.usage.reasoning_tokens,
              totalTokens: r.usage.total_tokens,
            },
          }
        : {}),
    })),
    ...(typeof detail.result_preview === "string"
      ? { resultPreview: detail.result_preview }
      : {}),
    resultTruncated: detail.result_truncated,
    ...(typeof detail.result_chars === "number"
      ? { resultChars: detail.result_chars }
      : {}),
    ...(typeof detail.failure_reason === "string" && detail.failure_reason
      ? { failureReason: detail.failure_reason }
      : {}),
  };
}

function sealedForkDetailFromSummary(
  summary: SealedForkSummaryWire,
): SealedForkDetail {
  return {
    ...toCoreSealedForkSummary(summary),
    available: true,
    rounds: [],
    resultTruncated: false,
  };
}

export function sealedDelegationExecutionModel(
  record: DelegationRecord,
  event: RequestEvent,
  detail?: SealedForkDetailWire,
): ExecutionModel | undefined {
  const summary = record.sealed_summary ?? undefined;
  const eventAlias =
    typeof event.payload.model_alias === "string"
      ? event.payload.model_alias.trim()
      : "";
  const model =
    eventAlias ||
    detail?.model?.trim() ||
    detail?.requested_model?.trim() ||
    summary?.model?.trim() ||
    summary?.requested_model?.trim() ||
    "";
  if (!model) return undefined;
  const requestedAlias =
    eventAlias ||
    detail?.requested_model?.trim() ||
    summary?.requested_model?.trim() ||
    model;
  const effortRaw =
    event.payload.reasoning_effort ??
    detail?.reasoning_effort ??
    summary?.reasoning_effort;
  const effort = reasoningEffortSchema.safeParse(effortRaw);
  return {
    model_attempt_id:
      typeof event.payload.model_attempt_id === "string" &&
      event.payload.model_attempt_id
        ? event.payload.model_attempt_id
        : record.id,
    activation_id:
      typeof event.payload.activation_id === "string" &&
      event.payload.activation_id
        ? event.payload.activation_id
        : record.id,
    model,
    requested_alias: requestedAlias,
    reasoning_effort: effort.success ? effort.data : null,
    observed_at: record.created_at,
  };
}

export function sealedDelegationStatus(
  status: DelegationRecord["status"],
): { lifecycle: string; phase: string } {
  if (status === "queued") return { lifecycle: "open", phase: "runnable" };
  if (status === "running") return { lifecycle: "open", phase: "running" };
  if (status === "completed") return { lifecycle: "completed", phase: "idle" };
  if (status === "failed") return { lifecycle: "failed", phase: "idle" };
  return { lifecycle: "cancelled", phase: "idle" };
}

export function sealedDelegationExecutionThread(
  record: DelegationRecord,
  event: RequestEvent,
  detail?: SealedForkDetailWire,
): ExecutionThread {
  const { lifecycle, phase } = sealedDelegationStatus(record.status);
  const executionModel = sealedDelegationExecutionModel(record, event, detail);
  const sealedFork = detail
    ? toCoreSealedForkDetail(detail)
    : record.sealed_summary
      ? sealedForkDetailFromSummary(record.sealed_summary)
      : undefined;
  return {
    id: sealedDelegationThreadId(record.id),
    sessionId: record.child_session_id,
    contextId: record.child_context_id,
    rootId: event.id,
    parentThreadId: null,
    title: record.task,
    ...(executionModel ? { executionModel } : {}),
    ...(sealedFork ? { sealedFork } : {}),
    phase,
    lifecycle,
    controlState: "active",
    revision: 1,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  };
}
