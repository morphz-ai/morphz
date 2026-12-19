import { useCallback, useEffect, useState } from "react";
import type { CollaboratorView } from "../../../../packages/core/src/collaborators.js";
import { listCollaborators } from "./collaborator-client.js";
import { t } from "../i18n/index.js";

export function useCollaborators(options: {
  enabled: boolean;
  revision: number;
  status?: "active" | "disabled" | "revoked";
  limit?: number;
}) {
  const { enabled, revision, status = "active", limit = 100 } = options;
  const [collaborators, setCollaborators] = useState<CollaboratorView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);

  const refresh = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    setLoading(true);
    setError("");
    void listCollaborators({ status, limit }, abort.signal)
      .then((items) => {
        if (abort.signal.aborted) return;
        setCollaborators(items);
      })
      .catch((err) => {
        if (abort.signal.aborted) return;
        setError(
          err instanceof Error && err.message
            ? err.message
            : t("collaborators.error.loadList"),
        );
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [enabled, revision, status, limit, reloadNonce]);

  const upsertCollaborator = useCallback((next: CollaboratorView) => {
    setCollaborators((prev) => {
      const idx = prev.findIndex((item) => item.id === next.id);
      if (idx < 0) return [next, ...prev];
      const copy = [...prev];
      copy[idx] = next;
      return copy;
    });
  }, []);

  const removeCollaborator = useCallback((collaboratorId: string) => {
    setCollaborators((prev) => prev.filter((item) => item.id !== collaboratorId));
  }, []);

  return {
    collaborators,
    loading,
    error,
    refresh,
    upsertCollaborator,
    removeCollaborator,
  };
}
