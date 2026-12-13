import { useEffect, useState } from "react";
import {
  ArrowUp,
  ClockArrowUp,
  LoaderCircle,
  MessageSquarePlus,
} from "lucide-react";
import type { InputDispatchMode } from "../../../packages/core/src/model.js";
import { Button } from "./components/ui/index.js";
import {
  defaultSendBindings,
  sendGesture,
  type InterfacePreferences,
  type SendBindings,
  type SendGesture,
} from "./interface-preferences.js";
import { Tooltip } from "./ui/Tooltip.js";

const actionLabels = {
  message: "发送消息",
  save: "保存输入",
  annotation: "保存批注",
  taskResult: "提交结果并完成事项",
  supplement: "发送补充",
  checkSupplement: "核对补充送达",
};

export function SendModeIcon({ mode }: { mode: InputDispatchMode }) {
  if (mode === "follow_up") return <ClockArrowUp aria-hidden="true" />;
  if (mode === "interrupt") return <ArrowUp aria-hidden="true" />;
  return (
    <svg
      className="lucide send-parallel"
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="24"
      height="24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6.5 20V4m-4 4 4-4 4 4" />
      <path d="M17.5 20V4m-4 4 4-4 4 4" />
    </svg>
  );
}

export function ComposerSendButton({
  action,
  collapsed,
  sending,
  disabled,
  disabledReason,
  shortcut,
  bindings = defaultSendBindings,
  onSend,
}: {
  action: keyof typeof actionLabels;
  collapsed: boolean;
  sending: boolean;
  disabled: boolean;
  disabledReason?: string;
  shortcut: InterfacePreferences["sendShortcut"];
  bindings?: SendBindings;
  onSend: (mode: InputDispatchMode) => void;
}) {
  // Only this button needs to render on modifier changes, even for long conversations.
  const [gesture, setGesture] = useState<SendGesture>("primary");
  useEffect(() => {
    const update = (event: KeyboardEvent) => {
      if (!["Alt", "Control", "Meta", "Shift"].includes(event.key)) return;
      setGesture(sendGesture(event, shortcut) ?? "primary");
    };
    const reset = () => setGesture("primary");
    window.addEventListener("keydown", update, true);
    window.addEventListener("keyup", update, true);
    window.addEventListener("blur", reset);
    document.addEventListener("visibilitychange", reset);
    return () => {
      window.removeEventListener("keydown", update, true);
      window.removeEventListener("keyup", update, true);
      window.removeEventListener("blur", reset);
      document.removeEventListener("visibilitychange", reset);
    };
  }, [shortcut]);

  const mode = action === "message" ? bindings[gesture] : undefined;
  const label = mode === "parallel"
    ? "并发发送"
    : mode === "follow_up"
      ? "跟进发送"
      : mode === "interrupt" && gesture !== "primary"
        ? "打断发送"
        : actionLabels[action];
  const unavailable = disabled ? disabledReason : undefined;
  return (
    <Tooltip label={unavailable ? "" : label === actionLabels.message ? "发送" : label}>
      <Button
        unstyled
        className={`send${collapsed ? " composer-collapsed-send" : ""}`}
        aria-label={label}
        aria-busy={sending || undefined}
        data-dispatch-mode={mode}
        title={unavailable}
        disabled={disabled}
        onPointerEnter={(event) =>
          setGesture(sendGesture(event, shortcut) ?? "primary")
        }
        onClick={(event) => {
          // A missed keyup or a window switch must never affect actual dispatch.
          const clicked = sendGesture(event, shortcut);
          if (clicked) onSend(bindings[clicked]);
        }}
      >
        {sending ? (
          <LoaderCircle className="spin" aria-hidden="true" />
        ) : action === "annotation" ? (
          <MessageSquarePlus aria-hidden="true" />
        ) : (
          <SendModeIcon mode={mode ?? "interrupt"} />
        )}
      </Button>
    </Tooltip>
  );
}
