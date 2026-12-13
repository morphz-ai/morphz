import assert from "node:assert/strict";
import test from "node:test";
import { basename, join, resolve } from "node:path";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { currentAppCSSImports } from "./fixtures/current-app-css.js";
import { mountedAppAssets } from "./fixtures/mounted-app-assets.js";
import { automaticTestBrowser } from "../scripts/test-capabilities.mjs";
import { browserRoutePreference } from "../apps/web/src/ComposerBrowserPreference.js";

test("跨会话只采用已选配置唯一在线的授权节点，原节点仍存在则优先保留", (t) => {
  const data = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const routes = browserRoutePreference("TEST", "principal");
  const original = {
    name: "Edge · Mac",
    id: "browser-edge-" + "1".repeat(64),
    browserProfileId: "browser-profile-" + "b".repeat(64),
    status: "online",
  };
  const next = { ...original, id: "browser-edge-" + "2".repeat(64) };
  const other = { ...next, id: "browser-edge-" + "3".repeat(64) };
  const resolve = (targets: (typeof next)[]) =>
    routes.resolve(original.id, targets);
  assert.equal(resolve([next]), original.id);
  routes.remember(original);
  assert.equal(resolve([next]), next.id);
  assert.equal(
    browserRoutePreference("TEST", "principal").resolve(original.id, [next]),
    next.id,
  );
  assert.equal(
    browserRoutePreference("other", "principal").resolve(original.id, [next]),
    original.id,
  );
  assert.equal(
    browserRoutePreference("TEST", "other").resolve(original.id, [next]),
    original.id,
  );
  assert.equal(resolve([next, other]), original.id);
  assert.equal(resolve([{ ...next, status: "offline" }]), original.id);
  assert.equal(
    resolve([
      { ...next, browserProfileId: "browser-profile-" + "c".repeat(64) },
    ]),
    original.id,
  );
  assert.equal(
    resolve([{ ...original, status: "offline" }, next]),
    original.id,
  );
  assert.equal(routes.resolve("target-default", [next]), "target-default");
  assert.equal(routes.resolve("@browser", [next]), "@browser");
});

