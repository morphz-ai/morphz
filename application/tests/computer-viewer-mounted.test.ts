import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { chromium } from "@playwright/test";
import { build } from "esbuild";
import type { ComputerRequest } from "../packages/core/src/computer-use.js";

const executablePath = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
const browserGate = {
  skip: existsSync(executablePath || chromium.executablePath())
    ? false
    : "set MORPHZ_TEST_BROWSER_EXECUTABLE or install Playwright Chromium",
};
// Include the real utility layer and production light-dark() transform for
// the pop-out. A standalone component sheet misses both cascade boundaries.
async function pictureStyles() {
  const [{ build: compile }, { default: tailwind }] = await Promise.all([
    import("vite"),
    import("@tailwindcss/postcss"),
  ]);
  const result = await compile({
    configFile: false,
    publicDir: false,
    logLevel: "silent",
    css: { postcss: { plugins: [tailwind()] } },
    build: {
      write: false,
      rolldownOptions: {
        input: ["app", "shell"].map((name) =>
          resolve("apps/web/src/styles/" + name + ".css"),
        ),
      },
    },
  });
  const output = Array.isArray(result) ? result[0] : result;
  assert.ok(output && "output" in output);
  return ["app", "shell"]
    .map((name) => {
      const styles = output.output.find(
        (f) =>
          f.fileName.endsWith(".css") && f.fileName.includes("/" + name + "-"),
      );
      assert.ok(styles?.type === "asset");
      return typeof styles.source === "string"
        ? styles.source
        : new TextDecoder().decode(styles.source);
    })
    .join("\n");
}
async function mount(t: TestContext, productionStyles = false) {
  const bundle = await build({
    stdin: {
      contents: `
      import { createRoot } from "react-dom/client";
      import { ComputerStage, showComputer } from "./apps/web/src/ComputerView.tsx";
      import { ComputerViewButton } from "./apps/web/src/features/execution/ComputerViewButton.tsx";
      import "./apps/web/src/styles/tokens.css";
      import "./apps/web/src/styles/computer-view.css";
      const canvas=document.createElement("canvas");
      canvas.width=160;canvas.height=100;
      window.showSource=(n)=>showComputer({jobId:"job"+n,target:"Mac · "+n,thread:"thread"+n,
        scope:{projectId:"p",artifactId:null,threadId:"thread"+n}});
      const jpeg=canvas.toDataURL("image/jpeg").split(",")[1];
      Object.defineProperty(window,"documentPictureInPicture",{value:undefined});
      window.morphzDesktop={application:{async invoke(r){
        if(r.method!=="execution.computer"||r.identityGeneration!=="fixture") throw Error("unexpected operation");
        const reply=await window.invoke(r.params);
        if(reply.delivered)document.body.dataset.delivered=r.params.command.input.action;
        if(reply.live)document.body.dataset["views"+r.params.viewer]=String(Number(document.body.dataset["views"+r.params.viewer]??0)+1);
        return {ok:true,value:reply.live ? {...reply,jpeg} : reply};
      }}};
      const group={id:"t",depth:0,thread:{id:"t",lifecycle:"open",
        executionTarget:{id:"mac",name:"Mac Studio",kind:"edge_node"}},
        jobs:[{id:"j",session_id:"s",context_id:"ctx",target_id:"mac",thread_id:"t",tool_name:"computer_use",computer_action:"observe",computer_surface:"a".repeat(64),created_at:"2026-12-13T00:00:00Z",status:"succeeded"}]};
      const scope={projectId:"p",artifactId:null,threadId:"t"};
      const root=createRoot(document.body.appendChild(document.createElement("div")));
      let accent = "cyan";
      window.setAccent = (name) => {accent=name;render()};
      const render=(client)=>root.render(
        <>
          <ComputerViewButton group={group} scope={scope} disabled={false}/>
          <ComputerViewButton group={{...group,jobs:[{...group.jobs[0],status:"waiting_approval"}]}} scope={scope} disabled={false}/>
          <ComputerViewButton group={{...group,thread:{...group.thread,lifecycle:"completed"}}} scope={scope} disabled={false}/>
          <ComputerStage identity="fixture" client={client} accent={accent}/>
        </>
      );
      render();
      window.nextView=(n)=>render({online:true,workspaceChangeRevision:n,executionSnapshot:async()=>({
        jobs:[{...group.jobs[0],id:"job"+n,tool_name:n===2?"browser_use":"computer_use",
          computer_action:n===2?"tab":"observe",computer_surface:(n===2?"b":"a").repeat(64),
          created_at:"2026-12-13T00:00:0"+n+"Z"}]
      })});
    `,
      resolveDir: resolve("."),
      loader: "tsx",
    },
    bundle: true,
    jsx: "automatic",
    write: false,
    outfile: "computer-test.js",
  });
  const browser = await chromium.launch({
    headless: true,
    executablePath: executablePath || undefined,
    args: ["--disable-gpu"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1030, height: 800 },
  });
  const calls: ComputerRequest[] = [];
  const key = "a".repeat(32),
    epoch = "b".repeat(32),
    viewer = "c".repeat(32);
  page.setDefaultTimeout(6000);
  let frameId = 0;
  let menu = false;
  let active = true;
  let editing = true;
  await page.exposeFunction("invoke", (r: ComputerRequest) => {
    calls.push(r);
    if (r.action === "open")
      return {
        viewer: r.jobId === "j" ? viewer : r.jobId.slice(3).padStart(32, "0"),
      };
    if (r.action === "close") return {};
    const c = r.command;
    if (c.action === "take") return { epoch, key, controller: "human" };
    if (c.action === "pause") return { epoch, controller: "paused" };
    if (c.action === "hand_back") return { epoch, controller: "agent" };
    if (c.action === "input") {
      menu = c.input.action === "right_click";
      if (c.input.action === "focus") active = true;
      return { delivered: true };
    }
    if (c.action === "view")
      return {
        controller: c.key === key ? "human" : "agent",
        epoch,
        live: true,
        foreground: c.key ? active : undefined,
        text_input: c.key ? editing : undefined,
        menu:
          menu && c.key
            ? [
                { index: 0, title: "拷贝", enabled: true },
                { index: 1, title: "粘贴", enabled: false },
              ]
            : undefined,
        width: 160,
        height: 100,
        pointer: c.key ? undefined : { x: 0.25, y: 0.5, element: false },
        frame: c.key ? (++frameId).toString(16).padStart(32, "0") : undefined,
        source: {
          app: "TextEdit",
          window: "mac",
          title:
            r.viewer === viewer ? "测试文档" : "工作文稿 " + Number(r.viewer),
        },
      };
    throw Error("unexpected delivery");
  });
  await page.route("https://workspace.invalid/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><meta charset="utf-8"><body></body>',
    }),
  );
  await page.goto("https://workspace.invalid/");
  await page.addStyleTag({
    content: productionStyles
      ? await pictureStyles()
      : bundle.outputFiles.find((f) => f.path.endsWith(".css"))!.text,
  });
  await page.addScriptTag({
    content: bundle.outputFiles.find((f) => f.path.endsWith(".js"))!.text,
  });
  const button = page.getByRole("button", { name: "查看电脑画面" });
  await button.waitFor();
  const stage = page.getByRole("complementary", { name: "电脑画面" });
  const inputs = () =>
    calls.flatMap((r) =>
      r.action === "send" && r.command.action === "input"
        ? [r.command.input]
        : [],
    );
  return {
    page,
    stage,
    button,
    calls,
    inputs,
    edit: (value: boolean) => {
      editing = value;
    },
    blur: () => {
      active = false;
    },
    open: (n: number) =>
      page.evaluate(
        (n) =>
          (window as unknown as { showSource: (n: number) => void }).showSource(
            n,
          ),
        n,
      ),
  };
}
for (const detached of [false, true]) {
  test(
    `four live accents leave the pointer, controller and draft unchanged (${detached ? "detached" : "inline"})`,
    browserGate,
    async (t) => {
      const { button, page, calls, inputs, edit } = await mount(t, detached);
      await page.evaluate(() => {
        document.documentElement.dataset.appearance = "light";
      });
      edit(false);
      if (detached)
        await page.evaluate(
          'window.morphzDesktop.armComputerPicture = async () => "test-picture"',
        );
      const host = detached
        ? page.waitForEvent("popup")
        : Promise.resolve(page);
      await button.click();
      const viewer = await host;
      const stage = viewer.locator(".computer-stage");
      const change = async (accent: string) => {
        await page.evaluate(
          (name) =>
            (
              window as unknown as { setAccent: (name: string) => void }
            ).setAccent(name),
          accent,
        );
        await viewer
          .locator('.computer-stage[data-accent="' + accent + '"]')
          .waitFor();
      };
      const control = stage.locator(".computer-handoff");
      const dot = stage.locator(".computer-state i");
      const pointer = stage.locator(".computer-pointer");
      const text = stage.getByRole("textbox");
      await pointer.waitFor();
      const identity = await pointer.evaluate(
        (el) => getComputedStyle(el).color,
      );
      const closeInk = await stage
        .locator("header button")
        .last()
        .evaluate((el) => getComputedStyle(el).color);
      assert.ok(
        closeInk
          .match(/\d+/g)
          ?.slice(0, 3)
          .every((n) => Number(n) > 180),
        closeInk,
      );
      const accents = new Map<string, string>();
      for (const name of ["cyan", "iris", "coral", "mono"]) {
        await change(name);
        const color = await control.evaluate(
          (el) => getComputedStyle(el).backgroundColor,
        );
        accents.set(name, color);
        assert.equal(
          await pointer.evaluate((el) => getComputedStyle(el).color),
          identity,
        );
        assert.equal(
          await dot.evaluate((el) => getComputedStyle(el).color),
          identity,
        );
      }
      assert.equal(new Set(accents.values()).size, 4);
      await control.click();
      await stage.getByText("由我控制").waitFor();
      await stage.getByRole("button", { name: "全选" }).waitFor();
      assert.equal(await text.count(), 0);
      edit(true);
      await text.fill("保留未发送的文字");
      for (const [name, color] of accents) {
        await change(name);
        assert.equal(await text.inputValue(), "保留未发送的文字");
        assert.equal(
          await text.evaluate((el) => getComputedStyle(el).caretColor),
          color,
        );
        assert.equal(
          await text.evaluate((el) => getComputedStyle(el).outlineColor),
          color,
        );
        assert.equal(
          await dot.evaluate((el) => getComputedStyle(el).color),
          identity,
        );
      }
      edit(false);
      await text.waitFor({ state: "detached" });
      await stage.getByRole("button", { name: "交还" }).click();
      await pointer.waitFor();
      assert.equal(await text.count(), 0);
      assert.deepEqual(inputs(), []);
      assert.equal(calls.filter((r) => r.action === "open").length, 1);
      assert.ok(!calls.some((r) => r.action === "close"));
    },
  );
}

