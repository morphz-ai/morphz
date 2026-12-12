import test from "node:test";
import assert from "node:assert/strict";
import {
  decodeTaggedIoData,
  projectTaskRunTraceEvents,
  summarizeTaskRunIntent,
  type TaskRunTraceRawEvent,
} from "../packages/core/src/task-run-trace.js";

test("decodeTaggedIoData 正确解包 Morphz tagged Data 与普通 JSON", () => {
  const tagged = {
    type: "object",
    value: {
      execution: {
        type: "object",
        value: {
          title: { type: "string", value: "确认赶集地点" },
          progress: { type: "string", value: "已找到原事项，正在核对留言" },
        },
      },
      calls: {
        type: "array",
        value: [
          {
            type: "object",
            value: {
              index: { type: "number", value: "0" },
              intent: { type: "string", value: "查找原事项及已有地点线索" },
            },
          },
        ],
      },
      empty: { type: "null" },
      ok: { type: "boolean", value: true },
    },
  };
  assert.deepEqual(decodeTaggedIoData(tagged), {
    execution: {
      title: "确认赶集地点",
      progress: "已找到原事项，正在核对留言",
    },
    calls: [{ index: 0, intent: "查找原事项及已有地点线索" }],
    empty: null,
    ok: true,
  });
});

test("summarizeTaskRunIntent 区分派发语义并生成紧凑摘要", () => {
  const handoff = summarizeTaskRunIntent(
    "SCHEDULE_DUE: task_1\n【人类转交智能体】人类将以下事项转交给智能体推进：\n\n事项标题：明天去赶集\n\n转交说明：明天去哪里赶集？",
  );
  assert.equal(handoff.label, "转交智能体");
  assert.equal(handoff.summary, "明天去哪里赶集？");
  assert.equal(handoff.detail.includes("SCHEDULE_DUE:"), false);

  const redirect = summarizeTaskRunIntent(
    "【人类驳回并改道】\n\n事项标题：核对清单\n\n改道指令：改用脚本检查",
  );
  assert.equal(redirect.label, "驳回改道");
  assert.equal(redirect.summary, "改用脚本检查");

  const reply = summarizeTaskRunIntent(
    "【人类在事项动态中回复】人类针对以下事项发来了新消息：\n\n事项标题：明天去赶集\n\n最新消息：我跟你开玩笑的，我不去赶集。",
  );
  assert.equal(reply.label, "动态回复");
  assert.equal(reply.summary, "我跟你开玩笑的，我不去赶集。");
});

