import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

export function Card({
  className,
  interactive = false,
  unstyled = false,
  ...props
}: ComponentPropsWithRef<"div"> & { interactive?: boolean; unstyled?: boolean }) {
  return (
    <div
      data-slot="card"
      className={
        unstyled
          ? className
          : cn(
              "rounded-card border border-border [background:var(--studio-card-glass)] text-card-foreground [box-shadow:var(--studio-elevation-card),var(--studio-glass-specular-edge)]",
              interactive &&
                "transition-[background,border-color,box-shadow,transform] duration-150 hover:[background:var(--studio-card-glass-hover)] hover:border-border-strong hover:[box-shadow:var(--studio-elevation-card-hover),var(--studio-glass-specular-edge)]",
              className,
            )
      }
      {...props}
    />
  );
}

export function CardHeader({
  className,
  ...props
}: ComponentPropsWithRef<"div">) {
  return (
    <div
      data-slot="card-header"
      className={cn("flex items-start justify-between gap-2.5", className)}
      {...props}
    />
  );
}

export function CardTitle({
  className,
  ...props
}: ComponentPropsWithRef<"h3">) {
  return (
    <h3
      data-slot="card-title"
      className={cn(
        "text-[13.5px] font-semibold leading-snug text-foreground m-0",
        className,
      )}
      {...props}
    />
  );
}

export function CardDescription({
  className,
  ...props
}: ComponentPropsWithRef<"p">) {
  return (
    <p
      data-slot="card-description"
      className={cn(
        "text-[12px] leading-relaxed text-muted-foreground m-0",
        className,
      )}
      {...props}
    />
  );
}

export function CardAction({
  className,
  ...props
}: ComponentPropsWithRef<"div">) {
  return (
    <div
      data-slot="card-action"
      className={cn("flex items-center gap-1 shrink-0", className)}
      {...props}
    />
  );
}

export function CardContent({
  className,
  ...props
}: ComponentPropsWithRef<"div">) {
  return (
    <div
      data-slot="card-content"
      className={cn("text-[13px] text-ink-secondary", className)}
      {...props}
    />
  );
}

export function CardFooter({
  className,
  ...props
}: ComponentPropsWithRef<"div">) {
  return (
    <div
      data-slot="card-footer"
      className={cn(
        "flex items-center justify-between gap-2 pt-2 border-t border-border text-[12px] text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}
