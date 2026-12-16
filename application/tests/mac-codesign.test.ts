import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { desktopIdentity } = require("../scripts/mac-bundle-identity.mjs");
const {
  buildCodesignArgs,
  LOCAL_DEV_CERT_NAME,
  parseCodeSigningIdentities,
  parseCodeSigningIdentityEntries,
  resolveMacReleaseSigningConfig: resolveReleaseSigning,
  resolveMacSigningConfig: resolveSigning,
} = require("../scripts/mac-codesign.mjs");

// Tests must not inherit the developer's Keychain or signing pin.
function resolveMacSigningConfig(options: {
  env: Record<string, string>;
  listIdentities: () => string[];
  readPin?: () => string | undefined;
}) {
  return resolveSigning({ readPin: () => undefined, ...options });
}

function resolveMacReleaseSigningConfig(options: {
  env: Record<string, string>;
  listIdentityEntries: () => Array<{ sha1: string; name: string }>;
  readPin?: () => string | undefined;
}) {
  return resolveReleaseSigning({ readPin: () => undefined, ...options });
}

test("a pinned development leaf survives builds and never silently becomes ad hoc", () => {
  const pin = "0123456789abcdef0123456789abcdef01234567";
  const listIdentities = (): string[] =>
    assert.fail("must not auto-select another certificate");
  for (const setting of ["", "auto", "AUTO"]) {
    const env = { MORPHZ_CODESIGN_IDENTITY: setting };
    assert.deepEqual(
      resolveMacSigningConfig({
        env,
        listIdentities,
        readPin: () => pin + "\n",
      }),
      {
        identity: pin.toUpperCase(),
        mode: "local-cert",
        timestampFlags: ["--timestamp=none"],
        source: "local-pin",
      },
    );
    for (const bad of [
      "",
      "-",
      "Morphz Local Dev",
      pin.slice(1),
      pin + "\n" + pin,
    ]) {
      assert.throws(
        () =>
          resolveMacSigningConfig({ env, listIdentities, readPin: () => bad }),
        /Invalid Morphz local-codesign/,
      );
    }
  }
  const identity = "Developer ID Application: Morphz Inc (BBB222)";
  const release = resolveMacSigningConfig({
    env: { MORPHZ_CODESIGN_IDENTITY: identity },
    listIdentities,
    readPin: () =>
      assert.fail("explicit distribution signing must not use the local pin"),
  });
  assert.equal(release.identity, identity);
  assert.equal(release.mode, "developer-id");
});

test("parseCodeSigningIdentities extracts valid identity display names", () => {
  const sample = `
  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Morphz Local Dev"
  2) FEDCBA9876543210FEDCBA9876543210FEDCBA98 "Developer ID Application: Example Corp (TEAM123456)"
     2 valid identities found
`;
  assert.deepEqual(parseCodeSigningIdentities(sample), [
    "Morphz Local Dev",
    "Developer ID Application: Example Corp (TEAM123456)",
  ]);
  assert.deepEqual(
    parseCodeSigningIdentities("     0 valid identities found\n"),
    [],
  );
});

test("resolveMacSigningConfig selects Morphz Local Dev by default only when exact cert exists and respects auto/explicit env", () => {
  assert.deepEqual(
    resolveMacSigningConfig({ env: {}, listIdentities: () => [] }),
    {
      identity: "-",
      mode: "adhoc",
      timestampFlags: ["--timestamp=none"],
      source: "default",
    },
  );

  // Never auto-picks unrelated third-party certificates when env is unset.
  assert.deepEqual(
    resolveMacSigningConfig({
      env: {},
      listIdentities: () => [
        "Developer ID Application: Other Corp (ABCDE12345)",
        "Apple Development: someone@example.com (XYZ123)",
      ],
    }),
    {
      identity: "-",
      mode: "adhoc",
      timestampFlags: ["--timestamp=none"],
      source: "default",
    },
  );

  assert.deepEqual(
    resolveMacSigningConfig({
      env: {},
      listIdentities: () => [
        "Apple Development: someone@example.com (XYZ123)",
        LOCAL_DEV_CERT_NAME,
      ],
    }),
    {
      identity: LOCAL_DEV_CERT_NAME,
      mode: "local-cert",
      timestampFlags: ["--timestamp=none"],
      source: "local-keychain",
    },
  );

  // `auto` prefers Developer ID Application > Apple Development > Morphz Local Dev > -
  assert.deepEqual(
    resolveMacSigningConfig({
      env: { MORPHZ_CODESIGN_IDENTITY: "auto" },
      listIdentities: () => [
        LOCAL_DEV_CERT_NAME,
        "Apple Development: dev@morphz.ai (AAA111)",
        "Developer ID Application: Morphz Inc (BBB222)",
      ],
    }),
    {
      identity: "Developer ID Application: Morphz Inc (BBB222)",
      mode: "developer-id",
      timestampFlags: [],
      source: "auto-keychain",
    },
  );

  assert.deepEqual(
    resolveMacSigningConfig({
      env: { MORPHZ_CODESIGN_IDENTITY: "auto" },
      listIdentities: () => [
        LOCAL_DEV_CERT_NAME,
        "Apple Development: dev@morphz.ai (AAA111)",
      ],
    }),
    {
      identity: "Apple Development: dev@morphz.ai (AAA111)",
      mode: "local-cert",
      timestampFlags: ["--timestamp=none"],
      source: "auto-keychain",
    },
  );

  assert.deepEqual(
    resolveMacSigningConfig({
      env: {
        MORPHZ_CODESIGN_IDENTITY:
          "Developer ID Application: Morphz Inc (BBB222)",
      },
      listIdentities: () => [],
    }),
    {
      identity: "Developer ID Application: Morphz Inc (BBB222)",
      mode: "developer-id",
      timestampFlags: [],
      source: "env",
    },
  );
});

