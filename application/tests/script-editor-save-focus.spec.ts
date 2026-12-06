import assert from "node:assert/strict";
import { resolve } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import react from "@vitejs/plugin-react";
import { createServer, transformWithOxc } from "vite";
import { expect, test, type Page } from "@playwright/test";

// Mount the actual editor and focus-return helper. Only the command/read ports
// are controlled: there is no App, business Host, Runtime or model request.
// The run port honours the editor's whole-operation focus ownership. Exact
// version and background base reads remain separately controlled.
const fixtureModule = `
import React, { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ScriptItemEditor } from '/src/ScriptStudioEditor.tsx';
import { scriptFocusReturn } from '/src/script-studio-focus.ts';
import { emptyScriptBrief, emptyScriptDraft, defaultScriptExportTemplate } from '/@fs${resolve("packages/core/src/script-studio.ts")}';
const original = emptyScriptDraft('保存焦点场景');
original.text = '原始正文';
const author = { principalId: 'human', actantId: 'human-actant' };
const now = '2026-10-04T00:00:00.000Z';
const boot = { centerId: 'save-focus-center', principalId: 'human', csrfToken: 'save-focus-identity', workspace: { actants: [], artifacts: [] } };
let snapshot = boot;
let revision = 1, submitted, resolveCommand, resolveVersion, rejectVersion, change, phase = 'initial', holdExactRead = false;
const exactReads = [];
const events = [], remembered = new Map();
function item() { return {
  id: 'scene', kind: 'scene', revision, workflowRevision: 1, status: 'draft',
  title: original.title, parentId: null, order: 0, basis: 'original', dependencies: [],
  characters: [], approval: null, textCharacters: original.text.length, sourceCount: 0,
  pendingCandidateCount: 0, currentPendingReviewCount: 0, blockingReviewCount: 0,
  hasText: true, approvalCurrent: false,
}; }
function production() { return {
  id: 'production', projectId: 'desk', title: '保存焦点剧本', revision: 1,
  brief: { ...emptyScriptBrief }, reviewerPrincipalIds: [], template: { ...defaultScriptExportTemplate },
  createdBy: author, createdAt: now, updatedAt: now, activityRevision: revision,
  creativeEpoch: 1, totals: { items: 1, candidates: 0, pendingCandidates: 0, reviews: 0, pendingReviews: 0, exports: 0, metadataVersions: 1 },
  contentId: 'catalog', catalogRevision: revision, providerRevision: revision, items: [item()],
}; }
function version(at) { return {
  productionId: 'production', itemId: 'scene', kind: 'scene', status: 'draft',
  headRevision: revision, workflowRevision: 1, revision: at, candidateId: null,
  author, createdAt: now, approvalForRequestedVersion: null,
  draft: structuredClone(at === 1 ? original : submitted),
}; }
const client = {
  boot, contentCatalog: [], contentCatalogVersion: 0,
  getSnapshot: () => snapshot,
  async readScriptEditor() { events.push('read-editor'); return { ...production(), activityRevision: 2 }; },
  readScriptVersion(_production, _item, exactRevision) {
    if (exactRevision === 2 && holdExactRead) {
      events.push('exact-base-held');
      return new Promise(resolve => exactReads.push(() => resolve(version(exactRevision))));
    }
    if (exactRevision !== undefined) return Promise.resolve(version(exactRevision));
    events.push('read-version-held'); phase = 'version';
    return new Promise((resolve, reject) => { resolveVersion = resolve; rejectVersion = reject; });
  },
};
function Fixture() {
  const [busy, setBusy] = useState(false), [head, setHead] = useState(1), [mounted, setMounted] = useState(true);
  const [toolbar, setToolbar] = useState(null);
  change = (name) => flushSync(() => name === 'head' ? setHead(revision) : setMounted(false));
  const run = async (command, options) => {
    if (options?.deferFocusReturn !== true) throw new Error('Editor must own whole-save focus return');
    submitted = structuredClone(command.draft);
    const restore = scriptFocusReturn(document.activeElement?.closest('.script-editor') ?? null);
    flushSync(() => setBusy(true));
    phase = 'command'; events.push('run');
    try {
      await new Promise(resolve => { resolveCommand = resolve; });
      events.push('command-resolved');
      return { saved: true };
    } finally {
      flushSync(() => setBusy(false));
      if (!options?.deferFocusReturn) restore();
      events.push('focus-return-deferred');
    }
  };
  return <main data-head={head} className="script-studio">
    <button id="newer-focus">较新的操作</button>
    <input aria-label="较新的输入"/>
    <header ref={setToolbar}/>
    {mounted && toolbar && <ScriptItemEditor client={client} production={production()} item={item()} toolbarTarget={toolbar} canWrite={!busy} run={run} onCompose={() => ({ accepted: true })}/>}
  </main>;
}
Object.assign(window, { scriptSaveFocusFixture: {
  commandResolved() { if (phase !== 'command') throw new Error('No pending command'); resolveCommand(); },
  finish(mode) {
    if (phase !== 'version') throw new Error('No held version read');
    if (mode === 'reject') rejectVersion(new Error('TEST 精确正文读取失败'));
    else if (mode === 'success-lagging-parent') { holdExactRead = true; resolveVersion(version(2)); }
    else { holdExactRead = mode === 'success-delayed-base'; revision = 2; change('head'); resolveVersion(version(2)); }
    phase = 'settled';
  },
  unmount() { change('unmount'); },
  retireIdentity() { snapshot = { ...boot, csrfToken: 'new-identity-generation' }; },
  releaseExact() { holdExactRead = false; exactReads.splice(0).forEach(resolve => resolve()); },
  remember() { remembered.set('save', Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === '保存文稿')); },
  report() { return {
    phase, events: [...events],
    sameSave: remembered.get('save') === Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === '保存文稿'),
    originConnected: remembered.get('save')?.isConnected ?? false,
  }; },
} });
createRoot(document.getElementById('root')).render(<StrictMode><Fixture/></StrictMode>);
`;

