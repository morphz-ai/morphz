import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { agentDomainFixture } from "./agent-domain-fixture.js";
import { viewModelFixture } from "./view-model-fixture.js";
import { localAccess } from "../packages/core/src/model.js";
import { searchContent } from "../packages/application/src/content-search-service.js";
import {
  createDocument,
  renameObject,
} from "../packages/application/src/document-service.js";
import { createScriptProduction } from "../packages/application/src/script-production-service.js";
import {
  contentOrigin,
  relatedContentTasks,
} from "../apps/web/src/content-catalog.js";
test("Agent 代表 Human 创作时来源显示 Agent，不误认另一位 Human", () => {
  const actors = viewModelFixture().state.actants;
  assert.equal(
    contentOrigin(
      {
        createdBy: { principalId: "local-owner", actantId: "morphz-agent" },
        content: { kind: "publication" },
      },
      actors,
    ),
    "导入副本",
  );
  assert.equal(
    contentOrigin(
      { createdBy: { principalId: "local-owner", actantId: "morphz-agent" } },
      actors,
    ),
    "Morphz生成",
  );
  assert.equal(
    contentOrigin(
      { createdBy: { principalId: "other", actantId: "local-human" } },
      actors,
    ),
    "作者未知",
  );
});

test("内容整理同一对象：CAS、幂等、可撤销归属，正文/旧版本/输入不改写，索引沿用来源", async () => {
  const f = await agentDomainFixture();
  try {
    const { deskId } = await f.withHuman((actor) =>
      f.domains.work.service.ensurePersonalSpaces(actor),
    );
    const route = f.input(deskId);
    const { contentId: id } = await f.call<{ contentId: string }>(
      {
        action: "create-document",
        title: "原始名称",
        markdown: "唯一正文词 合成资料",
      },
      route,
    );
    const entry = await f.withHuman((actor) =>
      f.domains.content.platform.content(actor, id),
    );
    const original = await f.withHuman((actor) =>
      f.domains.content.objects.readObject({
        credential: actor.credential,
        objectId: entry.app_object_id,
        revision: 1,
      }),
    );
    const before = structuredClone(f.transport.runtimeState());
    const command = f.envelope(
      {
        action: "organize-content",
        content: { kind: "artifact", id },
        revision: 1,
        metadata: { title: "改名但不是新文件" },
      },
      route,
    );
    const receipt = await f.tools.call(command);
    assert.deepEqual(await f.tools.call(command), receipt);
    const move = {
      commandId: randomUUID(),
      contentId: id,
      targetProjectId: f.projectId,
      expectedRevision: 2,
    };
    await f.withHuman((actor) =>
      f.domains.work.service.moveContent(actor, move),
    );
    const renamed = await f.withHuman((actor) =>
      f.domains.content.platform.content(actor, id),
    );
    assert.equal(renamed.revision, 3);
    assert.equal(renamed.app_object_id, entry.app_object_id);
    const version = await f.withHuman((actor) =>
      f.domains.content.objects.readObject({
        credential: actor.credential,
        objectId: entry.app_object_id,
        revision: 1,
      }),
    );
    assert.deepEqual(version.content, original.content);
    assert.deepEqual(version.author, original.author);
    assert.equal(version.title, original.title);
    assert.equal(version.createdAt, original.createdAt);
    assert.equal(version.revision, 1);
    assert.equal(version.headRevision, 2);
    assert.equal(version.projectId, f.projectId);
    const searched = await f.withHuman((actor) =>
      searchContent(
        {
          platform: f.domains.content.platform,
          objects: f.domains.content.objects,
          work: f.domains.work.service,
          objectsInstanceId: f.domains.content.instanceIds.objects,
          provider: f.domains.content.provider,
        },
        actor,
        { query: "唯一正文词" },
      ),
    );
    // Body search names the app's immutable version, not a directory move.
    assert.equal(searched.hits[0]?.revision, 2);
    assert.equal(searched.hits[0]?.projectId, f.projectId);
    await assert.rejects(
      f.withHuman((actor) =>
        f.domains.work.service.moveContent(actor, {
          ...move,
          commandId: randomUUID(),
          expectedRevision: 1,
        }),
      ),
      /已变化/,
    );
    await f.withHuman((actor) =>
      renameObject({
        platform: f.domains.content.platform,
        objects: f.domains.content.objects,
        actor,
        instanceId: f.domains.content.instanceIds.objects,
        commandId: randomUUID(),
        objectId: entry.app_object_id,
        expectedCatalogRevision: 3,
        title: original.title,
      }),
    );
    await f.withHuman((actor) =>
      f.domains.work.service.moveContent(actor, {
        commandId: randomUUID(),
        contentId: id,
        targetProjectId: deskId,
        expectedRevision: 4,
      }),
    );
    assert.equal(
      (
        await f.withHuman((actor) =>
          f.domains.content.platform.content(actor, id),
        )
      ).project_id,
      deskId,
    );
    assert.deepEqual(f.transport.runtimeState(), before);
    assert.equal(
      (
        await f.withHuman((actor) =>
          f.domains.work.service.listContent(actor, { limit: 50 }),
        )
      ).length,
      1,
    );
    const imported = await f.withHuman((actor) =>
      createDocument({
        platform: f.domains.content.platform,
        objects: f.domains.content.objects,
        actor,
        instanceId: f.domains.content.instanceIds.objects,
        commandId: randomUUID(),
        objectId: randomUUID(),
        projectId: f.projectId,
        relativePath: "外部.md",
        title: "外部副本",
        markdown: "外部不索引",
      }),
    );
    await f.withHuman((actor) =>
      renameObject({
        platform: f.domains.content.platform,
        objects: f.domains.content.objects,
        actor,
        instanceId: f.domains.content.instanceIds.objects,
        commandId: randomUUID(),
        objectId: imported.original.objectId,
        expectedCatalogRevision: 1,
        title: "仍是外部副本",
      }),
    );
    const importedSearch = await f.withHuman((actor) =>
      searchContent(
        {
          platform: f.domains.content.platform,
          objects: f.domains.content.objects,
          work: f.domains.work.service,
          objectsInstanceId: f.domains.content.instanceIds.objects,
          provider: f.domains.content.provider,
        },
        actor,
        { query: "外部不索引" },
      ),
    );
    // Library search includes imported bodies and points to the same original.
    assert.equal(importedSearch.total, 1);
    assert.equal(importedSearch.hits[0]?.artifactId, imported.contentId);
    assert.equal(importedSearch.hits[0]?.projectId, f.projectId);
    assert.equal(
      contentOrigin(
        { createdBy: original.author },
        viewModelFixture().state.actants,
      ),
      "Morphz生成",
    );
    f.assertNoLegacyData();
  } finally {
    await f.close();
  }
});

