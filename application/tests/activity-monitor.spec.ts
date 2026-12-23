import { expect, test, type Page } from "@playwright/test";
import { enableExperimentalApps, openInput } from "./interaction-helpers.js";
import { test as conversationTest } from "./project-conversation-fixture.js";
import { openSettings } from "./settings-helpers.js";
import { summarizeMonitorAttempts } from "../packages/core/src/monitor.js";
import type {
  MonitorCockpitSnapshot,
  MonitorContextSnapshot,
  MonitorLiveEvent,
  MonitorProcessesSnapshot,
  MonitorTab,
  MonitorTokensSnapshot,
} from "../packages/core/src/monitor.js";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

function processesSnapshot(): MonitorProcessesSnapshot {
  return {
    tab: "processes",
    generatedAt: "2026-12-12T08:00:00.000Z",
    contextId: "mw-context-test",
    model: "gpt-6.2-sol",
    provider: "development",
    summary: {
      openThreads: 3,
      pendingSignals: 1,
      queuedActivations: 1,
      runningActivations: 2,
      activeJobs: 1,
      waitingApprovalJobs: 0,
      pendingApprovals: 1,
      activeSchedules: 0,
      rejectedSchedules: 1,
      deferredActivations: 0,
      runnableObjectives: 1,
      waitingObjectives: 1,
      invariantViolations: 0,
    },
    admission: {
      totalSlots: 8,
      dialogueDeliverySlots: 4,
      maxQueued: 64,
      queuedCount: 1,
      inFlightCount: 2,
      suspendedCount: 0,
      waiterCount: 0,
      contextInFlight: 1,
      contextDeferred: 0,
      queuedByClass: {},
      inFlightByClass: {},
    },
    modelProvider: {
      maxInFlight: 4,
      queued: 0,
      inFlight: 1,
      acquiredTotal: 10,
    },
    eventWriter: {
      queueDepth: 0,
      committedEvents: 250,
      committedBatches: 40,
      failedBatches: 0,
      contentionRetries: 0,
      largestBatch: 6,
    },
    contextCapacity: {
      contextTransactionsTotal: 12,
      contextCommitsTotal: 12,
      contextTxConflictsTotal: 0,
      contextTxAutoRebasesTotal: 0,
      contextCommitLatencyMicrosMax: 1500,
      mindProjectionLoadsTotal: 4,
      mindProjectionLoadLatencyMicrosMax: 800,
      contextEncodingsTotal: 3,
      eventsScannedTotal: 40,
    },
    activations: [],
    threads: [
      {
        id: "thread_1",
        sessionId: "sess_1",
        title: "主对话线程",
        status: "open",
        kind: "dialogue_turn",
        updatedAt: "2026-12-12T08:00:00.000Z",
      },
    ],
    objectives: [
      {
        id: "obj_1",
        title: "自动化巡检目标",
        status: "running",
        readiness: "runnable",
        sessionId: "sess_1",
        updatedAt: "2026-12-12T08:00:00.000Z",
        canPause: true,
        canResume: false,
      },
    ],
    schedules: [
      {
        id: "schedule_4656667be100f128c786dbd7",
        revision: 2,
        threadId: "thread_a51ad31f42fbb2dd837afe7f",
        intent: "性能热点排查与修复完成后提交 git",
        status: "queued",
        effectiveStatus: "rejected",
        rejectionReason: "target_thread_terminal",
        rejectionMessage: "原任务线程已结束，一次性计划无法派发，不会再自动调度",
        rejectedAt: "2026-10-23T08:59:31.000Z",
        canCancel: true,
        notBefore: null,
        intervalSeconds: null,
        updatedAt: "2026-10-23T08:59:31.000Z",
      },
    ],
    jobs: [],
    delegations: [],
    pendingApprovals: [],
    invariantViolations: [],
    bounds: {
      limit: 25,
      hasMoreThreads: false,
      hasMoreObjectives: false,
      hasMoreSchedules: false,
      hasMoreActivations: false,
      hasMoreJobs: false,
      hasMoreApprovals: false,
      hasMoreDelegations: false,
    },
  };
}

function contextSnapshot(): MonitorContextSnapshot {
  return {
    tab: "context",
    generatedAt: "2026-12-12T08:00:05.000Z",
    contextId: "mw-context-test",
    contextVersion: 88,
    activeSessionId: "sess_1",
    budget: {
      effectiveHardLimit: 262144,
      softLimit: 196608,
      criticalLimit: 235929,
      maintenanceReserve: 16384,
      provider: "development",
      model: "gpt-6.2-sol",
      capacitySource: "model_profile",
    },
    pressure: {
      estimatedTokens: 131072,
      level: "normal",
      activeFrames: 4,
      activeObservations: 9,
      tokenAccuracy: "exact",
      tokenModel: "gpt-6.2-sol",
    },
    workingSet: {
      activeWindowSecs: 604800,
      maxSessions: 16,
      fullSessionCount: 1,
      metadataOnlySessionCount: 1,
      excluded: {
        archived: 0,
        isolated: 1,
        outsideWindow: 2,
        overCount: 0,
        retired: 0,
        tokenBudget: 0,
      },
    },
    sessions: [
      {
        id: "sess_1",
        title: "默认对话会话",
        status: "open",
        projection: "full",
        contextSharing: "shared",
        permissionMode: "auto_review",
        principalIds: ["morphz:owner:test"],
        lastActivityAt: "2026-12-12T08:00:00.000Z",
      },
    ],
  };
}

function tokensSnapshot(beforeSequence?: number): MonitorTokensSnapshot {
  const older = beforeSequence === 100;
  return {
    tab: "tokens",
    generatedAt: "2026-12-12T08:00:10.000Z",
    contextId: "mw-context-test",
    windowLimit: 25,
    hasMore: !older,
    nextBeforeSequence: older ? null : 100,
    totals: {
      attempts: 1,
      inputTokens: older ? 600 : 1200,
      uncachedInputTokens: older ? 200 : 300,
      cachedInputTokens: older ? 400 : 900,
      cacheWriteInputTokens: 0,
      outputTokens: older ? 150 : 300,
      reasoningTokens: older ? 0 : 40,
      totalTokens: older ? 750 : 1500,
      reportedAttempts: 1,
      reportedInputTokens: older ? 600 : 1200,
      hitAttempts: 1,
      hitInputTokens: older ? 600 : 1200,
      cacheReuseRatio: older ? 400 / 600 : 0.75,
      cacheHitRatio: older ? 400 / 600 : 0.75,
      costUsd: older ? 0.01 : 0.02,
    },
    throughput: {
      measuredTurns: 1,
      avgTokensPerSec: 120,
      latestTokensPerSec: 120,
      medianRequestMs: 420,
      medianStreamMs: 2500,
    },
    byModel: [
      {
        model: "gpt-6.2-sol",
        attempts: 1,
        inputTokens: older ? 600 : 1200,
        cachedInputTokens: older ? 400 : 900,
        outputTokens: older ? 150 : 300,
        reasoningTokens: older ? 0 : 40,
        totalTokens: older ? 750 : 1500,
        costUsd: older ? 0.01 : 0.02,
      },
    ],
    attempts: [
      {
        eventId: older ? "evt_1" : "evt_2",
        sequence: older ? 90 : 100,
        timestamp: older ? "2026-12-12T07:50:00.000Z" : "2026-12-12T08:00:10.000Z",
        sessionId: "sess_1",
        threadId: "thread_1",
        activationId: null,
        objectiveId: null,
        model: "gpt-6.2-sol",
        providerInstanceId: "development",
        inputTokens: older ? 600 : 1200,
        uncachedInputTokens: older ? 200 : 300,
        cachedInputTokens: older ? 400 : 900,
        cacheWriteInputTokens: 0,
        outputTokens: older ? 150 : 300,
        reasoningTokens: older ? 0 : 40,
        totalTokens: older ? 750 : 1500,
        costUsd: older ? 0.01 : 0.02,
      },
    ],
    recentTurns: [
      {
        rootTurnId: "turn_1",
        sessionId: "sess_1",
        status: "completed",
        startedAt: "2026-12-12T08:00:05.000Z",
        updatedAt: "2026-12-12T08:00:10.000Z",
        admissionMs: 12,
        requestMs: 420,
        streamMs: 2500,
        stagesCount: 3,
      },
    ],
  };
}

function cockpitSnapshot(): MonitorCockpitSnapshot {
  return {
    tab: "cockpit",
    generatedAt: "2026-12-12T08:00:10.000Z",
    contextId: "mw-context-test",
    processes: processesSnapshot(),
    context: contextSnapshot(),
    // Roll the live window across hits, misses and missing counters.
    tokens: { ...tokensSnapshot(), windowLimit: 2 },
  };
}

