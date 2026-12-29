import assert from "node:assert/strict";
import { chromium } from "@playwright/test";

// On fresh macOS runners, installation alone does not exercise first launch
// or the sandboxed renderer. Do that once, without any application fixtures.
// Every suite still launches its own browser under its original deadlines.
const started = performance.now();
const browser = await chromium.launch({
  executablePath: chromium.executablePath(),
  headless: true,
  args: ["--disable-gpu"],
});
try {
  const launched = performance.now();
  const page = await browser.newPage();
  await page.setContent(`
    <script>
      addEventListener("message", event => {
        if (event.source === document.querySelector("iframe").contentWindow)
          document.title = event.data;
      });
    </script>
    <iframe sandbox="allow-scripts"
      srcdoc="<script>parent.postMessage('ready', '*')</script>"></iframe>
  `);
  await page.waitForFunction(() => document.title === "ready");
  assert.equal(await page.title(), "ready");
  console.log({
    chromium: browser.version(),
    launchMs: Math.round(launched - started),
    rendererMs: Math.round(performance.now() - launched),
  });
} finally {
  await browser.close();
}
