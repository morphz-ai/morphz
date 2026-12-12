// Runs in the two drivers, never in the page. A dispatched input is not a
// business receipt. Preserve a small correlation record until a fresh read.
function beginEffect(page, task, id) {
  if (task.mode !== "submit" && task.mode !== "publish") return;
  page.pendingVerification = {
    id,
    mode: task.mode,
    action: task.command.type,
    status: "unknown",
  };
  page.needsCheck = true;
}
function canObserve(page, cmd) {
  return (
    !page.needsCheck ||
    (!cmd.cursor &&
      (cmd.type === "snapshot" ||
        cmd.type === "file" ||
        (cmd.type === "wait" && !!page.pendingVerification)))
  );
}
function finishEffect(page, task, result) {
  const previous = page.pendingVerification;
  if (!previous) return;
  if (
    task.command.type === "snapshot" &&
    !task.command.cursor &&
    result?.snapshotId &&
    !result.rejected &&
    !result.unknown
  ) {
    // Expose the link even if this observation was inconclusive. Only the
    // caller can compare site/account/version against the intended effect.
    result.checking = previous;
    delete page.pendingVerification;
    return;
  }
  if (task.mode !== "submit" && task.mode !== "publish") return;
  if (result?.rejected) {
    delete page.pendingVerification;
    page.needsCheck = false;
    return;
  }
  if (result?.dispatched && !result.unknown) previous.status = "dispatched";
}
module.exports = { beginEffect, canObserve, finishEffect };
