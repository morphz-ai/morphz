# 对话认知应用多通道接入架构设计（Morphz Host Platform × MorphLink）

## 1. 背景、核心定位与设计原则

在完成左侧栏认知应用化重构（见 [pinned-sidebar-cognitive-apps.md](file:///Users/shafreeck/Codes/Morphz/docs/architecture/pinned-sidebar-cognitive-apps.md)）后，下一步从 **对话应用（`morphz.dialogue@1.0.0`）** 开始逐个优化核心认知应用，正式接入来自 [morphlink](file:///Users/shafreeck/Codes/morphlink/README.md)（`morphz-ai/morphlink`，Apache-2.0）的多通道即时通讯能力（微信、飞书、企业微信、钉钉、Telegram、Discord）。

本文档确立的设计原则如下：

1. **Runtime 保持绝对纯净**：
   - Rust [morphz Runtime](file:///Users/shafreeck/Codes/Morphz/Cargo.toml) 不引入任何即时通讯协议栈、扫码逻辑或第三方 IM SDK 依赖。
   - 第一阶段 Runtime 侧 **0 行代码改动**，继续专注于认知、记忆、Session/Event 账本、调度与执行边界，全部外部消息均通过 Morphz 既有 Session / Event / Session IO API 进入 Runtime。
2. **Host Platform 成为多通道唯一权威**：
   - TypeScript Host Platform（[application/packages/platform](file:///Users/shafreeck/Codes/Morphz/application/packages/platform/src/store.ts)、[application/packages/application](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/runtime.ts)、[application/apps/service](file:///Users/shafreeck/Codes/Morphz/application/apps/service/src/http.ts)、[application/apps/desktop/application-host.ts](file:///Users/shafreeck/Codes/Morphz/application/apps/desktop/application-host.ts)）统一拥有通道账号注册目录、扫码凭据隔离目录、Peer↔Conversation 映射、入站/出站路由、人工接管状态、附件治理以及高危工具审批边界。
   - **不采用 `morphlink` 私自直接向 Runtime 建会话、把映射偷偷存在 `~/.morphlink/*.json` 的双账本模式**；`morphlink` 的独立 CLI 模式（`MorphzBridge` / `AcpBridge`）保持兼容不变，而宿主集成形态由 Host Platform 担任唯一路由器。
   - **每通道独立 Session，共享同一份认知**：
     - 遵循 Morphz「**通道不同，认知与记忆相通**」的核心设计：
       - **Morphz 主对话**：Morphz 端内的默认 IO 会话（`conversationId = dialogueId`）。
       - **微信 / 飞书 / 企微 / 钉钉 / Telegram / Discord**：每条接入通道在用户的个人空间 `projects(kind = 'dialogue')` 下对应一个独立命名会话（`conversations(kind = 'named')`）。
     - 在 [runtime.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/runtime.ts#L3514-L3522) 与 [runtime.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/runtime.ts#L11387-L11406) 中，同一 `dialogueId` 下不同 `conversationId` 会映射出**独立的 `runtimeSessionId`**（通过 `objectSessionId(dialogueId, channelConversationId, false)` 计算，时间线与对应 IM 聊天窗口 100% 真实一致），但**共用同一个认知上下文 `contextId(dialogueId)`**。你在微信里聊完的上下文，切回电脑端 Morphz 主对话或飞书继续聊时完全连续，只是 IO 通道不同。
4. **全形态统一启用 `trusted_gateway` 与规范 Principal 身份体系**：
   - 将 Runtime 协议层的认证模式（`trusted_gateway`）与前端登录模式（个人单人使用 `personal` vs 团队多人登录 `team`）彻底解耦：Desktop 本机版、Web 独立版、Standard Cloud Cell 与团队工作空间**从 Day 1 起统一以 `ServerIdentityMode::TrustedGateway` 启动 Runtime**（Runtime 侧依然 0 行代码改动）。
   - 由 Host Platform 作为唯一 `Identity Provider`（`provider_id = "morphz-host"`），维护内部主体与外部 IM 身份的映射账本（`principal_identities`）：本人已认领的 1v1 通道与 Morphz 主对话映射为**同一个 Owner Runtime Principal（`morphz:owner:<ns16>`）**；同时为未来独立的 **「家庭」** 应用（`morphz:family:`）和 **「会客厅」** 应用（`morphz:ext:` / `morphz:group:`，见 [salon-external-agent-channels.md](file:///Users/shafreeck/Codes/Morphz/docs/architecture/salon-external-agent-channels.md)）预留受 Runtime 硬隔离的命名空间，确保后续扩展不重改身份底座。
5. **V1 聚焦用户本人 1v1 私聊，群聊仅预留架构位**：
   - 把智能体拉进外部群聊涉及群内成员权限隔离、非本人触发（`@` 策略）以及是否挂载到「项目」而非个人「对话」等产品问题，且私人记忆绝不能在群聊中误泄露。
   - **V1 仅开启用户本人（Owner）的 1v1 私聊（`scope = 'owner_dm'`）**；非本人私聊与群聊（`chat_kind = 'group' | 'guild'`）在 Host Platform 入口层被明确拦截丢弃并记录结构化审计计数，不写入对话、不触发 Runtime。
   - 底层数据表与网关协议显式保留 `scope` / `chat_kind` / `peer_id` 字段，后续想清群聊产品归属（如绑定项目协作空间）后直接扩展新策略，无需推翻重构。
6. **严格遵守 [AGENTS.md](file:///Users/shafreeck/Codes/Morphz/AGENTS.md) 有界、索引与按需读规则**：
   - 所有通道列表、通道会话、消息历史与投递回执查询均使用索引化 Keyset Seek 分页（SQLite 与 PostgreSQL 一致），严禁全量拉取后内存过滤或滚动合并。
   - 左侧栏未展开「对话」时零隐藏读取；健康空闲零周期轮询；后台收发与出站投影由 Host Platform 与 `morphlink gateway` 常驻驱动，不依赖前端页面是否打开。

---

## 2. 总体架构与三形态部署拓扑

### 2.1 技术栈分工与集成桥接选型

- **Host Platform**：TypeScript / Node.js 24（桌面内嵌进程与 [http.ts](file:///Users/shafreeck/Codes/Morphz/application/apps/service/src/http.ts) 共用业务层）。
- **`morphz` Runtime**：Rust（[Cargo.toml](file:///Users/shafreeck/Codes/Morphz/Cargo.toml)）。
- **`morphlink` 多通道桥接引擎**：纯 Rust（[Cargo.toml](file:///Users/shafreeck/Codes/morphlink/Cargo.toml)，内嵌纯 Rust 微信适配器 `wechatbot-0.6.0` 与企微 SDK `wecom-aibot-rust-sdk`，零 Python / Node 原生插件依赖）。

为 100% 复用 `morphlink` 已验证的六大通道协议而不在 TypeScript 中重造六套车轮，对比两种桥接方式：

| 方案 | 实现方式 | 结论 |
| --- | --- | --- |
| **方案 A（采用）：Host Platform 按需托管 `morphlink gateway` 无头子进程** | 在 `morphlink` 中新增 `morphlink gateway` 子命令，仅监听本地 Unix Domain Socket / `127.0.0.1` 随机端口；Host Platform 复用 [managed-runtime.cjs](file:///Users/shafreeck/Codes/Morphz/application/apps/desktop/managed-runtime.cjs) 模式按需拉起 | **最优**：进程级崩溃隔离（社区 IM 协议库异常绝不拖垮 Desktop 或 Host 服务）；零 Electron / Node ABI 编译地狱；未接入任何通道时不启动，零常驻开销；Desktop / Web / Cloud 三端复用同一二进制 |
| **方案 B（放弃）：`napi-rs` 编译 Node 原生模块** | TS 同进程直接调用 Rust 函数 | 与 Electron / Node 版本强绑定，交叉编译与 macOS 公证签名复杂，IM 长连接 panic 或内存泄漏会连带击穿主进程 |

### 2.2 Platform-Routed 总体数据流

```mermaid
flowchart LR
    IM["IM 平台\n微信 · 飞书 · 企微 · 钉钉 · Telegram · Discord"]
    ML["morphlink gateway (Rust 无头子进程)\n扫码状态机 · WebSocket/长轮询 · Typing · 流式卡片 · 媒体加解密"]
    HP["Host Platform (TypeScript)\nChannelGatewaySupervisor · ChannelRouter\nSQLite/PG 通道账本与索引 · Owner 锁校验 · 人工接管 · UI API"]
    RT["morphz Runtime (Rust · 零协议改动)\n标准 Session / Event / Session IO / Context"]
    UI["对话认知应用 (Web / Desktop / Mobile Web)\n左侧栏展开 · 扫码/配对弹窗 · 同步状态条"]

    IM <-->|"各平台官方 / 社区长连接协议"| ML
    ML <-->|"本地 Unix Socket / 127.0.0.1\nBearer Token + HTTP / SSE"| HP
    HP <-->|"现有 RuntimeBridge + Session IO"| RT
    UI <-->|"现有 Host API + SSE"| HP
```

### 2.3 三种部署形态的同构方案

| 运行形态 | `morphlink` 二进制来源 | 数据与凭据目录（`MORPHLINK_HOME`） | 启停策略与网络 |
| --- | --- | --- | --- |
| **Desktop 本机桌面版** | 随 Electron 打包放入 `process.resourcesPath/bin/morphlink`（同 `morphz`），开发态支持 `MORPHZ_APP_MORPHLINK_BINARY` | `${appDataDir}/morphlink/`（严格隔离，绝不读写用户手动运行 CLI 的 `~/.morphlink/`） | **按需冷启**：存在 ≥1 个已启用通道账号、或用户主动打开「接入通道」弹窗时拉起；最后一次扫码取消且账号数为 0 时延时优雅退出 |
| **Web 独立服务（`apps/service`）** | `MORPHZ_APP_MORPHLINK_BINARY` 或同级产物目录的 `morphlink` | `${MORPHZ_APP_DATA_DIR}/morphlink/` | 由 [main.ts](file:///Users/shafreeck/Codes/Morphz/application/apps/service/src/main.ts) 启动的同一套 `ChannelGatewaySupervisor` 管理；同样支持未启用通道时零启动 |
| **MorphzCloud Standard Cloud Cell** | 在 [Dockerfile.cell-runtime](file:///Users/shafreeck/Codes/MorphzCloud/infra/standard-cloud/Dockerfile.cell-runtime) 中与 `bin/morphz` 一并打入 `/usr/local/bin/morphlink`，由 [cell-supervisor.mjs](file:///Users/shafreeck/Codes/MorphzCloud/infra/standard-cloud/cell-supervisor.mjs) 所在容器内的 Host Platform 拉起 | `/cell-data/app/morphlink/`（随 Cell 持久化卷保留凭据与断线续传状态） | 利用标准云 Agent Cell 常驻容器托管长连接，无需为 Cloudflare Workers 休眠容器另起一套云端网关；若后续需服务按需休眠的轻量云容器，可由独立常驻 Gateway Worker 通过相同 API 桥接 |

### 2.4 本地安全与隔离约束

- **监听与认证**：POSIX（macOS / Linux）默认绑定 `0o700` 目录下的私有 Unix Domain Socket（`0o600`）；Windows 或显式配置场景回落至 `127.0.0.1:<随机空闲端口>`；每次由 Host Platform 注入一次性 32 字节随机 `MORPHLINK_GATEWAY_TOKEN`（通过启动参数/私有启动配置文件或环境变量最小白名单传入，`Authorization: Bearer <token>` 恒定时间比对）。
- **干净环境变量**：沿用 [managed-runtime.cjs](file:///Users/shafreeck/Codes/Morphz/application/apps/desktop/managed-runtime.cjs#L109-L115) `safeEnv` 原则，仅传递必要系统变量与显式 `MORPHLINK_HOME`，**禁止隐式读取宿主机环境变量里的 `WECHAT_*`、`FEISHU_*` 或 `~/.config/wecom` CLI 密钥**，防止个人桌面端把运维/开发凭据静默串线。

---

## 3. 统一身份认证与 `trusted_gateway` 底座设计

### 3.1 打破历史耦合：拆分 `usesTrustedGateway` 与 `isTeamWorkspace`

在现有 TypeScript 代码中，`RuntimeBridge` 的 `teamIdentity` 同时混同了两个正交关注点（见 [runtime.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/runtime.ts#L2726-L2748)、[application.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/application.ts#L738-L743)、[model-settings.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/model-settings.ts#L147-L149)、[runtime-connection.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/runtime-connection.ts#L65-L86) 与 [runtime-profile-client.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/runtime-profile-client.ts#L98-L100)）：一旦 `runtime.json` 启用 `identityMode: "trusted_gateway"`，宿主就强制要求多人 `IdentityCenter` 登录，否则构造函数直接抛错、且 `model-settings` 被当成管理员托管而锁死。但事实上在 `runtime-connection.ts` 中已经存在 `ownerTrustedGateway` 的先例雏形。

本次重构从语义上把两者彻底拆清：

| 维度 | 属性定义 | 决定内容 |
| --- | --- | --- |
| **Runtime 协议层** | `usesTrustedGateway = (config.identityMode === "trusted_gateway")` | 控制与 Runtime 的通信协议：业务 `/api/sessions/*` 全部使用 **Gateway 令牌（`token`）+ `X-Morphz-Principal`**（可选附带 `X-Morphz-Principal-Name`）；管理 `/api/admin/*`（模型设置、连接探测、Agent Profile）使用 **Operator 令牌（`operatorToken`）**，但严格限定为有权的 Owner / 系统管理面，**绝不**用于绕过 Session 级 Principal 鉴权。 |
| **宿主用户态层** | `isTeamWorkspace = Boolean(options.identity)` | 控制宿主是否开启多人会话登录（`IdentityCenter` 成员 Cookie 登录、团队项目权限检查、限制非管理员修改全局模型）。 |

由此得到**个人模式的标准形态**：`usesTrustedGateway = true` 且 `isTeamWorkspace = false`。本地桌面免登录丝滑体验、单人 Cloud Cell 代理模型配置权限完全保留，同时 Runtime 底层自始至终运行在统一的 `trusted_gateway` 主体契约之下。

### 3.2 三形态启动器统一双令牌配置（Runtime 0 代码改动）

Morphz Rust Runtime 已经原生支持如下启动环境变量（见 [config.rs](file:///Users/shafreeck/Codes/Morphz/morphz/src/config.rs#L3754-L3770) 与 [auth.rs](file:///Users/shafreeck/Codes/Morphz/morphz/src/web/auth.rs#L259-L318)）：

```toml
MORPHZ_SERVER_IDENTITY_MODE=trusted-gateway
MORPHZ_SERVER_IDENTITY_PROVIDER_ID=morphz-host
MORPHZ_SERVER_IDENTITY_SERVICE_TOKEN_ENV=MORPHZ_API_TOKEN
```

所有部署形态遵循统一的双令牌与配置写入契约：

- **两枚独立令牌职责分离**：
  - `MORPHZ_API_TOKEN` → 写入宿主 `runtime.json.token`，仅用于 Gateway 请求（`/api/sessions/*` + 强制 `X-Morphz-Principal`），**无权限调用 `/api/admin/*`**；
  - `MORPHZ_DASHBOARD_TOKEN` → 写入宿主 `runtime.json.operatorToken`，仅限 Host 管理控制面调用 `/api/admin/*`（状态探活、模型配置、Owner Profile 读写）；两者绝不混用。
- **Desktop 本地版（[managed-runtime.cjs](file:///Users/shafreeck/Codes/Morphz/application/apps/desktop/managed-runtime.cjs)）**：拉起托管 `morphz` 时注入 `MORPHZ_SERVER_IDENTITY_MODE=trusted-gateway`、`MORPHZ_SERVER_IDENTITY_PROVIDER_ID=morphz-host`、`MORPHZ_SERVER_IDENTITY_SERVICE_TOKEN_ENV=MORPHZ_API_TOKEN` 及两枚独立随机令牌，并将 `identityMode: "trusted_gateway"`、`token`、`operatorToken` 写入 `runtime.json`。
- **Standard Cloud Cell（[cell-supervisor.mjs](file:///Users/shafreeck/Codes/MorphzCloud/infra/standard-cloud/cell-supervisor.mjs)）**：容器环境本身已同时具备 `MORPHZ_API_TOKEN` 与 `MORPHZ_DASHBOARD_TOKEN`，仅需在注入 Runtime 的环境中补齐上述 3 个 `MORPHZ_SERVER_IDENTITY_*` 变量，并将 `MORPHZ_API_TOKEN` 作为 `token`、`MORPHZ_DASHBOARD_TOKEN` 作为 `operatorToken`、`identityMode: "trusted_gateway"` 写入 `runtime.json`。
- **Web 独立服务与团队模式（`apps/service`）**：沿用同一 `runtime.json` 双令牌校验规范；若未设置 `operatorToken` 则团队普通成员依然无法调用受管模型设置接口。

### 3.3 统一 Principal 模型与通道身份归并矩阵

Host Platform 统一为全部交互主体分配确定性的 Runtime Principal，并在可信头 `X-Morphz-Principal-Name` 传入可读展示名称：

| 主体类别 | 阶段状态 | 宿主身份映射规则 | Runtime Principal 格式 | 访问与记忆边界 |
| --- | --- | --- | --- | --- |
| **Owner / 团队成员 (`human`)** | V1 启用 | 本地单人即 `localAccess.principalId`（`"local-owner"`）；团队模式即 `IdentityCenter` 登录成员；Host 服务主体为 `"morphz-service"` | Owner：`morphz:owner:<ns16>`<br>Host 服务：`morphz:service:<ns16>`<br>团队成员：`morphz:member:${sha256(namespace + ":member:" + platformPrincipalId).slice(0, 32)}` | 访问个人 `dialogue`/`desk`/`inbox` 与所属项目，完整共享个人上下文认知，同时多工作区共用同一 Runtime 不撞车 |
| **本人已认领 IM 通道 (`owner_dm`)** | V1 启用 | `principal_identities` 将该 `(channel, external_account_id, owner_peer_id)` 归并映射到同一个 `owner_principal_id` | **复用同一 Owner `morphz:owner:<ns16>`** | 独立通道 `session_id`（独立时间线）+ **同一 Owner Principal 与同一 `contextId`**，端内与微信/飞书记忆互通且端内可直接读写继续发言 |
| **家庭成员 (`family_member`)** | 架构预留（由「家庭」启用） | 独立高信任亲缘圈身份（未来独立应用 `morphz.family`） | `morphz:family:${sha256(namespace + ":family:" + familyMemberId).slice(0, 32)}` | 共享家庭上下文与协作记忆，同时与 Owner 个人书房私人历史隔离 |
| **外部联系人 1v1 (`external_peer`)** | 架构预留（由「会客厅」启用） | 默认关闭（`allow_external_peers = false`）；「会客厅」按策略授予受限外部身份 | `morphz:ext:${sha256(namespace + ":ext:" + channel + ":" + externalAccountId + ":" + senderId).slice(0, 32)}` | Runtime 原生 `session_principal_bindings` 硬隔离，**零权访问 Owner 私人记忆、本地目录或默认对话** |
| **外部群聊 (`channel_group`)** | 架构预留（由「会客厅」启用） | 默认关闭（`allow_groups = false`）；「会客厅」绑定特定群上下文/项目 | `morphz:group:${sha256(namespace + ":group:" + channel + ":" + externalAccountId + ":" + groupId).slice(0, 32)}` | Runtime 原生隔离，防止个人记忆串入外部群聊 |

> 注：如果某条外部通道消息来自非 Owner 且尚未开放 V2 策略，Host Platform 直接拦截，**不会**向 Runtime 提交请求，从根本上避免污染 `principal_context_encounters` 与认知记忆。

### 3.4 存量单人老库（Desktop & Cloud Cell）零损单向升级方案

核对现有代码发现两条必须在升级路径中正面解决的严格不变量：

1. [runtime.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/runtime.ts#L3944-L3951) 在构造时会校验 `this.state.identityMode !== config.identityMode` 并直接抛错拒绝覆盖连接配置。
2. Runtime 数据库 [sqlite/session.rs](file:///Users/shafreeck/Codes/Morphz/morphz/src/memory/sqlite/session.rs#L97-L103) 的 `ensure_principal` 会校验同一 `principal_id`（如旧单人库中的 `principal-default` 或 `host-local-operator`）只能由原 `provider_id`（`runtime-default`）管理，禁止改由 `morphz-host` 接管。

因此设计**幂等、零历史丢失的单向升级迁移**（`default` → `trusted_gateway`，不直接修改 `runtime.sqlite` 内部表）：

1. **只允许个人空间单向升级，禁止降级或跨库篡改**：
   - 当 `!isTeamWorkspace && this.state.identityMode === undefined && config.identityMode === "trusted_gateway"` 时（且 `namespace` 与 `endpoint` 一致），`RuntimeBridge` 进入 `upgrade_pending` 迁移状态，而非直接抛错；
   - `trusted_gateway → default` 的逆向降级及任何 `namespace`/`endpoint` 变更仍保持 **fail-closed** 严格拒绝。
2. **通过 Runtime 官方认领接口批量绑定全部历史 Session**：
   - 将 Owner 在宿主中的身份按规范哈希映射为新的 Gateway Principal：`ownerRuntimePrincipalId = morphz:owner:${sha256(namespace).slice(0, 16)}`（与旧 `principal-default` 字符串不碰撞，由 `provider_id = "morphz-host"` 全新创建，完全避开 `provider_id` 冲突）；
   - 有界分页收集待迁移的历史 Session 列表：包括宿主本地记录的 `Object.keys(this.state.sessions)`，以及通过 `PlatformStore.listRuntimeSessionCandidates` 查出的 `conversations` / `tasks` 关联 Session；
   - 对每个历史 `session_id` 调用 Runtime 已有的 **`POST /api/sessions/:session_id/principal`**（见 [sessions.rs](file:///Users/shafreeck/Codes/Morphz/morphz/src/web/sessions.rs#L1220-L1247) → `bind_existing_session`），携带 Gateway Token 与 `X-Morphz-Principal: <ownerRuntimePrincipalId>` 完成幂等认领（404 仅表示该草稿会话尚未落入 Runtime，安全跳过；403 则终止升级并上报错误）。
3. **原子提交迁移状态**：
   - 所有已知存量 Session 认领完成后，宿主事务性将 `this.state.identityMode = "trusted_gateway"` 持久化；若中途崩溃退出，下次启动仍处于 `undefined → "trusted_gateway"` 未完成态，自动幂等续跑认领，全量保留既有对话历史、任务关联与长期记忆。

---

## 4. Platform 数据模型、v14 增量迁移与权限边界

### 4.1 复用现有 `dialogue` 个人空间与命名会话机制

目前在 [store.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/platform/src/store.ts#L3823-L3885) 中，每个人类用户已经拥有唯一的个人空间 `projects(kind = 'dialogue', owner_principal_id = actor.principalId)` 以及默认会话 `conversations(conversation_id = project_id, kind = 'default')`。

仔细核对现有实现约束后，确定如下复用边界：

1. **`ensurePersonalSpaces` 零冲突**：[store.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/platform/src/store.ts#L3848-L3860) 只按 `conversation_id IN (deskId, inboxId, dialogueId)` 检查默认会话，不会因在 `dialogue` 下新增 `kind = 'named'` 子会话而报错。
2. **`startConversation` 保持项目语义不变**：[store.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/platform/src/store.ts#L9956-L9960) 与 `authorizeConversationStart` 仍只允许在 `project.kind === 'project'` 下创建普通项目命名对话；通道会话通过平台专用事务方法 **`ensureChannelConversation`** 在用户本人的 `dialogue` 个人空间下原子创建（`kind = 'named'`，`conversation_id = <new_id> !== dialogue_id`）。
3. **跨空间读取与工作空间工具权限审视**：
   - 在 [runtime.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/runtime.ts#L11387-L11406) 中，通道会话使用 `sharedDefault = false`，从而获得独立的 `runtimeSessionId`（与默认主对话完全隔离的消息时间线）以及相同的 `contextId(dialogueId)`（共享认知与记忆）。
   - 需在 [store.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/platform/src/store.ts#L7597-L7740) 中显式区分「`dialogue` 下的普通 `named` 个人通道会话」与「项目命名会话」：对于归属本人 `owner_dm` 的通道会话，允许关联访问本人名下已有项目（与主对话对等），而对非本人或未来群聊通道严格收口为仅当前作用域可读，不扩大跨用户权限面。
   - **本机目录/浏览器/Terminal 高危操作边界**：所有工具执行继续在 Host Platform 依据真实 `author_actant_id` 与有效授权校验；未经用户在 Morphz 明确开启的目录/Terminal/浏览器操作，即使本人从微信发来指令也不自动放权，保持审批卡停留在待确认状态，仅向微信发送轻量提醒。

### 4.2 新增表结构与索引（Platform v14 增量迁移）

严格沿用 [schema.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/platform/src/schema.ts) 的 `-- BEGIN ... -- END ...` 命名区段及 [store.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/platform/src/store.ts#L3293-L3299) 的 `verifySchemaObjects` 双后端一致性校验，在下一版本迁移（`-- BEGIN dialogue-channels-v14`）中新增以下表与索引（SQLite 与 PostgreSQL 完全兼容）：

1. **`principal_identities`（宿主权威身份映射账本）**
   - 作用：把「宿主内部账号」「外部通道（微信/飞书/企微/钉钉/TG/Discord）账号身份」「未来 V2 外部联系人/群身份」统一纳入同一张可审计、可吊销的映射表，杜绝不同功能各自定义一套身份映射。
   - 主键：`PRIMARY KEY (tenant_id, identity_id)`
   - 核心字段：
     - `platform_principal_id TEXT NOT NULL`（关联的 Morphz 主体；V1 为 Owner / 团队成员，V2 外部访客可使用 `ext:<uuid>` 占位主体）
     - `runtime_principal_id TEXT NOT NULL`（下发给 Runtime `X-Morphz-Principal` 的真实 Principal ID，统一采用 `morphz:<kind>:<id>`：`morphz:owner:...`、`morphz:member:...`、`morphz:family:...`、`morphz:ext:...`、`morphz:group:...`）
     - `subject_kind TEXT NOT NULL CHECK (subject_kind IN ('owner','member','family_member','external_peer','channel_group'))`
     - `provider_kind TEXT NOT NULL CHECK (provider_kind IN ('local','team','wechat','wecom','feishu','dingtalk','telegram','discord'))`
     - `provider_account_id TEXT NOT NULL`（对于内部账号可为 `"self"`，对于外部 IM 通道为 `external_account_id`）
     - `external_subject_id TEXT NOT NULL`（例如微信 `userId`、飞书 `open_id`、企微 `userid`、钉钉 `senderStaffId`、群 `chat_id`）
     - `display_name TEXT`
     - `verified_by TEXT NOT NULL CHECK (verified_by IN ('host_bootstrap','qr_user_info','claim_code','manual_owner','team_operator'))`
     - `created_at TEXT NOT NULL`、`updated_at TEXT NOT NULL`、`revoked_at TEXT`
   - 索引与约束：
     - `UNIQUE (tenant_id, provider_kind, provider_account_id, external_subject_id) WHERE revoked_at IS NULL`（同一个外部账号身份在未吊销前只能唯一映射到一个 Principal，防止身份覆盖或双认领）
     - `CREATE INDEX principal_identities_by_platform ON principal_identities(tenant_id, platform_principal_id, revoked_at, identity_id)`
     - `CREATE INDEX principal_identities_by_runtime ON principal_identities(tenant_id, runtime_principal_id, revoked_at, identity_id)`

2. **`channel_accounts`（通道账号与接入策略）**
   - 主键：`PRIMARY KEY (tenant_id, account_id)`
   - 核心字段：
     - `owner_principal_id TEXT NOT NULL`（绑定到的 Morphz 人类用户，严格校验为当前登录本人）
     - `channel TEXT NOT NULL CHECK (channel IN ('wechat','wecom','feishu','dingtalk','telegram','discord'))`
     - `external_account_id TEXT NOT NULL`（微信 `userId`、飞书 `app_id`、企微 `bot_id`、钉钉 `client_id`、TG/Discord `bot_id`）
     - `display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 180)`
     - `credential_ref TEXT NOT NULL`（指向隔离 `MORPHLINK_HOME` 下的凭据槽标识，库内不直接存明文 Bot Secret / Token）
     - `owner_identity_id TEXT`（引用 `principal_identities(tenant_id, identity_id)`，认领后完成本人锁定）
     - `owner_peer_id TEXT`（冗余缓存锁定后的本人 IM 对端 ID；为空表示待认领）
     - `claim_code_hash TEXT CHECK (claim_code_hash IS NULL OR length(claim_code_hash) = 64)`（一次性 6 位认领码 SHA-256，仅部分无回传 user_id 通道使用）
     - `claim_expires_at TEXT`
     - `status TEXT NOT NULL CHECK (status IN ('connecting','online','reconnecting','paused','auth_expired','error','stopped'))`
     - `auto_reply BIGINT NOT NULL DEFAULT 1 CHECK (auto_reply IN (0,1))`（0 = 人工接管，只收不自动发 IM）
     - `sync_ui_replies BIGINT NOT NULL DEFAULT 1 CHECK (sync_ui_replies IN (0,1))`（端内继续发送时是否同步回 IM）
     - `allow_external_peers BIGINT NOT NULL DEFAULT 0 CHECK (allow_external_peers IN (0,1))`（V1 固定 0，为 V2 预留开关）
     - `allow_groups BIGINT NOT NULL DEFAULT 0 CHECK (allow_groups IN (0,1))`（V1 固定 0，为 V2 预留开关）
     - `conversation_id TEXT NOT NULL`（关联到 `conversations(tenant_id, conversation_id)`）
     - `revision BIGINT NOT NULL CHECK (revision > 0)`
     - `last_error TEXT`（截断至 ≤500 字符的非敏感诊断摘要）
     - `created_at TEXT NOT NULL`、`updated_at TEXT NOT NULL`、`deleted_at TEXT`
   - 索引与约束：
     - `UNIQUE (tenant_id, owner_principal_id, channel, external_account_id) WHERE deleted_at IS NULL`（同一通道同一外部账号幂等覆盖，不重复建两行）
     - `UNIQUE (tenant_id, conversation_id) WHERE deleted_at IS NULL`
     - `CREATE INDEX channel_accounts_by_owner ON channel_accounts(tenant_id, owner_principal_id, deleted_at, updated_at DESC, account_id)`

3. **`channel_peer_bindings`（对端会话路由与未来群聊扩展槽）**
   - 主键：`PRIMARY KEY (tenant_id, binding_id)`
   - 核心字段：`account_id`、`scope TEXT NOT NULL CHECK (scope IN ('owner_dm','family_dm','family_group','external_dm','group'))`（V1 仅创建 `'owner_dm'`）、`peer_id TEXT NOT NULL`、`peer_name TEXT`、`identity_id TEXT NOT NULL`（指向 `principal_identities`）、`runtime_principal_id TEXT NOT NULL`、`conversation_id TEXT NOT NULL`、`project_id TEXT NOT NULL`、`state TEXT NOT NULL CHECK (state IN ('active','muted','blocked'))`、`last_inbound_at TEXT`、`created_at TEXT NOT NULL`、`updated_at TEXT NOT NULL`。
   - 唯一索引：`UNIQUE (tenant_id, account_id, scope, peer_id)`；查询索引：`CREATE INDEX channel_peer_by_conv ON channel_peer_bindings(tenant_id, conversation_id, state, binding_id)`。

4. **`channel_deliveries`（双向幂等与投递回执账本）**
   - 主键：`PRIMARY KEY (tenant_id, delivery_id)`
   - 核心字段：`account_id`、`direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound'))`、`external_message_id TEXT`、`runtime_session_id TEXT`、`runtime_input_id TEXT`、`runtime_event_seq BIGINT`、`origin TEXT NOT NULL CHECK (origin IN ('im','morphz_ui'))`、`state TEXT NOT NULL CHECK (state IN ('pending','streaming','delivered','quarantined','failed'))`、`error_class TEXT`、`attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0)`、`created_at TEXT NOT NULL`、`updated_at TEXT NOT NULL`。
   - 索引与幂等防重：
     - 入站去重：`UNIQUE (tenant_id, account_id, direction, external_message_id) WHERE direction = 'inbound' AND external_message_id IS NOT NULL`
     - 出站去重：`UNIQUE (tenant_id, account_id, runtime_session_id, runtime_event_seq) WHERE direction = 'outbound' AND runtime_session_id IS NOT NULL AND runtime_event_seq IS NOT NULL`
     - 有界状态列表：`CREATE INDEX channel_deliveries_by_account ON channel_deliveries(tenant_id, account_id, created_at DESC, delivery_id DESC)`
     - 启动恢复待重放项：`CREATE INDEX channel_deliveries_pending ON channel_deliveries(tenant_id, state, updated_at, delivery_id) WHERE state IN ('pending','streaming')`

5. **失效头与导航关联**：
   - 在 `navigation_heads` 新增 `channels_revision BIGINT NOT NULL DEFAULT 0 CHECK (channels_revision >= 0)`，通道账号增删、在线状态变化或收到新入站消息时原子推进；客户端「对话」子列表与通道状态面板通过现有 SSE 失效事件精准按需刷新，健康空闲零轮询。

---

## 5. `morphlink gateway` 协议设计与最小改造成本

### 5.1 为什么 `morphlink` 的改造成本非常可控

审阅 [morphlink/src/backend.rs](file:///Users/shafreeck/Codes/morphlink/src/backend.rs)、[morphlink/src/channels/registry.rs](file:///Users/shafreeck/Codes/morphlink/src/channels/registry.rs) 及六个通道源码后，确认以下架构红利：

- 全部 6 个通道模块都已经收敛到唯一的 `Backend` 调用面（`submit_message` / `poll_deliveries` / `ack_delivered` / `quarantine_delivery` / `retry_delivery`），无需在每个通道中重写队列、typing 心跳、CardKit/AI Card 流式更新或 `context_token` 票据绑定逻辑。
- 在 [backend.rs](file:///Users/shafreeck/Codes/morphlink/src/backend.rs#L170-L174) 中新增第三个变体 `Backend::Gateway(GatewayBackend)` 即可把全部 6 通道的入站与出站无痛接入 Host Platform 路由器，同时完整保留 `Backend::Morphz` 和 `Backend::Acp` 给独立 CLI 使用。

### 5.2 `morphlink` 侧 3 项最小必要改造

1. **目录可配置化（[paths.rs](file:///Users/shafreeck/Codes/morphlink/src/paths.rs#L27-L29)）**
   - `morphlink_home()` 优先读取显式传入的 `--data-dir` 或环境变量 `MORPHLINK_HOME`（未设置才回落 `~/.morphlink`）。
   - 在网关模式下禁用对 `~/.wechatbot` 遗产目录和 `~/.config/wecom` 外部 CLI 密钥目录的自动导入扫描。

2. **结构化 `LoginFlow` 状态机（拆离终端交互）**
   - 当前各通道 `login()` 直接用 `eprintln!` 打印 Unicode 二维码并阻塞在 `std::io::stdin()`。好消息是 `wechatbot-0.6.0` 已在 [bot.rs](file:///Users/shafreeck/Codes/morphlink/vendor/wechatbot-0.6.0/src/bot.rs#L63-L76) 内置 `BotOptions::on_qr_url` 与 `BotOptions::on_verify_code` 回调，飞书与钉钉使用 OAuth Device Flow JSON 轮询，企微使用 `work.weixin.qq.com/ai/qc/*` JSON 轮询，均无需改协议。
   - 抽出统一非交互状态机事件：
     - `qr_ready { qr_url, page_url?, expires_in_secs }`
     - `scanned { hint? }`
     - `verify_code_required { retry: bool }`（微信风控 PIN 校验时从弹窗提交验证码）
     - `confirmed { external_account_id, display_name?, owner_peer_id? }`
     - `expired` / `failed { message }`
   - Telegram / Discord 支持 `credentials` 表单模式直传 `bot_token`；飞书、企微、钉钉也同步支持高级「手动输入 AppID/Secret」降级入口，原 CLI 的 `login()` 退化为调用该状态机并在终端打印的薄壳。

3. **新增无头子命令 `morphlink gateway`**
   - 启动参数：`morphlink gateway --data-dir <path> --socket <unix_path> | --bind 127.0.0.1:0`（Token 通过环境变量或 `0o600` 密钥文件传入，不出现在命令行 `ps` 参数中）。
   - **不接管、不私建 Morphz Session**：只负责维护各已启动账号与 IM 平台的长连接、按宿主指令启停单个账号、上报标准化入站事件、接收并执行出站文本/流式更新/typing/媒体发送、回传交付结算结果。

### 5.3 本地 Control & Data API 契约

| 路由 | 职责 | 关键字段与行为 |
| --- | --- | --- |
| `GET /v1/health` | 健康探针 | 返回版本、支持通道数、活跃账号数 |
| `GET /v1/channels` | 通道能力目录 | 直接序列化 [registry.rs](file:///Users/shafreeck/Codes/morphlink/src/channels/registry.rs) 中的 `CHANNEL_REGISTRY`（`support_tier`、`capabilities`、`progress_delivery`） |
| `POST /v1/logins` | 创建登录会话 | 入参 `{ channel, mode: "qr" \| "credentials", credentials? }`；返回 `login_id` |
| `GET /v1/logins/:login_id` | 查询登录态 | 返回当前状态与实时 `qr_url`（同时通过 `/v1/events` 推送更新） |
| `POST /v1/logins/:login_id/verify-code` | 提交微信配对 PIN | 仅微信触发 `verify_code_required` 时调用 `{ code }` |
| `DELETE /v1/logins/:login_id` | 取消登录 | 中止后台 QR 轮询并清理临时 staging 文件 |
| `GET /v1/accounts` / `POST /v1/accounts/:channel/:id/start` / `stop` / `DELETE /v1/accounts/:channel/:id` | 单账号生命周期控制 | 复用与优化 [hotload.rs](file:///Users/shafreeck/Codes/morphlink/src/hotload.rs) 的单账号独立 `JoinSet` 代际管理，支持即时启停与凭据删除 |
| `GET /v1/events` | 双向控制与入站事件 SSE | 带单调递增 `id` 与 `Last-Event-ID` 断点续传：推送 `login_update`、`account_status`（`online/reconnecting/auth_expired/error`）、`inbound_message`（含 `external_message_id`、`chat_kind: "dm" \| "group"`、`peer_id`、`peer_name`、`text`、`attachments`、`quoted_preview`、`can_stream`）、`delivery_receipt`（`delivered \| quarantined \| retryable_failed`） |
| `POST /v1/outbound/deliveries` | 宿主下发出站消息 | 入参 `{ delivery_id, channel, external_account_id, peer_id, chat_kind, mode: "typing" \| "progress_chunk" \| "final_reply" \| "error_notice" \| "proactive_text", text?, thread_key?, reply_to_message_id?, attachments? }` |

---

## 6. 六大通道对照矩阵与 Owner 锁定机制

逐一核对 [morphlink/src/channels](file:///Users/shafreeck/Codes/morphlink/src/channels) 源码后，6 个已实现通道的能力、登录回传身份及主动发送约束如下表所示：

| 通道 | 支持层级 | 登录方式 | 登录后能否直接确定本人 `owner_peer_id` | 进度与流式呈现 | 从 Morphz 端内主动发消息（方案 A）约束与降级 |
| --- | --- | --- | --- | --- | --- |
| **微信 (`wechat`)** | 社区协议（`wechatbot-0.6.0`） | 扫码（含可选手机端数字 PIN 验证 `on_verify_code`） | **是（直接锁定）**：`Credentials.user_id`（`*@im.wechat`）；注：该通道本身绑定个人微信号下的 Bot，私聊对端即扫码微信号本人，V1 允许直接默认绑定或按 `from_user_id` 收敛 | 4s Typing 心跳；**主动抑制中间 `progress` 文本**，保留有限 `context_token` 预算给最终回复 | iLink 协议依赖最近入站缓存的 `context_token`（已持久化在 `*.context-tokens.json`）；若从未收到该微信发来的消息导致无票据，提示「请先在微信发一条消息激活回复窗口」，不打断 Morphz 会话 |
| **飞书 (`feishu`)** | 官方 API（WebSocket 长连接 + CardKit） | 扫码自动创建应用（请求 `request_user_info=open_id`，自动兼容 Lark 域名），支持手动 AppID/Secret | **扫码模式优先直取，手动模式走配对码**：注册轮询 `/app/registration` 请求 `open_id`（V1 优先提取 `user_info.open_id`；若环境未返回或使用手动 AppKey，则自动降级为 6 位配对码认领） | 收到消息先发流式占位卡（CardKit v1），再增量刷新并关流；失败退回普通文本 | **完全支持主动发**：拥有 `owner_peer_id`（`open_id`）后可直接通过 `/open-apis/im/v1/messages?receive_id_type=open_id` 推送 CardKit 卡片或文本 |
| **企业微信 (`wecom`)** | 官方智能机器人 API（`wecom-aibot-rust-sdk`） | 扫码（`work.weixin.qq.com/ai/qc/*`）自动捕获 `bot_id/secret` | **否（需配对认领）**：扫码接口仅返回企业机器人 `bot_id/secret`，不带扫码人的企业微信 `userid` | `reply_stream` 原生流式气泡（复用回调 `WsFrame`，24h TTL）+ 超时后自动切换主动 Markdown | 在回调 24h 内尝试 `aibot_respond_msg` / 主动 `send_message` Markdown；若官方接口限制未活跃会话触发，记录非阻塞「未同步至企微」提示 |
| **钉钉 (`dingtalk`)** | 官方 Stream 长连接 + AI Card | 扫码（`oapi.dingtalk.com/app/registration/*`）自动创建应用，支持手动 AppKey/Secret | **否（需配对认领）**：扫码接口返回 `client_id/client_secret`，需在首次私聊认领发送者的 `senderStaffId` | AI Card 模板先置 `INPUTING`（展示原生跳动输入态），流式更新后置 `FINISHED` | 已绑定 `senderStaffId` 后可直接调用 `/v1.0/robot/oToMessages/batchSend` 主动下发文本 |
| **Telegram (`telegram`)** | 官方 Bot API（`getUpdates`） | 输入 BotFather Token（调用 `getMe` 校验） | **否（需配对认领）**：仅获 Bot ID / Username，需本人向 Bot 发私聊配对认领 | 周期性发送 `sendChatAction(typing)`，最终文本按 3500 字符安全分片发送 | 已绑定 `user_id` 后可直接通过 `sendMessage` 主动发送 |
| **Discord (`discord`)** | 官方 Gateway WebSocket + REST | 输入 Bot Token（调用 `/users/@me` 校验） | **否（需配对认领）**：需本人向 Bot 发 DM 认领 `user.id` 与 DM `channel_id` | 发送 `POST /channels/{id}/typing`，最终文本按 1900 字符分片发送 | 若尚未缓存 DM `channel_id`，Host / 网关可先调 `/users/@me/channels` 创建私信频道再主动发消息 |

### 6.1 统一「6 位一次性配对认领」与群聊隔离规则

对于「扫码/填 Token 后尚不知道本人 `owner_peer_id`」的账号（状态标为 `awaiting_owner_claim`）：

1. 在弹窗或通道顶栏展示一条 15 分钟有效的 **6 位一次性认领码**（如 `绑定码：482916`，库内仅存 SHA-256），用户用自己的飞书/企微/钉钉/Telegram/Discord 打开该机器人发一句该 6 位数字（或 `/bind 482916`）即可瞬间完成本人锁定——在数据库同一事务中将映射写入 `principal_identities`（绑定到 `owner_principal_id` 与同一个 `ownerRuntimePrincipalId`），并自动清除认领码；**未完成本人认领前，该账号不会把任何陌生人消息送入 Runtime**，防止 Bot 被同公司同事或公网用户扫到后访问你的私人记忆。
2. 对熟悉开发的用户，也保留可选高级入口直接粘贴本人 `open_id` / `userid` 完成绑定（记录 `verified_by = 'manual_owner'`）。
3. **群聊与非 Owner 消息处理**：当 `owner_peer_id` 已锁定后，若通道策略未开放群聊或外部联系人（V1 固定 `allow_external_peers = 0`、`allow_groups = 0`），任何满足 `chat_kind !== "dm"` 或 `peer_id !== account.owner_peer_id` 的入站事件，均在 Host Platform 路由器阶段以 `ignored_non_owner` / `ignored_group_v1` 记入计数后丢弃（**绝不进对话、不建 Session、不分配 Principal、不入 Runtime 记忆**）。

---

## 7. 双向消息流、幂等恢复与端内继续发送交互

### 7.1 IM → Morphz 入站流

1. `morphlink gateway` 从平台长连接收到消息，下载媒体附件（延续当前 20 MiB/单文件、8 个/条限制），连同 `external_message_id`、`peer_id`、`text`、`quoted_preview` 通过 `/v1/events` SSE 推送给 Host Platform `ChannelRouter`。
2. `ChannelRouter` 按 `channel + external_account_id` 查 `channel_accounts` 并解析 `principal_identities`：
   - 若处于认领中且命中 `claim_code_hash` 且为私聊，则原子写入 `principal_identities` 并绑定 `owner_peer_id`，向 IM 回发「已绑定 Morphz 个人对话」，推进 `channels_revision` 并结束。
   - 若未命中已知主体且政策未开放 `allow_external_peers`/`allow_groups`，按 V1 规则丢弃；否则解析到对应的 `runtime_principal_id`（V1 下全部是 Owner 同一个 `morphz:owner:<ns16>` Principal）。
3. 在同一个 SQLite/PostgreSQL 事务中先检查并插入 `channel_deliveries(direction = 'inbound', external_message_id)` 实现崩溃/断线重连严格幂等；确保 `conversations(kind = 'named')` 与 `channel_peer_bindings` 存在。
4. 如有附件，通过现有 [message-attachment-service.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/message-attachment-service.ts) 落入宿主可控附件存储；再通过现有 [RuntimeBridge](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/runtime.ts) 以对应 `runtime_principal_id` 携带 `X-Morphz-Principal`（及 `X-Morphz-Principal-Name`）提交至该通道对应的 `runtimeSessionId`（并在 [session-io.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/session-io.ts) 附加结构化元数据 `channel_origin = { channel, accountId, peerName }`，以便 Agent 在需要时感知来源渠道与长度礼仪）。

网关传递的附件使用 `{name, media_type, data_base64}`。宿主先校验编码和大小，再以当前账号绑定的用户身份保存、分块上传并核对哈希。模型输入只携带会话资源引用。Agent 可用 `read` 读取图片或文件，无需访问宿主文件系统。单个附件接收失败时保留其他可用附件，并在消息中提示失败数量。

个人 Desktop 上已绑定的微信本人私聊按每条新消息读取当前中心、当前用户的审批选择。开启审批同步时以同步选择为准，否则使用该 Desktop 的选择。未指定时沿用 Runtime 默认值。网关传来的权限字段无效，群聊、其他联系人和团队身份不继承本机权限。微信审批提醒使用 `keep_reply_context` 保留该条消息的回复票据，最终回复仍绑定原消息。

### 7.2 Morphz → IM 后台出站流（不依赖前端页面打开）

1. Host Platform 启动时自动激活存在启用通道账号的后台出站监听器，订阅其绑定 `runtimeSessionId` 的 Runtime 事件流（`AGENTS.md` 明确要求后台执行不得依赖 UI 页面订阅）。
2. 当收到来自 `im` 或已启用同步的 `morphz_ui` 回合事件时：
   - 若账号 `auto_reply === false`（用户开启「人工接管」），仅保留在 Morphz 会话流里，不向 IM 下发。
   - 若 `auto_reply === true`：按通道能力向 `morphlink gateway` 派发 `POST /v1/outbound/deliveries`：
     - **支持流式/卡片的通道（飞书、企微、钉钉）**：按节流窗口（例如 ≥500ms 或字符增量阈值）更新同一流式卡片/气泡，终态关闭流模式。
     - **支持 Typing 的通道（微信、Telegram、Discord）**：入站即触发 Typing 心跳，终态一次性/分片发送最终答复（微信自动抑制中间 `chat/progress` 以保护回复票据）。
3. 收到 `morphlink gateway` 的 `delivery_receipt` 后更新 `channel_deliveries` 状态：
   - 成功 → `delivered`；
   - IM 侧明确属于不可重放错误（如微信 `context_token` 过期/无效、无权限）→ `quarantined`（记录 `error_class`，防止重启后无限重发风暴）；
   - 网络瞬断 → `failed`（退避重试）。

### 7.3 在 Morphz「对话 → 微信/飞书」页直接发消息（已确认方案 A）

1. **端内可继续提问**：点击左侧栏「对话 → 微信（或飞书）」进入该通道专属会话页后，用户可以像普通对话一样在底部 Composer 输入文字/附件并发送。
2. **发送区与顶栏轻提示**：
   - 通道在线且开启回传时，输入区提示：**「当前处于微信通道 · Agent 回复将同步至微信」**；
   - 当通道离线、或处于暂停自动回复时，提示：**「微信未连接（或已暂停回传）· 本次回复仅保存在当前会话」**。
3. **非阻塞优雅降级**：
   - 你在电脑端发送的那句话本身受 IM 平台协议所限**不会**同步出现在你手机微信的“我发出的消息”栏里（因为无法伪造人类本人发信），但 Agent 收到你的问题后产生的**回复**会正常实时流式显示在当前页，同时通过 `morphlink gateway` 推送到微信（带简洁语义关联，如飞书/TG/微信正常发送，若遇到微信无活跃 `context_token` 或企微超 24h 主动窗口，则绝不报错打断电脑端对话，只在该条回复元数据角标轻提示 `未同步至微信 · 原因`，待通道恢复或用户在微信发一条消息后提供一键「重推至 IM」）。

### 7.4 人工接管与高危权限审批闭环

- **暂停自动回复（人工接管）**：通道顶栏提供「自动回复 / 仅记录」切换。关闭自动回复后，IM 新消息仍实时写入该通道会话，但 Agent 不自动回发到外部 IM，适合敏感沟通由你接管。
- **高危工具审批**：如果微信发来的任务触发了桌面文件写入、Browser 点击、Terminal 高危命令等需人确认的操作，Runtime 暂停工具并生成常规 Morphz 审批项，Host Platform 通过已有通知系统提醒你在 Morphz 确认，同时可选向 IM 发送一句不含敏感细节的轻量状态提示（*「Morphz 需要你在客户端确认一项操作授权后继续」*），**绝不把危险权限的授权审批下放到未受本地安全护栏保护的外部 IM 文本回复中完成**。

---

## 8. 对话认知应用 UI 与交互设计

### 8.1 左侧栏扩展：`DIALOGUE_SIDEBAR_KEY`

在 [sidebar-navigation-model.ts](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/sidebar-navigation-model.ts#L123-L138) 中为 `DIALOGUE_SIDEBAR_KEY`（`morphz.dialogue@1.0.0`）提供与「项目」完全一致的能力声明：

```ts
if (key === DIALOGUE_SIDEBAR_KEY) {
  return {
    expandable: true,
    maxDepth: 2,
    primaryAction: {
      id: "add-channel",
      label: "接入通道",
      icon: "plus",
    },
  };
}
```

- **动态子列表与零隐藏读取**：
  - 点击「对话」主行：切换到默认「主对话」。
  - 展开箭头与 `renderChildren`：严格复用 [PinnedSidebarNav.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/PinnedSidebarNav.tsx) 既有折叠机制；当没有接入任何通道或「对话」行收起 / 处于 80px 窄栏 / 左侧栏整体隐藏时，不挂载子列表、不发起通道列表请求；仅存在 `0` 个通道时默认保持收起且只显示极简的 `+` 接入触发入口。
  - 子节点展示（最多显示 20 条有界分页，超出折叠加载更多）：单色线性通道图标（遵守侧栏模板图标规范） + 名称（如「微信 · 小雨」或「飞书机器人」）+ 克制的状态点（在线绿色 / 重连中琥珀 / 异常红色）+ 未读角标。
- **80px 窄栏 & 零固定纯净态**：在只有图标的 80px 模式下「对话」呈现汇总未读角标；当用户把所有应用都移出左侧栏后，仍可从「设置 → 消息通道」或顶部菜单管理与打开通道。

### 8.2 接入通道弹窗（shadcn/ui Dialog 原语）

基于项目既有 [Dialog](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/components/ui/dialog.tsx) 与表单组件构建「接入消息通道」向导（不脱离设计系统自定义毛刺弹窗）：

1. **步骤 1 · 选择通道**：展示 6 张简洁通道卡片（推荐扫码直连标示：微信 / 飞书 / 企业微信 / 钉钉；机器人令牌：Telegram / Discord）。
2. **步骤 2A · 扫码直连（微信 / 飞书 / 企微 / 钉钉）**：
   - 将 `morphlink gateway` 返回的 `qr_url` 在前端直接渲染为高清 SVG 二维码（无需把字符画或本地 PNG 传回前端）；
   - 通过平台 SSE 实时推送状态变化：`等待扫码` → `已扫码，请在手机确认` → （若微信风控要求 PIN，平滑切换出 6 位数字输入框提交至 `POST /v1/logins/:id/verify-code`）→ `连接成功`；过期支持一键刷新二维码。
   - 飞书 / 钉钉保留克制的折叠链路「改用自有开发者 AppKey 手动接入」。
3. **步骤 2B · Token 接入（Telegram / Discord）**：
   - 单输入框输入 Bot Token，服务端实时校验 `getMe` 并加密/隔离落盘。
4. **步骤 2C · Owner 认领（仅未自动拿到 `owner_peer_id` 的通道出现）**：
   - 展示一次性 6 位绑定码与清晰的一句话指引：「请用你的账号向刚刚绑定的机器人私聊发送 `482916` 完成本人验证」；一旦通过 SSE 收到认领完成事件，自动进入该通道对话页。

### 8.3 通道会话页细节

- **顶部通道上下文条**：仅在查看通道会话时出现，显示 `[通道单色图标] [通道名 · 账号] · [在线/离线状态] · [主对话/认知互通说明]`，右侧提供克制的 `自动回复` Switch 开关与 `通道设置 / 重新扫码 / 停用解绑` 菜单。
- **发送区同步提示**：沿用现有输入框下方辅助提示槽展示发送同步说明，以及每条消息右下角可选的微小同步状态标记（仅同步失败或人工跳过时浮现，成功状态保持极简零噪音）。

---

## 9. 分阶段实施计划与验收标准（Phase 1A – Phase 4）

### Phase 1A：统一 `trusted_gateway` 与 Host Platform 身份底座（仓库：`Morphz/application` & `MorphzCloud`）

- **改动范围**：
  - `application/packages/application/src/{runtime,application,model-settings,runtime-connection,runtime-profile-client}.ts`：拆清 `usesTrustedGateway`（Runtime 协议层）与 `isTeamWorkspace`（多人 `IdentityCenter` 登录），使个人空间同样以 `trusted_gateway` + 双令牌运行，并完整保留 Owner 模型设置与本地免登录体验。
  - `application/apps/desktop/managed-runtime.cjs` & `MorphzCloud/infra/standard-cloud/cell-supervisor.mjs`：注入 `MORPHZ_SERVER_IDENTITY_MODE=trusted-gateway`、`MORPHZ_SERVER_IDENTITY_PROVIDER_ID=morphz-host`、`MORPHZ_SERVER_IDENTITY_SERVICE_TOKEN_ENV=MORPHZ_API_TOKEN` 及独立 Gateway/Operator 双令牌。
  - `runtime.ts` 单向零损升级迁移：支持 `!isTeamWorkspace` 下从无 `identityMode` 单向升级至 `trusted_gateway`，通过 `POST /api/sessions/:session_id/principal` 分页认领全部历史 Session 到 Owner `morphz:owner:<ns16>` Principal（继续保持逆向降级及跨库变更 fail-closed）。
  - `application/packages/platform/src/{schema,store}.ts`：先行落地或与通道迁移同批验证 `principal_identities` 映射账本与查询计划。
- **验收标准**：
  - 既有 Desktop 本地老库与 Cloud Cell 夹具升级后无报错、100% 保留旧对话/记忆/模型配置，且断点中断后重启可幂等续跑认领。
  - 权限校验测试全绿：Gateway Token 调用 `/api/admin/*` 返回 `401/403`；未带 `X-Morphz-Principal` 或伪造他人 Principal 访问他人 Session 返回 `401/403`；`isTeamWorkspace = true` 时非管理员仍不可篡改模型设置。

### Phase 1B：`morphlink` 网关化改造（仓库：`/Users/shafreeck/Codes/morphlink`）

- **改动范围**：
  - `src/paths.rs`：支持 `--data-dir` / `MORPHLINK_HOME` 覆盖，网关模式下关闭 `~/.wechatbot` 与 `~/.config/wecom` 自动发现。
  - `src/login_flow.rs`（新增）及 `src/channels/*.rs` 抽离：结构化 `LoginFlow` 状态机（含微信 `on_qr_url` / `on_verify_code`、飞书自动注册提取 `user_info.open_id` 及 Lark 重定向、企微/钉钉 QR 注册、TG/Discord Token 验证）。
  - `src/backend.rs`：新增 `Backend::Gateway(GatewayBackend)`，不破坏 `MorphzBridge` 与 `AcpBridge` 和现有 CLI 命令。
  - `src/gateway.rs`（新增）及 `src/main.rs`：实现 `morphlink gateway` 本地 Unix Socket / `127.0.0.1` HTTP + SSE 服务（仅复用轻量异步 HTTP/SSE 栈，保持 Rust 二进制体积克制）。
- **验收标准**：
  - `cargo test` 全量通过（含原有 `morphz_bridge`、`hotload`、`wechat_completion_tests` 等全部测试不退化）。
  - 新增本地 mock Host Platform 集成测试：验证 6 通道入站事件经 `Backend::Gateway` 进入 `/v1/events` SSE、`Last-Event-ID` 断线续传、出站流式/typing/final 交付及非交互扫码状态机（mock HTTP）闭环。

### Phase 2：Host Platform 通道路由器与业务 API（仓库：`Morphz/application`）

- **改动范围**：
  - `packages/platform/src/schema.ts` & `store.ts`：落地 v14 迁移（`principal_identities`、`channel_accounts`、`channel_peer_bindings`、`channel_deliveries`、`navigation_heads.channels_revision`）、`verifySchemaObjects` 验证、`ensureChannelConversation`、有界 keyset seek 查询与幂等交付接口。
  - `packages/application/src/channel-gateway-supervisor.ts`：跨 Desktop / `apps/service` 的 `morphlink gateway` 进程托管（按需启动、随机 Token、崩溃退避重启、`MORPHLINK_HOME` 隔离）。
  - `packages/application/src/channel-router.ts`：SSE 消费、`principal_identities` 查表与 6 位配对码认领、群聊/非 Owner 过滤、`message-attachment-service` 入站附件转存、`RuntimeBridge` 带 `X-Morphz-Principal` 提交与后台流式出站派发、重启未决交付恢复。
  - `apps/service/src/http.ts` & `apps/desktop/application-host.ts` / `preload.cjs`：暴露 `/api/platform/channels/*` 与通道事件 SSE 订阅。
- **验收标准**：
  - SQLite 与 PostgreSQL（如启用）实际 `EXPLAIN QUERY PLAN` 验证全部通道/身份/投递查询走索引 Seek，无全表扫描。
  - 单元测试覆盖：0 个账号不拉起 `morphlink` 进程、入站 `external_message_id` 幂等去重、出站 `sequence` 幂等去重、非 Owner 私聊与群聊拦截（不入 Runtime/不创建 Principal）、前端无订阅时后台自动完成 IM 问答闭环、`quarantined` 不重试。

### Phase 3：对话认知应用前端与交互完善（仓库：`Morphz/application/apps/web`）

- **改动范围**：
  - `sidebar-navigation-model.ts`、`PinnedSidebarNav.tsx`、`App.tsx`：接入 `DIALOGUE_SIDEBAR_KEY` 可展开子树与 `+ 接入通道` 主操作（遵守未展开零请求）。
  - 新增 `ChannelOnboardingDialog.tsx`、`ChannelThreadBanner.tsx`：基于 shadcn/ui 原语实现 6 通道扫码（SVG QR + 状态流转 + 微信 PIN 输入）、Token 输入、6 位配对码等待以及通道会话顶栏/发送同步提示/失败重试角标。
- **验收标准**：
  - `npm --prefix application run typecheck` 与 `npm --prefix application run build` 通过。
  - 既有边界守卫测试（`control-role-ownership`、`workspace-navigation-boundary`、`application-navigation-consumption-boundary`、`design-system-governance`）零违规。
  - Playwright E2E 验证：侧栏展开/收起请求计数（收起状态下零 `/channels` 请求、健康空闲零轮询）、扫码流程 mock 端到端绑定、在通道会话中输入发送并显示同步状态、人工接管开关、移出全部左侧栏应用后空状态无缝迁移。

### Phase 4：真机联调、Desktop 打包与 Cloud Cell 集成

- **改动范围**：
  - [Morphz Desktop 打包脚本](file:///Users/shafreeck/Codes/Morphz/application/apps/desktop/managed-runtime.cjs) 同类构建配置纳入 `morphlink` 二进制校验与随包拷贝。
  - **MorphzCloud Cell Runtime 镜像**：[Dockerfile.cell-runtime](file:///Users/shafreeck/Codes/MorphzCloud/infra/standard-cloud/Dockerfile.cell-runtime) 增配 `COPY --chmod=755 bin/morphlink /usr/local/bin/morphlink`（不更改 Cell 对外端口或启动编排核心契约）。
- **验收标准**：
  - 使用你真实微信与飞书账号在本地 Desktop 与 Web 端完成扫码接入、手机发文字/图片问答、电脑端 Morphz 通道页继续发送并同步手机、断网重连与未激活票据降级全流程验收；企微/钉钉/Telegram/Discord 做协议回归验收。

---

## 10. 与「家庭」「会客厅」的边界分工与后续演进

- **「对话」（本文范围 · 书房）** 专注 **我（Owner）↔ 我的 Agent** 的多端对话，因此 V1 默认锁定个人 1v1 通道、禁止外部访客与群聊混入。
- **「家庭」（规划中独立应用 · 起居室）** 面向亲密家庭成员协作与共享家庭上下文，避免把家人归入对外接待的「会客厅」而显得生分，底层使用 `morphz:family:` Principal 命名空间。
- **「会客厅（暂定名）」（规划中独立应用 · 会客厅）** 专注面向朋友、客户与社群的对外分身发布（Discord / 微信 / 飞书等单聊与群聊）、三轴防泄漏规则与外部消息流治理，详见构想草案：[salon-external-agent-channels.md](file:///Users/shafreeck/Codes/Morphz/docs/architecture/salon-external-agent-channels.md)。
- 三款应用在底层严格复用本文第 3–5 节确立的同一套 Host Platform `trusted_gateway` + `principal_identities`（`morphz:owner:` / `morphz:service:` / `morphz:family:` / `morphz:ext:` / `morphz:group:`）+ `morphlink gateway` 基础设施，上层产品界面、认知策略与授权边界完全独立演进。
