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
              "ui-checkbox shrink-0 cursor-pointer",
              "focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2",
              "disabled:cursor-not-allowed disabled:opacity-45",
              className,
            )
      }
      {...props}
    />
  );
}
