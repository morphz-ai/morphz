import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { DocumentEdit } from "../../../packages/core/src/document-edits.js";
import type { CollaboratorScope, WhoamiView } from "../../../packages/core/src/collaborators.js";
import { MorphzApiClient } from "./client.js";
import { readDoc, readResource, readTask, resourceTemplates } from "./resources.js";

export interface McpToolDefinition {
  name: string;
  description: string;
  requiredScope?: string;
  ownerOnly?: boolean;
  inputSchema: Record<string, unknown>;
}

const TOOL_CATALOG: McpToolDefinition[] = [
  {
    name: "morphz_resource_read",
    description:
      "Read a morphz:// link directly in the connected center, using your current permissions. Accepts content (optional ?revision=N), task, project or conversation links. No title search needed. Returns metadataOnly for apps with no shared original reader, and the latest page for conversations.",
    inputSchema: {
      type: "object",
      properties: { uri: { type: "string", maxLength: 256, description: "The complete Morphz resource link." } },
      required: ["uri"],
      additionalProperties: false,
    },
  },
  {
    name: "morphz_whoami",
    description:
      "Inspect the current authenticated identity (collaborator or owner), granted scopes, project access, and dedicated conversation channel.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "morphz_tasks_list",
    description:
      "List visible Morphz tasks in inbox or authorized projects. Collaborators automatically see tasks assigned to them.",
    requiredScope: "tasks:read",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Optional project/inbox ID filter." },
        execution: {
          type: "string",
          enum: ["open", "planned", "active", "waiting", "completed", "cancelled", "all"],
        },
        assigneeId: { type: ["string", "null"], description: "Filter by actant ID; use null for unassigned tasks only." },
        search: { type: "string", description: "Optional title/description search query." },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "morphz_task_get",
    description:
      "Read one task by ID or morphz://task/<id>, including its current version and discussion/delivery responses.",
    requiredScope: "tasks:read",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "morphz_task_comment",
    description:
      "Post a progress update or comment on an accessible task.",
    requiredScope: "tasks:comment",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        body: { type: "string" },
      },
      required: ["taskId", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "morphz_task_deliver",
    description:
      "Submit a deliverable summary (and optional linked document/content IDs) for an assigned task so the workspace owner can review and accept it.",
    requiredScope: "tasks:deliver",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        summary: { type: "string", description: "Clear summary of deliverables and verification." },
        resultIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of produced content/document IDs.",
        },
        expectedRevision: { type: "integer", minimum: 1 },
      },
      required: ["taskId", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "morphz_task_create",
    description: "Create a new task in an authorized project or unfiled inbox.",
    requiredScope: "tasks:write",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        description: { type: "string" },
        projectId: { type: "string" },
        assigneeId: { type: ["string", "null"], description: "Actant ID; use null for unassigned. Omit to keep the default/current assignee." },
        dueDate: { type: "string" },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "morphz_task_revise",
    description: "Revise title, description, or metadata of an editable task.",
    requiredScope: "tasks:write",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        expectedRevision: { type: "integer", minimum: 1 },
        title: { type: "string" },
        description: { type: "string" },
        assigneeId: { type: ["string", "null"], description: "Actant ID; use null for unassigned. Omit to keep the default/current assignee." },
        dueDate: { type: ["string", "null"] },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "morphz_docs_list",
    description:
      "List documents and workspace content visible to the current identity (including task-linked desk documents or authorized project docs).",
    requiredScope: "docs:read",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        kind: { type: "string" },
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "morphz_doc_read",
    description: "Read a document by ID or morphz://content/<id> link. A ?revision=N link reads that exact version.",
    requiredScope: "docs:read",
    inputSchema: {
      type: "object",
      properties: {
        contentId: { type: "string" },
        revision: { type: "integer", minimum: 1 },
      },
      required: ["contentId"],
      additionalProperties: false,
    },
  },
  {
    name: "morphz_doc_create",
    description: "Create a new markdown document in an authorized space or project.",
    requiredScope: "docs:write",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        markdown: { type: "string" },
        projectId: { type: "string" },
      },
      required: ["title", "markdown"],
      additionalProperties: false,
    },
  },
  {
    name: "morphz_doc_revise",
    description:
      "Revise an existing markdown document using full markdown replacement or exact text edits.",
    requiredScope: "docs:write",
    inputSchema: {
      type: "object",
      properties: {
        contentId: { type: "string" },
        expectedRevision: { type: "integer", minimum: 1 },
        title: { type: "string" },
        markdown: { type: "string" },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              old_text: { type: "string" },
              new_text: { type: "string" },
              replace_all: { type: "boolean" },
            },
            required: ["old_text", "new_text"],
            additionalProperties: false,
          },
        },
      },
      required: ["contentId"],
      additionalProperties: false,
    },
  },
  {
    name: "morphz_projects_list",
    description: "List projects accessible to the current identity.",
    requiredScope: "projects:read",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["active", "archived", "deleted", "all"] },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "morphz_chat_send",
    description:
      "Send a message to Morphz in your dedicated 1v1 channel (collaborators) or chosen conversation, optionally waiting for Morphz's reply.",
    requiredScope: "chat:send",
    inputSchema: {
      type: "object",
      properties: {
        body: { type: "string" },
        projectId: { type: "string" },
        conversationId: { type: "string" },
        waitForReply: { type: "boolean" },
        timeoutSeconds: { type: "number", minimum: 1, maximum: 180 },
      },
      required: ["body"],
      additionalProperties: false,
    },
  },
  {
    name: "morphz_chat_history",
    description:
      "Read recent message history from your dedicated 1v1 channel (collaborators) or specified conversation.",
    requiredScope: "chat:read",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        conversationId: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  // Owner-only tools (never exposed to external collaborators)
  {
    name: "morphz_task_review",
    description: "Owner only: accept or request changes on a delivered task.",
    requiredScope: "tasks:admin",
    ownerOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        action: { type: "string", enum: ["accept", "request_changes"] },
        body: { type: "string" },
        expectedRevision: { type: "integer", minimum: 1 },
      },
      required: ["taskId", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "morphz_task_complete",
    description: "Owner only: mark a task as completed or reopen it.",
    requiredScope: "tasks:admin",
    ownerOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        completed: { type: "boolean" },
        expectedRevision: { type: "integer", minimum: 1 },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "morphz_collaborators_list",
    description: "Owner only: list workspace collaborators.",
    requiredScope: "collaborators:admin",
    ownerOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["active", "disabled", "revoked"] },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "morphz_collaborator_create",
    description: "Owner only: create a new collaborator and issue an initial API token.",
    requiredScope: "collaborators:admin",
    ownerOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        kind: { type: "string", enum: ["agent", "human"] },
        role: { type: "string" },
        projectAccess: { type: "string", enum: ["none", "selected", "all"] },
        projectIds: { type: "array", items: { type: "string" } },
        unfiledTaskAccess: { type: "string", enum: ["assigned", "all", "none"] },
        unfiledDocAccess: { type: "string", enum: ["linked", "read", "write", "none"] },
        scopes: { type: "array", items: { type: "string" } },
        contextSharing: { type: "string", enum: ["shared", "isolated"] },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "morphz_collaborator_revoke",
    description: "Owner only: revoke a collaborator and all of their tokens.",
    requiredScope: "collaborators:admin",
    ownerOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        collaboratorId: { type: "string" },
      },
      required: ["collaboratorId"],
      additionalProperties: false,
    },
  },
];

