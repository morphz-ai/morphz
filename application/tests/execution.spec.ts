import { expect } from "@playwright/test";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";
import {
  openInput,
  composerAction,
  openExecutionPanel,
  openWorkspaceDesk,
} from "./interaction-helpers.js";

test.beforeEach(async ({ page }) => {
  await mockPlatformConversation(page, () => ({
    inputs: [],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      model: "test-model",
    },
  }));
});

test("无注解的操作包装显示具体读取动作和不同范围，技术原文仍可核对", async ({
  page,
}) => {
  const writes: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() !== "GET" &&
      /\/api\/(?:executions\/control|platform\/messages)/.test(request.url())
    )
      writes.push(request.url());
  });
  const requests = [
    { offset: 8000, limit: 8000 },
    { offset: 15500, limit: 4000 },
  ].map((range) => ({
    ref: { source: "host:morphz-objects", id: "test-book", revision: "1" },
    view: "text",
    select: { entry: "section-17", ...range },
  }));
  await page.route("**/api/executions?*", (route) =>
    route.fulfill({
      json: {
        limit: 100,
        approvals: [],
        jobs: requests.map((request, i) => ({
          id: `reading-range-${i}`,
          revision: 1,
          session_id: "session",
          context_id: "context",
          thread_id: "thread",
          tool_name: "read",
          target_id: "local",
          status: "succeeded",
          request,
          result_event_id: `reading-result-${i}`,
          created_at: "2026-10-19T17:05:02Z",
          updated_at: "2026-10-19T17:05:02Z",
        })),
      },
    }),
  );
  await page.goto("/");
  await openInput(page);
  await page.getByLabel("AI 输入内容").fill("TEST 查看步骤保留的草稿");
  await openExecutionPanel(page);
  const panel = page.getByRole("complementary", {
    name: "Morphz 信息",
    exact: true,
  });
  await panel.getByText("工具执行记录", { exact: true }).click();
  const rows = panel.locator(".execution-job");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator("header strong")).toHaveText("读取书籍原文");
  await expect(rows.nth(0).locator(".execution-object")).toHaveText(
    "test-book · v1 · section-17 · 字符 15,501–19,500",
  );
  // This fixture deliberately has no loaded original: do not invent a book or
  // chapter title, or claim the requested upper bound was actually returned.
  await expect(rows.nth(1).locator(".execution-object")).toHaveText(
    "test-book · v1 · section-17 · 字符 8,001–16,000",
  );
  await expect(panel).not.toContainText("工作对象");
  await expect(panel).not.toContainText("operations");
  for (const [width, appearance] of [
    [1440, "dark"],
    [390, "light"],
  ] as const) {
    await page.setViewportSize({ width, height: 960 });
    await page.evaluate((appearance) => {
      document.documentElement.dataset.appearance = appearance;
      document.querySelector<HTMLElement>(".app")!.dataset.appearance =
        appearance;
    }, appearance);
    await expect(rows.nth(1).locator(".execution-object")).toBeInViewport();
    expect(
      await rows.evaluateAll((elements) =>
        elements.every((e) => e.scrollWidth <= e.clientWidth + 1),
      ),
    ).toBe(true);
    await page.screenshot({
      path: `test-results/execution-reading-ranges-${width}-${appearance}.png`,
    });
  }
  await rows
    .nth(1)
    .getByRole("button", { name: "技术详情", exact: true })
    .click();
  await expect(rows.nth(1).locator(".execution-technical")).toContainText(
    "host:morphz-objects",
  );
  await rows.nth(1).getByRole("button", { name: "Raw", exact: true }).click();
  expect(
    JSON.parse(await rows.nth(1).locator(".execution-data-raw").innerText()),
  ).toEqual(requests[0]);
  await page.setViewportSize({ width: 1440, height: 960 });
  await expect(await openInput(page)).toHaveValue("TEST 查看步骤保留的草稿");
  expect(writes).toEqual([]);
});

