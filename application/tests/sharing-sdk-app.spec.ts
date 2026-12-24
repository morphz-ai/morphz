import { test, expect, type Page, type FrameLocator } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { packCognitiveAppDir } from "../apps/cli/src/app-commands.js";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAppServer } from "../apps/service/src/http.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";
import { openWorkspaceDesk } from "./interaction-helpers.js";

import type { ChannelLiveEvent, ChannelLoginSnapshot } from "../packages/core/src/channels.js";

const WEB_ROOT =
  process.env.MORPHZ_SHARING_E2E_WEB_ROOT ?? resolve("dist/web");
const PACKAGE_PATH = resolve(
  process.cwd(),
  "apps/sharing-sdk-app/dist/io.morphz.sharing.morphzapp.json",
);
const SCREENSHOT_DIR =
  process.env.MORPHZ_TEST_SCREENSHOTS ||
  join(tmpdir(), "morphz-test-screenshots");
mkdirSync(SCREENSHOT_DIR, { recursive: true });

const SECRET_OWNER_MESSAGE = "OWNER_PRIVATE_TRANSCRIPT_SECRET_948271";

let tmpDir = "";
let workspace: WorkspaceStore;
let domains: Awaited<ReturnType<typeof openApplicationDomainsHost>>;
let server: ReturnType<typeof createAppServer>;
let baseURL = "";
let tenantId = "";

const wechatLogins = new Map<
  string,
  { ownerPrincipalId: string; memberId: string; snapshot: ChannelLoginSnapshot }
>();
const channelLoginSubscribers = new Set<{
  ownerPrincipalId: string;
  loginId?: string;
  emit: (event: ChannelLiveEvent) => void;
}>();
let wechatSeq = 1;

function emitWechatLoginUpdate(ownerPrincipalId: string, snapshot: ChannelLoginSnapshot) {
  for (const sub of [...channelLoginSubscribers]) {
    if (sub.ownerPrincipalId !== ownerPrincipalId) continue;
    if (sub.loginId && sub.loginId !== snapshot.loginId) continue;
    sub.emit({ type: "login_update", snapshot });
  }
}

function seedOwnerBotAndSecretTranscript(dir: string) {
  const db = new DatabaseSync(join(dir, "platform.sqlite"));
  try {
    const head = db
      .prepare("SELECT tenant_id FROM navigation_heads LIMIT 1")
      .get() as { tenant_id: string } | undefined;
    tenantId = head?.tenant_id ?? "local";
    const ownerPrincipalId = localAccess.principalId;
    const now = new Date().toISOString();

    db.prepare(
      `INSERT OR IGNORE INTO projects(tenant_id, project_id, kind, owner_principal_id, title, revision, created_at, updated_at)
       VALUES (?, ?, 'project', ?, ?, 1, ?, ?)`,
    ).run(
      tenantId,
      "proj_sharing_e2e",
      ownerPrincipalId,
      "共享验证工作区",
      now,
      now,
    );
    db.prepare(
      `INSERT OR IGNORE INTO project_members(tenant_id, project_id, principal_id, joined_at)
       VALUES (?, ?, ?, ?)`,
    ).run(tenantId, "proj_sharing_e2e", ownerPrincipalId, now);
    // Seed an owner-only private conversation row to assert zero transcript leakage.
    db.prepare(
      `INSERT OR IGNORE INTO conversations(tenant_id, conversation_id, project_id, kind, title, revision, created_at, updated_at)
       VALUES (?, ?, ?, 'named', ?, 1, ?, ?)`,
    ).run(
      tenantId,
      "conv_owner_secret",
      "proj_sharing_e2e",
      SECRET_OWNER_MESSAGE,
      now,
      now,
    );
    // Conversation for the Feishu bot account.
    db.prepare(
      `INSERT OR IGNORE INTO conversations(tenant_id, conversation_id, project_id, kind, title, revision, created_at, updated_at)
       VALUES (?, ?, ?, 'named', ?, 1, ?, ?)`,
    ).run(
      tenantId,
      "conv_feishu_e2e_1",
      "proj_sharing_e2e",
      "飞书通道会话",
      now,
      now,
    );
    // Seed an active Feishu bot account so 6-digit invite code flow runs end-to-end against SQLite.
    db.prepare(
      `INSERT OR REPLACE INTO channel_accounts(
        tenant_id, account_id, owner_principal_id, channel, external_account_id,
        display_name, credential_ref, account_role, bound_member_id,
        status, auto_reply, sync_ui_replies, allow_external_peers, allow_groups,
        conversation_id, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, 0, ?, 1, ?, ?)`,
    ).run(
      tenantId,
      "acc_feishu_e2e_1",
      ownerPrincipalId,
      "feishu",
      "feishu_bot_e2e_1",
      "家庭飞书助手",
      "cred_feishu_e2e_1",
      "owner",
      null,
      "online",
      "conv_feishu_e2e_1",
      now,
      now,
    );
  } finally {
    db.close();
  }
}

