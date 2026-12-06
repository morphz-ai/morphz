import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

export function Separator({
  className,
  orientation = "horizontal",
  ...props
}: ComponentPropsWithRef<"div"> & { orientation?: "horizontal" | "vertical" }) {
  return (
    <div
      role="separator"
      aria-orientation={orientation}
      data-slot="separator"
      className={cn(
        "shrink-0 bg-border",
        orientation === "horizontal" ? "h-px w-full" : "h-full w-px",
        className,
      )}
      {...props}
    />
  );
}
