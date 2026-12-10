function isConflictError(error) {
  return error?.status === 409 || error?.code === "conflict";
}

function isForbiddenError(error) {
  return error?.status === 403 || error?.code === "forbidden";
}

/**
 * Enable response annotations once for a fresh Desktop local workspace or newly
 * attached local Runtime, while preserving any user choice to turn it off later.
 */
async function ensureDesktopLocalAnnotationsDefault({
  connection,
  isPending,
  markDone,
  timeoutMs = 5000,
}) {
  if (typeof isPending !== "function" || !isPending()) {
    return { status: "skipped" };
  }
  const signalFor = () => AbortSignal.timeout(timeoutMs);
  let snapshot;
  try {
    snapshot = await connection.call("model-settings.read", undefined, {
      signal: signalFor(),
    });
  } catch (error) {
    if (isForbiddenError(error)) {
      markDone();
      return { status: "forbidden" };
    }
    return { status: "deferred" };
  }

  if (snapshot?.responseAnnotations === "on") {
    markDone();
    return { status: "already_on" };
  }
  if (snapshot?.responseAnnotations !== "off") {
    return { status: "deferred" };
  }

  try {
    await connection.call(
      "model-settings.update",
      {
        action: "response-annotations",
        mode: "on",
        expectedMode: "off",
      },
      { signal: signalFor() },
    );
    markDone();
    return { status: "enabled" };
  } catch (error) {
    if (isConflictError(error)) {
      markDone();
      return { status: "conflict" };
    }
    if (isForbiddenError(error)) {
      markDone();
      return { status: "forbidden" };
    }
    return { status: "deferred" };
  }
}

module.exports = { ensureDesktopLocalAnnotationsDefault };