test.beforeAll(async () => {
  packCognitiveAppDir(resolve(process.cwd(), "apps/sharing-sdk-app"), {
    outPath: PACKAGE_PATH,
  });
  tmpDir = mkdtempSync(join(tmpdir(), "morphz-sharing-e2e-"));
  workspace = new WorkspaceStore(join(tmpDir, "workspace.sqlite"));
  domains = await openApplicationDomainsHost(tmpDir, workspace);
  seedOwnerBotAndSecretTranscript(tmpDir);

  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));

  const channelsAdapter = Object.assign(
    Object.create(Object.getPrototypeOf(domains.channels)),
    domains.channels,
    {
      async startSharedInviteeWechatLogin(
        access: { principalId: string },
        memberId: string,
      ): Promise<ChannelLoginSnapshot> {
        const loginId = `wx_e2e_${wechatSeq++}`;
        const snapshot: ChannelLoginSnapshot = {
          loginId,
          channel: "wechat",
          mode: "qr",
          status: "starting",
        };
        wechatLogins.set(loginId, {
          ownerPrincipalId: access.principalId,
          memberId,
          snapshot,
        });
        setTimeout(() => {
          const entry = wechatLogins.get(loginId);
          if (!entry || entry.snapshot.status !== "starting") return;
          entry.snapshot = {
            ...entry.snapshot,
            status: "qr_ready",
            qrUrl: `https://wx.qq.com/qr/morphz-sharing-e2e-${loginId}`,
            expiresInSecs: 300,
          };
          emitWechatLoginUpdate(entry.ownerPrincipalId, entry.snapshot);
        }, 120);
        return snapshot;
      },
      async getSharedInviteeWechatLogin(
        access: { principalId: string },
        loginId: string,
      ) {
        const entry = wechatLogins.get(loginId);
        if (!entry || entry.ownerPrincipalId !== access.principalId) return null;
        return { memberId: entry.memberId, snapshot: entry.snapshot };
      },
      getSharedInviteeLoginSnapshot(ownerPrincipalId: string, loginId: string) {
        const entry = wechatLogins.get(loginId);
        if (!entry || entry.ownerPrincipalId !== ownerPrincipalId) return null;
        return { memberId: entry.memberId, snapshot: entry.snapshot };
      },
      async cancelSharedInviteeWechatLogin(
        access: { principalId: string },
        loginId: string,
      ) {
        const entry = wechatLogins.get(loginId);
        if (entry && entry.ownerPrincipalId === access.principalId) {
          entry.snapshot = { ...entry.snapshot, status: "cancelled" };
          wechatLogins.delete(loginId);
        }
        return {
          loginId,
          channel: "wechat",
          mode: "qr",
          status: "cancelled",
        };
      },
      async cancelLogin(_access: unknown, req: { loginId: string }) {
        wechatLogins.delete(req.loginId);
        return {
          loginId: req.loginId,
          channel: "wechat",
          mode: "qr",
          status: "cancelled",
        };
      },
      observeEvents(
        access: { principalId: string },
        scope: { loginId?: string },
        emit: (event: ChannelLiveEvent) => void,
        onClose: () => void,
        signal?: AbortSignal,
      ) {
        const sub = { ownerPrincipalId: access.principalId, loginId: scope.loginId, emit };
        channelLoginSubscribers.add(sub);
        const close = () => {
          channelLoginSubscribers.delete(sub);
          onClose();
        };
        signal?.addEventListener("abort", close, { once: true });
        emit({ type: "connected" });
        return close;
      },
    },
  );

  server = createAppServer(workspace, {
    port,
    webRoot: WEB_ROOT,
    uiPackages: domains.uiPackages,
    cognitiveApps: domains.cognitiveApps,
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
    profiles: domains.profiles,
    workspaceChanges: domains.workspaceChanges,
    notifications: domains.notifications,
    channels: channelsAdapter,
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  baseURL = `http://127.0.0.1:${port}`;
});

