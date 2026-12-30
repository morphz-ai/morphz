import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { createAppServer } from "../apps/service/src/http.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import {
  hoverProjectHeading,
  openInput,
  reloadWorkspace,
  waitForWorkspaceMount,
} from "./interaction-helpers.js";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";

function readAccessRevision(directory: string): number {
  const db = new DatabaseSync(join(directory, "platform.sqlite"), {
    readOnly: true,
  });
  try {
    const row = db
      .prepare("SELECT access_revision FROM navigation_heads LIMIT 1")
      .get() as { access_revision: number | bigint } | undefined;
    if (!row) throw new Error("navigation_heads 缺少记录");
    return Number(row.access_revision);
  } finally {
    db.close();
  }
}

function seedExistingNamedConversation(projectTitle: string) {
  const { directory } = JSON.parse(
    readFileSync("node_modules/.cache/morphz-e2e-center.json", "utf8"),
  ) as { directory: string };
  const db = new DatabaseSync(join(directory, "platform.sqlite"));
  try {
    const project = db
      .prepare("SELECT tenant_id,project_id FROM projects WHERE title=?")
      .get(projectTitle) as
      | {
          tenant_id: string;
          project_id: string;
        }
      | undefined;
    if (!project) throw new Error("测试项目未保存到 Platform");
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO conversations(tenant_id,conversation_id,project_id,kind,title,revision,created_at,updated_at) VALUES(?,?,?,'named',?,1,?,?)",
    ).run(
      project.tenant_id,
      randomUUID(),
      project.project_id,
      "对话 1",
      now,
      now,
    );
  } finally {
    db.close();
  }
}
async function create(page: Page, title: string) {
  await page.getByRole("button", { name: "新建项目", exact: true }).click();
  await page.getByLabel("项目名称", { exact: true }).fill(title);
  await page.getByRole("button", { name: "创建", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}
async function directory(page: Page) {
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "项目", exact: true })
    .click();
}
async function menu(page: Page, title: string, action: string) {
  const projectGroup = page.getByRole("group", {
    name: title + "的会话",
    exact: true,
  });
  await hoverProjectHeading(projectGroup);
  await projectGroup
    .getByLabel("项目操作：" + title, { exact: true })
    .click();
  await expect(
    page
      .getByRole("group", { name: "项目操作", exact: true })
      .getByRole("button"),
  ).toHaveText(["复制链接", "回到原消息", "重命名", "归档", "删除"]);
  await page
    .getByRole("group", { name: "项目操作", exact: true })
    .getByRole("button", { name: action + "：" + title, exact: true })
    .click();
}

