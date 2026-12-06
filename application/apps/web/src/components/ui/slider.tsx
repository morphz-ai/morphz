import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

export function Slider({
  className,
  unstyled = false,
  ...props
}: Omit<ComponentPropsWithRef<"input">, "type"> & { unstyled?: boolean }) {
  return (
    <input
      type="range"
      data-slot="slider"
      className={
        unstyled
          ? className
          : cn(
              "w-full p-0 border-0 bg-transparent accent-brand cursor-pointer",
              "focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2",
              "disabled:cursor-not-allowed disabled:opacity-45",
              className,
            )
      }
      {...props}
    />
  );
}
