import { randomUUID } from "node:crypto";
import { reloadWorkspace } from "./interaction-helpers.js";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import { localDay } from "../apps/web/src/task-list.js";

async function seedTasks() {
  const source = await PlatformClient.connect(
    new HttpApplicationClient("http://127.0.0.1:65421"),
  );
  const suffix = randomUUID().slice(0, 8);
  const prefix = `TEST 正式事项 ${suffix}`;
  const projectId = randomUUID();
  await source.createProject(`${prefix} 项目`, randomUUID(), projectId);
  const create = async (label: string, dueDate?: string) => {
    const taskId = randomUUID();
    await source.createTask({
      commandId: randomUUID(),
      taskId,
      projectId,
      title: `${prefix} ${label}`,
      assigneeId: source.boot.actantId,
      ...(dueDate ? { dueDate } : {}),
    });
    return taskId;
  };
  const todayId = await create("今天", localDay());
  await create("逾期", "2020-01-01");
  await create("之后", "2099-01-01");
  await create("无日期");
  return { source, prefix, projectId, todayId };
}

async function openTaskList(
  page: import("@playwright/test").Page,
  prefix: string,
) {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: /^事项/ })
    .click();
  await page.getByLabel("搜索事项").filter({ visible: true }).fill(prefix);
  return page.getByLabel("事项列表", { exact: true });
}

test("正式 Platform 事项按单页分层展示，完成、撤销及刷新使用同一持久版本", async ({
  page,
}) => {
  const { source, prefix, projectId, todayId } = await seedTasks();
  const list = await openTaskList(page, prefix);
  await expect(list.locator(".task-row")).toHaveCount(4, {
    timeout: 15_000,
  });
  await expect(list.getByRole("heading", { name: /^我的事项/ })).toBeVisible();
  // Urgent today/overdue tasks sort before undated tasks
  const titles = await list.locator(".task-row h3").allTextContents();
  expect(titles.indexOf(`${prefix} 逾期`)).toBeLessThan(
    titles.indexOf(`${prefix} 无日期`),
  );

  await page.getByRole("button", { name: /^筛选事项：/ }).click();
  await page
    .getByLabel("事项项目筛选")
    .filter({ visible: true })
    .selectOption(projectId);
  await page.keyboard.press("Escape");
  const checkbox = list.getByRole("checkbox", {
    name: `标记完成：${prefix} 今天`,
  });
  await checkbox.click();
  await expect(
    page.getByRole("status").filter({ hasText: `已完成：${prefix} 今天` }),
  ).toBeVisible();
  expect((await source.taskHead(todayId)).execution).toBe("completed");
  await page.getByRole("status").getByRole("button", { name: "撤销" }).click();
  await expect(checkbox).toBeVisible();
  expect((await source.taskHead(todayId)).execution).toBe("planned");
  await checkbox.click();
  await page.getByRole("button", { name: /^筛选事项：/ }).click();
  await page
    .getByLabel("事项状态筛选")
    .filter({ visible: true })
    .selectOption("completed");
  await page.keyboard.press("Escape");
  await expect(
    list.getByRole("checkbox", { name: `重新打开：${prefix} 今天` }),
  ).toBeChecked();
  await reloadWorkspace(page);
  await expect(
    list.getByRole("checkbox", { name: `重新打开：${prefix} 今天` }),
  ).toBeChecked();
  await page.getByRole("button", { name: /^筛选事项：/ }).click();
  await expect(
    page.getByLabel("事项状态筛选").filter({ visible: true }),
  ).toHaveValue("completed");
  await page.keyboard.press("Escape");
  expect((await source.taskHead(todayId)).revision).toBe(4);
});

test("正式事项写入失败不伪装完成，也不改变 Platform 原件", async ({ page }) => {
  const { source, prefix, todayId } = await seedTasks();
  const list = await openTaskList(page, prefix);
  await page.route("**/api/platform/tasks/complete", (route) =>
    route.fulfill({ status: 503, json: { message: "TEST 状态写入失败" } }),
  );
  const checkbox = list.getByRole("checkbox", {
    name: `标记完成：${prefix} 今天`,
  });
  await checkbox.click();
  await expect(page.getByRole("alert")).toContainText("TEST 状态写入失败");
  await expect(checkbox).not.toBeChecked();
  expect((await source.taskHead(todayId)).execution).toBe("planned");
  await page.unroute("**/api/platform/tasks/complete");
  await checkbox.click();
  await expect(
    page.getByRole("status").filter({ hasText: `已完成：${prefix} 今天` }),
  ).toBeVisible();
  expect((await source.taskHead(todayId)).execution).toBe("completed");
});

