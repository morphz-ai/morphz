export async function writerSettings() {
  const response = await fetch("/settings");
  if (!response.ok) throw new Error("未连上写作服务");
  return response.json();
}

export async function requestWriting(kind, input, signal, onFrame) {
  const key = document.querySelector('meta[name="writing-key"]').content;
  const response = await fetch("/" + kind, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Writing-Key": key },
    body: JSON.stringify(input),
    signal,
  });
  if (!response.ok)
    throw new Error((await response.json()).error ?? "写作服务未连接。");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "",
    terminal = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      buffer += decoder.decode(part.value, { stream: true });
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        if (end > 32_000) throw new Error("写作响应超出范围。");
        const frame = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (frame.id !== input.id) throw new Error("写作响应身份不一致。");
        if (frame.type === "error") throw new Error(frame.error);
        if (frame.type !== "preview" && frame.type !== "metrics")
          terminal = true;
        onFrame(frame);
      }
      if (buffer.length > 32_000) throw new Error("写作响应超出范围。");
    }
    if (buffer || !terminal)
      throw new Error("连接中断。可以重新发起一次写作请求。");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
