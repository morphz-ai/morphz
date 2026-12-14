import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import { httpFixtureClient } from "./http-fixture-client.js";
import type {
  CognitionFrameDetail,
  CognitionGraphSnapshot,
  CognitionMutateAction,
  CognitionSearchPage,
} from "../packages/core/src/cognition.js";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

function buildGraphSnapshot(protectedThird = false): CognitionGraphSnapshot {
  return {
    generatedAt: "2026-12-12T08:00:00.000Z",
    contextId: "mw-context-test",
    activeSessionId: "sess_main",
    mindVersion: protectedThird ? 105 : 104,
    cognitiveTick: 42,
    stats: {
      activeFrames: 520,
      protectedFrames: protectedThird ? 23 : 22,
      retiringFrames: 3,
      retiredFrames: 21678,
      messageObservations: 1,
      otherObservations: 1,
      totalRelations: 700,
      displayedNodes: 3,
      displayedEdges: 4,
      truncated: true,
      limit: 240,
    },
    pressure: {
      estimatedTokens: 24000,
      level: "normal",
      softLimit: 40000,
      hardLimit: 80000,
    },
    sessions: [
      { id: "sess_main", title: "主对话", nodeCount: 2 },
      { id: "sess_wx", title: "微信 · 思勤", nodeCount: 1 },
    ],
    nodes: [
      {
        id: "frame_core_1",
        nodeKind: "frame",
        title: "参加极客部落签约仪式",
        preview: "下周三下午三点确认出席签约仪式",
        status: "active",
        activity: "active",
        protected: true,
        retiringReason: null,
        revision: 3,
        createdVersion: 80,
        updatedVersion: 104,
        formedSessionId: "sess_main",
        formedSessionTitle: "主对话",
        degree: 3,
        clusterKey: "morphz",
      },
      {
        id: "frame_rel_2",
        nodeKind: "frame",
        title: "准备合作演示方案",
        preview: "与产品团队核对演示提纲",
        status: "retiring",
        activity: "retiring",
        protected: false,
        retiringReason: null,
        revision: 2,
        createdVersion: 85,
        updatedVersion: 88,
        formedSessionId: "sess_main",
        formedSessionTitle: "主对话",
        degree: 1,
        clusterKey: "morphz",
      },
      {
        id: "frame_wx_3",
        nodeKind: "frame",
        title: "思勤偏好精简技术汇报",
        preview: "沟通习惯与结论先行原则",
        status: "active",
        activity: "active",
        protected: protectedThird,
        retiringReason: null,
        revision: 1,
        createdVersion: 90,
        updatedVersion: 98,
        formedSessionId: "sess_wx",
        formedSessionTitle: "微信 · 思勤",
        degree: 1,
        clusterKey: "style",
      },
      {
        id: "msg_obs_1",
        nodeKind: "message",
        title: "下周三三点去极客部落签约",
        preview: "下周三下午三点去极客部落完成智能协作项目签约仪式",
        status: "active",
        activity: "active",
        protected: false,
        retiringReason: null,
        revision: 1,
        createdVersion: 103,
        updatedVersion: 103,
        formedSessionId: "sess_main",
        formedSessionTitle: "主对话",
        degree: 2,
        clusterKey: "chat/user_message",
        reference: "@e1",
        topic: "chat/user_message",
        actor: "human",
        timestamp: "2026-12-12T07:50:00Z",
        toolName: null,
      },
      {
        id: "env_obs_2",
        nodeKind: "observation",
        title: "calendar_lookup 日程核对",
        preview: "已确认下周三下午 15:00 会议室与极客部落行程无冲突",
        status: "active",
        activity: "active",
        protected: true,
        retiringReason: null,
        revision: 1,
        createdVersion: 104,
        updatedVersion: 104,
        formedSessionId: "sess_main",
        formedSessionTitle: "主对话",
        degree: 1,
        clusterKey: "runtime/tool_result",
        reference: "@e2",
        topic: "runtime/tool_result",
        actor: "agent",
        timestamp: "2026-12-12T07:51:00Z",
        toolName: "calendar_lookup",
      },
    ],
    edges: [
      {
        id: "frame_core_1|informs|frame_rel_2",
        subject: "frame_core_1",
        relation: "informs",
        object: "frame_rel_2",
      },
      {
        id: "frame_wx_3|qualifies|frame_core_1",
        subject: "frame_wx_3",
        relation: "qualifies",
        object: "frame_core_1",
      },
      {
        id: "msg_obs_1|derived|frame_core_1",
        subject: "msg_obs_1",
        relation: "derived",
        object: "frame_core_1",
      },
      {
        id: "msg_obs_1|caused|env_obs_2",
        subject: "msg_obs_1",
        relation: "caused",
        object: "env_obs_2",
      },
    ],
  };
}

