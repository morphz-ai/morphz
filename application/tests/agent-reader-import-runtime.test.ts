import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { zip, epubFiles } from "./fixtures/reader-publication.js";
import { profileActualTransportFixture } from "./profile-actual-transport-fixture.js";

test(
  "actual Runtime: a personal Desktop input discovers and reads an authorized project publication",
  {
    skip: process.env.MORPHZ_READER_IMPORT_RUNTIME_E2E !== "1",
    timeout: 120_000,
  },
  async () => {
    let step = 0;
    let bookId = "";
    const f = await profileActualTransportFixture({
      responseAnnotations: "off",
      deterministicTool() {
        if (++step === 1)
          return {
            name: "host_morphz",
            arguments: {
              action: "operations",
              operations: {
                action: "invoke",
                operationId: "reader.catalog",
                parameters: { limit: 1 },
              },
            },
          };
        if (step === 2)
          return {
            name: "read",
            arguments: {
              ref: { source: "host:morphz-objects", id: bookId, revision: "1" },
              select: { entry: "section-18", limit: 200 },
            },
          };
        return { text: "TEST completed." };
      },
    });
    try {
      const { client, options } = await f.embeddedClient();
      const { deskId } = (await client.call("spaces.ensure", {}, options)) as { deskId: string };
      const projectId = "reader_" + randomUUID().replaceAll("-", "");
      await client.call("projects.create", {
        commandId: randomUUID(), projectId, title: "TEST Reader project",
      }, options);
      const book = (await client.call("reader.import", {
        commandId: randomUUID(), projectId, relativePath: "test.md",
        data: Buffer.from(Array.from({ length: 18 }, (_, i) =>
          "# Section " + (i + 1) + "\n\nTEST_READ_MARKER_" + (i + 1),
        ).join("\n\n")),
      }, options)) as { entityId: string };
      bookId = book.entityId;
      await client.call("platform.message", {
        commandId: randomUUID(),
        operation: {
          type: "record-input", projectId: deskId, artifactId: null,
          artifactRevision: null, selection: "", body: "TEST: 读第 18 节。",
          targetActantId: "morphz-agent",
        },
      }, options);
      for (let i = 0; i < 300 && step < 3; i++)
        await new Promise((done) => setTimeout(done, 100));
      const outputs = f.sql<{ payload: string }>(
        "SELECT payload FROM events WHERE topic='chat/tool_output' ORDER BY rowid LIMIT 3",
      ).map(row => JSON.parse(JSON.parse(row.payload).text));
      assert.equal(outputs.length, 2, JSON.stringify(outputs));
      assert.equal(outputs[0].books?.[0]?.artifactId, bookId, JSON.stringify(outputs));
      assert.match(outputs[1].content?.text ?? "", /TEST_READ_MARKER_18/, JSON.stringify(outputs));
    } finally {
      await f.close();
    }
  },
);

