import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function fetchRoute(path, headers = {}) {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}-${Math.random()}`);
  const { default: worker } = await import(workerUrl.href);
  return worker.fetch(
    new Request(`http://localhost${path}`, { headers: { accept: "text/html", ...headers } }),
    { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } },
    { waitUntil() {}, passThroughOnException() {} },
  );
}

function headOf(html) {
  const end = html.indexOf("</head>");
  assert.ok(end > 0, "HTML must contain </head>");
  return html.slice(0, end);
}

function parseJsonLd(html) {
  const matches = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)];
  assert.ok(matches.length > 0, "Expected at least one JSON-LD script block");
  return matches.map((match) => JSON.parse(match[1]));
}

test("renders dynamic detail metadata inside <head> without cross-UA cache poisoning", async () => {
  const { default: worker } = await import("../dist/server/index.js");
  const env = { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } };
  const ctx = { waitUntil() {}, passThroughOnException() {} };

  const routes = [
    "/blog/context-and-memory",
    "/en/blog/context-and-memory",
    "/docs/api-and-sdk",
    "/en/docs/api-and-sdk",
    "/standards/morphz_structured_context_specification_v1",
    "/en/standards/morphz_structured_context_specification_v1",
  ];

  // Warm with browser UA, then verify empty UA and AI/search bots all get <head> metadata.
  for (const path of routes) {
    for (const ua of [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      "",
      "OAI-SearchBot/1.0",
      "ClaudeBot/1.0",
      "Googlebot/2.1",
    ]) {
      const headers = new Headers({ accept: "text/html" });
      if (ua) headers.set("user-agent", ua);
      const response = await worker.fetch(new Request(`http://localhost${path}`, { headers }), env, ctx);
      assert.equal(response.status, 200, `${path} (${ua || "empty-ua"})`);
      const html = await response.text();
      const head = headOf(html);
      assert.match(head, /<title>[^<]+<\/title>/, `${path} title must be in <head>`);
      assert.match(head, /<link[^>]+rel="canonical"/, `${path} canonical must be in <head>`);
      assert.match(head, /hrefLang="x-default"/i, `${path} x-default hreflang must be in <head>`);
      assert.match(head, /property="og:title"/, `${path} og:title must be in <head>`);
      assert.match(head, /property="og:site_name" content="Morphz"/, `${path} og:site_name must be in <head>`);
      assert.doesNotMatch(head, /One Agent\. Many Objectives/, `${path} must not leak stale OG title`);
      assert.doesNotMatch(head, /fonts\.googleapis\.com/, `${path} must not block on Google Fonts`);
    }
  }
});

test("sets accurate <html lang>, Content-Language, and localized OG tags across zh and en routes", async () => {
  const cases = [
    ["/", "zh-CN", "zh_CN"],
    ["/download", "zh-CN", "zh_CN"],
    ["/paper", "zh-CN", "zh_CN"],
    ["/standards", "zh-CN", "zh_CN"],
    ["/en", "en", "en_US"],
    ["/en/download", "en", "en_US"],
    ["/en/paper", "en", "en_US"],
    ["/en/docs/api-and-sdk", "en", "en_US"],
  ];

  for (const [path, expectedLang, expectedOgLocale] of cases) {
    const response = await fetchRoute(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("content-language"), expectedLang, `${path} content-language`);
    const html = await response.text();
    assert.match(html, new RegExp(`<html[^>]*\\blang="${expectedLang}"`), `${path} html lang`);
    const head = headOf(html);
    assert.match(head, new RegExp(`property="og:locale" content="${expectedOgLocale}"`), `${path} og:locale`);
    assert.match(head, /<link[^>]+href="\/llms\.txt"/, `${path} llms.txt discovery link`);
  }
});