async function mockMonitorStream(page: Page) {
  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    const activeMonitorSources = new Set<{
      dispatch: (payload: unknown) => void;
    }>();
    let totalOpened = 0;

    class MockMonitorEventSource extends EventTarget {
      url: string;
      readyState = 1;
      withCredentials = false;
      onopen: ((ev: Event) => unknown) | null = null;
      onmessage: ((ev: MessageEvent) => unknown) | null = null;
      onerror: ((ev: Event) => unknown) | null = null;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSED = 2;
      private entry: { dispatch: (payload: unknown) => void };

      constructor(url: string | URL, init?: EventSourceInit) {
        super();
        this.url = String(url);
        this.withCredentials = Boolean(init?.withCredentials);
        totalOpened += 1;
        (window as unknown as { __reconnectMonitor: () => void }).__reconnectMonitor = () => {
          this.onerror?.(new Event("error"));
          this.onopen?.(new Event("open"));
          this.entry.dispatch({
            type: "connected", at: new Date().toISOString(), contextId: "mw-context-test",
          });
        };
        this.entry = {
          dispatch: (payload: unknown) => {
            if (this.readyState === 2) return;
            const ev = new MessageEvent("message", {
              data: JSON.stringify(payload),
            });
            this.onmessage?.(ev);
            this.dispatchEvent(ev);
          },
        };
        activeMonitorSources.add(this.entry);
        queueMicrotask(() => {
          if (this.readyState === 2) return;
          const openEv = new Event("open");
          this.onopen?.(openEv);
          this.dispatchEvent(openEv);
          this.entry.dispatch({ type: "connected", at: new Date().toISOString(), contextId: "mw-context-test" });
        });
      }

      close() {
        this.readyState = 2;
        activeMonitorSources.delete(this.entry);
      }
    }

    window.EventSource = new Proxy(NativeEventSource, {
      construct(target, argArray, newTarget) {
        const url = String(argArray[0] ?? "");
        if (url.includes("/api/platform/monitor/stream")) {
          return new MockMonitorEventSource(url, argArray[1]);
        }
        return Reflect.construct(target, argArray, newTarget);
      },
    });

    const win = window as unknown as {
      __activeMonitorStreamCount?: () => number;
      __totalMonitorStreamsOpened?: () => number;
      __emitMonitorEvent?: (payload: unknown) => number;
    };
    win.__activeMonitorStreamCount = () => activeMonitorSources.size;
    win.__totalMonitorStreamsOpened = () => totalOpened;
    win.__emitMonitorEvent = (payload: unknown) => {
      for (const s of activeMonitorSources) {
        s.dispatch(payload);
      }
      return activeMonitorSources.size;
    };
  });

}

async function launchMonitor(page: Page) {
  await page.getByRole('button', { name: '全部应用', exact: true }).click();
  await page.getByRole('button', { name: '打开活动监视器', exact: true }).click();
  await expect(page.locator('.monitor-app.monitor-cockpit')).toBeVisible();
}

async function openMonitorSlot(page: Page) {
  const tab = page.locator('.workspace-inspector #subject-tab-monitor');
  const show = page.getByRole('button', { name: '显示右侧栏', exact: true });
  await expect(show.or(tab).first()).toBeVisible();
  if (await show.isVisible()) await show.click();
  await expect(tab).toBeVisible();
  await tab.click();
  await expect(page.locator('.workspace-inspector [data-contribution=app]')).toHaveCount(1);
  await expect(tab).toHaveAttribute('aria-selected','true');
  return tab;
}

