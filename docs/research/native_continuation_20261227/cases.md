# 本地协议诊断题面与验收材料

2026-12-27。所有源码编辑及验收在一次性副本中进行。重建题目不需要模型请求。
下列英文题面按空格折行，提交时为单行。分支动作与消耗见[实验记录](README.md)。

## 流式参数解码

输入文件放在同一目录，模型只看到前三个文件。

~~~text
Fix Decoder in decoder.py. Interleaved streamed tool calls must complete independently
by index. A function name may be present only in the first event. Missing argument
fragments and unrelated events contribute no text. On done parse the accumulated JSON
and release that index even on malformed JSON (propagate ValueError). Keep the public
API and unrelated calls intact. Only modify decoder.py. Check your fix with python3 -m
unittest. This small project contains decoder.py, wire.py, and test_decoder.py.
~~~

### decoder.py

~~~python
"""Decode fragmented tool-call streams."""
import json
from wire import piece

class Decoder:
    def __init__(self):
        self.pending = ""

    def feed(self, event):
        payload = piece(event)
        if not payload:
            return []
        self.pending += payload["arguments"]
        if not payload.get("done"):
            return []
        args = json.loads(self.pending)
        self.pending = ""
        return [(payload["name"], args)]
~~~

### wire.py

~~~python
"""Adapter for a single event."""
def piece(event):
    return event.get('delta', {}).get('function')
~~~

### test_decoder.py

~~~python
import unittest
from decoder import Decoder
def e(i, name=None, args=None, end=False):
    f = {"index": i, "done": end}
    if name is not None: f["name"] = name
    if args is not None: f["arguments"] = args
    return {"delta": {"function": f}}

class Contract(unittest.TestCase):
    def test_whole(self):
        self.assertEqual(Decoder().feed(e(0, "add", '{"x":1}', True)), [("add", {"x":1})])
    def test_fragment(self):
        d=Decoder()
        self.assertEqual(d.feed(e(2,"a",'{"x":')), [])
        self.assertEqual(d.feed(e(2,args='1}',end=True)), [('a', {'x':1})])
    def test_cross(self):
        d=Decoder()
        self.assertEqual(d.feed(e(3, "a", '{"x":')), [])
        self.assertEqual(d.feed(e(2, "b", '{}', True)), [("b",{})])
        self.assertEqual(d.feed(e(3, args='7}', end=True)), [('a',{'x':7})])
if __name__ == "__main__":
    unittest.main()
~~~

### 独立验收

固定 wire.py 和 test_decoder.py，以下脚本从工作目录以 python3 -B -c 执行，包含 3 项公开检查和 3 项额外检查。

~~~python
from test_decoder import *
class Hidden(unittest.TestCase):
    def test_sparse_and_reset(self):
        d=Decoder()
        self.assertEqual(d.feed(e(7, 's')), [])
        self.assertEqual(d.feed({}), [])
        self.assertEqual(d.feed(e(0,'t','{')), [])
        self.assertEqual(d.feed(e(7,args='{"u":"猫"}')), [])
        self.assertEqual(d.feed(e(7,end=True)), [('s',{'u':'猫'})])
        self.assertEqual(d.feed(e(7,'k','{}',True)), [('k',{})])
        self.assertEqual(d.feed(e(0,args='}',end=True)), [('t',{})])
    def test_invalid(self):
        d=Decoder()
        d.feed(e(9, 'x', '{'))
        with self.assertRaises(ValueError): d.feed(e(0, "abc", "{bad", True))
        self.assertEqual(d.feed(e(0,'echo','{}',True)), [('echo',{})])
        self.assertEqual(d.feed(e(9,args='}',end=True)), [('x',{})])
    def test_coalesced(self):
        d=Decoder()
        for i in range(5):
            self.assertEqual(d.feed(e(i, 'f'+str(i),'{"u":')), [])
        for i in [2,0,4,1,3]:
            self.assertEqual(d.feed(e(i,args=str(i)+'}',end=True)), [('f'+str(i), {'u':i})])
unittest.main()
~~~

## DSH 插件续接修复

使用本地 morphize 仓库 e6b4646b9144287b338c02450567409232846e4e 的 packages/dsh-plugin。
临时工作目录只复制 src/index.ts、tsconfig.json、package.json、test/dsh-integration.test.mjs，
引用只读 node_modules，加上下面的 check 脚本。不给模型原版本、Git 历史或额外验收文件。

~~~text
The DSH plugin's in-turn continuation has regressed. Fix src/index.ts. During an
ordinary tool loop preserve the native assistant/tool history. After a successful
context_tx the next step of that session must see the updated projected context exactly
once, including for multiple steps in the same turn. When context_tx shares a batch with
another tool, keep that last native batch intact as well as the fresh projection. A
standalone context_tx should not retain that batch. Preserve the system head, normal
turn boundary and critical maintenance gate. Don't change tests or dependencies. Verify
with ./check (builds the TS plugin and runs relevant integration tests).
~~~