test("整理不越过成员与对象关联边界，失败不改写；目录不猜测事项关系", async () => {
  const other = { principalId: "other", actantId: "other-human" };
  const f = await agentDomainFixture({ additionalHumans: [other] });
  try {
    const { contentId: id } = await f.call<{ contentId: string }>({
      action: "create-document",
      title: "原始名称",
      markdown: "原文",
    });
    const targetProjectId = "different-audience";
    await f.withHuman((actor) =>
      f.domains.work.service.createProject(actor, {
        commandId: randomUUID(),
        projectId: targetProjectId,
        title: "不同成员",
      }),
    );
    await f.identity!.replaceConfiguration(
      {
        version: 1,
        members: [localAccess, other].map((human) => ({
          ...human,
          loginTokenHash: createHash("sha256")
            .update(`synthetic-login-${human.principalId}`)
            .digest("hex"),
          enabled: true,
        })),
      },
      [
        {
          ...localAccess,
          enabled: true,
          projectIds: [f.projectId, targetProjectId],
        },
        { ...other, enabled: true, projectIds: [targetProjectId] },
      ],
    );
    const before = await f.withHuman((actor) =>
      f.domains.content.platform.content(actor, id),
    );
    const move = {
      commandId: randomUUID(),
      contentId: id,
      targetProjectId,
      expectedRevision: 1,
    };
    await assert.rejects(
      f.withHuman((actor) => f.domains.work.service.moveContent(actor, move)),
      /成员不同/,
    );
    assert.deepEqual(
      await f.withHuman((actor) =>
        f.domains.content.platform.content(actor, id),
      ),
      before,
    );
    await assert.rejects(
      f.domains.work.authority.withSession(
        other,
        () => {},
        (actor) => f.domains.work.service.moveContent(actor, move),
      ),
      /访问|权限|成员/,
    );
    const { contentId: related } = await f.call<{ contentId: string }>({
      action: "create-document",
      title: "被引用文档",
      markdown: "关联",
    });
    const relationId = await f.withHuman((actor) =>
      f.domains.work.service.linkWork(actor, {
        commandId: randomUUID(),
        fromId: id,
        toId: related,
        kind: "references",
      }),
    );
    const { deskId } = await f.withHuman((actor) =>
      f.domains.work.service.ensurePersonalSpaces(actor),
    );

    await f.call({
      action: "organize-content",
      content: { kind: "artifact", id },
      revision: 1,
      metadata: { title: "有关联仍可重命名" },
    });
    // A references edge survives a move between spaces with the same readers.
    // The different-audience move above must still fail.
    await f.withHuman((actor) =>
      f.domains.work.service.moveContent(actor, {
        ...move,
        expectedRevision: 2,
        commandId: randomUUID(),
        targetProjectId: deskId,
      }),
    );
    const moved = await f.withHuman((actor) =>
      f.domains.content.platform.content(actor, id),
    );
    assert.equal(moved.project_id, deskId);
    assert.equal(moved.title, "有关联仍可重命名");
    for (const objectId of [id, related]) {
      const links = await f.withHuman((actor) =>
        f.domains.work.service.listWorkRelations(actor, { objectId }),
      );
      assert.ok(links.some((row) => row.id === relationId));
    }
    // Pure render projection: a references edge never becomes a produces task.
    const view = viewModelFixture();
    const a = view.seedArtifact({
      projectId: "first-project",
      title: "原文",
      content: { kind: "document", markdown: "原文" },
    }).id;
    const b = view.seedArtifact({
      projectId: "first-project",
      title: "引用",
      content: { kind: "document", markdown: "引用" },
    }).id;
    view.seedRelation({
      fromId: a,
      toId: b,
      type: "references",
    });
    assert.equal(
      relatedContentTasks(
        view.state.artifacts.find((entry) => entry.id === a)!,
        view.state.artifacts,
        view.state.relations,
      ).length,
      0,
    );
    f.assertNoLegacyData();
  } finally {
    await f.close();
  }
});

