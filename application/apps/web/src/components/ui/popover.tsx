import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

export function PopoverSurface({
  className,
  ...props
}: ComponentPropsWithRef<"div">) {
  return (
    <div
      data-slot="popover"
      className={cn(
        "rounded-card border border-border-strong bg-[var(--studio-surface-popover)] text-popover-foreground shadow-popover backdrop-blur-[var(--studio-popup-blur)]",
        className,
      )}
      {...props}
    />
  );
}

export function MenuSurface({
  className,
  ...props
}: ComponentPropsWithRef<"div">) {
  return (
    <div
      role="menu"
      data-slot="menu-surface"
      className={cn(
        "flex flex-col gap-0.5 rounded-[10px] border border-border-strong bg-[var(--studio-surface-popover)] p-1 text-popover-foreground shadow-popover backdrop-blur-[var(--studio-popup-blur)]",
        className,
      )}
      {...props}
    />
  );
}

export function MenuItem({
  className,
  destructive = false,
  type = "button",
  ...props
}: ComponentPropsWithRef<"button"> & { destructive?: boolean }) {
  return (
    <button
      type={type}
      role="menuitem"
      data-slot="menu-item"
      className={cn(
        "flex w-full items-center gap-2 rounded-[6px] px-2.5 py-1.5 text-left text-[12px] font-normal transition-colors duration-100",
        "min-h-[30px] [@media(pointer:coarse)]:min-h-[44px]",
        destructive
          ? "text-destructive hover:bg-destructive/10"
          : "text-foreground hover:bg-hover",
        "disabled:pointer-events-none disabled:opacity-45",
        className,
      )}
      {...props}
    />
  );
}
