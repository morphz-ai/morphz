import { createHash } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { inspect } from "node:util";
import { z } from "zod";
import {
  isPortableText,
  type JsonValue,
} from "../../cognitive-app-sdk/src/protocol.js";
import {
  isCognitiveAppTransportLease,
  isPublicCognitiveAppAddress,
  type CognitiveAppBinding,
  type CognitiveAppPath,
  type CognitiveAppTransportLease,
} from "./cognitive-app-transport.js";
import {
  createLocalCognitiveAppTransport,
  type LocalCognitiveAppTransport,
} from "./cognitive-app-local-transport.js";

const maxFileBytes = 128 * 1024;
const internalId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const opaque = z.string().min(1).max(200).refine(isPortableText);
const tupleSchema = z
  .object({
    tenantId: internalId,
    principalId: internalId,
    appId: z.string().regex(/^[a-z][a-z0-9.-]{2,80}$/),
    serviceId: opaque,
    dataAuthorityId: opaque,
  })
  .strict();
/** These facts come from the authenticated Host/Platform, not model arguments. */
export type CognitiveAppBindingTuple = Readonly<z.infer<typeof tupleSchema>>;
const approvalSchema = z
  .object({
    host: z.enum(["127.0.0.1", "::1"]),
    port: z.number().int().min(1).max(65535),
  })
  .strict();
const localTransportSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("unix-socket"),
      socketPath: z.string().min(1).max(500).refine((s) => !s.includes("\0")),
    })
    .strict(),
  z
    .object({
      kind: z.literal("named-pipe"),
      pipePath: z
        .string()
        .regex(/^\\\\\.\\pipe\\[A-Za-z0-9._-]{1,200}$/),
    })
    .strict(),
  z
    .object({
      kind: z.literal("stdio"),
      command: z.string().min(1).max(300).refine((s) => !s.includes("\0")),
      args: z.array(z.string().max(500)).max(32).optional(),
    })
    .strict(),
]);
export type CognitiveAppLocalTransportDeclaration = Readonly<
  z.infer<typeof localTransportSchema>
>;
const entrySchema = tupleSchema
  .extend({
    baseUrl: z.string().min(1).max(2048),
    credentialEnv: z
      .string()
      .max(200)
      .regex(/^MORPHZ_APP_COGNITIVE_CREDENTIAL_[A-Z0-9_]+$/),
    current: z.boolean(),
    approvedLoopback: approvalSchema.optional(),
    transport: localTransportSchema.optional(),
  })
  .strict();
const configSchema = z
  .object({
    format: z.literal("morphz-host-cognitive-bindings/v1"),
    issuer: opaque,
    bindings: z.array(entrySchema).max(128),
  })
  .strict();
type Entry = z.infer<typeof entrySchema>;
type Route = {
  readonly entry: Entry;
  readonly issuer: string;
  readonly hostBindingId: string;
  readonly origin: string;
};

