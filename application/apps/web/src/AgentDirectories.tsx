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
import { restoreInputToolFocus } from "./input-tool-focus.js";
import { Button } from "./components/ui/index.js";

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
        throw new Error("当前桌面尚未加载目录授权，请重开应用。");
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
      aria-label={projectMode ? "此项目的默认目录读写权限" : "此对话的目录读写权限"}
    >
      <span className="directory-scope">
        {projectMode ? "项目默认可读写" : "Agent 可读写"}
      </span>
      {grants.map((grant) => {
        const inheritedInConversation =
          !projectMode && grant.scope === "project";
        return (
          <span className="directory-grant" key={grant.grantId}>
            <span
              title={
                projectMode
                  ? `${grant.path}\n此项目在本机执行时默认可读写，移除后立即收回全部对话的访问权限。`
                  : inheritedInConversation
                    ? `${grant.path}\n继承自项目默认读写目录；如需移除，请前往「项目概览」。`
                    : `${grant.path}\n仅此对话在本机执行时可用，可随时撤销。`
              }
            >
              {variant === "settings" ? (
                <>
                  <strong>{grant.name}</strong>
                  {inheritedInConversation && <small>项目默认</small>}
                  <small>{grant.path}</small>
                </>
              ) : inheritedInConversation ? (
                `${grant.name} · 项目`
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
                aria-label={`撤销 ${grant.name} 的读写权限`}
                title="撤销权限，包括进行中工作的后续文件访问"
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
        aria-label={projectMode ? "添加项目读写目录" : "授权 Agent 读写目录"}
        title={
          projectMode
            ? "项目内的对话在本机执行时，可读写所选目录"
            : "仅此对话在本机执行时，可读写所选目录"
        }
        disabled={disabled || busy || grants.length >= 8}
        onClick={() => void choose()}
      >
        <FolderKey className="w-4 h-4" aria-hidden="true" />
        {variant === "settings" && (
          <span>{projectMode ? "添加项目目录" : "添加读写目录"}</span>
        )}
      </Button>
      {variant === "settings" && (
        <>
          {!ready && (
            <p role="status" className="text-xs text-muted-foreground">
              {projectMode ? "正在读取项目默认目录…" : "正在读取此对话的目录权限…"}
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
