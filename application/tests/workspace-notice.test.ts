import assert from "node:assert/strict";
import test from "node:test";
import { isTransientConfirmationNotice } from "../apps/web/src/WorkspaceNotice.js";

test("transient confirmation classifier accepts save/copy/bookmark confirmations and keeps errors persistent", () => {
  for (const msg of [
    "已保存为文档：你没错了，我刚刚查了 Runtime 的源码",
    "已复制选中原文",
    "已保存 v2",
    "已保存局部修改 v3",
    "已恢复 v1 为 v4",
    "已收藏：示例文档",
    "已取消收藏：示例文档",
    "已置顶：示例文档",
    "已取消置顶：示例文档",
    "已归档：示例文档",
    "已创建关联事项：补充验证",
    "已关联到项目「Morphz」。",
    "已取消项目关联。",
  ]) {
    assert.equal(
      isTransientConfirmationNotice(msg),
      true,
      `expected transient: ${msg}`,
    );
  }

  for (const msg of [
    "",
    "   ",
    "保存为文档失败。",
    "已打开来源；原文位置暂时无法精确定位，引用内容仍保留。",
    "已读状态暂时无法保存，重开后可能再次提示。",
    "设置暂时无法持久保存。",
    "已保留所选原文；这个界面没有固定的内容位置。",
    "TEST 原生阅读提示：应用窗口已变化，请刷新后重试。",
    "定位暂时无法保存；文稿未受影响。",
  ]) {
    assert.equal(
      isTransientConfirmationNotice(msg),
      false,
      `expected persistent: ${msg}`,
    );
  }
});
