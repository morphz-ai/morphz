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
import { t, useLocale } from "../../i18n/index.js";

function readFailure(cause: unknown, fallback: string) {
  if (cause instanceof ApplicationRequestError && cause.status >= 500)
    return t("code.terminal.readUnavailable");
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
  useLocale();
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
    (uncertainBlocked ? t("code.terminal.uncertainBlocked") : "");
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
    setSelecting(false);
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
      setCatalogError(readFailure(cause, t("code.terminal.errorReadCatalog"))),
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
        throw new Error(t("code.terminal.errorCursorStalled"));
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
        setCatalogError(readFailure(cause, t("code.terminal.errorLoadMore")));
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
    failed: (cause) =>
      setScreenError(readFailure(cause, t("code.terminal.errorReadScreen"))),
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
      onNotice(t("code.terminal.pendingSwitchBlocked"));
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
        onNotice(
          cause instanceof Error
            ? cause.message
            : t("code.terminal.errorSaveSelection"),
        );
    } finally {
      if (current.current === captured) setSelecting(false);
    }
    return false;
  }
  async function openTerminal() {
    if (creating.current || selecting || !active || !client.online) return;
    if (keyboard.current?.pending()) {
      onNotice(t("code.terminal.pendingNewBlocked"));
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
        throw Error(t("code.terminal.createdSelectionNotSaved"));
      if (current.current !== captured) return;
      pendingCreate.current = null;
      void refreshCatalog();
    } catch (cause) {
      if (current.current === captured)
        setCreateError(
          cause instanceof ApplicationRequestError && cause.status >= 500
            ? t("code.terminal.createReceiptPending")
            : cause instanceof Error
              ? cause.message
              : t("code.terminal.createReceiptUnconfirmed"),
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
    <section className="terminal-app" aria-label={t("code.terminal.appAria")}>
      <header className="terminal-toolbar">
        <TabsList
          ref={tabStrip}
          unstyled
          className="terminal-tabs"
          aria-label={t("code.terminal.tabsAria")}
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
            aria-label={t("code.terminal.fullAccessAria")}
            title={t("code.terminal.fullAccessTitle")}
          >
            <ShieldAlert size={14} aria-hidden="true" />
          </span>
        )}
        {view?.screen?.previous_available && (
          <Button
            unstyled
            className="icon-button"
            aria-label={t("code.terminal.olderOutput")}
            disabled={scrollback >= 500}
            title={t("code.terminal.olderOutput")}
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
            aria-label={t("code.terminal.newerOutput")}
            title={t("code.terminal.newerOutput")}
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
            aria-label={t("code.terminal.latestScreenAria")}
            title={t("code.terminal.latestScreenTitle")}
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
                ? t("code.terminal.copyAriaCopied")
                : copyState === "failed"
                  ? t("code.terminal.copyAriaFailed")
                  : t("code.terminal.copyAriaIdle")
            }
            title={
              copyState === "copied"
                ? t("code.common.copied")
                : copyState === "failed"
                  ? t("code.terminal.copyAriaFailed")
                  : t("code.terminal.copyAriaIdle")
            }
          >
            {copyState === "copied" ? <Check size={15} /> : <Copy size={15} />}
          </Button>
        )}
        <Button
          unstyled
          className="icon-button terminal-new"
          aria-label={
            opening
              ? t("code.terminal.newAriaOpening")
              : createError
                ? t("code.terminal.newAriaCheck")
                : t("code.terminal.newAriaIdle")
          }
          title={
            opening
              ? t("code.terminal.newTitleOpening")
              : createError
                ? t("code.terminal.newTitleCheck")
                : t("code.terminal.newAriaIdle")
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
            aria-label={t("code.terminal.refreshAria")}
            title={t("code.terminal.refreshTitle")}
            onClick={retryRead}
          >
            <RefreshCw size={15} />
          </Button>
        )}
      </header>
      {createError && (
        <div className="terminal-notice" role="status">
          {t("code.terminal.createErrorNotice", { error: createError })}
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
          <span>{t("code.terminal.disconnectedNotice")}</span>
          <Button
            variant="secondary"
            size="xs"
            disabled={!client.online}
            onClick={retryRead}
          >
            {t("code.terminal.refreshCheck")}
          </Button>
        </div>
      )}
      {scrollback > 0 && (
        <div
          className="terminal-notice terminal-scrollback-banner"
          role="status"
        >
          <span>
            {t("code.terminal.scrollbackBanner", { lines: scrollback })}
          </span>
          <Button
            variant="secondary"
            size="xs"
            onClick={() => setScrollback(0)}
          >
            {t("code.terminal.jumpToBottom")}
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
                ? t("code.common.copied")
                : pendingCopy === "failed"
                  ? t("code.terminal.pendingCopyFailed")
                  : t("code.terminal.pendingCopyIdle")}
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
            {t("code.terminal.acknowledgeReset")}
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
              {connectionNotice ? null : t("code.terminal.readingScreen")}
            </div>
          )}
        </>
      ) : (
        <div className="terminal-empty">
          <SquareTerminal size={28} strokeWidth={1.5} />
          <p role="status">
            {records.length
              ? t("code.terminal.emptySelect")
              : !client.online
                ? t("code.terminal.emptyOffline")
                : catalogError
                  ? t("code.terminal.emptyUnavailable")
                  : !feed?.ready
                    ? t("code.terminal.emptyConnecting")
                    : catalog?.scope !== identity
                      ? t("code.terminal.emptyReading")
                      : t("code.terminal.emptyNone")}
          </p>
          {!records.length && (
            <Button
              variant="secondary"
              size="sm"
              disabled={opening || selecting || !client.online}
              onClick={() => void openTerminal()}
            >
              {t("code.terminal.newTerminalButton")}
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
            {loadingMore
              ? t("code.terminal.loadingMore")
              : t("code.terminal.loadMoreTerminals")}
          </Button>
        </div>
      )}
    </section>
  );
}
