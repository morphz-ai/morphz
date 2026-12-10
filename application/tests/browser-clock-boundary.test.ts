import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "@playwright/test";
import { pauseRunningBrowserClock } from "./fixtures/browser-clock.js";

test(
  "a fresh paused browser clock preserves exact time without a running-install race",
  { timeout: 30_000 },
  async (context) => {
    const browser = await chromium.launch({
      executablePath:
        process.env.MORPHZ_TEST_BROWSER_EXECUTABLE || chromium.executablePath(),
    });
    context.after(() => browser.close());
    const at = new Date("2026-10-04T00:00:00Z");
    const old = await browser.newPage();
    await old.clock.install({ time: at });
    await old.waitForFunction((start) => Date.now() > start, at.getTime());
    await assert.rejects(
      old.clock.pauseAt(at),
      /Cannot fast-forward to the past/,
    );
    await old.clock.resume();
    await pauseRunningBrowserClock(old);
    const paused = await old.evaluate(() => ({
      now: Date.now(),
      tick: performance.now(),
    }));
    // Schedule the action boundary in another call, as the actual startup
    // test does. Javascript time stays fixed until advanced explicitly.
    await old.evaluate(() => {
      Reflect.set(window, "fired", 0);
      setTimeout(() => Reflect.set(window, "fired", 1), 300);
    });
    assert.deepEqual(
      await old.evaluate(() => ({ now: Date.now(), tick: performance.now() })),
      paused,
    );
    await old.clock.runFor(299);
    assert.equal(await old.evaluate(() => Reflect.get(window, "fired")), 0);
    await old.clock.runFor(1);
    assert.equal(await old.evaluate(() => Reflect.get(window, "fired")), 1);
    await old.close();

    const page = await browser.newPage();
    await page.clock.pauseAt(at);
    await page.goto(
      "data:text/html,<script>window.fired=0;setTimeout(()=>window.fired++,300)</script>",
    );
    assert.equal(await page.evaluate(() => Date.now()), at.getTime());
    assert.equal(await page.evaluate(() => Reflect.get(window, "fired")), 0);
    await page.clock.runFor(299);
    assert.equal(await page.evaluate(() => Reflect.get(window, "fired")), 0);
    await page.clock.runFor(1);
    assert.equal(await page.evaluate(() => Reflect.get(window, "fired")), 1);
    assert.equal(await page.evaluate(() => Date.now()), at.getTime() + 300);
  },
);
