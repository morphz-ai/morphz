import { browserApplication } from "../../../packages/core/src/applications.js";
import {
  placeDockApplication,
  removeDockApplication,
} from "./application-dock-interaction.js";
import type {
  ApplicationPresentationEntry,
  CognitiveApplicationEntry,
} from "./application-presentation.js";
import {
  coreSurfaceEntries,
  coreSurfaceForKey,
} from "./core-surface-applications.js";
import { t } from "./i18n/index.js";

export type SidebarNavigationAction = Readonly<{
  id: string;
  label: string;
  icon: "plus";
}>;

export type SidebarNavigationNode = Readonly<{
  id: string;
  title: string;
  badge?: string;
  hasChildren?: boolean;
  active?: boolean;
  target: string;
}>;

export type SidebarNavigationCapability = Readonly<{
  expandable: boolean;
  maxDepth: 1 | 2;
  primaryAction?: SidebarNavigationAction;
}>;

export const DIALOGUE_SIDEBAR_KEY = "morphz.dialogue@1.0.0";
export const INBOX_SIDEBAR_KEY = "morphz.inbox@1.0.0";
export const CONTENT_SIDEBAR_KEY = "morphz.objects@1.0.0";
export const PROJECTS_SIDEBAR_KEY = "morphz.projects@1.0.0";
export const COLLABORATORS_SIDEBAR_KEY = "morphz.collaborators@1.0.0";
export const CODE_SIDEBAR_KEY = "morphz.code@1.0.0";

export const DEFAULT_SIDEBAR_APPLICATION_KEYS = [
  DIALOGUE_SIDEBAR_KEY,
  INBOX_SIDEBAR_KEY,
  CONTENT_SIDEBAR_KEY,
  PROJECTS_SIDEBAR_KEY,
] as const;

export const DEFAULT_EXPANDED_SIDEBAR_APPS: Readonly<Record<string, boolean>> = {
  [PROJECTS_SIDEBAR_KEY]: true,
  [COLLABORATORS_SIDEBAR_KEY]: true,
};

/** Pinning is presentation, never a grant: non-GUI cognitive apps never belong in the sidebar. */
export function isSidebarPinnableEntry(
  entry: ApplicationPresentationEntry,
): boolean {
  if (entry.kind !== "cognitive") return true;
  return entry.metadata.ui !== null && entry.gui !== "absent";
}

export function isCognitivePinOpenable(
  entry: CognitiveApplicationEntry,
): boolean {
  return entry.inputAvailability === "selectable" && entry.gui === "available";
}

export function catalogWithCoreSurfaceEntries(
  entries: readonly ApplicationPresentationEntry[],
): ApplicationPresentationEntry[] {
  const seen = new Set<string>();
  const combined: ApplicationPresentationEntry[] = [];
  for (const entry of [...coreSurfaceEntries, ...entries]) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    combined.push(entry);
  }
  return combined;
}

export function filterSidebarCatalog(
  entries: readonly ApplicationPresentationEntry[],
  options: Readonly<{ hasDesktopBrowser: boolean }>,
): ApplicationPresentationEntry[] {
  return entries.filter((entry) => {
    if (!isSidebarPinnableEntry(entry)) return false;
    if (
      !options.hasDesktopBrowser &&
      entry.kind === "builtin" &&
      entry.application.id === browserApplication.id
    ) {
      return false;
    }
    return true;
  });
}

export function effectiveSidebarKeys(
  saved: readonly string[] | undefined,
): string[] {
  return saved === undefined
    ? [...DEFAULT_SIDEBAR_APPLICATION_KEYS]
    : [...new Set(saved)];
}

export function sidebarPresentationApplications(
  entries: readonly ApplicationPresentationEntry[],
  saved: readonly string[] | undefined,
  options: Readonly<{ hasDesktopBrowser: boolean }>,
): ApplicationPresentationEntry[] {
  const available = filterSidebarCatalog(
    catalogWithCoreSurfaceEntries(entries),
    options,
  );
  const byKey = new Map(available.map((entry) => [entry.key, entry]));
  const result: ApplicationPresentationEntry[] = [];
  const seen = new Set<string>();
  for (const key of effectiveSidebarKeys(saved)) {
    if (seen.has(key)) continue;
    const match = byKey.get(key);
    if (!match) continue;
    seen.add(key);
    result.push(match);
  }
  return result;
}

