import { z } from "zod";
import {
  parseCognitiveAppViewRequest,
  type CognitiveAppViewRequestMap,
} from "../../../../packages/core/src/cognitive-app-view-api.js";
import { scopedStorage } from "../local-preferences.js";

const STORAGE_KEY = "cognitive-app-views:v1";
const MAX_RUNNING_COGNITIVE_VIEWS = 50;

const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const appIdSchema = z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/);
const versionSchema = z
  .string()
  .max(100)
  .regex(/^\d+\.\d+\.\d+$/);
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const timestampSchema = z.string().max(64).pipe(z.iso.datetime());

const localCognitiveViewSlotSchema = z
  .object({
    projectId: idSchema,
    appId: appIdSchema,
    version: versionSchema,
    expectedDefinitionHash: hashSchema,
  })
  .strict();

const localRunningCognitiveViewSchema = z
  .object({
    key: z.string().min(1).max(300),
    slot: localCognitiveViewSlotSchema,
    openedAt: timestampSchema,
    enteredFromDeskLauncher: z.boolean().optional(),
  })
  .strict();

const localRunningCognitiveViewsStoreSchema = z
  .object({
    version: z.literal(1),
    views: z
      .array(localRunningCognitiveViewSchema)
      .max(MAX_RUNNING_COGNITIVE_VIEWS),
  })
  .strict();

export type LocalRunningCognitiveViewSlot = Readonly<
  CognitiveAppViewRequestMap["locate"]
>;

export type LocalRunningCognitiveView = Readonly<{
  key: string;
  slot: LocalRunningCognitiveViewSlot;
  openedAt: string;
  enteredFromDeskLauncher?: boolean;
}>;

type LocalRunningCognitiveViewsStore = z.infer<
  typeof localRunningCognitiveViewsStoreSchema
>;

const memoryFallback = new Map<string, LocalRunningCognitiveView[]>();

export function cognitiveEntryKeyForSlot(
  slot: Pick<
    LocalRunningCognitiveViewSlot,
    "appId" | "version" | "expectedDefinitionHash"
  >,
): string {
  return `cognitive:${slot.appId}@${slot.version}#${slot.expectedDefinitionHash}`;
}

export function sameCognitiveViewSlot(
  a: LocalRunningCognitiveViewSlot,
  b: LocalRunningCognitiveViewSlot,
): boolean {
  return (
    a.projectId === b.projectId &&
    a.appId === b.appId &&
    a.version === b.version &&
    a.expectedDefinitionHash === b.expectedDefinitionHash
  );
}

function normalizeViews(
  views: readonly LocalRunningCognitiveView[],
): LocalRunningCognitiveView[] {
  const result: LocalRunningCognitiveView[] = [];
  const seen = new Set<string>();
  for (const view of views) {
    const expectedKey = cognitiveEntryKeyForSlot(view.slot);
    if (view.key !== expectedKey || seen.has(expectedKey)) continue;
    seen.add(expectedKey);
    result.push({
      key: expectedKey,
      slot: {
        projectId: view.slot.projectId,
        appId: view.slot.appId,
        version: view.slot.version,
        expectedDefinitionHash: view.slot.expectedDefinitionHash,
      },
      openedAt: view.openedAt,
      ...(typeof view.enteredFromDeskLauncher === "boolean"
        ? { enteredFromDeskLauncher: view.enteredFromDeskLauncher }
        : {}),
    });
  }
  return result.slice(-MAX_RUNNING_COGNITIVE_VIEWS);
}

function cloneViews(
  views: readonly LocalRunningCognitiveView[],
): LocalRunningCognitiveView[] {
  return views.map((view) => ({
    key: view.key,
    slot: { ...view.slot },
    openedAt: view.openedAt,
    ...(view.enteredFromDeskLauncher !== undefined
      ? { enteredFromDeskLauncher: view.enteredFromDeskLauncher }
      : {}),
  }));
}

function writeStore(
  scope: string,
  views: readonly LocalRunningCognitiveView[],
): LocalRunningCognitiveView[] {
  const normalized = normalizeViews(views);
  const payload: LocalRunningCognitiveViewsStore = {
    version: 1,
    views: normalized,
  };
  try {
    if (typeof localStorage === "undefined") {
      throw new Error("localStorage unavailable");
    }
    scopedStorage(scope).writeLocal(STORAGE_KEY, payload);
    memoryFallback.delete(scope);
  } catch {
    memoryFallback.set(scope, cloneViews(normalized));
  }
  return cloneViews(normalized);
}

/** Read device-local presentation slots for open cognitive app views.
 * Never stores HTML, business payloads, permissions, revisions, or credentials. */
export function readLocalRunningCognitiveViews(
  scope: string,
): LocalRunningCognitiveView[] {
  if (typeof localStorage !== "undefined" && !memoryFallback.has(scope)) {
    const raw = scopedStorage(scope).readLocal<unknown>(STORAGE_KEY, null);
    if (raw === null) return [];
    const parsed = localRunningCognitiveViewsStoreSchema.safeParse(raw);
    if (!parsed.success) return [];
    return cloneViews(normalizeViews(parsed.data.views));
  }
  const fallback = memoryFallback.get(scope);
  return fallback ? cloneViews(normalizeViews(fallback)) : [];
}

export function recordLocalRunningCognitiveView(
  scope: string,
  rawSlot: LocalRunningCognitiveViewSlot,
  options: { now?: string; enteredFromDeskLauncher?: boolean } = {},
): LocalRunningCognitiveView[] {
  const slot = parseCognitiveAppViewRequest("locate", rawSlot);
  const key = cognitiveEntryKeyForSlot(slot);
  const now = options.now ?? new Date().toISOString();
  const current = readLocalRunningCognitiveViews(scope);
  const index = current.findIndex((view) => view.key === key);
  if (index >= 0) {
    const existing = current[index]!;
    const enteredFromDeskLauncher =
      options.enteredFromDeskLauncher !== undefined
        ? options.enteredFromDeskLauncher
        : existing.enteredFromDeskLauncher;
    const next = [...current];
    next[index] = {
      key,
      slot,
      openedAt: now,
      ...(enteredFromDeskLauncher !== undefined
        ? { enteredFromDeskLauncher }
        : {}),
    };
    return writeStore(scope, next);
  }
  const nextEntry: LocalRunningCognitiveView = {
    key,
    slot,
    openedAt: now,
    ...(options.enteredFromDeskLauncher !== undefined
      ? { enteredFromDeskLauncher: options.enteredFromDeskLauncher }
      : {}),
  };
  return writeStore(scope, [...current, nextEntry]);
}

export function removeLocalRunningCognitiveView(
  scope: string,
  key: string,
): LocalRunningCognitiveView[] {
  const current = readLocalRunningCognitiveViews(scope);
  const next = current.filter((view) => view.key !== key);
  if (next.length === current.length) return current;
  return writeStore(scope, next);
}
