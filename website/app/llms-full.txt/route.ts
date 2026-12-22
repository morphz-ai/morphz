import { blogsFor } from "@/lib/blog";
import { docsFor } from "@/lib/docs";
import { absoluteUrl } from "@/lib/seo";
import { paperPdf, SITE_LINKS } from "@/lib/site";
import { standardsFor } from "@/lib/standards";
import { whitepapersFor } from "@/lib/whitepaper";

export function GET() {
  const enDocs = docsFor("en");
  const enBlogs = blogsFor("en");
  const enStandards = standardsFor("en");
  const enWhitepapers = whitepapersFor("en");
  const zhWhitepapers = whitepapersFor("zh");

  const coreSlugs = new Set([
    "getting-started",
    "core-concepts",
    "contexts-and-recall",
    "sessions-and-concurrency",
    "execution-lifecycle",
    "execution-targets",
    "cognitive-applications",
    "api-and-sdk",
  ]);
  const selectedDocs = enDocs.filter((doc) => coreSlugs.has(doc.slug));

  const sections = [
    "# Morphz — Full Technical Reference for LLMs",
    "",
    `Source: ${absoluteUrl("/en")} | Repository: ${SITE_LINKS.source} | License: Apache-2.0 | Maintainer: Newvar (${SITE_LINKS.newvar})`,
    "",
    "## Executive Summary",
    "Morphz is an open-source Rust Structured Context Runtime for durable, concurrent AI agents.",
    "Instead of treating an unbounded chat transcript as memory or compressing history via lossy summarization, Morphz separates immutable observation history from structured active cognition of versioned Frames updated through validated `context_tx` transactions. Consumed logs exit active model input while remaining searchable and restorable on demand via provenance links.",
    "",
    "## Four-Layer Rust Architecture",
    "1. L1 Ingress (`morphz/src/sdk.rs`, `morphz/src/web.rs`): Multi-Session I/O, Principal identity, HTTP/WS API (`127.0.0.1:18804`).",
    "2. L2 Cognition (`morphz/src/context_db.rs`, `morphz/src/orchestrator/`, `yao/src/`): Structured Context transactions, conflict rebase, graph/text recall, typed Yao evaluator & `.hns` packages.",
    "3. L3 Scheduler (`morphz/src/scheduler/`, `morphz/src/objective.rs`): Parallel causal Threads, Thread Groups, Objectives, durable dependencies, capability leases, crash recovery.",
    "4. L4 Execution (`morphz/src/edge_node.rs`, `morphz/src/sandbox.rs`, `morphz/src/provider/`): Fail-closed native sandboxes (macOS/Linux/Windows), SSH & outbound Edge nodes, Secret Store, OpenAI/Anthropic/Gemini model routing.",
    "",
    "## Technical Whitepaper (December 2026 Edition)",
    `- Hub: ${absoluteUrl("/en/whitepaper")} (EN) | ${absoluteUrl("/whitepaper")} (ZH)`,
    ...enWhitepapers.map((wp) => `- ${wp.title}: ${wp.subtitle} — ${absoluteUrl(`/en/whitepaper/${wp.slug}`)} | PDF: ${absoluteUrl(wp.pdf)}`),
    ...zhWhitepapers.map((wp) => `- ${wp.title}：${wp.subtitle} — ${absoluteUrl(`/whitepaper/${wp.slug}`)} | PDF: ${absoluteUrl(wp.pdf)}`),
    "",
    "## STATE-Bench Evaluation Summary (ME-07)",
    "- Protocol: Same base model learns 100 historical trajectories in each of 3 domains, then solves 50 unseen held-out tasks per domain (150 total) in one attempt.",
    "- System-level results: Morphz 122/150 (81.3%) vs Mem0 Reference Agent 96/150 (64.0%) vs Letta 93/150 (62.0%).",
    `- Scope & full frozen report: ${SITE_LINKS.me07Report}`,
    `- Research paper PDFs: ${absoluteUrl(paperPdf("en"))} (EN), ${absoluteUrl(paperPdf("zh"))} (ZH)`,
    "",
    "## Core Documentation Excerpts",
    ...selectedDocs.flatMap((doc) => [
      "",
      `---`,
      `### ${doc.title} (${absoluteUrl(`/en/docs/${doc.slug}`)})`,
      "",
      doc.body.trim(),
    ]),
    "",
    "---",
    "## Technical Articles Index",
    ...enBlogs.map((post) => `- ${post.title} (${post.published}) — ${absoluteUrl(`/en/blog/${post.slug}`)}: ${post.description}`),
    "",
    "## Open Technical Standards Index (12 Drafts)",
    ...enStandards.map((std) => `- ${std.title} — ${absoluteUrl(`/en/standards/${std.slug}`)}: ${std.description}`),
    "",
  ];

  return new Response(sections.join("\n"), {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
}
