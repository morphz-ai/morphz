import { MonitorPlay, PanelsTopLeft } from "lucide-react";
import type { ExecutionReadScope } from "../../../../../packages/core/src/execution.js";
import { Button } from "../../components/ui/index.js";
import { showComputer } from "../../ComputerView.js";
import { executionTargetLabel } from "../../execution-target.js";
import type { ExecutionThreadGroup } from "../../execution-thread-groups.js";
import { activeWindowJob, observedSurface } from "./computer-viewer.js";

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
  return (
    <Button
      variant="ghost"
      className="computer-open"
      disabled={disabled}
      onClick={() => {
        showComputer({
          scope: {
            ...scope,
            threadId: thread.id,
            jobCursor: undefined,
            approvalCursor: undefined,
          },
          jobId: job.id,
          observed: observedSurface(job),
          thread: thread.id,
          target:
            executionTargetLabel(
              job.execution_target ?? thread.executionTarget,
            ) || "执行节点",
        });
        onOpen?.();
      }}
    >
      <Icon size={16} aria-hidden="true" />
      {browser ? "查看任务页" : "查看电脑画面"}
    </Button>
  );
}
