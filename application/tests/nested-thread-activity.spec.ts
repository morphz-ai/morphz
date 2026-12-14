import { expect } from "@playwright/test";
import {
  disconnectedRuntime,
  type ExecutionActivity,
} from "../packages/core/src/conversation.js";
import type {
  ExecutionSnapshot,
  ExecutionControl,
} from "../packages/core/src/execution.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";
import { openExecutionPanel } from "./interaction-helpers.js";
import { openSettings } from "./settings-helpers.js";

test("执行详情保留主执行真实等待原因和独立子任务状态，不依赖总览补齐", async ({
  page,
}, info) => {
  const primary: ExecutionActivity["threads"][number] = {
    id: "TEST-primary-wait",
    kind: "execution",
    projectId: null,
    conversationId: null,
    inputId: null,
    sessionId: "TEST-session",
    contextId: "TEST-context",
    rootId: "TEST-primary-root",
    title: "TEST 整书写作与审改",
    phase: "idle",
    lifecycle: "open",
    revision: 2,
    updatedAt: "2026-10-24T01:00:00Z",
  };
  const children: ExecutionActivity["threads"] = [
    {
      ...primary,
      id: "TEST-review",
      rootId: "TEST-review-root",
      parentThreadId: primary.id,
      title: "TEST 科学依赖审查",
      phase: "running",
    },
    {
      ...primary,
      id: "TEST-writing",
      rootId: "TEST-writing-root",
      parentThreadId: primary.id,
      title: "TEST 补齐第四篇",
      phase: "idle",
      lifecycle: "completed",
    },
  ];
  await mockPlatformConversation(page, () => ({
    inputs: [],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      // Deliberately no overview waitKinds: the detail wire owns its facts.
      activity: {
        available: true,
        truncated: false,
        openWorkComplete: true,
        threads: [primary, ...children],
      },
    },
  }));
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/executions/control"))
      writes.push(request.url());
  });
  await page.route("**/api/executions?*", (route) =>
    route.fulfill({
      json: {
        jobs: [],
        approvals: [],
        limit: 100,
        threadsTruncated: false,
        threads: [primary, ...children].map((thread) => ({
          id: thread.id,
          parentThreadId: thread.parentThreadId ?? null,
          sessionId: thread.sessionId,
          contextId: thread.contextId!,
          rootId: thread.rootId,
          title: thread.title,
          phase: thread.phase,
          lifecycle: thread.lifecycle,
          controlState: "active",
          revision: thread.revision,
          updatedAt: thread.updatedAt,
          ...(thread.id === primary.id ? { waitKinds: ["thread_group"] } : {}),
        })),
      },
    }),
  );
  await page.goto("/");
  await openExecutionPanel(page);
  const panel = page.getByRole("complementary", {
    name: "Morphz 信息",
    exact: true,
  });
  await panel.locator(`[data-thread-id="${primary.id}"]`).click();
  await expect(panel.locator(".execution-thread-group")).toHaveCount(3);
  const main = panel.locator(`[data-execution-thread="${primary.id}"]`);
  await expect(main.locator(".execution-thread-status")).toHaveText(
    "等待子任务结果",
  );
  await expect(main).toContainText("主执行");
  const review = panel.locator('[data-execution-thread="TEST-review"]');
  await expect(review).toContainText("TEST 科学依赖审查");
  await expect(review.locator(".execution-thread-status")).toHaveText("执行中");
  const writing = panel.locator('[data-execution-thread="TEST-writing"]');
  await expect(writing).toContainText("TEST 补齐第四篇");
  await expect(writing.locator(".execution-thread-status")).toHaveText(
    "已结束",
  );
  await expect(panel).not.toContainText("未提供具体原因");
  for (const [label, mode] of [
    ["亮色", "light"],
    ["暗色", "dark"],
  ] as const) {
    const settings = await openSettings(page, "外观");
    await settings.getByRole("button", { name: label, exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".app")).toHaveAttribute("data-appearance", mode);
    await expect(main.locator(".execution-thread-status")).toHaveText(
      "等待子任务结果",
    );
    await page.screenshot({
      path: info.outputPath(`execution-wait-${mode}.png`),
      fullPage: true,
    });
  }
  await page.setViewportSize({ width: 760, height: 620 });
  await expect(main.locator(".execution-thread-status")).toBeVisible();
  await expect(panel.locator(".execution-thread-group")).toHaveCount(3);
  await page.screenshot({
    path: info.outputPath("execution-wait-narrow.png"),
    fullPage: true,
  });
  expect(writes).toEqual([]);
});

