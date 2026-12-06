import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

export function Checkbox({
  className,
  unstyled = false,
  ...props
}: Omit<ComponentPropsWithRef<"input">, "type"> & { unstyled?: boolean }) {
  return (
    <input
      type="checkbox"
      data-slot="checkbox"
      className={
        unstyled
          ? className
          : cn(
              "h-4 w-4 shrink-0 p-0 rounded-[4px] border border-border-strong accent-brand cursor-pointer",
              "focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2",
              "disabled:cursor-not-allowed disabled:opacity-45",
              className,
            )
      }
      {...props}
    />
  );
}
