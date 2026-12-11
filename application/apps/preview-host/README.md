# Morphz 浏览器产物预览

Web 应用为每次互动预览分配一个 `p-<随机标识>.morphzusercontent.com`。预览宿主只交付四个固定文件。在浏览器里，Service Worker 通过点对点通道向 Morphz Web 请求当前产物目录中的具体文件。预览文件不会发送到这个宿主，也不会因此成为会话附件。HTML 可以用相对 URL 引用 CSS、JavaScript 模块、图片、字体和数据。

程序回执指向不可变产物目录，可以直接预览该组文件中的 HTML。通过浏览器工作区写出的普通目录也可从入口目录预览。单独导入或来自挂载文件夹的 HTML 保持静态预览。浏览器拒绝跨站 Service Worker 或宿主不可达时，小型 HTML 降级为静态内容，原文件仍可下载。

## 部署

整个目录可独立部署，服务端仅依赖 Node.js 内置模块。

```sh
MORPHZ_PREVIEW_PARENT_ORIGINS=https://app.example.com node server.mjs
```

- 将示例值替换为实际 Morphz Web 的完整 Origin。多个地址用逗号隔开，不带结尾斜杠。宿主仅允许这些页面嵌入预览。
- 默认监听 `127.0.0.1:8789`。如需在容器中绑定其他地址，可设置 `MORPHZ_PREVIEW_BIND` 和 `MORPHZ_PREVIEW_PORT`。
- 在 HTTPS 入口配置 `*.morphzusercontent.com` 通配证书，将所有对应 Host 转发到这个服务，并保留原始 `Host`。不要在此域放置登录、认证 Cookie 或业务 API。
- 腾讯云 DNS 配置一条主机记录 `*`。HTTPS 入口给出域名就选 CNAME，记录值填该入口域名。若入口直接提供公网 IP，就选对应的 A 或 AAAA，记录值填该 IP。证书平台需要域名验证时，以平台实际提供的 TXT 记录为准。
- 线上验收用一个真正的产物链接，通过 Web 打开有独立脚本、样式和数据文件的报告。宿主收到的请求应只有 `/`、`/shell.js`、`/shell.css` 和 `/worker.js`。从宿主直取 `/content/index.html` 应获得 404。

本地联测使用真实 Runtime、独立 HTTPS 预览宿主与 Chromium。域名、TLS、部署来源列表或客户端浏览器策略变更后，应再核对正式入口。