test(
  "one live picture fills the surface, reveals its actions and leaves takeover coordinates unobstructed",
  browserGate,
  async (t) => {
    const { page, stage, button } = await mount(t);
    await button.click();
    await stage.locator("img").waitFor();
    await page.mouse.move(2, 2);
    const chrome = (opacity: string) =>
      page.waitForFunction((value) => {
        const bars = document.querySelectorAll(
          ".computer-tile :is(header,footer)",
        );
        return (
          bars.length === 2 &&
          Array.from(bars).every((el) => getComputedStyle(el).opacity === value)
        );
      }, opacity);
    await chrome("0");
    const bounds = (await stage.boundingBox())!;
    const picture = stage.locator(".computer-pixels");
    assert.deepEqual(await picture.boundingBox(), bounds);
    assert.equal(bounds.width / bounds.height, 1.6);
    await picture.hover();
    await chrome("1");
    await page.mouse.move(2, 2);
    await chrome("0");
    await page.keyboard.press("Tab");
    await stage.getByRole("button", { name: "接管" }).focus();
    await chrome("1");
    await page.keyboard.press("Enter");
    await stage.getByRole("textbox").waitFor();
    for (const width of [1030, 375]) {
      await page.setViewportSize({ width, height: 760 });
      const rect = (await picture.boundingBox())!;
      const top = (await stage.locator("header").boundingBox())!;
      assert.ok(top.y + top.height <= rect.y);
      for (const el of ["form", "footer"]) {
        const bar = (await stage.locator(el).boundingBox())!;
        assert.ok(rect.y + rect.height <= bar.y);
      }
    }
  },
);
test(
  "the live execution entry mounts on demand, moves clear of content, and pauses on close",
  browserGate,
  async (t) => {
    const { button, page, calls } = await mount(t);
    await button.waitFor();
    assert.equal(await button.count(), 1);
    assert.equal(calls.length, 0);
    await button.click();
    await page.getByText("由 Agent 控制").waitFor();
    assert.equal(calls[0]?.action, "open");
    const stage = page.getByRole("complementary", { name: "电脑画面" });
    const before = (await stage.boundingBox())!;
    const heading = (await page.getByText("测试文档").boundingBox())!;
    await page.mouse.move(heading.x + 7, heading.y + 8);
    await page.mouse.down();
    await page.mouse.move(heading.x - 128, heading.y - 105, { steps: 4 });
    await page.mouse.up();
    const after = (await stage.boundingBox())!;
    assert.ok(after.x < before.x - 100 && after.y < before.y - 100);
    await page.getByRole("button", { name: "接管" }).click();
    await page.getByText("由我控制").waitFor();
    await page.setViewportSize({ width: 375, height: 700 });
    await page.waitForFunction(() => {
      const r = document
        .querySelector(".computer-stage")!
        .getBoundingClientRect();
      return (
        r.left >= 0 &&
        r.right <= window.innerWidth &&
        r.top >= 0 &&
        r.bottom <= window.innerHeight
      );
    });
    await page.getByRole("button", { name: "关闭并暂停控制" }).click();
    await stage.waitFor({ state: "detached" });
    await page.waitForTimeout(340);
    const events = calls.map((c) =>
      c.action === "send" ? c.command.action : c.action,
    );
    assert.deepEqual(events.slice(-2), ["pause", "close"]);
    assert.equal(events.includes("hand_back"), false);
    assert.equal(events.includes("input"), false);
  },
);

