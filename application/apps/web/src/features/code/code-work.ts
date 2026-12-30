import {
  executionActivityStatus,
  executionActivityThreadAvailable,
  type ActivityThread,
} from "../../execution-activity.js";
import type { ConversationRuntime } from "../../../../../packages/core/src/conversation.js";
import type { LiveMessage } from "../../../../../packages/core/src/live-conversation.js";
import { inputExecutionRecordStatus } from "../../message-execution-record.js";
import { t } from "../../i18n/index.js";
import {
  codeTimeline,
  isFileOperation,
  type CodeStream,
} from "./code-timeline.js";

export type CodeTool = NonNullable<LiveMessage["tool"]>;
export function workItems(
  stream: CodeStream,
  runtime: ConversationRuntime,
  online: boolean,
) {
  const rows = codeTimeline(stream);
  const works = rows.flatMap((row) =>
    row.input
      ? [
          {
            id: row.id,
            input: row.input,
            status: inputExecutionRecordStatus(runtime, row.input, online),
            replies: [] as LiveMessage[],
          },
        ]
      : [],
  );
  const byId = new Map(works.map((work) => [work.id, work]));
  const separate: LiveMessage[] = [];
  for (const { reply } of rows) {
    if (!reply) continue;
    const work = reply.inputId ? byId.get(reply.inputId) : undefined;
    if (
      work &&
      work.input.projectId === reply.projectId &&
      (work.input.conversationId ?? work.input.projectId) ===
        reply.conversationId
    )
      work.replies.push(reply);
    else separate.push(reply);
  }
  const recent = [...works].reverse();
  // Resolve revisions before filtering: an old open row must not resurrect a finished thread.
  const latest = new Map<string, ActivityThread>();
  for (const thread of runtime.activity?.threads ?? []) {
    const source = thread.inputId && byId.get(thread.inputId);
    if (
      !source ||
      source.input.projectId !== thread.projectId ||
      (source.input.conversationId ?? source.input.projectId) !==
        thread.conversationId
    )
      continue;
    const old = latest.get(thread.id);
    if (
      !old ||
      thread.revision > old.revision ||
      (thread.revision === old.revision &&
        Date.parse(thread.updatedAt) > Date.parse(old.updatedAt))
    )
      latest.set(thread.id, thread);
  }
  const threads = Array.from(latest.values()).flatMap((thread) => {
    if (
      !online ||
      thread.kind !== "execution" ||
      thread.lifecycle !== "open" ||
      !executionActivityThreadAvailable(thread, runtime) ||
      (thread.delegation && !thread.contextId)
    )
      return [];
    const source = byId.get(thread.inputId!)!;
    return [
      {
        ...source,
        thread,
        status: executionActivityStatus(thread, true),
        replies: source.replies.filter(
          (m) =>
            m.threadId === thread.id &&
            (!m.rootId || m.rootId === thread.rootId),
        ),
      },
    ];
  });
  const preferred =
    recent.find((w) => w.status || w.replies.some((m) => m.tool)) ?? recent[0];
  return { recent, preferred, separate, threads };
}
export type WorkItem = ReturnType<typeof workItems>["recent"][number];
export function operation(name: string) {
  if (isFileOperation({ name, arguments: "", status: "" })) return "写入";
  if (
    [
      "read",
      "read_file",
      "search",
      "read_resource",
      "read_url",
    ].includes(name)
  )
    return "查阅";
  if (["exec", "exec/background", "exec_command", "terminal"].includes(name))
    return "命令";
  return "其他";
}
export function operationLabel(kind: string): string {
  switch (kind) {
    case "写入":
      return t("code.op.write");
    case "查阅":
      return t("code.op.read");
    case "命令":
      return t("code.op.command");
    case "其他":
      return t("code.op.other");
    default:
      return kind;
  }
}
export function operationCounts(names: string[]) {
  const counts = new Map<string, number>();
  for (const name of names) {
    const category = operation(name);
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  return Array.from(counts);
}

const CODING_TOOL_NAMES = new Set([
  "write",
  "write_file",
  "edit",
  "edit_file",
  // Historical receipts must remain visible after the catalog migration.
  "git_read",
  "git_status",
  "git_diff",
  "git_log",
  "diagnostics",
  "dev_server",
  "exec",
  "exec/background",
  "exec_command",
  "terminal",
  "read",
  "read_file",
  "search",
]);

export function isCodingWorkItem(
  item: Pick<WorkItem, "input" | "replies" | "status">,
  codeApplicationId = "morphz.code",
): boolean {
  if (item.input.application?.id === codeApplicationId) return true;
  if (item.status) return true;
  return item.replies.some(
    (msg) =>
      Boolean(msg.tool) &&
      (isFileOperation(msg.tool!) || CODING_TOOL_NAMES.has(msg.tool!.name)),
  );
}

export function extractPreviewUrls(text: string): string[] {
  if (!text) return [];
  const matches = text.match(
    /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{2,5})?(?:\/[^\s"'<>)\]]*)?/gi,
  );
  if (!matches) return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of matches) {
    const trimmed = raw.replace(/[.,;!?]+$/, "");
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      unique.push(trimmed);
      if (unique.length >= 8) break;
    }
  }
  return unique;
}
