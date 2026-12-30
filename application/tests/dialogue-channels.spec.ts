import { expect, test, type Page } from "@playwright/test";
import {
  STATIC_CHANNEL_CATALOG,
  type ChannelAccountView,
  type ChannelDeliveryView,
  type ChannelLiveEvent,
  type ChannelLoginSnapshot,
} from "../packages/core/src/channels.js";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import {
  PlatformClient,
  platformHistorySchema,
  type PlatformHistory,
} from "../apps/web/src/platform-client.js";
import { httpFixtureClient } from "./http-fixture-client.js";
import { openAppShortcutMenuItem } from "./interaction-helpers.js";

type ChannelMockState = {
  dialogueId: string;
  listAccountsCount: number;
  getAccountCount: number;
  retryDeliveryCalls: Array<{ accountId: string; deliveryId: string }>;
  accounts: ChannelAccountView[];
  deliveries: ChannelDeliveryView[];
  logins: Map<string, ChannelLoginSnapshot>;
  historyByConversation: Map<string, PlatformHistory>;
};

async function installChannelMocks(page: Page) {
  const apiClient = await PlatformClient.connect(httpFixtureClient());
  const spaces = await apiClient.ensurePersonalSpaces();
  const now = "2026-12-12T03:00:00.000Z";

  const state: ChannelMockState = {
    dialogueId: spaces.dialogueId,
    listAccountsCount: 0,
    getAccountCount: 0,
    retryDeliveryCalls: [],
    accounts: [],
    deliveries: [],
    logins: new Map(),
    historyByConversation: new Map(),
  };

  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    const activeChannelStreams = new Set<ChannelMockEventSource>();
    (window as unknown as {
      __activeChannelStreamCount?: () => number;
      __emitChannelEvent?: (payload: unknown) => void;
    }).__activeChannelStreamCount = () => activeChannelStreams.size;
    (window as unknown as {
      __emitChannelEvent?: (payload: unknown) => void;
    }).__emitChannelEvent = (payload: unknown) => {
      window.dispatchEvent(
        new CustomEvent("morphz:test-channel-event", { detail: payload }),
      );
    };

    class ChannelMockEventSource extends EventTarget {
      readonly url: string;
      readonly withCredentials = false;
      readyState: number = NativeEventSource.CONNECTING;
      onopen: EventSource["onopen"] = null;
      onmessage: EventSource["onmessage"] = null;
      onerror: EventSource["onerror"] = null;

      constructor(url: string) {
        super();
        this.url = url;
        activeChannelStreams.add(this);
        window.addEventListener("morphz:test-channel-event", this.receive);
        queueMicrotask(() => {
          if (this.readyState === NativeEventSource.CLOSED) return;
          this.readyState = NativeEventSource.OPEN;
          const openEv = new Event("open");
          this.dispatchEvent(openEv);
          this.onopen?.call(this as unknown as EventSource, openEv);
          this.emitPayload({ type: "connected", channelsRevision: 1 });
        });
      }

      private emitPayload(value: unknown) {
        if (this.readyState !== NativeEventSource.OPEN) return;
        const msg = new MessageEvent("message", {
          data: JSON.stringify(value),
        });
        this.dispatchEvent(msg);
        this.onmessage?.call(this as unknown as EventSource, msg);
      }

      private receive = (event: Event) => {
        this.emitPayload((event as CustomEvent).detail);
      };

      close() {
        this.readyState = NativeEventSource.CLOSED;
        activeChannelStreams.delete(this);
        window.removeEventListener("morphz:test-channel-event", this.receive);
      }
    }

    window.EventSource = new Proxy(NativeEventSource, {
      construct(target, args) {
        const parsed = new URL(String(args[0]), window.location.href);
        if (parsed.pathname === "/api/platform/channels/stream") {
          return new ChannelMockEventSource(parsed.href);
        }
        return Reflect.construct(target, args);
      },
    });
  });

  const injectChannelConversations = (
    list: Array<{
      id: string;
      projectId: string;
      kind?: "default" | "named";
      title: string;
      revision: number;
      createdAt: string;
      updatedAt: string;
      archivedAt: string | null;
    }>,
  ) => {
    const existingIds = new Set(list.map((c) => c.id));
    const injected = state.accounts
      .filter((a) => !existingIds.has(a.conversationId))
      .map((a) => ({
        id: a.conversationId,
        projectId: a.projectId,
        kind: "named" as const,
        title: a.displayName,
        revision: 1,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
        archivedAt: null,
      }));
    return [...list, ...injected];
  };

  await page.route(/\/api\/platform\/bootstrap(?:\?.*)?$/, async (route) => {
    const res = await route.fetch();
    const actual = (await res.json()) as {
      startup?: {
        conversations?: Array<{
          id: string;
          projectId: string;
          kind?: "default" | "named";
          title: string;
          revision: number;
          createdAt: string;
          updatedAt: string;
          archivedAt: string | null;
        }>;
        navigation?: {
          runtime?: {
            configured?: boolean;
            connected?: boolean;
            [k: string]: unknown;
          };
          [k: string]: unknown;
        };
        [k: string]: unknown;
      };
      [k: string]: unknown;
    };
    if (Array.isArray(actual.startup?.conversations)) {
      actual.startup.conversations = injectChannelConversations(
        actual.startup.conversations,
      );
    }
    if (state.historyByConversation.size > 0 && actual.startup?.navigation?.runtime) {
      actual.startup.navigation.runtime.configured = true;
      actual.startup.navigation.runtime.connected = true;
    }
    await route.fulfill({ response: res, json: actual });
  });

  await page.route(/\/api\/platform\/runtime-navigation(?:\?.*)?$/, async (route) => {
    const res = await route.fetch();
    const actual = (await res.json()) as {
      runtime?: {
        configured?: boolean;
        connected?: boolean;
        [k: string]: unknown;
      };
      [k: string]: unknown;
    };
    if (state.historyByConversation.size > 0 && actual.runtime) {
      actual.runtime.configured = true;
      actual.runtime.connected = true;
    }
    await route.fulfill({ response: res, json: actual });
  });

  await page.route(
    /\/api\/platform\/conversations\/navigation(?:\?.*)?$/,
    async (route) => {
      const res = await route.fetch();
      const actual = (await res.json()) as Array<{
        id: string;
        projectId: string;
        kind?: "default" | "named";
        title: string;
        revision: number;
        createdAt: string;
        updatedAt: string;
        archivedAt: string | null;
      }>;
      await route.fulfill({
        response: res,
        json: Array.isArray(actual)
          ? injectChannelConversations(actual)
          : actual,
      });
    },
  );

  await page.route(
    /\/api\/platform\/projects\/[^/]+\/conversations\/([^/?]+)\/history(?:\?.*)?$/,
    async (route) => {
      const url = new URL(route.request().url());
      const match = /\/conversations\/([^/]+)\/history$/.exec(url.pathname);
      const convId = match ? decodeURIComponent(match[1]!) : "";
      const seeded = state.historyByConversation.get(convId);
      if (seeded) {
        await route.fulfill({
          json: platformHistorySchema.parse({ ...seeded, nextCursor: null }),
        });
        return;
      }
      if (convId.startsWith("chconv_") || state.historyByConversation.size > 0) {
        await route.fulfill({
          json: platformHistorySchema.parse({
            inputs: [],
            runtime: {
              ...disconnectedRuntime,
              configured: true,
              connected: true,
              model: "test-model",
              deliveries: [],
              messages: [],
            },
            nextCursor: null,
          }),
        });
        return;
      }
      await route.continue();
    },
  );

  await page.route("**/api/platform/channels/catalog", async (route) => {
    await route.fulfill({
      json: {
        available: true,
        channels: [
          ...STATIC_CHANNEL_CATALOG,
          {
            name: "qqbot",
            display_name: "QQ机器人",
            availability: "planned",
            support_tier: "official_api",
            capabilities: {
              direct_messages: true,
              group_messages: false,
              threads: false,
              typing: false,
              message_edit: false,
              native_streaming: false,
              attachments: false,
              rich_interactions: false,
            },
            progress_delivery: "final_only",
            login_modes: ["credentials"],
          },
        ],
      },
    });
  });

  await page.route(
    /\/api\/platform\/channels\/accounts\/([^/]+)\/deliveries(?:\?.*)?$/,
    async (route) => {
      const url = new URL(route.request().url());
      const m = /\/accounts\/([^/]+)\/deliveries$/.exec(url.pathname);
      const accountId = m ? decodeURIComponent(m[1]!) : "";
      await route.fulfill({
        json: {
          deliveries: state.deliveries.filter((d) => d.accountId === accountId),
          hasMore: false,
          nextCursor: null,
        },
      });
    },
  );

  await page.route("**/api/platform/channels/deliveries/retry", async (route) => {
    const body = route.request().postDataJSON() as {
      accountId: string;
      deliveryId: string;
    };
    state.retryDeliveryCalls.push({
      accountId: body.accountId,
      deliveryId: body.deliveryId,
    });
    const idx = state.deliveries.findIndex(
      (d) => d.deliveryId === body.deliveryId,
    );
    if (idx === -1) {
      await route.fulfill({ status: 404, json: { message: "未找到投递记录" } });
      return;
    }
    const updated: ChannelDeliveryView = {
      ...state.deliveries[idx]!,
      state: "pending",
      errorClass: null,
      attemptCount: state.deliveries[idx]!.attemptCount + 1,
      updatedAt: new Date().toISOString(),
    };
    state.deliveries[idx] = updated;
    await route.fulfill({ json: updated });
  });

  await page.route("**/api/platform/channels/accounts/update", async (route) => {
    const body = route.request().postDataJSON() as {
      accountId: string;
      expectedRevision: number;
      displayName?: string;
      autoReply?: boolean;
      syncUiReplies?: boolean;
      paused?: boolean;
    };
    const idx = state.accounts.findIndex((a) => a.accountId === body.accountId);
    if (idx === -1) {
      await route.fulfill({ status: 404, json: { message: "账号不存在" } });
      return;
    }
    const prev = state.accounts[idx]!;
    if (prev.revision !== body.expectedRevision) {
      await route.fulfill({ status: 409, json: { message: "通道修订冲突" } });
      return;
    }
    const updated: ChannelAccountView = {
      ...prev,
      ...(body.displayName !== undefined
        ? { displayName: body.displayName }
        : {}),
      ...(body.autoReply !== undefined ? { autoReply: body.autoReply } : {}),
      ...(body.syncUiReplies !== undefined
        ? { syncUiReplies: body.syncUiReplies }
        : {}),
      ...(body.paused !== undefined
        ? { status: body.paused ? "paused" : "online" }
        : {}),
      revision: prev.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    state.accounts[idx] = updated;
    await route.fulfill({ json: updated });
  });

  await page.route("**/api/platform/channels/accounts/delete", async (route) => {
    const body = route.request().postDataJSON() as { accountId: string };
    const found = state.accounts.find((a) => a.accountId === body.accountId);
    state.accounts = state.accounts.filter((a) => a.accountId !== body.accountId);
    await route.fulfill({
      json: {
        accountId: body.accountId,
        channel: found?.channel ?? "wechat",
        externalAccountId: found?.externalAccountId ?? "ext",
        deleted: true,
      },
    });
  });

  await page.route("**/api/platform/channels/logins", async (route) => {
    const body = route.request().postDataJSON() as {
      channel: ChannelLoginSnapshot["channel"];
      mode: ChannelLoginSnapshot["mode"];
      credentials?: { bot_token?: string };
    };
    if (body.channel === "wechat" && body.mode === "qr") {
      const snap: ChannelLoginSnapshot = {
        loginId: "login_wx_1",
        channel: "wechat",
        mode: "qr",
        status: "qr_ready",
        qrUrl: "https://weixin.qq.com/x/morphz-test-qr",
        expiresInSecs: 120,
      };
      state.logins.set(snap.loginId, snap);
      await route.fulfill({ json: snap });
      return;
    }
    if (body.channel === "telegram" && body.mode === "credentials") {
      if (body.credentials?.bot_token === "bad:token") {
        const snap: ChannelLoginSnapshot = {
          loginId: "login_tg_fail",
          channel: "telegram",
          mode: "credentials",
          status: "starting",
        };
        state.logins.set(snap.loginId, snap);
        await route.fulfill({ json: snap });
        return;
      }
      const snap: ChannelLoginSnapshot = {
        loginId: "login_tg_1",
        channel: "telegram",
        mode: "credentials",
        status: "starting",
      };
      state.logins.set(snap.loginId, snap);
      await route.fulfill({ json: snap });
      return;
    }
    await route.fulfill({ status: 400, json: { message: "未预期的登录请求" } });
  });

  await page.route(
    /\/api\/platform\/channels\/logins\/([^/]+)\/verify-code$/,
    async (route) => {
      const m = /\/logins\/([^/]+)\/verify-code$/.exec(
        new URL(route.request().url()).pathname,
      );
      const loginId = m ? decodeURIComponent(m[1]!) : "";
      const body = route.request().postDataJSON() as { code: string };
      if (body.code !== "654321") {
        await route.fulfill({
          json: {
            ...(state.logins.get(loginId) ?? {
              loginId,
              channel: "wechat",
              mode: "qr",
            }),
            status: "verify_code_required",
            retry: true,
          },
        });
        return;
      }
      const wxAcc: ChannelAccountView = {
        accountId: "acc_wx_1",
        channel: "wechat",
        externalAccountId: "wx_bot_1",
        displayName: "小雨微信",
        ownerPeerId: "wx_owner_1",
        ownerClaimPending: false,
        claimCode: null,
        claimExpiresAt: null,
        status: "online",
        autoReply: true,
        syncUiReplies: true,
        allowExternalPeers: false,
        allowGroups: false,
        conversationId: "chconv_wx_1",
        projectId: spaces.dialogueId,
        revision: 1,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      };
      state.accounts = [wxAcc, ...state.accounts];
      const confirmed: ChannelLoginSnapshot = {
        loginId,
        channel: "wechat",
        mode: "qr",
        status: "confirmed",
        externalAccountId: wxAcc.externalAccountId,
        displayName: wxAcc.displayName,
        ownerPeerId: wxAcc.ownerPeerId!,
        accountId: wxAcc.accountId,
        conversationId: wxAcc.conversationId,
        projectId: wxAcc.projectId,
        claimCode: null,
        claimExpiresAt: null,
      };
      state.logins.set(loginId, confirmed);
      await route.fulfill({ json: confirmed });
    },
  );

  await page.route(
    /\/api\/platform\/channels\/logins\/([^/]+)\/cancel$/,
    async (route) => {
      const m = /\/logins\/([^/]+)\/cancel$/.exec(
        new URL(route.request().url()).pathname,
      );
      const loginId = m ? decodeURIComponent(m[1]!) : "";
      const prev = state.logins.get(loginId);
      const cancelled: ChannelLoginSnapshot = {
        ...(prev ?? {
          loginId,
          channel: "wechat",
          mode: "qr",
        }),
        status: "cancelled",
      };
      state.logins.set(loginId, cancelled);
      await route.fulfill({ json: cancelled });
    },
  );

  await page.route(
    /\/api\/platform\/channels\/logins\/([^/?]+)$/,
    async (route) => {
      if (route.request().method() !== "GET") {
        await route.fallback();
        return;
      }
      const m = /\/logins\/([^/]+)$/.exec(
        new URL(route.request().url()).pathname,
      );
      const loginId = m ? decodeURIComponent(m[1]!) : "";
      const snap = state.logins.get(loginId);
      if (!snap) {
        await route.fulfill({ status: 404, json: { message: "登录不存在" } });
        return;
      }
      await route.fulfill({ json: snap });
    },
  );

  await page.route(
    /\/api\/platform\/channels\/accounts\/([^/?]+)$/,
    async (route) => {
      if (route.request().method() !== "GET") {
        await route.fallback();
        return;
      }
      const m = /\/accounts\/([^/]+)$/.exec(
        new URL(route.request().url()).pathname,
      );
      const accountId = m ? decodeURIComponent(m[1]!) : "";
      state.getAccountCount += 1;
      const found = state.accounts.find((a) => a.accountId === accountId);
      if (!found) {
        await route.fulfill({ status: 404, json: { message: "通道不存在" } });
        return;
      }
      await route.fulfill({ json: found });
    },
  );

  await page.route(/\/api\/platform\/channels\/accounts(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url());
    const convId = url.searchParams.get("conversationId");
    if (convId) {
      state.getAccountCount += 1;
      const found = state.accounts.find((a) => a.conversationId === convId) ?? null;
      await route.fulfill({ json: found });
      return;
    }
    state.listAccountsCount += 1;
    await route.fulfill({
      json: {
        accounts: state.accounts,
        hasMore: false,
        nextCursor: null,
      },
    });
  });

  async function emitChannelEvent(event: ChannelLiveEvent) {
    await page.evaluate((payload) => {
      (window as unknown as {
        __emitChannelEvent?: (data: unknown) => void;
      }).__emitChannelEvent?.(dataPayload(payload));
      function dataPayload(p: unknown) {
        return p;
      }
    }, event);
  }

  return { apiClient, state, emitChannelEvent };
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