test("无输入关联的真实执行保留全局活动与只读命令详情，不附会项目；线程控制须另行核验", async ({
  page,
}, info) => {
  const thread: ExecutionActivity["threads"][number] = {
    id: "TEST-unassociated",
    kind: "execution",
    projectId: null,
    conversationId: null,
    inputId: null,
    sessionId: "TEST-runtime-session",
    contextId: "TEST-runtime-context",
    rootId: "TEST-real-root",
    initiatingPrincipalId: "TEST-human",
    title: "TEST 检查工作目录",
    phase: "running",
    lifecycle: "open",
    revision: 1,
    updatedAt: "2026-10-17T10:00:00Z",
  };
  await mockPlatformConversation(page, () => ({
    inputs: [],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      activity: {
        available: true,
        truncated: false,
        openWorkComplete: true,
        threads: [thread],
      },
    },
  }));
  let reads = 0;
  await page.route("**/api/executions?*", (route) => {
    reads++;
    const query = new URL(route.request().url()).searchParams;
    expect(JSON.parse(query.get("runtime")!)).toEqual({
      sessionId: thread.sessionId,
      contextId: thread.contextId,
    });
    expect(query.get("threadId")).toBe(thread.id);
    expect(query.has("projectId")).toBe(false);
    expect(query.has("inputId")).toBe(false);
    return route.fulfill({
      json: {
        jobs: [
          {
            id: "TEST-command",
            revision: 1,
            session_id: thread.sessionId,
            context_id: thread.contextId,
            thread_id: thread.id,
            tool_name: "exec",
            target_id: "local",
            status: "running",
            created_at: thread.updatedAt,
            updated_at: thread.updatedAt,
            request: { command: "pwd" },
            result_event_id: "TEST-receipt",
          },
        ],
        approvals: [],
        limit: 100,
      },
    });
  });
  await page.route("**/api/executions/result?*", (route) =>
    route.fulfill({
      json: {
        text: "/actual/workspace",
        truncated: false,
        available: true,
      },
    }),
  );
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/executions/control"))
      writes.push(request.url());
  });
  await page.goto("/");
  await openExecutionPanel(page);
  const panel = page.getByRole("complementary", {
    name: "Morphz 信息",
    exact: true,
  });
  await expect(
    panel.locator('[data-thread-id="TEST-unassociated"]'),
  ).toBeVisible();
  await panel.locator('[data-thread-id="TEST-unassociated"]').click();
  await expect(panel.locator(".execution-job")).toHaveCount(1);
  await expect(panel.locator(".execution-job")).toContainText("pwd");
  await expect(
    panel.getByRole("button", { name: /补充|批准|拒绝/ }),
  ).toHaveCount(0);
  await expect(
    panel.getByRole("button", { name: "停止", exact: true }),
  ).toHaveCount(1);
  await panel.getByRole("button", { name: "查看结果", exact: true }).click();
  await expect(panel).toContainText("/actual/workspace");
  expect(reads).toBe(1);
  await panel.screenshot({
    path: info.outputPath("unassociated-execution-read-only.png"),
  });
  await page.setViewportSize({ width: 760, height: 540 });
  await expect(panel.locator(".execution-job")).toBeVisible();
  await expect(
    panel.getByRole("button", { name: /补充|批准|拒绝/ }),
  ).toHaveCount(0);
  await panel.screenshot({
    path: info.outputPath("unassociated-execution-narrow.png"),
  });
  expect(writes).toEqual([]);
});

