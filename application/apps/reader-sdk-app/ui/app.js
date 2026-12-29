(function () {
  "use strict";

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
          ? "rgba(204, 228, 255, 0.11)"
          : "rgba(15, 23, 42, 0.09)"
        : isDark
          ? "rgba(255, 255, 255, 0.09)"
          : "rgba(24, 24, 27, 0.09)";
    const hairline = highContrast
      ? border
      : ambientGlass
        ? isDark
          ? "rgba(204, 228, 255, 0.08)"
          : "rgba(15, 23, 42, 0.07)"
        : isDark
          ? "rgba(255, 255, 255, 0.06)"
          : "rgba(24, 24, 27, 0.065)";
    const borderStrong = highContrast
      ? ink
      : ambientGlass
        ? isDark
          ? "rgba(204, 228, 255, 0.18)"
          : "rgba(15, 23, 42, 0.16)"
        : isDark
          ? "rgba(255, 255, 255, 0.14)"
          : "rgba(24, 24, 27, 0.16)";
    const controlBorder = highContrast
      ? ink
      : ambientGlass
        ? isDark
          ? "rgba(204, 228, 255, 0.15)"
          : "rgba(15, 23, 42, 0.14)"
        : isDark
          ? "rgba(255, 255, 255, 0.14)"
          : "rgba(24, 24, 27, 0.13)";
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
      "--motion-feedback": reducedMotion ? "0ms" : "140ms",
      "--morphz-canvas": canvas,
      "--morphz-surface": ambientGlass
        ? isDark
          ? "rgba(20, 26, 38, 0.56)"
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
          : "#f2f2f6",
      "--morphz-surface-raised": ambientGlass
        ? isDark
          ? "rgba(28, 36, 52, 0.74)"
          : "rgba(255, 255, 255, 0.86)"
        : isDark
          ? "#28282f"
          : "#ffffff",
      "--morphz-hover": ambientGlass
        ? isDark
          ? "rgba(196, 226, 255, 0.09)"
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
      "--morphz-control-glass": solidSurfaces
        ? isDark
          ? "#2b2b31"
          : "#ffffff"
        : ambientGlass
          ? isDark
            ? "linear-gradient(180deg, rgba(214, 236, 255, 0.10) 0%, rgba(214, 236, 255, 0.04) 100%) rgba(22, 28, 42, 0.66)"
            : "linear-gradient(180deg, rgba(255, 255, 255, 0.88) 0%, rgba(246, 249, 253, 0.76) 100%) rgba(255, 255, 255, 0.72)"
          : isDark
            ? "linear-gradient(180deg, rgba(255, 255, 255, 0.08) 0%, rgba(255, 255, 255, 0.032) 100%) #2b2b31"
            : "linear-gradient(180deg, rgba(255, 255, 255, 0.98) 0%, rgba(242, 244, 248, 0.92) 100%) #ffffff",
      "--morphz-control-glass-hover": solidSurfaces
        ? isDark
          ? "#2e2e35"
          : "#e7e7ec"
        : ambientGlass
          ? isDark
            ? "linear-gradient(180deg, rgba(214, 236, 255, 0.15) 0%, rgba(214, 236, 255, 0.06) 100%) rgba(28, 36, 52, 0.78)"
            : "linear-gradient(180deg, rgba(255, 255, 255, 0.96) 0%, rgba(240, 245, 252, 0.86) 100%) rgba(255, 255, 255, 0.86)"
          : isDark
            ? "linear-gradient(180deg, rgba(255, 255, 255, 0.12) 0%, rgba(255, 255, 255, 0.05) 100%) #2e2e35"
            : "linear-gradient(180deg, rgba(255, 255, 255, 1) 0%, rgba(235, 238, 245, 0.96) 100%) #e7e7ec",
      "--morphz-segment-track": ambientGlass
        ? isDark
          ? "rgba(10, 14, 22, 0.62)"
          : "rgba(226, 232, 240, 0.72)"
        : isDark
          ? "rgba(255, 255, 255, 0.07)"
          : "rgba(24, 24, 27, 0.06)",
      "--morphz-segment-active": ambientGlass
        ? isDark
          ? "rgba(34, 44, 62, 0.86)"
          : "rgba(255, 255, 255, 0.94)"
        : isDark
          ? "rgba(255, 255, 255, 0.14)"
          : "#ffffff",
      "--morphz-ink": ink,
      "--morphz-ink-secondary": isDark ? "#b8b8c2" : "#4a4a52",
      "--morphz-muted": muted,
      "--morphz-hairline": hairline,
      "--morphz-border": border,
      "--morphz-border-strong": borderStrong,
      "--morphz-control-border": controlBorder,
      "--morphz-accent": accent.primary,
      "--morphz-accent-strong": accent.strong,
      "--morphz-on-accent": accent.onAccent,
      "--morphz-accent-soft": accent.soft,
      "--morphz-danger": isDark ? "#f28b91" : "#b4232c",
      "--morphz-danger-soft": isDark
        ? "rgba(242, 139, 145, 0.16)"
        : "rgba(180, 35, 44, 0.10)",
      "--morphz-on-danger": isDark ? "#2e0d10" : "#ffffff",
      "--morphz-surface-dialog": solidSurfaces
        ? solidDialog
        : ambientGlass
          ? isDark
            ? "rgba(22, 27, 38, 0.97)"
            : "rgba(255, 255, 255, 0.98)"
          : isDark
            ? "#24242a"
            : "#ffffff",
      "--morphz-surface-popover": solidSurfaces
        ? solidDialog
        : ambientGlass
          ? isDark
            ? "rgba(22, 27, 38, 0.95)"
            : "rgba(255, 255, 255, 0.96)"
          : isDark
            ? "rgba(36, 36, 42, 0.97)"
            : "rgba(255, 255, 255, 0.98)",
      "--morphz-popup-blur": solidSurfaces ? "none" : "blur(26px) saturate(1.75)",
      "--morphz-backdrop": isDark
        ? "rgba(0, 0, 0, 0.56)"
        : "rgba(15, 23, 42, 0.28)",
      "--morphz-elevation-small": isDark
        ? "0 1px 2px rgba(0, 0, 0, 0.26)"
        : "0 1px 2px rgba(0, 0, 0, 0.05)",
      "--morphz-elevation-popover": isDark
        ? "0 14px 36px -6px rgba(0, 0, 0, 0.58), 0 2px 8px rgba(0, 0, 0, 0.36)"
        : "0 14px 36px -6px rgba(15, 23, 42, 0.16), 0 2px 8px rgba(15, 23, 42, 0.07)",
      "--morphz-elevation-modal": isDark
        ? "0 32px 80px -14px rgba(0, 0, 0, 0.74), 0 4px 14px rgba(0, 0, 0, 0.42)"
        : "0 32px 80px -14px rgba(15, 23, 42, 0.24), 0 4px 14px rgba(15, 23, 42, 0.09)",
      "--morphz-glass-rim": solidSurfaces
        ? "none"
        : isDark
          ? "inset 0 1px 0 rgba(255, 255, 255, 0.11), inset 0 -0.5px 0 rgba(0, 0, 0, 0.45)"
          : "inset 0 1px 0 rgba(255, 255, 255, 0.88), inset 0 -0.5px 0 rgba(15, 23, 42, 0.06)",
    };
    for (const [k, v] of Object.entries(vars)) {
      root.style.setProperty(k, v);
    }
  }

  // ---- Pure SDK Browser Wire Bridge (morphz-cognitive-ui/v1) ----
  let channel = null;
  let facade = null;
  let hasHostBridge = false;
  const pending = new Map();
  let resolveReady = null;
  let rejectReady = null;
  let pendingHiddenRefresh = false;

  const connected = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  function nextUuid() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function hostCall(method, payload) {
    return connected.then(async function () {
      if (method !== "saveState" && state.activeSavePromise) {
        try {
          await state.activeSavePromise;
        } catch {
          /* Previous save settled; proceed with latest view revision. */
        }
      }
      const isNonSave = method !== "saveState";
      if (isNonSave) state.inFlightNonSave++;
      const requestId = nextUuid();
      return new Promise(function (resolve, reject) {
        const timer = setTimeout(function () {
          const entry = pending.get(requestId);
          if (!entry) return;
          pending.delete(requestId);
          entry.reject(new Error("timeout"));
        }, 15000);
        pending.set(requestId, {
          timer,
          resolve: function (v) {
            clearTimeout(timer);
            if (isNonSave) state.inFlightNonSave = Math.max(0, state.inFlightNonSave - 1);
            resolve(v);
          },
          reject: function (e) {
            clearTimeout(timer);
            if (isNonSave) state.inFlightNonSave = Math.max(0, state.inFlightNonSave - 1);
            reject(e);
          },
        });
        facade.send(
          JSON.stringify({
            type: "morphz-cognitive-ui/v1:request",
            channel,
            requestId,
            request: Object.assign({ method }, payload),
          }),
        );
      });
    });
  }

  async function invokeRead(operationId, parameters) {
    const res = await hostCall("invoke", {
      operationId,
      parameters: parameters || {},
      resources: [],
      commandId: null,
    });
    return res && res.result !== undefined ? res.result : res;
  }

  async function invokeWrite(operationId, parameters) {
    const res = await hostCall("invoke", {
      operationId,
      parameters: parameters || {},
      resources: [],
      commandId: nextUuid(),
    });
    return res && res.result !== undefined ? res.result : res;
  }

  // ---- State ----
  const DEFAULT_PREFS = {
    layout: "pages",
    font: "serif",
    fontSize: 19,
    lineHeight: 1.88,
    width: "medium",
    paper: "system",
    indent: true,
  };

  const state = {
    mode: "shelf", // "shelf" | "read"
    viewRevision: 1,
    initialized: false,
    prefs: Object.assign({}, DEFAULT_PREFS),

    // Bookshelf
    shelfArchived: false,
    shelfBooks: [],
    shelfCursor: null,
    shelfFilter: "",
    shelfLoading: false,
    pendingDeleteBook: null,

    // Active Book & Section
    book: null,
    section: null,
    sectionLoading: false,
    tocItems: [],
    tocTotal: 0,
    tocPageOffset: 0,
    TOC_PAGE_SIZE: 80,
    marks: [],
    marksNextCursor: null,
    discussionsEnabled: false,
    discussions: [],
    discussionsNextCursor: null,
    discussionsRefreshTimer: null,
    inspectorTab: "toc",
    jumpHistory: [],
    hostActive: true,
    lastSessionRevision: undefined,
    lastSessionTimer: null,
    lastSessionInFlight: false,
    pendingLastSession: null,
    pendingHiddenShelfRefresh: false,
    pendingHiddenMarksRefresh: false,
    pendingHiddenDiscussionsRefresh: false,
    sectionCache: new Map(),
    MAX_CACHED_SECTIONS: 8,
    sectionTitleCache: new Map(),
    MAX_SECTION_TITLE_CACHE: 64,
    sectionLoadingTimer: null,
    progressScrubbing: false,
    scrubLookupTimer: null,
    scrubTargetIndex: -1,
    hudVisible: false,
    hudPinned: false,
    hudHovering: false,
    hudHideTimer: null,
    lastBooksSeq: 0,
    lastMarksSeq: 0,
    lastPrefsSeq: 0,
    lastDirectiveSeq: 0,
    appliedDirectiveSeq: 0,
    syncCheckTimer: null,
    syncCheckInFlight: false,
    pendingHiddenSyncCheck: false,
    syncBootstrapped: false,

    // Transient Pagination State
    pageIndex: 0,
    totalPages: 1,
    colWidth: 680,
    colGap: 48,
    pageHeight: 560,
    pendingTargetOffset: null,
    pendingTargetAnchor: null,
    pendingTargetRatio: null,
    pendingHighlightText: null,

    // Active Selection / Popovers
    activeSelection: null,
    activeMark: null,
    activeFootnoteTarget: null,

    // Search Dialog
    searchScope: "book",
    searchQuery: "",
    searchMatches: [],
    searchCursor: null,
    searchLoading: false,

    // Timers & Serialization
    toastTimer: null,
    progressTimer: null,
    surfaceTimer: null,
    saveStateChain: Promise.resolve(),
    saveStateTimer: null,
    activeSavePromise: null,
    inFlightNonSave: 0,
    queuedSaveState: null,
    wheelLocked: false,
    wheelLockDir: 0,
    wheelAccum: 0,
    wheelLastAbs: 0,
    wheelMinAbsSinceLock: Infinity,
    wheelLastTurnAt: 0,
    wheelIdleTimer: null,
    dragDepth: 0,
    prefsRevision: undefined,
    booting: true,
    pendingProgressPayload: null,
  };

  // ---- DOM Helpers ----
  const el = (id) => document.getElementById(id);

  function showToast(message, isError, durationMs) {
    const node = el("toast");
    if (!node) return;
    if (state.toastTimer) {
      clearTimeout(state.toastTimer);
      state.toastTimer = null;
    }
    node.textContent = message;
    node.classList.toggle("is-error", Boolean(isError));
    node.hidden = false;
    const delay = durationMs === undefined ? (isError ? 4000 : 2400) : durationMs;
    if (delay > 0) {
      state.toastTimer = setTimeout(function () {
        node.hidden = true;
      }, delay);
    }
  }

  function formatChars(count) {
    const n = Number(count) || 0;
    if (n >= 10000) {
      return `${(n / 10000).toFixed(n >= 100000 ? 0 : 1)} 万字`;
    }
    return `${n} 字`;
  }

  function bookPercent(book, sectionIndex, withinRatio) {
    if (!book || !book.sectionCount) return 0;
    const totalSections = Math.max(1, book.sectionCount || 1);
    const idx =
      sectionIndex !== undefined
        ? sectionIndex
        : book.progress
          ? book.progress.sectionIndex
          : 0;
    const within =
      typeof withinRatio === "number"
        ? clamp(withinRatio, 0, 1)
        : sectionIndex === undefined &&
            book.progress &&
            typeof book.progress.scrollRatio === "number"
          ? clamp(book.progress.scrollRatio, 0, 1)
          : 0;
    if (totalSections === 1) {
      return Math.min(100, Math.max(0, Math.round(within * 100)));
    }
    if (idx >= totalSections - 1 && within >= 0.99) return 100;
    return Math.min(
      100,
      Math.max(0, Math.round(((idx + within) / totalSections) * 100)),
    );
  }

  function currentBookFraction() {
    if (!state.book || !state.section) return 0;
    const totalSections = Math.max(1, state.book.sectionCount || 1);
    const secIdx = clamp(state.section.sectionIndex || 0, 0, totalSections - 1);
    if (totalSections === 1) {
      if (state.prefs.layout === "pages") {
        return state.totalPages > 1
          ? clamp(state.pageIndex / (state.totalPages - 1), 0, 1)
          : 0;
      }
      return currentScrollRatio();
    }
    const isLastSection = secIdx >= totalSections - 1;
    const isAtEnd =
      state.prefs.layout === "pages"
        ? state.totalPages <= 1 || state.pageIndex >= state.totalPages - 1
        : currentScrollRatio() >= 0.99;
    if (isLastSection && isAtEnd) return 1;
    const within =
      state.prefs.layout === "pages"
        ? state.totalPages > 1
          ? state.pageIndex / state.totalPages
          : 0
        : currentScrollRatio();
    return clamp((secIdx + within) / totalSections, 0, 1);
  }

  function cacheSectionTitle(sectionIndex, title) {
    if (typeof sectionIndex !== "number" || !Number.isInteger(sectionIndex) || sectionIndex < 0) {
      return;
    }
    const clean = String(title || "").trim();
    if (!clean) return;
    if (state.sectionTitleCache.has(sectionIndex)) {
      state.sectionTitleCache.delete(sectionIndex);
    }
    state.sectionTitleCache.set(sectionIndex, clean);
    while (state.sectionTitleCache.size > state.MAX_SECTION_TITLE_CACHE) {
      const oldest = state.sectionTitleCache.keys().next().value;
      if (oldest === undefined) break;
      state.sectionTitleCache.delete(oldest);
    }
  }

  function seedSectionTitleCacheFromToc() {
    if (!Array.isArray(state.tocItems)) return;
    for (const node of state.tocItems) {
      if (typeof node.tocIndex === "number" && node.title) {
        cacheSectionTitle(node.tocIndex, node.title);
      }
    }
  }

  function syncRangeVisual(rangeEl) {
    if (!rangeEl) return;
    rangeEl.style.setProperty("--attr-min", rangeEl.min || "0");
    rangeEl.style.setProperty("--attr-max", rangeEl.max || "1000");
    rangeEl.style.setProperty("--control-value", rangeEl.value || "0");
  }

  function hashTone(str) {
    let h = 0;
    const s = String(str || "");
    for (let i = 0; i < s.length; i++) {
      h = (h * 31 + s.charCodeAt(i)) | 0;
    }
    return Math.abs(h) % 5;
  }

  function relativeTime(iso) {
    if (!iso) return "";
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return "刚刚";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
    const d = new Date(ts);
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  // Safari fallback for native <dialog closedby="any">
  function bindDialogLightDismiss(dialog) {
    if (!dialog) return;
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      dialog.addEventListener("click", function (event) {
        if (event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        const inside =
          rect.top <= event.clientY &&
          event.clientY <= rect.top + rect.height &&
          rect.left <= event.clientX &&
          event.clientX <= rect.left + rect.width;
        if (!inside) dialog.close();
      });
    }
  }

  // ---- Serialized View State Persistence ----
  // The host channel cancels concurrent requests on saveState CAS advancement,
  // so debounce and serialize saveState behind in-flight requests, refreshing
  // viewRevision once via `ready` if a conflict occurs.
  function buildCurrentViewState(overrides) {
    if (state.mode === "read" && state.book && state.section) {
      const base = {
        view: "read",
        bookId: state.book.bookId,
        sectionId: state.section.sectionId,
        charOffset: currentCharOffset(),
        scrollRatio: currentScrollRatio(),
      };
      return overrides ? Object.assign(base, overrides) : base;
    }
    return { view: "shelf" };
  }

  function persistViewState(immediate, overrides) {
    if (!hasHostBridge) return;
    queueSaveState(buildCurrentViewState(overrides), immediate);
  }

  function queueSaveState(nextState, immediate) {
    if (!hasHostBridge) return;
    // Compare when the position was captured, not when the independent
    // debounced host save finished (the view may have closed by then).
    state.queuedSaveState = { ...nextState, positionAt: Date.now() };
    if (state.saveStateTimer) {
      clearTimeout(state.saveStateTimer);
      state.saveStateTimer = null;
    }
    if (immediate) {
      state.saveStateTimer = setTimeout(function () {
        state.saveStateTimer = null;
        flushSaveState();
      }, 0);
    } else {
      state.saveStateTimer = setTimeout(function () {
        state.saveStateTimer = null;
        flushSaveState();
      }, 220);
    }
  }

  function flushSaveState(force) {
    if (!hasHostBridge || !state.queuedSaveState || !state.hostActive) return;
    if (!force && state.inFlightNonSave > 0) {
      if (state.saveStateTimer) clearTimeout(state.saveStateTimer);
      state.saveStateTimer = setTimeout(flushSaveState, 50);
      return;
    }
    if (state.activeSavePromise) {
      return;
    }
    const payload = state.queuedSaveState;
    state.queuedSaveState = null;
    const saveTask = (async function () {
      try {
        const saved = await hostCall("saveState", {
          expectedRevision: state.viewRevision,
          state: payload,
        });
        if (saved && typeof saved.revision === "number") {
          state.viewRevision = saved.revision;
        }
      } catch (err) {
        if (err && err.message === "conflict") {
          try {
            const readyCtx = await hostCall("ready");
            if (
              readyCtx &&
              readyCtx.view &&
              typeof readyCtx.view.revision === "number"
            ) {
              state.viewRevision = readyCtx.view.revision;
              const retried = await hostCall("saveState", {
                expectedRevision: state.viewRevision,
                state: payload,
              });
              if (retried && typeof retried.revision === "number") {
                state.viewRevision = retried.revision;
              }
            }
          } catch {
            // Non-fatal: reading continues smoothly without blocking UI.
          }
        }
      }
    })();
    state.activeSavePromise = saveTask;
    state.saveStateChain = saveTask.finally(function () {
      if (state.activeSavePromise === saveTask) state.activeSavePromise = null;
      if (state.queuedSaveState && !state.saveStateTimer) {
        state.saveStateTimer = setTimeout(function () {
          state.saveStateTimer = null;
          flushSaveState();
        }, 0);
      }
    });
  }

  // ---- Host Toolbar, Surface Context, & Inspector ----
  function syncToolbar() {
    if (!hasHostBridge) return;
    if (state.mode === "shelf") {
      void hostCall("setToolbarActions", {
        actions: [
          {
            id: "refresh",
            label: "刷新",
            kind: "button",
            icon: "refresh",
            variant: "ghost",
            display: "icon",
          },
          {
            id: "search",
            label: "搜索",
            kind: "button",
            icon: "search",
            variant: "ghost",
            display: "icon",
          },
          {
            id: "import",
            label: "导入书籍",
            kind: "button",
            icon: "plus",
            variant: "secondary",
            display: "icon-label",
          },
        ],
      }).catch(function () {});
    } else {
      const typoPop = el("typographyPopover");
      void hostCall("setToolbarActions", {
        actions: [
          {
            id: "shelf",
            label: "书架",
            kind: "button",
            icon: "book",
            variant: "ghost",
            display: "icon",
          },
          {
            id: "search",
            label: "搜索",
            kind: "button",
            icon: "search",
            variant: "ghost",
            display: "icon",
          },
          {
            id: "bookmark",
            label: "书签",
            kind: "button",
            icon: "bookmark",
            variant: "ghost",
            display: "icon",
          },
          {
            id: "typography",
            label: "排版",
            kind: "button",
            icon: "sliders",
            variant: "ghost",
            display: "icon",
            active: Boolean(typoPop && !typoPop.hidden),
          },
          {
            id: "sheet",
            label: "目录",
            kind: "button",
            icon: "outline",
            variant: "ghost",
            display: "icon",
          },
        ],
      }).catch(function () {});
    }
  }

  function syncSurfaceContext(immediate) {
    if (!hasHostBridge) return;
    if (state.surfaceTimer) {
      clearTimeout(state.surfaceTimer);
      state.surfaceTimer = null;
    }
    const push = function () {
      if (state.mode !== "read" || !state.book || !state.section) {
        void hostCall("setSurfaceContext", { surfaceContext: null }).catch(function () {});
        return;
      }
      const charOffset = currentCharOffset();
      const pct = bookPercent(state.book, state.section.sectionIndex);
      const label = `${state.book.title} · ${state.section.title}`.slice(0, 180);
      const summary = `第 ${state.section.sectionIndex + 1}/${state.book.sectionCount} 节 · ${pct}%`;
      void hostCall("setSurfaceContext", {
        surfaceContext: {
          label,
          summary,
          object: {
            objectId: state.book.bookId,
            versionRef: state.book.versionRef,
          },
          locator: {
            sectionId: state.section.sectionId,
            sectionIndex: state.section.sectionIndex,
            charOffset,
          },
        },
      }).catch(function () {});
    };
    if (immediate) push();
    else state.surfaceTimer = setTimeout(push, 260);
  }

  function markKindLabel(kind) {
    if (kind === "agent_note") return "AI 批注";
    if (kind === "bookmark") return "书签";
    if (kind === "note") return "笔记";
    return "划线";
  }

  function syncInspectorPanel() {
    if (!hasHostBridge) return;
    if (state.mode !== "read" || !state.book) {
      void hostCall("setInspectorPanel", { panel: null }).catch(function () {});
      return;
    }

    const headerActions = [
      {
        id: "tab_toc",
        label: "目录",
        kind: "segmented",
        icon: "outline",
        active: state.inspectorTab === "toc",
      },
      {
        id: "tab_marks",
        label: "笔记",
        kind: "segmented",
        icon: "annotations",
        active: state.inspectorTab === "marks",
      },
    ];

    let sections = [];
    if (state.inspectorTab === "toc") {
      const items = [];
      if (state.tocPageOffset > 0) {
        items.push({
          id: "toc-prev",
          title: "上一页",
          actionId: `toc:page:${Math.max(0, state.tocPageOffset - state.TOC_PAGE_SIZE)}`,
        });
      }
      const curSecId = state.section ? state.section.sectionId : "";
      for (const node of state.tocItems.slice(0, state.TOC_PAGE_SIZE)) {
        const indent = node.level >= 3 ? "    " : node.level === 2 ? "  " : "";
        items.push({
          id: `t${node.tocIndex}`,
          title: `${indent}${node.title}`.slice(0, 180),
          ...(node.pageNumber ? { badge: `P${node.pageNumber}` } : {}),
          active: node.sectionId === curSecId,
          actionId: `toc:jump:${node.sectionId}`,
        });
      }
      if (state.tocPageOffset + state.tocItems.length < state.tocTotal) {
        items.push({
          id: "toc-next",
          title: "下一页",
          actionId: `toc:page:${state.tocPageOffset + state.TOC_PAGE_SIZE}`,
        });
      }
      const tocPageNum = Math.floor(state.tocPageOffset / state.TOC_PAGE_SIZE) + 1;
      const tocTotalPages = Math.max(1, Math.ceil(state.tocTotal / state.TOC_PAGE_SIZE));
      sections = [
        {
          id: `toc-list-p${state.tocPageOffset}`,
          title:
            state.tocTotal > state.TOC_PAGE_SIZE
              ? `目录 · 第 ${tocPageNum} / ${tocTotalPages} 页`
              : `目录（${state.tocTotal}）`,
          emptyText: "暂无目录",
          items,
        },
      ];
    } else {
      const discItems = state.discussions.slice(0, 50).map(function (d) {
        return {
          id: `disc_${d.id}`.slice(0, 100),
          title: (d.title || d.preview || "讨论").slice(0, 140),
          ...(d.label ? { subtitle: d.label.slice(0, 180) } : {}),
          ...(d.preview ? { excerpt: d.preview.slice(0, 400) } : {}),
          badge: d.unread ? "新回复" : "讨论",
          actionId: `disc:open:${d.id}`.slice(0, 200),
        };
      });
      if (state.discussionsNextCursor) {
        discItems.push({
          id: "disc-more",
          title: "查看更多讨论",
          actionId: "disc:more",
        });
      }
      const items = state.marks.slice(0, 80).map(function (m) {
        const title =
          m.kind === "bookmark"
            ? `书签 · 第 ${m.sectionIndex + 1} 节`
            : (m.quote || "无引文").slice(0, 140);
        return {
          id: m.markId,
          title,
          subtitle: `${relativeTime(m.createdAt)}`,
          ...(m.note ? { excerpt: m.note.slice(0, 400) } : {}),
          badge: markKindLabel(m.kind),
          actionId: `mark:jump:${m.markId}`,
          secondaryAction: {
            actionId: `mark:delete:${m.markId}`,
            label: "删除",
          },
        };
      });
      if (state.marksNextCursor) {
        items.push({
          id: "marks-more",
          title: "查看更多笔记",
          actionId: "marks:more",
        });
      }
      sections = [];
      if (state.discussionsEnabled || state.discussions.length > 0) {
        sections.push({
          id: "disc-list",
          title: `讨论（${state.discussions.length}${state.discussionsNextCursor ? "+" : ""}）`,
          emptyText: "选中正文点击「讨论」，讨论历史会永久留在该位置。",
          items: discItems,
        });
      }
      sections.push({
        id: "marks-list",
        title: `笔记与书签（${state.marks.length}${state.marksNextCursor ? "+" : ""}）`,
        emptyText: "选中正文即可划线、写笔记、讨论或加入对话。",
        items,
      });
    }

    const totalBadge = state.marks.length + state.discussions.length;
    const panel = {
      id: "reader-panel",
      label: "目录与笔记",
      tooltip: "目录、讨论与笔记",
      icon: "outline",
      ...(totalBadge > 0 ? { badgeCount: Math.min(9999, totalBadge) } : {}),
      headerActions,
      sections,
    };
    void hostCall("setInspectorPanel", { panel }).catch(function () {});
  }

  // ---- Reading Preferences ----
  function applyPrefs() {
    const p = state.prefs;
    const root = document.documentElement;
    root.style.setProperty("--r-reader-font-size", `${p.fontSize}px`);
    root.style.setProperty("--r-reader-line-height", String(p.lineHeight));

    const prose = el("readerProse");
    if (prose) {
      prose.setAttribute("data-font", p.font);
      prose.setAttribute("data-indent", p.indent ? "true" : "false");
    }
    const view = el("readerView");
    if (view) {
      view.setAttribute("data-paper", p.paper);
    }
    const viewport = el("readerViewport");
    if (viewport) {
      viewport.setAttribute("data-layout", p.layout);
    }
    const scrollNav = el("scrollChapterNav");
    if (scrollNav) scrollNav.hidden = p.layout !== "scroll";
    const prevBtn = el("btnTurnPrev");
    const nextBtn = el("btnTurnNext");
    if (prevBtn) prevBtn.hidden = p.layout !== "pages";
    if (nextBtn) nextBtn.hidden = p.layout !== "pages";
    const footerPrev = el("btnFooterPrev");
    const footerNext = el("btnFooterNext");
    if (footerPrev) footerPrev.hidden = p.layout !== "pages";
    if (footerNext) footerNext.hidden = p.layout !== "pages";

    // Sync Typography popover controls
    el("typoFontSizeVal").textContent = `${p.fontSize}px`;
    el("typoFontSizeRange").value = String(p.fontSize);
    el("typoLineHeightVal").textContent = Number(p.lineHeight).toFixed(2);
    el("typoLineHeightRange").value = String(p.lineHeight);
    el("typoIndentToggle").checked = Boolean(p.indent);

    document.querySelectorAll("[data-pref-layout]").forEach(function (btn) {
      btn.classList.toggle("is-active", btn.getAttribute("data-pref-layout") === p.layout);
    });
    document.querySelectorAll("[data-pref-font]").forEach(function (btn) {
      btn.classList.toggle("is-active", btn.getAttribute("data-pref-font") === p.font);
    });
    document.querySelectorAll("[data-pref-width]").forEach(function (btn) {
      btn.classList.toggle("is-active", btn.getAttribute("data-pref-width") === p.width);
    });
    document.querySelectorAll("[data-pref-paper]").forEach(function (btn) {
      btn.classList.toggle("is-active", btn.getAttribute("data-pref-paper") === p.paper);
    });

    if (state.mode === "read") {
      if (p.paper === "night") {
        document.documentElement.setAttribute("data-paper-scheme", "dark");
      } else {
        document.documentElement.removeAttribute("data-paper-scheme");
      }
      requestAnimationFrame(function () {
        recomputeLayout(true);
      });
    } else {
      document.documentElement.removeAttribute("data-paper-scheme");
    }
  }

  function flushLastSession() {
    if (state.lastSessionTimer) {
      clearTimeout(state.lastSessionTimer);
      state.lastSessionTimer = null;
    }
    if (!hasHostBridge || !state.pendingLastSession || !state.hostActive) return;
    if (state.activeSavePromise || state.lastSessionInFlight) {
      state.lastSessionTimer = setTimeout(flushLastSession, 60);
      return;
    }
    const payload = state.pendingLastSession;
    state.pendingLastSession = null;
    state.lastSessionInFlight = true;
    (async function () {
      try {
        const writeOnce = async function () {
          return hostCall("privateStore", {
            action: "set",
            key: "reader:lastSession",
            value: payload,
            ...(state.lastSessionRevision !== undefined
              ? { expectedRevision: state.lastSessionRevision }
              : {}),
          });
        };
        let res;
        try {
          res = await writeOnce();
        } catch (err) {
          if (err && err.message === "conflict") {
            const latest = await hostCall("privateStore", {
              action: "get",
              key: "reader:lastSession",
            });
            state.lastSessionRevision =
              latest && typeof latest.revision === "number"
                ? latest.revision
                : undefined;
            res = await writeOnce();
          } else {
            throw err;
          }
        }
        if (res && typeof res.revision === "number") {
          state.lastSessionRevision = res.revision;
        }
      } catch {
        // Non-fatal: reading continues smoothly.
      } finally {
        state.lastSessionInFlight = false;
        if (state.pendingLastSession && state.hostActive && !state.lastSessionTimer) {
          state.lastSessionTimer = setTimeout(flushLastSession, 40);
        }
      }
    })();
  }

  function saveLastSession(payload, immediate) {
    if (!hasHostBridge || !payload) return;
    state.pendingLastSession = payload;
    if (state.lastSessionTimer) {
      clearTimeout(state.lastSessionTimer);
      state.lastSessionTimer = null;
    }
    if (!state.hostActive) return;
    if (immediate) {
      flushLastSession();
    } else {
      state.lastSessionTimer = setTimeout(flushLastSession, 320);
    }
  }

  async function loadLastSession() {
    if (!hasHostBridge) return null;
    try {
      const entry = await hostCall("privateStore", {
        action: "get",
        key: "reader:lastSession",
      });
      if (entry && typeof entry.revision === "number") {
        state.lastSessionRevision = entry.revision;
      }
      if (entry && entry.value && typeof entry.value === "object") {
        return entry.value;
      }
    } catch {
      // Ignore unavailable private store.
    }
    return null;
  }

  function getCachedSection(bookId, sectionId) {
    if (!bookId || !sectionId) return null;
    const key = `${bookId}:${sectionId}`;
    const hit = state.sectionCache.get(key);
    if (!hit) return null;
    // Refresh LRU order.
    state.sectionCache.delete(key);
    state.sectionCache.set(key, hit);
    return hit;
  }

  function putCachedSection(bookId, sec) {
    if (!bookId || !sec || !sec.sectionId) return;
    if (sec.offset !== 0 || sec.nextOffset !== null) return;
    const key = `${bookId}:${sec.sectionId}`;
    if (state.sectionCache.has(key)) state.sectionCache.delete(key);
    state.sectionCache.set(key, sec);
    while (state.sectionCache.size > state.MAX_CACHED_SECTIONS) {
      const oldestKey = state.sectionCache.keys().next().value;
      if (oldestKey === undefined) break;
      state.sectionCache.delete(oldestKey);
    }
  }

  function invalidateBookSectionCache(bookId, sectionId) {
    if (!bookId) {
      state.sectionCache.clear();
      return;
    }
    if (sectionId) {
      state.sectionCache.delete(`${bookId}:${sectionId}`);
      return;
    }
    const prefix = `${bookId}:`;
    for (const k of Array.from(state.sectionCache.keys())) {
      if (k.startsWith(prefix)) state.sectionCache.delete(k);
    }
  }

  let prefsSaveTimer = null;
  function savePrefs() {
    if (!hasHostBridge) return;
    if (prefsSaveTimer) clearTimeout(prefsSaveTimer);
    prefsSaveTimer = setTimeout(async function () {
      const writeOnce = async function () {
        return hostCall("privateStore", {
          action: "set",
          key: "reader:prefs",
          value: state.prefs,
          ...(state.prefsRevision !== undefined
            ? { expectedRevision: state.prefsRevision }
            : {}),
        });
      };
      try {
        let res;
        try {
          res = await writeOnce();
        } catch (err) {
          if (err && err.message === "conflict") {
            const latest = await hostCall("privateStore", {
              action: "get",
              key: "reader:prefs",
            });
            state.prefsRevision =
              latest && typeof latest.revision === "number"
                ? latest.revision
                : undefined;
            res = await writeOnce();
          } else {
            throw err;
          }
        }
        if (res && typeof res.revision === "number") {
          state.prefsRevision = res.revision;
        }
      } catch {
        // Ignore unavailable private store.
      }
    }, 280);
  }

  async function loadPrefs() {
    if (!hasHostBridge) return;
    try {
      const entry = await hostCall("privateStore", {
        action: "get",
        key: "reader:prefs",
      });
      if (entry && entry.value && typeof entry.value === "object") {
        state.prefsRevision = entry.revision;
        state.prefs = Object.assign({}, DEFAULT_PREFS, entry.value);
      }
    } catch {
      // Use defaults.
    }
    applyPrefs();
  }

  // ---- Bookshelf ----
  function switchView(mode) {
    state.mode = mode;
    el("shelfView").hidden = mode !== "shelf";
    el("readerView").hidden = mode !== "read";
    if (mode === "read" && state.prefs.paper === "night") {
      document.documentElement.setAttribute("data-paper-scheme", "dark");
    } else {
      document.documentElement.removeAttribute("data-paper-scheme");
    }
    hideAllPopovers();
    syncToolbar();
    if (mode === "shelf") {
      hideBottomHud(0);
      syncSurfaceContext(true);
      syncInspectorPanel();
    }
  }

  async function loadShelf(append) {
    if (state.shelfLoading) return;
    state.shelfLoading = true;
    if (!append) {
      state.shelfCursor = null;
      if (!state.shelfBooks.length) {
        el("shelfLoading").hidden = false;
      }
    }
    try {
      const params = {
        archived: state.shelfArchived,
        limit: 24,
      };
      if (append && state.shelfCursor) {
        params.afterLastReadAt = state.shelfCursor.lastReadAt;
        params.afterBookId = state.shelfCursor.bookId;
      }
      const res = await invokeRead("books.list", params);
      const list = (res && res.books) || [];
      state.shelfBooks = append ? state.shelfBooks.concat(list) : list;
      state.shelfCursor = (res && res.nextCursor) || null;
      renderShelf();
    } catch {
      showToast("加载书架失败，请稍后重试。", true);
    } finally {
      state.shelfLoading = false;
      el("shelfLoading").hidden = true;
    }
  }

  function renderShelf() {
    const grid = el("shelfGrid");
    const empty = el("shelfEmpty");
    const moreWrap = el("shelfMoreWrap");
    grid.textContent = "";

    const q = state.shelfFilter.trim().toLowerCase();
    const visible = q
      ? state.shelfBooks.filter(function (b) {
          return (
            String(b.title || "").toLowerCase().includes(q) ||
            String(b.author || "").toLowerCase().includes(q)
          );
        })
      : state.shelfBooks;

    if (!visible.length) {
      empty.hidden = false;
      el("shelfEmptyTitle").textContent = q
        ? "未找到匹配的书籍"
        : state.shelfArchived
          ? "暂无归档书籍"
          : "书架还是空的";
      el("shelfEmptyDesc").textContent = q
        ? "换个关键词试试，或点右上角「搜索」查找正文内容。"
        : state.shelfArchived
          ? "已归档的书籍会出现在这里。"
          : "拖入文件或点击导入，即可开始阅读，支持多格式电子书与全文搜索。";
      el("btnEmptyImport").hidden = Boolean(q || state.shelfArchived);
      moreWrap.hidden = true;
      return;
    }
    empty.hidden = true;

    for (const book of visible) {
      const card = document.createElement("article");
      card.className = "book-card";
      card.setAttribute("role", "listitem");

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "book-open-area";
      openBtn.addEventListener("click", function () {
        void openBook(book.bookId);
      });

      const coverWrap = document.createElement("div");
      coverWrap.className = "book-cover-wrap";
      if (book.coverDataUrl) {
        const img = document.createElement("img");
        img.className = "book-cover-img";
        img.src = book.coverDataUrl;
        img.alt = book.title;
        img.loading = "lazy";
        coverWrap.appendChild(img);
      } else {
        const spine = document.createElement("div");
        spine.className = "book-spine-cover";
        spine.setAttribute("data-tone", String(hashTone(book.bookId || book.title)));
        const spineTitle = document.createElement("h3");
        spineTitle.className = "book-spine-title";
        spineTitle.textContent = book.title;
        const spineFoot = document.createElement("div");
        spineFoot.className = "book-spine-foot";
        const authorSpan = document.createElement("span");
        authorSpan.textContent = book.author || "藏书";
        const countSpan = document.createElement("span");
        countSpan.textContent = `${book.sectionCount} 节`;
        spineFoot.appendChild(authorSpan);
        spineFoot.appendChild(countSpan);
        spine.appendChild(spineTitle);
        spine.appendChild(spineFoot);
        coverWrap.appendChild(spine);
      }

      const formatPill = document.createElement("span");
      formatPill.className = "book-format-pill";
      formatPill.textContent = String(book.format || "txt").toUpperCase();
      coverWrap.appendChild(formatPill);

      const meta = document.createElement("div");
      meta.className = "book-meta";
      const titleEl = document.createElement("p");
      titleEl.className = "book-title";
      titleEl.textContent = book.title;
      const subEl = document.createElement("span");
      subEl.className = "book-sub";
      const subParts = [];
      if (book.author) subParts.push(book.author);
      subParts.push(`${book.sectionCount} 节`);
      subParts.push(formatChars(book.totalChars));
      subEl.textContent = subParts.join(" · ");

      const pct = bookPercent(book);
      const progRow = document.createElement("div");
      progRow.className = "book-progress-row";
      const track = document.createElement("div");
      track.className = "book-progress-track";
      const fill = document.createElement("div");
      fill.className = "book-progress-fill";
      fill.style.width = `${pct}%`;
      track.appendChild(fill);
      const pctEl = document.createElement("span");
      pctEl.className = "book-progress-pct";
      pctEl.textContent = `${pct}%`;
      progRow.appendChild(track);
      progRow.appendChild(pctEl);

      meta.appendChild(titleEl);
      meta.appendChild(subEl);
      meta.appendChild(progRow);

      openBtn.appendChild(coverWrap);
      openBtn.appendChild(meta);
      card.appendChild(openBtn);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "book-delete-btn";
      delBtn.setAttribute("aria-label", `删除《${book.title}》`);
      delBtn.title = "删除书籍";
      delBtn.innerHTML =
        '<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>';
      delBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        promptDeleteBook(book);
      });
      card.appendChild(delBtn);

      grid.appendChild(card);
    }

    moreWrap.hidden = !state.shelfCursor;
  }

  function promptDeleteBook(book) {
    state.pendingDeleteBook = book;
    el("confirmDeleteDesc").textContent = `确定删除《${book.title}》吗？书籍文件以及其中的笔记和书签也会一并删除。`;
    el("confirmDeleteDialog").showModal();
  }

  async function executeDeleteBook() {
    const target = state.pendingDeleteBook;
    if (!target) return;
    el("confirmDeleteDialog").close();
    state.pendingDeleteBook = null;
    try {
      await invokeWrite("books.delete", { bookId: target.bookId });
      state.shelfBooks = state.shelfBooks.filter(function (b) {
        return b.bookId !== target.bookId;
      });
      renderShelf();
      showToast(`已删除《${target.title}》`);
      if (state.book && state.book.bookId === target.bookId) {
        invalidateBookSectionCache(target.bookId);
        state.book = null;
        state.section = null;
        switchView("shelf");
        queueSaveState({ view: "shelf" }, true);
        saveLastSession({ mode: "shelf", updatedAt: Date.now() }, true);
      } else {
        invalidateBookSectionCache(target.bookId);
      }
    } catch {
      showToast("删除失败，请稍后重试。", true);
    }
  }

  // ---- Import Pipeline (Streaming Blob PUT + books.import) ----
  async function handleImportFiles(fileList) {
    const files = Array.from(fileList || []).filter(function (f) {
      return f && f.size > 0;
    });
    if (!files.length) return;
    const banner = el("importBanner");
    const titleEl = el("importBannerTitle");
    const metaEl = el("importBannerMeta");
    const fillEl = el("importProgressFill");
    banner.hidden = false;

    let lastImported = null;
    const wasEmpty = state.shelfBooks.length === 0;
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const prefix = files.length > 1 ? `(${i + 1}/${files.length}) ` : "";
        titleEl.textContent = `${prefix}正在上传《${file.name}》…`;
        metaEl.textContent = "准备导入";
        fillEl.style.width = "12%";

        const mimeType = file.type || "application/octet-stream";
        const ticket = await hostCall("blobs", {
          action: "beginUpload",
          fileName: file.name,
          mimeType,
          byteLength: file.size,
        });
        fillEl.style.width = "38%";
        metaEl.textContent = "上传中";

        const uploadResp = await fetch(ticket.uploadUrl, {
          method: "PUT",
          headers: { "content-type": mimeType },
          body: file,
        });
        if (!uploadResp.ok) {
          throw new Error(`upload_failed_${uploadResp.status}`);
        }

        fillEl.style.width = "72%";
        titleEl.textContent = `${prefix}正在整理章节…`;
        metaEl.textContent = "整理中";

        const summary = await invokeWrite("books.import", {
          blobId: ticket.blobId,
          fileName: file.name,
        });
        fillEl.style.width = "100%";
        lastImported = summary;
        showToast(`已导入《${summary.title}》（${summary.sectionCount} 节）`);
      }

      await loadShelf(false);
      if (files.length === 1 && wasEmpty && lastImported && lastImported.bookId) {
        void openBook(lastImported.bookId);
      }
    } catch {
      showToast("导入失败，请确认文件格式正确并重试。", true);
    } finally {
      setTimeout(function () {
        banner.hidden = true;
        fillEl.style.width = "0%";
      }, 450);
    }
  }

  // ---- Opening Book & Sections ----
  function clearSectionLoadingTimer() {
    if (state.sectionLoadingTimer) {
      clearTimeout(state.sectionLoadingTimer);
      state.sectionLoadingTimer = null;
    }
    el("readerProse").classList.remove("is-loading-dim");
    el("readerLoading").hidden = true;
  }

  function scheduleSectionLoadingIndicator() {
    if (state.sectionLoadingTimer) clearTimeout(state.sectionLoadingTimer);
    el("readerProse").classList.add("is-loading-dim");
    state.sectionLoadingTimer = setTimeout(function () {
      state.sectionLoadingTimer = null;
      if (state.sectionLoading) el("readerLoading").hidden = false;
    }, 180);
  }

  async function openBook(bookId, options) {
    const opts = options || {};
    const switchingBook = !state.book || state.book.bookId !== bookId;
    if (switchingBook) {
      invalidateBookSectionCache();
      state.sectionTitleCache.clear();
    }
    switchView("read");
    el("readerLoading").hidden = false;
    if (switchingBook) el("readerProse").textContent = "";
    el("readerScanNotice").hidden = true;

    const shelfHint = state.shelfBooks.find(function (b) {
      return b.bookId === bookId;
    });
    const guessedSectionId =
      opts.sectionId ||
      (shelfHint && shelfHint.progress && shelfHint.progress.sectionId) ||
      undefined;

    try {
      // Respect the host per-connection concurrency cap (2 in-flight invokes):
      // fetch detail + guessed section in parallel first, then load book marks.
      const detailPromise = invokeRead("books.get", {
        bookId,
        afterTocIndex: -1,
        tocLimit: state.TOC_PAGE_SIZE,
        afterSectionIndex: -1,
        sectionLimit: 1,
      });
      const prefetchedSectionPromise = guessedSectionId
        ? invokeRead("books.read-section", {
            bookId,
            sectionId: guessedSectionId,
            offset: 0,
            limit: 120000,
          }).catch(function () {
            return null;
          })
        : Promise.resolve(null);

      const [detail, prefetchedSection] = await Promise.all([
        detailPromise,
        prefetchedSectionPromise,
      ]);
      if (!detail || !detail.book) {
        if (!opts.silentFallback) showToast("书籍不存在或已被删除。", true);
        if (opts.silentFallback) {
          saveLastSession({ mode: "shelf", updatedAt: Date.now() }, true);
        }
        switchView("shelf");
        if (!state.shelfBooks.length) void loadShelf(false);
        return;
      }
      state.book = detail.book;
      state.tocItems = (detail.toc && detail.toc.items) || [];
      state.tocTotal = (detail.toc && detail.toc.total) || 0;
      state.tocPageOffset = 0;
      seedSectionTitleCacheFromToc();
      state.jumpHistory =
        (detail.book.progress && detail.book.progress.jumpHistory) || [];
      state.marks = [];
      state.marksNextCursor = null;
      state.discussions = [];
      state.discussionsNextCursor = null;

      const targetSectionId =
        opts.sectionId ||
        (detail.book.progress && detail.book.progress.sectionId) ||
        undefined;
      const targetOffset =
        opts.charOffset !== undefined
          ? opts.charOffset
          : detail.book.progress
            ? detail.book.progress.charOffset
            : 0;
      const targetRatio =
        typeof opts.scrollRatio === "number"
          ? opts.scrollRatio
          : opts.charOffset === undefined &&
              detail.book.progress &&
              typeof detail.book.progress.scrollRatio === "number"
            ? detail.book.progress.scrollRatio
            : null;

      el("pdfBar").hidden = state.book.format !== "pdf";
      el("readerScanNotice").hidden = !(
        state.book.format === "pdf" && state.book.hasTextLayer === false
      );

      const reusableSection =
        prefetchedSection &&
        (!targetSectionId || prefetchedSection.sectionId === targetSectionId)
          ? prefetchedSection
          : null;
      if (reusableSection) {
        putCachedSection(bookId, reusableSection);
      }

      await loadSection(targetSectionId, {
        charOffset: targetOffset,
        scrollRatio: targetRatio,
        highlightText: opts.highlightText || null,
        skipProgressSave: true,
        preloadedSection: reusableSection,
      });

      // Fetch full marks list after the initial section renders (stays within concurrency <= 2).
      void invokeRead("books.marks.list", {
        bookId,
        limit: 80,
      })
        .then(function (marksRes) {
          if (!state.book || state.book.bookId !== bookId) return;
          state.marks = (marksRes && marksRes.marks) || [];
          state.marksNextCursor = (marksRes && marksRes.nextCursor) || null;
          syncInspectorPanel();
          if (el("tocSheetDialog").open && state.inspectorTab === "marks") {
            renderSheetContent();
          }
        })
        .catch(function () {});

      // Auto-page TOC to the page containing the currently open chapter on long books.
      if (
        state.section &&
        state.tocTotal > state.TOC_PAGE_SIZE &&
        !state.tocItems.some(function (t) {
          return t.sectionId === state.section.sectionId;
        })
      ) {
        const autoOffset =
          Math.floor(state.section.sectionIndex / state.TOC_PAGE_SIZE) *
          state.TOC_PAGE_SIZE;
        void loadTocPage(autoOffset);
      }
      void loadBookDiscussions(bookId, false);
      syncInspectorPanel();
    } catch {
      if (!opts.silentFallback) showToast("打开书籍失败，请重试。", true);
      switchView("shelf");
      if (!state.shelfBooks.length) void loadShelf(false);
    } finally {
      clearSectionLoadingTimer();
    }
  }

  async function loadTocPage(offset, options) {
    if (!state.book) return;
    const opts = options || {};
    try {
      const detail = await invokeRead("books.get", {
        bookId: state.book.bookId,
        afterTocIndex: Math.max(-1, offset - 1),
        tocLimit: state.TOC_PAGE_SIZE,
        afterSectionIndex: -1,
        sectionLimit: 1,
      });
      state.tocItems = (detail.toc && detail.toc.items) || [];
      state.tocTotal = (detail.toc && detail.toc.total) || state.tocTotal;
      state.tocPageOffset = offset;
      seedSectionTitleCacheFromToc();
      syncInspectorPanel();
      if (el("tocSheetDialog").open) {
        renderSheetContent();
        if (opts.scrollTop) {
          el("sheetBody").scrollTop = 0;
        } else if (opts.scrollToActive) {
          requestAnimationFrame(function () {
            const activeBtn = el("sheetBody").querySelector(".sheet-toc-btn.is-active");
            if (activeBtn && typeof activeBtn.scrollIntoView === "function") {
              activeBtn.scrollIntoView({ block: "center" });
            } else {
              el("sheetBody").scrollTop = 0;
            }
          });
        }
      }
    } catch {
      showToast("加载目录失败。", true);
    }
  }

  async function loadMoreMarks() {
    if (!state.book || !state.marksNextCursor) return;
    try {
      const res = await invokeRead("books.marks.list", {
        bookId: state.book.bookId,
        afterCreatedAt: state.marksNextCursor.createdAt,
        afterMarkId: state.marksNextCursor.markId,
        limit: 80,
      });
      state.marks = state.marks.concat((res && res.marks) || []);
      state.marksNextCursor = (res && res.nextCursor) || null;
      syncInspectorPanel();
      if (el("tocSheetDialog").open) renderSheetContent();
    } catch {
      showToast("加载笔记失败，请重试。", true);
    }
  }

  function findCachedSectionByIndex(bookId, sectionIndex) {
    if (!bookId || typeof sectionIndex !== "number") return null;
    const prefix = `${bookId}:`;
    for (const [k, sec] of state.sectionCache.entries()) {
      if (k.startsWith(prefix) && sec && sec.sectionIndex === sectionIndex) {
        state.sectionCache.delete(k);
        state.sectionCache.set(k, sec);
        return sec;
      }
    }
    return null;
  }

  async function loadSection(sectionId, options) {
    if (!state.book) return;
    const opts = options || {};
    hideAllPopovers();
    const cached =
      opts.preloadedSection ||
      (sectionId
        ? getCachedSection(state.book.bookId, sectionId)
        : typeof opts.sectionIndex === "number"
          ? findCachedSectionByIndex(state.book.bookId, opts.sectionIndex)
          : null);

    let sec = cached;
    if (!sec) {
      state.sectionLoading = true;
      scheduleSectionLoadingIndicator();
    }
    try {
      if (!sec) {
        sec = await invokeRead("books.read-section", {
          bookId: state.book.bookId,
          ...(sectionId
            ? { sectionId }
            : typeof opts.sectionIndex === "number"
              ? { sectionIndex: opts.sectionIndex }
              : {}),
          offset: 0,
          limit: 120000,
        });
        if (sec) putCachedSection(state.book.bookId, sec);
      }
      if (!sec) {
        showToast("章节不存在。", true);
        return;
      }
      state.section = sec;
      cacheSectionTitle(sec.sectionIndex, sec.title);
      if (sec.prevSection) cacheSectionTitle(sec.sectionIndex - 1, sec.prevSection.title);
      if (sec.nextSection) cacheSectionTitle(sec.sectionIndex + 1, sec.nextSection.title);
      state.pendingTargetOffset =
        typeof opts.charOffset === "number" ? opts.charOffset : 0;
      state.pendingTargetRatio =
        typeof opts.scrollRatio === "number" ? opts.scrollRatio : null;
      state.pendingHighlightText = opts.highlightText || null;

      renderSectionDom(sec, false);
      updateFooterAndPdfControls();
      recomputeLayout(false);

      const initialOffset = typeof opts.charOffset === "number" ? opts.charOffset : 0;
      const initialRatio =
        typeof opts.scrollRatio === "number"
          ? opts.scrollRatio
          : currentScrollRatio();
      // Persist immediately so even a rapid switch away or close remembers the book & chapter.
      persistViewState(true, {
        charOffset: initialOffset,
        scrollRatio: initialRatio,
      });
      saveLastSession(
        {
          mode: "read",
          bookId: state.book.bookId,
          sectionId: sec.sectionId,
          charOffset: initialOffset,
          scrollRatio: initialRatio,
          updatedAt: Date.now(),
        },
        true,
      );

      if (state.pendingTargetOffset !== null || state.pendingTargetRatio !== null) {
        requestAnimationFrame(function () {
          restorePosition(
            state.pendingTargetOffset,
            state.pendingTargetRatio,
            Boolean(opts.goToLastPage),
          );
          if (state.pendingHighlightText) {
            flashMatchedText(state.pendingHighlightText);
            state.pendingHighlightText = null;
          }
          state.pendingTargetOffset = null;
          state.pendingTargetRatio = null;
          persistViewState(true);
          saveLastSession(
            {
              mode: "read",
              bookId: state.book.bookId,
              sectionId: state.section.sectionId,
              charOffset: currentCharOffset(),
              scrollRatio: currentScrollRatio(),
              updatedAt: Date.now(),
            },
            false,
          );
        });
      } else if (opts.goToLastPage) {
        requestAnimationFrame(function () {
          setPageIndex(state.totalPages - 1, true);
          persistViewState(true);
        });
      }

      if (!opts.skipProgressSave) {
        scheduleSaveProgress(opts.pushJump);
      } else if (opts.pushJump) {
        scheduleSaveProgress(opts.pushJump);
      }

      if (opts.pushJump) {
        showBottomHud({ temporaryMs: 2600 });
      }
      syncSurfaceContext(true);
      syncInspectorPanel();
      if (el("tocSheetDialog").open) renderSheetContent();
    } catch {
      showToast("加载章节失败。", true);
    } finally {
      state.sectionLoading = false;
      clearSectionLoadingTimer();
    }
  }

  async function loadMoreSectionChunk() {
    if (!state.book || !state.section || state.section.nextOffset === null) return;
    try {
      const more = await invokeRead("books.read-section", {
        bookId: state.book.bookId,
        sectionId: state.section.sectionId,
        offset: state.section.nextOffset,
        limit: 120000,
      });
      if (!more) return;
      state.section.plainText = state.section.plainText + more.plainText;
      state.section.nextOffset = more.nextOffset;
      renderSectionDom(state.section, true);
      recomputeLayout(true);
    } catch {
      showToast("加载后文失败。", true);
    }
  }

  function sanitizeSectionFragment(html) {
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    const forbidden = tpl.content.querySelectorAll(
      "script,style,iframe,object,embed,link,meta",
    );
    forbidden.forEach(function (n) {
      n.remove();
    });
    const all = tpl.content.querySelectorAll("*");
    all.forEach(function (node) {
      for (const attr of Array.from(node.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith("on")) {
          node.removeAttribute(attr.name);
        } else if (
          (name === "href" || name === "src") &&
          /^\s*javascript:/i.test(attr.value)
        ) {
          node.removeAttribute(attr.name);
        }
      }
    });
    return tpl.content;
  }

  function renderSectionDom(sec, preserveScroll) {
    const prose = el("readerProse");
    const viewport = el("readerViewport");
    const prevTop = preserveScroll ? viewport.scrollTop : 0;
    if (!preserveScroll && state.prefs.layout === "scroll") {
      viewport.scrollTop = 0;
    }
    prose.textContent = "";

    if (sec.html && sec.offset === 0 && sec.nextOffset === null) {
      const frag = sanitizeSectionFragment(sec.html);
      const firstEl = frag.firstElementChild;
      const hasHeading =
        firstEl && /^H[1-3]$/.test(firstEl.tagName || "");
      if (!hasHeading && sec.title) {
        const heading = document.createElement("h1");
        heading.textContent = sec.title;
        prose.appendChild(heading);
      }
      prose.appendChild(frag);
    } else {
      const heading = document.createElement("h1");
      heading.textContent = sec.title;
      prose.appendChild(heading);
      const paragraphs = String(sec.plainText || "").split(/\n+/);
      for (const line of paragraphs) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const p = document.createElement("p");
        p.textContent = trimmed;
        prose.appendChild(p);
      }
    }

    el("sectionChunkMore").hidden = sec.nextOffset === null;
    el("scrollChapterLabel").textContent = sec.title;
    el("btnScrollPrev").disabled = !sec.prevSection;
    el("btnScrollNext").disabled = !sec.nextSection;

    applyMarksToDom(prose, sec.marks || []);
    applyDiscussionsToDom(prose, sec, state.discussions || []);

    if (preserveScroll) {
      viewport.scrollTop = prevTop;
    } else if (state.prefs.layout === "scroll") {
      viewport.scrollTop = 0;
    }
  }

  // ---- Source Text Offset Index & Inline Highlight Renderer ----
  function collectTextNodes(root) {
    const list = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        return node.nodeValue && node.nodeValue.length > 0
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT;
      },
    });
    let offset = 0;
    let cur;
    while ((cur = walker.nextNode())) {
      const len = cur.nodeValue.length;
      list.push({ node: cur, start: offset, end: offset + len });
      offset += len;
    }
    return { list, total: offset };
  }

  function findQuoteOffsets(root, quote, hintStart) {
    if (!quote) return null;
    const fullText = root.textContent || "";
    const idxHint = Math.max(0, Math.min(hintStart || 0, fullText.length));
    const windowStart = Math.max(0, idxHint - 200);
    const slice = fullText.slice(windowStart, Math.min(fullText.length, idxHint + quote.length + 400));
    const rel = slice.indexOf(quote);
    if (rel >= 0) {
      return { start: windowStart + rel, end: windowStart + rel + quote.length };
    }
    const exact = fullText.indexOf(quote);
    if (exact >= 0) {
      return { start: exact, end: exact + quote.length };
    }
    return null;
  }

  function wrapTextRange(root, startOffset, endOffset, mark) {
    const { list } = collectTextNodes(root);
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i];
      if (entry.end <= startOffset || entry.start >= endOffset) continue;
      const localStart = Math.max(0, startOffset - entry.start);
      const localEnd = Math.min(entry.node.nodeValue.length, endOffset - entry.start);
      if (localEnd <= localStart) continue;
      try {
        const range = document.createRange();
        range.setStart(entry.node, localStart);
        range.setEnd(entry.node, localEnd);
        const span = document.createElement("mark");
        span.className = "reader-mark-span";
        span.setAttribute("data-mark-id", mark.markId);
        span.setAttribute("data-color", mark.color || "amber");
        span.setAttribute("data-kind", mark.kind || "highlight");
        range.surroundContents(span);
      } catch {
        // Skip overlapping DOM boundary edge cases safely.
      }
    }
  }

  function applyMarksToDom(prose, marks) {
    if (!marks || !marks.length) return;
    const sorted = marks
      .filter(function (m) {
        return m.kind !== "bookmark" && m.quote;
      })
      .slice()
      .sort(function (a, b) {
        return b.startOffset - a.startOffset;
      });
    for (const mark of sorted) {
      const located = findQuoteOffsets(prose, mark.quote, mark.startOffset);
      if (located) {
        wrapTextRange(prose, located.start, located.end, mark);
      }
    }
  }

  function locateDiscussionOffsets(prose, disc) {
    const fullText = prose.textContent || "";
    const anchor = disc && disc.anchor;
    const preview = String((disc && disc.preview) || "").trim();
    if (anchor && typeof anchor.start === "number" && typeof anchor.end === "number") {
      const start = Math.max(0, Math.min(anchor.start, fullText.length));
      const end = Math.max(start, Math.min(anchor.end, fullText.length));
      if (end > start) {
        const candidate = fullText.slice(start, end);
        const prefixOk =
          !anchor.prefix ||
          fullText.slice(Math.max(0, start - anchor.prefix.length), start) === anchor.prefix;
        const suffixOk =
          !anchor.suffix ||
          fullText.slice(end, end + anchor.suffix.length) === anchor.suffix;
        if (prefixOk && suffixOk && (!preview || candidate.startsWith(preview.slice(0, 16)))) {
          return { start, end };
        }
      }
      if (anchor.prefix || anchor.suffix) {
        const probe = `${anchor.prefix || ""}${preview}`;
        if (probe.length > 0) {
          const idx = fullText.indexOf(probe);
          if (idx >= 0) {
            const pStart = idx + (anchor.prefix || "").length;
            const spanLen = Math.max(preview.length, end - start);
            return { start: pStart, end: Math.min(fullText.length, pStart + spanLen) };
          }
        }
      }
    }
    if (!preview) return null;
    const hint =
      anchor && typeof anchor.start === "number"
        ? anchor.start
        : disc.locator && typeof disc.locator.start === "number"
          ? disc.locator.start
          : 0;
    return findQuoteOffsets(prose, preview, hint);
  }

  function wrapDiscussionRange(root, startOffset, endOffset, disc) {
    const { list } = collectTextNodes(root);
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i];
      if (entry.end <= startOffset || entry.start >= endOffset) continue;
      const localStart = Math.max(0, startOffset - entry.start);
      const localEnd = Math.min(entry.node.nodeValue.length, endOffset - entry.start);
      if (localEnd <= localStart) continue;
      try {
        const range = document.createRange();
        range.setStart(entry.node, localStart);
        range.setEnd(entry.node, localEnd);
        const span = document.createElement("mark");
        span.className = "reader-discussion-span";
        span.setAttribute("data-discussion-id", disc.id);
        span.setAttribute("data-unread", disc.unread ? "true" : "false");
        span.title = disc.unread ? "有新回复 · 点击查看讨论" : "点击查看讨论历史";
        range.surroundContents(span);
      } catch {
        // Safely skip overlapping DOM boundaries.
      }
    }
  }

  function applyDiscussionsToDom(prose, sec, discussions) {
    if (!discussions || !discussions.length || !sec) return;
    const matching = discussions.filter(function (d) {
      if (!d || !d.id) return false;
      const locSec = d.locator && d.locator.sectionId;
      const anchorField = d.anchor && d.anchor.field;
      return locSec === sec.sectionId || (!locSec && anchorField === sec.sectionId);
    });
    if (!matching.length) return;
    const located = [];
    for (const d of matching) {
      const pos = locateDiscussionOffsets(prose, d);
      if (pos && pos.end > pos.start) {
        located.push({ disc: d, start: pos.start, end: pos.end });
      }
    }
    located.sort(function (a, b) {
      return b.start - a.start;
    });
    for (const item of located) {
      wrapDiscussionRange(prose, item.start, item.end, item.disc);
    }
  }

  function flashMatchedText(query) {
    const prose = el("readerProse");
    if (!query) return;
    const located = findQuoteOffsets(prose, query, 0);
    if (!located) return;
    const { list } = collectTextNodes(prose);
    const hit = list.find(function (e) {
      return e.end > located.start && e.start < located.end;
    });
    if (!hit) return;
    try {
      const range = document.createRange();
      range.setStart(hit.node, Math.max(0, located.start - hit.start));
      range.setEnd(
        hit.node,
        Math.min(hit.node.nodeValue.length, located.end - hit.start),
      );
      const span = document.createElement("span");
      span.className = "reader-search-hit-flash";
      range.surroundContents(span);
      if (state.prefs.layout === "pages") {
        const rect = span.getBoundingClientRect();
        const vpRect = el("readerViewport").getBoundingClientRect();
        const stride = state.colWidth + state.colGap;
        if (stride > 0) {
          const absX = rect.left - vpRect.left + state.pageIndex * stride;
          const targetPage = clamp(
            Math.floor(absX / stride),
            0,
            Math.max(0, state.totalPages - 1),
          );
          setPageIndex(targetPage, true);
        }
      } else {
        span.scrollIntoView({ block: "center", behavior: "smooth" });
      }
      setTimeout(function () {
        const parent = span.parentNode;
        if (!parent) return;
        while (span.firstChild) parent.insertBefore(span.firstChild, span);
        parent.removeChild(span);
      }, 2200);
    } catch {
      // Ignore flash wrap failure on cross-node spans.
    }
  }

  function computeSelectionOffsets(prose, range) {
    try {
      const pre = document.createRange();
      pre.selectNodeContents(prose);
      pre.setEnd(range.startContainer, range.startOffset);
      const start = pre.toString().length;
      const text = range.toString();
      return { start, end: start + text.length, text };
    } catch {
      return null;
    }
  }

  // ---- Pagination Engine ----
  function computeDesiredColWidth(vpWidth) {
    const pad = window.innerWidth <= 768 ? 40 : 96;
    const avail = Math.max(240, vpWidth - pad);
    const prefMax =
      state.prefs.width === "narrow"
        ? 560
        : state.prefs.width === "wide"
          ? 820
          : 680;
    return Math.min(avail, prefMax);
  }

  function captureVisibleCharOffset() {
    const prose = el("readerProse");
    const clip = el("readerPageClip");
    if (!prose || !clip || state.prefs.layout !== "pages") return null;
    const clipRect = clip.getBoundingClientRect();
    const blocks = prose.querySelectorAll("h1, h2, h3, p, blockquote, pre, li");
    for (const block of blocks) {
      const r = block.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (r.left >= clipRect.left - 8 && r.left < clipRect.right) {
        try {
          const pre = document.createRange();
          pre.selectNodeContents(prose);
          pre.setEnd(block, 0);
          return pre.toString().length;
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  function findPageForCharOffset(offset) {
    const prose = el("readerProse");
    const clip = el("readerPageClip");
    if (!prose || !clip || state.prefs.layout !== "pages") return null;
    const stride = state.colWidth + state.colGap;
    if (stride <= 0) return null;
    const { list } = collectTextNodes(prose);
    const entry = list.find(function (e) {
      return e.end > offset;
    });
    if (!entry) return null;
    try {
      const range = document.createRange();
      const local = Math.max(0, Math.min(entry.node.nodeValue.length - 1, offset - entry.start));
      range.setStart(entry.node, local);
      range.setEnd(entry.node, local + 1);
      const rect = range.getBoundingClientRect();
      const clipRect = clip.getBoundingClientRect();
      const absX = rect.left - clipRect.left + state.pageIndex * stride;
      return clamp(Math.floor(absX / stride), 0, Math.max(0, state.totalPages - 1));
    } catch {
      return null;
    }
  }

  function recomputeLayout(keepRatio) {
    const viewport = el("readerViewport");
    const flow = el("readerPageFlow");
    const prose = el("readerProse");
    if (!viewport || !prose || state.mode !== "read") return;

    const vpW = viewport.clientWidth;
    const vpH = viewport.clientHeight;
    if (vpW <= 0 || vpH <= 0) return;

    const prevRatio =
      state.totalPages > 1 ? state.pageIndex / (state.totalPages - 1) : 0;
    const anchorOffset = keepRatio ? captureVisibleCharOffset() : null;

    if (state.prefs.layout === "scroll") {
      const w = computeDesiredColWidth(vpW);
      state.colWidth = w;
      document.documentElement.style.setProperty("--r-col-w", `${w}px`);
      prose.style.width = "";
      prose.style.height = "";
      flow.style.transform = "";
      state.totalPages = 1;
      state.pageIndex = 0;
      updateFooterAndPdfControls();
      return;
    }

    const padV = window.innerWidth <= 768 ? 24 : 32;
    const gap = window.innerWidth <= 768 ? 32 : 48;
    const pageH = Math.max(200, Math.floor(vpH - padV));
    const colW = computeDesiredColWidth(vpW);

    state.colWidth = colW;
    state.colGap = gap;
    state.pageHeight = pageH;

    document.documentElement.style.setProperty("--r-col-w", `${colW}px`);
    document.documentElement.style.setProperty("--r-col-gap", `${gap}px`);
    document.documentElement.style.setProperty("--r-page-h", `${pageH}px`);

    const stride = colW + gap;
    const total = Math.max(1, Math.ceil((prose.scrollWidth + gap - 4) / stride));
    state.totalPages = total;

    if (keepRatio) {
      const anchoredPage =
        anchorOffset !== null ? findPageForCharOffset(anchorOffset) : null;
      const next =
        anchoredPage !== null
          ? anchoredPage
          : clamp(Math.round(prevRatio * Math.max(0, total - 1)), 0, total - 1);
      setPageIndex(next, true);
    } else {
      setPageIndex(clamp(state.pageIndex, 0, total - 1), true);
    }
  }

  function setPageIndex(idx, instant) {
    const flow = el("readerPageFlow");
    const total = Math.max(1, state.totalPages);
    state.pageIndex = clamp(idx, 0, total - 1);
    if (state.prefs.layout === "pages" && flow) {
      const stride = state.colWidth + state.colGap;
      if (instant) {
        const prevTrans = flow.style.transition;
        flow.style.transition = "none";
        flow.style.transform = `translate3d(${-state.pageIndex * stride}px, 0, 0)`;
        void flow.offsetWidth;
        flow.style.transition = prevTrans;
      } else {
        flow.style.transform = `translate3d(${-state.pageIndex * stride}px, 0, 0)`;
      }
    }
    updateFooterAndPdfControls();
  }

  function currentCharOffset() {
    if (!state.section) return 0;
    const total = state.section.plainText ? state.section.plainText.length : 0;
    if (total <= 0) return 0;
    if (state.prefs.layout === "pages") {
      if (state.totalPages <= 1) return 0;
      return Math.round((state.pageIndex / state.totalPages) * total);
    }
    const vp = el("readerViewport");
    const maxScroll = Math.max(1, vp.scrollHeight - vp.clientHeight);
    return Math.round(clamp(vp.scrollTop / maxScroll, 0, 1) * total);
  }

  function currentScrollRatio() {
    if (state.prefs.layout === "pages") {
      return state.totalPages > 1 ? state.pageIndex / (state.totalPages - 1) : 0;
    }
    const vp = el("readerViewport");
    const maxScroll = Math.max(1, vp.scrollHeight - vp.clientHeight);
    return clamp(vp.scrollTop / maxScroll, 0, 1);
  }

  function restorePosition(charOffset, scrollRatio, goToLast) {
    if (goToLast) {
      if (state.prefs.layout === "pages") setPageIndex(state.totalPages - 1, true);
      else el("readerViewport").scrollTop = el("readerViewport").scrollHeight;
      return;
    }
    const totalChars = state.section && state.section.plainText
      ? state.section.plainText.length
      : 0;
    const ratio =
      typeof scrollRatio === "number"
        ? scrollRatio
        : totalChars > 0 && typeof charOffset === "number"
          ? clamp(charOffset / totalChars, 0, 1)
          : 0;
    if (state.prefs.layout === "pages") {
      setPageIndex(Math.round(ratio * Math.max(0, state.totalPages - 1)), true);
    } else {
      const vp = el("readerViewport");
      vp.scrollTop = Math.round(ratio * Math.max(0, vp.scrollHeight - vp.clientHeight));
    }
  }

  function updateFooterAndPdfControls() {
    if (!state.book || !state.section) return;
    const sec = state.section;
    el("footerChapterTitle").textContent = sec.title;
    const frac = currentBookFraction();
    const pct = Math.round(frac * 100);
    const rangeEl = el("readerProgressRange");
    if (rangeEl && !state.progressScrubbing) {
      rangeEl.value = String(Math.round(frac * 1000));
      rangeEl.setAttribute("aria-valuetext", `${pct}% · ${sec.title}`);
      syncRangeVisual(rangeEl);
    }
    if (state.prefs.layout === "pages") {
      el("footerPageMeta").textContent = `本章 ${state.pageIndex + 1} / ${state.totalPages} 页 · ${pct}%`;
    } else {
      el("footerPageMeta").textContent = `第 ${sec.sectionIndex + 1} / ${state.book.sectionCount} 节 · ${pct}%`;
    }

    el("btnTurnPrev").disabled = state.pageIndex <= 0 && !sec.prevSection;
    el("btnTurnNext").disabled =
      state.pageIndex >= state.totalPages - 1 && !sec.nextSection;
    const footerPrev = el("btnFooterPrev");
    const footerNext = el("btnFooterNext");
    if (footerPrev) footerPrev.disabled = state.pageIndex <= 0 && !sec.prevSection;
    if (footerNext) {
      footerNext.disabled =
        state.pageIndex >= state.totalPages - 1 && !sec.nextSection;
    }

    // Jump-back button
    const jb = el("btnJumpBack");
    if (state.jumpHistory && state.jumpHistory.length > 0) {
      const top = state.jumpHistory[0];
      el("jumpBackLabel").textContent = `返回：${top.label || "上一处"}`;
      jb.hidden = false;
    } else {
      jb.hidden = true;
    }

    // PDF bar
    if (state.book.format === "pdf") {
      const pageNum = sec.pageNumber || sec.sectionIndex + 1;
      el("pdfPageInfo").textContent = `第 ${pageNum} / ${state.book.pageCount || state.book.sectionCount} 页`;
      el("pdfPageInput").value = String(pageNum);
      el("pdfPageInput").max = String(state.book.pageCount || state.book.sectionCount);
      el("btnPdfPrev").disabled = !sec.prevSection;
      el("btnPdfNext").disabled = !sec.nextSection;
    }
  }

  function seekToBookProgress(fraction) {
    if (!state.book || !state.section) return;
    const frac = clamp(Number(fraction) || 0, 0, 1);
    const totalSections = Math.max(1, state.book.sectionCount || 1);
    let targetSectionIndex = 0;
    let targetRatio = 0;
    let goToLastPage = false;
    if (frac >= 0.999) {
      targetSectionIndex = totalSections - 1;
      targetRatio = 1;
      goToLastPage = true;
    } else if (totalSections === 1) {
      targetSectionIndex = 0;
      targetRatio = frac;
    } else {
      const pos = frac * totalSections;
      targetSectionIndex = clamp(Math.floor(pos), 0, totalSections - 1);
      targetRatio = clamp(pos - targetSectionIndex, 0, 1);
    }

    if (targetSectionIndex === state.section.sectionIndex) {
      restorePosition(undefined, targetRatio, goToLastPage);
      scheduleSaveProgress();
      persistViewState(true);
      syncSurfaceContext(false);
      return;
    }

    const snap = makeJumpSnapshot();
    void loadSection(null, {
      sectionIndex: targetSectionIndex,
      scrollRatio: targetRatio,
      goToLastPage,
      pushJump: snap,
    });
  }

  function updateScrubTooltip(rangeEl) {
    const tip = el("progressScrubTip");
    if (!tip || !rangeEl || !state.book || !state.section) return;
    const frac = clamp((Number(rangeEl.value) || 0) / 1000, 0, 1);
    const pct = Math.round(frac * 100);
    const totalSections = Math.max(1, state.book.sectionCount || 1);
    const targetIdx =
      frac >= 0.999
        ? totalSections - 1
        : totalSections === 1
          ? 0
          : clamp(Math.floor(frac * totalSections), 0, totalSections - 1);

    let label = "";
    if (totalSections === 1 && state.prefs.layout === "pages" && state.totalPages > 1) {
      const p = Math.round(frac * (state.totalPages - 1)) + 1;
      label = `第 ${p} / ${state.totalPages} 页`;
    } else {
      label = state.sectionTitleCache.get(targetIdx) || `第 ${targetIdx + 1} / ${totalSections} 节`;
    }
    tip.textContent = `${pct}% · ${label}`;
    tip.style.left = `${clamp(frac * 100, 10, 90)}%`;
    tip.hidden = false;
    rangeEl.setAttribute("aria-valuetext", `${pct}% · ${label}`);

    if (
      totalSections > 1 &&
      !state.sectionTitleCache.has(targetIdx) &&
      targetIdx !== state.scrubTargetIndex
    ) {
      state.scrubTargetIndex = targetIdx;
      if (state.scrubLookupTimer) clearTimeout(state.scrubLookupTimer);
      const bookId = state.book.bookId;
      state.scrubLookupTimer = setTimeout(function () {
        state.scrubLookupTimer = null;
        if (!state.progressScrubbing || !state.book || state.book.bookId !== bookId) return;
        void invokeRead("books.get", {
          bookId,
          afterTocIndex: -1,
          tocLimit: 1,
          afterSectionIndex: targetIdx - 1,
          sectionLimit: 1,
        })
          .then(function (meta) {
            const item = meta && meta.sections && meta.sections.items && meta.sections.items[0];
            if (item && item.title) {
              cacheSectionTitle(item.sectionIndex, item.title);
              if (state.progressScrubbing && state.scrubTargetIndex === item.sectionIndex) {
                const curPct = Math.round(clamp((Number(rangeEl.value) || 0) / 1000, 0, 1) * 100);
                tip.textContent = `${curPct}% · ${item.title}`;
                rangeEl.setAttribute("aria-valuetext", `${curPct}% · ${item.title}`);
              }
            }
          })
          .catch(function () {});
      }, 140);
    }
  }

  function endProgressScrub() {
    if (state.scrubLookupTimer) {
      clearTimeout(state.scrubLookupTimer);
      state.scrubLookupTimer = null;
    }
    state.progressScrubbing = false;
    state.scrubTargetIndex = -1;
    const wrap = el("readerProgressWrap");
    if (wrap) wrap.classList.remove("is-scrubbing");
    const tip = el("progressScrubTip");
    if (tip) tip.hidden = true;
    if (!state.hudPinned && !state.hudHovering && !hudHasFocus()) {
      hideBottomHud(900);
    }
  }

  function hudHasFocus() {
    const hud = el("readerBottomHud");
    return Boolean(hud && document.activeElement && hud.contains(document.activeElement));
  }

  function showBottomHud(options) {
    const hud = el("readerBottomHud");
    if (!hud || state.mode !== "read") return;
    const opts = options || {};
    if (state.hudHideTimer) {
      clearTimeout(state.hudHideTimer);
      state.hudHideTimer = null;
    }
    state.hudVisible = true;
    hud.classList.add("is-visible");
    if (opts.pinned) {
      state.hudPinned = true;
    }
    if (
      typeof opts.temporaryMs === "number" &&
      opts.temporaryMs > 0 &&
      !state.hudPinned &&
      !state.hudHovering &&
      !state.progressScrubbing
    ) {
      hideBottomHud(opts.temporaryMs);
    }
  }

  function hideBottomHud(delayMs) {
    const hud = el("readerBottomHud");
    if (state.hudHideTimer) {
      clearTimeout(state.hudHideTimer);
      state.hudHideTimer = null;
    }
    if (!hud) return;
    if (delayMs > 0) {
      state.hudHideTimer = setTimeout(function () {
        state.hudHideTimer = null;
        if (state.hudPinned || state.hudHovering || state.progressScrubbing || hudHasFocus()) {
          return;
        }
        state.hudVisible = false;
        hud.classList.remove("is-visible");
      }, delayMs);
      return;
    }
    state.hudPinned = false;
    state.hudVisible = false;
    hud.classList.remove("is-visible");
  }

  function toggleBottomHud() {
    if (state.hudVisible && state.hudPinned) {
      hideBottomHud(0);
    } else {
      showBottomHud({ pinned: true });
    }
  }

  function turnNext() {
    if (!state.section) return;
    if (!state.hudHovering && !state.progressScrubbing) {
      hideBottomHud(0);
    }
    if (state.prefs.layout === "pages" && state.pageIndex < state.totalPages - 1) {
      setPageIndex(state.pageIndex + 1, false);
      scheduleSaveProgress();
      persistViewState(false);
      syncSurfaceContext(false);
    } else if (state.section.nextSection) {
      void loadSection(state.section.nextSection.sectionId, { charOffset: 0 });
    }
  }

  function turnPrev() {
    if (!state.section) return;
    if (!state.hudHovering && !state.progressScrubbing) {
      hideBottomHud(0);
    }
    if (state.prefs.layout === "pages" && state.pageIndex > 0) {
      setPageIndex(state.pageIndex - 1, false);
      scheduleSaveProgress();
      persistViewState(false);
      syncSurfaceContext(false);
    } else if (state.section.prevSection) {
      void loadSection(state.section.prevSection.sectionId, { goToLastPage: true });
    }
  }

  // ---- Save Reading Progress (Debounced) ----
  function flushSaveProgress() {
    if (state.progressTimer) {
      clearTimeout(state.progressTimer);
      state.progressTimer = null;
    }
    if (!state.hostActive) return;
    const p = state.pendingProgressPayload;
    state.pendingProgressPayload = null;
    if (!p) return;
    void invokeWrite("books.save-progress", p)
      .then(function (progress) {
        if (progress && Array.isArray(progress.jumpHistory)) {
          state.jumpHistory = progress.jumpHistory;
          updateFooterAndPdfControls();
        }
        if (state.book && progress) {
          state.book.progress = progress;
        }
      })
      .catch(function () {});
  }

  function scheduleSaveProgress(pushJump) {
    if (!state.book || !state.section) return;
    const offset = currentCharOffset();
    const ratio = currentScrollRatio();
    const payload = {
      bookId: state.book.bookId,
      sectionId: state.section.sectionId,
      charOffset: offset,
      scrollRatio: ratio,
      ...(state.section.pageNumber !== null ? { pageNumber: state.section.pageNumber } : {}),
      ...(pushJump ? { pushJump } : {}),
    };
    state.pendingProgressPayload = payload;
    saveLastSession(
      {
        mode: "read",
        bookId: state.book.bookId,
        sectionId: state.section.sectionId,
        charOffset: offset,
        scrollRatio: ratio,
        updatedAt: Date.now(),
      },
      false,
    );
    if (state.progressTimer) clearTimeout(state.progressTimer);
    if (state.hostActive) {
      state.progressTimer = setTimeout(flushSaveProgress, pushJump ? 50 : 600);
    }
  }

  function makeJumpSnapshot() {
    if (!state.section) return undefined;
    return {
      sectionId: state.section.sectionId,
      sectionIndex: state.section.sectionIndex,
      charOffset: currentCharOffset(),
      label: String(state.section.title || "上一处").slice(0, 60),
      at: new Date().toISOString(),
    };
  }

  async function jumpBack() {
    if (!state.jumpHistory.length) return;
    const entry = state.jumpHistory.shift();
    updateFooterAndPdfControls();
    await loadSection(entry.sectionId, {
      charOffset: entry.charOffset || 0,
    });
  }

  // ---- Marks, Highlights, & Compose Quote ----
  async function createMark(kind, color, noteText, quoteOverride, startOverride, endOverride) {
    if (!state.book || !state.section) return null;
    const sel = state.activeSelection;
    const quote = quoteOverride !== undefined ? quoteOverride : sel ? sel.text : "";
    const startOffset = startOverride !== undefined ? startOverride : sel ? sel.start : currentCharOffset();
    const endOffset = endOverride !== undefined ? endOverride : sel ? sel.end : startOffset + quote.length;
    try {
      const mark = await invokeWrite("books.marks.create", {
        bookId: state.book.bookId,
        sectionId: state.section.sectionId,
        kind,
        color: color || "amber",
        startOffset,
        endOffset,
        quote: String(quote || "").slice(0, 4000),
        note: String(noteText || "").slice(0, 10000),
      });
      if (mark) {
        state.marks.unshift(mark);
        if (state.section && mark.sectionId === state.section.sectionId) {
          state.section.marks = (state.section.marks || []).concat([mark]);
          putCachedSection(state.book.bookId, state.section);
          if (mark.kind !== "bookmark" && mark.quote) {
            const loc = findQuoteOffsets(el("readerProse"), mark.quote, mark.startOffset);
            if (loc) wrapTextRange(el("readerProse"), loc.start, loc.end, mark);
          }
        } else {
          invalidateBookSectionCache(state.book.bookId, mark.sectionId);
        }
        syncInspectorPanel();
        if (el("tocSheetDialog").open) renderSheetContent();
        showToast(
          kind === "bookmark"
            ? "已添加书签"
            : kind === "note"
              ? "已保存笔记"
              : "已高亮",
        );
      }
      return mark;
    } catch {
      showToast("保存失败，请重试。", true);
      return null;
    }
  }

  async function askAgentWithQuote(quoteText, startOffset, endOffset) {
    if (!state.book || !state.section || !hasHostBridge) return;
    const text = String(quoteText || "").trim();
    if (!text) return;
    const hasProjectedObject = Boolean(state.book.projectId);
    const objectRef = hasProjectedObject
      ? {
          objectId: state.book.bookId,
          versionRef: state.book.versionRef,
        }
      : undefined;
    try {
      await hostCall("compose", {
        text: "",
        ...(objectRef ? { object: objectRef } : {}),
        quotes: [
          {
            id: nextUuid(),
            text: text.slice(0, 4000),
            label: `${state.book.title} · ${state.section.title}`.slice(0, 180),
            ...(objectRef ? { object: objectRef } : {}),
            locator: {
              sectionId: state.section.sectionId,
              sectionIndex: state.section.sectionIndex,
              start: Math.max(0, startOffset || 0),
              end: Math.max(0, endOffset || text.length),
            },
          },
        ],
      });
      hideAllPopovers();
      window.getSelection()?.removeAllRanges();
      showToast("已加入对话输入框");
    } catch {
      showToast("加入对话失败，请重试。", true);
    }
  }

  function computeAnchorForSelection(prose, start, end) {
    const fullText = (prose && prose.textContent) || "";
    const s = Math.max(0, Math.min(start || 0, fullText.length));
    const e = Math.max(s, Math.min(end || s, fullText.length));
    const prefix = fullText.slice(Math.max(0, s - 80), s);
    const suffix = fullText.slice(e, Math.min(fullText.length, e + 80));
    return {
      start: s,
      end: e,
      prefix,
      suffix,
      ...(state.section && state.section.sectionId
        ? { field: String(state.section.sectionId).slice(0, 500) }
        : {}),
    };
  }

  function syncDiscussionsVisibility() {
    const btnSel = el("btnSelDiscuss");
    const btnMark = el("btnMarkDiscuss");
    if (btnSel) btnSel.hidden = !state.discussionsEnabled;
    if (btnMark) btnMark.hidden = !state.discussionsEnabled;
  }

  async function loadBookDiscussions(bookId, append) {
    if (!hasHostBridge || !state.discussionsEnabled || !bookId) return;
    if (!state.book || state.book.bookId !== bookId) return;
    try {
      const payload = {
        action: "list",
        objectId: bookId,
        versionRef: state.book.versionRef || "1",
        title: String(state.book.title || "阅读").slice(0, 180),
        limit: 50,
      };
      if (append && state.discussionsNextCursor) {
        payload.before = state.discussionsNextCursor;
      }
      const res = await hostCall("discussions", payload);
      if (!state.book || state.book.bookId !== bookId) return;
      if (!res || res.enabled === false) {
        if (!append) {
          state.discussions = [];
          state.discussionsNextCursor = null;
        }
        return;
      }
      const items = Array.isArray(res.items) ? res.items : [];
      const nextCursor = res.nextCursor || null;
      const prevSig = JSON.stringify([state.discussions, state.discussionsNextCursor]);
      if (append) {
        const seen = new Set(
          state.discussions.map(function (d) {
            return d.id;
          }),
        );
        for (const item of items) {
          if (item && item.id && !seen.has(item.id)) {
            seen.add(item.id);
            state.discussions.push(item);
          }
        }
      } else {
        state.discussions = items;
      }
      state.discussionsNextCursor = nextCursor;
      const nextSig = JSON.stringify([state.discussions, state.discussionsNextCursor]);
      if (prevSig === nextSig) return;
      if (state.mode === "read" && state.section) {
        renderSectionDom(state.section, true);
        recomputeLayout(true);
      }
      syncInspectorPanel();
      if (el("tocSheetDialog").open) renderSheetContent();
    } catch {
      // Discussions backend errors must never disrupt reading.
    }
  }

  async function openDiscussionRequest(params) {
    if (!state.book || !hasHostBridge || !state.discussionsEnabled) return;
    const rect = params.rect
      ? {
          left: params.rect.left,
          top: params.rect.top,
          width: Math.max(0, params.rect.width),
          height: Math.max(0, params.rect.height),
        }
      : undefined;
    try {
      const payload = {
        action: "open",
        objectId: state.book.bookId,
        versionRef: state.book.versionRef || "1",
        title: String(state.book.title || "阅读").slice(0, 180),
        ...(params.label ? { label: String(params.label).slice(0, 180) } : {}),
        ...(params.discussionId ? { discussionId: params.discussionId } : {}),
        ...(params.text ? { text: String(params.text).slice(0, 4000) } : {}),
        ...(params.locator ? { locator: params.locator } : {}),
        ...(params.anchor ? { anchor: params.anchor } : {}),
        ...(rect ? { rect } : {}),
      };
      await hostCall("discussions", payload);
      if (!params.discussionId) {
        hideAllPopovers();
        window.getSelection()?.removeAllRanges();
      }
    } catch {
      showToast("打开讨论失败，请重试。", true);
    }
  }

  async function openDiscussionForSelection() {
    if (!state.activeSelection || !state.book || !state.section) return;
    const sel = state.activeSelection;
    const selObj = window.getSelection();
    const rect =
      selObj && selObj.rangeCount
        ? selObj.getRangeAt(0).getBoundingClientRect()
        : el("selectionPopover").getBoundingClientRect();
    const anchor = computeAnchorForSelection(el("readerProse"), sel.start, sel.end);
    await openDiscussionRequest({
      label: state.section.title,
      text: sel.text,
      locator: {
        sectionId: state.section.sectionId,
        sectionIndex: state.section.sectionIndex,
        start: Math.max(0, sel.start || 0),
        end: Math.max(0, sel.end || sel.text.length),
      },
      anchor,
      rect,
    });
  }

  async function openDiscussionForMark() {
    if (!state.activeMark || !state.book || !state.section) return;
    const mark = state.activeMark;
    const quoteText = String(mark.quote || "").trim();
    if (!quoteText) return;
    const rect = el("markPopover").getBoundingClientRect();
    const start = Math.max(0, mark.startOffset || 0);
    const end = Math.max(start, mark.endOffset || start + quoteText.length);
    const anchor = computeAnchorForSelection(el("readerProse"), start, end);
    await openDiscussionRequest({
      label: state.section.title,
      text: quoteText,
      locator: {
        sectionId: mark.sectionId || state.section.sectionId,
        sectionIndex: mark.sectionIndex ?? state.section.sectionIndex,
        start,
        end,
      },
      anchor,
      rect,
    });
  }

  async function openDiscussionById(disc, rect) {
    if (!disc || !state.book) return;
    await openDiscussionRequest({
      discussionId: disc.id,
      label: disc.label || (state.section ? state.section.title : undefined),
      text: disc.preview || disc.title,
      locator: disc.locator,
      anchor: disc.anchor,
      rect,
    });
  }

  async function jumpToDiscussion(disc) {
    if (!disc || !state.book) return;
    const targetSecId =
      (disc.locator && disc.locator.sectionId) ||
      (disc.anchor && disc.anchor.field) ||
      null;
    const targetOffset =
      (disc.locator && typeof disc.locator.start === "number"
        ? disc.locator.start
        : disc.anchor && typeof disc.anchor.start === "number"
          ? disc.anchor.start
          : 0);
    if (targetSecId && (!state.section || state.section.sectionId !== targetSecId)) {
      const snap = makeJumpSnapshot();
      await loadSection(targetSecId, {
        charOffset: targetOffset,
        highlightText: disc.preview ? disc.preview.slice(0, 60) : null,
        pushJump: snap,
      });
    } else if (disc.preview) {
      flashMatchedText(disc.preview.slice(0, 40));
    }
    requestAnimationFrame(function () {
      const span = document.querySelector(
        `.reader-discussion-span[data-discussion-id="${disc.id}"]`,
      );
      const rect = span
        ? span.getBoundingClientRect()
        : el("readerViewport").getBoundingClientRect();
      void openDiscussionById(disc, rect);
    });
  }

  // ---- Popovers Positioning ----
  function hideAllPopovers(skipToolbarSync) {
    const typoPop = el("typographyPopover");
    const wasTypoOpen = Boolean(typoPop && !typoPop.hidden);
    el("selectionPopover").hidden = true;
    el("selNoteForm").hidden = true;
    el("markPopover").hidden = true;
    el("footnotePopover").hidden = true;
    if (typoPop) typoPop.hidden = true;
    state.activeSelection = null;
    state.activeMark = null;
    state.activeFootnoteTarget = null;
    if (wasTypoOpen && !skipToolbarSync) syncToolbar();
  }

  function positionPopoverNearRect(popover, rect) {
    popover.hidden = false;
    const pw = popover.offsetWidth || 280;
    const ph = popover.offsetHeight || 48;
    const left = clamp(rect.left + rect.width / 2 - pw / 2, 12, window.innerWidth - pw - 12);
    let top = rect.top - ph - 10;
    if (top < 12) top = Math.min(rect.bottom + 10, window.innerHeight - ph - 12);
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  }

  function openMarkPopover(mark, rect) {
    hideAllPopovers();
    state.activeMark = mark;
    el("markPopoverBadge").textContent =
      mark.createdBy === "agent" ? "AI 批注" : markKindLabel(mark.kind);
    el("markPopoverQuote").textContent = mark.quote || "";
    el("markPopoverNote").value = mark.note || "";
    document.querySelectorAll("[data-mark-color]").forEach(function (btn) {
      btn.classList.toggle("is-selected", btn.getAttribute("data-mark-color") === mark.color);
    });
    positionPopoverNearRect(el("markPopover"), rect);
  }

  // ---- Full-Book Search Dialog ----
  function openSearchDialog(defaultScope) {
    hideAllPopovers();
    state.searchScope =
      defaultScope || (state.mode === "read" && state.book ? "book" : "all");
    el("btnScopeBook").disabled = !state.book;
    el("btnScopeBook").classList.toggle("is-active", state.searchScope === "book");
    el("btnScopeAll").classList.toggle("is-active", state.searchScope === "all");
    const dlg = el("searchDialog");
    if (!dlg.open) dlg.showModal();
    setTimeout(function () {
      el("searchInput").focus();
      el("searchInput").select();
    }, 20);
  }

  async function runSearch(append) {
    const query = el("searchInput").value.trim();
    if (!query) return;
    if (!append) {
      state.searchQuery = query;
      state.searchMatches = [];
      state.searchCursor = null;
      el("searchResults").innerHTML = "";
      el("searchResults").scrollTop = 0;
      el("searchCount").textContent = "搜索中…";
    }
    state.searchLoading = true;
    try {
      const params = {
        query,
        limit: 25,
      };
      if (state.searchScope === "book" && state.book) {
        params.bookId = state.book.bookId;
      }
      if (append && state.searchCursor) {
        params.afterBookId = state.searchCursor.bookId;
        params.afterSectionIndex = state.searchCursor.sectionIndex;
      }
      const res = await invokeRead("books.search", params);
      const matches = (res && res.matches) || [];
      state.searchMatches = append ? state.searchMatches.concat(matches) : matches;
      state.searchCursor = (res && res.nextCursor) || null;
      renderSearchResults();
    } catch {
      el("searchCount").textContent = "搜索失败";
      showToast("搜索失败，请重试。", true);
    } finally {
      state.searchLoading = false;
    }
  }

  function appendHighlightedSnippet(container, snippet, needle) {
    const text = String(snippet || "");
    const q = String(needle || "").trim();
    if (!q) {
      container.textContent = text;
      return;
    }
    const lowerText = text.toLowerCase();
    const lowerQ = q.toLowerCase();
    let pos = 0;
    let idx;
    while ((idx = lowerText.indexOf(lowerQ, pos)) !== -1) {
      if (idx > pos) {
        container.appendChild(document.createTextNode(text.slice(pos, idx)));
      }
      const mark = document.createElement("mark");
      mark.textContent = text.slice(idx, idx + q.length);
      container.appendChild(mark);
      pos = idx + q.length;
    }
    if (pos < text.length) {
      container.appendChild(document.createTextNode(text.slice(pos)));
    }
  }

  function renderSearchResults() {
    const list = el("searchResults");
    list.textContent = "";
    el("searchCount").textContent = state.searchMatches.length
      ? `找到 ${state.searchMatches.length}${state.searchCursor ? "+" : ""} 处`
      : "没有找到相关内容";
    el("searchMoreWrap").hidden = !state.searchCursor;

    if (!state.searchMatches.length) {
      const p = document.createElement("p");
      p.className = "search-hint";
      p.textContent = `未找到包含「${state.searchQuery}」的内容。`;
      list.appendChild(p);
      return;
    }

    for (const m of state.searchMatches) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "search-hit";
      const title = document.createElement("span");
      title.className = "search-hit-title";
      title.textContent =
        state.searchScope === "all"
          ? `${m.bookTitle} · ${m.sectionTitle}`
          : m.sectionTitle;
      const snip = document.createElement("span");
      snip.className = "search-hit-snippet";
      appendHighlightedSnippet(snip, m.snippet, state.searchQuery);
      btn.appendChild(title);
      btn.appendChild(snip);
      btn.addEventListener("click", function () {
        el("searchDialog").close();
        const jumpSnap =
          state.mode === "read" && state.book && state.book.bookId === m.bookId
            ? makeJumpSnapshot()
            : undefined;
        if (state.mode === "read" && state.book && state.book.bookId === m.bookId) {
          void loadSection(m.sectionId, {
            charOffset: m.charOffset,
            highlightText: state.searchQuery,
            pushJump: jumpSnap,
          });
        } else {
          void openBook(m.bookId, {
            sectionId: m.sectionId,
            charOffset: m.charOffset,
            highlightText: state.searchQuery,
          });
        }
      });
      list.appendChild(btn);
    }
  }

  // ---- Mobile / Quick TOC & Marks Sheet ----
  function openSheet(tab) {
    if (!state.book) return;
    hideAllPopovers();
    state.inspectorTab = tab || state.inspectorTab;
    if (
      state.inspectorTab === "toc" &&
      state.section &&
      state.tocTotal > state.TOC_PAGE_SIZE &&
      !state.tocItems.some(function (t) {
        return t.sectionId === state.section.sectionId;
      })
    ) {
      const autoOffset =
        Math.floor(state.section.sectionIndex / state.TOC_PAGE_SIZE) *
        state.TOC_PAGE_SIZE;
      void loadTocPage(autoOffset, { scrollToActive: true });
    }
    renderSheetContent();
    const dlg = el("tocSheetDialog");
    if (!dlg.open) dlg.showModal();
    if (state.inspectorTab === "toc") {
      requestAnimationFrame(function () {
        const activeBtn = el("sheetBody").querySelector(".sheet-toc-btn.is-active");
        if (activeBtn && typeof activeBtn.scrollIntoView === "function") {
          activeBtn.scrollIntoView({ block: "center" });
        }
      });
    }
  }

  function renderSheetContent() {
    el("sheetTabToc").classList.toggle("is-active", state.inspectorTab === "toc");
    el("sheetTabMarks").classList.toggle("is-active", state.inspectorTab === "marks");
    const body = el("sheetBody");
    body.textContent = "";
    const moreWrap = el("sheetMoreWrap");

    if (state.inspectorTab === "toc") {
      if (!state.tocItems.length) {
        const p = document.createElement("p");
        p.className = "search-hint";
        p.textContent = "本书暂无目录。";
        body.appendChild(p);
        moreWrap.hidden = true;
        return;
      }
      const curSecId = state.section ? state.section.sectionId : "";
      for (const node of state.tocItems) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "sheet-toc-btn" + (node.sectionId === curSecId ? " is-active" : "");
        btn.setAttribute("data-level", String(Math.min(3, Math.max(1, node.level || 1))));
        const spanTitle = document.createElement("span");
        spanTitle.textContent = node.title;
        btn.appendChild(spanTitle);
        if (node.pageNumber) {
          const pg = document.createElement("span");
          pg.textContent = `P${node.pageNumber}`;
          pg.className = "book-progress-pct";
          btn.appendChild(pg);
        }
        btn.addEventListener("click", function () {
          el("tocSheetDialog").close();
          const snap = makeJumpSnapshot();
          void loadSection(node.sectionId, { charOffset: 0, pushJump: snap });
        });
        body.appendChild(btn);
      }
      const hasPrevToc = state.tocPageOffset > 0;
      const hasNextToc = state.tocPageOffset + state.tocItems.length < state.tocTotal;
      el("btnSheetPrev").hidden = !hasPrevToc;
      el("btnSheetMore").hidden = !hasNextToc;
      moreWrap.hidden = !hasPrevToc && !hasNextToc;
      el("btnSheetPrev").textContent = "上一页";
      el("btnSheetMore").textContent = "下一页";
    } else {
      el("btnSheetPrev").hidden = true;
      el("btnSheetMore").hidden = false;
      const hasDisc = state.discussionsEnabled || state.discussions.length > 0;
      if (!state.marks.length && !state.discussions.length) {
        const p = document.createElement("p");
        p.className = "search-hint";
        p.textContent = "选中正文即可划线、写笔记、讨论或加入对话。";
        body.appendChild(p);
        moreWrap.hidden = true;
        return;
      }
      if (hasDisc && state.discussions.length > 0) {
        const dTitle = document.createElement("div");
        dTitle.className = "sheet-section-title";
        dTitle.textContent = `讨论（${state.discussions.length}${state.discussionsNextCursor ? "+" : ""}）`;
        body.appendChild(dTitle);
        for (const d of state.discussions) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "sheet-disc-card";
          const head = document.createElement("div");
          head.className = "sheet-disc-head";
          if (d.unread) {
            const dot = document.createElement("span");
            dot.className = "sheet-disc-unread-dot";
            dot.setAttribute("aria-label", "有新回复");
            head.appendChild(dot);
          }
          const badge = document.createElement("span");
          badge.className = "sheet-disc-badge";
          badge.textContent = d.unread ? "新回复" : "讨论";
          head.appendChild(badge);
          btn.appendChild(head);
          const q = document.createElement("div");
          q.className = "sheet-disc-quote";
          q.textContent = d.title || d.preview || "讨论";
          btn.appendChild(q);
          if (d.label || d.preview) {
            const sub = document.createElement("div");
            sub.className = "sheet-disc-sub";
            sub.textContent = d.label || d.preview;
            btn.appendChild(sub);
          }
          btn.addEventListener("click", function () {
            el("tocSheetDialog").close();
            void jumpToDiscussion(d);
          });
          body.appendChild(btn);
        }
      }
      if (state.marks.length > 0) {
        if (hasDisc && state.discussions.length > 0) {
          const mTitle = document.createElement("div");
          mTitle.className = "sheet-section-title";
          mTitle.textContent = `笔记与书签（${state.marks.length}${state.marksNextCursor ? "+" : ""}）`;
          body.appendChild(mTitle);
        }
        for (const m of state.marks) {
          const card = document.createElement("div");
          card.className = "sheet-mark-card";
          const head = document.createElement("div");
          head.className = "sheet-mark-head";
          const badge = document.createElement("span");
          badge.className = "mark-badge";
          badge.textContent = markKindLabel(m.kind);
          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "btn btn-ghost btn-sm is-danger";
          delBtn.textContent = "删除";
          delBtn.addEventListener("click", function () {
            void deleteMarkById(m.markId);
          });
          head.appendChild(badge);
          head.appendChild(delBtn);

          const jumpBtn = document.createElement("button");
          jumpBtn.type = "button";
          jumpBtn.className = "sheet-mark-jump";
          const quoteEl = document.createElement("div");
          quoteEl.className = "sheet-mark-quote";
          quoteEl.textContent = m.quote || `书签 · 第 ${m.sectionIndex + 1} 节`;
          jumpBtn.appendChild(quoteEl);
          if (m.note) {
            const noteEl = document.createElement("div");
            noteEl.className = "sheet-mark-note";
            noteEl.textContent = m.note;
            jumpBtn.appendChild(noteEl);
          }
          jumpBtn.addEventListener("click", function () {
            el("tocSheetDialog").close();
            const snap = makeJumpSnapshot();
            void loadSection(m.sectionId, {
              charOffset: m.startOffset || 0,
              highlightText: m.quote ? m.quote.slice(0, 60) : null,
              pushJump: snap,
            });
          });

          card.appendChild(head);
          card.appendChild(jumpBtn);
          body.appendChild(card);
        }
      }
      moreWrap.hidden = !(state.marksNextCursor || state.discussionsNextCursor);
      el("btnSheetMore").textContent = state.marksNextCursor
        ? "查看更多笔记"
        : "查看更多讨论";
    }
  }

  async function deleteMarkById(markId) {
    if (!state.book) return;
    try {
      await invokeWrite("books.marks.delete", {
        bookId: state.book.bookId,
        markId,
      });
      state.marks = state.marks.filter(function (m) {
        return m.markId !== markId;
      });
      if (state.section) {
        state.section.marks = (state.section.marks || []).filter(function (m) {
          return m.markId !== markId;
        });
        putCachedSection(state.book.bookId, state.section);
        renderSectionDom(state.section, true);
        recomputeLayout(true);
      } else {
        invalidateBookSectionCache(state.book.bookId);
      }
      syncInspectorPanel();
      if (el("tocSheetDialog").open) renderSheetContent();
      showToast("已删除");
    } catch {
      showToast("删除失败。", true);
    }
  }

  // ---- Handle Host Actions ----
  function handleToolbarAction(actionId) {
    if (actionId === "import") {
      el("fileInput").click();
    } else if (actionId === "refresh") {
      void loadShelf(false);
    } else if (actionId === "shelf") {
      switchView("shelf");
      queueSaveState({ view: "shelf" }, true);
      saveLastSession({ mode: "shelf", updatedAt: Date.now() }, true);
      if (state.shelfBooks.length > 0) {
        renderShelf();
      } else {
        void loadShelf(false);
      }
    } else if (actionId === "search") {
      openSearchDialog();
    } else if (actionId === "bookmark") {
      if (state.section) {
        const snippet = String(state.section.plainText || "")
          .slice(currentCharOffset(), currentCharOffset() + 48)
          .replace(/\s+/g, " ")
          .trim();
        void createMark("bookmark", "cyan", "", snippet || state.section.title, currentCharOffset(), currentCharOffset());
      }
    } else if (actionId === "typography") {
      const pop = el("typographyPopover");
      const nextHidden = !pop.hidden;
      hideAllPopovers(true);
      pop.hidden = nextHidden;
      syncToolbar();
    } else if (actionId === "sheet") {
      openSheet(state.inspectorTab);
    }
  }

  function handleInspectorAction(actionId) {
    if (!actionId) return;
    if (actionId === "tab_toc") {
      state.inspectorTab = "toc";
      syncInspectorPanel();
    } else if (actionId === "tab_marks") {
      state.inspectorTab = "marks";
      syncInspectorPanel();
    } else if (actionId.startsWith("toc:page:")) {
      const next = Number(actionId.slice("toc:page:".length));
      if (Number.isFinite(next)) void loadTocPage(next);
    } else if (actionId.startsWith("toc:jump:")) {
      const sectionId = actionId.slice("toc:jump:".length);
      const snap = makeJumpSnapshot();
      void loadSection(sectionId, { charOffset: 0, pushJump: snap });
    } else if (actionId.startsWith("mark:jump:")) {
      const markId = actionId.slice("mark:jump:".length);
      const mark = state.marks.find(function (m) {
        return m.markId === markId;
      });
      if (mark) {
        const snap = makeJumpSnapshot();
        void loadSection(mark.sectionId, {
          charOffset: mark.startOffset || 0,
          highlightText: mark.quote ? mark.quote.slice(0, 60) : null,
          pushJump: snap,
        });
      }
    } else if (actionId.startsWith("mark:delete:")) {
      void deleteMarkById(actionId.slice("mark:delete:".length));
    } else if (actionId === "marks:more") {
      void loadMoreMarks();
    } else if (actionId.startsWith("disc:open:")) {
      const discId = actionId.slice("disc:open:".length);
      const disc = state.discussions.find(function (d) {
        return d.id === discId;
      });
      if (disc) void jumpToDiscussion(disc);
    } else if (actionId === "disc:more") {
      if (state.book) void loadBookDiscussions(state.book.bookId, true);
    } else if (actionId.startsWith("discussion:jump:")) {
      const rest = actionId.slice("discussion:jump:".length);
      const parts = rest.split(":");
      const bookId = parts[0];
      const sectionId = parts[1] || undefined;
      const offset = parts[2] !== undefined ? Number(parts[2]) || 0 : 0;
      if (bookId) {
        if (state.book && state.book.bookId === bookId && state.mode === "read") {
          const snap = makeJumpSnapshot();
          if (sectionId && (!state.section || state.section.sectionId !== sectionId)) {
            void loadSection(sectionId, { charOffset: offset, pushJump: snap });
          } else {
            restorePosition(offset, null, false);
          }
        } else {
          void openBook(bookId, { sectionId, charOffset: offset });
        }
      }
    }
  }

  // ---- Event Bindings ----
  function bindEvents() {
    bindDialogLightDismiss(el("searchDialog"));
    bindDialogLightDismiss(el("tocSheetDialog"));
    bindDialogLightDismiss(el("confirmDeleteDialog"));

    el("fileInput").addEventListener("change", function (ev) {
      void handleImportFiles(ev.target.files);
      ev.target.value = "";
    });

    el("btnShelfImport").addEventListener("click", function () {
      el("fileInput").click();
    });
    el("btnEmptyImport").addEventListener("click", function () {
      el("fileInput").click();
    });
    el("btnShelfSearchAll").addEventListener("click", function () {
      openSearchDialog("all");
    });

    el("tabShelfActive").addEventListener("click", function () {
      state.shelfArchived = false;
      el("tabShelfActive").classList.add("is-active");
      el("tabShelfActive").setAttribute("aria-selected", "true");
      el("tabShelfArchived").classList.remove("is-active");
      el("tabShelfArchived").setAttribute("aria-selected", "false");
      el("shelfView").scrollTop = 0;
      void loadShelf(false);
    });
    el("tabShelfArchived").addEventListener("click", function () {
      state.shelfArchived = true;
      el("tabShelfArchived").classList.add("is-active");
      el("tabShelfArchived").setAttribute("aria-selected", "true");
      el("tabShelfActive").classList.remove("is-active");
      el("tabShelfActive").setAttribute("aria-selected", "false");
      el("shelfView").scrollTop = 0;
      void loadShelf(false);
    });

    el("shelfFilterInput").addEventListener("input", function (ev) {
      state.shelfFilter = ev.target.value || "";
      renderShelf();
    });
    el("btnShelfMore").addEventListener("click", function () {
      void loadShelf(true);
    });

    // Delete dialog
    el("btnDeleteCancel").addEventListener("click", function () {
      state.pendingDeleteBook = null;
      el("confirmDeleteDialog").close();
    });
    el("btnDeleteConfirm").addEventListener("click", function () {
      void executeDeleteBook();
    });

    // Drag and Drop import
    window.addEventListener("dragenter", function (ev) {
      if (!ev.dataTransfer || !Array.from(ev.dataTransfer.types).includes("Files")) return;
      ev.preventDefault();
      state.dragDepth++;
      el("dropOverlay").hidden = false;
    });
    window.addEventListener("dragover", function (ev) {
      if (!ev.dataTransfer || !Array.from(ev.dataTransfer.types).includes("Files")) return;
      ev.preventDefault();
    });
    window.addEventListener("dragleave", function () {
      state.dragDepth = Math.max(0, state.dragDepth - 1);
      if (state.dragDepth === 0) el("dropOverlay").hidden = true;
    });
    window.addEventListener("drop", function (ev) {
      if (!ev.dataTransfer || !ev.dataTransfer.files || !ev.dataTransfer.files.length) return;
      ev.preventDefault();
      state.dragDepth = 0;
      el("dropOverlay").hidden = true;
      void handleImportFiles(ev.dataTransfer.files);
    });

    // Reader navigation
    el("btnTurnPrev").addEventListener("click", turnPrev);
    el("btnTurnNext").addEventListener("click", turnNext);
    el("btnFooterPrev").addEventListener("click", turnPrev);
    el("btnFooterNext").addEventListener("click", turnNext);
    el("readerViewport").addEventListener("click", function (ev) {
      if (state.mode !== "read") return;
      const target = ev.target;
      if (!(target instanceof Element)) return;
      if (target.closest("button, a, input, textarea, .floating-popover, .reader-bottom-hud, .reader-mark-span, .reader-discussion-span")) {
        return;
      }
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      if (state.prefs.layout === "pages" && !target.closest("#readerPageClip")) {
        const rect = el("readerViewport").getBoundingClientRect();
        if (ev.clientX < rect.left + rect.width / 2) turnPrev();
        else turnNext();
        return;
      }
      toggleBottomHud();
    });

    // Auto-hide HUD: reveal on bottom hover or keyboard focus.
    const readerViewEl = el("readerView");
    const bottomHudEl = el("readerBottomHud");
    if (readerViewEl && bottomHudEl) {
      readerViewEl.addEventListener("mousemove", function (ev) {
        if (state.mode !== "read") return;
        const rect = readerViewEl.getBoundingClientRect();
        const distFromBottom = rect.bottom - ev.clientY;
        if (distFromBottom >= 0 && distFromBottom <= 145) {
          state.hudHovering = true;
          showBottomHud();
        } else if (distFromBottom > 165 && !bottomHudEl.matches(":hover")) {
          if (state.hudHovering) {
            state.hudHovering = false;
            hideBottomHud(650);
          }
        }
      });
      readerViewEl.addEventListener("mouseleave", function () {
        state.hudHovering = false;
        hideBottomHud(500);
      });
      bottomHudEl.addEventListener("mouseenter", function () {
        state.hudHovering = true;
        showBottomHud();
      });
      bottomHudEl.addEventListener("mouseleave", function () {
        state.hudHovering = false;
        hideBottomHud(650);
      });
      bottomHudEl.addEventListener("focusin", function () {
        showBottomHud();
      });
      bottomHudEl.addEventListener("focusout", function () {
        setTimeout(function () {
          if (!hudHasFocus() && !state.hudHovering && !state.progressScrubbing) {
            hideBottomHud(400);
          }
        }, 0);
      });
    }
    el("btnScrollPrev").addEventListener("click", function () {
      if (state.section && state.section.prevSection) {
        void loadSection(state.section.prevSection.sectionId, { charOffset: 0 });
      }
    });
    el("btnScrollNext").addEventListener("click", function () {
      if (state.section && state.section.nextSection) {
        void loadSection(state.section.nextSection.sectionId, { charOffset: 0 });
      }
    });
    el("btnLoadMoreChunk").addEventListener("click", function () {
      void loadMoreSectionChunk();
    });
    el("btnFooterChapter").addEventListener("click", function () {
      openSheet("toc");
    });
    el("btnJumpBack").addEventListener("click", function () {
      void jumpBack();
    });

    // Interactive Reading Progress Scrubber
    const progressRange = el("readerProgressRange");
    const progressWrap = el("readerProgressWrap");
    if (progressRange && progressWrap) {
      syncRangeVisual(progressRange);
      const startScrub = function () {
        state.progressScrubbing = true;
        progressWrap.classList.add("is-scrubbing");
      };
      progressRange.addEventListener("pointerdown", startScrub);
      progressRange.addEventListener("touchstart", startScrub, { passive: true });
      progressRange.addEventListener("input", function () {
        state.progressScrubbing = true;
        progressWrap.classList.add("is-scrubbing");
        syncRangeVisual(progressRange);
        updateScrubTooltip(progressRange);
      });
      progressRange.addEventListener("change", function () {
        const frac = clamp((Number(progressRange.value) || 0) / 1000, 0, 1);
        endProgressScrub();
        seekToBookProgress(frac);
      });
      progressRange.addEventListener("pointerup", endProgressScrub);
      progressRange.addEventListener("pointercancel", endProgressScrub);
      progressRange.addEventListener("blur", endProgressScrub);
    }

    // PDF Controls
    el("btnPdfPrev").addEventListener("click", function () {
      if (state.section && state.section.prevSection) {
        void loadSection(state.section.prevSection.sectionId, { charOffset: 0 });
      }
    });
    el("btnPdfNext").addEventListener("click", function () {
      if (state.section && state.section.nextSection) {
        void loadSection(state.section.nextSection.sectionId, { charOffset: 0 });
      }
    });
    el("pdfPageInput").addEventListener("change", async function (ev) {
      if (!state.book) return;
      const targetPage = Math.max(1, Number(ev.target.value) || 1);
      const idx = Math.min((state.book.sectionCount || 1) - 1, targetPage - 1);
      try {
        const meta = await invokeRead("books.get", {
          bookId: state.book.bookId,
          afterTocIndex: -1,
          tocLimit: 1,
          afterSectionIndex: idx - 1,
          sectionLimit: 1,
        });
        const secItem = meta && meta.sections && meta.sections.items && meta.sections.items[0];
        if (secItem) {
          const snap = makeJumpSnapshot();
          void loadSection(secItem.sectionId, { charOffset: 0, pushJump: snap });
        }
      } catch {
        showToast("跳转页码失败。", true);
      }
    });
    el("btnPdfDownload").addEventListener("click", async function () {
      if (!state.book || !state.book.blobId) return;
      try {
        const ticket = await hostCall("blobs", {
          action: "openReadUrl",
          blobId: state.book.blobId,
        });
        const resp = await fetch(ticket.readUrl);
        if (!resp.ok) throw new Error("download_failed");
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = ticket.fileName || `${state.book.title}.pdf`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () {
          URL.revokeObjectURL(url);
        }, 1500);
      } catch {
        showToast("下载原文件失败。", true);
      }
    });

    // Scroll progress in continuous scroll mode
    el("readerViewport").addEventListener(
      "scroll",
      function () {
        if (state.prefs.layout === "scroll" && state.mode === "read") {
          scheduleSaveProgress();
          persistViewState(false);
          syncSurfaceContext(false);
        }
      },
      { passive: true },
    );

    // Gesture-locked single-page turn for trackpad/mouse wheel in paginated mode.
    el("readerViewport").addEventListener(
      "wheel",
      function (ev) {
        if (state.mode !== "read" || state.prefs.layout !== "pages") return;
        if (ev.ctrlKey || ev.metaKey) return;
        ev.preventDefault();

        const scale =
          ev.deltaMode === 1 ? 32 : ev.deltaMode === 2 ? 400 : 1;
        const dx = ev.deltaX * scale;
        const dy = ev.deltaY * scale;
        const delta = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
        const abs = Math.abs(delta);
        if (abs < 0.5) return;
        const dir = Math.sign(delta);
        const now = Date.now();

        if (state.wheelIdleTimer) clearTimeout(state.wheelIdleTimer);
        state.wheelIdleTimer = setTimeout(function () {
          state.wheelIdleTimer = null;
          state.wheelLocked = false;
          state.wheelLockDir = 0;
          state.wheelAccum = 0;
          state.wheelLastAbs = 0;
          state.wheelMinAbsSinceLock = Infinity;
        }, 180);

        if (state.wheelLocked) {
          const reversed =
            dir !== state.wheelLockDir &&
            abs >= 16 &&
            now - state.wheelLastTurnAt >= 260;
          const reaccelerated =
            state.wheelMinAbsSinceLock <= 6 &&
            abs >= 28 &&
            abs > state.wheelLastAbs * 2.2 &&
            now - state.wheelLastTurnAt >= 360;
          if (!reversed && !reaccelerated) {
            state.wheelLastAbs = abs;
            state.wheelMinAbsSinceLock = Math.min(
              state.wheelMinAbsSinceLock,
              abs,
            );
            return;
          }
          state.wheelLocked = false;
          state.wheelAccum = 0;
        }

        if (state.wheelAccum !== 0 && Math.sign(state.wheelAccum) !== dir) {
          state.wheelAccum = 0;
        }
        state.wheelAccum += delta;
        state.wheelLastAbs = abs;

        if (Math.abs(state.wheelAccum) >= 36) {
          const turnDir = Math.sign(state.wheelAccum);
          state.wheelLocked = true;
          state.wheelLockDir = turnDir;
          state.wheelMinAbsSinceLock = abs;
          state.wheelLastTurnAt = now;
          state.wheelAccum = 0;
          if (turnDir > 0) turnNext();
          else turnPrev();
        }
      },
      { passive: false },
    );

    // Touch swipe in paginated mode
    let touchStartX = 0;
    let touchStartY = 0;
    el("readerViewport").addEventListener(
      "touchstart",
      function (ev) {
        if (!ev.touches.length) return;
        touchStartX = ev.touches[0].clientX;
        touchStartY = ev.touches[0].clientY;
      },
      { passive: true },
    );
    el("readerViewport").addEventListener(
      "touchend",
      function (ev) {
        if (state.mode !== "read" || state.prefs.layout !== "pages") return;
        if (!ev.changedTouches.length) return;
        const dx = ev.changedTouches[0].clientX - touchStartX;
        const dy = ev.changedTouches[0].clientY - touchStartY;
        if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          const sel = window.getSelection();
          if (sel && !sel.isCollapsed) return;
          if (dx < 0) turnNext();
          else turnPrev();
        }
      },
      { passive: true },
    );

    // Click inside prose: existing marks & EPUB footnotes
    el("readerProse").addEventListener("click", function (ev) {
      const target = ev.target;
      if (!(target instanceof Element)) return;

      const noteLink = target.closest('a[data-noteref="true"], a[href^="#reader:"]');
      if (noteLink) {
        ev.preventDefault();
        const href = noteLink.getAttribute("href") || "";
        const m = /^#reader:([^:]+):(.*)$/.exec(href);
        const rect = noteLink.getBoundingClientRect();
        if (m) {
          const [, secId, anchor] = m;
          state.activeFootnoteTarget = { sectionId: secId, anchor };
          el("footnoteBody").textContent = "正在打开注释…";
          positionPopoverNearRect(el("footnotePopover"), rect);
          void invokeRead("books.read-section", {
            bookId: state.book.bookId,
            sectionId: secId,
            offset: 0,
            limit: 40000,
          })
            .then(function (sec) {
              const txt = sec ? String(sec.plainText || "") : "";
              el("footnoteBody").textContent = txt.slice(0, 360) || "暂无注释内容";
            })
            .catch(function () {
              el("footnoteBody").textContent = "未能加载注释。";
            });
        }
        return;
      }

      const discEl = target.closest(".reader-discussion-span");
      if (discEl) {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        const discId = discEl.getAttribute("data-discussion-id");
        const disc = state.discussions.find(function (x) {
          return x.id === discId;
        });
        if (disc) {
          void openDiscussionById(disc, discEl.getBoundingClientRect());
        }
        return;
      }

      const markEl = target.closest(".reader-mark-span");
      if (markEl) {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        const markId = markEl.getAttribute("data-mark-id");
        const mark =
          state.marks.find(function (x) {
            return x.markId === markId;
          }) ||
          ((state.section && state.section.marks) || []).find(function (x) {
            return x.markId === markId;
          });
        if (mark) {
          openMarkPopover(mark, markEl.getBoundingClientRect());
        }
      }
    });

    // Selection popover trigger
    const handleSelectionEnd = function () {
      if (state.mode !== "read") return;
      setTimeout(function () {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || !sel.rangeCount) return;
        const range = sel.getRangeAt(0);
        const prose = el("readerProse");
        if (!prose.contains(range.commonAncestorContainer)) return;
        const text = sel.toString().trim();
        if (!text) return;
        const offsets = computeSelectionOffsets(prose, range);
        if (!offsets) return;
        state.activeSelection = offsets;
        el("selNoteForm").hidden = true;
        positionPopoverNearRect(
          el("selectionPopover"),
          range.getBoundingClientRect(),
        );
      }, 20);
    };
    el("readerProse").addEventListener("mouseup", handleSelectionEnd);
    el("readerProse").addEventListener("touchend", handleSelectionEnd);

    // Selection popover buttons
    document.querySelectorAll("[data-color]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        const color = btn.getAttribute("data-color") || "amber";
        void createMark("highlight", color, "").then(function () {
          hideAllPopovers();
          window.getSelection()?.removeAllRanges();
        });
      });
    });
    el("btnSelNote").addEventListener("click", function () {
      el("selNoteForm").hidden = false;
      el("selNoteInput").value = "";
      el("selNoteInput").focus();
    });
    el("btnSelNoteCancel").addEventListener("click", function () {
      el("selNoteForm").hidden = true;
    });
    el("btnSelNoteSubmit").addEventListener("click", function () {
      const note = el("selNoteInput").value.trim();
      void createMark("note", "amber", note).then(function () {
        hideAllPopovers();
        window.getSelection()?.removeAllRanges();
      });
    });
    el("selNoteInput").addEventListener("keydown", function (ev) {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
        ev.preventDefault();
        el("btnSelNoteSubmit").click();
      }
    });
    el("btnSelDiscuss").addEventListener("click", function () {
      void openDiscussionForSelection();
    });
    el("btnSelAsk").addEventListener("click", function () {
      if (!state.activeSelection) return;
      void askAgentWithQuote(
        state.activeSelection.text,
        state.activeSelection.start,
        state.activeSelection.end,
      );
    });
    el("btnSelCopy").addEventListener("click", async function () {
      if (!state.activeSelection) return;
      try {
        if (hasHostBridge) {
          await hostCall("copyText", {
            text: state.activeSelection.text.slice(0, 4096),
          });
        } else {
          await navigator.clipboard.writeText(state.activeSelection.text);
        }
        showToast("已复制选中文本");
      } catch {
        showToast("复制失败。", true);
      }
      hideAllPopovers();
      window.getSelection()?.removeAllRanges();
    });

    // Mark popover buttons
    document.querySelectorAll("[data-mark-color]").forEach(function (btn) {
      btn.addEventListener("click", async function () {
        if (!state.activeMark || !state.book) return;
        const color = btn.getAttribute("data-mark-color") || "amber";
        try {
          const updated = await invokeWrite("books.marks.update", {
            bookId: state.book.bookId,
            markId: state.activeMark.markId,
            color,
          });
          if (updated) {
            state.activeMark.color = updated.color;
            document.querySelectorAll("[data-mark-color]").forEach(function (b) {
              b.classList.toggle("is-selected", b.getAttribute("data-mark-color") === color);
            });
            document
              .querySelectorAll(`[data-mark-id="${state.activeMark.markId}"]`)
              .forEach(function (node) {
                node.setAttribute("data-color", color);
              });
          }
        } catch {
          showToast("更改颜色失败。", true);
        }
      });
    });
    el("btnMarkSave").addEventListener("click", async function () {
      if (!state.activeMark || !state.book) return;
      const note = el("markPopoverNote").value;
      try {
        const updated = await invokeWrite("books.marks.update", {
          bookId: state.book.bookId,
          markId: state.activeMark.markId,
          note,
        });
        if (updated) {
          const idx = state.marks.findIndex(function (x) {
            return x.markId === updated.markId;
          });
          if (idx >= 0) state.marks[idx] = updated;
          syncInspectorPanel();
          showToast("已更新笔记");
        }
        hideAllPopovers();
      } catch {
        showToast("保存失败。", true);
      }
    });
    el("btnMarkDiscuss").addEventListener("click", function () {
      void openDiscussionForMark();
    });
    el("btnMarkAsk").addEventListener("click", function () {
      if (!state.activeMark) return;
      void askAgentWithQuote(
        state.activeMark.quote,
        state.activeMark.startOffset,
        state.activeMark.endOffset,
      );
    });
    el("btnMarkDelete").addEventListener("click", function () {
      if (!state.activeMark) return;
      const id = state.activeMark.markId;
      hideAllPopovers();
      void deleteMarkById(id);
    });

    // Footnote popover
    el("btnFootnoteClose").addEventListener("click", hideAllPopovers);
    el("btnFootnoteJump").addEventListener("click", function () {
      if (!state.activeFootnoteTarget) return;
      const target = state.activeFootnoteTarget;
      const snap = makeJumpSnapshot();
      hideAllPopovers();
      void loadSection(target.sectionId, { charOffset: 0, pushJump: snap });
    });

    // Typography popover
    el("btnTypoClose").addEventListener("click", hideAllPopovers);
    document.querySelectorAll("[data-pref-layout]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.prefs.layout = btn.getAttribute("data-pref-layout");
        applyPrefs();
        savePrefs();
      });
    });
    document.querySelectorAll("[data-pref-font]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.prefs.font = btn.getAttribute("data-pref-font");
        applyPrefs();
        savePrefs();
      });
    });
    document.querySelectorAll("[data-pref-width]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.prefs.width = btn.getAttribute("data-pref-width");
        applyPrefs();
        savePrefs();
      });
    });
    document.querySelectorAll("[data-pref-paper]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.prefs.paper = btn.getAttribute("data-pref-paper");
        applyPrefs();
        savePrefs();
      });
    });
    el("btnFontDec").addEventListener("click", function () {
      state.prefs.fontSize = clamp(state.prefs.fontSize - 1, 14, 30);
      applyPrefs();
      savePrefs();
    });
    el("btnFontInc").addEventListener("click", function () {
      state.prefs.fontSize = clamp(state.prefs.fontSize + 1, 14, 30);
      applyPrefs();
      savePrefs();
    });
    el("typoFontSizeRange").addEventListener("input", function (ev) {
      state.prefs.fontSize = clamp(Number(ev.target.value) || 19, 14, 30);
      applyPrefs();
      savePrefs();
    });
    el("typoLineHeightRange").addEventListener("input", function (ev) {
      state.prefs.lineHeight = clamp(Number(ev.target.value) || 1.88, 1.5, 2.3);
      applyPrefs();
      savePrefs();
    });
    el("typoIndentToggle").addEventListener("change", function (ev) {
      state.prefs.indent = Boolean(ev.target.checked);
      applyPrefs();
      savePrefs();
    });

    // Search Dialog
    el("btnSearchClose").addEventListener("click", function () {
      el("searchDialog").close();
    });
    el("btnScopeBook").addEventListener("click", function () {
      if (!state.book) return;
      state.searchScope = "book";
      el("btnScopeBook").classList.add("is-active");
      el("btnScopeAll").classList.remove("is-active");
      if (el("searchInput").value.trim()) void runSearch(false);
    });
    el("btnScopeAll").addEventListener("click", function () {
      state.searchScope = "all";
      el("btnScopeAll").classList.add("is-active");
      el("btnScopeBook").classList.remove("is-active");
      if (el("searchInput").value.trim()) void runSearch(false);
    });
    el("btnSearchSubmit").addEventListener("click", function () {
      void runSearch(false);
    });
    el("searchInput").addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void runSearch(false);
      }
    });
    el("btnSearchMore").addEventListener("click", function () {
      void runSearch(true);
    });

    // Sheet Dialog
    el("btnSheetClose").addEventListener("click", function () {
      el("tocSheetDialog").close();
    });
    el("sheetTabToc").addEventListener("click", function () {
      state.inspectorTab = "toc";
      renderSheetContent();
      el("sheetBody").scrollTop = 0;
    });
    el("sheetTabMarks").addEventListener("click", function () {
      state.inspectorTab = "marks";
      renderSheetContent();
      el("sheetBody").scrollTop = 0;
    });
    el("btnSheetPrev").addEventListener("click", function () {
      if (state.inspectorTab === "toc" && state.tocPageOffset > 0) {
        void loadTocPage(Math.max(0, state.tocPageOffset - state.TOC_PAGE_SIZE), {
          scrollTop: true,
        });
      }
    });
    el("btnSheetMore").addEventListener("click", function () {
      if (state.inspectorTab === "toc") {
        void loadTocPage(state.tocPageOffset + state.TOC_PAGE_SIZE, {
          scrollTop: true,
        });
      } else if (state.marksNextCursor) {
        void loadMoreMarks();
      } else if (state.book && state.discussionsNextCursor) {
        void loadBookDiscussions(state.book.bookId, true);
      }
    });

    // Dismiss floating popovers on outside click
    document.addEventListener("mousedown", function (ev) {
      const target = ev.target;
      if (!(target instanceof Element)) return;
      if (target.closest(".floating-popover")) return;
      if (target.closest(".reader-mark-span")) return;
      if (target.closest('a[data-noteref="true"], a[href^="#reader:"]')) return;
      hideAllPopovers();
    });

    // Keyboard Shortcuts
    document.addEventListener("keydown", function (ev) {
      const active = document.activeElement;
      const inInput =
        active &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.isContentEditable);

      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "f") {
        ev.preventDefault();
        openSearchDialog();
        return;
      }

      if (ev.key === "Escape") {
        hideAllPopovers();
        hideBottomHud(0);
        return;
      }

      if (inInput) return;
      if (el("searchDialog").open || el("tocSheetDialog").open || el("confirmDeleteDialog").open) {
        return;
      }
      if (state.mode !== "read") return;

      if (
        (ev.key.toLowerCase() === "i" || ev.key.toLowerCase() === "h") &&
        !ev.metaKey &&
        !ev.ctrlKey
      ) {
        ev.preventDefault();
        toggleBottomHud();
        return;
      }

      if (ev.key === "ArrowRight" || ev.key === "PageDown") {
        ev.preventDefault();
        turnNext();
      } else if (ev.key === "ArrowLeft" || ev.key === "PageUp") {
        ev.preventDefault();
        turnPrev();
      } else if (
        ev.key === " " &&
        !(active && active.tagName === "BUTTON")
      ) {
        ev.preventDefault();
        if (ev.shiftKey) turnPrev();
        else turnNext();
      } else if (ev.key.toLowerCase() === "b" && !ev.metaKey && !ev.ctrlKey) {
        ev.preventDefault();
        handleToolbarAction("bookmark");
      } else if (
        (ev.key.toLowerCase() === "t" || ev.key.toLowerCase() === "g") &&
        !ev.metaKey &&
        !ev.ctrlKey
      ) {
        ev.preventDefault();
        openSheet("toc");
      } else if (ev.key === "[" && !ev.metaKey && !ev.ctrlKey) {
        if (state.section && state.section.prevSection) {
          ev.preventDefault();
          void loadSection(state.section.prevSection.sectionId, { charOffset: 0 });
        }
      } else if (ev.key === "]" && !ev.metaKey && !ev.ctrlKey) {
        if (state.section && state.section.nextSection) {
          ev.preventDefault();
          void loadSection(state.section.nextSection.sectionId, { charOffset: 0 });
        }
      }
    });

    // ResizeObserver for instant responsive repagination
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(function () {
        if (state.mode === "read") recomputeLayout(true);
      });
      ro.observe(el("readerViewport"));
    } else {
      window.addEventListener("resize", function () {
        if (state.mode === "read") recomputeLayout(true);
      });
    }

    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        flushSaveProgress();
        flushSaveState(true);
        flushLastSession();
        return;
      }
      flushPendingHiddenRefreshes();
    });
    window.addEventListener("pagehide", function () {
      flushSaveProgress();
      flushSaveState(true);
      flushLastSession();
    });
  }

  function flushPendingHiddenRefreshes() {
    if (!state.hostActive || document.hidden) return;
    if (state.pendingLastSession) flushLastSession();
    if (state.pendingProgressPayload) flushSaveProgress();
    if (state.queuedSaveState) flushSaveState(true);
    if (pendingHiddenRefresh || state.pendingHiddenShelfRefresh || state.pendingHiddenMarksRefresh) {
      pendingHiddenRefresh = false;
      const refreshShelf = state.pendingHiddenShelfRefresh;
      const refreshMarks = state.pendingHiddenMarksRefresh;
      state.pendingHiddenShelfRefresh = false;
      state.pendingHiddenMarksRefresh = false;
      if (state.mode === "shelf" && refreshShelf) {
        void loadShelf(false);
      } else if (state.mode === "read" && state.book && refreshMarks) {
        void refreshActiveMarks();
      }
    }
    if (state.pendingHiddenDiscussionsRefresh) {
      state.pendingHiddenDiscussionsRefresh = false;
      if (state.mode === "read" && state.book && state.discussionsEnabled) {
        void loadBookDiscussions(state.book.bookId, false);
      }
    }
    if (state.pendingHiddenSyncCheck) {
      state.pendingHiddenSyncCheck = false;
      scheduleSyncStateCheck();
    }
  }

  function scheduleSyncStateCheck() {
    if (!hasHostBridge || !state.syncBootstrapped) return;
    if (document.hidden || !state.hostActive) {
      state.pendingHiddenSyncCheck = true;
      return;
    }
    if (state.syncCheckTimer) clearTimeout(state.syncCheckTimer);
    state.syncCheckTimer = setTimeout(function () {
      state.syncCheckTimer = null;
      void runSyncStateCheck();
    }, 180);
  }

  async function runSyncStateCheck() {
    if (
      !hasHostBridge ||
      !state.syncBootstrapped ||
      document.hidden ||
      !state.hostActive ||
      state.syncCheckInFlight
    ) {
      return;
    }
    state.syncCheckInFlight = true;
    try {
      const sync = await invokeRead("books.sync-state", {});
      if (!sync || typeof sync !== "object") return;

      // 1. Live reading preferences updated by Agent
      if (typeof sync.prefsSeq === "number" && sync.prefsSeq > state.lastPrefsSeq) {
        state.lastPrefsSeq = sync.prefsSeq;
        if (sync.prefs && typeof sync.prefs === "object") {
          state.prefs = Object.assign({}, DEFAULT_PREFS, state.prefs, sync.prefs);
          applyPrefs();
          savePrefs();
        }
      }

      // 2. Live navigation directive issued by Agent
      if (
        typeof sync.directiveSeq === "number" &&
        sync.directiveSeq > state.lastDirectiveSeq
      ) {
        state.lastDirectiveSeq = sync.directiveSeq;
        state.appliedDirectiveSeq = sync.directiveSeq;
        if (sync.directive && typeof sync.directive === "object") {
          await applyNavigationDirective(sync.directive, sync.directiveSeq);
        }
      }

      // 3. Marks/highlights updated by Agent
      if (typeof sync.marksSeq === "number" && sync.marksSeq > state.lastMarksSeq) {
        state.lastMarksSeq = sync.marksSeq;
        if (
          state.mode === "read" &&
          state.book &&
          (!sync.lastMarkBookId || sync.lastMarkBookId === state.book.bookId)
        ) {
          void refreshActiveMarks();
        }
      }

      // 4. Books imported, deleted, archived, or metadata edited by Agent
      if (typeof sync.booksSeq === "number" && sync.booksSeq > state.lastBooksSeq) {
        state.lastBooksSeq = sync.booksSeq;
        if (state.mode === "shelf") {
          void loadShelf(false);
        } else if (state.book) {
          const curBookId = state.book.bookId;
          const detail = await invokeRead("books.get", {
            bookId: curBookId,
            afterTocIndex: -1,
            tocLimit: 1,
            afterSectionIndex: -1,
            sectionLimit: 1,
          }).catch(function () {
            return null;
          });
          if (!detail || !detail.book) {
            invalidateBookSectionCache(curBookId);
            state.book = null;
            state.section = null;
            switchView("shelf");
            queueSaveState({ view: "shelf" }, true);
            saveLastSession({ mode: "shelf", updatedAt: Date.now() }, true);
            void loadShelf(false);
          } else {
            state.book = detail.book;
            syncSurfaceContext(true);
            syncInspectorPanel();
          }
        }
      }
    } catch {
      // Ignore transient sync check errors.
    } finally {
      state.syncCheckInFlight = false;
    }
  }

  async function applyNavigationDirective(directive, directiveSeq) {
    if (!directive || typeof directive !== "object") return;
    if (directive.action === "shelf") {
      switchView("shelf");
      queueSaveState({ view: "shelf" }, true);
      saveLastSession(
        {
          mode: "shelf",
          appliedDirectiveSeq: directiveSeq,
          updatedAt: Date.now(),
        },
        true,
      );
      void loadShelf(false);
      return;
    }
    if (directive.action === "back") {
      await jumpBack();
      showBottomHud({ temporaryMs: 2600 });
      return;
    }
    if (directive.action !== "open" || typeof directive.bookId !== "string" || !directive.bookId) {
      return;
    }
    const targetBookId = directive.bookId;
    const targetSectionId =
      typeof directive.sectionId === "string" ? directive.sectionId : undefined;
    const targetOffset =
      typeof directive.charOffset === "number" ? directive.charOffset : undefined;
    const targetRatio =
      typeof directive.scrollRatio === "number" ? directive.scrollRatio : undefined;
    const highlightText =
      typeof directive.highlightText === "string" ? directive.highlightText : null;
    const pageDelta =
      typeof directive.pageDelta === "number" ? Math.trunc(directive.pageDelta) : 0;

    const sameBook =
      state.mode === "read" && state.book && state.book.bookId === targetBookId;
    const sameSection =
      sameBook &&
      state.section &&
      (!targetSectionId || state.section.sectionId === targetSectionId);

    if (sameSection && pageDelta !== 0 && state.prefs.layout === "pages") {
      const nextPage = clamp(state.pageIndex + pageDelta, 0, Math.max(0, state.totalPages - 1));
      setPageIndex(nextPage, false);
      persistViewState(true);
      syncSurfaceContext(false);
      saveLastSession(
        {
          mode: "read",
          bookId: state.book.bookId,
          sectionId: state.section.sectionId,
          charOffset: currentCharOffset(),
          scrollRatio: currentScrollRatio(),
          appliedDirectiveSeq: directiveSeq,
          updatedAt: Date.now(),
        },
        true,
      );
      showBottomHud({ temporaryMs: 2600 });
    } else if (sameSection) {
      restorePosition(targetOffset, targetRatio, false);
      if (highlightText) flashMatchedText(highlightText);
      persistViewState(true);
      syncSurfaceContext(false);
      saveLastSession(
        {
          mode: "read",
          bookId: state.book.bookId,
          sectionId: state.section.sectionId,
          charOffset: currentCharOffset(),
          scrollRatio: currentScrollRatio(),
          appliedDirectiveSeq: directiveSeq,
          updatedAt: Date.now(),
        },
        true,
      );
      showBottomHud({ temporaryMs: 2600 });
    } else if (sameBook && targetSectionId) {
      const snap = makeJumpSnapshot();
      await loadSection(targetSectionId, {
        charOffset: targetOffset,
        scrollRatio: targetRatio,
        highlightText,
        skipProgressSave: true,
        ...(snap ? { pushJump: snap } : {}),
      });
      saveLastSession(
        {
          mode: "read",
          bookId: targetBookId,
          sectionId: targetSectionId,
          charOffset: currentCharOffset(),
          scrollRatio: currentScrollRatio(),
          appliedDirectiveSeq: directiveSeq,
          updatedAt: Date.now(),
        },
        true,
      );
      showBottomHud({ temporaryMs: 2600 });
    } else {
      await openBook(targetBookId, {
        sectionId: targetSectionId,
        charOffset: targetOffset,
        scrollRatio: targetRatio,
        highlightText,
      });
      saveLastSession(
        {
          mode: "read",
          bookId: targetBookId,
          sectionId: targetSectionId,
          charOffset: currentCharOffset(),
          scrollRatio: currentScrollRatio(),
          appliedDirectiveSeq: directiveSeq,
          updatedAt: Date.now(),
        },
        true,
      );
      showBottomHud({ temporaryMs: 2600 });
    }

    const label = directive.reason || directive.sectionTitle || directive.bookTitle;
    if (label) {
      showToast(`已跳至：${String(label).slice(0, 32)}`, false, 2200);
    }
  }

  async function refreshActiveMarks() {
    if (!state.book) return;
    try {
      const res = await invokeRead("books.marks.list", {
        bookId: state.book.bookId,
        limit: 80,
      });
      const nextMarks = (res && res.marks) || [];
      const nextCursor = (res && res.nextCursor) || null;
      const prevSig = JSON.stringify([state.marks, state.marksNextCursor]);
      const nextSig = JSON.stringify([nextMarks, nextCursor]);
      state.marks = nextMarks;
      state.marksNextCursor = nextCursor;
      if (state.section) {
        const secMarks = nextMarks.filter(function (m) {
          return m.sectionId === state.section.sectionId;
        });
        const prevSecSig = JSON.stringify(state.section.marks || []);
        const nextSecSig = JSON.stringify(secMarks);
        if (prevSecSig !== nextSecSig) {
          state.section.marks = secMarks;
          putCachedSection(state.book.bookId, state.section);
          renderSectionDom(state.section, true);
          recomputeLayout(true);
        }
      }
      if (prevSig !== nextSig) {
        syncInspectorPanel();
        if (el("tocSheetDialog").open) renderSheetContent();
      }
    } catch {
      // Ignore background refresh error.
    }
  }

  // ---- Init Host Bridge ----
  function initBridge() {
    bindEvents();
    applyPrefs();

    if (typeof window.__morphzCognitiveDocument !== "function") {
      el("fallbackBar").hidden = false;
      el("btnShelfSearchAll").hidden = false;
      el("btnShelfImport").hidden = false;
      el("shelfEmpty").hidden = false;
      el("shelfEmptyTitle").textContent = "请在 Morphz 中打开「阅读」";
      el("shelfEmptyDesc").textContent = "请在 Morphz 应用内打开「阅读」以查看书架和导入书籍。";
      el("btnEmptyImport").hidden = true;
      rejectReady(new Error("unsupported"));
      return;
    }

    hasHostBridge = true;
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
          const ctx = msg.context || {};
          applyTheme(ctx.theme);
          state.discussionsEnabled = Boolean(ctx.ui && ctx.ui.discussions);
          syncDiscussionsVisibility();
          if (ctx.view && typeof ctx.view.revision === "number") {
            state.viewRevision = ctx.view.revision;
          }
          const nextActive = !(ctx.view && ctx.view.active === false);
          const wasActive = state.hostActive;
          state.hostActive = nextActive;
          if (!state.initialized) {
            state.initialized = true;
            if (resolveReady) {
              const fn = resolveReady;
              resolveReady = null;
              fn(ctx);
            }
            void bootstrapFromContext(ctx);
            return;
          }
          if (wasActive && !nextActive) {
            hideAllPopovers();
          } else if (!wasActive && nextActive) {
            flushPendingHiddenRefreshes();
            if (state.mode === "read") {
              requestAnimationFrame(function () {
                recomputeLayout(true);
              });
            }
          }
          return;
        }
        if (msg.type === "morphz-cognitive-ui/v1:toolbarAction") {
          handleToolbarAction(msg.actionId);
          return;
        }
        if (msg.type === "morphz-cognitive-ui/v1:inspectorAction") {
          handleInspectorAction(msg.actionId);
          return;
        }
        if (msg.type === "morphz-cognitive-ui/v1:event") {
          const domains = (msg.event && msg.event.domains) || [];
          const wantsContent = domains.includes("content");
          const wantsWorkspace = domains.includes("workspace");
          const wantsConversations = domains.includes("conversations");
          if (document.hidden || !state.hostActive) {
            if (wantsContent || wantsWorkspace) {
              state.pendingHiddenSyncCheck = true;
            }
            if (wantsContent) {
              pendingHiddenRefresh = true;
              if (state.mode === "shelf") state.pendingHiddenShelfRefresh = true;
              else state.pendingHiddenMarksRefresh = true;
            }
            if (wantsConversations) {
              state.pendingHiddenDiscussionsRefresh = true;
            }
            return;
          }
          if (wantsWorkspace || wantsContent) {
            scheduleSyncStateCheck();
          }
          if (wantsContent) {
            if (state.mode === "shelf") void loadShelf(false);
            else if (state.book) void refreshActiveMarks();
          }
          if (
            wantsConversations &&
            state.mode === "read" &&
            state.book &&
            state.discussionsEnabled
          ) {
            if (state.discussionsRefreshTimer) {
              clearTimeout(state.discussionsRefreshTimer);
            }
            state.discussionsRefreshTimer = setTimeout(function () {
              state.discussionsRefreshTimer = null;
              if (state.book && state.hostActive) {
                void loadBookDiscussions(state.book.bookId, false);
              }
            }, 200);
          }
          return;
        }
        if (msg.type === "morphz-cognitive-ui/v1:retire") {
          for (const entry of pending.values()) {
            entry.reject(new Error("disposed"));
          }
          pending.clear();
          return;
        }
        if (msg.type === "morphz-cognitive-ui/v1:response") {
          const item = pending.get(msg.requestId);
          if (!item) return;
          pending.delete(msg.requestId);
          if (msg.ok) item.resolve(msg.result);
          else item.reject(new Error((msg.error && msg.error.code) || "error"));
        }
      },
      function () {
        for (const entry of pending.values()) {
          entry.reject(new Error("disposed"));
        }
        pending.clear();
      },
    );
    facade.send(JSON.stringify({ type: "morphz-cognitive-ui/v1:connect" }));
  }

  async function bootstrapFromContext(ctx) {
    const [, lastSession, syncState] = await Promise.all([
      loadPrefs(),
      loadLastSession(),
      invokeRead("books.sync-state", {}).catch(function () {
        return null;
      }),
    ]);
    if (syncState && typeof syncState === "object") {
      state.lastBooksSeq = Number(syncState.booksSeq) || 0;
      state.lastMarksSeq = Number(syncState.marksSeq) || 0;
      state.lastPrefsSeq = Number(syncState.prefsSeq) || 0;
      state.lastDirectiveSeq = Number(syncState.directiveSeq) || 0;
      if (syncState.prefs && typeof syncState.prefs === "object") {
        state.prefs = Object.assign({}, DEFAULT_PREFS, state.prefs, syncState.prefs);
        applyPrefs();
      }
    }
    state.syncBootstrapped = true;

    const lastAppliedDirective =
      lastSession && typeof lastSession.appliedDirectiveSeq === "number"
        ? lastSession.appliedDirectiveSeq
        : 0;
    const directiveTime =
      syncState && syncState.directive && typeof syncState.directive.at === "string"
        ? Date.parse(syncState.directive.at)
        : 0;
    const lastSessionTime =
      lastSession && typeof lastSession.updatedAt === "number"
        ? lastSession.updatedAt
        : 0;
    const hasPendingDirective = Boolean(
      lastSession &&
        syncState &&
        syncState.directive &&
        typeof syncState.directiveSeq === "number" &&
        syncState.directiveSeq > lastAppliedDirective &&
        directiveTime > lastSessionTime,
    );

    const viewState = (ctx && ctx.view && ctx.view.state) || {};
    const savedBookId =
      (viewState.object && viewState.object.objectId) || viewState.bookId;
    const savedSectionId =
      (viewState.locator && viewState.locator.sectionId) || viewState.sectionId;
    const savedOffset =
      (viewState.locator && typeof viewState.locator.charOffset === "number"
        ? viewState.locator.charOffset
        : typeof viewState.charOffset === "number"
          ? viewState.charOffset
          : undefined);
    const savedScrollRatio =
      viewState.locator && typeof viewState.locator.scrollRatio === "number"
        ? viewState.locator.scrollRatio
        : typeof viewState.scrollRatio === "number"
          ? viewState.scrollRatio
          : undefined;
    // A view save and a private resume record can finish in either order.
    // Explicit host locators still win. For legacy unmarked views, only
    // reconcile a position within the same book and chapter.
    const newerResume =
      !viewState.object &&
      !viewState.locator &&
      lastSessionTime > 0 &&
      (lastSession.mode === "shelf" ||
        (lastSession.mode === "read" && typeof lastSession.bookId === "string" && lastSession.bookId)) &&
      (typeof viewState.positionAt === "number"
        ? lastSessionTime > viewState.positionAt
        : lastSession.bookId === savedBookId && lastSession.sectionId === savedSectionId);
    state.booting = false;

    if (hasPendingDirective) {
      state.appliedDirectiveSeq = syncState.directiveSeq;
      await applyNavigationDirective(syncState.directive, syncState.directiveSeq);
    } else if (!newerResume && savedBookId && (viewState.view === "read" || viewState.object)) {
      await openBook(savedBookId, {
        sectionId: savedSectionId,
        charOffset: savedOffset,
        scrollRatio: savedScrollRatio,
      });
    } else if (
      lastSession &&
      lastSession.mode === "read" &&
      typeof lastSession.bookId === "string" &&
      lastSession.bookId
    ) {
      await openBook(lastSession.bookId, {
        sectionId:
          typeof lastSession.sectionId === "string"
            ? lastSession.sectionId
            : undefined,
        charOffset:
          typeof lastSession.charOffset === "number"
            ? lastSession.charOffset
            : undefined,
        scrollRatio:
          typeof lastSession.scrollRatio === "number"
            ? lastSession.scrollRatio
            : undefined,
        silentFallback: true,
      });
    } else if (lastSession && lastSession.mode === "shelf") {
      switchView("shelf");
      await loadShelf(false);
    } else {
      // Fallback for upgrades or fresh views before reader:lastSession exists:
      // resume the single most recently read book if it has reading activity.
      let resumed = false;
      try {
        const res = await invokeRead("books.list", { archived: false, limit: 1 });
        const topBook = res && Array.isArray(res.books) ? res.books[0] : null;
        const prog = topBook && topBook.progress;
        const hasActivity = Boolean(
          topBook &&
            prog &&
            prog.sectionId &&
            (prog.sectionIndex > 0 ||
              prog.charOffset > 0 ||
              prog.scrollRatio > 0 ||
              (topBook.lastReadAt && topBook.createdAt && topBook.lastReadAt !== topBook.createdAt)),
        );
        if (hasActivity) {
          resumed = true;
          await openBook(topBook.bookId, {
            sectionId: prog.sectionId,
            charOffset:
              typeof prog.charOffset === "number" ? prog.charOffset : undefined,
            scrollRatio:
              typeof prog.scrollRatio === "number" ? prog.scrollRatio : undefined,
            silentFallback: true,
          });
        }
      } catch {
        // Fall through to shelf.
      }
      if (!resumed) {
        switchView("shelf");
        await loadShelf(false);
      }
    }
  }

  initBridge();
})();
