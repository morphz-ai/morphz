import { expect, type Page } from "@playwright/test";
import sharp from "sharp";
import {
  assertPaintedSweep,
  paintedSweepTimes,
  type PaintedSweepFrame,
} from "./fixtures/painted-sweep.js";
import type { PlatformHistory } from "../apps/web/src/platform-client.js";
import {
  disconnectedRuntime,
  type ExecutionActivity,
} from "../packages/core/src/conversation.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";
import {
  openInput,
  openExecutionPanel,
  composerAction,
  settleTransitions,
  openWorkspaceDesk,
} from "./interaction-helpers.js";
import { selectSolidBackdrop } from "./settings-helpers.js";

// Real isolated Host/identity and mounted renderer; Runtime status/receipts are
// controlled. No provider, original business input, or cancellation is run.
async function prepare(page: Page) {
  const inputs: PlatformHistory["inputs"] = [];
  const resultReply = {
    available: true,
    truncated: false,
    text: '{"ok":true,"fixture":"TEST receipt"}',
  };
  const resultReads: string[] = [];
  const resultHttp = { status: 200 };
  const jobs = { secondStatus: "succeeded" };
  const activity = {
    connected: true,
    available: true,
    phase: "running",
    summary: undefined as string | undefined,
    controlState: undefined as "active" | "paused" | undefined,
    waitKinds: undefined as string[] | undefined,
    readScopes: undefined as ExecutionActivity["readScopes"],
    lifecycle: "open" as "open" | "completed" | "failed" | "cancelled",
  };
  const fixture = await mockPlatformConversation(page, () => ({
    inputs,
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: activity.connected,
      deliveries: inputs.map((input) => ({
        inputId: input.id,
        state: "running" as const,
        error: null,
        retryable: false,
        cancellable: true,
      })),
      activity: {
        available: activity.available,
        readScopes: activity.readScopes,
        truncated: false,
        threads: inputs.map((input) => ({
          ...fixture.scope,
          id: "TEST-ui-thread",
          inputId: input.id,
          rootId: "TEST-ui-root",
          sessionId: "TEST-ui-session",
          contextId: "TEST-ui-context",
          kind: "execution" as const,
          title: "TEST 交付人物设定与五场戏大纲",
          phase: activity.phase,
          summary: activity.summary,
          controlState: activity.controlState,
          waitKinds: activity.waitKinds,
          lifecycle: activity.lifecycle,
          revision: 1,
          updatedAt: input.createdAt,
          continuation: {
            mode: "supplement" as const,
            inputId: input.id,
            threadId: "TEST-ui-thread",
            generation: 1,
          },
        })),
      },
      attention: { available: true, approvals: [] },
    },
  }));
  inputs.push(
    fixture.input(
      "TEST-ui-input",
      "TEST 核对工作界面，不修改原件。",
      "2026-10-09T12:00:00Z",
    ),
  );
  await page.route("**/api/platform/bootstrap", async (route) => {
    const response = await route.fetch(),
      body = await response.json();
    body.capabilities.directedInput = true;
    await route.fulfill({ response, json: body });
  });
  await page.route("**/api/executions?*", (route) =>
    route.fulfill({
      json: {
        jobs: [0, 1].map((index) => ({
          id: `TEST-ui-job-${index}`,
          revision: 1,
          session_id: "TEST-ui-session",
          context_id: "TEST-ui-context",
          thread_id: "TEST-ui-thread",
          tool_name: "host_morphz",
          target_id: "local",
          status: index === 0 ? "succeeded" : jobs.secondStatus,
          request: { action: "script", script: { action: "read-workflow" } },
          result_event_id: `TEST-ui-result-${index}`,
          created_at: `2026-10-09T12:00:0${index}Z`,
          updated_at: `2026-10-09T12:00:0${index}Z`,
        })),
        approvals: [],
        limit: 100,
      },
    }),
  );
  await page.route("**/api/executions/result?*", (route) => {
    resultReads.push(new URL(route.request().url()).searchParams.get("jobId")!);
    return route.fulfill({
      status: resultHttp.status,
      json:
        resultHttp.status === 200
          ? resultReply
          : { message: "TEST 无法读取结果" },
    });
  });
  const writes: string[] = [];
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await openInput(page);
  const input = page.getByRole("textbox", { name: "AI 输入内容", exact: true });
  await input.fill("TEST 未发送的原草稿");
  page.on("request", (request) => {
    if (!["GET", "HEAD"].includes(request.method()))
      writes.push(new URL(request.url()).pathname);
  });
  const card = page.locator('.human-message[data-input-id="TEST-ui-input"]');
  const panel = page.getByRole("complementary", {
    name: "Morphz 信息",
    exact: true,
  });
  return {
    card,
    input,
    panel,
    writes,
    fixture,
    activity,
    resultReply,
    resultReads,
    resultHttp,
    jobs,
  };
}

test("查看右栏活动不是固定：未固定交流点击画布收起，执行继续且草稿与显示选择保留", async ({
  page,
}, info) => {
  const f = await prepare(page);
  await openWorkspaceDesk(page);
  const input = await openInput(page);
  const draft = "TEST 右栏活动不等于固定，收起不丢草稿，不停止工作。";
  await input.fill(draft);
  await openExecutionPanel(page);
  const panel = page.locator(".primary-panel");
  const reading = page.locator(".exchange-panel > .conversation");
  const outside = page.getByRole("heading", { name: "应用管理", exact: true });
  for (const details of [false, true]) {
    if (details)
      await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
    await openInput(page);
    if (!(await reading.isVisible()))
      await composerAction(page, "查看交流记录");
    await expect(
      page.getByRole("button", { name: "固定输入框", exact: true }),
    ).toHaveAttribute("aria-pressed", "false");
    await expect(
      page.getByRole("button", { name: /^(取消)?固定交流记录$/ }),
    ).toHaveCount(0);
    await outside.click();
    await expect(panel).toHaveAttribute("data-interaction", "hidden");
    await expect(input).toHaveCount(0);
    await expect(reading).toHaveCount(0);
    await expect(f.panel).toBeVisible();
    await openInput(page);
    await expect(reading).toBeVisible();
    await expect(input).toHaveValue(draft);
    await composerAction(page, "固定输入框");
    await outside.click();
    await expect(reading).toBeVisible();
    await expect(input).toHaveValue(draft);
    await composerAction(page, "收起交流记录");
    await outside.click();
    await expect(input).toHaveValue(draft);
    await expect(reading).toHaveCount(0);
    await composerAction(page, "取消固定输入框");
    await composerAction(page, "查看交流记录");
    await composerAction(page, "收起 AI 输入框");
    await expect(input).toHaveCount(0);
    await expect(reading).toHaveCount(0);
    await openInput(page);
    await expect(reading).toBeVisible();
    await expect(input).toHaveValue(draft);
    await outside.click();
    await expect(panel).toHaveAttribute("data-interaction", "hidden");
  }
  await page.screenshot({
    path: info.outputPath("activity-open-exchange-collapsed.png"),
  });
  expect(f.activity.phase).toBe("running");
  // The selected application may finish an authorized read during navigation.
  // Only these typed read endpoints use POST; business/control writes remain
  // forbidden while merely inspecting activity.
  expect(
    f.writes.filter(
      (path) =>
        ![
          "/api/platform/scripts/editor/head",
          "/api/platform/cognitive-apps/list",
        ].includes(path),
    ),
  ).toEqual([]);
});

