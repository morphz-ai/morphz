import { parseArgs } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { configuredClient, cliOptions } from "./server.mjs";
import { cases } from "./cases.mjs";
const { values } = parseArgs({
  options: {
    ...cliOptions,
    count: { type: "string" },
    thinking: { type: "string", default: "on" },
  },
});
if (!values.results) throw new Error("指定一个私有测量目录。");
if (!["on", "off"].includes(values.thinking))
  throw new Error("思考模式必须是 on 或 off。");
const client = await configuredClient(values);
await mkdir(values.results, { recursive: true, mode: 0o700 });
const provenance = await client.prepare();
await writeFile(
  `${values.results}/provenance.json`,
  JSON.stringify(provenance, null, 2),
  { mode: 0o600 },
);
const count = Number(values.count ?? cases.length);
if (!Number.isSafeInteger(count) || count < 1 || count > cases.length)
  throw new Error("样本数超出固定预算。");
for (const sample of cases.slice(0, count)) {
  console.log(JSON.stringify({ sample: sample.id, state: "started" }));
  const result = await client.complete({
    id: `writing-bench-${sample.id}-${crypto.randomUUID()}`,
    text: sample.text,
    caret: sample.caret,
    revision: 0,
    thinking: values.thinking === "on",
  });
  const failedConstraints =
    sample.forbidden?.filter((word) => result.candidate.includes(word)) ?? [];
  await writeFile(
    `${values.results}/${sample.id}.json`,
    JSON.stringify({ sample, ...result, failedConstraints }, null, 2),
    { mode: 0o600 },
  );
  console.log(
    JSON.stringify({
      sample: sample.id,
      status: result.status,
      effort: result.effectiveEffort ?? result.effort,
      metrics: result.metrics,
      updates: result.draftUpdates,
      tokens: result.usage?.records.map((row) => row.usage),
      error: result.error,
    }),
  );
  if (
    result.status !== "completed" ||
    result.toolEvents ||
    result.cancellation?.confirmed === false
  )
    break;
}
