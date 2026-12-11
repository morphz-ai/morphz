import { z } from "zod";

export const webSearchProviders = ["exa", "firecrawl", "deepseek"] as const;
export const webSearchProviderSchema = z.enum(webSearchProviders);
export type WebSearchProvider = z.infer<typeof webSearchProviderSchema>;
export const webSearchProviderNames = {
  exa: "Exa",
  firecrawl: "Firecrawl",
  deepseek: "DeepSeek",
} satisfies Record<WebSearchProvider, string>;

const command = {
  provider: webSearchProviderSchema,
  commandId: z.uuid(),
  expectedRevision: z.number().int().nonnegative().safe(),
};

export const webSearchApiKeySchema = z.string().regex(/^[\x21-\x7e]{1,512}$/);
export const webSearchSettingsCommandSchema = z.discriminatedUnion("action", [
  z
    .object({ ...command, action: z.literal("toggle"), enabled: z.boolean() })
    .strict(),
  z
    .object({
      ...command,
      action: z.literal("save-key"),
      apiKey: webSearchApiKeySchema,
    })
    .strict(),
  z.object({ ...command, action: z.literal("remove-key") }).strict(),
]);
export type WebSearchSettingsCommand = z.infer<
  typeof webSearchSettingsCommandSchema
>;

export const webSearchSettingsStateSchema = z
  .object({
    provider: webSearchProviderSchema,
    enabled: z.boolean(),
    hasApiKey: z.boolean(),
    revision: z.number().int().nonnegative().safe(),
  })
  .strict()
  .refine((state) => !state.enabled || state.hasApiKey);
export type WebSearchSettingsState = z.infer<
  typeof webSearchSettingsStateSchema
>;

export const webSearchSettingsSchema = z
  .object({
    apiKeysAvailable: z.boolean(),
    sources: z.tuple([
      webSearchSettingsStateSchema.safeExtend({ provider: z.literal("exa") }),
      webSearchSettingsStateSchema.safeExtend({
        provider: z.literal("firecrawl"),
      }),
      webSearchSettingsStateSchema.safeExtend({
        provider: z.literal("deepseek"),
      }),
    ]),
  })
  .strict();
export type WebSearchSettings = z.infer<typeof webSearchSettingsSchema>;