let server: Awaited<ReturnType<typeof createServer>> | undefined;
let cacheDir: string | undefined;
let fixtureUrl: string;
test.beforeAll(async () => {
  cacheDir = await mkdtemp(resolve(tmpdir(), "morphz-script-save-focus-vite-"));
  server = await createServer({
    configFile: false,
    root: resolve("apps/web"),
    cacheDir,
    optimizeDeps: {
      entries: [resolve("apps/web/src/ScriptStudioEditor.tsx")],
      include: [
        "react",
        "react-dom",
        "react-dom/client",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
      ],
    },
    plugins: [
      react(),
      {
        name: "script-save-focus-isolated-regression",
        resolveId(id) {
          if (id === "/__script-save-focus.tsx")
            return "\0script-save-focus.tsx";
        },
        async load(id) {
          if (id === "\0script-save-focus.tsx")
            return transformWithOxc(fixtureModule, "script-save-focus.tsx");
        },
        configureServer(vite) {
          vite.middlewares.use(async (request, response, next) => {
            if (request.url !== "/__script-save-focus") return next();
            response.setHeader("Content-Type", "text/html");
            response.end(
              await vite.transformIndexHtml(
                request.url,
                '<!doctype html><html><head><style>body{margin:16px}button,input,textarea{margin:4px;padding:8px}.script-editor{min-height:300px}strong{display:inline-block;padding:8px}</style></head><body><div id="root"></div><script type="module" src="/__script-save-focus.tsx"></script></body></html>',
              ),
            );
          });
        },
      },
    ],
    server: { host: "127.0.0.1", port: 0, fs: { allow: [resolve(".")] } },
    logLevel: "error",
  });
  await server.listen();
  const address = server.httpServer!.address();
  assert.ok(address && typeof address !== "string");
  fixtureUrl = `http://127.0.0.1:${address.port}/__script-save-focus`;
});
test.afterAll(async () => {
  try {
    await server?.close();
  } finally {
    if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
  }
});

