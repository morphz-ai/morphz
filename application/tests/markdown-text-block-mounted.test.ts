import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, expect, type Browser } from "@playwright/test";
import { createServer, transformWithOxc, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import {
  currentAppCSSImports,
  mountedAppPostcss,
} from "./fixtures/current-app-css.js";

test("actual SafeMarkdown wraps literal blocks and copies only their text with stable in-place feedback", async (context) => {
  const cacheDir = await mkdtemp(join(tmpdir(), "morphz-markdown-block-"));
  let server: ViteDevServer | undefined, browser: Browser | undefined;
  context.after(async () => {
    try {
      await browser?.close();
    } finally {
      try {
        await server?.close();
      } finally {
        await rm(cacheDir, { recursive: true, force: true });
      }
    }
  });
  const original =
    "请为中文长篇小说设计封面。".repeat(80) +
    "\n\n    保留缩进与空行。\n<script>window.untrustedRan=true</script>";
  const source = `
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
import {SafeMarkdown} from '/src/SafeMarkdown.tsx';import {initialWorkspace} from '/@fs/${resolve("packages/core/src/model.ts")}';
${currentAppCSSImports()}
const original=${JSON.stringify(original)},workspace=initialWorkspace(),copied=[];let mode='ok',setText,resolveCopy;
Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{copied.push(['async',text]);if(mode==='failure'||mode==='fallback')throw Error('fixture denied');if(mode==='pending')await new Promise(resolve=>resolveCopy=resolve);}}});
document.execCommand=()=>{copied.push(['fallback',document.activeElement?.value]);return mode!=='failure';};
function App(){const[text,update]=useState(original);setText=update;const markdown=${JSON.stringify("正文\n\n~~~html\n")}+text+${JSON.stringify("\n~~~\n\n普通 `inline` 文本")};return <main className="app" data-appearance="light" style={{display:'block',padding:12}}><textarea id="origin" defaultValue="original draft"/><div id="scroll-container" style={{height:'320px',overflowY:'auto'}}><section className="reply-content" aria-label="可复制正文"><SafeMarkdown state={workspace} onOpen={()=>{}}>{markdown}</SafeMarkdown></section></div><section className="message-share-sheet" aria-label="分享图片内容"><SafeMarkdown copyable={false} state={workspace} onOpen={()=>{}}>{markdown}</SafeMarkdown></section></main>;}
createRoot(document.getElementById('root')).render(<App/>);Reflect.set(window,'blockFixture',{copied,setMode:value=>mode=value,setText:text=>setText(text),resolve:()=>resolveCopy?.()});
`;
  server = await createServer({
    configFile: false,
    css: { postcss: mountedAppPostcss() },
    root: resolve("apps/web"),
    cacheDir,
    optimizeDeps: {
      entries: [
        resolve("apps/web/src/SafeMarkdown.tsx"),
        resolve("packages/core/src/model.ts"),
      ],
      include: ["react", "react-dom/client", "react/jsx-runtime"],
    },
    plugins: [
      react(),
      {
        name: "markdown-block-fixture",
        resolveId(id) {
          if (id === "/__block.tsx") return "\0" + id;
        },
        async load(id) {
          if (id === "\0/__block.tsx")
            return transformWithOxc(source, "block.tsx");
        },
        configureServer(vite) {
          vite.middlewares.use(async (request, response, next) => {
            if (request.url !== "/__block") return next();
            response.setHeader("Content-Type", "text/html");
            response.end(
              await vite.transformIndexHtml(
                request.url,
                '<!doctype html><html><head><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/__block.tsx"></script></body></html>',
              ),
            );
          });
        },
      },
    ],
    server: { host: "127.0.0.1", port: 0, fs: { allow: [resolve(".")] } },
  });
  await server.listen();
  const address = server.httpServer!.address();
  assert.ok(address && typeof address !== "string");
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.MORPHZ_TEST_BROWSER_EXECUTABLE || undefined,
  });
  const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${address.port}/__block`);
  const body = page.getByRole("region", { name: "可复制正文" });
  const block = body.locator(".markdown-code-block");
  await block.waitFor();
  for (const appearance of ["light", "dark"]) {
    await page
      .locator(".app")
      .evaluate(
        (node, appearance) => node.setAttribute("data-appearance", appearance),
        appearance,
      );
    const geometry = await block.locator("pre").evaluate((node) => ({
      width: node.clientWidth,
      scrollWidth: node.scrollWidth,
      whiteSpace: getComputedStyle(node).whiteSpace,
      height: node.getBoundingClientRect().height,
      preTop: node.getBoundingClientRect().top,
    }));
    assert.ok(
      geometry.scrollWidth <= geometry.width + 1,
      JSON.stringify(geometry),
    );
    assert.equal(geometry.whiteSpace, "pre-wrap");
    const headerPlacement = await block
      .locator(".markdown-code-header")
      .evaluate((header) => {
        const bounds = header.getBoundingClientRect();
        const style = getComputedStyle(header);
        return {
          position: style.position,
          top: style.top,
          bottom: bounds.bottom,
          langText: header.querySelector(".markdown-code-lang")?.textContent,
        };
      });
    assert.equal(headerPlacement.position, "sticky");
    assert.equal(headerPlacement.top, "0px");
    assert.equal(headerPlacement.langText, "HTML");
    assert.ok(
      headerPlacement.bottom <= geometry.preTop + 1,
      "sticky header sits cleanly above <pre> without covering code text",
    );
    assert.equal(await block.locator("pre").textContent(), original + "\n");
  }
  assert.equal(
    await page
      .getByRole("region", { name: "分享图片内容" })
      .locator("button")
      .count(),
    0,
  );
  assert.equal(
    await body.locator(".markdown-code-copy").count(),
    1,
    "inline code is not a block",
  );
  const before = await block.boundingBox();
  await block.getByRole("button", { name: "复制", exact: true }).click();
  await block.getByRole("button", { name: "已复制", exact: true }).waitFor();
  assert.deepEqual(
    await block.boundingBox(),
    before,
    "copy feedback never shifts the block",
  );
  assert.equal(
    await page.evaluate(() => Reflect.get(window, "blockFixture").copied[0][1]),
    original + "\n",
  );
  assert.equal(
    await page.evaluate(() => Reflect.get(window, "untrustedRan")),
    undefined,
  );

  // Verify sticky copy button stays visible at the top of a scrollable container
  // when scrolled halfway through a 100-line HTML block, and can collapse/expand.
  const tallHtml = Array.from(
    { length: 100 },
    (_, i) => `  <div>line ${i + 1}</div>`,
  ).join("\n");
  await page.evaluate((html) => {
    Reflect.get(window, "blockFixture").setText(html);
  }, tallHtml);
  await block.getByRole("button", { name: "收起" }).waitFor();
  const scrollMid = await page.locator("#scroll-container").evaluate((el) => {
    const containerRect = el.getBoundingClientRect();
    el.scrollTop = Math.floor(el.scrollHeight / 2);
    const copyRect = el
      .querySelector(".markdown-code-copy")!
      .getBoundingClientRect();
    return {
      containerTop: containerRect.top,
      containerBottom: containerRect.bottom,
      copyTop: copyRect.top,
      copyBottom: copyRect.bottom,
    };
  });
  assert.ok(
    scrollMid.copyTop >= scrollMid.containerTop - 1 &&
      scrollMid.copyBottom <= scrollMid.containerBottom + 1,
    `sticky copy button stayed in viewport when scrolled halfway: ${JSON.stringify(scrollMid)}`,
  );
  await block.getByRole("button", { name: "复制", exact: true }).click();
  await block.getByRole("button", { name: "已复制", exact: true }).waitFor();
  assert.equal(
    await page.evaluate(
      () => Reflect.get(window, "blockFixture").copied.at(-1)[1],
    ),
    tallHtml + "\n",
  );
  await block.locator(".markdown-code-footer-copy").click();
  await block.locator(".markdown-code-footer-copy[data-state='copied']").waitFor();
  await block.getByRole("button", { name: "收起" }).click();
  await block.getByRole("button", { name: "展开", exact: true }).waitFor();
  await block.getByRole("button", { name: "展开", exact: true }).click();
  await block.getByRole("button", { name: "收起" }).waitFor();

  await page.evaluate(() => {
    Reflect.get(window, "blockFixture").setMode("fallback");
    Reflect.get(window, "blockFixture").setText(
      "第二块\n    literal <b>text</b>",
    );
  });
  await block.getByRole("button", { name: "复制", exact: true }).waitFor();
  await block.getByRole("button", { name: "复制", exact: true }).click();
  await block.getByRole("button", { name: "已复制", exact: true }).waitFor();
  assert.deepEqual(
    await page.evaluate(() =>
      Reflect.get(window, "blockFixture").copied.at(-1),
    ),
    ["fallback", "第二块\n    literal <b>text</b>\n"],
  );
  assert.equal(
    await page.locator("textarea").count(),
    1,
    "temporary copy textarea is removed",
  );
  await page.evaluate(() => {
    Reflect.get(window, "blockFixture").setMode("failure");
    Reflect.get(window, "blockFixture").setText("失败后可重试");
  });
  await block.getByRole("button", { name: "复制", exact: true }).click();
  await block.getByRole("button", { name: "重试", exact: true }).waitFor();
  await page.evaluate(() => Reflect.get(window, "blockFixture").setMode("ok"));
  await block.getByRole("button", { name: "重试", exact: true }).click();
  await block.getByRole("button", { name: "已复制", exact: true }).waitFor();
  await page.evaluate(() => {
    Reflect.get(window, "blockFixture").setMode("pending");
    Reflect.get(window, "blockFixture").setText("旧内容的延迟复制");
  });
  await block.getByRole("button", { name: "复制", exact: true }).click();
  await expect(block.locator(".markdown-code-copy")).toHaveAttribute(
    "data-state",
    "copying",
  );
  await page.evaluate(() =>
    Reflect.get(window, "blockFixture").setText("更新后的正文"),
  );
  await expect(block.locator("pre")).toHaveText("更新后的正文\n");
  await expect(block.locator(".markdown-code-copy")).toHaveAttribute(
    "data-state",
    "idle",
  );
  await page.evaluate(() => Reflect.get(window, "blockFixture").resolve());
  await page.evaluate(
    () =>
      new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      ),
  );
  assert.equal(
    await block.getByRole("button", { name: "已复制", exact: true }).count(),
    0,
    "late copy completion does not mark replaced text as copied",
  );
  assert.deepEqual(errors, []);
});
