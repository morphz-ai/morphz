import { z } from "zod";

// Runtime's per-activation vocabulary. An omitted value preserves its default.
export const reasoningEffortSchema = z.enum([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;
/** Immutable physical request facts, not the current composer/default settings. */
export const executionModelSchema = z.object({
  model_attempt_id: z.string().min(1),
  activation_id: z.string().min(1),
  model: z.string().min(1).max(256),
  requested_alias: z.string().min(1).max(256),
  reasoning_effort: reasoningEffortSchema.nullable(),
  observed_at: z.string(),
});
export type ExecutionModel = z.infer<typeof executionModelSchema>;
export const reasoningLabels: Record<ReasoningEffort, string> = {
  none: "none",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};
export const reasoningDisplayLabels: Record<ReasoningEffort, string> = {
  none: "关闭",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
};
const defaultEffortPreference: readonly ReasoningEffort[] = [
  "medium",
  "low",
  "high",
];

/** Resolve a concrete, supported effort without falling back to an implicit default. */
export function resolveReasoningEffort(
  levels: readonly ReasoningEffort[],
  preferred?: ReasoningEffort | null,
): ReasoningEffort | undefined {
  const ordered = reasoningEffortSchema.options.filter((level) =>
    levels.includes(level),
  );
  if (ordered.length === 0) return undefined;
  if (preferred) {
    if (ordered.includes(preferred)) return preferred;
    const targetIndex = reasoningEffortSchema.options.indexOf(preferred);
    let best = ordered[0]!;
    let bestDistance = Math.abs(
      reasoningEffortSchema.options.indexOf(best) - targetIndex,
    );
    for (const candidate of ordered.slice(1)) {
      const distance = Math.abs(
        reasoningEffortSchema.options.indexOf(candidate) - targetIndex,
      );
      if (distance < bestDistance) {
        best = candidate;
        bestDistance = distance;
      }
    }
    return best;
  }
  for (const fallback of defaultEffortPreference) {
    if (ordered.includes(fallback)) return fallback;
  }
  return ordered[0];
}
export const modelOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  physical_models: z.array(z.string()).optional(),
  supported_reasoning_efforts: z
    .array(reasoningEffortSchema)
    .nullable()
    .optional(),
  sources: z.array(z.string()).optional(),
});
export const modelCatalogSchema = z.object({
  current: z.string(),
  options: z.array(modelOptionSchema),
  reasoning: z
    .object({
      current: reasoningEffortSchema.nullable(),
      levels: z.array(reasoningEffortSchema),
    })
    .optional(),
});
export type ModelCatalog = z.infer<typeof modelCatalogSchema>;

export function reasoningLevels(catalog: ModelCatalog, model: string) {
  return (
    catalog.options.find((option) => option.id === (model || catalog.current))
      ?.supported_reasoning_efforts ??
    // Unspecified capabilities must not advertise the newly added level.
    catalog.reasoning?.levels.filter((level) => level !== "xhigh") ??
    []
  );
}

export function modelLabel(option: z.infer<typeof modelOptionSchema>) {
  const physical = option.physical_models?.join(" / ");
  const name =
    physical && physical !== option.label
      ? `${physical} · ${option.label}`
      : option.label;
  return option.sources?.length
    ? `${name} · ${option.sources.join(" / ")}`
    : name;
}