test("搜索与负责人切换不丢快速委派草稿，清除搜索重新露出命中项", async ({
  page,
}) => {
  const { prefix } = await seedTasks();
  const list = await openTaskList(page, prefix);
  const draft = list.getByLabel("快速新建事项标题");
  await draft.fill("这一条还没写完");
  await draft.press("Escape");
  await expect(draft).toHaveValue("这一条还没写完");
  await list
    .getByRole("group", { name: "快捷指派对象", exact: true })
    .getByRole("button", { name: "智能体", exact: true })
    .click();
  const search = page.getByRole("textbox", { name: "搜索事项" });
  await search.fill(prefix + " 今天");
  await expect(list.locator(".task-row")).toHaveCount(1);
  await expect(list.locator(".task-stream-meta")).not.toContainText("待处理");
  await page
    .getByRole("group", { name: "事项负责人", exact: true })
    .getByRole("button", { name: "智能体", exact: true })
    .click();
  await expect(list.locator(".task-row")).toHaveCount(0);
  await page
    .getByRole("group", { name: "事项负责人", exact: true })
    .getByRole("button", { name: "全部", exact: true })
    .click();
  await page.getByRole("button", { name: "清除事项搜索" }).click();
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
  await expect(draft).toHaveValue("这一条还没写完");
});

