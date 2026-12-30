<p align="center">
  <img src="website/public/brand/morphz-mark-cyan.svg" alt="Morphz" width="96" height="96">
</p>

<h1 align="center">Morphz</h1>

<p align="center">
  <strong>Structured Context Runtime for Durable Agents.</strong>
</p>

<p align="center">
  Separate raw conversation history from active cognitive state — LLMs handle semantic reasoning and proposals, while a deterministic Rust kernel governs context transactions, concurrent threads, cross-device execution, and native OS sandboxes.
</p>

<p align="center">
  <a href="https://github.com/morphz-ai/morphz/actions/workflows/ci.yml"><img src="https://github.com/morphz-ai/morphz/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/morphz-ai/morphz/releases/latest"><img src="https://img.shields.io/github/v/release/morphz-ai/morphz?label=release&color=0ea5e9" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="Apache-2.0 License"></a>
  <a href="rust-toolchain.toml"><img src="https://img.shields.io/badge/rust-1.97%2B-orange.svg" alt="Rust 1.97+"></a>
  <a href="https://morphz.dev/en/paper"><img src="https://img.shields.io/badge/paper-bilingual%20preprint-0f766e.svg" alt="Research Preprint"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://morphz.dev/en">Open-Source Site</a> ·
  <a href="https://morphz.dev/en/docs">Docs</a> ·
  <a href="https://morphz.dev/en/paper">Paper</a> ·
  <a href="https://morphz.dev/en/standards">Standards</a> ·
  <a href="https://morphz.ai/en">Morphz App</a> ·
  <a href="https://morphz.cloud">Morphz Cloud</a> ·
  <a href="https://newvar.ai">Newvar</a>
</p>

<p align="center">
  <a href="https://morphz.dev/en/#demo">
    <img src="website/public/video/morphz-structured-context-en-20261026-v6.jpg" alt="Morphz technical explainer: From Chat Completion to Structured Context Evaluation" width="920">
  </a>
</p>

<p align="center">
  <a href="https://morphz.dev/en/#demo"><strong>Watch the technical explainer · 3:04 →</strong></a>
  &nbsp;·&nbsp;
  <a href="https://morphz.dev/en/#demo">Watch the runtime film · 1:17 →</a>
</p>

---

**Morphz** is an open-source, pure-Rust agent runtime designed to run **standalone on a single machine** (single native binary with embedded SQLite, Web Dashboard, and TUI) or **deployed as a multi-session cloud service** (Docker, external PostgreSQL with shared leases, `trusted-gateway` principal isolation, and outbound `morphz-edge` execution nodes).

## Why Morphz?

Most agent frameworks treat an ever-growing chat transcript as memory and bolt on vector search or lossy summarization once the context window overflows. Morphz replaces the chat loop with a transactional cognitive kernel:

| Dimension | Chat Loops & Memory Plugins | Morphz Structured Context Runtime |
| :--- | :--- | :--- |
| **State representation** | Flat append-only transcript + retrieved chunks pasted back into prompts | Durable, versioned **Mind Frames** decoupled from raw session logs |
| **Context maintenance** | Lossy summarization triggered near token limits | Atomic `context_tx` (`derive` / `revise` / `relate` / `retire`); consumed logs exit active input while remaining intact for provenance recall |
| **Parallel work** | Single-turn loop blocks chat, or spawns stateless sub-agents without shared state | One agent advances multiple causal **Threads** & **Objectives** concurrently; Frame-level optimistic concurrency automatically rebases disjoint edits |
| **Multi-device execution** | State trapped on one laptop or tied to one process | Central service owns cognition & progress; local, managed SSH, and outbound `morphz-edge` nodes keep files, tools, and permissions on their own devices |
| **Tool security** | Prompt-level guardrails or broad container trust | Fail-closed native OS sandboxes (macOS, Linux sandbox service, Windows) + allow-once approvals & Thread/Objective/Session leases + Secret Store isolation |
| **Model & stack lock-in** | Coupled to one provider or Python framework | Model-agnostic native routing across **OpenAI, Anthropic, Gemini**, and compatible endpoints without losing cognitive state |

