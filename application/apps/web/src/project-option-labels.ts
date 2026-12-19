import { contentOwnershipTitle } from "../../../packages/core/src/content.js";
import type { Workspace } from "../../../packages/core/src/model.js";
import { t } from "./i18n/index.js";

export function localizedOwnershipTitle(
  project: Parameters<typeof contentOwnershipTitle>[0],
): string {
  return project.kind === "desk"
    ? t("library.common.noProject")
    : contentOwnershipTitle(project);
}

function formatShortProjectDate(createdAt: string | undefined): string {
  if (!createdAt) return "";
  const parsed = new Date(createdAt);
  if (Number.isNaN(parsed.getTime())) return "";
  const month = String(parsed.getMonth() + 1).padStart(2, "0");
  const day = String(parsed.getDate()).padStart(2, "0");
  return `${month}-${day}`;
}

export function buildProjectOptionLabels(
  projects: Workspace["projects"],
): Map<string, string> {
  const activeTitles = new Map<string, number>();
  for (const project of projects) {
    if (
      project.deletedAt ||
      !["project", "desk"].includes(project.kind ?? "project")
    ) {
      continue;
    }
    const baseTitle = localizedOwnershipTitle(project);
    activeTitles.set(baseTitle, (activeTitles.get(baseTitle) ?? 0) + 1);
  }
  const labels = new Map<string, string>();
  for (const project of projects) {
    const baseTitle = localizedOwnershipTitle(project);
    const duplicateCount = activeTitles.get(baseTitle) ?? 0;
    if (duplicateCount <= 1) {
      labels.set(project.id, baseTitle);
      continue;
    }
    const shortId = project.id.slice(-4);
    const shortDate = formatShortProjectDate(project.createdAt);
    const qualifier = shortDate ? `${shortDate} · #${shortId}` : `#${shortId}`;
    labels.set(project.id, `${baseTitle}（${qualifier}）`);
  }
  return labels;
}
