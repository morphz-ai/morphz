import {
  objectsApplication,
  type ApplicationCatalogEntry,
  type ApplicationManifest,
} from "../../../packages/core/src/applications.js";

export type CoreSurfaceView = "dialogue" | "inbox" | "content" | "projects";

export type CoreSurfaceEntry = Readonly<{
  kind: "builtin";
  key: string;
  application: ApplicationCatalogEntry;
}>;

export const dialogueCoreApplication: ApplicationManifest = {
  format: objectsApplication.format,
  id: "morphz.dialogue",
  version: "1.0.0",
  title: "对话",
  description: "与 Morphz 对话并切换会话。",
  icon: "document",
  permissions: ["input.compose"],
  harness: null,
  ui: { type: "builtin", view: "objects" },
};

export const inboxCoreApplication: ApplicationManifest = {
  format: objectsApplication.format,
  id: "morphz.inbox",
  version: "1.0.0",
  title: "事项",
  description: "查看待处理、审批与正在进行的事项。",
  icon: "code",
  permissions: ["input.compose"],
  harness: null,
  ui: { type: "builtin", view: "objects" },
};

export const contentCoreApplication: ApplicationManifest = {
  ...objectsApplication,
  title: "内容库",
  description: objectsApplication.description,
};

export const projectsCoreApplication: ApplicationManifest = {
  format: objectsApplication.format,
  id: "morphz.projects",
  version: "1.0.0",
  title: "项目",
  description: "管理工作空间项目与项目对话。",
  icon: "layers",
  permissions: ["input.compose"],
  harness: null,
  ui: { type: "builtin", view: "objects" },
};

export const coreSurfaceApplications: readonly ApplicationManifest[] = [
  dialogueCoreApplication,
  inboxCoreApplication,
  contentCoreApplication,
  projectsCoreApplication,
];

export const coreSurfaceEntries: readonly CoreSurfaceEntry[] =
  coreSurfaceApplications.map((application) => ({
    kind: "builtin" as const,
    key: `${application.id}@${application.version}`,
    application,
  }));

const CORE_VIEW_BY_ID: Readonly<Record<string, CoreSurfaceView>> = {
  [dialogueCoreApplication.id]: "dialogue",
  [inboxCoreApplication.id]: "inbox",
  [contentCoreApplication.id]: "content",
  [projectsCoreApplication.id]: "projects",
};

const CORE_KEY_BY_VIEW: Readonly<Record<CoreSurfaceView, string>> = {
  dialogue: `${dialogueCoreApplication.id}@${dialogueCoreApplication.version}`,
  inbox: `${inboxCoreApplication.id}@${inboxCoreApplication.version}`,
  content: `${contentCoreApplication.id}@${contentCoreApplication.version}`,
  projects: `${projectsCoreApplication.id}@${projectsCoreApplication.version}`,
};

export function coreSurfaceForApplication(
  app: Pick<ApplicationCatalogEntry, "id" | "version">,
): CoreSurfaceView | undefined {
  return app.version === "1.0.0" ? CORE_VIEW_BY_ID[app.id] : undefined;
}

export function coreSurfaceForKey(key: string): CoreSurfaceView | undefined {
  const separator = key.indexOf("@");
  if (separator < 0) return undefined;
  const id = key.slice(0, separator);
  const version = key.slice(separator + 1);
  return version === "1.0.0" ? CORE_VIEW_BY_ID[id] : undefined;
}

export function coreKeyForView(view: CoreSurfaceView): string {
  return CORE_KEY_BY_VIEW[view];
}
