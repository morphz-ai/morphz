# Runtime 缓存依赖与组合场景审计

2026-12-18 · 初版审计基线 · Runtime 源码 `45b785eeaa59` · 本地检查点 `225b5ad8a88c`

**首要问题是复用的判断范围过大。** 两个任务可以共用认知、目录或调度器，同时具有不同的可复用历史。一次工作既会读取已有信息，也会改变其他工作的可见内容。判定应以每个读取者已经发出的内容为单位，结合这次要发什么、有没有权继续发送来做。

初版审计在真实 Runtime 上复现了四类问题，涉及候选快照、线程组、认知版本、目录与认知增量的组合。每一类都安排了对照。初版只采集证据。修复后的结果见[分支复用复测](cache_branch_validation.md)。以下成本观察来自既有模型用量，组合实验使用本地受控响应，二者不混算。

## 先看用户遇到的情况

12 月 18 日 17:11:28 至 18:10:11（北京时间，按用量落库时间），309 笔 `gpt-6.3-astra` 请求，共输入 31,733,946，命中 25,547,975，**加权命中率 80.51%**，21 笔零命中。每笔都计入，包含初次、重试、切换、维护、子任务。按模型尝试和物理请求摘要分别校验，各 309 个唯一值。这个窗口跨本机更新，只用于定位问题，不用来比较版本。

- 10 个独立空白子代理累计 187 笔，命中率 86.47%。14 次零命中集中在初始请求与转工作模式。165 笔标记 `reuse` 的请求没有零命中，合计命中率 87.73%。
- 共享认知的复杂任务窗口 17:35:51 至 18:00:14，共 87 笔，输入 16,088,095，命中 12,128,744，**75.39%**。其中 61 笔 `reuse` 达 94.98%。这个窗口包含主对话、同会话子线程和目标收尾。子线程自己的 45 笔 `reuse` 达 94.36%。
- 随后 18:16:15 至 18:25:43 的 11 笔普通使用，9 笔复用、2 笔追加认知，共 2,102,520 输入、2,077,568 命中，98.81%。不同工作负载不能直接相减当作修复收益。

### 87 笔窗口按本地记录的理由分解

| 本地判断 | 笔数 | 实际未命中 Token | 占全部未命中 | 核查方向 |
|---|---:|---:|---:|---|
| 契约变化 | 12 | 1,279,516 | 32.32% | 其中主对话 9 笔在不同档位交替时重建。检查它自己的上一条兼容分支。 |
| 退役 | 7 | 930,857 | 23.51% | 查实际交集和第一条不再安全的消息。 |
| 正常续接 | 61 | 558,315 | 14.10% | 包含正常新增输入、末尾更新、服务端未复用等。 |
| 最终预算回退 | 2 | 392,370 | 9.91% | 核对最后一次计量、警告、工具和路由变化。 |
| 版本推进时投影不匹配 | 2 | 367,602 | 9.28% | 两次有不同的退役交集。 |
| 进入工作模式 | 1 | 218,947 | 5.53% | 工具集和前缀均可能变。 |
| 找不到快照 | 1 | 193,593 | 4.89% | 核对目标收尾时没有指针的调用。 |
| 跨轮准入被拒 | 1 | 18,151 | 0.46% | 这笔仍有 91.43% 命中。 |
| **合计** | **87** | **3,959,351** | **100%** | 各行按一笔最后报告的理由互斥归类。 |

本地标签只能说明尝试经过了哪道判断。同一请求有可能既选错快照，又被线程组挡住。`new_seed`、发出的消息是否改变、服务商实际命中量各是独立证据。例如一次本地 `contract_changed` 仍然保住了前一笔全部 12 条输入，实际命中 204,174 / 204,910。另一次 `cross_turn_blocked` 保住 11 / 12 条，实际命中 193,536 / 211,687。

未命中最多的部分不一定最能节省。主对话 9 笔共 883,236 未命中，占窗口 22.31%。这只是影响范围。只有证明确实能继续发送的前缀、且受控对照中多命中的部分，才能按差价算收益。总费用按每个实际路由的费率计算未命中输入、缓存读取、输出及单列的写入等费用。推理已包含在输出时只计一次。样本没有同任务修复后费用，不给节省百分比。

## 内核如何把两个任务连在一起