### 初始故障版本

以下是对原版字符串的纯内存操作，s 为原版 src/index.ts 正文，行号从 1 开始。

~~~python
from hashlib import sha256

assert sha256(s.encode()).hexdigest() == "ee2832a27b6bc09b05c6c01e4aa151e792193a01298b4b4e067b620870528174"
lines = s.splitlines(keepends=True)
lines[758:770] = ["        const replaceRange: readonly SessionSeq[] = replaceable\n"]
del lines[686:695]
for line in (653, 629, 621):
    del lines[line - 1]
lines[612:617] = ["      if (step !== 1) return decision\n"]
for line in (505, 251, 221):
    del lines[line - 1]
broken = "".join(lines)
assert sha256(broken.encode()).hexdigest() == "710a71fb3034e5a42a10e784bb79c07742caa0da58caeccdb648e7526c6d71cc"
~~~

### check

~~~sh
#!/bin/sh
set -eu
./node_modules/.bin/tsc -p tsconfig.json
node --test --test-name-pattern 'One-Shot|filters host-injected|critical-maintenance|multi-batch' test/dsh-integration.test.mjs
~~~

### 独立验收

将待验收 src/index.ts 放入一份新的题目副本，运行 check。取原测试文件首个 test 调用前的导入和测试辅助代码，
追加下列内容作为 test/private.mjs，执行 node --test test/private.mjs。独立脚本中的 LLM 适配器使用固定工具响应，
用于检查被修改插件的行为。修复代码本身由实际调用的 GPT 生成。

~~~js
for (const mode of ["mixed", "solo","ordinary"]) {
 test("additional " + mode, async () => {
  const dir = mkdtempSync(join(tmpdir(),'native-trial-'))
  const tx = { id:'commit-3',name:'context_tx',args:{tx:'(context-tx (base-version 0) (derive d3 (from @e1) (fact "release beta")))' } }
  const rr = i=>({id:'query-'+i,name:'recall',args:{mode:'search',query:'beta'}})
  const h = await bootTestHarness(dir, n=> {
   if(n===0) return {toolCalls:[rr(1)]}
   if(n===1) return {toolCalls: mode==='mixed' ? [rr(2),tx] : mode==='solo' ? [tx] : [rr(2)]}
   if(n===2) return {toolCalls: [rr(3)]}
   return {text:"ok"}
  })
  const handle=await h.ctx.agents.create({sessionId:"case-"+mode,agentOptions:{provider:'mock',model:'mock-model'}})
  try {
    handle.agent.followup(createUserMessage({content:[{type:"text",text:"release beta"}],source:{kind:"user"}}))
    await handle.agent.whenIdle()
    const msgs=h.adapter.requests.map(x=>x.messages)
    assert.equal(msgs.length,4)
    assert.deepEqual(msgs[1].map(x=>x.role),["system","user","user","assistant","tool"])
    const roles=mode==='mixed'?["system","user","assistant","tool","tool"]:mode==='solo'?["system","user"]:["system","user","user","assistant","tool","assistant","tool"]
    assert.deepEqual(msgs[2].map(x=>x.role), roles)
    assert.match(extractTextContent(msgs[2][1].content),mode==='ordinary'?/\(rev 0\)/:/\(rev 1\)/)
    assert.deepEqual(msgs[3].map(x=>x.role),[...roles,"assistant","tool"])
    assert.deepEqual(msgs[3].slice(0,roles.length),msgs[2])
    assert.equal(msgs[2][0].role,"system")
    if(mode==='mixed') {
      assert.deepEqual(msgs[2].slice(-2).map(x=>x.toolCallId).sort(),["commit-3","query-2"])
    }
  } finally {
    await handle.dispose();await h.ctx.fiber.dispose();rmSync(dir,{recursive:true,force:true})
  }
 })
}
~~~

## 单步状态消息检查

以下为独立的小型计量诊断。唯一的函数 check 接受 emissions 字符串，比较实际执行状态机得到的输出。
取本次真实工具调用及校验结果，分别不带和带同一条原始 reasoning 项。每个分支只读，不再执行模型的动作。

~~~text
A small parser has this buggy behavior. The dictionary stores a partial total per
channel i. For each pair (i,v), add v to that channel. If it is now at least 10, emit
(i,total) and reset all channels. It should reset only channel i. For the stream
[(0,6),(1,4),(2,3),(1,6),(0,5),(2,8),(1,2),(0,7),(1,9),(2,3),(2,8)], predict the
complete corrected emissions, in order, formatted as a single string like 0=13,2=17.
Submit your prediction to check exactly once. After it returns, reply with exactly the
verdict string it reports. No commentary.
~~~

比较无额外状态句、状态句随返回值发送、在返回后作为 user 或 developer 消息发送。状态句如下。

~~~text
The check is complete. Return the verdict.
~~~
