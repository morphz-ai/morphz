import test from "node:test";
import assert from "node:assert/strict";
import {
  AgentTools,
  workToolDefinition,
  registeredHostDefinition,
  hostOperations,
  type ToolScope,
  type AgentToolOptions,
} from "../packages/application/src/agent-tools.js";
import { agentDomainFixture } from "./agent-domain-fixture.js";
import { workInputRequest } from "../packages/application/src/session-io.js";
import type { RecordedInput } from "../packages/core/src/model.js";

function directory() {
  const invocation = Object.fromEntries(
    [
      "job",
      "tool_call",
      "session",
      "context",
      "principal",
      "agent",
      "thread",
      "target",
    ].map((k) => [k + "_id", "test-" + k]),
  );
  const scope: ToolScope = {
    projectId: "project",
    access: { principalId: "owner", actantId: "actor" },
    platform: true,
    platformSource: "input",
    inputId: "input",
  };
  const seen: unknown[] = [];
  const platformAgent = {
    supportsReader: true,
    supportsReaderOcr: true,
    supportsRunStatus: true,
    supportsProfile: true,
    call(_route: unknown, _scope: unknown, args: unknown) {
      seen.push(args);
      return args;
    },
  };
  const tools = new AgentTools({
    token: "fixture",
    resolveScope: () => scope,
    platformAgent:
      platformAgent as unknown as AgentToolOptions["platformAgent"],
  });
  const call = async (args: unknown) =>
    tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation,
      arguments: args,
    });
  const op = async (operations: unknown) =>
    (await call({ action: "operations", operations })) as {
      operation?: ReturnType<typeof hostOperations.describe>;
      operations: ReturnType<typeof hostOperations.list>;
      total: number;
      nextOffset?: number;
    };
  return { call, op, scope, seen, platformAgent };
}

