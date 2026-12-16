import type { ReactNode } from "react";

/** Platform-owned intrinsic inspector views anchored on the right edge. */
export const INTRINSIC_SUBJECT_VIEWS = [
  "activity",
  "permissions",
  "schedules",
  "settings",
] as const;

export type IntrinsicSubjectView = (typeof INTRINSIC_SUBJECT_VIEWS)[number];

/** Host-controlled icon whitelist so application extensions never inject arbitrary DOM into the inspector header. */
export type InspectorContributionIcon =
  | "activity"
  | "annotations"
  | "outline"
  | "book"
  | "users"
  | "sparkles"
  | "layers"
  | "sliders"
  | "bookmark"
  | "file-text"
  | "info";

/** Single context panel slot registered by the active foreground application. */
export type InspectorPanelContribution = Readonly<{
  id: string;
  appId: string;
  label: string;
  tooltip?: string;
  icon: InspectorContributionIcon;
  badgeCount?: number;
  order?: number;
  render: () => ReactNode;
}>;

export const MAX_APP_INSPECTOR_TABS = 1;

const INTRINSIC_SET = new Set<string>(INTRINSIC_SUBJECT_VIEWS);

/** Returns true if the id belongs to a fixed platform intrinsic inspector tab. */
export function isIntrinsicSubjectView(id: string): id is IntrinsicSubjectView {
  return INTRINSIC_SET.has(id);
}

/** Validates a single application contribution so it cannot collide with platform intrinsic tabs. */
export function normalizeInspectorContribution(
  contribution: InspectorPanelContribution | null | undefined,
): InspectorPanelContribution | null {
  if (!contribution || !contribution.id || isIntrinsicSubjectView(contribution.id)) {
    return null;
  }
  return contribution;
}

/** Filters intrinsic collisions, deduplicates by id, sorts stably by order, and keeps only the primary single slot. */
export function selectPrimaryInspectorContribution(
  contributions: readonly InspectorPanelContribution[],
): InspectorPanelContribution | null {
  const seen = new Set<string>();
  const indexed: Array<{
    item: InspectorPanelContribution;
    index: number;
    order: number;
  }> = [];

  for (let index = 0; index < contributions.length; index++) {
    const valid = normalizeInspectorContribution(contributions[index]);
    if (!valid || seen.has(valid.id)) continue;
    seen.add(valid.id);
    indexed.push({
      item: valid,
      index,
      order: valid.order ?? 100,
    });
  }

  if (indexed.length === 0) return null;
  indexed.sort((a, b) =>
    a.order !== b.order ? a.order - b.order : a.index - b.index,
  );
  return indexed[0]!.item;
}

/** Resolves the active inspector tab id against intrinsic tabs and the active application's single slot. */
export function resolveActiveInspectorTab(
  requestedId: string,
  contribution: InspectorPanelContribution | null,
): string {
  if (isIntrinsicSubjectView(requestedId)) {
    return requestedId;
  }
  if (contribution && contribution.id === requestedId) {
    return requestedId;
  }
  return "activity";
}
