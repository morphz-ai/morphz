---
title: HTTP / WebSocket 与 SDK 集成
description: 通过 HTTP/WS 契约、TypeScript 与 Rust SDK 以及宿主工具清单把 Morphz 接入现有系统。
section: guides
order: 45
status: current
updated: 2026-12-07
---

Morphz 既可以作为独立二进制在本地运行，也可以作为常驻服务或进程内库接入任意后端、终端硬件和桌面客户端。同一套认知上下文、多会话并发和权限治理语义在所有接入方式下保持一致。

## 启动服务与鉴权边界

启动内置服务，默认绑定 `http://127.0.0.1:18804`：

```bash
morphz serve
```

- **本机环回开发**：直接访问 `127.0.0.1:18804` 默认免令牌。
- **可信网关部署**：在 `morphz.toml` 中设置 `server.identity.mode = "trusted-gateway"` 后，运行时会读取 `server.identity.service_token_env`（默认 `MORPHZ_API_TOKEN`），并在请求中校验 `Authorization: Bearer ...` 与 `X-Morphz-Principal` 主体标识。
- **非环回地址暴露**：绑定到非环回网卡时必须配置服务访问令牌——默认模式下需要 `MORPHZ_DASHBOARD_TOKEN`，可信网关模式下可由网关服务令牌满足；若同时设置了 `MORPHZ_DASHBOARD_TOKEN` 与网关服务令牌，两者必须使用不同密钥。外层反向代理应提供 TLS 与访问控制。

## 最小 HTTP / WebSocket 接入契约

业务系统接入时遵循“先订阅，再发消息，断线按游标补拉”的顺序，确保事件不丢不错序：

1. 调用 `POST /api/contexts` 创建持久认知上下文（响应顶层返回 `id`，支持跨多会话复用）。
2. 调用 `POST /api/sessions` 通过 `mount.type = "existing_context"` 将当前设备或业务渠道挂载到该认知上下文，获取响应顶层 `id`（即 `session_id`）。
3. 调用 `POST /api/auth/ticket`（请求体 `{"purpose":"ws"}`）换取一次性短效票据，建立 `GET /ws?session_id={session_id}&principal_id=...&ticket=...` 长连接接收实时增量事件（可信网关模式下非管理员订阅必须指定 `session_id`）。
4. 调用 `POST /api/sessions/{session_id}/messages` 异步提交用户输入（请求字段为 `text`，可选 `client_message_id` 与 `dispatch_mode`，立即返回 `202 Accepted`）。
5. 断线重连后通过 `GET /api/sessions/{session_id}/events?after_sequence=...` 按持久事件序号补齐缺口。

```bash
BASE="http://127.0.0.1:18804"
AUTH="Authorization: Bearer ${MORPHZ_API_TOKEN:-}"
JSON="Content-Type: application/json"
WHO="X-Morphz-Principal: user_42"

CTX_ID=$(curl -fsS "$BASE/api/contexts" -H "$AUTH" -H "$JSON" \
  -d '{"title": "Shared Workspace"}' | jq -r .id)

SESSION_ID=$(curl -fsS "$BASE/api/sessions" -H "$AUTH" -H "$JSON" -H "$WHO" \
  -d '{"title":"Device A",
       "mount":{"type":"existing_context","context_id":"'"$CTX_ID"'"}}' \
  | jq -r .id)

TICKET=$(curl -fsS -X POST "$BASE/api/auth/ticket" -H "$AUTH" -H "$JSON" -H "$WHO" \
  -d '{"purpose":"ws"}' | jq -r .ticket)

WS_URL="ws://127.0.0.1:18804/ws?session_id=$SESSION_ID"
WS_URL+="&principal_id=user_42&ticket=$TICKET"
# 先用任意 WebSocket 客户端连接 "$WS_URL" 实时订阅，再发消息
curl -fsS "$BASE/api/sessions/$SESSION_ID/messages" -H "$AUTH" -H "$JSON" -H "$WHO" \
  -d '{"text":"检查当前项目状态并汇总风险",
       "client_message_id":"m-1",
       "dispatch_mode":"parallel"}'

# 初始同步或断线重连后按 after_sequence 补齐事件
curl -fsS "$BASE/api/sessions/$SESSION_ID/events?after_sequence=0" \
  -H "$AUTH" -H "$WHO"
```

## TypeScript SDK

仓库内置的 `sdk/typescript` 包（`@morphz/sdk`，当前以源码工作区包形式提供）封装了主体请求头、认知上下文创建、多会话挂载、一次性 WebSocket 票据换取、异步消息派发、游标分页补拉和审批应答，可直接作为本地工作区依赖引入前端、网关或 Node 服务。

```ts
import { MorphzClient } from "@morphz/sdk";

const client = new MorphzClient({
  baseUrl: "http://127.0.0.1:18804",
  serviceToken: process.env.MORPHZ_API_TOKEN,
});
const principal = { id: "user_42", displayName: "Alice" };

const context = await client.createContext({ title: "Shared Workspace" });
const session = await client.createSession(principal, {
  title: "Device A",
  mount: { type: "existing_context", context_id: context.id },
});

const wsUrl = await client.sessionWebSocketUrl(principal, session.id);
const ws = new WebSocket(wsUrl);

await client.sendMessage(principal, session.id, "同步当前进度并继续执行", "req-001", {
  dispatch_mode: "parallel",
});
const page = await client.sessionEvents(principal, session.id, {
  afterSequence: 0,
});
```

## 进程内 Rust SDK

Rust 桌面应用、服务进程或硬件守护进程可以直接在进程内嵌入 `morphz::sdk::MorphzSdk`，无需经过本地网络转发即可复用同一套存储、事务和调度内核：

```rust
use morphz::memory::{NewCognitiveContext, NewSession, SessionMountKind};
use morphz::sdk::MorphzSdk;

let agent_id = runtime.identity().agent_id.clone();
let sdk = MorphzSdk::new(runtime);
let principal = sdk.default_principal();

let ctx = sdk.create_context(NewCognitiveContext {
    id: "ctx-ops".into(),
    agent_id,
    title: "Shared Workspace".into(),
}).await?;

let session = sdk.create_session(principal.clone(), NewSession {
    id: "sess-device-a".into(),
    agent_id: ctx.agent_id.clone(),
    context_id: ctx.id.clone(),
    parent_session_id: None,
    title: "Local Client".into(),
    mount_kind: SessionMountKind::ExistingContext,
}).await?;

let mut stream = sdk
    .subscribe_session(&principal.principal_id, &session.id, 64)
    .await?;
while let Some(event) = stream.recv().await {
    println!("seq={:?} topic={}", event.sequence, event.topic);
}
```

## 宿主工具扩展清单

当业务系统希望把私有内网接口、数据库查询或专有硬件控制能力暴露给智能体，而又不希望凭证进入认知上下文时，可以通过环境变量 `MORPHZ_HOST_TOOLS_FILE` 指定宿主工具 JSON 清单。运行时会在受控权限与审批流程下，通过本机环回 HTTP 或本地进程间通信（IPC）调用宿主处理器，凭证和内部权限始终留在宿主进程侧。

```bash
export MORPHZ_HOST_TOOLS_FILE="/path/to/host-tools.json"
morphz serve
```

## 下一步

- 阅读[配置文件](/docs/configuration)，查看 `server.identity.mode`、存储与代理配置项；
- 阅读[主体与授权](/docs/principals-and-authority)，理解 `X-Morphz-Principal` 与租约边界；
- 阅读[运维与故障排查](/docs/operations)，了解多实例与公网网关部署检查清单。