test("单页四层流、分栏详情、协作留言、完成回推、驳回改道、验收与底部折叠闭环", async ({
  page,
}) => {
  const source = await PlatformClient.connect(
    new HttpApplicationClient("http://127.0.0.1:65421"),
  );
  const suffix = randomUUID().slice(0, 8);
  const prefix = `TEST 协同 ${suffix}`;
  const projectId = randomUUID();
  await source.createProject(`${prefix} 项目`, randomUUID(), projectId);

  const humanTaskId = randomUUID();
  await source.createTask({
    commandId: randomUUID(),
    taskId: humanTaskId,
    projectId,
    title: `${prefix} 核对窗口`,
    assigneeId: source.boot.actantId,
  });
  const redirectTaskId = randomUUID();
  await source.createTask({
    commandId: randomUUID(),
    taskId: redirectTaskId,
    projectId,
    title: `${prefix} 人工整理改道`,
    assigneeId: source.boot.actantId,
  });
  const agentTaskId = randomUUID();
  await source.createTask({
    commandId: randomUUID(),
    taskId: agentTaskId,
    projectId,
    title: `${prefix} 自动巡检报告`,
    assigneeId: "morphz-agent",
    dependsOnIds: [humanTaskId],
  });
  const acceptReviewId = randomUUID();
  await source.createTask({
    commandId: randomUUID(),
    taskId: acceptReviewId,
    projectId,
    title: `${prefix} 待验收通过报告`,
    assigneeId: "morphz-agent",
  });
  const rejectReviewId = randomUUID();
  await source.createTask({
    commandId: randomUUID(),
    taskId: rejectReviewId,
    projectId,
    title: `${prefix} 待打回修改报告`,
    assigneeId: "morphz-agent",
  });

  const reviewedIds = new Set<string>();
  await page.route("**/api/platform/tasks?*", async (route) => {
    const response = await route.fetch();
    const json = (await response.json()) as Array<{
      id: string;
      delivery?: string;
      headVersion: {
        delivery?: string;
        runRequested?: number;
        latestRun?: unknown;
      };
    }>;
    for (const row of json) {
      if (
        (row.id === acceptReviewId || row.id === rejectReviewId) &&
        !reviewedIds.has(row.id)
      ) {
        row.delivery = "ready";
        row.headVersion.delivery = "ready";
      }
      if (row.id === agentTaskId) {
        row.headVersion.runRequested = 1;
        row.headVersion.latestRun = {
          runNumber: 1,
          taskRevision: 1,
          threadId: "trace-mock-thread",
          scheduleId: "sched-mock",
          scheduleStatus: "dispatched",
          threadStatus: "completed",
          paused: false,
          sourceStopped: false,
          stopRequested: false,
          controlPending: null,
          bridgeError: "",
          intervalSeconds: null,
          hasSourceWatch: false,
        };
      }
    }
    await route.fulfill({ response, json });
  });
  await page.route(
    `**/api/platform/tasks/${agentTaskId}/runtime`,
    async (route) => {
      await route.fulfill({
        json: {
          error: "",
          approvalCount: 0,
          blockers: [],
          runs: [
            {
              run: 1,
              artifactRevision: 1,
              record: {
                id: "sched-mock",
                revision: 1,
                thread_id: "trace-mock-thread",
                status: "dispatched",
                interval_seconds: null,
              },
              error: "",
              paused: false,
              sourceStopped: false,
              controlRevision: 1,
              hasSourceWatch: false,
              controlPending: null,
              stopRequested: false,
              threadState: "completed",
            },
          ],
        },
      });
    },
  );
  await page.route("**/api/executions?*", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("artifactId") !== agentTaskId) {
      await route.fulfill({
        json: { jobs: [], approvals: [], limit: 100 },
      });
      return;
    }
    const threadId = url.searchParams.get("threadId") ?? "trace-mock-thread-8";
    await route.fulfill({
      json: {
        jobs: [
          {
            id: `trace-job-${threadId}`,
            revision: 1,
            thread_id: threadId,
            session_id: "test-session",
            context_id: "test-context",
            tool_name: "host_morphz",
            target_id: "发送动态回复",
            status: "succeeded",
            created_at: "2026-12-13T03:35:08Z",
            updated_at: "2026-12-13T03:35:09Z",
          },
        ],
        approvals: [],
        limit: 100,
      },
    });
  });
  page.on("response", (res) => {
    if (res.url().endsWith("/api/platform/tasks/review") && res.ok()) {
      const body = res.request().postDataJSON() as { taskId?: string };
      if (body?.taskId) reviewedIds.add(body.taskId);
    }
  });

  const list = await openTaskList(page, prefix);
  // Workbench displays all 3 collaboration sections & permanent right-hand detail surface on ONE page
  await expect(list.locator('[data-section-id="decision"]')).toContainText(
    `${prefix} 待验收通过报告`,
  );
  await expect(list.locator('[data-section-id="decision"]')).toContainText(
    `${prefix} 核对窗口`,
  );
  await expect(list.locator('[data-section-id="mine"]')).toContainText(
    `${prefix} 人工整理改道`,
  );
  await expect(list.locator('[data-section-id="agent"]')).toContainText(
    `${prefix} 自动巡检报告`,
  );

  // Desktop opens with right-pane detail already populated for a decision task
  const inspector = page.locator(".task-inspector-panel");
  await expect(inspector).toBeVisible();
  await list
    .locator('[data-section-id="decision"]')
    .getByRole("button", { name: `打开事项：${prefix} 待验收通过报告`, exact: true })
    .click();
  await expect(inspector.locator(".task-detail-title")).toHaveText(
    `${prefix} 待验收通过报告`,
  );

  // Topbar focus switcher ("我的" vs "智能体" vs "全部") works cleanly
  await page
    .getByRole("group", { name: "事项负责人", exact: true })
    .getByRole("button", { name: "我的", exact: true })
    .click();
  await expect(list.locator(`[data-task-id="${agentTaskId}"]`)).toHaveCount(0);
  await page
    .getByRole("group", { name: "事项负责人", exact: true })
    .getByRole("button", { name: "全部", exact: true })
    .click();
  await expect(list.locator(`[data-task-id="${agentTaskId}"]`)).toBeVisible();

  // Keyboard J / K moves active selection cleanly across items
  await list.focus();
  await list.press("j");
  await expect(inspector.locator(".task-detail-title")).toHaveText(
    `${prefix} 待打回修改报告`,
  );
  await list.press("k");
  await expect(inspector.locator(".task-detail-title")).toHaveText(
    `${prefix} 待验收通过报告`,
  );

  // 通过 -> moves out of review into bottom 已完成 drawer & persists delivery='accepted'
  await list
    .getByRole("button", {
      name: `打开事项：${prefix} 待验收通过报告`,
      exact: true,
    })
    .click();
  await expect(inspector).toContainText("待验收");
  await inspector.getByRole("button", { name: "通过", exact: true }).click();
  const completedDrawer = list.locator(
    'section[aria-label="已完成事项"]',
  );
  const completedToggle = list.getByRole("button", { name: /^已完成/ });
  await expect(completedToggle).toBeVisible();
  await completedToggle.click();
  await expect(
    completedDrawer.locator(`[data-task-id="${acceptReviewId}"]`),
  ).toBeVisible();
  const acceptedHead = await source.taskHead(acceptReviewId);
  expect(acceptedHead.execution).toBe("completed");
  expect(acceptedHead.headVersion.delivery).toBe("accepted");

  // 退回修改 -> submits critique & commits review_reject in SQLite
  await list
    .getByRole("button", {
      name: `打开事项：${prefix} 待打回修改报告`,
      exact: true,
    })
    .click();
  await inspector.getByRole("button", { name: "退回修改", exact: true }).click();
  await inspector.getByLabel("修改意见").fill("请补充具体耗时数据");
  await inspector.getByRole("button", { name: "确认退回", exact: true }).click();
  await expect(inspector.locator(".task-detail-timeline")).toContainText(
    "请补充具体耗时数据",
  );
  const rejectResponses = await source.allTaskResponses(rejectReviewId);
  expect(rejectResponses.some((r) => r.kind === "review_reject")).toBe(true);

  // Open humanTaskId in Detail Surface & ensure zero OS approval banners
  await list
    .getByRole("button", { name: `打开事项：${prefix} 核对窗口`, exact: true })
    .click();
  await expect(inspector.locator(".task-detail-title")).toHaveText(
    `${prefix} 核对窗口`,
  );
  await expect(list.getByText(/处理确认/)).toHaveCount(0);

  // Comment inside matter (ordinary comment must not display a milestone badge)
  await inspector.getByLabel("事项留言输入").fill("先记录一条事项内补充留言");
  await inspector.getByRole("button", { name: "发送事项留言" }).click();
  await expect(inspector.locator(".task-detail-timeline")).toContainText(
    "先记录一条事项内补充留言",
  );
  await expect(
    inspector
      .locator('.task-detail-event[data-response-kind="comment"]')
      .locator(".task-detail-event-meta")
      .getByText("留言", { exact: true }),
  ).toHaveCount(0);

  // Test snooze ("明天再处理") -> folds into bottom 已延后 drawer
  await inspector.getByRole("button", { name: "明天再处理", exact: true }).click();
  const snoozedDrawer = list.locator('section[aria-label="已延后事项"]');
  const snoozedToggle = list.getByRole("button", { name: /^已延后/ });
  await expect(snoozedToggle).toBeVisible();
  await snoozedToggle.click();
  await expect(
    snoozedDrawer.locator(`[data-task-id="${humanTaskId}"]`),
  ).toBeVisible();

  // Complete with result ("提交结果")
  await snoozedDrawer
    .getByRole("button", { name: `打开事项：${prefix} 核对窗口`, exact: true })
    .click();
  await expect(inspector.getByRole("button", { name: "驳回", exact: true })).toBeVisible();
  await inspector.getByRole("button", { name: "提交结果", exact: true }).click();
  await inspector.getByLabel("结果说明").fill("确认今晚 22:00 发布");
  await inspector.getByRole("button", { name: "确认提交", exact: true }).click();
  await expect(inspector.locator(".task-detail-timeline")).toContainText(
    "确认今晚 22:00 发布",
  );

  // Redirect human task to Agent ("转交智能体") -> moves from 我的事项 into 智能体 on the SAME page
  // and shows "已转交" (NOT "已驳回") in the timeline!
  await list
    .getByRole("button", { name: `打开事项：${prefix} 人工整理改道`, exact: true })
    .click();
  await inspector.getByRole("button", { name: "转交智能体", exact: true }).click();
  await inspector.getByLabel("转交说明").fill("改由智能体脚本自动生成");
  await inspector.getByRole("button", { name: "确认转交", exact: true }).click();
  await expect(
    list.locator('[data-section-id="agent"]').locator(`[data-task-id="${redirectTaskId}"]`),
  ).toBeVisible();
  await expect(inspector.locator(".task-detail-timeline")).toContainText(
    "已转交",
  );
  await expect(inspector.locator(".task-detail-timeline")).not.toContainText(
    "已驳回",
  );

  // Switch between "详情" and "执行过程" (Mode B inline panel) inside inspector
  const multiRuns = Array.from({ length: 8 }, (_, idx) => {
    const runNumber = 8 - idx;
    return {
      runNumber,
      taskRevision: 1,
      threadId: `trace-mock-thread-${runNumber}`,
      scheduleId: `sched-mock-${runNumber}`,
      modelAlias: "gpt-test",
      reasoningEffort: null,
      scheduleStatus: runNumber === 8 ? "dispatched" : "completed",
      threadStatus: (runNumber === 8 ? "open" : "completed") as
        | "open"
        | "completed",
      notBefore: null,
      intentPreview: `第 ${runNumber} 轮说明`,
    };
  });
  await page.route(
    `**/api/platform/tasks/${agentTaskId}/run-trace*`,
    async (route) => {
      const url = new URL(route.request().url());
      const requestedRun = Number(url.searchParams.get("runNumber") ?? "8");
      const activeRun =
        multiRuns.find((r) => r.runNumber === requestedRun) ?? multiRuns[0]!;
      await route.fulfill({
        json: {
          taskId: agentTaskId,
          runNumber: activeRun.runNumber,
          threadId: activeRun.threadId,
          title: `脚本自动化生成 · 轮次 ${activeRun.runNumber}`,
          runs: multiRuns,
          steps: [
            {
              kind: "trigger",
              id: `s1-${activeRun.runNumber}`,
              sequence: 1,
              createdAt: "2026-12-13T03:35:00Z",
              label: "转交智能体",
              summary: "改由智能体脚本自动生成",
              detail: "改由智能体脚本自动生成",
            },
            {
              kind: "observation",
              id: `s2-${activeRun.runNumber}`,
              sequence: 2,
              createdAt: "2026-12-13T03:35:05Z",
              text: "已确认事项说明与脚本入口。",
            },
            {
              kind: "action",
              id: `s3-${activeRun.runNumber}`,
              sequence: 3,
              createdAt: "2026-12-13T03:35:08Z",
              text: "在事项动态中同步进展",
              meta: "发送动态回复",
            },
            {
              kind: "silent_end",
              id: `s4-${activeRun.runNumber}`,
              sequence: 4,
              createdAt: "2026-12-13T03:35:10Z",
              text: "已通过事项动态完成回复，本轮静默结束（不打扰主对话）",
            },
          ],
          nextBeforeSequence: null,
          truncated: false,
        },
      });
    },
  );
  await list
    .getByRole("button", { name: `打开事项：${prefix} 自动巡检报告`, exact: true })
    .click();
  await inspector.getByRole("button", { name: "查看执行记录", exact: true }).click();
  const traceView = inspector.getByRole("region", { name: "事项执行过程" });
  await expect(traceView).toContainText("第 8 轮执行");
  await expect(traceView).toContainText("脚本自动化生成");
  await expect(traceView).toContainText("已确认事项说明与脚本入口。");
  await expect(traceView).toContainText("在事项动态中同步进展");
  await expect(traceView).toContainText("发送动态回复");
  // Unified waveform SVG renders for running state instead of old pulse dot
  await expect(
    traceView.locator(".task-trace-head .execution-running-signal"),
  ).toBeVisible();
  // Completed historical tabs do not falsely show "执行中"
  for (let n = 1; n <= 7; n++) {
    await expect(
      traceView.getByRole("tab", { name: `第 ${n} 轮` }),
    ).not.toContainText("执行中");
  }
  // Runs bar never overflows inspector panel width
  const barOverflow = await inspector.evaluate((panelEl) => {
    const bar = panelEl.querySelector(".task-trace-runs-bar");
    if (!bar) return null;
    return {
      barRight: bar.getBoundingClientRect().right,
      panelRight: panelEl.getBoundingClientRect().right,
    };
  });
  expect(barOverflow).not.toBeNull();
  expect(barOverflow!.barRight).toBeLessThanOrEqual(
    barOverflow!.panelRight + 1,
  );
  // Quick-jump select switches cleanly to run 1
  const quickSelect = traceView.getByLabel("快速跳转执行轮次");
  await expect(quickSelect).toBeVisible();
  await quickSelect.selectOption("1");
  await expect(traceView).toContainText("第 1 轮执行");
  await expect(traceView).toContainText("已结束");
  await expect(traceView.locator(".task-trace-live-step")).toHaveCount(0);
  // Raw tool execution details fold cleanly behind summary when narrative steps exist
  const foldSummary = traceView.getByText(/原始工具调用明细/);
  await expect(foldSummary).toBeVisible();
  await expect(traceView.locator(".execution-job")).toBeHidden();
  await foldSummary.click();
  await expect(traceView.locator(".execution-job")).toBeVisible();

  await expect(list.locator('[data-section-id="agent"]')).toBeVisible();
  await inspector.getByRole("button", { name: "返回事项详情", exact: true }).click();
  await expect(inspector.locator(".task-detail-title")).toHaveText(
    `${prefix} 自动巡检报告`,
  );

  // Check Version & History entry opens full ArtifactEditor
  await inspector
    .getByRole("button", { name: `版本与历史：${prefix} 自动巡检报告` })
    .click();
  await expect(page.locator(".task-paper")).toBeVisible();
});

