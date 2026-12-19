import { Plus } from "lucide-react";
import { Button } from "./ui/index.js";
import { t, useLocale } from "../i18n/index.js";

/** The toolbar hides the text at compact widths. Keep the full action name. */
export function CollectionCreateButton({
  label,
  text,
  onClick,
  disabled,
}: {
  label: string;
  text?: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  useLocale();
  const resolvedText = text ?? t("library.common.create");
  return (
    <Button
      variant="secondary"
      size="sm"
      className="secondary-action"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
    >
      <Plus className="w-3.5 h-3.5" aria-hidden="true" />
      <span className="toolbar-action-label">{resolvedText}</span>
    </Button>
  );
}