/** A fixed safe diagnostic, with no path, alias, env name, credential or cause. */
export class CognitiveAppBindingsError extends Error {
  constructor() {
    super("应用私有连接不可用。");
    this.name = "CognitiveAppBindingsError";
  }
}
function unavailable(): never {
  throw new CognitiveAppBindingsError();
}
function key(tuple: CognitiveAppBindingTuple) {
  return JSON.stringify([
    tuple.tenantId,
    tuple.principalId,
    tuple.appId,
    tuple.serviceId,
    tuple.dataAuthorityId,
  ]);
}
function origin(entry: Entry) {
  const url = new URL(entry.baseUrl);
  const hostname = url.hostname.startsWith("[")
    ? url.hostname.slice(1, -1)
    : url.hostname;
  if (
    !hostname ||
    hostname.length > 253 ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    unavailable();
  if (url.protocol === "https:" && !entry.approvedLoopback) {
    if (entry.baseUrl !== url.origin && entry.baseUrl !== `${url.origin}/`)
      unavailable();
    if (isIP(hostname) && !isPublicCognitiveAppAddress(hostname)) unavailable();
    return url.origin;
  }
  const approved = entry.approvedLoopback;
  if (!approved || url.protocol !== "http:") unavailable();
  const host = approved.host === "::1" ? "[::1]" : approved.host;
  const approvedOrigin = `http://${host}:${approved.port}`;
  if (
    entry.baseUrl !== approvedOrigin &&
    entry.baseUrl !== `${approvedOrigin}/`
  )
    unavailable();
  return url.origin;
}
function unchanged(before: BigIntStats, after: BigIntStats) {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.uid === after.uid &&
    before.mode === after.mode &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}
function readSnapshot(
  filename: string,
  verifyWindowsAcl?: (targetPath: string) => boolean,
): readonly Route[] {
  let fd: number | undefined;
  try {
    // Require explicit verified Windows ACL checker when running on win32;
    // fail closed by default when no verified ACL check is provided.
    if (process.platform === "win32") {
      if (typeof verifyWindowsAcl !== "function" || !verifyWindowsAcl(filename)) {
        unavailable();
      }
    } else if (
      typeof process.getuid !== "function" ||
      !constants.O_NOFOLLOW ||
      !constants.O_NONBLOCK
    ) {
      unavailable();
    }
    fd = openSync(
      filename,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    const before = fstatSync(fd, { bigint: true });
    if (process.platform !== "win32") {
      const permissions = before.mode & 0o7777n;
      const uid = typeof process.getuid === "function" ? process.getuid() : -1;
      if (
        !before.isFile() ||
        uid < 0 ||
        before.uid !== BigInt(uid) ||
        (permissions !== 0o600n && permissions !== 0o400n) ||
        before.size > BigInt(maxFileBytes)
      )
        unavailable();
    } else if (!before.isFile() || before.size > BigInt(maxFileBytes)) {
      unavailable();
    }
    const bytes = Buffer.alloc(maxFileBytes + 1);
    let length = 0;
    while (length < bytes.byteLength) {
      const read = readSync(
        fd,
        bytes,
        length,
        bytes.byteLength - length,
        length,
      );
      if (read === 0) break;
      length += read;
    }
    const after = fstatSync(fd, { bigint: true });
    if (
      length > maxFileBytes ||
      BigInt(length) !== before.size ||
      !unchanged(before, after)
    )
      unavailable();
    const parsed = configSchema.parse(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          bytes.subarray(0, length),
        ),
      ),
    );
    const aliases = new Set<string>(),
      currents = new Set<string>();
    return parsed.bindings.map((entry) => {
      const canonicalOrigin = origin(entry);
      const hostBindingId =
        "cognitive_binding_" +
        createHash("sha256")
          .update(
            JSON.stringify([
              "morphz-cognitive-binding/v1",
              parsed.issuer,
              entry.tenantId,
              entry.principalId,
              entry.appId,
              entry.serviceId,
              entry.dataAuthorityId,
              canonicalOrigin,
              entry.approvedLoopback?.host ?? null,
              entry.approvedLoopback?.port ?? null,
            ]),
          )
          .digest("hex");
      const tupleKey = key(entry);
      if (
        aliases.has(hostBindingId) ||
        (entry.current && currents.has(tupleKey))
      )
        unavailable();
      aliases.add(hostBindingId);
      if (entry.current) currents.add(tupleKey);
      return {
        entry,
        issuer: parsed.issuer,
        hostBindingId,
        origin: canonicalOrigin,
      };
    });
  } catch {
    return unavailable();
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* No private diagnostic escapes. */
      }
    }
  }
}

type Request = (
  lease: CognitiveAppTransportLease,
  payload: unknown,
  signal?: AbortSignal,
) => Promise<JsonValue>;
function request(
  binding: CognitiveAppBinding,
  path: CognitiveAppPath,
  localTransport?: LocalCognitiveAppTransport | null,
): Request {
  return (lease, payload, signal) => {
    // Validate and use the exact same immutable, real transport permit. A fake
    // structural post must never receive the private binding through this closure.
    if (!isCognitiveAppTransportLease(lease)) unavailable();
    if (localTransport && typeof lease.postLocal === "function") {
      return lease.postLocal(
        (targetPath, body, abortSignal) =>
          localTransport.post(targetPath, body, abortSignal),
        path,
        payload,
        signal,
      );
    }
    return lease.post(binding, path, payload, signal);
  };
}
type Metadata<P extends string> = {
  readonly purpose: P;
  /** Host-only values for persisted connection binding and delegation. Never a DTO. */
  readonly issuer: string;
  readonly hostBindingId: string;
};
export type CognitiveAppConnectionSetup = Metadata<"connection-setup"> & {
  readonly describe: Request;
};
export type CognitiveAppActiveConnection = Metadata<"active-connection"> & {
  readonly invoke: Request;
  readonly readObject: Request;
};
export type CognitiveAppReceiptRecovery = Metadata<"receipt-recovery"> & {
  readonly readReceipt: Request;
};
function capability<P extends string, M extends Record<string, Request>>(
  purpose: P,
  route: Route,
  methods: M,
): Readonly<Metadata<P> & M> {
  // Secrets exist only in method closures. TypeScript private/protected properties
  // would remain reachable/enumerable at runtime; no generic post/getter is offered.
  const handle = { purpose, ...methods };
  Object.defineProperties(handle, {
    issuer: { get: () => route.issuer },
    hostBindingId: { get: () => route.hostBindingId },
    toJSON: { value: () => "[Host-private cognitive app capability]" },
    [inspect.custom]: {
      value: () => `[Host-private cognitive app ${purpose}]`,
    },
  });
  return Object.freeze(handle) as Readonly<Metadata<P> & M>;
}

