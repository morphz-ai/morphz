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
  BookOpen,
  ChevronRight,
  PanelLeft,
  PanelLeftClose,
  Pin,
  PinOff,
  Plus,
  ScrollText,
  X,
} from "lucide-react";
import { ApplicationImage } from "./ApplicationIcon.js";
import { NavigationIcon } from "./NavigationIcon.js";
import {
  cognitiveAvailabilityReason,
  presentationTitle,
  type ApplicationPresentationEntry,
} from "./application-presentation.js";
import { coreSurfaceForKey } from "./core-surface-applications.js";
import { isExperimentalPresentationEntry } from "./experimental-applications.js";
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
import { t, useLocale } from "./i18n/index.js";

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

type RunningGesture = {
  pointerId: number;
  key: string;
  element: HTMLElement;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  width: number;
  moved: boolean;
};

type RunningDragPreview = {
  key: string;
  index: number | null;
  overPinned: boolean;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  width: number;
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
  if (
    entry.kind === "cognitive" &&
    entry.metadata.appId === "io.morphz.sharing"
  ) {
    return (
      <svg
        className="sidebar-template-glyph"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <rect x="2" y="5" width="20" height="14" rx="2.5" />
        <circle cx="8.5" cy="12" r="2.2" />
        <path d="M10.7 12h7.3M15.5 12v2.2M18 12v1.6" />
      </svg>
    );
  }
  if (
    entry.kind === "cognitive" &&
    entry.metadata.appId === "io.morphz.reader"
  ) {
    return (
      <BookOpen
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
  runningEntries,
  runningKeys,
  closingKeys,
  activeRunningKey,
  onOpenRunning,
  onCloseRunning,
  onPinRunning,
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
  runningEntries?: readonly ApplicationPresentationEntry[];
  runningKeys?: readonly string[];
  closingKeys?: ReadonlySet<string>;
  activeRunningKey?: string | null;
  onOpenRunning?: (entry: ApplicationPresentationEntry) => void;
  onCloseRunning?: (key: string) => void;
  onPinRunning?: (key: string, targetIndex: number | null) => void;
  renderChildren?: (key: string) => ReactNode;
}) {
  useLocale();
  const gesture = useRef<InternalGesture | null>(null);
  const runningGesture = useRef<RunningGesture | null>(null);
  const suppressClick = useRef(false);
  const suppressClickTimer = useRef<number | null>(null);
  const [dragPreview, setDragPreview] = useState<DragPreview | null>(null);
  const [runningDragPreview, setRunningDragPreview] =
    useState<RunningDragPreview | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [shortcutMenu, setShortcutMenu] =
    useState<AppShortcutMenuAnchor | null>(null);

  const visibleKeys = entries.map((entry) => entry.key);
  const runningSet = new Set(runningKeys ?? []);
  const latest = useRef({
    entries,
    visibleKeys,
    mobile,
    onReorder,
    onRemove,
    onPinRunning,
  });
  latest.current = {
    entries,
    visibleKeys,
    mobile,
    onReorder,
    onRemove,
    onPinRunning,
  };

  function cancelDrag(update = true) {
    const previous = gesture.current;
    gesture.current = null;
    if (previous?.element.hasPointerCapture(previous.pointerId)) {
      previous.element.releasePointerCapture(previous.pointerId);
    }
    const previousRunning = runningGesture.current;
    runningGesture.current = null;
    if (
      previousRunning?.element.hasPointerCapture(previousRunning.pointerId)
    ) {
      previousRunning.element.releasePointerCapture(previousRunning.pointerId);
    }
    if (previous?.moved || previousRunning?.moved) {
      suppressClick.current = true;
      if (suppressClickTimer.current !== null) {
        window.clearTimeout(suppressClickTimer.current);
      }
      suppressClickTimer.current = window.setTimeout(() => {
        suppressClick.current = false;
        suppressClickTimer.current = null;
      }, 0);
    }
    if (update) {
      setDragPreview(null);
      setRunningDragPreview(null);
    }
  }

  useLayoutEffect(() => {
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && (gesture.current || runningGesture.current)) {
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
      if (suppressClickTimer.current !== null) {
        window.clearTimeout(suppressClickTimer.current);
        suppressClickTimer.current = null;
      }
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
        label: t("shell.pinnedNav.removeSidebar"),
        icon: <PanelLeftClose />,
        onSelect: () => {
          setAnnouncement(t("shell.pinnedNav.removedAnnouncement"));
          onRemove(entry.key);
        },
      },
      ...(dockEligible
        ? [
            {
              id: "toggle-dock",
              label: inDock
                ? t("shell.pinnedNav.unpinDock")
                : t("shell.pinnedNav.pinDock"),
              icon: inDock ? <PinOff /> : <Pin />,
              onSelect: () => onToggleDock(entry),
            },
          ]
        : []),
      {
        id: "move-up",
        label: t("shell.pinnedNav.moveUp"),
        icon: <ArrowUp />,
        disabled: index <= 0,
        onSelect: () => {
          onMove(entry.key, -1);
          setAnnouncement(t("shell.pinnedNav.reorderedAnnouncement"));
        },
      },
      {
        id: "move-down",
        label: t("shell.pinnedNav.moveDown"),
        icon: <ArrowDown />,
        disabled: index >= entries.length - 1,
        onSelect: () => {
          onMove(entry.key, 1);
          setAnnouncement(t("shell.pinnedNav.reorderedAnnouncement"));
        },
      },
      ...(runningSet.has(entry.key) && onCloseRunning
        ? [
            {
              id: "close-running",
              label: t("shell.pinnedNav.closeApp"),
              icon: <X />,
              onSelect: () => onCloseRunning(entry.key),
            },
          ]
        : []),
    ];
    setShortcutMenu({
      x,
      y,
      returnFocusTo,
      label: t("shell.pinnedNav.menuLabel", { title }),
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

  function openMenuForRunningEntry(
    entry: ApplicationPresentationEntry,
    x: number,
    y: number,
    returnFocusTo: HTMLElement | null,
  ) {
    const title = presentationTitle(entry);
    const inDock = dockPinnedKeys.includes(entry.key);
    const dockEligible =
      entry.kind !== "cognitive" || entry.inputAvailability === "selectable";
    const items: AppShortcutMenuItem[] = [
      ...(onPinRunning
        ? [
            {
              id: "pin-sidebar",
              label: t("shell.pinnedNav.pinSidebar"),
              icon: <PanelLeft />,
              onSelect: () => {
                onPinRunning(entry.key, null);
                setAnnouncement(
                  t("shell.pinnedNav.pinnedAnnouncement", { title }),
                );
              },
            },
          ]
        : []),
      ...(dockEligible
        ? [
            {
              id: "toggle-dock",
              label: inDock
                ? t("shell.pinnedNav.unpinDock")
                : t("shell.pinnedNav.pinDock"),
              icon: inDock ? <PinOff /> : <Pin />,
              onSelect: () => onToggleDock(entry),
            },
          ]
        : []),
      ...(onCloseRunning
        ? [
            {
              id: "close-running",
              label: t("shell.pinnedNav.closeApp"),
              icon: <X />,
              onSelect: () => onCloseRunning(entry.key),
            },
          ]
        : []),
    ];
    if (!items.length) return;
    setShortcutMenu({
      x,
      y,
      returnFocusTo,
      label: t("shell.pinnedNav.runningMenuLabel", { title }),
      items,
    });
  }

  const runningLongPress = useLongPressMenu<{
    entry: ApplicationPresentationEntry;
  }>((payload, point) => {
    openMenuForRunningEntry(
      payload.entry,
      point.x,
      point.y,
      point.target,
    );
  });

  function resolveRunningDragTarget(
    x: number,
    y: number,
    current: RunningGesture,
  ): RunningDragPreview {
    const container = navRef.current;
    if (!container) {
      return {
        key: current.key,
        index: null,
        overPinned: false,
        x,
        y,
        offsetX: current.offsetX,
        offsetY: current.offsetY,
        width: current.width,
      };
    }
    const box = container.getBoundingClientRect();
    const sidebarBox =
      container.closest(".sidebar")?.getBoundingClientRect() ?? box;
    const within =
      x >= sidebarBox.left - 12 &&
      x <= sidebarBox.right + 28 &&
      y >= box.top - 24 &&
      y <= box.bottom + 8;
    let index: number | null = null;
    if (within) {
      const buttons = [
        ...container.querySelectorAll<HTMLElement>("[data-sidebar-key]"),
      ];
      index = buttons.findIndex((button) => {
        const rect = button.getBoundingClientRect();
        return y < (rect.top + rect.bottom) / 2;
      });
      if (index < 0) index = buttons.length;
    }
    return {
      key: current.key,
      index,
      overPinned: within,
      x,
      y,
      offsetX: current.offsetX,
      offsetY: current.offsetY,
      width: current.width,
    };
  }

  function handleRunningPointerDown(
    event: PointerEvent<HTMLButtonElement>,
    entry: ApplicationPresentationEntry,
  ) {
    if (suppressClickTimer.current !== null) {
      window.clearTimeout(suppressClickTimer.current);
      suppressClickTimer.current = null;
    }
    suppressClick.current = false;
    if (
      !latest.current.onPinRunning ||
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
    const width = compact ? 46 : rect.width / zoom;
    const offsetX = compact
      ? 23
      : Math.max(12, Math.min(width - 12, (event.clientX - rect.left) / zoom));
    const offsetY = compact
      ? 23
      : Math.max(8, Math.min(32, (event.clientY - rect.top) / zoom));
    runningGesture.current = {
      pointerId: event.pointerId,
      key: entry.key,
      element,
      x: event.clientX,
      y: event.clientY,
      offsetX,
      offsetY,
      width,
      moved: false,
    };
    element.setPointerCapture(event.pointerId);
  }

  function handleRunningPointerMove(event: PointerEvent<HTMLButtonElement>) {
    const current = runningGesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (
      !current.moved &&
      Math.hypot(event.clientX - current.x, event.clientY - current.y) < 6
    ) {
      return;
    }
    current.moved = true;
    event.preventDefault();
    setRunningDragPreview(
      resolveRunningDragTarget(event.clientX, event.clientY, current),
    );
  }

  function handleRunningPointerUp(event: PointerEvent<HTMLButtonElement>) {
    const current = runningGesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (!current.moved) {
      cancelDrag();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const target = resolveRunningDragTarget(
      event.clientX,
      event.clientY,
      current,
    );
    cancelDrag();
    if (target.overPinned && target.index !== null) {
      latest.current.onPinRunning?.(current.key, target.index);
      setAnnouncement(t("shell.pinnedNav.pinnedGenericAnnouncement"));
    }
  }

  function handlePointerDown(
    event: PointerEvent<HTMLButtonElement>,
    entry: ApplicationPresentationEntry,
  ) {
    if (suppressClickTimer.current !== null) {
      window.clearTimeout(suppressClickTimer.current);
      suppressClickTimer.current = null;
    }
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
      setAnnouncement(t("shell.pinnedNav.removedAnnouncement"));
    } else if (target.index !== null) {
      latest.current.onReorder(current.key, target.index);
      setAnnouncement(t("shell.pinnedNav.reorderedAnnouncement"));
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
      setAnnouncement(t("shell.pinnedNav.reorderedAnnouncement"));
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      event.stopPropagation();
      onRemove(entry.key);
      setAnnouncement(t("shell.pinnedNav.removedAnnouncement"));
    }
  }

  const activeDropKey = externalDrop?.over
    ? externalDrop.key
    : dragPreview?.key;
  const insertionKeys = visibleKeys.filter((key) => key !== activeDropKey);
  const dropIndex = externalDrop?.over
    ? externalDrop.index
    : runningDragPreview?.overPinned
      ? runningDragPreview.index
      : dragPreview?.removing
        ? null
        : (dragPreview?.index ?? null);
  const internalReordering =
    !externalDrop?.over &&
    !runningDragPreview?.overPinned &&
    dragPreview !== null &&
    !dragPreview.removing &&
    dropIndex !== null;
  const srcIdx = internalReordering ? visibleKeys.indexOf(dragPreview.key) : -1;
  const draggedEntry = dragPreview
    ? entries.find((entry) => entry.key === dragPreview.key)
    : undefined;
  const draggedRunningEntry = runningDragPreview
    ? runningEntries?.find((entry) => entry.key === runningDragPreview.key)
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
              ? t("shell.pinnedNav.releaseRemoveCompact")
              : t("shell.pinnedNav.releaseRemoveFull")
            : undefined,
          hintPlacement: compact && dragPreview.removing ? "above" : "below",
        }
      : runningDragPreview && draggedRunningEntry
        ? {
            x: runningDragPreview.x,
            y: runningDragPreview.y,
            offsetX: runningDragPreview.offsetX,
            offsetY: runningDragPreview.offsetY,
            variant: compact ? "sidebar-compact" : "sidebar-row",
            width: compact ? undefined : runningDragPreview.width,
            icon: renderSidebarTemplateIcon(draggedRunningEntry),
            label: presentationTitle(draggedRunningEntry),
            intent: "pin-sidebar",
            hint: runningDragPreview.overPinned
              ? compact
                ? t("shell.pinnedNav.releasePinCompact")
                : t("shell.pinnedNav.releasePinFull")
              : compact
                ? t("shell.pinnedNav.dragUpPinCompact")
                : t("shell.pinnedNav.dragUpPinFull"),
            hintPlacement: compact ? "above" : "below",
          }
        : null;

  return (
    <>
      <nav
        ref={navRef}
        aria-label={t("shell.pinnedNav.mainNavAria")}
        className="sidebar-pinned-nav"
        data-drag-active={
          externalDrop?.active || runningDragPreview?.overPinned
            ? "external"
            : dragPreview
              ? "internal"
              : undefined
        }
        data-drag-over={
          externalDrop?.over ||
          runningDragPreview?.overPinned ||
          (dragPreview !== null && !dragPreview.removing)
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
                  data-running={runningSet.has(entry.key) || undefined}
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
                  {!compact && (
                    <span className="sidebar-nav-label">
                      {title}
                      {isExperimentalPresentationEntry(entry) && (
                        <span className="app-experimental-badge">
                          {t("shell.pinnedNav.experimentalBadge")}
                        </span>
                      )}
                    </span>
                  )}
                  {!compact && badgeCount !== undefined && (
                    <small className="sidebar-app-count">{badgeCount}</small>
                  )}
                </Button>
                {!compact && capability && (
                  <div className="sidebar-app-controls">
                    <Button
                      unstyled
                      className="sidebar-app-chevron"
                      aria-label={
                        expanded
                          ? t("shell.pinnedNav.collapse", { title })
                          : t("shell.pinnedNav.expand", { title })
                      }
                      aria-expanded={expanded}
                      title={
                        expanded
                          ? t("shell.pinnedNav.collapse", { title })
                          : t("shell.pinnedNav.expand", { title })
                      }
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
      {runningEntries && runningEntries.length > 0 && (
        <>
          <div
            className="sidebar-running-divider"
            role="separator"
            aria-hidden="true"
          />
          <div
            className="sidebar-running-list"
            role="region"
            aria-label={t("shell.pinnedNav.runningAppsAria")}
            onDragStart={(event: DragEvent<HTMLElement>) =>
              event.preventDefault()
            }
          >
            {runningEntries.map((entry) => {
              const title = presentationTitle(entry);
              const isCurrent = activeRunningKey === entry.key;
              const capability = sidebarCapabilityForKey(entry.key);
              const expanded = Boolean(
                capability?.expandable &&
                  isSidebarAppExpanded(expandedApps, entry.key),
              );
              const touchHandlers = runningLongPress({ entry });
              return (
                <div
                  key={entry.key}
                  className="sidebar-running-entry"
                  data-expanded={expanded && !compact ? "true" : undefined}
                >
                  <div
                    className="sidebar-running-item"
                    data-sidebar-running-key={entry.key}
                    data-drag-source={
                      runningDragPreview?.key === entry.key ? "true" : undefined
                    }
                  >
                    <Button
                      unstyled
                      className="sidebar-running-trigger"
                      data-running="true"
                      data-app-kind={entry.kind}
                      aria-current={isCurrent ? "page" : undefined}
                      aria-pressed={isCurrent || undefined}
                      aria-label={title}
                      title={t("shell.pinnedNav.runningTitleHint", { title })}
                      onPointerDown={(event) => {
                        touchHandlers.onPointerDown(event);
                        handleRunningPointerDown(event, entry);
                      }}
                      onPointerMove={(event) => {
                        touchHandlers.onPointerMove(event);
                        handleRunningPointerMove(event);
                      }}
                      onPointerUp={(event) => {
                        touchHandlers.onPointerUp();
                        handleRunningPointerUp(event);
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
                        openMenuForRunningEntry(
                          entry,
                          event.clientX,
                          event.clientY,
                          event.currentTarget,
                        );
                      }}
                      onClick={() => onOpenRunning?.(entry)}
                    >
                      <span
                        className="sidebar-app-icon-wrap"
                        data-icon-tone="template"
                        aria-hidden="true"
                      >
                        {renderSidebarTemplateIcon(entry)}
                      </span>
                      {!compact && (
                        <span className="sidebar-nav-label">
                          {title}
                          {isExperimentalPresentationEntry(entry) && (
                            <span className="app-experimental-badge">
                              {t("shell.pinnedNav.experimentalBadge")}
                            </span>
                          )}
                        </span>
                      )}
                    </Button>
                    {(!compact && capability) || onCloseRunning ? (
                      <div className="sidebar-running-controls">
                        {!compact && capability && (
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            className="sidebar-app-chevron"
                            aria-label={
                              expanded
                                ? t("shell.pinnedNav.collapse", { title })
                                : t("shell.pinnedNav.expand", { title })
                            }
                            aria-expanded={expanded}
                            title={
                              expanded
                                ? t("shell.pinnedNav.collapse", { title })
                                : t("shell.pinnedNav.expand", { title })
                            }
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              event.stopPropagation();
                              onToggleExpanded(entry.key);
                            }}
                          >
                            <ChevronRight aria-hidden="true" />
                          </Button>
                        )}
                        {onCloseRunning && (
                          <Button
                            unstyled
                            className="sidebar-running-close"
                            aria-label={t("shell.pinnedNav.closeAppAria", {
                              title,
                            })}
                            title={t("shell.pinnedNav.closeAppTitle", { title })}
                            disabled={closingKeys?.has(entry.key)}
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              event.stopPropagation();
                              onCloseRunning(entry.key);
                            }}
                          >
                            <X aria-hidden="true" />
                          </Button>
                        )}
                      </div>
                    ) : null}
                  </div>
                  {!compact && capability?.expandable && expanded && renderChildren && (
                    <div className="sidebar-app-children">
                      {renderChildren(entry.key)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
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
