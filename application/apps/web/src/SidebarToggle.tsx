import type { KeyboardEventHandler, MouseEventHandler } from "react";
import { IconButton } from "./ui/IconButton.js";
import { t, useLocale } from "./i18n/index.js";

/** The same visibility control for the two sides of the Host window. */
export function SidebarToggle({
  side,
  expanded,
  controls,
  className = "",
  title,
  onClick,
  onContextMenu,
  onKeyDown,
}: {
  side: "left" | "right";
  expanded: boolean;
  controls: string;
  className?: string;
  title?: string;
  onClick: () => void;
  onContextMenu?: MouseEventHandler<HTMLButtonElement>;
  onKeyDown?: KeyboardEventHandler<HTMLButtonElement>;
}) {
  useLocale();
  const label =
    side === "left"
      ? expanded
        ? t("common_a.sidebar.hideLeft")
        : t("common_a.sidebar.showLeft")
      : expanded
        ? t("common_a.sidebar.hideRight")
        : t("common_a.sidebar.showRight");
  return (
    <IconButton
      controlRole="sidebar-visibility"
      iconId={side === "left" ? "panel-left" : "panel-right"}
      className={`icon-button sidebar-visibility-toggle ${className}`}
      aria-label={label}
      title={title ?? label}
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
    />
  );
}
