import { openSettings } from "./settings-helpers.js";
import { reloadWorkspace } from "./interaction-helpers.js";
import { expect, type Page, type Route } from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  PlatformClient,
  type PlatformHistory,
} from "../apps/web/src/platform-client.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import { taskRuntimeSchema } from "../packages/core/src/task-runtime.js";
import { localDay } from "../apps/web/src/task-list.js";

async function seed(page: Page) {
  const source = await PlatformClient.connect(
    new HttpApplicationClient("http://127.0.0.1:65421"),
  );
  const projectId = randomUUID();
  const prefix = `TEST 清单 ${crypto.randomUUID().slice(0, 6)}`;
  await source.createProject(prefix + " 项目", randomUUID(), projectId);
  const spaces = await source.ensurePersonalSpaces();
  const create = async (
    title: string,
    extra: {
      dueDate?: string;
      assigneeId?: string;
      execution?: "waiting" | "completed";
      dependsOnIds?: string[];
    } = {},
  ) => {
    const taskId = randomUUID();
    const { execution, ...fields } = extra;
    await source.createTask({
      commandId: randomUUID(),
      taskId,
      projectId,
      title: `${prefix} ${title}`,
      description: "合成事项，不执行外部工作",
      assigneeId: source.boot.actantId,
      ...fields,
    });
    if (execution)
      await source.reviseTask({
        commandId: randomUUID(),
        taskId,
        expectedRevision: 1,
        execution,
      });
    return taskId;
  };
  const today = localDay();
  const mine = await create("今天核对", { dueDate: today });
  await create("已逾期", { dueDate: "2020-01-01" });
  await create("稍后处理", { dueDate: "2099-01-01" });
  await create("没有日期");
  await create("已经完成", { execution: "completed" });
  const handoff = await create("等待交接");
  const agent = await create("Agent 工作", {
    assigneeId: "morphz-agent",
    dependsOnIds: [handoff],
  });
  await create("后续工作", {
    assigneeId: "morphz-agent",
    dependsOnIds: [handoff],
  });
  const execution = await mockTaskExecution(
    page,
    agent,
    () => ({
      blockers: [
        {
          taskId: handoff,
          title: `${prefix} 等待交接`,
          assigneeName: "我",
          reason: "response",
        },
      ],
    }),
    () => ({ execution: "planned" }),
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: /^事项/ })
    .click();
  await page.getByLabel("搜索事项").filter({ visible: true }).fill(prefix);
  return {
    prefix,
    mine,
    agent,
    source,
    spaces,
    projectId,
    handoff,
    runtimeReads: execution.runtimeReads,
  };
}

async function fetchRoute(route: Route) {
  try {
    return await route.fetch();
  } catch (error) {
    if (
      error instanceof Error &&
      /ECONNRESET|socket hang up/i.test(error.message)
    ) {
      return await route.fetch();
    }
    throw error;
  }
}

/** Controlled Runtime lifecycle presentation, not a model/execution success
 * fixture. Task creation, arrangement, versions and result bytes use real domains. */
