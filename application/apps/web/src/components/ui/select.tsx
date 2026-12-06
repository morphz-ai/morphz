import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

export function Select({
  className,
  ...props
}: ComponentPropsWithRef<"select">) {
  return (
    <select
      data-slot="select"
      className={cn(
        "h-8 min-w-0 rounded-control border border-input bg-canvas px-2 py-1 text-[12px] text-foreground leading-5",
        "focus:outline-2 focus:outline-brand-strong focus:-outline-offset-2 focus:border-brand-strong",
        "disabled:cursor-not-allowed disabled:opacity-50",
        "[@media(pointer:coarse)]:h-[44px] [@media(pointer:coarse)]:text-[16px]",
        className,
      )}
      {...props}
    />
  );
}
