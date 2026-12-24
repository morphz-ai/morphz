import { RotateCcw } from "lucide-react";
import { createPortal } from "react-dom";
import type { Workspace } from "../../../packages/core/src/model.js";
import { SafeMarkdown } from "./SafeMarkdown.js";
import type { CognitiveOriginal } from "./host/use-cognitive-original.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

/** Read-only App-owned original. The Host's existing toolbar and composer stay
 * the only owners of navigation/input; no builtin Artifact or numeric version
 * is manufactured to render an independent original. */
export function CognitiveOriginalView({
  original,
  message,
  onRetry,
  toolbarTarget,
  state,
  onOpen,
}: {
  original: CognitiveOriginal | null;
  message: string;
  onRetry: () => void;
  toolbarTarget: HTMLElement | null;
  state: Workspace;
  onOpen: (id: string) => void;
}) {
  useLocale();
  const content = original?.original.content;
  const version = original?.locator.object.versionRef;
  const controls = (
    <div className="editor-actions">
      {version && (
        <span className="muted" title={version}>
          {t("shell.original.version", { version })}
        </span>
      )}
      {(original || message) && (
        <Button
          unstyled
          className="secondary-action"
          type="button"
          onClick={onRetry}
          aria-label={
            message ? t("shell.original.retryRead") : t("shell.original.reread")
          }
          title={
            message ? t("shell.original.retryRead") : t("shell.original.reread")
          }
        >
          <RotateCcw aria-hidden="true" />
          <span className="toolbar-action-label">
            {message ? t("shell.original.retry") : t("shell.original.rereadShort")}
          </span>
        </Button>
      )}
    </div>
  );
  return (
    <>
      {toolbarTarget && createPortal(controls, toolbarTarget)}
      <article
        className="object-paper"
        aria-label={original?.original.title ?? t("shell.original.ariaLabel")}
      >
        {message ? (
          <p role="alert">{message}</p>
        ) : !content ? (
          <p role="status">{t("shell.original.loading")}</p>
        ) : (
          <div className="document-body">
            {content.format === "markdown" ? (
              <SafeMarkdown
                state={state}
                onOpen={onOpen}
                documentTitle={original!.original.title}
              >
                {content.text}
              </SafeMarkdown>
            ) : (
              <pre>
                {content.format === "json"
                  ? JSON.stringify(content.value, null, 2)
                  : content.format === "entries"
                    ? JSON.stringify(content.entries, null, 2)
                    : content.text}
              </pre>
            )}
          </div>
        )}
      </article>
    </>
  );
}
