import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  PanelLeftClose,
  Pin,
  PinOff,
  Plus,
  ScrollText,
} from "lucide-react";
import { ApplicationImage } from "./ApplicationIcon.js";
import { NavigationIcon } from "./NavigationIcon.js";
import {
  cognitiveAvailabilityReason,
  presentationTitle,
  type ApplicationPresentationEntry,
} from "./application-presentation.js";
import { coreSurfaceForKey } from "./core-surface-applications.js";
import {
  AppDragGhost,
  elementCssZoom,
  type AppDragGhostState,
} from "./AppDragGhost.js";
import {
  AppShortcutMenu,
  useLongPressMenu,
  type AppShortcutMenuAnchor,
  type AppShortcutMenuItem,
} from "./AppShortcutMenu.js";
import { Button } from "./components/ui/index.js";
import {
  INBOX_SIDEBAR_KEY,
  isCognitivePinOpenable,
  isSidebarAppExpanded,
  sidebarCapabilityForKey,
} from "./sidebar-navigation-model.js";
import type { SidebarDropIndicator } from "./use-application-dock.js";

type InternalGesture = {
  pointerId: number;
  key: string;
  element: HTMLElement;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  width: number;
  stride: number;
  moved: boolean;
};

type DragPreview = {
  key: string;
  index: number | null;
  removing: boolean;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  width: number;
  stride: number;
};

function renderSidebarTemplateIcon(entry: ApplicationPresentationEntry) {
  const coreView = coreSurfaceForKey(entry.key);
  if (coreView) {
    return <NavigationIcon kind={coreView} />;
  }
  if (
    entry.kind === "builtin" &&
    entry.application.id === "morphz.script-studio"
  ) {
    return (
      <ScrollText
        className="sidebar-template-glyph"
        aria-hidden="true"
        focusable="false"
      />
    );
  }
  return (
    <ApplicationImage
      app={entry.kind === "cognitive" ? entry.metadata : entry.application}
    />
  );
}