---

## Core Capabilities

### 1. Atomic Context Transactions (No Lossy Compaction)

In a single turn, the model can propose tool actions and submit a validated `context_tx` to evolve its structured working memory—retiring consumed raw logs out of active input while preserving every original event in read-only history for lexical, temporal, or provenance-graph recall.

```lisp
(context-tx
  (base-version 12)
  (reason "absorbed test log")
  (derive test-result (from @e42) (tests passed))
  (revise release (goal ship-v1) (stage packaging))
  (relate test-result supports release)
  (retire @e42))
```

<p align="center">
  <img src="website/public/images/articles/morphz-context-memory-en-v2.jpeg" alt="How Morphz manages Context and Memory via atomic context_tx transactions" width="880">
</p>

### 2. One Agent, Many Causal Threads

Morphz separates four first-class runtime primitives so background work never blocks live conversation:

- **`Context`** — durable, shared cognitive state owned by an Agent across Sessions and restarts.
- **`Session`** — an isolated I/O and Principal participation boundary mounted onto a Context.
- **`Thread`** — an independent causal execution path scheduled via `schedule_tx` with durable dependencies and Thread Groups.
- **`Objective`** — a supervised multi-turn goal with crash-safe recovery, pause/resume controls, and completion auditing.

Keep the original work while starting again before a particular message, or compare two branches that differ by a single cognitive frame. [Cognitive Versioning (Chinese)](docs/morphz_cognitive_versioning.md) records new inputs by default on native file-backed SQLite and PostgreSQL. It does not undo file changes or external actions.

### 3. Shared Brain, Distributed Governed Execution

Decisions, cognitive state, and scheduling live in the Morphz service; files, tools, and execution permissions stay on each machine. Devices connect outbound via `morphz-edge` or managed SSH—no peer-to-peer pairing and no primary laptop required.

<p align="center">
  <img src="website/public/images/articles/decision-execution-en-v2.png" alt="Three computers sharing one Morphz Agent Service with local execution boundaries" width="820">
</p>

### 4. Programmable Cognitive Applications (`.hns` & Yao)

Package domain contracts, reference knowledge, and typed S-expression workflows (combining deterministic `eval` steps with model-driven `infer` calls) into read-only `.hns` bundles. Switching applications changes *how* the agent works without resetting *what* it knows.

```lisp
(manifest (id file-review) (version "1.0.0")
  (title "File Review")
  (capabilities (tools read)))
(contract
  (purpose "Review README.md for concrete issues."))
(eval (requires (tools read))
  (seq
    (bind doc (call read (path "README.md")))
    (infer (captures doc) (returns String)
      "Review this document under contract.")))
```

<details>
<summary><strong>View Cognitive Application execution diagram</strong></summary>
<p align="center">
  <img src="website/public/images/articles/cognitive-applications-mechanism-en-v3.png" alt="How Morphz Cognitive Applications mount read-only methods onto shared cognition" width="880">
</p>
</details>

---

## Benchmarks & Research

All core architectural claims are backed by a bilingual research preprint and frozen, SHA-256-verified experiment artifacts published directly in this repository:

