import { z } from "zod";

export const SESSION_TARGET_FILE_MAX_BYTES = 32 * 1024 * 1024;

export const sessionTargetFileReadSchema = z
  .object({
    projectId: z.string().min(1).max(200),
    conversationId: z.string().min(1).max(200),
    path: z.string().trim().min(1).max(4096),
    targetId: z.string().min(1).max(200).optional(),
    // Supplied by the Desktop main process, never used for target selection.
    localOpenTargetId: z
      .string()
      .regex(/^[!-~]{1,200}$/)
      .optional(),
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

// A native receipt is metadata only. Keep its transport budget independent
// from the size of the referenced file, including for a chunked response.
const location = z.object({
  targetId: z.string().min(1).max(200),
  resolvedPath: z.string().min(1).max(4096),
});
const locationSchema = z.discriminatedUnion("kind", [
  location
    .extend({
      kind: z.literal("local-path"),
      sizeBytes: z.string().regex(/^\d+$/),
      modifiedNs: z.string().regex(/^-?\d+$/),
      unixIdentity: z.string().max(128).optional(),
    })
    .strict(),
  location.extend({ kind: z.literal("edge-path") }).strict(),
]);

export type SessionTargetFileLocation = z.infer<typeof locationSchema>;

export async function readNativeLocation(
  response: Response,
  request: SessionTargetFileReadRequest,
): Promise<SessionTargetFileLocation | null> {
  if (
    response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase() !== "application/json"
  )
    return null;
  const fail = () => new Error("本机文件位置与原请求不一致，文件未打开。");
  const reader = response.body?.getReader();
  if (!reader) throw fail();
  const buffer = new Uint8Array(16 * 1024);
  let size = 0;
  try {
    if (!request.localOpenTargetId) throw fail();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > buffer.byteLength - size) throw fail();
      buffer.set(value, size);
      size += value.byteLength;
    }
    const receipt = locationSchema.parse(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          buffer.subarray(0, size),
        ),
      ),
    );
    if (
      receipt.targetId !== request.localOpenTargetId ||
      (request.targetId && receipt.targetId !== request.targetId) ||
      (receipt.kind === "edge-path" &&
        receipt.resolvedPath !== request.path.trim())
    )
      throw fail();
    return receipt;
  } catch {
    await reader.cancel().catch(() => {});
    throw fail();
  } finally {
    reader.releaseLock();
  }
}
