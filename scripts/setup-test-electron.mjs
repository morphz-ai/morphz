import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { verifyTestElectron } from "../application/scripts/test-electron.mjs";

const application = fileURLToPath(new URL("../application/", import.meta.url));

export async function prepareTestElectron({
  install,
  verify,
  wait = delay,
  report = console.warn,
}) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = install();
    if (result.status === 0) return verify();
    // Recover only the upstream downloader's network failure. A broken
    // executable, failed checksum, unpack error or timeout fails the job.
    const stderr = result.stderr ?? "";
    const downloader = /\bFetchDownloader\.download\b/.test(stderr);
    const failedDownload = /\b(?:TypeError: fetch failed|HTTPError: Response code (?:408|429|5\d\d)\b)/.test(stderr);
    if (!result.error && downloader && failedDownload && attempt < 3) {
      report(`Electron download interrupted (attempt ${attempt}/3); retrying dependency setup only.`);
      await wait(attempt * 2_000);
      continue;
    }
    throw result.error ?? new Error(
      `Electron installer failed (${result.status ?? result.signal ?? "unknown"}).\n${stderr.slice(-8192)}`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = { ...process.env };
  // Keep the upstream installer on its bundled checksums, including cache hits.
  delete env.electron_use_remote_checksums;
  delete env.npm_config_electron_use_remote_checksums;
  const executable = await prepareTestElectron({
    install: () =>
      spawnSync(process.execPath, ["node_modules/electron/install.js"], {
        cwd: application,
        env,
        encoding: "utf8",
        timeout: 120_000,
        killSignal: "SIGKILL",
        maxBuffer: 256 * 1024,
      }),
    verify: verifyTestElectron,
  });
  assert.ok(executable, "Electron setup returned without a verified executable");
  console.log("Electron distribution is installed and matches its npm package.");
}