function buildFrameDetail(
  frameId: string,
  restored = false,
  protectedIds = new Set<string>(["frame_core_1"]),
): CognitionFrameDetail {
  const isRetired = frameId === "frame_retired_88" && !restored;
  const isProtected = protectedIds.has(frameId);
  return {
    generatedAt: "2026-12-12T08:00:00.000Z",
    contextId: "mw-context-test",
    mindVersion: 104,
    activeSessionId: "sess_main",
    frame: {
      id: frameId,
      title:
        frameId === "frame_retired_88"
          ? "去年极客部落初版备忘"
          : frameId === "frame_wx_3"
            ? "思勤偏好精简技术汇报"
            : "参加极客部落签约仪式",
      preview: "结构化认知摘要内容",
      body: `(context-body (project morphz) (title "详情示例 ${frameId}") (state confirmed))`,
      fields: [
        { key: "project", label: "所属范围", value: "morphz" },
        {
          key: "title",
          label: "主题",
          value:
            frameId === "frame_retired_88"
              ? "去年极客部落初版备忘"
              : frameId === "frame_wx_3"
                ? "思勤偏好精简技术汇报"
                : "参加极客部落签约仪式",
        },
      ],
      status: isRetired ? "retired" : "active",
      protected: isProtected,
      retiringReason: null,
      revision: 3,
      createdVersion: 80,
      updatedVersion: 104,
      formedSessionId: "sess_main",
      formedSessionTitle: "主对话",
      sourceSessionTitles: ["主对话"],
      sources: ["msg_1"],
    },
    neighbors:
      frameId === "frame_retired_88"
        ? [
            {
              id: "frame_core_1",
              title: "参加极客部落签约仪式",
              preview: "当前核心结论",
              status: "active",
              protected: true,
              relation: "supersedes",
              direction: "outgoing",
              depth: 1,
              updatedVersion: 104,
            },
          ]
        : [
            {
              id: "frame_wx_3",
              title: "思勤偏好精简技术汇报",
              preview: "沟通习惯",
              status: "active",
              protected: protectedIds.has("frame_wx_3"),
              relation: "qualifies",
              direction: "incoming",
              depth: 1,
              updatedVersion: 98,
            },
          ],
    truncated: false,
    nextCursor: null,
  };
}

