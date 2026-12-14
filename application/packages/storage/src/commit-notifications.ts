import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { Client, type ClientConfig } from "pg";

/** Host-only, opaque storage identity. Connection details never enter a hint. */
export type SqlChangeSource = Readonly<{
  driver: "sqlite" | "postgres";
  identity: string;
}>;
export type SqlChangeHint = Readonly<{ reason: "commit" | "resync" | "disconnected" }>;
export type SqlChangeTopic = "data" | "access";
export type SqlChangeSubscription = {
  /** Subscribe first, await ready, then read the authoritative initial snapshot. */
  ready: Promise<void>;
  close(): Promise<void>;
};
type SourceDetails =
  | { driver: "sqlite"; database: DatabaseSync }
  | {
      driver: "postgres";
      config: ClientConfig;
      connectionIdentity: string;
      schema: string;
    };
type PostgresListenClient = {
  on(event: string, listener: (...args: any[]) => void): unknown;
  connect(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
};
type PostgresListenHub = {
  identity: string;
  config: ClientConfig;
  channels: Map<string, Set<(reason: SqlChangeHint["reason"]) => void>>;
  waiters: Map<string, Set<() => void>>;
  listened: Set<string>;
  client: PostgresListenClient | null;
  pendingCommitEchoes: Map<string, "local" | "database">;
  connected: boolean;
  connecting: boolean;
  opQueue: Promise<void>;
  retry: ReturnType<typeof setTimeout> | null;
  delay: number;
};

const details = new WeakMap<SqlChangeSource, SourceDetails>();
const sqliteSources = new WeakMap<DatabaseSync, SqlChangeSource>();
const sqliteBus = new Map<string, Set<() => void>>();
const postgresHubs = new Map<string, PostgresListenHub>();
let createPostgresListenClient = (config: ClientConfig): PostgresListenClient =>
  new Client(config);
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const notifyOrigin = randomBytes(32);
const maxPendingCommitEchoes = 1024;

/** Scope the ephemeral echo marker to the same local hub that will publish. */
function postgresNotifyOrigin(connectionIdentity: string): string {
  return createHmac("sha256", notifyOrigin)
    .update(connectionIdentity)
    .digest("hex")
    .slice(0, 32);
}

export function postgresCommitToken(source: SqlChangeSource): string {
  const value = details.get(source);
  if (value?.driver !== "postgres") throw new Error("Expected PostgreSQL change source");
  return `${postgresNotifyOrigin(value.connectionIdentity)}:${randomUUID()}`;
}

/** Accept whichever receipt arrives first, even if COMMIT acknowledgement was
 * lost. Eviction may allow an extra invalidation, never suppress the only one. */
function acceptPostgresCommit(
  hub: PostgresListenHub,
  channel: string,
  token: string | undefined,
  path: "local" | "database",
): boolean {
  if (!token?.startsWith(hub.identity + ":") || token.length !== 69) return true;
  const key = `${channel}:${token}`;
  const earlier = hub.pendingCommitEchoes.get(key);
  if (earlier !== undefined) {
    if (earlier !== path) hub.pendingCommitEchoes.delete(key);
    return false;
  }
  if (hub.pendingCommitEchoes.size >= maxPendingCommitEchoes)
    hub.pendingCommitEchoes.delete(hub.pendingCommitEchoes.keys().next().value!);
  hub.pendingCommitEchoes.set(key, path);
  return true;
}

export function setPostgresListenClientFactoryForTest(
  factory?: (config: ClientConfig) => PostgresListenClient,
): void {
  createPostgresListenClient =
    factory ?? ((config: ClientConfig) => new Client(config));
}

export function sqliteChangeSource(database: DatabaseSync): SqlChangeSource {
  const known = sqliteSources.get(database);
  if (known) return known;
  const location = database.location();
  const filename = location ? realpathSync(location) : null;
  const source = Object.freeze({
    driver: "sqlite" as const,
    identity: hash(filename ?? `memory:${randomUUID()}`),
  });
  details.set(source, { driver: "sqlite", database });
  sqliteSources.set(database, source);
  return source;
}

export function postgresChangeSource(
  config: ClientConfig,
  schema: string,
): SqlChangeSource {
  postgresCommitChannel(schema);
  const connectionIdentity =
    config.connectionString ??
    JSON.stringify({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
    });
  const source = Object.freeze({
    driver: "postgres" as const,
    identity: hash(`${connectionIdentity}\0${schema}`),
  });
  details.set(source, {
    driver: "postgres",
    config: { ...config },
    connectionIdentity,
    schema,
  });
  return source;
}

/** PostgreSQL channels are already scoped to a database. Never include a role,
 * password, SQL text or row contents in the channel or notification. */
export function postgresCommitChannel(schema: string, topic: SqlChangeTopic = "data"): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema))
    throw new Error("变化通知的数据库 schema 名称无效。");
  return `morphz_commit_${hash(schema).slice(0, 32)}${topic === "access" ? "_access" : ""}`;
}

