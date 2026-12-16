import { useLayoutEffect, useRef, useState } from 'react';
import type { Artifact, Workspace } from '../../../../packages/core/src/model.js';
import { monitorApplication, objectsApplication, readerApplication } from '../../../../packages/core/src/applications.js';
import type { scopedStorage } from '../local-preferences.js';

type Owner =
  | { panel: 'monitor'; instanceId: string }
  | { panel: 'annotations'; instanceId: string; artifactId: string; revision: number | null };
type Instance = Workspace['applicationInstances'][number];
const key = 'inspector-panel-owner';

// Keep only an identity, never a rendered panel, an old client or its data.
// An owner must still be present in this principal's live application directory.
export function resolveInspectorOwner(state: Workspace, candidate: unknown): Owner | null {
  if (!candidate || typeof candidate !== 'object' || !('instanceId' in candidate) || !('panel' in candidate)) return null;
  const instance = state.applicationInstances.find(i => i.id === candidate.instanceId && i.status === 'open');
  if (!instance || !state.projects.some(p => p.id === instance.workspaceId && !p.deletedAt && !p.archivedAt)) return null;
  if (candidate.panel === 'monitor' && instance.applicationId === monitorApplication.id) {
    return { panel: 'monitor', instanceId: instance.id };
  }
  if (candidate.panel !== 'annotations' || !('artifactId' in candidate) || !('revision' in candidate) ||
    (instance.applicationId !== objectsApplication.id && instance.applicationId !== readerApplication.id) ||
    instance.state.artifactId !== candidate.artifactId) return null;
  const document = state.artifacts.find(a => a.projectId === instance.workspaceId && a.id === candidate.artifactId);
  if (!document) return null;
  const revision = candidate.revision;
  if (revision !== null && (typeof revision !== 'number' || !document.versions.some(v => v.revision === revision))) return null;
  return { panel: 'annotations', instanceId: instance.id, artifactId: document.id, revision };
}

export function useInspectorOwner({state, storage, foreground, instance, artifact, revision, standalone, onOpenMonitor}: {
  state?: Workspace; storage: ReturnType<typeof scopedStorage>; foreground: boolean;
  instance?: Instance; artifact?: Artifact; revision: number | null; standalone: boolean;
  onOpenMonitor(): void;
}) {
  const [previous, setPrevious] = useState<unknown>(() => storage.readLocal<unknown>(key, null));
  const retained = state ? resolveInspectorOwner(state, previous) : null;
  const monitor = foreground && instance?.applicationId === monitorApplication.id;
  const document = foreground && artifact && (standalone || instance?.applicationId === objectsApplication.id || instance?.applicationId === readerApplication.id) ? artifact : undefined;
  // Library routes without an application instance end when the document closes.
  const owner: Owner | null = monitor && instance ? {panel: 'monitor', instanceId: instance.id}
    : document ? instance && !standalone ? {panel: 'annotations', instanceId: instance.id, artifactId: document.id, revision} : null
    : retained;
  const signature = JSON.stringify(owner);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    if (!state) return;
    if (signature !== JSON.stringify(previous)) {
      setPrevious(owner);
      storage.writeLocal(key, owner);
      if (mounted.current && monitor && retained?.instanceId !== instance?.id) onOpenMonitor();
    }
    mounted.current = true;
  }, [state, signature, previous, owner, storage, monitor, retained, instance, onOpenMonitor]);
  return {
    panel: document ? 'annotations' as const : owner?.panel ?? null,
    document: document ?? (owner?.panel === 'annotations' ? state?.artifacts.find(a => a.id === owner.artifactId) : undefined),
    revision: document ? revision : owner?.panel === 'annotations' ? owner.revision : null,
    foregroundDocument: !!document,
  };
}

export type GenericInspectorOwner = "monitor" | "annotations" | `app:${string}`;

export function resolveGenericInspectorOwner(input: {
  readonly activeAppId?: string | null;
  readonly activeAppDeclaresInspector?: boolean;
  readonly preferredOwner?: GenericInspectorOwner | null;
  readonly monitorOpen: boolean;
  readonly annotationsAvailable: boolean;
  readonly annotationsOpen: boolean;
}): GenericInspectorOwner | null {
  const appOwner: GenericInspectorOwner | null =
    input.activeAppId && input.activeAppDeclaresInspector
      ? `app:${input.activeAppId}`
      : null;
  if (input.preferredOwner === "monitor" && input.monitorOpen) return "monitor";
  if (
    input.preferredOwner === "annotations" &&
    input.annotationsAvailable &&
    input.annotationsOpen
  ) {
    return "annotations";
  }
  if (
    input.preferredOwner &&
    input.preferredOwner === appOwner &&
    appOwner !== null
  ) {
    return appOwner;
  }
  if (input.annotationsAvailable && input.annotationsOpen) return "annotations";
  if (appOwner) return appOwner;
  if (input.monitorOpen) return "monitor";
  return null;
}
