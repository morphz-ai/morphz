(function () {
  "use strict";

  const CHANNEL_LABELS = {
    wechat: "微信",
    wecom: "企业微信",
    feishu: "飞书",
    dingtalk: "钉钉",
    telegram: "Telegram",
    discord: "Discord",
    any: "任意机器人",
  };

  const STATUS_LABELS = {
    active: "使用中",
    paused: "已暂停",
    revoked: "已撤销",
  };

  const ACCENT_PALETTE = {
    cyan: { primary: "#0ea5b7", ring: "rgba(14, 165, 183, 0.35)", muted: "rgba(14, 165, 183, 0.12)" },
    iris: { primary: "#6366f1", ring: "rgba(99, 102, 241, 0.35)", muted: "rgba(99, 102, 241, 0.12)" },
    coral: { primary: "#e16f53", ring: "rgba(225, 111, 83, 0.35)", muted: "rgba(225, 111, 83, 0.12)" },
    mono: { primary: "#52525b", ring: "rgba(82, 82, 91, 0.3)", muted: "rgba(82, 82, 91, 0.12)" },
  };

  function applyTheme(theme) {
    if (!theme) return;
    const isDark =
      theme.resolvedScheme === "dark"
        ? true
        : theme.resolvedScheme === "light"
          ? false
          : theme.appearance === "dark"
            ? true
            : theme.appearance === "light"
              ? false
              : typeof matchMedia === "function" &&
                matchMedia("(prefers-color-scheme: dark)").matches;
    const accent = ACCENT_PALETTE[theme.accent] || ACCENT_PALETTE.cyan;
    const root = document.documentElement;
    root.setAttribute("data-appearance", theme.appearance || "system");
    root.setAttribute("data-accent", theme.accent || "cyan");
    root.setAttribute("data-scheme", isDark ? "dark" : "light");
    root.style.setProperty("color-scheme", isDark ? "dark" : "light");
    root.style.setProperty("--morphz-bg", isDark ? "#111318" : "#f7f8fa");
    root.style.setProperty("--morphz-surface", isDark ? "#181b22" : "#ffffff");
    root.style.setProperty("--morphz-surface-raised", isDark ? "#1f242d" : "#ffffff");
    root.style.setProperty(
      "--morphz-border",
      isDark ? "rgba(255, 255, 255, 0.1)" : "rgba(15, 23, 42, 0.1)",
    );
    root.style.setProperty("--morphz-ink", isDark ? "#f4f6f9" : "#0f172a");
    root.style.setProperty("--morphz-ink-muted", isDark ? "#9aa4b2" : "#64748b");
    root.style.setProperty("--morphz-accent", accent.primary);
    root.style.setProperty("--morphz-accent-ring", accent.ring);
    root.style.setProperty("--morphz-accent-muted", accent.muted);
    root.style.setProperty("--morphz-danger", isDark ? "#f87171" : "#dc2626");
    root.style.setProperty("--morphz-success", isDark ? "#34d399" : "#059669");
    root.style.setProperty("--morphz-warning", isDark ? "#fbbf24" : "#d97706");
  }

  // ---- Pure SDK Browser Wire Client (morphz-cognitive-ui/v1) ----
  let channel = null;
  let facade = null;
  const pending = new Map();
  let resolveReady = null;
  let rejectReady = null;
  let pendingHiddenRefresh = false;

  const connected = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  function sendRaw(msg) {
    facade.send(JSON.stringify(msg));
  }

  function nextUuid() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (ch) {
      const r = (Math.random() * 16) | 0;
      return (ch === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  async function hostCall(method, payload) {
    await connected;
    const requestId = nextUuid();
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      sendRaw({
        type: "morphz-cognitive-ui/v1:request",
        channel,
        requestId,
        request: Object.assign({ method }, payload),
      });
    });
  }

  function capabilityCall(capability, action, params) {
    return hostCall("capabilityCall", {
      capability,
      action,
      params: params === undefined ? {} : params,
    });
  }

  function initBridge() {
    if (typeof window.__morphzCognitiveDocument !== "function") {
      showNotice("请在 Morphz 桌面或网页中打开「共享」。", "error");
      rejectReady(new Error("unsupported"));
      return;
    }
    try {
      facade = window.__morphzCognitiveDocument();
      facade.subscribe(
        function (raw) {
          let msg;
          try {
            msg = JSON.parse(raw);
          } catch {
            return;
          }
          if (msg.type === "morphz-cognitive-ui/v1:init") {
            channel = msg.channel;
            applyTheme(msg.context && msg.context.theme);
            if (resolveReady) {
              const fn = resolveReady;
              resolveReady = null;
              fn(msg.context);
            }
            return;
          }
          if (msg.type === "morphz-cognitive-ui/v1:event") {
            if (document.hidden) {
              pendingHiddenRefresh = true;
              return;
            }
            const domains = (msg.event && msg.event.domains) || [];
            if (
              domains.includes("sharing") ||
              domains.includes("channels") ||
              domains.includes("workspace")
            ) {
              void refreshAll();
              if (state.activeWechatLoginId) {
                void checkWechatLogin(state.activeWechatLoginId);
              }
            }
            return;
          }
          if (msg.type === "morphz-cognitive-ui/v1:toolbarAction") {
            if (msg.actionId === "invite") openInviteModal();
            else if (msg.actionId === "refresh") void refreshAll();
            return;
          }
          if (msg.type === "morphz-cognitive-ui/v1:retire") {
            for (const entry of pending.values()) entry.reject(new Error("disposed"));
            pending.clear();
            return;
          }
          if (msg.type === "morphz-cognitive-ui/v1:response" && pending.has(msg.requestId)) {
            const entry = pending.get(msg.requestId);
            pending.delete(msg.requestId);
            if (!msg.ok) {
              const code = (msg.error && msg.error.code) || "unavailable";
              entry.reject(new Error(code === "forbidden" ? "没有权限执行该操作。" : "操作未能完成，请重试。"));
            } else {
              entry.resolve(msg.result);
            }
          }
        },
        function () {
          for (const entry of pending.values()) entry.reject(new Error("disposed"));
          pending.clear();
        },
      );
      sendRaw({ type: "morphz-cognitive-ui/v1:connect" });
    } catch (err) {
      rejectReady(err);
    }
  }

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && pendingHiddenRefresh) {
      pendingHiddenRefresh = false;
      void refreshAll();
    }
  });

  // ---- App State ----
  const state = {
    members: [],
    invitations: [],
    availableChannels: [],
    summary: { totalMembers: 0, activeMembers: 0, totalChannels: 0, todayMessages: 0 },
    selectedMemberId: null,
    revokeTarget: null,
    activeWechatLoginId: null,
    activeWechatMemberId: null,
    lastInviteCode: "",
    lastInviteChannelLabel: "",
  };

  function el(id) {
    return document.getElementById(id);
  }

  function showNotice(text, kind) {
    const bar = el("noticeBar");
    if (!text) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    bar.className = "notice-bar" + (kind ? " " + kind : "");
    bar.textContent = text;
  }

  function formatQuotaText(member) {
    const u = member.usage || { dailyMessages: 0, monthlyMessages: 0, dailyLimit: null, monthlyLimit: null };
    const parts = [];
    if (u.dailyLimit !== null && u.dailyLimit !== undefined) {
      parts.push("今日 " + u.dailyMessages + " / " + u.dailyLimit + " 次");
    } else if (u.monthlyLimit !== null && u.monthlyLimit !== undefined) {
      parts.push("本月 " + u.monthlyMessages + " / " + u.monthlyLimit + " 次");
    } else {
      parts.push("不限额度");
      if (u.dailyMessages > 0) parts.push("今日已聊 " + u.dailyMessages + " 次");
    }
    return parts.join(" · ");
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function makeBadge(text, cls) {
    const span = document.createElement("span");
    span.className = "badge" + (cls ? " " + cls : "");
    span.textContent = text;
    return span;
  }

  function renderSummary() {
    const bar = el("summaryBar");
    clearChildren(bar);
    const items = [
      ["共享成员", state.summary.totalMembers],
      ["使用中", state.summary.activeMembers],
      ["已绑通道", state.summary.totalChannels],
      ["今日消息", state.summary.todayMessages],
    ];
    for (const [label, value] of items) {
      const chip = document.createElement("span");
      chip.className = "summary-item";
      const strong = document.createElement("strong");
      strong.textContent = String(value);
      const txt = document.createTextNode(label + " ");
      chip.appendChild(txt);
      chip.appendChild(strong);
      bar.appendChild(chip);
    }
  }

  function renderMembers() {
    const list = el("memberList");
    clearChildren(list);
    if (!state.members.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      const h2 = document.createElement("h2");
      h2.textContent = "还没有共享成员";
      const p = document.createElement("p");
      p.textContent = "邀请亲友通过微信或机器人接入，共用你的同一个智能体。";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-primary";
      btn.textContent = "邀请第一位成员";
      btn.addEventListener("click", () => openInviteModal());
      empty.appendChild(h2);
      empty.appendChild(p);
      empty.appendChild(btn);
      list.appendChild(empty);
      return;
    }

    for (const member of state.members) {
      const card = document.createElement("article");
      card.className = "member-card";
      card.dataset.memberId = member.memberId;

      const main = document.createElement("div");
      main.className = "member-main";

      const titleRow = document.createElement("div");
      titleRow.className = "member-title-row";
      const nameEl = document.createElement("span");
      nameEl.className = "member-name";
      nameEl.textContent = member.displayName;
      titleRow.appendChild(nameEl);
      if (member.relationshipLabel) {
        titleRow.appendChild(makeBadge(member.relationshipLabel));
      }
      titleRow.appendChild(makeBadge(STATUS_LABELS[member.status] || member.status, member.status));

      for (const ch of member.channels || []) {
        if (ch.state === "blocked") continue;
        const label = CHANNEL_LABELS[ch.channel] || ch.channel;
        titleRow.appendChild(makeBadge(label, "channel"));
      }
      if (member.pendingInvitationCount > 0) {
        titleRow.appendChild(makeBadge("待认领 " + member.pendingInvitationCount));
      }

      const meta = document.createElement("div");
      meta.className = "member-meta";
      meta.textContent = formatQuotaText(member);

      main.appendChild(titleRow);
      main.appendChild(meta);

      const actions = document.createElement("div");
      actions.className = "member-actions";

      const manageBtn = document.createElement("button");
      manageBtn.type = "button";
      manageBtn.className = "btn btn-sm";
      manageBtn.textContent = "管理";
      manageBtn.addEventListener("click", () => openDetailDrawer(member.memberId));
      actions.appendChild(manageBtn);

      if (member.status === "active") {
        const pauseBtn = document.createElement("button");
        pauseBtn.type = "button";
        pauseBtn.className = "btn btn-sm";
        pauseBtn.textContent = "暂停";
        pauseBtn.addEventListener("click", () => void togglePause(member));
        actions.appendChild(pauseBtn);
      } else if (member.status === "paused") {
        const resumeBtn = document.createElement("button");
        resumeBtn.type = "button";
        resumeBtn.className = "btn btn-sm";
        resumeBtn.textContent = "恢复";
        resumeBtn.addEventListener("click", () => void togglePause(member));
        actions.appendChild(resumeBtn);
      }

      if (member.status !== "revoked") {
        const revokeBtn = document.createElement("button");
        revokeBtn.type = "button";
        revokeBtn.className = "btn btn-sm btn-danger";
        revokeBtn.textContent = "撤销";
        revokeBtn.addEventListener("click", () => openRevokeModal(member));
        actions.appendChild(revokeBtn);
      }

      card.appendChild(main);
      card.appendChild(actions);
      list.appendChild(card);
    }
  }

  async function refreshAll() {
    try {
      const [membersPage, invRes, chRes, summary] = await Promise.all([
        capabilityCall("sharing:manage", "members.list", { limit: 50 }),
        capabilityCall("sharing:manage", "invitations.list", { limit: 50 }),
        capabilityCall("channels:bind", "channels.available", {}),
        capabilityCall("sharing:manage", "usage.summary", {}),
      ]);
      state.members = (membersPage && membersPage.members) || [];
      state.invitations = (invRes && invRes.invitations) || [];
      state.availableChannels = (chRes && chRes.channels) || [];
      state.summary = summary || state.summary;
      renderSummary();
      renderMembers();
      if (state.selectedMemberId) renderDetailDrawer();
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "加载失败，请重试。", "error");
    }
  }

  async function togglePause(member) {
    try {
      const action = member.status === "active" ? "members.pause" : "members.resume";
      await capabilityCall("sharing:manage", action, { memberId: member.memberId });
      showNotice(
        member.status === "active" ? "已暂停 " + member.displayName + " 的共享访问。" : "已恢复 " + member.displayName + " 的共享访问。",
        "success",
      );
      await refreshAll();
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "状态更新失败。", "error");
    }
  }

  // ---- Invite Modal ----
  function syncInviteChannelUi() {
    const selected = document.querySelector('input[name="channelKind"]:checked');
    const isBot = selected && selected.value === "bot";
    el("botPickerField").hidden = !isBot;
    const bots = state.availableChannels.filter((c) => c.supportsInviteCode);
    const select = el("selectBotAccount");
    clearChildren(select);
    for (const bot of bots) {
      const opt = document.createElement("option");
      opt.value = bot.accountId;
      opt.dataset.channel = bot.channel;
      opt.textContent = (CHANNEL_LABELS[bot.channel] || bot.channel) + " · " + bot.displayName;
      select.appendChild(opt);
    }
    el("botEmptyHint").hidden = bots.length > 0;
  }

  function openInviteModal(preselectMemberId) {
    el("inviteStepForm").hidden = false;
    el("inviteStepWechat").hidden = true;
    el("inviteStepCode").hidden = true;
    el("btnRetryWechat").hidden = true;
    el("inputDisplayName").value = "";
    el("inputRelationship").value = "";

    const modeSelect = el("inviteModeSelect");
    clearChildren(modeSelect);
    const newOpt = document.createElement("option");
    newOpt.value = "__new__";
    newOpt.textContent = "新建共享成员";
    modeSelect.appendChild(newOpt);
    for (const m of state.members) {
      if (m.status === "revoked") continue;
      const opt = document.createElement("option");
      opt.value = m.memberId;
      opt.textContent = m.displayName + (m.relationshipLabel ? " · " + m.relationshipLabel : "");
      modeSelect.appendChild(opt);
    }
    modeSelect.value = preselectMemberId || "__new__";
    el("newMemberFields").hidden = modeSelect.value !== "__new__";
    syncInviteChannelUi();
    el("inviteModal").hidden = false;
  }

  function closeInviteModal() {
    el("inviteModal").hidden = true;
    if (state.activeWechatLoginId) {
      const id = state.activeWechatLoginId;
      state.activeWechatLoginId = null;
      state.activeWechatMemberId = null;
      void capabilityCall("channels:bind", "wechat.cancel", { loginId: id }).catch(() => {});
    }
  }

  async function startWechatFlow(memberId) {
    el("inviteStepForm").hidden = true;
    el("inviteStepWechat").hidden = false;
    el("inviteStepCode").hidden = true;
    el("btnRetryWechat").hidden = true;
    el("wechatStatusText").textContent = "正在生成专属二维码…";
    el("wechatQrBox").textContent = "等待宿主返回二维码";
    state.activeWechatMemberId = memberId;
    try {
      const snap = await capabilityCall("channels:bind", "wechat.start", { memberId });
      state.activeWechatLoginId = snap.loginId;
      renderWechatSnap(snap);
    } catch (err) {
      el("wechatStatusText").textContent = err instanceof Error ? err.message : "启动微信扫码失败。";
      el("btnRetryWechat").hidden = false;
    }
  }

  function renderWechatSnap(snap) {
    const statusMap = {
      starting: "正在准备微信登录…",
      qr_ready: "等待对方扫码",
      scanned: "已扫码，请在手机上确认",
      verify_code_required: "请在手机上完成安全验证",
      confirmed: "已成功接入微信通道",
      expired: "二维码已过期，请重新生成",
      cancelled: "已取消扫码",
      error: snap.message || "微信扫码失败，请重试",
    };
    el("wechatStatusText").textContent = statusMap[snap.status] || snap.status;
    const qrImageSrc =
      snap.qrSvgDataUrl ||
      (snap.qrUrl && snap.qrUrl.startsWith("data:image/") ? snap.qrUrl : null);
    const qrBox = el("wechatQrBox");
    if (qrImageSrc) {
      clearChildren(qrBox);
      const img = document.createElement("img");
      img.className = "qr-image";
      img.alt = "受邀人微信扫码二维码";
      img.src = qrImageSrc;
      qrBox.appendChild(img);
    } else if (snap.qrUrl) {
      qrBox.textContent = snap.qrUrl;
    }
    if (snap.status === "confirmed") {
      state.activeWechatLoginId = null;
      el("btnRetryWechat").hidden = true;
      showNotice("已成功接入受邀人的独立微信通道。", "success");
      setTimeout(() => {
        el("inviteModal").hidden = true;
        void refreshAll();
      }, 600);
    } else if (snap.status === "expired" || snap.status === "error") {
      el("btnRetryWechat").hidden = false;
    }
  }

  async function checkWechatLogin(loginId) {
    try {
      const snap = await capabilityCall("channels:bind", "wechat.get", { loginId });
      if (state.activeWechatLoginId !== loginId) return;
      renderWechatSnap(snap);
    } catch {
      /* ignore transient lookup errors */
    }
  }

  async function submitInviteForm() {
    try {
      let memberId = el("inviteModeSelect").value;
      if (memberId === "__new__") {
        const displayName = el("inputDisplayName").value.trim();
        if (!displayName) {
          showNotice("请先填写受邀人的称呼。", "error");
          return;
        }
        const created = await capabilityCall("sharing:manage", "members.create", {
          displayName,
          relationshipLabel: el("inputRelationship").value.trim() || null,
        });
        memberId = created.memberId;
      }

      const selected = document.querySelector('input[name="channelKind"]:checked');
      const isBot = selected && selected.value === "bot";
      if (!isBot) {
        await startWechatFlow(memberId);
        return;
      }
      const botSelect = el("selectBotAccount");
      const accountId = botSelect.value;
      if (!accountId) {
        showNotice("当前没有可用的机器人通道。", "error");
        return;
      }
      const opt = botSelect.selectedOptions[0];
      const channelKind = (opt && opt.dataset.channel) || "any";
      const createdInv = await capabilityCall("sharing:manage", "invitations.create", {
        memberId,
        channel: channelKind,
        accountId,
      });
      state.lastInviteCode = createdInv.claimCode;
      state.lastInviteChannelLabel = CHANNEL_LABELS[channelKind] || channelKind;
      el("generatedCodeText").textContent = createdInv.claimCode;
      el("generatedCodeExpire").textContent =
        "通道：" + state.lastInviteChannelLabel + " · 24 小时内有效";
      el("inviteStepForm").hidden = true;
      el("inviteStepWechat").hidden = true;
      el("inviteStepCode").hidden = false;
      await refreshAll();
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "创建邀请失败。", "error");
    }
  }

  // ---- Detail Drawer ----
  function openDetailDrawer(memberId) {
    state.selectedMemberId = memberId;
    renderDetailDrawer();
    el("detailDrawer").hidden = false;
  }

  function closeDetailDrawer() {
    state.selectedMemberId = null;
    el("detailDrawer").hidden = true;
  }

  function renderDetailDrawer() {
    const member = state.members.find((m) => m.memberId === state.selectedMemberId);
    if (!member) {
      closeDetailDrawer();
      return;
    }
    el("detailTitle").textContent = member.displayName;
    const body = el("detailBody");
    clearChildren(body);

    // Basic profile
    const nameField = document.createElement("div");
    nameField.className = "field";
    const nameLabel = document.createElement("label");
    nameLabel.textContent = "称呼";
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.value = member.displayName;
    nameField.appendChild(nameLabel);
    nameField.appendChild(nameInput);

    const relField = document.createElement("div");
    relField.className = "field";
    const relLabel = document.createElement("label");
    relLabel.textContent = "关系标签";
    const relInput = document.createElement("input");
    relInput.type = "text";
    relInput.value = member.relationshipLabel || "";
    relField.appendChild(relLabel);
    relField.appendChild(relInput);

    // Optional quota
    const quotaSection = document.createElement("div");
    quotaSection.className = "detail-section";
    const qh = document.createElement("h3");
    qh.textContent = "使用额度";
    const switchRow = document.createElement("label");
    switchRow.className = "switch-row";
    const quotaToggle = document.createElement("input");
    quotaToggle.type = "checkbox";
    const hasLimit = Boolean(
      member.quota &&
        ((member.quota.dailyMessages !== null && member.quota.dailyMessages !== undefined) ||
          (member.quota.monthlyMessages !== null && member.quota.monthlyMessages !== undefined)),
    );
    quotaToggle.checked = hasLimit;
    switchRow.appendChild(quotaToggle);
    switchRow.appendChild(document.createTextNode("启用消息次数上限（默认不限额度）"));

    const dailyField = document.createElement("div");
    dailyField.className = "field";
    dailyField.hidden = !hasLimit;
    const dLabel = document.createElement("label");
    dLabel.textContent = "每日上限次数";
    const dInput = document.createElement("input");
    dInput.type = "number";
    dInput.min = "1";
    dInput.max = "100000";
    dInput.value = member.quota && member.quota.dailyMessages ? String(member.quota.dailyMessages) : "50";
    dailyField.appendChild(dLabel);
    dailyField.appendChild(dInput);

    const monthlyField = document.createElement("div");
    monthlyField.className = "field";
    monthlyField.hidden = !hasLimit;
    const mLabel = document.createElement("label");
    mLabel.textContent = "每月上限次数（可选）";
    const mInput = document.createElement("input");
    mInput.type = "number";
    mInput.min = "1";
    mInput.max = "1000000";
    mInput.value = member.quota && member.quota.monthlyMessages ? String(member.quota.monthlyMessages) : "";
    monthlyField.appendChild(mLabel);
    monthlyField.appendChild(mInput);

    quotaToggle.addEventListener("change", () => {
      dailyField.hidden = !quotaToggle.checked;
      monthlyField.hidden = !quotaToggle.checked;
    });

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "btn btn-primary";
    saveBtn.textContent = "保存设置";
    saveBtn.addEventListener("click", async () => {
      try {
        const quota = quotaToggle.checked
          ? {
              dailyMessages: dInput.value.trim() ? Number(dInput.value) : null,
              monthlyMessages: mInput.value.trim() ? Number(mInput.value) : null,
            }
          : null;
        await capabilityCall("sharing:manage", "members.update", {
          memberId: member.memberId,
          displayName: nameInput.value.trim() || member.displayName,
          relationshipLabel: relInput.value.trim() || null,
          quota,
          expectedRevision: member.revision,
        });
        showNotice("已保存成员设置。", "success");
        await refreshAll();
      } catch (err) {
        showNotice(err instanceof Error ? err.message : "保存失败。", "error");
      }
    });

    quotaSection.appendChild(qh);
    quotaSection.appendChild(switchRow);
    quotaSection.appendChild(dailyField);
    quotaSection.appendChild(monthlyField);
    quotaSection.appendChild(saveBtn);

    // Boundary description
    const boundarySection = document.createElement("div");
    boundarySection.className = "detail-section";
    const bh = document.createElement("h3");
    bh.textContent = "使用边界";
    const bn = document.createElement("div");
    bn.className = "boundary-note";
    bn.textContent =
      "对方与你共用同一个智能体和记忆。双方都无法查看彼此的私聊记录、资料文档与认知图谱，对方也不能操作你的本机文件与终端。";
    boundarySection.appendChild(bh);
    boundarySection.appendChild(bn);

    // Bound channels
    const channelSection = document.createElement("div");
    channelSection.className = "detail-section";
    const chTitle = document.createElement("h3");
    chTitle.textContent = "已绑定通道";
    channelSection.appendChild(chTitle);
    const activeChannels = (member.channels || []).filter((c) => c.state !== "blocked");
    if (!activeChannels.length) {
      const hint = document.createElement("p");
      hint.className = "field-hint";
      hint.textContent = "尚未绑定通道。";
      channelSection.appendChild(hint);
    } else {
      for (const ch of activeChannels) {
        const row = document.createElement("div");
        row.className = "sub-row";
        const label = document.createElement("span");
        label.textContent =
          (CHANNEL_LABELS[ch.channel] || ch.channel) + " · " + (ch.peerName || ch.displayName);
        const unbindBtn = document.createElement("button");
        unbindBtn.type = "button";
        unbindBtn.className = "btn btn-sm btn-danger";
        unbindBtn.textContent = "解绑";
        unbindBtn.addEventListener("click", async () => {
          try {
            await capabilityCall("channels:bind", "channels.unbind", {
              memberId: member.memberId,
              bindingId: ch.bindingId,
            });
            showNotice("已解绑通道。", "success");
            await refreshAll();
          } catch (err) {
            showNotice(err instanceof Error ? err.message : "解绑失败。", "error");
          }
        });
        row.appendChild(label);
        row.appendChild(unbindBtn);
        channelSection.appendChild(row);
      }
    }
    if (member.status !== "revoked") {
      const addChBtn = document.createElement("button");
      addChBtn.type = "button";
      addChBtn.className = "btn btn-sm";
      addChBtn.textContent = "追加通道";
      addChBtn.addEventListener("click", () => {
        closeDetailDrawer();
        openInviteModal(member.memberId);
      });
      channelSection.appendChild(addChBtn);
    }

    // Pending invitations
    const invSection = document.createElement("div");
    invSection.className = "detail-section";
    const ih = document.createElement("h3");
    ih.textContent = "待认领邀请码";
    invSection.appendChild(ih);
    const pendingInvs = state.invitations.filter(
      (i) => i.memberId === member.memberId && i.status === "pending",
    );
    if (!pendingInvs.length) {
      const hint = document.createElement("p");
      hint.className = "field-hint";
      hint.textContent = "当前没有待认领邀请码。";
      invSection.appendChild(hint);
    } else {
      for (const inv of pendingInvs) {
        const row = document.createElement("div");
        row.className = "sub-row";
        const label = document.createElement("span");
        label.textContent =
          (CHANNEL_LABELS[inv.channel] || inv.channel) + " · " + inv.codeHint;
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "btn btn-sm btn-danger";
        cancelBtn.textContent = "作废";
        cancelBtn.addEventListener("click", async () => {
          try {
            await capabilityCall("sharing:manage", "invitations.revoke", {
              invitationId: inv.invitationId,
            });
            showNotice("已作废邀请码。", "success");
            await refreshAll();
          } catch (err) {
            showNotice(err instanceof Error ? err.message : "作废失败。", "error");
          }
        });
        row.appendChild(label);
        row.appendChild(cancelBtn);
        invSection.appendChild(row);
      }
    }

    body.appendChild(nameField);
    body.appendChild(relField);
    body.appendChild(quotaSection);
    body.appendChild(boundarySection);
    body.appendChild(channelSection);
    body.appendChild(invSection);
  }

  // ---- Revoke Modal ----
  function openRevokeModal(member) {
    state.revokeTarget = member;
    el("revokeDesc").textContent =
      "撤销后将立即断开「" + member.displayName + "」的微信与机器人接入，并作废其待认领邀请码。此操作不影响你自己的通道。";
    el("revokeModal").hidden = false;
  }

  function closeRevokeModal() {
    state.revokeTarget = null;
    el("revokeModal").hidden = true;
  }

  // ---- Bind Static Controls ----
  el("btnRefresh").addEventListener("click", () => void refreshAll());
  el("btnInvite").addEventListener("click", () => openInviteModal());
  el("btnCloseInvite").addEventListener("click", closeInviteModal);
  el("btnCancelInvite").addEventListener("click", closeInviteModal);
  el("btnSubmitInvite").addEventListener("click", () => void submitInviteForm());
  el("btnCancelWechat").addEventListener("click", closeInviteModal);
  el("btnRetryWechat").addEventListener("click", () => {
    if (state.activeWechatMemberId) void startWechatFlow(state.activeWechatMemberId);
  });
  el("btnDoneCode").addEventListener("click", closeInviteModal);
  el("btnCopyCode").addEventListener("click", () => {
    const guide =
      "请打开" +
      (state.lastInviteChannelLabel || "对应机器人") +
      "私聊，发送这 6 位数字即可接入：" +
      state.lastInviteCode;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      void navigator.clipboard.writeText(guide).then(
        () => showNotice("已复制邀请指引。", "success"),
        () => showNotice(guide, ""),
      );
    } else {
      showNotice(guide, "");
    }
  });
  el("inviteModeSelect").addEventListener("change", (ev) => {
    el("newMemberFields").hidden = ev.target.value !== "__new__";
  });
  for (const radio of document.querySelectorAll('input[name="channelKind"]')) {
    radio.addEventListener("change", syncInviteChannelUi);
  }
  el("btnCloseDetail").addEventListener("click", closeDetailDrawer);
  el("btnCloseRevoke").addEventListener("click", closeRevokeModal);
  el("btnCancelRevoke").addEventListener("click", closeRevokeModal);
  el("btnConfirmRevoke").addEventListener("click", async () => {
    const target = state.revokeTarget;
    if (!target) return;
    try {
      await capabilityCall("sharing:manage", "members.revoke", { memberId: target.memberId });
      closeRevokeModal();
      showNotice("已撤销「" + target.displayName + "」的共享访问。", "success");
      await refreshAll();
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "撤销失败。", "error");
    }
  });

  initBridge();
  void hostCall("ready", {})
    .then(async (ctx) => {
      applyTheme(ctx && ctx.theme);
      try {
        await hostCall("setToolbarActions", {
          actions: [
            { id: "invite", label: "邀请成员", kind: "button", active: true },
            { id: "refresh", label: "刷新", kind: "button", icon: "refresh" },
          ],
        });
        const headerActions = document.querySelector(".header-actions");
        if (headerActions) headerActions.hidden = true;
      } catch {
        /* Older hosts keep inline actions. */
      }
      await refreshAll();
    })
    .catch(() => {});
})();