/** Host operator configuration only; never registered as Client/Agent/iframe API.
 * Resolver selection is not authorization: Gateway must enforce the live Platform
 * grant/connection/source fences, including disabled connections for receipt reads.
 */
const isSandboxAlias = (alias: string) =>
  alias === "sandbox.local" || alias === "sandbox:local";

export class CognitiveAppBindings {
  readonly #filename: string;
  readonly #readSecret: (name: string) => string | undefined;
  readonly #localTransports = new Map<string, LocalCognitiveAppTransport>();
  readonly #verifyWindowsAcl?: (targetPath: string) => boolean;
  #cachedSnapshot:
    | { stat: BigIntStats; routes: readonly Route[] }
    | undefined;
  constructor(options: {
    filename: string;
    readSecret?: (name: string) => string | undefined;
    verifyWindowsAcl?: (targetPath: string) => boolean;
  }) {
    if (
      typeof options.filename !== "string" ||
      !isAbsolute(options.filename) ||
      options.filename.includes("\0")
    )
      unavailable();
    this.#filename = options.filename;
    this.#readSecret = options.readSecret ?? ((name) => process.env[name]);
    this.#verifyWindowsAcl = options.verifyWindowsAcl;
  }
  #snapshot(): readonly Route[] {
    if (
      process.platform !== "win32" &&
      typeof process.getuid === "function" &&
      this.#cachedSnapshot
    ) {
      try {
        const st = lstatSync(this.#filename, { bigint: true });
        const permissions = st.mode & 0o7777n;
        if (
          st.isFile() &&
          st.uid === BigInt(process.getuid()) &&
          (permissions === 0o600n || permissions === 0o400n) &&
          st.size <= BigInt(maxFileBytes) &&
          unchanged(this.#cachedSnapshot.stat, st)
        ) {
          return this.#cachedSnapshot.routes;
        }
      } catch {
        this.#cachedSnapshot = undefined;
      }
    }
    try {
      const stat = lstatSync(this.#filename, { bigint: true });
      const routes = readSnapshot(this.#filename, this.#verifyWindowsAcl);
      this.#cachedSnapshot = { stat, routes };
      return routes;
    } catch (error) {
      this.#cachedSnapshot = undefined;
      throw error;
    }
  }
  #resolve(
    actual: CognitiveAppBindingTuple,
    alias: string | undefined,
    receipt: boolean,
  ) {
    try {
      const tuple = tupleSchema.parse(actual);
      if (
        alias !== undefined &&
        !/^cognitive_(?:binding|managed)_[a-f0-9]{64}$/.test(alias)
      )
        unavailable();
      const routes = this.#snapshot().filter(
        (route) =>
          key(route.entry) === key(tuple) &&
          (receipt ? route.hostBindingId === alias : route.entry.current),
      );
      if (routes.length !== 1) unavailable();
      const route = routes[0]!;
      if (alias !== undefined && route.hostBindingId !== alias) unavailable();
      // Read only the selected dedicated secret name, after every entry validated.
      const credential = this.#readSecret(route.entry.credentialEnv);
      if (
        typeof credential !== "string" ||
        !/^[\x21-\x7e]{1,4096}$/.test(credential)
      )
        unavailable();
      const binding: CognitiveAppBinding = Object.freeze({
        baseUrl: route.entry.approvedLoopback
          ? route.entry.baseUrl
          : route.origin,
        credential,
        ...(route.entry.approvedLoopback
          ? {
              explicitApprovedLoopback: Object.freeze({
                ...route.entry.approvedLoopback,
              }),
            }
          : {}),
      });
      return { route, binding };
    } catch {
      unavailable();
    }
  }
  #localFor(
    route: Route,
    binding: CognitiveAppBinding,
  ): LocalCognitiveAppTransport | null {
    const local = route.entry.transport;
    if (!local) return null;
    const cached = this.#localTransports.get(route.hostBindingId);
    if (cached) return cached;
    const created =
      local.kind === "unix-socket"
        ? createLocalCognitiveAppTransport({
            kind: "unix-socket",
            socketPath: local.socketPath,
            credential: binding.credential,
          })
        : local.kind === "named-pipe"
          ? createLocalCognitiveAppTransport({
              kind: "named-pipe",
              pipePath: local.pipePath,
              credential: binding.credential,
            })
          : createLocalCognitiveAppTransport({
              kind: "stdio",
              command: local.command,
              args: local.args,
            });
    this.#localTransports.set(route.hostBindingId, created);
    return created;
  }
  /** For an explicit Human setup/CAS only, never implicit rerouting of a connection. */
  prepareConnection(
    actual: CognitiveAppBindingTuple,
  ): CognitiveAppConnectionSetup {
    const { route, binding } = this.#resolve(actual, undefined, false);
    const local = this.#localFor(route, binding);
    return capability("connection-setup", route, {
      describe: request(binding, "describe", local),
    });
  }
  /** SQL's stored alias must still identify the unique current private route. */
  resolveConnection(
    actual: CognitiveAppBindingTuple,
    storedAlias: string,
  ): CognitiveAppActiveConnection {
    if (typeof storedAlias !== "string" || isSandboxAlias(storedAlias))
      unavailable();
    const { route, binding } = this.#resolve(actual, storedAlias, false);
    const local = this.#localFor(route, binding);
    return capability("active-connection", route, {
      invoke: request(binding, "invoke", local),
      readObject: request(binding, "objects/read", local),
    });
  }
  /** Exact historical route only; absence never falls back to another route/person. */
  resolveReceipt(
    actual: CognitiveAppBindingTuple,
    historicalAlias: string,
  ): CognitiveAppReceiptRecovery {
    if (
      typeof historicalAlias !== "string" ||
      isSandboxAlias(historicalAlias)
    )
      unavailable();
    const { route, binding } = this.#resolve(actual, historicalAlias, true);
    const local = this.#localFor(route, binding);
    return capability("receipt-recovery", route, {
      readReceipt: request(binding, "receipts/read", local),
    });
  }
  close(): void {
    for (const transport of this.#localTransports.values()) {
      try {
        transport.close?.();
      } catch {
        /* ignore cleanup errors */
      }
    }
    this.#localTransports.clear();
  }
  /** Resolve an optional Mode B local IPC transport when declared on the binding. */
  resolveLocalTransport(
    actual: CognitiveAppBindingTuple,
    storedAlias?: string,
    options?: { readonly timeoutMs?: number },
  ): LocalCognitiveAppTransport | null {
    if (storedAlias !== undefined && typeof storedAlias !== "string") unavailable();
    const { route, binding } = this.#resolve(actual, storedAlias, false);
    const local = route.entry.transport;
    if (!local) return null;
    if (local.kind === "unix-socket") {
      return createLocalCognitiveAppTransport({
        kind: "unix-socket",
        socketPath: local.socketPath,
        credential: binding.credential,
        timeoutMs: options?.timeoutMs,
      });
    }
    if (local.kind === "named-pipe") {
      return createLocalCognitiveAppTransport({
        kind: "named-pipe",
        pipePath: local.pipePath,
        credential: binding.credential,
        timeoutMs: options?.timeoutMs,
      });
    }
    return createLocalCognitiveAppTransport({
      kind: "stdio",
      command: local.command,
      args: local.args,
      timeoutMs: options?.timeoutMs,
    });
  }
  toJSON() {
    return "[Host-private cognitive app bindings]";
  }
  [inspect.custom]() {
    return "[Host-private cognitive app bindings]";
  }
}

