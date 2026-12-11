# 原生 Search：工作区与注册来源

`search` 保留原有工作区文本搜索。显式指定 `source` 时，只查询该注册来源，不继承线程的执行节点，也不自动切换到其他来源。

```json
{"query":"function_name","paths":["."]}
```

```json
{"source":"host:exa","query":"故宫博物院 官网 开放时间","limit":5}
```

`search({"help":true})` 返回使用说明和已注册来源，不创建执行 Job。通常不需要 UI 或提示词另列供应商。

公网查询默认返回至多 5 条，硬上限 10 条，每条只带标题、短片段和 `ref`。把 `ref` 原样传给 `read` 可打开原文；搜索结果没有核实原页，也不包含内容版本。首个来源返回一次有界排序结果，不提供稳定的下一页，所以 `coverage` 为 `top_results`，`next` 为 `null`，不声称查遍互联网。限流、上游不可用、格式异常与真实零命中分别返回；Runtime 不自动重跑失去回执的搜索。

## Platform 扩展

可信宿主可以通过 Runtime Builder `search_source` 或私有 Host manifest 的 `search_sources` 注册来源。每项包含独占的 `host:*` 名称、协议版本和已注册的宿主传输名 `transport_tool`。只允许 Runtime 当前执行 Job 使用，它与工作区搜索使用不同的执行能力，不向边缘节点发送公网查询。Desktop 保留本地 IPC，服务端保留既有回调；不新增应用 HTTP 监听。

Platform 在已有 HTTP／Desktop IPC 清单中提供 `host:exa`、`host:firecrawl` 和 `host:deepseek`；注册路由不代表对任何用户启用。用户在「设置 → 网页搜索」为各来源保存自己的 API Key 并单独启用，默认全部关闭。打开设置只读取本人状态，不发出探测请求；保存立即影响此后准入的搜索，不重启或取消已发出的请求。无论开关状态如何，不指定 `source` 的 `search` 都只搜工作区。独立 Runtime 不加载 Platform 清单，不依赖搜索供应商或设置存储。

关闭保留 Key；移除 Key 同时关闭对应来源。找不到凭据、认证失败、欠费或限流都不降级到匿名或其他供应商，不自动重跑，也不伪装成零命中。每次只调用一次 [Exa Search](https://exa.ai/docs/reference/search)、[Firecrawl Search v2](https://docs.firecrawl.dev/api-reference/endpoint/search) 或 [DeepSeek 独立 Search API](https://api-docs.deepseek.com/zh-cn/api/search/)，不用浏览器、不另发抓取或模型请求。返回统一的结果引用；DeepSeek 输入最多 128 个 Unicode 字符，超出会明确提示缩短而不静默截断。

### 设置与凭据的持久契约

- **权威与读取**：Platform 按 `(tenant_id, principal_id, provider)` 保存 `web_search_settings`，由主键精确定位；没有设置记录即关闭。Human Web/Desktop 共用已认证的 Application 读写接口，读取请求只投影本人的三个固定来源及是否可保存 Key。Agent 不能查看或修改这些设置，也不能获得 Key；每次 `search` 由宿主凭当前 Runtime 发起来源验证所属工作范围和原 Human 账号，再精确读取本人所选来源的启用状态。无可验证发起人或账号失效时拒绝。启动与隐藏设置页不读取此配置，页面打开、显式重试或真实调用才读。
- **写入与生命周期**：启停、保存／替换和移除分别是一个有预期修订的 Human 命令。SQLite／PostgreSQL 都在同一事务比较修订、写入状态和记录唯一命令回执；重复提交返回该命令原回执，冲突不覆盖其他设备的修改。回执不含 Key；设置 Key 的命令指纹使用服务端加密密钥派生的 HMAC，不保存 Key 明文或可离线试猜的普通摘要。移除删除当前加密值，历史不保存旧值，备份和数据库日志仍按各部署的保留策略清理。关闭或移除不会撤销供应商签发的 Key。
- **凭据隔离**：AES-256-GCM 密文与启用状态同一行，绑定租户、账号及来源；启动清单、客户端持久化、日志和 Runtime 上下文都不含 Key。单机 SQLite 中心在首次用户保存 Key 时在中心目录生成私有主密钥；PostgreSQL 多 Host 部署由运维通过 `MORPHZ_APP_SEARCH_CREDENTIALS_KEY` 给同一中心的应用进程注入同一份 32 字节十六进制密钥，无该密钥时界面提示该中心不能配置搜索凭据。主密钥需持久保存，轮换或丢失后必须重新保存用户 Key；单机备份应独立保护主密钥。用户 Key 只由 Platform 发给对应的固定 HTTPS 端点，不发原始输入、附件、账号身份或浏览器登录态。
- **迁移与证据**：Platform SQLite／PostgreSQL 从正式的消息通道 v14 升级到网页搜索 v15，仅新增设置表，保留已有通道记录与修订；不回填设置，也不把旧启动环境变量视作用户授权。验证升级及主键查询计划、跨账号/节点隔离、关闭时零出站、Key 不回显、无匿名降级，以及两种客户端调用同一真实设置接口。Runtime 不需要新配置。

内置浏览器仍可用于有用户授权的页面浏览；不把现有个人浏览器授权变成后台搜 Google 的授权。Google 来源可独立接入以后明确获准的渠道。
