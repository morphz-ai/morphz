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

test("Code 吸顶线程轨仅切换本会话活动线程，支持总览与单线程双视角，结束后移除", async ({
  page,
}, info) => {
  const activity: ExecutionActivity = {
    available: true,
    truncated: false,
    openWorkComplete: true,
    threads: [],
    objectives: [],
  };
  const runtime = {
    ...disconnectedRuntime,
    configured: true,
    connected: true,
    activity,
  };
  const inputs: PlatformHistory["inputs"] = [];
  const fixture = await mockPlatformConversation(page, () => ({
    inputs,
    runtime,
  }));
  const time = "2026-10-12T04:10:00Z";
  const input = fixture.input(
    "code-origin",
    "同时检查搜索组件与键盘导航",
    time,
  );
  inputs.push(
    input,
    ...Array.from({ length: 15 }, (_, i) =>
      fixture.input(
        `old-${i}`,
        `普通对话 ${i}`,
        new Date(Date.parse(time) + 1000 * (i + 1)).toISOString(),
      ),
    ),
  );
  const thread = (id: string, title: string, phase: "running" | "waiting" = "running") => ({
    ...fixture.scope,
    id,
    title,
    inputId: input.id,
    rootId: "code-root",
    sessionId: "code-session",
    contextId: "code-context",
    kind: "execution" as const,
    phase,
    lifecycle: "open" as const,
    revision: 1,
    updatedAt: time,
  });
  const a = thread("thread-a", "核对搜索结果");
  const b = thread("thread-b", "验证键盘导航", "waiting");
  const done = thread("thread-old", "先前的修改");
  const end = (t: typeof a) => ({
    ...t,
    phase: "idle" as const,
    lifecycle: "completed" as const,
    revision: 2,
  });
  activity.threads.push(
    a,
    b,
    end(done),
    done,
    { ...thread("chat", "普通消息"), kind: "dialogue_turn", inputId: "old-1" },
    { ...thread("other", "其他会话"), conversationId: "elsewhere" },
  );
  const urls: string[] = [];
  await page.route("**/api/executions?*", (route) => {
    urls.push(route.request().url());
    const jobs = [a, b].map((t) => ({
      id: `job-${t.id}`,
      revision: 1,
      thread_id: t.id,
      session_id: t.sessionId,
      context_id: t.contextId,
      tool_name: "read",
      target_id: "local",
      request_loaded: false,
      status: "succeeded",
      created_at: time,
      updated_at: time,
      annotation: { intent: `步骤：${t.title}` },
    }));
    return route.fulfill({ json: { jobs, approvals: [], limit: 100 } });
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await enableExperimentalApps(page);
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await page.getByRole("button", { name: "打开Code", exact: true }).click();

  const view = page.locator(".code-view");
  const strip = view.getByRole("region", { name: "并发执行线程" });
  const pillA = strip.getByRole("button", { name: /核对搜索结果/ });
  const pillB = strip.getByRole("button", { name: /验证键盘导航/ });
  await expect(pillA).toBeVisible();
  await expect(pillB).toBeVisible();

  // Waiting thread is prioritized first with waiting visual state
  await expect(pillB).toHaveClass(/is-waiting/);

  // Overview mode shows live task cards for concurrent threads
  await strip.getByRole("button", { name: /总览/ }).click();
  await expect(view).toHaveAttribute("data-view", "overview");
  await expect(view.locator(".code-live-card")).toHaveCount(2);

  // Switch between active thread pills & load steps strictly for selected thread
  for (const [pill, t] of [
    [pillA, a],
    [pillB, b],
  ] as const) {
    await pill.click();
    await expect(view).toHaveAttribute("data-view", "focus");
    await expect(view.locator(".code-step")).toHaveCount(1);
    await expect(view.locator(".code-step")).toContainText(`步骤：${t.title}`);
    expect(urls.some((url) => url.includes(t.id))).toBe(true);
  }
  await page.screenshot({ path: info.outputPath("two-threads.png") });

  // Finish b -> removed from strip, a remains active
  activity.threads.push(end(b));
  await fixture.refresh();
  await expect(pillB).toHaveCount(0);
  await expect(pillA).toBeVisible();
  await expect(view.locator(".code-step")).toContainText(`步骤：${a.title}`);

  // Finish a -> strip shows empty active status
  activity.threads.push(end(a));
  await fixture.refresh();
  await expect(pillA).toHaveCount(0);
  await expect(view.getByText("暂无活动执行线程")).toBeVisible();
});
