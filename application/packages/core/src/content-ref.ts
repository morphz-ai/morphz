import { z } from "zod";

// A leaf schema, so organizing content can validate its command without
// loading the content lookup's dependency on the Workspace model.
export const contentRefSchema = z
  .object({
    kind: z.enum(["artifact", "script"]),
    id: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[a-zA-Z0-9_-]+$/),
  })
  .strict();

export type ContentRef = z.infer<typeof contentRefSchema>;
