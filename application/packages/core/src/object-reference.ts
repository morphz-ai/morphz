import { z } from "zod";
import { routinesName } from "./application-names.js";
import { runtimeScheduleSchema } from "./conversation.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/);

// The host owns provenance and the set of navigation targets. A renderer
// never accepts an app-supplied URL, component, identity or access grant.
export const referenceKinds = {
  content: { name: "资料", target: "content", versioned: true },
  project: { name: "项目", target: "project", versioned: false },
  task: { name: "事项", target: "task", versioned: false },
  routine: { name: routinesName.zh, target: "routine", versioned: false },
  schedule: { name: "定时任务", target: "schedule", versioned: false },
} as const;

export const objectLocatorSchema = z
  .object({
    kind: z.enum(["content", "task", "project", "schedule", "routine"]),
    id,
  })
  .strict();
export type ObjectLocator = z.infer<typeof objectLocatorSchema>;

export const referenceSourceSchema = z
  .object({
    projectId: id,
    conversationId: id,
    inputId: id,
  })
  .strict();
export type ReferenceSource = z.infer<typeof referenceSourceSchema>;

export const referenceCursorSchema = z
  .object({ committedAt: z.string().datetime(), commandId: id })
  .strict();
export type ReferenceCursor = z.infer<typeof referenceCursorSchema>;

export const scheduleReferenceSchema = runtimeScheduleSchema
  .pick({
    inputId: true,
    projectId: true,
    conversationId: true,
    scheduleId: true,
    threadId: true,
    createdAt: true,
    revision: true,
    intent: true,
    status: true,
    notBefore: true,
    intervalSeconds: true,
    dependencyThreadIds: true,
    updatedAt: true,
  })
  .extend({ internalContinuation: z.boolean().optional() });
export type ScheduleReference = z.infer<typeof scheduleReferenceSchema>;

const receipt = z.object({
  inputId: id,
  commandId: id,
  committedAt: z.string().datetime(),
});
const visible = receipt.extend({
  id,
  title: z.string(),
  revision: z.number().int().positive(),
});
export const objectReferenceSchema = z.discriminatedUnion("kind", [
  // A readable input can retain evidence that it produced something. Do
  // not disclose even a destination ID or stale title after losing access.
  receipt.extend({ kind: z.literal("unavailable") }),
  visible.extend({kind:z.literal("routine")}),
  visible.extend({ kind: z.literal("project"), archived: z.boolean() }),
  visible.extend({
    kind: z.literal("task"),
    assigneeId: id.nullable(),
    execution: z.string(),
    delivery: z.string(),
  }),
  visible.extend({
    kind: z.literal("content"),
    latestRevision: z.number().int().positive().optional(),
  }),
  visible.extend({
    kind: z.literal("schedule"),
    schedule: scheduleReferenceSchema,
  }),
]);
export type ObjectReference = z.infer<typeof objectReferenceSchema>;
export const referencePageSchema = z.object({
  items: z.array(objectReferenceSchema),
  // Stable lookup hints only. Resolve against the session before display.
  timerIds: z.array(id).max(200).optional(),
  next: referenceCursorSchema.nullable(),
});
export type ReferencePage = z.infer<typeof referencePageSchema>;
export const sourceRequestSchema = objectLocatorSchema
  .extend({
    // Hints are only lookups. Their binding is verified again on the server.
    commandId: id.optional(),
    inputId: id.optional(),
  })
  .strict();
export type SourceRequest = z.infer<typeof sourceRequestSchema>;
export const moreReferencesSchema = referenceSourceSchema
  .extend({
    after: referenceCursorSchema,
  })
  .strict();

export function compareReferences(a: ReferenceCursor, b: ReferenceCursor) {
  return (
    Date.parse(a.committedAt) - Date.parse(b.committedAt) ||
    (a.commandId < b.commandId ? -1 : a.commandId > b.commandId ? 1 : 0)
  );
}
