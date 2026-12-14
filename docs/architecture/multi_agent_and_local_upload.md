# 一账号多 Agent 切换与本地 Agent 上传上云架构设计

> **状态**：待评审实施（v1.0，2026-12-14）  
> **适用范围**：`Morphz`（桌面端 `apps/desktop`、Web 端 `apps/web`、服务端核心 `packages/application`）与 `MorphzCloud`（Cloudflare 控制面 `apps/control-plane`、Standard Cloud `standard-cloud`、`cell-agent`、镜像运行时 `infra/standard-cloud`）。

---

## 1. 背景、产品原则与商业化闭环

### 1.1 问题陈述

重度用户（包括首批真实用户）普遍具备以下演化路径：
1. 在桌面端本地模式下长期培养了一个主 Agent（例如本地工作区累积了数 GB 的会话历史、认知记忆 `mind_snapshots`、Library 文档、Reader 资料与附件）；
2. 随后开通了 Morphz Cloud，并在云端也使用了一段时间，形成了一个持续演化的云端 Agent；
3. 现在用户希望**随时在手机、浏览器或其他电脑上也能访问自己长期积累的本地 Agent**，同时不丢弃、不意外覆盖已有的云端 Agent。

### 1.2 核心产品原则：显式部署，不做双脑自动合并

Agent 不是静态文件，而是由因果事件流（`events`）、认知时钟、ContextDB 节点与外部渠道触发共同驱动的**有状态活系统**。一旦本地与云端两个实例各自运行过，二者就会产生事实分叉，数据库行级 merge 或隐式 Fast-Forward 既不可靠也会破坏认知一致性。

因此本方案确立两条不可动摇的心智原则：
1. **单 Agent 单宿主（No Split-Brain Sync）**：软件永远不假装本地副本与云端副本会自动双向同步。
2. **显式上传即独立部署（Upload-to-Cloud）**：桌面端「上传本机 Agent 到云端」是一个显式的导出/发布动作。上传完成后，云端实例与本机本地实例**各自独立演化、互不同步**；若用户在上传后继续在本机对话，属于本机副本自己的演化，需要同步到云端时需再次显式覆盖（或另存为新 Agent）。

### 1.3 商业化配额闭环（复用 `quota.maxAgents`）

