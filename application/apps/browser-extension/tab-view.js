// Operator-only channel. No screenshot, control key or raw CDP method enters
// the agent command schema, storage, a web page or an action receipt.
import { protect, expectInput } from "./page.js";

const sessions = new WeakMap();
const token = () => crypto.randomUUID().replaceAll("-", "");
function requireState(test) {
  if (!test) throw new Error("tab_or_controller_changed");
}

// Runs in the extension's document-bound isolated world. Check both sides
// of a capture, including foreground credential prompts and embedded origins.
function viewport(site, epoch, controlling) {
  if (
    location.origin !== site ||
    window !== top ||
    globalThis.__morphzControl?.epoch !== epoch ||
    globalThis.__morphzControl.paused
  )
    return false;
  // A tab image includes embedded frames. Decline mixed-origin or private
  // documents rather than using a screenshot to cross an origin boundary.
  const state = globalThis.__morphzControl;
  const revisions = [];
  let textInput = false;
  function isVisibleCredentialInput(doc) {
    const nodes = doc.querySelectorAll(
      'input[type="password"],[autocomplete~="one-time-code" i],[autocomplete~="current-password" i],[autocomplete~="new-password" i]',
    );
    for (const el of nodes) {
      if (el.closest("[hidden], [inert]")) continue;
      const style = doc.defaultView?.getComputedStyle(el);
      if (!style || style.display === "none" || style.visibility === "hidden" || style.opacity === "0")
        continue;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return true;
    }
    return false;
  }
  function safe(win, depth, budget, active) {
    if (depth > 8 || --budget.left < 0) return true;
    let sameOrigin = false;
    try {
      sameOrigin = win.location.origin === site;
    } catch {
      return true;
    }
    if (!sameOrigin) return true;
    if (isVisibleCredentialInput(win.document)) return false;
    let focusedChild;
    if (controlling) {
      // A rendered button can be replaced without any resize or navigation.
      // Keep this observer only for the operator's lease, in the isolated world.
      state.documents ??= new WeakMap();
      let stamp = state.documents.get(win.document);
      if (!stamp) {
        state.documentCount = (state.documentCount ?? 0) + 1;
        stamp = { id: state.documentCount, revision: 0 };
        const observer = new MutationObserver(() => stamp.revision++);
        observer.observe(win.document, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
          attributeFilter: [
            "hidden",
            "disabled",
            "aria-disabled",
            "inert",
            "href",
            "type",
            "role",
            "open",
            "readonly",
          ],
        });
        const moved = () => stamp.revision++;
        win.addEventListener("scroll", moved, {
          capture: true,
          passive: true,
          signal: state.abort.signal,
        });
        state.abort.signal.addEventListener(
          "abort",
          () => observer.disconnect(),
          { once: true },
        );
        state.documents.set(win.document, stamp);
      }
      // Focus can move without a DOM mutation. Bind keyboard delivery to
      // the observed element, including controls inside open shadow roots.
      let focus = win.document.activeElement;
      while (focus?.shadowRoot?.activeElement)
        focus = focus.shadowRoot.activeElement;
      // Inactive frames can retain an activeElement of their own. Follow only
      // the tab's actual focus chain, even on a background tab.
      if (active && focus) {
        if (focus.matches("iframe, frame")) focusedChild = focus.contentWindow;
        else if (
          !focus.matches(":disabled, [readonly]") &&
          !focus.closest(
            '[inert], [aria-disabled="true"], [aria-readonly="true"]',
          )
        ) {
          textInput =
            focus.isContentEditable ||
            focus.matches("textarea") ||
            (focus.matches("input") &&
              ["text", "search", "url", "tel", "email", "number"].includes(
                focus.type,
              ) &&
              !focus.matches(
                '[autocomplete~="one-time-code" i], [autocomplete~="current-password" i], [autocomplete~="new-password" i]',
              ));
        }
      }
      if ((stamp.focus?.deref() ?? null) !== focus) {
        stamp.focus = focus ? new WeakRef(focus) : undefined;
        stamp.focusRevision = (stamp.focusRevision ?? 0) + 1;
      }
      revisions.push(stamp.id, stamp.revision, stamp.focusRevision ?? 0);
    }
    for (let n = 0; n < win.frames.length; n++)
      if (
        !safe(win.frames[n], depth + 1, budget, win.frames[n] === focusedChild)
      )
        return false;
    return true;
  }
  try {
    if (!safe(window, 0, { left: 64 }, true)) return false;
  } catch {
    return false;
  }
  const vv = window.visualViewport;
  if (!vv || !vv.width || !vv.height) return false;
  return {
    revisions,
    textInput,
    w: vv.width,
    h: vv.height,
    x: vv.pageLeft,
    y: vv.pageTop,
    dpr: devicePixelRatio,
  };
}
const names = {
  enter: ["Enter", 13],
  tab: ["Tab", 9],
  escape: ["Escape", 27],
  backspace: ["Backspace", 8],
  left: ["ArrowLeft", 37],
  right: ["ArrowRight", 39],
  up: ["ArrowUp", 38],
  down: ["ArrowDown", 40],
  home: ["Home", 36],
  end: ["End", 35],
  page_up: ["PageUp", 33],
  page_down: ["PageDown", 34],
  delete: ["Delete", 46],
  space: [" ", 32],
};
const edit = {
  select_all: "SelectAll",
  undo: "Undo",
  redo: "Redo",
  copy: "Copy",
  cut: "Cut",
  paste: "Paste",
};
async function inputToTab(input, size, send, expect) {
  const type = input.action;
  if (type === "type") return send("Input.insertText", { text: input.text });
  if (type === "key" || type === "shortcut") {
    const editCommand = edit[input.key];
    const [key, num] = names[input.key] ?? [
      input.key,
      input.key.toUpperCase().charCodeAt(0),
    ];
    requireState(
      !!editCommand || !!names[input.key] || /^[a-z0-9]$/i.test(key),
    );
    const modifiers = (input.modifiers ?? []).reduce(
      (m, name) => m | { option: 1, control: 2, command: 4, shift: 8 }[name],
      0,
    );
    const evt = { key, modifiers, windowsVirtualKeyCode: num };
    if (editCommand) {
      // Blink edit commands operate in the focused web document only.
      evt.key = "Unidentified";
      evt.windowsVirtualKeyCode = 0;
    }
    await expect({ key: evt.key });
    await send("Input.dispatchKeyEvent", {
      ...evt,
      type: "rawKeyDown",
      ...(editCommand ? { commands: [editCommand] } : {}),
    });
    return send("Input.dispatchKeyEvent", { ...evt, type: "keyUp" });
  }
  const point = (x, y) => ({ x: x * size.w, y: y * size.h });
  const start = point(input.x, input.y);
  const mouse = (type, attrs) =>
    send("Input.dispatchMouseEvent", { type, ...start, ...attrs });
  if (type === "hover") return mouse("mouseMoved");
  if (type === "scroll" || type === "horizontal_scroll") {
    await expect({ wheel: true });
    return mouse("mouseWheel", {
      deltaX: type === "scroll" ? 0 : -input.delta,
      deltaY: type === "scroll" ? -input.delta : 0,
    });
  }
  requireState(
    ["click", "double_click", "right_click", "long_press", "drag"].includes(
      type,
    ),
  );
  const button = type === "right_click" ? "right" : "left";
  for (let i = 1; i <= (type === "double_click" ? 2 : 1); i++) {
    await expect(start);
    await mouse("mousePressed", { button, clickCount: i });
    const end = type === "drag" ? point(input.end_x, input.end_y) : start;
    try {
      if (type === "long_press") await new Promise((ok) => setTimeout(ok, 550));
      if (type === "drag")
        await mouse("mouseMoved", { ...end, button, buttons: 1 });
    } finally {
      await mouse("mouseReleased", { ...end, button, clickCount: i });
    }
  }
}

