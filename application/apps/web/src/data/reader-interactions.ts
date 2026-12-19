import { RequestError } from "../application-transport.js";
import type { applicationCall } from "../application-transport.js";
import { draftKey, scopedStorage } from "../local-preferences.js";
import { runPendingFileImport } from "../pending-file-import.js";
import type { ReaderCommand } from "../../../../packages/core/src/reader.js";
import { t } from "../i18n/index.js";

export type ReaderInteractionIdentity = {
  centerId: string;
  principalId: string;
  csrfToken: string;
};

export type ReaderInteractionPorts = {
  current: { readonly current: ReaderInteractionIdentity | null };
  call: typeof applicationCall;
  refreshAfterMutation: () => Promise<boolean>;
};

/** Own the original Reader import, OCR and durable reading-command lifecycles.
 * Borrow Client's identity ref and mutation confirmation; construction is inert.
 * Each method keeps its own cancellation, retry and receipt policy.
 */
export function createReaderInteractions(options: ReaderInteractionPorts) {
  const { current, call: applicationCall, refreshAfterMutation } = options;
  async function importReading(
    file: File,
    projectId: string,
  ): Promise<{ entityId: string }> {
    const identity = current.current;
    if (!identity) throw new Error(t("reader.error.notReady"));
    const data = new Uint8Array(await file.arrayBuffer());
    return runPendingFileImport(
      {
        method: "reader.import",
        projectId,
        relativePath: file.name,
        bytes: data,
      },
      scopedStorage(`${identity.centerId}:${identity.principalId}`),
      (commandId) => {
        if (current.current?.csrfToken !== identity.csrfToken)
          throw new Error(t("reader.error.identitySwitchedFile"));
        return applicationCall(
          "reader.import",
          {
            commandId,
            projectId,
            relativePath: file.name,
            data,
          },
          {
            identityGeneration: identity.csrfToken,
            signal: AbortSignal.timeout(35000),
          },
        ) as Promise<{ entityId: string }>;
      },
      async () => {
        if (!(await refreshAfterMutation()))
          throw new Error(t("reader.error.importCatalogPending"));
        if (current.current?.csrfToken !== identity.csrfToken)
          throw new Error(t("reader.error.identitySwitchedImport"));
      },
    );
  }
  async function readingOcr(
    request: import("../../../../packages/core/src/reader-ocr.js").ReaderOcrRequest,
    signal?: AbortSignal,
    identityGeneration?: string,
  ): Promise<
    import("../../../../packages/core/src/reader-ocr.js").ReaderOcrStatus
  > {
    const identity = current.current;
    if (!identity) throw new Error(t("reader.error.notReady"));
    if (identityGeneration && identityGeneration !== identity.csrfToken)
      throw new Error(t("reader.error.permissionChanged"));
    const result = (await applicationCall("reader.ocr", request, {
      identityGeneration: identity.csrfToken,
      signal,
    })) as import("../../../../packages/core/src/reader-ocr.js").ReaderOcrStatus;
    if (signal?.aborted || current.current?.csrfToken !== identity.csrfToken)
      throw new Error(t("reader.error.permissionChanged"));
    return result;
  }
  async function readerCommand(
    artifactId: string,
    revision: number,
    command: ReaderCommand,
  ): Promise<{ id: string; revision: number }> {
    const identity = current.current;
    if (!identity) throw new Error(t("reader.error.notReady"));
    const scope = `${identity.centerId}:${identity.principalId}`;
    const { readLocal, writeLocal } = scopedStorage(scope);
    const hash = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        JSON.stringify({ artifactId, revision, command }),
      ),
    );
    const key = draftKey(
      "pending:reader:" +
        Array.from(new Uint8Array(hash), (value) =>
          value.toString(16).padStart(2, "0"),
        ).join(""),
    );
    const pending = readLocal<{ commandId: string } | null>(key, null) ?? {
      commandId: crypto.randomUUID(),
    };
    writeLocal(key, pending);
    try {
      if (current.current?.csrfToken !== identity.csrfToken)
        throw new Error(t("reader.error.identitySwitchedAction"));
      const receipt = (await applicationCall(
        "reader.command",
        {
          commandId: pending.commandId,
          artifactId,
          revision,
          command,
        },
        {
          identityGeneration: identity.csrfToken,
          signal: AbortSignal.timeout(12000),
        },
      )) as { id: string; revision: number };
      writeLocal(key, null);
      return receipt;
    } catch (error) {
      if (
        error instanceof RequestError &&
        error.status < 500 &&
        error.status !== 408
      )
        writeLocal(key, null);
      throw error;
    }
  }
  return { importReading, readingOcr, readerCommand };
}
