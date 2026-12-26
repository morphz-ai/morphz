import { expect, type Page, type Route } from "@playwright/test";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import type { ModelCatalog } from "../packages/core/src/inference.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";
import {
  navigateWorkspace,
  openComposerSettings,
  openInput,
} from "./interaction-helpers.js";
import { chooseReasoning } from "./reasoning-helpers.js";

const catalog: ModelCatalog = {
  current: "reasoning-route",
  options: [
    {
      id: "reasoning-route",
      label: "TEST 推理线路",
      physical_models: ["TEST-real-model"],
      supported_reasoning_efforts: ["none", "low", "medium", "high", "max"],
    },
  ],
  reasoning: {
    current: "high",
    levels: ["none", "low", "medium", "high", "max"],
  },
};

async function prepare(
  page: Page,
  models: (route: Route) => Promise<void> = (route) =>
    route.fulfill({ json: catalog }),
) {
  const writes: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      /\/api\/platform\/(?:messages|conversations\/start)(?:\?|$)/.test(
        request.url(),
      )
    )
      writes.push(request.url());
  });
  await page.route("**/api/models", models);
  await mockPlatformConversation(page, () => ({
    inputs: [],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      model: "reasoning-route",
      activity: { available: true, truncated: false, threads: [] },
      attention: { available: true, approvals: [] },
    },
  }));
  await page.goto("/");
  await navigateWorkspace(page, "对话");
  const input = await openInput(page);
  const draft = "TEST 强度调节保留的未发送草稿";
  await input.fill(draft);
  const settings = await openComposerSettings(page);
  const group = settings.getByLabel("本次输入推理强度", { exact: true });
  const control = settings.locator(".composer-reasoning-control");
  return { input, draft, settings, group, control, writes };
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

test("xhigh 在支持模型上独立选择，切换到 DeepSeek 自动夹紧到高档且保留草稿", async ({
  page,
}) => {
  const f = await prepare(page, (route) =>
    route.fulfill({
      json: {
        ...catalog,
        options: [
          {
            ...catalog.options[0],
            supported_reasoning_efforts: [
              "low",
              "medium",
              "high",
              "xhigh",
              "max",
            ],
          },
          {
            id: "deepseek-route",
            label: "TEST DeepSeek",
            supported_reasoning_efforts: ["none", "low", "high", "max"],
          },
          {
            id: "unknown-route",
            label: "TEST 未声明",
            supported_reasoning_efforts: null,
          },
        ],
        reasoning: {
          current: "high",
          levels: ["none", "low", "medium", "high", "xhigh", "max"],
        },
      },
    }),
  );
  await expect(f.group).toHaveAttribute(
    "data-efforts",
    "low,medium,high,xhigh,max",
  );
  await chooseReasoning(f.group, "xhigh");
  await expect(f.control).toHaveAttribute("data-state", "explicit");
  const model = f.settings.getByLabel("本次输入模型", { exact: true });
  await model.selectOption("deepseek-route");
  await expect(f.group).toHaveAttribute("data-efforts", "none,low,high,max");
  await expect(f.control).toHaveAttribute("data-state", "explicit");
  await expect(f.control.locator(".composer-reasoning-value")).toHaveText("高");
  await expect(f.group.getByRole("radio", { name: "高", exact: true })).toBeChecked();
  await chooseReasoning(f.group, "max");
  await model.selectOption("unknown-route");
  await expect(f.group).toHaveAttribute(
    "data-efforts",
    "none,low,medium,high,max",
  );
  await expect(f.group.getByRole("radio", { name: "最高", exact: true })).toBeChecked();
  await expect(f.input).toHaveValue(f.draft);
  expect(f.writes).toEqual([]);
});

