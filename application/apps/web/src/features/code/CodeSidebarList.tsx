import { FolderGit2, Folder, Plus } from "lucide-react";
import { Badge, Button } from "../../components/ui/index.js";
import { cn } from "../../lib/utils.js";
import type { CodeWorkspaceController } from "./useCodeWorkspaceController.js";

/**
 * Left sidebar subtree under `CODE_SIDEBAR_KEY` (`morphz.code@1.0.0`).
 * Displays authorized workspace directories and lets users switch directly
 * to the Code surface focused on the chosen workspace.
 */
export function CodeSidebarList({
  controller,
  codeAppSelected,
  onSelectWorkspace,
}: {
  controller: CodeWorkspaceController;
  codeAppSelected: boolean;
  onSelectWorkspace: (grantId: string) => void;
}) {
  if (!controller.supported) {
    return (
      <div
        className="sidebar-channel-list"
        role="region"
        aria-label="Code 工作区"
      >
        <p className="px-2 py-1 text-[12px] text-ink-secondary">
          当前连接节点暂不支持浏览本机目录。
        </p>
      </div>
    );
  }

  return (
    <div
      className="sidebar-channel-list"
      role="region"
      aria-label="Code 工作区"
    >
      {controller.grants.map((grant) => {
        const isSelected =
          codeAppSelected && controller.selectedGrantId === grant.grantId;
        const statusForGrant =
          controller.gitStatus?.grantId === grant.grantId
            ? controller.gitStatus
            : null;
        const Icon = statusForGrant?.isGitRepo ? FolderGit2 : Folder;
        const dirtyCount = statusForGrant?.entries.length ?? 0;

        return (
          <Button
            key={grant.grantId}
            variant="ghost"
            size="sm"
            type="button"
            className={cn(
              "sidebar-channel-item h-auto min-h-8 w-full justify-start gap-2 rounded-[8px] px-2 py-1 text-left text-[13px] font-normal text-ink-secondary hover:bg-hover hover:text-ink",
              isSelected &&
                "bg-[var(--nav-selected)] font-medium text-ink [box-shadow:var(--nav-selected-outline)] hover:bg-[var(--nav-selected)]",
            )}
            onClick={() => onSelectWorkspace(grant.grantId)}
            title={grant.path}
          >
            <Icon size={14} className="shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{grant.name}</span>
            {statusForGrant?.branch && (
              <span className="max-w-[78px] truncate text-[11px] text-ink-secondary">
                {statusForGrant.branch}
              </span>
            )}
            {dirtyCount > 0 && (
              <Badge variant="default" className="shrink-0 text-[11px]">
                {dirtyCount}
              </Badge>
            )}
          </Button>
        );
      })}
      {controller.canChooseDirectory && (
        <Button
          variant="ghost"
          size="sm"
          type="button"
          disabled={controller.choosingDirectory}
          className="h-auto min-h-8 w-full justify-start gap-2 rounded-[8px] px-2 py-1 text-left text-[12px] font-normal text-ink-secondary hover:bg-hover hover:text-ink"
          onClick={() => void controller.chooseDirectory()}
        >
          <Plus size={14} className="shrink-0" aria-hidden="true" />
          <span className="truncate">
            {controller.choosingDirectory ? "选择中…" : "打开目录"}
          </span>
        </Button>
      )}
    </div>
  );
}
