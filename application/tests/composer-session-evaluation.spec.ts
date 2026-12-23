import type { Page } from "@playwright/test";
import {
  test,
  expect,
  conversationClient,
} from "./project-conversation-fixture.js";
import { randomUUID } from "node:crypto";
import { platformMessageFixture } from "./platform-message-fixture.js";
import {
  applicationFailure,
  invokeApplication,
} from "../packages/application/src/application.js";
import type {
  ApplicationInvocation,
  ApplicationReply,
} from "../packages/core/src/application-api.js";
import type { SessionEvaluationSnapshot } from "../packages/core/src/session-evaluation.js";
import {
  openInput,
  openComposerSettings,
  settleTransitions,
  navigateWorkspace,
} from "./interaction-helpers.js";
import { chooseReasoning } from "./reasoning-helpers.js";
import { openSettings } from "./settings-helpers.js";

type Host = Awaited<ReturnType<typeof platformMessageFixture>>;
const model = "isolated-project-conversation-model";
const other = "TEST-other-model";
const cloudModel = "gpt-6.2-sol";
test.use({ extraModels: [other, cloudModel] });

/** Actual App, IPC invocation shape, local Human ingress and durable outbox.
 * Only policy receipts/catalog/connected presentation are controlled; Runtime
 * dispatch is stopped. The separate actual-Rust suite proves physical requests. */