test("Agent 与 Human 共用真实内容整理、稳定回执和游标排序；工具不能扩大项目授权", async () => {
  const f = await agentDomainFixture();
  try {
    const created = await f.call<{ contentId: string }>({
      action: "create-document",
      title: "原始名称",
      markdown: "唯一正文词 合成资料",
    });
    const id = created.contentId;
    const command = f.envelope({
      action: "organize-content",
      content: { kind: "artifact", id },
      revision: 1,
      metadata: { title: "Agent 改名" },
    });
    const receipt = await f.tools.call(command);
    assert.deepEqual(await f.tools.call(command), receipt);
    const entry = await f.withHuman((actor) =>
      f.domains.content.platform.content(actor, id),
    );
    assert.equal(entry.revision, 2);
    const original = await f.withHuman((actor) =>
      f.domains.content.objects.readObject({
        credential: actor.credential,
        objectId: entry.app_object_id,
        revision: 1,
      }),
    );
    assert.deepEqual(original.content, {
      kind: "document",
      markdown: "唯一正文词 合成资料",
    });
    assert.equal(original.author.actantId, "morphz-agent");
    await assert.rejects(
      f.call({
        action: "organize-content",
        content: { kind: "artifact", id },
        revision: 2,
        metadata: { projectId: "ungranted-project" },
      }),
      /无权访问这个项目/,
    );
    await assert.rejects(
      f.call({
        action: "organize-content",
        content: { kind: "artifact", id },
        revision: 1,
        metadata: { title: "冲突" },
      }),
      /已变化/,
    );
    await f.call({
      action: "create-document",
      title: "第二份",
      markdown: "新正文",
    });
    type Page = {
      items: { id: string; title: string; kind: string; revision: number }[];
      nextCursor: unknown;
    };
    const first = await f.call<Page>({ action: "list", limit: 1 });
    assert.ok(first.nextCursor);
    const second = await f.call<Page>({
      action: "list",
      limit: 1,
      cursor: first.nextCursor,
    });
    const actual = await f.withHuman((actor) =>
      f.domains.work.service.listContent(actor, {
        projectId: f.projectId,
        limit: 50,
      }),
    );
    assert.deepEqual(
      [...first.items, ...second.items].map((a) => a.id),
      actual.map((a) => a.id),
    );
    assert.ok(actual.every((a) => a.kind !== "task"));
    assert.equal(second.items[0]!.title, "Agent 改名");
    assert.equal(second.items[0]!.revision, 2);
    await f.reopen();
    assert.deepEqual(await f.tools.call(command), receipt);
    assert.equal(
      (await f.call<Page>({ action: "list", limit: 50 })).items.length,
      2,
    );
    f.assertNoLegacyData();
  } finally {
    await f.close();
  }
});

