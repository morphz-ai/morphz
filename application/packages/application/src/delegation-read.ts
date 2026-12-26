import { z } from "zod";
import type { DelegationLink, ExecutionThread } from "../../core/src/execution.js";
import {
  reasoningEffortSchema,
  type ExecutionModel,
} from "../../core/src/inference.js";
import { DomainError } from "../../core/src/model.js";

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

export function sealedDelegationExecutionModel(
  record: DelegationRecord,
  event: RequestEvent,
): ExecutionModel | undefined {
  const alias =
    typeof event.payload.model_alias === "string"
      ? event.payload.model_alias.trim()
      : "";
  if (!alias) return undefined;
  const effort = reasoningEffortSchema.safeParse(event.payload.reasoning_effort);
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
    model: alias,
    requested_alias: alias,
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
): ExecutionThread {
  const { lifecycle, phase } = sealedDelegationStatus(record.status);
  const executionModel = sealedDelegationExecutionModel(record, event);
  return {
    id: sealedDelegationThreadId(record.id),
    sessionId: record.child_session_id,
    contextId: record.child_context_id,
    rootId: event.id,
    parentThreadId: null,
    title: record.task,
    ...(executionModel ? { executionModel } : {}),
    phase,
    lifecycle,
    controlState: "active",
    revision: 1,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  };
}
