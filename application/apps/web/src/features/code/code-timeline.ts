import {
  conversationGroups,
  conversationTimeline,
} from "../../../../../packages/core/src/conversation.js";
import { evaluationDisplayText } from "../../../../../packages/core/src/evaluation-result.js";
import type { LiveMessage } from "../../../../../packages/core/src/live-conversation.js";
import type { RecordedInput } from "../../../../../packages/core/src/model.js";
import { presentRuntimeErrors } from "../../runtime-error-presentation.js";

export type CodeStream = {
  projectId: string;
  inputs: RecordedInput[];
  messages: LiveMessage[];
  loading: boolean;
  followSignal?: number;
  onOpenQuote: (
    quote: import("../../../../../packages/core/src/text-quotes.js").TextQuote,
  ) => void;
};

type Tool = NonNullable<LiveMessage["tool"]>;
export function isFileOperation(tool: Tool) {
  return ["write", "write_file", "edit"].includes(tool.name);
}

// These are the requested edits, not a diff against today's workspace. Shell
// commands, even successful ones, are not evidence of a specific file change.
export function requestedEdits(
  tool: Tool,
): { before: string | null; after: string; all: boolean }[] {
  if (!isFileOperation(tool) || !tool.arguments) return [];
  try {
    const args = JSON.parse(tool.arguments);
    if (tool.name !== "edit")
      return typeof args?.content === "string"
        ? [{ before: null, after: args.content, all: false }]
        : [];
    if (!Array.isArray(args?.edits)) return [];
    return args.edits.flatMap(
      (
        edit: {
          old_text?: unknown;
          new_text?: unknown;
          replace_all?: unknown;
        } | null,
      ) =>
        typeof edit?.old_text === "string" && typeof edit.new_text === "string"
          ? [
              {
                before: edit.old_text,
                after: edit.new_text,
                all: edit.replace_all === true,
              },
            ]
          : [],
    );
  } catch {
    return [];
  }
}

export function commandExit(tool: Tool): number | undefined {
  if (
    !tool.result ||
    !["exec", "exec_command", "exec/background"].includes(tool.name)
  )
    return;
  try {
    const code = JSON.parse(tool.result)?.exit_code;
    if (Number.isInteger(code)) return code;
  } catch {
    /* A truncated preview isn't a process receipt. */
  }
}

export function codeTimeline({
  inputs,
  messages,
}: Pick<CodeStream, "inputs" | "messages">) {
  const byId = new Map(inputs.map((input) => [input.id, input]));
  const rows: {
    id: string;
    createdAt: string;
    input?: RecordedInput;
    reply?: LiveMessage;
    text: string;
  }[] = [];
  for (const group of conversationGroups(inputs, messages)) {
    const input = group.inputId ? byId.get(group.inputId) : undefined;
    if (input)
      rows.push({
        id: input.id,
        createdAt: input.createdAt,
        input,
        text: input.body,
      });
    for (const reply of presentRuntimeErrors(group.messages)) {
      if (reply.kind === "evaluation" && reply.evaluation?.consumed) continue;
      const text =
        reply.kind === "evaluation" ? evaluationDisplayText(reply) : reply.text;
      if (reply.kind === "tool" ? !reply.tool : !text.trim()) continue;
      rows.push({ id: reply.id, createdAt: reply.createdAt, reply, text });
    }
  }
  return conversationTimeline(rows);
}
