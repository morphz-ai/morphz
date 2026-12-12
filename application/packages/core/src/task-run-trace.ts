import { z } from "zod";

export const taskRunTraceRunSummarySchema = z.object({
  runNumber: z.number().int().positive(),
  taskRevision: z.number().int().positive(),
  threadId: z.string(),
  scheduleId: z.string(),
  modelAlias: z.string().nullable(),
  reasoningEffort: z.string().nullable(),
  scheduleStatus: z.string(),
  threadStatus: z.enum(["open", "completed", "failed", "cancelled"]).nullable(),
  notBefore: z.string().nullable(),
  intentPreview: z.string(),
});
export type TaskRunTraceRunSummary = z.infer<
  typeof taskRunTraceRunSummarySchema
>;

export const taskRunTraceStepSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("trigger"),
    id: z.string(),
    sequence: z.number().int().nonnegative(),
    createdAt: z.string(),
    label: z.string(),
    summary: z.string(),
    detail: z.string(),
  }),
  z.object({
    kind: z.enum([
      "progress",
      "observation",
      "reasoning",
      "action",
      "message",
      "result",
      "error",
      "silent_end",
    ]),
    id: z.string(),
    sequence: z.number().int().nonnegative(),
    createdAt: z.string(),
    title: z.string().optional(),
    text: z.string(),
    meta: z.string().optional(),
  }),
]);
export type TaskRunTraceStep = z.infer<typeof taskRunTraceStepSchema>;

export const taskRunTraceSchema = z.object({
  taskId: z.string(),
  runNumber: z.number().int().nonnegative(),
  threadId: z.string(),
  title: z.string().nullable(),
  runs: z.array(taskRunTraceRunSummarySchema).max(20),
  steps: z.array(taskRunTraceStepSchema),
  nextBeforeSequence: z.number().int().nonnegative().nullable(),
  truncated: z.boolean(),
});
export type TaskRunTrace = z.infer<typeof taskRunTraceSchema>;

export type TaskRunTraceRawEvent = {
  id: string;
  sequence: number;
  timestamp: string;
  topic: string;
  actor?: string;
  payload: Record<string, unknown>;
};

const MAX_TRIGGER_DETAIL_CHARS = 4000;
const MAX_STEP_TEXT_CHARS = 8000;

function clipText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Decode Morphz Runtime tagged `Data` representation into plain JSON values. */
export function decodeTaggedIoData(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined) return value;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => decodeTaggedIoData(item, depth + 1));
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  const tag = obj.type;
  if (
    typeof tag === "string" &&
    keys.every((key) => key === "type" || key === "value")
  ) {
    if (tag === "null") return null;
    if (tag === "string" || tag === "boolean") return obj.value;
    if (tag === "number") {
      if (typeof obj.value === "number") return obj.value;
      if (typeof obj.value === "string") {
        const parsed = Number(obj.value);
        return Number.isFinite(parsed) ? parsed : obj.value;
      }
      return obj.value;
    }
    if (tag === "array" && Array.isArray(obj.value)) {
      return obj.value.map((item) => decodeTaggedIoData(item, depth + 1));
    }
    if (tag === "object") {
      const inner = asRecord(obj.value);
      if (inner) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(inner)) {
          out[k] = decodeTaggedIoData(v, depth + 1);
        }
        return out;
      }
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = decodeTaggedIoData(v, depth + 1);
  }
  return out;
}

export function summarizeTaskRunIntent(rawIntent: string): {
  label: string;
  summary: string;
  detail: string;
} {
  const withoutSchedulePrefix = rawIntent
    .replace(/^SCHEDULE_DUE:\s*[^\n]+\n?/u, "")
    .trim();
  const detail = clipText(withoutSchedulePrefix, MAX_TRIGGER_DETAIL_CHARS);

  let label = "派发执行";
  if (withoutSchedulePrefix.includes("【人类在事项动态中回复】")) {
    label = "动态回复";
  } else if (withoutSchedulePrefix.includes("【人类转交智能体】")) {
    label = "转交智能体";
  } else if (withoutSchedulePrefix.includes("【人类驳回并改道】")) {
    label = "驳回改道";
  } else if (
    withoutSchedulePrefix.includes("【退回修改】") ||
    withoutSchedulePrefix.includes("【修改意见】")
  ) {
    label = "退回修改";
  } else if (withoutSchedulePrefix.includes("【补充要求】")) {
    label = "补充要求";
  }

  const lines = withoutSchedulePrefix
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const pickAfterPrefix = (prefixes: string[]) => {
    for (const prefix of prefixes) {
      const hit = lines.find((line) => line.startsWith(prefix));
      if (hit) {
        const rest = hit.slice(prefix.length).trim();
        if (rest) return rest;
      }
    }
    return undefined;
  };

  const primary =
    pickAfterPrefix([
      "最新消息：",
      "转交说明：",
      "改道指令：",
      "修改意见：",
      "补充要求：",
      "说明：",
    ]) ??
    pickAfterPrefix(["事项标题："]) ??
    lines.find((line) => !line.startsWith("【")) ??
    lines[0] ??
    "已触发后台执行";

  return {
    label,
    summary: clipText(primary, 160),
    detail: detail || summaryFallback(primary),
  };
}

