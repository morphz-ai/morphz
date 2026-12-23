import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";

test("切换协作伙伴时保留当前页签（对话 / 事项 / 设置）且状态零串扰", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 6);
  const codexName = `Codex-${suffix}`;
  const antigravityName = `Antigravity-${suffix}`;
  const codexTaskTitle = `Codex专属任务-${suffix}`;

  await page.goto("/");

  const nav = page.getByRole("navigation", { name: "主导航", exact: true });
  // 默认左栏只固定了对话/事项/资料/项目，先把「协作」固定到左侧栏并展开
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

  const collabNav = nav.getByRole("button", { name: "协作", exact: true });
  await expect(collabNav).toBeVisible();
  await collabNav.click();

  // 确保侧栏「协作」处于展开状态（能看到「+ 添加伙伴」与伙伴列表）
  const expandCollabBtn = nav.getByRole("button", { name: "展开协作", exact: true });
  if (await expandCollabBtn.isVisible()) {
    await expandCollabBtn.click();
  }

  async function createPartnerViaUi(name: string, role: string): Promise<string> {
    await page.getByRole("button", { name: "添加伙伴", exact: true }).first().click();
    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();
    await dialog.getByPlaceholder("例如：Codex、Claude Code").fill(name);
    await dialog.getByPlaceholder("例如：开发、评审、设计").fill(role);
    await dialog.getByRole("button", { name: "添加", exact: true }).click();

    await expect(dialog.getByText(`已添加 ${name}`)).toBeVisible();
    await dialog.getByRole("button", { name: "高级选项" }).click();
    const token = (
      await dialog
        .locator(".collab-secret-box")
        .filter({ hasText: "访问令牌" })
        .locator("pre.collab-secret-code")
        .textContent()
    )?.trim() ?? "";
    expect(token.length).toBeGreaterThan(10);
    await dialog.getByRole("button", { name: "完成", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    return token;
  }

  const codexToken = await createPartnerViaUi(codexName, "代码协作者");

  // 返回总览后再添加 Antigravity
  await collabNav.click();
  await createPartnerViaUi(antigravityName, "执行协作者");

  // 查询 Codex 的 whoami 和专属对话，并在该会话 history 中注入一条消息，让两者的「对话」页签内容明显不同
  const whoRes = await page.request.get("http://127.0.0.1:65421/api/platform/whoami", {
    headers: { Authorization: `Bearer ${codexToken}` },
  });
  expect(whoRes.status()).toBe(200);
  const codexWho = (await whoRes.json()) as {
    principalId: string;
    actantId: string;
    conversationId?: string;
  };

  const convRes = await page.request.get(
    "http://127.0.0.1:65421/api/platform/conversations/navigation?limit=50",
    {
      headers: {
        Authorization: `Bearer ${codexToken}`,
      },
    },
  );
  expect(convRes.status()).toBe(200);
  const convs = (await convRes.json()) as Array<{
    id: string;
    projectId: string;
  }>;
  expect(convs.length).toBeGreaterThan(0);
  const codexConv =
    convs.find((c) => c.id === codexWho.conversationId) ?? convs[0]!;

  await page.route(
    "**/api/platform/projects/*/conversations/*/history*",
    async (route) => {
      const isCodex = route.request().url().includes(codexConv.id);
      await route.fulfill({
        status: 200,
        json: {
          inputs: isCodex
            ? [
                {
                  id: `msg_${randomUUID().slice(0, 8)}`,
                  projectId: codexConv.projectId,
                  conversationId: codexConv.id,
                  author: {
                    principalId: codexWho.principalId,
                    actantId: codexWho.actantId,
                  },
                  targetActantId: "morphz-agent",
                  body: `来自 ${codexName} 的测试消息`,
                  createdAt: new Date().toISOString(),
                },
              ]
            : [],
          runtime: {
            configured: true,
            connected: true,
            model: "",
            error: "",
            deliveries: [],
            messages: [],
          },
          nextCursor: null,
        },
      });
    },
  );

  // 确保侧栏展开展示伙伴列表
  const partnerRegion = nav.getByRole("region", { name: "伙伴对话", exact: true });
  const codexBtn = partnerRegion.getByRole("button", {
    name: `${codexName} 代码协作者`,
    exact: true,
  });
  const antigravityBtn = partnerRegion.getByRole("button", {
    name: `${antigravityName} 执行协作者`,
    exact: true,
  });
  await expect(codexBtn).toBeVisible();
  await expect(antigravityBtn).toBeVisible();

  const tablist = page.getByRole("tablist", { name: "伙伴视图" });
  const chatTab = tablist.getByRole("tab", { name: "对话", exact: true });
  const tasksTab = tablist.getByRole("tab", { name: "事项", exact: true });
  const settingsTab = tablist.getByRole("tab", { name: "设置", exact: true });
  const topbar = page.getByRole("banner");

  // 先切回总览再首次点击 Codex，验证默认进入「对话」页签
  await page.getByRole("banner").getByRole("button", { name: "协作", exact: true }).click();
  await codexBtn.click();
  await expect(topbar).toContainText(codexName);
  await expect(chatTab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText(`来自 ${codexName} 的测试消息`)).toBeVisible();

  // 2. 在 Codex 选「事项」，给 Codex 指派一个专属事项
  await tasksTab.click();
  await expect(tasksTab).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "新建指派" }).click();
  await page
    .getByPlaceholder(`给 ${codexName} 指派一项事项…`)
    .fill(codexTaskTitle);
  await page.getByRole("button", { name: "指派", exact: true }).click();
  await expect(page.getByText(codexTaskTitle)).toBeVisible();

  // 切到 Antigravity：直接停留在「事项」且展示 Antigravity 空状态（不能看到 Codex 事项）
  await antigravityBtn.click();
  await expect(topbar).toContainText(antigravityName);
  await expect(antigravityBtn).toHaveAttribute("aria-current", "page");
  await expect(tasksTab).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByText(`还没有指派给 ${antigravityName} 的事项。`),
  ).toBeVisible();
  await expect(page.getByText(codexTaskTitle)).toHaveCount(0);

  // 3. 在 Antigravity 选「设置」，切换预设并修改高级设置名称草稿（不保存） -> 切回 Codex，保留「设置」页签且草稿不串扰
  await settingsTab.click();
  await expect(settingsTab).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: /只读顾问/ }).click();
  await expect(page.getByRole("button", { name: /只读顾问/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByRole("button", { name: /高级设置/ }).click();
  const nameInput = page.locator("section[aria-label='高级设置'] input").first();
  await expect(nameInput).toHaveValue(antigravityName);
  await nameInput.fill(`未保存草稿-${suffix}`);
  await expect(nameInput).toHaveValue(`未保存草稿-${suffix}`);

  await codexBtn.click();
  await expect(topbar).toContainText(codexName);
  await expect(codexBtn).toHaveAttribute("aria-current", "page");
  await expect(settingsTab).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByRole("button", { name: /自由协作/ }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByRole("button", { name: /只读顾问/ }),
  ).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("button", { name: "保存", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: /高级设置/ }).click();
  await expect(
    page.locator("section[aria-label='高级设置'] input").first(),
  ).toHaveValue(codexName);

  // 4. 在 Codex 选「对话」 -> 切到 Antigravity，保留「对话」页签且展示 Antigravity 自己会话（无 Codex 消息）
  await chatTab.click();
  await expect(chatTab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText(`来自 ${codexName} 的测试消息`)).toBeVisible();

  await antigravityBtn.click();
  await expect(topbar).toContainText(antigravityName);
  await expect(chatTab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText(`来自 ${codexName} 的测试消息`)).toHaveCount(0);

  // 5. 快速来回切换，核验选中态与内容始终一致
  await tasksTab.click();
  for (let i = 0; i < 4; i += 1) {
    await codexBtn.click();
    await antigravityBtn.click();
  }
  await expect(topbar).toContainText(antigravityName);
  await expect(antigravityBtn).toHaveAttribute("aria-current", "page");
  await expect(tasksTab).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByText(`还没有指派给 ${antigravityName} 的事项。`),
  ).toBeVisible();
  await expect(page.getByText(codexTaskTitle)).toHaveCount(0);

  await codexBtn.click();
  await expect(topbar).toContainText(codexName);
  await expect(codexBtn).toHaveAttribute("aria-current", "page");
  await expect(tasksTab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText(codexTaskTitle)).toBeVisible();
});