async function mockTaskExecution(
  page: Page,
  taskId: string,
  view: () => unknown,
  change: () => { execution: string; resultIds?: string[] },
  runtime?: PlatformHistory["runtime"],
) {
  const messages = runtime ?? {
    ...disconnectedRuntime,
    configured: true,
    connected: true,
    messages: [],
    deliveries: [],
  };
  const transport = await mockPlatformConversation(page, () => ({
    inputs: [],
    runtime: messages,
  }));
  const runtimeReads: string[] = [];
  await page.route(/\/api\/platform\/bootstrap(?:\?.*)?$/, async (route) => {
    const response = await fetchRoute(route);
    const actual = await response.json();
    await route.fulfill({
      response,
      json: {
        ...actual,
        capabilities: { ...actual.capabilities, runtime: true },
      },
    });
  });
  await page.route(/\/api\/platform\/tasks(?:\?|\/|$)/, async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (
      route.request().method() !== "GET" ||
      pathname === "/api/platform/tasks/counts" ||
      pathname === "/api/platform/tasks/order"
    )
      return route.continue();
    const response = await fetchRoute(route);
    const data = await response.json();
    const apply = (value: unknown) => {
      if (!value || typeof value !== "object") return value;
      const record = value as Record<string, unknown>;
      if (
        record.id === taskId &&
        record.headVersion &&
        typeof record.headVersion === "object"
      ) {
        const changed = change();
        return {
          ...record,
          execution: changed.execution,
          headVersion: { ...record.headVersion, ...changed, runRequested: 1 },
        };
      }
      if (record.taskId === taskId && "runRequested" in record)
        return { ...record, ...change(), runRequested: 1 };
      return value;
    };
    await route.fulfill({
      response,
      json: Array.isArray(data) ? data.map(apply) : apply(data),
    });
  });
  await page.route(`**/api/tasks/${taskId}/runtime`, async (route) => {
    expect(route.request().method()).toBe("GET");
    runtimeReads.push(route.request().url());
    await route.fulfill({ json: taskRuntimeSchema.parse(view()) });
  });
  return { ...transport, runtimeReads };
}

test("负责人、状态、日期与搜索分开；详情返回及刷新保留工作台位置", async ({
  page,
}) => {
  const { prefix, agent, runtimeReads } = await seed(page);
  const list = page.getByLabel("事项列表", { exact: true });
  await expect(list.locator(".task-row")).toHaveCount(7, { timeout: 15_000 });
  expect(
    runtimeReads.every((url) => url.endsWith(`/api/tasks/${agent}/runtime`)),
  ).toBe(true);
  await expect(list.locator('[data-section-id="decision"]')).toContainText(
    `${prefix} 等待交接`,
  );
  await expect(list.getByRole("heading", { name: /^我的事项/ })).toBeVisible();
  await expect(list.getByRole("heading", { name: /^智能体/ })).toBeVisible();
  // Desktop opens directly into the dual-pane workbench with right detail surface visible
  await expect(page.locator(".task-detail-surface")).toBeVisible();
  await expect(list.locator(".task-due[data-overdue=true]")).toContainText(
    "2020-01-01",
  );
  await list
    .getByRole("button", { name: `打开事项：${prefix} 等待交接` })
    .click();
  await expect(
    page
      .locator(".task-inspector-panel")
      .getByRole("button", { name: "提交结果", exact: true }),
  ).toBeVisible();
  await expect(list.getByRole("checkbox", { name: /等待交接/ })).toHaveCount(0);
  await page
    .getByRole("group", { name: "事项负责人", exact: true })
    .getByRole("button", { name: "我的", exact: true })
    .click();
  await expect(list.locator(".task-row")).toHaveCount(5);
  runtimeReads.length = 0;
  await page.reload();
  await expect(list.locator(".task-row")).toHaveCount(5, { timeout: 15_000 });
  expect(runtimeReads).toHaveLength(0);
  await page
    .getByRole("group", { name: "事项负责人", exact: true })
    .getByRole("button", { name: "智能体", exact: true })
    .click();
  await expect(list.locator(".task-row")).toHaveCount(2);
  await expect(list.getByRole("checkbox")).toHaveCount(2);
  await page.getByRole("button", { name: /^筛选事项：/ }).click();
  await page
    .getByLabel("事项状态筛选")
    .filter({ visible: true })
    .selectOption("waiting");
  await page.keyboard.press("Escape");
  await expect(list.locator(".task-row")).toHaveCount(1);
  expect(runtimeReads.length).toBeGreaterThan(0);
  expect(
    runtimeReads.every((url) => url.endsWith(`/api/tasks/${agent}/runtime`)),
  ).toBe(true);
  await list
    .getByRole("button", { name: `打开事项：${prefix} Agent 工作` })
    .click();
  await page
    .locator(".task-inspector-panel")
    .getByRole("button", { name: `版本与历史：${prefix} Agent 工作` })
    .click();
  await page
    .locator(".task-breadcrumb")
    .getByRole("button", { name: "事项", exact: true })
    .click();
  await expect(
    page.getByLabel("搜索事项").filter({ visible: true }),
  ).toHaveValue(prefix);
  await expect(list.locator(".task-row")).toHaveCount(1);
  await page.reload();
  await expect(list.locator(".task-row")).toHaveCount(1, { timeout: 15_000 });
  await page.getByRole("button", { name: /^筛选事项：/ }).click();
  await expect(
    page.getByLabel("事项状态筛选").filter({ visible: true }),
  ).toHaveValue("waiting");
  await page.keyboard.press("Escape");
});

