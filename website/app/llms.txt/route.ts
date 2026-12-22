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
    "- Benchmark (STATE-Bench ME-07, system-level local comparison, 3 domains x 100 learned trajectories, 50 unseen held-out tasks per domain = 150 total, 1 attempt each): Morphz 122/150 (81.3%) vs Mem0 Reference Agent 96/150 (64.0%) vs Letta 93/150 (62.0%).",
    `  - Full frozen report: ${SITE_LINKS.me07Report}`,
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