test("publishes valid JSON-LD structured data and Google Scholar citation tags", async () => {
  for (const path of ["/", "/en"]) {
    const html = await (await fetchRoute(path)).text();
    const blocks = parseJsonLd(html);
    const graphTypes = blocks.flatMap((block) => (block["@graph"] ?? [block]).map((node) => node["@type"]));
    for (const required of ["Organization", "WebSite", "SoftwareApplication", "VideoObject", "FAQPage"]) {
      assert.ok(graphTypes.includes(required), `${path} missing JSON-LD ${required}`);
    }
  }

  for (const [path, pdfSuffix] of [["/paper", "_zh.pdf"], ["/en/paper", "_en.pdf"]]) {
    const html = await (await fetchRoute(path)).text();
    const head = headOf(html);
    assert.match(head, /name="citation_title"/);
    assert.match(head, /name="citation_author" content="Raymond Ren"/);
    assert.match(head, new RegExp(`name="citation_pdf_url" content="https://morphz\\.dev/paper/[^"]+${pdfSuffix}"`));
    const blocks = parseJsonLd(html);
    const types = blocks.flatMap((block) => (block["@graph"] ?? [block]).map((node) => node["@type"]));
    assert.ok(types.includes("ScholarlyArticle"), `${path} missing ScholarlyArticle JSON-LD`);
  }
});

test("serves machine-readable /llms.txt and /llms-full.txt for GEO discovery", async () => {
  const [summaryRes, fullRes] = await Promise.all([
    fetchRoute("/llms.txt", { accept: "text/plain" }),
    fetchRoute("/llms-full.txt", { accept: "text/plain" }),
  ]);
  assert.equal(summaryRes.status, 200);
  assert.equal(fullRes.status, 200);
  assert.match(summaryRes.headers.get("content-type") ?? "", /text\/plain/i);
  assert.match(fullRes.headers.get("content-type") ?? "", /text\/plain/i);

  const [summary, full] = await Promise.all([summaryRes.text(), fullRes.text()]);
  assert.match(summary, /# Morphz/);
  assert.match(summary, /122\/150 \(81\.33%\)/);
  assert.match(summary, /Letta Code 0\.34\.128 116\/150 \(77\.33%\)/);
  assert.match(summary, /OpenClaw \+ Mem0 114\/150 \(76\.00%\)/);
  assert.match(summary, /Terminal-Bench 4\.1 CPU/);
  assert.match(summary, /127\.0\.0\.1:18804/);
  assert.match(summary, /docs\/research\/paper_evaluation/);
  assert.match(summary, /https:\/\/morphz\.dev\/en\/docs\/api-and-sdk/);
  assert.match(full, /Four-Layer Rust Architecture/);
  assert.match(full, /MORPHZ_HOST_TOOLS_FILE/);
});

test("links all 12 published standard drafts on /standards and exposes x-default in sitemap", async () => {
  const [zhStandards, enStandards, sitemap, standardsSource] = await Promise.all([
    fetchRoute("/standards").then((r) => r.text()),
    fetchRoute("/en/standards").then((r) => r.text()),
    fetchRoute("/sitemap.xml").then((r) => r.text()),
    readFile(new URL("../lib/standards.ts", import.meta.url), "utf8"),
  ]);

  const slugs = [...standardsSource.matchAll(/^\s{2}([a-z0-9_]+):\s*\{\s*family:/gm)].map((m) => m[1]);
  assert.equal(slugs.length, 12, "Expected 12 published standard drafts in catalog");
  for (const slug of slugs) {
    assert.ok(zhStandards.includes(`/standards/${slug}`), `/standards missing ${slug}`);
    assert.ok(enStandards.includes(`/en/standards/${slug}`), `/en/standards missing ${slug}`);
  }
  assert.match(sitemap, /hreflang="x-default"/);
  assert.match(sitemap, /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
});

test("places header and footer landmarks outside <main> with skip-link across pages", async () => {
  for (const path of ["/", "/en", "/download", "/paper", "/standards", "/blog", "/docs/api-and-sdk"]) {
    const html = await (await fetchRoute(path)).text();
    const skipIdx = html.indexOf('class="skip-link"');
    const headerIdx = html.indexOf("<header class=\"site-header");
    const mainOpenIdx = html.indexOf('<main id="main-content"');
    const mainCloseIdx = html.indexOf("</main>");
    const footerIdx = html.indexOf('<footer class="site-footer"');

    assert.ok(skipIdx > 0 && skipIdx < headerIdx, `${path} skip-link should precede header`);
    assert.ok(headerIdx < mainOpenIdx, `${path} header must sit outside <main>`);
    assert.ok(mainCloseIdx > mainOpenIdx && mainCloseIdx < footerIdx, `${path} footer must sit outside <main>`);
  }
});
