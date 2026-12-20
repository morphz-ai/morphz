import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Check, MoreHorizontal } from "lucide-react";
import { Button, PopoverSurface } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

export type ComposerOption = {
  id?: string;
  label: string;
  text?: string;
  detail?: string;
  icon: ReactNode;
  onSelect: () => void;
  action?: boolean;
  disabled?: boolean;
  destructive?: boolean;
  title?: string;
  pressed?: boolean;
  shortcut?: string;
  keyShortcut?: string;
};

/** A local, nonmodal popover: no new input scope and no draft mutation. */
export function ComposerOptions({
  model,
  unread,
  options,
  label: labelProp,
  description,
  triggerTitle,
  menuLabel: menuLabelProp,
  below = false,
  align = "end",
  horizontalAnchorRef,
  placement = "vertical",
  matchTriggerWidth = false,
  mobileSheet = false,
  modelControl,
  triggerIcon = <MoreHorizontal />,
  triggerClassName = "icon-button composer-more",
  menuClassName = "",
  header,
  content,
  persistentContent,
  triggerRef,
  initialFocus = "control",
  singleChoice = false,
  triggerDisabled = false,
  onOpenChange,
}: {
  model?: string;
  unread?: boolean;
  options: ComposerOption[];
  label?: string;
  description?: string;
  triggerTitle?: string;
  menuLabel?: string;
  below?: boolean;
  /** Left-side input tools open towards the content, not over navigation. */
  align?: "start" | "center" | "end";
  /** Launcher centres over its shortcut group, not the last trigger button. */
  horizontalAnchorRef?: RefObject<HTMLElement | null>;
  /** Sidebar identity menus open beside their button into the content. */
  placement?: "vertical" | "right";
  /** Expanded sidebar menus share both edges with their full-width trigger. */
  matchTriggerWidth?: boolean;
  /** The primary input tools opt into the narrow-screen bottom sheet. */
  mobileSheet?: boolean;
  modelControl?: ReactNode;
  triggerIcon?: ReactNode;
  triggerClassName?: string;
  menuClassName?: string;
  header?: ReactNode;
  content?: (close: () => void) => ReactNode;
  /** Keep stateful input tools mounted while this menu is closed. */
  persistentContent?: ReactNode | ((close: () => void) => ReactNode);
  triggerRef?: RefObject<HTMLButtonElement | null>;
  /** A settings group can receive initial focus without selecting a value. */
  initialFocus?: "control" | "panel";
  /** An icon-bearing single selection, with truthful checked menu items. */
  singleChoice?: boolean;
  triggerDisabled?: boolean;
  /** Persistent input controls may read only while their popover is open. */
  onOpenChange?(open: boolean): void;
}) {
  useLocale();
  const label = labelProp ?? t("conversation.options.moreLabel");
  const menuLabel = menuLabelProp ?? t("conversation.options.menuLabel");
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [keyboardNavigation, setKeyboardNavigation] = useState(false);

  useLayoutEffect(() => {
    if (triggerDisabled) setOpen(false);
  }, [triggerDisabled]);

  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  useLayoutEffect(() => {
    onOpenChangeRef.current?.(open);
  }, [open]);

  useLayoutEffect(() => {
    const element = panel.current!;
    if (!open) return;
    // Use the top layer so the working canvas cannot clip this compact menu.
    element.showPopover();
    const position = () => {
      // Rects include CSS zoom, whereas offset dimensions and left/top use
      // layout pixels. Keep all positioning in the popover's layout space;
      // do not infer zoom from its animated (possibly scaled) visible rect.
      let zoom = (element as HTMLElement & { currentCSSZoom?: number })
        .currentCSSZoom;
      if (!zoom) {
        zoom = 1;
        for (
          let node: HTMLElement | null = element;
          node;
          node = node.parentElement
        )
          zoom *= Number.parseFloat(getComputedStyle(node).zoom) || 1;
      }
      const rect = trigger.current!.getBoundingClientRect();
      const horizontalRect =
        horizontalAnchorRef?.current?.getBoundingClientRect() ?? rect;
      const anchor = {
        left: rect.left / zoom,
        right: rect.right / zoom,
        top: rect.top / zoom,
        bottom: rect.bottom / zoom,
      };
      const vv = window.visualViewport;
      const zoomed = (vv?.scale ?? 1) > 1.05;
      const vvTop = !zoomed && vv ? Math.max(0, vv.offsetTop) / zoom : 0;
      const vvLeft = !zoomed && vv ? Math.max(0, vv.offsetLeft) / zoom : 0;
      const viewport = {
        left: vvLeft,
        top: vvTop,
        width: Math.min(innerWidth, vv?.width ?? innerWidth) / zoom,
        height: Math.min(innerHeight, vv?.height ?? innerHeight) / zoom,
      };
      const viewportRight = viewport.left + viewport.width;
      const viewportBottom = viewport.top + viewport.height;
      const isMobileSheet =
        mobileSheet &&
        window.matchMedia("(max-width: 560px)").matches &&
        !matchTriggerWidth &&
        !trigger.current?.closest(".composer-options");
      if (isMobileSheet) {
        element.dataset.mobileSheet = "true";
        element.style.width = "";
        element.style.minWidth = "";
        element.style.maxWidth = "";
        element.style.maxHeight = "";
        element.style.left = "";
        element.style.top = "";
        return;
      }
      delete element.dataset.mobileSheet;
      const sideSpace = viewportRight - anchor.right - 16;
      const right = placement === "right" && sideSpace >= 160;
      element.style.width = matchTriggerWidth
        ? `${anchor.right - anchor.left}px`
        : "";
      element.style.minWidth = matchTriggerWidth ? "0" : "";
      element.style.maxWidth = `${Math.max(1, right ? sideSpace : viewport.width - 16)}px`;
      const spaceAbove = anchor.top - viewport.top;
      const spaceBelow = viewportBottom - anchor.bottom;
      element.style.maxHeight = `${Math.max(80, (right ? viewport.height : below ? spaceBelow : spaceAbove) - 16)}px`;
      // Anchor using stable layout dimensions, independent of reveal effects.
      const bounds = {
        width: element.offsetWidth,
        height: element.offsetHeight,
      };
      const left = right
        ? anchor.right + 8
        : align === "center"
          ? (horizontalRect.left + horizontalRect.right) / (2 * zoom) -
            bounds.width / 2
          : align === "start"
            ? anchor.left
            : anchor.right - bounds.width;
      element.style.left = `${Math.max(viewport.left + 8, Math.min(left, viewportRight - bounds.width - 8))}px`;
      element.style.top = `${Math.max(viewport.top + 8, Math.min(right ? anchor.bottom - bounds.height : below ? anchor.bottom + 4 : anchor.top - bounds.height - 8, viewportBottom - bounds.height - 8))}px`;
    };
    position();
    const resize = new ResizeObserver(position);
    resize.observe(element);
    if (matchTriggerWidth) resize.observe(trigger.current!);
    window.visualViewport?.addEventListener("resize", position);
    window.visualViewport?.addEventListener("scroll", position);
    // The shortcut group has an intrinsic width: its position can move when
    // a containing work surface resizes without changing the group itself.
    // Observe that actual layout chain too (including CSS-zoom changes), not
    // just the panel/group dimensions or an early window resize notification.
    for (
      let anchor = horizontalAnchorRef?.current ?? null;
      anchor;
      anchor = anchor.parentElement
    )
      resize.observe(anchor);
    if (initialFocus === "panel") element.focus({ preventScroll: true });
    else {
      const controls = Array.from(
        element.querySelectorAll<HTMLElement>(
          "button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary",
        ),
      ).filter((control) => control.getClientRects().length > 0);
      const selected = singleChoice
        ? controls.find(
            (control) => control.getAttribute("aria-checked") === "true",
          )
        : undefined;
      (selected ?? controls[0])?.focus({ preventScroll: true });
    }
    let pointerInside = false;
    const isInside = (target: EventTarget | null) =>
      target instanceof Node &&
      (element.contains(target) ||
        Boolean(trigger.current?.contains(target)) ||
        (target instanceof Element &&
          Boolean(target.closest('[data-app-shortcut-menu="true"]'))));
    const isAncestorOfSelf = (target: EventTarget | null) =>
      target instanceof Node &&
      (target.contains(element) ||
        Boolean(trigger.current && target.contains(trigger.current)));
    const onPointerDown = (event: PointerEvent) => {
      if (element.dataset.mobileSheet === "true" && event.target === element) {
        const rect = element.getBoundingClientRect();
        const outside =
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom;
        if (outside) {
          pointerInside = false;
          setOpen(false);
          return;
        }
      }
      if (isInside(event.target)) {
        pointerInside = true;
      } else {
        pointerInside = false;
        setOpen(false);
      }
    };
    const clearPointerInside = () => {
      pointerInside = false;
    };
    const onFocusIn = (event: FocusEvent) => {
      if (isInside(event.target)) return;
      // Safari (macOS & iOS) does not focus <button> on pointer press;
      // mousedown walks focus up to the nearest focusable ancestor (e.g. an
      // enclosing popover with tabindex="-1") before click fires.
      if (pointerInside && isAncestorOfSelf(event.target)) return;
      setOpen(false);
    };
    // Native modal key handling runs before React's delegated key handler.
    // A nested menu owns Escape first; otherwise the surrounding dialog's
    // native cancel closes the whole reading surface instead of this menu.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeToTrigger();
    };
    const onDocumentEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // When a control inside the open popover unmounts (e.g. inline logout),
      // focus can transiently drop to body before rAF focus restoration runs.
      if (
        event.target === document.body ||
        event.target === document.documentElement
      ) {
        event.preventDefault();
        event.stopPropagation();
        closeToTrigger();
      }
    };
    element.addEventListener("keydown", escape);
    document.addEventListener("keydown", onDocumentEscape);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("mouseup", clearPointerInside, true);
    document.addEventListener("click", clearPointerInside, true);
    document.addEventListener("pointercancel", clearPointerInside, true);
    document.addEventListener("keydown", clearPointerInside, true);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      delete element.dataset.mobileSheet;
      element.hidePopover();
      element.removeEventListener("keydown", escape);
      document.removeEventListener("keydown", onDocumentEscape);
      resize.disconnect();
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("mouseup", clearPointerInside, true);
      document.removeEventListener("click", clearPointerInside, true);
      document.removeEventListener("pointercancel", clearPointerInside, true);
      document.removeEventListener("keydown", clearPointerInside, true);
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      window.visualViewport?.removeEventListener("resize", position);
      window.visualViewport?.removeEventListener("scroll", position);
    };
  }, [
    open,
    below,
    align,
    horizontalAnchorRef,
    placement,
    matchTriggerWidth,
    mobileSheet,
    initialFocus,
    singleChoice,
  ]);

  function closeToTrigger() {
    // Modal hooks capture the stable trigger, never a disappearing menu item.
    trigger.current?.focus({ preventScroll: true });
    setOpen(false);
  }

  return (
    <>
      <Button
        unstyled
        ref={(element) => {
          trigger.current = element;
          if (triggerRef) triggerRef.current = element;
        }}
        className={triggerClassName}
        aria-label={label}
        aria-description={description}
        title={
          triggerTitle ?? (description ? `${label} · ${description}` : label)
        }
        aria-controls={id}
        aria-expanded={open}
        aria-haspopup={singleChoice ? "menu" : undefined}
        aria-describedby={unread ? `${id}-unread` : undefined}
        disabled={triggerDisabled}
        onKeyDown={(event) => {
          if (singleChoice && ["ArrowDown", "ArrowUp"].includes(event.key)) {
            event.preventDefault();
            event.stopPropagation();
            setKeyboardNavigation(true);
            setOpen(true);
          }
        }}
        onClick={(event) => {
          setKeyboardNavigation(event.detail === 0);
          setOpen(!open);
        }}
      >
        {triggerIcon}
        {unread && (
          <span className="unread-label" id={`${id}-unread`}>
            {t("conversation.options.unread")}
          </span>
        )}
      </Button>
      <PopoverSurface
        ref={panel}
        id={id}
        popover="manual"
        inert={!open}
        className={`composer-options ${menuClassName}`}
        role={singleChoice ? "menu" : "group"}
        aria-label={menuLabel}
        tabIndex={-1}
        data-keyboard-navigation={keyboardNavigation || undefined}
        onPointerDownCapture={() => setKeyboardNavigation(false)}
        onKeyDown={(event) => {
          if (
            ["Tab", "ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)
          )
            setKeyboardNavigation(true);
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            closeToTrigger();
          } else if (
            ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) &&
            !(
              event.target instanceof Element &&
              event.target.matches("select,input,textarea")
            )
          ) {
            const controls = Array.from(
              panel.current!.querySelectorAll<HTMLElement>(
                "button:not(:disabled), summary",
              ),
            ).filter((control) => control.getClientRects().length > 0);
            if (!controls.length) return;
            event.preventDefault();
            // Nested menus own their navigation; a parent must not move focus
            // a second time or accidentally act on the neighbouring control.
            event.stopPropagation();
            const current = controls.indexOf(
              document.activeElement as HTMLElement,
            );
            const next =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? controls.length - 1
                  : current < 0
                    ? event.key === "ArrowDown"
                      ? 0
                      : controls.length - 1
                    : (current +
                        (event.key === "ArrowDown" ? 1 : -1) +
                        controls.length) %
                      controls.length;
            controls[next]?.focus();
          }
        }}
      >
        {header}
        {typeof persistentContent === "function"
          ? persistentContent(closeToTrigger)
          : persistentContent}
        {open && content?.(closeToTrigger)}
        {options.map((option) => (
          <Button
            unstyled
            key={option.id ?? option.label}
            role={
              singleChoice
                ? option.action
                  ? "menuitem"
                  : "menuitemradio"
                : undefined
            }
            aria-label={option.label}
            aria-description={option.detail}
            title={option.title}
            aria-pressed={singleChoice ? undefined : option.pressed}
            aria-checked={
              singleChoice && !option.action ? !!option.pressed : undefined
            }
            data-option-action={option.action || undefined}
            aria-keyshortcuts={option.keyShortcut}
            data-destructive={option.destructive ? "true" : undefined}
            disabled={option.disabled}
            onClick={() => {
              closeToTrigger();
              option.onSelect();
            }}
          >
            {option.icon}
            {option.detail ? (
              <span className="composer-option-label">
                <span>{option.text ?? option.label}</span>
                <small>{option.detail}</small>
              </span>
            ) : (
              <span>{option.text ?? option.label}</span>
            )}
            {option.shortcut && <kbd>{option.shortcut}</kbd>}
            {singleChoice && option.pressed && (
              <Check className="composer-option-check" aria-hidden="true" />
            )}
          </Button>
        ))}
        {open && modelControl}
        {model && !modelControl && (
          <div className="composer-model">
            <span>{t("conversation.options.currentModel")}</span>
            <span>{model}</span>
          </div>
        )}
      </PopoverSurface>
    </>
  );
}
