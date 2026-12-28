import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import react from "@vitejs/plugin-react";
import { chromium, type Browser, type Page } from "@playwright/test";
import {
  createLogger,
  createServer,
  transformWithOxc,
  type ViteDevServer,
} from "vite";
import {
  viewportOriginalGit,
  viewportOriginalSha,
} from "./fixtures/conversation-viewport-mounted.js";

// Complete real Conversation DOM/StrictMode, not a hook wrapper. Presentation
// ports are local deferred Promises; no Host/Runtime/input/model requests.
// Geometry below is a deterministic reading viewport, not visual acceptance.
const fixtureSource = `
import React,{StrictMode,useCallback,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Conversation as CurrentConversation} from '/src/Conversation.tsx';
import {Conversation as HistoricalConversation} from '__VIEWPORT_HISTORY__';
import {initialWorkspace} from '/@fs/${resolve("packages/core/src/model.ts")}';
import {disconnectedRuntime} from '/@fs/${resolve("packages/core/src/conversation.ts")}';
import {viewportInput,viewportReply,viewportQuote,viewportMessages,viewportTime} from '/@fs/${resolve("tests/fixtures/conversation-viewport-mounted.ts")}';
const historical=new URL(location.href).searchParams.get('lane')==='historical';
const Component=historical?HistoricalConversation:CurrentConversation;
const root=createRoot(document.getElementById('root'));
const observers=[]; let serial=0,api,events=[],requests=[],positions,originalPositions,originalNode,originalMessage,controls,visible=true,focused=true;
let geometryReads=0,commitGeometryReads=0;
// A scroll-into-view event may arrive after the explicit page request has
// failed. Hold real native events to exercise that browser ordering exactly.
let holdNativeScroll=false,nativeScrollQueue=[];
document.addEventListener('scroll',event=>{if(holdNativeScroll&&event.isTrusted&&event.target instanceof Element&&event.target.classList.contains('conversation')){event.stopImmediatePropagation();nativeScrollQueue.push(event.target);}},{capture:true});
const scrollHeightDescriptor=Object.getOwnPropertyDescriptor(Element.prototype,'scrollHeight');
Object.defineProperty(Element.prototype,'scrollHeight',{...scrollHeightDescriptor,get(){if(this.classList.contains('conversation'))geometryReads++;return scrollHeightDescriptor.get.call(this);}});
Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>visible?'visible':'hidden'});
Object.defineProperty(document,'hasFocus',{configurable:true,value:()=>focused});
// Keep real before-paint delivery: content growth, not a manually fired mock,
// must drive the current viewport. Manual fireResize still tests size changes.
const NativeResizeObserver=window.ResizeObserver;
window.ResizeObserver=class { constructor(callback){this.callback=callback;this.active=true;this.observer=new NativeResizeObserver(entries=>{if(this.active)this.callback(entries);});observers.push(this);} observe(node){this.observer.observe(node);} disconnect(){this.active=false;this.observer.disconnect();} };
function deferred(kind,label,id){let accept,reject;const promise=new Promise((a,b)=>{accept=a;reject=b;});requests.push({kind,label,id,accept,reject,settled:false});events.push([kind,label,id]);return promise;}
function readEarlier(label,immediate){if(!immediate)return deferred('earlier',label,null);requests.push({kind:'earlier',label,id:null,settled:true});events.push(['earlier',label,null]);return Promise.resolve();}
function Fixture({initial}) {
 const [config,setConfig]=useState({scope:'conversation-A',focus:null,reveal:null,revealFollow:undefined,revealNonce:0,quote:null,earlier:false,immediateEarlier:false,composer:'focus',epoch:0,readEpoch:0,connected:false,streamConnected:false,...initial});
 const [messages,setMessages]=useState(initial.empty?[]:viewportMessages()),[mounted,setMounted]=useState(true),[toolbar,setToolbar]=useState(null),[tick,setTick]=useState(0);
 const state=initialWorkspace(viewportTime); state.inputs=initial.empty?[]:[viewportInput('input-A'),viewportInput('input-B','object-B')];
 const runtime={...disconnectedRuntime,configured:Boolean(config.connected),connected:Boolean(config.connected),messages};
 const label=config.scope+':'+config.epoch;
 const client={boot:{workspace:state,runtime,outputs:[],scriptOutputs:[],localSavedInputIds:[],localInputSubmissions:{},actantId:'human'},online:true,contentCatalog:[],contentVersionTitle:()=>null,
  loadHistoryUntil:id=>deferred('until',label,id),cancelInput:()=>{throw Error('unexpected input control');}};
 const onRead=useCallback(receipts=>events.push(['read',receipts]),[config.readEpoch]);
 const onFocusComposer=()=>{events.push(['composer',label]);if(config.composer==='focus')document.getElementById('composer').focus({preventScroll:true});};
 api={config,messages,run(action,value){if(action==='config')setConfig(c=>({...c,...value}));else if(action==='append')setMessages(m=>[...m,{...viewportReply(value.id,value.text,value.inputId),createdAt:'2026-10-04T01:00:00.000Z',...(value.streaming?{streaming:true}:{}),...(value.kind?{kind:value.kind}:{}),...(value.tool?{tool:value.tool}:{})}]);else if(action==='prepend')setMessages(m=>[{...viewportReply(value.id,value.text,value.inputId),createdAt:'2026-10-03T23:00:00.000Z'},...m]);else if(action==='mount')setMounted(value);else if(action==='tick')setTick(t=>t+1);else throw Error('unknown fixture action '+action);}};
 return <article data-tick={tick}><header ref={setToolbar}/><input id="composer" aria-label="Fixture composer" defaultValue="Unsent draft"/><button id="outside" type="button">Outside control</button><dialog id="modal"><button type="button">Modal control</button></dialog>{mounted&&<Component inputs={state.inputs} state={state} runtime={runtime} messages={messages} streamConnected={Boolean(config.streamConnected)} seenReplies={{}} onRead={onRead} conversationId={config.scope} onRetry={()=>{throw Error('unexpected retry');}} client={client} onOpen={()=>{throw Error('unexpected object open');}} positions={positions} revealInputId={config.reveal} revealFollow={config.revealFollow} revealNonce={config.revealNonce} focusedArtifactId={config.focus??undefined} toolbarTarget={toolbar} onFocusComposer={config.composer==='absent'?undefined:onFocusComposer} quoteReveal={config.quote} onQuoteUnavailable={reason=>events.push(['unavailable',label,reason??null])} hasEarlierHistory={config.earlier} onLoadEarlierHistory={()=>readEarlier(label,config.immediateEarlier)}/>}</article>;
}
function reset(initial={}) {
 holdNativeScroll=false;nativeScrollQueue=[];
 visible=true;focused=true;events=[];requests=[];positions=new Map(initial.seed??[]);originalPositions=positions;
 flushSync(()=>root.render(<StrictMode><Fixture key={++serial} initial={initial}/></StrictMode>));
 originalNode=document.querySelector('.conversation');originalMessage=document.querySelector('[data-message-id="reply-0"]');
}
function run(action,value){const before=geometryReads;flushSync(()=>api.run(action,value));commitGeometryReads=geometryReads-before;}
function report(){const el=document.querySelector('.conversation');return {top:el?.scrollTop??null,height:el?.scrollHeight??null,clientHeight:el?.clientHeight??null,positions:[...positions],sameMap:positions===originalPositions,sameNode:el===originalNode,sameMessage:document.querySelector('[data-message-id="reply-0"]')===originalMessage,events,requests:requests.map(({kind,label,id,settled})=>({kind,label,id,settled})),active:document.activeElement?.id||document.activeElement?.className||document.activeElement?.tagName,away:!!document.querySelector('.conversation-return'),older:document.querySelector('.conversation-load-older')?.textContent,olderDisabled:document.querySelector('.conversation-load-older')?.disabled??null,error:document.querySelector('.conversation-load-error')?.textContent??null,markers:[...document.querySelectorAll('[data-quote-revealed]')].map(n=>n.dataset.messageId),selected:window.getSelection()?.toString(),observerActive:observers.filter(o=>o.active).length,draft:document.getElementById('composer')?.value};}
Object.assign(window,{viewportFixture:{reset,run,report,clear(){events=[];},scroll(top){const el=document.querySelector('.conversation');el.scrollTop=top;el.dispatchEvent(new Event('scroll'));},fireResize(){for(const o of observers)if(o.active)o.callback([]);},height(value){document.querySelector('.conversation').style.height=value+'px';},readGate(kind,value){if(kind==='visible')visible=value;else focused=value;document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('focus'));},quote(id,token,text,createdAt){const message=api.messages.find(m=>m.id===id);const quote=viewportQuote(id,text);if(message)quote.source={...quote.source,inputId:message.inputId,createdAt:message.createdAt};else if(createdAt)quote.source={...quote.source,createdAt};run('config',{quote:{quote,token}});},nonMessageQuote(){const quote={...viewportQuote('reply-2'),source:{kind:'artifact',artifactId:'object-A',revision:1,projectId:'first-project',title:'Artifact'}};run('config',{quote:{quote,token:'artifact-token'}});},settle(index,result,error){const r=requests[index];if(!r||r.settled)throw Error('invalid deferred request');r.settled=true;if(error==='nonerror')r.reject('fixture rejection');else if(error)r.reject(Error(error));else r.accept(result);},rect(id){const el=document.querySelector('.conversation'),message=[...document.querySelectorAll('[data-message-id]')].find(n=>n.dataset.messageId===id);return {top:message.getBoundingClientRect().top-el.getBoundingClientRect().top,scroll:el.scrollTop};}}});
Object.assign(window.viewportFixture,{holdNativeScroll(){holdNativeScroll=true;nativeScrollQueue=[];},flushNativeScroll(){holdNativeScroll=false;const queued=nativeScrollQueue.splice(0);for(const target of queued)target.dispatchEvent(new Event('scroll'));},nativeScrollQueued(){return nativeScrollQueue.length;}});
reset();
window.viewportFixture.commitGeometryReads=()=>commitGeometryReads;
`;

