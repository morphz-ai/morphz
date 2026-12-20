# Cognitive Notes SDK v1.1 Reference Example

这是一个面向第三方认知应用开发者的 **Morphz SDK v1.1** 最小完整参考实现（区别于保持 frozen v1 兼容性测试的 `examples/cognitive-notes/`）。

## 核心特性

- **Trust-Tier (`air-gapped`)**：静态 HTML/CSS/JS 安装包由宿主全量托管并在严格 CSP（`connect-src 'none'`, `worker-src 'none'`）下渲染，无任何外网访问。
- **Mode B 本地 IPC 传输**：支持通过 `--socket <path>` 启动 Unix Domain Socket / Named Pipe HTTP 服务，或通过 `--stdio` 启动 NDJSON 标准输入输出服务。
- **持久化幂等账本**：使用 `@morphz/cognitive-app-sdk/server` 内置 `createSqliteIdempotentLedger` 与 `node:sqlite` 持久化笔记及命令回执，无需手写协议解析与 HMAC/签名重复逻辑。
- **Host/Runtime 权限校验**：写操作自动通过 `verifyHostDelegation` 校验调用来源（仅允许前台人工或明确授权委托，禁止后台任务越权写入）。

## 快速命令

```bash
# 校验清单与 UI 资源哈希（在 application/ 目录执行；需先执行 npm run build）
node bin/morphz.mjs app validate examples/cognitive-notes-sdk-v1

# 打包为 .morphzapp.json 安装包
node bin/morphz.mjs app pack examples/cognitive-notes-sdk-v1

# 本地启动 Mode B 开发服务
node examples/cognitive-notes-sdk-v1/service.mjs --socket /tmp/notes.sock
```
