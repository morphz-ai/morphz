import { z } from "zod";

export const fsIdentityKeySchema = z
  .string()
  .regex(/^(?:posix|win32):\d+:\d+$/);
export type FsIdentityKey = z.infer<typeof fsIdentityKeySchema>;

export const directoryGrantSchema = z
  .object({
    grantId: z.uuid(),
    name: z.string().min(1).max(255),
    path: z.string().min(1).max(4096),
    access: z.literal("read-write"),
    scope: z.enum(["principal", "project", "conversation"]).optional(),
  })
  .strict();
export type DirectoryGrant = z.infer<typeof directoryGrantSchema>;

export const localFileReferenceSchema = z
  .object({
    grantId: z.uuid(),
    path: z.string().max(4096),
    name: z.string().min(1).max(255),
    version: z.string().regex(/^[a-f0-9]{64}$/),
    kind: z.enum(["directory", "text", "pdf", "image"]),
  })
  .strict();
export type LocalFileReference = z.infer<typeof localFileReferenceSchema>;
export type LocalFileView = {
  reference: LocalFileReference;
  location: string;
  text?: string;
  mime?: string;
  data?: string;
  entries?: { name: string; path: string; directory: boolean }[];
};
