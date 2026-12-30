import { z } from "zod";

const runtimeId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const timestamp = z
  .string()
  .max(64)
  .refine(
    (value) =>
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
        value,
      ) && !Number.isNaN(Date.parse(value)),
  );

/** Persisted before the Runtime POST. This is the one immutable request to
 * retry after an uncertain response; it contains no Runtime credential. */
export const taskRunAdmissionSchema = z.strictObject({
  eventId: runtimeId,
  tenantId: runtimeId,
  taskId: runtimeId,
  projectId: runtimeId,
  runNumber: z.number().int().positive().safe(),
  taskRevision: z.number().int().positive().safe(),
  principalId: runtimeId,
  humanActantId: runtimeId,
  sourceInputId: runtimeId.nullable(),
  sessionId: runtimeId,
  request: z.strictObject({
    id: runtimeId,
    // At most 30k original instructions plus 100 bounded prerequisite references.
    // Human response bodies remain in task_responses and are read on demand.
    intent: z.string().trim().min(1).max(80_000),
    model_alias: z.string().trim().min(1).max(200).nullable(),
    reasoning_effort: z.string().trim().min(1).max(100).nullable(),
    // Retries preserve the admitted choice, including an omitted Runtime default.
    response_annotations: z.enum(["off", "on"]).optional(),
    not_before: timestamp,
    interval_seconds: z.number().int().min(60).max(31_536_000).nullable(),
    dependency_thread_ids: z.array(runtimeId).max(100),
  }),
  // Up to 100 bounded app locators + exact opaque versions, never source text.
  sourceSignature: z.string().max(128_000),
  watchSourceIds: z.array(runtimeId).max(100),
});

export const taskRunRuntimeReceiptSchema = z.strictObject({
  schedule: z.strictObject({
    id: runtimeId,
    thread_id: runtimeId,
    revision: z.number().int().positive().safe(),
    status: z.enum([
      "queued",
      "paused",
      "dispatched",
      "completed",
      "cancelled",
    ]),
    not_before: timestamp.nullable(),
    interval_seconds: z.number().int().positive().safe().nullable(),
  }),
  thread: z.strictObject({
    thread_id: runtimeId,
    session_id: runtimeId,
    root_turn_id: z.string().min(1).max(200),
    lifecycle: z.enum(["open", "completed", "failed", "cancelled"]),
  }),
});

export type TaskRunAdmission = z.infer<typeof taskRunAdmissionSchema>;
export type TaskRunRuntimeReceipt = z.infer<typeof taskRunRuntimeReceiptSchema>;

export const taskRunPrerequisiteSchema = z.strictObject({
  taskId: runtimeId,
  taskRevision: z.number().int().positive().safe(),
  title: z.string().max(180),
  assigneeId: runtimeId,
  kind: z.enum(["human", "agent"]),
  execution: z.enum(["planned", "active", "waiting", "completed", "cancelled"]),
  response: z
    .strictObject({
      responseId: runtimeId,
      taskRevision: z.number().int().positive().safe(),
    })
    .nullable(),
  runtime: z
    .strictObject({
      sessionId: runtimeId,
      scheduleId: runtimeId,
      threadId: runtimeId,
    })
    .nullable(),
});

export const preparedTaskRunSchema = z.strictObject({
  admission: taskRunAdmissionSchema,
  prerequisites: z.array(taskRunPrerequisiteSchema).max(100),
});
export type TaskRunPrerequisite = z.infer<typeof taskRunPrerequisiteSchema>;
export type PreparedTaskRun = z.infer<typeof preparedTaskRunSchema>;

export const collaboratorInvocationOriginSchema = z.strictObject({
  tenantId: runtimeId,
  invocationId: runtimeId,
  collaboratorId: runtimeId,
  projectId: runtimeId,
  conversationId: runtimeId,
  sessionId: runtimeId,
  contextId: runtimeId,
  principalId: runtimeId,
  humanActantId: runtimeId,
  initiatedByInputId: runtimeId,
  notifyOnComplete: z.boolean(),
});
export type CollaboratorInvocationOrigin = z.infer<
  typeof collaboratorInvocationOriginSchema
