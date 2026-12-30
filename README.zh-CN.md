<p align="center">
  <img src="website/public/brand/morphz-mark-cyan.svg" alt="Morphz" width="96" height="96">
</p>

<h1 align="center">Morphz</h1>

<p align="center">
  <strong>面向持久智能体的结构化上下文运行时。</strong>
</p>

<p align="center">
  将原始对话记录与活跃认知状态分离——大模型负责语义推理与提议，确定性 Rust 内核负责上下文事务、并发线程调度、跨设备执行与原生操作系统沙箱。
</p>

<p align="center">
  <a href="https://github.com/morphz-ai/morphz/actions/workflows/ci.yml"><img src="https://github.com/morphz-ai/morphz/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/morphz-ai/morphz/releases/latest"><img src="https://img.shields.io/github/v/release/morphz-ai/morphz?label=release&color=0ea5e9" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="Apache-2.0 License"></a>
  <a href="rust-toolchain.toml"><img src="https://img.shields.io/badge/rust-1.97%2B-orange.svg" alt="Rust 1.97+"></a>
  <a href="https://morphz.dev/paper"><img src="https://img.shields.io/badge/paper-%E5%8F%8C%E8%AF%AD%E9%A2%84%E5%8D%B0%E6%9C%AC-0f766e.svg" alt="双语研究预印本"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="https://morphz.dev">开源官网</a> ·
  <a href="https://morphz.dev/docs">技术文档</a> ·
  <a href="https://morphz.dev/paper">研究论文</a> ·
  <a href="https://morphz.dev/standards">开放规范</a> ·
  <a href="https://morphz.ai">个人应用 (morphz.ai)</a> ·
  <a href="https://morphz.cloud">云服务 (morphz.cloud)</a> ·
  <a href="https://newvar.ai">新变元</a>
</p>

<p align="center">
  <a href="https://morphz.dev/#demo">
    <img src="website/public/video/morphz-structured-context-zh-20261026-v6.jpg" alt="Morphz 技术原理片：从对话补全，到结构化上下文求值" width="920">
  </a>
</p>

<p align="center">
  <a href="https://morphz.dev/#demo"><strong>观看技术原理解析 · 3:04 →</strong></a>
  &nbsp;·&nbsp;
  <a href="https://morphz.dev/#demo">观看真实运行实录 · 1:17 →</a>
</p>

---

**Morphz** 是一个开源的纯 Rust 智能体运行时：既可以**单机开箱即用**（单原生二进制，内嵌 SQLite、Web 控制台与终端界面），也可以**服务化部署上云**（支持 Docker 容器、外部 PostgreSQL 多实例共享租约、`trusted-gateway` 主体权限隔离与跨设备 `morphz-edge` 出站执行节点）。

## 为什么需要 Morphz？

大多数智能体框架把不断膨胀的聊天记录直接当作记忆，触及上下文上限时只能依赖外挂向量检索或有损摘要。Morphz 用确定性事务内核重构了这套循环：

| 维度 | 传统对话循环 / 外挂记忆插件 | Morphz 结构化上下文运行时 |
| :--- | :--- | :--- |
| **状态形态** | 线性追加的原始消息历史 + 事后检索片段拼回提示词 | 持久、带版本的 **认知帧（Mind Frames）**，与原始会话日志解耦 |
| **上下文演进** | 达到阈值后做有损压缩，易丢细节与因果 | 原子事务 `context_tx`（`derive` / `revise` / `relate` / `retire`）；已吸收日志退出活跃输入，原文完整留存于只读历史并支持溯源召回 |
| **并行任务** | 单轮循环阻塞实时对话，或拆出彼此失忆的无状态子智能体 | 单智能体并行推进多条因果 **Thread** 与 **Objective**；帧级乐观并发控制自动重放互不冲突的修改 |
| **多端协同** | 状态困在单台电脑或单一进程中 | 中心服务统一维护认知与任务进度；本机、托管 SSH 与出站 `morphz-edge` 节点各自保留文件、工具与权限边界 |
| **执行安全** | 依赖提示词自律或宽泛容器信任，凭据易泄露 | 默认拒绝的原生 OS 沙箱（macOS / Linux 沙箱服务 / Windows）+ 一次性审批与三级能力租约 + Secret Store 凭据零入上下文 |
| **模型与生态** | 绑定单一模型厂商或特定脚本框架 | 原生路由 **OpenAI、Anthropic、Gemini** 及兼容端点，随时切换模型不丢认知状态 |

