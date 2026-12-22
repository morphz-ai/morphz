import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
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

test("renders bilingual technical whitepaper hub and reader routes with accurate metadata, JSON-LD, and landmarks", async () => {
  const cases = [
    ["/whitepaper", "zh-CN", "zh_CN", "CollectionPage"],
    ["/en/whitepaper", "en", "en_US", "CollectionPage"],
    ["/whitepaper/technology-and-cognition", "zh-CN", "zh_CN", "TechArticle"],
    ["/en/whitepaper/technology-and-cognition", "en", "en_US", "TechArticle"],
  ];

  for (const [path, expectedLang, expectedOgLocale, expectedType] of cases) {
    const response = await fetchRoute(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("content-language"), expectedLang, `${path} content-language`);
    const html = await response.text();
    assert.match(html, new RegExp(`<html[^>]*\\blang="${expectedLang}"`), `${path} html lang`);
    assert.doesNotMatch(html, /product-and-ecosystem/i, `${path} leaked product whitepaper slug`);
    assert.doesNotMatch(html, /中英双语|English and Chinese/i, `${path} contains redundant bilingual phrasing`);

    const head = headOf(html);
    assert.match(head, /<link[^>]+rel="canonical"/, `${path} canonical`);
    assert.match(head, /hrefLang="x-default"/i, `${path} x-default hreflang`);
    assert.match(head, new RegExp(`property="og:locale" content="${expectedOgLocale}"`), `${path} og:locale`);

    const blocks = parseJsonLd(html);
    const types = blocks.flatMap((block) => (block["@graph"] ?? [block]).map((node) => node["@type"]));
    assert.ok(types.includes(expectedType), `${path} missing JSON-LD ${expectedType}`);
    assert.ok(types.includes("BreadcrumbList"), `${path} missing BreadcrumbList JSON-LD`);

    const skipIdx = html.indexOf('class="skip-link"');
    const headerIdx = html.indexOf('<header class="site-header');
    const mainOpenIdx = html.indexOf('<main id="main-content"');
    const mainCloseIdx = html.indexOf("</main>");
    const footerIdx = html.indexOf('<footer class="site-footer"');
    assert.ok(skipIdx > 0 && skipIdx < headerIdx, `${path} skip-link precedes header`);
    assert.ok(headerIdx < mainOpenIdx, `${path} header outside main`);
    assert.ok(mainCloseIdx > mainOpenIdx && mainCloseIdx < footerIdx, `${path} footer outside main`);
  }
});

test("renders full technical whitepaper prose, localized figures, and accessible tables without product-volume leftovers", async () => {
  const details = [
    ["/whitepaper/technology-and-cognition", "zh", 3, "附录　一次并发冲突与自动变基重放", "morphz-technology-and-cognition-whitepaper-zh.pdf"],
    ["/en/whitepaper/technology-and-cognition", "en", 3, "Appendix: One Concurrent Conflict and Auto-Rebase Replay", "morphz-technology-and-cognition-whitepaper-en.pdf"],
  ];

  for (const [path, locale, figureCount, finalMarker, pdfFile] of details) {
    const html = await (await fetchRoute(path)).text();
    const head = headOf(html);
    assert.match(head, new RegExp(`name="citation_pdf_url" content="https://morphz\\.dev/whitepaper/${pdfFile}"`));

    const prose = html.match(/<div class="doc-prose whitepaper-prose">([\s\S]*?)<\/div><footer class="whitepaper-article__footer">/)?.[1] ?? "";
    assert.ok(prose.includes(finalMarker), `${path} missing final section ${finalMarker}`);
    assert.doesNotMatch(prose, /href="(?:A_product_and_ecosystem|B_technology_and_cognition)\.md"/, `${path} leaked raw .md link`);
    assert.doesNotMatch(prose, /product-and-ecosystem|A_product_and_ecosystem|附录 B|Appendix B|附录 C|Appendix C/i, `${path} leaked removed appendix or product paper reference`);

    const figures = [...prose.matchAll(/<figure class="whitepaper-figure">([\s\S]*?)<\/figure>/g)];
    assert.equal(figures.length, figureCount, `${path} figure count`);
    for (const [, fig] of figures) {
      assert.ok(fig.includes(`/whitepaper/figures/${locale}/b`), `${path} localized SVG path`);
      assert.match(fig, /width="1000" height="\d+"/);
      assert.match(fig, /<figcaption>[^<]+<\/figcaption>/);
    }

    assert.match(prose, /<div class="table-wrapper" tabindex="0" role="region"/);
    if (path === "/en/whitepaper/technology-and-cognition") {
      assert.ok(prose.includes("satisfy the applicable conflict checks"));
      assert.ok(prose.includes("extend beyond a single repository, app, or device"));
      assert.ok(prose.includes("roughly 80%"));
      assert.ok(prose.includes("88% to 97%"));
      assert.ok(prose.includes("Native mobile terminal"));
    }
    if (path === "/whitepaper/technology-and-cognition") {
      assert.ok(prose.includes("版本基线是否通过冲突校验"));
      assert.ok(prose.includes("约八成"));
      assert.ok(prose.includes("88% 至 97%"));
      assert.ok(prose.includes("原生移动终端"));
    }
  }
});

