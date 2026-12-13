import { readPage, resource } from "./native-read-fixture.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { workToolDefinitions } from "../packages/application/src/agent-tools.js";
import { agentDomainFixture } from "./agent-domain-fixture.js";
import { reviseInteractive } from "../packages/application/src/document-service.js";
import { emptyInteractive } from "../packages/core/src/interactive.js";

test("唯一当前 Host 保持交付边界；报告默认文档，表格统计不冒充分析或文件", () => {
  assert.deepEqual(
    workToolDefinitions.map(({ name }) => name),
    ["host_morphz"],
  );
  for (const { description } of workToolDefinitions) {
    assert.match(
      description,
      /Written reports, analysis, explanations and one-off comparisons default to create-document\/revise-document with Markdown/,
    );
    assert.match(description, /only for records that need ongoing maintenance/);
    assert.match(
      description,
      /report = numeric statistics.*NOT a written or analytical report/,
    );
    assert.match(
      description,
      /first verify that the available tools can actually produce it/,
    );
    assert.match(
      description,
      /Do not create separate artifacts for these views/,
    );
  }
});

test("native Objects read pins a real artifact revision and resolves current Platform authority for every page", async () => {
  const fixture = await agentDomainFixture();
  try {
    const created = await fixture.call<{ contentId: string }>({
      action: "create-document",
      title: "Native Read fixture",
      markdown: "🦀真有两页",
    });
    type Fragment = {
      ref: { source: string; id: string; revision: string };
      view: string;
      value: { text: string; end: number };
      next_cursor: string | null;
    };
    const read = {
      protocol: 1,
      ref: { source: "host:morphz-objects", id: created.contentId },
      view: "text",
      select: { limit: 1 },
      cursor: null,
    };
    const first = await fixture.call<Fragment>({ action: "native-read", read });
    assert.equal(first.ref.revision, "1");
    assert.equal(first.value.text, "🦀");
    assert.equal(first.value.end, 2);
    const next = { ...read, ref: first.ref, cursor: first.next_cursor };
    const continued = await fixture.call<Fragment>({
      action: "native-read",
      read: next,
    });
    assert.equal(continued.value.text, "真");
    assert.deepEqual(continued.ref, first.ref);
    await assert.rejects(
      fixture.call({
        action: "native-read",
        read: { ...read, ref: { ...read.ref, revision: "500" } },
      }),
      /版本|原件/u,
    );
    await assert.rejects(
      fixture.call(
        { action: "native-read", read: next },
        { ...fixture.route, principal_id: "a-different-principal" },
      ),
    );
    fixture.forgetInput(fixture.route);
    await assert.rejects(fixture.call({ action: "native-read", read: next }));
  } finally {
    await fixture.close();
  }
});

test("真实 Agent 与 Human 共用 Objects 文档和表格；视图、人改版本、重开与幂等保护", async () => {
  const fixture = await agentDomainFixture();
  try {
    const markdown =
      "# 报价分析\n\n| 供应商 | 报价 |\n| --- | --- |\n| 甲 | 120 |\n| 乙 | 150 |\n\n甲比乙低 30；这只是报价比较。";
    const report = await fixture.call<{ contentId: string }>({
      action: "create-document",
      title: "报价分析报告",
      markdown,
    });
    const reportRead = await readPage<{ objectId: string }>(
      fixture,
      resource(report.contentId, "text", {}),
    );
    const reportOriginal = await fixture.withHuman((actor) =>
      fixture.domains.content.objects.readObject({
        credential: actor.credential,
        objectId: reportRead.objectId,
      }),
    );
    assert.deepEqual(reportOriginal.content, { kind: "document", markdown });
    const table = {
      ...structuredClone(emptyInteractive),
      layout: "report" as const,
      rows: [{ id: "r1", cells: { name: "甲", value: 120 } }],
    };
    const created = await fixture.call<{ contentId: string }>({
      action: "create-interactive",
      title: "持续维护的报价",
      interactive: table,
    });
    const read = async () => {
      const { objectId, revision, title, layout, description, columns, rows } =
        await readPage<typeof table & { objectId: string; title: string }>(
          fixture,
          resource(created.contentId, "rows"),
        );
      return {
        objectId,
        revision,
        title,
        interactive: {
          kind: "interactive",
          layout,
          description,
          columns,
          rows,
        },
      };
    };
    const original = await read();
    const humanTable = {
      ...table,
      rows: [{ id: "r1", cells: { name: "甲", value: 110 } }],
    };
    await fixture.withHuman((actor) =>
      reviseInteractive({
        ...fixture.domains.content,
        actor,
        instanceId: fixture.domains.content.instanceIds.objects,
        commandId: randomUUID(),
        objectId: original.objectId,
        expectedRevision: 1,
        title: original.title,
        content: humanTable,
      }),
    );
    await assert.rejects(
      fixture.call({
        action: "revise-interactive",
        artifactId: created.contentId,
        revision: 1,
        title: original.title,
        interactive: table,
      }),
      /版本|修订/,
    );
    const current = await read();
    assert.equal(current.revision, 2);
    assert.deepEqual(current.interactive, humanTable);
    const updated = { ...humanTable, layout: "form" as const };
    const update = fixture.envelope({
      action: "revise-interactive",
      artifactId: created.contentId,
      revision: 2,
      title: original.title,
      interactive: updated,
    });
    const receipt = await fixture.tools.call(update);
    assert.deepEqual(await fixture.tools.call(update), receipt);
    await fixture.reopen();
    assert.deepEqual(await fixture.tools.call(update), receipt);
    const result = await read();
    assert.equal(result.revision, 3);
    assert.deepEqual(result.interactive, updated);
    const first = await fixture.withHuman((actor) =>
      fixture.domains.content.objects.readObject({
        credential: actor.credential,
        objectId: original.objectId,
        revision: 1,
      }),
    );
    assert.deepEqual(first.content, table);
    const history = await fixture.withHuman((actor) =>
      fixture.domains.content.objects.listObjectVersions({
        credential: actor.credential,
        objectId: original.objectId,
      }),
    );
    assert.equal(history.versions.length, 3);
    assert.equal(
      (await fixture.call<{ items: unknown[] }>({ action: "list" })).items
        .length,
      2,
    );
    fixture.assertNoLegacyData();
  } finally {
    await fixture.close();
  }
});
