import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { browserRoutePreference } from "./ComposerBrowserPreference.js";
import {
  composerSelectionsSchema,
  defaultSharedComposerPreferences,
  sharedComposerPreferencesSchema,
  type ComposerPreferenceField,
  type ComposerSelections,
} from "../../../packages/core/src/composer-preferences.js";
import {
  applicationCall,
  subscribeWorkspaceDomainChanges,
} from "./application-transport.js";
import { scopedStorage } from "./local-preferences.js";
import { t, useLocale } from "./i18n/index.js";

export function useComposerPreferences(
  identity:
    { centerId: string; principalId: string; csrfToken: string } | undefined,
  online: boolean,
) {
  useLocale();
  const generation = identity?.csrfToken ?? "";
  const browserRoutes = useMemo(
    () => identity && browserRoutePreference(identity.centerId, identity.principalId),
    [identity?.centerId, identity?.principalId],
  );
  const scope = `${identity?.centerId}:${identity?.principalId}`;
  const key = "composer-preferences";
  const current = useRef({ generation, scope, key });
  current.current = { generation, scope, key };
  const [local, setLocal] = useState<{
    scope: string;
    key: string;
    value: ComposerSelections;
  }>();
  const readLocal = () =>
    composerSelectionsSchema.safeParse(scopedStorage(scope).readLocal(key, {}))
      .data ?? {};
  const localValue =
    local?.scope === scope && local.key === key ? local.value : readLocal();
  const [remote, setRemote] = useState({
    generation,
    value: defaultSharedComposerPreferences,
  });
  const remoteRef = useRef(remote);
  remoteRef.current = remote;
  const shared =
    remote.generation === generation
      ? remote.value
      : defaultSharedComposerPreferences;
  const [error, setError] = useState("");
  const [pending, setPending] = useState<{
    generation: string;
    operations: {
      id: symbol;
      field: ComposerPreferenceField;
      values?: ComposerSelections;
    }[];
  }>({ generation, operations: [] });
  const operations =
    pending.generation === generation ? pending.operations : [];
  const writes = useRef(Promise.resolve());
  const refresh = useCallback(async () => {
    if (!generation || !online) return false;
    try {
      const value = sharedComposerPreferencesSchema.parse(
        await applicationCall("composer-preferences.read", undefined, {
          identityGeneration: generation,
        }),
      );
      if (current.current.generation !== generation) return false;
      const old = remoteRef.current;
      if (old.generation === generation && old.value.revision > value.revision)
        return true;
      remoteRef.current = { generation, value };
      setRemote({ generation, value });
      setError("");
      return true;
    } catch {
      if (current.current.generation === generation)
        setError(t("common_b.composerPrefs.readFailed"));
      return false;
    }
  }, [generation, online]);
  useEffect(() => {
    void refresh();
    const foreground = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", foreground);
    const unsubscribe = subscribeWorkspaceDomainChanges((change) => {
      if (
        change.reason === "resync" ||
        change.accessChanged ||
        change.domains?.includes("composer-preferences")
      )
        void refresh();
    });
    document.addEventListener("visibilitychange", foreground);
    return () => {
      window.removeEventListener("focus", foreground);
      unsubscribe();
      document.removeEventListener("visibilitychange", foreground);
    };
  }, [refresh]);
  function selected<K extends ComposerPreferenceField>(
    field: K,
  ): ComposerSelections[K] {
    const selection = operations.findLast(
      (operation) => operation.field === field && operation.values,
    );
    if (selection?.values) return selection.values[field];
    return shared.sync[field] && shared.values[field] !== undefined
      ? shared.values[field]
      : localValue[field];
  }
  const values: ComposerSelections = {
    inference: selected("inference"),
    target: selected("target"),
    approval: selected("approval"),
  };
  function writeShared(
    field: ComposerPreferenceField,
    patch: ComposerSelections,
    enabled?: boolean,
  ) {
    const id = Symbol(field);
    setPending((state) => ({
      generation,
      operations: [
        ...(state.generation === generation ? state.operations : []),
        { id, field, values: enabled === undefined ? patch : undefined },
      ],
    }));
    writes.current = writes.current
      .then(async () => {
        if (current.current.generation !== generation) return;
        const latest = remoteRef.current;
        const next = sharedComposerPreferencesSchema.parse(
          await applicationCall(
            "composer-preferences.update",
            {
              field,
              enabled,
              values: patch,
              expectedRevision:
                latest.generation === generation ? latest.value.revision : 0,
            },
            { identityGeneration: generation },
          ),
        );
        if (current.current.generation !== generation) return;
        if (
          remoteRef.current.generation !== generation ||
          remoteRef.current.value.revision <= next.revision
        ) {
          remoteRef.current = { generation, value: next };
          setRemote({ generation, value: next });
        }
        setError("");
      })
      .catch(async () => {
        if (current.current.generation !== generation) return;
        const refreshed = await refresh();
        if (current.current.generation !== generation) return;
        const actual = remoteRef.current.value;
        const confirmed =
          refreshed &&
          actual.sync[field] === (enabled ?? true) &&
          (!(field in patch) ||
            JSON.stringify(actual.values[field]) ===
              JSON.stringify(patch[field]));
        if (!confirmed) setError(t("common_b.composerPrefs.updateUnconfirmed"));
      })
      .finally(() => {
        setPending((state) =>
          state.generation === generation
            ? {
                generation,
                operations: state.operations.filter(
                  (operation) => operation.id !== id,
                ),
              }
            : state,
        );
      });
    return writes.current;
  }
  function edit<K extends ComposerPreferenceField>(
    field: K,
    value: ComposerSelections[K],
  ) {
    const patch = { [field]: value };
    const next = composerSelectionsSchema.parse({ ...localValue, ...patch });
    scopedStorage(scope).writeLocal(key, next);
    setLocal({ scope, key, value: next });
    if (shared.sync[field]) void writeShared(field, patch);
  }
  return {
    values,
    browserRoutes,
    sync: shared.sync,
    error,
    saving: operations.length > 0,
    refresh,
    edit,
    toggle(field: ComposerPreferenceField, enabled: boolean) {
      const seed = enabled
        ? {
            [field]:
              values[field] ??
              (field === "inference"
                ? { model: null, reasoningEffort: null }
                : null),
          }
        : {};
      return writeShared(field, seed, enabled);
    },
  };
}
export type ComposerPreferences = ReturnType<typeof useComposerPreferences>;
