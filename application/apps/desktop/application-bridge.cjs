// Register only the application contract. This module never opens a listener or exposes paths/SQL.
function registerApplicationBridge(
  ipcMain,
  connection,
  requireMain,
  persistAuthentication = () => {},
  openSessionFile,
  localFileTarget = () => null,
) {
  const opening = new Map();
  let owner = 0;
  ipcMain.handle("application:invoke", async (event, request) => {
    requireMain(event);
    const result = await connection.invoke(request);
    requireMain(event);
    if (result.ok && ["login", "logout"].includes(request?.method)) {
      owner++;
      persistAuthentication();
    }
    return result;
  });
  // Opening is a distinct Human action. Plain reads never trigger a shell
  // operation. Only the authenticated connection supplies the file receipt.
  ipcMain.handle("application:open-session-file", async (event, request) => {
    requireMain(event);
    if (
      request?.method !== "session-files.read" ||
      typeof request.id !== "string" ||
      !request.id ||
      request.id.length > 128 ||
      opening.has(request.id) ||
      opening.size >= 64
    )
      throw new Error("文件打开请求无效或正在处理。");
    const source = connection.current();
    const generation = owner;
    const local = localFileTarget();
    const check = () => {
      requireMain(event);
      if (
        generation !== owner ||
        source !== connection.current() ||
        !opening.get(request.id)
      )
        throw new Error("原会话已变化，文件未打开。");
    };
    opening.set(request.id, true);
    try {
      // The renderer selects a link, never the machine that can open it.
      const result = await source.invoke({
        ...request,
        params: { ...request.params, localOpenTargetId: local?.id },
      });
      check();
      if (!result.ok) return result;
      if (
        request.params?.targetId &&
        request.params.targetId !== result.value.targetId
      )
        throw new Error("文件来源与指定的执行节点不一致。");
      if (result.value.kind) {
        const now = localFileTarget();
        if (
          !local ||
          local.id !== result.value.targetId ||
          local.id !== now?.id ||
          local.root !== now.root
        )
          throw new Error("工作空间连接已变化，文件未打开。");
      }
      const outcome = await openSessionFile(event, result.value, check);
      check();
      return { ok: true, value: outcome };
    } finally {
      opening.delete(request.id);
    }
  });
  ipcMain.on("application:cancel", (event, id) => {
    try {
      requireMain(event);
      if (opening.has(id)) opening.set(id, false);
      connection.cancel(id);
    } catch {}
  });
  ipcMain.handle(
    "application:subscribe",
    async (event, id, scope, generation) => {
      requireMain(event);
      const send = (value) => {
        try {
          requireMain(event);
          event.senderFrame.send("application:stream", { id, ...value });
        } catch {
          connection.unobserve(id);
        }
      };
      await connection.observe(
        id,
        scope,
        generation,
        (value) => send({ value }),
        () => send({ closed: true }),
      );
      requireMain(event);
    },
  );
  ipcMain.on("application:unsubscribe", (event, id) => {
    try {
      requireMain(event);
      connection.unobserve(id);
    } catch {}
  });
}
module.exports = { registerApplicationBridge };
