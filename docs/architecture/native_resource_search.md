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

首个来源是 **Exa 的匿名 MCP 搜索**，不是 Google。服务端设置 `MORPHZ_APP_WEB_SEARCH=exa` 后重启对应的 Platform 与 Runtime，使后者加载新清单。不用填搜索 API Key、不用登录 Exa。未开启时不注册、不产生外部请求。Platform 验证本次调用所属的工作范围；只有公开查询词、条数和固定检索说明发给 Exa，不传原始消息、附件、会话身份、浏览器 Cookie 或登录态。

[Exa](https://exa.ai/mcp) 说明免 Key 档有每日免费限额，未在该页面公布具体请求数。[触发限流时返回 429](https://exa.ai/docs/get-started/exa-mcp#troubleshooting)。扩展保留源限流状态和可用的重试时间，不自动连发重试，也不把被限流当作零命中。

内置浏览器仍可用于有用户授权的页面浏览；不把现有个人浏览器授权变成后台搜 Google 的授权。Google 来源可独立接入以后明确获准的渠道。