test(
  "actual Runtime: a blank Sub Agent can read project books through Reader",
  {
    skip: process.env.MORPHZ_READER_IMPORT_RUNTIME_E2E !== "1",
    timeout: 120_000,
  },
  async () => {
    const parentMarker = "TEST_PARENT_PRIVATE_READER_INPUT";
    const childMarker = "TEST_DELEGATED_READER";
    let requested = false;
    let childStep = 0;
    let probes: Array<unknown> = [];
    const f = await profileActualTransportFixture({
      responseAnnotations: "off",
      deterministicTool: (request) => {
        const wire = JSON.stringify(request.messages);
        if (!requested && wire.includes(parentMarker)) {
          requested = true;
          return {
            name: "delegate",
            arguments: {
              task: childMarker,
              context_scope: "blank",
              mode: "attached",
            },
          };
        }
        if (wire.includes(childMarker) && !wire.includes(parentMarker)) {
          const args = probes[childStep++];
          if (args)
            return {
              name:
                typeof args === "object" && "ref" in args
                  ? "read"
                  : "host_morphz",
              arguments: args,
            };
        }
        return { text: "TEST completed." };
      },
    });
    try {
      async function project(title: string) {
        const projectId = "reader_" + randomUUID().replaceAll("-", "");
        await f.client.call(
          "projects.create",
          {
            commandId: randomUUID(),
            projectId,
            title,
          },
          f.options,
        );
        return projectId;
      }
      const projectId = await project("TEST Reader scope");
      const foreignProjectId = await project("TEST unrelated scope");
      async function importBook(id: string, name: string) {
        return (await f.client.call(
          "reader.import",
          {
            commandId: randomUUID(),
            projectId: id,
            relativePath: name + ".epub",
            data: zip(epubFiles),
          },
          f.options,
        )) as { entityId: string; revision: number };
      }
      const book = await importBook(projectId, "内部读物");
      const foreign = await importBook(foreignProjectId, "其他项目读物");
      const target = { artifactId: book.entityId, revision: book.revision };
      const contents = (await f.client.call(
        "reader.contents",
        target,
        f.options,
      )) as
        | {
            sections: Array<{ id: string }>;
          }
        | Array<{ id: string }>;
      const sections = Array.isArray(contents) ? contents : contents.sections;
      assert.equal(sections.length, 2);
      const tool = (operationId: string, parameters: unknown) => ({
        action: "operations",
        operations: { action: "invoke", operationId, parameters },
      });
      probes = [
        { action: "operations", operations: { action: "list" } },
        tool("reader.catalog", { limit: 1 }),
        {
          ref: {
            source: "host:morphz-objects",
            id: book.entityId,
            revision: String(book.revision),
          },
          view: "entries",
          select: { limit: 1 },
        },
        {
          ref: {
            source: "host:morphz-objects",
            id: book.entityId,
            revision: String(book.revision),
          },
          view: "text",
          select: { entry: sections[0]!.id },
        },
        {
          ref: {
            source: "host:morphz-objects",
            id: foreign.entityId,
            revision: String(foreign.revision),
          },
          view: "entries",
        },
        tool("reader.marks", target),
        { action: "read-input" },
      ];
      await f.client.call(
        "platform.message",
        {
          commandId: randomUUID(),
          operation: {
            type: "record-input",
            projectId,
            artifactId: null,
            artifactRevision: null,
            selection: "",
            body: parentMarker,
            targetActantId: "morphz-agent",
          },
        },
        f.options,
      );
      let delegation: { child_session_id: string; status: string } | undefined;
      for (let i = 0; i < 300; i++) {
        delegation = f.sql<{ child_session_id: string; status: string }>(
          "SELECT child_session_id,status FROM delegations ORDER BY created_at DESC LIMIT 1",
        )[0];
        if (
          delegation &&
          ["completed", "failed", "cancelled"].includes(delegation.status)
        )
          break;
        await new Promise((done) => setTimeout(done, 100));
      }
      const jobs = delegation
        ? f.sql<{ status: string; thread_id: string }>(
            "SELECT status,thread_id FROM execution_jobs WHERE session_id=? ORDER BY rowid LIMIT 8",
            delegation.child_session_id,
          )
        : [];
      const outputs = delegation
        ? f
            .sql<{ payload: string }>(
              "SELECT payload FROM events WHERE session_id=? AND topic='chat/tool_output' ORDER BY rowid LIMIT 8",
              delegation.child_session_id,
            )
            .map((row) => JSON.parse(row.payload).text as string)
        : [];
      assert.equal(
        delegation?.status,
        "completed",
        JSON.stringify({ jobs, outputs, childStep }),
      );
      assert.deepEqual(
        jobs.map((job) => job.status),
        [
          "succeeded",
          "succeeded",
          "succeeded",
          "succeeded",
          "failed",
          "failed",
          "failed",
        ],
        JSON.stringify(outputs),
      );
      assert.deepEqual(
        JSON.parse(outputs[0]!)
          .operations.map((op: { id: string }) => op.id)
          .sort(),
        ["reader.catalog"],
      );
      assert.deepEqual(
        JSON.parse(outputs[1]!).books.map(
          (item: { artifactId: string }) => item.artifactId,
        ),
        [book.entityId],
      );
      const contentsPage = JSON.parse(outputs[2]!);
      assert.equal(contentsPage.content.entries.length, 1);
      assert.equal(contentsPage.complete, false);
      assert.equal(typeof contentsPage.next.cursor, "string");
      assert.match(JSON.parse(outputs[3]!).content.text, /先王慎德/);
      assert.ok(!JSON.stringify(outputs).includes(parentMarker));
      assert.ok(!JSON.stringify(outputs).includes("其他项目读物"));
      const ended = (await f.runtime
        .inputEvidenceReader()
        .readThreadInputSource(
          delegation!.child_session_id,
          jobs[0]!.thread_id,
          undefined,
          "reader",
        )) as { source: { kind: string } | null };
      assert.notEqual(ended.source?.kind, "delegated-input");
    } finally {
      await f.close();
    }
  },
);

