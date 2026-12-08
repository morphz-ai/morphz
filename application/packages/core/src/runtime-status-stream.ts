import { z } from "zod";
import { conversationRuntimeSchema } from "./conversation.js";

/** Dedicated server-push stream for authorized live Runtime status.
 * Sequence is connection-local; never carries chat message bodies or grants. */
export const runtimeStatusScopeSchema = z
  .object({ kind: z.literal("runtime-status") })
  .strict();

export const runtimeStatusFrameSchema = z
  .object({
    kind: z.literal("runtime-status"),
    sequence: z.number().int().positive(),
    runtime: conversationRuntimeSchema,
  })
  .strict();

export type RuntimeStatusScope = z.infer<typeof runtimeStatusScopeSchema>;
export type RuntimeStatusFrame = z.infer<typeof runtimeStatusFrameSchema>;
