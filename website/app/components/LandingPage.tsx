import Link from "next/link";
import { LinkArrow } from "./LinkArrow";
import "../os-home.css";
import type { Locale } from "@/lib/docs";
import { homeJsonLd } from "@/lib/seo";
import { sitePath, SITE_LINKS } from "@/lib/site";
import { CoreCapabilitiesGrid } from "./CoreCapabilitiesGrid";
import { HeroCommandBar } from "./HeroCommandBar";
import { HowToUseSection } from "./HowToUseSection";
import { JsonLd } from "./JsonLd";
import { SiteFooter } from "./SiteFooter";
import { SiteHeader } from "./SiteHeader";
import { RevisionExample } from "./RevisionExample";

const content = {
  zh: {
    titleTop: "让智能体的上下文",
    titleBottom: "可以逐次修订。",
    lead: "Morphz 是开源智能体运行时。模型提出修改，内核校验后提交。每次修订都能追溯到原始记录。",
    localCta: "本地试跑",
    integrateCta: "接入现有系统",
    evidenceTitle: "跨任务实测、开放规范与源码边界",
    evidenceLead: "所有核心主张附公开评测脚本、双语预印本、开放规范草案与透明 Rust 源码。",
    benchTitle: "STATE-Bench 跨任务经验复用实测对比",
    benchNote: "同模型（gpt-6.3-astra high）在 3 个领域各学习 100 条历史轨迹，单次实测各 50 项留出任务（共 150 项）。",
    benchFoot: "按已计量的学习和答题用量，Morphz 的加权用量较 Letta Code 低 2.87%、较 OpenClaw + Mem0 低 44.82%。Terminal-Bench 4.1 配对测试中，Morphz 通过 35/50，Codex CLI 通过 32/50。",
    benchReportLabel: "查看完整评测报告",
    benchRows: [
      { name: "Morphz", score: 122, total: 150, pct: 81.3, highlight: true },
      { name: "Letta Code 0.34.128", score: 116, total: 150, pct: 77.3, highlight: false },
      { name: "OpenClaw + Mem0", score: 114, total: 150, pct: 76.0, highlight: false },
    ],
    specs: [
      ["可独立运行 · 可嵌入内核", "纯 Rust 运行时，既可直接启动，也可经 HTTP/WS 与 SDK 嵌入智能体系统"],
      ["多模型自由路由", "OpenAI / Anthropic / Gemini 及兼容端点随时切换不丢记忆"],
      ["Host Tool 扩展", "通过本机 HTTP / IPC 清单接入内网 API，凭证与权限留在宿主"],
      ["Apache-2.0 开放", "内核、开放规范草案与公开评测脚本全部开源"],
    ],
    evidenceLinks: [
      ["技术白皮书", "结构化上下文、原生并发与模型认知训练（全文与 PDF）", "whitepaper"],
      ["双语论文", "非确定性认知符号求值预印本", "paper"],
      ["开放规范", "Morphz 开放标准工作区 · 4 个规范族，12 份草案", "standards"],
      ["技术文章", "7 篇架构与机制说明文章", "blog"],
      ["产品文档", "快速开始、核心概念与 CLI 手册", "docs"],
    ],
    faqTitle: "常见架构问题与边界对比",
    faqs: [
      {
        question: "Morphz 与 Mem0、Letta 或外挂向量记忆有什么区别？",
        answer:
          "外挂记忆层通常把检索片段重新拼进聊天历史；Morphz 是完整的智能体运行时内核，通过经校验的上下文事务直接维护活跃认知帧，让已吸收日志无损退出活跃输入，同时内置并发调度、目标追踪与原生沙箱。",
      },
      {
        question: "Morphz 与工作流编排框架是什么关系，可以一起用吗？",
        answer:
          "可以。Morphz 负责持久化认知状态、多会话接入与受控工具执行，业务系统或现有编排层既可通过 HTTP / WebSocket 契约接入，也可以通过 Rust MorphzSdk 与 Host Tool 清单组合调用。",
      },
      {
        question: "部署需要外部数据库或绑定特定大模型吗？",
        answer:
          "不需要。单原生二进制默认内嵌 SQLite 与 Web 控制台，零外部依赖即可独立运行，也支持通过 HTTP/WS 或 SDK 嵌入业务系统并在生产环境切换外部 PostgreSQL；模型路由支持 OpenAI、Anthropic、Gemini 及兼容端点，切换模型不丢失认知状态。",
      },
      {
        question: "本地和远端设备的工具执行如何保证安全？",
        answer:
          "所有工具执行经过默认拒绝的原生操作系统沙箱（macOS、Linux 沙箱服务、Windows），配合一次性审批或线程、目标、会话三级能力租约，主体身份与权限显式绑定，密钥库凭证绝不进入模型上下文。",
      },
    ],
    sourceMapTitle: "四层确定性架构 · Rust 源码边界",
    sourceMap: [
      ["L1 · 接入层", "多路会话接入层", "Session I/O、Principal 身份与 HTTP/WS", "morphz/src/sdk.rs · web.rs", "tree/main/morphz/src"],
      ["L2 · 认知层", "结构化上下文与认知层", "上下文事务、并发冲突重放、召回与 Yao / .hns", "morphz/src/context_db.rs · orchestrator/ · yao/src/", "tree/main/morphz/src/orchestrator"],
      ["L3 · 调度层", "确定性并发调度内核", "持久依赖、租约与断点恢复", "morphz/src/scheduler/ · objective.rs", "tree/main/morphz/src/scheduler"],
      ["L4 · 执行层", "沙箱、Edge 与模型路由层", "原生沙箱、SSH / Edge 节点、密钥库与路由", "morphz/src/edge_node.rs · sandbox.rs · provider/", "tree/main/morphz/src/provider"],
    ],

    closingRegionLabel: "获取运行时与商业支持",
    desktopTitle: "开源运行时与内置控制台",
    desktopLead: "单原生二进制内嵌 Web 控制台与终端界面，既可本机直接运行，也可嵌入现有系统检查认知上下文、因果线程与执行节点（独立桌面端开发中）。",
    desktopAction: "查看下载与安装",
    enterpriseTitle: "企业级交付与商业支持",
    enterpriseLead: "需要 AI 硬件跨端大脑、企业私有化部署或 2–4 周驻场式交付（FDE）？由创建团队新变元（Newvar）直接支持。",
    enterpriseAction: "前往 newvar.ai",
  },
  en: {
    titleTop: "Context your",
    titleBottom: "agent can revise.",
    lead: "Morphz is an open-source agent runtime. The model proposes a change, the kernel validates it, and each revision links back to its source.",
    localCta: "Run locally",
    integrateCta: "Integrate into your stack",
    evidenceTitle: "Cross-task benchmarks, open specs, and source boundaries",
    evidenceLead: "Reproducible benchmarks, bilingual preprint, open draft specifications, and transparent Rust modules.",
    benchTitle: "STATE-Bench cross-task experience reuse",
    benchNote: "Same base model (gpt-6.3-astra high) learns 100 trajectories in each of 3 domains and solves 50 held-out tasks per domain (150 total) in one attempt.",
    benchFoot: "Measured weighted usage for training and testing was 2.87% lower for Morphz than for Letta Code and 44.82% lower than for OpenClaw + Mem0. On Terminal-Bench 4.1 CPU, Morphz passed 35/50 vs Codex CLI 32/50.",
    benchReportLabel: "Read full eval report",
    benchRows: [
      { name: "Morphz", score: 122, total: 150, pct: 81.3, highlight: true },
      { name: "Letta Code 0.34.128", score: 116, total: 150, pct: 77.3, highlight: false },
      { name: "OpenClaw + Mem0", score: 114, total: 150, pct: 76.0, highlight: false },
    ],
    specs: [
      ["Standalone & Embeddable Kernel", "Pure Rust runtime — run standalone or embed via HTTP/WS & SDKs"],
      ["Model-Agnostic Routing", "Switch OpenAI, Anthropic, Gemini, or compatible endpoints with state intact"],
      ["Host Tool Bridge", "Expose internal APIs via loopback HTTP or local IPC manifests; credentials stay host-owned"],
      ["Apache-2.0 Open", "Kernel, open draft specifications, and public eval suite"],
    ],
    evidenceLinks: [
      ["WHITEPAPER", "Technology & Cognition — Structured Context & Runtime (Full text & PDF)", "whitepaper"],
      ["PREPRINT", "Bilingual research paper & experiments", "paper"],
      ["STANDARDS", "Morphz open specifications · 4 families, 12 drafts", "standards"],
      ["ARTICLES", "7 architecture & design articles", "blog"],
      ["DOCS", "Setup, core concepts & CLI reference", "docs"],
    ],
    faqTitle: "Architecture FAQ & positioning",
    faqs: [
      {
        question: "How does Morphz differ from Mem0, Letta, or vector memory plugins?",
        answer:
          "Memory plugins retrieve chunks back into a flat chat log. Morphz is a full agent runtime kernel that evolves structured cognition through versioned Frames via validated context_tx transactions, retires consumed logs losslessly, and combines concurrency scheduling with native OS sandboxes.",
      },
      {
        question: "Can Morphz work alongside workflow orchestration frameworks?",
        answer:
          "Yes. Morphz owns durable cognitive state, multi-session ingress, and governed tool execution. Existing services or orchestrators can integrate over the HTTP/WS contract, embed MorphzSdk in Rust, or expose internal APIs through Host Tool manifests.",
      },
      {
        question: "Does Morphz require an external database or a specific LLM vendor?",
        answer:
          "No. A single native Rust binary embeds SQLite and the Web Dashboard for zero-dependency standalone runs, and embeds into existing stacks over HTTP/WS or SDKs with external PostgreSQL for production. Model routing supports OpenAI, Anthropic, Gemini, and compatible endpoints without losing cognitive state.",
      },
      {
        question: "How are local and remote tool executions secured?",
        answer:
          "Tool execution runs behind fail-closed native sandboxes (macOS, Linux sandbox service, Windows) with allow-once approvals or Thread, Objective, and Session capability leases. Authorization binds to Principal identity and Secret Store credentials never enter Context.",
      },
    ],
    sourceMapTitle: "Four-layer deterministic architecture · Rust source map",
    sourceMap: [
      ["L1 · INGRESS", "Multi-Session Ingress", "Session I/O, Principal identity & HTTP/WS", "morphz/src/sdk.rs · web.rs", "tree/main/morphz/src"],
      ["L2 · COGNITION", "Structured Context & Mind", "Context transactions, conflict rebase, recall & Yao / .hns", "morphz/src/context_db.rs · orchestrator/ · yao/src/", "tree/main/morphz/src/orchestrator"],
      ["L3 · SCHEDULER", "Deterministic Scheduler Kernel", "Durable dependencies, leases & crash recovery", "morphz/src/scheduler/ · objective.rs", "tree/main/morphz/src/scheduler"],
      ["L4 · EXECUTION", "Sandbox · Edge · Model Routing", "Native sandboxes, SSH / Edge targets, Secret Store & routing", "morphz/src/edge_node.rs · sandbox.rs · provider/", "tree/main/morphz/src/provider"],
    ],

    closingRegionLabel: "Runtime downloads and commercial support",
    desktopTitle: "Open-source Runtime & embedded Dashboard",
    desktopLead: "Single native Rust binary with built-in Web Dashboard and TUI — run standalone or embed into your stack to inspect Context, causal Threads, and Execution Targets (standalone Desktop app in development).",
    desktopAction: "Downloads & setup",
    enterpriseTitle: "Enterprise & FDE commercial support",
    enterpriseLead: "Multi-device AI hardware backends, private deployment, or 2–4 week FDE delivery by Newvar.",
    enterpriseAction: "Visit newvar.ai",
  },
} as const;

