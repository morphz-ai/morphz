import assert from "node:assert/strict";
import test from "node:test";

test("home shows a local run first, with provenance and integration one click away", async () => {
  const { default: worker } = await import("../dist/server/index.js");
  for (const [path, run, integrate, docs, paper] of [
    ["/", "本地试跑", "接入现有系统", "/docs/getting-started", "/paper"],
    ["/en", "Run locally", "Integrate into your stack", "/en/docs/getting-started", "/en/paper"],
  ]) {
    const response = await worker.fetch(
      new Request(`http://localhost${path}`, { headers: { accept: "text/html" } }),
      { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } },
      { waitUntil() {}, passThroughOnException() {} },
    );
    assert.equal(response.status, 200);
    const html = (await response.text()).replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
    const actions = html.match(/<div class="dev-actions">([\s\S]*?)<\/div>/)?.[1];
    assert.ok(actions);
    assert.ok(actions.startsWith(`<a class="dev-primary" href="#install">${run}</a>`));
    assert.ok(actions.includes(`href="#quickstart">${integrate}</a>`));
    assert.doesNotMatch(actions, /[↓→↗]/);
    for (const href of [docs, paper, "https://github.com/morphz-ai/morphz"]) {
      assert.ok(html.includes(`href="${href}"`), href);
    }
    for (const id of ["install", "quickstart", "revision-log", "revision-tx"]) {
      assert.equal(html.split(` id="${id}"`).length, 2, id);
    }
    assert.match(html, /aria-controls="revision-log"[^>]*aria-expanded="false"/);
    assert.match(html, /aria-controls="revision-tx"[^>]*aria-expanded="false"/);
    assert.match(html, /@e42/);
    assert.match(html, /context-tx/);
    assert.ok(html.indexOf('id="install"') < html.indexOf('id="demo"'));
    assert.match(html, /id="quickstart-tab-http"[^>]*aria-selected="true"/);
    assert.doesNotMatch(html, /morphz\.ai\/install/);
  }
});