type Position = { top: number; following: boolean; revealed: string | null };
type Report = {
  top: number | null;
  height: number | null;
  clientHeight: number | null;
  positions: [string, Position][];
  sameMap: boolean;
  sameNode: boolean;
  sameMessage: boolean;
  events: unknown[][];
  requests: {
    kind: string;
    label: string;
    id: string | null;
    settled: boolean;
  }[];
  active: string;
  away: boolean;
  older: string | null;
  olderDisabled: boolean | null;
  error: string | null;
  markers: string[];
  selected: string;
  observerActive: number;
  draft: string;
};

const migration =
  process.env.MORPHZ_TEST_CONVERSATION_VIEWPORT_MIGRATION_EQUIVALENCE === "1";
function historicalSource() {
  if (!migration) return null;
  const directory = process.env.MORPHZ_TEST_CONVERSATION_VIEWPORT_BASELINE_DIR;
  assert(directory, "explicit viewport migration requires BASELINE_DIR");
  const manifest = JSON.parse(
    readFileSync(resolve(directory, "manifest.json"), "utf8"),
  );
  assert.equal(manifest.originalGit, viewportOriginalGit);
  assert.equal(manifest.source, "application/apps/web/src/Conversation.tsx");
  assert.equal(manifest.file, "Conversation-29863c3f.tsx");
  assert.equal(manifest.sha256, viewportOriginalSha);
  const raw = readFileSync(resolve(directory, manifest.file), "utf8");
  assert.equal(
    createHash("sha256").update(raw).digest("hex"),
    viewportOriginalSha,
  );
  return raw;
}

async function settle(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      ),
  );
  return page.evaluate(() =>
    Reflect.get(window, "viewportFixture").report(),
  ) as Promise<Report>;
}
async function call(page: Page, name: string, ...args: unknown[]) {
  await page.evaluate(
    ({ name, args }) => Reflect.get(window, "viewportFixture")[name](...args),
    { name, args },
  );
  return settle(page);
}
const position = (report: Report, key = "conversation-A:all") => {
  const value = report.positions.find(([name]) => name === key)?.[1];
  assert(value, "actual caller-owned position entry: " + key);
  return value;
};
const readCount = (report: Report) =>
  report.events.filter(([kind]) => kind === "read").length;
const unavailable = (report: Report) =>
  report.events.filter(([kind]) => kind === "unavailable");
const near = (actual: number, expected: number, message: string) =>
  assert(
    Math.abs(actual - expected) < 2,
    `${message}: ${actual} vs ${expected}`,
  );

