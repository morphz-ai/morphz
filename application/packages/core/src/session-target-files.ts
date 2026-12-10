import { z } from "zod";

export const SESSION_TARGET_FILE_MAX_BYTES = 32 * 1024 * 1024;

export const sessionTargetFileReadSchema = z
  .object({
    projectId: z.string().min(1).max(200),
    conversationId: z.string().min(1).max(200),
    path: z.string().trim().min(1).max(4096),
    targetId: z.string().min(1).max(200).optional(),
    threadId: z.string().min(1).max(200).optional(),
    rootTurnId: z.string().min(1).max(200).optional(),
  })
  .strict();

export type SessionTargetFileReadRequest = z.infer<
  typeof sessionTargetFileReadSchema
>;

export interface SessionTargetFileResult {
  name: string;
  resolvedPath: string;
  mediaType: string;
  sha256: string;
  sizeBytes: number;
  targetId: string;
  targetName: string;
  bytes: Uint8Array;
}
