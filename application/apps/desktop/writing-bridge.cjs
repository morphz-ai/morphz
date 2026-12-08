/** The trusted workbench uses its existing local Principal and exact writing
 * Session. Browser guests, external application frames and team sessions do
 * not receive this private connection or its credentials. */
function registerWritingBridge(ipcMain, requireMain, hostOrGetter, directoryOrGetter) {
  let engine;
  const running = new Map();
  const resolveHost = () =>
    typeof hostOrGetter === "function" ? hostOrGetter() : hostOrGetter;
  const resolveDirectory = () =>
    typeof directoryOrGetter === "function"
      ? directoryOrGetter()
      : directoryOrGetter;
  function authorize(event, generation) {
    requireMain(event);
    const host = resolveHost();
    if (!host || typeof generation !== "string")
      throw new Error("请在个人工作台打开写作。");
    host.connection.assertPersonalGeneration(generation);
  }
  function open() {
    engine ??= import("../writing/desktop-runtime.mjs")
      .then(({ openDesktopWritingRuntime }) =>
        openDesktopWritingRuntime(resolveDirectory()),
      )
      .catch((error) => {
        engine = undefined;
        throw error;
      });
    return engine;
  }
  ipcMain.handle("writing:settings", async (event, generation) => {
    authorize(event, generation);
    const runtime = await open();
    authorize(event, generation);
    return runtime.settings;
  });
  ipcMain.handle("writing:request", async (event, generation, kind, input) => {
    authorize(event, generation);
    if (
      !input ||
      typeof input.id !== "string" ||
      input.id.length > 100 ||
      running.has(input.id) ||
      running.size >= 16
    )
      throw new Error("写作请求标识无效或当前写作请求过多。");
    const abort = new AbortController();
    running.set(input.id, { generation, abort });
    try {
      const runtime = await open();
      if (abort.signal.aborted) return;
      authorize(event, generation);
      await runtime.send(
        kind,
        input,
        (frame) => {
          try {
            authorize(event, generation);
            event.senderFrame.send("writing:frame", frame);
          } catch {
            abort.abort();
          }
        },
        abort.signal,
      );
    } finally {
      running.delete(input.id);
    }
  });
  ipcMain.on("writing:cancel", (event, generation, id) => {
    try {
      authorize(event, generation);
      const work = running.get(id);
      if (work?.generation === generation) work.abort.abort();
    } catch {
      // A retired document has no further authority.
    }
  });
}
module.exports = { registerWritingBridge };