async function fixture(page: Page, host: Host, missing = false, writable = false) {
  const calls: ApplicationInvocation[] = [];

  let gate: Promise<void> | undefined, release: (() => void) | undefined;
  let capacityGate: Promise<void> | undefined,
    releaseCapacity: (() => void) | undefined;
  let requestedCapacity: number | null = null,
    capacityRevision = 0;
  const state = {
    missing,
    runtimeModel: model,
    runtimeEffort: "low" as SessionEvaluationSnapshot["defaults"]["reasoningEffort"],
    version: 1,
    loseWrite: false,
    failCapacity: false,
    independentLimits: null as { outputTokens: number | null } | null,
    loseCapacityWrite: false,
    holdCapacity() {
      capacityGate = new Promise<void>((resolve) => {
        releaseCapacity = resolve;
      });
    },
    releaseCapacity() {
      releaseCapacity?.();
      capacityGate = undefined;
    },
    calls,
    hold() {
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    release() {
      release?.();
      gate = undefined;
    },
  };
  function snapshot(scope: {
    projectId: string;
    conversationId: string;
  }): SessionEvaluationSnapshot {
    return {
      scope: {
        projectId: scope.projectId,
        conversationId: scope.conversationId,
        kind: "global",
      },
      runtimeSessionId: state.missing ? null : "TEST-session",
      defaults: state.missing
        ? { model: null, reasoningEffort: null }
        : { model: state.runtimeModel, reasoningEffort: state.runtimeEffort },
      source: state.missing ? "not_started" : "runtime",
      canUpdate: !state.missing,
      readOnlyReason: state.missing ? "not_started" : null,
      fingerprint: state.missing ? null : state.version.toString(16).padStart(64, "0"),
    };
  }
  function budgetReply(request: ApplicationInvocation): ApplicationReply {
    const policy = snapshot(
      request.params as { projectId: string; conversationId: string },
    );
    const smaller = policy.defaults.model === other;
    const separate = state.independentLimits;
    const physicalInput = separate ? 262144 : smaller ? 114688 : 229376;
    return {
      ok: true,
      value: {
        scope: policy.scope,
        source: policy.source,
        inputTokens: state.missing
          ? null
          : Math.min(requestedCapacity ?? physicalInput, physicalInput),
        windowTokens:
          state.missing || separate ? null : smaller ? 131072 : 262144,
        outputTokens: state.missing
          ? null
          : separate
            ? separate.outputTokens
            : smaller
              ? 16384
              : 32768,
        model: policy.defaults.model,
        capacitySource:
          separate && !separate.outputTokens
            ? "runtime-default"
            : "provider-route-model-config",
        contextId: "TEST-context",
        runtimeSessionId: "TEST-session",
        requestedTokens: requestedCapacity,
        physicalInputTokens: physicalInput,
        revision: capacityRevision,
        canUpdate: policy.canUpdate,
        usage: state.missing
          ? null
          : {
              contextId: "TEST-context",
              sessionId: "TEST-session",
              model: policy.defaults.model ?? model,
              physicalModel: policy.defaults.model ?? model,
              inputTokens: separate ? 169651 : smaller ? 32768 : 209715,
              accuracy: separate ? "exact" : "heuristic-estimate",
              providerReported: !!separate,
              measuredAt: "2026-10-28T00:00:00Z",
              sequence: 1,
            },
      },
    };
  }
  await page.exposeBinding(
    "__evaluationHostInvoke",
    async (
      _source,
      request: ApplicationInvocation,
    ): Promise<ApplicationReply> => {
      calls.push(structuredClone(request));
      if (request.method === "session-context-budget.read") {
        await capacityGate;
        if (state.failCapacity)
          return {
            ok: false,
            error: {
              status: 503,
              code: "unavailable",
              message: "TEST 容量读取失败",
            },
          };
        return budgetReply(request);
      }
      if (request.method === "session-context-budget.update") {
        const params = request.params as {
          expectedRevision: number;
          requestedTokens: number | null;
        };
        if (params.expectedRevision !== capacityRevision)
          return {
            ok: false,
            error: {
              status: 409,
              code: "conflict",
              message: "TEST 容量已经变化",
            },
          };
        capacityRevision++;
        requestedCapacity = params.requestedTokens;
        if (state.loseCapacityWrite) {
          state.loseCapacityWrite = false;
          return {
            ok: false,
            error: {
              status: 503,
              code: "unavailable",
              message: "TEST 容量回执未知",
            },
          };
        }
        return budgetReply(request);
      }
      if (request.method === "session-evaluation.read")
        return {
          ok: true,
          value: snapshot(
            request.params as { projectId: string; conversationId: string },
          ),
        };
      if (request.method === "session-evaluation.update") {
        await gate;
        const patch = request.params as {
          projectId: string; conversationId: string; expectedFingerprint: string;
          defaults: SessionEvaluationSnapshot["defaults"];
        };
        expect(writable).toBe(true);
        expect(patch.expectedFingerprint).toEqual(snapshot(patch).fingerprint);
        state.runtimeModel = patch.defaults.model ?? model;
        state.runtimeEffort = patch.defaults.reasoningEffort;
        state.version++;
        if (state.loseWrite) {
          state.loseWrite = false;
          return { ok: false, error: { status: 503, code: "unavailable", message: "保存回执丢失" } };
        }
        return { ok: true, value: snapshot(patch) };
      }
      if (request.method === "models")
        return {
          ok: true,
          value: {
            current: model,
            options: [model, other].map((id) => ({
              id,
              label: id,
              supported_reasoning_efforts: [
                "none",
                "low",
                "medium",
                "high",
                "max",
              ],
            })),
            reasoning: {
              current: "low",
              levels: ["none", "low", "medium", "high", "max"],
            },
          },
        };
      try {
        if (request.method === "composer-preferences.update") await gate;
        let value = await invokeApplication(
          host.session(),
          request.method,
          request.params,
          request.identityGeneration || "TEST-evaluation-generation",
          new AbortController().signal,
        );
        const connected = (runtime: Record<string, unknown>) => ({
          ...runtime,
          configured: true,
          connected: true,
          model,
        });
        if (request.method === "platform.bootstrap") {
          const boot = value as Record<string, unknown>;
          value = {
            ...boot,
            capabilities: {
              ...(boot.capabilities as object),
              modelSettings: true,
              sessionEvaluationSettings: writable,
            },
          };
        }
        if (request.method === "runtime.snapshot")
          value = connected(value as Record<string, unknown>);
        else if (
          request.method === "runtime.navigation" ||
          request.method === "conversations.history"
        ) {
          const projection = value as Record<string, unknown>;
          value = {
            ...projection,
            runtime: connected(projection.runtime as Record<string, unknown>),
          };
        }
        if (
          request.method === "composer-preferences.update" &&
          state.loseWrite
        ) {
          state.loseWrite = false;
          return {
            ok: false,
            error: {
              status: 503,
              code: "unavailable",
              message: "TEST 同步回执丢失",
            },
          };
        }
        return { ok: true, value };
      } catch (error) {
        return { ok: false, error: applicationFailure(error) };
      }
    },
  );
  await page.addInitScript(() => {
    const bridge = window as unknown as {
      __evaluationHostInvoke(
        request: ApplicationInvocation,
      ): Promise<ApplicationReply>;
    };
    const subscriptions = new Set<string>();
    const listeners = new Set<
      (value: {
        id: string;
        value: {
          connected: boolean;
          messages: never[];
          contextUsages: unknown[];
        };
      }) => void
    >();
    Object.defineProperty(window, "__emitCapacityUsage", {
      value: (contextUsages: unknown[]) => {
        for (const id of subscriptions)
          for (const listener of listeners)
            listener({
              id,
              value: { connected: true, messages: [], contextUsages },
            });
      },
    });
    Object.defineProperty(window, "morphzDesktop", {
      configurable: true,
      value: {
        application: {
          invoke: (request: ApplicationInvocation) =>
            bridge.__evaluationHostInvoke(request),
          cancel() {},
          subscribe: async (id: string) => {
            subscriptions.add(id);
          },
          unsubscribe(id: string) {
            subscriptions.delete(id);
          },
          onStream: (
            listener: (value: {
              id: string;
              value: {
                connected: boolean;
                messages: never[];
                contextUsages: unknown[];
              };
            }) => void,
          ) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
      },
    });
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const input = await openInput(page);
  const settings = await openComposerSettings(page);
  const picker = settings.getByLabel(writable ? "会话模型" : "本次输入模型", { exact: true });
  await expect(picker).toBeEnabled();
  return {
    state,
    input,
    settings,
    picker,
    writes: () =>
      calls.filter((entry) => entry.method === "session-evaluation.update"),
    syncWrites: () =>
      calls.filter((entry) => entry.method === "composer-preferences.update"),
    messages: () =>
      calls.filter((entry) => entry.method === "platform.message"),
  };
}

async function enableModelSync(page: Page) {
  const settings = await openSettings(page, "输入");
  const toggle = settings.getByRole("switch", {
    name: "模型与思考档位",
    exact: true,
  });
  await toggle.click();
  await expect(toggle).toBeChecked();
  await settings.getByRole("button", { name: "关闭设置", exact: true }).click();
}

test("会话模型持续生效，仅本次覆盖在受理后清除，不改变默认值", async ({
  page, messageHost,
}, info) => {
  const f = await fixture(page, messageHost, false, true);
  const once = f.settings.getByRole("switch", { name: "仅本次发送" });
  const levels = f.settings.getByLabel("会话推理强度", { exact: true });
  await expect(f.picker).toHaveValue(model);
  await f.picker.selectOption(other);
  await chooseReasoning(levels, "high");
  await expect.poll(() => f.state.runtimeEffort).toBe("high");
  expect(f.state.runtimeModel).toBe(other);
  await expect(once).toBeEnabled();
  await settleTransitions(page);
  await page.screenshot({ path: info.outputPath("session.png") });
  const count = f.writes().length;
  await once.click();
  await f.settings.getByLabel("本次输入模型", { exact: true }).selectOption(model);
  await chooseReasoning(f.settings.getByLabel("本次输入推理强度", { exact: true }), "max");
  await page.keyboard.press("Escape");
  await f.input.fill("TEST 仅此请求覆盖");
  await f.input.press("Enter");
  await expect.poll(() => messageHost.deliveries().length).toBe(1);
  expect(messageHost.deliveries()[0]!.request.activation).toMatchObject({
    model_alias: model, reasoning_effort: "max",
  });
  await openComposerSettings(page);
  await expect(once).not.toBeChecked();
  await expect(f.picker).toHaveValue(other);
  await expect(levels.getByRole("radio", { name: "高", exact: true })).toBeChecked();
  await page.keyboard.press("Escape");
  await f.input.fill("TEST 恢复会话默认");
  await f.input.press("Enter");
  await expect.poll(() => messageHost.deliveries().length).toBe(2);
  const normal = messageHost.deliveries()[1]!;
  expect(normal.request.activation?.model_alias).toBeUndefined();
  expect(normal.request.activation?.reasoning_effort).toBeUndefined();
  expect(normal.initialSessionEvaluation).toBeUndefined();
  expect(f.writes()).toHaveLength(count);
  expect(f.syncWrites()).toHaveLength(0);
});

test("会话保存未确认不丢草稿、不重复写，重新读取后恢复", async ({ page, messageHost }, info) => {
  const f = await fixture(page, messageHost, false, true);
  await page.keyboard.press("Escape");
  await f.input.fill("TEST 保留此草稿");
  await page.setViewportSize({ width: 390, height: 844 });
  await openComposerSettings(page);
  f.state.loseWrite = true;
  await chooseReasoning(f.settings.getByLabel("会话推理强度", { exact: true }), "high");
  const retry = f.settings.getByRole("button", { name: "重新读取", exact: true });
  await expect(retry).toBeVisible();
  await expect(f.settings.getByText("未确认", { exact: true })).toBeVisible();
  await settleTransitions(page);
  await page.screenshot({ path: info.outputPath("session-narrow.png") });
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(f.settings.getByRole("radio", { name: "高", exact: true })).toBeChecked();
  expect(f.writes()).toHaveLength(1);
  expect(messageHost.deliveries()).toHaveLength(0);
  await page.keyboard.press("Escape");
  await expect(f.input).toContainText("TEST 保留此草稿");
});

test("可在同步回执到达前发送，模型和档位按本次选择冻结到请求", async ({
  page,
  messageHost,
}, info) => {
  const f = await fixture(page, messageHost);
  await page.keyboard.press("Escape");
  await enableModelSync(page);
  await f.input.fill("TEST 待同步的模型选择");
  await openComposerSettings(page);
  const effort = f.settings.getByLabel("本次输入推理强度", { exact: true });
  f.state.hold();
  try {
    await f.picker.selectOption(other);
    await expect(f.picker).toHaveValue(other);
    await chooseReasoning(effort, "max");
    await page.keyboard.press("Escape");
    await f.input.press("Enter");
    await expect.poll(() => messageHost.deliveries().length).toBe(1);
    const delivery = messageHost.deliveries()[0]!;
    expect(delivery.request.activation).toMatchObject({
      model_alias: other,
      reasoning_effort: "max",
    });
    expect(delivery.initialSessionEvaluation).toBeUndefined();
    expect(f.writes()).toHaveLength(0);
  } finally {
    f.state.release();
  }
  await expect
    .poll(
      () =>
        (
          f.syncWrites().at(-1)!.params as {
            values: { inference?: { reasoningEffort: string } };
          }
        ).values.inference?.reasoningEffort,
    )
    .toBe("max");
  await page.reload();
  await openInput(page);
  await openComposerSettings(page);
  await expect(f.picker).toHaveValue(other);
  await expect(effort.getByRole("radio", { name: "最高", exact: true })).toBeChecked();
  await settleTransitions(page);
  await page.screenshot({
    path: info.outputPath("request-model-confirmed.png"),
  });
});

test("同步回执丢失后核对实际值，保留正文并且不重放偏好写入", async ({
  page,
  messageHost,
}) => {
  const f = await fixture(page, messageHost);
  await page.keyboard.press("Escape");
  await enableModelSync(page);
  await f.input.fill("TEST 回执未知后保留的输入正文");
  await openComposerSettings(page);
  const reads = f.state.calls.filter(
    (call) => call.method === "composer-preferences.read",
  ).length;
  f.state.loseWrite = true;
  await f.picker.selectOption(other);
  await expect.poll(() => f.state.loseWrite).toBe(false);
  await page.keyboard.press("Escape");
  const settings = await openSettings(page, "输入");
  await expect
    .poll(
      () =>
        f.state.calls.filter(
          (call) => call.method === "composer-preferences.read",
        ).length,
    )
    .toBeGreaterThan(reads);
  await expect(settings).not.toContainText("同步偏好暂未确认");
  await settings.getByRole("button", { name: "关闭设置", exact: true }).click();
  await openComposerSettings(page);
  await expect(f.picker).toHaveValue(other);
  await expect(f.input).toHaveValue("TEST 回执未知后保留的输入正文");
  expect(f.syncWrites()).toHaveLength(2);
  expect(f.writes()).toHaveLength(0);
  await page.keyboard.press("Escape");
  await f.input.press("Enter");
  await expect.poll(() => messageHost.deliveries().length).toBe(1);
  expect(messageHost.deliveries()[0]!.request.activation?.model_alias).toBe(
    other,
  );
});

test("未开始的会话在首条请求携带模型，打开和选择不创建会话", async ({
  page,
  messageHost,
}) => {
  const f = await fixture(page, messageHost, true);
  await f.picker.selectOption(model);
  expect(f.writes()).toHaveLength(0);
  expect(messageHost.deliveries()).toHaveLength(0);
  await page.keyboard.press("Escape");
  await f.input.fill("TEST 首条输入带上明确选择");
  await f.input.press("Enter");
  await expect.poll(() => messageHost.deliveries().length).toBe(1);
  const delivery = messageHost.deliveries()[0]!;
  expect(delivery.request.activation?.model_alias).toBe(model);
  expect(delivery.initialSessionEvaluation).toBeUndefined();
  expect(f.writes()).toHaveLength(0);
});

test("同端模型选择跨页面和会话保留，切换页面不提交设置或输入", async ({
  page,
  messageHost,
}) => {
  const f = await fixture(page, messageHost);
  await f.picker.selectOption(other);
  await chooseReasoning(
    f.settings.getByLabel("本次输入推理强度", { exact: true }),
    "max",
  );
  // Navigate before the debounce: changing page must not discard the choice.
  await page.keyboard.press("Escape");
  const nav = page.getByRole("navigation", { name: "主导航" });
  for (const name of ["事项 0", "资料", "应用管理", "对话"]) {
    await navigateWorkspace(page, name);
    await openInput(page);
    const settings = await openComposerSettings(page);
    await expect(
      settings.getByLabel("本次输入模型", { exact: true }),
    ).toHaveValue(other);
    await expect(
      settings.getByLabel("本次输入推理强度", { exact: true }),
    ).toHaveAttribute("data-efforts", /max/);
    await expect(settings.getByRole("radio", { name: "最高", exact: true })).toBeChecked();
    await page.keyboard.press("Escape");
  }
  const source = await conversationClient(page);
  const project = { id: randomUUID(), title: "TEST 会话模型隔离" };
  const named = { id: randomUUID(), title: "TEST 独立模型会话" };
  await source.createProject(project.title, randomUUID(), project.id);
  await source.sendMessage({
    commandId: randomUUID(),
    projectId: project.id,
    conversationId: named.id,
    newConversation: { title: named.title },
    body: "TEST 建立独立会话，只入队",
  });
  await page.reload();
  const group = page.getByRole("group", {
    name: project.title + "的会话",
    exact: true,
  });
  await group.getByRole("button", { name: project.title, exact: true }).click();
  await openInput(page);
  let settings = await openComposerSettings(page);
  await expect(
    settings.getByLabel("本次输入模型", { exact: true }),
  ).toHaveValue(other);
  await expect(
    settings.getByLabel("本次输入推理强度", { exact: true }).getByRole("radio", { name: "最高" }),
  ).toBeChecked();
  await page.keyboard.press("Escape");
  const expand = group.getByRole("button", {
    name: "展开项目会话：" + project.title,
    exact: true,
  });
  if (await expand.isVisible()) await expand.click();
  await group
    .getByRole("button", { name: "打开对话：" + named.title, exact: true })
    .click();
  await openInput(page);
  settings = await openComposerSettings(page);
  await expect(
    settings.getByLabel("本次输入模型", { exact: true }),
  ).toHaveValue(other);
  await expect(
    settings.getByLabel("本次输入推理强度", { exact: true }).getByRole("radio", { name: "最高" }),
  ).toBeChecked();
  await page.keyboard.press("Escape");
  await nav.getByRole("button", { name: "对话", exact: true }).click();
  await openInput(page);
  settings = await openComposerSettings(page);
  await expect(
    settings.getByLabel("本次输入模型", { exact: true }),
  ).toHaveValue(other);
  await expect(
    settings.getByLabel("本次输入推理强度", { exact: true }).getByRole("radio", { name: "最高" }),
  ).toBeChecked();
});

test("上下文容量按需读回，模型选择和编辑正文不引起轮询", async ({
  page,
  messageHost,
}, info) => {
  const f = await fixture(page, messageHost);
  await page.keyboard.press("Escape");
  const capacity = page.getByRole("button", {
    name: "上下文容量",
    exact: true,
  });
  await expect(capacity).toHaveText("");
  await expect(capacity).toHaveAttribute(
    "aria-description",
    /256K.*80%.*预留 32K/,
  );
  f.state.holdCapacity();
  const before = f.state.calls.filter(
    (call) => call.method === "session-context-budget.read",
  ).length;
  const settings = await openComposerSettings(page);
  await settings
    .getByLabel("本次输入模型", { exact: true })
    .selectOption(other);
  expect(f.writes()).toHaveLength(0);
  expect(
    f.state.calls.filter(
      (call) => call.method === "session-context-budget.read",
    ),
  ).toHaveLength(before);
  await page.keyboard.press("Escape");
  await f.input.fill("TEST 容量慢读时仍可立即写入，正文保持。");
  await expect(f.input).toHaveValue("TEST 容量慢读时仍可立即写入，正文保持。");
  await capacity.click();
  await expect
    .poll(
      () =>
        f.state.calls.filter(
          (call) => call.method === "session-context-budget.read",
        ).length,
    )
    .toBe(before + 1);
  await expect(capacity).toHaveAttribute("aria-description", /256K/);
  f.state.runtimeModel = other;
  f.state.releaseCapacity();
  await expect(capacity).toHaveText("");
  await expect(capacity).toHaveAttribute("aria-description", /128K/);
  await expect(page.getByText("回复预留 16K", { exact: true })).toBeVisible();
  const bar = page.getByRole("progressbar", {
    name: "已用上下文",
    exact: true,
  });
  const reservedBounds = await bar
    .locator(".capacity-bar-reserved")
    .boundingBox();
  const usedBounds = await bar.locator(".capacity-bar-used").boundingBox();
  const barBounds = await bar.boundingBox();
  expect(reservedBounds).not.toBeNull();
  expect(usedBounds).not.toBeNull();
  expect(barBounds).not.toBeNull();
  expect(Math.abs(reservedBounds!.x - barBounds!.x)).toBeLessThan(1);
  expect(
    Math.abs(usedBounds!.x - reservedBounds!.x - reservedBounds!.width),
  ).toBeLessThan(1);
  expect(reservedBounds!.width / barBounds!.width).toBeCloseTo(0.125, 2);
  expect(usedBounds!.width / barBounds!.width).toBeCloseTo(0.25, 2);
  expect(
    barBounds!.x + barBounds!.width - usedBounds!.x - usedBounds!.width,
  ).toBeGreaterThan(16);
  await expect(
    page.locator(".composer-capacity-legend > span").nth(0),
  ).toContainText("预留");
  await expect(
    page.locator(".composer-capacity-legend > span").nth(1),
  ).toHaveText("已用");
  await expect(
    page.locator(".composer-capacity-legend > span").nth(2),
  ).toContainText("剩余");
  await page.screenshot({ path: info.outputPath("capacity-light.png") });
  await page.keyboard.press("Escape");
  const reads = f.state.calls.filter(
    (x) => x.method === "session-context-budget.read",
  ).length;
  for (const text of ["TEST 编辑一", "TEST 编辑二", "TEST 编辑三"])
    await f.input.fill(text);
  await expect(f.input).toHaveValue("TEST 编辑三");
  expect(
    f.state.calls.filter((x) => x.method === "session-context-budget.read"),
  ).toHaveLength(reads);
  expect(f.messages()).toHaveLength(0);
  await page.setViewportSize({ width: 1050, height: 850 });
  await capacity.click();
  await expect(page.getByText("最大容量", { exact: true })).toBeVisible();
  const bounds = await page
    .locator(".composer-capacity-menu:popover-open")
    .boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(1050);
  await page.emulateMedia({ colorScheme: "dark" });
  await settleTransitions(page);
  await page.screenshot({ path: info.outputPath("capacity-dark-narrow.png") });
});

test("三段配色随主题统一；未超限保留主题色，明暗模式均可区分", async ({
  page,
  messageHost,
}, info) => {
  const f = await fixture(page, messageHost);
  await page.keyboard.press("Escape");
  const capacity = page.getByRole("button", {
    name: "上下文容量",
    exact: true,
  });
  await expect(capacity).toHaveAttribute("aria-description", /80%/);
  await capacity.click();
  const bar = page.getByRole("progressbar", {
    name: "已用上下文",
    exact: true,
  });
  await expect(bar).not.toHaveAttribute("data-pressure");
  await expect(capacity.locator("svg")).not.toHaveAttribute("data-pressure");
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const accent of ["cyan", "iris", "coral", "mono"]) {
      await page.locator(".app").evaluate((node, accent) => {
        (node as HTMLElement).dataset.accent = accent;
      }, accent);
      await settleTransitions(page);
      const colors = await bar.evaluate((node) => [
        getComputedStyle(node.querySelector(".capacity-bar-reserved")!)
          .backgroundColor,
        getComputedStyle(node.querySelector(".capacity-bar-used")!)
          .backgroundColor,
        getComputedStyle(node).backgroundColor,
      ]);
      expect(new Set(colors).size).toBe(3);
      if (accent === "cyan")
        await page.screenshot({
          path: info.outputPath(`capacity-color-${scheme}.png`),
        });
    }
  }
  expect(f.messages()).toHaveLength(0);
  expect(f.writes()).toHaveLength(0);
});

test("容量读取失败只影响容量入口，重读不改模型、正文或发送消息", async ({
  page,
  messageHost,
}) => {
  const f = await fixture(page, messageHost);
  f.state.failCapacity = true;
  await f.picker.selectOption(other);
  expect(f.writes()).toHaveLength(0);
  await page.keyboard.press("Escape");
  const capacity = page.getByRole("button", {
    name: "上下文容量",
    exact: true,
  });
  await expect(capacity).toHaveText("");
  await f.input.fill("TEST 容量暂不可读时保留正文");
  await capacity.click();
  await expect(
    page.getByText("TEST 容量读取失败", { exact: true }),
  ).toBeVisible();
  f.state.failCapacity = false;
  f.state.runtimeModel = other;
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(capacity).toHaveText("");
  await expect(capacity).toHaveAttribute("aria-description", /128K/);
  await page.keyboard.press("Escape");
  await expect(f.input).toHaveValue("TEST 容量暂不可读时保留正文");
  expect(f.writes()).toHaveLength(0);
  expect(f.messages()).toHaveLength(0);
});

test("未设置回复预留时，容量环、进度条和图例只显示已用与剩余", async ({
  page,
  messageHost,
}, info) => {
  const f = await fixture(page, messageHost);
  await page.keyboard.press("Escape");
  f.state.independentLimits = { outputTokens: null };
  await page.emulateMedia({ colorScheme: "dark" });
  const capacity = page.getByRole("button", {
    name: "上下文容量",
    exact: true,
  });
  await capacity.click();
  const details = page.locator(".composer-capacity-details");
  await expect(capacity).toHaveAttribute(
    "aria-description",
    "已用 165.7K，共 256K，占 65%",
  );
  await expect(capacity.locator(".capacity-ring-reserved")).toHaveCount(0);
  await expect(
    details.locator(".capacity-bar-reserved, .capacity-key-reserved"),
  ).toHaveCount(0);
  await expect(details.locator(".composer-capacity-legend > span")).toHaveText([
    "已用",
    "剩余 90.3K",
  ]);
  await expect(details).not.toContainText(
    /共享|未声明|预留|最近请求|下次请求|当前模型上限|\d{1,2}:\d{2}/,
  );
  await settleTransitions(page);
  await page
    .locator(".composer-capacity-menu:popover-open")
    .screenshot({ path: info.outputPath("capacity-no-reserve.png") });
  const field = details.getByRole("spinbutton");
  await expect(field).toHaveValue("256");
  await field.fill("0");
  await expect(details.locator(".composer-capacity-hint")).toHaveText(
    "请输入大于 0 的容量。",
  );
  await expect(
    details.getByRole("button", { name: "应用", exact: true }),
  ).toBeDisabled();
  // A newly reported, separate output limit does not change the input budget.
  f.state.independentLimits.outputTokens = 32768;
  await field.fill("192");
  await field.press("Enter");
  await expect(capacity).toHaveAttribute(
    "aria-description",
    "已用 165.7K，共 192K，占 86%",
  );
  expect(
    f.state.calls.find((c) => c.method === "session-context-budget.update")
      ?.params,
  ).toMatchObject({ requestedTokens: 192 * 1024 });
  await page.keyboard.press("Escape");
  await capacity.click();
  await expect(field).toHaveValue("192");
  await expect(details).not.toContainText(/预留|刷新/);
  expect(f.messages()).toHaveLength(0);
});

test("输入环以同一次请求的实际输入替代估算，草稿不计入用量", async ({
  page,
  messageHost,
}, info) => {
  const f = await fixture(page, messageHost);
  await page.keyboard.press("Escape");
  const capacity = page.getByRole("button", {
    name: "上下文容量",
    exact: true,
  });
  await expect(capacity).toHaveAttribute("aria-description", /已用约.*256K/);
  await f.input.fill("尚未发送的草稿");
  await capacity.click();
  await expect(page.locator(".composer-capacity-estimate")).toBeVisible();
  const reads = f.state.calls.filter(
    (c) => c.method === "session-context-budget.read",
  ).length;
  await page.evaluate((model) => {
    (
      window as unknown as { __emitCapacityUsage(values: unknown[]): void }
    ).__emitCapacityUsage([
      {
        contextId: "TEST-context",
        sessionId: "TEST-session",
        model,
        physicalModel: model,
        attemptId: "latest",
        providerReported: true,
        accuracy: "exact",
        inputTokens: 184331,
        measuredAt: "2026-10-28T01:00:00Z",
        sequence: 12,
      },
    ]);
  }, model);
  await expect(capacity).toHaveAttribute(
    "aria-description",
    /已用 180K，共 256K，占 70%/,
  );
  await expect(page.locator(".composer-capacity-estimate")).toHaveCount(0);
  await expect(page.locator(".composer-capacity-details")).not.toContainText(
    /共享上限|最近请求|下次请求|当前模型上限|未声明|\d{1,2}:\d{2}/,
  );
  await settleTransitions(page);
  await page.screenshot({ path: info.outputPath("capacity-actual.png") });
  await page.keyboard.press("Escape");
  await expect(f.input).toHaveValue("尚未发送的草稿");
  await f.input.fill("新草稿".repeat(500));
  await expect(capacity).toHaveAttribute(
    "aria-description",
    /已用 180K，共 256K，占 70%/,
  );
  expect(
    f.state.calls.filter((c) => c.method === "session-context-budget.read"),
  ).toHaveLength(reads);
  expect(f.messages()).toHaveLength(0);
});

test("用量沿现有事件流更新；容量可调、可恢复自动，回车不会发送正文", async ({
  page,
  messageHost,
}, info) => {
  const f = await fixture(page, messageHost);
  await page.keyboard.press("Escape");
  const capacity = page.getByRole("button", {
    name: "上下文容量",
    exact: true,
  });
  await expect(capacity).toHaveText("");
  await expect(capacity).toHaveAttribute("aria-description", /80%/);
  const reads = f.state.calls.filter(
    (c) => c.method === "session-context-budget.read",
  ).length;
  await page.evaluate((model) => {
    (
      window as unknown as { __emitCapacityUsage(values: unknown[]): void }
    ).__emitCapacityUsage([
      {
        contextId: "TEST-context",
        sessionId: "TEST-session",
        model,
        physicalModel: model,
        inputTokens: 235930,
        accuracy: "heuristic-estimate",
        measuredAt: "2026-10-28T01:00:00Z",
        sequence: 10,
      },
      {
        contextId: "TEST-context",
        sessionId: "foreign",
        model,
        physicalModel: model,
        inputTokens: 999999,
        accuracy: "exact",
        measuredAt: "2026-10-28T02:00:00Z",
        sequence: 11,
      },
    ]);
  }, model);
  await expect(capacity).toHaveText("");
  await expect(capacity).toHaveAttribute("aria-description", /256K.*90%/);
  expect(
    f.state.calls.filter((c) => c.method === "session-context-budget.read"),
  ).toHaveLength(reads);
  await f.input.fill("TEST 主输入草稿保持，容量操作不发送消息");
  await capacity.click();
  const value = page.getByRole("spinbutton", {
    name: "最大容量 K",
    exact: true,
  });
  await expect(value).toBeEnabled();
  await expect(value).toHaveValue("256");
  await value.fill("99999");
  await expect(page.locator(".composer-capacity-hint")).toContainText(
    "最多可设为 256K",
  );
  await expect(
    page.getByRole("button", { name: "应用", exact: true }),
  ).toBeDisabled();
  await value.fill("128");
  await expect(page.locator(".composer-capacity-hint")).toHaveCount(0);
  await value.press("Enter");
  await expect
    .poll(
      () =>
        f.state.calls.filter(
          (c) => c.method === "session-context-budget.update",
        ).length,
    )
    .toBe(1);
  await expect(capacity).toHaveText("");
  await expect(capacity).toHaveAttribute("aria-description", /128K.*180%/);
  await expect(
    page.getByRole("progressbar", { name: "已用上下文", exact: true }),
  ).toHaveAttribute("data-pressure", "over");
  expect(
    f.state.calls.filter((c) => c.method === "session-context-budget.update")[0]
      ?.params,
  ).toMatchObject({ requestedTokens: 98304 });
  await settleTransitions(page);
  await page.screenshot({
    path: info.outputPath("capacity-configurable-light.png"),
  });
  await page.getByRole("button", { name: "自动", exact: true }).focus();
  await page.getByRole("button", { name: "自动", exact: true }).press("Enter");
  await page.getByRole("button", { name: "应用", exact: true }).click();
  await expect(capacity).toHaveAttribute("aria-description", /256K/);
  await expect(
    page.getByRole("button", { name: "应用", exact: true }),
  ).toBeDisabled();
  expect(
    f.state.calls.filter((c) => c.method === "session-context-budget.update"),
  ).toHaveLength(2);
  expect(f.messages()).toHaveLength(0);
  expect(f.writes()).toHaveLength(0);
  await page.emulateMedia({ colorScheme: "dark" });
  await settleTransitions(page);
  await page.screenshot({
    path: info.outputPath("capacity-configurable-dark.png"),
  });
  await page.evaluate(() => {
    document.documentElement.style.zoom = "2";
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await settleTransitions(page);
  const zoomed = await page
    .getByRole("group", { name: "上下文容量", exact: true })
    .boundingBox();
  expect(zoomed).not.toBeNull();
  expect(zoomed!.x).toBeGreaterThanOrEqual(0);
  expect(zoomed!.y).toBeGreaterThanOrEqual(0);
  expect(zoomed!.x + zoomed!.width).toBeLessThanOrEqual(1280);
  expect(zoomed!.y + zoomed!.height).toBeLessThanOrEqual(900);
  await page.screenshot({ path: info.outputPath("capacity-zoom-200.png") });
  await page.evaluate(() => {
    document.documentElement.style.zoom = "";
  });
  await page.keyboard.press("Escape");
  await expect(f.input).toHaveValue("TEST 主输入草稿保持，容量操作不发送消息");
});

test("容量写入回执未知时停止重放；重新读取确认实际值并保留正文", async ({
  page,
  messageHost,
}) => {
  const f = await fixture(page, messageHost);
  await page.keyboard.press("Escape");
  await f.input.fill("TEST 容量写入结果未知也保留正文");
  await page.getByRole("button", { name: "上下文容量", exact: true }).click();
  const value = page.getByRole("spinbutton", {
    name: "最大容量 K",
    exact: true,
  });
  await expect(value).toBeEnabled();
  await value.fill("99999");
  await expect(page.locator(".composer-capacity-hint")).toContainText(
    "最多可设为 256K",
  );
  await expect(
    page.getByRole("button", { name: "应用", exact: true }),
  ).toBeDisabled();
  await value.fill("128");
  await expect(page.locator(".composer-capacity-hint")).toHaveCount(0);
  f.state.loseCapacityWrite = true;
  await page.getByRole("button", { name: "应用", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("回执未知");
  expect(
    f.state.calls.filter((c) => c.method === "session-context-budget.update"),
  ).toHaveLength(1);
  await expect(value).toBeDisabled();
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(value).toBeEnabled();
  await expect(value).toHaveValue("128");
  await expect(
    page.getByRole("button", { name: "应用", exact: true }),
  ).toBeDisabled();
  expect(
    f.state.calls.filter((c) => c.method === "session-context-budget.update"),
  ).toHaveLength(1);
  expect(f.messages()).toHaveLength(0);
  await page.keyboard.press("Escape");
  await expect(f.input).toHaveValue("TEST 容量写入结果未知也保留正文");
});

test("Web 的模型随请求提交，审批只读时沿用服务端策略，移动端工具栏不溢出", async ({
  page,
  messageHost,
}) => {
  const persistedModel = cloudModel;
  const defaultModel = "deepseek-flash";
  let sessionDefaults: {
    model: string | null;
    reasoningEffort: "none" | "low" | "medium" | "high" | "max" | null;
  } = { model: persistedModel, reasoningEffort: null };
  let evaluationRev = 1;
  const fingerprintFor = () => String(evaluationRev).repeat(64);
  const evaluationUpdates: unknown[] = [];

  await page.route(/\/api\/platform\/bootstrap(?:\?.*)?$/, async (route) => {
    const { "if-none-match": _etag, ...headers } = route.request().headers();
    const response = await route.fetch({ headers });
    const boot = await response.json();
    await route.fulfill({
      response,
      json: {
        ...boot,
        capabilities: {
          ...boot.capabilities,
          modelSettings: true,
          cloudWorkspaceProjection: true,
        },
        ...(boot.startup
          ? {
              startup: {
                ...boot.startup,
                models: {
                  current: defaultModel,
                  options: [
                    {
                      id: defaultModel,
                      label: defaultModel,
                      supported_reasoning_efforts: [
                        "none",
                        "low",
                        "high",
                        "max",
                      ],
                    },
                    {
                      id: persistedModel,
                      label: persistedModel,
                      supported_reasoning_efforts: [
                        "none",
                        "low",
                        "high",
                        "max",
                      ],
                    },
                  ],
                  reasoning: {
                    current: "low",
                    levels: ["none", "low", "high", "max"],
                  },
                },
                sessionEvaluation: boot.startup.historyScope
                  ? {
                      scope: {
                        ...boot.startup.historyScope,
                        kind: "global",
                      },
                      runtimeSessionId: "TEST-cloud-web-session",
                      defaults: sessionDefaults,
                      source: "runtime",
                      canUpdate: true,
                      readOnlyReason: null,
                      fingerprint: fingerprintFor(),
                    }
                  : boot.startup.sessionEvaluation,
              },
            }
          : {}),
      },
    });
  });

  await page.route(/\/api\/models(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        current: defaultModel,
        options: [
          {
            id: defaultModel,
            label: defaultModel,
            supported_reasoning_efforts: ["none", "low", "high", "max"],
          },
          {
            id: persistedModel,
            label: persistedModel,
            supported_reasoning_efforts: ["none", "low", "high", "max"],
          },
        ],
        reasoning: {
          current: "low",
          levels: ["none", "low", "high", "max"],
        },
      },
    }),
  );

  await page.route(/\/api\/session-evaluation(?:\?.*)?$/, (route) => {
    const url = new URL(route.request().url());
    const projectId = url.searchParams.get("projectId") ?? "p";
    const conversationId = url.searchParams.get("conversationId") ?? "c";
    return route.fulfill({
      json: {
        scope: { projectId, conversationId, kind: "global" },
        runtimeSessionId: "TEST-cloud-web-session",
        defaults: sessionDefaults,
        source: "runtime",
        canUpdate: true,
        readOnlyReason: null,
        fingerprint: fingerprintFor(),
      },
    });
  });

  await page.route(
    /\/api\/session-evaluation\/update(?:\?.*)?$/,
    async (route) => {
      const body = route.request().postDataJSON() as {
        projectId: string;
        conversationId: string;
        defaults: typeof sessionDefaults;
        expectedFingerprint: string;
      };
      evaluationUpdates.push(body);
      if (body.expectedFingerprint !== fingerprintFor()) {
        return route.fulfill({
          status: 409,
          json: { message: "TEST fingerprint mismatch" },
        });
      }
      sessionDefaults = structuredClone(body.defaults);
      evaluationRev += 1;
      return route.fulfill({
        json: {
          scope: {
            projectId: body.projectId,
            conversationId: body.conversationId,
            kind: "global",
          },
          runtimeSessionId: "TEST-cloud-web-session",
          defaults: sessionDefaults,
          source: "runtime",
          canUpdate: true,
          readOnlyReason: null,
          fingerprint: fingerprintFor(),
        },
      });
    },
  );

  await page.route(/\/api\/session-context-budget(?:\?.*)?$/, (route) => {
    const url = new URL(route.request().url());
    const projectId = url.searchParams.get("projectId") ?? "p";
    const conversationId = url.searchParams.get("conversationId") ?? "c";
    return route.fulfill({
      json: {
        scope: { projectId, conversationId, kind: "global" },
        source: "runtime",
        inputTokens: 229376,
        windowTokens: 262144,
        outputTokens: 32768,
        model: sessionDefaults.model ?? defaultModel,
        capacitySource: "provider-route-model-config",
        contextId: "TEST-cloud-context",
        runtimeSessionId: "TEST-cloud-web-session",
        requestedTokens: null,
        physicalInputTokens: 229376,
        revision: 1,
        canUpdate: true,
        usage: null,
      },
    });
  });

  const markRuntimeConnected = (value: unknown) => {
    if (!value || typeof value !== "object") return value;
    const obj = value as Record<string, unknown>;
    if ("runtime" in obj && obj.runtime && typeof obj.runtime === "object") {
      return {
        ...obj,
        runtime: {
          ...(obj.runtime as Record<string, unknown>),
          configured: true,
          connected: true,
          model: defaultModel,
        },
      };
    }
    return {
      ...obj,
      configured: true,
      connected: true,
      model: defaultModel,
    };
  };

  for (const pattern of [
    /\/api\/platform\/runtime-snapshot(?:\?.*)?$/,
    /\/api\/platform\/runtime-navigation(?:\?.*)?$/,
    /\/api\/platform\/projects\/[^/]+\/conversations\/[^/]+\/history(?:\?.*)?$/,
  ]) {
    await page.route(pattern, async (route) => {
      const { "if-none-match": _etag, ...headers } = route.request().headers();
      const response = await route.fetch({ headers });
      const data = await response.json();
      await route.fulfill({
        response,
        json: markRuntimeConnected(data),
      });
    });
  }

  try {
    await page.goto("/");
    expect(
      await page.evaluate(() =>
        Boolean((window as { morphzDesktop?: unknown }).morphzDesktop),
      ),
    ).toBe(false);
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("button", { name: "对话", exact: true })
      .click();

    const input = await openInput(page);
    const settingsTrigger = page.locator(".composer-settings-trigger");
    await expect(settingsTrigger).toContainText(defaultModel);
    const settings = await openComposerSettings(page);
    const picker = settings.getByLabel("本次输入模型", { exact: true });
    await expect(picker).toBeEnabled();
    await expect(settings.getByRole("button", { name: "审批方式", exact: true })).toBeDisabled();
    await picker.selectOption(persistedModel);
    await expect(settingsTrigger).toContainText(persistedModel);
    expect(evaluationUpdates).toHaveLength(0);

    await page.keyboard.press("Escape");
    await input.fill("TEST Cloud Web 模型随请求提交");
    await input.press("Enter");
    await expect.poll(() => messageHost.deliveries().length).toBe(1);
    const delivery = messageHost.deliveries()[0]!;
    expect(delivery.request.activation?.model_alias).toBe(persistedModel);
    expect(delivery.request.activation).not.toHaveProperty("permission_mode");
    expect(evaluationUpdates).toHaveLength(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await openInput(page);
    const barLayout = await page.evaluate(() => {
      const bar = document.querySelector(".composer-action-bar")!;
      const buttons = Array.from(bar.querySelectorAll("button")).filter(
        (btn) => btn.getClientRects().length > 0,
      );
      const vw = window.innerWidth;
      return {
        scrollWidth: bar.scrollWidth,
        clientWidth: bar.clientWidth,
        capacityVisible: Boolean(
          bar.querySelector(".composer-capacity-trigger")?.getClientRects()
            .length,
        ),
        clipped: buttons.some((btn) => {
          const rect = btn.getBoundingClientRect();
          return rect.left < 0 || rect.right > vw + 1;
        }),
      };
    });
    expect(barLayout.capacityVisible).toBe(true);
    expect(barLayout.scrollWidth).toBeLessThanOrEqual(
      barLayout.clientWidth + 1,
    );
    expect(barLayout.clipped).toBe(false);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
  }
});
