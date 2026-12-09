import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

export function Textarea({
  className,
  unstyled = false,
  ...props
}: ComponentPropsWithRef<"textarea"> & { unstyled?: boolean }) {
  return (
    <textarea
      data-slot="textarea"
      className={
        unstyled
          ? className
          : cn(
              "flex w-full min-w-0 rounded-control border border-input bg-canvas px-2.5 py-2 text-[13px] text-foreground leading-relaxed resize-y transition-[border-color,background-color,box-shadow] duration-150 hover:border-border-strong",
              "placeholder:text-muted-foreground",
              "focus:outline-2 focus:outline-brand-strong focus:-outline-offset-2 focus:border-brand-strong focus:shadow-none",
              "disabled:cursor-not-allowed disabled:opacity-50",
              "[@media(pointer:coarse)]:text-[16px]",
              className,
            )
      }
      {...props}
    />
  );
}
