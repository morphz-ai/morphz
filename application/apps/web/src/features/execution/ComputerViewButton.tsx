import { MonitorPlay } from "lucide-react";
import type { ExecutionReadScope } from "../../../../../packages/core/src/execution.js";
import { Button } from "../../components/ui/index.js";
import { showComputer } from "../../ComputerView.js";
import { executionTargetLabel } from "../../execution-target.js";
import type { ExecutionThreadGroup } from "../../execution-thread-groups.js";
import { activeWindowJob } from "./computer-viewer.js";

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
  return (
    <Button
      variant="ghost"
      className="computer-open"
      disabled={disabled}
      onClick={() => {
        showComputer({
          scope: { ...scope, threadId: thread.id },
          jobId: job.id,
          thread: thread.id,
          target:
            executionTargetLabel(
              job.execution_target ?? thread.executionTarget,
            ) || "执行节点",
        });
        onOpen?.();
      }}
    >
      <MonitorPlay size={16} aria-hidden="true" />
      查看电脑画面
    </Button>
  );
}
