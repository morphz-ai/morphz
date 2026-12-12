(async () => {
  const $ = (key) => document.querySelector(key);
  const actions = $("nav");
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let stopped = false;
  async function message(type, code, requestId) {
    const reply = await chrome.runtime.sendMessage({
      type,
      tab: tab?.id,
      code,
      requestId,
    });
    if (!reply?.ok) throw new Error(reply?.error || "浏览器连接已断开。");
    return reply.data;
  }
  function action(text, fn, style = "", container = actions) {
    const b = document.createElement("button");
    b.textContent = text;
    b.className = style;
    b.addEventListener("click", async () => {
      if (stopped) return;
      stopped = true;
      try {
        await fn();
        if (!window.closed) await refresh();
      } catch (error) {
        warn(error);
      } finally {
        stopped = false;
      }
    });
    container.append(b);
  }
  function warn(e) {
    $("output").textContent = e.message?.slice(0, 140) || "请重新连接网站。";
  }
  function permit(site, request) {
    const url = new URL(site);
    const name = url.host;
    const downloads = request?.download;
    action(
      downloads ? "允许跟踪下载" : "允许访问 " + name,
      async () => {
        const ok = await chrome.permissions.request(
          downloads
            ? {
                permissions: ["downloads"],
              }
            : {
                origins: [url.protocol + "//" + url.hostname + "/*"],
                permissions: ["cookies"],
              },
        );
        if (!ok) throw new Error("未更改当前权限。");
        if (request) await message("clear", undefined, request.id);
        $("output").textContent = "已授权。请重试刚才的任务。";
      },
      "primary",
      request ? $("#access nav") : actions,
    );
  }
  async function refresh() {
    const state = await message("status");
    const {
      center,
      site,
      page,
      pending,
      permitted,
      connected,
      connector,
      canPair,
      mac,
    } = state;
    actions.replaceChildren();
    $("#access").hidden = !pending;
    $("#access nav").replaceChildren();
    if (pending) {
      const title = pending.download ? "下载权限" : "网站权限";
      $("#access-title").textContent =
        pending.count > 1 ? title + " · " + pending.count + " 项待处理" : title;
      $("#access p").textContent = pending.download
        ? "查看浏览器的下载状态和文件名。文件内容仍需单独授权。"
        : "允许 Morphz 读取该网站的页面、填写内容并识别登录变化。";
      permit(pending.site, pending);
      action(
        "暂不授权",
        () => message("clear", undefined, pending.id),
        "subtle",
        $("#access nav"),
      );
    }
    $("#mac").hidden = !navigator.platform.startsWith("Mac");
    $("summary").textContent = mac.paired
      ? mac.connected
        ? "管理 Mac 配对"
        : "这台 Mac 已断开"
      : "连接这台 Mac";
    $("#mac form").hidden = mac.paired;
    $("#manage").hidden = !mac.paired;
    $("#resume").hidden = mac.connected;
    $("#status").textContent = connected
      ? "工作区在线"
      : mac.connected
        ? "Mac 在线"
        : connector
          ? "连接中"
          : "未连接";
    $("#status").dataset.live = String(connected || mac.connected);
    const label = (text, hint) => {
      $("h1").textContent = text;
      $("p").textContent = hint;
    };
    if (page) {
      const mine = page.status === "human";
      label(
        mine ? "你正在操作" : "Morphz 正在协助",
        site ? new URL(site).host : "当前网站的访问权限已变化",
      );
      if (
        mine &&
        [
          "account_changed",
          "debugger_detached",
          "authorization_revoked",
        ].includes(page.reason)
      ) {
        $("p").textContent = "账号或权限已变化。停止协助后，可重新选择当前页。";
      } else
        action(
          mine ? "交还给 Morphz" : "我来接管",
          () => message(mine ? "give" : "take"),
          "primary",
        );
      action("停止协助并保留页面", () => message("stop"));
    } else if (canPair && !connector) {
      label(
        "连接当前对话",
        "使用当前浏览器的登录状态。连接后会固定一个工作区标签页，关闭对话页也能继续工作。",
      );
      action(
        "连接浏览器工作区",
        async () => {
          await message("pair");
          window.close();
        },
        "primary",
      );
    } else if (!center && site && (connected || mac.connected)) {
      label("使用当前页", new URL(site).host);
      if (permitted && connected)
        action(
          "交给 Morphz 协助",
          async () => {
            await message("offer");
            $("output").textContent =
              "已保留当前页两分钟。请回到对话说明要做的事。";
          },
          "primary",
        );
      if (permitted && mac.target)
        action("交给这台 Mac 上的任务", async () => {
          await message("offer-mac");
          $("output").textContent =
            "已保留当前页两分钟。请回到对话说明要做的事。";
        });
      if (!permitted && !pending) permit(site);
      else if (!connected && !mac.target)
        label("这台 Mac 已连接", "请在对话中选择这台 Mac，开始浏览器任务。");
    } else if (connector) {
      label(
        connected ? "当前对话已连接" : "正在连接工作区",
        "在对话里直接说出要做的事。要协助已有网页，请在那个标签页打开 Morphz 扩展。",
      );
      action(
        "查看工作区",
        () => chrome.tabs.update(connector, { active: true }),
        "primary",
      );
    } else if (mac.connected)
      label(
        "在新标签页中协助",
        "在对话中选择这台 Mac。需要使用已有页面时，请在那个标签页打开扩展。",
      );
    else
      label(
        "连接浏览器",
        "在 Morphz 中打开对话，选择当前浏览器作为执行节点，然后从这里连接。",
      );
    if (connector && !page)
      action("断开工作区", () => message("disconnect"), "subtle");
  }
  async function pairMac(action, code) {
    if (stopped) return;
    stopped = true;
    $("output").textContent = "";
    try {
      await message(action, code);
      $("#mac").open = false;
      await refresh();
    } catch (error) {
      warn(error);
    } finally {
      stopped = false;
    }
  }
  $("#mac form").onsubmit = (event) => {
    event.preventDefault();
    const value = $("#code").value.trim();
    $("#code").value = "";
    void pairMac("pair-mac", value);
  };
  $("#resume").onclick = () => pairMac("pair-mac");
  $("#forget").onclick = () => pairMac("unpair-mac");
  await refresh().catch(warn);
})();
