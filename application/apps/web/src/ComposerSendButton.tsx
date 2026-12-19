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
import { t, useLocale } from "./i18n/index.js";

const getActionLabels = () => ({
  message: t("conversation.send.message"),
  save: t("conversation.send.save"),
  annotation: t("conversation.send.annotation"),
  taskResult: t("conversation.send.taskResult"),
  supplement: t("conversation.send.supplement"),
  checkSupplement: t("conversation.send.checkSupplement"),
});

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
  action: keyof ReturnType<typeof getActionLabels>;
  collapsed: boolean;
  sending: boolean;
  disabled: boolean;
  disabledReason?: string;
  shortcut: InterfacePreferences["sendShortcut"];
  bindings?: SendBindings;
  onSend: (mode: InputDispatchMode) => void;
}) {
  useLocale();
  const actionLabels = getActionLabels();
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
    ? t("conversation.send.parallel")
    : mode === "follow_up"
      ? t("conversation.send.followUp")
      : mode === "interrupt" && gesture !== "primary"
        ? t("conversation.send.interrupt")
        : actionLabels[action];
  const unavailable = disabled ? disabledReason : undefined;
  return (
    <Tooltip
      label={
        unavailable
          ? ""
          : label === actionLabels.message
            ? t("conversation.send.short")
            : label
      }
    >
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