export function sidebarCapabilityForKey(
  key: string,
): SidebarNavigationCapability | undefined {
  if (key === DIALOGUE_SIDEBAR_KEY) {
    return {
      expandable: true,
      maxDepth: 2,
    };
  }
  if (key === PROJECTS_SIDEBAR_KEY) {
    return {
      expandable: true,
      maxDepth: 2,
      primaryAction: {
        id: "create-project",
        label: t("common_b.create.newProject"),
        icon: "plus",
      },
    };
  }
  if (key === COLLABORATORS_SIDEBAR_KEY) {
    return {
      expandable: true,
      maxDepth: 2,
      primaryAction: {
        id: "add-collaborator",
        label: t("common_b.sidebarNav.addCollaborator"),
        icon: "plus",
      },
    };
  }
  if (key === CODE_SIDEBAR_KEY) {
    return {
      expandable: true,
      maxDepth: 2,
      primaryAction: {
        id: "add-code-project",
        label: t("common_b.sidebarNav.addCodeProject"),
        icon: "plus",
      },
    };
  }
  return undefined;
}

export function isSidebarAppExpanded(
  expanded: Readonly<Record<string, boolean>> | undefined,
  key: string,
): boolean {
  if (expanded && typeof expanded[key] === "boolean") return expanded[key];
  return DEFAULT_EXPANDED_SIDEBAR_APPS[key] === true;
}

export function toggleSidebarAppExpanded(
  expanded: Readonly<Record<string, boolean>> | undefined,
  key: string,
): Record<string, boolean> {
  return {
    ...(expanded ?? {}),
    [key]: !isSidebarAppExpanded(expanded, key),
  };
}

export function placeSidebarApplication(
  saved: readonly string[] | undefined,
  visibleKeys: readonly string[],
  key: string,
  targetIndex: number,
): string[] {
  return placeDockApplication(
    effectiveSidebarKeys(saved),
    visibleKeys,
    key,
    targetIndex,
  );
}

export function removeSidebarApplication(
  saved: readonly string[] | undefined,
  key: string,
): string[] {
  return removeDockApplication(effectiveSidebarKeys(saved), key);
}

export function toggleSidebarApplication(
  saved: readonly string[] | undefined,
  visibleKeys: readonly string[],
  key: string,
): string[] {
  const current = effectiveSidebarKeys(saved);
  if (current.includes(key)) return removeDockApplication(current, key);
  return placeDockApplication(current, visibleKeys, key, visibleKeys.length);
}

export function moveSidebarApplication(
  saved: readonly string[] | undefined,
  authorizedKeys: readonly string[],
  key: string,
  delta: -1 | 1,
): string[] {
  const authorized = new Set(authorizedKeys);
  const currentlyPinnedVisible = effectiveSidebarKeys(saved).filter((id) =>
    authorized.has(id),
  );
  const index = currentlyPinnedVisible.indexOf(key);
  if (index < 0) return effectiveSidebarKeys(saved);
  const nextIndex = Math.max(
    0,
    Math.min(currentlyPinnedVisible.length - 1, index + delta),
  );
  if (nextIndex === index) return effectiveSidebarKeys(saved);
  return placeSidebarApplication(saved, authorizedKeys, key, nextIndex);
}

export type RunningApplicationRef = Readonly<{
  applicationId: string;
  applicationVersion: string;
}>;

/** Match each open instance (and optional active cognitive view key) to at most one catalog entry. */
export function runningApplicationEntries(
  entries: readonly ApplicationPresentationEntry[],
  instances: readonly RunningApplicationRef[],
  extraKeys: readonly (string | null | undefined)[] = [],
): ApplicationPresentationEntry[] {
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const result: ApplicationPresentationEntry[] = [];
  const seen = new Set<string>();
  const append = (entry: ApplicationPresentationEntry | undefined) => {
    if (!entry) return;
    if (coreSurfaceForKey(entry.key)) return;
    if (seen.has(entry.key)) return;
    seen.add(entry.key);
    result.push(entry);
  };
  for (const instance of instances) {
    const exactKey = `${instance.applicationId}@${instance.applicationVersion}`;
    const direct = byKey.get(exactKey);
    if (direct) {
      append(direct);
      continue;
    }
    const cognitiveMatch = entries.find(
      (entry) =>
        entry.kind === "cognitive" &&
        entry.metadata.appId === instance.applicationId &&
        (entry.metadata.version === instance.applicationVersion ||
          entry.metadata.ui?.packageVersion === instance.applicationVersion),
    );
    append(cognitiveMatch);
  }
  for (const extraKey of extraKeys) {
    if (!extraKey) continue;
    append(byKey.get(extraKey));
  }
  return result;
}

export function unpinnedRunningApplicationEntries(
  running: readonly ApplicationPresentationEntry[],
  pinnedKeys: readonly string[],
): ApplicationPresentationEntry[] {
  const pinned = new Set(pinnedKeys);
  return running.filter((entry) => !pinned.has(entry.key));
}
