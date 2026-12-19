import assert from "node:assert/strict";
import test from "node:test";
import { localAccess } from "../packages/core/src/model.js";
import {
  deriveChannelGroupPrincipalId,
  deriveExternalPeerPrincipalId,
  deriveSharedPrincipalId,
  deriveRuntimePrincipalId,
  isMorphzRuntimePrincipalId,
  MORPHZ_SERVICE_PRINCIPAL,
  workspaceNamespaceTag,
} from "../packages/application/src/runtime-principal.js";

test("deriveRuntimePrincipalId uses clean morphz:<kind>:<id> scheme with workspace isolation", () => {
  const nsA = "workspace-alpha";
  const nsB = "workspace-beta";

  const ownerA = deriveRuntimePrincipalId(nsA, localAccess.principalId);
  const ownerB = deriveRuntimePrincipalId(nsB, localAccess.principalId);
  assert.equal(ownerA, `morphz:owner:${workspaceNamespaceTag(nsA)}`);
  assert.notEqual(ownerA, ownerB);
  assert.ok(isMorphzRuntimePrincipalId(ownerA));

  const serviceA = deriveRuntimePrincipalId(nsA, MORPHZ_SERVICE_PRINCIPAL);
  const serviceB = deriveRuntimePrincipalId(nsB, MORPHZ_SERVICE_PRINCIPAL);
  assert.equal(serviceA, `morphz:service:${workspaceNamespaceTag(nsA)}`);
  assert.notEqual(serviceA, ownerA);
  assert.notEqual(serviceA, serviceB);
  assert.ok(isMorphzRuntimePrincipalId(serviceA));

  const memberA = deriveRuntimePrincipalId(nsA, "alice");
  const memberB = deriveRuntimePrincipalId(nsB, "alice");
  assert.match(memberA, /^morphz:member:[0-9a-f]{32}$/);
  assert.notEqual(memberA, memberB);
  assert.ok(isMorphzRuntimePrincipalId(memberA));

  const shared = deriveSharedPrincipalId(nsA, "shmem_alice");
  assert.match(shared, /^morphz:shared:[0-9a-f]{32}$/);
  assert.ok(isMorphzRuntimePrincipalId(shared));
  assert.equal(
    deriveRuntimePrincipalId(nsA, "shmem_alice"),
    shared,
  );
  assert.equal(
    isMorphzRuntimePrincipalId("morphz:family:0123456789abcdef0123456789abcdef"),
    false,
  );

  const ext = deriveExternalPeerPrincipalId(nsA, "wecom", "bot_1", "user_42");
  assert.match(ext, /^morphz:ext:[0-9a-f]{32}$/);
  assert.ok(isMorphzRuntimePrincipalId(ext));

  const grp = deriveChannelGroupPrincipalId(nsA, "feishu", "cli_1", "oc_99");
  assert.match(grp, /^morphz:group:[0-9a-f]{32}$/);
  assert.ok(isMorphzRuntimePrincipalId(grp));

  assert.equal(isMorphzRuntimePrincipalId("mw-legacy-deadbeef"), false);
  assert.equal(isMorphzRuntimePrincipalId("local-owner"), false);
});
