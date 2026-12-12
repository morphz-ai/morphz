import { z } from "zod";

const cognitionIdRegex = /^[A-Za-z0-9._:-]{1,200}$/;

export const cognitionReadRequestSchema = z
  .object({
    projectId: z.string().min(1).max(160).optional(),
    limit: z.number().int().min(20).max(500).optional(),
  })
  .strict();
export type CognitionReadRequest = z.infer<typeof cognitionReadRequestSchema>;

export const cognitionFrameRequestSchema = z
  .object({
    frameId: z.string().regex(cognitionIdRegex),
    projectId: z.string().min(1).max(160).optional(),
    depth: z.number().int().min(1).max(3).optional(),
    maxNodes: z.number().int().min(8).max(80).optional(),
  })
  .strict();
export type CognitionFrameRequest = z.infer<typeof cognitionFrameRequestSchema>;

export const cognitionSearchRequestSchema = z
  .object({
    query: z.string().trim().min(1).max(200),
    projectId: z.string().min(1).max(160).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    cursor: z.string().min(1).max(200).optional(),
    status: z.enum(["all", "active", "retired"]).optional(),
  })
  .strict();
export type CognitionSearchRequest = z.infer<typeof cognitionSearchRequestSchema>;

export const cognitionMutateActionSchema = z.enum([
  "protect",
  "unprotect",
  "restore",
]);
export type CognitionMutateAction = z.infer<typeof cognitionMutateActionSchema>;

export const cognitionMutateRequestSchema = z
  .object({
    frameId: z.string().regex(cognitionIdRegex),
    action: cognitionMutateActionSchema,
    expectedVersion: z.number().int().min(0),
    sessionId: z.string().min(1).max(200).optional(),
    reason: z.string().trim().max(240).optional(),
    projectId: z.string().min(1).max(160).optional(),
  })
  .strict();
export type CognitionMutateRequest = z.infer<typeof cognitionMutateRequestSchema>;

export type CognitionRelationKind = string;
export type CognitionNodeKind = "frame" | "message" | "observation";
export type CognitionActivityState = "active" | "cooling" | "retiring";

export type CognitionGraphNode = {
  id: string;
  nodeKind: CognitionNodeKind;
  activity: CognitionActivityState;
  title: string;
  preview: string;
  status: "active" | "retiring";
  protected: boolean;
  retiringReason: string | null;
  revision: number;
  createdVersion: number;
  updatedVersion: number;
  formedSessionId: string | null;
  formedSessionTitle: string | null;
  degree: number;
  clusterKey: string;
  reference?: string | null;
  topic?: string | null;
  actor?: string | null;
  timestamp?: string | null;
  toolName?: string | null;
};

export type CognitionGraphEdge = {
  id: string;
  subject: string;
  relation: CognitionRelationKind;
  object: string;
};

export type CognitionGraphSessionSummary = {
  id: string;
  title: string;
  nodeCount: number;
};

export type CognitionGraphSnapshot = {
  generatedAt: string;
  contextId: string;
  activeSessionId: string | null;
  mindVersion: number;
  cognitiveTick: number;
  stats: {
    activeFrames: number;
    protectedFrames: number;
    retiringFrames: number;
    coolingFrames: number;
    retiredFrames: number;
    messageObservations: number;
    otherObservations: number;
    totalRelations: number;
    displayedNodes: number;
    displayedEdges: number;
    truncated: boolean;
    limit: number;
  };
  pressure: {
    estimatedTokens: number | null;
    level: string;
    softLimit: number | null;
    hardLimit: number | null;
  };
  sessions: CognitionGraphSessionSummary[];
  nodes: CognitionGraphNode[];
  edges: CognitionGraphEdge[];
};

export type CognitionFrameField = {
  key: string;
  label: string;
  value: string;
};

export type CognitionNeighborItem = {
  id: string;
  title: string;
  preview: string;
  status: "active" | "retiring" | "retired";
  protected: boolean;
  relation: CognitionRelationKind;
  direction: "incoming" | "outgoing";
  depth: number;
  updatedVersion: number | null;
};

export type CognitionFrameDetail = {
  generatedAt: string;
  contextId: string;
  mindVersion: number;
  activeSessionId: string | null;
  frame: {
    id: string;
    title: string;
    preview: string;
    body: string;
    fields: CognitionFrameField[];
    status: "active" | "retiring" | "retired";
    protected: boolean;
    retiringReason: string | null;
    revision: number | null;
    createdVersion: number | null;
    updatedVersion: number | null;
    formedSessionId: string | null;
    formedSessionTitle: string | null;
    sourceSessionTitles: string[];
    sources: string[];
  };
  neighbors: CognitionNeighborItem[];
  truncated: boolean;
  nextCursor: string | null;
};

