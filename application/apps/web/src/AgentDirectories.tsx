import { useEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { FolderKey, X } from "lucide-react";
import { z } from "zod";
import {
  directoryGrantSchema,
  type DirectoryGrant,
} from "../../../packages/core/src/local-files.js";
import { applicationCall } from "./application-transport.js";
import { directoriesListCache } from "./cache/workspace-caches.js";

export function invalidateDirectoriesListCache() {
  directoriesListCache.lists.clear();
}
import { restoreInputToolFocus } from "./input-tool-focus.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

export type DirectoryState = {
  scope: string;
  ready: boolean;
  grants: DirectoryGrant[];
};

/** Permissions belong to a conversation/workspace, never to an open viewer. */
export function AgentDirectories({
  projectId,
  conversationId,
  identity,
  previewTarget,
  disabled,
  onSelecting,
  onState,
  onError,
  variant = "tool",
}: {
  projectId: string;
  conversationId?: string;
  identity: string;
  previewTarget: HTMLElement | null;
  disabled: boolean;
  onSelecting(value: boolean): void;
  onState(value: DirectoryState): void;
  onError(message: string): void;
  variant?: "tool" | "settings";
}) {
  useLocale();
  const projectMode = !conversationId;
  const scope = conversationId
    ? `${projectId}:${conversationId}`
    : `${projectId}:project`;
  const scopePayload = conversationId
    ? { projectId, conversationId }
    : { projectId };
  const cacheKey = `${identity}:${scope}`;
  const initialCached = directoriesListCache.lists.get(cacheKey);
  const [grants, setGrants] = useState<DirectoryGrant[]>(() => initialCached ?? []);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(() => !!initialCached);
  const alive = useRef(true);
  const trigger = useRef<HTMLButtonElement>(null);
  const callbacks = useRef({ onState, onError });
  callbacks.current = { onState, onError };
  function publish(value: DirectoryGrant[]) {
    directoriesListCache.lists.set(cacheKey, value);
    if (!alive.current) return;
    setGrants(value);
    setReady(true);
    callbacks.current.onState({ scope, ready: true, grants: value });
  }
  async function list(force = false) {
    if (!force) {
      const cached = directoriesListCache.lists.get(cacheKey);
      if (cached) return cached;
      const pending = directoriesListCache.inFlight.get(cacheKey);
      if (pending) return pending;
    }
    const promise = (async () => {
      try {
        const rows = z
          .array(directoryGrantSchema)
          .parse(
            await applicationCall(
              "directories.list",
              scopePayload,
              { identityGeneration: identity },
            ),
          );
        directoriesListCache.lists.set(cacheKey, rows);
        return rows;
      } finally {
        directoriesListCache.inFlight.delete(cacheKey);
      }
    })();
    directoriesListCache.inFlight.set(cacheKey, promise);
    return promise;
  }
  useEffect(() => {
    alive.current = true;
    const cached = directoriesListCache.lists.get(cacheKey);
    if (cached) {
      publish(cached);
    } else {
      callbacks.current.onState({ scope, ready: false, grants: [] });
      void list()
        .then(publish)
        .catch((e) => {
          if (alive.current) callbacks.current.onError(e.message);
        });
    }
    return () => {
      alive.current = false;
    };
  }, [cacheKey]);
  async function choose() {
    const origin = trigger.current;
    // The native sheet blurs the renderer. Suspend auto-collapse before IPC,
    // not after its result: otherwise this component is already unmounted.
    flushSync(() => {
      setBusy(true);
      onSelecting(true);
      callbacks.current.onState({ scope, ready: false, grants });
    });
    try {
      if (!window.morphzDesktop?.directories)
        throw new Error(t("common.agentDirectories.desktopUnavailable"));
      await window.morphzDesktop.directories.choose(
        projectId,
        conversationId ?? null,
      );
      if (projectMode) {
        directoriesListCache.lists.deleteByPrefix(`${identity}:${projectId}:`);
      } else {
        directoriesListCache.lists.delete(cacheKey);
      }
      publish(await list(true));
    } catch (e) {
      if (alive.current) {
        callbacks.current.onError((e as Error).message);
        callbacks.current.onState({ scope, ready, grants });
      }
    } finally {
      // Commit the re-enabled trigger before the next-frame focus guard.
      // A fast chooser rejection can otherwise reach that guard while the
      // button is still disabled and leave focus on the document body.
      flushSync(() => {
        if (alive.current) setBusy(false);
        onSelecting(false);
      });
      restoreInputToolFocus(origin);
    }
  }
  async function revoke(grant: DirectoryGrant) {
    const origin = trigger.current;
    setBusy(true);
    callbacks.current.onState({ scope, ready: false, grants });
    try {
      publish(
        z
          .array(directoryGrantSchema)
          .parse(
            await applicationCall(
              "directories.revoke",
              { ...scopePayload, grantId: grant.grantId },
              { identityGeneration: identity },
            ),
          ),
      );
      if (projectMode) {
        directoriesListCache.lists.deleteByPrefix(`${identity}:${projectId}:`);
      }
    } catch (e) {
      if (alive.current) {
        callbacks.current.onError((e as Error).message);
        callbacks.current.onState({ scope, ready, grants });
      }
    } finally {
      // The revoked chip disappears. Return to its still-valid directory
      // tool after React has re-enabled it, without taking focus back from
      // typing or a different scope.
      flushSync(() => {
        if (alive.current) setBusy(false);
      });
      restoreInputToolFocus(origin);
    }
  }
  const grantList = grants.length > 0 && (
    <div
      className="agent-directories"
      aria-label={
        projectMode
          ? t("common.agentDirectories.projectAriaLabel")
          : t("common.agentDirectories.conversationAriaLabel")
      }
    >
      <span className="directory-scope">
        {projectMode
          ? t("common.agentDirectories.projectScopeLabel")
          : t("common.agentDirectories.conversationScopeLabel")}
      </span>
      {grants.map((grant) => {
        const inheritedPrincipal = grant.scope === "principal";
        const inheritedInConversation =
          inheritedPrincipal || (!projectMode && grant.scope === "project");
        return (
          <span className="directory-grant" key={grant.grantId}>
            <span
              title={
                inheritedPrincipal
                  ? t("common.agentDirectories.principalGrantTitle", {
                      path: grant.path,
                    })
                  : projectMode
                    ? t("common.agentDirectories.projectGrantTitle", {
                        path: grant.path,
                      })
                    : inheritedInConversation
                      ? t("common.agentDirectories.inheritedGrantTitle", {
                          path: grant.path,
                        })
                      : t("common.agentDirectories.conversationGrantTitle", {
                          path: grant.path,
                        })
              }
            >
              {variant === "settings" ? (
                <>
                  <strong>{grant.name}</strong>
                  {inheritedPrincipal ? (
                    <small>{t("common.agentDirectories.principalTag")}</small>
                  ) : (
                    inheritedInConversation && (
                      <small>
                        {t("common.agentDirectories.projectDefaultTag")}
                      </small>
                    )
                  )}
                  <small>{grant.path}</small>
                </>
              ) : inheritedPrincipal ? (
                t("common.agentDirectories.principalShort", {
                  name: grant.name,
                })
              ) : inheritedInConversation ? (
                t("common.agentDirectories.inheritedShort", {
                  name: grant.name,
                })
              ) : (
                grant.name
              )}
            </span>
            {!inheritedInConversation && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={disabled || busy}
                aria-label={t("common.agentDirectories.revokeAriaLabel", {
                  name: grant.name,
                })}
                title={t("common.agentDirectories.revokeTitle")}
                onClick={() => void revoke(grant)}
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </Button>
            )}
          </span>
        );
      })}
    </div>
  );
  return (
    <>
      <Button
        ref={trigger}
        variant={variant === "settings" ? "secondary" : "ghost"}
        size={variant === "settings" ? "sm" : "icon"}
        className={
          variant === "settings"
            ? "composer-directory-action mt-2"
            : "icon-button"
        }
        type="button"
        aria-label={
          projectMode
            ? t("common.agentDirectories.addProjectAriaLabel")
            : t("common.agentDirectories.addConversationAriaLabel")
        }
        title={
          projectMode
            ? t("common.agentDirectories.addProjectTitle")
            : t("common.agentDirectories.addConversationTitle")
        }
        disabled={disabled || busy || grants.length >= 8}
        onClick={() => void choose()}
      >
        <FolderKey className="w-4 h-4" aria-hidden="true" />
        {variant === "settings" && (
          <span>
            {projectMode
              ? t("common.agentDirectories.addProjectButton")
              : t("common.agentDirectories.addConversationButton")}
          </span>
        )}
      </Button>
      {variant === "settings" && (
        <>
          {!ready && (
            <p role="status" className="text-xs text-muted-foreground">
              {projectMode
                ? t("common.agentDirectories.loadingProject")
                : t("common.agentDirectories.loadingConversation")}
            </p>
          )}
          {grantList}
        </>
      )}
      {variant !== "settings" &&
        previewTarget &&
        grants.length > 0 &&
        createPortal(grantList, previewTarget)}
    </>
  );
}
