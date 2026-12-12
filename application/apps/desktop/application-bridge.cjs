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
    // Streams and file-manager actions belong to main, never generic renderer IPC.
    if (request?.method === "session-files.read" && request.params?.delivery)
      throw new Error("请通过文件链接打开或下载。");
    const result = await connection.invoke(request);
    requireMain(event);
    if (result.ok && ["login", "logout"].includes(request?.method)) {
      owner++;
      for (const controller of opening.values()) controller.abort();
      persistAuthentication();
    }
    return result;
  });
  // Opening is a distinct Human action. Plain reads never trigger a shell
  // operation. Only the authenticated connection supplies the file receipt.
  ipcMain.handle(
    "application:open-session-file",
    async (event, request, intent = "open") => {
      requireMain(event);
      if (
        request?.method !== "session-files.read" ||
        !["open", "reveal", "download"].includes(intent) ||
        typeof request.id !== "string" ||
        !request.id ||
        request.id.length > 128 ||
        opening.has(request.id) ||
        opening.size >= 64
      )
        throw new Error("文件打开请求无效或正在处理。");
      const source = connection.current();
      const generation = owner;
      const controller = new AbortController();
      const reveal = intent === "reveal";
      let stream;
      const local = localFileTarget();
      const check = () => {
        requireMain(event);
        if (
          generation !== owner ||
          source !== connection.current() ||
          controller.signal.aborted ||
          opening.get(request.id) !== controller
        )
          throw new Error("原会话已变化，文件未打开。");
      };
      opening.set(request.id, controller);
      try {
        if (reveal && !local) throw new Error("文件所在的电脑未连接。");
        // The renderer selects a link, never the machine that can open it.
        const result = await source.invoke({
          ...request,
          params: {
            ...request.params,
            localOpenTargetId: intent === "download" ? undefined : local?.id,
            delivery: reveal ? "location" : "stream",
          },
        });
        if (result.ok && result.value?.kind === "stream")
          stream = result.value.body;
        check();
        if (!result.ok) return result;
        if (
          request.params?.targetId &&
          request.params.targetId !== result.value.targetId
        )
          throw new Error("文件来源与指定的执行节点不一致。");
        if (reveal && !["local-path", "edge-path"].includes(result.value.kind))
          throw new Error("原文件在其他执行节点上，请先下载到本机。");
        if (result.value.kind && !stream) {
          const now = localFileTarget();
          if (
            !local ||
            local.id !== result.value.targetId ||
            local.id !== now?.id ||
            local.root !== now.root
          )
            throw new Error("工作空间连接已变化，文件未打开。");
        }
        const outcome = await openSessionFile(
          event,
          result.value,
          check,
          intent,
          controller.signal,
        );
        check();
        return { ok: true, value: outcome };
      } finally {
        opening.delete(request.id);
        if (stream && !stream.locked) await stream.cancel().catch(() => {});
      }
    },
  );
  ipcMain.on("application:cancel", (event, id) => {
    try {
      requireMain(event);
      opening.get(id)?.abort();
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
