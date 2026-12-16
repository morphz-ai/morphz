import { browserApplication } from "../../../packages/core/src/applications.js";
import type { ApplicationPresentationEntry } from "./application-presentation.js";
import { coreSurfaceForKey } from "./core-surface-applications.js";

/** Return true when the key refers to one of the four protected core apps. */
export function isCoreApplicationKey(key: string): boolean {
  return coreSurfaceForKey(key) !== undefined;
}

/** Only non-core apps (optional built-ins, ui-only packages, cognitive apps) can be uninstalled. */
export function isUninstallableApplication(
  entry: Pick<ApplicationPresentationEntry, "key">,
): boolean {
  return !isCoreApplicationKey(entry.key);
}

/** Deduplicate uninstalled keys while unconditionally stripping any protected core app keys. */
export function sanitizeUninstalledApplications(
  value: unknown,
): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item || isCoreApplicationKey(item)) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

/** Record a non-core application key as uninstalled; core app keys are ignored. */
export function addUninstalledApplication(
  saved: readonly string[] | undefined,
  key: string,
): string[] {
  const current = sanitizeUninstalledApplications(saved) ?? [];
  if (!key || isCoreApplicationKey(key) || current.includes(key)) {
    return current;
  }
  return [...current, key];
}

/** Remove an application key from the uninstalled list when re-installing it. */
export function removeUninstalledApplication(
  saved: readonly string[] | undefined,
  key: string,
): string[] {
  const current = sanitizeUninstalledApplications(saved) ?? [];
  return current.filter((item) => item !== key);
}

/** Hide uninstalled optional built-ins from active surfaces while always preserving core and server-managed entries. */
export function filterInstalledApplications(
  entries: readonly ApplicationPresentationEntry[],
  uninstalledKeys: readonly string[] | undefined,
): ApplicationPresentationEntry[] {
  const hidden = new Set(sanitizeUninstalledApplications(uninstalledKeys) ?? []);
  if (!hidden.size) return [...entries];
  return entries.filter((entry) => {
    if (entry.kind !== "builtin" || isCoreApplicationKey(entry.key)) {
      return true;
    }
    return !hidden.has(entry.key);
  });
}

/** Return optional built-in applications that are currently uninstalled and eligible to re-install. */
export function uninstalledBuiltinApplications(
  allEntries: readonly ApplicationPresentationEntry[],
  uninstalledKeys: readonly string[] | undefined,
  options: Readonly<{ hasDesktopBrowser: boolean }>,
): ApplicationPresentationEntry[] {
  const hidden = new Set(sanitizeUninstalledApplications(uninstalledKeys) ?? []);
  if (!hidden.size) return [];
  return allEntries.filter((entry) => {
    if (entry.kind !== "builtin" || isCoreApplicationKey(entry.key)) {
      return false;
    }
    if (
      !options.hasDesktopBrowser &&
      entry.application.id === browserApplication.id
    ) {
      return false;
    }
    return hidden.has(entry.key);
  });
}
