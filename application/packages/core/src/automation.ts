import { z } from "zod";
import { taskRunTraceStepSchema } from "./task-run-trace.js";

export const automationAppId = "morphz.automations";
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
export const automationSpecSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    intent: z.string().trim().min(1).max(4000),
    notBefore: z.iso
      .datetime({ offset: true })
      .describe("First occurrence, ISO 8601 with timezone"),
    intervalSeconds: z
      .number()
      .int()
      .min(60)
      .max(31536000)
      .nullable()
      .default(null)
      .describe("Fixed interval, e.g. 86400 daily. Omit for one reminder."),
    model: z.string().trim().min(1).max(100).nullable().default(null),
  })
  .strict();
const version = { id, revision: z.number().int().positive() };
export const automationRequestSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("list"),
      after: id.optional(),
      limit: z.number().int().min(1).max(16).default(8),
    })
    .strict(),
  z.object({ action: z.literal("get"), id }).strict(),
  z
    .object({
      action: z.literal("history"),
      id,
      before: z.number().int().positive().optional(),
    })
    .strict(),
  automationSpecSchema.extend({ action: z.literal("create") }),
  automationSpecSchema.extend({ action: z.literal("update"), ...version }),
  ...(["pause", "resume", "cancel", "run", "retry"] as const).map((action) =>
    z.object({ action: z.literal(action), ...version }).strict(),
  ),
]);
export type AutomationSpec = z.infer<typeof automationSpecSchema>;
export type AutomationRequest = z.infer<typeof automationRequestSchema>;
export type AutomationWrite = Exclude<
  AutomationRequest,
  { action: "list" | "get" | "history" }
>;
export const automationCallSchema = z
  .object({
    projectId: id.optional(),
    commandId: id.optional(),
    request: automationRequestSchema,
  })
  .strict();
export const automationLabels = {
  queued: "等待执行",
  paused: "已暂停",
  dispatched: "已触发",
  completed: "已完成",
  cancelled: "已取消",
  failed: "执行失败",
  pending: "待确认",
  unavailable: "状态暂不可用",
} as const;
export const automationItemSchema = automationSpecSchema.extend({
  id,
  projectId: id,
  revision: version.revision,
  inputId: id.nullable(),
  createdAt: z.iso.datetime(),
  status: z.enum(automationLabelsKeys()),
  nextAt: z.string().nullable(),
});
function automationLabelsKeys() {
  return Object.keys(automationLabels) as [
    keyof typeof automationLabels,
    ...(keyof typeof automationLabels)[],
  ];
}
export type AutomationItem = z.infer<typeof automationItemSchema>;
export const automationPageSchema = z.object({
  items: z.array(automationItemSchema),
  next: id.nullable(),
});
export const automationHistorySchema = z.object({
  steps: z.array(taskRunTraceStepSchema),
  next: z.number().int().nullable(),
});
export const automationResultSchema = z.object({
  item: automationItemSchema,
  action: z.string(),
  confirmed: z.boolean(),
});
export type AutomationResult = z.infer<typeof automationResultSchema>;
