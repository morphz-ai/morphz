import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { scopeCloudApiUrl } from "./cloud-workspace-agent.js";
import {
  MoreHorizontal,
  PanelLeft,
  PanelLeftClose,
  Pin,
  PinOff,
  Trash2,
  Upload,
} from "lucide-react";
import {
  applicationManifestSchema,
  applicationDescription,
  applicationMessageSchema,
  objectsApplication,
  type ApplicationManifest,
  type ApplicationCatalogEntry,
  type ApplicationInstance,
} from "../../../packages/core/src/applications.js";
import {
  applicationFor,
  operationSchema,
  spaceKind,
} from "../../../packages/core/src/model.js";
import { NavigationIcon } from "./NavigationIcon.js";
import {
  catalogContentEntries,
  type CatalogContentEntry,
} from "./catalog-content-entries.js";
import {
  recentContent,
  type ContentVisit,
} from "./recent-content.js";
import type { WorkspaceClient } from "./client.js";
import { useTextQuotes } from "./TextQuotes.js";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./components/ui/index.js";
import {
  cognitiveAvailabilityReason,
  cognitiveApplicationForPackage,
  localizedApplicationTitle,
  presentationEnglishTitle,
  presentationKey,
  presentationTitle,
  presentationVersion,
  projectApplicationPresentation,
  type ApplicationPresentationDirectory,
  type ApplicationPresentationEntry,
  type CognitiveApplicationEntry,
} from "./application-presentation.js";
import { ComposerOptions } from "./ComposerOptions.js";
import {
  coreSurfaceForKey,
  type CoreSurfaceView,
} from "./core-surface-applications.js";
import { isExperimentalPresentationEntry } from "./experimental-applications.js";
import { isUninstallableApplication } from "./application-management-model.js";
import {
  catalogWithCoreSurfaceEntries,
  isSidebarPinnableEntry,
} from "./sidebar-navigation-model.js";
import {
  AppIcon,
  ApplicationImage,
} from "./ApplicationIcon.js";
import { CollectionSearch } from "./CollectionSearch.js";
import { CognitiveAppManager } from "./features/applications/CognitiveAppManager.js";
import type { ApplicationNavigationActions } from "./host/use-workspace-navigation.js";
import { AppDragGhost } from "./AppDragGhost.js";
import {
  resolveSidebarDropTarget,
  type SidebarDropIndicator,
} from "./use-application-dock.js";
import { t, useLocale } from "./i18n/index.js";

export type ApplicationComposeResult =
  { ok: true } | { ok: false; error: string };

export type BuiltinApplicationSurface = Readonly<{
  view: Extract<ApplicationManifest["ui"], { type: "builtin" }>["view"];
  instance: ApplicationInstance;
  workspaceId: string;
  selected: boolean;
  activeView: boolean;
  onReturn: () => void;
  onReturnDialogue?: () => void;
  onClose?: () => void;
  returnLabel: string;
  fallback: ReactNode;
  toolbarTarget?: HTMLElement | null;
}>;
export type BuiltinApplicationRenderer = (
  surface: BuiltinApplicationSurface,
) => ReactNode;

