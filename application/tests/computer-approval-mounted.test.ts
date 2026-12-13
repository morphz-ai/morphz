import assert from "node:assert/strict";
import test from "node:test";
import { basename, join, resolve } from "node:path";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { currentAppCSSImports } from "./fixtures/current-app-css.js";
import { mountedAppAssets } from "./fixtures/mounted-app-assets.js";
import { automaticTestBrowser } from "../scripts/test-capabilities.mjs";

test(
  "电脑操作审批不抢焦点，按次、应用与单窗口只读分别明确确认",
  { timeout: 60_000 },
  async (t) => {
    const bundle = await build({
      stdin: {
        contents: `
        ${currentAppCSSImports()}
        import { createRoot } from "react-dom/client";
        import { useState } from "react";
        import { ApprovalCard } from "./apps/web/src/ApprovalCard";
        const screen = window.fixture = { submitted: [] };
        const client = { refresh(){}, approvalSubmitted(){ return false }, async controlExecution({ action }){
          screen.submitted.push(action);
        }};
        function Fixture(){
          const [mode, set] = useState("pending_auto");
          screen.set = set;
          const id="101-7837-172929-3489";
          const operation=(mode==="unidentified"||mode==="old"?"focus":mode)+":"+id;
          const requested={network:false, read_roots:[], write_roots:[], secret_env:[]};
          const lease_offer={principal_id:"TEST-human",agent_id:"TEST-agent",target_id:"TEST-node",
            session_id:"TEST-session",thread_id:"TEST-thread",scope:"thread",scope_id:"TEST-thread",
            requested,policy_digest:"TEST-digest",duration_secs:3600,capability:"computer_use:"+operation,
            capabilities:[mode==="observe"?"computer_use:observe:"+id:"computer_use:app_interaction:7837-172929-3489"]};
          const approval = { status:mode==="pending_auto"?mode:"pending_human", requested_at:"2026-10-25T06:04:21Z",
            fingerprint: mode[0].repeat(64), request:{approval_id:mode,session_id:"TEST-session",thread_id:"TEST-thread",
              context_id:"TEST-context", requested, lease_offer,
              justification: mode==="unidentified" ? "将窗口切到前台 — 核对刚才选中的联系人。"
                : mode==="old" ? "computer_use focus:"+id+" — 切换到窗口 "+id+" 核对联系人。"
                : (mode==="observe"?"查看窗口":mode==="observe_control"?"查看窗口并请求操作应用":"将窗口切到前台")+" · 微信 — 核对刚才选中的联系人。",
              action:{kind:"tool_operation",tool:"computer_use",operation,target:null}
            }};
          return <main className="app" style={{display:"grid",placeContent:"center"}}>
            <div style={{width:"min(540px, 94vw)"}}>
              <textarea aria-label="草稿" defaultValue="未发送的内容" />
              <ApprovalCard key={mode} client={client} available entry={{approval,scope:{projectId:"TEST",threadId:"TEST-thread"}}}/>
            </div>
          </main>;
        }
        createRoot(document.querySelector("#root")).render(<Fixture/>);
      `,
        loader: "tsx",
        resolveDir: resolve("."),
      },
      bundle: true,
      format: "esm",
      jsx: "automatic",
      write: false,
      outfile: resolve("approval.js"),
      plugins: [mountedAppAssets()],
    });
    const env = await automaticTestBrowser();
    const browser = await chromium.launch({
      executablePath: env.MORPHZ_TEST_BROWSER_EXECUTABLE || undefined,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 840, height: 740 },
    });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", (route) => {
      const path = basename(new URL(route.request().url()).pathname);
      const file = bundle.outputFiles.find((f) => basename(f.path) === path);
      return route.fulfill(
        file
          ? {
              contentType: path.endsWith(".css")
                ? "text/css"
                : path.endsWith(".js")
                  ? "text/javascript"
                  : "image/png",
              body: Buffer.from(file.contents),
            }
          : {
              contentType: "text/html; charset=utf-8",
              body: '<!doctype html><link rel="stylesheet" href="/approval.css"><div id="root"></div><script type="module" src="/approval.js"></script>',
            },
      );
    });
    await page.goto("http://127.0.0.1/");
    const input = page.getByRole("textbox");
    const card = page.locator(".execution-approval");
    const scope = page.getByRole("button", { name: "本任务内允许" });
    const set = (mode: string) =>
      page.evaluate((m) => Reflect.get(window, "fixture").set(m), mode);
    const calls = () =>
      page.evaluate(() => Reflect.get(window, "fixture").submitted);
    await input.focus();
    await expect(card).toHaveCount(0);
    await set("focus");
    await expect(scope).toBeVisible();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("未发送的内容");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const visible = await card.innerText();
    for (const value of [
      "微信",
      "将窗口切到前台",
      "核对刚才选中的联系人",
      "1 小时",
      "双击",
      "右键",
      "显示菜单",
      "快捷键需另行授权",
    ])
      assert.ok(visible.includes(value), value);
    assert.doesNotMatch(visible, /TEST-|101-7837|computer_use/);
    await expect(card.locator("details pre")).toContainText(
      "101-7837-172929-3489",
    );
    const captures = process.env.MORPHZ_APPROVAL_SCREENSHOTS;
    for (const width of [840, 320]) {
      await page.setViewportSize({ width, height: 740 });
      assert.equal(
        await card.evaluate((e) => e.scrollWidth <= e.clientWidth),
        true,
      );
      await expect(scope).toBeInViewport();
      if (captures)
        await card.screenshot({
          path: join(captures, "approval-" + width + ".png"),
        });
    }
    await scope.click();
    assert.equal((await calls())[0].type, "allow-thread");
    assert.equal((await calls())[0].appInteraction, true);
    await set("observe");
    await expect(card).toContainText("只能查看这个窗口");
    await scope.click();
    assert.equal((await calls())[1].appInteraction, false);
    await set("observe_control");
    await expect(card).toContainText("查看窗口并请求操作应用");
    await page.getByRole("button", { name: "仅允许这一次" }).click();
    assert.equal((await calls())[2].type, "allow-once");
    assert.equal("appInteraction" in (await calls())[2], false);
    for (const mode of ["unidentified", "old"]) {
      await set(mode);
      await expect(card).toHaveAttribute("data-approval-id", mode);
      await expect(card).toContainText("应用名称暂不可用，仅可批准本次操作");
      await expect(scope).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "更多授权范围" }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "仅允许这一次" }),
      ).toBeEnabled();
      await expect(page.getByRole("button", { name: "拒绝" })).toBeEnabled();
      assert.doesNotMatch(await card.innerText(), /101-7837|computer_use|窗口\s*该窗口/);
      if (mode === "old") await expect(card).toContainText("切换到该窗口核对联系人");
      if (captures)
        await card.screenshot({
          path: join(captures, "approval-" + mode + ".png"),
        });
    }
    await set("focus");
    await expect(scope).toBeVisible();
    assert.deepEqual(errors, []);
  },
);
