import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sendSessionFile } from "../apps/service/src/session-file-downloads.js";
import { createHash } from "node:crypto";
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
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
import {SafeMarkdown} from '/src/SafeMarkdown.tsx';import {initialWorkspace} from '/@fs/${resolve("packages/core/src/model.ts")}';
${currentAppCSSImports()}
const menus=[],downloads=[],reveals=[],opened=[],reads=[],fileReads=[],received=[],pickerReads=[],cancelled=[];let mode='local';const scope={projectId:'TEST-original-project',conversationId:'TEST-original-conversation'};
let pendingTargets;
window.morphzDesktop={application:{cancel(id){cancelled.push(id);},async invoke(envelope){
 if(envelope.method==='session-files.read'){
  fileReads.push(structuredClone(envelope.params));
 }
 if(envelope.method==='session-files.read' && envelope.params.threadId){
  if(envelope.params.targetId && envelope.params.targetId!=='TEST-original-node'){
   return {ok:false,error:{status:403,code:'forbidden',message:'指定的执行节点与原始线程不一致。'}};
  }
  return {ok:true,value:{name:'original.jpg',resolvedPath:'/fixture/original.jpg',mediaType:'image/jpeg',sha256:'a'.repeat(64),sizeBytes:1,targetId:'TEST-original-node',targetName:'Original',bytes:new Uint8Array([42])}};
 }
 if(envelope.method==='session-files.read'){
  return {ok:false,error:{status:403,code:'forbidden',message:'TEST 无权在原执行节点打开文件'}};
 }
 if(envelope.method!=='session-permissions.read')throw Error('Unexpected write or read '+envelope.method);
 if(envelope.params.projectId==='TEST-picker'){
  pickerReads.push({id:envelope.id,scope:structuredClone(envelope.params)});
  return new Promise(resolve=>{pendingTargets=()=>resolve({ok:true,value:{scope:{...envelope.params,kind:'conversation'},runtimeSessionId:'TEST-picker-session',permissionMode:'request_approval',sandboxMode:'workspace-write',reviewer:'user',source:'runtime',canUpdate:false,readOnlyReason:null,fingerprint:'a'.repeat(64),workspace:{targetId:null,targetName:null,workspaceRoot:null,ready:false,reason:null},targets:[{id:'TEST-other-node',name:'TEST 旧上下文节点',status:'online'}]}});});
 }
 reads.push(structuredClone(envelope.params));
 if(mode==='forbidden')return {ok:false,error:{status:403,code:'forbidden',message:'TEST 无权读取原会话'}};
 return {ok:true,value:{scope:{...scope,kind:'conversation',...(mode==='wrong-scope'?{conversationId:'TEST-other'}:{})},runtimeSessionId:'TEST-session',permissionMode:'request_approval',sandboxMode:'workspace-write',reviewer:'user',source:'runtime',canUpdate:false,readOnlyReason:null,fingerprint:'a'.repeat(64),workspace:{targetId:mode==='remote'?'target-ssh':'target-default',targetName:'TEST node',workspaceRoot:'/tmp/TEST execution workspace',ready:true,reason:null}}};
},async openSessionFile(envelope,intent){
 if(intent==='reveal'){reveals.push(envelope.params);return {ok:true,value:{action:'revealed'}};}
 if(intent==='download'){
  downloads.push(envelope.params);
  if(mode==='broken-download')return {ok:false,error:{status:503,code:'unavailable',message:'TEST 下载中断'}};
  return {ok:true,value:{action:'saved'}};
 }
 const result=await window.morphzDesktop.application.invoke(envelope);
 if(!result.ok)return result;
 if(envelope.params.path==='artifacts/cinema.html'){
  const bytes=new TextEncoder().encode('<!doctype html><title>海风放映室</title><script>throw Error("must not execute")</script>');
  return {ok:true,value:{action:'preview',file:{...result.value,name:'cinema.html',mediaType:'text/html',resolvedPath:'/TEST/Long workspace path/screens/cinema.html',targetName:'Default local execution environment',bytes,sizeBytes:bytes.length}}};
 }
 const file=result.value;received.push({name:file.name,bytes:[...file.bytes]});return {ok:true,value:{action:'opened'}};
}},macOS:true,async fileLinkMenu(link){
 menus.push(link);
 return mode==='dismiss'?null:mode==='local'&&link.threadId?'reveal':'download';
},async openLocalFile(path,reveal){if(reveal){reveals.push(path);return {action:'revealed'};}opened.push(path);return {action:'opened'};}};
window.linkFixture={menus,downloads,reveals,opened,reads,fileReads,received,pickerReads,cancelled,finishTargets:()=>pendingTargets(),mode:value=>mode=value};
function Picker(){
 const [conversationId,setConversationId]=useState('TEST-old');
 window.linkFixture.switchScope=()=>setConversationId('TEST-new');
 return <section aria-label="切换会话的预览"><SafeMarkdown state={initialWorkspace()} onOpen={()=>{}} resourceScope={{projectId:'TEST-picker',conversationId}}>{'[打开指定节点文件](morphz://file/TEST-remote?path=artifacts%2Fa.txt)'}</SafeMarkdown></section>;
}
createRoot(document.getElementById('root')).render(<main className="app" style={{display:'block',padding:24}}><textarea aria-label="普通草稿" defaultValue="TEST 普通草稿不应改变"/><section className="reply-content" aria-label="原消息"><SafeMarkdown state={initialWorkspace()} onOpen={()=>{throw Error('not a content link')}} resourceScope={scope}>{${JSON.stringify(markdown)}}</SafeMarkdown></section><section aria-label="无执行来源"><SafeMarkdown state={initialWorkspace()} onOpen={()=>{}}>{'[未绑定文件](artifacts/test.jpg)'}</SafeMarkdown></section><section aria-label="历史来源"><SafeMarkdown state={initialWorkspace()} onOpen={()=>{}} resourceScope={{...scope,threadId:'TEST-original-thread',rootTurnId:'TEST-original-root'}}>{${JSON.stringify(
      [
        "[历史文件](artifacts/original.jpg)",
        "[远端网页](artifacts/cinema.html)",
        "[历史指定原节点](morphz://file/TEST-original-node?path=artifacts%2Foriginal.jpg)",
        "[历史指定其他节点](morphz://file/target-default?path=artifacts%2Foriginal.jpg)",
      ].join("\n\n"),
    )}}</SafeMarkdown></section><Picker/></main>);
