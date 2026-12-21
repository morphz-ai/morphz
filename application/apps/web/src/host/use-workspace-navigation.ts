import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  isContentArtifact,
  spaceKind,
  type Workspace,
} from "../../../../packages/core/src/model.js";
import {
  objectsApplication,
  browserApplication,
  readerApplication,
  scriptStudioApplication,
  type ApplicationCatalogEntry,
  type ApplicationInstance,
} from "../../../../packages/core/src/applications.js";
import { contentText } from "../../../../packages/core/src/retrieval.js";
import type {
  ReaderTarget,
  ReadingLocation,
} from "../../../../packages/core/src/reader.js";
import type { LocalFileView } from "../../../../packages/core/src/local-files.js";
import type { ScriptLocation } from "../../../../packages/core/src/script-delivery.js";
import type { WorkspaceClient } from "../client.js";
import type { ExchangePreferences } from "./use-exchange-controller.js";
import type { CognitiveNavigationLocation } from "./cognitive-navigation-location.js";
import type {
  WorkSurfacePreferences,
  deriveWorkSurface,
} from "./work-surface.js";
import { t } from "../i18n/index.js";

export type NavigationPreferences = WorkSurfacePreferences &
  ExchangePreferences & {
    artifactRevision: number | null;
    artifactPage?: number | null;
    readerMode?: boolean;
    readingTarget?: ReaderTarget | null;
    scriptLocation?:
      | (ScriptLocation & { requestId: string; view?: "library" | "editor" })
      | null;
    collaboration: boolean;
    subjectOpen: boolean;
    localFile?: { projectId: string; reference: LocalFileView["reference"] };
    localDocument?: {
      localDocId: string;
      path: string;
      entryKind: "file" | "directory";
      title?: string;
      selectedChildPath?: string;
    } | null;
    cognitiveLocation?: CognitiveNavigationLocation | null;
  };
export type NavigationPlace = Pick<
  NavigationPreferences,
  | "view"
  | "projectId"
  | "projectOpen"
  | "artifactId"
  | "artifactRevision"
  | "artifactPage"
  | "readerMode"
  | "applications"
  | "scriptLocation"
  | "cognitiveLocation"
  | "localDocument"
>;
type NavigationTrail = { places: NavigationPlace[]; index: number };
export type PreferenceWriter<P> = (
  update: (previous: P) => P,
  failure: "settings" | "position",
) => void;
// A current authorized projection witness, not an identity authority or cache.
export type CurrentDestination = (
  projection: NonNullable<ReturnType<WorkspaceClient["getSnapshot"]>>,
) => boolean;

export function isNavigationPreferenceChange(
  change: Partial<NavigationPreferences>,
) {
  return (
    "view" in change ||
    "projectId" in change ||
    "artifactId" in change ||
    "applications" in change ||
    "scriptLocation" in change ||
    "cognitiveLocation" in change ||
    "localDocument" in change ||
    "selectedConversations" in change
  );
}

/** The original preference patch, including presence-based resets and the
 * four explicitly merged maps. It retains all unrelated preference fields. */
export function mergeNavigationPreferences<P extends NavigationPreferences>(
  previous: P,
  change: Partial<P>,
): P {
  return {
    ...previous,
    ...(previous.cognitiveLocation !== undefined &&
    ("view" in change ||
      "projectId" in change ||
      "artifactId" in change ||
      "applications" in change ||
      "scriptLocation" in change ||
      "selectedConversations" in change)
      ? { cognitiveLocation: null }
      : {}),
    ...(change.cognitiveLocation
      ? {
          artifactId: null,
          artifactRevision: null,
          artifactPage: null,
          readerMode: false,
          readingTarget: null,
          scriptLocation: null,
          localFile: undefined,
        }
      : {}),
    ...("view" in change ||
    "projectId" in change ||
    "selectedConversations" in change ||
    typeof change.artifactId === "string"
      ? { scriptLocation: null }
      : {}),
    ...("view" in change ||
    "projectId" in change ||
    "artifactId" in change ||
    "applications" in change ||
    "selectedConversations" in change
      ? { localFile: undefined, localDocument: null }
      : {}),
    ...(change.localDocument
      ? {
          artifactId: null,
          artifactRevision: null,
          artifactPage: null,
          readerMode: false,
          readingTarget: null,
          scriptLocation: null,
          cognitiveLocation: null,
          localFile: undefined,
        }
      : {}),
    ...("artifactId" in change ? { artifactRevision: null } : {}),
    ...change,
    ...(change.collaboration === true ? { subjectOpen: false } : {}),
    ...(change.selectedConversations
      ? {
          selectedConversations: {
            ...previous.selectedConversations,
            ...change.selectedConversations,
          },
        }
      : {}),
    ...(change.interactions
      ? { interactions: { ...previous.interactions, ...change.interactions } }
      : {}),
    ...(change.exchangeViews
      ? {
          exchangeViews: { ...previous.exchangeViews, ...change.exchangeViews },
        }
      : {}),
    ...(change.pinnedInputs
      ? { pinnedInputs: { ...previous.pinnedInputs, ...change.pinnedInputs } }
      : {}),
    ...(change.exchangeHeights
      ? {
          exchangeHeights: {
            ...previous.exchangeHeights,
            ...change.exchangeHeights,
          },
        }
      : {}),
  };
}

