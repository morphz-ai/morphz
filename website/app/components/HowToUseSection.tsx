"use client";

import { useRef, useState, type KeyboardEvent } from "react";
import Link from "next/link";
import type { Locale } from "@/lib/docs";
import { sitePath } from "@/lib/site";
import { CodeHighlight } from "./CodeHighlight";
import { CopyCommand } from "./CopyCommand";

export type QuickstartTabId = "cli" | "http" | "ts" | "rust";

const copy = {
  zh: {
    kicker: "开发者接入工作台",
    titleTop: "本地直接运行，",
    titleBottom: "或用 HTTP / WS 接入任意业务栈",
    lead: "本地命令行直接上手，或嵌入既有业务栈，按需选择接入方式。",
    modes: [
      {
        num: "CLI",
        tab: "cli" as QuickstartTabId,
        title: "直接运行（CLI + 内置控制台）",
        desc: "单原生二进制，运行 setup 自动打开 Web 控制台（SSH 下进 TUI），配置完即可直接使用。",
      },
      {
        num: "HTTP",
        tab: "http" as QuickstartTabId,
        title: "最小 HTTP / WS 契约（接入任意语言）",
        desc: "建会话、换票据连 /ws、202 发消息、按游标补齐事件。",
      },
      {
        num: "TS",
        tab: "ts" as QuickstartTabId,
        title: "TypeScript SDK（MorphzClient）",
        desc: "封装主体头、共享 Context 挂载、并发派发与 WS 票据。",
      },
      {
        num: "RUST",
        tab: "rust" as QuickstartTabId,
        title: "Rust 进程内嵌入 & Host Tool",
        desc: "零网络开销调用 MorphzSdk，或通过本机 HTTP / IPC 清单接入内部 API。",
      },
    ],
    group: "选择接入示例",
    tabs: [
      {
        id: "cli" as const,
        lang: "sh" as const,
        label: "CLI",
        contextTag: "命令行参考",
        note: "安装并完成 setup 后会自动打开内置 Web 控制台即可直接使用；下方其余命令按需调用，不必依次执行",
        code: `# 安装预编译二进制并进入配置向导
# 默认自动打开内置 Web 控制台，配置完成即可直接使用（SSH 环境自动切换 --tui）
curl -fsSL https://morphz.ai/install.sh | sh -s -- setup
# Windows PowerShell: irm https://morphz.ai/install.ps1 | iex; morphz setup

# ── 以下常用命令按需使用（非必须依次执行） ──

# 直接在终端界面（TUI）对话，或附带首条任务
morphz
morphz "请检查当前项目并说明你能访问哪些内容"

# 启动常驻 HTTP / WebSocket 服务与内置控制台（默认 http://127.0.0.1:18804）
morphz serve

# 需要排查模型链路、凭证库或原生系统沙箱状态时运行
morphz doctor`,
      },
      {
        id: "http" as const,
        lang: "sh" as const,
        label: "HTTP / WS 契约",
        contextTag: "HTTP / WS 示例",
        note: "POST /api/contexts & /sessions · /api/auth/ticket + /ws · /messages (202) · /events",
        code: `BASE="http://127.0.0.1:18804"
AUTH="Authorization: Bearer \${MORPHZ_API_TOKEN:-}"
JSON="Content-Type: application/json"
WHO="X-Morphz-Principal: user_42"

# 1. 创建持久 Context，并挂载共享会话（接住服务端真实 ID）
CTX_ID=$(curl -fsS "$BASE/api/contexts" -H "$AUTH" -H "$JSON" \\
  -d '{"title": "跨端共享工作区"}' | jq -r .id)
SESSION_ID=$(curl -fsS "$BASE/api/sessions" \\
  -H "$AUTH" -H "$JSON" -H "$WHO" \\
  -d '{"mount":{"type":"existing_context",
       "context_id":"'"$CTX_ID"'"}}' | jq -r .id)

# 2. 换取一次性 WS 票据，订阅单会话实时事件流（chat/reply）
TICKET=$(curl -fsS -X POST "$BASE/api/auth/ticket" \\
  -H "$AUTH" -H "$JSON" -H "$WHO" \\
  -d '{"purpose":"ws"}' | jq -r .ticket)
WS_URL="ws://127.0.0.1:18804/ws?session_id=$SESSION_ID"
WS_URL+="&principal_id=user_42&ticket=$TICKET"
# 使用任意 WebSocket 客户端连接 "$WS_URL"

# 3. 异步幂等发送消息（202 Accepted；超时复用原 ID 重试）
curl -fsS "$BASE/api/sessions/$SESSION_ID/messages" \\
  -H "$AUTH" -H "$JSON" -H "$WHO" \\
  -d '{"text": "检查异常工单",
       "client_message_id": "m-1",
       "dispatch_mode": "parallel"}'

# 4. 初始同步或断线重连后，按 sequence 游标权威补齐事件
curl -fsS "$BASE/api/sessions/$SESSION_ID/events?after_sequence=0" \\
  -H "$AUTH" -H "$WHO"`,
      },
      {
        id: "ts" as const,
        lang: "ts" as const,
        label: "TypeScript SDK",
        contextTag: "sdk/typescript",
        note: "仓库内置工作区包（@morphz/sdk，尚未发布 npm）：一次性 WS 票据、有界游标分页与会话审批",
        code: `import { MorphzClient } from "@morphz/sdk";

const client = new MorphzClient({
  baseUrl: "http://127.0.0.1:18804",
  serviceToken: process.env.MORPHZ_API_TOKEN,
});
const principal = { id: "user_42", displayName: "Alice" };

// 1. 创建持久 Context，并挂载共享该认知的会话（跨设备共享状态）
const context = await client.createContext({ title: "跨端共享工作区" });
const session = await client.createSession(principal, {
  title: "Device A Session",
  mount: { type: "existing_context", context_id: context.id },
});

// 2. 先建立单会话 WebSocket（自动换取一次性短期 ticket，不暴露服务令牌）
const wsUrl = await client.sessionWebSocketUrl(principal, session.id);
const ws = new WebSocket(wsUrl);

// 3. 幂等提交并发回合，断线重连后按 afterSequence 闭合事件缺口
await client.sendMessage(principal, session.id, "跟进延误订单", "req-001", {
  dispatch_mode: "parallel",
});
const page = await client.sessionEvents(principal, session.id, {
  afterSequence: 0,
});`,
      },
      {
        id: "rust" as const,
        lang: "rust" as const,
        label: "Rust SDK",
        contextTag: "morphz/src/sdk.rs",
        note: "进程内共享 Principal 权限边界、持久 Context 与事件流；外部 API 可经 MORPHZ_HOST_TOOLS_FILE 本机 HTTP / IPC 清单接入",
        code: `use morphz::memory::{
    NewCognitiveContext, NewSession, SessionMountKind,
};
use morphz::sdk::MorphzSdk;

let agent_id = runtime.identity().agent_id.clone();
let sdk = MorphzSdk::new(runtime);
let principal = sdk.default_principal();

// 创建持久 Context，并挂载共享该认知的 Session
let ctx = sdk.create_context(NewCognitiveContext {
    id: "ctx-ops".into(),
    agent_id,
    title: "Shared Ops Context".into(),
}).await?;

let session = sdk.create_session(principal.clone(), NewSession {
    id: "sess-device-a".into(),
    agent_id: ctx.agent_id.clone(),
    context_id: ctx.id.clone(),
    parent_session_id: None,
    title: "Device A".into(),
    mount_kind: SessionMountKind::ExistingContext,
}).await?;

let mut stream = sdk
    .subscribe_session(&principal.principal_id, &session.id, 64)
    .await?;
while let Some(event) = stream.recv().await {
    println!("seq={:?} topic={}", event.sequence, event.topic);
}`,
      },
    ],
    runtimeNoteTitle: "运行时接入契约",
    runtimeNotes: [
      ["默认地址", "http://127.0.0.1:18804"],
      ["鉴权模式", "环回免令牌；trusted-gateway 模式校验 MORPHZ_API_TOKEN"],
      ["实时事件流", "先连 /ws 订阅，202 发消息，断线按 /events 补齐"],
    ],
    downloadAll: "全部平台与源码构建",
    apiDocLabel: "HTTP / WS 与 SDK 集成",
    docsLinks: [
      ["并发与目标", "execution-lifecycle"],
      ["执行与安全", "execution-targets"],
    ],
  },
  en: {
    kicker: "INTEGRATION WORKBENCH",
    titleTop: "Run locally in minutes,",
    titleBottom: "or wire any stack over HTTP & WebSocket",
    lead: "Start directly from the CLI, or embed into your stack — choose the integration path that fits your workflow.",
    modes: [
      {
        num: "CLI",
        tab: "cli" as QuickstartTabId,
        title: "Standalone Runtime (CLI + Embedded Dashboard)",
        desc: "Single native binary — running setup opens the embedded Web Dashboard (or TUI over SSH) so you can start right away.",
      },
      {
        num: "HTTP",
        tab: "http" as QuickstartTabId,
        title: "Minimal HTTP / WS Contract (Any Language)",
        desc: "Create Session, mint /ws ticket, send async turns (202), and catch up via /events.",
      },
      {
        num: "TS",
        tab: "ts" as QuickstartTabId,
        title: "TypeScript SDK (MorphzClient)",
        desc: "Typed Principal headers, shared Contexts, parallel dispatch, and single-use tickets.",
      },
      {
        num: "RUST",
        tab: "rust" as QuickstartTabId,
        title: "Embedded Rust SDK & Host Tool",
        desc: "In-process MorphzSdk with zero network hop, or loopback HTTP / IPC Host Tool manifests.",
      },
    ],
    group: "Choose an integration example",
    tabs: [
      {
        id: "cli" as const,
        lang: "sh" as const,
        label: "CLI",
        contextTag: "CLI reference",
        note: "Setup opens the embedded Web Dashboard automatically so you can work immediately; use the other commands on demand",
        code: `# Install the verified binary and run Setup
# Opens the embedded Web Dashboard automatically (--tui over SSH)
curl -fsSL https://morphz.ai/install.sh | sh -s -- setup
# Windows PowerShell: irm https://morphz.ai/install.ps1 | iex; morphz setup

# ── Common commands on demand (no need to run sequentially) ──

# Interactive terminal session (TUI), or pass an initial prompt
morphz
morphz "Inspect this project and summarize your capabilities"

# HTTP / WebSocket server & Dashboard (http://127.0.0.1:18804)
morphz serve

# Optional check for model routes, Secret Store, and OS sandbox
morphz doctor`,
      },
      {
        id: "http" as const,
        lang: "sh" as const,
        label: "HTTP / WS Contract",
        contextTag: "HTTP / WS example",
        note: "POST /api/contexts & /sessions · /api/auth/ticket + /ws · POST /messages (202) · GET /events cursor catch-up",
        code: `BASE="http://127.0.0.1:18804"
AUTH="Authorization: Bearer \${MORPHZ_API_TOKEN:-}"
JSON="Content-Type: application/json"
WHO="X-Morphz-Principal: user_42"

# 1. Create a durable Context and mount a shared Session
CTX_ID=$(curl -fsS "$BASE/api/contexts" -H "$AUTH" -H "$JSON" \\
  -d '{"title": "Shared Ops Workspace"}' | jq -r .id)
SESSION_ID=$(curl -fsS "$BASE/api/sessions" \\
  -H "$AUTH" -H "$JSON" -H "$WHO" \\
  -d '{"mount":{"type":"existing_context",
       "context_id":"'"$CTX_ID"'"}}' | jq -r .id)

# 2. Mint a single-use WS ticket for the Session stream
TICKET=$(curl -fsS -X POST "$BASE/api/auth/ticket" \\
  -H "$AUTH" -H "$JSON" -H "$WHO" \\
  -d '{"purpose":"ws"}' | jq -r .ticket)
WS_URL="ws://127.0.0.1:18804/ws?session_id=$SESSION_ID"
WS_URL+="&principal_id=user_42&ticket=$TICKET"
# Connect any WebSocket client to "$WS_URL" for chat/reply

# 3. Submit an async idempotent turn (202 Accepted; safe retry)
curl -fsS "$BASE/api/sessions/$SESSION_ID/messages" \\
  -H "$AUTH" -H "$JSON" -H "$WHO" \\
  -d '{"text": "Audit stalled shipments",
       "client_message_id": "m-1",
       "dispatch_mode": "parallel"}'

# 4. Close initial or reconnect gaps via the /events cursor
curl -fsS "$BASE/api/sessions/$SESSION_ID/events?after_sequence=0" \\
  -H "$AUTH" -H "$WHO"`,
      },
      {
        id: "ts" as const,
        lang: "ts" as const,
        label: "TypeScript SDK",
        contextTag: "sdk/typescript",
        note: "In-repo workspace package (@morphz/sdk, not yet on npm): single-use WS tickets, cursor paging & approvals",
        code: `import { MorphzClient } from "@morphz/sdk";

const client = new MorphzClient({
  baseUrl: "http://127.0.0.1:18804",
  serviceToken: process.env.MORPHZ_API_TOKEN,
});
const principal = { id: "user_42", displayName: "Alice" };

// 1. Create a durable Context and mount a shared Session across devices
const context = await client.createContext({ title: "Shared Ops Workspace" });
const session = await client.createSession(principal, {
  title: "Device A Session",
  mount: { type: "existing_context", context_id: context.id },
});

// 2. Exchange a single-use WS ticket without exposing the service token
const wsUrl = await client.sessionWebSocketUrl(principal, session.id);
const ws = new WebSocket(wsUrl);

// 3. Dispatch a parallel turn and reconcile reconnect gaps via afterSequence
await client.sendMessage(principal, session.id, "Track delayed orders", "req-001", {
  dispatch_mode: "parallel",
});
const page = await client.sessionEvents(principal, session.id, {
  afterSequence: 0,
});`,
      },
      {
        id: "rust" as const,
        lang: "rust" as const,
        label: "Rust SDK",
        contextTag: "morphz/src/sdk.rs",
        note: "In-process Principal authority, shared Contexts & event streams; bridge internal APIs via MORPHZ_HOST_TOOLS_FILE (loopback HTTP or IPC)",
        code: `use morphz::memory::{
    NewCognitiveContext, NewSession, SessionMountKind,
};
use morphz::sdk::MorphzSdk;

let agent_id = runtime.identity().agent_id.clone();
let sdk = MorphzSdk::new(runtime);
let principal = sdk.default_principal();

let ctx = sdk.create_context(NewCognitiveContext {
    id: "ctx-ops".into(),
    agent_id,
    title: "Shared Ops Context".into(),
}).await?;

let session = sdk.create_session(principal.clone(), NewSession {
    id: "sess-device-a".into(),
    agent_id: ctx.agent_id.clone(),
    context_id: ctx.id.clone(),
    parent_session_id: None,
    title: "Device A".into(),
    mount_kind: SessionMountKind::ExistingContext,
}).await?;

let mut stream = sdk
    .subscribe_session(&principal.principal_id, &session.id, 64)
    .await?;
while let Some(event) = stream.recv().await {
    println!("seq={:?} topic={}", event.sequence, event.topic);
}`,
      },
    ],
    runtimeNoteTitle: "Runtime contract defaults",
    runtimeNotes: [
      ["Bind", "http://127.0.0.1:18804"],
      ["Auth", "Loopback works token-free; trusted-gateway enforces MORPHZ_API_TOKEN"],
      ["Events", "Open /ws first, post async turns (202), and catch up via /events"],
    ],
    downloadAll: "All platforms & source build",
    apiDocLabel: "HTTP / WS & SDK guide",
    docsLinks: [
      ["Concurrency and goals", "execution-lifecycle"],
      ["Execution and safety", "execution-targets"],
    ],
  },
} as const;

