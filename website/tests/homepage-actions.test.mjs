import assert from "node:assert/strict";
import test from "node:test";

test("homepage hero actions retain their links and styling without decorative arrows", async () => {
  const { default: worker } = await import("../dist/server/index.js");
  for (const [path, integrate, localGuide, localGuideHref, github, paper, paperHref] of [
    ["/", "接入现有系统", "本地试跑指南", "/docs/getting-started", "GitHub", "阅读论文", "/paper"],
    ["/en", "Integrate into your stack", "Local trial guide", "/en/docs/getting-started", "GitHub", "Read paper", "/en/paper"],
  ]) {
    const response = await worker.fetch(
      new Request(`http://localhost${path}`, { headers: { accept: "text/html" } }),
      { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } },
      { waitUntil() {}, passThroughOnException() {} },
    );
    assert.equal(response.status, 200);
    const html = await response.text();
    const actions = html.match(/<div class="home-actions">([\s\S]*?)<\/div>/)?.[1];
    assert.ok(actions);
    assert.equal(
      actions,
      `<a class="home-button home-button--primary" href="#quickstart">${integrate}</a><a href="${localGuideHref}" class="home-button">${localGuide}</a><a class="home-button" href="https://github.com/morphz-ai/morphz">${github}</a><a href="${paperHref}" class="home-link">${paper}</a>`,
    );
    assert.doesNotMatch(actions, /[↓→↗]|<span/);
    // Other arrows are outside the hero actions and remain untouched.
    const header = html.match(/<header class="site-header">[\s\S]*?<\/header>/)?.[0];
    assert.match(header, /↗/);
  }
});
