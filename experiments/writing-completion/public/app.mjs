import { EditorState } from "./editor.mjs";
const $ = (id) => document.getElementById(id);
const state = new EditorState();
const editor = $("document"),
  preview = $("preview");
const thinking = $("thinking");
const thinkingPreference = "writing-completion.thinking";
try {
  thinking.checked = localStorage.getItem(thinkingPreference) === "on";
} catch {
  // The setting is still usable for this page when local storage is unavailable.
}
const key = document.querySelector('meta[name="writing-key"]').content;
let ready = false,
  busy = false,
  timer,
  pending = null;
const post = (path, body) =>
  fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Writing-Key": key },
    body: JSON.stringify(body),
  });
const status = (message, error = false) => {
  $("status").textContent = message;
  $("status").parentElement.classList.toggle("error", error);
};
function draw() {
  const candidate = state.candidate;
  editor.parentElement.classList.toggle(
    "has-preview",
    Boolean(candidate?.text),
  );
  preview.replaceChildren();
  if (!candidate) return;
  const ghost = document.createElement("span");
  ghost.className = "ghost";
  ghost.textContent = candidate.text;
  preview.append(
    document.createTextNode(editor.value.slice(0, candidate.anchor.caret)),
    ghost,
    document.createTextNode(editor.value.slice(candidate.anchor.caret)),
  );
  editor.style.height =
    Math.max(editor.scrollHeight, preview.scrollHeight) + "px";
}
function controls() {
  $("complete").disabled = !ready || busy || state.composing;
  $("cancel").hidden = !busy;
  $("activity").hidden = !busy;
}
function invalidate() {
  clearTimeout(timer);
  state.invalidate();
  draw();
}
async function prepare() {
  $("prepare").disabled = true;
  status("正在连接真实记忆…");
  try {
    const response = await post("/prepare", {});
    const info = await response.json();
    if (!response.ok) throw new Error(info.error);
    ready = true;
    $("binding").textContent = info.model;
    if (["none", "off", "disabled"].includes(info.effort)) {
      thinking.checked = false;
      thinking.disabled = true;
    }
    $("memory").textContent =
      `同一 Agent · 独立补全 Session · 已有记忆的启动时快照（内部状态修订号 ${info.sourceVersion}，用于复现）`;
    $("prepare").textContent = "真实记忆已接入";
    $("auto").disabled = false;
    controls();
    status("可补全光标处的下一句话");
  } catch (error) {
    status(error.message, true);
    $("prepare").disabled = false;
  }
}
function measure(result) {
  const format = (value) =>
    value === undefined ? "未取得" : (value / 1000).toFixed(2) + " 秒";
  const rows = result.usage?.records ?? [];
  const total = (field) =>
    rows.length && rows.every((row) => Number.isFinite(row.usage?.[field]))
      ? rows.reduce((sum, row) => sum + row.usage[field], 0).toLocaleString()
      : "未取得";
  const effort = result.effectiveEffort ?? result.effort;
  let thinkingLabel = effort ?? "未取得";
  if (effort === "none")
    thinkingLabel = rows.some((row) => row.usage?.reasoning_tokens > 0)
      ? "已请求关闭，上游仍报告推理"
      : "关闭";
  const values = [
    ["本次思考设置", thinkingLabel],
    ["首个公开文字", format(result.metrics.firstTextMs)],
    ["首个可读短句（8 个汉字）", format(result.metrics.firstUsableMs)],
    ["完整候选", format(result.metrics.commitMs)],
    ["输入 Token（上游实际）", total("input_tokens")],
    ["其中缓存命中", total("cached_input_tokens")],
    ["其中未缓存", total("uncached_input_tokens")],
    ["输出 Token（上游实际）", total("output_tokens")],
    ["其中推理 Token", total("reasoning_tokens")],
    ["流式增量", result.draftUpdates],
    ["状态", result.status],
  ];
  $("metrics").replaceChildren(
    ...values.flatMap(([label, value]) => {
      const dt = document.createElement("dt"),
        dd = document.createElement("dd");
      dt.textContent = label;
      dd.textContent = value;
      return [dt, dd];
    }),
  );
}
async function complete() {
  clearTimeout(timer);
  if (
    !ready ||
    busy ||
    state.composing ||
    editor.selectionStart !== editor.selectionEnd ||
    !editor.value.trim()
  )
    return;
  const anchor = state.begin(editor.value, editor.selectionStart);
  const id = "writing-" + crypto.randomUUID();
  pending = id;
  busy = true;
  controls();
  status("等待 Agent 生成候选…");
  try {
    const response = await post("/complete", {
      id,
      ...anchor,
      thinking: thinking.checked,
    });
    if (!response.ok) throw new Error((await response.json()).error);
    const reader = response.body.getReader(),
      decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      buffer += decoder.decode(part.value, { stream: true });
      if (buffer.length > 300_000) throw new Error("测量响应超出预算");
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const item = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (pending !== id) continue;
        if (item.type === "error") throw new Error(item.error);
        if (item.type === "candidate") {
          if (
            state.show(
              anchor,
              item.text,
              false,
              editor.value,
              editor.selectionStart,
            )
          ) {
            draw();
            status("候选正在生成…");
          }
        }
        if (item.type === "result") {
          measure(item.result);
          if (item.result.status !== "completed") {
            state.candidate = null;
            draw();
            status(item.result.error ?? "补全未完成，请显式重试", true);
          } else if (
            state.show(
              anchor,
              item.result.candidate,
              true,
              editor.value,
              editor.selectionStart,
            )
          ) {
            draw();
            status("Tab 接受，Esc 忽略");
          } else status("文稿已变化，本次候选已忽略");
        }
      }
    }
  } catch (error) {
    status(error.message, true);
    void post("/cancel", {}).catch(() => {});
  } finally {
    if (pending === id) {
      busy = false;
      pending = null;
      controls();
    }
  }
}
editor.addEventListener("input", () => {
  invalidate();
  editor.style.height = "auto";
  editor.style.height = editor.scrollHeight + "px";
  if ($("auto").checked && !busy && !state.composing)
    timer = setTimeout(complete, 900);
});
editor.addEventListener("compositionstart", () => {
  state.composing = true;
  invalidate();
  controls();
});
editor.addEventListener("compositionend", () => {
  state.composing = false;
  controls();
  if ($("auto").checked && !busy) {
    clearTimeout(timer);
    timer = setTimeout(complete, 900);
  }
});
editor.addEventListener("keydown", (event) => {
  if (event.isComposing || state.composing || event.keyCode === 229) return;
  if (event.key === "Tab") {
    const text = state.acceptance(
      editor.value,
      editor.selectionStart,
      editor.selectionEnd,
    );
    if (!text) return;
    event.preventDefault();
    document.execCommand("insertText", false, text);
    invalidate();
    status("已插入；可撤销");
  } else if (event.key === "Escape") {
    invalidate();
    status("已忽略候选");
  } else if (
    [
      "ArrowLeft",
      "ArrowRight",
      "ArrowUp",
      "ArrowDown",
      "Home",
      "End",
      "PageUp",
      "PageDown",
    ].includes(event.key)
  )
    invalidate();
});
editor.addEventListener("pointerdown", invalidate);
editor.addEventListener("blur", () => {
  clearTimeout(timer);
});
$("complete").addEventListener("pointerdown", (event) =>
  event.preventDefault(),
);
$("complete").addEventListener("click", () => {
  editor.focus({ preventScroll: true });
  void complete();
});
$("prepare").addEventListener("click", prepare);
thinking.addEventListener("change", () => {
  try {
    localStorage.setItem(thinkingPreference, thinking.checked ? "on" : "off");
  } catch {
    // No persistence in this browser, but the current selection stays active.
  }
});
$("auto").addEventListener("change", () => clearTimeout(timer));
$("cancel").addEventListener("click", async () => {
  invalidate();
  status("正在确认停止…");
  try {
    const receipt = await (await post("/cancel", {})).json();
    status(receipt.confirmed ? "本次补全已停止" : "停止尚未确认，正在等待回执");
  } catch (error) {
    status(error.message, true);
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clearTimeout(timer);
});
editor.setSelectionRange(editor.value.length, editor.value.length);