test("项目空态明确筛选范围，可清除搜索或返回使用中，刷新不偷改筛选", async ({
  page,
}) => {
  await page.goto("/");
  const title = "TEST 筛选边界 " + Date.now();
  await create(page, title);
  await directory(page);
  await page.getByLabel("项目排序").selectOption("name");
  await page.getByLabel("项目范围", { exact: true }).selectOption("deleted");
  await page.getByLabel("搜索项目", { exact: true }).fill(title);
  await reloadWorkspace(page);
  await expect(page.getByLabel("项目范围", { exact: true })).toHaveValue(
    "deleted",
  );
  await expect(page.locator(".project-scope-count")).toHaveText(
    "已删除 · 0 项",
  );
  await expect(
    page.getByRole("heading", { name: "在已删除项目中未找到结果" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "清除搜索", exact: true }).click();
  await expect(page.getByLabel("搜索项目", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("搜索项目", { exact: true })).toBeFocused();
  await expect(page.getByLabel("项目范围", { exact: true })).toHaveValue(
    "deleted",
  );
  await page.getByLabel("搜索项目", { exact: true }).fill(title);
  await page
    .getByRole("button", { name: "查看使用中的项目", exact: true })
    .click();
  await expect(page.getByLabel("项目范围", { exact: true })).toHaveValue(
    "active",
  );
  await expect(page.getByLabel("搜索项目", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("项目排序")).toHaveValue("name");
  await expect(page.getByLabel("搜索项目", { exact: true })).toBeFocused();
  await expect(
    page.getByLabel("打开项目：" + title, { exact: true }),
  ).toBeVisible();
});

test("项目管理：改名同步两处，目录往返保留；Runtime 不可达时归档不改状态", async ({
  page,
}) => {
  await page.goto("/");
  const title = "TEST 项目管理 " + Date.now();
  await create(page, title);
  await menu(page, title, "重命名项目");
  await expect(
    page.getByRole("dialog", { name: "重命名项目", exact: true }),
  ).toBeVisible();
  await page.getByLabel("项目名称", { exact: true }).fill(title + " 已改名");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  const renamed = title + " 已改名";
  await expect(
    page.getByRole("group", { name: renamed + "的会话", exact: true }),
  ).toBeVisible();
  await directory(page);
  await page.getByLabel("搜索项目", { exact: true }).fill(renamed);
  await page.getByLabel("项目排序").selectOption("name");
  await expect(page.locator(".project-card")).toHaveCount(1);
  await page.getByLabel("打开项目：" + renamed, { exact: true }).click();
  await page.getByLabel("返回上一位置", { exact: true }).click();
  await expect(page.getByLabel("搜索项目", { exact: true })).toHaveValue(
    renamed,
  );
  await expect(page.getByLabel("项目排序")).toHaveValue("name");
  await page
    .locator(".project-card")
    .getByLabel("项目操作：" + renamed, { exact: true })
    .click();
  await expect(
    page
      .locator(".project-card")
      .getByRole("group", { name: "项目操作", exact: true })
      .getByRole("button"),
  ).toHaveText(["复制链接", "回到原消息", "重命名", "归档", "删除"]);
  await page
    .getByRole("button", { name: "归档项目：" + renamed, exact: true })
    .click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "归档项目", exact: true })
    .click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
    "Runtime 暂不可用，项目没有归档或删除",
  );
  await expect(
    page.getByRole("group", { name: renamed + "的会话", exact: true }),
  ).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "取消" }).click();
  await reloadWorkspace(page);
  await directory(page);
  await expect(
    page.getByLabel("打开项目：" + renamed, { exact: true }),
  ).toBeVisible();
});

test("未发送草稿可丢弃与恢复，不创建空会话，不丢正文；归档会话独立分组", async ({
  page,
}) => {
  await page.goto("/");
  const title = "TEST 会话整理 " + Date.now();
  await create(page, title);
  const group = page.getByRole("group", {
    name: title + "的会话",
    exact: true,
  });
  await hoverProjectHeading(group);
  await group.getByLabel("新建项目对话：" + title).click();
  await (await openInput(page)).fill("保留这份未发送草稿");
  await group.getByLabel("草稿操作：对话 1").click();
  await page.getByLabel("丢弃草稿：对话 1").click();
  await expect(group.getByLabel("继续草稿：对话 1")).toHaveCount(0);
  await reloadWorkspace(page);
  await group
    .getByRole("button", { name: "已丢弃草稿 · 1", exact: true })
    .click();
  await group.getByLabel("恢复草稿：对话 1").click();
  await expect(await openInput(page)).toHaveValue("保留这份未发送草稿");
  await (await openInput(page)).press("Enter");
  await expect(page.getByRole("log", { name: "对话消息" })).toContainText(
    "已保存 · 未发送",
  );
  await expect(group.getByLabel("继续草稿：对话 1")).toBeVisible();
  // This isolated UI fixture has no Runtime. Seed an existing navigation
  // record to test archive/restore separately from first-input delivery.
  seedExistingNamedConversation(title);
  await reloadWorkspace(page);
  await expect(
    group.getByLabel("打开对话：对话 1", { exact: true }),
  ).toBeVisible();
  await group.getByLabel("对话操作：对话 1").click();
  await page.getByLabel("归档：对话 1", { exact: true }).click();
  await expect(
    group.getByLabel("打开对话：对话 1", { exact: true }),
  ).toHaveCount(0);
  await expect(
    group.getByRole("button", { name: "已归档 · 1", exact: true }),
  ).toBeVisible();
  await group.getByRole("button", { name: "已归档 · 1", exact: true }).click();
  await expect(
    group
      .locator(".archived-conversation-group")
      .getByLabel("打开对话：对话 1", { exact: true }),
  ).toBeVisible();
  await group.getByLabel("对话操作：对话 1").click();
  await page.getByLabel("恢复：对话 1", { exact: true }).click();
  await expect(
    group
      .locator(".archived-conversation-group")
      .getByLabel("打开对话：对话 1", { exact: true }),
  ).toHaveCount(0);
  await expect(
    group.getByLabel("打开对话：对话 1", { exact: true }),
  ).toBeVisible();
  await menu(page, title, "删除项目");
  await expect(
    page.getByRole("dialog", { name: "删除项目", exact: true }),
  ).toContainText("1 个会话");
  await page.getByRole("dialog").getByRole("button", { name: "取消" }).click();
});

