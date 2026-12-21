# Chrome Web Store & Edge Add-ons Listing — Morphz

> Last Updated: 2026-12-20
> Extension Version: `0.1.4`
> Store Package: `Morphz-Browser-0.1.4-store.zip` (built via `node scripts/package-browser-extension.mjs --store --out-dir dist/store-submission`)

---

## 1. Store Listing (English — Reviewer & Global Default)

**Extension Name** `[REQUIRED]`
`Morphz`

**Short Description** `[REQUIRED]` (max 132 chars)
`Connect your browser workspace to Morphz so your assistant can fill forms, look up info, and save files on sites you authorize.`

*(Length: 129 characters)*

**Detailed Description** `[REQUIRED]` (plain text, copy-paste directly into Chrome Web Store & Edge Partner Center)

```
Connect your signed-in Chrome or Edge browser to your Morphz workspace so your assistant can help you fill forms, look up information, and track downloads strictly on websites you explicitly authorize.

FEATURES
• Explicit per-site authorization — Morphz never accesses a website until you choose to hand off a tab or grant permission in the popup.
• Works with your existing browser sessions — avoid re-signing into tools you already use in Chrome or Edge.
• Multi-workspace support — pair directly with your Morphz web workspace (morphz.ai) or with your own local Morphz computer via a one-time pairing code.
• Dedicated pinned workspace tab — see connection status at a glance, switch or pause handoff anytime, and disconnect in one click.
• Optional download tracking — track files downloaded during an authorized task without granting blanket access to all sites.

HOW TO USE
1. Install the Morphz extension from this store listing.
2. Open and sign in to your Morphz workspace (https://morphz.ai/app/), or install Morphz on your computer.
3. Click the Morphz icon in the browser toolbar and choose "Connect browser workspace" (or enter a one-time pairing code from `morphz-edge browser pair`).
4. When you want Morphz to assist with a webpage, open the Morphz popup on that tab, approve access for that site, and hand off the tab.

PRIVACY & PERMISSIONS
Morphz only interacts with tabs and websites you explicitly approve. It does not sell personal data, run ads, inject tracking scripts, or include third-party analytics. No browsing history is collected in the background. See our privacy policy at https://morphz.ai/en/privacy for full details.

SUPPORT
Website: https://morphz.ai
Install Guide: https://morphz.ai/app/browser-extension.html
Support Email: contact@newvar.ai

Version 0.1.4 — Added /app/ cloud workspace connector support and store-ready multi-size icons.
```

**Category** `[REQUIRED]`
`Productivity`

**Single Purpose** `[REQUIRED]`
`Connects user-authorized browser tabs to the user's Morphz workspace so Morphz can read, fill forms, and track requested downloads on those approved sites.`

**Primary Language** `[REQUIRED]`
`Chinese (Simplified)` or `English` *(建议主语言选 `English` 便于全球审核团队快速理解，同时在 CWS 添加 `中文（简体）` 本地化描述)*

---

## 2. Store Listing (简体中文 — 本地化文案)

**扩展名称**
`Morphz`

**简短描述**（≤ 132 字符）
`将已登录的浏览器工作区连接到 Morphz，仅在你明确授权的网站上协助填表、查询信息或跟踪下载文件。`

**详细说明**（纯文本）

```
将你正在使用的 Chrome 或 Edge 浏览器连接到 Morphz 工作区，让 Morphz 可以使用当前浏览器的登录状态，仅在你明确授权的网站上协助填表、查询或下载文件。

主要功能
• 逐站显式授权 — 在你主动点击扩展弹窗交接标签页或允许站点权限之前，Morphz 不会访问任何网页。
• 复用当前登录状态 — 无需在云端重新输入已有网站的账号密码。
• 支持云端与本机工作区 — 可直接连接 Morphz 网页工作区，或通过一次性配对码连接安装在本机的 Morphz 执行节点。
• 独立的固定连接标签页 — 连接状态一目了然，随时可暂停或一键断开。
• 按需下载跟踪 — 仅在你允许后跟踪当前授权任务触发的下载进度。

使用方式
1. 安装 Morphz 浏览器扩展。
2. 打开并登录你的 Morphz 工作区（https://morphz.ai/app/）。
3. 点击浏览器工具栏中的 Morphz 图标，选择「连接浏览器工作区」。
4. 看到「工作区在线」后即可在对话中授权具体网站交由 Morphz 协助。

隐私说明
Morphz 仅访问你明确授权的标签页与网站，不出售用户数据、不投放广告、不包含任何第三方统计追踪。详见隐私政策：https://morphz.ai/privacy

支持与反馈
官网：https://morphz.ai
安装说明：https://morphz.ai/app/browser-extension.html
联系邮箱：contact@newvar.ai

版本 0.1.4 — 支持 /app/ 云端工作区连接路径，并补充商店合规多尺寸图标。
```

