import type { ComponentPropsWithRef, ReactNode } from "react";
import { cn } from "../../lib/utils.js";

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
  ...props
}: ComponentPropsWithRef<"div"> & {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div
      data-slot="empty-state"
      className={cn(
        "flex flex-col items-center justify-center gap-2 rounded-card border border-dashed border-border px-6 py-10 text-center",
        className,
      )}
      {...props}
    >
      {icon && (
        <div className="flex h-9 w-9 items-center justify-center rounded-control bg-surface-subtle text-muted-foreground">
          {icon}
        </div>
      )}
      <h2 className="m-0 text-[13px] font-medium text-foreground">{title}</h2>
      {description && (
        <p className="max-w-[360px] text-[12px] leading-relaxed text-muted-foreground">
          {description}
        </p>
      )}
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}
