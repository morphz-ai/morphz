import { subscribeTerminalChanges } from "../../application-transport.js";
import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerDownLeft,
  Plus,
  RefreshCw,
  ShieldAlert,
  SquareTerminal,
  Unplug,
} from "lucide-react";
import type { ApplicationInstance } from "../../../../../packages/core/src/applications.js";
import type {
  TerminalRecord,
  TerminalView,
} from "../../../../../packages/core/src/terminal.js";
import type { WorkspaceClient } from "../../client.js";
import { copyText } from "../../clipboard-text.js";
import { useObservedRead } from "../../useObservedRead.js";
import { ApplicationRequestError } from "../../../../../packages/core/src/application-api.js";
import { TerminalCanvas } from "./TerminalCanvas.js";
export { TerminalCanvas } from "./TerminalCanvas.js";
import { TerminalInput } from "./terminal-input.js";
import type { TerminalContext } from "./terminal-context.js";
import {
  terminalConnectionNotice,
  terminalSessionDescription,
} from "./terminal-presentation.js";
import { Button, TabsList, TabsTrigger } from "../../components/ui/index.js";

function readFailure(cause: unknown, fallback: string) {
  if (cause instanceof ApplicationRequestError && cause.status >= 500)
    return "终端暂不可读取，请检查 Runtime 连接后重试。";
  return cause instanceof Error ? cause.message : fallback;
}

/** A real Runtime PTY view. The shared composer remains the only Agent input;
 * opening this component never spawns a shell or sends a command. */