test("organize-content 剧本 ID 统一支持目录 contentId 与剧本原件 ID，并拒绝误标非剧本内容", async () => {
  const f = await agentDomainFixture();
  try {
    const { deskId } = await f.withHuman((actor) =>
      f.domains.work.service.ensurePersonalSpaces(actor),
    );
    const deskRoute = f.input(deskId);
    const productionOneId = `prod_${randomUUID().replaceAll("-", "")}`;
    const scriptOne = await f.withHuman((actor) =>
      createScriptProduction({
        platform: f.domains.content.platform,
        studio: f.domains.content.studio,
        actor,
        instanceId: f.domains.content.instanceIds.scriptStudio,
        commandId: randomUUID(),
        productionId: productionOneId,
        projectId: deskId,
        title: "测试剧本一",
      }),
    );
    const productionTwoId = `prod_${randomUUID().replaceAll("-", "")}`;
    const scriptTwo = await f.withHuman((actor) =>
      createScriptProduction({
        platform: f.domains.content.platform,
        studio: f.domains.content.studio,
        actor,
        instanceId: f.domains.content.instanceIds.scriptStudio,
        commandId: randomUUID(),
        productionId: productionTwoId,
        projectId: deskId,
        title: "测试剧本二",
      }),
    );
    const { contentId: docContentId } = await f.call<{ contentId: string }>(
      {
        action: "create-document",
        title: "普通文档",
        markdown: "不是剧本",
      },
      deskRoute,
    );

    const listed = await f.call<{
      items: Array<{
        id: string;
        appObjectId: string;
        kind: string;
        revision: number;
      }>;
    }>({ action: "list", limit: 50 }, deskRoute);
    const listedScriptOne = listed.items.find(
      (item) => item.id === scriptOne.contentId,
    );
    assert.ok(listedScriptOne);
    assert.equal(listedScriptOne.appObjectId, productionOneId);
    assert.equal(listedScriptOne.kind, "script");

    // 1. 使用目录返回的 contentId 移动剧本到新建项目
    const movedOne = await f.call<{
      ok: boolean;
      contentId: string;
      projectId: string;
      catalogRevision: number;
    }>(
      {
        action: "organize-content",
        content: { kind: "script", id: listedScriptOne.id },
        revision: listedScriptOne.revision,
        metadata: { newProjectTitle: "短篇与剧本" },
      },
      deskRoute,
    );
    assert.equal(movedOne.contentId, scriptOne.contentId);
    assert.equal(movedOne.catalogRevision, 2);

    // 2. 使用目录返回的 contentId + { kind: "script" } 重命名剧本
    const renamedOne = await f.call<{
      ok: boolean;
      contentId: string;
      catalogRevision: number;
    }>(
      {
        action: "organize-content",
        content: { kind: "script", id: scriptOne.contentId },
        revision: movedOne.catalogRevision,
        metadata: { title: "测试剧本一（已整理）" },
      },
      deskRoute,
    );
    assert.equal(renamedOne.contentId, scriptOne.contentId);
    assert.equal(renamedOne.catalogRevision, 3);

    // 3. 使用 { kind: "artifact", id: scriptContentId } 重命名剧本同样可用
    const renamedByArtifactKind = await f.call<{
      ok: boolean;
      contentId: string;
      catalogRevision: number;
    }>(
      {
        action: "organize-content",
        content: { kind: "artifact", id: scriptOne.contentId },
        revision: renamedOne.catalogRevision,
        metadata: { title: "测试剧本一（最终版）" },
      },
      deskRoute,
    );
    assert.equal(renamedByArtifactKind.contentId, scriptOne.contentId);
    assert.equal(renamedByArtifactKind.catalogRevision, 4);

    const catalogEntryOne = await f.withHuman((actor) =>
      f.domains.content.platform.content(actor, scriptOne.contentId),
    );
    assert.equal(catalogEntryOne.project_id, movedOne.projectId);
    assert.equal(catalogEntryOne.title, "测试剧本一（最终版）");
    assert.equal(catalogEntryOne.revision, 4);
    const studioEntryOne = await f.withHuman((actor) =>
      f.domains.content.studio.readProductionOverview({
        credential: actor.credential,
        productionId: productionOneId,
      }),
    );
    assert.equal(studioEntryOne.title, "测试剧本一（最终版）");

    // 4. 向后兼容：仍可使用剧本原件 productionId 移动与改名
    const movedTwo = await f.call<{
      ok: boolean;
      contentId: string;
      projectId: string;
      catalogRevision: number;
    }>(
      {
        action: "organize-content",
        content: { kind: "script", id: productionTwoId },
        revision: 1,
        metadata: { projectId: movedOne.projectId },
      },
      deskRoute,
    );
    assert.equal(movedTwo.contentId, scriptTwo.contentId);
    assert.equal(movedTwo.catalogRevision, 2);
    const renamedTwo = await f.call<{
      ok: boolean;
      contentId: string;
      catalogRevision: number;
    }>(
      {
        action: "organize-content",
        content: { kind: "script", id: productionTwoId },
        revision: 2,
        metadata: { title: "测试剧本二（原件 ID 兼容）" },
      },
      deskRoute,
    );
    assert.equal(renamedTwo.contentId, scriptTwo.contentId);
    assert.equal(renamedTwo.catalogRevision, 3);
    assert.equal(
      (
        await f.withHuman((actor) =>
          f.domains.content.platform.content(actor, scriptTwo.contentId),
        )
      ).title,
      "测试剧本二（原件 ID 兼容）",
    );

    // 5. 将非剧本内容错标为 kind: "script" 必须明确拒绝
    await assert.rejects(
      f.call(
        {
          action: "organize-content",
          content: { kind: "script", id: docContentId },
          revision: 1,
          metadata: { title: "不应误当剧本" },
        },
        deskRoute,
      ),
      /应用范围/,
    );
    await assert.rejects(
      f.call(
        {
          action: "organize-content",
          content: { kind: "script", id: docContentId },
          revision: 1,
          metadata: { projectId: movedOne.projectId },
        },
        deskRoute,
      ),
      /应用范围/,
    );
    f.assertNoLegacyData();
  } finally {
    await f.close();
  }
});