type Report = {
  phase: string;
  events: string[];
  sameSave: boolean;
  originConnected: boolean;
};
const report = (page: Page): Promise<Report> =>
  page.evaluate(() => Reflect.get(window, "scriptSaveFocusFixture").report());
const run = (page: Page, method: string, value?: string) =>
  page.evaluate(
    ({ method, value }) =>
      Reflect.get(window, "scriptSaveFocusFixture")[method](value),
    { method, value },
  );
const frames = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );

async function startSave(page: Page) {
  await expect(page.getByLabel("剧本正文", { exact: true })).toHaveValue(
    "原始正文",
  );
  await page
    .getByLabel("剧本正文", { exact: true })
    .fill("TEST 完整保存必须在精确正文读取完成后恢复焦点");
  const save = page.getByRole("button", { name: "保存文稿", exact: true });
  await expect(save).toBeEnabled();
  await run(page, "remember");
  await save.click();
  await expect(save).toBeDisabled();
  await run(page, "commandResolved");
  await page.waitForFunction(
    () =>
      Reflect.get(window, "scriptSaveFocusFixture").report().phase ===
      "version",
  );
  await expect(save).toBeDisabled();
  await frames(page);
  await expect(
    page.locator(".script-editor [data-script-focus-anchor]"),
  ).not.toBeFocused();
  assert.equal((await report(page)).sameSave, true);
  assert.deepEqual((await report(page)).events, [
    "run",
    "command-resolved",
    "focus-return-deferred",
    "read-editor",
    "read-version-held",
  ]);
  return save;
}

function scenario(name: string, check: (page: Page) => Promise<void>) {
  test(name, async ({ page }) => {
    const errors: string[] = [],
      requests: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/api/"))
        requests.push(request.url());
    });
    await page.goto(fixtureUrl);
    await check(page);
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, []);
  });
}

scenario(
  "完整保存晚回执禁用同一 Save 后，真实焦点返回原编辑器 anchor",
  async (page) => {
    const save = await startSave(page);
    await run(page, "finish", "success");
    await expect(save).toBeDisabled();
    await expect(
      page.locator(".script-editor [data-script-focus-anchor]"),
    ).toBeFocused();
    await expect(page.getByRole("status")).toContainText("已保存 v2");
    await expect(page.getByLabel("剧本正文", { exact: true })).toHaveValue(
      "TEST 完整保存必须在精确正文读取完成后恢复焦点",
    );
    assert.equal((await report(page)).sameSave, true);
  },
);

scenario(
  "保存读取失败保留草稿，并恢复真实可用的原 Save 触发器",
  async (page) => {
    const save = await startSave(page);
    await run(page, "finish", "reject");
    await expect(page.getByRole("alert")).toContainText(
      "TEST 精确正文读取失败",
    );
    await expect(save).toBeEnabled();
    await expect(save).toBeFocused();
    await expect(page.getByLabel("剧本正文", { exact: true })).toHaveValue(
      "TEST 完整保存必须在精确正文读取完成后恢复焦点",
    );
    assert.equal((await report(page)).sameSave, true);
  },
);

scenario("完整保存晚回执不能抢走较新的真实可用焦点", async (page) => {
  const save = await startSave(page);
  const newer = page.getByRole("button", { name: "较新的操作", exact: true });
  await newer.click();
  await expect(newer).toBeFocused();
  await run(page, "finish", "success");
  await expect(save).toBeDisabled();
  await frames(page);
  await expect(newer).toBeFocused();
  assert.equal((await report(page)).sameSave, true);
});

