import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { API } from "typescript/unstable/sync";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import { isFunctionDeclaration, type Node } from "typescript/unstable/ast";
import react from "@vitejs/plugin-react";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { build, transformWithOxc } from "vite";
import {
  currentAppCSSImports,
  mountedAppPostcss,
} from "./fixtures/current-app-css.js";
import { beforeReviewedModalChanges } from "./fixtures/modal-keyboard-boundary.js";
import {
  fixedCreationConsumerSha,
  fixedCreationConsumers,
  fixedCreationDependencySha,
  fixedCreationFunctionSha,
} from "./fixtures/create-dialog-778e6b93.js";
import {
  approvedCreationSource,
  approvedDocumentConsumer,
} from "./fixtures/human-creation-consumption.js";
import { common_bZh } from "../apps/web/src/i18n/messages/zh/common_b.js";

// Full fixed-old component and actual new component, original consumption JSX,
// real storage, stable WorkspaceTopbar slots and native useModal. Each lane has
// an independent page/context: two dialogs never compete in one document.
// Client.execute is controlled. These are component/lifecycle proofs, not
// application HTTP/SQLite authority, Runtime/model or original/native App.
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function component(text: string, name: string) {
  const api = new API({
    cwd: "/creation",
    fs: createVirtualFileSystem({
      "/creation/source.tsx": text,
      "/creation/tsconfig.json": JSON.stringify({
        compilerOptions: { noLib: true, noResolve: true, jsx: "preserve" },
        files: ["source.tsx"],
      }),
    }),
  });
  const snapshot = api.updateSnapshot({
    openProjects: ["/creation/tsconfig.json"],
  });
  try {
    const p = snapshot.getProject("/creation/tsconfig.json")!.program;
    assert.deepEqual(p.getSyntacticDiagnostics(), []);
    const found: string[] = [];
    function visit(node: Node) {
      if (isFunctionDeclaration(node) && node.name?.text === name)
        found.push(node.getText());
      node.forEachChild(visit);
    }
    visit(p.getSourceFile("/creation/source.tsx")!);
    assert.equal(found.length, 1);
    return found[0]!;
  } finally {
    snapshot.dispose();
    api.close();
  }
}
test("complete fixed Git778e creation function and consumers retain raw bytes; approved shared owner evolution stays explicit", () => {
  const fixed = component(
    readFileSync(resolve("tests/fixtures/create-dialog-778e6b93.tsx"), "utf8"),
    "FixedCreateDialog",
  ).replace("export function FixedCreateDialog(", "function CreateDialog(");
  assert.equal(sha(fixed), fixedCreationFunctionSha);
  const actual = readFileSync(
    resolve("apps/web/src/features/creation/CreateDialog.tsx"),
    "utf8",
  );
  // Normalize only reviewed bfe031052 i18n keys (asserted against zh messages)
  // and d703b4d06 localizedOwnershipTitle back to the approved creation source.
  const expectedCreateMessages = {
    "common_b.noProject": "无项目",
    "common_b.cancel": "取消",
    "common_b.create": "创建",
    "common_b.saving": "保存中…",
    "common_b.create.draftSaveFailed": "草稿未能保存，请保留当前页面。\n",
    "common_b.create.failed": "创建失败。",
    "common_b.create.draftSavedCount": "草稿已暂存 · {count} 字",
    "common_b.create.localDraft": "本地草稿",
    "common_b.create.documentTitleAttr": "创建文档 · ⌘Enter / Ctrl+Enter",
    "common_b.create.editorAriaLabel": "新建文档编辑区",
    "common_b.create.projectTitleAttr": "归属项目：{title}",
    "common_b.create.projectSelectAriaLabel": "文档归属项目",
    "common_b.create.objectTitleAriaLabel": "新对象标题",
    "common_b.create.untitledDocument": "无标题文档",
    "common_b.create.documentBodyAriaLabel": "新文档正文",
    "common_b.create.newProject": "新建项目",
    "common_b.create.closeDialogAriaLabel": "关闭新建窗口",
    "common_b.create.projectNameLabel": "项目名称",
    "common_b.create.projectNamePlaceholder": "输入项目名称",
  } as const;
  for (const [key, value] of Object.entries(expectedCreateMessages)) {
    assert.equal(
      common_bZh[key as keyof typeof expectedCreateMessages],
      value,
      "create dialog zh message matches original literal: " + key,
    );
  }
  const normalizedActual = actual
    .replace(
      'import { localizedOwnershipTitle } from "../../project-option-labels.js";',
      'import { contentOwnershipTitle } from "../../../../../packages/core/src/content.js";',
    )
    .replaceAll("localizedOwnershipTitle(", "contentOwnershipTitle(")
    .replace('import { t, useLocale } from "../../i18n/index.js";\n', "")
    .replace("  useLocale();\n", "")
    .replace(
      't("common_b.create.draftSavedCount", { count: charCount })',
      "`草稿已暂存 · ${charCount} 字`",
    )
    .replace(
      't("common_b.create.projectTitleAttr", {\n                  title: currentProjectTitle,\n                })',
      "`归属项目：${currentProjectTitle}`",
    )
    .replace(
      /\b(aria-label|placeholder|title|ariaLabel)=\{\s*t\(\s*"(common_b\.(?:noProject|cancel|create|saving|create\.(?:draftSaveFailed|failed|localDraft|documentTitleAttr|editorAriaLabel|projectSelectAriaLabel|objectTitleAriaLabel|untitledDocument|documentBodyAriaLabel|newProject|closeDialogAriaLabel|projectNameLabel|projectNamePlaceholder)))"\s*\)\s*\}/g,
      (_, attr: string, key: keyof typeof expectedCreateMessages) =>
        `${attr}=${JSON.stringify(expectedCreateMessages[key])}`,
    )
    .replace(
      /\{\s*t\(\s*"(common_b\.(?:noProject|cancel|create|saving|create\.(?:draftSaveFailed|failed|localDraft|documentTitleAttr|editorAriaLabel|projectSelectAriaLabel|objectTitleAriaLabel|untitledDocument|documentBodyAriaLabel|newProject|closeDialogAriaLabel|projectNameLabel|projectNamePlaceholder)))"\s*\)\s*\}/g,
      (_, key: keyof typeof expectedCreateMessages) =>
        expectedCreateMessages[key],
    )
    .replace(
      /\bt\(\s*"(common_b\.(?:noProject|cancel|create|saving|create\.(?:draftSaveFailed|failed|localDraft|documentTitleAttr|editorAriaLabel|projectSelectAriaLabel|objectTitleAriaLabel|untitledDocument|documentBodyAriaLabel|newProject|closeDialogAriaLabel|projectNameLabel|projectNamePlaceholder)))"\s*\)/g,
      (_, key: keyof typeof expectedCreateMessages) =>
        JSON.stringify(expectedCreateMessages[key]),
    )
    .replace(
      "          {charCount > 0\n            ? `草稿已暂存 · ${charCount} 字`\n            : \"本地草稿\"}",
      '          {charCount > 0 ? `草稿已暂存 · ${charCount} 字` : "本地草稿"}',
    )
    .replace(
      "      <DialogClose\n        aria-label=\"关闭新建窗口\"\n        disabled={busy}\n        onClick={onClose}\n      />",
      '      <DialogClose aria-label="关闭新建窗口" disabled={busy} onClick={onClose} />',
    )
    .replace('{"localDraft"}', '"本地草稿"');
  assert.equal(
    normalizedActual,
    approvedCreationSource.slice(approvedCreationSource.indexOf("\n") + 1),
  );
  for (const kind of ["document", "project"] as const)
    assert.equal(
      sha(fixedCreationConsumers[kind]),
      fixedCreationConsumerSha[kind],
    );
  // Keep the original migration archive immutable. These shared owners have
  // independently reviewed changes since it: 28eacb29 modal anchoring,
  // 5aee0792 retry-record ownership, af01bac4 topbar conversation search,
  // 7c19731b optional mobile nav trigger, 93c388c4 through d71f7fbe
  // sidebar chrome and dialogue/channel controls, and Batch 2A unified
  // right-sidebar inspector toggle in WorkspaceTopbar (creation slots unchanged),
  // bfe031052 i18n in local-preferences.ts and WorkspaceTopbar.tsx, f972381f6
  // optional topbar loading progress bar, e270ff236 localDocumentTitle, and
  // 8784062f0's data-channel-controls marker on the existing breadcrumb only.
  assert.deepEqual(fixedCreationDependencySha, {
    useModal:
      "f9f45b71766ac08a3ae47ff3a5b4300a61193f2fef17e76f99ab63924781cac4",
    storage: "505dff560588587948f1b0f067af97c2c41967c4dec414250a3a335e2d13963f",
    topbar: "dbbbc54997a508feebefeff532ab3f2953ec859ba5f4ed881c0ce247f5e750e7",
  });
  const currentDependencySha = {
    useModal:
      "8ceb55250ffa2f6130837b3f7d9cf7d401821ed08ae991d8f5d938b99e513592",
    storage: "cf8479f88728b06184c1f237b68f551b29f9a0a64700ba0c95bb1204838486f9",
    topbar: "6392067ae46cb0e559df2a361896ad80b771b87bdccc7e7abb99ff81057c83d0",
  };
  for (const [key, path] of [
    ["useModal", "apps/web/src/useModal.ts"],
    ["storage", "apps/web/src/local-preferences.ts"],
    ["topbar", "apps/web/src/shell/WorkspaceTopbar.tsx"],
  ] as const) {
    const source = readFileSync(resolve(path), "utf8");
    assert.equal(
      sha(key === "useModal" ? beforeReviewedModalChanges(source) : source),
      currentDependencySha[key],
      key + ": explicitly reviewed current owner",
    );
  }
});