export function ApplicationHost({
  client,
  workspaceId,
  activeId,
  recentContentVisits = [],
  children,
  applicationActions,
  navigationId,
  onOpen,
  onCompose,
  onNotice,
  enabled = true,
  foreground = true,
  toolbarTarget,
  projectChrome = true,
  projectControls,
  manageTrigger,
  onManageTriggered,
  renderBuiltin,
  onOpenRecent: _onOpenRecent,
  onReturnDialogue,
  applicationDirectory,
  cognitiveChoiceScopeKey,
  onChooseCognitiveApplication,
  onOpenCognitiveApplication,
  onOpenCoreSurface,
  sidebarPinnedKeys,
  dockPinnedKeys,
  onToggleSidebarPin,
  onToggleDockPin,
  onDropSidebar,
  sidebarDropTargetRef,
  onSidebarDragState,
  selectedCognitiveKey,
  renderProjectHub,
  activeAppTitleClickable = false,
  onActiveAppTitleClick,
  reinstallableApplications = [],
  onUninstallApplication,
  onReinstallApplication,
}: {
  client: WorkspaceClient;
  workspaceId: string;
  activeId: string | null;
  recentContentVisits?: ContentVisit[];
  children: ReactNode;
  navigationId: number;
  applicationActions: ApplicationNavigationActions;
  onOpen: (id: string) => void;
  onCompose: (text: string, artifactId?: string) => ApplicationComposeResult;
  onNotice: (message: string) => void;
  enabled?: boolean;
  foreground?: boolean;
  toolbarTarget: HTMLElement | null;
  projectChrome?: boolean;
  projectControls?: ReactNode;
  manageTrigger?: number;
  onManageTriggered?: (trigger: number) => void;
  renderBuiltin: BuiltinApplicationRenderer;
  onOpenRecent: (entry: CatalogContentEntry) => void;
  onReturnDialogue?: () => void;
  applicationDirectory?: ApplicationPresentationDirectory;
  cognitiveChoiceScopeKey?: string;
  onChooseCognitiveApplication?(
    entry: CognitiveApplicationEntry,
    scopeKey: string,
  ): void;
  onOpenCognitiveApplication?(
    entry: CognitiveApplicationEntry,
    scopeKey: string,
  ): void;
  onOpenCoreSurface?(view: CoreSurfaceView): void;
  sidebarPinnedKeys?: readonly string[];
  dockPinnedKeys?: readonly string[];
  onToggleSidebarPin?(key: string): void;
  onToggleDockPin?(entry: ApplicationPresentationEntry): void;
  onDropSidebar?(key: string, index: number | null): void;
  sidebarDropTargetRef?: RefObject<HTMLElement | null>;
  onSidebarDragState?: (state: SidebarDropIndicator | null) => void;
  selectedCognitiveKey?: string;
  renderProjectHub?: (context: {
    recent: ReturnType<typeof recentContent>;
  }) => ReactNode;
  activeAppTitleClickable?: boolean;
  onActiveAppTitleClick?: (appId: string) => void;
  reinstallableApplications?: readonly ApplicationPresentationEntry[];
  onUninstallApplication?(entry: ApplicationPresentationEntry): Promise<void>;
  onReinstallApplication?(entry: ApplicationPresentationEntry): void;
}) {
  useLocale();
  const state = client.boot!.workspace;
  const space = state.projects.find((p) => p.id === workspaceId)!;
  const instances = state.applicationInstances.filter(
    (i) => i.workspaceId === workspaceId && i.status === "open",
  );
  const navigationSnapshot = { workspaceId, navigationId, activeId, instances };
  const onActivate = applicationActions.activate;
  const active = instances.find((i) => i.id === activeId);
  const [visitedInstanceIds, setVisitedInstanceIds] = useState<
    ReadonlySet<string>
  >(() => (enabled && activeId ? new Set([activeId]) : new Set()));
  useEffect(() => {
    if (!enabled || !active?.id) return;
    setVisitedInstanceIds((prev) => {
      if (prev.has(active.id)) return prev;
      const next = new Set(prev);
      next.add(active.id);
      return next;
    });
  }, [enabled, active?.id]);
  const mountedInstances = state.applicationInstances.filter((i) => {
    if (
      i.status !== "open" ||
      !state.projects.some(
        (p) => p.id === i.workspaceId && !p.deletedAt && !p.archivedAt,
      )
    ) {
      return false;
    }
    const manifest = state.applications.find(
      (a) => a.id === i.applicationId && a.version === i.applicationVersion,
    );
    if (manifest?.ui.type === "sandbox") {
      return true;
    }
    return (
      (enabled && Boolean(active) && i.workspaceId === workspaceId) ||
      visitedInstanceIds.has(i.id)
    );
  });
  const recent = recentContent(
    recentContentVisits,
    catalogContentEntries(state, client.contentCatalog),
    spaceKind(space) === "project" ? workspaceId : null,
  );
  const baseApplications = (
    applicationDirectory ??
    projectApplicationPresentation({
      workspace: state,
      principalId: client.boot!.principalId,
      workspaceId,
      cognitiveCatalog: client.cognitiveAppCatalog,
    })
  ).entries;
  const applications =
    spaceKind(space) === "desk" && onOpenCoreSurface
      ? catalogWithCoreSurfaceEntries(baseApplications)
      : baseApplications;
  const cognitiveVersions =
    client.cognitiveAppCatalog?.versions ??
    applications.flatMap((entry) =>
      entry.kind === "cognitive" ? [entry.metadata] : [],
    );
  const [busy, setBusy] = useState(false),
    [installing, setInstalling] = useState<ApplicationManifest | null>(null),
    [uninstalling, setUninstalling] =
      useState<ApplicationPresentationEntry | null>(null),
    [uninstallBusy, setUninstallBusy] = useState(false),
    [uninstallError, setUninstallError] = useState("");
  const [appToolbarTarget, setAppToolbarTarget] =
    useState<HTMLDivElement | null>(null);
  const [managing, setManaging] = useState(false);
  const [appQuery, setAppQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const term = appQuery.trim().toLocaleLowerCase();
  const matchesEntry = (app: ApplicationPresentationEntry) =>
    [
      presentationTitle(app),
      presentationEnglishTitle(app) ?? "",
      presentationKey(app),
      presentationVersion(app),
      app.kind === "cognitive"
        ? [app.metadata.description, cognitiveAvailabilityReason(app)].join(" ")
        : applicationDescription(app.application),
    ].some((field) => field.toLocaleLowerCase().includes(term));
  const matches = term ? applications.filter(matchesEntry) : applications;
  const reinstallMatches = term
    ? reinstallableApplications.filter(matchesEntry)
    : reinstallableApplications;
  useEffect(() => setAppQuery(""), [space.id, active?.id]);

  type TileDragGesture = {
    pointerId: number;
    key: string;
    app: ApplicationPresentationEntry;
    title: string;
    element: HTMLElement;
    x: number;
    y: number;
    moved: boolean;
  };
  type TileDragPreview = {
    key: string;
    app: ApplicationPresentationEntry;
    title: string;
    sidebarOver: boolean;
    x: number;
    y: number;
  };
  const tileDragRef = useRef<TileDragGesture | null>(null);
  const suppressTileClickRef = useRef(false);
  const [tileDragPreview, setTileDragPreview] =
    useState<TileDragPreview | null>(null);
  const [dragAnnouncement, setDragAnnouncement] = useState("");

  const cancelTileDrag = useCallback(
    (update = true) => {
      const current = tileDragRef.current;
      tileDragRef.current = null;
      if (current?.element.hasPointerCapture(current.pointerId)) {
        try {
          current.element.releasePointerCapture(current.pointerId);
        } catch {
          // Ignore if already released.
        }
      }
      if (current?.moved) suppressTileClickRef.current = true;
      if (update) {
        setTileDragPreview(null);
        onSidebarDragState?.(null);
      }
    },
    [onSidebarDragState],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && tileDragRef.current) {
        event.preventDefault();
        event.stopPropagation();
        cancelTileDrag();
      }
    };
    const onWindowBlur = () => {
      if (tileDragRef.current) cancelTileDrag();
    };
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onWindowBlur);
      cancelTileDrag(false);
    };
  }, [cancelTileDrag]);
  useEffect(() => {
    if (!enabled || !foreground || active || spaceKind(space) !== "desk")
      setManaging(false);
  }, [enabled, foreground, active?.id, space.id]);
  useEffect(() => {
    if (manageTrigger && enabled && spaceKind(space) === "desk") {
      setManaging(true);
      // Consume the request before a content visit disables or remounts the desk.
      onManageTriggered?.(manageTrigger);
    }
  }, [manageTrigger, enabled, space.id, onManageTriggered]);
  const launching = useRef(false);
  const closing = useRef(new Set<string>());
  const [closingIds, setClosingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const upload = useRef<HTMLInputElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  async function launch(app: ApplicationCatalogEntry, contents = false) {
    if (launching.current) return;
    launching.current = true;
    setBusy(true);
    try {
      const action = applicationActions.launch(
        app,
        navigationSnapshot,
        contents,
      );
      if (action.kind === "contents") {
        await action.pending;
        return;
      }
      action.commit(await action.pending);
    } catch (error) {
      onNotice((error as Error).message);
    } finally {
      launching.current = false;
      setBusy(false);
    }
  }
  async function close(instance: ApplicationInstance) {
    if (closing.current.has(instance.id)) return;
    closing.current.add(instance.id);
    setClosingIds(new Set(closing.current));
    try {
      const action = applicationActions.close(instance, navigationSnapshot);
      await action.pending;
      action.commit();
    } catch (error) {
      onNotice((error as Error).message);
    } finally {
      closing.current.delete(instance.id);
      setClosingIds(new Set(closing.current));
    }
  }
  const isProject = projectChrome && spaceKind(space) === "project";
  const usesProjectHub = isProject && Boolean(renderProjectHub);
  const activeApp = active
    ? applicationFor(state, active.applicationId, active.applicationVersion)
    : null;
  const toolbar = (
    <div
      ref={strip}
      className="application-strip"
      aria-label={t("applications.host.stripAria", { title: space.title })}
    >
      {isProject ? (
        !active ? (
          <h1 className="toolbar-title">{space.title}</h1>
        ) : (
          <>
            <Button
              unstyled
              className="toolbar-project-title"
              title={t("applications.host.backToSpaceOverview", {
                title: space.title,
              })}
              onClick={() => onActivate(null)}
            >
              {space.title}
            </Button>
            {activeApp && (
              <>
                <span className="toolbar-title-sep" aria-hidden="true">
                  /
                </span>
                <h1 className="toolbar-title">
                  {localizedApplicationTitle(activeApp)}
                </h1>
              </>
            )}
          </>
        )
      ) : activeApp && activeAppTitleClickable && onActiveAppTitleClick ? (
        <h1 className="toolbar-title">
          <Button
            variant="ghost"
            type="button"
            className="toolbar-app-back-title h-auto px-1.5 py-0.5 text-base font-semibold leading-[1.3] tracking-[-0.02em] text-ink"
            title={t("applications.host.backToAppOverview", {
              title: localizedApplicationTitle(activeApp),
            })}
            onClick={() => onActiveAppTitleClick(activeApp.id)}
          >
            {localizedApplicationTitle(activeApp)}
          </Button>
        </h1>
      ) : (
        <h1 className="toolbar-title">
          {activeApp
            ? localizedApplicationTitle(activeApp)
            : t("applications.host.manageTitle")}
        </h1>
      )}
      {projectControls}
      {isProject && !usesProjectHub && (
        <Button
          unstyled
          className="workspace-content"
          aria-label={t("applications.host.viewProjectContentAria")}
          title={t("applications.host.viewSpaceContentTitle", {
            title: space.title,
          })}
          disabled={busy}
          onClick={() => void launch(objectsApplication, true)}
        >
          <NavigationIcon kind="content" />
          <span>{t("applications.host.projectContent")}</span>
        </Button>
      )}
      {!active && !isProject && (
        <Button
          unstyled
          className="toolbar-install"
          aria-label={t("applications.host.installApp")}
          title={t("applications.host.installApp")}
          onClick={() => upload.current?.click()}
        >
          <Upload />
          <span>{t("applications.host.installApp")}</span>
        </Button>
      )}
      {active && (
        <div
          className="application-app-toolbar-slot"
          ref={setAppToolbarTarget}
        />
      )}
    </div>
  );
  return (
    <>
      {!enabled && children}
      <section
        className="application-host"
        aria-label={t("applications.host.workspaceAria")}
        hidden={!enabled}
      >
        {enabled && toolbarTarget && createPortal(toolbar, toolbarTarget)}
        {enabled &&
          (!active && spaceKind(space) === "project" && renderProjectHub ? (
            renderProjectHub({ recent })
          ) : !active ? (
            <div className="application-launcher">
          <section
            className="workspace-section"
            aria-label={t("applications.host.sectionAria")}
          >
            <div className="workspace-section-heading">
              <div className="workspace-section-title-group">
                <h2>{t("applications.host.installedHeading")}</h2>
                <span className="workspace-section-count">
                  {term
                    ? `${matches.length} / ${applications.length}`
                    : t("applications.common.countApps", {
                        count: applications.length,
                      })}
                </span>
              </div>
              <div className="workspace-section-actions">
                <CollectionSearch
                  label={t("applications.host.searchLabel")}
                  clearLabel={t("applications.host.searchClearLabel")}
                  inputRef={searchInputRef}
                  value={appQuery}
                  onChange={setAppQuery}
                />
                {spaceKind(space) === "desk" && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setManaging(true)}
                  >
                    {t("applications.host.connectApp")}
                  </Button>
                )}
              </div>
            </div>
            <div
              className="application-grid"
              role="list"
              aria-label={t("applications.host.listAria")}
              aria-busy={busy}
            >
              {(() => {
                const cognitiveVersionCounts = new Map<string, number>();
                for (const entry of matches) {
                  if (entry.kind !== "cognitive") continue;
                  cognitiveVersionCounts.set(
                    entry.metadata.appId,
                    (cognitiveVersionCounts.get(entry.metadata.appId) ?? 0) + 1,
                  );
                }
                return matches.map((app) => {
                const key = presentationKey(app);
                const title = presentationTitle(app);
                const coreView = coreSurfaceForKey(key);
                const uninstallable =
                  Boolean(onUninstallApplication) &&
                  isUninstallableApplication(app);
                const sidebarEligible =
                  Boolean(onToggleSidebarPin) && isSidebarPinnableEntry(app);
                const dockEligible =
                  Boolean(onToggleDockPin) &&
                  (app.kind !== "cognitive" ||
                    app.inputAvailability === "selectable");
                const hasMenu = sidebarEligible || dockEligible || uninstallable;
                const inSidebar = Boolean(sidebarPinnedKeys?.includes(key));
                const inDock = Boolean(dockPinnedKeys?.includes(key));
                const tileDisabled =
                  busy ||
                  (app.kind === "cognitive" &&
                    (app.inputAvailability !== "selectable" ||
                      !(app.gui === "available"
                        ? onOpenCognitiveApplication
                        : onChooseCognitiveApplication) ||
                      cognitiveChoiceScopeKey === undefined));
                const tileDraggable =
                  !tileDisabled && sidebarEligible && Boolean(onDropSidebar);
                const isSelected =
                  Boolean(selectedCognitiveKey) && selectedCognitiveKey === key;
                const isDragSource = tileDragPreview?.key === key;
                return (
                  <div
                    role="listitem"
                    key={key}
                    className="application-tile-wrap"
                    data-drag-source={isDragSource ? "true" : undefined}
                  >
                    {(inSidebar || inDock) && (
                      <span
                        className="application-tile-pin-badges"
                        aria-hidden="true"
                      >
                        {inSidebar && (
                          <span
                            className="application-tile-pin-badge"
                            data-pin-kind="sidebar"
                            title={t("applications.host.pinnedToSidebar")}
                          >
                            <PanelLeft size={11} />
                          </span>
                        )}
                        {inDock && (
                          <span
                            className="application-tile-pin-badge"
                            data-pin-kind="dock"
                            title={t("applications.host.pinnedToDock")}
                          >
                            <Pin size={11} />
                          </span>
                        )}
                      </span>
                    )}
                    <Button
                      unstyled
                      className="application-tile"
                      data-selected={isSelected ? "true" : undefined}
                      data-draggable={tileDraggable ? "true" : undefined}
                      aria-description={
                        tileDraggable
                          ? t("applications.host.tileDragDescription")
                          : undefined
                      }
                      aria-label={
                        app.kind === "cognitive"
                          ? t("applications.host.cognitiveTileAria", {
                              action:
                                app.gui === "available"
                                  ? t("applications.common.openInterface")
                                  : t("applications.common.useForThisInput"),
                              title,
                              version: presentationVersion(app),
                            })
                          : `${title} ${presentationVersion(app)}`
                      }
                      title={
                        app.kind === "cognitive"
                          ? cognitiveAvailabilityReason(app) ||
                            (app.gui === "available"
                              ? t("applications.host.cognitiveTitleView")
                              : t("applications.host.cognitiveTitleInput"))
                          : presentationEnglishTitle(app)
                      }
                      disabled={tileDisabled}
                      onDragStart={(event) => {
                        if (tileDraggable) event.preventDefault();
                      }}
                      onPointerDown={(event: ReactPointerEvent<HTMLButtonElement>) => {
                        suppressTileClickRef.current = false;
                        if (
                          !tileDraggable ||
                          event.button !== 0 ||
                          event.ctrlKey ||
                          event.pointerType !== "mouse" ||
                          !matchMedia("(hover: hover) and (pointer: fine)").matches
                        ) {
                          return;
                        }
                        tileDragRef.current = {
                          pointerId: event.pointerId,
                          key,
                          app,
                          title,
                          element: event.currentTarget,
                          x: event.clientX,
                          y: event.clientY,
                          moved: false,
                        };
                        event.currentTarget.setPointerCapture(event.pointerId);
                      }}
                      onPointerMove={(event: ReactPointerEvent<HTMLButtonElement>) => {
                        const current = tileDragRef.current;
                        if (!current || current.pointerId !== event.pointerId) return;
                        if (
                          !current.moved &&
                          Math.hypot(
                            event.clientX - current.x,
                            event.clientY - current.y,
                          ) < 6
                        ) {
                          return;
                        }
                        current.moved = true;
                        event.preventDefault();
                        const nextSidebar = resolveSidebarDropTarget({
                          x: event.clientX,
                          y: event.clientY,
                          key: current.key,
                          targetNode: sidebarDropTargetRef?.current,
                          canPin: true,
                        });
                        onSidebarDragState?.(nextSidebar);
                        setTileDragPreview({
                          key: current.key,
                          app: current.app,
                          title: current.title,
                          sidebarOver: Boolean(nextSidebar?.over),
                          x: event.clientX,
                          y: event.clientY,
                        });
                      }}
                      onPointerUp={(event: ReactPointerEvent<HTMLButtonElement>) => {
                        const current = tileDragRef.current;
                        if (!current || current.pointerId !== event.pointerId) return;
                        if (!current.moved) {
                          cancelTileDrag();
                          return;
                        }
                        event.preventDefault();
                        event.stopPropagation();
                        const nextSidebar = resolveSidebarDropTarget({
                          x: event.clientX,
                          y: event.clientY,
                          key: current.key,
                          targetNode: sidebarDropTargetRef?.current,
                          canPin: true,
                        });
                        cancelTileDrag();
                        if (nextSidebar?.over && onDropSidebar) {
                          onDropSidebar(current.key, nextSidebar.index);
                          setDragAnnouncement(
                            t("applications.host.tilePinnedAnnouncement"),
                          );
                        }
                      }}
                      onPointerCancel={(event: ReactPointerEvent<HTMLButtonElement>) => {
                        if (tileDragRef.current?.pointerId === event.pointerId) {
                          cancelTileDrag();
                        }
                      }}
                      onLostPointerCapture={(event: ReactPointerEvent<HTMLButtonElement>) => {
                        if (tileDragRef.current?.pointerId === event.pointerId) {
                          cancelTileDrag();
                        }
                      }}
                      onClick={() => {
                        if (suppressTileClickRef.current) {
                          suppressTileClickRef.current = false;
                          return;
                        }
                        if (coreView && onOpenCoreSurface) {
                          onOpenCoreSurface(coreView);
                          return;
                        }
                        if (app.kind === "cognitive") {
                          if (cognitiveChoiceScopeKey !== undefined)
                            (app.gui === "available"
                              ? onOpenCognitiveApplication
                              : onChooseCognitiveApplication)?.(
                              app,
                              cognitiveChoiceScopeKey,
                            );
                        } else void launch(app.application);
                      }}
                    >
                      <span className="application-icon">
                        {app.kind === "builtin" ? (
                          <AppIcon app={app.application} presentation="tile" />
                        ) : (
                          <ApplicationImage
                            app={
                              app.kind === "cognitive"
                                ? app.metadata
                                : app.application
                            }
                          />
                        )}
                      </span>
                      <strong>
                        {title}
                        {app.kind === "cognitive" &&
                        (cognitiveVersionCounts.get(app.metadata.appId) ?? 0) > 1
                          ? ` ${presentationVersion(app)}`
                          : ""}
                        {coreView && (
                          <span className="app-core-badge">
                            {t("applications.common.builtinBadge")}
                          </span>
                        )}
                        {isExperimentalPresentationEntry(app) && (
                          <span className="app-experimental-badge">
                            {t("applications.common.experimentalBadge")}
                          </span>
                        )}
                      </strong>
                      <small>
                        {app.kind === "cognitive"
                          ? cognitiveAvailabilityReason(app) ||
                            app.metadata.description ||
                            (app.gui === "available"
                              ? t("applications.common.openStandaloneInterface")
                              : t("applications.common.useForThisInput"))
                          : applicationDescription(app.application)}
                      </small>
                    </Button>
                    {hasMenu && (
                      <div className="application-tile-menu">
                        <ComposerOptions
                          label={t("applications.host.manageShortcutAria", {
                            title,
                          })}
                          menuLabel={t(
                            "applications.common.shortcutActionsAria",
                            { title },
                          )}
                          triggerIcon={<MoreHorizontal />}
                          triggerClassName="icon-button application-tile-menu-trigger"
                          below
                          align="end"
                          options={[
                            ...(sidebarEligible
                              ? [
                                  {
                                    id: "sidebar",
                                    label: inSidebar
                                      ? t(
                                          "applications.common.removeFromSidebar",
                                        )
                                      : t("applications.common.pinToSidebar"),
                                    icon: inSidebar ? (
                                      <PanelLeftClose />
                                    ) : (
                                      <PanelLeft />
                                    ),
                                    onSelect: () => onToggleSidebarPin!(key),
                                  },
                                ]
                              : []),
                            ...(dockEligible
                              ? [
                                  {
                                    id: "dock",
                                    label: inDock
                                      ? t("applications.common.removeFromDock")
                                      : t("applications.common.pinToDock"),
                                    icon: inDock ? <PinOff /> : <Pin />,
                                    onSelect: () => onToggleDockPin!(app),
                                  },
                                ]
                              : []),
                            ...(uninstallable
                              ? [
                                  {
                                    id: "uninstall",
                                    label: t(
                                      "applications.common.uninstallApp",
                                    ),
                                    icon: <Trash2 />,
                                    destructive: true,
                                    onSelect: () => {
                                      setUninstallError("");
                                      setUninstalling(app);
                                    },
                                  },
                                ]
                              : []),
                          ]}
                        />
                      </div>
                    )}
                  </div>
                );
                });
              })()}
            </div>
            {term && !matches.length && !reinstallMatches.length && (
              <div className="workspace-search-empty">
                <p className="workspace-recent-empty" role="status">
                  {t("applications.host.noMatches")}
                </p>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    setAppQuery("");
                    searchInputRef.current?.focus();
                  }}
                >
                  {t("applications.host.clearSearch")}
                </Button>
              </div>
            )}
          </section>
          {reinstallMatches.length > 0 && (
            <section
              className="workspace-section"
              aria-label={t("applications.host.reinstallHeading")}
            >
              <div className="workspace-section-heading">
                <div className="workspace-section-title-group">
                  <h2>{t("applications.host.reinstallHeading")}</h2>
                  <span className="workspace-section-count">
                    {term
                      ? `${reinstallMatches.length} / ${reinstallableApplications.length}`
                      : t("applications.common.countApps", {
                          count: reinstallMatches.length,
                        })}
                  </span>
                </div>
              </div>
              <div
                className="application-grid application-grid-available"
                role="list"
                aria-label={t("applications.host.reinstallListAria")}
              >
                {reinstallMatches.map((app) => {
                  const key = presentationKey(app);
                  const title = presentationTitle(app);
                  return (
                    <div
                      role="listitem"
                      key={key}
                      className="application-tile-wrap"
                    >
                      <div className="application-tile-available">
                        <div className="application-tile-available-info">
                          <span className="application-icon">
                            {app.kind === "builtin" ? (
                              <AppIcon app={app.application} presentation="tile" />
                            ) : (
                              <ApplicationImage
                                app={
                                  app.kind === "cognitive"
                                    ? app.metadata
                                    : app.application
                                }
                              />
                            )}
                          </span>
                          <strong>
                            {title}
                            {isExperimentalPresentationEntry(app) && (
                              <span className="app-experimental-badge">
                                {t("applications.common.experimentalBadge")}
                              </span>
                            )}
                          </strong>
                          <small>
                            {app.kind === "cognitive"
                              ? cognitiveAvailabilityReason(app)
                              : applicationDescription(app.application)}
                          </small>
                        </div>
                        <Button
                          variant="secondary"
                          size="sm"
                          aria-label={t("applications.host.installNamedAria", {
                            title,
                          })}
                          onClick={() => onReinstallApplication?.(app)}
                        >
                          {t("applications.common.install")}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
          <span className="sr-only" role="status" aria-live="polite">
            {dragAnnouncement}
          </span>
          <AppDragGhost
            ghost={
              tileDragPreview
                ? {
                    x: tileDragPreview.x,
                    y: tileDragPreview.y,
                    offsetX: 24,
                    offsetY: 18,
                    variant: "sidebar-row",
                    icon:
                      tileDragPreview.app.kind === "builtin" ? (
                        <AppIcon
                          app={tileDragPreview.app.application}
                          presentation="tile"
                        />
                      ) : (
                        <ApplicationImage
                          app={
                            tileDragPreview.app.kind === "cognitive"
                              ? tileDragPreview.app.metadata
                              : tileDragPreview.app.application
                          }
                        />
                      ),
                    label: tileDragPreview.title,
                    intent: tileDragPreview.sidebarOver
                      ? "pin-sidebar"
                      : "travel",
                    hint: tileDragPreview.sidebarOver
                      ? t("applications.host.dragDropToPin")
                      : t("applications.host.dragToPin"),
                    hintPlacement: "below",
                  }
                : null
            }
          />
        </div>
          ) : null)}
      {mountedInstances.map((instance) => {
        const app = applicationFor(
          state,
          instance.applicationId,
          instance.applicationVersion,
        );
        // The current SQL catalog already excludes cognitive packages from
        // legacy windows. Also fail closed for a stale/contradictory projection
        // without deleting or closing its persisted instance or local draft.
        const cognitive = cognitiveApplicationForPackage(
          app,
          cognitiveVersions,
        );
        const isCurrent =
          enabled &&
          instance.workspaceId === workspaceId &&
          active?.id === instance.id;
        const instanceSpace =
          state.projects.find((p) => p.id === instance.workspaceId) ?? space;
        return (
          <div
            className="application-pane"
            role="tabpanel"
            aria-label={localizedApplicationTitle(app)}
            hidden={!isCurrent}
            data-closing={closingIds.has(instance.id) || undefined}
            key={instance.id}
          >
            {cognitive ? (
              <section className="workspace-launcher">
                <p role="status">
                  {cognitive.ui === null
                    ? t("applications.host.cognitiveUiAbsent")
                    : t("applications.host.cognitiveUiUnavailable")}
                </p>
                <Button
                  variant="link"
                  className="text-button"
                  onClick={() => onActivate(null)}
                >
                  {spaceKind(instanceSpace) === "desk"
                    ? t("applications.host.backToAppManager")
                    : t("applications.host.backToProject")}
                </Button>
              </section>
            ) : app.ui.type === "builtin" ? (
              renderBuiltin({
                view: app.ui.view,
                instance,
                workspaceId: instance.workspaceId,
                selected: isCurrent,
                activeView: foreground && isCurrent,
                onReturn: () => onActivate(null),
                onReturnDialogue,
                onClose: () => void close(instance),
                returnLabel:
                  spaceKind(instanceSpace) === "desk"
                    ? t("applications.host.manageTitle")
                    : t("applications.host.returnLabelProject"),
                fallback: isCurrent ? children : null,
                toolbarTarget:
                  foreground && isCurrent ? appToolbarTarget : null,
              })
            ) : (
              <>
                {app.ui.presentation === "immersive" && (
                  <Button
                    unstyled
                    className="immersive-return"
                    aria-label={t("applications.host.returnToWorkspace")}
                    title={t("applications.host.returnToWorkspace")}
                    onClick={() => onActivate(null)}
                  >
                    <PanelLeftClose />
                  </Button>
                )}
                <SandboxApplication
                  key={instance.id}
                  client={client}
                  instance={instance}
                  manifest={app}
                  active={foreground && isCurrent}
                  navigationId={navigationId}
                  onOpen={onOpen}
                  onCompose={onCompose}
                  onNotice={onNotice}
                />
              </>
            )}
          </div>
        );
      })}
      <input
        ref={upload}
        className="hidden-file"
        type="file"
        accept="application/json,.json"
        aria-label={t("applications.common.packageFileLabel")}
        onChange={async (event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!file) return;
          try {
            if (file.size > 1500000)
              throw new Error(t("applications.host.packageTooLarge"));
            const app = applicationManifestSchema.parse(
              JSON.parse(await file.text()),
            );
            if (app.ui.type !== "sandbox")
              throw new Error(t("applications.host.cannotImportBuiltin"));
            setInstalling(app);
          } catch (error) {
            onNotice(
              error instanceof Error
                ? error.message
                : t("applications.host.invalidPackage"),
            );
          }
        }}
      />
      {installing && (
        <InstallApplication
          app={installing}
          client={client}
          onClose={() => setInstalling(null)}
          onInstalled={() => {
            setInstalling(null);
          }}
        />
      )}
      {uninstalling && (
        <Dialog
          className="application-uninstall"
          busy={uninstallBusy}
          onClose={() => {
            if (!uninstallBusy) setUninstalling(null);
          }}
          aria-label={t("applications.host.uninstallDialogAria")}
          size="sm"
        >
          <DialogHeader>
            <DialogTitle>
              {t("applications.host.uninstallDialogTitle", {
                title: presentationTitle(uninstalling),
              })}
            </DialogTitle>
            <DialogClose
              aria-label={t("applications.host.cancelUninstallAria")}
              disabled={uninstallBusy}
              onClick={() => setUninstalling(null)}
            />
          </DialogHeader>
          <DialogBody className="gap-2.5">
            <p className="text-[13px] text-foreground">
              {uninstalling.kind === "builtin"
                ? t("applications.host.uninstallBuiltinImpact")
                : uninstalling.kind === "ui-only"
                  ? t("applications.host.uninstallUiOnlyImpact")
                  : t("applications.common.uninstallDataImpact")}
            </p>
            {uninstallError && (
              <p role="alert" className="form-error">
                {uninstallError}
              </p>
            )}
          </DialogBody>
          <DialogFooter>
            <Button
              variant="secondary"
              disabled={uninstallBusy}
              onClick={() => setUninstalling(null)}
            >
              {t("applications.common.cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={uninstallBusy}
              onClick={async () => {
                if (!onUninstallApplication) return;
                setUninstallBusy(true);
                setUninstallError("");
                try {
                  await onUninstallApplication(uninstalling);
                  setUninstalling(null);
                } catch (e) {
                  setUninstallError(
                    e instanceof Error
                      ? e.message
                      : t("applications.host.uninstallFailed"),
                  );
                } finally {
                  setUninstallBusy(false);
                }
              }}
            >
              {uninstallBusy
                ? t("applications.common.uninstalling")
                : t("applications.common.confirmUninstall")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
      {managing &&
        enabled &&
        foreground &&
        !active &&
        spaceKind(space) === "desk" && (
          <CognitiveAppManager
            catalog={client.cognitiveAppCatalog}
            management={client.cognitiveManagement}
            identity={{
              centerId: client.boot!.centerId,
              principalId: client.boot!.principalId,
              csrfToken: client.boot!.csrfToken,
            }}
            onClose={() => setManaging(false)}
          />
        )}
    </section>
    </>
  );
}

function InstallApplication({
  app,
  client,
  onClose,
  onInstalled,
}: {
  app: ApplicationManifest;
  client: WorkspaceClient;
  onClose: () => void;
  onInstalled: () => void;
}) {
  useLocale();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <Dialog
      className="application-install"
      busy={busy}
      onClose={onClose}
      aria-label={t("applications.host.installDialogAria")}
      size="md"
    >
      <DialogHeader>
        <DialogTitle>
          {t("applications.host.installDialogTitle", {
            title: localizedApplicationTitle(app),
          })}
        </DialogTitle>
        <DialogClose
          aria-label={t("applications.host.cancelInstallAria")}
          disabled={busy}
          onClick={onClose}
        />
      </DialogHeader>
      <DialogBody className="gap-2.5">
        <p className="text-[13px] text-foreground">{applicationDescription(app)}</p>
        <p className="text-xs text-muted-foreground font-mono">
          {app.id} · {app.version}
        </p>
        <p className="text-xs font-medium text-foreground">
          {t("applications.host.containsExecutableUi")}
        </p>
        <ul className="list-disc pl-5 text-xs text-ink-secondary space-y-1">
          {app.permissions.map((p) => (
            <li key={p}>
              {
                {
                  "artifacts.read": t("applications.host.perm.artifactsRead"),
                  "artifacts.write": t("applications.host.perm.artifactsWrite"),
                  "input.compose": t("applications.host.perm.inputCompose"),
                }[p]
              }
            </li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">
          {t("applications.host.sandboxRestrictions")}
        </p>
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" disabled={busy} onClick={onClose}>
          {t("applications.common.cancel")}
        </Button>
        <Button
          variant="primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await client.execute({
                type: "install-application",
                manifest: app,
              });
              onInstalled();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy
            ? t("applications.host.installing")
            : t("applications.host.allowAndInstall")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function SandboxApplication({
  client,
  instance,
  manifest,
  active,
  navigationId,
  onOpen,
  onCompose,
  onNotice,
}: {
  client: WorkspaceClient;
  instance: ApplicationInstance;
  manifest: ApplicationCatalogEntry;
  active: boolean;
  navigationId: number;
  onOpen: (id: string) => void;
  onCompose: (text: string, artifactId?: string) => ApplicationComposeResult;
  onNotice: (text: string) => void;
}) {
  useLocale();
  const textQuotes = useTextQuotes();
  const latestTextQuotes = useRef(textQuotes);
  latestTextQuotes.current = textQuotes;
  const frame = useRef<HTMLIFrameElement>(null),
    channel = useRef(crypto.randomUUID()),
    surfaceReady = useRef(false),
    listenerReady = useRef(false);
  const latest = useRef({
    client,
    instance,
    manifest,
    active,
    navigationId,
    onOpen,
    onCompose,
  });
  latest.current = {
    client,
    instance,
    manifest,
    active,
    navigationId,
    onOpen,
    onCompose,
  };
  const pending = useRef(new Set<string>());
  function context() {
    const { client, instance, manifest, active } = latest.current;
    const state = client.boot!.workspace;
    return {
      instanceId: instance.id,
      workspaceId: instance.workspaceId,
      workspaceTitle: state.projects.find((p) => p.id === instance.workspaceId)
        ?.title,
      revision: instance.revision,
      state: instance.state,
      active,
      presentation: {
        mode: manifest.ui.presentation ?? "workspace",
        // The host-owned return control cannot be removed by embedded content.
        returnControl:
          manifest.ui.presentation === "immersive"
            ? {
                left:
                  /Mac/.test(navigator.platform) &&
                  /Electron\//.test(navigator.userAgent)
                    ? 100
                    : 12,
                top: 12,
                width: 36,
                height: 32,
              }
            : null,
      },
      theme: {
        appearance: document.documentElement.dataset.appearance ?? "system",
        accent:
          frame.current?.closest<HTMLElement>(".app")?.dataset.accent ?? "cyan",
      },
      artifacts: manifest.permissions.includes("artifacts.read")
        ? [
            ...state.artifacts
              .filter((a) => a.projectId === instance.workspaceId)
              .map((a) => ({
                id: a.id,
                title: a.title,
                kind: a.content.kind,
                revision: a.revision,
              })),
            ...client.contentCatalog
              .filter(
                (entry) =>
                  entry.projectId === instance.workspaceId &&
                  !state.artifacts.some((a) => a.id === entry.id),
              )
              .map((entry) => ({
                id: entry.id,
                title: entry.title,
                kind: entry.kind,
                revision: Number(entry.observedVersionRef) || 1,
              })),
          ]
        : [],
    };
  }
  function initialize() {
    if (!surfaceReady.current || !listenerReady.current) return;
    frame.current?.contentWindow?.postMessage(
      {
        type: applicationMessagePrefix(latest.current.manifest.format) + "init",
        channel: channel.current,
        context: context(),
      },
      "*",
    );
  }
  function surfaceLoaded() {
    // Messaging readiness is independent of compositor/hit-test readiness.
    // A background host may not paint at all. If load precedes the listener
    // effect, that effect completes initialization after installing receive.
    surfaceReady.current = true;
    initialize();
  }
  useEffect(() => {
    const receive = async (event: MessageEvent) => {
      if (
        event.source !== frame.current?.contentWindow ||
        event.origin !== "null" ||
        event.data?.channel !== channel.current ||
        event.data?.type !==
          applicationMessagePrefix(latest.current.manifest.format) + "request"
      )
        return;
      const requestId = event.data.requestId;
      if (
        typeof requestId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          requestId,
        ) ||
        pending.current.has(requestId) ||
        pending.current.size >= 16
      )
        return;
      pending.current.add(requestId);
      const source = event.source as Window;
      try {
        const { client, instance, manifest, active, navigationId, onOpen } =
          latest.current;
        const identity = {
          centerId: client.boot?.centerId,
          principalId: client.boot?.principalId,
          actantId: client.boot?.actantId,
          generation: client.boot?.csrfToken,
        };
        const composeScope = {
          instanceId: instance.id,
          workspaceId: instance.workspaceId,
          applicationId: instance.applicationId,
          applicationVersion: instance.applicationVersion,
          format: manifest.format,
        };
        if (
          !active ||
          !client.boot?.workspace.applicationInstances.some(
            (i) => i.id === instance.id && i.status === "open",
          )
        )
          throw new Error(t("applications.host.sandbox.notActive"));
        const request = applicationMessageSchema.parse(event.data.request);
        const artifact = async (artifactId: string, revision?: number) => {
          if (!manifest.permissions.includes("artifacts.read"))
            throw new Error(t("applications.host.sandbox.noReadPermission"));
          const value = await client.resolveArtifact(artifactId, revision);
          if (!value || value.projectId !== instance.workspaceId)
            throw new Error(
              t("applications.host.sandbox.objectNotInWorkspace"),
            );
          return value;
        };
        let result: unknown = null;
        switch (request.method) {
          case "commentText": {
            if (!manifest.permissions.includes("input.compose"))
              throw new Error(t("applications.host.sandbox.noInputPermission"));
            const a = request.artifactId
              ? await artifact(request.artifactId, request.revision)
              : undefined;
            const revision = request.revision ?? a?.revision;
            const version = a?.versions.find((v) => v.revision === revision);
            if (a && !version)
              throw new Error(
                t("applications.host.sandbox.referencedVersionMissing"),
              );
            const bounds = frame.current!.getBoundingClientRect();
            const quoteId = latestTextQuotes.current?.comment({
              point: {
                x:
                  bounds.left +
                  Math.max(
                    0,
                    Math.min(
                      bounds.width,
                      request.point?.x ?? bounds.width / 2,
                    ),
                  ),
                y:
                  bounds.top +
                  Math.max(
                    0,
                    Math.min(
                      bounds.height,
                      request.point?.y ?? bounds.height / 2,
                    ),
                  ),
              },
              quote: {
                id: requestId,
                text: request.text,
                comment: request.comment ?? "",
                anchor: request.anchor,
                source:
                  a && version
                    ? {
                        kind: "artifact",
                        projectId: a.projectId,
                        artifactId: a.id,
                        revision: version.revision,
                        title: version.title,
                      }
                    : {
                        kind: "surface",
                        projectId: instance.workspaceId,
                        applicationInstanceId: instance.id,
                        title: manifest.title,
                      },
              },
            });
            if (!quoteId)
              throw new Error(
                t("applications.host.sandbox.commentUnavailable"),
              );
            result = { prepared: true, quoteId };
            break;
          }
          case "ready":
            result = context();
            break;
          case "saveState":
            result = await client.execute(
              {
                type: "set-application-state",
                instanceId: instance.id,
                expectedRevision: request.expectedRevision,
                state: request.state,
              },
              false,
              undefined,
              requestId,
            );
            break;
          case "readArtifact": {
            const a = await artifact(request.artifactId, request.revision),
              version = a.versions.find(
                (v) => v.revision === (request.revision ?? a.revision),
              );
            if (!version)
              throw new Error(
                t("applications.host.sandbox.objectVersionMissing"),
              );
            result = { id: a.id, ...version };
            break;
          }
          case "openArtifact":
            await artifact(request.artifactId);
            onOpen(request.artifactId);
            break;
          case "compose": {
            if (!manifest.permissions.includes("input.compose"))
              throw new Error(t("applications.host.sandbox.noInputPermission"));
            if (request.artifactId) await artifact(request.artifactId);
            const current = latest.current;
            const boot = current.client.boot;
            const liveInstance = boot?.workspace.applicationInstances.find(
              (i) => i.id === composeScope.instanceId && i.status === "open",
            );
            if (
              frame.current?.contentWindow !== source ||
              !current.active ||
              current.navigationId !== navigationId ||
              boot?.centerId !== identity.centerId ||
              boot?.principalId !== identity.principalId ||
              boot?.actantId !== identity.actantId ||
              boot?.csrfToken !== identity.generation ||
              current.instance.id !== composeScope.instanceId ||
              current.instance.workspaceId !== composeScope.workspaceId ||
              current.instance.applicationId !== composeScope.applicationId ||
              current.instance.applicationVersion !==
                composeScope.applicationVersion ||
              current.manifest.id !== composeScope.applicationId ||
              current.manifest.version !== composeScope.applicationVersion ||
              current.manifest.format !== composeScope.format ||
              !liveInstance ||
              liveInstance.workspaceId !== composeScope.workspaceId ||
              liveInstance.applicationId !== composeScope.applicationId ||
              liveInstance.applicationVersion !==
                composeScope.applicationVersion
            )
              throw new Error(t("applications.host.sandbox.scopeChanged"));
            if (
              !current.manifest.permissions.includes("input.compose") ||
              (request.artifactId &&
                !current.manifest.permissions.includes("artifacts.read"))
            )
              throw new Error(
                t("applications.host.sandbox.noPrepareInputPermission"),
              );
            const composed = current.onCompose(
              request.text,
              request.artifactId,
            );
            if (!composed.ok) throw new Error(composed.error);
            break;
          }
          case "command":
            if (!manifest.permissions.includes("artifacts.write"))
              throw new Error(t("applications.host.sandbox.noWritePermission"));
            {
              const operation = operationSchema.parse(request.operation);
              if (
                ![
                  "create-artifact",
                  "revise-artifact",
                  "annotate",
                  "link-artifacts",
                ].includes(operation.type)
              )
                throw new Error(
                  t("applications.host.sandbox.noOperationPermission"),
                );
              const inWorkspace = async (artifactId: string) => {
                const value = await client.resolveArtifact(artifactId);
                if (!value || value.projectId !== instance.workspaceId)
                  throw new Error(
                    t("applications.host.sandbox.crossWorkspaceForbidden"),
                  );
                return value;
              };
              if (operation.type === "create-artifact") {
                if (operation.projectId !== instance.workspaceId)
                  throw new Error(
                    t("applications.host.sandbox.crossWorkspaceForbidden"),
                  );
                if (
                  operation.content.kind === "task" &&
                  operation.content.runRequested > 0
                )
                  throw new Error(
                    t("applications.host.sandbox.cannotStartTaskExecution"),
                  );
              } else if (operation.type === "revise-artifact") {
                const existing = await inWorkspace(operation.artifactId);
                if (
                  operation.content.kind === "task" &&
                  (operation.content.runRequested > 0 ||
                    (existing.content.kind === "task" &&
                      existing.content.runRequested > 0))
                )
                  throw new Error(
                    t("applications.host.sandbox.cannotChangeTaskExecution"),
                  );
              } else if (operation.type === "annotate") {
                await inWorkspace(operation.artifactId);
              } else if (operation.type === "link-artifacts") {
                await inWorkspace(operation.fromId);
                await inWorkspace(operation.toId);
              }
              result = await client.execute(
                operation,
                false,
                instance.id,
                requestId,
              );
            }
            break;
        }
        if (frame.current?.contentWindow === source)
          source.postMessage(
            {
              type:
                applicationMessagePrefix(latest.current.manifest.format) +
                "response",
              channel: channel.current,
              requestId,
              result,
              context: context(),
            },
            "*",
          );
      } catch (error) {
        if (frame.current?.contentWindow === source)
          source.postMessage(
            {
              type:
                applicationMessagePrefix(latest.current.manifest.format) +
                "response",
              channel: channel.current,
              requestId,
              error:
                error instanceof Error
                  ? error.message
                  : t("applications.host.sandbox.requestFailed"),
            },
            "*",
          );
      } finally {
        pending.current.delete(requestId);
      }
    };
    window.addEventListener("message", receive);
    listenerReady.current = true;
    initialize();
    return () => {
      listenerReady.current = false;
      window.removeEventListener("message", receive);
    };
  }, []);
  useEffect(() => {
    initialize();
  }, [active, instance.revision, client.boot?.workspace.revision]);
  useEffect(() => {
    const root = frame.current?.closest(".app");
    if (!root) return;
    const observer = new MutationObserver(initialize);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["data-appearance", "data-accent"],
    });
    return () => observer.disconnect();
  }, []);
  return (
    <iframe
      ref={frame}
      className="cognitive-application-frame"
      title={t("applications.host.sandbox.iframeTitle", {
        title: manifest.title,
      })}
      sandbox="allow-scripts"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
      src={scopeCloudApiUrl(`/api/application-view/${encodeURIComponent(`${manifest.id}@${manifest.version}`)}`)}
      onLoad={surfaceLoaded}
      onError={() => onNotice(t("applications.host.sandbox.loadError"))}
    />
  );
}
import { applicationMessagePrefix } from "../../../packages/core/src/application-names.js";
