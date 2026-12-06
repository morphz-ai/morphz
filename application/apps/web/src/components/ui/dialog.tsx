import {
  useCallback,
  useRef,
  type ComponentPropsWithRef,
  type MouseEvent,
  type ReactEventHandler,
  type RefObject,
} from "react";
import { X } from "lucide-react";
import { cn } from "../../lib/utils.js";
import { useModal } from "../../useModal.js";
import { Button } from "./button.js";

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

/** Native modal dialog wired to Morphz useModal (zoom-safe centering, focus
 *  trap, Escape stack, selection & focus restoration). */
export function Dialog({
  ref,
  open = true,
  onClose,
  onCancel,
  onClick,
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
  const setRef = useCallback(
    (node: HTMLDialogElement | null) => {
      internalRef.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );
  useModal(internalRef, initialFocus, open && managedModal, fallbackFocus);

  const handleCancel: ReactEventHandler<HTMLDialogElement> = (event) => {
    onCancel?.(event);
    if (event.defaultPrevented) return;
    event.preventDefault();
    if (!busy) onClose?.();
  };

  const handleClick = (event: MouseEvent<HTMLDialogElement>) => {
    onClick?.(event);
    if (!lightDismiss || busy || !onClose) return;
    if (event.target === internalRef.current) onClose();
  };

  return (
    <dialog
      ref={setRef}
      data-slot="dialog"
      data-size={size}
      onCancel={handleCancel}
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
  "aria-label": ariaLabel = "关闭",
  ...props
}: ComponentPropsWithRef<typeof Button>) {
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={ariaLabel}
      className={cn("shrink-0 text-muted-foreground hover:text-ink", className)}
      {...props}
    >
      <X className="w-4 h-4" />
    </Button>
  );
}
