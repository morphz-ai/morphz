import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils.js";

/** Standard vertical form field label wrapping an input, select, or textarea. */
export function Field({
  className,
  ...props
}: ComponentPropsWithRef<"label">) {
  return (
    <label
      data-slot="field"
      className={cn("field", className)}
      {...props}
    />
  );
}

/** Multi-control field group sharing one accessible label without multi-control <label> nesting. */
export function FieldGroup({
  className,
  role = "group",
  ...props
}: ComponentPropsWithRef<"div">) {
  return (
    <div
      data-slot="field-group"
      role={role}
      className={cn("field", className)}
      {...props}
    />
  );
}

/** Standard alert banner for form validation and submission errors. */
export function FieldError({
  className,
  role = "alert",
  ...props
}: ComponentPropsWithRef<"p">) {
  return (
    <p
      data-slot="field-error"
      role={role}
      className={cn("form-error", className)}
      {...props}
    />
  );
}
