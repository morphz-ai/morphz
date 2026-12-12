import { useRef, type RefObject } from "react";
import { Search, X } from "lucide-react";
import { Button, Input } from "./components/ui/index.js";

/** Local to collection toolbars. Clearing keeps the user's current scope. */
export function CollectionSearch({
  label,
  value,
  onChange,
  inputRef,
  className = "",
  clearLabel = "清除搜索",
  type = "text",
  placeholder = label,
  title,
  maxLength,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  className?: string;
  clearLabel?: string;
  type?: "text" | "search";
  placeholder?: string;
  title?: string;
  maxLength?: number;
}) {
  const local = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? local;
  const clear = () => {
    onChange("");
    ref.current?.focus();
  };
  return (
    <div
      className={`search-field collection-search ${className}`}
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
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing || !value)
            return;
          event.preventDefault();
          event.stopPropagation();
          clear();
        }}
      />
      {value && (
        <Button
          size="icon-xs"
          aria-label={clearLabel}
          title={clearLabel}
          onClick={clear}
        >
          <X aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}
