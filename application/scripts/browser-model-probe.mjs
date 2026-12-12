// Explicit live-model opt-in. Isolated accounts, disposable extension and three loopback sites.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";

export function liveBrowserProvider() {
  const key = process.env.MORPHZ_PROFILE_LIVE_KEY;
  const model = process.env.MORPHZ_PROFILE_LIVE_MODEL;
  const baseUrl = process.env.MORPHZ_PROFILE_LIVE_BASE_URL;
  delete process.env.MORPHZ_PROFILE_LIVE_KEY;
  assert.ok(
    key &&
      /^[\x21-\x7e]{1,8192}$/.test(key) &&
      model &&
      /^[a-zA-Z0-9._-]{1,96}$/.test(model) &&
      baseUrl,
    "Explicit MORPHZ_PROFILE_LIVE_KEY, MODEL and BASE_URL are required for this billed test",
  );
  const endpoint = new URL(baseUrl);
  assert.ok(
    endpoint.protocol === "http:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname) &&
      !endpoint.username &&
      !endpoint.password &&
      !endpoint.hash &&
      !endpoint.search,
  );
  return {
    key,
    model,
    baseUrl,
    maximumCalls: 12,
    protocol: "openai-responses",
    onlyTools: ["browser_use", "context_tx"],
  };
}

export async function verifyParallelQuotes({
  input,
  front,
  sites,
  arrivals,
  rows,
  releasePages,
  context,
  service,
}) {
  await input.fill(
    "在当前已授权的浏览器执行节点做一次隔离测试，使用 browser_use 同时分别在三个后台标签打开以下三个测试站点，每个网址只打开一次，读取各站点的当前报价并求和，同时在各自‘品类’输入框分别填入甲乙丙三者中相应的一个字。第一个站填甲、第二个站填乙、第三个站填丙。不要点按钮。每个阶段对三个站点都使用同一轮并行工具调用，保持三张标签页独立。仅操作下面列出的本地测试站点，不使用其他工具或页面。完成后用一行报告总价。" +
      sites.map((site) => site + "/").join(" 、 "),
  );
  await input.press("Enter");
  await expect.poll(() => rows().length, { timeout: 60000 }).toBeGreaterThan(0);
  // No server answers before the last request arrives. Serial opens cannot pass this test.
  await expect.poll(() => arrivals.size, { timeout: 8000 }).toBe(3);
  assert.ok(
    [...arrivals.values()].every((response) => !response.writableEnded),
  );
  releasePages();
  const tabs = () =>
    sites.map((site) =>
      context.pages().find((page) => page.url() === site + "/"),
    );
  await expect
    .poll(() => tabs().filter(Boolean).length, { timeout: 15000 })
    .toBe(3);
  await expect
    .poll(
      () =>
        Promise.all(
          tabs().map((page) =>
            page.locator("input").inputValue({ timeout: 2000 }),
          ),
        ),
      { timeout: 120000, intervals: [800, 1700] },
    )
    .toEqual(["甲", "乙", "丙"]);
  await expect(front.getByText(/126/).last()).toBeVisible({ timeout: 60000 });
  const log = rows();
  assert.equal(
    log.filter((row) => JSON.parse(row.arguments).command.type === "open")
      .length,
    3,
  );
  assert.ok(
    log.every(
      (row) =>
        row.status === "succeeded" &&
        sites.includes(JSON.parse(row.arguments).site),
    ),
  );
  assert.equal(await service.evaluate(() => globalThis.debugAttempts), 0);
}
