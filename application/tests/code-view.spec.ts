import { expect } from "@playwright/test";
import {
  test,
  mockPlatformConversation,
} from "./platform-conversation-fixture.js";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import type { LiveMessage } from "../packages/core/src/live-conversation.js";
import type { PlatformHistory } from "../apps/web/src/platform-client.js";
import { enableExperimentalApps, openInput } from "./interaction-helpers.js";

test("从普通对话进入 Code，保留草稿、实时执行与按输入读取的历史", async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(() => {
    const streams = new Set<EventSource>();
    Reflect.set(window, "codeStreams", streams);
    window.EventSource = new Proxy(window.EventSource, {
      construct(target, args) {
        if (
          !/\/conversations\/[^/]+\/stream$/.test(
            new URL(String(args[0]), location.href).pathname,
          )
        )
          return Reflect.construct(target, args);
        const s = {
          onmessage: null,
          close: () => streams.delete(s),
        } as unknown as EventSource;
        streams.add(s);
        return s;
      },
    });
  });
  const inputs: PlatformHistory["inputs"] = [];
  const runtime = { ...disconnectedRuntime, configured: true, connected: true };
  const fixture = await mockPlatformConversation(page, () => ({
    inputs,
    runtime,
  }));
  const input = fixture.input(
    "TEST-code-input",
    "修复搜索框清空后仍显示旧结果的问题，并运行测试。",
    "2026-10-12T04:10:00Z",
  );
  input.textQuotes = [
    {
      id: "a63c39f5-9172-4ac1-96f1-b55fa5040711",
      text: "清空搜索框后，上一轮请求返回的结果又出现了。",
      comment: "这里要注意请求返回的先后顺序。",
      source: {
        kind: "message",
        ...fixture.scope,
        title: "Morphz",
        messageId: "TEST-source-private-metadata",
        inputId: input.id,
        createdAt: input.createdAt,
      },
    },
  ];
  inputs.push(input);
  const base = {
    ...fixture.scope,
    inputId: input.id,
    rootId: "TEST-code-root",
    artifactId: null,
    text: "",
  };
  const messages: LiveMessage[] = [
    {
      ...base,
      id: "plan",
      kind: "progress",
      text: "先复现清空搜索框的场景，再检查异步请求的返回顺序。",
      createdAt: "2026-10-12T04:10:01Z",
    },
    {
      ...base,
      id: "tool:read",
      kind: "tool",
      createdAt: "2026-10-12T04:10:02Z",
      tool: {
        name: "read",
        arguments: JSON.stringify({ path: "src/Search.tsx" }),
        status: "success",
        intent: "检查搜索组件的状态更新",
      },
    },
    {
      ...base,
      id: "tool:edit",
      kind: "tool",
      createdAt: "2026-10-12T04:10:03Z",
      tool: {
        name: "edit",
        arguments: JSON.stringify({
          path: "src/Search.tsx",
          edits: [
            {
              old_text: "setResults(items);",
              new_text: "if (current) setResults(items);",
            },
          ],
        }),
        status: "success",
        intent: "忽略已失效请求的返回值",
        result: "已修改 src/Search.tsx",
      },
    },
    {
      ...base,
      id: "tool:exec",
      kind: "tool",
      createdAt: "2026-10-12T04:10:04Z",
      tool: {
        name: "exec",
        arguments: JSON.stringify({ cwd: "web", command: "npm test" }),
        status: "running",
        intent: "运行搜索组件回归测试",
      },
    },
    {
      ...base,
      id: "summary",
      kind: "reply",
      createdAt: "2026-10-12T04:10:05Z",
      text: "### 搜索结果更新\n\n**已修改** `Search.tsx`。\n\n- 忽略过期响应\n- 保留当前输入\n\n```ts\nconst current = query === latest;\n```",
    },
  ];
  const publish = () =>
    page.evaluate((messages) => {
      for (const s of Reflect.get(window, "codeStreams") as Set<EventSource>)
        s.onmessage?.call(
          s,
          new MessageEvent("message", {
            data: JSON.stringify({
              connected: true,
              reset: true,
              removed: [],
              messages,
            }),
          }),
        );
    }, messages);
  const scopes: string[] = [];
  await page.route("**/api/executions?*", (route) => {
    scopes.push(route.request().url());
    return route.fulfill({
      json: {
        jobs: [
          {
            id: "TEST-code-job",
            revision: 1,
            session_id: "TEST-code-session",
            context_id: "TEST-code-context",
            thread_id: "TEST-code-thread",
            tool_name: "read",
            target_id: "local",
            status: "succeeded",
            request: { path: "src/history.ts" },
            created_at: "2026-10-12T04:10:02Z",
            updated_at: "2026-10-12T04:10:03Z",
            annotation: { intent: "检查历史文件" },
          },
        ],
        approvals: [],
        limit: 100,
      },
    });
  });
  await page.goto("/");
  const dialogue = page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true });
  await dialogue.click();
  await expect(
    page.getByText(input.body, { exact: true }).first(),
  ).toBeVisible();
  const draft = "再检查一次键盘操作";
  await (await openInput(page)).fill(draft);
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, "codeStreams").size))
    .toBeGreaterThan(0);
  await publish();
  await enableExperimentalApps(page);
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await page
    .getByRole("button", { name: "打开Code", exact: true })
    .filter({ hasNotText: "Morphz Code" })
    .click();
  const view = page.locator(".code-view");
  await expect(view).toHaveAccessibleName("Code");
  await expect(view.locator('.code-prompt').getByText(input.body)).toBeVisible();
  await expect(view.locator(".code-step")).toHaveCount(3);
  await expect(view.getByText("执行中", { exact: true })).toBeVisible();
  await expect(view.getByText("npm test", { exact: false })).toHaveCount(0);
  await expect(
    view.getByRole("button", { name: "查看引用 1 的原文" }),
  ).toBeVisible();
  await expect(view.locator(".text-quote-comment")).toHaveText(
    input.textQuotes[0]!.comment!,
  );
  await expect(view.locator(".code-prompt")).not.toContainText(
    /TEST-source-private-metadata|用户选中的外部内容|对引用 1 的评论|conversationId/,
  );
  await expect(
    view.getByRole("heading", { name: "搜索结果更新" }),
  ).toBeVisible();
  await expect(view.locator(".code-prose li")).toHaveCount(2);
  await expect(view.locator(".code-prose .tok-keyword").first()).toHaveText(
    "const",
  );
  await page.screenshot({ path: info.outputPath("timeline.png") });
  await view.locator(".sent-text-quote").hover();
  await expect(
    page.locator(".sent-text-quote-preview:visible").first(),
  ).toContainText(input.textQuotes[0]!.text);
  await page.mouse.move(0, 0);
  messages[3]!.tool = {
    ...messages[3]!.tool!,
    status: "failed",
    result: '{"exit_code":1,"output":"1 failed"}',
  };
  await publish();
  await expect(view.getByText("退出码 1")).toBeVisible();
  await view.getByText("审阅").click();
  await expect(view.getByLabel("替换前").locator("pre")).toHaveText(
    "setResults(items);",
  );
  await expect(view.getByLabel("写入内容").locator("pre")).toHaveText(
    "if (current) setResults(items);",
  );
  await expect(view.locator(".code-after .tok-keyword")).toHaveText("if");
  await page.screenshot({ path: info.outputPath("review.png") });
  await view.getByText("审阅").click();
  await view.getByText("退出码 1").click();
  const expanded = view.locator(".code-step[open]");
  await expect(expanded.locator("pre .language-sh")).toHaveText("npm test");
  await expect(expanded.locator("pre:visible").last()).toHaveText("1 failed");
  await expanded.getByText("执行结果", { exact: true }).click();
  await expect(expanded.locator(".language-json:visible")).toContainText(
    '\n  "exit_code": 1,',
  );
  await expanded.getByText("原始文本", { exact: true }).last().click();
  await expect(expanded.locator("pre:visible").last()).toHaveText(
    messages[3]!.tool!.result!,
  );
  await view.getByRole("button", { name: /写入/ }).click();
  await expect(view.locator(".code-step")).toHaveCount(1);
  await view.getByRole("button", { name: /全部/ }).click();
  expect(scopes).toEqual([]);
  await view.getByRole("button", { name: "执行记录" }).click();
  await expect(view.getByText(/检查历史文件/).first()).toBeVisible();
  expect(scopes[0]).toContain(input.id);
  await view.getByRole("button", { name: "收起记录" }).click();
  const followUp = "继续修复键盘导航";
  const sent: Record<string, unknown>[] = [];
  await page.route("**/api/platform/messages", async (route) => {
    const command = route.request().postDataJSON();
    sent.push(command.operation);
    inputs.push({
      ...fixture.input(
        command.commandId,
        command.operation.body,
        new Date().toISOString(),
      ),
      projectId: command.operation.projectId,
    });
    await route.fulfill({
      status: 202,
      json: { commandId: command.commandId, entityId: command.commandId },
    });
  });
  await (await openInput(page)).fill(followUp);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({
    body: followUp,
    projectId: fixture.spaces.deskId,
    conversationId: fixture.scope.conversationId,
  });
  expect(sent[0]?.application).toBeUndefined();
  await expect(view.getByText(followUp, { exact: true })).toBeVisible();
  await dialogue.click();
  await expect(view).toBeHidden();
  await expect(
    page.locator(".human-message").filter({ hasText: followUp }),
  ).toBeVisible();
  await expect(await openInput(page)).toHaveValue(draft);
  expect(errors).toEqual([]);
});
