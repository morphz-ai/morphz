import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { API } from "typescript/unstable/sync";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import {
  isFunctionDeclaration,
  type FunctionDeclaration,
  type Node,
} from "typescript/unstable/ast";
import { chromium } from "@playwright/test";
import react from "@vitejs/plugin-react";
import { build, transformWithOxc } from "vite";
import { verifyCurrentPrivateProjectConversationScopeConsumption } from "./fixtures/private-project-conversation-scope-consumption.js";
import { verifyCurrentHumanCreationConsumption } from "./fixtures/human-creation-consumption.js";

// Execute the actual finite App boundary/dialog functions, not a hand-written
// copy of their identity or completion algorithms. Private WorkspaceApp below
// is only a hook/port adapter; this does not replace compiled full App+Client
// regression or prove actual Platform authorization/HTTP persistence.
function appFunctions() {
  // Read the actual current boundary/bridge functions. The migrated component
  // and private-scope factory below are real production imports, not restored
  // App algorithms or a peer inverse prerequisite.
  const text = readFileSync(resolve("apps/web/src/App.tsx"), "utf8");
  verifyCurrentPrivateProjectConversationScopeConsumption(
    text,
    readFileSync(
      resolve("apps/web/src/host/private-project-conversation-scope.ts"),
      "utf8",
    ),
  );
  verifyCurrentHumanCreationConsumption(
    text,
    readFileSync(
      resolve("apps/web/src/features/creation/CreateDialog.tsx"),
      "utf8",
    ),
    readFileSync(resolve("apps/web/src/client.ts"), "utf8"),
    readFileSync(resolve("apps/web/src/local-preferences.ts"), "utf8"),
  );
  const api = new API({
    cwd: "/app",
    fs: createVirtualFileSystem({
      "/app/App.tsx": text,
      "/app/tsconfig.json": JSON.stringify({
        compilerOptions: { jsx: "preserve", noLib: true, noResolve: true },
        files: ["App.tsx"],
      }),
    }),
  });
  const snapshot = api.updateSnapshot({ openProjects: ["/app/tsconfig.json"] });
  const file = snapshot
    .getProject("/app/tsconfig.json")!
    .program.getSourceFile("/app/App.tsx")!;
  try {
    const result = new Map<string, string>();
    const names = [
      "App",
      "WorkspaceNavigationHost",
      "PrivateNavigationBoundary",
      "WorkspaceConnection",
      "WorkspaceLogin",
      "prefer",
      "writePreferences",
      "continueNavigation",
      "setNotice",
    ];
    const workspace = file.statements
      .filter(isFunctionDeclaration)
      .filter((node) => node.name?.text === "WorkspaceApp");
    assert.equal(workspace.length, 1, "unique actual module WorkspaceApp");
    assert.ok(workspace[0]!.body);
    for (const name of names) {
      const container: Node = [
        "prefer",
        "writePreferences",
        "continueNavigation",
        "setNotice",
      ].includes(name)
        ? workspace[0]!.body!
        : file;
      const found: FunctionDeclaration[] = [];
      function visit(node: Node) {
        if (isFunctionDeclaration(node) && node.name?.text === name)
          found.push(node);
        node.forEachChild(visit);
      }
      if (container === file)
        found.push(
          ...file.statements
            .filter(isFunctionDeclaration)
            .filter((node) => node.name?.text === name),
        );
      else visit(container);
      assert.equal(found.length, 1, "unique actual owning function " + name);
      assert.equal(
        found[0]!.parent,
        container,
        "direct actual owning function " + name,
      );
      result.set(name, found[0]!.getText());
    }
    assert.equal(result.size, names.length);
    return result;
  } finally {
    snapshot.dispose();
    api.close();
  }
}
const functions = appFunctions();
const source = `
import React, {act, StrictMode, Suspense, startTransition, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {createPortal, flushSync} from 'react-dom';
import {LoaderCircle, X} from 'lucide-react';
import {spaceKind, initialWorkspace} from '${resolve("packages/core/src/model.ts")}';
import {scopedStorage, storageScope, draftKey} from '/src/local-preferences.ts';
import {useModal} from '/src/useModal.ts';
import {BrandMark} from '/src/BrandMark.tsx';
import {resolveBrowserChromeColor, resolveBrowserChromeScheme, syncBrowserChromeTheme} from '/src/browser-chrome-theme.ts';
import {
  APPEARANCE_HINT_KEY,
  readAppearanceHint,
  resolveSplashTheme,
  shouldShowImmediateSplash,
  StartupSplashOverlay,
  StartupSplashPresence,
  useStartupSplashActive,
  writeDesktopCloudModeHint,
} from '/src/StartupButterflyStage.tsx';
const isColdStartErrorCode=()=>false;
import {Button, Input} from '/src/components/ui/index.ts';
import {t, useLocale} from '/src/i18n/index.ts';
import {NavigationHostLifetime, NavigationOriginLifetime, useWorkspaceNavigationHost, useWorkspaceNavigationOrigin} from '/src/host/use-workspace-navigation-host.ts';
import {isNavigationPreferenceChange, mergeNavigationPreferences} from '/src/host/use-workspace-navigation.ts';
import {CreateDialog} from '/src/features/creation/CreateDialog.tsx';
import {createPrivateProjectConversationScope} from '/src/host/private-project-conversation-scope.ts';
const now='2026-10-04T00:00:00.000Z';
function boot(label='A', session=label, includeProject=false) {
 const workspace=initialWorkspace(now);
 if(includeProject)workspace.projects.push({...workspace.projects[0],id:'created-project',title:'Created',kind:'project'});
 return {centerId:'center-'+label,principalId:'local-owner',csrfToken:'session-'+session,workspace,capabilities:{teamAuthentication:false},scriptLibrary:[]};
}
let currentBoot=boot(), auth=false, startupError='', historyPending=false, suspend=false, publish;
let latest, oldPrivate, pending=[], suspendedRenders=0;
const hostIds=new WeakMap();let nextHost=0;
const events={commands:[],writes:[],liveCreated:[],privateCleanup:0,privateEffects:[],refresh:0,childLayouts:0};
const oldSet=Storage.prototype.setItem;
Storage.prototype.setItem=function(key,value){if(key.startsWith('morphz:')&&key.endsWith(':preferences'))events.writes.push({key,route:JSON.parse(value).projectId});return oldSet.call(this,key,value);};
const client={getSnapshot:()=>currentBoot,refresh:async()=>{events.refresh++;},login:async()=>{},execute(operation){
 events.commands.push(operation);return new Promise((resolve,reject)=>pending.push({resolve,reject}));
}};
function useWorkspace(){const [snapshot,setSnapshot]=useState({...client,boot:currentBoot,authenticationRequired:auth,error:startupError,initialHistoryPending:historyPending});publish=()=>setSnapshot({...client,boot:currentBoot,authenticationRequired:auth,error:startupError,initialHistoryPending:historyPending});return snapshot;}
${functions.get("App")}
${functions.get("WorkspaceNavigationHost")}
${functions.get("PrivateNavigationBoundary")}
${functions.get("WorkspaceConnection")}
${functions.get("WorkspaceLogin")}
function LayoutChild({onNotice,prefer}){useLayoutEffect(()=>{events.childLayouts++;onNotice('exact child layout notice');prefer({subjectOpen:true});},[]);return null;}
function WorkspaceApp({client,host,origin}) {
 const {prefs,navigation}=host, navigationGeneration=navigation.navigationGeneration;
 const [creating,setCreating]=useState(null), [understandingOpen,setUnderstandingOpen]=useState(false);
 const [privateNotice,setPrivateNotice]=useState('');
 const clearResizePreview=()=>events.privateEffects.push('resize');
 ${functions.get("setNotice")}
 ${functions.get("prefer")}
 ${functions.get("writePreferences")}
 ${functions.get("continueNavigation")}
 // This finite adapter borrows exactly the Host/Origin/render ports used by
 // the real prepareCreatedProject action. Other private actions must fail if
 // unexpectedly reached; this is not a fixture for the complete scope UI.
 const unusedScopePort=()=>{throw new Error("unexercised private scope port");};
 const {prepareCreatedProject}=createPrivateProjectConversationScope({
  render:{state:client.boot?.workspace,prefs,navigationProject:undefined,project:undefined,sharedDefault:false,
   defaultConversation:undefined,conversationId:undefined,hasConversationDraft:unusedScopePort,personalSpace:unusedScopePort},
  origin,host,
  navigation:{navigationGeneration,isCurrent:navigation.isCurrent,setWebsiteIntent:unusedScopePort,prefer,continueNavigation},
  draftCommands:{createConversation:unusedScopePort,discardConversation:unusedScopePort,restoreConversation:unusedScopePort},
  sendPending:{current:false},privateUi:{setContentScope:unusedScopePort,setCreating,setExecutions:unusedScopePort},
  exchange:{keepExchangeOpen:unusedScopePort,requestConversationFocus:unusedScopePort},onNotice:setNotice,
 });
 if(suspend&&client.boot?.centerId==='center-B'){suspendedRenders++;throw new Promise(()=>{});}
 useLayoutEffect(()=>{
  if(!hostIds.has(navigationGeneration))hostIds.set(navigationGeneration,++nextHost);
  const api={host,origin,prefs,setCreating,prefer,prepareCreatedProject};latest=api;oldPrivate=api;
  return()=>{events.privateCleanup++;};
 });
 return <main className="workspace" data-host={hostIds.get(navigationGeneration)} data-project={prefs.projectId} data-view={prefs.view} data-notice={privateNotice}>
  <LayoutChild onNotice={setNotice} prefer={prefer}/>
  <output id="private">{understandingOpen?'understanding':'private adapter'}</output>
  {creating&&<CreateDialog kind={creating} projectId="first-project" client={client} prepareCreated={creating==='project'?prepareCreatedProject:undefined}
    onClose={()=>setCreating(null)} onCreated={(id,kind)=>{events.liveCreated.push({id,kind});setCreating(null);}}/>}
 </main>;
}
const root=createRoot(document.getElementById('root'));
flushSync(()=>root.render(<StrictMode><Suspense fallback={<output id="suspended">pending</output>}><App/></Suspense></StrictMode>));
function render(next,authenticationRequired=false){currentBoot=next;auth=authenticationRequired;flushSync(()=>publish());}
async function settle(){await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));}
async function completeReactWork(complete) {
 const previous=globalThis.IS_REACT_ACT_ENVIRONMENT;
 globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 try { await act(async()=>{complete();}); }
 finally {globalThis.IS_REACT_ACT_ENVIRONMENT=previous;}
}
window.appNavigationFixture={
 report(){return {host:latest&&hostIds.get(latest.host.navigation.navigationGeneration),generation:latest?.host.navigation.navigationGeneration.current,
  prefs:latest?.host.prefs,notice:document.querySelector('.workspace')?.getAttribute('data-notice')??'',private:!!document.querySelector('#private'),connection:!!document.querySelector('.connection-screen'),startup:!!document.querySelector('.startup-workspace-shell'),
  splash:document.querySelector('.startup-splash-overlay')?.getAttribute('data-phase')??'',
  refreshingShell:document.querySelector('.startup-workspace-shell')?.getAttribute('data-refreshing')??'',
  refreshStatus:document.querySelector('.workspace-refresh-status')?.textContent??'',
  chrome:document.querySelector('meta[name="theme-color"]')?.getAttribute('content')??'',
  dialog:!!document.querySelector('dialog[open]'),alert:document.querySelector('[role=alert]')?.textContent??'',
  heading:document.querySelector('.connection-screen h1')?.textContent??'',events,suspendedRenders,
  schedulerHeld:window.navigationReactScheduler.held(),heldReactTasks:window.navigationReactScheduler.pending()};},
 async run(action,value){
  if(action==='scheduler-hold')window.navigationReactScheduler.hold();
  if(action==='scheduler-release')window.navigationReactScheduler.release();
  if(action==='create')flushSync(()=>latest.setCreating(value??'project'));
  if(action==='clear'){startupError='';render(null);}
  if(action==='offline'){startupError='connection failed';render(null);}
  if(action==='history-pending'){historyPending=Boolean(value);render(currentBoot);}
  if(action==='restore'){startupError='';render(boot('A','A',value!==false));}
  if(action==='revoke')render(boot('A'));
  if(action==='identity')render(boot(value,value,true));
  if(action==='session')render(boot('A','rotated',true));
  if(action==='logout')render(null,true);
  if(action==='reconnect'){startupError='';render(null,false);}
  if(action==='human')flushSync(()=>latest.prefer({view:'inbox',projectId:'first-project'}));
  if(action==='old-private')flushSync(()=>oldPrivate.prefer({view:'dialogue'}));
  if(action==='resolve')await completeReactWork(()=>pending.shift().resolve({commandId:'create-command',entityId:'created-project',workspaceRevision:2}));
  if(action==='reject')await completeReactWork(()=>pending.shift().reject(new Error('exact create failure')));
  if(action==='speculative'){suspend=true;currentBoot=boot('B');startTransition(()=>publish());}
  if(action==='cancel-speculative'){suspend=false;render(boot('A'));}
  if(action==='retry')document.querySelector('.connection-screen button').click();
  await settle();return this.report();
 }
};
`;
type Report = {
  host: number;
  generation: number;
  prefs: {
    view: string;
    projectId: string;
    projectOpen: boolean;
    artifactId: string | null;
    selectedConversations?: Record<string, string>;
    interactions?: Record<string, string>;
    subjectOpen: boolean;
  };
  private: boolean;
  connection: boolean;
  startup: boolean;
  splash: string;
  refreshingShell: string;
  refreshStatus: string;
  chrome: string;
  dialog: boolean;
  alert: string;
  heading: string;
  notice: string;
  suspendedRenders: number;
  schedulerHeld: boolean;
  heldReactTasks: number;
  events: {
    commands: unknown[];
    writes: { key: string; route: string }[];
    liveCreated: { id: string; kind: string }[];
    privateCleanup: number;
    privateEffects: string[];
    refresh: number;
    childLayouts: number;
  };
};
const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
test(
  "actual App identity boundary/CreateDialog and captured project completion mount under StrictMode",
  {
    skip:
      !executable || !existsSync(executable)
        ? "set MORPHZ_TEST_BROWSER_EXECUTABLE for actual isolated React mounting"
        : false,
  },
  async (context) => {
    const cacheDir = mkdtempSync(
      join(tmpdir(), "morphz-navigation-app-cache-"),
    );
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    context.after(async () => {
      await browser?.close();
      rmSync(cacheDir, { recursive: true, force: true });
    });
    // This is an actual-component mounting test, not a TCP/HMR test. Compile
    // the same production imports and finite App functions once, then serve
    // those exact bytes through Playwright while the browser is offline.
    // An OS network-change notification must not decide whether the identity
    // and navigation assertions below get a chance to execute.
    const built = await build({
      configFile: false,
      root: resolve("apps/web"),
      cacheDir,
      mode: "development",
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: {
        write: false,
        minify: false,
        lib: {
          entry: "/__actual-navigation.tsx",
          name: "ActualNavigationFixture",
          formats: ["iife"],
        },
      },
      plugins: [
        react(),
        {
          name: "finite-actual-app-navigation",
          resolveId(id) {
            if (id === "/__actual-navigation.tsx") return "\0" + id;
          },
          async load(id) {
            if (id === "\0/__actual-navigation.tsx")
              return transformWithOxc(source, "actual-navigation.tsx");
          },
        },
      ],
    });
    const builds = Array.isArray(built) ? built : [built];
    assert.equal(builds.length, 1, "one finite fixture build");
    const result = builds[0]!;
    assert.ok("output" in result);
    const chunks = result.output.filter((item) => item.type === "chunk");
    assert.equal(
      chunks.length,
      1,
      "one actual compiled fixture, no remote modules",
    );
    const code = chunks[0]!.code;
    browser = await chromium.launch({
      headless: true,
      executablePath: executable,
      args: ["--disable-gpu"],
    });
    // Retain the original trustworthy loopback origin (Web Crypto/localStorage),
    // without opening a listening socket or relaxing any browser security flag.
    const url = "http://127.0.0.1/__actual-navigation";
    async function scene(
      run: (
        action: (name: string, value?: unknown) => Promise<Report>,
        report: () => Promise<Report>,
        submit: () => Promise<void>,
      ) => Promise<void>,
    ) {
      const page = await browser!.newPage({
          offline: true,
          colorScheme: "light",
          reducedMotion: "reduce",
        }),
        errors: string[] = [],
        queries: string[] = [],
        failedRequests: string[] = [],
        unexpectedRequests: string[] = [],
        served: string[] = [];
      // Control the browser task source React actually uses, not production
      // state or an invented error. Two animation frames can complete while a
      // pending React MessageChannel commit has deliberately not run.
      await page.addInitScript({
        content: `(() => {
        const NativeChannel = window.MessageChannel;
        let held = false;
        const pending = [];
        Reflect.set(window, "navigationReactScheduler", {
          hold() {
            held = true;
          },
          held: () => held,
          pending: () => pending.length,
          release() {
            held = false;
            for (const resume of pending.splice(0)) resume();
          },
        });
        window.MessageChannel = class extends NativeChannel {
          constructor() {
            super();
            const post = this.port2.postMessage.bind(this.port2);
            Object.defineProperty(this.port2, "postMessage", {
              value: (...args) => {
                if (held && args[0] === null) pending.push(() => post(...args));
                else post(...args);
              },
            });
          }
        };
      })();`,
      });
      await page.route("**/*", async (route) => {
        const requested = route.request().url();
        if (requested === url || requested === url + ".js") {
          served.push(requested);
          await route.fulfill({
            contentType:
              requested === url
                ? "text/html; charset=utf-8"
                : "text/javascript; charset=utf-8",
            body:
              requested === url
                ? '<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"></head><body><div id="root"></div><script src="/__actual-navigation.js"></script></body></html>'
                : code,
          });
        } else {
          unexpectedRequests.push(requested);
          await route.abort();
        }
      });
      page.setDefaultNavigationTimeout(60_000);
      page.setDefaultTimeout(5000);
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      page.on("request", (request) => {
        if (["fetch", "xhr"].includes(request.resourceType()))
          queries.push(request.url());
      });
      page.on("requestfailed", (request) =>
        failedRequests.push(
          `${request.url()}: ${request.failure()?.errorText}`,
        ),
      );
      page.on("response", (response) => {
        if (response.status() >= 400)
          failedRequests.push(`${response.status()} ${response.url()}`);
      });
      try {
        await page.goto(url);
        await page.waitForSelector("#private");
        assert.deepEqual(served, [url, url + ".js"]);
        const report = () =>
          page.evaluate(() =>
            Reflect.get(window, "appNavigationFixture").report(),
          ) as Promise<Report>;
        const action = async (name: string, value: unknown = null) =>
          name === "document-input"
            ? (await page
                .getByRole("textbox", { name: "新对象标题" })
                .fill("Document"),
              await page
                .getByRole("textbox", { name: "新文档正文" })
                .fill("Unsent original"),
              await page
                .getByRole("button", { name: "创建", exact: true })
                .click(),
              report())
            : (page.evaluate(
                ({ name, value }) =>
                  Reflect.get(window, "appNavigationFixture").run(name, value),
                { name, value },
              ) as Promise<Report>);
        const submit = async () => {
          await action("create");
          await page.getByRole("textbox", { name: "项目名称" }).fill("Created");
          await page.getByRole("button", { name: "创建", exact: true }).click();
        };
        await run(action, report, submit);
        assert.deepEqual(errors, []);
        assert.deepEqual(queries, []);
        assert.deepEqual(failedRequests, []);
        assert.deepEqual(unexpectedRequests, []);
      } catch (cause) {
        // A failed mount previously discarded its console/module-load cause
        // and reported only '#private' timing out. Keep the original failure
        // and the synthetic page diagnostics; never retry or relax assertions.
        throw new Error(
          `App navigation mount failed: ${JSON.stringify({
            errorCount: errors.length,
            errors: errors.slice(0, 3),
            failedRequestCount: failedRequests.length,
            failedRequests: failedRequests.slice(0, 3),
            queries: queries.slice(0, 3),
            unexpectedRequests: unexpectedRequests.slice(0, 3),
            served,
            url: page.url(),
            visibleText: (await page.locator("body").innerText()).slice(0, 500),
          })}`,
          { cause },
        );
      } finally {
        await page.close();
      }
    }
    await context.test(
      "actual descendant layout can call original private notice/prefer on first commit and both StrictMode setup rounds",
      () =>
        scene(async (_action, report) => {
          const first = await report();
          assert.equal(first.events.childLayouts, 2);
          assert.equal(first.notice, "exact child layout notice");
          assert.equal(first.prefs.subjectOpen, true);
        }),
    );
    await context.test(
      "slow initial history keeps the same authorized Host; a blocking error still unmounts private navigation and releases the splash",
      () =>
        scene(async (action, report) => {
          const first = await report();
          const waiting = await action("history-pending", true);
          assert.equal(waiting.splash, "visible");
          assert.equal(
            waiting.chrome,
            "#f3f6fa",
            "the loading chrome follows light appearance",
          );
          assert.equal(waiting.host, first.host);
          assert.equal(waiting.private, true);
          const offline = await action("offline");
          assert.equal(offline.splash, "");
          assert.equal(offline.private, false);
          assert.equal(offline.connection, true);
          assert.equal(offline.chrome, "#f3f3f6");
          assert.equal(offline.host, first.host);
          assert.deepEqual(offline.events.commands, []);
        }),
    );
    await context.test(
      "same-identity clear unmounts original dialog/private DOM; authorized completion keeps the Host and opens original default route without old child callbacks",
      () =>
        scene(async (action, report, submit) => {
          const first = await report();
          await submit();
          const submitted = await report();
          assert.equal(submitted.dialog, true);
          assert.equal(submitted.events.commands.length, 1);
          assert.deepEqual(submitted.events.commands[0], {
            type: "create-project",
            title: "Created",
          });
          const hidden = await action("clear");
          assert.equal(hidden.private, false);
          assert.equal(hidden.dialog, false);
          assert.equal(hidden.startup, true);
          assert.equal(hidden.refreshingShell, "true");
          assert.equal(hidden.splash, "");
          assert.equal(hidden.chrome, "#f3f3f6");
          assert.equal(hidden.connection, false);
          assert.equal(hidden.host, first.host);
          const offline = await action("offline");
          assert.equal(offline.connection, true);
          assert.equal(offline.heading, "Morphz");
          assert.equal(offline.private, false);
          await action("retry");
          assert.equal((await report()).events.refresh, 1);
          const restored = await action("restore");
          assert.equal(restored.host, first.host);
          const effects = restored.events.privateEffects.length;
          const done = await action("resolve");
          assert.equal(done.prefs.projectId, "created-project");
          assert.equal(done.prefs.view, "projects");
          assert.equal(done.prefs.projectOpen, true);
          assert.equal(done.prefs.artifactId, null);
          assert.equal(
            done.prefs.selectedConversations?.["created-project"],
            "local-dialogue",
          );
          assert.equal(done.prefs.interactions?.["created-project"], "hidden");
          assert.deepEqual(done.events.liveCreated, []);
          assert.equal(done.events.privateEffects.length, effects);
          assert.ok(done.events.writes.length > restored.events.writes.length);
          assert.equal(done.host, first.host);
        }),
    );
    await context.test(
      "living success/error keeps original dialog callback and exact local error; unloaded error cannot resurrect original dialog or banner",
      () =>
        scene(async (action, _report, submit) => {
          await submit();
          await action("restore");
          let done = await action("resolve");
          assert.deepEqual(done.events.liveCreated, [
            { id: "created-project", kind: "project" },
          ]);
          assert.equal(done.dialog, false);
          await submit();
          await action("scheduler-hold");
          try {
            done = await action("reject");
            assert.equal(done.dialog, true);
            assert.equal(
              done.alert,
              "exact create failure",
              JSON.stringify({
                schedulerHeld: done.schedulerHeld,
                heldReactTasks: done.heldReactTasks,
              }),
            );
            assert.equal(done.schedulerHeld, true);
          } finally {
            await action("scheduler-release");
          }
          assert.equal(done.events.commands.length, 2);
          await submit();
          await action("clear");
          done = await action("reject");
          assert.equal(done.dialog, false);
          assert.equal(done.alert, "");
          assert.equal(done.private, false);
        }),
    );
    await context.test(
      "document creation retains its original operation/draft-clear contract and never receives project continuation authority",
      () =>
        scene(async (action, report, _submit) => {
          await action("create", "document");
          // The actual document editor's controls/submit path remain unchanged.
          // Trigger through its native input events, not by invoking submit directly.
          // Scene actions below are intentionally limited to the controlled fixture.
          await action("document-input");
          const submitted = await report();
          assert.deepEqual(submitted.events.commands[0], {
            type: "create-artifact",
            projectId: "first-project",
            title: "Document",
            content: { kind: "document", markdown: "Unsent original" },
          });
          await action("clear");
          await action("restore");
          const before = await report(),
            done = await action("resolve");
          assert.deepEqual(done.prefs, before.prefs);
          assert.deepEqual(done.events.writes, before.events.writes);
          assert.deepEqual(done.events.liveCreated, []);
        }),
    );
    await context.test(
      "same-session target revocation and later human navigation reject old project completion without replacing any original route",
      async () => {
        for (const mode of ["revoke", "human"])
          await scene(async (action, report, submit) => {
            await submit();
            await action("clear");
            await action(mode === "revoke" ? "revoke" : "restore");
            if (mode === "human") await action("human");
            const before = await report(),
              done = await action("resolve");
            assert.deepEqual(done.prefs, before.prefs);
            assert.deepEqual(done.events.writes, before.events.writes);
            assert.deepEqual(done.events.liveCreated, []);
          });
      },
    );
    await context.test(
      "logout, CSRF rotation and identity A→B→A destroy the old Host incarnation; matching IDs never revive its queued completion",
      async () => {
        for (const mode of ["logout", "session", "identity"])
          await scene(async (action, report, submit) => {
            const first = await report();
            await submit();
            await action(mode, mode === "identity" ? "B" : null);
            if (mode === "logout")
              assert.equal((await report()).heading, "登录 Morphz");
            await action("restore");
            const before = await report();
            assert.notEqual(before.host, first.host);
            const done = await action("resolve");
            assert.deepEqual(done.prefs, before.prefs);
            assert.deepEqual(done.events.writes, before.events.writes);
            assert.deepEqual(done.events.liveCreated, []);
          });
      },
    );
    await context.test(
      "aborted suspended identity render cannot retire the still-committed A Host; urgent A return preserves it and its pending approved continuation",
      () =>
        scene(async (action, report, submit) => {
          const first = await report();
          await submit();
          await action("speculative");
          let current = await report();
          assert.ok(current.suspendedRenders > 0);
          assert.equal(current.host, first.host);
          assert.equal(current.private, true);
          current = await action("cancel-speculative");
          assert.equal(current.host, first.host);
          await action("restore");
          const done = await action("resolve");
          assert.equal(done.host, first.host);
          assert.equal(done.prefs.projectId, "created-project");
        }),
    );
    await context.test(
      "cold-start and post-logout login show StartupSplashOverlay, whereas in-session boot clears stay quiet without 3D splash",
      () =>
        scene(async (action, report) => {
          const initial = await report();
          assert.equal(initial.private, true);
          assert.equal(initial.splash, "");

          // 1) In-session boot clear (e.g. access_revision refresh / clearProtectedProjection):
          // unmounts private tree immediately, never mounts StartupSplashOverlay, and shows
          // lightweight refresh indicator only after 300ms.
          const clearing = await action("clear");
          assert.equal(clearing.private, false);
          assert.equal(clearing.startup, true);
          assert.equal(clearing.refreshingShell, "true");
          assert.equal(clearing.splash, "");
          assert.equal(clearing.refreshStatus, "");
          assert.equal(clearing.chrome, "#f3f3f6");
          assert.equal(clearing.host, initial.host);

          await new Promise((resolve) => setTimeout(resolve, 300));
          const refreshDeadline = Date.now() + 2_000;
          let slowRefresh = await report();
          while (
            slowRefresh.refreshStatus === "" &&
            Date.now() < refreshDeadline
          ) {
            assert.equal(slowRefresh.splash, "");
            assert.equal(slowRefresh.refreshingShell, "true");
            await new Promise((resolve) => setTimeout(resolve, 50));
            slowRefresh = await report();
          }
          assert.equal(slowRefresh.splash, "");
          assert.equal(slowRefresh.refreshingShell, "true");
          assert.equal(slowRefresh.refreshStatus, "正在同步工作空间…");

          const recovered = await action("restore");
          assert.equal(recovered.private, true);
          assert.equal(recovered.splash, "");
          assert.equal(recovered.host, initial.host);

          // 2) Full logout resets identity; re-entering connection before boot triggers
          // first-launch StartupSplashOverlay again.
          const loggedOut = await action("logout");
          assert.equal(loggedOut.heading, "登录 Morphz");
          assert.equal(loggedOut.private, false);

          const freshConnecting = await action("reconnect");
          assert.equal(freshConnecting.private, false);
          assert.equal(freshConnecting.startup, true);
          assert.equal(freshConnecting.refreshingShell, "");
          assert.equal(freshConnecting.splash, "visible");
          assert.equal(freshConnecting.chrome, "#f3f6fa");

          const relogged = await action("restore");
          assert.equal(relogged.private, true);
          assert.notEqual(relogged.host, initial.host);
        }),
    );
  },
);