scenario("原编辑器卸载后，保存晚回执不转去另一个可用元素", async (page) => {
  await startSave(page);
  await run(page, "unmount");
  assert.equal((await report(page)).originConnected, false);
  const newer = page.getByRole("button", { name: "较新的操作", exact: true });
  await newer.click();
  await run(page, "finish", "success");
  await frames(page);
  await expect(newer).toBeFocused();
  await expect(page.locator(".script-editor")).toHaveCount(0);
});

scenario("已确认的保存正文不因后台基准读取迟到重新变成脏稿", async (page) => {
  const save = await startSave(page);
  await run(page, "finish", "success-delayed-base");
  await expect(page.getByRole("status")).toContainText("已保存 v2");
  await expect(save).toBeDisabled();
  await expect(page.getByRole("status")).not.toContainText("本机未保存");
  await expect(page.getByLabel("文稿标题", { exact: true })).toBeDisabled();
  await frames(page);
  await run(page, "releaseExact");
  await expect(page.getByLabel("文稿标题", { exact: true })).toBeEnabled();
  await expect(
    page.locator(".script-editor [data-script-focus-anchor]"),
  ).toBeFocused();
  await frames(page);
  await expect(save).toBeDisabled();
  assert.equal((await report(page)).sameSave, true);
});

scenario("保存后精确正文迟到不能覆盖用户继续输入的本机草稿", async (page) => {
  const save = await startSave(page);
  const body = page.getByLabel("剧本正文", { exact: true });
  await body.fill("TEST 保存期间继续输入，必须原样保留");
  await run(page, "finish", "success");
  await expect(body).toHaveValue("TEST 保存期间继续输入，必须原样保留");
  await expect(page.getByRole("status")).toContainText("本机新改动已保留");
  await expect(save).toBeEnabled();
  await expect(body).toBeFocused();
});

async function finishBeforeBackgroundRead(page: Page) {
  await startSave(page);
  await run(page, "finish", "success-delayed-base");
  await expect(page.getByRole("status")).toContainText("已保存 v2");
  await expect(page.getByLabel("文稿标题", { exact: true })).toBeDisabled();
  await frames(page);
}

scenario("后台版本恢复可写后，不抢用户已开始的另一处输入", async (page) => {
  await finishBeforeBackgroundRead(page);
  const input = page.getByLabel("较新的输入", { exact: true });
  await input.fill("保留用户的新输入");
  await expect(input).toBeFocused();
  await run(page, "releaseExact");
  await expect(page.getByLabel("文稿标题", { exact: true })).toBeEnabled();
  await frames(page);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("保留用户的新输入");
});

scenario("保存完成但后台版本尚未返回时卸载，不留下晚到焦点", async (page) => {
  await finishBeforeBackgroundRead(page);
  await run(page, "unmount");
  const newer = page.getByRole("button", { name: "较新的操作", exact: true });
  await newer.click();
  await run(page, "releaseExact");
  await frames(page);
  await expect(page.locator(".script-editor")).toHaveCount(0);
  await expect(newer).toBeFocused();
});

scenario("同名主体的新身份代次不接收旧保存的延迟焦点", async (page) => {
  await finishBeforeBackgroundRead(page);
  await run(page, "retireIdentity");
  await run(page, "releaseExact");
  await expect(page.getByLabel("文稿标题", { exact: true })).toBeEnabled();
  await frames(page);
  await expect(
    page.locator(".script-editor [data-script-focus-anchor]"),
  ).not.toBeFocused();
});

scenario("已确认新版本后若父级 props 版本滞后，继续编辑不误报版本落后且不多发基线读", async (page) => {
  await startSave(page);
  await run(page, "finish", "success-lagging-parent");
  await expect(page.getByRole("status")).toContainText("已保存 v2");
  const body = page.getByLabel("剧本正文", { exact: true });
  await expect(body).toBeEnabled();
  await body.fill("TEST v2 已确认后续写的内容");
  await expect(page.locator(".script-warning")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "保留旧草稿并载入最新稿" })).toHaveCount(0);
  assert.equal((await report(page)).events.includes("exact-base-held"), false);
});