test("1-2. 对话侧栏默认折叠零请求、健康空闲零轮询，展开按需加载与收起卸载，以及微信扫码+PIN 与 TG 6位认领闭环", async ({
  page,
}) => {
  const mock = await installChannelMocks(page);
  await page.goto("/");

  const nav = page.getByRole("navigation", { name: "主导航", exact: true });
  await expect(
    nav.locator('[data-sidebar-key="morphz.dialogue@1.0.0"]'),
  ).toBeVisible();

  // Scenario 1: Initial collapsed Dialogue triggers ZERO `/channels/accounts` requests & ZERO SSE streams.
  expect(mock.state.listAccountsCount).toBe(0);
  expect(mock.state.getAccountCount).toBe(0);
  await page.waitForTimeout(1500);
  expect(mock.state.listAccountsCount).toBe(0);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __activeChannelStreamCount?: () => number })
          .__activeChannelStreamCount?.() ?? -1,
    ),
  ).toBe(0);

  // Idle controls are hidden on desktop hover-capable pointers and reveal on hover
  const dialogueRow = nav.locator(".sidebar-app-row", {
    has: page.locator('[data-sidebar-key="morphz.dialogue@1.0.0"]'),
  });
  const projectsRow = nav.locator(".sidebar-app-row", {
    has: page.locator('[data-sidebar-key="morphz.projects@1.0.0"]'),
  });
  await expect
    .poll(async () =>
      dialogueRow
        .locator(".sidebar-app-controls")
        .evaluate((el) => getComputedStyle(el).opacity),
    )
    .toBe("0");
  await expect
    .poll(async () =>
      projectsRow
        .locator(".sidebar-app-controls")
        .evaluate((el) => getComputedStyle(el).opacity),
    )
    .toBe("0");

  // Plan A: Dialogue hover reveals only expand/collapse (>), without a header (+) action button
  await dialogueRow.hover();
  await expect
    .poll(async () =>
      dialogueRow
        .locator(".sidebar-app-controls")
        .evaluate((el) => getComputedStyle(el).opacity),
    )
    .toBe("1");
  await expect(dialogueRow.locator(".sidebar-app-controls button")).toHaveCount(
    1,
  );
  const dialogueTriggerBox = await dialogueRow
    .locator(".sidebar-app-trigger")
    .boundingBox();
  const dialogueControlsBox = await dialogueRow
    .locator(".sidebar-app-controls")
    .boundingBox();
  expect(dialogueTriggerBox).not.toBeNull();
  expect(dialogueControlsBox).not.toBeNull();
  expect(
    dialogueTriggerBox!.x + dialogueTriggerBox!.width,
  ).toBeGreaterThanOrEqual(
    dialogueControlsBox!.x + dialogueControlsBox!.width,
  );

  const projectsPlus = projectsRow.getByRole("button", {
    name: "新建项目",
    exact: true,
  });
  await projectsPlus.hover();
  await expect
    .poll(async () =>
      projectsRow
        .locator(".sidebar-app-controls")
        .evaluate((el) => getComputedStyle(el).opacity),
    )
    .toBe("1");
  const projectsTriggerBg = await projectsRow
    .locator(".sidebar-app-trigger")
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(projectsTriggerBg).not.toBe("rgba(0, 0, 0, 0)");

  // Regression guard: sidebar action (+) & expand (>) controls must stay ~26x26 and center their glyph
  for (const ctrl of [
    projectsPlus,
    projectsRow.locator(".sidebar-app-chevron"),
  ]) {
    const geom = await ctrl.evaluate((btn) => {
      const svg = btn.querySelector("svg")!;
      const b = btn.getBoundingClientRect();
      const s = svg.getBoundingClientRect();
      return {
        bw: b.width,
        bh: b.height,
        dx: Math.abs(s.left + s.width / 2 - (b.left + b.width / 2)),
        dy: Math.abs(s.top + s.height / 2 - (b.top + b.height / 2)),
      };
    });
    expect(geom.bw).toBeLessThanOrEqual(27);
    expect(geom.bh).toBeLessThanOrEqual(27);
    expect(geom.dx).toBeLessThanOrEqual(1);
    expect(geom.dy).toBeLessThanOrEqual(1);
  }

  await page.locator("aside.sidebar").screenshot({
    path: test.info().outputPath("sidebar-row-highlight-fixed.png"),
    animations: "disabled",
  });

  // Expanding 对话 sends exactly 1 request and opens 1 shared SSE stream.
  // The collaborator and Code sections use the same list styles.
  const channelList = page.getByRole("region", {
    name: "消息通道列表",
    exact: true,
    includeHidden: true,
  });
  await page.getByRole("button", { name: "展开对话", exact: true }).click();
  await expect(channelList).toHaveCount(1);
  await expect(page.getByText("暂未接入外部通道")).toBeVisible();
  expect(mock.state.listAccountsCount).toBe(1);
  await page.waitForTimeout(400);
  expect(mock.state.listAccountsCount).toBe(1);

  // Collapsing 对话 unmounts subtree and closes SSE stream.
  await page.getByRole("button", { name: "收起对话", exact: true }).click();
  await expect(channelList).toHaveCount(0);
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          (window as unknown as { __activeChannelStreamCount?: () => number })
            .__activeChannelStreamCount?.() ?? -1,
      ),
    )
    .toBe(0);

  // Scenario 2A: Plan A — expand 对话 and click bottom "+ 接入通道" -> WeChat QR + PIN verification
  await page.getByRole("button", { name: "展开对话", exact: true }).click();
  await channelList
    .getByRole("button", { name: "接入通道", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole("heading", { name: "接入消息通道", exact: true }),
  ).toBeVisible();

  // Assert 2-column 6 channel cards have proper height, zero overflow, and zero vertical overlap
  const cardMetrics = await dialog
    .locator("[data-channel-choice]")
    .evaluateAll((els) =>
      els.map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          height: rect.height,
          top: rect.top,
          bottom: rect.bottom,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        };
      }),
    );
  expect(cardMetrics).toHaveLength(6);
  for (const m of cardMetrics) {
    expect(m.height).toBeGreaterThanOrEqual(72);
    expect(m.scrollWidth).toBeLessThanOrEqual(m.clientWidth);
  }
  expect(cardMetrics[2]!.top).toBeGreaterThanOrEqual(cardMetrics[0]!.bottom);
  expect(cardMetrics[4]!.top).toBeGreaterThanOrEqual(cardMetrics[2]!.bottom);
  await dialog.screenshot({
    path: test.info().outputPath("channel-onboarding-fixed.png"),
    animations: "disabled",
  });

  await dialog.locator('[data-channel-choice="wechat"]').click();
  await expect(
    dialog.getByRole("heading", { name: "扫码接入微信", exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("img", { name: "微信登录二维码", exact: true }),
  ).toBeVisible();
  await expect(dialog.locator(".channel-qr-protocol-note")).toContainText(
    "OpenClaw 协议",
  );

  // Push scanned -> verify_code_required
  await mock.emitChannelEvent({
    type: "login_update",
    snapshot: {
      loginId: "login_wx_1",
      channel: "wechat",
      mode: "qr",
      status: "scanned",
      hint: "小雨",
    },
  });
  await expect(dialog.getByText(/已扫码，请在手机上确认授权/)).toBeVisible();

  await mock.emitChannelEvent({
    type: "login_update",
    snapshot: {
      loginId: "login_wx_1",
      channel: "wechat",
      mode: "qr",
      status: "verify_code_required",
    },
  });
  await dialog.getByPlaceholder("输入数字验证码").fill("654321");
  await dialog.getByRole("button", { name: "确认提交", exact: true }).click();

  // Automatically switches into WeChat channel conversation & renders slim ChannelThreadBanner (no composer hint noise when online & syncing)
  await expect(dialog).toHaveCount(0);
  const topbar = page.locator("header.topbar");
  const banner = topbar.locator('[data-channel-banner="acc_wx_1"]');
  await expect(banner).toBeVisible();
  await expect(page.locator(".exchange-panel [data-channel-banner]")).toHaveCount(
    0,
  );
  await expect(banner).toContainText("小雨微信");
  await expect(banner).not.toContainText("微信 · 小雨微信");
  await expect(banner).not.toContainText("独立会话");
  await expect(banner.getByRole("switch", { name: "自动回复" })).toHaveCount(0);
  await expect(banner.locator(".channel-status-dot")).toBeVisible();
  await expect(page.locator('[data-channel-composer-hint="wechat"]')).toHaveCount(0);

  // Scenario 2B: Bottom "+ 接入通道" stays visible even when accounts > 0 -> Async Telegram Token + failure retry + 6-digit claim
  await page
    .locator(".sidebar-channel-list")
    .getByRole("button", { name: "接入通道", exact: true })
    .click();
  const tgDialog = page.getByRole("dialog");
  await expect(
    tgDialog.getByRole("heading", { name: "接入消息通道", exact: true }),
  ).toBeVisible();
  await tgDialog.locator('[data-channel-choice="telegram"]').click();
  await expect(
    tgDialog.getByRole("heading", { name: "配置Telegram凭据", exact: true }),
  ).toBeVisible();
  await expect(
    tgDialog.getByRole("button", { name: "返回", exact: true }),
  ).toBeVisible();
  await expect(
    tgDialog.getByRole("button", { name: "返回选择", exact: true }),
  ).toHaveCount(0);

  // First try invalid credentials: gateway returns `starting` then emits `failed` via SSE
  await tgDialog.getByPlaceholder("123456789:AA...").fill("bad:token");
  await tgDialog.getByRole("button", { name: "验证并接入", exact: true }).click();
  await expect(
    tgDialog.getByRole("button", { name: "验证并连接中…", exact: true }),
  ).toBeDisabled();
  const failedTgSnap: ChannelLoginSnapshot = {
    loginId: "login_tg_fail",
    channel: "telegram",
    mode: "credentials",
    status: "failed",
    message: "Bot Token 无效",
  };
  mock.state.logins.set("login_tg_fail", failedTgSnap);
  await mock.emitChannelEvent({
    type: "login_update",
    snapshot: failedTgSnap,
  });
  await expect(tgDialog).toContainText("Bot Token 无效");
  await expect(
    tgDialog.getByRole("button", { name: "验证并接入", exact: true }),
  ).toBeEnabled();

  // Retry with valid credentials: gateway returns `starting` then emits `confirmed` via SSE
  await tgDialog.getByPlaceholder("123456789:AA...").fill("999:mock-bot-token");
  await tgDialog.getByRole("button", { name: "验证并接入", exact: true }).click();
  await expect(
    tgDialog.getByRole("button", { name: "验证并连接中…", exact: true }),
  ).toBeDisabled();

  const tgAccInit: ChannelAccountView = {
    accountId: "acc_tg_1",
    channel: "telegram",
    externalAccountId: "tg_bot_999",
    displayName: "MorphzTG",
    ownerPeerId: null,
    ownerClaimPending: true,
    claimCode: "482916",
    claimExpiresAt: "2026-12-12T04:00:00.000Z",
    status: "online",
    autoReply: true,
    syncUiReplies: true,
    allowExternalPeers: false,
    allowGroups: false,
    conversationId: "chconv_tg_1",
    projectId: mock.state.dialogueId,
    revision: 1,
    lastError: null,
    createdAt: "2026-12-12T00:00:00.000Z",
    updatedAt: "2026-12-12T00:00:00.000Z",
  };
  mock.state.accounts = [tgAccInit, ...mock.state.accounts];
  const confirmedTgSnap: ChannelLoginSnapshot = {
    loginId: "login_tg_1",
    channel: "telegram",
    mode: "credentials",
    status: "confirmed",
    externalAccountId: tgAccInit.externalAccountId,
    displayName: tgAccInit.displayName,
    accountId: tgAccInit.accountId,
    conversationId: tgAccInit.conversationId,
    projectId: tgAccInit.projectId,
    claimCode: tgAccInit.claimCode,
    claimExpiresAt: tgAccInit.claimExpiresAt,
  };
  mock.state.logins.set("login_tg_1", confirmedTgSnap);
  await mock.emitChannelEvent({
    type: "login_update",
    snapshot: confirmedTgSnap,
  });

  // Advances to Step 2C displaying 6-digit claim code & copy fallback works inside <dialog open> even when navigator.clipboard.writeText denies
  await expect(
    tgDialog.getByRole("heading", { name: "验证Telegram本人身份", exact: true }),
  ).toBeVisible();
  await expect(tgDialog.getByTestId("channel-claim-code")).toHaveText("482916");
  // Sidebar refreshes as soon as account enters claim step
  await expect(page.locator('[data-channel-account-id="acc_tg_1"]')).toBeVisible();

  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: () => Promise.reject(new DOMException("Denied", "NotAllowedError")),
      },
    });
    const origExec = document.execCommand.bind(document);
    (window as unknown as { __copiedTexts?: string[] }).__copiedTexts = [];
    document.execCommand = (cmd: string) => {
      if (cmd === "copy") {
        const active = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
        if (active?.value) {
          (window as unknown as { __copiedTexts: string[] }).__copiedTexts.push(active.value);
        }
        return true;
      }
      return origExec(cmd);
    };
  });
  await tgDialog.getByRole("button", { name: "复制", exact: true }).click();
  await expect(tgDialog.getByRole("button", { name: "已复制", exact: true })).toBeVisible();
  expect(
    await page.evaluate(
      () => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts ?? [],
    ),
  ).toContain("482916");

  // Simulate owner completing DM `/bind 482916` -> backend broadcasts `owner_claimed`
  const tgAcc = mock.state.accounts.find((a) => a.accountId === "acc_tg_1")!;
  tgAcc.ownerPeerId = "tg_owner_777";
  tgAcc.ownerClaimPending = false;
  tgAcc.claimCode = null;
  tgAcc.claimExpiresAt = null;
  await mock.emitChannelEvent({
    type: "owner_claimed",
    accountId: "acc_tg_1",
    channel: "telegram",
    ownerPeerId: "tg_owner_777",
    conversationId: "chconv_tg_1",
    projectId: mock.state.dialogueId,
  });

  await expect(tgDialog).toHaveCount(0);
  const tgBanner = page.locator('[data-channel-banner="acc_tg_1"]');
  await expect(tgBanner).toContainText("MorphzTG");
  await expect(tgBanner).not.toContainText("Telegram · MorphzTG");
  await expect(
    page.locator('[data-channel-composer-hint="telegram"]'),
  ).toHaveCount(0);

  // Inbox now uses text segments. Guard the label center and the compact
  // horizontal inset against leakage from the base button styles.
  await nav.locator('[data-sidebar-key="morphz.inbox@1.0.0"]').click();
  const taskViewTabs = page.getByRole("group", { name: "事项负责人", exact: true });
  await expect(taskViewTabs).toBeVisible();
  const taskTabButtons = taskViewTabs.locator("button");
  await expect(taskTabButtons).toHaveText(["全部", "我的", "智能体", "未指派"]);
  for (const tabBtn of await taskTabButtons.all()) {
    const geom = await tabBtn.evaluate((btn) => {
      const label = document.createRange();
      label.selectNodeContents(btn);
      const b = btn.getBoundingClientRect();
      const s = label.getBoundingClientRect();
      return {
        horizontalInset: (b.width - s.width) / 2,
        bh: b.height,
        dx: Math.abs(s.left + s.width / 2 - (b.left + b.width / 2)),
        dy: Math.abs(s.top + s.height / 2 - (b.top + b.height / 2)),
      };
    });
    expect(geom.horizontalInset).toBeGreaterThanOrEqual(8);
    expect(geom.horizontalInset).toBeLessThanOrEqual(11.5);
    expect(geom.bh).toBeLessThanOrEqual(29);
    expect(geom.dx).toBeLessThanOrEqual(1);
    expect(geom.dy).toBeLessThanOrEqual(1);
  }
  await taskViewTabs.screenshot({
    path: test.info().outputPath("task-view-tabs-fixed.png"),
    animations: "disabled",
  });
});

