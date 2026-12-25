import { z } from "zod";
import {
  applicationInstanceSchema,
  browserApplication,
  routineApplication,
  cognitionApplication,
  codeApplication,
  collaboratorsApplication,
  keychainApplication,
  monitorApplication,
  objectsApplication,
  parseApplicationViewState,
  readerApplication,
  scriptStudioApplication,
  terminalApplication,
  writingApplication,
  type ApplicationInstance,
} from "../../../../packages/core/src/applications.js";
import { t } from "../i18n/index.js";
import { scopedStorage } from "../local-preferences.js";

const STORAGE_KEY = "builtin-app-views:v1";
const MAX_LOCAL_INSTANCES = 100;
const MAX_SERVER_RECORDS = 200;

const builtinApplications = [
  objectsApplication,
  browserApplication,
  writingApplication,
  terminalApplication,
  monitorApplication,
  routineApplication,
  cognitionApplication,
  codeApplication,
  collaboratorsApplication,
  keychainApplication,
  readerApplication,
  scriptStudioApplication,
] as const;

const builtinApplicationVersions = new Map<string, string>(
  builtinApplications.map((app) => [app.id, app.version]),
);

const dismissedServerRecordSchema = z
  .object({
    revision: z.number().int().positive(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

const serverOverrideRecordSchema = z
  .object({
    serverRevision: z.number().int().positive(),
    serverUpdatedAt: z.iso.datetime(),
    instance: applicationInstanceSchema,
  })
  .strict();

const localBuiltinAppViewsStoreSchema = z
  .object({
    version: z.literal(1),
    instances: z.array(applicationInstanceSchema).max(MAX_LOCAL_INSTANCES),
    dismissedServer: z.record(z.string(), dismissedServerRecordSchema),
    serverOverrides: z.record(z.string(), serverOverrideRecordSchema),
  })
  .strict();

export type DismissedServerRecord = z.infer<typeof dismissedServerRecordSchema>;
export type ServerOverrideRecord = z.infer<typeof serverOverrideRecordSchema>;
export type LocalBuiltinAppViewsStore = z.infer<
  typeof localBuiltinAppViewsStoreSchema
>;

const emptyStore = (): LocalBuiltinAppViewsStore => ({
  version: 1,
  instances: [],
  dismissedServer: {},
  serverOverrides: {},
});

const memoryFallback = new Map<string, LocalBuiltinAppViewsStore>();

function cloneStore(
  store: LocalBuiltinAppViewsStore,
): LocalBuiltinAppViewsStore {
  return structuredClone(store);
}

function pruneRecord<T>(
  record: Record<string, T>,
  limit: number,
  timestampOf: (entry: T) => string,
): Record<string, T> {
  const entries = Object.entries(record);
  if (entries.length <= limit) return { ...record };
  entries.sort((a, b) => timestampOf(a[1]).localeCompare(timestampOf(b[1])));
  return Object.fromEntries(entries.slice(entries.length - limit));
}

function normalizeStore(
  store: LocalBuiltinAppViewsStore,
): LocalBuiltinAppViewsStore {
  return {
    version: 1,
    instances: store.instances.slice(-MAX_LOCAL_INSTANCES),
    dismissedServer: pruneRecord(
      store.dismissedServer,
      MAX_SERVER_RECORDS,
      (entry) => entry.updatedAt,
    ),
    serverOverrides: pruneRecord(
      store.serverOverrides,
      MAX_SERVER_RECORDS,
      (entry) => entry.serverUpdatedAt,
    ),
  };
}

function slotKeyOf(
  value: Pick<
    ApplicationInstance,
    "workspaceId" | "applicationId" | "applicationVersion"
  >,
): string {
  return `${value.workspaceId}\0${value.applicationId}\0${value.applicationVersion}`;
}

export function isBuiltinViewApplication(
  applicationId: string,
  applicationVersion?: string,
): boolean {
  const expected = builtinApplicationVersions.get(applicationId);
  if (!expected) return false;
  return applicationVersion === undefined || applicationVersion === expected;
}

export function isLocalBuiltinViewId(id: string): boolean {
  return id.startsWith("local-view:");
}

export function readLocalBuiltinAppViews(
  scope: string,
): LocalBuiltinAppViewsStore {
  if (typeof localStorage !== "undefined" && !memoryFallback.has(scope)) {
    const raw = scopedStorage(scope).readLocal<unknown>(STORAGE_KEY, null);
    if (raw === null) return emptyStore();
    const parsed = localBuiltinAppViewsStoreSchema.safeParse(raw);
    if (parsed.success) {
      const store = normalizeStore(parsed.data);
      // Only the builtin identity changes. Preserve view IDs, hidden views,
      // pending local overrides, and every user-authored state field verbatim.
      let migrated = false;
      for (const instance of [
        ...store.instances,
        ...Object.values(store.serverOverrides).map((entry) => entry.instance),
      ]) {
        if (instance.applicationId === "morphz.automations" &&
            instance.applicationVersion === routineApplication.version) {
          instance.applicationId = routineApplication.id;
          migrated = true;
        }
      }
      if (migrated) writeLocalBuiltinAppViews(scope, store);
      return cloneStore(store);
    }
    return emptyStore();
  }
  const fallback = memoryFallback.get(scope);
  return fallback ? cloneStore(normalizeStore(fallback)) : emptyStore();
}

export function writeLocalBuiltinAppViews(
  scope: string,
  store: LocalBuiltinAppViewsStore,
): void {
  const normalized = normalizeStore(store);
  try {
    if (typeof localStorage === "undefined")
      throw new Error("localStorage unavailable");
    scopedStorage(scope).writeLocal(STORAGE_KEY, normalized);
    memoryFallback.delete(scope);
  } catch {
    memoryFallback.set(scope, cloneStore(normalized));
  }
}

export function launchLocalBuiltinAppView(params: {
  scope: string;
  currentInstances: readonly ApplicationInstance[];
  workspaceId: string;
  applicationId: string;
  applicationVersion: string;
  state: Record<string, unknown>;
  now?: string;
}): ApplicationInstance {
  const {
    scope,
    currentInstances,
    workspaceId,
    applicationId,
    applicationVersion,
    state,
    now = new Date().toISOString(),
  } = params;
  if (!isBuiltinViewApplication(applicationId, applicationVersion))
    throw new Error(t("common_data.localBuiltinView.openUnsupported"));
  const parsedState = parseApplicationViewState(applicationId, state);
  const store = readLocalBuiltinAppViews(scope);
  const existing =
    currentInstances.find(
      (item) =>
        item.status === "open" &&
        item.workspaceId === workspaceId &&
        item.applicationId === applicationId &&
        item.applicationVersion === applicationVersion,
    ) ??
    store.instances.find(
      (item) =>
        item.status === "open" &&
        item.workspaceId === workspaceId &&
        item.applicationId === applicationId &&
        item.applicationVersion === applicationVersion,
    );
  if (existing) {
    const mergedState = parseApplicationViewState(applicationId, {
      ...(applicationId === readerApplication.id &&
      Object.hasOwn(parsedState, "artifactId")
        ? {}
        : existing.state),
      ...parsedState,
    });
    if (JSON.stringify(mergedState) === JSON.stringify(existing.state)) {
      let dirty = false;
      if (isLocalBuiltinViewId(existing.id)) {
        const index = store.instances.findIndex((item) => item.id === existing.id);
        if (index === -1) {
          store.instances.push(existing);
          dirty = true;
        }
      } else if (store.dismissedServer[existing.id]) {
        delete store.dismissedServer[existing.id];
        dirty = true;
      }
      if (dirty) writeLocalBuiltinAppViews(scope, store);
      return existing;
    }
    const updated: ApplicationInstance = {
      ...existing,
      revision: existing.revision + 1,
      state: mergedState,
      status: "open",
      updatedAt: now,
    };
    if (isLocalBuiltinViewId(existing.id)) {
      const index = store.instances.findIndex((item) => item.id === existing.id);
      if (index >= 0) store.instances[index] = updated;
      else store.instances.push(updated);
    } else {
      const prior = store.serverOverrides[existing.id];
      store.serverOverrides[existing.id] = {
        serverRevision: prior?.serverRevision ?? existing.revision,
        serverUpdatedAt: prior?.serverUpdatedAt ?? existing.updatedAt,
        instance: updated,
      };
      delete store.dismissedServer[existing.id];
    }
    writeLocalBuiltinAppViews(scope, store);
    return updated;
  }

  const openIds = new Set<string>();
  for (const item of currentInstances)
    if (item.status === "open") openIds.add(item.id);
  for (const item of store.instances)
    if (item.status === "open") openIds.add(item.id);
  if (openIds.size >= MAX_LOCAL_INSTANCES)
    throw new Error(t("common_data.localBuiltinView.limitReached"));

  const created: ApplicationInstance = {
    id: `local-view:${crypto.randomUUID()}`,
    workspaceId,
    applicationId,
    applicationVersion,
    revision: 1,
    state: parsedState,
    status: "open",
    createdAt: now,
    updatedAt: now,
  };
  store.instances.push(created);
  writeLocalBuiltinAppViews(scope, store);
  return created;
}

export function saveLocalBuiltinAppView(params: {
  scope: string;
  instance: ApplicationInstance;
  expectedRevision: number;
  state: Record<string, unknown>;
  now?: string;
}): ApplicationInstance {
  const {
    scope,
    instance,
    expectedRevision,
    state,
    now = new Date().toISOString(),
  } = params;
  if (
    !isBuiltinViewApplication(
      instance.applicationId,
      instance.applicationVersion,
    )
  )
    throw new Error(t("common_data.localBuiltinView.saveUnsupported"));
  if (instance.revision !== expectedRevision)
    throw new Error(t("common_data.appView.changed"));
  const parsedState = parseApplicationViewState(instance.applicationId, state);
  const store = readLocalBuiltinAppViews(scope);
  const updated: ApplicationInstance = {
    ...instance,
    revision: instance.revision + 1,
    state: parsedState,
    updatedAt: now,
  };
  if (isLocalBuiltinViewId(instance.id)) {
    const index = store.instances.findIndex((item) => item.id === instance.id);
    if (index >= 0) store.instances[index] = updated;
    else store.instances.push(updated);
  } else {
    const prior = store.serverOverrides[instance.id];
    store.serverOverrides[instance.id] = {
      serverRevision: prior?.serverRevision ?? instance.revision,
      serverUpdatedAt: prior?.serverUpdatedAt ?? instance.updatedAt,
      instance: updated,
    };
  }
  writeLocalBuiltinAppViews(scope, store);
  return updated;
}

export function closeLocalBuiltinAppView(params: {
  scope: string;
  instance: ApplicationInstance;
  expectedRevision: number;
  now?: string;
}): ApplicationInstance {
  const {
    scope,
    instance,
    expectedRevision,
    now = new Date().toISOString(),
  } = params;
  if (
    !isBuiltinViewApplication(
      instance.applicationId,
      instance.applicationVersion,
    )
  )
    throw new Error(t("common_data.localBuiltinView.closeUnsupported"));
  if (instance.revision !== expectedRevision)
    throw new Error(t("common_data.appView.changed"));
  const store = readLocalBuiltinAppViews(scope);
  if (isLocalBuiltinViewId(instance.id)) {
    store.instances = store.instances.filter((item) => item.id !== instance.id);
  } else {
    const prior = store.serverOverrides[instance.id];
    store.dismissedServer[instance.id] = {
      revision: prior?.serverRevision ?? instance.revision,
      updatedAt: prior?.serverUpdatedAt ?? instance.updatedAt,
    };
    delete store.serverOverrides[instance.id];
  }
  writeLocalBuiltinAppViews(scope, store);
  return {
    ...instance,
    revision: instance.revision + 1,
    status: "closed",
    updatedAt: now,
  };
}

export function mergeWithLocalBuiltinAppViews(params: {
  scope: string;
  serverInstances: readonly ApplicationInstance[];
  activeProjectIds?: ReadonlySet<string>;
}): ApplicationInstance[] {
  const { scope, serverInstances, activeProjectIds } = params;
  const store = readLocalBuiltinAppViews(scope);
  let storeChanged = false;

  const serverIdSet = new Set(serverInstances.map((item) => item.id));
  for (const id of Object.keys(store.dismissedServer)) {
    if (!serverIdSet.has(id)) {
      delete store.dismissedServer[id];
      storeChanged = true;
    }
  }
  for (const id of Object.keys(store.serverOverrides)) {
    if (!serverIdSet.has(id)) {
      delete store.serverOverrides[id];
      storeChanged = true;
    }
  }

  const result: ApplicationInstance[] = [];
  const serverBuiltinBySlot = new Map<string, ApplicationInstance>();

  for (const srv of serverInstances) {
    if (activeProjectIds && !activeProjectIds.has(srv.workspaceId)) continue;
    if (!isBuiltinViewApplication(srv.applicationId, srv.applicationVersion)) {
      result.push(srv);
      continue;
    }
    const dismissed = store.dismissedServer[srv.id];
    if (dismissed) {
      if (
        srv.revision <= dismissed.revision &&
        srv.updatedAt <= dismissed.updatedAt
      ) {
        continue;
      }
      delete store.dismissedServer[srv.id];
      storeChanged = true;
    }
    const override = store.serverOverrides[srv.id];
    let chosen = srv;
    if (override) {
      if (
        srv.revision <= override.serverRevision &&
        srv.updatedAt <= override.serverUpdatedAt
      ) {
        chosen = override.instance;
      } else {
        delete store.serverOverrides[srv.id];
        storeChanged = true;
      }
    }
    const slotKey = slotKeyOf(chosen);
    const existingSlot = serverBuiltinBySlot.get(slotKey);
    if (!existingSlot || chosen.updatedAt >= existingSlot.updatedAt) {
      serverBuiltinBySlot.set(slotKey, chosen);
    }
  }

  const keptLocal: ApplicationInstance[] = [];
  const keptSlotIndex = new Map<string, number>();

  for (const local of store.instances) {
    if (local.status !== "open") {
      storeChanged = true;
      continue;
    }
    if (activeProjectIds && !activeProjectIds.has(local.workspaceId)) {
      keptLocal.push(local);
      continue;
    }
    const slotKey = slotKeyOf(local);
    const srvChosen = serverBuiltinBySlot.get(slotKey);
    if (srvChosen) {
      if (srvChosen.updatedAt >= local.updatedAt) {
        storeChanged = true;
        continue;
      }
      serverBuiltinBySlot.delete(slotKey);
    }
    const priorIndex = keptSlotIndex.get(slotKey);
    if (priorIndex !== undefined) {
      const prior = keptLocal[priorIndex]!;
      if (local.updatedAt >= prior.updatedAt) {
        keptLocal[priorIndex] = local;
      }
      storeChanged = true;
      continue;
    }
    const nextIndex = keptLocal.length;
    keptSlotIndex.set(slotKey, nextIndex);
    keptLocal.push(local);
  }

  for (const local of keptLocal) {
    if (activeProjectIds && !activeProjectIds.has(local.workspaceId)) continue;
    result.push(local);
  }
  for (const srvChosen of serverBuiltinBySlot.values()) {
    result.push(srvChosen);
  }

  if (storeChanged) {
    writeLocalBuiltinAppViews(scope, { ...store, instances: keptLocal });
  }

  result.sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
  return result;
}