| 决策位置 | 目前实际上在判断什么 | 何时需要重建，何时可以保留 |
|---|---|---|
| [上下文投影](../../morphz/src/orchestrator/context/encoding.rs) · `scope_session_work` | 最终工作集决定可见的会话、调度、任务与结果。 | 先处理主体、隔离、授权和预算降级。无权查看的内容不能出现在任何一条旧消息里。 |
| [选择候选](../../morphz/src/memory/prompt_cache_page.rs) · `CallPointers` | 最新一次会话调用，加当前根任务的较早有效指针。另有很窄的晚到退役补救。 | 新根没有自己的旧指针。最近完成的是别的分支或不带指针的收尾时，兼容的原分支可能根本没被拿来比较。 |
| [准入](../../morphz/src/orchestrator/orchestrator/activation.rs) · `compatible_seed_evaluation` | 先比较契约、压力、退役与来源，再判断同根、首次跨轮、已绑定续接及投影。 | 档位、角色、绑定和可见性各自有意义。一次拒绝不应断言所有候选都无效。 |
| [调度过滤](../../morphz/src/orchestrator/orchestrator/attempt.rs) · `ordinary_turn` 和 [跨轮条件](../../morphz/src/orchestrator/orchestrator/delta_refresh.rs) · `seed_turn_permissions` | 目标、计划、线程组、工作分配只要有一项非空，就连已绑定分支也失去普通跨轮资格。后台任务另有归属检查。 | 状态在末尾可替换时，应分清当前任务拥有、正在等待、只读可见、完全不可见。不能把旁观等同接管。`append_execution` 还有更严格的精简编码条件，失败不等于一定重建。 |
| [认知证明](../../morphz/src/orchestrator/orchestrator/delta_mind.rs) · `project / verify_shared` | 每一个推进的版本都需要新增的可表达认知行及连续、可信的回执。独立线程的提交可按范围取证。 | 纯退役没有新增行，即使没碰到读取者的输入也会失败。不能简单跳过版本、清空计数或泄露另一会话的事务正文。 |
| [投影组合](../../morphz/src/orchestrator/orchestrator/terminal_and_cache.rs) · `current_evaluation_forms` | 对照旧 Inbox、Mind、目录、内核和求值。当前仅在版本未推进且跨根、状态分离时传入刷新证明。 | 稳定目录单独刷新、纯追加认知单独推进可以通过，同时发生却可能被拒。不要把目录扩展和旧 Inbox 中间插入的许可绑在一起。 |
| [增量历史](../../morphz/src/orchestrator/orchestrator/activation.rs) · `structured_delta_cache_transport_for_session` | 校验使用中的历史、旧增量、工具配对和认知证据。 | 必须同时检查 Seed、初始增量、历史增量、工具输出、附件、可见来源和迟到事件。不能只查最早的 Seed。 |
| [图像](../../morphz/src/orchestrator/orchestrator/thread_images.rs) · `retained_read_images / interleave` | 按线程代次核对图像来源，并固定到对应输入。 | 不能让别的线程获得原图。撤销或退役后不可通过末尾声明来抵消已经发送的内容。 |
| [最终计量](../../morphz/src/orchestrator/orchestrator/attempt.rs) 与[维护协调](../../morphz/src/orchestrator/orchestrator/maintenance.rs) | 最终模型、工具、状态分离能力和实际预算均要复核。维护归属只决定谁处理压力。 | 不能绕开安全预算。维护一次仍可能使多条不同前缀分别失效。 |
| [物理路由](../../morphz/src/provider/routing.rs)、[缓存标识](../../morphz/src/provider/errors_and_cache.rs)、[逐请求证据](../../morphz/src/provider/cache_evidence.rs) | 工具、模型、档位、协议、稳定提示等进入物理标识。真实请求的属性与输入分别摘要。 | 档位不同时保留不同标识。回到原档位再和原档位比较。即使客户端完全一致，仍需服务端返回用量证明命中。 |

### 四个可复现的缺口

