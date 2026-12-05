// Start only the already-configured independent Runtime. No application HTTP server.
import { spawn } from "node:child_process";
import { readFileSync, lstatSync, existsSync, writeFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { parseEnv } from "node:util";
import { createServer } from "node:net";
const argument = (name) =>
  process.argv
    .find((value) => value.startsWith(`--${name}=`))
    ?.slice(name.length + 3);
const root = argument("root"),
  binary = argument("binary"),
  keyFile = argument("model-key-file"),
  keyName = argument("model-key-name"),
  keyEnvName = argument("model-key-env-name");
for (const path of [root, binary])
  if (!path || !isAbsolute(path))
    throw new Error("Specify explicit absolute paths");
const privateText = (path, maxBytes = 128 * 1024) => {
  const info = lstatSync(path);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.size > maxBytes ||
    info.mode & 0o077
  )
    throw new Error("Configuration must be a bounded private regular file");
  return readFileSync(path, "utf8");
};
if (
  keyEnvName !== undefined &&
  (keyFile !== undefined || keyName !== undefined)
)
  throw new Error(
    "Specify exactly one credential source; never select a fallback key",
  );
const credentialName = keyEnvName ?? keyName;
if (!credentialName || !/^[A-Z][A-Z0-9_]+$/.test(credentialName))
  throw new Error("Specify an explicit credential variable name");
if (keyEnvName === undefined && (!keyFile || !isAbsolute(keyFile)))
  throw new Error("Specify an explicit absolute private credential file");
const config = JSON.parse(privateText(join(root, "center/runtime.json")));
const endpoint = new URL(config.url);
if (
  endpoint.protocol !== "http:" ||
  endpoint.hostname !== "127.0.0.1" ||
  Number(endpoint.port) < 1024 ||
  endpoint.username ||
  endpoint.password ||
  endpoint.pathname !== "/"
)
  throw new Error("Expected the existing local Runtime endpoint");
// The caller selects one verified provider binding. An explicit inherited
// credential avoids copying a key from another provider's unrelated .env.
// No default search, retired env alias or persistent credential copy exists.
const key = (
  keyEnvName === undefined
    ? parseEnv(privateText(keyFile))[credentialName]
    : process.env[keyEnvName]
)?.trim();
if (!key)
  throw new Error(
    "The existing credential is absent; configuration was not changed",
  );
const manifest = join(root, "center/host-tools-desktop.json");
// Match the Host's manifest budget; credentials retain their smaller limit.
const tools = JSON.parse(privateText(manifest, 256 * 1024)).tools;
if (!tools?.length || tools.some((tool) => !tool.ipc_path || tool.endpoint))
  throw new Error("Expected the verified non-HTTP host-tool manifest");
for (const path of [
  binary,
  join(root, "runtime/runtime.sqlite"),
  join(root, "runtime/morphz.toml"),
  join(root, "runtime/models.toml"),
])
  if (!existsSync(path))
    throw new Error(
      "Existing Runtime files are missing; refusing to create a new profile",
    );
const probe = createServer();
await new Promise((resolve, reject) => {
  probe.once("error", reject);
  probe.listen(Number(endpoint.port), "127.0.0.1", resolve);
});
await new Promise((resolve) => probe.close(resolve));
const child = spawn(
  binary,
  [
    "serve",
    "--bind",
    endpoint.host,
    "--cwd",
    join(root, "workspace"),
    "--config-file",
    join(root, "runtime/morphz.toml"),
    "--log-level",
    "warn",
  ],
  {
    cwd: root,
    detached: true,
    stdio: "ignore",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      LANG: process.env.LANG,
      MORPHZ_HOME: join(root, "runtime"),
      MORPHZ_STORAGE_SQLITE_PATH: join(root, "runtime/runtime.sqlite"),
      MORPHZ_DASHBOARD_TOKEN: config.token,
      MORPHZ_HOST_TOOLS_FILE: manifest,
      // This first-party deployment explicitly admits the application Host to
      // Yao. Each concrete call still passes its normal permission/root checks.
      MORPHZ_EVAL_CALLABLE_TOOLS:
        process.env.MORPHZ_EVAL_CALLABLE_TOOLS ??
        "read,write,edit,list_files,search,exec,transfer,terminal,host_morphz",
      MORPHZ_APP_DEVELOPMENT_MODEL_KEY: key,
    },
  },
);
await new Promise((resolve, reject) => {
  child.once("spawn", resolve);
  child.once("error", reject);
});
child.unref();
writeFileSync(
  join(root, "embedded-runtime.json"),
  JSON.stringify(
    {
      pid: child.pid,
      binary,
      root,
      endpoint: config.url,
      manifest,
      startedAt: new Date().toISOString(),
    },
    null,
    2,
  ),
  { mode: 0o600 },
);
const deadline = Date.now() + 45000;
let ready = false;
while (Date.now() < deadline) {
  if (child.exitCode !== null || child.signalCode !== null)
    throw new Error(
      "Runtime exited before readiness; existing databases and configuration retained",
    );
  try {
    const response = await fetch(config.url + "/api/admin/status", {
      headers: { Authorization: `Bearer ${config.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(1000),
    });
    if (response.ok) {
      ready = true;
      break;
    }
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 200));
}
if (!ready)
  throw new Error(
    "Runtime readiness timed out; inspect the recorded PID before any restart",
  );
console.log(
  JSON.stringify({
    pid: child.pid,
    endpoint: config.url,
    applicationHTTP: false,
    ready,
  }),
);