---

## 3. Graphics & Assets

| Asset | Dimensions | Status | Filename |
| --- | --- | --- | --- |
| Store Icon `[REQUIRED]` | 128×128 PNG | ✅ Ready | `application/dist/store-submission/store-icon-128x128.png` |
| Edge Store Logo | 300×300 PNG | ✅ Ready | `application/dist/store-submission/store-logo-300x300.png` |
| Screenshot 1 `[REQUIRED]` | 1280×800 PNG | ✅ Ready | `application/dist/store-submission/screenshot-1-install-1280x800.png` |
| Screenshot 2 `[RECOMMENDED]` | 1280×800 PNG | ✅ Ready | `application/dist/store-submission/screenshot-2-popup-1280x800.png` |
| Small Promo Tile `[RECOMMENDED]` | 440×280 PNG | ⬜ Optional | 可后续按需要补图 |
| Marquee Promo Tile | 1400×560 PNG | ⬜ Optional | 仅精选推荐位使用 |

*(提示：正式提审 Public 版前，建议补充 1–2 张登录态下 Morphz 对话与浏览器协同操作的真实截图，可进一步提高通过率。)*

---

## 4. Permissions Justification (Copy directly into CWS / Edge Dashboard)

| Permission | Type | Reviewer Justification (English) | 中文说明（内部参考） |
| --- | --- | --- | --- |
| `storage` | permissions | Stores the user's local browser profile identifier, active workspace pairing metadata, and optional one-time local node proof exclusively in trusted local/session extension storage. Never synced via `chrome.storage.sync`. | 在本地/会话受信任存储中保存浏览器配置文件 ID、已配对工作区元数据及本机节点配对凭证，不使用云同步。 |
| `scripting` | permissions | Reads the active workspace binding from the user's signed-in Morphz tab on toolbar click and executes user-initiated inspection or form actions strictly inside tabs the user explicitly authorizes. | 用户点击工具栏连接时读取已登录 Morphz 标签页的工作区绑定，并仅在用户授权标签页上执行读取或表单操作。 |
| `activeTab` | permissions | Grants temporary access to the currently active tab only when the user explicitly clicks the Morphz toolbar icon to connect a workspace or hand off a page. | 仅在用户点击工具栏图标时临时访问当前标签页，用于绑定工作区或交接网页。 |
| `tabGroups` | permissions | Organizes tabs handed off to Morphz into a visible tab group so users can clearly see and control which tabs Morphz is actively assisting with. | 将交给 Morphz 协助的标签页归入可见标签组，方便用户随时查看与接管。 |
| `webNavigation` | permissions | Verifies the pinned Morphz workspace connector tab URL/frame identity and monitors navigation events within authorized tabs to prevent cross-origin drift or unauthorized redirects. | 校验固定工作区连接页的帧地址与来源，并在授权标签页内监听跳转以防止越权重定向。 |
| `debugger` | permissions | Attaches strictly on demand to a user-authorized tab handed off to Morphz to perform reliable page inspection, screenshots, form input, clicking, and navigation across complex web apps when standard DOM helpers are insufficient. Never attached to unauthorized tabs or Morphz pages, and immediately detached when paused, closed, or disconnected. | 仅按需附加到用户明确交接的授权标签页，用于在复杂网页上稳定执行截图、输入、点击与导航；绝不附加到未授权页面，暂停/关闭/断开时立即分离。 |
| `nativeMessaging` | permissions | Enables optional local pairing with the user's self-installed Morphz desktop/edge companion (`ai.morphz.browser`) using a user-entered one-time pairing code. | 用于用户可选的本机配对模式，通过一次性配对码连接用户自己安装的 `morphz-edge` 原生宿主（`ai.morphz.browser`）。 |
| `cookies` | optional_permissions | Requested at runtime only for the specific origin the user explicitly approves, allowing session-aware checks and cookie change invalidation during user-authorized web workflows. Not requested at install time. | 仅在用户明确允许某个站点时按需申请，用于检查登录态变化，安装时不请求。 |
| `downloads` | optional_permissions | Requested at runtime only when the user explicitly allows download tracking, letting Morphz confirm completion of a file download triggered by an authorized task. Not requested at install time. | 仅在用户允许跟踪下载时按需申请，用于确认授权任务触发的下载是否完成，安装时不请求。 |
| `https://*/*`, `http://*/*` | optional_host_permissions | Allows requesting access to a single specific website origin at runtime only after the user clicks to authorize that site in the Morphz popup. Zero blanket `host_permissions` are requested at install time. | 仅用于运行时按用户点击为单个具体网站申请授权，安装时不申请任何全站主机权限。 |

---

## 5. Privacy & Data Use Disclosure