test("详情页支持设置精确到分钟的截止时间与智能体定时触发", async ({
  page,
}) => {
  const source = await PlatformClient.connect(
    new HttpApplicationClient("http://127.0.0.1:65421"),
  );
  const suffix = randomUUID().slice(0, 8);
  const prefix = `TEST 定时截止 ${suffix}`;
  const projectId = randomUUID();
  await source.createProject(`${prefix} 项目`, randomUUID(), projectId);

  const humanTaskId = randomUUID();
  const agentTaskId = randomUUID();
  const today = localDay();
  await source.createTask({
    commandId: randomUUID(),
    taskId: humanTaskId,
    projectId,
    title: `${prefix} 人类精准截止`,
    assigneeId: source.boot.actantId,
    dueDate: today,
  });
  await source.createTask({
    commandId: randomUUID(),
    taskId: agentTaskId,
    projectId,
    title: `${prefix} 智能体定时执行`,
    assigneeId: "morphz-agent",
  });

  const list = await openTaskList(page, prefix);
  await expect(list.locator(".task-row")).toHaveCount(2, { timeout: 15_000 });

  // 1. 人类事项设置精确截止时刻 06:40 并验证列表展示与刷新回显
  await list
    .getByRole("button", { name: `打开事项：${prefix} 人类精准截止`, exact: true })
    .click();
  const inspector = page.getByRole("complementary", { name: /^事项详情：/ });
  const dueTimeInput = inspector.getByLabel("详情页截止时间");
  await dueTimeInput.fill("06:40");
  await expect(
    list
      .locator(`[data-task-id="${humanTaskId}"]`)
      .getByText("今天 06:40"),
  ).toBeVisible();

  // 2. 智能体事项设置未来定时触发时间 + 重复周期，验证按钮切换为「安排定时执行」
  await list
    .getByRole("button", { name: `打开事项：${prefix} 智能体定时执行`, exact: true })
    .click();
  const scheduleInput = inspector.getByLabel("详情页定时触发时间");
  const repeatSelect = inspector.getByLabel("详情页重复周期");
  const futureDt = new Date(Date.now() + 2 * 3600_000);
  const futureLocal = `${futureDt.getFullYear()}-${String(futureDt.getMonth() + 1).padStart(2, "0")}-${String(futureDt.getDate()).padStart(2, "0")}T${String(futureDt.getHours()).padStart(2, "0")}:${String(futureDt.getMinutes()).padStart(2, "0")}`;
  await scheduleInput.fill(futureLocal);
  await repeatSelect.selectOption("3600");
  await expect(
    inspector.getByRole("button", { name: "安排定时执行", exact: true }),
  ).toBeVisible();
  await expect(
    list.locator(`[data-task-id="${agentTaskId}"]`).getByText(/每小时/),
  ).toBeVisible();

  await page.reload();
  await page.getByLabel("搜索事项").filter({ visible: true }).fill(prefix);
  await expect(
    list
      .locator(`[data-task-id="${humanTaskId}"]`)
      .getByText("今天 06:40"),
  ).toBeVisible();
  await list
    .getByRole("button", { name: `打开事项：${prefix} 智能体定时执行`, exact: true })
    .click();
  await expect(inspector.getByLabel("详情页定时触发时间")).toHaveValue(
    futureLocal,
  );
  await expect(inspector.getByLabel("详情页重复周期")).toHaveValue("3600");
});

