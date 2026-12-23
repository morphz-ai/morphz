import type { ReactNode } from "react";
import { ArrowLeft, AlertCircle, CheckCircle2, Info, TriangleAlert } from "lucide-react";
import { Button } from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";

export type SettingsScope = "device" | "account" | "workspace";

export function SettingsScopeBadge({ scope }: { scope: SettingsScope }) {
  useLocale();
  const label =
    scope === "device"
      ? t("settings.scope.device")
      : scope === "account"
        ? t("settings.scope.account")
        : t("settings.scope.workspace");
  return (
    <span className="settings-scope-badge" data-scope={scope}>
      {label}
    </span>
  );
}

export function SettingsPageHeader({
  title,
  description,
  scope,
  actions,
  id,
}: {
  title: string;
  description?: string;
  scope?: SettingsScope;
  actions?: ReactNode;
  id?: string;
}) {
  return (
    <header className="settings-page-header" id={id}>
      <div className="settings-page-header-text">
        <div className="settings-page-title-row">
          <h2>{title}</h2>
          {scope && <SettingsScopeBadge scope={scope} />}
        </div>
        {description && <p className="settings-page-desc">{description}</p>}
      </div>
      {actions && <div className="settings-page-header-actions">{actions}</div>}
    </header>
  );
}

export function SettingsSubpageHeader({
  title,
  backLabel,
  onBack,
  disabled = false,
  actions,
}: {
  title: string;
  backLabel: string;
  onBack?: () => void;
  disabled?: boolean;
  actions?: ReactNode;
}) {
  return (
    <header className="settings-subpage-header">
      <div className="settings-subpage-header-left">
        {onBack && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={disabled}
            aria-label={backLabel}
            title={backLabel}
            onClick={onBack}
          >
            <ArrowLeft size={16} aria-hidden="true" />
          </Button>
        )}
        <h2>{title}</h2>
      </div>
      {actions && <div className="settings-page-header-actions">{actions}</div>}
    </header>
  );
}

export function SettingsGroup({
  id,
  title,
  description,
  scope,
  actions,
  highlighted = false,
  className = "",
  ariaLabel,
  children,
}: {
  id?: string;
  title?: string;
  description?: string;
  scope?: SettingsScope;
  actions?: ReactNode;
  highlighted?: boolean;
  className?: string;
  ariaLabel?: string;
  children: ReactNode;
}) {
  return (
    <div
      id={id}
      className={`settings-group${highlighted ? " settings-card-highlight" : ""}${className ? ` ${className}` : ""}`}
      role={ariaLabel ? "region" : undefined}
      aria-label={ariaLabel}
    >
      {(title || scope || actions) && (
        <div className="settings-group-header">
          <div className="settings-group-title-wrap">
            {title && <h3 className="settings-group-title">{title}</h3>}
            {scope && <SettingsScopeBadge scope={scope} />}
          </div>
          {actions && <div className="settings-group-actions">{actions}</div>}
        </div>
      )}
      {description && <p className="settings-group-desc">{description}</p>}
      <div className="settings-group-card">{children}</div>
    </div>
  );
}

export function SettingsRow({
  as = "div",
  id,
  htmlFor,
  label,
  description,
  descriptionId,
  control,
  children,
  className = "",
  align = "center",
}: {
  as?: "div" | "label";
  id?: string;
  htmlFor?: string;
  label?: ReactNode;
  description?: ReactNode;
  descriptionId?: string;
  control?: ReactNode;
  children?: ReactNode;
  className?: string;
  align?: "center" | "start";
}) {
  const inner = children ?? (
    <>
      <div className="settings-row-text">
        {label && <div className="settings-row-label">{label}</div>}
        {description && (
          <div className="settings-row-desc" id={descriptionId}>
            {description}
          </div>
        )}
      </div>
      {control && <div className="settings-row-control">{control}</div>}
    </>
  );
  const cls = `settings-row-item${align === "start" ? " is-start" : ""}${className ? ` ${className}` : ""}`;
  if (as === "label") {
    return (
      <label id={id} htmlFor={htmlFor} className={cls}>
        {inner}
      </label>
    );
  }
  return (
    <div id={id} className={cls}>
      {inner}
    </div>
  );
}

export function SettingsSegmented<T extends string>({
  ariaLabel,
  value,
  options,
  disabled = false,
  onChange,
  className = "",
}: {
  ariaLabel: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: ReactNode; disabled?: boolean }>;
  disabled?: boolean;
  onChange: (next: T) => void;
  className?: string;
}) {
  return (
    <div
      className={`settings-segmented${className ? ` ${className}` : ""}`}
      role="group"
      aria-label={ariaLabel}
    >
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <Button
            key={opt.value}
            type="button"
            variant="ghost"
            size="xs"
            className={
              active
                ? "settings-segmented-btn bg-[var(--studio-segment-active)] text-[var(--studio-ink)] [box-shadow:var(--studio-elevation-small)] font-semibold hover:bg-[var(--studio-segment-active)]"
                : "settings-segmented-btn text-[var(--studio-ink-secondary)]"
            }
            aria-pressed={active}
            disabled={disabled || opt.disabled}
            onClick={() => {
              if (!active) onChange(opt.value);
            }}
          >
            {opt.label}
          </Button>
        );
      })}
    </div>
  );
}

export function SettingsInlineBanner({
  tone = "info",
  role,
  action,
  children,
  className = "",
}: {
  tone?: "info" | "success" | "warning" | "error";
  role?: "status" | "alert";
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const Icon =
    tone === "error"
      ? AlertCircle
      : tone === "warning"
        ? TriangleAlert
        : tone === "success"
          ? CheckCircle2
          : Info;
  const computedRole = role ?? (tone === "error" ? "alert" : "status");
  return (
    <div
      className={`settings-banner${className ? ` ${className}` : ""}`}
      data-tone={tone}
      role={computedRole}
    >
      <Icon size={15} className="settings-banner-icon" aria-hidden="true" />
      <div className="settings-banner-body">{children}</div>
      {action && <div className="settings-banner-action">{action}</div>}
    </div>
  );
}