test("勾选本人事项、撤销、已完成列表均使用持久版本，不发消息且不改原草稿", async ({
  page,
}) => {
  const { prefix, mine, source } = await seed(page);
  const before = await source.navigationRuntime();
  const responsesBefore = await source.allTaskResponses(mine);
  if (!(await page.getByLabel("AI 输入内容").isVisible()))
    await page.getByRole("button", { name: /向 Morphz 输入/ }).click();
  await page.getByLabel("AI 输入内容").fill("原事项页草稿，不发送");
  await page
    .getByRole("checkbox", { name: `标记完成：${prefix} 今天核对` })
    .click();
  await expect(
    page.getByRole("checkbox", { name: `标记完成：${prefix} 今天核对` }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("status").filter({ hasText: `已完成：${prefix} 今天核对` }),
  ).toBeVisible();
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(
    page.getByRole("checkbox", { name: `标记完成：${prefix} 今天核对` }),
  ).toBeVisible();
  await page
    .getByRole("checkbox", { name: `标记完成：${prefix} 今天核对` })
    .click();
  await page.getByRole("button", { name: /^筛选事项：/ }).click();
  await page
    .getByLabel("事项状态筛选")
    .filter({ visible: true })
    .selectOption("completed");
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("checkbox", { name: `重新打开：${prefix} 今天核对` }),
  ).toBeChecked();
  await reloadWorkspace(page);
  await expect(
    page.getByRole("checkbox", { name: `重新打开：${prefix} 今天核对` }),
  ).toBeChecked();
  if (!(await page.getByLabel("AI 输入内容").isVisible()))
    await page.getByRole("button", { name: /向 Morphz 输入/ }).click();
  await expect(page.getByLabel("AI 输入内容")).toHaveValue(
    "原事项页草稿，不发送",
  );
  expect((await source.navigationRuntime()).runtime.deliveries).toEqual(
    before.runtime.deliveries,
  );
  expect(await source.allTaskResponses(mine)).toEqual(responsesBefore);
  expect((await source.taskHead(mine)).revision).toBe(4);
});