export function bindViews({
  read,
  allowed,
  inject,
  attached,
  keep,
  surrender,
  origin,
}) {
  function forget(p) {
    const state = sessions.get(p);
    if (!state) return;
    clearTimeout(state.timer);
    sessions.delete(p);
    if (state.ownAttachment && attached.delete(p.tabId))
      return chrome.debugger.detach({ tabId: p.tabId }).catch(() => {});
  }
  const paused = (p) =>
    p.controller === "human" && p.reason === "viewer_disconnected";

  // A connection loss retires the entire input lease synchronously, including
  // commands already waiting on this tab's lock. Keep only the observation
  // binding. The existing page guard must still detect a local user's input.
  async function pause(p) {
    const prior = sessions.get(p);
    if (
      !prior?.key ||
      p.controller !== "human" ||
      p.reason !== "remote_control" ||
      prior.doc !== p.documentId
    )
      return;
    const detached = forget(p);
    const next = {
      owner: prior.owner,
      doc: prior.doc,
      jobs: prior.jobs,
      epoch: token(),
      frames: [],
      detached,
    };
    sessions.set(p, next);
    p.reason = "viewer_disconnected";
    p.needsCheck = true;
    await keep(p);
    return next.epoch;
  }
  function arm(p, state) {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      if (sessions.get(p) !== state) return;
      if (state.key) void pause(p);
      else {
        state.shown = false;
        if (state.ownAttachment && attached.delete(p.tabId))
          void chrome.debugger.detach({ tabId: p.tabId }).catch(() => {});
        state.ownAttachment = false;
      }
    }, 7000);
  }
  function remember(p, work) {
    let s = sessions.get(p);
    if (s && s.doc !== p.documentId) {
      forget(p);
      s = undefined;
    }
    if (!s) {
      s = {
        owner: work.owner,
        doc: p.documentId,
        jobs: [],
        epoch: token(),
        frames: [],
      };
      sessions.set(p, s);
    }
    s.jobs = [work.job, ...s.jobs.filter((j) => j !== work.job).slice(0, 31)];
  }
  async function handle(request, signal) {
    const {
      viewer: { pageId, command: c },
      job,
      owner,
    } = request;
    const p = await read(pageId);
    const s = p && sessions.get(p);
    requireState(
      s &&
        s.jobs.includes(job) &&
        Object.entries(s.owner).every(([k, v]) => owner[k] === v),
    );
    return navigator.locks.request(
      "tab-preview:" + pageId,
      { signal },
      async () => {
        const target = { tabId: p.tabId };
        const assert = () => {
          signal.throwIfAborted();
          requireState(
            sessions.get(p) === s &&
              p.documentId === s.doc &&
              (s.key
                ? p.controller === "human" && p.reason === "remote_control"
                : p.controller === "agent" || paused(p)),
          );
        };
        const send = (method, params) => {
          assert();
          return chrome.debugger.sendCommand(target, method, params);
        };
        const check = async () => {
          assert();
          const doc = await chrome.webNavigation.getFrame({
            ...target,
            frameId: 0,
          });
          requireState(
            doc?.documentId === s.doc &&
              origin(doc.url) === p.site &&
              (await allowed(p.site)),
          );
          assert();
        };
        const reply = () => ({
          epoch: s.epoch,
          controller: paused(p) ? "paused" : p.controller,
        });
        const mine = !!s.key && s.key === c.key;
        await s.detached;
        await check();
        if (c.action === "stop") {
          requireState(c.epoch === s.epoch);
          await surrender(p, "human_stop", true);
          return reply();
        }
        if (c.action === "take") {
          requireState(!s.key && !p.busy && c.epoch === s.epoch && s.shown);
          p.epoch = crypto.randomUUID();
          p.needsCheck = true;
          p.controller = "human";
          p.reason = "remote_control";
          p.handback = false;
          s.epoch = token();
          s.key = token();
          s.sequence = 0;
          s.frames = [];
          arm(p, s);
          await keep(p);
          await check();
          const accepted = await inject(
            p,
            s.doc,
            protect,
            p.epoch,
            p.site,
            false,
          );
          if (!accepted && sessions.get(p) === s)
            await surrender(p, "human_input");
          requireState(accepted);
          assert();
          return { ...reply(), key: s.key };
        }
        if (c.action === "hand_back" || c.action === "pause") {
          requireState(mine);
          if (c.action === "pause") {
            return { epoch: await pause(p), controller: "paused" };
          }
          // Never reinterpret a local takeover as a remote handback.
          requireState(
            await inject(p, s.doc, viewport, p.site, p.epoch, false),
          );
          assert();
          s.epoch = token();
          delete s.key;
          s.frames = [];
          s.shown = false;
          p.controller = "agent";
          p.handback = true;
          p.needsCheck = true;
          p.epoch = crypto.randomUUID();
          delete p.reason;
          await keep(p);
          assert();
          arm(p, s);
          return { ...reply(), observe_required: true };
        }
        requireState(s.key ? mine : c.key == null);
        requireState(c.action === "view" || c.action === "input");
        arm(p, s);
        if (p.handback)
          requireState(await inject(p, s.doc, protect, p.epoch, p.site, true));
        const size = await inject(p, s.doc, viewport, p.site, p.epoch, mine);
        if (!size) {
          await surrender(p, "private_or_changed_document");
          throw new Error("private tab");
        }
        await check();
        if (c.action === "input") {
          const frame = s.frames.find((f) => f.token === c.frame);
          requireState(
            mine &&
              c.sequence === s.sequence + 1 &&
              frame &&
              performance.now() - frame.at <= 2500 &&
              frame.size === JSON.stringify(size) &&
              attached.has(p.tabId),
          );
          s.sequence = c.sequence;
          s.frames = [];
          p.dirty = true;
          await keep(p);
          await check();
          try {
            await inputToTab(c.input, size, send, async (expected) => {
              await check();
              requireState(
                await inject(p, s.doc, expectInput, p.epoch, expected),
              );
            });
            await check();
            return { ...reply(), delivered: true };
          } catch (e) {
            if (sessions.get(p) === s) await surrender(p, "uncertain_input");
            throw e;
          }
        }
        if (!attached.has(p.tabId)) {
          await chrome.debugger.attach(target, "1.3");
          try {
            assert();
          } catch (e) {
            await chrome.debugger.detach(target).catch(() => {});
            throw e;
          }
          attached.add(p.tabId);
          s.ownAttachment = true;
        }
        const scale = Math.min(
          1,
          (c.thumbnail ? 480 : 1280) / (Math.max(size.w, size.h) * size.dpr),
        );
        const clip = {
          x: size.x,
          y: size.y,
          width: size.w,
          height: size.h,
          scale,
        };
        let data;
        for (const quality of [78, 48, 25]) {
          ({ data } = await send("Page.captureScreenshot", {
            format: "jpeg",
            quality,
            clip,
            captureBeyondViewport: false,
            fromSurface: true,
          }));
          if (data?.length <= 860000) break;
        }
        requireState(data && data.length <= 860000);
        const after = await inject(p, s.doc, viewport, p.site, p.epoch, mine);
        requireState(JSON.stringify(size) === JSON.stringify(after));
        const tab = await chrome.tabs.get(p.tabId);
        await check();
        const hash = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(data),
        );
        assert();
        const preview = Array.from(new Uint8Array(hash, 0, 16), (x) =>
          x.toString(16).padStart(2, "0"),
        ).join("");
        const out = {
          ...reply(),
          preview_id: preview,
          source: {
            window: "tab:" + p.pageId,
            app: "浏览器",
            title: tab.title?.slice(0, 420) ?? "",
          },
          width: Math.max(1, Math.round(size.w * scale * size.dpr)),
          height: Math.max(1, Math.round(size.h * scale * size.dpr)),
        };
        if (c.previous === preview) out.unchanged = true;
        else out.jpeg = data;
        if (mine) {
          out.text_input = size.textInput;
          out.frame = token();
          s.frames = [
            {
              token: out.frame,
              at: performance.now(),
              size: JSON.stringify(size),
            },
            ...s.frames.slice(0, 4),
          ];
        }
        s.shown = true;
        return out;
      },
    );
  }
  return { remember, forget, handle, pause };
}
