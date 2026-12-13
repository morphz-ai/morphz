import { expect, test } from "@playwright/test";
import { openSettings } from "./settings-helpers.js";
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
  await page.getByRole("button", { name: /活动监视器/ }).click();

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

  // 6. 点击标签栏右侧 + 新建标签页打开第二个应用（应在右侧），依次关闭后应返回对话且实时 SSE 断流
  const addTabBtn = page.getByRole("button", { name: "应用启动台", exact: true });
  await addTabBtn.click();
  await expect(page.getByRole("heading", { name: "工作台", exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "继续工作", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "应用", exact: true })).toBeVisible();
  await page.getByRole("button", { name: /^写作/ }).click();

  const tabTriggers = page.locator('.topbar .application-tabs [role="tab"]');
  await expect(tabTriggers).toHaveCount(2);
  await expect(tabTriggers.nth(0)).toHaveText("活动监视器");
  await expect(tabTriggers.nth(1)).toHaveText("写作");
  const lastTabBox = (await tabTriggers.nth(1).boundingBox())!;
  const addTabBox = (await addTabBtn.boundingBox())!;
  expect(addTabBox.x).toBeGreaterThanOrEqual(lastTabBox.x + lastTabBox.width);

  await page.getByRole("button", { name: "关闭应用 写作", exact: true }).click();
  await expect(tabTriggers).toHaveCount(1);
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
