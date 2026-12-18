import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const { createLocalAgentIntegrations } = require(
  resolve("apps/desktop/local-agent-integrations.cjs"),
) as {
  createLocalAgentIntegrations: (options?: Record<string, unknown>) => {
    discover: () => Array<{
      id: string;
      name: string;
      installed: boolean;
      configured: boolean;
      configuredTokenPrefix: string | null;
      configPath: string;
      method: "cli" | "json";
      outboundDriver: string | null;
      outboundSupported: boolean;
      outboundCapabilityLabel: "双向协作" | "仅可连入";
      outboundNote: string;
    }>;
    connect: (
      req:
        | {
            toolId: string;
            token: string;
            serverUrl?: string;
          }
        | {
            toolId: string;
            reuseExistingToken: true;
            expectedTokenPrefix: string;
            serverUrl?: string;
          },
    ) => { toolId: string; configPath: string; method: "cli" | "file" };
    disconnect: (req: { toolId: string }) => {
      toolId: string;
      configPath: string;
    };
  };
};

function makeFakeBin(dir: string, name: string) {
  const full = join(dir, name);
  writeFileSync(full, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return full;
}

test("local agent integration discovers installed tools, atomically merges JSON configs, and strips secrets", () => {
  const home = mkdtempSync(join(tmpdir(), "morphz-home-"));
  const binDir = join(home, "bin");
  mkdirSync(binDir, { recursive: true });
  makeFakeBin(binDir, "node");
  makeFakeBin(binDir, "gemini");

  // Pre-populate Cursor mcp.json with an existing server that MUST be preserved
  const cursorDir = join(home, ".cursor");
  mkdirSync(cursorDir, { recursive: true });
  writeFileSync(
    join(cursorDir, "mcp.json"),
    JSON.stringify({ mcpServers: { existing: { command: "foo", args: [] } }, theme: "dark" }),
  );
  mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
  writeFileSync(join(home, ".gemini", "settings.json"), "{}");

  try {
    const mgr = createLocalAgentIntegrations({
      homeDir: home,
      platform: "linux",
      appRoot: resolve("."),
      env: { PATH: binDir },
    });

    const before = mgr.discover();
    const cursorBefore = before.find((t) => t.id === "cursor")!;
    const geminiBefore = before.find((t) => t.id === "gemini-cli")!;
    const codexBefore = before.find((t) => t.id === "codex")!;
    const antigravityBefore = before.find((t) => t.id === "antigravity")!;
    const claudeDesktopBefore = before.find((t) => t.id === "claude-desktop")!;
    assert.equal(cursorBefore.installed, true);
    assert.equal(cursorBefore.configured, false);
    assert.equal(cursorBefore.outboundSupported, false);
    assert.equal(cursorBefore.outboundDriver, null);
    assert.equal(cursorBefore.outboundCapabilityLabel, "仅可连入");
    assert.match(cursorBefore.outboundNote, /Cursor CLI/);
    assert.equal(geminiBefore.installed, true);
    assert.equal(geminiBefore.outboundSupported, true);
    assert.equal(geminiBefore.outboundDriver, "gemini-cli");
    assert.equal(geminiBefore.outboundCapabilityLabel, "双向协作");
    assert.equal(codexBefore.installed, false);
    assert.equal(codexBefore.outboundSupported, false);
    assert.equal(antigravityBefore.installed, true);
    assert.equal(antigravityBefore.outboundSupported, false);
    assert.match(antigravityBefore.outboundNote, /agy/);
    assert.equal(claudeDesktopBefore.outboundSupported, false);
    assert.equal(claudeDesktopBefore.outboundCapabilityLabel, "仅可连入");

    const sampleToken = "mz_col_1234567890abcdef";
    const res = mgr.connect({ toolId: "cursor", token: sampleToken });
    assert.equal(res.toolId, "cursor");
    assert.equal(res.method, "file");
    assert.equal(res.configPath, "~/.cursor/mcp.json");

    const parsedCursor = JSON.parse(
      readFileSync(join(cursorDir, "mcp.json"), "utf8"),
    );
    assert.equal(parsedCursor.theme, "dark");
    assert.deepEqual(parsedCursor.mcpServers.existing, {
      command: "foo",
      args: [],
    });
    assert.equal(parsedCursor.mcpServers.morphz.command, join(binDir, "node"));
    assert.deepEqual(parsedCursor.mcpServers.morphz.args, [
      resolve("bin/morphz.mjs"),
      "mcp",
    ]);
    assert.equal(parsedCursor.mcpServers.morphz.env.MORPHZ_TOKEN, sampleToken);

    const after = mgr.discover();
    const cursorAfter = after.find((t) => t.id === "cursor")!;
    assert.equal(cursorAfter.configured, true);
    // Discover must ONLY expose the safe 14-char prefix, never plaintext secret!
    assert.equal(cursorAfter.configuredTokenPrefix, sampleToken.slice(0, 14));
    assert.equal(JSON.stringify(after).includes(sampleToken), false);

    mgr.disconnect({ toolId: "cursor" });
    const parsedDisconnected = JSON.parse(
      readFileSync(join(cursorDir, "mcp.json"), "utf8"),
    );
    assert.equal(parsedDisconnected.mcpServers.morphz, undefined);
    assert.deepEqual(parsedDisconnected.mcpServers.existing, {
      command: "foo",
      args: [],
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("codex & claude-code CLI integration invokes official mcp add/remove and detects TOML/JSON state", () => {
  const home = mkdtempSync(join(tmpdir(), "morphz-cli-home-"));
  const binDir = join(home, "bin");
  mkdirSync(binDir, { recursive: true });
  const nodePath = makeFakeBin(binDir, "node");
  const codexBin = makeFakeBin(binDir, "codex");
  const claudeBin = makeFakeBin(binDir, "claude");
  mkdirSync(join(home, ".codex"), { recursive: true });

  const calls: Array<{ file: string; args: string[] }> = [];
  const sampleToken = "mz_col_abcdef1234567890";

  try {
    const mgr = createLocalAgentIntegrations({
      homeDir: home,
      platform: "linux",
      appRoot: resolve("."),
      env: { PATH: binDir },
      execFileSync(file: string, args: string[]) {
        calls.push({ file, args });
        if (file === codexBin && args[1] === "add") {
          writeFileSync(
            join(home, ".codex", "config.toml"),
            [
              "[mcp_servers.morphz]",
              `command = ${JSON.stringify(nodePath)}`,
              "",
              "[mcp_servers.morphz.env]",
              `MORPHZ_TOKEN = ${JSON.stringify(sampleToken)}`,
              "",
            ].join("\n"),
          );
        } else if (file === codexBin && args[1] === "remove") {
          rmSync(join(home, ".codex", "config.toml"), { force: true });
        }
        return "";
      },
    });

    mgr.connect({
      toolId: "codex",
      token: sampleToken,
      serverUrl: "https://cloud.morphz.example/",
    });

    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], {
      file: codexBin,
      args: ["mcp", "remove", "morphz"],
    });
    assert.deepEqual(calls[1], {
      file: codexBin,
      args: [
        "mcp",
        "add",
        "morphz",
        "--env",
        `MORPHZ_TOKEN=${sampleToken}`,
        "--env",
        "MORPHZ_URL=https://cloud.morphz.example",
        "--",
        nodePath,
        resolve("bin/morphz.mjs"),
        "mcp",
      ],
    });

    const codexStatus = mgr.discover().find((t) => t.id === "codex")!;
    assert.equal(codexStatus.installed, true);
    assert.equal(codexStatus.configured, true);
    assert.equal(codexStatus.configuredTokenPrefix, sampleToken.slice(0, 14));

    calls.length = 0;
    mgr.connect({ toolId: "claude-code", token: sampleToken });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], {
      file: claudeBin,
      args: ["mcp", "remove", "-s", "user", "morphz"],
    });
    assert.deepEqual(calls[1], {
      file: claudeBin,
      args: [
        "mcp",
        "add",
        "-s",
        "user",
        "morphz",
        "-e",
        `MORPHZ_TOKEN=${sampleToken}`,
        "--",
        nodePath,
        resolve("bin/morphz.mjs"),
        "mcp",
      ],
    });

    assert.throws(
      () => mgr.connect({ toolId: "unknown-tool", token: sampleToken }),
      /不支持/,
    );
    assert.throws(
      () => mgr.connect({ toolId: "codex", token: "bad-secret" }),
      /无效/,
    );

    makeFakeBin(binDir, "agy");
    makeFakeBin(binDir, "cursor-agent");
    const withMoreBins = mgr.discover();
    const agyAfter = withMoreBins.find((t) => t.id === "antigravity")!;
    const cursorCliAfter = withMoreBins.find((t) => t.id === "cursor")!;
    assert.equal(agyAfter.installed, true);
    assert.equal(agyAfter.outboundSupported, true);
    assert.equal(agyAfter.outboundDriver, "agy");
    assert.equal(agyAfter.outboundCapabilityLabel, "双向协作");
    assert.equal(cursorCliAfter.outboundSupported, true);
    assert.equal(cursorCliAfter.outboundDriver, "cursor-cli");
    assert.equal(cursorCliAfter.outboundCapabilityLabel, "双向协作");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("antigravity uses ~/.gemini/config/mcp_config.json, handles 0-byte config, and cleans up legacy config", () => {
  const home = mkdtempSync(join(tmpdir(), "morphz-agy-home-"));
  const binDir = join(home, "bin");
  mkdirSync(binDir, { recursive: true });
  makeFakeBin(binDir, "node");

  const primaryDir = join(home, ".gemini", "config");
  const primaryFile = join(primaryDir, "mcp_config.json");
  const legacyDir = join(home, ".gemini", "antigravity");
  const legacyFile = join(legacyDir, "mcp_config.json");
  mkdirSync(primaryDir, { recursive: true });
  mkdirSync(legacyDir, { recursive: true });
  // Simulate existing 0-byte ~/.gemini/config/mcp_config.json and legacy ~/.gemini/antigravity/mcp_config.json
  writeFileSync(primaryFile, "");
  writeFileSync(
    legacyFile,
    JSON.stringify({
      mcpServers: {
        other: { command: "other-mcp", args: [] },
        morphz: { command: "node", args: ["old"], env: { MORPHZ_TOKEN: "mz_col_oldtoken123456" } },
      },
    }),
  );

  try {
    const mgr = createLocalAgentIntegrations({
      homeDir: home,
      platform: "linux",
      appRoot: resolve("."),
      env: { PATH: binDir },
    });

    const before = mgr.discover().find((t) => t.id === "antigravity")!;
    assert.equal(before.configPath, "~/.gemini/config/mcp_config.json");
    assert.equal(before.installed, true);
    assert.equal(before.configured, false);

    const sampleToken = "mz_col_agynewtoken123456";
    const res = mgr.connect({ toolId: "antigravity", token: sampleToken });
    assert.equal(res.toolId, "antigravity");
    assert.equal(res.configPath, "~/.gemini/config/mcp_config.json");
    assert.equal(res.method, "file");

    const parsedPrimary = JSON.parse(readFileSync(primaryFile, "utf8"));
    assert.equal(parsedPrimary.mcpServers.morphz.env.MORPHZ_TOKEN, sampleToken);

    const parsedLegacy = JSON.parse(readFileSync(legacyFile, "utf8"));
    assert.equal(parsedLegacy.mcpServers.morphz, undefined);
    assert.deepEqual(parsedLegacy.mcpServers.other, { command: "other-mcp", args: [] });

    // Sidecar bridge files are installed atomically without touching ~/.gemini/config/config.json
    const sidecarDir = join(home, ".gemini", "config", "sidecars", "morphz-bridge");
    const sidecarJson = JSON.parse(readFileSync(join(sidecarDir, "sidecar.json"), "utf8"));
    assert.equal(sidecarJson.display_name, "Morphz Bridge");
    assert.equal(sidecarJson.restart_policy, "always");
    assert.equal(sidecarJson.env.MORPHZ_TOKEN, sampleToken);
    assert.deepEqual(sidecarJson.args, [join(sidecarDir, "bridge.mjs")]);
    assert.match(readFileSync(join(sidecarDir, "bridge.mjs"), "utf8"), /runBridgeLoop/);
    assert.equal(existsSync(join(home, ".gemini", "config", "config.json")), false);

    const after = mgr.discover().find((t) => t.id === "antigravity")!;
    assert.equal(after.configured, true);
    assert.equal(after.configuredTokenPrefix, sampleToken.slice(0, 14));
    assert.equal(JSON.stringify(after).includes(sampleToken), false);

    // Re-sync with reuseExistingToken preserves the existing token and rewrites sidecar files
    rmSync(join(sidecarDir, "sidecar.json"), { force: true });
    assert.throws(
      () =>
        mgr.connect({
          toolId: "antigravity",
          reuseExistingToken: true,
          expectedTokenPrefix: "mz_col_wrong99",
        }),
      /未能从现有配置读取到匹配的访问令牌/,
    );
    const resyncRes = mgr.connect({
      toolId: "antigravity",
      reuseExistingToken: true,
      expectedTokenPrefix: sampleToken.slice(0, 14),
    });
    assert.equal(resyncRes.toolId, "antigravity");
    const resyncedSidecar = JSON.parse(
      readFileSync(join(sidecarDir, "sidecar.json"), "utf8"),
    );
    assert.equal(resyncedSidecar.env.MORPHZ_TOKEN, sampleToken);
    assert.equal(
      JSON.parse(readFileSync(primaryFile, "utf8")).mcpServers.morphz.env.MORPHZ_TOKEN,
      sampleToken,
    );

    mgr.disconnect({ toolId: "antigravity" });
    const primaryAfterDisconnect = JSON.parse(readFileSync(primaryFile, "utf8"));
    assert.equal(primaryAfterDisconnect.mcpServers.morphz, undefined);
    const legacyAfterDisconnect = JSON.parse(readFileSync(legacyFile, "utf8"));
    assert.equal(legacyAfterDisconnect.mcpServers.morphz, undefined);
    assert.throws(() => readFileSync(join(sidecarDir, "sidecar.json"), "utf8"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
