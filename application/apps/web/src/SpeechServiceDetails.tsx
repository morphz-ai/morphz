import { useEffect, useState } from "react";
import type { WorkspaceClient } from "./client.js";
import { t, useLocale } from "./i18n/index.js";

/** Service identity is diagnostic/disclosure information, not the feature name. */
export function SpeechServiceDetails({
  client,
  mode,
  useProvided = false,
  providedStatus,
  providedFailed = false,
}: {
  client: WorkspaceClient;
  mode: "read" | "dictate";
  useProvided?: boolean;
  providedStatus?: Awaited<ReturnType<WorkspaceClient["speechStatus"]>> | null;
  providedFailed?: boolean;
}) {
  useLocale();
  const [fetchedStatus, setStatus] = useState<Awaited<
    ReturnType<WorkspaceClient["speechStatus"]>
  > | null>(null);
  const [fetchedFailed, setFailed] = useState(false);
  useEffect(() => {
    if (useProvided) return;
    const controller = new AbortController();
    void client
      .speechStatus(controller.signal)
      .then(setStatus)
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [client.speechStatus, useProvided]);
  const status = useProvided ? (providedStatus ?? null) : fetchedStatus;
  const failed = useProvided ? providedFailed : fetchedFailed;
  return (
    <details className="speech-service-details">
      <summary>{t("conversation.speechService.summary")}</summary>
      <p>
        {status
          ? status.configured
            ? t("conversation.speechService.current", {
                provider:
                  status.providerLabel ||
                  (status.provider === "doubao"
                    ? t("conversation.speechService.doubao")
                    : status.provider) ||
                  t("conversation.speechService.configuredService"),
              })
            : t("conversation.speechService.notConfigured")
          : failed
            ? t("conversation.speechService.readFailed")
            : t("conversation.speechService.reading")}
        {mode === "read"
          ? t("conversation.speechService.readNote")
          : t("conversation.speechService.dictateNote")}
      </p>
    </details>
  );
}