test("模型和推理标签统一纯文字、同轴同字号，键盘焦点可见且不发送消息", async ({
  page,
}, info) => {
  const f = await prepare(page);
  await chooseReasoning(f.group, "max");
  for (const [width, appearance] of [
    [1440, "dark"],
    [390, "light"],
  ] as const) {
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width, height: width === 390 ? 700 : 960 });
    await page.evaluate((appearance) => {
      document.documentElement.dataset.appearance = appearance;
      document.querySelector<HTMLElement>(".app")!.dataset.appearance =
        appearance;
    }, appearance);
    await openInput(page);
    await openComposerSettings(page);
    await expect(
      f.settings.locator(
        ".composer-model-selector > svg, .composer-reasoning-heading > svg",
      ),
    ).toHaveCount(0);
    const geometry = await f.settings.evaluate((element) => {
      const model = element.querySelector<HTMLElement>(
        ".composer-model-selector > span",
      )!;
      const effort = element.querySelector<HTMLElement>(
        ".composer-reasoning-heading > span:first-child",
      )!;
      const modelBounds = model.getBoundingClientRect();
      const effortBounds = effort.getBoundingClientRect();
      const modelStyle = getComputedStyle(model);
      const effortStyle = getComputedStyle(effort);
      return {
        modelLeft: modelBounds.left,
        effortLeft: effortBounds.left,
        modelFont: modelStyle.fontSize,
        effortFont: effortStyle.fontSize,
        modelWeight: modelStyle.fontWeight,
        effortWeight: effortStyle.fontWeight,
        modelBottom: modelBounds.bottom,
        effortTop: effortBounds.top,
      };
    });
    expect(
      Math.abs(geometry.modelLeft - geometry.effortLeft),
    ).toBeLessThanOrEqual(1);
    expect(geometry.modelFont).toBe("13px");
    expect(geometry.effortFont).toBe(geometry.modelFont);
    expect(geometry.effortWeight).toBe(geometry.modelWeight);
    expect(geometry.effortTop).toBeGreaterThan(geometry.modelBottom);
    await f.settings.getByLabel("本次输入模型", { exact: true }).focus();
    await page.keyboard.press("Tab");
    const activeRadio = f.group.getByRole("radio", { name: "最高", exact: true });
    await expect(activeRadio).toBeFocused();
    await expect(activeRadio.locator("..")).toHaveCSS("outline-style", "solid");
    await page.screenshot({
      path: info.outputPath(`aligned-settings-${appearance}-${width}.png`),
      fullPage: true,
    });
  }
  await expect(f.input).toHaveValue(f.draft);
  expect(f.writes).toEqual([]);
});

test("亮暗四主题下分段块扁平无底线且呈阶梯色深尾迹，对比度清晰", async ({
  page,
}, info) => {
  const f = await prepare(page, (route) =>
    route.fulfill({
      json: {
        ...catalog,
        options: [
          {
            ...catalog.options[0],
            supported_reasoning_efforts: [
              "none",
              "low",
              "medium",
              "high",
              "xhigh",
              "max",
            ],
          },
        ],
        reasoning: {
          current: "high",
          levels: ["none", "low", "medium", "high", "xhigh", "max"],
        },
      },
    }),
  );
  await chooseReasoning(f.group, "high");
  await expect(f.group.locator(".composer-reasoning-segment-meter")).toHaveCount(0);
  for (const appearance of ["light", "dark"] as const) {
    for (const accent of ["cyan", "iris", "coral", "mono"] as const) {
      await page.evaluate(
        ({ accent, appearance }) => {
          document.documentElement.dataset.appearance = appearance;
          const app = document.querySelector<HTMLElement>(".app")!;
          app.dataset.appearance = appearance;
          app.dataset.accent = accent;
        },
        { accent, appearance },
      );
      // Blur focus before sampling colors and wait until color transitions settle.
      await f.settings.getByLabel("本次输入模型", { exact: true }).focus();
      await expect(
        f.group.locator('.composer-reasoning-segment[data-level="high"]'),
      ).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      const segments = await f.group
        .locator(".composer-reasoning-segment")
        .evaluateAll((nodes) =>
          nodes.map((node) => {
            const label = node.querySelector(".composer-reasoning-segment-label")!;
            return {
              level: (node as HTMLElement).dataset.level,
              selected: (node as HTMLElement).dataset.selected === "true",
              trail: (node as HTMLElement).dataset.trail === "true",
              height: node.getBoundingClientRect().height,
              color: getComputedStyle(label).color,
              bg: getComputedStyle(node).backgroundColor,
            };
          }),
        );
      expect(segments).toHaveLength(6);
      for (const segment of segments) {
        expect(segment.height).toBeLessThanOrEqual(30);
      }
      expect(segments.find((s) => s.level === "none")?.trail).toBe(false);
      expect(segments.find((s) => s.level === "low")?.trail).toBe(true);
      expect(segments.find((s) => s.level === "medium")?.trail).toBe(true);
      expect(segments.find((s) => s.level === "high")?.selected).toBe(true);
      expect(segments.find((s) => s.level === "xhigh")?.trail).toBe(false);
      expect(segments.find((s) => s.level === "max")?.trail).toBe(false);
      const lowTrail = segments.find((s) => s.level === "low")!;
      const mediumTrail = segments.find((s) => s.level === "medium")!;
      const highSelected = segments.find((s) => s.level === "high")!;
      const maxIdle = segments.find((s) => s.level === "max")!;
      expect(maxIdle.bg).toBe("rgba(0, 0, 0, 0)");
      expect(mediumTrail.bg).not.toBe(maxIdle.bg);
      expect(highSelected.bg).not.toBe(mediumTrail.bg);
      expect(mediumTrail.bg).not.toBe(lowTrail.bg);
      if (accent === "cyan") {
        await page.screenshot({
          path: info.outputPath(`segments-${appearance}-high.png`),
          fullPage: true,
        });
      }
    }
  }
  await expect(f.input).toHaveValue(f.draft);
  expect(f.writes).toEqual([]);
});

