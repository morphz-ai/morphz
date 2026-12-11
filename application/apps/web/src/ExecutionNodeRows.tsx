import { Check, Cloud, Monitor, PencilLine } from "lucide-react";
import { ComposerBrowserIcon } from "./ComposerBrowserIcon.js";
import type { ComposerTargetOption } from "./ComposerSessionPermissions.js";
import { Button } from "./components/ui/index.js";

export function ExecutionNodeRows({
  targets,
  disabled,
  select,
  edit,
  canEdit,
}: {
  targets: ComposerTargetOption[];
  disabled: boolean;
  select(target: ComposerTargetOption): void;
  edit(target: ComposerTargetOption): void;
  canEdit(target: ComposerTargetOption): boolean;
}) {
  return targets.map((target) => {
    const DisplayIcon = target.isCloud ? Cloud : Monitor;
    return (
      <div
        className="composer-target-row"
        key={target.id}
        role="presentation"
        data-selected={target.selected || undefined}
      >
        <Button
          unstyled
          type="button"
          className="composer-target-choice"
          role="menuitemradio"
          aria-label={target.label}
          aria-description={target.detail}
          aria-checked={target.selected}
          title={[
            target.label,
            target.isLocalEdge && target.hostName !== target.label
              ? target.hostName
              : "",
            target.workspaceRoot ? `工作目录：${target.workspaceRoot}` : "",
          ]
            .filter(Boolean)
            .join(" · ")}
          disabled={disabled}
          onClick={() => select(target)}
        >
          {target.isBrowser ? (
            <ComposerBrowserIcon
              brand={target.browserBrand}
              online={target.online}
            />
          ) : (
            <DisplayIcon
              className="composer-target-icon"
              data-online={target.online}
              aria-hidden="true"
            />
          )}
          <span className="composer-option-label">
            <span>{target.label}</span>
            {target.detail && <small>{target.detail}</small>}
          </span>
          {target.selected && (
            <Check className="composer-option-check" aria-hidden="true" />
          )}
        </Button>
        {canEdit(target) && (
          <Button
            unstyled
            type="button"
            className="composer-target-edit"
            role="menuitem"
            aria-label={`重命名 ${target.label}`}
            title="重命名"
            onClick={() => edit(target)}
          >
            <PencilLine size={14} aria-hidden="true" />
          </Button>
        )}
      </div>
    );
  });
}