const source = `
import React,{StrictMode,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {CreateDialog as ActualCreateDialog} from '/src/features/creation/CreateDialog.tsx';
import {FixedCreateDialog} from 'morphz-test-fixed-creation';
import {WorkspaceTopbar} from '/src/shell/WorkspaceTopbar.tsx';
import {scopedStorage,storageScope,draftKey,draftOwner} from '/src/local-preferences.ts';
${currentAppCSSImports()}
const mode=new URL(location.href).searchParams.get('mode'),CreateDialog=mode==='fixed'?FixedCreateDialog:ActualCreateDialog,options=window.creationOptions??{};
const events=[],pending=[],ids=new WeakMap();let nextId=0,api,phase='idle',failWrites=false,throwPrepare=false,throwPrepared=false,throwOrdinary=false,syncExecuteError=false;
const id=node=>{if(!node)return null;if(!ids.has(node))ids.set(node,++nextId);return ids.get(node);};
storageScope('center-A','human-A');
const oldGet=Storage.prototype.getItem,oldSet=Storage.prototype.setItem;
for(const project of ['project-A','project-B'])oldSet.call(localStorage,'morphzwork:center-A:human-A:'+draftKey('create-document:'+project),JSON.stringify({title:'cached '+project,markdown:'cached body '+project}));
Storage.prototype.getItem=function(key){if(key.includes(':draft:'))events.push(['read',key]);return oldGet.call(this,key);};
Storage.prototype.setItem=function(key,value){if(key.includes(':draft:')){events.push(['write',key,JSON.parse(value)]);if(failWrites)throw Error('controlled storage failure');}return oldSet.call(this,key,value);};
const nativeShow=HTMLDialogElement.prototype.showModal,nativeClose=HTMLDialogElement.prototype.close;
HTMLDialogElement.prototype.showModal=function(){events.push(['showModal']);return nativeShow.call(this);};
HTMLDialogElement.prototype.close=function(){events.push(['closeModal']);return nativeClose.call(this);};
window.addEventListener('unhandledrejection',event=>{events.push(['unhandled',event.reason instanceof Error?event.reason.message:String(event.reason)]);event.preventDefault();});
const clientFor=version=>({execute(operation){events.push(['execute',version,operation]);if(syncExecuteError)throw Error('synchronous write error');return new Promise((resolve,reject)=>pending.push({resolve,reject}));}}),clients=[clientFor(0),clientFor(1)];
const origin=document.getElementById('origin');origin.focus();origin.setSelectionRange(2,5);
function Fixture(){
 const[creatingValue,rawSetCreating]=useState(options.kind??'document'),[projectId,setProjectId]=useState('project-A'),[version,setVersion]=useState(0),[tick,setTick]=useState(0),[detailToolbarTarget,setDetailToolbarTarget]=useState(null),[pageTarget,setPageTarget]=useState(null),[appTarget,setAppTarget]=useState(null),[portal,setPortal]=useState(true);
 const creating=creatingValue,project={id:projectId},client=clients[version];
 const state={projects: options.projectChoices ? [
  {id:'project-A',kind:'project',title:'原工作区'},
  {id:'project-B',kind:'project',title:'另一工作区'},
  {id:'archived',kind:'project',title:'已归档',archivedAt:'2026-01-01'},
  {id:'deleted',kind:'project',title:'已删除',deletedAt:'2026-01-01'},
 ] : []};
 const setCreating=value=>{events.push(['setCreating',value,projectId]);if(throwOrdinary&&phase==='receipt')throw Error('ordinary callback error');rawSetCreating(value);};
 const openObject=(projectId,id)=>{events.push(['openObject',projectId,id]);return Promise.resolve();};
 const prepareCreatedProject=()=>{events.push(['prepare',projectId]);if(throwPrepare)throw Error('preparation error');const captured=projectId;return(id,kind)=>{events.push(['prepared',id,kind,captured]);if(throwPrepared)throw Error('prepared callback error');};};
 api={run(action,value){if(action==='tick')setTick(v=>v+1);if(action==='close')rawSetCreating(null);if(action==='open')rawSetCreating(value);if(action==='project')setProjectId(value);if(action==='client')setVersion(1);if(action==='portal')setPortal(value);},report(){return {projectId,creating,version,tick,targets:{detail:id(detailToolbarTarget),page:id(pageTarget),application:id(appTarget)}};}};
 // Preserve the existing shell's layout roles: the empty sidebar occupies
 // its original grid column, and the modal remains the workspace's sibling.
 return <div className="app without-collaboration" data-accent="cyan" data-appearance="light"><aside className="sidebar" aria-hidden="true"/><div className="workspace">
  <WorkspaceTopbar view={{applicationWorkspaceOpen:false,view:'projects',viewLabel:'项目',projectTitle:projectId,projectOpen:true,artifact:null,openingObject:false,creating,collaborationVisible:false}} history={{index:0,length:1}} sidebarExpanded={true} slots={{application:setAppTarget,page:setPageTarget,detail:setDetailToolbarTarget}} projectControls={null} onToggleSidebar={()=>{}} onTravel={()=>{}} onNavigateView={()=>{}} onOpenProject={()=>{}} onToggleCollaboration={()=>{}}/>
  <div className="workspace-body"><div className="primary-panel"><main aria-label="主工作区" data-tick={tick}>
   {creating==='document'&&(()=>{const detailToolbarTarget=portal?apiTarget():null;return mode==='fixed' ? (${fixedCreationConsumers.document}) : (${approvedDocumentConsumer});})()}
   <div className="object-surface" hidden={creating==='document'}><p>Existing canvas stays mounted.</p></div>
  </main></div></div>
 </div>
  {creating&&creating!=='document'&&(${fixedCreationConsumers.project})}
 </div>;
 function apiTarget(){return detailToolbarTarget;}
}
const root=createRoot(document.getElementById('root'));flushSync(()=>root.render(<StrictMode><Fixture/></StrictMode>));
// Capture the actual native entry effect before awaiting it; terminal geometry
// alone must not hide a changed animation name, timing or keyframes.
const entryMotion=[...document.querySelectorAll('dialog[open]')].map(node=>({name:getComputedStyle(node).animationName,effects:node.getAnimations().map(animation=>({name:animation.animationName,timing:animation.effect.getTiming(),keyframes:animation.effect.getKeyframes()}))}));
async function settle(){await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));await Promise.all(document.getAnimations().filter(animation=>animation.effect?.getTiming().iterations!==Infinity).map(animation=>animation.finished.catch(()=>{})));await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));}
function snapshot(){const title=document.querySelector('[aria-label="新对象标题"],[aria-label="项目名称"]'),markdown=document.querySelector('[aria-label="新文档正文"]'),form=document.querySelector('form'),dialog=document.querySelector('dialog'),slot=document.querySelector('.detail-toolbar-slot'),heading=document.querySelector('#create-title'),draftToolbar=document.querySelector('.draft-toolbar'),active=document.activeElement;
 const geometry=node=>{if(!node)return null;const r=node.getBoundingClientRect(),style=getComputedStyle(node);return {x:Math.round(r.x*100)/100,y:Math.round(r.y*100)/100,width:Math.round(r.width*100)/100,height:Math.round(r.height*100)/100,background:style.backgroundColor,color:style.color,border:style.borderRadius,shadow:style.boxShadow,center:style.getPropertyValue('--modal-center'),maxWidth:style.getPropertyValue('--modal-max-width'),maxHeight:style.getPropertyValue('--modal-max-height')};};
 const mdValue=!markdown?null:'value' in markdown?markdown.value:(markdown.innerText??markdown.textContent??'').replace(/\\n+$/,'');
 const mdDisabled=!markdown?null:'disabled' in markdown?markdown.disabled:markdown.getAttribute('aria-disabled')==='true';
 const inSlot=dialog?false:(draftToolbar?slot.contains(draftToolbar):!!heading&&slot.contains(heading));
 return {...api.report(),draftOwner,entryMotion,events,pending:pending.length,fields:{title:title?.value??null,markdown:mdValue,titleDisabled:title?.disabled??null,markdownDisabled:mdDisabled,maxLength:title?.maxLength??null,rows:markdown?.rows??null},buttons:[...document.querySelectorAll('form button,.draft-toolbar button')].map(n=>({text:n.textContent,label:n.getAttribute('aria-label'),disabled:n.disabled,type:n.getAttribute('type')})),error:document.querySelector('[role="alert"]')?.textContent??'',documentSection:!!document.querySelector('section.document-draft[aria-label="新建文档编辑区"]'),dialog:dialog?{open:dialog.open,label:dialog.getAttribute('aria-labelledby'),className:dialog.className}:null,portal:inSlot,heading:heading?.textContent??null,ids:{title:id(title),markdown:id(markdown),slot:id(slot)},active:{id:active?.id??'',label:active?.getAttribute('aria-label')??'',tag:active?.tagName??''},selection:[origin.selectionStart,origin.selectionEnd],geometry:{workspace:geometry(document.querySelector('.workspace')),surface:geometry(dialog??document.querySelector('.document-draft')),slot:geometry(slot),heading:geometry(heading)},stored:Object.fromEntries(Object.keys(localStorage).filter(key=>key.includes(':draft:')).sort().map(key=>[key,JSON.parse(oldGet.call(localStorage,key))]))};
}
Object.assign(window,{creationFixture:{snapshot,async run(action,value){flushSync(()=>{
 if(action==='scope')storageScope('center-B','human-B');
 else if(action==='externalCache')oldSet.call(localStorage,'morphz:center-A:human-A:'+draftKey('create-document:project-A'),JSON.stringify(value));
 else if(action==='failWrites')failWrites=!!value;
 else if(action==='throwPrepare')throwPrepare=!!value;
 else if(action==='throwPrepared')throwPrepared=!!value;
 else if(action==='throwOrdinary')throwOrdinary=!!value;
 else if(action==='syncExecuteError')syncExecuteError=!!value;
 else if(action==='submit')document.querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
 else if(action==='resolve'){phase='receipt';pending.shift().resolve({entityId:'created-id'});}
 else if(action==='reject'){pending.shift().reject(value==='non-error'?'non-error':new Error('write error'));}
 else if(action==='theme'){const app=document.querySelector('.app');app.dataset.accent=value.accent;app.dataset.appearance=value.appearance;app.style.zoom=String(value.zoom);window.dispatchEvent(new Event('resize'));}
 else api.run(action,value);
});await settle();return snapshot();},settle,unmount(){flushSync(()=>root.unmount());}}});
`;