export function LandingPage({ locale }: { locale: Locale }) {
  const t = content[locale];
  const docs = sitePath(locale, "/docs");
  const download = sitePath(locale, "/download");
  const paper = sitePath(locale, "/paper");

  const evidenceHref = (kind: string) => {
    if (kind === "whitepaper") return sitePath(locale, "/whitepaper");
    if (kind === "blog") return sitePath(locale, "/blog");
    if (kind === "paper") return paper;
    if (kind === "standards") return sitePath(locale, "/standards");
    return docs;
  };

  return (
    <div className={`landing-shell landing-clean landing-os landing-clean--${locale}`}>
      <JsonLd data={homeJsonLd(locale, t.faqs)} />
      <SiteHeader locale={locale} />

      <main id="main-content" tabIndex={-1}>
        <section className="dev-intro" aria-labelledby="dev-title">
          <div className="dev-intro__inner">
            <div className="dev-intro__spread">
              <div className="dev-intro__copy">
                <h1 id="dev-title">{t.titleTop}<br />{t.titleBottom}</h1>
                <p>{t.lead}</p>
                <div className="dev-actions">
                  <a className="dev-primary" href="#install">{t.localCta}</a>
                  <a className="dev-link" href="#quickstart">{t.integrateCta}</a>
                </div>
              </div>
              <RevisionExample locale={locale} />
            </div>
            <HeroCommandBar locale={locale} />
          </div>
        </section>

        <CoreCapabilitiesGrid locale={locale} />

        {/* Screen 7: How to Integrate & Use (4 Paths + Verified Contract Code) */}
        <HowToUseSection locale={locale} />

        {/* Screen 8: Cross-Task Benchmarks, Open Standards, FAQ & Rust Source Map */}
        <section className="ms-band ms-band--white" id="evidence" aria-labelledby="ms-evidence-title">
          <div className="ms-band__inner">
            <header className="ms-section__head">
              <h2 id="ms-evidence-title">{t.evidenceTitle}</h2>
              <p>{t.evidenceLead}</p>
            </header>

            <div className="ms-evidence">
              <div className="ms-evidence__left">
                <div className="ms-bench">
                  <div className="ms-bench__hero-row">
                    <div className="ms-bench__head">
                      <h3>{t.benchTitle}</h3>
                      <p>{t.benchNote}</p>
                    </div>
                    <div className="ms-bench__stat" aria-hidden="true">
                      <strong>122<span>/150</span></strong>
                      <em>81.3%</em>
                    </div>
                  </div>
                  <div className="os-bench-bars">
                    {t.benchRows.map((row) => (
                      <div className={`os-bench-row${row.highlight ? " is-highlight" : ""}`} key={row.name}>
                        <div className="os-bench-row__label">
                          <strong>{row.name}</strong>
                          <span>{`${row.score} / ${row.total} (${row.pct.toFixed(1)}%)`}</span>
                        </div>
                        <div className="os-bench-row__track" aria-hidden="true">
                          <span style={{ width: `${row.pct}%` }} />
                        </div>
                      </div>
                    ))}
                  </div>
                  <div className="ms-bench__foot">
                    <span>{t.benchFoot}</span>
                    <a
                      className="os-inline-link"
                      href={SITE_LINKS.me07Report}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {t.benchReportLabel} <LinkArrow external />
                    </a>
                  </div>
                </div>

                <dl className="ms-specs-grid">
                  {t.specs.map(([label, value]) => (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
              </div>

              <div className="ms-evidence__right">
                <nav className="ms-index-list" aria-label={t.evidenceTitle}>
                  {t.evidenceLinks.map(([tag, title, kind]) => (
                    <Link href={evidenceHref(kind)} key={title}>
                      <code>{tag}</code>
                      <span>{title}</span>
                      <LinkArrow />
                    </Link>
                  ))}
                </nav>
              </div>
            </div>

            <section className="ms-faq" id="faq" aria-labelledby="ms-faq-title">
              <h3 id="ms-faq-title">{t.faqTitle}</h3>
              <dl className="ms-faq__grid">
                {t.faqs.map((item) => (
                  <div key={item.question}>
                    <dt>{item.question}</dt>
                    <dd>{item.answer}</dd>
                  </div>
                ))}
              </dl>
            </section>

            <section className="ms-sourcemap" id="architecture" aria-labelledby="ms-sourcemap-title">
              <h3 id="ms-sourcemap-title">{t.sourceMapTitle}</h3>
              <div className="ms-sourcemap__grid">
                {t.sourceMap.map(([index, title, desc, paths, relUrl]) => (
                  <a
                    className="ms-sourcemap__col"
                    href={`${SITE_LINKS.source}/${relUrl}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    key={index}
                  >
                    <span className="ms-sourcemap__index">{index}</span>
                    <strong>{title}</strong>
                    <p>{desc}</p>
                    <code>{paths}</code>
                  </a>
                ))}
              </div>
            </section>
          </div>
        </section>

        {/* Closing Handoff */}
        <section className="ms-band ms-band--mist ms-band--closing" aria-label={t.closingRegionLabel}>
          <div className="ms-closing">
            <div>
              <h2>{t.desktopTitle}</h2>
              <p>{t.desktopLead}</p>
              <Link className="os-inline-link" href={download}>
                {t.desktopAction} <LinkArrow />
              </Link>
            </div>
            <div>
              <h2>{t.enterpriseTitle}</h2>
              <p>{t.enterpriseLead}</p>
              <a
                className="os-inline-link"
                href={SITE_LINKS.newvar}
                target="_blank"
                rel="noopener noreferrer"
              >
                {t.enterpriseAction} <LinkArrow external />
              </a>
            </div>
          </div>
        </section>
      </main>

      <SiteFooter locale={locale} />
    </div>
  );
}