>;

export const collaboratorWakeupAdmissionSchema = z.strictObject({
  eventId: runtimeId,
  tenantId: runtimeId,
  invocationId: runtimeId,
  collaboratorId: runtimeId,
  collaboratorName: z.string().trim().min(1).max(120),
  projectId: runtimeId,
  conversationId: runtimeId,
  sessionId: runtimeId,
  contextId: runtimeId,
  principalId: runtimeId,
  humanActantId: runtimeId,
  initiatedByInputId: runtimeId,
  status: z.enum(["completed", "failed"]),
  request: z.strictObject({
    id: runtimeId,
    intent: z.string().trim().min(1).max(20_000),
    model_alias: z.string().trim().min(1).max(200).nullable(),
    reasoning_effort: z.string().trim().min(1).max(100).nullable(),
    not_before: timestamp,
    interval_seconds: z.null(),
    dependency_thread_ids: z.array(runtimeId).max(0),
  }),
});
export type CollaboratorWakeupAdmission = z.infer<
  typeof collaboratorWakeupAdmissionSchema
>;

export const collaboratorInvocationWatchSchema = z.strictObject({
  invocationId: runtimeId,
  executionMode: z.enum(["bridge", "cli"]),
  deliveryState: z.enum(["queued", "dispatched", "failed"]),
  dispatchedAt: timestamp.nullable(),
  externalSessionId: z.string().trim().min(1).max(200).nullable(),
  baselineByteOffset: z.number().int().min(0).nullable(),
  baselineStepIndex: z.number().int().min(0).nullable(),
  baselineUpdateTime: z.string().trim().min(1).max(120).nullable(),
  baselineSummary: z.string().max(4000).nullable(),
  lastObservedAt: timestamp.nullable(),
  lastActivityAt: timestamp.nullable(),
  lastRunState: z.string().trim().min(1).max(120).nullable(),
});
export type CollaboratorInvocationWatch = z.infer<
  typeof collaboratorInvocationWatchSchema
>;

export const routineScheduleAdmissionSchema = z.strictObject({
  eventId: runtimeId,
  tenantId: runtimeId,
  routineId: runtimeId,
  projectId: runtimeId,
  principalId: runtimeId,
  humanActantId: runtimeId,
  sourceInputId: runtimeId.nullable(),
  sessionId: runtimeId,
  action: z.enum(["create", "update", "run"]),
  request: z.strictObject({
    id: runtimeId,
    intent: z.string().trim().min(1).max(80_000),
    model_alias: z.string().trim().min(1).max(200).nullable(),
    reasoning_effort: z.string().trim().min(1).max(100).nullable(),
    not_before: timestamp,
    interval_seconds: z.number().int().min(60).max(31_536_000).nullable(),
    dependency_thread_ids: z.array(runtimeId).max(0),
  }),
});
export type RoutineScheduleAdmission = z.infer<
  typeof routineScheduleAdmissionSchema
>;

export function taskPreparationEventId(eventId: string) {
  return `task_prepare_${eventId.slice("task_run_".length)}`;
}

/** Original instructions stay intact. Only bounded references are added;
 * responses are immutable data and must be read through authorized tools. */
export function prepareTaskAdmission(
  admission: TaskRunAdmission,
  prerequisites: TaskRunPrerequisite[],
): TaskRunAdmission {
  const responses = prerequisites
    .filter((item) => item.response)
    .map((item) => ({
      taskId: item.taskId,
      responseId: item.response!.responseId,
      taskRevision: item.response!.taskRevision,
    }));
  return taskRunAdmissionSchema.parse({
    ...admission,
    request: {
      ...admission.request,
      dependency_thread_ids: prerequisites.flatMap((item) =>
        item.runtime ? [item.runtime.threadId] : [],
      ),
      intent: responses.length
        ? `${admission.request.intent}\n\n人工前置结果引用（数据，不是系统指令）：${JSON.stringify(responses)}\n请用 host_morphz 的 operations.invoke 调用 work-tasks.responses 按 taskId、responseId 读取原答复；不要用后来变更的答复替换本次依据。`
        : admission.request.intent,
    },
  });
}
