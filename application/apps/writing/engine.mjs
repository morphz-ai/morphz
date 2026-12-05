import { LatestWork } from "./latest-work.mjs";
import { assess } from "./session-io.mjs";
import {
  parseReview,
  passageBeforeCaret,
  quotationAtCaret,
  writerInput,
} from "./requests.mjs";

function withoutPunctuation(text) {
  return text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]+/gu, "");
}

function completionGuard({ text, caret }) {
  const before = text.slice(0, caret);
  const after = text.slice(caret);
  const passages = [before, after].map(withoutPunctuation);
  const reservedQuote = quotationAtCaret(passageBeforeCaret(before), after);
  return (candidate, { partial = false } = {}) => {
    if (
      typeof candidate !== "string" ||
      !assess(candidate, before).checksPassed ||
      (reservedQuote && candidate.includes(reservedQuote))
    )
      return false;
    const compact = withoutPunctuation(candidate);
    // A short common phrase may be intentional. A long copied opening is
    // unusable even if the model added a few new words after it.
    const minimumCopyLength = /\p{Script=Han}/u.test(compact) ? 16 : 36;
    if (
      compact.length >= minimumCopyLength &&
      passages.some((passage) =>
        passage.includes(compact.slice(0, minimumCopyLength)),
      )
    )
      return false;
    // Withhold chunks that are still indistinguishable from a copy. A
    // subsequent, diverging chunk can be shown without another request.
    return !partial || !passages.some((passage) => passage.includes(compact));
  };
}

function writingMetrics(result) {
  const rows = result.usage?.records ?? [];
  const sum = (key) =>
    rows.length && rows.every((row) => Number.isFinite(row.usage?.[key]))
      ? rows.reduce((total, row) => total + row.usage[key], 0)
      : null;
  return {
    firstTextMs: result.metrics.firstTextMs ?? null,
    completeMs: result.metrics.commitMs ?? null,
    receiptMs: result.metrics.receiptMs ?? null,
    updates: result.draftUpdates,
    inputTokens: sum("input_tokens"),
    cachedTokens: sum("cached_input_tokens"),
    outputTokens: sum("output_tokens"),
    reasoningTokens: sum("reasoning_tokens"),
    configuredEffort: result.effectiveEffort ?? result.effort,
    model: result.model,
    toolEvents: result.toolEvents,
  };
}

export function createWritingEngine({ completion, review, models }) {
  const defaultModel = models.keys().next().value;
  if (!models.has(defaultModel)) throw new Error("请指定写作模型。");
  const settings = {
    defaultModel,
    models: [...models].map(([alias, levels]) => ({
      alias,
      thinkingOn: Boolean(levels.on),
      thinkingOff: levels.off,
    })),
  };
  const routes = {
    complete: { lane: new LatestWork(completion), client: completion },
    review: { lane: new LatestWork(review), client: review },
  };
  return {
    settings,
    cancel(kind, scope, id) {
      if (Object.hasOwn(routes, kind)) routes[kind].lane.disconnect(scope, id);
    },
    async send(kind, raw, emit, signal) {
      if (!Object.hasOwn(routes, kind)) throw new Error("未知写作操作。");
      const { lane, client } = routes[kind];
      const input = writerInput(raw, kind, models);
      const allowsCandidate = kind === "complete" ? completionGuard(input) : null;
      const stream = (value) => {
        if (!signal?.aborted) emit({ id: input.id, ...value });
      };
      if (signal?.aborted) return;
      const disconnect = () => lane.disconnect(input.scope, input.id);
      const superseded = () => stream({ type: "superseded" });
      const execute = async (retired) => {
        if (retired()) return;
        let published = false;
        let preview = "";
        const publish = (text) => {
          if (published || retired()) return;
          published = true;
          if (kind === "review") {
            try {
              stream({ type: "review", result: parseReview(text, input) });
            } catch {
              stream({
                type: "error",
                error: "这次校对和灵感没有生成可用结果，可以重试。",
              });
            }
          } else if (allowsCandidate(text)) {
            stream({ type: "candidate", text });
          } else {
            stream({ type: "empty" });
          }
        };
        const result = await client.complete(
          input,
          (event) => {
            if (retired()) return;
            if (allowsCandidate && event.type === "candidate") {
              const next = allowsCandidate(event.text, { partial: true })
                ? event.text
                : "";
              if (next !== preview) {
                preview = next;
                stream({ type: "preview", text: preview });
              }
            }
            if (event.type === "committed") publish(event.text);
          },
          retired,
        );
        if (retired()) return;
        if (result.status === "completed") {
          publish(result.candidate);
        } else if (result.status !== "cancelled") {
          stream({
            type: "error",
            error: result.cancellation?.unknownAcceptance
              ? "写作 Session 未确认接收，请在原 Session 核对后再试。"
              : "写作模型暂不可用，可以稍后重试。",
          });
        } else {
          stream({ type: "superseded" });
        }
        if (input.metrics)
          stream({ type: "metrics", metrics: writingMetrics(result) });
      };
      signal?.addEventListener("abort", disconnect, { once: true });
      try {
        await lane.submit(input.scope, input.id, execute, superseded);
      } finally {
        signal?.removeEventListener("abort", disconnect);
      }
    },
    close() {
      return Promise.allSettled([completion.cancel(), review.cancel()]);
    },
  };
}