for (const [sourceKind, annotations] of [
  ["attachment", "on"],
  ["workspace", "on"],
  ["workspace", "off"],
] as const)
  test(
    sourceKind === "attachment"
      ? "actual Runtime: accepted attachment imports through Agent and retains stable tools"
      : `actual Runtime: ${sourceKind} imports with annotations ${annotations} through Agent and retains stable tools`,
    {
      skip: process.env.MORPHZ_READER_IMPORT_RUNTIME_E2E !== "1",
      timeout: 120_000,
    },
    async () => {
      let assetId = "",
        step = 0;
      const f = await profileActualTransportFixture({
        responseAnnotations: annotations,
        ...(sourceKind === "workspace"
          ? { workspaceFiles: { "TEST-默认工作目录.epub": zip(epubFiles) } }
          : {}),
        deterministicTool: () => {
          step++;
          if (step === 1)
            return { name: "host_morphz", arguments: { action: "read-input" } };
          if (step > 2) return undefined;
          return {
            name: "host_morphz",
            arguments: {
              action: "operations",
              operations: {
                action: "invoke",
                operationId: "reader.import",
                parameters: {
                  source:
                    sourceKind === "attachment"
                      ? { kind: "attachment", assetId }
                      : { kind: "workspace", path: "TEST-默认工作目录.epub" },
                },
              },
            },
          };
        },
      });
      try {
        const projectId = "reader_" + randomUUID().replaceAll("-", "");
        await f.client.call(
          "projects.create",
          { commandId: randomUUID(), projectId, title: "TEST Agent 导入链路" },
          f.options,
        );
        const attachment = (await f.client.call(
          "attachment.add",
          {
            name: "TEST-agent-import.md",
            data: Buffer.from(
              "# TEST Agent 导入验收\n这是由实际 Runtime 附件读取后导入的合成书籍。\n\n# 第二章\n精确定位。",
            ),
          },
          f.options,
        )) as { assetId: string; mime: string };
        assetId = attachment.assetId;
        await f.client.call(
          "platform.message",
          {
            commandId: randomUUID(),
            operation: {
              type: "record-input",
              projectId,
              artifactId: null,
              artifactRevision: null,
              selection: "",
              body: "TEST_READER_IMPORT_ACTUAL：导入本次附件。",
              targetActantId: "morphz-agent",
              ...(sourceKind === "attachment"
                ? {
                    attachments: [
                      { ...attachment, name: "TEST-agent-import.md" },
                    ],
                  }
                : {}),
            },
          },
          f.options,
        );
        let thread: { id: string; status: string } | undefined;
        for (let i = 0; i < 500; i++) {
          thread = f.sql<{ id: string; status: string }>(
            "SELECT id,status FROM threads ORDER BY rowid DESC LIMIT 1",
          )[0];
          if (
            thread &&
            ["completed", "failed", "cancelled"].includes(thread.status)
          )
            break;
          await new Promise((done) => setTimeout(done, 100));
        }
        assert.ok(thread, "Expected the actual admitted Thread");
        const outputs = f
          .sql<{ payload: string }>(
            "SELECT payload FROM events WHERE topic='chat/tool_output' AND thread_id=?",
            thread.id,
          )
          .map((row) => JSON.parse(row.payload));
        assert.equal(thread?.status, "completed", JSON.stringify(outputs));
        const jobs = f.sql<{ status: string }>(
          "SELECT status FROM execution_jobs WHERE thread_id=?",
          thread!.id,
        );
        assert.equal(jobs.length, 2);
        assert.ok(
          jobs.every((job) => job.status === "succeeded"),
          JSON.stringify({
            outputs,
            workspaceReadFailures: f.workspaceReadFailures,
          }),
        );
        const results = outputs.map((output) => JSON.parse(output.text));
        assert.ok(
          results.every((result) => result.ok !== false),
          JSON.stringify(results),
        );
        const imported = results.find(
          (result) => result.entityId && result.bookId,
        );
        assert.ok(imported, JSON.stringify(results));
        if (sourceKind === "attachment")
          assert.ok(
            JSON.stringify(results[0]).includes(assetId),
            "read-input exposes the accepted Client attachment reference",
          );
        else {
          assert.ok(
            !JSON.stringify(results[0]).includes("grantId"),
            "No extra directory authorization",
          );
          assert.ok(
            !JSON.stringify(results).includes("data_base64"),
            "File bytes never enter model observations",
          );
          const job = f.sql<{ id: string; tool_call_id: string }>(
            "SELECT id,tool_call_id FROM execution_jobs WHERE thread_id=? ORDER BY rowid DESC LIMIT 1",
            thread.id,
          )[0]!;
          assert.equal(
            (
              await f.workspaceFile(job.id, {
                tool_call_id: job.tool_call_id,
                path: "TEST-默认工作目录.epub",
              })
            ).status,
            403,
            "A finished Job cannot read more bytes",
          );
          assert.equal(
            (
              await f.workspaceFile("missing", {
                tool_call_id: job.tool_call_id,
                path: "TEST-默认工作目录.epub",
              })
            ).status,
            404,
          );
        }
        const catalog = (await f.client.call(
          "content.list",
          {
            projectId,
            appIds: ["morphz.reader"],
            kinds: ["publication"],
            availability: "available",
            limit: 20,
          },
          f.options,
        )) as unknown;
        // Read the real Client directory via the canonical navigation projection.
        assert.ok(
          JSON.stringify(catalog).includes(imported.entityId),
          JSON.stringify({ catalog, outputs }),
        );
        assert.equal(f.requests.length, 3);
        if (sourceKind === "workspace") {
          // Plain text can start in Chat. The controlled provider makes
          // an admitted direct call and upgrades without an extra turn.
          const names = (index: number) =>
            (
              f.requests[index]!.tools as {
                function?: { name: string };
                name?: string;
              }[]
            ).map((tool) => tool.function?.name ?? tool.name);
          assert.ok(names(0).includes("morph"));
          assert.ok(!names(0).includes("host_morphz"));
          assert.ok(names(1).includes("host_morphz"));
        } else {
          assert.deepEqual(f.requests[0]!.tools, f.requests[1]!.tools);
        }
        assert.deepEqual(f.requests[1]!.tools, f.requests[2]!.tools);
        for (const request of f.requests) {
          const textFormat = (request.text as { format?: unknown } | undefined)
            ?.format;
          assert.deepEqual(
            textFormat ?? request.response_format,
            undefined,
            "Annotations must not force JSON output, including work continuations",
          );
          assert.notEqual(
            request.tool_choice,
            "none",
            "Native work stays available in both annotation modes",
          );
        }
        assert.equal(f.realCalls, 0);
        assert.equal(
          f.sql<{ n: number }>(
            "SELECT count(*) AS n FROM events WHERE topic='runtime/response_protocol_error'",
          )[0]!.n,
          0,
        );
      } finally {
        await f.close();
      }
    },
  );
