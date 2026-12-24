import {
  canonicalJsonBytes,
  parseDescribeRequest,
  parseDomainReceipt,
  parseObjectReadRequest,
  parseReceiptReadRequest,
  parseInvokeRequest,
  type DomainDescribeRequest,
  type DomainDescribeResponse,
  type DomainInvokeRequest,
  type DomainObjectReadRequest,
  type DomainObjectReadResponse,
  type DomainObjectSummary,
  type DomainReadResult,
  type DomainReceipt,
  type DomainReceiptReadRequest,
} from "./domain-wire.js";
import {
  CognitiveAppProtocolError,
  parseCognitiveAppManifestV1,
  resolveOperationAuthority,
  validateOperationValueForDefinition,
  type CognitiveAppManifestV1,
  type ExtendedOperationDefinition,
  type JsonValue,
  type OperationBusinessReason,
} from "./protocol.js";

const MAX_FRAME_BYTES = 512 * 1024;

export type CognitiveOperationHandlerContext = Readonly<{
  invocation: DomainInvokeRequest;
  authority: "human-only" | "foreground-delegable" | "autonomous-allowed";
  requestHash: string;
}>;

export type CognitiveOperationHandler = (
  parameters: JsonValue,
  context: CognitiveOperationHandlerContext,
) => Promise<JsonValue> | JsonValue;

export type DefinedCognitiveOperation = Readonly<{
  definition: ExtendedOperationDefinition;
  handler: CognitiveOperationHandler;
}>;

export type IdempotentLedgerEntry = Readonly<{
  commandId: string;
  requestHash: string;
  receipt: DomainReceipt;
  reason?: OperationBusinessReason;
}>;

export interface IdempotentCommandLedger {
  get(
    commandId: string,
  ): Promise<IdempotentLedgerEntry | null> | IdempotentLedgerEntry | null;
  put(entry: IdempotentLedgerEntry): Promise<void> | void;
}

export function createMemoryIdempotentLedger(): IdempotentCommandLedger {
  const entries = new Map<string, IdempotentLedgerEntry>();
  return {
    get: (commandId) => entries.get(commandId) ?? null,
    put: (entry) => {
      entries.set(entry.commandId, entry);
    },
  };
}

