import type { LiveMessage } from "../../../packages/core/src/live-conversation.js";
import { runtimeErrorDetails } from "./runtime-error-presentation.js";
import { isRuntimeMessageDiagnostic } from "../../../packages/core/src/runtime-message-failure.js";
import { t, useLocale } from "./i18n/index.js";

export function RuntimeMessageError({
  message,
}: {
  message: LiveMessage & { errorDetails?: string };
}) {
  useLocale();
  if (isRuntimeMessageDiagnostic(message)) return null;
  const details = runtimeErrorDetails(message);
  const short = !details.includes("\n") && [...details].length <= 160;
  return (
    <div className="runtime-message-error" data-quote-ignore>
      <p data-quote-ignore>
        {message.failure?.state === "response_annotations"
          ? t("common.runtimeMessageError.annotationsFailed")
          : t("common.runtimeMessageError.incomplete")}
      </p>
      {details &&
        (short ? (
          <p className="runtime-message-error-reason" data-quote-ignore>
            {details}
          </p>
        ) : (
          <details>
            <summary data-quote-ignore>
              {t("common.runtimeMessageError.details")}
            </summary>
            <pre data-quote-ignore>{details}</pre>
          </details>
        ))}
    </div>
  );
}