test("失败不假装完成；窄窗筛选与详情切换无溢出并捕获工作台视觉基线", async ({
  page,
}) => {
  const { prefix } = await seed(page);
  await page.route("**/api/platform/tasks/complete", (route) =>
    route.fulfill({ status: 503, json: { message: "TEST 状态写入失败" } }),
  );
  const checkbox = page.getByRole("checkbox", {
    name: `标记完成：${prefix} 今天核对`,
  });
  await checkbox.click();
  await expect(page.getByRole("alert")).toContainText("TEST 状态写入失败");
  await expect(checkbox).not.toBeChecked();
  await page.unroute("**/api/platform/tasks/complete");
  for (const width of [760, 390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const trigger = page.getByRole("button", { name: /^筛选事项：/ });
    await expect(trigger).toBeVisible();
    await trigger.click();
    const panel = page.getByRole("group", { name: "筛选事项", exact: true });
    if (width <= 480) {
      await expect(
        panel.getByLabel("事项负责人筛选").locator('option[value="agent"]'),
      ).toHaveText("智能体");
      await panel.getByLabel("事项负责人筛选").selectOption("overview");
    }
    await panel.getByLabel("事项状态筛选").selectOption("open");
    if (width <= 560) {
      await expect(panel.getByLabel("搜索事项")).toHaveValue(prefix);
    }
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    expect(
      await page
        .locator(".topbar")
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    expect(
      await page
        .locator(".task-workbench")
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
  }
  await page.setViewportSize({ width: 390, height: 800 });
  await page
    .getByRole("button", { name: `打开事项：${prefix} 今天核对`, exact: true })
    .click();
  await expect(page.locator(".task-workbench-grid")).toHaveAttribute(
    "data-mobile-detail",
    "true",
  );
  await page.screenshot({ path: "test-results/task-workbench-narrow.png" });
  await page.getByRole("button", { name: "关闭事项详情", exact: true }).click();
  await expect(page.locator(".task-workbench-grid")).toHaveAttribute(
    "data-mobile-detail",
    "false",
  );
  await page.setViewportSize({ width: 1440, height: 960 });
  await page
    .getByRole("group", { name: "事项负责人", exact: true })
    .getByRole("button", { name: "全部", exact: true })
    .click();
  await expect(page.locator(".task-detail-surface")).toBeVisible();
  await page.screenshot({ path: "test-results/task-workbench-light.png" });
  await openSettings(page, "外观");
  await page.getByRole("button", { name: "暗色", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect
    .poll(() =>
      page
        .locator(".task-stream-title-row h3")
        .first()
        .evaluate((el) => {
          const rgb = getComputedStyle(el)
            .color.match(/\d+/g)!
            .slice(0, 3)
            .map(Number);
          return rgb.every((channel) => channel > 200);
        }),
    )
    .toBe(true);
  await expect
    .poll(() =>
      page
        .locator(".task-detail-actions-row button")
        .nth(1)
        .evaluate((el) => {
          const rgb = getComputedStyle(el)
            .backgroundColor.match(/\d+/g)!
            .slice(0, 3)
            .map(Number);
          return rgb.every((channel) => channel < 90);
        }),
    )
    .toBe(true);
  await page.screenshot({ path: "test-results/task-workbench-dark.png" });
});

test("停止待确认在清单与原事项一致，刷新不冒充已停止或开放重复执行", async ({
  page,
}) => {
  const { prefix, agent } = await seed(page);
  let confirmed = false;
  const controls: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() !== "GET" &&
      new URL(request.url()).pathname === `/api/tasks/${agent}/runtime`
    )
      controls.push(request.method());
  });
  // The same formal Runtime projection controls both surfaces; this test
  // verifies presentation, not physical Runtime cancellation or its receipt.
  await mockTaskExecution(
    page,
    agent,
    () => ({
      runs: [
        {
          run: 1,
          artifactRevision: 1,
          controlRevision: 2,
          stopRequested: !confirmed,
          sourceStopped: confirmed,
          threadState: confirmed ? "cancelled" : "completed",
          record: {
            revision: 1,
            thread_id: "synthetic-stop-confirmation-thread",
            status: confirmed ? "cancelled" : "completed",
            interval_seconds: null,
          },
        },
      ],
    }),
    () => ({ execution: "planned" }),
  );
  await reloadWorkspace(page);
  await page
    .getByRole("group", { name: "事项负责人", exact: true })
    .getByRole("button", { name: "智能体", exact: true })
    .click();
  await page.getByRole("button", { name: /^筛选事项：/ }).click();
  await page
    .getByLabel("事项状态筛选")
    .filter({ visible: true })
    .selectOption("all");
  await page.keyboard.press("Escape");
  const row = page.locator(`[data-task-id="${agent}"]`);
  await expect(row).toContainText("停止待确认");
  await expect(row).not.toContainText("已停止");
  await row
    .getByRole("button", { name: `打开事项：${prefix} Agent 工作` })
    .click();
  const inspector = page.locator(".task-inspector-panel");
  await expect(
    inspector.getByRole("button", { name: "停止待确认", exact: true }),
  ).toBeDisabled();
  await expect(
    inspector.getByRole("button", { name: "开始执行", exact: true }),
  ).toHaveCount(0);
  await inspector
    .getByRole("button", { name: `版本与历史：${prefix} Agent 工作` })
    .click();
  const panel = page.getByRole("region", {
    name: "实际执行与回应",
    exact: true,
  });
  await expect(panel.getByRole("status")).toContainText("停止待确认");
  await expect(panel).toContainText("已请求停止，等待执行结果确认。");
  await expect(
    panel.getByRole("button", { name: "停止待确认", exact: true }),
  ).toBeDisabled();
  await page.reload();
  await expect(panel.getByRole("status")).toContainText("停止待确认");
  await expect(panel).not.toContainText("已停止");
  expect(controls).toEqual([]);
  confirmed = true;
  await page.reload();
  await expect(panel.getByRole("status")).toContainText("已停止");
  await expect(panel).not.toContainText("停止待确认");
  await expect(
    panel.getByRole("button", { name: "重新执行", exact: true }),
  ).toBeEnabled();
  expect(controls).toEqual([]);
});

test("等待明确指向前置事项；失败与未完成交付不混入等待；成果直达且不默认重新执行", async ({
  page,
}) => {
  const { prefix, agent, source, projectId, handoff } = await seed(page);
  const objectId = randomUUID();
  await source.createDocument({
    commandId: randomUUID(),
    objectId,
    projectId,
    title: `${prefix} 真实保存的结果`,
    markdown: "合成回归成果正文",
  });
  const resultId = (
    await source.resolveContent({
      appId: "morphz.objects",
      appObjectId: objectId,
    })
  ).id;
  let phase: "waiting" | "failed" | "ended" | "done" = "waiting";
  await mockTaskExecution(
    page,
    agent,
    () => ({
      error: "",
      blockers:
        phase === "waiting"
          ? [
              {
                taskId: handoff,
                title: `${prefix} 等待交接`,
                assigneeName: "我",
                reason: "response",
              },
            ]
          : [],
      runs:
        phase === "waiting"
          ? []
          : [
              {
                run: 1,
                artifactRevision: 1,
                controlRevision: 1,
                threadState: phase === "failed" ? "failed" : "completed",
                record: {
                  revision: 1,
                  thread_id: "synthetic-status-thread",
                  status: "completed",
                  interval_seconds: null,
                },
              },
            ],
    }),
    () => ({
      execution: phase === "done" ? "completed" : "planned",
      resultIds: phase === "done" || phase === "ended" ? [resultId] : [],
    }),
  );
  // seed() already opened the real list with this same waiting dependency.
  await page
    .getByRole("group", { name: "事项负责人", exact: true })
    .getByRole("button", { name: "智能体", exact: true })
    .click();
  await page.getByRole("button", { name: /^筛选事项：/ }).click();
  await page
    .getByLabel("事项状态筛选")
    .filter({ visible: true })
    .selectOption("all");
  await page.keyboard.press("Escape");
  const row = page.locator(`[data-task-id="${agent}"]`);
  await expect(row).toContainText(`等我提交结果：${prefix} 等待交接`);
  await expect(page.locator('[data-section-id="agent"]')).toContainText(
    `${prefix} Agent 工作`,
  );
  await row
    .getByRole("button", { name: `打开事项：${prefix} Agent 工作` })
    .click();
  const inspector = page.locator(".task-inspector-panel");
  await inspector
    .getByRole("button", { name: `${prefix} 等待交接`, exact: true })
    .click();
  await expect(inspector.locator(".task-detail-title")).toHaveText(
    `${prefix} 等待交接`,
  );
  await expect(
    inspector.getByRole("button", { name: "提交结果", exact: true }),
  ).toBeVisible();
  await inspector
    .getByRole("button", { name: `${prefix} Agent 工作`, exact: true })
    .click();
  await expect(inspector.locator(".task-detail-title")).toHaveText(
    `${prefix} Agent 工作`,
  );
  phase = "failed";
  await reloadWorkspace(page);
  await expect(page.locator('[data-section-id="agent"]')).toContainText(
    `${prefix} Agent 工作`,
  );
  await row
    .getByRole("button", { name: `打开事项：${prefix} Agent 工作` })
    .click();
  await expect(
    inspector.getByRole("button", { name: "重试", exact: true }),
  ).toBeEnabled();
  await inspector
    .getByRole("button", { name: `版本与历史：${prefix} Agent 工作` })
    .click();
  await expect(
    page
      .getByRole("region", { name: "实际执行与回应", exact: true })
      .getByRole("button", { name: "重试", exact: true }),
  ).toBeVisible();
  await page
    .locator(".task-breadcrumb")
    .getByRole("button", { name: "事项", exact: true })
    .click();
  phase = "ended";
  await reloadWorkspace(page);
  await expect(row).toContainText("已运行 · 待确认");
  await expect(page.locator('[data-section-id="agent"]')).toContainText(
    `${prefix} Agent 工作`,
  );
  await row
    .getByRole("button", { name: `打开事项：${prefix} Agent 工作` })
    .click();
  await expect(
    inspector.getByRole("button", { name: `${prefix} 真实保存的结果`, exact: true }),
  ).toBeVisible();
  phase = "done";
  await reloadWorkspace(page);
  const completedDrawer = page.locator('section[aria-label="已完成事项"]');
  await expect(completedDrawer).toContainText(`${prefix} Agent 工作`);
  await expect(
    row.getByRole("button", { name: "重新执行", exact: true }),
  ).toHaveCount(0);
  await row
    .getByRole("button", { name: `打开事项：${prefix} Agent 工作` })
    .click();
  await inspector
    .getByRole("button", { name: `版本与历史：${prefix} Agent 工作` })
    .click();
  await page
    .getByRole("button", {
      name: `更多操作：${prefix} Agent 工作`,
      exact: true,
    })
    .click();
  await expect(
    page
      .getByRole("group", { name: "事项操作", exact: true })
      .getByRole("button", { name: "重新执行", exact: true }),
  ).toBeEnabled();
  await page.keyboard.press("Escape");
  await page
    .locator(".task-breadcrumb")
    .getByRole("button", { name: "事项", exact: true })
    .click();
  await row
    .getByRole("button", { name: `打开事项：${prefix} Agent 工作` })
    .click();
  await inspector
    .getByRole("button", { name: `${prefix} 真实保存的结果`, exact: true })
    .click();
  await expect(
    page.getByText("合成回归成果正文", { exact: true }),
  ).toBeVisible();
});

test("Agent 待确认卡片保留系统边界与停止控制，打开记录不自动授权", async ({
  page,
}) => {
  const { prefix, agent, projectId } = await seed(page);
  const approval = {
    status: "pending_human" as const,
    requested_at: "2026-09-13T00:00:00Z",
    fingerprint: "b".repeat(64),
    request: {
      approval_id: "task-approval",
      session_id: "task-session",
      context_id: "task-context",
      root_turn_id: "task-root",
      thread_id: "task-thread",
      justification: "读取合成测试素材",
      action: {
        kind: "tool_operation",
        tool: "read_file",
        target: "/fixture/material.txt",
      },
      requested: { network: false, read_roots: ["/fixture"], write_roots: [] },
    },
  };
  await mockTaskExecution(
    page,
    agent,
    () => ({
      approvalCount: 1,
      runs: [
        {
          run: 1,
          artifactRevision: 1,
          controlRevision: 1,
          threadState: "open",
          record: {
            revision: 1,
            thread_id: "task-thread",
            status: "dispatched",
            interval_seconds: null,
          },
        },
      ],
    }),
    () => ({ execution: "active" }),
    {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      attention: {
        available: true,
        approvals: [
          {
            scope: {
              projectId,
              artifactId: agent,
              threadId: "task-thread",
            },
            approval,
          },
        ],
      },
    },
  );
  let decisions = 0;
  await page.route("**/api/executions?*", async (route) => {
    expect(new URL(route.request().url()).searchParams.get("threadId")).toBe(
      "task-thread",
    );
    expect(new URL(route.request().url()).searchParams.get("artifactId")).toBe(
      agent,
    );
    await route.fulfill({
      json: { jobs: [], approvals: [approval], limit: 100 },
    });
  });
  await page.route("**/api/executions/control", async (route) => {
    decisions++;
    await route.fulfill({ status: 500 });
  });
  await page.reload();
  await page
    .getByRole("group", { name: "事项负责人", exact: true })
    .getByRole("button", { name: "智能体", exact: true })
    .click();
  const row = page.locator(`[data-task-id="${agent}"]`);
  await expect(page.locator(".task-workbench")).not.toContainText("等待你的确认");
  await expect(
    page.locator(".task-workbench").getByRole("button", { name: /处理确认/ }),
  ).toHaveCount(0);
  await expect(page.locator('[data-section-id="agent"]')).toContainText(
    `${prefix} Agent 工作`,
  );
  await row
    .getByRole("button", { name: `打开事项：${prefix} Agent 工作`, exact: true })
    .click();
  const inspector = page.locator(".task-inspector-panel");
  await expect(
    inspector.getByRole("button", { name: "停止执行", exact: true }),
  ).toBeEnabled();
  await expect(
    inspector.getByRole("button", { name: "开始执行", exact: true }),
  ).toHaveCount(0);
  const liveTraceBtn = inspector.getByRole("button", {
    name: "查看执行记录",
    exact: true,
  });
  await expect(liveTraceBtn).toHaveAttribute("data-live", "true");
  await expect(liveTraceBtn).toContainText("执行中");
  await liveTraceBtn.click();
  await expect(inspector.locator(".task-trace-live-step")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "仅允许这一次", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("读取合成测试素材", { exact: true }),
  ).toBeVisible();
  expect(decisions).toBe(0);
});

test("失败执行保留记录和重试，重试请求失败不伪装成功；终态记录不依赖活动列表", async ({
  page,
}) => {
  const { prefix, agent } = await seed(page);
  const calls: unknown[] = [];
  await mockTaskExecution(
    page,
    agent,
    () => ({
      error: "",
      runs: [
        {
          run: 1,
          artifactRevision: 1,
          record: {
            revision: 1,
            thread_id: "failed-task-thread",
            status: "dispatched",
            interval_seconds: null,
          },
          controlRevision: 1,
          threadState: "failed",
        },
      ],
    }),
    () => ({ execution: "planned" }),
  );
  await page.route("**/api/executions?*", async (route) => {
    expect(new URL(route.request().url()).searchParams.get("threadId")).toBe(
      "failed-task-thread",
    );
    await route.fulfill({
      json: {
        jobs: [
          {
            id: "failed-job",
            revision: 2,
            thread_id: "failed-task-thread",
            session_id: "test-session",
            context_id: "test-context",
            tool_name: "test-read",
            target_id: "测试",
            status: "failed",
            created_at: "2026-09-13T00:00:00Z",
            updated_at: "2026-09-13T00:00:01Z",
            error: "测试资料不存在",
            request: {},
          },
        ],
        approvals: [],
        limit: 100,
      },
    });
  });
  await page.route("**/api/platform/tasks/run-request", async (route) => {
    calls.push(route.request().postDataJSON());
    await route.fulfill({ status: 503, json: { message: "模拟重试连接中断" } });
  });
  await page.reload();
  await page
    .getByRole("group", { name: "事项负责人", exact: true })
    .getByRole("button", { name: "智能体", exact: true })
    .click();
  await page
    .getByRole("button", {
      name: `打开事项：${prefix} Agent 工作`,
      exact: true,
    })
    .click();
  await page
    .locator(".task-inspector-panel")
    .getByRole("button", { name: `版本与历史：${prefix} Agent 工作`, exact: true })
    .click();
  const retry = page
    .getByRole("region", { name: "实际执行与回应", exact: true })
    .getByRole("button", { name: "重试", exact: true });
  await expect(retry).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "执行记录", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", {
      name: `更多操作：${prefix} Agent 工作`,
      exact: true,
    })
    .click();
  await page.getByRole("button", { name: "执行记录", exact: true }).click();
  const records = page.getByRole("dialog", { name: "执行记录", exact: true });
  await expect(records.getByText("本次执行", { exact: true })).toBeVisible();
  await expect(records.getByText(/本次执行 · 最近/)).toHaveCount(0);
  await expect(records.getByText("测试资料不存在", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await retry.click();
  await expect(
    page.getByRole("alert").filter({ hasText: "模拟重试连接中断" }),
  ).toBeVisible();
  expect(calls).toMatchObject([
    {
      taskId: agent,
      expectedRevision: 1,
    },
  ]);
  await expect(
    page.getByRole("status").filter({ hasText: "执行失败" }),
  ).toBeVisible();
});

test("右栏就地编辑与延后/恢复、修改项目与负责人不复制事项；搜索聚焦不被回执抢走焦点", async ({
  page,
}) => {
  const { prefix, mine, source, spaces } = await seed(page);
  await page
    .getByRole("group", { name: "事项负责人", exact: true })
    .getByRole("button", { name: "全部", exact: true })
    .click();
  await page.getByRole("button", { name: /^筛选事项：/ }).click();
  await page
    .getByLabel("事项状态筛选")
    .filter({ visible: true })
    .selectOption("all");
  await page.keyboard.press("Escape");

  const row = page.locator(`.task-row[data-task-id="${mine}"]`);
  const before = await source.navigationRuntime();
  const tasksBefore = await source.allTasks({ owner: "all" });
  const inspector = page.locator(".task-inspector-panel");
  await row
    .getByRole("button", { name: `打开事项：${prefix} 今天核对`, exact: true })
    .click();
  await expect(page.getByLabel("优先级", { exact: true })).toHaveCount(0);

  await inspector
    .getByRole("button", { name: "明天再处理", exact: true })
    .click();
  await expect
    .poll(async () => (await source.taskHead(mine)).snoozeUntil ?? null)
    .not.toBeNull();
  await inspector
    .getByRole("button", { name: "恢复到今天", exact: true })
    .click();
  await expect
    .poll(async () => (await source.taskHead(mine)).snoozeUntil ?? null)
    .toBeNull();

  await inspector.getByLabel("详情页截止日期", { exact: true }).fill("2099-09-16");
  await inspector
    .getByLabel("详情页截止日期", { exact: true })
    .dispatchEvent("change");
  await expect(row.locator(".task-due")).toHaveText("2099-09-16");

  const inbox = spaces.inboxId;
  await inspector
    .getByLabel("详情页所属项目", { exact: true })
    .selectOption(inbox);
  await expect(
    inspector.getByLabel("详情页所属项目", { exact: true }),
  ).toHaveValue(inbox);

  await inspector
    .getByLabel("详情页负责人", { exact: true })
    .selectOption("morphz-agent");
  await expect(
    inspector.getByRole("button", { name: "开始执行", exact: true }),
  ).toBeVisible();
  await expect(
    page.locator('[data-section-id="agent"]').locator(`[data-task-id="${mine}"]`),
  ).toBeVisible();
  expect((await source.navigationRuntime()).runtime.deliveries).toEqual(
    before.runtime.deliveries,
  );
  expect(
    (await source.allTasks({ owner: "all" })).map((t) => t.id).sort(),
  ).toEqual(tasksBefore.map((t) => t.id).sort());
  expect((await source.taskVersion(mine)).runRequested).toBe(0);

  await inspector
    .getByLabel("详情页负责人", { exact: true })
    .selectOption(source.boot.actantId);
  await reloadWorkspace(page);
  await expect(page.getByLabel("优先级", { exact: true })).toHaveCount(0);
  expect((await source.taskHead(mine)).dueDate).toBe("2099-09-16");

  await row
    .getByRole("button", { name: `打开事项：${prefix} 今天核对`, exact: true })
    .click();
  const search = page.getByLabel("搜索事项").filter({ visible: true });
  await search.click();
  const editedQuery = `${prefix} `;
  await search.fill(editedQuery);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue(editedQuery);
});
