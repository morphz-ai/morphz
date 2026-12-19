// Chromium reports an overwrite as removal followed by insertion. Keep the
// removed value in memory only for that pair, never in task state or receipts.
function createAccountCookieTracker(onChange) {
  const incoming = new Map();
  const matches = (host, domain) =>
    host === domain || host.endsWith("." + domain);
  function finish(key, changed) {
    const pending = incoming.get(key);
    incoming.delete(key);
    clearTimeout(pending.timer);
    if (changed) onChange(pending.domain, true);
    pending.resolve();
  }
  const noiseCookie = /^(__cf_bm|cf_clearance|__cflb|_csrf|csrf_?token|xsrf(-token)?|awsalb|awsalbcors)$/i;
  function observe({ cookie, cause, removed }) {
    const domain = cookie.domain?.replace(/^\./, "");
    if (
      !domain ||
      noiseCookie.test(cookie.name || "") ||
      (!cookie.httpOnly &&
        !/session|account|auth|login|user.?id|token/i.test(cookie.name))
    )
      return;
    const key = JSON.stringify([
      cookie.storeId,
      cookie.partitionKey?.topLevelSite,
      cookie.partitionKey?.hasCrossSiteAncestor,
      cookie.domain,
      cookie.path,
      cookie.name,
    ]);
    const pending = incoming.get(key);
    if (pending) {
      if (removed) {
        finish(key, true);
        return;
      }
      const before = pending.cookie;
      finish(
        key,
        typeof before.value !== "string" ||
          ["value", "hostOnly", "secure", "httpOnly", "sameSite"].some(
            (field) => before[field] !== cookie[field],
          ),
      );
      return;
    }
    if (!removed || cause !== "overwrite") {
      onChange(domain, removed);
      return;
    }
    const { promise, resolve } = Promise.withResolvers();
    // A lost insertion is an unresolved identity change, never a renewal.
    const timer = setTimeout(() => finish(key, true), 150);
    incoming.set(key, { cookie, domain, timer, promise, resolve });
  }
  const current = (host) => {
    for (const item of incoming.values())
      if (matches(host, item.domain)) return item;
  };
  return {
    observe,
    pending: (host) => !!current(host),
    async settled(host) {
      for (let item; (item = current(host));) await item.promise;
    },
    dispose() {
      for (const key of incoming.keys()) finish(key, false);
    },
  };
}

module.exports = { createAccountCookieTracker };