后端账号体系（[auth-service.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/control-plane/src/cloud/auth-service.ts#L141)）已原生支持每用户的 `quota.maxAgents`。结合内测与多 Agent 上云体验确认，个人云端默认配额设为 **`maxAgents = 2`**（默认允许 2 个云端 Agent，支持扩容）。本设计将其自然串联为三类用户旅程：

| 用户场景 | 触发动作 | 占用配额 | 商业化 / 产品行为 |
| :--- | :--- | :--- | :--- |
| **纯新用户（无本地）** | 首次登录 `morphz.ai` | `1 / 2` | 自动创建 1 个空白云端 Agent，开箱即用 |
| **本地老用户首次开云端** | 首次激活云端，主 Agent 尚为空 | `1 / 2` | 引导「直接导入本机 Agent 作为我的云端 Agent」或「空白开始」，占用首名额 |
| **双持老用户（云端已在使用）** | 在桌面端点击「上传本机 Agent 到云端」 | • 选择「**覆盖**现有云端 Agent」→ 名额不变<br>• 选择「**上传为新 Agent**」→ `used + 1` | 默认配额（`2`）可直接把主力本地 Agent 作为第 2 个云端 Agent 上传保留；若超过当前配额（`usedAgents >= maxAgents`），界面锁定「上传为新 Agent」并引导 **「扩容码兑换 / 联系管理员扩容」**（商业化后接套餐加购），不愿扩容仍可免费走**覆盖路径**（覆盖前云端自动留一份 OSS 回滚快照） |

---

## 2. 一账号多 Agent 数据模型与路由设计

### 2.1 现有实现瓶颈

目前 `MorphzCloud` 在开发者 API（[auth-router.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/control-plane/src/cloud/auth-router.ts#L489-L619) 的 `/v1/me/agents`）已经具备创建和管理多个 `CloudAgentRecord` 的能力，但个人云端工作空间入口（[workspace-router.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/control-plane/src/cloud/workspace-router.ts#L1166-L1573) 与 [auth-service.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/control-plane/src/cloud/auth-service.ts#L2672-L2765)）存在三处硬编码限制：
1. `ensurePersonalWorkspace()` 硬编码个人主 Agent ID 必须为 `u-${ctx.user.githubId}`；
2. `SqlCloudMetadataStore.readPersonalWorkspaceAuthBundle()`（[sql-store.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/control-plane/src/metadata/sql-store.ts#L105-L109)）在单条 SQL CTE 里固定连接 `id = ('u-' || githubId)`；
3. `workspace-router.ts` 所有转发请求固定落到 `u-${ctx.user.githubId}`，未读取路由上下文中指定的 `agentId`。

同时注意 `OFFICIAL_PERSONAL_TENANT_ID`（`"my"`）下存放了**全站所有个人用户的 Agent**。根据仓库约定（严禁读取全表再内存过滤），多 Agent 列表绝不能扫整个 `"my"` 分区。

### 2.2 分区索引与多 Agent 归属模型

保留 `OFFICIAL_PERSONAL_TENANT_ID = "my"` 作为统一个人托管租户（兼容既有 `u-${githubId}`、`cell-ledger` 与联邦路由），为每个用户新增独立的元数据索引分区，实现 `O(limit)` 有界键集查询：

1. **Agent 主记录**（现有不变）：
   - Key：`(tenant = "my", kind = "agent", id = agentId)`，值类型为 `CloudAgentRecord`（含 `ownerUserId: ctx.user.userId`）。
   - 兼容主 Agent：`agentId = u-${githubId}`（`isDefault` 或排序置顶）。
   - 新增/导入的个人 Agent：`agentId = ag_${16位随机hex}`（复用 [service.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/control-plane/src/cloud/service.ts#L349) ID 规则，全球唯一且符合 `[a-z0-9_-]{3,40}` 校验）。
2. **用户个人 Agent 索引记录（新增元数据索引）**：
   - Key：`(tenant = "!pua:" + userId, kind = "user_agent", id = agentId)`（`pua` = Personal User Agent，通过 `SqlCloudMetadataStore.list()` 走 `(tenant, kind, id)` 主键前缀范围扫描，严格只读当前用户的记录）。
   - Value：
     ```ts
     export interface PersonalUserAgentRef {
       userId: string;
       tenantId: "my";
       agentId: string;
       title: string;
       origin: "cloud" | "local_import";
       isDefault: boolean;
       lastImportedAt?: string | null;
       createdAt: string;
       updatedAt: string;
     }
     ```
   - 原子性写入：创建或删除个人 Agent 时，使用 `metadata.commit()` 同一批事务同时更新 `("my", "agent", agentId)`、`("!pua:" + userId, "user_agent", agentId)` 与全局索引，并用 CAS 断言保证 `count <= quota.maxAgents`。
   - **存量回填（Lazy Backfill）**：当已登录老用户首次调用多 Agent 列表或导入接口且 `"!pua:" + userId` 为空、但 `("my", "agent", "u-" + githubId)` 存在时，自动为该主 Agent 补写一条 `PersonalUserAgentRef`（单点读 + 幂等写入，无全表扫描）。

### 2.3 个人多 Agent 控制面 API

在 [workspace-router.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/control-plane/src/cloud/workspace-router.ts) 的个人认证域下新增/扩展接口：

- `GET /api/cloud/account`：继续返回默认 `workspaceAgentId`（向后兼容），额外返回：
  - `quota: { maxAgents, usedAgents, maxSandboxes, sandboxEnabled, allowedSandboxInstanceTypes }`
  - `activeAgentId`: 默认或首个活跃 Agent ID
- `GET /api/cloud/agents?limit=20&cursor=...`：
  - 基于 `!pua:${userId}` 做 bounded keyset 分页查询（单页上限 `50`），批量点读 `("my", "agent", id)` 并联查活跃/休眠状态与沙盒状态，返回 `{ agents, quota, nextCursor }`。
- `POST /api/cloud/agents`：创建一个新的空白云端 Agent（校验 `usedAgents < maxAgents`，否则返回 `403 agent_quota_exceeded`）。
- `PATCH /api/cloud/agents/:agentId`：校验 `ownerUserId === ctx.user.userId` 后修改标题或设为默认入口。
- `DELETE /api/cloud/agents/:agentId`：校验所有权后执行软删与 Cell/Sandbox 回收（禁止误删账号唯一的默认主 Agent，除非保留至少 1 个或显式确认）。

### 2.4 工作区路由与多端切换机制

需要同时打通 **Web 浏览器多标签页访问** 与 **桌面端 `RemoteApplicationConnection` 访问**：

```mermaid
flowchart LR
  Web["Web UI (morphz.ai)"] -->|"路径路由 /a/<agentId>/..."| EdgeWorker["Cloudflare Worker / workspace-router"]
  Desktop["Morphz Desktop"] -->|"请求头 X-Morphz-Agent-Id: <agentId>"| EdgeWorker
  EdgeWorker -->|"校验 ownerUserId === ctx.user.userId"| AgentResolver["解析目标 AgentIdentity (my, agentId)"]
  AgentResolver -->|"Direct-to-Cell Meta (含 agentId + ticket)"| SGControl["新加坡 Standard Cloud Control Plane"]
  AgentResolver -->|"Fallback 联邦代理"| SGControl
  SGControl -->|"Docker Cell 容器"| TargetCell["morphz-cell-<hash(my, agentId)>"]
```

1. **Web 端路由（`morphz.ai`）**：
   - 支持路径前缀 `/a/<agentId>/...`（例如 `https://morphz.ai/a/ag_9f2a1b3c4d/`），同时保留根路径 `/` 指向用户的默认主 Agent（`isDefault === true` 或 `u-${githubId}`）。
   - `workspace-router.ts` 解析顺序：路径前缀 `/a/:agentId/...` → 请求头 `X-Morphz-Agent-Id` → 默认 `u-${githubId}`。
   - **关键点**：当命中 `/a/:agentId/...` 时，`workspace-router.ts` 剥离 `/a/:agentId` 前缀后再转发给上游容器的 `/api/...` 或静态资源服务，同时在注入 HTML 的 `<meta>`（`injectDirectCellMetaHtml`）和前端 base path 上保留 `/a/:agentId` 上下文（前端 API client 与 Direct-to-Cell bridge 统一带 `X-Morphz-Agent-Id` 或基于前缀路由，确保浏览器多开两个标签页分别连两个 Agent 时**完全不串会话**）。
2. **Direct-to-Cell 加速链路**：
   - `createDirectCellBridge({ identity, agent, user })`（[workspace-router.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/control-plane/src/cloud/workspace-router.ts#L42)）本身已经将 `identity`（含具体 `agentId`）编码进票据，`standard-cloud/server.ts` 验签后直接路由到对应 Cell。
   - 仅需在 `DirectCellMeta`（`<meta name="morphz-direct-cell">`）中显式带上 `agentId`，前端客户端校验当前目标 `agentId` 一致后才启用直连。
3. **桌面端多 Agent 切换与 Edge 隔离（`apps/desktop`）**：
   - [cloud-session.cjs](file:///Users/shafreeck/Codes/Morphz/application/apps/desktop/cloud-session.cjs) 的 `desktop-cloud.json`（`schemaVersion: 2` 向下兼容）在每个账号条目下新增：
     - `activeAgentId?: string | null`（未设置时默认 `account.workspaceAgentId`）；
     - `edgeByAgent?: Record<string, EdgeConfig>`（或沿用 `edge` 作为默认 + per-agent 覆盖）。
   - [remote-host.ts](file:///Users/shafreeck/Codes/Morphz/application/apps/desktop/remote-host.ts) 与 `createRemoteConnection` 发送给 `workspaceOrigin` 的全部请求（包含 `/api/cloud/edge/nodes`、`/api/cloud/sandbox`、`/api/platform/*`、SSE/WS）自动注入 `X-Morphz-Agent-Id: <activeAgentId>`（若选的是默认 `u-${githubId}` 可省略，保持旧服务器完全兼容）。
   - **Edge 节点凭据天然隔离**：[cloud-edge-manager.cjs](file:///Users/shafreeck/Codes/Morphz/application/apps/desktop/cloud-edge-manager.cjs#L328-L334) 已经使用 `_scopedCredentialPath(workspaceOrigin, workspaceAgentId)` 生成 `~/.morphz/edge/desktop-${sha256(origin|agentId)}.json`。只要把传入的 `workspaceAgentId` 从 `account.workspaceAgentId` 改为当前激活的 `activeAgentId`，同一台 Mac 切换不同云端 Agent 时就会自动使用各自的节点凭据与 Cloud Cell 配对，互不顶掉彼此的设备锁。

---

## 3. 本地 Agent 打包规范与清洗清单（`morphz-local-agent-bundle/1`）

以本机实测开发配置 `/Users/shafreeck/Library/Application Support/MorphzWork-development/`（标准安装为 `Morphz/`）为例，整体目录超过 **50 GB**，但其中 `backups/`（22 GB + 15 GB + 930 MB）、`bin/`（7 GB）、`before-writing-context-*`（2.6 GB）及桌面端工作区文件夹 `workspace/`（5.6 GB）均属于本地运行环境或冗余历史备份。

按**严格白名单**提取本地 Agent 的全部记忆、对话、文档、附件与工具绑定后，真实数据体积约 **3.88 GB**（`runtime.sqlite` 3.3 GB + WAL 47 MB、`reader.sqlite` 358 MB、`workspace.sqlite` 60 MB、`reader-originals` 51 MB、`message-attachments` 44 MB、`objects.sqlite` 6.5 MB、`platform.sqlite` 2.5 MB、`objects-images` 2.3 MB、`script-studio.sqlite` 520 KB），经流式 `gzip` / `zstd` 压缩后预计在 **600 MB – 950 MB** 之间。

### 3.1 显式白名单映射表

| 来源（本地桌面端数据目录 `dataDir`） | 目标（云端 Cell `/cell-data`） | 包含规则与导出方式 | 必含 / 可选 |
| :--- | :--- | :--- | :--- |
| `runtime/runtime.sqlite` | `/cell-data/runtime/runtime.sqlite` | 通过 SQLite Online Backup API 导出自包含单库（自动合并 WAL），随后对临时副本执行清洗 | 必含 |
| `runtime/morphz.toml` | `/cell-data/runtime/morphz.toml` | 读取后剥离本机路径配置，仅保留通用偏好（如 `response_annotations`） | 可选 |
| `runtime/models.toml`、`managed-secrets.json`、`.env` | `/cell-data/runtime/...` | 当用户勾选「同时迁移模型配置与密钥」（默认开启）时打包；取消勾选则跳过 | 用户可选（默认开） |
| `center/platform.sqlite` | `/cell-data/app/platform.sqlite` | 复用 [center-backup.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/center-backup.ts#L730) 的 `backup(db, target)` 在线热备，并在临时副本上清洗渠道账号状态 | 必含 |
| `center/workspace.sqlite` | `/cell-data/app/workspace.sqlite` | 在线热备（`node:sqlite` `backup()`） | 必含 |
| `center/reader.sqlite` | `/cell-data/app/reader.sqlite` | 在线热备 | 存在即含 |
| `center/objects.sqlite` | `/cell-data/app/objects.sqlite` | 在线热备 | 存在即含 |
| `center/script-studio.sqlite` | `/cell-data/app/script-studio.sqlite` | 在线热备 | 存在即含 |
| `center/application-instances.json`、`center/host-tools.json` | `/cell-data/app/...` | 复制有效白名单 JSON（排除 `host-tools-desktop.json`） | 存在即含 |
| `center/message-attachments/`、`reader-originals/`、`objects-images/`、`profile-avatars/`、`ui-packages/` | `/cell-data/app/<subdir>/` | 复用 [center-backup.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/center-backup.ts#L743-L754) 的 `ManagedArtifactStore.backupTo()` 做一致性导出 | 存在即含 |
| `center/morphlink/` | `/cell-data/app/morphlink/` | **默认不迁移**（避免云端与本机同时抢连同一个微信/飞书/Discord/Telegram 机器人）；仅当用户显式勾选且接受告警时包含 | 用户可选（默认关） |
| 提取自 `center/runtime.json` 的身份元数据 | `/cell-data/import-meta.json` | 记录 `namespace`（UUID）、`identityMode`、`sourceSchemaVersion`、`sourcePlatform`、`manifestVersion` | 必含 |

**严格排除黑名单（永不打包）**：
- `**/backups/**`、`**/before-*/**`、`*.bak`、`*.before-*`、`*.log`、`*-wal`、`*-shm`、`*-journal`
- `bin/`、`runtime/bin/`、`runtime/edge/`、`runtime/edge-artifacts/`、`desktop/`
- `center/reader-ocr-models/`、`center/browser.sqlite`、`center/host-tools-desktop.json`、`center/local-edge-relay.json`、`center/managed-runtime.json`、`center/runtime.sqlite`（空占位文件）
- 本地用户的桌面磁盘文件目录 `workspace/`（体量不可控且属于本地文件系统；上传后用户可通过将本机接入为 Cloud Edge 节点来继续让云端 Agent 读写本机文件夹）。

### 3.2 关键运行时身份对齐与兼容保障（极易踩坑，必须处理）

结合本次对本机桌面端数据库与新加坡线上 Cell 容器的字段实测比对，导入包在云端能否直接打开历史对话、Library 和任务，取决于以下 4 项硬保障：

1. **保留原 `runtime.json.namespace`（最关键）**
   - 实测 [runtime.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/runtime.ts#L4461-L4471) 中，`application` 使用 `mw-context-${namespace}`（以及 `morphz-context-${namespace}-${hash}`）拼接 `Runtime` 上下文 ID，并用 `deriveRuntimePrincipalId(namespace, access.principalId)`（`L3468`）派生与 `session_principal_bindings`、`events` 校验强绑定的 Runtime Principal ID（例如本地库中实际的 `morphz:owner:7e23385b347b7e40`）。
   - 而目前云端容器启动器 [cell-supervisor.mjs](file:///Users/shafreeck/Codes/MorphzCloud/infra/standard-cloud/cell-supervisor.mjs#L27-L38) 每次启动都会依据 `MORPHZ_CELL_NAMESPACE` 覆写 `/cell-data/app/runtime.json`。
   - **改造要求**：
     - 导入流程把原始 `namespace` 写入 `/cell-data/import-meta.json` 与 `/cell-data/app/runtime.json`；
     - 在 Standard Cloud 账本 `StandardCloudCellLedger` 的 Cell 记录中持久化 `cellNamespace`（或 `importMeta.namespace`），确保容器重建、休眠唤醒或跨节点调度时 `MORPHZ_CELL_NAMESPACE` 始终保持为原 `namespace`；
     - `cell-supervisor.mjs` 启动时仅重写容器内网的 `url`/`token`/`operatorToken`，若已存在合法 `import-meta.json` 或传入了持久化的 `MORPHZ_CELL_NAMESPACE`，严禁替换成新随机 UUID。
2. **Owner Principal 对齐（让云端沙盒和本机 Edge 立即可用）**
   - 本地桌面端采用 `trusted_gateway` 模式（`morphz:owner:<16hex>`），而空白云端 Cell 默认 `MORPHZ_PRINCIPAL_ID=host-local-operator`。
   - **改造要求**：打包时从本地 `platform.sqlite` 的 `principal_identities`（`subject_kind = 'owner'`）读取 `runtime_principal_id` 写入 `import-meta.json`。`cell-supervisor.mjs` 读取该值（或控制面通过环境变量 `MORPHZ_PRINCIPAL_ID` 注入），使导入后的云端 Cell 启动即以同一 Owner Principal 注册新 Edge 节点与 Cloud Sandbox 权限，无需修改历史事件流里的任何一个 `principal_id`。
3. **本机旧执行目标 & `execution_nodes` 清洗（对临时副本执行，绝不碰原本地库）**
   - 将临时副本 `runtime.sqlite` 中历史 `execution_nodes`（原 Mac Edge 设备与旧 Browser Edge）统一设为 `status = 'revoked'`，将历史 Mac 路径的 `execution_targets`（如 `kind = 'in_process_local'` 且 `workspace_root` 指向 macOS 路径、`kind = 'managed_ssh'` 指向 `.local` 局域网机器）标记为 `status = 'offline'`，保留其 `id` 行避免历史任务外键查询报错；容器启动后由云端 Runtime 自动重新登记自己的 `/cell-data/runtime/workspace` 默认执行目标与 Cloud Sandbox。
4. **`morphz_session_io_guard` 与 Schema 版本预检**
   - 打包阶段在桌面端执行只读预检：校验所有导出 SQLite 库的 `PRAGMA integrity_check` 与 `morphz_session_io_guard` 表清单完整性（避免类似 Guard 漂移问题被带进云端）。
   - 记录本地 `runtime.sqlite` 与 `platform.sqlite` 的最高版本（如 `schema_migrations` 最大值、`platform_schema_version`），传给控制面 `prepare` 接口；若本地开发构建的数据库版本高于线上 Cell 镜像支持版本（例如未来本地跑过未发布的新迁移），在上传开始前直接拦截并提示明确原因，避免传完几 GB 数据后容器无法启动。
   - **IM 渠道防抢连清洗**：若用户未显式勾选迁移 `morphlink/` 凭据，打包器在临时副本的 `platform.sqlite` 中将 `channel_accounts` 置为停用/待重新扫码状态，并在向导页提醒“已自动暂停原微信/飞书等通道，避免本机与云端抢占消息”。

---

## 4. GB 级大包 OSS 分片直传与无 OOM 导入流水线

### 4.1 为什么必须走客户端 OSS Multipart 直传 + 流式解密

1. **绕开 Cloudflare 代理上限**：Cloudflare 免费/标准代理单次 HTTP 请求体上限为 `100 MB`，且单路经代理中转上行极慢；而实测桌面端压缩后包体在 `600 MB – 950 MB`（重度用户可达 `1–3 GB`），必须由控制面签发**阿里云 OSS 临时预签名 Multipart Upload URL**，让桌面端（Electron 主进程）直接并发分片直传至新加坡 OSS。
2. **解决 `MorphzCloud` 现有快照层的整包读入内存（OOM）隐患**：
   - 现有 [snapshot-archive.ts](file:///Users/shafreeck/Codes/MorphzCloud/packages/standard-cloud-core/src/snapshot-archive.ts#L448-L484) 与 [object-storage.ts](file:///Users/shafreeck/Codes/MorphzCloud/packages/standard-cloud-core/src/object-storage.ts#L127-L168) 采用 `readFile()` / `transformToByteArray()` 将整个快照一次性读入 Node `Buffer` 后加密/解压缩。
   - 新加坡当前 ECS 内存仅 `8 GiB`（已跑着 Control Plane、Postgres、Cell Agent、多个 Cell 与 Sandbox）。如果导入 1 GB 压缩包或 3.9 GB 解压数据仍走全内存 Buffer，Node 进程（`cell-agent`）极易 OOM 被杀！
   - 因此**必须升级为全链路磁盘/流式管线**（Stream Pipeline），将导入和快照还原的峰值内存控制在 `< 64 MB`。

### 4.2 端到端三段式协议与状态机

```mermaid
sequenceDiagram
  participant Desktop as Morphz 桌面端
  participant CF as Cloudflare Worker (morphz.ai)
  participant SGCP as 新加坡 Control Plane
  participant OSS as 新加坡 OSS (morphz-cloud-sg-cells)
  participant CA as 新加坡 Cell Agent

  Desktop->>Desktop: 1. 在线热备至临时 Staging + 清洗 + 预检版本
  Desktop->>Desktop: 2. 流式打包 bundle.tar.gz 并分片计算 SHA-256
  Desktop->>CF: POST /api/cloud/agents/import/prepare (mode, sizeBytes, schemaMeta)
  CF->>CF: 校验登录、配额(create)或归属权(overwrite)
  CF->>SGCP: POST /_federated/cell/import/prepare
  SGCP->>CA: 检查宿主机可用磁盘 >= 2.5x bundle + 10GB
  SGCP->>OSS: CreateMultipartUpload(imports/<tenant>/<importId>/bundle.tar.gz)
  SGCP-->>Desktop: 返回 importId, uploadId, presignedPartUrls[]
  loop 并发分片直传 (16-32 MB / 片, 支持断点重试)
    Desktop->>OSS: PUT partUrl (直传新加坡 OSS, 绕开 Cloudflare)
  end
  Desktop->>CF: POST /api/cloud/agents/import/:importId/commit (partsETags, bundleSha256)
  CF->>SGCP: POST /_federated/cell/import/commit
  SGCP-->>Desktop: HTTP 202 Accepted (异步任务已接管)
  SGCP->>CA: 异步执行: 校验 -> 备份旧Cell(若overwrite) -> 流式解包替换 -> 启动验证
  loop 轮询 / SSE 进度展示
    Desktop->>CF: GET /api/cloud/agents/import/:importId
    CF->>SGCP: 查询导入任务状态机
    SGCP-->>Desktop: stage (backing_up -> extracting -> starting -> ready)
  end
```

### 4.3 控制面与核心组件改造细则

1. **三段式 API（`workspace-router.ts` + `standard-cloud/server.ts`）**：
   - `POST /api/cloud/agents/import/prepare`：
     - 参数：`{ mode: "create" | "overwrite", targetAgentId?: string, title?: string, expectedBundleSizeBytes: number, bundleSha256: string, schemaInfo: { runtimeMaxMigration, platformSchemaVersion, namespace } }`。
     - 校验：
       - `create` 模式：严格执行 `authService.assertCanCreateAgent(ctx)`（若超过 `maxAgents` 返回 `403 agent_quota_exceeded` + 引导扩容载荷）。**注意**：此时仅预留 `import_jobs` 记录，直到 `commit` 校验包通过后才真正扣减/创建 `CloudAgentRecord`，失败不白占名额。
       - `overwrite` 模式：校验 `targetAgentId` 属于 `ctx.user.userId`，并禁止覆盖正在被管理员锁定的系统节点。
       - 版本 & 磁盘护栏：校验 `schemaInfo` 兼容当前 `runtimeImage`；转发到目标地区 `standard-cloud` 创建 OSS Multipart Upload，若宿主机可用磁盘 `< max(expectedBundleSizeBytes * 2.5, 5GB) + 10GB` 直接拒绝并返回清晰容量提示。
   - `POST /api/cloud/agents/import/:importId/commit`：
     - 完成 OSS `CompleteMultipartUpload`，对已上传对象执行流式 `HeadObject` + 分块校验，随后创建异步后台任务（记录在 `standard_cloud.cell_import_jobs` 表），立刻返回 `202`，避免浏览器/Cloudflare 长连接超时。
   - `GET /api/cloud/agents/import/:importId`：
     - 返回精确阶段与百分比：`uploading` → `verifying` → `backing_up_target` → `importing` → `starting` → `ready` / `failed`（含结构化错误信息与自动回滚标记）。
   - `POST /api/cloud/agents/import/:importId/abort`：取消上传并触发 `AbortMultipartUpload` + 删除 OSS 临时分片。

2. **流式无 OOM 存储与还原（`MorphzCloud/packages/standard-cloud-core`）**：
   - [object-storage.ts](file:///Users/shafreeck/Codes/MorphzCloud/packages/standard-cloud-core/src/object-storage.ts)：扩展 `ObjectStorage` 接口支持流式接口 `putObjectStream` / `getObjectStream` / `createMultipartUpload` / `presignUploadPart` / `completeMultipartUpload` / `abortMultipartUpload`（使用 `@aws-sdk/lib-storage` 与 `@aws-sdk/s3-request-presigner`，关闭 AWS SDK 默认额外 checksum header 以保持阿里云 OSS SigV4 兼容）。
   - [snapshot-archive.ts](file:///Users/shafreeck/Codes/MorphzCloud/packages/standard-cloud-core/src/snapshot-archive.ts)：
     - 实现 `verifySafeTarGzStream(readable)`：基于已有 `TarByteCursor` 状态机直接流式读取（边解 `gunzip` 边逐头校验：禁止 symlink `2`/hardlink `1`/设备文件/绝对路径/`..`/GNU LongLink，并强制累计解压字节与总文件数上限防解压炸弹）；
     - 新增分块流式加密信封 `MZCS v2`（例如每 `4 MiB` 一帧独立 `AES-256-GCM`，AAD 绑定 `(tenantId, agentId, kind, stateRevision, chunkIndex, isFinal)` 防截断/重排），同时 `decryptStream` 向下兼容既有 `MZCS v1` 单块文件（`getObject` 流式读出）。这样后续哪怕是对 4 GB 的大 Cell 做 `park` / RPO 快照和唤醒还原，内存也恒定低于 `64 MB`。

3. **Cell Agent 原子导入与失败回滚（`MorphzCloud/apps/cell-agent/src/cell-manager.ts`）**：
   - 为 `CellManager` 新增 `importCellArchive(req)`：
     1. 申请目标 Cell 的独占租约 Fence（或为新建 Agent 初始化 Ledger `stateRevision = 1`）。
     2. **如果是覆盖模式且目标已有数据**：先停止该容器，将当前 `/cell-data` 打包上传为 `kind = "pre-overwrite"` 备份快照写入 `agent_cell_snapshots` 历史表（允许用户事后从后台恢复）。
     3. 从 OSS `imports/...` 流式拉取用户上传包至隔离临时目录 `.morphz-import-stage-<uuid>`，执行 `verifySafeTarGzStream` 安全校验 → 流式解压至临时目录，校验核心文件（`runtime/runtime.sqlite`、`app/platform.sqlite`、`import-meta.json`）存在且未损坏。
     4. 将原 `dataSubdir` 重命名为 `.morphz-import-bak-<uuid>`，原子 `rename` 切换新数据目录。
     5. 持久化 `cellNamespace` 与 `ownerPrincipalId` 后启动 Docker Cell 容器，等待 `/api/health` 与 `/api/admin/status` 均返回 `200`。
     6. **若启动或健康检查失败**：自动销毁失败容器并把 `.morphz-import-bak-<uuid>` 原子还原回去，任务标 `failed`，确保老云端 Agent 毫发无损。
     7. **若成功**：立即打一次初始云端加密快照并推进 `stateRevision`，清理本地旧备份与 OSS 临时导入对象（OSS 目录另配 24h Lifecycle 自动兜底过期）。

4. **大体积 Cell 的 RPO 备份自适应优化（重要运维保护）**：
   - [cell-manager.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/cell-agent/src/cell-manager.ts#L343-L351) 目前对每个活跃容器每 **5 分钟**做一次全量 `checkpointRunningCell()`（包含 `sqlite3 .backup` + `tar -czf` + 上传 OSS）。对于 3.88 GB 的导入 Agent，每 5 分钟全量拷 3.88 GB 会持续打满磁盘 I/O 与带宽。
   - **优化**：记录各 SQLite WAL/文件最新变更指纹（`mtimeMs` + `size`），**无新写入时直接跳过当轮 RPO 备份**；对体积超过 `1 GB` 的 Cell 自动将定时全量 RPO 间隔放宽至 `30 分钟`（主动停机/休眠 `parkCell` 仍保证立刻全量落盘）。

---

## 5. 前端与桌面端交互设计

### 5.1 顶栏 / 设置页「我的 Agents」统一管理与切换

- **Web 端（`apps/web`）与桌面端云端模式通用**：
  - 仅 1 个 Agent 时保持现有极简顶栏不添乱，仅在账号/设置菜单提供管理入口；一旦账号下拥有 **≥ 2 个 Agent**，顶栏工作区标识旁展示轻量级 **Agent 切换器**（显示名称、来源标签「云端创建 / 本地导入」、在线/休眠状态）。
  - Web 端切换 Agent 时直接跳转 `/a/<agentId>/`（天然支持多标签页并行使用不同 Agent）；桌面端切换时调用新增 IPC `cloud:switch-agent`，同步切换 `RemoteApplicationConnection` 的 `X-Morphz-Agent-Id`、刷新界面并触发 `cloudEdgeManager.reconcile()` 自动切换对应 Edge 凭据。
  - 节点详情弹窗与 Cloud Workspace 设置页展示各 Agent 配额（如 `已使用 1 / 1` 或 `2 / 2`）、重命名、删除，以及「在另一个标签页打开」按钮。

### 5.2 桌面端「上传本机 Agent 到云端」向导流程

入口放在两处（仅桌面端可用，直接复用本机 IPC 访问本地文件，不通过浏览器上传数 GB 文件夹）：
1. 本地模式下：「设置 → 本机数据与云端」或「切换到云端」菜单中的 **「上传本机 Agent 到云端」**；
2. 首次开通云端、检测到本机存在历史本地数据时：欢迎页给出可选卡片 **「把本地 Agent 直接带上云」**（占默认第 1 名额）或「创建全新空白云端 Agent」。

**4 步极简向导**：
- **Step 1 · 本地数据预检**：后台静默扫描白名单各库与附件体积，直接展示给用户（例如：`历史对话与记忆 3.3 GB、文档与资料 410 MB、附件 47 MB · 预计压缩上传约 750 MB`），同时校验本地库健康度与 Schema 兼容性。
- **Step 2 · 选择目标方式**：
  - **选项 A · 作为新的云端 Agent 上传（推荐双持用户）**：
    - 输入云端显示名称（默认 `本机 Mac 迁移 (mbp-m4pro)`）；
    - 若当前 `usedAgents < maxAgents`（例如首次导入或已扩容到 `2+`）：直接可选；
    - 若配额已满（`usedAgents >= maxAgents`）：清晰显示「当前云端 Agent 名额已满，扩容额外名额即可同时保留更多独立 Agent」+ **「扩容码兑换 / 联系管理员扩容」**引导入口（商业化后接套餐加购）。
  - **选项 B · 覆盖现有云端 Agent（免费）**：
    - 从下拉选择要覆盖的目标云端 Agent，二次确认框明确告知「原云端数据将被替换（后台会自动保留一份加密备份以防误操作）」。
- **Step 3 · 安全与隐私可选项**：
  - `[x]` 同时迁移本机模型配置与 API Key（默认勾选，避免迁上云后还要重配模型；不需要时可取消）；
  - `[ ]` 同时迁移第三方渠道（微信/飞书/Discord/Telegram）配置（默认不勾选；勾选时弹出醒目的**防抢连警告**：“云端与本机若同时在线运行同一个机器人凭证，会互相顶掉会话与消息连接，迁完后如需在云端接管，请停止本机该渠道或切为仅用云端”）。
- **Step 4 · 打包、直传与启动进度**：
  - 单屏分阶段实时进度条：`① 制作一致性快照 (sqlite backup) → ② 压缩并直传云端存储 (进度 % / MB/s / 预计剩余) → ③ 云端重建与启动验证 → 完成`；支持中途取消与分片断点续传。
  - **完成页明确提示**：「**已上线！此刻起本机与云端各自独立运行，后续对话不会自动同步**」，提供主按钮「立即切换到这个云端 Agent」。

---

## 6. 安全、性能与边界检查清单

1. **权限与租户隔离**：所有 `/api/cloud/agents*` 与 `/api/cloud/agents/import*` 接口严格校验登录态与 `agent.ownerUserId === ctx.user.userId`；绝不信任客户端传来的 `tenantId` 或目标容器内路径。
2. **归档防注入与解压炸弹防护**：`verifySafeTarGzStream` 强制拒绝 symlink、hardlink、特殊设备节点、绝对路径与 `..` 穿越，强制校验解压总文件数上限与总解压字节上限（防止恶意伪造大 `sizeBytes` 撑爆宿主机磁盘）。
3. **本机零污染**：桌面端整个打包与清洗过程（离线化旧 Edge target、停用 channel accounts）**全部在系统临时 Staging 目录的副本当中完成**，自始至终只以只读 / Online Backup API 读取用户的源 `runtime.sqlite` 与 `center/*.sqlite`，绝不修改用户本机当前本地 Agent 的任何数据。
4. **OOM 与磁盘保护**：云端导入流与新快照读写全程走流式管线，峰值内存 `< 64 MB`；宿主机预留至少 `10 GB` 安全余量才允许接包，防止打满系统盘拖垮在线容器；OSS `imports/` 临时分片目录配置 24h 自动生命周期清理。
5. **有界查询原则**：严格遵循仓库 `AGENTS.md` 规范——`GET /api/cloud/agents` 通过 `!pua:${userId}` 索引前缀实现键集分页，`agent_cell_snapshots` 使用既有 `(tenant_id, agent_id, created_at_ms DESC, snapshot_id DESC)` 索引查询。

---

## 7. 分阶段实施路线与验收清单

### Phase 1：`MorphzCloud` 基础流式快照与多 Agent 索引（预计最优先）
- **改动核心文件**：
  - [object-storage.ts](file:///Users/shafreeck/Codes/MorphzCloud/packages/standard-cloud-core/src/object-storage.ts)：新增 Multipart Presign & Stream 接口。
  - [snapshot-archive.ts](file:///Users/shafreeck/Codes/MorphzCloud/packages/standard-cloud-core/src/snapshot-archive.ts)：新增 `verifySafeTarGzStream` 与流式分块 `MZCS v2` 加解密（兼容 v1）。
  - [auth-service.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/control-plane/src/cloud/auth-service.ts)、[service.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/control-plane/src/cloud/service.ts)、[workspace-router.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/control-plane/src/cloud/workspace-router.ts)：实现 `!pua:${userId}` 索引、`/api/cloud/agents*` CRUD、`/a/:agentId/` 与 `X-Morphz-Agent-Id` 路由解析、`createDirectCellBridge` 多 Agent 支持。
- **验收**：单测验证多 Agent 创建/配额拦截/跨用户越权拒绝（403）/有界分页；Mock S3 验证 500 MB+ 流式解包解密内存 `< 64 MB` 与 symlink 拒绝。

### Phase 2：`standard-cloud`、`cell-agent` 与容器 Supervisor 导入管道
- **改动核心文件**：
  - [cell-supervisor.mjs](file:///Users/shafreeck/Codes/MorphzCloud/infra/standard-cloud/cell-supervisor.mjs)：保留导入包 `runtime.json.namespace` 与对齐 `MORPHZ_PRINCIPAL_ID`。
  - [cell-ledger.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/control-plane/src/standard-cloud/cell-ledger.ts)、[server.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/control-plane/src/standard-cloud/server.ts)、[bridge.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/control-plane/src/standard-cloud/bridge.ts)：持久化 `cellNamespace` 与 `cell_import_jobs` 状态机，暴露 `/_federated/cell/import/*`。
  - [cell-manager.ts](file:///Users/shafreeck/Codes/MorphzCloud/apps/cell-agent/src/cell-manager.ts)：实现 `importCellArchive`（含覆盖前 `pre-overwrite` 快照备份、失败自动回滚）、磁盘护栏与 RPO 自适应跳过/降频。
- **验收**：使用本机模拟导入包验证新建导入、覆盖导入（含故意触发健康检查失败的自动回滚测试）。

### Phase 3：`Morphz` 桌面端打包上传器与全端多 Agent 切换 UI
- **改动核心文件**：
  - 新增桌面端打包上传模块 `application/apps/desktop/local-agent-exporter.cjs`（复用 [center-backup.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/center-backup.ts) 热备逻辑，执行副本清洗、流式打包、OSS 并发分片直传、进度推送与取消）。
  - [cloud-session.cjs](file:///Users/shafreeck/Codes/Morphz/application/apps/desktop/cloud-session.cjs)、[cloud-edge-manager.cjs](file:///Users/shafreeck/Codes/Morphz/application/apps/desktop/cloud-edge-manager.cjs)、[main.cjs](file:///Users/shafreeck/Codes/Morphz/application/apps/desktop/main.cjs)、[preload.cjs](file:///Users/shafreeck/Codes/Morphz/application/apps/desktop/preload.cjs)、[remote-host.ts](file:///Users/shafreeck/Codes/Morphz/application/apps/desktop/remote-host.ts)：支持 `activeAgentId` 持久化、`X-Morphz-Agent-Id` 透传、按 Agent 隔离的 Edge 节点管理。
  - [CloudWorkspaceSettings.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/CloudWorkspaceSettings.tsx) 及顶栏切换组件：多 Agent 切换器、配额提示与「上传本机 Agent 到云端」4 步向导。
- **验收**：Electron 测试验证导出包不包含 `backups/` / `bin/` / `browser.sqlite` / 原本地 `morphlink/`（默认关），原本地库零变更，双 Agent 切换后 Edge 节点各自在线不串台。

### Phase 4：上线发布与真实账号端到端验证
1. 构建并更新 Cloudflare Worker（`morphz-cloud-api`）与新加坡 ECS（`control-plane`、`cell-agent`、`morphz-standard-cell-runtime:prod` 镜像），发布新版桌面端代码。
2. 将首批测试账号（`u-418483`）配额 `maxAgents` 从 `1` 调整为 `2`（或在配额提示流程验证扩容链路）。
3. 在 `mbp-m4pro.local` 上直接点击 **「上传本机 Agent 到云端 → 上传为新的云端 Agent」**，实测将本地约 `3.88 GB`（压缩后 < 1 GB）的主力 Agent 上传至新加坡 ECS 成为第 2 个云端 Agent：
   - 校验原云端 Agent（`u-418483`）历史、任务、3 个运行中沙盒毫发无损；
   - 校验新云端 Agent 完整保留所有本地历史对话、Library 文档、Reader 资料与图片附件，且切换后可在 Web 端、手机端正常打开并挂载本机 Mac 作为 Edge 执行节点。