test("初始即选中 Runtime 当前具体档位（无默认字样），可切到关闭并跨刷新保留", async ({
  page,
}) => {
  const f = await prepare(page, (route) =>
    route.fulfill({
      json: { ...catalog, reasoning: { ...catalog.reasoning, current: "low" } },
    }),
  );
  const summary = page.locator(
    ".composer-settings-trigger .composer-settings-effort",
  );
  await expect(f.control.locator(".composer-reasoning-value")).toHaveText("低");
  await expect(summary).toHaveText("低");
  await expect(
    f.group.getByRole("radio", { name: "默认", exact: true }),
  ).toHaveCount(0);
  await expect(
    f.settings.getByRole("button", { name: "恢复默认推理强度" }),
  ).toHaveCount(0);
  await chooseReasoning(f.group, "none");
  await expect(f.control.locator(".composer-reasoning-value")).toHaveText("关闭");
  await expect(summary).toHaveText("关闭");
  await f.input.fill("");
  await page.reload();
  await openInput(page);
  await expect(summary).toHaveText("关闭");
  await openComposerSettings(page);
  await expect(
    page
      .getByLabel("本次输入推理强度", { exact: true })
      .getByRole("radio", { name: "关闭", exact: true }),
  ).toBeChecked();
  expect(f.writes).toEqual([]);
});

test("gpt-6.3-astra 展示极高（xhigh）等五档且无默认和关闭选项", async ({
  page,
}) => {
  const f = await prepare(page, (route) =>
    route.fulfill({
      json: {
        current: "gpt-6.3-astra",
        options: [
          {
            id: "gpt-6.3-astra",
            label: "gpt-6.3-astra",
            physical_models: ["gpt-6.3-astra"],
            supported_reasoning_efforts: [
              "low",
              "medium",
              "high",
              "xhigh",
              "max",
            ],
          },
        ],
        reasoning: {
          current: "high",
          levels: ["none", "low", "medium", "high", "xhigh", "max"],
        },
      },
    }),
  );
  await expect(f.group).toHaveAttribute(
    "data-efforts",
    "low,medium,high,xhigh,max",
  );
  await expect(
    f.group.getByRole("radio", { name: "默认", exact: true }),
  ).toHaveCount(0);
  await expect(
    f.group.getByRole("radio", { name: "关闭", exact: true }),
  ).toHaveCount(0);
  await expect(
    f.group.getByRole("radio", { name: "极高", exact: true }),
  ).toBeVisible();
  await chooseReasoning(f.group, "xhigh");
  await expect(f.control.locator(".composer-reasoning-value")).toHaveText(
    "极高",
  );
  await expect(f.input).toHaveValue(f.draft);
  expect(f.writes).toEqual([]);
});

