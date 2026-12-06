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
        "flex flex-col items-center justify-center gap-2.5 rounded-card border border-border bg-surface/65 px-8 py-12 text-center shadow-small",
        className,
      )}
      {...props}
    >
      {icon && (
        <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-brand-soft text-brand-strong ring-1 ring-inset ring-border">
          {icon}
        </div>
      )}
      <h2 className="m-0 text-[14px] font-semibold tracking-[-0.01em] text-foreground">
        {title}
      </h2>
      {description && (
        <p className="max-w-[380px] text-[12.5px] leading-relaxed text-muted-foreground">
          {description}
        </p>
      )}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
