// Test-only Electron entry point for the isolated, signed-in task page.
const { app, BrowserWindow } = require("electron");
const { BrowserTasks } = require("../apps/desktop/browser-tasks.cjs");
const { profileFor } = require("../apps/desktop/browser-profile.cjs");
const { readFileSync } = require("node:fs");
const root = process.env.MZ_PROBE_PROFILE;
app.setPath("userData", root);
app.setPath("sessionData", root);
app.commandLine.appendSwitch("use-mock-keychain");
app.dock?.hide();
app.on("window-all-closed", () => {});
globalThis.startTaskProbe = async (boot, site) => {
  await app.whenReady();
  const center = "morphz://app";
  const { profile } = profileFor(boot, center);
  await profile.cookies.set({
    url: site,
    name: "session",
    value: "test-one",
    httpOnly: true,
  });
  const tasks = new BrowserTasks(async () => boot, center);
  const shell = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true },
  });
  await shell.loadURL("data:text/html,<title>Start</title>");
  let switched = false;
  const exports = [];
  globalThis.taskProbe = {
    async execute([owner, task, requestId]) {
      const result = await tasks.perform(owner, task, requestId);
      if (
        !switched &&
        task.command.type === "fill" &&
        !result.rejected &&
        !result.unknown
      ) {
        // Concurrent fills must only change the independent shell once.
        switched = true;
        await shell.loadURL("data:text/html,<title>Other view</title>");
      }
      if (task.command.type === "download" && result.state === "completed") {
        const local = tasks.files.get(
          tasks.pages.get(task.pageId),
          result.file,
        );
        exports.push(readFileSync(local.path, "utf8"));
      }
      return result;
    },
    values: () =>
      Promise.all(
        [...tasks.pages.values()]
          .sort((a, b) => a.web.getURL().localeCompare(b.web.getURL()))
          .map((page) =>
            page.web.executeJavaScript(
              "document.querySelector('input')?.value",
            ),
          ),
      ),
    summary: () => ({ switched, views: tasks.pages.size, exports }),
    close: () => {
      tasks.shutdown();
      shell.destroy();
    },
  };
};
