import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

export function Select({
  className,
  unstyled = false,
  ...props
}: ComponentPropsWithRef<"select"> & { unstyled?: boolean }) {
  const isListbox = Boolean(
    props.multiple || (props.size != null && props.size > 1),
  );
  return (
    <select
      data-slot="select"
      data-styled={!unstyled && !isListbox ? "true" : undefined}
      className={
        unstyled
          ? className
          : cn(
              "min-w-0 rounded-control border border-input bg-canvas px-2.5 py-1.5 text-[13px] text-foreground leading-5 transition-[border-color,background-color] duration-150 hover:border-border-strong hover:bg-surface",
              !isListbox && "h-8 appearance-none pr-7 cursor-pointer",
              "focus:outline-2 focus:outline-brand-strong focus:-outline-offset-2 focus:border-brand-strong focus:shadow-none",
              "disabled:cursor-not-allowed disabled:opacity-50",
              !isListbox && "[@media(pointer:coarse)]:h-[44px]",
              "[@media(pointer:coarse)]:text-[16px]",
              className,
            )
      }
      {...props}
    />
  );
}