**Does the extension collect user data?** `Yes` *(because on user-authorized tabs, page content/DOM state and optional session cookies/download status are sent to the user's own Morphz workspace to complete their requested task).*

| Data Type | Collected? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
| --- | :---: | :---: | --- | :---: |
| Personally identifiable info | No | No | — | No |
| Health info | No | No | — | No |
| Financial info | No | No | — | No |
| Authentication info (scoped cookies on approved site only) | Yes (user-authorized site only) | Only if the user connects a remote Morphz workspace to perform an authorized task on that site | Core functionality: verify signed-in state & prevent stale actions on approved sites | No |
| Personal communications | No | No | — | No |
| Location | No | No | — | No |
| Web history | No | No | — | No |
| User activity (authorized tab handoff state only) | Yes (scoped) | Only to user's own paired Morphz workspace | Core functionality: route task actions and pause/resume handoff | No |
| Website content (authorized tab only) | Yes (user-authorized tab only) | Only to user's own paired Morphz workspace | Core functionality: read page structure, fill forms, and take requested screenshots | No |

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

---

## 6. Privacy Policy & Distribution

- **Privacy Policy URL** `[REQUIRED]`: `https://morphz.ai/en/privacy`（英文主版）/ `https://morphz.ai/privacy`（中文版） *(对应同目录 `PRIVACY_POLICY.md`，已发布在 `morphz.ai` 官网)*
- **Distribution Visibility**:
  - **内测阶段（推荐）**：选择 **`Unlisted`（不公开列出）** — 商店搜不到，只有拿着链接的人能一键安装，**无需开启开发者模式**。
  - **正式阶段**：审核稳定后切换为 **`Public`（公开）**。
- **Regions**: `All regions`
- **Publisher Name** `[REQUIRED]`: `Beijing Xinbian Yuan Technology Co., Ltd` *(或与开发者后台注册主体一致)*
- **Contact Email** `[REQUIRED]`: `contact@newvar.ai`
- **Homepage URL**: `https://morphz.ai`
- **Support URL**: `https://morphz.ai/app/browser-extension.html`

---

## 7. Microsoft Edge Add-ons 同步上架说明

1. Edge Add-ons 开发者账号免费（[Microsoft Partner Center](https://partner.microsoft.com/dashboard/microsoftedge/overview)）。
2. 直接上传同一个 `Morphz-Browser-0.1.4-store.zip` 与 `store-logo-300x300.png`（300×300 商店 Logo），复用以上英文描述、权限说明与 1280×800 截图。
3. 支持相同的 **Hidden（不公开，仅链接可见）** 过渡模式。
4. **已创建隐藏草稿（2026-12-21）**：
   - CRX ID / Extension ID：`olaolggancmjpfgpelmpjmiampikifhj`（已加入前后端与 `morphz-edge` 白名单）
   - Store ID：`0RDCKGDTV2B8`
   - Product ID：`bd07b7d9-2902-400f-b5c8-41cf8a67ded4`
   - 草稿页：`https://partner.microsoft.com/en-us/dashboard/microsoftedge/bd07b7d9-2902-400f-b5c8-41cf8a67ded4/packages/dashboard`

---

## 8. Review Notes & Follow-Up After Store Upload

1. **`debugger` 权限说明**：Chrome Web Store 会对声明 `debugger` 的扩展进行人工审核。建议在审稿备注（Notes to Reviewer）中说明：
   - 本扩展仅在用户手动点击弹窗「连接浏览器工作区」并逐站点击「允许访问 <域名> / 交给 Morphz 协助」后才附加调试器。
   - 附上一段 30–60 秒的演示视频或测试账号，可显著缩短审核周期。
2. **关于商店分配的 Extension ID（重要！）**：
   - Chrome Web Store 与 Edge Add-ons 上传草稿后**不能**使用本地开发版 `manifest.json` 里的 `"key"`，商店会自动生成各自的固定 Extension ID。
   - **上传拿到新的 Store Extension ID 后，发给我即可**——我会在以下白名单中加上新的 ID（保留原有 `pbnclfhggfiijhlpkcjpkkachoaenabd`），确保商店版与 `morphz.ai` 及桌面 `morphz-edge` 原生宿主无缝配对：
     - `application/apps/web/src/browser-connector.ts`
     - `application/apps/web/src/composer-execution-files.ts`
     - `morphz/src/browser_use/native.rs`
3. **版本历史**：

| Version | Date | Changes | Status |
| --- | --- | --- | --- |
| `0.1.4` | 2026-12-20 | Added `/app/` cloud workspace connector support, store-ready multi-size PNG icons, omitted `"key"` in `--store` archive. | Draft |
| `0.1.4` | 2026-12-21 | Created Microsoft Edge Add-ons Hidden draft (`olaolggancmjpfgpelmpjmiampikifhj` / `0RDCKGDTV2B8`) and added Edge Extension ID to web and `morphz-edge` allowlists. | In draft |