test("buildCodesignArgs includes fixed runtime identifier ai.morphz.runtime", () => {
  assert.equal(desktopIdentity.runtimeId, "ai.morphz.runtime");
  assert.deepEqual(
    buildCodesignArgs({
      identity: LOCAL_DEV_CERT_NAME,
      identifier: desktopIdentity.runtimeId,
      timestampFlags: ["--timestamp=none"],
      targetPath: "/tmp/Morphz.app/Contents/Resources/bin/morphz",
    }),
    [
      "--force",
      "--sign",
      LOCAL_DEV_CERT_NAME,
      "--identifier",
      "ai.morphz.runtime",
      "--timestamp=none",
      "/tmp/Morphz.app/Contents/Resources/bin/morphz",
    ],
  );
});

test("the packaged channel gateway has a distinct, stable signing identity", () => {
  assert.equal(desktopIdentity.morphlinkId, "ai.morphz.morphlink");
  assert.notEqual(desktopIdentity.morphlinkId, desktopIdentity.runtimeId);
});

test("parseCodeSigningIdentityEntries extracts SHA-1 fingerprints and display names", () => {
  const sample = `
  1) 0123456789abcdef0123456789abcdef01234567 "Morphz Local Dev"
  2) fedcba9876543210fedcba9876543210fedcba98 "Developer ID Application: Example Corp (TEAM123456)"
     2 valid identities found
`;
  assert.deepEqual(parseCodeSigningIdentityEntries(sample), [
    {
      sha1: "0123456789ABCDEF0123456789ABCDEF01234567",
      name: "Morphz Local Dev",
    },
    {
      sha1: "FEDCBA9876543210FEDCBA9876543210FEDCBA98",
      name: "Developer ID Application: Example Corp (TEAM123456)",
    },
  ]);
});

test("resolveMacReleaseSigningConfig upgrades pinned Developer ID SHA-1 to hardened runtime + TSA timestamp", () => {
  const devIdPin = "325c0bb8c33b645f3e9b7a48ab087a8a8bc0a70a";
  const localPin = "bedc711f222e61a53f0d524292d59c1d63e1dba9";
  const entries = [
    { sha1: localPin.toUpperCase(), name: LOCAL_DEV_CERT_NAME },
    {
      sha1: devIdPin.toUpperCase(),
      name: "Developer ID Application: Beijing Xinbian Yuan Technology Co., Ltd (H99ZCCQFQJ)",
    },
  ];
  assert.deepEqual(
    resolveMacReleaseSigningConfig({
      env: {},
      listIdentityEntries: () => entries,
      readPin: () => devIdPin + "\n",
    }),
    {
      identity: devIdPin.toUpperCase(),
      displayName:
        "Developer ID Application: Beijing Xinbian Yuan Technology Co., Ltd (H99ZCCQFQJ)",
      mode: "developer-id",
      timestampFlags: ["--timestamp"],
      hardenedRuntime: true,
      source: "local-pin-developer-id",
    },
  );
  assert.deepEqual(
    resolveMacReleaseSigningConfig({
      env: {},
      listIdentityEntries: () => entries,
      readPin: () => localPin + "\n",
    }),
    {
      identity: localPin.toUpperCase(),
      displayName: localPin.toUpperCase(),
      mode: "local-cert",
      timestampFlags: ["--timestamp=none"],
      hardenedRuntime: false,
      source: "local-pin",
    },
  );
});

test("buildCodesignArgs includes hardened runtime and entitlements only when requested", () => {
  assert.deepEqual(
    buildCodesignArgs({
      identity: "325C0BB8C33B645F3E9B7A48AB087A8A8BC0A70A",
      identifier: desktopIdentity.bundleId,
      hardenedRuntime: true,
      entitlementsPath: "/tmp/entitlements.mac.plist",
      timestampFlags: ["--timestamp"],
      targetPath: "/tmp/Morphz.app",
    }),
    [
      "--force",
      "--sign",
      "325C0BB8C33B645F3E9B7A48AB087A8A8BC0A70A",
      "--identifier",
      "ai.morphz.desktop",
      "--options",
      "runtime",
      "--entitlements",
      "/tmp/entitlements.mac.plist",
      "--timestamp",
      "/tmp/Morphz.app",
    ],
  );
});
