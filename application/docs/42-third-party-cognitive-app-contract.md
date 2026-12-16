# 第三方认知应用接入契约

日期：2026-10-05（实施证据续至 2026-10-06；2026-12-16 补充定位索引与卸载能力说明）。这是 Morphz Application 已落地的 `0.3.0` 外部领域服务实验接入契约，不是 Runtime 或 HNS 的新标准。

> **架构定位说明（2026-12-16）**：本文描述已实现落地的 **形态 C（作者自管独立后端服务 / Connected App，`0.3.0`）** 契约与分层验收记录。包含 **形态 A（纯离线 Air-Gapped 沙箱第一等公民）**、**形态 B（本机受管工具进程）**、内置应用三层分层、四大 UI 扩展槽位及受控 `ConversationStream` / `AppInvalidationStream` 的统一 v1 演进架构见 [认知应用 SDK 与隔离架构规范](./47-cognitive-app-sdk-architecture.md)。

## 新建意图贡献约定（2026-10-06）

输入框 `+` 菜单复用当前草稿、应用目录与显式应用选择链：内置快捷准备
可移除的 `InputIntent`，保留已有普通想法／素材；专用阅读、剧本生成、
续接、批注、事项回执或明确第三方应用／原件关联冲突时整次拒绝并保留原稿。
这不是打开应用 GUI、创建空对象／Session 或自动发送。

第三方作者可在不可变定义的 project-scoped write/execute operation 中声明：

```json
"compose": { "kind": "create", "label": "新建笔记", "prompt": "请帮我准备一篇新笔记。" }
```

这是 SDK `0.3.0` 的可选声明，不是操作 Schema 或新权限。label 为非全空白
portable text，最多 100 字符；可选 prompt 为同类文本，最多 500 字符；
其他键、kind、read／objects-scoped 声明拒绝。输入文字保持原字节，不 trim
或解释为 HTML、系统指令、工具命令、授权。没有 compose 的 write 能力
不会被推断为新建。新增声明需要作者提供新应用版本与定义 hash；Host 不
改写旧安装，同一 app/version 内容冲突仍拒绝。旧定义省略该字段时其
canonical 字节／hash 不变。

Service 从已验证定义投影紧凑 `creationIntents`，不把 Schema、私有连接
别名或管理 describe 当可用／已获权证据。菜单仅消费当前已安装、本人已
授权且有 active connection 的 quick entries，不要求 GUI。多连接逐项
明确资料来源，不擅选第一个。搜索结果和作者文字均有界，并按纯文本呈现。

选择发生在同一当前身份／中心／窗口／工作范围的 latest draft updater，
再次核对 exact target 与 operationId／label／prompt 是否仍在当前目录。
第三方正文非空或已有意图时整次拒绝，不覆盖草稿，也不先半选择应用；
空正文已选择 same exact 应用或普通应用 view 时可在同一关联中新建；
不同明确应用目标、历史原件或专用请求不会被静默替换。
接受后仅准备可见可编辑的用户正文并冻结现有准确应用目标
（app/version/hash/instance/service/dataAuthority/connection）。operationId
只标识发现来源，当前 IO 不携带／固定它，不承诺调用该操作。真实发送、
Agent 选择与领域调用继续沿原链，并在执行时再次校验授权。菜单不写授权、
领域资料或新业务表，不新增 renderer store。

## 最新交付与剩余

本轮实验接入目标已完成。这里的完成是下述独立接口、SDK／作者示例和分层
跨宿主闭环，以及原 App 恢复／落盘保全；不是公开发行、应用市场或已接通
用户第三方真实账户。旧阶段的「尚未完成」保留为当时证据，以本节为准。

独立协议／Browser SDK、v12 双后端关系与本人登记管理、服务网关、窗口与
精确界面字节门、共享宿主、公开 Local／HTTP／Remote 链、renderer 传输、
真实 Rust Agent input 链、只读原件工作区及工作台管理前端已分层验证。
以下是当前交付边界；后文带阶段标签的旧“待接线”不再是当前待办。

生产接线沿原私有导航／草稿边界，不增第二套权限或正文状态。显式 GUI
选择、自有保存保温、主题更新、同窗重载、准备未发送草稿、精确原件
终结导航，以及撤权后退场／重新授权后显式重开，由完整 Web、独立 packed
作者、公开 SDK、真实 HPA 与 SQLite／PostgreSQL 验证。此前正式 4/4 保留；
最新增加双 SQL 的迟到 locator body 负控，Root 独立正式 6/6、零跳过。
GUI 关闭通过事件提示核对 strict metadata 并同步退休，不以已有调用拒绝门
替代；自有 save 的较高 CAS 保温，不自动重读 UI 或重挂。原 App 的恢复证据
与隔离作者 GUI 验收分别记录，不互相替代。
详细范围、首轮失败和可重放证据见 [实施记录](./13-implementation-status.md)。

