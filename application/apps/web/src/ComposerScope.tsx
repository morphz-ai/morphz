import type { ReactNode } from "react";
import { ChevronDown, Link2, X } from "lucide-react";
import { ComposerOptions } from "./ComposerOptions.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

/** Explain the actual next-input scope; opening it never navigates or sends. */
export function ComposerScope({
  label,
  description,
  children,
  expandable = false,
  showPlainScope = true,
  dismissal,
  onOpenChange,
}: {
  label: string;
  description?: string;
  children?: ReactNode;
  expandable?: boolean;
  /** An implicit personal desk is routing, not a visible association. */
  showPlainScope?: boolean;
  /** Unlinks the next input, never its project/Session owner or open surface. */
  dismissal?: { label: string; disabled?: boolean; onRemove(): void };
  onOpenChange?(open: boolean): void;
}) {
  useLocale();
  if (!expandable && !showPlainScope) return null;
  const summary = !expandable ? (
    <span
      className="composer-scope-label"
      title={description || label}
      aria-label={t("conversation.scope.ariaLabel", {
        description: description || label,
      })}
    >
      <Link2 aria-hidden="true" />
      <span>{label}</span>
    </span>
  ) : (
    <ComposerOptions
      label={t("conversation.scope.label")}
      description={description || label}
      menuLabel={t("conversation.scope.menuLabel")}
      triggerClassName="composer-scope-trigger"
      menuClassName="composer-scope-menu"
      triggerIcon={
        <>
          <Link2 />
          <span>{label}</span>
          <ChevronDown />
        </>
      }
      options={[]}
      header={<h3>{t("conversation.scope.menuLabel")}</h3>}
      persistentContent={children || <p>{description || label}</p>}
      onOpenChange={onOpenChange}
    />
  );
  if (!dismissal) return summary;
  return (
    <div className="composer-scope-association">
      {summary}
      <Button
        unstyled
        className="icon-button composer-scope-remove"
        aria-label={dismissal.label}
        title={dismissal.label}
        disabled={dismissal.disabled}
        onClick={dismissal.onRemove}
      >
        <X aria-hidden="true" />
      </Button>
    </div>
  );
}
