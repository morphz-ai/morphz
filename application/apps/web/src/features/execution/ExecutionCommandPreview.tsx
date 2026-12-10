import { useId, useMemo, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import type { ExecutionSnapshot } from "../../../../../packages/core/src/execution.js";
import { executionCommand } from "./execution-command.js";
import { copyText } from "../../clipboard-text.js";
import { Button } from "../../components/ui/index.js";

/** Local disclosure only; never executes, rereads, or rewrites the command. */
export function ExecutionCommandPreview({
  job,
}: {
  job: ExecutionSnapshot["jobs"][number];
}) {
  const command = useMemo(
    () => executionCommand(job),
    [job.tool_name, job.request, job.command_preview],
  );
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const id = useId();
  if (!command) return null;
  return (
    <div className="execution-command" data-expanded={expanded || undefined}>
      <pre id={id} aria-label="执行的命令">
        <code>
          {expanded ? command.value : command.preview}
          {!expanded && command.preview.length < command.value.length
            ? "…"
            : ""}
        </code>
      </pre>
      <div className="execution-command-actions">
        {command.expandable && (
          <Button
            unstyled
            type="button"
            aria-expanded={expanded}
            aria-controls={id}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? "收起命令" : "展开命令"}
          </Button>
        )}
        <Button
          unstyled
          type="button"
          onClick={() => {
            void copyText(command.value).then(() => {
              setCopied(true);
              clearTimeout(timer.current);
              timer.current = setTimeout(() => setCopied(false), 1800);
            });
          }}
        >
          {copied ? (
            <Check size={12} aria-hidden="true" />
          ) : (
            <Copy size={12} aria-hidden="true" />
          )}
          <span>{copied ? "已复制命令" : "复制命令"}</span>
        </Button>
      </div>
      {expanded && command.truncated && (
        <small>命令较长，当前显示前 12,000 个字符；完整参数见技术详情。</small>
      )}
    </div>
  );
}