test("结构化结果直接阅读内容与说明，引用可展开，Raw 保留确切原文且切换不重读", async ({
  page,
}, info) => {
  const f = await prepare(page);
  const body = "TEST 修复后请重试。\n下一行仍是原文，不是 Markdown。";
  const note = "TEST 先读取所属集当前版本，再创建分场。";
  f.resultReply.text = JSON.stringify({
    body,
    generating: false,
    inputId: "TEST-source-input",
    note,
    ok: true,
    projectId: "TEST-source-project",
    selection: "",
  });
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const first = f.panel.locator(".execution-job").nth(1);
  await first.getByRole("button", { name: "查看结果", exact: true }).click();
  const result = first.getByRole("region", { name: "返回结果", exact: true });
  await expect(result.getByRole("group", { name: "结果视图" })).toBeVisible();
  await expect(result.getByText(body, { exact: true })).toBeVisible();
  await expect(result.getByText(note, { exact: true })).toBeVisible();
  await expect(
    result.getByText("TEST-source-input", { exact: true }),
  ).toBeHidden();
  for (const appearance of ["light", "dark"]) {
    await page.evaluate((appearance) => {
      document
        .querySelector(".app")!
        .setAttribute("data-appearance", appearance);
      document.documentElement.setAttribute("data-appearance", appearance);
    }, appearance);
    await settleTransitions(page);
    await f.panel.screenshot({
      path: info.outputPath(`structured-result-${appearance}.png`),
    });
  }
  await result.getByText("引用与分页", { exact: true }).click();
  await expect(
    result.getByText("TEST-source-input", { exact: true }),
  ).toBeVisible();
  await result.getByText("引用与分页", { exact: true }).press("Enter");
  await expect(
    result.getByText("TEST-source-input", { exact: true }),
  ).toBeHidden();
  const raw = result.getByRole("button", { name: "Raw", exact: true });
  await raw.focus();
  await raw.press("Enter");
  await expect(raw).toHaveAttribute("aria-pressed", "true");
  await expect(result.locator(".execution-data-raw")).toHaveText(
    f.resultReply.text,
  );
  const readable = result.getByRole("button", { name: "结果", exact: true });
  await readable.focus();
  await readable.press("Space");
  await expect(readable).toHaveAttribute("aria-pressed", "true");
  await expect(result.getByText(body, { exact: true })).toBeVisible();
  await first.getByRole("button", { name: "查看结果", exact: true }).click();
  await expect(result).toHaveCount(0);
  expect(f.resultReads).toEqual(["TEST-ui-job-0"]);
  expect(f.writes).toEqual([]);
  await expect(f.input).toHaveValue("TEST 未发送的原草稿");
});

test("技术详情按参数层级展示，Raw 保留原请求，执行标识按需读取且不改执行", async ({
  page,
}, info) => {
  const f = await prepare(page);
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const first = f.panel.locator(".execution-job").nth(1);
  await first.getByRole("button", { name: "技术详情", exact: true }).click();
  const technical = first.locator(".execution-technical");
  await expect(
    technical.getByRole("group", { name: "参数视图" }),
  ).toBeVisible();
  await expect(
    technical.getByText("read-workflow", { exact: true }),
  ).toBeVisible();
  for (const appearance of ["light", "dark"]) {
    await page.evaluate((appearance) => {
      document
        .querySelector(".app")!
        .setAttribute("data-appearance", appearance);
      document.documentElement.setAttribute("data-appearance", appearance);
    }, appearance);
    await settleTransitions(page);
    await f.panel.screenshot({
      path: info.outputPath(`structured-technical-${appearance}.png`),
    });
  }
  await technical.getByRole("button", { name: "Raw", exact: true }).click();
  await expect(technical.locator(".execution-data-raw")).toHaveText(
    JSON.stringify(
      { action: "script", script: { action: "read-workflow" } },
      null,
      2,
    ),
  );
  await technical.getByText("执行信息", { exact: true }).click();
  await expect(
    technical.getByText("TEST-ui-job-0", { exact: true }),
  ).toBeVisible();
  await expect(technical.getByText("local", { exact: true })).toBeVisible();
  await technical.getByRole("button", { name: "参数", exact: true }).click();
  await expect(
    technical.getByText("read-workflow", { exact: true }),
  ).toBeVisible();
  await first.getByRole("button", { name: "技术详情", exact: true }).click();
  await expect(technical).toHaveCount(0);
  expect(f.resultReads).toEqual([]);
  expect(f.writes).toEqual([]);
  await expect(f.input).toHaveValue("TEST 未发送的原草稿");
});

test("结构化失败与未知字段保留，大整数不丢精度，HTML 与链接只是数据", async ({
  page,
}) => {
  const f = await prepare(page);
  f.resultReply.text =
    '{"ok":false,"message":"TEST 所属集版本过时","code":"conflict","futureField":{"integer":9007199254740993,"html":"<script>window.untrustedResult=true</script>","url":"https://example.invalid/do-not-fetch"}}';
  const outbound: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("example.invalid")) outbound.push(request.url());
  });
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const first = f.panel.locator(".execution-job").first();
  await first.getByRole("button", { name: "查看结果", exact: true }).click();
  const result = first.getByRole("region", { name: "返回结果", exact: true });
  await expect(
    result.getByText("TEST 所属集版本过时", { exact: true }),
  ).toBeVisible();
  const message = result.getByText("TEST 所属集版本过时", { exact: true });
  for (const appearance of ["light", "dark"]) {
    await page.evaluate((appearance) => {
      document
        .querySelector(".app")!
        .setAttribute("data-appearance", appearance);
      document.documentElement.setAttribute("data-appearance", appearance);
    }, appearance);
    const colors = await message.evaluate((el) => {
      const expected = document.createElement("span");
      expected.style.color = "var(--danger)";
      el.parentElement!.append(expected);
      const colors = [
        getComputedStyle(el).color,
        getComputedStyle(expected).color,
      ];
      expected.remove();
      return colors;
    });
    expect(colors[0]).toBe(colors[1]);
    // A succeeded tool invocation is not proof that the domain write succeeded.
    await expect(
      first.getByRole("img", { name: "已完成", exact: true }),
    ).toBeVisible();
    await expect(result.locator("[data-returned-false=true]")).toHaveCount(1);
  }
  await expect(
    result.getByText("9007199254740993", { exact: true }),
  ).toBeVisible();
  await expect(
    result.getByText("<script>window.untrustedResult=true</script>", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(result.locator("script,a,img,iframe")).toHaveCount(0);
  expect(
    await page.evaluate(() => Reflect.get(window, "untrustedResult")),
  ).toBeUndefined();
  expect(outbound).toEqual([]);
  await result.getByRole("button", { name: "Raw", exact: true }).click();
  await expect(result.locator(".execution-data-raw")).toHaveText(
    f.resultReply.text,
  );
  expect(f.writes).toEqual([]);
});