1. **会话最近一条调用遮住原分支。** 原主对话 A 用 high，B 用 low。B 的推理还没返回时，A 继续读文件，前 4/4、7/7 条全部保留。等 B 更晚完成，下一条 A 的属性和 key 与 A 上次一致，却只保留 1/8 条。串行交替也只保留 1/4 条。把 B 放到同一认知库的另一个共享会话则保留 4/4。问题出在回到 A 时的候选选择。不能由此推断服务商一定按档位清空缓存。
2. **线程组与已采用的历史相互影响。** 同档位、同工具，父线程从自建快照开始，组内续接保留 2/2 条。从先前对话接用快照，同样操作只保留 1/6 条。两种起点下，在组内任务仍运行时连续两次独立追问都触发 `cross_turn_blocked`。即使解决候选选择，第二层仍然挡住了复用。
3. **全局版本增长触发局部无变化的重建。** B 读取文件再退役，A 从未见过该结果。无论 B 为隔离或共享，A 都只保留 1/4 条。若 A 之前已实际收到文件内容，必须移除旧内容。现场 17:43:54 的事务退役 10 条，工作线程旧 Seed 的 49 条观察原样保留，已追加的 43 条观察也未命中退役集合，Mind 内容一致。17:55:33 的事务退役 26 条，Seed 中 50 条都未命中，但历史增量中的 38 条有 10 条需要移除。这里以重建时的前沿为准，包含一条在事务之后落库的旧版本增量。剩余记录还有按过滤后历史重新计算的 [attempt 序号](../../morphz/src/orchestrator/context/transaction.rs) 变化。这两笔分别有 194,271 与 173,331 个未命中，不能按同一种方式处理。
4. **两种原本能单独成立的变化没有组合。** B 新增检查点而 A 不需更新会话目录，A 保留 4/4。只发生可见会话活动变化，A 也能保留 4/4。两者同时发生，A 报 `directory_changed`，只保留 1/4。写入方两次都走 `append_mind` 并保留 5/5。

### 两项仍需更多证据

- **目标收尾。** `objective_update` 的完成路径记录调用，但明确不附带快照和增量指针。现场有一次新消息取到这样的最后调用，当时最终回复尚未落库，出现 `seed_unavailable`。同时可见执行节点能力也有变化。只解决指针未必能保留旧输入。需要把相同能力、不同能力和完成先后顺序正交对照。
- **预算回退。** 两笔 `late_budget` 的完整请求估算分别为 208,471 与 208,458，接近 209,716 的软阈值，低于 229,376 的临界值。现有记录没有被放弃的候选最终计量，无法断言是多余回退。应记录最终候选和完整请求的可比数字、触发条件及警告归属，不存用户正文。不能只靠降低告警灵敏度来保缓存。

## 回归判据与重跑

[组合测试](../../morphz-evals/tools/work_cost_topology.py) 启动临时的真实 Runtime、Application 测试宿主和 SQLite。HTTP 接收端提供受控响应，不接入个人账户。由真实 Session IO、工具、事务、调度器执行。按最终请求摘要关联用量回执，逐条校验属性和输入，不能用回执落库的顺序代替发送顺序。两轮分别用本机 release 与 debug 二进制，各 15 组，均有 7 组出现同样的 10 处中断。发出的请求分别为 113 和 112 笔，组完成可能多一次父线程唤醒。

分数为从第一条起连续相等的完整输入项数 / 比较起点的稳定输入项数。只排除明确位于末尾的当次求值更新和当前标注回执。模型、工具、档位、缓存标识等输入之外的参数也要相同。**1/8 表示八条只保留一条，不能换算成 12.5% 的 Token 命中率。**

| 测试 | 实际观察 | 结论 |
|---|---|---|
| posture | Chat 4 个工具，Work 46 个，连续 Work 保留 2/2 | 区分工具集切换和连续工作 |
| parallel | 同会话同档，另一线程晚完成，读文件续接 7/7，回来后 8/8 | 通过 |
| late-low | 同样顺序，另一线程改 low，读文件续接 7/7，回来后 1/8 | 缺口 1 |
| effort | 同一会话 high → low → high，回来后 1/4 | 缺口 1 |
| effort/shared | 不同共享会话，回来后 4/4 | 通过 |
| delegate/blank | 子代理无父历史、无父认知，父返回 10/10 | 通过 |
| delegate/mind_only | 子代理有认知、无历史，父返回 10/10 | 通过 |
| delegate/current_session | 子代理有相应历史与认知，父返回 10/10 | 通过 |
| spawn/cold | 父续接 2/2，组活跃时两次独立追问各 1/2 | 缺口 2 |
| spawn/warm | 父续接 1/6，组活跃时独立追问 1/6、1/2 | 缺口 2 |
| checkpoint/isolated | 同一认知库，A 看不到 B 的文件，新增认知可追加，4/4 | 通过 |
| checkpoint/shared | 可见会话动态和检查点同时变化，1/4 | 缺口 4 |
| retire/isolated | A 无权查看 B 的文件，B 退役该结果，A 保留 1/4 | 缺口 3 |
| retire/shared | B 读取并退役，A 中间没发请求，保留 1/4 | 缺口 3 |
| seen-retire/shared | A 确实见过 B 的结果，退役后检查 B 以及 A 接下来的两次请求，均无原文 | 正确性对照通过 |

每个场景分别启动新环境。`spawn` 在真实父子请求都已到达 HTTP 接收端之后发两次独立追问，随后释放任务，核实父子关系、完成状态和后续正常复用。`delegate` 走独立子会话，不能只按线程名称归类。`retire` 使用文件正文中的唯一标记，单纯检查 `new_seed` 不算隔离验证。