`;
    const ticket = "b".repeat(64);
    const videoSize = 33 * 1024 * 1024 + 17;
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
              if (req.url === "/api/session-files/download/" + ticket) {
                const block = Buffer.alloc(128 * 1024, 37);
                const digest = createHash("sha256");
                for (let n = videoSize; n > 0; n -= block.length)
                  digest.update(block.subarray(0, n));
                let remaining = videoSize;
                await sendSessionFile(res, {
                  kind: "stream",
                  name: "TEST.mp4",
                  resolvedPath: "TEST.mp4",
                  targetName: "Edge",
                  targetId: "TEST-original-node",
                  mediaType: "video/mp4",
                  sizeBytes: videoSize,
                  sha256: digest.digest("hex"),
                  body: new ReadableStream({
                    pull(controller) {
                      if (!remaining) return controller.close();
                      const part = block.subarray(0, remaining);
                      remaining -= part.length;
                      controller.enqueue(part);
                    },
                  }),
                });
                return;
              }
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
    // Hosted macOS stalled on the HTML download with full Chrome for
    // Testing. Use Playwright's pinned headless shell for this fixture
    // there; keep local and custom browser selections unchanged.
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    const useHeadlessShell =
      process.env.GITHUB_ACTIONS === "true" &&
      process.platform === "darwin" &&
      executable === chromium.executablePath();
    const browser = await chromium.launch({
      headless: true,
      executablePath: useHeadlessShell ? undefined : executable || undefined,
    });
    context.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1000, height: 700 },
      acceptDownloads: true,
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
      const error = body.getByRole("dialog", { name: "无法打开文件" });
      await expect(error).toContainText("TEST 无权在原执行节点打开文件");
      await error.getByRole("button", { name: "关闭" }).last().click();
      await expect(error).toHaveCount(0);
      assert.equal(
        (await page.evaluate(() => Reflect.get(window, "linkFixture").opened))
          .length,
        1,
      );
      assert.equal(
        (
          await page.evaluate(
            () => Reflect.get(window, "linkFixture").fileReads,
          )
        ).length,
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
    await page.evaluate(() => Reflect.get(window, "linkFixture").mode("local"));
    const history = page.getByRole("button", { name: "历史文件", exact: true });
    const beforeHistory = await page.evaluate(() => {
      const { reads, fileReads, opened, received } = Reflect.get(
        window,
        "linkFixture",
      );
      return {
        reads: reads.length,
        opened: opened.length,
        fileReads,
        received,
      };
    });
    assert.equal(beforeHistory.fileReads.length, 2);
    assert.deepEqual(beforeHistory.received, []);
    await history.click();
    await expect
      .poll(() =>
        page.evaluate(() => Reflect.get(window, "linkFixture").received),
      )
      .toEqual([{ name: "original.jpg", bytes: [42] }]);
    assert.deepEqual(
      await page.evaluate(() => {
        const { reads, fileReads, opened } = Reflect.get(window, "linkFixture");
        return { reads: reads.length, opened: opened.length, fileReads };
      }),
      {
        reads: beforeHistory.reads,
        opened: beforeHistory.opened,
        fileReads: [
          ...beforeHistory.fileReads,
          {
            projectId: "TEST-original-project",
            conversationId: "TEST-original-conversation",
            threadId: "TEST-original-thread",
            rootTurnId: "TEST-original-root",
            path: "artifacts/original.jpg",
          },
        ],
      },
    );
    await page
      .getByRole("button", { name: "历史指定原节点", exact: true })
      .click();
    await expect
      .poll(() =>
        page.evaluate(() => Reflect.get(window, "linkFixture").received.length),
      )
      .toBe(2);
    await page
      .getByRole("button", { name: "历史指定其他节点", exact: true })
      .click();
    const wrongNode = page.getByRole("dialog", { name: "无法打开文件" });
    await expect(wrongNode).toContainText("指定的执行节点与原始线程不一致");
    await expect(wrongNode.getByRole("combobox")).toHaveCount(0);
    await wrongNode.getByRole("button", { name: "关闭" }).last().click();
    await expect(wrongNode).toHaveCount(0);
    const afterHistory = await page.evaluate(() => {
      const { reads, fileReads, opened, received } = Reflect.get(
        window,
        "linkFixture",
      );
      return {
        reads: reads.length,
        fileReads,
        opened: opened.length,
        received: received.length,
      };
    });
    assert.equal(
      afterHistory.reads,
      beforeHistory.reads,
      "historical previews do not load the current workspace",
    );
    assert.equal(
      afterHistory.opened,
      beforeHistory.opened,
      "never attempt an unqualified local open",
    );
    assert.equal(afterHistory.received, 2);
    assert.deepEqual(
      afterHistory.fileReads
        .slice(-2)
        .map((item: Record<string, unknown>) => [
          item.threadId,
          item.rootTurnId,
          item.targetId,
        ]),
      [
        ["TEST-original-thread", "TEST-original-root", "TEST-original-node"],
        ["TEST-original-thread", "TEST-original-root", "target-default"],
      ],
    );
    await page.getByRole("button", { name: "远端网页", exact: true }).click();
    const preview = page.getByRole("dialog", { name: "cinema.html" });
    await expect(preview).toContainText("海风放映室");
    for (const width of [1000, 390]) {
      await page.setViewportSize({ width, height: 720 });
      const title = preview.getByText("cinema.html", { exact: true });
      await expect(title).toBeVisible();
      assert.ok(
        await title.evaluate((node) => node.scrollWidth <= node.clientWidth),
      );
    }
    // A download has no page navigation to finish. Arm its own completion
    // signal before the real click, and verify both the bytes and the page.
    const downloads: string[] = [];
    page.on("download", (file) => downloads.push(file.suggestedFilename()));
    const [saved] = await Promise.all([
      page.waitForEvent("download", { timeout: 6000 }),
      preview.getByRole("button", { name: "下载文件" }).click({
        noWaitAfter: true,
      }),
    ]);
    assert.equal(saved.suggestedFilename(), "cinema.html");
    assert.equal(await saved.failure(), null);
    assert.equal(
      await readFile(await saved.path(), "utf8"),
      '<!doctype html><title>海风放映室</title><script>throw Error("must not execute")</script>',
    );
    assert.equal(page.url(), originalURL);
    assert.deepEqual(downloads, ["cinema.html"]);
    await expect(preview).toBeVisible();
    await preview.getByRole("button", { name: "关闭" }).first().click();
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.getByRole("button", { name: "未绑定文件", exact: true }).click();
    await expect(
      page.getByRole("region", { name: "无执行来源" }).getByRole("alert"),
    ).toContainText("缺少原会话");
    const pickerLink = page.getByRole("button", { name: "打开指定节点文件" });
    assert.deepEqual(
      await page.evaluate(() => Reflect.get(window, "linkFixture").pickerReads),
      [],
    );
    await pickerLink.click();
    const picking = page.getByRole("dialog", { name: "无法打开文件" });
    await expect(picking).toBeVisible();
    const [pendingPicker] = await page.evaluate(
      () => Reflect.get(window, "linkFixture").pickerReads,
    );
    assert.equal(pendingPicker.scope.conversationId, "TEST-old");
    await page.evaluate(() => Reflect.get(window, "linkFixture").switchScope());
    await expect(picking).toHaveCount(0);
    assert.equal(
      await page.evaluate(
        (id) => Reflect.get(window, "linkFixture").cancelled.includes(id),
        pendingPicker.id,
      ),
      true,
    );
    await page.evaluate(() =>
      Reflect.get(window, "linkFixture").finishTargets(),
    );
    await pickerLink.click();
    await expect(picking).toBeVisible();
    await expect(picking.getByText("TEST 旧上下文节点")).toHaveCount(0);
    assert.deepEqual(
      await page.evaluate(() =>
        Reflect.get(window, "linkFixture").pickerReads.map(
          (entry: { scope: { conversationId: string } }) =>
            entry.scope.conversationId,
        ),
      ),
      ["TEST-old", "TEST-new"],
    );
    await picking.getByRole("button", { name: "关闭" }).last().click();
    await expect(picking).toHaveCount(0);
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
    await page.evaluate(() =>
      Reflect.get(window, "linkFixture").mode("dismiss"),
    );
    const opensBeforeMenu = await page.evaluate(() => {
      const { opened, fileReads, received } = Reflect.get(
        window,
        "linkFixture",
      );
      return { opened, fileReads, received };
    });
    await history.click({ button: "right" });
    await expect(history).toBeEnabled();
    assert.deepEqual(
      await page.evaluate(() => Reflect.get(window, "linkFixture").reveals),
      [],
    );
    await page.evaluate(() => Reflect.get(window, "linkFixture").mode("local"));
    await history.click({ button: "right" });
    await expect(history).toBeEnabled();
    const sourceFile = {
      projectId: "TEST-original-project",
      conversationId: "TEST-original-conversation",
      threadId: "TEST-original-thread",
      rootTurnId: "TEST-original-root",
      path: "artifacts/original.jpg",
    };
    assert.deepEqual(
      await page.evaluate(() => Reflect.get(window, "linkFixture").menus),
      [sourceFile, sourceFile],
    );
    await page.evaluate(() =>
      Reflect.get(window, "linkFixture").mode("broken-download"),
    );
    await history.click({ button: "right" });
    const failedDownload = page.getByRole("dialog", { name: "无法打开文件" });
    await expect(failedDownload).toContainText("TEST 下载中断");
    await page.evaluate(() =>
      Reflect.get(window, "linkFixture").mode("remote"),
    );
    await failedDownload.getByRole("button", { name: "重试" }).click();
    await expect(failedDownload).toHaveCount(0);
    await link.click({ button: "right" });
    await expect(link).toBeEnabled();
    assert.deepEqual(
      await page.evaluate(() => Reflect.get(window, "linkFixture").downloads),
      [
        sourceFile,
        sourceFile,
        {
          projectId: sourceFile.projectId,
          conversationId: sourceFile.conversationId,
          path: "artifacts/24frames-wechat-header-fix-20261025.jpg",
        },
      ],
    );
    assert.deepEqual(
      await page.evaluate(() => Reflect.get(window, "linkFixture").reveals),
      [sourceFile],
    );
    assert.deepEqual(
      await page.evaluate(() => {
        const { opened, fileReads, received } = Reflect.get(
          window,
          "linkFixture",
        );
        return { opened, fileReads, received };
      }),
      opensBeforeMenu,
    );
    await expect(body.getByRole("alert")).toHaveCount(0);
    // The browser hands an opaque ticket to its download manager, without a Blob.
    await page.evaluate(() => {
      delete window.morphzDesktop;
    });
    await page.route("**/api/session-files/read", async (route) => {
      assert.equal(route.request().postDataJSON().delivery, "browser");
      await route.fulfill({
        status: 202,
        headers: { "X-Morphz-Download-Ticket": ticket },
      });
    });
    const [downloaded] = await Promise.all([
      page.waitForEvent("download", { timeout: 6000 }),
      history.click({ noWaitAfter: true }),
    ]);
    assert.equal(downloaded.suggestedFilename(), "TEST.mp4");
    assert.equal(await downloaded.failure(), null);
    assert.equal((await stat(await downloaded.path())).size, videoSize);
    assert.deepEqual(downloads, ["cinema.html", "TEST.mp4"]);
    assert.equal(page.url(), originalURL);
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
 },async openSessionFile(envelope){
   const result=await window.morphzDesktop.application.invoke(envelope);
   if(!result.ok)return result;
   const payload=result.value;remoteOpened.push({name:payload.name,mediaType:payload.mediaType});return {ok:true,value:{action:'opened'}};
 }},
 async openLocalFile(path){localOpened.push(path);return {action:'opened'};}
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
