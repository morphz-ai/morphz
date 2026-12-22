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

  const CHANNEL_SVG_PATHS = {
    wechat:
      '<path d="M9.5 11.5a4.5 4.5 0 1 1 5.66 4.35L17 17.5l-1.95-.55A4.5 4.5 0 0 1 9.5 11.5Z"/><path d="M6.5 9.5a5 5 0 0 1 6.76-4.68"/><path d="M8.5 14.5A5 5 0 0 1 3 9.5a5 5 0 0 1 2.2-4.14"/>',
    feishu:
      '<path d="M4 17 15 4l5 4-9 11-7-2Z"/><path d="M9 11.5 15 14"/>',
    dingtalk:
      '<path d="M12 3a9 9 0 1 0 9 9"/><path d="M8 10h8l-3 5h3l-5 5 1.2-4H9l-1-6Z"/>',
    wecom:
      '<rect x="4" y="6" width="16" height="12" rx="3"/><path d="m4 10 8 4 8-4"/>',
    telegram:
      '<path d="m21 4-3 15-6.5-4.5L9 19l-1-5.5L21 4Z"/><path d="M8 13.5 21 4"/>',
    discord:
      '<path d="M7.5 17.5c-2.5-.8-3.5-2.5-3.5-6 0-3 1.5-5.5 4-6.5l1 2h6l1-2c2.5 1 4 3.5 4 6.5 0 3.5-1 5.2-3.5 6l-1.5-2h-6l-1.5 2Z"/><circle cx="9.5" cy="11.5" r="1"/><circle cx="14.5" cy="11.5" r="1"/>',
    any:
      '<rect x="5" y="7" width="14" height="10" rx="2"/><circle cx="9.5" cy="12" r="1"/><circle cx="14.5" cy="12" r="1"/><path d="M12 4v3"/>',
  };

  // Mirrors @morphz/cognitive-app-sdk/theme 1:1 for air-gapped plain JS execution.
  const ACCENT_PALETTE = {
    cyan: {
      light: {
        primary: "#0f7b88",
        strong: "#095c66",
        onAccent: "#ffffff",
        soft: "rgba(15, 123, 136, 0.11)",
        ring: "rgba(15, 123, 136, 0.32)",
      },
      dark: {
        primary: "#56d0de",
        strong: "#39b4c3",
        onAccent: "#0a181a",
        soft: "rgba(86, 208, 222, 0.15)",
        ring: "rgba(86, 208, 222, 0.35)",
      },
    },
    iris: {
      light: {
        primary: "#684ed0",
        strong: "#4f36b5",
        onAccent: "#ffffff",
        soft: "rgba(104, 78, 208, 0.11)",
        ring: "rgba(104, 78, 208, 0.32)",
      },
      dark: {
        primary: "#a58cff",
        strong: "#9d84fa",
        onAccent: "#141024",
        soft: "rgba(165, 140, 255, 0.16)",
        ring: "rgba(165, 140, 255, 0.35)",
      },
    },
    coral: {
      light: {
        primary: "#bc5246",
        strong: "#963b31",
        onAccent: "#ffffff",
        soft: "rgba(188, 82, 70, 0.11)",
        ring: "rgba(188, 82, 70, 0.32)",
      },
      dark: {
        primary: "#f08a7e",
        strong: "#df7164",
        onAccent: "#250f0d",
        soft: "rgba(240, 138, 126, 0.16)",
        ring: "rgba(240, 138, 126, 0.35)",
      },
    },
    mono: {
      light: {
        primary: "#272930",
        strong: "#111217",
        onAccent: "#ffffff",
        soft: "rgba(39, 41, 48, 0.09)",
        ring: "rgba(39, 41, 48, 0.28)",
      },
      dark: {
        primary: "#e2e4eb",
        strong: "#ffffff",
        onAccent: "#141418",
        soft: "rgba(226, 228, 235, 0.13)",
        ring: "rgba(226, 228, 235, 0.32)",
      },
    },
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
    const set = ACCENT_PALETTE[theme.accent] || ACCENT_PALETTE.cyan;
    const accent = isDark ? set.dark : set.light;
    const highContrast = theme.nativeContrast === true;
    const reducedTransparency = theme.reducedTransparency === true;
    const solidSurfaces = reducedTransparency || highContrast;
    const ambientBackdrop =
      theme.ambientBackdrop === "scenery" || theme.ambientBackdrop === "butterfly"
        ? theme.ambientBackdrop
        : "solid";
    const ambientGlass = !solidSurfaces && ambientBackdrop !== "solid";
    const reducedMotion = theme.motion === "reduced";
    const root = document.documentElement;
    const canvas = ambientGlass ? "transparent" : isDark ? "#1b1b1f" : "#ffffff";
    const ink = isDark ? "#f4f4f5" : "#18181b";
    const muted = isDark ? "#9898a4" : "#62626b";
    const border = highContrast
      ? isDark
        ? "#8e8e98"
        : "#898992"
      : ambientGlass
        ? isDark
          ? "rgba(204, 228, 255, 0.10)"
          : "rgba(15, 23, 42, 0.09)"
        : isDark
          ? "rgba(255, 255, 255, 0.08)"
          : "rgba(24, 24, 27, 0.08)";
    const hairline = highContrast
      ? border
      : ambientGlass
        ? isDark
          ? "rgba(204, 228, 255, 0.07)"
          : "rgba(15, 23, 42, 0.065)"
        : isDark
          ? "rgba(255, 255, 255, 0.06)"
          : "rgba(24, 24, 27, 0.06)";
    const borderStrong = highContrast
      ? ink
      : ambientGlass
        ? isDark
          ? "rgba(204, 228, 255, 0.16)"
          : "rgba(15, 23, 42, 0.15)"
        : isDark
          ? "rgba(255, 255, 255, 0.12)"
          : "rgba(24, 24, 27, 0.14)";
    const controlBorder = highContrast
      ? ink
      : ambientGlass
        ? isDark
          ? "rgba(204, 228, 255, 0.14)"
          : "rgba(15, 23, 42, 0.13)"
        : isDark
          ? "rgba(255, 255, 255, 0.14)"
          : "rgba(24, 24, 27, 0.12)";
    const solidDialog = isDark ? "#26262c" : "#ffffff";

    root.setAttribute("data-scheme", isDark ? "dark" : "light");
    root.setAttribute("data-appearance", theme.appearance || "system");
    root.setAttribute("data-accent", theme.accent || "cyan");
    root.setAttribute("data-ambient-backdrop", ambientBackdrop);
    root.setAttribute("data-reduced-transparency", reducedTransparency ? "true" : "false");
    root.setAttribute("data-native-contrast", highContrast ? "more" : "no-preference");
    root.setAttribute("data-app-motion", reducedMotion ? "reduce" : "full");

    const vars = {
      "color-scheme": isDark ? "dark" : "light",
      "--motion-feedback": reducedMotion ? "0ms" : "110ms",
      "--morphz-canvas": canvas,
      "--morphz-bg": canvas,
      "--morphz-surface": ambientGlass
        ? isDark
          ? "rgba(20, 26, 38, 0.54)"
          : "rgba(255, 255, 255, 0.66)"
        : isDark
          ? "#222227"
          : "#f8f8fa",
      "--morphz-surface-subtle": ambientGlass
        ? isDark
          ? "rgba(26, 33, 48, 0.52)"
          : "rgba(244, 247, 251, 0.68)"
        : isDark
          ? "#2a2a31"
          : "#f3f3f7",
      "--morphz-surface-raised": ambientGlass
        ? isDark
          ? "rgba(28, 36, 52, 0.72)"
          : "rgba(255, 255, 255, 0.86)"
        : isDark
          ? "#28282f"
          : "#ffffff",
      "--morphz-hover": ambientGlass
        ? isDark
          ? "rgba(196, 226, 255, 0.085)"
          : "rgba(15, 23, 42, 0.055)"
        : isDark
          ? "#2e2e35"
          : "#e7e7ec",
      "--morphz-selection": ambientGlass
        ? isDark
          ? "rgba(196, 226, 255, 0.14)"
          : "rgba(15, 23, 42, 0.09)"
        : isDark
          ? "#36363e"
          : "#e8e8ee",
      "--morphz-control-fill": ambientGlass
        ? isDark
          ? "rgba(22, 28, 42, 0.72)"
          : "rgba(255, 255, 255, 0.82)"
        : isDark
          ? "#2b2b31"
          : "#ffffff",
      "--morphz-control-glass": solidSurfaces
        ? isDark
          ? "#2b2b31"
          : "#ffffff"
        : ambientGlass
          ? isDark
            ? "linear-gradient(180deg, rgba(214, 236, 255, 0.09) 0%, rgba(214, 236, 255, 0.035) 100%) rgba(22, 28, 42, 0.64)"
            : "linear-gradient(180deg, rgba(255, 255, 255, 0.86) 0%, rgba(246, 249, 253, 0.74) 100%) rgba(255, 255, 255, 0.72)"
          : isDark
            ? "linear-gradient(180deg, rgba(255, 255, 255, 0.08) 0%, rgba(255, 255, 255, 0.032) 100%) #2b2b31"
            : "linear-gradient(180deg, rgba(255, 255, 255, 0.98) 0%, rgba(242, 244, 248, 0.92) 100%) #ffffff",
      "--morphz-control-glass-hover": solidSurfaces
        ? isDark
          ? "#2e2e35"
          : "#e7e7ec"
        : ambientGlass
          ? isDark
            ? "linear-gradient(180deg, rgba(214, 236, 255, 0.14) 0%, rgba(214, 236, 255, 0.06) 100%) rgba(28, 36, 52, 0.78)"
            : "linear-gradient(180deg, rgba(255, 255, 255, 0.96) 0%, rgba(240, 245, 252, 0.86) 100%) rgba(255, 255, 255, 0.86)"
          : isDark
            ? "linear-gradient(180deg, rgba(255, 255, 255, 0.125) 0%, rgba(255, 255, 255, 0.055) 100%) #2e2e35"
            : "linear-gradient(180deg, rgba(255, 255, 255, 1) 0%, rgba(235, 238, 245, 0.96) 100%) #e7e7ec",
      "--morphz-segment-track": ambientGlass
        ? isDark
          ? "rgba(10, 14, 22, 0.62)"
          : "rgba(226, 232, 240, 0.72)"
        : isDark
          ? "rgba(255, 255, 255, 0.06)"
          : "rgba(24, 24, 27, 0.055)",
      "--morphz-segment-active": ambientGlass
        ? isDark
          ? "rgba(34, 44, 62, 0.82)"
          : "rgba(255, 255, 255, 0.94)"
        : isDark
          ? "rgba(255, 255, 255, 0.12)"
          : "#ffffff",
      "--morphz-ink": ink,
      "--morphz-ink-secondary": isDark ? "#b3b3bc" : "#4a4a52",
      "--morphz-ink-muted": muted,
      "--morphz-muted": muted,
      "--morphz-hairline": hairline,
      "--morphz-border": border,
      "--morphz-border-strong": borderStrong,
      "--morphz-control-border": controlBorder,
      "--morphz-accent": accent.primary,
      "--morphz-accent-strong": accent.strong,
      "--morphz-on-accent": accent.onAccent,
      "--morphz-accent-soft": accent.soft,
      "--morphz-accent-muted": accent.soft,
      "--morphz-accent-ring": accent.ring,
      "--morphz-success": isDark ? "#70d48c" : "#187d3d",
      "--morphz-success-soft": isDark
        ? "rgba(112, 212, 140, 0.16)"
        : "rgba(24, 125, 61, 0.11)",
      "--morphz-warning": isDark ? "#f0b86d" : "#8a4e16",
      "--morphz-warning-soft": isDark
        ? "rgba(240, 184, 109, 0.16)"
        : "rgba(138, 78, 22, 0.11)",
      "--morphz-danger": isDark ? "#f28b91" : "#b4232c",
      "--morphz-danger-soft": isDark
        ? "rgba(242, 139, 145, 0.16)"
        : "rgba(180, 35, 44, 0.1)",
      "--morphz-on-danger": isDark ? "#2e0d10" : "#ffffff",
      "--morphz-surface-dialog": solidSurfaces
        ? solidDialog
        : ambientGlass
          ? isDark
            ? "rgba(13, 18, 28, 0.76)"
            : "rgba(255, 255, 255, 0.86)"
          : isDark
            ? "rgba(34, 34, 39, 0.88)"
            : "rgba(255, 255, 255, 0.92)",
      "--morphz-surface-popover": solidSurfaces
        ? solidDialog
        : ambientGlass
          ? isDark
            ? "rgba(14, 19, 30, 0.76)"
            : "rgba(255, 255, 255, 0.84)"
          : isDark
            ? "rgba(34, 34, 39, 0.86)"
            : "rgba(255, 255, 255, 0.92)",
      "--morphz-popup-blur": solidSurfaces ? "none" : "blur(28px) saturate(1.8)",
      "--morphz-backdrop": isDark
        ? "rgba(0, 0, 0, 0.52)"
        : "rgba(15, 23, 42, 0.16)",
      "--morphz-elevation-small": isDark
        ? "0 1px 2px rgba(0, 0, 0, 0.24)"
        : "0 1px 2px rgba(0, 0, 0, 0.04)",
      "--morphz-elevation-popover": isDark
        ? "0 14px 36px -6px rgba(0, 0, 0, 0.56), 0 2px 8px rgba(0, 0, 0, 0.34)"
        : "0 14px 36px -6px rgba(15, 23, 42, 0.15), 0 2px 8px rgba(15, 23, 42, 0.07)",
      "--morphz-elevation-modal": isDark
        ? "0 32px 80px -14px rgba(0, 0, 0, 0.72), 0 4px 14px rgba(0, 0, 0, 0.4)"
        : "0 32px 80px -14px rgba(15, 23, 42, 0.24), 0 4px 14px rgba(15, 23, 42, 0.08)",
      "--morphz-glass-rim": solidSurfaces
        ? "none"
        : isDark
          ? "inset 0 1px 0 rgba(255, 255, 255, 0.11), inset 0 -0.5px 0 rgba(0, 0, 0, 0.45)"
          : "inset 0 1px 0 rgba(255, 255, 255, 0.88), inset 0 -0.5px 0 rgba(15, 23, 42, 0.06)",
      "--morphz-glass-specular-edge": solidSurfaces
        ? "none"
        : isDark
          ? "inset 0 1px 0 rgba(255, 255, 255, 0.13), inset 0 -1px 0 rgba(0, 0, 0, 0.24)"
          : "inset 0 1px 0 rgba(255, 255, 255, 0.96), inset 0 -1px 0 rgba(15, 23, 42, 0.045)",
    };
    for (const [key, value] of Object.entries(vars)) {
      root.style.setProperty(key, value);
    }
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
      el("loadingStage").hidden = true;
      showToast("请在 Morphz 桌面或网页中打开「共享」。", "error", 0);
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
            const reason = (msg.event && msg.event.reason) || "";
            if (
              reason === "channel_login_update" ||
              reason === "channel_login_sync"
            ) {
              if (state.startingWechat) {
                state.pendingWechatSync = true;
                return;
              }
              if (state.activeWechatLoginId) {
                void checkWechatLogin(state.activeWechatLoginId);
              }
              return;
            }
            if (
              domains.includes("sharing") ||
              domains.includes("channels") ||
              domains.includes("workspace")
            ) {
              void refreshAll();
              if (state.startingWechat) {
                state.pendingWechatSync = true;
              } else if (state.activeWechatLoginId) {
                void checkWechatLogin(state.activeWechatLoginId);
              }
            }
            return;
          }
          if (msg.type === "morphz-cognitive-ui/v1:toolbarAction") {
            if (msg.actionId === "invite") openInviteDialog();
            else if (msg.actionId === "refresh") void refreshAll({ notify: true });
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
              const messages = {
                forbidden: "没有权限执行该操作。",
                unavailable: "消息通道服务暂不可用，请确认服务已启动后重试。",
                not_found: "找不到对应成员或扫码会话，请重试。",
                conflict: "状态已变更，请刷新后重试。",
                busy: "操作正在处理中，请稍候重试。",
                invalid: "请求参数无效，请重试。",
              };
              entry.reject(new Error(messages[code] || "操作未能完成，请重试。"));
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
    loaded: false,
    members: [],
    invitations: [],
    availableChannels: [],
    filter: "all",
    selectedMemberId: null,
    editingProfile: false,
    mobileDetailOpen: false,
    activeWechatLoginId: null,
    activeWechatMemberId: null,
    startingWechat: false,
    pendingWechatSync: false,
    wechatChecking: false,
    wechatCheckQueued: false,
    submittingWechatVerify: false,
    lastInviteCode: "",
    lastInviteChannelLabel: "",
    confirmAction: null,
    toastTimer: null,
    copyTimer: null,
    lastFocusedBeforeInvite: null,
    lastFocusedBeforeConfirm: null,
    menuAnchorEl: null,
    quotaSavedMemberId: null,
    quotaSavedTimer: null,
    permissionSavedMemberId: null,
    permissionSavedTimer: null,
    submittingInvite: false,
    submittingConfirm: false,
  };

  function el(id) {
    return document.getElementById(id);
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function showToast(text, kind, durationMs) {
    const toast = el("toast");
    if (state.toastTimer) {
      clearTimeout(state.toastTimer);
      state.toastTimer = null;
    }
    if (!text) {
      toast.hidden = true;
      return;
    }
    toast.hidden = false;
    toast.className = "toast" + (kind ? " is-" + kind : "");
    toast.textContent = text;
    const ms = durationMs === undefined ? 2600 : durationMs;
    if (ms > 0) {
      state.toastTimer = setTimeout(() => {
        toast.hidden = true;
        state.toastTimer = null;
      }, ms);
    }
  }

  function avatarToneIndex(seed) {
    const str = String(seed || "m");
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      hash = (hash * 31 + str.charCodeAt(i)) | 0;
    }
    return Math.abs(hash) % 5;
  }

  function createAvatar(name, seed, size) {
    const span = document.createElement("span");
    const tone = avatarToneIndex(seed || name);
    span.className = "avatar avatar-" + (size || "sm") + " avatar-tone-" + tone;
    const text = String(name || "?").trim();
    span.textContent = text ? Array.from(text)[0].toUpperCase() : "?";
    span.setAttribute("aria-hidden", "true");
    return span;
  }

  function createSvg(pathMarkup, size, className) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(size || 14));
    svg.setAttribute("height", String(size || 14));
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.75");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    if (className) svg.setAttribute("class", className);
    svg.innerHTML = pathMarkup;
    return svg;
  }

  function createChannelIcon(channelName, size) {
    const paths = CHANNEL_SVG_PATHS[channelName] || CHANNEL_SVG_PATHS.any;
    return createSvg(paths, size || 14);
  }

  function activeChannelsOf(member) {
    return (member.channels || []).filter((c) => c.state !== "blocked");
  }

  function pendingInvitesOf(memberId) {
    return state.invitations.filter(
      (i) => i.memberId === memberId && i.status === "pending",
    );
  }

  // Truthful status derivation: never show green "使用中" when 0 channels are bound.
  function deriveMemberDisplayState(member) {
    if (member.status === "revoked") {
      return { key: "revoked", label: "已停止", tone: "muted" };
    }
    if (member.status === "paused") {
      return { key: "paused", label: "已暂停", tone: "muted" };
    }
    const activeChannels = activeChannelsOf(member);
    if (activeChannels.length > 0) {
      return { key: "active", label: "使用中", tone: "success" };
    }
    const pendingCount = Math.max(
      Number(member.pendingInvitationCount || 0),
      pendingInvitesOf(member.memberId).length,
    );
    if (pendingCount > 0) {
      return { key: "pending", label: "等待加入", tone: "warning" };
    }
    return { key: "unbound", label: "未连接", tone: "muted" };
  }

  function formatExpiry(iso) {
    if (!iso) return "24 小时内有效";
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return "24 小时内有效";
    const m = String(dt.getMonth() + 1).padStart(2, "0");
    const d = String(dt.getDate()).padStart(2, "0");
    const h = String(dt.getHours()).padStart(2, "0");
    const min = String(dt.getMinutes()).padStart(2, "0");
    return m + "月" + d + "日 " + h + ":" + min + " 前有效";
  }

  function filteredMembers() {
    if (state.filter === "pending") {
      return state.members.filter((m) => {
        const d = deriveMemberDisplayState(m);
        return d.key === "pending" || d.key === "unbound";
      });
    }
    if (state.filter === "inactive") {
      return state.members.filter(
        (m) => m.status === "paused" || m.status === "revoked",
      );
    }
    return state.members;
  }

  function ensureSelection() {
    const visible = filteredMembers();
    if (
      state.selectedMemberId &&
      visible.some((m) => m.memberId === state.selectedMemberId)
    ) {
      return;
    }
    if (
      state.selectedMemberId &&
      state.members.some((m) => m.memberId === state.selectedMemberId)
    ) {
      return;
    }
    state.selectedMemberId = visible[0]
      ? visible[0].memberId
      : state.members[0]
        ? state.members[0].memberId
        : null;
  }

  function renderFilterCounts() {
    const counts = {
      all: state.members.length,
      pending: state.members.filter((m) => {
        const d = deriveMemberDisplayState(m);
        return d.key === "pending" || d.key === "unbound";
      }).length,
      inactive: state.members.filter(
        (m) => m.status === "paused" || m.status === "revoked",
      ).length,
    };
    for (const tab of document.querySelectorAll(".filter-tab")) {
      const f = tab.dataset.filter;
      const active = f === state.filter;
      tab.classList.toggle("is-active", active);
      tab.setAttribute("aria-selected", active ? "true" : "false");
    }
    for (const countEl of document.querySelectorAll(".filter-count")) {
      const key = countEl.dataset.count;
      countEl.textContent = String(counts[key] ?? 0);
    }
  }

  function render() {
    el("loadingStage").hidden = true;
    const hasMembers = state.members.length > 0;
    el("emptyStage").hidden = hasMembers;
    el("workspace").hidden = !hasMembers;
    if (!hasMembers) {
      hideMemberActionMenu();
      return;
    }

    ensureSelection();
    renderFilterCounts();
    el("workspace").classList.toggle("is-detail-open", state.mobileDetailOpen);

    // Render left rail
    const list = el("memberList");
    clearChildren(list);
    const items = filteredMembers();
    el("railEmptyHint").hidden = items.length > 0;

    for (const member of items) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      const selected = member.memberId === state.selectedMemberId;
      const derived = deriveMemberDisplayState(member);
      btn.type = "button";
      btn.className = "member-row" + (selected ? " is-selected" : "");
      if (selected) btn.setAttribute("aria-current", "page");
      btn.dataset.memberId = member.memberId;

      btn.appendChild(createAvatar(member.displayName, member.memberId, "sm"));

      const copy = document.createElement("span");
      copy.className = "member-row-copy";
      const name = document.createElement("span");
      name.className = "member-row-name";
      name.textContent = member.displayName;
      const meta = document.createElement("span");
      meta.className = "member-row-meta";
      const metaParts = [];
      if (member.relationshipLabel) metaParts.push(member.relationshipLabel);
      metaParts.push(derived.label);
      meta.textContent = metaParts.join(" · ");
      copy.appendChild(name);
      copy.appendChild(meta);
      btn.appendChild(copy);

      const tail = document.createElement("span");
      tail.className = "member-row-tail";
      const channels = activeChannelsOf(member);
      if (channels.length > 0) {
        const glyph = document.createElement("span");
        glyph.className = "channel-glyph";
        glyph.title = CHANNEL_LABELS[channels[0].channel] || channels[0].channel;
        glyph.appendChild(createChannelIcon(channels[0].channel, 14));
        tail.appendChild(glyph);
      }
      const dot = document.createElement("span");
      dot.className =
        "status-dot" + (derived.tone !== "muted" ? " is-" + derived.tone : "");
      dot.setAttribute("aria-hidden", "true");
      tail.appendChild(dot);
      btn.appendChild(tail);

      btn.addEventListener("click", () => {
        state.selectedMemberId = member.memberId;
        state.editingProfile = false;
        state.mobileDetailOpen = true;
        hideMemberActionMenu();
        render();
      });

      li.appendChild(btn);
      list.appendChild(li);
    }

    renderDetailCanvas();
  }

  function renderDetailCanvas() {
    const canvas = el("detailCanvas");
    clearChildren(canvas);
    const member = state.members.find(
      (m) => m.memberId === state.selectedMemberId,
    );
    if (!member) return;

    const derived = deriveMemberDisplayState(member);
    const activeChannels = activeChannelsOf(member);
    const pendingInvs = pendingInvitesOf(member.memberId);

    // 1. Hero Header
    const hero = document.createElement("header");
    hero.className = "detail-hero";

    const lead = document.createElement("div");
    lead.className = "detail-hero-lead";
    lead.appendChild(createAvatar(member.displayName, member.memberId, "lg"));

    const copy = document.createElement("div");
    copy.className = "detail-hero-copy";
    const h2 = document.createElement("h2");
    h2.className = "detail-name";
    h2.textContent = member.displayName;
    copy.appendChild(h2);

    const subline = document.createElement("div");
    subline.className = "detail-subline";
    if (member.relationshipLabel) {
      const rel = document.createElement("span");
      rel.textContent = member.relationshipLabel;
      subline.appendChild(rel);
    }
    const pill = document.createElement("span");
    pill.className =
      "status-pill" + (derived.tone !== "muted" ? " is-" + derived.tone : "");
    const dot = document.createElement("span");
    dot.className =
      "status-dot" + (derived.tone !== "muted" ? " is-" + derived.tone : "");
    pill.appendChild(dot);
    pill.appendChild(document.createTextNode(derived.label));
    subline.appendChild(pill);
    copy.appendChild(subline);
    lead.appendChild(copy);
    hero.appendChild(lead);

    if (member.status !== "revoked") {
      const actions = document.createElement("div");
      actions.className = "detail-hero-actions";

      const pauseBtn = document.createElement("button");
      pauseBtn.type = "button";
      pauseBtn.className = "btn btn-secondary btn-sm";
      pauseBtn.textContent = member.status === "active" ? "暂停" : "恢复";
      pauseBtn.addEventListener("click", () => void togglePause(member, pauseBtn));
      actions.appendChild(pauseBtn);

      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "btn btn-ghost btn-icon-sm";
      moreBtn.setAttribute("aria-label", "更多成员操作");
      moreBtn.setAttribute("aria-haspopup", "menu");
      moreBtn.appendChild(
        createSvg(
          '<circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
          16,
        ),
      );
      moreBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggleMemberActionMenu(moreBtn);
      });
      actions.appendChild(moreBtn);

      hero.appendChild(actions);
    } else {
      const actions = document.createElement("div");
      actions.className = "detail-hero-actions";

      const deleteBtn = document.createElement("button");
      deleteBtn.type = "button";
      deleteBtn.className = "btn btn-secondary btn-sm btn-danger-ghost";
      deleteBtn.textContent = "删除成员";
      deleteBtn.addEventListener("click", () => promptDeleteMember(member));
      actions.appendChild(deleteBtn);

      hero.appendChild(actions);
    }

    canvas.appendChild(hero);

    // Inline profile editor
    if (state.editingProfile && member.status !== "revoked") {
      canvas.appendChild(renderProfileEditor(member));
    }

    if (member.status === "revoked") {
      const banner = document.createElement("div");
      banner.className = "revoked-banner";
      banner.textContent =
        "已停止与「" + member.displayName + "」的共享，对方无法再通过原有方式与智能体对话。";
      canvas.appendChild(banner);
    }

    // 2. Connection Methods
    const channelSection = document.createElement("section");
    channelSection.className = "detail-section";
    const chHead = document.createElement("div");
    chHead.className = "section-head";
    const chTitle = document.createElement("h3");
    chTitle.className = "section-title";
    chTitle.textContent = "连接方式";
    chHead.appendChild(chTitle);
    if (member.status !== "revoked" && activeChannels.length > 0) {
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "btn btn-ghost btn-sm";
      addBtn.appendChild(
        createSvg('<path d="M12 5v14"/><path d="M5 12h14"/>', 13),
      );
      addBtn.appendChild(document.createTextNode("添加新方式"));
      addBtn.addEventListener("click", () => openInviteDialog(member.memberId));
      chHead.appendChild(addBtn);
    }
    channelSection.appendChild(chHead);

    if (activeChannels.length > 0) {
      const rows = document.createElement("div");
      rows.className = "section-list";
      for (const ch of activeChannels) {
        const row = document.createElement("div");
        row.className = "item-row";
        const rLead = document.createElement("div");
        rLead.className = "item-row-lead";
        const badge = document.createElement("span");
        badge.className = "item-icon-badge";
        badge.appendChild(createChannelIcon(ch.channel, 16));
        rLead.appendChild(badge);
        const rCopy = document.createElement("div");
        rCopy.className = "item-row-copy";
        const rTitle = document.createElement("span");
        rTitle.className = "item-row-title";
        rTitle.textContent = CHANNEL_LABELS[ch.channel] || ch.channel;
        const rSub = document.createElement("span");
        rSub.className = "item-row-sub";
        rSub.textContent = ch.peerName || ch.displayName || "已连接";
        rCopy.appendChild(rTitle);
        rCopy.appendChild(rSub);
        rLead.appendChild(rCopy);
        row.appendChild(rLead);

        if (member.status !== "revoked") {
          const unbindBtn = document.createElement("button");
          unbindBtn.type = "button";
          unbindBtn.className = "btn btn-ghost btn-sm btn-danger-ghost";
          unbindBtn.textContent = "解绑";
          unbindBtn.addEventListener("click", () =>
            openConfirmDialog({
              title: "解绑连接方式",
              description:
                "解绑后，「" +
                member.displayName +
                "」将无法继续通过该" +
                (CHANNEL_LABELS[ch.channel] || ch.channel) +
                "连接与智能体对话。",
              confirmText: "解绑",
              onConfirm: async () => {
                await capabilityCall("channels:bind", "channels.unbind", {
                  memberId: member.memberId,
                  bindingId: ch.bindingId,
                });
                showToast("已解绑连接方式", "success");
                await refreshAll();
              },
            }),
          );
          row.appendChild(unbindBtn);
        }
        rows.appendChild(row);
      }
      channelSection.appendChild(rows);
    } else if (member.status !== "revoked") {
      const callout = document.createElement("div");
      callout.className = "empty-channel-callout";
      const txt = document.createElement("p");
      txt.className = "empty-channel-text";
      txt.textContent =
        pendingInvs.length > 0
          ? "已发送邀请，等待对方扫码或发送邀请码完成连接。"
          : "尚未连接任何聊天方式。";
      callout.appendChild(txt);
      const btns = document.createElement("div");
      btns.className = "empty-channel-actions";
      const wxBtn = document.createElement("button");
      wxBtn.type = "button";
      wxBtn.className = "btn btn-secondary btn-sm";
      wxBtn.textContent = "微信扫码绑定";
      wxBtn.addEventListener("click", () =>
        openInviteDialog(member.memberId, "wechat"),
      );
      const botBtn = document.createElement("button");
      botBtn.type = "button";
      botBtn.className = "btn btn-secondary btn-sm";
      botBtn.textContent = "生成邀请码";
      botBtn.addEventListener("click", () =>
        openInviteDialog(member.memberId, "bot"),
      );
      btns.appendChild(wxBtn);
      btns.appendChild(botBtn);
      callout.appendChild(btns);
      channelSection.appendChild(callout);
    } else {
      const hint = document.createElement("p");
      hint.className = "field-hint";
      hint.textContent = "当前没有已连接的聊天方式。";
      channelSection.appendChild(hint);
    }
    canvas.appendChild(channelSection);

    // 3. Pending Invitations (only when present)
    if (pendingInvs.length > 0) {
      const invSection = document.createElement("section");
      invSection.className = "detail-section";
      const ih = document.createElement("h3");
      ih.className = "section-title";
      ih.textContent = "待加入邀请";
      invSection.appendChild(ih);

      const rows = document.createElement("div");
      rows.className = "section-list";
      for (const inv of pendingInvs) {
        const row = document.createElement("div");
        row.className = "item-row";
        const rLead = document.createElement("div");
        rLead.className = "item-row-lead";
        const badge = document.createElement("span");
        badge.className = "item-icon-badge";
        badge.appendChild(createChannelIcon(inv.channel, 16));
        rLead.appendChild(badge);
        const rCopy = document.createElement("div");
        rCopy.className = "item-row-copy";
        const rTitle = document.createElement("span");
        rTitle.className = "item-row-title";
        rTitle.textContent =
          (CHANNEL_LABELS[inv.channel] || inv.channel) +
          (inv.codeHint ? " · " + inv.codeHint : "");
        const rSub = document.createElement("span");
        rSub.className = "item-row-sub";
        rSub.textContent = formatExpiry(inv.expiresAt);
        rCopy.appendChild(rTitle);
        rCopy.appendChild(rSub);
        rLead.appendChild(rCopy);
        row.appendChild(rLead);

        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "btn btn-ghost btn-sm btn-danger-ghost";
        cancelBtn.textContent = "撤回邀请";
        cancelBtn.addEventListener("click", () =>
          openConfirmDialog({
            title: "撤回邀请",
            description: "撤回后，对方将无法再使用这条邀请加入。",
            confirmText: "撤回邀请",
            onConfirm: async () => {
              await capabilityCall("sharing:manage", "invitations.revoke", {
                invitationId: inv.invitationId,
              });
              showToast("已撤回邀请", "success");
              await refreshAll();
            },
          }),
        );
        row.appendChild(cancelBtn);
        rows.appendChild(row);
      }
      invSection.appendChild(rows);
      canvas.appendChild(invSection);
    }

    // 4. Capability Permissions
    canvas.appendChild(renderPermissionsSection(member));

    // 5. Usage Quota
    canvas.appendChild(renderQuotaSection(member));

    // 6. Privacy Boundary Note
    const privacy = document.createElement("div");
    privacy.className = "privacy-note";
    privacy.appendChild(
      createSvg(
        '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
        15,
      ),
    );
    const pText = document.createElement("span");
    pText.textContent =
      "与你共享同一个智能体的记忆与理解；双方的私聊记录、你的项目资料与认知图谱彼此不可见。";
    privacy.appendChild(pText);
    canvas.appendChild(privacy);
  }

  function renderProfileEditor(member) {
    const form = document.createElement("div");
    form.className = "profile-edit-form";
    form.setAttribute("role", "form");

    const grid = document.createElement("div");
    grid.className = "profile-edit-grid";

    const nameField = document.createElement("div");
    nameField.className = "field";
    const nameLabel = document.createElement("label");
    nameLabel.className = "field-label";
    nameLabel.htmlFor = "editDisplayName";
    nameLabel.textContent = "称呼";
    const nameInput = document.createElement("input");
    nameInput.id = "editDisplayName";
    nameInput.className = "field-control";
    nameInput.type = "text";
    nameInput.maxLength = 120;
    nameInput.value = member.displayName;
    nameField.appendChild(nameLabel);
    nameField.appendChild(nameInput);

    const relField = document.createElement("div");
    relField.className = "field";
    const relLabel = document.createElement("label");
    relLabel.className = "field-label";
    relLabel.htmlFor = "editRelationship";
    relLabel.textContent = "关系标签";
    const relInput = document.createElement("input");
    relInput.id = "editRelationship";
    relInput.className = "field-control";
    relInput.type = "text";
    relInput.maxLength = 60;
    relInput.value = member.relationshipLabel || "";
    relInput.placeholder = "可选";
    relField.appendChild(relLabel);
    relField.appendChild(relInput);

    grid.appendChild(nameField);
    grid.appendChild(relField);
    form.appendChild(grid);

    const foot = document.createElement("div");
    foot.className = "profile-edit-foot";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn btn-secondary btn-sm";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => {
      state.editingProfile = false;
      renderDetailCanvas();
    });
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "btn btn-primary btn-sm";
    saveBtn.textContent = "保存";
    foot.appendChild(cancelBtn);
    foot.appendChild(saveBtn);
    form.appendChild(foot);

    async function saveProfile() {
      const nextName = nameInput.value.trim();
      if (!nextName) {
        showToast("请填写称呼", "error");
        nameInput.focus();
        return;
      }
      saveBtn.disabled = true;
      try {
        await capabilityCall("sharing:manage", "members.update", {
          memberId: member.memberId,
          displayName: nextName,
          relationshipLabel: relInput.value.trim() || null,
          quota: member.quota || null,
          expectedRevision: member.revision,
        });
        state.editingProfile = false;
        showToast("已更新备注", "success");
        await refreshAll();
      } catch (err) {
        showToast(err instanceof Error ? err.message : "保存失败", "error");
        saveBtn.disabled = false;
      }
    }

    saveBtn.addEventListener("click", () => void saveProfile());
    form.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        state.editingProfile = false;
        renderDetailCanvas();
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        void saveProfile();
      }
    });

    queueMicrotask(() => nameInput.focus());
    return form;
  }

  function renderPermissionsSection(member) {
    const section = document.createElement("section");
    section.className = "detail-section";
    const title = document.createElement("h3");
    title.className = "section-title";
    title.textContent = "能力权限";
    section.appendChild(title);

    const panel = document.createElement("div");
    panel.className = "quota-panel";

    const row = document.createElement("div");
    row.className = "permission-row";

    const copy = document.createElement("div");
    copy.className = "permission-copy";
    const label = document.createElement("span");
    label.id = "permWebSearchLabel";
    label.className = "permission-title";
    label.textContent = "公网搜索";
    const hint = document.createElement("span");
    hint.className = "permission-hint";
    hint.textContent = "允许对话时搜索公开网页信息";
    copy.appendChild(label);
    copy.appendChild(hint);
    row.appendChild(copy);

    const allowed =
      !member.permissions || member.permissions.allowWebSearch !== false;

    const control = document.createElement("div");
    control.className = "permission-control";

    const savedText = document.createElement("span");
    savedText.className = "save-feedback";
    savedText.textContent = "已保存";
    savedText.hidden = state.permissionSavedMemberId !== member.memberId;
    control.appendChild(savedText);

    if (member.status !== "revoked") {
      const switchBtn = document.createElement("button");
      switchBtn.type = "button";
      switchBtn.id = "permWebSearchSwitch";
      switchBtn.className = "studio-switch";
      switchBtn.setAttribute("role", "switch");
      switchBtn.setAttribute("aria-labelledby", "permWebSearchLabel");
      switchBtn.setAttribute("aria-checked", allowed ? "true" : "false");
      const thumb = document.createElement("span");
      thumb.className = "studio-switch-thumb";
      switchBtn.appendChild(thumb);

      const toggleWebSearch = async () => {
        if (switchBtn.disabled) return;
        const nextAllowed = !allowed;
        switchBtn.disabled = true;
        switchBtn.setAttribute("aria-checked", nextAllowed ? "true" : "false");
        try {
          await capabilityCall("sharing:manage", "members.update", {
            memberId: member.memberId,
            permissions: { allowWebSearch: nextAllowed },
            expectedRevision: member.revision,
          });
          state.permissionSavedMemberId = member.memberId;
          if (state.permissionSavedTimer) {
            clearTimeout(state.permissionSavedTimer);
          }
          state.permissionSavedTimer = setTimeout(() => {
            state.permissionSavedMemberId = null;
            savedText.hidden = true;
          }, 2200);
          await refreshAll();
        } catch (err) {
          switchBtn.setAttribute("aria-checked", allowed ? "true" : "false");
          switchBtn.disabled = false;
          showToast(err instanceof Error ? err.message : "保存权限失败", "error");
        }
      };

      switchBtn.addEventListener("click", () => void toggleWebSearch());
      label.style.cursor = "pointer";
      label.addEventListener("click", () => switchBtn.click());
      control.appendChild(switchBtn);
    } else {
      const statusPill = document.createElement("span");
      statusPill.className = "status-pill";
      statusPill.textContent = allowed ? "已开启" : "已关闭";
      control.appendChild(statusPill);
    }

    row.appendChild(control);
    panel.appendChild(row);
    section.appendChild(panel);
    return section;
  }

  function renderQuotaSection(member) {
    const section = document.createElement("section");
    section.className = "detail-section";
    const title = document.createElement("h3");
    title.className = "section-title";
    title.textContent = "使用额度";
    section.appendChild(title);

    const panel = document.createElement("div");
    panel.className = "quota-panel";

    const usage = member.usage || {
      dailyMessages: 0,
      monthlyMessages: 0,
      dailyLimit: null,
      monthlyLimit: null,
    };
    const origDaily =
      member.quota &&
      member.quota.dailyMessages !== null &&
      member.quota.dailyMessages !== undefined
        ? Number(member.quota.dailyMessages)
        : null;
    const origMonthly =
      member.quota &&
      member.quota.monthlyMessages !== null &&
      member.quota.monthlyMessages !== undefined
        ? Number(member.quota.monthlyMessages)
        : null;
    const origLimited = origDaily !== null || origMonthly !== null;

    let draftLimited = origLimited;
    let draftDaily = origDaily !== null ? String(origDaily) : "30";
    let draftMonthly = origMonthly !== null ? String(origMonthly) : "";

    const topRow = document.createElement("div");
    topRow.className = "quota-top-row";
    const usageText = document.createElement("span");
    usageText.className = "quota-usage-text";
    usageText.textContent =
      origDaily !== null
        ? "今日已对话 " + usage.dailyMessages + " / " + origDaily + " 次"
        : "今日已对话 " + usage.dailyMessages + " 次";
    topRow.appendChild(usageText);

    if (member.status !== "revoked") {
      const switchWrap = document.createElement("div");
      switchWrap.className = "switch-label";
      const switchLabel = document.createElement("span");
      switchLabel.id = "quotaSwitchLabel";
      switchLabel.textContent = "限制每日次数";
      const switchBtn = document.createElement("button");
      switchBtn.type = "button";
      switchBtn.className = "studio-switch";
      switchBtn.setAttribute("role", "switch");
      switchBtn.setAttribute("aria-labelledby", "quotaSwitchLabel");
      switchBtn.setAttribute("aria-checked", draftLimited ? "true" : "false");
      const thumb = document.createElement("span");
      thumb.className = "studio-switch-thumb";
      switchBtn.appendChild(thumb);
      switchWrap.appendChild(switchLabel);
      switchWrap.appendChild(switchBtn);
      topRow.appendChild(switchWrap);
      panel.appendChild(topRow);

      const controls = document.createElement("div");
      controls.className = "quota-controls";
      controls.hidden = !draftLimited;

      const presets = document.createElement("div");
      presets.className = "chip-row";
      const presetDefs = [
        { label: "不限", daily: null },
        { label: "30 次/天", daily: 30 },
        { label: "100 次/天", daily: 100 },
      ];
      const presetButtons = [];

      const inputs = document.createElement("div");
      inputs.className = "quota-inputs";

      const dailyField = document.createElement("div");
      dailyField.className = "field";
      const dailyLabel = document.createElement("label");
      dailyLabel.className = "field-label";
      dailyLabel.htmlFor = "quotaDailyInput";
      dailyLabel.textContent = "每日上限";
      const dailyInput = document.createElement("input");
      dailyInput.id = "quotaDailyInput";
      dailyInput.className = "field-control";
      dailyInput.type = "number";
      dailyInput.min = "1";
      dailyInput.max = "100000";
      dailyInput.value = draftDaily;
      dailyField.appendChild(dailyLabel);
      dailyField.appendChild(dailyInput);

      const monthlyField = document.createElement("div");
      monthlyField.className = "field";
      const monthlyLabel = document.createElement("label");
      monthlyLabel.className = "field-label";
      monthlyLabel.htmlFor = "quotaMonthlyInput";
      monthlyLabel.textContent = "每月上限（可选）";
      const monthlyInput = document.createElement("input");
      monthlyInput.id = "quotaMonthlyInput";
      monthlyInput.className = "field-control";
      monthlyInput.type = "number";
      monthlyInput.min = "1";
      monthlyInput.max = "1000000";
      monthlyInput.value = draftMonthly;
      monthlyInput.placeholder = "不限";
      monthlyField.appendChild(monthlyLabel);
      monthlyField.appendChild(monthlyInput);

      inputs.appendChild(dailyField);
      inputs.appendChild(monthlyField);

      const saveRow = document.createElement("div");
      saveRow.className = "quota-save-row";
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "btn btn-primary btn-sm";
      saveBtn.textContent = "保存额度";
      saveBtn.hidden = true;
      const savedText = document.createElement("span");
      savedText.className = "save-feedback";
      savedText.textContent = "已保存";
      savedText.hidden = state.quotaSavedMemberId !== member.memberId;
      saveRow.appendChild(saveBtn);
      saveRow.appendChild(savedText);

      function isDirty() {
        if (draftLimited !== origLimited) return true;
        if (!draftLimited) return false;
        const curDaily = dailyInput.value.trim() ? Number(dailyInput.value) : null;
        const curMonthly = monthlyInput.value.trim()
          ? Number(monthlyInput.value)
          : null;
        return curDaily !== origDaily || curMonthly !== origMonthly;
      }

      function syncQuotaUi() {
        switchBtn.setAttribute("aria-checked", draftLimited ? "true" : "false");
        controls.hidden = !draftLimited;
        const curDaily = dailyInput.value.trim() ? Number(dailyInput.value) : null;
        for (const item of presetButtons) {
          const matched =
            item.def.daily === null
              ? !draftLimited
              : draftLimited && curDaily === item.def.daily;
          item.btn.classList.toggle("is-active", matched);
        }
        const dirty = isDirty();
        saveBtn.hidden = !dirty;
        if (dirty) savedText.hidden = true;
        saveRow.hidden = !dirty && savedText.hidden;
      }

      for (const def of presetDefs) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "preset-chip";
        b.textContent = def.label;
        b.addEventListener("click", () => {
          if (def.daily === null) {
            draftLimited = false;
          } else {
            draftLimited = true;
            draftDaily = String(def.daily);
            dailyInput.value = draftDaily;
          }
          syncQuotaUi();
        });
        presetButtons.push({ def, btn: b });
        presets.appendChild(b);
      }

      switchBtn.addEventListener("click", () => {
        draftLimited = !draftLimited;
        if (draftLimited && !dailyInput.value.trim()) {
          dailyInput.value = "30";
        }
        syncQuotaUi();
      });
      switchLabel.style.cursor = "pointer";
      switchLabel.addEventListener("click", () => switchBtn.click());

      dailyInput.addEventListener("input", syncQuotaUi);
      monthlyInput.addEventListener("input", syncQuotaUi);

      saveBtn.addEventListener("click", async () => {
        const parsedDaily = dailyInput.value.trim()
          ? Math.floor(Number(dailyInput.value))
          : null;
        const parsedMonthly = monthlyInput.value.trim()
          ? Math.floor(Number(monthlyInput.value))
          : null;
        if (draftLimited && parsedDaily !== null && parsedDaily < 1) {
          showToast("每日上限需为正整数", "error");
          return;
        }
        if (draftLimited && parsedMonthly !== null && parsedMonthly < 1) {
          showToast("每月上限需为正整数", "error");
          return;
        }
        saveBtn.disabled = true;
        try {
          await capabilityCall("sharing:manage", "members.update", {
            memberId: member.memberId,
            displayName: member.displayName,
            relationshipLabel: member.relationshipLabel || null,
            quota: draftLimited
              ? { dailyMessages: parsedDaily, monthlyMessages: parsedMonthly }
              : null,
            expectedRevision: member.revision,
          });
          state.quotaSavedMemberId = member.memberId;
          if (state.quotaSavedTimer) clearTimeout(state.quotaSavedTimer);
          state.quotaSavedTimer = setTimeout(() => {
            state.quotaSavedMemberId = null;
            savedText.hidden = true;
            saveRow.hidden = !isDirty();
          }, 2200);
          await refreshAll();
        } catch (err) {
          showToast(err instanceof Error ? err.message : "保存额度失败", "error");
          saveBtn.disabled = false;
        }
      });

      controls.appendChild(presets);
      controls.appendChild(inputs);
      panel.appendChild(controls);
      panel.appendChild(saveRow);
      syncQuotaUi();
    } else {
      panel.appendChild(topRow);
    }

    section.appendChild(panel);
    return section;
  }

  // ---- Member Action Menu ----
  function toggleMemberActionMenu(anchor) {
    const menu = el("memberActionMenu");
    if (!menu.hidden && state.menuAnchorEl === anchor) {
      hideMemberActionMenu();
      return;
    }
    state.menuAnchorEl = anchor;
    const rect = anchor.getBoundingClientRect();
    menu.style.top = Math.round(rect.bottom + 6) + "px";
    menu.style.right =
      Math.max(8, Math.round(window.innerWidth - rect.right)) + "px";
    menu.style.left = "auto";
    menu.hidden = false;
  }

  function hideMemberActionMenu() {
    el("memberActionMenu").hidden = true;
    state.menuAnchorEl = null;
  }

  // ---- Data Loading ----
  async function refreshAll(options) {
    try {
      const [membersPage, invRes, chRes] = await Promise.all([
        capabilityCall("sharing:manage", "members.list", { limit: 50 }),
        capabilityCall("sharing:manage", "invitations.list", { limit: 50 }),
        capabilityCall("channels:bind", "channels.available", {}),
      ]);
      state.loaded = true;
      state.members = (membersPage && membersPage.members) || [];
      state.invitations = (invRes && invRes.invitations) || [];
      state.availableChannels = (chRes && chRes.channels) || [];
      render();
      if (options && options.notify) {
        showToast("已刷新", "success", 1400);
      }
    } catch (err) {
      el("loadingStage").hidden = true;
      showToast(err instanceof Error ? err.message : "加载失败，请重试", "error");
    }
  }

  async function togglePause(member, triggerBtn) {
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      const action =
        member.status === "active" ? "members.pause" : "members.resume";
      await capabilityCall("sharing:manage", action, {
        memberId: member.memberId,
      });
      showToast(
        member.status === "active"
          ? "已暂停「" + member.displayName + "」"
          : "已恢复「" + member.displayName + "」",
        "success",
      );
      await refreshAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "状态更新失败", "error");
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  // ---- Invite Dialog ----
  function setInviteError(text) {
    const box = el("inviteError");
    if (!text) {
      box.hidden = true;
      box.textContent = "";
      return;
    }
    box.hidden = false;
    box.textContent = text;
  }

  function syncInviteChannelUi() {
    const selected = document.querySelector('input[name="channelKind"]:checked');
    const isBot = selected && selected.value === "bot";
    for (const option of document.querySelectorAll(".segment-option")) {
      const radio = option.querySelector('input[type="radio"]');
      option.classList.toggle("is-selected", Boolean(radio && radio.checked));
    }
    el("botPickerField").hidden = !isBot;
    el("channelKindDesc").textContent = isBot
      ? "通过已接入的飞书、钉钉、企业微信、Telegram 或 Discord 绑定。"
      : "为对方接入独立的微信连接，不影响你自己的微信。";
    const bots = state.availableChannels.filter((c) => c.supportsInviteCode);
    const select = el("selectBotAccount");
    clearChildren(select);
    for (const bot of bots) {
      const opt = document.createElement("option");
      opt.value = bot.accountId;
      opt.dataset.channel = bot.channel;
      opt.textContent =
        (CHANNEL_LABELS[bot.channel] || bot.channel) + " · " + bot.displayName;
      select.appendChild(opt);
    }
    el("botEmptyHint").hidden = bots.length > 0;
  }

  function syncRelationshipChips() {
    const val = el("inputRelationship").value.trim();
    for (const chip of document.querySelectorAll(".preset-chip[data-rel]")) {
      chip.classList.toggle("is-active", chip.dataset.rel === val);
    }
  }

  function openInviteDialog(preselectMemberId, preselectChannel) {
    hideMemberActionMenu();
    state.lastFocusedBeforeInvite = document.activeElement;
    setInviteError("");
    el("copyFeedback").hidden = true;
    el("btnCopyCode").textContent = "复制邀请说明";
    el("inviteForm").hidden = false;
    el("inviteStepWechat").hidden = true;
    el("inviteStepCode").hidden = true;
    el("btnRetryWechat").hidden = true;
    el("btnSubmitInvite").disabled = false;
    el("btnSubmitInvite").textContent = "继续";
    el("inputDisplayName").value = "";
    el("inputRelationship").value = "";
    syncRelationshipChips();

    const activeMembers = state.members.filter((m) => m.status !== "revoked");
    const modeSelect = el("inviteModeSelect");
    clearChildren(modeSelect);
    const newOpt = document.createElement("option");
    newOpt.value = "__new__";
    newOpt.textContent = "新建共享成员";
    modeSelect.appendChild(newOpt);
    for (const m of activeMembers) {
      const opt = document.createElement("option");
      opt.value = m.memberId;
      opt.textContent =
        m.displayName + (m.relationshipLabel ? " · " + m.relationshipLabel : "");
      modeSelect.appendChild(opt);
    }
    modeSelect.value = preselectMemberId || "__new__";
    el("inviteTargetField").hidden = activeMembers.length === 0 && !preselectMemberId;
    el("newMemberFields").hidden = modeSelect.value !== "__new__";
    el("inviteTitle").textContent =
      modeSelect.value === "__new__" ? "邀请成员" : "添加连接方式";

    const kind = preselectChannel === "bot" ? "bot" : "wechat";
    const radio = document.querySelector(
      'input[name="channelKind"][value="' + kind + '"]',
    );
    if (radio) radio.checked = true;
    syncInviteChannelUi();

    const dlg = el("inviteDialog");
    if (!dlg.open) dlg.showModal();
    queueMicrotask(() => {
      if (modeSelect.value === "__new__") {
        el("inputDisplayName").focus();
      } else {
        el("btnSubmitInvite").focus();
      }
    });
  }

  function closeInviteDialog() {
    const dlg = el("inviteDialog");
    if (dlg.open) dlg.close();
  }

  function cleanupInviteState() {
    setInviteError("");
    if (state.copyTimer) {
      clearTimeout(state.copyTimer);
      state.copyTimer = null;
    }
    state.startingWechat = false;
    state.pendingWechatSync = false;
    state.wechatCheckQueued = false;
    state.submittingWechatVerify = false;
    if (state.activeWechatLoginId) {
      const id = state.activeWechatLoginId;
      state.activeWechatLoginId = null;
      state.activeWechatMemberId = null;
      void capabilityCall("channels:bind", "wechat.cancel", {
        loginId: id,
      }).catch(() => {});
    }
    if (
      state.lastFocusedBeforeInvite &&
      typeof state.lastFocusedBeforeInvite.focus === "function"
    ) {
      try {
        state.lastFocusedBeforeInvite.focus();
      } catch {
        /* ignore detached element */
      }
      state.lastFocusedBeforeInvite = null;
    }
  }

  function isTerminalWechatStatus(status) {
    return (
      status === "confirmed" ||
      status === "expired" ||
      status === "cancelled" ||
      status === "failed" ||
      status === "error"
    );
  }

  async function startWechatFlow(memberId) {
    setInviteError("");
    if (state.activeWechatLoginId) {
      const prevId = state.activeWechatLoginId;
      state.activeWechatLoginId = null;
      void capabilityCall("channels:bind", "wechat.cancel", {
        loginId: prevId,
      }).catch(() => {});
    }
    el("inviteForm").hidden = true;
    el("inviteStepWechat").hidden = false;
    el("inviteStepCode").hidden = true;
    el("btnRetryWechat").hidden = true;
    el("wechatVerifyBox").hidden = true;
    el("wechatVerifyInput").value = "";
    el("wechatStatusText").textContent = "正在生成专属二维码…";
    const qrBox = el("wechatQrBox");
    qrBox.classList.remove("is-error", "is-muted");
    qrBox.textContent = "等待生成…";
    state.activeWechatMemberId = memberId;
    state.startingWechat = true;
    state.pendingWechatSync = false;
    try {
      const snap = await capabilityCall("channels:bind", "wechat.start", {
        memberId,
      });
      state.startingWechat = false;
      state.activeWechatLoginId = snap.loginId;
      renderWechatSnap(snap);
      if (
        state.pendingWechatSync &&
        state.activeWechatLoginId === snap.loginId &&
        !isTerminalWechatStatus(snap.status)
      ) {
        state.pendingWechatSync = false;
        void checkWechatLogin(snap.loginId);
      }
    } catch (err) {
      state.startingWechat = false;
      state.pendingWechatSync = false;
      state.activeWechatLoginId = null;
      el("wechatStatusText").textContent =
        err instanceof Error ? err.message : "启动微信扫码失败";
      qrBox.classList.remove("is-muted");
      qrBox.classList.add("is-error");
      clearChildren(qrBox);
      qrBox.textContent = "二维码生成失败";
      el("btnRetryWechat").hidden = false;
    }
  }

  function renderWechatSnap(snap) {
    const statusMap = {
      starting: "正在生成专属二维码…",
      qr_ready: "等待对方扫码",
      scanned: snap.hint || "已扫码，请在手机上确认",
      verify_code_required: snap.retry
        ? "验证码有误，请重新输入手机上显示的验证码"
        : "请输入手机上显示的安全验证码",
      confirmed: "已成功连接微信",
      expired: "二维码已过期，请重新生成",
      cancelled: "已取消扫码",
      failed: snap.message || "微信扫码失败，请重试",
      error: snap.message || "微信扫码失败，请重试",
    };
    el("wechatStatusText").textContent = statusMap[snap.status] || snap.status;
    const verifyBox = el("wechatVerifyBox");
    const needsVerify = snap.status === "verify_code_required";
    verifyBox.hidden = !needsVerify;
    if (needsVerify) {
      queueMicrotask(() => el("wechatVerifyInput").focus());
    }
    const qrImageSrc =
      snap.qrSvgDataUrl ||
      (snap.qrUrl && snap.qrUrl.startsWith("data:image/") ? snap.qrUrl : null);
    const qrBox = el("wechatQrBox");
    const hadQrImage = Boolean(qrBox.querySelector("img.qr-image"));
    if (snap.status === "failed" || snap.status === "error") {
      state.activeWechatLoginId = null;
      qrBox.classList.remove("is-muted");
      qrBox.classList.add("is-error");
      clearChildren(qrBox);
      qrBox.textContent = hadQrImage ? "绑定未完成" : "二维码生成失败";
      el("btnRetryWechat").hidden = false;
    } else if (snap.status === "expired") {
      state.activeWechatLoginId = null;
      qrBox.classList.remove("is-error");
      qrBox.classList.add("is-muted");
      clearChildren(qrBox);
      qrBox.textContent = "二维码已过期";
      el("btnRetryWechat").hidden = false;
    } else if (qrImageSrc) {
      qrBox.classList.remove("is-error", "is-muted");
      clearChildren(qrBox);
      const img = document.createElement("img");
      img.className = "qr-image";
      img.alt = "受邀人微信扫码二维码";
      img.src = qrImageSrc;
      qrBox.appendChild(img);
    } else if (snap.qrUrl) {
      qrBox.classList.remove("is-error", "is-muted");
      clearChildren(qrBox);
      qrBox.textContent = snap.qrUrl;
    } else if (snap.status === "starting") {
      qrBox.classList.remove("is-error", "is-muted");
      clearChildren(qrBox);
      qrBox.textContent = "正在获取二维码…";
    }
    if (snap.status === "confirmed") {
      state.activeWechatLoginId = null;
      el("btnRetryWechat").hidden = true;
      verifyBox.hidden = true;
      showToast("已成功连接微信", "success");
      setTimeout(() => {
        closeInviteDialog();
        void refreshAll();
      }, 600);
    }
  }

  async function checkWechatLogin(loginId) {
    if (state.wechatChecking) {
      state.wechatCheckQueued = true;
      return;
    }
    state.wechatChecking = true;
    try {
      const snap = await capabilityCall("channels:bind", "wechat.get", {
        loginId,
      });
      if (state.activeWechatLoginId !== loginId) return;
      renderWechatSnap(snap);
    } catch {
      /* ignore transient lookup errors */
    } finally {
      state.wechatChecking = false;
      if (state.wechatCheckQueued) {
        state.wechatCheckQueued = false;
        if (state.activeWechatLoginId) {
          void checkWechatLogin(state.activeWechatLoginId);
        }
      }
    }
  }

  async function submitWechatVerifyCode() {
    if (state.submittingWechatVerify || !state.activeWechatLoginId) return;
    const input = el("wechatVerifyInput");
    const code = input.value.trim();
    if (!code) {
      el("wechatStatusText").textContent = "请先输入手机上显示的验证码";
      input.focus();
      return;
    }
    const loginId = state.activeWechatLoginId;
    const btn = el("btnSubmitWechatVerify");
    state.submittingWechatVerify = true;
    btn.disabled = true;
    try {
      const snap = await capabilityCall("channels:bind", "wechat.verify", {
        loginId,
        code,
      });
      input.value = "";
      if (state.activeWechatLoginId === loginId) {
        renderWechatSnap(snap);
      }
    } catch (err) {
      el("wechatStatusText").textContent =
        err instanceof Error ? err.message : "提交验证码失败，请重试";
    } finally {
      state.submittingWechatVerify = false;
      btn.disabled = false;
    }
  }

  async function submitInviteForm() {
    if (state.submittingInvite) return;
    setInviteError("");
    const submitBtn = el("btnSubmitInvite");
    let memberId = el("inviteModeSelect").value;
    const selected = document.querySelector('input[name="channelKind"]:checked');
    const isBot = selected && selected.value === "bot";

    if (memberId === "__new__" && !el("inputDisplayName").value.trim()) {
      setInviteError("请先填写受邀人的称呼。");
      el("inputDisplayName").focus();
      return;
    }
    if (isBot && !el("selectBotAccount").value) {
      setInviteError("当前没有可用的机器人连接。");
      return;
    }

    state.submittingInvite = true;
    submitBtn.disabled = true;
    submitBtn.textContent = "处理中…";
    try {
      if (memberId === "__new__") {
        const created = await capabilityCall("sharing:manage", "members.create", {
          displayName: el("inputDisplayName").value.trim(),
          relationshipLabel: el("inputRelationship").value.trim() || null,
        });
        memberId = created.memberId;
        state.selectedMemberId = memberId;
      }

      if (!isBot) {
        await startWechatFlow(memberId);
        await refreshAll();
        return;
      }

      const botSelect = el("selectBotAccount");
      const accountId = botSelect.value;
      const opt = botSelect.selectedOptions[0];
      const channelKind = (opt && opt.dataset.channel) || "any";
      const createdInv = await capabilityCall(
        "sharing:manage",
        "invitations.create",
        {
          memberId,
          channel: channelKind,
          accountId,
        },
      );
      state.lastInviteCode = createdInv.claimCode;
      state.lastInviteChannelLabel = CHANNEL_LABELS[channelKind] || channelKind;
      const guide =
        "请打开" +
        state.lastInviteChannelLabel +
        "私聊对应机器人，发送这 6 位数字即可加入：" +
        state.lastInviteCode;
      el("generatedCodeText").textContent = createdInv.claimCode;
      el("generatedCodeExpire").textContent =
        state.lastInviteChannelLabel + " · " + formatExpiry(createdInv.expiresAt);
      el("inviteGuidePreview").value = guide;
      el("copyFeedback").hidden = true;
      el("btnCopyCode").textContent = "复制邀请说明";
      el("inviteForm").hidden = true;
      el("inviteStepWechat").hidden = true;
      el("inviteStepCode").hidden = false;
      await refreshAll();
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : "创建邀请失败。");
    } finally {
      state.submittingInvite = false;
      submitBtn.disabled = false;
      submitBtn.textContent = "继续";
    }
  }

  // ---- Confirm Dialog ----
  function openConfirmDialog(cfg) {
    hideMemberActionMenu();
    state.lastFocusedBeforeConfirm = document.activeElement;
    state.confirmAction = cfg.onConfirm;
    el("confirmTitle").textContent = cfg.title;
    el("confirmDesc").textContent = cfg.description;
    el("confirmError").hidden = true;
    el("btnSubmitConfirm").textContent = cfg.confirmText || "确认";
    el("btnSubmitConfirm").disabled = false;
    const dlg = el("confirmDialog");
    if (!dlg.open) dlg.showModal();
  }

  function closeConfirmDialog() {
    const dlg = el("confirmDialog");
    if (dlg.open) dlg.close();
  }

  // ---- Static Event Bindings ----
  el("btnFallbackRefresh").addEventListener("click", () =>
    void refreshAll({ notify: true }),
  );
  el("btnFallbackInvite").addEventListener("click", () => openInviteDialog());
  el("btnEmptyInvite").addEventListener("click", () => openInviteDialog());
  el("btnMobileBack").addEventListener("click", () => {
    state.mobileDetailOpen = false;
    render();
  });

  for (const tab of document.querySelectorAll(".filter-tab")) {
    tab.addEventListener("click", () => {
      state.filter = tab.dataset.filter || "all";
      render();
    });
  }

  el("btnCloseInvite").addEventListener("click", closeInviteDialog);
  el("btnCancelInvite").addEventListener("click", closeInviteDialog);
  el("btnCancelWechat").addEventListener("click", closeInviteDialog);
  el("btnDoneCode").addEventListener("click", closeInviteDialog);
  el("inviteDialog").addEventListener("close", cleanupInviteState);
  el("inviteDialog").addEventListener("click", (ev) => {
    if (ev.target === el("inviteDialog")) closeInviteDialog();
  });
  el("btnSubmitInvite").addEventListener("click", () => {
    void submitInviteForm();
  });
  for (const inputId of ["inputDisplayName", "inputRelationship"]) {
    el(inputId).addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void submitInviteForm();
      }
    });
  }
  el("btnRetryWechat").addEventListener("click", () => {
    if (state.activeWechatMemberId) {
      void startWechatFlow(state.activeWechatMemberId);
    }
  });
  el("btnSubmitWechatVerify").addEventListener("click", () => {
    void submitWechatVerifyCode();
  });
  el("wechatVerifyInput").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      void submitWechatVerifyCode();
    }
  });
  el("btnCopyCode").addEventListener("click", async () => {
    const guide = el("inviteGuidePreview").value;
    const feedback = el("copyFeedback");
    const copyBtn = el("btnCopyCode");
    let copied = false;
    try {
      const res = await hostCall("copyText", { text: guide });
      copied = Boolean(res && res.copied);
    } catch {
      copied = false;
    }
    if (copied) {
      copyBtn.textContent = "✓ 已复制";
      feedback.hidden = true;
      if (state.copyTimer) clearTimeout(state.copyTimer);
      state.copyTimer = setTimeout(() => {
        copyBtn.textContent = "复制邀请说明";
      }, 1800);
    } else {
      const textarea = el("inviteGuidePreview");
      textarea.focus();
      textarea.select();
      feedback.textContent = "已选中邀请说明，请按 ⌘C 复制";
      feedback.hidden = false;
    }
  });
  el("inviteModeSelect").addEventListener("change", (ev) => {
    const isNew = ev.target.value === "__new__";
    el("newMemberFields").hidden = !isNew;
    el("inviteTitle").textContent = isNew ? "邀请成员" : "添加连接方式";
    setInviteError("");
  });
  el("inputRelationship").addEventListener("input", syncRelationshipChips);
  for (const chip of document.querySelectorAll(".preset-chip[data-rel]")) {
    chip.addEventListener("click", () => {
      const rel = chip.dataset.rel || "";
      const input = el("inputRelationship");
      input.value = input.value.trim() === rel ? "" : rel;
      syncRelationshipChips();
    });
  }
  for (const radio of document.querySelectorAll('input[name="channelKind"]')) {
    radio.addEventListener("change", syncInviteChannelUi);
  }

  el("btnCloseConfirm").addEventListener("click", closeConfirmDialog);
  el("btnCancelConfirm").addEventListener("click", closeConfirmDialog);
  el("confirmDialog").addEventListener("click", (ev) => {
    if (ev.target === el("confirmDialog")) closeConfirmDialog();
  });
  el("confirmDialog").addEventListener("close", () => {
    state.confirmAction = null;
    if (
      state.lastFocusedBeforeConfirm &&
      typeof state.lastFocusedBeforeConfirm.focus === "function"
    ) {
      try {
        state.lastFocusedBeforeConfirm.focus();
      } catch {
        /* ignore */
      }
      state.lastFocusedBeforeConfirm = null;
    }
  });
  el("btnSubmitConfirm").addEventListener("click", async () => {
    if (state.submittingConfirm || !state.confirmAction) return;
    state.submittingConfirm = true;
    const btn = el("btnSubmitConfirm");
    btn.disabled = true;
    el("confirmError").hidden = true;
    try {
      await state.confirmAction();
      closeConfirmDialog();
    } catch (err) {
      el("confirmError").textContent =
        err instanceof Error ? err.message : "操作失败，请重试。";
      el("confirmError").hidden = false;
      btn.disabled = false;
    } finally {
      state.submittingConfirm = false;
    }
  });

  // Member popover menu actions
  el("menuEditMember").addEventListener("click", () => {
    hideMemberActionMenu();
    state.editingProfile = true;
    renderDetailCanvas();
  });
  function promptDeleteMember(member) {
    openConfirmDialog({
      title: "删除成员",
      description:
        member.status === "revoked"
          ? "删除后将从列表中移除「" +
            member.displayName +
            "」及其邀请与统计记录，无法撤销。"
          : "删除后将立即断开「" +
            member.displayName +
            "」的所有连接并从列表中移除该成员记录，无法撤销。不会影响你自己的使用。",
      confirmText: "删除成员",
      onConfirm: async () => {
        await capabilityCall("sharing:manage", "members.delete", {
          memberId: member.memberId,
        });
        if (state.selectedMemberId === member.memberId) {
          state.selectedMemberId = null;
          state.mobileDetailOpen = false;
        }
        showToast("已删除「" + member.displayName + "」", "success");
        await refreshAll();
      },
    });
  }

  el("menuStopSharing").addEventListener("click", () => {
    const member = state.members.find(
      (m) => m.memberId === state.selectedMemberId,
    );
    hideMemberActionMenu();
    if (!member) return;
    openConfirmDialog({
      title: "停止共享",
      description:
        "停止后将立即断开「" +
        member.displayName +
        "」的微信与机器人连接，并撤回待加入邀请。不会影响你自己的使用。",
      confirmText: "停止共享",
      onConfirm: async () => {
        await capabilityCall("sharing:manage", "members.revoke", {
          memberId: member.memberId,
        });
        showToast("已停止共享", "success");
        await refreshAll();
      },
    });
  });
  el("menuDeleteMember").addEventListener("click", () => {
    const member = state.members.find(
      (m) => m.memberId === state.selectedMemberId,
    );
    hideMemberActionMenu();
    if (!member) return;
    promptDeleteMember(member);
  });

  document.addEventListener("pointerdown", (ev) => {
    const menu = el("memberActionMenu");
    if (menu.hidden) return;
    if (
      menu.contains(ev.target) ||
      (state.menuAnchorEl && state.menuAnchorEl.contains(ev.target))
    ) {
      return;
    }
    hideMemberActionMenu();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !el("memberActionMenu").hidden) {
      const anchor = state.menuAnchorEl;
      hideMemberActionMenu();
      anchor?.focus?.();
    }
  });
  window.addEventListener("resize", hideMemberActionMenu);

  // ---- Boot ----
  initBridge();
  void hostCall("ready", {})
    .then(async (ctx) => {
      applyTheme(ctx && ctx.theme);
      try {
        await hostCall("setToolbarActions", {
          actions: [
            { id: "refresh", label: "刷新", kind: "button", icon: "refresh" },
            {
              id: "invite",
              label: "邀请成员",
              kind: "button",
              icon: "plus",
            },
          ],
        });
        el("fallbackBar").hidden = true;
      } catch {
        el("fallbackBar").hidden = false;
      }
      await refreshAll();
    })
    .catch(() => {});
})();
