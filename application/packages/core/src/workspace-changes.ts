import { z } from "zod";

/** A workspace invalidation is not a conversation, a receipt or a grant.
 * Sequence is local to this subscription, never an authoritative data version.
 */
export const workspaceChangeScopeSchema = z
  .object({ kind: z.literal("workspace"), includeDomains: z.boolean().optional() })
  .strict();

export const workspaceChangeDomainSchema = z.enum([
  "platform",
  "reader",
  "objects",
  "notifications",
  "bookmarks",
  "profile",
  "script-studio",
  "runtime",
  "ocr",
  "composer-preferences",
]);

export type WorkspaceChangeDomain = z.infer<typeof workspaceChangeDomainSchema>;

export const workspaceChangeSchema = z
  .object({
    kind: z.literal("workspace"),
    sequence: z.number().int().positive(),
    reason: z.enum(["changed", "resync"]),
    accessChanged: z.boolean(),
  })
  .strict();

export const workspaceChangeWithDomainsSchema = z
  .object({
    kind: z.literal("workspace"),
    sequence: z.number().int().positive(),
    reason: z.enum(["changed", "resync"]),
    accessChanged: z.boolean(),
    domains: z.array(workspaceChangeDomainSchema).optional(),
  })
  .strict();

export type WorkspaceChange = z.infer<typeof workspaceChangeWithDomainsSchema>;
export type WorkspaceChangeScope = z.infer<typeof workspaceChangeScopeSchema>;