test(
  "complete Conversation StrictMode reading viewport: current contract and explicit Git298 migration",
  { timeout: 60000 },
  async (context) => {
    const archived = historicalSource();
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert(
      executable
        ? existsSync(executable)
        : existsSync(chromium.executablePath()),
      "mounted viewport requires the test-entry prepared browser",
    );
    const cache = await mkdtemp(resolve(tmpdir(), "morphz-viewport-vite-"));
    let server: ViteDevServer | undefined, browser: Browser | undefined;
    context.after(async () => {
      try {
        await browser?.close();
      } finally {
        try {
          await server?.close();
        } finally {
          await rm(cache, { recursive: true, force: true });
        }
      }
    });
    const historyId = resolve(
      "apps/web/src/__viewport_Git298_Conversation.tsx",
    );
    const source = fixtureSource.replace(
      "__VIEWPORT_HISTORY__",
      archived ? historyId : "/src/Conversation.tsx",
    );
    const compileErrors: string[] = [];
    const logger = createLogger();
    server = await createServer({
      configFile: false,
      root: resolve("apps/web"),
      cacheDir: cache,
      customLogger: {
        ...logger,
        error(message, options) {
          compileErrors.push(message);
          logger.error(message, options);
        },
      },
      optimizeDeps: {
        entries: [resolve("apps/web/src/Conversation.tsx")],
        include: [
          "react",
          "react-dom",
          "react-dom/client",
          "react/jsx-runtime",
        ],
      },
      plugins: [
        react(),
        {
          name: "complete-conversation-viewport-test-only",
          resolveId(id) {
            if (id === "/__viewport.tsx") return "\0" + id;
            if (id === historyId && archived) return id;
          },
          async load(id) {
            if (id === "\0/__viewport.tsx")
              return transformWithOxc(source, "viewport.tsx");
            if (id === historyId && archived) return archived;
          },
          configureServer(vite) {
            vite.middlewares.use(async (request, response, next) => {
              if (request.url?.split("?")[0] !== "/__viewport") return next();
              response.setHeader("Content-Type", "text/html");
              response.end(
                await vite.transformIndexHtml(
                  request.url!,
                  '<!doctype html><html><head><link rel="icon" href="data:,"/><style>body{margin:0;font:14px/20px sans-serif}article{width:620px}.conversation{height:240px;overflow:auto;scroll-behavior:auto;border:0;padding:0;position:relative}.conversation-message{padding:8px;margin:0;min-height:76px}.conversation-return{position:sticky;bottom:0;height:0;display:flex;justify-content:center;pointer-events:none}.new-exchange{position:absolute;bottom:0;pointer-events:auto}.conversation p{margin:0 0 8px}header{height:28px}dialog{margin:0;position:fixed;right:0;left:auto}</style></head><body><div id="root"></div><script type="module" src="/__viewport.tsx"></script></body></html>',
                ),
              );
            });
          },
        },
      ],
      server: { host: "127.0.0.1", port: 0, fs: { allow: [resolve(".")] } },
    });
    await server.listen();
    const client = server.environments.client!;
    assert.ok(await client.transformRequest("/__viewport.tsx"));
    await client.waitForRequestsIdle();
    assert.deepEqual(compileErrors, [], "Viewport fixture compilation failed");
    const address = server.httpServer!.address();
    assert(address && typeof address !== "string");
    browser = await chromium.launch({
      headless: true,
      executablePath: executable || undefined,
      args: ["--disable-gpu"],
    });
    const outputs = new Map<string, unknown[]>();
    for (const lane of archived ? ["current", "historical"] : ["current"]) {
      const browserContext = await browser.newContext({
        viewport: { width: 900, height: 600 },
      });
      const page = await browserContext.newPage();
      const errors: string[] = [],
        queries: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("request", (request) => {
        if (
          ["fetch", "xhr"].includes(request.resourceType()) &&
          !request.url().includes("/@vite/")
        )
          queries.push(request.url());
      });
      await page.goto(
        `http://127.0.0.1:${address.port}/__viewport?lane=${lane}`,
      );
      await page.waitForSelector(".conversation");
      const observations: unknown[] = [];
      const reset = (value: unknown = {}) => call(page, "reset", value);
      const run = (action: string, value: unknown) =>
        call(page, "run", action, value);
      let phase = "mount";
      context.after(() => {
        if (errors.length || queries.length)
          context.diagnostic(JSON.stringify({ lane, phase, errors, queries }));
      });

      await context.test(
        lane +
          ": caller Map restore, focused keys, remount and complete DOM identity",
        async () => {
          phase = "restore";
          let value = await reset({
            seed: [
              [
                "conversation-A:all",
                { top: 170, following: false, revealed: null },
              ],
              [
                "conversation-A:focus:object-A",
                { top: 72, following: false, revealed: null },
              ],
            ],
          });
          assert.equal(value.top, 170);
          assert.equal(value.away, true);
          assert.equal(value.sameMap, true);
          value = await run("tick", null);
          assert(value.sameNode && value.sameMessage && value.sameMap);
          value = await run("config", { focus: "object-A" });
          await page
            .getByRole("button", { name: "当前作品", exact: true })
            .click();
          value = await settle(page);
          assert.equal(value.top, 72);
          assert.equal(
            position(value, "conversation-A:focus:object-A").following,
            false,
          );
          value = await run("config", { focus: null });
          assert.equal(value.top, 170);
          await run("mount", false);
          value = await run("mount", true);
          assert.equal(value.top, 170);
          assert(value.sameMap);
          assert.equal(value.sameNode, false);
          observations.push([
            "restore",
            value.top,
            value.positions,
            value.draft,
          ]);
        },
      );
      await context.test(
        lane +
          ": following, away, explicit reveal, resize and original 48px boundary",
        async () => {
          phase = "follow";
          let value = await reset();
          assert.equal(position(value).following, true);
          near(
            value.top!,
            value.height! - value.clientHeight!,
            "latest initial",
          );
          const firstHeight = value.height!;
          value = await run("append", {
            id: "growth",
            text: "Stream growth ".repeat(120),
          });
          assert(value.height! > firstHeight);
          near(
            value.top!,
            value.height! - value.clientHeight!,
            "content growth follows",
          );
          if (lane === "current")
            assert.equal(
              await page.evaluate(() =>
                Reflect.get(window, "viewportFixture").commitGeometryReads(),
              ),
              0,
              "stream growth must not force scrollHeight during React commit",
            );
          await page.locator("#outside").focus();
          value = await call(page, "height", 180);
          value = await call(page, "fireResize");
          near(
            value.top!,
            value.height! - value.clientHeight!,
            "resize follows",
          );
          assert.equal(value.active, "outside");
          value = await call(page, "scroll", 160);
          assert.equal(position(value).following, false);
          assert(value.away);
          const top = value.top;
          value = await run("append", {
            id: "away-growth",
            text: "Later reply ".repeat(80),
          });
          assert.equal(value.top, top);
          assert.equal(value.active, "outside");
          value = await call(page, "height", 210);
          value = await call(page, "fireResize");
          assert.equal(value.top, top);
          value = await run("config", { reveal: "input-A" });
          assert.equal(position(value).following, true);
          assert.equal(position(value).revealed, "input-A");
          near(
            value.top!,
            value.height! - value.clientHeight!,
            "normal send jumps to bottom and resumes following",
          );
          if (lane !== "historical") {
            value = await call(page, "scroll", 160);
            assert.equal(position(value).following, false);
            assert.equal(value.away, true);
            value = await run("config", {
              reveal: "input-quote",
              revealFollow: false,
            });
            assert.equal(position(value).following, false);
            assert.equal(value.away, true);
            assert.equal(position(value).revealed, "input-quote");
            assert.equal(
              value.top,
              160,
              "in-place quote send while scrolled up preserves reading scrollTop",
            );
            await page.locator(".new-exchange").click();
            value = await settle(page);
            assert.equal(position(value).following, true);
            assert.equal(value.away, false);
            near(
              value.top!,
              value.height! - value.clientHeight!,
              "returning to latest resumes bottom following",
            );
            value = await run("config", {
              reveal: "input-B",
              revealFollow: false,
            });
            assert.equal(position(value).following, true);
            assert.equal(position(value).revealed, "input-B");
            near(
              value.top!,
              value.height! - value.clientHeight!,
              "quote send while already at bottom keeps following latest",
            );
          }
          value = await call(
            page,
            "scroll",
            value.height! - value.clientHeight! - 48,
          );
          assert.equal(position(value).following, true);
          value = await call(
            page,
            "scroll",
            value.height! - value.clientHeight! - 49,
          );
          assert.equal(position(value).following, false);
          observations.push([
            "follow",
            value.top,
            value.height,
            value.clientHeight,
            value.positions,
            value.active,
          ]);
        },
      );
      await context.test(
        lane +
          ": controlled DOM visibility/focus/modal read guards and listener cleanup",
        async () => {
          phase = "read guards";
          await reset();
          await call(page, "clear");
          let value = await call(page, "readGate", "visible", false);
          assert.equal(readCount(value), 0);
          await call(page, "readGate", "focused", false);
          value = await call(page, "readGate", "visible", true);
          assert.equal(readCount(value), 0);
          await page.evaluate(() =>
            (document.querySelector("#modal") as HTMLDialogElement).showModal(),
          );
          value = await call(page, "readGate", "focused", true);
          assert.equal(readCount(value), 0);
          await page.evaluate(() =>
            (document.querySelector("#modal") as HTMLDialogElement).close(),
          );
          await call(page, "clear");
          value = await call(page, "readGate", "visible", true);
          assert(readCount(value) >= 1);
          value = await call(page, "scroll", 80);
          await call(page, "clear");
          value = await call(page, "readGate", "visible", true);
          assert.equal(readCount(value), 0);
          await run("mount", false);
          await call(page, "clear");
          value = await call(page, "readGate", "visible", true);
          assert.equal(readCount(value), 0);
          assert.equal(value.observerActive, 0);
          observations.push([
            "read cleanup",
            value.events,
            value.observerActive,
          ]);
        },
      );
      await context.test(
        lane +
          ": returning button transfers focus before removal and fallback borrows same scroller",
        async () => {
          phase = "return focus";
          for (const composer of ["focus", "noop", "absent"]) {
            await reset({ composer });
            await call(page, "scroll", 100);
            await page.locator(".new-exchange").focus();
            await page.locator(".new-exchange").press("Enter");
            const value = await settle(page);
            assert.equal(value.away, false);
            assert.equal(
              value.active,
              composer === "focus" ? "composer" : "conversation",
            );
            assert(value.sameNode);
            assert.equal(value.draft, "Unsent draft");
            assert.equal(
              value.events.filter(([kind]) => kind === "composer").length,
              composer === "absent" ? 0 : 1,
            );
            observations.push([
              "return focus",
              composer,
              value.active,
              value.top,
              value.events.filter(([kind]) => kind === "composer"),
            ]);
          }
          await reset();
          await call(page, "scroll", 100);
          await page.locator("#outside").focus();
          await page.evaluate(() =>
            (
              document.querySelector(".new-exchange") as HTMLButtonElement
            ).click(),
          );
          const value = await settle(page);
          assert.equal(value.active, "outside");
          assert.equal(
            value.events.filter(([kind]) => kind === "composer").length,
            0,
          );
        },
      );
      if (lane === "current")
        await context.test(
          lane +
            ": upward scrolling requests one older page, preserves the reading anchor and never drains history on mount or new output",
          async () => {
            phase = "scroll pagination";
            let value = await reset({ earlier: true });
            assert.equal(
              value.requests.length,
              0,
              "mount follows the latest window without requesting older pages",
            );
            await call(page, "fireResize");
            value = await settle(page);
            assert.equal(
              value.requests.length,
              0,
              "programmatic follow does not load older history",
            );
            await call(page, "scroll", 160);
            value = await call(page, "scroll", 60);
            assert.equal(
              value.requests.length,
              1,
              "an actual upward scroll near the top loads the original cursor once",
            );
            assert.equal(value.requests[0]!.kind, "earlier");
            assert(value.olderDisabled);
            const before = await page.evaluate(() =>
              Reflect.get(window, "viewportFixture").rect("reply-4"),
            );
            await call(page, "scroll", 40);
            value = await settle(page);
            assert.equal(
              value.requests.length,
              1,
              "scrolling while busy cannot duplicate the page request",
            );
            // Restore the user's anchor used when the one page was requested.
            await call(page, "scroll", 60);
            await run("prepend", {
              id: "scroll-older",
              text: "Earlier body ".repeat(65),
            });
            value = await call(page, "settle", 0, undefined, null);
            const after = await page.evaluate(() =>
              Reflect.get(window, "viewportFixture").rect("reply-4"),
            );
            near(
              after.top,
              before.top,
              "automatic prepend retains the original visible message position",
            );
            assert.equal(position(value).following, false);
            assert.equal(value.olderDisabled, false);
            await run("append", {
              id: "new-output-while-reading",
              text: "New output",
              inputId: "input-A",
            });
            await call(page, "fireResize");
            const retained = await page.evaluate(() =>
              Reflect.get(window, "viewportFixture").rect("reply-4"),
            );
            near(
              retained.top,
              after.top,
              "new output never steals the earlier reading position",
            );
            assert.equal(
              (await settle(page)).requests.length,
              1,
              "new output does not drain another history page",
            );
            await reset({ earlier: true });
            await call(page, "scroll", 160);
            await call(page, "scroll", 60);
            await run("config", { scope: "conversation-B" });
            value = await call(page, "settle", 0, undefined, null);
            assert.equal(position(value, "conversation-B:all").following, true);
            await call(page, "scroll", 160);
            value = await call(page, "scroll", 60);
            assert.equal(
              value.requests.length,
              2,
              "a retired scope's anchor cannot permanently block the new scope's next page",
            );
            assert.equal(value.requests[1]!.label, "conversation-B:0");
            await call(page, "settle", 1, undefined, null);
            value = await reset({ earlier: false });
            await call(page, "scroll", 160);
            value = await call(page, "scroll", 60);
            assert.equal(
              value.requests.length,
              0,
              "an exhausted cursor makes no request",
            );
          },
        );
      if (!migration)
        await context.test(
          lane +
            ": fast unchanged page completions release the anchor for five consecutive explicit pages",
          async () => {
            phase = "fast unchanged pagination";
            await reset({ earlier: true, immediateEarlier: true });
            await call(page, "scroll", 180);
            let value = await call(page, "scroll", 0);
            assert.equal(value.requests.length, 1);
            assert.equal(value.olderDisabled, false);
            const anchor = await page.evaluate(() =>
              Reflect.get(window, "viewportFixture").rect("reply-0"),
            );
            for (const expected of [2, 3, 4]) {
              await page
                .getByRole("button", { name: "查看更早消息", exact: true })
                .click();
              value = await settle(page);
              assert.equal(
                value.requests.length,
                expected,
                "a settled page with unchanged visible content cannot block the next explicit page: " +
                  JSON.stringify(value),
              );
              assert.equal(value.olderDisabled, false);
              assert.equal(value.error, null);
              assert.equal(value.draft, "Unsent draft");
              const retained = await page.evaluate(() =>
                Reflect.get(window, "viewportFixture").rect("reply-0"),
              );
              near(retained.top, anchor.top, "unchanged pages retain reading");
              assert.equal((await settle(page)).requests.length, expected);
            }
            await run("config", { immediateEarlier: false });
            await page
              .getByRole("button", { name: "查看更早消息", exact: true })
              .click();
            value = await settle(page);
            assert.equal(value.requests.length, 5);
            assert.equal(value.olderDisabled, true);
            await run("prepend", {
              id: "visible-after-unchanged-pages",
              text: "Earlier actual message ".repeat(60),
            });
            value = await call(page, "settle", 4, undefined, null);
            assert.equal(value.olderDisabled, false);
            assert.equal(value.requests.length, 5);
            assert.equal(value.draft, "Unsent draft");
            const retained = await page.evaluate(() =>
              Reflect.get(window, "viewportFixture").rect("reply-0"),
            );
            near(
              retained.top,
              anchor.top,
              "the next real page retains reading",
            );
          },
        );
      await context.test(
        lane +
          ": deferred prepend preserves geometric anchor, rejects safely and retains captured scope",
        async () => {
          phase = "prepend";
          await reset({ earlier: true });
          await call(page, "scroll", 180);
          const before = await page.evaluate(() =>
            Reflect.get(window, "viewportFixture").rect("reply-4"),
          );
          // DOM activation avoids Playwright auto-scrolling this header control,
          // so the original handler really captures the reading anchor at 180px.
          await page.evaluate(() =>
            (
              document.querySelector(
                ".conversation-load-older",
              ) as HTMLButtonElement
            ).click(),
          );
          let value = await settle(page);
          assert(value.olderDisabled);
          assert.equal(value.requests.length, 1);
          await run("prepend", {
            id: "older",
            text: "Earlier body ".repeat(65),
          });
          value = await call(page, "settle", 0, undefined, null);
          assert.equal(value.olderDisabled, false);
          assert.equal(position(value).following, false);
          const after = await page.evaluate(() =>
            Reflect.get(window, "viewportFixture").rect("reply-4"),
          );
          near(after.top, before.top, "prepend retains original message BCR");
          assert(value.sameNode && value.sameMessage);
          observations.push([
            "prepend",
            before.top,
            after.top,
            value.positions,
          ]);
          await call(page, "holdNativeScroll");
          try {
            await page
              .getByRole("button", { name: "查看更早消息", exact: true })
              .click();
            value = await call(page, "settle", 1, undefined, "history failure");
            assert.equal(value.error, "history failure", JSON.stringify(value));
            assert(
              await page.evaluate(() =>
                Reflect.get(window, "viewportFixture").nativeScrollQueued(),
              ),
              "the real button scroll-into-view queued a native scroll event",
            );
          } finally {
            value = await call(page, "flushNativeScroll");
          }
          assert.equal(
            value.error,
            "history failure",
            "a late native scroll cannot clear the failed explicit page: " +
              JSON.stringify(value),
          );
          assert.equal(value.requests.length, 2);
          assert.equal(value.olderDisabled, false);
          await page
            .getByRole("button", { name: "查看更早消息", exact: true })
            .click();
          value = await settle(page);
          assert.equal(value.error, null);
          value = await call(page, "settle", 2, undefined, "nonerror");
          assert.equal(value.error, "旧消息暂时无法读取，请重试。");
          await reset({ earlier: true });
          await call(page, "scroll", 160);
          await page
            .getByRole("button", { name: "查看更早消息", exact: true })
            .click();
          await run("config", { focus: "object-A" });
          await page
            .getByRole("button", { name: "当前作品", exact: true })
            .click();
          const captured = await settle(page);
          const focusedTop = captured.top;
          value = await call(page, "settle", 0, undefined, null);
          assert.equal(value.top, focusedTop);
          assert.equal(
            position(value, "conversation-A:focus:object-A").following,
            true,
          );
          assert.equal(value.requests[0]!.label, "conversation-A:0");
        },
      );
      await context.test(
        lane +
          ": precise message Range, token dedup, 2200ms marker and actual cleanup",
        async () => {
          phase = "quote Range";
          await reset();
          await call(
            page,
            "quote",
            "reply-4",
            "current-token",
            "Quote passage",
          );
          let value = await settle(page);
          assert.deepEqual(value.markers, ["reply-4"]);
          assert.equal(value.selected, "Quote passage");
          assert.equal(position(value).following, false);
          assert(value.away);
          const rect = await page.evaluate(() =>
            Reflect.get(window, "viewportFixture").rect("reply-4"),
          );
          near(
            rect.top,
            24,
            "explicit source is aligned at original 24px inset",
          );
          await run("tick", null);
          value = await call(
            page,
            "quote",
            "reply-4",
            "current-token",
            "Quote passage",
          );
          assert.deepEqual(value.markers, []); // prior effect cleanup, token must not reveal twice
          await call(page, "quote", "reply-5", "timer-token", "Quote passage");
          value = await settle(page);
          assert.deepEqual(value.markers, ["reply-5"]);
          await page.waitForFunction(
            () =>
              !document
                .querySelector('[data-message-id="reply-5"]')
                ?.hasAttribute("data-quote-revealed"),
            undefined,
            { timeout: 3500 },
          );
          value = await settle(page);
          assert.deepEqual(value.markers, []);
          assert.equal(value.selected, "Quote passage");
          await call(
            page,
            "quote",
            "reply-6",
            "unmount-token",
            "Quote passage",
          );
          await page.evaluate(() =>
            Reflect.set(
              window,
              "viewportRetainedQuote",
              document.querySelector('[data-message-id="reply-6"]'),
            ),
          );
          await run("mount", false);
          value = await settle(page);
          assert.deepEqual(value.markers, []);
          assert.equal(
            await page.evaluate(() =>
              Reflect.get(window, "viewportRetainedQuote").hasAttribute(
                "data-quote-revealed",
              ),
            ),
            false,
            "effect cleanup also removes the marker on the actual detached node",
          );
          assert.equal(value.observerActive, 0);
          observations.push([
            "quote",
            rect.top,
            value.markers,
            value.observerActive,
          ]);
        },
      );
      await context.test(
        lane +
          ": hidden known quotes, real backfill ports, missing/rejected outcomes and captured client",
        async () => {
          phase = "quote history";
          await reset({ focus: "object-A" });
          await page
            .getByRole("button", { name: "当前作品", exact: true })
            .click();
          assert.equal(
            await page.locator('[data-message-id="reply-5"]').count(),
            0,
          );
          await call(page, "quote", "reply-5", "hidden-token", "Quote passage");
          let value = await settle(page);
          assert.deepEqual(value.markers, ["reply-5"]);
          assert.equal(value.requests.length, 0);
          assert(position(value).following === false);
          assert(value.sameNode);
          await reset({ earlier: true });
          await call(
            page,
            "quote",
            "backfill",
            "backfill-token",
            "Historical phrase",
            "2026-10-03T23:00:00.000Z",
          );
          value = await settle(page);
          assert.equal(value.requests.length, 1);
          assert.equal(value.requests[0]!.id, "backfill");
          await run("config", { epoch: 1 });
          await run("tick", null);
          value = await settle(page);
          assert.equal(value.requests.length, 1);
          assert.equal(value.requests[0]!.label, "conversation-A:0");
          await run("prepend", {
            id: "backfill",
            text: "Historical phrase from the exact older source",
          });
          value = await call(page, "settle", 0, true, null);
          assert.deepEqual(value.markers, ["backfill"]);
          assert.equal(value.selected, "Historical phrase");
          assert.deepEqual(unavailable(value), []);
          await reset();
          value = await call(page, "quote", "missing", "missing-token");
          assert.deepEqual(unavailable(value), [
            ["unavailable", "conversation-A:0", null],
          ]);
          assert.equal(value.requests.length, 0);
          await call(page, "quote", "missing", "missing-token");
          value = await settle(page);
          assert.equal(unavailable(value).length, 1);
          for (const rejection of [null, "quote read failed", "nonerror"]) {
            await reset({ earlier: true });
            await call(page, "quote", "not-loaded", "reject-token");
            value = await call(page, "settle", 0, false, rejection);
            assert.deepEqual(unavailable(value), [
              [
                "unavailable",
                "conversation-A:0",
                rejection && rejection !== "nonerror" ? rejection : null,
              ],
            ]);
            assert.equal(value.requests.length, 1);
          }
          await reset({ earlier: true });
          value = await call(page, "nonMessageQuote");
          assert.equal(value.requests.length, 0);
          assert.deepEqual(unavailable(value), []);
          assert.deepEqual(value.markers, []);
          await reset();
          await run("append", {
            id: 'quoted"[]:id',
            text: "Escaped identity phrase",
          });
          value = await call(
            page,
            "quote",
            'quoted"[]:id',
            "escaped-token",
            "Escaped identity",
          );
          assert.deepEqual(value.markers, ['quoted"[]:id']);
          assert.equal(value.selected, "Escaped identity");
          observations.push([
            "history",
            value.markers,
            value.selected,
            value.requests,
          ]);
        },
      );
      if (migration)
        await context.test(
          lane +
            ": migration-only old late callback characteristic is recorded, not permanent policy",
          async () => {
            phase = "migration late";
            await reset({ earlier: true });
            await call(page, "quote", "late", "late-token");
            await run("config", {
              scope: "conversation-B",
              epoch: 2,
              quote: null,
            });
            const value = await call(
              page,
              "settle",
              0,
              false,
              "late historical error",
            );
            assert.deepEqual(unavailable(value), [
              ["unavailable", "conversation-A:0", "late historical error"],
            ]);
            observations.push([
              "migration late",
              value.requests,
              unavailable(value),
            ]);
          },
        );
      if (!migration)
        await context.test(
          lane +
            ": streaming growth with delayed native scroll event preserves auto-follow without layout reads",
          async () => {
            phase = "streaming async scroll race";
            await reset();
            let value = await settle(page);
            assert.equal(value.observerActive, 1);
            await call(page, "holdNativeScroll");
            try {
              await run("append", {
                id: "stream-chunk-1",
                text: "First streaming chunk ".repeat(25),
                inputId: "input-A",
              });
              value = await settle(page);
              assert.equal(
                await page.evaluate(() =>
                  Reflect.get(window, "viewportFixture").commitGeometryReads(),
                ),
                0,
                "streaming growth must not synchronously read scrollHeight during commit",
              );
              near(
                value.top! + value.clientHeight!,
                value.height!,
                "first streaming chunk follows to bottom",
              );
              assert(
                (await page.evaluate(() =>
                  Reflect.get(window, "viewportFixture").nativeScrollQueued(),
                )) >= 1,
                "ResizeObserver followBottom queued a native scroll event",
              );
              // Append another >48px chunk and deliver the delayed native scroll
              // event before ResizeObserver runs for chunk 2.
              await page.evaluate(() => {
                const fixture = Reflect.get(window, "viewportFixture");
                fixture.run("append", {
                  id: "stream-chunk-2",
                  text: "Second long streaming chunk ".repeat(60),
                  inputId: "input-A",
                });
                fixture.flushNativeScroll();
              });
            } finally {
              // Ensure held scroll listener is always released even if an assertion above fails.
              await page.evaluate(() =>
                Reflect.get(window, "viewportFixture").flushNativeScroll(),
              );
            }
            value = await settle(page);
            assert.equal(
              position(value).following,
              true,
              "delayed native scroll event must not exit follow mode: " +
                JSON.stringify(value),
            );
            assert.equal(value.away, false);
            assert.equal(value.observerActive, 1);
            near(
              value.top! + value.clientHeight!,
              value.height!,
              "second chunk stays pinned to bottom after delayed native scroll event",
            );
            await run("append", {
              id: "stream-chunk-3",
              text: "Third streaming chunk ".repeat(40),
              inputId: "input-A",
            });
            value = await settle(page);
            near(
              value.top! + value.clientHeight!,
              value.height!,
              "subsequent chunks continue auto-following",
            );
            assert.equal(value.observerActive, 1);
            await call(page, "scroll", 160);
            value = await settle(page);
            assert.equal(position(value).following, false);
            assert.equal(value.away, true);
            await run("append", {
              id: "stream-chunk-4",
              text: "Fourth chunk while user reads earlier output ".repeat(30),
              inputId: "input-A",
            });
            value = await settle(page);
            near(
              value.top!,
              160,
              "manual upward scroll pauses follow mode during further streaming",
            );
            await page.locator(".new-exchange").click();
            value = await settle(page);
            assert.equal(position(value).following, true);
            assert.equal(value.away, false);
            near(
              value.top! + value.clientHeight!,
              value.height!,
              "clicking return-latest resumes following at the bottom",
            );
          },
        );
      if (!migration)
        await context.test(
          lane +
            ": empty conversation observes newly mounted message container and follows long first reply",
          async () => {
            phase = "empty mount follow";
            await reset({ empty: true });
            let value = await settle(page);
            assert.equal(value.observerActive, 1);
            assert.equal(
              await page.locator(".conversation-messages").count(),
              0,
            );
            await run("append", {
              id: "first-long-reply",
              text: "First long streamed reply ".repeat(90),
              inputId: "input-A",
            });
            value = await settle(page);
            assert.equal(position(value).following, true);
            assert.equal(value.away, false);
            assert.equal(value.observerActive, 1);
            near(
              value.top! + value.clientHeight!,
              value.height!,
              "first long message follows to the bottom via MutationObserver + ResizeObserver",
            );
            await run("append", {
              id: "second-long-reply",
              text: "Second long streamed reply ".repeat(50),
              inputId: "input-A",
            });
            value = await settle(page);
            assert.equal(
              await page.evaluate(() =>
                Reflect.get(window, "viewportFixture").commitGeometryReads(),
              ),
              0,
            );
            assert.equal(value.observerActive, 1);
            near(
              value.top! + value.clientHeight!,
              value.height!,
              "following continues cleanly on subsequent messages",
            );
          },
        );
      if (!migration)
        await context.test(
          lane +
            ": scrolled-up send anchors visible paragraph, ignores clamp/above-resize, and respects further scroll",
          async () => {
            phase = "scrolled-up send anchor";
            await reset();
            const reply4Offset = await page.evaluate(() => {
              const el = document.querySelector(".conversation")!;
              const msg = document.querySelector('[data-message-id="reply-4"]')!;
              return (
                msg.getBoundingClientRect().top -
                el.getBoundingClientRect().top +
                el.scrollTop
              );
            });
            let value = await call(page, "scroll", Math.round(reply4Offset) - 18);
            assert.equal(position(value).following, false);
            assert.equal(value.away, true);
            const initialReply4Rect = await page.evaluate(() =>
              Reflect.get(window, "viewportFixture").rect("reply-4"),
            );
            await page.evaluate(() => {
              const el = document.querySelector(".conversation")!;
              Reflect.set(window, "__maxScrollDuringSend", el.scrollTop);
              const controller = new AbortController();
              el.addEventListener(
                "scroll",
                () => {
                  const prev =
                    (Reflect.get(window, "__maxScrollDuringSend") as number) ??
                    0;
                  if (el.scrollTop > prev) {
                    Reflect.set(window, "__maxScrollDuringSend", el.scrollTop);
                  }
                },
                { signal: controller.signal },
              );
              Reflect.set(window, "__scrollSpyAbort", controller);
            });
            await run("config", { reveal: "input-send-1", revealFollow: false });
            value = await run("append", {
              id: "after-send-1",
              text: "New streamed reply ".repeat(40),
              inputId: "input-A",
            });
            const maxScrollSeen = await page.evaluate(() => {
              const seen = Reflect.get(window, "__maxScrollDuringSend") as number;
              (
                Reflect.get(window, "__scrollSpyAbort") as
                  | AbortController
                  | undefined
              )?.abort();
              return seen;
            });
            assert.equal(position(value).following, false);
            assert.equal(value.away, true);
            assert(
              maxScrollSeen < value.height! - value.clientHeight! - 48,
              "viewport must never jump to bottom momentarily on send",
            );
            const afterSendReply4Rect = await page.evaluate(() =>
              Reflect.get(window, "viewportFixture").rect("reply-4"),
            );
            near(
              afterSendReply4Rect.top,
              initialReply4Rect.top,
              "send preserves visible paragraph viewport offset",
            );
            // Growth in earlier messages above the reading anchor compensates without stealing scroll.
            await page.evaluate(() => {
              const earlier = document.querySelector(
                '[data-message-id="reply-0"]',
              ) as HTMLElement;
              earlier.style.paddingBottom = "72px";
            });
            value = await call(page, "fireResize");
            value = await run("tick", null);
            assert.equal(position(value).following, false);
            const afterAboveGrowthRect = await page.evaluate(() =>
              Reflect.get(window, "viewportFixture").rect("reply-4"),
            );
            near(
              afterAboveGrowthRect.top,
              initialReply4Rect.top,
              "above-viewport height growth keeps reading anchor fixed",
            );
            // User scrolls further down (still not at bottom), then sends again.
            const reply7Offset = await page.evaluate(() => {
              const el = document.querySelector(".conversation")!;
              const msg = document.querySelector('[data-message-id="reply-7"]')!;
              return (
                msg.getBoundingClientRect().top -
                el.getBoundingClientRect().top +
                el.scrollTop
              );
            });
            value = await call(page, "scroll", Math.round(reply7Offset) - 24);
            const reply7Before = await page.evaluate(() =>
              Reflect.get(window, "viewportFixture").rect("reply-7"),
            );
            await run("config", { reveal: "input-send-2", revealFollow: false });
            value = await run("append", {
              id: "after-send-2",
              text: "Second reply while reading further down ".repeat(40),
              inputId: "input-B",
            });
            assert.equal(position(value).following, false);
            const reply7After = await page.evaluate(() =>
              Reflect.get(window, "viewportFixture").rect("reply-7"),
            );
            near(
              reply7After.top,
              reply7Before.top,
              "further scroll establishes the new authoritative reading anchor",
            );
            // Upward offset just outside 48px threshold: expanding clientHeight clamps scrollTop downward
            // and queues a native scroll event; must not falsely re-enter follow mode.
            const nearBottomOffset = value.height! - value.clientHeight! - 60;
            value = await call(page, "scroll", nearBottomOffset);
            assert.equal(position(value).following, false);
            await call(page, "height", 320);
            value = await call(page, "fireResize");
            assert.equal(
              position(value).following,
              false,
              "downward clamp from taller viewport must not re-enable following",
            );
            assert.equal(value.away, true);
            await page.locator(".new-exchange").click();
            value = await settle(page);
            assert.equal(position(value).following, true);
            assert.equal(value.away, false);
            await run("config", { reveal: "input-send-3" });
            value = await run("append", {
              id: "after-send-3",
              text: "Reply after returning to latest ".repeat(35),
              inputId: "input-A",
            });
            assert.equal(position(value).following, true);
            near(
              value.top! + value.clientHeight!,
              value.height!,
              "after returning to bottom, sending follows latest again",
            );
          },
        );
      if (lane === "current")
        await context.test(
          lane +
            ": Dock bottom padding is subtracted from follow threshold and live return pill reflects active streaming",
          async () => {
            phase = "dock-padding-and-live-pill";
            let value = await reset();
            await page.evaluate(() => {
              const el = document.querySelector(".conversation") as HTMLElement;
              el.style.paddingBottom = "48px";
            });
            value = await call(
              page,
              "scroll",
              value.height! - value.clientHeight! - 60,
            );
            assert.equal(
              position(value).following,
              true,
              "60px above bottom with 48px Dock padding stays following",
            );
            assert.equal(value.away, false);
            value = await call(
              page,
              "scroll",
              value.height! - value.clientHeight! - 97,
            );
            assert.equal(
              position(value).following,
              false,
              "97px above bottom with 48px Dock padding unpins",
            );
            assert.equal(value.away, true);
            assert.equal(
              await page.locator(".new-exchange").getAttribute("data-return-state"),
              "unread",
            );
            // Stale retained tool and disconnected streaming flag must NOT show active.
            await run("append", {
              id: "stale-tool-1",
              text: "",
              inputId: "input-A",
              kind: "tool",
              streaming: false,
              tool: { name: "shell", arguments: "{}", status: "pending" },
            });
            assert.equal(
              await page.locator(".new-exchange").getAttribute("data-return-state"),
              "unread",
            );
            await run("append", {
              id: "live-stream-1",
              text: "Streaming response...",
              inputId: "input-A",
              streaming: true,
            });
            assert.equal(
              await page.locator(".new-exchange").getAttribute("data-return-state"),
              "unread",
            );
            await run("config", { connected: true, streamConnected: true });
            assert.equal(
              await page.locator(".new-exchange").getAttribute("data-return-state"),
              "active",
            );
            await page.locator(".new-exchange").click();
            value = await settle(page);
            assert.equal(position(value).following, true);
            assert.equal(value.away, false);
          },
        );
      if (lane === "current")
        await context.test(
          lane +
            ": revealNonce jumps immediately when sending without changing revealInputId, and respects revealFollow=false",
          async () => {
            phase = "reveal-nonce";
            let value = await reset();
            value = await call(page, "scroll", 120);
            assert.equal(position(value).following, false);
            assert.equal(value.away, true);
            // Increment revealNonce while revealInputId remains null.
            value = await run("config", { revealNonce: 1, revealFollow: true });
            assert.equal(position(value).following, true);
            assert.equal(value.away, false);
            assert.equal(position(value).revealed, null);
            near(
              value.top!,
              value.height! - value.clientHeight!,
              "revealNonce=1 jumps to bottom immediately",
            );
            // Scroll up and send with revealFollow=false: must stay put.
            value = await call(page, "scroll", 140);
            assert.equal(position(value).following, false);
            value = await run("config", { revealNonce: 2, revealFollow: false });
            assert.equal(position(value).following, false);
            assert.equal(value.away, true);
            assert.equal(value.top, 140);
            assert.equal(position(value).revealed, null);
            // Send again with same revealInputId='input-A' already revealed.
            value = await run("config", {
              reveal: "input-A",
              revealFollow: true,
              revealNonce: 3,
            });
            assert.equal(position(value).following, true);
            assert.equal(position(value).revealed, "input-A");
            value = await call(page, "scroll", 160);
            assert.equal(position(value).following, false);
            value = await run("config", { revealNonce: 4, revealFollow: true });
            assert.equal(position(value).following, true);
            assert.equal(value.away, false);
            assert.equal(position(value).revealed, "input-A");
            near(
              value.top!,
              value.height! - value.clientHeight!,
              "revealNonce=4 jumps to bottom even when revealInputId did not change",
            );
          },
        );
      if (lane === "current")
        await context.test(
          lane +
            ": composer shrink (viewport growth) + same-frame reply growth before native scroll event stays pinned",
          async () => {
            phase = "viewport-growth-clamp-race";
            let value = await reset();
            assert.equal(position(value).following, true);
            await call(page, "holdNativeScroll");
            // Simulate a multi-line composer shrinking on send: clientHeight expands 240 -> 300,
            // clamping scrollTop down and queueing a native scroll event before ResizeObserver settles.
            await call(page, "height", 300);
            await run("append", {
              id: "race-growth-reply",
              text: "Tall streaming reply arriving before native scroll event. ".repeat(
                40,
              ),
              inputId: "input-A",
              streaming: true,
            });
            // Flush the queued native scroll event now (simulating Chromium firing scroll late).
            value = await call(page, "flushNativeScroll");
            assert.equal(
              position(value).following,
              true,
              "viewport expansion clamp + content growth must not unpin following",
            );
            assert.equal(value.away, false);
            near(
              value.top!,
              value.height! - value.clientHeight!,
              "stays pinned to new bottom after race settles",
            );
          },
        );
      if (lane === "current")
        await context.test(
          lane +
            ": scrollHeight shrink clamp, pure-growth scroll race, and real wheel gestures",
          async () => {
            phase = "scroll-intent-and-shrink-clamp";
            let value = await reset();
            assert.equal(position(value).following, true);

            // Scenario 1: scrollHeight shrinks (e.g., ResponseWaiting unmounts), clamping scrollTop down
            // while queueing a native scroll event, then a tall reply arrives in the same frame.
            await page.evaluate(() => {
              const target = document.querySelector(
                '[data-message-id="reply-0"]',
              ) as HTMLElement;
              target.style.paddingTop = "80px";
            });
            value = await settle(page);
            assert.equal(position(value).following, true);
            await call(page, "holdNativeScroll");
            await page.evaluate(() => {
              const target = document.querySelector(
                '[data-message-id="reply-0"]',
              ) as HTMLElement;
              target.style.paddingTop = "0px";
            });
            await run("append", {
              id: "shrink-race-reply",
              text: "Tall reply arriving right after waiting indicator unmounts. ".repeat(
                35,
              ),
              inputId: "input-A",
              streaming: true,
            });
            value = await call(page, "flushNativeScroll");
            assert.equal(
              position(value).following,
              true,
              "scrollHeight shrink clamp + same-frame reply growth must stay pinned",
            );
            assert.equal(value.away, false);
            near(
              value.top!,
              value.height! - value.clientHeight!,
              "stays pinned to new bottom after shrink-clamp race",
            );
            assert.equal(
              await page.evaluate(() =>
                Reflect.get(window, "viewportFixture").commitGeometryReads(),
              ),
              0,
              "append commit must not force synchronous scrollHeight read",
            );

            // Scenario 2: content grows and a scroll event arrives at the old scrollTop (no upward movement)
            // before ResizeObserver chases the new bottom.
            const beforeGrowthTop = value.top!;
            await page.evaluate(
              ({ top }) => {
                const msg = document.querySelector(
                  '[data-message-id="reply-0"]',
                ) as HTMLElement;
                msg.style.paddingBottom = "240px";
                const el = document.querySelector(".conversation")!;
                el.scrollTop = top;
                el.dispatchEvent(new Event("scroll"));
              },
              { top: beforeGrowthTop },
            );
            value = await settle(page);
            assert.equal(
              position(value).following,
              true,
              "scroll event at old scrollTop during content growth must not unpin",
            );
            assert.equal(value.away, false);
            near(
              value.top!,
              value.height! - value.clientHeight!,
              "chases bottom after pure-growth scroll event",
            );

            // Scenario 3: genuine mouse wheel up unpins immediately; wheel down restores;
            // wheel down at bottom keeps following streamed growth.
            const box = await page.locator(".conversation").boundingBox();
            assert(box, "conversation boundingBox required for wheel gesture");
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            await page.mouse.wheel(0, -140);
            value = await settle(page);
            assert.equal(
              position(value).following,
              false,
              "real wheel up beyond threshold must unpin immediately",
            );
            assert.equal(value.away, true);

            await page.mouse.wheel(0, 1200);
            value = await settle(page);
            assert.equal(
              position(value).following,
              true,
              "real wheel down to bottom must resume following",
            );
            assert.equal(value.away, false);

            await page.mouse.wheel(0, 80);
            value = await run("append", {
              id: "after-wheel-down-stream",
              text: "Streaming output arriving right after downward wheel. ".repeat(
                40,
              ),
              inputId: "input-B",
              streaming: true,
            });
            assert.equal(
              position(value).following,
              true,
              "downward wheel at bottom must keep following streaming reply",
            );
            assert.equal(value.away, false);
            near(
              value.top!,
              value.height! - value.clientHeight!,
              "stays pinned after downward wheel + streaming growth",
            );
          },
        );
      assert.deepEqual(errors, [], lane + " browser errors");
      assert.deepEqual(queries, [], lane + " zero business requests");
      outputs.set(lane, observations);
      await browserContext.close();
    }
    if (archived)
      assert.deepEqual(
        outputs.get("current"),
        outputs.get("historical"),
        "strict actual Git298/current mounted observation parity",
      );
  },
);