/** Portable SQLite-backed idempotency ledger using Node's built-in `node:sqlite`. */
export async function createSqliteIdempotentLedger(
  dbPath: string,
): Promise<IdempotentCommandLedger & { close(): void }> {
  const modName = "node:sqlite";
  const sqlite = (await import(modName)) as {
    DatabaseSync: new (path: string) => {
      exec(sql: string): void;
      prepare(sql: string): {
        get(...params: unknown[]): Record<string, unknown> | undefined;
        run(...params: unknown[]): unknown;
      };
      close(): void;
    };
  };
  const db = new sqlite.DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS sdk_idempotent_ledger (
      command_id TEXT PRIMARY KEY,
      request_hash TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      reason_json TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  return {
    get(commandId) {
      const row = db
        .prepare(
          "SELECT command_id, request_hash, receipt_json, reason_json FROM sdk_idempotent_ledger WHERE command_id = ?",
        )
        .get(commandId);
      if (!row) return null;
      return {
        commandId: String(row.command_id),
        requestHash: String(row.request_hash),
        receipt: JSON.parse(String(row.receipt_json)) as DomainReceipt,
        ...(row.reason_json
          ? {
              reason: JSON.parse(
                String(row.reason_json),
              ) as OperationBusinessReason,
            }
          : {}),
      };
    },
    put(entry) {
      db.prepare(
        `INSERT INTO sdk_idempotent_ledger(command_id, request_hash, receipt_json, reason_json, updated_at)
         VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(command_id) DO UPDATE SET
           request_hash = excluded.request_hash,
           receipt_json = excluded.receipt_json,
           reason_json = excluded.reason_json,
           updated_at = excluded.updated_at`,
      ).run(
        entry.commandId,
        entry.requestHash,
        JSON.stringify(entry.receipt),
        entry.reason !== undefined ? JSON.stringify(entry.reason) : null,
        new Date().toISOString(),
      );
    },
    close() {
      db.close();
    },
  };
}

export class CognitiveOperationRejection extends Error {
  constructor(
    readonly reason: OperationBusinessReason,
    message = reason.detail ?? reason.code,
  ) {
    super(message);
    this.name = "CognitiveOperationRejection";
  }
}

export function defineOperation(spec: {
  readonly definition: ExtendedOperationDefinition;
  readonly handler: CognitiveOperationHandler;
}): DefinedCognitiveOperation {
  return spec;
}

export type DefinedCognitiveApp = Readonly<{
  manifest: CognitiveAppManifestV1;
  definitionHash: string;
  handleRequest(
    path: "describe" | "invoke" | "objects/read" | "receipts/read",
    payload: unknown,
    options?: {
      readonly bearerToken?: string;
      readonly expectedBearerToken?: string;
    },
  ): Promise<{ readonly status: number; readonly body: JsonValue }>;
}>;

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await crypto.subtle.digest("SHA-256", copy);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  const modName = "node:crypto";
  const nodeCrypto = (await import(modName)) as {
    createHash(alg: string): {
      update(data: Uint8Array): { digest(enc: "hex"): string };
    };
  };
  return nodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

export function verifyHostDelegation(
  request: DomainInvokeRequest,
  expected: {
    readonly appId: string;
    readonly version: string;
    readonly definitionHash: string;
    readonly operation: ExtendedOperationDefinition;
  },
): CognitiveOperationHandlerContext["authority"] {
  const auth = request.delegation.authority;
  if (
    auth.appId !== expected.appId ||
    auth.version !== expected.version ||
    auth.definitionHash !== expected.definitionHash
  ) {
    throw new CognitiveAppProtocolError(
      "Host delegation authority reference does not match this service.",
    );
  }
  const requiredAuthority = resolveOperationAuthority(expected.operation);
  const sourceKind = request.delegation.actor.source.kind;
  if (requiredAuthority === "human-only" && sourceKind !== "human") {
    throw new CognitiveAppProtocolError(
      "Operation requires direct foreground human authority.",
    );
  }
  if (
    requiredAuthority === "foreground-delegable" &&
    sourceKind === "task-run"
  ) {
    throw new CognitiveAppProtocolError(
      "Background autonomous task-run cannot invoke foreground-delegable operation.",
    );
  }
  return requiredAuthority;
}

const projectedObjectsBrand = Symbol("morphz.projectedObjects");

export type ProjectedObjectsResult<T extends JsonValue = JsonValue> = {
  readonly [projectedObjectsBrand]: true;
  readonly result: T;
  readonly objects: readonly DomainObjectSummary[];
};

/** Attaches committed object summaries to a write/execute operation result
 * without colliding with ordinary business payloads that carry `objects`. */
export function withProjectedObjects<T extends JsonValue>(
  result: T,
  objects: readonly DomainObjectSummary[],
): ProjectedObjectsResult<T> {
  return Object.freeze({
    [projectedObjectsBrand]: true as const,
    result,
    objects: [...objects],
  });
}

function unwrapProjectedObjects(value: unknown): {
  readonly result: unknown;
  readonly objects: readonly DomainObjectSummary[];
} {
  if (
    value !== null &&
    typeof value === "object" &&
    projectedObjectsBrand in value &&
    (value as ProjectedObjectsResult)[projectedObjectsBrand] === true
  ) {
    const wrapped = value as ProjectedObjectsResult;
    return { result: wrapped.result, objects: wrapped.objects };
  }
  return { result: value, objects: [] };
}

export async function defineCognitiveApp(config: {
  readonly manifest: unknown;
  readonly operations: readonly DefinedCognitiveOperation[];
  readonly serviceId?: string;
  readonly dataAuthorityId?: string;
  readonly ledger?: IdempotentCommandLedger;
  readonly readObject?: (
    req: DomainObjectReadRequest,
  ) => Promise<DomainObjectReadResponse>;
}): Promise<DefinedCognitiveApp> {
  const manifest = parseCognitiveAppManifestV1(config.manifest);
  const definitionHash = await sha256Hex(canonicalJsonBytes(manifest));
  const serviceId = config.serviceId ?? manifest.id;
  const dataAuthorityId = config.dataAuthorityId ?? manifest.id;
  const ledger = config.ledger ?? createMemoryIdempotentLedger();
  const opMap = new Map<string, DefinedCognitiveOperation>();
  for (const op of config.operations) {
    opMap.set(op.definition.id, op);
  }

  return {
    manifest,
    definitionHash,
    async handleRequest(
      path,
      payload,
      options,
    ): Promise<{ readonly status: number; readonly body: JsonValue }> {
      if (
        options?.expectedBearerToken !== undefined &&
        options.bearerToken !== options.expectedBearerToken
      ) {
        return {
          status: 401,
          body: { ok: false, error: "unauthorized" },
        };
      }
      const bytes = canonicalJsonBytes(payload);
      if (bytes.byteLength > MAX_FRAME_BYTES) {
        return {
          status: 413,
          body: { ok: false, error: "payload_too_large" },
        };
      }

      if (path === "describe") {
        const req: DomainDescribeRequest = parseDescribeRequest(payload);
        if (
          req.definition.appId !== manifest.id ||
          req.definition.version !== manifest.version ||
          req.definition.definitionHash !== definitionHash
        ) {
          return {
            status: 409,
            body: { ok: false, error: "definition_mismatch" },
          };
        }
        const response: DomainDescribeResponse = {
          protocol: "morphz-domain/v1",
          definition: req.definition,
          serviceId,
          dataAuthorityId,
        };
        return {
          status: 200,
          body: response as unknown as JsonValue,
        };
      }

      if (path === "objects/read") {
        if (!config.readObject) {
          return {
            status: 404,
            body: { ok: false, error: "objects_unsupported" },
          };
        }
        const req = parseObjectReadRequest(payload);
        const res = await config.readObject(req);
        return { status: 200, body: res as unknown as JsonValue };
      }

      if (path === "receipts/read") {
        const req: DomainReceiptReadRequest = parseReceiptReadRequest(payload);
        const admission = req.delegation.historicalAdmission;
        const entry = await ledger.get(admission.commandId);
        if (!entry) {
          return { status: 404, body: { ok: false, error: "not_found" } };
        }
        if (entry.requestHash !== admission.requestHash) {
          return {
            status: 409,
            body: { ok: false, error: "idempotency_conflict" },
          };
        }
        return {
          status: 200,
          body: entry.receipt as unknown as JsonValue,
        };
      }

      const rawObj = payload as { delegation?: { operationId?: unknown } };
      const opId =
        typeof rawObj?.delegation?.operationId === "string"
          ? rawObj.delegation.operationId
          : "";
      const manifestOp = manifest.operations.find((item) => item.id === opId);
      const registeredOp = opMap.get(opId);
      if (!manifestOp || !registeredOp) {
        return { status: 404, body: { ok: false, error: "operation_not_found" } };
      }
      const invokeReq = parseInvokeRequest(
        payload,
        manifestOp.effect,
        manifestOp.scope,
      );
      let authority: CognitiveOperationHandlerContext["authority"];
      try {
        authority = verifyHostDelegation(invokeReq, {
          appId: manifest.id,
          version: manifest.version,
          definitionHash,
          operation: manifestOp,
        });
      } catch (err) {
        return {
          status: 403,
          body: {
            ok: false,
            error: "forbidden",
            message: err instanceof Error ? err.message : "forbidden",
          },
        };
      }
      const validatedInput = validateOperationValueForDefinition(
        manifest,
        manifestOp.inputSchema,
        invokeReq.parameters,
      );
      const requestHash =
        invokeReq.delegation.command?.requestHash ??
        (await sha256Hex(canonicalJsonBytes(invokeReq)));

      if (manifestOp.effect === "read") {
        const result = await registeredOp.handler(validatedInput, {
          invocation: invokeReq,
          authority,
          requestHash,
        });
        const validatedOutput = validateOperationValueForDefinition(
          manifest,
          manifestOp.outputSchema,
          result,
        );
        const readResult: DomainReadResult = {
          protocol: "morphz-domain/v1",
          authority: invokeReq.delegation.authority,
          operationId: invokeReq.delegation.operationId,
          result: validatedOutput,
        };
        return {
          status: 200,
          body: readResult as unknown as JsonValue,
        };
      }

      const command = invokeReq.delegation.command!;
      const existing = await ledger.get(command.commandId);
      if (existing) {
        if (existing.requestHash !== command.requestHash) {
          return {
            status: 409,
            body: { ok: false, error: "idempotency_conflict" },
          };
        }
        return {
          status: 200,
          body: existing.receipt as unknown as JsonValue,
        };
      }

      const binding = {
        authority: invokeReq.delegation.authority,
        actor: invokeReq.delegation.actor,
        projectId: invokeReq.delegation.projectId,
        operationId: invokeReq.delegation.operationId,
        ...command,
      };
      try {
        const rawReturn = await registeredOp.handler(validatedInput, {
          invocation: invokeReq,
          authority,
          requestHash: command.requestHash,
        });
        const unwrapped = unwrapProjectedObjects(rawReturn);
        const validatedOutput = validateOperationValueForDefinition(
          manifest,
          manifestOp.outputSchema,
          unwrapped.result,
        );
        const receipt = parseDomainReceipt({
          protocol: "morphz-domain/v1",
          binding,
          status: "committed",
          receiptId: `rcpt_${command.commandId}`,
          committedAt: new Date().toISOString(),
          result: validatedOutput,
          objects: unwrapped.objects,
        });
        await ledger.put({
          commandId: command.commandId,
          requestHash: command.requestHash,
          receipt,
        });
        return { status: 200, body: receipt as unknown as JsonValue };
      } catch (error) {
        const reason: OperationBusinessReason =
          error instanceof CognitiveOperationRejection
            ? error.reason
            : {
                code: "operation_failed",
                detail: error instanceof Error ? error.message : "failed",
              };
        const receipt = parseDomainReceipt({
          protocol: "morphz-domain/v1",
          binding,
          status: "rejected",
          receiptId: `rej_${command.commandId}`,
          reason: {
            code: reason.code,
            message: reason.detail ?? reason.code,
          },
        });
        await ledger.put({
          commandId: command.commandId,
          requestHash: command.requestHash,
          receipt,
          reason,
        });
        return { status: 200, body: receipt as unknown as JsonValue };
      }
    },
  };
}

type NodeIncomingMessage = {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  on(event: string, listener: (chunk?: unknown) => void): void;
  destroy(): void;
};
type NodeServerResponse = {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
};

async function handleNodeHttp(
  app: DefinedCognitiveApp,
  req: NodeIncomingMessage,
  res: NodeServerResponse,
  expectedBearerToken?: string,
) {
  const path = (req.url ?? "/").replace(/^\/+/, "").split("?")[0] ?? "";
  if (
    req.method !== "POST" ||
    (path !== "describe" &&
      path !== "invoke" &&
      path !== "objects/read" &&
      path !== "receipts/read")
  ) {
    res.statusCode = 404;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ ok: false, error: "not_found" }));
    return;
  }
  const authHeader = req.headers.authorization;
  const rawAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  const bearerToken = rawAuth?.startsWith("Bearer ")
    ? rawAuth.slice("Bearer ".length).trim()
    : undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  req.on("data", (chunk) => {
    const buf = chunk as Uint8Array;
    total += buf.byteLength;
    if (total > MAX_FRAME_BYTES) {
      req.destroy();
      return;
    }
    chunks.push(buf);
  });
  req.on("end", () => {
    const joined = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      joined.set(c, offset);
      offset += c.byteLength;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(joined));
    } catch {
      res.statusCode = 400;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ ok: false, error: "invalid_json" }));
      return;
    }
    void app
      .handleRequest(
        path as "describe" | "invoke" | "objects/read" | "receipts/read",
        payload,
        { bearerToken, expectedBearerToken },
      )
      .then((outcome) => {
        res.statusCode = outcome.status;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify(outcome.body));
      });
  });
}

