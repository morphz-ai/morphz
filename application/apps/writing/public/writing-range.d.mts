export type WritingCompletionCandidate = {
  body: string;
  caret: number;
  text: string;
  typedPrefix: string;
};

export function completionRange(
  text: string,
  caret: number,
): { text: string; caret: number };

export function reviewRange(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): {
  text: string;
  caret: number;
  end: number;
  offset: number;
  selected: boolean;
};

export function completionText(candidate: WritingCompletionCandidate): string;

export function rebaseCompletion(
  candidate: WritingCompletionCandidate,
  body: string,
  selection: [number, number] | null,
  nextCaret: number | null,
): { body: string; caret: number; typedPrefix: string } | null;
