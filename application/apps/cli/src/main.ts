import { readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import {
  clearCliConfig,
  discoverLocalApi,
  normalizeServerUrl,
  readCliConfig,
  resolveConnection,
  writeCliConfig,
} from "./config.js";
import { MorphzApiClient, MorphzApiError } from "./client.js";
import { runMcpServer } from "./mcp.js";
import { readDoc, readResource, readTask } from "./resources.js";
import { readReference } from "../../../packages/core/src/resource-address.js";
import { runAppCommand } from "./app-commands.js";
import type {
  CollaboratorScope,
  OwnerTokenScope,
} from "../../../packages/core/src/collaborators.js";

export interface CliIo {
  stdout?: Writable;
  stderr?: Writable;
  stdin?: Readable;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

function parseArgv(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eqIndex = arg.indexOf("=");
    const key = eqIndex >= 0 ? arg.slice(2, eqIndex) : arg.slice(2);
    let value: string | boolean = true;
    if (eqIndex >= 0) {
      value = arg.slice(eqIndex + 1);
    } else if (
      i + 1 < argv.length &&
      !argv[i + 1]!.startsWith("--") &&
      !["json", "help", "wait", "all", "reopen", "unassigned", "dry-run"].includes(key)
    ) {
      value = argv[++i]!;
    }
    const existing = flags[key];
    if (existing === undefined) {
      flags[key] = value;
    } else if (Array.isArray(existing)) {
      existing.push(String(value));
    } else {
      flags[key] = [String(existing), String(value)];
    }
  }
  return { positionals, flags };
}

function flagString(
  flags: ParsedArgs["flags"],
  key: string,
): string | undefined {
  const value = flags[key];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[value.length - 1];
  return undefined;
}

function taskAssignee(flags: ParsedArgs["flags"]): string | null | undefined {
  if (flags.unassigned !== undefined) {
    if (flags.unassigned !== true || flags.assignee !== undefined)
      throw new Error("--unassigned 无需值，不能和 --assignee 同时指定。");
    return null;
  }
  if (flags.assignee !== undefined && (typeof flags.assignee !== "string" || !flags.assignee.trim()))
    throw new Error("请指定一个负责人 ID 或使用 --unassigned。");
  return flags.assignee;
}

function flagList(flags: ParsedArgs["flags"], key: string): string[] | undefined {
  const value = flags[key];
  if (value === undefined || typeof value === "boolean") return undefined;
  const parts = (Array.isArray(value) ? value : [value])
    .flatMap((v) => v.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length ? parts : [];
}

function flagNumber(flags: ParsedArgs["flags"], key: string): number | undefined {
  const s = flagString(flags, key);
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new Error(`参数 --${key} 必须是数字。`);
  return n;
}

const HELP_TEXT = `Morphz CLI & MCP Client

用法:
  morphz [全局参数] <命令> [子命令] [选项]

全局参数:
  --url <url>      指定 Morphz 服务地址（默认自动发现桌面端 local-api.json）
  --token <tok>    指定 API Token（也可用环境变量 MORPHZ_TOKEN）
  --agent <id>     云端多 Agent 场景指定目标 Agent ID
  --json           以纯 JSON 格式输出
  -h, --help       显示帮助

命令:
  login --token <tok> [--url <url>] [--agent <id>]
  logout
  whoami
  projects list|get <projectId>
  resources read <morphz://…>
  tasks list|get|create|revise|comment|deliver|review|complete
  tasks list 或 create 可选 --unassigned 或 --assignee <id>
  tasks revise <taskId> (--unassigned | --assignee <id>) [--revision <n>]
  docs list|read|create|revise
  chat send <message> [--wait] [--timeout <sec>] [--project <id>] [--conversation <id>]
  chat history [--limit <n>] [--project <id>] [--conversation <id>]
  collaborators list|create|revoke
  tokens list|create|revoke
  app validate|pack|dev [dir] [--out <file>] [--entry <file>] [--socket <path>]
  mcp              启动标准 stdio MCP Server（默认禁用 stdout 日志）
`;

function printResult(
  stdout: Writable,
  asJson: boolean,
  data: unknown,
  humanFormatter: () => string,
) {
  if (asJson) {
    stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  } else {
    const out = humanFormatter();
    stdout.write(out.endsWith("\n") ? out : `${out}\n`);
  }
}

export async function runCli(
  argv: string[],
  io: CliIo = {},
): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stdin = io.stdin ?? process.stdin;
  const env = io.env ?? process.env;

  const { positionals, flags } = parseArgv(argv);
  const asJson = flags.json === true;
  const overrideUrl = flagString(flags, "url");
  const overrideToken = flagString(flags, "token");
  const overrideAgent = flagString(flags, "agent");

  const [cmd, sub, ...rest] = positionals;

  if (!cmd || flags.help === true || cmd === "help") {
    stdout.write(HELP_TEXT);
    return 0;
  }

  const makeClient = (opts?: {
    requireUrl?: boolean;
    allowPendingLocalApi?: boolean;
  }) => {
    const conn = resolveConnection({
      url: overrideUrl,
      token: overrideToken,
      agentId: overrideAgent,
      env,
      requireToken: true,
      allowPendingLocalApi: opts?.allowPendingLocalApi,
    });
    if (opts?.requireUrl && !conn.url) {
      throw new Error("缺少服务地址。");
    }
    return new MorphzApiClient({
      url: conn.url,
      token: conn.token,
      agentId: conn.agentId,
      fetchImpl: io.fetchImpl,
      ...(conn.source === "local-api"
        ? {
            rediscoverUrl: () => {
              const next = discoverLocalApi(env);
              return next.found ? next.url : null;
            },
          }
        : {}),
    });
  };

  try {
    if (cmd === "logout") {
      const removed = clearCliConfig(env);
      printResult(stdout, asJson, { removed }, () =>
        removed ? "已清除本地 CLI 登录凭据。" : "本地未保存 CLI 登录凭据。",
      );
      return 0;
    }

    if (cmd === "login") {
      const token = overrideToken || env.MORPHZ_TOKEN || "";
      if (!token) {
        throw new Error("请通过 --token <tok> 或 MORPHZ_TOKEN 提供 API Token。");
      }
      let targetUrl = overrideUrl || env.MORPHZ_URL;
      if (!targetUrl) {
        const local = discoverLocalApi(env);
        if (!local.found) {
          throw new Error(
            `${local.reason} 请先启动 Morphz 桌面端，或传入 --url <url>。`,
          );
        }
        targetUrl = local.url;
      }
      const normalizedUrl = normalizeServerUrl(targetUrl);
      const client = new MorphzApiClient({
        url: normalizedUrl,
        token,
        agentId: overrideAgent ?? env.MORPHZ_AGENT_ID,
        fetchImpl: io.fetchImpl,
      });
      const who = await client.whoami();
      // Only persist explicit URL when caller explicitly passed one (or env);
      // otherwise let future desktop runs continue discovering dynamic local-api ports!
      const existing = readCliConfig(env);
      const persistUrl =
        overrideUrl || env.MORPHZ_URL ? normalizedUrl : existing?.url;
      const savedAt = writeCliConfig(
        {
          ...(persistUrl ? { url: persistUrl } : {}),
          token,
          ...(overrideAgent ?? env.MORPHZ_AGENT_ID
            ? { agentId: overrideAgent ?? env.MORPHZ_AGENT_ID }
            : {}),
        },
        env,
      );
      printResult(
        stdout,
        asJson,
        { url: normalizedUrl, configPath: savedAt, identity: who },
        () =>
          `登录成功：${who.name} (${who.actorType}) @ ${normalizedUrl}\n凭据已保存至 ${savedAt}`,
      );
      return 0;
    }

    if (cmd === "app") {
      return await runAppCommand({
        sub,
        rest,
        asJson,
        outPath: flagString(flags, "out"),
        entry: flagString(flags, "entry"),
        socketPath: flagString(flags, "socket"),
        endpoint: flagString(flags, "endpoint"),
        token: flagString(flags, "token"),
        dryRun: flags["dry-run"] === true,
        stdout,
        stderr,
      });
    }

    if (cmd === "mcp") {
      const client = makeClient({ allowPendingLocalApi: true });
      await runMcpServer(client, { input: stdin, output: stdout, stderr });
      return 0;
    }

    if (cmd === "whoami") {
      const client = makeClient();
      const who = await client.whoami();
      printResult(stdout, asJson, who, () =>
        [
          `身份: ${who.name} (${who.actorType === "owner" ? "主人" : `协作者 · ${who.actantKind}`})`,
          ...(who.role ? [`角色: ${who.role}`] : []),
          `权限: ${who.scopes.join(", ")}`,
          `无项目事项: ${who.unfiledTaskAccess} | 无项目资料: ${who.unfiledDocAccess} | 项目范围: ${who.projectAccess}`,
          ...(who.conversationId ? [`专属对话 ID: ${who.conversationId}`] : []),
        ].join("\n"),
      );
      return 0;
    }

    if (cmd === "resources") {
      if (sub !== "read" || !rest[0]) throw new Error("用法: morphz resources read <morphz://…>");
      const result = await readResource(makeClient(), rest[0]);
      printResult(stdout, asJson, result, () => JSON.stringify(result, null, 2));
      return 0;
    }

    if (cmd === "projects") {
      const client = makeClient();
      if (sub === "list") {
        const projects = await client.listProjects({
          status: flagString(flags, "status") as
            | "active"
            | "archived"
            | "deleted"
            | "all"
            | undefined,
          limit: flagNumber(flags, "limit"),
        });
        printResult(stdout, asJson, projects, () =>
          projects.length
            ? projects
                .map((p) => `${p.id}\t[${p.kind ?? "project"}]\t${p.title}`)
                .join("\n")
            : "暂无可见项目。",
        );
        return 0;
      }
      if (sub === "get") {
        const projectId = rest[0];
        if (!projectId) throw new Error("用法: morphz projects get <projectId>");
        const project = await client.getProject(readReference("project", projectId).id);
        printResult(stdout, asJson, project, () =>
          `${project.id} — ${project.title} (rev ${project.revision})`,
        );
        return 0;
      }
      throw new Error("用法: morphz projects <list|get>");
    }

    if (cmd === "tasks") {
      const client = makeClient();
      if (sub === "list") {
        const tasks = await client.listTasks({
          assigneeId: taskAssignee(flags),
          projectId: flagString(flags, "project"),
          execution: flagString(flags, "execution") as
            | "open"
            | "planned"
            | "active"
            | "waiting"
            | "completed"
            | "cancelled"
            | "all"
            | undefined,
          search: flagString(flags, "search"),
          limit: flagNumber(flags, "limit"),
        });
        printResult(stdout, asJson, tasks, () =>
          tasks.length
            ? tasks
                .map(
                  (t) =>
                    `${t.id}\t[${t.execution}${t.delivery && t.delivery !== "none" ? `/${t.delivery}` : ""}]\t${t.title}`,
                )
                .join("\n")
            : "暂无可见事项。",
        );
        return 0;
      }
      if (sub === "get") {
        const taskId = rest[0];
        if (!taskId) throw new Error("用法: morphz tasks get <taskId>");
        const { task, responses } = await readTask(client, taskId);
        printResult(stdout, asJson, { task, responses }, () => {
          const lines = [
            `${task.id} | ${task.title}`,
            `状态: ${task.execution} | 交付: ${task.delivery ?? "none"} | 修订: r${task.revision} | 负责人: ${task.assigneeId || "未指派"}`,
            ...(task.description ? ["", task.description] : []),
          ];
          if (responses.length) {
            lines.push("", `动态与交付 (${responses.length}):`);
            for (const r of responses) {
              lines.push(`- [${r.kind}] ${r.authorActantId}: ${r.body}`);
            }
          }
          return lines.join("\n");
        });
        return 0;
      }
      if (sub === "create") {
        const title = rest[0] || flagString(flags, "title");
        if (!title) {
          throw new Error("用法: morphz tasks create <title> [--project <id>] [--desc <text>]");
        }
        const taskId = await client.createTask({
          title,
          description: flagString(flags, "desc") ?? flagString(flags, "description"),
          projectId: flagString(flags, "project"),
          assigneeId: taskAssignee(flags),
          dueDate: flagString(flags, "due"),
        });
        printResult(stdout, asJson, { taskId }, () => `已创建事项: ${taskId}`);
        return 0;
      }
      if (sub === "revise") {
        const taskId = rest[0];
        const assigneeId = taskAssignee(flags);
        if (!taskId || assigneeId === undefined)
          throw new Error("用法: morphz tasks revise <taskId> (--unassigned | --assignee <id>) [--revision <n>]");
        await client.reviseTask({
          taskId,
          assigneeId,
          expectedRevision: flagNumber(flags, "revision"),
        });
        printResult(stdout, asJson, { taskId }, () => `已修改事项负责人: ${taskId}`);
        return 0;
      }
      if (sub === "comment") {
        const taskId = rest[0];
        const body = rest.slice(1).join(" ") || flagString(flags, "body");
        if (!taskId || !body) {
          throw new Error("用法: morphz tasks comment <taskId> <body>");
        }
        const commandId = await client.commentTask(taskId, body);
        printResult(stdout, asJson, { commandId, taskId }, () => `已评论事项 ${taskId}`);
        return 0;
      }
      if (sub === "deliver") {
        const taskId = rest[0];
        const summary = rest.slice(1).join(" ") || flagString(flags, "summary");
        if (!taskId || !summary) {
          throw new Error(
            "用法: morphz tasks deliver <taskId> <summary> [--result <id1,id2>]",
          );
        }
        const resultIds = flagList(flags, "result") ?? flagList(flags, "results");
        const id = await client.deliverTask(taskId, summary, {
          expectedRevision: flagNumber(flags, "revision"),
          resultIds,
        });
        printResult(stdout, asJson, { taskId: id }, () => `已交付事项: ${id}`);
        return 0;
      }
      if (sub === "review") {
        const taskId = rest[0];
        const action = (flagString(flags, "action") ?? rest[1] ?? "accept") as
          | "accept"
          | "request_changes";
        if (!taskId || (action !== "accept" && action !== "request_changes")) {
          throw new Error(
            "用法: morphz tasks review <taskId> [--action accept|request_changes] [--body <reason>]",
          );
        }
        const id = await client.reviewTask(taskId, action, {
          expectedRevision: flagNumber(flags, "revision"),
          body: flagString(flags, "body"),
        });
        printResult(stdout, asJson, { taskId: id, action }, () => `已审核事项 ${id}: ${action}`);
        return 0;
      }
      if (sub === "complete") {
        const taskId = rest[0];
        if (!taskId) throw new Error("用法: morphz tasks complete <taskId> [--reopen]");
        const completed = flags.reopen !== true;
        const id = await client.completeTask(taskId, completed, {
          expectedRevision: flagNumber(flags, "revision"),
        });
        printResult(
          stdout,
          asJson,
          { taskId: id, completed },
          () => `${completed ? "已完成" : "已重开"}事项: ${id}`,
        );
        return 0;
      }
      throw new Error("用法: morphz tasks <list|get|create|revise|comment|deliver|review|complete>");
    }

    if (cmd === "docs") {
      const client = makeClient();
      if (sub === "list") {
        const docs = await client.listContent({
          projectId: flagString(flags, "project"),
          kind: flagString(flags, "kind"),
          query: flagString(flags, "query"),
          limit: flagNumber(flags, "limit"),
        });
        printResult(stdout, asJson, docs, () =>
          docs.length
            ? docs.map((d) => `${d.id}\t[${d.kind}]\t${d.title}`).join("\n")
            : "暂无可见资料。",
        );
        return 0;
      }
      if (sub === "read") {
        const contentId = rest[0];
        if (!contentId) throw new Error("用法: morphz docs read <contentId>");
        const doc = await readDoc(
          client,
          contentId,
          flagNumber(flags, "revision"),
        );
        printResult(stdout, asJson, doc, () =>
          `# ${doc.title} (${doc.contentId} @ r${doc.revision})\n\n${doc.markdown}`,
        );
        return 0;
      }
      if (sub === "create") {
        const title = flagString(flags, "title") ?? rest[0];
        const filePath = flagString(flags, "file");
        const markdown = filePath
          ? readFileSync(filePath, "utf8")
          : (flagString(flags, "body") ?? rest.slice(1).join(" "));
        if (!title || markdown === undefined) {
          throw new Error(
            "用法: morphz docs create <title> --body <markdown> | --file <path> [--project <id>]",
          );
        }
        const created = await client.createDocument({
          title,
          markdown,
          projectId: flagString(flags, "project"),
        });
        printResult(
          stdout,
          asJson,
          created,
          () => `已创建文档: ${created.contentId}`,
        );
        return 0;
      }
      if (sub === "revise") {
        const contentId = rest[0];
        if (!contentId) {
          throw new Error(
            "用法: morphz docs revise <contentId> [--title <t>] [--body <md> | --file <path>]",
          );
        }
        const filePath = flagString(flags, "file");
        const markdown = filePath
          ? readFileSync(filePath, "utf8")
          : flagString(flags, "body");
        const updated = await client.reviseDocument({
          contentId,
          expectedRevision: flagNumber(flags, "revision"),
          title: flagString(flags, "title"),
          markdown,
        });
        printResult(
          stdout,
          asJson,
          updated,
          () => `已更新文档: ${updated.contentId}`,
        );
        return 0;
      }
      throw new Error("用法: morphz docs <list|read|create|revise>");
    }

    if (cmd === "chat") {
      const client = makeClient();
      if (sub === "send") {
        const body = rest.join(" ") || flagString(flags, "body");
        if (!body) {
          throw new Error(
            "用法: morphz chat send <message> [--wait] [--timeout <sec>]",
          );
        }
        const sent = await client.sendMessage(body, {
          projectId: flagString(flags, "project"),
          conversationId: flagString(flags, "conversation"),
        });
        if (flags.wait === true) {
          const timeoutSeconds = flagNumber(flags, "timeout") ?? 60;
          const reply = await client.waitForReply(
            sent.projectId,
            sent.conversationId,
            sent.entityId,
            Math.max(1000, timeoutSeconds * 1000),
          );
          printResult(stdout, asJson, { ...sent, ...reply }, () => {
            if (reply.error) return `发送成功 (${sent.entityId})，但回复报错: ${reply.error}`;
            const texts = reply.replies
              .filter((r) => r.kind === "reply" || r.kind === "evaluation")
              .map((r) => r.text)
              .filter(Boolean);
            return texts.length
              ? texts.join("\n\n")
              : reply.completed
                ? "Morphz 已完成响应（无文本内容）。"
                : `已发送消息 (${sent.entityId})，等待回复超时。`;
          });
          return 0;
        }
        printResult(
          stdout,
          asJson,
          sent,
          () => `已发送消息: ${sent.entityId} -> 对话 ${sent.conversationId}`,
        );
        return 0;
      }
      if (sub === "history") {
        let projectId = flagString(flags, "project");
        let conversationId = flagString(flags, "conversation");
        if (!projectId || !conversationId) {
          const conv = await client.resolveDefaultConversation();
          projectId = projectId ?? conv.projectId;
          conversationId = conversationId ?? conv.id;
        }
        const history = await client.readConversationHistory(
          projectId,
          conversationId,
          { limit: flagNumber(flags, "limit") ?? 20 },
        );
        printResult(stdout, asJson, history, () => {
          const lines: string[] = [];
          const replyByInput = new Map<string, string[]>();
          for (const m of history.runtime.messages) {
            if (!m.inputId || !m.text) continue;
            const list = replyByInput.get(m.inputId) ?? [];
            list.push(m.text);
            replyByInput.set(m.inputId, list);
          }
          for (const input of history.inputs) {
            lines.push(`[${input.createdAt}] ${input.author.actantId}: ${input.body}`);
            for (const text of replyByInput.get(input.id) ?? []) {
              lines.push(`  Morphz: ${text}`);
            }
          }
          return lines.length ? lines.join("\n") : "暂无消息记录。";
        });
        return 0;
      }
      throw new Error("用法: morphz chat <send|history>");
    }

    if (cmd === "collaborators") {
      const client = makeClient();
      if (sub === "list") {
        const list = await client.listCollaborators({
          status: flagString(flags, "status") as
            | "active"
            | "disabled"
            | "revoked"
            | undefined,
          limit: flagNumber(flags, "limit"),
        });
        printResult(stdout, asJson, list, () =>
          list.length
            ? list
                .map(
                  (c) =>
                    `${c.id}\t[${c.status}/${c.kind}]\t${c.name}${c.role ? ` (${c.role})` : ""}\t对话:${c.conversationId}`,
                )
                .join("\n")
            : "暂无协作者。",
        );
        return 0;
      }
      if (sub === "create") {
        const name = rest[0] || flagString(flags, "name");
        if (!name) throw new Error("用法: morphz collaborators create <name>");
        const res = await client.createCollaborator({
          name,
          kind: (flagString(flags, "kind") as "agent" | "human" | undefined) ?? "agent",
          role: flagString(flags, "role"),
          projectAccess:
            (flagString(flags, "projects") as "none" | "selected" | "all" | undefined) ??
            "all",
          projectIds: flagList(flags, "project-id") ?? [],
          unfiledTaskAccess:
            (flagString(flags, "unfiled-tasks") as
              | "assigned"
              | "all"
              | "none"
              | undefined) ?? "all",
          unfiledDocAccess:
            (flagString(flags, "unfiled-docs") as
              | "linked"
              | "read"
              | "write"
              | "none"
              | undefined) ?? "write",
          scopes: flagList(flags, "scopes") as CollaboratorScope[] | undefined,
          contextSharing:
            (flagString(flags, "context") as "shared" | "isolated" | undefined) ??
            "shared",
        });
        printResult(stdout, asJson, res, () =>
          [
            `已创建协作者: ${res.collaborator.name} (${res.collaborator.id})`,
            `专属对话 ID: ${res.collaborator.conversationId}`,
            `一次性明文令牌: ${res.plaintext}`,
          ].join("\n"),
        );
        return 0;
      }
      if (sub === "revoke") {
        const id = rest[0];
        if (!id) throw new Error("用法: morphz collaborators revoke <collaboratorId>");
        const res = await client.revokeCollaborator(id);
        printResult(stdout, asJson, res, () => `已吊销协作者: ${res.id}`);
        return 0;
      }
      throw new Error("用法: morphz collaborators <list|create|revoke>");
    }

    if (cmd === "tokens") {
      const client = makeClient();
      if (sub === "list") {
        const list = await client.listApiTokens({
          collaboratorId: flagString(flags, "collaborator"),
          limit: flagNumber(flags, "limit"),
        });
        printResult(stdout, asJson, list, () =>
          list.length
            ? list
                .map(
                  (t) =>
                    `${t.id}\t${t.tokenPrefix}...\t[${t.status}]\t${t.name}\t(${t.collaboratorName ?? "个人 PAT"})`,
                )
                .join("\n")
            : "暂无 API 令牌。",
        );
        return 0;
      }
      if (sub === "create") {
        const name = rest[0] || flagString(flags, "name");
        if (!name) {
          throw new Error(
            "用法: morphz tokens create <name> [--collaborator <id>] [--days <n>]",
          );
        }
        const res = await client.createApiToken({
          name,
          collaboratorId: flagString(flags, "collaborator") ?? null,
          scopes: flagList(flags, "scopes") as OwnerTokenScope[] | undefined,
          expiresInDays: flagNumber(flags, "days") ?? null,
        });
        printResult(stdout, asJson, res, () =>
          [`已创建令牌: ${res.token.id}`, `一次性明文令牌: ${res.plaintext}`].join(
            "\n",
          ),
        );
        return 0;
      }
      if (sub === "revoke") {
        const tokenId = rest[0];
        if (!tokenId) throw new Error("用法: morphz tokens revoke <tokenId>");
        const res = await client.revokeApiToken(tokenId);
        printResult(stdout, asJson, res, () => `已吊销令牌: ${res.id}`);
        return 0;
      }
      throw new Error("用法: morphz tokens <list|create|revoke>");
    }

    throw new Error(`未知命令: ${cmd}（运行 morphz --help 查看用法）`);
  } catch (err) {
    const payload =
      err instanceof MorphzApiError
        ? { error: err.message, code: err.code, status: err.status }
        : { error: err instanceof Error ? err.message : String(err) };
    if (asJson) {
      stderr.write(`${JSON.stringify(payload)}\n`);
    } else {
      stderr.write(`错误: ${payload.error}\n`);
    }
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const code = await runCli(process.argv.slice(2));
  if (code !== 0) process.exitCode = code;
}
