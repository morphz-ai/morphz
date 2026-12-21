import type { ApplicationPresentationEntry } from "./application-presentation.js";
import { t } from "./i18n/index.js";

export type ExperimentalAppInfo = Readonly<{
  id: string;
  title: string;
  summary: string;
}>;

export const EXPERIMENTAL_APPS_INFO: readonly ExperimentalAppInfo[] = [
  {
    id: "morphz.reader",
    get title() {
      return t("applications.experimental.reader.title");
    },
    get summary() {
      return t("applications.experimental.reader.summary");
    },
  },
  {
    id: "morphz.writing",
    get title() {
      return t("applications.experimental.writing.title");
    },
    get summary() {
      return t("applications.experimental.writing.summary");
    },
  },
  {
    id: "morphz.script-studio",
    get title() {
      return t("applications.experimental.scriptStudio.title");
    },
    get summary() {
      return t("applications.experimental.scriptStudio.summary");
    },
  },
  {
    id: "morphz.terminal",
    get title() {
      return t("applications.experimental.terminal.title");
    },
    get summary() {
      return t("applications.experimental.terminal.summary");
    },
  },
  {
    id: "morphz.code",
    get title() {
      return t("applications.experimental.code.title");
    },
    get summary() {
      return t("applications.experimental.code.summary");
    },
  },
];

export function getExperimentalAppsInfo(): readonly ExperimentalAppInfo[] {
  return EXPERIMENTAL_APPS_INFO.map((app) => ({
    id: app.id,
    title: app.title,
    summary: app.summary,
  }));
}

export const EXPERIMENTAL_APPLICATION_IDS: ReadonlySet<string> = new Set(
  EXPERIMENTAL_APPS_INFO.map((app) => app.id),
);

export function isExperimentalApplicationId(appId: string): boolean {
  return EXPERIMENTAL_APPLICATION_IDS.has(appId);
}

export function isExperimentalPresentationEntry(
  entry: ApplicationPresentationEntry,
): boolean {
  return (
    entry.kind === "builtin" &&
    EXPERIMENTAL_APPLICATION_IDS.has(entry.application.id)
  );
}

export function filterExperimentalPresentationEntries(
  entries: readonly ApplicationPresentationEntry[],
  enabled: boolean,
): ApplicationPresentationEntry[] {
  if (enabled) return [...entries];
  return entries.filter((entry) => !isExperimentalPresentationEntry(entry));
}