### 其他特性的证据边界

| 范围 | 本轮已核对 | 仍然需要的对照 |
|---|---|---|
| 共享与隔离、撤权、跨主体 | [会话并发回归](../../morphz-evals/tools/work_cost_wire.py) 覆盖同主体、网关双主体、双方分别隔离、共享后撤权，检验实际请求 | 不同主体分别使用不同账户、工作集驱逐与回滚同时发生 |
| 输入、打断、定向追问、重试、重启、审批 | Rust 的 Session IO、标注、steer、approval、来源代次与重启用例，SQLite 与 PostgreSQL 有对应的专项测试 | 每条完整分支的物理前缀和实际费用，特别是替换代次与权限恢复 |
| 群组、目标、定时任务、后台作业 | 受控父子并发，Rust 的嵌套组、等待、目标接管、定时任务、已交付终态裁剪与维护协调测试 | 同一追问对照无组、有组、有目标、有计划、有分配、仅后台作业，以及完成先后顺序 |
| 认知维护 | 真实事务的新增、检查点、退役与跨会话对照。Rust 检查回执顺序、分叉、回滚、使用计数、引用与保护 | 单独测修订、替代、恢复、重排与混合事务的第一处不可复用输入，特别是 256K 接近临界时 |
| 图片、浏览器和电脑操作 | [单图与双线程](../../morphz-evals/tools/work_cost_media.py) 和 [连续 30 图](../../morphz-evals/tools/work_cost_images.py) 回归，含召回、退役和末尾位置。核查 Work 工具清单 | 真实浏览器、电脑控制的切换与授权变动没有做付费对照 |
| 工具、模型、路由 | 正式宿主投影、工具按需展开、四种协议的相关 Rust 用例、工具和参数变更对请求属性的影响 | 本次所有组合只在本地 Responses 接收端复现。其他协议、账户轮换、代理转发或服务端命中不能由此推得 |
| 缓存证据和压力 | SQLite 与独立 PostgreSQL 查询计划、分页完整性、预算、警告、重试、成本与零命中统计用例 | 多进程共享调度、稀疏摘要中间分歧、真实超长任务的整周期成本 |

### 检查方式

从项目根目录按[回归说明](work_cost_regression.md)准备 Runtime 和 Application 后执行。

```sh
python3 -B -m unittest discover -s morphz-evals/tools -p test_work_cost.py -v
python3 -B morphz-evals/tools/work_cost_topology.py --bin target/release/morphz
python3 -B morphz-evals/tools/work_cost_topology.py --bin target/release/morphz --strict
```

初版允许对应场景报告已知缺口，严格检查当时失败。修复后常规检查和严格检查都会拒绝任何缺口，包含原来允许的四类结果。工具名、物理消息边界、请求属性、线程归属与授权仍分别校验。离线回归不涉及供应商缓存命中或价格。

[静态检查](../../morphz-evals/tools/test_work_cost.py) 按当前 Rust 声明逐一比对下表的 45 项类型或操作表，覆盖 354 个字段、变体与操作，另用实际请求校对 Chat 和 Work 工具名。它会提醒新增入口进行审查，无法检测所有同名字段的语义变化。应在新增能力时同时补一个“有干扰”和一个“无干扰”用例。Application 的离线检查独立于模型评测密钥，专用模型评测开始前也会跑组合检查。

## 修复顺序与验收

**第一步，统一选择分支和判定归属。** 给定请求的主体、会话、上下文、授权范围和契约，先查已有根任务绑定，再查该会话同契约的候选。无缓存指针的收尾不应覆盖有效候选。读取必须在相同因果上界内按索引有界查找，只存定位所需的摘要与指针。候选没有任何授权作用。原本因档位、工具、模型或身份不同应分开的请求继续分开。按同一候选分别报告“无兼容指针”“无权继承”“已有分支不能延续”“物理前缀不同”，保留各项证据。

把调度判断拆成己方拥有、必须消费的结果、只读可见、不可见。只有当前协议可完全替换末尾、旧内容仍然可见且工具和接管权已验证时，旁观任务才可只更新末尾。另一个任务的运行、结束、租约续期不应单独断掉自己的分支。不能通过统一思考档位、删除所有跨轮校验或隐藏待交付结果来解决。优先同时消除缺口 1、2，再验目标完成路径，避免一个判断修好后才看到另一个。

