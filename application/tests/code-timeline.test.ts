import assert from "node:assert/strict";
import test from "node:test";
import {
  commandExit,
  isFileOperation,
  requestedEdits,
} from "../apps/web/src/features/code/code-timeline.js";

test("Code 只解析明确的写入请求，区分删除文本、空文件与截断的参数", () => {
  const edit = {
    name: "edit",
    status: "failed",
    arguments: JSON.stringify({
      edits: [{ old_text: "abc", new_text: "", replace_all: true }],
    }),
  };
  assert.deepEqual(requestedEdits(edit), [
    { before: "abc", after: "", all: true },
  ]);
  assert.deepEqual(requestedEdits({ ...edit, arguments: '{"edits":[' }), []);
  assert.deepEqual(
    requestedEdits({ ...edit, name: "write", arguments: '{"content":""}' }),
    [{ before: null, after: "", all: false }],
  );
  assert.equal(isFileOperation({ ...edit, name: "exec" }), false);
});

test("Code 不从工具状态、后台启动或输出文本猜测退出码", () => {
  const tool = { name: "exec", status: "success", arguments: "{}" };
  for (const result of [
    undefined,
    "正在运行",
    '{"exit_code":null}',
    '{"exit_code":1,',
  ]) {
    assert.equal(commandExit({ ...tool, result }), undefined);
  }
  for (const code of [0, 1, 127]) {
    const result = JSON.stringify({ exit_code: code });
    assert.equal(commandExit({ ...tool, result }), code);
    assert.equal(commandExit({ ...tool, name: "read", result }), undefined);
  }
});