test.afterAll(async () => {
  if (server?.listening) await new Promise<void>((r) => server.close(() => r()));
  await domains?.close();
  workspace?.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

async function openAppsDialog(page: Page) {
  const heading = page.getByRole("heading", { name: "应用管理", exact: true });
  if (await heading.isVisible().catch(() => false)) return;
  await openWorkspaceDesk(page);
  await expect(heading).toBeVisible({ timeout: 15_000 });
}

function sharingFrame(page: Page): FrameLocator {
  return page
    .frameLocator("iframe.cognitive-application-frame")
    .frameLocator("iframe");
}

test("io.morphz.sharing 完整第三方 SDK 端到端链路：敏感能力确认安装、直开免选择器、成员与邀请码、微信扫码推送、配额与暂停撤销、零消息泄露及明暗主题截图", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const consoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  const sharingApiResponses: string[] = [];
  page.on("response", async (res) => {
    if (res.url().includes("/api/platform/sharing/")) {
      sharingApiResponses.push(await res.text().catch(() => ""));
    }
  });

  await page.goto(baseURL, { waitUntil: "domcontentloaded" });
  // Ensure the workspace shell finished bootstrapping.
  await expect(
    page.getByRole("navigation", { name: "主导航" }),
  ).toBeVisible({ timeout: 20_000 });

  // 1. Open 应用管理 -> 接入应用 -> 添加应用 -> 导入应用包 -> upload io.morphz.sharing.morphzapp.json
  await openAppsDialog(page);
  await page.getByRole("button", { name: "接入应用", exact: true }).click();
  const managerDialog = page.getByRole("dialog", { name: "管理应用" });
  await expect(managerDialog).toBeVisible({ timeout: 10_000 });
  await managerDialog.getByRole("button", { name: "添加应用", exact: true }).click();
  const pkgTab = managerDialog.getByRole("button", { name: "导入应用包", exact: true });
  await expect(pkgTab).toBeVisible({ timeout: 10_000 });
  await pkgTab.click();

  const fileInput = page.locator('input[type="file"][accept*=".morphzapp.json"]');
  await fileInput.setInputFiles(PACKAGE_PATH);

  // Assert sensitive-capability checkbox appears and blocks install until checked.
  const confirmCheckbox = managerDialog.locator(
    'label:has-text("管理共享成员或消息通道绑定") input[type="checkbox"]',
  );
  await expect(confirmCheckbox).toBeVisible({ timeout: 10_000 });
  const installBtn = managerDialog.getByRole("button", { name: "安装应用", exact: true });
  await expect(installBtn).toBeDisabled();

  await confirmCheckbox.check();
  await expect(installBtn).toBeEnabled();
  await installBtn.click();

  // Wait for manager dialog to auto-close after successful package import.
  await expect(managerDialog).toHaveCount(0, { timeout: 15_000 });

  // 2. Stay in 应用管理 and direct-open 「共享」 from 应用列表 without any connection-picker modal!
  const sharingCard = page
    .getByRole("list", { name: "应用列表" })
    .getByRole("button", { name: /打开界面：共享/ })
    .first();
  await expect(sharingCard).toBeVisible({ timeout: 15_000 });
  await sharingCard.click();

  // Wait for sandboxed iframe and confirm NO connection picker dialog is shown.
  const frameEl = page.locator("iframe.cognitive-application-frame");
  await expect(frameEl).toBeVisible({ timeout: 15_000 });
  await expect(
    page.getByRole("dialog", { name: /选择连接|连接目标/ }),
  ).toHaveCount(0);

  const frame = sharingFrame(page);
  await expect(frame.getByRole("heading", { name: "共享智能体", exact: true })).toBeVisible({
    timeout: 15_000,
  });

  // Verify light mode theme token mirroring.
  await expect
    .poll(async () =>
      frame.locator("html").getAttribute("data-scheme"),
    )
    .toBe("light");

  // 3. Verify clean topbar title ("共享智能体", no "应用管理 >" breadcrumb), icon refresh button, and "⋯" menu.
  const topbar = page.locator("header.topbar");
  await expect(topbar.locator("h1.toolbar-title")).toHaveText("共享智能体");
  await expect(topbar).not.toContainText("应用管理");
  await expect(topbar.getByRole("button", { name: "刷新", exact: true })).toBeVisible();
  const moreHostBtn = topbar.getByRole("button", { name: "更多界面操作", exact: true });
  await expect(moreHostBtn).toBeVisible();
  await moreHostBtn.click();
  const hostMenu = page.getByRole("menu");
  await expect(hostMenu.getByRole("menuitem", { name: "刷新界面" })).toBeVisible();
  await expect(hostMenu.getByRole("menuitem", { name: "关闭界面" })).toBeVisible();
  await page.keyboard.press("Escape");

  // 4. Create a shared member ("妈妈", "家人") via Morphz native topbar action (verifying toolbarAction round-trip!).
  const topbarInviteBtn = topbar.getByRole("button", { name: "邀请成员", exact: true });
  await expect(topbarInviteBtn).toBeVisible({ timeout: 10_000 });
  // Confirm duplicate inline fallback bar inside the iframe is hidden when native toolbar is active.
  await expect(frame.locator("#fallbackBar")).toBeHidden();
  await topbarInviteBtn.click();
  const inviteDialog = frame.locator("#inviteDialog");
  await expect(inviteDialog).toBeVisible({ timeout: 10_000 });
  await frame.locator("#inputDisplayName").fill("妈妈");
  await frame.locator('.preset-chip[data-rel="家人"]').click();
  await expect(frame.locator("#inputRelationship")).toHaveValue("家人");
  await frame.locator('input[name="channelKind"][value="bot"]').check({ force: true });
  await expect(frame.locator("#botPickerField")).toBeVisible();

  // Capture Liquid Glass invite dialog screenshot (light mode).
  await expect(frame.locator('.preset-chip[data-rel="家人"]')).toHaveClass(/is-active/);
  await expect(frame.locator(".segment-option.is-selected")).toContainText("机器人邀请码");
  await page.screenshot({
    path: join(SCREENSHOT_DIR, "sharing-app-invite-modal.png"),
    fullPage: false,
    animations: "disabled",
  });

  await frame.locator("#btnSubmitInvite").click();

  const codeText = frame.locator("#generatedCodeText");
  await expect(codeText).toHaveText(/^\d{6}$/, { timeout: 10_000 });
  await expect(frame.locator("#inviteGuidePreview")).toHaveValue(/\d{6}/);
  // Test host-powered copyText capability (or graceful inline fallback).
  await frame.locator("#btnCopyCode").click();
  await expect
    .poll(async () => {
      const btnText = await frame.locator("#btnCopyCode").innerText();
      const fbVisible = await frame.locator("#copyFeedback").isVisible();
      return btnText.includes("已复制") || fbVisible;
    })
    .toBe(true);
  await frame.locator("#btnDoneCode").click();

  // Confirm Master-Detail layout, non-zero rounded corners (IACVT fixed), and truthful "等待加入" status.
  await expect(frame.locator("#memberList")).toContainText("妈妈");
  await expect(frame.locator("#memberList")).toContainText("家人");
  await expect(frame.locator("#memberList")).toContainText("等待加入");
  await expect(frame.locator("#memberList")).not.toContainText("使用中");
  await expect(frame.locator("#detailCanvas")).toContainText("妈妈");
  await expect(frame.locator("#detailCanvas")).toContainText("等待加入");
  await expect(frame.locator("#detailCanvas")).toContainText("待加入邀请");
  await expect(frame.locator("#detailCanvas")).toContainText("彼此不可见");

  const radiusCheck = await frame
    .locator(".member-row.is-selected, .quota-panel, .empty-channel-callout")
    .first()
    .evaluate((node) => getComputedStyle(node).borderRadius);
  expect(parseFloat(radiusCheck)).toBeGreaterThanOrEqual(8);

  // Assert zero bracketed English developer terms in iframe DOM.
  const bodyText = await frame.locator("body").innerText();
  expect(bodyText).not.toMatch(/\(Air-Gapped\)|\(SDK|\(human-only\)/i);
  expect(bodyText).not.toContain(SECRET_OWNER_MESSAGE);

  const assertTransparentLayers = async (expectedBackdrop: "scenery" | "butterfly", expectedScheme: "light" | "dark") => {
    await expect(page.locator(".app")).toHaveAttribute(
      "data-ambient-backdrop",
      expectedBackdrop,
      { timeout: 10_000 },
    );
    await expect
      .poll(async () => frame.locator("html").getAttribute("data-ambient-backdrop"), {
        timeout: 10_000,
      })
      .toBe(expectedBackdrop);
    await expect
      .poll(async () => frame.locator("html").getAttribute("data-scheme"), {
        timeout: 10_000,
      })
      .toBe(expectedScheme);

    const outerCheck = await page.locator("iframe.cognitive-application-frame").evaluate((el) => {
      const outerIframe = el as HTMLIFrameElement;
      const outerCs = getComputedStyle(outerIframe);
      const outerDoc = outerIframe.contentDocument;
      const outerHtmlCs = outerDoc?.documentElement ? getComputedStyle(outerDoc.documentElement) : null;
      const outerBodyCs = outerDoc?.body ? getComputedStyle(outerDoc.body) : null;
      const innerIframe = outerDoc?.querySelector("iframe") ?? null;
      const innerCs = innerIframe ? getComputedStyle(innerIframe) : null;
      return {
        outerBg: outerCs.backgroundColor,
        outerScheme: outerCs.colorScheme,
        outerHtmlBg: outerHtmlCs?.backgroundColor ?? null,
        outerHtmlScheme: outerHtmlCs?.colorScheme ?? null,
        outerBodyBg: outerBodyCs?.backgroundColor ?? null,
        innerBg: innerCs?.backgroundColor ?? null,
        innerScheme: innerCs?.colorScheme ?? null,
      };
    });
    expect(outerCheck.outerBg).toBe("rgba(0, 0, 0, 0)");
    expect(outerCheck.outerScheme).toBe(expectedScheme);
    expect(outerCheck.outerHtmlBg).toBe("rgba(0, 0, 0, 0)");
    expect(outerCheck.outerHtmlScheme).toBe(expectedScheme);
    expect(outerCheck.outerBodyBg).toBe("rgba(0, 0, 0, 0)");
    expect(outerCheck.innerBg).toBe("rgba(0, 0, 0, 0)");
    expect(outerCheck.innerScheme).toBe(expectedScheme);

    const innerCheck = await frame.locator("html").evaluate((htmlEl) => {
      const root = htmlEl as HTMLElement;
      const body = root.ownerDocument.body;
      const sharingRoot = root.ownerDocument.querySelector(".sharing-root");
      const sharingStage = root.ownerDocument.querySelector(".sharing-stage");
      return {
        htmlBg: getComputedStyle(root).backgroundColor,
        htmlScheme: getComputedStyle(root).colorScheme,
        bodyBg: getComputedStyle(body).backgroundColor,
        rootBg: sharingRoot ? getComputedStyle(sharingRoot).backgroundColor : null,
        stageBg: sharingStage ? getComputedStyle(sharingStage).backgroundColor : null,
      };
    });
    expect(innerCheck.htmlBg).toBe("rgba(0, 0, 0, 0)");
    expect(innerCheck.htmlScheme).toBe(expectedScheme);
    expect(innerCheck.bodyBg).toBe("rgba(0, 0, 0, 0)");
    expect(innerCheck.rootBg).toBe("rgba(0, 0, 0, 0)");
    expect(innerCheck.stageBg).toBe("rgba(0, 0, 0, 0)");
  };

  // Cold start defaults to ambient Scenery backdrop in Light Mode without any manual switch.
  await assertTransparentLayers("scenery", "light");
  await page.waitForTimeout(220);
  await page.screenshot({
    path: join(SCREENSHOT_DIR, "sharing-app-ambient-light.png"),
    fullPage: false,
    animations: "disabled",
  });

  // Switch to Solid backdrop and capture Light Mode solid screenshot.
  await page.getByRole("button", { name: "外观设置", exact: true }).click();
  await page.getByRole("group", { name: "背景" }).getByRole("button", { name: "纯色", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect
    .poll(async () => frame.locator("html").getAttribute("data-ambient-backdrop"), {
      timeout: 10_000,
    })
    .toBe("solid");
  await expect
    .poll(async () =>
      frame.locator(".sharing-root").evaluate((el) => getComputedStyle(el).backgroundColor),
    )
    .toBe("rgb(255, 255, 255)");
  await page.screenshot({
    path: join(SCREENSHOT_DIR, "sharing-app-light.png"),
    fullPage: false,
    animations: "disabled",
  });

  // 5. Test invalidation live refresh without polling: update member label directly in SQLite & publish invalidation.
  const db = new DatabaseSync(join(tmpDir, "platform.sqlite"));
  try {
    db.prepare(
      "UPDATE shared_members SET relationship_label = ?, revision = revision + 1 WHERE display_name = ?",
    ).run("最亲家人", "妈妈");
  } finally {
    db.close();
  }
  await domains.content.platform.bumpChannelsNavigationInternal(tenantId);
  await expect(frame.locator("#memberList")).toContainText("最亲家人", {
    timeout: 10_000,
  });
  await expect(frame.locator("#detailCanvas")).toContainText("最亲家人", {
    timeout: 10_000,
  });

  // 6. Test realistic async WeChat invitee QR flow: starting -> SSE qr_ready -> scanned -> failed -> retry -> qr_ready
  //    (strictly via /api/platform/channels/stream?loginId=..., NO manual bumpChannelsNavigationInternal!).
  await topbarInviteBtn.click();
  await frame.locator("#inviteModeSelect").selectOption({ label: "妈妈 · 最亲家人" });
  await frame.locator('input[name="channelKind"][value="wechat"]').check({ force: true });
  await frame.locator("#btnSubmitInvite").click();
  // Wait for async login_update pushing qr_ready over channel stream.
  await expect(frame.locator("#wechatStatusText")).toContainText("等待对方扫码", {
    timeout: 10_000,
  });
  // Verify scannable SVG QR data URL rendered as an <img> inside the air-gapped iframe.
  const qrImg = frame.locator("#wechatQrBox img.qr-image");
  await expect(qrImg).toBeVisible({ timeout: 10_000 });
  const qrSrc = await qrImg.getAttribute("src");
  expect(qrSrc).toMatch(/^data:image\/svg\+xml;base64,/);
  // Push scanned update over channel stream (without bumping workspace/channels nav).
  for (const entry of wechatLogins.values()) {
    entry.snapshot = { ...entry.snapshot, status: "scanned" };
    emitWechatLoginUpdate(entry.ownerPrincipalId, entry.snapshot);
  }
  await expect(frame.locator("#wechatStatusText")).toContainText("已扫码", {
    timeout: 10_000,
  });
  // Push failed update -> verify error status and retry button appear cleanly.
  for (const entry of wechatLogins.values()) {
    entry.snapshot = { ...entry.snapshot, status: "failed", message: "模拟网关超时" };
    emitWechatLoginUpdate(entry.ownerPrincipalId, entry.snapshot);
  }
  await expect(frame.locator("#wechatStatusText")).toContainText("模拟网关超时", {
    timeout: 10_000,
  });
  await expect(frame.locator("#btnRetryWechat")).toBeVisible({ timeout: 10_000 });
  // Retry generates a fresh login session that asynchronously transitions starting -> qr_ready.
  await frame.locator("#btnRetryWechat").click();
  await expect(frame.locator("#wechatStatusText")).toContainText("等待对方扫码", {
    timeout: 10_000,
  });
  await expect(frame.locator("#wechatQrBox img.qr-image")).toBeVisible({ timeout: 10_000 });
  await frame.locator("#btnCancelWechat").click();

  // 7. Switch Morphz to Dark mode via the real 「外观设置」 UI control (no reload!) and verify live theme mirroring.
  await page.getByRole("button", { name: "外观设置", exact: true }).click();
  const darkOption = page.getByRole("button", { name: /深色|暗色/ }).first();
  await expect(darkOption).toBeVisible({ timeout: 10_000 });
  await darkOption.click();
  await page.keyboard.press("Escape");
  await expect
    .poll(async () => frame.locator("html").getAttribute("data-scheme"), {
      timeout: 10_000,
    })
    .toBe("dark");
  await expect(frame.locator("#memberList")).toContainText("妈妈");
  await page.waitForTimeout(220);

  await page.screenshot({
    path: join(SCREENSHOT_DIR, "sharing-app-dark.png"),
    fullPage: false,
    animations: "disabled",
  });

  // Switch to ambient Scenery backdrop in Dark Mode and verify transparent iframe + matching color-scheme.
  await page.getByRole("button", { name: "外观设置", exact: true }).click();
  await page.getByRole("group", { name: "背景" }).getByRole("button", { name: "光影", exact: true }).click();
  await page.keyboard.press("Escape");
  await assertTransparentLayers("scenery", "dark");
  await page.waitForTimeout(220);
  await page.screenshot({
    path: join(SCREENSHOT_DIR, "sharing-app-ambient-dark.png"),
    fullPage: false,
    animations: "disabled",
  });

  // Verify switching to Butterfly ambient backdrop also keeps transparent glass canvas.
  await page.getByRole("button", { name: "外观设置", exact: true }).click();
  await page.getByRole("group", { name: "背景" }).getByRole("button", { name: "蝴蝶", exact: true }).click();
  await page.keyboard.press("Escape");
  await assertTransparentLayers("butterfly", "dark");

  // Switch back to Solid backdrop and assert opaque dark canvas returns.
  await page.getByRole("button", { name: "外观设置", exact: true }).click();
  await page.getByRole("group", { name: "背景" }).getByRole("button", { name: "纯色", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect
    .poll(async () => frame.locator("html").getAttribute("data-ambient-backdrop"), {
      timeout: 10_000,
    })
    .toBe("solid");
  await expect
    .poll(async () =>
      frame.locator(".sharing-root").evaluate((el) => getComputedStyle(el).backgroundColor),
    )
    .toBe("rgb(27, 27, 31)");

  // 8. Web search permission toggle (default ON -> OFF -> reload persistence -> ON),
  //    then Quota switch -> save -> Pause -> Resume -> Stop sharing via "⋯" menu & confirm dialog.
  const webSearchSwitch = frame.locator("#permWebSearchSwitch");
  await expect(webSearchSwitch).toBeVisible({ timeout: 10_000 });
  await expect(webSearchSwitch).toHaveAttribute("aria-checked", "true");
  await webSearchSwitch.click();
  await expect(webSearchSwitch).toHaveAttribute("aria-checked", "false", {
    timeout: 10_000,
  });
  await expect(webSearchSwitch).toBeEnabled({ timeout: 10_000 });

  // Reload page and reopen the app to verify persistence across reloads.
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible({
    timeout: 20_000,
  });
  await openAppsDialog(page);
  await page.getByRole("list", { name: "应用列表" }).getByRole("button", { name: /打开界面：共享/ }).click();
  await expect(sharingFrame(page).locator("#memberList")).toContainText("妈妈", {
    timeout: 15_000,
  });
  const reopenedFrame = sharingFrame(page);
  await expect(reopenedFrame.locator("#permWebSearchSwitch")).toHaveAttribute(
    "aria-checked",
    "false",
    { timeout: 10_000 },
  );
  await reopenedFrame.locator("#permWebSearchSwitch").click();
  await expect(reopenedFrame.locator("#permWebSearchSwitch")).toHaveAttribute(
    "aria-checked",
    "true",
    { timeout: 10_000 },
  );
  await expect(reopenedFrame.locator("#permWebSearchSwitch")).toBeEnabled({
    timeout: 10_000,
  });
  await reopenedFrame.locator('.studio-switch[aria-labelledby="quotaSwitchLabel"]').click();
  await expect(reopenedFrame.locator("#quotaDailyInput")).toBeVisible();
  await reopenedFrame.getByRole("button", { name: "30 次/天" }).click();
  await reopenedFrame.getByRole("button", { name: "保存额度" }).click();
  await expect(reopenedFrame.locator("#detailCanvas")).toContainText("今日已对话 0 / 30 次", {
    timeout: 10_000,
  });

  await reopenedFrame.locator("#detailCanvas").getByRole("button", { name: "暂停" }).click();
  await expect(reopenedFrame.locator("#memberList")).toContainText("已暂停", {
    timeout: 10_000,
  });
  await reopenedFrame.locator("#detailCanvas").getByRole("button", { name: "恢复" }).click();
  await expect(reopenedFrame.locator("#memberList")).toContainText("等待加入", {
    timeout: 10_000,
  });
  await reopenedFrame.getByRole("button", { name: "更多成员操作" }).click();
  await reopenedFrame.getByRole("menuitem", { name: "停止共享" }).click();
  await expect(reopenedFrame.locator("#confirmDialog")).toBeVisible();
  await reopenedFrame.locator("#btnSubmitConfirm").click();
  await expect(reopenedFrame.locator("#memberList")).toContainText("已停止", {
    timeout: 10_000,
  });
  await expect(reopenedFrame.locator("#permWebSearchSwitch")).toHaveCount(0);
  await expect(
    reopenedFrame.locator("#detailCanvas").getByText("已开启", { exact: true }),
  ).toBeVisible();

  // 8b. Permanently delete the already-stopped member from the visible hero action button.
  const deleteMemberBtn = reopenedFrame.locator("#detailCanvas").getByRole("button", { name: "删除成员" });
  await expect(deleteMemberBtn).toBeVisible({ timeout: 10_000 });
  await deleteMemberBtn.click();
  await expect(reopenedFrame.locator("#confirmDialog")).toBeVisible();
  await expect(reopenedFrame.locator("#confirmTitle")).toHaveText("删除成员");
  await reopenedFrame.locator("#btnSubmitConfirm").click();
  await expect(reopenedFrame.locator("#emptyStage")).toBeVisible({ timeout: 10_000 });

  // 8. Assert zero transcript leakage in all sharing API payloads.
  for (const body of sharingApiResponses) {
    expect(body).not.toContain(SECRET_OWNER_MESSAGE);
  }
  expect(
    consoleErrors.filter((e) => !e.includes("favicon")),
  ).toEqual([]);
});

test("bundledCognitiveApps=default 免导入直接展示「共享」图标与描述、直开界面、卸载后刷新与重启不复活", async ({
  page,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-sharing-bundled-e2e-"));
  let ws: WorkspaceStore | undefined;
  let dm: Awaited<ReturnType<typeof openApplicationDomainsHost>> | undefined;
  let srv: ReturnType<typeof createAppServer> | undefined;
  const start = async (port?: number) => {
    ws = new WorkspaceStore(join(dir, "workspace.sqlite"));
    dm = await openApplicationDomainsHost(dir, ws, undefined, {
      bundledCognitiveApps: "default",
    });
    let listenPort = port;
    if (!listenPort) {
      const p = createServer();
      await new Promise<void>((r) => p.listen(0, "127.0.0.1", r));
      listenPort = (p.address() as { port: number }).port;
      await new Promise<void>((r) => p.close(() => r()));
    }
    srv = createAppServer(ws, {
      port: listenPort,
      webRoot: WEB_ROOT,
      uiPackages: dm.uiPackages,
      cognitiveApps: dm.cognitiveApps,
      platformWork: dm.work,
      platformDocuments: dm.content,
      platformScripts: dm.content,
      platformReader: dm.reader,
      profiles: dm.profiles,
      workspaceChanges: dm.workspaceChanges,
      notifications: dm.notifications,
      channels: dm.channels,
    });
    await new Promise<void>((r) => srv!.listen(listenPort!, "127.0.0.1", r));
    return { url: `http://127.0.0.1:${listenPort}`, port: listenPort };
  };
  const stop = async () => {
    if (srv?.listening) {
      const closing = srv;
      closing.closeStreams?.();
      await new Promise<void>((r) => {
        closing.close(() => r());
        setImmediate(() => closing.closeAllConnections?.());
      });
    }
    await dm?.close();
    ws?.close();
    srv = undefined;
    dm = undefined;
    ws = undefined;
  };
  try {
    const started = await start();
    await page.goto(started.url, { waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("navigation", { name: "主导航" }),
    ).toBeVisible({ timeout: 20_000 });

    await openAppsDialog(page);
    const list = page.getByRole("list", { name: "应用列表" });
    const sharingCard = list.getByRole("button", { name: /打开界面：共享/ }).first();
    await expect(sharingCard).toBeVisible({ timeout: 15_000 });
    await expect(sharingCard).toContainText("邀请亲友共用同一个智能体");
    const iconImg = sharingCard.locator("img");
    await expect(iconImg).toBeVisible();
    const iconSrc = await iconImg.getAttribute("src");
    expect(iconSrc).toMatch(/^data:image\/png;base64,/);

    // Direct-open without connection picker
    await sharingCard.click();
    await expect(page.locator("iframe.cognitive-application-frame")).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByRole("dialog", { name: /选择连接|连接目标/ }),
    ).toHaveCount(0);
    const frame = sharingFrame(page);
    await expect(frame.getByRole("heading", { name: "共享智能体", exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.locator("header.topbar").getByRole("button", { name: "邀请成员", exact: true }),
    ).toBeVisible({ timeout: 10_000 });

    const nav = page.getByRole("navigation", { name: "主导航", exact: true });
    const runningList = page.locator(".sidebar-running-list");
    const sharingRunningItem = runningList.locator(
      '[data-sidebar-running-key^="cognitive:io.morphz.sharing@"]',
    );
    const sharingRunningTrigger = sharingRunningItem.locator(
      ".sidebar-running-trigger",
    );
    const readSharingViewStatuses = () => {
      const checkDb = new DatabaseSync(join(dir, "platform.sqlite"));
      try {
        return checkDb
          .prepare(
            "SELECT status FROM app_view_instances WHERE app_id = ? ORDER BY updated_at DESC",
          )
          .all("io.morphz.sharing") as Array<{ status: string }>;
      } finally {
        checkDb.close();
      }
    };

    // 1. Open -> visible in sidebar running list and highlighted as current page.
    await expect(sharingRunningItem).toBeVisible({ timeout: 10_000 });
    await expect(sharingRunningTrigger).toHaveAttribute("aria-current", "page");
    expect(readSharingViewStatuses()[0]?.status).toBe("open");

    // 2. Switch to 「对话」 and 「事项」 -> must remain in sidebar running list (not highlighted).
    await nav.locator('[data-sidebar-key="morphz.dialogue@1.0.0"]').click();
    await expect(sharingRunningItem).toBeVisible();
    await expect(sharingRunningTrigger).not.toHaveAttribute("aria-current", "page");

    await nav.locator('[data-sidebar-key="morphz.inbox@1.0.0"]').click();
    await expect(sharingRunningItem).toBeVisible();
    await expect(sharingRunningTrigger).not.toHaveAttribute("aria-current", "page");

    // 3. Reload while on 「事项」 -> sidebar running entry still persists.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(nav).toBeVisible({ timeout: 20_000 });
    await expect(sharingRunningItem).toBeVisible({ timeout: 10_000 });
    await expect(sharingRunningTrigger).not.toHaveAttribute("aria-current", "page");

    // 4. Click sidebar running entry -> restores 「共享智能体」 iframe directly without picker.
    await sharingRunningTrigger.click();
    await expect(page.locator("iframe.cognitive-application-frame")).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      sharingFrame(page).getByRole("heading", { name: "共享智能体", exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(sharingRunningTrigger).toHaveAttribute("aria-current", "page");

    // 5. Switch to 「对话」, hover & close in sidebar -> item disappears, stays on 「对话」, DB status is 'closed'.
    await nav.locator('[data-sidebar-key="morphz.dialogue@1.0.0"]').click();
    await expect(sharingRunningItem).toBeVisible();
    await expect(page.locator(".topbar .toolbar-title")).toContainText("对话");
    await sharingRunningItem.hover();
    await sharingRunningItem.locator(".sidebar-running-close").click();
    await expect(sharingRunningItem).toHaveCount(0, { timeout: 10_000 });
    await expect(page.locator(".topbar .toolbar-title")).toContainText("对话");
    await expect
      .poll(() => readSharingViewStatuses()[0]?.status, { timeout: 10_000 })
      .toBe("closed");

    // 6. Reopen from 「应用管理」, close via topbar menu -> returns to 「应用管理」, entry disappears, DB status is 'closed'.
    await openAppsDialog(page);
    await expect(sharingCard).toBeVisible({ timeout: 15_000 });
    await sharingCard.click();
    await expect(page.locator("iframe.cognitive-application-frame")).toBeVisible({
      timeout: 15_000,
    });
    await expect(sharingRunningItem).toBeVisible({ timeout: 10_000 });
    await expect
      .poll(() => readSharingViewStatuses()[0]?.status, { timeout: 10_000 })
      .toBe("open");

    await page.locator("header.topbar").getByRole("button", { name: "更多界面操作", exact: true }).click();
    await page.getByRole("menu").getByRole("menuitem", { name: "关闭界面" }).click();
    await expect(list.getByRole("button", { name: /打开界面：共享/ })).toBeVisible({
      timeout: 10_000,
    });
    await expect(sharingRunningItem).toHaveCount(0, { timeout: 10_000 });
    await expect
      .poll(() => readSharingViewStatuses()[0]?.status, { timeout: 10_000 })
      .toBe("closed");
    const sharingTileWrap = list
      .getByRole("listitem")
      .filter({ has: page.getByRole("button", { name: /打开界面：共享/ }) })
      .first();
    await sharingTileWrap.hover();
    await sharingTileWrap.locator(".application-tile-menu-trigger").click();
    await page.getByRole("button", { name: "卸载应用", exact: true }).click();
    const uninstallDialog = page.getByRole("dialog", { name: /卸载/ });
    await expect(uninstallDialog).toBeVisible({ timeout: 10_000 });
    await uninstallDialog.getByRole("button", { name: "确认卸载", exact: true }).click();
    await expect(list.getByRole("button", { name: /打开界面：共享/ })).toHaveCount(0, {
      timeout: 10_000,
    });

    // Reload page -> still absent
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("navigation", { name: "主导航" }),
    ).toBeVisible({ timeout: 20_000 });
    await openAppsDialog(page);
    await expect(
      page.getByRole("list", { name: "应用列表" }).getByRole("button", { name: /打开界面：共享/ }),
    ).toHaveCount(0);

    // Restart server on same data directory -> must NOT resurrect
    await stop();
    const restarted = await start(started.port);
    await page.goto(restarted.url, { waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("navigation", { name: "主导航" }),
    ).toBeVisible({ timeout: 20_000 });
    await openAppsDialog(page);
    await expect(
      page.getByRole("list", { name: "应用列表" }).getByRole("button", { name: /打开界面：共享/ }),
    ).toHaveCount(0);
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
