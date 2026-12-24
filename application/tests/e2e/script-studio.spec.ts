import {
  test,
  expect,
  _electron,
  type Page,
  type Locator,
} from "@playwright/test";
import type { BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import {
  enableExperimentalApps,
  openInput,
  openWorkspaceDesk,
} from "../interaction-helpers.js";
import { selectScriptOption } from "../script-studio-ui-helpers.js";
import {
  assertCompactDialogHeader,
  assertDialogControlMetrics,
  assertVerticalFieldDialog,
} from "../dialog-control-helpers.js";
import { agentDomainFixture } from "../agent-domain-fixture.js";
import {
  currentScriptDraft,
  emptyScriptBrief,
  type ScriptProduction,
  type ScriptCommand,
} from "../../packages/core/src/script-studio.js";
import { PlatformClient } from "../../apps/web/src/platform-client.js";
import { HttpApplicationClient } from "../../packages/core/src/http-application-client.js";
import { readSavedInputs } from "../../apps/web/src/local-saved-inputs.js";
import { observeScriptSnapshotReads } from "../script-browser-read-proof.js";

const platform = (page: Page) =>
  PlatformClient.connect(new HttpApplicationClient(new URL(page.url()).origin));

const browserSnapshotReads = new WeakMap<
  Page,
  ReturnType<typeof observeScriptSnapshotReads>
>();
test.beforeEach(async ({ page }) => {
  browserSnapshotReads.set(page, observeScriptSnapshotReads(page));
});
test.afterEach(async ({ page }) => {
  expect(
    browserSnapshotReads.get(page),
    "原剧本UI始终通过分页/精确版本端口，不读取整稿",
  ).toEqual({ requests: [], responses: [] });
});

/** Inspect the actual domain records. This is a test-only read model, not a
 * persisted Workspace or an API fallback. No Runtime is configured here, so
 * questions saved by the UI remain local unsent inputs, never fake messages. */
async function state(page: Page) {
  const client = await platform(page);
  const [projects, conversations, applicationInstances] = await Promise.all([
    client.allProjects(),
    client.allNavigationConversations(),
    client.appViews(),
  ]);
  let result = await client.content({ limit: 100 });
  const entries = [...result.items];
  while (result.nextCursor) {
    result = await client.content({ limit: 100, before: result.nextCursor });
    entries.push(...result.items);
  }
  const scriptProductions = await Promise.all(
    entries
      .filter((entry) => entry.appId === "morphz.script-studio")
      .map((entry) => client.readScriptSnapshot(entry.id)),
  );
  const values = await page.evaluate(() =>
    Object.fromEntries(
      Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)!]),
    ),
  );
  const keys = Object.keys(values);
  const storage = {
    length: keys.length,
    key: (index: number) => keys[index] ?? null,
    getItem: (key: string) => values[key] ?? null,
  } as Storage;
  const scope = `${client.boot.centerId}:${client.boot.principalId}:${client.boot.actantId}`;
  const inputs = readSavedInputs(storage, scope).map((input) => ({
    ...input.operation,
    id: input.commandId,
  }));
  return {
    projects,
    conversations,
    applicationInstances,
    scriptProductions,
    inputs,
    artifacts: entries.filter((entry) => entry.appId === "morphz.objects"),
  };
}

async function production(page: Page, id: string) {
  const client = await platform(page);
  const entry = await client.resolveContent({
    appId: "morphz.script-studio",
    appObjectId: id,
  });
  return client.readScriptSnapshot(entry.id);
}

/** Use the same typed operations as the UI, not the retired generic command. */
async function command(page: Page, input: ScriptCommand): Promise<string> {
  const client = await platform(page);
  const commandId = randomUUID();
  if (input.action === "create-production") {
    const productionId = randomUUID();
    await client.createScript({
      commandId,
      productionId,
      projectId: input.projectId,
      title: input.title,
    });
    return productionId;
  }
  const entry = await client.resolveContent({
    appId: "morphz.script-studio",
    appObjectId: input.productionId,
  });
  if (input.action === "revise-item") {
    const sources = await Promise.all(
      input.draft.sources.map(async (source) => {
        const sourceEntry = (await client.contentByIds([source.artifactId]))[0];
        expect(sourceEntry, "资料引用必须定位真实授权原件").toBeDefined();
        return {
          appId: sourceEntry!.appId,
          instanceId: sourceEntry!.instanceId,
          objectId: sourceEntry!.appObjectId,
          versionRef: String(source.revision),
          quote: source.quote,
        };
      }),
    );
    await client.reviseScriptItem({
      commandId,
      contentId: entry.id,
      itemId: input.itemId,
      expectedRevision: input.expectedRevision,
      draft: { ...input.draft, sources },
    });
  } else if (input.action === "submit-review") {
    await client.transitionScriptWorkflow({
      commandId,
      contentId: entry.id,
      itemId: input.itemId,
      expectedRevision: input.expectedRevision,
      expectedWorkflowRevision: input.expectedWorkflowRevision,
      action: input.action,
    });
  } else if (input.action === "add-review") {
    await client.changeScriptReview({
      commandId,
      contentId: entry.id,
      action: input.action,
      itemId: input.itemId,
      itemRevision: input.itemRevision,
      quote: input.quote,
      body: input.body,
      severity: input.severity,
    });
  } else {
    throw new Error(`Use a typed domain operation for ${input.action}`);
  }
  return input.productionId;
}
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const studio = (page: Page) =>
  page.getByRole("region", { name: "剧本工作区", exact: true });
const editor = (page: Page) =>
  studio(page).getByRole("textbox", { name: "剧本正文", exact: true });
const manuscriptTitle = (page: Page) =>
  studio(page).getByRole("textbox", { name: "文稿标题", exact: true });
const openScript = (page: Page, title: string) =>
  button(page, `打开剧本：${title}`);

async function clickStudioAction(page: Page, name: string) {
  await selectScriptOption(page, name);
}

async function removeInputIntent(page: Page) {
  await button(page, "输入关联").click();
  const associations = page.getByRole("group", {
    name: "本次输入关联",
    exact: true,
  });
  await expect(associations).toBeVisible();
  await associations
    .getByRole("button", { name: "移除输入意图", exact: true })
    .click();
}

async function assertLibraryControls(page: Page) {
  const create = button(page, "构思新剧");
  await expect(create).toBeEnabled();
  const contrast = () =>
    create.evaluate((element) => {
      const css = getComputedStyle(element);
      const luminance = (color: string) => {
        const rgb = color
          .match(/[\d.]+/g)!
          .slice(0, 3)
          .map(Number)
          .map((value) => {
            const channel = value / 255;
            return channel <= 0.04045
              ? channel / 12.92
              : ((channel + 0.055) / 1.055) ** 2.4;
          });
        return rgb[0]! * 0.2126 + rgb[1]! * 0.7152 + rgb[2]! * 0.0722;
      };
      const light = luminance(css.color);
      const dark = luminance(css.backgroundColor);
      return (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05);
    });
  await expect.poll(contrast).toBeGreaterThanOrEqual(4.5);
  await create.hover();
  await expect.poll(contrast).toBeGreaterThanOrEqual(4.5);
  const search = page.locator(".script-library-search");
  const geometry = await search.evaluate((element) => {
    const icon = element.querySelector("svg")!.getBoundingClientRect();
    const input = element.querySelector("input")!.getBoundingClientRect();
    return {
      height: element.getBoundingClientRect().height,
      inputHeight: input.height,
      iconCenter: icon.y + icon.height / 2,
      inputCenter: input.y + input.height / 2,
      iconRight: icon.right,
      inputTextLeft:
        input.left +
        parseFloat(
          getComputedStyle(element.querySelector("input")!).paddingLeft,
        ),
    };
  });
  expect(geometry.height).toBe(geometry.inputHeight);
  expect(geometry.height).toBeLessThanOrEqual(40);
  expect(
    Math.abs(geometry.iconCenter - geometry.inputCenter),
  ).toBeLessThanOrEqual(1);
  expect(geometry.iconRight).toBeLessThan(geometry.inputTextLeft);
}

