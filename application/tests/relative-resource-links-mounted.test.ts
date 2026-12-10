import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import react from "@vitejs/plugin-react";
import { createServer, transformWithOxc } from "vite";
import {
  currentAppCSSImports,
  mountedAppPostcss,
} from "./fixtures/current-app-css.js";

test(
  "relative file labels stay clickable; click resolves the original authorized Session workspace without navigation, replay or remote-path confusion",
  { timeout: 60_000 },
  async (context) => {
    const cacheDir = await mkdtemp(join(tmpdir(), "morphz-relative-links-"));
    const markdown =
      "[打开修复版预览二维码](artifacts/24frames-wechat-header-fix-20261025.jpg)\n\n[越界](../secret.jpg) [协议](javascript:alert%281%29)";
    const source = `
import React from 'react';import {createRoot} from 'react-dom/client';
import {SafeMarkdown} from '/src/SafeMarkdown.tsx';import {initialWorkspace} from '/@fs/${resolve("packages/core/src/model.ts")}';
${currentAppCSSImports()}
const opened=[],reads=[],fileReads=[];let mode='local';const scope={projectId:'TEST-original-project',conversationId:'TEST-original-conversation'};
window.morphzDesktop={application:{cancel(){},async invoke(envelope){
 if(envelope.method==='session-files.read'){
  fileReads.push(structuredClone(envelope.params));
  throw Error('Unexpected write or read '+envelope.method);
 }
 if(envelope.method!=='session-permissions.read')throw Error('Unexpected write or read '+envelope.method);
 reads.push(structuredClone(envelope.params));
 if(mode==='forbidden')return {ok:false,error:{status:403,code:'forbidden',message:'TEST 无权读取原会话'}};
 return {ok:true,value:{scope:{...scope,kind:'conversation',...(mode==='wrong-scope'?{conversationId:'TEST-other'}:{})},runtimeSessionId:'TEST-session',permissionMode:'request_approval',sandboxMode:'workspace-write',reviewer:'user',source:'runtime',canUpdate:false,readOnlyReason:null,fingerprint:'a'.repeat(64),workspace:{targetId:mode==='remote'?'target-ssh':'target-default',targetName:'TEST node',workspaceRoot:'/tmp/TEST execution workspace',ready:true,reason:null}}};
}},async openLocalFile(path){opened.push(path);return {action:'opened'};}};
window.linkFixture={opened,reads,fileReads,mode:value=>mode=value};
createRoot(document.getElementById('root')).render(<main className="app" style={{display:'block',padding:24}}><textarea aria-label="普通草稿" defaultValue="TEST 普通草稿不应改变"/><section className="reply-content" aria-label="原消息"><SafeMarkdown state={initialWorkspace()} onOpen={()=>{throw Error('not a content link')}} resourceScope={scope}>{${JSON.stringify(markdown)}}</SafeMarkdown></section><section aria-label="无执行来源"><SafeMarkdown state={initialWorkspace()} onOpen={()=>{}}>{'[未绑定文件](artifacts/test.jpg)'}</SafeMarkdown></section></main>);
`;
    const server = await createServer({
      configFile: false,
      css: { postcss: mountedAppPostcss() },
      root: resolve("apps/web"),
      cacheDir,
      optimizeDeps: {
        entries: [resolve("apps/web/src/SafeMarkdown.tsx")],
        include: ["react", "react-dom/client", "react/jsx-runtime"],
      },
      plugins: [
        react(),
        {
          name: "relative-resource-fixture",
          resolveId(id) {
            if (id === "/__relative.tsx") return "\0" + id;
          },
          load(id) {
            if (id === "\0/__relative.tsx")
              return transformWithOxc(source, "relative.tsx");
          },
          configureServer(vite) {
            vite.middlewares.use(async (req, res, next) => {
              if (req.url !== "/__relative") return next();
              res.setHeader("Content-Type", "text/html");
              res.end(
                await vite.transformIndexHtml(
                  req.url,
                  '<!doctype html><html><head><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/__relative.tsx"></script></body></html>',
                ),
              );
            });
          },
        },
      ],
      server: { host: "127.0.0.1", port: 0, fs: { allow: [resolve(".")] } },
    });
    context.after(async () => {
      await server.close();
      await rm(cacheDir, { recursive: true, force: true });
    });
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address !== "string");
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.MORPHZ_TEST_BROWSER_EXECUTABLE || undefined,
    });
    context.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1000, height: 700 },
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${address.port}/__relative`);
    const body = page.getByRole("region", { name: "原消息" });
    const link = body.getByRole("button", {
      name: "打开修复版预览二维码",
      exact: true,
    });
    await expect(link).toBeVisible();
    assert.equal(
      await link.evaluate((el) => getComputedStyle(el).textDecorationLine),
      "underline",
    );
    assert.deepEqual(
      await page.evaluate(() => Reflect.get(window, "linkFixture").reads),
      [],
    );
    assert.deepEqual(
      await page.evaluate(() => Reflect.get(window, "linkFixture").opened),
      [],
    );
    const originalURL = page.url();
    await link.click();
    await expect(link).toBeEnabled();
    assert.deepEqual(
      await page.evaluate(() => Reflect.get(window, "linkFixture").opened),
      [
        "/tmp/TEST execution workspace/artifacts/24frames-wechat-header-fix-20261025.jpg",
      ],
    );
    assert.deepEqual(
      await page.evaluate(() => Reflect.get(window, "linkFixture").reads),
      [
        {
          projectId: "TEST-original-project",
          conversationId: "TEST-original-conversation",
        },
      ],
    );
    for (const mode of ["remote", "wrong-scope"]) {
      await page.evaluate(
        (value) => Reflect.get(window, "linkFixture").mode(value),
        mode,
      );
      const beforeFileReads = (
        await page.evaluate(() => Reflect.get(window, "linkFixture").fileReads)
      ).length;
      await link.click();
      const dialog = page.getByRole("dialog", { name: "无法打开文件" });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("读取失败");
      await dialog.getByRole("button", { name: "关闭" }).first().click();
      await expect(dialog).toBeHidden();
      assert.equal(
        (await page.evaluate(() => Reflect.get(window, "linkFixture").opened))
          .length,
        1,
      );
      assert.equal(
        (await page.evaluate(() => Reflect.get(window, "linkFixture").fileReads))
          .length,
        beforeFileReads + 1,
      );
    }
    await page.evaluate(
      (value) => Reflect.get(window, "linkFixture").mode(value),
      "forbidden",
    );
    const beforeForbiddenFileReads = (
      await page.evaluate(() => Reflect.get(window, "linkFixture").fileReads)
    ).length;
    await link.click();
    await expect(body.getByRole("alert")).toBeVisible();
    await expect(body.getByRole("alert")).toContainText("无权读取原会话");
    assert.equal(
      (await page.evaluate(() => Reflect.get(window, "linkFixture").opened))
        .length,
      1,
    );
    assert.equal(
      (await page.evaluate(() => Reflect.get(window, "linkFixture").fileReads))
        .length,
      beforeForbiddenFileReads,
    );
    await page.getByRole("button", { name: "未绑定文件", exact: true }).click();
    await expect(
      page.getByRole("region", { name: "无执行来源" }).getByRole("alert"),
    ).toContainText("缺少原会话");
    assert.equal(
      await body.getByRole("button", { name: "越界", exact: true }).count(),
      0,
    );
    assert.equal(
      await body.getByRole("link", { name: "协议", exact: true }).count(),
      0,
    );
    assert.equal(page.url(), originalURL);
    assert.equal(
      await page.getByLabel("普通草稿").inputValue(),
      "TEST 普通草稿不应改变",
    );
    assert.deepEqual(errors, []);
  },
);

test(
  "desktop cloud mode falls back to remote file read when session-permissions precheck returns 502 or local edge is offline",
  { timeout: 60_000 },
  async (context) => {
    const cacheDir = await mkdtemp(join(tmpdir(), "morphz-cloud-fallback-"));
    const markdown = "/workspace/hello-from-morphz.txt";
    const source = `
