import { createContext, useCallback, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { t } from '../../i18n/index.js';
import type {
  MonitorCockpitSnapshot, MonitorContextSnapshot, MonitorLiveEvent, MonitorTokenAttempt, MonitorTokensSnapshot,
} from '../../../../../packages/core/src/monitor.js';
import { applicationCall, subscribeMonitorEvents } from '../../application-transport.js';
import { mergeTokenWindow } from './monitor-live-state.js';

import { createTelemetry } from './monitor-telemetry.js';
import { MonitorLayoutProvider } from './MonitorLayout.js';

const limit = 25;
type Demand = { conversationId?: string };
type State = {
  tokens: MonitorTokensSnapshot | null;
  cockpit: MonitorCockpitSnapshot | null;
  connected: boolean;
  loading: boolean;
  error: string;
};
const empty: State = { tokens: null, cockpit: null, connected: false, loading: false, error: '' };

// One source per mounted workspace, never a process-wide cache. Only the active
// cockpit requests process and memory data; the inspector needs just the head.
function createSource(projectId: string) {
  const listeners = new Map<() => void, Demand | undefined>();
  const pending = new Map<string, { contextId: string; attempt: MonitorTokenAttempt }>();
  let state = empty;
  const telemetry = createTelemetry();
  let memory: { data?: MonitorContextSnapshot; failed?: boolean } = {};
  const memoryListeners = new Map<() => void, string | undefined>();
  let memoryRequest: AbortController | undefined;
  let memoryTimer: ReturnType<typeof setTimeout> | undefined;
  function setMemory(next: typeof memory) {
    memory = next;
    memoryListeners.forEach((_, notify) => notify());
  }
  function cancelMemory() {
    clearTimeout(memoryTimer);
    memoryTimer = undefined;
    memoryRequest?.abort();
    memoryRequest = undefined;
  }
  async function readMemory() {
    if (dashboard || !memoryListeners.size || !started) return;
    cancelMemory();
    const controller = memoryRequest = new AbortController();
    const conversationId = memoryListeners.values().next().value;
    try {
      const data = await applicationCall('monitor.read', {
        tab: 'context', projectId, ...(conversationId ? { conversationId } : {}),
      }, { signal: controller.signal }) as MonitorContextSnapshot;
      if (controller.signal.aborted) return;
      if (data.tab !== 'context' || (state.tokens && data.contextId !== state.tokens.contextId)) throw new Error();
      setMemory({ data });
    } catch {
      if (!controller.signal.aborted) setMemory({ failed: true });
    } finally {
      if (memoryRequest === controller) memoryRequest = undefined;
    }
  }
  function scheduleMemory() {
    if (memoryTimer || !memoryListeners.size || dashboard) return;
    memoryTimer = setTimeout(() => {
      memoryTimer = undefined;
      if (memoryRequest) scheduleMemory();
      else void readMemory();
    }, 350);
  }
  let dashboard: Demand | undefined;
  let request: AbortController | undefined;
  let dispose: (() => void) | undefined;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  let lifecycle: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let started = false;
  let reconnect = false;

  function publish(patch: Partial<State>) {
    state = { ...state, ...patch };
    if (patch.tokens) telemetry.setWindow(patch.tokens);
    if (patch.cockpit) setMemory({ data: patch.cockpit.context });
    listeners.forEach((_, notify) => notify());
  }

  function cancelLifecycle() {
    clearTimeout(lifecycle);
    lifecycle = undefined;
  }

  async function refresh(opts?: { silent?: boolean }) {
    if (!listeners.size) return;
    cancelLifecycle();
    started = true;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const tab = dashboard ? 'cockpit' : 'tokens';
    const conversationId = dashboard?.conversationId;
    publish({ loading: !opts?.silent, error: '' });
    try {
      const resultPromise = applicationCall('monitor.read', {
        tab, projectId, limit, ...(conversationId ? { conversationId } : {}),
      }, { signal: controller.signal });
      if (!dashboard) void readMemory();
      const result = await resultPromise as MonitorCockpitSnapshot | MonitorTokensSnapshot;
      if (controller.signal.aborted) return;
      if (result.tab !== tab) throw new Error(t('monitor.errorUnexpectedData'));
      let tokens = result.tab === 'cockpit' ? result.tokens : result;
      for (const row of pending.values()) {
        if (row.contextId === tokens.contextId) tokens = mergeTokenWindow(tokens, row.attempt);
      }
      publish({ tokens, cockpit: result.tab === 'cockpit' ? { ...result, tokens } : null, loading: false });
    } catch (err) {
      if (!controller.signal.aborted) publish({ loading: false, error: err instanceof Error ? err.message : t('monitor.errorReadFailed') });
    } finally {
      if (request === controller) {
        request = undefined;
        pending.clear();
      }
    }
  }

  function receive(event: Exclude<MonitorLiveEvent, { type: 'connected' }>) {
    if (state.tokens && event.contextId !== state.tokens.contextId) return;
    telemetry.receive(event);
    if (event.type === 'lifecycle' || event.type === 'model-usage') scheduleMemory();
    if (event.type === 'lifecycle' && dashboard && !lifecycle) {
      lifecycle = setTimeout(() => void refresh({ silent: true }), 350);
    }
    if (event.type !== 'model-usage') return;
    const { contextId, attempt } = event;
    // A delayed snapshot must not overwrite events received during its read.
    if (!started || request) {
      pending.set(attempt.eventId, { contextId, attempt });
      if (pending.size > limit) {
        const oldest = [...pending.values()].reduce((a, b) => a.attempt.sequence < b.attempt.sequence ? a : b);
        pending.delete(oldest.attempt.eventId);
      }
    }
    if (!state.tokens) return;
    const tokens = mergeTokenWindow(state.tokens, attempt);
    if (tokens !== state.tokens) publish({ tokens, cockpit: state.cockpit && { ...state.cockpit, tokens } });
  }

  function start() {
    const current = ++generation;
    function connected() {
      if (current !== generation) return;
      if (!state.connected) publish({ connected: true });
      if (!started || reconnect) {
        reconnect = false;
        void refresh();
      }
    }
    dispose = subscribeMonitorEvents({ kind: 'monitor', projectId }, event => {
      if (current !== generation) return;
      if (event.type === 'connected') connected();
      else receive(event);
    }, { onOpen: connected, onError: () => {
      if (current !== generation) return;
      reconnect = true;
      publish({ connected: false });
    } });
    fallback = setTimeout(() => {
      if (!started) {
        reconnect = true;
        void refresh();
      }
    }, 120);
  }

  function reconcile() {
    const previous = dashboard;
    dashboard = [...listeners.values()].find(Boolean);
    if (!listeners.size) {
      generation++;
      dispose?.();
      dispose = undefined;
      clearTimeout(fallback);
      cancelLifecycle();
      request?.abort();
      request = undefined;
      pending.clear();
      started = reconnect = false;
      cancelMemory();
      memory = {};
      telemetry.reset();
      state = empty;
    } else if (!dispose) {
      start();
    } else if (previous !== dashboard) {
      cancelMemory();
      if (dashboard) setMemory({});
      else if (state.tokens) void readMemory();
      cancelLifecycle();
      request?.abort();
      request = undefined;
      publish({ cockpit: null, error: '', loading: false });
      // Joining an open cockpit never triggers another tokens read. When the
      // cockpit leaves, retain the same live window and transport for the sidebar.
      if (started && (dashboard || !state.tokens)) void refresh();
    }
  }

  return {
    projectId, refresh, telemetry, snapshot: () => state,
    memory: () => memory,
    readMemory,
    watchMemory(notify: () => void, conversationId?: string) {
      memoryListeners.set(notify, conversationId);
      if (dashboard && state.cockpit) setMemory({ data: state.cockpit.context });
      else if (!dashboard) void readMemory();
      return () => {
        memoryListeners.delete(notify);
        if (!memoryListeners.size) { cancelMemory(); memory = {}; }
      };
    },
    subscribe(notify: () => void, demand?: Demand) {
      listeners.set(notify, demand);
      reconcile();
      return () => { listeners.delete(notify); reconcile(); };
    },
  };
}

const Source = createContext<ReturnType<typeof createSource> | null>(null);
export function MonitorSource({ scopeKey, projectId, children, showPanel }: { scopeKey: string; projectId: string; children: ReactNode; showPanel(): void }) {
  const source = useMemo(() => createSource(projectId), [scopeKey, projectId]);
  return <Source.Provider value={source}><MonitorLayoutProvider scopeKey={scopeKey} showPanel={showPanel}>{children}</MonitorLayoutProvider></Source.Provider>;
}

const noopSubscribe = () => () => {};
export function useMonitorProjectId() {
  return useContext(Source)?.projectId;
}

export function useTelemetry(enabled = true) {
  const { telemetry } = useContext(Source)!;
  return useSyncExternalStore(enabled ? telemetry.subscribe : noopSubscribe, telemetry.snapshot);
}

export function useMonitorMemory(conversationId?: string) {
  const source = useContext(Source)!;
  const subscribe = useCallback((notify: () => void) => source.watchMemory(notify, conversationId), [source, conversationId]);
  return { ...useSyncExternalStore(subscribe, source.memory), retry: source.readMemory };
}

export function useMonitorSource(projectId: string, enabled: boolean, demand?: Demand) {
  const source = useContext(Source);
  if (!source || source.projectId !== projectId) throw new Error(t('monitor.errorWorkspaceMismatch'));
  const subscribe = useCallback((notify: () => void) => enabled ? source.subscribe(notify, demand) : () => {}, [source, enabled, demand]);
  const state = useSyncExternalStore(subscribe, enabled ? source.snapshot : () => empty);
  return { ...state, refresh: source.refresh };
}
