import type { ReactNode, Ref } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ChevronRight,
  Menu,
} from "lucide-react";
import { SidebarToggle } from "../SidebarToggle.js";
import { Button } from "../components/ui/index.js";
import type { WorkSurfaceView } from "../host/work-surface.js";
import { t, useLocale } from "../i18n/index.js";

/** Read-only chrome facts, not a workspace, preference writer or navigation owner. */
export type WorkspaceTopbarView = Readonly<{
  applicationWorkspaceOpen: boolean;
  view: WorkSurfaceView;
  viewLabel: string;
  projectTitle: string;
  projectOpen: boolean;
  artifact: Readonly<{ title: string; kind: string }> | null;
  cognitiveTitle?: string;
  localDocumentTitle?: string;
  openingObject: boolean;
  creating: "document" | "project" | null;
  collaborationVisible?: boolean;
}>;

export type WorkspaceToolbarSlots = Readonly<{
  application: Ref<HTMLDivElement>;
  page: Ref<HTMLDivElement>;
  detail: Ref<HTMLDivElement>;
  conversation?: Ref<HTMLDivElement>;
}>;

/** One persistent native header, three domain slots and one dialogue action target.
 * The Host retains the original ref registrations and command implementations. */
export function WorkspaceTopbar({
  view,
  loading = false,
  history,
  sidebarExpanded,
  showSidebarToggle = true,
  leadingChrome,
  trailingChrome,
  mobileMenuOpen,
  mobileMenuBadge,
  slots,
  projectControls,
  dialogueControls,
  channelControls,
  onToggleSidebar,
  onSidebarToggleContextMenu,
  onToggleMobileMenu,
  onTravel,
  onNavigateView,
  onOpenProject,
  onToggleCollaboration: _onToggleCollaboration,
}: {
  view: WorkspaceTopbarView;
  loading?: boolean;
  history: Readonly<{ index: number; length: number }>;
  sidebarExpanded: boolean;
  showSidebarToggle?: boolean;
  leadingChrome?: ReactNode;
  trailingChrome?: ReactNode;
  mobileMenuOpen?: boolean;
  mobileMenuBadge?: boolean;
  slots: WorkspaceToolbarSlots;
  projectControls: ReactNode;
  dialogueControls?: ReactNode;
  channelControls?: ReactNode;
  onToggleSidebar: () => void;
  onSidebarToggleContextMenu?: (point: {
    x: number;
    y: number;
    target: HTMLElement;
  }) => void;
  onToggleMobileMenu?: () => void;
  onTravel: (direction: -1 | 1) => void;
  onNavigateView: () => void;
  onOpenProject: () => void;
  onToggleCollaboration?: () => void;
}) {
  useLocale();
  return (
    <header
      className="topbar"
      aria-label={t("shell.topbar.ariaLabel", {
        label: view.applicationWorkspaceOpen
          ? view.projectTitle
          : view.viewLabel,
      })}
    >
      {showSidebarToggle && (
        <SidebarToggle
          className="sidebar-toggle"
          side="left"
          expanded={sidebarExpanded}
          controls="workspace-sidebar"
          title={
            onSidebarToggleContextMenu
              ? sidebarExpanded
                ? t("shell.topbar.hideSidebarHint")
                : t("shell.topbar.showSidebarHint")
              : undefined
          }
          onClick={onToggleSidebar}
          onContextMenu={
            onSidebarToggleContextMenu
              ? (event) => {
                  event.preventDefault();
                  onSidebarToggleContextMenu({
                    x: event.clientX,
                    y: event.clientY,
                    target: event.currentTarget,
                  });
                }
              : undefined
          }
          onKeyDown={
            onSidebarToggleContextMenu
              ? (event) => {
                  if (
                    event.key === "ContextMenu" ||
                    (event.key === "F10" && event.shiftKey)
                  ) {
                    event.preventDefault();
                    const rect = event.currentTarget.getBoundingClientRect();
                    onSidebarToggleContextMenu({
                      x: rect.left,
                      y: rect.bottom + 4,
                      target: event.currentTarget,
                    });
                  }
                }
              : undefined
          }
        />
      )}
      {showSidebarToggle && onToggleMobileMenu && (
        <Button
          variant="ghost"
          size="icon"
          className="mobile-nav-trigger"
          aria-label={
            mobileMenuOpen
              ? t("shell.topbar.closeNavMenu")
              : t("shell.topbar.openNavMenu")
          }
          aria-expanded={Boolean(mobileMenuOpen)}
          aria-controls="workspace-sidebar"
          onClick={onToggleMobileMenu}
        >
          <Menu aria-hidden="true" />
          {mobileMenuBadge && (
            <span className="mobile-nav-badge" aria-hidden="true" />
          )}
        </Button>
      )}
      {leadingChrome && (
        <div className="topbar-empty-leading">{leadingChrome}</div>
      )}
      <div
        className="navigation-history"
        role="group"
        aria-label={t("shell.topbar.historyGroup")}
      >
        <Button
          unstyled
          className="icon-button"
          aria-label={t("shell.topbar.backAria")}
          title={t("shell.topbar.backTitle")}
          disabled={history.index <= 0}
          onClick={() => onTravel(-1)}
        >
          <ArrowLeft />
        </Button>
        <Button
          unstyled
          className="icon-button"
          aria-label={t("shell.topbar.forwardAria")}
          title={t("shell.topbar.forwardTitle")}
          disabled={history.index >= history.length - 1}
          onClick={() => onTravel(1)}
        >
          <ArrowRight />
        </Button>
      </div>
      <div
        className="application-toolbar-slot"
        ref={slots.application}
        hidden={!view.applicationWorkspaceOpen}
      />
      {!view.applicationWorkspaceOpen && view.artifact?.kind === "task" ? (
        <div className="breadcrumb task-breadcrumb">
          <Button unstyled onClick={onNavigateView}>
            {view.viewLabel}
          </Button>
          <ChevronRight />
          <h1 className="toolbar-title">{view.artifact.title}</h1>
        </div>
      ) : (
        !view.applicationWorkspaceOpen && (
          <div
            className="breadcrumb"
            data-channel-controls={channelControls ? "true" : undefined}
          >
            <h1 className="toolbar-title">
              {view.artifact ||
              view.cognitiveTitle ||
              view.localDocumentTitle ||
              channelControls ||
              view.creating === "document" ? (
                <Button unstyled onClick={onNavigateView}>
                  {view.viewLabel}
                </Button>
              ) : (
                view.viewLabel
              )}
            </h1>
            {dialogueControls}
            {channelControls && (
              <>
                <ChevronRight />
                {channelControls}
              </>
            )}
            {view.view === "projects" && view.projectOpen && (
              <>
                <ChevronRight />
                <Button unstyled onClick={onOpenProject}>
                  {view.projectTitle}
                </Button>
                {projectControls}
              </>
            )}
            {view.artifact && (
              <>
                <ChevronRight />
                <strong>{view.artifact.title}</strong>
              </>
            )}
            {view.cognitiveTitle && (
              <>
                <ChevronRight />
                <strong>{view.cognitiveTitle}</strong>
              </>
            )}
            {view.localDocumentTitle && (
              <>
                <ChevronRight />
                <strong>{view.localDocumentTitle}</strong>
              </>
            )}
            {view.creating === "document" && (
              <>
                <ChevronRight />
                <strong id="create-title">{t("shell.topbar.newDocument")}</strong>
              </>
            )}
          </div>
        )
      )}
      <div
        className="page-toolbar-slot"
        ref={slots.page}
        hidden={
          view.applicationWorkspaceOpen ||
          !!view.artifact ||
          !!view.cognitiveTitle ||
          !!view.localDocumentTitle ||
          view.creating === "document"
        }
      ></div>
      <div
        className="detail-toolbar-slot"
        ref={slots.detail}
        hidden={
          view.openingObject ||
          (!view.artifact &&
            !view.cognitiveTitle &&
            !view.localDocumentTitle &&
            view.creating !== "document")
        }
      />
      <div className="top-actions" ref={slots.conversation}>
        {trailingChrome && (
          <div className="topbar-empty-trailing">{trailingChrome}</div>
        )}
      </div>
      {loading && (
        <div
          className="topbar-progress"
          role="progressbar"
          aria-label={t("shell.topbar.loadingContent")}
          aria-busy="true"
        />
      )}
    </header>
  );
}
