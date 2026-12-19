import { useRef, type KeyboardEventHandler, type ReactNode, type RefObject } from "react";
import { Search, X } from "lucide-react";
import { Button, Input } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

/** Local to collection toolbars. Clearing keeps the user's current scope. */
export function CollectionSearch({
  label,
  value,
  onChange,
  inputRef,
  className = "",
  clearLabel,
  type = "text",
  size = "default",
  placeholder = label,
  title,
  maxLength,
  disabled,
  autoFocus,
  onKeyDown,
  trailing,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  className?: string;
  clearLabel?: string;
  type?: "text" | "search";
  size?: "default" | "compact";
  placeholder?: string;
  title?: string;
  maxLength?: number;
  disabled?: boolean;
  autoFocus?: boolean;
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>;
  trailing?: ReactNode;
}) {
  useLocale();
  const resolvedClearLabel = clearLabel ?? t("library.common.clearSearch");
  const local = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? local;
  const clear = () => {
    onChange("");
    ref.current?.focus();
  };
  return (
    <div
      className={`search-field collection-search ${className}`.trim()}
      data-size={size === "compact" ? "compact" : undefined}
      title={title}
    >
      <Search aria-hidden="true" />
      <Input
        unstyled
        ref={ref}
        aria-label={label}
        type={type}
        placeholder={placeholder}
        value={value}
        maxLength={maxLength}
        disabled={disabled}
        autoFocus={autoFocus}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (
            event.defaultPrevented ||
            event.key !== "Escape" ||
            event.nativeEvent.isComposing ||
            !value
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          clear();
        }}
      />
      {value && !disabled && (
        <Button
          size="icon-xs"
          aria-label={resolvedClearLabel}
          title={resolvedClearLabel}
          onClick={clear}
        >
          <X aria-hidden="true" />
        </Button>
      )}
      {trailing}
    </div>
  );
}
