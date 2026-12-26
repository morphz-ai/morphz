import test from "node:test";
import assert from "node:assert/strict";
import { composerSettingsSummary } from "../apps/web/src/composer-settings-summary.js";
import { resolveReasoningEffort } from "../packages/core/src/inference.js";

const catalog = {
  current: "default-route",
  options: [
    {
      id: "default-route",
      label: "默认线路",
      physical_models: ["gpt-6.1-sol"],
    },
    {
      id: "other",
      label: "备用",
      physical_models: ["actual-one", "actual-two"],
    },
  ],
  reasoning: { current: "high" as const, levels: ["low", "high"] as const },
};

test("未单独指定时优先显示 Runtime 当前具体档位，null 时才按 medium->low->high 解析", () => {
  for (const [current, expected] of [
    ["low", "low"],
    ["high", "high"],
    [null, "medium"],
  ] as const) {
    const input = {
      current: catalog.current,
      options: catalog.options,
      reasoning: { current, levels: ["low", "medium", "high"] as ("low" | "medium" | "high")[] },
    };
    assert.equal(composerSettingsSummary({ catalog: input }).resolvedReasoning, expected);
    assert.equal(composerSettingsSummary({ catalog: input, reasoning: "high" }).resolvedReasoning,
      "high");
  }
});

test("底栏使用真实物理模型，并按所选模型支持档位与 Runtime 当前档位解析具体强度", () => {
  assert.deepEqual(
    composerSettingsSummary({
      catalog: {
        ...catalog,
        reasoning: {
          current: "high",
          levels: ["none", "low", "medium", "high"],
        },
      },
    }),
    {
      model: "gpt-6.1-sol",
      reasoning: "高",
      resolvedReasoning: "high",
      explicit: true,
      configured: true,
    },
  );
  assert.deepEqual(
    composerSettingsSummary({
      catalog: {
        ...catalog,
        reasoning: {
          current: "low",
          levels: ["low", "high"],
        },
      },
    }),
    {
      model: "gpt-6.1-sol",
      reasoning: "低",
      resolvedReasoning: "low",
      explicit: true,
      configured: true,
    },
  );
  assert.deepEqual(
    composerSettingsSummary({
      catalog: {
        current: "astra",
        options: [
          {
            id: "astra",
            label: "Astra",
            physical_models: ["gpt-6.3-astra"],
            supported_reasoning_efforts: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        reasoning: {
          current: "xhigh",
          levels: ["none", "low", "medium", "high", "xhigh", "max"],
        },
      },
    }),
    {
      model: "gpt-6.3-astra",
      reasoning: "极高",
      resolvedReasoning: "xhigh",
      explicit: true,
      configured: true,
    },
  );
});

test("本次显式模型与推理选择保留在支持范围内，切模型不兼容时贴近夹紧", () => {
  assert.deepEqual(
    composerSettingsSummary({
      model: "other",
      reasoning: "low",
      catalog: {
        ...catalog,
        reasoning: {
          ...catalog.reasoning,
          levels: [...catalog.reasoning.levels],
        },
      },
    }),
    {
      model: "actual-one / actual-two",
      reasoning: "低",
      resolvedReasoning: "low",
      explicit: true,
      configured: true,
    },
  );
  assert.deepEqual(
    composerSettingsSummary({
      model: "other",
      reasoning: "xhigh",
      catalog: {
        ...catalog,
        reasoning: {
          ...catalog.reasoning,
          levels: ["none", "low", "high", "max"],
        },
      },
    }),
    {
      model: "actual-one / actual-two",
      reasoning: "高",
      resolvedReasoning: "high",
      explicit: true,
      configured: true,
    },
  );
});

test("未读取到能力或未配置模型时返回空强度，不编造默认档位", () => {
  assert.deepEqual(composerSettingsSummary({ current: "known-model" }), {
    model: "known-model",
    reasoning: "",
    resolvedReasoning: undefined,
    explicit: false,
    configured: true,
  });
  assert.deepEqual(composerSettingsSummary({ model: "unconfirmed-route" }), {
    model: "unconfirmed-route",
    reasoning: "",
    resolvedReasoning: undefined,
    explicit: true,
    configured: true,
  });
  assert.deepEqual(composerSettingsSummary({}), {
    model: "未配置模型",
    reasoning: "",
    resolvedReasoning: undefined,
    explicit: false,
    configured: false,
  });
});

test("空模型列表或未设有效默认模型时返回未配置模型与空强度", () => {
  assert.deepEqual(
    composerSettingsSummary({
      current: "stale-default",
      catalog: {
        current: "",
        options: [],
        reasoning: { current: "medium", levels: ["medium"] },
      },
    }),
    {
      model: "未配置模型",
      reasoning: "",
      resolvedReasoning: undefined,
      explicit: false,
      configured: false,
    },
  );
  assert.deepEqual(
    composerSettingsSummary({
      catalog: {
        current: "missing-id",
        options: [{ id: "m1", label: "M1", physical_models: ["m1"] }],
        reasoning: { current: "medium", levels: ["medium"] },
      },
    }),
    {
      model: "未配置模型",
      reasoning: "",
      resolvedReasoning: undefined,
      explicit: false,
      configured: false,
    },
  );
});

test("resolveReasoningEffort 初始落到 medium->low->high，切模型等距取低档，支持关闭与空能力", () => {
  assert.equal(resolveReasoningEffort([]), undefined);
  assert.equal(resolveReasoningEffort([], "high"), undefined);
  assert.equal(
    resolveReasoningEffort(["none", "low", "medium", "high", "max"]),
    "medium",
  );
  assert.equal(resolveReasoningEffort(["low", "high"]), "low");
  assert.equal(resolveReasoningEffort(["high", "max"]), "high");
  assert.equal(
    resolveReasoningEffort(["none", "low", "medium"], "none"),
    "none",
  );
  assert.equal(
    resolveReasoningEffort(["none", "low", "high", "max"], "xhigh"),
    "high",
  );
  assert.equal(
    resolveReasoningEffort(["low", "medium", "high"], "none"),
    "low",
  );
});
