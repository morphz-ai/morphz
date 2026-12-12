import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { chromium } from "@playwright/test";
import { build } from "esbuild";
import type { ComputerRequest } from "../packages/core/src/computer-use.js";

const executablePath = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
test(
  "the live execution entry mounts on demand, moves clear of content, and pauses on close",
  {
    skip: existsSync(executablePath || chromium.executablePath())
      ? false
      : "set MORPHZ_TEST_BROWSER_EXECUTABLE or install Playwright Chromium",
  },
  async (t) => {
    const bundle = await build({
      stdin: {
        contents: `
      import { createRoot } from "react-dom/client";
      import { ComputerStage } from "./apps/web/src/ComputerView.tsx";
      import { ComputerViewButton } from "./apps/web/src/features/execution/ComputerViewButton.tsx";
      import "./apps/web/src/styles/tokens.css";
      import "./apps/web/src/styles/computer-view.css";
      const canvas=document.createElement("canvas");
      canvas.width=160;canvas.height=100;
      const jpeg=canvas.toDataURL("image/jpeg").split(",")[1];
      Object.defineProperty(window,"documentPictureInPicture",{value:undefined});
      window.morphzDesktop={application:{async invoke(r){
        if(r.method!=="execution.computer"||r.identityGeneration!=="fixture") throw Error("unexpected operation");
        const reply=await window.invoke(r.params);
        return {ok:true,value:reply.live ? {...reply,jpeg} : reply};
      }}};
      const group={id:"t",depth:0,thread:{id:"t",lifecycle:"open",
        executionTarget:{id:"mac",name:"Mac Studio",kind:"edge_node"}},
        jobs:[{id:"j",thread_id:"t",tool_name:"computer_use",computer_action:"observe",status:"succeeded"}]};
      const scope={projectId:"p",artifactId:null,threadId:"t"};
      createRoot(document.body.appendChild(document.createElement("div"))).render(
        <>
          <ComputerViewButton group={group} scope={scope} disabled={false}/>
          <ComputerViewButton group={{...group,jobs:[{...group.jobs[0],status:"waiting_approval"}]}} scope={scope} disabled={false}/>
          <ComputerViewButton group={{...group,thread:{...group.thread,lifecycle:"completed"}}} scope={scope} disabled={false}/>
          <ComputerStage identity="fixture"/>
        </>
      );
    `,
        resolveDir: resolve("."),
        loader: "tsx",
      },
      bundle: true,
      jsx: "automatic",
      write: false,
      outfile: "computer-test.js",
    });
    const browser = await chromium.launch({
      headless: true,
      executablePath: executablePath || undefined,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1030, height: 800 },
    });
    const calls: ComputerRequest[] = [];
    const key = "a".repeat(32),
      epoch = "b".repeat(32),
      viewer = "c".repeat(32);
    await page.exposeFunction("invoke", (r: ComputerRequest) => {
      calls.push(r);
      if (r.action === "open") return { viewer };
      if (r.action === "close") return {};
      const c = r.command;
      if (c.action === "take") return { epoch, key, controller: "human" };
      if (c.action === "pause") return { epoch, controller: "paused" };
      if (c.action === "view")
        return {
          controller: c.key === key ? "human" : "agent",
          epoch,
          live: true,
          width: 160,
          height: 100,
          frame: c.key ? "d".repeat(32) : undefined,
          source: { app: "TextEdit", window: "mac", title: "测试文档" },
        };
      throw Error("unexpected delivery");
    });
    await page.route("https://workspace.invalid/", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><meta charset="utf-8"><body></body>',
      }),
    );
    await page.goto("https://workspace.invalid/");
    await page.addStyleTag({
      content: bundle.outputFiles.find((f) => f.path.endsWith(".css"))!.text,
    });
    await page.addScriptTag({
      content: bundle.outputFiles.find((f) => f.path.endsWith(".js"))!.text,
    });
    const button = page.getByRole("button", { name: "查看电脑画面" });
    await button.waitFor();
    assert.equal(await button.count(), 1);
    assert.equal(calls.length, 0);
    await button.click();
    await page.getByText("由 Agent 控制").waitFor();
    assert.equal(calls[0]?.action, "open");
    const stage = page.getByRole("complementary", { name: "电脑画面" });
    const before = (await stage.boundingBox())!;
    const heading = (await page.getByText("测试文档").boundingBox())!;
    await page.mouse.move(heading.x + 7, heading.y + 8);
    await page.mouse.down();
    await page.mouse.move(heading.x - 128, heading.y - 105, { steps: 4 });
    await page.mouse.up();
    const after = (await stage.boundingBox())!;
    assert.ok(after.x < before.x - 100 && after.y < before.y - 100);
    await page.getByRole("button", { name: "接管" }).click();
    await page.getByText("由我控制").waitFor();
    await page.setViewportSize({ width: 375, height: 700 });
    await page.waitForFunction(() => {
      const r = document
        .querySelector(".computer-stage")!
        .getBoundingClientRect();
      return (
        r.left >= 0 &&
        r.right <= window.innerWidth &&
        r.top >= 0 &&
        r.bottom <= window.innerHeight
      );
    });
    await page.getByRole("button", { name: "关闭并暂停控制" }).click();
    await stage.waitFor({ state: "detached" });
    await page.waitForTimeout(340);
    const events = calls.map((c) =>
      c.action === "send" ? c.command.action : c.action,
    );
    assert.deepEqual(events.slice(-2), ["pause", "close"]);
    assert.equal(events.includes("hand_back"), false);
    assert.equal(events.includes("input"), false);
  },
);