test("embedded 逻辑 family 无 Jobs/审批时按真实 family 截断显示，不被 Context 历史截断污染", async ({
  page,
}, info) => {
  const threads: ExecutionActivity["threads"] = [];
  let familyTruncated = true;
  const fixture = await mockPlatformConversation(page, () => ({
    inputs: [],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      // Unrelated recent Context history stays bounded even when this exact
      // selected family is fully loaded after the refresh below.
      activity: { available: true, truncated: true, threads },
      attention: { available: true, approvals: [] },
    },
  }));
  for (const [id, parentThreadId, lifecycle] of [
    ["TEST-logical-main", null, "completed"],
    ["TEST-logical-child", "TEST-logical-main", "open"],
  ] as const)
    threads.push({
      ...fixture.scope,
      id,
      parentThreadId,
      lifecycle,
      phase: "waiting",
      kind: "execution",
      inputId: null,
      rootId: id + "-root",
      sessionId: "TEST-session",
      contextId: "TEST-context",
      title: id,
      revision: 1,
      updatedAt: "2026-10-03T00:00:00Z",
    });
  await page.route("**/api/executions?*", (route) =>
    route.fulfill({
      json: {
        jobs: [],
        approvals: [],
        limit: 100,
        threadsTruncated: familyTruncated,
        threads: threads.map((thread) => ({
          id: thread.id,
          parentThreadId: thread.parentThreadId ?? null,
          sessionId: thread.sessionId,
          contextId: thread.contextId!,
          rootId: thread.rootId,
          title: thread.title,
          lifecycle: thread.lifecycle,
          phase: thread.phase,
          revision: thread.revision,
          updatedAt: thread.updatedAt,
        })),
      },
    }),
  );
  await page.goto("/");
  await openExecutionPanel(page);
  const panel = page.getByRole("complementary", {
    name: "Morphz 信息",
    exact: true,
  });
  await panel.locator('[data-thread-id="TEST-logical-main"]').click();
  await expect(panel.locator(".execution-thread-group")).toHaveCount(2);
  await expect(panel.locator(".execution-job")).toHaveCount(0);
  await expect(panel.locator(".approval-card")).toHaveCount(0);
  const hint = panel.locator(".execution-details > .execution-history-bound");
  await expect(hint).toHaveText("部分子任务记录尚未载入");
  await expect(hint).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "刷新执行记录", exact: true }),
  ).toBeVisible();
  await panel.screenshot({
    path: info.outputPath("logical-family-no-jobs-truncated.png"),
  });
  familyTruncated = false;
  threads[0]!.revision++;
  await fixture.refresh();
  await expect(hint).toHaveCount(0);
  await expect(panel.locator(".execution-dialog-toolbar")).toHaveCount(0);
  await expect(panel.locator(".execution-thread-group")).toHaveCount(2);
  await panel.screenshot({
    path: info.outputPath(
      "logical-family-complete-despite-context-history.png",
    ),
  });
});

