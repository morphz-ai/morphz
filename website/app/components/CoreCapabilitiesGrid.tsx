import Link from "next/link";
import { LinkArrow } from "./LinkArrow";
import type { Locale } from "@/lib/docs";
import { sitePath } from "@/lib/site";
import { CodeHighlight } from "./CodeHighlight";
import { DemoShowcase } from "./DemoShowcase";

const copy = {
  zh: {
    memory: {
      titleTop: "日志留在历史里，",
      titleBottom: "结论留在上下文里",
      lead: "Morphz 将原始对话记录与活跃认知状态分离。测试通过后，智能体可以保留结论，下一轮不用重读整份日志。",
      points: [
        ["逐条修订", "模型提出认知帧修改，内核整笔校验并提交。"],
        ["移出已读日志", "已吸收的日志退出下一轮输入，原文仍保留在历史中。"],
        ["按需找回", "按关键词或时间检索，或沿来源引用找回原文。"],
      ],
      docLabel: "上下文与召回文档",
      docHref: "/docs/contexts-and-recall",
      blogLabel: "阅读文章",
      blogHref: "/blog/context-and-memory",
    },
    concurrency: {
      titleTop: "同一个智能体，",
      titleBottom: "多线程并行，对话不中断",
      lead: "运行回归测试的同时，另两条线程可以检查兼容性、整理发布说明。你随时可以追问进度。",
      stageHead: "准备一次发布 · 并行线程与汇合",
      stageMeta: "时间 →",
      workLanes: [
        {
          name: "测试线程",
          tag: "Waiting",
          steps: ["启动回归测试", "等待工具结果"],
          waiting: true,
        },
        {
          name: "兼容性线程",
          tag: "Done",
          steps: ["检查平台依赖", "完成"],
          waiting: false,
        },
        {
          name: "文档线程",
          tag: "Done",
          steps: ["整理发布说明", "完成"],
          waiting: false,
        },
      ],
      joinTitle: "汇合结果",
      joinTag: "Thread Group",
      joinLines: ["等待所需分支", "检查结论并继续打包"],
      chatLane: {
        name: "对话线程",
        tag: "Session · 不阻塞",
        steps: ["用户随时追问进度", "基于已提交认知立即回复"],
      },
      sharedTitle: "共享认知上下文",
      sharedSub: "各线程读取已提交状态并通过 context_tx 共同维护；互不冲突自动重放，同边界冲突拦截",
      primitives: [
        ["Context", "多会话与线程共享认知"],
        ["Session", "独立收发边界"],
        ["Thread", "独立因果路径"],
        ["Objective", "跨多轮与重启的目标监督"],
      ],
      docLabel: "会话与并发文档",
      docHref: "/docs/sessions-and-concurrency",
      lifeLabel: "生命周期",
      lifeHref: "/docs/execution-lifecycle",
      blogLabel: "阅读文章",
      blogHref: "/blog/one-agent-multiple-threads",
    },
    execution: {
      titleTop: "多台设备共用同一个大脑，",
      titleBottom: "工具留在各自环境安全执行",
      lead: "认知、任务与会话由同一个智能体服务统一维护；不同终端接入同一状态，各台设备各自保留文件、工具与权限。",
      serviceTitle: "Morphz 智能体服务",
      serviceBadges: ["共享认知", "任务进度", "多端会话"],
      serviceRole: "决策与状态在服务端 · 选择设备 · 检查权限 · 跟踪执行",
      linkNote: "↕ 各端访问同一份服务状态 · 操作定向下发、结果返回（不自动复制文件）",
      devices: [
        {
          name: "办公电脑 A",
          role: "客户端 + 本机节点",
          meta: "会话入口 · 本机文件 / 沙箱",
        },
        {
          name: "家用电脑 B",
          role: "客户端 + morphz-edge",
          meta: "续接同一进度 · 主动出站",
        },
        {
          name: "Linux 测试机",
          role: "托管 SSH / Edge 节点",
          meta: "定向跑 cargo test · 独立权限",
        },
      ],
      stageFoot: "电脑之间无需相互配对，也不需要选一台做主控",
      guards: [
        ["多端共享同一状态", "换电脑续接同一认知与进度，无需搬运记忆"],
        ["本机 · SSH · Edge", "按节点定向执行，文件与权限留在各自设备"],
        ["沙箱与能力租约", "macOS/Linux/Windows 默认拒绝沙箱；一次性审批与三级租约（线程/目标/会话）"],
        ["主体与凭证隔离", "线程与审批绑定操作人（Principal），凭证原文不进入上下文与日志"],
      ],
      docLabel: "执行节点与安全文档",
      docHref: "/docs/execution-targets",
      blogLabel: "阅读文章",
      blogHref: "/blog/separating-decisions-from-execution",
    },
    apps: {
      titleTop: "给智能体安装专业工作方法，",
      titleBottom: "同时保留它对项目的记忆",
      lead: "把工作约定、参考知识与类型化 S 表达式程序打包为 .hns；按任务切换方法，不重置已有认知。",
      points: [
        ["方法与记忆分离", "换用新应用直接复用项目背景与结论"],
        ["eval 与 infer 协同", "固定步骤程序执行，语义判断交由模型"],
        ["安装 ≠ 运行 ≠ 授权", "契约只读挂载，不污染记忆不绕过沙箱"],
      ],
      stageHead: "同一个智能体 · 切换只读 .hns 方法，复用共享认知",
      appFlow: [
        ["求值 1 · 代码审查.hns", "只读加载方法 → 提交审查结论", true],
        ["求值 2 · 发布说明.hns", "换用写作方法 → 直接复用结论", false],
      ] as const,
      sharedMindLabel: "共享认知上下文（持续保留）",
      sharedMindChips: ["项目背景", "用户约束", "已确认审查结论"],
      codeLabel: "示例 · file-review.hns",
      code: `(manifest (id file-review) (version "1.0.0")
  (title "File Review")
  (capabilities (tools read)))
(contract
  (purpose "Review README.md for concrete issues."))
(eval (requires (tools read))
  (seq
    (bind doc (call read (path "README.md")))
    (infer (captures doc) (returns String)
      "Review this document under contract.")))`,
      cliFoot: `$ morphz harness install ./file-review.hns
$ morphz objective create --harness=file-review@1.0.0 "审阅 README.md"`,
      docLabel: "认知应用与 Yao 文档",
      docHref: "/docs/cognitive-applications",
      blogLabel: "阅读文章",
      blogHref: "/blog/cognitive-applications",
    },
  },
  en: {
    memory: {
      titleTop: "Keep the conclusion,",
      titleBottom: "not the entire log",
      lead: "Separate raw conversation history from active cognitive state. Once tests pass, the agent can keep the result without reading the full log again on every turn.",
      points: [
        ["Atomic Frame edits", "Derive, revise, and relate Frames with provenance in one validated context_tx"],
        ["Staged retire", "Consumed logs exit active input immediately; Frames cool down or get superseded"],
        ["Graph & text recall", "Search by term or time, or traverse provenance links back to source; restore on demand"],
      ],
      docLabel: "Contexts & recall docs",
      docHref: "/docs/contexts-and-recall",
      blogLabel: "Read article",
      blogHref: "/blog/context-and-memory",
    },
    concurrency: {
      titleTop: "One shared agent,",
      titleBottom: "many causal threads advancing in parallel",
      lead: "Schedule parallel threads and join dependencies via schedule_tx — waits pause only their branch, never live chat.",
      stageHead: "RELEASE PREP · PARALLEL THREADS & JOIN",
      stageMeta: "Time →",
      workLanes: [
        {
          name: "Test Thread",
          tag: "Waiting",
          steps: ["Run regression suite", "Waiting on tool result"],
          waiting: true,
        },
        {
          name: "Compat Thread",
          tag: "Done",
          steps: ["Check platform deps", "Done"],
          waiting: false,
        },
        {
          name: "Docs Thread",
          tag: "Done",
          steps: ["Draft release notes", "Done"],
          waiting: false,
        },
      ],
      joinTitle: "Join Results",
      joinTag: "Thread Group",
      joinLines: ["Wait for required branches", "Review & continue packaging"],
      chatLane: {
        name: "Dialogue Thread",
        tag: "Session · Unblocked",
        steps: ["User asks for live status", "Replies immediately from shared state"],
      },
      sharedTitle: "Shared Cognitive Context",
      sharedSub: "Threads read committed state and evolve it via context_tx; disjoint edits rebase safely, conflicts reject",
      primitives: [
        ["Context", "Shared cognitive state"],
        ["Session", "Isolated I/O boundary"],
        ["Thread", "Independent causal path"],
        ["Objective", "Multi-turn crash-safe goal"],
      ],
      docLabel: "Sessions & concurrency docs",
      docHref: "/docs/sessions-and-concurrency",
      lifeLabel: "Lifecycle",
      lifeHref: "/docs/execution-lifecycle",
      blogLabel: "Read article",
      blogHref: "/blog/one-agent-multiple-threads",
    },
    execution: {
      titleTop: "One agent brain across devices,",
      titleBottom: "tools stay in their native environments",
      lead: "One Morphz Agent service holds cognition, tasks, and sessions; terminals share that state while each device keeps its own files, tools, and permissions.",
      serviceTitle: "Morphz Agent Service",
      serviceBadges: ["Shared Mind", "Tasks", "Sessions"],
      serviceRole: "Decisions & state on server · Select target · Check grants · Track jobs",
      linkNote: "↕ Shared state across terminals · Tools run locally (no file mirroring)",
      devices: [
        {
          name: "Work Laptop A",
          role: "Client + Local Target",
          meta: "Session ingress · Local files",
        },
        {
          name: "Home Desktop B",
          role: "Client + morphz-edge",
          meta: "Same progress · Outbound-only",
        },
        {
          name: "Linux Test Host",
          role: "Managed SSH / Edge",
          meta: "Runs cargo test · Scoped grants",
        },
      ],
      stageFoot: "Devices never pair with each other or elect a primary host",
      guards: [
        ["Shared across devices", "Switch terminals and continue the exact same agent & state"],
        ["Local · SSH · Edge", "Route tools to governed hosts while files stay local"],
        ["Sandboxes & leases", "Fail-closed macOS / Linux / Windows sandboxes; allow-once plus Thread / Objective / Session leases"],
        ["Principal & secrets", "Threads & approvals bind to Principal; secrets never enter Context"],
      ],
      docLabel: "Execution & safety docs",
      docHref: "/docs/execution-targets",
      blogLabel: "Read article",
      blogHref: "/blog/separating-decisions-from-execution",
    },
    apps: {
      titleTop: "Install reusable domain methods",
      titleBottom: "while keeping the agent’s own memory",
      lead: "Package contracts, references, and typed Yao programs as .hns bundles — switch methods without resetting memory.",
      points: [
        ["Method vs. memory", "Switch apps while reusing project context & past findings"],
        ["eval + infer together", "Deterministic skeleton in code, bounded judgment by model"],
        ["Install ≠ Run ≠ Grant", "Read-only contract mount — never pollutes Mind or bypasses grants"],
      ],
      stageHead: "ONE AGENT · SWAP READ-ONLY .hns METHODS, KEEP SHARED MIND",
      appFlow: [
        ["Eval 1 · code-review.hns", "Mount read-only → commit review findings", true],
        ["Eval 2 · release-notes.hns", "Swap method → reuse committed findings", false],
      ] as const,
      sharedMindLabel: "Shared Cognitive Context (persists across apps)",
      sharedMindChips: ["Project background", "User constraints", "Confirmed findings"],
      codeLabel: "example · file-review.hns",
      code: `(manifest (id file-review) (version "1.0.0")
  (title "File Review")
  (capabilities (tools read)))
(contract
  (purpose "Review README.md for concrete issues."))
(eval (requires (tools read))
  (seq
    (bind doc (call read (path "README.md")))
    (infer (captures doc) (returns String)
      "Review this document under contract.")))`,
      cliFoot: `$ morphz harness install ./file-review.hns
$ morphz objective create --harness=file-review@1.0.0 "Review README.md"`,
      docLabel: "Cognitive apps & Yao docs",
      docHref: "/docs/cognitive-applications",
      blogLabel: "Read article",
      blogHref: "/blog/cognitive-applications",
    },
  },
} as const;