**第二步，把各类变化组合验证。** 为每一版事务证明当前读取者的实际变化。纯退役且无交集时，仍要校验版本连续、可见来源、旧消息原文和顺序、工具配对与媒体归属。保留版本推进事实，避免对其他会话暴露退役清单。只允许已证明可扩展的目录与已核实的认知追加一起使用。旧消息间插入、权限收窄、缺少回执仍分别校验。若旧内容确实被撤销，保留首个不安全消息之前仍成立的完整消息，重新投影余下后缀。绝不把旧内容连同“请忽略”一起发出。

**第三步，先核对最终预算，再测真实成本。** 以相同任务验收、模型、账户、路由、工具、思考档位、硬上限及可见性做配对。纳入多轮 256K、跨维护、并发交替、多图和分支收尾。单列首次和稳定期，全程保留零命中、维护、重试、子任务和额外唤醒，核对输入、未命中、缓存读取、输出、完成质量和总费用。出现越权、旧信息复现、回复漏发或重复交付直接失败。不要因为某一段命中率提高就推广到所有使用方式。

## 内核依赖清单

此表是代码审查清单。每行列出同一类判定涉及的字段或变体，同名类型的多行合起来覆盖整个类型。静态检查只能发现表内类型的成员变化，不能证明语义正确。新增类型、改变既有成员含义或新增宿主内部操作时，也要补充场景。工具名只对应本次注册的 Desktop 测试宿主、默认权限环境和 Responses 路由，不代表每个部署都有相同权限。

