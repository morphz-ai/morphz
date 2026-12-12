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
export type WritingFrame = { id: string; type: string; error?: string };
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
}): { suspend(): void; close(): void };
