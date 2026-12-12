import { useEffect, useLayoutEffect, useRef } from "react";
import {
  mountWriting,
  type WritingRequest,
} from "../../../../writing/public/app.mjs";
import layout from "../../../../writing/public/index.html?raw";
import style from "../../../../writing/public/style.css?raw";
import type { WorkspaceClient } from "../../client.js";
import { draftOwner } from "../../local-preferences.js";
import "../../desktop.js";
import { platformWritingStore } from "./writer-store.js";

const hostStyle = style
  .replaceAll(":root", ":host")
  .replaceAll("100vh", "100%")
  .replaceAll("100dvh", "100%")
  .replaceAll("@media (max-width:", "@container (max-width:").concat(`
    :host {
      display: block;
      container-type: inline-size;
      color-scheme: inherit;
      --canvas: var(--studio-canvas);
      --panel: var(--studio-shell);
      --surface: var(--studio-surface);
      --line: var(--studio-border);
      --ink: var(--studio-ink);
      --muted: var(--studio-ink-secondary);
      --quiet: var(--studio-muted);
      --ghost: light-dark(#617879, #93aba9);
      --hover: var(--studio-hover);
      --accent: var(--studio-accent);
      --accent-wash: var(--studio-accent-soft);
      --warning: var(--studio-approval-ink);
      --shadow: var(--studio-elevation-modal);
    }
    .toolbar, .status-bar {
      background: var(--studio-control-glass);
    }
    .manuscript {
      max-width: 52rem;
      padding-inline: clamp(20px, 6cqw, 60px);
    }
    .manuscript-title {
      font-size: clamp(24px, 4cqw, 34px);
      margin-block-end: 22px;
    }
    .workspace[data-companion] .main-layout {
      grid-template-columns: minmax(0, 1fr) clamp(255px, 30cqw, 340px);
    }
    @container (max-width: 680px) {
      .workspace[data-companion] .main-layout {
        grid-template-columns: minmax(0, 1fr);
      }
    }
    .feedback {
      min-width: 0;
      overflow-wrap: anywhere;
      overflow-y: auto;
      max-height: 100%;
    }
    .status-bar .tools {
      flex: none;
    }
  `);

export function WritingWorkspace({
  projectId,
  viewId,
  client,
  active,
}: {
  projectId: string;
  viewId: string;
  client: WorkspaceClient;
  active: boolean;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const lifetime = useRef<ReturnType<typeof mountWriting> | null>(null);
  const visible = useRef(active);
  const identity = client.boot;
  const scope = identity ? identity.centerId + ":" + identity.principalId : "";
  const generation = identity?.csrfToken;
  useLayoutEffect(() => {
    visible.current = active;
    if (!active) lifetime.current?.suspend();
  }, [active]);
  // Install once on the first visible turn; hiding an already open app
  // preserves editing and cancels only its own candidate requests.
  useEffect(() => {
    if (!active || !generation || !surface.current || lifetime.current) return;
    const element = surface.current;
    const root = element.shadowRoot ?? element.attachShadow({ mode: "open" });
    const template = new DOMParser().parseFromString(layout, "text/html");
    template.querySelectorAll("script").forEach((node) => node.remove());
    const stylesheet = document.createElement("style");
    stylesheet.textContent = hostStyle;
    root.replaceChildren(stylesheet, ...template.body.childNodes);
    const bridge = window.morphzDesktop?.writing;
    const disconnected = () => new Error("写作助手尚未连接。");
    lifetime.current = mountWriting({
      root,
      openStore: async () => platformWritingStore(projectId, scope, viewId),
      visible: () => visible.current && !document.hidden,
      createEmptyOnOpen: false,
      editorInstanceId: draftOwner,
      saveDelayMs: 650,
      settings: () =>
        bridge?.settings(generation) ?? Promise.reject(disconnected()),
      async request(kind, input: WritingRequest, signal, onFrame) {
        if (!bridge) throw disconnected();
        signal.throwIfAborted();
        let terminal = false;
        let failure: Error | null = null;
        const off = bridge.onFrame((frame) => {
          if (signal.aborted || frame.id !== input.id) return;
          if (frame.type === "error")
            failure = new Error(frame.error ?? "写作暂不可用。");
          else {
            terminal ||= frame.type !== "preview" && frame.type !== "metrics";
            onFrame(frame);
          }
        });
        const cancel = () => bridge.cancel(generation, input.id);
        signal.addEventListener("abort", cancel, { once: true });
        try {
          await bridge.request(generation, kind, input);
          signal.throwIfAborted();
          if (failure) throw failure;
          if (!terminal) throw disconnected();
        } catch (error) {
          if (error instanceof Error)
            throw new Error(
              error.message.replace(
                /^Error invoking remote method '[^']+': (?:Error: )?/u,
                "",
              ),
            );
          throw disconnected();
        } finally {
          signal.removeEventListener("abort", cancel);
          off();
        }
      },
    });
  }, [active, generation, projectId, scope, viewId]);
  useEffect(
    () => () => {
      lifetime.current?.close();
      lifetime.current = null;
      surface.current?.shadowRoot?.replaceChildren();
    },
    [generation, projectId, scope, viewId],
  );
  return (
    <div
      ref={surface}
      style={{ height: "100%", minHeight: 0, minWidth: 0, overflow: "hidden" }}
    />
  );
}
