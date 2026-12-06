import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

/** Native checkbox styled as a 32x20px macOS capsule switch with 44px coarse touch target. */
export function Switch({
  className,
  style,
  checked,
  ...props
}: Omit<ComponentPropsWithRef<"input">, "type">) {
  return (
    <span
      data-slot="switch"
      style={style}
      className={cn(
        "relative inline-flex items-center justify-center shrink-0",
        "min-w-[32px] min-h-[32px] [@media(pointer:coarse)]:min-w-[44px] [@media(pointer:coarse)]:min-h-[44px]",
        className,
      )}
    >
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        className="peer absolute inset-0 m-0 h-full w-full cursor-pointer opacity-0"
        {...props}
      />
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none relative inline-flex h-[20px] w-[32px] items-center rounded-full border border-border-strong bg-surface-subtle transition-colors duration-150",
          "peer-checked:border-brand-strong peer-checked:bg-primary",
          "peer-focus-visible:outline-2 peer-focus-visible:outline-ring peer-focus-visible:outline-offset-2",
          "peer-disabled:opacity-45",
          "after:block after:h-[14px] after:w-[14px] after:translate-x-[2px] after:rounded-full after:border after:border-border-strong after:bg-canvas after:shadow-xs after:transition-transform after:duration-150",
          "peer-checked:after:translate-x-[14px]",
        )}
      />
    </span>
  );
}
