/** One quit barrier: no timeout can bypass an unresolved Host write/receipt. */
function registerDesktopShutdown({
  app,
  hasApplication,
  close,
  flush,
  prepareGuard,
  reportFailure,
  onHandle,
  exitEvents = process,
}) {
  let closing = false;
  let prepared = false;
  let guard;
  let inflight;

  const prepareForQuit = async () => {
    if (!hasApplication() || prepared) return true;
    if (inflight) return inflight;
    closing = true;
    inflight = (async () => {
      await close();
      await flush();
      guard = await prepareGuard();
      prepared = true;
      return true;
    })().catch((error) => {
      guard?.dispose();
      guard = undefined;
      closing = false;
      reportFailure(error);
      return false;
    }).finally(() => {
      inflight = undefined;
    });
    return inflight;
  };

  app.on("before-quit", (event) => {
    if (!hasApplication() || prepared) return;
    event.preventDefault();
    if (closing) return;
    void prepareForQuit().then((ok) => {
      if (ok) {
        // Never re-enter the cancelled native before-quit callback.
        setImmediate(() => app.quit());
      }
    });
  });

  exitEvents.on("exit", () => {
    // Electron can tear down Node and emit process exit BEFORE app's quit
    // event. This terminal Node lifecycle cannot be vetoed by window close or
    // will-quit; an unprepared/failed Host never arms the native fallback.
    if (prepared) guard?.arm();
  });

  const handle = {
    prepareForQuit,
    isPrepared: () => prepared,
  };
  onHandle?.(handle);
  return handle;
}
module.exports = { registerDesktopShutdown };
