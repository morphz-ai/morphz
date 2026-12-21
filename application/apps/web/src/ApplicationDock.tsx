import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { ChevronDown, PanelLeft, PanelLeftClose, Pin, PinOff, X } from "lucide-react";
import type { ApplicationCatalogEntry } from "../../../packages/core/src/applications.js";
import { ComposerOptions } from "./ComposerOptions.js";
import {
  AppIcon,
  ApplicationImage,
  ApplicationLauncherIcon,
} from "./ApplicationIcon.js";
import { pinnedPresentationApplications } from "./application-dock-model.js";
import {
  normalizeApplicationPresentation,
  presentationKey,
  presentationTitle,
  presentationVersion,
  type ApplicationPresentationEntry,
  type CognitiveApplicationEntry,
} from "./application-presentation.js";
import {
  useApplicationDockInteraction,
  type SidebarDropIndicator,
} from "./use-application-dock.js";
import { Button } from "./components/ui/index.js";
import {
  AppDragGhost,
  type AppDragGhostIntent,
  type AppDragGhostState,
} from "./AppDragGhost.js";
import {
  AppShortcutMenu,
  useLongPressMenu,
  type AppShortcutMenuAnchor,
  type AppShortcutMenuItem,
} from "./AppShortcutMenu.js";
import { isSidebarPinnableEntry } from "./sidebar-navigation-model.js";
import {
  coreSurfaceForApplication,
  type CoreSurfaceView,
} from "./core-surface-applications.js";
import { isExperimentalPresentationEntry } from "./experimental-applications.js";
import { t, useLocale } from "./i18n/index.js";

