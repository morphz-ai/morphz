import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { MorphzApiClient } from "../apps/cli/src/client.js";
import { runCli } from "../apps/cli/src/main.js";
import { createMcpHandler } from "../apps/cli/src/mcp.js";
import { createAppServer } from "../apps/service/src/http.js";
import {
  hostOperations,
  type AgentToolArguments,
  type HostInvocation,
} from "../packages/application/src/agent-tools.js";
import { Application } from "../packages/application/src/application.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import {
  PlatformAgentTools,
  type PlatformAgentDomain,
} from "../packages/application/src/platform-agent-tools.js";
import { PlatformWorkService } from "../packages/application/src/platform-work-service.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";
import { PlatformStore } from "../packages/platform/src/store.js";

const projectId = "project-a";
const identity = {
  principalId: "alice",
  humanActantId: "alice-human",
  agentActantId: "morphz-agent",
};
function host(work: PlatformWorkService, kind: "input" | "task-run" = "input") {
  const inputId = kind === "input" ? "user-input" : undefined;
  const tools = new PlatformAgentTools({
    authority: {
      withInvocation: async (
        _route: HostInvocation,
        invoke: (...args: unknown[]) => Promise<unknown>,
      ) =>
        invoke(
          { credential: kind },
          { kind, projectId, inputId: inputId ?? null },
          identity,
        ),
    },
    work,
  } as unknown as PlatformAgentDomain);
  let seq = 0;
  return (action: string, params: Record<string, unknown>) =>
    tools.call(
      {
        context_id: "ctx",
        job_id: "job",
        tool_call_id: `call-${++seq}`,
      } as HostInvocation,
      {
        platform: true,
        platformSource: kind,
        projectId,
        inputId,
        access: {
          principalId: identity.principalId,
          actantId: identity.humanActantId,
        },
      },
      hostOperations.invoke(
        `work-tasks.${action}`,
        params,
      ) as AgentToolArguments,
    );
}

test("Host 拒绝冲突的负责人参数、后台取消指派及无效值", async () => {
  const work = {} as PlatformWorkService; // These must fail before any storage access.
  const call = host(work);
  const change = { taskId: "a", revision: 1, assignee: "unassigned" };
  await assert.rejects(
    call("create", {
      title: "x",
      assignee: "unassigned",
      assigneeCollaboratorId: "col",
    }),
    { code: "invalid" },
  );
  await assert.rejects(
    call("revise", { ...change, assigneeCollaboratorId: "col" }),
    { code: "invalid" },
  );
  await assert.rejects(
    call("list", { owner: "agent", assignee: "unassigned" }),
    { code: "invalid" },
  );
  const scheduled = host(work, "task-run");
  await assert.rejects(scheduled("revise", change), { code: "forbidden" });
  await assert.rejects(
    scheduled("create", { title: "x", assignee: "unassigned" }),
    { code: "forbidden" },
  );
  assert.throws(() =>
    hostOperations.invoke("work-tasks.revise", { ...change, assignee: "" }),
  );
});