test("剧本操作记录直接显示查询、新建剧本和具体分集，返回结果保持可核对", async ({
  page,
}) => {
  const requests = [
    { action: "script", script: { action: "list", limit: 50 } },
    {
      action: "script",
      script: {
        action: "command",
        command: { action: "create-production", title: "废火" },
      },
    },
    {
      action: "script",
      script: {
        action: "command",
        command: {
          action: "create-item",
          kind: "episode",
          draft: { title: "第一集：废火破金甲", text: "" },
        },
      },
    },
  ];
  await page.route("**/api/executions?*", (route) =>
    route.fulfill({
      json: {
        limit: 100,
        approvals: [],
        jobs: requests.map((request, i) => ({
          id: `summary-job-${i}`,
          revision: 1,
          session_id: "session",
          context_id: "context",
          thread_id: "thread",
          tool_name: "host_morphz",
          target_id: "local",
          status: "succeeded",
          request,
          result_event_id: `result-${i}`,
          created_at: "2026-09-22T08:50:00Z",
          updated_at: "2026-09-22T08:50:00Z",
        })),
      },
    }),
  );
  await page.route("**/api/executions/result?*", (route) =>
    route.fulfill({
      json: {
        available: true,
        truncated: false,
        text: JSON.stringify({
          ok: true,
          total: 2,
          productions: [{ id: "test-1" }, { id: "test-2" }],
        }),
      },
    }),
  );
  await page.goto("/");
  await openInput(page);
  await openExecutionPanel(page);
  const panel = page.getByRole("complementary", {
    name: "Morphz 信息",
    exact: true,
  });
  await panel.getByText("工具执行记录", { exact: true }).click();
  const rows = panel.locator(".execution-job");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("新建分集");
  await expect(rows.nth(0).locator(".execution-object")).toHaveText(
    "第一集：废火破金甲",
  );
  await expect(rows.nth(1)).toContainText("新建剧本");
  await expect(rows.nth(1).locator(".execution-object")).toHaveText("废火");
  await expect(rows.nth(2)).toContainText("查看剧本列表");
  await expect(panel).not.toContainText("操作工作对象");
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 960 });
    await expect(rows.nth(0).locator(".execution-object")).toBeInViewport();
    expect(
      await rows.evaluateAll((elements) =>
        elements.every((e) => e.scrollWidth <= e.clientWidth + 1),
      ),
    ).toBeTruthy();
    await page.screenshot({
      path: `test-results/execution-script-summary-${width}.png`,
    });
  }
  await rows.nth(2).getByRole("button", { name: "查看结果" }).click();
  await expect(rows.nth(2)).toContainText("找到 2 部剧本。");
  await rows.nth(2).getByRole("button", { name: "Raw", exact: true }).click();
  expect(
    JSON.parse(await rows.nth(2).locator(".execution-result pre").innerText())
      .total,
  ).toBe(2);
  await rows.nth(2).getByRole("button", { name: "查看结果" }).click();
  await expect(rows.nth(2).locator(".execution-result")).toHaveCount(0);
});
test("执行面板显示真实协议状态，批准只限单次，停止不会显示成已撤销", async ({
  page,
}) => {
  const calls: { action: { type: string; revision?: number } }[] = [];
  let approvals = [
    {
      status: "pending_human" as const,
      requested_at: "2026-09-08T00:00:00Z",
      fingerprint: "a".repeat(64),
      request: {
        approval_id: "approval-1",
        session_id: "session-1",
        context_id: "context-1",
        justification: "读取本次选择的测试资料",
        action: { kind: "tool_operation", tool: "read", operation: "read" },
        requested: { network: false, read_roots: ["/fixture"] },
      },
    },
  ];
  const job = {
    id: "job-1",
    revision: 7,
    session_id: "session-1",
    context_id: "context-1",
    thread_id: "thread-1",
    tool_name: "read",
    target_id: "本机",
    status: "running",
    request: { path: "fixture.md" },
    created_at: "2026-09-08T00:00:00Z",
    updated_at: "2026-09-08T00:00:00Z",
    cancel_requested_at: null as string | null,
  };
  await page.route("**/api/executions?*", (route) =>
    route.fulfill({ json: { jobs: [job], approvals, limit: 100 } }),
  );
  await page.route("**/api/executions/control", async (route) => {
    const body = route.request().postDataJSON();
    calls.push(body);
    if (body.action.type === "allow-once") approvals = [];
    else job.cancel_requested_at = "2026-09-08T00:00:01Z";
    await route.fulfill({ json: { accepted: true } });
  });
  await page.goto("/");
  // Outside focus can collapse the Workbench exchange. The full Dialogue
  // canvas does not expose the collapsed-history control.
  await openWorkspaceDesk(page);
  await openInput(page);
  await composerAction(page, "查看交流记录");
  await expect(page.locator(".conversation-heading")).toHaveCount(0);
  const trigger = page.locator(".inspector-toggle");
  const workspace = page.locator(".app > .workspace");
  await page.getByLabel("AI 输入内容").fill("打开执行记录时保留的草稿");
  await openExecutionPanel(page);
  const dialog = page.getByRole("complementary", {
    name: "Morphz 信息",
    exact: true,
  });
  await dialog.getByText("工具执行记录", { exact: true }).click();
  await expect(dialog.getByText("需要你的批准")).toBeVisible();
  for (const width of [1440, 1000, 760, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const bounds = (await dialog.boundingBox())!;
    const workArea = (await workspace.boundingBox())!;
    expect(
      Math.abs(bounds.x + bounds.width - workArea.x - workArea.width),
    ).toBeLessThan(2);
    expect(bounds.x).toBeGreaterThanOrEqual(workArea.x);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(800);
    await expect(
      dialog.getByRole("button", { name: "仅允许这一次" }),
    ).toBeVisible();
    await page.screenshot({
      path: `test-results/execution-centered-${width}.png`,
    });
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await dialog.getByRole("button", { name: "仅允许这一次" }).click();
  await expect(dialog.getByText("需要你的批准")).toHaveCount(0);
  await expect(dialog.getByText("单次授权", { exact: true })).toHaveCount(0);
  await expect(
    dialog.getByText("执行节点：本机 ·", { exact: true }),
  ).toBeHidden();
  await dialog.getByRole("button", { name: "技术详情", exact: true }).click();
  await dialog
    .locator(".execution-technical")
    .getByText("执行信息", { exact: true })
    .click();
  await expect(
    dialog
      .locator(".execution-data-identity dt")
      .filter({ hasText: /^执行节点$/ }),
  ).toBeVisible();
  await expect(
    dialog.locator(".execution-data-identity dd").filter({ hasText: /^本机$/ }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "技术详情", exact: true }).click();
  expect(calls[0]!.action.type).toBe("allow-once");
  await dialog.getByRole("button", { name: "停止此项执行" }).click();
  await expect(dialog.getByText("正在停止", { exact: true })).toBeVisible();
  await expect(dialog.locator('.execution-notice[role="status"]')).toHaveText(
    "已请求停止",
  );
  await expect(dialog).not.toContainText("已撤销");
  expect(calls[1]!.action.type).toBe("cancel-job");
  expect(calls[1]!.action.revision).toBe(7);
  await expect(
    dialog.getByRole("button", { name: "停止此项执行" }),
  ).toBeDisabled();
  // A delayed hover hint owns Escape while open. Move off the action
  // before checking the panel shortcut, including on slow screenshots.
  await page.mouse.move(1, 1);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await page.screenshot({ path: "test-results/execution-dialog.png" });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(await openInput(page)).toHaveValue("打开执行记录时保留的草稿");
  await page.getByLabel("隐藏侧边栏").click();
  // Losing focus has hidden the unpinned exchange; reopen it explicitly.
  await openInput(page);
  await trigger.click();
  await expect
    .poll(async () => {
      const collapsed = (await dialog.boundingBox())!;
      return Math.abs(collapsed.x + collapsed.width - 1440);
    })
    .toBeLessThan(2);
  await page.mouse.move(1, 1);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  for (const width of [760, 390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await openInput(page);
    const composer = page.getByRole("region", { name: "AI 输入", exact: true });
    const execution = (await trigger.boundingBox())!;
    expect(execution.y - (await workspace.boundingBox())!.y).toBeLessThan(48);
    await expect(composer.getByLabel("执行记录与审批")).toHaveCount(0);
    expect(
      await composer.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await trigger.focus();
    await expect(page.getByRole("button", { name: "显示右侧栏" })).toHaveCount(
      1,
    );
    // The execution control is now outside the composer. Keyboard focus can
    // legitimately collapse an unpinned input; reopening restores its tools.
    await openInput(page);
    const tools = composer.locator(".composer-action-bar");
    await expect(
      tools.getByRole("button", { name: "新建或添加", exact: true }),
    ).toBeVisible();
    await expect(
      tools.getByRole("button", { name: "执行设置", exact: true }),
    ).toBeVisible();
    const toolBounds = (await tools.boundingBox())!;
    expect(toolBounds.x).toBeGreaterThanOrEqual(0);
    expect(toolBounds.x + toolBounds.width).toBeLessThanOrEqual(width);
    await expect(page.getByLabel("更多输入选项")).toHaveCount(0);
    await expect(page.locator(".conversation-heading")).toHaveCount(0);
  }
});
