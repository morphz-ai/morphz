import {
  reasoningLabels,
  type ExecutionModel,
} from "../../../packages/core/src/inference.js";
import { t } from "./i18n/index.js";

export function executionModelLabel(model?: ExecutionModel | null) {
  return model
    ? model.reasoning_effort === null
      ? model.model
      : `${model.model} · ${reasoningLabels[model.reasoning_effort]}`
    : t("execution.model.unrecorded");
}

export function executionModelDescription(model?: ExecutionModel | null) {
  return model
    ? t("execution.model.lastCall", {
        label: executionModelLabel(model),
        aliasPart:
          model.requested_alias !== model.model
            ? t("execution.model.requestedAlias", {
                alias: model.requested_alias,
              })
            : "",
      })
    : t("execution.model.noRecordedCall");
}