test("右栏缓存监控复用前台快照、加权、重连并在关闭应用后退订", async ({ page }, testInfo) => {
  await mockMonitorStream(page);
  const reads: unknown[] = [];
  const notes: string[] = [];
  await page.route("**/api/platform/monitor/read", async (route) => {
    const request = route.request().postDataJSON();
    if (request.tab === 'request-note') {
      notes.push(request.usageEventId);
      if (request.usageEventId === 'model_usage_104') return route.fulfill({ status: 422, json: { error: 'invalid request' } });
      const isDrop = request.usageEventId === 'model_usage_101';
      return route.fulfill({ json: {
        ...request, contextId: 'mw-context-test',
        annotation: isDrop ? '核对 Monitor 右栏的实时订阅和历史读取逻辑' : null,
        transport: isDrop ? '新建基线 · 记录已退役' : null,
      } });
    }
    if (request.tab === 'context') return route.fulfill({ json: contextSnapshot() });
    reads.push(request);
    await route.fulfill({ json: { ...cockpitSnapshot(), tokens: tokensSnapshot() } });
  });
  const streams = () => page.evaluate(() =>
    (window as unknown as { __activeMonitorStreamCount(): number }).__activeMonitorStreamCount());
  await page.goto("/");
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "对话", exact: true }).click();
  await expect(page.locator('#subject-tab-monitor')).toHaveCount(0);
  expect(reads).toHaveLength(0);
  expect(await streams()).toBe(0);
  await launchMonitor(page);
  await openMonitorSlot(page);
  const panel = page.getByRole("region", { name: "缓存监控" });
  const ratio = panel.locator("strong");
  await expect(ratio).toHaveText("75.0%");
  expect(reads).toEqual([expect.objectContaining({ tab: "cockpit", limit: 25 })]);
  expect(await streams()).toBe(1);
  const push = (sequence: number, cached: number | null, contextId = "mw-context-test") =>
    page.evaluate((event) => {
      const win = window as unknown as { __emitMonitorEvent(event: MonitorLiveEvent): void };
      win.__emitMonitorEvent(event);
      win.__emitMonitorEvent(event);
    }, { type: "model-usage", contextId, attempt: { ...tokensSnapshot(100).attempts[0]!,
      sequence, eventId: `model_usage_${sequence}`, cachedInputTokens: cached,
      reasoningTokens: cached === null ? 100 : 0,
      uncachedInputTokens: 600 - (cached ?? 0) } } as const);
  const area = panel.locator('svg.monitor-mini-ratio');
  await expect(area).toBeVisible();
  await expect(area.locator('path.cached')).toHaveAttribute('d', 'M 0 25 H 5 H 10 V 100 H 0 Z');
  await expect(area.locator('path.missed')).toHaveAttribute('d', 'M 0 25 H 5 H 10 V 0 H 0 Z');
  await push(101, 0);
  await push(102, null);
  await push(103, 600, "other");
  await expect(ratio).toHaveText("50.0%");
  await expect(panel).toContainText("1 次未报告");
  await expect(area).toHaveAttribute('viewBox', '0 0 30 100');
  // Only the first two slots are measured. The third stays unfilled, not a 0% hit.
  await expect(area.locator('path.cached')).toHaveAttribute('d', / H 20 V 100 H 0 Z$/);
  await expect(area.locator('path.missed')).toHaveAttribute('d', / H 20 V 0 H 0 Z$/);
  await expect(area.locator(':scope > path')).toHaveCount(0);
  await expect(panel.getByRole("group").getByRole("button")).toHaveCount(3);
  await panel.getByRole("group").getByRole("button").first().hover();
  await expect(ratio).toHaveText('75.0%');
  const stack = panel.locator('.monitor-mini-stack > button');
  const costs = panel.locator('.monitor-mini-cost > button');
  const recent = panel.locator('.monitor-mini-list button');
  const expense = panel.locator('.monitor-mini-section').filter({ hasText: '模拟费用' });
  await expect(stack.first()).toHaveAttribute('data-active', 'true');
  await expect(expense).toContainText('0.001845');
  const note = panel.getByRole('dialog', { name: '调用详情' });
  const beforeHover = await stack.first().boundingBox();
  expect(notes).toEqual([]);
  const point = panel.locator('.monitor-mini-chart button').nth(1);
  await point.hover();
  await expect(ratio).toHaveText('0%');
  await stack.nth(1).hover();
  await expect(panel.locator('.monitor-mini-grid button[data-active=true]')).toHaveCount(3);
  await expect(recent.nth(1)).toHaveAttribute('data-active', 'true');
  await expect(expense).toContainText('0.00135');
  await page.screenshot({ path: testInfo.outputPath('monitor-hover.png') });
  await expect(panel.getByRole('tooltip')).toHaveCount(0);
  await expect(note).toHaveCount(0);
  expect(notes).toEqual([]);
  await page.mouse.move(0, 0);
  await expect(ratio).toHaveText('50.0%');
  await expect(expense).toContainText('合计 0.003195');
  await expect(panel.locator('dd')).toHaveText(['900', '900', '600']);
  await point.click();
  await expect(note).toBeVisible();
  await expect(note).toContainText('核对 Monitor 右栏');
  await expect(note).not.toContainText(/[¥￥$]|人民币|CNY|USD/);
  await expect(note).toContainText('本地策略 · 新建基线 · 记录已退役');
  await expect(note).toContainText('模拟费用 0.00135');
  await expect(note).toContainText('每百万 Token：未命中 1 · 命中 0.05 · 输出 5');
  expect(await stack.first().boundingBox()).toEqual(beforeHover);
  await page.screenshot({ path: testInfo.outputPath('monitor-annotation.png') });
  const card = (await note.boundingBox())!;
  expect(card.x + card.width).toBeLessThanOrEqual((await panel.boundingBox())!.x);
  await stack.first().hover();
  await expect(point).toHaveAttribute('aria-pressed', 'true');
  await expect(ratio).toHaveText('0%');
  await expect(note).toContainText('核对 Monitor 右栏');
  expect(notes).toEqual(['model_usage_101']);
  await expect(panel.locator('dd')).toHaveText(['0', '600', '150']);
  await expect(expense).toContainText('0.00135');
  await expect(costs.nth(1)).toHaveAttribute('data-active', 'true');
  await costs.last().click();
  await expect(note).toContainText('本次暂无公开注解');
  await expect(note).not.toContainText('新建基线');
  expect(notes).toEqual(['model_usage_101', 'model_usage_102']);
  await expect(expense).toContainText('—');
  await expect(recent.first()).toHaveAttribute('aria-pressed','true');
  await expect(ratio).toHaveText('未报告');
  await expect(panel.locator('dd')).toHaveText(['600', '150', '100']);
  await expect(note).toContainText('输出 150（含推理 100）');
  await expect(note).toContainText('模型未报告缓存明细');
  await expect(stack.last().locator('i.input')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('monitor-missing.png') });
  await page.mouse.move(0, 0);
  await expect(note).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel.locator('.monitor-mini-note')).toHaveCount(0);
  await expect(ratio).toHaveText('50.0%');
  await expect(costs.last()).toBeFocused();
  await stack.first().click();
  await expect(note).toBeVisible();
  await ratio.click();
  await expect(note).toHaveCount(0);
  await expect(ratio).toHaveText('50.0%');
  expect(await stack.first().boundingBox()).toEqual(beforeHover);
  await expect(panel.locator('details')).toContainText('模拟费用 0.003195（已计 2 次）');
  const settings = panel.getByRole('button', { name: '设置模型单价' });
  await settings.hover();
  await expect(panel.getByRole('tooltip')).toContainText('非实际账单');
  const costBounds = await costs.first().boundingBox();
  await settings.click();
  const popup = panel.getByRole('dialog', { name: '模拟费用单价' });
  const editor = popup.getByRole('form', { name: '模型单价' });
  await expect(editor.getByLabel('缓存命中')).toHaveValue('0.05');
  await expect(editor.getByLabel('未命中输入')).toBeFocused();
  await expect(editor).toContainText('每百万 Token 的单价');
  await expect(panel).not.toContainText(/[¥￥$]|人民币|CNY|USD/);
  expect(await costs.first().boundingBox()).toEqual(costBounds);
  expect(await popup.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const bounds = (await popup.boundingBox())!;
  expect(bounds.x + bounds.width).toBeLessThanOrEqual((await panel.boundingBox())!.x);
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: testInfo.outputPath(`prices-${colorScheme}.png`), animations: 'disabled' });
  }
  await expect(editor.getByRole('button', { name: '保存' })).toHaveCount(0);
  const missPrice = editor.getByLabel('未命中输入');
  const hitPrice = editor.getByLabel('缓存命中');
  const outputPrice = editor.getByLabel('输出');
  // Copying the next quote from the conversation must not dismiss the editor.
  await missPrice.fill('53.536');
  await ratio.click();
  await expect(popup).toBeVisible();
  await hitPrice.fill('2.6768');
  await ratio.click();
  await expect(missPrice).toHaveValue('53.536');
  await outputPrice.fill('267.68');
  await page.keyboard.press('Escape');
  await expect(popup).toBeHidden();
  await expect(settings).toBeFocused();
  await settings.click();
  await expect(missPrice).toHaveValue('53.536');
  await expect(hitPrice).toHaveValue('2.6768');
  await expect(outputPrice).toHaveValue('267.68');
  await hitPrice.fill('');
  await outputPrice.fill('10');
  await expect(editor.getByRole('alert')).toContainText('缓存命中未保存');
  await missPrice.fill('-1');
  await editor.getByRole('button', { name: '关闭单价设置' }).click();
  await expect(popup).toBeHidden();
  await settings.click();
  await expect(missPrice).toHaveValue('53.536');
  await expect(hitPrice).toHaveValue('2.6768');
  await expect(outputPrice).toHaveValue('10');
  await editor.getByLabel('未命中输入').fill('2');
  await editor.getByLabel('缓存命中').fill('0');
  await editor.getByLabel('输出').fill('10');
  await page.screenshot({ path: testInfo.outputPath('monitor-prices.png') });
  await expect(panel.locator('details')).toContainText('模拟费用 0.0063（已计 2 次）');
  await settings.click();
  await expect(editor).toHaveCount(0);
  await expect(panel.locator('details')).toContainText('模拟费用 0.0063（已计 2 次）');
  await recent.last().focus();
  await expect(expense).toContainText('0.0036');
  await expect(panel.locator('dd')).toHaveText(['900', '300', '300']);
  await page.mouse.move(0, 0);
  for (let i = 104; i <= 128; i++) await push(i, i % 7 === 0 ? 0 : 520 + i % 80);
  await expect(recent).toHaveCount(6);
  await recent.nth(2).hover();
  await expect(panel.locator('.monitor-mini-chart button').nth(22)).toHaveAttribute('data-active', 'true');
  await expect(stack.nth(22)).toHaveAttribute('data-active', 'true');
  await expect(costs.nth(22)).toHaveAttribute('data-active', 'true');
  await expect(panel.locator('.monitor-mini-area path[stroke]')).toHaveCount(2);
  await expect(area.locator('g')).toHaveCount(1);
  await expect(area.locator(':scope > path')).toHaveAttribute('d', /^M 225 100 /);
  const marker = await area.locator(':scope > path').boundingBox();
  const bar = await stack.nth(22).boundingBox();
  // The SVG marker's bounds include its round stroke. Compare both centres.
  expect(Math.abs(marker!.x + marker!.width / 2 - (bar!.x + bar!.width / 2))).toBeLessThan(1);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(panel.getByRole("group").getByRole("button")).toHaveCount(25);
  await expect(panel).not.toContainText("次未报告");
  expect(reads).toHaveLength(1);
  await page.screenshot({ path: testInfo.outputPath("monitor-right.png") });
  await costs.first().hover();
  await expect(note).toHaveCount(0);
  await costs.first().click();
  await expect(note).toContainText('暂时无法读取请求注解');
  await expect(note).not.toContainText('重启');
  await note.getByRole('button', { name: '关闭调用详情' }).click();
  await expect(note).toHaveCount(0);

  // Keep seconds and counters intact at the actual inspector minimum.
  const handle = page.locator('.workspace-inspector').getByRole('separator');
  await handle.press('End');
  await expect(handle).toHaveAttribute('aria-valuenow', (await handle.getAttribute('aria-valuemin'))!);
  await page.mouse.move(0, 0);
  await push(129, 600);
  await page.evaluate(event => (window as unknown as { __emitMonitorEvent(e: MonitorLiveEvent): void }).__emitMonitorEvent(event), {
    type: 'model-usage', contextId: 'mw-context-test', attempt: {
      ...tokensSnapshot().attempts[0]!, sequence: 130, eventId: 'model_usage_130',
      inputTokens: 219456, cachedInputTokens: 30720, uncachedInputTokens: 188736, totalTokens: 219756,
    },
  } as const);
  await expect(recent.first()).toContainText('188,736');
  await expect(recent.nth(1).locator('b')).toHaveText('100%');
  await expect.poll(() => recent.evaluateAll(rows => rows.every(row => {
    const time = row.querySelector('time')!;
    const meter = row.querySelector('.monitor-mini-meter')!;
    const range = document.createRange();
    range.selectNodeContents(time);
    return range.getClientRects().length === 1 && row.scrollWidth <= row.clientWidth &&
      meter.getBoundingClientRect().width > 0 && time.getBoundingClientRect().right <= meter.getBoundingClientRect().left;
  }))).toBe(true);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await panel.locator('.monitor-mini-list').screenshot({ path: testInfo.outputPath('recent-min-width.png') });
  await page.evaluate(() => (window as unknown as { __reconnectMonitor(): void }).__reconnectMonitor());
  await expect(ratio).toHaveText("75.0%");
  expect(reads).toHaveLength(2);
  await page.getByRole("button", { name: "隐藏右侧栏", exact: true }).click();
  await expect(panel).toHaveCount(0);
  expect(await streams()).toBe(1); // The foreground cockpit still owns the stream.
  await page.getByRole("button", { name: "显示右侧栏", exact: true }).click();
  await expect(ratio).toHaveText("75.0%");
  await expect(expense).toContainText('0.0036');
  await settings.click();
  await editor.getByRole('button', { name: '恢复默认' }).click();
  await expect(missPrice).toHaveValue('1');
  await expect(hitPrice).toHaveValue('0.05');
  await expect(outputPrice).toHaveValue('5');
  await page.keyboard.press('Escape');
  await expect(expense).toContainText('0.001845');
  await page.getByRole("tab", { name: "活动", exact: true }).click();
  await expect(panel).toHaveCount(0);
  expect(await streams()).toBe(1);
  expect(reads).toHaveLength(2);
  await page.getByRole('button', { name: '关闭应用 活动监视器', exact: true }).click();
  await expect.poll(streams).toBe(0);
  await expect(page.locator('#subject-tab-monitor')).toHaveCount(0);
});