test("长列表与其余字段按需展开，重复字段和列表序号不丢失", async ({ page }) => {
  const f = await prepare(page);
  const fields = Array.from(
    { length: 19 },
    (_, i) => `"field${i}":"TEST field ${i}"`,
  );
  f.resultReply.text = `{${fields.join(",")},"repeat":"TEST first repeated","repeat":"TEST second repeated","items":[${Array.from({ length: 20 }, (_, i) => `"TEST item ${i + 1}"`).join(",")}]}`;
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const first = f.panel.locator(".execution-job").nth(1);
  await first.getByRole("button", { name: "查看结果", exact: true }).click();
  const result = first.getByRole("region", { name: "返回结果", exact: true });
  await expect(
    result.getByText("TEST field 15", { exact: true }),
  ).toBeVisible();
  await expect(result.getByText("TEST field 16", { exact: true })).toHaveCount(
    0,
  );
  await result.locator("summary").filter({ hasText: "其余字段" }).click();
  await expect(
    result.getByText("TEST field 18", { exact: true }),
  ).toBeVisible();
  await expect(
    result.getByText("TEST first repeated", { exact: true }),
  ).toBeVisible();
  await expect(
    result.getByText("TEST second repeated", { exact: true }),
  ).toBeVisible();
  await result.locator("summary").filter({ hasText: "列表" }).click();
  await expect(result.getByText("TEST item 16", { exact: true })).toBeVisible();
  await expect(result.getByText("TEST item 17", { exact: true })).toHaveCount(
    0,
  );
  await result.locator("summary").filter({ hasText: "其余条目" }).click();
  await expect(result.getByText("TEST item 20", { exact: true })).toBeVisible();
  await expect(result.locator('ol[start="17"] > li')).toHaveCount(4);
  await result.getByRole("button", { name: "Raw", exact: true }).click();
  await expect(result.locator(".execution-data-raw")).toHaveText(
    f.resultReply.text,
  );
  expect(f.resultReads).toEqual(["TEST-ui-job-0"]);
  expect(f.writes).toEqual([]);
  await expect(f.input).toHaveValue("TEST 未发送的原草稿");
});

test("标记截断的合法 JSON 前缀仍显示原文，不伪装完整结构化结果", async ({
  page,
}) => {
  const f = await prepare(page);
  f.resultReply.text = '{"ok":true,"body":"TEST 完整语法但只是一段前缀"}';
  f.resultReply.truncated = true;
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const first = f.panel.locator(".execution-job").first();
  await first.getByRole("button", { name: "查看结果", exact: true }).click();
  const result = first.getByRole("region", { name: "返回结果", exact: true });
  await expect(result.getByRole("group", { name: "结果视图" })).toHaveCount(0);
  await expect(result.getByText("原始文本", { exact: true })).toBeVisible();
  await expect(result.locator(".execution-data-raw")).toHaveText(
    f.resultReply.text,
  );
  await expect(result).toContainText("64,000");
  expect(f.writes).toEqual([]);
});

test("步骤两排共用图标中轴并收紧间距，亮暗窄窗和缩放仍可准确点击", async ({
  page,
}, info) => {
  const f = await prepare(page);
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const first = f.panel.locator(".execution-job").nth(1);
  const button = first.getByRole("button", { name: "查看结果", exact: true });
  for (const [width, height, zoom] of [
    [1440, 960, 1],
    [760, 540, 1],
    [760, 540, 2],
  ]) {
    await page.setViewportSize({ width: width!, height: height! });
    await page.evaluate((zoom) => {
      (document.querySelector(".app") as HTMLElement).style.zoom = String(zoom);
    }, zoom!);
    for (const appearance of ["dark", "light"]) {
      await page.evaluate((appearance) => {
        document
          .querySelector(".app")!
          .setAttribute("data-appearance", appearance);
        document.documentElement.setAttribute("data-appearance", appearance);
      }, appearance);
      await settleTransitions(page);
      await button.scrollIntoViewIfNeeded();
      await f.panel.screenshot({
        path: info.outputPath(`alignment-${width}-${zoom}-${appearance}.png`),
      });
      const metrics = await first.evaluate((el) => {
        const rect = (selector: string) =>
          el.querySelector(selector)!.getBoundingClientRect();
        const title = rect("header strong");
        const check = rect(".job-status svg");
        const eye = rect('[aria-label="查看结果"] svg');
        const header = rect("header");
        const meta = rect(".execution-step-meta");
        const time = rect(".execution-step-time");
        return {
          iconAxis: check.x + check.width / 2 - (eye.x + eye.width / 2),
          titleAlignment:
            title.y + title.height / 2 - (check.y + check.height / 2),
          textAxis: title.x - time.x,
          rowGap: meta.y - header.bottom,
        };
      });
      expect(Math.abs(metrics.iconAxis)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(metrics.titleAlignment)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(metrics.textAxis)).toBeLessThanOrEqual(0.5);
      expect(metrics.rowGap / zoom!).toBeCloseTo(2, 2);
      const box = (await button.boundingBox())!;
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      const hit = await button.evaluate((el, point) => {
        const hit = document.elementFromPoint(point.x, point.y);
        return {
          matches: hit === el || (hit !== null && el.contains(hit)),
          element: hit ? `${hit.tagName}.${hit.getAttribute("class")}` : null,
        };
      }, point);
      expect(hit.matches, JSON.stringify({ width, zoom, appearance, point, hit })).toBe(true);
      await page.mouse.click(point.x, point.y);
      const receipt = first.locator(".execution-result pre");
      await expect(receipt).toBeVisible();
      await expect(receipt).toBeInViewport();
      await expect(receipt).toContainText("TEST receipt");
      await button.click();
      await expect(first.locator(".execution-result")).toHaveCount(0);
    }
  }
  expect(f.resultReads).toEqual(["TEST-ui-job-0"]);
  expect(f.writes).toEqual([]);
  await expect(f.input).toHaveValue("TEST 未发送的原草稿");
});

