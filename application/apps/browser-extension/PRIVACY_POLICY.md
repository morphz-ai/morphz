# Morphz 浏览器扩展隐私政策 / Morphz Browser Extension Privacy Policy

> 最后更新 / Last Updated: 2026-12-20
> 适用范围 / Applies to: Morphz Browser Extension (`v0.1.4` 及以上)

---

## 中文版

### 1. 我们处理哪些数据

Morphz 浏览器扩展采用**逐站显式授权**原则。在你主动点击扩展弹窗连接工作区并授权特定网站之前，扩展不会读取或上传任何网页内容。

当你明确授权某个网站或标签页后，扩展仅在执行你发起的任务时处理以下数据：
- **已授权标签页的网页内容**：页面结构、可见文本、表单状态与按需截图，仅用于完成你在 Morphz 中的指令。
- **已授权站点的登录状态信息（可选权限）**：仅在你点击「允许访问 <站点>」后读取该单站的 Cookie 变化，用于判断登录态是否有效。
- **下载状态（可选权限）**：仅在你点击「允许跟踪下载」后监听由当前授权任务触发的下载进度与完成状态。
- **本地连接元数据**：浏览器配置文件标识、当前已配对的工作区信息及可选的本机配对凭证。

扩展**不收集**你的浏览历史、跨站追踪信息、健康/金融信息、个人通信内容或地理位置。

### 2. 数据如何存储与传输

- 扩展连接元数据仅保存在浏览器本地受信任存储（`chrome.storage.local` / `chrome.storage.session`）中，**不会**通过 `chrome.storage.sync` 同步给浏览器厂商。
- 授权任务产生的数据仅传输给你自己配对的 Morphz 工作区（如 `https://morphz.ai` 或你本机运行的 `morphz-edge` 服务）。
- 通信全程走 HTTPS / 本地原生消息通道。

### 3. 数据用途与第三方共享

- 所有数据仅用于完成你在 Morphz 中明确发起的浏览器协助任务。
- 我们**不会**向任何第三方出售你的数据。
- 我们**不会**将数据用于广告投放、画像分析或与核心功能无关的任何用途。
- 我们**不会**将数据用于信用评估或借贷用途。
- 扩展内**不包含**任何第三方统计或广告 SDK。

### 4. 数据保留与删除

- 你可随时在浏览器工具栏点击 Morphz 图标选择「断开连接」，或直接关闭固定的工作区标签页，扩展会立即停止访问并清理会话连接状态。
- 你可随时在浏览器扩展设置页撤销单站权限或卸载扩展；卸载后扩展存储的本地元数据会被浏览器自动清除。

### 5. 政策更新

如果数据处理方式发生实质变化，我们会在本页面更新「最后更新」日期并在扩展发布说明中告知。

### 6. 联系我们

如有任何隐私相关问题，请通过以下方式联系：
- 官网：https://morphz.ai
- 邮箱：`[填写公开支持邮箱，例如 support@morphz.ai]`

---

## English Version

### 1. What Data We Handle

The Morphz browser extension operates strictly on **explicit per-site user authorization**. Before you click the extension popup to connect a workspace and approve a specific website, the extension does not read or transmit any webpage content.

Only when you explicitly approve a tab or website does the extension process:
- **Website content of authorized tabs**: page structure, visible text, form state, and requested screenshots needed to complete the task you initiated in Morphz.
- **Scoped authentication state (optional permission)**: cookie change checks strictly for the single site you approve, solely to detect signed-in state changes.
- **Download status (optional permission)**: progress and completion status of downloads triggered by an authorized task, only after you explicitly allow download tracking.
- **Local connection metadata**: a local browser profile identifier, active workspace pairing metadata, and optional local native host pairing proof.

The extension does **not** collect browsing history, cross-site tracking data, health or financial information, personal communications, or geolocation.

### 2. How Data Is Stored and Transmitted

- Connection metadata is stored only in trusted local/session extension storage (`chrome.storage.local` / `chrome.storage.session`). The extension never uses `chrome.storage.sync`.
- Authorized task data is sent solely to your own paired Morphz workspace (such as `https://morphz.ai` or your locally installed `morphz-edge` companion).
- Transfers occur over HTTPS or local OS native messaging channels.

### 3. How Data Is Used & Third-Party Sharing

- All data is used strictly to perform the browser assistance tasks you explicitly request in Morphz.
- We do **not** sell user data to third parties.
- We do **not** use data for advertising, profiling, or any purpose unrelated to the extension's core functionality.
- We do **not** use data for creditworthiness or lending purposes.
- The extension contains **no** third-party analytics, telemetry, or ad SDKs.

### 4. Data Retention and Deletion

- You can disconnect at any time from the Morphz popup or by closing the pinned workspace tab. Access stops immediately and active session bindings are cleared.
- You can revoke individual site permissions or uninstall the extension at any time in your browser's extension settings, which removes local extension storage.

### 5. Changes to This Policy

If our data practices change materially, we will update the "Last Updated" date on this page and note the change in the extension release notes.

### 6. Contact

For privacy questions or requests, please reach out to:
- Website: https://morphz.ai
- Email: `[Enter public support email, e.g. support@morphz.ai]`