import React from 'react';import {createRoot} from 'react-dom/client';
import {SafeMarkdown} from '/src/SafeMarkdown.tsx';import {initialWorkspace} from '/@fs/${resolve("packages/core/src/model.ts")}';
${currentAppCSSImports()}
const localOpened=[],remoteOpened=[],fileReads=[];
let edgeState='managed_online',permStatus=502;
const scope={projectId:'TEST-cloud-project',conversationId:'TEST-cloud-conversation'};
window.morphzDesktop={
 cloud:{async state(){return {mode:'cloud',edge:{state:edgeState,targetId:edgeState==='managed_online'?'target-mac':null}};}},
 application:{cancel(){},async invoke(envelope){
  if(envelope.method==='session-permissions.read'){
   if(permStatus===502)return {ok:false,error:{status:502,code:'bad_gateway',message:'请求失败。'}};
   if(permStatus===403)return {ok:false,error:{status:403,code:'forbidden',message:'无权读取'}};
   throw Error('unexpected permStatus '+permStatus);
  }
  if(envelope.method==='session-files.read'){
   fileReads.push(structuredClone(envelope.params));
   return {ok:true,value:{name:'hello-from-morphz.txt',resolvedPath:'/workspace/hello-from-morphz.txt',targetId:'target-sandbox',targetName:'Cloud Sandbox',sha256:'abc123',sizeBytes:5,mediaType:'text/plain',bytes:new Uint8Array([104,101,108,108,111])}};
  }
  throw Error('Unexpected method '+envelope.method);
 }},
 async openLocalFile(path){localOpened.push(path);return {action:'opened'};},
 async openRemoteFile(payload){remoteOpened.push({name:payload.name,mediaType:payload.mediaType});return {action:'opened'};}
};
window.cloudFixture={localOpened,remoteOpened,fileReads,setScenario:(edge,status)=>{edgeState=edge;permStatus=status;}};
createRoot(document.getElementById('root')).render(<main className="app" style={{display:'block',padding:24}}><section className="reply-content" aria-label="云端消息"><SafeMarkdown state={initialWorkspace()} onOpen={()=>{}} resourceScope={scope}>{${JSON.stringify(markdown)}}</SafeMarkdown></section></main>);
`;
    const server = await createServer({
      configFile: false,
      css: { postcss: mountedAppPostcss() },
      root: resolve("apps/web"),
      cacheDir,
      optimizeDeps: {
        entries: [resolve("apps/web/src/SafeMarkdown.tsx")],
        include: ["react", "react-dom/client", "react/jsx-runtime"],
      },
      plugins: [
        react(),
        {
          name: "cloud-fallback-fixture",
          resolveId(id) {
            if (id === "/__cloud_fallback.tsx") return "\0" + id;
          },
          load(id) {
            if (id === "\0/__cloud_fallback.tsx")
              return transformWithOxc(source, "cloud-fallback.tsx");
          },
          configureServer(vite) {
            vite.middlewares.use(async (req, res, next) => {
              if (req.url !== "/__cloud_fallback") return next();
              res.setHeader("Content-Type", "text/html");
              res.end(
                await vite.transformIndexHtml(
                  req.url,
                  '<!doctype html><html><head><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/__cloud_fallback.tsx"></script></body></html>',
                ),
              );
            });
          },
        },
      ],
      server: { host: "127.0.0.1", port: 0, fs: { allow: [resolve(".")] } },
    });
    context.after(async () => {
      await server.close();
      await rm(cacheDir, { recursive: true, force: true });
    });
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address !== "string");
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.MORPHZ_TEST_BROWSER_EXECUTABLE || undefined,
    });
    context.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1000, height: 700 },
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${address.port}/__cloud_fallback`);

    const region = page.getByRole("region", { name: "云端消息" });
    const link = region.getByRole("button", {
      name: "/workspace/hello-from-morphz.txt",
      exact: true,
    });
    await expect(link).toBeVisible();

    // 场景 A: 在线 Edge + session-permissions.read 返回 502，应静默降级至远程读取而不显示内联“请求失败。”
    await link.click();
    await expect(link).toBeEnabled();
    assert.equal(await region.getByRole("alert").count(), 0);
    const snapA = await page.evaluate(() => ({
      localOpened: Reflect.get(window, "cloudFixture").localOpened,
      remoteOpened: Reflect.get(window, "cloudFixture").remoteOpened,
      fileReads: Reflect.get(window, "cloudFixture").fileReads,
    }));
    assert.deepEqual(snapA.localOpened, []);
    assert.equal(snapA.fileReads.length, 1);
    assert.equal(snapA.fileReads[0].path, "/workspace/hello-from-morphz.txt");
    assert.equal("targetId" in snapA.fileReads[0], false);
    assert.deepEqual(snapA.remoteOpened, [
      { name: "hello-from-morphz.txt", mediaType: "text/plain" },
    ]);

    // 场景 B: 本地 Edge 离线 + session-permissions.read 返回 403，跳过阻塞式本地资格预检并直接走远程读取
    await page.evaluate(() =>
      Reflect.get(window, "cloudFixture").setScenario("offline", 403),
    );
    await link.click();
    await expect(link).toBeEnabled();
    assert.equal(await region.getByRole("alert").count(), 0);
    const snapB = await page.evaluate(() => ({
      localOpened: Reflect.get(window, "cloudFixture").localOpened,
      remoteOpened: Reflect.get(window, "cloudFixture").remoteOpened,
      fileReads: Reflect.get(window, "cloudFixture").fileReads,
    }));
    assert.deepEqual(snapB.localOpened, []);
    assert.equal(snapB.fileReads.length, 2);
    assert.equal(snapB.remoteOpened.length, 2);
    assert.deepEqual(errors, []);
  },
);
