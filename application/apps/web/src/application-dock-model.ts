import {
  browserApplication,
  routineApplication,
  cognitionApplication,
  codeApplication,
  collaboratorsApplication,
  keychainApplication,
  monitorApplication,
  terminalApplication,
  readerApplication,
  scriptStudioApplication,
  writingApplication,
  type ApplicationCatalogEntry,
} from "../../../packages/core/src/applications.js";
import type { Workspace } from "../../../packages/core/src/model.js";
import type { ApplicationPresentationEntry } from "./application-presentation.js";

export const applicationKey = (
  app: Pick<ApplicationCatalogEntry, "id" | "version">,
) => `${app.id}@${app.version}`;
export function authorizedApplications(
  state: Workspace,
  principalId: string,
  workspaceId: string,
) {
  const builtins = [
    browserApplication,
    scriptStudioApplication,
    writingApplication,
    terminalApplication,
    monitorApplication,
    routineApplication,
    cognitionApplication,
    codeApplication,
    collaboratorsApplication,
    keychainApplication,
  ];
  const builtinKeys = new Set(builtins.map(applicationKey));
  // Legacy built-in Reader remains seeded by Platform for read-only Library
  // compatibility, but is superseded by standalone io.morphz.reader in launchers.
  const retiredBuiltinIds = new Set([readerApplication.id]);
  const instances = state.applicationInstances.filter(
    (i) => i.workspaceId === workspaceId && i.status === "open",
  );
  return [
    ...builtins,
    ...state.applications.filter(
      (app) =>
        !builtinKeys.has(applicationKey(app)) &&
        !retiredBuiltinIds.has(app.id) &&
        (app.installedBy === principalId ||
          instances.some(
            (i) =>
              i.applicationId === app.id &&
              i.applicationVersion === app.version,
          )),
    ),
  ];
}
export function pinnedApplications(
  apps: ApplicationCatalogEntry[],
  keys?: string[],
  options?: { includeBrowser?: boolean; includeExperimental?: boolean },
) {
  const defaultKeys = [
    ...(options?.includeExperimental === false
      ? []
      : [applicationKey(scriptStudioApplication)]),
    ...(options?.includeBrowser === false ? [] : [applicationKey(browserApplication)]),
  ];
  const pinned = keys ?? defaultKeys;
  const catalog = new Map(apps.map((app) => [applicationKey(app), app]));
  return [...new Set(pinned)].flatMap((key) =>
    catalog.has(key) ? [catalog.get(key)!] : [],
  );
}

/** The existing full preference array is reused; exact cognitive keys do not
 * reinterpret old pins, hidden keys or the explicit empty-list preference. */
export function pinnedPresentationApplications(
  apps: readonly ApplicationPresentationEntry[],
  keys?: readonly string[],
  options?: { includeBrowser?: boolean; includeExperimental?: boolean },
) {
  const defaultKeys = [
    ...(options?.includeExperimental === false
      ? []
      : [applicationKey(scriptStudioApplication)]),
    ...(options?.includeBrowser === false ? [] : [applicationKey(browserApplication)]),
  ];
  const pinned = keys ?? defaultKeys;
  const catalog = new Map(apps.map((entry) => [entry.key, entry]));
  return [...new Set(pinned)].flatMap((key) => {
    const entry = catalog.get(key);
    return entry ? [entry] : [];
  });
}
