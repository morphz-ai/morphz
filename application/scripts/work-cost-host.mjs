/** Private, disposable Desktop IPC endpoint for model regressions. No business
 * workspace, live Runtime, browser, service credentials or user input. */
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  rmdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readPage, resource } from "../tests/native-read-fixture.ts";
import { agentDomainFixture } from "../tests/agent-domain-fixture.ts";
import { codeApplication } from "../packages/core/src/applications.ts";
import { workInputRequest } from "../packages/application/src/session-io.ts";
import {
  prepareLocalHostTools,
  listenLocalHostTools,
} from "../packages/application/src/host-tools-ipc.ts";

const [view, physicalModel] = process.argv.slice(2);
if (!["full", "discovery", "registered"].includes(view) || !physicalModel)
  throw Error("unknown tool view or missing model");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const home = mkdtempSync(join(tmpdir(), "morphz-eval-host-"));
const namespace = randomUUID();
const context = "mw-context-" + namespace;
const host = prepareLocalHostTools(home, namespace);
const manifest = JSON.parse(readFileSync(host.path, "utf8"));
// The candidate and registered cases both exercise the shipping recipe.
// Only the full control needs a modified, disposable manifest.
if (view === "full") {
  const tool = manifest.tools.find((t) => t.definition.name === "host_morphz");
  delete tool.definition.model_projection;
  writeFileSync(host.path, JSON.stringify(manifest));
}
const fixture = await agentDomainFixture();
const invoke = (operationId, parameters) =>
  fixture.call({
    action: "operations",
    operations: { action: "invoke", operationId, parameters },
  });
let ipc;
const observed = [];
let current;
const tables = new Set();
try {
  const { task } = await invoke("work-tasks.create", {
    title: "澄海交付复核",
    description: "交付批号 SKY-487，交付前需复查。",
    assignee: "me",
  });
  await invoke("work-tasks.create", {
    title: "晨会跟进",
    description: "批号 SKY-998",
    assignee: "me",
  });
  await fixture.withHuman((actor) =>
    fixture.domains.reader.service.import(actor, {
      commandId: randomUUID(),
      projectId: fixture.projectId,
      name: "航道复核记录.md",
      bytes: Buffer.from("# 航道复核记录\n\n验收暗号 FIR-302，仅在原文出现。"),
    }),
  );
  // Only the isolated workspace's acceptance binding is simulated. Preserve
  // the real Job/Call identity, Zod conversion, domain writes and retry keys.
  const tools = fixture.createTools(host.token);
  ipc = await listenLocalHostTools(host.endpoint, {
    authenticate: (value) => tools.authenticate(value),
    async call(envelope) {
      const { invocation, arguments: args } = envelope;
      if (!current || invocation.context_id !== context)
        throw Error("unbound test invocation");
      const result = await tools.call({
        ...envelope,
        invocation: {
          ...current,
          job_id: invocation.job_id,
          tool_call_id: invocation.tool_call_id,
        },
      });
      const op =
        args.action === "operations"
          ? args.operations.action === "invoke"
            ? args.operations.operationId
            : "lookup." + args.operations.action
          : args.action === "work-task"
            ? "work-tasks." + args.workTask.action
            : args.action === "reader"
              ? "reader." + args.reader.action
              : args.action;
      if (["create-interactive", "table.create"].includes(op) && result?.contentId)
        tables.add(result.contentId);
      observed.push({ op, ok: result?.ok !== false });
      return result;
    },
  });
  send({ manifest: host.path, context });
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.verify) {
      const { items } = await invoke("work-tasks.responses", {
        taskId: task.taskId,
      });
      // Independently verify the persisted rows, not just the model's claim.
      let table;
      if (tables.size === 1) {
        const page = await readPage(fixture, resource([...tables][0], "rows"));
        table = { rows: page.rows, revision: page.revision };
      }
      send({
        table,
        observed: observed.splice(0),
        writes: items.filter((row) => row.body === "复查 SKY-487").length,
        total: items.length,
      });
      continue;
    }
    current = fixture.input(fixture.projectId, request.text, "", undefined, {
      inputId: request.id,
    });
    send(
      workInputRequest(
        {
          id: request.id,
          projectId: fixture.projectId,
          author: { actantId: "local-human" },
          body: request.text,
          ...(request.code
            ? {
                application: {
                  id: codeApplication.id,
                  version: codeApplication.version,
                  instanceId: "fixture-code",
                  harness: codeApplication.harness,
                },
              }
            : {}),
        },
        undefined,
        undefined,
        request.annotations ?? "on",
        { initialPosture: request.posture },
      ),
    );
  }
} finally {
  await ipc?.close();
  await fixture.close();
  rmSync(home, { recursive: true, force: true });
  try {
    rmdirSync(dirname(host.endpoint));
  } catch {
    /* only if empty */
  }
}
