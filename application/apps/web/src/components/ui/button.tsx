import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

export const buttonVariants = cva(
  [
    "inline-flex items-center justify-center gap-1.5 whitespace-nowrap font-medium",
    "rounded-control text-[13px] leading-5 transition-[background-color,border-color,color,box-shadow,scale] duration-150 active:scale-[0.985] motion-reduce:active:scale-none",
    "focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2",
    "disabled:pointer-events-none disabled:opacity-45",
    "[@media(pointer:coarse)]:min-h-[44px]",
  ],
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground [box-shadow:var(--studio-elevation-small),inset_0_1px_0_rgba(255,255,255,0.28)] hover:bg-brand-strong",
        primary:
          "bg-primary text-primary-foreground [box-shadow:var(--studio-elevation-small),inset_0_1px_0_rgba(255,255,255,0.28)] hover:bg-brand-strong",
        secondary:
          "border border-input [background:var(--studio-control-glass)] text-foreground [box-shadow:var(--studio-elevation-small),var(--studio-glass-specular-edge)] hover:[background:var(--studio-control-glass-hover)] hover:border-border-strong",
        outline:
          "border border-input [background:var(--studio-control-glass)] text-foreground [box-shadow:var(--studio-elevation-small),var(--studio-glass-specular-edge)] hover:[background:var(--studio-control-glass-hover)] hover:border-border-strong",
        ghost: "bg-transparent text-ink-secondary hover:bg-hover hover:text-ink",
        destructive:
          "bg-destructive text-destructive-foreground shadow-small hover:opacity-90",
        "destructive-ghost":
          "bg-transparent text-destructive hover:bg-destructive/10",
        link: "bg-transparent text-brand-strong underline-offset-4 hover:underline p-0 h-auto [@media(pointer:coarse)]:min-h-0",
      },
      size: {
        default: "h-8 px-3 py-1.5 text-[13px] leading-5",
        sm: "h-8 px-2.5 py-1 text-[13px] leading-5",
        xs: "h-6 px-2 py-0.5 text-[11px] leading-4 rounded-[6px]",
        lg: "h-9 px-4 py-2 text-[14px] leading-5",
        icon: "h-8 w-8 p-0 shrink-0 [@media(pointer:coarse)]:h-[44px] [@media(pointer:coarse)]:w-[44px]",
        "icon-sm":
          "h-7 w-7 p-0 shrink-0 [@media(pointer:coarse)]:h-[44px] [@media(pointer:coarse)]:w-[44px]",
        "icon-xs":
          "h-6 w-6 p-0 shrink-0 gap-0 rounded-[6px] [@media(pointer:coarse)]:h-[44px] [@media(pointer:coarse)]:w-[44px]",
      },
    },
    compoundVariants: [
      { variant: "link", size: "default", class: "h-auto p-0" },
    ],
    defaultVariants: {
      variant: "ghost",
      size: "default",
    },
  },
);

export type ButtonProps = ComponentPropsWithRef<"button"> &
  VariantProps<typeof buttonVariants> & {
    /** Opt out of default CVA utility classes when `@layer components` governs geometry. */
    unstyled?: boolean;
  };

export function Button({
  className,
  variant,
  size,
  unstyled = false,
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      data-slot="button"
      data-variant={unstyled ? "unstyled" : (variant ?? "ghost")}
      data-size={unstyled ? "none" : (size ?? "default")}
      className={unstyled ? className : cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}