test("短项目弹窗与错误保留：名称旁确认，键盘取消，窄窗不越界", async ({
  page,
}) => {
  await page.goto("/");
  await directory(page);
  for (const width of [1440, 760, 390]) {
    await page.setViewportSize({ width, height: 650 });
    await page.getByRole("button", { name: "创建项目", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "新建项目", exact: true });
    await expect(page.getByLabel("项目名称", { exact: true })).toBeFocused();
    await page.getByLabel("项目名称", { exact: true }).fill("新建项目错误验收");
    const bounds = (await dialog.boundingBox())!;
    expect(bounds.width).toBeLessThanOrEqual(420);
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    expect(bounds.height).toBeLessThanOrEqual(220);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "新建项目", exact: true }).click();
  await page.getByLabel("项目名称", { exact: true }).fill("失败保留");
  await page.route("**/api/platform/projects", (route) =>
    route.fulfill({ status: 409, json: { message: "测试：项目已发生变化" } }),
  );
  await page.getByRole("button", { name: "创建", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("项目已发生变化");
  await expect(page.getByLabel("项目名称", { exact: true })).toHaveValue(
    "失败保留",
  );
  await page.keyboard.press("Escape");
});

test("归档阻断时明确列出具体事项标题、执行/周期状态与上限提示，不自动取消", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const title = "TEST 归档阻断明细 " + Date.now();
  await create(page, title);
  await directory(page);
  await menu(page, title, "归档项目");

  const dialog = page.getByRole("dialog", { name: "归档项目", exact: true });
  await expect(dialog).toBeVisible();

  await page.route("**/api/platform/projects/state", (route) =>
    route.fulfill({
      status: 409,
      json: {
        code: "project_retirement_blocked",
        message:
          "项目仍有进行中或周期性的事项执行：「每日晨会纪要」（执行中 · 排队等待执行）、「每小时巡检」（已暂停（需取消安排） · 周期：每 1 小时）等。",
        details: {
          kind: "project_retirement_blocked",
          blockers: [
            {
              kind: "task_run",
              taskId: "task-blocker-1",
              taskTitle: "每日晨会纪要",
              runNumber: 2,
              scheduleId: "task_0000000000000000000000000000000000000001",
              scheduleStatus: "queued",
              threadLifecycle: "open",
              intervalSeconds: null,
              notBefore: "2026-12-16T09:30:00.000Z",
              reason: "执行中 · 排队等待执行",
            },
            {
              kind: "task_run",
              taskId: "task-blocker-2",
              taskTitle: "每小时巡检",
              runNumber: 5,
              scheduleId: "task_0000000000000000000000000000000000000002",
              scheduleStatus: "paused",
              threadLifecycle: "completed",
              intervalSeconds: 3600,
              notBefore: null,
              reason: "已暂停（需取消安排） · 周期：每 1 小时",
            },
          ],
          hasMore: true,
        },
      },
    }),
  );

  await dialog.getByRole("button", { name: "归档项目", exact: true }).click();

  const alert = dialog.getByRole("alert");
  await expect(alert).toBeVisible();
  await expect(alert).toContainText("项目仍有进行中或周期性的事项执行");
  await expect(alert).toContainText("每日晨会纪要");
  await expect(alert).toContainText("第 2 次");
  await expect(alert).toContainText("执行中 · 排队等待执行");
  await expect(alert).toContainText("每小时巡检");
  await expect(alert).toContainText("已暂停（需取消安排） · 周期：每 1 小时");
  await expect(alert).toContainText("另有更多阻断项未全部列出");
  await expect(alert).toContainText("系统不会自动取消");

  if (process.env.MORPHZ_SAVE_REVIEW_SHOTS === "1") {
    const shotDir =
      process.env.MORPHZ_TEST_SCREENSHOTS ||
      join(tmpdir(), "morphz-test-screenshots");
    mkdirSync(shotDir, { recursive: true });
    await page.screenshot({
      path: join(shotDir, "project-archive-blockers.png"),
    });
  }

  await page.unroute("**/api/platform/projects/state");
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByLabel("打开项目：" + title, { exact: true }),
  ).toBeVisible();
});