function summaryFallback(text: string): string {
  return text.trim() || "已触发后台执行";
}

const workTaskActionLabels: Record<string, string> = {
  list: "查询事项",
  version: "读取事项版本",
  versions: "读取事项历史",
  responses: "读取动态",
  comment: "发送动态回复",
  deliver: "提交交付",
  complete: "确认完成",
  review: "验收事项",
  revise: "修改事项",
  cancel: "取消事项",
  restore: "恢复事项",
  create: "创建事项",
  order: "读取排序",
  reorder: "调整排序",
  "reorder-batch": "批量调整排序",
  start: "请求执行",
  runs: "读取执行列表",
  "run-status": "查询执行状态",
  stop: "停止执行",
  pause: "暂停定时",
  resume: "恢复定时",
};

function friendlyToolLabel(rawName: string, rawArgs: unknown): string {
  if (rawName === "host_morphz") {
    let argsObj = asRecord(rawArgs);
    if (!argsObj && typeof rawArgs === "string") {
      try {
        argsObj = asRecord(JSON.parse(rawArgs));
      } catch {
        argsObj = null;
      }
    }
    const action = asNonEmptyString(argsObj?.action);
    if (action === "work-task") {
      const wt = asRecord(argsObj?.workTask);
      const wtAction = asNonEmptyString(wt?.action);
      if (wtAction && workTaskActionLabels[wtAction]) {
        return workTaskActionLabels[wtAction];
      }
      return "事项操作";
    }
    if (action) return `host_morphz · ${action}`;
  }
  return rawName;
}