| Evaluation | Protocol & Scope | Morphz Result | Baseline / Reference | Frozen Artifact |
| :--- | :--- | :--- | :--- | :--- |
| **Cross-Task Experience Reuse**<br>(`STATE-Bench 0.8.1` ME-07) | 3 domains × 100 learned trajectories, 150 held-out tasks (`pass@1`, `gpt-6.3-astra` high, Dec 29 rerun) | **122 / 150 (81.33%)**<br>Measured W `31.115M` (**−2.87%** vs Letta Code, **−44.82%** vs OpenClaw + Mem0) | Letta Code 0.34.128: `116/150 (77.33%)` (`32.036M` W)<br>OpenClaw + Mem0: `114/150 (76.00%)` (`56.391M` W) | [ME-07 Report · Letta Code 0.34.128](docs/research/paper_evaluation/me07_letta_code_20261229/README.md) |
| **Terminal External Validity**<br>(`Terminal-Bench 4.1 CPU` ME-08) | 50 graded task pairs, `gpt-6.3-astra` high, 1 attempt, official verifier (Dec 29 rerun) | **35 / 50 (70.0%)**<br>`95.52%` cache hit · `0.336M` W/pass (**−5.81%**) | Codex CLI 0.180.0: `32/50 (64.0%)`<br>`96.62%` cache hit · `0.357M` W/pass | [ME-08 / 09 Report](docs/research/paper_evaluation/full_20261229/README.md) |
| **Shared-Context Concurrency**<br>(ME-09) | Dual-session concurrent workload across 3 runtime restarts, forward & reverse orders (`gpt-6.3-astra` high) | **83 / 83** checks passed (both orders)<br>`89.30%–91.31%` cache hit · `1.77×–1.85×` W vs isolated | Same runtime isolated-Context control (`83/83`) | [ME-08 / 09 Report](docs/research/paper_evaluation/full_20261229/README.md) |
| **Cross-Model Generality**<br>(ME-05) | 9 model families (OpenAI, Anthropic, Gemini, Grok, DeepSeek, Kimi, GLM, Qwen) | **104 / 104** parseable responses satisfied visible Context contracts (`104/108` semantic diagnostic) | Strict schema/trace compliance varied by provider — motivating deterministic kernel checks | [ME-05 Report](docs/research/paper_evaluation/artifacts/me05_nine_model_p1_20260826/RESULT.md) |
| **Incremental Context Caching (Historical)**<br>(`Terminal-Bench 2.1` 89-task A/B) | Earlier GPT-5.6 Sol/max contemporaneous A/B across 89 tasks (compile-time opt-in feature) | Cache hit rate **`29.88% → 86.27%`**<br>Uncached input **`−81.27%`** (`73/89` vs `74/89`) | Same runtime default full-render control | [Cache Audit](docs/research/paper_evaluation/artifacts/me08_prefix_cache_ab_89adf73_all89_20260830/CACHE_ANALYSIS.md) |

> **Research Preprint**: [English PDF](website/public/paper/morphz_nondeterministic_cognitive_symbol_evaluation_preprint_en.pdf) · [中文 PDF](website/public/paper/morphz_nondeterministic_cognitive_symbol_evaluation_preprint_zh.pdf) · [All Evaluation Materials](docs/research/paper_evaluation)  
> *Note: ME-07 is a full system-level comparison (including prompts, memory maintenance, and loops); ME-08 compares 50 officially graded CPU pairs under `terminal-bench-cpu-only@4.1.0` (`W = uncached_input + 0.05 × cached_input + 5 × output`). Full protocols, raw manifests, and failure audits are linked above.*

---

## Quick Start

### 1. Run Locally (Single Native Binary)

Install a checksum-verified release binary and launch Setup (opens the embedded Web Dashboard automatically, or the terminal wizard over SSH):

```bash
# macOS (Apple Silicon & Intel) and Linux (x86_64 & ARM64)
curl -fsSL https://morphz.dev/install.sh | sh -s -- setup
```

```powershell
# Windows (x86_64 PowerShell)
irm https://morphz.dev/install.ps1 | iex
morphz setup
```

Common daily commands:

```bash
morphz                        # Start an interactive terminal session (TUI)
morphz "Inspect this repo"    # Pass an initial task directly
morphz serve                  # Start HTTP/WebSocket API & Web Dashboard (127.0.0.1:18804)
morphz doctor                 # Verify model routes, Secret Store, and native OS sandbox
morphz update                 # Upgrade to the latest verified GitHub Release (or `update rollback`)
```