test("事项页快速新建输入框不被三个指派按钮挤窄（分栏桌面端 + 390px 窄屏）", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: /^事项/ })
    .click();

  const compose = page.getByRole("form", { name: "快速新建事项", exact: true });
  const input = compose.getByLabel("快速新建事项标题", { exact: true });
  const roleGroup = compose.getByRole("group", { name: "快捷指派对象", exact: true });

  await expect(input).toBeVisible();
  await expect(roleGroup).toBeVisible();

  const assertComfortableLayout = async () => {
    const composeBox = (await compose.boundingBox())!;
    const inputBox = (await input.boundingBox())!;
    const roleBox = (await roleGroup.boundingBox())!;
    expect(inputBox.width).toBeGreaterThanOrEqual(180);
    expect(roleBox.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height - 1);
    expect(roleBox.x + roleBox.width).toBeLessThanOrEqual(
      composeBox.x + composeBox.width + 1,
    );
    const overflowX = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflowX).toBeLessThanOrEqual(1);
  };

  await assertComfortableLayout();

  if (process.env.MORPHZ_SAVE_REVIEW_SHOTS === "1") {
    const shotDir =
      process.env.MORPHZ_TEST_SCREENSHOTS ||
      join(tmpdir(), "morphz-test-screenshots");
    mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: `${shotDir}/tasks-quick-compose-fixed.png` });
  }

  // 聚焦展开底部计划栏后，输入框和指派按钮组仍保持充足宽度与零重叠
  await input.click();
  await expect(
    compose.getByRole("group", { name: "快捷计划日期", exact: true }),
  ).toBeVisible();
  await assertComfortableLayout();

  // 390px 窄屏同样不挤窄输入框、不发生横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await assertComfortableLayout();
});