export function PinnedSidebarNav({
  entries,
  compact,
  mobile,
  activeKey,
  inboxCount,
  dockPinnedKeys,
  expandedApps,
  externalDrop,
  navRef,
  onOpenEntry,
  onToggleExpanded,
  onPrimaryAction,
  onReorder,
  onMove,
  onRemove,
  onToggleDock,
  renderChildren,
}: {
  entries: readonly ApplicationPresentationEntry[];
  compact: boolean;
  mobile: boolean;
  activeKey: string | undefined;
  inboxCount: number;
  dockPinnedKeys: readonly string[];
  expandedApps: Readonly<Record<string, boolean>> | undefined;
  externalDrop: SidebarDropIndicator | null;
  navRef: RefObject<HTMLElement | null>;
  onOpenEntry: (entry: ApplicationPresentationEntry) => void;
  onToggleExpanded: (key: string) => void;
  onPrimaryAction: (key: string, actionId: string) => void;
  onReorder: (key: string, targetIndex: number) => void;
  onMove: (key: string, delta: -1 | 1) => void;
  onRemove: (key: string) => void;
  onToggleDock: (entry: ApplicationPresentationEntry) => void;
  renderChildren?: (key: string) => ReactNode;
}) {
  const gesture = useRef<InternalGesture | null>(null);
  const suppressClick = useRef(false);
  const [dragPreview, setDragPreview] = useState<DragPreview | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [shortcutMenu, setShortcutMenu] =
    useState<AppShortcutMenuAnchor | null>(null);

  const visibleKeys = entries.map((entry) => entry.key);
  const latest = useRef({
    entries,
    visibleKeys,
    mobile,
    onReorder,
    onRemove,
  });
  latest.current = {
    entries,
    visibleKeys,
    mobile,
    onReorder,
    onRemove,
  };

  function cancelDrag(update = true) {
    const previous = gesture.current;
    gesture.current = null;
    if (previous?.element.hasPointerCapture(previous.pointerId)) {
      previous.element.releasePointerCapture(previous.pointerId);
    }
    if (previous?.moved) suppressClick.current = true;
    if (update) setDragPreview(null);
  }

  useLayoutEffect(() => {
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && gesture.current) {
        event.preventDefault();
        event.stopPropagation();
        cancelDrag();
      }
    };
    const onBlur = () => cancelDrag();
    document.addEventListener("keydown", onEscape, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("keydown", onEscape, true);
      window.removeEventListener("blur", onBlur);
      cancelDrag(false);
    };
  }, []);

  function resolveDragTarget(
    x: number,
    y: number,
    current: InternalGesture,
  ): DragPreview {
    const container = navRef.current;
    if (!container) {
      return {
        key: current.key,
        index: null,
        removing: false,
        x,
        y,
        offsetX: current.offsetX,
        offsetY: current.offsetY,
        width: current.width,
        stride: current.stride,
      };
    }
    const box = container.getBoundingClientRect();
    const sidebarBox =
      container.closest(".sidebar")?.getBoundingClientRect() ?? box;
    const viewport = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
    const within =
      viewport &&
      x >= sidebarBox.left - 12 &&
      x <= sidebarBox.right + 28 &&
      y >= box.top - 24 &&
      y <= box.bottom + 24;
    let index: number | null = null;
    if (within) {
      const buttons = [
        ...container.querySelectorAll<HTMLElement>("[data-sidebar-key]"),
      ].filter((button) => button.dataset.sidebarKey !== current.key);
      index = buttons.findIndex((button) => {
        const rect = button.getBoundingClientRect();
        return y < (rect.top + rect.bottom) / 2;
      });
      if (index < 0) index = buttons.length;
    }
    return {
      key: current.key,
      index,
      removing: viewport && !within,
      x,
      y,
      offsetX: current.offsetX,
      offsetY: current.offsetY,
      width: current.width,
      stride: current.stride,
    };
  }

  function openMenuForEntry(
    entry: ApplicationPresentationEntry,
    index: number,
    x: number,
    y: number,
    returnFocusTo: HTMLElement | null,
  ) {
    const title = presentationTitle(entry);
    const inDock = dockPinnedKeys.includes(entry.key);
    const dockEligible =
      entry.kind !== "cognitive" || entry.inputAvailability === "selectable";
    const items: AppShortcutMenuItem[] = [
      {
        id: "remove-sidebar",
        label: "从左侧栏移除",
        icon: <PanelLeftClose />,
        onSelect: () => {
          setAnnouncement("已从左侧栏移除快捷入口；应用仍保留");
          onRemove(entry.key);
        },
      },
      ...(dockEligible
        ? [
            {
              id: "toggle-dock",
              label: inDock ? "从 Dock 移除" : "固定到 Dock",
              icon: inDock ? <PinOff /> : <Pin />,
              onSelect: () => onToggleDock(entry),
            },
          ]
        : []),
      {
        id: "move-up",
        label: "上移",
        icon: <ArrowUp />,
        disabled: index <= 0,
        onSelect: () => {
          onMove(entry.key, -1);
          setAnnouncement("已更新左侧栏顺序");
        },
      },
      {
        id: "move-down",
        label: "下移",
        icon: <ArrowDown />,
        disabled: index >= entries.length - 1,
        onSelect: () => {
          onMove(entry.key, 1);
          setAnnouncement("已更新左侧栏顺序");
        },
      },
    ];
    setShortcutMenu({
      x,
      y,
      returnFocusTo,
      label: `${title}左侧栏菜单`,
      items,
    });
  }

  const longPress = useLongPressMenu<{
    entry: ApplicationPresentationEntry;
    index: number;
  }>((payload, point) => {
    openMenuForEntry(
      payload.entry,
      payload.index,
      point.x,
      point.y,
      point.target,
    );
  });

  function handlePointerDown(
    event: PointerEvent<HTMLButtonElement>,
    entry: ApplicationPresentationEntry,
  ) {
    suppressClick.current = false;
    if (
      latest.current.mobile ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.pointerType !== "mouse" ||
      !matchMedia("(hover: hover) and (pointer: fine)").matches
    ) {
      return;
    }
    const element = event.currentTarget;
    const zoom = elementCssZoom(element);
    const rect = element.getBoundingClientRect();
    const itemEl = element.closest<HTMLElement>(".sidebar-app-item") ?? element;
    const itemRect = itemEl.getBoundingClientRect();
    const stride = itemRect.height / zoom + (compact ? 6 : 3);
    const width = compact ? 46 : rect.width / zoom;
    const offsetX = compact
      ? 23
      : Math.max(12, Math.min(width - 12, (event.clientX - rect.left) / zoom));
    const offsetY = compact
      ? 23
      : Math.max(8, Math.min(32, (event.clientY - rect.top) / zoom));
    gesture.current = {
      pointerId: event.pointerId,
      key: entry.key,
      element,
      x: event.clientX,
      y: event.clientY,
      offsetX,
      offsetY,
      width,
      stride,
      moved: false,
    };
    element.setPointerCapture(event.pointerId);
  }

  function handlePointerMove(event: PointerEvent<HTMLButtonElement>) {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (
      !current.moved &&
      Math.hypot(event.clientX - current.x, event.clientY - current.y) < 6
    ) {
      return;
    }
    current.moved = true;
    event.preventDefault();
    setDragPreview(resolveDragTarget(event.clientX, event.clientY, current));
  }

  function handlePointerUp(event: PointerEvent<HTMLButtonElement>) {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (!current.moved) {
      cancelDrag();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const target = resolveDragTarget(event.clientX, event.clientY, current);
    cancelDrag();
    if (target.removing) {
      latest.current.onRemove(current.key);
      setAnnouncement("已从左侧栏移除快捷入口；应用仍保留");
    } else if (target.index !== null) {
      latest.current.onReorder(current.key, target.index);
      setAnnouncement("已更新左侧栏顺序");
    }
  }

  function handleKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    entry: ApplicationPresentationEntry,
    index: number,
  ) {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      openMenuForEntry(
        entry,
        index,
        rect.left + rect.width / 2,
        rect.bottom + 4,
        event.currentTarget,
      );
      return;
    }
    if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      event.stopPropagation();
      onMove(entry.key, event.key === "ArrowUp" ? -1 : 1);
      setAnnouncement("已更新左侧栏顺序");
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      event.stopPropagation();
      onRemove(entry.key);
      setAnnouncement("已从左侧栏移除快捷入口；应用仍保留");
    }
  }

  const activeDropKey = externalDrop?.over
    ? externalDrop.key
    : dragPreview?.key;
  const insertionKeys = visibleKeys.filter((key) => key !== activeDropKey);
  const dropIndex = externalDrop?.over
    ? externalDrop.index
    : dragPreview?.removing
      ? null
      : (dragPreview?.index ?? null);
  const internalReordering =
    !externalDrop?.over &&
    dragPreview !== null &&
    !dragPreview.removing &&
    dropIndex !== null;
  const srcIdx = internalReordering ? visibleKeys.indexOf(dragPreview.key) : -1;
  const draggedEntry = dragPreview
    ? entries.find((entry) => entry.key === dragPreview.key)
    : undefined;
  const sidebarDragGhost: AppDragGhostState | null =
    dragPreview && draggedEntry
      ? {
          x: dragPreview.x,
          y: dragPreview.y,
          offsetX: dragPreview.offsetX,
          offsetY: dragPreview.offsetY,
          variant: compact ? "sidebar-compact" : "sidebar-row",
          width: compact ? undefined : dragPreview.width,
          icon: renderSidebarTemplateIcon(draggedEntry),
          label: presentationTitle(draggedEntry),
          intent: dragPreview.removing ? "remove" : "reorder-sidebar",
          hint: dragPreview.removing
            ? compact
              ? "松开移除"
              : "松开移除快捷入口（保留应用）"
            : undefined,
          hintPlacement: compact && dragPreview.removing ? "above" : "below",
        }
      : null;

  return (
    <>
      <nav
        ref={navRef}
        aria-label="主导航"
        className="sidebar-pinned-nav"
        data-drag-active={
          externalDrop?.active ? "external" : dragPreview ? "internal" : undefined
        }
        data-drag-over={
          externalDrop?.over || (dragPreview !== null && !dragPreview.removing)
            ? "true"
            : undefined
        }
        data-drag-reordering={internalReordering ? "true" : undefined}
        data-drop-end={
          dropIndex !== null && dropIndex === insertionKeys.length
            ? "true"
            : undefined
        }
        onDragStart={(event: DragEvent<HTMLElement>) => event.preventDefault()}
      >
        {entries.map((entry, index) => {
          const title = presentationTitle(entry);
          const capability = sidebarCapabilityForKey(entry.key);
          const expanded = Boolean(
            capability?.expandable &&
              isSidebarAppExpanded(expandedApps, entry.key),
          );
          const unavailable =
            entry.kind === "cognitive" && !isCognitivePinOpenable(entry);
          const unavailableReason =
            entry.kind === "cognitive" ? cognitiveAvailabilityReason(entry) : "";
          const badgeCount =
            entry.key === INBOX_SIDEBAR_KEY ? inboxCount : undefined;
          const isCurrent = activeKey === entry.key;
          const insertIdx = insertionKeys.indexOf(entry.key);
          const dropBefore =
            dropIndex !== null && insertIdx >= 0 && dropIndex === insertIdx;
          const shiftY =
            internalReordering &&
            srcIdx >= 0 &&
            dropIndex !== null &&
            index !== srcIdx
              ? index < srcIdx && insertIdx >= dropIndex
                ? dragPreview!.stride
                : index > srcIdx && insertIdx < dropIndex
                  ? -dragPreview!.stride
                  : 0
              : 0;
          const touchHandlers = longPress({ entry, index });

          return (
            <div
              key={entry.key}
              className="sidebar-app-item"
              style={
                shiftY !== 0
                  ? ({
                      "--sidebar-drag-shift": `${shiftY}px`,
                    } as CSSProperties)
                  : undefined
              }
              data-expanded={expanded && !compact ? "true" : undefined}
              data-drop-before={dropBefore ? "true" : undefined}
              data-drag-source={dragPreview?.key === entry.key ? "true" : undefined}
            >
              <div className="sidebar-app-row">
                <Button
                  unstyled
                  className="sidebar-app-trigger"
                  data-sidebar-key={entry.key}
                  data-app-kind={entry.kind}
                  data-unavailable={unavailable ? "true" : undefined}
                  aria-current={isCurrent ? "page" : undefined}
                  aria-label={
                    badgeCount !== undefined ? `${title} ${badgeCount}` : title
                  }
                  aria-description={unavailableReason || undefined}
                  title={
                    unavailableReason
                      ? `${title} · ${unavailableReason}`
                      : badgeCount !== undefined
                        ? `${title} (${badgeCount})`
                        : title
                  }
                  onPointerDown={(event) => {
                    touchHandlers.onPointerDown(event);
                    handlePointerDown(event, entry);
                  }}
                  onPointerMove={(event) => {
                    touchHandlers.onPointerMove(event);
                    handlePointerMove(event);
                  }}
                  onPointerUp={(event) => {
                    touchHandlers.onPointerUp();
                    handlePointerUp(event);
                  }}
                  onPointerCancel={() => {
                    touchHandlers.onPointerCancel();
                    cancelDrag();
                  }}
                  onLostPointerCapture={() => cancelDrag()}
                  onClickCapture={(event: MouseEvent<HTMLButtonElement>) => {
                    touchHandlers.onClickCapture(event);
                    if (event.defaultPrevented) return;
                    if (suppressClick.current && event.detail !== 0) {
                      suppressClick.current = false;
                      event.preventDefault();
                      event.stopPropagation();
                    }
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    openMenuForEntry(
                      entry,
                      index,
                      event.clientX,
                      event.clientY,
                      event.currentTarget,
                    );
                  }}
                  onKeyDown={(event) => handleKeyDown(event, entry, index)}
                  onClick={() => onOpenEntry(entry)}
                >
                  <span
                    className="sidebar-app-icon-wrap"
                    data-icon-tone="template"
                    aria-hidden="true"
                  >
                    {renderSidebarTemplateIcon(entry)}
                    {compact && badgeCount !== undefined && badgeCount > 0 && (
                      <span className="sidebar-app-compact-badge">
                        {badgeCount > 99 ? "99+" : badgeCount}
                      </span>
                    )}
                    {compact && unavailable && (
                      <span className="sidebar-app-compact-dot" />
                    )}
                  </span>
                  {!compact && <span className="sidebar-nav-label">{title}</span>}
                  {!compact && badgeCount !== undefined && (
                    <small className="sidebar-app-count">{badgeCount}</small>
                  )}
                </Button>
                {!compact && capability && (
                  <div className="sidebar-app-controls">
                    <Button
                      unstyled
                      className="sidebar-app-chevron"
                      aria-label={`${expanded ? "收起" : "展开"}${title}`}
                      aria-expanded={expanded}
                      title={`${expanded ? "收起" : "展开"}${title}`}
                      onClick={() => onToggleExpanded(entry.key)}
                    >
                      <ChevronRight aria-hidden="true" />
                    </Button>
                    {capability.primaryAction && (
                      <Button
                        unstyled
                        className="sidebar-app-action"
                        aria-label={capability.primaryAction.label}
                        title={capability.primaryAction.label}
                        onClick={() =>
                          onPrimaryAction(entry.key, capability.primaryAction!.id)
                        }
                      >
                        <Plus aria-hidden="true" />
                      </Button>
                    )}
                  </div>
                )}
              </div>
              {!compact && capability?.expandable && expanded && renderChildren && (
                <div className="sidebar-app-children">
                  {renderChildren(entry.key)}
                </div>
              )}
            </div>
          );
        })}
      </nav>
      <AppDragGhost ghost={sidebarDragGhost} />
      <span className="sr-only" role="status">
        {announcement}
      </span>
      <AppShortcutMenu
        menu={shortcutMenu}
        onClose={() => setShortcutMenu(null)}
      />
    </>
  );
}
