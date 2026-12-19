import { t } from "./i18n/index.js";

/** Presentation only: never rename persisted spaces or infer kind from a title. */
export function projectDisplayLabel(
  project:
    | {
        readonly kind?: "project" | "desk" | "inbox" | "dialogue";
        readonly title: string;
      }
    | undefined,
): string | undefined {
  if (!project) return undefined;
  return project.kind === "desk" ? t("common_b.noProject") : project.title;
}
