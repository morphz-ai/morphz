import { _electron, expect } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = mkdtempSync(join(tmpdir(), "morphz-browser-host-"));
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !key.startsWith("MORPHZ") &&
      key !== "ELECTRON_RUN_AS_NODE" &&
      key !== "DOUBAO_API_KEY",
  ),
);
let app, ui;
try {
  app = await _electron.launch({
    args: ["apps/desktop/main.cjs", "--data-dir=" + join(root, "data")],
    env: {
      ...env,
      MORPHZ_APP_ENV_FILE: "",
      MORPHZ_APP_PROFILE: join(root, "profile"),
      MORPHZ_APP_DISABLE_MANAGED_RUNTIME: "1",
      MORPHZ_APP_DATA_DIR: join(root, "data"),
    },
  });

  await expect
    .poll(
      () => !!(ui = app.windows().find((w) => w.url() === "morphz://app/")),
      { timeout: 20000 },
    )
    .toBeTruthy();
  await ui
    .getByRole("button", { name: "先在本地使用", exact: true })
    .click({ timeout: 12000 });
  await ui
    .getByRole("button", { name: "跳过引导", exact: true })
    .click({ timeout: 11000 });
  const launch = ui.getByRole("button", { name: "打开浏览器", exact: true });
  await launch.click({ timeout: 10000 });
  const button = ui.getByRole("button", { name: "任务页", exact: true });
  await expect(button).toBeVisible();
  await app.evaluate(({ Menu }) => {
    const popup = Menu.prototype.popup;
    Menu.prototype.popup = function (opt) {
      globalThis.__browserMenu = this.items.map((item) => item.label);
      const out = popup.call(this, opt);
      setImmediate(() => this.closePopup(opt.window));
      return out;
    };
  });
  for (const width of [1320, 760]) {
    await app.evaluate(
      ({ BrowserWindow }, w) =>
        BrowserWindow.getAllWindows()
          .find((x) => x.webContents.getURL() === "morphz://app/")
          .setContentSize(w, 740),
      width,
    );
    await expect.poll(() => ui.evaluate(() => innerWidth)).toBe(width);
    await expect(button).toBeInViewport();
    await button.click({ trial: true, timeout: 4000 });
    if (process.env.MZ_EVIDENCE)
      await ui.screenshot({
        path: join(process.env.MZ_EVIDENCE, "browser-host-" + width + ".png"),
      });
  }
  await button.click();
  await expect
    .poll(() => app.evaluate(() => globalThis.__browserMenu))
    .toEqual(["当前项目没有任务页"]);
  console.log("PASS: embedded profile, local task menu, wide and narrow");
} catch (e) {
  if (ui) console.log((await ui.locator("body").ariaSnapshot()).slice(-1250));
  throw e;
} finally {
  await app?.close();
  rmSync(root, { recursive: true, force: true });
}