export function HowToUseSection({ locale }: { locale: Locale }) {
  const t = copy[locale];
  const [activeTab, setActiveTab] = useState<QuickstartTabId>("cli");
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const current = t.tabs.find((tab) => tab.id === activeTab) ?? t.tabs[0];
  const docs = sitePath(locale, "/docs");
  const download = sitePath(locale, "/download");

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % t.tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + t.tabs.length) % t.tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = t.tabs.length - 1;
    if (nextIndex < 0) return;

    event.preventDefault();
    setActiveTab(t.tabs[nextIndex].id);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <section className="ms-band ms-band--workbench" id="quickstart" aria-labelledby="ms-quickstart-title">
      <div className="ms-band__inner">
        <header className="ms-workbench-head">
          <div>
            <span className="ms-kicker ms-kicker--badge">{t.kicker}</span>
            <h2 id="ms-quickstart-title">
              {locale === "zh" ? (
                <>
                  {t.titleTop}
                  <br />
                  {t.titleBottom}
                </>
              ) : (
                `${t.titleTop} ${t.titleBottom}`
              )}
            </h2>
          </div>
          <p>{t.lead}</p>
        </header>

        <div className="ms-workbench-frame">
          <div className="ms-integrate-grid">
            <div className="ms-integrate__left">
              <div className="ms-mode-list">
                {t.modes.map((mode) => {
                  const isSelected = activeTab === mode.tab;
                  return (
                    <button
                      key={mode.num}
                      type="button"
                      className="ms-mode-row"
                      aria-pressed={isSelected}
                      aria-controls={`quickstart-tabpanel-${mode.tab}`}
                      data-active={isSelected ? "true" : "false"}
                      onClick={() => setActiveTab(mode.tab)}
                    >
                      <code>{mode.num}</code>
                      <span className="ms-mode-row__body">
                        <span className="ms-mode-row__title">{mode.title}</span>
                        <span className="ms-mode-row__desc">{mode.desc}</span>
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="ms-workbench-meta">
                <div className="ms-workbench-note">
                  <strong>{t.runtimeNoteTitle}</strong>
                  <dl>
                    {t.runtimeNotes.map(([k, v]) => (
                      <div key={k}>
                        <dt>{k}</dt>
                        <dd>{v}</dd>
                      </div>
                    ))}
                  </dl>
                </div>

                <div className="ms-inline-links">
                  <Link className="os-inline-link" href={`${docs}/api-and-sdk`}>{t.apiDocLabel} <span aria-hidden="true">→</span></Link>
                  <Link className="os-inline-link" href={download}>{t.downloadAll} <span aria-hidden="true">→</span></Link>
                  {t.docsLinks.map(([label, slug]) => (
                    <Link className="os-inline-link" href={`${docs}/${slug}`} key={slug}>
                      <h3>{label}</h3>
                      <span aria-hidden="true">→</span>
                    </Link>
                  ))}
                </div>
              </div>
            </div>

            <div className="os-code-card">
              <div className="os-code-card__bar">
                <div className="os-code-card__tabs" role="tablist" aria-label={t.group}>
                  {t.tabs.map((tab, index) => {
                    const isSelected = activeTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        ref={(el) => { tabRefs.current[index] = el; }}
                        id={`quickstart-tab-${tab.id}`}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        aria-controls={`quickstart-tabpanel-${tab.id}`}
                        tabIndex={isSelected ? 0 : -1}
                        data-active={isSelected ? "true" : "false"}
                        onClick={() => setActiveTab(tab.id)}
                        onKeyDown={(event) => handleTabKeyDown(event, index)}
                      >
                        {tab.label}
                      </button>
                    );
                  })}
                </div>
                <div className="os-code-card__meta">
                  <CopyCommand command={current.code} locale={locale} platform={current.label} />
                </div>
              </div>
              {t.tabs.map((tab) => {
                const isSelected = activeTab === tab.id;
                return (
                  <div
                    key={tab.id}
                    id={`quickstart-tabpanel-${tab.id}`}
                    className="os-code-card__body"
                    role="tabpanel"
                    aria-labelledby={`quickstart-tab-${tab.id}`}
                    tabIndex={isSelected ? 0 : -1}
                    hidden={!isSelected}
                  >
                    <pre>
                      <CodeHighlight code={tab.code} lang={tab.lang} />
                    </pre>
                  </div>
                );
              })}
              <div className="os-code-card__foot">
                <code>{current.contextTag}</code>
                <span>{current.note}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
