import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  WORKSPACE_ACTION_TOAST_DURATION_MS,
  WORKSPACE_TOAST_DURATION_MS,
  WorkspaceToast,
  isTransientConfirmationNotice,
} from "../apps/web/src/WorkspaceNotice.js";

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
    "已移除 测试",
    "已暂停 Codex",
    "已恢复 Codex",
    "已吊销 默认令牌",
    "已断开 Codex",
    "已指派给 Codex",
    "已接入 Codex，配置已写入 ~/.codex/config.toml",
    "已连接 Codex，配置已写入 ~/.codex/config.toml",
    "权限已保存",
    "已复制提示词",
    "已存入资料：截图",
    "已保存为语音记录文档",
    "已回退为 v3",
    "已提交授权决定",
    "已拒绝本次请求",
    "操作已提交。",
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
    "已保存 v2；本机新改动已保留，请核对版本。",
    "输入工作范围已有变化，原草稿已保留。",
  ]) {
    assert.equal(
      isTransientConfirmationNotice(msg),
      false,
      `expected persistent: ${msg}`,
    );
  }
});

test("WorkspaceToast unifies durations, fixed placement, and action button variants", () => {
  assert.equal(WORKSPACE_TOAST_DURATION_MS, 2000);
  assert.equal(WORKSPACE_ACTION_TOAST_DURATION_MS, 3000);

  const plainHtml = renderToStaticMarkup(
    createElement(WorkspaceToast, {
      message: "已保存为文档",
      onDismiss: () => {},
    }),
  );
  assert.match(plainHtml, /class="workspace-toast"/);
  assert.match(plainHtml, /--workspace-toast-duration:2000ms/);
  assert.doesNotMatch(plainHtml, /workspace-toast-action-btn/);

  const actionHtml = renderToStaticMarkup(
    createElement(WorkspaceToast, {
      message: "已完成：核对构建结果",
      position: "fixed",
      action: { label: "撤销", onClick: () => {} },
      onDismiss: () => {},
    }),
  );
  assert.match(actionHtml, /class="workspace-toast is-fixed has-action"/);
  assert.match(actionHtml, /--workspace-toast-duration:3000ms/);
  assert.match(actionHtml, /workspace-toast-action-btn/);
  assert.match(actionHtml, />撤销</);
});
