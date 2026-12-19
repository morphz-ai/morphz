import { Columns2, MonitorPlay, PanelsTopLeft } from "lucide-react";
import type { ExecutionReadScope } from "../../../../../packages/core/src/execution.js";
import { Button } from "../../components/ui/index.js";
import { showComputer } from "../../ComputerView.js";
import { executionTargetLabel } from "../../execution-target.js";
import type { ExecutionThreadGroup } from "../../execution-thread-groups.js";
import {
  activeWindowJob,
  observedSurface,
  siblingTabs,
} from "./computer-viewer.js";
import { t, useLocale } from "../../i18n/index.js";

export function ComputerViewButton({
  group,
  scope,
  disabled,
  onOpen,
}: {
  group: ExecutionThreadGroup;
  scope: ExecutionReadScope;
  disabled: boolean;
  onOpen?: () => void;
}) {
  useLocale();
  const { thread } = group;
  if (
    thread?.lifecycle !== "open" ||
    ("runtime" in scope && scope.runtime.delegation)
  )
    return null;
  const job = activeWindowJob(group.jobs);
  if (!job || job.thread_id !== thread.id) return null;
  const browser = job.tool_name === "browser_use";
  const Icon = browser ? PanelsTopLeft : MonitorPlay;
  const tabs = siblingTabs(job, group.jobs);
  const source = (entry: (typeof group.jobs)[number]) => ({
    scope: {
      ...scope,
      threadId: thread.id,
      jobCursor: undefined,
      approvalCursor: undefined,
    },
    jobId: entry.id,
    observed: observedSurface(entry),
    thread: thread.id,
    target:
      executionTargetLabel(entry.execution_target ?? thread.executionTarget) ||
      t("execution.target.node"),
  });
  return (
    <>
      <Button
        variant="ghost"
        className="computer-open"
        disabled={disabled}
        onClick={() => {
          showComputer(source(job));
          onOpen?.();
        }}
      >
        <Icon size={16} aria-hidden="true" />
        {browser
          ? t("execution.computer.viewTab")
          : t("execution.computer.viewScreen")}
      </Button>
      {tabs.length > 1 && (
        <Button
          variant="ghost"
          className="computer-open"
          disabled={disabled}
          onClick={() => {
            showComputer(tabs.map(source));
            onOpen?.();
          }}
        >
          <Columns2 size={16} aria-hidden="true" />
          {t("execution.computer.viewSideBySide", { count: tabs.length })}
        </Button>
      )}
    </>
  );
}