async function openDeliveryFixture(page: Page, channel: ChannelAccountView["channel"]) {
  const mock = await installChannelMocks(page);
  const now = "2026-12-12T03:10:00.000Z";
  const replyTs = "2026-12-12T03:10:05.000Z";
  const wxAccount: ChannelAccountView = {
    accountId: "acc_wx_1",
    channel,
    externalAccountId: "wx_bot_1",
    displayName: channel === "wechat" ? "小雨微信" : channel,
    ownerPeerId: "wx_owner_1",
    ownerClaimPending: false,
    claimCode: null,
    claimExpiresAt: null,
    status: "online",
    autoReply: true,
    syncUiReplies: true,
    allowExternalPeers: false,
    allowGroups: false,
    conversationId: "chconv_wx_1",
    projectId: mock.state.dialogueId,
    revision: 1,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
  mock.state.accounts = [wxAccount];
  mock.state.historyByConversation.set("chconv_wx_1", {
    inputs: [
      {
        id: "in_wx_1",
        projectId: mock.state.dialogueId,
        conversationId: "chconv_wx_1",
        author: {
          principalId: mock.apiClient.boot.principalId,
          actantId: mock.apiClient.boot.actantId,
        },
        targetActantId: "morphz-agent",
        body: "从手机微信问一个问题",
        channelOrigin: {
          channel,
          accountId: "acc_wx_1",
          peerName: "小雨",
        },
        createdAt: now,
      },
    ],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      model: "test-model",
      deliveries: [
        {
          inputId: "in_wx_1",
          state: "completed",
          error: null,
          retryable: false,
        },
      ],
      messages: [
        {
          id: "reply_wx_1",
          projectId: mock.state.dialogueId,
          conversationId: "chconv_wx_1",
          inputId: "in_wx_1",
          rootId: null,
          artifactId: null,
          kind: "reply",
          createdAt: replyTs,
          text: "这是回复微信的消息内容。",
        },
      ],
    },
    scriptOutputs: [],
    nextCursor: null,
  });
  mock.state.deliveries = [
    {
      deliveryId: "deliv_q_1",
      accountId: "acc_wx_1",
      direction: "outbound",
      externalMessageId: null,
      runtimeSessionId: "mw-test-1",
      runtimeInputId: "in_wx_1",
      runtimeEventSeq: null,
      origin: "im",
      state: "quarantined",
      peerId: "wx_owner_1",
      deliveryMode: "final_reply",
      replyToMessageId: "wx_msg_1",
      errorClass: "context_token_expired",
      attemptCount: 1,
      createdAt: replyTs,
      updatedAt: replyTs,
    },
  ];

  await page.goto("/");

  // Expand 对话 & click 小雨微信
  await page.getByRole("button", { name: "展开对话", exact: true }).click();
  await page
    .locator('[data-channel-account-id="acc_wx_1"]')
    .click();

  return mock;
}

