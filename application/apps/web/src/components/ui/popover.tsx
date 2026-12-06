import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

export function PopoverSurface({
  className,
  ...props
}: ComponentPropsWithRef<"div">) {
  return (
    <div
      data-slot="popover"
      className={cn("popover-surface", className)}
      {...props}
    />
  );
}
