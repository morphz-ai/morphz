import type { KeyboardEventHandler, MouseEventHandler } from "react";
import { IconButton } from "./ui/IconButton.js";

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
  const label =
    side === "left"
      ? expanded
        ? "隐藏侧边栏"
        : "显示侧边栏"
      : expanded
        ? "隐藏右侧栏"
        : "显示右侧栏";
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
