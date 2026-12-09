import {
  createContext,
  useContext,
  useId,
  type ComponentPropsWithRef,
  type KeyboardEvent,
} from "react";
import { cn } from "../../lib/utils.js";

const TabsContext = createContext<string | null>(null);

export function Tabs({
  className,
  ...props
}: ComponentPropsWithRef<"div">) {
  const idPrefix = useId();
  return (
    <TabsContext.Provider value={idPrefix}>
      <div
        data-slot="tabs"
        className={cn("flex flex-col gap-2 min-w-0", className)}
        {...props}
      />
    </TabsContext.Provider>
  );
}

export function TabsList({
  className,
  unstyled = false,
  onKeyDown,
  ...props
}: ComponentPropsWithRef<"div"> & { unstyled?: boolean }) {
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    const tabs = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="tab"]:not(:disabled)',
      ),
    );
    if (!tabs.length) return;
    const currentIndex = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (currentIndex < 0) return;
    const vertical =
      event.currentTarget.getAttribute("aria-orientation") === "vertical";
    const nextKey = vertical ? "ArrowDown" : "ArrowRight";
    const prevKey = vertical ? "ArrowUp" : "ArrowLeft";
    let nextIndex = -1;
    if (event.key === nextKey) {
      nextIndex = (currentIndex + 1) % tabs.length;
    } else if (event.key === prevKey) {
      nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = tabs.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      tabs[nextIndex]?.focus();
    }
  };
  return (
    <div
      role="tablist"
      data-slot="tabs-list"
      onKeyDown={handleKeyDown}
      className={
        unstyled
          ? className
          : cn(
              "inline-flex items-center gap-0.5 rounded-control border border-border bg-surface-subtle/80 [box-shadow:inset_0_1px_2px_rgba(0,0,0,0.06)] p-0.5 min-w-0 max-w-full overflow-x-auto",
              className,
            )
      }
      {...props}
    />
  );
}

export function TabsTrigger({
  className,
  active,
  value,
  unstyled = false,
  type = "button",
  ...props
}: ComponentPropsWithRef<"button"> & {
  active?: boolean;
  value?: string;
  unstyled?: boolean;
}) {
  const idPrefix = useContext(TabsContext);
  const triggerId =
    props.id ?? (idPrefix && value ? `${idPrefix}-tab-${value}` : undefined);
  const controls =
    props["aria-controls"] ??
    (idPrefix && value ? `${idPrefix}-panel-${value}` : undefined);
  return (
    <button
      type={type}
      role="tab"
      id={triggerId}
      aria-selected={active}
      aria-controls={controls}
      tabIndex={active === false ? -1 : 0}
      data-slot="tabs-trigger"
      data-state={active ? "active" : "inactive"}
      className={
        unstyled
          ? className
          : cn(
              "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[6px] px-2.5 py-1 text-[12px] font-medium transition-colors duration-100",
              "min-h-[28px] [@media(pointer:coarse)]:min-h-[44px]",
              active
                ? "[background:var(--studio-control-glass)] text-foreground [box-shadow:var(--studio-elevation-small),var(--studio-glass-specular-edge)]"
                : "text-muted-foreground hover:text-foreground hover:bg-hover/60",
              className,
            )
      }
      {...props}
    />
  );
}

export function TabsContent({
  className,
  value,
  ...props
}: ComponentPropsWithRef<"div"> & { value?: string }) {
  const idPrefix = useContext(TabsContext);
  const panelId =
    props.id ?? (idPrefix && value ? `${idPrefix}-panel-${value}` : undefined);
  const labelledBy =
    props["aria-labelledby"] ??
    (idPrefix && value ? `${idPrefix}-tab-${value}` : undefined);
  return (
    <div
      role="tabpanel"
      id={panelId}
      aria-labelledby={labelledBy}
      data-slot="tabs-content"
      className={cn("min-w-0", className)}
      {...props}
    />
  );
}