export function Terminal({
  client,
  instance,
  projectId,
  conversationId,
  active,
  onNotice,
  onContext,
}: {
  client: WorkspaceClient;
  instance: ApplicationInstance;
  projectId: string;
  conversationId?: string;
  active: boolean;
  onNotice: (message: string) => void;
  onContext?: (context: TerminalContext) => void;
}) {
  const [selection, setSelection] = useState<string | null>(
    typeof instance.state.terminalId === "string"
      ? instance.state.terminalId
      : null,
  );
  const [catalog, setCatalog] = useState<{
    scope: string;
    terminals: TerminalRecord[];
    hasMore: boolean;
    nextCursor?: string | null;
  } | null>(null);
  const [observation, setObservation] = useState<{
    scope: string;
    view: TerminalView;
  } | null>(null);
  const [catalogError, setCatalogError] = useState("");
  const [screenError, setScreenError] = useState("");
  const error = screenError || catalogError;
  const [tick, setTick] = useState(0);
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || !document.hidden,
  );
  const [hints, setHints] = useState<{
    scope: string;
    catalog: number;
    screen: number;
    ready: boolean;
  } | null>(null);
  const [scrollback, setScrollback] = useState(0);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const [selecting, setSelecting] = useState(false);
  const [opening, setOpening] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const catalogGeneration = useRef(0);
  const catalogPageBusy = useRef(false);
  const [createError, setCreateError] = useState("");
  const creating = useRef(false);
  const pendingCreate = useRef<{
    identity: string;
    commandId: string;
    terminal?: TerminalRecord;
  } | null>(null);
  const [inputError, setInputError] = useState("");
  const [pendingCopy, setPendingCopy] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const keyboard = useRef<TerminalInput | null>(null);
  const api = useRef(client);
  api.current = client;
  const contextListener = useRef(onContext);
  contextListener.current = onContext;
  const identity = JSON.stringify([
    client.boot?.centerId,
    client.boot?.principalId,
    client.boot?.csrfToken,
    instance.id,
    projectId,
    conversationId,
  ]);
  const current = useRef(identity);
  current.current = identity;
  const scope = {
    projectId,
    artifactId: null,
    ...(conversationId ? { conversationId } : {}),
  };
  const observationScope = JSON.stringify([identity, selection, scrollback]);
  const currentScreen = useRef(observationScope);
  currentScreen.current = observationScope;
  const automaticSelection = useRef("");
  const view =
    observation?.scope === observationScope ? observation.view : null;
  const pageRecords = catalog?.scope === identity ? catalog.terminals : [];
  // The exact selected resource has its own authorized point read. Keep its
  // tab when it is outside this directory page; never drain older pages just
  // to rediscover a selection whose native metadata is already available.
  const records =
    view && !pageRecords.some((record) => record.id === view.terminal.id)
      ? [view.terminal, ...pageRecords]
      : pageRecords;
  const terminal = view?.terminal ?? records.find((t) => t.id === selection);
  const tabStrip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = tabStrip.current;
    if (!active || !strip || !selection) return;
    const reveal = () => {
      const tab = strip.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!tab) return;
      const outer = strip.getBoundingClientRect();
      const rect = tab.getBoundingClientRect();
      if (rect.left < outer.left) strip.scrollLeft -= outer.left - rect.left;
      else if (rect.right > outer.right) strip.scrollLeft += rect.right - outer.right;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [active, selection, records.length]);
  useEffect(() => {
    if (active && terminal && terminal.id === selection)
      contextListener.current?.({
        instanceId: instance.id,
        projectId,
        conversationId,
        terminalId: terminal.id,
        title: terminal.title,
      });
  }, [active, identity, selection, terminal?.id, terminal?.title]);
  const feedScope = JSON.stringify([identity, selection]);
  const feed = hints?.scope === feedScope ? hints : null;
  const connected = !!view?.connected && !!feed?.ready && client.online && !error;
  const connectionNotice = terminalConnectionNotice(
    client.online,
    error,
    terminal,
    view,
  );
  const [clearedUncertain, setClearedUncertain] = useState<{
    id: string;
    revision: number;
  } | null>(null);
  const uncertainBlocked =
    terminal?.last_input_status === "uncertain" &&
    !(
      clearedUncertain &&
      clearedUncertain.id === terminal.id &&
      clearedUncertain.revision === terminal.revision
    );
  const inputFailure =
    inputError ||
    (uncertainBlocked
      ? "上次输入的提交结果待核对，已暂停后续输入；不会自动重发。"
      : "");
  const canInput =
    active &&
    connected &&
    !!view?.input_supported &&
    !inputError &&
    scrollback === 0 &&
    !uncertainBlocked;
  const liveInputScope = useRef({ identity, selection });
  liveInputScope.current = { identity, selection };
  useEffect(() => {
    setInputError("");
    setPendingCopy("idle");
    if (!selection || !view?.input_supported || !terminal) return;
    const captured = identity;
    const controller = new TerminalInput(
      terminal.revision,
      (command) => {
        if (
          liveInputScope.current.identity !== captured ||
          liveInputScope.current.selection !== selection ||
          !api.current.online
        )
          throw Error("terminal input scope changed");
        return api.current.terminalCommand(scope, selection, command);
      },
      () => {
        setScrollback(0);
        setTick((n) => n + 1);
      },
      setInputError,
    );
    controller.setEnabled(active);
    keyboard.current = controller;
    return () => {
      controller.dispose();
      if (keyboard.current === controller) keyboard.current = null;
    };
  }, [identity, selection, view?.input_supported]);
  useEffect(() => {
    keyboard.current?.setEnabled(active && connected);
  }, [active, connected]);
  useEffect(() => {
    if (terminal)
      keyboard.current?.observe(
        terminal.revision,
        terminal.rows,
        terminal.cols,
      );
  }, [terminal?.revision, terminal?.rows, terminal?.cols]);

  useEffect(() => {
    setSelection(
      typeof instance.state.terminalId === "string"
        ? instance.state.terminalId
        : null,
    );
    setCatalog(null);
    setObservation(null);
    setCatalogError("");
    setScreenError("");
    setScrollback(0);
    setCopyState("idle");
    setOpening(false);
    setCreateError("");
    setClearedUncertain(null);
    pendingCreate.current = null;
    creating.current = false;
    automaticSelection.current = "";
  }, [identity]);
  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  const [reconnect, setReconnect] = useState(0);
  useEffect(() => {
    if (!active || !client.online || !visible) return;
    let closed = false;
    setHints(null);
    const dispose = subscribeTerminalChanges(
      { kind: "terminal", scope, terminalId: selection },
      (change) => {
        if (
          closed ||
          current.current !== identity ||
          liveInputScope.current.selection !== selection
        )
          return;
        setHints((previous) => ({
          scope: feedScope,
          ready: true,
          catalog:
            (previous?.scope === feedScope ? previous.catalog : 0) +
            (change.catalog ? 1 : 0),
          screen:
            (previous?.scope === feedScope ? previous.screen : 0) +
            (change.screen ? 1 : 0),
        }));
      },
      {
        onClosed: () => {
          if (!closed)
            setHints((previous) =>
              previous?.scope === feedScope
                ? { ...previous, ready: false }
                : { scope: feedScope, ready: false, catalog: 0, screen: 0 },
            );
        },
      },
    );
    return () => {
      closed = true;
      dispose();
    };
  }, [identity, selection, active, client.online, visible, reconnect]);
  function retryRead() {
    if (!feed?.ready) {
      // Observers are disabled while disconnected. Reopen the subscription so
      // its first change revalidates both snapshots without replaying input.
      setReconnect((attempt) => attempt + 1);
      return;
    }
    void refreshCatalog();
    void refreshView();
  }
  const refreshCatalog = useObservedRead({
    scope: identity,
    enabled: active && client.online && visible && !!feed?.ready,
    revision: feed?.catalog ?? 0,
    invalidation: "coalesce",
    read: (signal) => api.current.terminalCatalog(scope, signal),
    publish: (page) => {
      catalogGeneration.current++;
      setCatalog({
        scope: identity,
        terminals: page.terminals,
        hasMore: page.has_more,
        nextCursor: page.next_cursor,
      });
      setCatalogError("");
    },
    failed: (cause) =>
      setCatalogError(readFailure(cause, "无法读取终端会话。")),
  });
  async function loadMoreCatalog() {
    if (
      catalogPageBusy.current ||
      catalog?.scope !== identity ||
      !catalog.nextCursor
    )
      return;
    const captured = identity,
      cursor = catalog.nextCursor,
      generation = catalogGeneration.current;
    catalogPageBusy.current = true;
    setLoadingMore(true);
    try {
      const page = await api.current.terminalCatalog(scope, undefined, cursor);
      if (
        current.current !== captured ||
        catalogGeneration.current !== generation
      )
        return;
      if (page.has_more && (!page.next_cursor || page.next_cursor === cursor))
        throw new Error("终端分页没有推进，请重新载入列表。");
      setCatalog((previous) =>
        previous?.scope !== captured || previous.nextCursor !== cursor
          ? previous
          : {
              ...previous,
              terminals: [
                ...new Map(
                  [...previous.terminals, ...page.terminals].map((record) => [
                    record.id,
                    record,
                  ]),
                ).values(),
              ],
              hasMore: page.has_more,
              nextCursor: page.next_cursor,
            },
      );
      setCatalogError("");
    } catch (cause) {
      if (
        current.current === captured &&
        catalogGeneration.current === generation
      )
        setCatalogError(readFailure(cause, "无法载入更多终端。"));
    } finally {
      catalogPageBusy.current = false;
      setLoadingMore(false);
    }
  }
  const refreshView = useObservedRead({
    scope: observationScope,
    enabled: active && client.online && visible && !!selection && !!feed?.ready,
    revision: tick + (feed?.screen ?? 0),
    invalidation: "coalesce",
    read: (signal) =>
      api.current.terminalRead(scope, selection!, scrollback, signal),
    publish: (view) => {
      setObservation({ scope: observationScope, view });
      setScreenError("");
    },
    failed: (cause) => setScreenError(readFailure(cause, "无法读取终端屏幕。")),
  });
  useEffect(() => {
    setCopyState("idle");
  }, [observationScope, view?.screen?.text]);
  useEffect(() => {
    const key = JSON.stringify([identity, records[0]?.id]);
    if (
      active &&
      !selection &&
      records.length === 1 &&
      !selecting &&
      automaticSelection.current !== key
    ) {
      automaticSelection.current = key;
      void select(records[0]!.id);
    }
  }, [active, selection, records[0]?.id, records.length, selecting, identity]);

  async function select(id: string) {
    if (selection === id) return true;
    if (selecting) return false;
    if (keyboard.current?.pending()) {
      onNotice("当前仍有未确认输入，请先核对并复制；切换不会重发这些文字。");
      return false;
    }
    const captured = identity;
    setSelecting(true);
    try {
      await client.execute({
        type: "set-application-state",
        instanceId: instance.id,
        expectedRevision: instance.revision,
        state: { terminalId: id },
      });
      if (current.current === captured) {
        setSelection(id);
        setScrollback(0);
        setObservation(null);
        setCopyState("idle");
        return true;
      }
    } catch (cause) {
      if (current.current === captured)
        onNotice(cause instanceof Error ? cause.message : "终端选择未保存。");
    } finally {
      if (current.current === captured) setSelecting(false);
    }
    return false;
  }
  async function openTerminal() {
    if (creating.current || selecting || !active || !client.online) return;
    if (keyboard.current?.pending()) {
      onNotice("当前仍有未确认输入，请先核对并复制，再新建终端。");
      return;
    }
    const captured = identity;
    const pending =
      pendingCreate.current?.identity === identity
        ? pendingCreate.current
        : { identity, commandId: crypto.randomUUID() };
    pendingCreate.current = pending;
    creating.current = true;
    setOpening(true);
    setCreateError("");
    try {
      // A lost receipt is reconciled using the same command identity. Neither
      // a refresh nor a render retries creation or prepares an Agent message.
      const record =
        pending.terminal ??
        (await api.current.terminalOpen(scope, pending.commandId)).terminal;
      pending.terminal = record;
      if (current.current !== captured) return;
      setCatalog((page) => ({
        scope: identity,
        terminals: [
          record,
          ...(page?.scope === identity ? page.terminals : []).filter(
            (item) => item.id !== record.id,
          ),
        ].slice(0, 50),
        hasMore: page?.scope === identity ? page.hasMore : false,
        nextCursor: page?.scope === identity ? page.nextCursor : null,
      }));
      if (!(await select(record.id)))
        throw Error("终端已创建，选择未保存；点击核对新建，不会重复创建。");
      if (current.current !== captured) return;
      pendingCreate.current = null;
      void refreshCatalog();
    } catch (cause) {
      if (current.current === captured)
        setCreateError(
          cause instanceof ApplicationRequestError && cause.status >= 500
            ? "新建回执暂未确认，请点击加号核对。"
            : cause instanceof Error
              ? cause.message
              : "新建回执尚未确认；再次点击仅核对同一次新建。",
        );
    } finally {
      if (current.current === captured) {
        creating.current = false;
        setOpening(false);
      }
    }
  }
  async function copy() {
    if (!view?.screen) return;
    const captured = observationScope;
    try {
      await copyText(view.screen.text);
      if (currentScreen.current === captured) setCopyState("copied");
    } catch {
      if (currentScreen.current === captured) setCopyState("failed");
    }
  }
  return (
    <section className="terminal-app" aria-label="Terminal 认知应用">
      <header className="terminal-toolbar">
        <TabsList
          ref={tabStrip}
          unstyled
          className="terminal-tabs"
          aria-label="终端会话"
        >
          {(() => {
            const hasSelected = records.some((r) => r.id === selection);
            return records.map((stored, index) => {
              const record =
                stored.id === selection && view ? view.terminal : stored;
              return (
                <TabsTrigger
                  unstyled
                  active={selection === record.id}
                  tabIndex={
                    selection === record.id || (!hasSelected && index === 0)
                      ? 0
                      : -1
                  }
                  title={terminalSessionDescription(
                    record,
                    client.online && !error,
                  )}
                  aria-description={terminalSessionDescription(
                    record,
                    client.online && !error,
                  )}
                  key={record.id}
                  disabled={selecting || opening}
                  onClick={() => void select(record.id)}
                >
                  <span
                    className={`terminal-status-dot terminal-status-${client.online && !error ? record.status : "unknown"}`}
                  />
                  <span>{record.title}</span>
                </TabsTrigger>
              );
            });
          })()}
        </TabsList>
        {terminal?.sandbox_status === "disabled" && (
          <span
            className="terminal-access"
            role="img"
            tabIndex={0}
            aria-label="当前终端为完全访问，无工作区沙盒限制"
            title="当前终端为完全访问，无工作区沙盒限制。权限详情见会话标签。"
          >
            <ShieldAlert size={14} aria-hidden="true" />
          </span>
        )}
        {view?.screen?.previous_available && (
          <Button
            unstyled
            className="icon-button"
            aria-label="此前输出"
            disabled={scrollback >= 500}
            title="此前输出"
            onClick={() =>
              setScrollback(
                Math.min(500, scrollback + (view?.screen?.rows ?? 24)),
              )
            }
          >
            <ChevronUp size={15} />
          </Button>
        )}
        {scrollback > 0 && (
          <Button
            unstyled
            className="icon-button"
            aria-label="较新输出"
            title="较新输出"
            onClick={() =>
              setScrollback(
                Math.max(0, scrollback - (view?.screen?.rows ?? 24)),
              )
            }
          >
            <ChevronDown size={15} />
          </Button>
        )}
        {scrollback > 0 && (
          <Button
            unstyled
            className="icon-button terminal-latest"
            aria-label="最新屏幕"
            title="返回最新屏幕，恢复键盘输入"
            onClick={() => setScrollback(0)}
          >
            <CornerDownLeft size={15} />
          </Button>
        )}
        {view?.screen && (
          <Button
            unstyled
            className="icon-button terminal-copy"
            onClick={() => void copy()}
            aria-label={
              copyState === "copied"
                ? "已复制终端文本"
                : copyState === "failed"
                  ? "复制失败，点击重试"
                  : "复制当前屏幕文本"
            }
            title={
              copyState === "copied"
                ? "已复制"
                : copyState === "failed"
                  ? "复制失败，点击重试"
                  : "复制当前屏幕文本"
            }
          >
            {copyState === "copied" ? <Check size={15} /> : <Copy size={15} />}
          </Button>
        )}
        <Button
          unstyled
          className="icon-button terminal-new"
          aria-label={
            opening ? "正在新建终端" : createError ? "核对新建终端" : "新终端"
          }
          title={
            opening
              ? "正在新建终端…"
              : createError
                ? "核对上一次新建，不重复创建"
                : "新终端"
          }
          aria-busy={opening}
          disabled={opening || selecting || !client.online}
          onClick={() => void openTerminal()}
        >
          <Plus size={16} />
        </Button>
        {(error || view?.checkpoint) && client.online && (
          <Button
            unstyled
            className="icon-button terminal-refresh"
            aria-label="刷新终端"
            title="重新核对终端，不执行命令"
            onClick={retryRead}
          >
            <RefreshCw size={15} />
          </Button>
        )}
      </header>
      {createError && (
        <div className="terminal-notice" role="status">
          {createError}　未发送 Agent 消息；核对使用原新建编号，不会重放命令。
        </div>
      )}
      {connectionNotice && (
        <div className="terminal-notice" role="status">
          <Unplug size={15} />
          <span>{connectionNotice}</span>
        </div>
      )}
      {feed && !feed.ready && client.online && !connectionNotice && (
        <div className="terminal-notice" role="status">
          <Unplug size={15} />
          <span>终端实时连接已断开，等待恢复或点击刷新核对。</span>
          <Button
            variant="secondary"
            size="xs"
            disabled={!client.online}
            onClick={retryRead}
          >
            刷新核对
          </Button>
        </div>
      )}
      {scrollback > 0 && (
        <div
          className="terminal-notice terminal-scrollback-banner"
          role="status"
        >
          <span>
            正在回看历史输出（上翻 {scrollback} 行），键盘输入已暂停。
          </span>
          <Button
            variant="secondary"
            size="xs"
            onClick={() => setScrollback(0)}
          >
            跳回底部
          </Button>
        </div>
      )}
      {inputFailure && (
        <div className="terminal-notice terminal-input-error" role="status">
          <span>{inputFailure}</span>
          {keyboard.current?.pending() && (
            <Button
              variant="secondary"
              size="xs"
              onClick={() => {
                void copyText(keyboard.current?.pending() ?? "").then(
                  () => setPendingCopy("copied"),
                  () => setPendingCopy("failed"),
                );
              }}
            >
              {pendingCopy === "copied"
                ? "已复制"
                : pendingCopy === "failed"
                  ? "复制失败，重试"
                  : "复制未确认输入"}
            </Button>
          )}
          <Button
            variant="secondary"
            size="xs"
            onClick={() => {
              if (
                keyboard.current &&
                !keyboard.current.acknowledgeAndReset(terminal?.revision)
              )
                return;
              setInputError("");
              setPendingCopy("idle");
              if (terminal) {
                setClearedUncertain({
                  id: terminal.id,
                  revision: terminal.revision,
                });
              }
              void refreshView();
            }}
          >
            已核对，清除并恢复输入
          </Button>
        </div>
      )}
      {terminal ? (
        <>
          {view?.screen ? (
            <TerminalCanvas
              screen={view.screen}
              connected={connected}
              canInput={canInput}
              onData={(data) => keyboard.current?.input(data)}
              onResize={(rows, cols) => keyboard.current?.resize(rows, cols)}
              onWheelScroll={(delta) =>
                setScrollback((prev) => {
                  if (
                    delta > 0 &&
                    !view?.screen?.previous_available &&
                    prev === 0
                  )
                    return 0;
                  return Math.max(0, Math.min(500, prev + delta));
                })
              }
            />
          ) : (
            <div
              className="terminal-loading"
              role={connectionNotice ? undefined : "status"}
            >
              {connectionNotice ? null : "正在读取终端屏幕…"}
            </div>
          )}
        </>
      ) : (
        <div className="terminal-empty">
          <SquareTerminal size={28} strokeWidth={1.5} />
          <p role="status">
            {records.length
              ? "选择终端"
              : !client.online
                ? "暂时无法连接终端"
                : catalogError
                  ? "终端会话暂不可用"
                  : !feed?.ready
                    ? "正在连接终端…"
                    : catalog?.scope !== identity
                      ? "正在读取终端会话…"
                      : "还没有终端会话"}
          </p>
          {!records.length && (
            <Button
              variant="secondary"
              size="sm"
              className="secondary-action"
              disabled={opening || selecting || !client.online}
              onClick={() => void openTerminal()}
            >
              新建终端
            </Button>
          )}
        </div>
      )}
      {catalog?.scope === identity && catalog.hasMore && (
        <div className="terminal-notice">
          <Button
            variant="secondary"
            size="sm"
            disabled={loadingMore || !catalog.nextCursor}
            onClick={() => void loadMoreCatalog()}
          >
            {loadingMore ? "正在载入…" : "载入更多终端"}
          </Button>
        </div>
      )}
    </section>
  );
}