> Use `--cwd <path>` when you want to bind an explicit workspace directory instead of the current shell directory. For the full walkthrough, see [Getting Started](https://morphz.dev/en/docs/getting-started).

### 2. Deploy as a Service (Docker, PostgreSQL & Cloud-Ready)

Morphz runs out of the box with embedded SQLite, and scales cleanly to multi-instance cloud deployments with **external PostgreSQL** (shared leases & migration locks), **`trusted-gateway` principal isolation**, and outbound **`morphz-edge`** remote execution nodes:

```bash
# Build the production container image from the repository Dockerfile
docker build -t morphz:latest .

# Run with PostgreSQL, trusted-gateway identity isolation, and health checks (/health)
docker run -d --name morphz \
  -p 18804:18804 \
  -e MORPHZ_BIND=0.0.0.0:18804 \
  -e MORPHZ_STORAGE_BACKEND=postgres \
  -e MORPHZ_POSTGRES_URL="postgres://user:pass@db:5432/morphz" \
  -e MORPHZ_SERVER_IDENTITY_MODE=trusted-gateway \
  -e MORPHZ_API_TOKEN="replace-with-gateway-service-token" \
  -e MORPHZ_DASHBOARD_TOKEN="replace-with-distinct-operator-token" \
  morphz:latest
```

- **Explicit backend selection**: setting `MORPHZ_POSTGRES_URL` alone never switches storage implicitly—set `MORPHZ_STORAGE_BACKEND=postgres` across all instances sharing the same schema version.
- **Separate credentials**: non-loopback `morphz serve` enforces token auth; when both gateway and operator planes are enabled, `MORPHZ_API_TOKEN` and `MORPHZ_DASHBOARD_TOKEN` must be distinct credentials. Put TLS termination and ingress access control in front of the service.
- **Remote execution nodes**: prebuilt `morphz-edge` binaries for macOS, Linux, and Windows ship alongside `morphz` in [GitHub Releases](https://github.com/morphz-ai/morphz/releases) so remote machines can join a central service via outbound connections.

See [Operations & Deployment](https://morphz.dev/en/docs/operations) for multi-instance configuration, diagnostics, and backup guidance.

---

## Integrate into Your Stack

### TypeScript SDK (`sdk/typescript`)

The repository ships a typed TypeScript client (`@morphz/sdk` workspace package in [`sdk/typescript`](sdk/typescript)) supporting Principal headers, bounded cursor pagination, single-use WebSocket tickets, and Custom Context management:

```ts
import { MorphzClient } from "@morphz/sdk";

const client = new MorphzClient({
  baseUrl: "http://127.0.0.1:18804",
  serviceToken: process.env.MORPHZ_API_TOKEN,
});
const principal = { id: "user_42", displayName: "Alice" };

// 1. Create a durable Context and mount a shared Session
const context = await client.createContext({ title: "Shared Ops Workspace" });
const session = await client.createSession(principal, {
  title: "Device A",
  mount: { type: "existing_context", context_id: context.id },
});

// 2. Mint a single-use WS ticket and subscribe before sending turns
const ws = new WebSocket(await client.sessionWebSocketUrl(principal, session.id));

// 3. Submit an idempotent parallel turn and catch up deterministically on reconnect
await client.sendMessage(principal, session.id, "Investigate delayed jobs", "req-001", {
  dispatch_mode: "parallel",
});
const events = await client.sessionEvents(principal, session.id, { afterSequence: 0 });
```

<details>
<summary><strong>Minimal HTTP / WebSocket Contract (Any Language)</strong></summary>

```bash
BASE="http://127.0.0.1:18804"
AUTH="Authorization: Bearer ${MORPHZ_API_TOKEN:-}"
JSON="Content-Type: application/json"
WHO="X-Morphz-Principal: user_42"

# 1. Create a Context and mount a Session
CTX_ID=$(curl -fsS "$BASE/api/contexts" -H "$AUTH" -H "$JSON" \
  -d '{"title":"Shared Ops Workspace"}' | jq -r .id)
SESSION_ID=$(curl -fsS "$BASE/api/sessions" -H "$AUTH" -H "$JSON" -H "$WHO" \
  -d '{"mount":{"type":"existing_context","context_id":"'"$CTX_ID"'"}}' | jq -r .id)

# 2. Mint a single-use WebSocket ticket (never put the service token in a URL)
TICKET=$(curl -fsS -X POST "$BASE/api/auth/ticket" -H "$AUTH" -H "$JSON" -H "$WHO" \
  -d '{"purpose":"ws"}' | jq -r .ticket)
# Connect WS: ws://127.0.0.1:18804/ws?session_id=$SESSION_ID&principal_id=user_42&ticket=$TICKET

# 3. Send an idempotent async turn (202 Accepted)
curl -fsS "$BASE/api/sessions/$SESSION_ID/messages" -H "$AUTH" -H "$JSON" -H "$WHO" \
  -d '{"text":"Investigate delayed jobs","client_message_id":"req-001","dispatch_mode":"parallel"}'

# 4. Catch up authoritative events by sequence cursor
curl -fsS "$BASE/api/sessions/$SESSION_ID/events?after_sequence=0" -H "$AUTH" -H "$WHO"
```

</details>

- **In-Process Rust SDK**: embed [`MorphzSdk`](morphz/src/sdk.rs) directly with zero network hop while preserving Principal authorization and Context durability.
- **Host Tool Bridge**: expose internal business APIs to Morphz over loopback HTTP or local IPC via `MORPHZ_HOST_TOOLS_FILE`—credentials and permissions remain host-owned.
- **Full Reference**: [HTTP / WS & SDK Integration Guide](https://morphz.dev/en/docs/api-and-sdk).

---

## Architecture & Repository Map

Morphz is organized as a four-layer deterministic Rust core plus companion workspace surfaces:

| Layer / Surface | Responsibility | Key Paths |
| :--- | :--- | :--- |
| **L1 · Ingress** | Session I/O, Principal identity, HTTP/WS server, Rust & TS SDKs | [`morphz/src/sdk.rs`](morphz/src/sdk.rs) · [`morphz/src/web.rs`](morphz/src/web.rs) · [`sdk/typescript/`](sdk/typescript/) |
| **L2 · Cognition** | ContextDB, Mind Projection, Frame MVCC rebase, Recall, `.hns` & Yao | [`morphz/src/context_db.rs`](morphz/src/context_db.rs) · [`morphz/src/orchestrator/`](morphz/src/orchestrator/) · [`yao/`](yao/) |
| **L3 · Scheduler** | Durable dependencies, Threads, Objectives, SharedLeases & crash recovery | [`morphz/src/scheduler/`](morphz/src/scheduler/) · [`morphz/src/objective.rs`](morphz/src/objective.rs) |
| **L4 · Execution** | Native OS sandboxes, SSH / `morphz-edge`, Secret Store & LLM routing | [`morphz/src/sandbox.rs`](morphz/src/sandbox.rs) · [`morphz/src/edge_node.rs`](morphz/src/edge_node.rs) · [`morphz/src/provider/`](morphz/src/provider/) · [`executor/`](executor/) |
| **Surfaces & Tooling** | Embedded Dashboard, Desktop/Web workspace app, evals, benchmarks & site | [`dashboard/`](dashboard/) · [`application/`](application/) · [`morphz-evals/`](morphz-evals/) · [`benchmarks/`](benchmarks/) · [`extensions/`](extensions/) · [`website/`](website/) |
| **Standards & Research** | Open draft specifications, MEPs, papers & frozen evaluation suites | [`docs/standards/`](docs/standards/README.md) · [`docs/`](docs/) |

---

## Security & Platform Support

Morphz applies one unified permission profile across file, shell, local execution, and remote targets. A model response, file, Harness, or tool output is untrusted input and never grants authority on its own.

| Platform | Supported Targets | Native Sandbox & Execution Boundary | Prebuilt Binaries |
| :--- | :--- | :--- | :--- |
| **macOS** | Apple Silicon & Intel · macOS 11+ | Native macOS Seatbelt sandbox + system Keychain | `morphz`, `morphz-edge` |
| **Linux** | x86_64 & ARM64 · glibc 2.35+ | Administrator-installed **Morphz sandbox service** (Bubblewrap + AppArmor policy; see `linux-sandbox/INSTALL.md` in release archives) | `morphz`, `morphz-edge` |
| **Windows** | x86_64 Native | ConPTY + native Windows sandbox (requires the complete Morphz Windows helper bundle) | `morphz`, `morphz-edge` |

- **Fail-closed by default**: `workspace-write` mode refuses to run if the required OS sandbox backend is unavailable; it never silently degrades to unrestricted access.
- **Scoped authorization**: grant allow-once approvals or bounded **Thread / Objective / Session** capability leases bound to a Principal identity. `full_access` removes sandbox boundaries and should only be used in isolated, trusted environments.
- **Secret isolation**: credentials live in the OS keychain or scoped Secret Store and never enter model Context or logs.

See [SECURITY.md](SECURITY.md), the [Security Documentation](https://morphz.dev/en/docs/security), and the [Sandbox & Approval Architecture](docs/morphz_sandbox_execution_and_approval_architecture.md) for deployment responsibilities and vulnerability reporting.

---

## Open Standards, Ecosystem & Development

### Open Technical Standards (Drafts)
The [`docs/standards/`](docs/standards/README.md) workspace publishes **4 standards families (12 drafts)** stewarded by Newvar—covering **Structured Context**, **Agent Trajectory**, **Mind Frame Exchange (MFX)**, and **Harness / `.hns` & Yao**. Draft specifications define implementation-independent review targets and do not by themselves assert complete runtime conformance.

### Companion Ecosystem
- **[`morphz.dev`](https://morphz.dev/en)** — Open-source runtime documentation, bilingual preprint, and open specifications.
- **[`morphz.ai`](https://morphz.ai/en)** — Personal AI agent product (Web App in closed beta; standalone macOS Desktop coming soon).
- **[`morphz.cloud`](https://morphz.cloud)** — Developer cloud service for hosting Morphz agent runtimes and managed infrastructure.
- **[`morphz-ai/morphlink`](https://github.com/morphz-ai/morphlink)** — Multi-channel bridge connecting messaging applications to a Morphz runtime.
- **[`application/`](application/README.md)** — Object-centric shared workspace application (Desktop & Web) built on Morphz Runtime.

<details>
<summary><strong>Build & Verify from Source</strong></summary>

Pinned Rust toolchain: [`rust-toolchain.toml`](rust-toolchain.toml) (`1.97.1`).

```bash
# Rust Runtime, Yao & evaluation crates
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace --all-targets
cargo build --release --workspace
```

```bash
# Embedded Web Dashboard
cd dashboard && npm ci && npm run lint && npm run test && npm run build
```

```bash
# Companion Desktop / Web Workspace App (Node.js 24.13+)
npm ci --prefix application
npm --prefix application run build
npm --prefix application test
npm --prefix application run desktop
```

See [`application/README.md`](application/README.md) for existing-profile preservation, PostgreSQL / S3 cloud storage options, and platform test suites.

</details>

---

## Commercial Support, Contributing & License

- **Created and maintained by [Newvar](https://newvar.ai)** — Looking for managed cloud services, multi-device AI hardware backends, private enterprise deployment, or 2–4 week Forward Deployed Engineering (FDE) delivery? Visit **[newvar.ai](https://newvar.ai)** or reach out at **contact@newvar.ai**.
- **Contributing & Governance**: Read [CONTRIBUTING.md](CONTRIBUTING.md) before proposing changes and [GOVERNANCE.md](GOVERNANCE.md) for project and standards governance.
- **License**: Original source code, tests, tooling, technical documentation, specifications, and public conformance fixtures are licensed under the **[Apache License 2.0](LICENSE)**. Papers, patent materials, website editorial content, brand assets, and third-party materials may have separate terms—see [LICENSE_SCOPE.md](LICENSE_SCOPE.md), [PATENTS.md](PATENTS.md), [TRADEMARKS.md](TRADEMARKS.md), and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