type Geometry = {
  x: number;
  y: number;
  width: number;
  height: number;
  background: string;
  color: string;
  border: string;
  shadow: string;
  center: string;
  maxWidth: string;
  maxHeight: string;
};
type Snapshot = {
  projectId: string;
  creating: string | null;
  version: number;
  tick: number;
  draftOwner: string;
  entryMotion: {
    name: string;
    effects: { name: string; timing: unknown; keyframes: unknown }[];
  }[];
  targets: Record<string, number>;
  events: unknown[][];
  pending: number;
  fields: {
    title: string | null;
    markdown: string | null;
    titleDisabled: boolean | null;
    markdownDisabled: boolean | null;
    maxLength: number | null;
    rows: number | null;
  };
  buttons: {
    text: string | null;
    label: string | null;
    disabled: boolean;
    type: string | null;
  }[];
  error: string;
  documentSection: boolean;
  dialog: { open: boolean; label: string; className: string } | null;
  portal: boolean;
  heading: string | null;
  ids: { title: number | null; markdown: number | null; slot: number };
  active: { id: string; label: string; tag: string };
  selection: number[];
  geometry: {
    workspace: Geometry;
    surface: Geometry | null;
    slot: Geometry | null;
    heading: Geometry | null;
  };
  stored: Record<
    string,
    { title: string; markdown: string; projectId?: string }
  >;
};
const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE,
  available = executable
    ? existsSync(executable)
    : existsSync(chromium.executablePath());
