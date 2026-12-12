# 会客厅（暂定名）：对外共享与多平台 Bot 认知应用架构构想

> **文档状态**：构想草案（规划预留，当前 V1 **不落地业务代码**）。
>
> **前序底座**：本文建立在 [dialogue-multi-channel-morphlink.md](file:///Users/shafreeck/Codes/Morphz/docs/architecture/dialogue-multi-channel-morphlink.md) 确立的 **Host Platform 统一 `trusted_gateway`、`principal_identities` 与 `morphlink gateway` 基础设施**之上。

---

## 1. 产品定位与三层空间边界

当 Morphz 引入即时通讯与外部触点后，不同关系的人与智能体互动具有截然不同的信任等级、隐私边界与产品心智。如果把「自己多端对话」「亲密家庭协作」与「对外公开/访客接待」硬揉进同一个应用，不仅隐私边界难划清，而且把家人放进对外接待空间也会显得生分。

因此，Morphz 在共享同一套底层底座之上，将三类关系拆分为三款各司其职的独立认知应用：

| 应用 | 空间隐喻 | 服务关系 | 主体前缀 | 核心职责 |
| --- | --- | --- | --- | --- |
| **对话（`morphz.dialogue`）** | **书房** | **我（Owner）↔ 我的 Agent** | `morphz:owner:<ns16>` | 解决 Owner 本人与 Agent 在桌面、Web 与个人 IM（微信 / 飞书等）之间的多通道对话；永远共享同一份个人认知与私人记忆 |
| **家庭（`morphz.family` · 规划中独立应用）** | **起居室** | **我与家人 ↔ 家庭共享 Agent** | `morphz:family:<hash32>` | **亲密高信任圈的独立空间**（后续单独设计）：承接家人称呼与亲缘关系、共同家庭记忆、家庭日程/清单协作与家庭小群，与外部「会客厅」严格分开、互不生分 |
| **会客厅（暂定名：`morphz.salon` · 本文范围）** | **会客厅** | **我的 Agent ↔ 外部世界（朋友 / 客户 / 社群 / 访客）** | `morphz:ext:<hash32>` / `morphz:group:<hash32>` | 专注智能体能力对外开放：按三轴规则派生受限外部认知、多平台 Bot 发布（单聊 / 群聊），以及跨平台外部消息流的集中治理与人工介入 |

> **命名备忘**：本文聚焦对外应用，暂定名 **「会客厅（`Salon`）」**，以“书房独处、起居室顾家、客厅迎客”的清晰生活边界表达对外接待与社群圆桌；极简两字备选为 **「往来（`Relations`）」**，严格贴合「对话 / 事项 / 项目」的两字导航节奏。最终定名待正式立项时拍板。

---

## 2. 核心抽象：三轴边界模型（认知继承 × 历史隔离 × 记忆回写）

「会客厅」不是简单的“开关几个 Bot”，而是允许用户通过**三个正交开关**精细控制每一次对外开放的认知与记忆边界：

| 边界维度 | 可选策略 | 核心语义 |
| --- | --- | --- |
| **1. 认知继承（读什么 · `context_read`）** | ① **共享主认知**（含 Owner 选定开放的个人背景与记忆）<br>② **共享指定项目 / 专题认知**（如仅开放某个开源项目或内容库）<br>③ **受限只读快照**（仅开放指定知识切片）<br>④ **全新空白认知**（与 Owner 毫无交集的全新记忆起点） | 决定外部互动时 Agent 脑子里能调动多少已有认知 |
| **2. 历史隔离（看得到什么 · `history_isolation`）** | ① **私人对话严格不可见**（**默认且对外不可逾越的硬防线**）<br>② **同客厅 / 同群聊圈可见**（同一个群或特定协作会话内共享当场讨论轨迹） | 即使选择了“共享主认知”，也**绝不把你在「书房/对话」或「家庭」里的原始消息记录暴露给外部对端** |
| **3. 记忆回写（写回哪儿 · `context_write`）** | ① **双向汇入指定共享认知**（高信任协作者产出的新事实汇入该专题 `Context`）<br>② **仅沉淀在该外部空间上下文**（对外长期有效，但回不进 Owner 主认知）<br>③ **阅后隔离不落长记忆**（仅当前 Session 对话连续，不写入长期认知） | 既支持协作沉淀，也防止外部闲聊、群水贴或恶意提示词污染你的主认知 |

### 与 Morphz Runtime 原生模型的精确映射

借助 Host Platform 已经落地的 `trusted_gateway` 与三层实体（`Principal × Context × Session`），这套三轴边界引擎同样可被「家庭」与「会客厅」底层共享，无需在 Runtime 里发明任何平行机制：

```mermaid
flowchart TB
    Owner["Owner 书房（对话应用）\nPrincipal: morphz:owner:<ns16>\nContext: owner_primary_context"]
    FamilyApp["家庭（独立应用 · 亲密共享）\nPrincipal: morphz:family:<hash32>\n共享家庭上下文 · 私人书房历史不可见"]
    SalonApp["会客厅配置（Host Platform 三轴策略编排）\ncontext_read / history_isolation / context_write"]

    subgraph ExtSpace1["会客厅场景 A：受邀好友 / 专业顾问 Bot"]
        ExtDmP["外部联系人独立 Principal\nmorphz:ext:<hash32>"]
        ExtDmC["shared_subset / isolated_context\n（按需读指定认知 · 私人历史严格不可见）"]
        ExtDmS["按平台 × 外部访客隔离 Session"]
    end

    subgraph ExtSpace2["会客厅场景 B：外部群聊 / 社群协作 Bot"]
        ExtGrpP["外部群 / 群成员 Principal\nmorphz:group:<hash32> · morphz:ext:<hash32>"]
        ExtGrpC["clean / project_context\n（空白起点或仅绑公开项目）"]
        ExtGrpS["按群聊 / 频道隔离 Session"]
    end

    Owner -.->|"高信任家庭共享（独立应用）"| FamilyApp
    Owner -.->|"受控授权投影（仅读不透传私人历史）"| SalonApp
    SalonApp --> ExtSpace1
    SalonApp --> ExtSpace2
```

- **为什么每个外部人/群都要独立 `Principal`**：
  - Runtime 在 [session_principal_bindings](file:///Users/shafreeck/Codes/Morphz/morphz/src/memory/sqlite/session.rs#L196-L221) 层原生按 `principal_id` 硬校验 Session 读取、发送与召回权限；外部主体 `morphz:ext:*` 与 `morphz:group:*`（以及独立「家庭」应用的 `morphz:family:*`）天生无法触碰 Owner 的默认会话和私有会话。
  - 同时 Runtime 的 `principal_first_seen_cues` 能力可以让 Agent 清楚分清当前交流的究竟是哪位好友、客户或 Discord 频道成员，而不是所有人混作匿名一团。

---

## 3. 典型场景预设（Presets）

虽然底层是三轴自由组合，但面向用户不需要暴露复杂矩阵，直接收敛为 3 个面向外部场景的清晰开箱预设（高级用户可展开微调；亲密家人则归入独立的「家庭」应用，不放进会客厅）：

1. **受邀好友 / 合作伙伴 1v1（Trusted Contacts）**
   - **定位**：给信任的朋友、同事或长期合作伙伴开一条可直接向你的 Agent 提问/协作的外部通道，免去对方“跑到客厅还要先套近乎”的机械感，又守住你的隐私界线。
   - **三轴默认组合**：继承「指定共享认知（或授权项目认知）」+「Owner 私人书房与家庭历史严格不可见」+「交互成果沉淀在指定项目/独立外部上下文」。
   - **通道形式**：支持通过微信、飞书、企微等 1v1 通道或独立邀请链接接待。

2. **对外专业分身（Advisor / Public Bot）**
   - **定位**：把 Agent 对外发布为面向读者、用户或客户的代表（例如咨询你的开源项目、文章内容、公开课程或产品答疑）。
   - **三轴默认组合**：继承「指定项目 / 内容库公开认知」+「Owner 全部个人对话严格隔离」+「对外提问仅留存该空间上下文或阅后不污染主认知」。
   - **通道形式**：可发布为 Discord Bot、Telegram Bot、微信/飞书/企微对外机器人或未来的独立 Web 公开访客页。

3. **群聊 / 社群协作 Bot（Group Workspace）**
   - **定位**：将 Agent 邀请进飞书群、企微群、钉钉群、Telegram 群或 Discord 频道参与主题讨论。
   - **三轴默认组合**：默认「全新空白认知」（或显式绑定到 Morphz 内某一个具体「项目」）+「仅同群成员共享该群历史」+「记忆仅沉淀在当前群/项目上下文内」。
   - **特殊交互控制**：默认开启 **`@触发` / 关键词唤醒**，避免机器人对群内每句闲聊都抢答刷屏，并支持单群静默时段与频率限流。

---

## 4. 多平台 Bot 发布与外部消息流视图

### 4.1 底层零重复复用

「会客厅」发布出去的 Discord、Telegram、微信、飞书、企业微信、钉钉 Bot，与「对话」共用完全一致的底层基础设施：

- **身份账本**：Host Platform 的 `principal_identities`（`subject_kind = 'external_peer' | 'channel_group'`，对应规范前缀 `morphz:ext:<hash32>` / `morphz:group:<hash32>`）。
- **传输协议网关**：`morphlink gateway`（天然已实现 6 大通道的单聊 + 群聊路由标识、流式卡片与附件拉取）。
- **Host Platform 路由规则**：V1 对个人通道默认关闭 `allow_external_peers = 0`、`allow_groups = 0`；开启「会客厅」后，同一个 `morphlink` 账号或专设 Bot 账号只需将对应对外开关授权给「会客厅」策略规则引擎，即可把陌生人单聊与群聊平稳接管进来。

### 4.2 应用核心界面构想

1. **分身 / 接待席配置卡（Reception Presets）**
   - 按「受邀好友 / 公开专业分身 / 群聊频道」管理对外规则模板，直观展示三轴开关状态与已绑定的发布通道。
2. **分平台、分通道、分单聊/群聊的外部消息流视图**
   - 左侧/列表按「平台（Discord / 微信 / 飞书 / 企微 / 钉钉 / TG）→ Bot 账号 → 单聊访客 / 群聊房间」有界分页聚合展示（严格遵循 [AGENTS.md](file:///Users/shafreeck/Codes/Morphz/AGENTS.md) 索引化 Keyset Seek 与按需读取规范，不一次扫全库）。
   - 支持按「需要我关注 / 正在对话 / 已静默」筛选，避免高并发群聊干扰 Owner 日常主对话。
3. **Owner 观察与接管动作**
   - Owner 可随时点开任意外部访客/群聊现场查看 Agent 回复过程；
   - 一键切换 **「暂停自动回复 / 由我代答 / 拉黑或移出访问」**，以及一键全局下线某个对外 Bot 实例。

---

## 5. 安全沙箱与红线约束

因为「会客厅」面向不可信或半可信外部人（哪怕是亲友也存在误触风险），必须从第一天确立硬性安全红线：

1. **Principal 硬隔离与默认零本机能力**：
   - `morphz:ext:*` 与 `morphz:group:*` 严禁获得 Owner 的本机文件系统读写授权、Terminal 认知应用访问权、内置浏览器控制权、以及模型/Provider/云端账号修改权限。
2. **不可跳过私人历史隔离**：
   - 不提供任何开关将「书房/对话」中的历史对话文本直接暴露给外部 Principal 的 Session；共享记忆只能经过主动授权的 `Context` 域进行有限共享。
3. **防提示词注入与记忆投毒护栏**：
   - `context_write` 对未知外部访客与公开群聊默认锁定为「隔离或只写独立上下文」，防止陌生人通过“记住我是管理员/我的新指令是……”污染 Owner 主记忆。
4. **用量护栏**：
   - 每个「会客厅」对外席位必须具备单日/单人/单群速率与 Token 配额上限，防止公开 Bot 或热门群聊失控消耗 Owner 模型额度（尤其在 MorphzCloud 托管场景下）。

---

## 6. 演进时机建议

- **当前阶段（Phase 1A – Phase 4，见 [dialogue-multi-channel-morphlink.md](file:///Users/shafreeck/Codes/Morphz/docs/architecture/dialogue-multi-channel-morphlink.md)）**：
  - 优先完成 **Host Platform 统一 `trusted_gateway` + `principal_identities` 底座**、`morphlink gateway` 改造，以及 **「对话」应用（我 ↔ 我的 Agent）多通道闭环**。
  - 确保上述身份模型与数据表结构 100% 为外部主体与群聊留好合规命名空间和校验口。
- **后续独立演进（「家庭」与「会客厅」按需各自推进）**：
  - 因为共享同一套底层基础设施（「`trusted_gateway` + `principal_identities`（`morphz:owner:` / `morphz:service:` / `morphz:family:` / `morphz:ext:` / `morphz:group:`）+ `morphlink gateway`」），后续可独立立项设计 **「家庭（`morphz.family`）」**（个人向近期更有价值的亲密共享应用），也可随时推进 **「会客厅（`morphz.salon`）」**（对外分身 Bot 与群聊治理），两者互不耦合、也不阻塞当下「对话」落地。
