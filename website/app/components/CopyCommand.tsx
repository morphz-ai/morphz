"use client";

import { useEffect, useRef, useState } from "react";
import type { Locale } from "@/lib/docs";

const labels = {
  zh: { copy: "复制", copied: "已复制", failed: "复制失败" },
  en: { copy: "Copy", copied: "Copied", failed: "Copy failed" },
} as const;

function copyWithSelection(value: string) {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const input = document.createElement("textarea");
  input.value = value;
  input.setAttribute("readonly", "");
  input.style.position = "fixed";
  input.style.opacity = "0";
  document.body.appendChild(input);
  input.select();
  const copied = document.execCommand("copy");
  input.remove();
  previousFocus?.focus({ preventScroll: true });
  return copied;
}

export function CopyCommand({ command, locale, platform }: { command: string; locale: Locale; platform: string }) {
  const text = labels[locale];
  const [feedback, setFeedback] = useState<{ kind: "copied" | "failed"; command: string } | null>(null);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (resetTimer.current) clearTimeout(resetTimer.current);
  }, []);

  const copy = async () => {
    let copied = false;

    try {
      if (window.isSecureContext && navigator.clipboard) {
        await navigator.clipboard.writeText(command);
        copied = true;
      } else {
        copied = copyWithSelection(command);
      }
    } catch {
      copied = copyWithSelection(command);
    }

    setFeedback({ kind: copied ? "copied" : "failed", command });
    if (resetTimer.current) clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setFeedback(null), 1800);
  };

  const state: "idle" | "copied" | "failed" =
    feedback && feedback.command === command ? feedback.kind : "idle";
  const label = state === "copied" ? text.copied : state === "failed" ? text.failed : text.copy;

  return (
    <>
      <button
        className="platform-command__copy"
        type="button"
        onClick={copy}
        aria-label={state === "idle" ? `${text.copy} ${platform}` : `${label} ${platform}`}
        data-state={state}
      >
        <span className="platform-command__copy-icon" aria-hidden="true" />
        <span>{label}</span>
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {state === "idle" ? "" : `${label} ${platform}`}
      </span>
    </>
  );
}
