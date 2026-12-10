import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import test, { type TestContext } from "node:test";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { build } from "esbuild";
import {
  _electron,
  chromium,
  expect,
  type BrowserServer,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { mountedAppAssets } from "./fixtures/mounted-app-assets.js";
import { currentAppCSSImports } from "./fixtures/current-app-css.js";
import { mountedFixtureObservation } from "./fixtures/mounted-fixture-observation.js";
import { nativeTestEnvironment } from "./fixtures/native-test-environment.js";

// Real React/StrictMode and actual Conversation, with in-memory presentation
// facts and real browser storage/focus/scroll/dialogs. No Host, Runtime, model,
// input submission or original App is accessed. Dimensions only create a
// deterministic scrollable mount; this is not a visual-equivalence fixture.
const source = `
import React, {StrictMode,useCallback,useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
${currentAppCSSImports()}
import {Conversation} from '/src/Conversation.tsx';
import {scopedStorage,storageScope} from '/src/local-preferences.ts';
import {projectConversationReadScope,replyReceipts,hasUnreadReplies} from '/src/conversation-read.ts';
import {useExchangeReadReceiptState,useExchangeReadAcknowledgement,useExchangeReadReceiptCommit} from '/src/host/use-exchange-read-receipts.ts';
import {fixedAppRead,useFixedReceiptState,useFixedReceiptAcknowledgement,useFixedReceiptCommit} from '/@fs/${resolve("tests/fixtures/exchange-read-receipts-4ce98b64.ts")}';
import {initialWorkspace} from '/@fs/${resolve("packages/core/src/model.ts")}';
import {disconnectedRuntime} from '/@fs/${resolve("packages/core/src/conversation.ts")}';
const now='2026-10-04T00:00:00.000Z', lanes=new Map(), closed=new Map(); let root;
function input(id,artifactId,conversationId='conversation-A') {return {id,projectId:'first-project',conversationId,artifactId,artifactRevision:1,body:id,createdAt:now,author:{principalId:'human',actantId:'human'}};}
const inputs=[input('input-A','object-A'),input('input-B','object-B')];
function message(id,text,inputId='input-A',publicationKey) {return {id,text,inputId,publicationKey,kind:'reply',projectId:'first-project',conversationId:'conversation-A',artifactId:null,rootId:null,createdAt:now};}
const messages=Array.from({length:16},(_,i)=>message('known-'+i,'TEST known reply '+i+' '.repeat(3)+'body '.repeat(10),i%2?'input-B':'input-A'));
const outside=message('outside','TEST outside snapshot','outside-input'); outside.conversationId='conversation-B';
const outputs=[{commandId:'outside-output',inputId:'outside-input',projectId:'first-project',artifactId:'outside-object',revision:2,createdAt:now}];
const scriptOutputs=[{commandId:'outside-script',inputId:'outside-input',projectId:'first-project',productionId:'production',kind:'review',productionTitle:'Production',itemKind:'episode',itemId:'episode',reviewId:'review',title:'Episode',revision:1,createdAt:now}];
function Lane({mode,account}) {
 const [storage]=useState(()=>scopedStorage('center-'+account+':principal-'+account+':'+mode));
 const [shown,setShown]=useState(false),[currentMessages,setMessages]=useState(messages),[focus,setFocus]=useState(null),[tick,setTick]=useState(0),[toolbar,setToolbar]=useState(null);
 const events=useRef([]), fail=useRef(false), positions=useRef(new Map());
 const workspace=initialWorkspace(now); workspace.inputs=inputs;
 const runtime={...disconnectedRuntime,messages:currentMessages};
 const boot={workspace,runtime:{...runtime,messages:[...currentMessages,outside]},outputs,scriptOutputs,localSavedInputIds:[],localInputSubmissions:{},actantId:'human'};
 const initializerClient={get boot(){events.current.push(['bootstrap']);return boot;}};
 const readLocal=(key,fallback)=>{events.current.push(['stored',key]);return storage.readLocal(key,fallback);};
 const writeLocal=(key,value)=>{events.current.push(['persist',key,value]);if(fail.current)throw Error('fixture storage failure');storage.writeLocal(key,value);};
 const setNotice=message=>events.current.push(['notice',message]);
 const state=mode==='fixed'?useFixedReceiptState({readLocal,client:initializerClient}):useExchangeReadReceiptState({readStored:()=>readLocal('conversation-read-receipts',null),readBootstrap:()=>({messages:initializerClient.boot.runtime.messages,outputs:initializerClient.boot.outputs,scriptOutputs:initializerClient.boot.scriptOutputs})});
 const conversationFocus=focus?{artifactId:focus}:{};
 let receipts,version,unread;
 if(mode==='fixed') {const read=fixedAppRead({inputs,replies:currentMessages,client:{boot},conversationFocus,seenReplies:state.seenReplies});receipts=read.receipts;version=read.receiptVersion;unread=read.unseenReply;}
 else {
  const full=projectConversationReadScope({inputs,messages:currentMessages,outputs,scriptOutputs,scope:{focus:{},messageArray:'preserve-unfocused'}});
  const badge=projectConversationReadScope({inputs,messages:currentMessages,outputs,scriptOutputs,scope:{focus:conversationFocus,messageArray:'preserve-unfocused'}});
  receipts=replyReceipts(full.messages,full.outputs,full.scriptOutputs);version=JSON.stringify(receipts);unread=hasUnreadReplies(state.seenReplies,replyReceipts(badge.messages,badge.outputs,badge.scriptOutputs));
 }
 const acknowledge=mode==='fixed'?useFixedReceiptAcknowledgement(state):useExchangeReadAcknowledgement(state);
 const original=useRef({acknowledge,setter:state.setSeenReplies});
 if(mode==='fixed')useFixedReceiptCommit({...state,receipts,receiptVersion:version,writeLocal,setNotice});
 else useExchangeReadReceiptCommit(state,{receipts,version,persist:seen=>writeLocal('conversation-read-receipts',seen),onNotice:setNotice});
 const onRead=useCallback(receipts=>{events.current.push(['visible-read',receipts]);acknowledge(receipts);},[acknowledge]);
 const client={boot:{...boot,runtime},online:true,contentCatalog:[],contentVersionTitle:()=>null,cancelInput:()=>{throw Error('no control requests');},loadHistoryUntil:()=>{throw Error('no history requests');}};
 const report=()=>({account,seen:state.seenReplies,unread,shown,focus,events:events.current,stable:{callback:original.current.acknowledge===acknowledge,setter:original.current.setter===state.setSeenReplies},saved:storage.readLocal('conversation-read-receipts',null)});
 lanes.set(mode,{report,run(action,value){if(action==='show')setShown(value);else if(action==='message')setMessages(messages=>[...messages,message(value.id,value.text,value.inputId,value.publicationKey)]);else if(action==='replace'){const{id,nextId,...changes}=value;setMessages(messages=>messages.map(m=>m.id===id?{...m,...changes,id:nextId??m.id}:m));}else if(action==='focus')setFocus(value);else if(action==='tick')setTick(t=>t+1);else if(action==='fail')fail.current=value;}});
 useEffect(()=>()=>{closed.set(mode,events.current);},[mode]);
 return <article className="test-lane" id={'lane-'+mode}>
  <header ref={setToolbar}/><button type="button" id={'focus-'+mode}>Focus {mode}</button><output data-unread={unread} data-tick={tick}/>
  {shown&&<Conversation inputs={inputs} state={workspace} runtime={runtime} messages={currentMessages} streamConnected={false} seenReplies={state.seenReplies} onRead={onRead} conversationId="conversation-A" onRetry={()=>{throw Error('no retry');}} client={client} onOpen={()=>{throw Error('no object open');}} positions={positions.current} revealInputId={null} focusedArtifactId={focus??undefined} toolbarTarget={toolbar}/>}
 </article>;
}
function Fixture(){const[account,setAccount]=useState('A'),[mounted,setMounted]=useState(true);root={setAccount,setMounted};return <><dialog style={{position:'fixed',top:'auto',left:'auto',bottom:0,right:0,margin:0}}><button type="button">Dialog focus</button></dialog><main>{mounted&&<><Lane key={'fixed:'+account} mode="fixed" account={account}/><Lane key={'production:'+account} mode="production" account={account}/></>}</main></>;}
Object.assign(window,{receiptFixture:{
 run(action,value){flushSync(()=>{if(action==='account')root.setAccount(value);else if(action==='mount')root.setMounted(value);else if(action==='globalScope')storageScope('unrelated-center','unrelated-principal');else for(const lane of lanes.values())lane.run(action,value);});},
 report(){return {fixed:lanes.get('fixed').report(),production:lanes.get('production').report(),closed:Object.fromEntries(closed),storage:Object.fromEntries(Object.keys(localStorage).filter(k=>k.includes('conversation-read-receipts')).map(k=>[k,localStorage.getItem(k)]))};},
 seedLegacy(account){for(const mode of ['fixed','production'])localStorage.setItem('morphzwork:center-'+account+':principal-'+account+':'+mode+':conversation-read-receipts',JSON.stringify({'reply:legacy-B':'reply:8:1'}));},
}});
createRoot(document.getElementById('root')).render(<StrictMode><Fixture/></StrictMode>);
`;

type Lane = {
  account: string;
  seen: Record<string, string>;
  unread: boolean;
  shown: boolean;
  focus: string | null;
  events: unknown[][];
  stable: { callback: boolean; setter: boolean };
  saved: Record<string, string>;
};
type Report = {
  fixed: Lane;
  production: Lane;
  closed: Record<string, unknown[][]>;
  storage: Record<string, string>;
};
const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
const installed = executable
  ? existsSync(executable)
  : existsSync(chromium.executablePath());
const fixturePreparationMs = 35_000;
const receiptBehaviorMs = 30_000;
const fixtureCleanupMs = 18_000;

function receiptTest(
  name: string,
  {
    nativeWindows = false,
    skip,
  }: { nativeWindows?: boolean; skip: boolean | string },
  check: (
    fixture: Awaited<ReturnType<typeof mountReceiptFixture>>,
  ) => Promise<void>,
) {
  test(
    name,
    {
      skip,
      timeout: fixturePreparationMs + receiptBehaviorMs + fixtureCleanupMs,
    },
    async (context) => {
      const deadline = new AbortController();
      const signal = AbortSignal.any([context.signal, deadline.signal]);
      async function within<T>(
        phase: string,
        budget: number,
        run: () => Promise<T>,
      ): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                const error = new Error(
                  `${phase} exceeded its ${budget}ms deadline`,
                );
                reject(error);
                deadline.abort(error);
              }, budget);
            }),
            run(),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      // Cold bundle and renderer startup must not consume the interaction
      // budget: the hosted runner used 18.8s before the first check.
      const fixture = await within(
        "Prepare isolated receipt fixture",
        fixturePreparationMs,
        () => mountReceiptFixture(context, { nativeWindows, signal }),
      );
      await within("Check receipt behavior", receiptBehaviorMs, () =>
        check(fixture),
      );
    },
  );
}