test("Host 和事项服务：省略保持原行为，未指派可查、改派、撤回，旧版本不变", async () => {
  const store = await PlatformStore.sqlite(":memory:", {
    async resolveActor({ credential }) {
      const common = {
        tenantId: "tenant-a",
        principalId: identity.principalId,
      };
      if (credential === "human")
        return {
          ...common,
          actantId: identity.humanActantId,
          kind: "human",
          runtimeInputId: null,
        };
      if (credential === "input")
        return {
          ...common,
          actantId: identity.agentActantId,
          kind: "agent",
          runtimeInputId: "user-input",
          initiatingHumanActantId: identity.humanActantId,
          scopeProjectId: projectId,
        };
      return null;
    },
    async resolveActant({ actantId }) {
      if (actantId === identity.humanActantId)
        return { principalId: identity.principalId, kind: "human" };
      if (actantId === identity.agentActantId)
        return { principalId: "service", kind: "agent" };
      return null;
    },
    async resolveProjectAgent() {
      return { principalId: "service", actantId: identity.agentActantId };
    },
    async verifyApplicationObject() {
      return false;
    },
  });
  try {
    const user = { credential: "human" };
    await store.provisionTenant("tenant-a");
    await store.ensurePersonalSpaces(user);
    await store.createProject(user, {
      projectId,
      commandId: "create-project",
      title: "Test",
    });
    const work = new PlatformWorkService(store, "single-host");
    const call = host(work);
    const create = async (params: Record<string, unknown>) => {
      const result = (await call("create", { title: "设计", ...params })) as {
        task: { taskId: string; assigneeId: string | null; runRequested: number };
      };
      return result.task;
    };
    const mine = await create({});
    assert.equal(mine.assigneeId, identity.humanActantId);
    const task = await create({ assignee: "unassigned" });
    assert.equal(task.assigneeId, null);
    assert.equal(task.runRequested, 0);
    const { taskId } = task;
    const list = async (assignee: string) => {
      const result = (await call("list", { assignee, projectId })) as {
        items: { id: string }[];
      };
      return result.items.map((item) => item.id);
    };
    assert.deepEqual(await list("unassigned"), [taskId]);
    assert.deepEqual(await list("me"), [mine.taskId]);
    await call("revise", { taskId, revision: 1, title: "待定" });
    assert.equal((await work.taskHead(user, { taskId })).assigneeId, null);
    await call("revise", { taskId, revision: 2, assignee: "agent" });
    assert.deepEqual(await list("agent"), [taskId]);
    await call("revise", { taskId, revision: 3, assignee: "unassigned" });
    assert.deepEqual(await list("unassigned"), [taskId]);
    assert.equal(
      (await work.taskVersion(user, { taskId, revision: 3 })).assigneeId,
      identity.agentActantId,
    );
    assert.deepEqual(
      (await work.listTasks(user, { view: "actionable" })).map((t) => t.id),
      [mine.taskId],
    );
    assert.deepEqual(await work.listTasks(user, { view: "delegated" }), []);
    await assert.rejects(work.listTasks(user, { assigneeId: " " }));
    const notifications = async () =>
      (await store.notificationCandidates(user)).map((row) => row.task_id).sort();
    assert.deepEqual(await notifications(), [mine.taskId]);
    await call("revise", { taskId, revision: 4, assignee: "me" });
    assert.deepEqual(await notifications(), [mine.taskId, taskId].sort());
    await call("revise", { taskId, revision: 5, assignee: "unassigned" });
    assert.deepEqual(await notifications(), [mine.taskId]);
    assert.deepEqual(await list("me"), [mine.taskId]);
    await assert.rejects(create({ assignee: "unassigned", everySeconds: 120 }));
    assert.deepEqual(await list("unassigned"), [taskId]);
  } finally {
    await store.close();
  }
});

test("CLI 与 MCP 经 HTTP 筛选、创建和撤回，空串不被吞掉", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-no-assignee-"));
  const transport = new WorkspaceStore(join(dir, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(dir, transport);
  const app = new Application(transport, {
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
  });
  const server = createAppServer(transport, {
    port: 0,
    webRoot: "",
    application: app,
    bearerOnly: true,
  });
  try {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;
    const owner = app.session(localAccess);
    await owner.ensurePlatformSpaces();
    await owner.createPlatformProject({
      commandId: "create-project",
      projectId,
      title: "Test",
    });
    const { plaintext: token } = await owner.createApiToken({ name: "Test" });
    const client = new MorphzApiClient({ url, token });
    const cli = async (...args: string[]) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const code = await runCli(
        ["--url", url, "--token", token, "--json", "tasks", ...args],
        {
          stdout,
          stderr,
          env: {
            MORPHZ_CLI_CONFIG: join(dir, "cli.json"),
            MORPHZ_APP_DATA_DIR: dir,
          },
        },
      );
      if (code !== 0) throw new Error(String(stderr.read()));
      return JSON.parse(String(stdout.read()));
    };
    const handle = createMcpHandler(client);
    const mcp = async (name: string, args: Record<string, unknown>) => {
      const response = await handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
      const result = response?.result as {
        content: [{ text: string }];
        isError?: boolean;
      };
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const { taskId } = await cli(
      "create",
      "待定",
      "--project",
      projectId,
      "--unassigned",
    );
    const assigned = await client.createTask({
      title: "分配给自己",
      projectId,
    });
    assert.notEqual((await client.getTask(assigned)).assigneeId, null);
    const ids = (tasks: { id: string }[]) => tasks.map((task) => task.id);
    assert.deepEqual(ids(await mcp("morphz_tasks_list", { assigneeId: null })), [
      taskId,
    ]);
    await cli(
      "revise",
      taskId,
      "--assignee",
      localAccess.actantId,
      "--revision",
      "1",
    );
    assert.deepEqual(await cli("list", "--unassigned"), []);
    await mcp("morphz_task_revise", {
      taskId,
      expectedRevision: 2,
      assigneeId: null,
    });
    assert.deepEqual(ids(await cli("list", "--unassigned")), [taskId]);
    const extra = await mcp("morphz_task_create", {
      title: "确认范围",
      projectId,
      assigneeId: null,
    });
    assert.equal((await client.getTaskVersion(extra.taskId)).assigneeId, null);
    await cli("revise", assigned, "--unassigned");
    assert.equal((await client.getTask(assigned)).assigneeId, null);
    await assert.rejects(
      cli("create", "冲突", "--unassigned", "--assignee", localAccess.actantId),
      /不能和 --assignee/,
    );
    await assert.rejects(
      mcp("morphz_task_create", { title: "无效", assigneeId: "" }),
      /assigneeId/,
    );
  } finally {
    server.closeStreams();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    transport.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
