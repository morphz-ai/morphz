import { useEffect, useRef, useState } from "react";
import { FileText } from "lucide-react";
import type { BrowserConversation } from "../../../packages/browser-edge/src/client.js";
import {
  importedFilePath,
  type ExecutionFile,
} from "../../../packages/core/src/execution-files.js";
import {
  browserFilePreview,
  type BrowserFilePreview,
} from "./browser-file-preview.js";
import { RemoteFilePreviewModal } from "./RemoteFilePreviewModal.js";
import { applicationIdentity } from "./application-transport.js";
import { Button } from "./components/ui/index.js";

export function BrowserInputFile({
  file,
  conversation,
}: {
  file: Extract<ExecutionFile, { kind: "browser" }>;
  conversation: BrowserConversation;
}) {
  const [preview, setPreview] = useState<BrowserFilePreview | null>(null);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    setPreview(null);
    setError(undefined);
    setLoading(false);
    return () => request.current?.abort();
  }, [
    conversation.centerId,
    conversation.principalId,
    conversation.projectId,
    conversation.conversationId,
  ]);

  return (
    <>
      <Button
        unstyled
        type="button"
        className="message-attachment composer-execution-file"
        disabled={loading}
        onClick={async () => {
          const identity = applicationIdentity();
          const active = new AbortController();
          request.current = active;
          const stillCurrent = () =>
            !active.signal.aborted && applicationIdentity() === identity;
          setLoading(true);
          setError(undefined);
          try {
            const result = await browserFilePreview(conversation, {
              targetId: file.targetId,
              path: importedFilePath(file),
              name: file.name,
              mime: file.mime,
            });
            if (stillCurrent()) setPreview(result);
          } catch (cause) {
            if (stillCurrent())
              setError(
                cause instanceof Error ? cause.message : "无法打开文件。",
              );
          } finally {
            if (stillCurrent()) setLoading(false);
          }
        }}
      >
        <FileText aria-hidden="true" />
        <span className="composer-execution-file-label">
          <span title={file.name}>{file.name}</span>
          <span className="muted">浏览器文件</span>
        </span>
      </Button>
      {(preview || error) && (
        <RemoteFilePreviewModal
          file={preview}
          loading={null}
          error={error ? { path: file.name, message: error } : null}
          onClose={() => {
            setPreview(null);
            setError(undefined);
          }}
        />
      )}
    </>
  );
}
