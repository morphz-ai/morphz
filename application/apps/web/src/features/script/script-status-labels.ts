import type { ScriptItem } from "../../../../../packages/core/src/script-studio.js";
import { t } from "../../i18n/index.js";

export function getScriptStatusLabels(): Record<ScriptItem["status"], string> {
  return {
    draft: t("script.status.draft"),
    "in-review": t("script.status.inReview"),
    approved: t("script.status.approved"),
    locked: t("script.status.locked"),
  };
}
