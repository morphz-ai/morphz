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
    "## Benchmark Evaluation Summary (December 29, 2026 Paper Revision)",
    "- STATE-Bench 0.8.1 (ME-07, gpt-6.3-astra high, 3 domains x 100 learned trajectories, 50 held-out tasks per domain = 150 total, pass@1): Morphz 122/150 (81.33%) vs Letta Code 0.34.128 116/150 (77.33%) vs OpenClaw + Mem0 114/150 (76.00%). Measured weighted usage (training + test) was 31.115M W for Morphz, 32.036M W for Letta Code and 56.391M W for OpenClaw + Mem0. Morphz used 2.87% and 44.82% less respectively on metered requests.",
    `  - ME-07 report and per-task results: ${SITE_LINKS.me07Report}`,
    "- Terminal-Bench 4.1 CPU (ME-08, gpt-6.3-astra high, 50 graded task pairs): Morphz 35/50 (70.0%, 1,602 metered calls, 86.411M input, 95.52% hit rate, 11.762M W, 0.336M W/pass) vs Codex CLI 0.180.0 32/50 (64.0%, 1,822 metered calls, 92.717M input, 96.62% hit rate, 11.417M W, 0.357M W/pass). Total weighted usage ratio 1.030x; weighted usage per pass is 5.81% lower for Morphz.",
    "- Dual-session concurrency (ME-09, gpt-6.3-astra high, 3 runtime restarts, forward & reverse orders): 83/83 checks passed in both shared and isolated contexts (89.30%–91.31% cache hit rate; shared weighted usage 1.77x–1.85x isolated).",
    "- Core reliability & cross-model generality (ME-04 / ME-05): 8/8 authoritative commit and fault-injection tests passed (989 library tests); 9 model configurations 144/144 completed, 104/108 valid nondeterministic semantic selections (104/104 among parseable selections).",
    `- Evaluation materials: ${SITE_LINKS.research}`,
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
