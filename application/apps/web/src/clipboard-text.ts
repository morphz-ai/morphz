/** Explicit user-gesture text copy. Never reads the clipboard or grants access. */
export async function copyText(text: string) {
  if (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to user-gesture copy fallback below.
    }
  }
  // Desktop may reject async clipboard writes; preserve selection and focus
  // while using the existing user gesture for the same requested text only.
  const selection = window.getSelection();
  const ranges = selection
    ? Array.from({ length: selection.rangeCount }, (_, i) =>
        selection.getRangeAt(i).cloneRange(),
      )
    : [];
  const focused =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const openDialogs = document.querySelectorAll("dialog[open]");
  // Native showModal() marks document.body inert, so fallback elements must mount
  // inside the active open modal dialog to accept focus and selection.
  const mountTarget =
    focused?.closest("dialog[open]") ??
    (openDialogs.length > 0 ? openDialogs[openDialogs.length - 1] : null) ??
    document.body;
  const input = document.createElement("textarea");
  input.value = text;
  input.readOnly = true;
  input.setAttribute("aria-hidden", "true");
  input.style.cssText =
    "position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none";
  mountTarget.append(input);
  try {
    input.focus({ preventScroll: true });
    input.select();
    input.setSelectionRange(0, text.length);
    if (!document.execCommand("copy")) throw new Error("Copy unavailable");
  } finally {
    input.remove();
    focused?.focus({ preventScroll: true });
    if (selection) {
      selection.removeAllRanges();
      for (const range of ranges) selection.addRange(range);
    }
  }
}
