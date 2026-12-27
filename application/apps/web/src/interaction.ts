/** A workspace has one exchange surface; layout never creates a Session. */
export type ExchangeView = "input" | "recent" | "history";
export type InteractionMode = "hidden" | ExchangeView;
/** Reading selection survives collapse. Legacy layouts provide a lazy default;
 * invalid local preferences never introduce another layout mode. */
export function exchangeView(
  mode: unknown,
  selected?: unknown,
): ExchangeView {
  if (selected === "input" || selected === "recent" || selected === "history")
    return selected;
  if (mode === "recent" || mode === "recent-only") return "recent";
  if (mode === "history" || mode === "history-only") return "history";
  return "input";
}
/** A pin keeps the current panel open but never reveals a hidden panel. */
export function afterLeave(
  mode: InteractionMode,
  inputPinned: boolean,
): InteractionMode {
  return inputPinned ? mode : "hidden";
}
export function revealInput(
  mode: InteractionMode,
  view = exchangeView(mode),
): InteractionMode {
  return view;
}
export function afterSend(
  mode: InteractionMode,
  view = exchangeView(mode),
): InteractionMode {
  return mode === "hidden" || mode === "history" ? mode : view;
}
export function shouldFollow(bottomDistance: number) {
  return bottomDistance <= 48;
}
export function shouldFollowOnSend(input: {
  preserveReadingPosition?: boolean;
  asAnnotation?: boolean;
  conversationId: string;
  textQuotes?: ReadonlyArray<{
    source: { kind: string; conversationId?: string };
  }>;
}): boolean {
  if (input.preserveReadingPosition || input.asAnnotation) return false;
  if (
    input.textQuotes?.some(
      (quote) =>
        quote.source.kind === "message" &&
        quote.source.conversationId === input.conversationId,
    )
  ) {
    return false;
  }
  return true;
}