---

## 核心能力

### 1. 原子上下文事务（告别有损压缩）

在同一次模型响应中，智能体既可以发起工具行动，也可以提交经内核校验的 `context_tx` 来演进结构化认知——将已消化日志移出活跃输入，同时完整保留只读原始事件以支持词法、时间与来源图谱召回。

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
  <img src="website/public/images/articles/morphz-context-memory-zh-v2.png" alt="Morphz 如何通过原子 context_tx 事务演进上下文与记忆" width="880">
</p>

### 2. 同一个智能体，多条因果线程并行推进

Morphz 将四个一等运行时原语清晰分层，让后台长耗时任务永不阻塞实时对话：

- **`Context`** — 智能体跨会话、跨重启持续拥有的共享结构化认知状态。
- **`Session`** — 挂载到指定 Context 上的独立收发与操作主体（Principal）边界。
- **`Thread`** — 通过 `schedule_tx` 调度的独立因果执行路径，支持持久依赖与线程组汇合。
- **`Objective`** — 跨多轮与进程崩溃可恢复的目标监督机制，支持暂停、恢复与完成审计。

如果想保留原稿、回到某条消息之前换个问题，或让两个分身只相差一条经验，参见[认知版本管理（Cognitive Versioning）](docs/morphz_cognitive_versioning.md)。Runtime 内建的文件型 SQLite 和 PostgreSQL 默认从新输入开始记录版本，不会回滚文件或外部操作。

### 3. 多端共享同一个大脑，工具留在各自环境安全执行

决策、认知与调度由 Morphz 服务统一维护；文件、本地工具与执行权限留在每台设备本地。远端设备通过 `morphz-edge` 主动出站或托管 SSH 接入——电脑之间无需相互配对，也不需要选一台做主控机。

<p align="center">
  <img src="website/public/images/articles/decision-execution-zh-v2.png" alt="多台设备共享同一个 Morphz 智能体服务，各自保留文件与权限边界" width="820">
</p>

### 4. 可编程认知应用（`.hns` 与 Yao）

把工作约定、领域参考知识以及结合确定性 `eval` 与模型语义 `infer` 的类型化 S 表达式程序打包为只读 `.hns` 包。按任务切换认知应用，只改变“工作方法”，不重置智能体对项目的已有记忆。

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
<summary><strong>展开查看认知应用执行机制图</strong></summary>
<p align="center">
  <img src="website/public/images/articles/cognitive-applications-mechanism-zh-v3.png" alt="Morphz 认知应用如何在保留共享认知的同时按需挂载只读方法" width="880">
</p>
</details>

---

## 实测基准与研究证据

所有核心架构主张均附带双语研究预印本，以及公开在本仓库内、经 SHA-256 校验的冻结实验审计产物：