export function CoreCapabilitiesGrid({ locale }: { locale: Locale }) {
  const t = copy[locale];

  return (
    <div id="capabilities">
      {/* Screen 01: Context Transactions (matches morphz-context-memory-zh-v2.png) */}
      <section className="ms-band ms-band--white" id="memory" aria-labelledby="ms-memory-title">
        <div className="ms-band__inner">
          <div className="ms-feature-split ms-feature-split--visual">
            <div className="ms-feature-split__copy">
              <h2 id="ms-memory-title">
                {locale === "zh" ? (
                  <>
                    {t.memory.titleTop}
                    <br />
                    {t.memory.titleBottom}
                  </>
                ) : (
                  `${t.memory.titleTop} ${t.memory.titleBottom}`
                )}
              </h2>
              <p className="ms-feature-split__lead">{t.memory.lead}</p>

              <ul className="ms-compact-list">
                {t.memory.points.map(([head, body]) => (
                  <li key={head}>
                    <strong>{head}</strong>
                    <span>{body}</span>
                  </li>
                ))}
              </ul>

              <div className="ms-feature-links">
                <Link className="os-inline-link" href={sitePath(locale, t.memory.docHref)}>
                  {t.memory.docLabel} <LinkArrow />
                </Link>
                <Link className="ms-sub-link" href={sitePath(locale, t.memory.blogHref)}>
                  {t.memory.blogLabel} <LinkArrow />
                </Link>
              </div>
            </div>

            <div className="dev-film" id="demo">
              <DemoShowcase locale={locale} />
            </div>
          </div>
        </div>
      </section>

      {/* Screen 02: Concurrent Work Threads & Join (matches concurrent-threads-zh-v1.svg) */}
      <section className="ms-band ms-band--mist" id="concurrency" aria-labelledby="ms-concurrency-title">
        <div className="ms-band__inner">
          <header className="ms-arch-head">
            <div>
              <h2 id="ms-concurrency-title">
                {locale === "zh" ? (
                  <>
                    {t.concurrency.titleTop}
                    <br />
                    {t.concurrency.titleBottom}
                  </>
                ) : (
                  `${t.concurrency.titleTop} ${t.concurrency.titleBottom}`
                )}
              </h2>
            </div>
            <p>{t.concurrency.lead}</p>
          </header>

          <div className="ms-stage-canvas ms-lanes-stage">
            <div className="ms-stage-canvas__bar">
              <span>{t.concurrency.stageHead}</span>
              <code>{t.concurrency.stageMeta}</code>
            </div>

            <div className="ms-threads-body">
              <div className="ms-threads-left">
                {t.concurrency.workLanes.map((lane) => (
                  <div className="ms-thread-lane" key={lane.name}>
                    <div className="ms-lane-meta">
                      <strong>{lane.name}</strong>
                      <code>{lane.tag}</code>
                    </div>
                    <div className="ms-lane-track">
                      {lane.steps.map((step, i) => (
                        <span
                          className={`ms-lane-node${lane.waiting && i === 1 ? " is-wait" : ""}`}
                          key={step}
                        >
                          {step}
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>

              <div className="ms-threads-join-arrow" aria-hidden="true">→</div>

              <div className="ms-threads-join">
                <code>{t.concurrency.joinTag}</code>
                <strong>{t.concurrency.joinTitle}</strong>
                {t.concurrency.joinLines.map((line) => (
                  <span key={line}>{line}</span>
                ))}
              </div>
            </div>

            <div className="ms-chat-lane">
              <div className="ms-lane-meta">
                <strong>{t.concurrency.chatLane.name}</strong>
                <code>{t.concurrency.chatLane.tag}</code>
              </div>
              <div className="ms-lane-track">
                {t.concurrency.chatLane.steps.map((step) => (
                  <span className="ms-lane-node is-chat" key={step}>{step}</span>
                ))}
              </div>
            </div>

            <div className="ms-lanes-shared-foot">
              <i aria-hidden="true" />
              <strong>{t.concurrency.sharedTitle}</strong>
              <span>{t.concurrency.sharedSub}</span>
            </div>
          </div>

          <div className="ms-primitive-strip">
            {t.concurrency.primitives.map(([name, desc]) => (
              <div key={name}>
                <code>{name}</code>
                <span>{desc}</span>
              </div>
            ))}
          </div>

          <div className="ms-feature-links ms-feature-links--row">
            <Link className="os-inline-link" href={sitePath(locale, t.concurrency.docHref)}>
              {t.concurrency.docLabel} <LinkArrow />
            </Link>
            <Link className="ms-sub-link" href={sitePath(locale, t.concurrency.lifeHref)}>
              {t.concurrency.lifeLabel} <LinkArrow />
            </Link>
            <Link className="ms-sub-link" href={sitePath(locale, t.concurrency.blogHref)}>
              {t.concurrency.blogLabel} <LinkArrow />
            </Link>
          </div>
        </div>
      </section>

      {/* Screen 03: Multi-Device Shared Agent + Separated Execution (matches decision-execution-zh-v2.png) */}
      <section className="ms-band ms-band--white" id="execution" aria-labelledby="ms-exec-title">
        <div className="ms-band__inner">
          <div className="ms-feature-split ms-feature-split--flip">
            <div className="ms-stage-canvas ms-multidev-stage">
              <div className="ms-multidev-service">
                <div className="ms-multidev-service__top">
                  <div className="ms-topo-hub__head">
                    <i aria-hidden="true" />
                    <strong>{t.execution.serviceTitle}</strong>
                  </div>
                  <div className="ms-multidev-pills">
                    {t.execution.serviceBadges.map((badge) => (
                      <code key={badge}>{badge}</code>
                    ))}
                  </div>
                </div>
                <span>{t.execution.serviceRole}</span>
              </div>

              <div className="ms-multidev-link">{t.execution.linkNote}</div>

              <div className="ms-multidev-grid">
                {t.execution.devices.map((dev) => (
                  <div className="ms-device-card" key={dev.name}>
                    <strong>{dev.name}</strong>
                    <code>{dev.role}</code>
                    <span>{dev.meta}</span>
                  </div>
                ))}
              </div>

              <div className="ms-stage-canvas__foot">{t.execution.stageFoot}</div>
            </div>

            <div className="ms-feature-split__copy">
              <h2 id="ms-exec-title">
                {locale === "zh" ? (
                  <>
                    {t.execution.titleTop}
                    <br />
                    {t.execution.titleBottom}
                  </>
                ) : (
                  `${t.execution.titleTop} ${t.execution.titleBottom}`
                )}
              </h2>
              <p className="ms-feature-split__lead">{t.execution.lead}</p>

              <ul className="ms-compact-list">
                {t.execution.guards.map(([term, detail]) => (
                  <li key={term}>
                    <strong>{term}</strong>
                    <span>{detail}</span>
                  </li>
                ))}
              </ul>

              <div className="ms-feature-links">
                <Link className="os-inline-link" href={sitePath(locale, t.execution.docHref)}>
                  {t.execution.docLabel} <LinkArrow />
                </Link>
                <Link className="ms-sub-link" href={sitePath(locale, t.execution.blogHref)}>
                  {t.execution.blogLabel} <LinkArrow />
                </Link>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Screen 04: Cognitive Applications & Yao (matches cognitive-applications-mechanism-zh-v3.png) */}
      <section className="ms-band ms-band--mist" id="applications" aria-labelledby="ms-apps-title">
        <div className="ms-band__inner">
          <div className="ms-feature-split ms-feature-split--visual">
            <div className="ms-feature-split__copy">
              <h2 id="ms-apps-title">
                {locale === "zh" ? (
                  <>
                    {t.apps.titleTop}
                    <br />
                    {t.apps.titleBottom}
                  </>
                ) : (
                  `${t.apps.titleTop} ${t.apps.titleBottom}`
                )}
              </h2>
              <p className="ms-feature-split__lead">{t.apps.lead}</p>

              <ul className="ms-compact-list">
                {t.apps.points.map(([head, body]) => (
                  <li key={head}>
                    <strong>{head}</strong>
                    <span>{body}</span>
                  </li>
                ))}
              </ul>

              <div className="ms-feature-links">
                <Link className="os-inline-link" href={sitePath(locale, t.apps.docHref)}>
                  {t.apps.docLabel} <LinkArrow />
                </Link>
                <Link className="ms-sub-link" href={sitePath(locale, t.apps.blogHref)}>
                  {t.apps.blogLabel} <LinkArrow />
                </Link>
              </div>
            </div>

            <div className="ms-stage-canvas ms-apps-stage">
              <div className="ms-stage-canvas__bar">
                <span>{t.apps.stageHead}</span>
                <code>{t.apps.codeLabel}</code>
              </div>

              <div className="ms-apps-diagram">
                <div className="ms-apps-flow">
                  {t.apps.appFlow.map(([title, desc, active], idx) => (
                    <div className={`ms-app-step${active ? " is-active" : ""}`} key={title}>
                      <code>{title}</code>
                      <span>{desc}</span>
                      {idx === 0 && <b className="ms-app-next" aria-hidden="true">→</b>}
                    </div>
                  ))}
                </div>

                <div className="ms-shared-mind-bar">
                  <strong>{t.apps.sharedMindLabel}</strong>
                  <div className="ms-shared-mind-chips">
                    {t.apps.sharedMindChips.map((chip) => (
                      <span key={chip}>{chip}</span>
                    ))}
                  </div>
                </div>
              </div>

              <div className="ms-apps-code">
                <pre>
                  <CodeHighlight code={t.apps.code} lang="yao" />
                </pre>
              </div>

              <div className="ms-arch-code__foot">
                <code>{t.apps.cliFoot}</code>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