test("projectTaskRunTraceEvents 还原逻辑步骤流并过滤底层状态心跳", () => {
  const events: TaskRunTraceRawEvent[] = [
    {
      id: "ev_due",
      sequence: 10,
      timestamp: "2026-12-12T19:35:30.000Z",
      topic: "chat/schedule_due",
      payload: {
        intent:
          "【人类转交智能体】人类将以下事项转交给智能体推进：\n\n事项标题：明天去赶集\n\n转交说明：明天去哪里赶集？",
      },
    },
    {
      id: "ev_noise_state",
      sequence: 11,
      timestamp: "2026-12-12T19:35:31.000Z",
      topic: "runtime/model_attempt_state",
      payload: { state: "running" },
    },
    {
      id: "ev_call_1",
      sequence: 12,
      timestamp: "2026-12-12T19:35:32.000Z",
      topic: "chat/assistant_call",
      payload: {
        activation_id: "act_1",
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "host_morphz",
              arguments: JSON.stringify({
                action: "work-task",
                workTask: { action: "list", query: "明天去赶集" },
              }),
            },
          },
        ],
      },
    },
    {
      id: "ev_io_1",
      sequence: 13,
      timestamp: "2026-12-12T19:35:32.100Z",
      topic: "session/io_output",
      payload: {
        activation_id: "act_1",
        io_message: {
          format: { id: "morphz.response.annotations", version: "1" },
          content: {
            encoding: "json",
            value: {
              type: "object",
              value: {
                execution: {
                  type: "object",
                  value: {
                    title: { type: "string", value: "确认赶集地点" },
                    progress: { type: "string", value: "开始检索事项背景" },
                  },
                },
                calls: {
                  type: "array",
                  value: [
                    {
                      type: "object",
                      value: {
                        index: { type: "number", value: "0" },
                        intent: {
                          type: "string",
                          value: "查找原事项及已有地点线索",
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
    {
      id: "ev_call_2",
      sequence: 14,
      timestamp: "2026-12-12T19:35:35.000Z",
      topic: "chat/assistant_call",
      payload: {
        activation_id: "act_2",
        tool_calls: [
          {
            id: "c2",
            type: "function",
            function: {
              name: "host_morphz",
              arguments: JSON.stringify({
                action: "work-task",
                workTask: { action: "comment", taskId: "t1", body: "你在哪出发？" },
              }),
            },
          },
        ],
      },
    },
    {
      id: "ev_io_2",
      sequence: 15,
      timestamp: "2026-12-12T19:35:35.100Z",
      topic: "session/io_output",
      payload: {
        activation_id: "act_2",
        io_message: {
          format: { id: "morphz.response.annotations", version: "1" },
          content: {
            encoding: "json",
            value: {
              type: "object",
              value: {
                observations: {
                  type: "array",
                  value: [
                    {
                      type: "object",
                      value: {
                        ref: { type: "string", value: "@e1" },
                        result: {
                          type: "string",
                          value: "原事项未指定地区和日期。",
                        },
                      },
                    },
                  ],
                },
                execution: {
                  type: "object",
                  value: {
                    progress: {
                      type: "string",
                      value: "缺少出发地，向用户补充确认",
                    },
                  },
                },
                calls: {
                  type: "array",
                  value: [
                    {
                      type: "object",
                      value: {
                        index: { type: "number", value: "0" },
                        intent: {
                          type: "string",
                          value: "在原事项动态中确认出发地",
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
    {
      id: "ev_silent",
      sequence: 16,
      timestamp: "2026-12-12T19:35:38.000Z",
      topic: "chat/no_reply",
      payload: {},
    },
  ];

  const projected = projectTaskRunTraceEvents(events);
  assert.equal(projected.title, "确认赶集地点");
  assert.deepEqual(
    projected.steps.map((s) => s.kind),
    ["trigger", "progress", "action", "observation", "progress", "action", "silent_end"],
  );
  const firstTrigger = projected.steps[0]!;
  assert.equal(firstTrigger.kind, "trigger");
  if (firstTrigger.kind === "trigger") {
    assert.equal(firstTrigger.label, "转交智能体");
    assert.equal(firstTrigger.summary, "明天去哪里赶集？");
  }
  const actions = projected.steps.filter((s) => s.kind === "action");
  assert.equal(actions[0]?.kind === "action" ? actions[0].meta : "", "查询事项");
  assert.equal(actions[1]?.kind === "action" ? actions[1].meta : "", "发送动态回复");
});

test("projectTaskRunTraceEvents 支持推理摘要、流式输出升级为结论及错误展示", () => {
  const projected = projectTaskRunTraceEvents(
    [
      {
        id: "ev_r",
        sequence: 2,
        timestamp: "2026-12-12T19:40:00.000Z",
        topic: "runtime/model_reasoning_summary",
        payload: { summary: "先确认依赖项是否已完成" },
      },
      {
        id: "ev_stream",
        sequence: 3,
        timestamp: "2026-12-12T19:40:01.000Z",
        topic: "runtime/model_public_output",
        payload: { attempt_id: "att_1", text: "草稿已生成" },
      },
      {
        id: "ev_result",
        sequence: 4,
        timestamp: "2026-12-12T19:40:02.000Z",
        topic: "runtime/thread_result",
        payload: { attempt_id: "att_1", text: "草稿已生成" },
      },
      {
        id: "ev_err",
        sequence: 5,
        timestamp: "2026-12-12T19:40:03.000Z",
        topic: "chat/runtime_error",
        payload: { error: "上游工具调用超时" },
      },
    ],
    "普通派发说明",
  );

  assert.deepEqual(
    projected.steps.map((s) => s.kind),
    ["trigger", "reasoning", "result", "error"],
  );
  assert.equal(
    projected.steps[2]?.kind === "result" ? projected.steps[2].text : "",
    "草稿已生成",
  );
  assert.equal(
    projected.steps[3]?.kind === "error" ? projected.steps[3].text : "",
    "上游工具调用超时",
  );
});
