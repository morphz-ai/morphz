import {
  reasoningDisplayLabels,
  reasoningLevels,
  resolveReasoningEffort,
  type ModelCatalog,
  type ReasoningEffort,
} from "../../../packages/core/src/inference.js";
import { t } from "./i18n/index.js";

/** A display projection only: never invent capabilities or change routing. */
export function composerSettingsSummary({
  model,
  current,
  reasoning,
  inherit,
  catalog,
}: {
  model?: string;
  current?: string;
  reasoning?: ReasoningEffort;
  inherit?: boolean;
  catalog?: ModelCatalog | null;
}) {
  const explicitModel = model?.trim() || "";
  const catalogCurrent = catalog?.current?.trim() || "";
  const validCatalogDefault = Boolean(
    catalogCurrent &&
      catalog &&
      catalog.options.some((entry) => entry.id === catalogCurrent),
  );
  const defaultId = catalog
    ? validCatalogDefault
      ? catalogCurrent
      : ""
    : current?.trim() || "";
  const id = explicitModel || defaultId;
  const configured = Boolean(id);
  const option = id
    ? catalog?.options.find((entry) => entry.id === id)
    : undefined;
  const modelName = configured
    ? option?.physical_models?.join(" / ") || option?.label || id
    : t("common_a.composerSettings.unconfiguredModel");
  const resolvedReasoning = !configured
    ? undefined
    : catalog
      ? catalog.reasoning
        ? inherit
          ? reasoning ?? catalog.reasoning.current ?? undefined
          : resolveReasoningEffort(
              reasoningLevels(catalog, explicitModel),
              reasoning,
            )
        : undefined
      : reasoning;
  return {
    model: modelName,
    reasoning: resolvedReasoning
      ? reasoningDisplayLabels[resolvedReasoning]
      : "",
    resolvedReasoning,
    explicit: !!explicitModel || !!resolvedReasoning,
    configured,
  };
}
