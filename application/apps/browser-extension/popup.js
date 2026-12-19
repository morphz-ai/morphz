(async () => {
  const $ = (key) => document.querySelector(key);
  const actions = $("nav");
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let stopped = false;
  let generation = 0;
  let refreshPending = false;
  let selected, pairingTarget;
  let displayedPairing;
  let mustChoose = false;
  async function message(type, gesture) {
    const reply = await chrome.runtime.sendMessage({
      type,
      tab: tab?.id,
      ...gesture,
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
      $("output").textContent = "";
      try {
        await fn();
        if (!window.closed) await refresh();
      } catch (error) {
        warn(error);
      } finally {
        stopped = false;
        if (refreshPending && !window.closed) await refresh().catch(warn);
      }
    });
    container.append(b);
    return b;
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
        if (request) await message("clear", { requestId: request.id });
        $("output").textContent = "已授权。请重试刚才的任务。";
      },
      "primary",
      request ? $("#access nav") : actions,
    );
  }
  function choose({ choices, site, documentId }) {
    const root = $("#destination");
    const field = $("#routes");
    const current = $("#destination span");
    root.hidden = false;
    // Preserve an explicit choice only while that exact connection is live.
    // Never snap to the remaining entry after a disconnection.
    if (selected && !choices.some((choice) => choice.id === selected)) {
      selected = undefined;
      mustChoose = true;
      $("output").textContent = "连接已变化，请重新选择交接位置。";
    }
    if (choices.length > 1 && !mustChoose) {
      selected = undefined;
      mustChoose = true;
    }
    const single = choices.length === 1 && !mustChoose;
    if (single) selected = choices[0].id;
    current.hidden = !single;
    current.textContent = single ? choices[0].label : "";
    field.hidden = single;
    field.replaceChildren(new Option("选择对话或设备", ""));
    for (const { label, id } of choices) field.add(new Option(label, id));
    field.value = selected || "";
    const submit = action(
      "交给 Morphz 协助",
      async () => {
        const route = choices.find((choice) => choice.id === field.value);
        if (!route) throw new Error("请选择交接位置。");
        try {
          await message("offer", {
            selection: { id: route.id, target: route.target, documentId, site },
          });
        } catch (error) {
          refreshPending = true;
          throw error;
        }
        $("output").textContent =
          "已为「" +
          route.label +
          "」保留当前页两分钟。请回到对话说明要做的事。";
      },
      "primary",
    );
    submit.disabled = !selected;
    field.onchange = () => {
      selected = field.value;
      submit.disabled = !selected;
      $("output").textContent = "";
    };
  }
  async function refresh() {
    const isMac = /mac/i.test(
      navigator.userAgentData?.platform || navigator.platform || "",
    );
    const hostLabel = isMac ? "这台 Mac" : "这台电脑";
    const shortLabel = isMac ? "Mac" : "本机";
    const version = ++generation;
    refreshPending = false;
    const state = await message("status");
    if (version !== generation) return;
    const {
      center,
      site,
      page,
      pending,
      permitted,
      connected,
      connector,
      canPair,
      pairing,
      mac,
    } = state;
    // A disconnect may publish another destinations-changed while the
    // pointer is down on Reconnect. Replacing the identical button loses
    // that click. A new target, grant or profile still gets a fresh gesture.
    const pairingKey =
      canPair && !connector && !page
        ? JSON.stringify([pairing, mac, pending, connected])
        : undefined;
    if (pairingKey && displayedPairing === pairingKey) return;
    displayedPairing = pairingKey;
    actions.replaceChildren();
    $("#name").hidden = true;
    $("#destination").hidden = true;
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
        () => message("clear", { requestId: pending.id }),
        "subtle",
        $("#access nav"),
      );
    }
    $("#mac").hidden = false;
    $("summary").textContent = mac.paired
      ? mac.connected
        ? `管理 ${shortLabel} 配对`
        : `${hostLabel} 已断开`
      : `连接${hostLabel}`;
    $("#mac form").hidden = mac.paired;
    $("#manage").hidden = !mac.paired;
    $("#resume").hidden = mac.connected;
    $("#status").textContent = connected
      ? "工作区在线"
      : mac.connected
        ? `${shortLabel} 在线`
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
      if (mine && page.reason === "login_required") {
        label(
          "等待你登录",
          (page.account ? "预期账号为「" + page.account + "」。" : "") +
            "请在网页上完成登录，确认账号后再交还。",
        );
        action(
          "确认账号并交还",
          async () => {
            try {
              await message("give", { epoch: page.epoch });
            } catch (error) {
              refreshPending = true;
              throw error;
            }
          },
          "primary",
        );
      } else if (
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
        pairing.profile
          ? "在此账号中打开的会话可共用这个浏览器。工作区会固定为一个标签页，重启后自动恢复。关闭固定页即可断开。"
          : "使用当前浏览器的登录状态。连接后会固定一个工作区标签页，关闭对话页也能继续工作。",
      );
      $("#name").hidden = false;
      const name = $("#name input");
      if (pairingTarget !== pairing.target) {
        pairingTarget = pairing.target;
        name.value = pairing.name;
      }
      action(
        "连接浏览器工作区",
        async () => {
          await message("pair", {
            selection: {
              target: pairing.target,
              name: name.value,
              profile: pairing.profile,
            },
          });
          window.close();
        },
        "primary",
      );
    } else if (!center && site && (connected || mac.connected)) {
      label("使用当前页", new URL(site).host);
      if (permitted && state.choices.length) choose(state);
      else if (!permitted && !pending) permit(site);
      else if (!connected && !mac.target)
        label(`${hostLabel} 已连接`, `请在对话中选择${hostLabel}，开始浏览器任务。`);
      else if (permitted)
        label("需要重新连接", "请在原对话中重新连接浏览器工作区。");
    } else if (connector) {
      label(
        connected ? state.name || "当前对话已连接" : "正在连接工作区",
        state.count > 1
          ? `此连接供 ${state.count} 个会话共用。断开后，这些会话将同时失去网页控制能力。`
          : "在对话里直接说出要做的事。要协助已有网页，请在那个标签页打开 Morphz 扩展。",
      );
      action(
        "查看工作区",
        () => chrome.tabs.update(connector, { active: true }),
        "primary",
      );
    } else if (mac.connected)
      label(
        "在新标签页中协助",
        `在对话中选择${hostLabel}。需要使用已有页面时，请在那个标签页打开扩展。`,
      );
    else
      label(
        "连接浏览器",
        "在 Morphz 中打开对话，选择当前浏览器作为执行节点，然后从这里连接。",
      );
    if (connector && !page)
      action(
        state.count > 1 ? "断开此浏览器的全部工作区" : "断开工作区",
        async () => {
          $("output").textContent = "正在等待已开始的操作完成…";
          try {
            await message("disconnect", { connector, count: state.count });
          } finally {
            $("output").textContent = "";
          }
        },
        "subtle",
      );
  }
  async function pairMac(action, code) {
    if (stopped) return;
    stopped = true;
    $("output").textContent = "";
    try {
      await message(action, { code });
      $("#mac").open = false;
      await refresh();
    } catch (error) {
      warn(error);
    } finally {
      stopped = false;
      if (refreshPending && !window.closed) await refresh().catch(warn);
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
  chrome.runtime.onMessage.addListener((event, sender) => {
    if (
      sender.id !== chrome.runtime.id ||
      sender.tab ||
      event?.type !== "destinations-changed"
    )
      return;
    if (stopped) refreshPending = true;
    else void refresh().catch(warn);
  });
  await refresh().catch(warn);
})();