/** The existing in-memory trail: a new branch drops forward places and keeps
 * at most 100. This is not a second persisted route or an undo snapshot. */
export function appendNavigationPlace(
  current: NavigationTrail,
  place: NavigationPlace,
  placeKey: string,
): boolean {
  if (JSON.stringify(current.places[current.index]) === placeKey) return false;
  current.places = [...current.places.slice(0, current.index + 1), place].slice(
    -100,
  );
  current.index = current.places.length - 1;
  return true;
}

/** Only navigation lifecycle state. No effects, commands, persistence, latest
 * snapshots or second WorkSurface are created during this hook's render. */
export function useWorkspaceNavigationState() {
  const [openingObject, setOpeningObject] = useState(false);
  const [restoredPlace, setRestoredPlace] = useState<NavigationPlace | null>(
    null,
  );
  const trail = useRef<NavigationTrail>({ places: [], index: -1 });
  const [trailVersion, setTrailVersion] = useState(0);
  const restoring = useRef(false);
  const [websiteIntent, setWebsiteIntent] = useState<string | null>(null);
  const navigationGeneration = useRef(0);

  function beginIntent() {
    return ++navigationGeneration.current;
  }
  function beginOpen() {
    const generation = beginIntent();
    setOpeningObject(true);
    return generation;
  }
  function isCurrent(generation: number) {
    return generation === navigationGeneration.current;
  }
  function finishOpen(generation: number) {
    if (isCurrent(generation)) setOpeningObject(false);
  }
  function resetPreferenceNavigation() {
    setRestoredPlace(null);
    setOpeningObject(false);
  }
  function recordPlace(place: NavigationPlace, placeKey: string) {
    if (openingObject) return;
    if (restoring.current) {
      restoring.current = false;
      return;
    }
    if (appendNavigationPlace(trail.current, place, placeKey))
      setTrailVersion((v) => v + 1);
  }
  function restorePlace(
    current: NavigationTrail,
    index: number,
    next: NavigationPlace,
    commitPreferences: () => void,
  ) {
    current.index = index;
    restoring.current = true;
    setRestoredPlace(next);
    commitPreferences();
    setTrailVersion((v) => v + 1);
  }
  return {
    navigationGeneration,
    openingObject,
    restoredPlace,
    trail,
    trailVersion,
    websiteIntent,
    beginIntent,
    beginOpen,
    isCurrent,
    finishOpen,
    resetPreferenceNavigation,
    setExplicitWebsiteIntent: setWebsiteIntent,
    recordPlace,
    restorePlace,
  };
}
export type NavigationOwner = ReturnType<typeof useWorkspaceNavigationState>;
type NavigationSurface = Pick<
  ReturnType<typeof deriveWorkSurface>,
  "project" | "applicationWorkspaceOpen" | "exchangeKey" | "activeInstance"
>;
type NavigationClient = Pick<
  WorkspaceClient,
  | "resolveArtifact"
  | "resolveScriptLocation"
  | "execute"
  | "boot"
  | "contentCatalog"
  | "resolveCatalogContent"
>;
type ApplicationReceipt = Awaited<ReturnType<NavigationClient["execute"]>>;
/** One command's changing intent witness, not a persisted navigation queue. */
export type NavigationIntent = { generation: number };
type Continuation<P> = {
  isActive(): boolean;
  currentProjection(): ReturnType<WorkspaceClient["getSnapshot"]>;
  captureCommit(): CurrentDestination;
  prefer(
    change: Partial<P>,
    intent: NavigationIntent,
    destination: CurrentDestination,
  ): void;
  writePreferences(
    update: (previous: P) => P,
    failure: "settings" | "position",
    destination: CurrentDestination,
  ): void;
  recordContentVisit(id: string, destination: CurrentDestination): void;
};

/** Facts captured by ApplicationHost's render, not a refreshed projection or
 * an invocation-time generation. Closing only changes the visible selection. */
