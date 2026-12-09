import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, Pin, PinOff } from "lucide-react";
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
import { useApplicationDockInteraction } from "./use-application-dock.js";
import { Button } from "./components/ui/index.js";

export function ApplicationDock({
  applications,
  pinned,
  activeKey,
  compactWithExchange = false,
  onPinned,
  onLaunch,
  cognitiveChoice,
  onManage,
}: {
  applications: readonly (
    ApplicationCatalogEntry | ApplicationPresentationEntry
  )[];
  pinned?: string[];
  activeKey?: string;
  compactWithExchange?: boolean;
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
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const launching = useRef(false);
  const dockRef = useRef<HTMLDivElement>(null);
  const shortcuts = useRef<HTMLDivElement>(null);
  const pins = useRef<HTMLDivElement>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const mobileToggle = useRef<HTMLButtonElement>(null);
  const pendingFocusToggle = useRef(false);
  const menuScope = useRef<string | undefined>(undefined);
  const [desktopCompact, setDesktopCompact] = useState(false);
  const [mobileDrawer, setMobileDrawer] = useState(false);
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const mobileExpandedRef = useRef(false);
  mobileExpandedRef.current = mobileExpanded;
  const compact = desktopCompact || (mobileDrawer && !mobileExpanded);

  useLayoutEffect(() => {
    const panel = shortcuts.current?.closest<HTMLElement>(".exchange-panel");
    if (!panel) return;
    const measure = () => {
      const narrow = window.innerWidth <= 560;
      const nextDesktopCompact =
        !narrow && compactWithExchange && panel.clientWidth <= 440;
      // Move focus before hiding its current node. A CSS-only breakpoint would
      // leave an invisible focus target, or dismiss the unpinned input.
      if (
        narrow &&
        !mobileExpandedRef.current &&
        dockRef.current?.contains(document.activeElement) &&
        document.activeElement !== mobileToggle.current
      ) {
        pendingFocusToggle.current = true;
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

  useLayoutEffect(() => {
    if (!pendingFocusToggle.current) return;
    if (mobileDrawer && !mobileExpanded && mobileToggle.current) {
      pendingFocusToggle.current = false;
      mobileToggle.current.focus({ preventScroll: true });
    } else if (!mobileDrawer) {
      pendingFocusToggle.current = false;
    }
  }, [mobileDrawer, mobileExpanded]);

  useEffect(() => {
    if (!mobileDrawer || !mobileExpanded || menuOpen) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node | null;
      if (target && dockRef.current?.contains(target)) return;
      setMobileExpanded(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      pendingFocusToggle.current = true;
      setMobileExpanded(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [mobileDrawer, mobileExpanded, menuOpen]);
  const entries = normalizeApplicationPresentation(applications);
  const fixed = pinnedPresentationApplications(entries, pinned);
  // A project-local catalog can hide pins belonging to another work scene.
  // Editing one visible shortcut must not remove those saved preferences.
  const keys = pinned ?? fixed.map(presentationKey);
  const interaction = useApplicationDockInteraction({
    keys,
    available: entries.map(presentationKey),
    busy,
    compact,
    shortcuts,
    onPinned,
  });
  const insertionKeys = fixed
    .map(presentationKey)
    .filter((key) => key !== interaction.preview?.key);
  async function launch(app: ApplicationPresentationEntry, scopeKey?: string) {
    if (app.kind === "cognitive") {
      if (!cognitiveChoice?.disabled && scopeKey !== undefined) {
        (app.gui === "available" && cognitiveChoice?.onOpen
          ? cognitiveChoice.onOpen
          : cognitiveChoice?.onChoose)?.(app, scopeKey);
        if (mobileDrawer) setMobileExpanded(false);
      }
      return;
    }
    if (launching.current) return;
    launching.current = true;
    setBusy(true);
    setError("");
    try {
      await onLaunch(app.application);
      if (mobileDrawer) setMobileExpanded(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "应用暂时无法打开。");
    } finally {
      launching.current = false;
      setBusy(false);
    }
  }
  return (
    <div
      ref={dockRef}
      className="application-dock"
      aria-label="应用 Dock"
      data-compact={compact || undefined}
      data-mobile-drawer={mobileDrawer || undefined}
      data-mobile-expanded={(mobileDrawer && mobileExpanded) || undefined}
      data-dragging={interaction.preview ? true : undefined}
      {...interaction.handlers}
    >
      <div className="application-dock-buttons" ref={shortcuts}>
        {mobileDrawer && !mobileExpanded && (
          <Button
            ref={mobileToggle}
            unstyled
            className="application-dock-toggle"
            aria-label="展开应用 Dock"
            title="展开应用 Dock"
            aria-expanded={false}
            onClick={() => setMobileExpanded(true)}
          >
            <span className="application-dock-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          </Button>
        )}
        <div
          className="application-dock-pins"
          ref={pins}
          data-drop-end={
            interaction.preview?.index === insertionKeys.length || undefined
          }
        >
          {fixed.map((app) => (
            <Button
              unstyled
              className="application-dock-shortcut"
              key={presentationKey(app)}
              aria-label={
                app.kind === "cognitive"
                  ? `${app.gui === "available" && cognitiveChoice?.onOpen ? "打开界面" : "用于本次输入"}：${presentationTitle(app)} ${presentationVersion(app)}`
                  : `打开${presentationTitle(app)}`
              }
              title={
                app.kind === "cognitive"
                  ? `${presentationTitle(app)} ${presentationVersion(app)} · ${app.gui === "available" && cognitiveChoice?.onOpen ? "打开独立界面" : "用于本次输入"}`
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
              aria-description="拖动调整顺序，拖出仅移除快捷入口；也可按 Alt 加左右方向键排序，Delete 取消固定"
              aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight Delete"
              data-dock-key={presentationKey(app)}
              data-dock-source="dock"
              data-drag-source={
                interaction.preview?.key === presentationKey(app) || undefined
              }
              data-drop-before={
                interaction.preview?.index ===
                  insertionKeys.indexOf(presentationKey(app)) || undefined
              }
              onKeyDown={(event) =>
                interaction.keyboard(event, presentationKey(app))
              }
              onClick={() => void launch(app, cognitiveChoice?.scopeKey)}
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
        {mobileDrawer && mobileExpanded && fixed.length > 0 && (
          <span className="application-dock-divider" aria-hidden="true" />
        )}
        <ComposerOptions
          triggerRef={launcher}
          label="全部应用"
          menuLabel="选择应用"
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
                aria-label="已授权应用"
              >
                {entries.map((app) => {
                  const key = presentationKey(app),
                    selected = keys.includes(key);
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
                            ? app.gui === "available" && cognitiveChoice?.onOpen
                              ? `打开界面：${presentationTitle(app)} ${presentationVersion(app)}`
                              : `用于本次输入：${presentationTitle(app)} ${presentationVersion(app)}`
                            : `打开${presentationTitle(app)}`
                        }
                        title={
                          app.kind === "cognitive"
                            ? `${presentationTitle(app)} ${presentationVersion(app)} · ${app.gui === "available" && cognitiveChoice?.onOpen ? "打开界面" : "用于本次输入"}`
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
                        aria-description="拖到 Dock 固定；也可使用旁边的图钉"
                        onKeyDown={(event) => interaction.keyboard(event, key)}
                        onClick={() => {
                          const scope = menuScope.current;
                          close();
                          void launch(app, scope);
                        }}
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
                          {app.kind === "cognitive"
                            ? ` ${presentationVersion(app)}`
                            : ""}
                        </span>
                      </Button>
                      <Button
                        unstyled
                        className="icon-button application-dock-pin"
                        aria-label={`${selected ? "从 Dock 移除" : "固定到 Dock"}：${presentationTitle(app)}`}
                        title={selected ? "从 Dock 移除" : "固定到 Dock"}
                        aria-pressed={selected}
                        onClick={() =>
                          onPinned(
                            selected
                              ? keys.filter((id) => id !== key)
                              : [...keys, key],
                          )
                        }
                      >
                        {selected ? <PinOff /> : <Pin />}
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
                  if (mobileDrawer) setMobileExpanded(false);
                  onManage();
                }}
              >
                在工作台管理应用
              </Button>
            </>
          )}
        />
        {mobileDrawer && mobileExpanded && (
          <Button
            unstyled
            className="application-dock-collapse"
            aria-label="收起应用 Dock"
            title="收起应用 Dock"
            aria-expanded={true}
            onClick={() => {
              pendingFocusToggle.current = true;
              setMobileExpanded(false);
            }}
          >
            <ChevronDown aria-hidden="true" />
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="application-dock-error">
          {error}
        </p>
      )}
      {interaction.preview && (
        <span className="application-dock-drag-hint" aria-hidden="true">
          {interaction.preview.removing
            ? "移除快捷入口（保留应用）"
            : interaction.preview.index !== null
              ? "松开固定到此处"
              : "拖到 Dock 固定"}
        </span>
      )}
      <span className="application-dock-announcement" role="status">
        {interaction.announcement}
      </span>
    </div>
  );
}