test("其他通道结果未知和部分发送不显示整条重试，迟到成功清除提示", async ({ page }, testInfo) => {
  const mock = await openDeliveryFixture(page, "telegram");
  const badge = page.locator('[data-delivery-id="deliv_q_1"]');
  await expect(badge).toBeVisible();
  for (const [state, errorClass, hint] of [
    ["quarantined", "send-outcome-uncertain", "Telegram发送结果未知"],
    ["quarantined", "send-not-started:part=2/3", "Telegram已确认前 1 段"],
    ["delivered", null, null],
  ] as const) {
    await mock.emitChannelEvent({
      type:"delivery_receipt", accountId:"acc_wx_1", deliveryId:"deliv_q_1",
      runtimeInputId:"in_wx_1", runtimeEventSeq:null, state, errorClass,
    });
    if (!hint) {await expect(badge).toHaveCount(0);continue;}
    await expect(badge).toContainText(hint);
    await expect(badge.getByRole("button")).toHaveCount(0);
    for (const width of [1440,390]) {
      await page.setViewportSize({width,height:860});
      await expect(badge).toBeVisible();
      await page.screenshot({path:testInfo.outputPath(`channel-${width}-${errorClass!.includes("part")?"part":"unknown"}.png`),animations:"disabled"});
    }
  }
});

