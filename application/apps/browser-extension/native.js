// This port is opened only by the extension, never by a web page. The host
// is the installed morphz-edge for this OS account. Proofs stay in trusted
// extension storage and are never part of a task, tab URL, or popup reply.
export function nativeLink(profile, serve, disconnected) {
  const local = chrome.storage.local;
  const secret = "morphz:mac-proof";
  let current, connecting, retryTimer, retries = 0, unlinking = false;
  const secure = local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  const unavailable = "无法连接本机执行节点。请检查 morphz-edge 安装及配对码。";
  function scheduleReconnect() {
    if (unlinking || retryTimer || current) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(retries++, 5));
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void connect().catch(() => {});
    }, delay);
  }
  async function start(code) {
    await secure;
    const proof = (await local.get(secret))[secret];
    if (!proof && !code) return;
    if (code && !/^[a-f0-9]{32}$/.test(code))
      throw new Error("请粘贴 Mac 上生成的完整配对码。");
    const key = await profile;
    const port = chrome.runtime.connectNative("ai.morphz.browser");
    return new Promise((ok, fail) => {
      const targets = new Set();
      const down = () => {
        void chrome.runtime.lastError;
        clearTimeout(timer);
        if (current?.port === port) {
          current = null;
          for (const target of targets) disconnected(target);
          scheduleReconnect();
        }
        fail(new Error(unavailable));
      };
      const timer = setTimeout(() => {
        down();
        port.disconnect();
      }, 12000);
      port.onDisconnect.addListener(down);
      const onHello = async (message) => {
        if (
          !message?.connected ||
          message.profile !== key ||
          !/^[a-f0-9-]{36}$/.test(message.proof) ||
          (!code && message.proof !== proof)
        ) {
          down();
          port.disconnect();
          return;
        }
        port.onMessage.removeListener(onHello);
        clearTimeout(timer);
        clearTimeout(retryTimer);
        retryTimer = undefined;
        retries = 0;
        current = { port, targets };
        serve(port, null, {
          active: () => current?.port === port,
          accepts: (request) => {
            if (request.task?.profile !== key || !request.owner?.target)
              return false;
            targets.add(request.owner.target);
            return true;
          },
        });
        try {
          await local.set({ [secret]: message.proof });
          ok();
        } catch {
          down();
          port.disconnect();
        }
      };
      port.onMessage.addListener(onHello);
      port.postMessage({ profile: key, ...(code ? { code } : { proof }) });
    });
  }
  async function connect(code) {
    if (connecting) await connecting.catch(() => {});
    if (current) return;
    connecting = start(code);
    try {
      await connecting;
    } finally {
      connecting = undefined;
    }
  }
  async function unlink() {
    unlinking = true;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    const port = current?.port;
    if (port) {
      const stopped = new Promise((resolve) => {
        port.onMessage.addListener((msg) => {
          if (msg.unpaired) resolve();
        });
        port.onDisconnect.addListener(resolve);
      });
      port.postMessage({ unpair: true });
      await stopped;
    }
    await local.remove(secret);
    unlinking = false;
  }
  void connect().catch(() => {});
  return {
    connect,
    unlink,
    async status() {
      if (connecting) await connecting.catch(() => {});
      return {
        paired: !!(await local.get(secret))[secret],
        connected: !!current,
        target: current?.targets.size ? [...current.targets][0] : undefined,
        targets: current ? [...current.targets] : [],
      };
    },
  };
}
