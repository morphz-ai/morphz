import { useEffect, useState } from "react";
import { Bot, Plus, UserRound } from "lucide-react";
import type { CollaboratorView } from "../../../../packages/core/src/collaborators.js";
import { Button } from "../components/ui/index.js";
import { cn } from "../lib/utils.js";
import { t, useLocale } from "../i18n/index.js";

/**
 * Expandable collaborator tree mounted under `COLLABORATORS_SIDEBAR_KEY`.
 * Renders active partners from boot/workspace state plus a bounded local-tool
 * discovery entry point that opens the overview without duplicating tool rows.
 */
export function CollaboratorsSidebarList({
  collaborators,
  selectedCollaboratorId,
  discoverableCount,
  onSelectCollaborator,
  onOpenDiscovery,
  onAddCollaborator,
}: {
  collaborators: readonly CollaboratorView[];
  selectedCollaboratorId: string | null;
  discoverableCount?: number;
  onSelectCollaborator: (collaborator: CollaboratorView) => void;
  onOpenDiscovery: () => void;
  onAddCollaborator: () => void;
}) {
  useLocale();
  const [probedCount, setProbedCount] = useState(0);
  const activeCollaborators = collaborators.filter((c) => c.status === "active");

  useEffect(() => {
    if (discoverableCount !== undefined) return;
    const bridge =
      typeof window !== "undefined" ? window.morphzDesktop?.collaborators : undefined;
    if (!bridge?.discoverTools) return;
    let cancelled = false;
    void bridge
      .discoverTools()
      .then((tools) => {
        if (cancelled) return;
        const activeNames = new Set(
          activeCollaborators.map((c) => c.name.trim().toLowerCase()),
        );
        const count = tools.filter(
          (t) =>
            t.installed &&
            !t.configured &&
            !activeNames.has(t.name.trim().toLowerCase()),
        ).length;
        setProbedCount(count);
      })
      .catch(() => {
        if (!cancelled) setProbedCount(0);
      });
    return () => {
      cancelled = true;
    };
  }, [discoverableCount, activeCollaborators.length]);

  const effectiveDiscoverCount = discoverableCount ?? probedCount;

  return (
    <div
      className="sidebar-channel-list"
      role="region"
      aria-label={t("collaborators.sidebar.ariaLabel")}
    >
      {activeCollaborators.map((collab) => {
        const active = selectedCollaboratorId === collab.id;
        const Icon = collab.kind === "agent" ? Bot : UserRound;
        return (
          <Button
            key={collab.id}
            variant="ghost"
            size="sm"
            type="button"
            className={cn(
              "sidebar-channel-item h-auto min-h-8 w-full justify-start gap-2 rounded-[8px] px-2 py-1 text-left text-[13px] font-normal text-ink-secondary hover:bg-hover hover:text-ink",
              active &&
                "bg-[var(--nav-selected)] font-medium text-ink [box-shadow:var(--nav-selected-outline)] hover:bg-[var(--nav-selected)]",
            )}
            data-collaborator-id={collab.id}
            aria-current={active ? "page" : undefined}
            title={
              collab.role ? `${collab.name} · ${collab.role}` : collab.name
            }
            onClick={() => onSelectCollaborator(collab)}
          >
            <span className="sidebar-channel-icon" aria-hidden="true">
              <Icon size={15} />
            </span>
            <span className="sidebar-channel-name">{collab.name}</span>
            {collab.role && (
              <span className="sidebar-collaborator-tag">{collab.role}</span>
            )}
          </Button>
        );
      })}
      {effectiveDiscoverCount > 0 ? (
        <Button
          variant="ghost"
          size="xs"
          type="button"
          className="sidebar-channel-add-inline w-full justify-start"
          onClick={onOpenDiscovery}
        >
          <Plus size={14} aria-hidden="true" />
          {t(
            effectiveDiscoverCount === 1
              ? "collaborators.sidebar.discoverToolOne"
              : "collaborators.sidebar.discoverTools",
            { count: effectiveDiscoverCount },
          )}
        </Button>
      ) : (
        <Button
          variant="ghost"
          size="xs"
          type="button"
          className="sidebar-channel-add-inline w-full justify-start"
          onClick={onAddCollaborator}
        >
          <Plus size={14} aria-hidden="true" />
          {t("collaborators.action.addPartner")}
        </Button>
      )}
    </div>
  );
}