test.describe("触控步骤对齐", () => {
  test.use({ hasTouch: true });
  test("圆圈和操作图标仍共用中轴，保留完整触控点击区", async ({ page }) => {
    const f = await prepare(page);
    await openExecutionPanel(page);
    await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
    expect(
      await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
    ).toBe(true);
    const first = f.panel.locator(".execution-job").nth(1);
    const button = first.getByRole("button", { name: "查看结果", exact: true });
    await button.scrollIntoViewIfNeeded();
    const check = (await first.locator(".job-status svg").boundingBox())!;
    const eye = (await button.locator("svg").boundingBox())!;
    expect(
      Math.abs(check.x + check.width / 2 - (eye.x + eye.width / 2)),
    ).toBeLessThanOrEqual(0.5);
    const box = (await button.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await expect(first.locator(".execution-result pre")).toBeVisible();
    const result = first.getByRole("region", { name: "返回结果", exact: true });
    for (const name of ["Raw", "结果"]) {
      const mode = result.getByRole("button", { name, exact: true });
      const modeBox = (await mode.boundingBox())!;
      expect(modeBox.width).toBeGreaterThanOrEqual(44);
      expect(modeBox.height).toBeGreaterThanOrEqual(44);
      await page.touchscreen.tap(
        modeBox.x + modeBox.width / 2,
        modeBox.y + modeBox.height / 2,
      );
      await expect(mode).toHaveAttribute("aria-pressed", "true");
    }
    await button.click();
    await expect(first.locator(".execution-result")).toHaveCount(0);
    await first.getByRole("button", { name: "技术详情", exact: true }).click();
    const identity = first
      .locator(".execution-technical summary")
      .filter({ hasText: "执行信息" });
    const identityBox = (await identity.boundingBox())!;
    expect(identityBox.height).toBeGreaterThanOrEqual(44);
    await page.touchscreen.tap(
      identityBox.x + identityBox.width / 2,
      identityBox.y + identityBox.height / 2,
    );
    await expect(
      first.getByText("TEST-ui-job-0", { exact: true }),
    ).toBeVisible();
    expect(f.writes).toEqual([]);
    await expect(f.input).toHaveValue("TEST 未发送的原草稿");
  });
});

test("查看结果一次展开内容，再次收起，缓存复开及换步骤保持准确且没有写入", async ({
  page,
}, info) => {
  const f = await prepare(page);
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const first = f.panel.locator(".execution-job").nth(1);
  const button = first.getByRole("button", { name: "查看结果", exact: true });
  await button.click();
  await expect(first.locator(".execution-result pre")).toBeVisible();
  await expect(first.locator(".execution-result pre")).toContainText(
    "TEST receipt",
  );
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(first.getByText("完整返回内容", { exact: true })).toHaveCount(0);
  const region = first.getByRole("region", { name: "返回结果", exact: true });
  await expect(region).toHaveAttribute(
    "id",
    (await button.getAttribute("aria-controls"))!,
  );
  expect(f.resultReads).toEqual(["TEST-ui-job-0"]);
  await page.mouse.move(20, 200);
  await button.hover();
  await expect(page.getByRole("tooltip")).toHaveText("查看结果");
  await page.keyboard.press("Escape");
  await expect(first.locator(".execution-result pre")).toBeVisible();
  await button.click();
  await expect(first.locator(".execution-result")).toHaveCount(0);
  await expect(button).toHaveAttribute("aria-expanded", "false");
  expect(f.resultReads).toEqual(["TEST-ui-job-0"]);
  await button.press("Enter");
  await expect(first.locator(".execution-result pre")).toBeVisible();
  expect(f.resultReads).toEqual(["TEST-ui-job-0"]);
  for (const appearance of ["dark", "light"]) {
    await page.evaluate((appearance) => {
      document
        .querySelector(".app")!
        .setAttribute("data-appearance", appearance);
      document.documentElement.setAttribute("data-appearance", appearance);
    }, appearance);
    await settleTransitions(page);
    await f.panel.screenshot({
      path: info.outputPath(`result-open-${appearance}.png`),
    });
  }
  f.resultReply.text = "TEST 第二个步骤的精确结果";
  const second = f.panel.locator(".execution-job").first();
  await second.getByRole("button", { name: "查看结果", exact: true }).click();
  await expect(second.locator(".execution-result pre")).toHaveText(
    f.resultReply.text,
  );
  await expect(first.locator(".execution-result")).toHaveCount(0);
  await expect(button).toHaveAttribute("aria-expanded", "false");
  expect(f.resultReads).toEqual(["TEST-ui-job-0", "TEST-ui-job-1"]);
  await second.getByRole("button", { name: "查看结果", exact: true }).click();
  await expect(f.panel.locator(".execution-result")).toHaveCount(0);
  await expect(f.input).toHaveValue("TEST 未发送的原草稿");
  expect(f.writes).toEqual([]);
});

test("成功圆圈对勾使用可辨绿色，失败取消不冒充成功", async ({ page }, info) => {
  const f = await prepare(page);
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const first = f.panel.locator(".execution-job").nth(1);
  const second = f.panel.locator(".execution-job").first();
  const check = first.getByRole("img", { name: "已完成", exact: true });
  for (const [appearance, color] of [
    ["dark", "rgb(112, 212, 140)"],
    ["light", "rgb(24, 125, 61)"],
  ] as const) {
    await page.evaluate((appearance) => {
      document
        .querySelector(".app")!
        .setAttribute("data-appearance", appearance);
      document.documentElement.setAttribute("data-appearance", appearance);
    }, appearance);
    await settleTransitions(page);
    await expect(check).toHaveCSS("color", color);
    await expect(check.locator("svg")).toHaveCSS("width", "16px");
    await expect(check.locator("svg.lucide-circle-check")).toHaveCount(1);
    await expect(check.locator("circle")).toHaveCount(1);
    await f.panel.screenshot({
      path: info.outputPath(`success-check-${appearance}.png`),
    });
  }
  for (const [status, label] of [
    ["failed", "失败"],
    ["cancelled", "已取消"],
  ]) {
    f.jobs.secondStatus = status!;
    await f.fixture.refresh();
    await expect(second.locator(".job-status")).toHaveText(label!);
    await expect(
      second.getByRole("img", { name: "已完成", exact: true }),
    ).toHaveCount(0);
    expect(
      await second
        .locator(".job-status")
        .evaluate((el) => getComputedStyle(el).color),
    ).not.toBe("rgb(24, 125, 61)");
  }
  expect(f.writes).toEqual([]);
});

test("未完成结果重新打开会重读，空结果和截断直接显示，普通输出不执行HTML", async ({
  page,
}) => {
  const f = await prepare(page);
  f.resultReply.available = false;
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const first = f.panel.locator(".execution-job").nth(1);
  const button = first.getByRole("button", { name: "查看结果", exact: true });
  await button.click();
  await expect(first.locator(".execution-result pre")).toHaveText(
    "尚无最终结果。",
  );
  await button.click();
  await expect(first.locator(".execution-result")).toHaveCount(0);
  f.resultReply.available = true;
  f.resultReply.text = "";
  await button.click();
  await expect(first.locator(".execution-result pre")).toHaveText(
    "执行返回了空内容。",
  );
  expect(f.resultReads).toEqual(["TEST-ui-job-0", "TEST-ui-job-0"]);
  const second = f.panel.locator(".execution-job").first();
  f.resultReply.text = '<img src="TEST" onerror="alert(1)">TEST 原样输出';
  f.resultReply.truncated = true;
  await second.getByRole("button", { name: "查看结果", exact: true }).click();
  await expect(second.locator(".execution-result pre")).toHaveText(
    f.resultReply.text,
  );
  await expect(second.locator(".execution-result img")).toHaveCount(0);
  await expect(second.locator(".execution-result")).toContainText("64,000");
  expect(f.writes).toEqual([]);
});

test("结果读取失败后原按钮可重试，收起不读取或停止任务", async ({ page }) => {
  const f = await prepare(page);
  f.resultHttp.status = 503;
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const first = f.panel.locator(".execution-job").nth(1);
  const button = first.getByRole("button", { name: "查看结果", exact: true });
  await button.click();
  await expect(f.panel.locator(".execution-notice")).toContainText(
    "TEST 无法读取结果",
  );
  await expect(button).toBeEnabled();
  await expect(first.locator(".execution-result")).toHaveCount(0);
  f.resultHttp.status = 200;
  await button.click();
  await expect(first.locator(".execution-result pre")).toBeVisible();
  await button.click();
  await expect(first.locator(".execution-result")).toHaveCount(0);
  expect(f.resultReads).toEqual(["TEST-ui-job-0", "TEST-ui-job-0"]);
  await expect(f.input).toHaveValue("TEST 未发送的原草稿");
  expect(f.writes).toEqual([]);
});

test("纯图标按钮悬停与键盘显示简短名称，Escape只关闭提示、没有写入", async ({
  page,
}, info) => {
  const f = await prepare(page);
  await f.card.hover();
  const copy = f.card.getByRole("button", { name: "复制消息", exact: true });
  const share = f.card.getByRole("button", { name: "分享图片", exact: true });
  const stop = f.card.getByRole("button", {
    name: "停止这次处理",
    exact: true,
  });
  const supplement = f.card.getByRole("button", {
    name: "补充要求",
    exact: true,
  });
  for (const [button, name] of [
    [copy, "复制消息"],
    [share, "分享图片"],
    [stop, "停止"],
    [supplement, "补充要求"],
  ] as const) {
    // The footer is intentionally hover-only. Enter from outside and await
    // its existing finite fade before targeting a different action.
    await page.mouse.move(20, 200);
    await f.card.hover();
    await settleTransitions(page);
    await button.hover();
    const hint = page.getByRole("tooltip");
    await expect(hint).toHaveText(name);
    await expect(hint).toBeVisible();
    await expect(button).toHaveAttribute(
      "aria-describedby",
      (await hint.getAttribute("id")) as string,
    );
    await page.screenshot({
      path: info.outputPath(`message-hint-${name}.png`),
    });
    await hint.hover();
    await expect(hint).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
  }
  await copy.focus();
  await page.keyboard.press("Tab");
  await expect(share).toBeFocused();
  await expect(page.getByRole("tooltip")).toHaveText("分享图片");
  await page.keyboard.press("Tab");
  await expect(stop).toBeFocused();
  await expect(page.getByRole("tooltip")).toHaveText("停止");
  await page.screenshot({ path: info.outputPath("message-stop-tooltip.png") });
  await page.keyboard.press("Escape");
  await expect(stop).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(supplement).toBeFocused();
  await expect(page.getByRole("tooltip")).toHaveText("补充要求");
  await expect(f.input).toHaveValue("TEST 未发送的原草稿");
  expect(f.writes).toEqual([]);
});

test("活动详情运行标识会动，已完成为图标，时间与工具按钮同一行，真实结果仍可展开", async ({
  page,
}, info) => {
  const f = await prepare(page);
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const status = f.panel.locator(
    ".execution-origin-status[data-status=running]",
  );
  await expect(status).toHaveText("执行中");
  const flow = status.locator(".execution-signal-flow");
  await expect(flow).toBeVisible();
  const offset = await flow.evaluate(
    (el) => getComputedStyle(el).strokeDashoffset,
  );
  await expect
    .poll(() => flow.evaluate((el) => getComputedStyle(el).strokeDashoffset))
    .not.toBe(offset);
  const jobs = f.panel.locator(".execution-job");
  await expect(jobs).toHaveCount(2);
  for (const job of await jobs.all()) {
    await expect(job.locator(".job-status")).toHaveText("");
    await expect(
      job.getByRole("img", { name: "已完成", exact: true }),
    ).toBeVisible();
    const technical = job.getByRole("button", {
        name: "技术详情",
        exact: true,
      }),
      result = job.getByRole("button", { name: "查看结果", exact: true });
    await expect(technical).toHaveText("");
    await expect(result).toHaveText("");
    const time = await job.locator("time").boundingBox(),
      a = await technical.boundingBox(),
      b = await result.boundingBox();
    expect(
      Math.abs(a!.y + a!.height / 2 - (b!.y + b!.height / 2)),
    ).toBeLessThan(2);
    expect(
      Math.abs(time!.y + time!.height / 2 - (a!.y + a!.height / 2)),
    ).toBeLessThan(2);
    expect((await job.boundingBox())!.height).toBeLessThan(100);
  }
  const first = jobs.first(),
    technical = first.getByRole("button", { name: "技术详情", exact: true });
  await technical.click();
  await expect(technical).toHaveAttribute("aria-expanded", "true");
  const parameters = first.locator(".execution-technical");
  await expect(
    parameters.getByText("read-workflow", { exact: true }),
  ).toBeVisible();
  await parameters.getByRole("button", { name: "Raw", exact: true }).click();
  await expect(parameters.locator(".execution-data-raw")).toContainText(
    '"read-workflow"',
  );
  await technical.click();
  await expect(first.locator(".execution-technical")).toHaveCount(0);
  await first.getByRole("button", { name: "查看结果", exact: true }).click();
  await expect(first.locator(".execution-result pre")).toContainText(
    "TEST receipt",
  );
  for (const appearance of ["dark", "light"]) {
    await page.evaluate((appearance) => {
      document
        .querySelector(".app")!
        .setAttribute("data-appearance", appearance);
      document.documentElement.setAttribute("data-appearance", appearance);
    }, appearance);
    await settleTransitions(page);
    await f.panel.screenshot({
      path: info.outputPath(`execution-details-${appearance}.png`),
    });
  }
  await expect(f.input).toHaveValue("TEST 未发送的原草稿");
  expect(f.writes).toEqual([]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(flow).toHaveCSS("animation-name", "none");
});

test("活动顶行的补充和停止使用图标，明暗、窄窗与放大始终共用中轴", async ({
  page,
}, info) => {
  const f = await prepare(page);
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const actions = f.panel.locator(".execution-origin-actions");
  const supplement = actions.getByRole("button", { name: "补充", exact: true });
  const stop = actions.getByRole("button", { name: "停止", exact: true });
  await expect(supplement).toBeEnabled();
  await expect(stop).toBeEnabled();
  await expect(actions.locator("svg")).toHaveCount(2);
  const header = f.panel.locator(".execution-detail-header");
  await expect(
    header.getByRole("button", { name: "返回活动列表" }),
  ).toBeVisible();
  await expect(header.locator(".execution-origin-status")).toHaveText("执行中");
  await supplement.hover();
  await expect(page.getByRole("tooltip")).toHaveText("补充要求");
  await supplement.focus();
  await page.keyboard.press("Tab");
  await expect(stop).toBeFocused();
  await expect(page.getByRole("tooltip")).toHaveText("停止当前执行");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await expect(header).toBeVisible();
  for (const appearance of ["light", "dark"]) {
    await page.evaluate((appearance) => {
      document.documentElement.dataset.appearance = appearance;
      (document.querySelector(".app") as HTMLElement).dataset.appearance =
        appearance;
    }, appearance);
    await settleTransitions(page);
    const stopPaint = await stop.evaluate((node) => {
      const css = getComputedStyle(node);
      const glyph = getComputedStyle(node.querySelector("svg")!);
      return {
        background: css.backgroundColor,
        foreground: css.color.match(/[\d.]+/g)!.map(Number),
        glyphColor: glyph.color,
        fill: glyph.fill,
        strokeWidth: glyph.strokeWidth,
      };
    });
    expect(stopPaint.background).toBe("rgba(0, 0, 0, 0)");
    expect(stopPaint.foreground).toEqual(
      appearance === "light" ? [180, 35, 44] : [242, 139, 145],
    );
    expect(stopPaint.foreground[0]! - stopPaint.foreground[1]!).toBeGreaterThan(
      30,
    );
    expect(stopPaint.foreground[0]! - stopPaint.foreground[2]!).toBeGreaterThan(
      30,
    );
    expect(stopPaint.fill).toBe(stopPaint.glyphColor);
    expect(stopPaint.strokeWidth).toBe("0px");
    for (const [width, zoom] of [
      [1440, 1],
      [760, 1],
      [390, 1],
      [1440, 2],
    ] as const) {
      await page.setViewportSize({ width, height: 960 });
      await page.locator(".app").evaluate((app, zoom) => {
        (app as HTMLElement).style.zoom = String(zoom);
      }, zoom);
      await settleTransitions(page);
      const geometry = await actions.evaluate((root) => {
        const header = root.closest(".execution-detail-header")!;
        const bounds = header.getBoundingClientRect();
        const status = header
          .querySelector(".execution-origin-status > svg")!
          .getBoundingClientRect();
        return [...root.querySelectorAll("button")].map((button) => {
          const box = button.getBoundingClientRect();
          const glyph = button.querySelector("svg")!.getBoundingClientRect();
          const css = getComputedStyle(button);
          return {
            top: box.top,
            bottom: box.bottom,
            width: box.width,
            height: box.height,
            glyphCenter: (glyph.top + glyph.bottom) / 2,
            statusCenter: (status.top + status.bottom) / 2,
            font: css.font,
            margin: css.margin,
            inside: box.left >= bounds.left && box.right <= bounds.right,
          };
        });
      });
      expect(geometry).toHaveLength(2);
      const [a, b] = geometry;
      for (const key of [
        "top",
        "bottom",
        "width",
        "height",
        "glyphCenter",
      ] as const)
        expect(Math.abs(a![key] - b![key])).toBeLessThan(0.5);
      expect(a!.font).toBe(b!.font);
      expect(geometry.every((button) => button.margin === "0px")).toBe(true);
      expect(geometry.every((button) => button.inside)).toBe(true);
      expect(Math.abs(a!.glyphCenter - a!.statusCenter)).toBeLessThan(0.5);
      await expect(supplement).toHaveText("");
      await expect(stop).toHaveText("");
      await info.attach(`${appearance}-${width}-${zoom}-actions`, {
        body: JSON.stringify(geometry),
        contentType: "application/json",
      });
      await f.panel.screenshot({
        path: info.outputPath(`${appearance}-${width}-${zoom}-actions.png`),
      });
    }
  }
  await expect(f.input).toHaveValue("TEST 未发送的原草稿");
  expect(f.writes).toEqual([]);
});

test("当前标题使用主题色、进展可读扫光；系统及应用减少动画、暂停、终态与失联都不假装执行", async ({
  page,
}, info) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const f = await prepare(page);
  await selectSolidBackdrop(page);
  f.activity.summary =
    "两份样式表已重写完成，正在核对组件类名与构建产物是否一致";
  await f.fixture.refresh();
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const status = f.panel.locator(".execution-origin-status");
  const title = f.panel.locator(".execution-origin-title");
  const summary = f.panel.locator(
    ".execution-origin > .execution-activity-summary",
  );
  await expect(summary).toHaveText(f.activity.summary);
  await expect(summary).toHaveAttribute("data-motion-active");
  await expect(summary).toHaveCSS("animation-name", "execution-summary-sweep");
  const position = await summary.evaluate(
    (node) => getComputedStyle(node).backgroundPosition,
  );
  await expect
    .poll(() =>
      summary.evaluate((node) => getComputedStyle(node).backgroundPosition),
    )
    .not.toBe(position);
  for (const [sample, text] of [
    ["wrapped", f.activity.summary],
    ["short", "编译 v8 覆盖层"],
  ] as const) {
    f.activity.summary = text;
    await f.fixture.refresh();
    await expect(summary).toHaveText(text);
    for (const appearance of ["light", "dark"] as const) {
      await page.evaluate((appearance) => {
        document.documentElement.dataset.appearance = appearance;
        document.querySelector<HTMLElement>(".app")!.dataset.appearance =
          appearance;
      }, appearance);
      await settleTransitions(page);
      await expect(title).toHaveCSS(
        "color",
        appearance === "light" ? "rgb(24, 24, 27)" : "rgb(244, 244, 245)",
      );
      await expect(summary).toHaveCSS("background-clip", "text");
      await expect(summary).toHaveCSS("animation-duration", "1.8s");
      const shine = await summary.evaluate((node) => {
        const css = getComputedStyle(node);
        return {
          image: css.backgroundImage,
          duration: css.animationDuration,
          weight: css.fontWeight,
        };
      });
      expect(shine.duration).toBe("1.8s");
      expect(shine.image).toContain("linear-gradient");
      expect(shine.image).not.toContain("rgb(255, 255, 255)");
      expect(shine.weight).toBe("500");
      for (const width of [1440, 760]) {
        await page.setViewportSize({ width, height: 700 });
        await settleTransitions(page);
        // Capture the same glyphs without the specular band. Compare actual
        // luminance gain, not CSS time or a colored pixel that only changes hue.
        const inlineStyle = await summary.getAttribute("style");
        await summary.evaluate((node) => {
          const base =
            getComputedStyle(node).backgroundImage.match(/rgba?\([^)]+\)/)![0];
          (node as HTMLElement).style.backgroundImage =
            `linear-gradient(${base}, ${base})`;
        });
        const baseline = await sharp(
          await summary.screenshot({ animations: "allow" }),
        )
          .removeAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        await summary.evaluate((node, style) => {
          if (style === null) node.removeAttribute("style");
          else node.setAttribute("style", style);
        }, inlineStyle);
        const highlights: PaintedSweepFrame[] = [];
        for (const time of paintedSweepTimes) {
          await summary.evaluate(async (node, time) => {
            const animations = node.getAnimations();
            for (const animation of animations) {
              animation.pause();
              animation.currentTime = time;
            }
            await Promise.all(animations.map((animation) => animation.ready));
            await new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            );
          }, time);
          const frame = await summary.screenshot({
            animations: "allow",
            path: info.outputPath(
              `white-sweep-${sample}-${appearance}-${width}-${time}.png`,
            ),
          });
          await info.attach(
            `painted-sweep-${sample}-${appearance}-${width}-${time}`,
            {
              body: frame,
              contentType: "image/png",
            },
          );
          const { data, info: pixels } = await sharp(frame)
            .removeAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true });
          expect(pixels.width).toBe(baseline.info.width);
          expect(pixels.height).toBe(baseline.info.height);
          expect(pixels.channels).toBe(baseline.info.channels);
          const painted: [number, number][] = [];
          let maximumGain = 0;
          for (let y = 0; y < pixels.height; y++) {
            for (let x = 0; x < pixels.width; x++) {
              const offset = (y * pixels.width + x) * pixels.channels;
              const [r, g, b] = data.subarray(offset, offset + 3);
              const [br, bg, bb] = baseline.data.subarray(offset, offset + 3);
              maximumGain = Math.max(maximumGain, r! - br!, g! - bg!, b! - bb!);
              const lit = r! - br! > 35 && g! - bg! > 35 && b! - bb! > 35;
              if (lit) painted.push([x, y]);
            }
          }
          highlights.push({
            time,
            painted,
            maximumGain,
          });
        }
        const bounds = (await summary.boundingBox())!;
        if (sample === "short") {
          const parent = (await summary.locator("..").boundingBox())!;
          expect(bounds.width).toBeLessThan(parent.width * 0.8);
        }
        await info.attach(
          `painted-sweep-${sample}-${appearance}-${width}-travel`,
          {
            body: JSON.stringify({ highlights, width: bounds.width }),
            contentType: "application/json",
          },
        );
        assertPaintedSweep(
          highlights,
          bounds.width,
          appearance === "light" ? 115 : 60,
        );
        await page.screenshot({
          path: info.outputPath(
            `activity-focus-${sample}-${appearance}-${width}.png`,
          ),
        });
      }
    }
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(summary).toHaveCSS("animation-name", "none");
  await expect(summary).toHaveCSS("background-image", "none");
  await expect(summary).not.toHaveCSS(
    "-webkit-text-fill-color",
    "rgba(0, 0, 0, 0)",
  );
  await expect(status).toHaveText("执行中");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page
    .locator("html")
    .evaluate((node) => node.setAttribute("data-app-motion", "reduce"));
  await expect(summary).toHaveCSS("animation-name", "none");
  await page
    .locator("html")
    .evaluate((node) => node.removeAttribute("data-app-motion"));
  await expect(summary).toHaveCSS("animation-name", "execution-summary-sweep");
  await page.emulateMedia({ forcedColors: "active" });
  await expect(summary).toHaveCSS("animation-name", "none");
  await expect(summary).toHaveCSS("background-image", "none");
  await page.emulateMedia({ forcedColors: "none" });
  for (const [phase, lifecycle, controlState, kind] of [
    ["idle", "open", "paused", "paused"],
    ["waiting", "open", "active", "waiting"],
    ["running", "completed", "active", "ended"],
    ["idle", "failed", "active", "failed"],
  ] as const) {
    Object.assign(f.activity, { phase, lifecycle, controlState });
    await f.fixture.refresh();
    await expect(status).toHaveAttribute("data-status", kind);
    await expect(summary).not.toHaveAttribute("data-motion-active");
    await expect(summary).toHaveCSS("animation-name", "none");
    await expect(status.locator(".execution-signal-flow")).toHaveCount(0);
  }
  Object.assign(f.activity, {
    phase: "running",
    lifecycle: "open",
    connected: false,
  });
  await f.fixture.refresh();
  await expect(status).toHaveAttribute("data-status", "unknown");
  await expect(summary).toHaveCount(0);
  await expect(
    f.panel.getByRole("button", { name: "停止", exact: true }),
  ).toBeDisabled();
  expect(f.writes).toEqual([]);
});