test("个人空间移入新建项目后可立即重命名，且普通单项目与不同受众/已归档项目边界不退化", async () => {
  const other = { principalId: "other", actantId: "other-human" };
  const f = await agentDomainFixture({
    additionalHumans: [other],
    assertProjectInputsSettled: async () => {},
  });
  try {
    const { deskId } = await f.withHuman((actor) =>
      f.domains.work.service.ensurePersonalSpaces(actor),
    );
    const deskRoute = f.input(deskId);
    const reportOne = await f.call<{ contentId: string }>(
      {
        action: "create-document",
        title: "2026-10-25 日报",
        markdown: "第一份日报正文",
      },
      deskRoute,
    );
    const reportTwo = await f.call<{ contentId: string }>(
      {
        action: "create-document",
        title: "2026-10-25 日报",
        markdown: "第二份日报正文",
      },
      deskRoute,
    );

    // 将两份同名日报从「未归项目」移入新建同受众项目
    const movedFirst = await f.call<{
      ok: boolean;
      projectId: string;
      catalogRevision: number;
    }>(
      {
        action: "organize-content",
        content: { kind: "artifact", id: reportOne.contentId },
        revision: 1,
        metadata: { newProjectTitle: "短期进账机会｜2026 年 10 月" },
      },
      deskRoute,
    );
    const movedSecond = await f.call<{
      ok: boolean;
      projectId: string;
      catalogRevision: number;
    }>(
      {
        action: "organize-content",
        content: { kind: "artifact", id: reportTwo.contentId },
        revision: 1,
        metadata: { projectId: movedFirst.projectId },
      },
      deskRoute,
    );

    // 紧接着在同一次个人前台会话中为已移入新项目的两份资料改名
    const renamedFirst = await f.call<{
      ok: boolean;
      contentId: string;
      catalogRevision: number;
    }>(
      {
        action: "organize-content",
        content: { kind: "artifact", id: reportOne.contentId },
        revision: movedFirst.catalogRevision,
        metadata: { title: "2026-10-25 日报（上午）" },
      },
      deskRoute,
    );
    const renamedSecond = await f.call<{
      ok: boolean;
      contentId: string;
      catalogRevision: number;
    }>(
      {
        action: "organize-content",
        content: { kind: "artifact", id: reportTwo.contentId },
        revision: movedSecond.catalogRevision,
        metadata: { title: "2026-10-25 日报（下午）" },
      },
      deskRoute,
    );
    assert.equal(renamedFirst.catalogRevision, 3);
    assert.equal(renamedSecond.catalogRevision, 3);

    const entryOne = await f.withHuman((actor) =>
      f.domains.content.platform.content(actor, reportOne.contentId),
    );
    const entryTwo = await f.withHuman((actor) =>
      f.domains.content.platform.content(actor, reportTwo.contentId),
    );
    assert.equal(entryOne.project_id, movedFirst.projectId);
    assert.equal(entryOne.title, "2026-10-25 日报（上午）");
    assert.equal(entryTwo.project_id, movedFirst.projectId);
    assert.equal(entryTwo.title, "2026-10-25 日报（下午）");

    // 保留原件版本历史与实际 author_actant_id
    const headTwo = await f.withHuman((actor) =>
      f.domains.content.objects.readObject({
        credential: actor.credential,
        objectId: entryTwo.app_object_id,
      }),
    );
    assert.equal(headTwo.revision, 2);
    assert.equal(headTwo.author.actantId, "morphz-agent");
    assert.deepEqual(headTwo.content, {
      kind: "document",
      markdown: "第二份日报正文",
    });

    // 边界 1：普通单项目对话（f.projectId）把资料移出后，原项目对话不能再改名
    const scopedDoc = await f.call<{ contentId: string }>({
      action: "create-document",
      title: "单项目文档",
      markdown: "隔离校验",
    });
    await f.call({
      action: "organize-content",
      content: { kind: "artifact", id: scopedDoc.contentId },
      revision: 1,
      metadata: { projectId: movedFirst.projectId },
    });
    await assert.rejects(
      f.call({
        action: "organize-content",
        content: { kind: "artifact", id: scopedDoc.contentId },
        revision: 2,
        metadata: { title: "单项目越权改名" },
      }),
      /超出原始输入的项目范围/,
    );

    // 边界 2：不同成员受众的项目，个人对话不能改名
    const sharedTeamProjectId = "team-shared-project";
    await f.withHuman((actor) =>
      f.domains.work.service.createProject(actor, {
        commandId: randomUUID(),
        projectId: sharedTeamProjectId,
        title: "双人协作项目",
      }),
    );
    const teamDoc = await f.withHuman((actor) =>
      createDocument({
        platform: f.domains.content.platform,
        objects: f.domains.content.objects,
        actor,
        instanceId: f.domains.content.instanceIds.objects,
        commandId: randomUUID(),
        objectId: randomUUID(),
        projectId: sharedTeamProjectId,
        title: "团队机密文档",
        markdown: "多人受众",
      }),
    );
    await f.identity!.replaceConfiguration(
      {
        version: 1,
        members: [localAccess, other].map((human) => ({
          ...human,
          loginTokenHash: createHash("sha256")
            .update(`synthetic-login-${human.principalId}`)
            .digest("hex"),
          enabled: true,
        })),
      },
      [
        {
          ...localAccess,
          enabled: true,
          projectIds: [f.projectId, movedFirst.projectId, sharedTeamProjectId],
        },
        { ...other, enabled: true, projectIds: [sharedTeamProjectId] },
      ],
    );
    await assert.rejects(
      f.call(
        {
          action: "organize-content",
          content: { kind: "artifact", id: teamDoc.contentId },
          revision: 1,
          metadata: { title: "跨受众越权改名" },
        },
        deskRoute,
      ),
      /超出原始输入的项目范围/,
    );

    // 边界 3：目标项目归档后，个人对话不能再改名其中资料
    await f.withHuman((actor) =>
      f.domains.work.service.changeProjectState(actor, {
        commandId: randomUUID(),
        projectId: movedFirst.projectId,
        expectedRevision: 1,
        state: "archived",
      }),
    );
    await assert.rejects(
      f.call(
        {
          action: "organize-content",
          content: { kind: "artifact", id: reportOne.contentId },
          revision: 3,
          metadata: { title: "已归档项目内改名" },
        },
        deskRoute,
      ),
      /无权访问这个项目/,
    );
    f.assertNoLegacyData();
  } finally {
    await f.close();
  }
});

