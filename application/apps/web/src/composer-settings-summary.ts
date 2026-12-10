import {
  reasoningLabels,
  type ModelCatalog,
  type ReasoningEffort,
} from "../../../packages/core/src/inference.js";

/** A display projection only: never invent capabilities or change routing. */
export function composerSettingsSummary({
  model,
  current,
  reasoning,
  catalog,
}: {
  model?: string;
  current?: string;
  reasoning?: ReasoningEffort;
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
    : "未配置模型";
  return {
    model: modelName,
    // Inheritance is a choice, not an explicit copy of the Runtime default.
    // Keep the trigger consistent with the rail even after catalog readback.
    reasoning: reasoning ? reasoningLabels[reasoning] : "默认",
    explicit: !!explicitModel || !!reasoning,
    configured,
  };
}