export function ApplicationDock({
  applications,
  pinned,
  activeKey,
  compactWithExchange = false,
  hasDesktopBrowser = true,
  includeExperimental = true,
  onPinned,
  onLaunch,
  cognitiveChoice,
  onManage,
  sidebarPinned,
  onPinSidebar,
  onDropSidebar,
  sidebarDropTargetRef,
  onSidebarDragState,
  onOpenCoreSurface,
  runningKeys,
  closingKeys,
  runningUnpinned,
  showRunningTray = false,
  onActivateRunning,
  onCloseRunning,
}: {
  applications: readonly (
    ApplicationCatalogEntry | ApplicationPresentationEntry
  )[];
  pinned?: string[];
  activeKey?: string;
  compactWithExchange?: boolean;
  hasDesktopBrowser?: boolean;
  includeExperimental?: boolean;
  onPinned(keys: string[]): void;
  onLaunch(app: ApplicationCatalogEntry): Promise<void>;
  cognitiveChoice?: {
    scopeKey: string;
    selectedKey?: string;
    disabled?: boolean;
    onChoose(entry: CognitiveApplicationEntry, scopeKey: string): void;
    onOpen?(entry: CognitiveApplicationEntry, scopeKey: string): void;
  };
  onManage(): void;
  sidebarPinned?: readonly string[];
  onPinSidebar?: (key: string) => void;
  onDropSidebar?: (key: string, index: number | null) => void;
  sidebarDropTargetRef?: RefObject<HTMLElement | null>;
  onSidebarDragState?: (state: SidebarDropIndicator | null) => void;
  onOpenCoreSurface?: (view: CoreSurfaceView) => void;
  runningKeys?: readonly string[];
  closingKeys?: ReadonlySet<string>;
  runningUnpinned?: readonly ApplicationPresentationEntry[];
  showRunningTray?: boolean;
  onActivateRunning?: (entry: ApplicationPresentationEntry) => void;
  onCloseRunning?: (key: string) => void;
}) {
  useLocale();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const launching = useRef(false);
  const dockRef = useRef<HTMLDivElement>(null);
  const shortcuts = useRef<HTMLDivElement>(null);
  const pins = useRef<HTMLDivElement>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const mobileToggle = useRef<HTMLButtonElement>(null);
  const collapseButton = useRef<HTMLButtonElement>(null);
  const menuScope = useRef<string | undefined>(undefined);
  const [desktopCompact, setDesktopCompact] = useState(false);
  const [mobileDrawer, setMobileDrawer] = useState(false);
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [shortcutMenu, setShortcutMenu] =
    useState<AppShortcutMenuAnchor | null>(null);
  const mobileExpandedRef = useRef(false);
  const menuOpenRef = useRef(false);
  mobileExpandedRef.current = mobileExpanded;
  menuOpenRef.current = menuOpen;
  const compact = desktopCompact || (mobileDrawer && !mobileExpanded);

  function focusToggleBeforeHide() {
    const toggle = mobileToggle.current;
    if (!toggle) return false;
    toggle.hidden = false;
    toggle.focus({ preventScroll: true });
    return document.activeElement === toggle;
  }

  function collapseMobile(restoreFocus = false) {
    if (
      restoreFocus ||
      (dockRef.current?.contains(document.activeElement) &&
        document.activeElement !== mobileToggle.current)
    ) {
      focusToggleBeforeHide();
    }
    setMobileExpanded(false);
  }

  function expandMobile() {
    const dock = dockRef.current;
    if (dock && document.activeElement === mobileToggle.current) {
      dock.setAttribute("data-mobile-expanded", "true");
      dock.removeAttribute("data-compact");
      const target =
        pins.current?.querySelector<HTMLElement>("button:not(:disabled)") ??
        launcher.current;
      target?.focus({ preventScroll: true });
    }
    setMobileExpanded(true);
  }

  useLayoutEffect(() => {
    const panel = shortcuts.current?.closest<HTMLElement>(".exchange-panel");
    if (!panel) return;
    const measure = () => {
      const narrow = window.innerWidth <= 560;
      const keepExpandedForMenu = narrow && menuOpenRef.current;
      if (keepExpandedForMenu && !mobileExpandedRef.current) {
        setMobileExpanded(true);
      }
      const nextDesktopCompact =
        !narrow && compactWithExchange && panel.clientWidth <= 440;
      // Move focus synchronously to an already-mounted node before hiding the
      // currently focused button, so focus never briefly drops to document.body.
      if (
        narrow &&
        !mobileExpandedRef.current &&
        !keepExpandedForMenu &&
        dockRef.current?.contains(document.activeElement) &&
        document.activeElement !== mobileToggle.current
      ) {
        focusToggleBeforeHide();
      } else if (
        !narrow &&
        (document.activeElement === mobileToggle.current ||
          document.activeElement === collapseButton.current)
      ) {
        dockRef.current?.removeAttribute("data-mobile-drawer");
        dockRef.current?.removeAttribute("data-compact");
        launcher.current?.focus({ preventScroll: true });
      } else if (
        nextDesktopCompact &&
        pins.current?.contains(document.activeElement)
      ) {
        launcher.current?.focus({ preventScroll: true });
      }
      setMobileDrawer((previous) => (previous === narrow ? previous : narrow));
      if (!narrow) setMobileExpanded(false);
      setDesktopCompact((previous) =>
        previous === nextDesktopCompact ? previous : nextDesktopCompact,
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [compactWithExchange]);

  useEffect(() => {
    if (!mobileDrawer || !mobileExpanded || menuOpen) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node | null;
      if (target && dockRef.current?.contains(target)) return;
      collapseMobile(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      collapseMobile(true);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [mobileDrawer, mobileExpanded, menuOpen]);
  const runningSet = new Set(runningKeys ?? []);
  const entries = normalizeApplicationPresentation(applications);
  const cognitiveVersionCounts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.kind !== "cognitive") continue;
    cognitiveVersionCounts.set(
      entry.metadata.appId,
      (cognitiveVersionCounts.get(entry.metadata.appId) ?? 0) + 1,
    );
  }
  const fixed = pinnedPresentationApplications(entries, pinned, {
    includeBrowser: hasDesktopBrowser,
    includeExperimental,
  });
  // A project-local catalog can hide pins belonging to another work scene.
  // Editing one visible shortcut must not remove those saved preferences.
  const keys = pinned ?? fixed.map(presentationKey);
  const entriesByKey = new Map(entries.map((entry) => [entry.key, entry]));
  const interaction = useApplicationDockInteraction({
    keys,
    available: entries.map(presentationKey),
    busy,
    compact,
    shortcuts,
    onPinned,
    sidebarDropTargetRef,
    canPinToSidebar: (key) => {
      const entry = entriesByKey.get(key);
      return entry ? isSidebarPinnableEntry(entry) : false;
    },
    onSidebarDrop: onDropSidebar,
    onSidebarDragState,
  });
  function openAppContextMenu(
    app: ApplicationPresentationEntry,
    x: number,
    y: number,
    returnFocusTo: HTMLElement | null,
  ) {
    const key = presentationKey(app);
    const title = presentationTitle(app);
    const items: AppShortcutMenuItem[] = [];
    if (onPinSidebar && isSidebarPinnableEntry(app)) {
      const inSidebar = Boolean(sidebarPinned?.includes(key));
      items.push({
        id: "toggle-sidebar",
        label: inSidebar
          ? t("applications.common.removeFromSidebar")
          : t("applications.common.pinToSidebar"),
        icon: inSidebar ? <PanelLeftClose /> : <PanelLeft />,
        onSelect: () => onPinSidebar(key),
      });
    }
    const inDock = keys.includes(key);
    items.push({
      id: "toggle-dock",
      label: inDock
        ? t("applications.common.removeFromDock")
        : t("applications.common.pinToDock"),
      icon: inDock ? <PinOff /> : <Pin />,
      onSelect: () => {
        if (inDock && returnFocusTo?.dataset.dockSource === "dock") {
          launcher.current?.focus({ preventScroll: true });
        }
        onPinned(inDock ? keys.filter((id) => id !== key) : [...keys, key]);
      },
    });
    if (runningSet.has(key) && onCloseRunning) {
      items.push({
        id: "close-running",
        label: t("applications.dock.closeApp"),
        icon: <X />,
        onSelect: () => onCloseRunning(key),
      });
    }
    setShortcutMenu({
      x,
      y,
      returnFocusTo,
      label: t("applications.common.shortcutActionsAria", { title }),
      items,
    });
  }
  const longPress = useLongPressMenu<ApplicationPresentationEntry>(
    (app, point) => openAppContextMenu(app, point.x, point.y, point.target),
  );
  function triggerContextKey(
    event: KeyboardEvent<HTMLButtonElement>,
    app: ApplicationPresentationEntry,
  ) {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      openAppContextMenu(
        app,
        rect.left + rect.width / 2,
        rect.bottom + 4,
        event.currentTarget,
      );
      return true;
    }
    return false;
  }
  const insertionKeys = fixed
    .map(presentationKey)
    .filter((key) => key !== interaction.preview?.key);
  const dockSourceOriginalIndex =
    interaction.preview?.source === "dock"
      ? fixed.findIndex(
          (app) => presentationKey(app) === interaction.preview?.key,
        )
      : -1;
  const isUnchangedDockSlot =
    interaction.preview?.source === "dock" &&
    dockSourceOriginalIndex >= 0 &&
    interaction.preview.index === dockSourceOriginalIndex;
  const draggedEntry = interaction.preview
    ? entriesByKey.get(interaction.preview.key)
    : undefined;
  const dockDragGhost: AppDragGhostState | null =
    interaction.preview && draggedEntry
      ? (() => {
          const current = interaction.preview;
          const intent: AppDragGhostIntent = current.removing
            ? "remove"
            : current.sidebarOver
              ? "pin-sidebar"
              : current.index !== null
                ? current.source === "dock"
                  ? "reorder-dock"
                  : "pin-dock"
                : "travel";
          const isPinSidebar = intent === "pin-sidebar";
          const isRemove = intent === "remove";
          return {
            x: current.x,
            y: current.y,
            offsetX: isPinSidebar ? -14 : 16,
            offsetY: isPinSidebar ? 18 : isRemove ? 42 : 20,
            variant: isPinSidebar ? "dock-pill" : "dock-icon",
            icon:
              draggedEntry.kind === "builtin" ? (
                <AppIcon app={draggedEntry.application} />
              ) : (
                <ApplicationImage
                  app={
                    draggedEntry.kind === "cognitive"
                      ? draggedEntry.metadata
                      : draggedEntry.application
                  }
                />
              ),
            label: presentationTitle(draggedEntry),
            intent,
            hint: isRemove ? t("applications.dock.dragRemoveHint") : undefined,
            hintPlacement: isRemove ? "above" : "below",
            hintClassName: isRemove ? "application-dock-drag-hint" : undefined,
          };
        })()
      : null;
  async function launch(app: ApplicationPresentationEntry, scopeKey?: string) {
    if (app.kind === "cognitive") {
      if (!cognitiveChoice?.disabled && scopeKey !== undefined) {
        (app.gui === "available" && cognitiveChoice?.onOpen
          ? cognitiveChoice.onOpen
          : cognitiveChoice?.onChoose)?.(app, scopeKey);
        if (mobileDrawer) collapseMobile(true);
      }
      return;
    }
    if (launching.current) return;
    launching.current = true;
    setBusy(true);
    setError("");
    try {
      await onLaunch(app.application);
      if (mobileDrawer) collapseMobile(true);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : t("applications.dock.launchError"),
      );
    } finally {
      launching.current = false;
      setBusy(false);
    }
  }
  return (
    <div
      ref={dockRef}
      className="application-dock"
      aria-label={t("applications.dock.ariaLabel")}
      data-compact={compact || undefined}
      data-mobile-drawer={mobileDrawer || undefined}
      data-mobile-expanded={(mobileDrawer && mobileExpanded) || undefined}
      data-dragging={interaction.preview ? true : undefined}
      {...interaction.handlers}
    >
      <div className="application-dock-buttons" ref={shortcuts}>
        <Button
          ref={mobileToggle}
          unstyled
          hidden={!mobileDrawer || mobileExpanded}
          className="application-dock-toggle"
          aria-label={t("applications.dock.expand")}
          title={t("applications.dock.expand")}
          aria-expanded={false}
          onClick={expandMobile}
        >
          <span className="application-dock-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        </Button>
        <div
          className="application-dock-pins"
          ref={pins}
          data-dock-drop-over={
            (interaction.preview &&
              interaction.preview.index !== null &&
              !isUnchangedDockSlot) ||
            undefined
          }
          data-drop-end={
            (!isUnchangedDockSlot &&
              interaction.preview?.index === insertionKeys.length) ||
            undefined
          }
        >
          {fixed.map((app) => (
            <Button
              unstyled
              className="application-dock-shortcut"
              key={presentationKey(app)}
              aria-label={
                app.kind === "cognitive"
                  ? t("applications.dock.cognitiveAria", {
                      action:
                        app.gui === "available" && cognitiveChoice?.onOpen
                          ? t("applications.common.openInterface")
                          : t("applications.common.useForThisInput"),
                      title: presentationTitle(app),
                      version: presentationVersion(app),
                    })
                  : t("applications.dock.openNamed", {
                      title: presentationTitle(app),
                    })
              }
              title={
                app.kind === "cognitive"
                  ? t("applications.dock.cognitiveTitle", {
                      title: presentationTitle(app),
                      version: presentationVersion(app),
                      action:
                        app.gui === "available" && cognitiveChoice?.onOpen
                          ? t("applications.common.openStandaloneInterface")
                          : t("applications.common.useForThisInput"),
                    })
                  : presentationTitle(app)
              }
              disabled={
                busy ||
                (app.kind === "cognitive" &&
                  (!cognitiveChoice || cognitiveChoice.disabled))
              }
              aria-pressed={
                app.kind === "cognitive" &&
                !(app.gui === "available" && cognitiveChoice?.onOpen)
                  ? cognitiveChoice?.selectedKey === app.key
                  : activeKey === presentationKey(app)
              }
              aria-description={t("applications.dock.shortcutDragDescription")}
              aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight Delete"
              data-dock-key={presentationKey(app)}
              data-dock-source="dock"
              data-running={runningSet.has(presentationKey(app)) || undefined}
              data-drag-source={
                interaction.preview?.key === presentationKey(app) || undefined
              }
              data-drop-before={
                (!isUnchangedDockSlot &&
                  interaction.preview?.index ===
                    insertionKeys.indexOf(presentationKey(app))) ||
                undefined
              }
              onKeyDown={(event) => {
                if (!triggerContextKey(event, app)) {
                  interaction.keyboard(event, presentationKey(app));
                }
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                openAppContextMenu(
                  app,
                  event.clientX,
                  event.clientY,
                  event.currentTarget,
                );
              }}
              onClick={() => {
                const coreView =
                  app.kind !== "cognitive"
                    ? coreSurfaceForApplication(app.application)
                    : undefined;
                if (coreView && onOpenCoreSurface) {
                  onOpenCoreSurface(coreView);
                  if (mobileDrawer) collapseMobile(true);
                  return;
                }
                void launch(app, cognitiveChoice?.scopeKey);
              }}
              {...longPress(app)}
            >
              {app.kind === "builtin" ? (
                <AppIcon app={app.application} />
              ) : (
                <ApplicationImage
                  app={
                    app.kind === "cognitive" ? app.metadata : app.application
                  }
                />
              )}
            </Button>
          ))}
        </div>
        {showRunningTray && runningUnpinned && runningUnpinned.length > 0 && (
          <>
            <span
              className="application-dock-running-divider"
              aria-hidden="true"
            />
            <div
              className="application-dock-running"
              role="group"
              aria-label={t("applications.dock.runningAppsAria")}
            >
              {runningUnpinned.map((app) => {
                const key = presentationKey(app);
                const title = presentationTitle(app);
                return (
                  <div key={key} className="application-dock-running-item">
                    <Button
                      unstyled
                      className="application-dock-shortcut"
                      data-running="true"
                      aria-label={t("applications.dock.switchToRunningAria", {
                        title,
                      })}
                      title={t("applications.dock.runningTitle", { title })}
                      disabled={busy}
                      aria-pressed={activeKey === key}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        openAppContextMenu(
                          app,
                          event.clientX,
                          event.clientY,
                          event.currentTarget,
                        );
                      }}
                      onClick={() => {
                        if (onActivateRunning) {
                          onActivateRunning(app);
                          if (mobileDrawer) collapseMobile(true);
                          return;
                        }
                        void launch(app, cognitiveChoice?.scopeKey);
                      }}
                      {...longPress(app)}
                    >
                      {app.kind === "builtin" ? (
                        <AppIcon app={app.application} />
                      ) : (
                        <ApplicationImage
                          app={
                            app.kind === "cognitive"
                              ? app.metadata
                              : app.application
                          }
                        />
                      )}
                    </Button>
                    {onCloseRunning && (
                      <Button
                        unstyled
                        className="application-dock-close"
                        aria-label={t("applications.dock.closeAppNamed", {
                          title,
                        })}
                        title={t("applications.dock.closeNamed", { title })}
                        disabled={closingKeys?.has(key)}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          onCloseRunning(key);
                        }}
                      >
                        <X aria-hidden="true" />
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
        {mobileDrawer && mobileExpanded && fixed.length > 0 && (
          <span className="application-dock-divider" aria-hidden="true" />
        )}
        <ComposerOptions
          triggerRef={launcher}
          label={t("applications.dock.allApps")}
          menuLabel={t("applications.dock.chooseApp")}
          triggerIcon={<ApplicationLauncherIcon />}
          triggerClassName="application-dock-shortcut"
          menuClassName={`application-dock-menu application-dock-menu-${Math.min(4, Math.max(1, entries.length))}`}
          // Opening the Launcher does not select the first app or reveal its
          // secondary pin action. Tab enters the existing launch/pin sequence.
          initialFocus="panel"
          align="center"
          horizontalAnchorRef={shortcuts}
          onOpenChange={(open) => {
            if (!open) menuScope.current = undefined;
            else if (menuScope.current === undefined)
              menuScope.current = cognitiveChoice?.scopeKey;
            setMenuOpen(open);
            interaction.setMenuOpen(open);
          }}
          options={[]}
          content={(close) => (
            <>
              <div
                className="application-dock-catalog"
                role="list"
                aria-label={t("applications.dock.authorizedAppsAria")}
              >
                {entries.map((app) => {
                  const key = presentationKey(app);
                  return (
                    <div
                      key={key}
                      className="application-dock-entry"
                      role="listitem"
                    >
                      <Button
                        unstyled
                        className="application-dock-launch"
                        aria-label={
                          app.kind === "cognitive"
                            ? t("applications.dock.cognitiveAria", {
                                action:
                                  app.gui === "available" &&
                                  cognitiveChoice?.onOpen
                                    ? t("applications.common.openInterface")
                                    : t("applications.common.useForThisInput"),
                                title: presentationTitle(app),
                                version: presentationVersion(app),
                              })
                            : t("applications.dock.openNamed", {
                                title: presentationTitle(app),
                              })
                        }
                        title={
                          app.kind === "cognitive"
                            ? t("applications.dock.cognitiveTitle", {
                                title: presentationTitle(app),
                                version: presentationVersion(app),
                                action:
                                  app.gui === "available" &&
                                  cognitiveChoice?.onOpen
                                    ? t("applications.common.openInterface")
                                    : t("applications.common.useForThisInput"),
                              })
                            : presentationTitle(app)
                        }
                        disabled={
                          busy ||
                          (app.kind === "cognitive" &&
                            (!cognitiveChoice || cognitiveChoice.disabled))
                        }
                        data-dock-key={key}
                        data-dock-source="launcher"
                        data-drag-source={
                          interaction.preview?.key === key || undefined
                        }
                        aria-description={t(
                          "applications.dock.launcherDragDescription",
                        )}
                        onKeyDown={(event) => {
                          if (!triggerContextKey(event, app)) {
                            interaction.keyboard(event, key);
                          }
                        }}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          openAppContextMenu(
                            app,
                            event.clientX,
                            event.clientY,
                            event.currentTarget,
                          );
                        }}
                        onClick={() => {
                          const scope = menuScope.current;
                          close();
                          const coreView =
                            app.kind !== "cognitive"
                              ? coreSurfaceForApplication(app.application)
                              : undefined;
                          if (coreView && onOpenCoreSurface) {
                            onOpenCoreSurface(coreView);
                            if (mobileDrawer) collapseMobile(true);
                            return;
                          }
                          void launch(app, scope);
                        }}
                        {...longPress(app)}
                      >
                        <span className="application-dock-app-icon">
                          {app.kind === "builtin" ? (
                            <AppIcon
                              app={app.application}
                              presentation="tile"
                            />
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
                        <span className="application-dock-app-name">
                          {presentationTitle(app)}
                          {app.kind === "cognitive" &&
                          (cognitiveVersionCounts.get(app.metadata.appId) ?? 0) > 1
                            ? ` ${presentationVersion(app)}`
                            : ""}
                          {isExperimentalPresentationEntry(app) && (
                            <span className="app-experimental-badge">
                              {t("applications.common.experimentalBadge")}
                            </span>
                          )}
                        </span>
                      </Button>
                    </div>
                  );
                })}
              </div>
              <Button
                unstyled
                className="application-dock-manage"
                onClick={() => {
                  close();
                  if (mobileDrawer) collapseMobile(false);
                  onManage();
                }}
              >
                {t("applications.dock.manageApps")}
              </Button>
            </>
          )}
        />
        <Button
          ref={collapseButton}
          unstyled
          hidden={!(mobileDrawer && mobileExpanded)}
          className="application-dock-collapse"
          aria-label={t("applications.dock.collapse")}
          title={t("applications.dock.collapse")}
          aria-expanded={true}
          onClick={() => collapseMobile(true)}
        >
          <ChevronDown aria-hidden="true" />
        </Button>
      </div>
      {error && (
        <p role="alert" className="application-dock-error">
          {error}
        </p>
      )}
      <span className="application-dock-announcement" role="status">
        {interaction.announcement}
      </span>
      <AppDragGhost ghost={dockDragGhost} />
      <AppShortcutMenu
        menu={shortcutMenu}
        onClose={() => setShortcutMenu(null)}
      />
    </div>
  );
}
