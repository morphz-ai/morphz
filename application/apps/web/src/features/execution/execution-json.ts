import { t, type MessageKey } from "../../i18n/index.js";

/** A display tree, not a tool/Session IO schema or an authority projection.
 * Keep number lexemes and duplicate keys: JSON.parse alone would round large
 * integers and silently lose repeated fields. Raw bytes stay with the caller. */
export type ExecutionJSON =
  | { kind: "string"; value: string }
  | { kind: "literal"; value: string }
  | { kind: "object"; entries: { key: string; value: ExecutionJSON }[] }
  | { kind: "array"; items: ExecutionJSON[] };

/** Only complete, bounded JSON is formatted. Never repair a truncated receipt,
 * strip fences, decode arbitrary body strings, or interpret instructions/HTML. */
export function executionJSON(
  source: string,
  truncated = false,
): ExecutionJSON | null {
  if (truncated || source.length > 64_000 || !source.trim()) return null;
  let at = 0;
  let nodes = 0;
  const whitespace = () => {
    while (at < source.length && /[ \t\r\n]/.test(source[at]!)) at++;
  };
  const string = () => {
    if (source[at] !== '"') throw Error("Not a JSON string");
    const start = at++;
    while (at < source.length) {
      const char = source[at++]!;
      if (char === "\\") at++;
      else if (char === '"')
        // The native string decoder validates escapes/control characters, but
        // never sees an object or number whose information it could discard.
        return JSON.parse(source.slice(start, at)) as string;
    }
    throw Error("Unterminated string");
  };
  const value = (depth: number): ExecutionJSON => {
    if (++nodes > 2_048 || depth > 48) throw Error("Display tree limit");
    whitespace();
    if (source[at] === '"') return { kind: "string", value: string() };
    if (source[at] === "{" || source[at] === "[") {
      const object = source[at++] === "{";
      const close = object ? "}" : "]";
      const entries: { key: string; value: ExecutionJSON }[] = [];
      const items: ExecutionJSON[] = [];
      whitespace();
      if (source[at] !== close) {
        while (true) {
          if (object) {
            whitespace();
            const key = string();
            whitespace();
            if (source[at++] !== ":") throw Error("Missing colon");
            entries.push({ key, value: value(depth + 1) });
          } else items.push(value(depth + 1));
          whitespace();
          if (source[at] === close) break;
          if (source[at++] !== ",") throw Error("Missing comma");
        }
      }
      at++;
      return object ? { kind: "object", entries } : { kind: "array", items };
    }
    const literal =
      /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(
        source.slice(at),
      )?.[0];
    if (!literal) throw Error("Not a JSON value");
    at += literal.length;
    return { kind: "literal", value: literal };
  };
  try {
    const result = value(0);
    whitespace();
    return at === source.length ? result : null;
  } catch {
    return null;
  }
}

const labelKeys = new Map<string, MessageKey>(
  Object.entries({
    body: "execution.json.body",
    text: "execution.json.text",
    note: "execution.json.note",
    message: "execution.json.message",
    error: "execution.json.error",
    warning: "execution.json.warning",
    warnings: "execution.json.warning",
    title: "execution.json.title",
    description: "execution.json.description",
    explanation: "execution.json.explanation",
    summary: "execution.json.summary",
    selection: "execution.json.selection",
    action: "execution.json.action",
    parameters: "execution.json.parameters",
    arguments: "execution.json.parameters",
    payload: "execution.json.payload",
    script: "execution.json.script",
    command: "execution.json.command",
    cwd: "execution.json.cwd",
    path: "execution.json.path",
    stdout: "execution.json.stdout",
    stderr: "execution.json.stderr",
    code: "execution.json.code",
    ok: "execution.json.ok",
    generating: "execution.json.generating",
    items: "execution.json.items",
    results: "execution.json.results",
    candidates: "execution.json.candidates",
    productions: "execution.json.productions",
    receipt: "execution.json.receipt",
    draft: "execution.json.draft",
    draftJson: "execution.json.draftJson",
    total: "execution.json.total",
    hasMore: "execution.json.hasMore",
    format: "execution.json.format",
    offset: "execution.json.offset",
    limit: "execution.json.limit",
    totalCharacters: "execution.json.totalCharacters",
    nextCursor: "execution.json.nextCursor",
    id: "execution.json.id",
    inputId: "execution.json.inputId",
    projectId: "execution.json.projectId",
    productionId: "execution.json.productionId",
    artifactId: "execution.json.artifactId",
    itemId: "execution.json.itemId",
    targetId: "execution.json.targetId",
    candidateId: "execution.json.candidateId",
    commandId: "execution.json.commandId",
    generationId: "execution.json.generationId",
    activityRevision: "execution.json.activityRevision",
    contextRevision: "execution.json.contextRevision",
    revision: "execution.json.revision",
    baseRevision: "execution.json.baseRevision",
    draftHash: "execution.json.draftHash",
    dependencies: "execution.json.dependencies",
  }),
);
export const executionFieldLabel = (key: string) => {
  const messageKey = labelKeys.get(key);
  return messageKey ? t(messageKey) : key;
};
const references = new Set([
  "id",
  "inputId",
  "projectId",
  "productionId",
  "artifactId",
  "itemId",
  "targetId",
  "candidateId",
  "commandId",
  "generationId",
  "sessionId",
  "contextId",
  "threadId",
  "nextCursor",
  "hasMore",
  "offset",
  "limit",
  "revision",
  "activityRevision",
  "contextRevision",
  "baseRevision",
  "draftHash",
]);
export const executionReferenceField = (key: string) => references.has(key);