test("触控活动操作都有完整点击高度且彼此对齐，不影响草稿", async ({
  browser,
}, info) => {
  const context = await browser.newContext({
    hasTouch: true,
    viewport: { width: 760, height: 960 },
  });
  const page = await context.newPage();
  try {
    const f = await prepare(page);
    await openExecutionPanel(page);
    await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
    const actions = f.panel.locator(".execution-origin-actions");
    const supplement = actions.getByRole("button", {
      name: "补充",
      exact: true,
    });
    const stop = actions.getByRole("button", { name: "停止", exact: true });
    const a = (await supplement.boundingBox())!,
      b = (await stop.boundingBox())!;
    expect(a.height).toBe(44);
    expect(b.height).toBe(44);
    expect(a.width).toBeGreaterThanOrEqual(44);
    expect(b.width).toBeGreaterThanOrEqual(44);
    expect(a.y).toBe(b.y);
    await supplement.tap();
    await expect(page.getByRole("group", { name: "补充目标" })).toContainText(
      "TEST 交付人物设定与五场戏大纲",
    );
    await expect(f.input).toHaveValue("TEST 未发送的原草稿");
    expect(f.writes).toEqual([]);
    await page.screenshot({ path: info.outputPath("touch-actions.png") });
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await context.close();
  }
});

