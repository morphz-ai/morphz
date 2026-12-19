import {
  useCallback,
  useEffect,
  useRef,
  type ComponentPropsWithRef,
  type MouseEvent,
  type PointerEvent,
  type ReactEventHandler,
  type RefObject,
} from "react";
import { X } from "lucide-react";
import { cn } from "../../lib/utils.js";
import { useModal } from "../../useModal.js";
import { Button } from "./button.js";
import { t, useLocale } from "../../i18n/index.js";

export type DialogProps = Omit<ComponentPropsWithRef<"dialog">, "onClose"> & {
  open?: boolean;
  onClose?: () => void;
  onCancel?: ReactEventHandler<HTMLDialogElement>;
  initialFocus?: RefObject<HTMLElement | null>;
  fallbackFocus?: (origin: HTMLElement) => HTMLElement | null;
  /** Allow clicking backdrop outside the dialog box to close (for read-only modals). */
  lightDismiss?: boolean;
  /** Set false if an external hook (e.g. useExecutionInspection) already owns useModal(ref). */
  managedModal?: boolean;
  size?: "sm" | "md" | "lg" | "xl" | "full";
  busy?: boolean;
};

function isOutsideDialogBox(dialog: HTMLDialogElement, x: number, y: number) {
  const rect = dialog.getBoundingClientRect();
  return x < rect.left || x > rect.right || y < rect.top || y > rect.bottom;
}

/** Native modal dialog wired to Morphz useModal (zoom-safe centering, focus
 *  trap, Escape stack, selection & focus restoration). */
export function Dialog({
  ref,
  open = true,
  onClose,
  onCancel,
  onClick,
  onPointerDown,
  initialFocus,
  fallbackFocus,
  lightDismiss = false,
  managedModal = true,
  size = "md",
  busy = false,
  className,
  children,
  ...props
}: DialogProps) {
  const internalRef = useRef<HTMLDialogElement>(null);
  const pointerDownOutside = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const unmountedRef = useRef(false);
  const closedNotified = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  useEffect(() => {
    if (open) closedNotified.current = false;
  }, [open]);

  const setRef = useCallback(
    (node: HTMLDialogElement | null) => {
      internalRef.current = node;
      if (typeof ref === "function") return ref(node);
      if (ref) ref.current = node;
    },
    [ref],
  );
  useModal(internalRef, initialFocus, open && managedModal, fallbackFocus);

  useEffect(() => {
    const dialog = internalRef.current;
    const vv = window.visualViewport;
    if (!open || !dialog || !vv) return;
    const updateVisualHeight = () => {
      dialog.style.setProperty(
        "--modal-visual-height",
        `${Math.max(200, Math.round(vv.height) - 24)}px`,
      );
    };
    updateVisualHeight();
    vv.addEventListener("resize", updateVisualHeight);
    return () => {
      vv.removeEventListener("resize", updateVisualHeight);
      dialog.style.removeProperty("--modal-visual-height");
    };
  }, [open]);

  const notifyClose = useCallback(() => {
    if (unmountedRef.current || !openRef.current || closedNotified.current)
      return;
    closedNotified.current = true;
    onClose?.();
  }, [onClose]);

  const handleCancel: ReactEventHandler<HTMLDialogElement> = (event) => {
    onCancel?.(event);
    if (event.defaultPrevented) return;
    if (busy) {
      event.preventDefault();
      return;
    }
    if (onClose) {
      event.preventDefault();
      notifyClose();
    }
  };

  const handleNativeClose: ReactEventHandler<HTMLDialogElement> = (event) => {
    if (event.currentTarget.open) return;
    notifyClose();
  };

  const handlePointerDown = (event: PointerEvent<HTMLDialogElement>) => {
    onPointerDown?.(event);
    const dialog = internalRef.current;
    pointerDownOutside.current = Boolean(
      lightDismiss &&
      !busy &&
      dialog &&
      (event.pointerType !== "mouse" || event.button === 0) &&
      event.target === dialog &&
      isOutsideDialogBox(dialog, event.clientX, event.clientY),
    );
  };

  const handleClick = (event: MouseEvent<HTMLDialogElement>) => {
    onClick?.(event);
    const dialog = internalRef.current;
    if (!lightDismiss || busy || !dialog) {
      pointerDownOutside.current = false;
      return;
    }
    const dismiss =
      event.target === dialog &&
      pointerDownOutside.current &&
      isOutsideDialogBox(dialog, event.clientX, event.clientY);
    pointerDownOutside.current = false;
    if (dismiss) notifyClose();
  };

  return (
    <dialog
      ref={setRef}
      data-slot="dialog"
      data-size={size}
      onCancel={handleCancel}
      onClose={handleNativeClose}
      onPointerDown={handlePointerDown}
      onClick={handleClick}
      className={cn("create-dialog", className)}
      {...props}
    >
      {children}
    </dialog>
  );
}

export function DialogHeader({
  className,
  children,
  ...props
}: ComponentPropsWithRef<"header">) {
  return (
    <header
      data-slot="dialog-header"
      className={cn(
        "flex items-center justify-between gap-2 shrink-0",
        className,
      )}
      {...props}
    >
      {children}
    </header>
  );
}

export function DialogTitle({
  className,
  ...props
}: ComponentPropsWithRef<"h2">) {
  return (
    <h2
      data-slot="dialog-title"
      className={cn(
        "text-[15px] font-semibold leading-snug text-foreground m-0",
        className,
      )}
      {...props}
    />
  );
}

export function DialogDescription({
  className,
  ...props
}: ComponentPropsWithRef<"p">) {
  return (
    <p
      data-slot="dialog-description"
      className={cn(
        "text-[12px] leading-relaxed text-muted-foreground m-0",
        className,
      )}
      {...props}
    />
  );
}

export function DialogBody({
  className,
  ...props
}: ComponentPropsWithRef<"div">) {
  return (
    <div
      data-slot="dialog-body"
      className={cn(
        "flex-1 min-h-0 overflow-y-auto flex flex-col gap-3",
        className,
      )}
      {...props}
    />
  );
}

export function DialogFooter({
  className,
  ...props
}: ComponentPropsWithRef<"footer">) {
  return (
    <footer
      data-slot="dialog-footer"
      className={cn(
        "flex flex-wrap items-center justify-end gap-2 shrink-0",
        className,
      )}
      {...props}
    />
  );
}

export function DialogClose({
  className,
  "aria-label": ariaLabel,
  ...props
}: ComponentPropsWithRef<typeof Button>) {
  useLocale();
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={ariaLabel ?? t("common_a.dialog.close")}
      className={cn("shrink-0 text-muted-foreground hover:text-ink", className)}
      {...props}
    >
      <X className="w-4 h-4" />
    </Button>
  );
}
