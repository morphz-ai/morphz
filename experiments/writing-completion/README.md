# 中文写作补全原型

使用已有 Morphz Agent、真实 Mind 快照及 Session IO。独立补全 Session
保存测试输入与回执，主聊天和业务 Context 不接收这些合成测试文字。
这是一项可运行的本地实验，尚未作为正式认知应用安装，也没有修改 Runtime。

## 运行与使用

需要 Node 24.13+ 和现有可用 Runtime。显式指定获授权的记忆来源 Session、
模型及档位；没有模型自动切换或继承主聊天设置。

```sh
node experiments/writing-completion/server.mjs \
  --config "$RUNTIME_CONFIG" \
  --source-session "$SOURCE_SESSION_ID" \
  --model "$WRITING_MODEL" --effort "$WRITING_EFFORT" \
  --results "$PRIVATE_RESULTS_DIRECTORY" --budget 12
```

将输出的本地地址放进原 Morphz 的「浏览器」。点击「连接现有 Agent」，
等待真实记忆快照准备完成，然后写中文；「补全」用于单次调用，
「停笔时补全」在主动启用后等待 900ms 停笔，只发一条请求。
工具栏的「思考」默认关闭，打开时使用 `--effort` 指定的档位。
浏览器记住这个选择，切换本身不会发起补全。每次补全通过 Session IO
指定思考档位，可在测量记录里核对本次档位和上游推理 Token。
候选以灰字预览，完整提交后 Tab 接受，Esc 忽略；接受可一次撤销。
输入法组合期间不调用，改文、移动光标或选择内容后不采用旧候选。
详情展开才显示模型调用测量。正文仅保留在本页内存，刷新会清空。

`--provenance <私有来源回执.json>` 可复用本实验已创建的 TEST Session。
它先验证 Agent／Context／模型绑定，并只读取这个 Session 的追加序号头，
不拉旧消息来打开页面。不要同时用多个进程操作同一个补全 Session。
运行预算是每次显式启动的模型调用数，最大 24；浏览器刷新不会重置它。

批量基线使用相同启动参数：

```sh
node experiments/writing-completion/benchmark.mjs \
  --config "$RUNTIME_CONFIG" --source-session "$SOURCE_SESSION_ID" \
  --model "$WRITING_MODEL" --effort "$WRITING_EFFORT" \
  --results "$PRIVATE_RESULTS_DIRECTORY" --count 6 --thinking on
```

传 `--thinking off` 测试关闭思考。固定的六个样例顺序调用，没有自动重试。所有原始回执放在调用者
指定的私有目录，目录和文件权限分别为 0700／0600。不要提交原始记忆、
凭据、Context Encoding 或带私人事实的模型输出。提交的测量文件经过显式
筛选，仅含合成样例、公开模型名和数值，不含原记忆、路由凭据或私人 ID。

## 边界与验证

数据及读取职责见 [MODEL.md](MODEL.md)，实测及下一步取舍见
[REPORT.md](REPORT.md)，可复核数值见 [measurements.json](measurements.json)。
独立写作模型由 `--model`／`--effort` 绑定；当前记录以主聊天所用模型作为
首轮基线，没有擅自选择另一模型。正确性检测和灵感尚未实现。

```sh
node --test experiments/writing-completion/test.mjs \
  experiments/writing-completion/browser-test.mjs
```

浏览器回归使用已安装的 `application/node_modules/playwright`，测试截图明确
属于合成自动化环境。原应用验收另记，二者不互相替代。本实验不要求 Rust
重建、服务重启或完整仓库 CI。