test(
  "native gestures dispatch once to the acknowledged controller, and never from watch mode",
  browserGate,
  async (t) => {
    const { stage, page, button, inputs, blur } = await mount(t);
    const delivered = (action: string) =>
      page.waitForFunction(
        (action) => document.body.dataset.delivered === action,
        action,
      );
    await button.click();
    const image = stage.locator("img");
    await image.dblclick();
    assert.equal(inputs().length, 0);
    blur();
    await stage.getByRole("button", { name: "接管" }).click();
    await stage.getByRole("button", { name: "切到前台" }).click();
    await stage.getByRole("textbox").waitFor();
    await image.evaluate((el: HTMLImageElement) => el.decode());
    await image.dblclick();
    await delivered("double_click");
    await image.click({ button: "right" });
    const menu = stage.getByRole("group", { name: "窗口菜单" });
    await menu.waitFor();
    assert.equal(
      await menu.getByRole("button", { name: "粘贴" }).isDisabled(),
      true,
    );
    await menu.getByRole("button", { name: "拷贝" }).click();
    await menu.waitFor({ state: "detached" });
    const box = (await image.boundingBox())!;
    const x = box.x + box.width / 2,
      y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 60, y + 35, { steps: 5 });
    await page.mouse.up();
    await delivered("drag");
    await image.focus();
    await page.keyboard.press("Meta+Shift+z");
    await delivered("shortcut");
    await page.mouse.move(x + 10, y + 10);
    await page.mouse.wheel(80, 0);
    await delivered("horizontal_scroll");
    await page.mouse.click(x, y, { delay: 600 });
    await delivered("long_press");
    await page.mouse.click(x, y);
    await delivered("click");
    await page.mouse.move(x + 20, y + 20);
    await delivered("hover");
    assert.deepEqual(
      inputs().map((i) => i.action),
      [
        "focus",
        "double_click",
        "right_click",
        "menu_item",
        "drag",
        "shortcut",
        "horizontal_scroll",
        "long_press",
        "click",
        "hover",
      ],
    );
    assert.deepEqual(inputs()[3], { action: "menu_item", index: 0 });
    assert.deepEqual(inputs()[5], {
      action: "shortcut",
      key: "z",
      modifiers: ["command", "shift"],
    });
    const drag = inputs()[4];
    assert.ok(
      drag?.action === "drag" && drag.end_x > drag.x && drag.end_y > drag.y,
    );
    const handBack = stage.getByRole("button", { name: "交还" });
    await handBack.waitFor();
    const hb = (await handBack.boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(box.x - 2, box.y - 2);
    await page.mouse.up();
    await page.mouse.click(x, y);
    await page.mouse.click(hb.x + hb.width / 2, hb.y + hb.height / 2);
    await stage.getByText("由 Agent 控制").waitFor();
    await page.waitForTimeout(380);
    assert.equal(
      inputs().length,
      10,
      "outside drag and pending click must not reach the node",
    );
  },
);