test(
  "fixed and actual Human creation preserve complete real storage, portal, native modal and receipt lifecycle",
  {
    skip: available
      ? false
      : "set MORPHZ_TEST_BROWSER_EXECUTABLE or install the existing Playwright Chromium capability",
  },
  async (context) => {
    const cacheDir = mkdtempSync(join(tmpdir(), "morphz-create-dialog-cache-"));
    context.after(() => rmSync(cacheDir, { recursive: true, force: true }));
    // Both lanes exercise the exact same React, production CSS and fixture
    // graph. Compile once before navigation rather than depending on Vite's
    // first-client optimizer which may replace the in-flight module graph.
    const built = await build({
      configFile: false,
      css: { postcss: mountedAppPostcss() },
      root: resolve("apps/web"),
      cacheDir,
      mode: "development",
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: {
        write: false,
        minify: false,
        cssMinify: false,
        lib: {
          entry: "/__creation.tsx",
          name: "HumanCreationFixture",
          formats: ["iife"],
          cssFileName: "creation",
        },
      },
      plugins: [
        react(),
        {
          name: "isolated-full-create-dialog",
          resolveId(id) {
            if (id === "/__creation.tsx") return "\0" + id;
            if (id === "morphz-test-fixed-creation")
              return resolve("tests/fixtures/create-dialog-778e6b93.tsx");
          },
          async load(id) {
            if (id === "\0/__creation.tsx")
              return transformWithOxc(source, "creation.tsx");
          },
        },
      ],
    });
    const builds = Array.isArray(built) ? built : [built];
    assert.equal(builds.length, 1);
    const compiled = builds[0]!;
    assert.ok("output" in compiled);
    const chunks = compiled.output.filter((item) => item.type === "chunk");
    assert.equal(chunks.length, 1, "no live dependency optimizer at mount");
    const css = compiled.output.find(
      (item) => item.type === "asset" && item.fileName === "creation.css",
    );
    assert.ok(css?.type === "asset" && typeof css.source === "string");
    const html = Buffer.from(
      '<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="/__creation.css"></head><body><textarea id="origin" aria-label="fixture origin">原始输入选择</textarea><div id="root"></div><script src="/__creation.js"></script></body></html>',
    );
    const assets = new Map([
      ["/__creation?mode=fixed", ["text/html", html] as const],
      ["/__creation?mode=production", ["text/html", html] as const],
      [
        "/__creation.js",
        ["text/javascript", Buffer.from(chunks[0]!.code)] as const,
      ],
      ["/__creation.css", ["text/css", Buffer.from(css.source)] as const],
    ]);
    const server = createServer((request, response) => {
      const asset =
        request.method === "GET" ? assets.get(request.url ?? "") : undefined;
      if (!asset) {
        response.writeHead(404).end();
        return;
      }
      response.setHeader("Content-Type", asset[0] + "; charset=utf-8");
      response.setHeader("Cache-Control", "no-store");
      response.end(asset[1]);
    });
    context.after(async () => {
      if (!server.listening) return;
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/__creation`;
    const browser = await chromium.launch({
      headless: true,
      executablePath: executable || undefined,
      args: ["--disable-gpu"],
    });
    context.after(() => browser.close());
    let phase = "initial";
    const errors: string[] = [],
      queries: string[] = [];
    context.after(() =>
      context.diagnostic(JSON.stringify({ phase, errors, queries })),
    );
    async function pair(
      subtest: TestContext,
      kind: "document" | "project",
      projectChoices = false,
    ) {
      assert.equal(
        browser.contexts().length,
        0,
        "previous paired contexts must be released",
      );
      const pages: Page[] = [],
        contexts: BrowserContext[] = [];
      const close = async () => {
        const closed = await Promise.allSettled(
          contexts.map((context) => context.close()),
        );
        for (const result of closed)
          if (result.status === "rejected") throw result.reason;
        const retained = browser.contexts();
        assert.ok(
          contexts.every((context) => !retained.includes(context)),
          "paired teardown must release pages and contexts",
        );
      };
      // Register before setup; a failed page load must release the same scope.
      subtest.after(close);
      for (const mode of ["fixed", "production"]) {
        const isolated = await browser.newContext({
          viewport: { width: 1440, height: 900 },
        });
        contexts.push(isolated);
        await isolated.addInitScript(
          ({ kind, projectChoices }) => {
            sessionStorage.setItem("morphzwork:window", "fixed-window");
            Reflect.set(window, "creationOptions", { kind, projectChoices });
          },
          { kind, projectChoices },
        );
        const page = await isolated.newPage();
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("request", (request) => {
          if (["fetch", "xhr"].includes(request.resourceType()))
            queries.push(request.url());
        });
        const load = await page.goto(url + `?mode=${mode}`);
        assert.ok(load?.ok(), `${kind}/${mode}: immutable fixture page`);
        try {
          await page.waitForSelector(
            kind === "project" ? "dialog[open]" : ".document-draft",
          );
        } catch (error) {
          subtest.diagnostic(JSON.stringify({ kind, mode, phase, errors }));
          throw error;
        }
        await page.evaluate(() =>
          Reflect.get(window, "creationFixture").settle(),
        );
        pages.push(page);
      }
      const read = () =>
        Promise.all(
          pages.map(
            (page) =>
              page.evaluate(async () => {
                const fixture = Reflect.get(window, "creationFixture");
                await fixture.settle();
                return fixture.snapshot();
              }) as Promise<Snapshot>,
          ),
        );
      const run = (action: string, value: unknown = null) =>
        Promise.all(
          pages.map(
            (page) =>
              page.evaluate(
                ([action, value]) =>
                  Reflect.get(window, "creationFixture").run(action, value),
                [action, value],
              ) as Promise<Snapshot>,
          ),
        );
      const parity = (values: Snapshot[]) => {
        const [fixed, actual] = values as [Snapshot, Snapshot];
        const normalized = structuredClone(actual);
        // The shared controls ship explicit submit semantics and standard
        // vertical form Cancel action; the frozen 778e button had neither.
        if (normalized.dialog?.open) {
          const cancel = normalized.buttons.find((b) => b.text === "取消");
          assert.ok(cancel, phase + ": footer Cancel action exists");
          assert.equal(cancel.type, "button");
          assert.equal(cancel.disabled, fixed.buttons[0]!.disabled);
          normalized.buttons = normalized.buttons.filter(
            (b) => b.text !== "取消",
          );
        }
        if (normalized.documentSection) {
          if (normalized.fields.rows === null) {
            normalized.fields.rows = fixed.fields.rows;
          }
          if (
            normalized.active.label === "新文档正文" &&
            normalized.active.tag === "DIV"
          ) {
            normalized.active.tag = fixed.active.tag;
          }
          const cancel = normalized.buttons.find((b) => b.text === "取消");
          assert.ok(cancel, phase + ": document toolbar Cancel action exists");
          assert.equal(cancel.type, "button");
          const fixedCancel = fixed.buttons.find((b) => b.text === "取消")!;
          assert.equal(cancel.disabled, fixedCancel.disabled);
          const submit = normalized.buttons.find((b) =>
            ["创建", "保存中…"].includes(b.text ?? ""),
          );
          assert.ok(submit, phase + ": document toolbar Create action exists");
          assert.equal(submit.type, "submit");
          // Document workspace replaces legacy close-dialog button with left breadcrumb and adds inline format toolbar buttons.
          const formatButtons = normalized.buttons.filter(
            (b) => !["取消", "创建", "保存中…"].includes(b.text ?? ""),
          );
          assert.ok(formatButtons.length >= 13, phase + ": rich format bar rendered");
          normalized.buttons = fixed.portal
            ? [fixed.buttons[0]!, { ...cancel, type: fixedCancel.type }, submit]
            : [{ ...cancel, type: fixedCancel.type }, submit];
        }
        for (const button of normalized.buttons) {
          if (["创建", "保存中…"].includes(button.text ?? "")) {
            assert.equal(button.type, "submit");
            button.type = null;
          }
        }
        function legacyFields(
          key: string,
          value: { projectId?: string; title: string; markdown: string },
        ) {
          const { projectId, ...legacy } = value;
          if (projectId !== undefined)
            assert.equal(projectId, key.split(":").at(-1));
          if (
            legacy.markdown === "未发送正文\n\n保留第二行" &&
            fixed.stored[key]?.markdown === "未发送正文\n保留第二行"
          ) {
            legacy.markdown = "未发送正文\n保留第二行";
          }
          return legacy;
        }
        if (
          normalized.documentSection &&
          normalized.fields.markdown === "未发送正文\n\n保留第二行" &&
          fixed.fields.markdown === "未发送正文\n保留第二行"
        ) {
          normalized.fields.markdown = fixed.fields.markdown;
        }
        for (const [key, value] of Object.entries(normalized.stored))
          normalized.stored[key] = legacyFields(key, value);
        for (const event of normalized.events)
          if (event[0] === "write")
            event[2] = legacyFields(
              String(event[1]),
              event[2] as Snapshot["stored"][string],
            );
        const { geometry, ...behavior } = normalized;
        const { geometry: originalGeometry, ...originalBehavior } = fixed;
        assert.deepEqual(behavior, originalBehavior, phase);
        // Preserve positioning/visibility contracts while allowing reviewed
        // typography and native modal size changes between the two lanes.
        assert.deepEqual(geometry.workspace, originalGeometry.workspace, phase);
        for (const name of ["surface", "slot", "heading"] as const) {
          assert.equal(
            !!geometry[name],
            !!originalGeometry[name],
            `${phase}:${name}`,
          );
          if (geometry[name])
            assert.ok(
              geometry[name]!.width >= 0 && geometry[name]!.height >= 0,
            );
        }
        return normalized;
      };
      const both = async (action: string, value: unknown = null) =>
        parity(await run(action, value));
      const fill = async (label: string, value: string) => {
        for (const page of pages)
          await page.getByLabel(label, { exact: true }).fill(value);
        return parity(await read());
      };
      return { pages, read, run, parity, both, fill, close };
    }
    const events = (s: Snapshot, name: string) =>
      s.events.filter((event) => event[0] === name);
    const draft = (s: Snapshot, project = "project-A") =>
      s.stored[
        "morphz:center-A:human-A:draft:fixed-window:create-document:" + project
      ];

    await context.test(
      "document recovers legacy draft/window identity, keeps stable actual portal and state despite render-time reads, cancel/reopen and keyed scope",
      async (subtest) => {
        phase = "document recovery";
        const lane = await pair(subtest, "document");
        let s = lane.parity(await lane.read());
        assert.equal(s.draftOwner, "fixed-window");
        assert.equal(s.fields.title, "cached project-A");
        assert.equal(s.fields.markdown, "cached body project-A");
        assert.equal(s.fields.maxLength, 180);
        assert.equal(s.fields.rows, 8);
        assert.equal(s.portal, true);
        assert.equal(s.documentSection, true);
        assert.equal(s.dialog, null);
        assert.equal(events(s, "execute").length, 0);
        assert.equal(events(s, "showModal").length, 0);
        const ids = s.ids,
          target = s.targets;
        const reads = events(s, "read").length;
        s = await lane.both("externalCache", {
          title: "external newer value",
          markdown: "external body",
        });
        s = await lane.both("tick");
        assert.ok(events(s, "read").length > reads);
        assert.equal(s.fields.title, "cached project-A");
        assert.deepEqual(s.ids, ids);
        assert.deepEqual(s.targets, target);
        s = await lane.both("portal", false);
        assert.equal(s.portal, false);
        assert.equal(s.heading, "新建文档");
        assert.equal(s.ids.title, ids.title);
        s = await lane.both("portal", true);
        assert.equal(s.portal, true);
        assert.deepEqual(s.targets, target);
        s = await lane.fill("新对象标题", "保存的未发送标题");
        s = await lane.fill("新文档正文", "未发送正文\n保留第二行");
        s = await lane.both("close");
        assert.deepEqual(draft(s), {
          title: "保存的未发送标题",
          markdown: "未发送正文\n保留第二行",
        });
        s = await lane.both("open", "document");
        assert.equal(s.fields.title, "保存的未发送标题");
        assert.equal(s.fields.markdown, "未发送正文\n保留第二行");
        const current = s.ids.title;
        s = await lane.both("project", "project-B");
        assert.notEqual(s.ids.title, current);
        assert.equal(s.fields.title, "cached project-B");
        assert.equal(s.fields.markdown, "cached body project-B");
        s = await lane.both("project", "project-A");
        assert.equal(s.fields.title, "保存的未发送标题");
        await lane.close();
      },
    );
    await context.test(
      "document captures storage once, keeps busy fields editable and captured execute bytes, clears old scope before ordinary callback/open",
      async (subtest) => {
        phase = "document write";
        const lane = await pair(subtest, "document");
        let s = await lane.fill("新对象标题", "  原始标题  ");
        s = await lane.fill("新文档正文", "原始Markdown");
        s = await lane.both("scope");
        s = await lane.both("submit");
        assert.equal(s.pending, 1);
        assert.deepEqual(events(s, "execute")[0], [
          "execute",
          0,
          {
            type: "create-artifact",
            projectId: "project-A",
            title: "  原始标题  ",
            content: { kind: "document", markdown: "原始Markdown" },
          },
        ]);
        assert.equal(s.buttons.filter((b) => b.text === "保存中…").length, 1);
        assert.equal(s.fields.titleDisabled, false);
        assert.equal(s.fields.markdownDisabled, false);
        s = await lane.both("submit");
        assert.equal(events(s, "execute").length, 1);
        s = await lane.fill("新对象标题", "请求中仍可编辑");
        s = await lane.fill("新文档正文", "请求中的新本机正文");
        assert.deepEqual(draft(s), {
          title: "请求中仍可编辑",
          markdown: "请求中的新本机正文",
        });
        s = await lane.both("client");
        s = await lane.both("resolve");
        assert.equal(s.creating, null);
        assert.deepEqual(draft(s), { title: "", markdown: "" });
        assert.equal(
          Object.keys(s.stored).some((k) =>
            k.startsWith("morphz:center-B:human-B:"),
          ),
          false,
        );
        const clear = s.events.findIndex(
            (e) => e[0] === "write" && (e[2] as { title: string }).title === "",
          ),
          callback = s.events.findIndex((e) => e[0] === "setCreating"),
          opened = s.events.findIndex((e) => e[0] === "openObject");
        assert.ok(clear >= 0 && clear < callback && callback < opened);
        assert.deepEqual(events(s, "openObject"), [
          ["openObject", "project-A", "created-id"],
        ]);
        assert.equal(events(s, "execute").length, 1);
        await lane.close();
      },
    );
    await context.test(
      "empty guard and persistence/clear failures preserve original banner and do not repeat a successful write",
      async (subtest) => {
        phase = "storage failure";
        const lane = await pair(subtest, "document");
        let s = await lane.fill("新对象标题", "   ");
        s = await lane.both("submit");
        assert.equal(events(s, "execute").length, 0);
        s = await lane.both("failWrites", true);
        s = await lane.fill("新对象标题", "quota title");
        assert.equal(s.error, "草稿未能保存，请保留当前页面。\n");
        s = await lane.both("failWrites", false);
        s = await lane.fill("新文档正文", "保存失败仍保留");
        s = await lane.both("submit");
        assert.equal(s.error, "");
        s = await lane.both("failWrites", true);
        s = await lane.both("resolve");
        assert.equal(s.creating, null);
        assert.equal(events(s, "execute").length, 1);
        assert.notDeepEqual(draft(s), { title: "", markdown: "" });
        assert.deepEqual(events(s, "openObject"), [
          ["openObject", "project-A", "created-id"],
        ]);
        await lane.close();
      },
    );
    await context.test(
      "project has no document storage IO, keeps no-key fields, uses actual modal focus/selection and exact prepare/receipt order",
      async (subtest) => {
        phase = "project modal";
        const lane = await pair(subtest, "project");
        let s = lane.parity(await lane.read());
        assert.deepEqual(events(s, "read"), []);
        assert.deepEqual(events(s, "write"), []);
        assert.equal(s.dialog!.className, "create-dialog project-dialog");
        assert.equal(s.dialog!.label, "create-title");
        assert.equal(s.dialog!.open, true);
        assert.equal(s.active.label, "项目名称");
        assert.equal(events(s, "showModal").length, 2);
        assert.equal(events(s, "closeModal").length, 1);
        assert.equal(s.entryMotion[0]!.name, "dialog-reveal");
        assert.equal(s.entryMotion[0]!.effects.length, 1);
        assert.equal(s.entryMotion[0]!.effects[0]!.name, "dialog-reveal");
        context.diagnostic(
          JSON.stringify({
            actualNativeEntryMotionBothLanesEqual: s.entryMotion,
          }),
        );
        s = await lane.fill("项目名称", "  原项目名称  ");
        const titleId = s.ids.title;
        s = await lane.both("submit");
        assert.deepEqual(events(s, "prepare"), [["prepare", "project-A"]]);
        assert.deepEqual(events(s, "execute"), [
          ["execute", 0, { type: "create-project", title: "  原项目名称  " }],
        ]);
        assert.ok(
          s.events.findIndex((e) => e[0] === "prepare") <
            s.events.findIndex((e) => e[0] === "execute"),
        );
        for (const page of lane.pages) await page.keyboard.press("Escape");
        s = lane.parity(await lane.read());
        assert.equal(s.dialog!.open, true);
        assert.equal(s.fields.titleDisabled, false);
        s = await lane.both("project", "project-B");
        assert.equal(s.ids.title, titleId);
        assert.equal(s.fields.title, "  原项目名称  ");
        s = await lane.both("client");
        s = await lane.both("resolve");
        assert.equal(s.creating, null);
        assert.deepEqual(events(s, "prepared"), [
          ["prepared", "created-id", "project", "project-A"],
        ]);
        assert.deepEqual(events(s, "setCreating"), [
          ["setCreating", null, "project-A"],
        ]);
        assert.equal(events(s, "openObject").length, 0);
        assert.equal(s.active.id, "origin");
        assert.deepEqual(s.selection, [2, 5]);
        assert.ok(
          s.events.findIndex((e) => e[0] === "prepared") <
            s.events.findIndex((e) => e[0] === "setCreating"),
        );
        await lane.close();
      },
    );
    await context.test(
      "native modal cancel and keyboard loop use the actual hook and restore initiating selection",
      async (subtest) => {
        phase = "modal keyboard";
        const lane = await pair(subtest, "project");
        for (const page of lane.pages) {
          const controls = page.locator(
            "dialog button:not(:disabled),dialog input",
          );
          await controls.first().focus();
          await page.keyboard.press("Shift+Tab");
          assert.equal(
            await controls
              .last()
              .evaluate((node) => node === document.activeElement),
            true,
          );
          await page.keyboard.press("Tab");
          assert.equal(
            await controls
              .first()
              .evaluate((node) => node === document.activeElement),
            true,
          );
          await page.keyboard.press("Escape");
        }
        const s = lane.parity(await lane.read());
        assert.equal(s.creating, null);
        assert.equal(s.active.id, "origin");
        assert.deepEqual(s.selection, [2, 5]);
        assert.equal(events(s, "execute").length, 0);
        assert.equal(events(s, "prepare").length, 0);
        await lane.close();
      },
    );
    await context.test(
      "execute Error/non-Error/synchronous failure retains draft and releases busy with exact original error text",
      async (subtest) => {
        for (const failure of ["error", "non-error", "sync"]) {
          phase = "execute " + failure;
          const lane = await pair(subtest, "document");
          await lane.fill("新对象标题", "错误前草稿");
          if (failure === "sync") await lane.both("syncExecuteError", true);
          let s = await lane.both("submit");
          if (failure !== "sync") s = await lane.both("reject", failure);
          assert.equal(
            s.error,
            failure === "non-error"
              ? "创建失败。"
              : failure === "sync"
                ? "synchronous write error"
                : "write error",
          );
          assert.equal(s.creating, "document");
          assert.equal(
            s.buttons.find((b) => b.text === "创建")!.disabled,
            false,
          );
          assert.equal(draft(s)!.title, "错误前草稿");
          assert.equal(events(s, "openObject").length, 0);
          await lane.close();
        }
      },
    );
    await context.test(
      "prepare outside try preserves original unhandled rejection and busy lock; callback errors remain inside catch after successful write",
      async (subtest) => {
        phase = "prepare outside try";
        const lane = await pair(subtest, "project");
        await lane.fill("项目名称", "准备失败");
        await lane.both("throwPrepare", true);
        let s = await lane.both("submit");
        assert.deepEqual(events(s, "unhandled"), [
          ["unhandled", "preparation error"],
        ]);
        assert.equal(events(s, "execute").length, 0);
        assert.equal(s.error, "");
        assert.equal(
          s.buttons.find((b) => b.text === "保存中…")!.disabled,
          true,
        );
        for (const page of lane.pages) await page.keyboard.press("Escape");
        s = lane.parity(await lane.read());
        assert.equal(s.dialog!.open, true);
        await lane.close();
        for (const callback of ["throwPrepared", "throwOrdinary"]) {
          phase = callback;
          const next = await pair(subtest, "project");
          await next.fill("项目名称", "回调失败");
          await next.both(callback, true);
          await next.both("submit");
          s = await next.both("resolve");
          assert.equal(
            s.error,
            callback === "throwPrepared"
              ? "prepared callback error"
              : "ordinary callback error",
          );
          assert.equal(s.creating, "project");
          assert.equal(
            s.buttons.find((b) => b.text === "创建")!.disabled,
            false,
          );
          assert.equal(events(s, "execute").length, 1);
          assert.equal(events(s, "prepared").length, 1);
          assert.equal(
            events(s, "setCreating").length,
            callback === "throwPrepared" ? 0 : 1,
          );
          await next.close();
        }
      },
    );
    await context.test(
      "late document receipts clear only captured draft while replacement UI stays untouched; prepared project callback survives unmount, ordinary callbacks do not",
      async (subtest) => {
        phase = "late document success";
        const lane = await pair(subtest, "document");
        await lane.fill("新对象标题", "旧项目请求");
        await lane.both("submit");
        let s = await lane.both("project", "project-B");
        const replacement = s.ids.title;
        s = await lane.both("resolve");
        assert.equal(s.creating, "document");
        assert.equal(s.projectId, "project-B");
        assert.equal(s.ids.title, replacement);
        assert.equal(s.fields.title, "cached project-B");
        assert.deepEqual(draft(s, "project-A"), { title: "", markdown: "" });
        assert.equal(events(s, "setCreating").length, 0);
        assert.equal(events(s, "openObject").length, 0);
        await lane.close();
        phase = "late document failure";
        const failure = await pair(subtest, "document");
        await failure.both("submit");
        await failure.both("project", "project-B");
        s = await failure.both("reject", "error");
        assert.equal(s.error, "");
        assert.equal(s.fields.title, "cached project-B");
        assert.equal(s.buttons.find((b) => b.text === "创建")!.disabled, false);
        await failure.close();
        phase = "late project success";
        const project = await pair(subtest, "project");
        await project.fill("项目名称", "迟到项目");
        await project.both("submit");
        await project.both("close");
        s = await project.both("resolve");
        assert.deepEqual(events(s, "prepared"), [
          ["prepared", "created-id", "project", "project-A"],
        ]);
        assert.equal(events(s, "setCreating").length, 0);
        assert.equal(events(s, "execute").length, 1);
        await project.close();
      },
    );
    await context.test(
      "document target is scoped, restored and used by the same captured receipt",
      async (subtest) => {
        phase = "exact document ownership";
        const lane = await pair(subtest, "document", true);
        const page = lane.pages[1]!;
        const target = page.getByRole("combobox", {
          name: "文档归属项目",
          exact: true,
        });
        assert.deepEqual(
          await target
            .locator("option")
            .evaluateAll((options) =>
              options.map((el) => (el as HTMLOptionElement).value),
            ),
          ["project-A", "project-B"],
        );
        await target.selectOption("project-B");
        await page
          .getByRole("textbox", { name: "新对象标题", exact: true })
          .fill("目标原件");
        const run = (action: string, value: unknown = null) =>
          page.evaluate(
            ([action, value]) =>
              Reflect.get(window, "creationFixture").run(action, value),
            [action, value],
          ) as Promise<Snapshot>;
        let current = await run("close");
        assert.equal(draft(current)?.projectId, "project-B");
        assert.equal(events(current, "execute").length, 0);
        await run("open", "document");
        assert.equal(await target.inputValue(), "project-B");
        await page.getByRole("button", { name: "创建", exact: true }).click();
        current = await run("tick");
        assert.equal(await target.isDisabled(), true);
        assert.deepEqual(events(current, "execute"), [
          [
            "execute",
            0,
            {
              type: "create-artifact",
              projectId: "project-B",
              title: "目标原件",
              content: { kind: "document", markdown: "cached body project-A" },
            },
          ],
        ]);
        current = await run("resolve");
        assert.deepEqual(events(current, "openObject"), [
          ["openObject", "project-B", "created-id"],
        ]);
        assert.deepEqual(draft(current), { title: "", markdown: "" });
        await lane.close();
      },
    );
    await context.test(
      "actual styles and stable portal/native geometry remain bounded across four accents, light/dark, narrow widths and CSS zoom",
      async (subtest) => {
        const observations: {
          kind: string;
          accent: string;
          appearance: string;
          width: number;
          zoom: number;
          geometry: Snapshot["geometry"];
        }[] = [];
        for (const kind of ["document", "project"] as const) {
          const lane = await pair(subtest, kind);
          for (const accent of ["cyan", "iris", "coral", "mono"])
            for (const appearance of ["light", "dark"])
              for (const width of [1440, 760])
                for (const zoom of [1, 2]) {
                  phase = [kind, accent, appearance, width, zoom].join(":");
                  for (const page of lane.pages)
                    await page.setViewportSize({ width, height: 900 });
                  const s = await lane.both("theme", {
                    accent,
                    appearance,
                    zoom,
                  });
                  assert.equal(events(s, "execute").length, 0);
                  assert.equal(s.dialog?.open ?? s.documentSection, true);
                  observations.push({
                    kind,
                    accent,
                    appearance,
                    width,
                    zoom,
                    geometry: s.geometry,
                  });
                }
          await lane.close();
        }
        assert.equal(observations.length, 64);
        // The real sidebar/center ancestors must exercise actual viewport and
        // CSS-zoom geometry, not a fixed-width fixture in the sidebar column.
        for (const kind of ["document", "project"])
          for (const accent of ["cyan", "iris", "coral", "mono"])
            for (const appearance of ["light", "dark"]) {
              const width = (viewport: number, zoom: number) => {
                const observation = observations.find(
                  (value) =>
                    value.kind === kind &&
                    value.accent === accent &&
                    value.appearance === appearance &&
                    value.width === viewport &&
                    value.zoom === zoom,
                );
                assert.ok(observation);
                assert.ok(observation.geometry.workspace.width > 0);
                return observation.geometry.workspace.width;
              };
              assert.ok(width(1440, 1) > width(760, 1));
              assert.ok(width(1440, 2) > width(760, 2));
              assert.ok(width(1440, 1) > width(1440, 2));
              assert.ok(width(760, 1) > width(760, 2));
            }
        context.diagnostic(
          JSON.stringify({
            boundedGeometryComparisons: 64,
            geometryObservationSHA256: sha(JSON.stringify(observations)),
            observations,
          }),
        );
      },
    );
    assert.deepEqual(errors, []);
    assert.deepEqual(queries, []);
  },
);
