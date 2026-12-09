import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

export function Input({
  className,
  type,
  unstyled = false,
  ...props
}: ComponentPropsWithRef<"input"> & { unstyled?: boolean }) {
  return (
    <input
      type={type}
      data-slot="input"
      className={
        unstyled
          ? className
          : cn(
              "flex h-8 w-full min-w-0 rounded-control border border-input bg-canvas px-2.5 py-1.5 text-[13px] text-foreground leading-5 transition-[border-color,background-color,box-shadow] duration-150 hover:border-border-strong",
              "placeholder:text-muted-foreground",
              "focus:outline-2 focus:outline-brand-strong focus:-outline-offset-2 focus:border-brand-strong focus:shadow-none",
              "disabled:cursor-not-allowed disabled:opacity-50",
              "[@media(pointer:coarse)]:h-[44px] [@media(pointer:coarse)]:text-[16px]",
              className,
            )
      }
      {...props}
    />
  );
}