<!-- cache-inventory -->
| 类型 | 成员 | 对缓存的影响和核查要求 |
|---|---|---|
| `SessionMountKind` | ExistingContext NewBlankContext NewContextFromMind DelegationProjection | 同认知库不代表同会话。空白、认知快照、授权投影各自起链，不能借父线程的原始输入。 |
| `SessionContextSharing` | Shared Isolated | 共享认知可跨会话变更。目录、历史、活动和文件按本次可见范围重新证明。 |
| `SessionProjection` | Full MetadataOnly | 元数据可见不授权读取历史。降级要剔除旧字节。 |
| `SessionWorkingSetExclusions` | archived retired isolated outside_window over_count token_budget | 排除计数可更新。若被排除的行已进前缀，则不能继续发送。 |
| `Content` | Json Utf8 Resource | 消息格式、可见正文、资源引用影响输入。保留类型、作者、真实时间和可追溯来源。 |
| `MessageDispatchMode` | Interrupt Parallel FollowUp | 打断保留已出正文，独立并发不覆盖对方，追问按绑定路由续接。核对观察内容和排序。 |
| `InputDestination` | Thread Objective UserInput | 定向输入的执行者、代次和等待请求必须匹配。禁止从别的会话继承操作目标。 |
| `Activation` | mode initial_posture model_alias reasoning_effort harness response_annotations | 影响当前求值协议、路由和工具。回到原配置时应重查原分支。 |
| `Activation` | dispatch_mode interrupt_if_pending input_destination input_context | 决定投影和因果边界，条件打断与定向输入必须匹配原线程。 |
| `Activation` | write_roots permission_mode target_id | 重新验证本次读写范围、权限和执行节点。不能从缓存取得授权。 |
| `PermissionMode` | RequestApproval AutoReview FullAccess Custom | 检查审批与恢复后的可见权限和工具。每次实际执行仍需走权限判定。 |
| `InitialPosture` | Chat Work | 上层首轮选择决定初始工具。 |
| `SessionPosture` | Chat Work | 同一根请求的维护回执不得降档。检查新请求退回、显式选择、重启恢复和带召回结果升级时的首笔 Work 基线。 |
| `Protocol` | Off On | 消息标注协议属于返回契约。临时回执归当前线程代次。 |
| `AnnotationKind` | Title Progress Result Intent ObservationResult | 核对工具调用和观察的真实来源。完成旧线程不能复用其交付权。 |
| `TerminalDecision` | Deliver NoReply UserInput | 真实回复、静默、请求补充分别验收。无模型请求不能记成缓存命中。 |
| `NoReplyMode` | Silent Wait | 等待恢复时重算信号和仍待处理的结果。 |
| `ThreadKind` | DialogueTurn Execution Delivery | 对话与执行可参与普通续接。交付只走适用的授权路径。 |
| `ThreadLifetime` | Attached Durable Disposable | 影响生命周期、恢复与取消。不能仅凭存活时长决定复用。 |
| `ThreadSupervisorKind` | Thread Evaluation Objective Runtime None Legacy | 区分监督关系与缓存分支，旧记录缺少归属时不得猜测。 |
| `ThreadGroupPolicy` | All Any | 组结果和取消按真实屏障处理。活跃组可影响调度，但目前也会挡住无关追问。 |
| `ThreadControlAction` | Pause Resume Cancel | 暂停、恢复、取消后核对执行代次和未交付结果。 |
| `ThreadPhase` | Idle Runnable Running Waiting | 当前调度摘要放在末尾。历史终态无结果时不重复展开。 |
| `DeliveryStatus` | None Pending Deferred Delivered | 仍需交付的结果不能被静默省略。已交付的线程不应继续影响独立请求。 |
| `ScheduleStatus` | Queued Paused Dispatched Completed Cancelled | 当前投影只要有计划就进入保守限制。应查是否真是本请求所有的任务。 |
| `WorkAssignmentStatus` | Queued Running Succeeded Failed Cancelled Interrupted | 同样检查工作分配的归属。仅存在于存储中不代表会进入投影。 |
| `ObjectiveStatus` | Active Paused Blocked Completed Cancelled Failed | 目标求值和收尾有自己的工具与控制信息。可见目标目前影响跨轮准入。 |
| `ObjectiveWaitCondition` | ToolTask Delegation ThreadGroup Timer Permission UserInput ExternalEvent ResourceAvailable | 唤醒必须重验目标代次、资源和输入来源。等待本身不应改变旧消息。 |
| `DelegationStatus` | Queued Running Completed Failed Cancelled | 子代理按挂载范围独立起链。父线程依赖可见的新结果及交付状态。 |
| `KernelCommandPayload` | SpawnSupervisedGroup PromoteThread ControlThread SupersedeThread | 组、提升、控制、替换影响监督关系和代次。检查活跃组内外、不同完成顺序。 |
| `KernelCommandPayload` | ControlObjective ClaimObjectiveEvaluation RenewObjectiveEvaluation PrepareObjectiveCompletion FinishObjectiveEvaluation | 归属、租约和结束阶段区分。续租的内部时钟不应单独改变前缀。 |
| `KernelCommandPayload` | TransitionActivation RestartDialogueTurn CommitExecutionJobOutcome CommitDeliveryOutcome CommitThreadOutcome | 旧执行记录不能覆盖新分支。区分追加可见结果、代次更替和无缓存指针的收尾。 |
| `KernelCommandPayload` | RegisterDependency SatisfyDependency SatisfyThreadResourceDependency CancelDependencies | 只将当前可见的依赖与唤醒交给模型。恢复时验收丢失、重复和过期事件。 |
| `ContextView` | context_id active_session_id active_principal_id parent_session_id session_working_set sessions | 上下文、主体和可见目录。仅补充会话和活动变化可在符合条件时刷新。 |
| `ContextView` | event_sequence_upper_bound event_visibility_snapshot references | 用于证明有界读取和一致性。不是可替换的全局最新值。 |
| `ContextView` | custom compiled_custom execution_targets execution_target_access evaluation_model_policy capability_bindings | 自定义指令、能力、可见执行节点及授权属于契约。只变心跳时间可保留。 |
| `ContextView` | discoverable_mobile | 仅在本地暂存可按需发现的移动执行节点，不序列化。仅当本次 Work 提供 `list_targets` 时，才从目录和授权中同步移除这些候选并重新渲染；Delta 按最终可见的两组记录判断复用。 |
| `ContextView` | activation active_activations concurrent_activations background_tasks wake | 自己的唤醒与旁观信息分别验证。末尾重算不能留下结束任务。 |
| `ContextView` | threads thread_groups thread_group_members thread_outcomes thread_signals thread_phases | 检验最新调度、归属、完成屏障、尚未收取的结果及父子链。 |
| `ContextView` | schedules objectives work_assignments | 当前跨轮判断看列表是否为空，尚未按归属与读写影响细分。 |
| `ContextView` | thread_read_images observations state | 已绑定的原图只随读取线程对应增量保留。观察和认知按本次实际可见内容逐项核对。 |
| `ContextView` | cognitive_clock turn_budget token_budget_policy pressure attribution sexpr | 时钟和最新预算保留语义。归因、编码结果与预算判定分开。 |
| `ContextObservation` | session_io io_resources io_page io_limits io_message io_format_binding response_annotation_receipt | 绑定原始输入、附件可见性和回执。不能只比较纯文本。 |
| `ContextObservation` | file_evidence | 仅从可信执行事件提取，不序列化。批内文件正文去重会改变调用与回执的可见内容，复用前缀须以实际渲染结果为准。 |
| `ContextObservation` | id reference session_id principal_id dispatch_mode input_destination response_disposition concurrent_assistant_reply interrupted_assistant_reply | 归属、打断和并发决定谁能看到怎样的历史。 |
| `ContextObservation` | sequence turn attempt caused_by kind topic actor timestamp | 顺序与因果不可丢。过滤后重编号本身也会改动物理内容。 |
| `ContextObservation` | preview truncated representation visible_chars total_chars retrievable protected tool_name tool_status output_empty resource freshness usage | 缩略、引用、资源变化及保护状态重新核对。旧工具请求和结果须配对。 |
| `ContextUsage` | recall_count_total recall_count_recent last_recalled_sequence | 召回遥测在模型投影中归零。 |
| `ContextUsage` | reference_count_total reference_count_recent last_referenced_sequence | 仍须按实际投影比较。 |
| `ContextUsage` | referenced_by_active_frames | 活跃来源边已由 Mind 表达。Runtime 保留完整计数，模型不再重复接收这一衍生值。 |
| `CONTEXT_OPERATIONS` | create derive checkpoint | 新增行、版本、可见来源与提交回执均须匹配。 |
| `CONTEXT_OPERATIONS` | relate protect | 普通新增关系与同事务保护新帧可追加。替代关系或保护旧帧改变既有内容。 |
| `CONTEXT_OPERATIONS` | retire restore | 分开检查旧快照、已追加记录和完全无交集。恢复旧记录必须重新证明顺序与可见性。 |
| `CONTEXT_OPERATIONS` | retire-session restore-session | 工作集变化须重新验证全部保留行和会话权限。 |
| `CONTEXT_OPERATIONS` | revise unprotect place unrelate rollback drop-checkpoint | 现有认知改写、重排、回滚、删除需要与旧前缀对照。不能伪装成纯追加。 |
| `SessionDeltaContractInputs` | legacy_contract_digest agent_id context_id session_id initiating_principal_id | 上游模型、思考档位、阶段、系统提示、工具、自定义指令，以及本地身份边界。 |
| `SessionDeltaContractInputs` | posture omit_language_card response_annotations harness_profile harness_binding runtime_directive return_binding | 模式、外壳、返回格式与指令变化分别核对。 |
| `SessionDeltaContractInputs` | capability_bindings execution_targets execution_target_access evaluation_model_policy | 可见能力、节点与模型委派权限。集合和授权不可与心跳混为一谈。 |
| `SessionDeltaCacheRequest` | context_id principal_id session_id root_turn_id activation_id event_sequence_upper_bound event_visibility_snapshot max_bytes | 限定候选集合和读取证据。缺页、跨界、前沿不一致均不能放行。 |
| `SessionDeltaCacheRequest` | legacy_contract_digest session_contract_digest posture split_state protocol allow_cross_turn allow_bound_turn | 区分首次使用和延续已绑定分支。以实际路由能力判断能否替换状态。 |
| `SessionDeltaCacheRequest` | context_version session_directory_fingerprint observation_state_fingerprint pressure_level | 版本推进、目录刷新、观察状态、压力应独立查证后组合。 |
| `SessionDeltaCacheRequest` | mind_source_labels | 仅用当前 Mind 已解析的来源短名核对 derive 回执。不得据此读取原文、增加 Inbox 记录或扩大可见范围。 |
| `SessionDeltaCacheRequest` | retired_observation_ids context_observations media current_context_message context_message_prefix | 必须核对当次实际投影，不能只对版本号。 |
| `PromptCacheTransportSeed` | version contract_digest session_contract_digest root_turn_id context_version session_directory_fingerprint observation_state_fingerprint pressure_level | 候选锚点及兼容性约束，不能单靠最近一次调用决定。 |
| `PromptCacheTransportSeed` | context_message context_observation_ids initial_deltas seed_max_observation_sequence | 必须覆盖完整快照、初始工具增量和已见事件上界。 |
| `PromptCacheLineageStep` | version seed_event_id seed_event_sequence root_turn_id activation_id appended_deltas | 依据来源与顺序回放。旧分支的增量不得自动拼入当前分支。 |
| `PromptCacheDeltaKind` | ToolOutput Observation MindAppend TurnEntry | 工具、观察、认知增量与临时求值分开。仅可替换状态的协议可丢弃旧求值。 |
| `FinalBudget` | MissingCount Incomparable Critical WarningRequired RescueGrowth Coordinated | 区分最终计量缺失、口径不一致、硬边界、需要告警、救援增长及成功协调。 |
| `MaintenanceAssignment` | Headroom Peer Owner Critical Ineligible | 维护职责在推理前分配。它不能证明某个读取者的前缀一定受事务影响。 |
| `DeltaReason` | Disabled UnsupportedShape MissingMeasurement CriticalProjection Recovery PolicyChanged | 策略、协议、计量、安全恢复、压力或路由不允许。未量出安全预算不得冒险。 |
| `DeltaReason` | Initial DirectoryUnavailable SeedUnavailable | 冷启动、指针目录缺证据、选中记录无有效快照分开处理。 |
| `DeltaReason` | ContractChanged CrossTurnBlocked | 先审查候选选错，再检查跨轮准入。日志记录的一个理由可能遮住另一个。 |
| `DeltaReason` | PressureChanged Retired SourceUnavailable DirectoryChanged | 警告无法恢复、退役或来源缺失、目录不可刷新。逐项核实真实依赖。 |
| `DeltaReason` | ObservationChanged ProjectionChanged MindProjectionChanged | 对照顺序、投影与版本推进。最后一项也可能是旧收件箱不再匹配。 |
| `DeltaReason` | LineageUnavailable MindReceiptMissing MindReceiptMismatch MissingCommitSource InvalidHistory | 读取预算、证据缺失、回执不符、提交来源缺失或链条异常。拒绝信任不完整的记录。 |
| `DeltaReason` | MissingMedia MissingOutput | 缺原图或工具配对结果不可以既有引用假装完整。 |
| `DeltaReason` | Reuse AppendMind | 本地续接、带认知追加的续接。都不保证上游命中。 |
| `DeltaReason` | Budget LateBudget WorkEscalation | 初选预算、最终发送前复核、切换工作模式。分别留存原请求与附加请求。 |
| `DeltaReason` | BlockLimit | 当前仅见枚举声明，不能据此推断有固定事件数限制。 |
| `ModelProtocol` | OpenaiResponses OpenaiChat AnthropicMessages GeminiContent | 当前仅全 Responses 且启用 Delta 的路径支持分离末尾。其他协议需要独立检查实际消息结构。 |
| `PromptCacheStrategy` | Delta Full Disabled ImplicitPrefix ImplicitContentBoundaries ImplicitMessageBoundaries ExplicitContentBoundaries | 本地增量选择与供应商缓存规划分开。Full 也能命中。 |
| `PromptCacheWireMode` | ImplicitText ExplicitContentBoundaries ImplicitContentBoundaries ImplicitMessageBoundaries | 单段、显式或隐式内容块、独立消息分别核对。不能跨协议套用测量结论。 |
| `ModelRouteAffinity` | None Session Context Objective Explicit | 区分会话身份、目标路由与实际账户。路由相同不能代替可见性证明。 |
| `ModelRouteSelection` | AvailableLeastRecentlyUsed Priority | 切换账户或候选可影响实际命中，需看最终物理请求。 |
| `ChatTools` | context_tx morph no_reply recall | 对话入口。验证切换、静默、认知维护和召回后的连续性。 |
| `WorkTools` | context_snapshot context_tx recall principal | 认知查询与修改、主体信息。核对事务回执和来源。 |
| `WorkTools` | delegate schedule_tx session_signal steer thread_control objective_create objective_amend objective_update | 线程、目标和定向输入。检查交替、晚到、收尾和无指针事件。 |
| `WorkTools` | deliver_message send_message request_user_input no_reply | 交付、等待和新唤醒。检查真实授权，绝不重复发送。 |
| `WorkTools` | read write edit search transfer | 核对 read 目录续页、edit 批量操作、路径、资源引用与裁剪。原图与读取者绑定。 |
| `WorkTools` | exec terminal eval dev_server run_program check_task_after kill_task task_status list_tasks | 后台任务归属、启动、完成、超时和续接。 |
| `WorkTools` | inspect_target list_targets resolve_target browser_use computer_use | 执行节点、控制授权及多模态输出。心跳与权限变化须区分。 |
| `WorkTools` | mobile_compute mobile_capture mobile_sensors mobile_system | 移动执行节点的沙盒、采集、传感器和系统操作。核对工具定义与节点授权，采集结果按可见性和媒体顺序进入上下文。 |
| `WorkTools` | request_secret | 用户通过钥匙串单独输入凭据。核对工作模式工具定义稳定，消息与图片标识均不携带凭据值。 |
| `WorkTools` | diagnostics harness_list harness_select host_morphz list_secrets list_skills | 工具参数、能力发现、宿主及配置边界。名称相同仍需对比实际定义。 |
| `WorkTools` | tool_schema | Desktop Work 在当前授权范围内查询原生参数。核对只追加工具结果，不切换执行节点、不更改工具数组或缓存标识。 |
<!-- /cache-inventory -->