export type ApplicationNavigationSnapshot = {
  readonly workspaceId: string;
  readonly navigationId: number;
  readonly activeId: string | null;
  readonly instances: readonly ApplicationInstance[];
};
export type ApplicationNavigationActions = {
  activate(id: string | null, expectedNavigation?: number): void;
  launch(
    app: Pick<ApplicationCatalogEntry, "id" | "version">,
    captured: ApplicationNavigationSnapshot,
    contents?: boolean,
  ):
    | { kind: "contents"; pending: Promise<void> }
    | {
        kind: "application";
        pending: Promise<ApplicationReceipt>;
        commit(receipt: ApplicationReceipt): void;
      };
  close(
    instance: ApplicationInstance,
    captured: ApplicationNavigationSnapshot,
  ): { pending: Promise<ApplicationReceipt>; commit(): void };
};

/** A render-local command closure, not a hook or a store. Construction only
 * captures the existing authorized client/surface; effects start on invocation. */
export function createWorkspaceNavigationCommands<
  P extends NavigationPreferences,
>({
  owner,
  client,
  workspace,
  surface,
  preferences: prefs,
  prefer,
  shell,
  onNotice,
  application,
  continuation,
}: {
  owner: NavigationOwner;
  client: NavigationClient;
  workspace: Workspace | undefined;
  surface: NavigationSurface;
  preferences: P;
  prefer: (change: Partial<NavigationPreferences>) => void;
  shell: { finishCreation(): void; dismissExecutionInspector(): void };
  onNotice: (message: string) => void;
  application: {
    historyVisible: boolean;
    personalDesk(): Workspace["projects"][number] | undefined;
    readCurrentInstance(id: string): ApplicationInstance | undefined;
    selectAllContent(): void;
  };
  continuation: Continuation<P>;
}) {
  const { project, applicationWorkspaceOpen, exchangeKey, activeInstance } =
    surface;
  function canStart(expected?: number) {
    return expected === undefined
      ? continuation.isActive()
      : owner.isCurrent(expected);
  }
  function capture(generation: number) {
    return { generation, lifetime: continuation.captureCommit() };
  }
  type Intent = ReturnType<typeof capture>;
  function guard(
    intent: Intent,
    destination: CurrentDestination,
  ): CurrentDestination {
    return (current) =>
      owner.isCurrent(intent.generation) &&
      intent.lifetime(current) &&
      destination(current);
  }
  function permitted(intent: Intent, destination: CurrentDestination) {
    const current = continuation.currentProjection();
    return !!current && guard(intent, destination)(current);
  }
  function privateLifetimePermitted(
    intent: Intent,
    destination: CurrentDestination,
  ) {
    const current = continuation.currentProjection();
    return (
      continuation.isActive() &&
      !!current &&
      intent.lifetime(current) &&
      destination(current)
    );
  }
  function publish(
    change: Partial<NavigationPreferences>,
    intent: Intent,
    destination: CurrentDestination,
  ) {
    if (!permitted(intent, destination)) return;
    continuation.prefer(
      change as Partial<P>,
      intent,
      guard(intent, destination),
    );
  }
  function visit(id: string, intent: Intent, destination: CurrentDestination) {
    continuation.recordContentVisit(id, guard(intent, destination));
  }
  function privateShell(action: () => void) {
    if (continuation.isActive()) action();
  }
  function notice(message: string) {
    privateShell(() => onNotice(message));
  }
  function projectAvailable(
    current: Parameters<CurrentDestination>[0],
    id: string,
  ) {
    return current.workspace.projects.some(
      (value) => value.id === id && !value.deletedAt,
    );
  }
  function instanceAvailable(
    current: Parameters<CurrentDestination>[0],
    id: string,
    workspaceId: string,
    app?: Pick<ApplicationCatalogEntry, "id" | "version">,
  ) {
    return (
      projectAvailable(current, workspaceId) &&
      current.workspace.applicationInstances.some(
        (value) =>
          value.id === id &&
          value.workspaceId === workspaceId &&
          value.status === "open" &&
          (!app ||
            (value.applicationId === app.id &&
              value.applicationVersion === app.version)),
      )
    );
  }
  function artifactAvailable(
    current: Parameters<CurrentDestination>[0],
    id: string,
    workspaceId: string,
    revision?: number,
  ) {
    return (
      projectAvailable(current, workspaceId) &&
      current.workspace.artifacts.some(
        (value) =>
          value.id === id &&
          value.projectId === workspaceId &&
          (revision === undefined ||
            value.revision === revision ||
            value.versions.some((version) => version.revision === revision)),
      )
    );
  }
  function scriptAvailable(
    current: Parameters<CurrentDestination>[0],
    id: string,
    workspaceId: string,
    contentId?: string,
    catalogRevision?: number,
    activityRevision?: number,
  ) {
    return (
      projectAvailable(current, workspaceId) &&
      current.scriptLibrary.some(
        (value) =>
          value.id === id &&
          value.projectId === workspaceId &&
          (contentId === undefined || value.contentId === contentId) &&
          (catalogRevision === undefined ||
            value.catalogRevision === catalogRevision) &&
          (activityRevision === undefined ||
            value.activityRevision === activityRevision),
      )
    );
  }
  async function travel(direction: number) {
    if (!canStart()) return;
    const current = owner.trail.current,
      index = current.index + direction,
      next = current.places[index];
    if (!next) return;
    if (
      !next.artifactId &&
      !next.scriptLocation &&
      !next.localDocument &&
      !workspace?.projects.some((p) => p.id === next.projectId)
    ) {
      notice(t("common_host.navigation.locationUnavailable"));
      return;
    }
    const generation = owner.beginOpen();
    const intent = capture(generation);
    let destination: CurrentDestination = (current) =>
      projectAvailable(current, next.projectId);
    try {
      if (next.artifactId) {
        const resolved = await client.resolveArtifact(
          next.artifactId,
          next.artifactRevision ?? undefined,
        );
        if (!resolved)
          throw new Error(t("common_host.navigation.locationUnavailable"));
        const projectId = resolved.projectId;
        destination = (current) =>
          artifactAvailable(
            current,
            next.artifactId!,
            projectId,
            next.artifactRevision ?? resolved.revision,
          );
      }
      if (next.scriptLocation) {
        const resolved = await client.resolveScriptLocation(
          next.scriptLocation,
        );
        if (!resolved)
          throw new Error(t("common_host.navigation.locationUnavailable"));
        const { id, projectId, contentId, catalogRevision, activityRevision } =
          resolved.production;
        const objectDestination = destination;
        destination = (current) =>
          (!next.artifactId || objectDestination(current)) &&
          scriptAvailable(
            current,
            id,
            projectId,
            contentId,
            catalogRevision,
            activityRevision,
          );
      }
      if (!permitted(intent, destination)) return;
      privateShell(shell.finishCreation);
      owner.setExplicitWebsiteIntent(null);
      privateShell(shell.dismissExecutionInspector);
      owner.restorePlace(current, index, next, () => {
        continuation.writePreferences(
          (previous) => ({ ...previous, ...next }),
          "position",
          guard(intent, destination),
        );
      });
    } catch (cause) {
      if (owner.isCurrent(generation))
        notice(
          cause instanceof Error
            ? cause.message
            : t("common_host.navigation.locationReadFailed"),
        );
    } finally {
      owner.finishOpen(generation);
    }
  }
  async function openScriptLocation(
    target: ScriptLocation,
    expectedNavigation?: number,
  ) {
    if (!canStart(expectedNavigation)) return;
    const generation = owner.beginOpen();
    const intent = capture(generation);
    try {
      const resolved = await client.resolveScriptLocation(target);
      if (!owner.isCurrent(generation)) return;
      if (!resolved) {
        notice(t("common_host.navigation.scriptResultUnavailable"));
        return;
      }
      const { id, projectId, contentId, catalogRevision, activityRevision } =
        resolved.production;
      const productionDestination: CurrentDestination = (current) =>
        scriptAvailable(
          current,
          id,
          projectId,
          contentId,
          catalogRevision,
          activityRevision,
        );
      if (!permitted(intent, productionDestination)) return;
      const receipt = await client.execute({
        type: "launch-application",
        workspaceId: resolved.production.projectId,
        applicationId: scriptStudioApplication.id,
        applicationVersion: scriptStudioApplication.version,
        scriptTarget: target,
      });
      const destination: CurrentDestination = (current) =>
        productionDestination(current) &&
        instanceAvailable(
          current,
          receipt.entityId,
          projectId,
          scriptStudioApplication,
        );
      if (!permitted(intent, destination)) return;
      privateShell(shell.finishCreation);
      if (resolved.production.contentId)
        visit(resolved.production.contentId, intent, destination);
      publish(
        {
          artifactId: null,
          scriptLocation: { ...target, requestId: receipt.commandId },
          applications: {
            ...prefs.applications,
            [resolved.production.projectId]: receipt.entityId,
          },
          interactions: { [exchangeKey]: "hidden" },
        },
        intent,
        destination,
      );
      return owner.navigationGeneration.current;
    } catch (error) {
      if (owner.isCurrent(generation)) notice((error as Error).message);
    } finally {
      owner.finishOpen(generation);
    }
  }
  async function openObject(
    workspaceId: string,
    id: string,
    revision?: number,
    page?: number,
    readerMode = false,
    reading?: ReadingLocation,
    expectedQuote?: string,
  ) {
    if (!canStart()) return;
    const generation = owner.beginOpen();
    const intent = capture(generation);
    try {
      const opened = await client.resolveArtifact(id, revision);
      if (!owner.isCurrent(generation)) return;
      if (!opened || opened.projectId !== workspaceId)
        throw new Error(t("common_host.navigation.contentReadFailed"));
      if (expectedQuote) {
        const exact = opened.versions.find(
          (version) => version.revision === (revision ?? opened.revision),
        );
        if (!exact || !contentText(exact.content).includes(expectedQuote))
          throw new Error(t("common_host.navigation.quoteVersionMismatch"));
      }
      const readingView =
        readerMode ||
        opened.content.kind === "publication" ||
        opened.content.kind === "pdf";
      const application = readingView ? readerApplication : objectsApplication;
      const objectDestination: CurrentDestination = (current) =>
        artifactAvailable(
          current,
          id,
          workspaceId,
          revision ?? opened.revision,
        );
      if (!permitted(intent, objectDestination)) return;
      const result = applicationWorkspaceOpen
        ? await client.execute({
            type: "launch-application",
            workspaceId,
            applicationId: application.id,
            applicationVersion: application.version,
            artifactId: id,
          })
        : null;
      const destination: CurrentDestination = (current) =>
        objectDestination(current) &&
        (!result ||
          instanceAvailable(
            current,
            result.entityId,
            workspaceId,
            application,
          ));
      if (!permitted(intent, destination)) return;
      privateShell(shell.finishCreation);
      publish(
        {
          artifactId: id,
          artifactRevision: revision ?? null,
          artifactPage: page ?? null,
          readerMode: readingView,
          readingTarget: reading
            ? {
                artifactId: id,
                revision: revision ?? opened.revision,
                location: reading,
                requestId: crypto.randomUUID(),
              }
            : null,
          ...(prefs.interactions?.[exchangeKey] === "history"
            ? { interactions: { [exchangeKey]: "recent" as const } }
            : {}),
          ...(result
            ? {
                applications: {
                  ...prefs.applications,
                  [workspaceId]: result.entityId,
                },
              }
            : {}),
        },
        intent,
        destination,
      );
      if (isContentArtifact(opened)) visit(id, intent, destination);
      // prefer synchronously invalidates the old intent. Consumers need the
      // updated epoch, not the one captured before the authorized reads.
      return owner.navigationGeneration.current;
    } catch (e) {
      // Preserve this branch's original error semantics; unlike script/travel,
      // its catch was not generation-gated. Race fixes are a separate change.
      notice((e as Error).message);
    } finally {
      owner.finishOpen(generation);
    }
  }
  // Only first-party, explicit user navigation opens a network page. Application
  // bridge requests and restored views do not grant that browser intent.
  // boot/contentCatalog are the original render Client's ordinary properties,
  // distinct from the continuation's current authorized projection witness.
  async function openUser(
    id: string,
    revision?: number,
    page?: number,
    reading?: ReadingLocation,
  ) {
    if (!continuation.isActive()) return;
    try {
      const script = client.boot?.scriptLibrary.find(
        (item) => item.id === id || item.contentId === id,
      );
      if (script) {
        if (revision !== undefined)
          throw new Error(
            t("common_host.navigation.scriptVersionOpenFromHistory"),
          );
        return openScriptLocation({ productionId: script.id });
      }
      const generation = owner.beginIntent();
      const loadedArtifact = workspace?.artifacts.find(
        (item) => item.id === id,
      );
      const catalogEntry =
        client.contentCatalog.find((entry) => entry.id === id) ??
        (!loadedArtifact ? await client.resolveCatalogContent(id) : null);
      if (!continuation.isActive() || !owner.isCurrent(generation)) return;
      if (
        catalogEntry?.appId === "morphz.script-studio" &&
        catalogEntry.kind === "script"
      ) {
        if (revision !== undefined)
          throw new Error(
            t("common_host.navigation.scriptVersionOpenFromHistory"),
          );
        return openScriptLocation({ productionId: catalogEntry.appObjectId });
      }
      const a = loadedArtifact ?? (await client.resolveArtifact(id));
      if (!continuation.isActive() || !owner.isCurrent(generation)) return;
      if (!a) {
        onNotice(t("common_host.navigation.objectReadFailed"));
        return;
      }
      owner.setExplicitWebsiteIntent(
        a?.content.kind === "website" ? a.id : null,
      );
      void openObject(a.projectId, id, revision, page, !!reading, reading);
    } catch (error) {
      onNotice(
        error instanceof Error
          ? error.message
          : t("common_host.navigation.contentOpenFailed"),
      );
    }
  }
  async function openReading(id: string) {
    if (!continuation.isActive()) return;
    const generation = owner.beginIntent();
    const a =
      workspace?.artifacts.find((a) => a.id === id) ??
      (await client.resolveArtifact(id));
    if (!continuation.isActive() || !owner.isCurrent(generation)) return;
    if (a) await openObject(a.projectId, id, undefined, undefined, true);
  }
  async function launchDockApplication(
    app: Pick<ApplicationCatalogEntry, "id" | "version">,
  ) {
    if (!canStart()) return;
    // Always open Dock/sidebar apps in personal desk when available so global
    // apps stay independent of whichever project was visited earlier.
    const workspaceProject = application.personalDesk() ?? project!;
    const generation = owner.beginIntent();
    const intent = capture(generation);
    if (
      !permitted(intent, (current) =>
        projectAvailable(current, workspaceProject.id),
      )
    )
      return;
    const receipt = await client.execute({
      type: "launch-application",
      workspaceId: workspaceProject.id,
      applicationId: app.id,
      applicationVersion: app.version,
    });
    const destination: CurrentDestination = (current) =>
      instanceAvailable(current, receipt.entityId, workspaceProject.id, app);
    if (!permitted(intent, destination)) return;
    publish(
      {
        view: spaceKind(workspaceProject) === "project" ? "projects" : "desk",
        projectId: workspaceProject.id,
        projectOpen: spaceKind(workspaceProject) === "project",
        artifactId: null,
        artifactRevision: null,
        scriptLocation: null,
        readerMode: app.id === readerApplication.id,
        applications: {
          ...prefs.applications,
          [workspaceProject.id]: receipt.entityId,
        },
      },
      intent,
      destination,
    );
  }
  async function readingLibrary() {
    if (!canStart()) return;
    if (
      !activeInstance ||
      activeInstance.applicationId !== readerApplication.id
    ) {
      prefer({ artifactId: null, readerMode: false, readingTarget: null });
      return;
    }
    const generation = owner.navigationGeneration.current;
    const intent = capture(generation);
    const destination: CurrentDestination = (current) =>
      instanceAvailable(
        current,
        activeInstance.id,
        activeInstance.workspaceId,
        readerApplication,
      );
    if (!permitted(intent, destination)) return;
    try {
      await client.execute({
        type: "set-application-state",
        instanceId: activeInstance.id,
        expectedRevision: activeInstance.revision,
        state: { artifactId: "" },
      });
      // Preserve Reader's original default-current completion policy while
      // rejecting a retired private instance/session or revoked Reader target.
      if (!privateLifetimePermitted(intent, destination)) return;
      activateApplication(activeInstance.id, undefined, readerApplication);
    } catch (e) {
      notice((e as Error).message);
    }
  }
  async function openScriptLibrary() {
    if (!canStart()) return;
    const desk = application.personalDesk();
    if (!desk) return;
    const generation = owner.beginIntent();
    const intent = capture(generation);
    const deskDestination: CurrentDestination = (current) =>
      projectAvailable(current, desk.id) &&
      current.workspace.projects.some(
        (value) =>
          value.id === desk.id &&
          value.kind === "desk" &&
          value.ownerPrincipalId === current.principalId,
      );
    if (!permitted(intent, deskDestination)) return;
    try {
      const receipt = await client.execute({
        type: "launch-application",
        workspaceId: desk.id,
        applicationId: scriptStudioApplication.id,
        applicationVersion: scriptStudioApplication.version,
        scriptTarget: null,
      });
      const destination: CurrentDestination = (current) =>
        deskDestination(current) &&
        instanceAvailable(
          current,
          receipt.entityId,
          desk.id,
          scriptStudioApplication,
        );
      if (!permitted(intent, destination)) return;
      publish(
        {
          view: "desk",
          scriptLocation: null,
          artifactId: null,
          applications: { ...prefs.applications, [desk.id]: receipt.entityId },
        },
        intent,
        destination,
      );
    } catch (e) {
      if (owner.isCurrent(generation)) notice((e as Error).message);
    }
  }
  async function openWorkspaceContents() {
    if (!canStart()) return;
    if (project && spaceKind(project) !== "project") {
      application.selectAllContent();
      navigate("content");
      return;
    }
    if (!project) return;
    const generation = owner.beginOpen();
    const intent = capture(generation);
    if (!permitted(intent, (current) => projectAvailable(current, project.id)))
      return;
    try {
      const receipt = await client.execute({
        type: "launch-application",
        workspaceId: project.id,
        applicationId: objectsApplication.id,
        applicationVersion: objectsApplication.version,
        artifactId: null,
      });
      if (
        !permitted(intent, (current) =>
          instanceAvailable(
            current,
            receipt.entityId,
            project.id,
            objectsApplication,
          ),
        )
      )
        return;
      activateApplication(receipt.entityId, generation, objectsApplication);
    } catch (error) {
      if (owner.isCurrent(generation)) notice((error as Error).message);
    } finally {
      owner.finishOpen(generation);
    }
  }
  function activateApplication(
    id: string | null,
    expectedNavigation?: number,
    expectedApp?: Pick<ApplicationCatalogEntry, "id" | "version">,
  ) {
    if (!canStart(expectedNavigation)) return;
    const generation = expectedNavigation ?? owner.navigationGeneration.current;
    if (!owner.isCurrent(generation)) return;
    if (!project) return;
    const intent = capture(generation);
    const capturedInstance = workspace?.applicationInstances.find(
      (value) => value.id === id,
    );
    const app =
      expectedApp ??
      (capturedInstance
        ? {
            id: capturedInstance.applicationId,
            version: capturedInstance.applicationVersion,
          }
        : undefined);
    let returnPatch: Partial<NavigationPreferences> = {};
    if (
      id === null &&
      expectedNavigation !== undefined &&
      prefs.view === "desk" &&
      spaceKind(project) === "desk"
    ) {
      let priorPlace: NavigationPlace | undefined;
      let earliestDeskEntry: NavigationPlace | undefined;
      const trail = owner.trail.current;
      for (
        let i = Math.min(trail.index, trail.places.length - 1);
        i >= 0;
        i--
      ) {
        const entry = trail.places[i];
        if (!entry) continue;
        if (entry.view === "desk") {
          earliestDeskEntry = entry;
          continue;
        }
        priorPlace = entry;
        break;
      }
      const enteredViaDeskLauncher =
        earliestDeskEntry?.applications?.[project.id] === null;
      if (!enteredViaDeskLauncher) {
        if (priorPlace) {
          if (priorPlace.view === "projects" && priorPlace.projectOpen) {
            returnPatch = workspace?.projects.some(
              (p) => p.id === priorPlace!.projectId && !p.deletedAt,
            )
              ? {
                  view: "projects",
                  projectId: priorPlace.projectId,
                  projectOpen: true,
                }
              : { view: "projects", projectOpen: false };
          } else {
            returnPatch = {
              view: priorPlace.view,
              projectId: priorPlace.projectId,
              projectOpen: priorPlace.projectOpen,
            };
          }
        } else {
          returnPatch = { view: "dialogue", projectOpen: false };
        }
      }
    }
    const destination: CurrentDestination = (current) =>
      (id === null
        ? projectAvailable(current, project.id)
        : instanceAvailable(current, id, project.id, app)) &&
      (!(
        returnPatch.view === "projects" &&
        returnPatch.projectOpen &&
        returnPatch.projectId
      ) ||
        projectAvailable(current, returnPatch.projectId));
    if (!permitted(intent, destination)) return;
    owner.setExplicitWebsiteIntent(null);
    privateShell(shell.finishCreation);
    publish(
      {
        ...returnPatch,
        applications: { ...prefs.applications, [project.id]: id },
        readerMode:
          workspace?.applicationInstances.find((i) => i.id === id)
            ?.applicationId === readerApplication.id,
        artifactId: null,
        artifactRevision: null,
        readingTarget: null,
        ...(id === null ||
        capturedInstance?.applicationId !== scriptStudioApplication.id
          ? { scriptLocation: null }
          : {}),
        ...(application.historyVisible
          ? { interactions: { [exchangeKey]: "recent" as const } }
          : {}),
      },
      intent,
      destination,
    );
  }
  function navigate(view: NavigationPreferences["view"]) {
    if (!canStart()) return;
    owner.setExplicitWebsiteIntent(null);
    shell.finishCreation();
    shell.dismissExecutionInspector();
    prefer({ view, artifactId: null, projectOpen: false });
  }
  async function openBrowser(url?: string) {
    if (!canStart()) return;
    if (!project) return;
    const generation = owner.beginIntent();
    const intent = capture(generation);
    if (!permitted(intent, (current) => projectAvailable(current, project.id)))
      return;
    try {
      const result = await client.execute({
        type: "launch-application",
        workspaceId: project.id,
        applicationId: browserApplication.id,
        applicationVersion: browserApplication.version,
      });
      const destination: CurrentDestination = (current) =>
        instanceAvailable(
          current,
          result.entityId,
          project.id,
          browserApplication,
        );
      if (!permitted(intent, destination)) return;
      if (url) {
        // execute() has refreshed the identity-bound projection. A React
        // render's captured boot still has the pre-launch revision, which
        // would make this immediate CAS fail even without a competing write.
        const instance = application.readCurrentInstance(result.entityId);
        if (instance) {
          if (
            instance.workspaceId !== project.id ||
            instance.applicationId !== browserApplication.id ||
            instance.applicationVersion !== browserApplication.version
          )
            return;
          await client.execute({
            type: "set-application-state",
            instanceId: instance.id,
            expectedRevision: instance.revision,
            state: { ...instance.state, url },
          });
        }
      }
      // The old Browser policy deliberately has no new intent check after
      // set-state. Keep that policy for a living private origin; only its
      // identity/lifetime and currently authorized target are new guardrails.
      if (!privateLifetimePermitted(intent, destination)) return;
      intent.generation = owner.navigationGeneration.current;
      publish(
        {
          view: spaceKind(project) === "project" ? "projects" : "desk",
          projectId: project.id,
          projectOpen: true,
          artifactId: null,
          applications: {
            ...prefs.applications,
            [project.id]: result.entityId,
          },
        },
        intent,
        destination,
      );
      return owner.navigationGeneration.current;
    } catch (e) {
      notice(
        e instanceof Error
          ? e.message
          : t("common_host.navigation.browserOpenFailed"),
      );
    }
  }
  // Host keeps its original await/catch/finally and local busy lifecycle. These
  // synchronous preparations return the original command promise, so commit
  // and Host cleanup still share the original execute continuation.
  const applicationActions: ApplicationNavigationActions = {
    activate: activateApplication,
    launch(app, captured, contents = false) {
      if (contents)
        return { kind: "contents", pending: openWorkspaceContents() };
      const intent = capture(captured.navigationId);
      const destination: CurrentDestination = (current) =>
        projectAvailable(current, captured.workspaceId);
      if (!privateLifetimePermitted(intent, destination))
        return {
          kind: "application",
          pending: Promise.reject(
            new Error(t("common_host.navigation.locationUnavailable")),
          ),
          commit() {},
        };
      return {
        kind: "application",
        pending: client.execute({
          type: "launch-application",
          workspaceId: captured.workspaceId,
          applicationId: app.id,
          applicationVersion: app.version,
        }),
        commit(receipt) {
          if (
            !permitted(intent, (current) =>
              instanceAvailable(
                current,
                receipt.entityId,
                captured.workspaceId,
                app,
              ),
            )
          )
            return;
          activateApplication(receipt.entityId, captured.navigationId, app);
        },
      };
    },
    close(instance, captured) {
      const intent = capture(captured.navigationId);
      const app = {
        id: instance.applicationId,
        version: instance.applicationVersion,
      };
      if (
        !privateLifetimePermitted(intent, (current) =>
          instanceAvailable(current, instance.id, captured.workspaceId, app),
        )
      )
        return {
          pending: Promise.reject(
            new Error(t("common_host.navigation.locationUnavailable")),
          ),
          commit() {},
        };
      return {
        pending: client.execute({
          type: "close-application",
          instanceId: instance.id,
          expectedRevision: instance.revision,
        }),
        commit() {
          // Platform appViews deliberately returns only open instances. A
          // successful close therefore removes this ID from the projection;
          // the captured neighbour still needs its own current authorization.
          if (
            !permitted(
              intent,
              (current) =>
                projectAvailable(current, captured.workspaceId) &&
                !current.workspace.applicationInstances.some(
                  (value) => value.id === instance.id,
                ),
            )
          )
            return;
          if (captured.activeId === instance.id) {
            const index = captured.instances.findIndex(
              (i) => i.id === instance.id,
            );
            const next =
              captured.instances[index + 1] ?? captured.instances[index - 1];
            const nextApp = next
              ? { id: next.applicationId, version: next.applicationVersion }
              : undefined;
            if (
              next &&
              !permitted(intent, (current) =>
                instanceAvailable(
                  current,
                  next.id,
                  captured.workspaceId,
                  nextApp,
                ),
              )
            )
              return;
            activateApplication(
              next?.id ?? null,
              captured.navigationId,
              nextApp,
            );
          }
        },
      };
    },
  };
  return {
    travel,
    openObject,
    openUser,
    openReading,
    openScriptLocation,
    launchDockApplication,
    readingLibrary,
    openScriptLibrary,
    openWorkspaceContents,
    activateApplication,
    navigate,
    openBrowser,
    applicationActions,
  };
}

/** Register at the original trail/keyboard seam, after canvas restoration and
 * before exchange focus commits. Object identities are intentionally not deps. */
export function useWorkspaceNavigationCommit(
  owner: NavigationOwner,
  {
    place,
    travel,
  }: { place: NavigationPlace; travel: (direction: number) => Promise<void> },
) {
  const placeKey = JSON.stringify(place);
  const { openingObject, trailVersion } = owner;
  useLayoutEffect(
    () => owner.recordPlace(place, placeKey),
    [placeKey, openingObject],
  );
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        e.target instanceof Element &&
        e.target.closest(
          "input, textarea, [contenteditable=true], dialog[open]",
        )
      )
        return;
      const direction =
        (e.altKey && e.key === "ArrowLeft") || (e.metaKey && e.key === "[")
          ? -1
          : (e.altKey && e.key === "ArrowRight") || (e.metaKey && e.key === "]")
            ? 1
            : 0;
      if (direction) {
        e.preventDefault();
        travel(direction);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [trailVersion, placeKey]);
}