test("分段块支持点击与键盘方向键切换，不包含重置按钮且保留草稿", async ({
  page,
}) => {
  const f = await prepare(page);
  await expect(f.group).toBeEnabled();
  expect((await f.group.boundingBox())!.width).toBeGreaterThan(200);
  await expect(f.group.getByRole("radio")).toHaveCount(5);
  await expect(f.group).toHaveAttribute(
    "data-efforts",
    "none,low,medium,high,max",
  );
  await expect(f.control).toHaveAttribute("data-state", "explicit");
  await expect(f.control.locator(".composer-reasoning-value")).toHaveText("高");
  await expect(f.control.locator("select")).toHaveCount(0);
  await chooseReasoning(f.group, "none");
  await expect(f.control.locator(".composer-reasoning-value")).toHaveText("关闭");
  const offRadio = f.group.getByRole("radio", { name: "关闭", exact: true });
  await offRadio.focus();
  await offRadio.press("ArrowRight");
  await expect(f.group.getByRole("radio", { name: "低", exact: true })).toBeChecked();
  await f.group.getByRole("radio", { name: "低", exact: true }).press("ArrowRight");
  await expect(f.group.getByRole("radio", { name: "中", exact: true })).toBeChecked();
  await f.group.getByRole("radio", { name: "中", exact: true }).press("ArrowRight");
  await expect(f.group.getByRole("radio", { name: "高", exact: true })).toBeChecked();
  await f.group.getByRole("radio", { name: "高", exact: true }).press("ArrowLeft");
  await expect(f.group.getByRole("radio", { name: "中", exact: true })).toBeChecked();
  await expect(f.input).toHaveValue(f.draft);
  expect(f.writes).toEqual([]);
});

test("档位按所选模型声明，零档位不可调且列表刷新后自动贴近夹紧", async ({
  page,
}) => {
  const models: ModelCatalog = {
    ...catalog,
    options: [
      {
        id: "reasoning-route",
        label: "TEST 两档模型",
        supported_reasoning_efforts: ["high", "low"],
      },
      {
        id: "automatic",
        label: "TEST 自动模型",
        supported_reasoning_efforts: [],
      },
      {
        id: "single",
        label: "TEST 单档模型",
        supported_reasoning_efforts: ["medium"],
      },
    ],
  };
  const f = await prepare(page, (route) => route.fulfill({ json: models }));
  await expect(f.group).toHaveAttribute("data-efforts", "low,high");
  await expect(f.group.getByRole("radio")).toHaveCount(2);
  await chooseReasoning(f.group, "high");
  await f.settings
    .getByLabel("本次输入模型", { exact: true })
    .selectOption("automatic");
  await expect(f.control).toHaveAttribute("data-state", "unavailable");
  await expect(f.group).toHaveAttribute("data-efforts", "");
  await expect(f.group.getByRole("radio")).toHaveCount(0);
  await expect(f.group).toBeDisabled();
  await expect(f.control.locator(".composer-reasoning-value")).toHaveText(
    "不可调",
  );
  await expect(
    f.control.getByText("当前模型不支持调节思考强度", { exact: true }),
  ).toBeVisible();
  await f.settings
    .getByLabel("本次输入模型", { exact: true })
    .selectOption("single");
  await expect(f.group).toBeEnabled();
  await expect(f.group).toHaveAttribute("data-efforts", "medium");
  await expect(f.group.getByRole("radio")).toHaveCount(1);
  await expect(
    f.group.getByRole("radio", { name: "中", exact: true }),
  ).toBeChecked();
  models.options[2]!.supported_reasoning_efforts = ["max"];
  await page.evaluate(() =>
    window.dispatchEvent(new Event("morphz:models-changed")),
  );
  await expect(f.group).toHaveAttribute("data-efforts", "max");
  await expect(f.control).toHaveAttribute("data-state", "explicit");
  await expect(
    f.group.getByRole("radio", { name: "最高", exact: true }),
  ).toBeChecked();
  await expect(f.input).toHaveValue(f.draft);
  expect(f.writes).toEqual([]);
});