test("事项支持静默无抓手拖拽排序、Esc 取消、键盘 Alt+方向键重排、持久化和失败回滚", async ({
  page,
}) => {
  const { prefix } = await seedTasks();
  const list = await openTaskList(page, prefix);
  const mineSection = list.locator('section[data-section-id="mine"]');
  const mineList = mineSection.locator("ul.task-stream-list");
  await expect(mineList.locator(".task-row")).toHaveCount(4, {
    timeout: 15_000,
  });

  // 静息态无任何抓手元素，且普通单击依然打开右侧详情
  await expect(
    mineList.locator('[class*="grip"], [class*="handle"], [aria-label*="拖动"]'),
  ).toHaveCount(0);
  const initialTitles = await mineList.locator(".task-row h3").allTextContents();
  expect(initialTitles).toEqual([
    `${prefix} 今天`,
    `${prefix} 逾期`,
    `${prefix} 之后`,
    `${prefix} 无日期`,
  ]);
  await mineList
    .getByRole("button", { name: `打开事项：${prefix} 之后` })
    .click();
  await expect(
    list.getByRole("complementary", { name: `事项详情：${prefix} 之后` }),
  ).toBeVisible();

  const reorderRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("reorder")) reorderRequests.push(req.url());
  });

  const dragRowAbove = async (
    fromTitle: string,
    toTitle: string,
    options?: { cancelWithEscape?: boolean; saveShot?: boolean },
  ) => {
    const fromRow = mineList.locator(".task-row").filter({ hasText: fromTitle });
    const toRow = mineList.locator(".task-row").filter({ hasText: toTitle });
    const fromBox = (await fromRow.boundingBox())!;
    const toBox = (await toRow.boundingBox())!;
    const startX = fromBox.x + fromBox.width * 0.45;
    const startY = fromBox.y + fromBox.height * 0.5;
    const targetX = toBox.x + toBox.width * 0.45 + 18;
    const targetY = toBox.y + 4;

    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 2, startY - 14, { steps: 4 });
    await page.mouse.move(targetX, targetY, { steps: 12 });

    const ghost = page.locator(
      '.app-drag-ghost[data-variant="list-row"][data-intent="reorder-list"]',
    );
    await expect(ghost).toBeVisible();
    await expect(page.locator(":root")).toHaveAttribute(
      "data-app-dragging",
      "true",
    );
    await expect(mineList).toHaveAttribute("data-drag-over", "true");
    await expect(mineList).toHaveAttribute("data-drag-reordering", "true");
    await expect(fromRow).toHaveAttribute("data-drag-source", "true");
    await expect
      .poll(async () =>
        toRow.evaluate((el) => {
          const shift = getComputedStyle(el).getPropertyValue("--task-drag-shift").trim();
          return Number.parseFloat(shift) || 0;
        }),
      )
      .toBeGreaterThan(0);

    if (options?.saveShot && process.env.MORPHZ_SAVE_REVIEW_SHOTS === "1") {
      const shotDir =
        process.env.MORPHZ_TEST_SCREENSHOTS ||
        join(tmpdir(), "morphz-test-screenshots");
      mkdirSync(shotDir, { recursive: true });
      await page.screenshot({ path: `${shotDir}/tasks-drag-active.png` });
    }

    if (options?.cancelWithEscape) {
      await page.keyboard.press("Escape");
      await expect(ghost).toHaveCount(0);
      await expect(mineList).not.toHaveAttribute("data-drag-reordering", "true");
      await expect(fromRow).not.toHaveAttribute("data-drag-source", "true");
      await page.mouse.up();
      return;
    }

    await page.mouse.up();
    await expect(ghost).toHaveCount(0);
    await expect(mineList).not.toHaveAttribute("data-drag-reordering", "true");
    await expect(fromRow).not.toHaveAttribute("data-drag-source", "true");
  };

  // 1) 拖拽途中按 Escape：取消且零网络请求，顺序不变
  await dragRowAbove(`${prefix} 无日期`, `${prefix} 今天`, {
    cancelWithEscape: true,
  });
  await expect
    .poll(() => mineList.locator(".task-row h3").allTextContents())
    .toEqual(initialTitles);
  expect(reorderRequests).toHaveLength(0);

  // 2) 将下方「无日期」拖到「逾期/今天」最上方：触发真实持久化并覆盖截止日期启发式
  const reorderResponse = page.waitForResponse(
    (res) =>
      res.url().includes("/api/platform/tasks/reorder-selection") &&
      res.request().method() === "POST",
  );
  await dragRowAbove(`${prefix} 无日期`, `${prefix} 今天`, { saveShot: true });
  expect((await reorderResponse).status()).toBe(200);

  const afterDragTitles = [
    `${prefix} 无日期`,
    `${prefix} 今天`,
    `${prefix} 逾期`,
    `${prefix} 之后`,
  ];
  await expect
    .poll(() => mineList.locator(".task-row h3").allTextContents())
    .toEqual(afterDragTitles);
  expect(reorderRequests.length).toBeGreaterThanOrEqual(1);

  // 3) 刷新页面后自定义顺序依然保留（不会弹回）
  await page.reload();
  const reloadedList = page.getByLabel("事项列表", { exact: true });
  await page.getByLabel("搜索事项").filter({ visible: true }).fill(prefix);
  const reloadedMine = reloadedList.locator(
    'section[data-section-id="mine"] ul.task-stream-list',
  );
  await expect(reloadedMine.locator(".task-row")).toHaveCount(4, {
    timeout: 15_000,
  });
  await expect
    .poll(() => reloadedMine.locator(".task-row h3").allTextContents())
    .toEqual(afterDragTitles);

  // 4) 键盘 Alt+ArrowDown 将第一项「无日期」下移一位并持久化
  const firstOpen = reloadedMine.getByRole("button", {
    name: `打开事项：${prefix} 无日期`,
  });
  await firstOpen.focus();
  const keyReorderResp = page.waitForResponse(
    (res) =>
      res.url().includes("/api/platform/tasks/reorder-selection") &&
      res.request().method() === "POST",
  );
  await page.keyboard.press("Alt+ArrowDown");
  expect((await keyReorderResp).status()).toBe(200);
  await expect(reloadedList).not.toHaveAttribute("aria-busy", "true");
  const afterKeyTitles = [
    `${prefix} 今天`,
    `${prefix} 无日期`,
    `${prefix} 逾期`,
    `${prefix} 之后`,
  ];
  await expect
    .poll(() => reloadedMine.locator(".task-row h3").allTextContents())
    .toEqual(afterKeyTitles);
  await expect(firstOpen).toBeFocused();

  // 5) 服务端返回 503 时显示错误提示并回滚到原顺序
  await page.route("**/api/platform/tasks/reorder-selection", (route) =>
    route.fulfill({ status: 503, json: { message: "TEST 顺序保存失败" } }),
  );
  const failResp = page.waitForResponse(
    (res) =>
      res.url().includes("/api/platform/tasks/reorder-selection") &&
      res.status() === 503,
  );
  await page.keyboard.press("Alt+ArrowUp");
  await failResp;
  await expect(page.getByRole("alert")).toContainText("TEST 顺序保存失败");
  await expect
    .poll(() => reloadedMine.locator(".task-row h3").allTextContents())
    .toEqual(afterKeyTitles);
});