export function sqlChangeSchema(source: SqlChangeSource): string | null {
  const value = details.get(source);
  if (!value) throw new Error("变化通知来源未注册。");
  return value.driver === "postgres" ? value.schema : null;
}

/** Only transaction owners call this AFTER a successful SQLite COMMIT. The
 * observer is asynchronous; a snapshot read cannot block the committing gate. */
export function publishSqliteCommit(source: SqlChangeSource, topic: SqlChangeTopic = "data"): void {
  const value = details.get(source);
  if (!value || value.driver !== "sqlite") return;
  if (value.database.isTransaction)
    throw new Error("不能在事务提交前发布变化通知。");
  const listeners = sqliteBus.get(`${source.identity}:${topic}`);
  if (listeners)
    for (const listener of [...listeners]) queueMicrotask(listener);
}

/** Notify in-process PostgreSQL observers immediately after COMMIT without
 * waiting on remote pg_notify / LISTEN delivery (e.g. transaction poolers). */
export function publishPostgresCommit(
  source: SqlChangeSource,
  topic: SqlChangeTopic = "data",
  token?: string,
): void {
  const value = details.get(source);
  if (!value || value.driver !== "postgres") return;
  const hub = postgresHubs.get(value.connectionIdentity);
  if (!hub) return;
  const channel = postgresCommitChannel(value.schema, topic);
  const listeners = hub.channels.get(channel);
  if (!listeners || !acceptPostgresCommit(hub, channel, token, "local")) return;
  for (const listener of [...listeners]) listener("commit");
}

/** Hints invalidate a snapshot; they are NOT a durable event, state, result or
 * authorization. SQLite observes explicit commits within this Host process only;
 * it does not watch database files or discover external-process writes. Consumers
 * still read authoritative state on subscription/reconnect. PostgreSQL has a
 * dedicated LISTEN connection, not a pool checkout; only a lost connection starts
 * a bounded-backoff reconnect timer. */