export function projectTaskRunTraceEvents(
  rawEvents: readonly TaskRunTraceRawEvent[],
  fallbackIntent?: string,
): { title: string | null; steps: TaskRunTraceStep[] } {
  const events = [...rawEvents].sort((a, b) => a.sequence - b.sequence);

  // First pass: index tool calls by (activation_id, index) so annotation calls can resolve friendly tool labels.
  const callLabels = new Map<string, string[]>();
  for (const event of events) {
    if (event.topic !== "chat/assistant_call") continue;
    const activationId = asNonEmptyString(event.payload.activation_id);
    const toolCalls = Array.isArray(event.payload.tool_calls)
      ? event.payload.tool_calls
      : null;
    if (!activationId || !toolCalls) continue;
    const labels: string[] = [];
    for (const entry of toolCalls) {
      const obj = asRecord(entry);
      const fn = asRecord(obj?.function);
      const name =
        asNonEmptyString(fn?.name) ?? asNonEmptyString(obj?.name) ?? "工具调用";
      labels.push(friendlyToolLabel(name, fn?.arguments ?? obj?.arguments));
    }
    callLabels.set(activationId, labels);
  }

  let title: string | null = null;
  const steps: TaskRunTraceStep[] = [];
  const attemptMessageIndex = new Map<string, number>();

  const pushOrReplaceAttemptMessage = (
    step: Exclude<TaskRunTraceStep, { kind: "trigger" }>,
    attemptId?: string,
  ) => {
    if (attemptId && attemptMessageIndex.has(attemptId)) {
      const idx = attemptMessageIndex.get(attemptId)!;
      const existing = steps[idx];
      if (
        existing &&
        (existing.kind === "message" || existing.kind === "result")
      ) {
        if (step.kind === "result" || existing.kind === "message") {
          steps[idx] = step;
          return;
        }
      }
    }
    const nextIdx = steps.length;
    steps.push(step);
    if (attemptId) attemptMessageIndex.set(attemptId, nextIdx);
  };

  let sawTrigger = false;

  for (const event of events) {
    const seq = Number.isFinite(event.sequence) ? event.sequence : 0;
    const attemptId =
      asNonEmptyString(event.payload.publication_key) ??
      asNonEmptyString(event.payload.attempt_id);

    if (event.topic === "chat/schedule_due") {
      sawTrigger = true;
      const rawIntent =
        asNonEmptyString(event.payload.intent) ??
        asNonEmptyString(event.payload.text) ??
        fallbackIntent ??
        "";
      const summarized = summarizeTaskRunIntent(rawIntent);
      steps.push({
        kind: "trigger",
        id: event.id,
        sequence: seq,
        createdAt: event.timestamp,
        label: summarized.label,
        summary: summarized.summary,
        detail: summarized.detail,
      });
      continue;
    }

    if (event.topic === "session/io_output") {
      const ioMessage = asRecord(event.payload.io_message);
      const format = asRecord(ioMessage?.format);
      if (format?.id !== "morphz.response.annotations") continue;
      const content = asRecord(ioMessage?.content);
      const decoded = asRecord(decodeTaggedIoData(content?.value));
      if (!decoded) continue;

      const execObj = asRecord(decoded.execution);
      const execTitle = asNonEmptyString(execObj?.title);
      if (!title && execTitle) title = execTitle;

      const observations = Array.isArray(decoded.observations)
        ? decoded.observations
        : [];
      observations.forEach((obs, idx) => {
        const obsRec = asRecord(obs);
        const text = asNonEmptyString(obsRec?.result);
        if (!text) return;
        const ref = asNonEmptyString(obsRec?.ref);
        steps.push({
          kind: "observation",
          id: `${event.id}:obs:${idx}`,
          sequence: seq,
          createdAt: event.timestamp,
          text: clipText(text, MAX_STEP_TEXT_CHARS),
          ...(ref ? { meta: ref } : {}),
        });
      });

      const progress =
        asNonEmptyString(execObj?.progress) ??
        asNonEmptyString(decoded.intent);
      if (progress) {
        steps.push({
          kind: "progress",
          id: `${event.id}:progress`,
          sequence: seq,
          createdAt: event.timestamp,
          text: clipText(progress, MAX_STEP_TEXT_CHARS),
        });
      }

      const activationId = asNonEmptyString(event.payload.activation_id);
      const labelsForActivation = activationId
        ? callLabels.get(activationId)
        : undefined;
      const calls = Array.isArray(decoded.calls) ? decoded.calls : [];
      calls.forEach((call, idx) => {
        const callRec = asRecord(call);
        const intent = asNonEmptyString(callRec?.intent);
        if (!intent) return;
        const callIdx =
          typeof callRec?.index === "number" &&
          Number.isInteger(callRec.index) &&
          callRec.index >= 0
            ? callRec.index
            : idx;
        const toolLabel = labelsForActivation?.[callIdx];
        steps.push({
          kind: "action",
          id: `${event.id}:call:${callIdx}`,
          sequence: seq,
          createdAt: event.timestamp,
          text: clipText(intent, MAX_STEP_TEXT_CHARS),
          ...(toolLabel ? { meta: toolLabel } : {}),
        });
      });

      const execResult = asNonEmptyString(execObj?.result);
      if (execResult) {
        steps.push({
          kind: "result",
          id: `${event.id}:exec-result`,
          sequence: seq,
          createdAt: event.timestamp,
          title: "执行结论",
          text: clipText(execResult, MAX_STEP_TEXT_CHARS),
        });
      }
      continue;
    }

    if (event.topic === "runtime/model_reasoning_summary") {
      const text =
        asNonEmptyString(event.payload.summary) ??
        asNonEmptyString(event.payload.text);
      if (!text) continue;
      steps.push({
        kind: "reasoning",
        id: event.id,
        sequence: seq,
        createdAt: event.timestamp,
        text: clipText(text, MAX_STEP_TEXT_CHARS),
      });
      continue;
    }

    if (
      event.topic === "runtime/model_public_output" ||
      event.topic === "chat/progress"
    ) {
      if (event.payload.model_output_visibility === "internal") continue;
      const text = asNonEmptyString(event.payload.text);
      if (!text) continue;
      pushOrReplaceAttemptMessage(
        {
          kind: "message",
          id: event.id,
          sequence: seq,
          createdAt: event.timestamp,
          text: clipText(text, MAX_STEP_TEXT_CHARS),
        },
        attemptId,
      );
      continue;
    }

    if (event.topic === "chat/assistant_call") {
      const text = asNonEmptyString(event.payload.text);
      if (!text) continue;
      steps.push({
        kind: "message",
        id: event.id,
        sequence: seq,
        createdAt: event.timestamp,
        text: clipText(text, MAX_STEP_TEXT_CHARS),
      });
      continue;
    }

    if (
      event.topic === "runtime/thread_result" ||
      event.topic === "chat/reply"
    ) {
      const text = asNonEmptyString(event.payload.text);
      if (!text) continue;
      pushOrReplaceAttemptMessage(
        {
          kind: "result",
          id: event.id,
          sequence: seq,
          createdAt: event.timestamp,
          title: event.topic === "chat/reply" ? "回复" : "本轮输出",
          text: clipText(text, MAX_STEP_TEXT_CHARS),
        },
        attemptId,
      );
      continue;
    }

    if (event.topic === "chat/no_reply") {
      steps.push({
        kind: "silent_end",
        id: event.id,
        sequence: seq,
        createdAt: event.timestamp,
        text: "已通过事项动态完成回复，本轮静默结束（不打扰主对话）",
      });
      continue;
    }

    if (
      event.topic === "chat/runtime_error" ||
      event.topic === "runtime/response_protocol_fused"
    ) {
      const text =
        asNonEmptyString(event.payload.error) ??
        asNonEmptyString(event.payload.message) ??
        asNonEmptyString(event.payload.text);
      if (!text) continue;
      steps.push({
        kind: "error",
        id: event.id,
        sequence: seq,
        createdAt: event.timestamp,
        text: clipText(text, MAX_STEP_TEXT_CHARS),
      });
    }
  }

  if (!sawTrigger && fallbackIntent) {
    const summarized = summarizeTaskRunIntent(fallbackIntent);
    steps.unshift({
      kind: "trigger",
      id: "fallback-trigger",
      sequence: 0,
      createdAt: events[0]?.timestamp ?? "",
      label: summarized.label,
      summary: summarized.summary,
      detail: summarized.detail,
    });
  }

  return { title, steps };
}