// Production target picker + transport, with controlled session snapshots.
// No browser profile, host connection, or model required.
test(
  "连接或断开扩展只更新原节点的能力，保留选中状态和草稿",
  { timeout: 60_000 },
  async (t) => {
    const bundle = await build({
      stdin: {
        contents: `
        ${currentAppCSSImports()}
        import { createRoot } from "react-dom/client";
        import { useState } from "react";
        import { ComposerExecutionSettings } from "./apps/web/src/ComposerExecutionSettings";
        import { ComposerActionBar } from "./apps/web/src/ComposerActionBar";
        const id="browser-edge-"+"b".repeat(64);
        const scope={projectId:"TEST", conversationId:"TEST"};
        const state=window.fixture={reads:0,connected:false,hold:false};
        window.morphzDesktop={application:{
          cancel(){},
          async invoke({method}){
            if(method==="models")return {ok:true,value:{current:"TEST",options:[{id:"TEST",label:"TEST"}]}};
            if(method!=="session-permissions.read")throw Error(method);
            state.reads++;
            const browser={id,name:"Edge · Mac",kind:"edge_node",status:"online",workspaceRoot:"/workspace",canRename:true,
              capabilities:state.connected?["read","run_program","browser_use"]:["read","run_program"]};
            const targets=[
              ...(state.bound?[browser]:[]),
              {id:"target-default",name:"Mac",kind:"in_process_local",status:"online",capabilities:["browser_use"]},
              {...browser,id:"browser-edge-"+"c".repeat(64),name:"Chrome · Mac",status:"offline",capabilities:["browser_use"]},
            ];
            if(state.hold){state.hold=false;await new Promise(done=>state.release=()=>done());}
            return {ok:true,value:{
              scope:{...scope,kind:"global"},runtimeSessionId:"TEST",permissionMode:"request_approval",
              sandboxMode:"workspace-write",reviewer:"user",source:"runtime",canUpdate:true,readOnlyReason:null,
              fingerprint:"f".repeat(64),targets,
              workspace:{targetId:id,targetName:browser.name,ready:true,reason:null,workspaceRoot:"/workspace"}
            }};
          }
        }};
        function Fixture(){
          const [bound,bind]=useState(false);
          state.bind=()=>{state.bound=true;bind(true);};
          const picker=<ComposerExecutionSettings browserAvailable currentBrowser={{brand:"Edge",name:"Edge · Mac",nickname:""}}
            currentBrowserTargetId={bound?id:undefined} sessionScope={scope} sessionIdentity="TEST"
            model="TEST" onModelChange={()=>{}} onReasoningChange={()=>{}} onAddExecutionNode={()=>{}}/>;
          return <main className="app" style={{display:"grid",placeContent:"end center",paddingBottom:"16px"}}>
            <div className="exchange-panel" style={{width:"min(520px, 92vw)"}}>
              <div className="composer">
                <textarea aria-label="草稿" defaultValue="保留这份草稿"/>
                <ComposerActionBar settings={picker} />
              </div>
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
      outfile: resolve("picker.js"),
      plugins: [mountedAppAssets()],
    });
    const env = await automaticTestBrowser();
    const browser = await chromium.launch({
      executablePath: env.MORPHZ_TEST_BROWSER_EXECUTABLE || undefined,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 800, height: 520 },
    });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.context().route("**/*", (route) => {
      const path = basename(new URL(route.request().url()).pathname);
      const file = bundle.outputFiles.find(
        (item) => basename(item.path) === path,
      );
      if (!file)
        return route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: path
            ? "<title>扩展</title>"
            : '<!doctype html><link rel="stylesheet" href="/picker.css"><div id="root"></div><script type="module" src="/picker.js"></script>',
        });
      return route.fulfill({
        contentType: path.endsWith(".js")
          ? "text/javascript"
          : path.endsWith(".css")
            ? "text/css"
            : "image/png",
        body: Buffer.from(file.contents),
      });
    });
    const captures = process.env.MORPHZ_PICKER_SCREENSHOTS;
    await page.goto("http://127.0.0.1/");
    const trigger = page.getByRole("button", {
      name: "默认执行节点",
      exact: true,
    });
    const menu = page.getByRole("menu", { name: "执行节点选项" });
    const own = menu.getByRole("menuitemradio", {
      name: "当前浏览器",
      exact: true,
    });
    const guide = menu.getByRole("menuitem", { name: "安装或连接浏览器扩展…" });
    const reads = () =>
      page.evaluate(() => Reflect.get(window, "fixture").reads);
    await expect.poll(reads).toBe(1);
    await expect(trigger).toHaveAttribute("title", "浏览器不可用");
    await page.evaluate(() => Reflect.get(window, "fixture").bind());
    await expect(trigger).toHaveAttribute("title", /当前浏览器 · 仅沙盒/);
    await trigger.press("ArrowDown");
    await expect(own).toHaveAccessibleDescription("仅沙盒 · Edge · Mac");
    await expect(
      menu.getByRole("menuitemradio", { name: "本机" }),
    ).toHaveAccessibleDescription("可控制外置浏览器");
    await expect(
      menu.getByRole("menuitemradio", { name: /Chrome/ }),
    ).not.toContainText("可控制");
    await expect(guide).toBeVisible();
    if (captures)
      await page.screenshot({
        path: join(captures, "sandbox.png"),
        animations: "disabled",
      });
    const opened = page.waitForEvent("popup");
    await guide.click();
    const popup = await opened;
    await expect(popup).toHaveURL("http://127.0.0.1/browser-extension.html");
    await popup.close();
    await trigger.click();
    await expect(own).toHaveAttribute("aria-checked", "true");
    const change = (connected: boolean, hold = false) =>
      page.evaluate(
        ({ connected, hold }) => {
          Object.assign(Reflect.get(window, "fixture"), { connected, hold });
          window.dispatchEvent(new Event("morphz:execution-targets-changed"));
        },
        { connected, hold },
      );
    await change(false, true);
    await page.waitForFunction(() => !!Reflect.get(window, "fixture").release);
    await change(true);
    await expect(own).toHaveAccessibleDescription("可控制网页 · Edge · Mac");
    await page.evaluate(() => Reflect.get(window, "fixture").release());
    await expect(own).toHaveAttribute("aria-checked", "true");
    await expect(own.locator('[data-browser-brand="Edge"]')).toBeVisible();
    await expect(guide).toHaveCount(0);
    const after = await reads();
    await page.emulateMedia({ colorScheme: "dark" });
    if (captures)
      await page.screenshot({
        path: join(captures, "desktop.png"),
        animations: "disabled",
      });
    await page.setViewportSize({ width: 375, height: 600 });
    await expect(menu).toHaveAttribute("data-mobile-sheet", "true");
    await expect(own).toBeInViewport({ ratio: 1 });
    if (captures)
      await page.screenshot({
        path: join(captures, "controlled.png"),
        animations: "disabled",
      });
    assert.equal(await reads(), after);
    await change(false);
    await expect(guide).toBeVisible();
    await expect(own).toHaveAccessibleDescription("仅沙盒 · Edge · Mac");
    await expect(page.getByRole("textbox", { name: "草稿" })).toHaveValue(
      "保留这份草稿",
    );
    assert.deepEqual(errors, []);
  },
);
