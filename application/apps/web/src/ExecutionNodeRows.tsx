import { Check, Cloud, Monitor, Smartphone } from "lucide-react";
import { ComposerBrowserIcon } from "./ComposerBrowserIcon.js";
import type { ComposerTargetOption } from "./ComposerSessionPermissions.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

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
  useLocale();
  return targets.map((target) => {
    const DisplayIcon = target.isCloud
      ? Cloud
      : target.isMobile
        ? Smartphone
        : Monitor;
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
            target.detail,
            target.isLocalEdge && target.hostName !== target.label
              ? target.hostName
              : "",
            target.workspaceRoot
              ? t("execution.nodeRows.workspaceDir", {
                  path: target.workspaceRoot,
                })
              : "",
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
            aria-label={t("execution.nodeRows.renameAriaLabel", {
              label: target.label,
            })}
            disabled={disabled}
            onClick={() => edit(target)}
          >
            {t("execution.nodeRows.edit")}
          </Button>
        )}
      </div>
    );
  });
}