async function mountReceiptFixture(
  context: TestContext,
  { nativeWindows, signal }: { nativeWindows: boolean; signal: AbortSignal },
) {
  const observation = mountedFixtureObservation(
    context,
    "exchange-read-receipts",
  );
  let server: Server | undefined, browserServer: BrowserServer | undefined;
  let desktop: ElectronApplication | undefined, profile: string | undefined;
  let closingBrowser: Promise<void> | undefined;
  let killingBrowser: Promise<void> | undefined;
  let closingServer: Promise<void> | undefined;
  let browserLaunch: Promise<BrowserServer | ElectronApplication> | undefined;
  const closeBrowser = () =>
    (closingBrowser ??= browserServer?.close() ?? desktop?.close());
  const killBrowser = () => (killingBrowser ??= browserServer?.kill());
  let desktopExited: Promise<void> | undefined;
  const killDesktop = () => {
    const child = desktop?.process();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      if (process.platform === "win32") child.kill("SIGKILL");
      else {
        // Playwright owns this detached Electron process group and profile.
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    }
  };
  const closeServer = () => {
    const owned = server;
    if (owned?.listening)
      closingServer ??= new Promise<void>((resolve, reject) => {
        owned.close((error) => (error ? reject(error) : resolve()));
        owned.closeAllConnections();
      });
    return closingServer;
  };
  const onAbort = () => {
    observation.report("test-aborted");
    // A stalled Chromium may also ignore Browser.close. Reap only the owned
    // process tree on abort so it cannot outlive the test's wall deadline.
    void killBrowser()?.catch(() => observation.report("browser-kill-failed"));
    try {
      killDesktop();
    } catch {
      observation.report("electron-kill-failed");
    }
    void closeServer()?.catch(() => observation.report("server-close-failed"));
  };
  signal.addEventListener("abort", onAbort, { once: true });
  context.after(async () => {
    try {
      if (signal.aborted) {
        // A deadline can expire while the owned browser is still launching.
        await browserLaunch?.catch(() => undefined);
        if (browserServer) await killBrowser();
        else {
          killDesktop();
          await desktopExited;
        }
      } else {
        await closeBrowser();
      }
    } finally {
      try {
        await closeServer();
      } finally {
        try {
          if (profile) await rm(profile, { recursive: true, force: true });
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      }
    }
  });
  observation.stage("cold fixture bundle compilation");
  const preparedAt = performance.now();
  // Compile all actual imports afresh for each case. A development server's
  // dependency scanner/HMR and 150+ module requests are not receipt behavior.
  const bundle = await build({
    stdin: {
      contents: source,
      sourcefile: "read-receipts.tsx",
      loader: "tsx",
      resolveDir: resolve("."),
    },
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2023",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    write: false,
    outfile: resolve("tests/.receipt-fixture/read-receipts.js"),
    metafile: true,
    plugins: [mountedAppAssets()],
  });
  const compiled = new Set(
    Object.keys(bundle.metafile.inputs).map((path) => resolve(path)),
  );
  for (const path of [
    "apps/web/src/Conversation.tsx",
    "apps/web/src/host/use-exchange-read-receipts.ts",
    "tests/fixtures/exchange-read-receipts-4ce98b64.ts",
  ])
    assert.ok(
      compiled.has(resolve(path)),
      `Cold bundle must include actual receipt owner ${path}`,
    );
  context.diagnostic(
    JSON.stringify({
      receiptFixturePreparation: {
        coldCache: true,
        compileMs: Math.round(performance.now() - preparedAt),
        bundleInputCount: compiled.size,
      },
    }),
  );
  const javascript = bundle.outputFiles.find((file) =>
    file.path.endsWith(".js"),
  );
  const stylesheet = bundle.outputFiles.find((file) =>
    file.path.endsWith(".css"),
  );
  assert.ok(
    javascript && stylesheet,
    "Actual component JavaScript and CSS must both be served",
  );
  const assets = new Map(
    bundle.outputFiles.map((file) => [
      "/" + basename(file.path),
      file.contents,
    ]),
  );
  const html =
    '<!doctype html><html><head><link rel="stylesheet" href="/__read-receipts.css"><style>main{display:flex;gap:20px}.test-lane{width:45%;min-width:0}.test-lane .conversation{height:180px;overflow:auto}.conversation-message{padding:12px}</style></head><body><div id="root" class="app"></div><script type="module" src="/__read-receipts.js"></script></body></html>';
  let scriptRequests = 0,
    stylesheetRequests = 0;
  const queries: string[] = [];
  signal.throwIfAborted();
  server = createServer((request, response) => {
    response.setHeader("Cache-Control", "no-store");
    if (request.url === "/__read-receipts") {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(html);
    } else if (request.url === "/favicon.ico") {
      response.writeHead(204).end();
    } else if (request.url === "/__read-receipts-other") {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(
        '<!doctype html><button type="button">Other page focus</button>',
      );
    } else if (request.url === "/__read-receipts.js") {
      scriptRequests++;
      response.setHeader("Content-Type", "text/javascript; charset=utf-8");
      response.end(javascript.contents);
    } else if (request.url === "/__read-receipts.css") {
      stylesheetRequests++;
      response.setHeader("Content-Type", "text/css; charset=utf-8");
      response.end(stylesheet.contents);
    } else if (assets.has(request.url ?? "")) {
      response.setHeader(
        "Content-Type",
        request.url!.endsWith(".mjs")
          ? "text/javascript; charset=utf-8"
          : "application/octet-stream",
      );
      response.end(assets.get(request.url!));
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  server.listen({ port: 0, host: "127.0.0.1", signal });
  await once(server, "listening", { signal });
  observation.stage("fixture modules prepared");
  signal.throwIfAborted();
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  if (nativeWindows) {
    observation.stage("launch isolated native Electron");
    desktop = await (browserLaunch = (async () => {
      profile = await mkdtemp(resolve(tmpdir(), "morphz-native-receipts-"));
      signal.throwIfAborted();
      return _electron.launch({
        args: [resolve("tests/fixtures/exchange-receipts-native-entry.cjs")],
        env: {
          ...nativeTestEnvironment(),
          MORPHZ_RECEIPTS_NATIVE_ORIGIN: origin,
          MORPHZ_RECEIPTS_NATIVE_PROFILE: profile,
        },
        timeout: 15_000,
      });
    })());
    const child = desktop.process();
    if (child.exitCode === null && child.signalCode === null)
      desktopExited = once(child, "close").then(() => undefined);
  } else {
    observation.stage("launch headless browser");
    browserServer = await (browserLaunch = chromium.launchServer({
      host: "127.0.0.1",
      executablePath: executable || undefined,
      headless: true,
      timeout: 15_000,
    }));
  }
  signal.throwIfAborted();
  let page: Page;
  let openNativeWindow:
    ((path: string) => Promise<{ page: Page; id: number }>) | undefined;
  let primaryWindowId: number | undefined;
  if (desktop) {
    const owned = desktop;
    openNativeWindow = async (path) => {
      const url = origin + path;
      observation.stage(`create native window: ${path}`);
      const appeared = owned.waitForEvent("window", { timeout: 8_000 });
      const creating = owned.evaluate(async (_electron, target) => {
        const open = Reflect.get(globalThis, "openNativeReceiptWindow");
        if (typeof open !== "function")
          throw new Error("Native fixture is not ready");
        return (await open(target)) as number;
      }, path);
      const [window, id] = await Promise.all([appeared, creating]);
      observation.stage(`attach native window: ${path}`);
      await window.waitForURL(url, {
        waitUntil: "domcontentloaded",
        timeout: 8_000,
      });
      const handle = await owned.browserWindow(window);
      try {
        assert.equal(await handle.evaluate((native) => native.id), id);
      } finally {
        await handle.dispose();
      }
      const cdp = await owned.context().newCDPSession(window);
      try {
        await cdp.send("Emulation.setFocusEmulationEnabled", {
          enabled: false,
        });
      } finally {
        await cdp.detach();
      }
      return { page: window, id };
    };
    ({ page, id: primaryWindowId } =
      await openNativeWindow("/__read-receipts"));
  } else {
    assert(browserServer);
    const browser = await chromium.connect(browserServer.wsEndpoint(), {
      timeout: 5000,
    });
    observation.stage("prepare headless browser context");
    const browserContext = await browser.newContext();
    observation.stage("prepare initial headless page");
    page = await browserContext.newPage();
  }
  const errors: string[] = [];
  page.setDefaultTimeout(6_000);
  let phase = "initial module mount",
    complete = false;
  context.after(() => {
    if (!complete)
      context.diagnostic(JSON.stringify({ phase, errors, queries }));
  });
  observation.observe(page, "receipts");
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (
      ["fetch", "xhr"].includes(request.resourceType()) &&
      !request.url().includes("/@vite/")
    )
      queries.push(request.url());
  });
  if (!desktop) {
    phase = "navigate to receipt fixture";
    observation.stage(phase);
    await page.goto(`${origin}/__read-receipts`, {
      waitUntil: "domcontentloaded",
      timeout: 12_000,
    });
  }
  phase = "mount receipt lanes";
  observation.stage(phase);
  await page.waitForSelector("#lane-production", { timeout: 6000 });
  observation.stage("receipt lanes mounted");
  // Electron creates the window and starts loading before Playwright can
  // observe its first resource events. Count the independent server receipts.
  assert.equal(
    scriptRequests,
    1,
    "Cold mounted receipt tests load one complete actual source bundle, not a development-server module waterfall",
  );
  assert.equal(
    stylesheetRequests,
    1,
    "Actual imported component styles must be loaded",
  );
  context.diagnostic(
    JSON.stringify({
      receiptFixtureStartup: {
        scriptRequests,
        stylesheetRequests,
      },
    }),
  );
  const report = () =>
    page.evaluate(() =>
      Reflect.get(window, "receiptFixture").report(),
    ) as Promise<Report>;
  const parity = (value: Report) => {
    assert.deepEqual(value.production, value.fixed);
    assert.deepEqual(value.production.stable, {
      callback: true,
      setter: true,
    });
  };
  const settled = async () => {
    const frames = await page.waitForFunction(
      () =>
        new Promise<boolean>((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => resolve(true)),
          ),
        ),
      undefined,
      { timeout: 5_000 },
    );
    await frames.dispose();
    const value = await report();
    parity(value);
    return value;
  };
  const perform = async (action: string, value: unknown = null) => {
    phase = action + ":" + JSON.stringify(value);
    observation.stage(phase);
    await page.evaluate(
      ({ action, value }) =>
        Reflect.get(window, "receiptFixture").run(action, value),
      { action, value },
    );
  };
  const run = async (action: string, value: unknown = null) => {
    await perform(action, value);
    return settled();
  };
  return {
    desktop,
    openNativeWindow,
    primaryWindowId,
    page,
    errors,
    queries,
    report,
    parity,
    perform,
    settled,
    run,
    setPhase(value: string) {
      phase = value;
      observation.stage(value);
    },
    finish() {
      complete = true;
      observation.complete();
    },
  };
}
receiptTest(
  "real StrictMode receipts preserve full bootstrap, captured storage, stable callbacks and actual Conversation visible-read ordering",
  { skip: !installed },
  async ({ page, errors, queries, report, settled, run, setPhase, finish }) => {
    // This primary mounted contract uses actual DOM focus/dialog/scroll and
    // Playwright's ordinary headless page focus. It does not claim native
    // foreground/background activation, which has a separate opt-in contract.
    setPhase("initial StrictMode receipt bootstrap");
    let current = await settled();
    assert.equal(current.production.unread, false);
    assert(current.production.seen["reply:outside"]);
    assert.equal(
      current.production.seen["output:outside-output"],
      "outside-object:2",
    );
    assert(
      Object.keys(current.production.seen).some((key) =>
        key.includes("outside-script"),
      ),
    );
    assert.deepEqual(current.production.saved, current.production.seen);
    const initialBootReads = current.production.events.filter(
      (event) => event[0] === "bootstrap",
    ).length;
    const initialWrites = current.production.events.filter(
      (event) => event[0] === "persist",
    ).length;
    assert.equal(initialBootReads, 6);
    await run("globalScope");
    current = await run("tick");
    assert.equal(
      current.production.events.filter((event) => event[0] === "bootstrap")
        .length,
      initialBootReads,
    );
    assert.equal(
      current.production.events.filter((event) => event[0] === "persist")
        .length,
      initialWrites,
    );
    await page.locator("#focus-production").focus();
    assert.equal(await page.evaluate(() => document.hasFocus()), true);
    current = await run("message", {
      id: "stream",
      text: "TEST new stream",
      publicationKey: "publication",
    });
    assert.equal(current.production.unread, true);
    assert.equal(current.production.seen["reply:stream"], undefined);
    current = await run("show", true);
    assert.equal(current.production.unread, false);
    assert(current.production.seen["publication:publication"]);
    assert(
      current.production.events.some((event) => event[0] === "visible-read"),
    );
    await page
      .locator("dialog")
      .evaluate((element) => (element as HTMLDialogElement).showModal());
    current = await run("replace", {
      id: "stream",
      text: "TEST stream continued",
    });
    assert.equal(current.production.unread, true);
    const blocked = current.production.seen["reply:stream"];
    await page
      .locator("dialog")
      .evaluate((element) => (element as HTMLDialogElement).close());
    await page.locator("#focus-production").focus();
    current = await settled();
    assert.equal(current.production.unread, false);
    assert.notEqual(current.production.seen["reply:stream"], blocked);
    const readingCount = current.production.events.filter(
      (event) => event[0] === "visible-read",
    ).length;
    // Publication reconciliation adds the durable alias without making prose
    // unread. It must work even when the actual history is unmounted.
    await run("show", false);
    current = await run("replace", { id: "stream", nextId: "durable" });
    assert.equal(current.production.unread, false);
    assert.equal(
      current.production.seen["reply:durable"],
      current.production.seen["publication:publication"],
    );
    assert.equal(
      current.production.events.filter((event) => event[0] === "visible-read")
        .length,
      readingCount,
    );
    await run("show", true);
    // Wait for each real scrollport to reach the bottom after its initial
    // layout/ResizeObserver restore, then perform actual scroll gestures.
    // Assigning scrollTop during the initial restore could be immediately undone.
    for (const selector of ["#lane-fixed", "#lane-production"]) {
      setPhase(`scroll away from latest reply in ${selector}`);
      const scrollport = page.locator(selector + " .conversation");
      await expect
        .poll(() =>
          scrollport.evaluate(
            (element) =>
              element.scrollHeight > element.clientHeight + 80 &&
              element.scrollHeight - element.clientHeight - element.scrollTop <
                2,
          ),
        )
        .toBe(true);
      await scrollport.hover();
      await page.mouse.wheel(0, -2000);
      await page
        .locator(selector + " .conversation-return button")
        .waitFor({ timeout: 4000 });
    }
    current = await settled();
    current = await run("message", { id: "away", text: "TEST away unread" });
    assert.equal(current.production.unread, true);
    assert.equal(current.production.seen["reply:away"], undefined);
    // Both lanes share native focusin events. A real non-modal dialog applies
    // the existing read gate while sequentially clicking their latest buttons,
    // so the first lane does not get an extra read from the second lane's focus.
    setPhase("return both lanes to latest reply with reading blocked");
    await page
      .locator("dialog")
      .evaluate((element) => (element as HTMLDialogElement).show());
    await page.locator("#lane-fixed .conversation-return button").click();
    await page.locator("#lane-production .conversation-return button").click();
    current = await settled();
    assert.equal(current.production.unread, true);
    await page
      .locator("dialog")
      .evaluate((element) => (element as HTMLDialogElement).close());
    await page.locator("#focus-production").focus();
    current = await settled();
    assert.equal(current.production.unread, false);
    await run("focus", "object-A");
    setPhase("show all exchanges while focused on object A");
    await page
      .locator("dialog")
      .evaluate((element) => (element as HTMLDialogElement).show());
    await page
      .locator("#lane-fixed .conversation-scope")
      .getByRole("button", { name: "全部交流", exact: true })
      .click();
    await page
      .locator("#lane-production .conversation-scope")
      .getByRole("button", { name: "全部交流", exact: true })
      .click();
    await page.waitForSelector(
      '#lane-production .human-message[data-input-id="input-B"]',
    );
    await page
      .locator("dialog")
      .evaluate((element) => (element as HTMLDialogElement).close());
    await page.locator("#focus-production").focus();
    current = await settled();
    await run("focus", "object-B");
    // Both actual Conversation lanes now default to all exchanges. Select
    // the local reading scope explicitly, under the same native read gate
    // used above, so sequential pointer focus cannot create unequal reads.
    setPhase("show only current object while focused on object B");
    await page
      .locator("dialog")
      .evaluate((element) => (element as HTMLDialogElement).show());
    for (const lane of ["fixed", "production"]) {
      await page
        .locator(`#lane-${lane} .conversation-scope`)
        .getByRole("button", { name: "当前作品", exact: true })
        .click();
    }
    await page.waitForSelector(
      '#lane-production .human-message[data-input-id="input-B"]',
    );
    assert.equal(
      await page
        .locator('#lane-production .human-message[data-input-id="input-A"]')
        .count(),
      0,
    );
    // Complete both scopes' native layout/scroll callbacks while the read
    // gate is still closed, before giving the shared foreground focus back.
    await settled();
    await page
      .locator("dialog")
      .evaluate((element) => (element as HTMLDialogElement).close());
    await page.locator("#focus-production").focus();
    current = await settled();
    await run("show", false);
    const writesBefore = current.production.events.filter(
      (event) => event[0] === "persist",
    ).length;
    current = await run("message", {
      id: "hidden",
      text: "TEST unmounted reader",
      inputId: "input-B",
    });
    await page.locator("#focus-production").focus();
    current = await settled();
    assert.equal(current.production.unread, true);
    assert.equal(current.production.seen["reply:hidden"], undefined);
    assert.equal(
      current.production.events.filter((event) => event[0] === "persist")
        .length,
      writesBefore,
    );
    await run("fail", true);
    current = await run("show", true);
    assert.equal(current.production.unread, false);
    const notices = current.production.events.flatMap((event, index) =>
      event[0] === "notice" ? [index] : [],
    );
    assert(notices.length > 0);
    for (const index of notices) {
      assert.deepEqual(current.production.events[index], [
        "notice",
        "已读状态暂时无法保存，重开后可能再次提示。",
      ]);
      // Later native scroll/focus may repeat an idempotent visible read. The
      // owned synchronous contract is failed persist -> exact notice, not that
      // no later browser event can exist in the shared event ledger.
      assert.deepEqual(current.production.events[index - 1]!.slice(0, 2), [
        "persist",
        "conversation-read-receipts",
      ]);
    }
    assert.notDeepEqual(current.production.saved, current.production.seen);
    await page.evaluate(() =>
      Reflect.get(window, "receiptFixture").seedLegacy("B"),
    );
    const oldStorage = (await report()).storage;
    current = await run("account", "B");
    assert.deepEqual(current.production.seen, {
      "reply:legacy-B": "reply:8:1",
    });
    assert.equal(
      current.production.events.some((event) => event[0] === "bootstrap"),
      false,
    );
    assert.deepEqual(current.production.saved, current.production.seen);
    for (const [key, value] of Object.entries(oldStorage))
      assert.equal(current.storage[key], value);
    assert.equal(
      Object.keys(current.storage).some((key) =>
        key.includes("unrelated-center"),
      ),
      false,
    );
    await run("mount", false);
    const closed = await report();
    assert.deepEqual(closed.closed.production, closed.closed.fixed);
    await page.mouse.click(1, 1);
    const after = await report();
    assert.deepEqual(after.closed, closed.closed);
    assert.deepEqual(after.storage, closed.storage);
    assert.deepEqual(errors, []);
    assert.deepEqual(queries, []);
    finish();
  },
);

receiptTest(
  "native foreground/background activation preserves actual Conversation unread and both receipt event ledgers",
  {
    skip: !installed
      ? "cached Chromium executable is unavailable"
      : process.env.MORPHZ_TEST_NATIVE_FOCUS !== "1"
        ? "requires MORPHZ_TEST_NATIVE_FOCUS=1 and a browser environment that supports actual target deactivation; ordinary headless activation is not guaranteed"
        : false,
    nativeWindows: true,
  },
  async ({
    desktop,
    openNativeWindow,
    primaryWindowId,
    page,
    errors,
    queries,
    report,
    parity,
    perform,
    setPhase,
    finish,
  }) => {
    assert(desktop && openNativeWindow && primaryWindowId !== undefined);
    const focusNative = async (id: number) => {
      await desktop.evaluate(({ app, BrowserWindow }, id) => {
        const window = BrowserWindow.fromId(id);
        if (!window?.isVisible())
          throw new Error("Receipt window is not visible");
        if (process.platform === "darwin") app.focus({ steal: true });
        window.focus();
      }, id);
      await expect
        .poll(() =>
          desktop.evaluate(
            ({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.id,
          ),
        )
        .toBe(id);
    };
    setPhase("native initial foreground activation");
    await focusNative(primaryWindowId);
    const focusOptions = { polling: 100, timeout: 5000 };
    await page.waitForFunction(
      () => document.hasFocus(),
      undefined,
      focusOptions,
    );
    await page.locator("#focus-production").click();
    assert.equal(await page.evaluate(() => document.hasFocus()), true);
    let current = await report();
    parity(current);
    assert.equal(current.production.unread, false);
    await perform("show", true);
    setPhase("native conversation mounted and acknowledged");
    // Wait for actual committed rows and read events in both lanes. A
    // headful background/occluded renderer need not deliver animation frames
    // even after React commits; a two-frame fence can hang a healthy page.
    const rendered = (mode: "fixed" | "production", id: string) =>
      page.locator(`#lane-${mode} [data-message-id="${id}"]`);
    for (const lane of ["fixed", "production"] as const)
      await expect(rendered(lane, "known-15")).toBeAttached();
    await expect
      .poll(async () => {
        const value = await report();
        return [value.fixed, value.production].every((lane) =>
          lane.events.some(
            (entry) => Array.isArray(entry) && entry[0] === "visible-read",
          ),
        );
      })
      .toBe(true);
    current = await report();
    parity(current);
    assert.equal(current.production.unread, false);
    assert.deepEqual(current.production.saved, current.production.seen);
    // A second tab may leave the receipt page hidden; headless pages can
    // instead both claim focus. Use a separate native Chromium window so
    // the original document becomes unfocused while remaining visible.
    setPhase("open separate native browser window");
    const { page: other, id: otherWindowId } = await openNativeWindow(
      "/__read-receipts-other",
    );
    assert.notEqual(primaryWindowId, otherWindowId);
    setPhase("native background deactivation readiness");
    await focusNative(otherWindowId);
    await other.locator("button").click();
    await other.waitForFunction(
      () => document.hasFocus(),
      undefined,
      focusOptions,
    );
    // An unfocused renderer need not produce animation frames promptly.
    // Test the real focus state without depending on a background RAF.
    await page.waitForFunction(
      () => !document.hasFocus(),
      undefined,
      focusOptions,
    );
    assert.equal(await page.evaluate(() => document.hasFocus()), false);
    assert.equal(
      await page.evaluate(() => document.visibilityState),
      "visible",
    );
    const foregroundReadCount = current.production.events.filter(
      (entry) => Array.isArray(entry) && entry[0] === "visible-read",
    ).length;
    await perform("message", {
      id: "background",
      text: "TEST background unread",
    });
    setPhase("native background reply committed without reading");
    for (const lane of ["fixed", "production"] as const)
      await expect(rendered(lane, "background")).toBeAttached();
    current = await report();
    parity(current);
    assert.equal(await page.evaluate(() => document.hasFocus()), false);
    assert.equal(current.production.unread, true);
    assert.equal(
      current.production.events.filter(
        (entry) => Array.isArray(entry) && entry[0] === "visible-read",
      ).length,
      foregroundReadCount,
    );
    assert.equal(current.production.seen["reply:background"], undefined);
    assert.deepEqual(current.production.saved, current.production.seen);
    await other.close();
    setPhase("native foreground reactivation readiness");
    await focusNative(primaryWindowId);
    // Command completion or two RAFs do not establish native activation.
    await page.waitForFunction(
      () => document.hasFocus(),
      undefined,
      focusOptions,
    );
    await page.locator("#focus-fixed").click();
    assert.equal(await page.evaluate(() => document.hasFocus()), true);
    assert.equal(
      await page.evaluate(() => document.activeElement?.id),
      "focus-fixed",
    );
    setPhase("native foreground reply durably acknowledged");
    await expect
      .poll(async () => {
        const value = await report();
        return [value.fixed, value.production].every(
          (lane) =>
            lane.seen["reply:background"] !== undefined &&
            lane.seen["reply:background"] === lane.saved["reply:background"],
        );
      })
      .toBe(true);
    current = await report();
    parity(current);
    assert.equal(current.production.unread, false);
    assert(current.production.seen["reply:background"]);
    assert.deepEqual(current.production.saved, current.production.seen);
    assert.deepEqual(
      await desktop.evaluate(() =>
        Reflect.get(globalThis, "nativeReceiptWindowErrors"),
      ),
      [],
    );
    assert.deepEqual(errors, []);
    assert.deepEqual(queries, []);
    finish();
  },
);
