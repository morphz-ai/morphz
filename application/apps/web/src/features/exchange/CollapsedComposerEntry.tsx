import type { Ref } from "react";
import {
  CircleAlert,
  MessageCircle,
  Pause,
  ShieldAlert,
  Unplug,
} from "lucide-react";
import type { CollapsedComposerState } from "./collapsed-composer-state.js";
import { BrandMark } from "../../BrandMark.js";
import { Badge, Button } from "../../components/ui/index.js";
import { ThinkingButterfly } from "../../ThinkingButterfly.js";
import { useDraggableOrb } from "./use-draggable-orb.js";

export function CollapsedComposerEntry({
  buttonRef,
  agentName,
  state,
  onOpen,
  allowMotion,
  unseenReply = false,
  orbMode = false,
}: {
  buttonRef?: Ref<HTMLButtonElement>;
  agentName: string;
  shortcut?: string;
  state: CollapsedComposerState;
  onOpen: () => void;
  allowMotion: boolean;
  unseenReply?: boolean;
  orbMode?: boolean;
}) {
  const active = state.kind !== "idle";
  const Icon =
    state.kind === "approval"
      ? ShieldAlert
      : state.kind === "offline"
        ? Unplug
        : state.kind === "error"
          ? CircleAlert
          : state.kind === "paused"
            ? Pause
            : MessageCircle;
  const status =
    state.label + (state.count > 1 ? ` · ${state.count} 项工作` : "");
  const orb = useDraggableOrb(orbMode);

  if (orbMode) {
    const ariaLabel = `向 ${agentName} 输入${active ? ` · ${status}` : ""}${unseenReply && state.kind !== "unread" ? " · 有新回复" : ""}`;
    const title = active
      ? `${status}${state.detail ? `\n${state.detail}` : ""}\n点击展开 · 拖动调整位置`
      : `向 ${agentName} 输入 · 拖动调整位置`;
    return (
      <Button
        unstyled
        ref={(element) => {
          orb.setOrbElement(element);
          if (typeof buttonRef === "function") {
            buttonRef(element);
          } else if (buttonRef && "current" in buttonRef) {
            (buttonRef as { current: HTMLButtonElement | null }).current = element;
          }
        }}
        className="composer-reopen composer-reopen-orb"
        aria-controls="global-composer"
        aria-expanded={false}
        aria-label={ariaLabel}
        title={title}
        data-state={state.kind}
        data-animated={(allowMotion && state.animated) || undefined}
        data-dragging={orb.dragging ? "true" : undefined}
        style={orb.style}
        onPointerDown={orb.onPointerDown}
        onPointerMove={orb.onPointerMove}
        onPointerUp={orb.onPointerUp}
        onPointerCancel={orb.onPointerCancel}
        onClick={() => {
          if (orb.consumeSuppressedClick()) return;
          onOpen();
        }}
      >
        <span className="composer-entry-symbol" aria-hidden="true">
          {state.animated ? (
            <ThinkingButterfly
              className="composer-entry-pulse"
              size="sm"
              animated={allowMotion && state.animated}
            />
          ) : active ? (
            <Icon />
          ) : (
            <BrandMark />
          )}
        </span>
        {(unseenReply || state.kind === "unread") && (
          <span className="composer-reopen-orb-dot" aria-hidden="true" />
        )}
      </Button>
    );
  }

  return (
    <Button
      unstyled
      ref={buttonRef}
      className="composer-reopen"
      aria-controls="global-composer"
      aria-expanded={false}
      aria-label={`向 ${agentName} 输入${active ? ` · ${status}` : ""}${unseenReply && state.kind !== "unread" ? " · 有新回复" : ""}`}
      title={
        active
          ? `${status}${state.detail ? `\n${state.detail}` : ""}\n点击展开输入`
          : `向 ${agentName} 输入`
      }
      data-state={state.kind}
      data-animated={(allowMotion && state.animated) || undefined}
      onClick={onOpen}
    >
      <span className="composer-entry-symbol" aria-hidden="true">
        {state.animated ? (
          <ThinkingButterfly
            className="composer-entry-pulse"
            size="sm"
            animated={allowMotion && state.animated}
          />
        ) : (
          <Icon />
        )}
      </span>
      <span className="composer-entry-copy">
        {active ? (
          <>
            <span
              className="composer-entry-heading"
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              <span className="composer-entry-label">
                {agentName} · {status}
              </span>
              {unseenReply && state.kind !== "unread" && (
                <Badge unstyled className="composer-entry-unread" aria-hidden="true">
                  新回复
                </Badge>
              )}
            </span>
            {state.detail && (
              <span className="composer-entry-detail">{state.detail}</span>
            )}
          </>
        ) : (
          <span>向 {agentName} 输入</span>
        )}
      </span>
    </Button>
  );
}