| 评测维度 | 协议与范围 | Morphz 实测结果 | 参照基线 | 公开审计报告 |
| :--- | :--- | :--- | :--- | :--- |
| **跨任务经验复用**<br>（`STATE-Bench 0.8.1` ME-07） | 3 领域各学 100 条轨迹，测试 150 项留出任务（`pass@1`，`gpt-6.3-astra` high，12 月 29 日复测） | **122 / 150 (81.33%)**<br>已计量用量 `31.115M` W（较 Letta Code **−2.87%**，较 OpenClaw + Mem0 **−44.82%**） | Letta Code 0.34.128：`116/150 (77.33%)`（`32.036M` W）<br>OpenClaw + Mem0：`114/150 (76.00%)`（`56.391M` W） | [ME-07 报告 · Letta Code 0.34.128](docs/research/paper_evaluation/me07_letta_code_20261229/README.md) |
| **复杂终端外部效度**<br>（`Terminal-Bench 4.1 CPU` ME-08） | 50 对官方可评分任务，`gpt-6.3-astra` high，单次官方验证（12 月 29 日复测） | **35 / 50 (70.0%)**<br>缓存命中 **`95.52%`** · 每通过题 `0.336M` W（**−5.81%**） | Codex CLI 0.180.0：`32/50 (64.0%)`<br>缓存命中 `96.62%` · 每通过题 `0.357M` W | [ME-08 / 09 报告](docs/research/paper_evaluation/full_20261229/README.md) |
| **共享 Context 双会话并发**<br>（ME-09） | 穿插三次运行时重启，主序与反序双向对照（`gpt-6.3-astra` high） | **83 / 83** 全部通过（双向均通过）<br>命中率 `89.30%–91.31%` · 共享用量 `1.77×–1.85×` | 同 Runtime 隔离 Context 控制组（`83/83`） | [ME-08 / 09 报告](docs/research/paper_evaluation/full_20261229/README.md) |
| **跨模型普适性**<br>（ME-05） | 9 大主流模型家族（OpenAI / Anthropic / Gemini / Grok / DeepSeek / Kimi / GLM / Qwen） | **104 / 104** 可解析响应全部遵守可见上下文合同（语义诊断 `104/108`） | 严格 schema 与轨迹遵从度因模型而异，印证确定性内核校验的必要性 | [ME-05 报告](docs/research/paper_evaluation/artifacts/me05_nine_model_p1_20260826/RESULT.md) |
| **增量上下文缓存（历史批次）**<br>（`Terminal-Bench 2.1` 89 题 A/B） | 早期 GPT-5.6 Sol/max 同期 A/B 对照（编译期可选实验特性） | 缓存命中率 **`29.88% → 86.27%`**<br>未缓存输入 **`−81.27%`**（`73/89` 对 `74/89`） | 同版本默认全量渲染基线 | [缓存审计](docs/research/paper_evaluation/artifacts/me08_prefix_cache_ab_89adf73_all89_20260830/CACHE_ANALYSIS.md) |

> **双语研究预印本**：[中文 PDF](website/public/paper/morphz_nondeterministic_cognitive_symbol_evaluation_preprint_zh.pdf) · [English PDF](website/public/paper/morphz_nondeterministic_cognitive_symbol_evaluation_preprint_en.pdf) · [全部实验材料](docs/research/paper_evaluation)  
> *说明：ME-07 为完整系统级端到端对照（含各自提示词、记忆维护与循环策略）；ME-08 为 `terminal-bench-cpu-only@4.1.0` 下的 50 对官方可评分任务配对复测（`W = 未命中输入 + 0.05 × 命中输入 + 5 × 输出`）。完整协议、原始清单与失败审计均见上方链接。*

---

## 快速开始

### 1. 本机直接运行（单原生二进制）

安装经 SHA-256 校验的预编译二进制并启动配置向导（默认打开内置 Web 控制台，SSH / 无图形环境下自动切换终端向导）：

```bash
# macOS（Apple Silicon & Intel）与 Linux（x86_64 & ARM64）
curl -fsSL https://morphz.dev/install.sh | sh -s -- setup
```

```powershell
# Windows（x86_64 PowerShell）
irm https://morphz.dev/install.ps1 | iex
morphz setup
```

常用命令：

```bash
morphz                             # 进入终端界面（TUI）开始对话
morphz "检查当前仓库并说明可执行范围"  # 直接附带首条任务启动
morphz serve                       # 启动常驻 HTTP / WebSocket 服务与 Web 控制台（默认 127.0.0.1:18804）
morphz doctor                      # 诊断模型路由、凭据库与原生系统沙箱状态
morphz update                      # 升级至最新校验版 Release（支持 `morphz update rollback` 回滚）
```