export type CognitionSearchHit = {
  frameId: string;
  title: string;
  snippet: string;
  retired: boolean;
  score: number;
  updatedVersion: number | null;
  documentKind: string;
};

export type CognitionSearchPage = {
  generatedAt: string;
  contextId: string;
  query: string;
  hits: CognitionSearchHit[];
  nextCursor: string | null;
  hasMore: boolean;
};

export type CognitionMutateReceipt = {
  ok: true;
  frameId: string;
  action: CognitionMutateAction;
  mindVersion: number;
  protected: boolean;
  status: "active" | "retiring" | "retired";
};

type SExprNode =
  | { type: "atom"; value: string; quoted: boolean }
  | { type: "list"; items: SExprNode[] };

const MAX_SEXPR_PARSE_CHARS = 32768;

const FIELD_LABEL_MAP: Record<string, string> = {
  title: "主题",
  topic: "话题",
  name: "名称",
  summary: "摘要",
  headline: "核心命题",
  subject: "主语",
  claim: "判断",
  fact: "事实",
  goal: "目标",
  intent: "意图",
  project: "所属范围",
  kind: "类型",
  category: "分类",
  state: "状态",
  status: "状态",
  detail: "细节",
  details: "细节",
  note: "附注",
  notes: "附注",
  context: "语境",
  source: "来源",
  evidence: "依据",
  outcome: "结果",
  decision: "结论",
  preference: "偏好",
  constraint: "约束",
  entity: "对象",
  role: "角色",
};

const TITLE_KEY_PRIORITY = [
  "title",
  "headline",
  "topic",
  "name",
  "claim",
  "goal",
  "fact",
  "summary",
  "subject",
  "decision",
  "preference",
  "intent",
  "detail",
  "note",
];

const CLUSTER_KEY_PRIORITY = [
  "project",
  "category",
  "kind",
  "topic",
  "subject",
  "entity",
  "role",
];