test("人类可直接勾选完成并重新打开智能体与外部协作伙伴事项", async ({ page }) => {
  const http = new HttpApplicationClient("http://127.0.0.1:65421");
  const source = await PlatformClient.connect(http);
  const suffix = randomUUID().slice(0, 8);
  const prefix = `TEST 代点完成 ${suffix}`;
  const projectId = randomUUID();
  await source.createProject(`${prefix} 项目`, randomUUID(), projectId);
  const builtinTaskId = randomUUID();
  await source.createTask({
    commandId: randomUUID(),
    taskId: builtinTaskId,
    projectId,
    title: `${prefix} 内置智能体事项`,
    assigneeId: "morphz-agent",
  });

  const collabCreated = (await http.call(
    "collaborators.create",
    {
      name: `Antigravity-${suffix}`,
      kind: "agent",
      scopes: ["tasks:read", "tasks:write"],
      projectAccess: "selected",
      projectIds: [projectId],
    },
    { identityGeneration: source.boot.csrfToken },
  )) as { collaborator: { id: string; actantId: string } };
  const collabTaskId = randomUUID();
  await source.createTask({
    commandId: randomUUID(),
    taskId: collabTaskId,
    projectId,
    title: `${prefix} 协作伙伴事项`,
    assigneeId: collabCreated.collaborator.actantId,
  });

  const list = await openTaskList(page, prefix);
  await expect(list.locator(".task-row")).toHaveCount(2, { timeout: 15_000 });

  // 1) 内置智能体事项：列表左侧直接有勾选框，点击标记完成并持久写入 Platform
  const builtinCheckbox = list.getByRole("checkbox", {
    name: `标记完成：${prefix} 内置智能体事项`,
  });
  await expect(builtinCheckbox).toBeVisible();
  await builtinCheckbox.click();
  await expect(
    page.getByRole("status").filter({ hasText: `已完成：${prefix} 内置智能体事项` }),
  ).toBeVisible();
  const builtinHead = await source.taskHead(builtinTaskId);
  expect(builtinHead.execution).toBe("completed");
  expect(builtinHead.headVersion.delivery).toBe("accepted");

  // 2) 协作伙伴事项：详情页显示「标记完成」按钮，完成后可「重新打开」
  await list
    .getByRole("button", { name: `打开事项：${prefix} 协作伙伴事项` })
    .click();
  const inspector = page.locator(".task-inspector-panel");
  await expect(inspector).toContainText("由协作伙伴推进并提交交付");
  const markCompleteBtn = inspector.getByRole("button", {
    name: "标记完成",
    exact: true,
  });
  await expect(markCompleteBtn).toBeVisible();
  await markCompleteBtn.click();
  await expect
    .poll(async () => (await source.taskHead(collabTaskId)).execution)
    .toBe("completed");
  expect((await source.taskHead(collabTaskId)).headVersion.delivery).toBe(
    "accepted",
  );

  const reopenBtn = inspector.getByRole("button", {
    name: "重新打开",
    exact: true,
  });
  await expect(reopenBtn).toBeVisible();
  await reopenBtn.click();
  await expect
    .poll(async () => (await source.taskHead(collabTaskId)).execution)
    .toBe("planned");
  expect((await source.taskHead(collabTaskId)).headVersion.delivery).toBe("none");

  // 清理合成协作伙伴，避免污染后续用例列表
  await http.call(
    "collaborators.revoke",
    {
      collaboratorId: collabCreated.collaborator.id,
    },
    { identityGeneration: source.boot.csrfToken },
  );
});
