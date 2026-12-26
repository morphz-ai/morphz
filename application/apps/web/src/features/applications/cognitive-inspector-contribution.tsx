import { useEffect, useRef } from "react";
import type {
  DeclarativeInspectorItem,
  DeclarativeInspectorPanel,
  DeclarativeToolbarAction,
} from "../../../../../packages/cognitive-app-sdk/src/browser-wire.js";
import type { InspectorPanelContribution } from "../../host/inspector-contributions.js";
import { Button } from "../../components/ui/index.js";

function renderHeaderAction(
  action: DeclarativeToolbarAction,
  onAction: (actionId: string, itemId?: string) => void,
) {
  return (
    <Button
      key={action.id}
      variant={action.active ? "primary" : "ghost"}
      size="sm"
      disabled={action.disabled}
      onClick={() => onAction(action.id)}
    >
      {action.label}
    </Button>
  );
}

function renderItem(
  item: DeclarativeInspectorItem,
  onAction: (actionId: string, itemId?: string) => void,
) {
  const clickable = Boolean(item.actionId);
  return (
    <div
      key={item.id}
      className={
        item.active
          ? "rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft,rgba(56,189,248,0.08))] px-2.5 py-2"
          : "rounded-lg border border-[var(--border-subtle)] bg-transparent px-2.5 py-2 hover:bg-[var(--surface-hover)]"
      }
    >
      <div className="flex items-start justify-between gap-2">
        {clickable ? (
          <Button
            variant="ghost"
            size="sm"
            type="button"
            className="h-auto w-full min-w-0 flex-1 flex-col items-start justify-start p-0 text-left font-normal hover:bg-transparent"
            onClick={() => onAction(item.actionId!, item.id)}
          >
            <div className="flex w-full min-w-0 items-center gap-1.5">
              <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                {item.title}
              </span>
              {item.badge && (
                <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] border border-[var(--border-subtle)]">
                  {item.badge}
                </span>
              )}
            </div>
            {item.subtitle && (
              <div className="mt-0.5 truncate text-[11px] text-[var(--text-tertiary)]">
                {item.subtitle}
              </div>
            )}
            {item.excerpt && (
              <div className="mt-1 line-clamp-3 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                {item.excerpt}
              </div>
            )}
          </Button>
        ) : (
          <div className="min-w-0 flex-1">
            <div className="flex w-full min-w-0 items-center gap-1.5">
              <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                {item.title}
              </span>
              {item.badge && (
                <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] border border-[var(--border-subtle)]">
                  {item.badge}
                </span>
              )}
            </div>
            {item.subtitle && (
              <div className="mt-0.5 truncate text-[11px] text-[var(--text-tertiary)]">
                {item.subtitle}
              </div>
            )}
            {item.excerpt && (
              <div className="mt-1 line-clamp-3 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                {item.excerpt}
              </div>
            )}
          </div>
        )}
        {item.secondaryAction && (
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0 h-6 px-2 text-[11px]"
            onClick={() => onAction(item.secondaryAction!.actionId, item.id)}
          >
            {item.secondaryAction.label}
          </Button>
        )}
      </div>
    </div>
  );
}

function CognitiveInspectorBody({
  panel,
  onAction,
}: {
  panel: DeclarativeInspectorPanel;
  onAction(actionId: string, itemId?: string): void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sectionKey = panel.sections.map((section) => section.id).join("|");
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [sectionKey]);
  return (
    <div
      ref={scrollRef}
      className="flex h-full flex-col gap-3 overflow-y-auto px-3 py-3"
    >
      {panel.headerActions && panel.headerActions.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pb-1 border-b border-[var(--border-subtle)]">
          {panel.headerActions.map((action) =>
            renderHeaderAction(action, onAction),
          )}
        </div>
      )}
      {panel.sections.map((section) => (
        <section key={section.id} className="flex flex-col gap-1.5">
          {section.title && (
            <h3 className="px-0.5 text-[11px] font-medium uppercase tracking-wide text-[var(--text-tertiary)]">
              {section.title}
            </h3>
          )}
          {section.items.length === 0 ? (
            section.emptyText ? (
              <p className="px-1 py-2 text-xs text-[var(--text-tertiary)]">
                {section.emptyText}
              </p>
            ) : null
          ) : (
            <div className="flex flex-col gap-1.5">
              {section.items.map((item) => renderItem(item, onAction))}
            </div>
          )}
        </section>
      ))}
    </div>
  );
}

/** Safe declarative inspector renderer for sandboxed cognitive apps.
 * Never evaluates guest HTML or injects raw markup. */
export function createCognitiveInspectorContribution(options: {
  appId: string;
  panel: DeclarativeInspectorPanel;
  onAction(actionId: string, itemId?: string): void;
}): InspectorPanelContribution {
  const { appId, panel, onAction } = options;
  return {
    id: panel.id,
    appId,
    label: panel.label,
    ...(panel.tooltip ? { tooltip: panel.tooltip } : {}),
    icon: panel.icon,
    ...(panel.badgeCount !== undefined ? { badgeCount: panel.badgeCount } : {}),
    order: 20,
    render: () => <CognitiveInspectorBody panel={panel} onAction={onAction} />,
  };
}