// Synthetic transport verifies production mounted UI only. The corresponding
// node test separately runs real Rust schedule_tx, distinct roots and Host Jobs.
test("一项活动包含真实父子层级，各自步骤结果状态独立，子停止精确指定且事件更新无需轮询", async ({
  page,
}, info) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const threads: ExecutionActivity["threads"] = [];
  const fixture = await mockPlatformConversation(page, () => ({
    inputs: [],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      activity: { available: true, truncated: false, threads },
      attention: { available: true, approvals: [] },
    },
  }));
  const stamp = "2026-10-03T00:00:00Z";
  for (const [id, parentId, title, lifecycle, phase] of [
    ["TEST-main", null, "TEST 导出小说并生成封面", "completed", "idle"],
    ["TEST-one", "TEST-main", "TEST 整理正文", "completed", "idle"],
    ["TEST-grand", "TEST-one", "TEST 核对章节", "completed", "idle"],
    ["TEST-two", "TEST-main", "TEST 生成封面", "open", "running"],
  ] as const)
    threads.push({
      ...fixture.scope,
      id,
      parentThreadId: parentId,
      title,
      lifecycle,
      phase,
      kind: "execution",
      inputId: null,
      sessionId: "TEST-session",
      contextId: "TEST-context",
      rootId: id + "-root",
      revision: 7,
      updatedAt: stamp,
      summary:
        lifecycle === "completed" ? title + "已完成" : title + "正在执行",
    });
  const jobs: ExecutionSnapshot["jobs"] = threads.map((thread, index) => ({
    id: thread.id + "-job",
    revision: 3,
    session_id: thread.sessionId,
    context_id: "TEST-context",
    thread_id: thread.id,
    tool_name: "read",
    target_id: "local",
    status: thread.lifecycle === "open" ? "running" : "succeeded",
    created_at: `2026-10-03T00:00:0${index}Z`,
    updated_at: stamp,
    request: { path: thread.id + ".md" },
    result_event_id: thread.id + "-receipt",
    cancel_requested_at: null,
    error: null,
    exit_code: null,
    annotation: {
      intent: thread.title + "：读取文件",
      result: thread.title + "：已读文件",
    },
  }));
  let snapshotReads = 0;
  const snapshot = () => ({
    jobs,
    approvals: [],
    limit: 100,
    threadsTruncated: false,
    threads: threads.map((thread) => ({
      id: thread.id,
      parentThreadId: thread.parentThreadId ?? null,
      sessionId: thread.sessionId,
      contextId: thread.contextId!,
      rootId: thread.rootId,
      title: thread.title,
      summary: thread.summary,
      lifecycle: thread.lifecycle,
      phase: thread.phase,
      revision: thread.revision,
      updatedAt: thread.updatedAt,
    })),
  });
  await page.route("**/api/executions?*", (route) => {
    snapshotReads++;
    return route.fulfill({ json: snapshot() });
  });
  const controls: ExecutionControl[] = [];
  await page.route("**/api/executions/control", (route) => {
    controls.push(route.request().postDataJSON());
    return route.fulfill({ json: snapshot() });
  });
  await page.goto("/");
  await openExecutionPanel(page);
  const panel = page.getByRole("complementary", {
    name: "Morphz 信息",
    exact: true,
  });
  await expect(panel.locator(".execution-activity-row")).toHaveCount(1);
  const row = panel.locator('[data-thread-id="TEST-main"]');
  await expect(row).toContainText("3 个子任务");
  await expect(row.locator(".execution-activity-icon")).toHaveAttribute(
    "data-status",
    "running",
  );
  await row.click();
  await expect(panel.locator(".execution-origin-status")).toHaveAttribute(
    "data-status",
    "running",
  );
  await expect(panel.locator(".execution-origin-status")).toHaveText(
    "子任务执行中",
  );
  const groups = panel.locator(".execution-thread-group");
  await expect(groups).toHaveCount(4);
  expect(
    await groups.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-execution-thread")),
    ),
  ).toEqual(["TEST-main", "TEST-one", "TEST-grand", "TEST-two"]);
  await expect(groups.nth(2)).toHaveAttribute("data-thread-depth", "2");
  for (const thread of threads) {
    const group = panel.locator(`[data-execution-thread="${thread.id}"]`);
    await expect(group.locator(".execution-job")).toHaveCount(1);
    await expect(group.getByLabel("返回结果解读")).toHaveText(
      thread.title + "：已读文件",
    );
    await expect(group.locator(".execution-thread-state")).toHaveAttribute(
      "data-status",
      thread.lifecycle === "open" ? "running" : "ended",
    );
  }
  const child = panel.locator('[data-execution-thread="TEST-two"]');
  const flow = child.locator(".execution-signal-flow");
  // The branch and its running tool each expose their own factual status.
  await expect(flow).toHaveCount(2);
  for (const signal of await flow.all())
    await expect(signal).toHaveCSS("animation-name", "execution-signal-travel");
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const signal of await flow.all())
    await expect(signal).toHaveCSS("animation-name", "none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await child
    .getByRole("button", { name: "停止此子任务", exact: true })
    .click();
  expect(controls).toHaveLength(1);
  expect(controls[0]!.scope.threadId).toBe("TEST-two");
  expect(controls[0]!.action).toEqual({
    type: "cancel-thread",
    threadId: "TEST-two",
    revision: 7,
  });
  await panel.screenshot({
    path: info.outputPath("nested-thread-timelines.png"),
  });
  // An actual workspace invalidation updates this observed read immediately.
  threads[3]!.lifecycle = "failed";
  threads[3]!.revision++;
  jobs[3]!.status = "failed";
  jobs[3]!.error = "TEST 无可用生成节点";
  const before = snapshotReads;
  await fixture.refresh();
  await expect(child.locator(".execution-thread-state")).toHaveAttribute(
    "data-status",
    "failed",
  );
  await expect(panel.locator(".execution-origin-status")).toHaveAttribute(
    "data-status",
    "failed",
  );
  await expect(panel.locator(".execution-origin-status")).toHaveText(
    "子任务执行失败",
  );
  await expect(child.locator(".delivery-error")).toHaveText(
    "TEST 无可用生成节点",
  );
  expect(snapshotReads).toBeGreaterThan(before);
  await expect(
    child.getByRole("button", { name: "停止此子任务", exact: true }),
  ).toHaveCount(0);
  for (const width of [1040, 760]) {
    await page.setViewportSize({ width, height: 960 });
    expect(
      await panel.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
    ).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.evaluate(() => {
    document.documentElement.style.zoom = "2";
  });
  expect(
    await panel.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
  ).toBe(true);
  await panel.screenshot({
    path: info.outputPath("nested-thread-200-percent.png"),
  });
});

