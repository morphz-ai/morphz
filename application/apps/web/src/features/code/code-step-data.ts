import type { ExecutionSnapshot } from "../../../../../packages/core/src/execution.js";
import type { CodeTool } from "./code-work.js";

type Job = ExecutionSnapshot["jobs"][number];
export type StepData = {
  id: string;
  threadId?: string;
  tool: CodeTool;
  job?: Job;
  at: string;
};
type Output = {
  id: string;
  available: boolean;
  text: string;
  truncated: boolean;
};

// The host scopes both sources before this projection. Match only a unique
// call within the same thread. A tool name or nearby timestamp isn't an id.
export function mergeCodeSteps(
  jobs: Job[],
  live: StepData[],
  result: Output | null,
): StepData[] {
  const key = (thread: string, id: string) => JSON.stringify([thread, id]);
  const savedKeys = new Map<string, number>();
  for (const j of jobs)
    if (j.tool_call_id) {
      const k = key(j.thread_id, `tool:${j.tool_call_id}`);
      savedKeys.set(k, (savedKeys.get(k) ?? 0) + 1);
    }
  const calls = new Map<string, StepData | null>();
  for (const s of live)
    if (s.threadId) {
      const k = key(s.threadId, s.id);
      calls.set(k, calls.has(k) ? null : s);
    }
  const matched = new Set<StepData>();
  const steps: StepData[] = jobs.map((job) => {
    const k = key(job.thread_id, `tool:${job.tool_call_id}`);
    const candidate =
      job.tool_call_id && savedKeys.get(k) === 1 ? calls.get(k) : null;
    const pair = candidate?.tool.name === job.tool_name ? candidate : undefined;
    if (pair) matched.add(pair);
    const loaded = result?.id === job.id && result.available ? result : null;
    const preview = pair?.tool;
    const args =
      job.request_loaded !== false && job.request !== undefined
        ? JSON.stringify(job.request)
        : undefined;
    const pending = ["queued", "running", "waiting_approval"].includes(
      job.status,
    );
    const liveDone =
      preview &&
      [
        "success",
        "succeeded",
        "completed",
        "failed",
        "cancelled",
        "error",
        "lost",
      ].includes(preview.status);
    return {
      id: pair?.id ?? `job:${job.id}`,
      threadId: job.thread_id,
      at: job.created_at,
      job,
      tool: {
        name: job.tool_name,
        status: pending && liveDone ? preview.status : job.status,
        arguments: args ?? preview?.arguments ?? "",
        intent: preview?.intent,
        result: loaded?.text ?? preview?.result,
        truncated:
          !!loaded?.truncated ||
          !!(preview?.truncated && (!loaded || args === undefined)),
      },
    };
  });
  return steps
    .concat(live.filter((s) => !matched.has(s)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
