import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
const sdkServer = await import("@morphz/cognitive-app-sdk/server").catch(
  () => import("../../packages/cognitive-app-sdk/dist/server.js"),
);
const {
  createSqliteIdempotentLedger,
  createUnixSocketCognitiveAppServer,
  defineCognitiveApp,
  defineOperation,
  startStdioCognitiveAppServer,
} = sdkServer;

const manifest = JSON.parse(
  readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
);

/** Create a self-contained SDK v1.1 cognitive app instance backed by node:sqlite. */
export async function createCognitiveNotesSdkV1App(options = {}) {
  const dbPath = options.dbPath ?? ":memory:";
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS cognitive_notes_v1 (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  const ledger = await createSqliteIdempotentLedger(dbPath);

  const listOpDef = manifest.operations.find((o) => o.id === "notes.list");
  const createOpDef = manifest.operations.find((o) => o.id === "notes.create");

  const app = await defineCognitiveApp({
    manifest,
    ledger,
    operations: [
      defineOperation({
        definition: listOpDef,
        async handler(input) {
          const limit =
            typeof input?.limit === "number"
              ? Math.max(1, Math.min(50, Math.trunc(input.limit)))
              : 20;
          const rows = db
            .prepare(
              "SELECT id, title, body, created_at FROM cognitive_notes_v1 ORDER BY created_at DESC, id DESC LIMIT ?",
            )
            .all(limit);
          return {
            items: rows.map((row) => ({
              id: String(row.id),
              title: String(row.title),
              body: String(row.body),
              createdAt: String(row.created_at),
            })),
          };
        },
      }),
      defineOperation({
        definition: createOpDef,
        async handler(input) {
          const note = {
            id: `note_${randomUUID()}`,
            title: String(input.title),
            body: String(input.body),
            createdAt: new Date().toISOString(),
          };
          db.prepare(
            "INSERT INTO cognitive_notes_v1(id, title, body, created_at) VALUES(?, ?, ?, ?)",
          ).run(note.id, note.title, note.body, note.createdAt);
          return note;
        },
      }),
    ],
  });

  return {
    app,
    close() {
      ledger.close();
      db.close();
    },
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      socket: { type: "string" },
      stdio: { type: "boolean", default: false },
      db: { type: "string" },
      token: { type: "string" },
    },
  });

  const instance = await createCognitiveNotesSdkV1App({
    dbPath: values.db ?? ":memory:",
  });

  if (values.stdio) {
    const loop = await startStdioCognitiveAppServer(instance.app);
    const shutdown = () => {
      loop.stop();
      instance.close();
      process.exit(0);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return;
  }

  const socketPath = values.socket ?? "/tmp/cognitive-notes-sdk-v1.sock";
  const server = await createUnixSocketCognitiveAppServer(instance.app, {
    socketPath,
    ...(values.token ? { bearerToken: values.token } : {}),
  });
  process.stderr.write(`cognitive-notes-sdk-v1 listening on ${server.socketPath}\n`);
  const shutdown = async () => {
    await server.close();
    instance.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
