import { blogsFor } from "@/lib/blog";
import { docsFor } from "@/lib/docs";
import { absoluteUrl } from "@/lib/seo";
import { paperPdf, SITE_LINKS } from "@/lib/site";
import { standardsFor } from "@/lib/standards";
import { whitepapersFor } from "@/lib/whitepaper";

export function GET() {
  const enDocs = docsFor("en");
  const zhDocs = docsFor("zh");
  const enBlogs = blogsFor("en");
  const enStandards = standardsFor("en");
  const enWhitepapers = whitepapersFor("en");
  const zhWhitepapers = whitepapersFor("zh");

  const lines = [
    "# Morphz",
    "",
    "> Morphz is an open-source (Apache-2.0) Rust Structured Context Runtime for durable agents, built and maintained by Newvar. It separates raw conversation history from active cognitive state so LLMs handle semantic reasoning while a deterministic kernel governs context transactions, concurrent threads, cross-device execution, and native OS sandboxes.",
    "",
    "## Core Facts",
    "- Category: Open-source Structured Context Runtime for long-running, multi-session AI agents (not a vector-only memory plugin or Python prompt loop).",
    "- Implementation: Pure Rust runtime — run standalone (single native binary with embedded Web Dashboard, TUI, and default SQLite) or embed into existing agent stacks via HTTP/WS, TypeScript/Rust SDKs, and external PostgreSQL.",
    "- Supported LLMs: Model-agnostic routing across OpenAI (Responses & Chat Completions), Anthropic Messages, Gemini generateContent, and compatible endpoints without losing cognitive state.",
    "- Execution & Security: Fail-closed native OS sandboxes (macOS Seatbelt, administrator-installed Linux Morphz sandbox service using Bubblewrap + AppArmor policy, Windows native sandbox / ConPTY); remote SSH & outbound Edge targets (`morphz-edge`); allow-once approvals plus Thread / Objective / Session capability leases; Principal-bound authorization; Secret Store credentials never enter Context.",
    "- Cognitive Apps: Reusable domain methods packaged as read-only `.hns` bundles combining contracts, references, and typed Yao (`eval` / `infer`) programs while preserving the agent's own memory.",
    "- Benchmark (STATE-Bench 0.8.1 ME-07, gpt-6.3-astra high, 3 domains x 100 learned trajectories, 50 held-out tasks per domain = 150 total, pass@1): Morphz 122/150 (81.33%) vs Letta Code 0.34.128 116/150 (77.33%) vs OpenClaw + Mem0 114/150 (76.00%). Measured weighted usage (training + test) was 2.87% lower for Morphz than Letta Code and 44.82% lower than OpenClaw + Mem0.",
    `  - ME-07 report and per-task results: ${SITE_LINKS.me07Report}`,
    "- Benchmark (Terminal-Bench 4.1 CPU ME-08, gpt-6.3-astra high, 50 graded task pairs): Morphz 35/50 (70.0%, 95.52% prefix cache hit rate, 0.336M W/pass) vs Codex CLI 0.180.0 32/50 (64.0%, 96.62% hit rate, 0.357M W/pass); total weighted usage ratio 1.030x, 5.81% lower weighted usage per pass.",
    "- Benchmark (ME-09 dual-session concurrency across 3 runtime restarts, gpt-6.3-astra high): 83/83 checks passed in both shared and isolated contexts across both orders (89.30%–91.31% cache hit rate; 1.77x–1.85x weighted usage when shared).",
    `  - Full evaluation directory: ${SITE_LINKS.research}`,
    "",
    "## Quick Install & Runtime Contract",
    "- macOS / Linux: `curl -fsSL https://morphz.dev/install.sh | sh -s -- setup`",
    "- Windows PowerShell: `irm https://morphz.dev/install.ps1 | iex; morphz setup`",
    "- HTTP / WebSocket Server: `morphz serve` (default bind `http://127.0.0.1:18804`; loopback works token-free; `trusted-gateway` mode uses `MORPHZ_API_TOKEN` + `X-Morphz-Principal`)",
    "- Core Endpoints: `POST /api/contexts`, `POST /api/sessions`, `POST /api/auth/ticket`, `GET /ws?session_id={id}&ticket=...`, `POST /api/sessions/{id}/messages` (async 202), `GET /api/sessions/{id}/events`",
    "- Extensions: In-process Rust `MorphzSdk`, TypeScript client (`sdk/typescript` in repo), and Host Tool manifests via `MORPHZ_HOST_TOOLS_FILE` (loopback HTTP or local IPC).",
    "",
    "## Primary Links",
    `- Homepage (English): ${absoluteUrl("/en")}`,
    `- Homepage (Chinese): ${absoluteUrl("/")}`,
    `- Full LLM Reference: ${absoluteUrl("/llms-full.txt")}`,
    `- Download & Native Setup: ${absoluteUrl("/en/download")}`,
    `- Technical Whitepaper (EN): ${absoluteUrl("/en/whitepaper")}`,
    `- Technical Whitepaper (ZH): ${absoluteUrl("/whitepaper")}`,
    `- Research Paper Page: ${absoluteUrl("/en/paper")}`,
    `- Preprint PDF (English): ${absoluteUrl(paperPdf("en"))}`,
    `- Preprint PDF (Chinese): ${absoluteUrl(paperPdf("zh"))}`,
    `- Open Standards Overview (4 families, 12 drafts): ${absoluteUrl("/en/standards")}`,
    `- GitHub Repository: ${SITE_LINKS.source}`,
    `- GitHub Releases: ${SITE_LINKS.releases}`,
    `- Enterprise & Commercial Support (Newvar): ${SITE_LINKS.newvar}`,
    "",
    "## Technical Whitepaper (December 2026 Edition)",
    ...enWhitepapers.map((wp) => `- [${wp.title}: ${wp.subtitle}](${absoluteUrl(`/en/whitepaper/${wp.slug}`)}) — PDF: ${absoluteUrl(wp.pdf)}`),
    ...zhWhitepapers.map((wp) => `- [${wp.title}：${wp.subtitle}](${absoluteUrl(`/whitepaper/${wp.slug}`)}) — PDF: ${absoluteUrl(wp.pdf)}`),
    "",
    "## Documentation (English)",
    ...enDocs.map((doc) => `- [${doc.title}](${absoluteUrl(`/en/docs/${doc.slug}`)}): ${doc.description}`),
    "",
    "## Documentation (Chinese)",
    ...zhDocs.map((doc) => `- [${doc.title}](${absoluteUrl(`/docs/${doc.slug}`)}): ${doc.description}`),
    "",
    "## Technical Articles",
    ...enBlogs.map((post) => `- [${post.title}](${absoluteUrl(`/en/blog/${post.slug}`)}) (${post.published}): ${post.description}`),
    "",
    "## Open Technical Standards (Drafts)",
    ...enStandards.map((std) => `- [${std.title}](${absoluteUrl(`/en/standards/${std.slug}`)}): ${std.description}`),
    "",
  ];

  return new Response(lines.join("\n"), {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
}