test('双面板按原始秒计算峰值：批量补到的 1672 个工具 Token 不挤到一秒，并发才相加', async ({ page }) => {
  await mockMonitorStream(page);
  // A recently settled request can supply the chart with a 120/s mean, not a peak.
  const history = tokensSnapshot();
  const settledAt = Date.now() - 43_000;
  history.attempts[0]!.timestamp = new Date(settledAt).toISOString();
  history.recentTurns[0]!.updatedAt = history.attempts[0]!.timestamp;
  history.recentTurns[0]!.startedAt = new Date(settledAt - 2500).toISOString();
  await page.route('**/api/platform/monitor/read', async route => {
    const { tab } = route.request().postDataJSON();
    await route.fulfill({ json: tab === 'context' ? contextSnapshot() : tab === 'cockpit' ? { ...cockpitSnapshot(), tokens: history } : history });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话', exact: true }).click();
  await launchMonitor(page);
  await openMonitorSlot(page);
  const side = page.locator('.monitor-mini .monitor-rate-line');
  const main = page.locator('.monitor-cockpit .monitor-mini-metric').filter({ hasText: '60s 峰值' }).locator('strong');
  await expect(side).toContainText('最近 120.0');
  await expect(main).toHaveText('—');
  await expect(side).toContainText('60s 峰值 —');
  const last = await page.evaluate(() => {
    const api = window as unknown as { __emitMonitorEvent(e: MonitorLiveEvent): void };
    const end = Date.now() - 4000;
    for (let i = 0; i < 35; i++) {
      api.__emitMonitorEvent({
        type: 'stream-delta', contextId: 'mw-context-test', sessionId: 'sess_1',
        threadId: 'live_a', activationId: null, rootTurnId: 'test_a', attemptId: 'attempt_a',
        kind: 'tool', estimatedTokens: i < 34 ? 48 : 40, phase: 'generating_tool_call',
        at: new Date(end - (34 - i) * 1000).toISOString(),
      });
    }
    return new Date(end).toISOString();
  });
  await expect(main).toHaveText('48.0/s');
  await expect(side).toContainText('60s 峰值 48.0');
  await page.evaluate(at => {
    const api = window as unknown as { __emitMonitorEvent(e: MonitorLiveEvent): void };
    api.__emitMonitorEvent({
      type: 'stream-delta', contextId: 'mw-context-test', sessionId: 'sess_1',
      threadId: 'live_b', activationId: null, rootTurnId: 'test_b', attemptId: 'attempt_b',
      kind: 'text', estimatedTokens: 31, phase: 'streaming_text', at,
    });
  }, last);
  await expect(main).toHaveText('71.0/s');
  await expect(side).toContainText('60s 峰值 71.0');
});

test('右栏布局持久化、拖排、按需水位及驾驶舱固定和速率同步', async ({ page }, testInfo) => {
  await mockMonitorStream(page);
  const reads: string[] = [];
  await page.route('**/api/platform/monitor/read', async route => {
    const { tab } = route.request().postDataJSON();
    reads.push(tab);
    const context = contextSnapshot();
    if (reads.length === 1) context.pressure.estimatedTokens = 196608;
    await route.fulfill({ json: tab === 'context' ? context : tab === 'cockpit' ? { ...cockpitSnapshot(), context } : tokensSnapshot() });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话', exact: true }).click();
  await launchMonitor(page);
  const panel = page.locator('.monitor-mini');
  const open = async () => {
    await expect(page.locator('.monitor-cockpit')).toBeVisible();
    await openMonitorSlot(page);
    await expect(panel.locator('.monitor-mini-headline')).toBeVisible();
  };
  await open();
  const cards = panel.locator('[data-metric]');
  const ring = panel.getByRole('progressbar');
  await expect(ring).toHaveAttribute('aria-valuenow', '75');
  expect(reads).toEqual(['cockpit']);
  await expect(cards).toHaveCount(6);
  await expect(panel.locator('.monitor-grip')).toHaveCount(0);
  await expect(panel.locator('.monitor-mini-headline span')).toHaveText(/^(最近 \d+ 次调用)$/);
  await expect(panel.locator('.monitor-memory-line b')).toHaveText('196.6K / 262.1K');
  await expect(panel.locator('.monitor-memory-line')).not.toContainText('估算');
  const usage = panel.locator('[data-metric=usage]');
  const cache = panel.locator('[data-metric=cache]');
  const start = (await usage.boundingBox())!;
  const top = (await cache.boundingBox())!;
  const x = start.x + start.width / 2;
  const dragUp = async () => {
    await page.mouse.move(x, start.y + 4);
    await page.mouse.down();
    await page.mouse.move(x, top.y + 24, { steps: 12 });
    await expect(usage).toHaveCSS('cursor', 'grabbing');
    await expect.poll(async () => (await cache.boundingBox())!.y - top.y).toBeGreaterThan(start.height * .9);
    await expect.poll(async () => (await usage.boundingBox())!.y).toBeLessThan(top.y + 30);
  };
  await expect(usage).toHaveCSS('cursor','grab');
  await dragUp();
  await page.screenshot({path:testInfo.outputPath('dragging.png')});
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(cards.first()).toHaveAttribute('data-metric','cache');
  await expect(panel.locator('[data-lifted],[data-sorting],[data-over]')).toHaveCount(0);
  await dragUp();
  await page.mouse.up();
  await expect(panel.locator('[data-lifted],[data-sorting],[data-over]')).toHaveCount(0);
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('');
  await expect(usage).toHaveCSS('transform','none');
  await page.screenshot({path:testInfo.outputPath('sorted.png')});
  await expect(cards.first()).toHaveAttribute('data-metric','usage');
  await panel.getByRole('button', { name: 'Token 用量', exact: true }).click();
  await expect(panel.locator('.monitor-mini-stack')).toHaveCount(0);
  const edit = panel.getByRole('button',{ name: '编辑监控布局' });
  await edit.click();
  const dialog = panel.getByRole('dialog',{ name: '编辑监控布局' });
  const rows = dialog.locator('.monitor-layout-row');
  // Wait for the popover to move from its initial position to its anchor.
  await expect(edit).toHaveAttribute('aria-expanded', 'true');
  await rows.first().hover({ position: { x: 28, y: 15 } });
  const first = (await rows.first().boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(first.x+28, first.y+15+first.height, { steps: 6 });
  await expect(rows.first()).toHaveCSS('cursor','grabbing');
  await page.mouse.up();
  await expect(cards.first()).toHaveAttribute('data-metric','cache');
  await dialog.getByRole('button',{ name: '上移Token 用量' }).click();
  await dialog.getByRole('switch',{ name: '上下文水位' }).uncheck();
  await dialog.getByRole('button',{ name: '上移输出速率' }).click();
  await page.screenshot({path:testInfo.outputPath('layout.png'), animations:'disabled'});
  await page.keyboard.press('Escape');
  await expect(ring).toHaveCount(0);
  await page.reload();
  await open();
  await expect(cards.first()).toHaveAttribute('data-metric','usage');
  await expect(panel.locator('.monitor-mini-stack')).toHaveCount(0);
  await expect(ring).toHaveCount(0);
  expect(reads.filter(tab => tab === 'context')).toHaveLength(0);
  const cockpit = page.locator('.monitor-cockpit');
  await cockpit.getByRole('button',{ name: '将上下文水位固定到右侧栏' }).dragTo(cards.first());
  await expect(cards.first()).toHaveAttribute('data-metric','memory');
  await expect(ring).toHaveAttribute('aria-valuenow','50');
  await page.getByRole('tab',{ name: '活动', exact:true }).click();
  await cockpit.getByRole('button',{ name: '将Token 用量固定到右侧栏' }).click();
  await expect(panel.locator('.monitor-mini-stack')).toBeVisible();
  await page.evaluate(() => {
    const api = window as unknown as { __emitMonitorEvent(e: MonitorLiveEvent): void };
    for (const n of [1,2]) api.__emitMonitorEvent({type:'stream-delta',contextId:'mw-context-test',sessionId:'sess_1',threadId:`live_${n}`,activationId:null,rootTurnId:`test_${n}`,attemptId:`attempt_${n}`,kind:'text',estimatedTokens:20,phase:'streaming_text',at:new Date().toISOString()});
  });
  await expect(panel.locator('.monitor-rate-line')).toContainText('实时');
  await expect.poll(() => page.evaluate(() => {
    const a = document.querySelector('.monitor-rate-line b')?.textContent;
    return Number(a) > 0 && a === document.querySelector('.monitor-big-rate strong')?.textContent;
  })).toBe(true);
  expect(reads.filter(tab => tab === 'context')).toHaveLength(0);
  await page.screenshot({path:testInfo.outputPath('instruments.png'), animations:'disabled'});
  await edit.click();
  await dialog.getByRole('button',{ name: '恢复默认布局' }).click();
  await page.keyboard.press('Escape');
  await expect(cards.first()).toHaveAttribute('data-metric','cache');
  await expect(cards).toHaveCount(6);
  await expect(panel.locator('.monitor-mini-stack')).toBeVisible();
});

test('缓存命中率说明：主面板保留明细，窄栏可独立聚焦，空态和缺报不作零命中', async ({ page }, testInfo) => {
  await mockMonitorStream(page);
  const snapshot = cockpitSnapshot();
  const sample = snapshot.tokens.attempts[0]!;
  let reads = 0;
  await page.route('**/api/platform/monitor/read', async route => {
    const { tab } = route.request().postDataJSON();
    if (tab === 'context') return route.fulfill({ json: contextSnapshot() });
    reads++;
    await route.fulfill({ json: snapshot });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话', exact: true }).click();
  await launchMonitor(page);
  await openMonitorSlot(page);
  const panel = page.getByRole('region', { name: '缓存监控' });
  const fold = panel.getByRole('button', { name: '缓存命中率', exact: true });
  const hint = panel.getByRole('button', { name: '缓存命中率说明' });
  const metric = page.locator('.monitor-cockpit .monitor-cache-metric');
  const pin = page.getByRole('button', { name: '将缓存命中率固定到右侧栏' });
  const tip = page.locator('.monitor-cache-tooltip');
  const explanation = tip.locator('.monitor-cache-explanation');
  await expect(metric.locator('strong')).toHaveText('75.0%');
  const handle = page.locator('.workspace-inspector').getByRole('separator');
  await handle.press('End');
  await expect(handle).toHaveAttribute('aria-valuenow', (await handle.getAttribute('aria-valuemin'))!);
  const checkTip = async () => {
    await expect(page.getByRole('tooltip')).toHaveCount(1);
    await expect(explanation.locator(':scope > span')).toHaveText([
      'Morphz 的上下文管理以降低长期运行的综合成本为目标，而非最大化缓存命中率。',
      '智能体会根据需要主动调整上下文结构，减少后续推理的输入量。因此，即使缓存命中率有所下降，完成同一任务的综合成本仍可能更低。',
    ]);
    expect(await tip.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
    })).toBe(true);
  };
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await metric.locator('svg').hover();
    await checkTip();
    await expect(tip).toContainText('900 / 1,200');
    const copy = await explanation.innerText();
    await page.screenshot({ path: testInfo.outputPath(`cache-main-${colorScheme}.png`), animations: 'disabled' });
    await page.mouse.move(0, 0);
    await expect(tip).toHaveCount(0);
    await hint.hover();
    await checkTip();
    expect(await explanation.innerText()).toBe(copy);
    // Keep the number and chart visible while reading the explanation.
    const bubble = (await tip.boundingBox())!;
    const rail = (await panel.boundingBox())!;
    expect(bubble.x + bubble.width).toBeLessThanOrEqual(rail.x);
    await expect(tip.locator('.monitor-cache-breakdown')).toHaveCount(0);
    await expect(fold).toHaveAttribute('aria-expanded', 'true');
    await expect(panel.locator('.monitor-mini-chart [data-active=true]')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`cache-rail-${colorScheme}.png`), animations: 'disabled' });
    await page.mouse.move(0, 0);
    await expect(tip).toHaveCount(0);
  }
  await pin.press('Shift+Tab');
  await expect(metric).toBeFocused();
  await checkTip();
  await page.keyboard.press('Escape');
  await expect(tip).toHaveCount(0);
  await fold.press('Tab');
  await expect(hint).toBeFocused();
  await checkTip();
  await expect(hint).toHaveAttribute('aria-describedby', (await tip.getAttribute('id'))!);
  await page.keyboard.press('Shift+Tab');
  await expect(tip).toHaveCount(0);
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await hint.hover();
  await checkTip();
  await page.keyboard.press('Escape');
  await expect(tip).toHaveCount(0);
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await fold.click();
  await expect(panel.locator('strong')).toHaveText('75.0%');
  expect(reads).toBe(1);

  const refresh = async (attempts: MonitorTokensSnapshot['attempts']) => {
    snapshot.tokens = { ...snapshot.tokens, attempts, ...summarizeMonitorAttempts(attempts) };
    await page.locator('.monitor-refresh-btn').click();
    await expect(panel.locator('.monitor-mini-headline span')).toHaveText(`最近 ${attempts.length} 次调用`);
    await expect(metric.locator('strong')).toHaveText('—');
    await expect(panel.locator('strong')).toHaveText('—');
    await metric.hover();
    await checkTip();
  };
  await refresh([]);
  await expect(tip).toContainText('暂无请求记录');
  await refresh([{ ...sample, cachedInputTokens: null, uncachedInputTokens: sample.inputTokens }]);
  await expect(tip).toContainText('缺少统计，未计入');
  await expect(tip).not.toContainText('零命中');
  await expect(panel).toContainText('1 次未报告');
  expect(reads).toBe(3);
});

test("并发指示灯按 Runtime 实际容量显示占比，保留空闲和满载的区别", async ({ page }, info) => {
  await mockMonitorStream(page);
  const snapshot = cockpitSnapshot();
  const { admission, modelProvider } = snapshot.processes;
  admission.queuedCount = 0;
  admission.totalSlots = 128;
  modelProvider.maxInFlight = 64;
  admission.inFlightCount = 12;
  modelProvider.inFlight = 12;
  await page.route("**/api/platform/monitor/read", async route => {
    const { tab } = route.request().postDataJSON();
    await route.fulfill({ json: tab === "context" ? contextSnapshot() : snapshot });
  });
  await page.goto("/");
  await launchMonitor(page);
  const rows = page.getByRole("region", { name: "内核并发槽位" }).locator(".monitor-slot-row");
  async function check(row: number, used: number, total: number, lit: number) {
    const meter = rows.nth(row);
    await expect(meter.locator("strong")).toHaveText(`${used} / ${total}`);
    await expect(meter.locator(".monitor-led")).toHaveCount(Math.min(12, total));
    await expect(meter.locator(".monitor-led.is-on")).toHaveCount(lit);
  }
  await check(0, 12, 128, 1);
  await check(1, 12, 64, 2);
  await page.screenshot({ path: info.outputPath("concurrency.png"), animations: "disabled" });
  for (const [running, calls, litRunning, litCalls] of [
    [64, 32, 6, 6],
    [127, 63, 11, 11],
    [128, 64, 12, 12],
    [0, 1, 0, 1],
  ] as const) {
    admission.inFlightCount = running;
    modelProvider.inFlight = calls;
    await page.locator(".monitor-refresh-btn").click();
    await check(0, running, 128, litRunning);
    await check(1, calls, 64, litCalls);
  }
  Object.assign(admission, { totalSlots: 8, inFlightCount: 2 });
  Object.assign(modelProvider, { maxInFlight: 4, inFlight: 1 });
  await page.locator(".monitor-refresh-btn").click();
  await check(0, 2, 8, 2);
  await check(1, 1, 4, 1);
});

test("驾驶舱和右栏共用一次订阅，延迟快照、主动刷新和重连都同步", async ({ page }) => {
  await mockMonitorStream(page);
  const reads: string[] = [];
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/platform/monitor/read', async route => {
    const { tab } = route.request().postDataJSON();
    if (tab === 'context') return route.fulfill({ json: contextSnapshot() });
    reads.push(tab);
    if (tab === 'cockpit' && reads.length === 2) await delayed;
    await route.fulfill({ json: tab === 'cockpit' ? cockpitSnapshot() : tokensSnapshot() });
  });
  const streams = () => page.evaluate(() => {
    const api = window as unknown as { __activeMonitorStreamCount(): number; __totalMonitorStreamsOpened(): number };
    return [api.__activeMonitorStreamCount(), api.__totalMonitorStreamsOpened()];
  });
  const pushMiss = (sequence: number) => page.evaluate(event => {
    const api = window as unknown as { __emitMonitorEvent(e: MonitorLiveEvent): void };
    api.__emitMonitorEvent(event);
    api.__emitMonitorEvent(event);
  }, { type: 'model-usage', contextId: 'mw-context-test', attempt: { ...tokensSnapshot(100).attempts[0]!,
    sequence, eventId: `model_usage_${sequence}`, cachedInputTokens: 0, uncachedInputTokens: 600 } } as const);
  await page.goto('/');
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话', exact: true }).click();
  await launchMonitor(page);
  const tab = await openMonitorSlot(page);
  const panel = page.getByRole('region', { name: '缓存监控' });
  const sidebar = panel.locator('strong');
  const cockpit = page.locator('.monitor-cockpit .monitor-cache-metric strong');
  const both = async (value: string) => {
    await expect(cockpit).toHaveText(value);
    await expect(sidebar).toHaveText(value);
    expect(await streams()).toEqual([1, 1]);
  };
  await expect(sidebar).toHaveText('75.0%');
  try {
    await page.locator('.monitor-refresh-btn').click();
    await expect.poll(() => reads).toEqual(['cockpit', 'cockpit']);
    await pushMiss(101);
    await expect(sidebar).toHaveText('50.0%');
  } finally { release(); }
  await both('50.0%');
  await page.locator('.monitor-refresh-btn').click();
  await both('75.0%');
  await pushMiss(102);
  await both('50.0%');
  await page.evaluate(() => (window as unknown as { __reconnectMonitor(): void }).__reconnectMonitor());
  await both('75.0%');
  await page.getByRole('tab', { name: '活动', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await pushMiss(103);
  await expect(cockpit).toHaveText('50.0%');
  await tab.click();
  await both('50.0%');
  await page.getByRole('button', { name: '关闭应用 活动监视器', exact: true }).click();
  await expect(cockpit).toHaveCount(0);
  await expect(panel).toHaveCount(0);
  await expect(tab).toHaveCount(0);
  await expect(page.locator('#subject-tab-activity')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(streams).toEqual([0, 1]);
  expect(reads).toEqual(['cockpit', 'cockpit', 'cockpit', 'cockpit']);
});

conversationTest('跨工作区保留驾驶舱时切换、刷新及返回均不清空界面', async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await mockMonitorStream(page);
  const reads: { tab: string; projectId: string }[] = [];
  let original: string | undefined;
  await page.route('**/api/platform/monitor/read', async route => {
    const { tab, projectId } = route.request().postDataJSON();
    original ??= projectId;
    reads.push({ tab, projectId });
    await route.fulfill({ json: tab === 'cockpit' ? cockpitSnapshot() : tab === 'context' ? contextSnapshot() : tokensSnapshot(projectId === original ? undefined : 100) });
  });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const dialogue = page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '对话', exact: true });
  const panel = page.getByRole('region', { name: '缓存监控' });
  const cockpit = page.locator('.monitor-cockpit .monitor-cache-metric strong');
  const title = `监控切换${Date.now()}`;
  const hub = page.getByLabel(`${title}项目主页`, { exact: true });
  await page.goto('/');
  await enableExperimentalApps(page);
  await dialogue.click();
  await launchMonitor(page);
  const tab = page.locator('.workspace-inspector #subject-tab-monitor');
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('strong')).toHaveText('75.0%');
  await expect(cockpit).toHaveText('75.0%');
  await button('新建项目').click();
  await page.getByLabel('项目名称', { exact: true }).fill(title);
  expect(original).toBeTruthy();
  let destination: string | undefined;
  reads.length = 0;
  await button('创建').click();
  for (const stage of ['switch', 'reload']) {
    if (stage === 'reload') await page.reload();
    await expect(page.locator('.startup-splash-overlay')).toBeHidden({ timeout: 10000 });
    await expect(hub).toBeVisible();
    await expect(panel.locator('strong')).toHaveText('66.7%');
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(cockpit).toHaveCount(0);
    await expect(page.locator('.workspace-inspector [data-contribution=app]')).toHaveCount(1);
    await expect.poll(() => page.evaluate(() => (window as unknown as { __activeMonitorStreamCount(): number }).__activeMonitorStreamCount())).toBe(1);
    destination ??= reads.find(r => r.tab === 'tokens' && r.projectId !== original)?.projectId;
    expect(destination).toBeTruthy();
    expect(destination).not.toBe(original);
    expect(reads).toContainEqual({ tab: 'tokens', projectId: destination });
    // Project creation can still refresh the old workspace before the new source takes over.
    const from = stage === 'reload' ? 0 : reads.findIndex(r => r.projectId === destination);
    expect(reads.slice(from).filter(r => r.projectId !== destination || r.tab === 'cockpit')).toEqual([]);
    reads.length = 0;
    expect(errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`${stage}.png`) });
  }
  const group = page.getByRole('group', { name: title + '的会话', exact: true });
  await group.locator('.sidebar-project-heading').hover();
  const createConversation = group.getByRole('button', { name: `新建项目对话：${title}`, exact: true });
  await createConversation.click();
  const input = await openInput(page);
  await input.fill('检查监控切换');
  await input.press('Enter');
  const other = page.getByLabel('打开对话：对话 1', { exact: true });
  await expect(other).toHaveAttribute('aria-current', 'true');
  const main = page.locator('.project-link').filter({ hasText: title });
  for (const choice of [main, other, main, other]) {
    await choice.click();
    await expect(choice).toHaveAttribute('aria-current', 'true');
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(panel.locator('strong')).toHaveText('66.7%');
  }
  expect(reads.filter(r => r.projectId !== destination || r.tab === 'cockpit')).toEqual([]);
  await dialogue.click();
  await expect(panel.locator('strong')).toHaveText('75.0%');
  await launchMonitor(page);
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('strong')).toHaveText('75.0%');
  await expect(cockpit).toHaveText('75.0%');
  await page.screenshot({ path: testInfo.outputPath('return.png') });
  await dialogue.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await button('全部应用').click();
  await button('打开Code').click();
  await expect(button('关闭应用 Code')).toBeAttached();
  await expect(panel.locator('strong')).toHaveText('75.0%');
  await button('关闭应用 Code').click();
  await expect(button('关闭应用 Code')).toHaveCount(0);
  await expect(panel.locator('strong')).toHaveText('75.0%');
  await dialogue.click();
  await expect(panel).toBeVisible();
  await button('关闭应用 活动监视器').click();
  await expect(panel).toHaveCount(0);
  await expect(tab).toHaveCount(0);
  await expect(page.locator('.workspace-inspector [role=tab]')).toHaveCount(4);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __activeMonitorStreamCount(): number }).__activeMonitorStreamCount())).toBe(0);
  expect(errors).toEqual([]);
});