export async function createHttpCognitiveAppServer(
  app: DefinedCognitiveApp,
  options: {
    readonly host?: string;
    readonly port?: number;
    readonly bearerToken?: string;
  } = {},
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const modName = "node:http";
  const http = (await import(modName)) as {
    createServer(
      handler: (req: NodeIncomingMessage, res: NodeServerResponse) => void,
    ): {
      listen(port: number, host: string, cb: () => void): void;
      address(): { port: number } | string | null;
      close(cb: (err?: unknown) => void): void;
    };
  };
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const server = http.createServer((req, res) => {
    void handleNodeHttp(app, req, res, options.bearerToken);
  });
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    url: `http://${host}:${boundPort}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

/** Mode B local Unix Domain Socket / Windows Named Pipe HTTP server. */
export async function createUnixSocketCognitiveAppServer(
  app: DefinedCognitiveApp,
  options: {
    readonly socketPath: string;
    readonly bearerToken?: string;
  },
): Promise<{ readonly socketPath: string; close(): Promise<void> }> {
  const httpMod = "node:http";
  const fsMod = "node:fs";
  const http = (await import(httpMod)) as {
    createServer(
      handler: (req: NodeIncomingMessage, res: NodeServerResponse) => void,
    ): {
      listen(path: string, cb: () => void): void;
      close(cb: (err?: unknown) => void): void;
    };
  };
  const fs = (await import(fsMod)) as {
    rmSync(path: string, opts: { force: boolean }): void;
    chmodSync?(path: string, mode: number): void;
  };
  if (!options.socketPath.startsWith("\\\\.\\pipe\\")) {
    try {
      fs.rmSync(options.socketPath, { force: true });
    } catch {
      /* ignore */
    }
  }
  const server = http.createServer((req, res) => {
    void handleNodeHttp(app, req, res, options.bearerToken);
  });
  await new Promise<void>((resolve) =>
    server.listen(options.socketPath, resolve),
  );
  if (!options.socketPath.startsWith("\\\\.\\pipe\\")) {
    try {
      fs.chmodSync?.(options.socketPath, 0o600);
    } catch {
      /* ignore on unsupported fs */
    }
  }
  return {
    socketPath: options.socketPath,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

/** Mode B NDJSON stdio transport loop for managed child-process domain services. */
export async function startStdioCognitiveAppServer(
  app: DefinedCognitiveApp,
): Promise<{ stop(): void }> {
  const proc = (
    globalThis as {
      process?: {
        stdin?: unknown;
        stdout?: { write(chunk: string): void };
      };
    }
  ).process;
  if (!proc?.stdin || !proc?.stdout) {
    throw new CognitiveAppProtocolError(
      "Stdio server requires a Node.js process with stdin and stdout.",
    );
  }
  const rlMod = "node:readline";
  const readline = (await import(rlMod)) as {
    createInterface(opts: { input: unknown; crlfDelay: number }): {
      on(ev: string, listener: (line: string) => void): void;
      close(): void;
    };
  };
  const rl = readline.createInterface({
    input: proc.stdin,
    crlfDelay: Infinity,
  });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    if (new TextEncoder().encode(line).byteLength > MAX_FRAME_BYTES) return;
    let frame: {
      id?: string;
      path?: "describe" | "invoke" | "objects/read" | "receipts/read";
      payload?: unknown;
    };
    try {
      frame = JSON.parse(line) as typeof frame;
    } catch {
      return;
    }
    if (!frame.id || !frame.path) return;
    void app.handleRequest(frame.path, frame.payload).then((outcome) => {
      proc.stdout!.write(
        JSON.stringify({
          id: frame.id,
          status: outcome.status,
          body: outcome.body,
        }) + "\n",
      );
    });
  });
  return {
    stop() {
      rl.close();
    },
  };
}
