import { z } from "zod";
import { sessionEvaluationDefaultsSchema } from "./session-evaluation.js";
import { sessionPermissionPresetSchema } from "./session-permissions.js";

export const composerPreferenceField = z.enum([
  "inference",
  "target",
  "approval",
]);
export type ComposerPreferenceField = z.infer<typeof composerPreferenceField>;
export const composerSelectionsSchema = z
  .object({
    inference: sessionEvaluationDefaultsSchema.optional(),
    target: z.string().min(1).max(256).nullable().optional(),
    approval: sessionPermissionPresetSchema.nullable().optional(),
  })
  .strict();
export type ComposerSelections = z.infer<typeof composerSelectionsSchema>;
export const sharedComposerPreferencesSchema = z
  .object({
    revision: z.number().int().nonnegative().safe(),
    sync: z.object({
      inference: z.boolean(),
      target: z.boolean(),
      approval: z.boolean(),
    }),
    values: composerSelectionsSchema,
  })
  .strict();
export type SharedComposerPreferences = z.infer<
  typeof sharedComposerPreferencesSchema
>;
export const defaultSharedComposerPreferences: SharedComposerPreferences = {
  revision: 0,
  sync: { inference: false, target: false, approval: false },
  values: {},
};
export const composerPreferencesPatchSchema = z
  .object({
    expectedRevision: z.number().int().nonnegative().safe(),
    field: composerPreferenceField,
    enabled: z.boolean().optional(),
    values: composerSelectionsSchema,
  })
  .strict()
  .refine(
    ({ field, enabled, values }) =>
      (enabled !== undefined || field in values) &&
      Object.keys(values).every((key) => key === field),
  );

export const conditionalInterruptSchema = z
  .object({
    clientMessageId: z.string().min(1).max(256),
    visibleReply: z
      .object({
        outputId: z.string().min(1).max(256),
        bytes: z
          .number()
          .int()
          .positive()
          .max(256 * 1024),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ConditionalInterrupt = z.infer<typeof conditionalInterruptSchema>;