test("活动监视器驾驶舱严格按需读取并实时流式渲染并发线程速率，关闭后立即断流", async ({
  page,
}) => {
  const cacheReads: string[] = [];
  const monitorCalls: Array<{ tab: MonitorTab; beforeSequence?: number }> = [];
  let resolveInitial!: () => void;
  const initial = new Promise<void>((resolve) => { resolveInitial = resolve; });
  const controlCalls: Array<{
    action: string;
    targetId: string;
    expectedRevision?: number;
  }> = [];
  await mockMonitorStream(page);
  await page.route("**/api/connection/check", async (route) => {
    await route.fulfill({
      json: {
        state: "connected",
        endpoint: "http://127.0.0.1:18089",
        modelState: "configured",
        model: "gpt-6.2-sol",
        message: "",
        checkedAt: "2026-12-12T08:00:00.000Z",
        configurable: true,
        modelSettingsAvailable: true,
      },
    });
  });

  await page.route("**/api/platform/monitor/read", async (route) => {
    const body = route.request().postDataJSON() as {
      tab: MonitorTab;
      beforeSequence?: number;
    };
    if (body.tab === "thread-cache") {
      const { threadId } = route.request().postDataJSON();
      cacheReads.push(threadId);
      return route.fulfill({ json: {
        tab: "thread-cache", contextId: "mw-context-test", threadId,
        totals: {
          attempts: 40, inputTokens: 40000, reportedAttempts: 40,
          reportedInputTokens: 40000, hitAttempts: 20, hitInputTokens: 20000,
          cachedInputTokens: 18000, cacheReuseRatio: 0.9, cacheHitRatio: 0.45,
        },
      } });
    }
    monitorCalls.push({ tab: body.tab, beforeSequence: body.beforeSequence });
    if (body.tab === "cockpit") {
      await initial;
      return route.fulfill({ json: cockpitSnapshot() });
    }
    if (body.tab === "processes") {
      return route.fulfill({ json: processesSnapshot() });
    }
    if (body.tab === "context") {
      return route.fulfill({ json: contextSnapshot() });
    }
    return route.fulfill({ json: tokensSnapshot(body.beforeSequence) });
  });

  await page.route("**/api/platform/monitor/control", async (route) => {
    const body = route.request().postDataJSON() as {
      action: string;
      targetId: string;
      expectedRevision?: number;
    };
    controlCalls.push(body);
    return route.fulfill({ json: { ok: true, ...body } });
  });

  // 1. 进入首页并测试开发者模式切换，期间严禁触发任何监视器读取或实时流订阅
  await page.goto("/");
  await openSettings(page, "智能体连接");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(
    dialog.getByRole("button", { name: "打开 Runtime Dashboard" }),
  ).toHaveCount(0);
  const devSwitch = dialog.getByRole("switch", { name: "开发者模式" });
  await expect(devSwitch).not.toBeChecked();
  await devSwitch.click();
  await expect(devSwitch).toBeChecked();
  await expect(
    dialog.getByRole("button", { name: "打开 Runtime Dashboard" }),
  ).toBeVisible();
  await devSwitch.click();
  await expect(
    dialog.getByRole("button", { name: "打开 Runtime Dashboard" }),
  ).toHaveCount(0);
  await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  expect(monitorCalls).toEqual([]);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __totalMonitorStreamsOpened?: () => number })
          .__totalMonitorStreamsOpened?.() ?? -1,
    ),
  ).toBe(0);

  // 2. 打开 Dock「全部应用」启动「活动监视器」驾驶舱
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await page.getByRole("button", { name: '打开活动监视器', exact: true }).click();

  const monitor = page.locator(".monitor-app.monitor-cockpit");
  await expect(monitor).toBeVisible();
  try {
    await expect(monitor.getByRole("status")).toHaveText("正在同步运行状态…");
    await expect(monitor.locator(".monitor-big-rate")).toHaveCount(0);
  } finally {
    resolveInitial();
  }
  await expect(monitor.locator("svg.monitor-oscilloscope")).toBeVisible();
  await expect(
    monitor.getByRole("progressbar", { name: "上下文 Token 占用进度" }),
  ).toBeVisible();
  await expect(monitor.locator(".monitor-slots-card")).toBeVisible();
  await expect(monitor.getByText("自动化巡检目标")).toBeVisible();
  await expect(monitor.getByText("主对话线程")).toBeVisible();
  expect(monitorCalls).toEqual([{ tab: "cockpit", beforeSequence: undefined }]);

  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __activeMonitorStreamCount?: () => number })
            .__activeMonitorStreamCount?.() ?? 0,
      ),
    )
    .toBe(1);

  const cache = monitor.locator(".monitor-cache-metric");
  await expect(cache).toContainText("缓存命中率");
  await expect(cache.locator("strong")).toHaveText("75.0%");
  await cache.hover();
  const cacheTip = page.locator(".monitor-cache-tooltip");
  await expect(cacheTip).toContainText("900 / 1,200");
  await expect(cacheTip).toContainText("1 / 1 次");
  await expect(cacheTip).not.toContainText("复用率");
  await page.keyboard.press("Escape");
  await expect(cacheTip).toHaveCount(0);
  const completed = monitor.locator(".monitor-proc-row").filter({ has: page.locator(".monitor-cache-read") }).first();
  await expect(completed.locator(".monitor-cache-read")).toContainText("900 75.0%");
  expect(cacheReads).toEqual([]);
  await completed.click();
  const detail = monitor.locator(".monitor-proc-detail-row");
  await expect(detail).toContainText("900 75.0%");
  await expect(detail).toContainText("本线程累计 · 40 次请求");
  await expect(detail).toContainText("缓存命中率 45.0%");
  await expect(detail).toContainText("18,000 / 40,000");
  await expect(detail).toContainText("零命中 20 次");
  await expect(detail).toContainText("复用率（仅命中请求） 90.0%");
  expect(cacheReads).toEqual(["thread_1"]);
  await completed.click();

  // 3. 推送连接与双并发实时流事件，验证单线程 tok/s、阶段胶囊及顶部汇总速率
  await page.evaluate(() => {
    const emit = (window as unknown as {
      __emitMonitorEvent?: (payload: MonitorLiveEvent) => number;
    }).__emitMonitorEvent;
    if (!emit) throw new Error("missing __emitMonitorEvent");
    const now = Date.now();
    emit({
      type: "connected",
      contextId: "mw-context-test",
      at: new Date(now).toISOString(),
    });
    emit({
      type: "stream-delta",
      contextId: "mw-context-test",
      sessionId: "sess_1",
      threadId: "thread_live_1",
      activationId: null,
      rootTurnId: "turn_live_1",
      attemptId: "att_live_1",
      kind: "text",
      estimatedTokens: 28,
      phase: "streaming_text",
      at: new Date(now - 200).toISOString(),
    });
    emit({
      type: "stream-delta",
      contextId: "mw-context-test",
      sessionId: null,
      threadId: "thread_live_2",
      activationId: null,
      rootTurnId: "turn_live_2",
      attemptId: "att_live_2",
      kind: "reasoning",
      estimatedTokens: 16,
      phase: "reasoning",
      at: new Date(now - 100).toISOString(),
    });
  });

  await expect(monitor.locator(".monitor-conn-badge")).toHaveText("并发执行中");
  const row1 = monitor.locator(".monitor-proc-row.is-live", { hasText: "thread_live_1" });
  const row2 = monitor.locator(".monitor-proc-row.is-live", { hasText: "thread_live_2" });
  await expect(row1).toBeVisible();
  await expect(row1).toContainText("输出中");
  await expect(row1).toContainText("tok/s");
  await expect(row2).toBeVisible();
  await expect(row2).toContainText("实时推理线程");
  await expect(row2).toContainText("推理中");
  await expect(row2.locator(".monitor-tok-cell")).toHaveText("~16");
  await expect(row2).toContainText("tok/s");
  const topRateText = await monitor.locator(".monitor-big-rate strong").innerText();
  expect(Number.parseFloat(topRateText)).toBeGreaterThan(0);

  // 4. 验证「仅运行中」筛选、已失效定时计划展示与「暂停 / 清除」控制闭环
  await expect(monitor.locator(".monitor-proc-row.is-tier-3")).toHaveCount(2);
  const rejectedRow = monitor.locator(".monitor-proc-row", {
    hasText: "性能热点排查与修复完成后提交 git",
  });
  await expect(rejectedRow).toContainText("已失效");
  await expect(rejectedRow.locator(".monitor-stage-pill")).toHaveClass(/is-idle/);
  await expect(rejectedRow).toContainText("原线程已结束 · 不会再调度");
  await expect(rejectedRow).toContainText("10/23");
  await expect(rejectedRow).not.toContainText("16:59:31");
  await expect(monitor.locator(".monitor-slot-warn")).toHaveCount(0);

  const all = monitor.getByRole("button", { name: /^全部 \(/ });
  const allLabel = await all.innerText();
  await monitor.getByRole("button", { name: /仅运行中/ }).click();
  await expect(all).toHaveText(allLabel);
  const filter = monitor.getByLabel("查找任务与线程");
  await filter.fill("thread_live_1");
  await expect(row1).toBeVisible();
  await expect(row2).toHaveCount(0);
  const toggle = row1.getByRole("button").first();
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await filter.press("Escape");
  await expect(row2).toBeVisible();
  expect(monitorCalls).toHaveLength(1);
  expect(controlCalls).toEqual([]);
  await expect(monitor.locator(".monitor-proc-row.is-tier-3")).toHaveCount(0);
  await monitor.getByRole("button", { name: /^全部 \(/ }).click();
  await expect(monitor.locator(".monitor-proc-row.is-tier-3")).toHaveCount(2);

  await rejectedRow.click();
  await expect(monitor.locator(".monitor-proc-detail-row")).toContainText(
    "说明：原任务线程已结束，一次性计划无法派发，不会再自动调度",
  );
  await monitor.getByRole("button", { name: "清除", exact: true }).click();
  await expect.poll(() => controlCalls.length).toBe(1);
  expect(controlCalls[0]).toMatchObject({
    action: "schedule-cancel",
    targetId: "schedule_4656667be100f128c786dbd7",
    expectedRevision: 2,
  });
  await expect.poll(() => monitorCalls.length).toBe(2);

  await monitor.getByRole("button", { name: "暂停" }).click();
  await expect.poll(() => controlCalls.length).toBe(2);
  expect(controlCalls[1]).toMatchObject({
    action: "objective-pause",
    targetId: "obj_1",
  });
  await expect.poll(() => monitorCalls.length).toBe(3);
  expect(monitorCalls[2]).toEqual({ tab: "cockpit", beforeSequence: undefined });

  // 5. 验证可展开抽屉（KPI 指标块 + 只读会话明细表 + 历史明细翻页）
  await monitor.getByRole("button", { name: "记忆中 1 会话" }).click();
  const mountedDrawer = monitor.getByLabel("已挂载会话目录");
  const wsStats = mountedDrawer.locator(".monitor-ws-stats");
  await expect(wsStats).toContainText("记忆中会话");
  await expect(wsStats).toContainText("仅摘要");
  await expect(wsStats).toContainText("早期未载入");
  await expect(wsStats).toContainText("独立隔离");
  await expect(wsStats).not.toContainText("已归档");
  await expect(mountedDrawer.locator("table.monitor-sessions-table")).toBeVisible();
  await expect(mountedDrawer.locator(".monitor-sess-chip")).toHaveCount(0);
  await expect(mountedDrawer.getByText("默认对话会话")).toBeVisible();
  await expect(mountedDrawer).toContainText("当前");
  await expect(mountedDrawer.locator("table.monitor-sessions-table")).not.toContainText("完整");

  await monitor.getByRole("button", { name: "历史明细" }).click();
  await expect(monitor.getByLabel("模型调用历史明细")).toBeVisible();
  await monitor.getByRole("button", { name: "加载更早记录" }).click();
  await expect.poll(() => monitorCalls.length).toBe(4);
  expect(monitorCalls[3]).toEqual({ tab: "tokens", beforeSequence: 100 });

  const ledger = monitor.getByLabel("模型调用历史明细");
  const attempts = ledger.locator("tbody tr");
  await expect(attempts).toHaveCount(2);
  const total = monitor.locator(".monitor-mini-metric").filter({ hasText: "窗口总量" });
  await expect(total).toContainText("1.5K");
  await expect(attempts.first().locator(".monitor-cache-read")).toContainText("900 75.0%");
  await expect(attempts.last().locator(".monitor-cache-read")).toContainText("400 66.7%");
  const attempt = { ...tokensSnapshot().attempts[0]!, eventId: "evt_3", sequence: 101,
    cachedInputTokens: 0, uncachedInputTokens: 1200 };
  await page.evaluate((event) => {
    const { __emitMonitorEvent: emit } = window as unknown as {
      __emitMonitorEvent: (e: MonitorLiveEvent) => number;
    };
    emit(event);
    emit(event);
  }, { type: "model-usage", contextId: "mw-context-test", attempt } as const);
  await expect(total).toContainText("3.0K");
  await expect(cache.locator("strong")).toHaveText("37.5%");
  await cache.hover();
  await expect(cacheTip).toContainText("最近 2 次请求");
  await expect(cacheTip).toContainText("1 / 2 次");
  await expect(cacheTip).toContainText("命中率 37.5%");
  await expect(cacheTip).toContainText("900 / 2,400");
  await expect(cacheTip).toContainText("复用率（仅命中请求） 75.0%");
  await expect(monitor.locator(".monitor-proc-row .monitor-cache-read").filter({ hasText: /^0 0%$/ })).toHaveCount(1);

  const pushUsage = (sequence: number, cachedInputTokens: number | null) =>
    page.evaluate((event) => {
      (window as unknown as {
        __emitMonitorEvent: (e: MonitorLiveEvent) => number;
      }).__emitMonitorEvent(event);
    }, {
      type: "model-usage",
      contextId: "mw-context-test",
      attempt: { ...attempt, sequence, eventId: `usage_${sequence}`, cachedInputTokens },
    } as const);
  await pushUsage(102, 0);
  await expect(cache.locator("strong")).toHaveText("0%");
  await expect(cacheTip).toContainText("0 / 2,400");
  await expect(cacheTip).not.toContainText("复用率");
  await pushUsage(103, null);
  await expect(cacheTip).toContainText("缺少统计，未计入 1 次");
  await expect(cacheTip).toContainText("0 / 1,200");
  await expect(cache.locator("strong")).toHaveText("0%");
  await pushUsage(104, null);
  await expect(cache.locator("strong")).toHaveText("—");
  await expect(cacheTip).toContainText("缺少统计，未计入 2 次");
  await expect(cacheTip).not.toContainText("零命中");
  await page.keyboard.press("Escape");
  await expect(attempts).toHaveCount(2);
  expect(monitorCalls).toHaveLength(4);

  // 同一条订阅恢复，且收到 connected 回执。只补读一次最新状态，历史翻页保持原位。
  await page.evaluate(() => {
    const api = window as unknown as { __reconnectMonitor: () => void };
    api.__reconnectMonitor();
  });
  await expect(total).toContainText("1.5K");
  await expect(attempts).toHaveCount(2);
  await expect(ledger.getByText("750", { exact: true })).toBeVisible();
  expect(monitorCalls).toHaveLength(5);
  expect(monitorCalls[4]).toMatchObject({ tab: "cockpit" });
  await ledger.getByRole("button", { name: "回到最新" }).click();
  await expect(attempts).toHaveCount(1);
  await expect(monitor.getByRole("button", { name: "加载更早记录" })).toBeVisible();
  expect(monitorCalls).toHaveLength(5);

  // 关闭抽屉后迟到的历史页不能覆盖新视图，二次打开也不会自动发起翻页。
  let releasePage!: () => void;
  const pending = new Promise<void>((resolve) => { releasePage = resolve; });
  await page.route("**/api/platform/monitor/read", async (route) => {
    if (route.request().postDataJSON().tab !== "tokens") return route.fallback();
    await pending;
    return route.fulfill({ json: tokensSnapshot(100) });
  }, { times: 1 });
  const requested = page.waitForRequest((req) =>
    req.url().endsWith("/api/platform/monitor/read") && req.postDataJSON().tab === "tokens",
  );
  try {
    await monitor.getByRole("button", { name: "加载更早记录" }).click();
    await requested;
    await expect(ledger.getByText("加载中…")).toBeVisible();
    await monitor.getByRole("button", { name: "收起历史明细" }).click();
    await monitor.getByRole("button", { name: "历史明细" }).click();
  } finally {
    releasePage();
  }
  await expect(attempts).toHaveCount(1);
  await expect(monitor.getByRole("button", { name: "加载更早记录" })).toBeEnabled();
  expect(monitorCalls).toHaveLength(5);

  // 6. 通过 Dock 全部应用打开第二个应用，在左侧栏运行区依次关闭后返回对话且实时 SSE 断流
  await openInput(page);
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await page.getByRole("button", { name: "打开认知", exact: true }).click();

  const runningTriggers = page.locator(".sidebar-running-list .sidebar-running-trigger");
  await expect(runningTriggers).toHaveCount(2);
  await expect(runningTriggers.nth(0)).toHaveText("活动监视器");
  await expect(runningTriggers.nth(1)).toHaveText("认知");

  await page.getByRole("button", { name: "关闭应用 认知", exact: true }).click();
  await expect(runningTriggers).toHaveCount(1);
  await expect(monitor).toBeVisible();

  await page.getByRole("button", { name: "关闭应用 活动监视器", exact: true }).click();
  await expect(monitor).toHaveCount(0);
  await expect(page.locator(".topbar .toolbar-title")).toHaveText("对话");
  await expect(page.getByRole("heading", { name: "工作台", exact: true })).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __activeMonitorStreamCount?: () => number })
            .__activeMonitorStreamCount?.() ?? -1,
      ),
    )
    .toBe(0);
});
