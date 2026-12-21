import { expect } from "@playwright/test";
import {
  test,
  mockPlatformConversation,
} from "./platform-conversation-fixture.js";
import {
  disconnectedRuntime,
  type ExecutionActivity,
} from "../packages/core/src/conversation.js";
import type { PlatformHistory } from "../apps/web/src/platform-client.js";
import { enableExperimentalApps } from "./interaction-helpers.js";

test("中途打开 Code 自动恢复已执行的修改、命令和当前进度，按需审阅", async ({
  page,
}, info) => {
  const activity: ExecutionActivity = {
    available: true,
    truncated: false,
    openWorkComplete: true,
    threads: [],
    objectives: [],
  };
  const inputs: PlatformHistory["inputs"] = [];
  const runtime = {
    ...disconnectedRuntime,
    configured: true,
    connected: true,
    activity,
  };
  const fixture = await mockPlatformConversation(page, () => ({
    inputs,
    runtime,
  }));
  const input = fixture.input(
    "code-resume-input",
    "修复快速切换项目时搜索结果串到新项目的问题",
    "2026-10-12T04:10:00Z",
  );
  inputs.push(input);
  const threadId = "code-resume-thread";
  activity.threads.push({
    ...fixture.scope,
    id: threadId,
    inputId: input.id,
    rootId: "code-resume-root",
    sessionId: "code-resume-session",
    contextId: "code-resume-context",
    kind: "execution",
    title: input.body,
    summary: "正在验证切换时序",
    phase: "running",
    lifecycle: "open",
    revision: 2,
    updatedAt: "2026-10-12T04:12:00Z",
  });
  const jobs = ["read", "search", "edit", "exec", "edit", "exec"].map(
    (name, i) => ({
      id: `code-job-${i}`,
      tool_call_id: `call-${i}`,
      thread_id: threadId,
      session_id: "code-resume-session",
      context_id: "code-resume-context",
      target_id: "local",
      revision: 1,
      tool_name: name,
      status: i === 5 ? "running" : i === 3 ? "failed" : "succeeded",
      request_loaded: false,
      created_at: `2026-10-12T04:10:0${i + 1}Z`,
      updated_at: "2026-10-12T04:11:00Z",
      exit_code: i === 3 ? 1 : null,
      result_event_id: i < 5 ? `receipt-${i}` : null,
      annotation: {
        intent: [
          "检查搜索框的状态更新",
          "定位项目切换时未失效的异步请求",
          "让过期请求不再更新搜索结果",
          "运行搜索组件测试",
          "补齐切换后清空输入的分支",
          "重新运行搜索组件回归测试",
        ][i],
      },
    }),
  );
  const requests: string[] = [];
  await page.route("**/api/executions?*", (r) =>
    r.fulfill({
      json: { jobs: [...jobs].reverse(), approvals: [], limit: 100 },
    }),
  );
  await page.route("**/api/executions/request?*", (r) => {
    requests.push(r.request().url());
    const edit = r.request().url().includes("code-job-2");
    return r.fulfill({
      json: {
        ...jobs[edit ? 2 : 3],
        request_loaded: true,
        request: edit
          ? {
              path: "src/Search.tsx",
              edits: [
                {
                  old_text: "setResults(items);",
                  new_text: "if (active) setResults(items);",
                },
              ],
            }
          : { command: "npm test -- Search" },
      },
    });
  });
  await page.route("**/api/executions/result?*", (r) =>
    r.fulfill({
      json: {
        available: true,
        truncated: false,
        text: JSON.stringify({
          exit_code: 1,
          output: "Search: expected empty results",
        }),
      },
    }),
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await expect(
    page.getByText(input.body, { exact: true }).first(),
  ).toBeVisible();
  await enableExperimentalApps(page);
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await page.getByRole("button", { name: "打开Code", exact: true }).click();
  const view = page.locator(".code-view");
  const steps = view.locator(".code-step");
  await expect(steps).toHaveCount(6);
  await expect(steps.first()).toContainText("检查搜索框");
  await expect(steps.last()).toHaveAttribute("data-running", "true");
  expect(requests).toHaveLength(0);
  await page.screenshot({ path: info.outputPath("resume.png") });
  await steps.nth(2).getByText("审阅").click();
  await expect(view.getByLabel("写入内容").locator("pre")).toHaveText(
    "if (active) setResults(items);",
  );
  expect(requests[0]).toContain(input.id);
  await steps.nth(2).getByText("审阅").click();
  await steps.nth(3).getByText("退出码 1").click();
  await expect(steps.nth(3).locator(".language-sh")).toHaveText(
    "npm test -- Search",
  );
  await steps.nth(3).getByText("查看输出").click();
  await expect(steps.nth(3).locator("pre:visible").last()).toHaveText(
    "Search: expected empty results",
  );
  await page.screenshot({ path: info.outputPath("command.png") });
});
