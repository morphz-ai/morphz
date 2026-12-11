import type { ConditionalInterrupt } from "../../../../packages/core/src/composer-preferences.js";
import type { LiveMessage } from "../../../../packages/core/src/live-conversation.js";

/** Capture the displayed prefix before input preparation can await a profile,
 * a connection or a file. Runtime validates it against its public stream. */
export function captureComposerInterruption(
  clientMessageId: string | undefined,
  replies: readonly LiveMessage[] | undefined,
): (() => Promise<ConditionalInterrupt>) | undefined {
  if (!clientMessageId) return undefined;
  const reply = replies?.find(
    (message) =>
      message.inputId === clientMessageId &&
      message.streaming &&
      message.kind === "reply" &&
      message.streamOutputId &&
      message.text &&
      document
        .querySelector(
          `[data-stream-output-id="${CSS.escape(message.streamOutputId)}"]`,
        )
        ?.getClientRects().length,
  );
  return async () => {
    if (!reply?.streamOutputId) return { clientMessageId };
    const bytes = new TextEncoder().encode(reply.text);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return {
      clientMessageId,
      visibleReply: {
        outputId: reply.streamOutputId,
        bytes: bytes.length,
        sha256: Array.from(digest, (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join(""),
      },
    };
  };
}