function cleanInlineText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateText(text: string, maxChars: number): string {
  const normalized = cleanInlineText(text);
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function parseSExprTokens(input: string): SExprNode[] {
  const source =
    input.length > MAX_SEXPR_PARSE_CHARS
      ? input.slice(0, MAX_SEXPR_PARSE_CHARS)
      : input;
  const len = source.length;
  let pos = 0;

  const parseValue = (depth: number): SExprNode | null => {
    while (pos < len && /\s/.test(source[pos]!)) pos++;
    if (pos >= len) return null;
    const ch = source[pos]!;
    if (ch === "(") {
      pos++;
      if (depth > 24) {
        let balance = 1;
        while (pos < len && balance > 0) {
          if (source[pos] === "(") balance++;
          else if (source[pos] === ")") balance--;
          else if (source[pos] === '"') {
            pos++;
            while (pos < len) {
              if (source[pos] === "\\") pos += 2;
              else if (source[pos] === '"') break;
              else pos++;
            }
          }
          pos++;
        }
        return { type: "list", items: [] };
      }
      const items: SExprNode[] = [];
      let safety = 0;
      while (pos < len && safety < 512) {
        safety++;
        while (pos < len && /\s/.test(source[pos]!)) pos++;
        if (pos >= len) break;
        if (source[pos] === ")") {
          pos++;
          break;
        }
        const item = parseValue(depth + 1);
        if (!item) break;
        items.push(item);
      }
      return { type: "list", items };
    }
    if (ch === ")") {
      pos++;
      return null;
    }
    if (ch === '"') {
      pos++;
      let out = "";
      while (pos < len) {
        const c = source[pos]!;
        if (c === "\\" && pos + 1 < len) {
          const next = source[pos + 1]!;
          if (next === "n") out += "\n";
          else if (next === "t") out += "\t";
          else out += next;
          pos += 2;
          continue;
        }
        if (c === '"') {
          pos++;
          break;
        }
        out += c;
        pos++;
      }
      return { type: "atom", value: out, quoted: true };
    }
    let start = pos;
    while (
      pos < len &&
      !/\s/.test(source[pos]!) &&
      source[pos] !== "(" &&
      source[pos] !== ")" &&
      source[pos] !== '"'
    ) {
      pos++;
    }
    return { type: "atom", value: source.slice(start, pos), quoted: false };
  };

  const nodes: SExprNode[] = [];
  let guard = 0;
  while (pos < len && guard < 128) {
    guard++;
    while (pos < len && /\s/.test(source[pos]!)) pos++;
    if (pos >= len) break;
    const node = parseValue(0);
    if (!node) break;
    nodes.push(node);
  }
  return nodes;
}

function flattenSExprText(node: SExprNode): string {
  if (node.type === "atom") return node.value;
  if (node.items.length === 0) return "";
  return node.items.map(flattenSExprText).filter(Boolean).join(" ");
}

function formatFieldLabel(key: string): string {
  const lower = key.toLowerCase();
  if (FIELD_LABEL_MAP[lower]) return FIELD_LABEL_MAP[lower];
  return key.replace(/[-_]+/g, " ");
}

export type ParsedCognitionBody = {
  title: string;
  preview: string;
  clusterKey: string;
  fields: CognitionFrameField[];
};

/**
 * 安全解析 Morphz Runtime 的 `(context-body ...)` S-expr 字符串，
 * 提取可读标题、摘要、聚类标签与结构化字段。永不抛异常。
 */
export function parseCognitionFrameBody(
  rawBody: string | null | undefined,
  fallbackId: string,
): ParsedCognitionBody {
  const body = typeof rawBody === "string" ? rawBody.trim() : "";
  if (!body) {
    return {
      title: truncateText(fallbackId, 64),
      preview: "",
      clusterKey: "general",
      fields: [],
    };
  }

  const exprs = parseSExprTokens(body);
  let targetItems: SExprNode[] = [];

  if (exprs.length === 1 && exprs[0]?.type === "list") {
    const root = exprs[0];
    if (
      root.items.length > 0 &&
      root.items[0]?.type === "atom" &&
      !root.items[0].quoted
    ) {
      const head = root.items[0].value.toLowerCase();
      if (head === "context-body" || head === "frame" || head === "cognition") {
        targetItems = root.items.slice(1);
      } else {
        targetItems = [root];
      }
    } else {
      targetItems = root.items;
    }
  } else {
    targetItems = exprs;
  }

  const fields: CognitionFrameField[] = [];
  const bareAtoms: string[] = [];

  for (const item of targetItems) {
    if (item.type === "atom") {
      const cleaned = cleanInlineText(item.value);
      if (cleaned) bareAtoms.push(cleaned);
      continue;
    }
    if (item.items.length === 0) continue;
    const head = item.items[0]!;
    if (head.type === "atom" && !head.quoted && item.items.length >= 2) {
      const key = head.value.trim();
      const valText = cleanInlineText(
        item.items.slice(1).map(flattenSExprText).filter(Boolean).join(" "),
      );
      if (key && valText) {
        fields.push({
          key,
          label: formatFieldLabel(key),
          value: valText,
        });
      }
    } else {
      const text = cleanInlineText(flattenSExprText(item));
      if (text) bareAtoms.push(text);
    }
  }

  let rawTitle = "";
  for (const candidateKey of TITLE_KEY_PRIORITY) {
    const found = fields.find((f) => f.key.toLowerCase() === candidateKey);
    if (found && found.value) {
      rawTitle = found.value;
      break;
    }
  }
  if (!rawTitle && fields.length > 0) {
    const firstDescriptive = fields.find(
      (f) => !["project", "kind", "category", "state", "status"].includes(f.key.toLowerCase()),
    );
    rawTitle = (firstDescriptive ?? fields[0]!).value;
  }
  if (!rawTitle && bareAtoms.length > 0) {
    rawTitle = bareAtoms.join(" ");
  }
  if (!rawTitle) {
    rawTitle = cleanInlineText(body.replace(/[()"]+/g, " ")) || fallbackId;
  }

  const title = truncateText(rawTitle, 64);

  const previewCandidates = [
    ...fields
      .filter((f) => f.value !== rawTitle)
      .map((f) => (f.key.toLowerCase() === "summary" || f.key.toLowerCase() === "detail" ? f.value : `${f.label}：${f.value}`)),
    ...bareAtoms.filter((a) => a !== rawTitle),
  ];
  const previewSource =
    previewCandidates.length > 0 ? previewCandidates.join(" · ") : rawTitle;
  const preview = truncateText(previewSource, 140);

  let clusterKey = "general";
  for (const candidateKey of CLUSTER_KEY_PRIORITY) {
    const found = fields.find((f) => f.key.toLowerCase() === candidateKey);
    if (found && found.value) {
      clusterKey = truncateText(found.value.toLowerCase(), 32);
      break;
    }
  }
  if (clusterKey === "general" && fields.length > 0) {
    clusterKey = truncateText(fields[0]!.key.toLowerCase(), 32);
  }

  return {
    title,
    preview,
    clusterKey,
    fields: fields.slice(0, 40),
  };
}
