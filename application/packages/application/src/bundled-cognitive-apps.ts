import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PlatformActor, PlatformStore } from "../../platform/src/store.js";
import type { CognitiveAppService } from "./cognitive-app-service.js";
import type { UiPackageService } from "./ui-package-service.js";
import type { CognitiveAppManagedBindings } from "./cognitive-app-bindings.js";
import {
  installCognitiveAppPackage,
  prepareCognitiveAppPackage,
  type PreparedCognitiveAppPackage,
} from "./cognitive-app-package-installer.js";

export const DEFAULT_BUNDLED_COGNITIVE_APP_FILES = [
  "io.morphz.sharing.morphzapp.json",
  "io.morphz.reader.morphzapp.json",
] as const;

export type BundledCognitiveAppsOption = "default" | false | readonly string[];

const DEV_FALLBACK_PATHS: Readonly<Record<string, string>> = {
  "io.morphz.sharing.morphzapp.json":
    "apps/sharing-sdk-app/dist/io.morphz.sharing.morphzapp.json",
  "io.morphz.reader.morphzapp.json":
    "apps/reader-sdk-app/dist/io.morphz.reader.morphzapp.json",
};

function applicationRootFromModule(): string {
  const self = fileURLToPath(import.meta.url).replaceAll("\\", "/");
  // Compiled: <appRoot>/dist/service/packages/application/src/bundled-cognitive-apps.js
  // Source:   <appRoot>/packages/application/src/bundled-cognitive-apps.ts
  if (self.includes("/dist/service/")) {
    return resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));
  }
  return resolve(fileURLToPath(new URL("../../../", import.meta.url)));
}

export function resolveDefaultBundledCognitiveAppPaths(
  appRoot = applicationRootFromModule(),
): string[] {
  const resolved: string[] = [];
  for (const fileName of DEFAULT_BUNDLED_COGNITIVE_APP_FILES) {
    const primary = resolve(appRoot, "dist", "bundled-apps", fileName);
    if (existsSync(primary)) {
      resolved.push(primary);
      continue;
    }
    const devFallback = DEV_FALLBACK_PATHS[fileName];
    if (devFallback) {
      const fallbackPath = resolve(appRoot, devFallback);
      if (existsSync(fallbackPath)) {
        resolved.push(fallbackPath);
        continue;
      }
    }
    resolved.push(primary);
  }
  return resolved;
}

const packageCache = new Map<string, PreparedCognitiveAppPackage>();
const missingWarned = new Set<string>();

export function loadBundledCognitiveAppPackages(
  option: BundledCognitiveAppsOption | undefined,
  appRoot?: string,
): PreparedCognitiveAppPackage[] {
  if (!option) return [];
  const paths =
    option === "default"
      ? resolveDefaultBundledCognitiveAppPaths(appRoot)
      : [...option];
  const packages: PreparedCognitiveAppPackage[] = [];
  for (const filePath of paths) {
    const cached = packageCache.get(filePath);
    if (cached) {
      packages.push(cached);
      continue;
    }
    if (!existsSync(filePath)) {
      if (!missingWarned.has(filePath)) {
        missingWarned.add(filePath);
        console.warn(
          `[bundled-cognitive-apps] Package not found, skipping default provisioning: ${filePath}`,
        );
      }
      continue;
    }
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      const prepared = prepareCognitiveAppPackage(raw);
      packageCache.set(filePath, prepared);
      packages.push(prepared);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[bundled-cognitive-apps] Failed to parse bundled package ${filePath}: ${message}`,
      );
    }
  }
  return packages;
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function createBundledCognitiveAppProvisioner(options: {
  tenantId: string;
  platform: PlatformStore;
  cognitiveAppsService: CognitiveAppService;
  uiPackages?: UiPackageService;
  managedBindings?: CognitiveAppManagedBindings;
  packages: readonly PreparedCognitiveAppPackage[];
}) {
  const {
    tenantId,
    platform,
    cognitiveAppsService,
    uiPackages,
    managedBindings,
    packages,
  } = options;
  const checked = new Set<string>();
  const inFlight = new Map<string, Promise<void>>();

  async function ensureForActor(
    actor: PlatformActor,
    principalId: string,
  ): Promise<void> {
    if (
      !packages.length ||
      !principalId ||
      principalId.startsWith("collab_") ||
      principalId.startsWith("shmem_")
    ) {
      return;
    }
    const key = `${tenantId}\0${principalId}`;
    if (checked.has(key)) return;
    const pending = inFlight.get(key);
    if (pending) return pending;

    const task = (async () => {
      let hadTransientError = false;
      for (const prepared of packages) {
        const appId = prepared.parsedManifest.id;
        const version = prepared.parsedManifest.version;
        try {
          const state = await platform.cognitiveAppProvisioningState(actor, {
            appId,
            version,
          });
          if (state.registered || state.hasGrantHistory) {
            continue;
          }
          const olderVersions = state.otherRegisteredVersions.filter(
            (item) => compareSemver(item.version, version) < 0,
          );
          if (
            state.otherRegisteredVersions.length === 0 &&
            state.hasAnyGrantHistory
          ) {
            // User previously uninstalled this bundled app; never resurrect it on upgrade.
            continue;
          }
          if (olderVersions.length === 0 && state.otherRegisteredVersions.length > 0) {
            // A newer version is already registered for this principal.
            continue;
          }
          if (state.installedVersionHash === null) {
            await installCognitiveAppPackage({
              platform,
              cognitiveAppsService,
              ...(uiPackages ? { uiPackages } : {}),
              ...(managedBindings ? { managedBindings, tenantId } : {}),
              actor,
              prepared,
              mode: "install",
            });
          } else if (
            prepared.definitionHash &&
            state.installedVersionHash === prepared.definitionHash
          ) {
            await installCognitiveAppPackage({
              platform,
              cognitiveAppsService,
              ...(managedBindings ? { managedBindings, tenantId } : {}),
              actor,
              prepared,
              mode: "register-installed",
            });
          } else {
            console.warn(
              `[bundled-cognitive-apps] Skipping ${appId}@${version}: existing installed version hash differs from bundled package.`,
            );
            continue;
          }
          if (olderVersions.length > 0) {
            const allDisabled = olderVersions.every(
              (item) => item.grantState === "disabled",
            );
            if (allDisabled) {
              await cognitiveAppsService.grant(actor, {
                appId,
                version,
                expectedRevision: 1,
                state: "disabled",
              });
            }
            for (const old of olderVersions) {
              await cognitiveAppsService.uninstall(actor, {
                commandId: randomUUID(),
                appId,
                version: old.version,
                expectedDefinitionHash: old.definitionHash,
              });
            }
          }
        } catch (error) {
          hadTransientError = true;
          const message = error instanceof Error ? error.message : String(error);
          console.warn(
            `[bundled-cognitive-apps] Failed to provision ${appId}@${version} for ${principalId}: ${message}`,
          );
        }
      }
      if (!hadTransientError) {
        checked.add(key);
      }
    })();

    inFlight.set(key, task);
    try {
      await task;
    } finally {
      if (inFlight.get(key) === task) {
        inFlight.delete(key);
      }
    }
  }

  return { ensureForActor };
}
