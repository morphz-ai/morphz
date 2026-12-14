export type WritingDraft = {
  id: string;
  editor: string;
  revision: number;
  command: string;
  title: string;
  text: string;
};
export type WritingRecord = {
  id: string;
  revision: number;
  title: string;
  updatedAt?: number;
  modifiedAt?: number;
  text?: string;
  projectId?: string;
  projectTitle?: string;
  pinnedAt?: string | null;
  previewExcerpt?: string | null;
};
export type WritingDocumentSummary = {
  id: string;
  revision: number;
  title: string;
  projectId?: string;
};
export type WritingModels = {
  defaultModel: string;
  models: { alias: string; thinkingOn: boolean; thinkingOff: boolean }[];
};
export type WritingRequest = {
  id: string;
  scope: string;
  revision: number;
  model: string;
  thinking: boolean;
  metrics: boolean;
  text: string;
  caret: number;
  end?: number;
};
export type WritingMetrics = {
  model: string;
  configuredEffort: string;
  firstTextMs: number | null;
  completeMs: number | null;
  inputTokens: number | null;
  cachedTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
};
export type WritingReviewFinding = {
  kind: string;
  quote: string;
  start: number | null;
  detail: string;
  suggestion: string;
};
export type WritingReviewIdea = {
  title: string;
  text: string;
};
export type WritingReviewResult = {
  findings: WritingReviewFinding[];
  ideas: WritingReviewIdea[];
  unmatched?: number;
};
export type WritingPreferences = {
  model: string | null;
  thinking: boolean;
  auto: boolean;
  review: boolean;
  measure: boolean;
};
export type WritingFrame = {
  id: string;
  type: string;
  error?: string;
  text?: string;
  metrics?: WritingMetrics;
  result?: WritingReviewResult;
};
export type WritingStore = {
  close(): void;
  titleSearch?: boolean;
  list(
    after: { key: string; contentId: string } | null,
    count?: number,
    query?: string,
  ): Promise<{
    entries: WritingRecord[];
    next: { key: string; contentId: string } | null;
  }>;
  read(id: string): Promise<WritingRecord | null>;
  save(
    draft: WritingDraft,
  ): Promise<
    { status: "saved"; record: WritingRecord } | { status: "conflict" }
  >;
  stage?(draft: WritingDraft): void;
  pendingDraft?(): Promise<WritingDraft | null>;
  recovery(id: string): Promise<WritingDraft | null>;
  removeRecovery(draft: WritingDraft): Promise<void>;
  preference(key: string, value?: unknown): Promise<unknown>;
};
export function mountWriting(options: {
  root: ShadowRoot;
  openStore: () => Promise<WritingStore>;
  request: (
    kind: "complete" | "review",
    input: WritingRequest,
    signal: AbortSignal,
    onFrame: (frame: WritingFrame) => void,
  ) => Promise<void>;
  settings: () => Promise<WritingModels>;
  visible: () => boolean;
  createEmptyOnOpen: boolean;
  editorInstanceId?: string;
  saveDelayMs?: number;
  initialDocumentId?: string | null;
  onActiveDocumentChange?: (doc: WritingDocumentSummary | null) => void;
  onOpenInLibrary?: (doc: WritingDocumentSummary) => void;
  onOpenReader?: (doc: WritingDocumentSummary) => void;
  onAssociateProject?: (doc: WritingDocumentSummary) => void;
}): {
  suspend(): void;
  close(): void;
  openDocumentById(id: string): Promise<boolean>;
  refreshActive(): Promise<void>;
};