export function observeSqlChanges(
  source: SqlChangeSource,
  onHint: (hint: SqlChangeHint) => void | Promise<void>,
  topic: SqlChangeTopic = "data",
): SqlChangeSubscription {
  const value = details.get(source);
  if (!value) throw new Error("变化通知来源未注册。");
  let closed = false;
  let pending: SqlChangeHint["reason"] | null = null;
  const enqueue = (reason: SqlChangeHint["reason"]) => {
    if (closed) return;
    if (pending) {
      if (reason !== "commit") pending = reason;
      return;
    }
    pending = reason;
    queueMicrotask(() => {
      if (closed) return;
      const hint = Object.freeze({ reason: pending! });
      pending = null;
      // Consumer errors must never turn an already committed command into a
      // failure or escape as an unhandled rejection. Host owns read failures.
      try {
        Promise.resolve(onHint(hint)).catch(() => undefined);
      } catch {
        /* Host owns errors. */
      }
    });
  };
  if (value.driver === "sqlite") {
    const topicKey = `${source.identity}:${topic}`;
    const knownCommit = () => enqueue("commit");
    const listeners = sqliteBus.get(topicKey) ?? new Set<() => void>();
    listeners.add(knownCommit);
    sqliteBus.set(topicKey, listeners);
    enqueue("resync");
    return {
      ready: Promise.resolve(),
      async close() {
        if (closed) return;
        closed = true;
        listeners.delete(knownCommit);
        if (!listeners.size) sqliteBus.delete(topicKey);
      },
    };
  }
  const channel = postgresCommitChannel(value.schema, topic);
  const hubKey = value.connectionIdentity;
  let hub = postgresHubs.get(hubKey);
  if (!hub) {
    hub = {
      identity: postgresNotifyOrigin(hubKey),
      config: { ...value.config },
      channels: new Map(),
      waiters: new Map(),
      listened: new Set(),
      client: null,
      pendingCommitEchoes: new Map(),
      connected: false,
      connecting: false,
      opQueue: Promise.resolve(),
      retry: null,
      delay: 100,
    };
    postgresHubs.set(hubKey, hub);
  }
  const activeHub = hub;

  const notifyChannel = (targetChannel: string, reason: SqlChangeHint["reason"]) => {
    const listeners = activeHub.channels.get(targetChannel);
    if (!listeners) return;
    for (const listener of [...listeners]) listener(reason);
  };
  const resolveChannelWaiters = (targetChannel: string) => {
    const waiters = activeHub.waiters.get(targetChannel);
    if (!waiters) return;
    activeHub.waiters.delete(targetChannel);
    for (const resolve of [...waiters]) resolve();
  };
  const queueOp = (work: () => Promise<void>) => {
    const next = activeHub.opQueue.then(work, work);
    activeHub.opQueue = next.catch(() => undefined);
    return next;
  };
  const destroyHubIfEmpty = async () => {
    if (activeHub.channels.size > 0) return;
    if (postgresHubs.get(hubKey) === activeHub) postgresHubs.delete(hubKey);
    if (activeHub.retry) {
      clearTimeout(activeHub.retry);
      activeHub.retry = null;
    }
    const current = activeHub.client;
    activeHub.client = null;
    activeHub.connected = false;
    activeHub.connecting = false;
    activeHub.listened.clear();
    await current?.end().catch(() => undefined);
  };
  const scheduleReconnect = () => {
    if (!activeHub.channels.size || activeHub.retry) return;
    activeHub.retry = setTimeout(() => {
      activeHub.retry = null;
      if (activeHub.channels.size) void ensureConnect();
    }, activeHub.delay);
    activeHub.retry.unref?.();
    activeHub.delay = Math.min(activeHub.delay * 2, 10_000);
  };
  const ensureConnect = async (): Promise<void> => {
    if (activeHub.connecting || activeHub.connected || !activeHub.channels.size)
      return;
    activeHub.connecting = true;
    const next = createPostgresListenClient({
      connectionTimeoutMillis: 5_000,
      ...activeHub.config,
    });
    activeHub.client = next;
    const lost = () => {
      if (activeHub.client !== next) return;
      activeHub.client = null;
      activeHub.connected = false;
      activeHub.connecting = false;
      activeHub.listened.clear();
      for (const activeChannel of [...activeHub.channels.keys()])
        notifyChannel(activeChannel, activeChannel.endsWith("_access") ? "disconnected" : "resync");
      void next.end().catch(() => undefined);
      scheduleReconnect();
    };
    next.on("error", lost);
    next.on("end", lost);
    next.on("notification", (message: { channel?: string; payload?: string }) => {
      if (activeHub.client !== next || !message?.channel) return;
      if (!activeHub.channels.has(message.channel)) return;
      if (!acceptPostgresCommit(activeHub, message.channel, message.payload, "database"))
        return;
      notifyChannel(message.channel, "commit");
    });
    try {
      await next.connect();
      if (activeHub.client !== next || !activeHub.channels.size) {
        await next.end().catch(() => undefined);
        return;
      }
      while (activeHub.client === next) {
        const missing = [...activeHub.channels.keys()].filter(
          (candidate) => !activeHub.listened.has(candidate),
        );
        if (!missing.length) break;
        await next.query(missing.map((c) => `LISTEN "${c}"`).join("; "));
        if (activeHub.client !== next) break;
        for (const listenedChannel of missing) {
          activeHub.listened.add(listenedChannel);
          resolveChannelWaiters(listenedChannel);
        }
      }
      if (activeHub.client !== next || !activeHub.channels.size) {
        await next.end().catch(() => undefined);
        return;
      }
      activeHub.connected = true;
      activeHub.connecting = false;
      activeHub.delay = 100;
      for (const activeChannel of [...activeHub.channels.keys()]) {
        resolveChannelWaiters(activeChannel);
        notifyChannel(activeChannel, "resync");
      }
    } catch {
      lost();
    }
  };

  let readyResolved = false;
  let readyFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let readyResolve!: () => void;
  const ready = new Promise<void>((resolve) => {
    readyResolve = () => {
      if (readyResolved) return;
      readyResolved = true;
      if (readyFallbackTimer) {
        clearTimeout(readyFallbackTimer);
        readyFallbackTimer = null;
      }
      resolve();
    };
  });
  let listeners = activeHub.channels.get(channel);
  if (!listeners) {
    listeners = new Set();
    activeHub.channels.set(channel, listeners);
  }
  listeners.add(enqueue);

  if (activeHub.connected && activeHub.listened.has(channel)) {
    readyResolve();
    enqueue("resync");
  } else {
    readyFallbackTimer = setTimeout(() => {
      if (readyResolved || closed) return;
      readyResolve();
      enqueue("resync");
    }, 4_000);
    readyFallbackTimer.unref?.();
    let waiters = activeHub.waiters.get(channel);
    if (!waiters) {
      waiters = new Set();
      activeHub.waiters.set(channel, waiters);
    }
    waiters.add(readyResolve);
    if (activeHub.connected) {
      void queueOp(async () => {
        if (
          !activeHub.connected ||
          !activeHub.client ||
          !activeHub.channels.has(channel)
        )
          return;
        if (activeHub.listened.has(channel)) {
          resolveChannelWaiters(channel);
          notifyChannel(channel, "resync");
          return;
        }
        const currentClient = activeHub.client;
        try {
          await currentClient.query(`LISTEN "${channel}"`);
          if (activeHub.client === currentClient && activeHub.connected) {
            activeHub.listened.add(channel);
            resolveChannelWaiters(channel);
            notifyChannel(channel, "resync");
          }
        } catch {
          // Disconnect/error handler triggers bounded reconnect & resync.
        }
      });
    } else {
      void ensureConnect();
    }
  }

  return {
    ready,
    async close() {
      if (closed) return;
      closed = true;
      const channelListeners = activeHub.channels.get(channel);
      channelListeners?.delete(enqueue);
      const channelWaiters = activeHub.waiters.get(channel);
      channelWaiters?.delete(readyResolve);
      if (channelWaiters && !channelWaiters.size)
        activeHub.waiters.delete(channel);
      readyResolve();
      if (channelListeners && !channelListeners.size) {
        activeHub.channels.delete(channel);
        activeHub.waiters.delete(channel);
        if (!activeHub.channels.size) {
          await destroyHubIfEmpty();
        } else if (activeHub.connected && activeHub.listened.has(channel)) {
          activeHub.listened.delete(channel);
          await queueOp(async () => {
            if (
              !activeHub.connected ||
              !activeHub.client ||
              activeHub.channels.has(channel)
            )
              return;
            await activeHub.client
              .query(`UNLISTEN "${channel}"`)
              .catch(() => undefined);
          });
        }
      }
    },
  };
}
