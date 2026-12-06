import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

export function Tabs({
  className,
  ...props
}: ComponentPropsWithRef<"div">) {
  return (
    <div
      data-slot="tabs"
      className={cn("flex flex-col gap-2 min-w-0", className)}
      {...props}
    />
  );
}

export function TabsList({
  className,
  ...props
}: ComponentPropsWithRef<"div">) {
  return (
    <div
      role="tablist"
      data-slot="tabs-list"
      className={cn(
        "inline-flex items-center gap-0.5 rounded-control border border-border bg-surface-subtle p-0.5 min-w-0 max-w-full overflow-x-auto",
        className,
      )}
      {...props}
    />
  );
}

export function TabsTrigger({
  className,
  active,
  type = "button",
  ...props
}: ComponentPropsWithRef<"button"> & { active?: boolean }) {
  return (
    <button
      type={type}
      role="tab"
      aria-selected={active}
      data-slot="tabs-trigger"
      data-state={active ? "active" : "inactive"}
      className={cn(
        "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[6px] px-2.5 py-1 text-[12px] font-medium transition-colors duration-100",
        "min-h-[28px] [@media(pointer:coarse)]:min-h-[44px]",
        active
          ? "bg-canvas text-foreground shadow-small"
          : "text-muted-foreground hover:text-foreground hover:bg-hover/60",
        className,
      )}
      {...props}
    />
  );
}

export function TabsContent({
  className,
  ...props
}: ComponentPropsWithRef<"div">) {
  return (
    <div
      role="tabpanel"
      data-slot="tabs-content"
      className={cn("min-w-0 outline-none", className)}
      {...props}
    />
  );
}