test("认知内置应用严格按需读取、星图渲染、退役搜索、单节点解剖与 CAS 生命周期操作", async ({
  page,
}) => {
  const readCalls: Array<{ limit?: number }> = [];
  const frameCalls: string[] = [];
  const searchCalls: Array<{ query: string; status?: string }> = [];
  const mutateCalls: Array<{ frameId: string; action: CognitionMutateAction }> = [];
  let restoredRetired = false;
  const protectedIds = new Set<string>(["frame_core_1"]);

  // 注入模拟 EventSource，观测实时事件订阅与销毁
  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    const activeSources = new Set<{ dispatch: (payload: unknown) => void }>();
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
        activeSources.add(this.entry);
        queueMicrotask(() => {
          if (this.readyState === 2) return;
          const openEv = new Event("open");
          this.onopen?.(openEv);
          this.dispatchEvent(openEv);
        });
      }

      close() {
        this.readyState = 2;
        activeSources.delete(this.entry);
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
      __cognitionStreamCount?: () => number;
      __totalCognitionStreamsOpened?: () => number;
      __emitCognitionEvent?: (payload: unknown) => number;
    };
    win.__cognitionStreamCount = () => activeSources.size;
    win.__totalCognitionStreamsOpened = () => totalOpened;
    win.__emitCognitionEvent = (payload: unknown) => {
      for (const s of activeSources) s.dispatch(payload);
      return activeSources.size;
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

  await page.route("**/api/platform/cognition/read", async (route) => {
    const body = (route.request().postDataJSON() ?? {}) as { limit?: number };
    readCalls.push(body);
    await route.fulfill({
      json: buildGraphSnapshot(protectedIds.has("frame_wx_3")),
    });
  });

  await page.route("**/api/platform/cognition/frame", async (route) => {
    const body = route.request().postDataJSON() as { frameId: string };
    frameCalls.push(body.frameId);
    await route.fulfill({
      json: buildFrameDetail(body.frameId, restoredRetired, protectedIds),
    });
  });

  await page.route("**/api/platform/cognition/search", async (route) => {
    const body = route.request().postDataJSON() as {
      query: string;
      status?: string;
    };
    searchCalls.push({ query: body.query, status: body.status });
    const pageData: CognitionSearchPage = {
      generatedAt: "2026-12-12T08:00:00.000Z",
      contextId: "mw-context-test",
      query: body.query,
      hits: [
        {
          frameId: "frame_retired_88",
          title: "去年极客部落初版备忘",
          snippet: "退役于早期版本的技术议程",
          retired: !restoredRetired,
          score: 9.4,
          updatedVersion: 48,
          documentKind: "frame",
        },
        {
          frameId: "frame_core_1",
          title: "参加极客部落签约仪式",
          snippet: "当前活跃的核心决策",
          retired: false,
          score: 8.1,
          updatedVersion: 104,
          documentKind: "frame",
        },
      ],
      nextCursor: null,
      hasMore: false,
    };
    await route.fulfill({ json: pageData });
  });

  await page.route("**/api/platform/cognition/mutate", async (route) => {
    const body = route.request().postDataJSON() as {
      frameId: string;
      action: CognitionMutateAction;
    };
    mutateCalls.push({ frameId: body.frameId, action: body.action });
    if (body.action === "restore") restoredRetired = true;
    if (body.action === "protect") protectedIds.add(body.frameId);
    if (body.action === "unprotect") protectedIds.delete(body.frameId);
    await route.fulfill({
      json: {
        ok: true,
        frameId: body.frameId,
        action: body.action,
        mindVersion: 105,
        protected: protectedIds.has(body.frameId),
        status: "active",
      },
    });
  });

  // Closing the last app returns to Dialogue. Other specs can leave open
  // tabs on the shared test desk, which would correctly take focus instead.
  const platform = await PlatformClient.connect(httpFixtureClient());
  const { deskId } = await platform.ensurePersonalSpaces();
  for (const tab of await platform.appViews()) {
    if (tab.workspaceId !== deskId || tab.status !== "open") continue;
    await platform.closeAppView({
      commandId: randomUUID(),
      viewId: tab.id,
      expectedRevision: tab.revision,
    });
  }

  // 1. 打开主界面时严禁发起任何 cognition 读取
  await page.goto("/");
  await page.waitForTimeout(150);
  expect(readCalls).toEqual([]);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __cognitionStreamCount?: () => number })
          .__cognitionStreamCount?.() ?? -1,
    ),
  ).toBe(0);

  // 2. 通过启动器打开「认知」
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await page.getByRole("button", { name: "打开认知", exact: true }).click();

  const view = page.getByTestId("cognition-view");
  await expect(view).toBeVisible();
  await expect(page.locator(".topbar .toolbar-title")).toHaveText("认知");
  await expect(view.locator(".cognition-stage canvas")).toBeVisible();
  await expect(page.locator(".topbar .cognition-stats-inline")).toHaveCount(0);
  await expect(page.locator(".topbar .cognition-version-tag")).toHaveCount(0);
  await expect(page.locator(".topbar .cognition-metrics")).toHaveCount(0);
  await expect(view.locator(".cognition-info-popover")).toHaveCount(0);

  const metaRow = view.locator(".cognition-hud-meta-row");
  await expect(metaRow).toBeVisible();
  const statsInline = metaRow.locator(".cognition-stats-inline");
  await expect(statsInline.getByText("v104", { exact: true })).toBeVisible();
  await expect(statsInline.getByText("520", { exact: true })).toBeVisible();
  await expect(statsInline.getByText("21,678", { exact: true })).toBeVisible();
  const legend = metaRow.locator(".cognition-legend");
  await expect(legend.getByText("核心保护")).toBeVisible();
  await expect(legend.getByText("活跃认知")).toBeVisible();
  await expect(legend.getByText("待退役")).toBeVisible();
  await expect(legend.getByText("待沉淀")).toHaveCount(0);
  await expect(statsInline.getByText(/已退役/)).toBeVisible();
  await expect(legend.getByText("沉静")).toHaveCount(0);
  await expect(legend.getByText("消息")).toBeVisible();
  await expect(legend.getByText("观测")).toBeVisible();
  const metaGeometry = await metaRow.evaluate((row) => {
    const leg = row.querySelector(".cognition-legend")!.getBoundingClientRect();
    const st = row.querySelector(".cognition-stats-inline")!.getBoundingClientRect();
    const s = getComputedStyle(row);
    return {
      legendTop: leg.top,
      legendRight: leg.right,
      statsTop: st.top,
      statsLeft: st.left,
      borderTop: s.borderTopWidth,
      bg: s.backgroundColor,
    };
  });
  expect(metaGeometry.borderTop).toBe("0px");
  expect(metaGeometry.bg).toBe("rgba(0, 0, 0, 0)");
  expect(Math.abs(metaGeometry.legendTop - metaGeometry.statsTop)).toBeLessThan(6);
  expect(metaGeometry.legendRight).toBeLessThanOrEqual(metaGeometry.statsLeft);

  const hudBox = await page.locator(".cognition-hud-top").boundingBox();
  expect(hudBox).toBeTruthy();
  expect(hudBox!.height).toBeLessThanOrEqual(48);
  const filterCapsuleBox = await view.locator(".cognition-hud-filter").boundingBox();
  const viewCapsuleBox = await view.locator(".cognition-hud-view").boundingBox();
  expect(filterCapsuleBox).toBeTruthy();
  expect(viewCapsuleBox).toBeTruthy();
  expect(filterCapsuleBox!.height).toBeLessThanOrEqual(30);
  expect(viewCapsuleBox!.height).toBeLessThanOrEqual(30);
  const selectBox = await page.locator(".cognition-session-select").boundingBox();
  expect(selectBox).toBeTruthy();
  expect(selectBox!.height).toBeGreaterThanOrEqual(20);
  expect(selectBox!.height).toBeLessThanOrEqual(26);
  expect(readCalls.length).toBe(1);

  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __cognitionStreamCount?: () => number })
            .__cognitionStreamCount?.() ?? 0,
      ),
    )
    .toBe(1);

  // 3. 检索已退役历史并点击打开解剖抽屉
  const searchInput = page.getByLabel("搜索认知");
  await searchInput.fill("极客部落");
  await page.getByRole("button", { name: "召回检索" }).click();

  expect(searchCalls.length).toBe(1);
  const hitButton = view.locator(".cognition-search-hit", {
    hasText: "去年极客部落初版备忘",
  });
  await expect(hitButton).toBeVisible();
  await searchInput.fill("另外一条");
  await expect(hitButton).toHaveCount(0);
  await searchInput.press("Escape");
  await expect(searchInput).toHaveValue("");
  expect(searchCalls).toHaveLength(1);
  await searchInput.fill("极客部落");
  await searchInput.press("Enter");
  await expect(hitButton).toBeVisible();
  await hitButton.click();

  const inspector = view.locator(".cognition-inspector");
  await expect(inspector).toBeVisible();
  await expect(inspector.getByText("已退役")).toBeVisible();
  expect(frameCalls).toEqual(["frame_retired_88"]);

  // 4. 对已退役认知执行「重新激活」(restore)
  await inspector.getByRole("button", { name: "重新激活" }).click();
  expect(mutateCalls[0]).toEqual({
    frameId: "frame_retired_88",
    action: "restore",
  });

  // 5. 在解剖抽屉展开原始 S-expr 并跳转到相邻活跃节点 -> 锚定保护
  await inspector.getByRole("button", { name: "查看原始结构" }).click();
  await expect(inspector.locator(".cognition-raw-sexpr")).toBeVisible();

  await inspector
    .locator(".cognition-neighbor-item", { hasText: "参加极客部落签约仪式" })
    .click();
  await expect(inspector.getByText("思勤偏好精简技术汇报")).toBeVisible();

  await inspector
    .locator(".cognition-neighbor-item", { hasText: "思勤偏好精简技术汇报" })
    .click();
  await inspector.getByRole("button", { name: "锚定保护" }).click();
  expect(mutateCalls[1]).toEqual({
    frameId: "frame_wx_3",
    action: "protect",
  });
  await expect(statsInline.getByText("v105", { exact: true })).toBeVisible();

  // 6. 收到 chat/context_tx_committed 后防抖刷新
  const beforeEventReads = readCalls.length;
  await page.evaluate(() => {
    const emit = (window as unknown as {
      __emitCognitionEvent?: (payload: unknown) => number;
    }).__emitCognitionEvent;
    emit?.({
      type: "lifecycle",
      contextId: "mw-context-test",
      topic: "chat/context_tx_committed",
      sessionId: "sess_main",
      threadId: null,
      objectiveId: null,
      jobId: null,
      at: "2026-12-12T08:01:00.000Z",
    });
  });
  await expect.poll(() => readCalls.length).toBeGreaterThan(beforeEventReads);

  // 7. 确认全程无反复断连重连，关闭「认知」标签页后返回主对话且实时流释放、空闲零轮询
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __totalCognitionStreamsOpened?: () => number })
          .__totalCognitionStreamsOpened?.() ?? -1,
    ),
  ).toBe(1);

  await page.getByRole("button", { name: "关闭应用 认知", exact: true }).click();
  await expect(view).toHaveCount(0);
  await expect(page.locator(".topbar .toolbar-title")).toHaveText("对话");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __cognitionStreamCount?: () => number })
            .__cognitionStreamCount?.() ?? -1,
      ),
    )
    .toBe(0);
});