test("剧本入口：列表搜索、键盘打开与返回、草稿恢复及空间隔离", async ({
  page,
}, testInfo) => {
  const p = await setup(page);
  await createItem(page, "入口回归第一集");
  const unsaved = "TEST 未保存正文，切到剧本列表后必须保留";
  await editor(page).fill(unsaved);
  await button(page, "全部剧本").click();
  await expect(page.getByRole("combobox", { name: "当前剧本" })).toHaveCount(0);
  await expect(openScript(page, p.title)).toBeFocused();
  await expect(
    openScript(page, p.title).locator(".lucide-arrow-up-right"),
  ).toHaveCount(0);
  await expect(
    openScript(page, p.title).locator(".script-card-heading svg"),
  ).toHaveCount(1);
  const inputCount = (await state(page)).inputs.length;
  const otherProject = await (
    await platform(page)
  ).createProject(
    "TEST 其他项目 " + randomUUID().slice(0, 6),
    randomUUID(),
    randomUUID(),
  );
  const hiddenTitle = "TEST 不属于当前项目 " + randomUUID().slice(0, 6);
  await command(page, {
    action: "create-production",
    projectId: otherProject,
    title: hiddenTitle,
  });
  await page.reload();
  await expect(page.getByLabel("查找剧本", { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await expect(openScript(page, hiddenTitle)).toBeVisible();
  const search = page.getByLabel("查找剧本", { exact: true });
  await search.fill("找不到的剧本 " + randomUUID());
  await expect(page.locator(".script-library")).toContainText(
    "没有找到符合条件的剧本",
  );
  await button(page, "清除搜索").click();
  await search.fill(p.title);
  await expect(page.locator(".script-library-card")).toHaveCount(1);
  for (const width of [1440, 760, 320]) {
    await page.setViewportSize({ width, height: 700 });
    await expect(openScript(page, p.title)).toBeInViewport();
    await expect(button(page, "构思新剧")).toBeInViewport();
    await expect(button(page, "手动新建剧本")).toBeInViewport();
    await expect(button(page, "保存为项目")).toHaveCount(0);
    const geometry = await page
      .locator(".script-library")
      .evaluate((element) => ({
        width: element.clientWidth,
        scrollWidth: element.scrollWidth,
      }));
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width + 1);
    await assertLibraryControls(page);
  }
  await page.screenshot({
    path: testInfo.outputPath("script-library-narrow.png"),
  });
  await page.setViewportSize({ width: 1440, height: 960 });
  await openScript(page, p.title).focus();
  await page.keyboard.press("Enter");
  await expect(editor(page)).toHaveValue(unsaved);
  await expect(button(page, "保存文稿")).toBeEnabled();
  await expect(manuscriptTitle(page)).toBeFocused();
  await button(page, "全部剧本").click();
  await expect(search).toHaveValue(p.title);
  await clickStudioAction(page, "构思新剧");
  await expect(page.getByLabel("AI 输入内容", { exact: true })).toBeFocused();
  expect((await state(page)).inputs.length).toBe(inputCount);
});

test("目录迟到加载不抢走用户已移到查找框的焦点", async ({ page }) => {
  const p = await setup(page);
  await createItem(page, "迟到目录回归第一集");
  let release!: () => void;
  let requested!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen = new Promise<void>((resolve) => {
    requested = resolve;
  });
  let held = false;
  await page.route("**/api/platform/content?**", async (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (!held && query.get("appIds")?.includes("morphz.script-studio")) {
      held = true;
      requested();
      await delayed;
    }
    await route.continue();
  });
  try {
    await button(page, "全部剧本").click();
    await seen;
    const search = page.getByLabel("查找剧本", { exact: true });
    await expect(search).toBeFocused();
    await search.click();
    release();
    await expect(openScript(page, p.title)).toBeVisible();
    await expect(search).toBeFocused();
  } finally {
    release();
    await page.unroute("**/api/platform/content?**");
  }
});

test("剧本归属：只整理选中内容，多部剧本可加入一个项目，目录和应用共用原对象", async ({
  page,
}) => {
  const p = await setup(page);
  await createItem(page, "归属回归第一集");
  await saveText(page, "TEST 正式正文保持原版本");
  await editor(page).fill("TEST 整理归属不能丢失未保存正文");
  const secondTitle = "TEST 同项目第二部 " + randomUUID().slice(0, 6);
  const second = await command(page, {
    action: "create-production",
    projectId: p.projectId,
    title: secondTitle,
  });
  const document = (await (
    await platform(page)
  ).createDocument({
    commandId: randomUUID(),
    objectId: randomUUID(),
    projectId: p.projectId,
    title: "TEST 不应被一起移动的文档",
    markdown: "保持原文",
  })) as { contentId: string };
  const doc = document.contentId;
  const before = await state(page);
  await selectScriptOption(page, "设置项目");
  const dialog = page.getByRole("dialog", { name: "设置项目", exact: true });
  await expect(dialog).toContainText(p.title);
  await dialog.getByLabel("目标项目").selectOption("new");
  await dialog.getByLabel("新项目名称").fill("TEST 取消不应创建");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect((await state(page)).projects).toEqual(before.projects);
  await selectScriptOption(page, "设置项目");
  await dialog.getByLabel("目标项目").selectOption("new");
  const projectTitle = "TEST 多剧本项目 " + randomUUID().slice(0, 6);
  await dialog.getByLabel("新项目名称").fill(projectTitle);
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(studio(page).getByLabel("当前剧本", { exact: true })).toHaveAttribute(
    "title",
    new RegExp(projectTitle),
  );
  const after = await state(page);
  const projectId = after.projects.find(
    (value) => value.title === projectTitle,
  )!.id;
  expect(
    after.scriptProductions.find((value) => value.id === p.id)!.items,
  ).toEqual(before.scriptProductions.find((value) => value.id === p.id)!.items);
  expect(
    after.scriptProductions.find((value) => value.id === second)!.projectId,
  ).toBe(p.projectId);
  expect(after.artifacts.find((value) => value.id === doc)!.projectId).toBe(
    p.projectId,
  );
  expect(after.inputs).toEqual(before.inputs);
  expect(after.projects.find((value) => value.id === p.projectId)!.kind).toBe(
    "desk",
  );
  await page.reload();
  await expect(studio(page).getByLabel("当前剧本", { exact: true })).toHaveAttribute(
    "title",
    new RegExp(projectTitle),
    { timeout: 15_000 },
  );
  await page
    .getByRole("navigation", { name: "剧本目录" })
    .getByRole("button", { name: /归属回归第一集/ })
    .click();
  await expect(editor(page)).toHaveValue("TEST 整理归属不能丢失未保存正文");
  await button(page, "全部剧本").click();
  await expect(openScript(page, p.title)).toBeVisible();
  await expect(openScript(page, secondTitle)).toBeVisible();
  await openScript(page, secondTitle).click();
  await selectScriptOption(page, "设置项目");
  await dialog.getByLabel("目标项目").selectOption(projectId);
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(studio(page).getByLabel("当前剧本", { exact: true })).toHaveAttribute(
    "title",
    new RegExp(projectTitle),
  );
  const nav = page.getByRole("navigation", { name: "主导航" });
  await nav.getByRole("button", { name: "资料", exact: true }).click();
  await page.getByLabel("内容范围", { exact: true }).selectOption("all");
  await page
    .getByRole("group", { name: "内容类型" })
    .getByRole("button", { name: "剧本", exact: true })
    .click();
  await expect(button(page, "打开内容：" + p.title)).toBeVisible();
  await expect(button(page, "打开内容：" + secondTitle)).toBeVisible();
  await page.getByLabel("内容范围", { exact: true }).selectOption(projectId);
  await expect(page.locator(".artifact-card")).toHaveCount(2);
  await button(page, "打开内容：" + p.title).click();
  await expect(studio(page).getByLabel("当前剧本", { exact: true })).toContainText(
    p.title,
  );
  const final = await state(page);
  expect(
    final.scriptProductions
      .filter((value) => value.projectId === projectId)
      .map((value) => value.id)
      .sort(),
  ).toEqual([p.id, second].sort());
  expect(final.scriptProductions.length).toBe(before.scriptProductions.length);
  expect(final.inputs).toEqual(before.inputs);
  expect(final.conversations.filter((c) => c.projectId !== projectId)).toEqual(
    before.conversations,
  );
  expect(
    final.conversations
      .filter((c) => c.projectId === projectId)
      .every((c) => c.id === projectId),
  ).toBe(true);
});
async function setup(page: Page) {
  await page.goto("/");
  const client = await platform(page);
  // This suite must never submit a real model request.
  expect(client.boot.capabilities.runtime).toBe(false);
  await enableExperimentalApps(page);
  await openWorkspaceDesk(page);
  const exit = button(page, "返回工作空间");
  if (await exit.isVisible()) await exit.click();
  await page
    .getByRole("region", { name: "应用", exact: true })
    .getByRole("button", { name: "剧本工作室 1.0.0" })
    .click();
  await expect(page.getByRole("region", { name: "剧本工作区" })).toBeVisible();
  const title = "TEST 剧本 " + randomUUID().slice(0, 8);
  await clickStudioAction(page, "手动新建剧本");
  const dialog = page.getByRole("dialog", {
    name: "手动新建剧本",
    exact: true,
  });
  await dialog.getByLabel("剧本名称", { exact: true }).fill(title);
  await dialog.getByRole("button", { name: "创建", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(studio(page).getByLabel("当前剧本", { exact: true })).toContainText(
    title,
  );
  const p = (await state(page)).scriptProductions.find(
    (p) => p.title === title,
  )!;
  expect(p.items).toEqual([]);
  return p;
}
async function createItem(
  page: Page,
  title: string,
  kind = "episode",
  parent?: string,
) {
  const labels: Record<string, string> = {
    outline: "新建全剧大纲",
    episode: "新建一集",
    scene: "添加分场",
    character: "添加角色",
    setting: "添加设定",
    source: "添加参考资料",
  };
  await button(page, "添加剧本内容").click();
  await page
    .getByRole("group", { name: "添加剧本内容菜单", exact: true })
    .getByRole("button", { name: labels[kind], exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: labels[kind], exact: true });
  await expect(dialog.getByLabel("条目类型", { exact: true })).toHaveValue(
    kind,
  );
  await dialog.getByLabel("条目标题", { exact: true }).fill(title);
  if (parent)
    await dialog.getByLabel("所属分集", { exact: true }).selectOption(parent);
  await dialog.getByRole("button", { name: "创建条目", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(manuscriptTitle(page)).toHaveValue(title);
  await expect(manuscriptTitle(page)).toBeFocused();
}
async function saveText(page: Page, text: string) {
  await editor(page).fill(text);
  await button(page, "保存文稿").click();
  await expect(button(page, "保存文稿")).toBeDisabled();
  await expect(editor(page)).toHaveValue(text);
  try {
    await expect(page.locator(".script-edit-status")).toContainText("已保存 v");
  } catch (error) {
    console.log(
      "script-save-failure",
      await page.locator(".script-studio").evaluate((studio) => ({
        status: studio.querySelector(".script-edit-status")?.textContent,
        errors: Array.from(
          studio.querySelectorAll(".script-error, .error"),
        ).map((element) => element.textContent),
        saveDisabled: studio.querySelector<HTMLButtonElement>(
          'button[aria-label="保存文稿"]',
        )?.disabled,
      })),
    );
    await page.screenshot({ path: test.info().outputPath("save-failure.png") });
    throw error;
  }
  await expect(page.locator(".workspace-notice")).toHaveCount(0);
  try {
    await expect(
      page.locator(".script-studio [data-script-focus-anchor]").first(),
    ).toBeFocused();
  } catch (error) {
    console.log(
      "script-save-focus-failure",
      await page.evaluate(() => ({
        active: document.activeElement?.outerHTML.slice(0, 1200),
        anchors: Array.from(
          document.querySelectorAll(
            ".script-studio [data-script-focus-anchor]",
          ),
        ).map((element) => element.outerHTML.slice(0, 500)),
        dialogs: Array.from(document.querySelectorAll("dialog[open]")).map(
          (element) => element.getAttribute("aria-label"),
        ),
      })),
    );
    throw error;
  }
}
async function approveAndLock(page: Page) {
  await selectScriptOption(page, /^审阅/);
  await button(page, "提交审阅").click();
  await expect(button(page, "批准此版本")).toBeEnabled();
  await expect(
    page.locator(".script-studio [data-script-focus-anchor]").first(),
  ).toBeFocused();
  await button(page, "批准此版本").click();
  const dialog = page.getByRole("dialog", { name: "批准此版本", exact: true });
  await dialog
    .getByLabel("决定说明", { exact: true })
    .fill("TEST 人工审阅路径。");
  await dialog.getByRole("button", { name: "确认", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(button(page, "锁稿")).toBeEnabled();
  await expect(
    page.locator(".script-studio [data-script-focus-anchor]").first(),
  ).toBeFocused();
  await button(page, "锁稿").click();
  await page.getByRole("tab", { name: "正文", exact: true }).click();
  await expect(editor(page)).toHaveAttribute("readonly", "");
}
/** Explicitly synthetic Runtime evidence and model output. UI inputs here are
 * saved, not sent. Pin that exact input through the real Script Studio admission
 * operation, then submit through AgentTools and RuntimePlatformAuthority.
 * No legacy workspace, fake production delivery ledger or model is used. */
async function syntheticCandidate(
  page: Page,
  p: ScriptProduction,
  inputId: string,
  text: string,
) {
  const boot = (await platform(page)).boot;
  const { directory } = JSON.parse(
    readFileSync("node_modules/.cache/morphz-e2e-center.json", "utf8"),
  );
  if (!isAbsolute(directory) || !basename(directory).startsWith("morphz-e2e-"))
    throw new Error("Isolated center required");
  const input = (await state(page)).inputs.find((i) => i.id === inputId)!;
  expect(input.scriptGeneration).toBeDefined();
  const host = await agentDomainFixture({
    existingCenter: { directory, projectId: p.projectId },
  });
  try {
    expect(host.transport.identity()).toBe(boot.centerId);
    const target = p.items.find(
      (i) => i.id === input.scriptGeneration!.targetId,
    )!;
    // Exercise frozen legacy multi-candidate compatibility separately from the
    // new Client one-result default. No actual Runtime or provider is configured.
    const legacyGeneration = { ...input.scriptGeneration!, maxCandidates: 2 };
    await host.withHuman((actor) =>
      host.domains.content.studio!.prepareGeneration({
        credential: actor.credential,
        commandId: inputId,
        productionId: p.id,
        inputId,
        generation: legacyGeneration,
        submissionMode: "candidate",
      }),
    );
    const invocation = host.input(
      p.projectId,
      input.body,
      input.selection,
      undefined,
      {
        inputId,
        scriptGeneration: legacyGeneration,
      },
    );
    const result = await host.call<{
      ok: boolean;
      inputId: string;
      candidateId: string;
    }>(
      {
        action: "script",
        script: {
          action: "submit-workflow",
          payload: { ...currentScriptDraft(target), text, sources: [] },
          explanation: "TEST 模拟候选；非真实模型生成。",
          checks: [0, 1].map(() => ({
            performed: false,
            revise: false,
            blocked: false,
            notes: "未执行",
          })),
        },
      },
      invocation,
    );
    expect(result.ok).toBe(true);
    expect(result.inputId).toBe(inputId);
    expect(
      (await production(page, p.id)).candidates.some(
        (candidate) => candidate.id === result.candidateId,
      ),
    ).toBe(true);
    host.assertNoLegacyData();
  } finally {
    await host.close();
  }
}

test("资料来源与使用说明独立持久化，不成为Agent创作许可或新增输入", async ({
  page,
}) => {
  const p = await setup(page);
  expect(p.brief).toEqual(emptyScriptBrief);
  const before = await state(page);
  const statement = "TEST 合成原创资料，仅用于隔离自动化验证，不是合作方授权。";
  await selectScriptOption(page, "剧本设置");
  const dialog = page.getByRole("dialog", { name: "剧本设置", exact: true });
  await dialog
    .getByRole("textbox", { name: "资料来源与使用说明", exact: true })
    .fill(statement);
  await expect(
    dialog.getByLabel("我确认本剧本所选资料允许交给当前模型服务处理", {
      exact: true,
    }),
  ).toHaveCount(0);
  await dialog.getByRole("button", { name: "保存规范", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  const saved = await production(page, p.id);
  expect(saved.revision).toBe(p.revision + 1);
  expect(saved.brief).toEqual({
    ...emptyScriptBrief,
    rightsStatement: statement,
  });
  expect(saved.metadataHistory.at(-1)).toMatchObject({
    revision: saved.revision,
    brief: { rightsStatement: statement, modelProcessingAllowed: false },
    author: saved.createdBy,
  });
  const after = await state(page);
  expect(after.inputs).toEqual(before.inputs);
  expect(after.conversations).toEqual(before.conversations);
  await page.reload();
  await selectScriptOption(page, "剧本设置");
  // A restored textarea has initial textContent inside its wrapping label;
  // match its accessible textbox name, not that label's aggregate text.
  await expect(
    dialog.getByRole("textbox", {
      name: "资料来源与使用说明",
      exact: true,
    }),
  ).toHaveValue(statement);
  expect((await production(page, p.id)).brief).toEqual(saved.brief);
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
});

test("准备失败保留要求和限制，取消后重开可继续，空的新剧意图不阻止准备", async ({
  page,
}) => {
  const p = await setup(page);
  // Legacy false is retained metadata, not an Agent creation/read permission.
  // The actual preparation below must work with the untouched creation default.
  expect(p.brief).toEqual(emptyScriptBrief);
  await createItem(page, "请求准备回归");
  await saveText(page, "TEST 原创正文");
  const before = (await state(page)).inputs;
  await clickStudioAction(page, "构思新剧");
  const input = page.getByLabel("AI 输入内容", { exact: true });
  await input.fill("TEST 已有草稿，不可合并或覆盖");
  await button(page, "指导修改").click();
  const dialog = page.getByRole("dialog", {
    name: "准备指导修改请求",
    exact: true,
  });
  await expect(dialog).toContainText("最多执行一轮语义自审");
  await expect(dialog).toContainText("暂不支持单次费用硬限额");
  await dialog
    .getByLabel("本次要求", { exact: true })
    .fill("保留要求：只写雨中的动作");
  await dialog.getByLabel("可提交字符上限", { exact: true }).fill("1000");
  await dialog
    .getByRole("button", { name: "准备到输入框", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toContainText("已有未发送");
  await expect(page.getByRole("alert")).toHaveCount(1);
  await expect(dialog.getByLabel("本次要求", { exact: true })).toHaveValue(
    "保留要求：只写雨中的动作",
  );
  await expect(
    dialog.getByLabel("可提交字符上限", { exact: true }),
  ).toHaveValue("1000");
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await openInput(page);
  await expect(input).toHaveValue("TEST 已有草稿，不可合并或覆盖");
  await input.fill("");
  await button(page, "指导修改").click();
  await expect(dialog.getByLabel("本次要求", { exact: true })).toHaveValue(
    "保留要求：只写雨中的动作",
  );
  await dialog
    .getByRole("button", { name: "准备到输入框", exact: true })
    .click();
  await expect(dialog).toBeHidden();
  await expect(input).toBeFocused();
  expect(await input.inputValue()).toContain("保留要求：只写雨中的动作");
  await expect(page.getByTestId("script-input-reference")).toContainText(
    "请求准备回归",
  );
  await expect(button(page, "移除输入意图")).toHaveCount(0);
  expect((await state(page)).inputs).toEqual(before);
  await button(page, "保存输入").click();
  await expect
    .poll(async () => (await state(page)).inputs.length)
    .toBe(before.length + 1);
  const submitted = (await state(page)).inputs.at(-1)!;
  expect(submitted.scriptGeneration).toMatchObject({
    productionId: p.id,
    maxOutputCharacters: 1000,
  });
});

test("错误只在发起位置显示，标签方向键及成功操作焦点完整", async ({ page }) => {
  await setup(page);
  await createItem(page, "错误与键盘回归");
  await selectScriptOption(page, /^审阅/);
  await button(page, "提交审阅").click();
  await expect(page.getByRole("alert")).toHaveCount(1);
  await expect(page.getByRole("alert")).toContainText("已保存正文");
  await page.getByRole("tab", { name: "正文", exact: true }).click();
  await saveText(page, "TEST 待审正文");
  const edit = page.getByRole("tab", { name: "正文", exact: true });
  await edit.focus();
  await page.keyboard.press("End");
  await expect(page.getByRole("tab", { name: /^版本/ })).toBeFocused();
  await expect(page.getByRole("tabpanel", { name: /^版本/ })).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(edit).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("tab", { name: /^版本/ })).toBeFocused();
  await page.keyboard.press("Home");
  await expect(edit).toBeFocused();
  await expect(page.locator('.script-tabs [tabindex="0"]')).toHaveCount(1);
  await selectScriptOption(page, /^审阅/);
  await page
    .getByLabel("审阅意见", { exact: true })
    .fill("TEST 阻断：需要核对动机");
  await page.getByLabel("意见级别", { exact: true }).selectOption("blocking");
  await button(page, "添加意见").click();
  await expect(
    page.locator(".script-studio [data-script-focus-anchor]").first(),
  ).toBeFocused();
  await expect(page.locator(".script-review > small")).toContainText("我");
  await expect(page.locator(".script-review > small")).not.toContainText(
    "local-human",
  );
  await selectScriptOption(page, /^审阅/);
  await button(page, "提交审阅").click();
  await button(page, "批准此版本").click();
  const dialog = page.getByRole("dialog", { name: "批准此版本", exact: true });
  await dialog.getByRole("button", { name: "确认", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("阻断");
  await expect(page.getByRole("alert")).toHaveCount(1);
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "确认", exact: true }),
  ).toBeFocused();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(button(page, "批准此版本")).toBeFocused();
});

test("检查可定位准确依赖，长内容保存栏与设置操作持续可达", async ({ page }) => {
  const p = await setup(page);
  await createItem(page, "上游集");
  await saveText(page, "TEST 第一稿");
  const parent = (await production(page, p.id)).items[0]!;
  await createItem(page, "下游场", "scene", parent.id);
  await saveText(page, "TEST 场景正文");
  await command(page, {
    action: "revise-item",
    productionId: p.id,
    itemId: parent.id,
    expectedRevision: parent.revision,
    draft: { ...currentScriptDraft(parent), text: "TEST 更新上游" },
  });
  await selectScriptOption(page, "检查与影响");
  await expect(
    page.getByRole("tabpanel", { name: "检查与影响", exact: true }),
  ).toContainText("上游集");
  await button(page, "查看并更新引用").click();
  const dependency = page.getByLabel("上游集依赖版本", { exact: true });
  await expect(dependency).toBeFocused();
  await expect(dependency).toHaveValue(String(parent.revision));
  await dependency.selectOption(String(parent.revision + 1));
  await expect(button(page, "保存文稿")).toBeInViewport();
  await button(page, "保存文稿").click();
  await selectScriptOption(page, "检查与影响");
  await expect(
    page.getByRole("tabpanel", { name: "检查与影响", exact: true }),
  ).toContainText("当前未发现结构性问题");
  await selectScriptOption(page, "剧本设置");
  const settings = page.getByRole("dialog", {
    name: "剧本设置",
    exact: true,
  });
  await settings
    .locator("summary")
    .filter({ hasText: "Word 交付模板" })
    .click();
  for (const width of [1440, 760, 320]) {
    await page.setViewportSize({ width, height: 540 });
    await settings.getByLabel("字号", { exact: true }).scrollIntoViewIfNeeded();
    await expect(
      settings.getByRole("button", { name: "关闭", exact: true }),
    ).toBeInViewport();
    await expect(
      settings.getByRole("button", { name: "保存规范", exact: true }),
    ).toBeInViewport();
    await expect(
      settings.getByRole("button", { name: "取消", exact: true }),
    ).toBeInViewport();
    await assertStudioDialog(settings);
  }
  await settings.getByRole("button", { name: "取消", exact: true }).click();
});

test("导出提示属于原剧本，历史显示确切稿名版本并可直接到达", async ({
  page,
}) => {
  const p = await setup(page);
  await createItem(page, "已交付第一集");
  await saveText(page, "TEST 交付正文");
  await approveAndLock(page);
  const exportPosition = (await button(page, "导出 Word").boundingBox())!;
  const waiting = page.waitForEvent("download");
  await selectScriptOption(page, "导出 Word");
  await page
    .getByRole("dialog", { name: "导出 Word", exact: true })
    .getByRole("button", { name: "导出所选", exact: true })
    .click();
  await waiting;
  await expect(page.locator(".script-export-status")).toContainText(
    "Word 文件已生成",
  );
  const exportAfter = (await button(page, "导出 Word").boundingBox())!;
  expect(exportAfter.x).toBeCloseTo(exportPosition.x, 0);
  expect(exportAfter.y).toBeCloseTo(exportPosition.y, 0);
  await button(page, "查看导出历史").click();
  await expect(page.locator(".script-export-record")).toContainText(
    "已交付第一集 · v2",
  );
  await expect(button(page, "重新下载")).toBeVisible();
  const before = (await production(page, p.id)).exports;
  await button(page, "关闭导出提示").click();
  await expect(page.locator(".script-export-status")).toHaveCount(0);
  await expect(button(page, "导出 Word")).toBeFocused();
  expect((await production(page, p.id)).exports).toEqual(before);
  await clickStudioAction(page, "手动新建剧本");
  const dialog = page.getByRole("dialog", {
    name: "手动新建剧本",
    exact: true,
  });
  await dialog
    .getByLabel("剧本名称", { exact: true })
    .fill("TEST 另一部剧 " + randomUUID().slice(0, 8));
  await dialog.getByRole("button", { name: "创建", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".script-export-status")).toHaveCount(0);
  await expect(page.locator(".script-export-record")).toHaveCount(0);
  expect((await production(page, p.id)).exports).toEqual(before);
});

test("批准弹窗固定打开时的版本，后台重新提交新稿不能被旧决定批准", async ({
  page,
}) => {
  const p = await setup(page);
  await createItem(page, "第一集");
  await saveText(page, "审阅者已看过的旧稿");
  const viewed = (await production(page, p.id)).items[0]!;
  await selectScriptOption(page, /^审阅/);
  await button(page, "提交审阅").click();
  await button(page, "批准此版本").click();
  const dialog = page.getByRole("dialog", { name: "批准此版本", exact: true });
  await expect(dialog).toContainText(`本次决定：v${viewed.revision}`);
  await dialog.getByLabel("决定说明", { exact: true }).fill("我认可旧稿。");
  await command(page, {
    action: "revise-item",
    productionId: p.id,
    itemId: viewed.id,
    expectedRevision: viewed.revision,
    draft: { ...currentScriptDraft(viewed), text: "弹窗打开后写入的未见新稿" },
  });
  const changed = (await production(page, p.id)).items[0]!;
  await command(page, {
    action: "submit-review",
    productionId: p.id,
    itemId: changed.id,
    expectedRevision: changed.revision,
    expectedWorkflowRevision: changed.workflowRevision,
  });
  await expect(dialog.getByRole("alert")).toContainText("正文或审阅状态已变化");
  await expect(
    dialog.getByRole("button", { name: "确认", exact: true }),
  ).toBeDisabled();
  await dialog.getByLabel("决定说明", { exact: true }).press("Control+Enter");
  expect((await production(page, p.id)).items[0]!.approval).toBeNull();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("tab", { name: "正文", exact: true }).click();
  await expect(editor(page)).toHaveValue("弹窗打开后写入的未见新稿");
  await selectScriptOption(page, /^审阅/);
  await button(page, "批准此版本").click();
  await expect(dialog).toContainText(`本次决定：v${changed.revision}`);
  await dialog.getByRole("button", { name: "确认", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(
      async () => (await production(page, p.id)).items[0]!.approval?.revision,
    )
    .toBe(changed.revision);
});

test("保存正文只显示版本，未保存恢复与可选审阅锁稿仍保持真实状态", async ({
  page,
}) => {
  const p = await setup(page);
  await createItem(page, "TEST 正文状态");
  const nav = page.getByRole("navigation", { name: "剧本目录", exact: true });
  const summary = page.locator(".script-edit-status");
  await expect(nav).not.toContainText("草稿");
  await expect(summary).not.toContainText("草稿");
  await editor(page).fill("TEST 未保存修改，刷新后不能丢失");
  await expect(summary).toContainText("本机未保存");
  await page.reload();
  await expect(editor(page)).toHaveValue("TEST 未保存修改，刷新后不能丢失", {
    timeout: 15_000,
  });
  await expect(summary).toContainText("v1 · 本机未保存");
  const text = "TEST 已保存的当前正文，不需要采纳";
  await saveText(page, text);
  const saved = await production(page, p.id);
  const item = saved.items[0]!;
  expect(item.status).toBe("draft");
  expect(item.revision).toBe(2);
  expect(item.versions).toHaveLength(2);
  expect(saved.candidates).toEqual([]);
  await nav.getByRole("button", { name: "概览", exact: true }).click();
  await expect(page.locator(".script-writing-list small")).toHaveText(
    "分集 · v2",
  );
  await nav.getByRole("button", { name: "TEST 正文状态", exact: true }).click();
  await expect(editor(page)).toHaveValue(text);
  expect((await production(page, p.id)).items).toEqual(saved.items);
  await selectScriptOption(page, /^审阅/);
  await expect(page.locator(".script-review-context strong")).toContainText(
    "未送审 v2",
  );
  await button(page, "提交审阅").click();
  await expect(nav).toContainText("待审");
  await button(page, "批准此版本").click();
  const dialog = page.getByRole("dialog", { name: "批准此版本", exact: true });
  await dialog
    .getByLabel("决定说明", { exact: true })
    .fill("TEST 可选审阅，不是采纳正文。");
  await dialog.getByRole("button", { name: "确认", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(nav).toContainText("已批准");
  await button(page, "锁稿").click();
  await expect(nav).toContainText("已锁稿");
  await page.getByRole("tab", { name: "正文", exact: true }).click();
  await expect(editor(page)).toHaveAttribute("readonly", "");
  await expect(editor(page)).toHaveValue(text);
  await expect(button(page, "指导修改")).toBeDisabled();
  const locked = (await production(page, p.id)).items[0]!;
  expect(locked.status).toBe("locked");
  expect(locked.revision).toBe(2);
  expect(locked.versions).toEqual(item.versions);
});

test("日常创作直接导出已保存正文，不要求审阅、不包含未保存修改", async ({
  page,
}) => {
  const p = await setup(page);
  await createItem(page, "TEST 直接导出");
  await saveText(page, "TEST 可以导出的保存正文");
  const before = await production(page, p.id);
  await expect(button(page, "提交审阅")).toHaveCount(0);
  await editor(page).fill("TEST 尚未保存，不能混进导出文件");
  await selectScriptOption(page, "导出 Word");
  const dialog = page.getByRole("dialog", { name: "导出 Word", exact: true });
  await expect(dialog.getByLabel("导出用途")).toHaveValue("working-copy");
  await expect(dialog).toContainText("不含本机未保存的修改");
  await expect(dialog.getByRole("button", { name: "导出所选" })).toBeEnabled();
  await dialog.getByLabel("导出用途").selectOption("delivery");
  await expect(dialog.getByRole("button", { name: "导出所选" })).toBeDisabled();
  await dialog.getByRole("button", { name: "取消" }).click();
  expect((await production(page, p.id)).exports).toEqual(before.exports);
  await selectScriptOption(page, "导出 Word");
  const downloading = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "导出所选" }).click();
  const download = await downloading;
  const xml = readFileSync((await download.path())!).toString("utf8");
  expect(xml).toContain("TEST 可以导出的保存正文");
  expect(xml).not.toContain("TEST 尚未保存");
  expect(xml).toContain("创作副本，不代表已审阅");
  const after = await production(page, p.id);
  expect(after.items).toEqual(before.items);
  expect(after.exports.at(-1)?.workingCopy).toBe(true);
  await expect(editor(page)).toHaveValue("TEST 尚未保存，不能混进导出文件");
  await selectScriptOption(page, /^审阅/);
  await expect(page.locator(".script-review-context")).toContainText(
    "审阅人：你",
  );
  await expect(page.locator(".script-review-context")).toContainText(
    "不会发起智能体检查或通知他人",
  );
  await expect(button(page, "批准此版本")).toHaveCount(0);
  await expect(button(page, "锁稿")).toHaveCount(0);
});

test("仅导出已完成的集场，未完成分集不阻塞；分场自动关联父集且取消不产生导出", async ({
  page,
}) => {
  const p = await setup(page);
  await createItem(page, "已完成第一集");
  await saveText(page, "已完成的第一集正文");
  await approveAndLock(page);
  const episode = (await production(page, p.id)).items[0]!;
  await createItem(page, "已完成第一场", "scene", episode.id);
  await saveText(page, "已完成的第一场正文");
  await approveAndLock(page);
  await createItem(page, "未完成第二集");
  await selectScriptOption(page, "导出 Word");
  const dialog = page.getByRole("dialog", { name: "导出 Word", exact: true });
  await dialog.getByLabel("导出用途").selectOption("delivery");
  const first = dialog.getByRole("checkbox", { name: /已完成第一集/ });
  const scene = dialog.getByRole("checkbox", { name: /已完成第一场/ });
  const second = dialog.getByRole("checkbox", { name: /未完成第二集/ });
  await expect(first).toBeChecked();
  await expect(scene).toBeChecked();
  await expect(second).toBeDisabled();
  await expect(second).not.toBeChecked();
  await first.uncheck();
  await expect(scene).not.toBeChecked();
  await scene.check();
  await expect(first).toBeChecked();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  expect((await production(page, p.id)).exports).toHaveLength(0);
  await selectScriptOption(page, "导出 Word");
  const downloadPromise = page.waitForEvent("download");
  await dialog.getByLabel("导出用途").selectOption("delivery");
  await dialog.getByRole("button", { name: "导出所选", exact: true }).click();
  const download = await downloadPromise;
  expect(await download.failure()).toBeNull();
  const bytes = readFileSync((await download.path())!);
  expect(bytes.toString("utf8")).toContain("已完成的第一场正文");
  expect(bytes.toString("utf8")).not.toContain("未完成第二集");
  const exported = (await production(page, p.id)).exports.at(-1)!;
  expect(exported.items).toHaveLength(2);
  expect(exported.items.some((i) => i.itemId === episode.id)).toBe(true);
});

test("创作目录按集场组织：上下文新增、折叠、键盘和刷新保留正文与原有数据", async ({
  page,
}, testInfo) => {
  test.setTimeout(60000);
  const p = await setup(page);
  const nav = page.getByRole("navigation", { name: "剧本目录", exact: true });
  const group = (key: string) => nav.locator(`[data-script-group="${key}"]`);
  const before = await state(page);
  await expect(
    nav.locator(".script-overview-link, .script-nav-disclosure"),
  ).toHaveText(["概览", "全剧大纲", "分集剧本", "设定与角色", "参考资料"]);
  await expect(
    nav.getByRole("button", { name: "概览", exact: true }),
  ).toHaveAttribute("aria-current", "true");
  await expect(
    group("people").getByRole("button", { name: "设定与角色", exact: true }),
  ).toHaveAttribute("aria-expanded", "false");
  await expect(
    group("sources").getByRole("button", { name: "参考资料", exact: true }),
  ).toHaveAttribute("aria-expanded", "false");
  expect(await page.locator(".script-overview-details[open]").count()).toBe(0);
  await expect(
    page.getByRole("region", { name: "创作简报", exact: true }),
  ).toContainText("可补充题材、受众、风格与制作限制；不影响先写正文。");
  await expect(
    page
      .getByRole("region", { name: "创作简报", exact: true })
      .getByRole("button", { name: "资料来源与使用说明：查看", exact: true }),
  ).toBeVisible();
  // Contextual actions choose a sensible default, but still need explicit confirmation.
  const addEpisode = group("episodes").getByRole("button", {
    name: "新建一集",
    exact: true,
  });
  await addEpisode.focus();
  await page.keyboard.press("Enter");
  let dialog = page.getByRole("dialog", { name: "新建一集", exact: true });
  await expect(dialog.getByLabel("条目类型", { exact: true })).toHaveValue(
    "episode",
  );
  await page.keyboard.press("Escape");
  await expect(addEpisode).toBeFocused();
  expect((await production(page, p.id)).items).toEqual([]);
  await createItem(page, "第 01 集 · 雨夜");
  await saveText(page, "TEST 第一集已保存梗概。");
  const episode = (await production(page, p.id)).items[0]!;
  const episodeNode = nav.locator(`[data-script-episode="${episode.id}"]`);
  await episodeNode
    .getByRole("button", { name: "添加分场", exact: true })
    .focus();
  await page.keyboard.press("Enter");
  dialog = page.getByRole("dialog", { name: "添加分场", exact: true });
  await expect(dialog.getByLabel("条目类型", { exact: true })).toHaveValue(
    "scene",
  );
  await expect(dialog.getByLabel("所属分集", { exact: true })).toHaveValue(
    episode.id,
  );
  await dialog.getByLabel("条目标题", { exact: true }).fill("1-1 车站外");
  await dialog.getByRole("button", { name: "创建条目", exact: true }).click();
  await expect(dialog).toBeHidden();
  const scene = (await production(page, p.id)).items.find(
    (value) => value.kind === "scene",
  )!;
  expect(currentScriptDraft(scene).parentId).toBe(episode.id);
  expect(currentScriptDraft(scene).dependencies).toContainEqual({
    itemId: episode.id,
    revision: episode.revision,
  });
  await editor(page).fill("TEST 未保存的分场正文。\n切换目录不丢稿。");
  const dirty = await editor(page).inputValue();
  const sceneRow = episodeNode.locator(".script-scene-list .script-tree-row");
  await expect(sceneRow).toHaveAttribute("aria-current", "true");
  await episodeNode
    .getByRole("button", { name: "分场目录", exact: true })
    .click();
  await expect(sceneRow).toBeHidden();
  await expect(editor(page)).toHaveValue(dirty);
  await page.keyboard.press("Enter");
  await expect(sceneRow).toBeVisible();
  await createItem(page, "第 02 集 · 回信");
  await createItem(page, "全剧主线", "outline");
  await createItem(page, "林舟", "character");
  await createItem(page, "小城时间线", "setting");
  await createItem(page, "TEST 调研笔记", "source");
  await expect(group("people").locator(".script-tree-row")).toHaveText([
    "林舟角色",
    "小城时间线设定",
  ]);
  await expect(group("outlines").locator(".script-tree-row")).toContainText(
    "全剧主线",
  );
  await sceneRow.click();
  await expect(editor(page)).toHaveValue(dirty);
  const persisted = await production(page, p.id);
  const people = group("people").getByRole("button", {
    name: "设定与角色",
    exact: true,
  });
  await people.click();
  await expect(people).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await expect(editor(page)).toHaveValue(dirty, { timeout: 15_000 });
  await expect(sceneRow).toHaveAttribute("aria-current", "true");
  await expect(people).toHaveAttribute("aria-expanded", "false");
  const overview = nav.getByRole("button", { name: "概览", exact: true });
  await overview.focus();
  await page.keyboard.press("ArrowDown");
  await expect(
    nav.getByRole("button", { name: "全剧大纲", exact: true }),
  ).toBeFocused();
  await overview.click();
  await expect(
    page.getByRole("heading", { name: "继续创作", exact: true }),
  ).toBeVisible();
  expect(await page.locator(".script-overview-details[open]").count()).toBe(0);
  await page.screenshot({
    path: testInfo.outputPath("script-writing-overview.png"),
  });
  await page.reload();
  await expect(overview).toHaveAttribute("aria-current", "true", {
    timeout: 15_000,
  });
  await sceneRow.click();
  await expect(editor(page)).toHaveValue(dirty);
  // A disclosure must actually hide its directory at desktop widths too.
  const writingSpace = await page.locator(".script-main").evaluate((main) => {
    const bounds = main.getBoundingClientRect();
    const text = main.querySelector(".script-text")!.getBoundingClientRect();
    const metadata = main
      .querySelector(".script-metadata")!
      .getBoundingClientRect();
    return {
      bottomGap: bounds.bottom - metadata.bottom,
      textHeight: text.height,
      available: bounds.bottom - text.top,
    };
  });
  expect(writingSpace.bottomGap).toBeLessThanOrEqual(34);
  expect(writingSpace.textHeight / writingSpace.available).toBeGreaterThan(0.8);
  await testInfo.attach("writing-space", {
    body: JSON.stringify(writingSpace),
    contentType: "application/json",
  });
  const wideToggle = button(page, "剧本目录开关");
  await expect(wideToggle).toHaveAttribute("aria-expanded", "true");
  const expandedMain = (await page.locator(".script-main").boundingBox())!;
  await wideToggle.click();
  await expect(nav).toBeHidden();
  await expect(wideToggle).toHaveAttribute("aria-expanded", "false");
  const collapsedMain = (await page.locator(".script-main").boundingBox())!;
  expect(collapsedMain.width).toBeGreaterThan(expandedMain.width + 150);
  await expect(editor(page)).toHaveValue(dirty);
  await page.reload();
  await expect(nav).toBeHidden();
  // The local visibility preference restores before the paged editor read.
  // Wait for the actual selected item, then opening can focus that item.
  await expect(editor(page)).toHaveValue(dirty, { timeout: 15_000 });
  await wideToggle.click();
  await expect(sceneRow).toBeFocused();
  await expect(editor(page)).toHaveValue(dirty);
  await page.setViewportSize({ width: 780, height: 640 });
  const directoryToggle = button(page, "剧本目录开关");
  await expect(directoryToggle).toBeVisible();
  await expect(directoryToggle).toHaveAttribute("aria-expanded", "false");
  await expect(nav).toBeHidden();
  const fullMain = (await page.locator(".script-main").boundingBox())!;
  const layout = (await page.locator(".script-layout").boundingBox())!;
  expect(fullMain.width).toBeGreaterThanOrEqual(layout.width - 1);
  expect(fullMain.height).toBeGreaterThan(layout.height * 0.75);
  await directoryToggle.focus();
  await page.keyboard.press("Enter");
  await expect(sceneRow).toBeFocused();
  await expect(sceneRow).toBeInViewport();
  const geometry = await nav.evaluate((element) => ({
    width: element.clientWidth,
    scroll: element.scrollWidth,
    document: document.documentElement.scrollWidth,
    viewport: innerWidth,
  }));
  expect(geometry.scroll).toBeLessThanOrEqual(geometry.width + 1);
  expect(geometry.document).toBeLessThanOrEqual(geometry.viewport + 1);
  await page.screenshot({
    path: testInfo.outputPath("script-writing-narrow-directory.png"),
  });
  await page.keyboard.press("Escape");
  await expect(nav).toBeHidden();
  await expect(directoryToggle).toBeFocused();
  await expect(editor(page)).toHaveValue(dirty);
  await directoryToggle.click();
  await overview.click();
  await expect(nav).toBeHidden();
  await expect(directoryToggle).toHaveAttribute("title", /概览/);
  await directoryToggle.click();
  await sceneRow.click();
  await expect(nav).toBeHidden();
  await expect(directoryToggle).toHaveAttribute("title", /1-1 车站外/);
  await expect(editor(page)).toHaveValue(dirty);
  await page.reload();
  await expect(editor(page)).toHaveValue(dirty, { timeout: 15_000 });
  await expect(directoryToggle).toHaveAttribute("aria-expanded", "false");
  await editor(page).focus();
  await page.screenshot({
    path: testInfo.outputPath("script-writing-narrow.png"),
  });
  const after = await state(page);
  expect(after.inputs).toEqual(before.inputs);
  expect(after.conversations).toEqual(before.conversations);
  expect(after.scriptProductions.find((value) => value.id === p.id)).toEqual(
    persisted,
  );
  expect(
    currentScriptDraft(persisted.items.find((value) => value.id === scene.id)!)
      .text,
  ).toBe("");
});

test("真实空态创建、编辑草稿刷新与后台改版 CAS 不覆盖", async ({ page }) => {
  const p = await setup(page);
  await createItem(page, "第一集 雨夜");
  await saveText(page, "雨夜。林舟在车站等候。\n列车到站。");
  const before = await production(page, p.id);
  const item = before.items[0]!;
  await editor(page).fill("本机尚未提交的修改");
  await page.reload();
  await expect(editor(page)).toHaveValue("本机尚未提交的修改", {
    timeout: 15_000,
  });
  await command(page, {
    action: "revise-item",
    productionId: p.id,
    itemId: item.id,
    expectedRevision: item.revision,
    draft: { ...currentScriptDraft(item), text: "另一位作者已经保存的新稿" },
  });
  await expect(page.locator(".script-editor .script-warning")).toContainText(
    "中心已有",
    // Background updates arrive on the existing five-second refresh, unlike
    // this external domain command, which does not refresh the UI directly.
    { timeout: 12000 },
  );
  await expect(editor(page)).toHaveValue("本机尚未提交的修改");
  await button(page, "保存文稿").click();
  await expect(page.locator(".script-editor .script-error")).toBeVisible();
  expect(
    currentScriptDraft((await production(page, p.id)).items[0]!).text,
  ).toBe("另一位作者已经保存的新稿");
  await expect(editor(page)).toHaveValue("本机尚未提交的修改");
  await button(page, "保留旧草稿并载入最新稿").click();
  await expect(editor(page)).toHaveValue("另一位作者已经保存的新稿");
  await page.getByRole("tab", { name: /^版本/ }).click();
  await page
    .getByRole("combobox", { name: "查看版本", exact: true })
    .selectOption(String(item.revision));
  await button(page, "将此历史稿恢复为新版本").click();
  await page.getByRole("tab", { name: "正文", exact: true }).click();
  await expect(editor(page)).toHaveValue(currentScriptDraft(item).text);
  await page.reload();
  await expect(editor(page)).toHaveValue(currentScriptDraft(item).text, {
    timeout: 15_000,
  });
});

test("后台剧本不读取文稿；重新显示才刷新并保留草稿", async ({ page }) => {
  const script = await setup(page);
  await createItem(page, "后台读取回归");
  await saveText(page, "当前已保存版本");
  const original = (await production(page, script.id)).items[0]!;
  await editor(page).fill("保留这个未提交草稿");
  await expect(button(page, "保存文稿")).toBeEnabled();
  await openWorkspaceDesk(page);
  await expect(studio(page)).toHaveCount(0);

  const reads: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/platform/scripts/editor/")) reads.push(path);
  });
  await command(page, {
    action: "revise-item",
    productionId: script.id,
    itemId: original.id,
    expectedRevision: original.revision,
    draft: { ...currentScriptDraft(original), text: "后台提交的新版本" },
  });
  // A later workspace change must reach this same live browser. This avoids
  // treating a broken subscription (or a sleep shorter than delivery) as silence.
  const marker = `TEST 后台剧本变更 ${randomUUID().slice(0, 8)}`;
  const client = await platform(page);
  await client.createProject(marker, randomUUID(), randomUUID());
  await expect(
    page.getByRole("button", { name: marker, exact: true }),
  ).toBeVisible();
  expect(reads).toEqual([]);

  await page
    .getByRole("region", { name: "运行中的应用", exact: true })
    .getByRole("button", { name: "剧本工作室", exact: true })
    .click();
  await expect(editor(page)).toHaveValue("保留这个未提交草稿");
  await expect(studio(page).locator(".script-warning")).toContainText(
    "中心已有",
  );
  expect(reads).toContain("/api/platform/scripts/editor/head");
});

test("构思新剧只切换意图：重复点击、附件、移除和刷新不改正文或发送", async ({
  page,
}) => {
  const p = await setup(page);
  const before = await state(page);
  const input = page.getByLabel("AI 输入内容", { exact: true });
  const intent = page.locator(".composer-meta .composer-intent");
  for (let i = 0; i < 3; i++) {
    await clickStudioAction(page, "构思新剧");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await expect(input).toHaveAttribute(
      "placeholder",
      "描述新剧的想法、题材或创作要求…",
    );
    await expect(intent).toHaveCount(1);
    await expect(intent).toContainText("构思剧本");
    await expect(button(page, "保存输入")).toBeDisabled();
  }
  const scope = await page
    .locator(".composer-meta .context-chip")
    .textContent();
  const body =
    "TEST 我已经写下的想法。\n请保留我的换行和手动补充，不追加模板。";
  await input.fill(body);
  await page.getByLabel("消息附件文件").setInputFiles({
    name: "构思素材.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("TEST 合成附件，仅用于隔离回归"),
  });
  const attachment = page.getByLabel("消息附件", { exact: true });
  await expect(attachment).toContainText("构思素材.txt");
  for (let i = 0; i < 3; i++) {
    await clickStudioAction(page, "构思新剧");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(body);
    await expect(intent).toHaveCount(1);
    await expect(attachment).toContainText("构思素材.txt");
    expect(
      await page.locator(".composer-meta .context-chip").textContent(),
    ).toBe(scope);
  }
  const prepared = await state(page);
  expect(prepared.inputs).toEqual(before.inputs);
  expect(prepared.conversations).toEqual(before.conversations);
  expect(prepared.scriptProductions).toEqual(before.scriptProductions);
  expect(prepared.applicationInstances).toEqual(before.applicationInstances);
  await removeInputIntent(page);
  await expect(intent).toHaveCount(0);
  await expect(input).toHaveValue(body);
  await expect(input).toBeFocused();
  await expect(attachment).toContainText("构思素材.txt");
  await clickStudioAction(page, "构思新剧");
  await page.reload();
  await openInput(page);
  await expect(input).toHaveValue(body, { timeout: 15_000 });
  await expect(intent).toContainText("构思剧本");
  await expect(attachment).toContainText("构思素材.txt");
  expect((await state(page)).inputs).toEqual(before.inputs);
  await button(page, "保存输入").click();
  await expect
    .poll(async () => (await state(page)).inputs.length)
    .toBe(before.inputs.length + 1);
  const saved = await state(page);
  const recorded = saved.inputs.find(
    (i) => !before.inputs.some((old) => old.id === i.id),
  )!;
  expect(recorded.body).toBe(body);
  expect(recorded.intent).toBe("script");
  expect(recorded.projectId).toBe(p.projectId);
  expect(recorded.application?.id).toBe("morphz.script-studio");
  expect(recorded.scriptGeneration).toBeUndefined();
  expect(recorded.attachments).toHaveLength(1);
  expect(saved.conversations).toEqual(before.conversations);
  expect(saved.scriptProductions).toEqual(before.scriptProductions);
});

test("生成只准备输入、切换条目不改绑；人工保存固定版本，模拟候选审改锁稿导出真实 Word", async ({
  page,
}, testInfo) => {
  test.setTimeout(90000);
  const p = await setup(page);
  // Creation works without an opt-in: false is only legacy compatibility data.
  expect(p.brief).toEqual(emptyScriptBrief);
  await createItem(page, "第一集 车站");
  await saveText(page, "车站。林舟拿起信封。\n他决定返回故乡。");
  const first = (await production(page, p.id)).items[0]!;
  const before = await state(page);
  await button(page, "指导修改").click();
  await expect(page.getByLabel("最多候选数", { exact: true })).toHaveCount(0);
  await page
    .getByRole("dialog", { name: "准备指导修改请求", exact: true })
    .getByRole("button", { name: "准备到输入框", exact: true })
    .click();
  await expect(page.getByTestId("script-input-reference")).toContainText(
    "第一集 车站",
  );
  expect((await state(page)).inputs).toEqual(before.inputs);
  expect((await state(page)).conversations).toEqual(before.conversations);
  const preparedText = await page.getByLabel("AI 输入内容").inputValue();
  await clickStudioAction(page, "构思新剧");
  await expect(page.locator(".workspace-notice")).toContainText(
    "输入中已有另一份请求",
  );
  await expect(page.getByLabel("AI 输入内容")).toHaveValue(preparedText);
  await expect(page.getByTestId("script-input-reference")).toContainText(
    "第一集 车站",
  );
  await expect(button(page, "移除输入意图")).toHaveCount(0);
  await createItem(page, "仅用来测试切换的大纲", "outline");
  await openInput(page);
  await expect(page.getByTestId("script-input-reference")).toContainText(
    `v${first.revision}`,
  );
  await expect(page.getByTestId("script-input-reference")).toContainText(
    "第一集 车站",
  );
  expect((await state(page)).inputs).toEqual(before.inputs);
  await button(page, "保存输入").click();
  await expect
    .poll(async () => (await state(page)).inputs.length)
    .toBe(before.inputs.length + 1);
  const input = (await state(page)).inputs.find(
    (i) => !before.inputs.some((old) => old.id === i.id),
  )!;
  expect(input.scriptGeneration).toMatchObject({
    productionId: p.id,
    targetId: first.id,
    baseRevision: first.revision,
  });
  expect(input.application?.id).toBe("morphz.script-studio");
  const generatedText =
    "车站。林舟拿起信封。\n雨水冲淡邮戳，他认出母亲的笔迹。\n他决定返回故乡。";
  await syntheticCandidate(
    page,
    await production(page, p.id),
    input.id,
    generatedText,
  );
  await syntheticCandidate(
    page,
    await production(page, p.id),
    input.id,
    "TEST 第二个备选稿。车站灯灭，他仍握着信封。",
  );
  await page.reload();
  await page
    .getByRole("navigation", { name: "剧本目录", exact: true })
    .getByRole("button", { name: /第一集 车站/ })
    .click();
  await selectScriptOption(page, /旧候选.*2 待选/);
  await expect(page.getByLabel("候选稿", { exact: true })).toContainText(
    "第二个备选稿",
  );
  await expect(page.locator(".script-candidate-detail")).toHaveCount(1);
  await expect(button(page, "提交审阅")).toHaveCount(0);
  await expect(button(page, "采纳为新版本")).toHaveClass(/primary/);
  await expect(button(page, "拒绝候选")).toHaveClass(/secondary-action/);
  await expect(button(page, "保存文稿")).toHaveCount(0);
  for (const appearance of ["light", "dark"]) {
    await page.evaluate((mode) => {
      document.documentElement.dataset.appearance = mode;
      document.querySelector<HTMLElement>(".app")!.dataset.appearance = mode;
    }, appearance);
    for (const width of [1440, 760, 480]) {
      await page.setViewportSize({ width, height: 900 });
      const accept = button(page, "采纳为新版本");
      await accept.scrollIntoViewIfNeeded();
      await expect(accept).toBeVisible();
      await expect
        .poll(() =>
          accept.evaluate((e) => {
            const b = e.getBoundingClientRect(),
              css = getComputedStyle(e);
            return (
              b.x >= 0 &&
              b.right <= innerWidth &&
              b.height >= 28 &&
              css.backgroundColor !== "rgba(0, 0, 0, 0)" &&
              e.contains(
                document.elementFromPoint(
                  b.x + b.width / 2,
                  b.y + b.height / 2,
                ),
              )
            );
          }),
        )
        .toBe(true);
      expect(
        await page
          .locator(".script-candidate-detail")
          .evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
      ).toBe(true);
      const canvas = await page.locator(".script-studio").evaluate((studio) => {
        const bounds = studio.getBoundingClientRect();
        const main = studio
          .querySelector(".script-main")!
          .getBoundingClientRect();
        const prose = studio
          .querySelector(".script-candidate-body")!
          .getBoundingClientRect();
        return {
          width: bounds.width,
          proseWidth: prose.width,
          firstContent: prose.top - bounds.top,
          height: bounds.height,
          readingBalance: Math.abs(
            prose.left - main.left - (main.right - prose.right),
          ),
          availableReading: main.width,
        };
      });
      await testInfo.attach(`candidate-space-${appearance}-${width}`, {
        body: JSON.stringify(canvas),
        contentType: "application/json",
      });
      if (width === 1440) {
        // The user's new direction is a bounded, centered reading column,
        // not the previous full-width manuscript. Preserve actual hit/overflow
        // gates above; do not replace them with CSS-source assertions.
        expect(canvas.proseWidth).toBeLessThanOrEqual(821);
        expect(canvas.proseWidth).toBeGreaterThanOrEqual(
          Math.min(560, canvas.availableReading - 80),
        );
        expect(canvas.readingBalance).toBeLessThanOrEqual(1);
        expect(canvas.firstContent).toBeLessThan(260);
      }
      await page.screenshot({
        path: testInfo.outputPath(`candidate-${appearance}-${width}.png`),
      });
    }
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await button(page, "候选 1 · 待决定").focus();
  await page.keyboard.press("Space");
  await expect(page.getByLabel("候选稿", { exact: true })).toContainText(
    generatedText,
  );
  await expect(page.locator(".script-candidate-explanation")).toBeHidden();
  await page.locator("summary", { hasText: "与原版本对比" }).click();
  await expect(page.locator(".script-diff")).toContainText("他认出母亲的笔迹");
  await page.locator("summary", { hasText: "创作说明与自审记录" }).click();
  await expect(
    page.getByRole("tabpanel", { name: "旧候选", exact: true }),
  ).toContainText("非真实模型生成");
  await button(page, "采纳为新版本").click();
  await expect(page.locator(".script-candidate-heading h3")).toBeFocused();
  await expect(page.locator(".script-candidate-heading")).toContainText(
    "已采纳",
  );
  await button(page, "候选 2 · 旧稿").click();
  await expect(button(page, "采纳为新版本")).toBeDisabled();
  await expect(page.locator(".script-candidate-warning")).toContainText(
    "正文或引用已变化",
  );
  await button(page, "候选 1 · 已采纳").click();
  await button(page, "查看正文").click();
  await expect(editor(page)).toHaveValue(generatedText);
  await selectScriptOption(page, /^审阅/);
  await page.getByLabel("审阅引用", { exact: true }).fill("他决定返回故乡");
  await page.getByLabel("审阅意见", { exact: true }).fill("核对返乡的动机");
  await button(page, "添加意见").click();
  await expect(page.locator(".script-review")).toContainText("核对返乡的动机");
  await button(page, "记录解决方式").click();
  const resolve = page.getByRole("dialog", {
    name: "解决审阅意见",
    exact: true,
  });
  await resolve
    .getByLabel("决定说明", { exact: true })
    .fill("由信封和母亲笔迹建立动机。");
  await resolve.getByRole("button", { name: "确认", exact: true }).click();
  await expect(resolve).not.toBeVisible();
  await expect(
    page.locator(".script-studio [data-script-focus-anchor]").first(),
  ).toBeFocused();
  await page.getByRole("tab", { name: "正文", exact: true }).click();
  await approveAndLock(page);
  await expect(button(page, "指导修改")).toBeDisabled();
  const downloadPromise = page.waitForEvent("download");
  await selectScriptOption(page, "导出 Word");
  await page
    .getByRole("dialog", { name: "导出 Word", exact: true })
    .getByRole("button", { name: "导出所选", exact: true })
    .click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.docx$/);
  expect(await download.failure()).toBeNull();
  const bytes = readFileSync((await download.path())!);
  expect(bytes.readUInt32LE(0)).toBe(0x04034b50);
  // The pure exporter uses stored ZIP entries, so these are the actual XML bytes.
  expect(bytes.toString("utf8")).toContain("word/document.xml");
  expect(bytes.toString("utf8")).toContain(
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  );
  expect(bytes.toString("utf8")).toContain("他认出母亲的笔迹");
  const exported = await production(page, p.id);
  expect(exported.exports.at(-1)?.items).toEqual([
    { itemId: first.id, revision: first.revision + 1 },
  ]);
  await selectScriptOption(page, /^审阅/);
  await button(page, "说明原因并解锁").click();
  const unlock = page.getByRole("dialog", {
    name: "说明原因并解锁",
    exact: true,
  });
  await expect(
    unlock.getByRole("button", { name: "确认", exact: true }),
  ).toBeDisabled();
  await unlock
    .getByLabel("决定说明", { exact: true })
    .fill("TEST 制片返修，保留原锁稿历史。");
  await unlock.getByRole("button", { name: "确认", exact: true }).click();
  await expect(unlock).not.toBeVisible();
  await expect(
    page.locator(".script-studio [data-script-focus-anchor]").first(),
  ).toBeFocused();
  await page.getByRole("tab", { name: "正文", exact: true }).click();
  await expect(editor(page)).not.toHaveAttribute("readonly", "");
});

test("分场目录及父集依赖持久化、窄窗模态键盘与焦点", async ({ page }) => {
  const p = await setup(page);
  await createItem(page, "第一集", "episode");
  await saveText(page, "分集梗概。");
  const episode = (await production(page, p.id)).items[0]!;
  await createItem(page, "1-1 车站外", "scene", episode.id);
  await saveText(page, "外景。夜。林舟走出车站。");
  const scene = (await production(page, p.id)).items.find(
    (i) => i.kind === "scene",
  )!;
  expect(currentScriptDraft(scene).parentId).toBe(episode.id);
  expect(currentScriptDraft(scene).dependencies).toContainEqual({
    itemId: episode.id,
    revision: episode.revision,
  });
  await page.reload();
  await expect(editor(page)).toHaveValue("外景。夜。林舟走出车站。", {
    timeout: 15_000,
  });
  await page.setViewportSize({ width: 780, height: 640 });
  await selectScriptOption(page, "剧本设置");
  const dialog = page.getByRole("dialog", {
    name: "剧本设置",
    exact: true,
  });
  await expect(dialog).toBeVisible();
  const bounds = await dialog.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(780);
  const save = dialog.getByRole("button", { name: "保存规范", exact: true });
  await save.focus();
  await page.keyboard.press("Tab");
  await expect(
    dialog.getByRole("button", { name: "关闭", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(
    page.getByRole("button", { name: /^(文稿选项|剧本选项)$/ }),
  ).toBeFocused();
  await expect(
    page.getByRole("region", { name: "剧本工作区", exact: true }),
  ).toBeVisible();
});

test("迟到历史意见不计当前阻断，原有未解决意见仍待处理", async ({ page }) => {
  const p = await setup(page);
  await createItem(page, "第一集 · 意见版本边界");
  await saveText(page, "站台。林舟停下脚步。");
  const first = (await production(page, p.id)).items[0]!;
  await command(page, {
    action: "add-review",
    productionId: p.id,
    itemId: first.id,
    itemRevision: first.revision,
    quote: "林舟停下脚步",
    body: "TEST 已生效的当前阻断",
    severity: "blocking",
  });
  // The external reviewer gets its receipt before the open editor has
  // reconciled its head. Check the blocking opinion on v1 before editing v2.
  await selectScriptOption(page, /^审阅 · 1 条意见$/);
  await expect(page.locator(".script-review")).toContainText(
    "TEST 已生效的当前阻断",
  );
  await page.getByRole("tab", { name: "正文", exact: true }).click();
  await expect(editor(page)).toBeEditable();
  await expect(editor(page)).toHaveValue("站台。林舟停下脚步。");
  await saveText(page, "站台。林舟停下脚步。\n他认出母亲留下的信封。");
  await command(page, {
    action: "add-review",
    productionId: p.id,
    itemId: first.id,
    itemRevision: first.revision,
    quote: "林舟停下脚步",
    body: "TEST 迟到的历史阻断",
    severity: "blocking",
  });
  const current = await production(page, p.id);
  const activeReview = current.reviews.find(
    (r) => r.body === "TEST 已生效的当前阻断",
  )!;
  expect(activeReview.historicalOnly).toBe(false);
  expect(
    current.reviews.find((r) => r.body === "TEST 迟到的历史阻断")!
      .historicalOnly,
  ).toBe(true);
  await page.reload();
  await selectScriptOption(page, /^审阅/);
  const historical = page
    .locator(".script-review")
    .filter({ hasText: "TEST 迟到的历史阻断" });
  await expect(historical).toContainText("历史意见，不阻断当前稿");
  await expect(historical).not.toContainText("当前阻断意见");
  const active = page
    .locator(".script-review")
    .filter({ hasText: "TEST 已生效的当前阻断" });
  await expect(active).toContainText("当前阻断意见");
  await expect(active).not.toContainText("历史意见，不阻断当前稿");
  await selectScriptOption(page, "检查与影响");
  const checks = page.getByRole("tabpanel", {
    name: "检查与影响",
    exact: true,
  });
  await expect(checks).toContainText("TEST 已生效的当前阻断");
  await expect(checks).not.toContainText("TEST 迟到的历史阻断");
});

async function assertStudioDialog(dialog: Locator) {
  await assertDialogControlMetrics(dialog);
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveClass(/create-dialog/);
  await expect(dialog).toHaveCSS("border-top-width", "1px");
  await expect(dialog).toHaveCSS("border-top-style", "solid");
  await expect(dialog).toHaveCSS("border-top-left-radius", "16px");
  await expect(dialog.locator("header h2")).toHaveCSS("font-size", "15px");
  // Wait for the host's modal entrance animation, not an arbitrary sleep.
  await dialog.evaluate(async (element) => {
    await Promise.all(
      element.getAnimations().map((animation) => animation.finished),
    );
  });
  const geometry = await dialog.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      background: getComputedStyle(element).backgroundColor,
      footerBackground: getComputedStyle(element.querySelector("form footer")!)
        .backgroundColor,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
    };
  });
  await assertCompactDialogHeader(dialog);
  expect(geometry.footerBackground).toBe(geometry.background);
  expect(geometry.x).toBeGreaterThanOrEqual(0);
  expect(geometry.y).toBeGreaterThanOrEqual(0);
  expect(geometry.x + geometry.width).toBeLessThanOrEqual(
    geometry.viewportWidth + 1,
  );
  expect(geometry.y + geometry.height).toBeLessThanOrEqual(
    geometry.viewportHeight + 1,
  );
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
  return geometry;
}

async function assertDialogFocusRing(control: Locator) {
  await expect(control).toBeFocused();
  const ring = await control.evaluate((element) => {
    const style = getComputedStyle(element);
    const width = parseFloat(style.outlineWidth);
    const outset = Math.max(0, width + parseFloat(style.outlineOffset));
    const bounds = element.getBoundingClientRect();
    const clearance: { edge: string; space: number }[] = [
      { edge: "viewport left", space: bounds.left },
      { edge: "viewport right", space: innerWidth - bounds.right },
      { edge: "viewport top", space: bounds.top },
      { edge: "viewport bottom", space: innerHeight - bounds.bottom },
    ];
    // Element bounds alone miss an outline clipped by the form's scrollport.
    // Stop at the top-layer dialog: the app's ancestors do not clip it.
    for (
      let parent = element.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      const css = getComputedStyle(parent);
      const rect = parent.getBoundingClientRect();
      const left = rect.left + parent.clientLeft;
      const top = rect.top + parent.clientTop;
      if (css.overflowX !== "visible") {
        clearance.push(
          { edge: `${parent.tagName} left`, space: bounds.left - left },
          {
            edge: `${parent.tagName} right`,
            space: left + parent.clientWidth - bounds.right,
          },
        );
      }
      if (css.overflowY !== "visible") {
        clearance.push(
          { edge: `${parent.tagName} top`, space: bounds.top - top },
          {
            edge: `${parent.tagName} bottom`,
            space: top + parent.clientHeight - bounds.bottom,
          },
        );
      }
      if (parent instanceof HTMLDialogElement) break;
    }
    return { width, style: style.outlineStyle, outset, clearance };
  });
  expect(ring.width).toBeGreaterThan(0);
  expect(ring.style).not.toBe("none");
  for (const { edge, space } of ring.clearance)
    expect(space, `focus ring clearance: ${edge}`).toBeGreaterThanOrEqual(
      ring.outset - 0.5,
    );
}

test("剧本共用弹窗：紧凑几何、长错误保留、窄窗与键盘操作", async ({
  page,
}, testInfo) => {
  await setup(page);
  const before = (await state(page)).scriptProductions.length;
  const trigger = button(page, "剧本选项");
  await trigger.click();
  await button(page, "手动新建剧本").click();
  const dialog = page.getByRole("dialog", {
    name: "手动新建剧本",
    exact: true,
  });
  const name = dialog.getByLabel("剧本名称", { exact: true });
  await expect(name).toBeFocused();
  const geometry = await assertStudioDialog(dialog);
  await assertVerticalFieldDialog(dialog);
  await expect(name).toHaveAttribute("placeholder", "剧本名称");
  await dialog.screenshot({
    path: testInfo.outputPath("script-create-compact.png"),
  });
  await assertDialogFocusRing(name);
  expect(geometry.width).toBe(420);
  const submit = dialog.getByRole("button", { name: "创建", exact: true });
  const cancel = dialog.getByRole("button", { name: "取消", exact: true });
  await expect(submit).toHaveClass(/primary/);
  await expect(cancel).toHaveAttribute("data-variant", "secondary");
  await expect(submit).toBeDisabled();
  const title = "TEST 弹窗键盘创建 " + randomUUID().slice(0, 8);
  await name.fill(title);
  const failure =
    "TEST 合成保存失败，输入保留：" + "LongUnbrokenDiagnostic".repeat(10);
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/platform/scripts"
    ) {
      await route.fulfill({ status: 503, json: { message: failure } });
    } else {
      await route.continue();
    }
  });
  await name.press("Enter");
  await expect(dialog.getByRole("alert")).toContainText(failure);
  await expect(name).toHaveValue(title);
  await expect(submit).toBeEnabled();
  for (const width of [760, 320]) {
    await page.setViewportSize({ width, height: 540 });
    await assertStudioDialog(dialog);
    await assertVerticalFieldDialog(dialog);
    await name.focus();
    await assertDialogFocusRing(name);
    await expect(submit).toBeInViewport();
    await expect(cancel).toBeInViewport();
  }
  await page.screenshot({
    path: testInfo.outputPath("script-dialog-narrow-error.png"),
  });
  await submit.focus();
  await assertDialogFocusRing(submit);
  await page.keyboard.press("Tab");
  await expect(
    dialog.getByRole("button", { name: "关闭", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(submit).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  expect((await state(page)).scriptProductions.length).toBe(before);
  await page.unroute("**/api/**");
  await page.setViewportSize({ width: 1440, height: 960 });
  await trigger.click();
  await button(page, "手动新建剧本").click();
  await name.fill(title);
  await name.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(studio(page).getByLabel("当前剧本", { exact: true })).toContainText(
    title,
  );
  expect((await state(page)).scriptProductions.length).toBe(before + 1);
});

test("隔离内嵌 Electron：四主题明暗、真实 200% 缩放与编辑恢复", async ({}, testInfo) => {
  test.setTimeout(90000);
  const fixture = await mkdtemp(join(tmpdir(), "morphz-embedded-electron-"));
  // The existing embedded fixture refuses TCP listeners and opens only this new
  // directory. Do not inherit user Runtime, identity or speech configuration.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" &&
        !/^(MORPHZ_APP_|MORPHZWORK_|MORPHZ_WORK_|DOUBAO_|ELECTRON_RUN_AS_NODE$)/.test(
          entry[0],
        ),
    ),
  );
  env.MORPHZ_APP_EMBEDDED_FIXTURE = fixture;
  env.MORPHZ_APP_ENV_FILE = "";
  const desktop = await _electron.launch({
    args: ["tests/fixtures/production-desktop-entry.cjs"],
    env,
  });
  try {
    // The real window can already have its URL while the startup splash
    // is still mounted. Share one startup budget for navigation and boot;
    // the temporary preferences reader is not the workspace.
    const workspace = () =>
      desktop.windows().find((page) => page.url() === "morphz://app/");
    await expect
      .poll(() => workspace()?.locator(".app").isVisible() ?? false, {
        message: "Embedded workspace is visible after startup",
        timeout: 20000,
      })
      .toBe(true);
    const page = workspace()!;
    await expect(page.locator(".app")).toBeVisible();
    const nativeWindow = await desktop.browserWindow(page);
    await nativeWindow.evaluate((window: BrowserWindow) => {
      window.setSize(1440, 960);
      window.webContents.setZoomFactor(1);
    });
    await enableExperimentalApps(page);
    await openWorkspaceDesk(page);
    await page
      .getByRole("region", { name: "应用", exact: true })
      .getByRole("button", { name: "剧本工作室 1.0.0" })
      .click();
    const studio = page.getByRole("region", {
      name: "剧本工作区",
      exact: true,
    });
    await expect(studio).toBeVisible();
    // The first-run library uses the same visible action and host composer.
    await expect(page.getByLabel("查找剧本", { exact: true })).toBeVisible();
    await clickStudioAction(page, "构思新剧");
    const input = page.getByLabel("AI 输入内容", { exact: true });
    await expect(input).toHaveValue("");
    await expect(input).toBeFocused();
    await expect(page.locator(".composer-meta .composer-intent")).toContainText(
      "构思剧本",
    );
    await clickStudioAction(page, "构思新剧");
    await expect(input).toHaveValue("");
    await expect(page.locator(".composer-meta .composer-intent")).toHaveCount(
      1,
    );
    await input.fill("TEST 原生构思草稿，不自动发送。");
    await clickStudioAction(page, "构思新剧");
    await expect(input).toHaveValue("TEST 原生构思草稿，不自动发送。");
    await page.reload();
    await openInput(page);
    await expect(input).toHaveValue("TEST 原生构思草稿，不自动发送。", {
      timeout: 15_000,
    });
    await expect(page.locator(".composer-meta .composer-intent")).toContainText(
      "构思剧本",
    );
    await page.screenshot({
      path: testInfo.outputPath("script-conceive-native.png"),
    });
    await removeInputIntent(page);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("TEST 原生构思草稿，不自动发送。");
    await input.fill("");
    await clickStudioAction(page, "手动新建剧本");
    const create = page.getByRole("dialog", {
      name: "手动新建剧本",
      exact: true,
    });
    await create
      .getByLabel("剧本名称", { exact: true })
      .fill("TEST Electron 编剧工作区");
    await create.getByRole("button", { name: "创建", exact: true }).click();
    await expect(create).toBeHidden();
    await createItem(page, "第一集 · 自动化合成素材");
    await saveText(
      page,
      "TEST 合成场景。雨停后，主角推开车站的大门。\n不是合作方资料。",
    );
    const savedText = await editor(page).inputValue();
    await createItem(page, "1-1 车站外 · 合成分场", "scene");
    await saveText(page, savedText);
    await createItem(page, "全剧主线 · 合成大纲", "outline");
    await createItem(page, "林舟 · 合成人物", "character");
    const directory = page.getByRole("navigation", {
      name: "剧本目录",
      exact: true,
    });
    const nativeScene = directory.getByRole("button", {
      name: /1-1 车站外 · 合成分场/,
    });
    await nativeScene.click();
    for (const [modeName, mode] of [
      ["亮色", "light"],
      ["暗色", "dark"],
    ] as const) {
      for (const [accentName, accent] of [
        ["电光青", "cyan"],
        ["鸢尾紫", "iris"],
        ["暖珊瑚", "coral"],
        ["纯单色", "mono"],
      ] as const) {
        await openInput(page);
        await button(page, "外观设置").click();
        const menu = page.getByRole("group", {
          name: "外观设置面板",
          exact: true,
        });
        await menu.getByRole("button", { name: modeName, exact: true }).click();
        await menu
          .getByRole("button", { name: accentName, exact: true })
          .click();
        await expect(page.locator(".app")).toHaveAttribute(
          "data-appearance",
          mode,
        );
        await expect(page.locator(".app")).toHaveAttribute(
          "data-accent",
          accent,
        );
        await editor(page).click();
        await expect(editor(page)).toHaveValue(savedText);
        const colors = await studio.evaluate((element) => {
          const css = getComputedStyle(element);
          return { color: css.color, background: css.backgroundColor };
        });
        expect(colors.color).not.toBe(colors.background);
        await expect(
          page.getByRole("button", { name: /^(文稿选项|剧本选项)$/ }),
        ).toBeInViewport();
        await clickStudioAction(page, "手动新建剧本");
        const compact = page.getByRole("dialog", {
          name: "手动新建剧本",
          exact: true,
        });
        const dialogGeometry = await assertStudioDialog(compact);
        await assertVerticalFieldDialog(compact);
        expect(dialogGeometry.width).toBe(420);
        await expect(
          compact.getByLabel("剧本名称", { exact: true }),
        ).toBeFocused();
        await assertDialogFocusRing(
          compact.getByLabel("剧本名称", { exact: true }),
        );
        if (accent === "mono") {
          await page.screenshot({
            path: testInfo.outputPath(`script-studio-dialog-${mode}.png`),
          });
        }
        await page.keyboard.press("Escape");
        await expect(compact).toBeHidden();
        await expect(
          page.getByRole("button", { name: /^(文稿选项|剧本选项)$/ }),
        ).toBeFocused();
        await button(page, "全部剧本").click();
        const scriptCard = button(page, "打开剧本：TEST Electron 编剧工作区");
        await expect(scriptCard).toBeVisible();
        await expect(scriptCard).toBeFocused();
        await expect(scriptCard).toContainText("1 集 · 1 场");
        await assertLibraryControls(page);
        if (accent === "mono")
          await page.screenshot({
            path: testInfo.outputPath(`script-library-${mode}.png`),
          });
        await scriptCard.press("Enter");
        await expect(editor(page)).toHaveValue(savedText);
      }
      await page.screenshot({
        path: testInfo.outputPath(`script-studio-${mode}.png`),
      });
      await directory
        .getByRole("button", { name: "概览", exact: true })
        .click();
      await expect(directory.locator('[aria-current="true"]')).toHaveText(
        "概览",
      );
      await expect(
        page.getByRole("heading", { name: "继续创作", exact: true }),
      ).toBeVisible();
      await expect(nativeScene).not.toHaveAttribute("aria-current", "true");
      // Exact visual-state assertions: only the current row has a selection edge.
      await expect(directory.locator(".script-overview-link")).not.toHaveCSS(
        "box-shadow",
        "none",
      );
      await expect(nativeScene).toHaveCSS("box-shadow", "none");
      await expect(nativeScene).toHaveCSS(
        "background-color",
        "rgba(0, 0, 0, 0)",
      );
      // Let Electron paint the selection as well as the newly mounted main pane.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await page.screenshot({
        path: testInfo.outputPath(`script-writing-overview-${mode}.png`),
      });
      await nativeScene.click();
      await expect(editor(page)).toHaveValue(savedText);
    }
    const widthBefore = await page.evaluate(() => window.innerWidth);
    await nativeWindow.evaluate((window: BrowserWindow) => {
      window.webContents.setZoomFactor(2);
    });
    await expect
      .poll(() => page.evaluate(() => window.innerWidth))
      .toBeLessThan(widthBefore * 0.6);
    // Returning from overview remounts the editor: the save toast is transient,
    // but the persisted revision, exact text and clean state must all survive.
    await expect(page.locator(".script-edit-status")).toHaveText("v2");
    await expect(editor(page)).toHaveValue(savedText);
    await expect(button(page, "保存文稿")).toBeDisabled();
    await expect(page.locator(".workspace-notice")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /^(文稿选项|剧本选项)$/ }),
    ).toBeInViewport();
    await selectScriptOption(page, "剧本设置");
    const settings = page.getByRole("dialog", {
      name: "剧本设置",
      exact: true,
    });
    await expect(settings).toBeVisible();
    const bounds = (await settings.boundingBox())!;
    const viewport = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
    }));
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height + 1);
    await settings
      .getByRole("button", { name: "保存规范", exact: true })
      .focus();
    await page.keyboard.press("Tab");
    await expect(
      settings.getByRole("button", { name: "关闭", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();
    await expect(
      page.getByRole("button", { name: /^(文稿选项|剧本选项)$/ }),
    ).toBeFocused();
    await clickStudioAction(page, "手动新建剧本");
    const zoomDialog = page.getByRole("dialog", {
      name: "手动新建剧本",
      exact: true,
    });
    await assertStudioDialog(zoomDialog);
    await assertVerticalFieldDialog(zoomDialog);
    await assertDialogFocusRing(
      zoomDialog.getByLabel("剧本名称", { exact: true }),
    );
    await expect(
      zoomDialog.getByRole("button", { name: "取消", exact: true }),
    ).toBeInViewport();
    const captureWindow = () =>
      nativeWindow.evaluate(async (window: BrowserWindow) => {
        return (await window.webContents.capturePage())
          .toPNG()
          .toString("base64");
      });
    const dialogCapture = await captureWindow();
    await writeFile(
      testInfo.outputPath("script-studio-dialog-200-percent-native.png"),
      Buffer.from(dialogCapture, "base64"),
    );
    await page.keyboard.press("Escape");
    await expect(zoomDialog).toBeHidden();
    await expect(
      page.getByRole("button", { name: /^(文稿选项|剧本选项)$/ }),
    ).toBeFocused();
    await button(page, "全部剧本").click();
    const zoomCard = button(page, "打开剧本：TEST Electron 编剧工作区");
    await expect(zoomCard).toBeInViewport();
    const listGeometry = await page
      .locator(".script-library")
      .evaluate((element) => ({
        width: element.clientWidth,
        scrollWidth: element.scrollWidth,
      }));
    expect(listGeometry.scrollWidth).toBeLessThanOrEqual(
      listGeometry.width + 1,
    );
    await assertLibraryControls(page);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    const libraryCapture = await captureWindow();
    await writeFile(
      testInfo.outputPath("script-library-200-percent-native.png"),
      Buffer.from(libraryCapture, "base64"),
    );
    await zoomCard.click();
    await expect(editor(page)).toHaveValue(savedText);
    const compactDirectory = button(page, "剧本目录开关");
    await expect(compactDirectory).toBeVisible();
    await expect(directory).toBeHidden();
    await expect(compactDirectory).toHaveAttribute("aria-expanded", "false");
    await compactDirectory.focus();
    await page.keyboard.press("Enter");
    await expect(nativeScene).toBeFocused();
    await expect(nativeScene).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(directory).toBeHidden();
    await expect(compactDirectory).toBeFocused();
    await editor(page).fill(savedText + "\nTEST 200% 下保留未提交文字。");
    const dirtyText = await editor(page).inputValue();
    await expect(editor(page)).toBeFocused();
    await expect(compactDirectory).toHaveAttribute("aria-expanded", "false");
    await expect(directory).toBeHidden();
    // DOM assertions can settle before Electron publishes the next compositor
    // frame. Native capturePage otherwise may return the preceding open tree.
    // Wait for paint without changing zoom, scrolling, data or navigation.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    const captureState = await studio.evaluate((element) => {
      const main = element
        .querySelector(".script-main")!
        .getBoundingClientRect();
      const text = element.querySelector<HTMLTextAreaElement>(".script-text")!;
      const rect = text.getBoundingClientRect();
      return {
        directoryExpanded: element
          .querySelector(".script-directory-toggle")!
          .getAttribute("aria-expanded"),
        directoryHeight: element
          .querySelector(".script-directory")!
          .getBoundingClientRect().height,
        focusedText: document.activeElement === text,
        visibleTextHeight: Math.max(
          0,
          Math.min(rect.bottom, main.bottom, innerHeight) -
            Math.max(rect.top, main.top, 0),
        ),
        text: text.value,
      };
    });
    expect(captureState.directoryExpanded).toBe("false");
    expect(captureState.directoryHeight).toBeLessThanOrEqual(40);
    expect(captureState.focusedText).toBe(true);
    expect(captureState.visibleTextHeight).toBeGreaterThan(60);
    expect(captureState.text).toBe(dirtyText);
    // Playwright's page capture can crop Electron at non-default native zoom.
    // Capture the full webContents surface without changing the zoom or data.
    const nativeCapture = await nativeWindow.evaluate(
      async (window: BrowserWindow) => {
        const image = await window.webContents.capturePage();
        return {
          png: image.toPNG().toString("base64"),
          size: image.getSize(),
          content: window.getContentBounds(),
          zoom: window.webContents.getZoomFactor(),
        };
      },
    );
    await writeFile(
      testInfo.outputPath("script-studio-200-percent-native.png"),
      Buffer.from(nativeCapture.png, "base64"),
    );
    const geometry = await studio.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const main = element.querySelector(".script-main")!;
      const mainRect = main.getBoundingClientRect();
      return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        studio: {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
        },
        main: { x: mainRect.x, width: mainRect.width, height: mainRect.height },
        layoutHeight: element
          .querySelector(".script-layout")!
          .getBoundingClientRect().height,
        directoryHeight: element
          .querySelector(".script-directory")!
          .getBoundingClientRect().height,
        documentWidth: document.documentElement.scrollWidth,
        mainWidth: main.clientWidth,
        mainScrollWidth: main.scrollWidth,
      };
    });
    const geometryEvidence = JSON.stringify(
      {
        ...geometry,
        captureState,
        native: { ...nativeCapture, png: undefined },
      },
      null,
      2,
    );
    await writeFile(
      testInfo.outputPath("script-studio-native-geometry.json"),
      geometryEvidence,
    );
    await testInfo.attach("script-studio-native-geometry", {
      body: geometryEvidence,
      contentType: "application/json",
    });
    expect(nativeCapture.zoom).toBe(2);
    expect(nativeCapture.size.width).toBeGreaterThanOrEqual(
      nativeCapture.content.width,
    );
    expect(nativeCapture.size.height).toBeGreaterThanOrEqual(
      nativeCapture.content.height,
    );
    expect(geometry.studio.x).toBeGreaterThanOrEqual(0);
    expect(geometry.studio.x + geometry.studio.width).toBeLessThanOrEqual(
      geometry.viewport.width + 1,
    );
    expect(geometry.studio.y + geometry.studio.height).toBeLessThanOrEqual(
      geometry.viewport.height + 1,
    );
    expect(geometry.main.height).toBeGreaterThan(120);
    expect(geometry.main.height).toBeGreaterThan(geometry.layoutHeight * 0.7);
    expect(geometry.directoryHeight).toBeLessThanOrEqual(40);
    expect(geometry.documentWidth).toBeLessThanOrEqual(
      geometry.viewport.width + 1,
    );
    expect(geometry.mainScrollWidth).toBeLessThanOrEqual(
      geometry.mainWidth + 1,
    );
    await page.reload();
    await expect(editor(page)).toHaveValue(dirtyText, { timeout: 15_000 });
    await button(page, "保存文稿").click();
    await expect(button(page, "保存文稿")).toBeDisabled();
    await expect(page.locator(".script-edit-status")).toContainText("已保存 v");
    await page.reload();
    await expect(editor(page)).toHaveValue(dirtyText, { timeout: 15_000 });
    // Native mouse clicks disable the submit control during a command. A
    // rejected approval must restore focus inside the still-open dialog.
    await selectScriptOption(page, /^审阅/);
    await page
      .getByLabel("审阅意见", { exact: true })
      .fill("TEST 原生阻断意见");
    await page.getByLabel("意见级别", { exact: true }).selectOption("blocking");
    await button(page, "添加意见").click();
    // Collapse the input, if open, before using a bottom-edge page action.
    // The entry's transparent margins must not intercept the native click.
    const collapse = button(page, "收起 AI 输入框");
    if (await collapse.isVisible()) await collapse.click();
    await selectScriptOption(page, /^审阅/);
    await button(page, "提交审阅").click();
    await button(page, "批准此版本").click();
    const approval = page.getByRole("dialog", {
      name: "批准此版本",
      exact: true,
    });
    await approval.getByRole("button", { name: "确认", exact: true }).click();
    await expect(approval.getByRole("alert")).toContainText("阻断");
    await expect(page.getByRole("alert")).toHaveCount(1);
    await expect(
      approval.getByRole("button", { name: "确认", exact: true }),
    ).toBeFocused();
    await approval.getByRole("button", { name: "取消", exact: true }).click();
    await expect(button(page, "批准此版本")).toBeFocused();
    // No generation input is submitted. These are isolated automated images,
    // not acceptance of the user's current Desktop window or OS hit-testing.
  } finally {
    await desktop.close();
    await rm(fixture, { recursive: true, force: true });
  }
});
