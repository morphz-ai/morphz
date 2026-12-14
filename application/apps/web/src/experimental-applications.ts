import type { ApplicationPresentationEntry } from "./application-presentation.js";

export type ExperimentalAppInfo = Readonly<{
  id: string;
  title: string;
  summary: string;
}>;

export const EXPERIMENTAL_APPS_INFO: readonly ExperimentalAppInfo[] = [
  {
    id: "morphz.reader",
    title: "阅读",
    summary: "深度阅读、批注与划线交互仍在完善中",
  },
  {
    id: "morphz.writing",
    title: "写作",
    summary: "文稿工作台、排版与协同流仍在打磨中",
  },
  {
    id: "morphz.script-studio",
    title: "剧本工作室",
    summary: "分集分场与多阶段生成工作流仍在完善中",
  },
  {
    id: "morphz.terminal",
    title: "终端",
    summary: "交互式终端界面与布局体验仍在完善中",
  },
];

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