test("加载、失败、旧服务与未声明模型能力分别保留，重试不丢草稿", async ({
  page,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  let requests = 0;
  let legacy = true;
  const f = await prepare(page, async (route) => {
    if (++requests === 1) {
      await gate;
      await route.fulfill({
        status: 503,
        json: { message: "TEST 模型目录读取失败" },
      });
      return;
    }
    await route.fulfill({
      json: {
        current: "reasoning-route",
        options: [
          {
            id: "reasoning-route",
            label: "TEST 能力未声明模型",
            supported_reasoning_efforts: null,
          },
        ],
        ...(!legacy
          ? { reasoning: { current: null, levels: ["low", "high"] } }
          : {}),
      },
    });
  });
  try {
    await expect(f.control).toHaveAttribute("title", "正在读取模型设置…");
    await expect(f.group).toBeDisabled();
    release();
    await expect(f.control).toHaveAttribute(
      "title",
      "暂时无法读取模型设置，请重试。",
    );
    await expect(f.group).toBeDisabled();
    await f.settings.getByRole("button", { name: "重试", exact: true }).click();
    await expect(
      f.settings.getByLabel("本次输入模型", { exact: true }),
    ).toBeFocused();
    await expect(f.control).toHaveAttribute(
      "title",
      "当前运行服务不支持思考强度设置。",
    );
    await expect(f.group).toBeDisabled();
    legacy = false;
    await page.evaluate(() =>
      window.dispatchEvent(new Event("morphz:models-changed")),
    );
    await expect(f.group).toHaveAttribute("data-efforts", "low,high");
    await expect(f.group).toBeEnabled();
    await expect(f.control).toHaveAttribute(
      "title",
      "用于后续新输入，不改变已提交工作；档位按所选模型能力提供。",
    );
    await expect(f.input).toHaveValue(f.draft);
    expect(f.writes).toEqual([]);
  } finally {
    release();
  }
});

test("390px 与 200% 下强度分段块不溢出，键盘焦点可见且调节不关闭菜单", async ({
  page,
}, info) => {
  const f = await prepare(page);
  await expect(f.group).toBeEnabled();
  for (const [width, zoom] of [
    [390, 1],
    [1440, 2],
  ]) {
    await page.keyboard.press("Escape");
    await page.setViewportSize({
      width: width!,
      height: zoom === 2 ? 960 : 540,
    });
    await page.evaluate((scale) => {
      document.documentElement.style.zoom = String(scale);
    }, zoom);
    await openInput(page);
    await openComposerSettings(page);
    await expect(f.group).toBeInViewport();
    const geometry = await f.control.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const segments = element
        .querySelector(".composer-reasoning-segments")!
        .getBoundingClientRect();
      const heading = element
        .querySelector(".composer-reasoning-heading")!
        .getBoundingClientRect();
      const output = element.querySelector(".composer-reasoning-value")!;
      const outputRect = output.getBoundingClientRect();
      return {
        left: rect.left,
        right: rect.right,
        overflow: element.scrollWidth > element.clientWidth + 1,
        segmentsTop: segments.top,
        headingBottom: heading.bottom,
        outputFont: getComputedStyle(output).fontSize,
        segmentsWidth: segments.width,
        headingRight: heading.right,
        outputRight: outputRect.right,
      };
    });
    expect(geometry.left).toBeGreaterThanOrEqual(0);
    expect(geometry.right).toBeLessThanOrEqual(width!);
    expect(geometry.overflow).toBe(false);
    expect(geometry.segmentsWidth).toBeGreaterThan(200);
    expect(geometry.segmentsTop).toBeGreaterThanOrEqual(geometry.headingBottom);
    expect(Number.parseFloat(geometry.outputFont)).toBe(12);
    await chooseReasoning(f.group, "max");
    await expect(f.settings).toBeVisible();
    await expect(f.input).toHaveValue(f.draft);
    await f.settings.screenshot({
      path: info.outputPath(`reasoning-${width}-zoom-${zoom}.png`),
    });
  }
  expect(f.writes).toEqual([]);
});

test.describe("触控执行设置", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 700 } });
  test("四主题亮暗下模型和强度仍分组，分段块触控目标完整", async ({
    page,
  }, info) => {
    const f = await prepare(page);
    await chooseReasoning(f.group, "max");
    await expect(
      f.settings.getByLabel("本次输入模型", { exact: true }),
    ).toHaveCSS("font-size", "16px");
    for (const control of [
      f.settings.locator(".composer-model-selector"),
      f.group.locator(".composer-reasoning-segment").first(),
    ]) {
      const height = (await control.boundingBox())!.height;
      expect(Math.round(height * 100) / 100).toBeGreaterThanOrEqual(44);
    }
    for (const accent of ["cyan", "iris", "coral", "mono"] as const) {
      for (const appearance of ["light", "dark"] as const) {
        await page.evaluate(
          ({ accent, appearance }) => {
            document.documentElement.dataset.appearance = appearance;
            const app = document.querySelector<HTMLElement>(".app")!;
            app.dataset.appearance = appearance;
            app.dataset.accent = accent;
          },
          { accent, appearance },
        );
        await page.screenshot({
          path: info.outputPath(
            `full-touch-settings-${accent}-${appearance}.png`,
          ),
        });
      }
    }
    await expect(f.input).toHaveValue(f.draft);
    expect(f.writes).toEqual([]);
  });
});
