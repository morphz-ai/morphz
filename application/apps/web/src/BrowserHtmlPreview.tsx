import { useEffect, useRef, useState } from "react";
import { browserPreviewDomain } from "../../../packages/core/src/resource-policy.js";
import type { BrowserPreviewSource } from "./browser-file-preview.js";
import { t, useLocale } from "./i18n/index.js";

const previewTimeoutMs = 8_000;

export function StaticBrowserHtmlPreview({
  html,
  title,
}: {
  html: string;
  title: string;
}) {
  // Browser file previews supply sanitized markup. Keep the fallback entirely
  // in this document, even when the hosted preview shell is unavailable.
  const csp =
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
  const srcDoc =
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="' +
    csp +
    '"></head><body>' +
    html +
    "</body></html>";
  return (
    <iframe
      title={title}
      className="html-preview-frame"
      sandbox=""
      referrerPolicy="no-referrer"
      srcDoc={srcDoc}
    />
  );
}

export function BrowserHtmlPreview({
  source,
  html,
  title,
}: {
  source: BrowserPreviewSource;
  html?: string;
  title: string;
}) {
  useLocale();
  const frame = useRef<HTMLIFrameElement>(null);
  const [state, setState] = useState<"opening" | "rendered" | "fallback">(
    "opening",
  );

  useEffect(() => {
    const iframe = frame.current;
    if (!iframe) return;
    const channel = crypto.randomUUID();
    const origin = `https://p-${channel.replaceAll("-", "")}.${browserPreviewDomain}`;
    const fragment = new URLSearchParams({
      parent: window.location.origin,
      channel,
    });
    let port: MessagePort | undefined;
    let stopped = false;
    let inFlight = 0;

    const cleanup = () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("message", connect);
      port?.close();
    };
    const fallback = () => {
      cleanup();
      setState("fallback");
    };
    function connect(event: MessageEvent) {
      if (
        event.origin !== origin ||
        event.source !== iframe?.contentWindow ||
        event.data?.type !== "morphz-preview-ready" ||
        event.data.channel !== channel
      )
        return;
      window.removeEventListener("message", connect);
      const pipe = new MessageChannel();
      port = pipe.port1;
      port.onmessage = async ({ data }) => {
        if (data?.type === "unavailable") return fallback();
        if (data?.type === "rendered") {
          clearTimeout(timer);
          setState("rendered");
        }
        if (
          data?.type !== "read" ||
          typeof data.id !== "string" ||
          data.id.length !== 36 ||
          typeof data.path !== "string"
        )
          return;
        if (inFlight >= 24) {
          port?.postMessage({ id: data.id, file: null });
          return;
        }
        inFlight++;
        let file: File | undefined;
        try {
          file = await source.read(data.path);
        } catch {
          // Missing, revoked, and out-of-scope paths use the same reply.
        } finally {
          inFlight--;
        }
        if (!stopped) port?.postMessage({ id: data.id, file });
      };
      iframe.contentWindow?.postMessage(
        { type: "morphz-preview-open", channel, entry: source.entry },
        origin,
        [pipe.port2],
      );
    }
    const timer = window.setTimeout(fallback, previewTimeoutMs);
    window.addEventListener("message", connect);
    iframe.src = `${origin}/#${fragment}`;
    return cleanup;
  }, [source]);

  return state === "fallback" ? (
    <div className="flex h-full flex-col">
      <p
        className="border-b border-border/50 px-3 py-2 text-xs text-ink-secondary"
        role="status"
      >
        {html === undefined
          ? t("common.browserHtmlPreview.unavailableDownload")
          : t("common.browserHtmlPreview.unavailableStatic")}
      </p>
      {html === undefined ? null : (
        <div className="min-h-0 flex-1">
          <StaticBrowserHtmlPreview html={html} title={title} />
        </div>
      )}
    </div>
  ) : (
    <div className="relative h-full">
      {state === "opening" ? (
        <p
          className="absolute inset-0 grid place-items-center text-sm text-ink-secondary"
          role="status"
        >
          {t("common.browserHtmlPreview.opening")}
        </p>
      ) : null}
      <iframe
        ref={frame}
        title={title}
        sandbox="allow-scripts allow-same-origin"
        referrerPolicy="no-referrer"
        className={`h-full w-full border-0 ${state === "opening" ? "invisible" : ""}`}
      />
    </div>
  );
}