export type CognitiveAppBindingResolver = Pick<
  CognitiveAppBindings,
  "prepareConnection" | "resolveConnection" | "resolveReceipt"
> & { close?: () => void };

export type ManagedInProcessAppHandler = (
  path: CognitiveAppPath,
  payload: unknown,
  signal?: AbortSignal,
) => Promise<JsonValue>;

type ManagedBindingEntry = {
  readonly tenantId: string;
  readonly principalId: string;
  readonly appId: string;
  readonly serviceId: string;
  readonly dataAuthorityId: string;
  readonly issuer: string;
  readonly hostBindingId: string;
  readonly transport: LocalCognitiveAppTransport;
};

/** Host-managed Mode B binding registry for in-process handlers and local
 * IPC processes (unix-socket / named-pipe / stdio) without requiring a manual
 * 0600 bindings JSON file or fake baseUrl. */
export class CognitiveAppManagedBindings implements CognitiveAppBindingResolver {
  readonly #entries = new Map<string, ManagedBindingEntry>();

  #bindingId(input: {
    tenantId: string;
    principalId: string;
    appId: string;
    serviceId: string;
    dataAuthorityId: string;
  }): string {
    return (
      "cognitive_managed_" +
      createHash("sha256")
        .update(
          JSON.stringify([
            "managed",
            input.tenantId,
            input.principalId,
            input.appId,
            input.serviceId,
            input.dataAuthorityId,
          ]),
        )
        .digest("hex")
    );
  }

  #lookup(
    actual: CognitiveAppBindingTuple,
    storedAlias?: string,
  ): ManagedBindingEntry | null {
    const tuple = tupleSchema.parse(actual);
    if (
      storedAlias !== undefined &&
      !/^cognitive_managed_[a-f0-9]{64}$/.test(storedAlias)
    ) {
      return null;
    }
    const candidates: ManagedBindingEntry[] = [];
    for (const entry of this.#entries.values()) {
      if (
        entry.tenantId !== tuple.tenantId ||
        entry.appId !== tuple.appId ||
        entry.serviceId !== tuple.serviceId ||
        entry.dataAuthorityId !== tuple.dataAuthorityId
      ) {
        continue;
      }
      if (
        entry.principalId !== tuple.principalId &&
        entry.principalId !== "*"
      ) {
        continue;
      }
      if (storedAlias !== undefined && entry.hostBindingId !== storedAlias) {
        continue;
      }
      candidates.push(entry);
    }
    // Prefer exact principal match over wildcard "*" when both exist.
    const exact = candidates.filter((c) => c.principalId === tuple.principalId);
    if (exact.length === 1) return exact[0]!;
    if (exact.length === 0 && candidates.length === 1) return candidates[0]!;
    return null;
  }

  registerInProcess(input: {
    readonly tenantId: string;
    readonly principalId?: string;
    readonly appId: string;
    readonly serviceId: string;
    readonly dataAuthorityId: string;
    readonly issuer?: string;
    readonly handler:
      | ManagedInProcessAppHandler
      | {
          handleRequest(
            path: CognitiveAppPath,
            payload: unknown,
            options?: { bearerToken?: string },
          ): Promise<{ readonly status: number; readonly body: JsonValue }>;
        };
  }): string {
    const principalId = input.principalId ?? "*";
    const hostBindingId = this.#bindingId({
      tenantId: input.tenantId,
      principalId,
      appId: input.appId,
      serviceId: input.serviceId,
      dataAuthorityId: input.dataAuthorityId,
    });
    const handler = input.handler;
    const fn: ManagedInProcessAppHandler =
      typeof handler === "function"
        ? handler
        : async (path, payload) => {
            const reply = await handler.handleRequest(path, payload);
            if (reply.status < 200 || reply.status >= 300) {
              throw new CognitiveAppBindingsError();
            }
            return reply.body;
          };
    const transport: LocalCognitiveAppTransport = {
      post: (path, payload, signal) => fn(path, payload, signal),
      close: async () => {},
    };
    this.#entries.set(hostBindingId, {
      tenantId: input.tenantId,
      principalId,
      appId: input.appId,
      serviceId: input.serviceId,
      dataAuthorityId: input.dataAuthorityId,
      issuer: input.issuer ?? "morphz-host-managed",
      hostBindingId,
      transport,
    });
    return hostBindingId;
  }

  registerLocalProcess(input: {
    readonly tenantId: string;
    readonly principalId?: string;
    readonly appId: string;
    readonly serviceId: string;
    readonly dataAuthorityId: string;
    readonly issuer?: string;
    readonly transport: Parameters<typeof createLocalCognitiveAppTransport>[0];
  }): string {
    const principalId = input.principalId ?? "*";
    const hostBindingId = this.#bindingId({
      tenantId: input.tenantId,
      principalId,
      appId: input.appId,
      serviceId: input.serviceId,
      dataAuthorityId: input.dataAuthorityId,
    });
    const transport = createLocalCognitiveAppTransport(input.transport);
    this.#entries.set(hostBindingId, {
      tenantId: input.tenantId,
      principalId,
      appId: input.appId,
      serviceId: input.serviceId,
      dataAuthorityId: input.dataAuthorityId,
      issuer: input.issuer ?? "morphz-host-managed",
      hostBindingId,
      transport,
    });
    return hostBindingId;
  }

  unregister(hostBindingId: string): void {
    const entry = this.#entries.get(hostBindingId);
    if (!entry) return;
    this.#entries.delete(hostBindingId);
    void entry.transport.close().catch(() => undefined);
  }

  #capability<P extends string, M extends Record<string, Request>>(
    purpose: P,
    entry: ManagedBindingEntry,
    methods: M,
  ): Readonly<Metadata<P> & M> {
    const handle = { purpose, ...methods };
    Object.defineProperties(handle, {
      issuer: { get: () => entry.issuer },
      hostBindingId: { get: () => entry.hostBindingId },
      toJSON: { value: () => "[Host-managed cognitive app capability]" },
      [inspect.custom]: {
        value: () => `[Host-managed cognitive app ${purpose}]`,
      },
    });
    return Object.freeze(handle) as Readonly<Metadata<P> & M>;
  }

  #req(entry: ManagedBindingEntry, path: CognitiveAppPath): Request {
    return (lease, payload, signal) => {
      if (!isCognitiveAppTransportLease(lease) || !lease.postLocal)
        unavailable();
      return lease.postLocal(
        (targetPath, body, abortSignal) =>
          entry.transport.post(targetPath, body, abortSignal),
        path,
        payload,
        signal,
      );
    };
  }

  has(actual: CognitiveAppBindingTuple, storedAlias?: string): boolean {
    return this.#lookup(actual, storedAlias) !== null;
  }

  hasForApp(tenantId: string, appId: string): boolean {
    for (const entry of this.#entries.values()) {
      if (entry.tenantId === tenantId && entry.appId === appId) {
        return true;
      }
    }
    return false;
  }

  prepareConnection(
    actual: CognitiveAppBindingTuple,
  ): CognitiveAppConnectionSetup {
    const entry = this.#lookup(actual);
    if (!entry) unavailable();
    return this.#capability("connection-setup", entry, {
      describe: this.#req(entry, "describe"),
    });
  }

  resolveConnection(
    actual: CognitiveAppBindingTuple,
    storedAlias: string,
  ): CognitiveAppActiveConnection {
    const entry = this.#lookup(actual, storedAlias);
    if (!entry) unavailable();
    return this.#capability("active-connection", entry, {
      invoke: this.#req(entry, "invoke"),
      readObject: this.#req(entry, "objects/read"),
    });
  }

  resolveReceipt(
    actual: CognitiveAppBindingTuple,
    historicalAlias: string,
  ): CognitiveAppReceiptRecovery {
    const entry = this.#lookup(actual, historicalAlias);
    if (!entry) unavailable();
    return this.#capability("receipt-recovery", entry, {
      readReceipt: this.#req(entry, "receipts/read"),
    });
  }

  close(): void {
    for (const entry of this.#entries.values()) {
      void entry.transport.close().catch(() => undefined);
    }
    this.#entries.clear();
  }
}

/** Composes managed Mode B bindings ahead of file-based external bindings. */
export function composeCognitiveAppBindings(
  managed: CognitiveAppManagedBindings,
  fallback?: CognitiveAppBindingResolver,
): CognitiveAppBindingResolver {
  return {
    prepareConnection(actual) {
      if (managed.has(actual)) return managed.prepareConnection(actual);
      if (!fallback) unavailable();
      return fallback.prepareConnection(actual);
    },
    resolveConnection(actual, storedAlias) {
      if (storedAlias.startsWith("cognitive_managed_")) {
        return managed.resolveConnection(actual, storedAlias);
      }
      if (!fallback) unavailable();
      return fallback.resolveConnection(actual, storedAlias);
    },
    resolveReceipt(actual, historicalAlias) {
      if (historicalAlias.startsWith("cognitive_managed_")) {
        return managed.resolveReceipt(actual, historicalAlias);
      }
      if (!fallback) unavailable();
      return fallback.resolveReceipt(actual, historicalAlias);
    },
    close() {
      managed.close();
      fallback?.close?.();
    },
  };
}
