import { z } from "zod";

export const composerFileLimit = 8;

// Private Desktop command field. Never part of ExecutionFile or message data.
export const taskDirectoryProofsSchema = z
  .array(z.string().regex(/^dir\.[a-f0-9]{32}\.[a-f0-9]{64}$/u))
  .min(1)
  .max(composerFileLimit);
export const browserNodeId = z.string().regex(/^browser-edge-[0-9a-f]{64}$/u);
export const browserProfileId = z
  .string()
  .regex(/^browser-profile-[0-9a-f]{64}$/u);
export const browserEdgeBinding = z
  .object({
    node_id: browserNodeId,
    target_id: browserNodeId,
    profile_id: browserProfileId.optional(),
  })
  .refine((binding) => binding.node_id === binding.target_id);
export type BrowserEdgeBinding = z.infer<typeof browserEdgeBinding>;

export const browserWorkspaceFile = z
  .object({
    id: z.uuid(),
    name: z.string().min(1).max(180),
    size: z.number().int().nonnegative().safe(),
    mime: z.string().max(128),
  })
  .strict();
export type BrowserWorkspaceFile = z.infer<typeof browserWorkspaceFile>;

export const browserWorkspaceSelection = z
  .object({
    path: z
      .string()
      .refine(
        (value) =>
          value === "/workspace" ||
          /^\/workspace\/local\/[0-9a-f-]{36}$/u.test(value) ||
          /^\/workspace\/drafts\/[A-Za-z0-9_-]{1,64}\.md$/u.test(value),
      ),
    name: z.string().min(1).max(180),
  })
  .strict();
export type BrowserWorkspaceSelection = z.infer<
  typeof browserWorkspaceSelection
>;

export const executionFilesSchema = z
  .array(
    z.discriminatedUnion("kind", [
      browserWorkspaceFile.extend({
        kind: z.literal("browser"),
        targetId: browserNodeId,
      }),
      browserWorkspaceSelection.extend({
        kind: z.literal("browser-workspace"),
        targetId: browserNodeId,
      }),
      z
        .object({
          kind: z.literal("machine"),
          targetId: z
            .string()
            .regex(/^[A-Za-z0-9_.-]{1,200}$/u)
            .refine((id) => !id.startsWith("browser-edge-")),
          name: z.string().min(1).max(180),
          path: z
            .string()
            .max(4096)
            .regex(/^(?:\/(?!\/)|[A-Za-z]:[\\/])[^\u0000-\u001f]+$/u),
        })
        .strict(),
    ]),
  )
  .min(1)
  .max(composerFileLimit);
export type ExecutionFile = z.infer<typeof executionFilesSchema>[number];

export function machineKey(file: Extract<ExecutionFile, { kind: "machine" }>) {
  return JSON.stringify([file.targetId, file.path]);
}

export function taskDirectoryProofsFor(
  files: ExecutionFile[],
  sources?: Record<string, string>,
) {
  const proofs: string[] = [];
  for (const file of files) {
    if (
      file.kind !== "machine" ||
      file.targetId !== "target-default" ||
      !isMachineDirectory(file)
    )
      continue;
    const proof = sources?.[machineKey(file)];
    if (!proof)
      throw new Error("请重新拖入本机文件夹，再发送这条消息。");
    proofs.push(proof);
  }
  return proofs;
}

export function isMachineDirectory(file: ExecutionFile) {
  return (
    file.kind === "machine" &&
    (file.path.endsWith("/") ||
      (/^[A-Za-z]:/.test(file.path) && file.path.endsWith("\\")))
  );
}

export function browserWorkspaceEntries(
  selection?: BrowserWorkspaceSelection | BrowserWorkspaceSelection[],
): BrowserWorkspaceSelection[] {
  return Array.isArray(selection) ? selection : selection ? [selection] : [];
}

export function importedFilePath(file: BrowserWorkspaceFile) {
  return `/workspace/imports/${file.id}/source`;
}