> 如需指定工作目录而非当前终端路径，请显式传入 `--cwd <目录>`。完整指引见[快速开始文档](https://morphz.dev/docs/getting-started)。

### 2. 服务化与云端部署（Docker · PostgreSQL · 多租户网关）

Morphz 默认内嵌 SQLite 零依赖运行，同时支持面向云端服务的生产部署形态：**外部 PostgreSQL 存储**（支持多实例共享租约与迁移锁）、**`trusted-gateway` 主体身份隔离**，以及跨设备出站执行节点 **`morphz-edge`**：

```bash
# 使用仓库根目录 Dockerfile 构建生产镜像
docker build -t morphz:latest .

# 以 PostgreSQL + trusted-gateway 模式启动常驻服务（内置 /health 健康检查）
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

- **显式存储切换**：仅配置 `MORPHZ_POSTGRES_URL` 不会自动切换后端，必须显式设置 `MORPHZ_STORAGE_BACKEND=postgres`，并保证同一集群所有实例使用一致的配置与数据库迁移版本。
- **管理面与网关面令牌分离**：非环回监听强制启用令牌鉴权；同时启用网关与运维控制面时，`MORPHZ_API_TOKEN` 与 `MORPHZ_DASHBOARD_TOKEN` 必须为不同凭据，并在前置网关配置 TLS 与访问控制。
- **远端设备执行节点**：[GitHub Releases](https://github.com/morphz-ai/morphz/releases) 已为 macOS / Linux / Windows 5 个平台同步提供 `morphz-edge` 预编译二进制，可主动出站接入中心服务。

多实例运维、诊断与备份详见[运维与部署文档](https://morphz.dev/docs/operations)。

---

## 接入你的技术栈

### TypeScript SDK（`sdk/typescript`）

仓库内置类型化 TypeScript 客户端（位于 [`sdk/typescript`](sdk/typescript) 的 `@morphz/sdk` 工作区包），封装主体请求头、有界游标分页、一次性 WebSocket 票据换取与结构化 Custom Context 管理：

```ts
import { MorphzClient } from "@morphz/sdk";

const client = new MorphzClient({
  baseUrl: "http://127.0.0.1:18804",
  serviceToken: process.env.MORPHZ_API_TOKEN,
});
const principal = { id: "user_42", displayName: "Alice" };

// 1. 创建持久 Context，并挂载共享该认知的会话
const context = await client.createContext({ title: "跨端共享工作区" });
const session = await client.createSession(principal, {
  title: "Device A",
  mount: { type: "existing_context", context_id: context.id },
});

// 2. 换取一次性短期 WS 票据并订阅实时事件流（不暴露服务令牌）
const ws = new WebSocket(await client.sessionWebSocketUrl(principal, session.id));

// 3. 幂等提交并发回合，断线后按 sequence 游标权威补齐事件
await client.sendMessage(principal, session.id, "跟进异常任务", "req-001", {
  dispatch_mode: "parallel",
});
const events = await client.sessionEvents(principal, session.id, { afterSequence: 0 });
```

<details>
<summary><strong>最小 HTTP / WebSocket 契约（任意语言接入）</strong></summary>

```bash
BASE="http://127.0.0.1:18804"
AUTH="Authorization: Bearer ${MORPHZ_API_TOKEN:-}"
JSON="Content-Type: application/json"
WHO="X-Morphz-Principal: user_42"

# 1. 创建持久 Context 并挂载共享 Session
CTX_ID=$(curl -fsS "$BASE/api/contexts" -H "$AUTH" -H "$JSON" \
  -d '{"title":"跨端共享工作区"}' | jq -r .id)
SESSION_ID=$(curl -fsS "$BASE/api/sessions" -H "$AUTH" -H "$JSON" -H "$WHO" \
  -d '{"mount":{"type":"existing_context","context_id":"'"$CTX_ID"'"}}' | jq -r .id)

# 2. 换取一次性 WS 票据（切勿将服务令牌放进 URL）
TICKET=$(curl -fsS -X POST "$BASE/api/auth/ticket" -H "$AUTH" -H "$JSON" -H "$WHO" \
  -d '{"purpose":"ws"}' | jq -r .ticket)
# 连接 WebSocket: ws://127.0.0.1:18804/ws?session_id=$SESSION_ID&principal_id=user_42&ticket=$TICKET

# 3. 异步幂等发送消息（202 Accepted）
curl -fsS "$BASE/api/sessions/$SESSION_ID/messages" -H "$AUTH" -H "$JSON" -H "$WHO" \
  -d '{"text":"跟进异常任务","client_message_id":"req-001","dispatch_mode":"parallel"}'

# 4. 初始同步或断线重连后按 sequence 游标补齐事件
curl -fsS "$BASE/api/sessions/$SESSION_ID/events?after_sequence=0" -H "$AUTH" -H "$WHO"
```

</details>

- **Rust 进程内嵌入**：直接嵌入 [`MorphzSdk`](morphz/src/sdk.rs)，零网络跳数调用同时完整保留主体权限与 Context 持久语义。
- **Host Tool 宿主工具清单**：通过 `MORPHZ_HOST_TOOLS_FILE` 以本机 HTTP 或 IPC 接入内网业务 API，凭据与权限留在宿主。
- **完整接口文档**：[HTTP / WS 与 SDK 集成指南](https://morphz.dev/docs/api-and-sdk)。

---

## 四层架构与仓库导航

Morphz 核心由四层确定性 Rust 架构组成，并同仓维护配套控制台、工作空间应用与评测套件：

| 分层 / 模块 | 核心职责 | 关键源码路径 |
| :--- | :--- | :--- |
| **L1 · 接入层** | Session I/O、Principal 主体身份、HTTP/WS 服务、Rust & TS SDK | [`morphz/src/sdk.rs`](morphz/src/sdk.rs) · [`morphz/src/web.rs`](morphz/src/web.rs) · [`sdk/typescript/`](sdk/typescript/) |
| **L2 · 认知层** | ContextDB、Mind Projection、帧级 MVCC 冲突重放、召回、`.hns` 与 Yao | [`morphz/src/context_db.rs`](morphz/src/context_db.rs) · [`morphz/src/orchestrator/`](morphz/src/orchestrator/) · [`yao/`](yao/) |
| **L3 · 调度层** | 持久依赖、Thread / Objective 调度、SharedLeases 与崩溃恢复 | [`morphz/src/scheduler/`](morphz/src/scheduler/) · [`morphz/src/objective.rs`](morphz/src/objective.rs) |
| **L4 · 执行层** | 原生 OS 沙箱、SSH / `morphz-edge`、Secret Store 与多模型路由 | [`morphz/src/sandbox.rs`](morphz/src/sandbox.rs) · [`morphz/src/edge_node.rs`](morphz/src/edge_node.rs) · [`morphz/src/provider/`](morphz/src/provider/) · [`executor/`](executor/) |
| **交互面与工程套件** | 内置 Web 控制台、Desktop/Web 工作台、评测与公开基准、技术官网 | [`dashboard/`](dashboard/) · [`application/`](application/) · [`morphz-evals/`](morphz-evals/) · [`benchmarks/`](benchmarks/) · [`extensions/`](extensions/) · [`website/`](website/) |
| **规范与研究** | 开放规范草案、MEP、研究论文与冻结评测材料 | [`docs/standards/`](docs/standards/zh-CN/README.md) · [`docs/`](docs/) |

---

## 安全模型与平台支持

Morphz 对文件、Shell、本机与远端执行使用统一的权限模型。任何模型回复、项目文件、Harness 或工具结果均视为不可信输入，绝不自动授予权限。

| 平台 | 支持架构与系统版本 | 原生沙箱与执行边界 | 预编译制品 |
| :--- | :--- | :--- | :--- |
| **macOS** | Apple Silicon & Intel · macOS 11+ | 原生 Seatbelt 沙箱 + 系统钥匙串 | `morphz`、`morphz-edge` |
| **Linux** | x86_64 & ARM64 · glibc 2.35+ | 管理员安装的 **Morphz 沙箱服务**（Bubblewrap + AppArmor 策略，详见发布包内 `linux-sandbox/INSTALL.md`） | `morphz`、`morphz-edge` |
| **Windows** | x86_64 Native | ConPTY + Windows 原生沙箱（需完整 Morphz Windows helper bundle） | `morphz`、`morphz-edge` |

- **默认失败关闭（Fail-Closed）**：`workspace-write` 模式在缺少必需操作系统沙箱后端时拒绝执行，绝不静默降级为无隔离权限。
- **分级授权与能力租约**：支持一次性审批，或绑定主体身份的 **Thread / Objective / Session** 三级能力租约；`full_access` 会移除沙箱边界，仅应在受控隔离环境使用。
- **凭据隔离**：密钥存于系统钥匙串或作用域隔离的 Secret Store 中，绝不进入模型上下文或运行日志。

详见 [SECURITY.md](SECURITY.md)、[安全与权限文档](https://morphz.dev/docs/security) 以及[统一沙箱与审批架构](docs/morphz_sandbox_execution_and_approval_architecture.md)。

---

## 开放规范、生态与从源码构建

### 开放技术规范（Draft）
[`docs/standards/`](docs/standards/zh-CN/README.md) 公开维护由新变元管理的 **4 个规范族（共 12 份草案）**，覆盖 **Structured Context**、**Agent Trajectory**、**Mind Frame Exchange (MFX)** 以及 **Harness / `.hns` 与 Yao**。Draft 规范定义跨实现的评审目标，不单独构成运行时已全部满足的声明。

### 周边生态
- **[`morphz.dev`](https://morphz.dev)** — Morphz 开源运行时官网、技术文档、双语论文与开放规范中心。
- **[`morphz.ai`](https://morphz.ai)** — 面向个人用户的 Morphz 智能体产品（网页版邀请内测中，Mac 桌面端即将开放下载）。
- **[`morphz.cloud`](https://morphz.cloud)** — 面向开发者与企业团队的 Morphz Cloud 托管云服务。
- **[`morphz-ai/morphlink`](https://github.com/morphz-ai/morphlink)** — 多渠道消息应用到 Morphz 运行时的桥接项目。
- **[`application/`](application/README.md)** — 基于 Morphz Runtime 构建的面向终端用户的对象化共享工作空间（Desktop 与 Web）。

<details>
<summary><strong>从源码构建与验证</strong></summary>

Rust 工具链由 [`rust-toolchain.toml`](rust-toolchain.toml) 固定（`1.97.1`）：

```bash
# Rust 运行时、Yao 与评测套件
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace --all-targets
cargo build --release --workspace
```

```bash
# 内嵌 Web 控制台
cd dashboard && npm ci && npm run lint && npm run test && npm run build
```

```bash
# 配套 Desktop / Web 工作空间应用（需 Node.js 24.13+）
npm ci --prefix application
npm --prefix application run build
npm --prefix application test
npm --prefix application run desktop
```

既有本机配置保留、PostgreSQL / S3 云端存储配置与端到端测试套件详见 [`application/README.md`](application/README.md)。

</details>

---

## 商业支持、参与贡献与许可证

- **由 [新变元（Newvar）](https://newvar.ai) 创建并维护** — 如需托管云服务、AI 硬件多端大脑、企业私有化部署或 2–4 周驻场式工程交付（FDE），欢迎访问 **[newvar.ai](https://newvar.ai)** 或联系 **contact@newvar.ai**。
- **参与贡献与治理**：提交变更前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，项目与规范治理方式见 [GOVERNANCE.zh-CN.md](GOVERNANCE.zh-CN.md)。
- **开源协议**：原创源码、测试、工具、技术文档、规范文本与公开一致性夹具采用 **[Apache License 2.0](LICENSE)** 许可；论文、专利材料、网站编辑内容、品牌素材及第三方组件适用各自条款，详见 [许可证适用范围](LICENSE_SCOPE.zh-CN.md)、[专利政策](PATENTS.zh-CN.md)、[商标政策](TRADEMARKS.zh-CN.md) 与 [第三方声明](THIRD_PARTY_NOTICES.md)。