新增负控只在真实 SQL／授权操作已完成且写出原 JSON HTTP200 后暂缓
同一 response body。Human 真导航离开后，源 Document 退场、该精确请求
实际 abort／response-close；向已销毁 endpoint 释放一次原字节，不修改
全体草稿、作者原表、命令或未发送 ledger，也无自动 POST。这证明实际
取消／body discard，不声称销毁后的 SDK Promise 终态或私有 ACK 可观测。
首轮 5P1F 的 grant3 helper 早采样失败及截图已连接事实保留，修正等待与
当前 published DOM 的关联后取得上述 6/6；未改生产实现或扩大总预算。
精确范围见[最新 Web 验收记录](./13-implementation-status.md#2026-10-06-真实-web-迟到-locator-响应与当前-document-验收)。

真实 native 当前矩阵 20/20、零跳过：Remote 连接实际 SQLite／PostgreSQL，
Local 由生产 main 创建隔离 SQLite 中心并走 typed IPC／私有 `morphz` 资源，
不增加 Application HTTP。独立作者 Service、自管 SQLite、公开 SDK、真实
Human／HPA 和当前生产 UI 共同验证历史原件、原回执、同 Document save2、
compose、终结导航、撤权／显式重开及 close3 自动退场。Local 本轮不是
PostgreSQL；自动隔离中心也不是用户原 App。Agent 普通输入、后台事项和
infer 的真实 Rust 链另有下文证据，不把受控模型称作付费模型验收。

用户原 App 已按此前批准、完整备份后沿同一 bundle／profile／中心安全重开，
原窗连续显示完整 UI 与 Runtime 已连接。此前 running 投影对应已取消旧根，
不是仍有在途工作；新有限恢复只改该状态，原请求、Session／历史／游标保持。
原 Runtime 未停止，全部 77 张原表精确不变，未来 Schedule 保持。原中心
163 张原表的三项差异已逐字段解释，其余 160 张精确不变。最后又以原运行
profile 的一次稳定只读复制和私有副本解码，对照停止后 baseline：1,292 条
草稿 key/value 全等、零缺失／改写／新增，两个窗口标记和五个 owner 保持。
这是不同时间的非原子观察，不证明未落盘编辑或逐个旧草稿的当前窗口选择。
没有自动连接第三方真实账户或扩大原许可，准确证据见最新实施记录。

SDK 仍为 private 的实验包，未发布 npm；公网部署、应用市场、SaaS OAuth、
签名发行及 Windows 私有配置 ACL 不在本轮交付。后续在「应用管理」界面（原工作台）已补齐针对认知应用登记的 `cognitive-apps.uninstall` 及历史 UI-only 包的 `apps.uninstall` 卸载与精确重装闭环；同时代码审计确认 `apps/web/src/host/cognitive-document-consumer.ts` 构造 `createCognitiveBrowserRouter` 时存在漏传第 9 个方法 `bindProject` 的现网接线缺口，已在 `47` 排期修复。作者最低 Node 24.13 的
单独验收尚无证据，示例当前实际验证版本为 25.8.1。详细运行和权限限制见
下文[连接安全与本人授权](#连接安全与本人授权)，不是接入成功后可忽略的门禁。

## 接入 quickstart

1. 先实现独立领域 Service。作者拥有原件、精确版本、账户／项目 ACL、
   原子业务事务与回执；实现下文四个固定路由。Human 与 Agent 共用这些
   领域能力，GUI 可选，不要求作者导入 Host、React、Runtime 或平台数据库。
   可从[独立笔记示例](../examples/cognitive-notes/README.md)及其
   [数据模型](../examples/cognitive-notes/MODEL.md)开始。
2. 安装[公开作者 SDK](../packages/cognitive-app-sdk/README.md)的本地 tarball，
   或自行实现同一协议；不能假设 npm 已发布。headless 声明 `ui:null`。
   需要界面时将 Browser SDK 打包进自包含 HTML，原字节 SHA、精确应用
   version 与 `ui.packageVersion` 必须对应；笔记示例为保留 1.0.0 并显式
   增加 1.1.0。业务对象的 opaque versionRef 与应用版本不同，不能转数字、
   使用 `latest`、改旧 HTML/hash 或借旧 UI-only `morphz-app:*` 消息桥。
3. 由可信 Host 操作者预先配置私有连接。服务启动给出的公开 serviceId／
   dataAuthorityId、真实中心 tenant／Human principal、作者账户映射与固定
   issuer 必须吻合。配置格式为 `morphz-host-cognitive-bindings/v1`；本人
   tuple 及 `baseUrl`、`credentialEnv`、`current` 的严格字段见
   [私有 resolver](../packages/application/src/cognitive-app-bindings.ts)。
   `MORPHZ_APP_COGNITIVE_BINDINGS_FILE` 仅从实际启动进程环境读取绝对
   路径，文件为当前 UID 的 0600／0400 普通文件；专用密钥只由
   `MORPHZ_APP_COGNITIVE_CREDENTIAL_*` 环境引用提供。不放入声明、HTML、
   Client、模型、项目 `.env` 或作者公开包。本机示例 HTTP 必须另作明确的
   numeric loopback／固定端口批准；不把该例外当生产 HTTPS 身份验收。
4. Human 在实际登录／HPA 和项目成员权限下，从「应用管理」明确安装文件或登记
   已安装的精确定义，查看声明后设置「数据访问权限」，再以服务提供方的
   公开标识建立本人数据连接。这是应用资料权限，不是禁用 Agent 或每次
   创作批准。安装、grant、connect 分别核验，不会互相隐式开启；界面不填写
   私有地址或密钥。API 对接用下文十个 `cognitive-apps.*` 方法（另含后续补充的 `cognitive-apps.uninstall`），不能自报
   actor、tenant、凭据或 Host proof。
5. 选择确切版本和本人连接。无 GUI 应用用于本次未发送输入；GUI 从同一
   Dock／应用管理明确打开，经 Human 的七项窗口 API（含只读 locate）和
   完整字节门取得固定 Document。恢复不猜 viewId、不默认选第一条连接，
   关闭 GUI 不取消已受理的 Runtime／作者工作。compose 只准备原草稿；
   原件打开保留确切版本且可销毁源 Document，不保证作者收到导航回应。
6. Agent 无需 GUI 或模拟点击。已有真实输入／task-run 来源经原
   `host_morphz` 的 `cognitive.list/describe/invoke/status/recover` 与原生 `read`（`host:morphz-apps`）
   能力使用同一网关；身份、项目和写命令来源由 Host／Runtime 取得，不
   由模型提供。应用输入需要 Harness 时另固定实际已安装的确切 Harness，
   普通领域调用不因没有 Harness 被阻止。未知副作用保留原 commandId／
   requestHash，只核状态或原回执，不换 ID 自动补做。原件／输入边界见
   [输入来源契约](./43-cognitive-app-input-provenance.md)。

## 阶段验收历史

下面保留各阶段当时的范围、失败与证据，不能将其局部通过相加成整个产品
验收；这些历史记录中的未接线项以[最新交付与剩余](#最新交付与剩余)为准。

Agent 的有限六操作 adapter 已独立通过八文件 82/82、required
PostgreSQL／Runtime、零跳过及全工程类型检查。新认知测试实际使用
packed 作者、双 SQL 和私有 IPC，来源读取明确受控；同组旧 Profile
通过实际 Rust。不把该阶段回归混报为完整生态闭环。

随后独立实际认知 Rust 集成完成同一 input 七个工具步骤、8 次受控模型
HTTP 请求，作者 1 命令／1 原件，原回执恢复不重执行；作者来源绑定、
Platform admission 与实际 Runtime Event 一致且 Thread 已 completed。
最终四文件 21/21、required PostgreSQL／Runtime、零跳过与全工程类型
检查通过。新认知 Runtime 中心为 SQLite，模型受控，不是付费模型、
失联 Runtime 或原 App 验收；在该阶段 GUI 链尚待实现。后续独立实际后台事项＋
infer 测试现已通过：原任务准入／dispatcher、Schedule／Thread／Event
与子 physical Job 均真实，作者两条命令都保持 task-run 及原输入关联，
三个 Thread 在退出前 completed。infer BODY 与 child 操作一致，子写入
恰一次；七次模型请求仅到本地受控第二跳，付费请求零。Root 四文件
21/21、required PostgreSQL／Runtime 与独立 opt-in、零跳过及全工程类型
检查通过。该新认知中心为隔离 SQLite，不泛称生产／原 App 验收。

认知原件的后端输入来源已独立验证：精确 opaque 引用贯穿不可变投递、
IO10、实际 accepted Session Event、Agent read-input 与公开历史。目录头
更新后仍读取原引用；真实补充继承同一原件与 Thread，执行结束后恢复
原回执不重复执行。Root 正式十二文件 96/96，required PostgreSQL／Runtime，
零跳过及类型检查通过。后续显式应用目标阶段 Root 九文件 58/58，
原件工作区阶段 Root 十四文件 170/170，均 required PostgreSQL、零跳过
与全工程类型检查通过。后者实际挂载生产 App 与原 CSS，但 logical transport
受控，不是作者 GUI 或原窗口。目标／原件／草稿、19→20→21 语义 fence、
默认与显式历史测试边界见 [原件输入来源](./43-cognitive-app-input-provenance.md)。

显式无界面应用的实际 Harness 链现已验证：真实 canonical CLI 安装包，
IO11／12 固定同一声明与 artifact hash，两个入口 Plan、四个 Host Job
成功，两个根线程完成；独立作者保存两笔 Agent 命令和两个原件，补充继承
原目标，终态回执重放不重复入口。Root 正式十二文件 79/79、required
PostgreSQL／Runtime、零跳过及类型／格式检查通过。新 Rust 与作者中心
是隔离 SQLite，PostgreSQL 来自同组双后端回归；模型受控、付费请求零。
精确原件的本轮核验是 Human API，不冒称 Agent 读；旧 IO10 Agent 读取
回归同时保留。本段不是作者 GUI、原用户 App 或真实付费模型验收。

本人登记管理后端已提交于 `d1b54ad8`：独立正式三十七文件 621/621，
required PostgreSQL／Runtime，零失败、取消与跳过，全工程类型检查通过。
Human 可在未授权时查看本人已登记的精确定义，登记不隐式创建许可、连接
或窗口。六项新公共入口测试实际运行 IdentityCenter／HPA、双 SQL 和
Local／HTTP／Remote；其连接 setup 受控，不称作者网络或原窗口验收。
本组真实 Rust 沿已提交的显式应用／原件输入回归，模型受控、付费请求零；
新认知 Runtime 中心为隔离 SQLite，PostgreSQL 是同组双后端回归。
在该后端阶段，管理界面、输入框选择与作者 GUI consumer 尚待接线验收。

本人目录的客户端数据层现已接到原认证 caller 与导航 owner，不新增
目录存储、HTTP 依赖或轮询；无界面应用不伪装成 UI-only 包。十方法
使用既有严格请求／响应契约，完整两流分页保留原图和 opaque 元数据。
访问／身份失效、并行读取失败和 React 卸载取消旧读取；迟到结果不
重新发布，不清理本地未发送草稿。Root 正式三十七文件 348/348、
required PostgreSQL、零失败／取消／跳过，类型与专项格式检查通过。
实际双 SQL／HPA／Local／HTTP／Remote 证据与受控 transport 的
Chromium owner 挂载分别记录于实施记录；该阶段没有接入管理 UI、
Dock／输入目标或作者 GUI，不冒称完整生态／原 App 已完成。

文档存在不表示列出的未来能力或跨宿主闭环已经交付；实际完成项见
[实施记录](./13-implementation-status.md)。

工作台管理前端随后通过 Root 独立五文件 80/80、相邻四文件 32/32 和完整
生产 App 入口 16/16，required PostgreSQL 入口、零跳过，全工程类型／
构建／专项格式通过。组件、实际 owner、原草稿／重试身份、权限刷新卸载、
真实 reload 和风险确认均有 Chromium 证据；logical transport 受控，不
混报 SQL、native IPC、作者网络或用户原窗口。文档隔离原型随后已通过
独立 Chromium 机制验证，原始失败证据保留；真实 SDK、消息背压、资源
与 consumer 当时尚未接通，该机制原型不接入生产 GUI。

第三方应用提供自己拥有的业务能力和原件，Morphz 负责让 Human 与 Agent
以相同权限调用这些能力，并可选地承载作者的界面。接入不要求作者使用
Morphz 数据库、React、Yao、Runtime 或特定云服务。首轮以作者自行运行的
独立 Service 验证真实链路，不把作者代码加载进 Host。

Agent scope 使用 Runtime authority 已核验的来源类型，不按是否含输入
ID 猜测。后台 `task-run` 可保留原 `sourceInputId` 关联，但不因此成为聊天
或继承聊天中固定剧本流程的能力；目录／操作调用仍核其实际项目和准入。

## 职责与接入范围

| 参与方 | 拥有的事实与职责 | 不因此获得的能力 |
| --- | --- | --- |
| 作者 Service | 领域对象、精确版本、业务规则、自身 ACL、事务与回执、备份 | Platform SQL、Runtime token、其他应用原件或用户未发送草稿 |
| Morphz Platform | 项目、本人授权、安装版本、连接关系、命令来源、同一内容目录 | 第三方正文的写权威或第三方数据库的备份责任 |
| Application Host | 真实身份验证、受权服务网关、私有连接解析、参数与结果校验 | 改写原输入、代替作者领域规则、执行任意作者 JS |
| Runtime | Agent 认知、原输入及 Thread 来源、既有工具／Harness 执行 | 第三方服务自身的账户凭据或界面渲染职责 |
| Client 和可选 GUI | 呈现、导航、小型视图状态、明确用户操作 | 自报调用身份、绕过 Host 授权、将正文放进窗口状态 |

工作台是管理与浏览入口，Dock／Launcher 是同一授权目录的快捷入口。
无 GUI 应用可在工作台管理，并从聊天发现能力；不捏造一个空窗口或要求先
打开界面才能调用。关闭 GUI 不撤销安装、不停止原 Runtime 工作；停用连接
也不删除作者原件。

首轮不建设应用市场、自动下载／启动作者后端、个人 SaaS OAuth、第三方私库
托管、Node relay、任意网络 iframe 或新的执行器。现有 `routeKind=node`
只是路由关系，不能作为第三方领域 API 已经沿执行节点转发的证据。

## 接入前基础与扩展边界

接入前的界面包 `morphz-app/v1` 的 `ui` 必填，能经 immutable Store 引用安装
HTML，并使用 opaque-origin iframe、CSP、source/channel 检查。它不是无界面
业务应用定义；旧 `morphz-work-app/v1` 的 HTML 与消息前缀继续原样读取。

接入前的操作目录有 `operations/list`、`describe`、`invoke`，但注册源是内置处理器，
结果 Schema 尚未形成第三方版本契约，输入激活也仅解析四个内置 manifest。
本轮已增加下文的第三方声明与受权服务；输入使用独立 `cognitiveApplication`
选择精确上下文，Host 从当前定义固定 Harness，不借用窗口或内置类型。
`content_entries` 已有应用／实例／原件／opaque 版本引用，不能为
第三方另造一套 Artifact 正文或把版本字符串转成数字。

已有 Renderer 包权限检查不能代替服务端校验真实 view、包版本及操作。
新的调用必须在 Host 再次绑定这些事实。第三方不取得内部 builtin adapter、
WorkspaceClient、React controller 或 native port。

现有 `app_installations` 是租户内应用唯一记录，没有本人授权字段；
`app_instances` 的 active 检查也不等于安装与本人连接同意检查。
`command_receipts` 只保存已提交回执，不能描述尚未发出或结果未知的调用。
下面的补口扩展同一 Platform 权威，不再造一个 Renderer store 或独立目录。

## 不可变应用声明

新定义使用 `morphz-cognitive-app/v1`，与旧 UI-only v1 分开解析。一个
`appId + version` 对应一份不可变定义；相同版本不同内容必须拒绝，修订使用
新版本。安装方接受定义的实际 SHA-256，不以作者自报 digest 代替计算。

```json
{
  "format": "morphz-cognitive-app/v1",
  "id": "example.notes",
  "version": "1.0.0",
  "title": "笔记",
  "description": "创建、修订并读取项目中的笔记原件。",
  "icon": "document",
  "protocol": "morphz-domain/v1",
  "harness": null,
  "ui": null,
  "operations": [
    {
      "id": "notes.create",
      "title": "创建笔记",
      "description": "在本次获权项目保存新笔记，返回真实原件和版本。",
      "effect": "write",
      "scope": "project",
      "inputSchema": {
        "type": "object",
        "properties": {
          "title": { "type": "string", "minLength": 1, "maxLength": 180 },
          "markdown": { "type": "string", "maxLength": 30000 }
        },
        "required": ["title", "markdown"],
        "additionalProperties": false
      },
      "outputSchema": {
        "type": "object",
        "properties": {
          "objectId": { "type": "string", "minLength": 1, "maxLength": 200 },
          "versionRef": { "type": "string", "minLength": 1, "maxLength": 200 }
        },
        "required": ["objectId", "versionRef"],
        "additionalProperties": false
      }
    }
  ]
}
```

`icon` 与可选 PNG `iconImage` 沿用已有语义和作者图像边界，不要求第三方
重画一份 Host 专用小图。颜色不是执行权限或状态的唯一表达。
`ui` 为 null 时完全不安装可执行 HTML；有 GUI 时只包含本 app 的精确
`packageVersion + sha256` 引用，复用 UI Store 与既有沙箱。首轮要求
packageVersion 等于应用 version，界面修订也使用新应用版本，避免一个旧
窗口暗中选择新的领域声明。独立 UI／领域版本映射留到后续契约，不在本轮
制造浮动解析；安装与打开都固定确切字节。

`harness` 为 null 时普通领域调用照常可用；有值时固定 `id + version`，由
Runtime 检查已经加载的精确版本，不自动安装执行包、不改绑已接受输入。
其身份／内容核验继续既有 Runtime 契约，不能借声明替换为默认聊天冒称执行。
普通领域操作不以加载 Harness 为前置；只有应用认知模式的输入激活才检查
和固定 Harness。纯类型中的版本是精确字符串，Host 不解析版本范围或浮动
alias，直接核 Runtime 注册身份和真实 `.hns` artifact_hash。
新输入的显式上下文和原件引用是两个独立槽位：单有原件不激活 Harness，
无 GUI／无原件也可选择已获权应用。完整字段、互斥范围和 canonical IO10／
11／12 见 [原件输入来源](./43-cognitive-app-input-provenance.md)。

操作声明是调用与发现的唯一版本源，不接受运行中服务返回一份可扩权的动态
Schema。`effect` 是 read、write 或 execute；副作用与实际结果说明由作者
明确提供。`scope=project` 允许在真实获权项目创建或查询；`scope=objects`
要求显式原件／基线版本引用，Host 逐一校验目录权限，Service 复核领域归属。
参数中的同名 principal、project 或 object 字段不覆盖 Host 授权上下文。

输入与结果使用 [JSON Schema 2020-12](https://json-schema.org/draft/2020-12/json-schema-validation)
的有限子集：string 的 Unicode 码点长度、number／integer 的范围、boolean、
null、与类型匹配的 enum、array 的 items
和长度、object 的 properties／required／`additionalProperties:false`。
可含 title／description，根部 `$schema` 只能为 2020-12 URI。首轮拒绝 `$ref`、
pattern、组合与未支持关键字，不静默忽略约束或访问远程 Schema。
第一份 JavaScript 校验实现仅接受有限数值，不提供任意精度数字解析；需要
精确大整数／小数的领域应声明字符串并由作者校验，不冒称完整方言支持。
应用与 GUI 版本为最多 100 字符的精确数字三段字符串；Harness 的精确
版本沿用 Runtime 的原样字符串契约，不套应用版本语法。

以下是防止资源滥用的初始工程预算，不是审美或性能承诺：定义总 UTF-8
256 KiB、128 个不同操作；单 Schema 16 KiB、根为 1 的最大深度 16、整棵
Schema 累计属性 128、每份 enum 128；单次原件引用 32 个，id／opaque
版本各 200 字符。协议包须明确检查
JSON 值、循环、字节与深度，不能仅凭 TypeScript 类型或字符串长度称已验证。
resources 数组的完整序列化 JSON 另限 32 KiB UTF-8，committed 原件摘要数组
另限 64 KiB UTF-8；即使每个字段与数量都合法，也不得超过总预算或截断。
实际参数／结果另限序列化 JSON 256 KiB、数据深度 32、累计 JSON 节点
16,384；这也是初始安全预算，不是无限大对象可用的性能承诺。
需要扩展 Schema 时提升契约与测试，不让现有作者获得一组未实现的关键词。

## 作者 Service 接口

Host 只调用本人接入与 Host egress policy 共同批准的固定连接。
以下路径相对于该连接的协议基址，不来自 manifest、模型参数或 iframe。
协议使用 JSON；作者可以用任意语言实现，不必使用 SDK。
首 v1 的 Host transport 仅支持 canonical HTTPS origin 下这四个根路径，
不支持任意 basepath 前缀；有此前缀的服务需在操作者配置的 origin 提供对应
路由。这个有限实施边界不等于所有作者 URL 已得到批准。

| 固定接口 | 请求的关键事实 | 响应与条件 |
| --- | --- | --- |
| `POST /describe` | 协议、待核 app/version/definitionHash | 稳定 serviceId／dataAuthorityId 与确实支持的精确声明；不修改 Schema |
| `POST /invoke` | Host delegation、operationId、parameters、resources；有副作用时 commandId/requestHash | read 的结果，或已持久提交回执；execute 必须区分工作受理与真实效果完成 |
| `POST /objects/read` | delegation、objectId、精确 versionRef、有界读取参数 | 同一原件、同一版本的结构化正文；仅产出原件引用的应用必须支持 |
| `POST /receipts/read` | 既有命令的 commandId/requestHash、原实例和声明 | committed/rejected/unknown；仅有副作用的应用必须支持，不重新执行业务 |

服务身份描述不等于网络认证。服务自身的持久数据身份在库被清空／替换后
必须不同；相同对象 id 不足以认定还是原实例。路由迁移核验仍是同一
dataAuthorityId，改为另一数据保存方时创建新实例，不能夺取旧目录身份。

Host delegation 由真实登录或 Runtime 持久来源生成，固定 issuer、tenant、
实际 principal／actant、Human 发起来源、app/version/definitionHash、instance、
operation、实际 project、获权 resources、命令身份及接收期限。它是经受认证
连接传递的有限调用声明，不是可用来调用 Morphz 的 token。Human／Agent
使用同一领域接口；Agent 不模拟点击，也不从模型读取身份。

作者验证连接、支持的定义、真实账户映射、项目／原件 ACL、基线版本和
接收期限。`resources` 为显式 `{objectId, versionRef}` 数组，objects scope
不能为空，project scope 可为空；v1 同次 resources 的 objectId 唯一，不能
为同一原件列多个基线版本。引用属于固定 instance 和本次 effective
project，read 操作检查读权，write／execute 检查对应写权与基线版本。
首轮同次 resources 不混用只读依赖与写目标：需要只读材料时先走受权读取，
不把可读目录当作可写许可。未声明资源不因藏在 parameters 中获得授权。
opaque 原件与版本字符串原样保留，不 trim、转数字或限制为内部 UUID；
Host 目录入口使用专门的有界 app object 校验，tenant／Runtime 等内部身份
继续自己的严格校验。
需持久为 raw TEXT 的身份与目录元数据拒绝 NUL 和未配对 UTF-16
surrogate，防止 SQLite 读回截断、PostgreSQL 拒绝及 UTF-8 替换造成身份
变化。共同 portable guard 保留正常 Unicode、换行、tab、空格与组合序列，
不自动纠正。业务 JSON 的参数、结果、schema enum／字段名和第三方正文
不套用这个身份门禁，仍按各自有界 JSON／正文协议原样保存与传递。
过期是接收新请求的截止时间，不是假定在途事务已经回滚的证据。

有副作用请求的稳定 requestHash 覆盖协议、精确定义、稳定数据实例、真实
来源与项目、operation、参数和 resources；按键排序规范化 JSON、数组保持
原顺序。credentials、expiry、诊断状态和每次 transport nonce 不参与业务
hash；这些是 Host 私有传输事实，不意味着公共 wire 接受 nonce 或 credential
字段。GUI 重试复用原 commandId；Agent 从实际工具 job/call 身份派生命令，
不因模型重新措辞生成第二份“重试”。

作者在自己的事务中原子提交业务变更及 commandId/requestHash 回执；同 id
不同 hash 冲突，同 id 同 hash 返回原回执。回执含绑定的 authority、定义、
命令身份、真实 result、committedAt 与已产生的原件摘要。
数据库中登记“外部任务受理”并不证明邮件已发送或外部效果已经完成，也
不能凭作者 progress 字符串伪造一个 Runtime 子 Thread。

正文留在作者服务。精确读取不得悄悄返回最新版本；版本不存在须报错。
首轮普通内容读取支持有界 JSON、Markdown 或 text，并使用已有安全呈现。
响应中的 URL 不自动下载／打开，富媒体传输需要额外明确契约，不以 HTML
字符串绕过 iframe CSP。已知原件的变更提示可后续扩展；首轮不要求作者先
实现全量同步、外部写扫描或第二套权限目录。

## 连接安全与本人授权

生产连接使用 HTTPS 并校验真实服务身份。作者签发仅供该集成连接使用的
credential，Host 从私有配置 resolver 获取；不转发 Platform 单次 credential、
Runtime token、登录 cookie 或 CSRF。当前没有通用加密 Vault，首轮使用
仅当前用户可读的 Host 配置与环境凭据引用，不称其为已实现密钥保险库。
SQL 只保存 opaque `hostBindingId`，不保存 URL、文件路径、环境变量名或
secret locator；这些由 Host 私有配置解析。公开目录、模型、iframe、错误
与诊断导出不含凭据、私有配置或这个 Host alias。

已实现的私有 resolver 读取 Host 指定的绝对路径；v1 文件为
`morphz-host-cognitive-bindings/v1`，包含 stable issuer 与本人精确 tuple、
canonical origin、专用环境凭据引用和显式 current 的条目。POSIX 要求
当前 UID、0600／0400 普通文件，并按固定 fd 核前后 stat；最多 128 KiB／
128 条。尚无 Windows ACL 实现，该平台明确不可用。配置逐次读取、不轮询，
建议操作者 atomic rename 更新，不通过 Client、模型或 iframe 编辑。
Desktop／Web 正式启动入口只从可信进程环境的
`MORPHZ_APP_COGNITIVE_BINDINGS_FILE` 读取这条明确绝对路径；未设时
不生成配置／凭据。项目 `.env` 的既有白名单不加载这个路径或应用机密，
操作者应在实际启动环境提供配置。两个入口沿同一 domains Host 装配，
私有文件读取与机密／网络检查仍由上述 resolver 执行。
alias 不含凭据引用：secret 轮换不变，issuer／地址／保存方变化产生新 alias。
同一 connectionId 的保存方和 alias 不可改写；接入新地址使用新的本人
connectionId，同一 service／dataAuthority 仍复用原 instance。旧 admission
保留旧连接，旧配置可仅开放 receipt-read；缺失旧 alias 时不回退新地址。
setup、active、receipt-recovery handle 分开，已准备调用保留不可变快照；
旧 alias 只可读取旧回执，不可调用新写入。resolver 选择不是授权，Gateway
仍须先核实际本人、当前连接与命令来源，未撤销连接才可核原回执。
handle 只接受 transport 实际签发且冻结的许可；模块私有 WeakSet 品牌使
结构伪造、复制、继承或 Proxy 包装不能取得私有 binding。品牌不替代本人
授权、实际 connection key、发送 fence 或 TLS／Service 身份核验。

共享 Web Host 的应用接入还须满足操作者批准的 egress policy；普通页面
不能临时指向本机／内网管理服务。禁止 URL userinfo、fragment、查询凭据、
非 HTTPS 协议和跨目标重定向。远端拒绝私网、loopback、link-local、metadata
及等价 IPv4／IPv6 地址；DNS 校验必须约束实际连接，不能先解析再普通 fetch
留下重绑定窗口。响应、超时、并发和解压预算在 Host 有界。
当前传输无排队／自动重试：全 Host 16、每个 tenant 内真实 connection 2
个一次性许可，网关在 admission 前取得许可；完整 deadline 30 秒，headers
8 KiB、wire 512 KiB，并明确拒绝压缩，不进行解压。同步 JSON 处理跨期限
也不得再发送或成功返回。晚 DNS 结束前保留名额，避免连续超时堆积工作。

本机独立 sample 可以明确批准 numeric loopback HTTP 固定端口，仅作为
本机真实链路证据；它不是生产网络认证验收，也不让 manifest 自行开启内网
例外。多 Host 使用同一服务绑定时，各自缺少对应私有配置就明确不可用，
不回退到另一个人的凭据或 Host 本地“相似应用”。

安装声明、本人使用许可、连接使用权与项目原件权限分别核验。B 加入项目
不等于可借用 A 的个人 SaaS 账号。首轮是作者授予 Host 的集成连接，并由
Service 检查每次真实 actor；本人接入关系不自动成为全租户共享账户。
本人同意精确版本的完整声明集合；首轮不增加逐操作勾选管理，但每次调用
仍检查操作属于已同意声明。Agent 可以使用已有授权，不能安装代码或凭据。

面向用户的界面称为「数据访问权限」，避免含混的「授权使用」。这里是
接入第三方应用的业务能力与资料范围，例如读取文档、保存修改或调用已
绑定的账户；不是启用 Agent 创作的开关，也不新增逐任务批准。Human 与
Agent 的业务操作核验相同的真实权限。停用后拒绝新的业务操作与正文读取，
不删除已完成结果或作者原件；已经提交的操作仍需核对真实回执，不声称
停用会回滚。

## 统一入口与可选界面

在已有共享 Application handler 中增加 Human 接入／停用管理与领域调用；
Desktop 嵌入调用，Web 经 HTTP 调用，Agent 经现有真实来源工具适配调用。
不存在另一套仅按钮可用的第三方执行器或一个绕过授权的直连浏览器 SDK。

当前已实现共享 typed DTO 与薄 `CognitiveAppService`，不是另一套业务存储。
可信 ingress 另传已认证 `PlatformActor`；下面的请求 JSON 不接受 tenant、
principal、actor／source、凭据、服务 URL、Host proof 或调用者时间。
完整严格字段以 `core/src/cognitive-app-api.ts` 为准，响应只返回公开白名单，
不交付原 admission 的身份／来源／资源、私有路由或 SQL。

| Service 方法 | 固定用途与边界 |
| --- | --- |
| `list` | Human 读取本人已登记版本与真实可空 grant，Agent 仍读取本人实际 grant 集合；本人连接共同分页，不把所有操作 Schema 常驻模型输入 |
| `describe` | 业务模式仍核当前项目与 active grant；Human 的 `registered-management` 模式仅预览本人登记的精确 hash，不产生操作许可 |
| `install` | Human 安装不可变定义，或以 `register-installed` 登记租户内已知精确定义；可选 GUI 仍需原命令与真实字节证明，不隐式授权或开窗口 |
| `grant` | Human 对本人精确版本 CAS 启用／停用 |
| `connect` | Human 核验固定 service／data authority，使用 Host 私有接入配置，不接受服务 URL |
| `connectionState` | Human 对本人固定连接 CAS 修改使用状态 |
| `invoke` | 精确版本／连接／项目／操作；read 显式 `commandId:null`，副作用必须保留非空原 ID |
| `readObject` | 精确 objectId／opaque versionRef 与有界正文，不以当前版本替代历史版本 |
| `commandStatus` | 核当前真实 caller 对旧命令的读取权，返回持久事实而非重新执行 |
| `recover` | 核旧命令回执，不新建业务调用、换 ID 或把网络异常当 rejected |

副作用响应和回执恢复返回前，再核本次真实 caller 与原固定 admission；旧
Agent admission 的身份不能冒充当前 Human 的身份。同一 Human 可读取自己
旧 Agent 的命令事实，但等待期间凭据变成另一 Human actant／来源不能继续
披露正文。撤权不回滚作者已 committed 的事务，observed commit 与实际持久
状态分别报告；并发补齐后只采用精确匹配的真实终态，不制造交付 ID。
UI 安装 JSON 使用固定 8 MiB carrier，避免转义压缩合法 HTML 容量；定义与
HTML 仍分别服从原预算，其他 wire／正文预算不变。所有入口先 guard 纯 JSON
再独立快照，不执行 caller getter 或 toJSON。

本阶段 Service 已组合实际 Platform／Gateway／UiPackageService 验证，
共享 domains Host 的单例装配、事件恢复和安全关闭已通过隔离实际后端。
公开 Application／Local／HTTP／Remote 现使用同一映射：
`core/src/application-api.ts` 的十个 `cognitive-apps.*` logical 方法，
HTTP 均为 `POST /api/platform/cognitive-apps/<suffix>`，固定 suffix 为
list、describe、install、grant、connect、connection-state、invoke、
read-object、command-status、recover。所有 HTTP 方法沿原 cookie／
Origin／CSRF，拒绝额外 query；Desktop Local 不新增本地 HTTP 依赖。
安装 carrier 8 MiB、其他 JSON body 512 KiB，并检查 fatal UTF-8；这些
传输上限不扩大定义／HTML／正文的原限制。真实 caller 在响应后仍复核。
renderer bridge 的原 ID／取消／代次传输已经独立验证；headless 实际
Runtime 普通输入、后台事项和 infer 已有隔离受控模型证据。此段记录
早期公共入口阶段，当时 GUI 与原窗口尚未接线；当前状态见
[最新交付与剩余](#最新交付与剩余)。

操作发现继续已有 list／describe／invoke 语义，返回确切 app、version、
definitionHash、instance、operationId、Schema、效果与真实不可用原因。
五个身份共同定位操作，不以孤立 operationId 猜版本或保存方。
注册源是已获权版本，不把所有
Schema 常驻模型输入。调用固定同一 gateway，经身份、安装、本人许可、
当前项目／对象、连接与版本检查，分别验证输入和实际结果。
read／objects/read 在实际作者响应校验后、正文交付前再核当前策略与原真实
caller／来源／保存方／精确请求；等待期间撤权不返回旧数据、不重发读取。
许可或连接修订默认不作为隐式 CAS，只有显式请求的 revision guard 才固定
修订；当前授权仍有效且同精确身份时允许无 CAS 的修订变化。该披露门不是
写回滚或取消在途事务，也不能代替 GUI 自身固定 frame epoch 的迟到门。

GUI SDK 仅提供绑定当前 view 的 ready、operations、object exact read、
导航状态与 compose；不接受作者传入 Host identity、endpoint 或 credentials。
消息桥保留 source／opaque origin／channel，并由后端核 view owner、当前
包与精确定义、许可、operation 和请求身份。迟到请求不换到新用户／新窗口。
compose 只准备输入，打开／关闭／安装都不发送消息或启动任务。

作者 SDK 分成无 Node／Host 依赖的协议和校验、可选 browser bridge、可选
Service adapter。示例通过打包后的公开导出接入，自己的数据库与进程独立，
不能 import Host 内部模块、复制 builtin handler，或把手写 postMessage
便笺称为 Agent 业务闭环。SDK 不拥有作者事务或替作者决定备份责任。

当前实验协议包 `@morphz/cognitive-app-sdk@0.2.0` 已可独立严格构建、prepack
为 ESM＋声明、本地 tgz 安装；仅 Zod 4.5.4 为运行依赖。仓库外 consumer
实际安装、导入四个公开入口及严格类型消费已验证，包不含 Host／Node／
数据库／浏览器私有实现或凭据。标准声明库使用 ES2023＋DOM（Zod 引用
标准 URL），不宣称缺少全局类型的任意配置通过。包仍 private、防误发布，
尚未发布 npm；独立 headless 作者 Service 已仅依赖该 tarball 实际测试。
可选 browser bridge 已迁移为原 Document 的一次性同步 facade，不监听
Window 业务或回退旧桥；实际 tarball 消费与 Chromium opaque 沙箱测试
验证逐观察者／解析／冻结／分配／结算退休、原命令 ID、十六 pending 与
独立 native credit。Root 正式组合 300/300，证据及范围见实施记录。
历史：这是 Browser SDK 机制阶段的证据，不以受控 Browser Host 代替真实
授权／业务验收；后续 GUI 接线状态见[最新交付与剩余](#最新交付与剩余)。
领域／UI 业务 wire 仍 v1；安装的旧 0.1.0 HTML／SHA 不自动改写，GUI
作者显式重包并以新一致应用／UI版本升级，旧资料与绑定保留。headless
仅因 npm 依赖升级不必改变业务应用版本；包尚未发布。

### 客户端管理操作的生命周期

私有投影不是登录会话。提示订阅只由真实 validated bootstrap 的中心、
本人和 csrf 元数据拥有；授权失效仍同步清空旧私有树，后续提示仅请求
完整新授权读取。普通同会话重读不重订阅；实际退休后重新验证，即使
token 相同也有新的订阅生命周期。空私有投影不能阻止退出；退出失败
保留原错误，只允许同 epoch、仍挂载 owner 请求一次完整授权重读，不
自动重试退出、不复活旧权限或越过新登录／卸载。这不是保存授权租约。

本人许可和连接的工作区事件现在纳入原共享 Session observer：同一只读
快照摘要覆盖当前 Human 的完整登记／许可与本人连接元数据，不依赖
目录首屏或全租户 access counter。停用／恢复触发 accessChanged，普通
窗口状态保存不退休访问；后端每次请求的许可门仍独立执行。Root 双 SQL
及原事件／导航回归 39/39，见实施记录。此项不创建 GUI owner，也不把
事件通知当作作者业务事务或已披露数据的撤回。

工作台管理复用当前认证 `PlatformClient` 和既有本人目录，不新增数据表、
renderer 数据库、网络路由或独立授权状态。薄管理 owner 只向 Human
界面提供本人定义预览、安装／登记、许可、连接和连接状态操作；Agent
仍使用原业务 adapter，不能借此获得 Human 的管理能力。工厂构造不
发请求，参数在首个 await 前按 Core 契约解析和脱离调用者。

目录／定义读取受当前身份、受保护读取代次、访问范围和 mounted
生命周期守门。访问变化立即取消旧读取；本人身份变化、退出或卸载
退休所有旧操作。内部 pending lease 和已经观察的启动身份只用于
取消与迟到结果守门，不成为身份或授权权威；每次新操作仍须借用
当前实际 caller，并由共享 Human 服务重新核权限。

写操作可能自己触发 access revision 更新。它已取得的真实 ACK 不能
因该更新被误称为未提交；原中心、Human 与认证代次尚未退休时保留
原 ACK，另由原刷新 drain 重新读取目录。刷新失败明确区分
「操作已确认，目录尚未刷新」，不得
把 ACK 换成失败后自动重做。身份退休、取消或超时不证明作者／宿主
事务回滚，迟到结果不发布；没有新身份下的自动重发。

安装 GUI／登记既有定义保留原 commandId 和完整参数。headless 首次
安装、grant、connect 和 connectionState 遵守各自原契约，不能伪造
通用 commandId 或使用领域 commandStatus 代替管理核验。CAS 冲突
只重新读取供 Human 判断，不自动选择新 revision 重试。连接只接受
明确的公开 serviceId／dataAuthorityId 和 Host 私有配置，不让页面填写
路由或凭据；当前十方法没有私有配置发现接口，不虚构可选服务目录。
历史（2026-10-05 管理 owner 阶段）：当时已接到生产 `useWorkspace` 的五个
公开 typed 端口，工作台消费者尚待实现；后续状态见
[最新交付与剩余](#最新交付与剩余)。Root 四十文件 387/387、required PostgreSQL、
零跳过与类型检查通过，其中新管理挂载二十项使用真实 Chromium／React
owner 与受控 logical transport，不等同 native IPC、管理 UI 或原 App
验收；完整范围与失败记录见实施记录，不能由这些规则推定原 App 已接入。

工作台安装重试继续借用既有本机 scoped preference 和窗口草稿身份，不新建
业务表或 renderer 数据库。可选 GUI 安装与精确定义登记的本机重试记录只含
请求 SHA-256 和原 commandId；原始声明／界面文件由 Human 明确选择，
不在这个记录中复制正文、HTML、权限或连接凭据。键按实际中心、Human、
窗口和完整请求指纹隔离，不把相同 app/version 当作相同请求。headless
安装仍遵守原无 commandId 契约，以不可变声明识别重复安装。

安装参数先按 Core 同步解析、脱离调用者，再计算不含 commandId 的完整
请求指纹；旧记录存在时复用其原 ID，格式错误或存储失败就阻止发送，不
默默生成新 ID。共享本机偏好层提供独立严格读取，区分确实不存在、损坏
JSON 与存储异常，不改变旧宽容读取的行为；窗口草稿身份须实际存于当前
sessionStorage，不能用临时 UUID 代替可重开的身份。失效／取消在哈希后
再次核验，不能把旧面板的选择发给新身份。记录保存成功才允许沿现有
管理端口提交，不在重开、刷新或选文件时
执行安装。真实 ACK 后只删除仍匹配本次原 ID 的记录；失败、回执未知或
面板关闭保留它。重开后 Human 明确重新选择相同文件／登记信息，复用原
命令核验，不自动恢复提交。独立准备层已实现，Root 三文件 39/39、零
跳过与全工程类型检查通过；新测试沿实际 bundle、独立窗口 VM、真实
WebCrypto 和受控存储，不是实际 SQL 安装、工作台组合或原 App 界面
验收完成证明，完整范围见实施记录。

安装与连接的严格清理均先核两个既有本机存储前缀；存在的每一份都须
匹配原记录，写前复读原始字节。不因当前前缀遮住旧前缀而删除另一尝试。
原宽容偏好读取和普通清理保持不变；本机比对不是跨窗口原子 CAS。

### 连接创建回执与关闭后的恢复设计

历史（2026-10-05 创建回执／准备层阶段）：当时已实现 Host 创建回执、本机
原请求准备与只读查找，管理面板完整组合尚未验收；后续状态见
[最新交付与剩余](#最新交付与剩余)。以下仍约定恢复流程，公开 connect
请求与响应保持不变；它表示 Human 明确提交或按原参数重试创建，不是
缺回执时绝不创建的只读查询。没有回执不证明失败、未提交或没有在途请求。

连接及创建事实仍由 Platform 的关系存储负责。复用既有 command_receipts，
不新增表、renderer 数据库、领域执行 admission 或第二份连接目录。
内部 operation 固定为 cognitive-app-connect-create/v1；回执键为
cognitive.connect.v1: 加完整 SHA-256，摘要输入包含该操作域、实际 tenant、
实际 Human principal 和原 connectionId。冒号不能由公开 commandId 正则
构造，避免其他业务命令占用该内部域。request_hash 绑定操作域、实际 Human
owner 和完整原 Core connect 请求，保留可选字段的原缺省；不加入 CSRF、
当前目录修订、Host alias、时间或后来的许可。result_ref 只保存原 connectionId。
既有主键与索引即可支持精确查询，不改历史 schema 或迁移旧连接的回执。

Host-only readCognitiveAppConnectionCreation 每次重新核实际 Human，严格
检查回执的 operation、principal、request_hash 和 result_ref；命中后核保留的
固定版本并读取本人连接当前 state／revision，核原 app／service／保存方，
不披露私有 hostBindingId。已关闭许可、停用安装或不可用实例不被重新激活。
缺少连接、错误回执或固定关系不一致是完整性错误，不能回落到另建连接。
Agent、provider 和其他 Human 不从此取得管理读取能力。

Gateway 先按此端口查成功事实；命中不再 describe 或选择新路由。缺回执
才沿原许可准备、私有绑定和只读 describe 取得握手证明。内部创建 envelope
包含完整原 request、proof、verifiedGrantRevision 和 verifiedActor；这些都
在第一个 await 前严格解析并独立复制。当次握手身份与实际 Human 必须
吻合，不能把另一身份的 Host proof 提交过来。原请求的许可前提与当次
准备得到的许可修订分开，后者不能替换原请求后参与持久摘要。

真正创建事务先取原统一 receipt 锁，再检查同一成功事实，命中先于 active
grant 检查并只返回当前元数据。仅未命中时核 proof 与完整公开目标、原许可
前提和当次 verified CAS，再创建连接、同事务写回执并推进一次 access revision。
SQLite 沿原 BEGIN IMMEDIATE；PostgreSQL 沿原 tenant／receipt-key advisory
锁，再借用原 consent、authority 和 connection 锁。并发 describe 的两个请求
只创建一条连接、一条回执；重放不写、不通知、不启用。旧连接没有成功回执
时同 ID 仍冲突，不推断原尝试、不补造历史。保留原连接生命周期，不新增硬删除。

本机仅保存有界的公开待确认请求、原 connectionId 和摘要，按实际中心、
Human、持久窗口身份隔离；不保存 URL、alias、凭据、正文或授权权威快照。
查找键固定 app／version／定义 hash／service／保存方，排除候选 ID 和许可
修订，以便目录刷新后仍找到旧尝试。记录仍保留完整原 CAS，不依当前许可
静默升级。严格解析、完整摘要及原目标核验失败就阻止发送，保存并回读成功
才允许提交。重新选择目标遇旧记录时先展示原尝试，不自动 POST；Human
明确点「按原请求重试」才使用原 DTO／ID。关闭、重开、未知结果与取消都
保留记录，明确选择不同目标才是另一尝试。真实 ACK 先按原 scope 比对并
清理本次原记录，再判断界面是否存活；清理失败不改写提交事实或自动重发。

即使当前许可已关闭，Human 也能明确「查看原重试记录」。这只沿固定
本机 scope 查找和校核，不保存新记录、不生成连接 ID、不调用后端；没有
记录就说明没有可恢复的本机记录，不推断创建结果。找到后保留原 DTO／
CAS，后续原请求重试仍由 Host 判断已提交事实与当前首次创建权限。

原请求没有成功回执且许可修订已经变化时，旧 CAS 可能持续冲突。Human
可明确选择「不再重试」并确认风险：原请求可能已经提交，放弃本机记录
不会撤销旧连接，之后另建可能产生第二条连接。该动作仅按固定 scope、
目标、完整摘要和原 ID 比对后清除本机记录，不调用 connect、撤权或停用，
也不把原请求标成失败／回滚。记录已被别的尝试替换时不删除；当前界面
仍等待写入时不能放弃。新的连接须另一次明确选择和提交，不自动生成或发送。

原等待已取消或超时时，旧清理能力不能再用。Human 确认放弃后，以
新读取生命周期只读查找，核完整原请求、原 ID、当前实际身份和选择
仍未变化，才清理该原记录；不采纳另一尝试再顺手删除它。该读取同样
可取消，不调用 Host 或产生新尝试。

实施验收须覆盖实际 SQLite／PostgreSQL 的重复、并发、失联后恢复、撤权
或停用后重放、完整请求冲突、错误身份／回执、旧无回执连接、握手期间变化
以及 CAS 回滚；沿现 Local／HTTP／Remote 公共 connect 验证不增公开权限。
管理页另验真实浏览器的关闭／权限刷新卸载／重载后原 ID 显式重试。受控
组件测试不能代替同一个用户原 App、作者网络和跨宿主验收。

### 可选 GUI 的宿主装配决策与分层历史

以下保留 2026-10-05 至 2026-10-06 的独立叶验收与当时待办，不将单一叶
当完整 GUI 验收。生产装配的现状见[最新交付与剩余](#最新交付与剩余)。

历史（独立作者包阶段）：作者可选 GUI 已交付，当时不代表宿主接线完成。原 headless 1.0.0
定义原字节保持；仓库外真实 SDK 0.2.0 tarball 安装、固定 esbuild 构建
自包含 HTML 与 1.1.0 一致 UI版本／实际 SHA。作者服务默认仍 headless，
仅显式 `--gui` 静态支持两版，在原 schema／原事务追加精确定义，不
改保存方、原文、ACL、旧命令或回执，同版 hash 冲突原子拒绝。

GUI 首次仅接 context；列表、读取、创建、修订、状态／回执、打开、
引用与记住位置皆显式点击。原件版本 opaque，不读 latest、不复制正文
到 Host；正文安全 textContent，保留原始换行。未保存编辑需确认离开；
未知写保留原 commandId／草稿、锁住重复写，不自动重试。只在当前
Document 内存保留编辑，不冒称跨窗口草稿持久化或交易取消。
Root 独立六文件组合 96/96 含新作者九项，另相邻七文件 75/75 含原作者
十项；打包／作者 SQLite 双版本与 controlled Host 的 Chromium Document／
SDK／native port 机制分开注明，不假称后者有生产 HPA／Platform SQL。
实际明暗宽窄截图已查看，未改宿主 UI 或虚构后台进度。

#### 本人精确窗口定位（共享 API 已验收，2026-10-06）

现有通用 app-views.list 有意排除认知窗口，不能把空列表当成不存在。
六项认知窗口入口又要求已知 viewId；恢复不能猜 ID、取最新版本或调用
launch(0/0) 探测并暗改保存方。补一个 Human-only 只读
`cognitive-app-views.locate`，不增加 guest／Agent 工具或领域 operation。
请求严格为 `{projectId, appId, version, expectedDefinitionHash}`，hash 必填。

响应固定为 `{slot:{projectId,appId,version,definitionHash},view:null|{viewId,
viewRevision,status,binding:null|{bindingRevision,connectionId,instanceId,
serviceId,dataAuthorityId}}}`。只披露真实本人槽／绑定标量，不读或返回
导航 state、HTML、Host alias、密钥或业务正文；输出不是权限租约。
实际 Human/HPA、项目 reader 和本人精确登记／声明 hash 在原只读
repeatable snapshot 内核验，以既有唯一键
`(tenant,Human,project,app,version)` 定位。连接不属于此唯一键，故请求
不按希望使用的 connection 过滤，也不假造多个连接窗口。

closed 行仍占槽；binding:null 是真实存在但尚未认知绑定的历史槽，不是
absent 或允许旧桥。仅 null 可在用户显式打开时尝试原 launch 0/0；并发
创建的冲突不自动重试。closed 的恢复不后台重开，显式打开使用真实
CAS。绑定不同或为空必须保留实际槽和 CAS，不自动 bind／换保存方。
项目 reader 可读取归档／删除项目的恢复元数据，原 active-project
readUi／launch 门保持，不能凭定位结果 mount。定位不写 command receipt、
view、binding、grant、connection 或导航修订，无 schema／迁移。

Core strict DTO／方法映射、Platform 精确只读查询、原 ViewService 和
ApplicationSession/HPA 构成共享链；Web／Remote 走原认证 JSON 路由，
Local 直接同一 Application。后续实际 owner 在 await 前捕获原导航
incarnation／generation，迟到定位仍需当前授权投影；prefs 不是活 owner。
验收须包括双 SQL／三宿主的 absent/open/closed/unbound、不同绑定、
外人／跨 tenant／项目／旧 hash、并发冲突和后续旧 CAS、归档只读而
不能执行、身份切换迟到结果、原行不变及零业务／UI字节调用。
共享 API 已实现。Root 冷审并独立正式组合六文件 96/96，required
PostgreSQL、零跳过，其中定位新五十一项实际运行 IdentityCenter／HPA、
SQLite／PostgreSQL 和 Local／HTTP／Remote；其余组合项分属草稿／作者
包机制，不合称整体 GUI。测试核原行不变、零业务／UI字节调用、本人
登记／项目 reader、闭合与未绑定槽、两个版本／项目、并发 CAS、三入口
真实登录换代／撤销及读取后取消。Service 另防御受控矛盾 DTO，明确不是
SQL 产生的真实矛盾行。全工程类型与生产构建通过。原缺方法及 tracked
Host 漏映射的 RED 保留；定位不等于生产 owner／GUI 接线完成。

后端生命周期和界面消息分层，不扩充作者的权限声明或另造业务目录。
六方法 Human 窗口 facade 已实现并独立验证：同步严格 DTO、原 mutation
receipt、双 CAS 及 actual Store 字节授权门。Root 七文件 86/86、真实
required PostgreSQL、零跳过；全工程类型检查通过。该阶段仅是后端
生命周期，不是执行 iframe。独立 Human 公共入口现已接入：固定六个
`cognitive-app-views.launch/bind/read/read-ui/save/close` 方法，HTTP 均为
`POST /api/platform/cognitive-app-views/<suffix>`，沿原 cookie／Origin／
CSRF 与无额外 query 规则。Local、HTTP、Remote、typed renderer 复用
同一 facade；不把窗口方法加到业务十方法或作者 Browser 八方法中。
UI read 的成功 JSON 有独立 8 MiB 有界 UTF-8 carrier，原 HTML 的
1,000,000 字节上限不变。Root 十三文件 176/176、required PostgreSQL、
零跳过及全工程类型检查通过；新二十八项实际双 SQL 与 Managed Store，
八项为明确传输 UNIT。authenticated resource 已独立接通，只读原件的
导航／草稿已接入共享工作区；当时作者 iframe 尚待接入。这是公共窗口
入口阶段历史，不由此单独宣称作者 GUI 完成；当前见
[最新交付与剩余](#最新交付与剩余)。

| 边界 | 最小职责 | 保持的既有行为 |
| --- | --- | --- |
| Human 窗口 facade | locate、launch、bind、metadata read、UI read、save、close；同步有限 DTO、原命令 ID、窗口／绑定双 CAS | 复用 Platform 窗口表与真实 UiPackageService；只读 locate 不是许可租约，固定 mutation receipt 不假充最新窗口状态 |
| 固定 Document consumer leaf | 使用既定八方法 Browser SDK；每次从真实窗口绑定确定目标，复用同一领域 Service | 不挂旧 unsafe prototype／UI-only bridge，不把作者 JS 加载到 Host |
| 原导航／草稿 owner | 接受同一内容目录的精确应用原件 locator；compose 只准备未发送草稿 | 保留内置应用的数字修订、原 scoped 草稿和返回控件，不复制第三方正文 |
| 同一目录与通知 | 安装、本人许可、连接和 own bound-view 的真实投影；变更仅作失效提示 | 不以旧 installer-only UI 授权代替认知 grant，不轮询或新增 Renderer 权威 store |

历史（独立草稿准备 leaf 阶段）：当时生产 owner 尚未装配。它接受当次已核验
readUi 来源、当前真实 view 工作面／原草稿 key，以及 owner 捕获的
incarnation／generation／身份／草稿拥有方 lease；这些不能用持久 prefs
冒充。原件先走真实目录 locator，版本仍 opaque；无原件不猜内容 ID。
await 后和原 functional updater 内均核 lease，从实际最新正文追加，
保留设置、附件、共享引用和其他草稿；专用请求／不同原件版本拒绝。

接入使用原 `draftCommands.writeInputs`，不经过会二次克隆原件引用的
手动编辑 decorator。React StrictMode 的 purity 重放可以忽略最后一次
计算结果，因此 ACK 只接受原 layout 已提交对象命中本次候选引用；不
使用 render 快照、JSON 相等或 localStorage 当证明。flush 内未发布的
延迟 updater 封口，不能在拒绝之后再改草稿。`prepared:true` 是本次
输入准备的发布确认，不是磁盘保存确认，不自动发送或变更授权。
Root 实际 Chromium／StrictMode／原 public writer 与 layout 十一项＋
parent、纯 unit 七项均通过；元数据与 locator 明确受控，该叶阶段的原
lease 接线／跨宿主业务尚待验证。真实 StrictMode 引用误判 RED 已保留，
后续范围见[最新交付与剩余](#最新交付与剩余)。

生产 owner 的装配继续复用原 `prefs.cognitiveLocation`／trail／intent，
位置扩为精确 original 或 view slot（project/app/version/hash），只存
位置、不存正文或权限。新只读 view owner 在原 private boundary 内，
捕获真实 center/Human/CSRF、私有 incarnation、已提交阅读 epoch／位置；
恢复先 actual locate 后 exact readUi，null/closed/unbound/失效明确呈现，
不自动 launch、grant、connect、bind 或改 prefs。未执行 GUI不伪造窗口。
明确点击打开才可原 Human mutation，并发／不同保存方不后台重试。

Document 展示仅借既有应用画布样式，不影响 builtin／旧 sandbox。主题
与显隐只更新 presentation，普通 workspace change／自身 saveState
不得每次重挂文档；身份／授权清树、固定绑定变化或实际 owner 退休则
同步 abort。compose 当次已授权 source 可携自身保存推进后的 CAS，不
固守初始 revision；仍核同一 owner/view/binding/authority/许可连接前提，
最新输入 context／持久 draftOwner 与 actual layout 引用在 updater重查。
这段是实施约束，不把新 hook 或 props 当权限租约。

历史（2026-10-06 channel 并发修复阶段）：已修实际 own save／presentation 旧 CAS 竞争。语义相同
展示不重复门；真主题只合并一个最新投影，待原保存最终门确认后按已
ACK CAS 授权，不能请求任意 latest。先前 init 在途先完成再 mutation；
隐藏即时取消，未知保存丢缓冲并退休，不猜 CAS、不重试。仍守原十六
在途预算／三十秒期限。Root 独立五文件 119/119、required PG、零跳过；
新十项为 UNIT，另真实生产 App 双 SQL happy 的同 Document save2／
亮暗／compose／终结原件通过，整组当时为 3P1F，订阅恢复缺口另行修复。
这不是该阶段完整 GUI／原用户 App 完成声明；后续终态见
[最新交付与剩余](#最新交付与剩余)。

历史（2026-10-06 独立 React 展示叶阶段）：只借原 application-host／pane／frame 样式，
初始创建等父 layout 发布，固定原 source／owner；普通回调替换不更新
权限，实际失活／卸载同步 abort，迟到 ready 不复活。真实双 SQL/HPA
认证资源、Chromium／StrictMode、公开 SDK／native port 七项含父测试
通过，Root 七文件合验 109/109、required PG、零跳过与类型／格式通过。
该叶的父 owner 是受控 React，compose／openObject 未实作；当时生产
App 自有 save／展示并发 RED 另在 shared channel 修复，不算本叶完成证明。
后续生产业务证据见[最新交付与剩余](#最新交付与剩余)。

只读位置／view owner 叶已实现：同一位置 DTO 增加 strict view slot，
原 original 读取对合法 view 保持 idle；restore actual locate→readUi，
absent／closed／unbound 如实阻断输入，不做 mutation。React layout 生命周期
与原身份／位置／读取 epoch 门退休旧 lease；当次可信 readUi 的自身新 CAS
可推进，但固定绑定、定义／字节、保存方、许可与连接修订不可改变。
Root 冷审九路径，正式联合九文件 120/120、required PostgreSQL、零跳过；
其中 view 新六 unit＋十四真实 Chromium／StrictMode 项的服务／owner
回调明确 controlled，其余一百项为原读取和实际作者跨适配器链。
联合全工程类型与十四源文件格式通过。这是独立读取叶，不等于生产
App 的 mount、真实 private lease 接线、业务 HPA 或作者执行全部验收。

显式打开叶现已独立落地。只定位同完整保存方 slot：open 只读，closed
使用确切现有 CAS，人明确打开的 absent 才 launch 0/0 且核 1/1 回执。
最后仍核原 readUi 的字节／身份／许可门；unbound、另一保存方、矛盾
receipt 或 source 不授信，不后台 bind／重试／改写 prefs／回滚未知副作用。
Root 两路径冷审，七文件正式 109/109、required PostgreSQL、零跳过；
新十二项明确 finite UNIT，其余为原叶与原受控 App 回归。类型、五源
格式通过，不冒称该新叶自身已走真实 SQL／原 App／native 导航。

`openObject` 是可终结调用 Document 的精确原件导航。只有原件已由原
layout owner 实际发布、源 Document／owner 仍有效且末尾授权门通过时，
才可返回 `opened:true`；它不承诺离开窗口后的响应或 JavaScript 后续执行。
生产导航提交后立即退休源 GUI，不为 ACK 并列保暖、延后导航或设 drain。
无回包、disposed、unavailable 或超时不证明导航未发生，不自动重试，也
不撤销真实发布事实；导航无领域 commandId，不能套用写命令 recovery。
保存或确认放弃作者编辑须在调用前完成，不能依赖 await 后保存或清理。

验收核原获权原件对象引用、完整 locator、epoch 与目的地的实际 layout
提交；排队 prefs、函数返回或 JSON 相等不是证明。随后核目标原文可见、
源 iframe／channel 退休、零迟到成功 ACK／自动重试及原草稿／Session 不变。
前置拒绝／取消／新导航抢占则不得发布或记录旧目标。已销毁 Document 的
Promise 可无可观察终态；存活受控壳的成功 ACK 不是生产终结导航验收。
此处规定语义；在该独立导航叶阶段，生产 publisher 和原 App 验收尚待
完成。当前生产接线与原 App 的不同状态见[最新交付与剩余](#最新交付与剩余)。

历史（独立三 adapter 业务壳阶段）：不以受控业务 DTO 冒称实际
闭环。真实作者 SQLite、Platform SQLite／PostgreSQL、IdentityCenter／HPA、
Managed UI bytes、公开 Web／Local／Remote adapters、固定 Document／SDK
与原 public draft writer，共三入口新三十二项及作者原包十九项通过。
Root 冷审三路径，独立联合九文件 120/120、required PostgreSQL、零跳过；
三十二项核新建／修订／历史 V1 重开、实际提交后丢回复原 ID 状态／回执
恢复、真正 layout 草稿引用、最新设置／附件／共享引用保持、零输入和
Runtime ledger变化。许可循环后旧 Document 真调用仍拒，关闭真窗口后
作者读取拒绝，显式按真实关闭 CAS／当前许可重开，不重放 0/0。

浏览器 private owner 与 Local／Remote delivery 壳明确 controlled；Local
实际 embeddedResources 直取字节不走 application HTTP，Remote 实际认证
resource 入口，二者自动壳不等于 Electron custom origin。openObject 显式
拒绝，未并列保暖制造导航 ACK。没有把测试壳、组合项或这三十二项算作
原 App mount／native／终结导航完成。该阶段剩余接线的后续证据见
[最新交付与剩余](#最新交付与剩余)。

历史（独立 consumer 阶段）：当时尚未生产挂载。只用实际 App origin
下固定认证 resource URL、原 outer WindowProxy、当前 owner／signal 和
唯一 proof／一次 native peer；不使用任意 src、Window业务、旧 raw 或
fallback。parser-ready 而非 load 发初始化，绝对 30 秒到实际 init；
初始授权拒绝及 signal／generation／mount／deadline 失活同步清 iframe、
私有端口和 timer。shared listener 不清其他 mount 的合法 port；复制
proof 的实际 opaque作者和自己未知字段 peer 拒绝，正常 DOM 保暖。

presentation 合并 channel 当前已 ACK 的 CAS，不用初始 source 覆盖自己
save2；显隐不换固定文档，隐藏操作拒绝、恢复仍同 CAS。初始 channel
authorize 忽略 abort 也清原 timer；复插同 iframe 的新 WindowProxy 不被
接纳，guard 同步 abort 后返回旧 true 不得重新挂载。Root 冷读并独立
六文件 106/106、required PG、零跳过；新二十二项实际双 SQL/HPA/Store
资源、readUi/save／撤 grant 和 Chromium packedSDK/native机制，作者
业务结果明确 controlled。Root 类型及四文件格式通过，原失败可重放。
不把测试壳、source props、ready、端口清理当完整授权、队列 GC、互端
业务同步取消或生产 App/native consumer 的验收。

窗口 facade 的输入不得包含 actor、byte owner、Store 路径、endpoint、凭据
或 caller 时间；Host 产生时间并从当前 Human session／HPA 取得身份。
metadata read 是本人窗口元数据读取，不代表当前 frame 可执行；UI read
必须走实际当前许可／连接、精确绑定、包版本和完整字节授权门。关窗可在
许可已停用时关闭自己的窗口，不自动撤销已经接受的领域工作。

iframe 请求不自行选择项目、安装版本、保存方或连接。Host 固定当前
session generation、导航 epoch、view／binding revision、定义 hash 及
实际 authority，并在异步返回后再次核验。重绑、关闭、撤权、身份变化或
文档再次加载退休原 channel 和 pending 集合，迟到正文不披露，新文档不
自动获得 init；已有副作用事实及原 ID 仍留在领域账本，不重新 invoke。

独立 `cognitive-browser-channel.ts` leaf 已实现上述消息生命周期，保持
SDK 的十六 pending／三十秒预算，并在初始化竞态、导航 CAS 及 monotonic
返回门处拒绝旧结果。十八项为明确控 Window／authority UNIT，合并旧
SDK Browser／打包消费回归 29/29、零跳过、全工程类型检查通过。
在该独立 channel 阶段，尚未挂载生产 consumer，author DOM／owner 的
compose 接线待验收；不能把单一消息叶或只读原件页称作运行中的作者 GUI。
当前接线状态见[最新交付与剩余](#最新交付与剩余)。

独立 `cognitive-browser-router.ts` 已将八方法映射到同一 Human 服务。
窗口的定义、authority、项目、连接与许可固定；每次请求及返回都核真实
UI read 和双 CAS。保存使用原回执与原 state，不拿最新 head 冒充 ack；
状态／恢复不重发原操作。原件打开及 compose 保留精确 object ref，
交给可信 owner，compose 只准备未发送草稿。新十四项中十二项为受控
端口 UNIT、两项实际双 SQL Human 窗口／保存／撤权链，owner 回包仍
受控。Root 五文件 54/54、required PostgreSQL、零跳过及全工程类型
检查通过；在该独立 router 阶段，consumer／owner 接线与原窗口验收尚待
完成。当前状态见[最新交付与剩余](#最新交付与剩余)。

字节载体现已复用既有 authenticated resource 的 HTTP／Electron 两个
adapter，固定 `/api/cognitive-app-view/<viewId>` 及两个精确修订 query，
GET／HEAD 通过同一 bound owner／许可／连接与实际 Store 门，发送共享
完整 CSP／权限策略。Desktop 没有新增 HTTP server，也没有 srcdoc 或
HTML 包装。1,000,000 UTF-8 字节、原 BOM 和 SHA 保持不变；Remote
有界逐 chunk 读取、三十秒 timer／monotonic 门及失效后的清理。
Root 十五文件 166/166、required PostgreSQL、零跳过及全工程类型
检查通过。新三十四项为实际双 SQL／HPA／Store／传输端口，六项为
受控流机制 UNIT；不是执行 iframe 或原 App 的证据。任何未来包装
改动都须独立声明；CSP 的 header-only sandbox／frame-ancestors 不得
冒称能由 meta 等价替代。

实际浏览器必须验证外部资源、fetch、form、嵌套 frame、作者 meta／base
和 JS 自导航的边界。共享 CSP 及 channel 退休不证明任何外部自导航请求
都从未发出；普通 Web iframe 不因此宣称拥有这样的能力。再次 load 禁止
续授旧桥，导航防护与消息权限分别验收，不以静态字符串过滤冒充 JS 隔离。

2026-10-05 的独立 Chromium 安全回归复现了未提交挂载原型的入口风险：
作者在首个 load 前替换文档，可能使新文档收到旧 init；仅用 CSP 精确路径
包装也不足，允许路径的真实 302 跳转仍可把握手送至替换页面。正式隔离回归
24 项中 20 通过、4 失败（含父项），失败原件保留；javascript 用例尚未
证明实际重写，不能把它算作已证实漏洞或通过。该原型不接入生产 consumer。
[CSP 标准的 URL 匹配](https://www.w3.org/TR/CSP3/#match-url-to-source-expression)
仅在 redirect count 为零时检查路径，不能把路径白名单当作 Document 身份。
[HTML 消息标准](https://html.spec.whatwg.org/multipage/web-messaging.html#posting-messages)
中的 WindowProxy／异步投递也不固定其原 Document；opaque origin 的 `*`
目标尤其不能证明接收页面是原字节。

历史（2026-10-05 安全装配模型阶段）：当时须先做独立真实浏览器证明。Host 固定代码的
可信 wrapper 使用自身 header CSP，不放宽主 App 策略；原作者 UTF-8 字节
与哈希独立保留，经安全编码承载进 opaque srcdoc，不拼进 wrapper 的 JS
字符串。Host prefix 必须在任何作者代码／事件处理器前执行，创建并私藏
Document-owned port，固定一次性 proof 和实际 inner source／opaque origin
后仅消费一个 peer。proof 本身不是独立权限凭据；安全依赖可信前缀先执行、
先排队的一次端点与当前真实身份／窗口 gate，拒绝 guest 自报第二 peer。

就绪由原 Document 的 parser-ready 和端口守门证明，不由 iframe 首次 load
授予。SDK 只取得不可重配置的 document-local 同步 facade，不得到原生
Host port；send、subscribe 与入站发布都在同一同步段先检查文档。不得再
用第二异步 SDK port 转发正文，或退回 Window 消息发送 init／context／result。
现旧 UI-only 协议保持独立，新 cognitive 装配没有该回退。

前缀须先捕获原生 Document、root、doctype、observer／port 等所需方法；
Document direct childList 移除原 root／doctype 即永久退休，包括同一 turn
复插原节点。每次 ingress、egress 和 factory 调用都先同步处理 takeRecords
再检查对象身份；不能只依赖较晚的 observer callback 或检查当前节点仍在。
普通 body／组件重排不退休。doc.open、真实 javascript 重写、导航、原生
prototype 污染、复制 proof／迟到 peer、慢正文返回及正常 DOM 更新均须
实测；close port 不被当作清空远端消息队列或撤回已披露数据的证明。
此边界防止另一 Document 继承旧 Host 能力，不承诺阻止已获权原作者故意
代理本来获准的业务操作。该模型不新增业务授权、作者 endpoint／actor、
任意宿主代码执行或 Desktop HTTP 依赖，未通过证明前仍不装入原 App。

上述隔离原型现已有新 20 项纯字节与实际 Chromium 证据；Root 独立组合既有
channel／router 共三文件 53/53，零失败／取消／跳过，类型与专项格式
通过。新原型只使用受控同步 SDK／Host，不代替实际公开 Browser SDK、
领域操作或 native 验收。原 FIRST 至 SEVENTH 失败日志保留；真实
JavaScript URL 重写仅在明确的非生产 sandbox 对照中执行并核退休，
原 opaque sandbox 中浏览器未执行 URL，单独记录为机制观察。
实际 doc.open、同 turn 节点复插、原生方法污染、慢正文、复制 peer 和
正常 DOM 更新均有对应实测，不将 close port 当成消息队列清空。

### 作者文档的共享资源设计

固定包装器已移至共享 Application，Web 旧路径只 reexport，不拥有 HTML
构造或字节权限。Core 已定义专用只读 `/api/cognitive-app-document/<viewId>`，
严格接受窗口／绑定两个确切修订和唯一 `documentProof`；拒绝额外或
重复 query、片段、URL 凭据及非法 nonce。proof 由可信 consumer 为每个
文档生成，属于一次端点的传输关联，不是凭据、安装许可、业务授权、
mutation hash 或数据库状态，不能绕过当前 session／view／binding 门。

原 `/api/cognitive-app-view`、公开 readUi DTO 和 Remote 有界原字节读取
保持。认证载体的接线修正（2026-10-05，已实现并独立验收）：固定包装
投影放入 UiPackageService 的同一私有不可变字节读取管线及 SAME HPA
会话，不暴露可由 UI／caller 提交的构造 callback。原 Store 校验完成后
生成固定包装，SHA await 结束再次执行原完整 prepareCognitiveAppUiRead
快照比较，复核 Human、项目、grant、connection、安装字节与窗口双 CAS。
普通窗口 metadata read 可在停用连接后保持可读，因此不能充当这项
披露许可检查；单独的 Local generation／Remote epoch 也不够。

HTTP 与 Local 调同一私有 ApplicationSession 文档资源能力，不新增
公开 applicationMethods 或 readUi 字段。Remote 直接有界读取认证的
专用包装 endpoint，不先读取 raw 再于 Host 构造；reader 只允许内部
固定 raw／document 两种描述，不开放 caller URL、header 或预算。
Desktop embedded 使用 Local／Remote 的已构造载体，不增加 HTTP
server，不在最终权限检查后再次等待摘要。响应适配器只同步验证字节、
当前身份／取消并披露，不把请求初始许可当作异步后的披露许可。
HEAD 也走同一门，返回实际包装字节长度，不执行作者代码。

认证适配器 Root 正式四文件 127/127，零跳过：Local 三十四、HTTP
三十八、Host 十五与旧 raw 四十。真实双 SQL／HPA／Store／HTTP 及
资源适配与明确的 Remote 单元故障注入分开留证，实际 digest 后撤权、
close、重绑、停用连接、membership／logout 和 HPA 到期均拒绝旧载体。
原 public DTO、方法表、旧 raw 字节与私有能力 cleanup 保持，作者领域
业务调用为零；这些资源测试不执行 GUI 或代替 SDK／原 App 验收。

作者上限仍为 1,000,000 个 UTF-8 字节，BOM、原字节 SHA 与安装证明
不变。包装载体单独验证 1,500,000 字节上限：当前最大作者字节与
128 字符 proof 在当前 v2 实测为 1,343,325 字节，包含 Base64 扩张和 9,989 字节
固定开销；该预算是工程决定，不扩大原作者或消息预算。生成后仍须
验证实际 UTF-8 长度，未来固定前缀增长也不能绕过该门。

共享资源叶层 Root 正式四文件 61/61，含新纯叶八项及原 53 项回归，
零跳过，类型、生产构建和专项格式通过。原 Web API 的异步拒绝语义
和固定前缀字节保持；原始失败保留在实施记录。这里只交付单源构造与
严格资源契约；其后的认证适配器另验收如上，仍不代表真实 SDK 或可执行 GUI。

可信外层只执行固定 Host 代码，使用专属 header CSP；不更改主 App
策略，不给外层加会使它失去可信 origin 的 sandbox header。只有原作者
inner 使用 opaque sandbox。Host 接收 peer 须核实际外层 source／origin、
nonce、单次消费和当前真实 owner；作者不能用复制 proof 的新页面续授。
真实 SDK 只能领取固定 document-local facade，不退回 Window 消息或
第二个 SDK port；每次 context accessor、观察者注册、逐个观察者通知、
结果解析／冻结／accept 和发送均需同步文档守门。SDK 十六 pending 不
等于原生端口队列有界，private ingress 背压必须另行证明后才接 consumer。

原生端口背压的实施模型（独立端口阶段历史；当时 consumer 未挂载）：固定前缀和可信 Host endpoint
各持十六个发送 credit，只有可信端点处理完一个有界 wire frame 后才
返还一个 credit；确认使用单调连续序号并核实际未偿发送，重复、跳号或
超前确认不能增加窗口。该确认是传输消费，不是业务 ACK、commit 或许可。
作者仅能通过固定 facade 发送字符串，外层总是包装为 wire，不能注入
private credit／parser-ready 控制帧或得到原生端口；控制帧不交作者观察者。

发送没有 credit 时同步拒绝，既不加入 JavaScript 待发队列，也不自动
重试。每个方向最多十六个未消费 wire，各自不超过原 512 KiB／深度／
节点预算；返还控制帧亦受对应未偿发送限制。接收回调前后再次同步核
文档，作者观察者重写 Document 时不能继续确认或发布。Host 无可用
发送 credit 时让现 channel 安全退休，不缓存私密结果或伪造业务回滚；
已受理写入的原 ID／回执继续属于既有领域账本。

Host 在 parser-ready 前不发送 wire；接收仅准一次严格的既有 SDK connect，
此时原 channel 尚未 loaded，不授权或发布 init。其余早发业务帧退休。
各方向的 native 队列分项上界为十六 wire＋十六反向确认，作者至 Host
另有一个 parser-ready；不能简写为“整个原生队列最多十六条”。
单端退休只关闭本端并阻止本端再次交付，不能推断另一端立即清除
全部业务 pending；SDK 本地退休回调已实现并实测清本地等待，在该端口
阶段 Host owner／channel 联动尚待接线，当前见[最新交付与剩余](#最新交付与剩余)。
仍不发送新的互端退休控制或取消命令，
不能把 MessagePort.close 当成 native 队列回收证明。

这是原生消息队列与 SDK／业务 pending 两个不同边界；不是承诺阻止
作者在自身 renderer 无限循环、任意分配内存，或撤回已披露字节。
实际同步 burst 绕过 SDK、延迟端点、非法／重复 credit、失效文档及
正常往返均需证明后再接生产 consumer，不能只由 pending≤16 推断。

Root 独立正式组合中的本阶段五文件 67/67、零跳过，包含原型二十、
纯资源八、新 Chromium 六、Node 端口三十和真实 paired Chromium 三项；
另行原生机制一项范围不相混。
新 Chromium 实测绕过 SDK 的千次 burst 限十六、显式恢复不重放、
重复 credit 退休、数组形伪帧隔离与观察者同步 doc.open 后不确认；
两个受控 guard-removal mutant 实际触发错误交付／credit，原 RED 与
mutant 定位错误保留。Node 三十项中四项为明确的受控描述符单元，
其余真实原生端口。paired 三项实际加载完整固定字节与 header，生产
Host endpoint 双向 burst 与 FIFO credit 恢复通过；Doc 方向暂停使用
明确的受控 native receive-start gate，不造 ACK 或消息。这些证据不代替生产 SDK、业务 consumer、
领域业务或用户原 App 验收。私有端点尚不进入公共应用接口。

另行实际 Electron 机制已通过：原生产 main／scheme／embedded adapter，
单 owner `morphz://app`，外层 source／origin／proof／单 peer 匹配，作者
`null` origin、复制 proof 的伪 peer 被拒。完整 GET／HEAD／frame GET
字节与 source shared builder 一致，原文 DOM 可见、无 Node／桌面桥／
父 DOM，parser-ready 与 credit 正常，TCP 和旧资源调用为零。此测试
隔离资料，仅资源业务端口／Host 受控；不升级为 SQL、真实 SDK、生产
GUI consumer 或原用户窗口验收。

第三方 locator 固定实际 app／version／definition hash、instance／service／
data authority、objectId、opaque versionRef 与原目录 content id。导航与
草稿再经真实目录／精确读取核验；不得把 versionRef 转成 Number、丢成
null、猜当前 head，或伪装为 morphz.objects。`cognitiveObject` 已贯穿实际
输入／Runtime 来源链，原件历史打开与未发送草稿也已接入共享工作区；该
来源链阶段尚未实测 GUI 带对象 compose，后续见[最新交付与剩余](#最新交付与剩余)。
只填入文本不能代替其闭环验收。
安装、开关窗口和 compose 都不自动发送或执行。

## Platform 生产数据模型

复用 `app_installations`、`app_instances`、`app_view_instances` 与
`content_entries`。UI-only 安装和 Service 接入同一 app 必须复用既有
installationId；规范化创建入口，不能两边各生成一个互相冲突的安装 ID。
新增以下关系，均由 Platform 拥有并走相同 SQLite／PostgreSQL 事务接口。
下表原有六项已验证于 v11；本人登记关系的 v12 扩展现已通过双后端、
真实旧库升级与公共入口验收。在该 v12 后端阶段，前端管理和原 App 尚待
验收；当前不同交付范围见[最新交付与剩余](#最新交付与剩余)。

| 关系 | 身份及字段 | 约束与主要查询 |
| --- | --- | --- |
| `cognitive_app_versions` | tenant/app/version、definitionHash、bounded canonical definition、installedBy、installedAt | PK tenant/app/version；FK 同一 installation；内容不可变；查精确定义与安装版本 |
| `cognitive_app_grants` | tenant/principal/app/version、state、revision、consentedAt、updatedAt | PK tenant/principal/app/version；FK 精确定义；CAS active/disabled；本人许可查询，不替代项目成员 |
| `cognitive_app_authorities` | tenant/app/instance、serviceId、dataAuthorityId | FK 已有数据实例；唯一 tenant/app/serviceId/dataAuthorityId；绑定真实保存方，不保存地址与凭据 |
| `cognitive_app_connections` | tenant/connectionId、ownerPrincipal、app/instance、serviceId/dataAuthorityId、opaque hostBindingId、state/revision、createdAt/updatedAt | FK 同一 app/instance；本人绑定与固定保存方；CAS 接入／许可；Host alias 不含凭据位置，公开 catalog 排除 |
| `cognitive_app_view_bindings` | tenant/viewId、ownerPrincipal、app/version、instance、connectionId、revision | FK 真实 view、精确定义与本人连接；同版 GUI 不猜保存方；CAS 选择与后端迟到守门 |
| `cognitive_app_commands` | tenant/commandId、app/version/hash、instance/dataAuthority、connection/revision、grant/revision、真实 actor/source、project、operation、requestHash、bounded resources、state、receiptHash/ref、有界原件回执摘要、目录状态、createdAt/updatedAt | PK tenant/commandId；FK 精确定义、连接、实例、项目；只为副作用调用持久 admission；查询命令、input/source 与待核结果 |
| `cognitive_app_registrations`（v12） | tenant/principal/app/version、definitionHash、registeredAt | PK tenant/principal/app/version；复合 FK 指向同一精确定义；本人明确接入关系，不是 grant，也不改变首 installer |

一个 tenant/app/serviceId/dataAuthorityId 对应唯一数据实例；多个 Human
接同一原件库复用该 instance，分别保留本人连接，不复制内容目录。
第三方 Service 的 `app_instances.route_ref` 是稳定 authority 引用，不是
某个人的 URL 或连接 alias；物理接入从本人 connection 解析。内置路由不改。
command 的复合 FK 确保 connection、grant、app/version、instance 与来源
关系一致；grant／connection 的 mutable revision 是 admission 快照，不能
外键指向当前 revision 后随授权变化破坏旧命令证据。

view binding 固定当前领域定义和连接；选择另一个数据实例使用 CAS，并
原子清空或核验旧原件导航、退休旧 frame channel。旧迟到 compose／请求
不能带入新实例，已经 admitted 的工作仍固定原目标。沿用现有每本人／项目／
应用／版本的窗口语义，不用 view id 充当领域实例。

实际 Store 原件读取单独核当前真实身份、项目、目录和连接／许可，不复用
一个虚构的 invoke 操作。历史 versionRef 保持原样，不要求等于目录 head；
作者的精确读取响应仍必须证明同一原件和该版本，不能 fallback 为最新正文。
已核 committed 事实的目录投影同事务完成导航通知；同版本或空摘要也只通知
一次，重放不再通知。通知失败与目录／交付／projected 标记一并回滚。

旧 UI-only 读取仍仅限其 installedBy，本人的领域 grant 不自动解锁他人的
历史 HTML。新的 cognitive UI 必须从已同意定义的精确 Store 引用读取，
通过独立的本人 grant 字节 gate；不放宽既有 UiPackageService.read 来
共享旧私有包。安装新的定义显式核验界面来源和 SHA，不凭引用猜字节。

GUI 安装模型（Host 安装阶段历史，当时客户端未接线）：复用既有 `app_ui_packages` 的安装者、immutable Store
版本和 byte SHA，不增加字节副本或新表。可信 UiPackageService 先安装并
读回实际精确版本，再生成只存在于 Host 进程中的 frozen 字节证明；它不
包含 HTML、不序列化、不对 Client／Agent／iframe 开放。registry 在同 q
复核实际安装行、本人、定义 SHA、声明 SHA 和全部 Store 引用，不能接受
一个 caller 的 verified 布尔值、结构相似对象或旧证明改绑新版本。
字节安装先提交、定义核验后提交；第二步失败最多留下已验证的 UI-only
不可变包，不创建许可／连接／窗口，不伪称领域定义已安装。重试保留原
安装 commandId 与同一版本字节，不覆盖冲突内容。
新 cognitive GUI 声明只可授 `input.compose`，不借旧 artifacts 权限创建
另一份业务正文；业务读写仍走同一 Domain gateway。旧 UI-only 权限不改。
安装入口同步捕获整个 bounded canonical 声明，Schema 子树也脱离 caller
引用；首次异步身份校验期间的外部修改不改变实际安装定义。
Host 安装链、独立授予获权用户的精确字节读取门与窗口 binding 已通过
实际双后端测试。窗口 mutation 必须显式携带 view／binding 双 CAS，原命令
重放只返回固定的 viewId／viewRevision／bindingRevision 原回执，不混入
当前导航；切换保存方清空导航，关闭窗口不撤销已接受的 Runtime 工作。
实际字节读取使用只存在于 Host 的短期固定用途能力，读取前后核本人、
项目、当前许可／连接与精确版本；公开结果不含安装者或私有 Store 引用。
既有 installedBy-only UI 读取权限不变。该 Store 阶段不证明 Client channel／
渲染或原窗口验收，不能由 Store 测试推定交付；当前接线范围见
[最新交付与剩余](#最新交付与剩余)。

### 本人登记与管理目录

应用定义与安装字节可以由租户中的首次安装者固定，但“本人接入了哪个
精确版本”必须另有真实关系。重复导入不能把首 installer 改成当前人，
也不能靠自动创建 active 或 disabled grant 让应用出现在本人目录。
登记只保存精确版本关联与时间，不复制定义、HTML、正文或连接凭据。

完整定义安装成功、同一 headless 定义的重复安装、本人明确修改 grant，
分别在各自原事务中确保本人登记。GUI 仍须走实际私有字节证明；已知租户
内既有精确定义的 Human 可通过 `install` 的严格 `register-installed` 分支，
显式提交 app/version/hash 与 commandId，仅登记该定义。这个分支不访问
作者网络、不读 HTML、不转移字节 owner、不创建 grant 或 connection。
登记命令复用既有持久回执：同命令同内容返回原结果，异内容拒绝；新关系
与回执原子提交，真实新增只发送一次 access 失效通知，重放不再通知。
原 headless 安装仍以不可变 tuple/hash 幂等，不补称它已有 commandId 回执。

Human 管理目录只查询本人登记与真实本人 grant，未授权版本返回
`grant:null`，并提供真实安装状态、登记时间与作者声明的图标。它不公开
租户全部版本、首安装者、别人的连接或私有存储引用。未授权的 Human
应能预览本人已登记的真实有界声明后再同意；该预览不调用作者 Service，
通过 `describe` 的严格 `registered-management` 分支固定 app/version/hash，
返回带管理模式判别的声明与真实可空 grant，不伪造业务 grantRevision，
也不放宽原业务 `describe` 的 active grant 与项目门。Agent 目录仍只读本人
真实 grant 集合，模式由 Host 的实际 actor 派生，不能由请求选择。

管理可见不等于可启动。工作台、Dock 和 Launcher 复用同一投影，启动
再核当前项目成员、精确版本、active grant、本人连接与安装状态；多个
连接必须明确选择。无 GUI 应用可以准备显式输入上下文，不制造空窗口；
导航、登记、预览、接入和开窗口都不自动发送输入或启动工作。

输入目标的客户端接线模型（2026-10-05，纯准备层和完整 App 选择已验证）：复用当前中心／
Human／窗口 owner 和工作面键下的既有未发送草稿，不新增 renderer 数据库、
第二份应用目录或后台输入。草稿的 `cognitiveApplication` 使用现 Core 严格
类型，只保存原连接和完整 authority；业务定义、本人登记、许可与连接仍由
Platform 权威关系持有，原件正文仍由作者服务持有。选择不改变工作面键、
页面、Session 或原件版本；多个保存方必须明确选择，不取第一条连接。

本阶段选择只适用于普通新输入。已有定向补充、未知送达重试、批注、任务
结果、阅读或剧本专用请求，不允许改为另一应用；原请求必须先处理。普通
输入可同时保留精确原件，但连接、完整 authority 和项目必须与目标一致，
错配时保留原草稿并报错，不清原件、不猜最新版本。首次 await 前严格检查
并脱离新目标槽位；其存在时不再自动附带旧 application／browser 槽位，
仍沿现 Host 准入、不可变投递和 Runtime IO11／12 核验，不新增公开权限。

发送消费正文及一次性原件来源，但保留当前最新的应用选择，和现 model／
effort 的消费语义一致。旧 A 输入的迟到确认不能覆盖随后选择的 B；补充和
未知重试仍继承其原投递的固定目标。原窗口 owner、reload、存储失败与身份
退休沿既有草稿机制处理，不把本机选择冒充实际授权。验收须分别证明严格
纯叶、原 App mounted、双后端／Runtime 及原用户应用；headless 接通不能
代替作者 GUI 的安全挂载或最终跨宿主闭环。

纯准备层 Root 正式八文件 118/118，相邻五文件 101/101，零跳过，类型和
专项格式通过；这组早期挂载证据复验原 App／writer 行为，不包含新选择 UI。
旧无目标空稿和清理回归分别保留真实 RED，修复后不改变旧载体预算或固定
历史 fixture。详细日志与分层范围见实施记录及原件输入来源。

共同应用呈现层的接线模型（2026-10-05，已接线并验证）：一个纯判别
投影区分 builtin、旧 UI-only 和 cognitive。前两者保留真实旧 catalog entry
及打开路径；后者保留本人目录的精确版本／哈希与真实连接，不制造旧 manifest。
工作台保留可管理事实，快捷目录只显示当前可使用项；投影不请求网络、缓存
许可或持有业务数据库。原图、容器尺寸、布局、拖拽、放大、快捷键均复用。

旧固定键 `id@version` 不迁移、不重释。新认知键固定为
`cognitive:appId@version#definitionHash`，不绑定默认保存方；原字段约束
不含这些分隔符。未知／暂时不可用的固定键继续保存在原偏好，权限变化只
隐藏快捷操作，不删除偏好或草稿目标；明确空列表仍为空，不恢复默认固定。

打开界面和用于本次输入是不同动作。旧应用继续显式打开；认知输入选择
交原 latest-state 草稿 owner，连接选项显示实际 service／data authority，
多个连接不选第一条，active 也不称在线。GUI 尚未通过安全验收时明确不
提供运行入口，不能偷走旧 Sandbox 分支。目标及精确版本／连接放在现
“输入关联”，不塞进模型或批准方式菜单；无选择时不增加常驻空标签。
Dock／Launcher／工作台与输入关联复用同一选择内容与纯投影，不另存选择
状态。临时菜单／对话框只持其原触发范围，身份／工作面退休后不能发布选择。

新选择在实际 latest-state writer 内再次核持久窗口 owner、真实身份范围
和最新目录；拒绝在调用旧引用 bucket helper 前结束，保持完整原草稿。
实际当前 SQL 与 UI 资源服务已经过滤认知包；旧实例的同一分类 guard
另防御矛盾旧投影，不把控制负例称作 SQL 可达漏洞。Root 五文件 56/56，
含真实生产 App／CSS 的 29 项受控传输验收，原 Dock 的未改 Playwright
另为 27/27；均零跳过，类型、构建和专项格式通过。终版四场景截图、
原件拒绝／窗口 owner／身份刷新／迟到回执和证据边界见实施记录。
仍不代表作者 GUI、native IPC 或原用户窗口已完成。

目录同时受条数和 UTF-8 JSON 字节预算约束。`limit≤100` 是条数上限，
不是保证满页；图标随完整条目原样返回，超本页预算则留到下一页，不截断、
省略或换图。版本页内部预算为 384 KiB，连接页为 80 KiB，完整公开结果
含游标不超过 480 KiB，并保留既有 512 KiB wire 上限。两个序列独立
以实际最后发出的条目推进。每个非空 continuation 保存本响应两流的共同
位置，传入任一个即可续页；同时传入两个时，位置必须一致。某流已结束
也保留其末位置，不能因 next 为 null 而在另一流续页时重读第一页。游标
绑定真实身份、查询模式、项目范围、筛选与 access revision，目录变化后
重新查询，不能混接不同授权状态的页面。

v11→v12 只回填真实首 installer 和已存在的本人 grant（含 disabled），
不从窗口、连接或 UI-only 包推测登记。旧版未授权的 Bob 重复 headless
导入没有留下本人事实，无法可靠补造；需本人再次明确登记。停用许可、
连接或安装均不删除登记、原件或命令证据，本阶段不增加登记卸载操作。
SQLite／PostgreSQL 均须验证真实旧 v11 升级、原字段不变、事务回滚、
并发登记与回执、本人隔离及最大图标完整翻页；客户端和原 App 另行验收。

definition 是一份有界不可变声明，不是全工作空间 JSON。关系不保存作者
正文、未发送草稿、任意业务数据库快照或凭据。command 不保留原业务参数副本；
有原调用字节的正常重试可核 hash，没有参数的恢复只查询旧回执，不补造参数。

command 区分 admitted（尚未宣称已发出）、dispatching、unknown、
committed、rejected、cancelled 与独立目录状态。首次网络发送前持久标记，
崩溃窗口仍可能无法断言是否已送达；恢复保守视为 unknown。取消仅在确知
未发送时成立。已提交不是目录已补齐，目录补齐也不是整个 Agent 任务完成。
admitted→dispatching 的 fence 与当前 grant／connection revision 校验在
同一事务；dispatching 只表示可能发出，不宣称已送达。网络等待不保持 SQL
事务锁。已核回执的原件摘要只保留 object/version、kind、
title、commit 身份与时间等目录事实，不复制业务 result／正文；补偿可使用
该受认证、已核的持久摘要，不能以 caller 自报 receiptId 当作证据。
项目归档／删除的工作检查纳入尚未确定结果的相关副作用命令，不把断网
改为 cancelled 来绕过原活动保护。

原件摘要只登记到现有 `content_entries`，目录唯一键仍是 tenant/instance/object。
Service 响应中的 actor／project 不成为授权；Host 使用既有 admission 与
原件回执核验。对象已经属于另一个项目时不能用新回执偷偷搬动。move、关联、
删除继续对应明确平台／领域操作；停用不会级联删除原件、目录、Session 或
命令证据。依赖只有 committed receipt，不能从回复文字推测交付链接。

主索引按真实读取建设：grant 的 principal/state/app/version；connection 的
owner/state/app/instance；command 的 source、state/updatedAt/commandId。
Tenant 全部纳入身份和唯一约束。JSON 的字节／深度在应用层校验，SQL 提供
有界字段、枚举、FK、revision 和 uniqueness，不依赖某后端专有 JSON 行为。

本契约设计基线为 Platform schema v10，当前已验证 v12。
六项领域关系通过 v10→v11 迁移，同时更新权威 DDL
和生成 schema；冻结真实旧 v10 的 DDL/hash，v9→v10 先写旧 hash 再继续
v11，不能让旧迁移误用新的当前 hash。v11→v12 同样先核冻结的真实 v11
hash，登记回填、DDL 与 schema marker 在同一事务提交；中途索引失败不
残留新表。旧库测试 fixture 使用准确旧基线，
不得从新 DDL 仅减去头像字段而把新关系混进旧库。
新关系只增加真实接入事实，既有内置实例、原件和 UI 包不重建、不
重签、不重命名。迁移自身事务化、schema hash 严格校验，SQLite／PostgreSQL
均做旧库升级、约束、幂等、CAS、并发与重启测试；不只修改 fresh-create SQL。
备份只保证 Morphz 自有关系，第三方正文仍由作者备份。

## 实现分层与已有入口

Platform 内部分为 registry（版本、本人许可、保存方、连接、窗口绑定）与
commands（副作用受理、发送 fence、未知结果、回执投影、退休保护）两项
职责；Store 保留薄入口，复用单一 backend／事务／策略，不自开第二连接，
不把 SQL Query 暴露给作者 SDK 或 Renderer。不是按文件行数重写整个 Store。
目前内部注册表、命令事实及 committed 目录投影器已通过双后端测试。
投影器同 q 写既有目录与逐原件真实交付来源，最后标记 projected；业务正文
不落 Platform，opaque 版本只做精确基线匹配，不按大小或时间覆盖。
Store 实际权限下的 admission／dispatch／原回执恢复和 begin／complete
项目退役保护已组合验证；开放命令和 committed／pending 目录都阻挡退役。
入口同步捕获有界参数／资源／目标快照，避免异步期间 caller 改变已核字节。
实际 Store 目录通知、内部网络 Gateway 和独立 objects/read 已组合通过
实际双后端与独立作者服务测试；共享薄 Service 和严格 DTO 已组合，公共
Application／Local／HTTP／Remote 入口也已登记并通过真实公共集成；
renderer bridge 与 Agent 输入／后台事项／infer 的后续证据已在上文分别
列出；这些独立后端阶段不证明可执行 GUI 或原窗口，当前范围见
[最新交付与剩余](#最新交付与剩余)，不由本段后端结果推定通过。

Host 的 CognitiveAppGateway 负责固定连接、网络安全、实际 wire 校验和
回执核验，只通过 Platform typed port 调用上述职责；由共享应用 Host 与
已有 Human／Runtime authority 组装。真实身份解析在 SQL 事务之前完成，
避免 Runtime verifier 再读取 Platform 时嵌套进入 SQLite 写门；事务内使用
已解析身份与同一个 q-aware policy。原调用、GUI 和 Agent 仍共用这一入口。

Scheduled task-run 即使带 sourceInputId，也仍是 task-run；来源分类须依
持久 task-run evidence／resolved actor，不能仅按 inputId 是否为空猜测。
现 PlatformStore 已提供真实身份、本人许可和逐资源操作解析；结果是当前
策略快照，不可跨事务当成发送许可。Host-only 连接证明尚不注册在公开
Client、Agent 或 iframe 接口；内部实际网关先认证固定 describe 再构造。
v12 后端管理目录现已独立于操作许可；Human 可预览本人已登记但未授权的
声明，Agent 操作目录仍核真实 grant 与项目。前端管理与共同工作台／
Dock／Launcher 已接线，显式输入选择也已在完整 App 受控传输下验收；
不把这些客户端证据冒称为可执行作者 GUI 或原用户窗口跨宿主验收。
第三方原件核验组合进已有 Host verifier，不替换内置核验，更不能一律放行。
现有 active-instance 新业务写规则保持，停用后的目录补齐只允许确切持久
admission 和已核 committed 摘要，不给予通用恢复写权。

## 超时撤销升级与恢复

共享 Host 持有同一 Gateway／Service 和恢复协调器，先等真实存储就绪。
启动、接入成功及实际 SQL 变更提示触发有限轮次，没有页面轮询；提示
只用于失效，不当作授权或成功回执。每轮网络最多 8 项／并发 2，目录
最多 4 页／每页 32，10 秒预算停止新工作并取消网络，不强制回滚已开始
的原子存储。关闭先拒绝新调用、取消网络并等待在途处理，再关闭数据。
实际 Runtime verifier 读取当下绑定实例，不把候选构造当成运行中 Agent。
这套生命周期已在隔离真实后端验收；实际 Agent 来源另有普通输入与
后台事项／infer 的独立 Rust 证据，不据此宣称原 App 或 GUI 已接通。

| 状态或变化 | 行为 |
| --- | --- |
| 副作用尚未发出 | 当前授权失效就拒绝／取消，不发送 |
| 请求已经发出而响应丢失 | 标为结果未知；超时、关闭 GUI、断网都不证明回滚 |
| 回执查到 committed | 核原实例、精确定义、id/hash、对象与来源，补同一目录，不重新执行 |
| 回执 not_seen 或读取失败 | 仍可能有旧请求在途；保持未知，不换 ID、版本或实例补做 |
| 停用本人 grant | 禁止该版本新的 admission／dispatch；在途响应仍可留下真实结果 |
| 撤销连接 | 不再发新调用或回执查询；未知结果保留；本人重接原保存方后才能核验 |
| 安装新版本 | 重新同意其声明；不改绑旧输入、在途命令、旧 UI 或已固定引用 |
| 路由迁移 | 本人同意后新建连接，核验同一 service/data authority 则复用实例；旧连接及回执不改路由身份 |
| 原件库被替换 | 新 data authority、新实例；不能把旧目录指向空库／新对象 |

现有 `recordCommittedContent` 仍要求 active instance，新的恢复必须专门允许
已持久 admission 的确切 committed 回执投影，不放宽停用后的新业务写。
新安装不自动停用旧 grant，旧输入只解析其原版本；本人显式停用后，仍可在
未撤销连接上核验既有命令的回执，不能因此再执行写入。恢复 delegation 来自
旧 admission 的真实来源与专用恢复目的，不伪装成当前 Human 的新业务调用。
receipt-read 统一 committed／rejected／unknown；not_seen 是 unknown 的
原因。rejected 必须是权威证明此命令没有提交，HTTP 403、异常、输出 Schema
失败都不能直接当作 rejected；committedAt 只出现在 committed。受认证响应
若已完整符合协议及原 admission 的 committed 绑定，另行业务 output Schema
失败仍保留已提交事实，并显式报告数据契约错误；不降为 unknown 或补做写入。
认证、绑定或协议回执本身不成立时则不能据其宣称 committed，保留未知。
后台核验有界、失败不阻塞整个 Host 启动，也不为每个页面加入定时轮询。
使用启动／接入完成／真实回执／显式重试触发；没有状态变化时保持安静。

## 分阶段提交与验收

原生 `morphz` carrier 与 HTTP 都遵循 HEAD 无正文：共享原生响应边界
保留原状态／安全 header，并在成功、提前拒绝与安全 JSON 错误时统一
清空 body。GET 错误解释和授权检查不改变；不能把 Node HTTP 自动抑制
正文当作 Electron custom protocol 已自动实现的证据。此边界已独立验证
真实 SQLite／PostgreSQL carrier，不据此声称整个 native GUI 已验收。

1. 契约与校验。复核职责、数据模型、作者声明与严格 wire 校验；不称服务已接通。
2. 受权网关与双后端关系。共享 Human／Agent 来源、版本、连接、admission、
   回执及同一目录；真实独立 headless Service 先通过。
3. 可选 GUI 与薄 SDK。作者安装包、沙箱后端 gate、精确对象打开和纯聊天
   交付共用网关，原 UI／草稿／Session／执行保持。
4. 独立示例与跨宿主验证。作者包可单独构建／打包；另进程自管数据库；
   Desktop embedded、Web HTTP、实际 Agent 调用与原 App 分别留证。

每阶段验证后做聚焦本地提交，不自动推送、发布包、接通真实第三方账号或
改业务资料。必测 headless 发现／创建／修订／精确读／真实回执／目录与交付、
GUI 同一操作、权限撤销、伪造来源、跨对象、Schema 失败、重放／重启、响应
丢失、同 id 异 hash、升级／路由冲突、服务离线与安装不执行。
实际 provider／模型、Runtime、浏览器、原 App 与 SQLite／PostgreSQL
证据分开报告，不能以 mock 或源码目录存在代替整个生态闭环。

## 决策依据

本方案延续[认知应用业务对等](./29-agent-operable-cognitive-applications.md)、
[唯一存储权威](./35-application-storage-model.md)、
[共享应用宿主](./24-shared-application-host.md)和
[前端架构的第三方边界](./41-frontend-architecture.md)。接口与预算是本轮
工程决定，不是外部平台强制值。当前源码审计对应
`core/src/applications.ts`、`application/src/application-operations.ts`、
`application/src/ui-package-service.ts`、`application/src/runtime-platform-authority.ts`
及 `platform/src/store.ts`，上述目录均位于 `application/packages/`。
