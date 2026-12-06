import { type ReactNode } from "react";
import {
  Dialog,
  DialogClose,
  DialogHeader,
  DialogTitle,
} from "../../components/ui/index.js";

export function StudioDialog({
  title,
  children,
  onClose,
  compact = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  compact?: boolean;
}) {
  return (
    <Dialog
      className={`script-dialog${compact ? " script-dialog-compact" : ""}`}
      size={compact ? "sm" : "md"}
      aria-label={title}
      onClose={onClose}
    >
      <DialogHeader className="items-center">
        <DialogTitle>{title}</DialogTitle>
        <DialogClose aria-label="关闭" onClick={onClose} />
      </DialogHeader>
      {children}
    </Dialog>
  );
}