test("整理资料（移动、建项目、改名、归档与恢复）保持默认更新时间排序，修改正文才推进", async () => {
  const f = await agentDomainFixture();
  try {
    const { deskId } = await f.withHuman((actor) =>
      f.domains.work.service.ensurePersonalSpaces(actor),
    );
    const deskRoute = f.input(deskId);
    const tick = () => new Promise((resolve) => setTimeout(resolve, 4));

    const docA = await f.call<{ contentId: string }>(
      {
        action: "create-document",
        title: "文档甲",
        markdown: "文档甲初始正文",
      },
      deskRoute,
    );
    await tick();
    const productionId = `prod_${randomUUID().replaceAll("-", "")}`;
    const scriptB = await f.withHuman((actor) =>
      createScriptProduction({
        platform: f.domains.content.platform,
        studio: f.domains.content.studio,
        actor,
        instanceId: f.domains.content.instanceIds.scriptStudio,
        commandId: randomUUID(),
        productionId,
        projectId: deskId,
        title: "剧本乙",
      }),
    );
    await tick();
    const docC = await f.call<{ contentId: string }>(
      {
        action: "create-document",
        title: "文档丙",
        markdown: "文档丙初始正文",
      },
      deskRoute,
    );

    const beforeOrder = await f.withHuman((actor) =>
      f.domains.content.platform.listContent(actor, { limit: 10 }),
    );
    assert.deepEqual(
      beforeOrder.map((row) => row.content_id),
      [docC.contentId, scriptB.contentId, docA.contentId],
    );
    const initialDocA = await f.withHuman((actor) =>
      f.domains.content.platform.content(actor, docA.contentId),
    );
    const initialScriptB = await f.withHuman((actor) =>
      f.domains.content.platform.content(actor, scriptB.contentId),
    );

    await tick();
    const createdProj = await f.call<{
      projectId: string;
      catalogRevision: number;
    }>(
      {
        action: "organize-content",
        content: { kind: "artifact", id: docA.contentId },
        revision: initialDocA.revision,
        metadata: { newProjectTitle: "整理目录一" },
      },
      deskRoute,
    );
    const secondProjectId = "target-org-project";
    await f.withHuman((actor) =>
      f.domains.work.service.createProject(actor, {
        commandId: randomUUID(),
        projectId: secondProjectId,
        title: "整理目录二",
      }),
    );
    const movedAgain = await f.call<{
      projectId: string;
      catalogRevision: number;
    }>(
      {
        action: "organize-content",
        content: { kind: "artifact", id: docA.contentId },
        revision: createdProj.catalogRevision,
        metadata: { projectId: secondProjectId },
      },
      deskRoute,
    );
    const renamedDocA = await f.call<{ catalogRevision: number }>(
      {
        action: "organize-content",
        content: { kind: "artifact", id: docA.contentId },
        revision: movedAgain.catalogRevision,
        metadata: { title: "文档甲（仅改名）" },
      },
      deskRoute,
    );

    const renamedScriptB = await f.call<{ catalogRevision: number }>(
      {
        action: "organize-content",
        content: { kind: "script", id: scriptB.contentId },
        revision: initialScriptB.revision,
        metadata: { title: "剧本乙（仅改名）" },
      },
      deskRoute,
    );
    assert.equal(renamedScriptB.catalogRevision, 2);

    const archivedDocA = await f.withHuman((actor) =>
      f.domains.content.platform.archiveContent(actor, {
        commandId: randomUUID(),
        contentId: docA.contentId,
        expectedRevision: renamedDocA.catalogRevision,
      }),
    );
    const unarchivedDocA = await f.withHuman((actor) =>
      f.domains.content.platform.unarchiveContent(actor, {
        commandId: randomUUID(),
        contentId: docA.contentId,
        expectedRevision: archivedDocA.revision,
      }),
    );

    const afterOrgDocA = await f.withHuman((actor) =>
      f.domains.content.platform.content(actor, docA.contentId),
    );
    const afterOrgScriptB = await f.withHuman((actor) =>
      f.domains.content.platform.content(actor, scriptB.contentId),
    );
    assert.equal(afterOrgDocA.updated_at, initialDocA.updated_at);
    assert.equal(afterOrgScriptB.updated_at, initialScriptB.updated_at);
    assert.equal(afterOrgDocA.revision, unarchivedDocA.revision);

    const afterOrgOrder = await f.withHuman((actor) =>
      f.domains.content.platform.listContent(actor, { limit: 10 }),
    );
    assert.deepEqual(
      afterOrgOrder.map((row) => row.content_id),
      [docC.contentId, scriptB.contentId, docA.contentId],
    );

    await tick();
    await f.call(
      {
        action: "revise-document",
        artifactId: docA.contentId,
        revision: 2,
        edits: [
          {
            old_text: "文档甲初始正文",
            new_text: "文档甲已更新正文",
          },
        ],
      },
      f.input(secondProjectId),
    );
    const afterReviseDocA = await f.withHuman((actor) =>
      f.domains.content.platform.content(actor, docA.contentId),
    );
    assert.ok(afterReviseDocA.updated_at > initialDocA.updated_at);

    const afterReviseOrder = await f.withHuman((actor) =>
      f.domains.content.platform.listContent(actor, { limit: 10 }),
    );
    assert.deepEqual(
      afterReviseOrder.map((row) => row.content_id),
      [docA.contentId, docC.contentId, scriptB.contentId],
    );
    f.assertNoLegacyData();
  } finally {
    await f.close();
  }
});