test("3-6. 人工接管切换、消息来源与 quarantined 一键重推、零侧栏设置管理通路及 390px 窄屏无溢出", async ({
  page,
}) => {
  const mock = await openDeliveryFixture(page, "wechat");
  const topbar = page.locator("header.topbar");
  const banner = topbar.locator('[data-channel-banner="acc_wx_1"]');
  await expect(banner).toBeVisible();
  await expect(page.locator(".exchange-panel [data-channel-banner]")).toHaveCount(
    0,
  );

  // Scenario 4: Verify message channelOrigin is hidden until hover & quarantined badge uses natural copy
  const originTag = page.locator('[data-channel-origin="wechat"]');
  await expect(originTag).toContainText("微信 · 小雨");
  await expect(originTag).toHaveCSS("opacity", "0");
  await page.locator(".human-message").first().hover();
  await expect(originTag).toHaveCSS("opacity", "1");

  const failedBadge = page.locator('[data-delivery-id="deliv_q_1"]');
  await expect(failedBadge).toContainText("未能同步到微信");
  await expect(failedBadge).toContainText("请先在微信发一条消息，恢复同步后再试");
  await page.screenshot({path: test.info().outputPath("wechat-retry.png"), animations:"disabled"});

  await failedBadge.getByRole("button", { name: "重试同步", exact: true }).click();
  await expect.poll(() => mock.state.retryDeliveryCalls.length).toBe(1);
  await expect(failedBadge).toContainText("正在同步到微信…");

  for (const [errorClass, description] of [
    ["wechat-outcome-unknown:timeout", "微信发送结果未知"],
    ["send-rejected:ilink=-2:part=2/2", "微信已确认前 1 段，第 2 段未能发送"],
  ] as const) {
    await mock.emitChannelEvent({
      type: "delivery_receipt", accountId: "acc_wx_1", deliveryId: "deliv_q_1",
      runtimeInputId: "in_wx_1", runtimeEventSeq: null, state: "quarantined", errorClass,
    });
    await expect(failedBadge).toContainText(description);
    await expect(failedBadge.getByRole("button")).toHaveCount(0);
    const state = errorClass.startsWith("send-rejected") ? "partial" : "unknown";
    const originalSize = page.viewportSize()!;
    for (const size of [originalSize, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      await expect(failedBadge).toBeVisible();
      expect(await failedBadge.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= window.innerWidth && el.scrollWidth <= el.clientWidth;
      })).toBe(true);
      await page.screenshot({path: test.info().outputPath(`wechat-${state}-${size.width}.png`), animations:"disabled"});
    }
    await page.setViewportSize(originalSize);
  }

  await mock.emitChannelEvent({
    type: "delivery_receipt",
    accountId: "acc_wx_1",
    deliveryId: "deliv_q_1",
    runtimeInputId: "in_wx_1",
    runtimeEventSeq: null,
    state: "delivered",
    errorClass: null,
  });
  await expect(failedBadge).toHaveCount(0);

  // Scenario 3A: Healthy online & syncing shows zero composer hint; real <Switch> in menu & one-click recovery aligned in bottom bar
  await expect(page.locator('[data-channel-composer-hint="wechat"]')).toHaveCount(0);
  await expect(page.locator(".composer-action-bar .composer-status-slot")).toHaveCount(0);

  await banner.getByRole("button", { name: "通道更多操作", exact: true }).click();
  const syncSwitch = page.getByRole("switch", {
    name: "同步回复到微信",
    exact: true,
  });
  await expect(syncSwitch).toBeVisible();
  await expect(syncSwitch).toBeChecked();
  await syncSwitch.click();
  await expect(syncSwitch).not.toBeChecked();
  await page.keyboard.press("Escape");

  const inlineHint = page.locator(
    '.composer-action-bar [data-channel-composer-hint="wechat"]',
  );
  await expect(inlineHint).toContainText("未同步到微信");
  const alignGeom = await page.evaluate(() => {
    const plusBtn = document.querySelector(".composer-action-bar .composer-action-leading > button");
    const hint = document.querySelector('.composer-action-bar [data-channel-composer-hint="wechat"]');
    if (!plusBtn || !hint) return null;
    const pr = plusBtn.getBoundingClientRect();
    const hr = hint.getBoundingClientRect();
    return {
      dy: Math.abs(pr.top + pr.height / 2 - (hr.top + hr.height / 2)),
      sameRow: Math.abs(pr.top - hr.top) < pr.height,
    };
  });
  expect(alignGeom).not.toBeNull();
  expect(alignGeom!.sameRow).toBe(true);
  expect(alignGeom!.dy).toBeLessThanOrEqual(4);

  // Clicking the inline bottom-bar hint restores sync directly
  await inlineHint.click();
  await expect(page.locator('[data-channel-composer-hint="wechat"]')).toHaveCount(0);
  await expect(page.locator(".composer-action-bar .composer-status-slot")).toHaveCount(0);

  // Pausing via menu shows "连接已暂停" inline and clicking it resumes connection
  await banner.getByRole("button", { name: "通道更多操作", exact: true }).click();
  await page.getByRole("button", { name: "暂停连接", exact: true }).click();
  await expect(inlineHint).toContainText("连接已暂停");
  await inlineHint.click();
  await expect(page.locator('[data-channel-composer-hint="wechat"]')).toHaveCount(0);

  // Scenario 3B: Sidebar double-click free inline rename syncs both sidebar and topbar breadcrumb
  const sidebarChannelItem = page.locator('[data-channel-account-id="acc_wx_1"]');
  await sidebarChannelItem.dblclick();
  const renameInput = page.locator(".sidebar-channel-rename-input");
  await expect(renameInput).toBeVisible();
  await renameInput.fill("我的主力微信");
  await renameInput.press("Enter");
  await expect(sidebarChannelItem).toContainText("我的主力微信");
  await expect(banner).toContainText("我的主力微信");

  // Scenario 6 (narrow mobile 390px): Topbar breadcrumb & composer stay free of horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await topbar.evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true);
  expect(
    await page
      .locator(".composer")
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true);
  await page.setViewportSize({ width: 1440, height: 960 });

  // Return to main Dialogue directly from topbar breadcrumb button, then re-open channel and remove ALL 4 sidebar apps!
  const channelTitle = topbar.locator(".breadcrumb .toolbar-title button");
  await expect(channelTitle).toHaveCSS("font-size", "15px");
  await channelTitle.click();
  await expect(banner).toHaveCount(0);
  await expect(topbar.locator(".breadcrumb[data-channel-controls]")).toHaveCount(0);
  await sidebarChannelItem.click();
  await expect(banner).toBeVisible();

  const nav = page.getByRole("navigation", { name: "主导航", exact: true });
  await nav.locator('[data-sidebar-key="morphz.dialogue@1.0.0"]').click();
  await expect(banner).toHaveCount(0);

  for (const key of [
    "morphz.inbox@1.0.0",
    "morphz.objects@1.0.0",
    "morphz.projects@1.0.0",
    "morphz.dialogue@1.0.0",
  ]) {
    await openAppShortcutMenuItem(
      page,
      nav.locator(`[data-sidebar-key="${key}"]`),
      "从左侧栏移除",
    );
  }
  await expect(page.locator("aside.sidebar")).toHaveCount(0);

  // Zero-sidebar in-app Dialogue topbar channel switcher -> switch channel (no `⌄ >` chevron collision), back to main, and open onboarding
  const switcherTrigger = topbar.locator(".dialogue-channel-switcher-trigger");
  await expect(switcherTrigger).toBeVisible();
  const switcherGeom = await switcherTrigger.evaluate((btn) => {
    const svg = btn.querySelector("svg")!;
    const b = btn.getBoundingClientRect();
    const s = svg.getBoundingClientRect();
    return {
      dx: Math.abs(s.left + s.width / 2 - (b.left + b.width / 2)),
      dy: Math.abs(s.top + s.height / 2 - (b.top + b.height / 2)),
    };
  });
  expect(switcherGeom.dx).toBeLessThanOrEqual(1);
  expect(switcherGeom.dy).toBeLessThanOrEqual(1);

  await switcherTrigger.click();
  const switcherMenu = page.locator(".dialogue-channel-switcher-menu");
  await expect(switcherMenu).toBeVisible();
  await expect(switcherMenu.locator('[data-switcher-main="true"]')).toBeVisible();
  await expect(switcherMenu.locator('[data-switcher-channel-id="acc_wx_1"]')).toContainText("我的主力微信");
  await expect(switcherMenu.locator('[data-switcher-add-channel="true"]')).toBeVisible();

  await switcherMenu.locator('[data-switcher-channel-id="acc_wx_1"]').click();
  await expect(page.locator('[data-channel-banner="acc_wx_1"]')).toBeVisible();
  await expect(switcherMenu).toBeHidden();
  await expect(topbar.locator(".dialogue-channel-switcher-trigger")).toHaveCount(0);

  const activePillSwitcher = page.locator(
    '[data-channel-banner="acc_wx_1"] .channel-topbar-switcher-trigger',
  );
  await expect(activePillSwitcher).toBeVisible();
  await activePillSwitcher.click();
  await expect(switcherMenu).toBeVisible();
  await switcherMenu.locator('[data-switcher-main="true"]').click();
  await expect(page.locator('[data-channel-banner="acc_wx_1"]')).toHaveCount(0);
  await expect(switcherTrigger).toBeVisible();

  await switcherTrigger.click();
  await expect(switcherMenu).toBeVisible();
  await switcherMenu.locator('[data-switcher-add-channel="true"]').click();
  const onboardingDialog = page.getByRole("dialog", { name: "接入消息通道", exact: true });
  await expect(onboardingDialog).toBeVisible();
  await onboardingDialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(onboardingDialog).toHaveCount(0);

  // Scenario 5: Zero-sidebar topbar ProfileMenu -> 设置 -> 消息通道 -> 打开对话
  await page
    .locator(".topbar")
    .getByRole("button", { name: "用户菜单", exact: true })
    .click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settingsDialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(settingsDialog).toBeVisible();
  await settingsDialog.getByRole("button", { name: "消息通道", exact: true }).click();

  const card = settingsDialog.locator('[data-channel-settings-account="acc_wx_1"]');
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "打开对话", exact: true }).click();

  await expect(settingsDialog).toHaveCount(0);
  await expect(page.locator('[data-channel-banner="acc_wx_1"]')).toBeVisible();
});
