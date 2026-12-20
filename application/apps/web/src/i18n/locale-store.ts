let enMessagesTable: Readonly<Record<string, string>> | null = null;
let enRevision = 0;
const listeners = new Set<() => void>();

export function getRegisteredEnMessages(): Readonly<Record<string, string>> | null {
  return enMessagesTable;
}

export function getEnMessagesRevision(): number {
  return enRevision;
}

export function registerEnMessages(
  messages: Readonly<Record<string, string>>,
): void {
  if (enMessagesTable === messages) return;
  enMessagesTable = messages;
  enRevision += 1;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeEnMessages(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