test(
  "eight tasks share the stage, hidden views are silent, and reopening a task brings it into view",
  browserGate,
  async (t) => {
    const { page, stage, calls, open } = await mount(t);
    await page.setViewportSize({ width: 1540, height: 900 });
    await page.waitForFunction(
      () =>
        typeof (window as { showSource?: unknown }).showSource === "function",
    );
    for (let n = 1; n <= 8; n++) await open(n);
    await stage.getByText("工作文稿 8", { exact: true }).waitFor();
    const tiles = stage.locator(".computer-tile");
    assert.equal(await tiles.count(), 8);
    assert.equal(await stage.getByText(/请先关闭一个/).count(), 0);
    await page.setViewportSize({ width: 380, height: 580 });
    await open(8);
    await tiles.last().locator("img").waitFor();
    await page.waitForFunction(
      () => !document.querySelector(".computer-tile:first-child img"),
    );
    const views = (n: number) =>
      calls.filter(
        (r) =>
          r.action === "send" &&
          Number(r.viewer) === n &&
          r.command.action === "view",
      ).length;
    const first = views(1),
      last = views(8);
    await page.waitForFunction(
      (last) =>
        Number(document.body.dataset["views" + "8".padStart(32, "0")]) > last,
      last,
    );
    assert.equal(views(1), first);
    assert.ok(views(8) > last);
    await open(1);
    await tiles.first().locator("img").waitFor();
    await page.waitForFunction(
      () => !document.querySelector(".computer-tile:last-child img"),
    );
    assert.equal(await tiles.count(), 8);
    assert.ok(views(1) > first);
    await tiles.first().getByRole("button", { name: "放大画面" }).click();
    await page.waitForFunction(
      () => document.querySelectorAll(".computer-stage img").length === 1,
    );
    assert.equal(await stage.locator("img").count(), 1);
    await tiles.first().getByRole("button", { name: "缩小画面" }).click();
    await tiles.first().locator("img").waitFor();
  },
);