function visibleToolsFor(whoami: WhoamiView | null): McpToolDefinition[] {
  if (!whoami) {
    return TOOL_CATALOG.filter(
      (t) =>
        !t.ownerOnly &&
        (!t.requiredScope || t.requiredScope.endsWith(":read")),
    );
  }
  const scopes = new Set<string>(whoami.scopes);
  return TOOL_CATALOG.filter((tool) => {
    if (tool.name === "morphz_resource_read")
      return resourceTemplates.some(({ scope }) => scopes.has(scope));
    if (tool.ownerOnly && whoami.actorType !== "owner") return false;
    if (tool.requiredScope && !scopes.has(tool.requiredScope)) return false;
    return true;
  });
}

function asObj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function str(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`参数 ${label} 必须是非空字符串。`);
  }
  return value;
}

function optStr(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function taskAssigneeId(value: unknown): string | null | undefined {
  return value === undefined || value === null ? value : str(value, "assigneeId");
}

function optNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export function createMcpHandler(
  client: MorphzApiClient,
  options?: { notify?: (method: string) => void },
) {
  let lastScopeSignature: string | null = null;

  function observeWhoami(who: WhoamiView | null, notifyOnChange: boolean) {
    const sig = who ? [...who.scopes].sort().join(",") : null;
    if (
      notifyOnChange &&
      sig !== null &&
      lastScopeSignature !== null &&
      sig !== lastScopeSignature
    ) {
      options?.notify?.("notifications/tools/list_changed");
      options?.notify?.("notifications/resources/list_changed");
    }
    if (sig !== null) {
      lastScopeSignature = sig;
    }
  }

  async function callTool(name: string, rawArgs: unknown): Promise<unknown> {
    const args = asObj(rawArgs);
    switch (name) {
      case "morphz_resource_read":
        return readResource(client, str(args.uri, "uri"));
      case "morphz_whoami": {
        const who = await client.whoami();
        observeWhoami(who, true);
        return who;
      }
      case "morphz_tasks_list":
        return client.listTasks({
          projectId: optStr(args.projectId),
          assigneeId: taskAssigneeId(args.assigneeId),
          execution: optStr(args.execution) as
            | "open"
            | "planned"
            | "active"
            | "waiting"
            | "completed"
            | "cancelled"
            | "all"
            | undefined,
          search: optStr(args.search),
          limit: optNum(args.limit),
        });
      case "morphz_task_get":
        return readTask(client, str(args.taskId, "taskId"));
      case "morphz_task_comment":
        return {
          commandId: await client.commentTask(
            str(args.taskId, "taskId"),
            str(args.body, "body"),
          ),
        };
      case "morphz_task_deliver": {
        const taskId = str(args.taskId, "taskId");
        const summary = str(args.summary, "summary");
        const resultIds = Array.isArray(args.resultIds)
          ? args.resultIds.filter((x): x is string => typeof x === "string")
          : undefined;
        return {
          taskId: await client.deliverTask(taskId, summary, {
            expectedRevision: optNum(args.expectedRevision),
            resultIds,
          }),
        };
      }
      case "morphz_task_create":
        return {
          taskId: await client.createTask({
            title: str(args.title, "title"),
            description: typeof args.description === "string" ? args.description : "",
            projectId: optStr(args.projectId),
            assigneeId: taskAssigneeId(args.assigneeId),
            dueDate: optStr(args.dueDate),
          }),
        };
      case "morphz_task_revise":
        return {
          taskId: await client.reviseTask({
            taskId: str(args.taskId, "taskId"),
            expectedRevision: optNum(args.expectedRevision),
            title: typeof args.title === "string" ? args.title : undefined,
            description:
              typeof args.description === "string" ? args.description : undefined,
            assigneeId: taskAssigneeId(args.assigneeId),
            dueDate:
              args.dueDate === null || typeof args.dueDate === "string"
                ? args.dueDate
                : undefined,
          }),
        };
      case "morphz_docs_list":
        return client.listContent({
          projectId: optStr(args.projectId),
          kind: optStr(args.kind),
          query: optStr(args.query),
          limit: optNum(args.limit),
        });
      case "morphz_doc_read":
        if (args.revision !== undefined && typeof args.revision !== "number")
          throw new Error("资源版本无效。");
        return readDoc(client, str(args.contentId, "contentId"), args.revision);
      case "morphz_doc_create":
        return client.createDocument({
          title: str(args.title, "title"),
          markdown: typeof args.markdown === "string" ? args.markdown : "",
          projectId: optStr(args.projectId),
        });
      case "morphz_doc_revise":
        return client.reviseDocument({
          contentId: str(args.contentId, "contentId"),
          expectedRevision: optNum(args.expectedRevision),
          title: typeof args.title === "string" ? args.title : undefined,
          markdown: typeof args.markdown === "string" ? args.markdown : undefined,
          edits: Array.isArray(args.edits)
            ? (args.edits as DocumentEdit[])
            : undefined,
        });
      case "morphz_projects_list":
        return client.listProjects({
          status: optStr(args.status) as
            | "active"
            | "archived"
            | "deleted"
            | "all"
            | undefined,
          limit: optNum(args.limit),
        });
      case "morphz_chat_send": {
        const sent = await client.sendMessage(str(args.body, "body"), {
          projectId: optStr(args.projectId),
          conversationId: optStr(args.conversationId),
        });
        if (args.waitForReply === true) {
          const timeoutSeconds = optNum(args.timeoutSeconds) ?? 60;
          const reply = await client.waitForReply(
            sent.projectId,
            sent.conversationId,
            sent.entityId,
            Math.max(1000, timeoutSeconds * 1000),
          );
          return { ...sent, ...reply };
        }
        return sent;
      }
      case "morphz_chat_history": {
        let projectId = optStr(args.projectId);
        let conversationId = optStr(args.conversationId);
        if (!projectId || !conversationId) {
          const def = await client.resolveDefaultConversation();
          projectId = projectId ?? def.projectId;
          conversationId = conversationId ?? def.id;
        }
        return client.readConversationHistory(projectId, conversationId, {
          limit: optNum(args.limit),
        });
      }
      case "morphz_task_review": {
        const action = str(args.action, "action");
        if (action !== "accept" && action !== "request_changes") {
          throw new Error("action 必须是 accept 或 request_changes。");
        }
        return {
          taskId: await client.reviewTask(str(args.taskId, "taskId"), action, {
            expectedRevision: optNum(args.expectedRevision),
            body: typeof args.body === "string" ? args.body : undefined,
          }),
        };
      }
      case "morphz_task_complete":
        return {
          taskId: await client.completeTask(
            str(args.taskId, "taskId"),
            args.completed !== false,
            { expectedRevision: optNum(args.expectedRevision) },
          ),
        };
      case "morphz_collaborators_list":
        return client.listCollaborators({
          status: optStr(args.status) as
            | "active"
            | "disabled"
            | "revoked"
            | undefined,
          limit: optNum(args.limit),
        });
      case "morphz_collaborator_create":
        return client.createCollaborator({
          name: str(args.name, "name"),
          kind: (optStr(args.kind) as "agent" | "human" | undefined) ?? "agent",
          role: optStr(args.role),
          projectAccess:
            (optStr(args.projectAccess) as
              | "none"
              | "selected"
              | "all"
              | undefined) ?? "all",
          projectIds: Array.isArray(args.projectIds)
            ? args.projectIds.filter((x): x is string => typeof x === "string")
            : [],
          unfiledTaskAccess:
            (optStr(args.unfiledTaskAccess) as
              | "assigned"
              | "all"
              | "none"
              | undefined) ?? "all",
          unfiledDocAccess:
            (optStr(args.unfiledDocAccess) as
              | "linked"
              | "read"
              | "write"
              | "none"
              | undefined) ?? "write",
          scopes: Array.isArray(args.scopes)
            ? (args.scopes.filter(
                (x): x is string => typeof x === "string",
              ) as CollaboratorScope[])
            : undefined,
          contextSharing:
            (optStr(args.contextSharing) as "shared" | "isolated" | undefined) ??
            "shared",
        });
      case "morphz_collaborator_revoke":
        return client.revokeCollaborator(
          str(args.collaboratorId, "collaboratorId"),
        );
      default:
        throw new Error(`未知工具: ${name}`);
    }
  }

  return async function handleMessage(
    msg: JsonRpcRequest,
  ): Promise<JsonRpcResponse | null> {
    const hasId = msg.id !== undefined && msg.id !== null;
    const id = msg.id ?? null;
    const method = msg.method ?? "";

    // JSON-RPC notifications have no id and expect no reply.
    if (!hasId && method.startsWith("notifications/")) {
      return null;
    }

    if (method === "initialize") {
      const reqVersion = optStr(asObj(msg.params).protocolVersion);
      const protocolVersion =
        reqVersion === "2025-03-26" || reqVersion === "2024-11-05"
          ? reqVersion
          : "2024-11-05";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
          serverInfo: { name: "morphz-mcp", version: "0.1.0" },
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    // Listing templates advertises address formats only. Listing resources
    // must never enumerate a user's catalog, history or projects on connect.
    if (method === "resources/list")
      return { jsonrpc: "2.0", id, result: { resources: [] } };
    if (method === "resources/templates/list") {
      const who = await client
        .whoami()
        .catch(() => client.whoamiCached().catch(() => null));
      observeWhoami(who, false);
      const scopes = new Set<string>(who?.scopes);
      const resourceTemplatesForCaller = resourceTemplates
        .filter(({ scope }) => scopes.has(scope))
        .map(({ name, uriTemplate }) => ({ name, uriTemplate, mimeType: "application/json" }));
      return { jsonrpc: "2.0", id, result: { resourceTemplates: resourceTemplatesForCaller } };
    }
    if (method === "resources/read") {
      const uri = optStr(asObj(msg.params).uri);
      if (!uri)
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "缺少资源链接。" } };
      try {
        const value = await readResource(client, uri);
        const contents = [{ uri, mimeType: "application/json", text: JSON.stringify(value) }];
        return { jsonrpc: "2.0", id, result: { contents } };
      } catch (error) {
        return { jsonrpc: "2.0", id, error: {
          code: -32002,
          message: error instanceof Error ? error.message : "资源读取失败。",
        } };
      }
    }

    if (method === "tools/list") {
      let whoami: WhoamiView | null = null;
      try {
        whoami = await client.whoami();
      } catch {
        try {
          whoami = await client.whoamiCached();
        } catch {
          whoami = null;
        }
      }
      observeWhoami(whoami, false);
      const tools = visibleToolsFor(whoami).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }));
      return { jsonrpc: "2.0", id, result: { tools } };
    }

    if (method === "tools/call") {
      const params = asObj(msg.params);
      const toolName = optStr(params.name);
      if (!toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "缺少工具名称 params.name。" },
        };
      }
      const tool = TOOL_CATALOG.find((t) => t.name === toolName);
      if (!tool) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `未知工具: ${toolName}` },
        };
      }
      try {
        const result = await callTool(toolName, params.arguments);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          },
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: err instanceof Error ? err.message : String(err),
              },
            ],
            isError: true,
          },
        };
      }
    }

    if (!hasId) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `不支持的方法: ${method}` },
    };
  };
}

export async function runMcpServer(
  client: MorphzApiClient,
  io?: {
    input?: Readable;
    output?: Writable;
    stderr?: Writable;
  },
): Promise<void> {
  const input = io?.input ?? process.stdin;
  const output = io?.output ?? process.stdout;
  const stderr = io?.stderr ?? process.stderr;
  const handle = createMcpHandler(client, {
    notify: (method) => {
      output.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
    },
  });

  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      const errResp: JsonRpcResponse = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "JSON 解析失败。" },
      };
      output.write(`${JSON.stringify(errResp)}\n`);
      continue;
    }
    try {
      const resp = await handle(parsed);
      if (resp) {
        output.write(`${JSON.stringify(resp)}\n`);
      }
    } catch (err) {
      stderr.write(
        `[morphz-mcp] unhandled error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      if (parsed.id !== undefined && parsed.id !== null) {
        const errResp: JsonRpcResponse = {
          jsonrpc: "2.0",
          id: parsed.id,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : "内部错误",
          },
        };
        output.write(`${JSON.stringify(errResp)}\n`);
      }
    }
  }
}
