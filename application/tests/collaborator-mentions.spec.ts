import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

test("协作房间 @ 提及菜单、跨伙伴时间线交错与 Morphz 回复显式转发体验及视觉呈现", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 6);
  const agyName = `Antigravity-${suffix}`;
  const codexName = `Codex-${suffix}`;
  const screenshotDir = process.env.MORPHZ_VISUAL_SCREENSHOT_DIR;
  if (screenshotDir) {
    mkdirSync(screenshotDir, { recursive: true });
  }

  await page.goto("/");

  // 固定「协作」应用并进入
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  const collabDockBtn = page.getByRole("button", {
    name: "打开协作",
    exact: true,
  });
  await expect(collabDockBtn).toBeVisible();
  await collabDockBtn.click({ button: "right" });
  const shortcutMenu = page.locator('[data-app-shortcut-menu="true"]');
  await expect(shortcutMenu).toBeVisible();
  await shortcutMenu
    .getByRole("menuitem", { name: "固定到左侧栏", exact: true })
    .click();
  await page.keyboard.press("Escape");

  const nav = page.getByRole("navigation", { name: "主导航", exact: true });
  const collabNav = nav.getByRole("button", { name: "协作", exact: true });
  await collabNav.click();

  const expandCollabBtn = nav.getByRole("button", {
    name: "展开协作",
    exact: true,
  });
  if (await expandCollabBtn.isVisible()) {
    await expandCollabBtn.click();
  }

  async function createPartner(name: string, driver: "agy" | "codex") {
    await page
      .getByRole("button", { name: "添加伙伴", exact: true })
      .first()
      .click();
    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();
    await dialog.getByPlaceholder("例如：Codex、Claude Code").fill(name);
    await dialog.getByPlaceholder("例如：开发、评审、设计").fill("协作者");
    await dialog.getByRole("button", { name: "添加", exact: true }).click();
    await expect(dialog.getByText(`已添加 ${name}`)).toBeVisible();
    await dialog.getByRole("button", { name: "完成", exact: true }).click();
    await expect(dialog).toHaveCount(0);

    // 前往设置配置调用驱动与启用主动调用
    await page.getByRole("tab", { name: "设置", exact: true }).click();
    const driverField = page
      .locator(".field")
      .filter({ hasText: "调用驱动" })
      .locator("select");
    await driverField.selectOption(driver);
    const cwdInput = page
      .locator(".field")
      .filter({ hasText: "默认工作目录" })
      .locator("input");
    await cwdInput.fill("/tmp");
    const allowCheckbox = page
      .locator("label.collab-check-item")
      .filter({ hasText: "允许 Morphz 主动调用" })
      .locator('input[type="checkbox"]');
    if (!(await allowCheckbox.isChecked())) {
      await allowCheckbox.check();
    }
    await page.getByRole("button", { name: "保存", exact: true }).first().click();
    await expect(page.getByRole("button", { name: "保存", exact: true })).toHaveCount(0);
  }

  await createPartner(codexName, "codex");
  await collabNav.click();
  await createPartner(agyName, "agy");

  // 读取真实创建的协作者列表以获取 conversationId 与 id
  const collabListRes = await page.request.get(
    "http://127.0.0.1:65421/api/platform/collaborators?limit=20",
  );
  // 若 test-server 未开 owner cookie，通过 page.evaluate 同源 fetch 获取
  const partners = await page.evaluate(async () => {
    const res = await fetch("/api/platform/collaborators?limit=20");
    return (await res.json()) as Array<{
      id: string;
      name: string;
      conversationId: string;
    }>;
  });
  expect(collabListRes.status() === 200 || partners.length >= 2).toBeTruthy();

  const agy = partners.find((p) => p.name === agyName)!;
  const codex = partners.find((p) => p.name === codexName)!;
  expect(agy).toBeTruthy();
  expect(codex).toBeTruthy();

  const t1 = "2026-12-18T10:01:00.000Z";
  const t2Input = "2026-12-18T10:02:00.000Z";
  const t2Reply = "2026-12-18T10:02:12.000Z";
  const t3 = "2026-12-18T10:03:00.000Z";

  await page.route(
    "**/api/platform/collaborators/invocations*",
    async (route) => {
      await route.fulfill({
        status: 200,
        json: [
          {
            id: "inv_agy_1",
            tenantId: "local",
            ownerPrincipalId: "local",
            collaboratorId: agy.id,
            conversationId: agy.conversationId,
            taskId: null,
            initiatedByInputId: null,
            driver: "agy",
            status: "completed",
            prompt: "请排查登录接口偶发 504 超时的原因",
            cwd: "/Users/shafreeck/Codes/Morphz",
            permissionMode: "readonly",
            externalSessionId: "agy_sess_01",
            resumedSessionId: null,
            outputText:
              "已定位：`auth/login.ts` 在重试分支缺少连接池归还，导致高峰期阻塞。",
            progressText: null,
            errorMessage: null,
            exitCode: 0,
            startedAt: t1,
            finishedAt: t1,
            createdAt: t1,
            updatedAt: t1,
          },
          {
            id: "inv_codex_1",
            tenantId: "local",
            ownerPrincipalId: "local",
            collaboratorId: codex.id,
            conversationId: agy.conversationId,
            taskId: null,
            initiatedByInputId: null,
            driver: "codex",
            status: "completed",
            prompt: "按建议补充连接池超时兜底与单元测试",
            cwd: "/Users/shafreeck/Codes/Morphz",
            permissionMode: "workspace-write",
            externalSessionId: "codex_sess_02",
            resumedSessionId: null,
            outputText: "已添加 `acquireTimeoutMs: 3000` 与并发超时回归测试。",
            progressText: null,
            errorMessage: null,
            exitCode: 0,
            startedAt: t3,
            finishedAt: t3,
            createdAt: t3,
            updatedAt: t3,
          },
        ],
      });
    },
  );

  await page.route(
    "**/api/platform/projects/*/conversations/*/history*",
    async (route) => {
      const url = route.request().url();
      if (!url.includes(agy.conversationId)) {
        await route.continue();
        return;
      }
      const realProjectId =
        /\/projects\/([^/]+)\/conversations\//.exec(url)?.[1] ?? "dialogue-1";
      await route.fulfill({
        status: 200,
        json: {
          inputs: [
            {
              id: "in_morphz_1",
              projectId: realProjectId,
              conversationId: agy.conversationId,
              author: { principalId: "local", actantId: "local-human" },
              targetActantId: "morphz-agent",
              body: "@Morphz 结合刚才的排查结论，优先补超时兜底还是先查日志？",
              createdAt: t2Input,
            },
          ],
          runtime: {
            configured: true,
            connected: true,
            model: "gpt-test",
            error: "",
            deliveries: [],
            messages: [
              {
                id: "reply_morphz_1",
                inputId: "in_morphz_1",
                projectId: realProjectId,
                conversationId: agy.conversationId,
                artifactId: null,
                rootId: null,
                kind: "reply",
                text: "建议优先在登录中间件加上超时兜底，同时保留慢查询告警，避免线上连接继续雪崩。",
                createdAt: t2Reply,
              },
            ],
          },
          nextCursor: null,
        },
      });
    },
  );

  // 切换到 Antigravity 的「对话」页签
  await page.getByRole("tab", { name: "对话", exact: true }).click();

  const log = page.getByRole("log", { name: "对话消息", exact: true });
  await expect(log).toBeVisible();
  await expect(log.locator('[data-invocation-id="inv_agy_1"]')).toBeVisible();
  await expect(log.locator('[data-invocation-id="inv_codex_1"]')).toBeVisible();

  // 1. 验证按时间交错排列顺序：inv_agy_1 (10:01) -> in_morphz_1/reply_morphz_1 (10:02) -> inv_codex_1 (10:03)
  const orderOk = await log.evaluate((el) => {
    const agyCard = el.querySelector('[data-invocation-id="inv_agy_1"]');
    const morphzReply = Array.from(el.querySelectorAll("article")).find((a) =>
      a.textContent?.includes("建议优先在登录中间件加上超时兜底"),
    );
    const codexCard = el.querySelector('[data-invocation-id="inv_codex_1"]');
    if (!agyCard || !morphzReply || !codexCard) return false;
    const pos1 = agyCard.compareDocumentPosition(morphzReply);
    const pos2 = morphzReply.compareDocumentPosition(codexCard);
    return (
      Boolean(pos1 & Node.DOCUMENT_POSITION_FOLLOWING) &&
      Boolean(pos2 & Node.DOCUMENT_POSITION_FOLLOWING)
    );
  });
  expect(orderOk).toBe(true);

  // 2. 验证 Morphz 回复携带发言标识及「转给 Antigravity」转发按钮，且跨伙伴卡片显示真实发言人 Codex
  await expect(log.locator(".observation-speaker")).toContainText("Morphz");
  await expect(
    log.locator('[data-invocation-id="inv_codex_1"]'),
  ).toContainText(`我 → ${codexName}`);

  const forwardBtn = log.getByRole("button", {
    name: `转给 ${agyName}`,
    exact: true,
  });
  await expect(forwardBtn).toBeVisible();
  await forwardBtn.click();

  const composerTextarea = page.getByLabel(`输入发送给 ${agyName} 的消息`);
  await expect(composerTextarea).toHaveValue(/参考 Morphz 的意见/);

  // 3. 验证 @ 提及菜单在亮色模式下正常弹出并支持键盘选择与暗色路由提示
  await page.mouse.move(10, 10);
  await composerTextarea.fill("");
  await composerTextarea.focus();
  await composerTextarea.type("@");

  const mentionListbox = page.getByRole("listbox", {
    name: "选择对话对象",
    exact: true,
  });
  await expect(mentionListbox).toBeVisible();
  await expect(mentionListbox).toContainText("@Morphz");
  await expect(mentionListbox).toContainText(`@${agyName}`);
  await expect(mentionListbox).toContainText(`@${codexName}`);

  if (screenshotDir) {
    await page.screenshot({
      path: join(screenshotDir, "collab-mentions-light.png"),
      fullPage: false,
    });
  }

  // 键盘选择第一个 @Morphz，再追加 @Codex 触发多目标路由提示并截图暗色模式
  await page.keyboard.press("Enter");
  await expect(composerTextarea).toHaveValue("@Morphz ");
  await expect(mentionListbox).toHaveCount(0);

  await composerTextarea.type(`@${codexName} 对比一下连接池阈值`);
  const routeHint = page.locator(".collab-mention-route-hint");
  await expect(routeHint).toContainText(`同时发给 Morphz · ${codexName}`);

  if (screenshotDir) {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.locator(".app").evaluate((el) => {
      el.setAttribute("data-appearance", "dark");
      el.setAttribute("data-ambient-theme", "dark");
    });
    await page.screenshot({
      path: join(screenshotDir, "collab-mentions-dark.png"),
      fullPage: false,
    });
  }
});