test("长等待状态文案不会挤压执行详情标题栏宽度的布局回归", async ({
  page,
}, info) => {
  const longStatuses = [
    {
      label: "unknown-fallback",
      waitKinds: [] as string[],
      expectedText: "等待中（未提供具体原因）",
    },
    {
      label: "long-resource",
      waitKinds: ["resource"],
      waitResources: ["model-route:openai/gpt-6.3-astra-preview-long-route-name"],
      expectedText:
        "等待模型恢复 · openai/gpt-6.3-astra-preview-long-route-name",
    },
  ];

  for (const scenario of longStatuses) {
    const primary: ExecutionActivity["threads"][number] = {
      id: `TEST-primary-${scenario.label}`,
      kind: "execution",
      projectId: null,
      conversationId: null,
      inputId: null,
      sessionId: "TEST-session-layout",
      contextId: "TEST-context-layout",
      rootId: `TEST-root-${scenario.label}`,
      title: "采集最近两天的匿名动态",
      phase: "waiting",
      lifecycle: "open",
      revision: 1,
      updatedAt: "2026-10-24T01:00:00Z",
      executionModel: {
        model_attempt_id: `attempt-${scenario.label}`,
        activation_id: `work-${scenario.label}`,
        requested_alias: "gpt-6.3-astra",
        model: "gpt-6.3-astra",
        reasoning_effort: "high",
        observed_at: "2026-10-24T01:00:00Z",
      },
      executionTarget: {
        id: "target-default",
        kind: "in_process_local",
        name: "本机",
      },
    };
    const child: ExecutionActivity["threads"][number] = {
      ...primary,
      id: `TEST-child-${scenario.label}`,
      rootId: `TEST-child-root-${scenario.label}`,
      parentThreadId: primary.id,
      title: "TEST 远端采集任务",
      phase: "running",
    };

    await page.unrouteAll({ behavior: "ignoreErrors" });
    await mockPlatformConversation(page, () => ({
      inputs: [],
      runtime: {
        ...disconnectedRuntime,
        configured: true,
        connected: true,
        activity: {
          available: true,
          truncated: false,
          openWorkComplete: true,
          threads: [primary, child],
        },
      },
    }));
    await page.route("**/api/executions?*", (route) =>
      route.fulfill({
        json: {
          jobs: [],
          approvals: [],
          limit: 100,
          threadsTruncated: false,
          threads: [primary, child].map((thread) => ({
            id: thread.id,
            parentThreadId: thread.parentThreadId ?? null,
            sessionId: thread.sessionId,
            contextId: thread.contextId!,
            rootId: thread.rootId,
            title: thread.title,
            phase: thread.phase,
            lifecycle: thread.lifecycle,
            controlState: "active",
            revision: thread.revision,
            updatedAt: thread.updatedAt,
            executionModel: thread.executionModel,
            executionTarget: thread.executionTarget,
            ...(thread.id === primary.id
              ? {
                  waitKinds: scenario.waitKinds,
                  ...(scenario.waitResources
                    ? { waitResources: scenario.waitResources }
                    : {}),
                }
              : {}),
          })),
        },
      }),
    );

    await page.setViewportSize({ width: 1280, height: 840 });
    await page.goto("/");
    await openExecutionPanel(page);
    const panel = page.getByRole("complementary", {
      name: "Morphz 信息",
      exact: true,
    });
    await panel.locator(`[data-thread-id="${primary.id}"]`).click();

    const main = panel.locator(`[data-execution-thread="${primary.id}"]`);
    const body = main.locator(".execution-thread-heading-body");
    const status = main.locator(".execution-thread-status");
    const title = main.locator(".execution-thread-heading strong");

    await expect(status).toHaveText(scenario.expectedText);

    for (const width of [1280, 760]) {
      await page.setViewportSize({ width, height: 840 });
      const [bodyBox, statusBox, titleBox] = await Promise.all([
        body.boundingBox(),
        status.boundingBox(),
        title.boundingBox(),
      ]);
      expect(bodyBox).not.toBeNull();
      expect(statusBox).not.toBeNull();
      expect(titleBox).not.toBeNull();
      expect(titleBox!.width).toBeGreaterThanOrEqual(bodyBox!.width - 4);
      expect(statusBox!.y + statusBox!.height).toBeLessThanOrEqual(
        titleBox!.y + 2,
      );
      expect(statusBox!.x + statusBox!.width).toBeLessThanOrEqual(
        bodyBox!.x + bodyBox!.width + 1,
      );
      expect(
        await panel.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
      ).toBe(true);
    }

    await panel.screenshot({
      path: info.outputPath(`thread-header-layout-${scenario.label}.png`),
    });
  }
});