test("returns 404 for product whitepaper and unknown slugs in both languages", async () => {
  for (const path of [
    "/whitepaper/product-and-ecosystem",
    "/en/whitepaper/product-and-ecosystem",
    "/whitepaper/does-not-exist",
    "/en/whitepaper/does-not-exist",
  ]) {
    const res = await fetchRoute(path);
    assert.equal(res.status, 404, path);
  }
});

test("ships only technical whitepaper PDFs and 6 localized SVG figures", async () => {
  for (const pdf of [
    "morphz-technology-and-cognition-whitepaper-zh.pdf",
    "morphz-technology-and-cognition-whitepaper-en.pdf",
  ]) {
    const info = await stat(new URL(`../public/whitepaper/${pdf}`, import.meta.url));
    assert.ok(info.size > 500_000, `${pdf} missing or unexpectedly small`);
  }

  for (const removedPdf of [
    "morphz-product-and-ecosystem-whitepaper-zh.pdf",
    "morphz-product-and-ecosystem-whitepaper-en.pdf",
  ]) {
    await assert.rejects(stat(new URL(`../public/whitepaper/${removedPdf}`, import.meta.url)));
  }

  for (const locale of ["zh", "en"]) {
    for (const svg of ["b1-context.svg", "b2-evaluators.svg", "b3-learning.svg"]) {
      const info = await stat(new URL(`../public/whitepaper/figures/${locale}/${svg}`, import.meta.url));
      assert.ok(info.size > 500, `${locale}/${svg} missing or empty`);
    }
    for (const removedSvg of ["a1-family.svg", "a2-devices.svg", "a3-layers.svg", "a4-agreement.svg"]) {
      await assert.rejects(stat(new URL(`../public/whitepaper/figures/${locale}/${removedSvg}`, import.meta.url)));
    }
  }
});

test("exposes only the technical whitepaper across navigation, home, paper page, sitemap, and GEO endpoints", async () => {
  const [zhHome, enHome, zhPaper, enPaper, sitemap, llms, llmsFull] = await Promise.all([
    fetchRoute("/").then((r) => r.text()),
    fetchRoute("/en").then((r) => r.text()),
    fetchRoute("/paper").then((r) => r.text()),
    fetchRoute("/en/paper").then((r) => r.text()),
    fetchRoute("/sitemap.xml").then((r) => r.text()),
    fetchRoute("/llms.txt", { accept: "text/plain" }).then((r) => r.text()),
    fetchRoute("/llms-full.txt", { accept: "text/plain" }).then((r) => r.text()),
  ]);

  assert.ok(zhHome.includes('href="/whitepaper"'));
  assert.ok(enHome.includes('href="/en/whitepaper"'));
  assert.ok(zhPaper.includes('href="/whitepaper"'));
  assert.ok(enPaper.includes('href="/en/whitepaper"'));
  assert.ok(sitemap.includes("https://morphz.dev/whitepaper"));
  assert.ok(sitemap.includes("https://morphz.dev/en/whitepaper"));
  assert.ok(sitemap.includes("https://morphz.dev/en/whitepaper/technology-and-cognition"));
  assert.doesNotMatch(sitemap, /product-and-ecosystem/);
  assert.ok(llms.includes("https://morphz.dev/whitepaper/technology-and-cognition"));
  assert.doesNotMatch(llms, /product-and-ecosystem/);
  assert.ok(llmsFull.includes("Technical Whitepaper (December 2026 Edition)"));
  assert.doesNotMatch(llmsFull, /product-and-ecosystem/);
});