test("all folded branches have a discoverable input contract, including defaulted fields", async () => {
  const { op, seen } = directory();
  const p = workToolDefinition.parameters as Record<string, any>;
  const view = registeredHostDefinition(workToolDefinition);
  assert.ok("model_projection" in view);
  assert.equal(Object.hasOwn(view.model_projection, "models"), false);
  assert.deepEqual(p.properties.operations.oneOf[0].required, ["action"]);
  for (const [domain, field, count] of [
    ["reader", "reader", 8],
    ["work-tasks", "workTask", 20],
  ] as const) {
    const catalog = await op({ action: "list", domain, limit: 50 });
    const branches = p.properties[field].oneOf;
    assert.equal(branches.length, count);
    for (const branch of branches) {
      const operationId = domain + "." + branch.properties.action.const;
      assert.ok(
        catalog.operations.some((item) => item.id === operationId),
        operationId,
      );
      const { operation } = await op({ action: "describe", operationId });
      assert.equal(operation?.id, operationId);
      const params = operation!.parameters as Record<string, any>;
      assert.deepEqual(
        params.required ?? [],
        branch.required.filter((k: string) => k !== "action"),
      );
      assert.deepEqual(
        Object.keys(params.properties).sort(),
        Object.keys(branch.properties)
          .filter((k) => k !== "action")
          .sort(),
      );
    }
  }
  assert.equal(seen.length, 0);
});
test("unique lookup shares describe, pagination cannot fake uniqueness, revoked access closes both routes", async () => {
  const { op, scope, seen, platformAgent, call } = directory();
  const byName = await op({ action: "list", domain: "reader", query: "图书" });
  assert.equal(byName.total, 1);
  assert.deepEqual(
    byName.operation,
    (await op({ action: "describe", operationId: "reader.catalog" })).operation,
  );
  const first = await op({ action: "list", domain: "reader", limit: 1 });
  assert.ok(first.total > 1);
  assert.equal(first.nextOffset, 1);
  const rest = await op({
    action: "list",
    domain: "reader",
    offset: first.nextOffset,
  });
  assert.equal(rest.nextOffset, undefined);
  assert.deepEqual(
    [...first.operations, ...rest.operations],
    (await op({ action: "list", domain: "reader" })).operations,
  );
  const exact = await op({ action: "list", query: "work-tasks.reorder" });
  assert.equal(exact.operations[0]?.id, "work-tasks.reorder");
  assert.ok(exact.total > 1);
  assert.equal(exact.operation, undefined);
  assert.equal(first.operation, undefined);
  scope.delegatedReaderContextId = "parent";
  const delegated = await op({ action: "list" });
  assert.deepEqual(
    delegated.operations.map((x) => x.id),
    ["reader.catalog"],
  );
  await assert.rejects(op({ action: "describe", operationId: "reader.marks" }));
  platformAgent.supportsReader = false;
  await assert.rejects(
    op({ action: "invoke", operationId: "reader.catalog", parameters: {} }),
  );
  await assert.rejects(
    call({ action: "reader", reader: { action: "catalog" } }),
  );
  scope.delegatedReaderContextId = undefined;
  scope.platformSource = "task-run";
  for (const id of [
    "profile.read",
    "applications.list",
    "projects.create",
    "work-tasks.review",
    "work-tasks.complete",
    "work-tasks.cancel",
    "work-tasks.restore",
  ]) {
    assert.equal((await op({ action: "list", query: id })).total, 0);
    await assert.rejects(op({ action: "describe", operationId: id }));
    await assert.rejects(
      op({ action: "invoke", operationId: id, parameters: {} }),
    );
  }
  await assert.rejects(
    call({
      action: "work-task",
      workTask: { action: "cancel", taskId: "x", revision: 1 },
    }),
  );
  assert.ok(
    (await op({ action: "describe", operationId: "work-tasks.deliver" }))
      .operation,
  );
  assert.deepEqual(seen, []);
});
test("minimal read signatures cover the two domains without exposing write defaults", () => {
  for (const domain of ["reader", "work-tasks"]) {
    for (const op of hostOperations
      .list(domain)
      .filter((op) => op.effect === "read")) {
      const required = hostOperations.describe(op.id).parameters.required ?? [];
      assert.ok(
        workToolDefinition.description.includes(
          op.id + " {" + required.join(",") + "}",
        ),
        op.id,
      );
    }
  }
  assert.ok(Buffer.byteLength(workToolDefinition.description) <= 16_000);
});
test("known list signatures need no lookup and preserve defaults", async () => {
  const { op, call, seen } = directory();
  for (const [domain, field, root, action] of [
    ["reader", "reader", "reader", "catalog"],
    ["work-tasks", "workTask", "work-task", "list"],
  ]) {
    const a = await op({
      action: "invoke",
      operationId: domain + "." + action,
      parameters: {},
    });
    assert.deepEqual(a, await call({ action: root!, [field!]: { action } }));
  }
  assert.equal(seen.length, 4);
});
test("real Platform comment through discovery has a single receipt across recovery", async () => {
  const f = await agentDomainFixture();
  try {
    const { task } = await f.call<{ task: { taskId: string } }>({
      action: "work-task",
      workTask: { action: "create", title: "receipt" },
    });
    const envelope = f.envelope({
      action: "operations",
      operations: {
        action: "invoke",
        operationId: "work-tasks.comment",
        parameters: { taskId: task.taskId, body: "one" },
      },
    });
    const result = await f.tools.call(envelope);
    await f.reopen();
    assert.deepEqual(await f.tools.call(envelope), result);
    const { items } = await f.call<{ items: unknown[] }>({
      action: "work-task",
      workTask: { action: "responses", taskId: task.taskId },
    });
    assert.equal(items.length, 1);
  } finally {
    await f.close();
  }
});
test("composer leaves ordinary input unbound, including annotation choices", () => {
  const input = {
    id: "input",
    author: { actantId: "me" },
    projectId: "p",
    body: "initial_posture=work",
  } as RecordedInput;
  const activation = (
    data: RecordedInput,
    options?: Parameters<typeof workInputRequest>[4],
  ) =>
    JSON.parse(
      JSON.stringify(
        workInputRequest(data, undefined, undefined, "on", options),
      ),
    ).activation;
  assert.equal(activation(input).initial_posture, undefined);
  assert.equal(
    activation(input, { initialPosture: "chat" }).initial_posture,
    "chat",
  );
  assert.equal(
    activation({ ...input, intent: "task" }).initial_posture,
    "work",
  );
  assert.equal(
    activation({ ...input, intent: "task" }, { supportsInitialPosture: false })
      .initial_posture,
    undefined,
  );
  const continuation = {
    mode: "supplement",
    inputId: "i",
    threadId: "t",
    generation: 1,
  } as RecordedInput["continuation"];
  assert.equal(
    activation({ ...input, continuation, intent: "task" }).initial_posture,
    undefined,
  );
});
