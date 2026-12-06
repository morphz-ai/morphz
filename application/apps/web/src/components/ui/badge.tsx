import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

export const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium leading-tight whitespace-nowrap shrink-0 tabular-nums tracking-[0.005em]",
  {
    variants: {
      variant: {
        default: "bg-surface-subtle text-ink-secondary border border-border",
        accent: "bg-brand-soft text-brand-strong border border-brand/20",
        outline: "border border-border-strong text-ink-secondary bg-transparent",
        success: "bg-success/12 text-success border border-success/20",
        warning: "bg-warning/12 text-warning border border-warning/20",
        destructive:
          "bg-destructive/12 text-destructive border border-destructive/20",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export type BadgeProps = ComponentPropsWithRef<"span"> &
  VariantProps<typeof badgeVariants> & {
    unstyled?: boolean;
  };

export function Badge({
  className,
  variant,
  unstyled = false,
  ...props
}: BadgeProps) {
  return (
    <span
      data-slot="badge"
      className={unstyled ? className : cn(badgeVariants({ variant }), className)}
      {...props}
    />
  );
}