test("接入 Runtime 的真实归档与恢复不重播开屏且不推进 access_revision；删除、恢复已删除与权限刷新清场也不重播开屏", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const tracker = {
      observing: false,
      splashReappearCount: 0,
      splashPaintReappearCount: 0,
    };
    Reflect.set(window, "__morphzSplashTracker", tracker);
    const observer = new MutationObserver(() => {
      if (!tracker.observing) return;
      if (document.querySelector(".startup-splash-overlay")) {
        tracker.splashReappearCount += 1;
      }
      if (document.documentElement.dataset.startupPaint === "splash") {
        tracker.splashPaintReappearCount += 1;
      }
    });
    const attach = () => {
      if (!document.documentElement) return;
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-startup-paint"],
      });
    };
    if (document.documentElement) attach();
    else window.addEventListener("DOMContentLoaded", attach, { once: true });
  });

  const f = await platformRuntimeHostFixture();
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((done) => probe.close(() => done()));
  const origin = `http://127.0.0.1:${port}`;
  const server = createAppServer(f.store, {
    port,
    webRoot: resolve("dist/web"),
    runtime: f.runtime,
    platformWork: f.domains.work,
    workspaceChanges: f.domains.workspaceChanges,
    platformDocuments: f.domains.content,
    platformScripts: f.domains.content,
    platformReader: f.domains.reader,
    messageAttachments: f.domains.messageAttachments,
    images: f.domains.images,
    uiPackages: f.domains.uiPackages,
    cognitiveApps: f.domains.cognitiveApps,
    bookmarkDomain: f.domains.browser,
    notifications: f.domains.notifications,
    platformTaskRuns: f.domains.taskRuns(f.runtime),
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));

  try {
    await page.goto(origin);
    await waitForWorkspaceMount(page);
    await expect(
      page.getByRole("button", { name: "新建项目", exact: true }),
    ).toBeVisible();
    await expect(page.locator(".startup-splash-overlay")).toHaveCount(0);

    const client = new HttpApplicationClient(origin);
    const platform = await PlatformClient.connect(client);
    const csrfOpts = { identityGeneration: platform.boot.csrfToken };
    const title = "TEST 真实全栈归档恢复 " + Date.now();
    await create(page, title);
    await directory(page);
    await expect(
      page.getByLabel("打开项目：" + title, { exact: true }),
    ).toBeVisible();

    // 开启初次就绪后的开屏重现监测，并给当前 .app 实例打上挂载标记
    await page.evaluate(() => {
      const tracker = Reflect.get(window, "__morphzSplashTracker") as {
        observing: boolean;
        splashReappearCount: number;
        splashPaintReappearCount: number;
      };
      tracker.observing = true;
      tracker.splashReappearCount = 0;
      tracker.splashPaintReappearCount = 0;
      const appRoot = document.querySelector(".app");
      if (!appRoot) throw new Error("未找到已挂载的 .app 根节点");
      appRoot.setAttribute("data-e2e-workspace-mount", "initial");
    });
    const baseAccessRevision = readAccessRevision(f.directory);

    // 1) 真实 UI/API 归档（active -> archived）：不推进 access_revision、不卸载 .app、不重播开屏
    await page
      .locator(".project-card")
      .getByLabel("项目操作：" + title, { exact: true })
      .click();
    await page
      .getByRole("button", { name: "归档项目：" + title, exact: true })
      .click();
    const archiveResponse = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/platform/projects/state" &&
        res.request().method() === "POST" &&
        res.status() === 200,
    );
    await page
      .getByRole("dialog", { name: "归档项目", exact: true })
      .getByRole("button", { name: "归档项目", exact: true })
      .click();
    await archiveResponse;
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(
      page.getByLabel("打开项目：" + title, { exact: true }),
    ).toHaveCount(0);
    await page.getByLabel("项目范围", { exact: true }).selectOption("archived");
    await expect(
      page.getByLabel("打开项目：" + title, { exact: true }),
    ).toBeVisible();
    expect(readAccessRevision(f.directory)).toBe(baseAccessRevision);
    expect(
      await page.locator(".app").getAttribute("data-e2e-workspace-mount"),
    ).toBe("initial");

    // 2) 真实 UI/API 从已归档恢复（archived -> active）：同样不推进 access_revision、不卸载 .app、不重播开屏
    await page
      .locator(".project-card")
      .getByLabel("项目操作：" + title, { exact: true })
      .click();
    await page
      .getByRole("button", { name: "恢复项目：" + title, exact: true })
      .click();
    const restoreArchivedResponse = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/platform/projects/state" &&
        res.request().method() === "POST" &&
        res.status() === 200,
    );
    await page
      .getByRole("dialog", { name: "恢复项目", exact: true })
      .getByRole("button", { name: "恢复项目", exact: true })
      .click();
    await restoreArchivedResponse;
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByLabel("项目范围", { exact: true }).selectOption("active");
    await expect(
      page.getByLabel("打开项目：" + title, { exact: true }),
    ).toBeVisible();
    expect(readAccessRevision(f.directory)).toBe(baseAccessRevision);
    expect(
      await page.locator(".app").getAttribute("data-e2e-workspace-mount"),
    ).toBe("initial");

    // 3) 真实 UI/API 删除（active -> deleted）：必须推进 access_revision 并清场重挂载 .app，但绝不重播开屏
    await page
      .locator(".project-card")
      .getByLabel("项目操作：" + title, { exact: true })
      .click();
    await page
      .getByRole("button", { name: "删除项目：" + title, exact: true })
      .click();
    const deleteResponse = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/platform/projects/state" &&
        res.request().method() === "POST" &&
        res.status() === 200,
    );
    const bootstrapAfterDelete = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/platform/bootstrap" &&
        res.status() === 200,
    );
    await page
      .getByRole("dialog", { name: "删除项目", exact: true })
      .getByRole("button", { name: "删除项目", exact: true })
      .click();
    await Promise.all([deleteResponse, bootstrapAfterDelete]);
    await expect(page.locator(".app")).toBeVisible();
    await expect(page.locator(".app")).not.toHaveAttribute(
      "data-e2e-workspace-mount",
      /.+/,
    );
    expect(readAccessRevision(f.directory)).toBeGreaterThan(baseAccessRevision);
    await page.getByLabel("项目范围", { exact: true }).selectOption("deleted");
    await expect(
      page.getByLabel("打开项目：" + title, { exact: true }),
    ).toBeVisible();

    // 4) 真实 UI/API 从已删除恢复（deleted -> active）：同样推进 access_revision 并清场重挂载，不重播开屏
    const accessBeforeRestoreDeleted = readAccessRevision(f.directory);
    await page.evaluate(() => {
      document
        .querySelector(".app")!
        .setAttribute("data-e2e-workspace-mount", "before-restore-deleted");
    });
    await page
      .locator(".project-card")
      .getByLabel("恢复项目：" + title, { exact: true })
      .click();
    const restoreDeletedResponse = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/platform/projects/state" &&
        res.request().method() === "POST" &&
        res.status() === 200,
    );
    const bootstrapAfterRestoreDeleted = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/platform/bootstrap" &&
        res.status() === 200,
    );
    await page
      .getByRole("dialog", { name: "恢复项目", exact: true })
      .getByRole("button", { name: "恢复项目", exact: true })
      .click();
    await Promise.all([restoreDeletedResponse, bootstrapAfterRestoreDeleted]);
    await expect(page.locator(".app")).toBeVisible();
    await expect(page.locator(".app")).not.toHaveAttribute(
      "data-e2e-workspace-mount",
      /.+/,
    );
    expect(readAccessRevision(f.directory)).toBeGreaterThan(
      accessBeforeRestoreDeleted,
    );
    await page.getByLabel("项目范围", { exact: true }).selectOption("active");
    await expect(
      page.getByLabel("打开项目：" + title, { exact: true }),
    ).toBeVisible();

    // 5) 真实 access_revision 刷新（collaborators.create & collaborators.revoke）触发清场重挂载而不重播开屏
    const accessBeforeCollab = readAccessRevision(f.directory);
    await page.evaluate(() => {
      document
        .querySelector(".app")!
        .setAttribute("data-e2e-workspace-mount", "before-collab");
    });
    const collabName = "E2E 协作者 " + Date.now();
    const refreshAfterCollabCreate = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/platform/bootstrap" &&
        res.status() === 200,
    );
    const createdCollab = (await client.call(
      "collaborators.create",
      { name: collabName, kind: "agent" },
      csrfOpts,
    )) as { collaborator: { id: string } };
    await refreshAfterCollabCreate;
    await expect(page.locator(".app")).toBeVisible();
    await expect(page.locator(".app")).not.toHaveAttribute(
      "data-e2e-workspace-mount",
      /.+/,
    );
    expect(readAccessRevision(f.directory)).toBeGreaterThan(accessBeforeCollab);

    // collaborators.revoke 仅更新 collaborators.status 与 navigation_heads.access_revision，
    // workspaceChangeVersion 不对 collaborators 表做摘要，因此带外撤销通过前台唤醒触发权威刷新。
    const accessBeforeRevoke = readAccessRevision(f.directory);
    await page.evaluate(() => {
      document
        .querySelector(".app")!
        .setAttribute("data-e2e-workspace-mount", "before-revoke");
    });
    await client.call(
      "collaborators.revoke",
      { collaboratorId: createdCollab.collaborator.id },
      csrfOpts,
    );
    expect(readAccessRevision(f.directory)).toBeGreaterThan(accessBeforeRevoke);
    const refreshAfterCollabRevoke = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/platform/bootstrap" &&
        res.status() === 200,
    );
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await refreshAfterCollabRevoke;
    await expect(page.locator(".app")).toBeVisible();
    await expect(page.locator(".app")).not.toHaveAttribute(
      "data-e2e-workspace-mount",
      /.+/,
    );

    const renamed = title + " 已复核";
    await page
      .locator(".project-card")
      .getByLabel("项目操作：" + title, { exact: true })
      .click();
    await page
      .getByRole("button", { name: "重命名项目：" + title, exact: true })
      .click();
    await page.getByLabel("项目名称", { exact: true }).fill(renamed);
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "保存", exact: true })
      .click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByLabel("搜索项目", { exact: true }).fill(renamed);
    await expect(
      page.getByLabel("打开项目：" + renamed, { exact: true }),
    ).toBeVisible();

    const trackerResult = await page.evaluate(
      () =>
        Reflect.get(window, "__morphzSplashTracker") as {
          splashReappearCount: number;
          splashPaintReappearCount: number;
        },
    );
    expect(trackerResult.splashReappearCount).toBe(0);
    expect(trackerResult.splashPaintReappearCount).toBe(0);
  } finally {
    server.closeStreams();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await f.close();
  }
});
