import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Pool } from "pg";
import { Application } from "../packages/application/src/application.js";
import {
  openApplicationDomainsHost,
  type PostgresApplicationDomains,
} from "../packages/application/src/application-domains-host.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";
import type { PlatformActor } from "../packages/platform/src/store.js";
import { agentDomainFixture } from "./agent-domain-fixture.js";
import { readPage, resource } from "./native-read-fixture.js";
import type { SqlQuery } from "../packages/storage/src/sql.js";

const postgresUrl = process.env.MORPHZ_TEST_POSTGRES_URL;

async function fixture(backend: "sqlite" | "postgres") {
  const directory = mkdtempSync(join(tmpdir(), "morphz-content-boundary-"));
  const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
  const schemas = {
    platform: `p_${suffix}`,
    objects: `o_${suffix}`,
    scriptStudio: `s_${suffix}`,
    reader: `r_${suffix}`,
    browser: `b_${suffix}`,
  };
  const admin =
    backend === "postgres"
      ? new Pool({ connectionString: postgresUrl })
      : undefined;
  const transport = new WorkspaceStore(join(directory, "transport.sqlite"), {
    mode: "transport",
  });
  const applications: PostgresApplicationDomains = {
    connectionStrings: {
      objects: postgresUrl!,
      scriptStudio: postgresUrl!,
      reader: postgresUrl!,
      browser: postgresUrl!,
    },
    deploymentId: `boundary_${suffix}`,
    schemas: {
      objects: schemas.objects,
      scriptStudio: schemas.scriptStudio,
      reader: schemas.reader,
      browser: schemas.browser,
    },
  };
  if (admin)
    for (const schema of Object.values(schemas))
      await admin.query(`CREATE SCHEMA "${schema}"`);
  const domains = await openApplicationDomainsHost(
    directory,
    transport,
    undefined,
    admin
      ? {
          platform: {
            kind: "postgres",
            connectionString: postgresUrl!,
            schema: schemas.platform,
          },
          applications,
        }
      : {},
  ).catch(async (error: unknown) => {
    transport.close();
    if (admin) {
      for (const schema of Object.values(schemas))
        await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    }
    rmSync(directory, { recursive: true, force: true });
    throw error;
  });
  const session = new Application(transport, {
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
    bookmarkDomain: domains.browser,
  }).session(localAccess);
  const projectId = "source-project",
    targetProjectId = "target-project";
  for (const id of [projectId, targetProjectId])
    await session.createPlatformProject({
      commandId: randomUUID(),
      projectId: id,
      title: id,
    });
  const human = <T>(work: (actor: PlatformActor) => Promise<T>) =>
    domains.work.authority.withSession(localAccess, () => {}, work);
  const spaces = await human((actor) =>
    domains.work.service.ensurePersonalSpaces(actor),
  );
  const doc = (project = projectId) =>
    session.createPlatformDocument({
      commandId: randomUUID(),
      objectId: randomUUID(),
      projectId: project,
      title: "真实原件",
      markdown: "不可重复保存的正文",
    });
  const query = async (
    kind: keyof typeof schemas,
    sql: string,
    values: (string | number)[] = [],
  ) => {
    if (admin)
      return (
        await admin.query(
          sql.replaceAll("$schema", `"${schemas[kind]}"`),
          values,
        )
      ).rows;
    const filename = kind === "scriptStudio" ? "script-studio" : kind;
    const db = new DatabaseSync(join(directory, `${filename}.sqlite`), {
      readOnly: true,
    });
    try {
      return db
        .prepare(sql.replaceAll("$schema.", "").replace(/\$\d+/g, "?"))
        .all(...values);
    } finally {
      db.close();
    }
  };
  return {
    directory,
    schemas,
    admin,
    transport,
    domains,
    session,
    projectId,
    targetProjectId,
    spaces,
    human,
    doc,
    query,
    async close() {
      await domains.close();
      transport.close();
      if (admin) {
        for (const schema of Object.values(schemas))
          await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
        await admin.end();
      }
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

for (const backend of ["sqlite", "postgres"] as const) {
  test(
    `${backend}: Human 正式新建文档/剧本/读物拒绝沟通与事项空间，无孤儿 App 原件；通用应用权限仍有效`,
    { skip: backend === "postgres" && !postgresUrl },
    async () => {
      const f = await fixture(backend);
      try {
        const before = await Promise.all([
          f.query("objects", "SELECT count(*) AS n FROM $schema.objects"),
          f.query(
            "scriptStudio",
            "SELECT count(*) AS n FROM $schema.script_productions",
          ),
          f.query("reader", "SELECT count(*) AS n FROM $schema.books"),
        ]);
        for (const projectId of [f.spaces.dialogueId, f.spaces.inboxId]) {
          await assert.rejects(f.doc(projectId), /内容只能/);
          await assert.rejects(
            f.session.createPlatformScript({
              commandId: randomUUID(),
              productionId: randomUUID(),
              projectId,
              title: "禁止原件",
            }),
            /内容只能/,
          );
          await assert.rejects(
            f.session.importReading({
              commandId: randomUUID(),
              projectId,
              relativePath: "禁止.md",
              data: Buffer.from("# 原文\n不能留下导入字节"),
            }),
            /内容只能/,
          );
          const grant = await f.human((actor) =>
            f.domains.content.platform.authorizeApplicationProject(
              actor,
              f.domains.content.instanceIds.objects,
              "morphz.objects",
              projectId,
              f.domains.content.provider(),
            ),
          );
          assert.equal(
            grant.principalId,
            localAccess.principalId,
            "Session/app access is not content creation",
          );
          await assert.rejects(
            f.human((actor) =>
              f.domains.content.platform.recordContent(
                actor,
                {
                  instanceId: f.domains.content.instanceIds.objects,
                  proof: "not-a-creation-receipt",
                },
                {
                  commandId: randomUUID(),
                  appReceiptId: randomUUID(),
                  contentId: randomUUID(),
                  objectId: randomUUID(),
                  projectId,
                  kind: "document",
                  title: "禁止目录",
                  observedVersionRef: "1",
                },
              ),
            ),
            /内容只能/,
          );
        }
        assert.deepEqual(
          await Promise.all([
            f.query("objects", "SELECT count(*) AS n FROM $schema.objects"),
            f.query(
              "scriptStudio",
              "SELECT count(*) AS n FROM $schema.script_productions",
            ),
            f.query("reader", "SELECT count(*) AS n FROM $schema.books"),
          ]),
          before,
        );
        const originalBytes = new DatabaseSync(
          join(f.directory, "reader-originals", "manifest.sqlite"),
          { readOnly: true },
        );
        try {
          assert.equal(
            (
              originalBytes
                .prepare("SELECT count(*) AS n FROM artifacts")
                .get() as { n: number }
            ).n,
            0,
          );
        } finally {
          originalBytes.close();
        }
        assert.equal(
          (await f.human((actor) => f.domains.work.service.listContent(actor)))
            .length,
          0,
        );
        const original = await f.doc(f.spaces.deskId);
        assert.equal(original.projectId, f.spaces.deskId);
        assert.equal(
          f.transport.runtimeState(),
          null,
          "content operations are not Human messages",
        );
      } finally {
        await f.close();
      }
    },
  );

  test(
    `${backend}: 移动带关联的资料会保留跨项目关系；关联可正常解除与跨项目建立`,
    { skip: backend === "postgres" && !postgresUrl },
    async () => {
      const f = await fixture(backend);
      try {
        const a = await f.doc(),
          b = await f.doc();
        const relationId = await f.human((actor) =>
          f.domains.work.service.linkWork(actor, {
            commandId: randomUUID(),
            fromId: a.contentId,
            toId: b.contentId,
            kind: "references",
          }),
        );
        const sameProject = {
          commandId: randomUUID(),
          contentId: a.contentId,
          expectedRevision: 1,
          targetProjectId: f.projectId,
        };
        assert.equal(
          await f.human((actor) =>
            f.domains.work.service.moveContent(actor, sameProject),
          ),
          a.contentId,
        );
        assert.equal(
          await f.human((actor) =>
            f.domains.work.service.moveContent(actor, sameProject),
          ),
          a.contentId,
        );
        const move = {
          commandId: randomUUID(),
          contentId: a.contentId,
          expectedRevision: 2,
          targetProjectId: f.targetProjectId,
        };
        await f.human((actor) =>
          f.domains.work.service.moveContent(actor, move),
        );
        assert.equal(
          (
            await f.human((actor) =>
              f.domains.content.platform.content(actor, a.contentId),
            )
          ).project_id,
          f.targetProjectId,
        );
        // Cross-project relation remains visible from both endpoints and can be unlinked cleanly.
        const aRelations = await f.human((actor) =>
          f.domains.work.service.listWorkRelations(actor, {
            objectId: a.contentId,
          }),
        );
        assert.ok(aRelations.some((row) => row.id === relationId));
        assert.equal(
          await f.human((actor) =>
            f.domains.work.service.unlinkWork(actor, {
              commandId: randomUUID(),
              relationId,
            }),
          ),
          relationId,
        );
        assert.deepEqual(
          await f.human((actor) =>
            f.domains.work.service.listWorkRelations(actor, {
              objectId: a.contentId,
            }),
          ),
          [],
        );

        const c = await f.doc();
        await f.human((actor) =>
          f.domains.work.service.linkWork(actor, {
            commandId: randomUUID(),
            fromId: b.contentId,
            toId: c.contentId,
            kind: "references",
          }),
        );
        if (f.admin)
          await f.admin.query(
            `UPDATE "${f.schemas.platform}".content_entries SET deleted_at=$1 WHERE content_id=$2`,
            [new Date().toISOString(), c.contentId],
          );
        else {
          const db = new DatabaseSync(join(f.directory, "platform.sqlite"));
          try {
            db.prepare(
              "UPDATE content_entries SET deleted_at=? WHERE content_id=?",
            ).run(new Date().toISOString(), c.contentId);
          } finally {
            db.close();
          }
        }
        await f.human((actor) =>
          f.domains.work.service.moveContent(actor, {
            commandId: randomUUID(),
            contentId: b.contentId,
            expectedRevision: 1,
            targetProjectId: f.targetProjectId,
          }),
        );
        const body = await f.human((actor) =>
          f.domains.content.objects.readDocument({
            credential: actor.credential,
            objectId: a.objectId,
            revision: 1,
          }),
        );
        assert.equal(body.content.markdown, "不可重复保存的正文");
        assert.equal(body.revision, 1);
      } finally {
        await f.close();
      }
    },
  );
}

const contentOperation = (
  operation: string,
  parameters: Record<string, unknown>,
) => ({
  action: "operations",
  operations: {
    action: "invoke",
    operationId: "content." + operation,
    parameters,
  },
});

const readDocument = (id: string) => ({
  action: "native-read",
  read: {
    protocol: 1,
    ref: { source: "host:morphz-objects", id },
    view: "text",
    select: { limit: 500 },
    cursor: null,
  },
});

async function contentAgent(
  backend: "sqlite" | "postgres",
  additionalHumans?: { principalId: string; actantId: string }[],
) {
  if (backend === "sqlite") return agentDomainFixture({ additionalHumans });
  const schema = "wx_catalog_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: postgresUrl! });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const cleanup = async () => {
    try {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await admin.end();
    }
  };
  const f = await agentDomainFixture({
    additionalHumans,
    storage: {
      platform: { kind: "postgres", connectionString: postgresUrl!, schema },
    },
  }).catch(async (error) => {
    await cleanup();
    throw error;
  });
  return {
    ...f,
    close: async () => {
      try {
        await f.close();
      } finally {
        await cleanup();
      }
    },
  };
}

for (const backend of ["sqlite", "postgres"] as const) {
  const options = { skip: backend === "postgres" && !postgresUrl };
  test(
    `${backend}: 前台桌面与已绑定微信使用同一书目和原件权限，逐页复核绑定与受众`,
    options,
    async (t) => {
      const extra = { principalId: "extra-member", actantId: "extra-human" };
      const f = await contentAgent(backend, [extra]);
      try {
        const tenant = f.transport.identity();
        const platform = f.domains.content.platform;
        const spaces = await f.withHuman((actor) =>
          f.domains.work.service.ensurePersonalSpaces(actor),
        );
        const desktop = f.input(spaces.deskId);
        const account = await f.withHuman((actor) =>
          platform.ensureChannelAccount(actor, {
            channel: "wechat",
            externalAccountId: "wx-reading",
            displayName: "合成微信",
            credentialRef: "wechat/fixture.json",
            runtimePrincipalId: localAccess.principalId,
            ownerPeerId: "owner-peer",
          }),
        );
        const inputId = "chin_" + randomUUID().replaceAll("-", "");
        const wx = f.input(account.projectId, "读书", "", undefined, {
          inputId,
          channel: "wechat",
          channelBinding: account,
        });
        const unbound = f.input(account.projectId, "读书", "", undefined, {
          channel: "wechat",
        });
        const receipt = await platform.recordInboundChannelDelivery(tenant, {
          accountId: account.accountId,
          conversationId: account.conversationId,
          externalMessageId: "external-message",
          peerId: "owner-peer",
        });
        const publish = async (name: string) =>
          (
            await f.withHuman((actor) =>
              f.domains.reader.service.import(actor, {
                commandId: randomUUID(),
                projectId: f.projectId,
                name: name + ".md",
                bytes: Buffer.from(
                  Array.from(
                    { length: 18 },
                    (_, i) =>
                      "# Chapter " +
                      (i + 1) +
                      "\n\n" +
                      name +
                      "-marker-" +
                      (i + 1) +
                      "正文".repeat(140),
                  ).join("\n\n"),
                ),
              }),
            )
          ).entityId;
        const first = await publish("alpha");
        const second = await publish("beta");
        type Cursor = { key: string; contentId: string };
        const catalog = (route: typeof wx, after?: Cursor) =>
          f.call<{
            books: { artifactId: string; revision: number }[];
            nextCursor: Cursor | null;
            hasMore: boolean;
          }>(
            {
              action: "operations",
              operations: {
                action: "invoke",
                operationId: "reader.catalog",
                parameters: { limit: 1, ...(after ? { after } : {}) },
              },
            },
            route,
          );
        const read = (route: typeof wx, cursor?: string) =>
          readPage<{ text: string; location: unknown }>(
            f,
            resource(first, cursor ? "text" : "auto", {
              revision: 1,
              entry: "section-18",
              limit: 200,
              cursor,
            }),
            route,
          );
        // Origin metadata alone grants nothing, even to a valid local user.
        await assert.rejects(read(wx), /绑定/);
        await assert.rejects(catalog(wx), /绑定/);
        await platform.attachInboundDeliveryInputId(
          tenant,
          receipt.deliveryId,
          wx.session_id,
          inputId,
        );
        await assert.rejects(read(unbound), { code: "forbidden" });
        assert.deepEqual((await catalog(unbound)).books, []);
        const page = await catalog(wx);
        assert.deepEqual(page, await catalog(desktop));
        assert.deepEqual(page, await catalog(f.input(spaces.dialogueId)));
        const child = f.delegatedReader(wx);
        assert.deepEqual((await catalog(child)).books, []);
        await assert.rejects(read(child), { code: "forbidden" });
        const sameProject = f.delegatedReader(f.route);
        assert.equal(
          (await read(sameProject)).text,
          (await read(f.route)).text,
        );
        const otherProject = "other-reader-project";
        await f.withHuman((actor) =>
          f.domains.work.service.createProject(actor, {
            commandId: randomUUID(),
            projectId: otherProject,
            title: "另一个项目",
          }),
        );
        const other = f.input(otherProject);
        await assert.rejects(read(other), { code: "forbidden" });
        assert.deepEqual((await catalog(other)).books, []);
        const { collaborator } = await f.withHuman((actor) =>
          platform.createCollaborator(actor, {
            name: "只读协作者",
            kind: "agent",
            role: "阅读",
            projectAccess: "selected",
            projectIds: [f.projectId],
            unfiledDocAccess: "none",
            scopes: ["docs:read"],
          }),
        );
        const collab = f.input(spaces.dialogueId, "测试", "", undefined, {
          collaborator,
        });
        await assert.rejects(read(collab), { code: "forbidden" });
        await assert.rejects(catalog(collab), { code: "forbidden" });
        assert.equal(page.books.length, 1);
        assert.ok(page.hasMore && page.nextCursor);
        const rest = await catalog(wx, page.nextCursor);
        assert.equal(rest.hasMore, false);
        assert.equal(rest.nextCursor, null);
        assert.deepEqual(
          new Set([...page.books, ...rest.books].map((b) => b.artifactId)),
          new Set([first, second]),
        );
        const part = await read(wx);
        assert.match(part.text, /alpha-marker-18/);
        assert.equal(part.text, (await read(desktop)).text);
        assert.ok(part.nextCursor);
        assert.ok((await read(wx, part.nextCursor)).text.length > 0);
        await assert.rejects(read(desktop, part.nextCursor), /续读位置/);
        await assert.rejects(
          f.call(
            {
              action: "reader",
              reader: { action: "catalog", offset: 100000, limit: 1 },
            },
            wx,
          ),
          /nextCursor/,
        );
        await assert.rejects(
          f.call(
            {
              action: "reader",
              reader: {
                action: "mark-add",
                artifactId: first,
                artifactRevision: 1,
                location: part.location,
                quote: part.text,
                kind: "note",
                note: "forbidden",
              },
            },
            wx,
          ),
          /不属于/,
        );
        // Revoke after the private store has returned a page, before Host
        // releases any of its text to the model.
        const reader = f.domains.reader.service;
        const original = reader.readSlice.bind(reader);
        const revoked = t.mock.method(
          reader,
          "readSlice",
          async (...args: Parameters<typeof original>) => {
            const result = await original(...args);
            await f.withHuman((actor) =>
              platform.deleteChannelAccount(actor, {
                commandId: randomUUID(),
                accountId: account.accountId,
                expectedRevision: account.revision,
              }),
            );
            return result;
          },
          { times: 1 },
        );
        await assert.rejects(read(wx), /绑定/);
        assert.equal(revoked.mock.callCount(), 1);
        await assert.rejects(read(wx, part.nextCursor), /绑定/);
        await assert.rejects(catalog(wx, page.nextCursor), /绑定/);
        assert.equal((await read(desktop)).text, part.text);
        await platform.reconcileOperatorMembers(tenant, [
          {
            ...extra,
            projectIds: [f.projectId],
            enabled: true,
          },
        ]);
        await assert.rejects(read(desktop), /范围/);
        assert.deepEqual((await catalog(desktop)).books, []);
        assert.equal((await read(f.route)).text, part.text);
      } finally {
        await f.close();
      }
    },
  );
  test(
    `${backend}: reader.catalog seeks over retained history, including timestamp ties and pins`,
    options,
    async () => {
      const f = await contentAgent(backend);
      try {
        const { platform } = f.domains.content;
        const { deskId } = await f.withHuman((a) =>
          f.domains.work.service.ensurePersonalSpaces(a),
        );
        const route = f.input(deskId);
        const id = (
          await f.withHuman((a) =>
            f.domains.reader.service.import(a, {
              commandId: randomUUID(),
              projectId: f.projectId,
              name: "index.md",
              bytes: Buffer.from("# Index"),
            }),
          )
        ).entityId;
        const transaction = Reflect.get(platform, "transaction");
        await Reflect.apply(transaction, platform, [
          async (q: SqlQuery) => {
            await q.change(
              `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<12000)
          INSERT INTO content_entries (tenant_id,content_id,app_id,instance_id,app_object_id,project_id,kind,title,observed_version_ref,availability,revision,created_at,updated_at,pinned_at)
          SELECT tenant_id,'history-'||n.i,app_id,instance_id,'history-'||n.i,project_id,kind,title,'1',availability,revision,created_at,'2025-01-01T00:00:00.000Z',
            CASE WHEN n.i%2=0 THEN created_at ELSE NULL END
          FROM content_entries CROSS JOIN n WHERE tenant_id=? AND content_id=?`,
              [f.transport.identity(), id],
            );
            await q.exec("ANALYZE content_entries");
          },
        ]);
        const plans: string[] = [];
        Reflect.set(
          platform,
          "transaction",
          function (
            this: typeof platform,
            work: (q: SqlQuery) => Promise<unknown>,
            mode: string,
          ) {
            return Reflect.apply(transaction, this, [
              (q: SqlQuery) =>
                work({
                  ...q,
                  async all<T extends Record<string, unknown>>(
                    sql: string,
                    values?: Parameters<SqlQuery["all"]>[1],
                  ) {
                    if (
                      sql.includes(
                        "SELECT c.content_id,c.kind,c.title,c.observed_version_ref,c.updated_at",
                      )
                    ) {
                      const rows = await q.all(
                        (backend === "sqlite"
                          ? "EXPLAIN QUERY PLAN "
                          : "EXPLAIN (ANALYZE,COSTS OFF) ") + sql,
                        values,
                      );
                      plans.push(
                        rows.map((r) => r.detail ?? r["QUERY PLAN"]).join("\n"),
                      );
                    }
                    return q.all<T>(sql, values);
                  },
                }),
              mode,
            ]);
          },
        );
        try {
          const result = await f.call<{
            books: { artifactId: string }[];
            nextCursor: { contentId: string };
          }>(
            {
              action: "reader",
              reader: {
                action: "catalog",
                limit: 2,
                after: {
                  key: "2025-01-01T00:00:00.000Z",
                  contentId: "history-5000",
                },
              },
            },
            route,
          );
          assert.deepEqual(
            result.books.map((b) => b.artifactId),
            ["history-500", "history-50"],
          );
          assert.equal(result.nextCursor.contentId, "history-50");
          assert.equal(plans.length, 1);
          assert.match(plans[0]!, /content_(?:active|live)_by_updated/);
          assert.doesNotMatch(
            plans[0]!,
            /TEMP B-TREE|Seq Scan on content_entries|Sort |SCAN c\b/,
          );
        } finally {
          Reflect.set(platform, "transaction", transaction);
        }
      } finally {
        await f.close();
      }
    },
  );
  test(
    `${backend}: 普通和微信对话默认保存到未归项目，查回、修订和指定项目均沿用原身份`,
    options,
    async (t) => {
      const f = await contentAgent(backend);
      try {
        t.mock.method(f.domains.content.studio!, "findPreparation", () => {
          throw new Error("普通资料不应打开剧本工作室的生成记录");
        });
        const spaces = await f.withHuman((actor) =>
          f.domains.work.service.ensurePersonalSpaces(actor),
        );
        const route = f.input(
          spaces.dialogueId,
          "整理测试资料",
          "",
          undefined,
          { channel: "wechat" },
        );
        const chat = f.input(spaces.dialogueId);
        const save = (input: typeof route, title: string, projectId?: string) =>
          f.call<{ contentId: string; receipt: string }>(
            contentOperation("create-document", {
              title,
              markdown: "测试原文",
              ...(projectId ? { projectId } : {}),
            }),
            input,
          );
        const saved = await save(route, "微信样例");
        assert.ok(saved.receipt);
        const other = await save(chat, "普通对话");
        const filed = await save(route, "明确归属", f.projectId);
        const scoped = await save(f.route, "项目对话");
        for (const item of [saved, other, filed]) {
          const original = await f.call<{ value: { text: string } }>(
            readDocument(item.contentId),
            route,
          );
          assert.equal(original.value.text, "测试原文");
        }
        await assert.rejects(f.call(readDocument(saved.contentId), f.route));
        const list = (projectId?: string) =>
          f.call<{ items: { id: string }[] }>(
            contentOperation("list", projectId ? { projectId } : {}),
            route,
          );
        assert.deepEqual(
          new Set((await list()).items.map((c) => c.id)),
          new Set([saved.contentId, other.contentId]),
        );
        assert.deepEqual(
          new Set((await list(f.projectId)).items.map((c) => c.id)),
          new Set([filed.contentId, scoped.contentId]),
        );
        const found = await f.call<{ hits: { artifactId: string }[] }>(
          { action: "search", query: "微信样例" },
          route,
        );
        assert.ok(found.hits.some((h) => h.artifactId === saved.contentId));
        await f.call(
          {
            action: "revise-document",
            artifactId: saved.contentId,
            revision: 1,
            title: "更新",
            markdown: "测试修订",
          },
          chat,
        );
        await assert.rejects(
          save(route, "错误项目", "missing-id"),
          /项目|权限/,
        );
        await assert.rejects(save(f.route, "越界", spaces.deskId), /范围/);
        const rows = await f.withHuman((actor) =>
          f.domains.work.service.listContent(actor),
        );
        assert.equal(rows.length, 4);
        assert.equal(
          rows.filter((row) => row.projectId === spaces.deskId).length,
          2,
        );
      } finally {
        await f.close();
      }
    },
  );

  test(
    `${backend}: 协作者对话遵守未归项目权限及项目白名单，拒绝写入后不转存`,
    options,
    async () => {
      const f = await contentAgent(backend);
      try {
        const platform = f.domains.content.platform;
        const spaces = await f.withHuman((actor) =>
          f.domains.work.service.ensurePersonalSpaces(actor),
        );
        const makeRoute = async (write: boolean) => {
          const { collaborator } = await f.withHuman((actor) =>
            platform.createCollaborator(actor, {
              name: write ? "测试作者" : "仅指定项目",
              kind: "agent",
              role: "开发",
              projectAccess: "selected",
              projectIds: write ? [] : [f.projectId],
              unfiledDocAccess: write ? "write" : "none",
              scopes: ["docs:read", "docs:write"],
            }),
          );
          return {
            id: collaborator.collaborator_id,
            route: f.input(spaces.dialogueId, "测试", "", undefined, {
              collaborator,
            }),
          };
        };
        const { route: writer, id: writerId } = await makeRoute(true);
        const { route: limited } = await makeRoute(false);
        const input = await f.call<{
          input: { text: string };
          project?: unknown;
        }>({ action: "read-input" }, writer);
        assert.equal(input.input.text, "测试");
        assert.equal(input.project, undefined);
        const params = { title: "测试资料", markdown: "测试原文" };
        const args = contentOperation("create-document", params);
        const inProject = contentOperation("create-document", {
          ...params,
          projectId: f.projectId,
        });
        await assert.rejects(f.call(args, limited), /无权|授权/);
        await assert.rejects(f.call(inProject, writer), /无权|授权/);
        const saved = await f.call<{ contentId: string }>(args, writer);
        const filed = await f.call<{ contentId: string }>(inProject, limited);
        const read = (id: string, route: typeof limited) =>
          f.call<{ value: { text: string } }>(readDocument(id), route);
        assert.equal(
          (await read(saved.contentId, writer)).value.text,
          "测试原文",
        );
        assert.equal(
          (await read(filed.contentId, limited)).value.text,
          "测试原文",
        );
        await assert.rejects(read(saved.contentId, limited));
        await assert.rejects(read(filed.contentId, writer));
        const search = (route: typeof limited, projectId?: string) =>
          f.call<{ hits: { artifactId: string }[] }>(
            contentOperation("search", {
              query: "测试原文",
              ...(projectId ? { projectId } : {}),
            }),
            route,
          );
        assert.deepEqual(
          (await search(writer)).hits.map((h) => h.artifactId),
          [saved.contentId],
        );
        assert.deepEqual(
          (await search(limited, f.projectId)).hits.map((h) => h.artifactId),
          [filed.contentId],
        );
        await assert.rejects(search(writer, f.projectId));
        await assert.rejects(search(limited));
        const list = await f.call<{ items: { id: string }[] }>(
          { action: "list" },
          writer,
        );
        assert.deepEqual(
          list.items.map((row) => row.id),
          [saved.contentId],
        );
        await assert.rejects(f.call({ action: "list" }, limited), /无权|授权/);
        await f.withHuman((actor) =>
          platform.updateCollaborator(actor, writerId, {
            unfiledDocAccess: "none",
          }),
        );
        await assert.rejects(read(saved.contentId, writer));
        await assert.rejects(search(writer));
        await assert.rejects(f.call(args, writer));
        const rows = await f.withHuman((actor) =>
          f.domains.work.service.listContent(actor),
        );
        assert.equal(rows.length, 2);
      } finally {
        await f.close();
      }
    },
  );
}

test("Agent 正式工具不能在沟通或事项空间落原件，不留下私库孤儿", async () => {
  const f = await agentDomainFixture();
  try {
    const spaces = await f.withHuman((actor) =>
      f.domains.work.service.ensurePersonalSpaces(actor),
    );
    for (const projectId of [spaces.dialogueId, spaces.inboxId]) {
      const route = f.input(projectId);
      await assert.rejects(
        f.call(
          contentOperation("create-document", {
            projectId,
            title: "禁止 Agent 原件",
            markdown: "原文",
          }),
          route,
        ),
        /内容只能|有效且可访问的项目/,
      );
      await assert.rejects(
        f.call(
          {
            action: "script",
            script: {
              action: "command",
              command: {
                action: "create-production",
                projectId,
                title: "禁止 Agent 剧本",
              },
            },
          },
          route,
        ),
        /内容只能/,
      );
    }
    assert.equal(
      (await f.withHuman((actor) => f.domains.work.service.listContent(actor)))
        .length,
      0,
    );
    for (const [filename, table] of [
      ["objects.sqlite", "objects"],
      ["script-studio.sqlite", "script_productions"],
    ]) {
      const db = new DatabaseSync(join(f.directory, filename!), {
        readOnly: true,
      });
      try {
        assert.equal(
          (
            db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
              n: number;
            }
          ).n,
          0,
        );
      } finally {
        db.close();
      }
    }
    f.assertNoLegacyData();
  } finally {
    await f.close();
  }
});

test(
  "PostgreSQL: move 已锁项目时，排队 link 等待释放后基于真实项目建立跨项目关系",
  { skip: !postgresUrl },
  async () => {
    const f = await fixture("postgres");
    const barrier = await f.admin!.connect();
    let moving: Promise<unknown> | undefined,
      linking: Promise<unknown> | undefined;
    try {
      const a = await f.doc(),
        b = await f.doc();
      await barrier.query("BEGIN");
      await barrier.query(
        `SELECT project_id FROM "${f.schemas.platform}".projects WHERE project_id=$1 FOR UPDATE`,
        [f.projectId],
      );
      const waitForLock = async (pattern: string) => {
        const until = Date.now() + 5000;
        while (Date.now() < until) {
          const waiting = await f.admin!.query(
            `SELECT a.pid FROM pg_stat_activity a
          WHERE a.datname=current_database() AND a.query LIKE $1
            AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND l.relation=$2::regclass)
            AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND NOT l.granted)`,
            [pattern, `"${f.schemas.platform}".projects`],
          );
          if (waiting.rowCount) return;
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        throw new Error(`没有观察到真实 PostgreSQL 等锁：${pattern}`);
      };
      moving = f.human((actor) =>
        f.domains.work.service.moveContent(actor, {
          commandId: randomUUID(),
          contentId: a.contentId,
          expectedRevision: 1,
          targetProjectId: f.targetProjectId,
        }),
      );
      await waitForLock("SELECT project_id FROM projects%FOR UPDATE%");
      linking = f.human((actor) =>
        f.domains.work.service.linkWork(actor, {
          commandId: randomUUID(),
          fromId: a.contentId,
          toId: b.contentId,
          kind: "references",
        }),
      );
      await waitForLock(
        "SELECT 1 AS allowed FROM project_members%FOR SHARE OF m,p%",
      );
      await barrier.query("COMMIT");
      await moving;
      await linking;
      assert.equal(
        (
          await f.query(
            "platform",
            "SELECT count(*) AS n FROM $schema.work_relations",
          )
        )[0]!.n,
        "1",
      );
    } finally {
      await barrier.query("ROLLBACK");
      barrier.release();
      await Promise.allSettled(
        [moving, linking].filter((value): value is Promise<unknown> => !!value),
      );
      await f.close();
    }
  },
);
