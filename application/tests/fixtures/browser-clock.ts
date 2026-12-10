import type { Page } from "@playwright/test";

/** Pause an already-running Playwright clock on its own browser thread.
 * A separate Date.now() round trip can be stale before pauseAt arrives. */
export async function pauseRunningBrowserClock(page: Page) {
  await page.evaluate(async () => {
    // Playwright has no public pause-at-current-time operation. Use the
    // pinned fixture controller for this atomic transition on this document
    // only; fresh documents should use the public clock.pauseAt API.
    const clock = Reflect.get(globalThis, "__pwClock") as
      | { controller: { pauseAt: (time: number) => Promise<unknown> } }
      | undefined;
    if (!clock || typeof clock.controller.pauseAt !== "function")
      throw new Error("The fixture requires an installed Playwright clock");
    await clock.controller.pauseAt(Date.now());
  });
}
