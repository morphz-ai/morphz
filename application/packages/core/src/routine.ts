import { z } from "zod";
import { taskRunTraceStepSchema } from "./task-run-trace.js";

export const routineAppId = "morphz.routines";
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
export const routineSpecSchema = z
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
export const routineRequestSchema = z.discriminatedUnion("action", [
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
  routineSpecSchema.extend({ action: z.literal("create") }),
  routineSpecSchema.extend({ action: z.literal("update"), ...version }),
  ...(["pause", "resume", "cancel", "run", "retry"] as const).map((action) =>
    z.object({ action: z.literal(action), ...version }).strict(),
  ),
]);
export type RoutineSpec = z.infer<typeof routineSpecSchema>;
export type RoutineRequest = z.infer<typeof routineRequestSchema>;
export type RoutineWrite = Exclude<
  RoutineRequest,
  { action: "list" | "get" | "history" }
>;
export const routineCallSchema = z
  .object({
    projectId: id.optional(),
    commandId: id.optional(),
    request: routineRequestSchema,
  })
  .strict();
export const routineLabels = {
  queued: "等待执行",
  paused: "已暂停",
  dispatched: "已触发",
  completed: "已完成",
  cancelled: "已取消",
  failed: "执行失败",
  pending: "待确认",
  unavailable: "状态暂不可用",
} as const;
export const routineItemSchema = routineSpecSchema.extend({
  id,
  projectId: id,
  revision: version.revision,
  inputId: id.nullable(),
  createdAt: z.iso.datetime(),
  status: z.enum(routineLabelsKeys()),
  nextAt: z.string().nullable(),
});
function routineLabelsKeys() {
  return Object.keys(routineLabels) as [
    keyof typeof routineLabels,
    ...(keyof typeof routineLabels)[],
  ];
}
export type RoutineItem = z.infer<typeof routineItemSchema>;
export const routinePageSchema = z.object({
  items: z.array(routineItemSchema),
  next: id.nullable(),
});
export const routineHistorySchema = z.object({
  steps: z.array(taskRunTraceStepSchema),
  next: z.number().int().nullable(),
});
export const routineResultSchema = z.object({
  item: routineItemSchema,
  action: z.string(),
  confirmed: z.boolean(),
});
export type RoutineResult = z.infer<typeof routineResultSchema>;