test(
  "fullscreen, local pinch and remote coordinates share exactly the displayed pixels",
  browserGate,
  async (t) => {
    const { button, stage, page, inputs } = await mount(t);
    const touch = await page.context().newCDPSession(page);
    await touch.send("Emulation.setTouchEmulationEnabled", {
      enabled: true,
      maxTouchPoints: 2,
    });
    await button.click();
    const indicator = stage.locator(".computer-pointer");
    await indicator.waitFor();
    const marker = (await indicator.boundingBox())!;
    const initial = (await stage.locator("img").boundingBox())!;
    assert.ok(
      Math.abs(
        marker.x +
          3 -
          initial.x -
          initial.width / 2 +
          0.25 * Math.min(initial.width, 1.6 * initial.height),
      ) < 2,
    );
    await stage.getByRole("button", { name: "全屏查看" }).click();
    await page.waitForFunction(
      () =>
        document.querySelector(".computer-stage")?.clientWidth === innerWidth,
    );
    await stage.getByRole("button", { name: "接管" }).click();
    await page.getByText("由我控制").waitFor();
    await indicator.waitFor({ state: "detached" });
    await stage.getByRole("textbox").waitFor();
    const image = stage.locator("img");
    const r = (await image.boundingBox())!;
    const x = r.x + r.width / 2,
      y = r.y + r.height / 2;
    const fingers = (span: number) => [
      { x: x - span, y, id: 0 },
      { x: x + span, y, id: 1 },
    ];
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: fingers(50),
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: fingers(100),
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await stage.getByRole("button", { name: "还原比例" }).waitFor();
    const z = (await image.boundingBox())!;
    assert.ok(Math.abs(z.width - 2 * r.width) < 5);
    await page.waitForTimeout(310);
    assert.equal(inputs().length, 0);
    await page.mouse.click(x + Math.min(z.width, z.height * 1.6) / 8, y);
    await page.waitForFunction(
      () => document.body.dataset.delivered === "click",
    );
    const first = inputs()[0];
    assert.ok(
      first?.action === "click" &&
        Math.abs(first.x - 0.625) < 0.003 &&
        Math.abs(first.y - 0.5) < 0.003,
    );
    await stage.getByRole("button", { name: "还原比例" }).click();
    assert.ok(Math.abs((await image.boundingBox())!.width - r.width) < 1);
    await stage.getByRole("button", { name: "退出全屏" }).click();
    await page.waitForFunction(
      () =>
        !document.fullscreenElement &&
        document.querySelector(".computer-stage")!.clientWidth < innerWidth,
    );
    assert.equal(inputs().length, 1);
  },
);

test(
  "a single tile follows app and tab changes only after the operator hands back",
  browserGate,
  async (t) => {
    const { button, page, stage, calls } = await mount(t);
    const change = async (n: number) =>
      page.evaluate(
        (value) =>
          (window as unknown as { nextView: (n: number) => void }).nextView(
            value,
          ),
        n,
      );
    await button.click();
    await page.getByText("测试文档").waitFor();
    const before = await stage.boundingBox();
    await stage.getByRole("button", { name: "接管" }).click();
    await stage.getByText("由我控制").waitFor();
    await change(2);
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    assert.equal(calls.filter((c) => c.action === "open").length, 1);
    await stage.getByRole("button", { name: "交还" }).click();
    await page.getByText("工作文稿 2").waitFor();
    await change(3);
    await page.getByText("工作文稿 3").waitFor();
    assert.equal(await stage.locator(".computer-tile").count(), 1);
    assert.deepEqual(await stage.boundingBox(), before);
    assert.deepEqual(
      calls.flatMap((r) => (r.action === "open" ? [r.jobId] : [])),
      ["j", "job2", "job3"],
    );
  },
);
