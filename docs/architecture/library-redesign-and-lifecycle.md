# 「资料」认知应用重设计：统一命名、写作视图分层与全生命周期清理架构

> 状态：设计草案（Design Document / Draft）  
> 日期：2026-12-13  
> 所属总纲：[Morphz 认知应用平台开放规范（总纲）](./morphz-cognitive-app-platform-spec.md)  
> 适用范围：Morphz Platform（SQLite / PostgreSQL v18）、Objects（v7）、Reader（v6）、ManagedArtifactStore、Writing（写作专业 View）、Web 资料工作面与 Host 工具

---

## 1. 第一性原理、命名统一与平台定位

### 1.1 命名统一：全平台收拢为「资料」

在审视现有全栈代码与界面时，同一个领域在产品内存在**五重命名割裂**：
- 左侧栏导航称「内容库」（[core-surface-applications.ts](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/core-surface-applications.ts#L41)）
- 项目主页 Tab 与全局检索称「资料」（[ProjectHub.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/ProjectHub.tsx#L57)）
- 内置应用清单元数据称「内容」
- 阅读模式内称「阅读书库」（[Reader.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/Reader.tsx)）
- 写作应用内称「文稿」（[writer-store.ts](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/features/writing/writer-store.ts#L54)）

同时，个人空间下未归属具体项目的资料在 [content.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/core/src/content.ts#L39-L41) 中仍残留着非自然文案 `"未归项目"`。

从用户心智与侧栏结构出发，左侧栏四大核心入口对应人机协作的四个正交维度：
- **对话**：正在流淌的河（实时沟通、意图表达与即时调度）；
- **事项**：正在推进的活（时间约束、委派执行与结果验收）；
- **资料**：沉淀下来的物（值得留存、反复研读、持续打磨与随时引用的持久资产）；
- **项目**：按长期目标收敛的战区（目标设定、公开理解、目录授权与跨应用聚合）。

因此本设计确立**全平台统一命名规范**：
1. 左侧栏及全应用统一命名为 **`资料`**，形成克制工整的四象限主导航：**`对话 / 事项 / 资料 / 项目`**；
2. 彻底清除 `"未归项目"` 文案，未归属具体项目时统一表达为 **「无项目」**（列表中不展示冗余徽章，保持版面留白）。

### 1.2 「资料」的本质与平台边界

避开「网盘/Finder 克隆」「重型 Notion 办公套件」和「只喂 AI 的黑盒 RAG 仓库」三个误区，Morphz 对「资料」的定位是：

> **人机共创的所有持久作品与参考资料的「统一沉淀池 + 沉浸读写工作面」。**

四类相近资产之间的边界必须清晰：
- **「资料」**：平台统筹的持久知识与创作资产（Markdown 文档、结构化表格、导入的 PDF/EPUB/DOCX 读物、截图/图片、专业应用的领域产物与指针）。
- **「本地读写目录授权」**：存放在用户本机磁盘上的外部文件/代码仓（[local-files.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/local-files.ts)），不主动扫盘入库，除非用户显式导入或由智能体将成果写回「资料」。
- **「对话临时附件」**：随消息流转的临时上下文碎片（[message-attachment-service.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/message-attachment-service.ts)），默认不污染「资料」，支持用户一键「存入资料」。
- **「项目公开理解」**：由 Runtime 认知帧发布的当前项目共识快照（`project_understanding_versions`），归属于项目本身，可引用「资料」但自身不重复进入「资料」目录。

### 1.3 「资料」与「写作」的架构分层（平台范式确立）

在调研与设计过程中，明确了日常通用写作与长篇创作（如写小说、写书）之间的本质差异：
- **通用「资料」工作面**：承载日常笔记、调研纪要、方案草稿、报告、参考书籍与表格。强调**即开即读、即点即改、轻量划词共创与版本回溯**。
- **独立「写作」认知应用（`WritingWorkspace`）**：承载长篇创作所需的**专业创作结构与工具层**——章节大纲树、人物卡、世界观设定、时间线、人物/情节一致性检查与专用创作 Harness。

两者不是两套互相隔离的文件夹，而是**「存储底座与专业视图（Model & View）」**的关系：

```text
┌────────────────────────────────────────────────────────────────────┐
│  专业创作 View：写作认知应用 (WritingWorkspace)                       │
│  · 书目管理 / 章节大纲树 / 人物卡 / 世界观 / 时间线 / 人物一致性校对    │
│  · 通过 Platform bindProject 协议关联至系统「项目」                    │
└──────────────────────────────────┬─────────────────────────────────┘
                                   │ 读写同一份 document 原件
                                   ▼
┌────────────────────────────────────────────────────────────────────┐
│  通用存储与基座视图：平台「资料」 (content_entries + Objects/Reader)   │
│  · 单一事实源（Single Source of Truth）：正文、版本、搜索索引、关联关系 │
│  · 支持在「资料」直接检索、引用到对话、版本回溯、归档与导出             │
└────────────────────────────────────────────────────────────────────┘
```

- **单一事实源**：长篇「写作」中的每一章文稿，其正文原件依然以标准 `document` 落在用户自己的「资料」（Objects 领域库）中，天然参与全局全文检索、版本控制、事项因果关联与主对话引用，数据永远不被特定应用锁死；
- **双向流转**：在「资料」打开属于某部作品的章节时，可一键点击「在写作中打开」进入沉浸式长篇工作台；在「写作」中打磨好的章节也无需导出同步，在「资料」与所属「项目」下立即可见可用；
- **向第三方生态推广**：该模式沉淀为 Morphz 平台标准范式（详见[平台开放规范总纲](./morphz-cognitive-app-platform-spec.md)「模式 B」），供未来论文助手、PPT 讲稿、财报分析等文档增强型认知应用直接复用。

---

## 2. 现有全栈痛点审计摘要

基于对 Web、Platform、Objects、Reader、ManagedArtifactStore 及 Agent Tools 的完整代码盘点，现有「内容库」存在 7 项结构性历史包袱：

1. **导入入口缺失 + 残留死代码**：内容库工具栏与列表无任何上传/导入按钮，导入 PDF/EPUB/DOCX/MD 必须绕道「阅读」应用；[App.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/App.tsx#L3443-L3466) 仍残留永远无法触发的隐藏图片 `<input>` 死代码。
2. **「只进不出」缺少清理链路**：全栈未实现单条内容的归档、取消归档与彻底删除（仅建库时预留了列），导致过期资料与测试草稿永久堆积。
3. **搜不到自己写的内容与导入书籍**：[objects/src/store.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/objects/src/store.ts#L1221) 写死了 `eligibleAtCreation: actor.kind === "agent" && !source`，人类手写文档与导入读物完全未进入全文正文索引，用户只能按标题盲搜。
4. **Markdown 编辑体验三分裂 + 冗余下拉菜单**：
   - `CreateDialog` 简陋无预览纯文本表单（[CreateDialog.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/features/creation/CreateDialog.tsx)），且 [ObjectCollection.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/ObjectCollection.tsx#L212-L235)「写文档」旁边的「其他内容创作」下拉里只有 1 项「手动写文档」；
   - `ArtifactEditor` 必须先点「编辑」再切到纯 `<Textarea>` 才能改字，最后手动点保存（[ArtifactEditor.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/ArtifactEditor.tsx)）；
   - `WritingWorkspace` 虽有流畅自动保存与 AI 辅助，却仅面向单项目且入口割裂。
5. **四套互不连通的批注/讨论体系**：同一篇文档在 `ArtifactEditor` 划词同时弹出「讨论」「加入对话」「批注」（其中旧「批注」甚至要劫持底部主聊天输入框发送，再落入只读不可回复的 [ObjectAnnotations.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/features/content/ObjectAnnotations.tsx)）；进入 `Reader` 后又变成第四套 `reading_marks`。
6. **资产与业务耦合错位**：
   - 对话中预览上传的文件（[AttachmentPreview.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/AttachmentPreview.tsx)）无法一键「存入资料」，主输入框也无法便捷检索引用已有资料；
   - [ProjectHub.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/ProjectHub.tsx#L873) 将「AI 起草文档」误连成 `onCreateTask()`（实测点击变成新建事项）；
   - 列表未水合卡片（[CatalogPreview.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/CatalogPreview.tsx)）会丢失「来自事项」和「作者」徽章，边滚边 N+1 拉正文后画面跳变。
7. **Agent 后台权限漏检**：`organize-content`（[platform-agent-tools.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/platform-agent-tools.ts#L3514-L3616)）未拦截 `platformSource === "task-run"`，理论上后台自主任务可借其参数新建系统项目或挪动已有资料。

---

## 3. 信息架构与核心交互设计

### 3.1 轻量组织原则：拒绝多层嵌套文件夹

遵循 Morphz 的一贯极简原则：**不引入嵌套文件夹树**，避免用户陷入“建什么分类文件夹”的整理焦虑。资料的查找与收敛由四个正交维度共同完成：
1. **项目归属**：纵向聚合到对应系统项目（个人未归属项目不渲染多余标签）；
2. **全量全文检索**：覆盖标题、人类文档正文、Agent 产出正文、表格单元格与导入读物正文片段；
3. **顶部类型分段筛选 + 活跃/归档状态切换**；
4. **置顶星标（Pin）+ 归档（Archive）**。

### 3.2 「资料」目录页（`LibraryView`）

1. **顶部单行控制条**：
   - 左侧类型分段：`全部` / `文档` / `表格` / `读物` / `图片`（当空间存在第三方或剧本工作室等已安装应用产物时，动态出现对应来源筛选，如 `剧本`）；
   - 状态胶囊：`活跃` / `已归档`（附只看已置顶筛选图标）；
   - 右侧范围下拉（`全部项目` / 指定项目 / `无项目`）、即时搜索框与排序（`最近更新` / `最近创建` / `名称` / 仅在已归档视图提供 `占用空间`）；
   - 视图切换：默认高信息密度**列表视图**，可选**画廊视图**（适合视觉类图片与书籍封面浏览）。
2. **三个明确的主操作入口**（移除「其他内容创作」冗余菜单）：
   - **`+ 新建文档`**：直接创建一篇可立即输入标题与正文的活文档进入工作面（不再通过旧弹窗表单绕路）；
   - **`导入`**：唤起统一文件选择（支持直接拖放文件进入「资料」页），按格式自动分流：
     - `PDF / EPUB / DOCX / DOC / RTF / HTML`（及作为参考书导入的文本）→ 走 `Reader` 解析管线；
     - `Markdown / 纯文本 (.md / .txt)` → 直接生成可编辑活文档（`document`）并立即纳入全文检索；
     - `PNG / JPEG / WebP / GIF` → 存入 `ManagedArtifactStore` 并生成图片资料（`image`）；
     - `.csv / .tsv`（后续平滑扩展）→ 导入为轻量结构化表格（`interactive`）；
   - **`AI 起草`**：打开底部悬浮输入框并锁定 `intent = "document"`，由智能体协作起草新文档。
3. **无跳变、零 N+1 的现代列表行**：
   - 由服务端目录接口（基于扩展后的 `content_entries`）在单次有界游标分页中直接返回：标题、类型图标、置顶态、纯文本单行摘要（`preview_excerpt`，≤ 240 字）、作者来源（`我` / `智能体`）、来源事项直链（`source_task_id`）、归属项目（仅在具体项目时展示）、体积（已归档视图突出显示）与更新时间；
   - 彻底消除打开目录页时的后台 N+1 `resolveArtifact` 预拉正文与高度跳变；
   - 行内 Hover / 右键操作：**带入对话引用**、**置顶/取消置顶**、**归属项目**、**归档**。

### 3.3 打开态：沉浸式「活文档工作面」与多格式收口

1. **Markdown 文档体验合一**：
   - 打开或新建一篇文档，默认直接就是排版清晰、所见即所得的现代阅读编辑画布（即点即改、650ms 防抖草稿保护、无感增量存盘或显式里程碑版本提交），**淘汰必须先点「编辑」切态的纯 `<Textarea>` 表单**；
   - 保留轻量的「源码 / 预览对照」切换开关满足技术用户；保留完整版本历史侧抽屉与并发 CAS 冲突行级 Diff 对照；
   - 若该文档关联长篇「写作」作品元数据，顶部标题栏提供一键 **「在写作中打开」** 切换按钮。
2. **划词协作收拢为两件事（淘汰四套批注分裂）**：
   - **人机共创（Canvas 式局部协作）**：划选任意段落弹出极简浮条——
     - **`问 AI / 局部改写`**：就在当前文档语境下给出局部修订对照（`替换` / `插入下方` / `放弃`），或唤起紧凑讨论气泡，**绝不拿底部聊天框去提交一条僵硬的只读批注**；
     - **`带入对话`**：将带精确 `contentId + versionRef + 原文锚点` 的引用胶囊注入主输入框。
   - **个人标注沉淀（统一高亮 + 笔记）**：
     - 统一文档与读物的划词标注为轻量个人笔记（高亮色条 + 可编辑/删除的随手批注）；
     - 对历史已落盘的 `objects.object_annotations` 数据在右侧边栏保持只读向后兼容展示，不再产生新的旧式批注写入。
3. **PDF 统一收口至 `Reader` 管线**：
   - 新导入 PDF 全部走 `Reader` 解析、OCR 与章节索引；存量旧 `objects.kind = 'pdf'` 继续通过既有的 `openObject` 跳转规则在 `Reader` 界面平滑打开（逐步清理 `ArtifactEditor` 中重复冗余的 `PdfReader` 分支代码）。

### 3.4 跨模块资产闭环（对话 ↔ 事项 ↔ 项目 ↔ 资料）

- **对话 → 资料**：在 [AttachmentPreview.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/AttachmentPreview.tsx) 预览聊天消息里的文件附件时，右上角提供一键 **「存入资料」**（`文档/图片/读物` 自动分流至当前会话所属项目或无项目）；Agent 长回复也支持一键 **「保存为文档」**。
- **资料 → 对话**：在主输入框的 `+` 菜单及键盘 `@` 快捷触发中增加 **「引用资料」**，通过有界 `content.list / search` 弹窗检索并插入引用胶囊到当前输入，无需中断对话切换页面。
- **事项 ↔ 资料**：
  - 事项交付生成的资料在「资料」列表直接带有可点击的「来自事项」溯源链（无需先水合正文）；
  - 在「资料」详情页右上菜单支持一键 **「基于此新建事项」**（自动建立 `work_relations (uses / references)`）。
- **项目「资料」Tab 修复与聚合**：
  - 立即修复 [ProjectHub.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/ProjectHub.tsx#L873) 将 `onCreate` 错连为 `onCreateTask()` 的 Bug，正确绑定至 `document` 创建流；
  - 项目 `资料` Tab 继续作为同一 `content_entries` 的 `projectId` 投影视图，上方聚合该项目关联的外部认知应用工程（`project_app_links`）。

---

## 4. 三段式归档与清理机制（Archive-First Lifecycle & Cleanup）

本节确立平衡「视觉清爽」「绝不误毁心血」「磁盘空间可控」与「历史因果不断链」的完整生命周期体系：

### 第 1 层：日常退场只有「归档」，零弹窗打断

- **单一入口**：在「资料」列表、详情页与项目「资料」Tab 中，日常收敛动作**统一为「归档」**（不摆出刺眼的红色「删除」按钮，消除选择负担与误删焦虑）。
- **即时反馈 + 5 秒撤销**：点击「归档」后条目立即从当前列表退场，页面底部弹出 **5 秒「已归档 · 撤销」轻提示条**；用户可在 5 秒内单手撤回，无需弹窗二次确认。
- **完整保存上下文**：归档仅隐藏于日常默认列表与默认搜索视野，原件正文、所有历史版本、笔记标注及项目归属原封不动保留；切换至顶部 `已归档` 视图（或搜索时主动开启「含已归档」）随时可一键「取消归档」还原。
- **保护规则**：若资料属于某部正在被外部认知应用关联的活跃长篇作品，或被未结束的运行中 `task-run` 显式锁定为输入/写入目标，归档提示确认边界并保持正在执行中的任务不受中断。

### 第 2 层：清理发生在「已归档」内——透明体积、手动彻底删除与审计墓碑

1. **为什么不做「30 天自动静默清空」**：个人长期知识与创作资产中，30 天后才突然想起半年前写过的某份草稿是高频真需求；时间触发的静默销毁会让用户不敢放心点击「归档」。
2. **「已归档」专属清理体验**：
   - 列表默认展示每项的 **归档时间** 与 **真实占用体积（`byte_length`）**——让用户一眼分辨 `3 KB` 的轻文本文档与 `38 MB` 的大型 PDF/高分辨率图片或 `0 字` 空白废稿；
   - 支持按 `归档时间` 或 `占用空间` 排序，支持**单条「彻底删除」**与**多选「批量彻底清理」**（清晰告知待清理条数与**预计可释放磁盘空间**，须显式二次确认）。
3. **底层物理回收与因果链墓碑保护**：
   - **领域原件回收**：执行彻底删除时，物理删除领域库中的不可变历史版本、正文文本与搜索索引投影（`Objects` / `Reader` 对应记录与关联笔记），解除占用；
   - **二进制块引用计数 GC**：基于 [managed-artifact-store/schema.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/managed-artifact-store/src/schema.ts) 中的 `artifact_versions`、`blobs` 与 `blob_chunks`，在确认某摘要（`sha256`）再无任何活跃原件或聊天消息引用后，安全删除物理 Chunk 文件并扣减 `store_usage.committed_bytes`；
   - **审计墓碑保护（利用既有设计）**：若该资料从未被历史「事项」或 `work_relations` 引用，彻底删除时直接移除（或彻底清理）其 `content_entries` 行；若它**已被历史事项的 `result` / `dependency` 或 `work_relations` 引用过**，则在 `platform.content_entries` 中**保留轻量墓碑行**：设 `availability = 'deleted'`、`deleted_at = <now>`，清空摘要与体积，保留标题骨架。后续打开历史已完成事项时，界面的交付物区诚实呈现「`《某方案》`（该资料已被彻底清理）」，既释放了 100% 正文与文件空间，又绝不破坏历史事务因果完整性。

### 第 3 层（中远期演进）：全局「存储与清理」中心 + AI 辅助盘点

- 在系统「设置 → 存储与清理」中汇总展示「已归档大文件」「过久空白草稿」「多版本历史二进制瘦身建议」「对话旧附件缓存」等维度；
- 在前台对话中，用户可直接指使智能体按规则帮自己盘点建议清单（例如：*「列出已归档里超过 5MB 的文件或少于 20 字的测试草稿」*）；智能体调用只读盘点接口给出清单与节省估算，**必须由人类明确审批或点击确认按钮后才执行彻底清理**。

---

## 5. 多库存储模型与迁移设计（SQLite & PostgreSQL）

所有 DDL 与索引变更必须同时支持 SQLite（桌面/本地）与 PostgreSQL（服务端/团队），并保持增量防卡死迁移。

### 5.1 Platform 存储升级：`v17` → `v18`

基于 [platform/src/schema.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/platform/src/schema.ts)（当前 `v17`）：

```sql
-- v18: 「资料」列表目录直出投影、归档/置顶索引与精确失效头

ALTER TABLE navigation_heads
  ADD COLUMN content_revision BIGINT NOT NULL DEFAULT 0 CHECK (content_revision >= 0);

ALTER TABLE content_entries
  ADD COLUMN archived_at TEXT;
ALTER TABLE content_entries
  ADD COLUMN pinned_at TEXT;
ALTER TABLE content_entries
  ADD COLUMN author_kind TEXT NOT NULL DEFAULT 'human' CHECK (author_kind IN ('human','agent'));
ALTER TABLE content_entries
  ADD COLUMN source_task_id TEXT;
ALTER TABLE content_entries
  ADD COLUMN preview_excerpt TEXT CHECK (preview_excerpt IS NULL OR length(preview_excerpt) <= 240);
ALTER TABLE content_entries
  ADD COLUMN byte_length BIGINT NOT NULL DEFAULT 0 CHECK (byte_length >= 0);

-- 活跃列表按（置顶优先 + 最近更新）单次索引分页（禁止扫描已归档与墓碑记录）
CREATE INDEX content_active_by_updated
  ON content_entries(tenant_id, archived_at, deleted_at, pinned_at DESC, updated_at DESC, content_id DESC)
  WHERE archived_at IS NULL AND deleted_at IS NULL;

-- 项目内资料分页投影索引
CREATE INDEX content_project_active_by_updated
  ON content_entries(tenant_id, project_id, archived_at, deleted_at, pinned_at DESC, updated_at DESC, content_id DESC)
  WHERE archived_at IS NULL AND deleted_at IS NULL;

-- 「已归档」视图按归档时间 & 占用空间分页索引
CREATE INDEX content_archived_by_time
  ON content_entries(tenant_id, deleted_at, archived_at DESC, content_id DESC)
  WHERE archived_at IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX content_archived_by_size
  ON content_entries(tenant_id, deleted_at, byte_length DESC, archived_at DESC, content_id DESC)
  WHERE archived_at IS NOT NULL AND deleted_at IS NULL;
```

- **失效独立性**：所有对资料的新建、改版、归档、置顶、搬移、清理操作原子递增 `navigation_heads.content_revision`，不惊动 `projects_revision` / `tasks_revision` / `conversations_revision`（满足 `navigation_heads` 设计初衷）。
- **历史存量回填**：`v18` 迁移及后续有界回填批处理为存量 `content_entries` 补齐 `author_kind`、`source_task_id`、`preview_excerpt` 与 `byte_length`，每批上限 `200` 条，绝不在启动事务内扫全库大正文。

### 5.2 Objects 存储升级：`v6` → `v7`

基于 [objects/src/schema.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/objects/src/schema.ts)（当前 `v6`）：

```sql
-- v7: Objects 支持归档与全量可检索性
ALTER TABLE objects ADD COLUMN archived_at TEXT;

CREATE INDEX objects_active_by_updated
  ON objects(tenant_id, archived_at, deleted_at, updated_at DESC, object_id)
  WHERE archived_at IS NULL AND deleted_at IS NULL;
```

- **全面解除正文搜索屏蔽**：修改 [objects/src/store.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/objects/src/store.ts#L1221)，让**所有人类自建与智能体生成的 `document`、`interactive`、`image(title+alt)` 及历史 `pdf`** 在创建和每次修订时统一写入 `object_search_documents`，并在 `v7` 迁移时触发有界后台分批回填（保证老文档也能立即搜到正文）；
- **安全物理清理**：当某个 `object_id` 执行彻底删除且未保留任何活跃版本时，在事务内删除 `object_search_documents`、`object_annotations`、`object_version_bytes`、`object_versions`、`interactive_*` 及 `objects` 行，并在同一清理流水线回收无主 `object_version_bytes` 指向的 `ManagedArtifactStore` 工件。

### 5.3 Reader 存储升级：`v5` → `v6`

基于 [reader/src/schema.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/reader/src/schema.ts)（当前 `v5`）：

```sql
-- v6: Reader 支持归档及读物正文可搜索投影
ALTER TABLE books ADD COLUMN archived_at TEXT;

CREATE INDEX books_active_by_owner
  ON books(tenant_id, owner_principal_id, archived_at, deleted_at, updated_at DESC, book_id)
  WHERE archived_at IS NULL AND deleted_at IS NULL;

-- 读物章节归一化检索索引（仅持有界切片与所属 reading_source_id，查询必先验权）
CREATE TABLE reader_search_chunks (
  tenant_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  book_revision BIGINT NOT NULL CHECK (book_revision > 0),
  reading_source_id TEXT NOT NULL,
  section_id TEXT NOT NULL,
  chunk_index BIGINT NOT NULL CHECK (chunk_index >= 0),
  search_fold TEXT NOT NULL,
  snippet_text TEXT NOT NULL,
  PRIMARY KEY (tenant_id, book_id, book_revision, section_id, chunk_index),
  FOREIGN KEY (tenant_id, book_id, book_revision)
    REFERENCES book_revisions(tenant_id, book_id, revision)
);
CREATE INDEX reader_search_by_book ON reader_search_chunks(tenant_id, book_id, book_revision);
```

- 导入解析或 OCR 落盘时同步构建/更新 `reader_search_chunks`；
- 检索入口先按当前身份与项目权限范围（或个人阅读所有权）过滤授权 `book_id` 集合，再执行有界全文匹配与游标分页，绝不跨用户泄漏任何未授权书库内容。

---

## 6. Agent 工具能力与前后台权限红线（对齐 `AGENTS.md`）

### 6.1 工具与操作能力扩展

在现有 `host_morphz`（`application/packages/application/src/agent-tools.ts` & `platform-agent-tools.ts`）与 `operations` 下补齐与规范以下动作：

| 动作 | 作用域 / 能力描述 | 前台 (`input`) | 后台 (`task-run`) |
| :--- | :--- | :---: | :---: |
| `content.list` / `content.search` | 统一支持人类文档、Agent 文档与 Reader 读物全文搜索；支持传 `archived: "exclude" \| "only" \| "all"`（默认 `"exclude"`）与游标分页，严格受限于发起人有权限的项目。 | ✅ 允许 | ✅ 仅限本任务授权项目/范围 |
| 原生 `read` | 通过 `host:morphz-objects` 按需读取文档、表格行页、图片说明和 Reader 目录与章节。按完整 `next` 续读。 | ✅ 允许 | ✅ 允许（遵守只读与隐私范围） |
| `documents.create / revise` | 起草新文档、整篇修改或精准局部 `edits` 修订（严格 CAS `expectedRevision`）。 | ✅ 允许 | ✅ 允许作为任务产出 |
| `content.organize` (`organize-content`) | 调整标题、移动到授权项目、或用明确意图新建项目并归类。 | ✅ **仅前台允许** | ❌ **严禁**（必须修补现行漏检！） |
| `content.archive` / `content.unarchive` / `content.pin` | 帮用户归档废稿、从归档找回、置顶重要资料。 | ✅ **仅前台允许** | ❌ **严禁** |
| `content.storage_candidates` | 只读盘点：按大小下限、归档天数、极短空白内容等条件列出「已归档待清理候选清单」及空间估算，供用户确认。 | ✅ **仅前台允许** | ❌ 禁止 |
| **彻底删除 / 批量彻底清理** (`content.purge`) | 物理抹除正文并回收大文件。 | ⚠️ **建议仅限人类 UI 点击确认，或需宿主弹出强确认卡片** | ❌ **绝对禁止** |

### 6.2 权威凭证与工具清单预算约束

1. **修补 `organize-content` 权限缺口**：立即在 `platform-agent-tools.ts:3514` 及 `PlatformStore.moveContent / createProjectForContent` 接入 `assertForegroundInputAuthority(actor)`，阻断 `task-run` 借助 `newProjectTitle` 越权创建项目或挪动/改名既有资料。
2. **`host_morphz` 字节预算与同步门禁**：任何对平台工具描述的扩充，必须通过紧凑动词枚举与参数合并保持 Rust 侧硬限制 `description <= 16_000` 字节（单测卡口 `<= 15_800` 字节），并同步更新 [script-studio.tools.json](file:///Users/shafreeck/Codes/Morphz/application/harnesses/script-studio.tools.json)。

---

## 7. 有界、索引与按需读取性能契约（对齐 `AGENTS.md`）

1. **目录列表零 N+1**：打开「资料」或项目 `资料` Tab 时，只发 1 次有界分页请求（默认每页 `30~50` 条，使用基于 `(pinned_at, updated_at, content_id)` 或 `(archived_at, content_id)` 的稳定 Keyset 游标），由服务端投影直接带出展示所需的标题、摘要、作者、来源事项与体积，彻底关闭客户端自动预拉全部正文快照的 `CatalogPreview` 循环。
2. **正文与二进制按需点读**：仅当用户点击打开具体某篇文档、表格页、某章读物或图片预览时，才点读对应精确 `objectId + versionRef`（表格按页行区间加载，读物按章与字符切片加载，大文件走 1 MiB Chunk Range 读取）。
3. **搜索与回填双有界**：全文搜索查询强制带 `limit <= 50` 与基于得分/时间的游标；历史文档正文回填索引与物理文件 GC 均拆分为小批次有界事务执行。
4. **隐藏零 I/O，空闲零轮询**：隐藏态「资料」视图不做任何请求；健康空闲下绝不轮询；仅在切换至可见页、收到匹配的 `navigation_heads.content_revision` 变更或显式翻页/搜索时读取。

---

## 8. 分阶段实施路线与验证门禁（M1–M4）

| 里程碑 | 核心交付内容 | 关键验证门禁 |
| :--- | :--- | :--- |
| **M1：存储升级、全量搜索与生命周期后端** | Platform `v18`、Objects `v7`、Reader `v6`（SQLite & Postgres 双后端）；`content_entries` 富投影（摘要/作者/来源事项/体积）与历史有界回填；解除人类文档搜索限制 + 读物全文搜索；实现 `archive / unarchive / pin / purge` 与 `ManagedArtifactStore` 引用安全 GC + 墓碑机制；修补 `organize-content` 权限漏洞并用原生 `read` 读取读物分片。 | 双后端迁移 & 历史回填幂等单测；SQLite/Postgres `EXPLAIN QUERY PLAN` 索引寻址与大历史（1000+ 条）有界分页测试；权限边界测试（`task-run` 拦截 `organize / archive / purge`）；引用计数 GC 与历史事项墓碑完整性测试；`cognitive-app-tool.test.ts` 预算门禁通过。 |
| **M2：「资料」统一命名与全新目录 / 归档清理 UI** | 全站更名 `资料`（`对话 / 事项 / 资料 / 项目`）并清除 `"未归项目"`；重构 `LibraryView`（分段筛选、活跃/已归档切换、列表与画廊视图、三清入口 `+ 新建文档 / 导入 / AI 起草`、拖放多格式导入）；实现 5 秒撤销归档条、已归档视图按体积排序与多选彻底清理确认流；修复 `ProjectHub.tsx:873` 错连 Bug，清理死代码 `<input>` 与冗余菜单。 | Playwright E2E：全量目录/项目资料/已归档/置顶切换、拖放导入多格式、人类手写文档搜正文、归档与 5s 撤销、已归档批量彻底清理并保留历史事项墓碑、零隐藏 I/O 与请求次数断言、桌面与 390px 窄屏/亮暗四主题渲染无溢出。 |
| **M3：活文档工作面、划词收拢与跨模块流转闭环** | 淘汰 `CreateDialog` 与纯 `Textarea` 手动切态，落地即点即改 Markdown 活文档工作面（保留可选源码视图与完整版本 Diff）；划词收拢为「Canvas 式 AI 局部改写/提问」与「统一高亮笔记」（旧 `ObjectAnnotations` 只读兼容退场）；实现对话附件「存入资料」与主输入框 `+`/`@`「引用资料」，以及资料一键「新建关联事项」。 | Playwright E2E：零弹窗新建即写与自动防抖草稿/版本回溯、划词局部改写对照替换、文档与读物统一高亮笔记、对话附件存资料、输入框直接搜索引用已有资料、基于资料创建关联事项全链路测试。 |
| **M4：「写作」专业 View 联动与桌面验收交付** | 明确「写作」作为建立在「资料」`document` 之上的专业创作 View（双向一键跳转、创作元数据结构接入 `bindProject` 项目聚合）；对齐全量设计系统治理检查，桌面端加载真实个人数据库完成原库无损回归与性能验收。 | 跨应用「写作 ↔ 资料 ↔ 项目」双向联动与权限隔离测试；全量单测、治理测试与 Playwright 回归 100% 通过；真机重启保留存量文档/书目/草稿/模型配置无损验收。 |