test("窄窗与200%缩放提示不被裁切，移开或滚动撤下提示、按钮位置不变", async ({
  page,
}) => {
  const f = await prepare(page);
  await page.getByRole("button", { name: "隐藏侧边栏", exact: true }).click();
  await page.setViewportSize({ width: 760, height: 540 });
  await page.locator(".app").evaluate((node) => {
    // The shell is viewport-height; emulate zoom without doubling the
    // physical canvas, as in the other exchange-frame zoom tests.
    (node as HTMLElement).style.zoom = "2";
    (node as HTMLElement).style.height = "calc(100dvh / 2)";
  });
  const button = f.card.getByRole("button", { name: "补充要求", exact: true });
  // Resizing and zoom both re-anchor conversation scroll. Let the layout
  // settle before centering the footer, then verify the real pointer path.
  await button.scrollIntoViewIfNeeded();
  await button.evaluate((node) =>
    node.scrollIntoView({ block: "center", behavior: "instant" }),
  );
  await expect(button).toBeInViewport({ ratio: 1 });
  const reveal = async () => {
    const card = (await f.card.boundingBox())!;
    const target = (await button.boundingBox())!;
    const centerX = target.x + target.width / 2;
    const entry = {
      x: Math.min(card.x + card.width - 6, centerX),
      y: card.y + card.height - 8,
    };
    expect(
      await f.card.evaluate(
        (node, { x, y }) => node.contains(document.elementFromPoint(x, y)),
        entry,
      ),
    ).toBe(true);
    await page.mouse.move(entry.x, entry.y);
    await expect
      .poll(() =>
        button.evaluate((node) => {
          const rect = node.getBoundingClientRect();
          return node.contains(
            document.elementFromPoint(
              rect.x + rect.width / 2,
              rect.y + rect.height / 2,
            ),
          );
        }),
      )
      .toBe(true);
    await page.mouse.move(centerX, target.y + target.height / 2);
  };
  const before = await button.boundingBox();
  await reveal();
  const tip = page.getByRole("tooltip");
  await expect(tip).toHaveText("补充要求");
  const box = (await tip.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(760);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(540);
  expect(await button.boundingBox()).toEqual(before);
  await page.mouse.move(20, 200);
  await expect(tip).toHaveCount(0);
  await reveal();
  await expect(tip).toBeVisible();
  await page.mouse.wheel(0, -120);
  await expect(tip).toHaveCount(0);
  await expect(f.input).toHaveValue("TEST 未发送的原草稿");
  expect(f.writes).toEqual([]);
});

test("根活动仅实际运行时有动效，等待、失败、结束及断线都按真实状态呈现", async ({
  page,
}) => {
  const f = await prepare(page);
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const status = f.panel.locator(".execution-origin-status");
  for (const [phase, lifecycle, kind, label] of [
    ["waiting", "open", "waiting", "等待中（未提供具体原因）"],
    ["idle", "completed", "ended", "已结束"],
    ["idle", "failed", "failed", "执行失败"],
    ["idle", "cancelled", "cancelled", "已取消"],
  ] as const) {
    Object.assign(f.activity, { phase, lifecycle });
    await f.fixture.refresh();
    await expect(status).toHaveAttribute("data-status", kind);
    await expect(status).toHaveText(label);
    await expect(status.locator(".execution-signal-flow")).toHaveCount(0);
  }
  Object.assign(f.activity, {
    phase: "running",
    lifecycle: "open",
    connected: false,
    available: false,
  });
  await f.fixture.refresh();
  await expect(status).toHaveAttribute("data-status", "unknown");
  await expect(status).toHaveText("状态待核对");
  await expect(status.locator(".execution-signal-flow")).toHaveCount(0);
  await expect(
    f.panel.getByRole("button", { name: "停止", exact: true }),
  ).toBeDisabled();
  await expect(
    f.panel.getByRole("img", { name: "已完成", exact: true }),
  ).toHaveCount(2);
  await expect(f.input).toHaveValue("TEST 未发送的原草稿");
  expect(f.writes).toEqual([]);
});

test("历史读取失败不抹掉当前执行，跨范围失败和真实断线仍保守禁用控制", async ({
  page,
}, info) => {
  const f = await prepare(page);
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  f.activity.summary = "TEST 正在核对当前执行，不用历史结果猜状态";
  f.activity.available = false;
  f.activity.readScopes = [
    {
      contextId: "TEST-ui-context",
      currentAvailable: true,
      historyAvailable: false,
    },
    {
      contextId: "TEST-unavailable-context",
      currentAvailable: false,
      historyAvailable: false,
    },
  ];
  await f.fixture.refresh();
  const status = f.panel.locator(".execution-origin-status");
  await expect(status).toHaveAttribute("data-status", "running");
  await expect(f.panel.locator(".execution-origin")).toContainText(
    f.activity.summary,
  );
  await expect(
    f.panel.getByRole("button", { name: "停止", exact: true }),
  ).toBeDisabled();
  await expect(
    f.panel.getByRole("button", { name: "补充", exact: true }),
  ).toHaveCount(0);
  await expect(f.panel).toContainText("部分后台状态暂不可用");
  for (const appearance of ["light", "dark"]) {
    await page.evaluate((appearance) => {
      document
        .querySelector(".app")!
        .setAttribute("data-appearance", appearance);
      document.documentElement.setAttribute("data-appearance", appearance);
    }, appearance);
    await settleTransitions(page);
    await f.panel.screenshot({
      path: info.outputPath(`activity-partial-read-${appearance}.png`),
    });
  }
  f.activity.readScopes[0]!.currentAvailable = false;
  await f.fixture.refresh();
  await expect(status).toHaveAttribute("data-status", "unknown");
  await expect(
    f.panel.locator(".execution-origin .execution-activity-summary"),
  ).toHaveCount(0);
  f.activity.readScopes[0]!.currentAvailable = true;
  f.activity.available = true;
  await f.fixture.refresh();
  await expect(status).toHaveAttribute("data-status", "running");
  await expect(f.panel).toContainText("历史记录刷新失败，当前活动状态可用");
  await f.panel.screenshot({
    path: info.outputPath("activity-history-unavailable-dark.png"),
  });
  f.activity.connected = false;
  await f.fixture.refresh();
  await expect(status).toHaveAttribute("data-status", "unknown");
  await expect(status.locator(".execution-signal-flow")).toHaveCount(0);
  await expect(f.input).toHaveValue("TEST 未发送的原草稿");
  expect(f.writes).toEqual([]);
});

test("只有等待类别的开放执行仍可补充，点击只准备原目标草稿而不发送", async ({
  page,
}) => {
  const f = await prepare(page);
  Object.assign(f.activity, { phase: "idle", waitKinds: ["user_input"] });
  await f.fixture.refresh();
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  await expect(f.panel.locator(".execution-origin-status")).toHaveText(
    "等待用户回复",
  );
  const action = f.panel.getByRole("button", { name: "补充", exact: true });
  await expect(action).toBeEnabled();
  await action.click();
  await expect(page.getByRole("group", { name: "补充目标" })).toContainText(
    "TEST 交付人物设定与五场戏大纲",
  );
  await expect(f.input).toHaveValue("TEST 未发送的原草稿");
  expect(f.writes).toEqual([]);
});

test("技术和结果提示是按钮名称，Escape不退出活动，点击提示不触发操作", async ({
  page,
}) => {
  const f = await prepare(page);
  await openExecutionPanel(page);
  await f.panel.locator('[data-thread-id="TEST-ui-thread"]').click();
  const first = f.panel.locator(".execution-job").first();
  for (const name of ["技术详情", "查看结果"] as const) {
    const button = first.getByRole("button", { name, exact: true });
    await button.hover();
    const hint = page.getByRole("tooltip");
    await expect(hint).toHaveText(name);
    await hint.click();
    await expect(
      first.locator(".execution-technical,.execution-result"),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(hint).toHaveCount(0);
    await expect(first).toBeVisible();
  }
  await expect(f.input).toHaveValue("TEST 未发送的原草稿");
  expect(f.writes).toEqual([]);
});
