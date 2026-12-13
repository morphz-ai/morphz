import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApprovalDetails } from "../apps/web/src/ApprovalCard.js";

function details(requested: Record<string, unknown>) {
  return renderToStaticMarkup(
    createElement(ApprovalDetails, {
      approval: {
        status: "pending_human" as const,
        requested_at: "2026-09-13T00:00:00Z",
        fingerprint: "a".repeat(64),
        request: {
          approval_id: "approval-details",
          session_id: "fixture-session",
          context_id: "fixture-context",
          justification: "本次授权范围测试",
          action: { kind: "shell", command: "read fixture", cwd: "/fixture" },
          requested,
        },
      },
    }),
  );
}

test("approval summaries retain every known capability and distinguish one-time authorization", () => {
  const html = details({
    network: true,
    read_roots: ["/fixture/read"],
    write_roots: ["/fixture/write"],
    secret_env: ["FIXTURE_TOKEN"],
  });
  for (const expected of [
    "允许联网",
    "读取：",
    "/fixture/read",
    "写入：",
    "/fixture/write",
    "传入凭据变量：",
    "FIXTURE_TOKEN",
    "仅授权本次操作。",
  ])
    assert.ok(html.includes(expected), expected);
  assert.ok(details({ network: false }).includes("不额外授权联网"));
});

test("unknown or malformed capability fields are shown raw, never summarized as no extra network permission", () => {
  for (const requested of [
    { network: "all" },
    { network: null },
    { read_roots: "/fixture/private" },
    { write_roots: ["/fixture/write", { recursive: true }] },
    { secret_env: [123] },
    { future_capability: true },
  ]) {
    const html = details(requested);
    assert.ok(!html.includes("不额外授权联网"));
    const summary = html.slice(
      html.indexOf("新增权限"),
      html.indexOf('<details class="approval-raw">'),
    );
    for (const key of Object.keys(requested)) assert.ok(summary.includes(key));
  }
});

test("browser origin, purpose and transfer scope are visible, while technical handles stay folded", () => {
  const operation = JSON.stringify({
    extension: "TEST-browser-profile",
    grant: {
      mode: "upload",
      site: "https://example.test",
      file: "/TEST/document.pdf",
      purpose: "核对上传文件",
      pageId: "TEST-page-handle",
      snapshotId: "TEST-snapshot",
    },
  });
  const html = renderToStaticMarkup(
    createElement(ApprovalDetails, {
      approval: {
        status: "pending_human",
        requested_at: "2026-09-13T00:00:00Z",
        fingerprint: "e".repeat(64),
        request: {
          approval_id: "TEST-browser",
          session_id: "TEST-session",
          context_id: "TEST-context",
          justification: "Browser · TEST-browser-profile",
          action: { kind: "tool_operation", tool: "browser_use", operation },
          requested: { network: false, read_roots: ["/TEST/document.pdf"] },
        },
      },
    }),
  );
  const visible = html.split("<details")[0]!;
  for (const value of [
    "上传至网站",
    "https://example.test",
    "核对上传文件",
    "/TEST/document.pdf",
    "读取：",
  ])
    assert.ok(visible.includes(value), value);
  for (const id of [
    "TEST-browser-profile",
    "TEST-page-handle",
    "TEST-snapshot",
  ]) {
    assert.ok(html.includes(id));
    assert.ok(!visible.includes(id));
  }
});

test("tool_operation and boilerplate justifications render readable Chinese labels while preserving agent justifications", () => {
  const remoteHtml = renderToStaticMarkup(
    createElement(ApprovalDetails, {
      approval: {
        status: "pending_human" as const,
        requested_at: "2026-09-13T00:00:00Z",
        fingerprint: "b".repeat(64),
        request: {
          approval_id: "approval-remote-format",
          session_id: "fixture-session",
          context_id: "fixture-context",
          justification:
            "the current Thread is using physical capability 'exec' on non-local Execution Target 'target-node_1' (Cloud Sandbox) for the first time; Provider Node will execute through the frozen Route",
          action: {
            kind: "tool_operation",
            tool: "read",
            operation: "execute_on_remote_target",
            target: "/etc/hosts",
          },
          requested: { network: false, read_roots: ["/etc/hosts"] },
        },
      },
    }),
  );
  assert.ok(remoteHtml.includes("读取文件 · /etc/hosts"), remoteHtml);
  assert.ok(remoteHtml.includes("在执行节点「Cloud Sandbox」使用「执行命令」能力"), remoteHtml);
  assert.ok(remoteHtml.includes("execute_on_remote_target"), "raw details keep exact action");

  const agentAuthoredHtml = renderToStaticMarkup(
    createElement(ApprovalDetails, {
      approval: {
        status: "pending_human" as const,
        requested_at: "2026-09-13T00:00:00Z",
        fingerprint: "c".repeat(64),
        request: {
          approval_id: "approval-agent-justification",
          session_id: "fixture-session",
          context_id: "fixture-context",
          justification: "需要传入 API_KEY 调用外部接口",
          action: {
            kind: "shell",
            command: "curl -s https://example.com",
            cwd: "/workspace",
          },
          requested: { network: true, secret_env: ["API_KEY"] },
        },
      },
    }),
  );
  assert.ok(agentAuthoredHtml.includes("执行命令"));
  assert.ok(agentAuthoredHtml.includes("curl -s https://example.com"));
  assert.ok(agentAuthoredHtml.includes("需要传入 API_KEY 调用外部接口"));
});
